/**
 * DSH → 守卫判定所需的规范化事实。
 *
 * 天工的守卫判定（src/modules/quota-guard/**）按 Antigravity 的 hook 载荷编写：
 * 工具名、参数键与执行序号都是 AG 的形态。本模块把 DSH 的工具调用、会话状态与
 * 层级翻译成同一套字段，让同一批判定逻辑在 DSH 上直接复用，而不改判定本身。
 */

import { readSessionFacts, readSessionHierarchy } from './session-facts.mjs';

const DSH_SHELL_TOOLS = new Set(['pwsh', 'bash', 'shell', 'terminal_send', 'terminal_write']);
const DSH_EDIT_TOOLS = new Set(['edit', 'write', 'apply_patch', 'str_replace_editor']);
const DSH_DELEGATE_TOOLS = new Set(['subagent', 'subagent_fork', 'workflow']);
const DSH_TEAM_TOOLS = new Set(['team_task_create', 'team_task_update', 'team_task_list', 'team_task_get']);

function textOf(content) {
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function firstString(args, keys) {
  for (const key of keys) {
    const value = args && args[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

/** 最近一条用户输入（守卫用它识别逃生口与行为条件）。 */
export function latestUserInput(session) {
  try {
    const messages = session && typeof session.deriveMessages === 'function' ? session.deriveMessages() : [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const message = messages[i];
      if (message && message.role === 'user') {
        const text = textOf(message.content);
        if (text) return text;
      }
    }
  } catch {
    // 派生失败时按无输入处理
  }
  return '';
}

/**
 * DSH 工具调用 → AG 守卫认识的工具名与参数键。
 * 未识别的工具原样透传（守卫会按未知工具放行）。
 */
export function normalizeToolCallForGuards(name, args) {
  const tool = String(name || '');
  const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  if (DSH_SHELL_TOOLS.has(tool)) {
    return { name: 'run_command', args: { ...input, Command: firstString(input, ['command', 'commandText', 'cmd', 'input']) } };
  }
  if (DSH_EDIT_TOOLS.has(tool)) {
    const target = firstString(input, ['path', 'file_path', 'TargetFile', 'filePath']);
    const patchText = firstString(input, ['input', 'patch', 'new_string', 'content']);
    return {
      name: 'edit_file',
      args: {
        ...input,
        TargetFile: target,
        CodeEdit: patchText,
        CodeContent: patchText
      }
    };
  }
  if (DSH_DELEGATE_TOOLS.has(tool)) {
    const typeName = firstString(input, ['type', 'name', 'agentType', 'preset']);
    const prompt = firstString(input, ['prompt', 'task', 'objective', 'instructions']);
    return {
      name: 'invoke_subagent',
      args: { ...input, TypeName: typeName, Prompt: prompt, Role: typeName, Model: firstString(input, ['model']) }
    };
  }
  if (DSH_TEAM_TOOLS.has(tool)) {
    return {
      name: 'swarm',
      args: {
        ...input,
        action: tool === 'team_task_create' ? 'add' : 'update',
        name: firstString(input, ['owner', 'subject']),
        brief: firstString(input, ['description', 'instruction', 'brief'])
      }
    };
  }
  return { name: tool, args: input };
}

function workspaceOf(session) {
  try {
    return String(session?.header?.cwd || '');
  } catch {
    return '';
  }
}

/**
 * 构造 PreInvocation 载荷（对应 AG 的首轮 / 每步调用前）。
 */
export function buildPreInvocationPayload(ctx, session, options = {}) {
  const hierarchy = readSessionHierarchy(ctx, session?.id);
  const facts = readSessionFacts(session);
  const cwd = workspaceOf(session);
  return {
    hookEventName: 'PreInvocation',
    conversationId: String(session?.id || ''),
    rootConversationId: hierarchy.rootId,
    workspacePaths: cwd ? [cwd] : [],
    workspaceRoot: cwd,
    cwd,
    lastUserInput: String(options.lastUserInput || ''),
    invocationNum: Math.max(0, Number(options.step || 1) - 1),
    initialNumSteps: Number(options.turn || 1) === 1 && Number(options.step || 1) === 1 ? 1 : 30,
    executionNum: 0,
    modelName: facts.latestModel,
    transcriptPath: String(options.transcriptPath || '')
  };
}

/** 构造 PreToolUse 载荷（对应 AG 的工具执行前）。 */
export function buildPreToolUsePayload(ctx, exec, session, options = {}) {
  const normalized = normalizeToolCallForGuards(exec?.name, exec?.arguments);
  const hierarchy = readSessionHierarchy(ctx, session?.id);
  const cwd = workspaceOf(session);
  return {
    hookEventName: 'PreToolUse',
    conversationId: String(session?.id || ''),
    rootConversationId: hierarchy.rootId,
    workspacePaths: cwd ? [cwd] : [],
    workspaceRoot: cwd,
    cwd,
    lastUserInput: typeof options.lastUserInput === 'string' ? options.lastUserInput : latestUserInput(session),
    invocationNum: 1,
    executionNum: 0,
    toolCall: {
      name: normalized.name,
      args: normalized.args,
      id: String(exec?.callId || '')
    }
  };
}

/** 构造 Stop 载荷（对应 AG 的收尾前检查）。 */
export function buildStopPayload(ctx, agent, session, options = {}) {
  const hierarchy = readSessionHierarchy(ctx, session?.id);
  const cwd = workspaceOf(session);
  return {
    hookEventName: 'Stop',
    conversationId: String(session?.id || ''),
    rootConversationId: hierarchy.rootId,
    workspacePaths: cwd ? [cwd] : [],
    workspaceRoot: cwd,
    cwd,
    lastUserInput: typeof options.lastUserInput === 'string' ? options.lastUserInput : latestUserInput(session),
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: options.fullyIdle !== false,
    continuationActive: Boolean(options.continuationActive),
    executionNum: 0,
    transcriptPath: String(options.transcriptPath || '')
  };
}
