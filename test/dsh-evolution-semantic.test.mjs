/**
 * DSH 语义提炼回合（H05）单元测试
 *
 * 覆盖：证据导出与提示词生成、执行器注入（读 scan/evidence 写 proposals.json）、报告导入与收件箱、
 * 同一回合的幂等重放、结果不明时不重复创建、dryRun 只创建不执行、无引擎时仍给提示词、控制台三个操作。
 *
 * 全部使用临时数据目录与合成工作区；不联网、不跑真实模型、不读写真实天工目录。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { insertFrictionSignals, listInboxProposals } from '../src/core/evolution-store.mjs';
import { getEvolveRunsRoot } from '../src/core/evolve-workspace.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import {
  completeSemanticRound,
  createSemanticRound,
  getSemanticStatus,
  resolveRunIdFromRunDir,
  runSemanticEvolution
} from '../src/hosts/dsh/evolution-semantic.mjs';
import { registerSemanticConsoleOps } from '../src/hosts/dsh/console-ops.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';

const NOW = Date.parse('2026-12-14T10:00:00Z');
const QUOTE = '先给结论再列验证';

function fixture(t, options = {}) {
  const at = Math.trunc(Number(options.at) || NOW);
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-semantic-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const workspace = join(root, 'workspace');
  // 与测试隔离口径一致：TIANGONG_HOME_PER_DATA_DIR=1 时天工目录就在插件数据目录下。
  const home = join(dataDir, '.tiangong-home');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'README.md'), '# 合成项目\n');
  const wsHash = workspaceHash(workspace);
  insertFrictionSignals([
    { uid: 'seed-1', ts: at - 3000, conversationId: 's-1', workspaceHash: wsHash, signalType: 'user_feedback', payload: { category: 'instruction', quote: QUOTE } },
    { uid: 'seed-2', ts: at - 2000, conversationId: 's-2', workspaceHash: wsHash, signalType: 'user_feedback', payload: { category: 'instruction', quote: QUOTE } },
    { uid: 'seed-3', ts: at - 1000, conversationId: 's-3', workspaceHash: wsHash, signalType: 'user_feedback', payload: { category: 'instruction', quote: QUOTE } }
  ], { dataDir, now: at });
  const runtime = createRuntime({ dataDir, tiangongHome: home, workspace }, { version: '0.26.0' });
  return { root, dataDir, workspace, home, runtime, wsHash, runsRoot: getEvolveRunsRoot({ dataDir }) };
}

function runDirs(f) {
  return existsSync(f.runsRoot) ? readdirSync(f.runsRoot) : [];
}

/**
 * 合成「模型写出的 proposals.json」：只读本轮 scan.json 拿许可主题，按 evolution-reports 的字段要求写文件。
 */
function writeProposals(runDir, runId, options = {}) {
  const scan = JSON.parse(readFileSync(join(runDir, 'scan.json'), 'utf8'));
  assert.ok(Array.isArray(scan.topics) && scan.topics.length > 0, 'scan.json 必须列出许可主题');
  const decisions = [];
  const proposals = [];
  for (const topic of scan.topics) {
    const targets = Array.isArray(topic.allowedTargets) ? topic.allowedTargets : [];
    if (options.discard === true || targets.length === 0) {
      decisions.push({ topicKey: topic.topicKey, verdict: 'discarded', reason: '合成证据不足，剔除' });
      continue;
    }
    decisions.push({
      topicKey: topic.topicKey,
      verdict: 'accepted',
      reason: '同一反馈在三个独立会话重复出现',
      proposalIndexes: [proposals.length]
    });
    proposals.push({
      targetKind: targets[0],
      title: QUOTE,
      rationale: '三个会话都要求先给结论',
      draftPayload: {
        title: QUOTE,
        guidance: '汇报时先给结论，再列验证结果与依据。',
        category: 'feedback',
        memoryType: 'feedback',
        why: '方便快速确认结果',
        howToApply: '本项目汇报与收尾时'
      }
    });
  }
  const file = join(runDir, 'proposals.json');
  writeFileSync(file, JSON.stringify({ runId, decisions, proposals }, null, 2), 'utf8');
  return file;
}

test('语义回合：执行器读 scan/evidence 写出提案后导入成功，收件箱收到提案', async t => {
  const f = fixture(t);
  let seen = null;
  const runAgent = async ({ prompt, runDir, runId, skipSelfEvolve }) => {
    seen = { prompt, runDir, runId, skipSelfEvolve };
    assert.match(prompt, new RegExp('runId=' + runId));
    assert.ok(prompt.includes('【DSH 宿主执行说明】'), '提示词应带 DSH 宿主导入说明');
    assert.equal(/^- 导入命令：/m.test(prompt), false, 'DSH 不应保留不可执行的 CLI 导入命令');
    assert.equal(existsSync(join(runDir, 'scan.json')), true);
    assert.equal(existsSync(join(runDir, 'evidence.json')), true);
    const evidence = JSON.parse(readFileSync(join(runDir, 'evidence.json'), 'utf8'));
    assert.equal(evidence.kind, 'semantic');
    writeProposals(runDir, runId);
    return { ok: true, conversationId: 'dsh-semantic-' + runId };
  };

  const outcome = await runSemanticEvolution(f.runtime, { workspaceRoot: f.workspace, now: NOW, runAgent });
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.equal(outcome.stage, 'imported');
  assert.ok(outcome.runId > 0);
  assert.equal(outcome.accepted, 1);
  assert.equal(outcome.deduplicated, 0);
  assert.equal(seen.skipSelfEvolve, true, '执行器必须拿到 skipSelfEvolve 标记');
  assert.equal(seen.runId, outcome.runId);

  const inbox = listInboxProposals({ dataDir: f.dataDir, status: 'pending', limit: 10 });
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].targetKind, 'memory_private');
  assert.equal(inbox[0].title, QUOTE);

  const status = getSemanticStatus(f.runtime, { now: NOW + 1000 });
  assert.equal(status.ok, true);
  assert.equal(status.inProgress, false);
  assert.equal(status.lastResult.runId, outcome.runId);
  assert.equal(status.lastResult.status, 'imported');
  assert.equal(status.lastResult.accepted, 1);
});

test('幂等：同一 runId 第二次 complete 返回 replayed，不重复写收件箱', async t => {
  const f = fixture(t);
  const created = await createSemanticRound(f.runtime, { workspaceRoot: f.workspace, now: NOW });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.engine, 'unavailable');
  const proposalsPath = writeProposals(created.runDir, created.runId);
  assert.equal(existsSync(proposalsPath), true);

  const first = await completeSemanticRound(f.runtime, {
    runId: created.runId,
    result: { conversationId: 'dsh-replay-' + created.runId },
    now: NOW + 1000
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.replayed, false);
  assert.equal(first.accepted, 1);
  assert.ok(first.review, '导入成功后应回报审阅标记结果');

  const second = await completeSemanticRound(f.runtime, {
    runId: created.runId,
    result: { conversationId: 'dsh-replay-' + created.runId },
    now: NOW + 2000
  });
  assert.equal(second.ok, true);
  assert.equal(second.replayed, true);
  assert.equal(second.accepted, 0);
  assert.equal(listInboxProposals({ dataDir: f.dataDir, status: 'pending', limit: 10 }).length, 1, '重放不得重复入箱');

  const third = await completeSemanticRound(f.runtime, { runId: created.runId, result: {}, now: NOW + 3000 });
  assert.equal(third.ok, true);
  assert.equal(third.replayed, true);
  assert.equal(listInboxProposals({ dataDir: f.dataDir, status: 'pending', limit: 10 }).length, 1);
});

test('结果不明：执行器抛错时失败且不重复创建新回合', async t => {
  const f = fixture(t);
  const before = runDirs(f).length;
  const outcome = await runSemanticEvolution(f.runtime, {
    workspaceRoot: f.workspace,
    now: NOW,
    runAgent: async () => {
      throw new Error('执行器崩溃');
    }
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.stage, 'failed');
  assert.equal(outcome.reason, 'result_unknown');
  assert.equal(outcome.recovery, 'check_run_first');
  assert.ok(outcome.runId > 0);
  assert.match(String(outcome.recoveryEntry || ''), /evolution\.semantic\.complete/);
  assert.equal(runDirs(f).length, before + 1, '只有一轮导出');

  const again = await createSemanticRound(f.runtime, { workspaceRoot: f.workspace, now: NOW + 1000 });
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'run_in_progress');
  assert.equal(again.runId, outcome.runId);
  assert.equal(runDirs(f).length, before + 1, '不得因结果不明再导出新回合');

  const status = getSemanticStatus(f.runtime, { now: NOW + 2000 });
  assert.equal(status.inProgress, true);
  assert.equal(status.lastResult.status, 'running');
  assert.equal(status.lastResult.reason, 'result_unknown');
});

test('格式错误：proposals.json 无法解析时按 format_invalid 返回并保留回合', async t => {
  const f = fixture(t);
  const created = await createSemanticRound(f.runtime, { workspaceRoot: f.workspace, now: NOW });
  assert.equal(created.ok, true, JSON.stringify(created));
  writeFileSync(join(created.runDir, 'proposals.json'), '{ 这不是 JSON', 'utf8');

  const outcome = await completeSemanticRound(f.runtime, {
    runId: created.runId,
    result: { conversationId: 'dsh-bad-' + created.runId },
    now: NOW + 1000
  });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.reason, 'format_invalid');
  assert.equal(outcome.recovery, 'check_run_first');
  assert.equal(listInboxProposals({ dataDir: f.dataDir, status: 'pending', limit: 10 }).length, 0);

  // 修正文件后仍按原回合导入：不新建回合。
  writeProposals(created.runDir, created.runId);
  const retried = await completeSemanticRound(f.runtime, {
    runId: created.runId,
    result: { conversationId: 'dsh-bad-' + created.runId },
    now: NOW + 2000
  });
  assert.equal(retried.ok, true, JSON.stringify(retried));
  assert.equal(retried.accepted, 1);
});

test('dryRun 只创建回合：不执行执行器、不导入', async t => {
  const f = fixture(t);
  let calls = 0;
  const outcome = await runSemanticEvolution(f.runtime, {
    workspaceRoot: f.workspace,
    now: NOW,
    dryRun: true,
    runAgent: async () => {
      calls += 1;
      return { ok: true, conversationId: 'dsh-should-not-run' };
    }
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.stage, 'created');
  assert.equal(outcome.reason, 'dry_run');
  assert.ok(outcome.prompt.length > 0);
  assert.equal(calls, 0, 'dryRun 不得执行执行器');
  assert.equal(listInboxProposals({ dataDir: f.dataDir, status: 'pending', limit: 10 }).length, 0);
  assert.equal(getSemanticStatus(f.runtime, { now: NOW }).inProgress, true);
});

test('未注入执行器：engine 为 unavailable 但仍返回提示词，编号按回合目录解析', async t => {
  const first = fixture(t);
  const created = await createSemanticRound(first.runtime, { workspaceRoot: first.workspace, now: NOW });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.engine, 'unavailable');
  assert.ok(created.prompt.includes('scan.json'), '提示词应说明只读 scan.json');
  assert.ok(created.rulesPath && existsSync(created.rulesPath), '应写出提炼规则文件');

  const resolved = resolveRunIdFromRunDir({ dataDir: first.dataDir, runDir: created.runDir });
  assert.deepEqual(resolved, { ok: true, runId: created.runId, name: resolved.name, reason: '' });
  const unresolved = resolveRunIdFromRunDir({
    dataDir: first.dataDir,
    runDir: join(first.runsRoot, '20261214-100000-ws-ffffffffffffffffffffffffffffffff')
  });
  assert.equal(unresolved.ok, false);
  assert.equal(unresolved.reason, 'run_id_unresolved');
  assert.equal(unresolved.runId, 0);

  const second = fixture(t);
  const orchestrated = await runSemanticEvolution(second.runtime, { workspaceRoot: second.workspace, now: NOW });
  assert.equal(orchestrated.ok, true);
  assert.equal(orchestrated.stage, 'created');
  assert.equal(orchestrated.reason, 'engine_unavailable');
  assert.ok(orchestrated.prompt.length > 0);
  assert.equal(orchestrated.engine, 'unavailable');
});

test('控制台：start 返回提示词、complete 导入、status 反映最近结果', async t => {
  // 控制台 start 走真实时钟，因此线索要落在「当前时间近 7 天」内。
  const f = fixture(t, { at: Date.now() - 60_000 });
  const dispose = registerSemanticConsoleOps(f.runtime);
  t.after(() => dispose());
  const { getConsoleOp } = await import('../src/hosts/dsh/console-ops.mjs');
  const statusOp = getConsoleOp('evolution.semantic.status');
  const startOp = getConsoleOp('evolution.semantic.start');
  const completeOp = getConsoleOp('evolution.semantic.complete');
  assert.ok(statusOp && startOp && completeOp);

  const before = await statusOp.handler(f.runtime, {});
  assert.equal(before.inProgress, false);
  assert.equal(before.engine, 'unavailable');

  const started = await startOp.handler(f.runtime, { dryRun: true, workspaceRoot: f.workspace });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.ok(started.runId > 0);
  assert.ok(started.prompt.length > 0);
  assert.equal(started.stage, 'created');

  // 手动路径：模型按提示词写出本回合的 proposals.json，再由控制台回收。
  writeProposals(started.runDir, started.runId);
  const completed = await completeOp.handler(f.runtime, {
    runId: started.runId,
    report: { conversationId: 'dsh-manual-' + started.runId, note: '合成回报' }
  });
  assert.equal(completed.ok, true, JSON.stringify(completed));
  assert.equal(completed.accepted, 1);

  const after = await statusOp.handler(f.runtime, {});
  assert.equal(after.inProgress, false);
  assert.equal(after.lastResult.status, 'imported');
  assert.equal(after.lastResult.runId, started.runId);

  const replay = await completeOp.handler(f.runtime, {
    runId: started.runId,
    report: { conversationId: 'dsh-manual-' + started.runId }
  });
  assert.equal(replay.replayed, true);

  await assert.rejects(
    async () => completeOp.handler(f.runtime, { runId: 0 }),
    (error) => error.code === 'INVALID_ARGUMENT'
  );
});
