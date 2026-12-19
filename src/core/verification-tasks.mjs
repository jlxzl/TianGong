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

export function summarizeRuns(bp, members, now) {
  const groups = new Map();
  const add = (cmd, label) => {
    if (!cmd) return;
    if (!groups.has(cmd)) groups.set(cmd, { targets: [], runs: [] });
    groups.get(cmd).targets.push(label);
  };
  for (const phase of bp.phases) {
    for (const s of phase.stages.build.waves.flatMap(w => w.slices)) add(s.verifyCmd, s.id);
    add(phase.stages.land.regressionCmd, '阶段:' + phase.id);
  }
  for (const r of bp.requirements || []) add(r.command, '验收:' + r.id);
  for (const member of members) {
    const finished = new Set(member.receipts.filter(r => r.taskId && !r.started).map(r => r.taskId));
    for (const r of member.receipts) {
      if (r.name !== 'run_command' || !r.command || !(r.at >= bp.createdAt) || r.at > now || (r.started && finished.has(r.taskId))) continue;
      if (!groups.has(r.command)) {
        if (!r.tests && !/^(?:dotnet test|(?:npm|pnpm|yarn) (?:run )?test|node --test|pytest|cargo test|go test)\b/i.test(r.command)) continue;
        groups.set(r.command, { targets: ['自检'], runs: [] });
      }
      groups.get(r.command).runs.push(r);
    }
  }
  const items = [], pending = new Set(), lines = [];
  for (const [command, { targets, runs }] of groups) {
    if (!runs.length) continue;
    const completed = runs.filter(r => !r.started && r.completedAt >= r.at).sort((a,b) => a.at - b.at);
    const times = completed.map(r => r.completedAt - r.at);
    const latest = completed.at(-1);
    const active = runs.filter(r => r.started);
    const oldest = active.reduce((t,r) => Math.min(t, r.at), now);
    const durationMs = active.length ? now - oldest : times.at(-1);
    const quiet = active.some(r => now - Math.max(r.at, r.progressAt || 0) > 120000);
    const status = active.length ? 'running' : !latest ? 'unknown' : latest.skipped || !latest.passed ? 'incomplete' : 'completed';
    if (active.length) pending.add(command);
    items.push({ targets, status, durationMs, quiet, runs: runs.length, previousMs: times.at(-2), tests: latest?.tests });
    if (active.length || times.length > 1 || durationMs >= 30000 || latest?.skipped) {
      const message = active.length ? '后台运行，不重复启动' : status === 'completed' ? '命令结束，仍需核验证据' : '未核实完整成功';
      lines.push(`${targets.join('/')}：${message}，${Math.round(durationMs / 1000) || 0} 秒` +
        (quiet ? '，超过 120 秒未见新输出，核实任务状态' : '') + (times.length > 1 ? `，同命令 ${times.length} 次，上次 ${Math.round(times.at(-2)/1000)} 秒` : '') +
        (latest?.tests?.skipped ? `，上次跳过 ${latest.tests.skipped} 项` : ''));
    }
  }
  return { items, lines, pending };
}
