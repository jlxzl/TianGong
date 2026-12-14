/**
 * DSH 会话事实：用宿主持久事件重建「会话层级 + 最新上下文代」等规范化事实。
 *
 * Antigravity 版从本地数据库读取同类事实（src/core/antigravity-db.mjs）；
 * DSH 版只读宿主 Session：header 提供父链与来源，session/event 提供轮次、请求头、
 * 上下文占用与用量。所有读取都带游标增量折叠，不做全量重扫。
 */

const MAX_FOLD_EVENTS = 20000;

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function emptyFacts(sessionId) {
  return {
    sessionId: String(sessionId || ''),
    parentSession: '',
    origin: '',
    delegationDepth: 0,
    cwd: '',
    isSeeded: false,
    turns: 0,
    steps: 0,
    toolCalls: 0,
    toolErrors: 0,
    lastTurnEndReason: '',
    latestProvider: '',
    latestModel: '',
    latestContextWindow: 0,
    latestCtxTokens: 0,
    latestRequestAt: 0,
    lastAssistantAt: 0,
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
    lastEventAt: 0,
    lastEventSeq: 0
  };
}

function adoptHeader(facts, session) {
  const header = session && session.header ? session.header : {};
  if (!facts.parentSession && header.parentSession) facts.parentSession = String(header.parentSession);
  if (!facts.origin && header.origin) facts.origin = String(header.origin);
  if (!facts.cwd && header.cwd) facts.cwd = String(header.cwd);
  if (facts.delegationDepth === 0 && Number.isFinite(Number(header.delegationDepth))) {
    facts.delegationDepth = Number(header.delegationDepth);
  }
  facts.isSeeded = Boolean(header.isSeeded);
  return facts;
}

function foldEvent(facts, event) {
  if (!event || !event.type) return;
  const data = event.data || {};
  if (event.seq !== undefined && Number(event.seq) > facts.lastEventSeq) facts.lastEventSeq = Number(event.seq);
  if (event.time !== undefined) facts.lastEventAt = num(event.time, facts.lastEventAt);
  switch (event.type) {
    case 'turn/start':
      facts.turns += 1;
      break;
    case 'turn/end':
      if (data.reason && data.reason.kind) facts.lastTurnEndReason = String(data.reason.kind);
      break;
    case 'step/start':
      facts.steps += 1;
      break;
    case 'tool/call':
      facts.toolCalls += 1;
      break;
    case 'tool/result':
      if (data.error) facts.toolErrors += 1;
      break;
    case 'request/header': {
      const header = data.header || {};
      const config = header.config || {};
      if (config.provider) facts.latestProvider = String(config.provider);
      if (config.model) facts.latestModel = String(config.model);
      facts.latestRequestAt = num(event.time, facts.latestRequestAt);
      break;
    }
    case 'request/context': {
      if (data.provider) facts.latestProvider = String(data.provider);
      if (data.model) facts.latestModel = String(data.model);
      if (Number.isFinite(Number(data.contextWindow))) facts.latestContextWindow = Number(data.contextWindow);
      facts.latestRequestAt = num(event.time, facts.latestRequestAt);
      break;
    }
    case 'assistant/message': {
      const usage = data.usage || {};
      facts.usage.inputTokens += num(usage.inputTokens);
      facts.usage.outputTokens += num(usage.outputTokens);
      facts.usage.cacheReadTokens += num(usage.cacheReadTokens);
      facts.usage.cacheWriteTokens += num(usage.cacheWriteTokens);
      facts.usage.reasoningTokens += num(usage.reasoningTokens);
      facts.lastAssistantAt = num(event.time, facts.lastAssistantAt);
      const total = num(usage.inputTokens) + num(usage.cacheReadTokens) + num(usage.cacheWriteTokens);
      if (total > 0) facts.latestCtxTokens = total;
      break;
    }
    default:
      break;
  }
}

const factsCache = new WeakMap();

/**
 * 读取（并增量缓存）一个会话的事实。只读取上次游标之后的事件。
 * @param {object} session DSH Session（header/snapshotEvents/seq）
 * @returns {object} 冻结的只读事实副本
 */
export function readSessionFacts(session) {
  if (!session || !session.header) return Object.freeze(emptyFacts(''));
  let cache = factsCache.get(session);
  if (!cache) {
    cache = { facts: adoptHeader(emptyFacts(session.id), session), cursor: 0, scanned: 0 };
    factsCache.set(session, cache);
  }
  const facts = cache.facts;
  adoptHeader(facts, session);
  try {
    const total = num(session.seq, 0);
    if (cache.scanned < total) {
      const from = cache.cursor > 0 ? cache.cursor + 1 : undefined;
      const events = typeof session.snapshotEvents === 'function'
        ? session.snapshotEvents(from)
        : [];
      let count = 0;
      for (const event of events || []) {
        if (count >= MAX_FOLD_EVENTS) break;
        count += 1;
        foldEvent(facts, event);
      }
      cache.scanned = total;
      cache.cursor = facts.lastEventSeq;
    }
  } catch {
    // 读取失败时保留已有事实，不阻断宿主
  }
  return Object.freeze({ ...facts, usage: Object.freeze({ ...facts.usage }) });
}

/** 会话父链：用 live Session 存储向上查找，缺失的祖先标记为缺失而不是猜。 */
export function readSessionHierarchy(ctx, sessionId) {
  const chain = [];
  let current = String(sessionId || '');
  const sessionsService = ctx && typeof ctx.get === 'function' ? ctx.get('sessions') : undefined;
  let self = null;
  const seen = new Set();
  for (let depth = 0; depth < 8 && current; depth += 1) {
    if (seen.has(current)) break;
    seen.add(current);
    let session = null;
    try {
      session = sessionsService && typeof sessionsService.get === 'function' ? sessionsService.get(current) : undefined;
    } catch {
      session = null;
    }
    if (!session) {
      if (!self) self = { id: current, missing: true };
      break;
    }
    if (!self) self = { id: current, missing: false };
    chain.push({ id: String(session.id), parentSession: String(session.header?.parentSession || ''), origin: String(session.header?.origin || '') });
    current = String(session.header?.parentSession || '');
  }
  const rootId = chain.length ? chain[chain.length - 1].id : String(sessionId || '');
  return {
    self: self || { id: String(sessionId || ''), missing: true },
    chain,
    rootId,
    isChild: chain.length > 1 || Boolean(chain[0] && chain[0].origin)
  };
}

/** 清理某个会话的缓存（会话销毁时调用，避免 WeakMap 之外的引用残留）。 */
export function forgetSessionFacts(session) {
  if (session && typeof session === 'object') factsCache.delete(session);
}
