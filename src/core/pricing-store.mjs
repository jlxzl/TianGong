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
import { detectCredentialLabel, redactCredentialText } from './privacy-redact.mjs';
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
const SNAPSHOT_VERIFIED_AT = '2026-12-19';
const OFFICIAL_FETCH_TIMEOUT_MS = 10_000;
const PARTNER_FETCH_TIMEOUT_MS = 8_000;
const MODELS_DEV_FETCH_TIMEOUT_MS = 8_000;
const NON_CHAT_OFFICIAL_MODEL_RE = /image|live|tts|transcribe|embedding|robotics|decision|omni/i;
const STORAGE_OR_NON_TOKEN_RATE_RE = /storage\s+price|per\s+hour|per\s+image|per\s+second|per\s+minute|per\s+\d+s\b|\/min\b/i;
const TIERED_CONTEXT_RATE_RE = /prompts?\s*(?:<=|>=|<|>|≤|≥)\s*\d+k|(?:<=|>=|≤|≥)\s*\d+k/i;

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
  Object.freeze({ model: 'gemini-helium', input: 1.5, cache: 0.075, output: 7.5, source: OFFICIAL_PRICING_SOURCE, verifiedAt: SNAPSHOT_VERIFIED_AT }),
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
  // 模型、供应商和别名决定实际价格查找，命中时丢弃该项，不用占位符参与匹配。
  if ([raw.model, raw.provider, raw.canonical, raw.source, raw.verifiedAt].some(detectCredentialLabel)) return null;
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

function decodeHtmlEntities(text) {
  return String(text || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&le;/gi, '<=')
    .replace(/&ge;/gi, '>=')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function cleanHtmlCellLines(rawCellHtml) {
  const withNewlines = String(rawCellHtml || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li)>/gi, '\n')
    // 仅剥离合法 HTML 标签，避免把 "prompts <= 200k ... prompts > 200k" 误当成标签吞掉
    .replace(/<\/?[a-z][a-z0-9-]*(?:\s+[^<>]*)?\/?>/gi, ' ');
  return decodeHtmlEntities(withNewlines)
    .split(/\r?\n|\\\\/)
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean);
}

function extractOfficialSectionModelIds(section) {
  const seen = new Set();
  const addId = (raw) => {
    if (typeof raw !== 'string') return;
    const cleaned = raw.trim().toLowerCase();
    if (!cleaned || !cleaned.startsWith('gemini-') || UNSAFE_OBJECT_KEYS.has(cleaned)) return;
    if (detectCredentialLabel(cleaned) || seen.has(cleaned)) return;
    seen.add(cleaned);
  };

  // 1) 兼容旧版 Google DevSite 标题锚点：{#id="gemini-..."}
  const legacyIdMatch = section.match(/id="(gemini-[^"]+)"/i);
  if (legacyIdMatch) {
    addId(legacyIdMatch[1]);
    return [...seen];
  }

  // 2) 新版 AI Studio 文档：优先从标题下方紧邻的 /docs/models/ 模型代码链接提取全部模型 ID
  const firstTableIdx = section.search(/<table\b|\n(?:#{2,4}\s+)?Standard[ \t]*(?:\r?\n|$)/i);
  const intro = (firstTableIdx > 0 ? section.slice(0, firstTableIdx) : section.slice(0, 800));
  const headingEnd = intro.indexOf('\n');
  const headingLine = headingEnd >= 0 ? intro.slice(0, headingEnd) : intro;
  const subIntro = headingEnd >= 0 ? intro.slice(headingEnd + 1) : '';
  const firstParagraph = subIntro.trimStart().split(/\r?\n\s*\r?\n/)[0] || '';

  const modelLinkRe = /\[`(gemini-[a-z0-9.-]+)`\]\(\/docs\/models\/[^)]+\)/gi;
  let linkMatch;
  while ((linkMatch = modelLinkRe.exec(firstParagraph)) !== null) {
    addId(linkMatch[1]);
  }
  if (seen.size > 0) return [...seen];

  // 3) 回退新版标题 Markdown 锚点：## Gemini Carbon {#gemini-4-carbon}
  const modernAnchorMatch = headingLine.match(/\{#(gemini-[a-z0-9.-]+)\}/i);
  if (modernAnchorMatch) {
    addId(modernAnchorMatch[1]);
  }
  return [...seen];
}

function parsePaidRateCell(rawCellHtml) {
  const rawLines = cleanHtmlCellLines(rawCellHtml);
  const filteredLines = rawLines.filter((line) => !STORAGE_OR_NON_TOKEN_RATE_RE.test(line));
  if (filteredLines.length === 0) {
    return { prices: [], tiered: false, futureDateStr: '' };
  }

  // 多模态并列单价（如 "$0.25 (text / image / video)" 与 "$0.50 (audio)"）优先选取文本/默认对话费率行
  const textModalityLines = filteredLines.filter((line) => /\btext\b/i.test(line));
  const nonTextOnlyModalityLines = filteredLines.filter(
    (line) => !/\btext\b/i.test(line) && /\(\s*(?:audio|video|images?|image\s*\/\s*video|video\s*\/\s*audio)\s*\)/i.test(line)
  );
  const effectiveLines = textModalityLines.length > 0 && nonTextOnlyModalityLines.length > 0
    ? textModalityLines
    : filteredLines;

  const joined = effectiveLines.join('\n');
  const tiered = TIERED_CONTEXT_RATE_RE.test(joined);
  const futureMatch = joined.match(/starting ([A-Z][a-z]+ \d{1,2}, \d{4})/i);
  const prices = joined.match(/\$(\d+(?:\.\d+)?)/g)
    ?.map((s) => Number(s.slice(1)))
    .filter(isPositiveRateNumber) || [];

  return {
    prices,
    tiered,
    futureDateStr: futureMatch ? futureMatch[1] : ''
  };
}

function extractModernStandardPricing(section) {
  const stdMatch = /(?:^|\r?\n)(?:#{2,4}\s+)?Standard[ \t]*(?:\r?\n|$)/i.exec(section);
  if (!stdMatch) return null;
  const afterStd = section.slice(stdMatch.index + stdMatch[0].length);
  const nextTabIdx = afterStd.search(/(?:^|\r?\n)(?:#{2,4}\s+)?(?:Batch|Flex|Priority)\b[ \t]*(?:\r?\n|$)/i);
  const scope = nextTabIdx >= 0 ? afterStd.slice(0, nextTabIdx) : afterStd;
  const tableMatch = scope.match(/<table\b[^>]*>([\s\S]*?)<\/table>/i);
  if (!tableMatch) return null;

  const rows = [];
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
  let trMatch;
  while ((trMatch = trRe.exec(tableMatch[1])) !== null) {
    const cells = [];
    const cellRe = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
    let cellMatch;
    while ((cellMatch = cellRe.exec(trMatch[1])) !== null) {
      cells.push(cellMatch[1]);
    }
    if (cells.length >= 2) rows.push(cells);
  }
  if (rows.length === 0) return null;

  let paidColIdx = -1;
  const headerTexts = rows[0].map((c) => cleanHtmlCellLines(c).join(' '));
  for (let i = 0; i < headerTexts.length; i += 1) {
    if (/paid\s+tier/i.test(headerTexts[i])) {
      // 非按 1M tokens 计费的模型表（如 per request / per song）跳过
      if (/per\s+(?:request|song|image|minute|second)/i.test(headerTexts[i])) {
        return null;
      }
      paidColIdx = i;
      break;
    }
  }
  if (paidColIdx < 0) {
    paidColIdx = rows[0].length >= 3 ? 2 : 1;
  }

  let inputCell = null;
  let outputCell = null;
  let cacheCell = null;
  for (const row of rows.slice(1)) {
    if (row.length <= paidColIdx) continue;
    const label = cleanHtmlCellLines(row[0]).join(' ');
    if (!inputCell && /^Input price\b/i.test(label)) {
      inputCell = parsePaidRateCell(row[paidColIdx]);
    } else if (!outputCell && /^Output price\b/i.test(label)) {
      outputCell = parsePaidRateCell(row[paidColIdx]);
    } else if (!cacheCell && /^Context caching price\b/i.test(label)) {
      cacheCell = parsePaidRateCell(row[paidColIdx]);
    }
  }
  if (!inputCell || !outputCell || !cacheCell) return null;

  return {
    input: inputCell.prices,
    output: outputCell.prices,
    cache: cacheCell.prices,
    tiered: inputCell.tiered || outputCell.tiered || cacheCell.tiered,
    futureDateStr: inputCell.futureDateStr || outputCell.futureDateStr || cacheCell.futureDateStr
  };
}

function extractLegacyStandardPricing(section) {
  const standard = section.split(/tab title="Standard"/)[1]?.split(/\{% \/tab %\}/)[0];
  if (!standard) return null;

  const extractPrices = (label) => {
    const chunk = standard.split(new RegExp(`\\* ${label}[^\\n]*\\n`, 'i'))[1]?.split(/\n\s*---/)[0];
    return chunk?.match(/\$(\d+(?:\.\d+)?)/g)?.map((s) => Number(s.slice(1))).filter(isPositiveRateNumber) || [];
  };

  const future = standard.match(/starting ([A-Z][a-z]+ \d{1,2}, \d{4})/i);
  return {
    input: extractPrices('Input price'),
    output: extractPrices('Output price'),
    cache: extractPrices('Context caching price'),
    tiered: TIERED_CONTEXT_RATE_RE.test(standard),
    futureDateStr: future ? future[1] : ''
  };
}

/**
 * 解析 Google AI Studio 官方定价 Markdown（兼容新版 HTML 表格与旧版 DevSite 格式，支持 starting <Month DD, YYYY> 计划调价）
 */
export function parseOfficialPricingMarkdown(markdown, date = new Date().toISOString().slice(0, 10)) {
  if (typeof markdown !== 'string' || !markdown) return [];
  const rates = [];
  const seenModels = new Set();

  for (const section of markdown.split(/^## /m).slice(1)) {
    const modelIds = extractOfficialSectionModelIds(section).filter((id) => !NON_CHAT_OFFICIAL_MODEL_RE.test(id));
    if (modelIds.length === 0) continue;

    const extracted = section.includes('tab title="Standard"')
      ? extractLegacyStandardPricing(section)
      : extractModernStandardPricing(section);
    if (!extracted) continue;

    const { input, output, cache, tiered, futureDateStr } = extracted;
    if (!input.length || !output.length || !cache.length) continue;
    // 上下文长度阶梯定价（<= 200k / > 200k）无论是否附带调价日期均留待细分，避免将高档价误写为调价后单价
    if (tiered) continue;

    let until = '';
    let next = null;
    if (futureDateStr && input.length === 2 && output.length === 2 && cache.length === 2) {
      const parsedDate = new Date(`${futureDateStr} 00:00:00 UTC`);
      if (!Number.isNaN(parsedDate.getTime())) {
        until = parsedDate.toISOString().slice(0, 10);
        next = { input: input[1], cache: cache[1], output: output[1] };
      }
    }
    // 无计划调价日期但含多价、或含计划调价但价目数量异常（非 2 项）的模型均跳过，避免错误归价
    if (!until && [input, output, cache].some((arr) => arr.length > 1)) continue;

    for (const id of modelIds) {
      if (seenModels.has(id)) continue;
      seenModels.add(id);
      const entry = {
        model: id,
        input: input[0],
        cache: cache[0],
        output: output[0],
        source: OFFICIAL_PRICING_SOURCE,
        verifiedAt: date
      };
      if (until && next) {
        entry.until = until;
        entry.next = { ...next };
      }
      rates.push(entry);
    }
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
    if (detectCredentialLabel(rawPid)) continue;
    const pid = rawPid.trim().toLowerCase();
    if (!pid || UNSAFE_OBJECT_KEYS.has(pid) || isSubscriptionPlanProvider(pid)) continue;
    const providerRecord = root[rawPid];
    if (!providerRecord || typeof providerRecord !== 'object' || Array.isArray(providerRecord)) continue;
    const modelsObj = providerRecord.models;
    if (!modelsObj || typeof modelsObj !== 'object' || Array.isArray(modelsObj)) continue;

    for (const rawMid of Object.keys(modelsObj)) {
      if (detectCredentialLabel(rawMid)) continue;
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
      if (detectCredentialLabel(canonicalRaw)) continue;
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
          const rawCheckedAtMs = parsed.checkedAtMs;
          const hasExplicitCheckedAtMs =
            rawCheckedAtMs !== undefined &&
            rawCheckedAtMs !== null &&
            rawCheckedAtMs !== '' &&
            Number.isFinite(Number(rawCheckedAtMs)) &&
            Number(rawCheckedAtMs) >= 0;
          return {
            path: filePath,
            status: parsed.status === 'live' ? 'live' : 'snapshot',
            checkedAt: typeof parsed.checkedAt === 'string' ? redactCredentialText(parsed.checkedAt) : SNAPSHOT_VERIFIED_AT,
            checkedAtMs: hasExplicitCheckedAtMs ? Number(rawCheckedAtMs) : (Date.parse(parsed.checkedAt || '') || 0),
            source: typeof parsed.source === 'string' && !detectCredentialLabel(parsed.source) ? parsed.source : OFFICIAL_PRICING_SOURCE,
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

    let officialRates = [];
    let officialError = '';
    if (mainRes.status !== 'fulfilled' || !mainRes.value?.ok) {
      officialError = mainRes.status === 'fulfilled' ? `http_${mainRes.value?.status || 0}` : 'network_error';
    } else {
      try {
        const officialText = await mainRes.value.text();
        officialRates = parseOfficialPricingMarkdown(officialText, today);
        if (officialRates.length === 0) {
          officialError = 'parse_empty';
        }
      } catch (err) {
        officialError = redactCredentialText(err?.name === 'TimeoutError' ? 'timeout' : (err?.message || 'official_read_failed')).slice(0, 120);
      }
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

    if (officialRates.length === 0) {
      const hasSecondaryUpdate = partnerRates.length > 0 || modelsDevRates.length > 0;
      if (!hasSecondaryUpdate) {
        setRuntimePricingRates(current.rates);
        return {
          ok: false,
          skipped: false,
          reason: officialError || 'parse_empty',
          cache: current
        };
      }

      // 主源失败但副源（Partner / models.dev）拉取正常时，保留原主源条目并更新副源，不伪造主源 live 状态也不推进主源 TTL
      const isPartnerEntry = (r) =>
        r.source !== MODELS_DEV_PRICING_SOURCE &&
        !r.provider &&
        (r.source === PARTNER_PRICING_SOURCE || r.model.startsWith('claude-'));
      const prevOfficial = current.rates.filter(
        (r) => r.source !== MODELS_DEV_PRICING_SOURCE && !r.provider && !isPartnerEntry(r)
      );
      const nextPartner = partnerRates.length > 0
        ? partnerRates
        : current.rates.filter(isPartnerEntry);
      const nextModelsDev = modelsDevRates.length > 0
        ? modelsDevRates
        : current.rates.filter((r) => r.source === MODELS_DEV_PRICING_SOURCE || Boolean(r.provider));
      const mergedPartialRates = mergeWithDefaults([...prevOfficial, ...nextPartner, ...nextModelsDev]);
      const hasLiveOfficialHistory = current.status === 'live' && current.checkedAtMs > 0;
      const partialPayload = {
        status: hasLiveOfficialHistory ? 'live' : 'snapshot',
        checkedAt: hasLiveOfficialHistory ? current.checkedAt : SNAPSHOT_VERIFIED_AT,
        checkedAtMs: hasLiveOfficialHistory ? current.checkedAtMs : 0,
        source: OFFICIAL_PRICING_SOURCE,
        rates: mergedPartialRates
      };

      const filePath = getPricingCachePath(dataDir);
      if (filePath) {
        withFileLockSync(`${filePath}.lock`, () => {
          atomicWriteFileSync(filePath, JSON.stringify(partialPayload, null, 2) + '\n');
        });
      }

      setRuntimePricingRates(mergedPartialRates);
      return {
        ok: false,
        partial: true,
        skipped: false,
        reason: officialError || 'parse_empty',
        cache: { path: filePath, ...partialPayload }
      };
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
      reason: redactCredentialText(err?.name === 'TimeoutError' ? 'timeout' : (err?.message || 'refresh_failed')).slice(0, 120),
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
          lastSummary = res?.partial
            ? `主源异常（${lastError}），已更新副源（${rateCount} 项）`
            : `回退内置快照（${lastError}）`;
        }
        if (!stopped && (res?.ok || res?.partial) && !res.skipped && typeof onUpdated === 'function') {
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
        lastError = redactCredentialText(err?.message || 'unexpected_error');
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
