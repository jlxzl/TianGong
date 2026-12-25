/**
 * 天工（TianGong）跨会话增量上下文账本模块
 * - 沿用 conversations/<id>.db（gen_metadata + steps）增量水位扫描机制，零全量重扫
 * - 按字节偏移（lastTranscriptOffset）增量解析 brain/<id>/.system_generated/logs/transcript.jsonl，不缓存大文本正文
 * - 持久化精简聚合账本至 ${PLUGIN_DATA}/context-ledger.json（保留最近 400 天日桶与最近 1200 条会话精简头摘要）
 * - 为洞察总览 RPC（insights.overview）提供 1d/7d/30d、单日、工作区、搜索、排序与分页查询能力
 * - 全链路 Fail-Open、零第三方依赖、UTF-8 无 BOM
 */

import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readSync,
  statSync
} from 'node:fs';
import { join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { digest, readDerived, writeDerived, stamp } from './derived-cache.mjs';
import {
  atomicWriteFileSync,
  readFileSyncWithRetry,
  withFileLockSync
} from './atomic-fs.mjs';
import {
  getAntigravityRoot,
  getDefaultQuotaSamplesPath,
  isInheritedGeneration,
  isInheritedStepIndex,
  readConversationBoundaryBundle,
  readConversationChildCounts,
  readConversationForkInfo,
  readConversationGenerations,
  readConversationSteps,
  readConversationSummaries,
  readQuotaHistory,
  statSqliteWatermark,
  withConversationReadOnlyDb
} from './antigravity-db.mjs';
import { getQuotaHotDbPath } from './quota-store.mjs';
import { SEVEN_DAYS_MS } from './quota-calibration.mjs';
import {
  CACHE_DROP_CAUSES,
  CONTEXT_CATEGORY_META,
  CONTEXT_LEDGER_VERSION,
  INSIGHTS_SCHEMA_VERSION,
  clampInt,
  extractCommandProgram,
  formatLocalDateKey,
  isExpectedCacheDropCause,
  parseWorkspaceUri,
  sanitizeDateKey,
  sanitizeInsightsCoverage,
  sanitizeInsightsRange,
  sanitizeInsightsSort,
  sanitizeOverviewPick,
  unwrapJsonString
} from './insights-contract.mjs';
import {
  estimateColdStartCostUsd,
  estimateUsageCostUsd,
  formatModelLabel,
  getRuntimePricingVersion,
  normalizeModelId,
  resolveModelPricingInfo
} from './models.mjs';
import { DEFAULT_MAX_IDLE_MINUTES, classifyCacheDrop } from './prefix-fingerprint.mjs';
import { getPluginDataDir } from './settings.mjs';
import { detectCredentialLabel, redactCredentialText } from './privacy-redact.mjs';
import { safeInsightKey, insightModelKey } from './model-catalog-cache.mjs';

export const DEFAULT_LEDGER_POLL_INTERVAL_MS = 60 * 1000;
export const DEFAULT_LEDGER_INITIAL_DELAY_MS = 5 * 1000;

const DAY_MS = 24 * 3600 * 1000;
const ARCHIVED_INACTIVE_MS = 14 * DAY_MS;
const MAX_DAILY_BUCKET_DAYS = 400;
const DEFAULT_MAX_STORED_CONVERSATIONS = 1200;
const MAX_STORED_WATERMARKS = 12000;
const HEATMAP_DAYS_COUNT = 56;
const TOP_RANK_LIMIT = 12;
const DEFAULT_MAX_SCAN_FILES = 150;
const DEFAULT_ACTIVE_WINDOW_MS = MAX_DAILY_BUCKET_DAYS * DAY_MS;
const MAX_TRANSCRIPT_CHUNK_BYTES = 1024 * 1024;
const TRANSCRIPT_TAIL_BYTES = 128 * 1024;
const RECENT_WRITE_GRACE_MS = 5000;
const DEFAULT_MIN_DROP_CTX_TOKENS = 50000;
const DEFAULT_IDLE_DROP_MINUTES = DEFAULT_MAX_IDLE_MINUTES;
const MAX_DAILY_SESSION_IDS = 1000;
const MAX_TALLY_KEYS = 200;
const MAX_USER_MESSAGE_PREVIEW = 160;
const MAX_UNPRICED_MODELS = 50;

// 进程内分层只读缓存（按文件 stamp / 日期 / 运行期费率版本自动失效，严格不用于写路径）
const ledgerReadCache = new Map();
const prefixChangesReadCache = new Map();
const boundaryDerivedReadCache = new Map();
const quotaCycleReadCache = new Map();
const backfillReadCache = new Map();
const overviewQueryCache = new Map();

function getLru(cache, key) {
  if (!cache.has(key)) return undefined;
  const value = cache.get(key);
  cache.delete(key);
  cache.set(key, value);
  return value;
}

function setLru(cache, key, value, maxEntries) {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

export function clearInsightsReadCaches() {
  ledgerReadCache.clear();
  prefixChangesReadCache.clear();
  boundaryDerivedReadCache.clear();
  quotaCycleReadCache.clear();
  backfillReadCache.clear();
  overviewQueryCache.clear();
}

function resolveQuotaStoreStamp(dataDir, appDataDir) {
  const hotDbPath = getQuotaHotDbPath({ dataDir, appDataDir });
  const legacyPath = getDefaultQuotaSamplesPath({ dataDir, appDataDir });
  return `${stamp(hotDbPath)}|${stamp(`${hotDbPath}-wal`)}|${stamp(legacyPath)}`;
}

function recordSliceTimestamp(slice, ts) {
  // 仅对从零建账且具完整包络标记的切片记录 minTs/maxTs，防止旧账本已有历史记录被半途写入残缺包络
  if (!slice || slice.tsBoundsComplete !== true) return;
  const n = toNonNegInt(ts);
  if (n <= 0) return;
  if (!slice.minTs || n < slice.minTs) slice.minTs = n;
  if (n > slice.maxTs) slice.maxTs = n;
}

const BILLED_CATEGORIES = CONTEXT_CATEGORY_META.filter((m) => m.key !== 'free');
const BILLED_CATEGORY_KEYS = BILLED_CATEGORIES.map((m) => m.key);
const CACHE_DROP_CAUSE_SET = new Set(CACHE_DROP_CAUSES);
const IGNORED_SLASH_COMMANDS = new Set([
  'compact',
  'clear',
  'help',
  'exit',
  'quit',
  'status',
  'reset',
  'model'
]);

/**
 * 获取跨会话账本持久化路径（${PLUGIN_DATA}/context-ledger.json）
 */
export function getContextLedgerPath(dataDir) {
  return join(getPluginDataDir(dataDir), 'context-ledger.json');
}

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function toNonNegFloat(val, digits = 6) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Number(n.toFixed(digits)) : 0;
}

function calcHitRatePct(cacheReadTokens, totalInputTokens) {
  if (!totalInputTokens || totalInputTokens <= 0) return null;
  const pct = Math.min(100, Math.max(0, (cacheReadTokens / totalInputTokens) * 100));
  return Number(pct.toFixed(1));
}

function parseLocalDateKey(dateKey) {
  if (typeof dateKey !== 'string') return null;
  const trimmed = dateKey.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  // 使用本地中午 12 点避免夏令时切换导致跨日偏移
  const d = new Date(year, month - 1, day, 12, 0, 0, 0);
  if (
    Number.isNaN(d.getTime()) ||
    d.getFullYear() !== year ||
    d.getMonth() !== month - 1 ||
    d.getDate() !== day
  ) {
    return null;
  }
  return d;
}

function shiftLocalDateKey(dateKey, deltaDays) {
  const d = parseLocalDateKey(dateKey);
  if (!d) return '';
  d.setDate(d.getDate() + deltaDays);
  return formatLocalDateKey(d.getTime());
}

function buildDateRangeKeys(endDateKey, count) {
  const keys = [];
  for (let i = count - 1; i >= 0; i--) {
    const k = shiftLocalDateKey(endDateKey, -i);
    if (k) keys.push(k);
  }
  return keys;
}

function buildDateRangeKeysBetween(startKey, endKey, maxDays = MAX_DAILY_BUCKET_DAYS) {
  const sDate = parseLocalDateKey(startKey);
  const eDate = parseLocalDateKey(endKey);
  if (!sDate || !eDate) return [];
  const loMs = Math.min(sDate.getTime(), eDate.getTime());
  const hiMs = Math.max(sDate.getTime(), eDate.getTime());
  const totalDays = Math.max(1, Math.round((hiMs - loMs) / DAY_MS) + 1);
  const count = Math.min(maxDays, totalDays);
  const hiKey = formatLocalDateKey(hiMs);
  return buildDateRangeKeys(hiKey, count);
}

function sanitizeStringArray(raw, maxLen = MAX_UNPRICED_MODELS) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const clean = safeInsightKey(String(item || '')).trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= maxLen) break;
  }
  return out;
}

function mergeStringArrayUnique(targetArr, sourceArr, maxLen = MAX_UNPRICED_MODELS) {
  if (!Array.isArray(targetArr) || !Array.isArray(sourceArr) || sourceArr.length === 0) return;
  const seen = new Set(targetArr);
  for (const item of sourceArr) {
    if (targetArr.length >= maxLen) break;
    const clean = String(item || '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    targetArr.push(clean);
  }
}

function resolveCutoffDateKey(now) {
  const todayKey = formatLocalDateKey(now) || formatLocalDateKey(Date.now());
  return shiftLocalDateKey(todayKey, -(MAX_DAILY_BUCKET_DAYS - 1));
}

function createEmptyCategoryMap() {
  const out = {};
  for (const key of BILLED_CATEGORY_KEYS) {
    out[key] = 0;
  }
  return out;
}

function sanitizeCountMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    const cleanKey = safeInsightKey(k).trim();
    const n = toNonNegInt(v);
    if (!cleanKey || n <= 0) continue;
    out[cleanKey] = n;
    count += 1;
    if (count >= MAX_TALLY_KEYS) break;
  }
  return out;
}

function mergeCountMap(target, source) {
  if (!source || typeof source !== 'object') return;
  for (const [k, v] of Object.entries(source)) {
    const n = toNonNegInt(v);
    if (!k || n <= 0) continue;
    if (Object.prototype.hasOwnProperty.call(target, k) || Object.keys(target).length < MAX_TALLY_KEYS) {
      target[k] = (target[k] || 0) + n;
    }
  }
}

function incrementCountMap(target, key, delta = 1) {
  key = safeInsightKey(key);
  if (!key || delta <= 0) return;
  if (Object.prototype.hasOwnProperty.call(target, key) || Object.keys(target).length < MAX_TALLY_KEYS) {
    target[key] = (target[key] || 0) + delta;
  }
}

function sanitizeByModelMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [modelKey, val] of Object.entries(raw)) {
    if (!modelKey || !val || typeof val !== 'object' || Array.isArray(val)) continue;
    const key = safeInsightKey(modelKey);
    out[key] = {
      label: typeof val.label === 'string' && val.label ? redactCredentialText(val.label) : (formatModelLabel(key) || key),
      calls: toNonNegInt(val.calls),
      inputTokens: toNonNegInt(val.inputTokens),
      cacheReadTokens: toNonNegInt(val.cacheReadTokens),
      outputTokens: toNonNegInt(val.outputTokens),
      estimatedCostUsd: toNonNegFloat(val.estimatedCostUsd, 6)
    };
  }
  return out;
}

function mergeByModelMap(target, source) {
  if (!source || typeof source !== 'object') return;
  for (const [modelKey, val] of Object.entries(source)) {
    if (!modelKey || !val) continue;
    if (!target[modelKey]) {
      target[modelKey] = {
        label: val.label || formatModelLabel(modelKey) || modelKey,
        calls: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        estimatedCostUsd: 0
      };
    }
    const item = target[modelKey];
    item.calls += toNonNegInt(val.calls);
    item.inputTokens += toNonNegInt(val.inputTokens);
    item.cacheReadTokens += toNonNegInt(val.cacheReadTokens);
    item.outputTokens += toNonNegInt(val.outputTokens);
    item.estimatedCostUsd = toNonNegFloat(item.estimatedCostUsd + (Number(val.estimatedCostUsd) || 0), 6);
  }
}

function subtractCountMap(target, source) {
  if (!target || !source || typeof source !== 'object') return;
  for (const [k, rawVal] of Object.entries(source)) {
    const delta = toNonNegInt(rawVal);
    if (!delta || !Object.prototype.hasOwnProperty.call(target, k)) continue;
    const next = toNonNegInt(target[k]) - delta;
    if (next > 0) {
      target[k] = next;
    } else {
      delete target[k];
    }
  }
}

function subtractByModelMap(target, source) {
  if (!target || !source || typeof source !== 'object') return;
  for (const [modelKey, val] of Object.entries(source)) {
    if (!modelKey || !val || !target[modelKey]) continue;
    const item = target[modelKey];
    item.calls = Math.max(0, toNonNegInt(item.calls) - toNonNegInt(val.calls));
    item.inputTokens = Math.max(0, toNonNegInt(item.inputTokens) - toNonNegInt(val.inputTokens));
    item.cacheReadTokens = Math.max(0, toNonNegInt(item.cacheReadTokens) - toNonNegInt(val.cacheReadTokens));
    item.outputTokens = Math.max(0, toNonNegInt(item.outputTokens) - toNonNegInt(val.outputTokens));
    item.estimatedCostUsd = toNonNegFloat(
      Math.max(0, (Number(item.estimatedCostUsd) || 0) - (Number(val.estimatedCostUsd) || 0)),
      6
    );
    if (
      item.calls <= 0 &&
      item.inputTokens <= 0 &&
      item.cacheReadTokens <= 0 &&
      item.outputTokens <= 0 &&
      item.estimatedCostUsd <= 0
    ) {
      delete target[modelKey];
    }
  }
}

function subtractConvSlicesFromBuckets(bucketMap, convId, prevConvState) {
  if (!bucketMap || !prevConvState || !prevConvState.dailySlices) return;
  for (const [dateKey, slice] of Object.entries(prevConvState.dailySlices)) {
    const bucket = bucketMap[dateKey];
    if (!bucket || !slice) continue;
    bucket.calls = Math.max(0, toNonNegInt(bucket.calls) - toNonNegInt(slice.calls));
    bucket.turnsCount = Math.max(0, toNonNegInt(bucket.turnsCount) - toNonNegInt(slice.turnsCount));
    bucket.stepsCount = Math.max(0, toNonNegInt(bucket.stepsCount) - toNonNegInt(slice.stepsCount));
    bucket.inputTokens = Math.max(0, toNonNegInt(bucket.inputTokens) - toNonNegInt(slice.inputTokens));
    bucket.cacheReadTokens = Math.max(0, toNonNegInt(bucket.cacheReadTokens) - toNonNegInt(slice.cacheReadTokens));
    bucket.outputTokens = Math.max(0, toNonNegInt(bucket.outputTokens) - toNonNegInt(slice.outputTokens));
    bucket.thinkingTokens = Math.max(0, toNonNegInt(bucket.thinkingTokens) - toNonNegInt(slice.thinkingTokens));
    bucket.answerTokens = Math.max(0, toNonNegInt(bucket.answerTokens) - toNonNegInt(slice.answerTokens));
    bucket.estimatedCostUsd = toNonNegFloat(
      Math.max(0, (Number(bucket.estimatedCostUsd) || 0) - (Number(slice.estimatedCostUsd) || 0)),
      6
    );
    bucket.unexpectedDrops = Math.max(0, toNonNegInt(bucket.unexpectedDrops) - toNonNegInt(slice.unexpectedDrops));
    bucket.unexpectedWasteUsd = toNonNegFloat(
      Math.max(0, (Number(bucket.unexpectedWasteUsd) || 0) - (Number(slice.unexpectedWasteUsd) || 0)),
      4
    );
    bucket.unpricedCalls = Math.max(0, toNonNegInt(bucket.unpricedCalls) - toNonNegInt(slice.unpricedCalls));
    if (bucket.unpricedCalls === 0) {
      bucket.unpricedModels = [];
    }
    bucket.activeDurationMs = toNonNegFloat(
      Math.max(0, (Number(bucket.activeDurationMs) || 0) - (Number(slice.activeDurationMs) || 0)),
      3
    );
    subtractByModelMap(bucket.byModel, slice.byModel);
    if (bucket.byCategory && slice.byCategory) {
      for (const catKey of BILLED_CATEGORY_KEYS) {
        bucket.byCategory[catKey] = Math.max(
          0,
          toNonNegInt(bucket.byCategory[catKey]) - toNonNegInt(slice.byCategory[catKey])
        );
      }
    }
    subtractCountMap(bucket.skills, slice.skills);
    subtractCountMap(bucket.tools, slice.tools);
    subtractCountMap(bucket.commands, slice.commands);
    if (convId && Array.isArray(bucket.sessions)) {
      const idx = bucket.sessions.indexOf(convId);
      if (idx >= 0) {
        bucket.sessions.splice(idx, 1);
      }
    }
    if (
      bucket.calls === 0 &&
      bucket.turnsCount === 0 &&
      bucket.stepsCount === 0 &&
      bucket.sessions.length === 0 &&
      bucket.extraSessionsCount === 0
    ) {
      delete bucketMap[dateKey];
    }
  }
}

function createEmptyDailySlice() {
  return {
    calls: 0,
    turnsCount: 0,
    stepsCount: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    answerTokens: 0,
    estimatedCostUsd: 0,
    unexpectedDrops: 0,
    unexpectedWasteUsd: 0,
    unpricedCalls: 0,
    unpricedModels: [],
    activeDurationMs: 0,
    tsBoundsComplete: true,
    minTs: 0,
    maxTs: 0,
    byModel: {},
    byCategory: createEmptyCategoryMap(),
    skills: {},
    tools: {},
    commands: {}
  };
}

function sanitizeDailySlice(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const catOut = createEmptyCategoryMap();
  if (raw.byCategory && typeof raw.byCategory === 'object') {
    for (const key of BILLED_CATEGORY_KEYS) {
      catOut[key] = toNonNegInt(raw.byCategory[key]);
    }
  }
  const tsBoundsComplete = raw.tsBoundsComplete === true;
  const minTs = tsBoundsComplete ? toNonNegInt(raw.minTs) : 0;
  const rawMaxTs = tsBoundsComplete ? toNonNegInt(raw.maxTs) : 0;
  return {
    calls: toNonNegInt(raw.calls),
    turnsCount: toNonNegInt(raw.turnsCount),
    stepsCount: toNonNegInt(raw.stepsCount),
    inputTokens: toNonNegInt(raw.inputTokens),
    cacheReadTokens: toNonNegInt(raw.cacheReadTokens),
    outputTokens: toNonNegInt(raw.outputTokens),
    thinkingTokens: toNonNegInt(raw.thinkingTokens),
    answerTokens: toNonNegInt(raw.answerTokens),
    estimatedCostUsd: toNonNegFloat(raw.estimatedCostUsd, 6),
    unexpectedDrops: toNonNegInt(raw.unexpectedDrops),
    unexpectedWasteUsd: toNonNegFloat(raw.unexpectedWasteUsd, 4),
    unpricedCalls: toNonNegInt(raw.unpricedCalls),
    unpricedModels: sanitizeStringArray(raw.unpricedModels),
    activeDurationMs: toNonNegFloat(raw.activeDurationMs, 3),
    tsBoundsComplete,
    minTs,
    maxTs: rawMaxTs >= minTs ? rawMaxTs : minTs,
    byModel: sanitizeByModelMap(raw.byModel),
    byCategory: catOut,
    skills: sanitizeCountMap(raw.skills),
    tools: sanitizeCountMap(raw.tools),
    commands: sanitizeCountMap(raw.commands)
  };
}

function createEmptyDailyBucket(dateKey) {
  return {
    date: dateKey,
    sessions: [],
    extraSessionsCount: 0,
    ...createEmptyDailySlice()
  };
}

function sanitizeDailyBucket(dateKey, raw) {
  if (!parseLocalDateKey(dateKey)) return null;
  const slice = sanitizeDailySlice(raw);
  if (!slice) return null;
  const seen = new Set();
  const sessions = [];
  if (Array.isArray(raw.sessions)) {
    for (const s of raw.sessions) {
      const id = String(s || '').trim();
      if (!id || seen.has(id) || detectCredentialLabel(id)) continue;
      seen.add(id);
      if (sessions.length < MAX_DAILY_SESSION_IDS) {
        sessions.push(id);
      }
    }
  }
  const extraFromOverflow = Math.max(0, seen.size - sessions.length);
  return {
    date: dateKey,
    sessions,
    extraSessionsCount: toNonNegInt(raw.extraSessionsCount) + extraFromOverflow,
    ...slice
  };
}

function sanitizeModelsState(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (!k || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    out[safeInsightKey(k)] = {
      lastRequestMs: toNonNegInt(v.lastRequestMs),
      lastCtxTokens: toNonNegInt(v.lastCtxTokens),
      lastStepIdx: Number.isInteger(v.lastStepIdx) ? v.lastStepIdx : null
    };
  }
  return out;
}

function sanitizeConversationRecord(convId, raw, cutoffDateKey) {
  if (!convId || detectCredentialLabel(convId) || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const dailySlices = {};
  if (raw.dailySlices && typeof raw.dailySlices === 'object' && !Array.isArray(raw.dailySlices)) {
    const sliceKeys = Object.keys(raw.dailySlices)
      .filter((k) => parseLocalDateKey(k) && (!cutoffDateKey || k >= cutoffDateKey))
      .sort()
      .slice(-MAX_DAILY_BUCKET_DAYS);
    for (const dk of sliceKeys) {
      const cleanSlice = sanitizeDailySlice(raw.dailySlices[dk]);
      if (cleanSlice) dailySlices[dk] = cleanSlice;
    }
  }

  const lastDropCause = typeof raw.lastDropCause === 'string' && CACHE_DROP_CAUSE_SET.has(raw.lastDropCause)
    ? raw.lastDropCause
    : null;

  return {
    conversationId: convId,
    title: redactCredentialText(raw.title),
    workspaceName: redactCredentialText(raw.workspaceName),
    workspacePath: safeLocator(raw.workspacePath),
    workspaceUri: safeLocator(raw.workspaceUri),
    model: safeInsightKey(raw.model),
    modelLabel: redactCredentialText(raw.modelLabel),
    status: redactCredentialText(raw.status),
    isRunning: Boolean(raw.isRunning),
    isChild: Boolean(raw.isChild),
    agentName: redactCredentialText(raw.agentName),
    parentConversationId: safeLocator(raw.parentConversationId),
    isWorkflowAgent: Boolean(raw.isWorkflowAgent),
    workflowRole: redactCredentialText(raw.workflowRole),
    workflowStepIndex: Number.isInteger(raw.workflowStepIndex) ? raw.workflowStepIndex : null,
    isForked: Boolean(raw.isForked),
    forkParentConversationId: safeLocator(raw.forkParentConversationId),
    forkCutoffStepIdx: Number.isInteger(raw.forkCutoffStepIdx) ? raw.forkCutoffStepIdx : -1,
    forkMigrated: Boolean(raw.forkMigrated),
    postForkGenCount: toNonNegInt(raw.postForkGenCount),
    childCount: toNonNegInt(raw.childCount),
    lastGenIdx: Number.isInteger(raw.lastGenIdx) ? raw.lastGenIdx : -1,
    lastStepIdx: Number.isInteger(raw.lastStepIdx) ? raw.lastStepIdx : -1,
    lastMtimeMs: toNonNegInt(raw.lastMtimeMs),
    lastDbFingerprint: typeof raw.lastDbFingerprint === 'string' ? raw.lastDbFingerprint : '',
    lastTranscriptSize: toNonNegInt(raw.lastTranscriptSize),
    lastTranscriptOffset: toNonNegInt(raw.lastTranscriptOffset),
    stepsCount: toNonNegInt(raw.stepsCount),
    dbStepsCount: toNonNegInt(raw.dbStepsCount),
    turnsCount: toNonNegInt(raw.turnsCount),
    latestCtxTokens: toNonNegInt(raw.latestCtxTokens),
    contextMaxTokens: toNonNegInt(raw.contextMaxTokens),
    totalInputTokens: toNonNegInt(raw.totalInputTokens),
    uncachedInputTokens: toNonNegInt(raw.uncachedInputTokens),
    cacheReadTokens: toNonNegInt(raw.cacheReadTokens),
    outputTokens: toNonNegInt(raw.outputTokens),
    thinkingTokens: toNonNegInt(raw.thinkingTokens),
    answerTokens: toNonNegInt(raw.answerTokens),
    estimatedCostUsd: toNonNegFloat(raw.estimatedCostUsd, 6),
    unexpectedDrops: toNonNegInt(raw.unexpectedDrops),
    unexpectedWasteUsd: toNonNegFloat(raw.unexpectedWasteUsd, 4),
    unpricedCalls: toNonNegInt(raw.unpricedCalls),
    unpricedModels: sanitizeStringArray(raw.unpricedModels),
    lastUserMessage: typeof raw.lastUserMessage === 'string'
      ? redactCredentialText(raw.lastUserMessage).replace(/\s+/g, ' ').trim().slice(0, MAX_USER_MESSAGE_PREVIEW)
      : '',
    archived: Boolean(raw.archived),
    activeDurationMs: toNonNegFloat(raw.activeDurationMs, 3),
    lastActiveMs: toNonNegInt(raw.lastActiveMs),
    lastDropCause,
    modelsState: sanitizeModelsState(raw.modelsState),
    byModel: sanitizeByModelMap(raw.byModel),
    skills: sanitizeCountMap(raw.skills),
    tools: sanitizeCountMap(raw.tools),
    commands: sanitizeCountMap(raw.commands),
    dailySlices
  };
}

function pruneDailyBuckets(rawBuckets, cutoffDateKey) {
  if (!rawBuckets || typeof rawBuckets !== 'object' || Array.isArray(rawBuckets)) return {};
  const validKeys = Object.keys(rawBuckets)
    .filter((k) => parseLocalDateKey(k) && (!cutoffDateKey || k >= cutoffDateKey))
    .sort();
  const keptKeys = validKeys.length > MAX_DAILY_BUCKET_DAYS
    ? validKeys.slice(-MAX_DAILY_BUCKET_DAYS)
    : validKeys;
  const out = {};
  for (const k of keptKeys) {
    const clean = sanitizeDailyBucket(k, rawBuckets[k]);
    if (clean) out[k] = clean;
  }
  return out;
}

function createEmptyLedgerState() {
  return {
    version: CONTEXT_LEDGER_VERSION,
    updatedAt: 0,
    dailyBuckets: {},
    conversations: {},
    watermarks: {}
  };
}

function sanitizeWatermarksMap(raw, { minMtimeMs = 0, maxWatermarks = MAX_STORED_WATERMARKS } = {}) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const safeMax = clampInt(maxWatermarks, MAX_STORED_WATERMARKS, 1, 100000);
  const safeMinMtime = typeof minMtimeMs === 'number' && Number.isFinite(minMtimeMs) && minMtimeMs > 0
    ? minMtimeMs
    : 0;
  const kept = [];
  for (const [convId, w] of Object.entries(raw)) {
    if (!convId || detectCredentialLabel(convId) || !w || typeof w !== 'object' || Array.isArray(w)) continue;
    const m = toNonNegInt(w.m);
    if (m > 0 && safeMinMtime > 0 && m < safeMinMtime) continue;
    kept.push([
      convId,
      {
        m,
        g: Number.isInteger(w.g) ? w.g : -1,
        s: Number.isInteger(w.s) ? w.s : -1,
        t: toNonNegInt(w.t),
        f: typeof w.f === 'string' ? w.f : ''
      }
    ]);
  }
  if (kept.length > safeMax) {
    kept.sort((a, b) => b[1].m - a[1].m || a[0].localeCompare(b[0]));
    kept.length = safeMax;
  }
  for (const [convId, entry] of kept) {
    out[convId] = entry;
  }
  return out;
}

function pruneConversationsWithWatermarks(
  rawConvs,
  rawWatermarks,
  cutoffDateKey,
  maxStoredConversations = DEFAULT_MAX_STORED_CONVERSATIONS,
  minWatermarkMtimeMs = 0
) {
  const maxKeep = clampInt(maxStoredConversations, DEFAULT_MAX_STORED_CONVERSATIONS, 1, 5000);
  const watermarks = sanitizeWatermarksMap(rawWatermarks, { minMtimeMs: minWatermarkMtimeMs });
  if (!rawConvs || typeof rawConvs !== 'object' || Array.isArray(rawConvs)) {
    return { conversations: {}, watermarks };
  }
  const kept = [];
  for (const [convId, raw] of Object.entries(rawConvs)) {
    const clean = sanitizeConversationRecord(convId, raw, cutoffDateKey);
    if (!clean) continue;
    const touchMs = Math.max(clean.lastActiveMs, clean.lastMtimeMs);
    kept.push([convId, clean, touchMs]);
  }
  if (kept.length > maxKeep) {
    // 至少保护 75% 的非工作流主会话不被百级工作流子代理挤出；超出 75% 的剩余席位由剩余主会话与工作流按最近活跃时间公平竞争，绝不用更旧的工作流挤出更新的主会话
    const nonWf = [];
    const wf = [];
    for (const item of kept) {
      if (item[1].isWorkflowAgent) wf.push(item);
      else nonWf.push(item);
    }
    const byRecency = (a, b) => b[2] - a[2] || a[0].localeCompare(b[0]);
    nonWf.sort(byRecency);
    wf.sort(byRecency);
    const minNonWfProtect = Math.ceil(maxKeep * 0.75);
    const protectedNonWf = nonWf.slice(0, minNonWfProtect);
    const remainingSlots = Math.max(0, maxKeep - protectedNonWf.length);
    const candidates = [...nonWf.slice(protectedNonWf.length), ...wf].sort(byRecency);
    const keptFinal = [...protectedNonWf, ...candidates.slice(0, remainingSlots)];
    const evicted = candidates.slice(remainingSlots);
    for (const [evictedId, evictedConv] of evicted) {
      watermarks[evictedId] = {
        m: evictedConv.lastMtimeMs,
        g: evictedConv.lastGenIdx,
        s: evictedConv.lastStepIdx,
        t: evictedConv.lastTranscriptOffset,
        f: evictedConv.lastDbFingerprint || ''
      };
    }
    kept.length = 0;
    kept.push(...keptFinal);
  }
  const conversations = {};
  for (const [convId, clean] of kept) {
    delete watermarks[convId];
    conversations[convId] = clean;
  }
  return {
    conversations,
    watermarks: sanitizeWatermarksMap(watermarks, { minMtimeMs: minWatermarkMtimeMs })
  };
}

function readLedgerState(
  filePath,
  now,
  { throwOnIoError = false, maxStoredConversations = DEFAULT_MAX_STORED_CONVERSATIONS } = {}
) {
  let raw;
  try {
    raw = readFileSyncWithRetry(filePath);
  } catch (err) {
    if (throwOnIoError) throw err;
    return { state: createEmptyLedgerState(), exists: false, corrupt: false, watermarksPruned: false };
  }
  if (raw === null) {
    return { state: createEmptyLedgerState(), exists: false, corrupt: false, watermarksPruned: false };
  }
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('invalid');
    }
    const cutoffDateKey = resolveCutoffDateKey(now);
    const minMtimeMs = Math.max(0, (Number(now) || Date.now()) - DEFAULT_ACTIVE_WINDOW_MS);
    const rawWatermarkCount = parsed.watermarks && typeof parsed.watermarks === 'object' && !Array.isArray(parsed.watermarks)
      ? Object.keys(parsed.watermarks).length
      : 0;
    const { conversations, watermarks } = pruneConversationsWithWatermarks(
      parsed.conversations,
      parsed.watermarks,
      cutoffDateKey,
      maxStoredConversations,
      minMtimeMs
    );
    const watermarksPruned = Object.keys(watermarks).length !== rawWatermarkCount;
    return {
      exists: true,
      corrupt: false,
      watermarksPruned,
      state: {
        version: CONTEXT_LEDGER_VERSION,
        updatedAt: toNonNegInt(parsed.updatedAt),
        dailyBuckets: pruneDailyBuckets(parsed.dailyBuckets, cutoffDateKey),
        conversations,
        watermarks
      }
    };
  } catch {
    return { state: createEmptyLedgerState(), exists: true, corrupt: true, watermarksPruned: false };
  }
}

function getOrCreateBucket(bucketMap, dateKey) {
  let bucket = bucketMap[dateKey];
  if (!bucket) {
    bucket = createEmptyDailyBucket(dateKey);
    bucketMap[dateKey] = bucket;
  }
  return bucket;
}

function getOrCreateSlice(convState, dateKey) {
  let slice = convState.dailySlices[dateKey];
  if (!slice) {
    slice = createEmptyDailySlice();
    convState.dailySlices[dateKey] = slice;
  }
  return slice;
}

function recordBucketSession(bucket, convId) {
  if (!convId) return;
  if (bucket.sessions.includes(convId)) return;
  if (bucket.sessions.length < MAX_DAILY_SESSION_IDS) {
    bucket.sessions.push(convId);
  } else {
    bucket.extraSessionsCount += 1;
  }
}

function parseToolArgsObject(raw) {
  const unwrapped = unwrapJsonString(raw);
  if (unwrapped && typeof unwrapped === 'object' && !Array.isArray(unwrapped)) {
    return unwrapped;
  }
  return {};
}

function stripLineRangeSuffix(rawSpec) {
  if (typeof rawSpec !== 'string') return '';
  const trimmed = rawSpec.trim();
  const match = trimmed.match(/^(.*):(\d+)(?:-(\d+))?$/);
  return match ? match[1] : trimmed;
}

function extractSkillFromPath(rawPath) {
  const unwrapped = unwrapJsonString(rawPath);
  if (typeof unwrapped !== 'string' || !unwrapped) return '';
  const clean = stripLineRangeSuffix(redactCredentialText(unwrapped));
  const match = /(?:^|[/\\])([^/\\]+)[/\\]SKILL\.md$/i.exec(clean);
  if (!match) return '';
  const candidate = match[1].trim();
  if (!candidate || candidate.toLowerCase() === 'skills') return '';
  return candidate;
}

function extractSkillsFromToolCall(toolName, args) {
  const lowerTool = toolName.toLowerCase();
  const found = new Set();

  if (lowerTool === 'read_file' || lowerTool === 'view_file') {
    const rawPath = args.Path ?? args.path ?? args.AbsolutePath ?? args.filePath ?? args.TargetFile ?? args.file_path ?? '';
    const skillName = extractSkillFromPath(rawPath);
    if (skillName) found.add(skillName);
    return Array.from(found);
  }

  if (
    lowerTool === 'fast_read_slices' ||
    lowerTool === 'mcp_agy-fast_fast_read_slices' ||
    lowerTool === 'mcp__agy-fast__fast_read_slices'
  ) {
    const rawList = unwrapJsonString(args.lineRanges ?? args.ranges ?? args.paths ?? args.files);
    const items = Array.isArray(rawList)
      ? rawList
      : (typeof rawList === 'string' && rawList.trim() ? [rawList] : []);
    for (const item of items) {
      const rawSpec = typeof item === 'string'
        ? item
        : (item && typeof item === 'object' ? (item.path ?? item.filePath ?? item.Path ?? '') : '');
      const skillName = extractSkillFromPath(rawSpec);
      if (skillName) found.add(skillName);
    }
  }

  return Array.from(found);
}

function safeUserText(entry) {
  return redactCredentialText([entry.content, entry.user_input, entry.text]
    .filter((v) => typeof v === 'string' && v.trim())
    .join('\n'));
}

function extractLastUserMessagePreview(raw) {
  if (!raw) return '';

  const reqMatch = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(raw);
  if (reqMatch) {
    const inner = reqMatch[1].replace(/\s+/g, ' ').trim();
    if (inner) return inner.slice(0, MAX_USER_MESSAGE_PREVIEW);
    const stripped = raw
      .replace(/<USER_REQUEST>[\s\S]*?<\/USER_REQUEST>/gi, '')
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    return stripped ? stripped.slice(0, MAX_USER_MESSAGE_PREVIEW) : '';
  }

  const compact = raw
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return compact ? compact.slice(0, MAX_USER_MESSAGE_PREVIEW) : '';
}

function computeArchivedFlag(conv, nowMs) {
  if (!conv || typeof conv !== 'object') return false;
  if (/archived/i.test(String(conv.status || ''))) return true;
  if (conv.isRunning) return false;
  const lastActive = toNonNegInt(conv.lastActiveMs) || toNonNegInt(conv.lastMtimeMs);
  if (lastActive > 0 && Number.isFinite(nowMs) && nowMs - lastActive > ARCHIVED_INACTIVE_MS) {
    return true;
  }
  return false;
}

function isConversationArchived(conv, nowMs) {
  if (!conv || typeof conv !== 'object') return false;
  if (/archived/i.test(String(conv.status || ''))) return true;
  if (conv.isRunning) return false;
  const lastActive = toNonNegInt(conv.lastActiveMs) || toNonNegInt(conv.lastMtimeMs);
  if (lastActive > 0 && Number.isFinite(nowMs)) {
    return nowMs - lastActive > ARCHIVED_INACTIVE_MS;
  }
  return Boolean(conv.archived);
}

function extractSkillsFromUserInput(text) {
  if (typeof text !== 'string' || !text) return [];
  const found = new Set();

  // 1. 优先识别宿主展开后的 <SKILL>...</SKILL> 元数据块
  const skillTagRegex = /<SKILL>([\s\S]*?)(?:<\/SKILL>|$)/gi;
  let tagMatch;
  while ((tagMatch = skillTagRegex.exec(text)) !== null) {
    const inner = tagMatch[1] || '';
    const quotedMatch = /(?:read and use|use|load)\s+the\s+["']([^"'\r\n]+)["']\s+skill/i.exec(inner);
    if (quotedMatch && quotedMatch[1]) {
      found.add(quotedMatch[1].trim());
      continue;
    }
    const bareMatch = /^\s*([A-Za-z0-9_.-]{1,64})\s*$/m.exec(inner);
    if (bareMatch && bareMatch[1]) {
      found.add(bareMatch[1].trim());
    }
  }

  // 2. 识别用户消息行首或 <USER_REQUEST> 内的 /skill 触发（排除常见内建界面命令与路径）
  const reqMatch = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(text);
  const scopeText = reqMatch ? reqMatch[1] : text;
  const slashRegex = /(?:^|\r?\n)\s*\/([A-Za-z][A-Za-z0-9_-]{1,63})(?=\s|$)/g;
  let slashMatch;
  while ((slashMatch = slashRegex.exec(scopeText)) !== null) {
    const name = slashMatch[1].trim();
    if (!name || IGNORED_SLASH_COMMANDS.has(name.toLowerCase())) continue;
    found.add(name);
  }

  return Array.from(found);
}

function extractProgramsFromToolCall(toolName, args) {
  const lowerTool = toolName.toLowerCase();
  const programs = [];

  if (
    lowerTool === 'run_command' ||
    lowerTool === 'bash' ||
    lowerTool === 'pwsh' ||
    lowerTool === 'execute_command' ||
    lowerTool === 'shell'
  ) {
    const rawCmd = args.CommandLine ?? args.commandLine ?? args.command ?? args.cmd ?? args.script ?? '';
    const prog = extractCommandProgram(redactCredentialText(rawCmd));
    if (prog) programs.push(prog);
    return programs;
  }

  if (lowerTool.endsWith('run_checks')) {
    const rawList = unwrapJsonString(args.commands);
    if (Array.isArray(rawList)) {
      for (const item of rawList) {
        const cmdStr = typeof item === 'string' ? item : item?.command;
        const prog = extractCommandProgram(redactCredentialText(cmdStr));
        if (prog) programs.push(prog);
      }
    } else if (typeof rawList === 'string') {
      const prog = extractCommandProgram(redactCredentialText(rawList));
      if (prog) programs.push(prog);
    }
  }

  return programs;
}

/**
 * 估算单次 generation 的 9 类计费 Token 构成，确保严格对齐 CONTEXT_CATEGORY_META
 */
function estimateGenCategoryBreakdown(gen, convSignals) {
  const out = createEmptyCategoryMap();
  const totalIn = toNonNegInt(gen.providerInputTokens);
  const rawOut = toNonNegInt(gen.outputTokens);
  const rawThinking = toNonNegInt(gen.thinkingTokens);
  const rawAnswer = toNonNegInt(gen.answerTokens);

  let thinking = 0;
  let answer = 0;
  if (rawOut > 0) {
    thinking = Math.min(rawOut, rawThinking);
    const remainOut = Math.max(0, rawOut - thinking);
    answer = rawAnswer > 0 ? Math.min(remainOut, rawAnswer) : remainOut;
    const leftover = remainOut - answer;
    if (leftover > 0) answer += leftover;
  } else {
    thinking = rawThinking;
    answer = rawAnswer;
  }
  out.thinking = thinking;
  out.answer = answer;

  if (totalIn <= 0) return out;

  const inputWeights = createEmptyCategoryMap();
  const nativeCats = Array.isArray(gen.contextCategories) ? gen.contextCategories : [];
  let hasNative = false;

  for (const grp of nativeCats) {
    if (!grp || typeof grp !== 'object') continue;
    const labelLower = String(grp.label || '').toLowerCase();
    const grpTokens = toNonNegInt(grp.tokens);
    const children = Array.isArray(grp.children) ? grp.children : [];

    if (labelLower.includes('chat') && children.length > 0) {
      let childAssigned = 0;
      for (const child of children) {
        const cl = String(child?.label || '').toUpperCase();
        const ct = toNonNegInt(child?.tokens);
        if (ct <= 0) continue;
        hasNative = true;
        childAssigned += ct;
        if (cl.includes('SYSTEM')) inputWeights.system += ct;
        else if (cl.includes('USER')) inputWeights.user += ct;
        else if (cl.includes('PLANNER') || cl.includes('ASSISTANT')) inputWeights.answer += ct;
        else if (cl.includes('MEDIA') || cl.includes('IMAGE')) inputWeights.media += ct;
        else inputWeights.tools += ct;
      }
      if (grpTokens > childAssigned) {
        hasNative = true;
        inputWeights.tools += grpTokens - childAssigned;
      }
      continue;
    }

    if (grpTokens <= 0) continue;
    hasNative = true;
    if (labelLower.includes('rule') || labelLower.includes('plugin') || labelLower.includes('subagent')) {
      inputWeights.prefixLocal += grpTokens;
    } else if (labelLower.includes('system')) {
      inputWeights.prefixHost += grpTokens;
    } else if (labelLower.includes('skill')) {
      inputWeights.skills += grpTokens;
    } else if (labelLower.includes('tool')) {
      inputWeights.tools += grpTokens;
    } else if (labelLower.includes('media') || labelLower.includes('image')) {
      inputWeights.media += grpTokens;
    } else if (labelLower.includes('user')) {
      inputWeights.user += grpTokens;
    } else {
      inputWeights.prefixHost += grpTokens;
    }
  }

  if (!hasNative) {
    // 历史记录缺少 context[3] 拆解时，根据会话已观测信号构造轻量确定性估算
    const prefixHostBase = Math.min(totalIn, Math.max(Math.round(totalIn * 0.25), Math.min(totalIn, 12000)));
    const remaining = Math.max(0, totalIn - prefixHostBase);
    inputWeights.prefixHost = prefixHostBase;
    inputWeights.prefixLocal = Math.round(remaining * 0.15);
    inputWeights.system = Math.round(remaining * 0.15);
    inputWeights.user = Math.round(remaining * 0.25);
    inputWeights.skills = convSignals.skillCount > 0 ? Math.round(remaining * 0.15) : 0;
    inputWeights.tools = Math.max(0, remaining - inputWeights.prefixLocal - inputWeights.system - inputWeights.user - inputWeights.skills);
  }

  let weightSum = 0;
  for (const key of BILLED_CATEGORY_KEYS) {
    weightSum += inputWeights[key];
  }
  if (weightSum <= 0) {
    out.prefixHost += totalIn;
    return out;
  }

  // 将输入权重按比例锚定到权威 providerInputTokens
  let assigned = 0;
  let largestKey = 'prefixHost';
  let largestVal = -1;
  const scaled = {};
  for (const key of BILLED_CATEGORY_KEYS) {
    const val = Math.floor((inputWeights[key] / weightSum) * totalIn);
    scaled[key] = val;
    assigned += val;
    if (inputWeights[key] > largestVal) {
      largestVal = inputWeights[key];
      largestKey = key;
    }
  }
  const diff = totalIn - assigned;
  if (diff !== 0) {
    scaled[largestKey] = Math.max(0, (scaled[largestKey] || 0) + diff);
  }
  for (const key of BILLED_CATEGORY_KEYS) {
    out[key] += scaled[key] || 0;
  }
  return out;
}

function readLedgerStateCached(
  filePath,
  now,
  { maxStoredConversations = DEFAULT_MAX_STORED_CONVERSATIONS, fileStamp = '' } = {}
) {
  const effectiveStamp = fileStamp || stamp(filePath);
  if (!effectiveStamp) {
    return { state: createEmptyLedgerState(), exists: false, corrupt: false, watermarksPruned: false };
  }
  const todayKey = formatLocalDateKey(now) || '';
  const cacheKey = `${filePath}|${effectiveStamp}|${todayKey}|${maxStoredConversations}`;
  const hit = getLru(ledgerReadCache, cacheKey);
  if (hit) return hit;
  const loaded = readLedgerState(filePath, now, { maxStoredConversations });
  if (loaded.exists && !loaded.corrupt) {
    setLru(ledgerReadCache, cacheKey, loaded, 4);
  }
  return loaded;
}

function readPrefixFingerprintChanges(dataDir, { useCache = true } = {}) {
  try {
    const fpPath = join(getPluginDataDir(dataDir), 'prefix-fingerprints.json');
    const fpStamp = stamp(fpPath);
    if (!fpStamp) return [];
    const cacheKey = `${fpPath}|${fpStamp}`;
    if (useCache) {
      const hit = getLru(prefixChangesReadCache, cacheKey);
      if (hit) return hit;
    }
    const raw = readFileSyncWithRetry(fpPath);
    if (!raw) return [];
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    const changes = Array.isArray(parsed?.changes) ? parsed.changes : [];
    if (useCache) {
      setLru(prefixChangesReadCache, cacheKey, changes, 4);
    }
    return changes;
  } catch {
    return [];
  }
}

function readDerivedCached(sliceCachePath) {
  const s = stamp(sliceCachePath);
  if (!s) return null;
  const cacheKey = `${sliceCachePath}|${s}`;
  const hit = getLru(boundaryDerivedReadCache, cacheKey);
  if (hit !== undefined) return hit;
  const data = readDerived(sliceCachePath);
  if (data) setLru(boundaryDerivedReadCache, cacheKey, data, 8);
  return data;
}

function writeDerivedCached(sliceCachePath, data) {
  writeDerived(sliceCachePath, data);
  const s = stamp(sliceCachePath);
  if (s) {
    setLru(boundaryDerivedReadCache, `${sliceCachePath}|${s}`, data, 8);
  }
}

function normalizeLocalFilePath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  let normalized = resolve(rawPath.trim()).replace(/\\/g, '/');
  const drive = normalized.match(/^([A-Za-z]):(\/.*|$)/);
  if (drive) {
    normalized = `${drive[1].toUpperCase()}:${drive[2] || '/'}`;
  }
  if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return normalized;
}

function isPathInsideLocalRoot(filePath, rootPath) {
  if (!filePath || !rootPath) return false;
  const isWin = process.platform === 'win32';
  const f = isWin ? filePath.toLowerCase() : filePath;
  const r = isWin ? rootPath.toLowerCase() : rootPath;
  if (f === r) return true;
  const prefix = r.endsWith('/') ? r : `${r}/`;
  return f.startsWith(prefix);
}

function resolveLocalWorkspaceFilter(workspaceFilter) {
  if (typeof workspaceFilter !== 'string') return '';
  const trimmed = workspaceFilter.trim();
  if (!trimmed || /^(?:vscode-remote|ssh):\/\//i.test(trimmed)) return '';
  const decoded = /^file:\/\//i.test(trimmed) ? parseWorkspaceUri(trimmed).path : trimmed;
  if (!decoded) return '';
  return normalizeLocalFilePath(decoded);
}

function filterPrefixChangesForWindow(prefixChanges, startMs, endMs, workspaceFilter) {
  if (!Array.isArray(prefixChanges) || prefixChanges.length === 0) return [];
  const startNum = Number(startMs);
  const endNum = Number(endMs);
  const hasStart = Number.isFinite(startNum) && startNum > 0;
  const hasEnd = Number.isFinite(endNum) && endNum > 0;
  if (!hasStart && !hasEnd) return [];

  const a = hasStart ? startNum : endNum;
  const b = hasEnd ? endNum : startNum;
  const lo = Math.min(a, b) - 5000;
  const hi = Math.max(a, b) + 5000;

  const hasWorkspaceFilter = typeof workspaceFilter === 'string' && workspaceFilter.trim().length > 0;
  const isRemote = hasWorkspaceFilter && /^(?:vscode-remote|ssh):\/\//i.test(workspaceFilter.trim());
  const wsNorm = hasWorkspaceFilter && !isRemote ? resolveLocalWorkspaceFilter(workspaceFilter) : '';

  const matched = [];
  for (const ch of prefixChanges) {
    if (!ch || typeof ch !== 'object') continue;
    const at = Number(ch.detectedAtMs || 0);
    if (!Number.isFinite(at) || at < lo || at > hi) continue;

    const displayPath = typeof ch.displayPath === 'string' ? ch.displayPath.trim() : '';
    const isWorkspaceItem = displayPath.startsWith('<workspace>/');
    if (isWorkspaceItem) {
      if (hasWorkspaceFilter) {
        if (isRemote || !wsNorm || typeof ch.path !== 'string' || !ch.path.trim()) continue;
        if (!isPathInsideLocalRoot(normalizeLocalFilePath(ch.path), wsNorm)) continue;
      }
      matched.push(ch);
      continue;
    }

    // 仅对非 <workspace>/ 项兼容缺省 path/changeType 的最小测试夹具
    matched.push({
      ...ch,
      path: ch.path || ch.displayPath,
      changeType: ch.changeType || 'modified'
    });
  }
  return matched;
}

function inspectTranscriptTailForSignals(convId, { appDataDir, prevStepIdx = null, curStepIdx = null } = {}) {
  const empty = {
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
  if (!existsSync(transcriptPath)) {
    return empty;
  }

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

  return { serverRestart, compaction, settingsChange, hasNewImage };
}

function parseEntryTimestampMs(entry, stepTimestampMap, fallbackTs) {
  if (typeof entry.ts === 'number' && Number.isFinite(entry.ts) && entry.ts > 0) {
    return toNonNegInt(entry.ts);
  }
  const rawDate = entry.created_at || entry.timestamp;
  if (typeof rawDate === 'string' && rawDate.trim()) {
    const parsed = Date.parse(rawDate);
    if (Number.isFinite(parsed) && parsed > 0) return toNonNegInt(parsed);
  }
  if (Number.isInteger(entry.step_index) && stepTimestampMap.has(entry.step_index)) {
    return toNonNegInt(stepTimestampMap.get(entry.step_index)) || toNonNegInt(fallbackTs);
  }
  return toNonNegInt(fallbackTs);
}

/**
 * 按字节偏移增量读取 transcript.jsonl，提取技能加载、工具调用、命令程序与 USER_INPUT 轮次
 */
function scanTranscriptIncremental(
  convId,
  convState,
  { appDataDir, bucketMap, stepTimestampMap, fallbackTs, cutoffDateKey, forkInfo = null }
) {
  const transcriptPath = join(
    getAntigravityRoot(appDataDir),
    'brain',
    convId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  if (!existsSync(transcriptPath)) {
    return { changed: false, records: 0 };
  }

  let st;
  try {
    st = statSync(transcriptPath);
  } catch {
    return { changed: false, records: 0 };
  }

  const fileSize = toNonNegInt(st.size);
  let offset = toNonNegInt(convState.lastTranscriptOffset);
  let changed = false;

  if (offset > fileSize) {
    // 日志被截断或重建时重置偏移
    offset = 0;
    convState.lastTranscriptOffset = 0;
    changed = true;
  }
  if (convState.lastTranscriptSize !== fileSize) {
    convState.lastTranscriptSize = fileSize;
    changed = true;
  }
  if (fileSize <= offset) {
    return { changed, records: 0 };
  }

  let fd = null;
  let buf;
  let actual = 0;
  try {
    fd = openSync(transcriptPath, 'r');
    const toRead = Math.min(fileSize - offset, MAX_TRANSCRIPT_CHUNK_BYTES);
    buf = Buffer.allocUnsafe(toRead);
    actual = readSync(fd, buf, 0, toRead, offset);
  } catch {
    return { changed, records: 0 };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }

  if (actual <= 0) {
    return { changed, records: 0 };
  }

  const slice = buf.subarray(0, actual);
  const lastNlIdx = slice.lastIndexOf(0x0a);
  let parseText = '';
  let nextOffset = offset;

  if (lastNlIdx >= 0) {
    parseText = slice.subarray(0, lastNlIdx + 1).toString('utf8');
    nextOffset = offset + lastNlIdx + 1;
    if (offset + actual === fileSize && slice.subarray(lastNlIdx + 1).toString('utf8').trim() === '') {
      nextOffset = offset + actual;
    }
  } else if (offset + actual === fileSize && actual < MAX_TRANSCRIPT_CHUNK_BYTES) {
    const candidate = slice.toString('utf8').trim();
    if (candidate) {
      try {
        JSON.parse(candidate);
        parseText = candidate;
        nextOffset = offset + actual;
      } catch {
        // 半行尚未写完，等待下次扫描
        return { changed, records: 0 };
      }
    } else {
      nextOffset = offset + actual;
    }
  } else {
    // 单行超过 1MB 上限，跳过至下一换行符避免阻塞水位
    nextOffset = offset + actual;
    convState.lastTranscriptOffset = nextOffset;
    return { changed: true, records: 0 };
  }

  if (nextOffset !== convState.lastTranscriptOffset) {
    convState.lastTranscriptOffset = nextOffset;
    changed = true;
  }

  if (!parseText) {
    return { changed, records: 0 };
  }

  let records = 0;
  const lines = parseText.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;

    const entryTs = parseEntryTimestampMs(entry, stepTimestampMap, fallbackTs);
    if (forkInfo?.isForked) {
      if (Number.isInteger(entry.step_index) && isInheritedStepIndex(entry.step_index, forkInfo)) {
        continue;
      }
      if (!Number.isInteger(entry.step_index) && forkInfo.forkCreatedMs > 0 && entryTs > 0 && entryTs < forkInfo.forkCreatedMs) {
        continue;
      }
    }

    records += 1;
    changed = true;
    if (entryTs > convState.lastActiveMs) {
      convState.lastActiveMs = entryTs;
    }
    const dateKey = formatLocalDateKey(entryTs) || formatLocalDateKey(fallbackTs);
    const keepDaily = Boolean(dateKey && (!cutoffDateKey || dateKey >= cutoffDateKey));
    const bucket = keepDaily ? getOrCreateBucket(bucketMap, dateKey) : null;
    const sliceEntry = keepDaily ? getOrCreateSlice(convState, dateKey) : null;
    if (bucket) recordBucketSession(bucket, convId);
    if (sliceEntry) recordSliceTimestamp(sliceEntry, entryTs);

    const typeUpper = String(entry.type || '').toUpperCase();
    if (typeUpper === 'USER_INPUT') {
      convState.turnsCount += 1;
      if (bucket) bucket.turnsCount += 1;
      if (sliceEntry) sliceEntry.turnsCount += 1;

      const userText = safeUserText(entry);
      const msgPreview = extractLastUserMessagePreview(userText);
      if (msgPreview) {
        convState.lastUserMessage = msgPreview;
      }
      const skills = extractSkillsFromUserInput(userText);
      for (const skillName of skills) {
        incrementCountMap(convState.skills, skillName, 1);
        if (bucket) incrementCountMap(bucket.skills, skillName, 1);
        if (sliceEntry) incrementCountMap(sliceEntry.skills, skillName, 1);
      }
      continue;
    }

    if (typeUpper === 'PLANNER_RESPONSE' && Array.isArray(entry.tool_calls)) {
      for (const tc of entry.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const toolName = String(tc.name || '').trim();
        if (!toolName) continue;

        incrementCountMap(convState.tools, toolName, 1);
        if (bucket) incrementCountMap(bucket.tools, toolName, 1);
        if (sliceEntry) incrementCountMap(sliceEntry.tools, toolName, 1);

        const args = parseToolArgsObject(tc.args ?? tc.arguments ?? tc.input);
        const skillsFromCall = extractSkillsFromToolCall(toolName, args);
        for (const skillName of skillsFromCall) {
          incrementCountMap(convState.skills, skillName, 1);
          if (bucket) incrementCountMap(bucket.skills, skillName, 1);
          if (sliceEntry) incrementCountMap(sliceEntry.skills, skillName, 1);
        }

        const programs = extractProgramsFromToolCall(toolName, args);
        for (const prog of programs) {
          incrementCountMap(convState.commands, prog, 1);
          if (bucket) incrementCountMap(bucket.commands, prog, 1);
          if (sliceEntry) incrementCountMap(sliceEntry.commands, prog, 1);
        }
      }
    }
  }

  return { changed, records };
}

// 定位字段不能用占位文本回查宿主、访问文件或跳转会话。
function safeLocator(value) {
  return typeof value === 'string' && !detectCredentialLabel(value) ? value : '';
}

function syncSummaryIntoConv(convState, summary, childCount) {
  if (!summary) return false;
  let changed = false;
  const nextTitle = redactCredentialText(summary.title || summary.preview || convState.title);
  if (nextTitle !== convState.title) {
    convState.title = nextTitle;
    changed = true;
  }
  const firstWs = Array.isArray(summary.workspaces) && summary.workspaces.length > 0
    ? summary.workspaces[0]
    : null;
  if (firstWs) {
    const name = redactCredentialText(firstWs.name);
    const path = safeLocator(firstWs.path);
    if (firstWs.name && name !== convState.workspaceName) {
      convState.workspaceName = name;
      changed = true;
    }
    if (firstWs.path && path !== convState.workspacePath) {
      convState.workspacePath = path;
      changed = true;
    }
  }
  const firstUri = Array.isArray(summary.workspaceUris) && summary.workspaceUris.length > 0
    ? String(summary.workspaceUris[0] || '').trim()
    : '';
  const uri = firstWs?.path && !convState.workspacePath ? '' : safeLocator(firstUri);
  if (firstUri && uri !== convState.workspaceUri) {
    convState.workspaceUri = uri;
    changed = true;
  }
  const status = redactCredentialText(summary.status);
  if (status !== convState.status) {
    convState.status = status;
    changed = true;
  }
  if (Boolean(summary.isRunning) !== convState.isRunning) {
    convState.isRunning = Boolean(summary.isRunning);
    changed = true;
  }
  const isChild = Boolean(summary.parentConversationId || summary.agentName || summary.isWorkflowAgent);
  if (isChild !== convState.isChild) {
    convState.isChild = isChild;
    changed = true;
  }
  const agentName = redactCredentialText(summary.agentName);
  if (agentName !== convState.agentName) {
    convState.agentName = agentName;
    changed = true;
  }
  const parentId = safeLocator(summary.parentConversationId);
  if (parentId !== convState.parentConversationId) {
    convState.parentConversationId = parentId;
    changed = true;
  }
  const isWorkflowAgent = Boolean(summary.isWorkflowAgent);
  if (isWorkflowAgent !== Boolean(convState.isWorkflowAgent)) {
    convState.isWorkflowAgent = isWorkflowAgent;
    changed = true;
  }
  const workflowRole = redactCredentialText(summary.workflowRole);
  if (workflowRole !== (convState.workflowRole || '')) {
    convState.workflowRole = workflowRole;
    changed = true;
  }
  const workflowStepIndex = Number.isInteger(summary.workflowStepIndex) ? summary.workflowStepIndex : null;
  if (workflowStepIndex !== (Number.isInteger(convState.workflowStepIndex) ? convState.workflowStepIndex : null)) {
    convState.workflowStepIndex = workflowStepIndex;
    changed = true;
  }
  if (summary.isForked && !convState.isForked) {
    convState.isForked = true;
    changed = true;
  }
  const forkParentId = safeLocator(summary.forkParentConversationId);
  if (summary.forkParentConversationId && forkParentId !== convState.forkParentConversationId) {
    convState.forkParentConversationId = forkParentId;
    changed = true;
  }
  if (childCount !== convState.childCount) {
    convState.childCount = childCount;
    changed = true;
  }
  const nextSteps = convState.isForked
    ? (convState.dbStepsCount || 0)
    : Math.max(convState.dbStepsCount || 0, toNonNegInt(summary.stepCount));
  if (nextSteps !== convState.stepsCount) {
    convState.stepsCount = nextSteps;
    changed = true;
  }
  const summaryModifiedMs = toNonNegInt(summary.lastModifiedMs);
  if (summaryModifiedMs > convState.lastActiveMs) {
    convState.lastActiveMs = summaryModifiedMs;
    changed = true;
  }
  return changed;
}

function createEmptyConvState(convId) {
  return {
    conversationId: convId,
    title: '',
    workspaceName: '',
    workspacePath: '',
    workspaceUri: '',
    model: '',
    modelLabel: '',
    status: '',
    isRunning: false,
    isChild: false,
    agentName: '',
    parentConversationId: '',
    isWorkflowAgent: false,
    workflowRole: '',
    workflowStepIndex: null,
    isForked: false,
    forkParentConversationId: '',
    forkCutoffStepIdx: -1,
    forkMigrated: false,
    postForkGenCount: 0,
    childCount: 0,
    lastGenIdx: -1,
    lastStepIdx: -1,
    lastMtimeMs: 0,
    lastDbFingerprint: '',
    lastTranscriptSize: 0,
    lastTranscriptOffset: 0,
    stepsCount: 0,
    dbStepsCount: 0,
    turnsCount: 0,
    latestCtxTokens: 0,
    contextMaxTokens: 0,
    totalInputTokens: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    answerTokens: 0,
    estimatedCostUsd: 0,
    unexpectedDrops: 0,
    unexpectedWasteUsd: 0,
    unpricedCalls: 0,
    unpricedModels: [],
    lastUserMessage: '',
    archived: false,
    activeDurationMs: 0,
    lastActiveMs: 0,
    lastDropCause: null,
    modelsState: {},
    byModel: {},
    skills: {},
    tools: {},
    commands: {},
    dailySlices: {}
  };
}

/**
 * 增量扫描近期活跃会话的 conversations/<id>.db 与 transcript.jsonl 并持久化账本
 */
export function scanContextLedgerOnce({
  dataDir,
  appDataDir,
  now = Date.now(),
  maxScanFiles = DEFAULT_MAX_SCAN_FILES,
  maxStoredConversations = DEFAULT_MAX_STORED_CONVERSATIONS,
  activeWindowMs = DEFAULT_ACTIVE_WINDOW_MS,
  minDropCtxTokens = DEFAULT_MIN_DROP_CTX_TOKENS,
  unexpectedDropMaxIdleMinutes = DEFAULT_IDLE_DROP_MINUTES
} = {}) {
  const ledgerPath = getContextLedgerPath(dataDir);
  const rootDir = getAntigravityRoot(appDataDir);
  const convDir = join(rootDir, 'conversations');

  if (!existsSync(convDir)) {
    const existing = readLedgerState(ledgerPath, now).state;
    return {
      ok: true,
      scannedFiles: 0,
      newRecords: 0,
      changed: false,
      updatedAt: existing.updatedAt || 0
    };
  }

  const realNow = Date.now();
  let scannedFiles = 0;
  let newRecords = 0;
  let stateChanged = false;
  let finalUpdatedAt = 0;

  try {
    const rawFiles = readdirSync(convDir).filter(name => name.endsWith('.db') && !detectCredentialLabel(name.slice(0, -3)));
    const safeWindow = Number.isFinite(Number(activeWindowMs)) && Number(activeWindowMs) > 0
      ? Number(activeWindowMs)
      : DEFAULT_ACTIVE_WINDOW_MS;
    const activeCutoff = now - safeWindow;
    const candidates = [];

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
    const limit = clampInt(maxScanFiles, DEFAULT_MAX_SCAN_FILES, 1, 1000);

    const prefixChanges = readPrefixFingerprintChanges(dataDir);
    const cutoffDateKey = resolveCutoffDateKey(now);
    const minWatermarkMtimeMs = Math.max(0, now - DEFAULT_ACTIVE_WINDOW_MS);

    withFileLockSync(`${ledgerPath}.lock`, () => {
      const { state, exists, watermarksPruned } = readLedgerState(ledgerPath, now, {
        throwOnIoError: true,
        maxStoredConversations
      });
      const bucketMap = state.dailyBuckets;

      const summaryById = new Map();
      const existingConvIds = Object.keys(state.conversations);
      if (existingConvIds.length > 0) {
        for (const s of readConversationSummaries({ appDataDir, conversationIds: existingConvIds })) {
          summaryById.set(s.conversationId, s);
        }
      }

      const dirtyItems = [];
      for (const item of candidates) {
        if (dirtyItems.length >= limit) break;
        const existingConv = state.conversations[item.convId];
        const prevWatermark = !existingConv ? state.watermarks[item.convId] : null;
        const prevMtimeMs = existingConv ? existingConv.lastMtimeMs : (prevWatermark ? prevWatermark.m : 0);
        const prevFp = existingConv ? existingConv.lastDbFingerprint : (prevWatermark ? prevWatermark.f : '');
        const hasHistory = Boolean(existingConv || prevWatermark);
        const isJustWritten = Math.abs(realNow - item.mtimeMs) <= RECENT_WRITE_GRACE_MS;
        const existingSummary = existingConv ? (summaryById.get(item.convId) || null) : null;
        const needsForkBackwash = Boolean(
          existingConv &&
          !existingConv.forkMigrated &&
          existingConv.forkCutoffStepIdx < 0 &&
          (existingConv.isForked || existingSummary?.isForked)
        );
        const dbDirty =
          needsForkBackwash ||
          !hasHistory ||
          item.mtimeMs > prevMtimeMs ||
          (prevFp ? item.fingerprint !== prevFp : item.walSize > 0) ||
          isJustWritten;

        const transcriptPath = join(rootDir, 'brain', item.convId, '.system_generated', 'logs', 'transcript.jsonl');
        let transcriptSize = 0;
        try {
          if (existsSync(transcriptPath)) {
            transcriptSize = toNonNegInt(statSync(transcriptPath).size);
          }
        } catch {
          transcriptSize = 0;
        }
        const prevOffset = existingConv ? existingConv.lastTranscriptOffset : (prevWatermark ? prevWatermark.t : 0);
        const transcriptDirty = needsForkBackwash || transcriptSize !== prevOffset;

        if (!dbDirty && !transcriptDirty) {
          continue;
        }

        dirtyItems.push({ item, existingConv, prevWatermark, dbDirty, transcriptDirty, needsForkBackwash });
      }

      const missingSummaryIds = dirtyItems
        .map((d) => d.item.convId)
        .filter((id) => !summaryById.has(id));
      if (missingSummaryIds.length > 0) {
        for (const s of readConversationSummaries({ appDataDir, conversationIds: missingSummaryIds })) {
          summaryById.set(s.conversationId, s);
        }
      }

      const neededIds = [
        ...new Set([
          ...dirtyItems.map((d) => d.item.convId),
          ...existingConvIds
        ])
      ];
      let childCountByParent = new Map();
      if (neededIds.length > 0) {
        childCountByParent = readConversationChildCounts(neededIds, { appDataDir });
      }

      for (const { item, existingConv, prevWatermark, dbDirty, needsForkBackwash } of dirtyItems) {
        scannedFiles += 1;
        let convState = existingConv;
        if (!convState) {
          convState = createEmptyConvState(item.convId);
          if (prevWatermark) {
            convState.lastMtimeMs = prevWatermark.m;
            convState.lastGenIdx = prevWatermark.g;
            convState.lastStepIdx = prevWatermark.s;
            convState.lastTranscriptOffset = prevWatermark.t;
            convState.lastDbFingerprint = prevWatermark.f || '';
            delete state.watermarks[item.convId];
          }
        }
        state.conversations[item.convId] = convState;

        withConversationReadOnlyDb(item.convId, appDataDir, (convDb) => {
        // 单库短暂被锁或损坏打开失败时保持单会话 Fail-Open，不推进其 DB 水位以便下一轮自动重试，绝不中断同批其余会话
        const effectiveDbReadable = Boolean(convDb);
        const forkInfo = effectiveDbReadable
          ? readConversationForkInfo(item.convId, { appDataDir, db: convDb })
          : { isForked: false, forkParentConversationId: '', inheritedCutoffStepIdx: -1, forkNoticeStepIndex: null, forkCreatedMs: null, references: [] };
        const hasLegacyUnstrippedData = Boolean(
          existingConv && (
            existingConv.lastGenIdx >= 0 ||
            existingConv.lastStepIdx >= 0 ||
            existingConv.lastTranscriptOffset > 0 ||
            existingConv.dbStepsCount > 0 ||
            Object.keys(existingConv.dailySlices || {}).length > 0
          )
        );
        const shouldResetLegacyFork = Boolean(
          existingConv &&
          !existingConv.forkMigrated &&
          existingConv.forkCutoffStepIdx < 0 &&
          forkInfo.isForked &&
          forkInfo.inheritedCutoffStepIdx >= 0 &&
          hasLegacyUnstrippedData
        );
        let effectiveDbDirty = dbDirty && effectiveDbReadable;
        if (shouldResetLegacyFork) {
          subtractConvSlicesFromBuckets(bucketMap, item.convId, existingConv);
          convState = createEmptyConvState(item.convId);
          state.conversations[item.convId] = convState;
          effectiveDbDirty = true;
          stateChanged = true;
        }
        if (forkInfo.isForked) {
          if (!convState.isForked) {
            convState.isForked = true;
            stateChanged = true;
          }
          const forkParentId = safeLocator(forkInfo.forkParentConversationId);
          if (forkInfo.forkParentConversationId && forkParentId !== convState.forkParentConversationId) {
            convState.forkParentConversationId = forkParentId;
            stateChanged = true;
          }
          if (forkInfo.inheritedCutoffStepIdx >= 0 && forkInfo.inheritedCutoffStepIdx !== convState.forkCutoffStepIdx) {
            convState.forkCutoffStepIdx = forkInfo.inheritedCutoffStepIdx;
            stateChanged = true;
          }
          if (!convState.forkMigrated) {
            convState.forkMigrated = true;
            stateChanged = true;
          }
        } else if (effectiveDbReadable && needsForkBackwash && !convState.forkMigrated) {
          convState.forkMigrated = true;
          stateChanged = true;
        }

        const summary = summaryById.get(item.convId) || null;
        if (syncSummaryIntoConv(convState, summary, childCountByParent.get(item.convId) || 0)) {
          stateChanged = true;
        }

        const stepTimestampMap = new Map();
        const stepDurationMap = new Map();

        if (effectiveDbDirty) {
          const newSteps = readConversationSteps(item.convId, {
            appDataDir,
            afterIdx: convState.lastStepIdx,
            minimal: true,
            db: convDb
          });
          for (const st of newSteps) {
            const isInheritedStep = forkInfo.isForked && isInheritedStepIndex(st.idx, forkInfo);
            if (Number.isInteger(st.idx) && st.idx > convState.lastStepIdx) {
              convState.lastStepIdx = st.idx;
              if (!isInheritedStep) {
                convState.dbStepsCount += 1;
              }
              stateChanged = true;
            }
            const stepTs = toNonNegInt(st.timestampMs) || item.mtimeMs || now;
            if (Number.isInteger(st.idx)) {
              stepTimestampMap.set(st.idx, stepTs);
              if (!isInheritedStep && typeof st.timings?.durationMs === 'number' && Number.isFinite(st.timings.durationMs)) {
                stepDurationMap.set(st.idx, st.timings.durationMs);
              }
            }
            if (isInheritedStep) {
              continue;
            }
            if (stepTs > convState.lastActiveMs) {
              convState.lastActiveMs = stepTs;
            }

            const stepDateKey = formatLocalDateKey(stepTs);
            const keepStepDay = Boolean(stepDateKey && (!cutoffDateKey || stepDateKey >= cutoffDateKey));
            if (keepStepDay) {
              const bucket = getOrCreateBucket(bucketMap, stepDateKey);
              const slice = getOrCreateSlice(convState, stepDateKey);
              recordBucketSession(bucket, item.convId);
              recordSliceTimestamp(slice, stepTs);
              bucket.stepsCount += 1;
              slice.stepsCount += 1;

              if (typeof st.timings?.durationMs === 'number' && Number.isFinite(st.timings.durationMs) && st.timings.durationMs > 0) {
                convState.activeDurationMs = toNonNegFloat(convState.activeDurationMs + st.timings.durationMs, 3);
                bucket.activeDurationMs = toNonNegFloat(bucket.activeDurationMs + st.timings.durationMs, 3);
                slice.activeDurationMs = toNonNegFloat(slice.activeDurationMs + st.timings.durationMs, 3);
              }
            }
          }

          convState.stepsCount = convState.isForked
            ? convState.dbStepsCount
            : Math.max(convState.dbStepsCount, toNonNegInt(summary?.stepCount));
          const nextMtimeMs = Math.max(convState.lastMtimeMs, item.mtimeMs);
          if (nextMtimeMs !== convState.lastMtimeMs) {
            convState.lastMtimeMs = nextMtimeMs;
            stateChanged = true;
          }
          if (item.fingerprint !== convState.lastDbFingerprint) {
            convState.lastDbFingerprint = item.fingerprint;
            stateChanged = true;
          }
        }

        // 先增量解析 transcript，为后续 gen 类别估算与最新信号提供行为特征（待分叉回洗且 DB 暂不可读时跳过，避免误读父段）
        if (!(needsForkBackwash && !effectiveDbReadable)) {
          const transcriptRes = scanTranscriptIncremental(item.convId, convState, {
            appDataDir,
            bucketMap,
            stepTimestampMap,
            fallbackTs: convState.lastActiveMs || item.mtimeMs || now,
            cutoffDateKey,
            forkInfo
          });
          if (transcriptRes.changed) {
            stateChanged = true;
          }
          newRecords += transcriptRes.records;
        }

        if (effectiveDbDirty) {
          const newGens = readConversationGenerations(item.convId, {
            appDataDir,
            afterIdx: convState.lastGenIdx,
            db: convDb
          });

          for (const gen of newGens) {
            if (!Number.isInteger(gen.idx)) continue;
            if (gen.idx > convState.lastGenIdx) {
              convState.lastGenIdx = gen.idx;
              stateChanged = true;
            }

            const totalIn = toNonNegInt(gen.providerInputTokens);
            const uncachedIn = toNonNegInt(gen.inputTokens);
            const cacheRead = toNonNegInt(gen.cacheReadTokens);
            const outputTok = toNonNegInt(gen.outputTokens);
            const thinkingTok = toNonNegInt(gen.thinkingTokens);
            const answerTok = toNonNegInt(gen.answerTokens);
            const hasAnyTokens = totalIn > 0 || outputTok > 0 || thinkingTok > 0 || answerTok > 0;
            if (!hasAnyTokens) continue;

            newRecords += 1;
            stateChanged = true;

            const stepIndices = Array.isArray(gen.stepIndices) ? gen.stepIndices : [];
            let stepIdx = null;
            let rowTs = null;
            let hasStepDur = false;

            if (stepIndices.length > 0) {
              stepIdx = Math.max(...stepIndices);
              for (const si of stepIndices) {
                if (stepDurationMap.has(si)) hasStepDur = true;
              }
              if (stepTimestampMap.has(stepIdx)) {
                rowTs = stepTimestampMap.get(stepIdx);
              } else {
                // 若 step 在 earlier 扫描已被记过，按精确索引点查该 step 时间戳（复用同一只读连接）
                const singleStep = readConversationSteps(item.convId, {
                  appDataDir,
                  afterIdx: stepIdx - 1,
                  throughIdx: stepIdx,
                  minimal: true,
                  db: convDb
                }).find((s) => s.idx === stepIdx);
                if (singleStep?.timestampMs) {
                  rowTs = singleStep.timestampMs;
                  stepTimestampMap.set(stepIdx, singleStep.timestampMs);
                }
              }
            }
            rowTs = toNonNegInt(rowTs) || convState.lastActiveMs || item.mtimeMs || now;

            const modelKey = insightModelKey(gen);
            const modelDisplay = formatModelLabel(safeInsightKey(gen.modelName) || modelKey) || modelKey;

            // 分叉前原样复制自父会话的历史调用：仅刷新上下文水位/模型显示，绝不重复记账或计入日桶
            if (forkInfo.isForked && isInheritedGeneration(gen, forkInfo, { rowTs })) {
              convState.model = modelKey;
              convState.modelLabel = modelDisplay;
              convState.latestCtxTokens = totalIn || toNonNegInt(gen.contextUsedTokens);
              if (toNonNegInt(gen.contextMaxTokens) > 0) {
                convState.contextMaxTokens = toNonNegInt(gen.contextMaxTokens);
              }
              continue;
            }

            const dateKey = formatLocalDateKey(rowTs);
            const cost = estimateUsageCostUsd({
              inputTokens: uncachedIn,
              cacheReadTokens: cacheRead,
              outputTokens: outputTok,
              model: gen.modelName || modelKey,
              date: dateKey,
              strictUnpriced: true
            });
            const isUnpriced = Boolean(cost?.unpriced);

            // 异常掉缓存检测
            const isPostForkFirstCall = Boolean(forkInfo.isForked && (convState.postForkGenCount || 0) === 0);
            const isConversationFirstCall = !forkInfo.isForked && gen.idx === 0 && Object.keys(convState.modelsState).length === 0;
            const prevModelState = convState.modelsState[modelKey] || null;
            let isUnexpectedDrop = false;
            let dropWasteUsd = 0;

            if (!isConversationFirstCall && totalIn >= minDropCtxTokens) {
              const isFullDrop = cacheRead === 0;
              const isSharpDrop = Boolean(
                prevModelState &&
                prevModelState.lastCtxTokens >= minDropCtxTokens &&
                cacheRead < prevModelState.lastCtxTokens * 0.7 &&
                cacheRead / totalIn < 0.25
              );

              if (isFullDrop || isSharpDrop) {
                const uncachedForDrop = Math.max(0, totalIn - cacheRead);
                const dropCost = estimateColdStartCostUsd(uncachedForDrop, gen.modelName || modelKey, {
                  date: dateKey
                });

                if (isPostForkFirstCall) {
                  convState.lastDropCause = 'fork_cold_start';
                } else if (!prevModelState) {
                  convState.lastDropCause = 'first_switch';
                } else {
                  const idleMinutes = prevModelState.lastRequestMs
                    ? Math.max(0, (rowTs - prevModelState.lastRequestMs) / 60000)
                    : Infinity;
                  const signals = inspectTranscriptTailForSignals(item.convId, {
                    appDataDir,
                    prevStepIdx: prevModelState.lastStepIdx,
                    curStepIdx: stepIdx
                  });
                  const matchedChanges = filterPrefixChangesForWindow(
                    prefixChanges,
                    prevModelState.lastRequestMs,
                    rowTs,
                    convState.workspaceUri || convState.workspacePath
                  );
                  const attribution = classifyCacheDrop({
                    prevGen: prevModelState,
                    currGen: gen,
                    prevTsMs: prevModelState.lastRequestMs,
                    currTsMs: rowTs,
                    idleMinutes,
                    transcriptSignals: signals,
                    prefixChanges: matchedChanges,
                    minDropCtxTokens,
                    unexpectedDropMaxIdleMinutes
                  });
                  const cause = attribution.cause;

                  convState.lastDropCause = cause;
                  if (!isExpectedCacheDropCause(cause)) {
                    isUnexpectedDrop = true;
                    dropWasteUsd = dropCost.extraWasteUsd;
                  }
                }
              }
            }

            // 回落活跃时长：仅当关联 step 无有效 timings.durationMs 时使用 ttftMs + streamingMs
            let fallbackDurMs = 0;
            if (!hasStepDur) {
              const ttft = typeof gen.ttftMs === 'number' && Number.isFinite(gen.ttftMs) ? Math.max(0, gen.ttftMs) : 0;
              const stream = typeof gen.streamingMs === 'number' && Number.isFinite(gen.streamingMs) ? Math.max(0, gen.streamingMs) : 0;
              fallbackDurMs = ttft + stream;
            }

            // 更新会话累积统计与最新水位
            convState.model = modelKey;
            convState.modelLabel = modelDisplay;
            convState.latestCtxTokens = totalIn || toNonNegInt(gen.contextUsedTokens);
            if (toNonNegInt(gen.contextMaxTokens) > 0) {
              convState.contextMaxTokens = toNonNegInt(gen.contextMaxTokens);
            }
            convState.totalInputTokens += totalIn;
            convState.uncachedInputTokens += uncachedIn;
            convState.cacheReadTokens += cacheRead;
            convState.outputTokens += outputTok;
            convState.thinkingTokens += thinkingTok;
            convState.answerTokens += answerTok;
            convState.estimatedCostUsd = toNonNegFloat(convState.estimatedCostUsd + cost.totalUsd, 6);
            if (isUnpriced) {
              convState.unpricedCalls += 1;
              mergeStringArrayUnique(convState.unpricedModels, [modelKey]);
            }
            if (isUnexpectedDrop) {
              convState.unexpectedDrops += 1;
              convState.unexpectedWasteUsd = toNonNegFloat(convState.unexpectedWasteUsd + dropWasteUsd, 4);
            }
            if (fallbackDurMs > 0) {
              convState.activeDurationMs = toNonNegFloat(convState.activeDurationMs + fallbackDurMs, 3);
            }
            convState.lastActiveMs = Math.max(convState.lastActiveMs, rowTs);

            const modelEntryDelta = {
              [modelKey]: {
                label: modelDisplay,
                calls: 1,
                inputTokens: uncachedIn,
                cacheReadTokens: cacheRead,
                outputTokens: outputTok,
                estimatedCostUsd: cost.totalUsd
              }
            };
            mergeByModelMap(convState.byModel, modelEntryDelta);

            convState.modelsState[modelKey] = {
              lastRequestMs: rowTs,
              lastCtxTokens: totalIn,
              lastStepIdx: stepIdx
            };
            if (forkInfo.isForked) {
              convState.postForkGenCount = (convState.postForkGenCount || 0) + 1;
            }

            // 归因到日期桶与会话日切片
            if (dateKey && (!cutoffDateKey || dateKey >= cutoffDateKey)) {
              const bucket = getOrCreateBucket(bucketMap, dateKey);
              const slice = getOrCreateSlice(convState, dateKey);
              recordBucketSession(bucket, item.convId);
              recordSliceTimestamp(slice, rowTs);

              const catDelta = estimateGenCategoryBreakdown(gen, {
                skillCount: Object.keys(convState.skills).length
              });

              for (const target of [bucket, slice]) {
                target.calls += 1;
                target.inputTokens += uncachedIn;
                target.cacheReadTokens += cacheRead;
                target.outputTokens += outputTok;
                target.thinkingTokens += thinkingTok;
                target.answerTokens += answerTok;
                target.estimatedCostUsd = toNonNegFloat(target.estimatedCostUsd + cost.totalUsd, 6);
                if (isUnpriced) {
                  target.unpricedCalls += 1;
                  mergeStringArrayUnique(target.unpricedModels, [modelKey]);
                }
                if (isUnexpectedDrop) {
                  target.unexpectedDrops += 1;
                  target.unexpectedWasteUsd = toNonNegFloat(target.unexpectedWasteUsd + dropWasteUsd, 4);
                }
                if (fallbackDurMs > 0) {
                  target.activeDurationMs = toNonNegFloat(target.activeDurationMs + fallbackDurMs, 3);
                }
                mergeByModelMap(target.byModel, modelEntryDelta);
                for (const catKey of BILLED_CATEGORY_KEYS) {
                  target.byCategory[catKey] = (target.byCategory[catKey] || 0) + (catDelta[catKey] || 0);
                }
              }
            }
          }
        }
        });
      }

      // 为已存档会话同步摘要变动（即使 DB mtime 未变动）与归档标记
      for (const [convId, convState] of Object.entries(state.conversations)) {
        const summary = summaryById.get(convId);
        if (summary && syncSummaryIntoConv(convState, summary, childCountByParent.get(convId) || 0)) {
          stateChanged = true;
        }
        const nextArchived = computeArchivedFlag(convState, now);
        if (nextArchived !== convState.archived) {
          convState.archived = nextArchived;
          stateChanged = true;
        }
      }

      if (watermarksPruned) {
        stateChanged = true;
      }

      const nextUpdatedAt = stateChanged || !exists ? now : (state.updatedAt || now);
      finalUpdatedAt = nextUpdatedAt;

      if (stateChanged || !exists) {
        const prunedConvs = pruneConversationsWithWatermarks(
          state.conversations,
          state.watermarks,
          cutoffDateKey,
          maxStoredConversations,
          minWatermarkMtimeMs
        );
        const nextState = {
          version: CONTEXT_LEDGER_VERSION,
          updatedAt: nextUpdatedAt,
          dailyBuckets: pruneDailyBuckets(state.dailyBuckets, cutoffDateKey),
          conversations: prunedConvs.conversations,
          watermarks: prunedConvs.watermarks
        };
        atomicWriteFileSync(ledgerPath, JSON.stringify(nextState));
      }
    });

    return {
      ok: true,
      scannedFiles,
      newRecords,
      changed: stateChanged,
      updatedAt: finalUpdatedAt
    };
  } catch {
    const fallbackState = readLedgerState(ledgerPath, now).state;
    return {
      ok: false,
      scannedFiles,
      newRecords,
      changed: false,
      updatedAt: fallbackState.updatedAt || 0
    };
  }
}

function buildHeatmapDays(dailySourceMap, todayKey) {
  const keys = buildDateRangeKeys(todayKey, HEATMAP_DAYS_COUNT);
  const rawCells = keys.map((date) => {
    const entry = dailySourceMap[date];
    const calls = entry ? toNonNegInt(entry.calls) : 0;
    const totalTokens = entry
      ? toNonNegInt(entry.inputTokens) + toNonNegInt(entry.cacheReadTokens) + toNonNegInt(entry.outputTokens)
      : 0;
    const estimatedCostUsd = entry ? toNonNegFloat(entry.estimatedCostUsd, 6) : 0;
    const sessionsCount = entry ? toNonNegInt(entry.sessionsCount) : 0;
    return { date, calls, totalTokens, estimatedCostUsd, sessionsCount };
  });

  const nonZeroVals = rawCells
    .map((c) => (c.totalTokens > 0 ? c.totalTokens : c.calls))
    .filter((v) => v > 0)
    .sort((a, b) => a - b);

  if (nonZeroVals.length === 0) {
    return rawCells.map((c) => ({ ...c, level: 0 }));
  }

  const quantile = (sorted, p) => {
    if (sorted.length === 1) return sorted[0];
    const idx = (sorted.length - 1) * p;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
  };

  const minVal = nonZeroVals[0];
  const maxVal = nonZeroVals[nonZeroVals.length - 1];
  const q25 = quantile(nonZeroVals, 0.25);
  const q50 = quantile(nonZeroVals, 0.5);
  const q75 = quantile(nonZeroVals, 0.75);

  return rawCells.map((c) => {
    const val = c.totalTokens > 0 ? c.totalTokens : c.calls;
    let level = 0;
    if (val > 0) {
      if (minVal === maxVal) {
        level = 4;
      } else if (val <= q25) {
        level = 1;
      } else if (val <= q50) {
        level = 2;
      } else if (val <= q75) {
        level = 3;
      } else {
        level = 4;
      }
    }
    return { ...c, level };
  });
}

function toRankedUsageList(countMap, sessionCountMap) {
  const entries = Object.entries(countMap).filter(([, count]) => count > 0);
  const total = entries.reduce((acc, [, c]) => acc + c, 0);
  entries.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return entries.slice(0, TOP_RANK_LIMIT).map(([name, count]) => {
    const sessCount = sessionCountMap ? (sessionCountMap.get(name)?.size || 0) : 0;
    const item = {
      name,
      count,
      sharePct: total > 0 ? Number(((count / total) * 100).toFixed(1)) : 0
    };
    if (sessCount > 0) {
      item.extra = `${sessCount} 个会话`;
    }
    return item;
  });
}

function buildCompositionSlices(categoryTotals) {
  let sumTokens = 0;
  for (const meta of BILLED_CATEGORIES) {
    sumTokens += toNonNegInt(categoryTotals[meta.key]);
  }
  return BILLED_CATEGORIES.map((meta) => {
    const tokens = toNonNegInt(categoryTotals[meta.key]);
    return {
      key: meta.key,
      label: meta.label,
      tone: meta.tone,
      tokens,
      sharePct: sumTokens > 0 ? Number(((tokens / sumTokens) * 100).toFixed(1)) : 0
    };
  });
}

function normalizeWorkspaceFilter(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/[\\/:]/.test(trimmed)) {
    return parseWorkspaceUri(trimmed).path || trimmed;
  }
  return trimmed;
}

function sessionMatchesWorkspace(conv, selectedWorkspace) {
  if (!selectedWorkspace) return true;
  const target = selectedWorkspace.toLowerCase();
  if (conv.workspacePath && conv.workspacePath.toLowerCase() === target) return true;
  if (!/[\\/]/.test(selectedWorkspace) && conv.workspaceName && conv.workspaceName.toLowerCase() === target) {
    return true;
  }
  return false;
}

function sessionMatchesQuery(conv, queryLower, targetDateKeys, overrideSlicesByDate = null) {
  if (!queryLower) return true;
  if (conv.title.toLowerCase().includes(queryLower)) return true;
  if (conv.conversationId.toLowerCase().includes(queryLower)) return true;
  if (conv.workspaceName.toLowerCase().includes(queryLower)) return true;
  if (conv.workspacePath.toLowerCase().includes(queryLower)) return true;
  if (conv.model.toLowerCase().includes(queryLower)) return true;
  if (conv.modelLabel.toLowerCase().includes(queryLower)) return true;
  if (conv.agentName.toLowerCase().includes(queryLower)) return true;
  if (conv.workflowRole && conv.workflowRole.toLowerCase().includes(queryLower)) return true;
  if (conv.lastUserMessage && conv.lastUserMessage.toLowerCase().includes(queryLower)) return true;

  if (!overrideSlicesByDate) {
    for (const map of [conv.skills, conv.tools, conv.commands]) {
      for (const k of Object.keys(map || {})) {
        if (k.toLowerCase().includes(queryLower)) return true;
      }
    }
  }
  if (targetDateKeys) {
    for (const dk of targetDateKeys) {
      const slice = overrideSlicesByDate && overrideSlicesByDate.has(dk)
        ? (overrideSlicesByDate.get(dk)?.slice || null)
        : conv.dailySlices?.[dk];
      if (!slice) continue;
      for (const map of [slice.skills, slice.tools, slice.commands, slice.byModel]) {
        for (const k of Object.keys(map || {})) {
          if (k.toLowerCase().includes(queryLower)) return true;
        }
      }
    }
  }
  return false;
}

function resolveCategoryKeyFromValue(rawVal) {
  const target = String(rawVal || '').trim().toLowerCase();
  if (!target) return '';
  for (const meta of BILLED_CATEGORIES) {
    if (meta.key.toLowerCase() === target || meta.label.toLowerCase() === target) {
      return meta.key;
    }
  }
  return '';
}

function hasExactMapKey(mapObj, targetValue) {
  if (!mapObj || typeof mapObj !== 'object') return false;
  if (Object.prototype.hasOwnProperty.call(mapObj, targetValue) && mapObj[targetValue] > 0) {
    return true;
  }
  const lower = targetValue.toLowerCase();
  for (const [k, cnt] of Object.entries(mapObj)) {
    if (cnt > 0 && k.toLowerCase() === lower) return true;
  }
  return false;
}

function matchModelExact(byModel, conv, targetValue) {
  const lower = targetValue.toLowerCase();
  const norm = normalizeModelId(targetValue);
  const entries = Object.entries(byModel || {});
  if (entries.length > 0) {
    for (const [mKey, mVal] of entries) {
      if (!mVal || (mVal.calls || 0) <= 0) continue;
      if (mKey === targetValue || mKey.toLowerCase() === lower) return true;
      if (norm && mKey === norm) return true;
      if (mVal.label && mVal.label.toLowerCase() === lower) return true;
    }
    return false;
  }
  if (conv.model) {
    if (conv.model === targetValue || conv.model.toLowerCase() === lower) return true;
    if (norm && conv.model === norm) return true;
  }
  if (conv.modelLabel && conv.modelLabel.toLowerCase() === lower) return true;
  return false;
}

function sessionMatchesPick(conv, slice, pick) {
  if (!pick) return true;
  const { field, value } = pick;
  const source = slice || conv;
  if (field === 'skill') return hasExactMapKey(source.skills, value);
  if (field === 'tool') return hasExactMapKey(source.tools, value);
  if (field === 'command') return hasExactMapKey(source.commands, value);
  if (field === 'model') return matchModelExact(slice ? slice.byModel : conv.byModel, conv, value);
  if (field === 'category') {
    const catKey = resolveCategoryKeyFromValue(value);
    if (!catKey) return false;
    if (slice) {
      return toNonNegInt(slice.byCategory?.[catKey]) > 0;
    }
    for (const sl of Object.values(conv.dailySlices || {})) {
      if (toNonNegInt(sl?.byCategory?.[catKey]) > 0) return true;
    }
    return false;
  }
  return true;
}

function computeBackfillProgress(state, appDataDir, now, { ledgerStamp = '', forceRefresh = false } = {}) {
  const convDir = join(getAntigravityRoot(appDataDir), 'conversations');
  const convDirStamp = stamp(convDir);
  if (!convDirStamp) {
    return { totalFiles: 0, scannedFiles: 0, ready: true, percent: 100 };
  }
  const todayKey = formatLocalDateKey(now) || '';
  const cacheKey = `${convDir}|${convDirStamp}|${ledgerStamp}|${todayKey}`;
  if (!forceRefresh) {
    const hit = getLru(backfillReadCache, cacheKey);
    if (hit && now >= hit.now) {
      return { ...hit.value };
    }
  }
  try {
    const rawFiles = readdirSync(convDir).filter(name => name.endsWith('.db') && !detectCredentialLabel(name.slice(0, -3)));
    const activeCutoff = now - DEFAULT_ACTIVE_WINDOW_MS;
    let totalFiles = 0;
    let scannedFiles = 0;
    for (const fileName of rawFiles) {
      const fullPath = join(convDir, fileName);
      let dbSt = null;
      try {
        dbSt = statSync(fullPath);
      } catch {
        continue;
      }
      let mtimeMs = Math.floor(dbSt.mtimeMs || 0);
      if (mtimeMs < activeCutoff) {
        // 仅主库 mtime 落在活跃窗口之外时补查伴生 WAL，避免对活跃库多做一倍 statSync
        try {
          const walSt = statSync(`${fullPath}-wal`);
          if (walSt && walSt.size > 0) {
            mtimeMs = Math.max(mtimeMs, Math.floor(walSt.mtimeMs || 0));
          }
        } catch {
          // 无伴生 WAL 文件属正常情况
        }
        if (mtimeMs < activeCutoff) continue;
      }
      totalFiles += 1;
      const convId = fileName.slice(0, -3);
      if (
        Object.prototype.hasOwnProperty.call(state.conversations, convId) ||
        Object.prototype.hasOwnProperty.call(state.watermarks, convId)
      ) {
        scannedFiles += 1;
      }
    }
    const ready = totalFiles === 0 || scannedFiles >= totalFiles;
    const percent = totalFiles === 0 ? 100 : Math.min(100, Math.round((scannedFiles / totalFiles) * 100));
    const value = { totalFiles, scannedFiles, ready, percent };
    setLru(backfillReadCache, cacheKey, { now, value }, 8);
    return { ...value };
  } catch {
    return { totalFiles: 0, scannedFiles: 0, ready: true, percent: 100 };
  }
}

function localDayBoundsMs(dateKey) {
  const d = parseLocalDateKey(dateKey);
  if (!d) return null;
  const y = d.getFullYear();
  const m = d.getMonth();
  const day = d.getDate();
  return {
    dayStartMs: new Date(y, m, day, 0, 0, 0, 0).getTime(),
    dayEndMs: new Date(y, m, day + 1, 0, 0, 0, 0).getTime()
  };
}

/**
 * 解析当前或上一周限额周期的精确起止毫秒区间（仅聚焦周限额，优先当前活跃账号的 Gemini 池）
 */
export function resolveWeeklyQuotaCycleWindow(mode = 'cycle', { dataDir, appDataDir, now = Date.now() } = {}) {
  const safeMode = mode === 'prev_cycle' ? 'prev_cycle' : 'cycle';
  const unavailable = {
    mode: safeMode,
    available: false,
    fallbackRange: '7d',
    inferred: false,
    poolKey: 'gemini',
    window: 'weekly',
    startMs: 0,
    endMs: 0,
    resetTimeMs: 0,
    remainingPct: null,
    usedPct: null,
    active: false,
    hasPreviousCycle: false
  };

  let hist;
  try {
    hist = readQuotaHistory({
      dataDir,
      appDataDir,
      window: 'weekly',
      rangeDays: 90,
      includeCheckpoints: false,
      limit: 100,
      now
    });
  } catch {
    return unavailable;
  }

  const allWeekly = Array.isArray(hist?.cycles)
    ? hist.cycles.filter((c) => c && c.window === 'weekly')
    : [];
  if (allWeekly.length === 0) return unavailable;

  const geminiWeekly = allWeekly.filter((c) => (c.poolKey || 'gemini') === 'gemini');
  const poolScoped = geminiWeekly.length > 0 ? geminiWeekly : allWeekly;

  const sortByRecentDesc = (a, b) => {
    const aRef = Math.max(Number(a.resetTimeMs || 0), Number(a.lastAt || 0), Number(a.cycleStartMs || 0));
    const bRef = Math.max(Number(b.resetTimeMs || 0), Number(b.lastAt || 0), Number(b.cycleStartMs || 0));
    return bRef - aRef;
  };

  const activeCandidates = poolScoped.filter((c) => c.active === true).sort((a, b) => Number(b.lastAt || 0) - Number(a.lastAt || 0));
  const preferredAccount = String(activeCandidates[0]?.accountEmail || '').trim().toLowerCase();
  const acctScoped = preferredAccount
    ? poolScoped.filter((c) => String(c.accountEmail || '').trim().toLowerCase() === preferredAccount)
    : poolScoped;
  const scoped = acctScoped.length > 0 ? acctScoped : poolScoped;

  let current = scoped.filter((c) => c.active === true).sort((a, b) => Number(b.lastAt || 0) - Number(a.lastAt || 0))[0] || null;
  if (!current) {
    current = scoped
      .filter((c) => !c.isIdle && Number(c.resetTimeMs || 0) > now)
      .sort(sortByRecentDesc)[0] || null;
  }
  if (!current) {
    current = scoped.filter((c) => !c.isIdle).sort(sortByRecentDesc)[0] || scoped.slice().sort(sortByRecentDesc)[0] || null;
  }
  if (!current) return unavailable;

  const rawCurReset = toNonNegInt(current.resetTimeMs);
  let curStartMs = toNonNegInt(current.cycleStartMs);
  if (curStartMs <= 0 && rawCurReset > SEVEN_DAYS_MS) {
    curStartMs = rawCurReset - SEVEN_DAYS_MS;
  }
  if (curStartMs <= 0) {
    const fallbackAnchor = toNonNegInt(current.lastAt) || now;
    curStartMs = Math.max(0, fallbackAnchor - SEVEN_DAYS_MS);
  }
  const curResetMs = rawCurReset > curStartMs ? rawCurReset : curStartMs + SEVEN_DAYS_MS;

  // 若最近已知周限额周期已过重置点但尚未完成新一轮采样，自动按 7 天滚存推算当前/上一周期，避免藏匿重置后新会话
  if (curResetMs <= now) {
    const elapsedCycles = Math.floor((now - curResetMs) / SEVEN_DAYS_MS);
    const rolledStartMs = curResetMs + elapsedCycles * SEVEN_DAYS_MS;
    const rolledResetMs = rolledStartMs + SEVEN_DAYS_MS;
    if (safeMode === 'cycle') {
      return {
        mode: 'cycle',
        available: true,
        fallbackRange: null,
        inferred: true,
        poolKey: current.poolKey || 'gemini',
        window: 'weekly',
        startMs: rolledStartMs,
        endMs: Math.min(now, rolledResetMs),
        resetTimeMs: rolledResetMs,
        remainingPct: null,
        usedPct: null,
        active: true,
        hasPreviousCycle: true
      };
    }
    if (elapsedCycles === 0 && !current.isIdle) {
      return {
        mode: 'prev_cycle',
        available: true,
        fallbackRange: null,
        inferred: false,
        poolKey: current.poolKey || 'gemini',
        window: 'weekly',
        startMs: curStartMs,
        endMs: curResetMs,
        resetTimeMs: curResetMs,
        remainingPct: typeof current.remainingPct === 'number' && Number.isFinite(current.remainingPct) ? current.remainingPct : null,
        usedPct: typeof current.usedPct === 'number' && Number.isFinite(current.usedPct) ? current.usedPct : null,
        active: false,
        hasPreviousCycle: true
      };
    }
    return {
      mode: 'prev_cycle',
      available: true,
      fallbackRange: null,
      inferred: true,
      poolKey: current.poolKey || 'gemini',
      window: 'weekly',
      startMs: Math.max(0, rolledStartMs - SEVEN_DAYS_MS),
      endMs: rolledStartMs,
      resetTimeMs: rolledStartMs,
      remainingPct: null,
      usedPct: null,
      active: false,
      hasPreviousCycle: true
    };
  }

  const curEndMs = Math.max(curStartMs, Math.min(now, curResetMs));

  if (safeMode === 'cycle') {
    return {
      mode: 'cycle',
      available: true,
      fallbackRange: null,
      inferred: false,
      poolKey: current.poolKey || 'gemini',
      window: 'weekly',
      startMs: curStartMs,
      endMs: curEndMs,
      resetTimeMs: curResetMs,
      remainingPct: typeof current.remainingPct === 'number' && Number.isFinite(current.remainingPct) ? current.remainingPct : null,
      usedPct: typeof current.usedPct === 'number' && Number.isFinite(current.usedPct) ? current.usedPct : null,
      active: Boolean(current.active),
      hasPreviousCycle: true
    };
  }

  // 解析上一周限额周期：仅匹配与当前周期相邻的上一条非空转归档（兼容官方提前重置导致原 resetTimeMs 晚于 curStartMs，同时拒绝跨整周陈旧归档）
  const prevCandidates = scoped
    .filter((c) => {
      if (c === current || (current.cycleKey && c.cycleKey === current.cycleKey)) return false;
      if (c.isIdle) return false;
      const cReset = toNonNegInt(c.resetTimeMs);
      const cLast = toNonNegInt(c.lastAt);
      const cStart = toNonNegInt(c.cycleStartMs) || (cReset > SEVEN_DAYS_MS ? cReset - SEVEN_DAYS_MS : 0);
      if (!(cStart > 0 && cStart < curStartMs - 60_000)) return false;
      // 提前归档的旧周期其原定 resetTimeMs 可能仍大于 curStartMs，此时以末次采样 lastAt 判定真实邻接结束点
      const cActualEnd = (cReset > cStart && cReset <= curStartMs + 10 * 60_000)
        ? cReset
        : (cLast >= cStart && cLast <= curStartMs + 10 * 60_000
          ? cLast
          : (cReset > cStart ? cReset : cStart + SEVEN_DAYS_MS));
      return cActualEnd > curStartMs - SEVEN_DAYS_MS && cActualEnd <= curStartMs + 10 * 60_000;
    })
    .sort(sortByRecentDesc);

  const prev = prevCandidates[0] || null;
  if (prev) {
    const rawPrevReset = toNonNegInt(prev.resetTimeMs);
    let prevStartMs = toNonNegInt(prev.cycleStartMs);
    if (prevStartMs <= 0 && rawPrevReset > SEVEN_DAYS_MS) {
      prevStartMs = rawPrevReset - SEVEN_DAYS_MS;
    }
    if (prevStartMs <= 0) {
      prevStartMs = Math.max(0, curStartMs - SEVEN_DAYS_MS);
    }
    const prevEndMs = rawPrevReset > prevStartMs
      ? Math.min(rawPrevReset, curStartMs)
      : Math.min(prevStartMs + SEVEN_DAYS_MS, curStartMs);
    return {
      mode: 'prev_cycle',
      available: true,
      fallbackRange: null,
      inferred: false,
      poolKey: prev.poolKey || current.poolKey || 'gemini',
      window: 'weekly',
      startMs: prevStartMs,
      endMs: Math.max(prevStartMs, prevEndMs),
      resetTimeMs: rawPrevReset > prevStartMs ? rawPrevReset : prevEndMs,
      remainingPct: typeof prev.remainingPct === 'number' && Number.isFinite(prev.remainingPct) ? prev.remainingPct : null,
      usedPct: typeof prev.usedPct === 'number' && Number.isFinite(prev.usedPct) ? prev.usedPct : null,
      active: false,
      hasPreviousCycle: true
    };
  }

  const inferredStartMs = Math.max(0, curStartMs - SEVEN_DAYS_MS);
  return {
    mode: 'prev_cycle',
    available: true,
    fallbackRange: null,
    inferred: true,
    poolKey: current.poolKey || 'gemini',
    window: 'weekly',
    startMs: inferredStartMs,
    endMs: curStartMs,
    resetTimeMs: curStartMs,
    remainingPct: null,
    usedPct: null,
    active: false,
    hasPreviousCycle: true
  };
}

function resolveWeeklyQuotaCycleWindowCached(mode = 'cycle', { dataDir, appDataDir, now = Date.now(), quotaStamp = '', forceRefresh = false } = {}) {
  const safeMode = mode === 'prev_cycle' ? 'prev_cycle' : 'cycle';
  const effectiveStamp = quotaStamp || resolveQuotaStoreStamp(dataDir, appDataDir);
  const todayKey = formatLocalDateKey(now) || '';
  const cacheKey = `${dataDir || ''}|${appDataDir || ''}|${effectiveStamp}|${safeMode}|${todayKey}`;
  if (!forceRefresh) {
    const hit = getLru(quotaCycleReadCache, cacheKey);
    if (hit && now >= hit.now) {
      const cycle = hit.value;
      if (!cycle.available) return { ...cycle };
      if (safeMode === 'prev_cycle' && (!hit.curResetMs || now < hit.curResetMs)) {
        return { ...cycle };
      }
      if (safeMode === 'cycle' && cycle.resetTimeMs > now) {
        return { ...cycle, endMs: Math.max(cycle.startMs, Math.min(now, cycle.resetTimeMs)) };
      }
    }
  }
  const value = resolveWeeklyQuotaCycleWindow(safeMode, { dataDir, appDataDir, now });
  const curResetMs = safeMode === 'cycle'
    ? toNonNegInt(value.resetTimeMs)
    : (value.available && value.endMs > 0 ? value.endMs + SEVEN_DAYS_MS : 0);
  setLru(quotaCycleReadCache, cacheKey, { now, value, curResetMs }, 8);
  return { ...value };
}

function tryFastBoundarySlice(conv, boundaryDateKey, { startMs, endMs, inclusiveEnd }) {
  const fullSlice = conv.dailySlices?.[boundaryDateKey] || null;
  const sliceMinTs = toNonNegInt(fullSlice?.minTs);
  const sliceMaxTs = toNonNegInt(fullSlice?.maxTs);
  // 零 I/O 日内时间包络快路径：仅对带完整包络标记的新切片生效，旧账本自动降级到下方兼容逻辑
  if (fullSlice && fullSlice.tsBoundsComplete === true && sliceMinTs > 0 && sliceMaxTs >= sliceMinTs) {
    if (sliceMaxTs < startMs || (inclusiveEnd ? sliceMinTs > endMs : sliceMinTs >= endMs)) {
      return { hit: true, result: { slice: null, partial: false, excluded: true } };
    }
    if (sliceMinTs >= startMs && (inclusiveEnd ? sliceMaxTs <= endMs : sliceMaxTs < endMs)) {
      return { hit: true, result: { slice: fullSlice, partial: false } };
    }
    return { hit: false, result: null };
  }
  const boundaryBounds = localDayBoundsMs(boundaryDateKey);
  const maxKnownTs = Math.max(toNonNegInt(conv.lastActiveMs), toNonNegInt(conv.lastMtimeMs));
  // 兼容旧账本（缺 minTs/maxTs）的会话级零 I/O 数学快路径
  if (maxKnownTs > 0) {
    if (maxKnownTs < startMs) {
      return { hit: true, result: fullSlice ? { slice: null, partial: false, excluded: true } : null };
    }
    if (boundaryBounds && boundaryBounds.dayStartMs >= startMs && (inclusiveEnd ? maxKnownTs <= endMs : maxKnownTs < endMs)) {
      return { hit: true, result: fullSlice ? { slice: fullSlice, partial: false } : null };
    }
  }
  return { hit: false, result: null };
}

/**
 * 仅对跨周限额起止时刻的边界日做会话毫秒级精确切片：
 * - 整日记录全在窗口外 -> null
 * - 整日记录全在窗口内 -> 直接复用原 dailySlice（零额外 I/O）
 * - 会话跨边界时刻 -> 从 conversations/<id>.db 与 transcript.jsonl 精确过滤毫秒窗内记录
 */
function sliceConversationOnBoundaryDay(
  conv,
  boundaryDateKey,
  { startMs, endMs, inclusiveEnd, appDataDir, prefixChanges = [], now = Date.now(), onIncomplete, onClippedByEnd }
) {
  const fast = tryFastBoundarySlice(conv, boundaryDateKey, { startMs, endMs, inclusiveEnd });
  if (fast.hit) return fast.result;

  const fullSlice = conv.dailySlices?.[boundaryDateKey] || null;
  const inWindow = (ts) => ts >= startMs && (inclusiveEnd ? ts <= endMs : ts < endMs);
  const isPastEnd = (ts) => (inclusiveEnd ? ts > endMs : ts >= endMs);
  const boundaryBounds = localDayBoundsMs(boundaryDateKey);

  const rootDir = getAntigravityRoot(appDataDir);
  const dbPath = join(rootDir, 'conversations', `${conv.conversationId}.db`);

  if (!existsSync(dbPath)) {
    // 原始会话库已归档删除或测试仅构造账本 JSON：按会话末次活跃时间戳保守归属（含上界排除）
    const lastTs = toNonNegInt(conv.lastActiveMs || conv.lastMtimeMs);
    if (lastTs > 0 && !inWindow(lastTs)) {
      if (lastTs < startMs) {
        return fullSlice ? { slice: null, partial: false, excluded: true } : null;
      }
      const otherKeys = Object.keys(conv.dailySlices || {}).filter((k) => k !== boundaryDateKey);
      if (otherKeys.length === 0 && isPastEnd(lastTs)) {
        onClippedByEnd?.();
        return fullSlice ? { slice: null, partial: false, excluded: true } : null;
      }
    }
    return fullSlice ? { slice: fullSlice, partial: false } : null;
  }

  let steps = [];
  let gens = [];
  let forkInfo = { isForked: false, inheritedCutoffStepIdx: -1, forkCreatedMs: null };
  try {
    // 复用单条只读 SQLite 连接一次性读取分叉信息、精简步骤时间与生成记录
    const bundle = readConversationBoundaryBundle(conv.conversationId, { appDataDir, onIncomplete });
    forkInfo = bundle.forkInfo;
    steps = bundle.steps;
    gens = bundle.gens;
    if (!steps.length || !gens.length) onIncomplete?.();
  } catch {
    onIncomplete?.();
    return fullSlice ? { slice: fullSlice, partial: false } : null;
  }

  const stepTimestampMap = new Map();
  const stepDurationMap = new Map();
  let dayStepsTotal = 0;
  let dayStepsIn = 0;
  let dayStepsOut = 0;
  const inWindowSteps = [];

  for (const st of steps) {
    const stepTs = toNonNegInt(st.timestampMs) || conv.lastMtimeMs || now;
    const isInheritedStep = forkInfo.isForked && isInheritedStepIndex(st.idx, forkInfo);
    if (Number.isInteger(st.idx)) {
      stepTimestampMap.set(st.idx, stepTs);
      if (!isInheritedStep && typeof st.timings?.durationMs === 'number' && Number.isFinite(st.timings.durationMs)) {
        stepDurationMap.set(st.idx, st.timings.durationMs);
      }
    }
    if (isInheritedStep) continue;
    if (formatLocalDateKey(stepTs) === boundaryDateKey) {
      dayStepsTotal += 1;
      if (inWindow(stepTs)) {
        dayStepsIn += 1;
        inWindowSteps.push(st);
      } else {
        dayStepsOut += 1;
        if (isPastEnd(stepTs)) onClippedByEnd?.();
      }
    }
  }

  let dayGensTotal = 0;
  let dayGensIn = 0;
  let dayGensOut = 0;
  const genRecords = [];

  for (const gen of gens) {
    if (!Number.isInteger(gen.idx)) continue;
    const totalIn = toNonNegInt(gen.providerInputTokens);
    const uncachedIn = toNonNegInt(gen.inputTokens);
    const cacheRead = toNonNegInt(gen.cacheReadTokens);
    const outputTok = toNonNegInt(gen.outputTokens);
    const thinkingTok = toNonNegInt(gen.thinkingTokens);
    const answerTok = toNonNegInt(gen.answerTokens);
    if (!(totalIn > 0 || outputTok > 0 || thinkingTok > 0 || answerTok > 0)) continue;

    const stepIndices = Array.isArray(gen.stepIndices) ? gen.stepIndices : [];
    let stepIdx = null;
    let rowTs = null;
    let hasStepDur = false;
    if (stepIndices.length > 0) {
      stepIdx = Math.max(...stepIndices);
      for (const si of stepIndices) {
        if (stepDurationMap.has(si)) hasStepDur = true;
      }
      if (stepTimestampMap.has(stepIdx)) {
        rowTs = stepTimestampMap.get(stepIdx);
      }
    }
    rowTs = toNonNegInt(rowTs) || conv.lastActiveMs || conv.lastMtimeMs || now;
    if (forkInfo.isForked && isInheritedGeneration(gen, forkInfo, { rowTs })) {
      continue;
    }
    const dk = formatLocalDateKey(rowTs);
    genRecords.push({ gen, rowTs, dk, stepIdx, hasStepDur, totalIn, uncachedIn, cacheRead, outputTok, thinkingTok, answerTok });
    if (dk === boundaryDateKey) {
      dayGensTotal += 1;
      if (inWindow(rowTs)) {
        dayGensIn += 1;
      } else {
        dayGensOut += 1;
        if (isPastEnd(rowTs)) onClippedByEnd?.();
      }
    }
  }

  // 快速分支 1：该日全部记录均在目标周期之外
  if (dayGensIn === 0 && dayStepsIn === 0) {
    if (dayGensTotal > 0 || dayStepsTotal > 0) {
      return { slice: null, partial: false, excluded: true };
    }
    const lastTs = toNonNegInt(conv.lastActiveMs || conv.lastMtimeMs);
    if (lastTs > 0 && !inWindow(lastTs)) {
      return fullSlice ? { slice: null, partial: false, excluded: true } : null;
    }
    return fullSlice ? { slice: fullSlice, partial: false } : null;
  }

  // 快速分支 2：该日全部记录均在目标周期之内（95%+ 会话命中，直接复用账本日切片）
  if (dayGensOut === 0 && dayStepsOut === 0 && fullSlice) {
    return { slice: fullSlice, partial: false };
  }

  // 精确分支 3：会话横跨边界时刻，按毫秒重建目标窗内精确日切片
  const out = createEmptyDailySlice();
  out.stepsCount = inWindowSteps.length;
  for (const st of inWindowSteps) {
    if (typeof st.timings?.durationMs === 'number' && Number.isFinite(st.timings.durationMs) && st.timings.durationMs > 0) {
      out.activeDurationMs = toNonNegFloat(out.activeDurationMs + st.timings.durationMs, 3);
    }
  }

  const skillCountHint = Object.keys(conv.skills || {}).length;
  const modelsState = {};
  const needDropCheck = Boolean(fullSlice && fullSlice.unexpectedDrops > 0);
  let postForkSliceIdx = 0;
  for (const rec of genRecords) {
    const { gen, rowTs, dk, stepIdx, hasStepDur, totalIn, uncachedIn, cacheRead, outputTok, thinkingTok, answerTok } = rec;
    const modelKey = insightModelKey(gen);
    const modelDisplay = formatModelLabel(safeInsightKey(gen.modelName) || modelKey) || modelKey;
    const prevModelState = modelsState[modelKey] || null;
    const isPostForkFirst = Boolean(forkInfo.isForked && postForkSliceIdx === 0);
    const isConvFirst = !forkInfo.isForked && gen.idx === 0 && Object.keys(modelsState).length === 0;
    postForkSliceIdx += 1;

    if (dk === boundaryDateKey && inWindow(rowTs)) {
      const cost = estimateUsageCostUsd({
        inputTokens: uncachedIn,
        cacheReadTokens: cacheRead,
        outputTokens: outputTok,
        model: gen.modelName || modelKey,
        date: boundaryDateKey,
        strictUnpriced: true
      });
      const isUnpriced = Boolean(cost?.unpriced);

      let isUnexpectedDrop = false;
      let dropWasteUsd = 0;
      if (needDropCheck && !isConvFirst && !isPostForkFirst && totalIn >= DEFAULT_MIN_DROP_CTX_TOKENS) {
        const isFullDrop = cacheRead === 0;
        const isSharpDrop = Boolean(
          prevModelState &&
          prevModelState.lastCtxTokens >= DEFAULT_MIN_DROP_CTX_TOKENS &&
          cacheRead < prevModelState.lastCtxTokens * 0.7 &&
          cacheRead / totalIn < 0.25
        );
        if ((isFullDrop || isSharpDrop) && prevModelState) {
          const idleMinutes = prevModelState.lastRequestMs
            ? Math.max(0, (rowTs - prevModelState.lastRequestMs) / 60000)
            : Infinity;
          const signals = inspectTranscriptTailForSignals(conv.conversationId, {
            appDataDir,
            prevStepIdx: prevModelState.lastStepIdx,
            curStepIdx: stepIdx
          });
          const matchedChanges = filterPrefixChangesForWindow(
            prefixChanges,
            prevModelState.lastRequestMs,
            rowTs,
            conv.workspaceUri || conv.workspacePath
          );
          const attribution = classifyCacheDrop({
            prevGen: prevModelState,
            currGen: gen,
            prevTsMs: prevModelState.lastRequestMs,
            currTsMs: rowTs,
            idleMinutes,
            transcriptSignals: signals,
            prefixChanges: matchedChanges,
            minDropCtxTokens: DEFAULT_MIN_DROP_CTX_TOKENS,
            unexpectedDropMaxIdleMinutes: DEFAULT_IDLE_DROP_MINUTES
          });
          if (!isExpectedCacheDropCause(attribution.cause)) {
            isUnexpectedDrop = true;
            const uncachedForDrop = Math.max(0, totalIn - cacheRead);
            dropWasteUsd = estimateColdStartCostUsd(uncachedForDrop, gen.modelName || modelKey, {
              date: boundaryDateKey
            }).extraWasteUsd;
          }
        }
      }

      let fallbackDurMs = 0;
      if (!hasStepDur) {
        const ttft = typeof gen.ttftMs === 'number' && Number.isFinite(gen.ttftMs) ? Math.max(0, gen.ttftMs) : 0;
        const stream = typeof gen.streamingMs === 'number' && Number.isFinite(gen.streamingMs) ? Math.max(0, gen.streamingMs) : 0;
        fallbackDurMs = ttft + stream;
      }

      out.calls += 1;
      out.inputTokens += uncachedIn;
      out.cacheReadTokens += cacheRead;
      out.outputTokens += outputTok;
      out.thinkingTokens += thinkingTok;
      out.answerTokens += answerTok;
      out.estimatedCostUsd = toNonNegFloat(out.estimatedCostUsd + cost.totalUsd, 6);
      if (isUnpriced) {
        out.unpricedCalls += 1;
        mergeStringArrayUnique(out.unpricedModels, [modelKey]);
      }
      if (isUnexpectedDrop) {
        out.unexpectedDrops += 1;
        out.unexpectedWasteUsd = toNonNegFloat(out.unexpectedWasteUsd + dropWasteUsd, 4);
      }
      if (fallbackDurMs > 0) {
        out.activeDurationMs = toNonNegFloat(out.activeDurationMs + fallbackDurMs, 3);
      }
      mergeByModelMap(out.byModel, {
        [modelKey]: {
          label: modelDisplay,
          calls: 1,
          inputTokens: uncachedIn,
          cacheReadTokens: cacheRead,
          outputTokens: outputTok,
          estimatedCostUsd: cost.totalUsd
        }
      });
      const catDelta = estimateGenCategoryBreakdown(gen, { skillCount: skillCountHint });
      for (const catKey of BILLED_CATEGORY_KEYS) {
        out.byCategory[catKey] = (out.byCategory[catKey] || 0) + (catDelta[catKey] || 0);
      }
    }

    modelsState[modelKey] = {
      lastRequestMs: rowTs,
      lastCtxTokens: totalIn,
      lastStepIdx: stepIdx
    };
  }

  // 仅对跨边界会话按 1MB 块流式扫描 transcript.jsonl（从偏移 0 起读，最高 64MB 上限，避免长会话尾部截取丢失边界日日志）
  const transcriptPath = join(rootDir, 'brain', conv.conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  if (existsSync(transcriptPath)) {
    let fd = null;
    try {
      const st = statSync(transcriptPath);
      const maxScanBytes = 64 * 1024 * 1024;
      const totalLimit = Math.min(toNonNegInt(st.size), maxScanBytes);
      if (totalLimit > 0) {
        fd = openSync(transcriptPath, 'r');
        const chunkBuf = Buffer.allocUnsafe(Math.min(totalLimit, MAX_TRANSCRIPT_CHUNK_BYTES));
        const decoder = new StringDecoder('utf8');
        const stopAfterTs = boundaryBounds ? boundaryBounds.dayEndMs + DAY_MS : 0;
        let offset = 0;
        let carry = '';
        let skipOversizedLine = false;
        let consecutivePastDay = 0;
        let stopScan = false;

        const processLine = (rawLine) => {
          const trimmed = rawLine.trim();
          if (!trimmed) return;
          let entry;
          try { entry = JSON.parse(trimmed); } catch { return; }
          if (!entry || typeof entry !== 'object') return;
          const entryTs = parseEntryTimestampMs(entry, stepTimestampMap, 0);
          if (!entryTs) return;
          if (forkInfo.isForked) {
            if (Number.isInteger(entry.step_index) && isInheritedStepIndex(entry.step_index, forkInfo)) return;
            if (!Number.isInteger(entry.step_index) && forkInfo.forkCreatedMs > 0 && entryTs < forkInfo.forkCreatedMs) return;
          }
          if (stopAfterTs > 0 && entryTs > stopAfterTs) {
            consecutivePastDay += 1;
            if (consecutivePastDay >= 8) stopScan = true;
            return;
          }
          consecutivePastDay = 0;
          if (formatLocalDateKey(entryTs) !== boundaryDateKey || !inWindow(entryTs)) {
            if (formatLocalDateKey(entryTs) === boundaryDateKey && isPastEnd(entryTs)) {
              onClippedByEnd?.();
            }
            return;
          }
          const typeUpper = String(entry.type || '').toUpperCase();
          if (typeUpper === 'USER_INPUT') {
            out.turnsCount += 1;
            const userText = safeUserText(entry);
            for (const skillName of extractSkillsFromUserInput(userText)) {
              incrementCountMap(out.skills, skillName, 1);
            }
          } else if (typeUpper === 'PLANNER_RESPONSE' && Array.isArray(entry.tool_calls)) {
            for (const tc of entry.tool_calls) {
              if (!tc || typeof tc !== 'object') continue;
              const toolName = String(tc.name || '').trim();
              if (!toolName) continue;
              incrementCountMap(out.tools, toolName, 1);
              const args = parseToolArgsObject(tc.args ?? tc.arguments ?? tc.input);
              for (const skillName of extractSkillsFromToolCall(toolName, args)) {
                incrementCountMap(out.skills, skillName, 1);
              }
              for (const prog of extractProgramsFromToolCall(toolName, args)) {
                incrementCountMap(out.commands, prog, 1);
              }
            }
          }
        };

        while (offset < totalLimit && !stopScan) {
          const toRead = Math.min(chunkBuf.length, totalLimit - offset);
          const actual = readSync(fd, chunkBuf, 0, toRead, offset);
          if (actual <= 0) break;
          offset += actual;
          const piece = decoder.write(chunkBuf.subarray(0, actual));
          let cursor = 0;
          while (cursor < piece.length && !stopScan) {
            const nl = piece.indexOf('\n', cursor);
            if (nl === -1) {
              if (!skipOversizedLine) {
                carry += piece.slice(cursor);
                if (carry.length > MAX_TRANSCRIPT_CHUNK_BYTES) {
                  carry = '';
                  skipOversizedLine = true;
                }
              }
              break;
            }
            if (skipOversizedLine) {
              skipOversizedLine = false;
              carry = '';
            } else {
              const line = carry ? carry + piece.slice(cursor, nl) : piece.slice(cursor, nl);
              carry = '';
              if (line.length <= MAX_TRANSCRIPT_CHUNK_BYTES) {
                processLine(line);
              }
            }
            cursor = nl + 1;
          }
        }

        if (!stopScan && !skipOversizedLine) {
          const tail = carry + decoder.end();
          if (tail && tail.length <= MAX_TRANSCRIPT_CHUNK_BYTES) {
            processLine(tail);
          }
        }
      }
    } catch {
      onIncomplete?.();
      // Fail-Open：transcript 读取异常不阻断基础 token 与费用统计
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* noop */ }
      }
    }
  }

  return { slice: out, partial: true };
}

function summarizeConvInWindow(conv, targetDateKeySet, overrideSlicesByDate = null) {
  const out = createEmptyDailySlice();
  let matchedAnySlice = false;
  let hasPartialBoundary = false;
  for (const dk of targetDateKeySet) {
    let sl;
    if (overrideSlicesByDate && overrideSlicesByDate.has(dk)) {
      const ov = overrideSlicesByDate.get(dk);
      sl = ov ? ov.slice : null;
      if (ov?.partial || ov?.excluded) hasPartialBoundary = true;
    } else {
      sl = conv.dailySlices?.[dk];
    }
    if (!sl) continue;
    matchedAnySlice = true;
    out.calls += sl.calls;
    out.turnsCount += sl.turnsCount;
    out.stepsCount += sl.stepsCount;
    out.inputTokens += sl.inputTokens;
    out.cacheReadTokens += sl.cacheReadTokens;
    out.outputTokens += sl.outputTokens;
    out.thinkingTokens += sl.thinkingTokens;
    out.answerTokens += sl.answerTokens;
    out.estimatedCostUsd = toNonNegFloat(out.estimatedCostUsd + sl.estimatedCostUsd, 6);
    out.unexpectedDrops += sl.unexpectedDrops;
    out.unexpectedWasteUsd = toNonNegFloat(out.unexpectedWasteUsd + sl.unexpectedWasteUsd, 4);
    out.unpricedCalls += toNonNegInt(sl.unpricedCalls);
    mergeStringArrayUnique(out.unpricedModels, sl.unpricedModels);
    out.activeDurationMs = toNonNegFloat(out.activeDurationMs + sl.activeDurationMs, 3);
    mergeByModelMap(out.byModel, sl.byModel);
    for (const catKey of BILLED_CATEGORY_KEYS) {
      out.byCategory[catKey] += sl.byCategory?.[catKey] || 0;
    }
    mergeCountMap(out.skills, sl.skills);
    mergeCountMap(out.tools, sl.tools);
    mergeCountMap(out.commands, sl.commands);
  }
  return { matchedAnySlice, hasPartialBoundary, slice: out };
}

function buildDailyBucketFromSlice(dateKey, slice, sessionsCount) {
  const totalTokens = slice.inputTokens + slice.cacheReadTokens + slice.outputTokens;
  const totalInput = slice.inputTokens + slice.cacheReadTokens;
  return {
    date: dateKey,
    sessionsCount,
    calls: slice.calls,
    turnsCount: slice.turnsCount,
    inputTokens: slice.inputTokens,
    cacheReadTokens: slice.cacheReadTokens,
    outputTokens: slice.outputTokens,
    thinkingTokens: slice.thinkingTokens,
    answerTokens: slice.answerTokens,
    totalTokens,
    cacheHitRatePct: calcHitRatePct(slice.cacheReadTokens, totalInput),
    estimatedCostUsd: toNonNegFloat(slice.estimatedCostUsd, 6),
    unexpectedDrops: slice.unexpectedDrops,
    unexpectedWasteUsd: toNonNegFloat(slice.unexpectedWasteUsd, 4),
    activeDurationMs: toNonNegFloat(slice.activeDurationMs, 3)
  };
}

function sortSessionCards(cards, sort) {
  const copy = [...cards];
  if (sort === 'tokens') {
    copy.sort((a, b) =>
      (b.totalInputTokens + b.outputTokens) - (a.totalInputTokens + a.outputTokens) ||
      b.lastActiveMs - a.lastActiveMs ||
      a.conversationId.localeCompare(b.conversationId)
    );
  } else if (sort === 'context') {
    copy.sort((a, b) =>
      b.latestCtxTokens - a.latestCtxTokens ||
      b.lastActiveMs - a.lastActiveMs ||
      a.conversationId.localeCompare(b.conversationId)
    );
  } else if (sort === 'drops') {
    copy.sort((a, b) =>
      b.unexpectedDrops - a.unexpectedDrops ||
      b.unexpectedWasteUsd - a.unexpectedWasteUsd ||
      b.lastActiveMs - a.lastActiveMs ||
      a.conversationId.localeCompare(b.conversationId)
    );
  } else if (sort === 'cost') {
    copy.sort((a, b) =>
      b.estimatedCostUsd - a.estimatedCostUsd ||
      b.lastActiveMs - a.lastActiveMs ||
      a.conversationId.localeCompare(b.conversationId)
    );
  } else {
    copy.sort((a, b) =>
      b.lastActiveMs - a.lastActiveMs ||
      a.conversationId.localeCompare(b.conversationId)
    );
  }
  return copy;
}

/**
 * 查询跨会话洞察总览（支持 1d/7d/30d、单日/自定义日期范围、归档覆盖、精确反查 pick、工作区、搜索、排序与分页）
 */
export function queryInsightsOverview(params = {}, { dataDir, appDataDir, now = Date.now(), readOnly = false, onMeta } = {}) {
  const safeParams = params && typeof params === 'object' && !Array.isArray(params) ? params : {};
  const range = sanitizeInsightsRange(safeParams.range, 'cycle');
  const selectedDate = sanitizeDateKey(safeParams.date);
  let startDate = sanitizeDateKey(safeParams.startDate);
  let endDate = sanitizeDateKey(safeParams.endDate);
  const coverage = sanitizeInsightsCoverage(safeParams.coverage, 'all');
  const pick = sanitizeOverviewPick(safeParams.pick);
  const selectedWorkspace = normalizeWorkspaceFilter(safeParams.workspace);
  const query = typeof safeParams.query === 'string' ? safeParams.query.trim() : '';
  const queryLower = query.toLowerCase();
  const sort = sanitizeInsightsSort(safeParams.sort, 'recent');
  const page = clampInt(safeParams.page, 1, 1, 100000);
  const pageSize = clampInt(safeParams.pageSize, 24, 1, 100);
  const forceRefresh = Boolean(safeParams.forceRefresh);

  const ledgerPath = getContextLedgerPath(dataDir);
  const root = getAntigravityRoot(appDataDir);
  const todayKey = formatLocalDateKey(now) || formatLocalDateKey(Date.now());
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const pricingVersion = getRuntimePricingVersion();

  if (forceRefresh) {
    const refreshed = scanContextLedgerOnce({ dataDir, appDataDir, now });
    if (!refreshed.ok) throw new Error(`账本刷新失败，${refreshed.reason || '请重试'}`);
  }

  let ledgerStamp = stamp(ledgerPath);
  const quotaStamp = (range === 'cycle' || range === 'prev_cycle') && !selectedDate && !startDate && !endDate
    ? resolveQuotaStoreStamp(dataDir, appDataDir)
    : '';
  const convDirStamp = stamp(join(root, 'conversations'));
  const fpPath = join(getPluginDataDir(dataDir), 'prefix-fingerprints.json');
  const fpStamp = stamp(fpPath);
  const sliceCachePath = `${ledgerPath}.${range}.boundary`;
  const sliceCacheStamp = (range === 'cycle' || range === 'prev_cycle') && !selectedDate && !startDate && !endDate
    ? stamp(sliceCachePath)
    : '';

  const overviewCacheKey = !forceRefresh && ledgerStamp
    ? JSON.stringify([
        ledgerPath, ledgerStamp, root, convDirStamp, quotaStamp, sliceCacheStamp, pricingVersion, todayKey, timeZone,
        range, selectedDate, startDate, endDate, coverage, pick ? [pick.field, pick.value] : null,
        selectedWorkspace, query, sort, page, pageSize
      ])
    : '';
  if (overviewCacheKey) {
    const cachedOverview = getLru(overviewQueryCache, overviewCacheKey);
    if (cachedOverview && now >= cachedOverview.now) {
      const prefixOk = !cachedOverview.usedPrefixChanges || cachedOverview.fpStamp === fpStamp;
      const cycleOk = !cachedOverview.result.quotaCycle?.available ||
        (range === 'prev_cycle'
          ? (!cachedOverview.curResetMs || now < cachedOverview.curResetMs)
          : (now < cachedOverview.result.quotaCycle.resetTimeMs && !cachedOverview.hasLiveEndClip));
      const archiveWindowOk = now - cachedOverview.now < 5 * 60 * 1000;
      if (prefixOk && cycleOk && archiveWindowOk) {
        onMeta?.({
          usedPrefixChanges: cachedOverview.usedPrefixChanges,
          hasLiveEndClip: cachedOverview.hasLiveEndClip
        });
        const cloned = structuredClone(cachedOverview.result);
        if (range === 'cycle' && cloned.quotaCycle?.available) {
          cloned.quotaCycle.endMs = Math.max(cloned.quotaCycle.startMs, Math.min(now, cloned.quotaCycle.resetTimeMs));
        }
        return cloned;
      }
    }
  }

  let loaded = forceRefresh
    ? readLedgerState(ledgerPath, now)
    : readLedgerStateCached(ledgerPath, now, { fileStamp: ledgerStamp });
  const isLedgerEmpty =
    !loaded.exists ||
    (!loaded.corrupt &&
      loaded.state.updatedAt === 0 &&
      Object.keys(loaded.state.conversations).length === 0 &&
      Object.keys(loaded.state.dailyBuckets).length === 0);
  if (
    !forceRefresh &&
    isLedgerEmpty &&
    existsSync(join(root, 'conversations'))
  ) {
    // 空快照转交串行写进程，避免与定时扫描争抢同一把锁。
    if (readOnly) return { needsScan: true };
    const initial = scanContextLedgerOnce({ dataDir, appDataDir, now });
    if (!initial.ok) throw new Error(`账本初始化失败，${initial.reason || '请重试'}`);
    ledgerStamp = stamp(ledgerPath);
    loaded = readLedgerStateCached(ledgerPath, now, { fileStamp: ledgerStamp });
  }

  const state = loaded.state;
  const rangeDays = range === '1d' ? 1 : (range === '30d' ? 30 : 7);

  let quotaCycle = null;
  let exactCycleWindow = null;
  let seriesDateKeys;
  if (selectedDate) {
    seriesDateKeys = [selectedDate];
    startDate = '';
    endDate = '';
  } else if (startDate || endDate) {
    if (!startDate) {
      startDate = shiftLocalDateKey(endDate, -(rangeDays - 1));
    }
    if (!endDate) {
      endDate = todayKey >= startDate ? todayKey : startDate;
    }
    if (startDate > endDate) {
      [startDate, endDate] = [endDate, startDate];
    }
    seriesDateKeys = buildDateRangeKeysBetween(startDate, endDate, MAX_DAILY_BUCKET_DAYS);
    if (seriesDateKeys.length > 0) {
      startDate = seriesDateKeys[0];
      endDate = seriesDateKeys[seriesDateKeys.length - 1];
    }
  } else if (range === 'cycle' || range === 'prev_cycle') {
    quotaCycle = resolveWeeklyQuotaCycleWindowCached(range, { dataDir, appDataDir, now, quotaStamp, forceRefresh });
    if (quotaCycle.available && quotaCycle.startMs > 0) {
      const inclusiveEnd = range === 'cycle';
      const endForKey = inclusiveEnd
        ? Math.max(quotaCycle.startMs, quotaCycle.endMs)
        : Math.max(quotaCycle.startMs, quotaCycle.endMs - 1);
      const startKey = formatLocalDateKey(quotaCycle.startMs) || todayKey;
      const endKey = formatLocalDateKey(endForKey) || startKey;
      seriesDateKeys = buildDateRangeKeysBetween(startKey, endKey, 14);
      const boundaryDateKeys = new Set();
      const startBounds = localDayBoundsMs(startKey);
      if (startBounds && quotaCycle.startMs > startBounds.dayStartMs) {
        boundaryDateKeys.add(startKey);
      }
      const endBounds = localDayBoundsMs(endKey);
      if (endBounds && quotaCycle.endMs < endBounds.dayEndMs) {
        boundaryDateKeys.add(endKey);
      }
      exactCycleWindow = {
        startMs: quotaCycle.startMs,
        endMs: quotaCycle.endMs,
        inclusiveEnd,
        boundaryDateKeys
      };
    } else {
      // 尚未采到周限额周期时安全回退近 7 天，零白屏
      seriesDateKeys = buildDateRangeKeys(todayKey, 7);
    }
  } else {
    seriesDateKeys = buildDateRangeKeys(todayKey, rangeDays);
  }

  const targetDateKeySet = new Set(seriesDateKeys);
  const useExactBoundary = Boolean(exactCycleWindow && exactCycleWindow.boundaryDateKeys.size > 0);
  const isDefaultUnfiltered = !selectedWorkspace && !queryLower && !pick && coverage === 'all' && !useExactBoundary;
  let prefixChangesForBoundary = null;
  const getPrefixChangesForBoundary = () => {
    if (prefixChangesForBoundary === null) {
      prefixChangesForBoundary = readPrefixFingerprintChanges(dataDir, { useCache: !forceRefresh });
    }
    return prefixChangesForBoundary;
  };
  const prior = useExactBoundary && !forceRefresh ? readDerivedCached(sliceCachePath) : null;
  // 非全量覆盖（active/archived）查询时保留 prior 中未遍历会话的既有边界缓存，避免切换覆盖模式互删缓存
  const entries = coverage !== 'all' && prior
    ? Object.assign(Object.create(null), prior)
    : Object.create(null);
  const modelPricingMemo = new Map();
  const getConvPricingSignature = (conv, fullSlice, day) => {
    const modelIds = new Set();
    if (fullSlice?.byModel) {
      for (const [m, info] of Object.entries(fullSlice.byModel)) {
        if (m) modelIds.add(m);
        if (info?.label) modelIds.add(info.label);
      }
    }
    if (conv.model) modelIds.add(conv.model);
    if (conv.modelLabel) modelIds.add(conv.modelLabel);
    if (conv.modelsState) {
      for (const m of Object.keys(conv.modelsState)) {
        if (m) modelIds.add(m);
      }
    }
    if (modelIds.size === 0) return [];
    const sorted = Array.from(modelIds).sort();
    const out = [];
    for (const m of sorted) {
      const memoKey = `${day}|${m}`;
      let rateSig = modelPricingMemo.get(memoKey);
      if (!rateSig) {
        const resolved = resolveModelPricingInfo(m, { date: day });
        rateSig = [
          m,
          Boolean(resolved?.known),
          resolved?.pricing?.input ?? null,
          resolved?.pricing?.cache ?? null,
          resolved?.pricing?.output ?? null
        ];
        modelPricingMemo.set(memoKey, rateSig);
      }
      out.push(rateSig);
    }
    return out;
  };
  let changed = false;
  let usedPrefixChanges = false;
  let hasLiveEndClip = false;
  function boundarySlice(conv, day, opts) {
    // 1. 先执行零 I/O 数学快路径：命中时免 lstatSync 与 SHA-256 签名
    const fast = tryFastBoundarySlice(conv, day, opts);
    if (fast.hit) return fast.result;

    const bounds = localDayBoundsMs(day);
    const fullSlice = conv.dailySlices?.[day] || null;
    const maxKnownTs = Math.max(toNonNegInt(conv.lastActiveMs), toNonNegInt(conv.lastMtimeMs));
    const isFixedEnd = range === 'prev_cycle' || (bounds && opts.endMs >= bounds.dayEndMs);
    const isSafeLiveCycleEnd = Boolean(
      range === 'cycle' && bounds && opts.endMs < bounds.dayEndMs && maxKnownTs > 0 && maxKnownTs <= opts.endMs
    );
    const canCache = Boolean(bounds && conv.lastMtimeMs && (isFixedEnd || isSafeLiveCycleEnd));
    const needDropPrefix = Boolean(fullSlice && fullSlice.unexpectedDrops > 0);
    const relevantPrefixChanges = needDropPrefix && bounds
      ? filterPrefixChangesForWindow(
          getPrefixChangesForBoundary(),
          bounds.dayStartMs - DAY_MS,
          bounds.dayEndMs,
          conv.workspaceUri || conv.workspacePath
        )
      : null;
    if (needDropPrefix) usedPrefixChanges = true;

    if (!canCache) {
      let clipped = false;
      const val = sliceConversationOnBoundaryDay(conv, day, {
        ...opts,
        prefixChanges: relevantPrefixChanges || [],
        onClippedByEnd: () => { clipped = true; }
      });
      if (clipped && range === 'cycle') hasLiveEndClip = true;
      return val;
    }

    const id = conv.conversationId;
    const db = join(root, 'conversations', `${id}.db`);
    const transcript = join(root, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
    const endSig = range === 'prev_cycle' ? opts.endMs : 'day_end';
    const pricingSig = getConvPricingSignature(conv, fullSlice, day);
    const signature = () => digest([
      2,
      root,
      timeZone,
      opts.startMs,
      endSig,
      Boolean(opts.inclusiveEnd),
      day,
      conv,
      pricingSig,
      relevantPrefixChanges,
      stamp(db),
      stamp(db + '-wal'),
      stamp(transcript)
    ]);
    const key = signature();
    if (prior?.[key]) {
      entries[key] = prior[key];
      return entries[key].value;
    }
    let complete = true;
    let clippedByEnd = false;
    const value = sliceConversationOnBoundaryDay(conv, day, {
      ...opts,
      prefixChanges: relevantPrefixChanges || [],
      onIncomplete: () => { complete = false; },
      onClippedByEnd: () => { clippedByEnd = true; }
    });
    if (clippedByEnd && range === 'cycle') hasLiveEndClip = true;
    const safeToPersist = complete && !(isSafeLiveCycleEnd && clippedByEnd);
    if (safeToPersist && signature() === key) {
      entries[key] = { value };
      changed = true;
    }
    return value;
  }

  const allConversations = Object.values(state.conversations);
  const scopedConversations = [];
  const filteredConversations = [];

  for (const conv of allConversations) {
    const archived = isConversationArchived(conv, now);
    if (coverage === 'active' && archived) continue;
    if (coverage === 'archived' && !archived) continue;

    let overrideSlicesByDate = null;
    if (useExactBoundary) {
      overrideSlicesByDate = new Map();
      for (const bdk of exactCycleWindow.boundaryDateKeys) {
        const hasDaySlice = Boolean(conv.dailySlices?.[bdk]);
        const activeKey = formatLocalDateKey(conv.lastActiveMs || conv.lastMtimeMs);
        if (!hasDaySlice && activeKey !== bdk) continue;
        const sliced = boundarySlice(conv, bdk, {
          startMs: exactCycleWindow.startMs,
          endMs: exactCycleWindow.endMs,
          inclusiveEnd: exactCycleWindow.inclusiveEnd,
          appDataDir,
          now
        });
        overrideSlicesByDate.set(bdk, sliced);
      }
    }

    const winRes = summarizeConvInWindow(conv, targetDateKeySet, overrideSlicesByDate);
    const activeTs = toNonNegInt(conv.lastActiveMs || conv.lastMtimeMs);
    const activeDateKey = formatLocalDateKey(activeTs);
    let activeInWindow = winRes.matchedAnySlice;
    if (!activeInWindow && activeDateKey && targetDateKeySet.has(activeDateKey)) {
      if (useExactBoundary && exactCycleWindow.boundaryDateKeys.has(activeDateKey)) {
        const ov = overrideSlicesByDate?.get(activeDateKey);
        if (!ov?.excluded) {
          activeInWindow = activeTs >= exactCycleWindow.startMs &&
            (exactCycleWindow.inclusiveEnd ? activeTs <= exactCycleWindow.endMs : activeTs < exactCycleWindow.endMs);
        }
      } else {
        activeInWindow = true;
      }
    }
    if (!activeInWindow) continue;
    if (!sessionMatchesQuery(conv, queryLower, seriesDateKeys, overrideSlicesByDate)) continue;
    if (!sessionMatchesPick(conv, winRes.slice, pick)) continue;

    scopedConversations.push({ conv, winRes, overrideSlicesByDate, archived });
    if (sessionMatchesWorkspace(conv, selectedWorkspace)) {
      filteredConversations.push({ conv, winRes, overrideSlicesByDate, archived });
    }
  }

  if (changed) writeDerivedCached(sliceCachePath, entries);
  // 工作区分组统计（保留范围内可用工作区以支持 UI 切换）
  const workspaceGroupsMap = new Map();
  for (const { conv, winRes } of scopedConversations) {
    if (!conv.workspacePath) continue;
    const key = conv.workspacePath;
    let wg = workspaceGroupsMap.get(key);
    if (!wg) {
      wg = {
        name: conv.workspaceName || parseWorkspaceUri(key).name || key,
        path: key,
        sessionsCount: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        lastActiveMs: 0
      };
      workspaceGroupsMap.set(key, wg);
    }
    const sl = winRes.slice;
    if (!(conv.isWorkflowAgent && conv.parentConversationId)) {
      wg.sessionsCount += 1;
    }
    wg.totalTokens += sl.inputTokens + sl.cacheReadTokens + sl.outputTokens;
    wg.estimatedCostUsd = toNonNegFloat(wg.estimatedCostUsd + sl.estimatedCostUsd, 6);
    wg.lastActiveMs = Math.max(wg.lastActiveMs, conv.lastActiveMs || conv.lastMtimeMs);
  }
  const workspaces = Array.from(workspaceGroupsMap.values()).sort(
    (a, b) => b.totalTokens - a.totalTokens || b.lastActiveMs - a.lastActiveMs || a.path.localeCompare(b.path)
  );

  // 构建范围内日聚合、KPI、排行、模型与构成
  const kpiAcc = {
    sessionsSet: new Set(),
    extraSessions: 0,
    turnsCount: 0,
    stepsCount: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    answerTokens: 0,
    estimatedCostUsd: 0,
    unexpectedDrops: 0,
    unexpectedWasteUsd: 0,
    unpricedCalls: 0,
    activeDurationMs: 0
  };
  const unpricedModelsSet = new Set();
  const aggByModel = {};
  const aggByCategory = createEmptyCategoryMap();
  const aggSkills = {};
  const aggTools = {};
  const aggCommands = {};
  const skillSessions = new Map();
  const toolSessions = new Map();
  const commandSessions = new Map();

  const recordSessionUsageMap = (targetMap, countsObj, convId) => {
    for (const [name, cnt] of Object.entries(countsObj || {})) {
      if (cnt <= 0) continue;
      if (!targetMap.has(name)) targetMap.set(name, new Set());
      targetMap.get(name).add(convId);
    }
  };

  for (const { conv, winRes } of filteredConversations) {
    recordSessionUsageMap(skillSessions, winRes.slice.skills, conv.conversationId);
    recordSessionUsageMap(toolSessions, winRes.slice.tools, conv.conversationId);
    recordSessionUsageMap(commandSessions, winRes.slice.commands, conv.conversationId);
  }

  const dailySeries = [];
  if (isDefaultUnfiltered) {
    for (const dk of seriesDateKeys) {
      const bucket = state.dailyBuckets[dk];
      if (!bucket) {
        dailySeries.push(buildDailyBucketFromSlice(dk, createEmptyDailySlice(), 0));
        continue;
      }
      const sessCount = bucket.sessions.length + toNonNegInt(bucket.extraSessionsCount);
      for (const sid of bucket.sessions) kpiAcc.sessionsSet.add(sid);
      kpiAcc.extraSessions += toNonNegInt(bucket.extraSessionsCount);
      kpiAcc.turnsCount += bucket.turnsCount;
      kpiAcc.stepsCount += bucket.stepsCount;
      kpiAcc.uncachedInputTokens += bucket.inputTokens;
      kpiAcc.cacheReadTokens += bucket.cacheReadTokens;
      kpiAcc.outputTokens += bucket.outputTokens;
      kpiAcc.thinkingTokens += bucket.thinkingTokens;
      kpiAcc.answerTokens += bucket.answerTokens;
      kpiAcc.estimatedCostUsd = toNonNegFloat(kpiAcc.estimatedCostUsd + bucket.estimatedCostUsd, 6);
      kpiAcc.unexpectedDrops += bucket.unexpectedDrops;
      kpiAcc.unexpectedWasteUsd = toNonNegFloat(kpiAcc.unexpectedWasteUsd + bucket.unexpectedWasteUsd, 4);
      kpiAcc.unpricedCalls += toNonNegInt(bucket.unpricedCalls);
      for (const um of bucket.unpricedModels || []) unpricedModelsSet.add(um);
      kpiAcc.activeDurationMs = toNonNegFloat(kpiAcc.activeDurationMs + bucket.activeDurationMs, 3);

      mergeByModelMap(aggByModel, bucket.byModel);
      for (const catKey of BILLED_CATEGORY_KEYS) {
        aggByCategory[catKey] += bucket.byCategory?.[catKey] || 0;
      }
      mergeCountMap(aggSkills, bucket.skills);
      mergeCountMap(aggTools, bucket.tools);
      mergeCountMap(aggCommands, bucket.commands);

      dailySeries.push(buildDailyBucketFromSlice(dk, bucket, sessCount));
    }
    // 补充仅有 summary 无日桶记录的会话计数与步骤兜底
    for (const { conv, winRes } of filteredConversations) {
      kpiAcc.sessionsSet.add(conv.conversationId);
      if (winRes.slice.stepsCount === 0 && conv.stepsCount > 0) {
        kpiAcc.stepsCount += conv.stepsCount;
      }
    }
  } else {
    const sliceByDay = {};
    const sessionsByDay = {};
    for (const dk of seriesDateKeys) {
      sliceByDay[dk] = createEmptyDailySlice();
      sessionsByDay[dk] = new Set();
    }

    for (const { conv, winRes, overrideSlicesByDate } of filteredConversations) {
      kpiAcc.sessionsSet.add(conv.conversationId);
      const sl = winRes.slice;
      kpiAcc.turnsCount += sl.turnsCount;
      kpiAcc.stepsCount += sl.stepsCount > 0 ? sl.stepsCount : (winRes.hasPartialBoundary ? 0 : conv.stepsCount);
      kpiAcc.uncachedInputTokens += sl.inputTokens;
      kpiAcc.cacheReadTokens += sl.cacheReadTokens;
      kpiAcc.outputTokens += sl.outputTokens;
      kpiAcc.thinkingTokens += sl.thinkingTokens;
      kpiAcc.answerTokens += sl.answerTokens;
      kpiAcc.estimatedCostUsd = toNonNegFloat(kpiAcc.estimatedCostUsd + sl.estimatedCostUsd, 6);
      kpiAcc.unexpectedDrops += sl.unexpectedDrops;
      kpiAcc.unexpectedWasteUsd = toNonNegFloat(kpiAcc.unexpectedWasteUsd + sl.unexpectedWasteUsd, 4);
      kpiAcc.unpricedCalls += toNonNegInt(sl.unpricedCalls);
      for (const um of sl.unpricedModels || []) unpricedModelsSet.add(um);
      kpiAcc.activeDurationMs = toNonNegFloat(kpiAcc.activeDurationMs + sl.activeDurationMs, 3);

      mergeByModelMap(aggByModel, sl.byModel);
      for (const catKey of BILLED_CATEGORY_KEYS) {
        aggByCategory[catKey] += sl.byCategory?.[catKey] || 0;
      }
      mergeCountMap(aggSkills, sl.skills);
      mergeCountMap(aggTools, sl.tools);
      mergeCountMap(aggCommands, sl.commands);

      for (const dk of seriesDateKeys) {
        const daySl = overrideSlicesByDate && overrideSlicesByDate.has(dk)
          ? (overrideSlicesByDate.get(dk)?.slice || null)
          : conv.dailySlices?.[dk];
        if (!daySl) continue;
        sessionsByDay[dk].add(conv.conversationId);
        const dayAcc = sliceByDay[dk];
        dayAcc.calls += daySl.calls;
        dayAcc.turnsCount += daySl.turnsCount;
        dayAcc.stepsCount += daySl.stepsCount;
        dayAcc.inputTokens += daySl.inputTokens;
        dayAcc.cacheReadTokens += daySl.cacheReadTokens;
        dayAcc.outputTokens += daySl.outputTokens;
        dayAcc.thinkingTokens += daySl.thinkingTokens;
        dayAcc.answerTokens += daySl.answerTokens;
        dayAcc.estimatedCostUsd = toNonNegFloat(dayAcc.estimatedCostUsd + daySl.estimatedCostUsd, 6);
        dayAcc.unexpectedDrops += daySl.unexpectedDrops;
        dayAcc.unexpectedWasteUsd = toNonNegFloat(dayAcc.unexpectedWasteUsd + daySl.unexpectedWasteUsd, 4);
        dayAcc.activeDurationMs = toNonNegFloat(dayAcc.activeDurationMs + daySl.activeDurationMs, 3);
      }
    }

    for (const dk of seriesDateKeys) {
      dailySeries.push(buildDailyBucketFromSlice(dk, sliceByDay[dk], sessionsByDay[dk].size));
    }
  }

  // 构建 8 周（56 天）热力图（时间范围过滤不影响 8 周日历本身，仅应用工作区/归档/搜索/pick 维度）
  const heatmapFilteredByUser = Boolean(selectedWorkspace || queryLower || pick || coverage !== 'all');
  const heatmapSourceMap = {};
  if (!heatmapFilteredByUser) {
    for (const [dk, bucket] of Object.entries(state.dailyBuckets)) {
      heatmapSourceMap[dk] = {
        calls: bucket.calls,
        inputTokens: bucket.inputTokens,
        cacheReadTokens: bucket.cacheReadTokens,
        outputTokens: bucket.outputTokens,
        estimatedCostUsd: bucket.estimatedCostUsd,
        sessionsCount: bucket.sessions.length + toNonNegInt(bucket.extraSessionsCount)
      };
    }
  } else {
    const heatSessions = {};
    for (const conv of allConversations) {
      const archived = isConversationArchived(conv, now);
      if (coverage === 'active' && archived) continue;
      if (coverage === 'archived' && !archived) continue;
      if (!sessionMatchesWorkspace(conv, selectedWorkspace)) continue;
      if (!sessionMatchesQuery(conv, queryLower, null)) continue;
      if (!sessionMatchesPick(conv, null, pick)) continue;
      for (const [dk, sl] of Object.entries(conv.dailySlices || {})) {
        if (!heatmapSourceMap[dk]) {
          heatmapSourceMap[dk] = {
            calls: 0,
            inputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            estimatedCostUsd: 0,
            sessionsCount: 0
          };
          heatSessions[dk] = new Set();
        }
        const h = heatmapSourceMap[dk];
        h.calls += sl.calls;
        h.inputTokens += sl.inputTokens;
        h.cacheReadTokens += sl.cacheReadTokens;
        h.outputTokens += sl.outputTokens;
        h.estimatedCostUsd = toNonNegFloat(h.estimatedCostUsd + sl.estimatedCostUsd, 6);
        heatSessions[dk].add(conv.conversationId);
        h.sessionsCount = heatSessions[dk].size;
      }
    }
  }
  const heatmapDays = buildHeatmapDays(heatmapSourceMap, todayKey);

  // 组装 KPI
  const totalInputTokens = kpiAcc.uncachedInputTokens + kpiAcc.cacheReadTokens;
  const totalTokens = totalInputTokens + kpiAcc.outputTokens;
  const kpi = {
    sessionsCount: kpiAcc.sessionsSet.size + kpiAcc.extraSessions,
    turnsCount: kpiAcc.turnsCount,
    stepsCount: kpiAcc.stepsCount,
    totalInputTokens,
    uncachedInputTokens: kpiAcc.uncachedInputTokens,
    cacheReadTokens: kpiAcc.cacheReadTokens,
    outputTokens: kpiAcc.outputTokens,
    thinkingTokens: kpiAcc.thinkingTokens,
    answerTokens: kpiAcc.answerTokens,
    totalTokens,
    cacheHitRatePct: calcHitRatePct(kpiAcc.cacheReadTokens, totalInputTokens),
    estimatedCostUsd: toNonNegFloat(kpiAcc.estimatedCostUsd, 6),
    unexpectedDrops: kpiAcc.unexpectedDrops,
    unexpectedWasteUsd: toNonNegFloat(kpiAcc.unexpectedWasteUsd, 4),
    activeDurationMs: toNonNegFloat(kpiAcc.activeDurationMs, 3)
  };

  // 模型分解
  const models = Object.entries(aggByModel)
    .map(([model, m]) => {
      const mTotalIn = m.inputTokens + m.cacheReadTokens;
      return {
        model,
        label: m.label || formatModelLabel(model) || model,
        calls: m.calls,
        inputTokens: m.inputTokens,
        cacheReadTokens: m.cacheReadTokens,
        outputTokens: m.outputTokens,
        estimatedCostUsd: toNonNegFloat(m.estimatedCostUsd, 6),
        cacheHitRatePct: calcHitRatePct(m.cacheReadTokens, mTotalIn)
      };
    })
    .sort((a, b) => b.estimatedCostUsd - a.estimatedCostUsd || b.calls - a.calls || a.model.localeCompare(b.model));

  // 构建家族父子索引以填充存在子会话卡片的 teamCostUsd / teamTokens
  const convById = new Map();
  const childrenByParent = new Map();
  for (const c of allConversations) {
    convById.set(c.conversationId, c);
    if (c.parentConversationId && c.parentConversationId !== c.conversationId) {
      let list = childrenByParent.get(c.parentConversationId);
      if (!list) {
        list = [];
        childrenByParent.set(c.parentConversationId, list);
      }
      list.push(c.conversationId);
    }
  }

  const computeFamilyTotals = (conv) => {
    const directChildren = childrenByParent.get(conv.conversationId);
    const hasChildren = conv.childCount > 0 || (Array.isArray(directChildren) && directChildren.length > 0);
    if (!hasChildren) return null;

    let rootId = conv.conversationId;
    const seenUp = new Set([rootId]);
    let cursor = conv.parentConversationId;
    let hops = 0;
    while (cursor && hops < 16 && !seenUp.has(cursor) && convById.has(cursor)) {
      seenUp.add(cursor);
      rootId = cursor;
      cursor = convById.get(cursor)?.parentConversationId || '';
      hops += 1;
    }

    let teamCostUsd = 0;
    let teamTokens = 0;
    const visited = new Set([rootId]);
    const queue = [rootId];
    while (queue.length > 0) {
      const cid = queue.shift();
      const member = convById.get(cid);
      if (member) {
        teamCostUsd += member.estimatedCostUsd || 0;
        teamTokens += (member.totalInputTokens || 0) + (member.outputTokens || 0);
      }
      const kids = childrenByParent.get(cid);
      if (kids) {
        for (const kidId of kids) {
          if (!visited.has(kidId)) {
            visited.add(kidId);
            queue.push(kidId);
          }
        }
      }
    }

    return {
      teamCostUsd: toNonNegFloat(teamCostUsd, 6),
      teamTokens: toNonNegInt(teamTokens)
    };
  };

  // 会话卡片映射、排序与分页（默认折叠归属于父会话的工作流子代理，避免百张 self 卡片刷屏；用户显式搜索时可按 ID/角色命中）
  const visibleConversations = queryLower
    ? filteredConversations
    : filteredConversations.filter(({ conv }) => !(conv.isWorkflowAgent && conv.parentConversationId));
  const sessionCards = visibleConversations.map(({ conv, winRes, archived }) => {
    const sl = winRes.slice;
    const cardTotalIn = sl.inputTokens + sl.cacheReadTokens;
    const ctxMax = conv.contextMaxTokens;
    const latestCtx = conv.latestCtxTokens;
    const fillPct = ctxMax > 0 ? Number(Math.min(100, Math.max(0, (latestCtx / ctxMax) * 100)).toFixed(1)) : null;
    const sliceKeys = Object.keys(conv.dailySlices || {});
    const allSlicesInWindow = !winRes.hasPartialBoundary && (sliceKeys.length === 0 || sliceKeys.every((dk) => targetDateKeySet.has(dk)));
    const cardStepsCount = allSlicesInWindow
      ? Math.max(sl.stepsCount, conv.stepsCount)
      : (sl.stepsCount > 0 ? sl.stepsCount : (winRes.hasPartialBoundary ? 0 : conv.stepsCount));
    const familyTotals = computeFamilyTotals(conv);

    return {
      conversationId: conv.conversationId,
      title: conv.title || conv.workflowRole || conv.conversationId,
      workspaceName: conv.workspaceName,
      workspacePath: conv.workspacePath,
      model: conv.model,
      modelLabel: conv.modelLabel || formatModelLabel(conv.model) || conv.model,
      status: conv.status,
      isRunning: conv.isRunning,
      isChild: conv.isChild,
      isWorkflowAgent: Boolean(conv.isWorkflowAgent),
      workflowRole: conv.workflowRole || '',
      agentName: conv.agentName,
      parentConversationId: conv.parentConversationId,
      childCount: conv.childCount,
      turnsCount: sl.turnsCount,
      stepsCount: cardStepsCount,
      latestCtxTokens: latestCtx,
      contextMaxTokens: ctxMax,
      contextFillPct: fillPct,
      totalInputTokens: cardTotalIn,
      cacheReadTokens: sl.cacheReadTokens,
      outputTokens: sl.outputTokens,
      thinkingTokens: sl.thinkingTokens,
      answerTokens: sl.answerTokens,
      cacheHitRatePct: calcHitRatePct(sl.cacheReadTokens, cardTotalIn),
      estimatedCostUsd: toNonNegFloat(sl.estimatedCostUsd, 6),
      unexpectedDrops: sl.unexpectedDrops,
      unexpectedWasteUsd: toNonNegFloat(sl.unexpectedWasteUsd, 4),
      activeDurationMs: toNonNegFloat(sl.activeDurationMs, 3),
      lastActiveMs: conv.lastActiveMs || conv.lastMtimeMs,
      lastDropCause: conv.lastDropCause,
      miniComposition: buildCompositionSlices(sl.byCategory),
      lastUserMessage: conv.lastUserMessage || '',
      ...(familyTotals || {}),
      archived,
      unpricedCalls: toNonNegInt(sl.unpricedCalls)
    };
  });

  const sortedCards = sortSessionCards(sessionCards, sort);
  const totalSessions = sortedCards.length;
  const totalPages = totalSessions > 0 ? Math.ceil(totalSessions / pageSize) : 1;
  const effectivePage = Math.min(page, totalPages);
  const startIdx = (effectivePage - 1) * pageSize;
  const pagedSessions = sortedCards.slice(startIdx, startIdx + pageSize);

  const backfill = computeBackfillProgress(state, appDataDir, now, { ledgerStamp, forceRefresh });
  const pricingSummary = {
    unpricedModels: Array.from(unpricedModelsSet).sort(),
    unpricedCalls: toNonNegInt(kpiAcc.unpricedCalls)
  };

  const result = {
    schemaVersion: INSIGHTS_SCHEMA_VERSION,
    updatedAt: state.updatedAt,
    range,
    quotaCycle,
    selectedDate,
    startDate,
    endDate,
    coverage,
    pick,
    selectedWorkspace,
    query,
    sort,
    kpi,
    dailySeries,
    heatmapDays,
    topSkills: toRankedUsageList(aggSkills, skillSessions),
    topTools: toRankedUsageList(aggTools, toolSessions),
    topCommands: toRankedUsageList(aggCommands, commandSessions),
    models,
    composition: buildCompositionSlices(aggByCategory),
    workspaces,
    sessions: pagedSessions,
    totalSessions,
    page: effectivePage,
    pageSize,
    backfill,
    pricingSummary
  };

  if (overviewCacheKey) {
    const curResetMs = range === 'prev_cycle' && quotaCycle?.available && quotaCycle.endMs > 0
      ? quotaCycle.endMs + SEVEN_DAYS_MS
      : toNonNegInt(quotaCycle?.resetTimeMs);
    setLru(overviewQueryCache, overviewCacheKey, {
      now,
      fpStamp,
      usedPrefixChanges,
      hasLiveEndClip,
      curResetMs,
      result: structuredClone(result)
    }, 12);
  }

  onMeta?.({ usedPrefixChanges, hasLiveEndClip });
  return result;
}

/**
 * 启动跨会话增量账本后台定时扫描器（默认每 60 秒扫描一次，使用 unref() 不阻塞进程退出）
 */
export function startContextLedgerMonitor({
  dataDir,
  appDataDir,
  getSettings,
  intervalMs = DEFAULT_LEDGER_POLL_INTERVAL_MS,
  initialDelayMs = DEFAULT_LEDGER_INITIAL_DELAY_MS,
  beforeScan,
  scan = scanContextLedgerOnce,
  onUpdate
} = {}) {
  let stopped = false;
  let inFlight = null;
  let pendingForce = false;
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
      if (s.modules?.insights?.enabled === false) return false;
      return true;
    } catch {
      return true;
    }
  }

  function triggerNow({ force = false, now = Date.now() } = {}) {
    if (stopped) {
      return Promise.resolve({ ok: false, skipped: true, reason: 'stopped' });
    }
    if (!force && !isMonitorEnabled()) {
      return Promise.resolve({ ok: false, skipped: true, reason: 'disabled' });
    }
    if (inFlight) {
      if (force) pendingForce = true;
      return inFlight;
    }

    pendingForce = Boolean(force);
    inFlight = Promise.resolve()
      .then(() => {
        if (typeof beforeScan === 'function') {
          try {
            beforeScan({ now });
          } catch {
            // Fail-Open：忽略扫描前回调异常
          }
        }
        return scan({ dataDir, appDataDir, now });
      })
      .then((res) => {
        const finishedAt = Date.now();
        lastRunAt = finishedAt;
        if (res?.ok) {
          lastOkAt = finishedAt;
          lastError = '';
          const files = Number(res.scannedFiles) || 0;
          const added = Number(res.newRecords) || 0;
          lastSummary = added > 0
            ? `扫描 ${files} 个会话文件，新增 ${added} 条记录`
            : `已扫描 ${files} 个会话文件，无新增变动`;
        } else {
          lastError = String(res?.reason || '扫描失败');
          lastSummary = `扫描未完成：${lastError}`;
        }
        const shouldNotify = Boolean(!stopped && res?.ok && (res.changed || pendingForce));
        pendingForce = false;
        if (shouldNotify && typeof onUpdate === 'function') {
          try {
            onUpdate(res);
          } catch {
            // 忽略上层回调异常，维持 Fail-Open
          }
        }
        return res;
      })
      .catch((err) => {
        lastRunAt = Date.now();
        lastError = String(err?.message || '扫描异常');
        lastSummary = `扫描异常：${lastError}`;
        pendingForce = false;
        return { ok: false, reason: lastError, scannedFiles: 0, newRecords: 0, changed: false, updatedAt: 0 };
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }

  const safeInterval = Math.max(1000, Number(intervalMs) || DEFAULT_LEDGER_POLL_INTERVAL_MS);
  const startPolling = () => {
    if (stopped) return;
    void triggerNow({ force: false });
    pollTimer = setInterval(() => {
      if (stopped) return;
      void triggerNow({ force: false });
    }, safeInterval);
    if (typeof pollTimer.unref === 'function') pollTimer.unref();
  };

  if (initialDelayMs > 0) {
    initialTimer = setTimeout(() => {
      initialTimer = null;
      startPolling();
    }, initialDelayMs);
    if (typeof initialTimer.unref === 'function') initialTimer.unref();
  } else {
    startPolling();
  }

  function stop() {
    stopped = true;
    pendingForce = false;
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
      id: 'contextLedger',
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
    stop,
    getStatus,
    triggerNow
  };
}
