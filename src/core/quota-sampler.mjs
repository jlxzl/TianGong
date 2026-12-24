/**
 * 天工（TianGong）独立 Antigravity 额度采样与周期校准引擎（零第三方依赖）
 * - 直接调用本机 Antigravity Language Server 标准只读端点 RetrieveUserQuotaSummary
 *   （缺省或不支持时自动降级至 GetUserStatus 提取 Gemini 窗口余额）
 * - 兼容 Protobuf3 JSON 零值省略（remainingFraction 省略且存在未来 resetTime 时识别为 0%）
 * - 基于冷热分库 SQLite（${PLUGIN_DATA}/db/quota.db + 按年冷库 quota-archive-YYYY.db）长期留档，
 *   热库恒定保留活跃周期与近 400 天记录，超期按年自动滚存，换周期不覆盖历史且不产生 100% 空转幽灵
 * - 仅在余额发生有效变动时追加 checkpoint，挂载同期本机可见消费锚点，并执行无偏净分段校准与跨设备/暗扣缺口识别
 * - 全链路 Fail-Open：缺少凭据、离线、超时或接口异常绝不影响插件核心功能
 */

import { observeModelAccount, withCurrentObservation } from './model-account.mjs';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { digest, readDerived, writeDerived } from './derived-cache.mjs';
import { detectCredentialLabel, redactCredentialText } from './privacy-redact.mjs';
import {
  atomicWriteFileSync,
  readFileSyncWithRetry,
  withFileLockSync
} from './atomic-fs.mjs';
import {
  getAntigravityRoot,
  getDefaultQuotaSamplesPath,
  isInheritedGeneration,
  readConversationForkInfo,
  readConversationGenerations,
  readConversationSteps,
  readQuotaSamples,
  statSqliteWatermark
} from './antigravity-db.mjs';
import {
  getByokStateJsonPath,
  hasByokOverlapInRange,
  isTimestampInByokRange,
  parseUserStatusByokFlag,
  readByokStateJsonFile,
  recordByokStateJsonFile
} from './host-byok.mjs';
import {
  MODEL_CATALOG,
  estimateUsageCostUsd,
  getRuntimePricingRates,
  hasKnownModelPricing,
  isThirdPartyModel,
  normalizeModelId
} from './models.mjs';
import {
  extractModelCatalogFromJson,
  getModelCatalogCachePath,
  resolvePluginDataDir,
  maybeUpdateModelCatalog
} from './model-catalog-cache.mjs';
import {
  CALIBRATION_VERSION,
  DAILY_RHYTHM_WINDOW_DAYS,
  FIVE_HOURS_MS,
  MIN_FRACTION_CHANGE,
  REMOTE_GAP_ANCHOR_MAX_FRAC,
  REMOTE_GAP_ZERO_REQ_DROP,
  SEVEN_DAYS_MS,
  analyzeQuotaCycle,
  clampFraction,
  computeActiveDurationMsFromTimestamps,
  computeDailyActiveRhythm,
  getWindowDurationMs,
  hasCheckpointObservation,
  isIdleQuotaCycle,
  normalizeObservation,
  roundNum
} from './quota-calibration.mjs';
import {
  HOT_RETENTION_DAYS,
  HOT_RETENTION_MS,
  MAX_TIMELINE_ENTRIES,
  buildCycleKey,
  checkQuotaIdentifiers,
  quotaObservation,
  safeQuotaPayload,
  readAccountTimelineFromStore,
  readByokStateFromStore,
  readByokTimelineFromStore,
  recordAccountSwitchInStore,
  recordByokStateInStore,
  runQuotaSamplerTransaction
} from './quota-store.mjs';

export { analyzeQuotaCycle };

export const DEFAULT_LS_ADDRESS = 'localhost:5387';
export const DEFAULT_POLL_INTERVAL_MS = 60 * 1000;
export const MCP_FALLBACK_POLL_INTERVAL_MS = 90 * 1000;
export const MCP_FALLBACK_MIN_INTERVAL_MS = 85 * 1000;

const DEFAULT_FETCH_TIMEOUT_MS = 5000;
const MAX_CHECKPOINTS_5H = 64;
const MAX_CHECKPOINTS_WEEKLY = 128;
const MAX_LEGACY_JSON_RECORDS = 512;
const RESET_TIME_TOLERANCE_MS = 60 * 1000;
const MAX_OBSERVER_CACHED_CONVS = 1600;
const MAX_OBSERVER_SCAN_FILES = 1500;
const RHYTHM_LOOKBACK_MS = (DAILY_RHYTHM_WINDOW_DAYS + 1) * 24 * 3600 * 1000;
const ALLOWED_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const LS_SERVICE_PREFIX = '/exa.language_server_pb.LanguageServerService';
const CATALOG_FALLBACK_EMPTY_THRESHOLD = 3;

// 按缓存路径隔离维护 LS 连续空提取计数（未传实例 tracker 时使用）
const catalogEmptyStateByTarget = new Map();

export function resetCatalogExtractionState() {
  catalogEmptyStateByTarget.clear();
}

function getCatalogEmptyState(targetKey, catalogTracker) {
  if (catalogTracker && typeof catalogTracker === 'object') {
    if (!Number.isFinite(catalogTracker.emptyCount)) catalogTracker.emptyCount = 0;
    return catalogTracker;
  }
  let state = catalogEmptyStateByTarget.get(targetKey);
  if (!state) {
    state = { emptyCount: 0 };
    catalogEmptyStateByTarget.set(targetKey, state);
  }
  return state;
}

function hasExplicitCatalogDataTarget({ dataDir, appDataDir } = {}) {
  if (typeof dataDir === 'string' && dataDir.trim()) return true;
  if (typeof appDataDir === 'string' && appDataDir.trim()) return true;
  if (typeof process.env.PLUGIN_DATA === 'string' && process.env.PLUGIN_DATA.trim()) return true;
  return false;
}

function syncModelCatalogFromUserStatus(
  body,
  { dataDir, appDataDir, now, observation } = {}
) {
  if (!body || typeof body !== 'object') return 0;
  try {
    const extracted = extractModelCatalogFromJson(body, {
      isThirdPartyFn: isThirdPartyModel,
      builtinCatalog: MODEL_CATALOG
    });
    if (extracted.length > 0 && observation) {
      withCurrentObservation(resolvePluginDataDir({ dataDir, appDataDir }), observation, () => maybeUpdateModelCatalog(extracted, {
        dataDir,
        appDataDir,
        accountKey: observation.key, source: 'ls',
        now,
        builtinCatalog: MODEL_CATALOG,
        isThirdPartyFn: isThirdPartyModel
      }));
    }
    return extracted.length;
  } catch {
    return 0;
  }
}

async function finalizeCatalogExtractionObservation({
  extractedCount,
  lsResponded,
  dataDir,
  appDataDir,
  now,
  observation,
  onCatalogFallbackNeeded,
  catalogTracker
}) {
  const accountKey = observation?.key;
  const targetKey = getModelCatalogCachePath({ dataDir, appDataDir, accountKey });
  const state = getCatalogEmptyState(targetKey, catalogTracker);
  if (extractedCount > 0) {
    state.emptyCount = 0;
    return;
  }
  if (!lsResponded) return;
  state.emptyCount += 1;
  if (state.emptyCount < CATALOG_FALLBACK_EMPTY_THRESHOLD) return;

  // 触发前复位连续计数，避免后续采样持续刷屏触发兜底回调
  state.emptyCount = 0;
  if (typeof onCatalogFallbackNeeded !== 'function') return;
  try {
    const fallbackRaw = await onCatalogFallbackNeeded({ dataDir, appDataDir, now });
    const fallbackModels = extractModelCatalogFromJson(fallbackRaw, {
      isThirdPartyFn: isThirdPartyModel,
      builtinCatalog: MODEL_CATALOG
    });
    if (fallbackModels.length > 0 && observation) {
      withCurrentObservation(resolvePluginDataDir({ dataDir, appDataDir }), observation, () => maybeUpdateModelCatalog(fallbackModels, {
        dataDir,
        appDataDir,
        accountKey, source: 'redux',
        now,
        builtinCatalog: MODEL_CATALOG,
        isThirdPartyFn: isThirdPartyModel
      }));
    }
  } catch {
    // Fail-Open：兜底采样失败时保持内置目录
  }
}

export function normalizeAccountEmail(raw) {
  if (typeof raw !== 'string' || detectCredentialLabel(raw)) return '';
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || /\s/.test(cleaned)) return '';
  const atIdx = cleaned.indexOf('@');
  if (atIdx <= 0 || atIdx >= cleaned.length - 1) return '';
  return cleaned;
}

function normalizeAccountScope(raw) {
  if (detectCredentialLabel(raw)) return '';
  const email = normalizeAccountEmail(raw);
  if (email) return email;
  const cleaned = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return cleaned || 'tiangong';
}

function extractRecordAccountScope(recordId) {
  if (typeof recordId !== 'string') return '';
  const idx = recordId.indexOf('::');
  return idx > 0 ? recordId.slice(0, idx).toLowerCase() : '';
}

/**
 * 从 GetUserStatus / RetrieveUserQuotaSummary 响应体中提取当前登录账号邮箱
 */
export function parseUserStatusAccountEmail(body) {
  if (!body || typeof body !== 'object') return '';
  const candidates = [
    body?.userStatus?.email,
    body?.userStatus?.userInfo?.email,
    body?.userStatus?.accountEmail,
    body?.response?.email,
    body?.response?.accountEmail,
    body?.email,
    body?.accountEmail
  ];
  for (const cand of candidates) {
    const email = normalizeAccountEmail(cand);
    if (email) return email;
  }
  return '';
}

/**
 * 获取多账号时间轴落盘路径（与 quota-samples.json 同目录）
 */
export function getAccountTimelinePath({ quotaSamplesPath, dataDir, appDataDir } = {}) {
  const samplesPath = quotaSamplesPath || getDefaultQuotaSamplesPath({ dataDir, appDataDir });
  if (!samplesPath) return '';
  return join(dirname(samplesPath), 'account-timeline.json');
}

function collapseTimelineEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const sorted = entries
    .map((e) => ({ email: normalizeAccountEmail(e?.email), sinceMs: Number(e?.sinceMs) }))
    .filter((e) => e.email && Number.isFinite(e.sinceMs) && e.sinceMs >= 0)
    .sort((a, b) => a.sinceMs - b.sinceMs);
  const out = [];
  for (const item of sorted) {
    if (out.length === 0 || out[out.length - 1].email !== item.email) {
      out.push(item);
    }
  }
  return out.slice(-MAX_TIMELINE_ENTRIES);
}

/**
 * 读取多账号切换时间轴（优先读 SQLite 存储，未建库或显式指定自定义 JSON 路径时回退 account-timeline.json）
 */
export function readAccountTimeline({ quotaSamplesPath, dataDir, appDataDir } = {}) {
  if (!quotaSamplesPath) {
    const fromDb = readAccountTimelineFromStore({ dataDir, appDataDir });
    if (Array.isArray(fromDb)) return fromDb;
  }
  const filePath = getAccountTimelinePath({ quotaSamplesPath, dataDir, appDataDir });
  if (!filePath || !existsSync(filePath)) return [];
  try {
    const raw = readFileSyncWithRetry(filePath);
    if (raw === null) return [];
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    return collapseTimelineEntries(parsed);
  } catch {
    return [];
  }
}

/**
 * 记录活跃账号切换时间点（默认写入 db/quota.db，显式指定 quotaSamplesPath 时写自定义路径旁 account-timeline.json）
 * - 首个唯一账号写入 sinceMs=0，确保单账号升级后可归因历史本地请求
 * - 切至第二账号时写入 sinceMs=now，自动将切号前后本地请求严格隔离
 */
export function recordAccountSwitch(
  email,
  { quotaSamplesPath, dataDir, appDataDir, now = Date.now(), knownAccountCount = 0 } = {}
) {
  const norm = normalizeAccountEmail(email);
  if (!norm) {
    return readAccountTimeline({ quotaSamplesPath, dataDir, appDataDir });
  }
  if (!quotaSamplesPath) {
    try {
      return recordAccountSwitchInStore(norm, { dataDir, appDataDir, now, knownAccountCount });
    } catch {
      // Fail-Open：回退至文件模式
    }
  }
  const filePath = getAccountTimelinePath({ quotaSamplesPath, dataDir, appDataDir });
  if (!filePath) {
    return readAccountTimeline({ quotaSamplesPath, dataDir, appDataDir });
  }
  return withFileLockSync(`${filePath}.lock`, () => {
    let timeline = [];
    try {
      const raw = readFileSyncWithRetry(filePath);
      if (raw !== null) {
        timeline = collapseTimelineEntries(JSON.parse(raw.replace(/^\uFEFF/, '')));
      }
    } catch {
      timeline = [];
    }
    const ts = Number.isFinite(Number(now)) ? Math.round(Number(now)) : Date.now();
    if (timeline.length === 0) {
      timeline.push({ email: norm, sinceMs: Number(knownAccountCount) > 1 ? ts : 0 });
      atomicWriteFileSync(filePath, JSON.stringify(timeline, null, 2) + '\n');
      return timeline.slice();
    }
    const last = timeline[timeline.length - 1];
    if (last.email === norm) {
      return timeline.slice();
    }
    const sinceMs = ts > last.sinceMs ? ts : last.sinceMs + 1;
    timeline.push({ email: norm, sinceMs });
    if (timeline.length > MAX_TIMELINE_ENTRIES) {
      timeline = timeline.slice(-MAX_TIMELINE_ENTRIES);
    }
    atomicWriteFileSync(filePath, JSON.stringify(timeline, null, 2) + '\n');
    return timeline.slice();
  });
}

/**
 * 按账号切换时间轴解析指定毫秒时间戳对应的活跃登录邮箱
 */
export function resolveEmailAtTimestamp(timeline, timestampMs) {
  if (!Array.isArray(timeline) || timeline.length === 0 || !Number.isFinite(Number(timestampMs))) {
    return '';
  }
  const ts = Number(timestampMs);
  for (let i = timeline.length - 1; i >= 0; i--) {
    if (ts >= timeline[i].sinceMs) {
      return timeline[i].email;
    }
  }
  return '';
}

function getPoolKeyForBucket(bucketId) {
  const lower = String(bucketId || '').toLowerCase();
  if (lower.startsWith('gemini-')) return 'gemini';
  if (lower.startsWith('3p-')) return '3p';
  return '';
}

function getMaxCheckpointsForRecord(windowName, bucketId = '') {
  return getWindowDurationMs(windowName, bucketId) === SEVEN_DAYS_MS
    ? MAX_CHECKPOINTS_WEEKLY
    : MAX_CHECKPOINTS_5H;
}

/**
 * 校验并标准化 Antigravity Language Server 本机环回地址（防 SSRF / 畸形环境变量）
 */
export function resolveSafeLsOrigin(rawAddress = DEFAULT_LS_ADDRESS) {
  const trimmed = String(rawAddress || '').trim() || DEFAULT_LS_ADDRESS;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) return null;
  const portNum = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
  return `${parsed.protocol}//${parsed.host}`;
}

function parseResetTimeMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw > 1e12 ? Math.round(raw) : Math.round(raw * 1000);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return 0;
}

/**
 * 解析 remainingFraction：
 * - 越界或类型错误都是未知，不能钳成满额或耗尽
 * - Protobuf3 protojson 在数值为 0 时常省略该字段：若存在未来有效 resetTime，说明该窗口已耗尽（0%）
 */
function parseRemainingFraction(rawFraction, resetTimeMs, now) {
  if (rawFraction === undefined && resetTimeMs > now) return 0;
  return Number.isFinite(rawFraction) && rawFraction >= 0 && rawFraction <= 1 ? rawFraction : null;
}

function classifyBucketKey(bucket, groupDisplayName = '') {
  const bucketId = String(bucket?.bucketId || '').trim().toLowerCase();
  if (bucketId === 'gemini-5h' || bucketId === 'gemini-weekly' || bucketId === '3p-5h' || bucketId === '3p-weekly') {
    return bucketId;
  }

  const win = String(bucket?.window || '').trim().toLowerCase();
  const groupText = String(groupDisplayName || '').toLowerCase();
  const combined = `${bucketId} ${groupText}`;

  const isThirdParty = /\b3p\b|claude|gpt|openai/.test(combined);
  const isGemini = !isThirdParty && (combined.includes('gemini') || combined.includes('orchestrator'));

  const pool = isGemini ? 'gemini' : (isThirdParty ? '3p' : '');
  if (!pool) return '';

  if (win === '5h' || bucketId.endsWith('-5h') || /five[-_\s]?hour|5[-_\s]?h/.test(`${bucketId} ${bucket?.displayName || ''}`.toLowerCase())) {
    return `${pool}-5h`;
  }
  if (win === 'weekly' || bucketId.endsWith('-weekly') || /week/.test(`${bucketId} ${bucket?.displayName || ''}`.toLowerCase())) {
    return `${pool}-weekly`;
  }
  return '';
}

/**
 * 解析 RetrieveUserQuotaSummary 响应体为规范化额度桶列表
 */
export function parseQuotaSummaryResponse(body, { now = Date.now(), accountEmail = '' } = {}) {
  const groups = Array.isArray(body?.response?.groups)
    ? body.response.groups
    : (Array.isArray(body?.groups) ? body.groups : []);
  if (groups.length === 0) return [];

  const scope = normalizeAccountScope(accountEmail);
  if (!scope) return [];
  const byKey = new Map();
  for (const group of groups) {
    if (!group || typeof group !== 'object') continue;
    const groupName = String(group.displayName || '').trim();
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== 'object') continue;
      const bucketKey = classifyBucketKey(bucket, groupName);
      if (!bucketKey) continue;

      const resetTimeMs = parseResetTimeMs(bucket.resetTime);
      const fraction = parseRemainingFraction(bucket.remainingFraction, resetTimeMs, now);
      // Gemini 的坏样本也须传到写入端，使本轮未知窗口不再借用上一轮的余额。
      if (fraction === null && !bucketKey.startsWith('gemini-')) continue;

      const windowName = bucketKey.endsWith('-weekly') ? 'weekly' : '5h';
      const nextItem = {
        id: `${scope}::${bucketKey}`,
        bucketId: bucketKey,
        group: redactCredentialText(groupName) || (bucketKey.startsWith('gemini-') ? 'Gemini Models' : 'Third-Party Models'),
        window: windowName,
        fraction,
        resetTimeMs,
        atMs: now
      };

      const existing = byKey.get(bucketKey);
      if (!existing || fraction === null || (existing.fraction !== null && fraction < existing.fraction)) {
        byKey.set(bucketKey, nextItem);
      }
    }
  }

  return Array.from(byKey.values());
}

const UNAVAILABLE_STATUS_RE =
  /(?:^|[\s_-])(?:locked|tier[-_]?locked|unavailable|disabled|excluded|not[-_]?included|requires[-_]?upgrade|upgrade[-_]?required|needs[-_]?upgrade|upgrade)(?:$|[\s_-])/;
const NO_UPGRADE_STATUS_RE = /(?:^|[\s_-])no[-_]?upgrade(?:$|[\s_-])/;

function isUnavailableStatusString(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim().toLowerCase();
  if (!s || NO_UPGRADE_STATUS_RE.test(s)) return false;
  return UNAVAILABLE_STATUS_RE.test(s);
}

function isUnavailableModelConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return true;
  if (
    cfg.disabled === true ||
    cfg.isDisabled === true ||
    cfg.enabled === false ||
    cfg.locked === true ||
    cfg.isLocked === true ||
    cfg.tierLocked === true ||
    cfg.requiresUpgrade === true ||
    cfg.upgradeRequired === true ||
    cfg.needsUpgrade === true ||
    cfg.isUpgradeRequired === true ||
    cfg.available === false ||
    cfg.isAvailable === false ||
    cfg.isAccessible === false ||
    cfg.includedInPlan === false ||
    cfg.inCurrentPlan === false
  ) {
    return true;
  }
  const qi = cfg.quotaInfo && typeof cfg.quotaInfo === 'object' ? cfg.quotaInfo : null;
  if (qi) {
    if (
      qi.disabled === true ||
      qi.isDisabled === true ||
      qi.locked === true ||
      qi.isLocked === true ||
      qi.available === false ||
      qi.isAvailable === false ||
      qi.requiresUpgrade === true ||
      qi.upgradeRequired === true
    ) {
      return true;
    }
  }
  const statusFields = [
    cfg.accessStatus,
    cfg.availability,
    cfg.planStatus,
    qi?.accessStatus,
    qi?.availability,
    qi?.planStatus
  ];
  for (const field of statusFields) {
    if (isUnavailableStatusString(field)) {
      return true;
    }
  }
  return false;
}

/**
 * 降级解析 GetUserStatus 中的 clientModelConfigs，提取 Gemini 窗口剩余比例
 * - 跳过当前订阅套餐未包含或已禁用/锁定的升级提示模型（适配 Antigravity v2.37.0+ 模型分组）
 * - 同一窗口内优先采信服务端显式返回 remainingFraction 的候选；仅当全部候选均省略 remainingFraction 且存在未来 resetTime 时，才按 Protobuf3 零值省略识别为 0%
 */
export function parseUserStatusFallbackResponse(body, { now = Date.now(), accountEmail = '' } = {}) {
  const configs = body?.userStatus?.cascadeModelConfigData?.clientModelConfigs;
  if (!Array.isArray(configs) || configs.length === 0) return [];

  const scope = normalizeAccountScope(accountEmail);
  if (!scope) return [];
  let worstExplicit5h = null;
  let worstInferred5h = null;
  let worstExplicitWeekly = null;
  let worstInferredWeekly = null;

  for (const cfg of configs) {
    if (!cfg || typeof cfg !== 'object') continue;
    if (isUnavailableModelConfig(cfg)) continue;
    const label = String(cfg.label || '');
    const modelId = String(cfg.modelId || cfg.modelOrAlias?.model || '');
    const combined = `${label} ${modelId}`.toLowerCase();
    if (/claude|gpt|openai|opus|sonnet|haiku/.test(combined)) continue;
    if (!/gemini|orchestrator/.test(combined)) continue;

    const qi = cfg.quotaInfo;
    if (!qi || typeof qi !== 'object') continue;
    const resetTimeMs = parseResetTimeMs(qi.resetTime);
    const hasExplicitFraction = qi.remainingFraction !== undefined;
    const fraction = parseRemainingFraction(qi.remainingFraction, resetTimeMs, now);
    if (fraction === null && !hasExplicitFraction) continue;

    // 距重置超过 24 小时归入周限额，否则归入 5h 窗口
    const isWeekly = resetTimeMs > 0 && (resetTimeMs - now) > 24 * 3600 * 1000;
    const bucketKey = isWeekly ? 'gemini-weekly' : 'gemini-5h';
    const candidate = {
      id: `${scope}::${bucketKey}`,
      bucketId: bucketKey,
      group: 'Gemini Models',
      window: isWeekly ? 'weekly' : '5h',
      fraction,
      resetTimeMs,
      atMs: now
    };

    if (isWeekly) {
      if (hasExplicitFraction) {
        if (!worstExplicitWeekly || fraction === null || fraction < worstExplicitWeekly.fraction) worstExplicitWeekly = candidate;
      } else if (!worstInferredWeekly || candidate.fraction < worstInferredWeekly.fraction) {
        worstInferredWeekly = candidate;
      }
    } else if (hasExplicitFraction) {
      if (!worstExplicit5h || fraction === null || fraction < worstExplicit5h.fraction) worstExplicit5h = candidate;
    } else if (!worstInferred5h || candidate.fraction < worstInferred5h.fraction) {
      worstInferred5h = candidate;
    }
  }

  const worst5h = worstExplicit5h || worstInferred5h;
  const worstWeekly = worstExplicitWeekly || worstInferredWeekly;
  return [worst5h, worstWeekly].filter(Boolean);
}

async function callLsJsonRpc(origin, methodName, csrfToken, { fetcher, timeoutMs }) {
  const res = await fetcher(`${origin}${LS_SERVICE_PREFIX}/${methodName}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-codeium-csrf-token': csrfToken
    },
    body: '{}',
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!res?.ok) {
    return { ok: false, status: Number(res?.status || 0), data: null };
  }
  try {
    const data = await res.json();
    return { ok: true, status: Number(res.status || 200), data };
  } catch {
    return { ok: false, status: Number(res.status || 200), data: null };
  }
}

/**
 * 从本机 Antigravity Language Server 采集实时配额桶（主走 RetrieveUserQuotaSummary，失败自动降级 GetUserStatus）
 * - 同步从 GetUserStatus 响应提取合规 Gemini 模型并按需原子更新动态模型目录缓存
 */
export async function fetchQuotaBucketsFromLs({
  lsAddress,
  csrfToken,
  accountEmail = '',
  resolveAccountEmail = false,
  resolveByokState = resolveAccountEmail,
  fallbackAccountEmail = '',
  dataDir,
  appDataDir,
  persistCatalog,
  startedNs = process.hrtime.bigint(),
  onCatalogFallbackNeeded = null,
  catalogTracker = null,
  env = process.env,
  fetcher = globalThis.fetch,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  now = Date.now()
} = {}) {
  const token = String(csrfToken ?? env?.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
  if (!token) {
    return { ok: false, skipped: true, reason: 'missing_csrf_token', source: '', accountEmail: '', byokDetected: false, byokActive: false, buckets: [] };
  }
  const rawAddr = lsAddress ?? env?.ANTIGRAVITY_LS_ADDRESS ?? DEFAULT_LS_ADDRESS;
  const origin = resolveSafeLsOrigin(rawAddr);
  if (!origin) {
    return { ok: false, skipped: true, reason: 'invalid_ls_address', source: '', accountEmail: '', byokDetected: false, byokActive: false, buckets: [] };
  }
  if (typeof fetcher !== 'function') {
    return { ok: false, skipped: true, reason: 'missing_fetcher', source: '', accountEmail: '', byokDetected: false, byokActive: false, buckets: [] };
  }

  const effectiveTimeout = Math.max(500, Math.min(30000, Number(timeoutMs) || DEFAULT_FETCH_TIMEOUT_MS));
  const explicitEmail = normalizeAccountEmail(accountEmail);
  const fallbackEmail = normalizeAccountEmail(fallbackAccountEmail);
  let observedEmail = explicitEmail;
  const shouldPersistCatalog = persistCatalog ?? hasExplicitCatalogDataTarget({ dataDir, appDataDir });
  const dir = resolvePluginDataDir({ dataDir, appDataDir });
  let observation;
  const observe = email => {
    if (shouldPersistCatalog) observation = observeModelAccount(dir, email, now, startedNs);
    return observation;
  };
  let userStatusResponded = false;
  let extractedCount = 0;
  let result = null;

  try {
    const summaryRes = await callLsJsonRpc(origin, 'RetrieveUserQuotaSummary', token, {
      fetcher,
      timeoutMs: effectiveTimeout
    });
    if (summaryRes.ok && summaryRes.data) {
      let resolvedEmail = explicitEmail || parseUserStatusAccountEmail(summaryRes.data);
      let byokFlag = parseUserStatusByokFlag(summaryRes.data);
      const needUserStatus = Boolean(
        (!resolvedEmail && resolveAccountEmail) ||
        (!byokFlag.detected && resolveByokState)
      );
      if (needUserStatus) {
        try {
          const userStatusRes = await callLsJsonRpc(origin, 'GetUserStatus', token, {
            fetcher,
            timeoutMs: Math.min(effectiveTimeout, 3000)
          });
          if (userStatusRes.ok && userStatusRes.data) {
            userStatusResponded = true;
            extractedCount += syncModelCatalogFromUserStatus(userStatusRes.data, {
              dataDir,
              appDataDir,
              now,
              observation: observe(parseUserStatusAccountEmail(userStatusRes.data) || resolvedEmail)
            });
            if (!resolvedEmail && resolveAccountEmail) {
              resolvedEmail = parseUserStatusAccountEmail(userStatusRes.data);
            }
            const parsedFlag = parseUserStatusByokFlag(userStatusRes.data);
            if (parsedFlag.detected) {
              byokFlag = parsedFlag;
            }
          }
        } catch {
          // 账号邮箱与 BYOK 辅助查询失败时回退上次已知状态
        }
      }
      observedEmail = resolvedEmail || observedEmail;
      if (!resolvedEmail && resolveAccountEmail) resolvedEmail = fallbackEmail;
      const buckets = parseQuotaSummaryResponse(summaryRes.data, { now, accountEmail: resolvedEmail });
      const hasGemini = buckets.some((b) => b.bucketId === 'gemini-5h' || b.bucketId === 'gemini-weekly');
      if (hasGemini) {
        result = {
          ok: true,
          skipped: false,
          reason: '',
          source: 'RetrieveUserQuotaSummary',
          accountEmail: resolvedEmail,
          byokDetected: Boolean(byokFlag.detected),
          byokActive: Boolean(byokFlag.active),
          buckets
        };
      }
    }
  } catch {
    // 主端点网络/超时异常时继续尝试 GetUserStatus 降级兜底
  }

  if (!result) {
    try {
      const statusRes = await callLsJsonRpc(origin, 'GetUserStatus', token, {
        fetcher,
        timeoutMs: effectiveTimeout
      });
      if (statusRes.ok && statusRes.data) {
        userStatusResponded = true;
        extractedCount += syncModelCatalogFromUserStatus(statusRes.data, {
          dataDir,
          appDataDir,
          now,
          observation: observe(parseUserStatusAccountEmail(statusRes.data) || explicitEmail)
        });
        const detectedEmail = resolveAccountEmail ? parseUserStatusAccountEmail(statusRes.data) : '';
        observedEmail = explicitEmail || detectedEmail || observedEmail;
        const resolvedEmail = explicitEmail || detectedEmail || (resolveAccountEmail ? fallbackEmail : '');
        const byokFlag = parseUserStatusByokFlag(statusRes.data);
        const buckets = parseUserStatusFallbackResponse(statusRes.data, { now, accountEmail: resolvedEmail });
        if (buckets.length > 0) {
          result = {
            ok: true,
            skipped: false,
            reason: '',
            source: 'GetUserStatus',
            accountEmail: resolvedEmail,
            byokDetected: Boolean(byokFlag.detected),
            byokActive: Boolean(byokFlag.active),
            buckets
          };
        }
      }
      if (!result) {
        result = {
          ok: false,
          skipped: false,
          reason: statusRes.status ? `ls_http_${statusRes.status}` : 'empty_quota_response',
          source: '',
          accountEmail: '',
          byokDetected: false,
          byokActive: false,
          buckets: []
        };
      }
    } catch (err) {
      result = {
        ok: false,
        skipped: false,
        reason: redactCredentialText(err?.name === 'TimeoutError' ? 'timeout' : (err?.message || 'fetch_failed')).slice(0, 120),
        source: '',
        accountEmail: '',
        byokDetected: false,
        byokActive: false,
        buckets: []
      };
    }
  }

  if (!userStatusResponded) observe(observedEmail);
  await finalizeCatalogExtractionObservation({
    extractedCount,
    lsResponded: userStatusResponded,
    dataDir,
    appDataDir,
    now,
    observation,
    onCatalogFallbackNeeded,
    catalogTracker
  });
  // 端点未给额度时仍可能明确回报已切号。不能用回退邮箱推断发生了切换。
  if (!result.ok) result.accountEmail = observedEmail;
  return result;
}

/**
 * 创建增量本地可见消费观察器：基于 conversations/*.db 的水位指纹缓存，按毫秒区间统计各池可见开销
 * - 仅重读自上次刷新后水位变化过的会话数据库，稳态单次刷新耗时毫秒级
 * - 全链路 Fail-Open，目录缺失或单库损坏绝不中断额度采样
 */
export function createLocalUsageObserver({
  dataDir,
  appDataDir,
  getPricingRates = null,
  maxCachedConvs = MAX_OBSERVER_CACHED_CONVS,
  maxScanFiles = MAX_OBSERVER_SCAN_FILES
} = {}) {
  const convCache = new Map();
  let lastRefreshMs = 0;
  let lastPricingKey = '';
  let lastMinWindowStartMs = Infinity;
  const cachePath = dataDir && join(dataDir, 'usage-observer.cache');
  let restored = false;

  function resolveCurrentRates() {
    if (typeof getPricingRates === 'function') {
      try {
        const list = getPricingRates();
        if (Array.isArray(list)) return list;
      } catch {
        // 忽略外部价目表回调异常
      }
    }
    return getRuntimePricingRates();
  }

  function refresh(now = Date.now(), minWindowStartMs = now - RHYTHM_LOOKBACK_MS - 3600 * 1000) {
    const safeMinMs = Number.isFinite(minWindowStartMs) ? minWindowStartMs : now - RHYTHM_LOOKBACK_MS;
    const convDir = join(getAntigravityRoot(appDataDir), 'conversations');
    if (!existsSync(convDir)) {
      convCache.clear();
      lastRefreshMs = now;
      return;
    }

    const activeRates = resolveCurrentRates();
    const pricingKey = digest(activeRates);
    const source = digest([convDir, pricingKey, maxScanFiles, maxCachedConvs]);
    if (cachePath && !restored) {
      restored = true;
      const saved = readDerived(cachePath);
      if (saved?.source === source && saved.minMs <= safeMinMs && Array.isArray(saved.rows)) {
        for (const [id, row] of saved.rows) convCache.set(id, row);
        lastMinWindowStartMs = saved.minMs;
        lastPricingKey = pricingKey;
      }
    }
    let dirty = false;
    if (pricingKey !== lastPricingKey || safeMinMs < lastMinWindowStartMs) {
      dirty = true;
      convCache.clear();
      lastPricingKey = pricingKey;
    }
    lastMinWindowStartMs = safeMinMs;

    let names;
    try {
      names = readdirSync(convDir);
    } catch {
      return;
    }

    const candidates = [];
    for (const name of names) {
      if (!name.endsWith('.db')) continue;
      const fullPath = join(convDir, name);
      const wm = statSqliteWatermark(fullPath);
      if (!wm || wm.mtimeMs < safeMinMs) continue;
      candidates.push({
        convId: name.slice(0, -3),
        fingerprint: wm.fingerprint,
        mtimeMs: wm.mtimeMs
      });
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const activeSlice = candidates.slice(0, Math.max(1, maxScanFiles));
    const activeSet = new Set();

    for (const item of activeSlice) {
      activeSet.add(item.convId);
      const cached = convCache.get(item.convId);
      if (cached && cached.fingerprint === item.fingerprint) {
        continue;
      }
      try {
        dirty = true;
        convCache.delete(item.convId);
        let complete = true;
        const forkInfo = readConversationForkInfo(item.convId, { appDataDir, onIncomplete: () => { complete = false; } });
        if (!complete) continue;
        const gens = readConversationGenerations(item.convId, { appDataDir });
        if (!Array.isArray(gens) || gens.length === 0) {
          // 空库也可能是暂时读取失败，下轮重试。
          continue;
        }
        const steps = readConversationSteps(item.convId, { appDataDir });
        if (!steps?.length) continue;
        const stepTs = new Map();
        if (Array.isArray(steps)) {
          for (const s of steps) {
            if (s && Number.isFinite(s.timestampMs) && s.timestampMs > 0) {
              stepTs.set(s.idx, s.timestampMs);
            }
          }
        }

        const entries = [];
        let lastKnownMs = 0;
        for (const g of gens) {
          let ts = 0;
          if (Array.isArray(g.stepIndices) && g.stepIndices.length > 0) {
            for (let k = g.stepIndices.length - 1; k >= 0; k--) {
              const matched = stepTs.get(g.stepIndices[k]);
              if (matched) {
                ts = matched;
                break;
              }
            }
          }
          if (!ts) ts = lastKnownMs;
          if (ts) lastKnownMs = ts;
          // 分叉前从父会话原样复制的历史调用不计入本机消费校准与作息统计，防双倍记账
          if (forkInfo.isForked && isInheritedGeneration(g, forkInfo, { rowTs: ts })) continue;
          if (!ts || ts < safeMinMs) continue;

          const model = g.normalizedModel || normalizeModelId(g.modelName || '') || '';
          const pool = isThirdPartyModel(model) ? '3p' : 'gemini';
          const uncached = Math.max(0, Number(g.inputTokens || 0));
          const cachedTok = Math.max(0, Number(g.cacheReadTokens || 0));
          const outTok = Math.max(0, Number(g.outputTokens || 0));
          const tokens = uncached + cachedTok + outTok;
          const knownPricing = hasKnownModelPricing(model, { rates: activeRates });
          const reqDate = new Date(ts).toISOString().slice(0, 10);
          const cost = knownPricing
            ? estimateUsageCostUsd({
              inputTokens: uncached,
              cacheReadTokens: cachedTok,
              outputTokens: outTok,
              model,
              rates: activeRates,
              date: reqDate
            }).totalUsd
            : null;

          entries.push({
            ts,
            pool,
            cost,
            tokens,
            unpriced: cost === null ? 1 : 0
          });
        }
        convCache.set(item.convId, { fingerprint: item.fingerprint, mtimeMs: item.mtimeMs, entries });
      } catch {
        // 单库读取失败直接跳过，保持 Fail-Open
      }
    }

    // 清理滑出窗口或超出容量上限的旧缓存
    for (const [cid, entry] of convCache.entries()) {
      if (!activeSet.has(cid) || entry.mtimeMs < safeMinMs) {
        dirty = true;
        convCache.delete(cid);
      }
    }
    if (convCache.size > maxCachedConvs) {
      const sorted = Array.from(convCache.entries()).sort((a, b) => b[1].mtimeMs - a[1].mtimeMs);
      convCache.clear();
      for (const [cid, entry] of sorted.slice(0, maxCachedConvs)) {
        convCache.set(cid, entry);
      }
    }
    if (cachePath && dirty) {
      writeDerived(cachePath, { source, minMs: safeMinMs, rows: [...convCache].filter(([, row]) => row.entries.length) });
    }
    lastRefreshMs = now;
  }

  function measureRange(poolKey, startMs, endMs, { accountEmail = '', timeline = null, byokTimeline = null } = {}) {
    let observedCost = 0;
    let observedTokens = 0;
    let observedRequests = 0;
    let unpricedRequests = 0;
    let byokExcludedRequests = 0;
    let byokExcludedCost = 0;
    const matchedTimestamps = [];
    if (!poolKey || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      return {
        observedCost: 0,
        observedTokens: 0,
        observedRequests: 0,
        unpricedRequests: 0,
        activeMs: 0,
        hasByokOverlap: false,
        byokExcludedRequests: 0,
        byokExcludedCost: 0
      };
    }
    const normEmail = normalizeAccountEmail(accountEmail);
    const safeTimeline = Array.isArray(timeline) ? timeline : [];
    const safeByokTimeline = Array.isArray(byokTimeline) ? byokTimeline : [];
    const isolateByok = poolKey === 'gemini' && safeByokTimeline.length > 0;
    const distinctEmails = new Set(safeTimeline.map((t) => t.email));
    const isolateByAccount = Boolean(
      normEmail &&
      safeTimeline.length > 0 &&
      (distinctEmails.size > 1 || safeTimeline[0].sinceMs > 0)
    );

    for (const cached of convCache.values()) {
      for (const e of cached.entries) {
        if (e.pool !== poolKey) continue;
        if (e.ts <= startMs || e.ts > endMs) continue;
        if (isolateByAccount && resolveEmailAtTimestamp(safeTimeline, e.ts) !== normEmail) {
          continue;
        }
        // 个人 Gemini API Key（BYOK）生效期间的自付消费自动从订阅额度校准中隔离
        if (isolateByok && isTimestampInByokRange(safeByokTimeline, e.ts)) {
          byokExcludedRequests += 1;
          if (e.cost !== null) {
            byokExcludedCost += e.cost;
          }
          continue;
        }
        matchedTimestamps.push(e.ts);
        observedTokens += e.tokens;
        observedRequests += 1;
        if (e.cost === null) {
          unpricedRequests += 1;
        } else {
          observedCost += e.cost;
        }
      }
    }
    const activeMs = computeActiveDurationMsFromTimestamps(matchedTimestamps, {
      maxDurationMs: Math.max(0, endMs - startMs)
    });
    const hasByokOverlap = Boolean(
      isolateByok && (byokExcludedRequests > 0 || hasByokOverlapInRange(safeByokTimeline, startMs, endMs))
    );
    return {
      observedCost: roundNum(observedCost, 6),
      observedTokens: Math.round(observedTokens),
      observedRequests,
      unpricedRequests,
      activeMs,
      hasByokOverlap,
      byokExcludedRequests,
      byokExcludedCost: roundNum(byokExcludedCost, 6)
    };
  }

  function measureDailyRhythm(poolKey, { accountEmail = '', timeline = null, byokTimeline = null, now = Date.now(), windowDays = DAILY_RHYTHM_WINDOW_DAYS } = {}) {
    const normEmail = normalizeAccountEmail(accountEmail);
    const safeTimeline = Array.isArray(timeline) ? timeline : [];
    const safeByokTimeline = Array.isArray(byokTimeline) ? byokTimeline : [];
    const distinctEmails = new Set(safeTimeline.map((t) => t.email));
    const isolateByAccount = Boolean(
      normEmail &&
      safeTimeline.length > 0 &&
      (distinctEmails.size > 1 || safeTimeline[0].sinceMs > 0)
    );

    const matchedTimestamps = [];
    for (const cached of convCache.values()) {
      for (const e of cached.entries) {
        if (poolKey && poolKey !== 'all' && e.pool !== poolKey) continue;
        if (isolateByAccount && resolveEmailAtTimestamp(safeTimeline, e.ts) !== normEmail) {
          continue;
        }
        if (e.pool === 'gemini' && safeByokTimeline.length > 0 && isTimestampInByokRange(safeByokTimeline, e.ts)) {
          continue;
        }
        matchedTimestamps.push(e.ts);
      }
    }
    return computeDailyActiveRhythm(matchedTimestamps, { now, windowDays });
  }

  return {
    refresh,
    measureRange,
    measureDailyRhythm,
    getLastRefreshMs: () => lastRefreshMs,
    getCachedCount: () => convCache.size
  };
}

function buildCheckpoint(atMs, fraction, obs) {
  const cp = { atMs, fraction };
  if (obs) {
    cp.observedCost = obs.observedCost;
    cp.observedTokens = obs.observedTokens;
    cp.observedRequests = obs.observedRequests;
    if (obs.unpricedRequests > 0) {
      cp.unpricedRequests = obs.unpricedRequests;
    }
  }
  return cp;
}











function isSameCycleRecord(prevRecord, nextBucket) {
  if (!prevRecord || prevRecord.id !== nextBucket.id) return false;
  const prevReset = Number(prevRecord.resetTimeMs || 0);
  const nextReset = Number(nextBucket.resetTimeMs || 0);
  if (prevReset > 0 && nextReset > 0) {
    if (Math.abs(prevReset - nextReset) <= RESET_TIME_TOLERANCE_MS) {
      return true;
    }
    // 100% 未使用空转窗口的 resetTimeMs 会随时间向前滑动：原地续接为同一活跃记录，避免每数分钟归档空转幽灵
    if (
      prevRecord.active === true &&
      isIdleQuotaCycle(prevRecord) &&
      nextReset >= prevReset - RESET_TIME_TOLERANCE_MS
    ) {
      return true;
    }
    return false;
  }
  if (prevReset === 0 && nextReset === 0) {
    const cps = Array.isArray(prevRecord.checkpoints) ? prevRecord.checkpoints : [];
    const lastFrac = cps.length > 0 ? Number(cps[cps.length - 1]?.fraction) : NaN;
    if (!Number.isFinite(lastFrac)) return false;
    return nextBucket.fraction <= lastFrac + 0.05;
  }
  // 原先满额未分配 resetTimeMs（0），刚开始消耗或滑动时平滑升级为同一周期，避免留下空记录（限定同窗口时间范围内）
  if (prevReset === 0 && nextReset > 0) {
    const cps = Array.isArray(prevRecord.checkpoints) ? prevRecord.checkpoints : [];
    const windowMs = getWindowDurationMs(prevRecord.window, prevRecord.bucketId || prevRecord.id);
    const prevAt = Number(prevRecord.lastAt || 0);
    const withinWindow = prevAt <= 0 || Math.abs(nextReset - prevAt) <= windowMs + 3600 * 1000;
    return withinWindow && cps.length > 0 && cps.every((cp) => Number(cp?.fraction) >= 0.9999);
  }
  return false;
}

function computeCycleStartMs(nextBucket, records, now) {
  const windowMs = getWindowDurationMs(nextBucket.window, nextBucket.bucketId);
  const resetTimeMs = Number(nextBucket.resetTimeMs || 0);
  let cycleStartMs = resetTimeMs > 0 ? resetTimeMs - windowMs : now - windowMs;

  if (resetTimeMs > 0) {
    const prevCandidates = records
      .filter((s) => (
        s &&
        s.id === nextBucket.id &&
        Number(s.resetTimeMs || 0) > cycleStartMs &&
        Number(s.resetTimeMs || 0) < resetTimeMs - RESET_TIME_TOLERANCE_MS
      ))
      .sort((a, b) => Number(b.resetTimeMs || 0) - Number(a.resetTimeMs || 0));
    const previous = prevCandidates[0];
    if (previous) {
      const prevReset = Number(previous.resetTimeMs || 0);
      const prevLastAt = Number(previous.lastAt || 0);
      const boundary = prevLastAt > 0 ? Math.min(prevReset, prevLastAt) : prevReset;
      if (boundary > cycleStartMs) {
        cycleStartMs = boundary;
      }
    }
  }
  return Math.max(0, Math.round(cycleStartMs));
}

function pruneCheckpoints(checkpoints, maxCount) {
  if (checkpoints.length <= maxCount) return checkpoints;
  if (maxCount <= 1) return checkpoints.slice(-1);
  // 保留周期首点作为起始锚点 + 最近 maxCount - 1 个最新变化点
  return [checkpoints[0], ...checkpoints.slice(-(maxCount - 1))];
}

function dedupeFlatCheckpoints(checkpoints) {
  if (!Array.isArray(checkpoints) || checkpoints.length <= 1) return checkpoints;
  const out = [checkpoints[0]];
  for (let i = 1; i < checkpoints.length; i++) {
    const cur = checkpoints[i];
    const prev = out[out.length - 1];
    const sameFrac = Math.abs(Number(cur.fraction) - Number(prev.fraction)) < 1e-9;
    if (sameFrac) {
      // 若旧版未带观测数据的平直点后面紧跟带观测数据的同值点，用后者替换；否则丢弃冗余心跳点
      if (!hasCheckpointObservation(prev) && hasCheckpointObservation(cur)) {
        out[out.length - 1] = cur;
      }
      continue;
    }
    out.push(cur);
  }
  return out;
}

// 保留上次成功采样的原始值。不能拿热库的稀疏末点替代更晚的实时余额，
// 也不能让连续缺报刷新原采样时刻。旧库没有独立读数时仅接受同一时刻的检查点。
function missingLiveSample(record, now) {
  const missing = { atMs: now, fraction: null };
  const previous = record.liveSample;
  if (previous?.id && previous.id !== record.id) return missing;
  let saved = previous?.fraction === null ? previous.protection : previous;
  if (previous === undefined) {
    const last = Array.isArray(record.checkpoints) ? record.checkpoints.at(-1) : null;
    if (!Number.isSafeInteger(last?.atMs) || last.atMs > record.lastAt ||
        (last.atMs < record.lastAt && last.fraction === record.fraction)) return missing;
    saved = { atMs: record.lastAt, resetTimeMs: record.resetTimeMs, fraction: record.fraction };
  }
  if (saved && saved.atMs === record.lastAt && saved.resetTimeMs === record.resetTimeMs &&
      saved.atMs <= now && saved.resetTimeMs > now && Number.isFinite(saved.fraction) &&
      saved.fraction >= 0 && saved.fraction <= 1) {
    missing.protection = { atMs: saved.atMs, resetTimeMs: saved.resetTimeMs, fraction: saved.fraction };
  }
  return missing;
}

function mergeBucketsIntoWorkingRecords(
  workingRecords,
  buckets,
  {
    activeEmail = '',
    timeline = [],
    byokTimeline = [],
    byokActive = false,
    initialUsageRhythm = null,
    observeUsage = null,
    usageObserver = null,
    now = Date.now()
  } = {}
) {
  const records = workingRecords.map((r) => ({ ...r }));
  const archiveKeys = new Set();
  const deleteKeys = new Set();
  const upserts = [];

  const deactivateRecord = (idx) => {
    const rec = records[idx];
    if (!rec || rec.active !== true) return;
    if (isIdleQuotaCycle(rec)) {
      if (rec.cycleKey) deleteKeys.add(rec.cycleKey);
      records[idx] = { ...rec, active: false, _deleted: true };
    } else {
      if (rec.cycleKey) archiveKeys.add(rec.cycleKey);
      records[idx] = { ...rec, active: false };
    }
  };

  // 切号防串号：当明确识别出当前活跃账号邮箱时，将其他账号前缀（含旧 tiangong::）的活跃记录归档或清理空转壳
  if (activeEmail) {
    for (let i = 0; i < records.length; i++) {
      if (records[i].active === true && extractRecordAccountScope(records[i].id) !== activeEmail) {
        deactivateRecord(i);
      }
    }
  }

  // 若传入本地消费观察器，单次合并前统一增量刷新一次（覆盖周限额周期与近 14 个完整自然日个人作息窗口）
  if (usageObserver && typeof usageObserver.refresh === 'function') {
    let minCycleStart = now - RHYTHM_LOOKBACK_MS - 3600 * 1000;
    for (const b of buckets) {
      if (!b || typeof b.id !== 'string') continue;
      const cStart = computeCycleStartMs(b, records, now);
      if (cStart > 0 && cStart < minCycleStart) {
        minCycleStart = cStart;
      }
    }
    usageObserver.refresh(now, minCycleStart);
  }

  const resolveUsage = (bucket, cycleStartMs, limitMs) => {
    const poolKey = getPoolKeyForBucket(bucket.bucketId);
    if (!poolKey) return null;
    const bucketEmail = normalizeAccountEmail(extractRecordAccountScope(bucket.id)) || activeEmail;
    if (typeof observeUsage === 'function') {
      try {
        return normalizeObservation(observeUsage({
          bucketId: bucket.bucketId,
          poolKey,
          window: bucket.window,
          cycleStartMs,
          untilMs: limitMs,
          accountEmail: bucketEmail,
          timeline,
          byokTimeline
        }));
      } catch {
        return null;
      }
    }
    if (usageObserver && typeof usageObserver.measureRange === 'function') {
      try {
        return normalizeObservation(
          usageObserver.measureRange(poolKey, cycleStartMs, limitMs, {
            accountEmail: bucketEmail,
            timeline,
            byokTimeline
          })
        );
      } catch {
        return null;
      }
    }
    return null;
  };

  for (const nextBucket of buckets) {
    if (!nextBucket || typeof nextBucket.id !== 'string') continue;
    const sampleAt = nextBucket.atMs ?? now;
    const frac = nextBucket.fraction;
    // 异常读数只让本次快照失效，不进入历史、观测或校准。
    if (!Number.isSafeInteger(sampleAt) || sampleAt <= 0 || !Number.isFinite(frac) || frac < 0 || frac > 1) continue;
    const nextReset = Number(nextBucket.resetTimeMs || 0);
    // 已经重置的旧窗口不能替换同桶尚未重置的周期，否则会把缺报误当作恢复。
    if (nextReset > 0 && nextReset <= sampleAt && /::gemini-(5h|weekly)$/.test(nextBucket.id) &&
        records.some(r => r.active && r.id === nextBucket.id && r.resetTimeMs > sampleAt)) continue;
    const maxCheckpoints = getMaxCheckpointsForRecord(nextBucket.window, nextBucket.bucketId);

    let matchedIdx = -1;
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i]._deleted) continue;
      if (isSameCycleRecord(records[i], nextBucket)) {
        if (matchedIdx < 0 || Number(records[i].lastAt || 0) > Number(records[matchedIdx].lastAt || 0)) {
          matchedIdx = i;
        }
      }
    }
    for (let i = 0; i < records.length; i++) {
      if (i !== matchedIdx && !records[i]._deleted && records[i].id === nextBucket.id && records[i].active) {
        deactivateRecord(i);
      }
    }

    const prev = matchedIdx >= 0 ? records[matchedIdx] : null;
    const wasIdleSliding = Boolean(
      prev &&
      isIdleQuotaCycle(prev) &&
      nextReset > 0 &&
      Number(prev.resetTimeMs || 0) > 0 &&
      Math.abs(Number(prev.resetTimeMs) - nextReset) > RESET_TIME_TOLERANCE_MS
    );

    const cycleStartMs = (
      prev &&
      !wasIdleSliding &&
      Number.isFinite(Number(prev.cycleStartMs)) &&
      Number(prev.cycleStartMs) > 0 &&
      nextReset > 0 &&
      Math.abs(Number(prev.resetTimeMs || 0) - nextReset) <= RESET_TIME_TOLERANCE_MS
    )
      ? Number(prev.cycleStartMs)
      : computeCycleStartMs(nextBucket, records.filter((r) => !r._deleted), sampleAt);

    const curObs = resolveUsage(nextBucket, cycleStartMs, sampleAt);
    const currentCp = buildCheckpoint(sampleAt, frac, curObs);

    let persistedRemoteGap = Boolean(prev?.hasRemoteGap);
    let remoteGapLocked = Boolean(prev?.remoteGapLocked);
    let checkpoints;

    if (wasIdleSliding && frac >= 1 - MIN_FRACTION_CHANGE && (!curObs || curObs.observedRequests === 0)) {
      // 100% 空转窗口向前滑动：原地刷新唯一满额锚点，零幽灵留档
      checkpoints = [currentCp];
      persistedRemoteGap = false;
      remoteGapLocked = false;
    } else if (wasIdleSliding) {
      // 刚从 100% 空转滑动转入消耗
      if (curObs && curObs.observedRequests > 0) {
        const rawPrevLastAt = Number(prev?.lastAt || 0);
        const boundedStart = cycleStartMs > 0 ? Math.min(sampleAt, cycleStartMs) : sampleAt;
        const anchorAt = rawPrevLastAt > 0
          ? Math.min(sampleAt, Math.max(boundedStart, rawPrevLastAt))
          : boundedStart;
        checkpoints = [
          buildCheckpoint(anchorAt, 1, { observedCost: 0, observedTokens: 0, observedRequests: 0, unpricedRequests: 0 }),
          currentCp
        ];
        persistedRemoteGap = false;
      } else {
        checkpoints = [currentCp];
        persistedRemoteGap = Boolean(curObs && frac < REMOTE_GAP_ANCHOR_MAX_FRAC);
      }
      remoteGapLocked = false;
    } else if (prev && Array.isArray(prev.checkpoints) && prev.checkpoints.length > 0) {
      // 若历史点因 SQLite 延迟写入偏小，按原时间点自动补全回算；并折叠旧版冗余平直心跳点
      const rawPrev = dedupeFlatCheckpoints(
        prev.checkpoints.filter((cp) => Number.isFinite(cp?.atMs) && Number.isFinite(cp.fraction) &&
          cp.fraction >= 0 && cp.fraction <= 1)
      );
      const recoveredPrev = rawPrev.map((cp) => {
        if (!curObs || !hasCheckpointObservation(cp)) return cp;
        const recomp = resolveUsage(nextBucket, cycleStartMs, Number(cp.atMs));
        if (!recomp) return cp;
        const improved = recomp.observedTokens >= Number(cp.observedTokens) && (
          recomp.observedRequests > Number(cp.observedRequests) ||
          (recomp.observedRequests === Number(cp.observedRequests) && (
            Math.abs(recomp.observedCost - Number(cp.observedCost)) > 1e-6 ||
            recomp.unpricedRequests !== Number(cp.unpricedRequests || 0)
          ))
        );
        return improved ? buildCheckpoint(Number(cp.atMs), clampFraction(Number(cp.fraction)), recomp) : cp;
      });

      const anchorRecoveredFromZero = !remoteGapLocked &&
        rawPrev.length > 0 &&
        hasCheckpointObservation(rawPrev[0]) &&
        Number(rawPrev[0].observedRequests) === 0 &&
        hasCheckpointObservation(recoveredPrev[0]) &&
        Number(recoveredPrev[0].observedRequests) > 0;
      persistedRemoteGap = remoteGapLocked || (Boolean(prev.hasRemoteGap) && !anchorRecoveredFromZero);

      checkpoints = recoveredPrev.slice();
      const lastCp = checkpoints[checkpoints.length - 1];
      const lastFrac = Number(lastCp?.fraction ?? -1);
      const fracDelta = Math.abs(frac - lastFrac);

      if (
        curObs &&
        hasCheckpointObservation(lastCp) &&
        curObs.observedRequests === 0 &&
        Number(lastCp.observedRequests) === 0 &&
        frac < lastFrac - REMOTE_GAP_ZERO_REQ_DROP
      ) {
        // 尚无任何本机请求但官方余额持续掉额：原地更新当前锚点并锁定远端缺口标记
        checkpoints[checkpoints.length - 1] = currentCp;
        persistedRemoteGap = true;
        remoteGapLocked = true;
      } else if (fracDelta >= MIN_FRACTION_CHANGE - 1e-9) {
        checkpoints.push(currentCp);
        checkpoints = pruneCheckpoints(checkpoints, maxCheckpoints);
      }

      if (
        checkpoints.length > 0 &&
        hasCheckpointObservation(checkpoints[0]) &&
        checkpoints[0].fraction < REMOTE_GAP_ANCHOR_MAX_FRAC &&
        Number(checkpoints[0].observedRequests) === 0
      ) {
        persistedRemoteGap = true;
      }
    } else {
      checkpoints = [currentCp];
      if (curObs && frac < REMOTE_GAP_ANCHOR_MAX_FRAC && curObs.observedRequests === 0) {
        persistedRemoteGap = true;
      }
    }

    const cycleKey = prev?.cycleKey || buildCycleKey({
      id: nextBucket.id,
      resetTimeMs: nextReset,
      cycleStartMs,
      lastAt: sampleAt,
      checkpoints
    });

    const poolKey = getPoolKeyForBucket(nextBucket.bucketId);
    const hasCycleByokOverlap = Boolean(
      poolKey === 'gemini' && (
        prev?.hasByokOverlap ||
        curObs?.hasByokOverlap ||
        byokActive ||
        hasByokOverlapInRange(byokTimeline, cycleStartMs, sampleAt)
      )
    );
    const byokExcludedRequests = poolKey === 'gemini'
      ? Math.max(Number(prev?.byokExcludedRequests || 0), Number(curObs?.byokExcludedRequests || 0))
      : 0;
    const byokExcludedCostUsd = poolKey === 'gemini'
      ? (() => {
          const v = Math.max(Number(prev?.byokExcludedCostUsd || 0), Number(curObs?.byokExcludedCost || 0));
          return v > 0 ? roundNum(v, 4) : null;
        })()
      : null;

    const draftRecord = {
      cycleKey,
      id: nextBucket.id,
      active: true,
      bucketId: nextBucket.bucketId,
      group: redactCredentialText(nextBucket.group),
      window: nextBucket.window,
      cycleStartMs,
      lastAt: sampleAt,
      resetTimeMs: nextReset,
      checkpoints,
      ...(prev && !wasIdleSliding && Number.isFinite(Number(prev.activeMs)) && Number(prev.activeMs) > 0
        ? { activeMs: Number(prev.activeMs) }
        : {}),
      ...(persistedRemoteGap ? { hasRemoteGap: true } : {}),
      ...(remoteGapLocked ? { remoteGapLocked: true } : {}),
      ...(hasCycleByokOverlap ? { hasByokOverlap: true } : {}),
      ...(byokExcludedRequests > 0 ? { byokExcludedRequests } : {}),
      ...(byokExcludedCostUsd !== null ? { byokExcludedCostUsd } : {})
    };

    const calibration = analyzeQuotaCycle(draftRecord, { currentObservation: curObs, now: sampleAt });
    const finalRecord = {
      cycleKey,
      id: draftRecord.id,
      active: true,
      bucketId: draftRecord.bucketId,
      group: draftRecord.group,
      window: draftRecord.window,
      cycleStartMs: calibration.cycleStartMs,
      lastAt: sampleAt,
      resetTimeMs: nextReset,
      fraction: frac,
      checkpoints,
      reboundCount: calibration.reboundCount,
      activeMs: calibration.activeMs,
      burnBasis: calibration.burnBasis,
      burnPctPerHour: calibration.burnPctPerHour,
      burnUsdPerHour: calibration.burnUsdPerHour,
      estimatedHoursToDeplete: calibration.estimatedHoursToDeplete,
      calVersion: CALIBRATION_VERSION,
      ...(calibration.hasRemoteGap ? { hasRemoteGap: true } : {}),
      ...(calibration.remoteGapLocked ? { remoteGapLocked: true } : {}),
      ...(calibration.hasByokOverlap ? { hasByokOverlap: true } : {}),
      ...(calibration.byokExcludedRequests > 0 ? { byokExcludedRequests: calibration.byokExcludedRequests } : {}),
      ...(calibration.byokExcludedCostUsd !== null ? { byokExcludedCostUsd: calibration.byokExcludedCostUsd } : {}),
      ...(calibration.observedCostUsd !== null ? {
        observedCostUsd: calibration.observedCostUsd,
        observedTokens: calibration.observedTokens,
        observedRequests: calibration.observedRequests,
        ...(calibration.unpricedRequests > 0 ? { unpricedRequests: calibration.unpricedRequests } : {}),
        estimateUsd: calibration.estimateUsd,
        usdPerPct: calibration.usdPerPct,
        remainingUsd: calibration.remainingUsd,
        estimateTokens: calibration.estimateTokens,
        remainingTokens: calibration.remainingTokens,
        confidence: calibration.confidence
      } : {})
    };

    archiveKeys.delete(cycleKey);
    deleteKeys.delete(cycleKey);
    upserts.push(finalRecord);

    if (matchedIdx >= 0) {
      records[matchedIdx] = finalRecord;
    } else {
      records.push(finalRecord);
    }
  }

  // 未回报或无效时撤下实时读数，保留同账号同周期尚未重置的原值供低额保护核对。
  const live = [];
  for (const record of records) {
    if (!record.active || !/::gemini-(5h|weekly)$/.test(record.id)) continue;
    record.liveSample = upserts.includes(record)
      ? { atMs: record.lastAt, resetTimeMs: record.resetTimeMs, fraction: record.fraction }
      : missingLiveSample(record, now);
    live.push(record);
  }

  // 计算并合并各池近期个人日均活跃作息基线（保留历史其他账号记录不被覆盖）
  let usageRhythm = null;
  if (usageObserver && typeof usageObserver.measureDailyRhythm === 'function') {
    const mergedRhythm = initialUsageRhythm && typeof initialUsageRhythm === 'object'
      ? { ...initialUsageRhythm }
      : {};
    for (const poolKey of ['gemini', '3p']) {
      try {
        const poolWide = usageObserver.measureDailyRhythm(poolKey, { accountEmail: '', timeline: null, byokTimeline, now });
        if (poolWide && typeof poolWide === 'object') {
          mergedRhythm[`::${poolKey}`] = poolWide;
        }
        if (activeEmail) {
          const acctRhythm = usageObserver.measureDailyRhythm(poolKey, {
            accountEmail: activeEmail,
            timeline,
            byokTimeline,
            now
          });
          if (acctRhythm && typeof acctRhythm === 'object') {
            mergedRhythm[`${activeEmail}::${poolKey}`] = acctRhythm;
          }
        }
      } catch {
        // Fail-Open：作息统计异常不影响主采样落盘
      }
    }
    usageRhythm = mergedRhythm;
  }

  return {
    records: records.filter((r) => !r._deleted),
    live,
    upserts,
    archiveKeys: Array.from(archiveKeys),
    deleteKeys: Array.from(deleteKeys),
    ...(usageRhythm ? { usageRhythm } : {})
  };
}

/**
 * 原子合并并写入额度采样记录：
 * - 默认路径写入冷热分库 SQLite（${PLUGIN_DATA}/db/quota.db，热库留 400 天 + 超期自动按年滚存 quota-archive-YYYY.db）
 * - 显式指定 quotaSamplesPath 时保留文件原子落盘模式以兼容自定义路径测试夹具
 * - 余额发生有效变动（>= 0.05%）才追加 checkpoint，100% 空转滑动窗口原地更新零幽灵留档
 */
export function mergeAndSaveQuotaSamples(
  buckets,
  {
    quotaSamplesPath,
    dataDir,
    appDataDir,
    accountEmail = '',
    byokDetected = false,
    byokActive = false,
    byokSource = '',
    observeUsage = null,
    usageObserver = null,
    missingResponse = false,
    startedNs = process.hrtime.bigint(),
    hotRetentionDays = HOT_RETENTION_DAYS,
    now = Date.now()
  } = {}
) {
  if (!Array.isArray(buckets) || (!buckets.length && !missingResponse)) return null;
  checkQuotaIdentifiers(accountEmail);
  for (const bucket of buckets) checkQuotaIdentifiers(bucket?.id, bucket?.bucketId, bucket?.window);

  // Sidecar 和 MCP 可能先发后到。即使切号或空转清理已撤下全部窗口，
  // 仍须在写锁内先核对请求发起顺序。同毫秒用单调时钟区分，不按返回先后排序。
  const latestAt = buckets.length ? Math.max(...buckets.map(b => Number.isSafeInteger(b?.atMs) ? b.atMs : now)) : now;
  const observation = quotaObservation({ atMs: latestAt, startedNs: String(startedNs) });
  const superseded = (records, last) => {
    if (last && (last.atMs > latestAt || (last.atMs === latestAt && BigInt(last.startedNs) >= startedNs))) return true;
    // 旧版尚无独立水位，保留对已知较新窗口的保护。
    return records.some(r => r.active && /::gemini-(5h|weekly)$/.test(r.id) &&
      (r.liveSample?.atMs ?? r.lastAt) > latestAt);
  };

  const resolveActiveEmail = () => {
    let email = normalizeAccountEmail(accountEmail);
    if (!email) {
      for (const b of buckets) {
        const candidate = normalizeAccountEmail(extractRecordAccountScope(b?.id));
        if (candidate) {
          email = candidate;
          break;
        }
      }
    }
    return email;
  };

  if (!quotaSamplesPath) {
    const activeEmail = resolveActiveEmail();
    const bucketIds = buckets.map((b) => b?.id).filter((id) => typeof id === 'string' && id);
    return runQuotaSamplerTransaction(
      { dataDir, appDataDir, bucketIds, now, hotRetentionDays },
      ({
        workingRecords,
        lastObservation,
        knownEmails,
        timeline: initialTimeline,
        byokState: initialByokState,
        byokTimeline: initialByokTimeline,
        usageRhythm: initialUsageRhythm,
        recordAccountSwitch: recSwitch,
        recordByokState: recByok
      }) => {
        if (superseded(workingRecords, lastObservation)) return { superseded: true };
        let timeline = initialTimeline;
        if (activeEmail) {
          knownEmails.add(activeEmail);
          timeline = recSwitch(activeEmail, knownEmails.size);
        }
        let byokTimeline = initialByokTimeline;
        let effectiveByokActive = Boolean(initialByokState?.active);
        if (byokDetected && typeof recByok === 'function') {
          const byokRes = recByok(Boolean(byokActive), byokSource || 'GetUserStatus');
          byokTimeline = byokRes.timeline;
          effectiveByokActive = Boolean(byokRes.state.active);
        }
        const merged = mergeBucketsIntoWorkingRecords(workingRecords, buckets, {
          activeEmail,
          timeline,
          byokTimeline,
          byokActive: effectiveByokActive,
          initialUsageRhythm,
          observeUsage,
          usageObserver,
          now
        });
        return { ...merged, observation };
      }
    );
  }

  // 自定义 quotaSamplesPath 路径回退至 JSON 原子锁写入
  const targetPath = quotaSamplesPath;
  return withFileLockSync(`${targetPath}.lock`, () => {
    let existing;
    try {
      const raw = readFileSyncWithRetry(targetPath);
      existing = raw === null ? [] : JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch {
      throw new Error('无法读取已有额度采样记录。');
    }
    if (!Array.isArray(existing)) throw new Error('无法确认已有额度采样记录。');

    const records = [];
    const knownEmails = new Set();
    for (const item of existing) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id) continue;
      checkQuotaIdentifiers(item.id, item.bucketId, item.cycleKey, item.accountEmail);
      if (item.active !== true && isIdleQuotaCycle(item)) continue;
      const lastAt = Number(item.lastAt || 0);
      const resetAt = Number(item.resetTimeMs || 0);
      const refMs = Math.max(lastAt, resetAt);
      if (refMs > 0 && now - refMs > HOT_RETENTION_MS) continue;
      const recEmail = normalizeAccountEmail(extractRecordAccountScope(item.id));
      if (recEmail) knownEmails.add(recEmail);
      records.push({ ...item, cycleKey: item.cycleKey || buildCycleKey(item) });
    }

    if (superseded(records, quotaObservation(existing.at(-1)?.quotaObservation))) {
      return { path: targetPath, records, superseded: true };
    }
    const activeEmail = resolveActiveEmail();
    if (activeEmail) knownEmails.add(activeEmail);

    let timeline = readAccountTimeline({ quotaSamplesPath: targetPath, dataDir, appDataDir });
    if (activeEmail) {
      timeline = recordAccountSwitch(activeEmail, {
        quotaSamplesPath: targetPath,
        dataDir,
        appDataDir,
        now,
        knownAccountCount: knownEmails.size
      });
    }

    const byokJsonPath = getByokStateJsonPath(targetPath);
    let byokInfo = readByokStateJsonFile(byokJsonPath);
    if (byokDetected) {
      byokInfo = recordByokStateJsonFile(byokJsonPath, Boolean(byokActive), {
        source: byokSource || 'GetUserStatus',
        now
      });
    }

    const merged = mergeBucketsIntoWorkingRecords(records, buckets, {
      activeEmail,
      timeline,
      byokTimeline: byokInfo.timeline,
      byokActive: Boolean(byokInfo.state?.active),
      observeUsage,
      usageObserver,
      now
    });

    let bounded = merged.records;
    if (bounded.length > MAX_LEGACY_JSON_RECORDS) {
      const actives = bounded.filter((r) => r.active === true);
      const archived = bounded
        .filter((r) => r.active !== true)
        .sort((a, b) => Number(b.lastAt || 0) - Number(a.lastAt || 0))
        .slice(0, Math.max(0, MAX_LEGACY_JSON_RECORDS - actives.length));
      bounded = [...actives, ...archived];
    }

    bounded.sort((a, b) => {
      const idCmp = a.id.localeCompare(b.id);
      if (idCmp !== 0) return idCmp;
      const actDiff = (b.active === true ? 1 : 0) - (a.active === true ? 1 : 0);
      if (actDiff !== 0) return actDiff;
      return Number(b.lastAt || 0) - Number(a.lastAt || 0);
    });

    bounded = safeQuotaPayload(bounded);
    // 保持旧数组格式。无 id 的尾项不参与历史和窗口读取，与周期在同一次替换中发布。
    atomicWriteFileSync(targetPath, JSON.stringify([...bounded, { quotaObservation: observation }], null, 2) + '\n');
    return { path: targetPath, records: bounded };
  });
}

function getLatestGeminiSampleAgeMs({ quotaSamplesPath, dataDir, appDataDir, now }) {
  const snapshot = readQuotaSamples({
    quotaSamplesPath,
    dataDir,
    appDataDir,
    freshnessMinutes: 1440,
    now
  });
  if (!snapshot.available) return Infinity;
  const lastAt = Math.max(
    Number(snapshot.fiveHour?.lastAt || 0),
    Number(snapshot.weekly?.lastAt || 0)
  );
  if (lastAt <= 0) return Infinity;
  const diff = now - lastAt;
  return diff >= 0 ? diff : 0;
}

/**
 * 执行一次完整的额度采集、合并落盘并返回标准化快照
 * - 当指定 minIntervalMs > 0 且已有足够新鲜的本地缓存时自动跳过远端 RPC，避免多进程重复采样
 */
export async function sampleQuotaOnce({
  dataDir,
  appDataDir,
  quotaSamplesPath,
  freshnessMinutes = 10,
  minIntervalMs = 0,
  lsAddress,
  csrfToken,
  accountEmail = '',
  resolveAccountEmail = false,
  fallbackAccountEmail = '',
  enableUsageObservation = false,
  observeUsage = null,
  usageObserver = null,
  onCatalogFallbackNeeded = null,
  catalogTracker = null,
  env = process.env,
  fetcher = globalThis.fetch,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  now = Date.now()
} = {}) {
  if (minIntervalMs > 0) {
    const ageMs = getLatestGeminiSampleAgeMs({ quotaSamplesPath, dataDir, appDataDir, now });
    if (ageMs < minIntervalMs) {
      const cached = readQuotaSamples({
        quotaSamplesPath,
        dataDir,
        appDataDir,
        freshnessMinutes,
        now
      });
      return { ok: true, skipped: true, reason: 'fresh_cache', source: 'cache', accountEmail: cached.accountEmail || '', quota: cached };
    }
  }

  const startedNs = process.hrtime.bigint();
  const fetched = await fetchQuotaBucketsFromLs({
    startedNs,
    lsAddress,
    csrfToken,
    accountEmail,
    resolveAccountEmail,
    fallbackAccountEmail,
    dataDir,
    appDataDir,
    onCatalogFallbackNeeded,
    catalogTracker,
    env,
    fetcher,
    timeoutMs,
    now
  });

  // 迟到请求不能把旧身份交给采样器作为下轮回退账号，也不触发成功采样回调。
  const supersededResult = quota => ({
    ok: quota.available, skipped: true, reason: 'superseded', source: 'cache', quota,
    accountEmail: quota.accountEmail || readAccountTimeline({ quotaSamplesPath, dataDir, appDataDir }).at(-1)?.email || ''
  });
  let saved;
  if (!fetched.ok || fetched.buckets.length === 0) {
    // 远端已查询而两个端点都未报出余额时，不再把上次成功的两个窗口当成实时证据。
    // 未配置凭据等主动跳过的场景不改缓存，避免未接通的进程撤销其他采样器的读数。
    if (!fetched.skipped) {
      try {
        saved = mergeAndSaveQuotaSamples([], {
          quotaSamplesPath, dataDir, appDataDir, accountEmail: fetched.accountEmail, missingResponse: true, startedNs, now
        });
      } catch { /* 存储失败按原有路径返回采样失败，不阻断宿主。 */ }
    }
    const fallbackSnapshot = readQuotaSamples({
      quotaSamplesPath,
      dataDir,
      appDataDir,
      freshnessMinutes,
      now
    });
    if (saved?.superseded) return supersededResult(fallbackSnapshot);
    return {
      ok: false,
      skipped: Boolean(fetched.skipped),
      reason: fetched.reason || 'no_buckets',
      source: '',
      accountEmail: fallbackSnapshot.accountEmail || (saved && fetched.accountEmail) || '',
      quota: fallbackSnapshot
    };
  }

  const effectiveObserver = usageObserver || (
    !observeUsage && (enableUsageObservation || Boolean(appDataDir))
      ? createLocalUsageObserver({ appDataDir })
      : null
  );

  try {
    saved = mergeAndSaveQuotaSamples(fetched.buckets, {
      startedNs,
      quotaSamplesPath,
      dataDir,
      appDataDir,
      accountEmail: fetched.accountEmail || accountEmail,
      byokDetected: Boolean(fetched.byokDetected),
      byokActive: Boolean(fetched.byokActive),
      byokSource: fetched.source === 'GetUserStatus' ? 'GetUserStatus' : 'ls_user_status',
      observeUsage,
      usageObserver: effectiveObserver,
      now
    });
  } catch (err) {
    const fallbackSnapshot = readQuotaSamples({
      quotaSamplesPath,
      dataDir,
      appDataDir,
      freshnessMinutes,
      now
    });
    return {
      ok: false,
      skipped: false,
      reason: redactCredentialText(err?.message || 'save_failed').slice(0, 120),
      source: fetched.source,
      accountEmail: fallbackSnapshot.accountEmail || '',
      quota: fallbackSnapshot
    };
  }

  const latest = readQuotaSamples({
    quotaSamplesPath,
    dataDir,
    appDataDir,
    freshnessMinutes,
    now
  });
  if (saved?.superseded) return supersededResult(latest);
  return {
    ok: latest.available,
    skipped: false,
    reason: latest.available ? '' : 'no_buckets',
    source: fetched.source,
    accountEmail: fetched.accountEmail || latest.accountEmail || '',
    quota: latest
  };
}

/**
 * 启动后台定时额度采集器（Sidecar 主采集 60s；MCP 兜底 90s 且仅在文件陈旧时补采）
 */
export function startQuotaSampler({
  sample = sampleQuotaOnce,
  dataDir,
  appDataDir,
  quotaSamplesPath,
  getSettings,
  lsAddress,
  csrfToken,
  accountEmail = '',
  resolveAccountEmail = false,
  enableUsageObservation = false,
  observeUsage = null,
  env = process.env,
  fetcher = globalThis.fetch,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  minIntervalMs = 0,
  initialDelayMs = 0,
  onSampled,
  onCatalogFallbackNeeded = null
} = {}) {
  let stopped = false;
  let inFlight = null;
  let initialTimer = null;
  let pollTimer = null;
  let lastResolvedEmail = normalizeAccountEmail(accountEmail);
  let lastRunAt = 0;
  let lastOkAt = 0;
  let lastError = '';
  let lastSummary = '等待首次采样';
  const catalogTracker = { emptyCount: 0 };
  const sharedUsageObserver = sample === sampleQuotaOnce && !observeUsage && (enableUsageObservation || Boolean(appDataDir))
    ? createLocalUsageObserver({ appDataDir })
    : null;

  function resolveFreshnessMinutes() {
    try {
      const s = typeof getSettings === 'function' ? getSettings() : null;
      const m = Number(s?.modules?.quotaGuard?.quota?.freshnessMinutes);
      return Number.isFinite(m) && m >= 1 ? m : 10;
    } catch {
      return 10;
    }
  }

  function isPollingEnabled() {
    if (typeof getSettings !== 'function') return true;
    try {
      const s = getSettings();
      if (!s) return true;
      if (s.enabled === false) return false;
      if (s.modules?.quotaGuard?.enabled === false) return false;
      if (s.modules?.quotaGuard?.quota?.enabled === false) return false;
      return true;
    } catch {
      return true;
    }
  }

  function sampleNow({ force = false, now = Date.now() } = {}) {
    if (stopped) {
      return Promise.resolve({ ok: false, skipped: true, reason: 'stopped', quota: null });
    }
    if (!force && !isPollingEnabled()) {
      return Promise.resolve({ ok: false, skipped: true, reason: 'disabled', quota: null });
    }
    if (inFlight) return inFlight;

    inFlight = sample({
      dataDir,
      appDataDir,
      quotaSamplesPath,
      freshnessMinutes: resolveFreshnessMinutes(),
      minIntervalMs: force ? 0 : minIntervalMs,
      lsAddress,
      csrfToken,
      accountEmail,
      resolveAccountEmail,
      fallbackAccountEmail: lastResolvedEmail,
      enableUsageObservation,
      observeUsage,
      usageObserver: sharedUsageObserver,
      onCatalogFallbackNeeded,
      catalogTracker,
      env,
      fetcher,
      now
    })
      .then((res) => {
        const finishedAt = Date.now();
        lastRunAt = finishedAt;
        if (res?.accountEmail) {
          lastResolvedEmail = normalizeAccountEmail(res.accountEmail) || lastResolvedEmail;
        }
        if (res?.ok) {
          lastOkAt = finishedAt;
          lastError = '';
          const fivePct = res?.quota?.fiveHour?.remainingPct;
          const weekPct = res?.quota?.weekly?.remainingPct;
          const parts = [];
          if (typeof fivePct === 'number' && Number.isFinite(fivePct)) parts.push(`5h ${fivePct.toFixed(1)}%`);
          if (typeof weekPct === 'number' && Number.isFinite(weekPct)) parts.push(`周 ${weekPct.toFixed(1)}%`);
          lastSummary = parts.length > 0 ? parts.join(' / ') : (res.skipped ? '沿用近期采样' : '采样完成');
        } else if (res?.skipped) {
          lastSummary = res.reason === 'min_interval' ? '距上次采样过近，已跳过' : `已跳过（${res.reason || 'disabled'}）`;
        } else {
          lastError = String(res?.reason || '未获取到实时余额');
          lastSummary = `采样未命中：${lastError}`;
        }
        if (!stopped && res?.ok && !res.skipped && typeof onSampled === 'function') {
          try {
            onSampled(res.quota, res);
          } catch {
            // 忽略回调异常
          }
        }
        return res;
      })
      .catch((err) => {
        lastRunAt = Date.now();
        lastError = redactCredentialText(err?.message || 'unexpected_error');
        lastSummary = `采样异常：${lastError}`;
        return { ok: false, skipped: false, reason: 'unexpected_error', quota: null };
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }

  const safeInterval = Math.max(1000, Number(pollIntervalMs) || DEFAULT_POLL_INTERVAL_MS);
  const startTimer = () => {
    if (stopped) return;
    void sampleNow({ force: false });
    pollTimer = setInterval(() => {
      if (stopped) return;
      void sampleNow({ force: false });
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
      id: 'quotaSampler',
      enabled: isPollingEnabled(),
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
    sampleNow,
    getStatus,
    stop
  };
}
