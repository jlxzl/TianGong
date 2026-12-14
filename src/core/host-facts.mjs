/**
 * 天工（TianGong）宿主事实层：与宿主解耦的纯判定常量与事实读取注册表
 *
 * 职责边界：
 * 1. 纯判定：Swarm 系统角色 / 审查员 / 定时自动化与会话来源判定、内置子代理名单；零依赖、不读文件系统
 * 2. 事实读取注册表：宿主入口在模块初始化时注册提供者，按统一接口读取会话层级、Swarm 子成员、
 *    额度采样、末次上下文代、宿主数据根、运行中会话与全局会话摘要
 * 3. 便捷包装：在包装层统一兜底「未注册提供者 / 提供者异常」，调用方永远拿到安全默认而不是异常（Fail-Open）
 *
 * 本模块只依赖 JavaScript 语言内置能力，任何宿主实现都从这里取事实，不反向依赖具体宿主的数据库访问层。
 */

export const BUILTIN_SUBAGENT_NAMES = Object.freeze(new Set([
  'research',
  'browser',
  'self',
  'image-generator'
]));

export const MONITOR_NAME_REGEX = /^(?:swarm[-_])?monitor(?:[-_]?\d+)?$/i;

export const NARRATOR_NAME_REGEX = /^(?:swarm[-_])?narrator(?:[-_]?\d+)?$/i;

const AUTOMATION_SOURCE_REGEX = /(?:^|[^a-z])(?:automation|scheduled|schedule|cron)(?:$|[^a-z])/i;
const AUTOMATION_EXACT_TAGS = Object.freeze(new Set([
  'automation',
  'scheduled',
  'scheduled-automation',
  'schedule',
  'cron'
]));

export function isAutomationSourceString(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return false;
  return AUTOMATION_SOURCE_REGEX.test(clean);
}

/**
 * 判定单个标签文本是否属于定时自动化标签（已做 trim 与大小写归一）
 */
export function isAutomationTagText(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  if (!clean) return false;
  return AUTOMATION_EXACT_TAGS.has(clean);
}

export function hasAutomationTag(tags) {
  if (!Array.isArray(tags) || tags.length === 0) return false;
  for (const tag of tags) {
    if (isAutomationTagText(tag)) return true;
  }
  return false;
}

export function isAutomationHookPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.isAutomation === true || payload.isScheduledAutomation === true) return true;
  for (const field of ['source', 'conversationSource', 'triggerSource', 'origin']) {
    if (isAutomationSourceString(payload[field])) return true;
  }
  if (hasAutomationTag(payload.tags)) return true;
  if (hasAutomationTag(payload.metadata?.tags)) return true;
  if (hasAutomationTag(payload.annotations?.tags)) return true;
  return false;
}

/**
 * 判定 Swarm 成员名是否属于官方系统观察角色（monitor 看门狗 / narrator 叙事观察员）
 */
export function isSwarmSystemRoleName(agentName) {
  const name = String(agentName || '').trim();
  if (!name) return false;
  return MONITOR_NAME_REGEX.test(name) || NARRATOR_NAME_REGEX.test(name);
}

const FIXER_WORKER_NAME_REGEX = /(?:^|[-_])fix(?:er)?(?:$|[-_\d])/i;
export const REVIEW_WORKER_NAME_REGEX = /(?:^|[-_])(?:reviewer|auditor)(?:$|[-_\d])|(?:^|[-_])audit(?:[-_]?\d+)?$/i;
const REVIEW_WORD_NAME_REGEX = /(?:^|[-_])review(?:$|[-_\d])/i;
const REVIEW_IMPL_QUALIFIER_REGEX = /(?:^|[-_])(?:page|panel|form|view|ui|impl|cli|writer|component|modal|drawer)(?:$|[-_\d])/i;

/**
 * 统一判定 Swarm 成员名称是否属于独立审查/终审员（先排除 fix/fixer，防 preview-panel / review-ui-page / review-fixer 误判，兼容 review-core）
 */
export function isReviewWorkerName(agentName) {
  const name = String(agentName || '').trim();
  if (!name) return false;
  if (FIXER_WORKER_NAME_REGEX.test(name)) return false;
  if (REVIEW_WORKER_NAME_REGEX.test(name)) return true;
  if (REVIEW_WORD_NAME_REGEX.test(name)) {
    return !REVIEW_IMPL_QUALIFIER_REGEX.test(name);
  }
  return false;
}

/**
 * 未知宿主事实的安全默认：把会话视作无父链、无子成员的顶层普通会话
 * 与数据库读取层在库缺失时返回的兜底结构保持一致，保证上层判定不走错分支
 */
export function emptyHostHierarchy(conversationId) {
  return {
    self: {
      conversationId: String(conversationId || ''),
      agentName: '',
      parentConversationId: '',
      forkParentConversationId: '',
      isForked: false,
      rootConversationId: String(conversationId || ''),
      isChild: false,
      kind: 'root',
      isMonitor: false,
      isNarrator: false,
      isReadOnlyOrSandboxed: false,
      source: '',
      isAutomation: false
    },
    ancestors: [],
    allSwarmWorkers: [],
    activeSwarmWorkers: [],
    activeNonMonitorSwarmWorkers: [],
    allSubagents: [],
    activeSubagents: [],
    hasActiveMultiAgent: false,
    treeHasActiveSwarm: false
  };
}

/**
 * 未知宿主事实的安全默认：没有派出的 Swarm 成员
 */
export function emptyHostSwarmChildren() {
  return {
    allWorkers: [],
    runningNonMonitorWorkers: [],
    hasNonMonitorWorker: false,
    hasReviewForLatestBatch: false,
    latestNonMonitorId: ''
  };
}

/**
 * 未知宿主事实的安全默认：额度采样不可用、无任何生效的个人 API Key
 */
export function emptyHostQuota() {
  return {
    available: false,
    path: '',
    accountEmail: '',
    fiveHour: null,
    weekly: null,
    byok: { active: false, detected: false, source: '', updatedAt: 0 }
  };
}

/**
 * 由会话层级事实解析 `swarm(action: "model", name?)` 的目标会话 ID 与真实 agentName
 * - 未传 name 或 name === "coordinator" -> 返回当前调用方自身（含真实 agentName，防 monitor 省略 name 绕过）
 * - worker 显式传入自身名字 -> 返回自身会话 ID
 * - 否则在整棵存活 Swarm 后代树（含二级 helper）中按 agent_name 查找匹配项
 */
export function resolveSwarmTargetMemberFromHierarchy(callerConversationId, memberName, hierarchy) {
  const self = hierarchy?.self || {};
  const aliveWorkers = Array.isArray(hierarchy?.activeSwarmWorkers) ? hierarchy.activeSwarmWorkers : [];
  const name = String(memberName || '').trim();
  const lower = name.toLowerCase();

  if (!name || lower === 'coordinator') {
    return {
      conversationId: callerConversationId || null,
      agentName: self.agentName || 'coordinator',
      isSelf: true
    };
  }

  if (self.agentName && self.agentName.toLowerCase() === lower) {
    return {
      conversationId: callerConversationId || null,
      agentName: self.agentName,
      isSelf: true
    };
  }

  const aliveMatch = aliveWorkers.find((w) => !w.killed && String(w.agentName || '').toLowerCase() === lower);
  return {
    conversationId: aliveMatch ? aliveMatch.conversationId : null,
    agentName: aliveMatch ? aliveMatch.agentName : name,
    isSelf: false
  };
}

/**
 * 宿主事实提供者注册表
 *
 * 提供者接口（全部为可选实现，缺失即按安全默认处理）：
 * - getHierarchy(conversationId, opts)
 * - getSwarmChildren(conversationId, opts)
 * - readQuotaSamples(opts)
 * - readLatestGeneration(conversationId, opts)
 * - getHostRoot(opts)
 * - hasRunningConversations(opts)
 * - readConversationSummaries(opts)
 */
let hostFactsProvider = null;

/**
 * 注册宿主事实提供者，返回恢复旧值的 disposer（重复调用幂等）
 */
export function setHostFactsProvider(provider) {
  const previous = hostFactsProvider;
  const next = provider && typeof provider === 'object' ? provider : null;
  hostFactsProvider = next;
  let disposed = false;
  return function disposeHostFactsProvider() {
    if (disposed) return;
    disposed = true;
    if (hostFactsProvider === next) hostFactsProvider = previous;
  };
}

export function getHostFactsProvider() {
  return hostFactsProvider;
}

/**
 * 调用提供者方法：未注册、方法缺失、返回 undefined 或抛异常时一律返回安全默认
 */
function readHostFact(methodName, args, fallback) {
  const provider = hostFactsProvider;
  if (!provider || typeof provider[methodName] !== 'function') return fallback;
  try {
    const value = provider[methodName](...args);
    return value === undefined ? fallback : value;
  } catch {
    return fallback;
  }
}

export function hostHierarchy(conversationId, opts) {
  const value = readHostFact('getHierarchy', [conversationId, opts], null);
  return value && typeof value === 'object' ? value : null;
}

export function hostSwarmChildren(conversationId, opts) {
  const value = readHostFact('getSwarmChildren', [conversationId, opts], null);
  return value && typeof value === 'object' ? value : emptyHostSwarmChildren();
}

export function hostQuotaSamples(opts) {
  const value = readHostFact('readQuotaSamples', [opts], null);
  return value && typeof value === 'object' ? value : null;
}

export function hostLatestGeneration(conversationId, opts) {
  const value = readHostFact('readLatestGeneration', [conversationId, opts], null);
  return value && typeof value === 'object' ? value : null;
}

export function hostRoot(opts) {
  const value = readHostFact('getHostRoot', [opts], '');
  return typeof value === 'string' ? value : '';
}

export function hostHasRunning(opts) {
  return readHostFact('hasRunningConversations', [opts], false) === true;
}

export function hostConversationSummaries(opts) {
  const value = readHostFact('readConversationSummaries', [opts], null);
  return Array.isArray(value) ? value : [];
}
