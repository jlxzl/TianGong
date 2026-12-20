import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import {
  advanceBlueprintStage,
  closeBlueprint,
  confirmBlueprintAttempt,
  getBlueprintSchedule,
  initBlueprint,
  matchPathToScopes as match,
  readBlueprint,
  setBlueprintPaused
} from '../src/core/blueprint.mjs';
import {
  checkSliceDelivery,
  collectBlueprintReceipts,
  evaluateBlueprintEvidence,
  evaluateSliceEvidence
} from '../src/core/blueprint-evidence.mjs';
import { observeEngineeringRecovery } from '../src/core/engineering-recovery.mjs';
import { stopRelayChain } from '../src/core/relay.mjs';
import { runBlueprintCli } from '../src/cli/blueprint-cli.mjs';
import { runRelayCli } from '../src/cli/relay-cli.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const MODEL = 'gemini-4-neon-xhigh';

function createEnv(t, prefix = 'tg-orphan-rec-') {
  const base = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const workspaceRoot = join(base, 'work');
  const dataDir = join(base, 'data');
  const appDataDir = join(base, 'ag');
  for (const dir of [workspaceRoot, dataDir, appDataDir]) mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', workspaceRoot]);
  return { base, workspaceRoot, dataDir, appDataDir };
}

function makeTwoPhaseBlueprint(overrides = {}) {
  return {
    version: 3,
    kind: 'engineering',
    orchestration: 'swarm',
    projectTitle: '认证体系重构回归测试',
    goal: '验证自动确认、跨蓝图隔离、越界路径与孤儿硬停蓝图安全废弃',
    envCheck: { checked: true, available: ['node'], gaps: [] },
    acceptanceCriteria: ['阶段 1 验证通过', '阶段 2 验证通过'],
    requirements: [
      {
        id: 'R1',
        criterionIndex: 0,
        source: '测试规范 §1',
        phaseId: 'P1',
        sliceId: 'S1',
        scope: 'local',
        kind: 'test',
        environment: 'isolated',
        requiresSignoff: false,
        command: 'node check.mjs',
        reportPath: 'reports/p1.json',
        cases: [{ id: 'C1', assertions: ['ok'] }]
      },
      {
        id: 'R2',
        criterionIndex: 1,
        source: '测试规范 §2',
        phaseId: 'P2',
        sliceId: 'S2',
        scope: 'local',
        kind: 'test',
        environment: 'isolated',
        requiresSignoff: false,
        command: 'node check2.mjs',
        reportPath: 'reports/p2.json',
        cases: [{ id: 'C2', assertions: ['ok'] }]
      }
    ],
    phases: [
      {
        id: 'P1',
        title: '阶段 1',
        stages: {
          freeze: { sharedFiles: ['src/s1/**'], contracts: ['c1'] },
          build: {
            waves: [{
              id: 'W0',
              title: 'Wave 0',
              slices: [{
                id: 'S1',
                kind: 'freeze',
                title: '冻结 S1',
                owner: 'freeze-s1',
                tier: 'L1',
                writeScopes: ['src/s1/**'],
                inputs: [],
                dependsOn: [],
                requires: [],
                producesContracts: ['c1'],
                resources: [],
                verifyCmd: 'node check.mjs'
              }]
            }]
          },
          review: { strategy: 'single', invariants: ['独立核对'] },
          verify: { mode: 'live', entryPoints: ['node check.mjs'] },
          land: { regressionCmd: 'node check.mjs' }
        }
      },
      {
        id: 'P2',
        title: '阶段 2',
        requires: ['landed:P1'],
        stages: {
          freeze: { sharedFiles: [], contracts: [] },
          build: {
            waves: [{
              id: 'W1',
              title: 'Wave 1',
              slices: [{
                id: 'S2',
                kind: 'implementation',
                title: '实施 S2',
                owner: 'eng-s2',
                tier: 'L1',
                writeScopes: ['src/s2/**'],
                inputs: ['src/s1/**'],
                dependsOn: ['S1'],
                requires: ['contract:c1'],
                producesContracts: [],
                resources: [],
                verifyCmd: 'node check2.mjs'
              }]
            }]
          },
          review: { strategy: 'single', invariants: ['独立核对'] },
          verify: { mode: 'live', entryPoints: ['node check2.mjs'] },
          land: { regressionCmd: 'node check2.mjs' }
        }
      }
    ],
    ...overrides
  };
}

function upsertConv(appDataDir, {
  id,
  agentName = '',
  parentId = '',
  killed = 0,
  status = 'CASCADE_RUN_STATUS_IDLE',
  projectId = 'fixture',
  modifiedAt = new Date(1_800_000_005_000).toISOString(),
  workspaceUri = ''
}) {
  const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      agent_name TEXT,
      parent_conversation_id TEXT,
      killed INTEGER DEFAULT 0,
      status TEXT,
      last_modified_time TEXT,
      project_id TEXT,
      workspace_uris TEXT
    )`);
    db.prepare(`INSERT OR REPLACE INTO conversation_summaries
      (conversation_id, agent_name, parent_conversation_id, killed, status, last_modified_time, project_id, workspace_uris)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id,
      agentName,
      parentId,
      killed,
      status,
      modifiedAt,
      projectId,
      workspaceUri ? JSON.stringify([workspaceUri]) : '[]'
    );
  } finally {
    db.close();
  }
}

function writeLog(appDataDir, convId, filename, entries) {
  const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, filename);
  writeFileSync(file, entries.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  return file;
}

function writeWorkerDescriptor(appDataDir, rootId, childId, agentName) {
  const dir = join(appDataDir, 'brain', rootId, '.system_generated', 'subagents');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${childId}.json`), JSON.stringify({
    conversationId: childId,
    subagentDescriptor: { typeName: 'worker', role: `Swarm Worker (${agentName})` }
  }), 'utf8');
}

async function captureStdout(fn) {
  let out = '';
  const orig = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => { out += String(chunk); return true; };
  try {
    const code = await fn();
    return { code, out };
  } finally {
    process.stdout.write = orig;
  }
}

test('真机 AG 转录适配：无 tool_call_id、精简版截断、整秒时间戳与 PreToolUse 改参头均能自动确认，歧义与重放仍拒绝', t => {
  const env = createEnv(t, 'tg-real-ag-rec-');
  const t0 = 1_800_000_000_000; // 2027-01-15T08:00:00.000Z
  const ctx = { ...env, conversationId: 'root-real', now: t0 };
  createBlueprintProof(ctx);
  const init = initBlueprint(makeTwoPhaseBlueprint(), ctx);
  assert.ok(init.ok, JSON.stringify(init));

  // PreToolUse 在整秒后 350ms 触发，且会改写 brief 注入切片定位提示（含禁写仓外 Temp 脚本提醒）
  const hook = dispatchHookEvent('PreToolUse', {
    conversationId: 'root-real',
    workspacePaths: [env.workspaceRoot],
    lastUserInput: '继续实施',
    toolCall: {
      id: 'hook-call-999',
      name: 'swarm',
      args: { action: 'add', name: 'freeze-s1', model: MODEL, brief: '冻结 S1 契约' }
    }
  }, { ...ctx, now: t0 + 10_350 });
  assert.equal(hook.decision, 'allow', hook.reason);
  assert.match(hook.overwrite?.brief || '', /严禁写范围外文件（含仓外 Temp 脚本\/临时工程）/);

  const childId = '11111111-1111-4111-8111-111111111111';
  upsertConv(env.appDataDir, { id: childId, agentName: 'freeze-s1', parentId: 'root-real', modifiedAt: '2027-01-15T08:00:11Z' });
  writeWorkerDescriptor(env.appDataDir, 'root-real', childId, 'freeze-s1');

  // 1) 精简版 transcript.jsonl 带 truncated_fields: ["tool_calls"]（真机长 brief 常态）
  writeLog(env.appDataDir, 'root-real', 'transcript.jsonl', [
    {
      step_index: 10,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2027-01-15T08:00:10Z',
      tool_calls: [{ name: 'swarm', args: { action: 'add', name: 'freeze-s1', brief: '<truncated>' } }],
      truncated_fields: ['tool_calls']
    },
    {
      step_index: 11,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2027-01-15T08:00:10Z',
      content: `Created At: 2027-01-15T08:00:10Z\nCompleted At: 2027-01-15T08:00:10Z\nA pre-tool hook changed the arguments of this tool call before it ran. Changed: brief.\n\n${JSON.stringify({ status: 'added', name: 'freeze-s1', conversation_id: childId })}`
    }
  ]);

  // 2) 完整版 transcript_full.jsonl：tool_calls 无 id/tool_call_id，且同秒完成（10Z 对应 t0 + 10_000 < requestedAt t0 + 10_350）
  const fullEntries = [
    {
      step_index: 10,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2027-01-15T08:00:10Z',
      tool_calls: [{ name: 'swarm', args: { action: 'add', name: 'freeze-s1', model: MODEL, brief: '冻结 S1 契约' } }]
    },
    {
      step_index: 11,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2027-01-15T08:00:10Z',
      content: `Created At: 2027-01-15T08:00:10Z\nCompleted At: 2027-01-15T08:00:10Z\nA pre-tool hook changed the arguments of this tool call before it ran. Changed: brief.\n\n${JSON.stringify({ status: 'added', name: 'freeze-s1', conversation_id: childId })}`
    }
  ];
  const fullFile = writeLog(env.appDataDir, 'root-real', 'transcript_full.jsonl', fullEntries);

  // 反例：重放同一条无编号派工（step_index/at/args 相同）时必须拒认
  appendFileSync(fullFile, fullEntries.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  const bp0 = readBlueprint(init.blueprintPath);
  const dupRes = observeEngineeringRecovery(bp0, getBlueprintSchedule(bp0), { ...ctx, now: t0 + 12_000 });
  assert.equal(dupRes.changed, false, '无编号派工重放时不得自动确认');

  // 恢复单条完整回执，确认自动补齐 confirmed 与 memberIdentity
  writeLog(env.appDataDir, 'root-real', 'transcript_full.jsonl', fullEntries);
  const bp1 = readBlueprint(init.blueprintPath);
  const okRes = observeEngineeringRecovery(bp1, getBlueprintSchedule(bp1), { ...ctx, now: t0 + 12_000 });
  assert.equal(okRes.changed, true, '真机无 tool_call_id 同秒完整回执应成功自动确认');
  const after = readBlueprint(init.blueprintPath);
  assert.equal(after.runtime.attempts[0].status, 'confirmed');
  assert.equal(after.runtime.attempts[0].memberIdentity, digest(childId));
  assert.deepEqual(after.runtime.sliceEvidence.S1.authors, [digest(childId)]);

  // 反例：无编号同秒先成功、随后不完整/截断批次必须清除同名候选，不得借前序回执误确认
  const envInc = createEnv(t, 'tg-unkeyed-inc-');
  const ctxInc = { ...envInc, conversationId: 'root-inc', now: t0 };
  createBlueprintProof(ctxInc);
  const initInc = initBlueprint(makeTwoPhaseBlueprint(), ctxInc);
  assert.ok(initInc.ok);
  assert.equal(dispatchHookEvent('PreToolUse', {
    conversationId: 'root-inc',
    workspacePaths: [envInc.workspaceRoot],
    lastUserInput: '继续实施',
    toolCall: { id: 'hook-inc', name: 'swarm', args: { action: 'add', name: 'freeze-s1', model: MODEL, brief: '冻结 S1' } }
  }, { ...ctxInc, now: t0 + 10_350 }).decision, 'allow');
  upsertConv(envInc.appDataDir, { id: childId, agentName: 'freeze-s1', parentId: 'root-inc', modifiedAt: '2027-01-15T08:00:11Z' });
  writeLog(envInc.appDataDir, 'root-inc', 'transcript_full.jsonl', [
    ...fullEntries,
    {
      step_index: 12,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2027-01-15T08:00:10Z',
      tool_calls: [{ name: 'swarm', args: { action: 'add', name: 'freeze-s1', model: MODEL, brief: '重复派工被截断' } }],
      truncated_fields: ['tool_calls']
    }
  ]);
  const bpInc = readBlueprint(initInc.blueprintPath);
  assert.equal(observeEngineeringRecovery(bpInc, getBlueprintSchedule(bpInc), { ...ctxInc, now: t0 + 12_000 }).changed, false);

  // 反例：受损无名截断批次（call.args 缺损使 dispatchName 返回空串）同样必须清空旧的无编号候选
  writeLog(envInc.appDataDir, 'root-inc', 'transcript_full.jsonl', [
    ...fullEntries,
    {
      step_index: 13,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2027-01-15T08:00:10Z',
      tool_calls: [{ name: 'swarm', args: {} }],
      truncated_fields: ['tool_calls']
    }
  ]);
  const bpIncUnnamed = readBlueprint(initInc.blueprintPath);
  assert.equal(observeEngineeringRecovery(bpIncUnnamed, getBlueprintSchedule(bpIncUnnamed), { ...ctxInc, now: t0 + 12_000 }).changed, false);
});

test('advance in_review 自动补确认未确认租约，且 confirmBlueprintAttempt 支持对无身份 handed_back 单次补录', t => {
  const env = createEnv(t, 'tg-inreview-autoconfirm-');
  const t0 = 1_800_000_000_000;
  const ctx = { ...env, conversationId: 'root-auto', now: t0 };
  createBlueprintProof(ctx);
  const init = initBlueprint(makeTwoPhaseBlueprint(), ctx);
  assert.ok(init.ok);

  assert.equal(dispatchHookEvent('PreToolUse', {
    conversationId: 'root-auto',
    workspacePaths: [env.workspaceRoot],
    lastUserInput: '开始 S1',
    toolCall: { id: 'req-s1', name: 'swarm', args: { action: 'add', name: 'freeze-s1', model: MODEL, brief: '冻结 S1' } }
  }, { ...ctx, now: t0 + 10_200 }).decision, 'allow');

  const childId = '22222222-2222-4222-8222-222222222222';
  const wsUri = pathToFileURL(env.workspaceRoot).href;
  upsertConv(env.appDataDir, { id: childId, agentName: 'freeze-s1', parentId: 'root-auto', modifiedAt: '2027-01-15T08:00:15Z', workspaceUri: wsUri });
  writeWorkerDescriptor(env.appDataDir, 'root-auto', childId, 'freeze-s1');
  writeLog(env.appDataDir, 'root-auto', 'transcript_full.jsonl', [
    {
      step_index: 5,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2027-01-15T08:00:10Z',
      tool_calls: [{ name: 'swarm', args: { action: 'add', name: 'freeze-s1', model: MODEL, brief: '冻结 S1' } }]
    },
    {
      step_index: 6,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2027-01-15T08:00:11Z',
      content: `Created At: 2027-01-15T08:00:10Z\nCompleted At: 2027-01-15T08:00:11Z\n${JSON.stringify({ status: 'added', name: 'freeze-s1', conversation_id: childId })}`
    }
  ]);

  // worker 实际写入 src/s1/contract.js
  mkdirSync(join(env.workspaceRoot, 'src/s1'), { recursive: true });
  const targetFile = join(env.workspaceRoot, 'src/s1/contract.js');
  writeFileSync(targetFile, 'export const AUTH_V4 = true;\n', 'utf8');
  writeLog(env.appDataDir, childId, 'transcript_full.jsonl', [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: MODEL,
      status: 'DONE',
      created_at: '2027-01-15T08:00:12Z',
      tool_calls: [{ name: 'write_file', args: { Path: targetFile, Content: 'export const AUTH_V4 = true;\n' } }]
    },
    { step_index: 2, type: 'GENERIC', status: 'DONE', created_at: '2027-01-15T08:00:12Z', content: 'Created file.' }
  ]);

  // 未运行 observeEngineeringRecovery，直接 advance in_review 应自动从宿主回执补确认身份
  const adv = advanceBlueprintStage({
    ...ctx,
    sliceId: 'S1',
    status: 'in_review',
    now: t0 + 15_000
  });
  assert.equal(adv.ok, true, JSON.stringify(adv));
  const after = readBlueprint(init.blueprintPath);
  assert.equal(after.runtime.attempts[0].status, 'handed_back');
  assert.equal(after.runtime.attempts[0].memberIdentity, digest(childId));
  assert.ok(after.runtime.attempts[0].confirmedAt >= after.runtime.attempts[0].requestedAt);

  // checkSliceDelivery preflight 不再报未授权写入或归属不明文件
  const preflight = checkSliceDelivery(after, after.phases[0], after.phases[0].stages.build.waves[0].slices[0], 'preflight', {
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    match,
    now: t0 + 16_000
  });
  assert.equal(preflight.ok, false, '尚未独立复核时 preflight 应返回缺证明细');
  assert.deepEqual(preflight.missingWrites, [], `不应存在归属不明写入: ${preflight.message}`);
  assert.doesNotMatch(preflight.message || '', /未获授权成员写入/);
  assert.match(preflight.message || '', /缺少独立复核/);

  // 测试单次补录未绑定身份的 handed_back（例如历史蓝图）
  const env2 = createEnv(t, 'tg-backfill-');
  const ctx2 = { ...env2, conversationId: 'root-bf', now: t0 };
  const init2 = initBlueprint(makeTwoPhaseBlueprint(), ctx2);
  assert.ok(init2.ok);
  assert.equal(dispatchHookEvent('PreToolUse', {
    conversationId: 'root-bf',
    workspacePaths: [env2.workspaceRoot],
    lastUserInput: '开始 S1',
    toolCall: { id: 'req-bf', name: 'swarm', args: { action: 'add', name: 'freeze-s1', model: MODEL, brief: '冻结 S1' } }
  }, { ...ctx2, now: t0 + 2000 }).decision, 'allow');
  mkdirSync(join(env2.workspaceRoot, 'src/s1'), { recursive: true });
  writeFileSync(join(env2.workspaceRoot, 'src/s1/a.js'), 'export const a = 1;\n', 'utf8');
  assert.equal(advanceBlueprintStage({ ...ctx2, sliceId: 'S1', status: 'in_review', now: t0 + 4000 }).ok, true);
  const attId = readBlueprint(init2.blueprintPath).runtime.attempts[0].attemptId;
  assert.equal(readBlueprint(init2.blueprintPath).runtime.attempts[0].memberIdentity, '');

  const bf1 = confirmBlueprintAttempt({
    ...ctx2,
    attemptId: attId,
    status: 'confirmed',
    memberIdentity: '33333333-3333-4333-8333-333333333333',
    now: t0 + 5000
  });
  assert.equal(bf1.ok, true, JSON.stringify(bf1));
  assert.equal(bf1.attempt.status, 'handed_back', '补录不得重开已交回租约');
  assert.equal(bf1.attempt.memberIdentity, digest('33333333-3333-4333-8333-333333333333'));
  assert.equal(bf1.attempt.endedAt, t0 + 4000);
  assert.ok(bf1.attempt.confirmedAt >= bf1.attempt.requestedAt);

  // 已有身份的 handed_back 不得二次篡改（无论传 confirmed 还是 handed_back）
  for (const st of ['confirmed', 'handed_back']) {
    const bf2 = confirmBlueprintAttempt({
      ...ctx2,
      attemptId: attId,
      status: st,
      memberIdentity: '44444444-4444-4444-8444-444444444444',
      now: t0 + 6000
    });
    assert.equal(bf2.ok, false, `终态 handed_back 传入 ${st} 与新身份不得覆盖`);
    assert.equal(bf2.code, 'STALE_ATTEMPT');
  }
  // 终态幂等重发同身份不得改写 endedAt
  const idem = confirmBlueprintAttempt({
    ...ctx2,
    attemptId: attId,
    status: 'handed_back',
    memberIdentity: '33333333-3333-4333-8333-333333333333',
    now: t0 + 6500
  });
  assert.equal(idem.ok, true);
  assert.equal(idem.attempt.endedAt, t0 + 4000);

  // 旧世代无身份 handed_back 即使传 status:'handed_back' 也不得绕过世代校验补录
  const bpStaleGen = readBlueprint(init2.blueprintPath);
  bpStaleGen.runtime.generation = 2;
  bpStaleGen.runtime.attempts[0].memberIdentity = '';
  writeFileSync(init2.blueprintPath, JSON.stringify(bpStaleGen, null, 2), 'utf8');
  const staleGenRes = confirmBlueprintAttempt({
    ...ctx2,
    attemptId: attId,
    status: 'handed_back',
    memberIdentity: '55555555-5555-4555-8555-555555555555',
    now: t0 + 6800
  });
  assert.equal(staleGenRes.ok, false);
  assert.equal(staleGenRes.code, 'STALE_ATTEMPT');

  // 场景 C：存在真实宿主 worker 描述符但根转录无匹配创建回执（歧义/未核实），advance in_review 必须阻断报 ATTEMPT_UNCONFIRMED
  const env3 = createEnv(t, 'tg-ambiguous-');
  const ctx3 = { ...env3, conversationId: 'root-amb', now: t0 };
  createBlueprintProof(ctx3);
  const init3 = initBlueprint(makeTwoPhaseBlueprint(), ctx3);
  assert.ok(init3.ok);
  assert.equal(dispatchHookEvent('PreToolUse', {
    conversationId: 'root-amb',
    workspacePaths: [env3.workspaceRoot],
    lastUserInput: '开始 S1',
    toolCall: { id: 'req-amb', name: 'swarm', args: { action: 'add', name: 'freeze-s1', model: MODEL, brief: '冻结 S1' } }
  }, { ...ctx3, now: t0 + 2000 }).decision, 'allow');
  const rogueChild = '77777777-7777-4777-8777-777777777777';
  upsertConv(env3.appDataDir, { id: rogueChild, agentName: 'freeze-s1', parentId: 'root-amb', modifiedAt: '2027-01-15T08:00:05Z', workspaceUri: pathToFileURL(env3.workspaceRoot).href });
  writeWorkerDescriptor(env3.appDataDir, 'root-amb', rogueChild, 'freeze-s1');
  writeLog(env3.appDataDir, 'root-amb', 'transcript_full.jsonl', [
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2027-01-15T08:00:01Z', tool_calls: [] }
  ]);
  mkdirSync(join(env3.workspaceRoot, 'src/s1'), { recursive: true });
  writeFileSync(join(env3.workspaceRoot, 'src/s1/a.js'), 'export const z = 1;\n', 'utf8');
  const ambRes = advanceBlueprintStage({ ...ctx3, sliceId: 'S1', status: 'in_review', now: t0 + 4000 });
  assert.equal(ambRes.ok, false);
  assert.equal(ambRes.code, 'ATTEMPT_UNCONFIRMED');
  assert.equal(readBlueprint(init3.blueprintPath).runtime.attempts[0].status, 'reserved', '歧义拦阻时不得静默关进 handed_back');

  // unconfirmed_timeout 无身份且无法核实回执时，advance in_review 绝不静默关进 handed_back
  const envTo = createEnv(t, 'tg-timeout-block-');
  const ctxTo = { ...envTo, conversationId: 'root-to', now: t0 };
  const initTo = initBlueprint(makeTwoPhaseBlueprint(), ctxTo);
  assert.ok(initTo.ok);
  assert.equal(dispatchHookEvent('PreToolUse', {
    conversationId: 'root-to',
    workspacePaths: [envTo.workspaceRoot],
    lastUserInput: '开始 S1',
    toolCall: { id: 'req-to', name: 'swarm', args: { action: 'add', name: 'freeze-s1', model: MODEL, brief: '冻结 S1' } }
  }, { ...ctxTo, now: t0 + 2000 }).decision, 'allow');
  assert.equal(confirmBlueprintAttempt({ ...ctxTo, sliceId: 'S1', status: 'unconfirmed_timeout', now: t0 + 3000 }).ok, true);
  mkdirSync(join(envTo.workspaceRoot, 'src/s1'), { recursive: true });
  writeFileSync(join(envTo.workspaceRoot, 'src/s1/a.js'), 'export const t = 1;\n', 'utf8');
  const toBlocked = advanceBlueprintStage({ ...ctxTo, sliceId: 'S1', status: 'in_review', now: t0 + 4000 });
  assert.equal(toBlocked.ok, false);
  assert.equal(toBlocked.code, 'ATTEMPT_UNCONFIRMED');
  assert.equal(readBlueprint(initTo.blueprintPath).runtime.attempts[0].status, 'unconfirmed_timeout');

  // 场景 D：同一派工窗口内存在 2 条同名 swarm.add 成功回执，即便 DB 中仅落入 1 行候选，也不得提前放行
  const envDupWin = createEnv(t, 'tg-dup-win-');
  const ctxDupWin = { ...envDupWin, conversationId: 'root-dw', now: t0 };
  createBlueprintProof(ctxDupWin);
  const initDw = initBlueprint(makeTwoPhaseBlueprint(), ctxDupWin);
  assert.ok(initDw.ok);
  assert.equal(dispatchHookEvent('PreToolUse', {
    conversationId: 'root-dw',
    workspacePaths: [envDupWin.workspaceRoot],
    lastUserInput: '开始 S1',
    toolCall: { id: 'req-dw', name: 'swarm', args: { action: 'add', name: 'freeze-s1', model: MODEL, brief: '冻结 S1' } }
  }, { ...ctxDupWin, now: t0 + 10_200 }).decision, 'allow');
  const dwChild1 = '88888888-8888-4888-8888-888888888881';
  const dwChild2 = '88888888-8888-4888-8888-888888888882';
  // DB 中故意只写入 dwChild1（模拟 dwChild2 DB 延迟尚未落库）
  upsertConv(envDupWin.appDataDir, { id: dwChild1, agentName: 'freeze-s1', parentId: 'root-dw', modifiedAt: '2027-01-15T08:00:11Z', workspaceUri: pathToFileURL(envDupWin.workspaceRoot).href });
  writeWorkerDescriptor(envDupWin.appDataDir, 'root-dw', dwChild1, 'freeze-s1');
  writeLog(envDupWin.appDataDir, 'root-dw', 'transcript_full.jsonl', [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2027-01-15T08:00:10Z',
      tool_calls: [{ name: 'swarm', args: { action: 'add', name: 'freeze-s1', model: MODEL, brief: 'A' } }]
    },
    {
      step_index: 2,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2027-01-15T08:00:11Z',
      content: `Created At: 2027-01-15T08:00:10Z\nCompleted At: 2027-01-15T08:00:11Z\n${JSON.stringify({ status: 'added', name: 'freeze-s1', conversation_id: dwChild1 })}`
    },
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: '2027-01-15T08:00:10Z',
      tool_calls: [{ name: 'swarm', args: { action: 'add', name: 'freeze-s1', model: MODEL, brief: 'B' } }]
    },
    {
      step_index: 4,
      type: 'GENERIC',
      status: 'DONE',
      created_at: '2027-01-15T08:00:11Z',
      content: `Created At: 2027-01-15T08:00:10Z\nCompleted At: 2027-01-15T08:00:11Z\n${JSON.stringify({ status: 'added', name: 'freeze-s1', conversation_id: dwChild2 })}`
    }
  ]);
  mkdirSync(join(envDupWin.workspaceRoot, 'src/s1'), { recursive: true });
  writeFileSync(join(envDupWin.workspaceRoot, 'src/s1/a.js'), 'export const d = 1;\n', 'utf8');
  const dwRes = advanceBlueprintStage({ ...ctxDupWin, sliceId: 'S1', status: 'in_review', now: t0 + 14_000 });
  assert.equal(dwRes.ok, false, '同窗存在 2 条同名派工回执时即使 DB 仅 1 行也必须报歧义');
  assert.equal(dwRes.code, 'ATTEMPT_UNCONFIRMED');
});

test('跨蓝图时间隔离与越界路径可视化：旧蓝图退役成员不污染新蓝图，仓外 Temp 与 fast_apply_edits 越界均暴露脱敏路径', t => {
  const env = createEnv(t, 'tg-cross-bp-');
  const root = 'root-same';
  const file = 'src/s1/contract.cs';
  const cmd = 'node check.mjs';
  const slice = { id: 'S1', owner: 'freeze-new', tier: 'L1', writeScopes: ['src/s1/**'], verifyCmd: cmd };
  const phase = { stages: { build: { waves: [{ slices: [slice] }] }, review: {}, verify: {}, land: { regressionCmd: cmd } } };
  const tFrozen = 1_800_000_060_000; // 新蓝图在 +60s 冻结

  const makeReceipts = (calls) => collectBlueprintReceipts(calls.flatMap(([name, args, content, isoAt], i) => [
    { type: 'PLANNER_RESPONSE', created_at: isoAt, tool_calls: [{ name, args }] },
    { type: 'GENERIC', status: 'DONE', created_at: isoAt, step_index: 10 + i * 2, content }
  ]), env.workspaceRoot);

  const member = (name, receipts) => ({
    id: digest(name),
    parent: root,
    idle: true,
    name,
    models: ['core'],
    receipts,
    tools: receipts.map(r => r.name)
  });

  // 退役旧成员在 t0+10s（早于新蓝图 frozenAt=+60s）写过同一路径
  const oldRetired = member('old-retired', makeReceipts([
    ['write_file', { Path: join(env.workspaceRoot, file) }, 'Created file.', '2027-01-15T08:00:10Z']
  ]));
  // 新蓝图合法作者在 +65s 写同一路径
  const newAuthor = member('freeze-new', makeReceipts([
    ['write_file', { Path: join(env.workspaceRoot, file) }, 'Created file.', '2027-01-15T08:01:05Z']
  ]));
  const reviewer = member('reviewer-1', [
    { name: 'read_file', path: file, at: tFrozen + 10_000, passed: true, range: [1, 2, 2] },
    { name: 'post_message', report: 'TG-REVIEW snap-ok PASS 0/0/0\n已核验新蓝图切片代码与契约，无缺陷。', passed: true, at: tFrozen + 11_000 }
  ]);
  const coordinator = member(root, makeReceipts([
    ['run_command', { CommandLine: cmd, Cwd: env.workspaceRoot }, 'Command exited with code 0.\n\npassed', '2027-01-15T08:01:12Z']
  ]));
  coordinator.id = digest(root);

  const baseInput = {
    root,
    workspaceRoot: env.workspaceRoot,
    match,
    slice,
    phase,
    stage: 'verify',
    roles: { codeReviewer: 'core', l1Core: 'core' },
    snapshot: { ok: true, files: [file], scopedFiles: [file], digest: 'snap-ok', scopedDigest: 'snap-ok', frozenAt: tFrozen },
    checkpoint: { digest: 'snap-ok', at: tFrozen + 8000 }
  };

  for (const check of [evaluateSliceEvidence, evaluateBlueprintEvidence]) {
    const res = check({ ...baseInput, members: [coordinator, oldRetired, newAuthor, reviewer] });
    assert.equal(res.ok, true, `${check.name} 不应被旧蓝图历史写入污染: ${res.message}`);
  }

  // 反例：未授权成员在新蓝图 frozenAt 之后（+66s）写入同一切片必须拦截
  const rogueAfter = member('rogue-after', makeReceipts([
    ['write_file', { Path: join(env.workspaceRoot, file) }, 'Created file.', '2027-01-15T08:01:06Z']
  ]));
  for (const check of [evaluateSliceEvidence, evaluateBlueprintEvidence]) {
    const res = check({ ...baseInput, members: [coordinator, rogueAfter, newAuthor, reviewer] });
    assert.equal(res.ok, false, `${check.name} 必须拦截新蓝图冻结后的未授权写入`);
  }

  // 反例：缺失/非法时间戳（at: 0 或 NaN）的写回执不得通过 provesFile 背书文件变更
  const noTsAuthor = member('freeze-new', [
    { name: 'write_file', path: file, at: 0, passed: true }
  ]);
  for (const check of [evaluateSliceEvidence, evaluateBlueprintEvidence]) {
    const res = check({ ...baseInput, members: [coordinator, noTsAuthor, reviewer] });
    assert.equal(res.ok, false, `${check.name} 必须拒绝缺失时间戳的写入背书`);
  }

  // 越界路径可视化：Temp 下的 .ps1 写文件必须暴露 <Temp>/verify_p1s1.ps1 且不含系统临时目录绝对前缀
  const tempScript = join(tmpdir(), 'verify_p1s1.ps1');
  const tempAuthor = member('freeze-new', makeReceipts([
    ['write_file', { Path: join(env.workspaceRoot, file) }, 'Created file.', '2027-01-15T08:01:05Z'],
    ['write_file', { Path: tempScript }, 'Created file.', '2027-01-15T08:01:06Z']
  ]));
  const tempRes = evaluateSliceEvidence({ ...baseInput, members: [coordinator, tempAuthor, reviewer] });
  assert.equal(tempRes.ok, false);
  assert.match(tempRes.message, /<Temp>\/verify_p1s1\.ps1/);
  assert.match(tempRes.message, /禁止用写文件工具在仓外 Temp 建脚本/);
  assert.equal(tempRes.message.includes(tmpdir()), false, '越界提示不得暴露本机临时目录绝对路径');

  // fast_apply_edits 混入仓外路径不得静默吞掉
  const mixedAuthor = member('freeze-new', makeReceipts([
    ['mcp_agy-fast_fast_apply_edits', {
      cwd: env.workspaceRoot,
      edits: [
        { path: file, hunks: [] },
        { path: join(tmpdir(), 'rogue_batch.ps1'), create: 'echo hi' }
      ]
    }, 'Applied edits', '2027-01-15T08:01:05Z']
  ]));
  const mixedRes = evaluateSliceEvidence({ ...baseInput, members: [coordinator, mixedAuthor, reviewer] });
  assert.equal(mixedRes.ok, false);
  assert.match(mixedRes.message, /<Temp>\/rogue_batch\.ps1/);
});

test('孤儿硬停蓝图跨会话安全废弃：活跃/未硬停/有在途成员必拒，暂停+硬停+全空闲放行，CLI 缺会话报 MISSING_CONVERSATION_ID', async t => {
  const env = createEnv(t, 'tg-orphan-close-');
  const t0 = 1_800_000_000_000;
  const oldRoot = '13d98d21-ecf3-423f-94dd-671c34bff46a';
  const newRoot = '8fbc7a6b-c19e-45cc-b94c-07389619adf8';
  const ctxOld = { ...env, conversationId: oldRoot, now: t0 };

  upsertConv(env.appDataDir, { id: oldRoot, status: 'CASCADE_RUN_STATUS_IDLE' });
  const init = initBlueprint(makeTwoPhaseBlueprint(), ctxOld);
  assert.ok(init.ok, JSON.stringify(init));

  // CLI 漏传 --conversation 且无环境变量时，明确报 MISSING_CONVERSATION_ID（compact 与 JSON 均校验）；
  // 若工作区不匹配则仍报 BLUEPRINT_OWNER_MISMATCH，不得被宽泛改写误导
  const prevEnvConv = process.env.ANTIGRAVITY_CONVERSATION_ID;
  delete process.env.ANTIGRAVITY_CONVERSATION_ID;
  try {
    const missingConv = await captureStdout(() => runBlueprintCli([
      'close', '--workspace', env.workspaceRoot, '--data-dir', env.dataDir, '--app-data-dir', env.appDataDir, '--abandoned', '--compact'
    ]));
    assert.equal(missingConv.code, 1);
    assert.match(missingConv.out, /code=MISSING_CONVERSATION_ID/);
    assert.match(missingConv.out, /--conversation/);

    const missingConvJson = await captureStdout(() => runBlueprintCli([
      'close', '--workspace', env.workspaceRoot, '--data-dir', env.dataDir, '--app-data-dir', env.appDataDir, '--abandoned'
    ]));
    assert.equal(missingConvJson.code, 1);
    assert.equal(JSON.parse(missingConvJson.out).code, 'MISSING_CONVERSATION_ID');

    const wrongWsNoConv = await captureStdout(() => runBlueprintCli([
      'close', '--workspace', env.base, '--blueprint', init.blueprintPath, '--data-dir', env.dataDir, '--app-data-dir', env.appDataDir, '--abandoned'
    ]));
    assert.equal(wrongWsNoConv.code, 1);
    assert.equal(JSON.parse(wrongWsNoConv.out).code, 'BLUEPRINT_OWNER_MISMATCH');
  } finally {
    if (prevEnvConv !== undefined) process.env.ANTIGRAVITY_CONVERSATION_ID = prevEnvConv;
  }

  // 反例 1：未暂停、未硬停时，异根禁止废弃
  assert.equal(closeBlueprint({ ...env, conversationId: newRoot, abandoned: true, now: t0 + 100 }).code, 'BLUEPRINT_OWNER_MISMATCH');

  // 模拟 S1 已进入 in_review（0 in_progress，attempt 已 handed_back），然后暂停蓝图
  assert.equal(dispatchHookEvent('PreToolUse', {
    conversationId: oldRoot,
    workspacePaths: [env.workspaceRoot],
    lastUserInput: '开始',
    toolCall: { id: 'req-o1', name: 'swarm', args: { action: 'add', name: 'freeze-s1', model: MODEL, brief: '冻结 S1' } }
  }, { ...ctxOld, now: t0 + 1000 }).decision, 'allow');
  mkdirSync(join(env.workspaceRoot, 'src/s1'), { recursive: true });
  writeFileSync(join(env.workspaceRoot, 'src/s1/a.js'), 'export const x = 1;\n', 'utf8');
  assert.equal(advanceBlueprintStage({ ...ctxOld, sliceId: 'S1', status: 'in_review', now: t0 + 2000 }).ok, true);
  assert.equal(setBlueprintPaused({ ...ctxOld, paused: true, now: t0 + 3000 }).ok, true);

  // 反例 2：仅 paused 但未 hardStopped 时，异根仍禁止废弃
  assert.equal(closeBlueprint({ ...env, conversationId: newRoot, abandoned: true, now: t0 + 3500 }).code, 'BLUEPRINT_OWNER_MISMATCH');

  // 原根执行 relay-cli stop --hard-stop，compact 与默认 JSON 模式均输出未关蓝图收口/新根废弃提示
  const stopCli = await captureStdout(() => runRelayCli([
    'stop', '--workspace', env.workspaceRoot, '--conversation', oldRoot, '--data-dir', env.dataDir, '--hard-stop', '--reason', 'BLOCKED'
  ]));
  assert.equal(stopCli.code, 0, stopCli.out);
  const stopJson = JSON.parse(stopCli.out);
  assert.match(stopJson.hint || '', /仍有未关闭蓝图/);
  assert.match(stopJson.hint || '', /--conversation/);

  // 反例 3：缺失 conversation_summaries.db 或空库/坏库（无原根行）均必须 Fail-Closed 拒绝跨会话废弃
  const emptyAg = join(env.base, 'empty-ag');
  mkdirSync(emptyAg, { recursive: true });
  assert.equal(closeBlueprint({ ...env, appDataDir: emptyAg, conversationId: newRoot, abandoned: true, now: t0 + 3800 }).code, 'BLUEPRINT_OWNER_MISMATCH');

  const corruptAg = join(env.base, 'corrupt-ag');
  mkdirSync(corruptAg, { recursive: true });
  writeFileSync(join(corruptAg, 'conversation_summaries.db'), 'not-a-valid-sqlite-db', 'utf8');
  assert.equal(closeBlueprint({ ...env, appDataDir: corruptAg, conversationId: newRoot, abandoned: true, now: t0 + 3850 }).code, 'BLUEPRINT_OWNER_MISMATCH');

  const noRootAg = join(env.base, 'noroot-ag');
  mkdirSync(noRootAg, { recursive: true });
  upsertConv(noRootAg, { id: newRoot, status: 'CASCADE_RUN_STATUS_IDLE' });
  assert.equal(closeBlueprint({ ...env, appDataDir: noRootAg, conversationId: newRoot, abandoned: true, now: t0 + 3900 }).code, 'BLUEPRINT_OWNER_MISMATCH');

  // 反例 4：若原根或其非系统子成员仍在运行，异根禁止废弃
  const runningChild = '55555555-5555-4555-8555-555555555555';
  upsertConv(env.appDataDir, { id: runningChild, agentName: 'freeze-s1', parentId: oldRoot, status: 'CASCADE_RUN_STATUS_RUNNING' });
  assert.equal(closeBlueprint({ ...env, conversationId: newRoot, abandoned: true, now: t0 + 4000 }).code, 'BLUEPRINT_OWNER_MISMATCH');

  // 非系统子成员变空闲，且存在运行中系统 monitor 不阻断安全废弃
  upsertConv(env.appDataDir, { id: runningChild, agentName: 'freeze-s1', parentId: oldRoot, status: 'CASCADE_RUN_STATUS_IDLE' });
  upsertConv(env.appDataDir, { id: '66666666-6666-4666-8666-666666666666', agentName: 'monitor', parentId: oldRoot, status: 'CASCADE_RUN_STATUS_RUNNING' });

  // 反例 5：异根禁止以 completed（非 abandoned）关闭
  assert.equal(closeBlueprint({ ...env, conversationId: newRoot, abandoned: false, now: t0 + 4200 }).code, 'BLUEPRINT_OWNER_MISMATCH');

  // 正例：新根执行 close --abandoned 成功收口孤儿蓝图并落盘审计留痕，随后可干净重新 init
  const closeCli = await captureStdout(() => runBlueprintCli([
    'close', '--workspace', env.workspaceRoot, '--conversation', newRoot, '--data-dir', env.dataDir, '--app-data-dir', env.appDataDir,
    '--abandoned', '--reason', '新根重建蓝图', '--compact'
  ]));
  assert.equal(closeCli.code, 0, closeCli.out);
  assert.match(closeCli.out, /已安全废弃原会话暂停且已硬停的孤儿蓝图/);
  assert.match(closeCli.out, /takeoverAbandoned=true/);
  const closedBp = readBlueprint(init.blueprintPath);
  assert.equal(closedBp.status, 'abandoned');
  assert.equal(closedBp.runtime.coordinatorWriteLocked, false);
  assert.equal(closedBp.runtime.abandonedAudit?.takeover, true);
  assert.equal(closedBp.runtime.abandonedAudit?.by, newRoot);

  const reinit = initBlueprint(makeTwoPhaseBlueprint(), { ...env, conversationId: newRoot, now: t0 + 5000 });
  assert.equal(reinit.ok, true, JSON.stringify(reinit));
  assert.equal(reinit.blueprint.activeConversationId, newRoot);

  // 确保 stopRelayChain 直接调用也不受影响
  assert.equal(stopRelayChain({ workspaceRoot: env.workspaceRoot, conversationId: newRoot, hardStop: true, dataDir: env.dataDir, now: t0 + 6000 }).ok, true);
});

test('v3 编排蓝图禁止手工 advance --slice --status in_progress，防止制造无 attempt 幽灵在途态', async t => {
  const env = createEnv(t, 'tg-block-manual-inprog-');
  const root = '77777777-7777-4777-8777-777777777777';
  const t0 = 1_797_760_000_000;
  const ctx = { ...env, conversationId: root };
  const init = initBlueprint(makeTwoPhaseBlueprint(), { ...ctx, now: t0 });
  assert.ok(init.ok, JSON.stringify(init));

  // 1) pending 切片禁止手工 advance 为 in_progress（必须走 swarm.add / invoke_subagent 自动预占）
  const blockedPending = advanceBlueprintStage({ ...ctx, sliceId: 'S1', status: 'in_progress', now: t0 + 100 });
  assert.equal(blockedPending.ok, false);
  assert.equal(blockedPending.code, 'DISPATCH_CLAIM_REQUIRED');
  assert.match(blockedPending.message, /swarm\.add/);
  const blockedP2 = advanceBlueprintStage({ ...ctx, sliceId: 'S2', status: 'in_progress', now: t0 + 110 });
  assert.equal(blockedP2.ok, false);
  assert.equal(blockedP2.code, 'DISPATCH_CLAIM_REQUIRED');
  let bp = readBlueprint(init.blueprintPath);
  assert.equal(bp.phases[0].stages.build.status, 'pending');
  assert.equal(bp.phases[0].stages.build.waves[0].slices[0].status, 'pending');
  assert.equal(bp.phases[1].status, 'pending');
  assert.equal(bp.phases[1].stages.build.status, 'pending');
  assert.equal(bp.phases[1].stages.build.waves[0].slices[0].status, 'pending');
  assert.equal(bp.runtime.attempts.length, 0);

  // 2) CLI 入口同样拦截并返回非零，--help 明确提示禁手工 in_progress
  const cliBlocked = await captureStdout(() => runBlueprintCli([
    'advance', '--workspace', env.workspaceRoot, '--conversation', root, '--data-dir', env.dataDir, '--app-data-dir', env.appDataDir,
    '--slice', 'S1', '--status', 'in_progress', '--compact'
  ]));
  assert.equal(cliBlocked.code, 1);
  assert.match(cliBlocked.out, /DISPATCH_CLAIM_REQUIRED/);

  const helpOut = await captureStdout(() => runBlueprintCli(['--help']));
  assert.equal(helpOut.code, 0);
  assert.match(helpOut.out, /禁手工 --slice \.\.\. --status in_progress/);
  assert.match(helpOut.out, /孤儿无 attempt 在途切片/);

  // 3) blocked 切片同样不可手工 advance 为 in_progress
  assert.equal(advanceBlueprintStage({ ...ctx, sliceId: 'S1', status: 'blocked', summary: '等待依赖', now: t0 + 200 }).ok, true);
  const blockedToInProg = advanceBlueprintStage({ ...ctx, sliceId: 'S1', status: 'in_progress', now: t0 + 300 });
  assert.equal(blockedToInProg.ok, false);
  assert.equal(blockedToInProg.code, 'DISPATCH_CLAIM_REQUIRED');

  // 4) 合法 swarm.add 预占后交回 in_review，再尝试手工 advance in_progress 仍保持 REPAIR_GRANT_REQUIRED
  const env2 = createEnv(t, 'tg-block-inrev-inprog-');
  const ctx2 = { ...env2, conversationId: root };
  const init2 = initBlueprint(makeTwoPhaseBlueprint(), { ...ctx2, now: t0 });
  assert.ok(init2.ok);
  assert.equal(dispatchHookEvent('PreToolUse', {
    conversationId: root,
    workspacePaths: [env2.workspaceRoot],
    lastUserInput: '开始',
    toolCall: { id: 'req-m1', name: 'swarm', args: { action: 'add', name: 'freeze-s1', model: MODEL, brief: '冻结 S1' } }
  }, { ...ctx2, now: t0 + 1000 }).decision, 'allow');
  mkdirSync(join(env2.workspaceRoot, 'src/s1'), { recursive: true });
  writeFileSync(join(env2.workspaceRoot, 'src/s1/a.js'), 'export const ok = true;\n', 'utf8');
  assert.equal(advanceBlueprintStage({ ...ctx2, sliceId: 'S1', status: 'in_review', now: t0 + 2000 }).ok, true);
  const inReviewBack = advanceBlueprintStage({ ...ctx2, sliceId: 'S1', status: 'in_progress', now: t0 + 3000 });
  assert.equal(inReviewBack.ok, false);
  assert.equal(inReviewBack.code, 'REPAIR_GRANT_REQUIRED');

  // 已 accepted 的切片尝试手工退回 in_progress 也必须维持 REPAIR_GRANT_REQUIRED
  const bp2 = readBlueprint(init2.blueprintPath);
  bp2.phases[0].stages.build.waves[0].slices[0].status = 'accepted';
  writeFileSync(init2.blueprintPath, JSON.stringify(bp2, null, 2), 'utf8');
  const acceptedBack = advanceBlueprintStage({ ...ctx2, sliceId: 'S1', status: 'in_progress', now: t0 + 3100 });
  assert.equal(acceptedBack.ok, false);
  assert.equal(acceptedBack.code, 'REPAIR_GRANT_REQUIRED');

  // 5) 非编排蓝图（kind: research，无 orchestration）保持兼容，不误拦只读调研流转
  const env3 = createEnv(t, 'tg-non-orch-inprog-');
  const init3 = initBlueprint({
    version: 2,
    kind: 'research',
    projectTitle: '调研只读蓝图',
    goal: '仅做跨模块只读调研',
    envCheck: { checked: true, available: ['node'], gaps: [] },
    acceptanceCriteria: ['输出调研摘要'],
    phases: [{
      id: 'P1',
      title: '调研',
      stages: {
        freeze: { sharedFiles: [], contracts: [] },
        build: {
          waves: [{
            id: 'W1',
            title: '调研波次',
            slices: [{ id: 'R1', title: '读代码', owner: 'researcher-1', tier: 'L2', writeScopes: [], verifyCmd: 'node -e "process.exit(0)"' }]
          }]
        },
        review: { strategy: 'single', invariants: [] },
        verify: { mode: 'not_applicable', entryPoints: [] },
        land: { regressionCmd: '' }
      }
    }]
  }, { ...env3, conversationId: root, now: t0 });
  assert.ok(init3.ok, JSON.stringify(init3));
  assert.equal(advanceBlueprintStage({ ...env3, conversationId: root, sliceId: 'R1', status: 'in_progress', now: t0 + 100 }).ok, true);
});

test('孤儿无 attempt 在途切片可通过 confirm --slice --status aborted 按 Fail-Closed 核验后安全回退', async t => {
  const env = createEnv(t, 'tg-orphan-slice-abort-');
  const root = '88888888-8888-4888-8888-888888888888';
  const prevRoot = '99999999-9999-4999-8999-999999999999';
  const t0 = 1_797_770_000_000;
  const ctx = { ...env, conversationId: root };
  const raw = makeTwoPhaseBlueprint();
  // 给 P1 增加第 2 个切片 S1B，验证有其他非 pending 切片时不会误回退阶段状态
  raw.phases[0].stages.build.waves[0].slices.push({
    id: 'S1B',
    kind: 'implementation',
    title: '实施 S1B',
    owner: 'eng-s1b',
    tier: 'L1',
    writeScopes: ['src/s1b/**'],
    inputs: [],
    dependsOn: [],
    requires: [],
    producesContracts: [],
    resources: [],
    verifyCmd: 'node check.mjs'
  });
  const init = initBlueprint(raw, { ...ctx, now: t0 });
  assert.ok(init.ok, JSON.stringify(init));

  // 模拟历史遗留/误操作造成的孤儿 in_progress 状态（无 runtime.attempts，且 S2 带上游失效产生的空壳 sliceEvidence）
  const mutateBp = (fn) => {
    const cur = readBlueprint(init.blueprintPath);
    fn(cur);
    writeFileSync(init.blueprintPath, JSON.stringify(cur, null, 2), 'utf8');
  };
  mutateBp(bp => {
    bp.status = 'executing';
    bp.paused = true;
    bp.runtime.previousRoots = [prevRoot];
    bp.phases[0].status = 'in_progress';
    bp.phases[0].stages.freeze.status = 'completed';
    bp.phases[0].stages.build.status = 'in_progress';
    bp.phases[0].stages.build.waves[0].slices[0].status = 'accepted'; // S1 已验收
    bp.phases[0].stages.build.waves[0].slices[1].status = 'in_progress'; // S1B 孤儿在途
    bp.phases[1].status = 'in_progress';
    bp.phases[1].stages.build.status = 'in_progress';
    bp.phases[1].stages.build.waves[0].slices[0].status = 'in_progress'; // S2 孤儿在途
    bp.runtime.sliceEvidence.S2 = {
      inputDigest: '', outputDigest: '', verifyCmd: '', verifyPassed: false, verifyAt: 0,
      reviewStatus: 'pending', reviewRound: 0, repairs: 0,
      authors: [], repairers: [], repairAuthorized: [], reviewers: [],
      boardHistoryRead: false, independenceLevel: '', receiptRef: '', generation: 1,
      invalidated: true, invalidatedAt: t0 + 10, invalidationReason: '上游修复触发下游失效占位'
    };
  });
  const origHash = readBlueprint(init.blueprintPath).approvalHash;

  // 反例 1：DB 缺失（无 conversation_summaries.db）必须 Fail-Closed 拒绝
  const noDbRes = confirmBlueprintAttempt({ ...ctx, sliceId: 'S2', status: 'aborted', now: t0 + 100 });
  assert.equal(noDbRes.ok, false);
  assert.equal(noDbRes.code, 'ORPHAN_RESET_DENIED');

  // 反例 2：空工作区 URI 与错误工作区 URI 均必须 Fail-Closed 拒绝
  upsertConv(env.appDataDir, { id: root, status: 'CASCADE_RUN_STATUS_RUNNING', workspaceUri: '' });
  assert.equal(confirmBlueprintAttempt({ ...ctx, sliceId: 'S2', status: 'aborted', now: t0 + 115 }).code, 'ORPHAN_RESET_DENIED');
  const wrongWsUri = pathToFileURL(join(env.base, 'other-ws')).href;
  upsertConv(env.appDataDir, { id: root, status: 'CASCADE_RUN_STATUS_RUNNING', workspaceUri: wrongWsUri });
  assert.equal(confirmBlueprintAttempt({ ...ctx, sliceId: 'S2', status: 'aborted', now: t0 + 120 }).code, 'ORPHAN_RESET_DENIED');

  // 修正根会话工作区为匹配路径，但前棒 prevRoot 尚未写入 DB -> 反例 2B：历史根缺失必须 Fail-Closed 拒绝
  const okWsUri = pathToFileURL(env.workspaceRoot).href;
  upsertConv(env.appDataDir, { id: root, status: 'CASCADE_RUN_STATUS_RUNNING', workspaceUri: okWsUri });
  assert.equal(confirmBlueprintAttempt({ ...ctx, sliceId: 'S2', status: 'aborted', now: t0 + 125 }).code, 'ORPHAN_RESET_DENIED');

  // 写入匹配的 prevRoot
  upsertConv(env.appDataDir, { id: prevRoot, status: 'CASCADE_RUN_STATUS_IDLE', workspaceUri: okWsUri });

  // 反例 3：指定 --attempt / --identity / guard / 非 aborted 状态，严禁误入孤儿回退路径
  assert.equal(confirmBlueprintAttempt({ ...ctx, attemptId: 'att-missing', sliceId: 'S2', status: 'aborted', now: t0 + 140 }).code, 'ATTEMPT_NOT_FOUND');
  assert.equal(confirmBlueprintAttempt({ ...ctx, sliceId: 'S2', memberIdentity: 'some-id', status: 'aborted', now: t0 + 150 }).code, 'ATTEMPT_NOT_FOUND');
  assert.equal(confirmBlueprintAttempt({ ...ctx, sliceId: 'S2', status: 'aborted', guard: () => true, now: t0 + 155 }).code, 'ATTEMPT_NOT_FOUND');
  assert.equal(confirmBlueprintAttempt({ ...ctx, sliceId: 'S2', status: 'confirmed', now: t0 + 160 }).code, 'ATTEMPT_NOT_FOUND');

  // 反例 4：宿主库当前根下已存在同名成员（无论运行中还是已 killed），均必须拒绝
  const memberAg = join(env.base, 'ag-member');
  mkdirSync(memberAg, { recursive: true });
  upsertConv(memberAg, { id: root, status: 'CASCADE_RUN_STATUS_RUNNING', workspaceUri: okWsUri });
  upsertConv(memberAg, { id: prevRoot, status: 'CASCADE_RUN_STATUS_IDLE', workspaceUri: okWsUri });
  upsertConv(memberAg, { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', agentName: 'eng-s2', parentId: root, status: 'CASCADE_RUN_STATUS_RUNNING', workspaceUri: okWsUri });
  assert.equal(confirmBlueprintAttempt({ ...ctx, appDataDir: memberAg, sliceId: 'S2', status: 'aborted', now: t0 + 180 }).code, 'ORPHAN_RESET_DENIED');
  upsertConv(memberAg, { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', agentName: 'eng-s2', parentId: root, status: 'CASCADE_RUN_STATUS_IDLE', killed: 1, workspaceUri: okWsUri });
  assert.equal(confirmBlueprintAttempt({ ...ctx, appDataDir: memberAg, sliceId: 'S2', status: 'aborted', now: t0 + 190 }).code, 'ORPHAN_RESET_DENIED');

  // 反例 4B：invoke_subagent 创建的成员（DB agentName 为 self，真实 owner 在 subagentDescriptor.role）必须命中拒绝；损坏描述符也必须 Fail-Closed 拒绝
  const subAg = join(env.base, 'ag-subagent');
  mkdirSync(subAg, { recursive: true });
  upsertConv(subAg, { id: root, status: 'CASCADE_RUN_STATUS_RUNNING', workspaceUri: okWsUri });
  upsertConv(subAg, { id: prevRoot, status: 'CASCADE_RUN_STATUS_IDLE', workspaceUri: okWsUri });
  const subChildId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  upsertConv(subAg, { id: subChildId, agentName: 'self', parentId: root, status: 'CASCADE_RUN_STATUS_RUNNING', workspaceUri: okWsUri });
  const subDescDir = join(subAg, 'brain', root, '.system_generated', 'subagents');
  mkdirSync(subDescDir, { recursive: true });
  writeFileSync(join(subDescDir, `${subChildId}.json`), JSON.stringify({
    conversationId: subChildId,
    subagentDescriptor: { typeName: 'self', role: 'eng-s2' }
  }), 'utf8');
  assert.equal(confirmBlueprintAttempt({ ...ctx, appDataDir: subAg, sliceId: 'S2', status: 'aborted', now: t0 + 192 }).code, 'ORPHAN_RESET_DENIED');
  writeFileSync(join(subDescDir, `${subChildId}.json`), '{not-valid-json', 'utf8');
  assert.equal(confirmBlueprintAttempt({ ...ctx, appDataDir: subAg, sliceId: 'S2', status: 'aborted', now: t0 + 194 }).code, 'ORPHAN_RESET_DENIED');

  // 非 UUID 合法父会话 ID（含点号，被 readDescriptor 的 /^[\w-]+$/ 跳过）也必须 Fail-Closed 拒绝
  const dottedRoot = 'root.dotted.1';
  const dottedEnv = createEnv(t, 'tg-orphan-dotted-');
  const dottedInit = initBlueprint(makeTwoPhaseBlueprint(), { ...dottedEnv, conversationId: dottedRoot, now: t0 });
  assert.ok(dottedInit.ok);
  const dottedBp = readBlueprint(dottedInit.blueprintPath);
  dottedBp.status = 'executing';
  dottedBp.phases[0].stages.build.waves[0].slices[0].status = 'in_progress';
  writeFileSync(dottedInit.blueprintPath, JSON.stringify(dottedBp, null, 2), 'utf8');
  const dottedWsUri = pathToFileURL(dottedEnv.workspaceRoot).href;
  upsertConv(dottedEnv.appDataDir, { id: dottedRoot, status: 'CASCADE_RUN_STATUS_RUNNING', workspaceUri: dottedWsUri });
  upsertConv(dottedEnv.appDataDir, { id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', agentName: 'self', parentId: dottedRoot, status: 'CASCADE_RUN_STATUS_IDLE', workspaceUri: dottedWsUri });
  assert.equal(confirmBlueprintAttempt({ ...dottedEnv, conversationId: dottedRoot, sliceId: 'S1', status: 'aborted', now: t0 + 195 }).code, 'ORPHAN_RESET_DENIED');

  // 反例 4C：历史已 aborted 尝试中的不同 memberName 若在宿主库残留同名成员，也必须拒绝
  const fixerAg = join(env.base, 'ag-aborted-fixer');
  mkdirSync(fixerAg, { recursive: true });
  upsertConv(fixerAg, { id: root, status: 'CASCADE_RUN_STATUS_RUNNING', workspaceUri: okWsUri });
  upsertConv(fixerAg, { id: prevRoot, status: 'CASCADE_RUN_STATUS_IDLE', workspaceUri: okWsUri });
  upsertConv(fixerAg, { id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', agentName: 'fixer-legacy', parentId: root, status: 'CASCADE_RUN_STATUS_IDLE', killed: 1, workspaceUri: okWsUri });
  mutateBp(bp => {
    bp.runtime.attempts.push({
      attemptId: 'att-aborted-fixer', sliceId: 'S2', phaseId: 'P2', rootConversationId: root, generation: 1,
      plannedOwner: 'eng-s2', memberName: 'fixer-legacy', memberIdentity: '', model: MODEL, mode: 'repair',
      writeScopes: ['src/s2/**'], inputs: [], resources: [], status: 'aborted',
      requestId: 'req-aborted-fixer', requestedAt: t0 + 1, confirmedAt: 0, endedAt: t0 + 2,
      handoverReason: '', snapshotBefore: '', snapshotAfter: ''
    });
  });
  assert.equal(confirmBlueprintAttempt({ ...ctx, appDataDir: fixerAg, sliceId: 'S2', status: 'aborted', now: t0 + 196 }).code, 'ORPHAN_RESET_DENIED');
  mutateBp(bp => { bp.runtime.attempts = []; });

  // 反例 5：前棒 previousRoots 下存在同名成员，也必须拒绝
  const prevMemberAg = join(env.base, 'ag-prev-member');
  mkdirSync(prevMemberAg, { recursive: true });
  upsertConv(prevMemberAg, { id: root, status: 'CASCADE_RUN_STATUS_RUNNING', workspaceUri: okWsUri });
  upsertConv(prevMemberAg, { id: prevRoot, status: 'CASCADE_RUN_STATUS_IDLE', workspaceUri: okWsUri });
  upsertConv(prevMemberAg, { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', agentName: 'eng-s2', parentId: prevRoot, status: 'CASCADE_RUN_STATUS_IDLE', killed: 1, workspaceUri: okWsUri });
  assert.equal(confirmBlueprintAttempt({ ...ctx, appDataDir: prevMemberAg, sliceId: 'S2', status: 'aborted', now: t0 + 200 }).code, 'ORPHAN_RESET_DENIED');

  // 反例 6：切片存在历史非撤销可写 attempt（handed_back）必须拒绝
  mutateBp(bp => {
    bp.runtime.attempts.push({
      attemptId: 'att-old-1', sliceId: 'S2', phaseId: 'P2', rootConversationId: root, generation: 1,
      plannedOwner: 'eng-s2', memberName: 'eng-s2', memberIdentity: '', model: MODEL, mode: 'implement',
      writeScopes: ['src/s2/**'], inputs: [], resources: [], status: 'handed_back',
      requestId: 'req-old-1', requestedAt: t0 + 1, confirmedAt: t0 + 2, endedAt: t0 + 3,
      handoverReason: '', snapshotBefore: '', snapshotAfter: ''
    });
  });
  assert.equal(confirmBlueprintAttempt({ ...ctx, sliceId: 'S2', status: 'aborted', now: t0 + 220 }).code, 'ORPHAN_RESET_DENIED');
  mutateBp(bp => { bp.runtime.attempts = []; });

  // 反例 7：切片存在任一实质交回/作者证据（outputDigest / receiptRef / authors / repairers / repairAuthorized）均必须拒绝
  for (const patch of [
    ev => { ev.outputDigest = 'a'.repeat(64); },
    ev => { ev.receiptRef = 'b'.repeat(64); },
    ev => { ev.authors = ['c'.repeat(64)]; },
    ev => { ev.repairers = ['d'.repeat(64)]; },
    ev => { ev.repairAuthorized = ['fixer-x']; }
  ]) {
    mutateBp(bp => { patch(bp.runtime.sliceEvidence.S2); });
    assert.equal(confirmBlueprintAttempt({ ...ctx, sliceId: 'S2', status: 'aborted', now: t0 + 240 }).code, 'ORPHAN_RESET_DENIED');
    mutateBp(bp => {
      Object.assign(bp.runtime.sliceEvidence.S2, { outputDigest: '', receiptRef: '', authors: [], repairers: [], repairAuthorized: [] });
    });
  }

  // 反例 8：切片仍持有独占资源锁必须拒绝
  mutateBp(bp => { bp.runtime.activeResources = { 'db:test': { holderId: 'S2', owner: 'eng-s2' } }; });
  assert.equal(confirmBlueprintAttempt({ ...ctx, sliceId: 'S2', status: 'aborted', now: t0 + 260 }).code, 'ORPHAN_RESET_DENIED');
  mutateBp(bp => { bp.runtime.activeResources = {}; });

  // 反例 9：非可执行状态（draft / needs_confirmation / completed）与空/篡改审批指纹均必须拒绝
  for (const mutateInvalid of [
    bp => { bp.status = 'draft'; },
    bp => { bp.status = 'needs_confirmation'; },
    bp => { bp.status = 'completed'; },
    bp => { bp.approvalHash = ''; },
    bp => { bp.approvalHash = '0000000000000000'; }
  ]) {
    mutateBp(mutateInvalid);
    assert.equal(confirmBlueprintAttempt({ ...ctx, sliceId: 'S2', status: 'aborted', now: t0 + 280 }).code, 'PLAN_NOT_CURRENT');
    mutateBp(bp => { bp.status = 'executing'; bp.approvalHash = origHash; });
  }

  // 正例 1：通过 CLI 对真孤儿 S2（含上游空壳 invalidated 记录）执行 confirm --slice S2 --status aborted
  const cliResetS2 = await captureStdout(() => runBlueprintCli([
    'confirm', '--workspace', env.workspaceRoot, '--conversation', root, '--data-dir', env.dataDir, '--app-data-dir', env.appDataDir,
    '--slice', 'S2', '--status', 'aborted', '--reason', '核实未派工，撤销孤儿在途状态', '--compact'
  ]));
  assert.equal(cliResetS2.code, 0, cliResetS2.out);
  assert.match(cliResetS2.out, /回退孤儿在途切片 S2 -> pending/);
  let afterS2 = readBlueprint(init.blueprintPath);
  assert.equal(afterS2.phases[1].stages.build.waves[0].slices[0].status, 'pending');
  assert.equal(afterS2.phases[1].stages.build.status, 'pending', 'P2 全部切片回退 pending 后 build 门应同步恢复 pending');
  assert.equal(afterS2.phases[1].status, 'pending', '零施工的 P2 阶段应同步恢复 pending');
  assert.equal(afterS2.approvalHash, origHash);

  // 正例 2：对 P1 中的 S1B（且允许存在已 aborted 历史尝试）回退：P1 因 S1 已 accepted，不得误把 P1 改回 pending
  mutateBp(bp => {
    bp.runtime.attempts.push({
      attemptId: 'att-aborted-0', sliceId: 'S1B', phaseId: 'P1', rootConversationId: root, generation: 1,
      plannedOwner: 'eng-s1b', memberName: 'eng-s1b', memberIdentity: '', model: MODEL, mode: 'implement',
      writeScopes: ['src/s1b/**'], inputs: [], resources: [], status: 'aborted',
      requestId: 'req-aborted-0', requestedAt: t0 + 1, confirmedAt: 0, endedAt: t0 + 2,
      handoverReason: '先前已撤销', snapshotBefore: '', snapshotAfter: ''
    });
  });
  const resetS1B = confirmBlueprintAttempt({ ...ctx, sliceId: 'S1B', status: 'aborted', now: t0 + 320 });
  assert.equal(resetS1B.ok, true, JSON.stringify(resetS1B));
  assert.equal(resetS1B.orphanReset, true);
  const afterS1B = readBlueprint(init.blueprintPath);
  assert.equal(afterS1B.phases[0].stages.build.waves[0].slices[1].status, 'pending');
  assert.equal(afterS1B.phases[0].status, 'in_progress', 'P1 仍有已验收切片 S1，阶段状态保持 in_progress');
  assert.equal(afterS1B.phases[0].stages.build.status, 'in_progress');

  // 正例 3：解除暂停后，原被死锁阻塞的 S1B 立即可通过 swarm.add 正常原子预占，且常规 attempt abort 对零施工阶段可还原、对已有证据的返修阶段绝不误退回 pending
  assert.equal(setBlueprintPaused({ ...ctx, paused: false, now: t0 + 400 }).ok, true);
  const dispatchS1B = dispatchHookEvent('PreToolUse', {
    conversationId: root,
    workspacePaths: [env.workspaceRoot],
    lastUserInput: '继续派工',
    toolCall: { id: 'req-s1b-new', name: 'swarm', args: { action: 'add', name: 'eng-s1b', model: MODEL, brief: '实施 S1B' } }
  }, { ...ctx, now: t0 + 500 });
  assert.equal(dispatchS1B.decision, 'allow', JSON.stringify(dispatchS1B));
  const afterDispatch = readBlueprint(init.blueprintPath);
  assert.equal(afterDispatch.phases[0].stages.build.waves[0].slices[1].status, 'in_progress');
  const s1bAtt = afterDispatch.runtime.attempts.find(a => a.sliceId === 'S1B' && a.status === 'reserved');
  assert.ok(s1bAtt);

  // 常规 attempt abort：对零施工的 P2 新派工 attempt 撤销后，P2 与 P2.stages.build 同步还原 pending
  mutateBp(bp => {
    bp.phases[1].status = 'in_progress';
    bp.phases[1].stages.build.status = 'in_progress';
    bp.phases[1].stages.build.waves[0].slices[0].status = 'in_progress';
    bp.runtime.attempts.push({
      attemptId: 'att-p2-fresh', sliceId: 'S2', phaseId: 'P2', rootConversationId: root, generation: 1,
      plannedOwner: 'eng-s2', memberName: 'eng-s2', memberIdentity: '', model: MODEL, mode: 'implement',
      writeScopes: ['src/s2/**'], inputs: [], resources: [], status: 'reserved',
      requestId: 'req-p2-fresh', requestedAt: t0 + 510, confirmedAt: 0, endedAt: 0,
      handoverReason: '', snapshotBefore: '', snapshotAfter: ''
    });
  });
  const abortFreshP2 = confirmBlueprintAttempt({ ...ctx, attemptId: 'att-p2-fresh', status: 'aborted', reason: '未拉起撤销', now: t0 + 520 });
  assert.equal(abortFreshP2.ok, true, JSON.stringify(abortFreshP2));
  const afterAbortFreshP2 = readBlueprint(init.blueprintPath);
  assert.equal(afterAbortFreshP2.phases[1].stages.build.waves[0].slices[0].status, 'pending');
  assert.equal(afterAbortFreshP2.phases[1].stages.build.status, 'pending');
  assert.equal(afterAbortFreshP2.phases[1].status, 'pending');

  // 常规 attempt abort 反例：对已产出实现并进入 grant-repair 的单切片阶段，撤销修复 attempt 不得把阶段退回 pending（防止接力工作集丢失待修责任）
  mutateBp(bp => {
    bp.phases[1].status = 'in_progress';
    bp.phases[1].stages.build.status = 'in_progress';
    bp.phases[1].stages.build.waves[0].slices[0].status = 'in_progress';
    bp.runtime.sliceEvidence.S2 = {
      ...bp.runtime.sliceEvidence.S2,
      outputDigest: 'e'.repeat(64),
      reviewStatus: 'repairing',
      repairs: 1,
      authors: ['f'.repeat(64)],
      invalidated: false
    };
    bp.runtime.attempts.push({
      attemptId: 'att-p2-repair', sliceId: 'S2', phaseId: 'P2', rootConversationId: root, generation: 1,
      plannedOwner: 'eng-s2', memberName: 'fixer-s2', memberIdentity: '', model: MODEL, mode: 'repair',
      writeScopes: ['src/s2/**'], inputs: [], resources: [], status: 'reserved',
      requestId: 'req-p2-repair', requestedAt: t0 + 530, confirmedAt: 0, endedAt: 0,
      handoverReason: '', snapshotBefore: 'e'.repeat(64), snapshotAfter: ''
    });
  });
  const abortRepairP2 = confirmBlueprintAttempt({ ...ctx, attemptId: 'att-p2-repair', status: 'aborted', reason: '修复成员未启动', now: t0 + 540 });
  assert.equal(abortRepairP2.ok, true, JSON.stringify(abortRepairP2));
  const afterAbortRepairP2 = readBlueprint(init.blueprintPath);
  assert.equal(afterAbortRepairP2.phases[1].stages.build.waves[0].slices[0].status, 'pending');
  assert.equal(afterAbortRepairP2.phases[1].status, 'in_progress', '已有实质交付与返修证据的阶段严禁被退回 pending');
  assert.equal(afterAbortRepairP2.phases[1].stages.build.status, 'in_progress');
});
