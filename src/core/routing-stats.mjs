/**
 * 天工（TianGong）合规轻量角色分流正反馈统计
 * 存储路径：${PLUGIN_DATA}/routing-stats.json（独立持久化，绝不污染 events.jsonl 拦截日志明细表）
 * - 采用短文件锁 + 锁内原子读改写，保证多路 Swarm 并发放行零丢计数
 * - 全链路 Fail-Open，读写异常绝不阻断 Hook 放行
 */

import { join } from 'node:path';
import {
  atomicWriteFileSync,
  readFileSyncWithRetry,
  withFileLockSync
} from './atomic-fs.mjs';
import { getPluginDataDir } from './settings.mjs';

export const ROUTING_STATS_VERSION = 1;
const VALID_FAMILIES = new Set(['hydrogen', 'helium', 'flash']);
const VALID_TOOLS = new Set(['swarmAdd', 'invokeSubagent', 'runWorkflow']);

export function getRoutingStatsPath(dataDir) {
  return join(getPluginDataDir(dataDir), 'routing-stats.json');
}

export function createDefaultRoutingStats() {
  return {
    version: ROUTING_STATS_VERSION,
    lightweightRoutes: 0,
    byFamily: {
      hydrogen: 0,
      helium: 0,
      flash: 0
    },
    byTool: {
      swarmAdd: 0,
      invokeSubagent: 0,
      runWorkflow: 0
    },
    estimatedSavedUsd: 0,
    updatedAt: 0
  };
}

function parseFiniteNumber(val) {
  if (typeof val !== 'number' && typeof val !== 'string') return NaN;
  if (typeof val === 'string' && val.trim() === '') return NaN;
  const n = Number(val);
  return Number.isFinite(n) ? n : NaN;
}

function toNonNegInt(val) {
  const n = parseFiniteNumber(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

function toNonNegUsd(val) {
  const n = parseFiniteNumber(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Number(n.toFixed(4));
}

export function sanitizeRoutingStats(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createDefaultRoutingStats();
  }
  const byFamily = raw.byFamily && typeof raw.byFamily === 'object' && !Array.isArray(raw.byFamily) ? raw.byFamily : {};
  const byTool = raw.byTool && typeof raw.byTool === 'object' && !Array.isArray(raw.byTool) ? raw.byTool : {};
  const hydrogen = toNonNegInt(byFamily.hydrogen);
  const helium = toNonNegInt(byFamily.helium);
  const flash = toNonNegInt(byFamily.flash);
  const swarmAdd = toNonNegInt(byTool.swarmAdd);
  const invokeSubagent = toNonNegInt(byTool.invokeSubagent);
  const runWorkflow = toNonNegInt(byTool.runWorkflow);
  const rawTotal = toNonNegInt(raw.lightweightRoutes);
  const lightweightRoutes = Math.max(rawTotal, hydrogen + helium + flash);

  return {
    version: ROUTING_STATS_VERSION,
    lightweightRoutes,
    byFamily: {
      hydrogen,
      helium,
      flash
    },
    byTool: {
      swarmAdd,
      invokeSubagent,
      runWorkflow
    },
    estimatedSavedUsd: toNonNegUsd(raw.estimatedSavedUsd),
    updatedAt: toNonNegInt(raw.updatedAt)
  };
}

function readRoutingStatsInternal(filePath, { throwOnIoError = false } = {}) {
  let raw;
  try {
    raw = readFileSyncWithRetry(filePath);
  } catch (err) {
    if (throwOnIoError) throw err;
    return createDefaultRoutingStats();
  }
  if (raw === null) return createDefaultRoutingStats();
  try {
    return sanitizeRoutingStats(JSON.parse(raw.replace(/^\uFEFF/, '')));
  } catch {
    return createDefaultRoutingStats();
  }
}

/**
 * 读取轻量角色分流统计（缺失或损坏时 Fail-Open 返回全零默认统计）
 */
export function readRoutingStats({ dataDir } = {}) {
  return readRoutingStatsInternal(getRoutingStatsPath(dataDir));
}

/**
 * 在文件锁内原子累计一次轻量角色放行分流及其估算节省额
 */
export function recordLightweightRoute(
  { family, tool, count = 1, estimatedSavedUsd = 0, now = Date.now() } = {},
  { dataDir } = {}
) {
  if (!VALID_FAMILIES.has(family) || !VALID_TOOLS.has(tool)) return null;
  const rawCount = parseFiniteNumber(count);
  if (!Number.isFinite(rawCount) || Math.floor(rawCount) <= 0) return null;
  const safeCount = Math.min(500, Math.floor(rawCount));
  const safeSaved = toNonNegUsd(estimatedSavedUsd);
  const rawNow = parseFiniteNumber(now);
  const safeNow = Number.isFinite(rawNow) && rawNow > 0 ? Math.floor(rawNow) : Date.now();

  try {
    const filePath = getRoutingStatsPath(dataDir);
    return withFileLockSync(`${filePath}.lock`, () => {
      const current = readRoutingStatsInternal(filePath, { throwOnIoError: true });
      const next = {
        version: ROUTING_STATS_VERSION,
        lightweightRoutes: current.lightweightRoutes + safeCount,
        byFamily: {
          hydrogen: current.byFamily.hydrogen + (family === 'hydrogen' ? safeCount : 0),
          helium: current.byFamily.helium + (family === 'helium' ? safeCount : 0),
          flash: current.byFamily.flash + (family === 'flash' ? safeCount : 0)
        },
        byTool: {
          swarmAdd: current.byTool.swarmAdd + (tool === 'swarmAdd' ? safeCount : 0),
          invokeSubagent: current.byTool.invokeSubagent + (tool === 'invokeSubagent' ? safeCount : 0),
          runWorkflow: current.byTool.runWorkflow + (tool === 'runWorkflow' ? safeCount : 0)
        },
        estimatedSavedUsd: Number((current.estimatedSavedUsd + safeSaved).toFixed(4)),
        updatedAt: Math.max(current.updatedAt, safeNow)
      };
      atomicWriteFileSync(filePath, JSON.stringify(next, null, 2) + '\n');
      return next;
    });
  } catch {
    return null;
  }
}

/**
 * 重置轻量角色分流统计
 */
export function resetRoutingStats({ dataDir } = {}) {
  try {
    const filePath = getRoutingStatsPath(dataDir);
    return withFileLockSync(`${filePath}.lock`, () => {
      const empty = createDefaultRoutingStats();
      atomicWriteFileSync(filePath, JSON.stringify(empty, null, 2) + '\n');
      return empty;
    });
  } catch {
    return null;
  }
}
