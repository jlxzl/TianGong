/**
 * 天工（TianGong）增量缓存命中率与异常掉 0 监测模块
 * - 以 conversations/<id>.db（gen_metadata + steps）为主数据源做增量水位扫描，零 Hook 延迟
 * - 仅在同模型短间隔疑似突发掉缓存时按需读取对应 transcript.jsonl 尾部最多 128 KB 归因
 * - 严格区分：新会话首轮、首次切模型冷启动、闲置/重启/压缩失效、同模型短间隔突发掉 0
 * - 状态与小时桶持久化至 ${PLUGIN_DATA}/cache-stats.json（全链路 Fail-Open）
 */

import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readSync
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  atomicWriteFileSync,
  readFileSyncWithRetry,
  withFileLockSync
} from './atomic-fs.mjs';
import {
  decodeGenerationMetadata,
  decodeStepTimestampMs,
  getAntigravityRoot,
  isInheritedGeneration,
  readConversationForkInfo,
  readConversationSummaries,
  statSqliteWatermark
} from './antigravity-db.mjs';
import { appendEvent, readEvents } from './events.mjs';
import { formatLocalDateKey, isExpectedCacheDropCause } from './insights-contract.mjs';
import {
  estimateColdStartCostUsd,
  formatModelLabel
} from './models.mjs';
import { safeInsightKey, insightModelKey } from './model-catalog-cache.mjs';
import { detectCredentialLabel, redactCredentialText } from './privacy-redact.mjs';
import {
  DEFAULT_MAX_IDLE_MINUTES,
  classifyCacheDrop,
  findPrefixChangeBetween
} from './prefix-fingerprint.mjs';
import { getPluginDataDir } from './settings.mjs';

export const CACHE_STATS_VERSION = 1;
export const DEFAULT_CACHE_POLL_INTERVAL_MS = 45 * 1000;
export const DEFAULT_CACHE_INITIAL_DELAY_MS = 4 * 1000;

const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const RETENTION_7D_MS = 7 * DAY_MS;
const MAX_STORED_CONVERSATIONS = 1000;
const TRANSCRIPT_TAIL_BYTES = 128 * 1024;
const RECENT_WRITE_GRACE_MS = 5000;

export function getCacheStatsPath(dataDir) {
  return join(getPluginDataDir(dataDir), 'cache-stats.json');
}

function createEmptySummary() {
  return {
    calls: 0,
    totalInputTokens: 0,
    cacheReadTokens: 0,
    hitRatePct: null,
    unexpectedDrops: 0,
    unexpectedWasteUsd: 0,
    idleOrRestartDrops: 0,
    firstSwitchColdStarts: 0
  };
}

function getHourStartMs(ts) {
  return Math.floor(ts / HOUR_MS) * HOUR_MS;
}

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function toNonNegUsd(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Number(n.toFixed(4)) : 0;
}

function sanitizeBucket(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const hourStartMs = toNonNegInt(raw.hourStartMs);
  if (hourStartMs <= 0) return null;
  return {
    hourStartMs,
    calls: toNonNegInt(raw.calls),
    totalInputTokens: toNonNegInt(raw.totalInputTokens),
    cacheReadTokens: toNonNegInt(raw.cacheReadTokens),
    unexpectedDrops: toNonNegInt(raw.unexpectedDrops),
    unexpectedWasteUsd: toNonNegUsd(raw.unexpectedWasteUsd),
    idleOrRestartDrops: toNonNegInt(raw.idleOrRestartDrops),
    firstSwitchColdStarts: toNonNegInt(raw.firstSwitchColdStarts),
    firstSwitchCostUsd: toNonNegUsd(raw.firstSwitchCostUsd)
  };
}

function sanitizeConversationsMap(rawConvs, now) {
  if (!rawConvs || typeof rawConvs !== 'object' || Array.isArray(rawConvs)) {
    return {};
  }
  const cutoff = now - RETENTION_7D_MS;
  const kept = [];
  for (const [convId, item] of Object.entries(rawConvs)) {
    if (!convId || detectCredentialLabel(convId) || !item || typeof item !== 'object' || Array.isArray(item)) continue;
    const lastMtimeMs = toNonNegInt(item.lastMtimeMs);
    const lastRequestMs = toNonNegInt(item.lastRequestMs);
    const touchMs = Math.max(lastMtimeMs, lastRequestMs);
    if (touchMs > 0 && touchMs < cutoff) continue;

    const cleanModels = {};
    if (item.models && typeof item.models === 'object' && !Array.isArray(item.models)) {
      for (const [mKey, mVal] of Object.entries(item.models)) {
        if (!mKey || !mVal || typeof mVal !== 'object' || Array.isArray(mVal)) continue;
        cleanModels[safeInsightKey(mKey)] = {
          lastRequestMs: toNonNegInt(mVal.lastRequestMs),
          lastCtxTokens: toNonNegInt(mVal.lastCtxTokens),
          lastStepIdx: Number.isInteger(mVal.lastStepIdx) ? mVal.lastStepIdx : null
        };
      }
    }

    kept.push([
      convId,
      {
        lastIdx: Number.isInteger(item.lastIdx) ? item.lastIdx : -1,
        lastMtimeMs,
        lastDbFingerprint: typeof item.lastDbFingerprint === 'string' ? item.lastDbFingerprint : '',
        lastModel: safeInsightKey(item.lastModel),
        lastCtxTokens: toNonNegInt(item.lastCtxTokens),
        lastRequestMs,
        forkCutoffStepIdx: Number.isInteger(item.forkCutoffStepIdx) ? item.forkCutoffStepIdx : -1,
        forkMigrated: Boolean(item.forkMigrated),
        postForkCalls: toNonNegInt(item.postForkCalls),
        isWorkflowAgent: Boolean(item.isWorkflowAgent),
        models: cleanModels
      },
      touchMs
    ]);
  }

  if (kept.length > MAX_STORED_CONVERSATIONS) {
    // 至少保护 75% 非工作流主会话水位不被百级工作流挤出；其余席位按最近活跃时间竞争，绝不用更旧的工作流挤出更新的主会话
    const nonWf = kept.filter((entry) => !entry[1].isWorkflowAgent);
    const wf = kept.filter((entry) => entry[1].isWorkflowAgent);
    const byRecency = (a, b) => b[2] - a[2] || a[0].localeCompare(b[0]);
    nonWf.sort(byRecency);
    wf.sort(byRecency);
    const minNonWfProtect = Math.ceil(MAX_STORED_CONVERSATIONS * 0.75);
    const protectedNonWf = nonWf.slice(0, minNonWfProtect);
    const remainingSlots = Math.max(0, MAX_STORED_CONVERSATIONS - protectedNonWf.length);
    const candidates = [...nonWf.slice(protectedNonWf.length), ...wf].sort(byRecency);
    kept.length = 0;
    kept.push(...protectedNonWf, ...candidates.slice(0, remainingSlots));
  }

  const out = {};
  for (const [convId, cleanItem] of kept) {
    out[convId] = cleanItem;
  }
  return out;
}

function aggregateBuckets(buckets, minHourStartMs) {
  const out = createEmptySummary();
  let wasteSum = 0;
  for (const b of buckets) {
    if (!b || b.hourStartMs < minHourStartMs) continue;
    out.calls += b.calls;
    out.totalInputTokens += b.totalInputTokens;
    out.cacheReadTokens += b.cacheReadTokens;
    out.unexpectedDrops += b.unexpectedDrops;
    wasteSum += b.unexpectedWasteUsd;
    out.idleOrRestartDrops += b.idleOrRestartDrops;
    out.firstSwitchColdStarts += b.firstSwitchColdStarts;
  }
  out.unexpectedWasteUsd = Number(wasteSum.toFixed(4));
  if (out.calls > 0 && out.totalInputTokens > 0) {
    const pct = Math.min(100, Math.max(0, (out.cacheReadTokens / out.totalInputTokens) * 100));
    out.hitRatePct = Number(pct.toFixed(1));
  }
  return out;
}

function buildPublicStats(hourlyBuckets, updatedAt, now) {
  const curHour = getHourStartMs(now);
  const cutoff24h = curHour - 23 * HOUR_MS;
  const cutoff7d = curHour - 167 * HOUR_MS;
  const prunedBuckets = hourlyBuckets
    .filter((b) => b && b.hourStartMs >= cutoff7d)
    .sort((a, b) => a.hourStartMs - b.hourStartMs);

  return {
    version: CACHE_STATS_VERSION,
    updatedAt: toNonNegInt(updatedAt),
    summary24h: aggregateBuckets(prunedBuckets, cutoff24h),
    summary7d: aggregateBuckets(prunedBuckets, cutoff7d),
    hourlyBuckets: prunedBuckets
  };
}

export function createDefaultCacheStats(now = Date.now()) {
  return buildPublicStats([], 0, now);
}

function readRawCacheState(filePath, now, { throwOnIoError = false } = {}) {
  let raw;
  try {
    raw = readFileSyncWithRetry(filePath);
  } catch (err) {
    if (throwOnIoError) throw err;
    return {
      version: CACHE_STATS_VERSION,
      updatedAt: 0,
      conversations: {},
      hourlyBuckets: []
    };
  }
  if (raw === null) {
    return {
      version: CACHE_STATS_VERSION,
      updatedAt: 0,
      conversations: {},
      hourlyBuckets: []
    };
  }

  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('invalid');
    }
    const curHour = getHourStartMs(now);
    const cutoff7d = curHour - 167 * HOUR_MS;
    const rawBuckets = Array.isArray(parsed.hourlyBuckets) ? parsed.hourlyBuckets : [];
    const byHour = new Map();
    for (const item of rawBuckets) {
      const clean = sanitizeBucket(item);
      if (!clean || clean.hourStartMs < cutoff7d) continue;
      byHour.set(clean.hourStartMs, clean);
    }

    return {
      version: CACHE_STATS_VERSION,
      updatedAt: toNonNegInt(parsed.updatedAt),
      conversations: sanitizeConversationsMap(parsed.conversations, now),
      hourlyBuckets: Array.from(byHour.values()).sort((a, b) => a.hourStartMs - b.hourStartMs)
    };
  } catch {
    return {
      version: CACHE_STATS_VERSION,
      updatedAt: 0,
      conversations: {},
      hourlyBuckets: []
    };
  }
}

/**
 * 读取缓存命中率与异常掉 0 汇总统计（缺失或损坏时 Fail-Open 返回空基线）
 */
export function readCacheStats({ dataDir, now = Date.now() } = {}) {
  const filePath = getCacheStatsPath(dataDir);
  const state = readRawCacheState(filePath, now);
  return buildPublicStats(state.hourlyBuckets, state.updatedAt, now);
}

/**
 * 仅在疑似同模型突发掉缓存时，按需读取 transcript.jsonl 尾部 128 KB 归因（重启 / 压缩 / 设置变更 / 图片附件）
 */
function inspectTranscriptTailSignals(
  convId,
  { appDataDir, prevStepIdx = null, curStepIdx = null } = {}
) {
  const empty = {
    reason: '',
    serverRestart: false,
    compaction: false,
    settingsChange: false,
    hasNewImage: false
  };
  const transcriptPath = join(
    getAntigravityRoot(appDataDir),
    'brain',
    convId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  if (!existsSync(transcriptPath)) return empty;

  let fd = null;
  let text = '';
  try {
    fd = openSync(transcriptPath, 'r');
    const st = fstatSync(fd);
    if (!st.size) return empty;
    const readBytes = Math.min(st.size, TRANSCRIPT_TAIL_BYTES);
    const offset = st.size - readBytes;
    const buf = Buffer.allocUnsafe(readBytes);
    const actual = readSync(fd, buf, 0, readBytes, offset);
    text = buf.subarray(0, actual).toString('utf8');
    if (offset > 0) {
      const firstNl = text.indexOf('\n');
      text = firstNl >= 0 ? text.slice(firstNl + 1) : '';
    }
  } catch {
    return empty;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }

  if (!text) return empty;
  const lines = text.split(/\r?\n/).filter((ln) => ln.trim());
  const tailLines = lines.slice(-60);
  const minStep = Number.isInteger(prevStepIdx) ? prevStepIdx : -1;
  const maxStep = Number.isInteger(curStepIdx) ? curStepIdx : Infinity;

  let serverRestart = false;
  let compaction = false;
  let settingsChange = false;
  let hasNewImage = false;

  for (const line of tailLines) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;

    if (Number.isInteger(entry.step_index)) {
      if (entry.step_index <= minStep || entry.step_index > maxStep) {
        continue;
      }
    }

    const typeUpper = String(entry.type || '').toUpperCase();
    if (typeUpper === 'CHECKPOINT' || typeUpper === 'COMPACTION' || typeUpper === 'SUMMARY') {
      compaction = true;
      continue;
    }
    if (typeUpper === 'PLANNER_RESPONSE') continue;

    if (Array.isArray(entry.media) && entry.media.length > 0) {
      hasNewImage = true;
    }

    const bodyText = [entry.content, entry.text, entry.user_input, entry.message]
      .filter((v) => typeof v === 'string' && v)
      .join('\n');
    if (!bodyText) continue;

    if (/server restart|stopped due to server restart/i.test(bodyText)) {
      serverRestart = true;
    }
    if (/\/compact\b|resuming from a compaction|context compacted|conversation summary/i.test(bodyText)) {
      compaction = true;
    }
    if (/<USER_SETTINGS_CHANGE>/i.test(bodyText)) {
      settingsChange = true;
    }
  }

  const reason = serverRestart
    ? 'server_restart'
    : (compaction ? 'compaction' : (settingsChange ? 'settings_change' : ''));
  return {
    reason,
    serverRestart,
    compaction,
    settingsChange,
    hasNewImage
  };
}

function formatUnexpectedDropReason(attribution, { idleLabel, hitPct, uncachedK, extraWasteUsd }) {
  const wasteText = extraWasteUsd.toFixed(2);
  const label = attribution?.label || '上游驱逐或重试';
  return `同模型间隔 ${idleLabel}（无重启/压缩，归因：${label}）缓存命中率骤降至 ${hitPct}%（未命中 ${uncachedK}K tokens，估算多花 $${wasteText}）`;
}

function resolveRowStepMeta(db, gen, fallbackTs) {
  const stepIndices = Array.isArray(gen?.stepIndices) ? gen.stepIndices : [];
  if (stepIndices.length === 0) {
    return { ts: fallbackTs, stepIdx: null };
  }
  const stepIdx = Math.max(...stepIndices);
  try {
    const stepRow = db.prepare('SELECT metadata FROM steps WHERE idx = ?').get(stepIdx);
    const decodedTs = decodeStepTimestampMs(stepRow?.metadata);
    return {
      ts: decodedTs || fallbackTs,
      stepIdx
    };
  } catch {
    return { ts: fallbackTs, stepIdx };
  }
}

function getOrCreateHourlyBucket(bucketMap, ts) {
  const hourStartMs = getHourStartMs(ts);
  let bucket = bucketMap.get(hourStartMs);
  if (!bucket) {
    bucket = {
      hourStartMs,
      calls: 0,
      totalInputTokens: 0,
      cacheReadTokens: 0,
      unexpectedDrops: 0,
      unexpectedWasteUsd: 0,
      idleOrRestartDrops: 0,
      firstSwitchColdStarts: 0,
      firstSwitchCostUsd: 0
    };
    bucketMap.set(hourStartMs, bucket);
  }
  return bucket;
}

/**
 * 增量扫描近期活跃会话的 conversations/<id>.db 并更新缓存命中率与异常统计
 */
export function scanCacheTelemetryOnce({
  dataDir,
  appDataDir,
  now = Date.now(),
  maxScanFiles = 40,
  activeWindowMs = DAY_MS,
  unexpectedDropMaxIdleMinutes = DEFAULT_MAX_IDLE_MINUTES,
  minDropCtxTokens = 50000,
  emitEvents = true,
  classifyDrop = classifyCacheDrop
} = {}) {
  const statsPath = getCacheStatsPath(dataDir);
  const convDir = join(getAntigravityRoot(appDataDir), 'conversations');
  if (!existsSync(convDir)) {
    return {
      ok: true,
      scannedFiles: 0,
      newRecords: 0,
      newUnexpectedDrops: 0,
      changed: false,
      stats: readCacheStats({ dataDir, now })
    };
  }

  const realNow = Date.now();
  const pendingEvents = [];
  let scannedFiles = 0;
  let newRecords = 0;
  let newUnexpectedDrops = 0;
  let stateChanged = false;
  let publicStats = null;

  try {
    const rawFiles = readdirSync(convDir).filter(name => name.endsWith('.db') && !detectCredentialLabel(name.slice(0, -3)));
    const candidates = [];
    const activeCutoff = now - activeWindowMs;
    for (const fileName of rawFiles) {
      const fullPath = join(convDir, fileName);
      const wm = statSqliteWatermark(fullPath);
      if (!wm || wm.mtimeMs < activeCutoff) continue;
      candidates.push({
        convId: fileName.slice(0, -3),
        fullPath,
        mtimeMs: wm.mtimeMs,
        fingerprint: wm.fingerprint,
        walSize: wm.walSize
      });
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const limit = Math.max(1, Math.min(200, Number(maxScanFiles) || 40));

    withFileLockSync(`${statsPath}.lock`, () => {
      const state = readRawCacheState(statsPath, now, { throwOnIoError: true });
      const bucketMap = new Map(state.hourlyBuckets.map((b) => [b.hourStartMs, { ...b }]));
      const cutoff7dHour = getHourStartMs(now) - 167 * HOUR_MS;
      const cutoff7dTs = now - RETENTION_7D_MS;
      const cutoff24hTs = now - DAY_MS;

      // 检查是否存在升级前已入账、尚未完成分叉截断的存量分叉会话；若存在则一次性回洗近 7 天小时桶
      const workspaceUriByConvId = new Map();
      const isWorkflowByConvId = new Map();
      const fetchedSummaryIds = new Set();
      let needsForkBackwash = false;
      const unmigratedConvIds = Object.entries(state.conversations)
        .filter(([, conv]) => conv && !conv.forkMigrated && (!Number.isInteger(conv.forkCutoffStepIdx) || conv.forkCutoffStepIdx < 0))
        .map(([convId]) => convId);

      if (unmigratedConvIds.length > 0 && candidates.length > 0) {
        for (const id of unmigratedConvIds) fetchedSummaryIds.add(id);
        for (const s of readConversationSummaries({ appDataDir, conversationIds: unmigratedConvIds })) {
          const firstUri = Array.isArray(s?.workspaceUris) && s.workspaceUris.length > 0 ? s.workspaceUris[0] : '';
          if (s?.conversationId) {
            if (firstUri) workspaceUriByConvId.set(s.conversationId, firstUri);
            if (s.isWorkflowAgent) isWorkflowByConvId.set(s.conversationId, true);
          }
          if (s?.isForked) {
            needsForkBackwash = true;
          }
        }
      }

      // 先筛出实际需要打开 SQLite 的脏候选，仅在存在脏候选时按 conversationIds 定点查摘要，彻底避免无限历史下全表扫描
      let dirtyCandidates = [];
      for (const item of candidates) {
        if (dirtyCandidates.length >= limit) break;
        const existingConv = state.conversations[item.convId];
        const isJustWritten = Math.abs(realNow - item.mtimeMs) <= RECENT_WRITE_GRACE_MS;
        if (
          existingConv &&
          item.mtimeMs <= existingConv.lastMtimeMs &&
          (existingConv.lastDbFingerprint ? item.fingerprint === existingConv.lastDbFingerprint : item.walSize === 0) &&
          !isJustWritten
        ) {
          continue;
        }
        dirtyCandidates.push(item);
      }

      if (!needsForkBackwash && dirtyCandidates.length > 0) {
        for (const item of dirtyCandidates) {
          const existingConv = state.conversations[item.convId];
          if (
            existingConv &&
            !existingConv.forkMigrated &&
            (!Number.isInteger(existingConv.forkCutoffStepIdx) || existingConv.forkCutoffStepIdx < 0)
          ) {
            const probeFork = readConversationForkInfo(item.convId, { appDataDir });
            if (probeFork.isForked && probeFork.inheritedCutoffStepIdx >= 0) {
              needsForkBackwash = true;
              break;
            }
          }
        }
      }

      const prevLastIdxByConvId = new Map();
      if (needsForkBackwash) {
        for (const [convId, conv] of Object.entries(state.conversations)) {
          if (conv && Number.isInteger(conv.lastIdx)) {
            prevLastIdxByConvId.set(convId, conv.lastIdx);
          }
        }
        bucketMap.clear();
        state.conversations = {};
        const backwashCutoff = Math.min(activeCutoff, cutoff7dTs);
        const backwashCandidates = [];
        for (const fileName of rawFiles) {
          const fullPath = join(convDir, fileName);
          const wm = statSqliteWatermark(fullPath);
          if (!wm || wm.mtimeMs < backwashCutoff) continue;
          backwashCandidates.push({
            convId: fileName.slice(0, -3),
            fullPath,
            mtimeMs: wm.mtimeMs,
            fingerprint: wm.fingerprint,
            walSize: wm.walSize
          });
        }
        backwashCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
        dirtyCandidates = backwashCandidates.slice(0, Math.max(limit, 2000));
        stateChanged = true;
      }

      if (dirtyCandidates.length > 0) {
        const missingSummaryIds = dirtyCandidates
          .map((c) => c.convId)
          .filter((id) => !fetchedSummaryIds.has(id));
        if (missingSummaryIds.length > 0) {
          for (const s of readConversationSummaries({ appDataDir, conversationIds: missingSummaryIds })) {
            const firstUri = Array.isArray(s?.workspaceUris) && s.workspaceUris.length > 0 ? s.workspaceUris[0] : '';
            if (s?.conversationId) {
              if (firstUri) workspaceUriByConvId.set(s.conversationId, firstUri);
              if (s.isWorkflowAgent) isWorkflowByConvId.set(s.conversationId, true);
            }
          }
        }
      }

      for (const item of dirtyCandidates) {
        const existingConv = state.conversations[item.convId];
        scannedFiles += 1;
        let db = null;
        let rows = [];
        try {
          db = new DatabaseSync(item.fullPath, { readOnly: true });
          db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=500;');
          const afterIdx = existingConv && Number.isInteger(existingConv.lastIdx)
            ? existingConv.lastIdx
            : -1;
          rows = db
            .prepare('SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx ASC')
            .all(afterIdx);

          if (rows.length === 0) {
            const summaryIsWf = Boolean(isWorkflowByConvId.get(item.convId));
            const needsWfBackfill = Boolean(existingConv && summaryIsWf && !existingConv.isWorkflowAgent);
            if (existingConv && (item.mtimeMs > existingConv.lastMtimeMs || item.fingerprint !== existingConv.lastDbFingerprint || !existingConv.forkMigrated || needsWfBackfill)) {
              existingConv.lastMtimeMs = Math.max(existingConv.lastMtimeMs || 0, item.mtimeMs);
              existingConv.lastDbFingerprint = item.fingerprint;
              existingConv.forkMigrated = true;
              if (needsWfBackfill) existingConv.isWorkflowAgent = true;
              stateChanged = true;
            }
            continue;
          }

          const convState = existingConv
            ? {
                ...existingConv,
                forkCutoffStepIdx: Number.isInteger(existingConv.forkCutoffStepIdx) ? existingConv.forkCutoffStepIdx : -1,
                forkMigrated: true,
                postForkCalls: toNonNegInt(existingConv.postForkCalls),
                isWorkflowAgent: Boolean(isWorkflowByConvId.get(item.convId) ?? existingConv.isWorkflowAgent),
                models: { ...(existingConv.models || {}) }
              }
            : {
                lastIdx: -1,
                lastMtimeMs: item.mtimeMs,
                lastDbFingerprint: item.fingerprint,
                lastModel: '',
                lastCtxTokens: 0,
                lastRequestMs: 0,
                forkCutoffStepIdx: -1,
                forkMigrated: true,
                postForkCalls: 0,
                isWorkflowAgent: Boolean(isWorkflowByConvId.get(item.convId)),
                models: {}
              };

          const forkInfo = readConversationForkInfo(item.convId, { appDataDir });
          if (forkInfo.isForked && forkInfo.inheritedCutoffStepIdx >= 0) {
            convState.forkCutoffStepIdx = forkInfo.inheritedCutoffStepIdx;
          }

          for (const row of rows) {
            if (!row || !row.data) {
              if (Number.isInteger(row?.idx) && row.idx > convState.lastIdx) {
                convState.lastIdx = row.idx;
                stateChanged = true;
              }
              continue;
            }

            let gen;
            try {
              gen = decodeGenerationMetadata(row.data);
            } catch {
              if (Number.isInteger(row.idx) && row.idx > convState.lastIdx) {
                convState.lastIdx = row.idx;
                stateChanged = true;
              }
              continue;
            }

            const totalIn = Number(gen.providerInputTokens || 0);
            const fallbackTs = convState.lastRequestMs || item.mtimeMs || now;
            const { ts: rowTs, stepIdx } = resolveRowStepMeta(db, gen, fallbackTs);

            // 分叉前从父会话原样复制的历史调用不重复计入小时桶与缓存异常统计
            if (forkInfo.isForked && isInheritedGeneration(gen, forkInfo, { rowTs })) {
              convState.lastIdx = Math.max(convState.lastIdx, Number(row.idx));
              stateChanged = true;
              continue;
            }

            if (!Number.isFinite(totalIn) || totalIn <= 0) {
              convState.lastIdx = Math.max(convState.lastIdx, Number(row.idx));
              stateChanged = true;
              continue;
            }

            newRecords += 1;
            stateChanged = true;

            const modelKey = insightModelKey(gen);
            const isPostForkFirstCall = Boolean(forkInfo.isForked && (convState.postForkCalls || 0) === 0);
            const isConversationFirstCall = !forkInfo.isForked && row.idx === 0 && Object.keys(convState.models).length === 0;
            const prevModelState = convState.models[modelKey] || null;

            if (!isConversationFirstCall && rowTs >= cutoff7dTs) {
              const bucket = getOrCreateHourlyBucket(bucketMap, rowTs);
              bucket.calls += 1;
              bucket.totalInputTokens += totalIn;
              bucket.cacheReadTokens += gen.cacheReadTokens;

              if (totalIn >= minDropCtxTokens) {
                const isFullDrop = gen.cacheReadTokens === 0;
                const isSharpDrop = Boolean(
                  prevModelState &&
                  prevModelState.lastCtxTokens >= minDropCtxTokens &&
                  gen.cacheReadTokens < prevModelState.lastCtxTokens * 0.7 &&
                  (gen.cacheReadTokens / totalIn) < 0.25
                );

                if (isFullDrop || isSharpDrop) {
                  const uncachedTokens = Math.max(0, totalIn - gen.cacheReadTokens);
                  const cost = estimateColdStartCostUsd(uncachedTokens, gen.modelName || modelKey, {
                    date: formatLocalDateKey(rowTs)
                  });

                  if (isPostForkFirstCall) {
                    bucket.idleOrRestartDrops += 1;
                  } else if (!prevModelState) {
                    bucket.firstSwitchColdStarts += 1;
                    bucket.firstSwitchCostUsd = Number(
                      (bucket.firstSwitchCostUsd + cost.extraWasteUsd).toFixed(4)
                    );
                  } else {
                    const idleMinutes = prevModelState.lastRequestMs
                      ? Math.max(0, (rowTs - prevModelState.lastRequestMs) / 60000)
                      : Infinity;
                    const transcriptSignals = inspectTranscriptTailSignals(item.convId, {
                      appDataDir,
                      prevStepIdx: prevModelState.lastStepIdx,
                      curStepIdx: stepIdx
                    });

                    let attribution;
                    try {
                      const prefixChanges = findPrefixChangeBetween(prevModelState.lastRequestMs, rowTs, {
                        dataDir,
                        workspaceRoot: workspaceUriByConvId.get(item.convId) || undefined
                      });
                      const dropClassifier = typeof classifyDrop === 'function' ? classifyDrop : classifyCacheDrop;
                      attribution = dropClassifier({
                        prevGen: prevModelState,
                        currGen: gen,
                        prevTsMs: prevModelState.lastRequestMs,
                        currTsMs: rowTs,
                        idleMinutes,
                        transcriptSignals,
                        prefixChanges,
                        minDropCtxTokens,
                        unexpectedDropMaxIdleMinutes
                      });
                    } catch {
                      attribution = {
                        cause: (transcriptSignals.reason || idleMinutes >= unexpectedDropMaxIdleMinutes)
                          ? 'idle_ttl'
                          : 'upstream_eviction',
                        label: '上游驱逐或重试'
                      };
                    }

                    if (isExpectedCacheDropCause(attribution?.cause)) {
                      bucket.idleOrRestartDrops += 1;
                    } else {
                      bucket.unexpectedDrops += 1;
                      bucket.unexpectedWasteUsd = Number(
                        (bucket.unexpectedWasteUsd + cost.extraWasteUsd).toFixed(4)
                      );
                      newUnexpectedDrops += 1;

                      const isBackwashedOldRow =
                        needsForkBackwash &&
                        prevLastIdxByConvId.has(item.convId) &&
                        Number(row.idx) <= prevLastIdxByConvId.get(item.convId);
                      // A1 分流：上游服务端驱逐属不可行动噪音，不写入 events.jsonl；cache-stats.json 照常累计
                      if (
                        emitEvents &&
                        !isBackwashedOldRow &&
                        rowTs >= cutoff24hTs &&
                        attribution?.cause !== 'upstream_eviction'
                      ) {
                        const hitPct = ((gen.cacheReadTokens / totalIn) * 100).toFixed(1);
                        const idleLabel = Number.isFinite(idleMinutes)
                          ? `${idleMinutes.toFixed(1)} 分钟`
                          : '未知间隔';
                        const ctxK = Math.round(totalIn / 1000);
                        const uncachedK = Math.round(uncachedTokens / 1000);
                        const modelDisplay = formatModelLabel(redactCredentialText(gen.modelName) || modelKey) || modelKey;
                        const reasonText = formatUnexpectedDropReason(attribution, {
                          idleLabel,
                          hitPct,
                          uncachedK,
                          extraWasteUsd: cost.extraWasteUsd
                        });
                        pendingEvents.push({
                          id: `cache-drop-${item.convId.slice(0, 8)}-${row.idx}`,
                          ts: rowTs,
                          event: 'CacheMonitor',
                          rule: 'cache_unexpected_drop',
                          action: 'anomaly',
                          conversationId: item.convId,
                          target: `${modelDisplay} (${ctxK}K ctx)`,
                          reason: reasonText,
                          estimatedSavedUsd: 0
                        });
                      }
                    }
                  }
                }
              }
            }

            if (forkInfo.isForked) {
              convState.postForkCalls = (convState.postForkCalls || 0) + 1;
            }
            convState.lastIdx = Math.max(convState.lastIdx, Number(row.idx));
            convState.lastModel = modelKey;
            convState.lastCtxTokens = totalIn;
            convState.lastRequestMs = Math.max(convState.lastRequestMs || 0, rowTs);
            convState.models[modelKey] = {
              lastRequestMs: rowTs,
              lastCtxTokens: totalIn,
              lastStepIdx: stepIdx
            };
          }

          convState.lastMtimeMs = Math.max(convState.lastMtimeMs || 0, item.mtimeMs);
          convState.lastDbFingerprint = item.fingerprint;
          state.conversations[item.convId] = convState;
        } catch {
          // 单个会话库损坏或被占锁时 Fail-Open 跳过，不影响其他会话
        } finally {
          try { db?.close(); } catch { /* noop */ }
        }
      }

      const nextBuckets = Array.from(bucketMap.values())
        .filter((b) => b.hourStartMs >= cutoff7dHour)
        .sort((a, b) => a.hourStartMs - b.hourStartMs);

      if (stateChanged || !existsSync(statsPath)) {
        const nextState = {
          version: CACHE_STATS_VERSION,
          updatedAt: newRecords > 0 ? now : (state.updatedAt || now),
          conversations: sanitizeConversationsMap(state.conversations, now),
          hourlyBuckets: nextBuckets
        };
        atomicWriteFileSync(statsPath, JSON.stringify(nextState, null, 2) + '\n');
        publicStats = buildPublicStats(nextState.hourlyBuckets, nextState.updatedAt, now);
      } else {
        publicStats = buildPublicStats(nextBuckets, state.updatedAt, now);
      }
    });

    if (pendingEvents.length > 0) {
      const existingIds = new Set(
        readEvents({ dataDir, event: 'CacheMonitor', limit: 200 }).map((e) => e.id)
      );
      for (const ev of pendingEvents) {
        if (!existingIds.has(ev.id)) {
          existingIds.add(ev.id);
          appendEvent(ev, { dataDir });
        }
      }
    }

    return {
      ok: true,
      scannedFiles,
      newRecords,
      newUnexpectedDrops,
      changed: stateChanged,
      stats: publicStats || readCacheStats({ dataDir, now })
    };
  } catch {
    return {
      ok: false,
      scannedFiles,
      newRecords,
      newUnexpectedDrops,
      changed: false,
      stats: readCacheStats({ dataDir, now })
    };
  }
}

/**
 * 启动 Sidecar 后台增量缓存监测定时任务（默认每 45 秒扫描一次，仅对新变动 DB 解码）
 */
export function startCacheMonitor({
  dataDir,
  appDataDir,
  getSettings,
  pollIntervalMs = DEFAULT_CACHE_POLL_INTERVAL_MS,
  initialDelayMs = DEFAULT_CACHE_INITIAL_DELAY_MS,
  scan = scanCacheTelemetryOnce,
  onUpdated
} = {}) {
  let stopped = false;
  let inFlight = null;
  let initialTimer = null;
  let pollTimer = null;
  let lastRunAt = 0;
  let lastOkAt = 0;
  let lastError = '';
  let lastSummary = '等待首次扫描';

  function isMonitorEnabled() {
    if (typeof getSettings !== 'function') return true;
    try {
      const s = getSettings();
      if (!s) return true;
      if (s.enabled === false) return false;
      if (s.modules?.quotaGuard?.enabled === false) return false;
      return true;
    } catch {
      return true;
    }
  }

  function scanNow({ force = false, now = Date.now() } = {}) {
    if (stopped) {
      return Promise.resolve({ ok: false, skipped: true, reason: 'stopped', stats: null });
    }
    if (!force && !isMonitorEnabled()) {
      return Promise.resolve({ ok: false, skipped: true, reason: 'disabled', stats: null });
    }
    if (inFlight) return inFlight;

    inFlight = Promise.resolve()
      .then(() => scan({ dataDir, appDataDir, now }))
      .then((res) => {
        const finishedAt = Date.now();
        lastRunAt = finishedAt;
        if (res?.ok) {
          lastOkAt = finishedAt;
          lastError = '';
          const s24 = res?.stats?.summary24h;
          const calls = Number(s24?.calls) || 0;
          const hit = typeof s24?.hitRatePct === 'number' ? `${s24.hitRatePct.toFixed(1)}%` : '-';
          lastSummary = calls > 0 ? `24h 命中 ${hit}（${calls} 次调用）` : '24h 暂无调用记录';
        } else {
          lastError = String(res?.reason || '扫描失败');
          lastSummary = `扫描未完成：${lastError}`;
        }
        if (!stopped && res?.ok && (res.changed || force) && typeof onUpdated === 'function') {
          try {
            onUpdated(res.stats, res);
          } catch {
            // 忽略回调异常
          }
        }
        return res;
      })
      .catch((err) => {
        lastRunAt = Date.now();
        lastError = String(err?.message || '扫描异常');
        lastSummary = `扫描异常：${lastError}`;
        return { ok: false, skipped: false, reason: lastError, stats: null };
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }

  const safeInterval = Math.max(1000, Number(pollIntervalMs) || DEFAULT_CACHE_POLL_INTERVAL_MS);
  const startTimer = () => {
    if (stopped) return;
    void scanNow({ force: false });
    pollTimer = setInterval(() => {
      if (stopped) return;
      void scanNow({ force: false });
    }, safeInterval);
    if (typeof pollTimer.unref === 'function') pollTimer.unref();
  };

  if (initialDelayMs > 0) {
    initialTimer = setTimeout(() => {
      initialTimer = null;
      startTimer();
    }, initialDelayMs);
    if (typeof initialTimer.unref === 'function') initialTimer.unref();
  } else {
    startTimer();
  }

  function stop() {
    stopped = true;
    if (initialTimer) {
      clearTimeout(initialTimer);
      initialTimer = null;
    }
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function getStatus() {
    return {
      id: 'cacheMonitor',
      enabled: isMonitorEnabled(),
      running: Boolean(inFlight),
      stopped,
      intervalMs: safeInterval,
      lastRunAt,
      lastOkAt,
      lastError,
      lastSummary
    };
  }

  return {
    scanNow,
    getStatus,
    stop
  };
}
