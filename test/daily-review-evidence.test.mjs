import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import {
  extractBatchSearchDiffEvidence,
  extractBatchSearchHeadShowEvidence,
  extractBatchSearchSpillInfo,
  extractReadFileDeliveredSpillChunk,
  findUncoveredRanges,
  formatUncoveredGapLabel,
  inspectWorkspaceDiffTargets,
  isSafeCommittedHeadShowPattern,
  locatePostReviewEditSpans,
  parsePartialReadDeliveredRange,
  parseUnifiedDiffHunks,
  reconstructSpillReadText,
  resolvePartialReadCoverage,
  validateCommittedHeadShowCommand,
  validateWorkingTreeGitDiffCommand,
  verifyFileReviewCoverage
} from '../src/core/daily-review-evidence.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { collectBlueprintReceipts, evaluateSliceEvidence, unverifiedReviewFiles } from '../src/core/blueprint-evidence.mjs';
import { matchPathToScopes } from '../src/core/blueprint.mjs';

function createGitDailyReviewEnv(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-dr-ev-'));
  const workspaceRoot = join(root, 'repo');
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });

  const git = (...args) => execFileSync('git', ['-C', workspaceRoot, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  git('init', '-q');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.invalid');

  const sumDb = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      agent_name text NOT NULL DEFAULT '',
      parent_conversation_id text NOT NULL DEFAULT '',
      killed numeric NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT '',
      last_modified_time datetime NOT NULL DEFAULT ''
    );
  `);
  t.after(() => {
    try { sumDb.close(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  });

  const addConv = (id, { agentName = '', parentId = '', status = 'CASCADE_RUN_STATUS_IDLE' } = {}) => {
    sumDb
      .prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, agentName, parentId, 0, status, '2026-12-19 12:00:00');
  };

  const writeMainTranscript = (convId, entries) => {
    const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'transcript.jsonl');
    writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    return file;
  };

  const registerReviewer = (parentId, subId, { role = 'Code Reviewer', typeName = 'research', entries = [] } = {}) => {
    addConv(subId, { agentName: typeName, parentId });
    const subDir = join(appDataDir, 'brain', parentId, '.system_generated', 'subagents');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, `${subId}.json`), JSON.stringify({
      conversationId: subId,
      spawnStepIndex: 10,
      subagentDescriptor: { role, typeName }
    }), 'utf8');
    const logsDir = join(appDataDir, 'brain', subId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(join(logsDir, 'transcript_full.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  };

  return { root, workspaceRoot, dataDir, appDataDir, git, addConv, writeMainTranscript, registerReviewer };
}

const ts = (sec) => new Date(Date.parse('2026-12-19T06:00:00Z') + sec * 1000).toISOString();

function makeToolTurn(step, sec, toolCalls) {
  return {
    type: 'PLANNER_RESPONSE',
    model: 'gemini-4-hydrogen-tiered-high',
    status: 'DONE',
    step_index: step,
    created_at: ts(sec),
    tool_calls: toolCalls
  };
}

function makeGeneric(step, sec, content) {
  return {
    type: 'GENERIC',
    status: 'DONE',
    step_index: step,
    created_at: ts(sec),
    content
  };
}

function makeReadLinesOutput(diskText, startLine, endLine) {
  const lines = diskText.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const s = Math.max(1, startLine);
  const e = Math.min(lines.length, endLine);
  const body = lines.slice(s - 1, e).map((l, idx) => `${s + idx}: ${l}`).join('\n');
  return `Showing lines ${s}-${e} of ${lines.length}\n${body}`;
}

test('大文件改动 hunk 精准核验：覆盖全部 hunk 放行、仅读文件头或漏 1 处 hunk 精准报行段、纯删除 hunk 须覆锚点行', (t) => {
  const env = createGitDailyReviewEnv(t);
  const rel = 'src/BigRepo.cs';
  const abs = join(env.workspaceRoot, rel);
  mkdirSync(join(env.workspaceRoot, 'src'), { recursive: true });

  // 构造 600 行既有基线文件并提交
  const baseLines = Array.from({ length: 600 }, (_, i) => `public int Field_${i + 1} = ${i + 1};`);
  writeFileSync(abs, baseLines.join('\n') + '\n', 'utf8');
  env.git('add', '--', rel);
  env.git('commit', '-qm', 'baseline');

  // 修改 L150、L480 两处，并在 L550 附近做纯删除
  const edited = baseLines.slice();
  edited[149] = 'public int Field_150 = 1500; // changed A';
  edited[479] = 'public int Field_480 = 4800; // changed B';
  edited.splice(549, 2); // 纯删除 L550-551
  const newDiskText = edited.join('\n') + '\n';
  writeFileSync(abs, newDiskText, 'utf8');

  const convId = 'c-big-hunks';
  const subId = 'sub-big-hunks';
  env.addConv(convId);
  const mainEntries = [
    { type: 'USER_INPUT', step_index: 1, created_at: ts(1) },
    makeToolTurn(2, 2, [{
      name: 'edit_file',
      args: { Path: rel, Target: baseLines.slice(148, 151).join('\n'), Replacement: edited.slice(148, 151).join('\n') }
    }]),
    makeToolTurn(3, 3, [{
      name: 'edit_file',
      args: { Path: rel, Target: baseLines.slice(478, 481).join('\n'), Replacement: edited.slice(478, 481).join('\n') }
    }]),
    makeToolTurn(4, 4, [{
      name: 'edit_file',
      args: { Path: rel, Target: baseLines.slice(548, 553).join('\n'), Replacement: edited.slice(548, 551).join('\n') }
    }]),
    // 加一个凑够 60 行的编辑锚点以稳妥过阈值
    makeToolTurn(5, 5, [{
      name: 'edit_file',
      args: { Path: rel, Target: 'x', Replacement: Array.from({ length: 65 }, (_, i) => `// pad ${i}`).join('\n') }
    }]),
    makeToolTurn(6, 10, [{
      name: 'invoke_subagent',
      args: { TypeName: 'research', Role: 'Code Reviewer', Prompt: '请独立盲审 BigRepo.cs 本次改动与边界风险', Model: 'flash' }
    }]),
    makeGeneric(7, 11, `Created the following subagent:\n${JSON.stringify({ conversationId: subId }, null, 2)}\nThe subagent will send you a message when it has completed its task.`)
  ];
  env.writeMainTranscript(convId, mainEntries);

  const runStop = (tag = '') => dispatchHookEvent('Stop', {
    conversationId: convId + tag,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '#skip-verify'
  }, { ...env, now: Date.parse('2026-12-19T06:05:00Z') });

  // 1) 反敷衍：只读文件头部 L1-50 -> 必须拦截并报出全部 3 处未覆行段
  env.registerReviewer(convId, subId, {
    entries: [
      makeToolTurn(1, 15, [{ name: 'read_file', args: { Path: abs, StartLine: 1, EndLine: 50 } }]),
      makeGeneric(2, 16, makeReadLinesOutput(newDiskText, 1, 50)),
      makeToolTurn(3, 20, [{ name: 'send_message', args: { Recipient: convId, Message: '已审完，0 缺陷' } }]),
      makeGeneric(4, 21, 'Sent message.')
    ]
  });
  const hitHeaderOnly = runStop();
  assert.equal(hitHeaderOnly.decision, 'continue');
  assert.match(hitHeaderOnly.reason, /BigRepo\.cs \(L150, L480, L549/);

  // 2) 覆盖 L150 与 L480，但漏掉纯删除锚点 L549-550 -> 精准报漏审 L549-550
  const convId2 = 'c-big-hunks-2';
  const subId2 = 'sub-big-hunks-2';
  env.addConv(convId2);
  const mainEntries2 = mainEntries.map((e) => JSON.parse(JSON.stringify(e).replaceAll(subId, subId2)));
  env.writeMainTranscript(convId2, mainEntries2);
  env.registerReviewer(convId2, subId2, {
    entries: [
      makeToolTurn(1, 15, [
        { name: 'read_file', args: { Path: abs, StartLine: 140, EndLine: 165 } },
        { name: 'read_file', args: { Path: abs, StartLine: 470, EndLine: 495 } }
      ]),
      makeGeneric(2, 16, makeReadLinesOutput(newDiskText, 140, 165)),
      makeGeneric(3, 17, makeReadLinesOutput(newDiskText, 470, 495)),
      makeToolTurn(4, 20, [{ name: 'send_message', args: { Recipient: convId2, Message: '已核对 L150 与 L480，无问题' } }]),
      makeGeneric(5, 21, 'Sent message.')
    ]
  });
  const hitMissDelete = dispatchHookEvent('Stop', {
    conversationId: convId2,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '#skip-verify'
  }, { ...env, now: Date.parse('2026-12-19T06:05:00Z') });
  assert.equal(hitMissDelete.decision, 'continue');
  assert.match(hitMissDelete.reason, /BigRepo\.cs \(L549/);
  assert.doesNotMatch(hitMissDelete.reason, /L150|L480/);

  // 3) 补齐纯删除锚点 L545-555（仍远未整文件读 600 行）-> 全部改动 hunk 100% 覆盖 -> 放行
  env.registerReviewer(convId2, subId2, {
    entries: [
      makeToolTurn(1, 15, [
        { name: 'read_file', args: { Path: abs, StartLine: 140, EndLine: 165 } },
        { name: 'read_file', args: { Path: abs, StartLine: 470, EndLine: 495 } },
        { name: 'read_file', args: { Path: abs, StartLine: 545, EndLine: 555 } }
      ]),
      makeGeneric(2, 16, makeReadLinesOutput(newDiskText, 140, 165)),
      makeGeneric(3, 17, makeReadLinesOutput(newDiskText, 470, 495)),
      makeGeneric(4, 18, makeReadLinesOutput(newDiskText, 545, 555)),
      makeToolTurn(5, 20, [{ name: 'send_message', args: { Recipient: convId2, Message: '全部 3 处改动及删除上下文已复核清零' } }]),
      makeGeneric(6, 21, 'Sent message.')
    ]
  });
  const passAll = dispatchHookEvent('Stop', {
    conversationId: convId2,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '#skip-verify'
  }, { ...env, now: Date.parse('2026-12-19T06:05:10Z') });
  assert.deepEqual(passAll, {});
});

test('Partial read 完整送达行提取、半行截断剔除与 ByteOffset 续页合并，且不放宽 Swarm 工程终审', () => {
  const fullBlock = '1: first line\n2: second line\n3: third line\n4: fourth line';
  const totalBytes = Buffer.byteLength(fullBlock);
  // 截断在 "3: thi" 中间（无换行）：只完整送达 1-2 行，第 3 行半行必须被剔除
  const cut = Buffer.byteLength('1: first line\n2: second line\n3: thi');
  const page1Body =
    `Partial read (lines 1-4 of 10). Showing bytes 0-${cut} of ${totalBytes} in this line range, truncated at the ${cut}-byte limit. ` +
    `To read the rest of this line range, call this tool again with the same StartLine and EndLine and ByteOffset=${cut}.\n` +
    fullBlock.slice(0, cut);
  const p1 = parsePartialReadDeliveredRange(page1Body, { StartLine: 1, EndLine: 4 });
  assert.ok(p1);
  assert.deepEqual(p1.deliveredRange, [1, 2], '半行截断的第 3 行绝不能算作完整送达');

  // 续页读取剩余字节：单页因 byteStart>0 丢首行半行仅得 [4, 4]，但两页字节连续拼满 0..totalBytes -> 合并覆盖整块 [1, 4]
  const page2Body =
    `Partial read (lines 1-4 of 10). Showing bytes ${cut}-${totalBytes} of ${totalBytes} in this line range.\n` +
    fullBlock.slice(cut);
  const p2 = parsePartialReadDeliveredRange(page2Body, { StartLine: 1, EndLine: 4, ByteOffset: cut });
  assert.ok(p2);
  assert.deepEqual(p2.deliveredRange, [4, 4]);

  const covSingle = resolvePartialReadCoverage([p1]);
  assert.deepEqual(covSingle.ranges, [[1, 2]]);
  const covMerged = resolvePartialReadCoverage([p1, p2]);
  assert.deepEqual(covMerged.ranges, [[1, 4]]);
  assert.equal(covMerged.totalLines, 10);

  // 校验 StartLine / ByteOffset 参数伪造会被拒绝
  assert.equal(parsePartialReadDeliveredRange(page1Body, { StartLine: 2, EndLine: 4 }), null);
  assert.equal(parsePartialReadDeliveredRange(page2Body, { StartLine: 1, EndLine: 4, ByteOffset: 0 }), null);
});

test('fast_batch_search(type="git") 严格校验：完整 diff 生效、8.8KB 中途截断不放行残块、防 --stat/跨仓/历史提交/text 伪造', () => {
  const root = '/repo';
  const localFn = (_r, p) => String(p || '').replace(/^\/+/, '');

  const validDiff = [
    '## Query 1 [git] diff -- src/a.cs',
    'diff --git a/src/a.cs b/src/a.cs',
    '--- a/src/a.cs',
    '+++ b/src/a.cs',
    '@@ -10,2 +10,3 @@',
    ' keep1',
    '+added1',
    ' keep2',
    '## Query 2 [git] diff -- src/b.cs',
    'diff --git a/src/b.cs b/src/b.cs',
    '--- a/src/b.cs',
    '+++ b/src/b.cs',
    '@@ -20,3 +20,4 @@',
    ' ctx1',
    '+new1',
    '... [truncated at 8800 bytes]'
  ].join('\n');

  const res = extractBatchSearchDiffEvidence(
    {
      cwd: '/repo',
      queries: [
        { type: 'git', pattern: 'diff -- src/a.cs' },
        { type: 'git', pattern: 'diff -- src/b.cs' }
      ]
    },
    validDiff,
    root,
    localFn
  );
  // Query 1 的 hunk 完整呈现 -> 收录 [10, 12]；Query 2 中途被截断（newSeen=2 < newCount=4）-> 严禁收录
  assert.deepEqual(res.hunksByFile.get('src/a.cs'), [[10, 12]]);
  assert.equal(res.hunksByFile.has('src/b.cs'), false);

  // 反伪造 1：普通 text 搜索伪造 diff 文本绝不采信
  const spoofText = extractBatchSearchDiffEvidence(
    { cwd: '/repo', queries: [{ type: 'text', pattern: 'diff -- src/a.cs' }] },
    validDiff.replace('[git]', '[text]'),
    root,
    localFn
  );
  assert.equal(spoofText.hunksByFile.size, 0);

  // 反伪造 2：非白名单参数（--stat / -L / -S / -G / --cached / --staged / -R / --no-index / --dst-prefix / --relative / 历史提交）与跨仓/子目录/spec.path 均拒绝
  for (const badPattern of [
    'diff --stat -- src/a.cs',
    'diff --name-only HEAD',
    'diff -L 1,5:src/a.cs',
    'diff -S "foo" -- src/a.cs',
    'diff -G "foo" -- src/a.cs',
    'diff --cached -- src/a.cs',
    'diff --staged -- src/a.cs',
    'diff -R HEAD -- src/a.cs',
    'diff --no-index -- fake.cs src/a.cs',
    'diff --dst-prefix=b/other/ -- src/a.cs',
    'diff --relative -- src/a.cs',
    'diff HEAD~2 HEAD~1 -- src/a.cs',
    'diff main..feature -- src/a.cs'
  ]) {
    const body = validDiff.replace('diff -- src/a.cs', badPattern);
    const r = extractBatchSearchDiffEvidence(
      { cwd: '/repo', queries: [{ type: 'git', pattern: badPattern }] },
      body,
      root,
      localFn
    );
    assert.equal(r.hunksByFile.size, 0, `应拒绝不安全模式: ${badPattern}`);
  }

  for (const badArgs of [
    { cwd: '/other-repo', queries: [{ type: 'git', pattern: 'diff -- src/a.cs' }] },
    { cwd: '/repo/subdir', queries: [{ type: 'git', pattern: 'diff -- src/a.cs' }] },
    { cwd: '/repo', queries: [{ type: 'git', path: '../other-repo', pattern: 'diff -- src/a.cs' }] },
    { cwd: '/repo', queries: [{ type: 'git', path: 'subdir', pattern: 'diff -- src/a.cs' }] }
  ]) {
    const body = badArgs.queries[0].path
      ? validDiff.replace('diff -- src/a.cs', `diff -- src/a.cs (in ${badArgs.queries[0].path})`)
      : validDiff;
    const r = extractBatchSearchDiffEvidence(badArgs, body, root, localFn);
    assert.equal(r.hunksByFile.size, 0, `应拒绝跨仓或子目录查询: ${JSON.stringify(badArgs)}`);
  }

  // run_command 的 -C 跨仓/子目录参数同样拒绝
  assert.equal(validateWorkingTreeGitDiffCommand('git diff HEAD -- src/a.cs', '/repo', '/repo'), true);
  assert.equal(validateWorkingTreeGitDiffCommand('git -C /repo diff --unified=0 HEAD -- src/a.cs', '', '/repo'), true);
  assert.equal(validateWorkingTreeGitDiffCommand('git -C ../other-repo diff -- src/a.cs', '/repo', '/repo'), false);
  assert.equal(validateWorkingTreeGitDiffCommand('git -C /repo/sub diff -- src/a.cs', '/repo', '/repo'), false);
  assert.equal(validateWorkingTreeGitDiffCommand('git diff -S foo -- src/a.cs', '/repo', '/repo'), false);
  assert.equal(validateWorkingTreeGitDiffCommand('git diff --cached -- src/a.cs', '/repo', '/repo'), false);

  // 删除文件完整补丁可识别，半截删除补丁拒认
  const fullDel = [
    '--- a/src/old.cs',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-line1',
    '-line2'
  ].join('\n');
  assert.equal(parseUnifiedDiffHunks(fullDel, root, localFn).deletedFiles.has('src/old.cs'), true);
  const partialDel = fullDel.replace('\n-line2', '\n... [truncated]');
  assert.equal(parseUnifiedDiffHunks(partialDel, root, localFn).deletedFiles.has('src/old.cs'), false);
});

test('审后二次修改增量复核：新建文件与大文件行号偏移反推严格遵守行数不变量，单子代理多轮窗口零串台', (t) => {
  const env = createGitDailyReviewEnv(t);
  mkdirSync(join(env.workspaceRoot, 'src'), { recursive: true });

  // 1) 准备一个已跟踪大文件（300 行）并提交基线
  const bigRel = 'src/TrackedBig.cs';
  const bigAbs = join(env.workspaceRoot, bigRel);
  const bigBase = Array.from({ length: 300 }, (_, i) => `int v${i + 1} = ${i + 1};`);
  writeFileSync(bigAbs, bigBase.join('\n') + '\n', 'utf8');
  env.git('add', '--', bigRel);
  env.git('commit', '-qm', 'base');

  // R1 之前：改动 TrackedBig.cs L250，并新建未跟踪文件 NewCalc.cs（80 行）
  const newRel = 'src/NewCalc.cs';
  const newAbs = join(env.workspaceRoot, newRel);
  const newV1 = Array.from({ length: 80 }, (_, i) => `const c${i + 1} = ${i + 1};`);
  const newV1Text = newV1.join('\n') + '\n';

  const bigV1 = bigBase.slice();
  bigV1[249] = 'int v250 = 2500; // R1 edit';
  const bigV1Text = bigV1.join('\n') + '\n';

  // R1 之后（审后修复）：
  // - TrackedBig.cs 在 L100 插入 10 行（导致旧 L250 下移至 L260，总行 300 -> 310）
  // - NewCalc.cs 在 L65-70 精简删除 3 行（总行 80 -> 77）
  const bigTarget = bigV1.slice(98, 102).join('\n');
  const bigRepl = [
    bigV1[98],
    bigV1[99],
    ...Array.from({ length: 10 }, (_, i) => `int fix_${i + 1} = ${i + 1};`),
    bigV1[100],
    bigV1[101]
  ].join('\n');
  const bigV2Text = bigV1Text.replace(bigTarget, bigRepl);
  writeFileSync(bigAbs, bigV2Text, 'utf8');

  const newTarget = newV1.slice(64, 70).join('\n');
  const newRepl = [newV1[64], 'const fixed = 999;', newV1[69]].join('\n');
  const newV2Text = newV1Text.replace(newTarget, newRepl);
  writeFileSync(newAbs, newV2Text, 'utf8');

  const convId = 'c-inc-r2';
  const subId = 'sub-inc-r2';
  env.addConv(convId);
  const mainEntries = [
    { type: 'USER_INPUT', step_index: 1, created_at: ts(1) },
    makeToolTurn(2, 2, [{ name: 'write_file', args: { Path: newRel, Content: newV1Text } }]),
    makeToolTurn(3, 3, [{ name: 'edit_file', args: { Path: bigRel, Target: bigBase[249], Replacement: bigV1[249] } }]),
    // R1 派出
    makeToolTurn(4, 10, [{
      name: 'invoke_subagent',
      args: { TypeName: 'research', Role: 'Backend Auditor', Prompt: '请独立盲审 NewCalc.cs 与 TrackedBig.cs 改动', Model: 'flash' }
    }]),
    makeGeneric(5, 11, `Created the following subagent:\n${JSON.stringify({ conversationId: subId }, null, 2)}\nThe subagent will send you a message when it has completed its task.`),
    // R1 审后修复（超过 60 行或修改两文件）
    makeToolTurn(6, 30, [
      { name: 'edit_file', args: { Path: bigRel, Target: bigTarget, Replacement: bigRepl } },
      { name: 'edit_file', args: { Path: newRel, Target: newTarget, Replacement: newRepl } }
    ]),
    // R2 唤醒同一原审查员二次复核
    makeToolTurn(7, 40, [{
      name: 'send_message',
      args: { Recipient: subId, Message: '已修复上一轮缺陷，请作为原审查员二次复核补证最新改动' }
    }]),
    makeGeneric(8, 41, `Message sent to "${subId}".`)
  ];
  env.writeMainTranscript(convId, mainEntries);

  // 原审查员：
  // - R1 (t=15..25): 读完 NewCalc.cs 1..80 (V1)，读了 TrackedBig.cs L240..260 (V1)，在 t=25 回报
  // - R2 (t=45..55): 仅读 NewCalc.cs L60..77 (V2) 与 TrackedBig.cs L95..120 (V2)，未重读旧段落，在 t=55 回报
  env.registerReviewer(convId, subId, {
    role: 'Backend Auditor',
    entries: [
      makeToolTurn(1, 15, [
        { name: 'read_file', args: { Path: newAbs, StartLine: 1, EndLine: 80 } },
        { name: 'read_file', args: { Path: bigAbs, StartLine: 240, EndLine: 260 } }
      ]),
      makeGeneric(2, 16, makeReadLinesOutput(newV1Text, 1, 80)),
      makeGeneric(3, 17, makeReadLinesOutput(bigV1Text, 240, 260)),
      makeToolTurn(4, 25, [{ name: 'send_message', args: { Recipient: convId, Message: 'R1 检出 2 项缺陷' } }]),
      makeGeneric(5, 26, 'Sent message.'),
      makeToolTurn(6, 45, [
        { name: 'read_file', args: { Path: newAbs, StartLine: 60, EndLine: 77 } },
        { name: 'read_file', args: { Path: bigAbs, StartLine: 95, EndLine: 120 } }
      ]),
      makeGeneric(7, 46, makeReadLinesOutput(newV2Text, 60, 77)),
      makeGeneric(8, 47, makeReadLinesOutput(bigV2Text, 95, 120)),
      makeToolTurn(9, 55, [{ name: 'send_message', args: { Recipient: convId, Message: 'R2 二次复核清零 0/0/0' } }]),
      makeGeneric(10, 56, 'Sent message.')
    ]
  });

  const stopPass = dispatchHookEvent('Stop', {
    conversationId: convId,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '#skip-verify'
  }, { ...env, now: Date.parse('2026-12-19T06:05:00Z') });
  assert.deepEqual(stopPass, {}, 'R1 覆审前 + R2 覆审后增量 + 行数不变量成立应直接放行');

  // 破坏行数不变量：外部脚本向 NewCalc.cs 悄悄追加 2 行（不在 transcript 编辑中）-> 必须 Fail-Closed 拦截！
  writeFileSync(newAbs, newV2Text + 'const sneaky1 = 1;\nconst sneaky2 = 2;\n', 'utf8');
  const stopTampered = dispatchHookEvent('Stop', {
    conversationId: convId,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '#skip-verify'
  }, { ...env, now: Date.parse('2026-12-19T06:05:10Z') });
  assert.equal(stopTampered.decision, 'continue');
  assert.match(stopTampered.reason, /NewCalc\.cs/);
  assert.doesNotMatch(stopTampered.reason, /TrackedBig\.cs/);
});

test('工具函数边界：findUncoveredRanges、formatUncoveredGapLabel 与 locatePostReviewEditSpans', () => {
  assert.deepEqual(findUncoveredRanges([[10, 20], [50, 55]], [[1, 12], [15, 25]]), [[13, 14], [50, 55]]);
  assert.equal(formatUncoveredGapLabel('src/A.cs', [[12, 12], [30, 40]]), 'src/A.cs (L12, L30-40)');
  assert.equal(
    formatUncoveredGapLabel('src/A.cs', [[1, 2], [10, 12], [20, 22], [30, 32]]),
    'src/A.cs (L1-2, L10-12, L20-22, L30-32)'
  );
  // 超过 6 处时相邻行段（间隔 <= 30、跨度 <= 180）无损并拢，不隐藏尾部行号
  assert.equal(
    formatUncoveredGapLabel('src/session.mjs', [
      [472, 473], [488, 488], [495, 503], [510, 515],
      [652, 652], [654, 664], [674, 674], [682, 682], [695, 696], [698, 698]
    ]),
    'src/session.mjs (L472-515, L652-698)'
  );
  // 即使并拢后仍超过 8 段，也必须保留首尾行段，避免盲猜漏尾
  const scattered = Array.from({ length: 10 }, (_, i) => [i * 300 + 10, i * 300 + 12]);
  assert.equal(
    formatUncoveredGapLabel('src/Big.mjs', scattered),
    'src/Big.mjs (L10-12, L310-312, L610-612, L910-912, L1210-1212, ..., L2410-2412, L2710-2712 共 10 段)'
  );
  assert.equal(locatePostReviewEditSpans('a\nb\n', [{ isCreate: true, editSpans: [] }]).ok, false);
  assert.equal(locatePostReviewEditSpans('a\nb\n', [{ opaque: true, editSpans: [{ target: 'a', replacement: 'x' }] }]).ok, false);
});

test('端到端：research 审查员经 fast_batch_search(git diff) 与 Partial read 完整行协同覆盖大文件改动，Stop 放行', (t) => {
  const env = createGitDailyReviewEnv(t);
  mkdirSync(join(env.workspaceRoot, 'src'), { recursive: true });
  const relA = 'src/ViaBatchDiff.cs';
  const relB = 'src/ViaPartialRead.cs';
  const absA = join(env.workspaceRoot, relA);
  const absB = join(env.workspaceRoot, relB);

  const baseA = Array.from({ length: 120 }, (_, i) => `int a${i + 1} = ${i + 1};`);
  const baseB = Array.from({ length: 120 }, (_, i) => `int b${i + 1} = ${i + 1};`);
  writeFileSync(absA, baseA.join('\n') + '\n', 'utf8');
  writeFileSync(absB, baseB.join('\n') + '\n', 'utf8');
  env.git('add', '--', relA, relB);
  env.git('commit', '-qm', 'baseline');

  const modA = baseA.slice();
  modA[79] = 'int a80 = 8000;';
  writeFileSync(absA, modA.join('\n') + '\n', 'utf8');

  const modB = baseB.slice();
  modB[1] = 'int b2 = 2000;';
  writeFileSync(absB, modB.join('\n') + '\n', 'utf8');

  const diffA = env.git('-c', 'core.quotepath=false', '-c', 'diff.noprefix=false', 'diff', '--', relA);
  const fullBlockB = modB.map((l, idx) => `${idx + 1}: ${l}`).join('\n');
  const cutB = Buffer.byteLength(modB.slice(0, 10).map((l, idx) => `${idx + 1}: ${l}`).join('\n') + '\n11: in');
  const totalBytesB = Buffer.byteLength(fullBlockB);
  const partialBodyB =
    `Partial read (lines 1-120 of 120). Showing bytes 0-${cutB} of ${totalBytesB} in this line range, truncated at the ${cutB}-byte limit. ` +
    `To read the rest of this line range, call this tool again with the same StartLine and EndLine and ByteOffset=${cutB}.\n` +
    fullBlockB.slice(0, cutB);

  const convId = 'c-batch-and-partial';
  const subId = 'sub-batch-and-partial';
  env.addConv(convId);
  env.writeMainTranscript(convId, [
    { type: 'USER_INPUT', step_index: 1, created_at: ts(1) },
    makeToolTurn(2, 2, [
      { name: 'edit_file', args: { Path: relA, Target: baseA[79], Replacement: modA[79] } },
      { name: 'edit_file', args: { Path: relB, Target: baseB[1], Replacement: modB[1] } },
      { name: 'edit_file', args: { Path: relA, Target: 'x', Replacement: Array.from({ length: 65 }, (_, i) => `// p${i}`).join('\n') } }
    ]),
    makeToolTurn(3, 10, [{
      name: 'invoke_subagent',
      args: { TypeName: 'research', Role: 'Diff Reviewer', Prompt: '请对 ViaBatchDiff.cs 与 ViaPartialRead.cs 的本次改动执行独立盲审并核验边界风险', Model: 'flash' }
    }]),
    makeGeneric(4, 11, `Created the following subagent:\n${JSON.stringify({ conversationId: subId }, null, 2)}\nThe subagent will send you a message when it has completed its task.`)
  ]);

  env.registerReviewer(convId, subId, {
    role: 'Diff Reviewer',
    entries: [
      makeToolTurn(1, 15, [
        { name: 'mcp_agy-fast_fast_batch_search', args: { cwd: env.workspaceRoot, queries: [{ type: 'git', pattern: `diff -- ${relA}` }] } },
        { name: 'read_file', args: { Path: absB, StartLine: 1, EndLine: 120 } }
      ]),
      makeGeneric(2, 16, `## Query 1 [git] diff -- ${relA}\n${diffA}`),
      makeGeneric(3, 17, partialBodyB),
      makeToolTurn(4, 20, [{ name: 'send_message', args: { Recipient: convId, Message: '两文件改动均已盲审核验无问题' } }]),
      makeGeneric(5, 21, 'Sent message.')
    ]
  });

  const stopRes = dispatchHookEvent('Stop', {
    conversationId: convId,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '#skip-verify'
  }, { ...env, now: Date.parse('2026-12-19T06:06:00Z') });
  assert.deepEqual(stopRes, {});

  // 反向测试：若 ViaPartialRead.cs 改动落在未被 Partial read 完整送达的 L90，则必须精准拦截并报出 L90
  const modB2 = baseB.slice();
  modB2[1] = 'int b2 = 2000;';
  modB2[89] = 'int b90 = 9000;';
  writeFileSync(absB, modB2.join('\n') + '\n', 'utf8');
  const stopMissPartial = dispatchHookEvent('Stop', {
    conversationId: convId,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '#skip-verify'
  }, { ...env, now: Date.parse('2026-12-19T06:06:10Z') });
  assert.equal(stopMissPartial.decision, 'continue');
  assert.match(stopMissPartial.reason, /ViaPartialRead\.cs \(L90\)/);
  assert.doesNotMatch(stopMissPartial.reason, /ViaBatchDiff\.cs/);
});

test('盲审缺陷回归：半暂存无 HEAD diff 禁绕过、同秒多轮零串台、targeted_fix_after_review 大文件小修豁免与带尾换行定位', (t) => {
  const env = createGitDailyReviewEnv(t);
  mkdirSync(join(env.workspaceRoot, 'src'), { recursive: true });

  // 1) 半暂存无 HEAD 的 3 标志 git diff 不能绕过已暂存的未读 hunk
  const rel = 'src/HalfStaged.cs';
  const abs = join(env.workspaceRoot, rel);
  const base = Array.from({ length: 120 }, (_, i) => `int h${i + 1} = ${i + 1};`);
  writeFileSync(abs, base.join('\n') + '\n', 'utf8');
  env.git('add', '--', rel);
  env.git('commit', '-qm', 'base');

  const staged = base.slice();
  staged[99] = 'int h100 = 10000; // staged';
  writeFileSync(abs, staged.join('\n') + '\n', 'utf8');
  env.git('add', '--', rel);
  const unstaged = staged.slice();
  unstaged[9] = 'int h10 = 1000; // unstaged';
  writeFileSync(abs, unstaged.join('\n') + '\n', 'utf8');

  // 无 HEAD 的 git diff 仅含 L10，不含已暂存的 L100
  const partialUnstagedDiff = env.git('diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--', rel);
  const convHalf = 'c-half-staged';
  const subHalf = 'sub-half-staged';
  env.addConv(convHalf);
  env.writeMainTranscript(convHalf, [
    { type: 'USER_INPUT', step_index: 1, created_at: ts(1) },
    makeToolTurn(2, 2, [
      { name: 'edit_file', args: { Path: rel, Target: base[99], Replacement: staged[99] } },
      { name: 'edit_file', args: { Path: rel, Target: base[9], Replacement: unstaged[9] } },
      { name: 'edit_file', args: { Path: rel, Target: 'x', Replacement: Array.from({ length: 65 }, (_, i) => `// ${i}`).join('\n') } }
    ]),
    makeToolTurn(3, 10, [{
      name: 'invoke_subagent',
      args: { TypeName: 'self', Role: 'Self Diff Reviewer', Prompt: '[readonly]\n请独立盲审 HalfStaged.cs 的全部改动', Model: 'flash' }
    }]),
    makeGeneric(4, 11, `Created the following subagent:\n${JSON.stringify({ conversationId: subHalf }, null, 2)}\nThe subagent will send you a message when it has completed its task.`)
  ]);
  env.registerReviewer(convHalf, subHalf, {
    role: 'Self Diff Reviewer',
    typeName: 'self',
    entries: [
      makeToolTurn(1, 15, [{
        name: 'run_command',
        args: { CommandLine: `git diff --no-ext-diff --no-textconv --no-renames -- ${rel}`, Cwd: env.workspaceRoot }
      }]),
      makeGeneric(2, 16, `Command exited with code 0.\n\nCommand output:\n${partialUnstagedDiff}`),
      makeToolTurn(3, 20, [{ name: 'send_message', args: { Recipient: convHalf, Message: '已审完毕' } }]),
      makeGeneric(4, 21, 'Sent message.')
    ]
  });
  const halfHit = dispatchHookEvent('Stop', {
    conversationId: convHalf,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '#skip-verify'
  }, { ...env, now: Date.parse('2026-12-19T06:10:00Z') });
  assert.equal(halfHit.decision, 'continue');
  assert.match(halfHit.reason, /HalfStaged\.cs \(L100\)/);

  // 2) 同秒多轮审查隔离（R1.report.at === R2.request.at === t=25）不串台
  const newRel = 'src/SameSec.cs';
  const newAbs = join(env.workspaceRoot, newRel);
  const v1Lines = Array.from({ length: 70 }, (_, i) => `int s${i + 1} = ${i + 1};`);
  const v1Text = v1Lines.join('\n') + '\n';
  const v2Target = v1Lines.slice(58, 62).join('\n');
  const v2Repl = [v1Lines[58], 'int s60 = 600;', v1Lines[61]].join('\n'); // 删 1 行：70 -> 69
  const v2Text = v1Text.replace(v2Target, v2Repl);
  writeFileSync(newAbs, v2Text, 'utf8');

  const convSec = 'c-same-sec';
  const subSec = 'sub-same-sec';
  env.addConv(convSec);
  env.writeMainTranscript(convSec, [
    { type: 'USER_INPUT', step_index: 1, created_at: ts(1) },
    makeToolTurn(2, 2, [{ name: 'write_file', args: { Path: newRel, Content: v1Text } }]),
    makeToolTurn(3, 10, [{
      name: 'invoke_subagent',
      args: { TypeName: 'research', Role: 'SameSec Reviewer', Prompt: '请独立盲审 SameSec.cs 的全部逻辑与边界', Model: 'flash' }
    }]),
    makeGeneric(4, 11, `Created the following subagent:\n${JSON.stringify({ conversationId: subSec }, null, 2)}\nThe subagent will send you a message when it has completed its task.`),
    makeToolTurn(5, 25, [{ name: 'edit_file', args: { Path: newRel, Target: v2Target, Replacement: v2Repl } }]),
    // 注意：R2 唤醒与 R1 回报精确同秒 t=25！
    makeToolTurn(6, 25, [{ name: 'send_message', args: { Recipient: subSec, Message: '请作为原审查员复核 SameSec.cs 修复点' } }]),
    makeGeneric(7, 25, `Message sent to "${subSec}".`)
  ]);
  env.registerReviewer(convSec, subSec, {
    role: 'SameSec Reviewer',
    entries: [
      makeToolTurn(1, 15, [{ name: 'read_file', args: { Path: newAbs, StartLine: 1, EndLine: 70 } }]),
      makeGeneric(2, 16, makeReadLinesOutput(v1Text, 1, 70)),
      makeToolTurn(3, 25, [{ name: 'send_message', args: { Recipient: convSec, Message: 'R1 发现 1 处问题' } }]),
      makeGeneric(4, 25, 'Sent message.'),
      makeToolTurn(5, 25, [{ name: 'read_file', args: { Path: newAbs, StartLine: 55, EndLine: 69 } }]),
      makeGeneric(6, 26, makeReadLinesOutput(v2Text, 55, 69)),
      makeToolTurn(7, 28, [{ name: 'send_message', args: { Recipient: convSec, Message: 'R2 复核清零 0/0/0' } }]),
      makeGeneric(8, 28, 'Sent message.')
    ]
  });
  const sameSecPass = dispatchHookEvent('Stop', {
    conversationId: convSec,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '#skip-verify'
  }, { ...env, now: Date.parse('2026-12-19T06:11:00Z') });
  assert.deepEqual(sameSecPass, {}, 'R1 回报与 R2 唤醒落在同一秒时仍应精确隔离窗口并放行');

  // 3) targeted_fix_after_review：大文件 R1 按 hunk 覆盖 L150，审后小修 L480（<60行）应放行；若 R1 漏 L150 仍拦截
  const tfRel = 'src/TargetedBig.cs';
  const tfAbs = join(env.workspaceRoot, tfRel);
  const tfBase = Array.from({ length: 520 }, (_, i) => `int t${i + 1} = ${i + 1};`);
  writeFileSync(tfAbs, tfBase.join('\n') + '\n', 'utf8');
  env.git('add', '--', tfRel);
  env.git('commit', '-qm', 'tf-base');

  const tfV1 = tfBase.slice();
  tfV1[149] = 'int t150 = 1500; // pre-review';
  const tfV1Text = tfV1.join('\n') + '\n';
  const tfV2Target = tfV1.slice(478, 482).join('\n');
  const tfV2Repl = [tfV1[478], 'int t480 = 4800; // tiny fix 1', 'int t480b = 4801; // tiny fix 2', tfV1[480], tfV1[481]].join('\n');
  const tfV2Text = tfV1Text.replace(tfV2Target, tfV2Repl);
  writeFileSync(tfAbs, tfV2Text, 'utf8');

  const convTf = 'c-targeted-big';
  const subTf = 'sub-targeted-big';
  env.addConv(convTf);
  env.writeMainTranscript(convTf, [
    { type: 'USER_INPUT', step_index: 1, created_at: ts(1) },
    makeToolTurn(2, 2, [
      { name: 'edit_file', args: { Path: tfRel, Target: tfBase[149], Replacement: tfV1[149] } },
      { name: 'edit_file', args: { Path: tfRel, Target: 'x', Replacement: Array.from({ length: 65 }, (_, i) => `// ${i}`).join('\n') } }
    ]),
    makeToolTurn(3, 10, [{
      name: 'invoke_subagent',
      args: { TypeName: 'research', Role: 'Targeted Reviewer', Prompt: '请独立盲审 TargetedBig.cs 本次全部改动与边界', Model: 'flash' }
    }]),
    makeGeneric(4, 11, `Created the following subagent:\n${JSON.stringify({ conversationId: subTf }, null, 2)}\nThe subagent will send you a message when it has completed its task.`),
    // 审后定向小修（仅 2 行 < 60 行阈值，且文件已审）
    makeToolTurn(5, 30, [{ name: 'edit_file', args: { Path: tfRel, Target: tfV2Target, Replacement: tfV2Repl } }])
  ]);
  env.registerReviewer(convTf, subTf, {
    role: 'Targeted Reviewer',
    entries: [
      makeToolTurn(1, 15, [{ name: 'read_file', args: { Path: tfAbs, StartLine: 140, EndLine: 165 } }]),
      makeGeneric(2, 16, makeReadLinesOutput(tfV1Text, 140, 165)),
      makeToolTurn(3, 20, [{ name: 'send_message', args: { Recipient: convTf, Message: 'L150 已审，建议 L480 顺手补 2 行小修' } }]),
      makeGeneric(4, 21, 'Sent message.')
    ]
  });
  const tfPass = dispatchHookEvent('Stop', {
    conversationId: convTf,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '#skip-verify'
  }, { ...env, now: Date.parse('2026-12-19T06:12:00Z') });
  assert.deepEqual(tfPass, {}, '大文件 R1 已覆审前 hunk 后做定向小修应直接豁免放行');

  // 反证：若 R1 当初只读了 L1-30（漏覆审前 L150），即使审后小修 L480 也必须拦截报 L150
  env.registerReviewer(convTf, subTf, {
    role: 'Targeted Reviewer',
    entries: [
      makeToolTurn(1, 15, [{ name: 'read_file', args: { Path: tfAbs, StartLine: 1, EndLine: 30 } }]),
      makeGeneric(2, 16, makeReadLinesOutput(tfV1Text, 1, 30)),
      makeToolTurn(3, 20, [{ name: 'send_message', args: { Recipient: convTf, Message: '已审' } }]),
      makeGeneric(4, 21, 'Sent message.')
    ]
  });
  const tfFail = dispatchHookEvent('Stop', {
    conversationId: convTf,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '#skip-verify'
  }, { ...env, now: Date.parse('2026-12-19T06:12:10Z') });
  assert.equal(tfFail.decision, 'continue');
  assert.match(tfFail.reason, /TargetedBig\.cs \(L150\)/);

  // 4) 同回合等长写入禁丢弃 & 多轮回溯早序切点 & 带尾换行 Replacement 定位
  const eofLoc = locatePostReviewEditSpans('line1\nline2_new\n', [
    { isCreate: false, opaque: false, editSpans: [{ target: 'line2_old\n', replacement: 'line2_new\n' }] }
  ]);
  assert.equal(eofLoc.ok, true);
  assert.equal(eofLoc.totalDelta, 0);
  assert.deepEqual(eofLoc.requiredRanges, [[2, 2]]);

  const eofSingleNl = locatePostReviewEditSpans('line1\nline2\nline3\n', [
    { isCreate: false, opaque: false, editSpans: [{ target: 'line2', replacement: 'line2\nline3\n' }] }
  ]);
  assert.equal(eofSingleNl.ok, true);
  assert.equal(eofSingleNl.totalDelta, 1);
  assert.deepEqual(eofSingleNl.requiredRanges, [[3, 3]]);

  // 同回合等长写入（turnIndex === splitTurn）不可借 R1 跳过 R2 覆盖；多轮回溯可命中早序 R0 全读
  const disk4 = 'a\nb_changed\nc\nd_changed\n';
  const r0Full = { turnIndex: 3, fullFiles: new Set(['x.cs']), lineRangesByFile: new Map([['x.cs', [[1, 4]]]]), totalLinesByFile: new Map([['x.cs', 4]]), deletedFiles: new Set() };
  const r1Partial = { turnIndex: 5, fullFiles: new Set(), lineRangesByFile: new Map([['x.cs', [[1, 1]]]]), totalLinesByFile: new Map([['x.cs', 4]]), deletedFiles: new Set() };
  const r2CoverBoth = { turnIndex: 7, fullFiles: new Set(), lineRangesByFile: new Map([['x.cs', [[2, 2], [4, 4]]]]), totalLinesByFile: new Map([['x.cs', 4]]), deletedFiles: new Set() };
  const r2MissSameTurn = { turnIndex: 7, fullFiles: new Set(), lineRangesByFile: new Map([['x.cs', [[4, 4]]]]), totalLinesByFile: new Map([['x.cs', 4]]), deletedFiles: new Set() };

  const tmp4 = mkdtempSync(join(tmpdir(), 'tg-inc-backtrack-'));
  t.after(() => rmSync(tmp4, { recursive: true, force: true }));
  writeFileSync(join(tmp4, 'x.cs'), disk4, 'utf8');
  const writes4 = [
    { turnIndex: 1, isCreate: true, opaque: false, editSpans: [] },
    // 与 R1(turnIndex=5) 同回合的等长编辑 L2
    { turnIndex: 5, isCreate: false, opaque: false, editSpans: [{ target: 'b', replacement: 'b_changed' }] },
    { turnIndex: 6, isCreate: false, opaque: false, editSpans: [{ target: 'd', replacement: 'd_changed' }] }
  ];
  // 若 R2 漏读与 R1 同回合的 L2，必须拦截！
  const missSame = verifyFileReviewCoverage({
    workspaceRoot: tmp4,
    relPath: 'x.cs',
    fileWrites: writes4,
    targetInfo: { mode: 'full_file', isNewFile: true, diskTotalLines: 4 },
    reviewRecords: [r0Full, r1Partial, r2MissSameTurn]
  });
  assert.equal(missSame.verified, false, '与先序审查同回合的等长写入绝不得被丢弃');

  // 若 R2 覆盖了 L2 与 L4，虽 R1(turnIndex=5) 不完整，但回溯至 R0(turnIndex=3) 全读切点应成功放行！
  const backtrackOk = verifyFileReviewCoverage({
    workspaceRoot: tmp4,
    relPath: 'x.cs',
    fileWrites: writes4,
    targetInfo: { mode: 'full_file', isNewFile: true, diskTotalLines: 4 },
    reviewRecords: [r0Full, r1Partial, r2CoverBoth]
  });
  assert.equal(backtrackOk.verified, true, '较新先序切点不完整时应回溯尝试更早的全量审查切点');
});

test('Swarm 工程终审零放宽：fast_batch_search 不得替代 Swarm reviewRead', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'tg-swarm-strict-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const slice = { id: 'S1', owner: 'eng', tier: 'L1', writeScopes: ['src/*.cs'] };
  const result = evaluateSliceEvidence({
    stage: 'review',
    root: 'root',
    workspaceRoot: tmp,
    roles: { l1Core: 'core', codeReviewer: 'core' },
    snapshot: { ok: true, files: ['src/a.cs'], deletedFiles: [], digest: 'd1', frozenAt: 1 },
    checkpoint: { digest: 'd1', at: 5000 },
    slice,
    phase: { stages: { build: { waves: [{ slices: [slice] }] }, review: {}, verify: {}, land: {} } },
    match: matchPathToScopes,
    members: [
      { name: 'eng', id: 'h-eng', idle: true, parent: 'root', models: ['core'], first: 1000,
        receipts: [{ name: 'edit_file', passed: true, at: 4000, path: 'src/a.cs' }], tools: ['edit_file'] },
      { name: 'reviewer-1', id: 'h-rev', idle: true, parent: 'root', models: ['core'], first: 6000,
        receipts: [
          { name: 'mcp_agy-fast_fast_batch_search', passed: true, at: 7000, completedAt: 7100,
            batchDiffHunks: new Map([['src/a.cs', [[1, 5]]]]) },
          { name: 'post_message', passed: true, at: 8000, report: 'TG-REVIEW d1 PASS 0/0/0\n仅用 batch_search 检查完毕。' }
        ],
        tools: ['mcp_agy-fast_fast_batch_search', 'post_message'] }
    ]
  });
  assert.equal(result.ok, false, 'Swarm 工程终审绝不得采信 fast_batch_search 作为只读证据');
});

test('P0/P1 回归：PreToolUse 改参头下的 R1 增量覆盖保留（含同 hunk 局部重读）与只读禁令文案', (t) => {
  const env = createGitDailyReviewEnv(t);
  const convId = 'conv-p0-inc';
  const subId = 'sub-p0-inc';
  const fileA = 'src/ModA.cs';
  const fileB = 'src/ModB.cs';
  const absA = join(env.workspaceRoot, fileA);
  const absB = join(env.workspaceRoot, fileB);
  mkdirSync(join(env.workspaceRoot, 'src'), { recursive: true });

  // 基线各 120 行并提交
  const baseA = Array.from({ length: 120 }, (_, i) => `// a-base-${i + 1}`);
  const baseB = Array.from({ length: 120 }, (_, i) => `// b-base-${i + 1}`);
  writeFileSync(absA, baseA.join('\n') + '\n', 'utf8');
  writeFileSync(absB, baseB.join('\n') + '\n', 'utf8');
  env.git('add', '.');
  env.git('commit', '-m', 'add ModA and ModB');

  // R1 前改动：ModA 连改 L30..L80（形成单一 51 行大 hunk），ModB 改 L50..L70（21 行）
  const v1A = [...baseA];
  for (let i = 29; i < 80; i += 1) v1A[i] = `// a-v1-${i + 1}`;
  const v1B = [...baseB];
  for (let i = 49; i < 70; i += 1) v1B[i] = `// b-v1-${i + 1}`;
  const v1AText = v1A.join('\n') + '\n';
  const v1BText = v1B.join('\n') + '\n';

  // R1 后仅微调 ModA 的 L70（仍落在原 L30..L80 大 hunk 内，另加 >=60 行估算触发 modified_after_review -> 需 R2），ModB 完全未动
  const v2A = [...v1A];
  v2A[69] = '// a-v2-70-fixed';
  const v2AText = v2A.join('\n') + '\n';
  writeFileSync(absA, v2AText, 'utf8');
  writeFileSync(absB, v1BText, 'utf8');

  // 关键：模拟 Antigravity PreToolUse 模型路由 Hook 改参后的真实 GENERIC 前缀
  const hookPrefix = 'A pre-tool hook changed the arguments of this tool call before it ran. Changed: Model.\n\n';
  env.addConv(convId);
  env.writeMainTranscript(convId, [
    { step_index: 0, type: 'USER_INPUT', created_at: ts(1), content: '修改 ModA 与 ModB' },
    makeToolTurn(1, 2, [
      { name: 'edit_file', args: { Path: fileA, Target: baseA.slice(29, 80).join('\n'), Replacement: v1A.slice(29, 80).join('\n') } },
      { name: 'edit_file', args: { Path: fileB, Target: baseB.slice(49, 70).join('\n'), Replacement: v1B.slice(49, 70).join('\n') } }
    ]),
    makeToolTurn(2, 10, [{
      name: 'invoke_subagent',
      args: { TypeName: 'research', Role: 'Incremental Reviewer', Prompt: '请独立盲审 ModA.cs 与 ModB.cs 本次全部改动与边界', Model: 'flash' }
    }]),
    makeGeneric(3, 11, `${hookPrefix}Created the following subagent:\n${JSON.stringify({ conversationId: subId }, null, 2)}\nThe subagent will send you a message when it has completed its task.`),
    // R1 后仅改 ModA L70（大块重排锚点满足 >=60 行需 R2），ModB 未触碰
    makeToolTurn(4, 30, [
      { name: 'edit_file', args: { Path: fileA, Target: '// a-v1-70', Replacement: '// a-v2-70-fixed' } }
    ]),
    makeToolTurn(5, 40, [{
      name: 'send_message',
      args: { Recipient: subId, Message: '请针对 ModA.cs 审后改动 L70 区间做复核代码并回报' }
    }]),
    makeGeneric(6, 41, 'Sent message.')
  ]);

  // R1 读完 ModA L25..L90 与 ModB L45..L75；R2 仅重读 ModA L60..L85（未重读 ModB，也未重读同 hunk 上半段 ModA L30..L59）
  env.registerReviewer(convId, subId, {
    role: 'Incremental Reviewer',
    entries: [
      makeToolTurn(1, 15, [
        { name: 'read_file', args: { Path: absA, StartLine: 25, EndLine: 90 } },
        { name: 'read_file', args: { Path: absB, StartLine: 45, EndLine: 75 } }
      ]),
      makeGeneric(2, 16, makeReadLinesOutput(v1AText, 25, 90)),
      makeGeneric(3, 17, makeReadLinesOutput(v1BText, 45, 75)),
      makeToolTurn(4, 20, [{ name: 'send_message', args: { Recipient: convId, Message: 'R1 已审，建议修复 ModA L70' } }]),
      makeGeneric(5, 21, 'Sent message.'),
      makeToolTurn(6, 45, [{ name: 'read_file', args: { Path: absA, StartLine: 60, EndLine: 85 } }]),
      makeGeneric(7, 46, makeReadLinesOutput(v2AText, 60, 85)),
      makeToolTurn(8, 50, [{ name: 'send_message', args: { Recipient: convId, Message: 'R2 定向复核 ModA L70 通过，0/0/0' } }]),
      makeGeneric(9, 51, 'Sent message.')
    ]
  });

  const passRes = dispatchHookEvent('Stop', {
    conversationId: convId,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '#skip-verify'
  }, { ...env, now: Date.parse('2026-12-19T07:02:00Z') });
  assert.deepEqual(passRes, {}, 'PreToolUse 改参头下的 R1 应被识别，未动文件与同 hunk 未改上半段免重读直接放行');

  // 反向：若 R2 漏读 ModA L70（仅读 L75..L85），仍必须拦截并提示禁止审查员调用 run_command
  env.registerReviewer(convId, subId, {
    role: 'Incremental Reviewer',
    entries: [
      makeToolTurn(1, 15, [
        { name: 'read_file', args: { Path: absA, StartLine: 25, EndLine: 90 } },
        { name: 'read_file', args: { Path: absB, StartLine: 45, EndLine: 75 } }
      ]),
      makeGeneric(2, 16, makeReadLinesOutput(v1AText, 25, 90)),
      makeGeneric(3, 17, makeReadLinesOutput(v1BText, 45, 75)),
      makeToolTurn(4, 20, [{ name: 'send_message', args: { Recipient: convId, Message: 'R1 已审' } }]),
      makeGeneric(5, 21, 'Sent message.'),
      makeToolTurn(6, 45, [{ name: 'read_file', args: { Path: absA, StartLine: 75, EndLine: 85 } }]),
      makeGeneric(7, 46, makeReadLinesOutput(v2AText, 75, 85)),
      makeToolTurn(8, 50, [{ name: 'send_message', args: { Recipient: convId, Message: 'R2 已复核' } }]),
      makeGeneric(9, 51, 'Sent message.')
    ]
  });
  const failRes = dispatchHookEvent('Stop', {
    conversationId: convId,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '#skip-verify'
  }, { ...env, now: Date.parse('2026-12-19T07:02:10Z') });
  assert.equal(failRes.decision, 'continue');
  assert.match(failRes.reason, /ModA\.cs \(L70\)/);
  assert.doesNotMatch(failRes.reason, /ModB\.cs/, '未改动的 ModB 已由 R1 覆盖，不应出现在漏审清单中');
  assert.match(failRes.reason, /审查员严禁调用 run_command 执行 node\/脚本\/单测/);

  // Major #1 反证：同回合并发写入（净 delta=0）+ 审查员 B 看到 V2 绝不可与看见 V1 的审查员 A 拼凑全文件覆盖
  const crossVerDir = mkdtempSync(join(tmpdir(), 'tg-cross-ver-'));
  t.after(() => rmSync(crossVerDir, { recursive: true, force: true }));
  const v2Lines = [];
  for (let i = 1; i <= 4; i += 1) v2Lines.push(`orig-${i}`);
  for (let i = 1; i <= 5; i += 1) v2Lines.push(`ins-${i}`);
  for (let i = 5; i <= 84; i += 1) v2Lines.push(`orig-${i}`);
  // 原 L85..89 删除 5 行
  for (let i = 90; i <= 94; i += 1) v2Lines.push(`orig-${i}`);
  v2Lines.push('orig-95-changed');
  for (let i = 96; i <= 100; i += 1) v2Lines.push(`orig-${i}`);
  assert.equal(v2Lines.length, 100);
  writeFileSync(join(crossVerDir, 'cross.cs'), v2Lines.join('\n') + '\n', 'utf8');
  const crossCheck = verifyFileReviewCoverage({
    workspaceRoot: crossVerDir,
    relPath: 'cross.cs',
    fileWrites: [
      { turnIndex: 1, isCreate: true, opaque: false, editSpans: [] },
      {
        turnIndex: 5,
        isCreate: false,
        opaque: false,
        editSpans: [
          { target: 'orig-4\norig-5', replacement: 'orig-4\nins-1\nins-2\nins-3\nins-4\nins-5\norig-5' },
          { target: 'orig-84\norig-85\norig-86\norig-87\norig-88\norig-89\norig-90', replacement: 'orig-84\norig-90' }
        ]
      },
      { turnIndex: 7, isCreate: false, opaque: false, editSpans: [{ target: 'orig-95', replacement: 'orig-95-changed' }] }
    ],
    targetInfo: { mode: 'full_file', isNewFile: true, diskTotalLines: 100 },
    reviewRecords: [
      { turnIndex: 3, fullFiles: new Set(), lineRangesByFile: new Map([['cross.cs', [[1, 49], [55, 100]]]]), totalLinesByFile: new Map([['cross.cs', 100]]), deletedFiles: new Set() },
      { turnIndex: 5, fullFiles: new Set(), lineRangesByFile: new Map([['cross.cs', [[50, 54]]]]), totalLinesByFile: new Map([['cross.cs', 100]]), deletedFiles: new Set() },
      { turnIndex: 9, fullFiles: new Set(), lineRangesByFile: new Map([['cross.cs', [[5, 10], [84, 86], [95, 95]]]]), totalLinesByFile: new Map([['cross.cs', 100]]), deletedFiles: new Set() }
    ]
  });
  assert.equal(crossCheck.verified, false, '同回合写入并发的先序审查绝不可跨版本拼凑全文件覆盖');

  // 源码正文含字面 "The tool's output was truncated" 的文件被 read_file 读取时不得误判为输出截断
  const litFile = 'src/LiteralTrunc.mjs';
  const litAbs = join(env.workspaceRoot, litFile);
  writeFileSync(litAbs, "export const RE = /The tool's output was truncated/;\n", 'utf8');
  const litReceipts = collectBlueprintReceipts([
    makeToolTurn(1, 5, [{ name: 'read_file', args: { Path: litAbs, StartLine: 1, EndLine: 1 } }]),
    makeGeneric(2, 6, "Showing lines 1-1 of 1\n1: export const RE = /The tool's output was truncated/;")
  ], env.workspaceRoot);
  assert.equal(litReceipts[0].passed, true, 'read_file 正文包含截断字面量不应误判为 contentTruncated');
  const realTruncReceipts = collectBlueprintReceipts([
    makeToolTurn(1, 5, [{ name: 'read_file', args: { Path: litAbs, StartLine: 1, EndLine: 1 } }]),
    makeGeneric(2, 6, "The tool's output was truncated due to being too long. You can find the full output in a file at file:///tmp/x.txt\n\nHere is a preview with the middle of the output truncated:\nShowing lines 1-1 of 1\n1: x")
  ], env.workspaceRoot);
  assert.equal(realTruncReceipts[0].passed, false, '真实宿主截断头仍必须判为 contentTruncated');
});

test('已提交干净工作树按 editSpans/HEAD hunk 精准核验（不逼通读大文件全文），且跨仓/仓外外部文件真实核验不死锁', (t) => {
  const env = createGitDailyReviewEnv(t);
  // 1) 主仓大文件（260 行）修改 L150 并已 git commit 清空 working-tree diff
  mkdirSync(join(env.workspaceRoot, 'src'), { recursive: true });
  const bigRel = 'src/BigApp.ts';
  const bigAbs = join(env.workspaceRoot, bigRel);
  const baseLines = Array.from({ length: 260 }, (_, i) => `export const line${i + 1} = ${i + 1};`);
  writeFileSync(bigAbs, baseLines.join('\n') + '\n', 'utf8');
  env.git('add', '--', bigRel);
  env.git('commit', '-qm', 'base-big');

  const oldChunk = baseLines.slice(148, 152).join('\n');
  const newChunk = [
    baseLines[148],
    ...Array.from({ length: 65 }, (_, k) => `export const added${k} = '1.14.0';`),
    baseLines[151]
  ].join('\n');
  const updatedText = baseLines.join('\n').replace(oldChunk, newChunk) + '\n';
  writeFileSync(bigAbs, updatedText, 'utf8');
  env.git('add', '--', bigRel);
  env.git('commit', '-qm', 'release-v1.14.0');
  const headSha = env.git('rev-parse', 'HEAD').trim();
  const prevSha = env.git('rev-parse', 'HEAD~1').trim();

  // 验证工作区确实已干净（git diff HEAD 为空）
  assert.equal(env.git('diff', 'HEAD').trim(), '');

  // 反伪造校验：git show 仅白名单当前 HEAD / exact headSha，跨仓须显式绑定仓根，严禁历史提交或无 cwd 串台
  assert.equal(isSafeCommittedHeadShowPattern('show HEAD -- src/BigApp.ts', headSha), true);
  assert.equal(isSafeCommittedHeadShowPattern(`show ${headSha.slice(0, 7)} -- src/BigApp.ts`, headSha), true);
  assert.equal(isSafeCommittedHeadShowPattern(`show ${prevSha.slice(0, 7)} -- src/BigApp.ts`, headSha), false);
  assert.equal(isSafeCommittedHeadShowPattern('show HEAD~1 -- src/BigApp.ts', headSha), false);
  assert.equal(isSafeCommittedHeadShowPattern('show --stat HEAD -- src/BigApp.ts', headSha), false);
  assert.equal(validateCommittedHeadShowCommand(`git show ${headSha} -- src/BigApp.ts`, env.workspaceRoot, env.workspaceRoot, headSha), true);
  assert.equal(validateCommittedHeadShowCommand(`git show ${headSha} -- src/BigApp.ts`, '', env.workspaceRoot, headSha, { requireExplicitRoot: true }), false);
  assert.equal(validateCommittedHeadShowCommand(`git -C "${env.workspaceRoot}" show ${headSha} -- src/BigApp.ts`, '', env.workspaceRoot, headSha, { requireExplicitRoot: true }), true);
  assert.equal(validateCommittedHeadShowCommand(`git show ${prevSha} -- src/BigApp.ts`, env.workspaceRoot, env.workspaceRoot, headSha), false);
  assert.equal(validateWorkingTreeGitDiffCommand('git diff HEAD -- src/BigApp.ts', '', env.workspaceRoot, { requireExplicitRoot: true }), false);
  assert.equal(extractBatchSearchDiffEvidence(
    { queries: [{ type: 'git', pattern: 'diff -- src/BigApp.ts' }] },
    '## Query 1 [git] diff -- src/BigApp.ts\n--- a/src/BigApp.ts\n+++ b/src/BigApp.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n',
    env.workspaceRoot,
    (_r, p) => p,
    { requireExplicitRoot: true }
  ).hunksByFile.size, 0, '跨仓核验下缺 cwd/spec.path 的 batch_search diff 严禁串台放行');
  const dupQueryRes = extractBatchSearchHeadShowEvidence(
    { cwd: env.workspaceRoot, queries: [{ type: 'git', pattern: 'show HEAD -- src/BigApp.ts' }] },
    '## Query 1 [git] show HEAD -- src/BigApp.ts\n--- a/src/BigApp.ts\n+++ b/src/BigApp.ts\n@@ -1,1 +1,1 @@\n-a\n+b\n## Query 1 [git] show HEAD -- src/BigApp.ts\n--- a/src/Other.ts\n+++ b/src/Other.ts\n@@ -5,1 +5,1 @@\n-x\n+y\n',
    env.workspaceRoot,
    (_r, p) => p,
    headSha
  );
  assert.equal(dupQueryRes.hunksByFile.size, 1, '重复 Query 编号的伪造分节必须被忽略');
  assert.equal(dupQueryRes.hunksByFile.has(process.platform === 'win32' ? 'src/other.ts' : 'src/Other.ts'), false, '重复 Query 编号的伪造分节必须被忽略');

  const convCommitted = 'c-clean-committed';
  const subCommitted = 'sub-clean-committed';
  env.addConv(convCommitted);
  env.writeMainTranscript(convCommitted, [
    { type: 'USER_INPUT', step_index: 1, created_at: ts(1) },
    makeToolTurn(2, 2, [{ name: 'edit_file', args: { Path: bigRel, Target: oldChunk, Replacement: newChunk } }]),
    makeToolTurn(3, 5, [{
      name: 'invoke_subagent',
      args: { TypeName: 'research', Role: 'Release Reviewer', Prompt: '请独立盲审本次发版改动行段、版本一致性与潜在回归风险', Model: 'flash' }
    }]),
    makeGeneric(4, 6, `Created the following subagent:\n${JSON.stringify({ conversationId: subCommitted }, null, 2)}`)
  ]);
  // 先只读文件头 L1-30（漏覆 L150-214）-> 精准报行段而不是整文件无行号
  env.registerReviewer(convCommitted, subCommitted, {
    role: 'Release Reviewer',
    entries: [
      makeToolTurn(1, 8, [{ name: 'read_file', args: { Path: bigAbs, StartLine: 1, EndLine: 30 } }]),
      makeGeneric(2, 9, makeReadLinesOutput(updatedText, 1, 30)),
      makeToolTurn(3, 12, [{ name: 'send_message', args: { Recipient: convCommitted, Message: '只看了文件头' } }]),
      makeGeneric(4, 12, 'Sent message.')
    ]
  });
  const stopCleanMiss = dispatchHookEvent('Stop', {
    conversationId: convCommitted,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '#skip-verify'
  }, { ...env, now: Date.parse('2026-12-19T06:11:30Z') });
  assert.equal(stopCleanMiss.decision, 'continue');
  assert.match(stopCleanMiss.reason, /BigApp\.ts \(L150-214\)/);

  // 补读 L145-225（未读 1..144 或 226..323） -> 已提交干净工作树按 editSpans 精确 hunk 放行，不逼通读 323 行全文
  env.registerReviewer(convCommitted, subCommitted, {
    role: 'Release Reviewer',
    entries: [
      makeToolTurn(1, 8, [{ name: 'read_file', args: { Path: bigAbs, StartLine: 145, EndLine: 225 } }]),
      makeGeneric(2, 9, makeReadLinesOutput(updatedText, 145, 225)),
      makeToolTurn(3, 12, [{ name: 'send_message', args: { Recipient: convCommitted, Message: '发版改动行段核查 0/0/0' } }]),
      makeGeneric(4, 12, 'Sent message.')
    ]
  });
  const stopCleanPass = dispatchHookEvent('Stop', {
    conversationId: convCommitted,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '#skip-verify'
  }, { ...env, now: Date.parse('2026-12-19T06:12:00Z') });
  assert.deepEqual(stopCleanPass, {}, '已提交干净工作树应按 editSpans 锚定精确 hunk 放行，不应退化为通读全文');

  // 2) 跨仓外部 Git 仓库 + 仓外非 Git 文件：真实核验覆盖，绝不因不在当前 workspaceRoot 返回 null 死锁
  const extRepoRoot = join(env.root, 'ext-repo');
  mkdirSync(join(extRepoRoot, 'src'), { recursive: true });
  execFileSync('git', ['-C', extRepoRoot, 'init', '-q']);
  execFileSync('git', ['-C', extRepoRoot, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', extRepoRoot, 'config', 'user.email', 'test@example.invalid']);
  const extGitFile = join(extRepoRoot, 'src', 'ext-worker.mjs');
  const extGitV1 = Array.from({ length: 80 }, (_, i) => `export const e${i + 1} = ${i + 1};`).join('\n') + '\n';
  writeFileSync(extGitFile, extGitV1, 'utf8');
  execFileSync('git', ['-C', extRepoRoot, 'add', '.']);
  execFileSync('git', ['-C', extRepoRoot, 'commit', '-qm', 'ext-init']);
  const extGitRepl = Array.from({ length: 65 }, (_, k) => `export const extNew${k} = ${k};`).join('\n');
  const extGitV2 = extGitV1.replace('export const e10 = 10;', extGitRepl);
  writeFileSync(extGitFile, extGitV2, 'utf8');

  const extNonGitDir = join(env.root, 'ext-plain');
  mkdirSync(extNonGitDir, { recursive: true });
  const extNonGitFile = join(extNonGitDir, 'custom-script.mjs');
  const extPlainText = 'export const plain = 1;\nexport const plain2 = 2;\n';
  writeFileSync(extNonGitFile, extPlainText, 'utf8');

  const convExt = 'c-cross-repo-review';
  const subExt = 'sub-cross-repo-review';
  env.addConv(convExt);
  const extEntries = [
    { type: 'USER_INPUT', step_index: 1, created_at: ts(1) },
    makeToolTurn(2, 2, [
      { name: 'edit_file', args: { Path: extGitFile, Target: 'export const e10 = 10;', Replacement: extGitRepl } },
      { name: 'write_file', args: { Path: extNonGitFile, Content: extPlainText } }
    ]),
    makeToolTurn(3, 5, [{
      name: 'invoke_subagent',
      args: { TypeName: 'research', Role: 'Cross Repo Reviewer', Prompt: '请独立盲审跨仓与仓外全部改动与边界风险', Model: 'flash' }
    }]),
    makeGeneric(4, 6, `Created the following subagent:\n${JSON.stringify({ conversationId: subExt }, null, 2)}`)
  ];
  const extWrites = [
    { turnIndex: 1, seq: 1, rawPath: extGitFile, isCreate: false, opaque: false, editSpans: [{ target: 'export const e10 = 10;', replacement: extGitRepl }] },
    { turnIndex: 1, seq: 2, rawPath: extNonGitFile, isCreate: true, opaque: false, editSpans: [] }
  ];
  const extRequests = [{ turnIndex: 2, seq: 3, stepIndex: 3, at: Date.parse(ts(5)), role: 'Cross Repo Reviewer', type: 'research', recipient: '' }];

  // 先漏读 extNonGitFile -> 不得返回 null，应精准仅报 custom-script.mjs 缺口
  env.registerReviewer(convExt, subExt, {
    role: 'Cross Repo Reviewer',
    entries: [
      makeToolTurn(1, 8, [{ name: 'read_file', args: { Path: extGitFile, StartLine: 1, EndLine: 90 } }]),
      makeGeneric(2, 9, makeReadLinesOutput(extGitV2, 1, 90)),
      makeToolTurn(3, 12, [{ name: 'send_message', args: { Recipient: convExt, Message: '只看了 ext-worker.mjs' } }]),
      makeGeneric(4, 12, 'Sent message.')
    ]
  });
  const extMiss = unverifiedReviewFiles({
    entries: extEntries,
    requests: extRequests,
    writes: extWrites,
    conversationId: convExt,
    appDataDir: env.appDataDir,
    workspaceRoot: env.workspaceRoot,
    detailed: true
  });
  assert.ok(extMiss && Array.isArray(extMiss.missingFiles), '跨仓改动绝不可返回 null 导致死锁');
  assert.equal(extMiss.missingFiles.length, 1);
  assert.match(extMiss.missingFiles[0], /custom-script\.mjs$/);

  // 补读 extNonGitFile 后直接清空缺口
  env.registerReviewer(convExt, subExt, {
    role: 'Cross Repo Reviewer',
    entries: [
      makeToolTurn(1, 8, [
        { name: 'read_file', args: { Path: extGitFile, StartLine: 1, EndLine: 90 } },
        { name: 'read_file', args: { Path: extNonGitFile, StartLine: 1, EndLine: 10 } }
      ]),
      makeGeneric(2, 9, makeReadLinesOutput(extGitV2, 1, 90)),
      makeGeneric(3, 9, makeReadLinesOutput(extPlainText, 1, 10)),
      makeToolTurn(4, 12, [{ name: 'send_message', args: { Recipient: convExt, Message: '全部跨仓与仓外文件核验 0/0/0' } }]),
      makeGeneric(5, 12, 'Sent message.')
    ]
  });
  const extPass = unverifiedReviewFiles({
    entries: extEntries,
    requests: extRequests,
    writes: extWrites,
    conversationId: convExt,
    appDataDir: env.appDataDir,
    workspaceRoot: env.workspaceRoot,
    detailed: true
  });
  assert.deepEqual(extPass.missingFiles, [], '跨仓与仓外改动经真实 read_file 覆盖后应 0 缺口通过');
});

test('已提交干净工作树按 --first-parent 跨多提交与合并提交精确恢复 hunk', (t) => {
  const env = createGitDailyReviewEnv(t);
  const rel = 'src/Spine.ts';
  const abs = join(env.workspaceRoot, rel);
  mkdirSync(join(env.workspaceRoot, 'src'), { recursive: true });
  const v1 = Array.from({ length: 120 }, (_, i) => `export const s${i + 1} = ${i + 1};`).join('\n') + '\n';
  writeFileSync(abs, v1, 'utf8');
  execFileSync('git', ['-C', env.workspaceRoot, 'add', '.']);
  execFileSync('git', ['-C', env.workspaceRoot, 'commit', '-qm', 'base-spine'], {
    env: { ...process.env, GIT_AUTHOR_DATE: '2026-12-18T00:00:00Z', GIT_COMMITTER_DATE: '2026-12-18T00:00:00Z' }
  });

  // 本轮时间窗内先后提交 2 次，验证 --first-parent 仍精确回溯到 pre-turn 基准且不漏第一次提交
  const turnStartMs = Date.parse('2026-12-19T06:00:00Z');
  const v2 = v1.replace('export const s10 = 10;', 'export const s10 = 100;');
  writeFileSync(abs, v2, 'utf8');
  execFileSync('git', ['-C', env.workspaceRoot, 'add', '.']);
  execFileSync('git', ['-C', env.workspaceRoot, 'commit', '-qm', 'turn-c1'], {
    env: { ...process.env, GIT_AUTHOR_DATE: '2026-12-19T06:01:00Z', GIT_COMMITTER_DATE: '2026-12-19T06:01:00Z' }
  });
  const v3 = v2.replace('export const s95 = 95;', 'export const s95 = 950;');
  writeFileSync(abs, v3, 'utf8');
  execFileSync('git', ['-C', env.workspaceRoot, 'add', '.']);
  execFileSync('git', ['-C', env.workspaceRoot, 'commit', '-qm', 'turn-c2'], {
    env: { ...process.env, GIT_AUTHOR_DATE: '2026-12-19T06:02:00Z', GIT_COMMITTER_DATE: '2026-12-19T06:02:00Z' }
  });

  const relKey = process.platform === 'win32' ? rel.toLowerCase() : rel;
  const info = inspectWorkspaceDiffTargets(env.workspaceRoot, [rel], (_r, p) => p, { turnStartedAt: turnStartMs });
  const target = info.targets.get(relKey);
  assert.equal(target?.mode, 'hunks', '多提交干净树应通过 baseSha..HEAD 精确恢复为 hunks');
  assert.deepEqual(target?.hunks, [[10, 10], [95, 95]], '应完整包含本轮 2 次提交的改动行段，不漏第一次提交');

  // 同文件同时有 editSpans(仅记录 L10) 与后续脚本/二次提交改动的 L95：必须合并并集，不得因 editSpans 掩盖 L95
  const mergedInfo = inspectWorkspaceDiffTargets(env.workspaceRoot, [rel], (_r, p) => p, {
    turnStartedAt: turnStartMs,
    writesByKey: new Map([[relKey, [{
      isCreate: false,
      opaque: false,
      editSpans: [{ target: 'export const s10 = 10;', replacement: 'export const s10 = 100;' }]
    }]]])
  });
  assert.deepEqual(mergedInfo.targets.get(relKey)?.hunks, [[10, 10], [95, 95]], 'editSpans 与 baseSha..HEAD 提交区间必须取并集，不漏同文件额外提交行段');

  // 真反例：删除 baseSha 的 tree 对象使 rev-parse baseSha 成功但 git diff baseSha HEAD 失败 -> 必须 Fail-Closed 退化为 full_file，绝不可被 editSpans 放行
  const baseTreeSha = execFileSync('git', ['-C', env.workspaceRoot, 'rev-parse', 'HEAD~2^{tree}'], { encoding: 'utf8' }).trim();
  const baseTreeObj = join(env.workspaceRoot, '.git', 'objects', baseTreeSha.slice(0, 2), baseTreeSha.slice(2));
  assert.equal(existsSync(baseTreeObj), true, '基线提交 tree 松散对象应存在以便构造 diff 失败反例');
  rmSync(baseTreeObj, { force: true });
  const failedRangeInfo = inspectWorkspaceDiffTargets(env.workspaceRoot, [rel], (_r, p) => p, {
    turnStartedAt: turnStartMs,
    writesByKey: new Map([[relKey, [{
      isCreate: false,
      opaque: false,
      editSpans: [{ target: 'export const s10 = 10;', replacement: 'export const s10 = 100;' }]
    }]]])
  });
  assert.equal(failedRangeInfo.targets.get(relKey)?.mode, 'full_file', 'rangeDiff 失败时必须 Fail-Closed 退化为 full_file，不可仅凭 editSpans 掩盖');
});

test('审后同文件多次重叠编辑逆序重放：精确还原审前基线与行号映射，未覆盖新改段仍 Fail-Closed', (t) => {
  const env = createGitDailyReviewEnv(t);
  mkdirSync(join(env.workspaceRoot, 'src'), { recursive: true });
  const rel = 'src/Overlap.mjs';
  const abs = join(env.workspaceRoot, rel);

  const baseLines = Array.from({ length: 120 }, (_, i) => `export const v${i + 1} = ${i + 1};`);
  writeFileSync(abs, baseLines.join('\n') + '\n', 'utf8');
  env.git('add', '--', rel);
  env.git('commit', '-qm', 'base-overlap');

  // R1 审前：同时改 L20 与 L100
  const r1Lines = baseLines.slice();
  r1Lines[19] = 'export const v20 = "r1_v20";';
  r1Lines[99] = 'export const v100 = "r1_v100";';

  // R1 审后连续 3 次重叠编辑 L20 区域（后次编辑直接覆盖前次写入的块并改变总行数：120 -> 122 -> 123 -> 124）
  const edit1Target = 'export const v19 = 19;\nexport const v20 = "r1_v20";\nexport const v21 = 21;';
  const edit1Repl = 'export const v19 = 19;\nexport const v20 = "fix1";\nconst extra1 = 1;\nconst extra2 = 2;\nexport const v21 = 21;';
  const edit2Target = 'export const v20 = "fix1";\nconst extra1 = 1;\nconst extra2 = 2;';
  const edit2Repl = 'export const v20 = "fix2";\nconst extra1 = 10;\nconst extra1b = 11;\nconst extra2 = 2;';
  const edit3Target = 'const extra1b = 11;\nconst extra2 = 2;';
  const edit3Repl = 'const extra1b = 110;\nconst extra2 = 20;\nconst extra3 = 30;';

  const finalText = (r1Lines.join('\n') + '\n')
    .replace(edit1Target, edit1Repl)
    .replace(edit2Target, edit2Repl)
    .replace(edit3Target, edit3Repl);
  writeFileSync(abs, finalText, 'utf8');

  const postWrites = [
    { turnIndex: 6, isCreate: false, opaque: false, editSpans: [{ target: edit1Target, replacement: edit1Repl }] },
    { turnIndex: 8, isCreate: false, opaque: false, editSpans: [{ target: edit2Target, replacement: edit2Repl }] },
    { turnIndex: 10, isCreate: false, opaque: false, editSpans: [{ target: edit3Target, replacement: edit3Repl }] }
  ];
  const loc = locatePostReviewEditSpans(finalText, postWrites);
  assert.equal(loc.ok, true, '审后多次重叠编辑应按逆序重放成功定位');
  assert.equal(loc.totalDelta, 4, '3 次重叠编辑累计净行数变化应为 +4');
  assert.equal(loc.currentTotal, 124);
  assert.equal(loc.allUniquelyAnchored, true);
  assert.equal(loc.finalToOldLine.get(104), 100, 'L104 应精确映射回审前 L100');

  const relKey = process.platform === 'win32' ? rel.toLowerCase() : rel;
  const targetInfo = inspectWorkspaceDiffTargets(env.workspaceRoot, [rel]).targets.get(relKey);
  const fileWrites = [
    { turnIndex: 2, isCreate: false, opaque: false, editSpans: [{ target: 'export const v20 = 20;', replacement: 'export const v20 = "r1_v20";' }] },
    ...postWrites
  ];
  const r1 = {
    turnIndex: 4,
    fullFiles: new Set(),
    lineRangesByFile: new Map([[relKey, [[1, 30], [95, 110]]]]),
    totalLinesByFile: new Map([[relKey, 120]]),
    deletedFiles: new Set()
  };
  const r2Pass = {
    turnIndex: 12,
    fullFiles: new Set(),
    lineRangesByFile: new Map([[relKey, [[18, 30]]]]),
    totalLinesByFile: new Map([[relKey, 124]]),
    deletedFiles: new Set()
  };
  const okCheck = verifyFileReviewCoverage({
    workspaceRoot: env.workspaceRoot,
    relPath: rel,
    matchKey: relKey,
    fileWrites,
    targetInfo,
    reviewRecords: [r1, r2Pass]
  });
  assert.equal(okCheck.verified, true, 'R1 覆盖旧 L100 且 R2 覆盖全部审后重叠编辑段时应放行');

  // 反例：R2 漏读重叠编辑的最后一段（L23-24），必须拦截并指出精确缺口
  const r2Miss = {
    turnIndex: 12,
    fullFiles: new Set(),
    lineRangesByFile: new Map([[relKey, [[18, 21]]]]),
    totalLinesByFile: new Map([[relKey, 124]]),
    deletedFiles: new Set()
  };
  const missCheck = verifyFileReviewCoverage({
    workspaceRoot: env.workspaceRoot,
    relPath: rel,
    matchKey: relKey,
    fileWrites,
    targetInfo,
    reviewRecords: [r1, r2Miss]
  });
  assert.equal(missCheck.verified, false, 'R2 漏读审后重叠编辑尾段必须拦截');
  assert.ok(missCheck.missingRanges?.length > 0);
});

test('端到端：fast_batch_search(git diff) Spill 落盘经 read_file 读回正常验真，跳过空洞或伪造路径 Fail-Closed', (t) => {
  const env = createGitDailyReviewEnv(t);
  mkdirSync(join(env.workspaceRoot, 'src'), { recursive: true });
  const relA = 'src/SpillA.mjs';
  const relB = 'src/SpillB.mjs';
  const absA = join(env.workspaceRoot, relA);
  const absB = join(env.workspaceRoot, relB);

  const linesA = Array.from({ length: 80 }, (_, i) => `export const a${i + 1} = ${i + 1};`);
  const linesB = Array.from({ length: 80 }, (_, i) => `export const b${i + 1} = ${i + 1};`);
  writeFileSync(absA, linesA.join('\n') + '\n', 'utf8');
  writeFileSync(absB, linesB.join('\n') + '\n', 'utf8');
  env.git('add', '--', relA, relB);
  env.git('commit', '-qm', 'base-spill');

  const modA = linesA.slice();
  modA[9] = 'export const a10 = 1000;';
  modA[69] = 'export const a70 = 7000;';
  writeFileSync(absA, modA.join('\n') + '\n', 'utf8');
  const modB = linesB.slice();
  modB[39] = 'export const b40 = 4000;';
  writeFileSync(absB, modB.join('\n') + '\n', 'utf8');

  const diffA = env.git('-c', 'core.quotepath=false', '-c', 'diff.noprefix=false', 'diff', '--', relA);
  const diffB = env.git('-c', 'core.quotepath=false', '-c', 'diff.noprefix=false', 'diff', '--', relB);
  const fullSpillText = `## Query 1 [git] diff -- ${relA}\n${diffA}\n## Query 2 [git] diff -- ${relB}\n${diffB}`;
  const fullSpillLines = fullSpillText.replace(/\r\n/g, '\n').split('\n');
  const spillPath = join(env.appDataDir, 'cache', 'agy-fast', 'spills', 'spill-1798210899999-batch_search-deadbeef.txt');
  // 刻意不在磁盘创建 spillPath，验证完全基于 transcript_full.jsonl 内已送达内容核验
  const inlineCutLine = 10;
  const truncatedBatchOut =
    fullSpillLines.slice(0, inlineCutLine).join('\n') +
    '\n... [truncated: showed 300 of 3000 bytes]\n' +
    `... [Full output saved: ${spillPath} (3.0 KB); inspect with read_file(StartLine, EndLine) or batch_search]`;

  const spillInfo = extractBatchSearchSpillInfo(truncatedBatchOut);
  assert.equal(spillInfo?.path, spillPath);
  assert.equal(spillInfo?.inlineLines.length, inlineCutLine - 1);
  // 反例：搜索结果正文中夹带非尾注的 "Full output saved: <absPath>" 文本不得被误识别为官方 spill
  const bodySpoof = `## Query 1 [text] Full output saved\nFull output saved: ${spillPath}\nmore lines after it\n`;
  assert.equal(extractBatchSearchSpillInfo(bodySpoof), null, '非尾部官方方括号格式的 Full output saved 行不可被误登为 spill');

  const searchArgs = {
    cwd: env.workspaceRoot,
    queries: [
      { type: 'git', pattern: `diff -- ${relA}` },
      { type: 'git', pattern: `diff -- ${relB}` }
    ]
  };

  // 1) 正向：内联前 9 行 + read_file 从第 8 行续读到末尾（无缝衔接）-> 覆盖 SpillA 与 SpillB 全量 hunk
  const chunk1Body = `Showing lines 8-${fullSpillLines.length} of ${fullSpillLines.length}\n${fullSpillLines.slice(7).join('\n')}`;
  const chunk1 = extractReadFileDeliveredSpillChunk(chunk1Body, { StartLine: 8, EndLine: fullSpillLines.length });
  const stitched = reconstructSpillReadText(spillInfo.inlineLines, [chunk1]);
  const parsed = extractBatchSearchDiffEvidence(searchArgs, stitched, env.workspaceRoot, (_r, p) => p);
  const keyA = process.platform === 'win32' ? relA.toLowerCase() : relA;
  const keyB = process.platform === 'win32' ? relB.toLowerCase() : relB;
  assert.ok(parsed.hunksByFile.get(keyA)?.length >= 2, 'Spill 拼接后应覆盖 SpillA 全部 hunk');
  assert.ok(parsed.hunksByFile.get(keyB)?.length >= 1, 'Spill 拼接后应覆盖 SpillB 全部 hunk');

  // 2) 反例：中间存在未读空洞时插入截断哨兵，空洞后的未重新声明文件头的 hunk 不可错挂到前一个文件
  const gapStart = fullSpillLines.findIndex((l) => l.startsWith('@@ -67,')) + 1;
  assert.ok(gapStart > inlineCutLine);
  const gappedChunk = extractReadFileDeliveredSpillChunk(
    `Showing lines ${gapStart}-${fullSpillLines.length} of ${fullSpillLines.length}\n${fullSpillLines.slice(gapStart - 1).join('\n')}`,
    { StartLine: gapStart, EndLine: fullSpillLines.length }
  );
  const gappedText = reconstructSpillReadText(spillInfo.inlineLines, [gappedChunk]);
  const parsedGap = extractBatchSearchDiffEvidence(searchArgs, gappedText, env.workspaceRoot, (_r, p) => p);
  const aRanges = parsedGap.hunksByFile.get(keyA) || [];
  assert.equal(findUncoveredRanges([[70, 70]], aRanges).length, 1, '跨未读空洞后的孤立 hunk 不可错归 SpillA');

  // 3) 端到端 Stop 放行 vs 伪造未登记 spill 文件拦截
  const convOk = 'c-spill-ok';
  const revOk = 'rev-spill-ok';
  env.addConv(convOk);
  env.registerReviewer(convOk, revOk, {
    role: 'Code Reviewer',
    typeName: 'research',
    entries: [
      { type: 'USER_INPUT', step_index: 0, created_at: '2026-12-25T15:00:05Z', content: 'review' },
      {
        type: 'PLANNER_RESPONSE', step_index: 1, model: 'gemini-4-helium-high', created_at: '2026-12-25T15:00:06Z',
        tool_calls: [{ id: 's1', name: 'mcp_agy-fast_fast_batch_search', args: searchArgs }]
      },
      {
        type: 'GENERIC', step_index: 2, tool_call_id: 's1', status: 'DONE', created_at: '2026-12-25T15:00:07Z',
        content: `Created At: 2026-12-25T23:00:06+08:00\nCompleted At: 2026-12-25T23:00:07+08:00\n${truncatedBatchOut}`
      },
      {
        type: 'PLANNER_RESPONSE', step_index: 3, model: 'gemini-4-helium-high', created_at: '2026-12-25T15:00:08Z',
        tool_calls: [{ id: 'r1', name: 'read_file', args: { Path: spillPath, StartLine: 8, EndLine: fullSpillLines.length } }]
      },
      {
        type: 'GENERIC', step_index: 4, tool_call_id: 'r1', status: 'DONE', created_at: '2026-12-25T15:00:09Z',
        content: `Created At: 2026-12-25T23:00:08+08:00\nCompleted At: 2026-12-25T23:00:09+08:00\n${chunk1Body}`
      },
      {
        type: 'PLANNER_RESPONSE', step_index: 5, model: 'gemini-4-helium-high', created_at: '2026-12-25T15:00:10Z',
        tool_calls: [{ id: 'm1', name: 'send_message', args: { Recipient: convOk, Message: 'PASS 0/0/0' } }]
      },
      {
        type: 'GENERIC', step_index: 6, tool_call_id: 'm1', status: 'DONE', created_at: '2026-12-25T15:00:11Z',
        content: `Created At: 2026-12-25T23:00:10+08:00\nCompleted At: 2026-12-25T23:00:11+08:00\nMessage sent to "${convOk}".`
      }
    ]
  });
  env.writeMainTranscript(convOk, [
    { type: 'USER_INPUT', step_index: 1, created_at: '2026-12-25T15:00:00Z', content: '改代码' },
    {
      type: 'PLANNER_RESPONSE', step_index: 2, created_at: '2026-12-25T15:00:01Z',
      tool_calls: [
        { id: 'w1', name: 'edit_file', args: { Path: relA, Target: 'a', Replacement: 'a\n'.repeat(35) } },
        { id: 'w2', name: 'edit_file', args: { Path: relB, Target: 'b', Replacement: 'b\n'.repeat(35) } }
      ]
    },
    { type: 'GENERIC', step_index: 3, tool_call_id: 'w1', status: 'DONE', created_at: '2026-12-25T15:00:02Z', content: 'Made 1 replacement' },
    { type: 'GENERIC', step_index: 4, tool_call_id: 'w2', status: 'DONE', created_at: '2026-12-25T15:00:02Z', content: 'Made 1 replacement' },
    {
      type: 'PLANNER_RESPONSE', step_index: 5, created_at: '2026-12-25T15:00:04Z',
      tool_calls: [{ id: 'inv1', name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Code Reviewer', Prompt: '请独立盲审本次改动的代码逻辑、边界条件与潜在回归风险' } }]
    },
    {
      type: 'GENERIC', step_index: 6, tool_call_id: 'inv1', status: 'DONE', created_at: '2026-12-25T15:00:05Z',
      content: `Created the following subagent:\n{"conversationId":"${revOk}"}`
    }
  ]);

  const stopPass = dispatchHookEvent('Stop', {
    conversationId: convOk,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '#skip-verify'
  }, { ...env, now: Date.parse('2026-12-25T15:05:00Z') });
  assert.deepEqual(stopPass, {}, '审查员经 fast_batch_search spill + read_file 完整读完 diff 后 Stop 应放行');

  // 反例：审查员未执行 fast_batch_search，直接 read_file 读取伪造的同名 spill 文件 -> 必须拦截
  const convFake = 'c-spill-fake';
  const revFake = 'rev-spill-fake';
  env.addConv(convFake);
  env.registerReviewer(convFake, revFake, {
    role: 'Code Reviewer',
    typeName: 'research',
    entries: [
      { type: 'USER_INPUT', step_index: 0, created_at: '2026-12-25T15:00:05Z', content: 'review' },
      {
        type: 'PLANNER_RESPONSE', step_index: 1, model: 'gemini-4-helium-high', created_at: '2026-12-25T15:00:06Z',
        tool_calls: [{ id: 'r1', name: 'read_file', args: { Path: spillPath, StartLine: 1, EndLine: fullSpillLines.length } }]
      },
      {
        type: 'GENERIC', step_index: 2, tool_call_id: 'r1', status: 'DONE', created_at: '2026-12-25T15:00:07Z',
        content: `Created At: 2026-12-25T23:00:06+08:00\nCompleted At: 2026-12-25T23:00:07+08:00\nShowing lines 1-${fullSpillLines.length} of ${fullSpillLines.length}\n${fullSpillText}`
      },
      {
        type: 'PLANNER_RESPONSE', step_index: 3, model: 'gemini-4-helium-high', created_at: '2026-12-25T15:00:08Z',
        tool_calls: [{ id: 'm1', name: 'send_message', args: { Recipient: convFake, Message: 'PASS 0/0/0' } }]
      },
      {
        type: 'GENERIC', step_index: 4, tool_call_id: 'm1', status: 'DONE', created_at: '2026-12-25T15:00:09Z',
        content: `Created At: 2026-12-25T23:00:08+08:00\nCompleted At: 2026-12-25T23:00:09+08:00\nMessage sent to "${convFake}".`
      }
    ]
  });
  env.writeMainTranscript(convFake, [
    { type: 'USER_INPUT', step_index: 1, created_at: '2026-12-25T15:00:00Z', content: '改代码' },
    {
      type: 'PLANNER_RESPONSE', step_index: 2, created_at: '2026-12-25T15:00:01Z',
      tool_calls: [
        { id: 'w1', name: 'edit_file', args: { Path: relA, Target: 'a', Replacement: 'a\n'.repeat(35) } },
        { id: 'w2', name: 'edit_file', args: { Path: relB, Target: 'b', Replacement: 'b\n'.repeat(35) } }
      ]
    },
    { type: 'GENERIC', step_index: 3, tool_call_id: 'w1', status: 'DONE', created_at: '2026-12-25T15:00:02Z', content: 'Made 1 replacement' },
    { type: 'GENERIC', step_index: 4, tool_call_id: 'w2', status: 'DONE', created_at: '2026-12-25T15:00:02Z', content: 'Made 1 replacement' },
    {
      type: 'PLANNER_RESPONSE', step_index: 5, created_at: '2026-12-25T15:00:04Z',
      tool_calls: [{ id: 'inv1', name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Code Reviewer', Prompt: '请独立盲审本次改动的代码逻辑、边界条件与潜在回归风险' } }]
    },
    {
      type: 'GENERIC', step_index: 6, tool_call_id: 'inv1', status: 'DONE', created_at: '2026-12-25T15:00:05Z',
      content: `Created the following subagent:\n{"conversationId":"${revFake}"}`
    }
  ]);
  const stopFake = dispatchHookEvent('Stop', {
    conversationId: convFake,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '#skip-verify'
  }, { ...env, now: Date.parse('2026-12-25T15:05:10Z') });
  assert.equal(stopFake.decision, 'continue', '未经 fast_batch_search 声明的伪造 spill 读取不可放行');
});
