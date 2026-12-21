import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';
import {
  advanceBlueprintStage,
  checkWriteScopesConflict,
  computeBlueprintHash,
  grantSliceRepair,
  initBlueprint,
  matchPathToScopes,
  readBlueprint,
  reassignBlueprintSlice,
  reviseBlueprint,
  sanitizeBlueprint,
  setBlueprintPaused,
  validateBlueprint
} from '../src/core/blueprint.mjs';
import { evaluateBlueprintSchedule } from '../src/core/blueprint-graph.mjs';
import { evaluateBlueprintEvidence, evaluateSliceEvidence } from '../src/core/blueprint-evidence.mjs';
import { describeReview, reviewCandidate, sliceNeedsFinal } from '../src/core/engineering-review.mjs';
import { engineeringReport } from '../src/core/engineering-brief.mjs';
import { verificationConflict } from '../src/core/verification-policy.mjs';
import { handlePreInvocation } from '../src/modules/quota-guard/pre-invocation.mjs';
import { handlePreToolUse } from '../src/modules/quota-guard/pre-tool-use.mjs';
import { DEFAULT_SETTINGS } from '../src/core/settings.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const roles = DEFAULT_SETTINGS.modules.quotaGuard.modelRouting.roles;

function makeIsolatedEnv(t, prefix = 'tg-v15-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspaceRoot = join(dir, 'work');
  const appDataDir = join(dir, 'ag');
  const dataDir = join(dir, 'data');
  for (const p of [join(workspaceRoot, 'src'), appDataDir, dataDir]) mkdirSync(p, { recursive: true });
  return { dir, workspaceRoot, appDataDir, dataDir };
}

function makeBaseV3Blueprint({ workspaceRoot, orchestration = 'swarm', slices, review = {} }) {
  return {
    version: 3,
    acceptanceVersion: 1,
    kind: 'engineering',
    goal: '测试 v1.5.0 编排收敛升级',
    workspaceRoot,
    orchestration,
    envCheck: { checked: true, available: ['node'], gaps: [] },
    phases: [{
      id: 'P1',
      title: '阶段 1',
      stages: {
        freeze: { sharedFiles: [], contracts: [] },
        build: { waves: [{ id: 'W1', slices }] },
        review: {
          strategy: 'orthogonal',
          invariants: ['核心不变量不可破坏'],
          requireCleanFinalAudit: true,
          finalAuditScope: 'phase_only',
          ...review
        },
        verify: { mode: 'live', entryPoints: ['npm test'], scenarios: ['主流程通过'] },
        land: { regressionCmd: 'npm test' }
      }
    }]
  };
}

test('owner 24 字符上限、coordinator-* 保留名、大小写告警与 subagent 豁免', (t) => {
  const { workspaceRoot } = makeIsolatedEnv(t, 'tg-v15-owner-');

  // 25 字符 swarm owner 直接体检拒绝
  const bpTooLong = makeBaseV3Blueprint({
    workspaceRoot,
    slices: [{
      id: 'S1', title: '超长成员名', owner: 'dt-cutover-quality-master', tier: 'L1',
      writeScopes: ['src/a.js'], dependsOn: [], requires: [], verifyCmd: 'npm test'
    }]
  });
  const resLong = validateBlueprint(bpTooLong);
  assert.equal(resLong.ok, false);
  assert.ok(resLong.errors.some(e => e.includes('24') && e.includes('dt-cutover-quality-master')));

  // coordinator-1 / swarm-monitor / audit-1 保留与冲突角色名均拒绝
  for (const badOwner of ['coordinator-1', 'swarm-monitor', 'swarm_narrator', 'audit-1', 'recheck_2', 'reviewer1']) {
    const bpBad = makeBaseV3Blueprint({
      workspaceRoot,
      slices: [{
        id: 'S1', title: '保留名', owner: badOwner, tier: 'L1',
        writeScopes: ['src/a.js'], dependsOn: [], requires: [], verifyCmd: 'npm test'
      }]
    });
    assert.equal(validateBlueprint(bpBad).ok, false, `should reject reserved/review owner: ${badOwner}`);
  }

  // 大写字母在 swarm 下报 warning 不阻断
  const bpUpper = makeBaseV3Blueprint({
    workspaceRoot,
    slices: [{
      id: 'S1', title: '大写名', owner: 'Worker-A', tier: 'L1',
      writeScopes: ['src/a.js'], dependsOn: [], requires: [], verifyCmd: 'npm test'
    }]
  });
  const resUpper = validateBlueprint(bpUpper);
  assert.equal(resUpper.ok, true);
  assert.ok(resUpper.warnings.some(w => w.includes('全小写')));

  // subagent 模式允许更长中文/自由 Role
  const bpSub = makeBaseV3Blueprint({
    workspaceRoot,
    orchestration: 'subagent',
    slices: [{
      id: 'S1', title: '子代理角色', owner: 'Quality & MasterData Cutover Engineer', tier: 'L1',
      writeScopes: ['src/a.js'], dependsOn: [], requires: [], verifyCmd: 'npm test'
    }]
  });
  assert.equal(validateBlueprint(bpSub).ok, true);
});

test('verifyResources 释放互斥切片并行编码、构测资源放 resources 报 warning 且与后台验证互斥', (t) => {
  const { workspaceRoot } = makeIsolatedEnv(t, 'tg-v15-vres-');

  // 1) verifyResources 允许两片并行进入 ready & batch
  const bpParallel = makeBaseV3Blueprint({
    workspaceRoot,
    slices: [
      {
        id: 'S1', title: '模块A', owner: 'cutover-a', tier: 'L1',
        writeScopes: ['src/a/**'], dependsOn: [], requires: [],
        resources: [], verifyResources: ['dotnet:dt-server'], verifyCmd: 'dotnet test A'
      },
      {
        id: 'S2', title: '模块B', owner: 'cutover-b', tier: 'L1',
        writeScopes: ['src/b/**'], dependsOn: [], requires: [],
        resources: [], verifyResources: ['dotnet:dt-server'], verifyCmd: 'dotnet test B'
      }
    ]
  });
  const valParallel = validateBlueprint(bpParallel);
  assert.equal(valParallel.ok, true, JSON.stringify(valParallel.errors));
  assert.equal(valParallel.warnings.some(w => w.includes('强行串行')), false);
  const sch = evaluateBlueprintSchedule(
    { ...bpParallel, status: 'ready', runtime: { attempts: [], activeResources: {}, sliceEvidence: {}, phaseEvidence: {}, contracts: {} } },
    { checkWriteScopesConflict }
  );
  assert.deepEqual(sch.batch.map(s => s.id).sort(), ['S1', 'S2']);

  // 2) verificationConflict 覆盖 bound slice 的 verifyResources（spec.resources 故意为空避免假阳性）
  const bpWithVer = {
    ...bpParallel,
    verification: [{
      command: 'dotnet test A', level: 'L2', isolated: true, expectedTests: 10,
      reads: ['src/a/**'], resources: [], environmentFiles: ['package.json']
    }]
  };
  const conflict = verificationConflict(
    bpWithVer,
    new Set(['dotnet test A']),
    { verifyCmd: 'dotnet test B', writeScopes: ['src/b/**'], resources: [], verifyResources: ['dotnet:dt-server'] },
    checkWriteScopesConflict
  );
  assert.ok(conflict.includes('资源'));

  // 2b) 同一切片把同一资源同时放进 resources 和 verifyResources 产生告警
  const bpDupRes = makeBaseV3Blueprint({
    workspaceRoot,
    slices: [{
      id: 'S1', title: '重复资源', owner: 'cutover-dup', tier: 'L1',
      writeScopes: ['src/a/**'], dependsOn: [], requires: [],
      resources: ['dotnet:dt-server'], verifyResources: ['dotnet:dt-server'], verifyCmd: 'dotnet test A'
    }]
  });
  assert.ok(validateBlueprint(bpDupRes).warnings.some(w => w.includes('同时声明在 resources 与 verifyResources')));

  // 3) 若两互斥切片误把 dotnet:* 写进 resources，validate 给出迁移至 verifyResources 告警
  const bpSerial = makeBaseV3Blueprint({
    workspaceRoot,
    slices: [
      {
        id: 'S1', title: '模块A', owner: 'cutover-a', tier: 'L1',
        writeScopes: ['src/a/**'], dependsOn: [], requires: [],
        resources: ['dotnet:dt-server'], verifyCmd: 'dotnet test A'
      },
      {
        id: 'S2', title: '模块B', owner: 'cutover-b', tier: 'L1',
        writeScopes: ['src/b/**'], dependsOn: [], requires: [],
        resources: ['dotnet:dt-server'], verifyCmd: 'dotnet test B'
      }
    ]
  });
  const valSerial = validateBlueprint(bpSerial);
  assert.equal(valSerial.ok, true);
  assert.ok(valSerial.warnings.some(w => w.includes('verifyResources')));
});

test('胖切片真实文件数展开告警、纯编译 verifyCmd 告警与高危 single 策略告警', (t) => {
  const { workspaceRoot } = makeIsolatedEnv(t, 'tg-v15-warn-');
  const modDir = join(workspaceRoot, 'src', 'huge');
  mkdirSync(modDir, { recursive: true });
  for (let i = 1; i <= 15; i += 1) {
    writeFileSync(join(modDir, `file-${i}.cs`), `// file ${i}\n`);
  }

  const bp = makeBaseV3Blueprint({
    workspaceRoot,
    review: { strategy: 'single', requireCleanFinalAudit: true },
    slices: [{
      id: 'S1', title: '巨型模块切换', owner: 'cutover-huge', tier: 'L1',
      writeScopes: ['src/huge/**'], dependsOn: [], requires: [],
      verifyCmd: 'dotnet build tools/Server.csproj -c Release'
    }]
  });
  const res = validateBlueprint(bp);
  assert.equal(res.ok, true);
  assert.ok(res.warnings.some(w => w.includes('实际覆盖 15 个现有文件')), JSON.stringify(res.warnings));
  assert.ok(res.warnings.some(w => w.includes('仅执行编译/类型检查')), JSON.stringify(res.warnings));
  // 段内通配（file-*.cs）也能准确展开并告警；非法配置字段不再静默吞掉
  const bpIntra = makeBaseV3Blueprint({
    workspaceRoot,
    review: { strategy: 'orthognal', finalAuditScope: 'phaseOnly', maxRepairRounds: 0 },
    slices: [{
      id: 'S1', title: '段内通配', owner: 'cutover-glob', tier: 'L1',
      writeScopes: ['src/huge/file-*.cs'], dependsOn: [], requires: [],
      verifyCmd: 'dotnet test Foo.Tests'
    }]
  });
  const resIntra = validateBlueprint(bpIntra);
  assert.equal(resIntra.ok, false);
  assert.ok(resIntra.warnings.some(w => w.includes('实际覆盖 15 个现有文件')), JSON.stringify(resIntra.warnings));
  assert.ok(resIntra.warnings.some(w => w.includes('不被识别')), JSON.stringify(resIntra.warnings));
  assert.ok(resIntra.errors.some(e => e.includes('finalAuditScope 非法')), JSON.stringify(resIntra.errors));
  assert.ok(resIntra.errors.some(e => e.includes('maxRepairRounds 须为 1–20')), JSON.stringify(resIntra.errors));
});

test('finalAuditScope=phase_only 解耦切片重复终审且释放 >500 行增量复核，同时不削弱阶段级终审与 orthogonal 双人核验', () => {
  const slice = { id: 'S1', owner: 'eng', tier: 'L1', requires: [], dependsOn: [], verifyCmd: '' };
  const phase = {
    id: 'P1',
    stages: {
      freeze: { status: 'completed', contracts: [], sharedFiles: [] },
      review: { strategy: 'orthogonal', requireCleanFinalAudit: true, finalAuditScope: 'phase_only', invariants: ['不变量'] },
      build: { waves: [{ slices: [slice] }] }
    }
  };
  const bp = { version: 3, orchestration: 'swarm', approvalHash: 'abc', phases: [phase], runtime: { contracts: {} } };
  const snap600 = {
    ok: true, scopedDigest: 'c'.repeat(64), scopedFiles: ['src/a.js', 'src/b.js'],
    lineCounts: { 'src/a.js': 400, 'src/b.js': 250 },
    review: { context: 'd'.repeat(64), complete: true, dependencies: [], versions: { 'src/a.js': 'a'.repeat(64), 'src/b.js': 'b'.repeat(64) } }
  };

  // phase_only 下：>500 行且 repairs < 2 的普通切片不重复叠终审，且允许生成增量复核候选
  assert.equal(sliceNeedsFinal(phase, snap600, { digest: snap600.scopedDigest, repairs: 0 }, slice), false);
  assert.equal(sliceNeedsFinal(phase, snap600, { digest: snap600.scopedDigest, repairs: 1 }, slice), false);
  assert.ok(reviewCandidate(bp, phase, slice, snap600, { digest: snap600.scopedDigest, repairs: 1 }));

  // phase_only 下：切片级仅显式标注 slice.requireFinalAudit 才叠加切片终审（不再因 repairs >= 2 叠加三重终审）；
  // 默认 slice_and_phase 下同样尊重 slice.requireFinalAudit 与 repairs >= 2
  assert.equal(sliceNeedsFinal(phase, snap600, { digest: snap600.scopedDigest, repairs: 0 }, { ...slice, requireFinalAudit: true }), true);
  assert.equal(sliceNeedsFinal(phase, snap600, { digest: snap600.scopedDigest, repairs: 2 }, slice), false);
  const defaultPhaseSmall = {
    id: 'P1',
    stages: { review: { strategy: 'single', requireCleanFinalAudit: false } }
  };
  const smallSnap = { ok: true, scopedDigest: 'c'.repeat(64), scopedFiles: ['src/a.js'], lineCounts: { 'src/a.js': 20 } };
  assert.equal(sliceNeedsFinal(defaultPhaseSmall, smallSnap, { digest: smallSnap.scopedDigest, repairs: 0 }, slice), false);
  assert.equal(sliceNeedsFinal(defaultPhaseSmall, smallSnap, { digest: smallSnap.scopedDigest, repairs: 2 }, slice), true);
  assert.equal(sliceNeedsFinal(defaultPhaseSmall, smallSnap, { digest: smallSnap.scopedDigest, repairs: 0 }, { ...slice, requireFinalAudit: true }), true);

  // describeReview 输出正交并行建议
  const desc = describeReview(phase, slice, snap600, { digest: snap600.scopedDigest, repairs: 0 }, null);
  assert.equal(desc.item.strategy, 'orthogonal');
  assert.ok(desc.line.includes('正交视角'));

  // orthogonal 策略在 evaluateSliceEvidence 中强制要求至少 2 名独立审查员
  const authorId = 'a'.repeat(64);
  const rev1Id = 'b'.repeat(64);
  const rev2Id = 'c'.repeat(64);
  const makeRev = (id, name, at) => ({
    id, name, parent: 'root', idle: true, models: ['review'], tools: ['read_file', 'post_message'],
    receipts: [
      { name: 'read_file', path: 'src/a.js', range: [1, 2, 2], passed: true, at },
      { name: 'post_message', report: 'TG-REVIEW x PASS 0/0/0\n已完整核验安全边界与状态机逻辑。', passed: true, at: at + 1 }
    ]
  });
  const baseArgs = {
    slice, phase, root: 'root', match: () => true,
    roles: { l1Core: 'l1', l2Worker: 'l2', codeReviewer: 'review', fixer: 'l1' },
    snapshot: { ok: true, files: ['src/a.js'], digest: 'x' },
    checkpoint: { digest: 'x', at: 1 },
    requireFinal: false
  };
  const oneRev = evaluateSliceEvidence({
    ...baseArgs,
    members: [
      { id: authorId, name: 'eng', parent: 'root', idle: true, models: ['l1'], tools: ['write_file'], receipts: [{ name: 'write_file', passed: true, path: 'src/a.js' }] },
      makeRev(rev1Id, 'reviewer-1', 2)
    ]
  });
  assert.equal(oneRev.ok, false);

  const twoRev = evaluateSliceEvidence({
    ...baseArgs,
    members: [
      { id: authorId, name: 'eng', parent: 'root', idle: true, models: ['l1'], tools: ['write_file'], receipts: [{ name: 'write_file', passed: true, path: 'src/a.js' }] },
      makeRev(rev1Id, 'reviewer-1', 2),
      makeRev(rev2Id, 'reviewer-2', 4)
    ]
  });
  assert.equal(twoRev.ok, true, twoRev.message);

  // 阶段级 evaluateBlueprintEvidence 在 phase_only 下仍严格要求阶段终审（缺 final-N 必拒）
  const phaseNoFinal = evaluateBlueprintEvidence({
    phase: {
      ...phase,
      stages: {
        ...phase.stages,
        verify: { mode: 'live', visualCheck: false },
        land: { regressionCmd: 'npm test' }
      }
    },
    members: [
      { id: authorId, name: 'eng', parent: 'root', idle: true, models: ['l1'], tools: ['write_file'], receipts: [{ name: 'write_file', passed: true, path: 'src/a.js' }] },
      makeRev(rev1Id, 'reviewer-1', 2),
      makeRev(rev2Id, 'reviewer-2', 4)
    ],
    root: 'root', match: () => true,
    roles: { l1Core: 'l1', l2Worker: 'l2', codeReviewer: 'review', fixer: 'l1' },
    snapshot: { ok: true, files: ['src/a.js'], digest: 'x', lineCount: 10 },
    checkpoint: { digest: 'x', at: 1, repairs: 0 },
    stage: 'review'
  });
  assert.equal(phaseNoFinal.ok, false);
  assert.ok(phaseNoFinal.message.includes('终审'));
});

test('返修熔断器：同切片累计达 3 轮阻断盲目叠补丁，传入 --design-reviewed 后放行并落盘记录', (t) => {
  const { workspaceRoot, appDataDir, dataDir } = makeIsolatedEnv(t, 'tg-v15-fuse-');
  let now = Date.now() - 10_000;
  const opts = () => ({ workspaceRoot, appDataDir, dataDir, conversationId: 'root', now: ++now, match: matchPathToScopes });
  createBlueprintProof(opts());
  writeFileSync(join(workspaceRoot, 'src', 'a.js'), 'export const a = 0;\n');

  const init = initBlueprint(makeBaseV3Blueprint({
    workspaceRoot,
    review: { maxRepairRounds: 3 },
    slices: [{
      id: 'S1', title: '核心权限', owner: 'eng-1', tier: 'L1',
      writeScopes: ['src/a.js'], dependsOn: [], requires: [], verifyCmd: 'npm test'
    }]
  }), opts());
  assert.ok(init.ok, JSON.stringify(init.validation));

  const log = id => join(appDataDir, 'brain', id, '.system_generated', 'logs');
  const writeAndHandBack = (memberName, content) => {
    const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
    try {
      db.prepare(`INSERT OR IGNORE INTO conversation_summaries
        SELECT ?, ?, 'root', 1, 'CASCADE_RUN_STATUS_IDLE', last_modified_time, project_id, workspace_uris FROM conversation_summaries WHERE conversation_id='root'`).run(memberName, memberName);
    } finally { db.close(); }
    writeFileSync(join(workspaceRoot, 'src', 'a.js'), content);
    mkdirSync(log(memberName), { recursive: true });
    const rows = [
      { type: 'PLANNER_RESPONSE', created_at: new Date(++now).toISOString(), model: roles.l1Core, tool_calls: [{ name: 'write_file', args: { Path: join(workspaceRoot, 'src', 'a.js') } }] },
      { type: 'GENERIC', created_at: new Date(++now).toISOString(), status: 'DONE', content: 'Wrote file.' }
    ];
    appendFileSync(join(log(memberName), 'transcript_full.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const adv = advanceBlueprintStage({ ...opts(), sliceId: 'S1', status: 'in_review' });
    assert.ok(adv.ok, adv.message);
  };

  writeAndHandBack('eng-1', 'export const a = 1;\n');

  // 超长成员名被 grantSliceRepair 前置拦截
  const badMember = grantSliceRepair({ ...opts(), sliceId: 'S1', memberName: 'fixer-with-extremely-long-name-25', reason: '修补', model: roles.l1Core });
  assert.equal(badMember.ok, false);
  assert.equal(badMember.code, 'INVALID_REPAIR_MEMBER');

  // 第 1、2、3 轮正常授修放行（包括 reviewer-1 转修）
  for (const [idx, fixer] of [[1, 'reviewer-1'], [2, 'fixer-2'], [3, 'fixer-3']]) {
    const g = grantSliceRepair({ ...opts(), sliceId: 'S1', memberName: fixer, reason: `第${idx}轮客观缺陷`, model: roles.l1Core });
    assert.ok(g.ok, g.message);
    writeAndHandBack(fixer, `export const a = ${idx + 1};\n`);
  }

  // 检查 engineeringReport 输出熔断提醒
  const bpAt3 = readBlueprint(init.blueprintPath);
  const sch = evaluateBlueprintSchedule(bpAt3, { checkWriteScopesConflict });
  const rep = engineeringReport(bpAt3, sch);
  assert.ok(rep.lines.some(l => l.includes('返修熔断提醒') && l.includes('S1')));

  // 第 4 轮未传 designReviewed -> 触发熔断
  const blocked = grantSliceRepair({ ...opts(), sliceId: 'S1', memberName: 'fixer-4', reason: '第4轮补丁', model: roles.l1Core });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'REPAIR_CIRCUIT_BREAKER');
  assert.equal(blocked.needsDecision, true);

  // 传太短的 designReviewed 仍拦截
  const tooShort = grantSliceRepair({ ...opts(), sliceId: 'S1', memberName: 'fixer-4', reason: '第4轮补丁', designReviewed: '已看', model: roles.l1Core });
  assert.equal(tooShort.ok, false);
  assert.equal(tooShort.code, 'REPAIR_CIRCUIT_BREAKER');

  // 传入完整架构收敛说明后放行，且记录 designReviewNote
  const allowed = grantSliceRepair({
    ...opts(), sliceId: 'S1', memberName: 'fixer-4', reason: '按收敛规格收口',
    designReviewed: '已冻结三层权限裁决不变量，消除自动差量DENY并收口为单一路径',
    model: roles.l1Core
  });
  assert.ok(allowed.ok, allowed.message);
  const updated = readBlueprint(init.blueprintPath);
  const lastAtt = updated.runtime.attempts.at(-1);
  assert.ok(lastAtt.designReviewNote.includes('已冻结三层权限裁决不变量'));
});

test('暂停与交棒退役态看门狗彻底休眠：拦截 schedule 定时续定与 [stall]，活跃态与非看门狗放行', (t) => {
  const { workspaceRoot, appDataDir, dataDir } = makeIsolatedEnv(t, 'tg-v15-mon-');
  let now = Date.now() - 5000;
  const opts = () => ({ workspaceRoot, appDataDir, dataDir, conversationId: 'root', now: ++now });
  createBlueprintProof({ ...opts(), match: matchPathToScopes });

  const init = initBlueprint(makeBaseV3Blueprint({
    workspaceRoot,
    slices: [{
      id: 'S1', title: '任务1', owner: 'eng-1', tier: 'L1',
      writeScopes: ['src/a.js'], dependsOn: [], requires: [], verifyCmd: 'npm test'
    }]
  }), opts());
  assert.ok(init.ok);

  // 在宿主库注册 monitor 子会话与普通 eng-1 子会话
  const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  try {
    db.prepare(`INSERT OR IGNORE INTO conversation_summaries
      SELECT 'mon-1', 'monitor', 'root', 1, 'CASCADE_RUN_STATUS_RUNNING', last_modified_time, project_id, workspace_uris FROM conversation_summaries WHERE conversation_id='root'`).run();
    db.prepare(`INSERT OR IGNORE INTO conversation_summaries
      SELECT 'eng-conv', 'eng-1', 'root', 1, 'CASCADE_RUN_STATUS_RUNNING', last_modified_time, project_id, workspace_uris FROM conversation_summaries WHERE conversation_id='root'`).run();
  } finally { db.close(); }

  const hookCtx = { dataDir, appDataDir, now: ++now, settings: DEFAULT_SETTINGS };
  const monSchedPayload = {
    conversationId: 'mon-1',
    cwd: workspaceRoot,
    workspacePaths: [workspaceRoot],
    toolCall: { name: 'schedule', args: { DurationSeconds: 300, Prompt: 'check swarm' } }
  };

  // 1) 活跃态：monitor 正常允许 schedule
  assert.equal(handlePreToolUse(monSchedPayload, hookCtx)?.decision, undefined);

  // 2) 暂停态：拦截 monitor 的 schedule 与 [stall]，放行非 [stall] 普通消息，PreInvocation 提示取消定时器，非 monitor 放行
  const pausedRes = setBlueprintPaused({ ...opts(), paused: true });
  assert.ok(pausedRes.ok);

  const preInv = handlePreInvocation({ conversationId: 'mon-1', cwd: workspaceRoot, workspacePaths: [workspaceRoot], invocationNum: 1 }, { ...hookCtx, now: ++now });
  const injected = JSON.stringify(preInv);
  assert.ok(injected.includes('schedule') && injected.includes('定时器'));

  const deniedSched = handlePreToolUse(monSchedPayload, { ...hookCtx, now: ++now });
  assert.equal(deniedSched.decision, 'deny');
  assert.ok(deniedSched.reason.includes('schedule'));

  const deniedPausedStall = handlePreToolUse({
    conversationId: 'mon-1', cwd: workspaceRoot, workspacePaths: [workspaceRoot],
    toolCall: { name: 'post_message', args: { text: '@coordinator [stall] paused check' } }
  }, { ...hookCtx, now: ++now });
  assert.equal(deniedPausedStall.decision, 'deny');

  const allowedPausedDone = handlePreToolUse({
    conversationId: 'mon-1', cwd: workspaceRoot, workspacePaths: [workspaceRoot],
    toolCall: { name: 'post_message', args: { text: '[done] 已收到暂停通知' } }
  }, { ...hookCtx, now: ++now });
  assert.equal(allowedPausedDone?.decision, undefined);

  const engAllowed = handlePreToolUse({ ...monSchedPayload, conversationId: 'eng-conv' }, { ...hookCtx, now: ++now });
  assert.equal(engAllowed?.decision, undefined);

  // 3) 恢复后放行
  assert.ok(setBlueprintPaused({ ...opts(), paused: false }).ok);
  assert.equal(handlePreToolUse(monSchedPayload, { ...hookCtx, now: ++now })?.decision, undefined);

  // 4) 交棒退役 + 新根暂停双态叠加：旧根 monitor 须按 retired（而非 paused）拦截
  const bp = readBlueprint(init.blueprintPath);
  bp.paused = true;
  bp.activeConversationId = 'root-2';
  bp.runtime.previousRoots = ['root'];
  writeFileSync(init.blueprintPath, JSON.stringify(bp, null, 2));

  const retiredSched = handlePreToolUse(monSchedPayload, { ...hookCtx, now: ++now });
  assert.equal(retiredSched.decision, 'deny');
  assert.ok(retiredSched.reason.includes('交棒'), retiredSched.reason);

  const retiredStall = handlePreToolUse({
    conversationId: 'mon-1',
    cwd: workspaceRoot,
    workspacePaths: [workspaceRoot],
    toolCall: { name: 'post_message', args: { text: '@coordinator [stall] waiting' } }
  }, { ...hookCtx, now: ++now });
  assert.equal(retiredStall.decision, 'deny');

  // 5) 同工作区重建全新蓝图 bp-2（清空 previousRoots）：旧根绑定 engineeringId !== bp-2.id，旧根孤儿 monitor 仍被拦截
  bp.id = 'bp-new-rebuilt';
  bp.paused = false;
  bp.status = 'executing';
  bp.runtime.previousRoots = [];
  writeFileSync(init.blueprintPath, JSON.stringify(bp, null, 2));
  const orphanSched = handlePreToolUse(monSchedPayload, { ...hookCtx, now: ++now });
  assert.equal(orphanSched.decision, 'deny');
  assert.ok(orphanSched.reason.includes('交棒'));

  // 6) 核验 hooks.json 真实 matcher 覆盖 post_message 与 schedule（且不拦截 read_file）
  const hooksJson = JSON.parse(readFileSync(join(REPO_ROOT, 'hooks.json'), 'utf8'));
  const matcherRe = new RegExp(hooksJson.tiangong.PreToolUse[0].matcher);
  assert.equal(matcherRe.test('post_message'), true);
  assert.equal(matcherRe.test('schedule'), true);
  assert.equal(matcherRe.test('read_file'), false);
});

test('reviseBlueprint、reassignBlueprintSlice 与默认字段哈希兼容及 CLI --design-reviewed 缺失值退出码 2', (t) => {
  const { workspaceRoot, appDataDir, dataDir } = makeIsolatedEnv(t, 'tg-v15-rev-');
  let now = Date.now() - 5000;
  const opts = () => ({ workspaceRoot, appDataDir, dataDir, conversationId: 'root', now: ++now, match: matchPathToScopes });
  createBlueprintProof(opts());

  // 1) 哈希向后兼容：显式写默认 finalAuditScope: slice_and_phase / maxRepairRounds: 3 与省略完全一致
  const rawOmitted = makeBaseV3Blueprint({
    workspaceRoot,
    review: { finalAuditScope: undefined, maxRepairRounds: undefined },
    slices: [{ id: 'S1', title: '业务切模块', owner: 'cutover-old', tier: 'L1', writeScopes: ['src/a/**'], dependsOn: [], requires: [], verifyCmd: 'npm test' }]
  });
  const rawDefaults = makeBaseV3Blueprint({
    workspaceRoot,
    review: { finalAuditScope: 'slice_and_phase', maxRepairRounds: 3 },
    slices: [{ id: 'S1', title: '业务切模块', owner: 'cutover-old', tier: 'L1', writeScopes: ['src/a/**'], dependsOn: [], requires: [], verifyCmd: 'npm test' }]
  });
  assert.equal(computeBlueprintHash(sanitizeBlueprint(rawOmitted)), computeBlueprintHash(sanitizeBlueprint(rawDefaults)));

  const init = initBlueprint(makeBaseV3Blueprint({
    workspaceRoot,
    slices: [{
      id: 'S1', title: '业务切模块', owner: 'cutover-old', tier: 'L1',
      writeScopes: ['src/a/**'], dependsOn: [], requires: [], verifyCmd: 'npm test'
    }]
  }), opts());
  assert.ok(init.ok);
  const bp = readBlueprint(init.blueprintPath);

  // 2) dry-run 修订 owner + verifyResources 合法
  const dryOk = reviseBlueprint({
    ...opts(),
    dryRun: true,
    revision: {
      base: bp.approvalHash,
      reason: '缩短成员名并改用构测资源锁',
      changes: [{ sliceId: 'S1', owner: 'cutover-qm', verifyResources: ['dotnet:dt-server'] }]
    }
  });
  assert.ok(dryOk.ok, dryOk.message);
  assert.notEqual(dryOk.before, dryOk.after);

  // 3) dry-run 修订成超长 owner（>24 字符）被拒绝
  const dryBad = reviseBlueprint({
    ...opts(),
    dryRun: true,
    revision: {
      base: bp.approvalHash,
      reason: '尝试超长成员名',
      changes: [{ sliceId: 'S1', owner: 'dt-cutover-quality-master' }]
    }
  });
  assert.equal(dryBad.ok, false);
  assert.ok(dryBad.message.includes('24'));

  // 4) reassignBlueprintSlice 对超长/保留名返回精确错误码 INVALID_OWNER（不再吞成 HANDOVER_UNPROVEN）
  const badReassign = reassignBlueprintSlice({
    ...opts(),
    sliceId: 'S1',
    owner: 'dt-cutover-quality-master',
    reason: '超长成员名测试'
  });
  assert.equal(badReassign.ok, false);
  assert.equal(badReassign.code, 'INVALID_OWNER');

  // 合法新格式成员名（如 1eng / eng_1）不再被旧正则误报 ownerError
  const validFormatReassign = reassignBlueprintSlice({
    ...opts(),
    sliceId: 'S1',
    owner: '1eng_fix',
    reason: '测试数字开头与下划线'
  });
  assert.notEqual(validFormatReassign.code, 'BLUEPRINT_OWNER_MISMATCH');
  assert.notEqual(validFormatReassign.code, 'INVALID_OWNER');

  // 5) initBlueprint 清洗前保留原始 review 配置校验（拦截非法 finalAuditScope / maxRepairRounds / 布尔值，暴露非法 strategy 告警）
  const initBadScope = initBlueprint(makeBaseV3Blueprint({
    workspaceRoot,
    review: { finalAuditScope: 'phaseOnly' },
    slices: [{ id: 'S1', title: '业务切模块', owner: 'cutover-a', tier: 'L1', writeScopes: ['src/a/**'], dependsOn: [], requires: [], verifyCmd: 'npm test' }]
  }), { ...opts(), conversationId: 'root-bad-scope', blueprintPath: join(workspaceRoot, '.tiangong', 'bad-scope.json') });
  assert.equal(initBadScope.ok, false);
  assert.equal(initBadScope.code, 'VALIDATION_FAILED');
  assert.ok(initBadScope.validation.errors.some(e => e.includes('finalAuditScope')));

  const initBoolRounds = initBlueprint(makeBaseV3Blueprint({
    workspaceRoot,
    review: { maxRepairRounds: true },
    slices: [{ id: 'S1', title: '业务切模块', owner: 'cutover-b', tier: 'L1', writeScopes: ['src/a/**'], dependsOn: [], requires: [], verifyCmd: 'npm test' }]
  }), { ...opts(), conversationId: 'root-bad-bool', blueprintPath: join(workspaceRoot, '.tiangong', 'bad-bool.json') });
  assert.equal(initBoolRounds.ok, false);
  assert.equal(initBoolRounds.code, 'VALIDATION_FAILED');
  assert.ok(initBoolRounds.validation.errors.some(e => e.includes('maxRepairRounds')));

  const initTypoStrategy = initBlueprint(makeBaseV3Blueprint({
    workspaceRoot,
    review: { strategy: 'orthognal' },
    slices: [{ id: 'S1', title: '业务切模块', owner: 'cutover-c', tier: 'L1', writeScopes: ['src/a/**'], dependsOn: [], requires: [], verifyCmd: 'npm test' }]
  }), { ...opts(), conversationId: 'root-typo-strat', blueprintPath: join(workspaceRoot, '.tiangong', 'typo-strat.json') });
  assert.equal(initTypoStrategy.ok, true);
  assert.ok(initTypoStrategy.validation.warnings.some(w => w.includes('orthognal')));

  const rawWithNullPhase = makeBaseV3Blueprint({
    workspaceRoot,
    review: { finalAuditScope: 'phaseOnly', maxRepairRounds: true },
    slices: [{ id: 'S1', title: '业务切模块', owner: 'cutover-d', tier: 'L1', writeScopes: ['src/a/**'], dependsOn: [], requires: [], verifyCmd: 'npm test' }]
  });
  rawWithNullPhase.phases = [null, ...rawWithNullPhase.phases];
  const nullPhaseCheck = validateBlueprint(rawWithNullPhase);
  assert.equal(nullPhaseCheck.ok, false);
  assert.ok(nullPhaseCheck.errors.some(e => e.includes('finalAuditScope')));
  assert.ok(nullPhaseCheck.errors.some(e => e.includes('maxRepairRounds')));

  // 6) CLI --design-reviewed 漏值返回退出码 2（USAGE），不再静默吞为布尔值
  const cliBad = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'src/cli/blueprint-cli.mjs'), 'grant-repair', '--workspace', workspaceRoot, '--conversation', 'root', '--slice', 'S1', '--member', 'fix-1', '--reason', 'r', '--design-reviewed'],
    { encoding: 'utf8', env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: 'root', PLUGIN_DATA: dataDir, TIANGONG_DATA_DIR: dataDir } }
  );
  assert.equal(cliBad.status, 2, `missing --design-reviewed value should exit 2, got ${cliBad.status}: ${cliBad.stdout} ${cliBad.stderr}`);
});
