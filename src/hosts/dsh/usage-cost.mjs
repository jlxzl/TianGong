/**
 * DSH 模型费用估算：按宿主模型目录与本地价格快照计价。
 *
 * 口径约定：
 * - 只使用会话事件 usage 的四段 token：输入未命中、缓存读、缓存写、输出；缓存读与缓存写
 *   各自按供应商单价单独计价，绝不重复计入输入未命中。
 * - 价格单位统一为「每百万 token」，币种逐条声明；币种混用时按币种分列，绝不跨币种相加。
 * - 未知模型不按 0 计价，只记入 unpricedModels，避免把数据缺口显示成免费。
 * - 本模块是纯函数：不读磁盘、不联网、不依赖第三方包，价格快照由调用方传入。
 *
 * 价格快照形如 `{ updatedAt, currency, entries: [...] }`，每条费率：
 * `{ provider, model, currency, inputPerMTok, outputPerMTok, cacheReadPerMTok, cacheWritePerMTok,
 *    effectiveFrom, source }`。同一 provider+model 有多条时取 effectiveFrom 最新的一条。
 */

/** 缺少价格快照时 buildCostTableFromCatalog 的 missing 标记。 */
export const NO_PRICING_SNAPSHOT = 'no-pricing-snapshot';

const TOKENS_PER_MTOK = 1e6;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const UNKNOWN_MODEL = '(unknown)';
const NO_PRICE_REASON = '没有可用的费率条目，费用不可用';
const MISSING_SNAPSHOT_REASON = '缺少定价快照，费用不可用';

function toText(value) {
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function toCurrency(value, fallback = '') {
  const text = toText(value).toUpperCase();
  if (CURRENCY_PATTERN.test(text)) return text;
  const fallbackText = toText(fallback).toUpperCase();
  return CURRENCY_PATTERN.test(fallbackText) ? fallbackText : '';
}

/** 单价：允许 0（显式免费），负数与非法值视为未声明。 */
function toRate(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** token 数：负数与非法值按 0 处理。 */
function toTokenCount(value) {
  if (value === null || value === undefined || typeof value === 'object' || typeof value === 'boolean') return 0;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function round(value, digits = 6) {
  if (!Number.isFinite(value)) return 0;
  return Number(Number(value).toFixed(digits));
}

function normalizeEffectiveFrom(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return { text: new Date(value).toISOString(), ms: Math.trunc(value) };
  }
  const text = toText(value);
  if (!text) return { text: '', ms: 0 };
  const parsed = Date.parse(text);
  return { text, ms: Number.isFinite(parsed) ? parsed : 0 };
}

/** 归一化一条费率；字段不全、模型名为空或键名危险的条目一律丢弃。 */
function normalizeEntry(raw, defaults = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const model = toText(raw.model).toLowerCase();
  if (!model || UNSAFE_KEYS.has(model)) return null;
  const provider = toText(raw.provider).toLowerCase();
  if (provider && UNSAFE_KEYS.has(provider)) return null;
  const inputPerMTok = toRate(raw.inputPerMTok);
  const outputPerMTok = toRate(raw.outputPerMTok);
  if (inputPerMTok === null || outputPerMTok === null) return null;
  const currency = toCurrency(raw.currency, defaults.currency);
  if (!currency) return null;
  const effective = normalizeEffectiveFrom(raw.effectiveFrom === undefined ? defaults.effectiveFrom : raw.effectiveFrom);
  return {
    provider,
    model,
    currency,
    inputPerMTok,
    outputPerMTok,
    cacheReadPerMTok: toRate(raw.cacheReadPerMTok),
    cacheWritePerMTok: toRate(raw.cacheWritePerMTok),
    effectiveFrom: effective.text,
    effectiveFromMs: effective.ms,
    source: toText(raw.source || defaults.source).slice(0, 200)
  };
}

function sameRates(a, b) {
  return Boolean(a && b) &&
    a.currency === b.currency &&
    a.inputPerMTok === b.inputPerMTok &&
    a.outputPerMTok === b.outputPerMTok &&
    a.cacheReadPerMTok === b.cacheReadPerMTok &&
    a.cacheWritePerMTok === b.cacheWritePerMTok;
}

function sortBuckets(buckets) {
  return buckets.sort((a, b) => String(a.currency).localeCompare(String(b.currency)));
}

/**
 * 建立费用索引。
 * @param {Array<object>} entries 费率条目
 * @param {{ currency?: string, source?: string, effectiveFrom?: string, updatedAt?: string }} [defaults]
 *   条目缺省币种与来源时使用的兜底值（价格快照的顶层字段）
 */
export function createCostTable(entries = [], defaults = {}) {
  const accepted = [];
  for (const raw of Array.isArray(entries) ? entries : []) {
    const normalized = normalizeEntry(raw, defaults);
    if (normalized) accepted.push(normalized);
  }

  // 同一 provider+model 只保留 effectiveFrom 最新的一条，避免旧价覆盖新价
  const byKey = new Map();
  for (const entry of accepted) {
    const key = `${entry.provider}\u0000${entry.model}`;
    const current = byKey.get(key);
    if (!current || entry.effectiveFromMs >= current.effectiveFromMs) byKey.set(key, entry);
  }
  const prices = [...byKey.values()];
  const byModel = new Map();
  for (const price of prices) {
    if (!byModel.has(price.model)) byModel.set(price.model, []);
    byModel.get(price.model).push(price);
  }
  const currencies = [...new Set(prices.map((price) => price.currency))].sort();

  /**
   * 查找单价：优先精确 provider+model，其次快照中未标供应商的通用价；
   * 调用方没有供应商时只在同名模型唯一（或同名同价）时才返回，避免张冠李戴。
   */
  function lookup(provider, model) {
    const providerId = toText(provider).toLowerCase();
    const modelId = toText(model).toLowerCase();
    if (!modelId) return null;
    const exact = byKey.get(`${providerId}\u0000${modelId}`);
    if (exact) return exact;
    const generic = byKey.get(`\u0000${modelId}`);
    if (generic) return generic;
    if (providerId) return null;
    const candidates = byModel.get(modelId) || [];
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1 && candidates.every((item) => sameRates(item, candidates[0]))) return candidates[0];
    return null;
  }

  return {
    entries: prices,
    currencies,
    currency: currencies.length === 1 ? currencies[0] : null,
    updatedAt: toText(defaults.updatedAt),
    missing: null,
    lookup
  };
}

/**
 * 按四段 token 计价。缓存读/写各走自己的单价；条目没有声明缓存单价时按输入未命中单价计，
 * 并在 assumptions 中写明，避免静默把缓存当成免费或重复计入输入。
 * @param {object} usage `{ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }`
 * @param {object} price 一条费率（或价格快照条目）
 * @returns {{currency: string, input: number, cacheRead: number, cacheWrite: number, output: number, total: number, assumptions: string[]}|null}
 */
export function computeCost(usage = {}, price = null) {
  if (!price || typeof price !== 'object') return null;
  const currency = toCurrency(price.currency);
  const inputPerMTok = toRate(price.inputPerMTok);
  const outputPerMTok = toRate(price.outputPerMTok);
  if (!currency || inputPerMTok === null || outputPerMTok === null) return null;

  const cacheReadPerMTok = toRate(price.cacheReadPerMTok);
  const cacheWritePerMTok = toRate(price.cacheWritePerMTok);
  const assumptions = [];
  if (cacheReadPerMTok === null) assumptions.push('该费率未声明缓存读单价，按输入未命中单价计');
  if (cacheWritePerMTok === null) assumptions.push('该费率未声明缓存写单价，按输入未命中单价计');

  const tokens = usage && typeof usage === 'object' ? usage : {};
  const inputTokens = toTokenCount(tokens.inputTokens);
  const cacheReadTokens = toTokenCount(tokens.cacheReadTokens);
  const cacheWriteTokens = toTokenCount(tokens.cacheWriteTokens);
  const outputTokens = toTokenCount(tokens.outputTokens);

  // 缓存读只按缓存读单价计一次，不再计入输入未命中，这是全部后续汇总的口径基准
  const input = round((inputTokens / TOKENS_PER_MTOK) * inputPerMTok);
  const cacheRead = round((cacheReadTokens / TOKENS_PER_MTOK) * (cacheReadPerMTok === null ? inputPerMTok : cacheReadPerMTok));
  const cacheWrite = round((cacheWriteTokens / TOKENS_PER_MTOK) * (cacheWritePerMTok === null ? inputPerMTok : cacheWritePerMTok));
  const output = round((outputTokens / TOKENS_PER_MTOK) * outputPerMTok);
  return {
    currency,
    input,
    cacheRead,
    cacheWrite,
    output,
    total: round(input + cacheRead + cacheWrite + output),
    assumptions
  };
}

function emptyBreakdown(currency) {
  return { currency, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0 };
}

function addCost(target, cost) {
  target.input = round(target.input + cost.input);
  target.cacheRead = round(target.cacheRead + cost.cacheRead);
  target.cacheWrite = round(target.cacheWrite + cost.cacheWrite);
  target.output = round(target.output + cost.output);
  target.total = round(target.total + cost.total);
}

function mergeBreakdowns(lists) {
  const map = new Map();
  for (const list of lists || []) {
    for (const bucket of list || []) {
      if (!bucket || !bucket.currency) continue;
      if (!map.has(bucket.currency)) map.set(bucket.currency, emptyBreakdown(bucket.currency));
      addCost(map.get(bucket.currency), bucket);
    }
  }
  return sortBuckets([...map.values()]);
}

function scaleBreakdown(breakdown, share) {
  const factor = Number.isFinite(share) && share > 0 ? share : 0;
  return {
    currency: breakdown.currency,
    input: round(breakdown.input * factor),
    cacheRead: round(breakdown.cacheRead * factor),
    cacheWrite: round(breakdown.cacheWrite * factor),
    output: round(breakdown.output * factor),
    total: round(breakdown.total * factor)
  };
}

function tokensOf(value) {
  const source = value && typeof value === 'object' ? value : {};
  return {
    inputTokens: toTokenCount(source.inputTokens),
    cacheReadTokens: toTokenCount(source.cacheReadTokens),
    cacheWriteTokens: toTokenCount(source.cacheWriteTokens),
    outputTokens: toTokenCount(source.outputTokens)
  };
}

/** 计价口径的 token 总量（含输出，用于估算分摊比例）。 */
function tokenSum(tokens) {
  return tokens.inputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens + tokens.outputTokens;
}

/** 逐层统一输出：币种混用时 total 为空、各币种在 byCurrency 分列，绝不跨币种相加。 */
function layerOfBuckets(byCurrency, options = {}) {
  const list = sortBuckets((Array.isArray(byCurrency) ? byCurrency : []).map((bucket) => ({ ...bucket })));
  const unpricedModels = [...new Set((options.unpricedModels || []).filter(Boolean))].sort();
  const layer = {
    currency: list.length === 1 ? list[0].currency : null,
    currencies: list.map((bucket) => bucket.currency),
    priced: list.length > 0,
    estimated: Boolean(options.estimated),
    partial: unpricedModels.length > 0,
    unpricedModels,
    total: list.length === 1 ? { ...list[0] } : null,
    byCurrency: list
  };
  if (options.reason) layer.reason = options.reason;
  return layer;
}

/** 读取总览条目里的按模型拆分：既接受对象映射，也接受数组。 */
function modelSplitOf(item) {
  const models = item && typeof item === 'object' ? item.models : null;
  if (!models) return null;
  if (Array.isArray(models)) {
    const list = models.filter((entry) => entry && typeof entry === 'object' && toText(entry.model));
    return list.length > 0 ? list : null;
  }
  if (typeof models === 'object') {
    const list = Object.entries(models)
      .filter(([model]) => Boolean(toText(model)))
      .map(([model, usage]) => ({ model, ...(usage && typeof usage === 'object' ? usage : {}) }));
    return list.length > 0 ? list : null;
  }
  return null;
}

/** 有按模型拆分时逐模型精确计价。 */
function priceModelSplit(split, table, hasPricing) {
  const costs = [];
  const unpriced = [];
  for (const item of split) {
    const model = toText(item.model).toLowerCase();
    const price = hasPricing ? table.lookup(toText(item.provider).toLowerCase(), model) : null;
    const cost = price ? computeCost(tokensOf(item), price) : null;
    if (!cost) {
      unpriced.push(toText(item.model));
      continue;
    }
    costs.push(cost);
  }
  const reason = costs.length === 0
    ? (hasPricing ? '该层模型都没有匹配的费率' : MISSING_SNAPSHOT_REASON)
    : '';
  return layerOfBuckets(mergeBreakdowns(costs.map((cost) => [cost])), { unpricedModels: unpriced, reason });
}

/**
 * 汇总费用：总览的 totals / days / projects / models 逐层计价。
 *
 * - models 层按模型精确计价；totals 是已定价模型费用的合计（不是跨币种相加）。
 * - days / projects 默认拿不到按模型拆分，费用按 token 占比分摊并标注 estimated，绝不当作已结算金额；
 *   条目自带 models 拆分时改为精确计价。
 * - 未匹配费率的模型进入 unpricedModels，不按 0 计价。
 * @param {object} overview insights.mjs 的 buildUsageOverview 结果
 * @param {object} costTable createCostTable / buildCostTableFromCatalog 的结果
 */
export function summarizeCost(overview = {}, costTable = null) {
  const source = overview && typeof overview === 'object' ? overview : {};
  const table = costTable && typeof costTable.lookup === 'function' ? costTable : createCostTable([]);
  const hasPricing = Array.isArray(table.entries) && table.entries.length > 0;
  const noPriceReason = table.missing === NO_PRICING_SNAPSHOT ? MISSING_SNAPSHOT_REASON : NO_PRICE_REASON;

  const modelItems = Array.isArray(source.models) ? source.models : [];
  const models = modelItems.map((item) => {
    const model = toText(item && item.model) || UNKNOWN_MODEL;
    const provider = toText(item && item.provider).toLowerCase();
    const usage = tokensOf(item);
    const price = hasPricing ? table.lookup(provider, model) : null;
    const cost = price ? computeCost(usage, price) : null;
    const layer = layerOfBuckets(cost ? [cost] : [], {
      unpricedModels: cost ? [] : [model],
      reason: cost ? '' : (hasPricing ? '该模型没有匹配的费率' : noPriceReason)
    });
    return { model, ...(provider ? { provider } : {}), usage, ...layer };
  });

  const unpricedModels = models.filter((item) => !item.priced).map((item) => item.model);
  const totalsUsage = tokensOf(source.totals);
  const totalsBuckets = hasPricing && models.length > 0
    ? mergeBreakdowns(models.map((item) => item.byCurrency))
    : [];
  const totalsLayer = layerOfBuckets(totalsBuckets, {
    unpricedModels,
    reason: !hasPricing
      ? noPriceReason
      : models.length === 0
        ? '总览没有按模型的用量明细，无法计价'
        : totalsBuckets.length === 0
          ? '所有模型都没有匹配的费率'
          : ''
  });

  const dayItems = Array.isArray(source.days) ? source.days : [];
  const projectItems = Array.isArray(source.projects) ? source.projects : [];
  const totalsTokenSum = tokenSum(totalsUsage);
  const dayTokenSum = dayItems.reduce((sum, day) => sum + tokenSum(tokensOf(day)), 0);
  const projectTokenSum = projectItems.reduce((sum, project) => sum + tokenSum(tokensOf(project)), 0);

  function estimateLayer(usage, denominator, label) {
    if (!totalsLayer.priced) {
      return layerOfBuckets([], { unpricedModels: [], reason: totalsLayer.reason || noPriceReason });
    }
    const share = denominator > 0 ? tokenSum(usage) / denominator : 0;
    const buckets = totalsLayer.byCurrency.map((bucket) => scaleBreakdown(bucket, share));
    return layerOfBuckets(buckets, {
      unpricedModels: tokenSum(usage) > 0 ? totalsLayer.unpricedModels : [],
      estimated: true,
      reason: `总览的${label}没有按模型拆分，费用按 token 占比分摊（估算）`
    });
  }

  const days = dayItems.map((day) => {
    const usage = tokensOf(day);
    const split = modelSplitOf(day);
    const layer = split
      ? priceModelSplit(split, table, hasPricing)
      : estimateLayer(usage, totalsTokenSum > 0 ? totalsTokenSum : dayTokenSum, '按日汇总');
    return { date: toText(day && day.date), usage, ...layer };
  });

  const projects = projectItems.map((project) => {
    const usage = tokensOf(project);
    const split = modelSplitOf(project);
    const layer = split
      ? priceModelSplit(split, table, hasPricing)
      : estimateLayer(usage, totalsTokenSum > 0 ? totalsTokenSum : projectTokenSum, '按项目汇总');
    return { project: toText(project && project.project), usage, ...layer };
  });

  return {
    currency: totalsLayer.currency,
    currencies: totalsLayer.currencies,
    priced: totalsLayer.priced,
    estimated: false,
    partial: totalsLayer.partial,
    unpricedModels: totalsLayer.unpricedModels,
    total: totalsLayer.total,
    byCurrency: totalsLayer.byCurrency,
    ...(totalsLayer.reason ? { reason: totalsLayer.reason } : {}),
    totals: totalsLayer,
    models,
    days,
    projects
  };
}

/** 在已归一化的费率里为目录模型找一条可复用的价格。 */
function findCatalogPrice(entries, provider, id, name) {
  const exact = entries.find((entry) => entry.provider === provider && entry.model === id);
  if (exact) return exact;
  const generic = entries.find((entry) => !entry.provider && entry.model === id);
  if (generic) return generic;
  if (name && name !== id) {
    const byName = entries.find(
      (entry) => entry.model === name && (!entry.provider || !provider || entry.provider === provider)
    );
    if (byName) return byName;
  }
  const candidates = entries.filter((entry) => entry.model === id);
  if (candidates.length === 1) return candidates[0];
  if (candidates.length > 1 && candidates.every((entry) => sameRates(entry, candidates[0]))) return candidates[0];
  return null;
}

/**
 * 从宿主模型目录（`{provider, id, name}` 数组）与本地价格快照生成 costTable。
 * 快照缺条目时返回空表并给出 `missing: 'no-pricing-snapshot'`，不猜测价格、不报错。
 * 目录条目只用于对齐 provider/model 命名（快照用显示名或未标供应商时补一条别名费率），
 * 快照里目录之外的历史模型仍然保留，供历史用量计价。
 */
export function buildCostTableFromCatalog(models = [], priceSnapshot = null) {
  const snapshot = priceSnapshot && typeof priceSnapshot === 'object' ? priceSnapshot : null;
  const snapshotEntries = snapshot && Array.isArray(snapshot.entries) ? snapshot.entries : [];
  const defaults = {
    currency: snapshot ? snapshot.currency : '',
    updatedAt: snapshot ? snapshot.updatedAt : ''
  };
  const table = createCostTable(snapshotEntries, defaults);
  const catalog = Array.isArray(models) ? models : [];
  if (table.entries.length === 0) {
    return { ...table, entries: [], missing: NO_PRICING_SNAPSHOT };
  }

  const aliasEntries = [];
  for (const item of catalog) {
    if (!item || typeof item !== 'object') continue;
    const provider = toText(item.provider).toLowerCase();
    const id = toText(item.id || item.model).toLowerCase();
    const name = toText(item.name).toLowerCase();
    if (!id) continue;
    const matched = findCatalogPrice(table.entries, provider, id, name);
    if (!matched) continue;
    aliasEntries.push({
      ...matched,
      provider,
      model: id,
      currency: matched.currency,
      effectiveFrom: matched.effectiveFrom,
      source: matched.source
    });
  }
  if (aliasEntries.length === 0) return { ...table, missing: null };
  const merged = createCostTable([...table.entries, ...aliasEntries], defaults);
  merged.missing = null;
  return merged;
}
