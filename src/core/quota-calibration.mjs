/**
 * 天工（TianGong）额度周期无偏校准、燃尽速率与跨周期价值健康评估纯计算模块（零 I/O、零外部依赖）
 * - 解决官方 remainingFraction 微小回弹导致的累加双计低估问题：按无缺口连续区间取净变化 ΔCost / ΔFrac
 * - 解决滚动窗口启动期首点微抖动（如 99.00% -> 99.89%, 0 req）误报跨端缺口的问题
 * - 提供池识别（Gemini vs 3P）、100% 空转周期识别、燃尽速率估算及跨周期用量加权基线健康度判定
 */

export const FIVE_HOURS_MS = 5 * 3600 * 1000;
export const SEVEN_DAYS_MS = 7 * 24 * 3600 * 1000;
export const MIN_FRACTION_CHANGE = 0.0005;
export const REMOTE_GAP_FRAC_DROP = 0.02;
export const REMOTE_GAP_MIN_INTERVAL_MS = 60 * 1000;
export const REMOTE_GAP_ANCHOR_MAX_FRAC = 0.995;
export const REMOTE_GAP_ZERO_REQ_DROP = 0.005;
export const CALIBRATION_VERSION = 2;

const MIN_BURN_SPAN_MS = 10 * 60 * 1000;
const SHALLOW_USED_PCT_THRESHOLD = 3;

export function clampFraction(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 1) return 1;
  return n;
}

export function roundNum(value, digits = 6) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Number(n.toFixed(digits));
}

export function toFiniteOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function extractAccountEmailFromId(rawId) {
  if (typeof rawId !== 'string') return '';
  const idx = rawId.indexOf('::');
  if (idx <= 0) return '';
  const prefix = rawId.slice(0, idx).trim().toLowerCase();
  return prefix.includes('@') ? prefix : '';
}

export function extractBucketIdFromRecord(item) {
  if (typeof item?.bucketId === 'string' && item.bucketId.trim()) {
    return item.bucketId.trim();
  }
  const rawId = typeof item?.id === 'string' ? item.id.trim() : '';
  if (!rawId) return '';
  return rawId.includes('::') ? rawId.slice(rawId.lastIndexOf('::') + 2) : rawId;
}

export function getQuotaPoolKey(bucketId = '', id = '', group = '') {
  const raw = `${String(bucketId || '')} ${String(id || '')} ${String(group || '')}`.toLowerCase();
  if (/(?:^|[\s:_-])(?:3p|claude|gpt)(?:$|[\s:_-])/.test(raw) || raw.includes('third_party')) {
    return '3p';
  }
  return 'gemini';
}

export function getQuotaPoolLabel(poolKey) {
  return poolKey === '3p' ? 'Claude / GPT (3P)' : 'Gemini';
}

export function getWindowName(windowName = '', bucketId = '', id = '') {
  const w = String(windowName || '').trim().toLowerCase();
  if (w === 'weekly') return 'weekly';
  if (w === '5h') return '5h';
  const combined = `${String(bucketId || '')} ${String(id || '')}`.toLowerCase();
  return combined.includes('weekly') ? 'weekly' : '5h';
}

export function getWindowDurationMs(windowName = '', bucketId = '', id = '') {
  return getWindowName(windowName, bucketId, id) === 'weekly' ? SEVEN_DAYS_MS : FIVE_HOURS_MS;
}

export function hasCheckpointObservation(cp) {
  return Boolean(
    cp &&
    Number.isFinite(Number(cp.observedCost)) &&
    Number.isFinite(Number(cp.observedTokens)) &&
    Number.isFinite(Number(cp.observedRequests))
  );
}

export function normalizeObservation(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const observedCost = Number(raw.observedCost);
  const observedTokens = Number(raw.observedTokens);
  const observedRequests = Number(raw.observedRequests);
  const unpricedRequests = Number(raw.unpricedRequests || 0);
  if (!Number.isFinite(observedCost) || !Number.isFinite(observedTokens) || !Number.isFinite(observedRequests)) {
    return null;
  }
  return {
    observedCost: roundNum(Math.max(0, observedCost), 6),
    observedTokens: Math.max(0, Math.round(observedTokens)),
    observedRequests: Math.max(0, Math.round(observedRequests)),
    unpricedRequests: Number.isFinite(unpricedRequests) ? Math.max(0, Math.round(unpricedRequests)) : 0
  };
}

/**
 * 判断周期是否为 100% 未使用的空转周期：
 * - strictZeroUsage=true（默认，用于入库/迁移去幽灵）：要求全程余额 >= 99.95% 且 0 请求 / $0 消费
 * - strictZeroUsage=false（用于 UI「隐藏 0% 空转」）：只要余额未发生任何消耗（used < 0.05% 且无有效校准）即视为空转
 */
export function isIdleQuotaCycle(entry, { strictZeroUsage = true } = {}) {
  if (!entry || typeof entry !== 'object') return false;
  let fraction = toFiniteOrNull(entry.fraction);
  if (fraction === null && Array.isArray(entry.checkpoints) && entry.checkpoints.length > 0) {
    fraction = toFiniteOrNull(entry.checkpoints[entry.checkpoints.length - 1]?.fraction);
  }
  if (fraction === null) return false;
  const usedFrac = Math.max(0, 1 - clampFraction(fraction));
  if (usedFrac >= MIN_FRACTION_CHANGE) return false;

  if (Array.isArray(entry.checkpoints) && entry.checkpoints.length > 0) {
    for (const cp of entry.checkpoints) {
      if (Number.isFinite(Number(cp?.fraction)) && Number(cp.fraction) < 1 - MIN_FRACTION_CHANGE) {
        return false;
      }
      if (strictZeroUsage && (Number(cp?.observedRequests || 0) > 0 || Number(cp?.observedCost || 0) > 0)) {
        return false;
      }
    }
  }

  if (strictZeroUsage) {
    const reqs = toFiniteOrNull(entry.observedRequests) ?? 0;
    const cost = toFiniteOrNull(entry.observedCostUsd) ?? toFiniteOrNull(entry.observedCost) ?? 0;
    if (reqs > 0 || cost > 0) return false;
  }
  return true;
}

function computeBurnMetrics({
  rawPoints,
  cycleStartMs,
  resetTimeMs,
  active,
  latestFraction,
  observedCostUsd,
  windowMs,
  now
}) {
  const usedPct = Math.max(0, (1 - latestFraction) * 100);
  const remainingPct = Math.max(0, latestFraction * 100);
  if (usedPct < 0.5 || !Array.isArray(rawPoints) || rawPoints.length === 0) {
    return {
      burnPctPerHour: null,
      burnUsdPerHour: null,
      estimatedHoursToDeplete: null
    };
  }

  const latestPoint = rawPoints[rawPoints.length - 1];
  const latestAt = Number(latestPoint.atMs || 0);
  if (latestAt <= 0) {
    return {
      burnPctPerHour: null,
      burnUsdPerHour: null,
      estimatedHoursToDeplete: null
    };
  }

  let firstConsumeAt = 0;
  const firstPoint = rawPoints[0];
  if (firstPoint.fraction < 1 - MIN_FRACTION_CHANGE || Number(firstPoint.observedRequests || 0) > 0) {
    firstConsumeAt = cycleStartMs > 0 && cycleStartMs < latestAt
      ? Math.max(cycleStartMs, latestAt - windowMs)
      : firstPoint.atMs;
  } else {
    let dropIdx = -1;
    for (let i = 1; i < rawPoints.length; i++) {
      if (rawPoints[i].fraction < 1 - MIN_FRACTION_CHANGE || Number(rawPoints[i].observedRequests || 0) > 0) {
        dropIdx = i;
        break;
      }
    }
    firstConsumeAt = dropIdx > 0
      ? rawPoints[dropIdx - 1].atMs
      : (cycleStartMs > 0 ? cycleStartMs : firstPoint.atMs);
  }

  const endAt = active && Number.isFinite(now) && now > latestAt
    ? (resetTimeMs > 0 ? Math.min(now, resetTimeMs) : now)
    : latestAt;
  const spanMs = Math.max(0, endAt - firstConsumeAt);
  if (spanMs < MIN_BURN_SPAN_MS) {
    return {
      burnPctPerHour: null,
      burnUsdPerHour: null,
      estimatedHoursToDeplete: null
    };
  }

  const hours = spanMs / 3600000;
  const burnPctPerHour = roundNum(usedPct / hours, 2);
  const burnUsdPerHour = observedCostUsd !== null && observedCostUsd > 0
    ? roundNum(observedCostUsd / hours, 2)
    : null;
  const estimatedHoursToDeplete = burnPctPerHour > 0
    ? roundNum(remainingPct / burnPctPerHour, 1)
    : null;

  return {
    burnPctPerHour,
    burnUsdPerHour,
    estimatedHoursToDeplete
  };
}

/**
 * 基于单周期 checkpoint 序列执行无偏净分段校准、跨端缺口识别与燃尽速率估算
 * - 区间内微回弹（cur.fraction > prev.fraction）通过净区间差（spanStart -> spanEnd）自动抵消，杜绝双计低估
 * - 仅在历史回退（dReqs < 0 / dTok < 0）或明确跨端暗扣（0 本地请求且 >= 60s 掉额 >= 2%）时切分区间
 * - 滚动窗口开局 0 请求抖动（如 99.00% -> 99.89%, 0 req）取前导 0 请求最高点为起点锚，不误报跨端缺口
 */
export function analyzeQuotaCycle(record, { currentObservation = null, now = Date.now() } = {}) {
  const cps = Array.isArray(record?.checkpoints) ? record.checkpoints : [];
  const rawPoints = cps
    .filter((cp) => cp && Number.isFinite(Number(cp.fraction)))
    .map((cp) => ({
      atMs: Number(cp.atMs || 0),
      fraction: clampFraction(Number(cp.fraction)),
      observedRequests: Number.isFinite(Number(cp.observedRequests)) ? Number(cp.observedRequests) : 0
    }));

  const lastRaw = rawPoints.length > 0 ? rawPoints[rawPoints.length - 1] : null;
  const fraction = lastRaw
    ? lastRaw.fraction
    : clampFraction(toFiniteOrNull(record?.fraction) ?? 1);
  const resetTimeMs = Number(record?.resetTimeMs || 0);
  const windowMs = getWindowDurationMs(record?.window, record?.bucketId, record?.id);
  const cycleStartMs = Number.isFinite(Number(record?.cycleStartMs)) && Number(record?.cycleStartMs) > 0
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

  let remoteGapLocked = Boolean(record?.remoteGapLocked);
  let hasRemoteGap = remoteGapLocked;

  if (observedPoints.length === 0 && !normCurObs) {
    const burn = computeBurnMetrics({
      rawPoints,
      cycleStartMs,
      resetTimeMs,
      active: record?.active === true,
      latestFraction: fraction,
      observedCostUsd: null,
      windowMs,
      now
    });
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
      hasRemoteGap: Boolean(record?.hasRemoteGap),
      remoteGapLocked,
      reboundCount: 0,
      effectiveDelta: 0,
      effectiveObservedRequests: 0,
      effectiveObservedCostUsd: 0,
      ...burn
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

  // 1) 前导 0 请求区：取最高余额点作为真实起点锚，过滤滚动窗口初始化微抖动
  let leadingZeroCount = 0;
  while (leadingZeroCount < points.length && points[leadingZeroCount].observedRequests === 0) {
    leadingZeroCount += 1;
  }
  let startIdx = 0;
  if (leadingZeroCount > 0) {
    let bestFrac = -1;
    for (let i = 0; i < leadingZeroCount; i++) {
      if (points[i].fraction >= bestFrac - 1e-9) {
        bestFrac = points[i].fraction;
        startIdx = i;
      }
    }
  }

  const anchorPoint = points[startIdx];
  const lastZeroPt = leadingZeroCount > 0 ? points[leadingZeroCount - 1] : null;
  const latestPoint = points[points.length - 1];
  const totalDelta = Math.max(0, 1 - latestPoint.fraction);

  // 仅当确为前导 0 请求区从 <99.5% 回弹归位至 >=99.5% 且 0 请求尾部未再掉额时，解除旧版遗留的前置缺口锁
  const hasLeadingReboundToFull =
    leadingZeroCount > 1 &&
    startIdx > 0 &&
    anchorPoint.fraction >= REMOTE_GAP_ANCHOR_MAX_FRAC &&
    points.slice(0, startIdx).some((p) => p.fraction < REMOTE_GAP_ANCHOR_MAX_FRAC) &&
    Boolean(lastZeroPt && lastZeroPt.fraction >= anchorPoint.fraction - REMOTE_GAP_ZERO_REQ_DROP);
  if (hasLeadingReboundToFull) {
    hasRemoteGap = false;
    remoteGapLocked = false;
  }

  // 前导 0 请求区若在峰值锚点后继续无请求掉额 >= 0.5%，标记跨端缺口并从 0 请求尾点起算本机消费分段
  let scanStartIdx = startIdx;
  if (
    leadingZeroCount > 1 &&
    lastZeroPt &&
    lastZeroPt.fraction < anchorPoint.fraction - REMOTE_GAP_ZERO_REQ_DROP
  ) {
    hasRemoteGap = true;
    if (anchorPoint.fraction - lastZeroPt.fraction >= REMOTE_GAP_FRAC_DROP - 1e-9) {
      remoteGapLocked = true;
    }
    scanStartIdx = leadingZeroCount - 1;
  }

  // 仅在前导 0 请求锚点本身已掉额 >= 0.5% 时标记起点缺口
  if (
    totalDelta > 0 &&
    anchorPoint.observedRequests === 0 &&
    anchorPoint.fraction < REMOTE_GAP_ANCHOR_MAX_FRAC
  ) {
    hasRemoteGap = true;
  }

  // 2) 从 scanStartIdx 起扫描构建无缺口连续区间（区间内微回弹自动净值抵消）
  let reboundCount = 0;
  let historyRegressed = false;
  const spans = [];
  let spanStart = scanStartIdx;

  for (let i = scanStartIdx + 1; i < points.length; i++) {
    const prev = points[i - 1];
    const cur = points[i];
    const dFrac = prev.fraction - cur.fraction;
    const dReqs = cur.observedRequests - prev.observedRequests;
    const dTok = cur.observedTokens - prev.observedTokens;
    const dCost = cur.observedCost - prev.observedCost;
    const dtMs = cur.atMs - prev.atMs;

    if (cur.fraction > prev.fraction + MIN_FRACTION_CHANGE) {
      reboundCount += 1;
    }

    if (dReqs < 0 || dTok < 0 || dCost < -1e-6) {
      historyRegressed = true;
      spans.push({ startIdx: spanStart, endIdx: i - 1 });
      spanStart = i;
      continue;
    }

    if (
      dFrac >= REMOTE_GAP_FRAC_DROP - 1e-9 &&
      dReqs === 0 &&
      dtMs >= REMOTE_GAP_MIN_INTERVAL_MS
    ) {
      hasRemoteGap = true;
      remoteGapLocked = true;
      spans.push({ startIdx: spanStart, endIdx: i - 1 });
      spanStart = i;
    }
  }
  spans.push({ startIdx: spanStart, endIdx: points.length - 1 });

  // 3) 汇总全部干净连续区间的净消耗与净掉额
  let segDelta = 0;
  let segCost = 0;
  let segTokens = 0;
  let segReqs = 0;
  let segCostComplete = true;

  // 若首点即已有本机请求且无远端缺口（含首点 fraction === 1.0 已有调用、延迟回算恢复或单点消费），从虚拟满额起点 (1.0, 0) 计入首段
  const canUseVirtualOrigin = !hasRemoteGap && anchorPoint.observedRequests > 0;

  for (let s = 0; s < spans.length; s++) {
    const { startIdx: sIdx, endIdx: eIdx } = spans[s];
    const startPt = (s === 0 && canUseVirtualOrigin)
      ? { fraction: 1, observedCost: 0, observedTokens: 0, observedRequests: 0, unpricedRequests: 0 }
      : points[sIdx];
    const endPt = points[eIdx];
    if (!startPt || !endPt) continue;
    if (s > 0 && eIdx <= sIdx) continue;
    if (s === 0 && !canUseVirtualOrigin && eIdx <= sIdx) continue;

    const dFrac = startPt.fraction - endPt.fraction;
    const dCost = endPt.observedCost - startPt.observedCost;
    const dTok = endPt.observedTokens - startPt.observedTokens;
    const dReqs = endPt.observedRequests - startPt.observedRequests;
    const dUnpriced = endPt.unpricedRequests - startPt.unpricedRequests;

    if (dFrac > 0 && dReqs > 0 && dTok > 0) {
      segDelta += dFrac;
      segCost += Math.max(0, dCost);
      segTokens += dTok;
      segReqs += dReqs;
      if (dUnpriced !== 0 || dCost < -1e-6) {
        segCostComplete = false;
      }
    }
  }

  let effectiveObservedCost = latestPoint.observedCost;
  let effectiveObservedTokens = latestPoint.observedTokens;
  let effectiveObservedRequests = latestPoint.observedRequests;
  let effectiveDelta = totalDelta;
  let estimateUsd = null;
  let estimateTokens = null;

  if (totalDelta > 0) {
    const hasValidNetSpan = segDelta >= 0.01 - 1e-9 && segReqs >= 3 && segTokens > 0;
    if (hasValidNetSpan) {
      effectiveObservedRequests = segReqs;
      effectiveObservedCost = segCost;
      effectiveObservedTokens = segTokens;
      effectiveDelta = segDelta;
      if (segCostComplete && segCost > 0) {
        estimateUsd = segCost / segDelta;
      }
      estimateTokens = segTokens / segDelta;
    } else {
      effectiveObservedRequests = segReqs;
      effectiveObservedCost = segCost;
      effectiveObservedTokens = segTokens;
      effectiveDelta = segDelta;
    }
  }

  const safeEstimateUsd = estimateUsd !== null && Number.isFinite(estimateUsd) ? roundNum(estimateUsd, 2) : null;
  const usdPerPct = estimateUsd !== null && Number.isFinite(estimateUsd) ? roundNum(estimateUsd / 100, 4) : null;
  const remainingUsd = estimateUsd !== null && Number.isFinite(estimateUsd) ? roundNum(estimateUsd * latestPoint.fraction, 2) : null;
  const safeEstimateTokens = estimateTokens !== null && Number.isFinite(estimateTokens) ? Math.round(estimateTokens) : null;
  const remainingTokens = estimateTokens !== null && Number.isFinite(estimateTokens) ? Math.round(estimateTokens * latestPoint.fraction) : null;
  const hasEstimate = safeEstimateUsd !== null || safeEstimateTokens !== null;

  let confidence = 'unknown';
  if (hasEstimate) {
    if (
      effectiveDelta >= 0.10 - 1e-9 &&
      effectiveObservedRequests >= 20 &&
      !hasRemoteGap &&
      !historyRegressed
    ) {
      confidence = 'high';
    } else if (effectiveDelta >= 0.05 - 1e-9 && effectiveObservedRequests >= 8) {
      confidence = 'medium';
    } else {
      confidence = 'low';
    }
  }

  const burn = computeBurnMetrics({
    rawPoints: rawPoints.length > 0 ? rawPoints : points,
    cycleStartMs,
    resetTimeMs,
    active: record?.active === true,
    latestFraction: latestPoint.fraction,
    observedCostUsd: latestPoint.observedCost,
    windowMs,
    now
  });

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
    remoteGapLocked,
    reboundCount,
    effectiveDelta: roundNum(effectiveDelta, 6),
    effectiveObservedRequests: Math.round(effectiveObservedRequests),
    effectiveObservedCostUsd: roundNum(effectiveObservedCost, 4),
    ...burn
  };
}

function medianOf(nums) {
  if (!Array.isArray(nums) || nums.length === 0) return null;
  const sorted = nums.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

function computeGroupBaseline(items) {
  const withEstimate = items.filter(
    (c) => typeof c.estimateUsd === 'number' && Number.isFinite(c.estimateUsd) && c.estimateUsd > 0
  );
  if (withEstimate.length === 0) {
    return {
      sampleCount: 0,
      baselineEstimateUsd: null,
      baselineUsdPerPct: null,
      bandLowUsd: null,
      bandHighUsd: null,
      minEstimateUsd: null,
      maxEstimateUsd: null,
      medianEstimateUsd: null,
      recentMeanUsd: null,
      recentTrendPct: null,
      healthStatus: 'insufficient',
      healthLabel: '样本积累中'
    };
  }

  // 优先采用已用 >= 5% 的深度样本；不足 2 条时降级纳入 >= 3% 样本，再不足则纳入全部已校准样本
  const deep = withEstimate.filter((c) => Number(c.usedPct || 0) >= 5);
  const moderate = withEstimate.filter((c) => Number(c.usedPct || 0) >= SHALLOW_USED_PCT_THRESHOLD);
  const pool = deep.length >= 2 ? deep : (moderate.length >= 2 ? moderate : withEstimate);

  const calcWeightedMean = (list) => {
    let wSum = 0;
    let vSum = 0;
    for (const c of list) {
      const used = Math.max(1, Number(c.usedPct || 1));
      const confMult = c.confidence === 'high' ? 1.5 : (c.confidence === 'medium' ? 1.0 : 0.4);
      const gapMult = c.hasRemoteGap ? 0.35 : 1.0;
      const w = used * confMult * gapMult;
      wSum += w;
      vSum += c.estimateUsd * w;
    }
    return wSum > 0 ? vSum / wSum : null;
  };

  const baselineRaw = calcWeightedMean(pool);
  const baselineEstimateUsd = baselineRaw !== null ? roundNum(baselineRaw, 2) : null;
  const baselineUsdPerPct = baselineEstimateUsd !== null ? roundNum(baselineEstimateUsd / 100, 4) : null;
  const bandLowUsd = baselineEstimateUsd !== null ? roundNum(baselineEstimateUsd * 0.85, 2) : null;
  const bandHighUsd = baselineEstimateUsd !== null ? roundNum(baselineEstimateUsd * 1.15, 2) : null;

  const estValues = pool.map((c) => c.estimateUsd);
  const minEstimateUsd = roundNum(Math.min(...estValues), 2);
  const maxEstimateUsd = roundNum(Math.max(...estValues), 2);
  const med = medianOf(estValues);
  const medianEstimateUsd = med !== null ? roundNum(med, 2) : null;

  // 近 3 个有效校准周期对比基线（识别近期是否缩水）
  const sortedByTime = pool.slice().sort((a, b) => Number(b.lastAt || 0) - Number(a.lastAt || 0));
  const recentSlice = sortedByTime.slice(0, 3);
  const recentRaw = recentSlice.length > 0 ? calcWeightedMean(recentSlice) : null;
  const recentMeanUsd = recentRaw !== null ? roundNum(recentRaw, 2) : null;
  const recentTrendPct = baselineEstimateUsd && recentMeanUsd && pool.length >= 3
    ? roundNum(((recentMeanUsd - baselineEstimateUsd) / baselineEstimateUsd) * 100, 1)
    : null;

  // 波动离散度（加权标准差 / 基线）
  let cv = 0;
  if (baselineEstimateUsd && pool.length >= 3) {
    const variance = estValues.reduce((acc, v) => acc + (v - baselineEstimateUsd) ** 2, 0) / estValues.length;
    cv = Math.sqrt(variance) / baselineEstimateUsd;
  }

  let healthStatus = 'insufficient';
  let healthLabel = '样本积累中';
  if (pool.length >= 2) {
    if (recentTrendPct !== null && recentTrendPct <= -20) {
      healthStatus = 'shrunk';
      healthLabel = '疑似缩水';
    } else if ((recentTrendPct !== null && recentTrendPct <= -12) || cv > 0.25) {
      healthStatus = 'watch';
      healthLabel = '轻微波动';
    } else {
      healthStatus = 'stable';
      healthLabel = '基本稳定';
    }
  }

  return {
    sampleCount: pool.length,
    baselineEstimateUsd,
    baselineUsdPerPct,
    bandLowUsd,
    bandHighUsd,
    minEstimateUsd,
    maxEstimateUsd,
    medianEstimateUsd,
    recentMeanUsd,
    recentTrendPct,
    healthStatus,
    healthLabel
  };
}

/**
 * 聚合跨周期用量加权价值基线并为每条周期附加偏差百分比、健康判定与浅样本历史基线剩余估值
 */
export function buildQuotaBaselinesAndHealth(cycles) {
  const list = Array.isArray(cycles) ? cycles : [];
  const normalizedList = list.map((c) => {
    const poolKey = c.poolKey || getQuotaPoolKey(c.bucketId, c.id, c.group);
    const win = getWindowName(c.window, c.bucketId, c.id);
    const usedPct = toFiniteOrNull(c.usedPct) ?? roundNum(Math.max(0, (1 - clampFraction(c.fraction ?? 1)) * 100), 2);
    const fraction = clampFraction(toFiniteOrNull(c.fraction) ?? Math.max(0, 1 - usedPct / 100));
    const isIdle = typeof c.isIdle === 'boolean' ? c.isIdle : isIdleQuotaCycle({ ...c, fraction });
    return {
      raw: c,
      poolKey,
      win,
      usedPct,
      fraction,
      isIdle
    };
  });

  const groups = new Map();
  for (const item of normalizedList) {
    const key = `${item.poolKey}:${item.win}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ ...item.raw, usedPct: item.usedPct, fraction: item.fraction, isIdle: item.isIdle });
  }

  const baselines = {};
  for (const [key, items] of groups.entries()) {
    const [poolKey, windowName] = key.split(':');
    baselines[key] = {
      poolKey,
      poolLabel: getQuotaPoolLabel(poolKey),
      window: windowName,
      totalCycles: items.length,
      nonIdleCycles: items.filter((c) => !c.isIdle).length,
      ...computeGroupBaseline(items)
    };
  }

  const enriched = normalizedList.map(({ raw: c, poolKey, win, usedPct, fraction, isIdle }) => {
    const base = baselines[`${poolKey}:${win}`] || null;
    const estUsd = toFiniteOrNull(c.estimateUsd);
    const remUsd = toFiniteOrNull(c.remainingUsd);
    const baseEst = base?.baselineEstimateUsd ?? null;
    const basePerPct = base?.baselineUsdPerPct ?? null;

    const deviationPct = estUsd !== null && baseEst !== null && baseEst > 0
      ? roundNum(((estUsd - baseEst) / baseEst) * 100, 1)
      : null;

    let valueVerdict = 'insufficient';
    if (estUsd === null) {
      valueVerdict = 'insufficient';
    } else if (baseEst === null || (base?.sampleCount ?? 0) < 2) {
      valueVerdict = 'calibrating';
    } else if (deviationPct !== null && deviationPct <= -20) {
      valueVerdict = 'low';
    } else if (deviationPct !== null && deviationPct >= 20) {
      valueVerdict = 'high';
    } else {
      valueVerdict = 'normal';
    }

    let effectiveRemainingUsd = null;
    let effectiveRemainingSource = 'none';
    if (usedPct >= SHALLOW_USED_PCT_THRESHOLD && estUsd !== null && remUsd !== null && c.confidence !== 'unknown') {
      effectiveRemainingUsd = remUsd;
      effectiveRemainingSource = 'cycle';
    } else if (baseEst !== null) {
      effectiveRemainingUsd = roundNum(baseEst * fraction, 2);
      effectiveRemainingSource = 'baseline';
    } else if (remUsd !== null) {
      effectiveRemainingUsd = remUsd;
      effectiveRemainingSource = 'cycle_low';
    }

    return {
      ...c,
      poolKey,
      poolLabel: getQuotaPoolLabel(poolKey),
      window: win,
      usedPct,
      fraction,
      isIdle,
      baselineEstimateUsd: baseEst,
      baselineUsdPerPct: basePerPct,
      deviationPct,
      valueVerdict,
      effectiveRemainingUsd,
      effectiveRemainingSource
    };
  });

  return {
    baselines,
    cycles: enriched
  };
}
