/**
 * 天工（TianGong）独立 Antigravity 额度采样引擎（零第三方依赖）
 * - 直接调用本机 Antigravity Language Server 标准只读端点 RetrieveUserQuotaSummary
 *   （缺省或不支持时自动降级至 GetUserStatus 提取 Gemini 窗口余额）
 * - 兼容 Protobuf3 JSON 零值省略（remainingFraction 省略且存在未来 resetTime 时识别为 0%）
 * - 跨进程文件锁 + 原子落盘至 ${PLUGIN_DATA}/quota-samples.json，彻底摆脱第三方插件依赖
 * - 全链路 Fail-Open：缺少凭据、离线、超时或接口异常绝不影响插件核心功能
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  atomicWriteFileSync,
  readFileSyncWithRetry,
  withFileLockSync
} from './atomic-fs.mjs';
import { getDefaultQuotaSamplesPath, readQuotaSamples } from './antigravity-db.mjs';

export const DEFAULT_LS_ADDRESS = 'localhost:5387';
export const DEFAULT_POLL_INTERVAL_MS = 60 * 1000;
export const MCP_FALLBACK_POLL_INTERVAL_MS = 90 * 1000;
export const MCP_FALLBACK_MIN_INTERVAL_MS = 85 * 1000;

const DEFAULT_FETCH_TIMEOUT_MS = 5000;
const MIN_CHECKPOINT_INTERVAL_MS = 30 * 1000;
const MAX_CHECKPOINTS_PER_BUCKET = 40;
const RESET_TIME_TOLERANCE_MS = 60 * 1000;
const STALE_RECORD_TTL_MS = 14 * 24 * 3600 * 1000;
const ALLOWED_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const LS_SERVICE_PREFIX = '/exa.language_server_pb.LanguageServerService';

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
export function parseQuotaSummaryResponse(body, { now = Date.now() } = {}) {
  const groups = Array.isArray(body?.response?.groups)
    ? body.response.groups
    : (Array.isArray(body?.groups) ? body.groups : []);
  if (groups.length === 0) return [];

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
        id: `tiangong::${bucketKey}`,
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
export function parseUserStatusFallbackResponse(body, { now = Date.now() } = {}) {
  const configs = body?.userStatus?.cascadeModelConfigData?.clientModelConfigs;
  if (!Array.isArray(configs) || configs.length === 0) return [];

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
    const candidate = {
      id: isWeekly ? 'tiangong::gemini-weekly' : 'tiangong::gemini-5h',
      bucketId: isWeekly ? 'gemini-weekly' : 'gemini-5h',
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
  env = process.env,
  fetcher = globalThis.fetch,
  timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  now = Date.now()
} = {}) {
  const token = String(csrfToken ?? env?.ANTIGRAVITY_CSRF_TOKEN ?? '').trim();
  if (!token) {
    return { ok: false, skipped: true, reason: 'missing_csrf_token', source: '', buckets: [] };
  }
  const rawAddr = lsAddress ?? env?.ANTIGRAVITY_LS_ADDRESS ?? DEFAULT_LS_ADDRESS;
  const origin = resolveSafeLsOrigin(rawAddr);
  if (!origin) {
    return { ok: false, skipped: true, reason: 'invalid_ls_address', source: '', buckets: [] };
  }
  if (typeof fetcher !== 'function') {
    return { ok: false, skipped: true, reason: 'missing_fetcher', source: '', buckets: [] };
  }

  const effectiveTimeout = Math.max(500, Math.min(30000, Number(timeoutMs) || DEFAULT_FETCH_TIMEOUT_MS));

  try {
    const summaryRes = await callLsJsonRpc(origin, 'RetrieveUserQuotaSummary', token, {
      fetcher,
      timeoutMs: effectiveTimeout
    });
    if (summaryRes.ok && summaryRes.data) {
      const buckets = parseQuotaSummaryResponse(summaryRes.data, { now });
      const hasGemini = buckets.some((b) => b.bucketId === 'gemini-5h' || b.bucketId === 'gemini-weekly');
      if (hasGemini) {
        return { ok: true, skipped: false, reason: '', source: 'RetrieveUserQuotaSummary', buckets };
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
      const buckets = parseUserStatusFallbackResponse(statusRes.data, { now });
      if (buckets.length > 0) {
        return { ok: true, skipped: false, reason: '', source: 'GetUserStatus', buckets };
      }
    }
    return {
      ok: false,
      skipped: false,
      reason: statusRes.status ? `ls_http_${statusRes.status}` : 'empty_quota_response',
      source: '',
      buckets: []
    };
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      reason: String(err?.name === 'TimeoutError' ? 'timeout' : (err?.message || 'fetch_failed')).slice(0, 120),
      source: '',
      buckets: []
    };
  }
}

function isSameQuotaWindow(prevRecord, nextBucket) {
  const prevReset = Number(prevRecord?.resetTimeMs || 0);
  const nextReset = Number(nextBucket?.resetTimeMs || 0);
  if (prevReset > 0 && nextReset > 0) {
    return Math.abs(prevReset - nextReset) <= RESET_TIME_TOLERANCE_MS;
  }
  if (prevReset === 0 && nextReset === 0) {
    const cps = Array.isArray(prevRecord?.checkpoints) ? prevRecord.checkpoints : [];
    const lastFrac = cps.length > 0 ? Number(cps[cps.length - 1]?.fraction) : NaN;
    if (!Number.isFinite(lastFrac)) return false;
    return nextBucket.fraction <= lastFrac + 0.05;
  }
  return false;
}

/**
 * 锁内原子合并并写入天工自有 quota-samples.json（保留单周期内滚动 checkpoint，换周期自动重置）
 */
export function mergeAndSaveQuotaSamples(
  buckets,
  { quotaSamplesPath, dataDir, appDataDir, now = Date.now() } = {}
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

    const byId = new Map();
    for (const item of existing) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id) continue;
      const lastAt = Number(item.lastAt || 0);
      if (lastAt > 0 && now - lastAt > STALE_RECORD_TTL_MS) continue;
      byId.set(item.id, item);
    }

    for (const nextBucket of buckets) {
      if (!nextBucket || typeof nextBucket.id !== 'string') continue;
      const sampleAt = Number(nextBucket.atMs || now);
      const frac = clampFraction(Number(nextBucket.fraction));
      const prev = byId.get(nextBucket.id);

      let checkpoints;
      if (prev && isSameQuotaWindow(prev, nextBucket) && Array.isArray(prev.checkpoints) && prev.checkpoints.length > 0) {
        checkpoints = prev.checkpoints.slice();
        const lastCp = checkpoints[checkpoints.length - 1];
        const elapsed = sampleAt - Number(lastCp?.atMs || 0);
        const changed = Math.abs(frac - Number(lastCp?.fraction ?? -1)) >= 0.0005;
        if (elapsed >= MIN_CHECKPOINT_INTERVAL_MS || changed) {
          checkpoints.push({ atMs: sampleAt, fraction: frac });
          if (checkpoints.length > MAX_CHECKPOINTS_PER_BUCKET) {
            checkpoints.splice(0, checkpoints.length - MAX_CHECKPOINTS_PER_BUCKET);
          }
        } else {
          checkpoints[checkpoints.length - 1] = { atMs: sampleAt, fraction: frac };
        }
      } else {
        checkpoints = [{ atMs: sampleAt, fraction: frac }];
      }

      byId.set(nextBucket.id, {
        id: nextBucket.id,
        active: true,
        bucketId: nextBucket.bucketId,
        group: nextBucket.group,
        window: nextBucket.window,
        lastAt: sampleAt,
        resetTimeMs: Number(nextBucket.resetTimeMs || 0),
        checkpoints
      });
    }

    const merged = Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
    atomicWriteFileSync(targetPath, JSON.stringify(merged, null, 2) + '\n');
    return { path: targetPath, records: merged };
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
      return { ok: true, skipped: true, reason: 'fresh_cache', source: 'cache', quota: cached };
    }
  }

  const fetched = await fetchQuotaBucketsFromLs({
    lsAddress,
    csrfToken,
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
      quota: fallbackSnapshot
    };
  }

  try {
    mergeAndSaveQuotaSamples(fetched.buckets, {
      quotaSamplesPath: targetPath,
      dataDir,
      appDataDir,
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
      env,
      fetcher,
      now
    })
      .then((res) => {
        if (!stopped && res?.ok && !res.skipped && typeof onSampled === 'function') {
          try {
            onSampled(res.quota, res);
          } catch {
            // 忽略回调异常
          }
        }
        return res;
      })
      .catch(() => ({ ok: false, skipped: false, reason: 'unexpected_error', quota: null }))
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

  return {
    sampleNow,
    stop
  };
}
