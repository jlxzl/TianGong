import { createHash } from 'node:crypto';
import { isAbsolute, relative } from 'node:path';
import { unwrapJsonString } from './insights-contract.mjs';
import { parseTestReport } from './test-results.mjs';

const STARTED = /^(?:Command running in background|Started background command|Background command ID|Tool is running as a background task|(?:Command|Task) (?:has been )?started (?:in (?:the )?background|with (?:task )?id))\b/i;
const DENIED = /^(?:Encountered error in step execution:|tool call denied\b|permission denied\b|access denied\b|not authorized\b|error(?:\b|:)|failed\b|拒绝访问|权限不足|无权访问|工具调用失败|记忆读取失败)/i;
const CANCELLED = /^(?:(?:tool (?:call|execution)|operation|command|task|request) (?:was )?cancel(?:l)?ed\b|cancel(?:l)?ed\b|已取消|用户取消)/i;
const BG_TASK_ID_RE = /(?:Background command ID|Task\s+id|taskId)\s*(?:[:=#]\s*|\s+)"?([A-Za-z0-9._/-]{4,120})"?/i;
const TASK_COMPLETION_HEADER_RE = /^Task id "[^"\r\n]+" finished with result:\r?\n(?:Duration:[^\r\n]*\r?\n)?/i;
const TIMER_WAKEUP_RE = /^(?:\[(?:monitor|timer|schedule|cron)\]|Timer\s+(?:fired|wakeup)\b)/i;

export function extractBackgroundTaskId(body) {
  if (typeof body !== 'string' || !body) return '';
  const match = BG_TASK_ID_RE.exec(body);
  return match ? match[1].trim() : '';
}

export function isTimerNotificationBody(body) {
  return typeof body === 'string' && TIMER_WAKEUP_RE.test(body.trim());
}

const RESULT_TIMES = /^(?:Created At:([^\r\n]*)\r?\n)?(?:Completed At:([^\r\n]*)\r?\n)?/i;
const PRE_TOOL_HOOK_CHANGED_RE = /^A pre-tool hook changed the arguments of this tool call before it ran\. Changed: [\w, -]+\.\r?\n\r?\n/;
const TRUNCATED_HEADER_RE = /^The tool's output was truncated due to being too long\. You can find the full output in a file at [^\r\n]+\r?\n\r?\nHere is a preview with the middle of the output truncated:\r?\n(?:\r?\n)?/;

// 分页正文的尾空格、回车和换行都计入 ByteOffset。仅剥离宿主时间头与固定改参头，保留原始截断提示与正文空白。
export function rawResultBody(content) {
  return typeof content === 'string'
    ? content.replace(RESULT_TIMES, '').replace(PRE_TOOL_HOOK_CHANGED_RE, '')
    : '';
}

// 只读宿主前缀。正文中引用别的命令、完成时间或退出码不构成回执。
export function resultHeader(content) {
  const text = typeof content === 'string' ? content.trim() : '';
  const match = RESULT_TIMES.exec(text);
  // AG 对长输出另包一层文件提示，并对后台任务终态及 PreToolUse 改参包一层固定头。仅在宿主封套位剥离一次，不查找正文里的退出码。
  let body = text.slice(match[0].length).trimStart().replace(TASK_COMPLETION_HEADER_RE, '');
  const strippedHook = body.replace(PRE_TOOL_HOOK_CHANGED_RE, '');
  const hookChanged = strippedHook !== body;
  const strippedTrunc = strippedHook.replace(TRUNCATED_HEADER_RE, '');
  const truncated = strippedTrunc !== strippedHook;
  return { created: match[1]?.trim(), completed: match[2]?.trim(), body: strippedTrunc, hookChanged, truncated };
}

// 命令退出码只描述进程；跳过门禁还需挡住退出码为零但测试终态不合格的回执。
export function commandSkipped(body, report = parseTestReport(resultHeader(body).body)) {
  if (report.recognized) return !report.ok;
  // 明细里的名称可能以数字开头，不能把它当成跳过计数。
  if (report.cases.length) return false;
  return /(?:\b[1-9]\d*[ \t]+(?:skipped|pending)\b|(?:\bskipped|跳过数?)[ \t]*[:：=]?[ \t]*0*[1-9])/i.test(body);
}

export function commandExitCode(body) {
  const match = /^Command exited with code (-?\d+)(?:\.(?=\s|$)|\s|$)/i.exec(body);
  return match ? Number(match[1]) : null;
}

// 工具完成不等于业务验证通过；读取还需核验实返编号，命令还需明确退出码。
export function classifyToolResult(entry, { command = false } = {}) {
  if (!entry || entry.type === 'PLANNER_RESPONSE') return 'request';
  const status = String(entry.status || '').trim().toUpperCase();
  const { body } = resultHeader(entry.content);
  const data = entry.structuredContent ?? entry.structured_content;
  if (/^(?:CANCELED|CANCELLED|ABORTED)$/.test(status) || entry.cancelled || entry.canceled || CANCELLED.test(body)) return 'cancelled';
  if (entry.is_error || entry.isError || entry.error || entry.ok === false || data?.ok === false || data?.isError ||
      /^(?:ERROR|FAILED|FAILURE|DENIED|REJECTED|TIMEOUT|TIMED_OUT)$/.test(status) || DENIED.test(body)) return 'failed';
  if (/^(?:PENDING|REQUESTED|QUEUED)$/.test(status)) return 'request';
  if (/^(?:RUNNING|STARTED|IN_PROGRESS|EXECUTING)$/.test(status) || STARTED.test(body)) return 'started';
  if (status && !/^(?:DONE|COMPLETED|SUCCESS|SUCCEEDED)$/.test(status)) return 'unknown';
  const code = commandExitCode(body);
  if (code !== null) return code === 0 ? 'completed' : 'failed';
  if (command || entry.truncated_fields?.includes?.('content')) return 'unknown';
  return body || data?.ok === true ? 'completed' : 'unknown';
}

const POSITIVE_WRITE_SIGNAL_RE = /(?:Applied edits to\b|successfully (?:wrote|edited|updated|created|modified)\b|\b[1-9]\d*\s+files? modified\b)/i;

function hasPositiveWriteSignal(text) {
  if (typeof text !== 'string' || !text) return false;
  return POSITIVE_WRITE_SIGNAL_RE.test(text.replace(/\b0 files? modified\b/gi, ''));
}

function structuredHasWriteSignal(data) {
  if (!data || typeof data !== 'object') return false;
  if (Number(data.filesModified ?? data.modifiedCount ?? data.writtenCount ?? 0) > 0) return true;
  for (const key of ['applied', 'modified', 'written', 'updated', 'created', 'files']) {
    if (Array.isArray(data[key]) && data[key].length > 0) return true;
  }
  try {
    return hasPositiveWriteSignal(JSON.stringify(data));
  } catch {
    return true;
  }
}

/**
 * 严格解析显式非负整数 step_index，拒绝 null / 空白串 / 布尔值 / 小数隐式强转为 0 或 1。
 */
export function parseExplicitStepIndex(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isSafeInteger(n) ? n : null;
    }
  }
  return null;
}

/**
 * 判断写工具配对的 GENERIC 回执是否可确证“零文件被修改的失败”。
 * 严格遵循 Fail-Closed：
 * - 无回执、成功、取消、超时、结构化返回含已写信号，或错误/正文出现已写入信号时均返回 false；
 * - 截断回执在 bestEffort/hasVerify 下直接返回 false，其余仅当外层 error 明确声明原子 0 修改且无正向写入信号时返回 true；
 * - 批量编辑在启用 bestEffort 或配置 verify 时，绝不采信易被 verify 输出污染的 body，仅当外层 error 明确以 Atomic edit aborted (0 files modified) 开头时返回 true。
 */
export function isDefinitiveNoOpWriteFailure(entry, { isBatchEdit = false, bestEffort = false, hasVerify = false } = {}) {
  if (!entry || typeof entry !== 'object') return false;
  const status = String(entry.status || '').trim().toUpperCase();
  if (/^(?:TIMEOUT|TIMED_OUT|CANCELED|CANCELLED|ABORTED)$/.test(status)) return false;
  const cls = classifyToolResult(entry);
  if (cls !== 'failed') return false;

  const data = entry.structuredContent ?? entry.structured_content;
  if (structuredHasWriteSignal(data)) return false;

  const outerErr = typeof entry.error === 'string' ? entry.error : '';
  if (hasPositiveWriteSignal(outerErr)) return false;

  const explicitAtomicAbortErr = /^Atomic edit aborted\s*\(0 files? modified\)/i.test(outerErr.trim());
  const explicitZeroModErr = explicitAtomicAbortErr || /\b0 files? modified\b/i.test(outerErr);
  if (entry.truncated_fields?.includes?.('content')) {
    if (bestEffort || hasVerify) return false;
    return explicitZeroModErr;
  }

  const { body, truncated } = resultHeader(entry.content);
  if (hasPositiveWriteSignal(body)) return false;
  if (truncated) {
    if (bestEffort || hasVerify) return false;
    return explicitZeroModErr;
  }

  if (isBatchEdit) {
    if (bestEffort || hasVerify) {
      return explicitAtomicAbortErr;
    }
    return true;
  }

  return true;
}

export function toolCallKey(id) {
  return id == null || id === '' ? '' : createHash('sha256').update(String(id)).digest('hex');
}

/** 有编号和无编号调用分别配对。无编号回执只消费无编号槽位，不能抢占后到的明确编号。 */
export function pendingToolBatch(calls) {
  const remaining = new Set(calls);
  const ordered = new Set();
  const keyed = new Map();
  let rawReads = 0;
  for (const call of remaining) {
    if (call.raw && call.kind === 'memory_get') rawReads++;
    if (call.callKey) keyed.set(call.callKey, keyed.has(call.callKey) ? null : call);
    else ordered.add(call);
  }
  const sequence = ordered.values();
  return {
    get hasRawRead() { return rawReads > 0; },
    discardUnnumbered() {
      for (const call of ordered) remaining.delete(call);
      ordered.clear();
    },
    take(entry, key = toolCallKey(entry.tool_call_id ?? entry.toolCallId)) {
      const call = key ? keyed.get(key) : sequence.next().value;
      if (!call || !remaining.has(call)) return null;
      // 同一调用可先报启动再报终态。没有编号时不能让启动占住下一个工具的槽位。
      if (key && ['started', 'request'].includes(classifyToolResult(entry))) return call;
      remaining.delete(call);
      if (call.raw && call.kind === 'memory_get') rawReads--;
      return call;
    },
    remaining
  };
}

export function batchCheckSpecs(args) {
  const commands = unwrapJsonString(args?.commands);
  if (!Array.isArray(commands)) return [];
  return commands.map(raw => {
    const item = typeof raw === 'string' ? { command: raw } : raw;
    return { command: String(unwrapJsonString(item?.command ?? item?.CommandLine ?? item?.cmd ?? '')).trim(),
      label: String(unwrapJsonString(item?.name ?? '')).trim(), cwd: String(unwrapJsonString(item?.cwd ?? args.cwd ?? '')).trim() };
  });
}

// 工程交付和日常实测共用一份逐项回执。整批 DONE 或正文里孤立的一行 PASS 不能代替子项。
export function parseBatchCheckReceipts({ args, header, entry, model, at, completedAt, readFields }) {
  const specs = batchCheckSpecs(args);
  if (!specs.length) return [];
  const body = header.body;
  const structured = (entry.structuredContent ?? entry.structured_content)?.results;
  const summary = /^Checks: (\d+)\/(\d+) passed\b/i.exec(body);
  const sections = [...body.matchAll(/^(?:##\s*)?\[(PASS|FAIL|SKIP|TIMEOUT)\][ \t]+([^\r\n]+)(?:\r?\n\$ ([^\r\n]+))?/gm)];
  const size = specs.length;
  const outerOk = entry.status === 'DONE' && classifyToolResult(entry) === 'completed' &&
    !entry.truncated_fields?.includes('content') && !header.truncated &&
    (!summary || (+summary[1] === size && +summary[2] === size)) &&
    !/^(?:##\s*)?(?:\[(?:FAIL|SKIP|TIMEOUT)\]|FAIL\b|NOT RUN\b|TIMED OUT\b|TIMEOUT\b|ERROR\b|✗|✘|exit(?: code)?\s*[:=]\s*[1-9])/im.test(body);
  const skipped = commandSkipped(body);
  const unique = new Set(specs.map(s => s.label || s.command)).size === size;
  // 先按原始顺序切出正文，再按名称和命令配对。并行结果可乱序，不能按请求下标取摘要。
  const parts = sections.map((match, i) => {
    const [, status, title, cmd] = match;
    const name = title.replace(/\s+\((?:\d+ms|(?:exit(?: code)?[:= ]+)?0)\)\s*$/i, '');
    return { status, name, timed: name !== title, cmd: cmd?.trim(),
      output: body.slice(match.index + match[0].length, sections[i + 1]?.index ?? body.length) };
  });
  return specs.map(({ command, label, cwd }) => {
    const result = { name: 'run_command', fromBatchTool: true, model, at, completedAt, passed: false,
      skipped, patches: [], path: '', command, cwd, report: '' };
    if (!outerOk || !unique || !command) return result;
    const outputs = [];
    if (Array.isArray(structured)) {
      const matches = structured.filter(r => r && ((label && r.name === label) || r.command === command));
      if (structured.length !== size || matches.length !== 1) return result;
      const row = matches[0];
      result.skipped ||= Boolean(row.skipped);
      if ((row.command && row.command !== command) || (label && row.name && row.name !== label) ||
          row.ok !== true || ![0, '0'].includes(row.exitCode ?? row.exit_code) || row.timedOut || row.truncated || result.skipped ||
          (row.cwd != null && (typeof row.cwd !== 'string' || !isAbsolute(row.cwd) || !isAbsolute(cwd) || relative(cwd, row.cwd)))) return result;
      if (row.command === command) {
        for (const output of [row.stdout, row.output]) if (typeof output === 'string' && output) outputs.push(output);
      }
    }
    if (parts.length || !Array.isArray(structured)) {
      const matches = parts.filter(p => p.name === (label || command));
      if (parts.length !== size || matches.length !== 1) return result;
      const part = matches[0];
      if (part.status !== 'PASS' || (label && !part.timed) || (part.cmd ? part.cmd !== command : summary)) return result;
      if (part.cmd === command) outputs.push(part.output);
    }
    // 只把可唯一归属的完整子输出交给蓝图。结构化输出和文本同时出现时，不挑选有利的摘要。
    if (readFields && outputs.length && !entry.truncated_fields?.length) {
      const fields = outputs.map(readFields);
      result.skipped ||= fields.some(f => f.skipped);
      const first = fields[0];
      if (first.reportDigest && fields.every(f => f.reportDigest === first.reportDigest)) result.reportDigest = first.reportDigest;
      if (first.tests && fields.every(f => JSON.stringify(f.tests) === JSON.stringify(first.tests))) result.tests = first.tests;
    }
    result.passed = !result.skipped;
    return result;
  });
}
