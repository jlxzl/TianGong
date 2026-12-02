/**
 * 天工（TianGong）官方模型定价同步与本地缓存模块（零第三方依赖）
 * - 支持定时同步 Google AI Studio 官方定价 Markdown 与 Vertex Partner 合作模型定价页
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
import { setRuntimePricingRates, splitModelId } from './models.mjs';

export const OFFICIAL_PRICING_SOURCE = 'https://aistudio.google.com/docs/pricing';
export const PARTNER_PRICING_SOURCE = 'https://cloud.google.com/model-garden/partner-models/pricing';
export const DEFAULT_PRICING_TTL_MS = 24 * 3600 * 1000;
const SNAPSHOT_VERIFIED_AT = '2026-12-01';
const OFFICIAL_FETCH_TIMEOUT_MS = 10_000;
const PARTNER_FETCH_TIMEOUT_MS = 8_000;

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
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1000;
}

function sanitizeRateEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const model = typeof raw.model === 'string' ? raw.model.trim().toLowerCase() : '';
  if (!model) return null;
  const input = Number(raw.input);
  const cache = Number(raw.cache);
  const output = Number(raw.output);
  if (!isPositiveRateNumber(input) || !isPositiveRateNumber(cache) || !isPositiveRateNumber(output)) {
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
  if (typeof raw.until === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.until) && raw.next && typeof raw.next === 'object') {
    const ni = Number(raw.next.input);
    const nc = Number(raw.next.cache);
    const no = Number(raw.next.output);
    if (isPositiveRateNumber(ni) && isPositiveRateNumber(nc) && isPositiveRateNumber(no)) {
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
 * 按日期与计费模式（promo / standard）解析单条模型费率
 */
export function resolveEffectiveRate(rate, { pricingMode = 'promo', date } = {}) {
  if (!rate || typeof rate !== 'object') return null;
  const day = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? date
    : new Date().toISOString().slice(0, 10);
  const hasScheduled = Boolean(rate.until && rate.next);
  const useNext = hasScheduled && (pricingMode === 'standard' || day >= rate.until);
  const active = useNext ? rate.next : rate;
  return {
    input: Number(active.input),
    cache: Number(active.cache),
    output: Number(active.output)
  };
}

/**
 * 从价目列表中查找指定模型的生效单价（查不到返回 null）
 */
export function lookupRateInList(modelRaw, rates, { pricingMode = 'promo', date } = {}) {
  if (!Array.isArray(rates) || rates.length === 0) return null;
  const { baseId } = splitModelId(modelRaw);
  if (!baseId) return null;
  const matched = rates.find((r) => r && (baseId === r.model || baseId.startsWith(`${r.model}-`)));
  return matched ? resolveEffectiveRate(matched, { pricingMode, date }) : null;
}

function mergeWithDefaults(parsedRates) {
  const clean = [];
  const seen = new Set();
  for (const r of parsedRates) {
    const safe = sanitizeRateEntry(r);
    if (!safe || seen.has(safe.model)) continue;
    seen.add(safe.model);
    clean.push(safe);
  }
  for (const def of DEFAULT_PRICING_RATES) {
    if (!seen.has(def.model)) {
      seen.add(def.model);
      clean.push({ ...def, ...(def.next ? { next: { ...def.next } } : {}) });
    }
  }
  return clean;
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
    const [mainRes, partnerRes] = await Promise.allSettled([
      fetcher(OFFICIAL_PRICING_SOURCE, {
        headers: { Accept: 'text/markdown' },
        signal: AbortSignal.timeout(OFFICIAL_FETCH_TIMEOUT_MS)
      }),
      fetcher(PARTNER_PRICING_SOURCE, {
        signal: AbortSignal.timeout(PARTNER_FETCH_TIMEOUT_MS)
      })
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

    const prevPartner = partnerRates.length > 0
      ? partnerRates
      : current.rates.filter((r) => r.model.startsWith('claude-'));
    const mergedRates = mergeWithDefaults([...officialRates, ...prevPartner]);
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
