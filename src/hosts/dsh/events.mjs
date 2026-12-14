/**
 * DSH 事件接入：把宿主事件规范化为天工可消费的事实。
 *
 * 该模块只做观测与轻量计数，不做同步扫描、不读磁盘、不发外部请求；
 * 需要持久事实的子系统（用量、证据、洞察）从 session/event 的持久数据里按需读取。
 */

const MAX_RECENT_EVENTS = 400;
const MAX_TRACKED_SESSIONS = 64;

function safe(fn, onError) {
  try {
    return fn();
  } catch (error) {
    onError?.(error);
    return undefined;
  }
}

/** 会话级轻量事实：轮次、步骤、工具结果、用量，全部来自持久事件。 */
export function createEventHub(runtime) {
  const counters = Object.create(null);
  const sessions = new Map();
  const recent = [];

  function bump(key) {
    counters[key] = (counters[key] || 0) + 1;
  }

  function sessionFacts(sessionId) {
    let facts = sessions.get(sessionId);
    if (!facts) {
      if (sessions.size >= MAX_TRACKED_SESSIONS) {
        const oldest = sessions.keys().next().value;
        if (oldest !== undefined) sessions.delete(oldest);
      }
      facts = {
        sessionId,
        turns: 0,
        steps: 0,
        toolCalls: 0,
        toolErrors: 0,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        lastEventAt: 0,
        lastEventType: ''
      };
      sessions.set(sessionId, facts);
    }
    return facts;
  }

  function noteAgentCreated(payload) {
    bump('agent/created');
    runtime.logger.log('event/agent-created', { agentId: String(payload?.agent?.id || ''), source: payload?.source || '' });
  }

  function noteAgentStatus(payload) {
    bump('agent/status');
    const status = String(payload?.status || '');
    if (status) bump(`agent/status/${status}`);
  }

  function noteSessionEvent(session, event) {
    const type = String(event?.type || '');
    if (!type) return;
    bump(`session/${type}`);
    const facts = sessionFacts(String(session?.id || ''));
    facts.lastEventAt = Number(event?.time) || Date.now();
    facts.lastEventType = type;
    if (type === 'turn/start') facts.turns += 1;
    if (type === 'step/start') facts.steps += 1;
    if (type === 'tool/call') facts.toolCalls += 1;
    if (type === 'tool/result' && event?.data?.error) facts.toolErrors += 1;
    if (type === 'assistant/message' && event?.data?.usage) {
      const usage = event.data.usage;
      facts.usage.inputTokens += Number(usage.inputTokens) || 0;
      facts.usage.outputTokens += Number(usage.outputTokens) || 0;
      facts.usage.cacheReadTokens += Number(usage.cacheReadTokens) || 0;
      facts.usage.cacheWriteTokens += Number(usage.cacheWriteTokens) || 0;
    }
    if (recent.length >= MAX_RECENT_EVENTS) recent.shift();
    recent.push({ sessionId: facts.sessionId, type, seq: Number(event?.seq) || 0, time: facts.lastEventAt });
  }

  function noteToolResult(exec, result) {
    bump('tools/result');
    const name = String(exec?.name || '');
    const failed = Boolean(result?.isError);
    if (name) bump(`tools/${name}${failed ? '/error' : ''}`);
  }

  return {
    counters,
    sessions,
    recent,
    noteAgentCreated,
    noteAgentStatus,
    noteSessionEvent,
    noteToolResult,
    summary() {
      return {
        counters: { ...counters },
        sessions: sessions.size,
        recent: recent.slice(-20)
      };
    }
  };
}

export function registerHostEvents(ctx, runtime) {
  const hub = createEventHub(runtime);
  runtime.events = hub;

  const onError = (error) => runtime.logger.log('event/handler-failed', { error: String(error && error.message ? error.message : error) });

  ctx.on('agent/created', (payload) => safe(() => hub.noteAgentCreated(payload), onError));
  ctx.on('agent/status', (payload) => safe(() => hub.noteAgentStatus(payload), onError));
  ctx.on('session/event', (session, event) => safe(() => hub.noteSessionEvent(session, event), onError));
  ctx.on('tools/result', (exec, result) => safe(() => hub.noteToolResult(exec, result), onError));

  return () => {
    hub.sessions.clear();
    hub.recent.length = 0;
  };
}
