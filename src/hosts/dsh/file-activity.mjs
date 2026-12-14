/**
 * DSH 文件与命令活动（验收表 C05 的只读部分）。
 *
 * 数据只来自会话事件：`tool/call` 给工具名、参数与 `callId`，`tool/result` 按 `callId`
 * 回配成败、错误文本与退出码。已核实的字段（同 `evolution.mjs` / `transcript.mjs` 的真实会话读取）：
 * - `tool/call.data`：`name`、`arguments`（对象或 JSON 字符串）、`callId`；
 * - `tool/result.data`：`callId`、`error`（对象或字符串）、`isError`、`message.content` / `content`（文本块数组）。
 * 未核实字段一律不猜：结果文本只读 `message.content` 与 `content`，没有官方字段就不展示。
 *
 * 三条硬约束：
 * 1. 只读：绝不读文件内容、绝不列目录；路径与命令全部来自事件参数；
 * 2. 不隐藏越界路径：不在会话工作区（`session.header.cwd`）内的编辑仍保留，标 `outsideWorkspace`，
 *    界面只显示路径并提示不展示内容；
 * 3. 所有文本在宿主侧截断后才会经过 `/tg/api`：命令默认 400 字符、错误默认 300 字符、
 *    单路径最多 200 条活动；发生任何截断都回 `truncated: true` 与可读原因。
 *    路径显示统一为正斜杠，便于跨平台阅读；越界判定仍按宿主平台解析真实路径。
 *
 * 排序与分组都在本文件完成，控制台与界面不各自再写一套口径：
 * - `order`：`time`（按调用时间升序，默认）/ `path`（文件路径或命令文本）/ `status`（失败在前）；
 * - `groupBy`：`none`（默认）/ `path`（命令归入「命令」一组）/ `tool`。
 */

import { isAbsolute, normalize, relative, resolve, sep } from 'node:path';
import { redactCredentialText } from '../../core/privacy-redact.mjs';

/** 对外公开的截断口径，界面提示与测试都引用这里，避免两处写不同数字。 */
export const FILE_ACTIVITY_LIMITS = Object.freeze({
  commandChars: 400,
  errorChars: 300,
  perPath: 200,
  defaultLimit: 200,
  maxLimit: 500,
  maxEvents: 40000
});

/** 文件写入类工具（DSH 实际工具名，小写比较）。 */
const EDIT_TOOLS = new Set([
  'write', 'edit', 'apply_patch', 'edit_file', 'write_file', 'write_to_file', 'patch_file',
  'replace_file_content', 'multi_replace_file_content', 'multi_edit'
]);

/** 命令类工具：DSH 的 shell 工具是 pwsh / bash / shell；`terminal_*` 另按前缀识别。 */
const COMMAND_TOOLS = new Set([
  'run_command', 'execute_command', 'bash', 'pwsh', 'shell', 'cmd', 'powershell',
  'terminal_open', 'terminal_send', 'terminal_signal'
]);

/** 编辑工具里可能承载目标路径的参数键（覆盖现有宿主工具与 AG 时代别名）。 */
const PATH_KEYS = [
  'path', 'filePath', 'file_path', 'absolute_path', 'AbsolutePath', 'TargetFile',
  'targetFile', 'target_file', 'filename', 'file'
];

/** 编辑工具里可能承载写入内容的参数键，仅用于估算写入载荷字节数。 */
const CONTENT_KEYS = [
  'content', 'contents', 'newString', 'new_string', 'newContent', 'new_content', 'text', 'replacement'
];

/** 命令工具里可能承载命令文本的参数键；`text` 覆盖 `terminal_send`。 */
const COMMAND_KEYS = [
  'command', 'CommandLine', 'commandLine', 'cmd', 'script', 'text', 'input', 'line'
];

const ORDER_VALUES = new Set(['time', 'path', 'status']);
const GROUP_VALUES = new Set(['none', 'path', 'tool']);
const UNSUPPORTED_REASON = '宿主机没有 sessionQuery 服务';
const COMMAND_GROUP_KEY = '（命令）';

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** 凭据脱敏统一走共享规则；规则自身异常时退化为原文，绝不因脱敏失败丢事件。 */
function safeRedact(value) {
  const text = String(value === null || value === undefined ? '' : value);
  try {
    return redactCredentialText(text);
  } catch {
    return text;
  }
}

/** 按字符（码点）截断，避免把代理对切成半个字符。 */
function truncateText(value, maxChars) {
  const text = String(value === null || value === undefined ? '' : value);
  const chars = Array.from(text);
  if (chars.length <= maxChars) return { text, truncated: false };
  return { text: `${chars.slice(0, maxChars).join('')}…`, truncated: true };
}

/** `tool/call.arguments` 既可能是对象也可能是 JSON 字符串；解析失败按空对象处理（不猜字段）。 */
function parseArguments(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** 取消息文本块：`[{ type:'text', text }]`，也容忍纯字符串。 */
function textOfContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

/** 工具结果文本：先读 `message.content`，再读 `content`；都没有时返回空串。 */
function resultTextOf(data) {
  const messageText = textOfContent(data.message && data.message.content);
  if (messageText) return messageText;
  return textOfContent(data.content);
}

function firstString(source, keys) {
  for (const key of keys) {
    const value = source ? source[key] : undefined;
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/** `apply_patch` 的补丁头（Add / Update / Delete / Move to）里就是被改文件。 */
function patchFilePaths(rawInput) {
  if (typeof rawInput !== 'string' || !rawInput.trim()) return [];
  const paths = [];
  for (const line of rawInput.split(/\r?\n/)) {
    const match = /^\*\*\* (?:Add|Update|Delete) File: (.+?)\s*$/.exec(line)
      || /^\*\*\* Move to: (.+?)\s*$/.exec(line);
    if (match) {
      const value = match[1].trim();
      if (value && !paths.includes(value)) paths.push(value);
    }
  }
  return paths;
}

/** 工具分类：编辑 / 命令 / 其它（其它工具不进入活动列表）。 */
function activityKindOf(name) {
  const key = String(name || '').trim().toLowerCase();
  if (!key) return '';
  if (EDIT_TOOLS.has(key)) return 'edit';
  if (key.startsWith('terminal_')) return 'command';
  if (COMMAND_TOOLS.has(key)) return 'command';
  return '';
}

/**
 * 从结果里判定成功与失败：宿主错误标记与 `isError` 对所有工具有效；
 * 非零 `[exit code: N]` 只作为命令的失败依据，避免把编辑结果里的普通文本误判成失败。
 */
function resultOutcome(data, text, kind) {
  const raw = String(text || '');
  const exitMatch = /\[exit code: (\d+)\]/i.exec(raw);
  const exitCode = exitMatch ? Number(exitMatch[1]) : null;
  const errorFlag = Boolean(data.error) || data.isError === true || (data.message && data.message.isError === true);
  if (errorFlag) return { status: 'error', exitCode: exitCode === null ? 1 : exitCode };
  if (kind === 'command' && exitCode !== null && exitCode !== 0) return { status: 'error', exitCode };
  return { status: 'ok', exitCode };
}

/** 错误文本：优先用结果正文，没有正文时才用错误对象上的说明或错误码。 */
function errorTextOf(data, text) {
  const body = String(text || '').replace(/\[exit code: \d+\]\s*$/i, '').trim();
  if (body) return body;
  const error = data.error;
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (error && typeof error === 'object') {
    if (typeof error.message === 'string' && error.message.trim()) return error.message.trim();
    if (typeof error.code === 'string' && error.code.trim()) return error.code.trim();
  }
  return '';
}

/** 工作区：优先会话头的 `cwd`，其次控制台传入的兜底工作区。 */
function workspaceOf(header, fallback) {
  const fromHeader = header && typeof header.cwd === 'string' ? header.cwd.trim() : '';
  if (fromHeader) return normalizeOrRaw(fromHeader);
  const fallbackRoot = typeof fallback === 'string' ? fallback.trim() : '';
  return fallbackRoot ? normalizeOrRaw(fallbackRoot) : '';
}

function normalizeOrRaw(value) {
  try {
    return normalize(value);
  } catch {
    return String(value || '');
  }
}

/** 路径解析：绝对路径原样规范化，相对路径按会话工作区补齐；工作区未知时返回空串。 */
function resolvedPathOf(rawPath, workspaceRoot) {
  const text = String(rawPath || '').trim();
  if (!text) return '';
  try {
    if (isAbsolute(text)) return normalize(text);
    return workspaceRoot ? normalize(resolve(workspaceRoot, text)) : '';
  } catch {
    return '';
  }
}

/** 判定目标路径是否在会话工作区之外；无法判定时返回 false（不把未知误报成越界）。 */
function isOutsideWorkspace(targetPath, workspaceRoot) {
  if (!targetPath || !workspaceRoot) return false;
  try {
    const rel = relative(workspaceRoot, targetPath);
    if (!rel) return false;
    return isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../');
  } catch {
    return false;
  }
}

/** 路径分组键：统一分隔符，Windows 下忽略大小写；没有解析结果时退回原始路径。 */
function pathKeyOf(displayPath, resolvedPath) {
  const text = String(resolvedPath || displayPath || '').replace(/\\/g, '/');
  if (!text) return '';
  return process.platform === 'win32' ? text.toLowerCase() : text;
}

function headerOf(session) {
  if (!session || typeof session !== 'object') return {};
  if (session.header && typeof session.header === 'object') return session.header;
  return session;
}

/** 合并多个候选来源的会话头：贴近快照的字段在后，后者覆盖前者。 */
function headerCandidates(...sources) {
  const out = {};
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    const header = source.header && typeof source.header === 'object' ? source.header : source;
    if (!header || typeof header !== 'object') continue;
    if (!header.id && !header.cwd && !header.createdAt) continue;
    Object.assign(out, header);
  }
  return out;
}

function resolveSessionQuery(ctx) {
  try {
    return ctx && typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined;
  } catch {
    return undefined;
  }
}

/** 读取一个会话的事件与头；readSession 失败时才退到 listEvents 与活跃会话。 */
async function readSessionEvents(ctx, query, sessionId) {
  if (query && typeof query.readSession === 'function') {
    try {
      const snapshot = await query.readSession(sessionId);
      if (snapshot) {
        return {
          ok: true,
          header: headerCandidates(snapshot, snapshot.session, snapshot.header),
          events: Array.isArray(snapshot.events) ? snapshot.events : []
        };
      }
    } catch {
      // 继续尝试 listEvents / 活跃会话；三者都失败才把原因回给界面。
    }
  }
  if (query && typeof query.listEvents === 'function') {
    try {
      const page = await query.listEvents(sessionId);
      const events = Array.isArray(page) ? page : (page && Array.isArray(page.events) ? page.events : null);
      if (events) {
        return {
          ok: true,
          header: headerCandidates(page, page && page.session, page && page.header),
          events
        };
      }
    } catch {
      // 继续尝试活跃会话
    }
  }
  try {
    const sessions = ctx && typeof ctx.get === 'function' ? ctx.get('sessions') : undefined;
    const session = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined;
    if (session && typeof session.readEvents === 'function') {
      const events = session.readEvents();
      if (Array.isArray(events)) return { ok: true, header: headerOf(session), events };
    }
  } catch {
    // 活跃会话读取同样失败时统一报「读不到」
  }
  return { ok: false, header: {}, events: [], reason: '读取不到这个会话的事件：编号不存在、已归档或宿主未能读取。' };
}

/**
 * 抽取并整理一个会话的文件与命令活动。
 * @param {object} ctx Cordis 宿主上下文（只读 `sessionQuery`，必要时退回活跃 `sessions`）
 * @param {{ sessionId?: string, order?: string, groupBy?: string, limit?: number,
 *   workspaceRoot?: string, commandChars?: number, errorChars?: number }} [options]
 * @returns {Promise<object>} 见文件头；失败不抛错，统一用 `supported` / `found` / `reason` 表达
 */
export async function collectFileActivity(ctx, options = {}) {
  const sessionId = String(options.sessionId || '').trim();
  const order = ORDER_VALUES.has(String(options.order || '')) ? String(options.order) : 'time';
  const groupBy = GROUP_VALUES.has(String(options.groupBy || '')) ? String(options.groupBy) : 'none';
  const limit = clampInt(options.limit, FILE_ACTIVITY_LIMITS.defaultLimit, 1, FILE_ACTIVITY_LIMITS.maxLimit);
  const commandChars = clampInt(
    options.commandChars, FILE_ACTIVITY_LIMITS.commandChars, 20, FILE_ACTIVITY_LIMITS.commandChars
  );
  const errorChars = clampInt(
    options.errorChars, FILE_ACTIVITY_LIMITS.errorChars, 20, FILE_ACTIVITY_LIMITS.errorChars
  );
  const base = {
    supported: true,
    found: false,
    sessionId,
    workspaceRoot: '',
    order,
    groupBy,
    limit,
    activities: [],
    groups: [],
    counts: { edits: 0, commands: 0, errors: 0 },
    total: 0,
    truncated: false,
    truncationReasons: [],
    notes: [],
    scanned: { events: 0, toolCalls: 0, toolResults: 0, matchedCalls: 0 },
    reason: ''
  };

  if (!sessionId) {
    return { ...base, supported: false, reason: '缺少会话编号' };
  }
  const query = resolveSessionQuery(ctx);
  if (!query) {
    return { ...base, supported: false, reason: UNSUPPORTED_REASON };
  }

  const read = await readSessionEvents(ctx, query, sessionId);
  if (!read.ok) {
    return { ...base, found: false, reason: read.reason };
  }

  const workspaceRoot = workspaceOf(read.header, options.workspaceRoot);
  const allEvents = read.events;
  const truncationReasons = [];
  let events = allEvents;
  if (events.length > FILE_ACTIVITY_LIMITS.maxEvents) {
    events = events.slice(-FILE_ACTIVITY_LIMITS.maxEvents);
    truncationReasons.push(
      `会话事件共 ${allEvents.length} 条，超过扫描上限 ${FILE_ACTIVITY_LIMITS.maxEvents} 条，只分析最近 ${FILE_ACTIVITY_LIMITS.maxEvents} 条`
    );
  }

  const folded = foldEvents(events, { workspaceRoot, commandChars, errorChars });
  truncationReasons.push(...folded.truncationReasons);

  // 单路径上限：从最近往早数，每个路径只留最近 200 条；越界路径同样受此限制。
  const perPathCounts = new Map();
  const perPathDropped = new Map();
  const keptByPath = [];
  for (let index = folded.activities.length - 1; index >= 0; index -= 1) {
    const item = folded.activities[index];
    if (item.kind !== 'edit' || !item.pathKey) {
      keptByPath.push(item);
      continue;
    }
    const count = (perPathCounts.get(item.pathKey) || 0) + 1;
    perPathCounts.set(item.pathKey, count);
    if (count > FILE_ACTIVITY_LIMITS.perPath) {
      perPathDropped.set(item.pathKey, (perPathDropped.get(item.pathKey) || 0) + 1);
      continue;
    }
    keptByPath.push(item);
  }
  keptByPath.reverse();
  if (perPathDropped.size > 0) {
    let dropped = 0;
    for (const value of perPathDropped.values()) dropped += value;
    truncationReasons.push(
      `有 ${perPathDropped.size} 个路径的编辑超过单路径 ${FILE_ACTIVITY_LIMITS.perPath} 条上限，`
      + `只保留各路径最近 ${FILE_ACTIVITY_LIMITS.perPath} 条（共省略 ${dropped} 条）`
    );
  }

  // 全局上限：保留最近的 limit 条，避免一次把整个会话搬到浏览器。
  const total = keptByPath.length;
  const limited = total > limit ? keptByPath.slice(total - limit) : keptByPath;
  if (total > limit) {
    truncationReasons.push(`活动共 ${total} 条，超过本次上限 ${limit} 条，只保留最近 ${limit} 条`);
  }

  const sorted = sortActivities(limited, order);
  const groups = groupActivities(sorted, groupBy);
  const counts = { edits: 0, commands: 0, errors: 0 };
  for (const item of sorted) {
    if (item.kind === 'edit') counts.edits += 1;
    else if (item.kind === 'command') counts.commands += 1;
    if (item.status === 'error') counts.errors += 1;
  }

  return {
    ...base,
    found: true,
    workspaceRoot,
    activities: sorted,
    groups,
    counts,
    total,
    truncated: truncationReasons.length > 0,
    truncationReasons,
    notes: folded.notes,
    scanned: folded.scanned,
    reason: ''
  };
}

/**
 * 折叠事件：建立 pending 调用，按 callId（缺省时按工具名或最早未配对调用）回配结果。
 * 没有结果的调用不进入活动列表（状态只允许 ok / error，不臆造第三个状态）。
 */
function foldEvents(events, options) {
  const pending = new Map();
  const pendingOrder = [];
  const activities = [];
  const scanned = { events: 0, toolCalls: 0, toolResults: 0, matchedCalls: 0 };
  const truncationReasons = [];
  const notes = [];
  let commandTruncated = 0;
  let errorTruncated = 0;
  let unresolvedEdits = 0;

  const pushProvisional = (call, payload) => {
    call.items.push(payload);
  };

  for (const event of events || []) {
    if (!event || !event.type) continue;
    scanned.events += 1;
    const data = event.data && typeof event.data === 'object' ? event.data : {};
    const eventTime = num(event.time);

    if (event.type === 'tool/call') {
      scanned.toolCalls += 1;
      const name = String(data.name || '');
      const kind = activityKindOf(name);
      const callId = String(data.callId || '');
      if (!kind) continue;
      const args = parseArguments(data.arguments);
      const call = {
        callId,
        name,
        kind,
        args,
        at: eventTime,
        items: []
      };

      if (kind === 'edit') {
        let paths = [];
        if (String(name).toLowerCase() === 'apply_patch') {
          paths = patchFilePaths(firstString(args, ['input', 'patch', 'text']));
        }
        if (paths.length === 0) {
          const direct = firstString(args, PATH_KEYS);
          if (direct) paths = [direct];
        }
        if (paths.length === 0) {
          unresolvedEdits += 1;
          continue;
        }
        const contentText = firstString(args, CONTENT_KEYS);
        const bytes = contentText ? Buffer.byteLength(contentText, 'utf8') : 0;
        const seenKeys = new Set();
        for (const rawPath of paths) {
          const displayPath = safeRedact(rawPath).replace(/\\/g, '/');
          if (!displayPath) continue;
          const resolvedPath = resolvedPathOf(displayPath, options.workspaceRoot);
          const pathKey = pathKeyOf(displayPath, resolvedPath);
          if (!pathKey || seenKeys.has(pathKey)) continue;
          seenKeys.add(pathKey);
          pushProvisional(call, {
            kind: 'edit',
            path: displayPath,
            pathKey,
            tool: name,
            callId,
            at: call.at,
            status: 'ok',
            outsideWorkspace: isOutsideWorkspace(resolvedPath, options.workspaceRoot),
            ...(bytes > 0 ? { bytes } : {})
          });
        }
        if (call.items.length === 0) {
          unresolvedEdits += 1;
          continue;
        }
      } else {
        const rawCommand = firstString(args, COMMAND_KEYS);
        if (!rawCommand) continue;
        const safeCommand = safeRedact(rawCommand);
        const command = truncateText(safeCommand, options.commandChars);
        if (command.truncated) commandTruncated += 1;
        pushProvisional(call, {
          kind: 'command',
          command: command.text,
          commandTruncated: command.truncated,
          tool: name,
          callId,
          at: call.at,
          status: 'ok'
        });
        if (call.items.length === 0) continue;
      }

      const key = callId || `seq:${event.seq === undefined ? call.at : event.seq}`;
      pending.set(key, call);
      pendingOrder.push(key);
      continue;
    }

    if (event.type === 'tool/result') {
      scanned.toolResults += 1;
      const resultCallId = String(data.callId || '');
      let key = resultCallId && pending.has(resultCallId) ? resultCallId : '';
      // 有 callId 却找不到对应调用时宁可跳过，也不能把结果错配给别的调用。
      if (!key && !resultCallId) {
        const name = String(data.name || '');
        key = pendingOrder.find((candidate) => {
          const call = pending.get(candidate);
          return Boolean(call) && (!name || call.name === name);
        }) || pendingOrder.find((candidate) => pending.has(candidate)) || '';
      }
      if (!key || !pending.has(key)) continue;
      const call = pending.get(key);
      pending.delete(key);
      scanned.matchedCalls += 1;
      const text = resultTextOf(data);
      const outcome = resultOutcome(data, text, call.kind);
      // 成功结果不展示输出；只有失败才需要错误文本，避免把正常输出当错误详情传出去。
      let truncatedError = null;
      if (outcome.status === 'error') {
        const error = errorTextOf(data, text);
        const safeError = error ? safeRedact(error) : '';
        truncatedError = safeError ? truncateText(safeError, options.errorChars) : null;
        if (truncatedError && truncatedError.truncated) errorTruncated += 1;
      }
      const finishedAt = eventTime || call.at;
      const durationMs = finishedAt > call.at && call.at > 0 ? finishedAt - call.at : 0;
      for (const item of call.items) {
        item.status = outcome.status;
        item.finishedAt = finishedAt;
        if (durationMs > 0) item.durationMs = durationMs;
        if (outcome.exitCode !== null) item.exitCode = outcome.exitCode;
        if (truncatedError && truncatedError.text) {
          item.errorText = truncatedError.text;
          if (truncatedError.truncated) item.errorTruncated = true;
        }
        activities.push(item);
      }
    }
  }

  if (commandTruncated > 0) {
    truncationReasons.push(`有 ${commandTruncated} 条命令文本超过 ${options.commandChars} 字符，已截断`);
  }
  if (errorTruncated > 0) {
    truncationReasons.push(`有 ${errorTruncated} 条错误文本超过 ${options.errorChars} 字符，已截断`);
  }
  if (unresolvedEdits > 0) {
    notes.push(`有 ${unresolvedEdits} 次编辑调用没有给出可识别的文件路径，未计入活动`);
  }

  return { activities, scanned, truncationReasons, notes };
}

/** 排序：时间升序 / 路径或命令文本 / 失败优先。 */
function sortActivities(activities, order) {
  const list = activities.slice();
  if (order === 'path') {
    list.sort((left, right) => {
      const a = String(left.pathKey || left.path || left.command || '');
      const b = String(right.pathKey || right.path || right.command || '');
      return a.localeCompare(b) || left.at - right.at;
    });
    return list;
  }
  if (order === 'status') {
    list.sort((left, right) => {
      if (left.status !== right.status) return left.status === 'error' ? -1 : 1;
      return left.at - right.at;
    });
    return list;
  }
  list.sort((left, right) => left.at - right.at);
  return list;
}

/** 分组：按路径（命令合成一组）或按工具；分组内保持当前排序。 */
function groupActivities(activities, groupBy) {
  if (groupBy === 'none' || activities.length === 0) return [];
  const map = new Map();
  for (const item of activities) {
    const isCommand = item.kind === 'command';
    const key = groupBy === 'path'
      ? (isCommand ? COMMAND_GROUP_KEY : String(item.pathKey || ''))
      : String(item.tool || '');
    const label = groupBy === 'path'
      ? (isCommand ? '命令' : String(item.path || item.pathKey || ''))
      : String(item.tool || '');
    if (!map.has(key)) {
      map.set(key, {
        key, label, count: 0, edits: 0, commands: 0, errors: 0, firstAt: 0, lastAt: 0, activities: []
      });
    }
    const group = map.get(key);
    group.count += 1;
    if (item.kind === 'edit') group.edits += 1;
    else group.commands += 1;
    if (item.status === 'error') group.errors += 1;
    if (!group.firstAt || item.at < group.firstAt) group.firstAt = item.at;
    if (item.at > group.lastAt) group.lastAt = item.at;
    group.activities.push(item);
  }
  return [...map.values()].sort((left, right) => left.firstAt - right.firstAt || left.key.localeCompare(right.key));
}
