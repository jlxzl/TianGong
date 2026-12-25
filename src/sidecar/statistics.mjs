// 优先独立轻量 statistics-worker.mjs，不存在时回退至传入入口。每类写任务串行，已有账本的普通查询可并行读取原子快照。
import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stamp } from '../core/derived-cache.mjs';
import { getAntigravityRoot, getDefaultQuotaSamplesPath } from '../core/antigravity-db.mjs';
import { scanCacheTelemetryOnce } from '../core/cache-monitor.mjs';
import { getContextLedgerPath, scanContextLedgerOnce, queryInsightsOverview } from '../core/context-ledger.mjs';
import { formatLocalDateKey, sanitizeInsightsRange } from '../core/insights-contract.mjs';
import { scanPrefixFingerprintsOnce } from '../core/prefix-fingerprint.mjs';
import { sampleQuotaOnce, createLocalUsageObserver } from '../core/quota-sampler.mjs';
import { getQuotaHotDbPath } from '../core/quota-store.mjs';
import { SEVEN_DAYS_MS } from '../core/quota-calibration.mjs';
import { getPricingCachePath, hydrateRuntimePricing } from '../core/pricing-store.mjs';
import { getPluginDataDir } from '../core/settings.mjs';

const DEFAULT_OVERVIEW_IDLE_MS = 15 * 60 * 1000;
const OVERVIEW_SNAPSHOT_TTL_MS = 5 * 60 * 1000;
const OVERVIEW_SNAPSHOT_MAX_ENTRIES = 6;

function resolveWorkerEntry(entry, workerEntry) {
  if (workerEntry) {
    try {
      const targetUrl = workerEntry instanceof URL ? workerEntry : new URL(workerEntry);
      if (existsSync(fileURLToPath(targetUrl))) return targetUrl;
    } catch {
      if (typeof workerEntry === 'string' && existsSync(workerEntry)) return pathToFileURL(workerEntry);
    }
  }
  const entryUrl = entry instanceof URL ? entry : new URL(entry);
  try {
    const entryPath = fileURLToPath(entryUrl);
    if (basename(entryPath).toLowerCase() === 'sidecar.mjs') {
      const sibling = join(dirname(entryPath), 'statistics-worker.mjs');
      if (existsSync(sibling)) return pathToFileURL(sibling);
    }
  } catch {
    // 非本地文件 URL 时保持原入口
  }
  return entryUrl;
}

function stableOverviewParamsKey(params) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) return '{}';
  const keys = Object.keys(params).sort();
  const norm = {};
  for (const k of keys) {
    const v = params[k];
    if (v !== undefined) norm[k] = v;
  }
  return JSON.stringify(norm);
}

export function serveStatistics() {
  let pricingStamp;
  const catalogTracker = { emptyCount: 0 };
  let observer;
  async function execute(kind, args, dataDir, appDataDir, readOnly) {
    const opts = { dataDir, appDataDir, now: args.now ?? Date.now(), readOnly };
    const current = stamp(getPricingCachePath(dataDir));
    if (pricingStamp !== current) {
      const pricing = hydrateRuntimePricing({ dataDir });
      // 文件存在但未读到有效快照时，下次任务重试，避免把临时回退当作已同步。
      pricingStamp = current && !pricing.checkedAtMs ? undefined : current;
    }
    if (kind === 'quota') {
      if (args.enableUsageObservation || appDataDir) observer ??= createLocalUsageObserver(opts);
      return sampleQuotaOnce({ ...args, ...opts, catalogTracker, usageObserver: observer });
    }
    if (kind === 'cache') return scanCacheTelemetryOnce(opts);
    if (kind === 'ledger' || args.params?.forceRefresh) scanPrefixFingerprintsOnce(opts);
    if (kind === 'ledger') return { result: scanContextLedgerOnce(opts) };
    if (kind === 'overview') {
      let meta = null;
      const result = queryInsightsOverview(args.params, { ...opts, onMeta: (m) => { meta = m; } });
      return { result, meta };
    }
    throw new Error('未知统计任务');
  }
  process.once('disconnect', () => process.exit(0));
  process.on('message', async ({ id, kind, args, dataDir, appDataDir, readOnly }) => {
    let response;
    try {
      const out = await execute(kind, args, dataDir, appDataDir, readOnly);
      if (out && typeof out === 'object' && Object.prototype.hasOwnProperty.call(out, 'result') && (kind === 'overview' || kind === 'ledger')) {
        response = { id, result: out.result, ...(out.meta ? { meta: out.meta } : {}) };
      } else {
        response = { id, result: out };
      }
    } catch (err) { response = { id, error: String(err.message || err).slice(0, 240) }; }
    if (process.connected) process.send(response);
  });
}

export function createStatistics({
  entry,
  workerEntry,
  dataDir,
  appDataDir,
  timeoutMs = 300000,
  overviewIdleMs = DEFAULT_OVERVIEW_IDLE_MS
}) {
  const lanes = new Map();
  const pending = new Map();
  const overviewSnapshots = new Map();
  let seq = 0;
  let stopped = false;
  const resolvedEntryUrl = resolveWorkerEntry(entry, workerEntry);

  function setSnapshotLru(key, entryValue) {
    if (overviewSnapshots.has(key)) overviewSnapshots.delete(key);
    overviewSnapshots.set(key, entryValue);
    while (overviewSnapshots.size > OVERVIEW_SNAPSHOT_MAX_ENTRIES) {
      const oldest = overviewSnapshots.keys().next().value;
      if (oldest === undefined) break;
      overviewSnapshots.delete(oldest);
    }
  }

  function buildOverviewSnapshotMeta(args, now) {
    const params = args?.params && typeof args.params === 'object' ? args.params : {};
    if (params.forceRefresh) return null;
    const ledgerPath = getContextLedgerPath(dataDir);
    const ledgerStamp = stamp(ledgerPath);
    if (!ledgerStamp) return null;
    const range = sanitizeInsightsRange(params.range, 'cycle');
    const root = getAntigravityRoot(appDataDir);
    const convDirStamp = stamp(join(root, 'conversations'));
    const hotDbPath = getQuotaHotDbPath({ dataDir, appDataDir });
    const legacyQuotaPath = getDefaultQuotaSamplesPath({ dataDir, appDataDir });
    const quotaStamp = (range === 'cycle' || range === 'prev_cycle') && !params.date && !params.startDate && !params.endDate
      ? `${stamp(hotDbPath)}|${stamp(`${hotDbPath}-wal`)}|${stamp(legacyQuotaPath)}`
      : '';
    const sliceCacheStamp = (range === 'cycle' || range === 'prev_cycle') && !params.date && !params.startDate && !params.endDate
      ? stamp(`${ledgerPath}.${range}.boundary`)
      : '';
    const pricingStamp = stamp(getPricingCachePath(dataDir));
    const fpStamp = stamp(join(getPluginDataDir(dataDir), 'prefix-fingerprints.json'));
    const todayKey = formatLocalDateKey(now) || '';
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const key = JSON.stringify([
      ledgerStamp, convDirStamp, quotaStamp, sliceCacheStamp, pricingStamp, todayKey, timeZone,
      stableOverviewParamsKey(params)
    ]);
    return { key, range, fpStamp, now };
  }

  function tryGetOverviewSnapshot(meta) {
    if (!meta) return null;
    const cached = overviewSnapshots.get(meta.key);
    if (!cached) return null;
    if (meta.now < cached.now || meta.now - cached.now >= OVERVIEW_SNAPSHOT_TTL_MS) {
      overviewSnapshots.delete(meta.key);
      return null;
    }
    if (cached.checkPrefix && cached.fpStamp !== meta.fpStamp) {
      overviewSnapshots.delete(meta.key);
      return null;
    }
    const cycle = cached.result?.quotaCycle;
    if (cycle?.available) {
      if (meta.range === 'prev_cycle' && cached.curResetMs > 0 && meta.now >= cached.curResetMs) {
        overviewSnapshots.delete(meta.key);
        return null;
      }
      if (meta.range === 'cycle' && !(cycle.resetTimeMs > meta.now)) {
        overviewSnapshots.delete(meta.key);
        return null;
      }
    }
    overviewSnapshots.delete(meta.key);
    overviewSnapshots.set(meta.key, cached);
    const cloned = structuredClone(cached.result);
    if (meta.range === 'cycle' && cloned.quotaCycle?.available) {
      cloned.quotaCycle.endMs = Math.max(cloned.quotaCycle.startMs, Math.min(meta.now, cloned.quotaCycle.resetTimeMs));
    }
    return cloned;
  }

  function scheduleIdleClose(name, lane) {
    if (name !== 'overview' || !(overviewIdleMs > 0)) return;
    clearTimeout(lane.idleTimer);
    lane.idleTimer = setTimeout(() => {
      if (lanes.get(name) !== lane || lane.queue.length > 0) return;
      void lane.close(new Error('统计进程空闲休眠'));
    }, overviewIdleMs);
    if (typeof lane.idleTimer.unref === 'function') lane.idleTimer.unref();
  }

  function open(name) {
    // 文件锁以进程号判活，独立进程异常退出后才能安全回收遗留锁。
    const worker = fork(resolvedEntryUrl, ['--tiangong-statistics'], {
      execArgv: [], windowsHide: true, serialization: 'advanced', stdio: ['ignore', 'ignore', 'inherit', 'ipc']
    });
    const lane = { worker, queue: [], idleTimer: null };
    lanes.set(name, lane);
    lane.close = error => {
      if (lanes.get(name) !== lane) return;
      lanes.delete(name);
      clearTimeout(lane.timer);
      clearTimeout(lane.idleTimer);
      for (const task of lane.queue.splice(0)) task.reject(error);
      if (!worker.pid || worker.exitCode !== null || worker.signalCode !== null) return;
      return new Promise(resolve => {
        worker.once('exit', resolve);
        worker.kill();
      });
    };
    lane.start = () => {
      const task = lane.queue[0];
      if (!task) {
        scheduleIdleClose(name, lane);
        return;
      }
      clearTimeout(lane.idleTimer);
      lane.timer = setTimeout(() => lane.close(new Error('统计超时，请重试')), timeoutMs);
      try { worker.send(task.message); }
      catch (error) { lane.close(error); }
    };
    worker.on('message', ({ id, result, error, meta }) => {
      if (lane.queue[0]?.message.id !== id) return;
      clearTimeout(lane.timer);
      const task = lane.queue.shift();
      if (error) task.reject(new Error(error));
      else task.resolve({ result, meta: meta || null });
      lane.start();
    });
    worker.on('error', lane.close);
    worker.on('exit', code => lane.close(new Error(`统计进程退出 ${code}`)));
    return lane;
  }
  function run(kind, args = {}, retryOnWriter = false) {
    if (stopped) return Promise.reject(new Error('统计服务已停止'));
    if (kind === 'ledger' || (kind === 'overview' && args?.params?.forceRefresh)) {
      overviewSnapshots.clear();
    }
    const callNow = args.now ?? Date.now();
    const snapshotMeta = kind === 'overview' && !retryOnWriter ? buildOverviewSnapshotMeta(args, callNow) : null;
    if (snapshotMeta) {
      const hit = tryGetOverviewSnapshot(snapshotMeta);
      if (hit) return Promise.resolve(hit);
    }
    const key = JSON.stringify([kind, args, retryOnWriter]);
    if (pending.has(key)) return pending.get(key);
    const name = kind === 'overview' && (retryOnWriter || args.params?.forceRefresh || !existsSync(getContextLedgerPath(dataDir))) ? 'ledger' : kind;
    const promise = new Promise((resolve, reject) => {
      const lane = lanes.get(name) || open(name);
      clearTimeout(lane.idleTimer);
      if (lane.queue.length >= 16) return reject(new Error('统计任务繁忙，请稍后重试'));
      lane.queue.push({ message: { id: ++seq, kind, args, dataDir, appDataDir, readOnly: name === 'overview' }, resolve, reject });
      if (lane.queue.length === 1) lane.start();
    }).then(({ result, meta }) => {
      if (name === 'overview' && result?.needsScan) return run(kind, args, true);
      if (
        kind === 'overview' &&
        !retryOnWriter &&
        !args?.params?.forceRefresh &&
        snapshotMeta &&
        result &&
        typeof result === 'object' &&
        !result.needsScan &&
        result.schemaVersion &&
        result.kpi &&
        !(snapshotMeta.range === 'cycle' && meta?.hasLiveEndClip)
      ) {
        // 防并发 TOCTOU 缓存投毒：仅当异步执行前后全部磁盘 stamp 完全未发生漂移时才回写主进程快照
        const postMeta = buildOverviewSnapshotMeta(args, callNow);
        if (postMeta && postMeta.key === snapshotMeta.key && postMeta.fpStamp === snapshotMeta.fpStamp) {
          const checkPrefix = typeof meta?.usedPrefixChanges === 'boolean'
            ? meta.usedPrefixChanges
            : ((postMeta.range === 'cycle' || postMeta.range === 'prev_cycle') && (result.kpi?.unexpectedDrops || 0) > 0);
          const curResetMs = postMeta.range === 'prev_cycle' && result.quotaCycle?.available && result.quotaCycle.endMs > 0
            ? result.quotaCycle.endMs + SEVEN_DAYS_MS
            : (result.quotaCycle?.resetTimeMs || 0);
          setSnapshotLru(postMeta.key, {
            now: callNow,
            fpStamp: postMeta.fpStamp,
            checkPrefix,
            curResetMs,
            result: structuredClone(result)
          });
        }
      }
      return result;
    }).finally(() => pending.delete(key));
    pending.set(key, promise);
    return promise;
  }
  function warmupOverview(params = {}) {
    if (stopped) return Promise.resolve(null);
    if (!existsSync(getContextLedgerPath(dataDir))) return Promise.resolve(null);
    const existingLane = lanes.get('overview');
    if (existingLane && existingLane.queue.length > 0) return Promise.resolve(null);
    return run('overview', { params }).catch(() => null);
  }
  return {
    run,
    warmupOverview,
    hasActiveLane: (name) => lanes.has(name),
    clearSnapshots: () => overviewSnapshots.clear(),
    async stop() {
      stopped = true;
      overviewSnapshots.clear();
      await Promise.all([...lanes.values()].map(lane => lane.close(new Error('统计服务已停止'))));
    }
  };
}
