// 仅解析宿主系统封套。成员消息、定时器、正文提及的任务和未绑定的日志都不是终态。
import { join, relative, basename, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { statSync } from 'node:fs';
import { commandExitCode, commandSkipped, resultHeader } from './tool-result.mjs';
import { parseTestReport } from './test-results.mjs';

const envelope = /^The following is a <SYSTEM_MESSAGE> not actually sent by the user\. It is provided by the system as important information to pay attention to\.\r?\n\r?\n<SYSTEM_MESSAGE>\r?\n\[Message\] timestamp=(\S+) sender=([\w-]+\/task-(\d+)) priority=MESSAGE_PRIORITY_HIGH content=Task id "\2" finished with result:\r?\n([\s\S]+)\nLog: (file:\/\/\/[^\r\n]+)\r?\n<\/SYSTEM_MESSAGE>\s*$/;
const duration = /^Duration: [\d.hms ]+\r?\n/;
export const taskBody = text => text.replace(duration, '');

export function hostTaskResult(entry, memberDir, tasks) {
  if (!memberDir || entry.source !== 'SYSTEM' || entry.status !== 'DONE' || entry.truncated_fields?.length) return null;
  const m = envelope.exec(entry.content);
  if (!m || !Number.isFinite(Date.parse(m[1]))) return null;
  const [, , id, step, content, log] = m;
  const start = tasks.get(id);
  if (!start || start.step !== Number(step) || id !== `${basename(dirname(memberDir))}/task-${start.step}` ||
      !(Date.parse(entry.created_at) >= start.at) || !(Date.parse(m[1]) >= start.at) || /[?#]/.test(log)) return null;
  try {
    if (relative(join(memberDir, 'tasks', `task-${step}.log`), fileURLToPath(log))) return null;
  } catch { return null; }
  const preview = resultHeader(content).body;
  if (!duration.test(preview)) return null;
  const code = commandExitCode(taskBody(preview));
  if (code === null || (entry.exit_code ?? entry.exitCode ?? code) !== code) return null;
  return { ...entry, type: 'TASK_COMPLETION', task_id: id, step_index: start.step, exit_code: code,
    content: content.startsWith('The tool\'s output was truncated') ? content : taskBody(content), hostEnvelope: true };
}

// 只把计数和时长带入调度；报告、参数、堆栈和命令正文不写入蓝图。
export function testOutcome(text) {
  const result = parseTestReport(text);
  const { total, passed, failed, skipped, pending, cancelled, ok } = result;
  return { skipped: commandSkipped(text, result), ...(result.recognized ? {
    tests: { total, passed, failed, skipped, pending, cancelled, ok }
  } : {}) };
}

export function taskProgress(memberDir, id) {
  if (!memberDir || typeof id !== 'string' || !/^[\w-]+\/task-\d+$/.test(id) || id.split('/')[0] !== basename(dirname(memberDir))) return;
  try {
    // 只观察宿主日志的时间戳，不读命令行指定的路径。无输出不是卡死证明。
    return statSync(join(memberDir, 'tasks', basename(id) + '.log')).mtimeMs;
  } catch { return; }
}
