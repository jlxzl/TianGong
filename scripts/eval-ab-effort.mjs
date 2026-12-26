/**
 * 天工（TianGong）离线 A/B 实证评测脚本（零第三方依赖）
 * - 复用 src/core/pricing-store.mjs 与 src/core/models.mjs 计算真实美元开销（区分非缓存输入、缓存命中、缓存写入、输出与思考 token）
 * - 可选复用 src/core/antigravity-db.mjs 按 conversationId 只读补齐缺失的 token/模型/时长/轮次统计（Fail-Open）
 * - 支持冻结条件 SHA-256 签名与跨组/组内漂移硬拦截（CONDITION_DRIFT）
 * - 支持显式剔除零读取跑飞、中断与缺字段无效样本（输出 excludedSamples 审计明细，绝不静默）
 * - 支持确定性固定种子（Mulberry32）配对/非配对 Bootstrap 95% 置信区间
 * - 双用法：既可作为 ESM 纯函数库被 import，也可作为 CLI 直接执行
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  getAntigravityRoot,
  isInheritedGeneration,
  isInheritedStepIndex,
  readConversationForkInfo,
  readConversationGenerations,
  readConversationSteps,
  withConversationReadOnlyDb
} from '../src/core/antigravity-db.mjs';
import { isSafeConversationId } from '../src/core/insights-contract.mjs';
import {
  estimateUsageCostUsd,
  normalizeModelId,
  resolveModelPricingInfo
} from '../src/core/models.mjs';
import { readPricingCache } from '../src/core/pricing-store.mjs';

export const DEFAULT_BOOTSTRAP_SEED = 42;
export const DEFAULT_BOOTSTRAP_ITERATIONS = 2000;
export const MIN_SAMPLES_PER_ARM = 2;

export const EXIT_CODES = Object.freeze({
  OK: 0,
  ERROR: 1,
  CONDITION_DRIFT: 2,
  INSUFFICIENT_SAMPLES: 3
});

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const INDEPENDENT_VAR_KEYS = new Set(['arm', 'variant']);
const MISSING_SENTINEL = '__TG_FIELD_MISSING__';

const ARM_A_ALIASES = new Set(['a', 'arm-a', 'arm_a', 'arma', 'control', 'baseline']);
const ARM_B_ALIASES = new Set(['b', 'arm-b', 'arm_b', 'armb', 'treatment', 'candidate', 'variant']);
const ABORTED_STATUS_SET = new Set(['aborted', 'cancelled', 'canceled']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function toFiniteNumber(value) {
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
  return Number.isFinite(n) ? n : null;
}

function toNonNegNumber(value) {
  const n = toFiniteNumber(value);
  return n !== null && n >= 0 ? n : null;
}

function roundTo(value, digits = 4) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * 递归规范化任意值为键有序、可稳定序列化的 JSON 兼容结构（防范循环引用与原型污染键）
 */
export function canonicalizeValue(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return String(value);

  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalizeValue(item, seen));
    }
    const out = {};
    const keys = Object.keys(value)
      .filter((k) => !UNSAFE_OBJECT_KEYS.has(k) && value[k] !== undefined)
      .sort();
    for (const key of keys) {
      out[key] = canonicalizeValue(value[key], seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function extractFrozenCondition(rawCondition) {
  if (!isPlainObject(rawCondition)) return {};
  const filtered = {};
  for (const key of Object.keys(rawCondition)) {
    if (UNSAFE_OBJECT_KEYS.has(key) || INDEPENDENT_VAR_KEYS.has(key)) continue;
    if (rawCondition[key] === undefined) continue;
    filtered[key] = rawCondition[key];
  }
  return canonicalizeValue(filtered);
}

/**
 * 计算实验冻结条件的确定性 SHA-256 签名（自动剥离自变量 arm/variant 并按字典序递归排序键）
 */
export function computeConditionSignature(condition) {
  const normalized = extractFrozenCondition(condition);
  const payload = JSON.stringify(normalized);
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

/**
 * 创建 Mulberry32 确定性固定种子伪随机数生成器（返回 [0, 1) 浮点序列）
 */
export function createSeededRng(seed = DEFAULT_BOOTSTRAP_SEED) {
  const numericSeed = toFiniteNumber(seed);
  let state = ((numericSeed === null ? DEFAULT_BOOTSTRAP_SEED : Math.trunc(numericSeed)) >>> 0);
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function deriveMetricSeed(baseSeed, label) {
  const base = toFiniteNumber(baseSeed);
  const seedInt = base === null ? DEFAULT_BOOTSTRAP_SEED : Math.trunc(base);
  const digest = createHash('sha256').update(`${seedInt}:${String(label || '')}`, 'utf8').digest();
  return digest.readUInt32LE(0);
}

function computeMean(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function quantileSorted(sorted, q) {
  if (!sorted || typeof sorted.length !== 'number' || sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0];
  const pos = Math.max(0, Math.min(1, q)) * (sorted.length - 1);
  const lowIdx = Math.floor(pos);
  const highIdx = Math.ceil(pos);
  if (lowIdx === highIdx) return sorted[lowIdx];
  const frac = pos - lowIdx;
  return sorted[lowIdx] + (sorted[highIdx] - sorted[lowIdx]) * frac;
}

function computeMedian(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return quantileSorted(sorted, 0.5);
}

/**
 * 确定性 Bootstrap 95% 置信区间（支持 paired 与 unpaired；任一组有效样本 < 2 时 Fail-Open）
 */
export function bootstrapConfidenceInterval(
  valuesA,
  valuesB,
  {
    paired = false,
    seed = DEFAULT_BOOTSTRAP_SEED,
    iterations = DEFAULT_BOOTSTRAP_ITERATIONS,
    decimals = 4
  } = {}
) {
  const safeSeed = toFiniteNumber(seed) === null ? DEFAULT_BOOTSTRAP_SEED : Math.trunc(Number(seed));
  const rawIter = toFiniteNumber(iterations);
  const safeIter = rawIter === null
    ? DEFAULT_BOOTSTRAP_ITERATIONS
    : Math.max(1, Math.min(100_000, Math.trunc(rawIter)));

  const cleanA = Array.isArray(valuesA) ? valuesA.filter((v) => typeof v === 'number' && Number.isFinite(v)) : [];
  const cleanB = Array.isArray(valuesB) ? valuesB.filter((v) => typeof v === 'number' && Number.isFinite(v)) : [];
  const usePaired = Boolean(paired);

  if (cleanA.length < MIN_SAMPLES_PER_ARM || cleanB.length < MIN_SAMPLES_PER_ARM) {
    return {
      mode: usePaired ? 'paired' : 'unpaired',
      seed: safeSeed,
      iterations: safeIter,
      nA: cleanA.length,
      nB: cleanB.length,
      nPairs: usePaired ? Math.min(cleanA.length, cleanB.length) : 0,
      meanA: roundTo(computeMean(cleanA), decimals),
      meanB: roundTo(computeMean(cleanB), decimals),
      medianA: roundTo(computeMedian(cleanA), decimals),
      medianB: roundTo(computeMedian(cleanB), decimals),
      delta: null,
      medianDelta: null,
      relDeltaPct: null,
      ci95: null,
      significant: false,
      direction: 'inconclusive',
      insufficient: true,
      reason: 'INSUFFICIENT_SAMPLES'
    };
  }

  if (usePaired && cleanA.length !== cleanB.length) {
    return {
      mode: 'paired',
      seed: safeSeed,
      iterations: safeIter,
      nA: cleanA.length,
      nB: cleanB.length,
      nPairs: 0,
      meanA: roundTo(computeMean(cleanA), decimals),
      meanB: roundTo(computeMean(cleanB), decimals),
      medianA: roundTo(computeMedian(cleanA), decimals),
      medianB: roundTo(computeMedian(cleanB), decimals),
      delta: null,
      medianDelta: null,
      relDeltaPct: null,
      ci95: null,
      significant: false,
      direction: 'inconclusive',
      insufficient: true,
      reason: 'PAIR_LENGTH_MISMATCH'
    };
  }

  const rng = createSeededRng(safeSeed);
  const meanA = computeMean(cleanA);
  const meanB = computeMean(cleanB);
  const medianA = computeMedian(cleanA);
  const medianB = computeMedian(cleanB);
  const delta = meanB - meanA;
  const relDeltaPct = Math.abs(meanA) > 1e-12 ? roundTo(((meanB - meanA) / meanA) * 100, 2) : null;

  const bootDiffs = new Float64Array(safeIter);
  let medianDelta = null;

  if (usePaired) {
    const n = cleanA.length;
    const diffs = new Float64Array(n);
    const diffArr = new Array(n);
    for (let i = 0; i < n; i += 1) {
      const d = cleanB[i] - cleanA[i];
      diffs[i] = d;
      diffArr[i] = d;
    }
    medianDelta = computeMedian(diffArr);
    for (let iter = 0; iter < safeIter; iter += 1) {
      let sum = 0;
      for (let i = 0; i < n; i += 1) {
        sum += diffs[Math.floor(rng() * n)];
      }
      bootDiffs[iter] = sum / n;
    }
  } else {
    const nA = cleanA.length;
    const nB = cleanB.length;
    medianDelta = medianB - medianA;
    for (let iter = 0; iter < safeIter; iter += 1) {
      let sumA = 0;
      for (let i = 0; i < nA; i += 1) {
        sumA += cleanA[Math.floor(rng() * nA)];
      }
      let sumB = 0;
      for (let i = 0; i < nB; i += 1) {
        sumB += cleanB[Math.floor(rng() * nB)];
      }
      bootDiffs[iter] = (sumB / nB) - (sumA / nA);
    }
  }

  bootDiffs.sort();
  const rawLow = quantileSorted(bootDiffs, 0.025);
  const rawHigh = quantileSorted(bootDiffs, 0.975);
  const low = roundTo(rawLow, decimals);
  const high = roundTo(rawHigh, decimals);
  const significant = rawLow > 0 || rawHigh < 0;
  const direction = rawLow > 0 ? 'increase' : (rawHigh < 0 ? 'decrease' : 'inconclusive');

  return {
    mode: usePaired ? 'paired' : 'unpaired',
    seed: safeSeed,
    iterations: safeIter,
    nA: cleanA.length,
    nB: cleanB.length,
    nPairs: usePaired ? cleanA.length : 0,
    meanA: roundTo(meanA, decimals),
    meanB: roundTo(meanB, decimals),
    medianA: roundTo(medianA, decimals),
    medianB: roundTo(medianB, decimals),
    delta: roundTo(delta, decimals),
    medianDelta: roundTo(medianDelta, decimals),
    relDeltaPct,
    ci95: { low, high },
    significant,
    direction,
    insufficient: false
  };
}

/**
 * 加载定价表（复用 src/core/pricing-store.mjs 本地缓存与内置快照；不修改 models.mjs 全局运行态）
 */
export function loadPricingRates({ dataDir, rates = null } = {}) {
  if (Array.isArray(rates) && rates.length > 0) {
    return {
      rates,
      source: 'override',
      status: 'override',
      checkedAt: ''
    };
  }
  const cache = readPricingCache({ dataDir });
  return {
    rates: cache.rates,
    source: cache.source,
    status: cache.status,
    checkedAt: cache.checkedAt
  };
}

function normalizeArm(rawArm) {
  if (rawArm === null || rawArm === undefined) return '';
  const text = String(rawArm).trim();
  if (!text) return '';
  const lower = text.toLowerCase();
  if (ARM_A_ALIASES.has(lower)) return 'A';
  if (ARM_B_ALIASES.has(lower)) return 'B';
  return text.toUpperCase();
}

function extractRawTokens(sample) {
  const tokenObj = isPlainObject(sample?.tokens) ? sample.tokens : null;
  const hasAny = Boolean(
    tokenObj ||
    sample?.uncachedInputTokens !== undefined ||
    sample?.inputTokens !== undefined ||
    sample?.cacheReadTokens !== undefined ||
    sample?.cachedInputTokens !== undefined ||
    sample?.cacheWriteTokens !== undefined ||
    sample?.outputTokens !== undefined ||
    sample?.thinkingTokens !== undefined
  );
  if (!hasAny) {
    return { present: false, invalid: false, tokens: null };
  }

  const pickRaw = (...candidates) => {
    for (const c of candidates) {
      if (c !== undefined && c !== null) return c;
    }
    return 0;
  };

  const rawInput = pickRaw(sample?.uncachedInputTokens, tokenObj?.uncachedInput, tokenObj?.input, sample?.inputTokens);
  const rawCacheRead = pickRaw(sample?.cacheReadTokens, sample?.cachedInputTokens, tokenObj?.cacheRead, tokenObj?.cachedInput);
  const rawCacheWrite = pickRaw(sample?.cacheWriteTokens, tokenObj?.cacheWrite, tokenObj?.cacheCreation);
  const rawOutput = pickRaw(sample?.outputTokens, tokenObj?.output);
  const rawThinking = pickRaw(sample?.thinkingTokens, tokenObj?.thinking);

  const uncachedInputTokens = toNonNegNumber(rawInput);
  const cacheReadTokens = toNonNegNumber(rawCacheRead);
  const cacheWriteTokens = toNonNegNumber(rawCacheWrite);
  const outputTokens = toNonNegNumber(rawOutput);
  const thinkingTokens = toNonNegNumber(rawThinking);

  if (
    uncachedInputTokens === null ||
    cacheReadTokens === null ||
    cacheWriteTokens === null ||
    outputTokens === null ||
    thinkingTokens === null
  ) {
    return { present: true, invalid: true, tokens: null };
  }

  const thinkingSeparate = tokenObj?.outputIncludesThinking === false || sample?.outputIncludesThinking === false;
  // 天工会话库默认 outputTokens 已包含 thinkingTokens；仅当 outputTokens 为 0 或显式声明分离时计入 thinkingTokens
  const billedOutputTokens = thinkingSeparate
    ? outputTokens + thinkingTokens
    : (outputTokens > 0 ? outputTokens : thinkingTokens);
  const totalTokens = uncachedInputTokens + cacheReadTokens + cacheWriteTokens + billedOutputTokens;

  return {
    present: true,
    invalid: false,
    tokens: {
      uncachedInputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      thinkingTokens,
      billedOutputTokens,
      totalTokens
    }
  };
}

/**
 * 复用 src/core/models.mjs 与 pricing-store.mjs 计算单条样本真实美元成本
 * - 缓存写入（cacheWriteTokens）当前在天工费率模型（{ input, cache, output }）中按模型 input 单价计费并单独拆出 cacheWriteUsd
 */
export function calculateSampleCost(
  sample,
  {
    rates = null,
    dataDir,
    date = '',
    pricingMode = 'promo',
    provider = '',
    strictUnpriced = true
  } = {}
) {
  const effectiveRates = Array.isArray(rates) ? rates : loadPricingRates({ dataDir }).rates;
  const pricingOpts = {
    rates: effectiveRates,
    date: date || sample?.date || '',
    pricingMode,
    provider: provider || sample?.provider || '',
    strictUnpriced
  };

  // 若会话库补齐了多模型逐轮生成明细，按每轮真实模型与日期累计成本
  if (Array.isArray(sample?._generationUsages) && sample._generationUsages.length > 0) {
    let inputUsd = 0;
    let cacheReadUsd = 0;
    let cacheWriteUsd = 0;
    let outputUsd = 0;
    let anyUnpriced = false;
    const sources = new Set();

    for (const gen of sample._generationUsages) {
      const genModel = gen.model || sample?.model || '';
      const genDate = date || gen.date || sample?.date || '';
      const genInfo = resolveModelPricingInfo(genModel, {
        rates: effectiveRates,
        date: genDate,
        pricingMode,
        provider: pricingOpts.provider
      });
      sources.add(genInfo.source);
      const genOut = gen.outputTokens > 0 ? gen.outputTokens : gen.thinkingTokens;
      const genCost = estimateUsageCostUsd({
        inputTokens: gen.inputTokens,
        cacheReadTokens: gen.cacheReadTokens,
        outputTokens: genOut,
        model: genModel,
        rates: effectiveRates,
        date: genDate,
        pricingMode,
        provider: pricingOpts.provider,
        strictUnpriced
      });
      if (genCost.unpriced) {
        anyUnpriced = true;
        continue;
      }
      inputUsd += genCost.inputUsd;
      cacheReadUsd += genCost.cacheUsd;
      outputUsd += genCost.outputUsd;
    }

    if (anyUnpriced && strictUnpriced) {
      return {
        costUsd: null,
        unpriced: true,
        pricingSource: [...sources].join(',') || 'unknown',
        breakdown: { inputUsd: 0, cacheReadUsd: 0, cacheWriteUsd: 0, outputUsd: 0 }
      };
    }

    const total = inputUsd + cacheReadUsd + cacheWriteUsd + outputUsd;
    return {
      costUsd: roundTo(total, 6),
      unpriced: anyUnpriced,
      pricingSource: [...sources].join(',') || 'unknown',
      breakdown: {
        inputUsd: roundTo(inputUsd, 6),
        cacheReadUsd: roundTo(cacheReadUsd, 6),
        cacheWriteUsd: roundTo(cacheWriteUsd, 6),
        outputUsd: roundTo(outputUsd, 6)
      }
    };
  }

  const extracted = sample?.normalizedTokens
    ? { present: true, invalid: false, tokens: sample.normalizedTokens }
    : extractRawTokens(sample);
  if (!extracted.present || extracted.invalid || !extracted.tokens) {
    return {
      costUsd: null,
      unpriced: false,
      pricingSource: 'missing',
      breakdown: { inputUsd: 0, cacheReadUsd: 0, cacheWriteUsd: 0, outputUsd: 0 }
    };
  }

  const t = extracted.tokens;
  const modelName = typeof sample?.model === 'string' && sample.model.trim()
    ? sample.model.trim()
    : (typeof sample?.condition?.model === 'string' ? sample.condition.model.trim() : '');
  const pricingInfo = resolveModelPricingInfo(modelName, {
    rates: effectiveRates,
    date: pricingOpts.date,
    pricingMode,
    provider: pricingOpts.provider
  });

  const combinedCost = estimateUsageCostUsd({
    inputTokens: t.uncachedInputTokens + t.cacheWriteTokens,
    cacheReadTokens: t.cacheReadTokens,
    outputTokens: t.billedOutputTokens,
    model: modelName,
    ...pricingOpts
  });

  if (combinedCost.unpriced) {
    return {
      costUsd: null,
      unpriced: true,
      pricingSource: pricingInfo.source || 'unknown',
      breakdown: { inputUsd: 0, cacheReadUsd: 0, cacheWriteUsd: 0, outputUsd: 0 }
    };
  }

  let inputUsd = combinedCost.inputUsd;
  let cacheWriteUsd = 0;
  if (t.cacheWriteTokens > 0) {
    const writeOnly = estimateUsageCostUsd({
      inputTokens: t.cacheWriteTokens,
      cacheReadTokens: 0,
      outputTokens: 0,
      model: modelName,
      ...pricingOpts
    });
    const uncachedOnly = estimateUsageCostUsd({
      inputTokens: t.uncachedInputTokens,
      cacheReadTokens: 0,
      outputTokens: 0,
      model: modelName,
      ...pricingOpts
    });
    inputUsd = uncachedOnly.inputUsd;
    cacheWriteUsd = writeOnly.inputUsd;
  }

  return {
    costUsd: combinedCost.totalUsd,
    unpriced: false,
    pricingSource: pricingInfo.source,
    breakdown: {
      inputUsd: roundTo(inputUsd, 6),
      cacheReadUsd: roundTo(combinedCost.cacheUsd, 6),
      cacheWriteUsd: roundTo(cacheWriteUsd, 6),
      outputUsd: roundTo(combinedCost.outputUsd, 6)
    }
  };
}

function readFromConversationDbHandle(db, conversationId) {
  if (!db) return null;
  const forkInfo = readConversationForkInfo(conversationId, { db });
  const gens = readConversationGenerations(conversationId, { db });
  const steps = readConversationSteps(conversationId, { db, minimal: true });

  const stepTsMap = new Map();
  let minStartMs = null;
  let maxEndMs = null;
  for (const step of steps) {
    if (forkInfo.isForked && isInheritedStepIndex(step.idx, forkInfo)) continue;
    if (step.timestampMs) stepTsMap.set(step.idx, step.timestampMs);
    const s = step.timings?.startMs ?? step.timestampMs;
    const e = step.timings?.endMs ?? step.timestampMs;
    if (typeof s === 'number' && Number.isFinite(s) && (minStartMs === null || s < minStartMs)) minStartMs = s;
    if (typeof e === 'number' && Number.isFinite(e) && (maxEndMs === null || e > maxEndMs)) maxEndMs = e;
  }

  const activeGens = [];
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let lastModel = '';
  let streamDurationMs = 0;

  for (const gen of gens) {
    let rowTs = 0;
    if (Array.isArray(gen.stepIndices) && gen.stepIndices.length > 0) {
      const lastStepIdx = Math.max(...gen.stepIndices);
      rowTs = stepTsMap.get(lastStepIdx) || 0;
    }
    if (forkInfo.isForked && isInheritedGeneration(gen, forkInfo, { rowTs })) continue;

    inputTokens += Math.max(0, Number(gen.inputTokens) || 0);
    cacheReadTokens += Math.max(0, Number(gen.cacheReadTokens) || 0);
    outputTokens += Math.max(0, Number(gen.outputTokens) || 0);
    thinkingTokens += Math.max(0, Number(gen.thinkingTokens) || 0);
    const model = gen.normalizedModel || normalizeModelId(gen.modelName) || gen.modelName || '';
    if (model) lastModel = model;
    streamDurationMs += Math.max(0, Number(gen.ttftMs) || 0) + Math.max(0, Number(gen.streamingMs) || 0);

    const dateKey = rowTs > 0 ? new Date(rowTs).toISOString().slice(0, 10) : '';
    activeGens.push({
      model: gen.modelName || model,
      date: dateKey,
      inputTokens: Math.max(0, Number(gen.inputTokens) || 0),
      cacheReadTokens: Math.max(0, Number(gen.cacheReadTokens) || 0),
      outputTokens: Math.max(0, Number(gen.outputTokens) || 0),
      thinkingTokens: Math.max(0, Number(gen.thinkingTokens) || 0)
    });
  }

  if (activeGens.length === 0) return null;

  const spanDurationMs = (minStartMs !== null && maxEndMs !== null && maxEndMs >= minStartMs)
    ? Math.round(maxEndMs - minStartMs)
    : null;
  const durationMs = spanDurationMs !== null ? spanDurationMs : (streamDurationMs > 0 ? Math.round(streamDurationMs) : null);

  return {
    model: lastModel,
    tokens: {
      input: inputTokens,
      cachedInput: cacheReadTokens,
      output: outputTokens,
      thinking: thinkingTokens
    },
    turns: activeGens.length,
    durationMs,
    _generationUsages: activeGens
  };
}

/**
 * 按 conversationId 只读补齐样本缺失的 token/模型/轮次/时长统计（全链路 Fail-Open，绝不写入数据库）
 */
export function enrichSampleFromConversationDb(sample, { dbPath = '', appDataDir = '' } = {}) {
  const warnings = [];
  if (!isPlainObject(sample)) {
    return { sample, enriched: false, warnings };
  }
  const convId = typeof sample.conversationId === 'string' ? sample.conversationId.trim() : '';
  if (!convId) {
    return { sample, enriched: false, warnings };
  }

  const rawTokens = extractRawTokens(sample);
  const hasModel = typeof sample.model === 'string' && sample.model.trim().length > 0;
  const hasDuration = toNonNegNumber(sample.durationMs) !== null;
  const hasTurns = toNonNegNumber(sample.turns) !== null;
  if (rawTokens.present && !rawTokens.invalid && hasModel && hasDuration && hasTurns) {
    return { sample, enriched: false, warnings };
  }

  if (!isSafeConversationId(convId)) {
    warnings.push(`样本 ${sample.id || '(unnamed)'} 的 conversationId 非法，已跳过会话库补齐`);
    return { sample, enriched: false, warnings };
  }

  let dbData = null;
  try {
    if (dbPath && existsSync(dbPath)) {
      const st = statSync(dbPath);
      if (st.isDirectory()) {
        dbData = withConversationReadOnlyDb(convId, dbPath, (db) => readFromConversationDbHandle(db, convId));
      } else {
        let ownedDb = null;
        try {
          ownedDb = new DatabaseSync(dbPath, { readOnly: true });
          ownedDb.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=500;');
          dbData = readFromConversationDbHandle(ownedDb, convId);
        } finally {
          try { ownedDb?.close(); } catch { /* noop */ }
        }
      }
    } else if (dbPath && !existsSync(dbPath)) {
      warnings.push(`指定的会话库路径不存在（${dbPath}），样本 ${sample.id || convId} 保留原字段`);
      return { sample, enriched: false, warnings };
    } else {
      const resolvedRoot = getAntigravityRoot(appDataDir || undefined);
      const targetFile = join(resolvedRoot, 'conversations', `${convId}.db`);
      if (!existsSync(targetFile)) {
        warnings.push(`未找到会话库 ${convId}.db，样本 ${sample.id || convId} 保留原字段`);
        return { sample, enriched: false, warnings };
      }
      dbData = withConversationReadOnlyDb(convId, resolvedRoot, (db) => readFromConversationDbHandle(db, convId));
    }
  } catch (err) {
    warnings.push(`只读读取会话 ${convId} 失败（${err?.message || 'unknown_error'}），保留原字段`);
    return { sample, enriched: false, warnings };
  }

  if (!dbData) {
    warnings.push(`会话 ${convId} 未读取到有效生成记录，样本 ${sample.id || convId} 保留原字段`);
    return { sample, enriched: false, warnings };
  }

  const merged = { ...sample };
  if (!rawTokens.present) {
    merged.tokens = dbData.tokens;
    if (!hasModel && dbData._generationUsages.length > 0) {
      merged._generationUsages = dbData._generationUsages;
    }
  }
  if (!hasModel && dbData.model) {
    merged.model = dbData.model;
  }
  if (!hasDuration && dbData.durationMs !== null) {
    merged.durationMs = dbData.durationMs;
  }
  if (!hasTurns && dbData.turns !== null) {
    merged.turns = dbData.turns;
  }
  return { sample: merged, enriched: true, warnings };
}

/**
 * 过滤零读取跑飞、中断与缺关键指标样本，绝不静默丢弃（返回显式 excludedSamples 审计清单）
 */
export function filterEvaluationSamples(samples) {
  const validSamples = [];
  const excludedSamples = [];
  const byReason = {};

  const exclude = (raw, index, reason, detail) => {
    const id = isPlainObject(raw) && raw.id !== undefined ? String(raw.id) : `sample-${index + 1}`;
    const taskId = isPlainObject(raw) && raw.taskId !== undefined && raw.taskId !== null ? String(raw.taskId) : null;
    const arm = isPlainObject(raw) ? (normalizeArm(raw.arm) || null) : null;
    excludedSamples.push({ id, taskId, arm, reason, detail });
    byReason[reason] = (byReason[reason] || 0) + 1;
  };

  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i];
    if (!isPlainObject(s)) {
      exclude(s, i, 'malformed_sample', '样本不是有效对象');
      continue;
    }

    const statusLower = typeof s.status === 'string' ? s.status.trim().toLowerCase() : '';
    if (s.aborted === true || ABORTED_STATUS_SET.has(statusLower)) {
      exclude(s, i, 'aborted', s.aborted === true ? 'aborted=true' : `status=${statusLower}`);
      continue;
    }

    const tokenRes = extractRawTokens(s);
    if (!tokenRes.present) {
      exclude(s, i, 'missing_metrics', '缺少 token 指标');
      continue;
    }
    if (tokenRes.invalid) {
      exclude(s, i, 'invalid_metrics', 'token 指标含负数或非有限数值');
      continue;
    }
    if (tokenRes.tokens.totalTokens === 0 && s.allowZeroTokens !== true) {
      exclude(s, i, 'missing_metrics', '总 token 数为 0');
      continue;
    }

    if (s.exemptZeroRead !== true) {
      const readCount = s.readCount === undefined || s.readCount === null ? null : toFiniteNumber(s.readCount);
      const toolCalls = s.toolCalls === undefined || s.toolCalls === null ? null : toFiniteNumber(s.toolCalls);
      if (readCount !== null && readCount === 0) {
        exclude(s, i, 'zero_read_runaway', 'readCount === 0（零读取跑飞样本）');
        continue;
      }
      if (toolCalls !== null && toolCalls === 0 && tokenRes.tokens.billedOutputTokens > 0) {
        exclude(s, i, 'zero_read_runaway', 'toolCalls === 0 && outputTokens > 0（无工具盲写跑飞样本）');
        continue;
      }
    }

    validSamples.push({
      ...s,
      id: s.id !== undefined ? String(s.id) : `sample-${i + 1}`,
      taskId: s.taskId !== undefined && s.taskId !== null && String(s.taskId).trim() !== '' ? String(s.taskId).trim() : null,
      arm: normalizeArm(s.arm),
      normalizedTokens: tokenRes.tokens
    });
  }

  return {
    validSamples,
    excludedSamples,
    excludedSummary: {
      total: excludedSamples.length,
      byReason
    }
  };
}

/**
 * 校验跨组与组内冻结条件签名一致性并定位具体漂移字段
 */
export function checkConditionDrift(samples) {
  const list = Array.isArray(samples) ? samples.filter(isPlainObject) : [];
  if (list.length === 0) {
    return {
      conditionDrift: false,
      conditionMissing: false,
      conditionSignature: null,
      uniqueSignatures: [],
      driftFields: [],
      fieldDiffs: {},
      armASignatures: [],
      armBSignatures: []
    };
  }

  const normalizedConditions = list.map((s) => extractFrozenCondition(s.condition));
  const signatures = normalizedConditions.map((c) => computeConditionSignature(c));
  const uniqueSet = new Set(signatures);
  const armASet = new Set();
  const armBSet = new Set();

  for (let i = 0; i < list.length; i += 1) {
    const arm = normalizeArm(list[i].arm);
    if (arm === 'A') armASet.add(signatures[i]);
    if (arm === 'B') armBSet.add(signatures[i]);
  }

  const uniqueSignatures = [...uniqueSet];
  const conditionDrift = uniqueSignatures.length > 1;
  const conditionMissing = uniqueSignatures.length === 1 && Object.keys(normalizedConditions[0]).length === 0;

  const driftFields = [];
  const fieldDiffs = {};

  if (conditionDrift) {
    const allKeys = new Set();
    for (const c of normalizedConditions) {
      for (const k of Object.keys(c)) allKeys.add(k);
    }
    for (const key of [...allKeys].sort()) {
      const valueMap = new Map();
      for (const c of normalizedConditions) {
        const hasKey = Object.prototype.hasOwnProperty.call(c, key);
        const serialized = hasKey ? JSON.stringify(c[key]) : MISSING_SENTINEL;
        if (!valueMap.has(serialized)) {
          valueMap.set(serialized, hasKey ? c[key] : '(missing)');
        }
      }
      if (valueMap.size > 1) {
        driftFields.push(key);
        fieldDiffs[key] = [...valueMap.values()].slice(0, 5);
      }
    }
  }

  return {
    conditionDrift,
    conditionMissing,
    conditionSignature: uniqueSignatures.length === 1 ? uniqueSignatures[0] : null,
    uniqueSignatures,
    driftFields,
    fieldDiffs,
    armASignatures: [...armASet],
    armBSignatures: [...armBSet]
  };
}

function mergeConditions(baseCondition, sampleCondition) {
  if (!isPlainObject(baseCondition) && !isPlainObject(sampleCondition)) return undefined;
  return {
    ...(isPlainObject(baseCondition) ? baseCondition : {}),
    ...(isPlainObject(sampleCondition) ? sampleCondition : {})
  };
}

function parseJsonOrJsonlText(rawText, ext, filePath) {
  const clean = String(rawText || '').replace(/^\uFEFF/, '');
  const isJsonl = ext === '.jsonl' || ext === '.ndjson';
  if (isJsonl) {
    const items = [];
    const lines = clean.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      try {
        items.push(JSON.parse(trimmed));
      } catch (err) {
        throw new Error(`解析 JSONL 失败（${filePath}:${i + 1}）：${err?.message || 'invalid_json'}`);
      }
    }
    return { format: 'jsonl', data: items };
  }
  try {
    return { format: 'json', data: JSON.parse(clean) };
  } catch (err) {
    throw new Error(`解析 JSON 失败（${filePath}）：${err?.message || 'invalid_json'}`);
  }
}

function tagArmSamples(list, forcedArm, baseCondition) {
  if (!Array.isArray(list)) return [];
  return list.map((item) => {
    if (!isPlainObject(item)) return item;
    const mergedCondition = mergeConditions(baseCondition, item.condition);
    const out = { ...item };
    if (forcedArm) out.arm = forcedArm;
    if (mergedCondition !== undefined) out.condition = mergedCondition;
    return out;
  });
}

/**
 * 从 JSON 或 JSONL 文件读取离线样本清单（支持数组、{ samples }、{ armA, armB } 与单臂文件）
 */
export function loadSamplesFromFile(filePath, { forcedArm = '' } = {}) {
  const absPath = resolve(filePath);
  const raw = readFileSync(absPath, 'utf8');
  const ext = extname(absPath).toLowerCase();
  const { format, data } = parseJsonOrJsonlText(raw, ext, absPath);

  if (Array.isArray(data)) {
    return {
      format,
      condition: undefined,
      samples: tagArmSamples(data, forcedArm, undefined)
    };
  }

  if (isPlainObject(data)) {
    const topCondition = isPlainObject(data.condition)
      ? data.condition
      : (isPlainObject(data.conditions) ? data.conditions : undefined);

    if (Array.isArray(data.samples)) {
      return {
        format,
        condition: topCondition,
        samples: tagArmSamples(data.samples, forcedArm, topCondition)
      };
    }

    const listA = Array.isArray(data.armA) ? data.armA : (Array.isArray(data.a) ? data.a : null);
    const listB = Array.isArray(data.armB) ? data.armB : (Array.isArray(data.b) ? data.b : null);
    if (listA && listB && !forcedArm) {
      return {
        format,
        condition: topCondition,
        samples: [
          ...tagArmSamples(listA, 'A', topCondition),
          ...tagArmSamples(listB, 'B', topCondition)
        ]
      };
    }
  }

  throw new Error(`不支持的样本清单结构（${absPath}）：需要数组、{ samples } 或 { armA, armB }`);
}

function normalizeInputPayload(input) {
  if (Array.isArray(input)) {
    return { samples: input.slice(), baseCondition: undefined };
  }
  if (!isPlainObject(input)) {
    throw new Error('输入必须为样本数组或包含 samples / armA+armB 的对象');
  }
  const baseCondition = isPlainObject(input.condition)
    ? input.condition
    : (isPlainObject(input.conditions) ? input.conditions : undefined);
  if (Array.isArray(input.armA) || Array.isArray(input.armB)) {
    return {
      baseCondition,
      samples: [
        ...tagArmSamples(input.armA || [], 'A', baseCondition),
        ...tagArmSamples(input.armB || [], 'B', baseCondition)
      ]
    };
  }
  if (Array.isArray(input.samples)) {
    return {
      baseCondition,
      samples: tagArmSamples(input.samples, '', baseCondition)
    };
  }
  throw new Error('输入对象缺少 samples 或 armA/armB 数组');
}

function detectPairing(armA, armB) {
  const mapA = new Map();
  const mapB = new Map();
  let dupOrMissing = false;

  for (const s of armA) {
    if (!s.taskId || mapA.has(s.taskId)) {
      dupOrMissing = true;
      break;
    }
    mapA.set(s.taskId, s);
  }
  if (!dupOrMissing) {
    for (const s of armB) {
      if (!s.taskId || mapB.has(s.taskId)) {
        dupOrMissing = true;
        break;
      }
      mapB.set(s.taskId, s);
    }
  }

  if (dupOrMissing || mapA.size !== mapB.size || mapA.size < MIN_SAMPLES_PER_ARM) {
    const partialOverlap = !dupOrMissing && [...mapA.keys()].some((id) => mapB.has(id));
    return {
      mode: 'unpaired',
      pairs: [],
      pairingNote: partialOverlap ? 'taskId 仅部分重叠，已回落独立双样本 Bootstrap' : ''
    };
  }

  const keys = [...mapA.keys()].sort();
  for (const k of keys) {
    if (!mapB.has(k)) {
      return {
        mode: 'unpaired',
        pairs: [],
        pairingNote: 'Arm A 与 Arm B 的 taskId 集合不完全一致，已回落独立双样本 Bootstrap'
      };
    }
  }

  return {
    mode: 'paired',
    pairs: keys.map((taskId) => ({ taskId, a: mapA.get(taskId), b: mapB.get(taskId) })),
    pairingNote: ''
  };
}

function computeMetricComparison(metricName, extractor, armA, armB, pairing, { seed, iterations, decimals }) {
  const metricSeed = deriveMetricSeed(seed, metricName);
  if (pairing.mode === 'paired') {
    const valsA = [];
    const valsB = [];
    for (const pair of pairing.pairs) {
      const va = extractor(pair.a);
      const vb = extractor(pair.b);
      if (va === null || vb === null) continue;
      valsA.push(va);
      valsB.push(vb);
    }
    return bootstrapConfidenceInterval(valsA, valsB, {
      paired: true,
      seed: metricSeed,
      iterations,
      decimals
    });
  }

  const valsA = [];
  const valsB = [];
  for (const s of armA) {
    const v = extractor(s);
    if (v !== null) valsA.push(v);
  }
  for (const s of armB) {
    const v = extractor(s);
    if (v !== null) valsB.push(v);
  }
  return bootstrapConfidenceInterval(valsA, valsB, {
    paired: false,
    seed: metricSeed,
    iterations,
    decimals
  });
}

function summarizeArmTotals(samples) {
  let totalCostUsd = 0;
  let costCount = 0;
  let unpricedCount = 0;
  let totalTokens = 0;
  let uncachedInputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let thinkingTokens = 0;
  let passCount = 0;
  let passTotal = 0;

  for (const s of samples) {
    if (typeof s.costUsd === 'number' && Number.isFinite(s.costUsd)) {
      totalCostUsd += s.costUsd;
      costCount += 1;
    } else if (s.unpriced) {
      unpricedCount += 1;
    }
    totalTokens += s.normalizedTokens.totalTokens;
    uncachedInputTokens += s.normalizedTokens.uncachedInputTokens;
    cacheReadTokens += s.normalizedTokens.cacheReadTokens;
    cacheWriteTokens += s.normalizedTokens.cacheWriteTokens;
    outputTokens += s.normalizedTokens.billedOutputTokens;
    thinkingTokens += s.normalizedTokens.thinkingTokens;
    if (typeof s.passed === 'boolean') {
      passTotal += 1;
      if (s.passed) passCount += 1;
    }
  }

  return {
    sampleCount: samples.length,
    pricedCount: costCount,
    unpricedCount,
    totalCostUsd: costCount > 0 ? roundTo(totalCostUsd, 6) : null,
    totalTokens: roundTo(totalTokens, 0),
    uncachedInputTokens: roundTo(uncachedInputTokens, 0),
    cacheReadTokens: roundTo(cacheReadTokens, 0),
    cacheWriteTokens: roundTo(cacheWriteTokens, 0),
    outputTokens: roundTo(outputTokens, 0),
    thinkingTokens: roundTo(thinkingTokens, 0),
    passCount,
    passTotal,
    passRate: passTotal > 0 ? roundTo(passCount / passTotal, 4) : null
  };
}

/**
 * 执行完整离线 A/B 实证评测（条件漂移拦截 -> 会话库补齐 -> 定价计算 -> 无效样本剔除 -> 确定性 Bootstrap 95% CI）
 */
export function evaluateAbEffort(
  input,
  {
    dataDir,
    rates = null,
    date = '',
    pricingMode = 'promo',
    provider = '',
    strictUnpriced = true,
    dbPath = '',
    appDataDir = '',
    seed = DEFAULT_BOOTSTRAP_SEED,
    iterations = DEFAULT_BOOTSTRAP_ITERATIONS,
    allowDrift = false
  } = {}
) {
  const { samples: rawSamples } = normalizeInputPayload(input);
  const pricing = loadPricingRates({ dataDir, rates });
  const warnings = [];

  const nonMalformed = rawSamples.filter(isPlainObject);
  const driftInfo = checkConditionDrift(nonMalformed);
  if (driftInfo.conditionMissing) {
    warnings.push('所有样本均未提供冻结条件字段（condition），签名仅基于空对象');
  }

  const enrichedSamples = [];
  let enrichedCount = 0;
  for (const raw of rawSamples) {
    if (!isPlainObject(raw)) {
      enrichedSamples.push(raw);
      continue;
    }
    const res = enrichSampleFromConversationDb(raw, { dbPath, appDataDir });
    if (res.enriched) enrichedCount += 1;
    if (res.warnings.length > 0) warnings.push(...res.warnings);
    enrichedSamples.push(res.sample);
  }

  const { validSamples, excludedSamples, excludedSummary } = filterEvaluationSamples(enrichedSamples);

  const unpricedModels = new Set();
  const pricedSamples = validSamples.map((s) => {
    const cost = calculateSampleCost(s, {
      rates: pricing.rates,
      date,
      pricingMode,
      provider,
      strictUnpriced
    });
    if (cost.unpriced) {
      unpricedModels.add(String(s.model || '(missing)'));
    }
    return {
      ...s,
      costUsd: cost.costUsd,
      costBreakdown: cost.breakdown,
      pricingSource: cost.pricingSource,
      unpriced: cost.unpriced
    };
  });

  if (unpricedModels.size > 0) {
    warnings.push(`存在未命中定价目录的模型（${[...unpricedModels].join(', ')}），对应样本不计入 costUsd 均值`);
  }

  const armA = pricedSamples.filter((s) => s.arm === 'A');
  const armB = pricedSamples.filter((s) => s.arm === 'B');
  const otherArms = [...new Set(pricedSamples.map((s) => s.arm).filter((a) => a !== 'A' && a !== 'B'))];
  if (otherArms.length > 0) {
    warnings.push(`检测到非 A/B 分组标签（${otherArms.join(', ')}），已忽略这些分组`);
  }

  const safeSeed = toFiniteNumber(seed) === null ? DEFAULT_BOOTSTRAP_SEED : Math.trunc(Number(seed));
  const rawIter = toFiniteNumber(iterations);
  const safeIter = rawIter === null
    ? DEFAULT_BOOTSTRAP_ITERATIONS
    : Math.max(1, Math.min(100_000, Math.trunc(rawIter)));

  const baseReport = {
    schemaVersion: 1,
    valid: false,
    previewOnly: false,
    allowDriftUsed: Boolean(allowDrift && driftInfo.conditionDrift),
    rejectionReason: null,
    conditionDrift: driftInfo.conditionDrift,
    conditionMissing: driftInfo.conditionMissing,
    conditionSignature: driftInfo.conditionSignature,
    conditionDriftDetails: driftInfo.conditionDrift
      ? {
          uniqueSignatures: driftInfo.uniqueSignatures,
          driftFields: driftInfo.driftFields,
          fieldDiffs: driftInfo.fieldDiffs,
          armASignatures: driftInfo.armASignatures,
          armBSignatures: driftInfo.armBSignatures
        }
      : null,
    pricing: {
      source: pricing.source,
      status: pricing.status,
      checkedAt: pricing.checkedAt,
      pricingMode,
      date: date || null,
      strictUnpriced: Boolean(strictUnpriced)
    },
    seed: safeSeed,
    iterations: safeIter,
    mode: null,
    counts: {
      raw: rawSamples.length,
      enrichedFromDb: enrichedCount,
      validTotal: validSamples.length,
      validArmA: armA.length,
      validArmB: armB.length,
      excluded: excludedSamples.length
    },
    excludedSamples,
    excludedSummary,
    armSummary: {
      A: summarizeArmTotals(armA),
      B: summarizeArmTotals(armB)
    },
    metrics: null,
    warnings
  };

  if (driftInfo.conditionDrift && !allowDrift) {
    return {
      ...baseReport,
      rejectionReason: 'CONDITION_DRIFT'
    };
  }

  if (armA.length < MIN_SAMPLES_PER_ARM || armB.length < MIN_SAMPLES_PER_ARM) {
    return {
      ...baseReport,
      rejectionReason: 'INSUFFICIENT_SAMPLES',
      previewOnly: Boolean(allowDrift && driftInfo.conditionDrift)
    };
  }

  const pairing = detectPairing(armA, armB);
  if (pairing.pairingNote) warnings.push(pairing.pairingNote);

  const metricSpecs = [
    ['costUsd', (s) => (typeof s.costUsd === 'number' && Number.isFinite(s.costUsd) ? s.costUsd : null), 6],
    ['totalTokens', (s) => s.normalizedTokens.totalTokens, 2],
    ['uncachedInputTokens', (s) => s.normalizedTokens.uncachedInputTokens, 2],
    ['cacheReadTokens', (s) => s.normalizedTokens.cacheReadTokens, 2],
    ['cacheWriteTokens', (s) => s.normalizedTokens.cacheWriteTokens, 2],
    ['outputTokens', (s) => s.normalizedTokens.billedOutputTokens, 2],
    ['durationMs', (s) => toNonNegNumber(s.durationMs), 2],
    ['turns', (s) => toNonNegNumber(s.turns), 2],
    ['passRate', (s) => (typeof s.passed === 'boolean' ? (s.passed ? 1 : 0) : null), 4]
  ];

  const hasScoresA = armA.filter((s) => toFiniteNumber(s.score) !== null).length >= MIN_SAMPLES_PER_ARM;
  const hasScoresB = armB.filter((s) => toFiniteNumber(s.score) !== null).length >= MIN_SAMPLES_PER_ARM;
  if (hasScoresA && hasScoresB) {
    metricSpecs.push(['score', (s) => toFiniteNumber(s.score), 4]);
  }

  const metrics = {};
  for (const [name, extractor, decimals] of metricSpecs) {
    metrics[name] = computeMetricComparison(name, extractor, armA, armB, pairing, {
      seed: safeSeed,
      iterations: safeIter,
      decimals
    });
  }

  const isPreview = Boolean(allowDrift && driftInfo.conditionDrift);
  return {
    ...baseReport,
    valid: !isPreview,
    previewOnly: isPreview,
    rejectionReason: isPreview ? 'CONDITION_DRIFT' : null,
    mode: pairing.mode,
    metrics
  };
}

/**
 * 格式化紧凑中文文本评测报告（零 emoji）
 */
export function formatChineseReport(report) {
  const lines = ['=== 天工离线 A/B 实证评测报告 ==='];
  if (!report || typeof report !== 'object') {
    lines.push('结论：无有效报告数据');
    return lines.join('\n');
  }

  if (report.conditionDrift) {
    const fields = report.conditionDriftDetails?.driftFields?.join(', ') || '(未知字段)';
    lines.push(`冻结条件：检测到漂移 [CONDITION_DRIFT]（冲突字段：${fields}）`);
    if (report.previewOnly) {
      lines.push('模式：已显式启用 --allow-drift，仅输出排障预览，严禁作为有效 A/B 结论');
    } else {
      lines.push('结论：已拒绝输出对比结果（valid=false）');
    }
  } else {
    lines.push(`冻结条件：一致（签名 ${report.conditionSignature ? report.conditionSignature.slice(0, 16) : '无'}...）`);
  }

  lines.push(
    `样本计数：原始 ${report.counts.raw} 条，会话库补齐 ${report.counts.enrichedFromDb} 条，` +
    `有效 Arm A=${report.counts.validArmA} / Arm B=${report.counts.validArmB}，剔除 ${report.counts.excluded} 条`
  );
  lines.push(`Bootstrap 参数：mode=${report.mode || 'n/a'}，seed=${report.seed}，iterations=${report.iterations}`);
  lines.push(`定价来源：${report.pricing.status}（模式 ${report.pricing.pricingMode}，strictUnpriced=${report.pricing.strictUnpriced}）`);

  if (report.excludedSamples.length > 0) {
    const summaryPairs = Object.entries(report.excludedSummary.byReason)
      .map(([k, v]) => `${k}=${v}`)
      .join(', ');
    lines.push(`剔除明细（${summaryPairs}）：`);
    for (const ex of report.excludedSamples) {
      lines.push(`  - [${ex.arm || '?'}] ${ex.id}: ${ex.reason}（${ex.detail}）`);
    }
  }

  if (report.rejectionReason === 'INSUFFICIENT_SAMPLES') {
    lines.push('结论：有效样本不足（每组至少 2 条），拒绝输出置信区间（valid=false）');
  }

  if (report.metrics) {
    lines.push('指标对比（delta = B - A，95% Bootstrap CI）：');
    const labels = [
      ['costUsd', '成本(USD)'],
      ['totalTokens', '总Tokens'],
      ['uncachedInputTokens', '非缓存输入'],
      ['cacheReadTokens', '缓存命中'],
      ['cacheWriteTokens', '缓存写入'],
      ['outputTokens', '输出Tokens'],
      ['durationMs', '耗时(ms)'],
      ['turns', '轮次'],
      ['passRate', '通过率'],
      ['score', '评分']
    ];
    for (const [key, label] of labels) {
      const m = report.metrics[key];
      if (!m) continue;
      if (m.insufficient) {
        lines.push(`  - ${label}: 有效样本不足（A=${m.nA}, B=${m.nB}）`);
        continue;
      }
      const relStr = m.relDeltaPct === null ? 'n/a' : `${m.relDeltaPct > 0 ? '+' : ''}${m.relDeltaPct}%`;
      const sigStr = m.significant ? `显著(${m.direction})` : '不显著';
      lines.push(
        `  - ${label}: A=${m.meanA} (中位 ${m.medianA}) vs B=${m.meanB} (中位 ${m.medianB}) | ` +
        `delta=${m.delta} (${relStr}) | 95%CI [${m.ci95.low}, ${m.ci95.high}] | ${sigStr}`
      );
    }
  }

  if (Array.isArray(report.warnings) && report.warnings.length > 0) {
    lines.push('警告：');
    for (const w of report.warnings) {
      lines.push(`  - ${w}`);
    }
  }

  return lines.join('\n');
}

const HELP_TEXT = [
  '用法：',
  '  node scripts/eval-ab-effort.mjs --input <file.json|.jsonl> [选项]',
  '  node scripts/eval-ab-effort.mjs --arm-a <a.json|.jsonl> --arm-b <b.json|.jsonl> [选项]',
  '',
  '选项：',
  '  --input <path>             统一离线样本清单（JSON 或 JSONL）',
  '  --arm-a <path>             Arm A 对照组样本文件',
  '  --arm-b <path>             Arm B 实验组样本文件',
  '  --data-dir <dir>           自定义天工插件数据目录（读取 pricing-cache.json）',
  '  --db <path>                指定只读 SQLite 会话库文件或 Antigravity 根目录',
  '  --antigravity-root <dir>   指定 Antigravity 根目录（按 conversationId 补齐缺失指标）',
  '  --date <YYYY-MM-DD>        定价生效日期覆盖',
  '  --pricing-mode <mode>      计费模式：promo | standard（默认 promo）',
  '  --seed <n>                 Bootstrap 固定随机种子（默认 42）',
  '  --iterations <n>           Bootstrap 重采样次数（默认 2000）',
  '  --allow-drift              检测到冻结条件漂移时仅输出排障预览（仍标注 conditionDrift=true）',
  '  --json                     输出纯结构化 JSON',
  '  --output <path>            将报告写入指定文件（UTF-8 无 BOM）',
  '  --help, -h                 显示帮助'
].join('\n');

/**
 * 解析命令行参数
 */
export function parseCliArgs(argv) {
  const opts = {
    input: '',
    armA: '',
    armB: '',
    dataDir: undefined,
    dbPath: '',
    appDataDir: '',
    date: '',
    pricingMode: 'promo',
    seed: DEFAULT_BOOTSTRAP_SEED,
    iterations: DEFAULT_BOOTSTRAP_ITERATIONS,
    allowDrift: false,
    json: false,
    output: '',
    help: false
  };

  const requireValue = (flag, idx) => {
    const next = argv[idx + 1];
    if (next === undefined || (next.startsWith('--') && next.length > 2)) {
      throw new Error(`参数 ${flag} 缺少取值`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--allow-drift') {
      opts.allowDrift = true;
    } else if (arg === '--input') {
      opts.input = requireValue(arg, i);
      i += 1;
    } else if (arg === '--arm-a') {
      opts.armA = requireValue(arg, i);
      i += 1;
    } else if (arg === '--arm-b') {
      opts.armB = requireValue(arg, i);
      i += 1;
    } else if (arg === '--data-dir') {
      opts.dataDir = requireValue(arg, i);
      i += 1;
    } else if (arg === '--db') {
      opts.dbPath = requireValue(arg, i);
      i += 1;
    } else if (arg === '--antigravity-root') {
      opts.appDataDir = requireValue(arg, i);
      i += 1;
    } else if (arg === '--date') {
      opts.date = requireValue(arg, i);
      i += 1;
    } else if (arg === '--pricing-mode') {
      const mode = requireValue(arg, i);
      if (mode !== 'promo' && mode !== 'standard') {
        throw new Error(`非法的 --pricing-mode：${mode}（仅支持 promo 或 standard）`);
      }
      opts.pricingMode = mode;
      i += 1;
    } else if (arg === '--seed') {
      const val = toFiniteNumber(requireValue(arg, i));
      if (val === null) throw new Error('参数 --seed 必须是有效数字');
      opts.seed = Math.trunc(val);
      i += 1;
    } else if (arg === '--iterations') {
      const val = toFiniteNumber(requireValue(arg, i));
      if (val === null || Math.trunc(val) < 1) throw new Error('参数 --iterations 必须是正整数');
      opts.iterations = Math.trunc(val);
      i += 1;
    } else if (arg === '--output') {
      opts.output = requireValue(arg, i);
      i += 1;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  return opts;
}

/**
 * CLI 执行入口（返回进程退出码：0 正常 / 1 参数或 IO 错误 / 2 条件漂移拒绝 / 3 样本不足）
 */
export function runCli(
  argv = process.argv.slice(2),
  io = { stdout: (s) => process.stdout.write(s), stderr: (s) => process.stderr.write(s) }
) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    io.stderr(`错误：${err?.message || '参数解析失败'}\n`);
    return EXIT_CODES.ERROR;
  }

  if (opts.help) {
    io.stdout(`${HELP_TEXT}\n`);
    return EXIT_CODES.OK;
  }

  const hasSingle = Boolean(opts.input);
  const hasPair = Boolean(opts.armA || opts.armB);
  if (hasSingle && hasPair) {
    io.stderr('错误：--input 与 --arm-a/--arm-b 不可同时使用\n');
    return EXIT_CODES.ERROR;
  }
  if (!hasSingle && !(opts.armA && opts.armB)) {
    io.stderr('错误：请提供 --input <path>，或同时提供 --arm-a <path> 与 --arm-b <path>\n');
    return EXIT_CODES.ERROR;
  }

  let inputPayload;
  try {
    if (hasSingle) {
      const loaded = loadSamplesFromFile(opts.input);
      inputPayload = { samples: loaded.samples };
    } else {
      const loadedA = loadSamplesFromFile(opts.armA, { forcedArm: 'A' });
      const loadedB = loadSamplesFromFile(opts.armB, { forcedArm: 'B' });
      inputPayload = { armA: loadedA.samples, armB: loadedB.samples };
    }
  } catch (err) {
    io.stderr(`错误：${err?.message || '读取输入样本失败'}\n`);
    return EXIT_CODES.ERROR;
  }

  const report = evaluateAbEffort(inputPayload, {
    dataDir: opts.dataDir,
    date: opts.date,
    pricingMode: opts.pricingMode,
    dbPath: opts.dbPath,
    appDataDir: opts.appDataDir,
    seed: opts.seed,
    iterations: opts.iterations,
    allowDrift: opts.allowDrift
  });

  const emitJson = opts.json || (opts.output && extname(opts.output).toLowerCase() === '.json');
  const stdoutText = opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatChineseReport(report)}\n`;

  if (opts.output) {
    try {
      const absOut = resolve(opts.output);
      mkdirSync(dirname(absOut), { recursive: true });
      const fileContent = emitJson ? `${JSON.stringify(report, null, 2)}\n` : `${formatChineseReport(report)}\n`;
      writeFileSync(absOut, fileContent, 'utf8');
    } catch (err) {
      io.stderr(`错误：写入报告文件失败（${err?.message || 'write_failed'}）\n`);
      return EXIT_CODES.ERROR;
    }
  }

  io.stdout(stdoutText);

  if (report.rejectionReason === 'CONDITION_DRIFT' && !opts.allowDrift) {
    return EXIT_CODES.CONDITION_DRIFT;
  }
  if (report.rejectionReason === 'INSUFFICIENT_SAMPLES') {
    return EXIT_CODES.INSUFFICIENT_SAMPLES;
  }
  return EXIT_CODES.OK;
}

const isDirectEntry = Boolean(
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirectEntry) {
  process.exitCode = runCli(process.argv.slice(2));
}
