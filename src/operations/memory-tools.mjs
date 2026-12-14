/**
 * 天工（TianGong）即时记忆工具共享操作层
 *
 * 这里同时给出两个宿主需要的全部内容，且只有这一份实现：
 * - MEMORY_TOOL_SPECS：工具名、标题、描述、JSON Schema 入参与 run 执行函数（不依赖 MCP SDK、不依赖 zod）
 * - 结果文本格式化与开关门控：Antigravity 的 MCP 适配层与 DSH 宿主原生工具共用
 *
 * run(args, { dataDir }) 返回：
 * - 成功：{ ok: true, text, structured }
 * - 失败：{ ok: false, text, structured }（structured 供 MCP 的 structuredContent 与 DSH 的输出契约使用）
 * text 与 src/mcp/server.mjs 重构前的输出逐字一致；调用方必须传入独立 dataDir，禁止落到本机真实插件数据目录。
 */

import { MEMORY_TYPES } from '../core/evolution-contract.mjs';
import { memoryReviewHint } from '../core/memory-delivery-format.mjs';
import {
  forgetMemory,
  getMemories,
  saveMemory,
  searchMemoryEntries,
  updateMemory
} from '../core/memory-service.mjs';
import { redactCredentialText, redactCredentialsDeep } from '../core/privacy-redact.mjs';
import { loadSettings } from '../core/settings.mjs';

export const MEMORY_TOOLS_DISABLED_MESSAGE = '记忆未保存：天工即时记忆当前未开启（天工面板「主动演进」中的自动记忆开关）。';

export const SCOPE_LABELS = Object.freeze({
  project_private: '项目记忆',
  project_shared: '仓库共享经验',
  global: '全局记忆',
  stack: '技术栈记忆'
});

/**
 * 即时记忆开关门控：总开关、额度守护与主动演进均开启且自动记忆未被关闭时放行
 * 返回 MCP 形状的 { allowed, response }，共享层再由 toRunResult 转成中性结果
 */
export function checkMemoryToolsEnabled(dataDir) {
  const settings = loadSettings({ dataDir });
  const evolution = settings?.modules?.quotaGuard?.evolution;
  const allowed = Boolean(
    settings?.enabled !== false &&
    settings?.modules?.quotaGuard?.enabled !== false &&
    evolution?.enabled !== false &&
    evolution?.instantMemoryEnabled !== false
  );
  return allowed
    ? { allowed: true, response: null }
    : {
        allowed: false,
        response: {
          isError: true,
          content: [{ type: 'text', text: MEMORY_TOOLS_DISABLED_MESSAGE }],
          structuredContent: { ok: false, code: 'MEMORY_DISABLED' }
        }
      };
}

export function memoryErrorResult(res, prefix = '记忆未保存') {
  const message = res?.message || '操作失败';
  return {
    isError: true,
    content: [{ type: 'text', text: `${prefix}：${message}` }],
    structuredContent: { ok: false, code: res?.code || 'ERROR', message, ...(res?.field ? { field: res.field } : {}) }
  };
}

function formatSimilarLines(similar) {
  if (!Array.isArray(similar) || similar.length === 0) return [];
  return similar.map((s) => `- ${s.relation === 'duplicate' ? '疑似重复' : '相关（可能冲突）'}：#${s.id} [${s.memoryType}] ${s.title}（相似度 ${s.score}）`);
}

/**
 * 格式化 memory_save 结果（成功文本以「记忆已保存」开头，供兜底补记识别本轮已记下）
 */
export function formatMemorySaveResult(res) {
  const lines = [];
  if (res.governance === 'inbox') {
    lines.push(`记忆已保存为待批提案 #${res.proposalId}（${SCOPE_LABELS[res.scope] || res.scope}，用户在天工面板收件箱批准后生效）`);
  } else {
    lines.push(`记忆已保存：项目记忆 #${res.id}（${res.action === 'update' ? '同名记忆已按新内容修订' : '当场生效'}，可在天工面板撤销）`);
    if (res.filePath) lines.push(`文件：${res.filePath}`);
    if (Array.isArray(res.superseded) && res.superseded.length > 0) {
      lines.push(`已取代：${res.superseded.map((id) => `#${id}`).join('、')}`);
    }
  }
  const similar = formatSimilarLines(res.similar);
  if (similar.length > 0) {
    lines.push('相似记忆（确认是否应改用 memory_update 修订或在 supersedes 里取代）：', ...similar);
  }
  for (const w of res.warnings || []) lines.push(`注意：${w}`);
  return lines.join('\n');
}

/**
 * 格式化 memory_get 结果
 */
export function formatMemoryGetResult(res) {
  res = redactCredentialsDeep(res).value;
  const blocks = [];
  for (const m of res.items || []) {
    const head = `#${m.id} [${m.memoryType}] ${memoryReviewHint(m)}${m.title}（${SCOPE_LABELS[m.scope] || m.scope}${m.hosts?.length ? `，宿主：${m.hosts.join('、')}` : ''}${m.sourceType === 'external' ? '，外部导入只读' : ''}${m.status !== 'active' ? `，状态：${m.status}` : ''}）`;
    const lines = [head];
    if (m.description) lines.push(`摘要：${m.description}`);
    lines.push(m.body);
    if (m.why) lines.push(`为什么：${m.why}`);
    if (m.howToApply) lines.push(`适用条件：${m.howToApply}`);
    if (m.filePath) lines.push(`文件：${m.filePath}`);
    blocks.push(lines.join('\n'));
  }
  if (Array.isArray(res.missing) && res.missing.length > 0) {
    blocks.push(`未找到：${res.missing.map((id) => `#${id}`).join('、')}`);
  }
  return blocks.join('\n\n') || '未找到任何记忆';
}

/**
 * 格式化 memory_search 结果
 */
export function formatMemorySearchResult(res, query) {
  res = redactCredentialsDeep(res).value;
  query = redactCredentialText(query);
  const items = res.items || [];
  if (items.length === 0) return `未检索到与「${query}」相关的记忆`;
  const lines = [`检索到 ${items.length} 条记忆${res.degradedLike ? '（短关键词按子串匹配）' : ''}，用 memory_get 取全文：`];
  for (const m of items) {
    lines.push(`- #${m.id} [${m.memoryType}] ${memoryReviewHint(m)}${m.title}（${SCOPE_LABELS[m.scope] || m.scope}${m.sourceType === 'external' ? '，外部' : ''}）— ${m.snippet || m.howToApply || ''}`);
  }
  return lines.join('\n');
}

/**
 * 把 MCP 形状的结果（content / structuredContent / isError）转成中性结果，避免第二套文案
 */
function toRunResult(mcpResult) {
  const text = Array.isArray(mcpResult?.content) ? String(mcpResult.content[0]?.text ?? '') : '';
  return { ok: false, text, structured: mcpResult?.structuredContent };
}

function successResult(text, structured) {
  return { ok: true, text, structured };
}

function requireDataDir(dataDir) {
  if (typeof dataDir !== 'string' || dataDir.length === 0) {
    throw new Error('记忆工具运行必须提供独立 dataDir');
  }
}

// 情境提醒条件：与 MCP 重构前的 z.strictObject 等价（additionalProperties: false 保证未知分组被拒收）
const TRIGGERS_PARAMETERS = Object.freeze({
  type: 'object',
  properties: {
    errorCategories: { type: 'array', items: { type: 'string' } },
    commands: { type: 'array', items: { type: 'string' } },
    paths: { type: 'array', items: { type: 'string' } },
    keywords: { type: 'array', items: { type: 'string' } },
    behaviors: { type: 'array', items: { type: 'string' } }
  },
  additionalProperties: false,
  description: '情境提醒条件：errorCategories 报错类别（如 pwsh_parser_error）、commands 命令模式（按词连续匹配，* 代表任意一个词）、paths 路径 glob、keywords 关键词、behaviors 行为条件（answer_before_act：用户提问后还没回答就编辑或执行改动类命令）。修订时只替换传入的类别'
});

const MEMORY_TYPE_ENUM = Object.freeze({
  type: 'string',
  enum: Object.freeze([...MEMORY_TYPES])
});

/**
 * 五个即时记忆工具的中性契约：JSON Schema 入参 + run 执行函数
 * 描述、默认值、字段顺序与必填项与 src/mcp/server.mjs 重构前逐字一致。
 */
export const MEMORY_TOOL_SPECS = Object.freeze([
  Object.freeze({
    name: 'memory_save',
    title: '记下一条记忆',
    description: '当场记下值得长期记住的内容：用户纠正或确认的做法、用户情况与偏好、项目决策与约束、外部资源指针、避坑经验。先 memory_search 查重，同名会被修订，矛盾时用 supersedes 取代旧条。scope：project（默认，当前工作区，当场生效）、global（跨项目，待用户批准）、repo（协作者都会踩的仓库坑，待批准）。feedback 与 project 必须写 why 与 howToApply；相对日期写成绝对日期；不记密钥、仓库或规则里已有的内容、只与本次会话有关的内容。',
    parameters: {
      type: 'object',
      properties: {
        type: MEMORY_TYPE_ENUM,
        title: { type: 'string' },
        body: { type: 'string' },
        why: { type: 'string' },
        howToApply: { type: 'string' },
        scope: { type: 'string', enum: ['project', 'global', 'repo'] },
        workspaceRoot: { type: 'string', description: '当前工作区绝对路径（project 与 repo 必填）' },
        description: { type: 'string' },
        hosts: { type: 'array', items: { type: 'string' }, description: '宿主专属写法时标注，如 antigravity' },
        triggers: TRIGGERS_PARAMETERS,
        supersedes: { type: 'array', items: { type: 'integer' } }
      },
      required: ['type', 'title', 'body'],
      additionalProperties: false
    },
    run(args, { dataDir, tiangongHome } = {}) {
      requireDataDir(dataDir);
      const gate = checkMemoryToolsEnabled(dataDir);
      if (!gate.allowed) return toRunResult(gate.response);
      const res = saveMemory(args, { dataDir, tiangongHome, actor: 'model', source: 'memory_save' });
      if (!res.ok) return toRunResult(memoryErrorResult(res));
      return successResult(formatMemorySaveResult(res), res);
    }
  }),
  Object.freeze({
    name: 'memory_update',
    title: '修订一条记忆',
    description: '使用即修订：用到记忆时发现不对、过时或不适用，当场修订并写明原因。项目记忆当场生效（可撤销），全局记忆与仓库共享经验生成待批提案。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'integer' },
        reason: { type: 'string' },
        title: { type: 'string' },
        body: { type: 'string' },
        why: { type: 'string' },
        howToApply: { type: 'string' },
        description: { type: 'string' },
        type: MEMORY_TYPE_ENUM,
        hosts: { type: 'array', items: { type: 'string' } },
        triggers: TRIGGERS_PARAMETERS
      },
      required: ['id', 'reason'],
      additionalProperties: false
    },
    run(args, { dataDir, tiangongHome } = {}) {
      requireDataDir(dataDir);
      const gate = checkMemoryToolsEnabled(dataDir);
      if (!gate.allowed) return toRunResult(gate.response);
      const res = updateMemory(args, { dataDir, tiangongHome, actor: 'model', source: 'memory_update' });
      if (!res.ok) return toRunResult(memoryErrorResult(res, '记忆未修订'));
      return successResult(`记忆已修订：${res.message}`, res);
    }
  }),
  Object.freeze({
    name: 'memory_forget',
    title: '删除一条记忆',
    description: '删除已不成立的记忆并写明原因。项目记忆当场删除（修订历史保留原文，可撤销），全局记忆与仓库共享经验生成待批提案。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'integer' },
        reason: { type: 'string' }
      },
      required: ['id', 'reason'],
      additionalProperties: false
    },
    run(args, { dataDir, tiangongHome } = {}) {
      requireDataDir(dataDir);
      const gate = checkMemoryToolsEnabled(dataDir);
      if (!gate.allowed) return toRunResult(gate.response);
      const res = forgetMemory(args, { dataDir, tiangongHome, actor: 'model', source: 'memory_forget' });
      if (!res.ok) return toRunResult(memoryErrorResult(res, '记忆未删除'));
      return successResult(`记忆已删除：${res.message}`, res);
    }
  }),
  Object.freeze({
    name: 'memory_get',
    title: '读取记忆全文',
    description: '按编号读取记忆全文（开局索引与检索结果里的 #编号，一次最多 10 条）。用到时发现不对、过时或不适用，当场用 memory_update 或 memory_forget 修订。',
    parameters: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'integer' }, minItems: 1, maxItems: 10 }
      },
      required: ['ids'],
      additionalProperties: false
    },
    run(args, { dataDir, tiangongHome } = {}) {
      requireDataDir(dataDir);
      const gate = checkMemoryToolsEnabled(dataDir);
      if (!gate.allowed) return toRunResult(gate.response);
      const res = getMemories(args, { dataDir, tiangongHome });
      if (!res.ok) return toRunResult(memoryErrorResult(res, '记忆读取失败'));
      return successResult(formatMemoryGetResult(res), res);
    }
  }),
  Object.freeze({
    name: 'memory_search',
    title: '检索记忆',
    description: '按关键词检索天工记忆（中英文子串，含已导入的外部记忆），返回编号、类型、标题与片段；写入前先查重。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        workspaceRoot: { type: 'string' },
        type: MEMORY_TYPE_ENUM,
        limit: { type: 'integer', minimum: 1, maximum: 20 }
      },
      required: ['query'],
      additionalProperties: false
    },
    run(args, { dataDir, tiangongHome } = {}) {
      requireDataDir(dataDir);
      const gate = checkMemoryToolsEnabled(dataDir);
      if (!gate.allowed) return toRunResult(gate.response);
      const res = searchMemoryEntries(args, { dataDir, tiangongHome });
      if (!res.ok) return toRunResult(memoryErrorResult(res, '记忆检索失败'));
      return successResult(formatMemorySearchResult(res, args.query), res);
    }
  })
]);
