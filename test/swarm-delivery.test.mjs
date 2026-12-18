import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collectBlueprintReceipts, evaluateBlueprintEvidence, evaluateSliceEvidence } from '../src/core/blueprint-evidence.mjs';
import { matchPathToScopes as match } from '../src/core/blueprint.mjs';

const workspaceRoot = join(tmpdir(), 'tg-delivery');
const hash = id => createHash('sha256').update(JSON.stringify(id)).digest('hex');
const digest = hash('snapshot');
const success = 'Command exited with code 0.\n\nNo output from the command.';
const body = 'A pre-tool hook changed the arguments of this tool call before it ran. Changed: brief.\n\n' +
  JSON.stringify({ status: 'added', name: 'freeze', conversation_id: 'child', note: '已创建' });
function pair(name, args, content, at = 2000, patch = {}) {
  return collectBlueprintReceipts([
    { type: 'PLANNER_RESPONSE', created_at: new Date(at).toISOString(), tool_calls: [{ name, args }] },
    { type: 'GENERIC', created_at: new Date(at + 1).toISOString(), status: 'DONE', content, ...patch }
  ], workspaceRoot);
}
const command = (CommandLine, content = success, patch) => pair('run_command', { CommandLine, Cwd: workspaceRoot }, content, 6000, patch);
const member = (name, id = name) => ({ name, id: hash(id), parent: 'root', models: ['core'], idle: true, killed: false, tools: [], receipts: [] });
const report = (name, first, files) => ({ ...member(name), first, tools: ['read_file', 'post_message'], receipts: [
  ...files.map(path => ({ name: 'read_file', path, range: [1, 2, 2], at: first + 1, passed: true })),
  { name: 'post_message', at: first + 2, passed: true, report: `TG-REVIEW ${digest} PASS 0/0/0\n已逐项检查字段、边界条件和反向依赖。` }
] });
// 真实故障的脱敏结构：无编号派工、补注、确认、36 个写入、5 个字面路径删除、审查者自行编译。
function sample() {
  const files = Array.from({ length: 41 }, (_, i) => `src/file-${i}.cs`), deletedFiles = files.slice(36);
  const root = member('leader', 'root'); root.parent = '';
  root.receipts = pair('swarm', { action: 'add', name: 'freeze' }, body);
  const writer = member('freeze', 'child');
  writer.descriptor = { typeName: 'worker', role: 'Swarm Worker (freeze)' };
  writer.receipts = files.slice(0, 36).map(path => ({ name: 'write_file', path, at: 5000, passed: true }));
  writer.receipts.push(...command(deletedFiles.map(path => `Remove-Item -LiteralPath "${join(workspaceRoot, path)}" -Force`).join(';\n')));
  const review = report('reviewer-1', 9000, files.slice(0, 34));
  review.tools.push('run_command', 'manage_task');
  review.receipts.push(...command('dotnet build'), ...pair('manage_task', { Action: 'status', TaskId: '1' }, 'Done'));
  const slice = { id: 'S', owner: writer.name, tier: 'L1', writeScopes: ['src/'], verifyCmd: 'git status --short' };
  return { root: 'root', members: [root, writer, review], match, workspaceRoot, slice, roles: { codeReviewer: 'core', l1Core: 'core' },
    phase: { stages: { build: { waves: [{ slices: [slice] }] }, review: { requireCleanFinalAudit: true }, verify: {}, land: {} } },
    attempts: [{ sliceId: 'S', rootConversationId: 'root', mode: 'freeze', memberName: writer.name, memberIdentity: writer.id,
      status: 'handed_back', requestedAt: 2900, confirmedAt: 4000, endedAt: 8000, requestId: 'request' }],
    snapshot: { ok: true, digest, files, deletedFiles, frozenAt: 1000 }, checkpoint: { digest, at: 8000 }, requireFinal: true, stage: 'review' };
}
function supplement(s) {
  const files = s.snapshot.files, live = files.filter(f => !s.snapshot.deletedFiles.includes(f));
  for (const [name, at] of [['reviewer-2', 12000], ['final-1', 14000]]) {
    const reviewer = report(name, at, live);
    for (const f of s.snapshot.deletedFiles) {
      reviewer.tools.push('run_command');
      reviewer.receipts.unshift(...pair('run_command', { Cwd: workspaceRoot, CommandLine: `git diff --no-ext-diff --no-textconv --no-renames HEAD -- ${f}` },
        `Command exited with code 0.\n\nCommand output:\ndiff --git a/${f} b/${f}\ndeleted file mode 100644\n--- a/${f}\n+++ /dev/null\n@@ -1 +0,0 @@\n-old`, at));
    }
    s.members.push(reviewer);
  }
  s.members[0].receipts.push(...pair('run_command', { CommandLine: s.slice.verifyCmd }, success, 16000));
  return s;
}

test('真实结构：身份和删除有据，一次列出不可采信的审查、终审及机检；原快照可重新独立补审', () => {
  const s = sample(), before = structuredClone(s.snapshot);
  const r = evaluateSliceEvidence(s);
  assert.equal(r.code, 'EVIDENCE_INCOMPLETE');
  assert.doesNotMatch(r.message, /未获授权|归属不明/);
  for (const term of ['run_command', '复核', '终审', '主规划']) assert.ok(r.message.includes(term), r.message);
  assert.deepEqual(s.snapshot, before);
  supplement(s);
  for (const evaluate of [evaluateSliceEvidence, evaluateBlueprintEvidence]) {
    const proof = evaluate(s);
    assert.ok(proof.ok, proof.message);
    assert.deepEqual(proof.authors, [hash('child')]);
    assert.deepEqual(proof.reviewers, [hash('reviewer-2'), hash('final-1')]);
  }
});

test('同名、串根、错号、截断、假描述、未确认、重复创建均不能冒充 Swarm 作者', () => {
  for (const change of [
    s => { s.members[1].id = hash('other'); }, s => { s.members[1].parent = 'other'; },
    s => { s.members[1].descriptor.role = 'Swarm Worker (other)'; }, s => { s.members[1].descriptor.typeName = 'research'; },
    s => { s.attempts[0].memberIdentity = hash('other'); }, s => { s.attempts[0].rootConversationId = 'other'; },
    s => { s.attempts[0].status = 'aborted'; }, s => { s.attempts[0].confirmedAt = 0; },
    s => { s.members[1].receipts[0].at = 1100; }, s => { s.members[1].receipts[0].at = 10000; },
    s => { s.members[0].receipts[0].swarm.request = 'wrong'; }, s => { s.attempts[0].requestedAt = 1; },
    s => { s.members[0].receipts.push(s.members[0].receipts[0]); },
    s => { s.members[0].receipts[0] = pair('swarm', { action: 'add', name: 'freeze' }, body, 2000, { truncated_fields: ['content'] })[0]; },
    s => { s.members[0].receipts[0] = pair('swarm', { action: 'add', name: 'freeze' }, body.replace('child','other'))[0]; }
  ]) {
    const s = supplement(sample()); change(s);
    for (const check of [evaluateSliceEvidence, evaluateBlueprintEvidence]) assert.equal(check(s).ok, false, String(change));
  }
});

test('移动两端与删除必须命中同版快照，命令失败、混入脚本和范围外写入均拒绝', () => {
  const move = 'Move-Item -LiteralPath "src/file-36.cs" -Destination "src/file-0.cs"';
  for (const [cmd, patch, ok] of [
    [move, {}, true], ['git mv -- src/file-36.cs src/file-0.cs', {}, true],
    [move, { exit_code: 1 }, false], [move, { truncated_fields: ['content'] }, false],
    [move.replace('file-36', 'file-35'), {}, false], [move.replace('file-0', 'file-39'), {}, false],
    [move.replace('src/file-0', '../file-0'), {}, false], [move + '; Write-Host ok', {}, false],
    [move + '; Remove-Item -LiteralPath outside.txt', {}, false], [move.replace('file-0', '$name'), {}, false]
  ]) {
    const s = supplement(sample()), writer = s.members[1];
    writer.receipts = writer.receipts.filter(r => r.path !== 'src/file-0.cs');
    writer.receipts.push(...command(cmd, success, patch));
    for (const check of [evaluateSliceEvidence, evaluateBlueprintEvidence]) assert.equal(check(s).ok, ok, cmd);
  }
  for (const change of [
    s => s.snapshot.deletedFiles.pop(),
    s => { s.members[1].receipts.at(-1).at = 100; },
    s => { s.members[1].receipts.at(-1).passed = false; },
    s => { s.members[0].receipts.push(...command('git rm -- src/file-36.cs')); }
  ]) {
    const s = supplement(sample()); change(s);
    for (const check of [evaluateSliceEvidence, evaluateBlueprintEvidence]) assert.equal(check(s).ok, false, String(change));
  }
});

test('审查只认可配对、完整且限定仓库的差异和任务状态；拒绝改报、缺失终审与旧机检', () => {
  for (const [extra, ok] of [
    [pair('manage_task', { Action: 'status', TaskId: '1' }, 'Done'), true],
    [pair('manage_task', { Action: 'cancel', TaskId: '1' }, 'Done'), false],
    [command('git diff --no-ext-diff --no-textconv --no-renames HEAD -- src/file-1.cs'), true],
    [command('git diff --no-ext-diff --no-textconv --no-renames HEAD -- src/file-1.cs; dotnet build'), false],
    [command('git diff --no-ext-diff --no-textconv --no-renames --output=result HEAD -- src/file-1.cs'), false],
    [command('git -C ../elsewhere diff --no-ext-diff --no-textconv --no-renames HEAD -- src/file-1.cs'), false],
    [command('git diff --no-ext-diff --no-textconv --no-renames HEAD -- src/file-1.cs', success, { exit_code: 1 }), false]
  ]) {
    const s = supplement(sample()), reviewer = s.members[3];
    reviewer.tools.push(extra[0].name); reviewer.receipts.push(...extra);
    for (const check of [evaluateSliceEvidence, evaluateBlueprintEvidence]) assert.equal(check(s).ok, ok, extra[0].command);
  }
  for (const change of [
    s => { s.members[2].receipts.find(r => r.report).report = `TG-REVIEW ${digest} FAIL\n发现错误`; },
    s => s.members[3].tools.push('run_command'), s => s.members[3].receipts.shift(),
    s => { s.members[4].first = 11000; }, s => s.members.pop(),
    s => { s.members[0].receipts.at(-1).at = 7999; }
  ]) {
    const s = supplement(sample()); change(s);
    assert.equal(evaluateSliceEvidence(s).ok, false, String(change));
  }
});
