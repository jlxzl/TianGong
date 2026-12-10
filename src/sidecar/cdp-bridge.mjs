/**
 * 天工（TianGong）CDP 桥接器（零第三方依赖）
 * - 仅依赖 Node.js >= 22.13 内置模块与全局 WebSocket / fetch
 * - 轮询 DevToolsActivePort，发现 Antigravity Hub 页面并建立独立命名空间绑定（__tiangongHost / __tiangongReceive）
 * - 零外部插件符号依赖，绝不抓取宿主 /main.js
 * - 双向 RPC 路由至本地 supervisor 与配置引擎，并主动向所有已挂载窗口推送实时状态与日志事件
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readQuotaCycleDetail, readQuotaHistory, readQuotaSamples } from '../core/antigravity-db.mjs';
import { readCacheStats, scanCacheTelemetryOnce } from '../core/cache-monitor.mjs';
import { queryInsightsOverview, scanContextLedgerOnce } from '../core/context-ledger.mjs';
import { clearEvents, readEvents } from '../core/events.mjs';
import { readSessionFleetAsync } from '../core/fleet-view.mjs';
import { getByokStateJsonPath, recordByokStateJsonFile } from '../core/host-byok.mjs';
import { detectHostHideAccountEmail } from '../core/host-privacy.mjs';
import {
  EFFORT_LABELS,
  MODEL_CATALOG,
  RESEARCH_SUBAGENT_MODELS
} from '../core/models.mjs';
import { buildPluginContextTaxReport, scanPrefixFingerprintsOnce } from '../core/prefix-fingerprint.mjs';
import { readPricingCache, refreshPricingCache } from '../core/pricing-store.mjs';
import { recordByokStateInStore } from '../core/quota-store.mjs';
import { readRoutingStats, resetRoutingStats } from '../core/routing-stats.mjs';
import { buildCapabilitiesSnapshot, buildServicesSnapshot } from '../core/runtime-overview.mjs';
import {
  DELTA_BASE_MODES,
  INSIGHTS_RPC_METHODS,
  SESSION_HISTORY_PARTS
} from '../core/insights-contract.mjs';
import {
  previewSessionFile,
  readSessionDelta,
  readSessionDetailAsync,
  readSessionHistory,
  readSessionOverviewCard,
  readSessionStepDetail
} from '../core/session-detail.mjs';
import {
  getPluginDataDir,
  loadSettings,
  resetSettings,
  saveSettings
} from '../core/settings.mjs';
import {
  acknowledgeReleaseNotes,
  readInstalledVersion,
  readRecentReleaseNotes,
  readUpdateState,
  reconcileReleaseNotesState,
  runUpdateCheck,
  runUpdateInstall
} from '../core/updater.mjs';
import {
  deleteServerConfig,
  upsertServerConfig
} from '../modules/dev-servers/config.mjs';
import {
  configureLaunchers,
  getLauncherStatus,
  manualLaunchCommand,
  maybeActivateCdpOnMissingPort,
  recordDebugPortReady,
  restoreLaunchers,
  scheduleRelaunchWithDebugPort,
  verifyRelaunchStarted
} from './cdp-launcher.mjs';
import {
  openConfigFile,
  openExternalUrlInBrowser,
  openUrlInBrowser
} from './control-server.mjs';
import { devToolsPortFile, isWslEnvironment } from './paths.mjs';

const BINDING_NAME = '__tiangongHost';
const FALLBACK_VERSION = typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : '0.20.0';
const ALLOWED_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const NON_HUB_CACHE_TTL_MS = 30_000;
const PLUGIN_TAX_CACHE_TTL_MS = 15_000;
const DEFAULT_POLL_INTERVAL_MS = 3500;
const DEFAULT_CDP_CMD_TIMEOUT_MS = 5000;
const MAX_RPC_RESPONSE_BYTES = 8 * 1024 * 1024;

const HUB_PROBE_EXPRESSION = `(function(){try{if(typeof location==='undefined'||location.protocol!=='https:')return false;if(typeof globalThis.__tiangongNative!=='undefined')return true;if(typeof document!=='undefined'&&(document.querySelector('[data-testid="overview-panel"]')||document.querySelector('a[href="/customizations"]')||document.querySelector('[data-testid="plugins-button"]')))return true;var ua=typeof navigator!=='undefined'?String(navigator.userAgent||''):'';var title=typeof document!=='undefined'?String(document.title||''):'';return /Antigravity\\//i.test(ua)&&(/Antigravity/i.test(title)||/^\\/(?:c\\/[a-zA-Z0-9]|forked\\/[a-zA-Z0-9]|customizations|plugins|tiangong)/.test(location.pathname||''));}catch(_e){return false;}})()`;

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

function serializeForJs(value) {
  return JSON.stringify(value)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * 读取概览面板客户端注入源码（优先构建期内联常量，未定义时回退读取同目录源文件）
 */
export function loadOverviewClientSource() {
  try {
    const inlined = __TIANGONG_OVERVIEW_CLIENT_SOURCE__;
    if (typeof inlined === 'string' && inlined) return inlined;
  } catch {
    // 源码直跑模式回退读取同目录文件
  }
  return readFileSync(new URL('./overview-client.js', import.meta.url), 'utf8');
}

function readFirstExistingSource(relativePaths) {
  for (const rel of relativePaths) {
    try {
      const path = fileURLToPath(new URL(rel, import.meta.url));
      if (existsSync(path)) {
        return readFileSync(path, 'utf8');
      }
    } catch {
      // 忽略路径解析异常
    }
  }
  return '';
}

/**
 * 读取左侧栏原生入口与主面板客户端注入源码（优先构建期内联常量，未定义时按需回退读取构建产物）
 */
export function loadSidebarPanelSource() {
  try {
    const inlined = __TIANGONG_SIDEBAR_PANEL_SOURCE__;
    if (typeof inlined === 'string' && inlined) return inlined;
  } catch {
    // 源码直跑模式回退读取构建产物
  }
  return readFirstExistingSource(['../../dist/sidebar-panel.js', './sidebar-panel.js']);
}

/**
 * 读取会话顶部三 Tab 客户端注入源码（优先构建期内联常量，未定义时按需回退读取构建产物）
 */
export function loadSessionTabsSource() {
  try {
    const inlined = __TIANGONG_SESSION_TABS_SOURCE__;
    if (typeof inlined === 'string' && inlined) return inlined;
  } catch {
    // 源码直跑模式回退读取构建产物
  }
  return readFirstExistingSource(['../../dist/session-tabs.js', './session-tabs.js']);
}

/**
 * 构造带版本注入的客户端可执行脚本（包含右侧概览卡片、左侧栏原生主面板与会话三 Tab）
 */
export function buildInjectionScript(
  version = FALLBACK_VERSION,
  rawSource,
  rawSidebarSource,
  rawSessionTabsSource
) {
  const overviewSource = typeof rawSource === 'string' && rawSource
    ? rawSource
    : loadOverviewClientSource();
  const sidebarSource = typeof rawSidebarSource === 'string'
    ? rawSidebarSource
    : loadSidebarPanelSource();
  const sessionTabsSource = typeof rawSessionTabsSource === 'string'
    ? rawSessionTabsSource
    : loadSessionTabsSource();
  const chunks = [overviewSource];
  if (sidebarSource) {
    chunks.push(sidebarSource);
  }
  if (sessionTabsSource) {
    chunks.push(sessionTabsSource);
  }
  const combined = chunks.join('\n');
  const safeVersionLiteral = JSON.stringify(String(version || FALLBACK_VERSION));
  return combined.replace(/(['"])__TIANGONG_CLIENT_VERSION__\1/g, () => safeVersionLiteral);
}

/**
 * 解析 DevToolsActivePort 文件中的监听端口号
 */
export function readDebugPortFromFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
  if (!text) return null;
  const firstLine = text.replace(/^\uFEFF/, '').split(/\r?\n/)[0]?.trim() || '';
  if (!/^\d{1,5}$/.test(firstLine)) return null;
  const port = Number.parseInt(firstLine, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

function detectWslHostGatewayIp() {
  try {
    const raw = readFileSync('/proc/net/route', 'utf8');
    const lines = raw.split(/\r?\n/).slice(1);
    for (const line of lines) {
      const cols = line.trim().split(/\s+/);
      if (cols.length >= 3 && cols[1] === '00000000' && /^[0-9a-fA-F]{8}$/.test(cols[2])) {
        const hex = cols[2];
        const octets = [
          parseInt(hex.slice(6, 8), 16),
          parseInt(hex.slice(4, 6), 16),
          parseInt(hex.slice(2, 4), 16),
          parseInt(hex.slice(0, 2), 16)
        ];
        return octets.join('.');
      }
    }
  } catch {
    // 非 Linux 或无权限读取时忽略
  }
  return '';
}

function isCandidatePageTarget(target) {
  if (!target || target.type !== 'page') return false;
  if (typeof target.webSocketDebuggerUrl !== 'string' || !/^wss?:\/\//i.test(target.webSocketDebuggerUrl)) {
    return false;
  }
  const urlStr = typeof target.url === 'string' ? target.url.trim() : '';
  if (!urlStr || /^(?:devtools|chrome|chrome-extension|about|edge):/i.test(urlStr)) {
    return false;
  }
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'https:') return false;
    if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return false;
    return isLikelyHubTarget(target);
  } catch {
    return false;
  }
}

function isLikelyHubTarget(target) {
  const title = typeof target?.title === 'string' ? target.title : '';
  if (/Antigravity/i.test(title)) return true;
  try {
    const parsed = new URL(String(target?.url || ''));
    if (/^\/(?:c|forked)\/[a-zA-Z0-9]|^\/(?:customizations|plugins|tiangong)(?:\/|$)/.test(parsed.pathname)) return true;
  } catch {
    // 忽略解析异常
  }
  return false;
}

function rewriteWsHostIfNeeded(wsUrl, activeHost) {
  if (!activeHost || activeHost === '127.0.0.1' || activeHost === 'localhost') {
    return wsUrl;
  }
  try {
    const parsed = new URL(wsUrl);
    if (ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      parsed.hostname = activeHost;
      return parsed.toString();
    }
  } catch {
    // 忽略重写失败
  }
  return wsUrl;
}

function decodeWsMessageData(data) {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  return String(data || '');
}

function createInvalidParamsError(message) {
  const err = new Error(message);
  err.code = 'INVALID_PARAMS';
  return err;
}

/**
 * 创建天工 CDP 桥接器实例
 */
export function createCdpBridge(options = {}) {
  const dataDir = options.dataDir;
  const version = typeof options.version === 'string' && options.version
    ? options.version
    : FALLBACK_VERSION;
  const supervisor = options.supervisor;
  if (!supervisor) {
    throw new Error('createCdpBridge 缺少 supervisor 实例。');
  }

  const getSettings = typeof options.getSettings === 'function'
    ? options.getSettings
    : () => loadSettings({ dataDir });

  const isOverviewEnabledFn = typeof options.isOverviewEnabled === 'function'
    ? options.isOverviewEnabled
    : () => {
      const s = getSettings();
      return Boolean(s?.enabled && s?.modules?.devServers?.enabled && s?.modules?.devServers?.overviewPanelEnabled);
    };

  const resolvePortFile = typeof options.portFile === 'string' && options.portFile
    ? () => options.portFile
    : () => devToolsPortFile({
      platform: options.platform,
      env: options.env,
      home: options.home
    });

  const pollIntervalMs = Number.isFinite(Number(options.pollIntervalMs)) && Number(options.pollIntervalMs) >= 50
    ? Number(options.pollIntervalMs)
    : DEFAULT_POLL_INTERVAL_MS;
  const cdpTimeoutMs = Number.isFinite(Number(options.cdpTimeoutMs)) && Number(options.cdpTimeoutMs) >= 200
    ? Number(options.cdpTimeoutMs)
    : DEFAULT_CDP_CMD_TIMEOUT_MS;
  const maxRpcResponseBytes = Number.isFinite(Number(options.maxRpcResponseBytes)) && Number(options.maxRpcResponseBytes) > 0
    ? Math.floor(Number(options.maxRpcResponseBytes))
    : MAX_RPC_RESPONSE_BYTES;
  const activateRetryDelayMs = Number.isFinite(Number(options.activateRetryDelayMs)) && Number(options.activateRetryDelayMs) >= 0
    ? Number(options.activateRetryDelayMs)
    : 60_000;
  const skipHubProbe = Boolean(options.skipHubProbe);

  const fetchFn = typeof options.fetchFn === 'function' ? options.fetchFn : globalThis.fetch;
  const WebSocketCtor = options.WebSocketClass || globalThis.WebSocket;
  const maybeActivateCdpFn = typeof options.maybeActivateCdpFn === 'function'
    ? options.maybeActivateCdpFn
    : maybeActivateCdpOnMissingPort;
  const recordDebugPortReadyFn = typeof options.recordDebugPortReadyFn === 'function'
    ? options.recordDebugPortReadyFn
    : recordDebugPortReady;
  const openUrlFn = options.openUrlFn;
  const openFileFn = options.openFileFn;
  const rawClientSource = options.overviewClientSource;
  const rawSidebarSource = options.sidebarPanelSource;
  const rawSessionTabsSource = options.sessionTabsSource;
  const pluginRoot = options.pluginRoot || resolveDefaultPluginRoot();
  const appDataDir = options.appDataDir;
  const quotaSamplesPath = options.quotaSamplesPath;
  const updaterFetcher = typeof options.updaterFetcher === 'function' ? options.updaterFetcher : globalThis.fetch;
  const updaterRestartFn = options.updaterRestartFn;
  const onSettingsUpdated = typeof options.onSettingsUpdated === 'function'
    ? options.onSettingsUpdated
    : null;
  const onRefreshQuota = typeof options.onRefreshQuota === 'function'
    ? options.onRefreshQuota
    : null;
  const onRefreshCacheStats = typeof options.onRefreshCacheStats === 'function'
    ? options.onRefreshCacheStats
    : null;
  const onRefreshContextLedger = typeof options.onRefreshContextLedger === 'function'
    ? options.onRefreshContextLedger
    : null;
  const onRefreshPricing = typeof options.onRefreshPricing === 'function'
    ? options.onRefreshPricing
    : null;
  const getServiceWorkers = typeof options.getServiceWorkers === 'function'
    ? options.getServiceWorkers
    : () => ({});
  const sidecarStartedAt = Number.isFinite(Number(options.startedAt)) && Number(options.startedAt) > 0
    ? Number(options.startedAt)
    : Date.now();
  const onRequestSelfRestart = typeof options.onRequestSelfRestart === 'function'
    ? options.onRequestSelfRestart
    : null;
  const onUpdateStateWritten = typeof options.onUpdateStateWritten === 'function'
    ? options.onUpdateStateWritten
    : null;
  const cdpActions = {
    configureLaunchers: options.cdpActions?.configureLaunchers || configureLaunchers,
    restoreLaunchers: options.cdpActions?.restoreLaunchers || restoreLaunchers,
    manualLaunchCommand: options.cdpActions?.manualLaunchCommand || manualLaunchCommand,
    scheduleRelaunchWithDebugPort: options.cdpActions?.scheduleRelaunchWithDebugPort || scheduleRelaunchWithDebugPort,
    verifyRelaunchStarted: options.cdpActions?.verifyRelaunchStarted || verifyRelaunchStarted,
    getLauncherStatus: options.cdpActions?.getLauncherStatus || getLauncherStatus
  };

  const sessions = new Map();
  const nonHubTargets = new Map();

  let running = false;
  let pollTimer = null;
  let pollInFlight = false;
  let connected = false;
  let everConnected = false;
  let lastError = '';
  let lastPortFile = resolvePortFile();
  let missingPortPolls = 0;
  let autoActivateAttempted = false;
  let nextAutoActivateAt = 0;
  let autoActivateInFlight = false;
  let recordedReadyOnce = false;

  function getClientPublicSettings() {
    const s = getSettings();
    const ds = s?.modules?.devServers || {};
    const ins = s?.modules?.insights || {};
    return {
      enabled: Boolean(isOverviewEnabledFn()),
      globalEnabled: Boolean(s?.enabled),
      autoDetectEnabled: ds.autoDetectEnabled !== false,
      showOtherWorkspaces: ds.showOtherWorkspaces !== false,
      maxLogLines: Number.isInteger(ds.maxLogLines) ? ds.maxLogLines : 1000,
      readyTimeoutSec: Number.isInteger(ds.readyTimeoutSec) ? ds.readyTimeoutSec : 30,
      insights: {
        enabled: ins.enabled !== false,
        sessionTabsEnabled: ins.sessionTabsEnabled !== false,
        resetTabOnConversationChange: ins.resetTabOnConversationChange !== false,
        fleetTabVisibility: typeof ins.fleetTabVisibility === 'string' && ins.fleetTabVisibility
          ? ins.fleetTabVisibility
          : 'always',
        defaultOverviewRange: typeof ins.defaultOverviewRange === 'string' && ins.defaultOverviewRange
          ? ins.defaultOverviewRange
          : 'cycle',
        defaultTimelineGranularity: typeof ins.defaultTimelineGranularity === 'string' && ins.defaultTimelineGranularity
          ? ins.defaultTimelineGranularity
          : 'turn',
        defaultTimelineMode: typeof ins.defaultTimelineMode === 'string' && ins.defaultTimelineMode
          ? ins.defaultTimelineMode
          : 'total',
        contextPlacement: typeof ins.contextPlacement === 'string' && ins.contextPlacement
          ? ins.contextPlacement
          : 'all',
        overviewAutoSteps: typeof ins.overviewAutoSteps === 'number' && Number.isFinite(ins.overviewAutoSteps) && ins.overviewAutoSteps >= 0
          ? Math.floor(ins.overviewAutoSteps)
          : 200,
        defaultDeltaBase: typeof ins.defaultDeltaBase === 'string' && ins.defaultDeltaBase
          ? ins.defaultDeltaBase
          : 'turn',
        defaultToolSort: typeof ins.defaultToolSort === 'string' && ins.defaultToolSort
          ? ins.defaultToolSort
          : 'size',
        defaultFileSort: typeof ins.defaultFileSort === 'string' && ins.defaultFileSort
          ? ins.defaultFileSort
          : 'count',
        contextJumpEnabled: ins.contextJumpEnabled !== false,
        contextModalShortcut: typeof ins.contextModalShortcut === 'string' && ins.contextModalShortcut.trim()
          ? ins.contextModalShortcut.trim()
          : 'Ctrl+Alt+K',
        accountEmailPrivacy: ins.accountEmailPrivacy === 'mask' || ins.accountEmailPrivacy === 'show'
          ? ins.accountEmailPrivacy
          : 'auto',
        numberFormat: ins.numberFormat === 'zh' ? 'zh' : 'en'
      }
    };
  }

  function buildPanelStatePayload(now = Date.now()) {
    const settings = loadSettings({ dataDir });
    const installedVersion = readInstalledVersion(pluginRoot, version);
    const freshness = settings.modules.quotaGuard.quota.freshnessMinutes;
    const quota = readQuotaSamples({
      quotaSamplesPath,
      dataDir,
      appDataDir,
      freshnessMinutes: freshness,
      now
    });
    const quotaHistory = readQuotaHistory({
      quotaSamplesPath,
      dataDir,
      appDataDir,
      rangeDays: 30,
      includeCheckpoints: false,
      limit: 500,
      freshnessMinutes: freshness,
      now
    });
    const pricingCache = readPricingCache({ dataDir });
    const pricingInfo = {
      status: pricingCache.status,
      checkedAt: pricingCache.checkedAt,
      rateCount: pricingCache.rates.length
    };
    const events = readEvents({ dataDir, limit: 200 });
    const routingStats = readRoutingStats({ dataDir });
    const cacheStats = readCacheStats({ dataDir, now });
    const totalSavedUsd = Number(
      events.reduce((sum, item) => sum + (Number(item.estimatedSavedUsd) || 0), 0).toFixed(2)
    );
    const repoSlug = settings.autoUpdate?.repository || 'jlxzl/TianGong';
    const updateState = reconcileReleaseNotesState({
      dataDir,
      pluginRoot,
      currentVersion: installedVersion,
      repository: repoSlug,
      now
    });
    const hostPrivacyInfo = detectHostHideAccountEmail();

    return {
      version: installedVersion,
      repositoryUrl: `https://github.com/${repoSlug}`,
      dataDir: getPluginDataDir(dataDir),
      settings,
      hostPrivacy: {
        hideAccountEmail: Boolean(hostPrivacyInfo.hidden),
        detected: Boolean(hostPrivacyInfo.detected),
        source: hostPrivacyInfo.source || ''
      },
      quota,
      quotaHistory,
      pricingInfo,
      events,
      totalSavedUsd,
      routingStats,
      cacheStats,
      updateState,
      catalog: {
        models: MODEL_CATALOG,
        effortLabels: EFFORT_LABELS,
        researchSubagentModels: RESEARCH_SUBAGENT_MODELS
      }
    };
  }

  let cachedPluginTax = null;
  const resolveCapabilitiesPluginTax = ({ workspaceRoot = '', force = false } = {}) => {
    const now = Date.now();
    const normWs = String(workspaceRoot || '').trim();
    if (
      !force &&
      cachedPluginTax &&
      cachedPluginTax.workspaceRoot === normWs &&
      now - cachedPluginTax.at < PLUGIN_TAX_CACHE_TTL_MS
    ) {
      return cachedPluginTax.report;
    }
    const report = buildPluginContextTaxReport({ appDataDir, workspaceRoot: normWs });
    cachedPluginTax = { workspaceRoot: normWs, at: now, report };
    return report;
  };

  function buildRuntimeHealthPayload(now = Date.now()) {
    const settings = loadSettings({ dataDir });
    const installedVersion = readInstalledVersion(pluginRoot, version);
    const updateState = readUpdateState({ dataDir, currentVersion: installedVersion, now });
    const cdp = getStatus();
    const launcher = cdpActions.getLauncherStatus({ dataDir });
    const snapshot = buildServicesSnapshot({
      startedAt: sidecarStartedAt,
      pid: process.pid,
      version: installedVersion,
      dataDir: getPluginDataDir(dataDir),
      appDataDir,
      quotaSamplesPath,
      settings,
      cdpStatus: cdp,
      launcherStatus: launcher,
      runningCount: computeRunningCount(),
      updateState,
      workers: getServiceWorkers() || {},
      now
    });
    return {
      ...snapshot,
      manualCommand: cdpActions.manualLaunchCommand()
    };
  }

  function computeRunningCount() {
    const runningList = typeof supervisor.listAllRunning === 'function'
      ? supervisor.listAllRunning()
      : [];
    const active = runningList.filter(
      (item) => item && (
        item.status === 'running' ||
        item.status === 'starting' ||
        item.status === 'stopping' ||
        item.status === 'attached'
      )
    ).length;
    if (active === 0 && typeof supervisor.hasRunningServers === 'function' && supervisor.hasRunningServers()) {
      return 1;
    }
    return active;
  }

  async function notifySettingsChanged() {
    if (onSettingsUpdated) {
      await Promise.resolve(onSettingsUpdated()).catch(() => {});
    } else {
      await broadcastEvent('settings-changed', getClientPublicSettings());
    }
  }

  function getCandidateHosts() {
    if (Array.isArray(options.cdpHosts) && options.cdpHosts.length > 0) {
      return options.cdpHosts;
    }
    const hosts = ['127.0.0.1'];
    const envHost = String(options.env?.ANTIGRAVITY_CDP_HOST || process.env.ANTIGRAVITY_CDP_HOST || '').trim();
    if (envHost && !hosts.includes(envHost)) {
      hosts.push(envHost);
    }
    if (isWslEnvironment({ platform: options.platform, env: options.env })) {
      const gw = detectWslHostGatewayIp();
      if (gw && !hosts.includes(gw)) {
        hosts.push(gw);
      }
    }
    return hosts;
  }

  async function dispatchRpc(method, params = {}) {
    switch (method) {
      case 'servers.ping':
        return {
          ok: true,
          version,
          pid: process.pid,
          settings: getClientPublicSettings()
        };

      case 'servers.list': {
        if (typeof params?.workspaceRoot !== 'string' || !params.workspaceRoot.trim()) {
          throw new Error('缺少工作区路径 workspaceRoot。');
        }
        const pubSettings = getClientPublicSettings();
        const includeDetected = typeof params.includeDetected === 'boolean'
          ? params.includeDetected
          : pubSettings.autoDetectEnabled;
        const listed = await supervisor.listWorkspace(params.workspaceRoot, { includeDetected });
        return {
          ...listed,
          settings: pubSettings
        };
      }

      case 'servers.configure': {
        if (typeof params?.workspaceRoot !== 'string' || !params.workspaceRoot.trim()) {
          throw new Error('缺少工作区路径 workspaceRoot。');
        }
        const action = params.action || 'upsert';
        if (action === 'delete') {
          const rawName = typeof params.name === 'string' && params.name.trim()
            ? params.name.trim()
            : (typeof params.config?.name === 'string' ? params.config.name.trim() : '');
          if (!rawName) {
            throw new Error('待删除的服务名称不能为空。');
          }
          await supervisor.stopServer(params.workspaceRoot, rawName);
          const delRes = deleteServerConfig(params.workspaceRoot, rawName, {
            target: params.target || 'auto',
            dataDir
          });
          const listed = await supervisor.listWorkspace(params.workspaceRoot);
          void broadcastEvent('server-state', { workspaceRoot: listed.workspaceRoot, refresh: true });
          return {
            saved: true,
            deleted: delRes.deleted,
            source: delRes.source,
            servers: listed.servers
          };
        }
        if (action === 'upsert') {
          if (!params.config || typeof params.config !== 'object' || Array.isArray(params.config)) {
            throw new Error('缺少合法的服务配置对象 config。');
          }
          const upRes = upsertServerConfig(params.workspaceRoot, params.config, {
            target: params.target || 'launch.json',
            dataDir
          });
          const listed = await supervisor.listWorkspace(params.workspaceRoot);
          void broadcastEvent('server-state', { workspaceRoot: listed.workspaceRoot, refresh: true });
          return {
            saved: true,
            targetPath: upRes.targetPath,
            source: upRes.source,
            config: upRes.config,
            servers: listed.servers
          };
        }
        throw new Error(`不支持的配置操作：${String(action)}`);
      }

      case 'servers.start': {
        if (typeof params?.workspaceRoot !== 'string' || !params.workspaceRoot.trim()) {
          throw new Error('缺少工作区路径 workspaceRoot。');
        }
        if (typeof params?.name !== 'string' || !params.name.trim()) {
          throw new Error('缺少服务名称 name。');
        }
        return supervisor.startServer(params.workspaceRoot, params.name, {
          restart: Boolean(params.restart),
          waitForReady: params.waitForReady !== false,
          timeoutSec: params.timeoutSec
        });
      }

      case 'servers.stop': {
        if (typeof params?.workspaceRoot !== 'string' || !params.workspaceRoot.trim()) {
          throw new Error('缺少工作区路径 workspaceRoot。');
        }
        if (typeof params?.name !== 'string' || !params.name.trim()) {
          throw new Error('缺少服务名称 name。');
        }
        const trimmedName = params.name.trim();
        const res = await supervisor.stopServer(params.workspaceRoot, trimmedName);
        const listed = await supervisor.listWorkspace(params.workspaceRoot);
        return {
          stopped: res.stopped ? [trimmedName] : [],
          server: res.server,
          servers: listed.servers
        };
      }

      case 'servers.stopAll': {
        if (typeof params?.workspaceRoot === 'string' && params.workspaceRoot.trim()) {
          return supervisor.stopWorkspaceAll(params.workspaceRoot);
        }
        const resAll = await supervisor.stopAll();
        return {
          stopped: resAll.stopped,
          servers: []
        };
      }

      case 'servers.logs': {
        if (typeof params?.workspaceRoot !== 'string' || !params.workspaceRoot.trim()) {
          throw new Error('缺少工作区路径 workspaceRoot。');
        }
        if (typeof params?.name !== 'string' || !params.name.trim()) {
          throw new Error('缺少服务名称 name。');
        }
        return supervisor.getLogs(params.workspaceRoot, params.name, {
          sinceSeq: params.sinceSeq,
          tail: params.tail,
          stream: params.stream,
          grep: params.grep
        });
      }

      case 'servers.clearLogs': {
        if (typeof params?.workspaceRoot !== 'string' || !params.workspaceRoot.trim()) {
          throw new Error('缺少工作区路径 workspaceRoot。');
        }
        if (typeof params?.name !== 'string' || !params.name.trim()) {
          throw new Error('缺少服务名称 name。');
        }
        return supervisor.clearLogs(params.workspaceRoot, params.name);
      }

      case 'servers.openUrl':
        return openUrlInBrowser(params?.url, { openUrlFn });

      case 'servers.openConfig':
        return openConfigFile(params?.workspaceRoot, params?.source, {
          dataDir,
          openFileFn
        });

      case 'panel.getState': {
        if (params?.refreshQuota === true) {
          const tasks = [];
          if (onRefreshQuota) {
            tasks.push(Promise.resolve(onRefreshQuota({ force: true })).catch(() => {}));
          }
          if (onRefreshCacheStats) {
            tasks.push(Promise.resolve(onRefreshCacheStats()).catch(() => {}));
          }
          if (tasks.length > 0) {
            await Promise.all(tasks);
          }
          return buildPanelStatePayload();
        }
        if (onRefreshQuota) {
          const initial = buildPanelStatePayload();
          if (!initial.quota?.available) {
            await Promise.resolve(onRefreshQuota({ force: false })).catch(() => {});
            return buildPanelStatePayload();
          }
          return initial;
        }
        return buildPanelStatePayload();
      }

      case 'panel.saveSettings': {
        const patch = params?.patch;
        if (patch !== undefined && (!patch || typeof patch !== 'object' || Array.isArray(patch))) {
          throw new Error('保存配置参数 patch 必须为对象。');
        }
        const saved = saveSettings(patch || {}, { dataDir });
        await notifySettingsChanged();
        const state = buildPanelStatePayload();
        return {
          savedAt: Date.now(),
          settings: saved,
          quota: state.quota,
          updateState: state.updateState
        };
      }

      case 'panel.resetSettings': {
        const settings = resetSettings({ dataDir });
        await notifySettingsChanged();
        const state = buildPanelStatePayload();
        return {
          savedAt: Date.now(),
          settings,
          quota: state.quota,
          updateState: state.updateState
        };
      }

      case 'panel.getQuotaHistory': {
        const settings = loadSettings({ dataDir });
        const freshness = settings.modules.quotaGuard.quota.freshnessMinutes;
        const allowedRangeDays = new Set([0, 7, 14, 30, 90, 180, 365]);
        const rawInput = params?.rangeDays;
        const hasRangeInput = rawInput !== null && rawInput !== undefined && typeof rawInput !== 'boolean' && String(rawInput).trim() !== '';
        const rawRange = hasRangeInput ? Number(rawInput) : NaN;
        const rangeDays = Number.isFinite(rawRange) && allowedRangeDays.has(rawRange)
          ? rawRange
          : 30;
        const pool = params?.pool === 'gemini' || params?.pool === '3p' || params?.pool === 'all'
          ? params.pool
          : '';
        const win = params?.window === '5h' || params?.window === 'weekly' ? params.window : '';
        const accountEmail = typeof params?.accountEmail === 'string' ? params.accountEmail.trim() : '';
        const rawLimit = Number(params?.limit);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(3000, Math.round(rawLimit))) : 1500;
        return readQuotaHistory({
          quotaSamplesPath,
          dataDir,
          appDataDir,
          pool,
          window: win,
          accountEmail,
          rangeDays,
          includeCheckpoints: false,
          limit,
          freshnessMinutes: freshness
        });
      }

      case 'panel.getQuotaCycleDetail': {
        const cycleKey = typeof params?.cycleKey === 'string' ? params.cycleKey.trim() : '';
        if (!cycleKey) {
          throw createInvalidParamsError('缺少周期标识 cycleKey。');
        }
        const settings = loadSettings({ dataDir });
        const freshness = settings.modules.quotaGuard.quota.freshnessMinutes;
        return readQuotaCycleDetail({
          cycleKey,
          quotaSamplesPath,
          dataDir,
          appDataDir,
          resetTimeMs: Number(params?.resetTimeMs || 0),
          lastAt: Number(params?.lastAt || 0),
          freshnessMinutes: freshness
        });
      }

      case 'panel.getEvents': {
        const rawLimit = Number(params?.limit);
        const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 200 ? rawLimit : 200;
        const events = readEvents({
          dataDir,
          limit,
          event: typeof params?.event === 'string' ? params.event : '',
          action: typeof params?.action === 'string' ? params.action : '',
          rule: typeof params?.rule === 'string' ? params.rule : ''
        });
        const routingStats = readRoutingStats({ dataDir });
        const cacheStats = readCacheStats({ dataDir });
        const totalSavedUsd = Number(
          events.reduce((sum, item) => sum + (Number(item.estimatedSavedUsd) || 0), 0).toFixed(2)
        );
        return { events, totalSavedUsd, routingStats, cacheStats };
      }

      case 'panel.clearEvents': {
        const clearedEvents = clearEvents({ dataDir });
        let clearedStats = true;
        let routingStats;
        if (params?.resetRoutingStats === true) {
          const resetRes = resetRoutingStats({ dataDir });
          clearedStats = resetRes !== null;
          routingStats = resetRes || readRoutingStats({ dataDir });
        } else {
          routingStats = readRoutingStats({ dataDir });
        }
        const cacheStats = readCacheStats({ dataDir });
        const cleared = clearedEvents && clearedStats;
        const events = clearedEvents ? [] : readEvents({ dataDir, limit: 200 });
        const totalSavedUsd = clearedEvents
          ? 0
          : Number(events.reduce((sum, item) => sum + (Number(item.estimatedSavedUsd) || 0), 0).toFixed(2));
        return { cleared, events, totalSavedUsd, routingStats, cacheStats };
      }

      case 'panel.checkUpdate': {
        const currentVersion = readInstalledVersion(pluginRoot, version);
        const { result, state } = await runUpdateCheck({
          dataDir,
          pluginRoot,
          currentVersion,
          fetcher: updaterFetcher
        });
        if (onUpdateStateWritten) onUpdateStateWritten();
        void broadcastEvent('update-state-changed', { updateState: state });
        return { result, updateState: state };
      }

      case 'panel.getReleaseNotes': {
        const currentVersion = readInstalledVersion(pluginRoot, version);
        const limit = Number.isFinite(Number(params?.limit)) ? Number(params.limit) : 12;
        return readRecentReleaseNotes({
          pluginRoot,
          dataDir,
          currentVersion,
          limit
        });
      }

      case 'panel.ackUpdateNotes': {
        const currentVersion = readInstalledVersion(pluginRoot, version);
        const targetVersion = typeof params?.version === 'string' ? params.version : '';
        const updateState = acknowledgeReleaseNotes({
          dataDir,
          version: targetVersion,
          currentVersion
        });
        if (onUpdateStateWritten) onUpdateStateWritten();
        void broadcastEvent('update-state-changed', { updateState });
        return { acknowledged: true, updateState };
      }

      case 'panel.applyUpdate': {
        const currentVersion = readInstalledVersion(pluginRoot, version);
        let willSelfRestart = false;
        let selfRestartTriggered = false;
        let selfRestartFallbackTimer = null;
        const scheduleSelfRestart = (delayMs = 120) => {
          if (!willSelfRestart || selfRestartTriggered || !onRequestSelfRestart) return;
          selfRestartTriggered = true;
          if (selfRestartFallbackTimer) {
            clearTimeout(selfRestartFallbackTimer);
            selfRestartFallbackTimer = null;
          }
          const t = setTimeout(() => {
            void Promise.resolve(onRequestSelfRestart()).catch(() => {});
          }, delayMs);
          if (typeof t.unref === 'function') t.unref();
        };
        try {
          const outcome = await runUpdateInstall({
            dataDir,
            pluginRoot,
            currentVersion,
            triggerSource: 'manual',
            fetcher: updaterFetcher,
            ...(updaterRestartFn ? { restartFn: updaterRestartFn } : {}),
            stopSidecarFn: async () => {
              const busy = typeof supervisor.hasRunningServers === 'function'
                ? supervisor.hasRunningServers()
                : computeRunningCount() > 0;
              if (busy) {
                return { stopped: 0, skippedBusy: 1 };
              }
              if (onRequestSelfRestart) {
                willSelfRestart = true;
                // 兜底上限 6s（覆盖 deferRestartMs=350ms + restartFn 5s 网络超时）：既不抢跑 patchRestart 落盘，又防止异常卡死无法重载
                selfRestartFallbackTimer = setTimeout(() => {
                  scheduleSelfRestart(0);
                }, 6000);
                if (typeof selfRestartFallbackTimer.unref === 'function') selfRestartFallbackTimer.unref();
              }
              return { stopped: 1, skippedBusy: 0 };
            },
            onAfterRestart: () => {
              if (onUpdateStateWritten) onUpdateStateWritten();
              if (willSelfRestart) {
                scheduleSelfRestart(250);
              } else {
                // 开发服务繁忙保留旧 Sidecar 进程时，若延迟 MCP 重启失败写入了 needsManualRefresh=true，立即补推最新状态给前端
                const latestState = readUpdateState({
                  dataDir,
                  currentVersion: readInstalledVersion(pluginRoot, version)
                });
                void broadcastEvent('update-state-changed', { updateState: latestState });
              }
            },
            deferRestartMs: 350
          });
          if (onUpdateStateWritten) onUpdateStateWritten();
          // 仅在 Sidecar 不自停（如存在活跃开发服务保留旧进程）时立即广播更新弹窗；
          // 即将自停重启的场景交由重启后的新版 Sidecar 稳定弹出一次，彻底消除 450ms 闪烁重弹
          if (outcome?.state && !willSelfRestart) {
            void broadcastEvent('update-state-changed', { updateState: outcome.state });
          }
          return {
            updated: outcome.updated,
            fromVersion: outcome.fromVersion || currentVersion,
            toVersion: outcome.toVersion || currentVersion,
            filesUpdated: outcome.filesUpdated || 0,
            restarted: Boolean(outcome.restart?.restarted),
            restartScheduled: Boolean(outcome.restart?.scheduled),
            needsManualRefresh: Boolean(outcome.restart?.needsManualRefresh),
            updateState: outcome.state
          };
        } catch (err) {
          if (selfRestartFallbackTimer) {
            clearTimeout(selfRestartFallbackTimer);
            selfRestartFallbackTimer = null;
          }
          if (onUpdateStateWritten) onUpdateStateWritten();
          const updateState = readUpdateState({ dataDir, currentVersion });
          return {
            updated: false,
            error: String(err?.message || '更新失败'),
            updateState
          };
        }
      }

      case 'panel.devServersStatus': {
        const cdp = getStatus();
        const runningList = typeof supervisor.listAllRunning === 'function'
          ? supervisor.listAllRunning()
          : [];
        return {
          sidecarReady: true,
          sidecarError: '',
          health: {
            id: 'tiangong-bridge',
            version,
            pid: process.pid,
            cdp,
            launcher: cdpActions.getLauncherStatus({ dataDir }),
            runningCount: computeRunningCount(),
            settingsEnabled: Boolean(isOverviewEnabledFn())
          },
          running: runningList,
          manualCommand: cdpActions.manualLaunchCommand()
        };
      }

      case 'panel.devServersAction': {
        const action = typeof params?.action === 'string' ? params.action.trim() : '';
        if (action === 'stopAll') {
          const res = typeof params?.workspaceRoot === 'string' && params.workspaceRoot.trim()
            ? await supervisor.stopWorkspaceAll(params.workspaceRoot)
            : await supervisor.stopAll();
          return { ...res, ok: true, action };
        }
        if (action === 'openUrl') {
          if (typeof params?.url !== 'string' || !params.url.trim()) {
            throw new Error('打开预览地址必须提供 url。');
          }
          const opened = await openUrlInBrowser(params.url, { openUrlFn });
          return { ...opened, ok: true, action };
        }
        if (typeof params?.workspaceRoot !== 'string' || !params.workspaceRoot.trim() || typeof params?.name !== 'string' || !params.name.trim()) {
          throw new Error(`执行 ${action || '未知'} 操作必须提供 workspaceRoot 与 name。`);
        }
        if (action === 'start' || action === 'restart') {
          const started = await supervisor.startServer(params.workspaceRoot, params.name, {
            restart: action === 'restart',
            waitForReady: true
          });
          return { ...started, ok: true, action };
        }
        if (action === 'stop') {
          const stopped = await supervisor.stopServer(params.workspaceRoot, params.name);
          return { ...stopped, ok: true, action };
        }
        if (action === 'logs') {
          const logs = supervisor.getLogs(params.workspaceRoot, params.name, {
            tail: params.tail ?? 200,
            sinceSeq: params.sinceSeq,
            stream: params.stream,
            grep: params.grep
          });
          return { ...logs, ok: true, action };
        }
        throw new Error(`不支持的服务器操作：${action}`);
      }

      case 'panel.devServersCdpAction': {
        const action = typeof params?.action === 'string' ? params.action.trim() : '';
        if (action === 'patchLaunchers') {
          const resPatch = await cdpActions.configureLaunchers({ dataDir });
          return {
            ok: true,
            action,
            ...resPatch,
            launcher: cdpActions.getLauncherStatus({ dataDir })
          };
        }
        if (action === 'restoreLaunchers') {
          const resRestore = await cdpActions.restoreLaunchers({ dataDir });
          return {
            ok: true,
            action,
            ...resRestore,
            launcher: cdpActions.getLauncherStatus({ dataDir })
          };
        }
        if (action === 'relaunchWithCdp') {
          const scheduled = await cdpActions.scheduleRelaunchWithDebugPort({ dataDir });
          let verified = null;
          if (scheduled?.scheduled) {
            verified = await cdpActions.verifyRelaunchStarted(scheduled, { dataDir });
          }
          const ok = Boolean(scheduled?.scheduled && (verified ? verified.ok : true));
          const reason = verified?.reason || scheduled?.reason || '';
          const error = ok
            ? ''
            : (verified?.blocked || (verified && verified.ok === false)
              ? '重启器未能在预期时间内响应（可能被安全软件拦截，已暂时熔断），请改用手动启动命令。'
              : `未能调度自动重启（${reason || '未知原因'}），请改用手动启动命令。`);
          return {
            ok,
            action,
            scheduled: Boolean(scheduled?.scheduled),
            target: scheduled?.target || '',
            launchMethod: scheduled?.launchMethod || '',
            reason,
            error,
            verified,
            manualCommand: cdpActions.manualLaunchCommand(),
            launcher: cdpActions.getLauncherStatus({ dataDir })
          };
        }
        if (action === 'getManualCommand') {
          return {
            ok: true,
            action,
            command: cdpActions.manualLaunchCommand()
          };
        }
        throw new Error(`不支持的 CDP 操作：${action}`);
      }

      case 'panel.getRuntimeHealth': {
        return buildRuntimeHealthPayload();
      }

      case 'panel.getCapabilities': {
        const settings = loadSettings({ dataDir });
        let workspaceRoot = typeof params?.workspaceRoot === 'string' ? params.workspaceRoot.trim() : '';
        if (!workspaceRoot) {
          try {
            const running = supervisor?.listAllRunning?.() || [];
            if (running.length > 0 && typeof running[0]?.workspaceRoot === 'string') {
              workspaceRoot = running[0].workspaceRoot.trim();
            }
          } catch {
            workspaceRoot = '';
          }
        }
        const pluginContextTax = resolveCapabilitiesPluginTax({
          workspaceRoot,
          force: Boolean(params?.force)
        });
        return buildCapabilitiesSnapshot({
          pluginRoot,
          settings,
          dataDir,
          appDataDir,
          workspaceRoot,
          pluginContextTaxOverride: pluginContextTax
        });
      }

      case 'panel.runServiceTask': {
        const taskId = typeof params?.taskId === 'string' ? params.taskId.trim() : '';
        const allowedTasks = new Set(['quotaSampler', 'cacheMonitor', 'contextLedger', 'pricingSync', 'autoUpdate']);
        if (!allowedTasks.has(taskId)) {
          throw createInvalidParamsError(`不支持的后台任务标识：${taskId || '空'}`);
        }

        const now = Date.now();
        let normalizedDetail = { ok: false, skipped: false, reason: '' };
        if (taskId === 'quotaSampler') {
          const raw = onRefreshQuota ? await Promise.resolve(onRefreshQuota({ force: true })) : null;
          const d = raw && typeof raw === 'object' ? raw : { ok: false, skipped: false, reason: 'sampler_unavailable' };
          normalizedDetail = {
            ok: Boolean(d.ok),
            skipped: Boolean(d.skipped),
            reason: typeof d.reason === 'string' ? d.reason : ''
          };
        } else if (taskId === 'cacheMonitor') {
          const raw = onRefreshCacheStats ? await Promise.resolve(onRefreshCacheStats({ force: true })) : null;
          const d = raw && typeof raw === 'object' ? raw : scanCacheTelemetryOnce({ dataDir, appDataDir, now });
          normalizedDetail = {
            ok: Boolean(d?.ok),
            skipped: Boolean(d?.skipped),
            reason: typeof d?.reason === 'string' ? d.reason : ''
          };
        } else if (taskId === 'contextLedger') {
          let raw = onRefreshContextLedger ? await Promise.resolve(onRefreshContextLedger({ force: true })) : null;
          if (!raw || typeof raw !== 'object') {
            try {
              scanPrefixFingerprintsOnce({ dataDir, appDataDir, now });
            } catch {
              // Fail-Open
            }
            raw = scanContextLedgerOnce({ dataDir, appDataDir, now });
          }
          normalizedDetail = {
            ok: Boolean(raw?.ok),
            skipped: Boolean(raw?.skipped),
            reason: typeof raw?.reason === 'string' ? raw.reason : ''
          };
        } else if (taskId === 'pricingSync') {
          const raw = onRefreshPricing ? await Promise.resolve(onRefreshPricing({ force: true })) : null;
          const d = raw && typeof raw === 'object'
            ? raw
            : await refreshPricingCache({ dataDir, fetcher: updaterFetcher, force: true, now });
          normalizedDetail = {
            ok: Boolean(d?.ok),
            skipped: Boolean(d?.skipped),
            reason: typeof d?.reason === 'string' ? d.reason : ''
          };
        } else if (taskId === 'autoUpdate') {
          const currentVersion = readInstalledVersion(pluginRoot, version);
          const outcome = await runUpdateCheck({
            dataDir,
            pluginRoot,
            currentVersion,
            fetcher: updaterFetcher
          });
          const st = String(outcome?.result?.status || outcome?.state?.status || 'failed');
          const isOk = st === 'available' || st === 'current' || st === 'no-release';
          const reason = isOk ? '' : String(outcome?.result?.error || outcome?.state?.error || st);
          normalizedDetail = { ok: isOk, skipped: false, reason };
        }

        const ok = normalizedDetail.ok;
        const state = buildPanelStatePayload();
        return {
          ok,
          taskId,
          detail: normalizedDetail,
          runtimeHealth: buildRuntimeHealthPayload(),
          panelStateSlice: {
            quota: state.quota,
            quotaHistory: state.quotaHistory,
            pricingInfo: state.pricingInfo,
            cacheStats: state.cacheStats,
            updateState: state.updateState
          }
        };
      }

      case 'panel.openExternalUrl':
        return openExternalUrlInBrowser(params?.url, { openUrlFn });

      case 'panel.reportHostByokState': {
        if (typeof params?.active !== 'boolean') {
          throw createInvalidParamsError('参数 active 必须为布尔值。');
        }
        const source = typeof params?.source === 'string' && params.source.trim()
          ? params.source.trim().slice(0, 64)
          : 'host_redux';
        const now = Date.now();
        let res = null;
        if (quotaSamplesPath) {
          const jsonPath = getByokStateJsonPath(quotaSamplesPath);
          res = recordByokStateJsonFile(jsonPath, params.active, { source, now });
        } else {
          try {
            res = recordByokStateInStore(params.active, {
              source,
              dataDir,
              appDataDir,
              now
            });
          } catch {
            res = recordByokStateJsonFile(
              join(getPluginDataDir(dataDir), 'byok-state.json'),
              params.active,
              { source, now }
            );
          }
        }
        if (res?.changed || params?.forceBroadcast === true) {
          const settings = loadSettings({ dataDir });
          const freshness = settings.modules.quotaGuard.quota.freshnessMinutes;
          const quota = readQuotaSamples({
            quotaSamplesPath,
            dataDir,
            appDataDir,
            freshnessMinutes: freshness,
            now
          });
          const history = readQuotaHistory({
            quotaSamplesPath,
            dataDir,
            appDataDir,
            rangeDays: 30,
            includeCheckpoints: false,
            limit: 500,
            freshnessMinutes: freshness,
            now
          });
          void broadcastEvent('quota-updated', { ...quota, history });
        }
        return {
          ok: Boolean(res?.state?.detected),
          changed: Boolean(res?.changed),
          byok: res?.state || {
            active: params.active,
            detected: true,
            source,
            updatedAt: now
          }
        };
      }

      case INSIGHTS_RPC_METHODS.overview: {
        if (params?.forceRefresh === true) {
          try {
            scanPrefixFingerprintsOnce({ dataDir, appDataDir });
          } catch {
            // Fail-Open：忽略前缀指纹刷新异常
          }
          try {
            scanContextLedgerOnce({ dataDir, appDataDir });
          } catch {
            // Fail-Open：忽略账本刷新异常
          }
        }
        const overviewParams = {
          ...(params && typeof params === 'object' ? params : {}),
          ...(params?.startDate !== undefined ? { startDate: params.startDate } : {}),
          ...(params?.endDate !== undefined ? { endDate: params.endDate } : {}),
          ...(params?.coverage !== undefined ? { coverage: params.coverage } : {}),
          ...(params?.pick !== undefined ? { pick: params.pick } : {}),
          ...(params?.forceRefresh === true ? { forceRefresh: false } : {})
        };
        return await queryInsightsOverview(overviewParams, { dataDir, appDataDir });
      }

      case INSIGHTS_RPC_METHODS.session: {
        if (typeof params?.conversationId !== 'string' || !params.conversationId.trim()) {
          throw createInvalidParamsError('缺少会话 ID conversationId。');
        }
        return await readSessionDetailAsync(params.conversationId.trim(), {
          dataDir,
          appDataDir,
          granularity: params?.granularity,
          forceRefresh: Boolean(params?.forceRefresh)
        });
      }

      case INSIGHTS_RPC_METHODS.stepDetail: {
        if (typeof params?.conversationId !== 'string' || !params.conversationId.trim()) {
          throw createInvalidParamsError('缺少会话 ID conversationId。');
        }
        if (!Number.isInteger(params?.stepIndex) || params.stepIndex < 0) {
          throw createInvalidParamsError('步骤索引 stepIndex 必须为非负整数。');
        }
        return await readSessionStepDetail(params.conversationId.trim(), params.stepIndex, {
          appDataDir,
          includeFull: Boolean(params?.includeFull)
        });
      }

      case INSIGHTS_RPC_METHODS.fleet: {
        if (typeof params?.conversationId !== 'string' || !params.conversationId.trim()) {
          throw createInvalidParamsError('缺少会话 ID conversationId。');
        }
        return await readSessionFleetAsync(params.conversationId.trim(), {
          dataDir,
          appDataDir,
          forceRefresh: Boolean(params?.forceRefresh)
        });
      }

      case INSIGHTS_RPC_METHODS.previewFile: {
        if (typeof params?.conversationId !== 'string' || !params.conversationId.trim()) {
          throw createInvalidParamsError('缺少会话 ID conversationId。');
        }
        if (typeof params?.filePath !== 'string' || !params.filePath.trim()) {
          throw createInvalidParamsError('缺少预览文件路径 filePath。');
        }
        if (params?.workspaceRoot !== undefined && typeof params.workspaceRoot !== 'string') {
          throw createInvalidParamsError('工作区路径 workspaceRoot 必须为字符串。');
        }
        return await previewSessionFile({
          conversationId: params.conversationId.trim(),
          filePath: params.filePath,
          workspaceRoot: params?.workspaceRoot,
          appDataDir,
          allowUnboundWorkspaceRoot: false
        });
      }

      case INSIGHTS_RPC_METHODS.sessionDelta: {
        if (typeof params?.conversationId !== 'string' || !params.conversationId.trim()) {
          throw createInvalidParamsError('缺少会话 ID conversationId。');
        }
        if (
          params?.seq !== undefined &&
          params.seq !== null &&
          (!Number.isInteger(params.seq) || params.seq < 0)
        ) {
          throw createInvalidParamsError('步骤序号 seq 必须为非负整数或 null。');
        }
        if (
          params?.baseSeq !== undefined &&
          params.baseSeq !== null &&
          (!Number.isInteger(params.baseSeq) || params.baseSeq < 0)
        ) {
          throw createInvalidParamsError('基准步骤序号 baseSeq 必须为非负整数或 null。');
        }
        if (
          params?.baseMode !== undefined &&
          (typeof params.baseMode !== 'string' || !DELTA_BASE_MODES.includes(params.baseMode))
        ) {
          throw createInvalidParamsError('对比基线模式 baseMode 必须为 step 或 turn。');
        }
        return await readSessionDelta(params.conversationId.trim(), {
          seq: params?.seq ?? null,
          baseSeq: params?.baseSeq ?? null,
          baseMode: params?.baseMode ?? 'turn',
          dataDir,
          appDataDir
        });
      }

      case INSIGHTS_RPC_METHODS.sessionHistory: {
        if (typeof params?.conversationId !== 'string' || !params.conversationId.trim()) {
          throw createInvalidParamsError('缺少会话 ID conversationId。');
        }
        const part = params?.part === undefined ? 'steps' : params.part;
        if (typeof part !== 'string' || !SESSION_HISTORY_PARTS.includes(part)) {
          throw createInvalidParamsError('历史分区 part 必须为 steps / events / files / commands 之一。');
        }
        if (
          params?.beforeStepIndex !== undefined &&
          params.beforeStepIndex !== null &&
          (!Number.isInteger(params.beforeStepIndex) || params.beforeStepIndex < 0)
        ) {
          throw createInvalidParamsError('分页游标 beforeStepIndex 必须为非负整数或 null。');
        }
        if (
          params?.limit !== undefined &&
          (!Number.isInteger(params.limit) || params.limit < 1)
        ) {
          throw createInvalidParamsError('分页条数 limit 必须为正整数。');
        }
        return await readSessionHistory(params.conversationId.trim(), {
          part,
          beforeStepIndex: params?.beforeStepIndex ?? null,
          ...(params?.limit !== undefined ? { limit: params.limit } : {}),
          dataDir,
          appDataDir
        });
      }

      case INSIGHTS_RPC_METHODS.sessionOverviewCard: {
        if (typeof params?.conversationId !== 'string' || !params.conversationId.trim()) {
          throw createInvalidParamsError('缺少会话 ID conversationId。');
        }
        return await readSessionOverviewCard(params.conversationId.trim(), {
          dataDir,
          appDataDir
        });
      }

      default: {
        const err = new Error(`不支持的桥接方法：${String(method)}`);
        err.code = 'UNKNOWN_METHOD';
        throw err;
      }
    }
  }

  function createCdpSession(targetId, wsUrl) {
    let nextCmdId = 1;
    const pending = new Map();
    let closed = false;
    const ws = new WebSocketCtor(wsUrl);

    const session = {
      targetId,
      wsUrl,
      ws,
      attached: false,
      scriptIdentifier: '',
      send,
      pushToClient,
      close
    };

    function rejectAllPending(reason) {
      for (const item of pending.values()) {
        clearTimeout(item.timer);
        item.reject(new Error(reason));
      }
      pending.clear();
    }

    function send(method, params = {}) {
      if (closed || ws.readyState !== 1) {
        return Promise.reject(new Error('CDP WebSocket 连接未打开'));
      }
      const id = nextCmdId++;
      return new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          rejectPromise(new Error(`CDP 调用超时：${method}`));
        }, cdpTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();

        pending.set(id, { resolve: resolvePromise, reject: rejectPromise, timer });
        try {
          ws.send(JSON.stringify({ id, method, params }));
        } catch (err) {
          clearTimeout(timer);
          pending.delete(id);
          rejectPromise(err);
        }
      });
    }

    function pushToClient(messageObj, rpcMethod = '') {
      if (closed || ws.readyState !== 1) return Promise.resolve();
      const sendOverflowFallback = (estimatedBytes = 0) => {
        if (closed || ws.readyState !== 1) return Promise.resolve();
        if (messageObj?.type !== 'response' || typeof messageObj?.id !== 'string') {
          return Promise.resolve();
        }
        const methodTag = rpcMethod ? `[${rpcMethod}] ` : '';
        const limitMb = Number((maxRpcResponseBytes / (1024 * 1024)).toFixed(2));
        const sizeDesc = estimatedBytes > 0
          ? `约 ${(estimatedBytes / (1024 * 1024)).toFixed(2)}MB `
          : '';
        const fallbackExpr = `globalThis.__tiangongReceive?.(${serializeForJs({
          type: 'response',
          id: messageObj.id,
          ok: false,
          code: 'RESPONSE_TOO_LARGE',
          error: `${methodTag}响应体积${sizeDesc}超过 ${limitMb}MB 安全上限（红线 8MB），请缩小查询范围或分页查看。`
        })})`;
        return send('Runtime.evaluate', {
          expression: fallbackExpr,
          awaitPromise: false
        }).catch(() => {
          // 推送时页面刷新或断开忽略
        });
      };

      let expr = '';
      try {
        expr = `globalThis.__tiangongReceive?.(${serializeForJs(messageObj)})`;
      } catch {
        return sendOverflowFallback(0);
      }
      const exprBytes = Buffer.byteLength(expr, 'utf8');
      if (messageObj?.type === 'response' && exprBytes > maxRpcResponseBytes) {
        return sendOverflowFallback(exprBytes);
      }
      return send('Runtime.evaluate', {
        expression: expr,
        awaitPromise: false
      }).catch((err) => {
        if (!closed && ws.readyState === 1 && messageObj?.type === 'response' && typeof messageObj?.id === 'string') {
          const errExpr = `globalThis.__tiangongReceive?.(${serializeForJs({
            type: 'response',
            id: messageObj.id,
            ok: false,
            code: 'RPC_ERROR',
            error: String(err?.message || '响应下发失败')
          })})`;
          return send('Runtime.evaluate', {
            expression: errExpr,
            awaitPromise: false
          }).catch(() => {
            // 页面断开或二次发送失败忽略
          });
        }
        return undefined;
      });
    }

    function handleBindingPayload(rawPayload) {
      if (typeof rawPayload !== 'string' || Buffer.byteLength(rawPayload, 'utf8') > 512 * 1024) {
        return;
      }
      let reqMsg;
      try {
        reqMsg = JSON.parse(rawPayload);
      } catch {
        return;
      }
      if (
        !reqMsg ||
        typeof reqMsg !== 'object' ||
        Array.isArray(reqMsg) ||
        typeof reqMsg.id !== 'string' ||
        reqMsg.id.length === 0 ||
        reqMsg.id.length > 128 ||
        typeof reqMsg.method !== 'string'
      ) {
        return;
      }
      if (
        reqMsg.params !== undefined &&
        (!reqMsg.params || typeof reqMsg.params !== 'object' || Array.isArray(reqMsg.params))
      ) {
        void pushToClient({
          type: 'response',
          id: reqMsg.id,
          ok: false,
          error: '参数 params 必须为对象',
          code: 'INVALID_PARAMS'
        }, reqMsg.method);
        return;
      }
      dispatchRpc(reqMsg.method, reqMsg.params || {})
        .then((result) => pushToClient({
          type: 'response',
          id: reqMsg.id,
          ok: true,
          result
        }, reqMsg.method))
        .catch((err) => pushToClient({
          type: 'response',
          id: reqMsg.id,
          ok: false,
          error: err?.message || '桥接调用失败',
          code: typeof err?.code === 'string' && err.code ? err.code : 'RPC_ERROR'
        }, reqMsg.method));
    }

    function close() {
      if (closed) return;
      closed = true;
      session.attached = false;
      rejectAllPending('CDP 会话已关闭');
      if (sessions.get(targetId) === session) {
        sessions.delete(targetId);
      }
      try {
        if (ws.readyState === 0 || ws.readyState === 1) {
          ws.close();
        }
      } catch {
        // 忽略关闭异常
      }
    }

    ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(decodeWsMessageData(event.data));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (typeof msg.id === 'number') {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(msg.error.message || 'CDP 命令执行失败'));
        } else {
          entry.resolve(msg.result || {});
        }
        return;
      }
      if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === BINDING_NAME) {
        handleBindingPayload(msg.params.payload);
      }
    });

    ws.addEventListener('close', () => {
      close();
    });

    ws.addEventListener('error', () => {
      close();
    });

    const openPromise = new Promise((resolvePromise, rejectPromise) => {
      const openTimer = setTimeout(() => {
        close();
        rejectPromise(new Error('CDP WebSocket 连接超时'));
      }, cdpTimeoutMs);
      if (typeof openTimer.unref === 'function') openTimer.unref();

      ws.addEventListener('open', () => {
        clearTimeout(openTimer);
        resolvePromise(session);
      }, { once: true });

      ws.addEventListener('error', () => {
        clearTimeout(openTimer);
        rejectPromise(new Error('CDP WebSocket 连接失败'));
      }, { once: true });
    });

    return openPromise;
  }

  async function attachToTarget(target, activeHost) {
    const targetId = String(target.id || target.webSocketDebuggerUrl);
    if (sessions.has(targetId)) return;

    const cachedNonHubAt = nonHubTargets.get(targetId);
    if (cachedNonHubAt && Date.now() - cachedNonHubAt < NON_HUB_CACHE_TTL_MS) {
      return;
    }

    const wsUrl = rewriteWsHostIfNeeded(target.webSocketDebuggerUrl, activeHost);
    let session;
    try {
      session = await createCdpSession(targetId, wsUrl);
    } catch {
      return;
    }

    sessions.set(targetId, session);

    try {
      await session.send('Runtime.enable');
      await session.send('Page.enable');

      if (!skipHubProbe) {
        const probeRes = await session.send('Runtime.evaluate', {
          expression: HUB_PROBE_EXPRESSION,
          returnByValue: true
        });
        const isHub = probeRes?.result?.type === 'boolean'
          ? Boolean(probeRes.result.value)
          : isLikelyHubTarget(target);
        if (!isHub) {
          nonHubTargets.set(targetId, Date.now());
          session.close();
          return;
        }
      }

      if (!running) {
        session.close();
        return;
      }

      await session.send('Runtime.addBinding', { name: BINDING_NAME });
      const injectionScript = buildInjectionScript(
        version,
        rawClientSource,
        rawSidebarSource,
        rawSessionTabsSource
      );
      const added = await session.send('Page.addScriptToEvaluateOnNewDocument', {
        source: injectionScript
      });
      session.scriptIdentifier = typeof added?.identifier === 'string' ? added.identifier : '';
      if (!running) {
        if (session.scriptIdentifier) {
          await session.send('Page.removeScriptToEvaluateOnNewDocument', {
            identifier: session.scriptIdentifier
          }).catch(() => {});
        }
        session.close();
        return;
      }
      await session.send('Runtime.evaluate', {
        expression: injectionScript,
        awaitPromise: false
      });
      if (!running) {
        await session.send('Runtime.evaluate', {
          expression: 'globalThis.__tiangongNative?.dispose?.()',
          awaitPromise: false
        }).catch(() => {});
        if (session.scriptIdentifier) {
          await session.send('Page.removeScriptToEvaluateOnNewDocument', {
            identifier: session.scriptIdentifier
          }).catch(() => {});
        }
        session.close();
        return;
      }

      session.attached = true;
      await session.pushToClient({
        type: 'event',
        event: 'settings-changed',
        payload: getClientPublicSettings()
      });
    } catch {
      session.close();
    }
  }

  async function unmountAllSessions() {
    const activeSessions = [...sessions.values()];
    await Promise.allSettled(
      activeSessions.map(async (session) => {
        try {
          if (session.scriptIdentifier) {
            await session.send('Page.removeScriptToEvaluateOnNewDocument', {
              identifier: session.scriptIdentifier
            });
          }
        } catch {
          // 忽略移除文档脚本异常
        }
        try {
          await session.send('Runtime.evaluate', {
            expression: 'globalThis.__tiangongNative?.dispose?.()',
            awaitPromise: false
          });
        } catch {
          // 忽略页面卸载异常
        }
        session.close();
      })
    );
    sessions.clear();
  }

  async function fetchTargetList(port) {
    const hosts = getCandidateHosts();
    let lastErrMsg = '';
    for (const host of hosts) {
      try {
        const res = await fetchFn(`http://${host}:${port}/json/list`, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(3000)
        });
        if (!res?.ok) {
          lastErrMsg = `CDP /json/list 返回 HTTP ${res?.status || 0}`;
          continue;
        }
        const list = await res.json();
        if (Array.isArray(list)) {
          return { targets: list, host };
        }
      } catch (err) {
        lastErrMsg = err?.message || 'CDP 端口不可达';
      }
    }
    throw new Error(lastErrMsg || '无法连接 CDP 调试端口');
  }

  async function maybeHandleMissingPort(reason) {
    connected = false;
    lastError = reason;
    if (everConnected) return;

    missingPortPolls += 1;
    if (missingPortPolls < 2 || autoActivateAttempted || autoActivateInFlight) return;
    if (Date.now() < nextAutoActivateAt) return;
    if (!running) return;

    const settings = getSettings();
    if (settings?.modules?.devServers?.autoEnableCdp === false) return;

    autoActivateInFlight = true;
    try {
      const res = await maybeActivateCdpFn({
        dataDir,
        autoEnableCdp: true
      });
      if (res?.action === 'yielded' || (res?.action === 'cooldown' && res?.reason === 'install-grace-period')) {
        nextAutoActivateAt = Date.now() + activateRetryDelayMs;
      } else {
        autoActivateAttempted = true;
      }
    } catch {
      autoActivateAttempted = true;
    } finally {
      autoActivateInFlight = false;
    }
  }

  async function pollOnce() {
    if (!running || pollInFlight) return;
    pollInFlight = true;
    try {
      lastPortFile = resolvePortFile();
      const port = readDebugPortFromFile(lastPortFile);
      if (!port) {
        await maybeHandleMissingPort('未检测到 DevToolsActivePort 调试端口文件');
        return;
      }

      let fetched;
      try {
        fetched = await fetchTargetList(port);
      } catch (err) {
        await maybeHandleMissingPort(err?.message || '无法连接 CDP 调试端口');
        return;
      }

      connected = true;
      everConnected = true;
      missingPortPolls = 0;
      lastError = '';
      if (!recordedReadyOnce) {
        recordedReadyOnce = true;
        try {
          recordDebugPortReadyFn({ dataDir });
        } catch {
          // 忽略状态记录异常
        }
      }

      const candidates = fetched.targets.filter(isCandidatePageTarget);
      const liveIds = new Set(candidates.map((t) => String(t.id || t.webSocketDebuggerUrl)));

      for (const [id, session] of sessions.entries()) {
        if (!liveIds.has(id)) {
          session.close();
        }
      }

      for (const target of candidates) {
        if (!running) break;
        await attachToTarget(target, fetched.host);
      }
    } finally {
      pollInFlight = false;
    }
  }

  function broadcastEvent(eventName, payload) {
    const message = {
      type: 'event',
      event: eventName,
      payload
    };
    const jobs = [];
    for (const session of sessions.values()) {
      if (session.attached) {
        jobs.push(session.pushToClient(message));
      }
    }
    return Promise.allSettled(jobs);
  }

  async function syncSettings() {
    await broadcastEvent('settings-changed', getClientPublicSettings());
    if (running) {
      void pollOnce();
    }
    return Boolean(isOverviewEnabledFn());
  }

  function start() {
    if (running) return;
    running = true;
    void pollOnce();
    pollTimer = setInterval(() => {
      void pollOnce();
    }, pollIntervalMs);
    if (typeof pollTimer.unref === 'function') {
      pollTimer.unref();
    }
  }

  async function stop() {
    running = false;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    await unmountAllSessions();
    connected = false;
  }

  function getStatus() {
    let attachedWindows = 0;
    for (const session of sessions.values()) {
      if (session.attached) attachedWindows += 1;
    }
    return {
      connected,
      attachedWindows,
      everConnected,
      lastError,
      portFile: lastPortFile
    };
  }

  return {
    start,
    stop,
    pollOnce,
    syncSettings,
    broadcastEvent,
    dispatchRpc,
    getStatus
  };
}
