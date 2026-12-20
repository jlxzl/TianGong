/**
 * 天工（TianGong）官方模型目录、归一化、3P 池检测与单价估算模块
 */

import { readModelCatalogCache } from './model-catalog-cache.mjs';

export const MODEL_CATALOG = Object.freeze([
  {
    id: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    pricing: { input: 3.0, cache: 0.15, output: 15.0 }
  },
  {
    id: 'gemini-helium',
    label: 'Gemini Helium',
    efforts: ['low', 'medium', 'high', 'xhigh'],
    pricing: { input: 1.5, cache: 0.075, output: 7.5 }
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

const HOST_SUBAGENT_LABELS = Object.freeze(Object.assign(Object.create(null), {
  'gemini-4-neon': 'Gemini Neon',
  'gemini-helium': 'Gemini Helium',
  'gemini-4-hydrogen': 'Gemini Hydrogen',
  'gemini-4-carbon': 'Gemini Carbon'
}));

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

export const MODELS_DEV_PRICING_SOURCE = 'https://models.dev/api.json';

const CATALOG_BY_ID = new Map(MODEL_CATALOG.map((m) => [m.id, m]));

function buildEffectiveCatalogFromCache(cache) {
  const result = MODEL_CATALOG.map((m) => ({
    ...m,
    efforts: [...m.efforts],
    ...(m.pricing ? { pricing: { ...m.pricing } } : {})
  }));
  if (!cache || !Array.isArray(cache.models) || cache.models.length === 0) {
    return result;
  }
  const seen = new Set(CATALOG_BY_ID.keys());
  for (const item of cache.models) {
    if (!item || typeof item.id !== 'string' || !item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    result.push({
      id: item.id,
      label: typeof item.label === 'string' && item.label ? item.label : item.id,
      efforts: Array.isArray(item.efforts) ? [...item.efforts] : []
    });
  }
  return result;
}

/**
 * 获取当前有效模型目录（内置 MODEL_CATALOG + 动态缓存未知 ID；同 ID 冲突严格保留内置条目）
 */
export function getEffectiveCatalog(opts = {}) {
  const cache = readModelCatalogCache(opts);
  return buildEffectiveCatalogFromCache(cache);
}

/**
 * 获取有效模型目录与来源元信息（供设置面板与运行态接口使用）
 */
export function getEffectiveCatalogInfo(opts = {}) {
  const cache = readModelCatalogCache(opts);
  return {
    models: buildEffectiveCatalogFromCache(cache),
    source: cache ? cache.source : 'builtin',
    fetchedAt: cache ? cache.fetchedAt : 0
  };
}

function findEffectiveCatalogEntry(baseId, opts) {
  if (typeof baseId !== 'string' || !baseId) return null;
  const builtin = CATALOG_BY_ID.get(baseId);
  if (builtin) return builtin;
  const effective = getEffectiveCatalog(opts);
  return effective.find((m) => m.id === baseId) || null;
}

const AUTHORITATIVE_MODEL_ALIASES = Object.freeze(Object.assign(Object.create(null), {
  'gemini-carbon': 'gemini-4-carbon',
  'gemini-neon': 'gemini-4-neon',
  'gemini-hydrogen': 'gemini-4-hydrogen',
  'gemini-argon': 'gemini-4-argon',
  'gemini-4-helium': 'gemini-helium'
}));

const LEGACY_PRICING = new Map([
  ['gemini-3.8-flash', { input: 0.5, cache: 0.15, output: 3.0 }],
  ['gemini-4-argon', { input: 4.0, cache: 0.2, output: 20.0 }]
]);

const PARTNER_PRICING = new Map([
  ['claude-opus-5-5', { input: 4.0, cache: 0.2, output: 20.0 }],
  ['claude-sonnet-5-5', { input: 2.0, cache: 0.1, output: 10.0 }]
]);

const GATEWAY_PREFIXES = [
  'accounts/fireworks/models/',
  'accounts/fireworks/routers/',
  'workers-ai/',
  '@cf/',
  'hf:'
];

const RESOURCE_PREFIXES = ['global.', 'us.', 'eu.', 'apac.'];

const RESOURCE_SUFFIXES = [
  /@default$/i,
  /@\d{8}$/,
  /-v\d+(?::\d+)?$/i,
  /:\d+$/,
  /-\d{4}-\d{2}-\d{2}$/,
  /-\d{8}$/,
  /-\d{6}$/
];

const SUBSCRIPTION_PLAN_PROVIDER_RE = /(?:^|-)(?:coding|code|token)-plan(?:-|$)/i;

const KNOWN_3P_PREFIX_RE = /^(?:deepseek|qwen|kimi|moonshot|glm|chatglm|gpt|claude|grok|llama|mistral|codestral|pixtral|minimax|mimo|command|nemotron|o[134](?:-|$))/i;

const PROVIDER_ALIASES = Object.freeze(Object.assign(Object.create(null), {
  'deepseek-official': 'deepseek',
  'deepseek-account': 'deepseek',
  'kimi-coding': 'moonshotai',
  'minimax-cn': 'minimax',
  'zai-coding-cn': 'zhipuai',
  claude: 'anthropic',
  codex: 'openai',
  'google-vertex': 'google',
  'google-ai-studio': 'google',
  gemini: 'google',
  aistudio: 'google',
  fireworks: 'fireworks-ai',
  together: 'togetherai',
  'vercel-ai-gateway': 'vercel',
  qwen: 'alibaba',
  dashscope: 'alibaba',
  zhipu: 'zhipuai',
  zai: 'zhipuai',
  moonshot: 'moonshotai',
  kimi: 'moonshotai',
  'kimi-code-plan-global': 'moonshotai',
  'kimi-code-plan-cn': 'moonshotai-cn',
  'zai-coding-plan': 'zai',
  'zhipuai-coding-plan': 'zhipuai',
  'xiaomi-token-plan-ams': 'xiaomi',
  'xiaomi-token-plan-cn': 'xiaomi',
  'xiaomi-token-plan-sgp': 'xiaomi',
  'minimax-coding-plan': 'minimax',
  'minimax-cn-coding-plan': 'minimax-cn'
}));

const FAMILY_VENDORS = Object.freeze([
  ['codestral-', ['mistral']],
  ['pixtral-', ['mistral']],
  ['nemotron-', ['nvidia']],
  ['deepseek-', ['deepseek']],
  ['minimax-', ['minimax', 'minimax-cn']],
  ['mimo-', ['xiaomi']],
  ['command-', ['cohere']],
  ['gemini-', ['google']],
  ['gemma-', ['google']],
  ['claude-', ['anthropic']],
  ['llama-', ['meta']],
  ['mistral-', ['mistral']],
  ['grok-', ['xai']],
  ['kimi-', ['moonshotai', 'moonshotai-cn']],
  ['moonshot-', ['moonshotai', 'moonshotai-cn']],
  ['glm-', ['zhipuai', 'zai']],
  ['chatglm', ['zhipuai', 'zai']],
  ['gpt-', ['openai']],
  ['chatgpt-', ['openai']],
  ['o1-', ['openai']],
  ['o3-', ['openai']],
  ['o4-', ['openai']],
  ['qwen', ['alibaba', 'alibaba-cn']]
]);

let runtimePricingRates = [];
let runtimePricingIndex = null;
let runtimePricingVersion = 0;
const rateIndexMemo = new WeakMap();

/**
 * 判断费率数值是否在合法 USD/1M 范围内（允许 0）
 */
export function toValidRateNumber(value) {
  if (
    value === null ||
    value === undefined ||
    typeof value === 'boolean' ||
    typeof value === 'symbol' ||
    typeof value === 'object'
  ) {
    return null;
  }
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 1000 ? n : null;
}

/**
 * 判断供应商或模型标识是否属于订阅制 $0 套餐分支（如 *-coding-plan*、*-code-plan*、*-token-plan*）
 */
export function isSubscriptionPlanProvider(pid) {
  if (typeof pid !== 'string' || !pid) return false;
  return SUBSCRIPTION_PLAN_PROVIDER_RE.test(pid.trim().toLowerCase());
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
  const input = toValidRateNumber(active?.input);
  const cache = toValidRateNumber(active?.cache);
  const output = toValidRateNumber(active?.output);
  if (input === null || cache === null || output === null) return null;
  return { input, cache, output };
}

/**
 * 更新运行期官方定价覆盖表（由 pricing-store 在 Sidecar 启动与后台同步时注入）
 */
export function setRuntimePricingRates(rates) {
  runtimePricingRates = Array.isArray(rates) ? rates.slice() : [];
  runtimePricingIndex = runtimePricingRates.length > 0 ? buildRateIndex(runtimePricingRates) : null;
  runtimePricingVersion += 1;
}

/**
 * 获取当前运行期定价版本号（供缓存键感知运行时费率切换并自动失效）
 */
export function getRuntimePricingVersion() {
  return runtimePricingVersion;
}

/**
 * 获取当前运行期官方定价覆盖表快照
 */
export function getRuntimePricingRates() {
  return runtimePricingRates.slice();
}

function stripPrefixes(input, prefixes) {
  let out = input;
  let changed = true;
  while (changed) {
    changed = false;
    for (const prefix of prefixes) {
      if (!out.startsWith(prefix)) continue;
      out = out.slice(prefix.length);
      changed = true;
      break;
    }
  }
  return out;
}

const DOT_ORG_PREFIX_RE = /^(anthropic|openai|google|deepseek|meta|mistral|cohere|alibaba|qwen|moonshotai|zhipuai|xai|minimax|nvidia|xiaomi)\.([a-z].*)$/i;

function bareModelOf(id) {
  const slash = id.lastIndexOf('/');
  return slash >= 0 ? id.slice(slash + 1) : id;
}

function extractOrgAndRest(id) {
  let stripped = stripPrefixes(id, GATEWAY_PREFIXES);
  const slash = stripped.indexOf('/');
  if (slash > 0) {
    return {
      org: stripped.slice(0, slash).toLowerCase(),
      rest: stripped.slice(slash + 1)
    };
  }
  stripped = stripPrefixes(stripped, RESOURCE_PREFIXES);
  const dotMatch = stripped.match(DOT_ORG_PREFIX_RE);
  if (dotMatch) {
    return {
      org: dotMatch[1].toLowerCase(),
      rest: dotMatch[2]
    };
  }
  return { org: '', rest: id };
}

function orgOf(id) {
  return extractOrgAndRest(id).org;
}

function labOf(canonical) {
  if (typeof canonical !== 'string' || !canonical) return '';
  const slash = canonical.indexOf('/');
  return slash > 0 ? canonical.slice(0, slash).toLowerCase() : '';
}

function normalizePricingModelId(id) {
  if (typeof id !== 'string' || !id) return '';
  let out = stripPrefixes(id.trim().toLowerCase(), GATEWAY_PREFIXES);
  out = stripPrefixes(out, RESOURCE_PREFIXES);
  let changed = true;
  while (changed) {
    changed = false;
    for (const suffix of RESOURCE_SUFFIXES) {
      if (!suffix.test(out)) continue;
      out = out.replace(suffix, '');
      changed = true;
      break;
    }
    if (!changed && out.endsWith('-latest')) {
      out = out.slice(0, -'-latest'.length);
      changed = true;
    }
  }
  out = out.replace(/v(\d+)p(\d+)/g, 'v$1-$2');
  out = out.replace(/[._]/g, '-');
  out = out.replace(/-+/g, '-').replace(/^-|-$/g, '');
  return out;
}

function suffixKeys(key) {
  const parts = key.split(/[/-]+/).filter((part) => part.length > 0);
  const tails = [];
  for (let index = 1; index < parts.length; index += 1) {
    tails.push(parts.slice(index).join('-'));
  }
  return tails;
}

function familyVendorsOf(model) {
  const bare = normalizePricingModelId(bareModelOf(model));
  if (!bare) return [];
  if (bare === 'o1' || bare === 'o3' || bare === 'o4') return ['openai'];
  const hit = FAMILY_VENDORS.find(([prefix]) => bare.startsWith(prefix));
  return hit ? hit[1] : [];
}

function stripQueryForPricing(raw) {
  if (typeof raw !== 'string') return { rawForm: '', strippedForm: '' };
  let text = raw.trim().toLowerCase();
  if (!text || text === 'auto' || text === 'inherit' || text === 'default') {
    return { rawForm: '', strippedForm: '' };
  }
  text = text.replace(/\(([^)]+)\)/g, (_, inner) => {
    const cleaned = String(inner || '').trim().replace(/\s+/g, ' ');
    return EFFORT_ALIASES.has(cleaned) ? ' ' : ` ${cleaned} `;
  });
  text = text.replace(/\[[^\]]*\]/g, ' ').trim();
  text = text.replace(/\s*\/\s*/g, '/');
  text = text.replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  text = text.replace(/-tiered(?=-|$)/g, '');
  if (!text) return { rawForm: '', strippedForm: '' };

  const suffixMatch = text.match(/-(extra-high|extrahigh|x-high|xhigh|max|high|medium|med|low|minimal|min)$/);
  const strippedForm = suffixMatch && EFFORT_ALIASES.has(suffixMatch[1])
    ? text.slice(0, -suffixMatch[0].length)
    : text;
  return { rawForm: text, strippedForm: strippedForm || text };
}

function sameRateValues(a, b) {
  const close = (x, y) => Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(x));
  return close(a.input, b.input) && close(a.cache, b.cache) && close(a.output, b.output);
}

function isModelsDevEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  return entry.source === MODELS_DEV_PRICING_SOURCE || Boolean(entry.provider);
}

function buildRateIndex(list) {
  const authoritative = [];
  const devBranches = new Map();
  const devAll = [];

  for (const r of list) {
    if (!r || typeof r.model !== 'string' || !r.model) continue;
    if (!isModelsDevEntry(r)) {
      authoritative.push({
        entry: r,
        model: r.model.trim().toLowerCase(),
        normModel: normalizePricingModelId(r.model)
      });
      continue;
    }
    const pid = typeof r.provider === 'string' ? r.provider.trim().toLowerCase() : '';
    if (isSubscriptionPlanProvider(pid) || isSubscriptionPlanProvider(r.model)) continue;
    const mid = r.model.trim().toLowerCase();
    const canonical = typeof r.canonical === 'string' ? r.canonical.trim().toLowerCase() : '';
    const normMid = normalizePricingModelId(mid);
    const bareMid = bareModelOf(mid);
    const normBareMid = bareMid === mid ? normMid : normalizePricingModelId(bareMid);
    const item = {
      entry: r,
      pid,
      model: mid,
      bareModel: bareMid,
      normModel: normMid,
      normBareModel: normBareMid,
      suffixes: suffixKeys(mid),
      normSuffixes: suffixKeys(normMid),
      canonical,
      lab: labOf(canonical)
    };
    devAll.push(item);
    if (pid) {
      let arr = devBranches.get(pid);
      if (!arr) {
        arr = [];
        devBranches.set(pid, arr);
      }
      arr.push(item);
    }
  }

  const devMultiVendor = new Map();
  for (const [pid, items] of devBranches.entries()) {
    const labs = new Set();
    for (const item of items) {
      if (item.lab) labs.add(item.lab);
    }
    if (labs.size > 1) {
      devMultiVendor.set(pid, true);
      continue;
    }
    const families = new Set();
    for (const item of items) {
      const vendors = familyVendorsOf(item.model);
      if (vendors.length > 0) families.add(vendors[0]);
    }
    devMultiVendor.set(pid, families.size > 1);
  }

  return { authoritative, devBranches, devMultiVendor, devAll };
}

function getRateIndex(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  if (list === runtimePricingRates && runtimePricingIndex) return runtimePricingIndex;
  const cached = rateIndexMemo.get(list);
  if (cached && cached.length === list.length) return cached.index;
  const index = buildRateIndex(list);
  rateIndexMemo.set(list, { length: list.length, index });
  return index;
}

function isGoogleScopedOrg(org) {
  return !org || org === 'google' || org === 'google-vertex' || org === 'aistudio' || org === 'gemini';
}

function isGoogleScopedProvider(provider) {
  const explicitProv = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
  return (
    !explicitProv ||
    explicitProv === 'google' ||
    explicitProv === 'google-vertex' ||
    explicitProv === 'google-ai-studio' ||
    explicitProv === 'gemini' ||
    explicitProv === 'aistudio' ||
    explicitProv === 'vertex'
  );
}

function lookupAuthoritativeInIndex(modelRaw, index, opts) {
  if (!index || index.authoritative.length === 0) return null;
  const { baseId } = splitModelId(modelRaw);
  if (!baseId) return null;
  const bareBaseId = bareModelOf(baseId);
  const normBaseId = normalizePricingModelId(baseId);
  const normBareBaseId = normalizePricingModelId(bareBaseId);
  const googleScopeOk = isGoogleScopedOrg(orgOf(baseId)) && isGoogleScopedProvider(opts?.provider);
  const allowGoogleAlias = googleScopeOk;
  const isItemAllowedForProvider = (item) =>
    googleScopeOk || !(item.model.startsWith('gemini-') || item.model.startsWith('gemma-'));
  const aliasBaseId = allowGoogleAlias ? (AUTHORITATIVE_MODEL_ALIASES[baseId] || '') : '';
  const aliasBareId = allowGoogleAlias ? (AUTHORITATIVE_MODEL_ALIASES[bareBaseId] || '') : '';
  const aliasNormBaseId = allowGoogleAlias ? (AUTHORITATIVE_MODEL_ALIASES[normBaseId] || '') : '';
  const aliasNormBareId = allowGoogleAlias ? (AUTHORITATIVE_MODEL_ALIASES[normBareBaseId] || '') : '';

  // 1. 精确匹配（含去 org 前缀与限定 Google 域内的官方无版本号短显示名别名，如 Gemini Carbon -> gemini-4-carbon）
  let matched = index.authoritative.find(
    (item) =>
      isItemAllowedForProvider(item) && (
        item.model === baseId ||
        (bareBaseId !== baseId && item.model === bareBaseId) ||
        (aliasBaseId && item.model === aliasBaseId) ||
        (aliasBareId && item.model === aliasBareId)
      )
  );
  // 2. 规范化匹配（兼容日期后缀、区域前缀与点号变体，同时映射 Google 域短别名）
  if (!matched && normBareBaseId) {
    matched = index.authoritative.find(
      (item) =>
        isItemAllowedForProvider(item) && (
          (normBaseId && (item.model === normBaseId || item.normModel === normBaseId)) ||
          item.model === normBareBaseId ||
          item.normModel === normBareBaseId ||
          (aliasNormBaseId && (item.model === aliasNormBaseId || item.normModel === aliasNormBaseId)) ||
          (aliasNormBareId && (item.model === aliasNormBareId || item.normModel === aliasNormBareId))
        )
    );
  }
  // 3. 家族/版本前缀匹配（优先最长模型 ID，保持既有兼容性）
  if (!matched) {
    let best = null;
    for (const item of index.authoritative) {
      if (!isItemAllowedForProvider(item)) continue;
      if (
        baseId.startsWith(`${item.model}-`) ||
        (bareBaseId !== baseId && bareBaseId.startsWith(`${item.model}-`))
      ) {
        if (!best || item.model.length > best.model.length) best = item;
      }
    }
    matched = best;
  }

  if (!matched) return null;
  const rate = resolveEffectiveRate(matched.entry, opts);
  return rate ? { entry: matched.entry, rate, via: 'authoritative' } : null;
}

function pickBranchCandidates(items, matcher, opts) {
  const candidates = [];
  for (const item of items) {
    if (!matcher(item)) continue;
    const rate = resolveEffectiveRate(item.entry, opts);
    if (!rate) continue;
    if (!candidates.some((c) => c.item.pid === item.pid && sameRateValues(c.rate, rate))) {
      candidates.push({ item, rate });
    }
  }
  if (candidates.length === 0) return { kind: 'miss' };
  const first = candidates[0];
  if (candidates.every((c) => sameRateValues(c.rate, first.rate))) {
    return { kind: 'hit', item: first.item, rate: first.rate };
  }
  return { kind: 'ambiguous', count: candidates.length };
}

function lookupBranchItems(items, queries, opts, minStage = 0) {
  for (const q of queries) {
    if (!q) continue;
    const bare = bareModelOf(q);
    const normQ = normalizePricingModelId(q);
    const normBare = bare === q ? normQ : normalizePricingModelId(bare);

    const stages = [
      {
        via: 'direct',
        match: (item) => item.model === q || (bare !== q && item.model === bare)
      },
      {
        via: 'branch-suffix',
        match: (item) =>
          item.suffixes.includes(q) || (bare !== q && item.suffixes.includes(bare))
      },
      {
        via: 'branch-normalized',
        match: (item) =>
          (normQ && item.normModel === normQ) ||
          (normBare && normBare !== normQ && item.normModel === normBare)
      },
      {
        via: 'branch-normalized',
        match: (item) =>
          (normQ && item.normSuffixes.includes(normQ)) ||
          (normBare && normBare !== normQ && item.normSuffixes.includes(normBare))
      }
    ];

    for (let i = minStage; i < stages.length; i += 1) {
      const stage = stages[i];
      const picked = pickBranchCandidates(items, stage.match, opts);
      if (picked.kind === 'miss') continue;
      if (picked.kind === 'ambiguous') return picked;
      return { kind: 'hit', item: picked.item, rate: picked.rate, via: stage.via };
    }
  }
  return { kind: 'miss' };
}

function collectCatalogCandidates(devAll, queries, opts) {
  const seen = [];
  const pushAll = (matcher) => {
    for (const item of devAll) {
      if (!matcher(item)) continue;
      const rate = resolveEffectiveRate(item.entry, opts);
      if (!rate) continue;
      if (!seen.some((c) => c.item.pid === item.pid && sameRateValues(c.rate, rate))) {
        seen.push({ item, rate });
      }
    }
    return seen.length > 0;
  };

  for (const q of queries) {
    if (!q) continue;
    const bare = bareModelOf(q);
    const normQ = normalizePricingModelId(q);
    const normBare = bare === q ? normQ : normalizePricingModelId(bare);
    if (pushAll((item) => item.model === q || item.bareModel === q)) return seen;
    if (bare !== q && pushAll((item) => item.model === bare || item.bareModel === bare)) return seen;
    if (normQ && pushAll((item) => item.normModel === normQ || item.normBareModel === normQ)) return seen;
    if (normBare && normBare !== normQ && pushAll((item) => item.normModel === normBare || item.normBareModel === normBare)) return seen;
  }
  return seen;
}

function lookupModelsDevInIndex(modelRaw, index, opts = {}) {
  if (!index || index.devAll.length === 0) return null;
  const { rawForm, strippedForm } = stripQueryForPricing(modelRaw);
  if (!rawForm) return null;
  const queries = strippedForm && strippedForm !== rawForm ? [rawForm, strippedForm] : [rawForm];
  const explicitPid = typeof opts.provider === 'string' ? opts.provider.trim().toLowerCase() : '';

  // 1-4. 显式供应商直达、后缀、规范化及供应商别名（如 codex->openai, google-vertex->google）
  if (explicitPid) {
    const branch = index.devBranches.get(explicitPid);
    if (branch) {
      const hit = lookupBranchItems(branch, queries, opts);
      if (hit.kind === 'hit') return { entry: hit.item.entry, rate: hit.rate, via: hit.via };
      if (hit.kind === 'ambiguous') return null;
      const aliasPid = PROVIDER_ALIASES[explicitPid];
      if (!aliasPid && !index.devMultiVendor.get(explicitPid)) return null;
    }
    const aliasPid = PROVIDER_ALIASES[explicitPid];
    if (aliasPid && aliasPid !== explicitPid) {
      const aliasBranch = index.devBranches.get(aliasPid);
      if (aliasBranch) {
        const hit = lookupBranchItems(aliasBranch, queries, opts);
        if (hit.kind === 'hit') return { entry: hit.item.entry, rate: hit.rate, via: 'provider-alias' };
        if (hit.kind === 'ambiguous') return null;
        if (!index.devMultiVendor.get(explicitPid) && !index.devMultiVendor.get(aliasPid)) return null;
      }
    }
  }

  // 5. 模型 ID 自带组织/供应商前缀分支（如 google-vertex/gemini-2.5-pro, codex/gpt-5.2, us.anthropic.claude-*）
  const orgOrder = [];
  const orgQueryMap = new Map();
  for (const q of queries) {
    const { org, rest } = extractOrgAndRest(q);
    if (!org) continue;
    let bucket = orgQueryMap.get(org);
    if (!bucket) {
      bucket = [];
      orgQueryMap.set(org, bucket);
      orgOrder.push(org);
    }
    const bare = bareModelOf(rest);
    if (rest && !bucket.includes(rest)) bucket.push(rest);
    if (bare && !bucket.includes(bare)) bucket.push(bare);
  }

  for (const org of orgOrder) {
    const orgQueries = orgQueryMap.get(org);
    const orgBranch = index.devBranches.get(org);
    if (orgBranch) {
      const hit = lookupBranchItems(orgBranch, orgQueries, opts);
      if (hit.kind === 'hit') return { entry: hit.item.entry, rate: hit.rate, via: 'org-branch' };
      if (hit.kind === 'ambiguous') return null;
    }
    const orgAlias = PROVIDER_ALIASES[org];
    if (orgAlias && orgAlias !== org) {
      const aliasBranch = index.devBranches.get(orgAlias);
      if (aliasBranch) {
        const hit = lookupBranchItems(aliasBranch, orgQueries, opts);
        if (hit.kind === 'hit') return { entry: hit.item.entry, rate: hit.rate, via: 'provider-alias' };
        if (hit.kind === 'ambiguous') return null;
      }
    }
    if (orgBranch && !orgAlias && !index.devMultiVendor.get(org)) {
      return null;
    }
  }

  // 6. Canonical maker（由 canonical_model_id 指向原厂分支，如 anthropic / moonshotai）
  const candidates = collectCatalogCandidates(index.devAll, queries, opts);
  const labs = new Set();
  for (const c of candidates) {
    if (c.item.lab) labs.add(c.item.lab);
  }
  if (labs.size === 1) {
    const lab = [...labs][0];
    const makerBranch = index.devBranches.get(lab);
    if (makerBranch) {
      const hit = lookupBranchItems(makerBranch, queries, opts);
      if (hit.kind === 'hit') return { entry: hit.item.entry, rate: hit.rate, via: 'canonical-maker' };
      if (hit.kind === 'ambiguous') return null;
    }
  } else if (labs.size > 1) {
    const org = orgOf(rawForm);
    const hint = (org && labs.has(org))
      ? org
      : familyVendorsOf(rawForm).find((v) => labs.has(v));
    if (!hint) return null;
    const makerBranch = index.devBranches.get(hint);
    if (makerBranch) {
      const hit = lookupBranchItems(makerBranch, queries, opts);
      if (hit.kind === 'hit') return { entry: hit.item.entry, rate: hit.rate, via: 'canonical-maker' };
    }
    return null;
  } else {
    // 7. 家族前缀映射原厂分支（gpt- / claude- / gemini- / deepseek- / qwen / kimi- / glm- 等）
    for (const vendor of familyVendorsOf(rawForm)) {
      const vendorBranch = index.devBranches.get(vendor);
      if (!vendorBranch) continue;
      const hit = lookupBranchItems(vendorBranch, queries, opts);
      if (hit.kind === 'hit') return { entry: hit.item.entry, rate: hit.rate, via: 'family' };
      if (hit.kind === 'ambiguous') return null;
    }
  }

  // 8. 全目录一致候选兜底（多承运方价格完全一致时采纳，歧义时返回 null）
  if (candidates.length > 0) {
    const first = candidates[0];
    if (candidates.every((c) => sameRateValues(c.rate, first.rate))) {
      return { entry: first.item.entry, rate: first.rate, via: 'index' };
    }
  }
  return null;
}

/**
 * 在指定价目列表中按「权威源优先 -> models.dev 8 级回退」查找单价与来源明细
 */
export function lookupRateDetailInList(modelRaw, rates, opts = {}) {
  if (typeof modelRaw !== 'string' || !modelRaw.trim()) return null;
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const list = Array.isArray(rates) ? rates : runtimePricingRates;
  const index = getRateIndex(list);
  if (!index) return null;
  const auth = lookupAuthoritativeInIndex(modelRaw, index, safeOpts);
  if (auth) return auth;
  return lookupModelsDevInIndex(modelRaw, index, safeOpts);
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

  // 仅对无斜杠与外部前缀的裸 Google 短别名归并至权威目录 ID（绝不误伤 openrouter/gemini-carbon 等外部网关）
  if (!text.includes('/') && !text.includes('.') && AUTHORITATIVE_MODEL_ALIASES[text]) {
    text = AUTHORITATIVE_MODEL_ALIASES[text];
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
 * 校验模型 ID 是否属于天工有效目录（含动态缓存目录）且思考强度合法
 */
export function isValidCatalogModelId(raw, opts) {
  const { baseId, effort } = splitModelId(raw);
  if (!baseId || !effort) return false;
  const entry = findEffectiveCatalogEntry(baseId, opts);
  if (!entry || !Array.isArray(entry.efforts)) return false;
  return entry.efforts.includes(effort);
}

/**
 * 判定模型 ID 是否属于 Orchestrator 编排器系列（不可作为子代理固定接管模型）
 */
export function isOrchestratorModelId(raw) {
  const { baseId } = splitModelId(raw);
  if (!baseId) return false;
  return baseId.includes('orchestrator');
}

/**
 * 校验子代理固定目标模型是否合法（必须为目录内非 3P、非 Orchestrator 的具名模型+合法思考强度）
 */
export function isValidSubagentTargetModel(raw, opts) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  const normalized = normalizeModelId(raw);
  if (!normalized || isThirdPartyModel(normalized) || isOrchestratorModelId(normalized)) {
    return false;
  }
  return isValidCatalogModelId(normalized, opts);
}

/**
 * 将配置中的 canonical 模型 ID 格式化为 Antigravity invoke_subagent.Model 严格枚举串
 * 优先使用动态缓存中的实时宿主显示名（如 "Gemini Helium (High)"），无缓存时回退内置映射
 */
export function formatHostSubagentModelArg(raw, opts = {}) {
  const { baseId, effort } = splitModelId(raw);
  if (!baseId) return String(raw || '').trim();
  const cache = readModelCatalogCache(opts);
  const cachedEntry = Array.isArray(cache?.models)
    ? cache.models.find((m) => m && m.id === baseId && typeof m.label === 'string' && m.label.trim())
    : null;
  const fallbackEntry = findEffectiveCatalogEntry(baseId, opts);
  const baseLabel = (cachedEntry?.label?.trim()) || HOST_SUBAGENT_LABELS[baseId] || fallbackEntry?.label || baseId;
  const hasTrailingEffortLabel = /\(\s*(?:low|medium|high|xhigh|extra[- ]?high|min(?:imal)?|max)\s*\)\s*$/i.test(baseLabel);
  if (!effort || isOrchestratorModelId(baseId) || hasTrailingEffortLabel) {
    return baseLabel;
  }
  const effortName = effort === 'xhigh'
    ? 'XHigh'
    : `${effort[0].toUpperCase()}${effort.slice(1)}`;
  return `${baseLabel} (${effortName})`;
}

/**
 * 组合基础模型 ID 与思考强度；若强度对该模型非法则自动回落至合法强度（优先 high）
 */
export function composeModelId(baseId, effort, opts) {
  const entry = findEffectiveCatalogEntry(baseId, opts);
  if (!entry || !Array.isArray(entry.efforts) || entry.efforts.length === 0) return '';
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
 * 解析模型详细定价信息（区分官方/动态/models.dev/家族兜底与未知模型，不再静默将未知模型伪装为已知）
 */
export function resolveModelPricingInfo(raw, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const {
    rates = null,
    date = '',
    pricingMode = 'promo',
    provider = ''
  } = safeOpts;

  const { baseId } = splitModelId(raw);
  if (!baseId) {
    return { pricing: null, known: false, source: 'unknown', isFallback: true };
  }

  const list = Array.isArray(rates) ? rates : runtimePricingRates;
  const index = getRateIndex(list);

  // 1. 权威动态价目表（Google AI Studio 官方 / Vertex Partner / 本地非 models.dev 覆盖项）
  if (index) {
    const authMatch = lookupAuthoritativeInIndex(raw, index, { pricingMode, date, provider });
    if (authMatch) {
      return {
        pricing: { ...authMatch.rate },
        known: true,
        source: authMatch.entry?.source || 'dynamic',
        isFallback: false
      };
    }
  }

  // 2. 内置官方目录 / 历史兼容目录 / Partner 合作目录（仅限定无外部供应商或 Google 域）
  const bareBaseId = bareModelOf(baseId);
  const org = orgOf(baseId);
  const isGoogleOrg = isGoogleScopedOrg(org);
  const isGoogleProvider = isGoogleScopedProvider(provider);
  if (isGoogleProvider && (CATALOG_BY_ID.has(baseId) || (isGoogleOrg && bareBaseId !== baseId && CATALOG_BY_ID.has(bareBaseId)))) {
    const entry = CATALOG_BY_ID.get(baseId) || CATALOG_BY_ID.get(bareBaseId);
    return {
      pricing: { ...entry.pricing },
      known: true,
      source: 'catalog',
      isFallback: false
    };
  }
  if (isGoogleProvider && (LEGACY_PRICING.has(baseId) || (isGoogleOrg && bareBaseId !== baseId && LEGACY_PRICING.has(bareBaseId)))) {
    const rate = LEGACY_PRICING.get(baseId) || LEGACY_PRICING.get(bareBaseId);
    return {
      pricing: { ...rate },
      known: true,
      source: 'legacy',
      isFallback: false
    };
  }
  const isPartnerOrg = !org || org === 'anthropic' || org === 'claude' || org === 'google-vertex' || org === 'vertex';
  for (const [prefix, pricing] of PARTNER_PRICING.entries()) {
    if (
      baseId === prefix ||
      baseId.startsWith(`${prefix}-`) ||
      (isPartnerOrg && bareBaseId !== baseId && (bareBaseId === prefix || bareBaseId.startsWith(`${prefix}-`)))
    ) {
      return {
        pricing: { ...pricing },
        known: true,
        source: 'partner',
        isFallback: false
      };
    }
  }

  // 3. models.dev 通用定价目录（8 级回退匹配，作为第三源兜底）
  if (index) {
    const devMatch = lookupModelsDevInIndex(raw, index, { provider, pricingMode, date });
    if (devMatch) {
      return {
        pricing: { ...devMatch.rate },
        known: true,
        source: devMatch.entry?.source || MODELS_DEV_PRICING_SOURCE,
        isFallback: false
      };
    }
  }

  // 4. 已知 Gemini 家族关键词兜底（限定无外部 org/provider 或 Google 系，并排除 3P 前缀模型）
  const isNonGemini3P = isThirdPartyModel(baseId) || KNOWN_3P_PREFIX_RE.test(bareBaseId);
  if (isGoogleOrg && isGoogleProvider && !isNonGemini3P) {
    if (baseId.includes('neon')) {
      return { pricing: { ...CATALOG_BY_ID.get('gemini-4-neon').pricing }, known: true, source: 'gemini_family', isFallback: false };
    }
    if (baseId.includes('hydrogen')) {
      return { pricing: { ...CATALOG_BY_ID.get('gemini-4-hydrogen').pricing }, known: true, source: 'gemini_family', isFallback: false };
    }
    if (baseId.includes('helium')) {
      return { pricing: { ...CATALOG_BY_ID.get('gemini-helium').pricing }, known: true, source: 'gemini_family', isFallback: false };
    }
    if (baseId.includes('flash')) {
      return { pricing: { ...LEGACY_PRICING.get('gemini-3.8-flash') }, known: true, source: 'gemini_family', isFallback: false };
    }
    if (baseId.includes('carbon')) {
      return { pricing: { ...CATALOG_BY_ID.get('gemini-4-carbon').pricing }, known: true, source: 'gemini_family', isFallback: false };
    }
    if (baseId.includes('argon')) {
      return { pricing: { ...LEGACY_PRICING.get('gemini-4-argon') }, known: true, source: 'gemini_family', isFallback: false };
    }
  }

  // 5. 未知模型
  return {
    pricing: null,
    known: false,
    source: 'unknown',
    isFallback: true
  };
}

/**
 * 判定指定模型是否拥有已知正式定价（覆盖动态同步价目表、models.dev 与内置目录；未知新模型返回 false 以防误外推）
 */
export function hasKnownModelPricing(raw, opts = {}) {
  return resolveModelPricingInfo(raw, opts).known;
}

/**
 * 查找模型估算价格（美元 / 百万 token，优先使用已同步的官方价目表，未命中回落内置目录，兼容旧调用方回落 Neon）
 */
export function getModelPricing(raw, opts = {}) {
  const { baseId } = splitModelId(raw);
  if (!baseId) return null;
  const info = resolveModelPricingInfo(raw, opts);
  if (info.known && info.pricing) return info.pricing;
  return { input: 3.0, cache: 0.15, output: 15.0 };
}

/**
 * 估算单次冷启动未命中输入的美元费用（支持按 date 与 pricingMode 切换计划调价）
 */
export function estimateColdStartCostUsd(ctxTokens, modelRaw, opts = {}) {
  const tokens = Number(ctxTokens);
  if (!Number.isFinite(tokens) || tokens <= 0) {
    return { uncachedUsd: 0, cachedUsd: 0, extraWasteUsd: 0 };
  }
  const pricing = getModelPricing(modelRaw, opts) || { input: 3.0, cache: 0.15, output: 15.0 };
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
 * 按模型单价估算一次或累计调用的美元开销拆分（保留 6 位小数精度；strictUnpriced=true 时未知模型返回 unpriced: true 且费用为 0）
 */
export function estimateUsageCostUsd({
  inputTokens = 0,
  cacheReadTokens = 0,
  outputTokens = 0,
  model = '',
  rates = null,
  date = '',
  pricingMode = 'promo',
  provider = '',
  strictUnpriced = false
} = {}) {
  const safeInput = toSafeTokenCount(inputTokens);
  const safeCache = toSafeTokenCount(cacheReadTokens);
  const safeOutput = toSafeTokenCount(outputTokens);
  const info = strictUnpriced
    ? resolveModelPricingInfo(model, { rates, date, pricingMode, provider })
    : null;
  if (strictUnpriced && !info.known) {
    return { inputUsd: 0, cacheUsd: 0, outputUsd: 0, totalUsd: 0, unpriced: true };
  }
  if (!safeInput && !safeCache && !safeOutput) {
    return { inputUsd: 0, cacheUsd: 0, outputUsd: 0, totalUsd: 0 };
  }
  const pricing = (info && info.pricing) ||
    getModelPricing(model, { rates, date, pricingMode, provider }) ||
    { input: 3.0, cache: 0.15, output: 15.0 };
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
 * 识别放行目标模型是否属于合规轻量档位（Helium / Hydrogen / Flash），用于正反馈分流统计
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
  if (baseId === 'gemini-helium' || baseId.includes('helium')) return 'helium';
  if (baseId === 'gemini-4-hydrogen' || baseId.includes('hydrogen')) return 'hydrogen';
  if (baseId === 'gemini-3.8-flash' || baseId.includes('flash')) return 'flash';
  return null;
}

const LIGHTWEIGHT_BASELINE_PROFILES = Object.freeze({
  swarm_add: Object.freeze({ input: 40_000, cache: 200_000, output: 8_000 }),
  swarm_monitor: Object.freeze({ input: 15_000, cache: 80_000, output: 3_000 }),
  invoke_subagent: Object.freeze({ input: 25_000, cache: 100_000, output: 4_000 }),
  run_workflow: Object.freeze({ input: 20_000, cache: 80_000, output: 3_000 })
});

/**
 * 基于 MODEL_CATALOG 单价估算单次（或批量）轻量角色分流相对 Gemini 4 Neon 的保守节省额（美元）
 */
export function estimateLightweightRouteSavedUsd(
  family,
  { source = 'swarm_add', count = 1, isMonitor = false } = {}
) {
  const targetId = family === 'helium'
    ? 'gemini-helium'
    : (family === 'hydrogen'
      ? 'gemini-4-hydrogen'
      : (family === 'flash' ? 'gemini-3.8-flash' : ''));
  if (!targetId) return 0;

  const neonPricing = CATALOG_BY_ID.get('gemini-4-neon')?.pricing;
  const targetPricing = CATALOG_BY_ID.get(targetId)?.pricing || LEGACY_PRICING.get(targetId);
  if (!neonPricing || !targetPricing) return 0;

  const profileKey = source === 'invoke_subagent'
    ? 'invoke_subagent'
    : (source === 'run_workflow'
      ? 'run_workflow'
      : (isMonitor ? 'swarm_monitor' : 'swarm_add'));
  const profile = LIGHTWEIGHT_BASELINE_PROFILES[profileKey];
  const rawCount = (
    (typeof count !== 'number' && typeof count !== 'string') ||
    (typeof count === 'string' && count.trim() === '')
  ) ? NaN : Number(count);
  if (!Number.isFinite(rawCount) || Math.floor(rawCount) <= 0) return 0;
  const safeCount = Math.min(500, Math.floor(rawCount));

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
export function formatModelLabel(raw, opts) {
  const { baseId, effort } = splitModelId(raw);
  const entry = findEffectiveCatalogEntry(baseId, opts);
  if (!entry) return String(raw || '');
  const effortName = effort === 'xhigh'
    ? 'XHigh'
    : (effort ? effort[0].toUpperCase() + effort.slice(1) : '');
  return effortName ? `${entry.label} (${effortName})` : entry.label;
}
