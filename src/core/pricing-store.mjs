/**
 * 天工（TianGong）官方模型定价同步与本地缓存模块（零第三方依赖）
 * - 支持定时同步 Google AI Studio 官方定价 Markdown、Vertex Partner 合作模型定价页与 models.dev 通用目录
 * - 支持定时调价字段（until / next）与 promo / standard 费率解析
 * - 持久化至 ${PLUGIN_DATA}/pricing-cache.json（24h TTL，跨进程原子落盘）
 * - 全链路 Fail-Open：离线、超时或页面结构变更时无缝回落内置快照定价，绝不阻断核心功能
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  atomicWriteFileSync,
  readFileSyncWithRetry,
  withFileLockSync
} from './atomic-fs.mjs';
import { getPluginDataDir } from './settings.mjs';
import {
  MODELS_DEV_PRICING_SOURCE,
  isSubscriptionPlanProvider,
  lookupRateDetailInList,
  resolveEffectiveRate,
  setRuntimePricingRates,
  toValidRateNumber
} from './models.mjs';

export const OFFICIAL_PRICING_SOURCE = 'https://aistudio.google.com/docs/pricing';
export const PARTNER_PRICING_SOURCE = 'https://cloud.google.com/model-garden/partner-models/pricing';
export { MODELS_DEV_PRICING_SOURCE, resolveEffectiveRate };
export const DEFAULT_PRICING_TTL_MS = 24 * 3600 * 1000;
const SNAPSHOT_VERIFIED_AT = '2026-12-01';
const OFFICIAL_FETCH_TIMEOUT_MS = 10_000;
const PARTNER_FETCH_TIMEOUT_MS = 8_000;
const MODELS_DEV_FETCH_TIMEOUT_MS = 8_000;

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const PRIMARY_MAKER_PRIORITY = new Map([
  ['openai', 1],
  ['anthropic', 2],
  ['google', 3],
  ['deepseek', 4],
  ['alibaba', 5],
  ['alibaba-cn', 6],
  ['moonshotai', 7],
  ['moonshotai-cn', 8],
  ['zhipuai', 9],
  ['zai', 10],
  ['xai', 11],
  ['mistral', 12],
  ['meta', 13],
  ['minimax', 14],
  ['minimax-cn', 15],
  ['xiaomi', 16],
  ['cohere', 17],
  ['nvidia', 18]
]);

export const DEFAULT_PRICING_RATES = Object.freeze([
  Object.freeze({ model: 'gemini-4-neon', input: 3.0, cache: 0.15, output: 15.0, source: OFFICIAL_PRICING_SOURCE, verifiedAt: SNAPSHOT_VERIFIED_AT }),
  Object.freeze({ model: 'gemini-4-hydrogen', input: 1.5, cache: 0.075, output: 7.5, source: OFFICIAL_PRICING_SOURCE, verifiedAt: SNAPSHOT_VERIFIED_AT }),
  Object.freeze({ model: 'gemini-4-carbon', input: 2.0, cache: 0.1, output: 10.0, until: '2026-12-01', next: Object.freeze({ input: 4.0, cache: 0.2, output: 20.0 }), source: OFFICIAL_PRICING_SOURCE, verifiedAt: SNAPSHOT_VERIFIED_AT }),
  Object.freeze({ model: 'gemini-4-argon', input: 2.0, cache: 0.1, output: 10.0, until: '2026-12-01', next: Object.freeze({ input: 4.0, cache: 0.2, output: 20.0 }), source: OFFICIAL_PRICING_SOURCE, verifiedAt: SNAPSHOT_VERIFIED_AT }),
  Object.freeze({ model: 'gemini-3.8-flash', input: 0.5, cache: 0.15, output: 3.0, source: OFFICIAL_PRICING_SOURCE, verifiedAt: SNAPSHOT_VERIFIED_AT }),
  Object.freeze({ model: 'claude-opus-5-5', input: 4.0, cache: 0.2, output: 20.0, source: PARTNER_PRICING_SOURCE, verifiedAt: SNAPSHOT_VERIFIED_AT }),
  Object.freeze({ model: 'claude-sonnet-5-5', input: 2.0, cache: 0.1, output: 10.0, source: PARTNER_PRICING_SOURCE, verifiedAt: SNAPSHOT_VERIFIED_AT })
]);

export function getPricingCachePath(dataDir) {
  return join(getPluginDataDir(dataDir), 'pricing-cache.json');
}

function isPositiveRateNumber(v) {
  return toValidRateNumber(v) !== null;
}

function sanitizeRateEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const model = typeof raw.model === 'string' ? raw.model.trim().toLowerCase() : '';
  if (!model || UNSAFE_OBJECT_KEYS.has(model)) return null;
  const input = toValidRateNumber(raw.input);
  const cache = toValidRateNumber(raw.cache);
  const output = toValidRateNumber(raw.output);
  if (input === null || cache === null || output === null) {
    return null;
  }
  const out = {
    model,
    input,
    cache,
    output,
    source: typeof raw.source === 'string' && raw.source ? raw.source : OFFICIAL_PRICING_SOURCE,
    verifiedAt: typeof raw.verifiedAt === 'string' && raw.verifiedAt ? raw.verifiedAt : SNAPSHOT_VERIFIED_AT
  };
  if (typeof raw.provider === 'string' && raw.provider.trim()) {
    const provider = raw.provider.trim().toLowerCase();
    if (UNSAFE_OBJECT_KEYS.has(provider) || isSubscriptionPlanProvider(provider) || isSubscriptionPlanProvider(model)) {
      return null;
    }
    out.provider = provider;
  }
  if (typeof raw.canonical === 'string' && raw.canonical.trim()) {
    out.canonical = raw.canonical.trim().toLowerCase();
  }
  if (typeof raw.until === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.until) && raw.next && typeof raw.next === 'object') {
    const ni = toValidRateNumber(raw.next.input);
    const nc = toValidRateNumber(raw.next.cache);
    const no = toValidRateNumber(raw.next.output);
    if (ni !== null && nc !== null && no !== null) {
      out.until = raw.until;
      out.next = { input: ni, cache: nc, output: no };
    }
  }
  return out;
}

/**
 * 解析 Google AI Studio 官方定价 Markdown（支持 starting <Month DD, YYYY> 计划调价）
 */
export function parseOfficialPricingMarkdown(markdown, date = new Date().toISOString().slice(0, 10)) {
  if (typeof markdown !== 'string' || !markdown) return [];
  const rates = [];
  for (const section of markdown.split(/^## /m).slice(1)) {
    const idMatch = section.match(/id="(gemini-[^"]+)"/i);
    const id = idMatch ? idMatch[1].trim().toLowerCase() : '';
    if (!id || /image|live|tts|embedding|robotics/.test(id)) continue;
    const standard = section.split(/tab title="Standard"/)[1]?.split(/\{% \/tab %\}/)[0];
    if (!standard) continue;

    const extractPrices = (label) => {
      const chunk = standard.split(new RegExp(`\\* ${label}[^\\n]*\\n`, 'i'))[1]?.split(/\n\s*---/)[0];
      return chunk?.match(/\$([\d.]+)/g)?.map((s) => Number(s.slice(1))).filter(isPositiveRateNumber) || [];
    };

    const input = extractPrices('Input price');
    const output = extractPrices('Output price');
    const cache = extractPrices('Context caching price');
    if (!input.length || !output.length || !cache.length) continue;

    const entry = {
      model: id,
      input: input[0],
      cache: cache[0],
      output: output[0],
      source: OFFICIAL_PRICING_SOURCE,
      verifiedAt: date
    };

    const future = standard.match(/starting ([A-Z][a-z]+ \d{1,2}, \d{4})/i);
    if (future && input[1] != null && output[1] != null && cache[1] != null) {
      const parsedDate = new Date(`${future[1]} 00:00:00 UTC`);
      if (!Number.isNaN(parsedDate.getTime())) {
        entry.until = parsedDate.toISOString().slice(0, 10);
        entry.next = { input: input[1], cache: cache[1], output: output[1] };
      }
    }
    // 含多档位价格但无计划调价日期的模型留待细分，避免错误归价
    if (!entry.until && [input, output, cache].some((arr) => arr.length > 1)) continue;
    rates.push(entry);
  }
  return rates;
}

/**
 * 解析 Vertex Partner（Claude）官方价目 HTML
 */
export function parsePartnerPricingHtml(html, date = new Date().toISOString().slice(0, 10)) {
  if (typeof html !== 'string' || !html) return [];
  const matches = [];
  const re = />\s*(?:Claude\s+)?(Opus|Sonnet|Haiku)\s+(\d+(?:\.\d+)?)\s*</gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    matches.push({
      family: m[1].toLowerCase(),
      version: m[2].replace(/\./g, '-'),
      index: m.index
    });
  }
  const seen = new Set();
  const rates = [];
  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const id = `claude-${cur.family}-${cur.version}`;
    if (seen.has(id)) continue;
    const end = Math.min(i + 1 < matches.length ? matches[i + 1].index : html.length, cur.index + 6500);
    const text = html.slice(cur.index, end).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const input = Number(text.match(/\bInput\s*\$([\d.]+)/i)?.[1]);
    const output = Number(text.match(/\bOutput\s*\$([\d.]+)/i)?.[1]);
    const cache = Number(text.match(/\bCache\s+(?:Hit|Read)\s*\$([\d.]+)/i)?.[1]);
    if (isPositiveRateNumber(input) && isPositiveRateNumber(output) && isPositiveRateNumber(cache)) {
      seen.add(id);
      rates.push({
        model: id,
        input,
        cache,
        output,
        source: PARTNER_PRICING_SOURCE,
        verifiedAt: date
      });
    }
  }
  return rates;
}

/**
 * 解析 models.dev/api.json 通用模型定价目录作为第三源兜底（跳过订阅制 $0 套餐分支）
 */
export function parseModelsDevCatalog(jsonData, date = new Date().toISOString().slice(0, 10)) {
  let root = jsonData;
  if (typeof root === 'string') {
    try {
      root = JSON.parse(root.replace(/^\uFEFF/, ''));
    } catch {
      return [];
    }
  }
  if (!root || typeof root !== 'object' || Array.isArray(root)) return [];

  const rates = [];
  for (const rawPid of Object.keys(root)) {
    const pid = rawPid.trim().toLowerCase();
    if (!pid || UNSAFE_OBJECT_KEYS.has(pid) || isSubscriptionPlanProvider(pid)) continue;
    const providerRecord = root[rawPid];
    if (!providerRecord || typeof providerRecord !== 'object' || Array.isArray(providerRecord)) continue;
    const modelsObj = providerRecord.models;
    if (!modelsObj || typeof modelsObj !== 'object' || Array.isArray(modelsObj)) continue;

    for (const rawMid of Object.keys(modelsObj)) {
      const mid = rawMid.trim().toLowerCase();
      if (!mid || UNSAFE_OBJECT_KEYS.has(mid) || isSubscriptionPlanProvider(mid)) continue;
      const modelRecord = modelsObj[rawMid];
      if (!modelRecord || typeof modelRecord !== 'object' || Array.isArray(modelRecord)) continue;
      const cost = modelRecord.cost;
      if (!cost || typeof cost !== 'object' || Array.isArray(cost)) continue;

      const input = toValidRateNumber(cost.input);
      const output = toValidRateNumber(cost.output);
      if (input === null || output === null) continue;
      const cache = toValidRateNumber(cost.cache_read) ?? input;

      const canonicalRaw = modelRecord.canonical_model_id;
      const canonical = typeof canonicalRaw === 'string' && canonicalRaw.trim()
        ? canonicalRaw.trim().toLowerCase()
        : '';

      const entry = {
        model: mid,
        provider: pid,
        ...(canonical ? { canonical } : {}),
        input,
        cache,
        output,
        source: MODELS_DEV_PRICING_SOURCE,
        verifiedAt: date
      };
      rates.push(entry);
    }
  }

  // 原厂供应商优先排序，保证同类条目确定性落盘
  rates.sort((a, b) => {
    const pa = PRIMARY_MAKER_PRIORITY.get(a.provider) ?? 999;
    const pb = PRIMARY_MAKER_PRIORITY.get(b.provider) ?? 999;
    if (pa !== pb) return pa - pb;
    if (a.provider !== b.provider) return a.provider.localeCompare(b.provider);
    return a.model.localeCompare(b.model);
  });

  return rates;
}

/**
 * 从价目列表中查找指定模型的生效单价（优先权威官方源，未命中再走 models.dev 8 级回退匹配）
 */
export function lookupRateInList(modelRaw, rates, { provider = '', pricingMode = 'promo', date } = {}) {
  const detail = lookupRateDetailInList(modelRaw, rates, { provider, pricingMode, date });
  return detail ? detail.rate : null;
}

function mergeWithDefaults(parsedRates) {
  const authoritative = [];
  const modelsDev = [];
  const seenAuth = new Set();
  const seenDev = new Set();

  for (const r of parsedRates) {
    const safe = sanitizeRateEntry(r);
    if (!safe) continue;
    if (safe.source === MODELS_DEV_PRICING_SOURCE || safe.provider) {
      const devKey = `${safe.provider || ''}\u0000${safe.model}`;
      if (seenDev.has(devKey)) continue;
      seenDev.add(devKey);
      modelsDev.push(safe);
    } else {
      if (seenAuth.has(safe.model)) continue;
      seenAuth.add(safe.model);
      authoritative.push(safe);
    }
  }

  for (const def of DEFAULT_PRICING_RATES) {
    if (!seenAuth.has(def.model)) {
      seenAuth.add(def.model);
      authoritative.push({ ...def, ...(def.next ? { next: { ...def.next } } : {}) });
    }
  }

  return [...authoritative, ...modelsDev];
}

/**
 * 读取本地官方定价缓存（缺失或损坏时安全回落内置快照）
 */
export function readPricingCache({ dataDir } = {}) {
  const filePath = getPricingCachePath(dataDir);
  if (filePath && existsSync(filePath)) {
    try {
      const raw = readFileSyncWithRetry(filePath);
      if (raw !== null) {
        const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
        if (parsed && Array.isArray(parsed.rates) && parsed.rates.length > 0) {
          return {
            path: filePath,
            status: parsed.status === 'live' ? 'live' : 'snapshot',
            checkedAt: typeof parsed.checkedAt === 'string' ? parsed.checkedAt : SNAPSHOT_VERIFIED_AT,
            checkedAtMs: Number(parsed.checkedAtMs) || Date.parse(parsed.checkedAt || '') || 0,
            source: typeof parsed.source === 'string' ? parsed.source : OFFICIAL_PRICING_SOURCE,
            rates: mergeWithDefaults(parsed.rates)
          };
        }
      }
    } catch {
      // 损坏缓存回落内置快照
    }
  }
  return {
    path: filePath,
    status: 'snapshot',
    checkedAt: SNAPSHOT_VERIFIED_AT,
    checkedAtMs: 0,
    source: OFFICIAL_PRICING_SOURCE,
    rates: mergeWithDefaults([])
  };
}

/**
 * 将本地已缓存的定价同步加载到 models.mjs 运行期覆盖层
 */
export function hydrateRuntimePricing({ dataDir } = {}) {
  const cached = readPricingCache({ dataDir });
  setRuntimePricingRates(cached.rates);
  return cached;
}

/**
 * 静默拉取官方定价文档并更新本地缓存（TTL 内跳过网络请求；全链路 Fail-Open）
 */
export async function refreshPricingCache({
  dataDir,
  fetcher = globalThis.fetch,
  ttlMs = DEFAULT_PRICING_TTL_MS,
  force = false,
  now = Date.now()
} = {}) {
  const current = readPricingCache({ dataDir });
  const isFresh = current.status === 'live' && current.checkedAtMs > 0 && (now - current.checkedAtMs) < ttlMs;
  if (!force && isFresh) {
    setRuntimePricingRates(current.rates);
    return { ok: true, skipped: true, reason: 'fresh_cache', cache: current };
  }
  if (typeof fetcher !== 'function') {
    setRuntimePricingRates(current.rates);
    return { ok: false, skipped: true, reason: 'missing_fetcher', cache: current };
  }

  const today = new Date(now).toISOString().slice(0, 10);
  try {
    const [mainRes, partnerRes, modelsDevRes] = await Promise.allSettled([
      Promise.resolve().then(() => fetcher(OFFICIAL_PRICING_SOURCE, {
        headers: { Accept: 'text/markdown' },
        signal: AbortSignal.timeout(OFFICIAL_FETCH_TIMEOUT_MS)
      })),
      Promise.resolve().then(() => fetcher(PARTNER_PRICING_SOURCE, {
        signal: AbortSignal.timeout(PARTNER_FETCH_TIMEOUT_MS)
      })),
      Promise.resolve().then(() => fetcher(MODELS_DEV_PRICING_SOURCE, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(MODELS_DEV_FETCH_TIMEOUT_MS)
      }))
    ]);

    if (mainRes.status !== 'fulfilled' || !mainRes.value?.ok) {
      setRuntimePricingRates(current.rates);
      return {
        ok: false,
        skipped: false,
        reason: mainRes.status === 'fulfilled' ? `http_${mainRes.value?.status || 0}` : 'network_error',
        cache: current
      };
    }

    const officialText = await mainRes.value.text();
    const officialRates = parseOfficialPricingMarkdown(officialText, today);
    if (officialRates.length === 0) {
      setRuntimePricingRates(current.rates);
      return { ok: false, skipped: false, reason: 'parse_empty', cache: current };
    }

    let partnerRates = [];
    try {
      if (partnerRes.status === 'fulfilled' && partnerRes.value?.ok) {
        partnerRates = parsePartnerPricingHtml(await partnerRes.value.text(), today);
      }
    } catch {
      partnerRates = [];
    }

    let modelsDevRates = [];
    try {
      if (modelsDevRes.status === 'fulfilled' && modelsDevRes.value?.ok) {
        let jsonData = null;
        if (typeof modelsDevRes.value.json === 'function') {
          jsonData = await modelsDevRes.value.json();
        } else if (typeof modelsDevRes.value.text === 'function') {
          jsonData = JSON.parse(await modelsDevRes.value.text());
        }
        modelsDevRates = parseModelsDevCatalog(jsonData, today);
      }
    } catch {
      modelsDevRates = [];
    }

    const prevPartner = partnerRates.length > 0
      ? partnerRates
      : current.rates.filter(
        (r) => r.source !== MODELS_DEV_PRICING_SOURCE && !r.provider && r.model.startsWith('claude-')
      );
    const prevModelsDev = modelsDevRates.length > 0
      ? modelsDevRates
      : current.rates.filter((r) => r.source === MODELS_DEV_PRICING_SOURCE || Boolean(r.provider));
    const mergedRates = mergeWithDefaults([...officialRates, ...prevPartner, ...prevModelsDev]);
    const payload = {
      status: 'live',
      checkedAt: new Date(now).toISOString(),
      checkedAtMs: now,
      source: OFFICIAL_PRICING_SOURCE,
      rates: mergedRates
    };

    const filePath = getPricingCachePath(dataDir);
    if (filePath) {
      withFileLockSync(`${filePath}.lock`, () => {
        atomicWriteFileSync(filePath, JSON.stringify(payload, null, 2) + '\n');
      });
    }

    setRuntimePricingRates(mergedRates);
    return {
      ok: true,
      skipped: false,
      reason: '',
      cache: { path: filePath, ...payload }
    };
  } catch (err) {
    setRuntimePricingRates(current.rates);
    return {
      ok: false,
      skipped: false,
      reason: String(err?.name === 'TimeoutError' ? 'timeout' : (err?.message || 'refresh_failed')).slice(0, 120),
      cache: current
    };
  }
}

/**
 * 启动 Sidecar 后台官方定价同步器（先立即加载本地缓存，延迟静默拉取并按 24h 刷新）
 */
export function startPricingSync({
  dataDir,
  fetcher = globalThis.fetch,
  ttlMs = DEFAULT_PRICING_TTL_MS,
  pollIntervalMs = DEFAULT_PRICING_TTL_MS,
  initialDelayMs = 15_000,
  onUpdated
} = {}) {
  let stopped = false;
  let initialTimer = null;
  let pollTimer = null;
  let inFlight = null;
  let lastRunAt = 0;
  let lastOkAt = 0;
  let lastError = '';
  let lastSummary = '已加载内置快照';
  const safeInterval = Math.max(60_000, Number(pollIntervalMs) || DEFAULT_PRICING_TTL_MS);

  hydrateRuntimePricing({ dataDir });

  function syncNow({ force = false, now = Date.now() } = {}) {
    if (stopped) return Promise.resolve({ ok: false, skipped: true, reason: 'stopped' });
    if (inFlight) return inFlight;
    inFlight = refreshPricingCache({ dataDir, fetcher, ttlMs, force, now })
      .then((res) => {
        const finishedAt = Date.now();
        lastRunAt = finishedAt;
        const rateCount = Array.isArray(res?.cache?.rates) ? res.cache.rates.length : 0;
        if (res?.ok) {
          lastOkAt = finishedAt;
          lastError = '';
          lastSummary = res.skipped
            ? `本地缓存有效（${rateCount} 项费率）`
            : `实时同步 ${rateCount} 项官方费率`;
        } else {
          lastError = String(res?.reason || '同步失败');
          lastSummary = `回退内置快照（${lastError}）`;
        }
        if (!stopped && res?.ok && !res.skipped && typeof onUpdated === 'function') {
          try {
            onUpdated(res.cache);
          } catch {
            // 忽略回调异常
          }
        }
        return res;
      })
      .catch((err) => {
        lastRunAt = Date.now();
        lastError = String(err?.message || 'unexpected_error');
        lastSummary = `同步异常：${lastError}`;
        return { ok: false, skipped: false, reason: 'unexpected_error' };
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }

  const startLoop = () => {
    if (stopped) return;
    void syncNow({ force: false });
    pollTimer = setInterval(() => {
      if (stopped) return;
      void syncNow({ force: false });
    }, safeInterval);
    if (typeof pollTimer.unref === 'function') pollTimer.unref();
  };

  if (initialDelayMs > 0) {
    initialTimer = setTimeout(() => {
      initialTimer = null;
      startLoop();
    }, initialDelayMs);
    if (typeof initialTimer.unref === 'function') initialTimer.unref();
  } else {
    startLoop();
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
      id: 'pricingSync',
      enabled: true,
      running: Boolean(inFlight),
      stopped,
      intervalMs: safeInterval,
      lastRunAt,
      lastOkAt,
      lastError,
      lastSummary
    };
  }

  return { syncNow, getStatus, stop };
}
