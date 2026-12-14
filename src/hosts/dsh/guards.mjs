/**
 * DSH 守卫总线：把共享守卫判定接到宿主的三个时点。
 *
 *   agent/pre-step        ← Antigravity PreInvocation（按需注入、计划漂移、记忆提醒）
 *   tools/pre-execute     ← Antigravity PreToolUse（安全围栏、命令守卫、仓库卫生、派工门禁）
 *   agent/turn-stopping   ← Antigravity Stop（审查、实机验证、接力门禁，用 steer 续跑一次）
 *
 * 判定本身留在 src/modules/quota-guard/**；本文件只负责三件事：
 * 1. 用 DSH 会话事实实现 host-facts provider；
 * 2. 把 DSH 工具调用与会话状态翻译成守卫认识的载荷；
 * 3. 把守卫输出映射成 DSH 决策（allow/deny/ask 与 steer），并且只收紧不放宽。
 */

import {
  emptyHostHierarchy,
  emptyHostQuota,
  setHostFactsProvider
} from '../../core/host-facts.mjs';
import { handlePreInvocation } from '../../modules/quota-guard/pre-invocation.mjs';
import { handlePreToolUse } from '../../modules/quota-guard/pre-tool-use.mjs';
import { handleStop } from '../../modules/quota-guard/stop.mjs';
import { buildContextMessage, taskTextOf } from './context-message.mjs';
import { readSessionFacts, readSessionHierarchy } from './session-facts.mjs';
import { buildPreInvocationPayload, buildPreToolUsePayload, buildStopPayload, latestUserInput } from './guard-payload.mjs';
import { writeSessionTranscript } from './transcript.mjs';
import { ensureMemoryIndex } from './memory-index-sync.mjs';
import { workspaceHash } from '../../core/workspace-key.mjs';
import { createMemoryCapture } from './memory-capture.mjs';
import { budgetOf, evaluateBudget, readBalance } from './balance.mjs';

const MAX_CHILD_SESSIONS = 32;

function guardCtx(runtime) {
  return {
    settings: runtime.settings(),
    dataDir: runtime.host.dataDir,
    appDataDir: '',
    // 共享送达按宿主过滤 hosts 字段：DSH 必须传 dsh，不能沿用 AG 默认值把两端专属记忆送反。
    hostId: runtime.host.hostId || 'dsh',
    quotaSamplesPath: '',
    now: Date.now(),
    prepareSystemMessage(text) {
      return { systemMessage: { systemMessage: String(text || '') } };
    }
  };
}

function injectTextsOf(result) {
  const texts = [];
  for (const step of result?.injectSteps || []) {
    const text = step?.systemMessage?.systemMessage;
    if (typeof text === 'string' && text.trim()) texts.push(text);
  }
  return texts;
}

/** 读取当前活会话；ok:false 表示无法确认，调用方不得把未知当空闲。 */
function readLiveSessions(ctx) {
  try {
    const service = ctx && typeof ctx.get === 'function' ? ctx.get('sessions') : undefined;
    if (!service || typeof service.list !== 'function') return { ok: false, sessions: [] };
    const list = service.list();
    if (!Array.isArray(list)) return { ok: false, sessions: [] };
    return { ok: true, sessions: list };
  } catch {
    return { ok: false, sessions: [] };
  }
}

/** DSH 子会话 → 守卫认识的 worker 列表；返回 null 表示活会话不可读（不能当作没有子会话）。 */
function childrenFor(ctx, conversationId) {
  const target = String(conversationId || '');
  if (!target) return [];
  const live = readLiveSessions(ctx);
  if (!live.ok) return null;
  const children = [];
  for (const session of live.sessions) {
    try {
      const parent = String(session?.header?.parentSession || '');
      if (!parent) continue;
      let cursor = parent;
      let matched = parent === target;
      for (let depth = 0; depth < 6 && !matched && cursor; depth += 1) {
        const parentSession = live.sessions.find((item) => String(item.id) === cursor);
        cursor = String(parentSession?.header?.parentSession || '');
        matched = cursor === target;
      }
      if (!matched) continue;
      children.push({
        conversationId: String(session.id),
        agentName: String(session.header?.agentPreset || session.header?.origin || ''),
        status: 'running',
        origin: String(session.header?.origin || '')
      });
    } catch {
      // 单个会话异常忽略
    }
    if (children.length >= MAX_CHILD_SESSIONS) break;
  }
  return children;
}

function hierarchyFor(ctx, conversationId) {
  const base = emptyHostHierarchy(conversationId);
  try {
    const trace = readSessionHierarchy(ctx, conversationId);
    const self = trace.chain[0];
    const isChild = trace.chain.length > 1;
    return {
      ...base,
      self: {
        ...base.self,
        conversationId: String(conversationId || ''),
        parentConversationId: self?.parentSession || '',
        rootConversationId: trace.rootId || String(conversationId || ''),
        isChild,
        kind: isChild ? 'child' : 'root',
        source: self?.origin || ''
      },
      ancestors: trace.chain.slice(1).map((node) => ({
        conversationId: node.id,
        agentName: '',
        parentConversationId: node.parentSession,
        source: node.origin
      }))
    };
  } catch {
    return base;
  }
}

function swarmChildrenFor(ctx, conversationId) {
  const workers = childrenFor(ctx, conversationId) || [];
  const runningNonMonitor = workers.filter((worker) => worker.status === 'running');
  const last = workers[workers.length - 1];
  return {
    allWorkers: workers,
    runningNonMonitorWorkers: runningNonMonitor,
    hasNonMonitorWorker: workers.length > 0,
    // DSH 的子代理没有独立的 review worker 角色约定：按名称判定，缺证据时不假装已审查。
    hasReviewForLatestBatch: workers.some((worker) => /review|audit/i.test(worker.agentName)),
    latestNonMonitorId: last ? last.conversationId : ''
  };
}

function installHostFacts(ctx, runtime) {
  const provider = {
    getHierarchy(conversationId) {
      return hierarchyFor(ctx, conversationId);
    },
    getSwarmChildren(conversationId) {
      return swarmChildrenFor(ctx, conversationId);
    },
    readQuotaSamples() {
      // DSH 没有 Gemini 固定窗口配额；余额来源缺失时返回空，守卫按「无数据」处理。
      return emptyHostQuota();
    },
    readLatestGeneration() {
      return null;
    },
    getHostRoot() {
      return '';
    },
    hasRunningConversations(conversationId) {
      const children = childrenFor(ctx, conversationId);
      return Array.isArray(children) && children.some((worker) => worker.status === 'running');
    },
    readConversationSummaries() {
      return [];
    }
  };
  return setHostFactsProvider(provider);
}

export function registerGuardBus(ctx, runtime) {
  const disposers = [];
  // ctx.on 由 Cordis 在 fiber 卸载时自动撤销；这里同时收集返回的 disposer，
  // 让直接调用 registerGuardBus 返回的清理函数也能立即摘掉监听（测试与热重载）。
  const listen = (event, handler) => {
    const off = ctx.on(event, handler);
    if (typeof off === 'function') disposers.push(off);
    else if (off && typeof off.dispose === 'function') disposers.push(() => off.dispose());
    return off;
  };
  // 预算提醒：同一会话同一币种只在跨过阈值时提醒一次，余额回升后重新武装。
  const budgetWalletState = new Map();
  // 兜底补记：用户明确要求记录但本轮没写时，收尾阶段生成一次可核对的待审提案。
  const memoryCapture = createMemoryCapture(runtime);
  let restoreFacts = null;
  try {
    restoreFacts = installHostFacts(ctx, runtime);
  } catch (error) {
    runtime.logger.log('guards/facts-failed', { error: String(error && error.message ? error.message : error) });
  }

  // 每个会话的收尾续跑次数，防止 Stop 门禁无限续跑。
  const stopContinues = new Map();
  // 每会话最近一条用户输入：避免每次工具调用都重新派生整会话消息。
  const lastInputs = new Map();
  const MAX_STOP_CONTINUES = 2;

  listen('session/event', (session, event) => {
    try {
      if (!event) return;
      if (event.type === 'turn/start') {
        const turn = Number(event.data && event.data.turn) || 0;
        const entry = memoryCapture.state.get(String(session.id));
        if (entry) entry.turn = turn;
        return;
      }
      if (event.type !== 'user/message') return;
      const blocks = Array.isArray(event.data?.content) ? event.data.content : [];
      const text = blocks
        .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n');
      if (text) {
        lastInputs.set(String(session.id), text);
        memoryCapture.noteUserMessage(String(session.id), text, Number(event.data?.turn) || 1);
      }
    } catch {
      // 观测失败忽略
    }
  });

  listen('tools/result', (exec, result) => {
    try {
      const sessionId = String(exec?.agent?.session?.id || '');
      if (sessionId && !result?.isError) memoryCapture.noteToolCall(sessionId, exec?.name);
    } catch {
      // 观测失败忽略
    }
  });

  listen('agent/pre-step', async (payload, next) => {
    const decision = await next();
    if (!decision || decision.kind !== 'enter') return decision;
    const session = payload?.agent?.session;
    if (!session) return decision;
    try {
      const taskText = String(lastInputs.get(String(session.id)) || taskTextOf(decision.messages) || latestUserInput(session) || '');
      // 只装 DSH 的用户没有 AG 后台维护器：索引缺失或本进程刚写过记忆时按需重建一次。
      try {
        const cwd = String(session.header?.cwd || '');
        if (cwd) ensureMemoryIndex(runtime, workspaceHash(cwd, { requireExists: false }));
      } catch {
        // 重建失败不影响本次对话
      }
      const agPayload = buildPreInvocationPayload(ctx, session, {
        step: payload.step,
        turn: payload.turn,
        lastUserInput: taskText
      });
      const result = handlePreInvocation(agPayload, guardCtx(runtime));
      const texts = injectTextsOf(result);
      if (!texts.length) return decision;
      // 配置了预算且余额可得时，跌破阈值再追加一条提醒（不影响正常对话）。
      try {
        const budget = budgetOf(runtime);
        if (budget) {
          const balance = await readBalance(ctx, { dataDir: runtime.host.dataDir, version: runtime.host.version });
          const evaluated = evaluateBudget(balance, budget, budgetWalletState);
          if (evaluated.remind) texts.push(evaluated.text);
        }
      } catch {
        // 余额查询失败不影响本次对话
      }
      return { ...decision, messages: [...texts.map((text) => buildContextMessage(text)), ...decision.messages] };
    } catch (error) {
      runtime.logger.log('guards/pre-step-failed', { error: String(error && error.message ? error.message : error) });
      return decision;
    }
  });

  listen('tools/pre-execute', async (exec, next) => {
    const decision = await next();
    // 宿主已拒绝或要求审批的，天工只能保持一致或更严，不能放宽。
    if (decision && decision.kind === 'deny') return decision;
    const session = exec?.agent?.session;
    if (!session) return decision;
    try {
      const agPayload = buildPreToolUsePayload(ctx, exec, session, {
        lastUserInput: lastInputs.get(String(session.id)) || ''
      });
      const result = handlePreToolUse(agPayload, guardCtx(runtime));
      if (!result || typeof result !== 'object') return decision;
      if (result.decision === 'deny') {
        return { kind: 'deny', reason: String(result.reason || '天工守卫拒绝了本次调用') };
      }
      if (result.decision === 'ask' || result.decision === 'force_ask') {
        if (decision && decision.kind === 'ask') return decision;
        return { kind: 'ask', reason: String(result.reason || '天工守卫要求确认') };
      }
      if (result.overwrite) {
        return {
          kind: 'deny',
          reason: '天工守卫需要改写工具参数，但 DSH 不支持参数改写；请按提示调整参数后重试。' + (result.reason ? `\n${result.reason}` : '')
        };
      }
      return decision;
    } catch (error) {
      runtime.logger.log('guards/pre-tool-failed', { error: String(error && error.message ? error.message : error) });
      return decision;
    }
  });

  listen('agent/turn-stopping', async (payload) => {
    const agent = payload?.agent;
    const session = agent?.session;
    if (!session) return;
    const sessionId = String(session.id);
    // 兜底补记与收尾门禁互不影响：先记提案，再判断是否要求继续。
    try {
      memoryCapture.finishTurn(sessionId, {
        workspaceRoot: String(session.header?.cwd || ''),
        ts: Date.now(),
        contextSummary: ''
      });
    } catch {
      // 补记失败不阻断收尾
    }
    const used = stopContinues.get(sessionId) || 0;
    if (used >= MAX_STOP_CONTINUES) {
      runtime.logger.log('guards/stop-gate-exhausted', { sessionId, used });
      return;
    }
    try {
      const transcriptPath = writeSessionTranscript(runtime, session);
      const children = childrenFor(ctx, sessionId);
      const sessionsKnown = Array.isArray(children);
      if (!sessionsKnown) runtime.logger.log('guards/stop-sessions-unknown', { sessionId });
      const agPayload = buildStopPayload(ctx, agent, session, {
        // 活会话读不出来时按「不空闲」处理，宁可不续跑也不把未知当空闲。
        fullyIdle: sessionsKnown && children.every((child) => child.status !== 'running'),
        continuationActive: false,
        transcriptPath,
        lastUserInput: lastInputs.get(sessionId) || ''
      });
      const result = handleStop(agPayload, guardCtx(runtime));
      if (!result || result.decision !== 'continue') return;
      stopContinues.set(sessionId, used + 1);
      const reason = String(result.reason || '天工收尾门禁要求补充完成后再次收尾。');
      agent.steer(buildContextMessage(reason));
      runtime.logger.log('guards/stop-continue', { sessionId, attempt: used + 1, chars: reason.length });
    } catch (error) {
      runtime.logger.log('guards/stop-failed', { error: String(error && error.message ? error.message : error) });
    }
  });

  listen('agent/disposed', (payload) => {
    try {
      const sessionId = String(payload?.agent?.session?.id || '');
      if (sessionId) {
        stopContinues.delete(sessionId);
        lastInputs.delete(sessionId);
        memoryCapture.forget(sessionId);
      }
    } catch {
      // 清理失败忽略
    }
  });

  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 忽略
      }
    }
    try {
      restoreFacts?.();
    } catch {
      // 恢复失败忽略
    }
    stopContinues.clear();
    lastInputs.clear();
  };
}
