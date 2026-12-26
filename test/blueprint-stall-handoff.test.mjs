/**
 * 天工（TianGong）蓝图片内 Stall 提前软熔断与确定性换脑排障交接视图全链路测试（契约 stall-handoff-v1）
 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  advanceBlueprintStage,
  confirmBlueprintAttempt,
  getBlueprintRepairDigest,
  getBlueprintSchedule,
  grantSliceRepair,
  initBlueprint,
  matchPathToScopes,
  readBlueprint,
  readBlueprintRepairAudits,
  renderExecutionBoardMarkdown
} from '../src/core/blueprint.mjs';
import { buildFreshSessionPrompt } from '../src/core/blueprint-supervisor.mjs';
import { recoveryBrief } from '../src/core/engineering-brief.mjs';
import { evaluateRepairStall, formatRepairDigestLines, REPAIR_CAUSATION_NOTICE } from '../src/core/repair-convergence.mjs';
import { computeBlueprintWorkset } from '../src/core/session-health.mjs';
import { DEFAULT_SETTINGS, getPluginDataDir, sanitizeSettings, saveSettings } from '../src/core/settings.mjs';
import { getStateKey, markStateKey } from '../src/core/state.mjs';
import { recordTestFailureObservation } from '../src/core/test-receipts.mjs';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';

const roles = DEFAULT_SETTINGS.modules.quotaGuard.modelRouting.roles;

function createStallFixture(t, { maxRepairRounds = 3, hardRepairRounds = 5, nonGoals = ['严禁操作生产环境'] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-stall-handoff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspaceRoot = join(dir, 'work');
  const appDataDir = join(dir, 'ag');
  const dataDir = join(dir, 'data');
  for (const p of [join(workspaceRoot, 'src'), appDataDir, dataDir]) mkdirSync(p, { recursive: true });
  saveSettings(sanitizeSettings({ modules: { quotaGuard: { modelRouting: { roles } } } }), { dataDir });

  let now = 1_799_500_000_000;
  const opts = () => ({ workspaceRoot, appDataDir, dataDir, conversationId: 'root', now: ++now, match: matchPathToScopes });
  createBlueprintProof(opts());

  const logDir = (id) => join(appDataDir, 'brain', id, '.system_generated', 'logs');
  mkdirSync(logDir('root'), { recursive: true });
  appendFileSync(join(logDir('root'), 'transcript_full.jsonl'), JSON.stringify({
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: new Date(++now).toISOString(),
    content: '<USER_REQUEST>\n启动蓝图 Stall 收敛与排障交接测试\n</USER_REQUEST>'
  }) + '\n');

  const put = (rel, text) => {
    const abs = join(workspaceRoot, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, text, 'utf8');
  };

  put('api.txt', 'v1\n');
  execFileSync('git', ['-C', workspaceRoot, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', workspaceRoot, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', workspaceRoot, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', workspaceRoot, 'commit', '-m', 'init base'], { stdio: 'ignore' });

  const init = initBlueprint({
    version: 3,
    kind: 'engineering',
    projectTitle: '停滞熔断与交接验证工程',
    reviewScope: 'per_phase',
    goal: '验证片内 Stall 提前软熔断与单源排障交接视图',
    nonGoals,
    orchestration: 'swarm',
    envCheck: { checked: true },
    phases: [{
      id: 'P1',
      title: '收敛验证阶段',
      stages: {
        freeze: { contracts: [] },
        build: {
          waves: [{
            id: 'W1',
            slices: [{
              id: 'S1',
              owner: 'eng',
              tier: 'L1',
              title: '核心切片',
              writeScopes: ['src/**'],
              inputs: ['api.txt'],
              requires: [],
              dependsOn: [],
              verifyCmd: 'npm test'
            }]
          }]
        },
        review: {
          strategy: 'single',
          finalAuditScope: 'phase_only',
          requireCleanFinalAudit: false,
          maxRepairRounds,
          hardRepairRounds,
          invariants: ['状态机严格收敛']
        },
        verify: { mode: 'live', entryPoints: ['npm test'] },
        land: { regressionCmd: 'npm test' }
      }
    }]
  }, opts());
  assert.equal(init.ok, true, JSON.stringify(init.validation));

  const current = () => readBlueprint(init.blueprintPath);
  const ensureDbMember = (id, name = id) => {
    if (id === 'root') return;
    const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
    try {
      db.prepare(`INSERT OR IGNORE INTO conversation_summaries
        SELECT ?, ?, 'root', 1, 'CASCADE_RUN_STATUS_IDLE', last_modified_time, project_id, workspace_uris
        FROM conversation_summaries WHERE conversation_id='root'`).run(id, name);
    } finally {
      db.close();
    }
  };
  const receipt = (id, name, args, content, model = roles.codeReviewer, agentName = id, extra = {}) => {
    ensureDbMember(id, agentName);
    mkdirSync(logDir(id), { recursive: true });
    const rows = [
      { type: 'PLANNER_RESPONSE', created_at: new Date(++now).toISOString(), model, tool_calls: [{ name, args }] },
      { type: 'GENERIC', created_at: new Date(++now).toISOString(), status: 'DONE', content, ...extra }
    ];
    appendFileSync(join(logDir(id), 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  };
  const write = (name, file, text, model = roles.l1Core) => {
    put(file, text);
    receipt(name, 'write_file', { Path: join(workspaceRoot, file) }, 'Wrote file.', model, name);
  };
  const failCommand = (name, cmd = 'npm test', model = roles.l1Core) => {
    receipt(name, 'run_command', { CommandLine: cmd }, 'Command exited with code 1.\nError: test failed', model, name, { exit_code: 1 });
  };
  const reviewReport = (name, files, headerSuffix, bodyLine = '审查依据：已完整核对目标文件与边界不变量。', model = roles.codeReviewer) => {
    const digest = current().runtime.sliceEvidence.S1.outputDigest;
    for (const f of files) {
      const text = readFileSync(join(workspaceRoot, f), 'utf8');
      const total = Math.max(1, text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length);
      receipt(name, 'read_file', { Path: join(workspaceRoot, f) }, `Showing lines 1-${total} of ${total}\n1: ok`, model, name);
    }
    const text = `TG-REVIEW ${digest} ${headerSuffix}\n${bodyLine}`;
    receipt(name, 'post_message', { text }, 'Posted message.', model, name);
  };
  const verifyPass = () => receipt('root', 'run_command', { CommandLine: 'npm test' }, 'Command exited with code 0.');
  const advance = (status, sliceId = 'S1') => {
    const r = advanceBlueprintStage({ ...opts(), sliceId, status });
    assert.equal(r.ok, true, r.message);
    return r;
  };
  const nextNow = () => ++now;

  return {
    dir,
    workspaceRoot,
    appDataDir,
    dataDir,
    blueprintPath: init.blueprintPath,
    boardPath: init.boardPath,
    opts,
    current,
    write,
    failCommand,
    reviewReport,
    verifyPass,
    advance,
    nextNow
  };
}

test('1) 连续 2 轮审查不收敛（1/2/0 -> 1/2/0）提前触发 REPAIR_CIRCUIT_BREAKER；--design-reviewed 解锁后收敛不重锁', (t) => {
  const f = createStallFixture(t, { maxRepairRounds: 4, hardRepairRounds: 6 });
  const target = 'src/engine.mjs';
  f.write('eng', target, 'export const step = 0;\n');
  f.advance('in_review');

  // 第 1 轮审查 FAIL 1/2/0 -> 第 1 次授修正常放行
  f.reviewReport('rev-1', [target], 'FAIL 1/2/0', '发现 1 个 Critical 与 2 个 Major 边界缺陷。');
  const g1 = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'fix-1', reason: '修复首轮 1/2/0 缺陷', model: roles.l1Core });
  assert.equal(g1.ok, true, g1.message);
  f.write('fix-1', target, 'export const step = 1;\n');
  f.advance('in_review');

  // 第 2 轮审查仍为 FAIL 1/2/0（未严格下降）-> 在触达计数软上限（4 轮）前提前触发 review_not_converging 软熔断
  f.reviewReport('rev-2', [target], 'FAIL 1/2/0', '复核后仍残留 1 个 Critical 与 2 个 Major 缺陷。');
  const g2Blocked = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'fix-2', reason: '尝试继续盲目叠补丁', model: roles.l1Core });
  assert.equal(g2Blocked.ok, false);
  assert.equal(g2Blocked.code, 'REPAIR_CIRCUIT_BREAKER');
  assert.equal(g2Blocked.needsDecision, true);
  assert.equal(g2Blocked.stall?.reasonCode, 'review_not_converging');
  assert.equal(g2Blocked.stall?.streak, 2);
  assert.match(g2Blocked.stall?.trend || '', /1\/2\/0 -> 1\/2\/0/);

  // 过短的 --design-reviewed（< 8 字）仍拦截
  const g2TooShort = grantSliceRepair({
    ...f.opts(),
    sliceId: 'S1',
    memberName: 'fix-2',
    reason: '过短设计说明',
    designReviewed: '已看设计',
    model: roles.l1Core
  });
  assert.equal(g2TooShort.ok, false);
  assert.equal(g2TooShort.code, 'REPAIR_CIRCUIT_BREAKER');
  assert.equal(g2TooShort.stall?.reasonCode, 'review_not_converging');

  // 附合规 --design-reviewed（>= 8 字）解锁放行，并持久化 designReviewNote 至私密账本
  const g2Unlocked = grantSliceRepair({
    ...f.opts(),
    sliceId: 'S1',
    memberName: 'fix-2',
    reason: '按设计层收敛方案重构边界逻辑',
    designReviewed: '已回设计层冻结状态转移矩阵与单源边界校验不变量',
    model: roles.l1Core
  });
  assert.equal(g2Unlocked.ok, true, g2Unlocked.message);
  const auditsAfterUnlock = readBlueprintRepairAudits(f.current(), { dataDir: f.dataDir, now: f.nextNow() });
  assert.equal(auditsAfterUnlock.S1.length, 2);
  assert.match(auditsAfterUnlock.S1[1].designReviewNote, /冻结状态转移矩阵/);

  // 新一轮修复收敛为 0/1/0 -> 不被旧历史重锁，无 --design-reviewed 正常放行
  f.write('fix-2', target, 'export const step = 2;\n');
  f.advance('in_review');
  f.reviewReport('rev-3', [target], 'FAIL 0/1/0', 'Critical 已消除，剩余 1 个 Major 边界问题。');
  const g3 = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'fix-3', reason: '消除剩余 1 个 Major', model: roles.l1Core });
  assert.equal(g3.ok, true, g3.message);

  // 再下一轮继续严格收敛（0/1/0 -> 0/0/1）-> 依然正常放行不重锁
  f.write('fix-3', target, 'export const step = 3;\n');
  f.advance('in_review');
  f.reviewReport('rev-4', [target], 'FAIL 0/0/1', '仅剩 1 个 Minor 命名问题。');
  const g4 = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'fix-4', reason: '消除剩余 1 个 Minor', model: roles.l1Core });
  assert.equal(g4.ok, true, g4.message);
});

test('2) 构测修复 narrowScreen 窄跑假进展拦截（build_not_converging），同命令严格下降（5 -> 2）正常放行', (t) => {
  // 2A: narrowScreen: true 假下降被提前拦截
  const fNarrow = createStallFixture(t);
  const fileA = 'src/calc.mjs';
  fNarrow.write('eng', fileA, 'export const n = 0;\n');
  fNarrow.advance('in_review');

  // 零失败回执时仍保留 BUILD_FAILURE_EVIDENCE_REQUIRED 硬门禁
  const noFailGrant = grantSliceRepair({
    ...fNarrow.opts(),
    sliceId: 'S1',
    memberName: 'fix-b0',
    reason: '无失败回执强传 build',
    repairKind: 'build',
    model: roles.l1Core
  });
  assert.equal(noFailGrant.ok, false);
  assert.equal(noFailGrant.code, 'BUILD_FAILURE_EVIDENCE_REQUIRED');

  // 第 1 轮全量失败（5/20，narrowScreen=false）-> 放行
  fNarrow.failCommand('eng', 'node --test test/all.test.mjs');
  recordTestFailureObservation(fNarrow.workspaceRoot, fNarrow.dataDir, {
    command: 'node --test test/all.test.mjs',
    failedCount: 5,
    totalCount: 20,
    exitCode: 1,
    narrowScreen: false,
    at: fNarrow.nextNow()
  }, { now: fNarrow.nextNow() });
  const b1 = grantSliceRepair({
    ...fNarrow.opts(),
    sliceId: 'S1',
    memberName: 'fix-b1',
    reason: '修复首轮 5 个测试失败',
    repairKind: 'build',
    model: roles.l1Core
  });
  assert.equal(b1.ok, true, b1.message);
  fNarrow.write('fix-b1', fileA, 'export const n = 1;\n');
  fNarrow.advance('in_review');

  // 第 2 轮改用窄跑过滤（failedCount 看似降至 1，但 narrowScreen=true）-> 拦截并报 build_not_converging
  fNarrow.failCommand('fix-b1', 'node --test --test-name-pattern=smoke test/all.test.mjs');
  recordTestFailureObservation(fNarrow.workspaceRoot, fNarrow.dataDir, {
    command: 'node --test --test-name-pattern=smoke test/all.test.mjs',
    failedCount: 1,
    totalCount: 2,
    exitCode: 1,
    narrowScreen: true,
    at: fNarrow.nextNow()
  }, { now: fNarrow.nextNow() });
  const b2Blocked = grantSliceRepair({
    ...fNarrow.opts(),
    sliceId: 'S1',
    memberName: 'fix-b2',
    reason: '窄跑后仅剩 1 项失败',
    repairKind: 'build',
    model: roles.l1Core
  });
  assert.equal(b2Blocked.ok, false);
  assert.equal(b2Blocked.code, 'REPAIR_CIRCUIT_BREAKER');
  assert.equal(b2Blocked.stall?.reasonCode, 'build_not_converging');
  assert.match(b2Blocked.stall?.trend || '', /\[窄筛\]/);

  // 2B: 同命令全量严格下降（5 -> 2，narrowScreen=false）-> 正常放行
  const fProgress = createStallFixture(t);
  const fileB = 'src/service.mjs';
  fProgress.write('eng', fileB, 'export const s = 0;\n');
  fProgress.advance('in_review');

  fProgress.failCommand('eng', 'node --test test/service.test.mjs');
  recordTestFailureObservation(fProgress.workspaceRoot, fProgress.dataDir, {
    command: 'node --test test/service.test.mjs',
    failedCount: 5,
    totalCount: 20,
    exitCode: 1,
    narrowScreen: false,
    at: fProgress.nextNow()
  }, { now: fProgress.nextNow() });
  const p1 = grantSliceRepair({
    ...fProgress.opts(),
    sliceId: 'S1',
    memberName: 'fix-p1',
    reason: '首轮失败 5 项',
    repairKind: 'build',
    model: roles.l1Core
  });
  assert.equal(p1.ok, true, p1.message);
  fProgress.write('fix-p1', fileB, 'export const s = 1;\n');
  fProgress.advance('in_review');

  fProgress.failCommand('fix-p1', 'node --test test/service.test.mjs');
  recordTestFailureObservation(fProgress.workspaceRoot, fProgress.dataDir, {
    command: 'node --test test/service.test.mjs',
    failedCount: 2,
    totalCount: 20,
    exitCode: 1,
    narrowScreen: false,
    at: fProgress.nextNow()
  }, { now: fProgress.nextNow() });
  const p2 = grantSliceRepair({
    ...fProgress.opts(),
    sliceId: 'S1',
    memberName: 'fix-p2',
    reason: '同命令失败数已由 5 降至 2',
    repairKind: 'build',
    model: roles.l1Core
  });
  assert.equal(p2.ok, true, p2.message);
});

test('3) 返修交回 in_review 后 snapshotAfter === snapshotBefore（零有效文件改动）触发 snapshot_unchanged 提前熔断', (t) => {
  const f = createStallFixture(t);
  const file = 'src/noop.mjs';
  f.write('eng', file, 'export const unchanged = 1;\n');
  f.advance('in_review');
  const d0 = f.current().runtime.sliceEvidence.S1.outputDigest;
  assert.match(d0, /^[a-f0-9]{64}$/);

  // 第 1 轮授修后不做任何文件修改，直接交回 in_review
  const g1 = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'fix-noop', reason: '修复空转测试', model: roles.l1Core });
  assert.equal(g1.ok, true, g1.message);
  f.advance('in_review');

  // 验证私密审计账本已自动回填 snapshotAfter === snapshotBefore === d0
  const audits = readBlueprintRepairAudits(f.current(), { dataDir: f.dataDir, now: f.nextNow() });
  assert.equal(audits.S1.length, 1);
  assert.equal(audits.S1[0].snapshotBefore, d0);
  assert.equal(audits.S1[0].snapshotAfter, d0);

  // 下一轮未带 --design-reviewed 立即触发 snapshot_unchanged 提前熔断
  const g2Blocked = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'fix-noop-2', reason: '再次空转授修', model: roles.l1Core });
  assert.equal(g2Blocked.ok, false);
  assert.equal(g2Blocked.code, 'REPAIR_CIRCUIT_BREAKER');
  assert.equal(g2Blocked.stall?.reasonCode, 'snapshot_unchanged');

  // 带合规 --design-reviewed 解锁并做出真实文件修改后，snapshotAfter 刷新为新摘要且不再触发 snapshot_unchanged
  const g2Unlocked = grantSliceRepair({
    ...f.opts(),
    sliceId: 'S1',
    memberName: 'fix-real',
    reason: '落实设计层整改并实际修改源码',
    designReviewed: '核对目标文件路径与写入权限后执行实质代码修改',
    model: roles.l1Core
  });
  assert.equal(g2Unlocked.ok, true, g2Unlocked.message);
  f.write('fix-real', file, 'export const unchanged = 2;\n');
  f.advance('in_review');
  const d1 = f.current().runtime.sliceEvidence.S1.outputDigest;
  assert.notEqual(d1, d0);

  const auditsAfterReal = readBlueprintRepairAudits(f.current(), { dataDir: f.dataDir, now: f.nextNow() });
  assert.equal(auditsAfterReal.S1[1].snapshotBefore, d0);
  assert.equal(auditsAfterReal.S1[1].snapshotAfter, d1);
});

test('4) 篡改 swarm-blueprint.json 的 attempts 无法抹除私密 blueprintRepairAudit，L2 REPAIR_HARD_STOP 与 30 条上限严格生效', (t) => {
  const f = createStallFixture(t, { maxRepairRounds: 3, hardRepairRounds: 5 });
  const file = 'src/tamper.mjs';
  f.write('eng', file, 'export const v = 0;\n');
  f.advance('in_review');

  // 第 1 轮审查 FAIL 1/2/0 -> 由切片负责人 eng 授修并修改交回（确保清空 attempts 后仍不触发未授权写者误扰，直测私密返修账本防篡改）
  f.reviewReport('rev-t1', [file], 'FAIL 1/2/0', '首轮发现 1 Critical / 2 Major 缺陷。');
  const g1 = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'eng', reason: '首轮修复', model: roles.l1Core });
  assert.equal(g1.ok, true, g1.message);
  f.write('eng', file, 'export const v = 1;\n');
  f.advance('in_review');

  // 恶意篡改 .tiangong/swarm-blueprint.json：替换/篡改 attempts（改 repairKind=build、伪造 designReviewNote）、归零 repairs
  const rawBp = JSON.parse(readFileSync(f.blueprintPath, 'utf8'));
  rawBp.runtime.attempts = [
    {
      attemptId: 'att-forged-design',
      sliceId: 'S1',
      phaseId: 'P1',
      mode: 'repair',
      repairKind: 'build',
      status: 'handed_back',
      memberName: 'eng',
      designReviewNote: '伪造的设计收敛说明企图清空停滞记录',
      requestedAt: f.nextNow()
    }
  ];
  rawBp.runtime.sliceEvidence.S1.repairs = 0;
  writeFileSync(f.blueprintPath, JSON.stringify(rawBp, null, 2), 'utf8');

  // 第 2 轮审查仍为 FAIL 1/2/0 -> 私密账本完整保留第 1 轮记录，仍精准拦截 review_not_converging
  f.reviewReport('rev-t2', [file], 'FAIL 1/2/0', '篡改蓝图 JSON 后复审仍为 1 Critical / 2 Major。');
  const g2Blocked = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'eng', reason: '篡改后企图绕过停滞检测', model: roles.l1Core });
  assert.equal(g2Blocked.ok, false);
  assert.equal(g2Blocked.code, 'REPAIR_CIRCUIT_BREAKER');
  assert.equal(g2Blocked.stall?.reasonCode, 'review_not_converging');

  // 彻底清空 attempts 后，readBlueprintRepairAudits、getBlueprintRepairDigest 与停滞熔断仍从私密账本还原记录
  const bpWiped = JSON.parse(readFileSync(f.blueprintPath, 'utf8'));
  bpWiped.runtime.attempts = [];
  writeFileSync(f.blueprintPath, JSON.stringify(bpWiped, null, 2), 'utf8');
  const privateAudits = readBlueprintRepairAudits(f.current(), { dataDir: f.dataDir, now: f.nextNow() });
  assert.equal(privateAudits.S1.length, 1);
  const digestAfterWipe = getBlueprintRepairDigest(f.current(), { dataDir: f.dataDir, now: f.nextNow() });
  assert.equal(digestAfterWipe.slices[0]?.totalRepairs, 1);
  const g2StillBlockedAfterWipe = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'eng', reason: '清空 attempts 后重试', model: roles.l1Core });
  assert.equal(g2StillBlockedAfterWipe.ok, false);
  assert.equal(g2StillBlockedAfterWipe.code, 'REPAIR_CIRCUIT_BREAKER');
  assert.equal(g2StillBlockedAfterWipe.stall?.reasonCode, 'review_not_converging');

  // 继续以合规 --design-reviewed 推进至第 5 轮，随后再次篡改 JSON 清空 attempts 与虚增 extraRepairBudget
  for (let i = 2; i <= 5; i += 1) {
    const g = grantSliceRepair({
      ...f.opts(),
      sliceId: 'S1',
      memberName: 'eng',
      reason: `第 ${i} 轮设计收敛修复`,
      designReviewed: `第 ${i} 轮回设计层冻结不变量并验证收敛`,
      model: roles.l1Core
    });
    assert.equal(g.ok, true, g.message);
    f.write('eng', file, `export const v = ${i};\n`);
    f.advance('in_review');
  }

  const bpTamperHard = JSON.parse(readFileSync(f.blueprintPath, 'utf8'));
  bpTamperHard.runtime.attempts = [];
  bpTamperHard.runtime.sliceEvidence.S1.extraRepairBudget = 99;
  writeFileSync(f.blueprintPath, JSON.stringify(bpTamperHard, null, 2), 'utf8');

  // 第 6 轮即使携带合规 --design-reviewed 也必须触发 L2 硬熔断 REPAIR_HARD_STOP
  const hardBlocked = grantSliceRepair({
    ...f.opts(),
    sliceId: 'S1',
    memberName: 'eng',
    reason: '第 6 轮企图绕过硬熔断',
    designReviewed: '即使携带完整设计说明也不可突破硬熔断',
    model: roles.l1Core
  });
  assert.equal(hardBlocked.ok, false);
  assert.equal(hardBlocked.code, 'REPAIR_HARD_STOP');
  assert.equal(hardBlocked.needsDecision, true);
  assert.match(hardBlocked.signature || '', /^[a-f0-9]{64}$/);
  assert.match(hardBlocked.extendPrompt || '', /批准续修 S1/);
  assert.match(hardBlocked.convergePrompt || '', /收敛放行 S1/);

  // 验证私密账本单切片有界保留最近 30 条防膨胀
  const bpNow = f.current();
  const auditKey = `blueprintRepairAudit::${bpNow.id}::S1`;
  const seededEntries = Array.from({ length: 42 }, (_, idx) => ({
    attemptId: `att-seed-${idx + 1}`,
    sliceId: 'S1',
    repairKind: 'review',
    repairStage: 'slice',
    at: f.nextNow()
  }));
  markStateKey(auditKey, { entries: seededEntries }, { dataDir: f.dataDir, now: f.nextNow() });
  const boundedAudits = readBlueprintRepairAudits(bpNow, { dataDir: f.dataDir, now: f.nextNow() });
  assert.equal(boundedAudits.S1.length, 30);
  assert.equal(boundedAudits.S1[0].attemptId, 'att-seed-13');
  assert.equal(boundedAudits.S1[29].attemptId, 'att-seed-42');
  assert.ok(getStateKey(auditKey, { dataDir: f.dataDir, now: f.nextNow() }));
});

test('5) workset / recoveryBrief / 执行板 / buildFreshSessionPrompt 单源一致、stable-first 排序与 worksetHash 不变量', (t) => {
  const f = createStallFixture(t, { maxRepairRounds: 4, hardRepairRounds: 6 });
  const file = 'src/handoff.mjs';
  const fakeSecret = ['sk', 'proj', 'abcdefghijklmnopqrstuvwx9876'].join('-');
  f.write('eng', file, 'export const h = 0;\n');
  f.advance('in_review');

  // 返修前的基线 worksetHash / progressDigest
  const bpBefore = f.current();
  const wsBefore = computeBlueprintWorkset(bpBefore, { dataDir: f.dataDir, now: f.nextNow() });
  assert.equal(wsBefore.worksetHash, wsBefore.progressDigest);

  // 连续 2 轮返修（含敏感密钥测试脱敏，第 2 轮带设计收敛说明）
  f.reviewReport('rev-h1', [file], 'FAIL 1/1/0', '发现 1 Critical / 1 Major 缺陷。');
  const g1 = grantSliceRepair({
    ...f.opts(),
    sliceId: 'S1',
    memberName: 'fix-h1',
    reason: `修复认证异常（勿泄 ${fakeSecret}）`,
    model: roles.l1Core
  });
  assert.equal(g1.ok, true, g1.message);
  f.write('fix-h1', file, 'export const h = 1;\n');
  f.advance('in_review');

  f.reviewReport('rev-h2', [file], 'FAIL 1/1/0', '复核仍为 1 Critical / 1 Major。');
  const g2 = grantSliceRepair({
    ...f.opts(),
    sliceId: 'S1',
    memberName: 'fix-h2',
    reason: '按设计层收敛规则重写鉴权流',
    designReviewed: '已冻结鉴权状态转移与脱敏输出不变量',
    model: roles.l1Core
  });
  assert.equal(g2.ok, true, g2.message);
  f.write('fix-h2', file, 'export const h = 2;\n');
  f.advance('in_review');

  const bpAfter = f.current();
  const nowCheck = f.nextNow();
  const directDigest = getBlueprintRepairDigest(bpAfter, { dataDir: f.dataDir, now: nowCheck });
  const directLines = formatRepairDigestLines(directDigest);
  assert.equal(directDigest.slices.length, 1);
  assert.equal(directDigest.slices[0].sliceId, 'S1');
  assert.equal(directDigest.slices[0].totalRepairs, 2);
  assert.ok(directLines.some((l) => l.includes('【返修排障摘要】')));
  assert.ok(directLines.some((l) => l.includes(REPAIR_CAUSATION_NOTICE)));

  // 1) computeBlueprintWorkset：挂接单源 repairDigest / repairDigestLines，且纯返修不伪造 worksetHash 进展
  const wsAfter = computeBlueprintWorkset(bpAfter, { dataDir: f.dataDir, now: nowCheck });
  assert.equal(wsAfter.worksetHash, wsBefore.worksetHash, '仅增加返修记录绝不得改变 worksetHash');
  assert.equal(wsAfter.progressDigest, wsBefore.progressDigest, '仅增加返修记录绝不得改变 progressDigest');
  assert.deepEqual(wsAfter.repairDigest, directDigest);
  assert.deepEqual(wsAfter.repairDigestLines, directLines);

  // 2) recoveryBrief：单源输出有界排障摘要、含因果声明、无密钥泄漏
  const schedule = getBlueprintSchedule(bpAfter);
  const briefText = recoveryBrief(bpAfter, schedule, wsAfter, 'P1').join('\n');
  assert.ok(briefText.includes('【返修排障摘要】'));
  assert.ok(briefText.includes(REPAIR_CAUSATION_NOTICE));
  assert.equal(briefText.includes(fakeSecret), false);

  // 3) renderExecutionBoardMarkdown（有参/无参兼容）与落盘 execution-board.md 一致
  const boardRendered = renderExecutionBoardMarkdown(bpAfter, { dataDir: f.dataDir, now: nowCheck });
  const boardOnDisk = readFileSync(f.boardPath, 'utf8');
  assert.ok(boardRendered.includes('## 返修排障摘要'));
  assert.ok(boardRendered.includes('【返修排障摘要】'));
  assert.ok(boardRendered.includes(REPAIR_CAUSATION_NOTICE));
  assert.equal(boardRendered.includes(fakeSecret), false);
  assert.ok(boardOnDisk.includes('## 返修排障摘要'));
  assert.ok(boardOnDisk.includes(REPAIR_CAUSATION_NOTICE));
  assert.equal(boardOnDisk.includes(fakeSecret), false);
  assert.doesNotThrow(() => renderExecutionBoardMarkdown(bpAfter));

  // 4) buildFreshSessionPrompt：严格 stable-first 顺序（固定锚点与执行要求在前，动态工作集与【返修排障摘要】在后）
  const promptText = buildFreshSessionPrompt(bpAfter, { dataDir: f.dataDir, now: nowCheck });
  assert.equal(promptText.includes(fakeSecret), false);
  const idxTitle = promptText.indexOf('【天工自动换脑续跑');
  const idxWorkspace = promptText.indexOf('- 工作区：');
  const idxBoard = promptText.indexOf('- 交接看板：');
  const idxNonGoals = promptText.indexOf('- 禁止越界：');
  const idxExecReqs = promptText.indexOf('【执行要求】');
  const idxDynamicSection = promptText.indexOf('【必读与客观工作集】');
  const idxWorkset = promptText.indexOf('【可恢复工作集】');
  const idxRepairDigest = promptText.indexOf('【返修排障摘要】');
  const idxCausation = promptText.indexOf(REPAIR_CAUSATION_NOTICE);

  assert.ok(idxTitle >= 0 && idxWorkspace > idxTitle, '标题与工作区须在头部稳定段');
  assert.ok(idxBoard > idxWorkspace && idxNonGoals > idxBoard, '看板与禁止越界须在头部稳定段');
  assert.ok(idxExecReqs > idxNonGoals, '固定执行要求须位于头部稳定段');
  assert.ok(idxDynamicSection > idxExecReqs, '动态工作集须位于固定执行要求之后');
  assert.ok(idxWorkset > idxDynamicSection, '可恢复工作集须位于动态段内');
  assert.ok(idxRepairDigest > idxWorkset, '【返修排障摘要】须位于动态工作集之后');
  assert.ok(idxCausation > idxRepairDigest, '因果声明须附于排障摘要尾部');

  // 5) 客观验收里程碑（accepted）确能刷新 worksetHash / progressDigest
  f.reviewReport('rev-h3', [file], 'PASS 0/0/0', '完整核验所有改动与边界逻辑，确认无缺陷。');
  f.verifyPass();
  f.advance('accepted');
  const wsAccepted = computeBlueprintWorkset(f.current(), { dataDir: f.dataDir, now: f.nextNow() });
  assert.notEqual(wsAccepted.worksetHash, wsBefore.worksetHash, '真实切片验收必须刷新 worksetHash');
  assert.equal(wsAccepted.worksetHash, wsAccepted.progressDigest);
});

test('6) 审改专项回归：缺省 dataDir 构测 Stall 生效、advanceBlueprintStage 透传 depGraph 与 coupling 字段、非返修不误回填且 confirm handed_back 补填 snapshotAfter', (t) => {
  // 6A: dataDir 缺省（undefined）走隔离默认 PLUGIN_DATA/TIANGONG_HOME -> build_not_converging + narrowScreen 仍精准拦截
  const dir = mkdtempSync(join(tmpdir(), 'tg-stall-default-datadir-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspaceRoot = join(dir, 'work');
  const appDataDir = join(dir, 'ag');
  const defaultDataDir = getPluginDataDir();
  for (const p of [join(workspaceRoot, 'src'), appDataDir]) mkdirSync(p, { recursive: true });
  saveSettings(sanitizeSettings({ modules: { quotaGuard: { modelRouting: { roles } } } }), { dataDir: defaultDataDir });

  let now = 1_799_600_000_000;
  const optsDefault = () => ({ workspaceRoot, appDataDir, conversationId: 'root-default-dd', now: ++now, match: matchPathToScopes });
  createBlueprintProof({ ...optsDefault(), dataDir: defaultDataDir });
  const logDir = (id) => join(appDataDir, 'brain', id, '.system_generated', 'logs');
  mkdirSync(logDir('root-default-dd'), { recursive: true });
  appendFileSync(join(logDir('root-default-dd'), 'transcript_full.jsonl'), JSON.stringify({
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: new Date(++now).toISOString(),
    content: '<USER_REQUEST>\n缺省 dataDir 构测 Stall 回归\n</USER_REQUEST>'
  }) + '\n');

  writeFileSync(join(workspaceRoot, 'api.txt'), 'v1\n', 'utf8');
  execFileSync('git', ['-C', workspaceRoot, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', workspaceRoot, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', workspaceRoot, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', workspaceRoot, 'commit', '-m', 'init default datadir'], { stdio: 'ignore' });

  const initDef = initBlueprint({
    version: 3,
    kind: 'engineering',
    reviewScope: 'per_phase',
    goal: '缺省 dataDir 构测停滞验证',
    orchestration: 'swarm',
    envCheck: { checked: true },
    phases: [{
      id: 'P1',
      title: '默认目录验证',
      stages: {
        freeze: { contracts: [] },
        build: {
          waves: [{
            id: 'W1',
            slices: [{
              id: 'S1',
              owner: 'eng',
              tier: 'L1',
              title: '构测切片',
              writeScopes: ['src/**'],
              inputs: ['api.txt'],
              requires: [],
              dependsOn: [],
              verifyCmd: 'npm test'
            }]
          }]
        },
        review: { strategy: 'single', finalAuditScope: 'phase_only', requireCleanFinalAudit: false, invariants: ['不变量'] },
        verify: { mode: 'live', entryPoints: ['npm test'] },
        land: { regressionCmd: 'npm test' }
      }
    }]
  }, optsDefault());
  assert.equal(initDef.ok, true, JSON.stringify(initDef.validation));

  const ensureMember = (id) => {
    const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
    try {
      db.prepare(`INSERT OR IGNORE INTO conversation_summaries
        SELECT ?, ?, 'root-default-dd', 1, 'CASCADE_RUN_STATUS_IDLE', last_modified_time, project_id, workspace_uris
        FROM conversation_summaries WHERE conversation_id='root-default-dd'`).run(id, id);
    } finally {
      db.close();
    }
  };
  const emitReceipt = (id, name, args, content, model = roles.l1Core, extra = {}) => {
    ensureMember(id);
    mkdirSync(logDir(id), { recursive: true });
    appendFileSync(join(logDir(id), 'transcript_full.jsonl'), [
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: new Date(++now).toISOString(), model, tool_calls: [{ name, args }] }),
      JSON.stringify({ type: 'GENERIC', created_at: new Date(++now).toISOString(), status: 'DONE', content, ...extra })
    ].join('\n') + '\n');
  };

  const srcFile = join(workspaceRoot, 'src', 'def.mjs');
  writeFileSync(srcFile, 'export const a = 0;\n', 'utf8');
  emitReceipt('eng', 'write_file', { Path: srcFile }, 'Wrote file.');
  assert.equal(advanceBlueprintStage({ ...optsDefault(), sliceId: 'S1', status: 'in_review' }).ok, true);

  emitReceipt('eng', 'run_command', { CommandLine: 'node --test test/suite.test.mjs' }, 'Command exited with code 1.\nError: fail', roles.l1Core, { exit_code: 1 });
  recordTestFailureObservation(workspaceRoot, defaultDataDir, {
    command: 'node --test test/suite.test.mjs',
    failedCount: 5,
    totalCount: 20,
    exitCode: 1,
    narrowScreen: false,
    at: ++now
  }, { now: ++now });
  // 注意：刻意不传 dataDir（dataDir: undefined），验证经 getPluginDataDir() 读取默认目录的失败观测
  const defB1 = grantSliceRepair({
    ...optsDefault(),
    sliceId: 'S1',
    memberName: 'fix-def-1',
    reason: '缺省目录首轮全量失败',
    repairKind: 'build',
    model: roles.l1Core
  });
  assert.equal(defB1.ok, true, defB1.message);
  writeFileSync(srcFile, 'export const a = 1;\n', 'utf8');
  emitReceipt('fix-def-1', 'write_file', { Path: srcFile }, 'Wrote file.');
  assert.equal(advanceBlueprintStage({ ...optsDefault(), sliceId: 'S1', status: 'in_review' }).ok, true);

  emitReceipt('fix-def-1', 'run_command', { CommandLine: 'node --test --test-name-pattern=one test/suite.test.mjs' }, 'Command exited with code 1.\nError: fail', roles.l1Core, { exit_code: 1 });
  recordTestFailureObservation(workspaceRoot, defaultDataDir, {
    command: 'node --test --test-name-pattern=one test/suite.test.mjs',
    failedCount: 1,
    totalCount: 2,
    exitCode: 1,
    narrowScreen: true,
    at: ++now
  }, { now: ++now });
  const defB2 = grantSliceRepair({
    ...optsDefault(),
    sliceId: 'S1',
    memberName: 'fix-def-2',
    reason: '缺省目录窄跑假进展应被拦截',
    repairKind: 'build',
    model: roles.l1Core
  });
  assert.equal(defB2.ok, false);
  assert.equal(defB2.code, 'REPAIR_CIRCUIT_BREAKER');
  assert.equal(defB2.stall?.reasonCode, 'build_not_converging');

  // 6B: advanceBlueprintStage 接收并透传 depGraph 至 checkSliceDelivery，并在返回中透出 couplingSource / codegraphImpactedFiles
  const f = createStallFixture(t);
  const modCore = 'src/core.mjs';
  const modConsumer = 'src/consumer.mjs';
  f.write('eng', modCore, 'export const c = 1;\n');
  f.write('eng', modConsumer, 'export const use = 1;\n');
  f.advance('in_review');
  const injectedGraph = {
    available: true,
    reason: 'ok',
    dbPath: '',
    reverseDepsByFile: { [modCore]: [modConsumer], [modConsumer]: [] },
    indexedFiles: [modCore, modConsumer],
    freshFiles: [modCore, modConsumer],
    staleFiles: [],
    truncated: false
  };
  f.reviewReport('rev-dep-1', [modCore, modConsumer], 'PASS 0/0/0', '完整核验 core 与 consumer 无缺陷。');
  f.verifyPass();
  const accRes = advanceBlueprintStage({ ...f.opts(), sliceId: 'S1', status: 'accepted', depGraph: injectedGraph });
  assert.equal(accRes.ok, true, accRes.message);
  assert.equal(accRes.couplingSource, 'codegraph');
  assert.ok(Array.isArray(accRes.codegraphImpactedFiles));

  // 6C: confirm handed_back 场景下 advance in_review 须补填 att.snapshotAfter 与私密账本；非返修交回严禁回扫历史未闭合条目
  const gConf = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'fix-conf', reason: '验证 confirm handed_back 补填', model: roles.l1Core });
  assert.equal(gConf.ok, true, gConf.message);
  f.write('fix-conf', modCore, 'export const c = 2;\n');
  // 模拟先经 confirmBlueprintAttempt 将该 repair attempt 标为 handed_back（snapshotAfter 仍为空），再调 advance in_review
  const bpBeforeConf = JSON.parse(readFileSync(f.blueprintPath, 'utf8'));
  const repairAtt = bpBeforeConf.runtime.attempts.find((a) => a.attemptId === gConf.attemptId);
  assert.ok(repairAtt);
  repairAtt.status = 'handed_back';
  repairAtt.snapshotAfter = '';
  writeFileSync(f.blueprintPath, JSON.stringify(bpBeforeConf, null, 2), 'utf8');

  const inRevAfterConf = advanceBlueprintStage({ ...f.opts(), sliceId: 'S1', status: 'in_review', depGraph: injectedGraph });
  assert.equal(inRevAfterConf.ok, true, inRevAfterConf.message);
  const dAfterConf = f.current().runtime.sliceEvidence.S1.outputDigest;
  const savedAtt = f.current().runtime.attempts.find((a) => a.attemptId === gConf.attemptId);
  assert.equal(savedAtt?.snapshotAfter, dAfterConf, 'confirm handed_back 后 advance in_review 须补写 att.snapshotAfter');
  const auditsAfterConf = readBlueprintRepairAudits(f.current(), { dataDir: f.dataDir, now: f.nextNow() });
  assert.equal(auditsAfterConf.S1.at(-1)?.snapshotAfter, dAfterConf, 'confirm handed_back 后须同步回填私密账本 snapshotAfter');

  // 非返修（implement）交回时严禁误回填历史未闭合私密账本条目，且 targetIds 为空时严禁越过已闭环尾条向前扫描
  const bpNow = f.current();
  const auditKey = `blueprintRepairAudit::${bpNow.id}::S1`;
  markStateKey(auditKey, {
    entries: [
      { attemptId: 'att-old-open', sliceId: 'S1', repairKind: 'review', repairStage: 'slice', snapshotBefore: 'a'.repeat(64), snapshotAfter: '', at: f.nextNow() },
      { attemptId: 'att-latest-closed', sliceId: 'S1', repairKind: 'review', repairStage: 'slice', snapshotBefore: 'b'.repeat(64), snapshotAfter: 'c'.repeat(64), at: f.nextNow() }
    ]
  }, { dataDir: f.dataDir, now: f.nextNow() });
  const bpNonRepair = JSON.parse(readFileSync(f.blueprintPath, 'utf8'));
  bpNonRepair.runtime.attempts.push({
    attemptId: 'att-impl-active',
    sliceId: 'S1',
    phaseId: 'P1',
    mode: 'implement',
    status: 'confirmed',
    memberName: 'eng',
    requestedAt: f.nextNow()
  });
  writeFileSync(f.blueprintPath, JSON.stringify(bpNonRepair, null, 2), 'utf8');
  assert.equal(advanceBlueprintStage({ ...f.opts(), sliceId: 'S1', status: 'in_review' }).ok, true);
  const auditsAfterNonRepair = readBlueprintRepairAudits(f.current(), { dataDir: f.dataDir, now: f.nextNow() });
  assert.equal(auditsAfterNonRepair.S1[0].snapshotAfter, '', '非返修交回严禁回扫历史未闭合条目');
  assert.equal(auditsAfterNonRepair.S1[1].snapshotAfter, 'c'.repeat(64));

  // 即使清空 attempts（targetIds 为空），因末尾最后 1 条已闭环，严禁向前扫描改写更早的 att-old-open
  const bpEmptyAtt = JSON.parse(readFileSync(f.blueprintPath, 'utf8'));
  bpEmptyAtt.runtime.attempts = [];
  writeFileSync(f.blueprintPath, JSON.stringify(bpEmptyAtt, null, 2), 'utf8');
  assert.equal(advanceBlueprintStage({ ...f.opts(), sliceId: 'S1', status: 'in_review' }).ok, true);
  const auditsAfterEmptyAtt = readBlueprintRepairAudits(f.current(), { dataDir: f.dataDir, now: f.nextNow() });
  assert.equal(auditsAfterEmptyAtt.S1[0].snapshotAfter, '', 'targetIds 为空时严禁越过已闭环尾条回扫历史记录');
  assert.equal(auditsAfterEmptyAtt.S1[1].snapshotAfter, 'c'.repeat(64));

  // 6C-1: 存在未闭合私密账本尾条时，implement 经 confirm --status handed_back 再 advance in_review 不得误回填该尾条
  const fImplHb = createStallFixture(t);
  fImplHb.write('eng', 'src/impl-hb.mjs', 'export const ih = 1;\n');
  fImplHb.advance('in_review');
  const implAuditKey = `blueprintRepairAudit::${fImplHb.current().id}::S1`;
  markStateKey(implAuditKey, {
    entries: [
      { attemptId: 'att-unclosed-tail', sliceId: 'S1', repairKind: 'review', repairStage: 'slice', snapshotBefore: 'd'.repeat(64), snapshotAfter: '', at: fImplHb.nextNow() }
    ]
  }, { dataDir: fImplHb.dataDir, now: fImplHb.nextNow() });
  const bpImplHb = JSON.parse(readFileSync(fImplHb.blueprintPath, 'utf8'));
  bpImplHb.runtime.attempts.push({
    attemptId: 'att-impl-confirm-hb',
    sliceId: 'S1',
    phaseId: 'P1',
    mode: 'implement',
    status: 'confirmed',
    memberName: 'eng',
    requestedAt: fImplHb.nextNow()
  });
  writeFileSync(fImplHb.blueprintPath, JSON.stringify(bpImplHb, null, 2), 'utf8');
  const implHbRes = confirmBlueprintAttempt({
    ...fImplHb.opts(),
    attemptId: 'att-impl-confirm-hb',
    status: 'handed_back',
    reason: '实现阶段正常交回'
  });
  assert.equal(implHbRes.ok, true, implHbRes.message);
  fImplHb.advance('in_review');
  const auditsAfterImplHb = readBlueprintRepairAudits(fImplHb.current(), { dataDir: fImplHb.dataDir, now: fImplHb.nextNow() });
  assert.equal(auditsAfterImplHb.S1[0].snapshotAfter, '', 'implement 经 confirm handed_back 再 advance in_review 严禁误回填未闭合私密账本尾条');

  // 6C-2: repair 经 confirm --status aborted 同步私密账本留痕：同快照 d0 重派不误报且不虚耗轮次；手工篡改 JSON 标 aborted 仍被私密账本严格拦截
  const fAborted = createStallFixture(t, { maxRepairRounds: 1, hardRepairRounds: 2 });
  const abortedFile = 'src/aborted-repair.mjs';
  fAborted.write('eng', abortedFile, 'export const ab = 0;\n');
  fAborted.advance('in_review');
  const d0Aborted = fAborted.current().runtime.sliceEvidence.S1.outputDigest;
  fAborted.reviewReport('rev-abort-1', [abortedFile], 'FAIL 1/1/0', '发现 1 个 Critical 与 1 个 Major 问题。');
  const gAborted = grantSliceRepair({
    ...fAborted.opts(),
    sliceId: 'S1',
    memberName: 'fix-aborted',
    reason: '待撤销返修',
    model: roles.l1Core
  });
  assert.equal(gAborted.ok, true, gAborted.message);
  const abortedRes = confirmBlueprintAttempt({
    ...fAborted.opts(),
    attemptId: gAborted.attemptId,
    status: 'aborted',
    reason: '撤销未启动返修尝试'
  });
  assert.equal(abortedRes.ok, true, abortedRes.message);
  assert.equal(abortedRes.abortedRepairAudit, undefined, '外部返回须剔除内部 abortedRepairAudit 字段');

  // (a) 不改源码保持同一快照 d0 再次 advance in_review 并立即重派 grantSliceRepair：
  // 须不误回填 d0、私密账本保留 status === 'aborted' 留痕、同快照重派 ok: true 且不虚耗轮次计数（maxRepairRounds=1）
  fAborted.advance('in_review');
  assert.equal(fAborted.current().runtime.sliceEvidence.S1.outputDigest, d0Aborted);
  const auditsAfterAborted = readBlueprintRepairAudits(fAborted.current(), { dataDir: fAborted.dataDir, now: fAborted.nextNow() });
  assert.equal(auditsAfterAborted.S1.length, 1);
  assert.equal(auditsAfterAborted.S1[0].attemptId, gAborted.attemptId);
  assert.equal(auditsAfterAborted.S1[0].status, 'aborted', '合法 confirm --status aborted 须在私密账本就地标记 status=aborted 并保留留痕');
  assert.equal(auditsAfterAborted.S1[0].snapshotBefore, d0Aborted);
  assert.equal(auditsAfterAborted.S1[0].snapshotAfter, '', '已 aborted 返修再 advance in_review 不得误将 d0 回填为 snapshotAfter');
  assert.equal(evaluateRepairStall(auditsAfterAborted.S1, { repairKind: 'review' }).stalled, false);
  const gRetrySameD0 = grantSliceRepair({
    ...fAborted.opts(),
    sliceId: 'S1',
    memberName: 'fix-retry-d0',
    reason: '撤销后保持同一快照 d0 立即合法重派',
    model: roles.l1Core
  });
  assert.equal(gRetrySameD0.ok, true, gRetrySameD0.message);
  assert.notEqual(gRetrySameD0.stall?.reasonCode, 'snapshot_unchanged');
  assert.notEqual(gRetrySameD0.stall?.reasonCode, 'review_not_converging');

  // (b) 防篡改反证：真实返修交回（handed_back）后，对已终态调用 confirm aborted 被 STALE_ATTEMPT 拒拦；
  // 手工篡改 swarm-blueprint.json（无论是改为 aborted、或改为 reserved 保留 snapshotAfter、甚至改为 reserved 并清空 snapshotAfter 后再调 confirm aborted），
  // 私密账本均严格拒绝洗白并持续拦截软/硬熔断
  fAborted.write('fix-retry-d0', abortedFile, 'export const ab = 1;\n');
  fAborted.advance('in_review');
  const d1Aborted = fAborted.current().runtime.sliceEvidence.S1.outputDigest;
  assert.match(d1Aborted, /^[a-f0-9]{64}$/);
  const staleAbortRes = confirmBlueprintAttempt({
    ...fAborted.opts(),
    attemptId: gRetrySameD0.attemptId,
    status: 'aborted',
    reason: '企图撤销已交回真实返修'
  });
  assert.equal(staleAbortRes.ok, false);
  assert.equal(staleAbortRes.code, 'STALE_ATTEMPT');

  // 纵深防御 1：将 JSON 中 status 篡改为 reserved 但保留 snapshotAfter -> confirm aborted 须被 STALE_ATTEMPT 拦截
  const bpTamperReservedKeepSnap = JSON.parse(readFileSync(fAborted.blueprintPath, 'utf8'));
  const attKeepSnap = bpTamperReservedKeepSnap.runtime.attempts.find((a) => a.attemptId === gRetrySameD0.attemptId);
  assert.ok(attKeepSnap);
  attKeepSnap.status = 'reserved';
  writeFileSync(fAborted.blueprintPath, JSON.stringify(bpTamperReservedKeepSnap, null, 2), 'utf8');
  const keepSnapAbortRes = confirmBlueprintAttempt({
    ...fAborted.opts(),
    attemptId: gRetrySameD0.attemptId,
    status: 'aborted',
    reason: '篡改 reserved 保留快照企图事后撤销'
  });
  assert.equal(keepSnapAbortRes.ok, false);
  assert.equal(keepSnapAbortRes.code, 'STALE_ATTEMPT');

  // 纵深防御 2（私密账本真源）：将 JSON 中 status 篡改为 reserved 且同步清空 snapshotAfter: '' 后再调 confirm aborted，
  // confirmBlueprintAttempt 须直接前置返回 STALE_ATTEMPT，私密账本完整保留 status !== 'aborted' 与原 snapshotAfter
  const bpTamperReservedClearSnap = JSON.parse(readFileSync(fAborted.blueprintPath, 'utf8'));
  const attClearSnap = bpTamperReservedClearSnap.runtime.attempts.find((a) => a.attemptId === gRetrySameD0.attemptId);
  assert.ok(attClearSnap);
  attClearSnap.status = 'reserved';
  attClearSnap.snapshotAfter = '';
  writeFileSync(fAborted.blueprintPath, JSON.stringify(bpTamperReservedClearSnap, null, 2), 'utf8');
  const clearSnapAbortRes = confirmBlueprintAttempt({
    ...fAborted.opts(),
    attemptId: gRetrySameD0.attemptId,
    status: 'aborted',
    reason: '篡改 reserved 并清空 snapshotAfter 企图洗白私密账本'
  });
  assert.equal(clearSnapAbortRes.ok, false);
  assert.equal(clearSnapAbortRes.code, 'STALE_ATTEMPT');
  const auditsAfterClearSnap = readBlueprintRepairAudits(fAborted.current(), { dataDir: fAborted.dataDir, now: fAborted.nextNow() });
  const realEntry1AfterClear = auditsAfterClearSnap.S1.find((e) => e.attemptId === gRetrySameD0.attemptId);
  assert.ok(realEntry1AfterClear);
  assert.notEqual(realEntry1AfterClear.status, 'aborted', '篡改 JSON 为 reserved 并清空 snapshotAfter 后绝不得洗白私密账本 status');
  assert.equal(realEntry1AfterClear.snapshotAfter, d1Aborted, '私密账本须完整保留原有非空 snapshotAfter');

  // 直接将 JSON 改为 aborted 并重发幂等 confirm aborted 同样不得污染私密账本
  const bpTamperDirectAbort1 = JSON.parse(readFileSync(fAborted.blueprintPath, 'utf8'));
  const attDirectAbort1 = bpTamperDirectAbort1.runtime.attempts.find((a) => a.attemptId === gRetrySameD0.attemptId);
  assert.ok(attDirectAbort1);
  attDirectAbort1.status = 'aborted';
  writeFileSync(fAborted.blueprintPath, JSON.stringify(bpTamperDirectAbort1, null, 2), 'utf8');
  const idempotentTamperConfirm = confirmBlueprintAttempt({
    ...fAborted.opts(),
    attemptId: gRetrySameD0.attemptId,
    status: 'aborted'
  });
  assert.equal(idempotentTamperConfirm.ok, true);
  const auditsAfterTamper1 = readBlueprintRepairAudits(fAborted.current(), { dataDir: fAborted.dataDir, now: fAborted.nextNow() });
  const realEntry1 = auditsAfterTamper1.S1.find((e) => e.attemptId === gRetrySameD0.attemptId);
  assert.ok(realEntry1);
  assert.notEqual(realEntry1.status, 'aborted', '手改工作区 JSON 为 aborted 绝不得污染私密账本 status');
  assert.equal(realEntry1.snapshotAfter, d1Aborted);

  const gBlockedBySoft = grantSliceRepair({
    ...fAborted.opts(),
    sliceId: 'S1',
    memberName: 'fix-after-tamper-1',
    reason: '手改 JSON 企图绕过软熔断',
    model: roles.l1Core
  });
  assert.equal(gBlockedBySoft.ok, false);
  assert.equal(gBlockedBySoft.code, 'REPAIR_CIRCUIT_BREAKER');

  const gRound2 = grantSliceRepair({
    ...fAborted.opts(),
    sliceId: 'S1',
    memberName: 'fix-round-2',
    reason: '附设计说明执行第 2 轮修复',
    designReviewed: '已回设计层收敛边界条件并冻结状态转移规则',
    model: roles.l1Core
  });
  assert.equal(gRound2.ok, true, gRound2.message);
  fAborted.write('fix-round-2', abortedFile, 'export const ab = 2;\n');
  fAborted.advance('in_review');
  const d2Aborted = fAborted.current().runtime.sliceEvidence.S1.outputDigest;
  assert.match(d2Aborted, /^[a-f0-9]{64}$/);

  const bpTamperAbort2 = JSON.parse(readFileSync(fAborted.blueprintPath, 'utf8'));
  const targetTamperAtt2 = bpTamperAbort2.runtime.attempts.find((a) => a.attemptId === gRound2.attemptId);
  assert.ok(targetTamperAtt2);
  targetTamperAtt2.status = 'reserved';
  targetTamperAtt2.snapshotAfter = '';
  writeFileSync(fAborted.blueprintPath, JSON.stringify(bpTamperAbort2, null, 2), 'utf8');
  const clearSnapAbortRes2 = confirmBlueprintAttempt({
    ...fAborted.opts(),
    attemptId: gRound2.attemptId,
    status: 'aborted',
    reason: '篡改第 2 轮 reserved 且清空 snapshotAfter 企图绕过硬熔断'
  });
  assert.equal(clearSnapAbortRes2.ok, false);
  assert.equal(clearSnapAbortRes2.code, 'STALE_ATTEMPT');
  const auditsAfterTamper2 = readBlueprintRepairAudits(fAborted.current(), { dataDir: fAborted.dataDir, now: fAborted.nextNow() });
  const realEntry2 = auditsAfterTamper2.S1.find((e) => e.attemptId === gRound2.attemptId);
  assert.ok(realEntry2);
  assert.notEqual(realEntry2.status, 'aborted', '第 2 轮已闭环条目绝不得被篡改洗白');
  assert.equal(realEntry2.snapshotAfter, d2Aborted);

  const gBlockedByHard = grantSliceRepair({
    ...fAborted.opts(),
    sliceId: 'S1',
    memberName: 'fix-after-tamper-2',
    reason: '手改全部历史为 aborted 企图绕过硬熔断',
    designReviewed: '即使附设计说明也不可突破私密账本硬熔断',
    model: roles.l1Core
  });
  assert.equal(gBlockedByHard.ok, false);
  assert.equal(gBlockedByHard.code, 'REPAIR_HARD_STOP');

  // 6C-3: confirm handed_back 的 repair 之后存在 mode: 'review' 只读 attempt 时，advance in_review 仍须准确补填该 repair 的 att.snapshotAfter 与私密账本
  const fRoTail = createStallFixture(t);
  const roFile = 'src/ro-tail.mjs';
  fRoTail.write('eng', roFile, 'export const ro = 0;\n');
  fRoTail.advance('in_review');
  const gRoRep = grantSliceRepair({
    ...fRoTail.opts(),
    sliceId: 'S1',
    memberName: 'fix-ro',
    reason: '验证只读尾部跳过补填',
    model: roles.l1Core
  });
  assert.equal(gRoRep.ok, true, gRoRep.message);
  fRoTail.write('fix-ro', roFile, 'export const ro = 1;\n');
  const roHbRes = confirmBlueprintAttempt({
    ...fRoTail.opts(),
    attemptId: gRoRep.attemptId,
    status: 'handed_back',
    reason: '返修已交回待审'
  });
  assert.equal(roHbRes.ok, true, roHbRes.message);
  const bpRoTail = JSON.parse(readFileSync(fRoTail.blueprintPath, 'utf8'));
  bpRoTail.runtime.attempts.push({
    attemptId: 'att-ro-review-tail',
    sliceId: 'S1',
    phaseId: 'P1',
    mode: 'review',
    status: 'confirmed',
    memberName: 'rev-ro-tail',
    requestedAt: fRoTail.nextNow()
  });
  writeFileSync(fRoTail.blueprintPath, JSON.stringify(bpRoTail, null, 2), 'utf8');
  fRoTail.advance('in_review');
  const dRoAfter = fRoTail.current().runtime.sliceEvidence.S1.outputDigest;
  const savedRoRepAtt = fRoTail.current().runtime.attempts.find((a) => a.attemptId === gRoRep.attemptId);
  assert.equal(savedRoRepAtt?.snapshotAfter, dRoAfter, '尾部存在 mode: review 只读 attempt 时须跳过并补填紧邻其前的 repair att.snapshotAfter');
  const auditsAfterRoTail = readBlueprintRepairAudits(fRoTail.current(), { dataDir: fRoTail.dataDir, now: fRoTail.nextNow() });
  assert.equal(auditsAfterRoTail.S1.at(-1)?.attemptId, gRoRep.attemptId);
  assert.equal(auditsAfterRoTail.S1.at(-1)?.snapshotAfter, dRoAfter, '尾部存在 mode: review 只读 attempt 时须同步补填私密账本 snapshotAfter');

  // 6C-4: repair 经 confirm --status retired（零改动维持 d0）后再 advance in_review 须封口 att.snapshotAfter 与私密账本 snapshotAfter，
  // 准确触发 getBlueprintRepairDigest 的 snapshot_unchanged 告警，且后续篡改 JSON 置 reserved 并清空 snapshotAfter 再调 confirm aborted 不得洗白私密账本
  const fRetired = createStallFixture(t);
  const retiredFile = 'src/retired-repair.mjs';
  fRetired.write('eng', retiredFile, 'export const rt = 0;\n');
  fRetired.advance('in_review');
  const d0Retired = fRetired.current().runtime.sliceEvidence.S1.outputDigest;
  const gRetired = grantSliceRepair({
    ...fRetired.opts(),
    sliceId: 'S1',
    memberName: 'fix-retired',
    reason: '验证 retired 返修封口与防洗白',
    model: roles.l1Core
  });
  assert.equal(gRetired.ok, true, gRetired.message);
  const retiredConfirmRes = confirmBlueprintAttempt({
    ...fRetired.opts(),
    attemptId: gRetired.attemptId,
    status: 'retired',
    reason: '成员退役移交'
  });
  assert.equal(retiredConfirmRes.ok, true, retiredConfirmRes.message);
  fRetired.advance('in_review');
  const savedRetiredAtt = fRetired.current().runtime.attempts.find((a) => a.attemptId === gRetired.attemptId);
  assert.equal(savedRetiredAtt?.snapshotAfter, d0Retired, 'confirm retired 后 advance in_review 须封口 att.snapshotAfter');
  const auditsAfterRetired = readBlueprintRepairAudits(fRetired.current(), { dataDir: fRetired.dataDir, now: fRetired.nextNow() });
  const retiredEntry = auditsAfterRetired.S1.find((e) => e.attemptId === gRetired.attemptId);
  assert.ok(retiredEntry);
  assert.equal(retiredEntry.snapshotAfter, d0Retired, 'confirm retired 后 advance in_review 须同步封口私密账本 snapshotAfter');

  const digestAfterRetired = getBlueprintRepairDigest(fRetired.current(), { dataDir: fRetired.dataDir, now: fRetired.nextNow() });
  const retiredDigestSlice = digestAfterRetired.slices.find((s) => s.sliceId === 'S1');
  assert.ok(retiredDigestSlice);
  assert.equal(retiredDigestSlice.stall?.stalled, true);
  assert.equal(retiredDigestSlice.stall?.reasonCode, 'snapshot_unchanged');

  const bpTamperRetired = JSON.parse(readFileSync(fRetired.blueprintPath, 'utf8'));
  const tamperRetiredAtt = bpTamperRetired.runtime.attempts.find((a) => a.attemptId === gRetired.attemptId);
  assert.ok(tamperRetiredAtt);
  tamperRetiredAtt.status = 'reserved';
  tamperRetiredAtt.snapshotAfter = '';
  writeFileSync(fRetired.blueprintPath, JSON.stringify(bpTamperRetired, null, 2), 'utf8');
  const tamperRetiredAbortRes = confirmBlueprintAttempt({
    ...fRetired.opts(),
    attemptId: gRetired.attemptId,
    status: 'aborted',
    reason: '篡改 retired 为 reserved 并清空 snapshotAfter 企图洗白私密账本'
  });
  assert.equal(tamperRetiredAbortRes.ok, false);
  assert.equal(tamperRetiredAbortRes.code, 'STALE_ATTEMPT');
  const auditsAfterTamperRetired = readBlueprintRepairAudits(fRetired.current(), { dataDir: fRetired.dataDir, now: fRetired.nextNow() });
  const retiredEntryAfterTamper = auditsAfterTamperRetired.S1.find((e) => e.attemptId === gRetired.attemptId);
  assert.ok(retiredEntryAfterTamper);
  assert.notEqual(retiredEntryAfterTamper.status, 'aborted', '已封口 retired 返修经篡改 JSON 绝不得洗白私密账本 status');
  assert.equal(retiredEntryAfterTamper.snapshotAfter, d0Retired, '已封口 retired 返修须完整保留私密账本 snapshotAfter === d0');

  // 6C-5: 路径 A（零篡改 CLI 旁路拦截）：grantSliceRepair(d0) -> 改写切片源码至 d1 -> advance in_review 前直接调用 confirm aborted，
  // 须前置返回 STALE_ATTEMPT，既不改写 att.status 也不洗白私密账本；同时验证含预存基线脏文件仓库中未改码的合法撤销仍 100% 放行
  const fPathA = createStallFixture(t);
  writeFileSync(join(fPathA.workspaceRoot, 'notes-preexisting-dirty.txt'), 'keep-me\n', 'utf8');
  const pathAFile = 'src/path-a.mjs';
  fPathA.write('eng', pathAFile, 'export const pa = 0;\n');
  fPathA.advance('in_review');
  const gPathAOk = grantSliceRepair({
    ...fPathA.opts(),
    sliceId: 'S1',
    memberName: 'fix-pa-0',
    reason: '未改码前存在范围外脏文件的合法撤销验证',
    model: roles.l1Core
  });
  assert.equal(gPathAOk.ok, true, gPathAOk.message);
  const pathALegitAbort = confirmBlueprintAttempt({
    ...fPathA.opts(),
    attemptId: gPathAOk.attemptId,
    status: 'aborted',
    reason: '存在无关脏文件且本切片零改动时合法撤销'
  });
  assert.equal(pathALegitAbort.ok, true, pathALegitAbort.message);
  fPathA.advance('in_review');

  const gPathA = grantSliceRepair({
    ...fPathA.opts(),
    sliceId: 'S1',
    memberName: 'fix-pa-1',
    reason: '路径 A 真实返修',
    model: roles.l1Core
  });
  assert.equal(gPathA.ok, true, gPathA.message);
  fPathA.write('fix-pa-1', pathAFile, 'export const pa = 1;\n');
  const pathADirtyAbort = confirmBlueprintAttempt({
    ...fPathA.opts(),
    attemptId: gPathA.attemptId,
    status: 'aborted',
    reason: '改码后未 advance in_review 直接企图撤销抹除返修'
  });
  assert.equal(pathADirtyAbort.ok, false);
  assert.equal(pathADirtyAbort.code, 'STALE_ATTEMPT');
  const savedPathAAtt = fPathA.current().runtime.attempts.find((a) => a.attemptId === gPathA.attemptId);
  assert.notEqual(savedPathAAtt?.status, 'aborted', '切片工作树已变化时不得将 att.status 改写为 aborted');
  const auditsPathA = readBlueprintRepairAudits(fPathA.current(), { dataDir: fPathA.dataDir, now: fPathA.nextNow() });
  const entryPathA = auditsPathA.S1.find((e) => e.attemptId === gPathA.attemptId);
  assert.ok(entryPathA);
  assert.notEqual(entryPathA.status, 'aborted', '路径 A 拦截后私密账本尾条须保持活动状态');

  // 6C-6: 路径 B（in_review 前篡改 attempts 跳过回填再借 confirm aborted 洗白拦截）：
  // 已有前序 att-impl，grantSliceRepair 产生 att-r1 -> 改码至 d1 -> 从 JSON 删掉 att-r1 后 advance in_review 推进私密检查点至 d1 ->
  // 放回 reserved 且 snapshotAfter='' 的 att-r1 再调 confirm aborted -> 须被 STALE_ATTEMPT 拒拦且私密账本 att-r1 保持活动
  const fPathB = createStallFixture(t);
  const pathBFile = 'src/path-b.mjs';
  fPathB.write('eng', pathBFile, 'export const pb = 0;\n');
  const bpPathBInit = JSON.parse(readFileSync(fPathB.blueprintPath, 'utf8'));
  bpPathBInit.runtime.attempts.push({
    attemptId: 'att-impl-path-b',
    sliceId: 'S1',
    phaseId: 'P1',
    mode: 'implement',
    status: 'confirmed',
    memberName: 'eng',
    requestedAt: fPathB.nextNow()
  });
  writeFileSync(fPathB.blueprintPath, JSON.stringify(bpPathBInit, null, 2), 'utf8');
  fPathB.advance('in_review');
  const d0PathB = fPathB.current().runtime.sliceEvidence.S1.outputDigest;

  const gPathBR1 = grantSliceRepair({
    ...fPathB.opts(),
    sliceId: 'S1',
    memberName: 'fix-pb-1',
    reason: '路径 B 真实返修',
    model: roles.l1Core
  });
  assert.equal(gPathBR1.ok, true, gPathBR1.message);
  fPathB.write('fix-pb-1', pathBFile, 'export const pb = 1;\n');

  const bpPathBRemoveR1 = JSON.parse(readFileSync(fPathB.blueprintPath, 'utf8'));
  const savedAttR1 = bpPathBRemoveR1.runtime.attempts.find((a) => a.attemptId === gPathBR1.attemptId);
  assert.ok(savedAttR1);
  bpPathBRemoveR1.runtime.attempts = bpPathBRemoveR1.runtime.attempts.filter((a) => a.attemptId !== gPathBR1.attemptId);
  writeFileSync(fPathB.blueprintPath, JSON.stringify(bpPathBRemoveR1, null, 2), 'utf8');

  fPathB.advance('in_review');
  const d1PathB = fPathB.current().runtime.sliceEvidence.S1.outputDigest;
  assert.notEqual(d1PathB, d0PathB);
  const auditsPathBBeforeReinsert = readBlueprintRepairAudits(fPathB.current(), { dataDir: fPathB.dataDir, now: fPathB.nextNow() });
  const entryR1Before = auditsPathBBeforeReinsert.S1.find((e) => e.attemptId === gPathBR1.attemptId);
  assert.ok(entryR1Before);
  assert.equal(entryR1Before.snapshotAfter, '', '删除 att-r1 后 advance in_review 跳过回填，私密账本 snapshotAfter 仍为空');

  const bpPathBReinsert = JSON.parse(readFileSync(fPathB.blueprintPath, 'utf8'));
  bpPathBReinsert.runtime.attempts.push({
    ...savedAttR1,
    status: 'reserved',
    snapshotAfter: ''
  });
  writeFileSync(fPathB.blueprintPath, JSON.stringify(bpPathBReinsert, null, 2), 'utf8');

  const pathBAbortRes = confirmBlueprintAttempt({
    ...fPathB.opts(),
    attemptId: gPathBR1.attemptId,
    status: 'aborted',
    reason: '检查点推进至 d1 后借空 snapshotAfter 企图洗白 att-r1'
  });
  assert.equal(pathBAbortRes.ok, false);
  assert.equal(pathBAbortRes.code, 'STALE_ATTEMPT');
  const auditsPathBAfter = readBlueprintRepairAudits(fPathB.current(), { dataDir: fPathB.dataDir, now: fPathB.nextNow() });
  const entryR1After = auditsPathBAfter.S1.find((e) => e.attemptId === gPathBR1.attemptId);
  assert.ok(entryR1After);
  assert.notEqual(entryR1After.status, 'aborted', '路径 B 拦截后私密账本 att-r1 须保持活动不被洗白');
});

test('7) grantSliceRepair(build) 的 buildSinceAt 须跨全部返修类型取最新历史时间下界，不误采信跨审查返修前的陈旧测试失败观测', (t) => {
  const f = createStallFixture(t);
  const file = 'src/build-since.mjs';
  f.write('eng', file, 'export const bs = 0;\n');
  f.advance('in_review');

  // t1: 写入测试失败观测
  f.failCommand('eng', 'node --test test/stale-suite.test.mjs');
  recordTestFailureObservation(f.workspaceRoot, f.dataDir, {
    command: 'node --test test/stale-suite.test.mjs',
    failedCount: 4,
    totalCount: 10,
    exitCode: 1,
    narrowScreen: false,
    at: f.nextNow()
  }, { now: f.nextNow() });

  // t2: 经 review 返修写入私密账本并改码交回（期间无 build 返修记录）
  f.reviewReport('rev-bs-1', [file], 'FAIL 0/1/0', '发现 1 个 Major 边界逻辑问题。');
  const gRev = grantSliceRepair({
    ...f.opts(),
    sliceId: 'S1',
    memberName: 'fix-bs-rev',
    reason: '先按审查意见修复逻辑',
    repairKind: 'review',
    model: roles.l1Core
  });
  assert.equal(gRev.ok, true, gRev.message);
  f.write('fix-bs-rev', file, 'export const bs = 1;\n');
  f.advance('in_review');

  // t3: 遭遇非测试编译失败并触发 build 返修（期间无新测试失败观测写入）
  f.failCommand('fix-bs-rev', 'npm run build');
  const gBuild = grantSliceRepair({
    ...f.opts(),
    sliceId: 'S1',
    memberName: 'fix-bs-build',
    reason: '修复非测试编译失败',
    repairKind: 'build',
    model: roles.l1Core
  });
  assert.equal(gBuild.ok, true, gBuild.message);

  const audits = readBlueprintRepairAudits(f.current(), { dataDir: f.dataDir, now: f.nextNow() });
  assert.equal(audits.S1.length, 2);
  const buildEntry = audits.S1[1];
  assert.equal(buildEntry.attemptId, gBuild.attemptId);
  assert.equal(buildEntry.repairKind, 'build');
  assert.equal(buildEntry.build.failedCount, null, '跨审查返修后的 build 返修不得误采信 t1 陈旧测试失败观测');
  assert.equal(buildEntry.build.totalCount, null);
  assert.equal(buildEntry.build.cmdHash, '');
  assert.equal(buildEntry.build.narrowScreen, false);
});
