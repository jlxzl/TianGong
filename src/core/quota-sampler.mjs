/**
 * 天工（TianGong）独立 Antigravity 额度采样与周期校准引擎（零第三方依赖）
 * - 直接调用本机 Antigravity Language Server 标准只读端点 RetrieveUserQuotaSummary
 *   （缺省或不支持时自动降级至 GetUserStatus 提取 Gemini 窗口余额）
 * - 兼容 Protobuf3 JSON 零值省略（remainingFraction 省略且存在未来 resetTime 时识别为 0%）
 * - 按（账号范围 + 桶 + 重置周期）独立留档（保留 14 天 / 最多 128 个周期），换周期不覆盖历史
 * - 仅在余额发生有效变动时追加 checkpoint，挂载同期本机可见消费锚点，并执行分段回归校准与跨设备/暗扣缺口识别
 * - 跨进程文件锁 + 原子落盘至 ${PLUGIN_DATA}/quota-samples.json，彻底摆脱第三方插件依赖
 * - 全链路 Fail-Open：缺少凭据、离线、超时或接口异常绝不影响插件核心功能
 */

import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  atomicWriteFileSync,
  readFileSyncWithRetry,
  withFileLockSync
} from './atomic-fs.mjs';
import {
  getAntigravityRoot,
  getDefaultQuotaSamplesPath,
  readConversationGenerations,
  readConversationSteps,
  readQuotaSamples,
  statSqliteWatermark
} from './antigravity-db.mjs';
import {
  estimateUsageCostUsd,
  getRuntimePricingRates,
  hasKnownModelPricing,
  isThirdPartyModel,
  normalizeModelId
} from './models.mjs';

export const DEFAULT_LS_ADDRESS = 'localhost:5387';
export const DEFAULT_POLL_INTERVAL_MS = 60 * 1000;
export const MCP_FALLBACK_POLL_INTERVAL_MS = 90 * 1000;
export const MCP_FALLBACK_MIN_INTERVAL_MS = 85 * 1000;

const FIVE_HOURS_MS = 5 * 3600 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 3600 * 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 5000;
const MIN_FRACTION_CHANGE = 0.0005;
const REMOTE_GAP_FRAC_DROP = 0.02;
const REMOTE_GAP_MIN_INTERVAL_MS = 60 * 1000;
const REMOTE_GAP_ANCHOR_MAX_FRAC = 0.995;
const REMOTE_GAP_ZERO_REQ_DROP = 0.005;
const MAX_CHECKPOINTS_5H = 64;
const MAX_CHECKPOINTS_WEEKLY = 128;
const MAX_STORED_RECORDS = 128;
const RESET_TIME_TOLERANCE_MS = 60 * 1000;
const STALE_RECORD_TTL_MS = 14 * 24 * 3600 * 1000;
const MAX_OBSERVER_CACHED_CONVS = 600;
const MAX_OBSERVER_SCAN_FILES = 500;
const MAX_TIMELINE_ENTRIES = 256;
const ALLOWED_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const LS_SERVICE_PREFIX = '/exa.language_server_pb.LanguageServerService';

export function normalizeAccountEmail(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned || /\s/.test(cleaned)) return '';
  const atIdx = cleaned.indexOf('@');
  if (atIdx <= 0 || atIdx >= cleaned.length - 1) return '';
  return cleaned;
}

function normalizeAccountScope(raw) {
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
 * 读取多账号切换时间轴（Fail-Open，缺失或损坏返回空数组）
 */
export function readAccountTimeline({ quotaSamplesPath, dataDir, appDataDir } = {}) {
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
 * 记录活跃账号切换时间点并原子落盘至 account-timeline.json
 * - 首个唯一账号写入 sinceMs=0，确保单账号升级后可归因历史本地请求
 * - 切至第二账号时写入 sinceMs=now，自动将切号前后本地请求严格隔离
 */
export function recordAccountSwitch(
  email,
  { quotaSamplesPath, dataDir, appDataDir, now = Date.now(), knownAccountCount = 0 } = {}
) {
  const norm = normalizeAccountEmail(email);
  const filePath = getAccountTimelinePath({ quotaSamplesPath, dataDir, appDataDir });
  if (!norm || !filePath) {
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

function getWindowDurationMs(windowName, bucketId = '') {
  const w = String(windowName || '').toLowerCase();
  if (w === 'weekly' || String(bucketId || '').toLowerCase().endsWith('-weekly')) {
    return SEVEN_DAYS_MS;
  }
  return FIVE_HOURS_MS;
}

function getMaxCheckpointsForRecord(windowName, bucketId = '') {
  return getWindowDurationMs(windowName, bucketId) === SEVEN_DAYS_MS
    ? MAX_CHECKPOINTS_WEEKLY
    : MAX_CHECKPOINTS_5H;
}

function roundNum(value, digits = 6) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Number(n.toFixed(digits));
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

function clampFraction(value) {
  return Math.max(0, Math.min(1, value));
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
 * - 合法有限数值直接 clamp 到 [0, 1]
 * - Protobuf3 protojson 在数值为 0 时常省略该字段：若存在未来有效 resetTime，说明该窗口已耗尽（0%）
 */
function parseRemainingFraction(rawFraction, resetTimeMs, now) {
  if (typeof rawFraction === 'number' && Number.isFinite(rawFraction)) {
    if (rawFraction < -0.0001 || rawFraction > 1.0001) return null;
    return clampFraction(rawFraction);
  }
  if (rawFraction === undefined || rawFraction === null) {
    if (resetTimeMs > now) return 0;
  }
  return null;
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
      if (fraction === null) continue;

      const windowName = bucketKey.endsWith('-weekly') ? 'weekly' : '5h';
      const nextItem = {
        id: `${scope}::${bucketKey}`,
        bucketId: bucketKey,
        group: groupName || (bucketKey.startsWith('gemini-') ? 'Gemini Models' : 'Third-Party Models'),
        window: windowName,
        fraction,
        resetTimeMs,
        atMs: now
      };

      const existing = byKey.get(bucketKey);
      if (!existing || nextItem.fraction < existing.fraction) {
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
    const hasExplicitFraction = typeof qi.remainingFraction === 'number' && Number.isFinite(qi.remainingFraction);
    const fraction = parseRemainingFraction(qi.remainingFraction, resetTimeMs, now);
    if (fraction === null) continue;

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
        if (!worstExplicitWeekly || candidate.fraction < worstExplicitWeekly.fraction) worstExplicitWeekly = candidate;
      } else if (!worstInferredWeekly || candidate.fraction < worstInferredWeekly.fraction) {
        worstInferredWeekly = candidate;
      }
    } else if (hasExplicitFraction) {
      if (!worstExplicit5h || candidate.fraction < worstExplicit5h.fraction) worstExplicit5h = candidate;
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
 */
export async function fetchQuotaBucketsFromLs({
  lsAddress,
  csrfToken,
  accountEmail = '',
  resolveAccountEmail = false,
  fallbackAccountEmail = '',
  env = process.env,
  fetcher = globalThis.fetch,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  now = Date.now()
} = {}) {
  const token = String(csrfToken ?? env?.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
  if (!token) {
    return { ok: false, skipped: true, reason: 'missing_csrf_token', source: '', accountEmail: '', buckets: [] };
  }
  const rawAddr = lsAddress ?? env?.ANTIGRAVITY_LS_ADDRESS ?? DEFAULT_LS_ADDRESS;
  const origin = resolveSafeLsOrigin(rawAddr);
  if (!origin) {
    return { ok: false, skipped: true, reason: 'invalid_ls_address', source: '', accountEmail: '', buckets: [] };
  }
  if (typeof fetcher !== 'function') {
    return { ok: false, skipped: true, reason: 'missing_fetcher', source: '', accountEmail: '', buckets: [] };
  }

  const effectiveTimeout = Math.max(500, Math.min(30000, Number(timeoutMs) || DEFAULT_FETCH_TIMEOUT_MS));
  const explicitEmail = normalizeAccountEmail(accountEmail);
  const fallbackEmail = normalizeAccountEmail(fallbackAccountEmail);

  try {
    const summaryRes = await callLsJsonRpc(origin, 'RetrieveUserQuotaSummary', token, {
      fetcher,
      timeoutMs: effectiveTimeout
    });
    if (summaryRes.ok && summaryRes.data) {
      let resolvedEmail = explicitEmail || parseUserStatusAccountEmail(summaryRes.data);
      if (!resolvedEmail && resolveAccountEmail) {
        try {
          const userStatusRes = await callLsJsonRpc(origin, 'GetUserStatus', token, {
            fetcher,
            timeoutMs: Math.min(effectiveTimeout, 3000)
          });
          if (userStatusRes.ok && userStatusRes.data) {
            resolvedEmail = parseUserStatusAccountEmail(userStatusRes.data);
          }
        } catch {
          // 账号邮箱辅助查询失败时回退上次已知邮箱或默认前缀
        }
        if (!resolvedEmail) resolvedEmail = fallbackEmail;
      }
      const buckets = parseQuotaSummaryResponse(summaryRes.data, { now, accountEmail: resolvedEmail });
      const hasGemini = buckets.some((b) => b.bucketId === 'gemini-5h' || b.bucketId === 'gemini-weekly');
      if (hasGemini) {
        return {
          ok: true,
          skipped: false,
          reason: '',
          source: 'RetrieveUserQuotaSummary',
          accountEmail: resolvedEmail,
          buckets
        };
      }
    }
  } catch {
    // 主端点网络/超时异常时继续尝试 GetUserStatus 降级兜底
  }

  try {
    const statusRes = await callLsJsonRpc(origin, 'GetUserStatus', token, {
      fetcher,
      timeoutMs: effectiveTimeout
    });
    if (statusRes.ok && statusRes.data) {
      const detectedEmail = resolveAccountEmail ? parseUserStatusAccountEmail(statusRes.data) : '';
      const resolvedEmail = explicitEmail || detectedEmail || (resolveAccountEmail ? fallbackEmail : '');
      const buckets = parseUserStatusFallbackResponse(statusRes.data, { now, accountEmail: resolvedEmail });
      if (buckets.length > 0) {
        return {
          ok: true,
          skipped: false,
          reason: '',
          source: 'GetUserStatus',
          accountEmail: resolvedEmail,
          buckets
        };
      }
    }
    return {
      ok: false,
      skipped: false,
      reason: statusRes.status ? `ls_http_${statusRes.status}` : 'empty_quota_response',
      source: '',
      accountEmail: '',
      buckets: []
    };
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      reason: String(err?.name === 'TimeoutError' ? 'timeout' : (err?.message || 'fetch_failed')).slice(0, 120),
      source: '',
      accountEmail: '',
      buckets: []
    };
  }
}

/**
 * 创建增量本地可见消费观察器：基于 conversations/*.db 的水位指纹缓存，按毫秒区间统计各池可见开销
 * - 仅重读自上次刷新后水位变化过的会话数据库，稳态单次刷新耗时毫秒级
 * - 全链路 Fail-Open，目录缺失或单库损坏绝不中断额度采样
 */
export function createLocalUsageObserver({
  appDataDir,
  getPricingRates = null,
  maxCachedConvs = MAX_OBSERVER_CACHED_CONVS,
  maxScanFiles = MAX_OBSERVER_SCAN_FILES
} = {}) {
  const convCache = new Map();
  let lastRefreshMs = 0;
  let lastPricingKey = '';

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

  function refresh(now = Date.now(), minWindowStartMs = now - SEVEN_DAYS_MS - 3600 * 1000) {
    const safeMinMs = Number.isFinite(minWindowStartMs) ? minWindowStartMs : now - SEVEN_DAYS_MS;
    const convDir = join(getAntigravityRoot(appDataDir), 'conversations');
    if (!existsSync(convDir)) {
      convCache.clear();
      lastRefreshMs = now;
      return;
    }

    const activeRates = resolveCurrentRates();
    const pricingKey = activeRates.length > 0
      ? activeRates.map((r) => `${r.model}:${r.input}:${r.cache}:${r.output}:${r.until || ''}`).join('|')
      : '';
    if (pricingKey !== lastPricingKey) {
      convCache.clear();
      lastPricingKey = pricingKey;
    }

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
        const gens = readConversationGenerations(item.convId, { appDataDir });
        if (!Array.isArray(gens) || gens.length === 0) {
          convCache.set(item.convId, { fingerprint: item.fingerprint, mtimeMs: item.mtimeMs, entries: [] });
          continue;
        }
        const steps = readConversationSteps(item.convId, { appDataDir });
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
    lastRefreshMs = now;
  }

  function measureRange(poolKey, startMs, endMs, { accountEmail = '', timeline = null } = {}) {
    let observedCost = 0;
    let observedTokens = 0;
    let observedRequests = 0;
    let unpricedRequests = 0;
    if (!poolKey || !Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) {
      return { observedCost: 0, observedTokens: 0, observedRequests: 0, unpricedRequests: 0 };
    }
    const normEmail = normalizeAccountEmail(accountEmail);
    const safeTimeline = Array.isArray(timeline) ? timeline : [];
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
        observedTokens += e.tokens;
        observedRequests += 1;
        if (e.cost === null) {
          unpricedRequests += 1;
        } else {
          observedCost += e.cost;
        }
      }
    }
    return {
      observedCost: roundNum(observedCost, 6),
      observedTokens: Math.round(observedTokens),
      observedRequests,
      unpricedRequests
    };
  }

  return {
    refresh,
    measureRange,
    getLastRefreshMs: () => lastRefreshMs,
    getCachedCount: () => convCache.size
  };
}

function normalizeObservation(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const observedCost = Number(raw.observedCost);
  const observedTokens = Number(raw.observedTokens);
  const observedRequests = Number(raw.observedRequests);
  const unpricedRequests = Number(raw.unpricedRequests ?? 0);
  if (!Number.isFinite(observedCost) || !Number.isFinite(observedTokens) || !Number.isFinite(observedRequests)) {
    return null;
  }
  return {
    observedCost: roundNum(Math.max(0, observedCost), 6),
    observedTokens: Math.max(0, Math.round(observedTokens)),
    observedRequests: Math.max(0, Math.round(observedRequests)),
    unpricedRequests: Number.isFinite(unpricedRequests) && unpricedRequests > 0 ? Math.round(unpricedRequests) : 0
  };
}

function hasCheckpointObservation(cp) {
  return Boolean(
    cp &&
    Number.isFinite(Number(cp.observedCost)) &&
    Number.isFinite(Number(cp.observedTokens)) &&
    Number.isFinite(Number(cp.observedRequests))
  );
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

/**
 * 基于单周期 checkpoint 序列执行分段增量回归校准与跨设备/暗扣缺口识别（对齐 agy-powertools 算法）
 */
export function analyzeQuotaCycle(record, { currentObservation = null, now = Date.now() } = {}) {
  const cps = Array.isArray(record?.checkpoints) ? record.checkpoints : [];
  const lastCp = cps.length > 0 ? cps[cps.length - 1] : null;
  const fraction = lastCp && Number.isFinite(Number(lastCp.fraction))
    ? clampFraction(Number(lastCp.fraction))
    : 1;
  const resetTimeMs = Number(record?.resetTimeMs || 0);
  const windowMs = getWindowDurationMs(record?.window, record?.bucketId || record?.id);
  const cycleStartMs = Number.isFinite(Number(record?.cycleStartMs)) && Number(record.cycleStartMs) > 0
    ? Number(record.cycleStartMs)
    : (resetTimeMs > 0 ? resetTimeMs - windowMs : Math.max(0, now - windowMs));

  const normCurObs = normalizeObservation(currentObservation);
  const observedPoints = cps.filter(hasCheckpointObservation).map((cp) => ({
    atMs: Number(cp.atMs || 0),
    fraction: clampFraction(Number(cp.fraction)),
    observedCost: Math.max(0, Number(cp.observedCost)),
    observedTokens: Math.max(0, Number(cp.observedTokens)),
    observedRequests: Math.max(0, Number(cp.observedRequests)),
    unpricedRequests: Math.max(0, Number(cp.unpricedRequests || 0))
  }));

  let hasRemoteGap = Boolean(record?.hasRemoteGap);
  let remoteGapLocked = Boolean(record?.remoteGapLocked);

  if (observedPoints.length === 0 && !normCurObs) {
    return {
      cycleStartMs,
      observedCostUsd: null,
      observedTokens: null,
      observedRequests: null,
      unpricedRequests: 0,
      estimateUsd: null,
      usdPerPct: null,
      remainingUsd: null,
      estimateTokens: null,
      remainingTokens: null,
      confidence: 'unknown',
      hasRemoteGap,
      remoteGapLocked
    };
  }

  const points = observedPoints.slice();
  if (normCurObs) {
    const tail = points[points.length - 1];
    const sampleAt = Number(record?.lastAt || now);
    if (
      !tail ||
      sampleAt > tail.atMs ||
      Math.abs(fraction - tail.fraction) >= 1e-9 ||
      normCurObs.observedRequests !== tail.observedRequests ||
      normCurObs.observedTokens !== tail.observedTokens
    ) {
      points.push({
        atMs: sampleAt,
        fraction,
        ...normCurObs
      });
    }
  }

  const latestPoint = points[points.length - 1];
  const totalDelta = Math.max(0, 1 - latestPoint.fraction);
  let effectiveObservedCost = latestPoint.observedCost;
  let effectiveObservedTokens = latestPoint.observedTokens;
  let effectiveObservedRequests = latestPoint.observedRequests;
  let effectiveDelta = totalDelta;
  let estimateUsd = null;
  let estimateTokens = null;

  if (totalDelta > 0) {
    if (!hasRemoteGap && points[0].fraction < REMOTE_GAP_ANCHOR_MAX_FRAC && points[0].observedRequests === 0) {
      hasRemoteGap = true;
    }

    let historyRegressed = false;
    for (let i = 1; i < points.length; i++) {
      const prev = points[i - 1];
      const cur = points[i];
      const dFrac = prev.fraction - cur.fraction;
      const dReqs = cur.observedRequests - prev.observedRequests;
      const dtMs = cur.atMs - prev.atMs;
      if (dReqs < 0 || cur.observedTokens < prev.observedTokens) {
        historyRegressed = true;
        break;
      }
      if (dFrac >= REMOTE_GAP_FRAC_DROP - 1e-9 && dReqs === 0 && dtMs >= REMOTE_GAP_MIN_INTERVAL_MS) {
        hasRemoteGap = true;
        remoteGapLocked = true;
      }
    }

    let segDelta = 0;
    let segCost = 0;
    let segTokens = 0;
    let segReqs = 0;
    let segCostComplete = true;

    if (historyRegressed && !hasRemoteGap && points[0].observedRequests > 0) {
      segDelta = Math.max(0, 1 - points[0].fraction);
      segCost = points[0].observedCost;
      segTokens = points[0].observedTokens;
      segReqs = points[0].observedRequests;
      segCostComplete = points[0].unpricedRequests === 0;
    }

    for (let i = 1; i < points.length; i++) {
      const prev = points[i - 1];
      const cur = points[i];
      const dFrac = prev.fraction - cur.fraction;
      const dCost = cur.observedCost - prev.observedCost;
      const dTok = cur.observedTokens - prev.observedTokens;
      const dReqs = cur.observedRequests - prev.observedRequests;
      if (dFrac > 0 && dReqs > 0 && dTok > 0) {
        segDelta += dFrac;
        segCost += Math.max(0, dCost);
        segTokens += dTok;
        segReqs += dReqs;
        const dUnpriced = cur.unpricedRequests - prev.unpricedRequests;
        if (dUnpriced !== 0 || dCost < 0) {
          segCostComplete = false;
        }
      }
    }

    const hasValidIncremental = segDelta >= 0.01 - 1e-9 && segReqs >= 3 && segTokens > 0;
    if (hasValidIncremental) {
      effectiveObservedRequests = segReqs;
      effectiveObservedCost = segCost;
      effectiveObservedTokens = segTokens;
      effectiveDelta = segDelta;
      if (segCostComplete && segCost > 0) {
        estimateUsd = segCost / segDelta;
      }
      estimateTokens = segTokens / segDelta;
    } else if (hasRemoteGap || historyRegressed) {
      effectiveObservedRequests = segReqs;
      effectiveObservedCost = segCost;
      effectiveObservedTokens = segTokens;
      effectiveDelta = segDelta;
    } else if (totalDelta >= 0.01 - 1e-9 && latestPoint.observedRequests >= 3 && latestPoint.observedTokens > 0) {
      if (latestPoint.unpricedRequests === 0 && latestPoint.observedCost > 0) {
        estimateUsd = latestPoint.observedCost / totalDelta;
      }
      estimateTokens = latestPoint.observedTokens / totalDelta;
    }
  }

  const safeEstimateUsd = estimateUsd !== null && Number.isFinite(estimateUsd) ? roundNum(estimateUsd, 2) : null;
  const usdPerPct = estimateUsd !== null && Number.isFinite(estimateUsd) ? roundNum(estimateUsd / 100, 4) : null;
  const remainingUsd = estimateUsd !== null && Number.isFinite(estimateUsd) ? roundNum(estimateUsd * latestPoint.fraction, 2) : null;
  const safeEstimateTokens = estimateTokens !== null && Number.isFinite(estimateTokens) ? Math.round(estimateTokens) : null;
  const remainingTokens = estimateTokens !== null && Number.isFinite(estimateTokens) ? Math.round(estimateTokens * latestPoint.fraction) : null;
  const hasEstimate = safeEstimateUsd !== null || safeEstimateTokens !== null;
  const confidence = !hasEstimate
    ? 'unknown'
    : (effectiveDelta >= 0.05 - 1e-9 && effectiveObservedRequests >= 8 ? 'medium' : 'low');

  return {
    cycleStartMs,
    observedCostUsd: roundNum(latestPoint.observedCost, 4),
    observedTokens: Math.round(latestPoint.observedTokens),
    observedRequests: Math.round(latestPoint.observedRequests),
    unpricedRequests: Math.round(latestPoint.unpricedRequests),
    estimateUsd: safeEstimateUsd,
    usdPerPct,
    remainingUsd,
    estimateTokens: safeEstimateTokens,
    remainingTokens,
    confidence,
    hasRemoteGap,
    remoteGapLocked
  };
}

function isSameCycleRecord(prevRecord, nextBucket) {
  if (!prevRecord || prevRecord.id !== nextBucket.id) return false;
  const prevReset = Number(prevRecord.resetTimeMs || 0);
  const nextReset = Number(nextBucket.resetTimeMs || 0);
  if (prevReset > 0 && nextReset > 0) {
    return Math.abs(prevReset - nextReset) <= RESET_TIME_TOLERANCE_MS;
  }
  if (prevReset === 0 && nextReset === 0) {
    const cps = Array.isArray(prevRecord.checkpoints) ? prevRecord.checkpoints : [];
    const lastFrac = cps.length > 0 ? Number(cps[cps.length - 1]?.fraction) : NaN;
    if (!Number.isFinite(lastFrac)) return false;
    return nextBucket.fraction <= lastFrac + 0.05;
  }
  // 原先满额未分配 resetTimeMs（0），刚开始消耗时平滑升级为同一周期，避免留下空记录（限定同窗口时间范围内）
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

/**
 * 锁内原子合并并写入天工自有 quota-samples.json：
 * - 按（账号/桶 + 重置周期）独立留档，换周期时旧周期标为 active: false 保留最近 14 天（上限 128 条）
 * - 余额发生有效变动（>= 0.05%）才追加 checkpoint，余额不动时仅刷新 lastAt 与校准统计，避免挂机挤爆采样点
 * - 若传入 observeUsage / usageObserver，为每个变化点锚定同期本机可见消费并输出分段校准与缺口标识
 */
export function mergeAndSaveQuotaSamples(
  buckets,
  {
    quotaSamplesPath,
    dataDir,
    appDataDir,
    accountEmail = '',
    observeUsage = null,
    usageObserver = null,
    now = Date.now()
  } = {}
) {
  if (!Array.isArray(buckets) || buckets.length === 0) return null;
  const targetPath = quotaSamplesPath || getDefaultQuotaSamplesPath({ dataDir, appDataDir });
  if (!targetPath) return null;

  return withFileLockSync(`${targetPath}.lock`, () => {
    let existing = [];
    try {
      const raw = readFileSyncWithRetry(targetPath);
      if (raw !== null) {
        const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
        if (Array.isArray(parsed)) existing = parsed;
      }
    } catch {
      existing = [];
    }

    // 过滤超期记录（14 天内保留活跃与历史周期）
    const records = [];
    const knownEmails = new Set();
    for (const item of existing) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id) continue;
      const lastAt = Number(item.lastAt || 0);
      const resetAt = Number(item.resetTimeMs || 0);
      const refMs = Math.max(lastAt, resetAt);
      if (refMs > 0 && now - refMs > STALE_RECORD_TTL_MS) continue;
      const recEmail = normalizeAccountEmail(extractRecordAccountScope(item.id));
      if (recEmail) knownEmails.add(recEmail);
      records.push({ ...item });
    }

    // 解析本次采样的活跃账号邮箱并更新多账号切换时间轴
    let activeEmail = normalizeAccountEmail(accountEmail);
    if (!activeEmail) {
      for (const b of buckets) {
        const candidate = normalizeAccountEmail(extractRecordAccountScope(b?.id));
        if (candidate) {
          activeEmail = candidate;
          break;
        }
      }
    }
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

    // 切号防串号：当明确识别出当前活跃账号邮箱时，将其他账号前缀（含旧 tiangong::）的活跃记录全部归档为 active: false
    if (activeEmail) {
      for (let i = 0; i < records.length; i++) {
        if (records[i].active === true && extractRecordAccountScope(records[i].id) !== activeEmail) {
          records[i] = { ...records[i], active: false };
        }
      }
    }

    // 若传入本地消费观察器，单次合并前统一增量刷新一次
    if (usageObserver && typeof usageObserver.refresh === 'function') {
      let minCycleStart = now - SEVEN_DAYS_MS - 3600 * 1000;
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
            timeline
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
              timeline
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
      const sampleAt = Number(nextBucket.atMs || now);
      const frac = clampFraction(Number(nextBucket.fraction));
      const nextReset = Number(nextBucket.resetTimeMs || 0);
      const maxCheckpoints = getMaxCheckpointsForRecord(nextBucket.window, nextBucket.bucketId);

      // 定位同一周期记录（优先命中最近采样的匹配记录）；若进入新周期，将同 id 的旧周期记录置为 active: false 保留
      let matchedIdx = -1;
      for (let i = records.length - 1; i >= 0; i--) {
        if (isSameCycleRecord(records[i], nextBucket)) {
          if (matchedIdx < 0 || Number(records[i].lastAt || 0) > Number(records[matchedIdx].lastAt || 0)) {
            matchedIdx = i;
          }
        }
      }
      for (let i = 0; i < records.length; i++) {
        if (i !== matchedIdx && records[i].id === nextBucket.id && records[i].active) {
          records[i] = { ...records[i], active: false };
        }
      }

      const prev = matchedIdx >= 0 ? records[matchedIdx] : null;
      const cycleStartMs = prev && Number.isFinite(Number(prev.cycleStartMs)) && Number(prev.cycleStartMs) > 0 && nextReset > 0 && Math.abs(Number(prev.resetTimeMs || 0) - nextReset) <= RESET_TIME_TOLERANCE_MS
        ? Number(prev.cycleStartMs)
        : computeCycleStartMs(nextBucket, records, sampleAt);

      const curObs = resolveUsage(nextBucket, cycleStartMs, sampleAt);
      const currentCp = buildCheckpoint(sampleAt, frac, curObs);

      let persistedRemoteGap = Boolean(prev?.hasRemoteGap);
      let remoteGapLocked = Boolean(prev?.remoteGapLocked);
      let checkpoints;

      if (prev && Array.isArray(prev.checkpoints) && prev.checkpoints.length > 0) {
        // 对齐 agy-powertools：若历史点因 SQLite 延迟写入偏小，按原时间点自动补全回算；并折叠旧版冗余平直心跳点
        const rawPrev = dedupeFlatCheckpoints(
          prev.checkpoints.filter((cp) => cp && Number.isFinite(Number(cp.atMs)) && Number.isFinite(Number(cp.fraction)))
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
        // 余额无有效变化（< 0.05%）时不追加新点，仅更新记录顶层 lastAt 与最新校准结果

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

      const draftRecord = {
        id: nextBucket.id,
        active: true,
        bucketId: nextBucket.bucketId,
        group: nextBucket.group,
        window: nextBucket.window,
        cycleStartMs,
        lastAt: sampleAt,
        resetTimeMs: nextReset,
        checkpoints,
        ...(persistedRemoteGap ? { hasRemoteGap: true } : {}),
        ...(remoteGapLocked ? { remoteGapLocked: true } : {})
      };

      const calibration = analyzeQuotaCycle(draftRecord, { currentObservation: curObs, now: sampleAt });
      const finalRecord = {
        id: draftRecord.id,
        active: true,
        bucketId: draftRecord.bucketId,
        group: draftRecord.group,
        window: draftRecord.window,
        cycleStartMs: calibration.cycleStartMs,
        lastAt: sampleAt,
        resetTimeMs: nextReset,
        checkpoints,
        ...(calibration.hasRemoteGap ? { hasRemoteGap: true } : {}),
        ...(calibration.remoteGapLocked ? { remoteGapLocked: true } : {}),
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

      if (matchedIdx >= 0) {
        records[matchedIdx] = finalRecord;
      } else {
        records.push(finalRecord);
      }
    }

    // 限制历史总条数：始终保留全部 active 记录，非活跃旧周期按 lastAt 降序截取
    let bounded = records;
    if (records.length > MAX_STORED_RECORDS) {
      const actives = records.filter((r) => r.active === true);
      const archived = records
        .filter((r) => r.active !== true)
        .sort((a, b) => Number(b.lastAt || 0) - Number(a.lastAt || 0))
        .slice(0, Math.max(0, MAX_STORED_RECORDS - actives.length));
      bounded = [...actives, ...archived];
    }

    // 排序：按 id 升序；同 id 下 active: true 排最前，旧周期按 lastAt 降序紧随其后（兼容既有 .find(x => x.id === ...) 用法）
    bounded.sort((a, b) => {
      const idCmp = a.id.localeCompare(b.id);
      if (idCmp !== 0) return idCmp;
      const actDiff = (b.active === true ? 1 : 0) - (a.active === true ? 1 : 0);
      if (actDiff !== 0) return actDiff;
      return Number(b.lastAt || 0) - Number(a.lastAt || 0);
    });

    atomicWriteFileSync(targetPath, JSON.stringify(bounded, null, 2) + '\n');
    return { path: targetPath, records: bounded };
  });
}

function getLatestGeminiSampleAgeMs({ quotaSamplesPath, dataDir, appDataDir, now }) {
  const filePath = quotaSamplesPath || getDefaultQuotaSamplesPath({ dataDir, appDataDir });
  if (!filePath || !existsSync(filePath)) return Infinity;
  const snapshot = readQuotaSamples({
    quotaSamplesPath: filePath,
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
  env = process.env,
  fetcher = globalThis.fetch,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  now = Date.now()
} = {}) {
  const targetPath = quotaSamplesPath || getDefaultQuotaSamplesPath({ dataDir, appDataDir });
  if (minIntervalMs > 0) {
    const ageMs = getLatestGeminiSampleAgeMs({ quotaSamplesPath: targetPath, dataDir, appDataDir, now });
    if (ageMs < minIntervalMs) {
      const cached = readQuotaSamples({
        quotaSamplesPath: targetPath,
        dataDir,
        appDataDir,
        freshnessMinutes,
        now
      });
      return { ok: true, skipped: true, reason: 'fresh_cache', source: 'cache', accountEmail: cached.accountEmail || '', quota: cached };
    }
  }

  const fetched = await fetchQuotaBucketsFromLs({
    lsAddress,
    csrfToken,
    accountEmail,
    resolveAccountEmail,
    fallbackAccountEmail,
    env,
    fetcher,
    timeoutMs,
    now
  });

  if (!fetched.ok || fetched.buckets.length === 0) {
    const fallbackSnapshot = readQuotaSamples({
      quotaSamplesPath: targetPath,
      dataDir,
      appDataDir,
      freshnessMinutes,
      now
    });
    return {
      ok: false,
      skipped: Boolean(fetched.skipped),
      reason: fetched.reason || 'no_buckets',
      source: '',
      accountEmail: fallbackSnapshot.accountEmail || '',
      quota: fallbackSnapshot
    };
  }

  const effectiveObserver = usageObserver || (
    !observeUsage && (enableUsageObservation || Boolean(appDataDir))
      ? createLocalUsageObserver({ appDataDir })
      : null
  );

  try {
    mergeAndSaveQuotaSamples(fetched.buckets, {
      quotaSamplesPath: targetPath,
      dataDir,
      appDataDir,
      accountEmail: fetched.accountEmail || accountEmail,
      observeUsage,
      usageObserver: effectiveObserver,
      now
    });
  } catch (err) {
    const fallbackSnapshot = readQuotaSamples({
      quotaSamplesPath: targetPath,
      dataDir,
      appDataDir,
      freshnessMinutes,
      now
    });
    return {
      ok: false,
      skipped: false,
      reason: String(err?.message || 'save_failed').slice(0, 120),
      source: fetched.source,
      accountEmail: fetched.accountEmail || '',
      quota: fallbackSnapshot
    };
  }

  const latest = readQuotaSamples({
    quotaSamplesPath: targetPath,
    dataDir,
    appDataDir,
    freshnessMinutes,
    now
  });
  return {
    ok: true,
    skipped: false,
    reason: '',
    source: fetched.source,
    accountEmail: fetched.accountEmail || latest.accountEmail || '',
    quota: latest
  };
}

/**
 * 启动后台定时额度采集器（Sidecar 主采集 60s；MCP 兜底 90s 且仅在文件陈旧时补采）
 */
export function startQuotaSampler({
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
  onSampled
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
  const sharedUsageObserver = !observeUsage && (enableUsageObservation || Boolean(appDataDir))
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

    inFlight = sampleQuotaOnce({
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
        lastError = String(err?.message || 'unexpected_error');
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
