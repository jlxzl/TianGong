/**
 * DSH 编队视图数据层（C06）：在线代理、团队任务板与会话层级，全部只读。
 *
 * ## 数据来源（均按 cordis_inspect 的宿主契约核实，没有猜的字段）
 *
 * - `ctx.get('agents').list()`：`Agent[]`，按注册顺序。活代理的运行时面带
 *   `session`（`Session`，含 `header`）、`status`（`'idle' | 'running'`）、
 *   `model.current()`（`{ provider, model, reasoningEffort? } | undefined`）与 `ctx`。
 *   核实来源：`@deepseek-ai/dsh-agent/src/runtime-types.ts` 对 `Agent` 的模块增补，
 *   以及 `@deepseek-ai/dsh-agent-loop/src/agent.ts` 的 `get status()` 与 `this.model.current()`。
 * - `ctx.get('agentPresets').presetForSession(session)`：返回预设 id 或 `null`。
 * - `ctx.get('subagents').namesOf(agent)`：返回 `{ self, parent? }` 的模型可见名；
 *   契约注明非树成员可能抛错，因此只作展示、失败即 `null`。
 * - `ctx.get('agentTeams')`：`isEnabled(caller)` 与 `listTasks(caller): TeamTaskView[]`。
 *   `TeamTaskView` 的字段 `id / revision / subject / description / status / blockedBy /
 *   writeScopes / ownerId? / ownerName? / ready / writeScopeWarnings` 原样保留。
 * - 会话层级复用 `./insights.mjs` 的 `traceSessionLineage`（宿主 `sessionQuery.traceSession`），
 *   本文件不自己读会话库，也不复制 insights 的取会话代码。
 *
 * ## 降级口径
 *
 * - 任何一步失败都只追加一条 `reasons`（`{ code, scope, message }`）并以空值表达「不可知」，
 *   绝不抛错、绝不编造 0 或空字符串冒充真实数据；
 * - `reasons` 非空不等于视图不可用：`supported === false` 才代表「服务缺失或被禁用」；
 * - `supported === false` 时仍返回已经读到的 `agents` / `tree`（能画多少画多少），
 *   由界面同时显示原因，避免把「服务不可用」画成「没有编队」。
 *
 * ## 未核实 / 有限核实
 *
 * - `agent.status` 在公开 `Agent` 接口里只有 `id`，`status` 来自运行时增补；读不到时写 `unknown`。
 * - `agentTeams` 以调用者所在子代理树的根会话为任务板单位（宿主内部走 `rootOf(caller)`）：
 *   同一棵树里的代理读到的是同一块板，合并结果按 `id` 去重；不是树成员时宿主会抛错，
 *   单个代理读取失败按「读不到」跳过，不中断整次采集。
 * - `ready` 是宿主派生字段（`projectTaskView` 里只对 `pending` 为真，其余一律 `false`），
 *   所以「阻塞」不能只看 `ready === false`，必须再按 `blockedBy` 里是否还有未完成任务判断。
 * - 团队任务板没有「创建时间」字段，任务顺序沿用宿主 `listTasks` 的创建序（跨代理按首次出现合并）。
 */

import { traceSessionLineage } from './insights.mjs';

/** 单次采集最多统计的在线代理数。 */
const DEFAULT_MAX_AGENTS = 200;
const MAX_AGENTS_LIMIT = 500;
/** 最多补几条会话层级（只对「根代理」补，避免逐代理读会话库）。 */
const DEFAULT_MAX_LINEAGE_LOOKUPS = 12;
const MAX_LINEAGE_LOOKUPS_LIMIT = 50;
/** 降级原因条数上限，防止异常宿主把响应撑大。 */
const MAX_REASONS = 24;

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function textOf(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function errorText(error) {
  if (error && typeof error.message === 'string' && error.message.trim()) return error.message.trim();
  return String(error);
}

/**
 * 取宿主服务：先 `ctx.get(name)`（Cordis 服务目录），再退回同名属性。
 * 与 `evolve-engine.mjs` 同一口径，两种都拿不到时返回 `undefined`，由调用方按「服务缺失」处理。
 * @param {object} scope Cordis 上下文
 * @param {string} name 服务名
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

/**
 * 读一个可能抛错或返回 undefined 的属性；失败或空值一律返回兜底值。
 * @param {() => unknown} read 读取动作
 * @param {unknown} fallback 兜底值
 */
function attempt(read, fallback) {
  try {
    const value = read();
    return value === undefined || value === null ? fallback : value;
  } catch {
    return fallback;
  }
}

function pushReason(reasons, code, scope, message) {
  if (reasons.length >= MAX_REASONS) return;
  reasons.push({ code, scope, message });
}

function readSession(agent) {
  return attempt(() => (agent && typeof agent === 'object' ? agent.session : null), null);
}

/** 活代理生命周期状态；读不到或不是已知值时写 `unknown`（不猜 idle）。 */
function readAgentStatus(agent) {
  const status = attempt(() => (agent && typeof agent === 'object' ? agent.status : undefined), undefined);
  return status === 'running' || status === 'idle' ? status : 'unknown';
}

/** 正在用的模型：`agent.model.current()`；服务没给或抛错时 `null`。 */
function readAgentModel(agent) {
  const selection = attempt(() => {
    const model = agent && typeof agent === 'object' ? agent.model : null;
    return model && typeof model.current === 'function' ? model.current() : null;
  }, null);
  if (!selection || typeof selection !== 'object') return null;
  const provider = textOf(selection.provider);
  const modelId = textOf(selection.model);
  if (!provider && !modelId) return null;
  return {
    provider: provider || null,
    model: modelId || null,
    reasoningEffort: textOf(selection.reasoningEffort) || null
  };
}

/** 代理预设：只用 `agentPresets.presetForSession(session)`，不用会话头里的旧值顶替。 */
function readPreset(presets, session) {
  if (!presets || typeof presets.presetForSession !== 'function' || !session || typeof session !== 'object') return null;
  return attempt(() => textOf(presets.presetForSession(session)) || null, null);
}

/** 模型可见代理名（根为 `lead`，子代理为斜杠路径）；失败即 `null`。 */
function readAgentName(subagents, agent) {
  if (!subagents || typeof subagents.namesOf !== 'function') return null;
  const names = attempt(() => subagents.namesOf(agent), null);
  if (!names || typeof names !== 'object') return null;
  return textOf(names.self) || null;
}

/**
 * 把一个活代理摊平成只读条目；所有字段都来自已核实契约。
 * @param {object} agent 宿主 `Agent`
 * @param {{presets?: object, subagents?: object}} services 可选服务
 */
function describeAgent(agent, services) {
  const session = readSession(agent);
  const header = session && typeof session === 'object' && session.header && typeof session.header === 'object'
    ? session.header
    : {};
  const sessionId = textOf(agent && agent.id) || textOf(header.id);
  const createdAt = Number(header.createdAt);
  const delegationDepth = Number(header.delegationDepth);
  const parentSessionId = textOf(header.parentSession);
  return {
    sessionId,
    name: readAgentName(services.subagents, agent),
    parentSessionId: parentSessionId || null,
    cwd: textOf(header.cwd) || null,
    preset: readPreset(services.presets, session),
    status: readAgentStatus(agent),
    model: readAgentModel(agent),
    origin: textOf(header.origin) || null,
    delegationDepth: Number.isFinite(delegationDepth) ? Math.trunc(delegationDepth) : null,
    createdAt: Number.isFinite(createdAt) && createdAt > 0 ? Math.trunc(createdAt) : 0,
    lineage: null
  };
}

/**
 * 对「根代理」补一次会话层级：确认父链是否完整、上游是否在本机可见会话库里。
 * 只读，且条数有上限；服务缺失时只记一条原因，避免逐代理重复报错。
 * @param {object} ctx Cordis 上下文
 * @param {Array<object>} entries describeAgent 的结果（就地写入 lineage）
 * @param {Array<object>} reasons 降级原因
 * @param {{maxLineageLookups: number, signal?: AbortSignal}} options 采集参数
 */
async function attachLineage(ctx, entries, reasons, options) {
  if (options.maxLineageLookups <= 0) return;
  const known = new Set(entries.map((entry) => entry.sessionId).filter(Boolean));
  const roots = entries.filter((entry) => entry.sessionId
    && (!entry.parentSessionId || entry.parentSessionId === entry.sessionId || !known.has(entry.parentSessionId)));
  let unavailableNoted = false;
  for (const entry of roots.slice(0, options.maxLineageLookups)) {
    if (options.signal && options.signal.aborted) break;
    let result;
    try {
      result = await traceSessionLineage(ctx, entry.sessionId);
    } catch (error) {
      result = { supported: false, trace: null, reason: errorText(error) };
    }
    if (!result || result.supported !== true || !result.trace || typeof result.trace !== 'object') {
      if (!unavailableNoted) {
        unavailableNoted = true;
        pushReason(
          reasons,
          'LINEAGE_UNAVAILABLE',
          'tree',
          `会话层级不可读，代理树只按会话头的 parentSession 组织（不是「代理之间没有父子关系」）：${result && result.reason ? result.reason : '宿主未说明原因'}`
        );
      }
      continue;
    }
    const trace = result.trace;
    const ancestors = Array.isArray(trace.ancestors) ? trace.ancestors : [];
    const complete = trace.complete === true;
    const rootSessionId = complete && trace.root && trace.root.header ? textOf(trace.root.header.id) : '';
    entry.lineage = {
      complete,
      ancestorCount: ancestors.length,
      rootSessionId: rootSessionId || null,
      unresolvedParentId: !complete && trace.unresolvedParentId ? String(trace.unresolvedParentId) : null
    };
  }
}

function createdAtOf(entry) {
  return entry && Number.isFinite(entry.createdAt) ? entry.createdAt : 0;
}

function compareEntries(a, b) {
  return createdAtOf(a) - createdAtOf(b) || String(a.sessionId).localeCompare(String(b.sessionId));
}

/**
 * 把代理组织成父子树（只含在线代理）。
 * 父会话不在在线代理里的 → 作为根节点，并记下 `externalParentId` 供界面说明。
 * 父链互相引用（环）时兜底补成根节点，不让任何代理从树上消失。
 * @param {Array<object>} entries describeAgent 的结果
 * @param {Array<object>} reasons 降级原因
 */
function buildTree(entries, reasons) {
  const byId = new Map();
  for (const entry of entries) {
    if (entry.sessionId && !byId.has(entry.sessionId)) byId.set(entry.sessionId, entry);
  }
  const childrenOf = new Map();
  const roots = [];
  for (const entry of entries) {
    const parentId = entry.parentSessionId;
    const liveParent = parentId && parentId !== entry.sessionId && byId.has(parentId);
    if (liveParent) {
      if (!childrenOf.has(parentId)) childrenOf.set(parentId, []);
      childrenOf.get(parentId).push(entry);
    } else {
      roots.push({ entry, externalParentId: parentId && parentId !== entry.sessionId ? parentId : null });
    }
  }

  const visited = new Set();
  const build = (entry, depth, externalParentId) => {
    if (visited.has(entry.sessionId)) return null;
    visited.add(entry.sessionId);
    const children = (childrenOf.get(entry.sessionId) || [])
      .slice()
      .sort(compareEntries)
      .map((child) => build(child, depth + 1, null))
      .filter((node) => node !== null);
    return {
      sessionId: entry.sessionId,
      depth,
      externalParentId,
      children
    };
  };

  const tree = [];
  for (const root of roots.slice().sort((a, b) => compareEntries(a.entry, b.entry))) {
    const node = build(root.entry, 0, root.externalParentId);
    if (node) tree.push(node);
  }

  const leftovers = entries.filter((entry) => entry.sessionId && !visited.has(entry.sessionId));
  if (leftovers.length > 0) {
    pushReason(
      reasons,
      'TREE_CYCLE',
      'tree',
      `有 ${leftovers.length} 个代理的父会话互相引用，已按根节点补出；层级只用于定位，不代表真实委派顺序`
    );
    for (const entry of leftovers.slice().sort(compareEntries)) {
      const node = build(entry, 0, null);
      if (node) tree.push(node);
    }
  }
  return tree;
}

function projectTask(view, revision) {
  const ownerId = textOf(view.ownerId) || null;
  const ownerName = textOf(view.ownerName) || null;
  return {
    id: textOf(view.id),
    subject: textOf(view.subject),
    status: textOf(view.status) || 'unknown',
    owner: ownerName || ownerId,
    ownerId,
    ownerName,
    blockedBy: Array.isArray(view.blockedBy) ? view.blockedBy.map((item) => String(item)) : [],
    revision,
    description: textOf(view.description),
    ready: typeof view.ready === 'boolean' ? view.ready : null,
    writeScopes: Array.isArray(view.writeScopes) ? view.writeScopes.map((item) => String(item)) : [],
    writeScopeWarnings: Array.isArray(view.writeScopeWarnings) ? view.writeScopeWarnings.map((item) => String(item)) : []
  };
}

/**
 * 合并多个代理读到的任务板：按 id 去重，同一条取更高的 revision（并列取先到的）。
 * `Map` 的插入序保证结果沿用宿主 `listTasks` 的创建序。
 * @param {Map<string, object>} byId 合并目标
 * @param {Array<object>} views 一个代理读到的任务
 */
function mergeTasks(byId, views) {
  if (!Array.isArray(views)) return;
  for (const view of views) {
    if (!view || typeof view !== 'object') continue;
    const id = textOf(view.id);
    if (!id) continue;
    const revisionNumber = Number(view.revision);
    const revision = Number.isFinite(revisionNumber) ? Math.trunc(revisionNumber) : 0;
    const existing = byId.get(id);
    if (existing && existing.revision > revision) continue;
    byId.set(id, projectTask(view, revision));
  }
}

/**
 * 采集编队快照（只读）。任何一步失败只降级，不抛错。
 * @param {object} ctx Cordis 插件上下文
 * @param {{maxAgents?: number, maxLineageLookups?: number, signal?: AbortSignal}} [options] 采集参数
 * @returns {Promise<{supported: boolean, agents: Array<object>, tasks: Array<object>, tree: Array<object>, reasons: Array<object>}>}
 */
export async function collectFleet(ctx, options = {}) {
  const reasons = [];
  const maxAgents = clampInt(options && options.maxAgents, DEFAULT_MAX_AGENTS, 1, MAX_AGENTS_LIMIT);
  const maxLineageLookups = clampInt(
    options && options.maxLineageLookups,
    DEFAULT_MAX_LINEAGE_LOOKUPS,
    0,
    MAX_LINEAGE_LOOKUPS_LIMIT
  );
  const signal = options && options.signal;

  const agentsService = resolveService(ctx, 'agents');
  if (!agentsService || typeof agentsService.list !== 'function') {
    pushReason(
      reasons,
      'AGENTS_SERVICE_MISSING',
      'agents',
      '宿主机没有 agents 服务：列不出在线代理。这是服务不可用，不是「没有编队」'
    );
    return { supported: false, agents: [], tasks: [], tree: [], reasons };
  }

  let listed;
  try {
    listed = agentsService.list();
  } catch (error) {
    pushReason(reasons, 'AGENTS_LIST_FAILED', 'agents', `agents.list() 读取失败：${errorText(error)}`);
    return { supported: false, agents: [], tasks: [], tree: [], reasons };
  }

  const liveAgents = (Array.isArray(listed) ? listed : [])
    .filter((agent) => agent && (textOf(agent.id) || readSession(agent)));
  const selected = liveAgents.slice(0, maxAgents);
  if (liveAgents.length > selected.length) {
    pushReason(
      reasons,
      'AGENTS_TRUNCATED',
      'agents',
      `在线代理共 ${liveAgents.length} 个，本轮只统计前 ${maxAgents} 个；编号靠后的代理未纳入`
    );
  }

  const presets = resolveService(ctx, 'agentPresets');
  if (!presets || typeof presets.presetForSession !== 'function') {
    pushReason(
      reasons,
      'AGENT_PRESETS_MISSING',
      'agents',
      '宿主机没有 agentPresets 服务：代理预设字段为 null（不是「没有预设」）'
    );
  }
  const subagents = resolveService(ctx, 'subagents');
  if (!subagents || typeof subagents.namesOf !== 'function') {
    pushReason(
      reasons,
      'AGENT_NAMES_MISSING',
      'agents',
      '宿主机没有 subagents.namesOf：代理名显示为 null（不是「这个代理没有名字」）'
    );
  }

  const agents = selected.map((agent) => describeAgent(agent, { presets, subagents }));
  await attachLineage(ctx, agents, reasons, { maxLineageLookups, signal });
  const tree = buildTree(agents, reasons);

  let supported = true;
  let tasks = [];
  const teamsService = resolveService(ctx, 'agentTeams');
  const hasTeams = Boolean(teamsService && typeof teamsService.listTasks === 'function');
  if (!hasTeams) {
    supported = false;
    pushReason(
      reasons,
      'AGENT_TEAMS_MISSING',
      'tasks',
      '宿主机没有可用的 agentTeams 服务（或被禁用）：团队任务板不可读。这是服务不可用，不是「没有任务」'
    );
  } else if (agents.length > 0) {
    const byId = new Map();
    let enabled = 0;
    let enabledUnknown = 0;
    let queried = 0;
    for (const agent of selected) {
      if (signal && signal.aborted) break;
      if (typeof teamsService.isEnabled === 'function') {
        const flag = attempt(() => teamsService.isEnabled(agent), null);
        if (flag === true) enabled += 1;
        else if (flag !== false) enabledUnknown += 1;
      } else {
        enabledUnknown += 1;
      }
      // 非团队成员会抛错：单个代理失败按「读不到」跳过，不中断整次采集
      try {
        const views = await teamsService.listTasks(agent);
        queried += 1;
        mergeTasks(byId, views);
      } catch {
        // 忽略：该代理不是团队成员，或者任务板此刻不可读
      }
    }
    tasks = [...byId.values()];
    if (queried > 0) {
      supported = true;
    } else if (enabled === 0 && enabledUnknown === 0) {
      supported = false;
      pushReason(
        reasons,
        'AGENT_TEAMS_DISABLED',
        'tasks',
        '在线代理所属的代理团队都处于关闭状态：团队任务板不可读。这是被禁用，不是「没有任务」'
      );
    } else if (enabled === 0) {
      supported = false;
      pushReason(
        reasons,
        'AGENT_TEAMS_UNVERIFIED',
        'tasks',
        'agentTeams.isEnabled 与 listTasks 都没有成功返回：任务板可用性未核实，按不可用显示'
      );
    } else {
      supported = false;
      pushReason(
        reasons,
        'AGENT_TASKS_UNREADABLE',
        'tasks',
        '代理团队已启用，但 listTasks 对每个在线代理都失败：团队任务板不可读'
      );
    }
  }
  // 没有在线代理时没有查询者，任务板无从读取；服务本身可用，按「没有编队」展示。

  return { supported, agents, tasks, tree, reasons };
}

/**
 * 编队计数：代理总数 / 运行中 / 阻塞 / 无主，外加任务状态分布与树根数。
 * 只认结构，不认文案：代理状态只认 `running` / `idle`，其余计入 `unknown`。
 * 阻塞：未完成且宿主判定 `ready === false`，或（宿主没给 ready 时）依赖里还有未完成项。
 * 无主：未完成且没有负责人。
 * @param {object} snapshot collectFleet 的返回值
 */
export function summarizeFleet(snapshot) {
  const source = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const agents = Array.isArray(source.agents) ? source.agents : [];
  const tasks = Array.isArray(source.tasks) ? source.tasks : [];
  const tree = Array.isArray(source.tree) ? source.tree : [];
  const counts = {
    supported: source.supported === true,
    agents: agents.length,
    running: 0,
    idle: 0,
    unknown: 0,
    tasks: tasks.length,
    pending: 0,
    inProgress: 0,
    completed: 0,
    other: 0,
    blocked: 0,
    unowned: 0,
    roots: tree.length
  };

  for (const agent of agents) {
    const status = agent && typeof agent === 'object' ? agent.status : 'unknown';
    if (status === 'running') counts.running += 1;
    else if (status === 'idle') counts.idle += 1;
    else counts.unknown += 1;
  }

  const statusById = new Map();
  for (const task of tasks) {
    const id = task && typeof task === 'object' ? textOf(task.id) : '';
    if (id) statusById.set(id, textOf(task.status) || 'unknown');
  }

  for (const task of tasks) {
    if (!task || typeof task !== 'object') continue;
    const status = textOf(task.status) || 'unknown';
    if (status === 'pending') counts.pending += 1;
    else if (status === 'in_progress') counts.inProgress += 1;
    else if (status === 'completed') counts.completed += 1;
    else counts.other += 1;
    if (status === 'completed' || status === 'deleted') continue;
    const blockedBy = Array.isArray(task.blockedBy) ? task.blockedBy.map((item) => String(item)) : [];
    const unresolved = blockedBy.filter((id) => statusById.get(id) !== 'completed');
    if (task.ready === false || (task.ready !== true && unresolved.length > 0)) counts.blocked += 1;
    if (!textOf(task.ownerId) && !textOf(task.ownerName) && !textOf(task.owner)) counts.unowned += 1;
  }
  return counts;
}

/**
 * 供 `fleet.snapshot` 控制台操作直接返回的完整载荷：快照 + 汇总 + 采集时间。
 * @param {object} ctx Cordis 插件上下文
 * @param {object} [options] 同 collectFleet
 */
export async function collectFleetSnapshot(ctx, options = {}) {
  const snapshot = await collectFleet(ctx, options);
  return {
    ...snapshot,
    summary: summarizeFleet(snapshot),
    collectedAt: Date.now()
  };
}
