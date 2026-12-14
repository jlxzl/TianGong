/**
 * DSH 演进执行引擎（H05 引擎）
 *
 * 职责：把「语义提炼回合」接到宿主的真实执行器上。回合创建/回收仍由 evolution-semantic.mjs 负责，
 * 这里只为它提供符合 `runAgent` 契约的函数：
 *
 *   ({ prompt, runDir, runId, signal }) => Promise<{ ok: boolean, reason?: string }>
 *
 * 隔离口径（本文件的硬约束）：
 * 1. 每轮新建一个独立会话，会话编号即本轮的模型会话编号（`conversationId`），与主会话、普通项目会话互不相干；
 * 2. 会话工作目录指向回合目录（runDir），不指向用户项目根，避免项目上下文被当成提炼依据；
 * 3. 系统提示只由注入的 prompt 组成：通过 Agent 作用域注册一个 `complete: true` 的提示词分区，
 *    宿主默认的人格、项目规则与运行时章节被这一条整体取代；注入的 prompt 同时作为首条用户消息提交；
 * 4. 不携带任何历史：`agents.create` 只给 `sessionId` / `meta.cwd` / 模型路由与 setup，
 *    不传 seed、parentSource、inheritedEventCount、meta.parentSession——提炼会话从空日志开始。
 *
 * 失败口径：全程不抛错，只用结构化返回。服务缺失 `agent_service_unavailable`；
 * 超时 `timeout`；建模或轮次失败 `agent_failed`；外部中止 `aborted`。
 * 无论成败都在 finally 里回收会话，不留后台任务；卸载引擎时同样让仍在跑的会话退出。
 *
 * 零依赖：不 import 任何 `@deepseek-ai/*` 包（插件包要求零第三方运行时依赖），
 * 消息与提示词分区都按宿主源码里的字段同构手工构造，字段来源见各处注释。
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { isAbsolute } from 'node:path';

/** 一轮提炼的默认超时：强模型读长提示词再写提案，留足余量。 */
const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;
/** 超时下限：只用于测试与排障，生产默认值远大于它。 */
const MIN_TIMEOUT_MS = 10;
/** 超时上限：两小时，超过就属于该由人看住的回合。 */
const MAX_TIMEOUT_MS = 2 * 60 * 60 * 1000;
/** 回收会话的等待上限：宿主正常回收是毫秒级，超过即按「回收未完成」返回，不再阻塞调用方。 */
const DISPOSE_GRACE_MS = 5000;
/** 提示词分区名与位置：`complete: true` 时全部替换，order 只决定排序。 */
const PROMPT_SECTION_NAME = 'tiangong:evolve-round';
const PROMPT_SECTION_ORDER = 0;
/** 提炼会话编号前缀：只含小写字母、数字与连字符，符合共享核心的会话编号校验。 */
const SESSION_ID_PREFIX = 'tiangong-evolve-';
/** 取消原因前缀：落在 `{ kind: 'hook', reason }` 里，写进 turn/end 便于事后分辨。 */
const CANCEL_REASON_PREFIX = 'tiangong_evolve_';

/** 引擎状态码：诊断与控制台共用同一套说法。 */
export const ENGINE_REASONS = Object.freeze({
  installed: '',
  serviceUnavailable: 'agent_service_unavailable',
  uninstalled: 'engine_uninstalled'
});

function textOf(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function errorText(error) {
  return String(error && error.message ? error.message : error || '');
}

function logSafe(runtime, kind, payload) {
  try {
    if (runtime && runtime.logger && typeof runtime.logger.log === 'function') {
      runtime.logger.log(kind, payload);
    }
  } catch {
    // 日志失败不影响执行结果
  }
}

/**
 * 取宿主服务：先 `ctx.get(name)`（Cordis 服务目录），再退回同名属性。
 * 两种都拿不到时返回 undefined，由调用方按「服务缺失」处理，不抛错。
 */
function resolveService(scope, name) {
  if (!scope || typeof scope !== 'object') return undefined;
  try {
    if (typeof scope.get === 'function') {
      const viaGet = scope.get(name);
      if (viaGet !== undefined && viaGet !== null) return viaGet;
    }
  } catch {
    // 服务未挂载或被卸载：退回属性访问
  }
  try {
    const direct = scope[name];
    if (direct !== undefined && direct !== null) return direct;
  } catch {
    // 属性访问失败按缺失处理
  }
  return undefined;
}

function clampTimeout(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.trunc(n)));
}

/** 生成一轮独立的会话编号：每轮独占一个会话，共享核心要求提炼会话不复用。 */
function mintSessionId() {
  return SESSION_ID_PREFIX + randomUUID();
}

/**
 * 手工构造首条用户消息。
 *
 * 宿主工厂 `createUserMessage`（dsh-llm/src/message.ts:271）只做三件事：
 * 补 `id`（randomUUID）、补 `role: 'user'`、深冻结后返回；这里按同一结构构造。
 * 插件包不能 import `@deepseek-ai/dsh-llm`（零第三方运行时依赖），因此不调工厂。
 * `source.kind: 'user'` 与本轮语义一致：这是发起方替用户交给提炼模型的任务说明。
 */
function buildUserMessage(prompt) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: prompt }],
    source: { kind: 'user' }
  };
}

/**
 * 从宿主默认模型服务读出路由。
 * `AgentOptions`（dsh-agent/src/runtime-types.ts:32）只有 provider/model/reasoningEffort/maxTokens；
 * 缺 provider 或 model 时 Agent 会在 pre-step 直接失败，所以这里先确认拿全再建会话。
 */
function modelOptionsOf(ctx, explicit) {
  if (explicit && typeof explicit === 'object') {
    const provider = textOf(explicit.provider);
    const model = textOf(explicit.model);
    if (provider && model) {
      const options = { provider, model };
      const effort = textOf(explicit.reasoningEffort);
      if (effort) options.reasoningEffort = effort;
      const maxTokens = Math.trunc(Number(explicit.maxTokens));
      if (Number.isFinite(maxTokens) && maxTokens > 0) options.maxTokens = maxTokens;
      return options;
    }
  }
  const service = resolveService(ctx, 'agentDefaultModel');
  if (!service || typeof service.currentSelection !== 'function') return null;
  try {
    const selection = service.currentSelection();
    if (!selection || typeof selection !== 'object') return null;
    const provider = textOf(selection.provider);
    const model = textOf(selection.model);
    if (!provider || !model) return null;
    const options = { provider, model };
    const effort = textOf(selection.reasoningEffort);
    if (effort) options.reasoningEffort = effort;
    return options;
  } catch {
    return null;
  }
}

/**
 * 在 Agent 作用域注册提炼协议分区。
 *
 * 只替换天工自己的分区，不用 `complete: true` 整体覆盖：提炼会话仍需要宿主的
 * 工具目录与运行时说明，否则模型既不知道有哪些工具，也拿不到工作目录与沙箱约束。
 * 协议正文同时作为首条用户消息提交，双保险。
 */
function installIsolatedSystemPrompt(agentCtx, prompt) {
  const service = resolveService(agentCtx, 'systemPrompt');
  if (!service || typeof service.section !== 'function') {
    throw new Error('宿主未提供 systemPrompt 服务，无法建立只含注入提示词的提炼系统提示');
  }
  service.section({
    name: PROMPT_SECTION_NAME,
    order: PROMPT_SECTION_ORDER,
    text: prompt,
    complete: false,
    interpolate: false
  });
}

/**
 * 读检查点：会话日志里最后一个 turn/end。
 * `turn/end` 的 data 是 `{ turn, reason }`（dsh-session/src/types.ts:298），
 * 原因取自 `TurnEndReason`：completed / aborted / error / max-tokens / blocked 等。
 * 只有 completed 才算本轮跑完；error 带回结构化失败原因，aborted 说明中途被取消。
 */
async function readTurnOutcome(session) {
  if (!session || typeof session.readEvents !== 'function') {
    return { ok: false, error: '提炼会话日志不可读', turns: 0, assistantChars: 0 };
  }
  let events;
  try {
    events = await session.readEvents();
  } catch (error) {
    return { ok: false, error: errorText(error), turns: 0, assistantChars: 0 };
  }
  if (!Array.isArray(events)) {
    return { ok: false, error: '提炼会话日志不是数组', turns: 0, assistantChars: 0 };
  }
  let end = null;
  let turns = 0;
  let assistantChars = 0;
  for (const event of events) {
    if (!event || typeof event !== 'object') continue;
    if (event.type === 'turn/end') {
      const data = event.data && typeof event.data === 'object' ? event.data : {};
      const turn = Math.trunc(Number(data.turn) || 0);
      if (turn >= turns) {
        turns = turn;
        end = data;
      }
      continue;
    }
    if (event.type === 'assistant/message') {
      const message = event.data && typeof event.data === 'object' ? event.data.message : null;
      const content = message && Array.isArray(message.content) ? message.content : [];
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') assistantChars += block.text.length;
      }
    }
  }
  if (!end) return { ok: false, error: '提炼会话没有产生结束记录', turns, assistantChars };
  const reason = end.reason && typeof end.reason === 'object' ? end.reason : { kind: 'unknown' };
  if (reason.kind === 'completed') return { ok: true, error: '', turns, assistantChars };
  if (reason.kind === 'aborted') {
    const cause = reason.reason && typeof reason.reason === 'object' ? reason.reason : {};
    const label = textOf(cause.reason) || textOf(cause.kind) || 'unknown';
    return { ok: false, error: '提炼会话被中止（' + label + '）', turns, assistantChars };
  }
  if (reason.kind === 'error') {
    const failure = reason.error && typeof reason.error === 'object' ? reason.error : {};
    const message = textOf(failure.message) || '模型或宿主报错';
    const code = textOf(failure.code);
    return { ok: false, error: code ? message + '（' + code + '）' : message, turns, assistantChars };
  }
  return { ok: false, error: '提炼会话异常结束（' + String(reason.kind) + '）', turns, assistantChars };
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, Math.max(0, Math.trunc(ms)));
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
}

/** 带超时的回收：正常回收是毫秒级，超过宽限即返回 false，由调用方按残余风险记录。 */
async function disposeWithGrace(handle, graceMs) {
  if (!handle || typeof handle.dispose !== 'function') return true;
  // 回收失败或超时都必须让调用方知道：拒绝不能当成成功静默吞掉。
  const pending = Promise.resolve()
    .then(() => handle.dispose())
    .then(() => true, () => false);
  let timer = null;
  const grace = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, Math.trunc(graceMs)));
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  try {
    return await Promise.race([pending, grace]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 建一个「隔离提炼会话」执行器。
 *
 * @param {object} ctx Cordis 插件上下文（取 agents / agentDefaultModel）
 * @param {object} runtime 宿主运行时（只用于日志与诊断）
 * @param {{ timeoutMs?: number, agentOptions?: { provider?: string, model?: string, reasoningEffort?: string },
 *   disposeGraceMs?: number, activeRuns?: Set<object> }} [options]
 * @returns {(request: { prompt?: string, runDir?: string, runId?: number,
 *   signal?: AbortSignal, timeoutMs?: number }) => Promise<object>}
 */
export function createSessionExecutor(ctx, runtime, options = {}) {
  const source = options && typeof options === 'object' ? options : {};
  const defaultTimeoutMs = clampTimeout(source.timeoutMs, DEFAULT_TIMEOUT_MS);
  const graceMs = Number.isFinite(Number(source.disposeGraceMs)) && Number(source.disposeGraceMs) >= 0
    ? Math.trunc(Number(source.disposeGraceMs))
    : DISPOSE_GRACE_MS;
  // 卸载时用来让仍在跑的会话退出；由 installEvolveEngine 注入，独立使用时可省略。
  const activeRuns = source.activeRuns instanceof Set ? source.activeRuns : new Set();

  return async function runEvolveRound(request = {}) {
    const input = request && typeof request === 'object' ? request : {};
    const prompt = typeof input.prompt === 'string' ? input.prompt : '';
    const runDir = textOf(input.runDir);
    const runId = Math.trunc(Number(input.runId) || 0);
    if (!prompt.trim()) return { ok: false, reason: 'invalid_request', error: '缺少本轮提炼提示词' };
    if (!runDir || !isAbsolute(runDir.replace(/\\/g, '/'))) {
      return { ok: false, reason: 'invalid_request', error: '回合目录必须是绝对路径' };
    }

    const agents = resolveService(ctx, 'agents');
    if (!agents || typeof agents.create !== 'function') {
      logSafe(runtime, 'evolve/engine-unavailable', { runId });
      return { ok: false, reason: ENGINE_REASONS.serviceUnavailable, runId, error: '宿主没有可用的 agents 服务' };
    }
    const agentOptions = modelOptionsOf(ctx, source.agentOptions);
    if (!agentOptions) {
      return { ok: false, reason: 'agent_failed', runId, error: '宿主没有可用的默认模型路由（agentDefaultModel）' };
    }

    // 回合目录由导出方创建；这里再兜一次，保证 cwd 一定能建会话。
    try {
      mkdirSync(runDir, { recursive: true, mode: 0o700 });
    } catch (error) {
      return { ok: false, reason: 'run_dir_unavailable', runId, error: errorText(error) };
    }

    const timeoutMs = clampTimeout(input.timeoutMs, defaultTimeoutMs);
    const sessionId = mintSessionId();
    const creation = new AbortController();
    const external = input.signal && typeof input.signal.addEventListener === 'function' ? input.signal : null;

    let handle = null;
    let settled = false;
    let cancelReason = '';
    let timer = null;
    // 中止通知：超时、外部中止、卸载都经 abortWith 一次结算，主等待只等这一个信号。
    let notifyCancelled = () => {};
    const cancelled = new Promise((resolve) => {
      notifyCancelled = () => resolve('cancelled');
    });
    const active = {
      sessionId,
      runId,
      cancel(reason) {
        abortWith(reason);
      }
    };

    /** 统一的中止入口：先记原因，再中止创建或活动轮次；已结算后不再生效。 */
    function abortWith(reason) {
      if (settled) return;
      cancelReason = cancelReason || reason;
      if (!creation.signal.aborted) {
        try {
          creation.abort();
        } catch {
          // 中止创建失败不影响后续回收
        }
      }
      const agent = handle && handle.agent;
      if (agent && typeof agent.cancel === 'function' && agent.status !== 'idle') {
        try {
          agent.cancel({ kind: 'hook', reason: CANCEL_REASON_PREFIX + cancelReason });
        } catch {
          // 取消失败不阻断回收路径
        }
      }
      notifyCancelled();
    }

    const onExternalAbort = () => abortWith('aborted');
    if (external) {
      if (external.aborted) {
        return { ok: false, reason: 'aborted', runId, sessionId, error: '外部已中止' };
      }
      external.addEventListener('abort', onExternalAbort, { once: true });
    }

    activeRuns.add(active);
    try {
      timer = setTimeout(() => abortWith('timeout'), timeoutMs);
      if (timer && typeof timer.unref === 'function') timer.unref();

      // 1) 建立隔离会话：只给身份、回合目录与模型路由，不带任何历史。
      try {
        handle = await agents.create({
          sessionId,
          meta: { cwd: runDir },
          agentOptions,
          signal: creation.signal,
          setup: (agentCtx) => {
            installIsolatedSystemPrompt(agentCtx, prompt);
          }
        });
      } catch (error) {
        const reason = cancelReason === 'timeout'
          ? 'timeout'
          : cancelReason === 'aborted' ? 'aborted' : 'agent_failed';
        logSafe(runtime, 'evolve/session-create-failed', { runId, sessionId, reason, error: errorText(error) });
        return { ok: false, reason, runId, sessionId, error: errorText(error) };
      }
      if (cancelReason) {
        // 创建期间就被取消（多半是超时）：不再提交消息，直接回收。
        const reason = cancelReason === 'timeout' ? 'timeout' : cancelReason;
        return { ok: false, reason, runId, sessionId, error: '提炼会话在建会话阶段被取消' };
      }

      const agent = handle && handle.agent;
      if (!agent || typeof agent.followup !== 'function' || typeof agent.whenIdle !== 'function') {
        return { ok: false, reason: 'agent_failed', runId, sessionId, error: '宿主返回的 Agent 缺少 followup/whenIdle' };
      }

      // 2) 提交首条用户消息并等会话静止：`followup` 同步开一轮，`whenIdle` 覆盖整轮与替换工作。
      try {
        agent.followup(buildUserMessage(prompt));
      } catch (error) {
        logSafe(runtime, 'evolve/followup-failed', { runId, sessionId, error: errorText(error) });
        return { ok: false, reason: 'agent_failed', runId, sessionId, error: errorText(error) };
      }

      const idle = Promise.resolve().then(() => agent.whenIdle()).then(() => 'idle', () => 'idle');
      await Promise.race([idle, cancelled]);
      if (cancelReason) {
        // 取消后给驱动一个收敛窗口，避免会话残留在后台；真正的回收在 finally。
        await Promise.race([idle, delay(graceMs)]);
        if (cancelReason === 'timeout') {
          logSafe(runtime, 'evolve/timeout', { runId, sessionId, timeoutMs });
          return { ok: false, reason: 'timeout', runId, sessionId, timeoutMs, error: '提炼会话超时（' + timeoutMs + ' ms）' };
        }
        return { ok: false, reason: cancelReason, runId, sessionId, error: '提炼会话已中止' };
      }

      // 3) 读检查点：只有 completed 才算跑完；失败时仍带上会话编号，便于调用方绑定或排障。
      const outcome = await readTurnOutcome(agent.session);
      if (!outcome.ok) {
        logSafe(runtime, 'evolve/round-failed', { runId, sessionId, error: outcome.error, turns: outcome.turns });
        return {
          ok: false,
          reason: 'agent_failed',
          runId,
          sessionId,
          conversationId: sessionId,
          error: outcome.error,
          turns: outcome.turns
        };
      }
      logSafe(runtime, 'evolve/round-completed', {
        runId,
        sessionId,
        turns: outcome.turns,
        assistantChars: outcome.assistantChars
      });
      return {
        ok: true,
        runId,
        sessionId,
        conversationId: sessionId,
        runDir,
        turns: outcome.turns,
        assistantChars: outcome.assistantChars
      };
    } finally {
      settled = true;
      if (timer) clearTimeout(timer);
      if (external) {
        try {
          external.removeEventListener('abort', onExternalAbort);
        } catch {
          // 移除监听失败不影响回收
        }
      }
      // 回收会话：无论成败都不把提炼会话留给宿主。
      const recycled = await disposeWithGrace(handle, graceMs);
      activeRuns.delete(active);
      if (!recycled) logSafe(runtime, 'evolve/dispose-slow', { runId: runId || 0, sessionId });
    }
  };
}

/**
 * 把执行器装到 `runtime.evolution.runAgent`（evolution-semantic 的取法），并暴露诊断状态。
 *
 * 服务缺失时**不**装执行器：那样 `runSemanticEvolution` 会走 `engine_unavailable` 分支，
 * 仍然把提示词交给调用方用于手动入口，而不是先起一轮再因缺少提案文件失败。
 *
 * @param {object} ctx Cordis 插件上下文
 * @param {object} runtime 宿主运行时
 * @param {{ timeoutMs?: number, agentOptions?: object, disposeGraceMs?: number }} [options]
 * @returns {() => Promise<void>} 卸载函数：清空执行器、让仍在跑的会话退出
 */
export function installEvolveEngine(ctx, runtime, options = {}) {
  const source = options && typeof options === 'object' ? options : {};
  if (!runtime || typeof runtime !== 'object') {
    throw new Error('宿主运行时不可用，无法安装演进引擎');
  }
  const agents = resolveService(ctx, 'agents');
  const available = Boolean(agents && typeof agents.create === 'function');
  const activeRuns = new Set();

  if (!runtime.evolution || typeof runtime.evolution !== 'object') runtime.evolution = {};
  const evolution = runtime.evolution;
  const previousExecutor = typeof evolution.runAgent === 'function' ? evolution.runAgent : null;

  let executor = null;
  let installed = false;
  if (available) {
    executor = createSessionExecutor(ctx, runtime, { ...source, activeRuns });
    evolution.runAgent = executor;
    installed = true;
  }

  runtime.evolutionState = {
    engineInstalled: installed,
    engineReason: installed ? ENGINE_REASONS.installed : ENGINE_REASONS.serviceUnavailable,
    executorKind: installed ? 'session' : 'none'
  };
  logSafe(runtime, 'evolution/engine', {
    installed,
    reason: runtime.evolutionState.engineReason,
    executorKind: runtime.evolutionState.executorKind
  });

  let disposed = false;
  return async function disposeEvolveEngine() {
    if (disposed) return;
    disposed = true;
    // 先撤执行器，再取消会话：卸载期间的新轮次立即失效，已在跑的按取消原因退出。
    if (evolution.runAgent === executor) {
      if (previousExecutor) evolution.runAgent = previousExecutor;
      else delete evolution.runAgent;
    }
    for (const run of [...activeRuns]) {
      try {
        run.cancel('uninstalled');
      } catch {
        // 单个会话取消失败不阻断其它会话
      }
    }
    if (runtime.evolutionState && typeof runtime.evolutionState === 'object') {
      runtime.evolutionState.engineInstalled = false;
      runtime.evolutionState.engineReason = ENGINE_REASONS.uninstalled;
      runtime.evolutionState.executorKind = 'none';
    }
    logSafe(runtime, 'evolution/engine-uninstalled', {});
  };
}
