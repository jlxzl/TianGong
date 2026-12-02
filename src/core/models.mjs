/**
 * 天工（TianGong）官方模型目录、归一化、3P 池检测与单价估算模块
 */

export const MODEL_CATALOG = Object.freeze([
  {
    id: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    pricing: { input: 3.0, cache: 0.15, output: 15.0 }
  },
  {
    id: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    pricing: { input: 1.5, cache: 0.075, output: 7.5 }
  },
  {
    id: 'gemini-4-carbon',
    label: 'Gemini 4 Carbon',
    efforts: ['low', 'medium', 'high'],
    pricing: { input: 4.0, cache: 0.2, output: 20.0 }
  }
]);

export const EFFORT_LABELS = Object.freeze({
  low: 'Low（低）',
  medium: 'Medium（中）',
  high: 'High（高）',
  xhigh: 'XHigh（极高）'
});

export const RESEARCH_SUBAGENT_MODELS = Object.freeze([
  { id: 'flash_lite', label: 'flash_lite（极速最省）' },
  { id: 'flash', label: 'flash（推荐默认）' },
  { id: 'pro', label: 'pro（高能力）' },
  { id: 'inherit', label: 'inherit（继承主会话）' }
]);

export const THIRD_PARTY_MODEL_REGEX = /claude|gpt|\b3p\b|\b(?:opus|sonnet|haiku|o[134](?:-[a-z0-9]+)?|anthropic|openai)\b/i;

const EFFORT_ALIASES = new Map([
  ['low', 'low'],
  ['minimal', 'low'],
  ['min', 'low'],
  ['medium', 'medium'],
  ['med', 'medium'],
  ['high', 'high'],
  ['xhigh', 'xhigh'],
  ['x-high', 'xhigh'],
  ['extrahigh', 'xhigh'],
  ['extra-high', 'xhigh'],
  ['extra high', 'xhigh'],
  ['max', 'xhigh']
]);

const CATALOG_BY_ID = new Map(MODEL_CATALOG.map((m) => [m.id, m]));

const LEGACY_PRICING = new Map([
  ['gemini-3.8-flash', { input: 0.5, cache: 0.15, output: 3.0 }],
  ['gemini-4-argon', { input: 4.0, cache: 0.2, output: 20.0 }]
]);

const PARTNER_PRICING = new Map([
  ['claude-opus-5-5', { input: 4.0, cache: 0.2, output: 20.0 }],
  ['claude-sonnet-5-5', { input: 2.0, cache: 0.1, output: 10.0 }]
]);

let runtimePricingRates = [];

/**
 * 更新运行期官方定价覆盖表（由 pricing-store 在 Sidecar 启动与后台同步时注入）
 */
export function setRuntimePricingRates(rates) {
  runtimePricingRates = Array.isArray(rates) ? rates.slice() : [];
}

/**
 * 获取当前运行期官方定价覆盖表快照
 */
export function getRuntimePricingRates() {
  return runtimePricingRates.slice();
}

function resolveDynamicPricing(baseId, { rates = null, date = '', pricingMode = 'promo' } = {}) {
  const list = Array.isArray(rates) ? rates : runtimePricingRates;
  if (!list || list.length === 0 || !baseId) return null;
  const matched = list.find((r) => r && typeof r.model === 'string' && (baseId === r.model || baseId.startsWith(`${r.model}-`)));
  if (!matched) return null;
  const day = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
    ? date
    : new Date().toISOString().slice(0, 10);
  const hasScheduled = Boolean(matched.until && matched.next);
  const active = hasScheduled && (pricingMode === 'standard' || day >= matched.until)
    ? matched.next
    : matched;
  const input = Number(active?.input);
  const cache = Number(active?.cache);
  const output = Number(active?.output);
  if (!Number.isFinite(input) || !Number.isFinite(cache) || !Number.isFinite(output)) return null;
  return { input, cache, output };
}

/**
 * 将显示名或 ID 统一归一化为 canonical model ID（如 "Gemini 4 Neon (XHigh)" -> "gemini-4-neon-xhigh"）。
 * 空串或 "auto" 返回 ""。
 */
export function normalizeModelId(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.trim();
  if (!text) return '';
  const lower = text.toLowerCase();
  if (lower === 'auto' || lower === 'inherit' || lower === 'default') return '';

  // 提取括号内思考强度（若存在，如 "(XHigh)" / "(Extra High)"）；非 effort 括号标识（如 "(Argon)"）保留为模型段
  let effort = '';
  text = lower.replace(/\(([^)]+)\)/g, (_, inner) => {
    const cleaned = String(inner || '').trim().replace(/\s+/g, ' ');
    if (EFFORT_ALIASES.has(cleaned)) {
      effort = EFFORT_ALIASES.get(cleaned);
      return ' ';
    }
    return ` ${cleaned} `;
  });

  // 去掉类似 [planner] / [execution] 角色后缀
  text = text.replace(/\[[^\]]*\]/g, ' ').trim();

  // 将空白与下划线规整为连字符
  text = text.replace(/[\s_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');

  // 去掉客户端载荷中可能附带的 -tiered 段（如 gemini-4-hydrogen-tiered-high -> gemini-4-hydrogen-high）
  text = text.replace(/-tiered(?=-|$)/g, '');

  // 统一 Gemini 3.8 Flash 版本号写法（3-8 -> 3.8）
  text = text.replace(/\bgemini-3-8-flash\b/g, 'gemini-3.8-flash');
  // 统一 Claude 版本号小数点为连字符（claude-opus-5.5 -> claude-opus-5-5）
  text = text.replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/g, '$1-$2');
  // 统一 GPT 版本号空白或点号
  text = text.replace(/(gpt-\d+)\.(\d+)/g, '$1-$2');

  // 若末尾已携带思考强度后缀（含所有 EFFORT_ALIASES 别名），提取并归一
  const suffixMatch = text.match(/-(extra-high|extrahigh|x-high|xhigh|max|high|medium|med|low|minimal|min)$/);
  if (suffixMatch) {
    const mapped = EFFORT_ALIASES.get(suffixMatch[1]);
    if (mapped) {
      if (!effort) effort = mapped;
      text = text.slice(0, -suffixMatch[0].length);
    }
  }

  return effort ? `${text}-${effort}` : text;
}

/**
 * 判定给定模型名/ID 是否属于第三方池（Claude / GPT / 3P）
 */
export function isThirdPartyModel(raw) {
  if (typeof raw !== 'string') return false;
  return THIRD_PARTY_MODEL_REGEX.test(raw.trim());
}

/**
 * 拆分 canonical model ID 为 { baseId, effort }
 */
export function splitModelId(raw) {
  const normalized = normalizeModelId(raw);
  if (!normalized) return { baseId: '', effort: '' };
  const match = normalized.match(/^(.*)-(low|medium|high|xhigh)$/);
  if (match) {
    return { baseId: match[1], effort: match[2] };
  }
  return { baseId: normalized, effort: '' };
}

/**
 * 校验模型 ID 是否属于天工官方推荐目录且思考强度合法
 */
export function isValidCatalogModelId(raw) {
  const { baseId, effort } = splitModelId(raw);
  const entry = CATALOG_BY_ID.get(baseId);
  if (!entry) return false;
  return Boolean(effort && entry.efforts.includes(effort));
}

/**
 * 组合基础模型 ID 与思考强度；若强度对该模型非法则自动回落至合法强度（优先 high）
 */
export function composeModelId(baseId, effort) {
  const entry = CATALOG_BY_ID.get(baseId);
  if (!entry) return '';
  if (entry.efforts.includes(effort)) return `${entry.id}-${effort}`;
  if (entry.efforts.includes('high')) return `${entry.id}-high`;
  return `${entry.id}-${entry.efforts[entry.efforts.length - 1]}`;
}

/**
 * 判断两个模型标识是否等价（归一化后比较；任一方为空/auto 时返回 false）
 */
export function isSameNormalizedModel(a, b) {
  const na = normalizeModelId(a);
  const nb = normalizeModelId(b);
  if (!na || !nb) return false;
  return na === nb;
}

/**
 * 判断两个已知模型标识是否明确不同（任一方为空/auto 时返回 false，避免误报）
 */
export function isDifferentNormalizedModel(a, b) {
  const na = normalizeModelId(a);
  const nb = normalizeModelId(b);
  if (!na || !nb) return false;
  return na !== nb;
}

/**
 * 判定指定模型是否拥有已知正式定价（覆盖动态同步价目表与内置目录；未知新模型返回 false 以防误外推）
 */
export function hasKnownModelPricing(raw, { rates = null } = {}) {
  const { baseId } = splitModelId(raw);
  if (!baseId) return false;
  if (resolveDynamicPricing(baseId, { rates })) return true;
  if (CATALOG_BY_ID.has(baseId) || LEGACY_PRICING.has(baseId)) return true;
  for (const prefix of PARTNER_PRICING.keys()) {
    if (baseId === prefix || baseId.startsWith(`${prefix}-`)) return true;
  }
  return (
    baseId.includes('neon') ||
    baseId.includes('hydrogen') ||
    baseId.includes('flash') ||
    baseId.includes('carbon') ||
    baseId.includes('argon')
  );
}

/**
 * 查找模型估算价格（美元 / 百万 token，优先使用已同步的官方价目表，未命中回落内置目录）
 */
export function getModelPricing(raw, { rates = null, date = '', pricingMode = 'promo' } = {}) {
  const { baseId } = splitModelId(raw);
  if (!baseId) return null;
  const dynamic = resolveDynamicPricing(baseId, { rates, date, pricingMode });
  if (dynamic) return dynamic;
  if (CATALOG_BY_ID.has(baseId)) return CATALOG_BY_ID.get(baseId).pricing;
  if (LEGACY_PRICING.has(baseId)) return LEGACY_PRICING.get(baseId);
  for (const [prefix, pricing] of PARTNER_PRICING.entries()) {
    if (baseId === prefix || baseId.startsWith(`${prefix}-`)) return pricing;
  }
  if (baseId.includes('neon')) return CATALOG_BY_ID.get('gemini-4-neon').pricing;
  if (baseId.includes('hydrogen')) return CATALOG_BY_ID.get('gemini-4-hydrogen').pricing;
  if (baseId.includes('flash')) return LEGACY_PRICING.get('gemini-3.8-flash');
  if (baseId.includes('carbon')) return CATALOG_BY_ID.get('gemini-4-carbon').pricing;
  if (baseId.includes('argon')) return LEGACY_PRICING.get('gemini-4-argon');
  return { input: 3.0, cache: 0.15, output: 15.0 };
}

/**
 * 估算单次冷启动未命中输入的美元费用（与缓存命中的净差额一并返回）
 */
export function estimateColdStartCostUsd(ctxTokens, modelRaw) {
  const tokens = Number(ctxTokens);
  if (!Number.isFinite(tokens) || tokens <= 0) {
    return { uncachedUsd: 0, cachedUsd: 0, extraWasteUsd: 0 };
  }
  const pricing = getModelPricing(modelRaw) || { input: 3.0, cache: 0.15, output: 15.0 };
  const uncachedUsd = (tokens / 1e6) * pricing.input;
  const cachedUsd = (tokens / 1e6) * pricing.cache;
  const extraWasteUsd = Math.max(0, uncachedUsd - cachedUsd);
  return {
    uncachedUsd: Number(uncachedUsd.toFixed(4)),
    cachedUsd: Number(cachedUsd.toFixed(4)),
    extraWasteUsd: Number(extraWasteUsd.toFixed(4))
  };
}

function toSafeTokenCount(raw) {
  if (
    raw === null ||
    raw === undefined ||
    typeof raw === 'boolean' ||
    typeof raw === 'symbol' ||
    typeof raw === 'object' ||
    (typeof raw === 'string' && raw.trim() === '')
  ) {
    return 0;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * 按模型单价估算一次或累计调用的美元开销拆分（保留 6 位小数精度，复用 getModelPricing）
 */
export function estimateUsageCostUsd({
  inputTokens = 0,
  cacheReadTokens = 0,
  outputTokens = 0,
  model = '',
  rates = null,
  date = '',
  pricingMode = 'promo'
} = {}) {
  const safeInput = toSafeTokenCount(inputTokens);
  const safeCache = toSafeTokenCount(cacheReadTokens);
  const safeOutput = toSafeTokenCount(outputTokens);
  if (!safeInput && !safeCache && !safeOutput) {
    return { inputUsd: 0, cacheUsd: 0, outputUsd: 0, totalUsd: 0 };
  }
  const pricing = getModelPricing(model, { rates, date, pricingMode }) || { input: 3.0, cache: 0.15, output: 15.0 };
  const rawInputUsd = (safeInput / 1e6) * pricing.input;
  const rawCacheUsd = (safeCache / 1e6) * pricing.cache;
  const rawOutputUsd = (safeOutput / 1e6) * pricing.output;
  const rawTotalUsd = rawInputUsd + rawCacheUsd + rawOutputUsd;
  return {
    inputUsd: Number(rawInputUsd.toFixed(6)),
    cacheUsd: Number(rawCacheUsd.toFixed(6)),
    outputUsd: Number(rawOutputUsd.toFixed(6)),
    totalUsd: Number(rawTotalUsd.toFixed(6))
  };
}

/**
 * 识别放行目标模型是否属于合规轻量档位（Hydrogen / Flash），用于正反馈分流统计
 */
export function classifyLightweightModel(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === 'auto' || trimmed === 'inherit' || trimmed === 'default' || trimmed === 'pro') {
    return null;
  }
  if (isThirdPartyModel(trimmed)) return null;
  if (trimmed === 'flash' || trimmed === 'flash_lite' || trimmed === 'flash-lite') {
    return 'flash';
  }
  const { baseId } = splitModelId(trimmed);
  if (!baseId) return null;
  if (baseId === 'gemini-4-hydrogen' || baseId.includes('hydrogen')) return 'hydrogen';
  if (baseId === 'gemini-3.8-flash' || baseId.includes('flash')) return 'flash';
  return null;
}

const LIGHTWEIGHT_BASELINE_PROFILES = Object.freeze({
  swarm_add: Object.freeze({ input: 40_000, cache: 200_000, output: 8_000 }),
  swarm_monitor: Object.freeze({ input: 15_000, cache: 80_000, output: 3_000 }),
  invoke_subagent: Object.freeze({ input: 25_000, cache: 100_000, output: 4_000 })
});

/**
 * 基于 MODEL_CATALOG 单价估算单次（或批量）轻量角色分流相对 Gemini 4 Neon 的保守节省额（美元）
 */
export function estimateLightweightRouteSavedUsd(
  family,
  { source = 'swarm_add', count = 1, isMonitor = false } = {}
) {
  const targetId = family === 'hydrogen'
    ? 'gemini-4-hydrogen'
    : (family === 'flash' ? 'gemini-3.8-flash' : '');
  if (!targetId) return 0;

  const neonPricing = CATALOG_BY_ID.get('gemini-4-neon')?.pricing;
  const targetPricing = CATALOG_BY_ID.get(targetId)?.pricing || LEGACY_PRICING.get(targetId);
  if (!neonPricing || !targetPricing) return 0;

  const profileKey = source === 'invoke_subagent'
    ? 'invoke_subagent'
    : (isMonitor ? 'swarm_monitor' : 'swarm_add');
  const profile = LIGHTWEIGHT_BASELINE_PROFILES[profileKey];
  const rawCount = (
    (typeof count !== 'number' && typeof count !== 'string') ||
    (typeof count === 'string' && count.trim() === '')
  ) ? NaN : Number(count);
  if (!Number.isFinite(rawCount) || Math.floor(rawCount) <= 0) return 0;
  const safeCount = Math.min(50, Math.floor(rawCount));

  const calcCost = (p) =>
    (profile.input / 1e6) * p.input +
    (profile.cache / 1e6) * p.cache +
    (profile.output / 1e6) * p.output;

  const perRouteSaved = Math.max(0, calcCost(neonPricing) - calcCost(targetPricing));
  return Number((perRouteSaved * safeCount).toFixed(4));
}

/**
 * 将 canonical model ID 格式化为人类可读标签（如 "Gemini 4 Hydrogen (Low)"）
 */
export function formatModelLabel(raw) {
  const { baseId, effort } = splitModelId(raw);
  const entry = CATALOG_BY_ID.get(baseId);
  if (!entry) return String(raw || '');
  const effortName = effort === 'xhigh'
    ? 'XHigh'
    : (effort ? effort[0].toUpperCase() + effort.slice(1) : '');
  return effortName ? `${entry.label} (${effortName})` : entry.label;
}
