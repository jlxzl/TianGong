// 审查和机检共用宿主原件与连续读回核验；原始回执不改，只有根会话批准的验证入口可补证。
import { readFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deletionPatchReader } from './blueprint-snapshot.mjs';
import { displayName } from './engineering-review.mjs';
import { requirePlainPath } from './secret-scan.mjs';
import { taskBody, testOutcome } from './verification-tasks.mjs';
import { rawResultBody, commandExitCode } from './tool-result.mjs';
import { acceptanceReceiptFields } from './blueprint-acceptance.mjs';

// 只在同一次取证中保留对原始宿主步骤的引用。不能向状态文件、CLI 或日志复制源码、补丁及绝对路径。
const details = new WeakMap();
const stepNumber = n => Number.isSafeInteger(n) && n >= 0;
const samePath = (left, right) => typeof right === 'string' && isAbsolute(right) && !relative(left, right);
const newline = s => s.replace(/\r\n/g, '\n');
const PART = /^Partial read \(lines (\d+)-(\d+) of (\d+)\)\. Showing bytes (\d+)-(\d+) of (\d+) in this line range(?:\.|, truncated at the \d+-byte limit\. To read the rest of this line range, call this tool again with the same StartLine and EndLine and ByteOffset=(\d+)\.)\r?\n/;
const LINES = /^Showing lines (\d+)-(\d+) of (\d+)\r?\n/;
const SAVED = /^The tool's output was truncated due to being too long\. You can find the full output in a file at (file:\/\/\/[^\r\n]+)\.\r?\n\r?\nHere is a preview with the middle of the output truncated:\r?\n(?:\r?\n)?/;

export function trackReviewRead(receipt, entry, args, memberDir, diff, completed) {
  if (!memberDir || !stepNumber(entry.step_index)) return;
  const step = entry.step_index;
  if (receipt.name === 'post_message') details.set(receipt, { step });
  if (receipt.name === 'read_file' && completed && !entry.truncated_fields?.length) {
    const body = rawResultBody(entry.content);
    const partial = PART.exec(body);
    if (partial || LINES.test(body)) details.set(receipt, { step, body, args, partial });
  }
  if (receipt.name === 'run_command' && !receipt.passed && SAVED.test(rawResultBody(entry.content))) {
    details.set(receipt, { step, memberDir, diff: diff && diff.paths.length === 1 ? diff : null, entry, completed });
  }
}

function fileText(file) {
  const st = requirePlainPath(file);
  if (st.size > 16 * 1024 * 1024) throw Error();
  const data = readFileSync(file);
  if (data.length !== st.size) throw Error();
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
}

// 每一行块单独核对连续字节。宿主先添加行号再分块，偏移可能在行号或 CRLF 中间。
function coverage(text, reads) {
  const lines = text.replace(/\n$/, '').split('\n');
  const blocks = new Map();
  for (const { partial, body, args } of reads) {
    const header = partial || LINES.exec(body);
    const [first, last, total] = header.slice(1, 4).map(Number);
    if (total !== lines.length || first < 1 || last < first || last > total ||
        Number(args.StartLine ?? 1) !== first || Math.min(Number(args.EndLine ?? last), total) !== last) continue;
    const key = `${first}-${last}`;
    if (!blocks.has(key)) {
      const bytes = Buffer.from(lines.slice(first - 1, last).map((line, i) => `${first + i}: ${line}`).join('\n'));
      blocks.set(key, { first, last, bytes, through: 0 });
    }
    const block = blocks.get(key);
    const [offset, end, length] = partial ? partial.slice(4, 7).map(Number) : [0, block.bytes.length, block.bytes.length];
    if (length !== block.bytes.length || Number(args.ByteOffset ?? 0) !== offset || offset > block.through ||
        end <= offset || end > length || (partial?.[7] && Number(partial[7]) !== end)) continue;
    if (block.bytes.subarray(offset, end).equals(Buffer.from(body.slice(header[0].length)))) block.through = Math.max(block.through, end);
  }
  let line = 1;
  const sorted = [...blocks.values()].sort((a, b) => a.first - b.first);
  for (const b of sorted) if (b.through === b.bytes.length && b.first <= line) line = Math.max(line, b.last + 1);
  if (line > lines.length) return '';
  const gap = sorted.find(b => b.first <= line && line <= b.last && b.through < b.bytes.length);
  return gap ? `第 ${gap.first}–${gap.last} 行缺少连续字节或内容不符，需从 ByteOffset=${gap.through} 核对至 ${gap.bytes.length}`
    : `从第 ${line} 行起缺少完整读回或字节内容不符`;
}

function checkOutput(info, file, text) {
  const { entry, completed } = info;
  const raw = rawResultBody(entry.content);
  const header = SAVED.exec(raw);
  if (!completed || entry.truncated_fields?.length || (entry.exit_code ?? entry.exitCode) !== 0 || !header ||
      /[?#]|(?:^|\/)\.\.(?:\/|$)/.test(header[1]) || !samePath(file, fileURLToPath(header[1]))) return false;
  const preview = raw.slice(header[0].length);
  const marker = /\r?\n<truncated (\d+) of (\d+) bytes from the middle of the output>\r?\n/.exec(preview);
  if (!marker || !marker.index || Number(marker[1]) < 1 || Number(marker[2]) !== Buffer.byteLength(text)) return false;
  const prefix = preview.slice(0, marker.index), suffix = preview.slice(marker.index + marker[0].length);
  return suffix.length > 0 && text.startsWith(prefix) && text.endsWith(suffix) &&
    Buffer.byteLength(prefix) + Number(marker[1]) + Buffer.byteLength(suffix) === Number(marker[2]);
}

function savedOutput(r, meta, reads) {
  const { memberDir, step } = meta;
  // 只访问由可信会话目录与步骤号确定的宿主原件，不按输出中的 URL 打开文件。
  const file = join(memberDir, 'steps', String(step), 'output.txt');
  const text = fileText(file);
  if (!checkOutput(meta, file, text) || commandExitCode(meta.entry.hostEnvelope ? taskBody(text) : text) !== 0) return { error: '退出码、路径或截断预览与落盘原件不符' };
  const parts = reads.filter(x => x.meta.step > step && x.r.at >= r.completedAt && samePath(file, x.meta.args.Path)).map(x => x.meta);
  const gap = coverage(text, parts);
  return gap ? { error: `output.txt ${gap}` } : { text };
}

// 只补同一根自己的验证回执，保留原调用时序、工作目录和终态；失败重试、跳过和业务报告仍由原门禁核对。
export function verificationReceipts(member, commands, checkpoint) {
  const reads = [];
  for (const r of member.receipts) {
    const meta = details.get(r);
    if (meta?.body && r.completedAt >= r.at && r.at >= checkpoint.at) reads.push({ r, meta });
  }
  return member.receipts.map(r => {
    if (r.name !== 'run_command' || !commands.has(r.command) || r.at < checkpoint.at || r.passed || r.started) return r;
    const info = details.get(r);
    if (!info?.entry || !(r.completedAt >= r.at)) return r;
    const gap = reason => ({ ...r, verificationGap: `步骤 ${info.step}：${reason}` });
    try {
      const { text, error } = savedOutput(r, info, reads);
      if (error) return gap(error);
      const outcome = testOutcome(text);
      return { ...r, ...acceptanceReceiptFields(text), passed: !outcome.skipped, ...outcome };
    } catch { return gap('缺少可核实的本会话输出原件'); }
  });
}

// 仅使用当前成员、同版检查点之后且签发之前的回执；时间戳仅到秒，步骤序号也要同向。
export function reviewReadbacks(member, checkpoint, report, root, targets, deleted, norm, baseHead) {
  const paths = [], gaps = [], verified = new Set();
  const end = details.get(report)?.step;
  if (!root || end == null) return { paths, gaps, verified };
  const reads = [], commands = [], pages = new Map();
  for (const r of member.receipts) {
    const meta = details.get(r);
    if (!meta || meta.step >= end || !(r.at >= checkpoint.at && r.completedAt >= r.at && r.completedAt <= report.at)) continue;
    if (meta.diff) { commands.push({ r, meta }); continue; }
    if (!meta.body) continue;
    reads.push({ r, meta });
    if (!r.path || !targets.has(norm(r.path)) || deleted.has(norm(r.path))) continue;
    const key = norm(r.path);
    if (!pages.has(key)) pages.set(key, { path: r.path, parts: [] });
    pages.get(key).parts.push(meta);
  }
  for (const [key, { path, parts }] of pages) {
    if (!parts.some(p => p.partial)) continue;
    try {
      const gap = coverage(fileText(join(root, path)), parts);
      if (!gap) paths.push(key);
      else gaps.push(`${displayName(path)}：${gap}`);
    } catch { gaps.push(`${displayName(path)}：无法核对分段字节，请逐段重读`); }
  }
  let gitDiff;
  for (const { r, meta } of commands) {
    const { step, diff } = meta;
    const target = diff.paths[0], key = norm(target);
    const prefix = `${displayName(target)}（命令步骤 ${step}）`;
    try {
      if (!deleted.has(key) || !targets.has(key)) {
        // 仅当严格只读 git diff 的全部目标均为本切片现存修改文件（非删除项且在 targets 内）时静默豁免，不报缺口亦不计入覆盖
        if (!deleted.has(key) && targets.has(key) && Array.isArray(r.safeReadOnlyDiffPaths) && r.safeReadOnlyDiffPaths.length > 0 &&
            r.safeReadOnlyDiffPaths.every(p => targets.has(norm(p)) && !deleted.has(norm(p)))) {
          continue;
        }
        gaps.push(`${prefix}：不是本次删除项`);
        continue;
      }
      const { text, error } = savedOutput(r, meta, reads);
      if (error) { gaps.push(`${prefix}：${error}`); continue; }
      gitDiff ??= deletionPatchReader(root, baseHead);
      const patch = gitDiff(target, diff.fromHead);
      if (!/^deleted file mode /m.test(patch) || !/^\+\+\+ \/dev\/null\r?\n@@ /m.test(patch) ||
          newline(text) !== 'Command exited with code 0.\n\nCommand output:\n' + newline(patch)) {
        gaps.push(`${prefix}：落盘补丁与本仓库删除差异不一致`); continue;
      }
      verified.add(r);
      paths.push(key);
    } catch { gaps.push(`${prefix}：无法核实本成员的落盘补丁或工作树差异`); }
  }
  return { paths, gaps, verified };
}
