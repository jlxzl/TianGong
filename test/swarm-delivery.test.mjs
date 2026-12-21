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
  const slice = { id: 'S', owner: writer.name, tier: 'L1', writeScopes: ['src/'], verifyCmd: 'node verify.mjs' };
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
    [move + '; Remove-Item -LiteralPath outside.txt', {}, false], [move.replace('file-0', '$name'), {}, false],
    ['Move-Item src/file-36.cs src/file-0.cs -Destination', {}, false],
    ['Move-Item src/file-36.cs src/file-0.cs -LiteralPath', {}, false]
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

test('删除命令尾随白名单只读目录检查、&& 拼接、空 Cwd 相对路径与目录内 error 文件名不误杀，越界检查与非白名单仍拒绝', () => {
  const mkDeletedSample = (cmd, { cwd = workspaceRoot, content = success } = {}) => {
    const s = supplement(sample());
    const writer = s.members[1];
    writer.receipts = writer.receipts.filter(r => r.name !== 'run_command');
    writer.receipts.push(...pair('run_command', cwd ? { CommandLine: cmd, Cwd: cwd } : { CommandLine: cmd }, content, 6000));
    return s;
  };
  const delPaths = Array.from({ length: 5 }, (_, i) => `src/file-${36 + i}.cs`);
  const delWithGci = [
    ...delPaths.map(p => `Remove-Item -LiteralPath "${join(workspaceRoot, p)}" -ErrorAction SilentlyContinue`),
    `Get-ChildItem -LiteralPath "${join(workspaceRoot, 'src')}" -ErrorAction SilentlyContinue`
  ].join('; ');
  const gciListingWithErrorFile = [
    'Command exited with code 0.',
    '',
    'Command output:',
    '-a----        2026/12/21     20:15           1234 error.ts',
    '-a----        2026/12/21     20:15            512 access-denied.vue'
  ].join('\n');
  for (const [label, cmd, opts, ok] of [
    ['Remove-Item 尾随 Get-ChildItem 且列出 error 文件名', delWithGci, { cwd: '', content: gciListingWithErrorFile }, true],
    ['&& 拼接无 Cwd 相对路径 Remove-Item + Test-Path', delPaths.map(p => `Remove-Item -LiteralPath "${p}" -Force`).join(' && ') + ' && Test-Path -LiteralPath "src"', { cwd: '' }, true],
    ['git -C 绝对路径 rm 多文件', `git -C "${workspaceRoot}" rm -- ${delPaths.join(' ')}`, { cwd: '' }, true],
    ['真实 PowerShell 报错输出仍拒绝', delWithGci, { cwd: '', content: 'Command exited with code 0.\n\nRemove-Item : Access is denied.' }, false],
    ['以 d 开头英文报错行不被误当目录列表跳过', delWithGci, { cwd: '', content: 'Command exited with code 0.\n\ndeleted 1 file, error occurred' }, false],
    ['Get-ChildItem 仓外路径拒绝', `${delPaths.map(p => `Remove-Item -LiteralPath "${p}"`).join('; ')}; Get-ChildItem -LiteralPath "../outside"`, { cwd: '' }, false],
    ['Remove-Item 递归参数拒绝', delPaths.map(p => `Remove-Item -Recurse -LiteralPath "${p}"`).join('; '), { cwd: '' }, false],
    ['尾随 Write-Host 仍拒绝', `${delPaths.map(p => `Remove-Item -LiteralPath "${p}"`).join('; ')}; Write-Host ok`, { cwd: '' }, false]
  ]) {
    const s = mkDeletedSample(cmd, opts);
    for (const check of [evaluateSliceEvidence, evaluateBlueprintEvidence]) {
      assert.equal(check(s).ok, ok, label);
    }
  }
});

test('包管理器安装命令精确归属同目录锁文件变更：支持同步与后台任务，拒绝 frozen、仓外路径、未授权与越界改锁', () => {
  const mkLockSample = ({ lockRel = 'web/pnpm-lock.yaml', scope = ['src/', 'web/'], lockChanged = true, cmd, cwd = '', bg = false, writerIdx = 1, content = success } = {}) => {
    const s = sample();
    s.slice.writeScopes = scope;
    if (lockChanged) {
      s.snapshot.files = [...s.snapshot.files, lockRel];
      s.snapshot.scopedFiles = s.snapshot.files.filter(f => match(f, scope));
    } else {
      s.snapshot.scopedFiles = [...s.snapshot.files];
    }
    supplement(s);
    if (cmd) {
      let receipts;
      if (bg) {
        receipts = collectBlueprintReceipts([
          { type: 'PLANNER_RESPONSE', created_at: new Date(6000).toISOString(), tool_calls: [{ name: 'run_command', args: cwd ? { CommandLine: cmd, Cwd: cwd } : { CommandLine: cmd } }] },
          { type: 'GENERIC', created_at: new Date(6001).toISOString(), status: 'DONE', content: 'Tool is running as a background task with task id: task-lock-1' },
          { type: 'TASK_COMPLETION', created_at: new Date(6500).toISOString(), task_id: 'task-lock-1', exit_code: 0, content: 'Command exited with code 0.\n\n[WARN] peer optional' }
        ], workspaceRoot);
      } else {
        receipts = pair('run_command', cwd ? { CommandLine: cmd, Cwd: cwd } : { CommandLine: cmd }, content, 6000);
      }
      s.members[writerIdx].receipts.push(...receipts);
    }
    return s;
  };

  // 正向：pnpm --dir (含 [WARN] 和包名含 error)、后台完成、npm --prefix、yarn --cwd、bun --cwd
  for (const [label, opts] of [
    ['pnpm --dir 同步安装归属 web/pnpm-lock.yaml', { cmd: 'pnpm --dir web install --offline', content: 'Command exited with code 0.\n\n[WARN] es-errors optional peer\nDone in 2.1s' }],
    ['pnpm --dir=sub 后台异步完成归属', { cmd: 'pnpm --dir=web add @bozhon/auth@^1.0.0', bg: true }],
    ['npm --prefix 归属 package-lock.json', { lockRel: 'web/package-lock.json', cmd: 'npm --prefix web install --no-audit' }],
    ['yarn --cwd 归属 yarn.lock', { lockRel: 'web/yarn.lock', cmd: 'yarn --cwd web install --offline' }],
    ['bun --cwd 归属 bun.lock', { lockRel: 'web/bun.lock', cmd: 'bun --cwd web install' }]
  ]) {
    const s = mkLockSample(opts);
    for (const check of [evaluateSliceEvidence, evaluateBlueprintEvidence]) {
      const res = check(s);
      assert.ok(res.ok, `${label}: ${res.message}`);
    }
  }

  // 正向无误伤：锁文件根本未变动时，即便范围不含 web/，跑 pnpm install 也不误判越界写入
  {
    const s = mkLockSample({ lockRel: 'web/pnpm-lock.yaml', scope: ['src/'], lockChanged: false, cmd: 'pnpm --dir web install --offline' });
    for (const check of [evaluateSliceEvidence, evaluateBlueprintEvidence]) {
      const res = check(s);
      assert.ok(res.ok, `未改锁不误报越界: ${res.message}`);
    }
  }

  // 负向：frozen-lockfile、禁锁标志（含空格与 =0）、反演标志、--config.*、npm ci、仓外/波浪号/splatting、非安装命令均不得背书锁文件
  for (const [label, cmd, lockRel = 'web/pnpm-lock.yaml'] of [
    ['--frozen-lockfile 不得背书', 'pnpm --dir web install --frozen-lockfile'],
    ['--no-frozen-lockfile=false 反演不得背书', 'pnpm --dir web install --no-frozen-lockfile=false'],
    ['--lockfile false 空格分隔不得背书', 'pnpm --dir web install --lockfile false'],
    ['--lockfile=0 不得背书', 'pnpm --dir web install --lockfile=0'],
    ['--no-lockfile 不得背书', 'pnpm --dir web install --no-lockfile'],
    ['--config.lockfile=false 不得背书', 'pnpm --dir web install --config.lockfile=false'],
    ['npm --package-lock false 空格分隔不得背书', 'npm --prefix web install --package-lock false', 'web/package-lock.json'],
    ['npm --tag install run build 不得误判子命令', 'npm --prefix web --tag install run build', 'web/package-lock.json'],
    ['npm ci 不得背书', 'npm --prefix web ci', 'web/package-lock.json'],
    ['yarn --pure-lockfile 不得背书', 'yarn --cwd web install --pure-lockfile', 'web/yarn.lock'],
    ['yarn --no-lockfile 不得背书', 'yarn --cwd web install --no-lockfile', 'web/yarn.lock'],
    ['yarn --no-immutable=false 反演不得背书', 'yarn --cwd web install --no-immutable=false', 'web/yarn.lock'],
    ['裸 yarn 非白名单标志不背书', 'yarn --cwd web --check-files', 'web/yarn.lock'],
    ['PowerShell splatting @var 拒绝', 'pnpm --dir web install @splat'],
    ['无引号 ~/ 拒绝', 'pnpm --dir ~/outside install'],
    ['仓外 --dir 拒绝', 'pnpm --dir ../outside install'],
    ['管道拼接拒绝', 'pnpm --dir web install | cat'],
    ['分号拼接拒绝', 'pnpm --dir web install; Write-Host ok'],
    ['非安装子命令不背书', 'pnpm --dir web run build']
  ]) {
    const s = mkLockSample({ lockRel, cmd });
    const sliceRes = evaluateSliceEvidence(s);
    assert.equal(sliceRes.ok, false, label);
    assert.match(sliceRes.message, /归属不明/, label);
    assert.equal(evaluateBlueprintEvidence(s).ok, false, label);
  }

  // 负向已删锁文件：锁文件处于 deletedFiles 时，pnpm install 不得为其背书
  {
    const s = mkLockSample({ lockRel: 'web/pnpm-lock.yaml', scope: ['src/', 'web/'], lockChanged: true, cmd: 'pnpm --dir web install --offline' });
    s.snapshot.deletedFiles = [...s.snapshot.deletedFiles, 'web/pnpm-lock.yaml'];
    const sliceRes = evaluateSliceEvidence(s);
    assert.equal(sliceRes.ok, false);
    assert.match(sliceRes.message, /归属不明/);
    assert.equal(evaluateBlueprintEvidence(s).ok, false);
  }

  // 负向越界（含仅落在 unrelatedChangedFiles 的切片快照）：切片 writeScopes 不含 web/ 时必须判越界拦截
  {
    const s = mkLockSample({ lockRel: 'web/pnpm-lock.yaml', scope: ['src/'], lockChanged: true, cmd: 'pnpm --dir web install --offline' });
    const bpRes = evaluateBlueprintEvidence(s);
    assert.equal(bpRes.ok, false);
    assert.match(bpRes.message, /越界/);

    const sliceOnly = mkLockSample({ lockRel: 'web/pnpm-lock.yaml', scope: ['src/'], lockChanged: false, cmd: 'pnpm --dir web install --offline' });
    sliceOnly.snapshot.unrelatedChangedFiles = ['web/pnpm-lock.yaml'];
    const sliceRes = evaluateSliceEvidence(sliceOnly);
    assert.equal(sliceRes.ok, false);
    assert.match(sliceRes.message, /越界写入/);
  }

  // 负向未授权成员：非授权成员借 pnpm install 改动切片内锁文件 -> 必须拦截并识别为未获授权写入者
  {
    const s = mkLockSample({ lockRel: 'web/pnpm-lock.yaml', scope: ['src/', 'web/'], lockChanged: true, cmd: 'pnpm --dir web install --offline' });
    const rogue = member('rogue-worker', 'rogue');
    rogue.receipts.push(...pair('run_command', { CommandLine: 'pnpm --dir web install --offline' }, success, 6100));
    s.members.push(rogue);
    const sliceRes = evaluateSliceEvidence(s);
    assert.equal(sliceRes.ok, false);
    assert.match(sliceRes.message, /未获授权/);
  }

  // 负向主规划零写锁：即便合法作者已有锁文件回执，主规划再跑可写 pnpm install 仍必须触发主规划边界拦截（杜绝假阳性）
  {
    const s = mkLockSample({ lockRel: 'web/pnpm-lock.yaml', scope: ['src/', 'web/'], lockChanged: true, cmd: 'pnpm --dir web install --offline', writerIdx: 1 });
    s.members[0].receipts.push(...pair('run_command', { CommandLine: 'pnpm --dir web install --offline' }, success, 6200));
    for (const check of [evaluateSliceEvidence, evaluateBlueprintEvidence]) {
      const res = check(s);
      assert.equal(res.ok, false, '主规划不得借 pnpm install 写入业务锁文件');
      assert.match(res.message, /主规划/);
    }
  }
});
