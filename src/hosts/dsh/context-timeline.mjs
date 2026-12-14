/**
 * DSH 上下文时间线：从宿主持久会话事件折叠每个轮/步的上下文用量，并读取当前压力与压缩事件。
 *
 * 本文件只读宿主：不读文件、不估算没有来源的 token，也不推算余额或费用。
 *
 * ## 已核实的宿主契约（2026-12-14 用 cordis_inspect 实测）
 *
 * - `tokenMeter.contextPressure(session)`：返回 `Pick<ContextPressureProjection,
 *   'pressureTokens' | 'contextWindow'>`；字段在来源事件尚未记录时保持缺失，不保证为 0。
 * - `assistant/message.data.usage` 是宿主的 `TokenUsage`：`inputTokens` / `outputTokens` 必填，
 *   `cacheReadTokens` / `cacheWriteTokens` / `totalTokens` / `reasoningTokens` 可选。
 * - `request/context.data.contextWindow`：当前路由的上下文窗口（`session-facts.mjs` 已有同口径读取）。
 * - 压缩事件名为 `compaction/start`、`compaction/summary`、`compaction/prune`、`compaction/end`
 *   （`docs/plans/dsh-host-api.md` 引 `dsh-session/src/known-event-types.ts:22-88`；
 *   `references/dsh-context/src/host/fold.ts` 从 `compaction/summary` / `compaction/prune`
 *   读 `shadowedSeqs` 与 `shadowedTokenCount`）。`compaction/start|end` 只是压缩事务的日志标记，
 *   不产生摘要替换，因此不计入 `compactions`，也不参与「压缩次数」。
 *
 * ## 未核实
 *
 * - 压缩事件是否总带 `turn` / `step` / `compactionId`：只在字段存在时读取，缺失一律 null。
 * - 会话归档后 `tokenMeter` 是否仍能读取：拿不到活会话对象时压力置 null 并写明原因。
 *
 * ## 缺失口径
 *
 * 用量原始字段（`inputTokens` / `cacheReadTokens` / `cacheWriteTokens` / `outputTokens`）
 * 缺失时一律输出 null，绝不用 0 冒充；只有宿主明确记录 0 才输出 0。
 * 推导出的上下文占用（`contextTokens`）按已记录的三段输入侧 token 求和，可选缓存段缺失时
 * 视作宿主未上报（不参与占用），并用 `contextTokensComplete` 标明三段是否齐全；
 * 窗口占比只在有占用与窗口时计算，否则为 null。
 */

/** 对外公开的采集口径，界面提示与测试都引用这里，避免两处写不同数字。 */
export const CONTEXT_TIMELINE_LIMITS = Object.freeze({
  defaultLimit: 120,
  maxLimit: 600,
  maxEvents: 40000
});

/** 真正产生上下文缩减的压缩事件；start/end 只是事务标记，不进入压缩列表。 */
const COMPACTION_KINDS = Object.freeze({
  'compaction/summary': 'summary',
  'compaction/prune': 'prune'
});

const UNSUPPORTED_REASON = '宿主机没有 sessionQuery 服务';

/** 非负整数：缺失、负数与非数字一律 null（0 是宿主的真实值，保留）。 */
function intOf(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

/** 事件时间：正数才有效，缺失为 null。 */
function stampOf(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

/** 上下文窗口：正数才有效。 */
function windowOf(value) {
  const n = intOf(value);
  return n !== null && n > 0 ? n : null;
}

function textOf(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function errorText(error) {
  return String(error && error.message ? error.message : error);
}

function resolveService(ctx, name) {
  try {
    return ctx && typeof ctx.get === 'function' ? ctx.get(name) : undefined;
  } catch {
    return undefined;
  }
}

/** 读取一个会话的全部事件：readSession 优先，其后 listEvents 与活跃会话。 */
async function readSessionEvents(ctx, query, sessionId) {
  if (query && typeof query.readSession === 'function') {
    try {
      const snapshot = await query.readSession(sessionId);
      if (snapshot && Array.isArray(snapshot.events)) {
        return { ok: true, events: snapshot.events };
      }
    } catch {
      // 继续尝试 listEvents 与活跃会话；三者都失败才把原因回给界面。
    }
  }
  if (query && typeof query.listEvents === 'function') {
    try {
      const page = await query.listEvents(sessionId);
      const events = Array.isArray(page) ? page : (page && Array.isArray(page.events) ? page.events : null);
      if (events) return { ok: true, events };
    } catch {
      // 继续尝试活跃会话
    }
  }
  const sessions = resolveService(ctx, 'sessions');
  try {
    const session = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined;
    if (session && typeof session.readEvents === 'function') {
      const events = await session.readEvents();
      if (Array.isArray(events)) return { ok: true, events };
    }
  } catch {
    // 活跃会话读取同样失败时统一报「读不到」
  }
  return { ok: false, events: [], reason: '读取不到这个会话的事件：编号不存在、已归档或宿主未能读取。' };
}

/** 活会话上最新的路由窗口；拿不到时 null（不是 0）。 */
function liveContextWindow(ctx, sessionId) {
  const sessions = resolveService(ctx, 'sessions');
  try {
    const session = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined;
    if (!session || typeof session.requestContext !== 'function') return null;
    const context = session.requestContext();
    return windowOf(context && context.contextWindow);
  } catch {
    return null;
  }
}

/**
 * 读取 tokenMeter 压力。返回 `{ pressure, reason }`：拿不到时 pressure 为 null 并带一条原因，
 * 绝不把缺失填成 0。
 */
async function readPressure(ctx, sessionId) {
  const meter = resolveService(ctx, 'tokenMeter');
  if (!meter || typeof meter.contextPressure !== 'function') {
    return { pressure: null, reason: '宿主没有 tokenMeter 服务，当前上下文压力不可知' };
  }
  const sessions = resolveService(ctx, 'sessions');
  let session;
  try {
    session = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined;
  } catch {
    session = undefined;
  }
  if (!session) {
    return {
      pressure: null,
      reason: '会话不在活会话表里（可能已归档），tokenMeter 读不到当前上下文压力'
    };
  }
  let raw;
  try {
    raw = await meter.contextPressure(session);
  } catch (error) {
    return { pressure: null, reason: `tokenMeter.contextPressure 调用失败：${errorText(error)}` };
  }
  if (!raw || typeof raw !== 'object') {
    return { pressure: null, reason: 'tokenMeter.contextPressure 没有返回压力对象' };
  }
  const pressureTokens = intOf(raw.pressureTokens);
  const projectedTokens = intOf(raw.projectedTokens);
  const contextWindow = windowOf(raw.contextWindow);
  if (pressureTokens === null && projectedTokens === null && contextWindow === null) {
    return {
      pressure: null,
      reason: 'tokenMeter.contextPressure 没有给出压力或窗口字段（来源事件尚未记录）'
    };
  }
  return {
    pressure: {
      pressureTokens,
      projectedTokens,
      contextWindow,
      ratio: null
    },
    reason: ''
  };
}

/**
 * 折叠会话事件：`request/context` 提供窗口，`assistant/message` 提供每步用量，
 * `compaction/summary|prune` 提供压缩事件。所有文本与数字都来自事件本身。
 */
function foldTimelineEvents(events, limit) {
  const points = [];
  const compactions = [];
  const reasons = [];
  const unknownCompactions = new Set();
  const scanned = {
    events: 0,
    assistantMessages: 0,
    requestContexts: 0,
    compactionEvents: 0,
    unknownCompactionTypes: []
  };
  let runningWindow = null;
  let latestWindow = null;
  let cumulativeInput = null;
  let cumulativeTokens = null;
  let usageMissing = 0;

  for (const event of events || []) {
    if (!event || !event.type) continue;
    scanned.events += 1;
    const data = event.data && typeof event.data === 'object' ? event.data : {};

    if (event.type === 'request/context') {
      scanned.requestContexts += 1;
      const win = windowOf(data.contextWindow);
      if (win !== null) {
        runningWindow = win;
        latestWindow = win;
      }
      continue;
    }

    if (event.type === 'assistant/message') {
      scanned.assistantMessages += 1;
      const usage = data.usage && typeof data.usage === 'object' ? data.usage : null;
      const inputTokens = usage ? intOf(usage.inputTokens) : null;
      const cacheReadTokens = usage ? intOf(usage.cacheReadTokens) : null;
      const cacheWriteTokens = usage ? intOf(usage.cacheWriteTokens) : null;
      const outputTokens = usage ? intOf(usage.outputTokens) : null;
      const totalTokens = usage ? intOf(usage.totalTokens) : null;
      const promptKnown = inputTokens !== null || cacheReadTokens !== null || cacheWriteTokens !== null;
      const contextTokens = promptKnown
        ? (inputTokens === null ? 0 : inputTokens)
          + (cacheReadTokens === null ? 0 : cacheReadTokens)
          + (cacheWriteTokens === null ? 0 : cacheWriteTokens)
        : null;
      const contextTokensComplete = inputTokens !== null && cacheReadTokens !== null && cacheWriteTokens !== null;

      if (inputTokens !== null) cumulativeInput = (cumulativeInput === null ? 0 : cumulativeInput) + inputTokens;
      const recorded = [inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens]
        .filter((value) => value !== null);
      if (recorded.length > 0) {
        cumulativeTokens = (cumulativeTokens === null ? 0 : cumulativeTokens) + recorded.reduce((sum, value) => sum + value, 0);
      }
      if (recorded.length === 0) usageMissing += 1;

      const source = data.message && typeof data.message === 'object' ? data.message.source : null;
      points.push({
        seq: intOf(event.seq),
        at: stampOf(event.time),
        turn: intOf(data.turn),
        step: intOf(data.step),
        model: source ? textOf(source.model) : null,
        provider: source ? textOf(source.provider) : null,
        inputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        outputTokens,
        totalTokens,
        contextTokens,
        contextTokensComplete,
        contextWindow: runningWindow,
        share: null,
        cumulativeInputTokens: cumulativeInput,
        cumulativeTokens,
        usageRecorded: usage !== null
      });
      continue;
    }

    if (event.type.startsWith('compaction/')) {
      scanned.compactionEvents += 1;
      const kind = COMPACTION_KINDS[event.type];
      if (!kind) {
        unknownCompactions.add(event.type);
        continue;
      }
      const shadowedSeqs = Array.isArray(data.shadowedSeqs) ? data.shadowedSeqs : null;
      compactions.push({
        seq: intOf(event.seq),
        at: stampOf(event.time),
        kind,
        compactionId: textOf(data.compactionId),
        shadowedTokens: intOf(data.shadowedTokenCount),
        shadowedCount: shadowedSeqs ? shadowedSeqs.length : null,
        turn: intOf(data.turn),
        step: intOf(data.step)
      });
    }
  }

  scanned.unknownCompactionTypes = [...unknownCompactions].sort();
  if (usageMissing > 0) {
    reasons.push(`有 ${usageMissing} 条 assistant/message 没有可用的 usage，这些点的用量字段记为未记录`);
  }
  if (compactions.length === 0) {
    reasons.push(
      '事件里没有 compaction/summary 或 compaction/prune 记录：本会话没有可展示的压缩事件（不代表没有压缩）。'
    );
  }
  if (scanned.unknownCompactionTypes.length > 0) {
    reasons.push(
      `出现未识别的压缩事件类型：${scanned.unknownCompactionTypes.join('、')}；`
      + '本版只识别 compaction/summary 与 compaction/prune，未计入压缩列表。'
    );
  }

  const totalPoints = points.length;
  let kept = points;
  if (totalPoints > limit) {
    kept = points.slice(totalPoints - limit);
    reasons.push(`用量点共 ${totalPoints} 个，超过本次上限 ${limit} 个，只保留最近 ${limit} 个`);
  }

  return {
    points: kept,
    compactions,
    reasons,
    scanned,
    totalPoints,
    truncated: totalPoints > limit,
    latestWindow
  };
}

/**
 * 采集一个会话的上下文时间线。
 *
 * @param {object} ctx Cordis 宿主上下文（只读 `sessionQuery`、`sessions` 与 `tokenMeter`）
 * @param {{ sessionId?: string, limit?: number }} [options]
 *   `limit` 是本次最多返回的用量点数，默认 120，上限 600；超出时保留最近的点并置 `truncated`。
 * @returns {Promise<{
 *   supported: boolean, found: boolean, sessionId: string,
 *   contextWindow: number | null, pressure: object | null,
 *   points: Array<object>, compactions: Array<object>,
 *   truncated: boolean, reasons: string[], limit: number, totalPoints: number, scanned: object
 * }>} 失败不抛错，统一用 `supported` / `found` / `reasons` 表达
 */
export async function collectContextTimeline(ctx, options = {}) {
  const sessionId = String(options.sessionId || '').trim();
  const limit = clampInt(
    options.limit,
    CONTEXT_TIMELINE_LIMITS.defaultLimit,
    1,
    CONTEXT_TIMELINE_LIMITS.maxLimit
  );
  const base = {
    supported: true,
    found: false,
    sessionId,
    contextWindow: null,
    pressure: null,
    points: [],
    compactions: [],
    truncated: false,
    reasons: [],
    limit,
    totalPoints: 0,
    scanned: {
      events: 0,
      assistantMessages: 0,
      requestContexts: 0,
      compactionEvents: 0,
      unknownCompactionTypes: []
    }
  };

  if (!sessionId) {
    return { ...base, supported: false, reasons: ['缺少会话编号'] };
  }
  const query = resolveService(ctx, 'sessionQuery');
  if (!query) {
    return { ...base, supported: false, reasons: [UNSUPPORTED_REASON] };
  }

  try {
    const read = await readSessionEvents(ctx, query, sessionId);
    if (!read.ok) {
      return { ...base, reasons: [read.reason] };
    }

    const allEvents = read.events;
    let events = allEvents;
    let eventTruncated = false;
    if (events.length > CONTEXT_TIMELINE_LIMITS.maxEvents) {
      events = events.slice(-CONTEXT_TIMELINE_LIMITS.maxEvents);
      eventTruncated = true;
    }

    const folded = foldTimelineEvents(events, limit);
    const reasons = [...folded.reasons];
    if (eventTruncated) {
      reasons.unshift(
        `会话事件共 ${allEvents.length} 条，超过扫描上限 ${CONTEXT_TIMELINE_LIMITS.maxEvents} 条，`
        + `只分析最近 ${CONTEXT_TIMELINE_LIMITS.maxEvents} 条`
      );
    }

    const pressureInfo = await readPressure(ctx, sessionId);
    if (pressureInfo.pressure === null && pressureInfo.reason) reasons.push(pressureInfo.reason);

    const resolvedWindow = folded.latestWindow !== null
      ? folded.latestWindow
      : (pressureInfo.pressure && pressureInfo.pressure.contextWindow !== null
        ? pressureInfo.pressure.contextWindow
        : liveContextWindow(ctx, sessionId));

    if (resolvedWindow === null) {
      reasons.push('事件、tokenMeter 与活会话都没有给出上下文窗口大小，窗口占比不可知');
    }

    // 会话有 request/context 记录时，早于第一条记录的用量点不倒退补窗口；
    // 整场都没有该事件时才用压力/活会话给出的唯一窗口。缺失一律 null。
    const hasRequestContext = folded.scanned.requestContexts > 0;
    for (const point of folded.points) {
      const windowForPoint = point.contextWindow !== null
        ? point.contextWindow
        : (hasRequestContext ? null : resolvedWindow);
      point.contextWindow = windowForPoint;
      point.share = windowForPoint !== null && point.contextTokens !== null
        ? point.contextTokens / windowForPoint
        : null;
    }

    // 压力比只在拿到真实窗口时计算；没有窗口就留 null，绝不拿 1 当分母。
    const pressureWindow = pressureInfo.pressure === null
      ? null
      : (pressureInfo.pressure.contextWindow !== null
        ? pressureInfo.pressure.contextWindow
        : resolvedWindow);
    const pressure = pressureInfo.pressure === null
      ? null
      : {
        ...pressureInfo.pressure,
        ratio: pressureInfo.pressure.pressureTokens !== null && pressureWindow !== null && pressureWindow > 0
          ? pressureInfo.pressure.pressureTokens / pressureWindow
          : null
      };

    if (folded.totalPoints === 0) {
      reasons.push('事件里没有 assistant/message，尚无可展示的用量点');
    }

    return {
      ...base,
      found: true,
      contextWindow: resolvedWindow,
      pressure,
      points: folded.points,
      compactions: folded.compactions,
      truncated: eventTruncated || folded.truncated,
      reasons,
      totalPoints: folded.totalPoints,
      scanned: folded.scanned
    };
  } catch (error) {
    return { ...base, supported: false, reasons: [`采集上下文时间线失败：${errorText(error)}`] };
  }
}

/** 从用量点提取摘要字段；只保留有来源的值，缺失保持 null。 */
function pointSummary(point) {
  return {
    turn: intOf(point && point.turn),
    step: intOf(point && point.step),
    model: point ? textOf(point.model) : null,
    inputTokens: point ? intOf(point.inputTokens) : null,
    outputTokens: point ? intOf(point.outputTokens) : null,
    contextTokens: point ? intOf(point.contextTokens) : null,
    share: point && typeof point.share === 'number' && Number.isFinite(point.share) ? point.share : null,
    at: point ? stampOf(point.at) : null
  };
}

/**
 * 汇总时间线：峰值占比、平均输出、压缩次数与最贵的一步（按输入 token）。
 * 空时间线返回全 null / 0，不用 0 冒充缺失占比或平均输出。
 *
 * @param {object} timeline {@link collectContextTimeline} 的返回值（或只含 points/compactions 的对象）
 */
export function summarizeTimeline(timeline) {
  const source = timeline && typeof timeline === 'object' ? timeline : {};
  const points = Array.isArray(source.points) ? source.points : [];
  const compactions = Array.isArray(source.compactions) ? source.compactions : [];

  let peakShare = null;
  let peakPoint = null;
  let outputSum = 0;
  let outputSamples = 0;
  let costliestStep = null;

  for (const point of points) {
    if (point && typeof point.share === 'number' && Number.isFinite(point.share)) {
      if (peakShare === null || point.share > peakShare) {
        peakShare = point.share;
        peakPoint = pointSummary(point);
      }
    }
    const output = point ? intOf(point.outputTokens) : null;
    if (output !== null) {
      outputSum += output;
      outputSamples += 1;
    }
    const input = point ? intOf(point.inputTokens) : null;
    if (input !== null && (costliestStep === null || input > costliestStep.inputTokens)) {
      costliestStep = pointSummary(point);
    }
  }

  const summaryCount = compactions.filter((item) => item && item.kind === 'summary').length;
  const pruneCount = compactions.filter((item) => item && item.kind === 'prune').length;

  return {
    peakShare,
    peakPoint,
    averageOutput: outputSamples > 0 ? outputSum / outputSamples : null,
    outputSamples,
    compactionCount: summaryCount,
    pruneCount,
    compactionEvents: compactions.length,
    costliestStep
  };
}
