/**
 * 天工（TianGong）Native Bridge Sidecar 主入口（零第三方依赖）
 * - 统一托管跨工作区开发服务器进程树、CDP 会话概览面板桥接与本地环回控制面
 * - 写入 ${PLUGIN_DATA}/runtime/<pid>-<uuid>.json（0600 权限）并清理失效 PID 残留记录
 * - 监听 settings.json mtimeMs（2s 轮询）与 /settings/reload 实时同步挂载开关
 * - 优雅处理 SIGINT/SIGTERM，按 stopOnHostExit 策略安全回收托管子进程树
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFileSync } from '../core/atomic-fs.mjs';
import { readQuotaHistory } from '../core/antigravity-db.mjs';
import { migrateLegacyQuotaStoreIfNeeded } from '../core/quota-store.mjs';
import { hydrateRuntimePricing, refreshPricingCache, startPricingSync } from '../core/pricing-store.mjs';
import { getPluginDataDir, getSettingsPath, loadSettings } from '../core/settings.mjs';
import { getUpdateStatePath, readInstalledVersion, reconcileReleaseNotesState } from '../core/updater.mjs';
import { getRuntimeDir, pruneStaleRuntimeRecords } from '../core/sidecar-client.mjs';
import { startQuotaSampler } from '../core/quota-sampler.mjs';
import { startCacheMonitor } from '../core/cache-monitor.mjs';
import { startContextLedgerMonitor } from '../core/context-ledger.mjs';
import { scanPrefixFingerprintsOnce } from '../core/prefix-fingerprint.mjs';
import { createServerSupervisor } from '../modules/dev-servers/supervisor.mjs';
import { createCdpBridge } from './cdp-bridge.mjs';
import { createControlServer } from './control-server.mjs';

const SIDECAR_ID = 'tiangong-bridge';
const FALLBACK_VERSION = typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : '0.18.0';
const DEFAULT_SETTINGS_POLL_MS = 2000;

function readFileFingerprint(filePath) {
  try {
    const st = statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '0:0';
  }
}

function isOverviewPanelEnabled(settings) {
  return Boolean(
    settings?.enabled &&
    settings?.modules?.devServers?.enabled &&
    settings?.modules?.devServers?.overviewPanelEnabled
  );
}

function writeRuntimeRecord(runtimeFile, payload) {
  atomicWriteFileSync(runtimeFile, JSON.stringify(payload, null, 2) + '\n');
  try {
    chmodSync(runtimeFile, 0o600);
  } catch {
    // Windows 等不支持 POSIX mode 的文件系统忽略 chmod 异常
  }
}

function resolveDefaultPluginRoot() {
  if (process.env.PLUGIN_ROOT) return resolve(process.env.PLUGIN_ROOT);
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, '..'),
    resolve(here, '../..')
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, 'plugin.json'))) return dir;
  }
  return candidates[0];
}

/**
 * 启动天工 Native Bridge Sidecar（可供测试直接导入编程式启停）
 */
export async function startSidecar(options = {}) {
  const dataDir = getPluginDataDir(options.dataDir);
  const pluginRoot = options.pluginRoot || resolveDefaultPluginRoot();
  const version = typeof options.version === 'string' && options.version
    ? options.version
    : FALLBACK_VERSION;
  const runtimeDir = getRuntimeDir(dataDir);
  const settingsPath = getSettingsPath(dataDir);
  const updateStatePath = getUpdateStatePath(dataDir);
  const settingsPollMs = Number.isFinite(Number(options.settingsPollMs)) && Number(options.settingsPollMs) >= 100
    ? Number(options.settingsPollMs)
    : DEFAULT_SETTINGS_POLL_MS;
  const registerSignals = options.registerSignals !== false;
  const exitProcess = Boolean(options.exitProcess);

  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(runtimeDir, 0o700);
  } catch {
    // Windows 等不支持 POSIX mode 的文件系统忽略 chmod 异常
  }
  pruneStaleRuntimeRecords(runtimeDir, { currentPid: process.pid });

  let currentSettings = loadSettings({ dataDir });
  let lastSettingsFingerprint = readFileFingerprint(settingsPath);
  reconcileReleaseNotesState({
    dataDir,
    pluginRoot,
    currentVersion: readInstalledVersion(pluginRoot, version)
  });
  let lastUpdateStateFingerprint = readFileFingerprint(updateStatePath);
  const startedAt = Date.now();
  let cdpBridge = null;
  let pricingSync = null;
  let quotaSampler = null;
  let cacheMonitor = null;
  let contextLedgerMonitor = null;

  const supervisor = createServerSupervisor({
    dataDir,
    getSettings: () => currentSettings,
    onEvent: (evt) => {
      if (!cdpBridge || !evt?.type) return;
      if (evt.type === 'server-state' || evt.type === 'server-logs') {
        void cdpBridge.broadcastEvent(evt.type, evt);
      }
    },
    ...(options.supervisorOptions || {})
  });

  cdpBridge = createCdpBridge({
    dataDir,
    appDataDir: options.appDataDir,
    pluginRoot,
    version,
    startedAt,
    supervisor,
    getSettings: () => currentSettings,
    isOverviewEnabled: () => isOverviewPanelEnabled(currentSettings),
    getServiceWorkers: () => ({
      quotaSampler,
      cacheMonitor,
      contextLedgerMonitor,
      pricingSync
    }),
    onSettingsUpdated: () => reloadSettings(),
    onRefreshQuota: (opts) => (quotaSampler ? quotaSampler.sampleNow(opts) : null),
    onRefreshCacheStats: (opts) => (cacheMonitor ? cacheMonitor.scanNow({ force: true, ...(opts || {}) }) : null),
    onRefreshContextLedger: (opts) => (contextLedgerMonitor ? contextLedgerMonitor.triggerNow({ force: true, ...(opts || {}) }) : null),
    onRefreshPricing: (opts) => (
      pricingSync
        ? pricingSync.syncNow({ force: true, ...(opts || {}) })
        : refreshPricingCache({ dataDir, force: true })
    ),
    onUpdateStateWritten: () => {
      lastUpdateStateFingerprint = readFileFingerprint(updateStatePath);
    },
    onRequestSelfRestart: () => shutdown('self-update'),
    ...(options.cdpBridgeOptions || {})
  });

  hydrateRuntimePricing({ dataDir });
  if (!options.disablePricingSync && process.env.TIANGONG_DISABLE_PRICING_SYNC !== '1') {
    const enablePricingSync = options.enablePricingSync ?? Boolean(!options.dataDir);
    if (enablePricingSync) {
      pricingSync = startPricingSync({
        dataDir,
        ...(options.pricingSyncOptions || {})
      });
    }
  }

  // 启动时将历史 quota-samples.json 一次性静默迁移至冷热分库 SQLite（剔除空转幽灵并回算无偏校准）
  try {
    migrateLegacyQuotaStoreIfNeeded({ dataDir, appDataDir: options.appDataDir });
  } catch {
    // Fail-Open：忽略迁移异常
  }

  if (!options.disableQuotaSampler && process.env.TIANGONG_DISABLE_QUOTA_SAMPLER !== '1') {
    const enableUsageObservation = options.enableUsageObservation ?? Boolean(options.appDataDir || !options.dataDir);
    const resolveAccountEmail = options.resolveAccountEmail ?? Boolean(options.appDataDir || !options.dataDir);
    quotaSampler = startQuotaSampler({
      dataDir,
      appDataDir: options.appDataDir,
      enableUsageObservation,
      resolveAccountEmail,
      getSettings: () => currentSettings,
      onSampled: (quota) => {
        if (cdpBridge && quota) {
          const freshness = currentSettings?.modules?.quotaGuard?.quota?.freshnessMinutes ?? 10;
          const history = readQuotaHistory({
            dataDir,
            appDataDir: options.appDataDir,
            rangeDays: 30,
            includeCheckpoints: false,
            limit: 500,
            freshnessMinutes: freshness
          });
          void cdpBridge.broadcastEvent('quota-updated', { ...quota, history });
        }
      },
      ...(options.quotaSamplerOptions || {})
    });
  }

  if (!options.disableCacheMonitor && process.env.TIANGONG_DISABLE_CACHE_MONITOR !== '1') {
    cacheMonitor = startCacheMonitor({
      dataDir,
      appDataDir: options.appDataDir,
      getSettings: () => currentSettings,
      onUpdated: (stats) => {
        if (cdpBridge && stats) {
          void cdpBridge.broadcastEvent('cache-stats-updated', stats);
        }
      },
      ...(options.cacheMonitorOptions || {})
    });
  }

  if (!options.disableContextLedger && process.env.TIANGONG_DISABLE_CONTEXT_LEDGER !== '1') {
    contextLedgerMonitor = startContextLedgerMonitor({
      dataDir,
      appDataDir: options.appDataDir,
      getSettings: () => currentSettings,
      beforeScan: ({ now } = {}) => {
        scanPrefixFingerprintsOnce({ dataDir, appDataDir: options.appDataDir, now });
      },
      onUpdate: (info) => {
        if (cdpBridge) {
          void cdpBridge.broadcastEvent('insights-updated', info ?? {});
        }
      },
      ...(options.contextLedgerOptions || {})
    });
  }

  let reloadChain = Promise.resolve();
  function reloadSettings() {
    const run = reloadChain.then(async () => {
      currentSettings = loadSettings({ dataDir });
      lastSettingsFingerprint = readFileFingerprint(settingsPath);
      return cdpBridge.syncSettings();
    });
    reloadChain = run.catch(() => {});
    return run;
  }

  let shutdownPromise = null;
  let settingsTimer = null;
  let runtimeFile = '';
  let signalHandlers = null;

  const token = typeof options.token === 'string' && options.token
    ? options.token
    : randomBytes(24).toString('hex');

  const controlServer = createControlServer({
    token,
    version,
    dataDir,
    supervisor,
    getCdpStatus: () => cdpBridge.getStatus(),
    getSettingsEnabled: () => isOverviewPanelEnabled(currentSettings),
    onReloadSettings: reloadSettings,
    onWorkspaceChanged: (workspaceRoot) => {
      if (cdpBridge && workspaceRoot) {
        void cdpBridge.broadcastEvent('server-state', { workspaceRoot, refresh: true });
      }
    },
    onRequestStop: () => shutdown('control-api'),
    ...(options.controlServerOptions || {})
  });

  const startedControl = await controlServer.start(options.port || 0);
  runtimeFile = join(runtimeDir, `${process.pid}-${randomUUID()}.json`);
  writeRuntimeRecord(runtimeFile, {
    id: SIDECAR_ID,
    pid: process.pid,
    version,
    port: startedControl.port,
    token: startedControl.token,
    startedAt: Date.now()
  });

  cdpBridge.start();

  settingsTimer = setInterval(() => {
    const nextFingerprint = readFileFingerprint(settingsPath);
    if (nextFingerprint !== lastSettingsFingerprint) {
      lastSettingsFingerprint = nextFingerprint;
      void reloadSettings().catch(() => {
        // 定时重载异常忽略，下一周期重试
      });
    }
    const nextUpdateFingerprint = readFileFingerprint(updateStatePath);
    if (nextUpdateFingerprint !== lastUpdateStateFingerprint) {
      const reconciled = reconcileReleaseNotesState({
        dataDir,
        pluginRoot,
        currentVersion: readInstalledVersion(pluginRoot, version)
      });
      lastUpdateStateFingerprint = readFileFingerprint(updateStatePath);
      if (cdpBridge) {
        void cdpBridge.broadcastEvent('update-state-changed', { updateState: reconciled });
      }
    }
  }, settingsPollMs);
  if (typeof settingsTimer.unref === 'function') {
    settingsTimer.unref();
  }

  async function shutdown(reason = 'manual') {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      if (settingsTimer) {
        clearInterval(settingsTimer);
        settingsTimer = null;
      }

      if (pricingSync) {
        try {
          pricingSync.stop();
        } catch {
          // 忽略官方定价同步器停机异常
        }
        pricingSync = null;
      }

      if (quotaSampler) {
        try {
          quotaSampler.stop();
        } catch {
          // 忽略额度采集器停机异常
        }
        quotaSampler = null;
      }

      if (cacheMonitor) {
        try {
          cacheMonitor.stop();
        } catch {
          // 忽略缓存监测器停机异常
        }
        cacheMonitor = null;
      }

      if (contextLedgerMonitor) {
        try {
          contextLedgerMonitor.stop();
        } catch {
          // 忽略上下文账本监测器停机异常
        }
        contextLedgerMonitor = null;
      }

      if (signalHandlers) {
        process.off('SIGINT', signalHandlers.onSigInt);
        process.off('SIGTERM', signalHandlers.onSigTerm);
        signalHandlers = null;
      }

      const shouldStopServers = currentSettings?.modules?.devServers?.stopOnHostExit !== false;
      if (shouldStopServers) {
        try {
          await supervisor.stopAll();
        } catch {
          // 忽略停机阶段清理异常
        }
      }

      try {
        await cdpBridge.stop();
      } catch {
        // 忽略 CDP 停机异常
      }

      try {
        await controlServer.close();
      } catch {
        // 忽略 HTTP 服务关闭异常
      }

      if (runtimeFile) {
        try {
          unlinkSync(runtimeFile);
        } catch {
          // 运行记录已被移除时忽略
        }
      }

      if (exitProcess) {
        process.exit(0);
      }
      return { stopped: true, reason };
    })();
    return shutdownPromise;
  }

  if (registerSignals) {
    const onSigInt = () => {
      void shutdown('SIGINT');
    };
    const onSigTerm = () => {
      void shutdown('SIGTERM');
    };
    signalHandlers = { onSigInt, onSigTerm };
    process.on('SIGINT', onSigInt);
    process.on('SIGTERM', onSigTerm);
  }

  return {
    id: SIDECAR_ID,
    version,
    pid: process.pid,
    port: startedControl.port,
    token: startedControl.token,
    runtimeFile,
    supervisor,
    cdpBridge,
    controlServer,
    pricingSync,
    quotaSampler,
    cacheMonitor,
    contextLedgerMonitor,
    reloadSettings,
    shutdown
  };
}

function isDirectEntry() {
  if (process.env.TIANGONG_SIDECAR_NO_AUTOSTART === '1') return false;
  const entryArg = process.argv[1];
  if (!entryArg) return false;
  const resolvedArg = resolve(entryArg);
  const selfPath = resolve(fileURLToPath(import.meta.url));
  if (resolvedArg === selfPath) return true;
  const normalizedArg = resolvedArg.replace(/\\/g, '/').toLowerCase();
  if (normalizedArg.endsWith('/sidecars/native-bridge/main.mjs')) return true;
  if (normalizedArg.endsWith('/dist/sidecar.mjs')) return true;
  if (normalizedArg.endsWith('/src/sidecar/main.mjs')) return true;
  return false;
}

if (isDirectEntry()) {
  startSidecar({ exitProcess: true }).catch((err) => {
    process.stderr.write(`[TianGong Sidecar] 启动失败：${err?.message || String(err)}\n`);
    process.exit(1);
  });
}
