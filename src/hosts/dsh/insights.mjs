/**
 * DSH 用量洞察：从宿主持久会话事件聚合用量、模型构成与项目分布。
 *
 * 数据来源只有两处：`ctx.sessionQuery.listSessions()`（会话清单）与
 * `ctx.sessionQuery.readSession(id)`（事件日志）。不解析 Antigravity 数据库，
 * 不读取隐藏推理内容，也不推算没有来源的余额。
 *
 * 所有聚合都是纯函数，宿主调用层负责任务上限与缓存。
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_EVENTS_PER_SESSION = 40000;
const MODEL_UNKNOWN = '(unknown)';

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function dayStamp(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function projectNameOf(cwd) {
  const clean = String(cwd || '').trim();
  if (!clean) return '(无工作区)';
  const parts = clean.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

function newUsageBucket() {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 0 };
}

function addUsage(target, usage) {
  target.inputTokens += num(usage.inputTokens);
  target.outputTokens += num(usage.outputTokens);
  target.cacheReadTokens += num(usage.cacheReadTokens);
  target.cacheWriteTokens += num(usage.cacheWriteTokens);
  target.reasoningTokens += num(usage.reasoningTokens);
  target.calls += 1;
}

/**
 * 折叠一个会话的事件为用量与结构事实。
 * @param {{id: string, cwd?: string, createdAt?: number, parentSession?: string, origin?: string}} header
 * @param {Array<{type: string, time: number, data: object}>} events
 */
export function foldSessionUsage(header, events) {
  const facts = {
    sessionId: String(header && header.id ? header.id : ''),
    cwd: String(header && header.cwd ? header.cwd : ''),
    project: projectNameOf(header && header.cwd),
    origin: String(header && header.origin ? header.origin : ''),
    parentSession: String(header && header.parentSession ? header.parentSession : ''),
    createdAt: num(header && header.createdAt),
    turns: 0,
    steps: 0,
    toolCalls: 0,
    toolErrors: 0,
    abortedTurns: 0,
    firstAt: 0,
    lastAt: 0,
    usage: newUsageBucket(),
    models: {}
  };
  let scanned = 0;
  for (const event of events || []) {
    if (scanned >= MAX_EVENTS_PER_SESSION) break;
    scanned += 1;
    if (!event || !event.type) continue;
    const time = num(event.time);
    if (time) {
      if (!facts.firstAt || time < facts.firstAt) facts.firstAt = time;
      if (time > facts.lastAt) facts.lastAt = time;
    }
    const data = event.data || {};
    if (event.type === 'turn/start') facts.turns += 1;
    else if (event.type === 'step/start') facts.steps += 1;
    else if (event.type === 'tool/call') facts.toolCalls += 1;
    else if (event.type === 'tool/result') {
      if (data.error) facts.toolErrors += 1;
    } else if (event.type === 'turn/end') {
      if (data.reason && data.reason.kind === 'aborted') facts.abortedTurns += 1;
    } else if (event.type === 'assistant/message') {
      addUsage(facts.usage, data.usage || {});
      const model = String(data.message?.source?.model || MODEL_UNKNOWN);
      if (!facts.models[model]) facts.models[model] = newUsageBucket();
      addUsage(facts.models[model], data.usage || {});
    }
  }
  return facts;
}

/**
 * 把会话事实汇总为总览：按日、按项目、按模型。
 * @param {Array<object>} sessions foldSessionUsage 的结果
 * @param {{now?: number, days?: number}} [options]
 */
export function buildUsageOverview(sessions, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const days = Math.min(90, Math.max(1, Math.trunc(Number(options.days) || 14)));
  const since = now - days * DAY_MS;
  const total = newUsageBucket();
  const byDay = new Map();
  const byProject = new Map();
  const byModel = new Map();
  let sessionCount = 0;

  for (const [date] of Array.from({ length: days }, (_, i) => [dayStamp(now - (days - 1 - i) * DAY_MS)])) {
    byDay.set(date, { date, ...newUsageBucket(), sessions: 0 });
  }

  for (const session of sessions || []) {
    const lastAt = num(session.lastAt) || num(session.createdAt);
    if (!lastAt || lastAt < since) continue;
    sessionCount += 1;
    addUsage(total, session.usage || {});
    const day = byDay.get(dayStamp(lastAt));
    if (day) {
      addUsage(day, session.usage || {});
      day.sessions += 1;
    }
    const project = String(session.project || '(无工作区)');
    if (!byProject.has(project)) byProject.set(project, { project, ...newUsageBucket(), sessions: 0 });
    addUsage(byProject.get(project), session.usage || {});
    byProject.get(project).sessions += 1;
    for (const [model, usage] of Object.entries(session.models || {})) {
      if (!byModel.has(model)) byModel.set(model, { model, ...newUsageBucket(), sessions: 0 });
      addUsage(byModel.get(model), usage);
    }
  }

  const sortByInput = (a, b) => b.inputTokens - a.inputTokens;
  return {
    range: { from: since, to: now, days },
    totals: { ...total, sessions: sessionCount },
    cacheHitRatio: total.inputTokens + total.cacheReadTokens > 0
      ? total.cacheReadTokens / (total.inputTokens + total.cacheReadTokens)
      : 0,
    days: [...byDay.values()],
    projects: [...byProject.values()].sort(sortByInput),
    models: [...byModel.values()].sort(sortByInput)
  };
}

/** 单个会话的用量摘要（用于会话面板统计卡）。 */
export function summarizeSessionUsage(facts) {
  if (!facts) return null;
  const total = facts.usage || newUsageBucket();
  const contextTokens = num(total.inputTokens) + num(total.cacheReadTokens) + num(total.cacheWriteTokens);
  return {
    sessionId: facts.sessionId,
    project: facts.project,
    turns: facts.turns,
    steps: facts.steps,
    toolCalls: facts.toolCalls,
    toolErrors: facts.toolErrors,
    abortedTurns: facts.abortedTurns,
    usage: { ...total },
    contextTokens,
    cacheHitRatio: contextTokens > 0 ? num(total.cacheReadTokens) / contextTokens : 0,
    models: facts.models
  };
}

function resolveSessionQuery(ctx) {
  try {
    return ctx && typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 采集期：列出会话并逐个读取事件，返回折叠后的事实。
 * 只读、可取消、带会话数与事件数上界；上层负责缓存与频率控制。
 */
export async function collectSessionUsage(ctx, options = {}) {
  const query = resolveSessionQuery(ctx);
  if (!query || typeof query.listSessions !== 'function') {
    return { supported: false, records: [], reason: '宿主机没有 sessionQuery 服务' };
  }
  const limit = Math.max(1, Math.min(500, Math.trunc(Number(options.limit) || 200)));
  const signal = options.signal;
  let records;
  try {
    records = await query.listSessions(signal);
  } catch (error) {
    return { supported: false, records: [], reason: String(error && error.message ? error.message : error) };
  }
  const targets = [...(records || [])]
    .filter((record) => record && record.header && record.header.id)
    .sort((a, b) => num(b.header.createdAt) - num(a.header.createdAt))
    .slice(0, limit);
  const out = [];
  for (const record of targets) {
    if (signal && signal.aborted) break;
    try {
      const snapshot = typeof query.readSession === 'function'
        ? await query.readSession(record.header.id)
        : null;
      out.push(foldSessionUsage(snapshot?.session || record.header, snapshot?.events || []));
    } catch {
      // 单个会话读取失败只跳过，不让整次采集失败
    }
  }
  return { supported: true, records: out, reason: '' };
}

/** 按关键词检索会话（宿主原生全文检索）。 */
export async function searchSessions(ctx, request = {}) {
  const query = resolveSessionQuery(ctx);
  if (!query || typeof query.searchSessions !== 'function') {
    return { supported: false, items: [], nextCursor: null, reason: '宿主机没有会话检索服务' };
  }
  try {
    const page = await query.searchSessions({
      query: String(request.query || ''),
      limit: Math.max(1, Math.min(50, Math.trunc(Number(request.limit) || 20))),
      ...(request.cursor ? { cursor: request.cursor } : {})
    });
    return { supported: true, items: page?.items || [], nextCursor: page?.nextCursor || null, reason: '' };
  } catch (error) {
    return { supported: false, items: [], nextCursor: null, reason: String(error && error.message ? error.message : error) };
  }
}

/** 会话层级（用于编队视图）：宿主的祖先与后代树。 */
export async function traceSessionLineage(ctx, sessionId) {
  const query = resolveSessionQuery(ctx);
  if (!query || typeof query.traceSession !== 'function') {
    return { supported: false, trace: null, reason: '宿主机没有会话追溯服务' };
  }
  try {
    const trace = await query.traceSession(sessionId);
    return { supported: true, trace, reason: '' };
  } catch (error) {
    return { supported: false, trace: null, reason: String(error && error.message ? error.message : error) };
  }
}
