import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';
import {
  acknowledgeSliceWrites,
  advanceBlueprintStage,
  grantSliceRepair,
  initBlueprint,
  matchPathToScopes,
  readBlueprint,
  checkWriteScopesConflict
} from '../src/core/blueprint.mjs';
import {
  checkSliceDelivery,
  readIncrementalReview,
  sliceEvidenceKey
} from '../src/core/blueprint-evidence.mjs';
import { captureReviewDiffAnchors } from '../src/core/blueprint-snapshot.mjs';
import {
  findCoupledShards,
  isHighFanoutSharedFile,
  sliceNeedsFinal
} from '../src/core/engineering-review.mjs';
import { evaluateBlueprintSchedule } from '../src/core/blueprint-graph.mjs';
import { engineeringReport } from '../src/core/engineering-brief.mjs';
import {
  detectRelayStagnation,
  evaluateRelayReadiness,
  executeRelayHandoff,
  initRelayState,
  readRelayState,
  recordRelayHopLedger,
  writeRelayState
} from '../src/core/relay.mjs';
import { evaluateCoordinatorWriteLock } from '../src/modules/quota-guard/blueprint-guard.mjs';
import { evaluateRelayPreInvocation } from '../src/modules/quota-guard/relay-guard.mjs';
import { DEFAULT_SETTINGS, sanitizeSettings, saveSettings } from '../src/core/settings.mjs';
import { getStateKey } from '../src/core/state.mjs';

const roles = DEFAULT_SETTINGS.modules.quotaGuard.modelRouting.roles;

function createConvergenceFixture(t, {
  strategy = 'orthogonal',
  finalAuditScope = 'phase_only',
  tier = 'L1',
  maxRepairRounds = 3,
  hardRepairRounds = 5,
  preCommittedFiles = {},
  preDirtyFiles = {},
  extraSlices = []
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-conv-v18-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspaceRoot = join(dir, 'work');
  const appDataDir = join(dir, 'ag');
  const dataDir = join(dir, 'data');
  for (const p of [join(workspaceRoot, 'src'), appDataDir, dataDir]) mkdirSync(p, { recursive: true });
  saveSettings(sanitizeSettings({ modules: { quotaGuard: { modelRouting: { roles } } } }), { dataDir });

  let now = Date.now() - 20_000;
  const opts = () => ({ workspaceRoot, appDataDir, dataDir, conversationId: 'root', now: ++now, match: matchPathToScopes });
  createBlueprintProof(opts());
  const initRootLog = join(appDataDir, 'brain', 'root', '.system_generated', 'logs');
  mkdirSync(initRootLog, { recursive: true });
  appendFileSync(join(initRootLog, 'transcript_full.jsonl'), JSON.stringify({
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: new Date(++now).toISOString(),
    content: '<USER_REQUEST>\n启动收敛机制验证\n</USER_REQUEST>'
  }) + '\n');

  const put = (rel, text) => {
    const abs = join(workspaceRoot, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, text);
  };

  put('api.txt', 'v1\n');
  for (const [rel, text] of Object.entries(preCommittedFiles)) {
    put(rel, text);
  }
  execFileSync('git', ['-C', workspaceRoot, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', workspaceRoot, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', workspaceRoot, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', workspaceRoot, 'commit', '-m', 'add base files'], { stdio: 'ignore' });

  for (const [rel, text] of Object.entries(preDirtyFiles)) {
    put(rel, text);
  }

  const slices = [{
    id: 'S1',
    owner: 'eng',
    tier,
    title: '核心切片',
    writeScopes: extraSlices.length ? ['src/s1/**'] : ['src/**'],
    inputs: ['api.txt'],
    requires: [],
    dependsOn: [],
    verifyCmd: 'npm test'
  }, ...extraSlices];

  const init = initBlueprint({
    version: 3,
    kind: 'engineering',
    goal: '审查收敛机制验证',
    orchestration: 'swarm',
    envCheck: { checked: true },
    phases: [{
      id: 'P1',
      title: '收敛测试阶段',
      stages: {
        freeze: { contracts: [] },
        build: { waves: [{ id: 'W1', slices }] },
        review: { strategy, finalAuditScope, requireCleanFinalAudit: true, maxRepairRounds, hardRepairRounds, invariants: ['不变量'] },
        verify: { mode: 'live', entryPoints: ['npm test'] },
        land: { regressionCmd: 'npm test' }
      }
    }]
  }, opts());
  assert.ok(init.ok, JSON.stringify(init.validation));

  const current = () => readBlueprint(init.blueprintPath);
  const logDir = id => join(appDataDir, 'brain', id, '.system_generated', 'logs');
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
    appendFileSync(join(logDir(id), 'transcript_full.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  };
  const userInput = (text, id = 'root') => {
    if (id !== 'root') ensureDbMember(id, id);
    mkdirSync(logDir(id), { recursive: true });
    const row = {
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date(++now).toISOString(),
      content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`
    };
    appendFileSync(join(logDir(id), 'transcript_full.jsonl'), JSON.stringify(row) + '\n');
  };
  const write = (name, file, text, model = tier === 'L1' ? roles.l1Core : roles.l2Worker) => {
    put(file, text);
    receipt(name, 'write_file', { Path: join(workspaceRoot, file) }, 'Wrote file.', model, name);
  };
  const failCommand = (name, cmd = 'dotnet build', model = roles.l1Core) => {
    receipt(name, 'run_command', { CommandLine: cmd }, 'Command exited with code 1.\nerror CS0246', model, name, { exit_code: 1 });
  };
  const review = (name, files, { pass = true, range = '1-2 of 2', model = roles.codeReviewer, final = false, digest = current().runtime.sliceEvidence.S1.outputDigest, partial = false } = {}) => {
    for (const f of files) {
      const body = partial
        ? `Partial read of ${f}: lines 1-1`
        : `Showing lines ${range}\n1: ok\n2: end`;
      receipt(name, 'read_file', { Path: join(workspaceRoot, f), ...(partial ? { StartLine: 1, EndLine: 1 } : {}) }, body, model, name);
    }
    const header = pass ? `TG-REVIEW ${digest} PASS 0/0/0` : `TG-REVIEW ${digest} FAIL 0/1/0`;
    const body = `${header}\n${final ? 'TG-FINAL\n' : ''}审查依据：已核验目标文件与上下文调用。`;
    receipt(name, 'post_message', { text: body }, 'Posted message.', model, name);
  };
  const verify = () => receipt('root', 'run_command', { CommandLine: 'npm test' }, 'Command exited with code 0.');
  const step = (status, sliceId = 'S1') => advanceBlueprintStage({ ...opts(), sliceId, status });
  const advance = (status, sliceId = 'S1') => {
    const r = step(status, sliceId);
    assert.ok(r.ok, r.message);
    return r;
  };
  const preflight = (sliceId = 'S1') => {
    const bp = current();
    const phase = bp.phases[0];
    const slice = phase.stages.build.waves[0].slices.find(s => s.id === sliceId);
    return checkSliceDelivery(bp, phase, slice, 'preflight', opts());
  };
  const state = (sliceId = 'S1') => getStateKey(sliceEvidenceKey(current(), { id: sliceId }), opts());

  return {
    dir, blueprintPath: init.blueprintPath, workspaceRoot, appDataDir, dataDir, opts, current, put, write, failCommand, review, verify, userInput, step, advance, preflight, state, logDir
  };
}

test('1) phase_only 下切片级仅显式 requireFinalAudit 叠加终审，大文件数或返修 >=2 轮不再三重终审', () => {
  const phaseOnly = { id: 'P1', stages: { review: { strategy: 'orthogonal', requireCleanFinalAudit: true, finalAuditScope: 'phase_only' } } };
  const sliceAndPhase = { id: 'P1', stages: { review: { strategy: 'orthogonal', requireCleanFinalAudit: false, finalAuditScope: 'slice_and_phase' } } };
  const slice = { id: 'S1' };
  const bigSnap = { ok: true, scopedDigest: 'a'.repeat(64), scopedFiles: Array.from({ length: 45 }, (_, i) => `src/f${i}.cs`), lineCounts: {} };

  assert.equal(sliceNeedsFinal(phaseOnly, bigSnap, { digest: bigSnap.scopedDigest, repairs: 0 }, slice), false);
  assert.equal(sliceNeedsFinal(phaseOnly, bigSnap, { digest: bigSnap.scopedDigest, repairs: 5 }, slice), false);
  assert.equal(sliceNeedsFinal(phaseOnly, bigSnap, { digest: bigSnap.scopedDigest, repairs: 0 }, { ...slice, requireFinalAudit: true }), true);
  assert.equal(sliceNeedsFinal(sliceAndPhase, bigSnap, { digest: bigSnap.scopedDigest, repairs: 0 }, slice), true);
  assert.equal(sliceNeedsFinal(sliceAndPhase, { ok: true, scopedDigest: 'b'.repeat(64), scopedFiles: ['src/a.js'], lineCounts: { 'src/a.js': 10 } }, { digest: 'b'.repeat(64), repairs: 2 }, slice), true);
});

test('2) 未验收态分片账本：正交双审满额复用、单审拒复用、高扇出变更与回滚联动、跨轮后续 FAIL 淘汰与读回篡改拦截', t => {
  const f = createConvergenceFixture(t, { strategy: 'orthogonal', finalAuditScope: 'phase_only', tier: 'L1' });
  const modA = 'src/modA/OrderService.cs';
  const modB = 'src/modB/ReportService.cs';
  const sharedCtx = 'src/shared/OrderAuthContext.cs';
  f.write('eng', modA, 'using OrderAuthContext;\nexport class OrderService {}\n');
  f.write('eng', modB, 'export class ReportService {\n  int x = 1;\n}\n');
  f.write('eng', sharedCtx, 'export class OrderAuthContext {\n  int v = 1;\n}\n');
  f.advance('in_review');

  // 反向：orthogonal(count=2) 下 modB 仅 1 名审查员 PASS 时，严禁被账本复用绕过双审
  f.review('rev-pass-core', [modB], { pass: true, model: roles.codeReviewer });
  f.review('rev-fail', [modA, sharedCtx], { pass: false, model: roles.codeReviewer });
  const g0 = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'fix-0', reason: '单审不应复用验证', model: roles.l1Core });
  assert.ok(g0.ok, g0.message);
  f.write('fix-0', modA, 'using OrderAuthContext;\nexport class OrderService { int step = 0; }\n', roles.l1Core);
  f.advance('in_review');
  const incSingle = readIncrementalReview(f.current(), f.opts());
  assert.equal(incSingle.items[0].mode, 'full', 'orthogonal 下单人 PASS 分片不得进入可复用账本');

  // 现在由 2 名异构独立审查员（1 核心 + 1 轻量）完整覆盖 modB，另 1 名判 modA FAIL（且测试部分读回+无关文档不屏蔽 FAIL）
  f.review('rev-pass-light', [modB], { pass: true, model: roles.lightReviewer });
  // 注意 rev-pass-core 在 R0 已过 modB@v1，现在 modB 已在账本中凑齐 rev-pass-core (core) + rev-pass-light (light) 2 名独立审查员！
  f.review('rev-fail-2', [modA, sharedCtx], { pass: false, model: roles.codeReviewer });

  const g1 = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'fix-1', reason: '修复 OrderService 缺陷', model: roles.l1Core });
  assert.ok(g1.ok, g1.message);
  f.write('fix-1', modA, 'using OrderAuthContext;\nexport class OrderService { int fixed = 1; }\n', roles.l1Core);
  f.advance('in_review');

  const inc1 = readIncrementalReview(f.current(), f.opts());
  assert.equal(inc1.items[0].mode, 'incremental', JSON.stringify(inc1));
  assert.equal(inc1.items[0].reuseKind, 'in_review_ledger');
  assert.deepEqual(inc1.items[0].reusable, [modB]);
  assert.deepEqual(inc1.items[0].required.sort(), [modA, sharedCtx].sort());

  // 反向安全测试 1：orthogonal 下仅 1 名新审查员过 required，不得借账本拼凑放行
  f.review('rev-2-core', [modA, sharedCtx], { pass: true, model: roles.codeReviewer });
  f.verify();
  const singleFreshRes = f.step('accepted');
  assert.equal(singleFreshRes.ok, false, 'required 分片未满双审覆盖时严禁放行');

  // 补足第 2 名新审查员覆盖 required 后，再篡改账本源头 rev-pass-core 读回记录，验收仍须明确报错拒绝
  f.review('rev-2-light', [modA, sharedCtx], { pass: true, model: roles.lightReviewer });
  const revPassLog = join(f.logDir('rev-pass-core'), 'transcript_full.jsonl');
  const rawBackup = readFileSync(revPassLog, 'utf8');
  writeFileSync(revPassLog, rawBackup.replaceAll('1-2 of 2', '1-1 of 2'));
  const tamperedRes = f.step('accepted');
  assert.equal(tamperedRes.ok, false, '篡改账本源头读回后严禁放行');
  assert.match(tamperedRes.message, /缺少独立复核覆盖|不独立/, tamperedRes.message);
  writeFileSync(revPassLog, rawBackup);

  // 正向核验（回归 Major #1）：恢复真实读回后，即使首轮/次轮 rev-fail 晚于 rev-pass 完成（仅触及 modA/sharedCtx），
  // 借助 in_review_ledger 复用 modB + 本轮双审覆盖 required 必须顺利通过验收！
  const ledgerAcceptRes = f.step('accepted');
  assert.ok(ledgerAcceptRes.ok, '正当的未验收分片账本复用必须顺利通过验收：' + ledgerAcceptRes.message);
  assert.equal(f.current().phases[0].stages.build.waves[0].slices[0].status, 'accepted');

  // 高扇出共享文件变动（v1 -> v2）联动测试：modA 引用 OrderAuthContext 必须联动重审；modB 不引用继续复用
  assert.equal(isHighFanoutSharedFile(sharedCtx), true);
  assert.equal(isHighFanoutSharedFile(modA), false);
  const g2 = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'fix-2', reason: '验证高扇出联动', model: roles.l1Core });
  assert.ok(g2.ok, g2.message);
  f.write('fix-2', sharedCtx, 'export class OrderAuthContext {\n  int v = 2;\n}\n', roles.l1Core);
  f.advance('in_review');
  const inc2 = readIncrementalReview(f.current(), f.opts());
  assert.equal(inc2.items[0].mode, 'incremental', JSON.stringify(inc2));
  assert.ok(inc2.items[0].required.includes(modA), '引用高扇出文件的未改文件 modA 必须联动重审');
  assert.ok(inc2.items[0].required.includes(sharedCtx));
  assert.deepEqual(inc2.items[0].reusable, [modB]);

  // rev-3-core + rev-3-light 针对 sharedCtx@v2 + modA 给出 PASS，随后在下一轮把 sharedCtx 回滚回 v1（测试 v1 -> v2 -> v1 高扇出回滚联动）
  f.review('rev-3-core', [modA, sharedCtx], { pass: true, model: roles.codeReviewer });
  f.review('rev-3-light', [modA, sharedCtx], { pass: true, model: roles.lightReviewer });
  const g3 = grantSliceRepair({
    ...f.opts(), sliceId: 'S1', memberName: 'fix-3', reason: '验证高扇出回滚与跨轮FAIL淘汰',
    designReviewed: '核验高扇出文件回滚联动与跨轮 FAIL 账本淘汰', model: roles.l1Core
  });
  assert.ok(g3.ok, g3.message);
  f.write('fix-3', sharedCtx, 'export class OrderAuthContext {\n  int v = 1;\n}\n', roles.l1Core);
  f.advance('in_review');
  const incRevert = readIncrementalReview(f.current(), f.opts());
  assert.ok(incRevert.items[0].required.includes(modA), '高扇出文件回滚 v2->v1 时，按 v2 审过的 modA 仍须联动重审');

  // 跨轮后续 FAIL 淘汰测试（A-Major-3 + A-Major-4）：独立审查员对 modB 做部分读回 + 读无关文档后判 FAIL，下一轮 modB 必须从账本剔除
  f.review('rev-taint', ['api.txt', modB], { pass: false, model: roles.codeReviewer, partial: true });
  const g4 = grantSliceRepair({
    ...f.opts(), sliceId: 'S1', memberName: 'fix-4', reason: '验证后续 FAIL 剔除旧账本',
    designReviewed: '核验部分读回 FAIL 对旧账本同版本条目的跨轮淘汰', model: roles.l1Core
  });
  assert.ok(g4.ok, g4.message);
  f.write('fix-4', modA, 'using OrderAuthContext;\nexport class OrderService { int fixed = 2; }\n', roles.l1Core);
  f.advance('in_review');
  const incTainted = readIncrementalReview(f.current(), f.opts());
  assert.equal(incTainted.items[0].mode, 'full', '已被后续独立审查判 FAIL 的 modB 必须从分片账本剔除，不得继续复用');

  // 全量正交双审通过后验收
  f.review('rev-final-core', [modA, modB, sharedCtx], { pass: true, model: roles.codeReviewer });
  f.review('rev-final-light', [modA, modB, sharedCtx], { pass: true, model: roles.lightReviewer });
  f.verify();
  f.advance('accepted');

  // 补充 findCoupledShards 专项测试：短 stem（mod.rs）、桶文件（index.ts）混合改动与清单文件（package.json）
  const coupledDir = mkdtempSync(join(tmpdir(), 'tg-couple-'));
  t.after(() => rmSync(coupledDir, { recursive: true, force: true }));
  mkdirSync(join(coupledDir, 'src/a'), { recursive: true });
  mkdirSync(join(coupledDir, 'src/b'), { recursive: true });
  mkdirSync(join(coupledDir, 'src/c'), { recursive: true });
  writeFileSync(join(coupledDir, 'src/a/child.rs'), 'pub fn x() {}\n');
  writeFileSync(join(coupledDir, 'src/c/other.rs'), 'pub fn y() {}\n');
  const units = [
    { id: 'u-a', files: ['src/a/child.rs'] },
    { id: 'u-c', files: ['src/c/other.rs'] }
  ];
  // 混合短 stem mod.rs 与命名文件 AuthHelper.cs 时，mod.rs 同目录子树 u-a 仍须联动失效
  const mixedCoupled = findCoupledShards(units, ['src/a/mod.rs', 'src/b/AuthHelper.cs'], { workspaceRoot: coupledDir });
  assert.ok(mixedCoupled.has('u-a'), '混合改动时 mod.rs 同目录子树兜底不得被吞掉');
  assert.equal(mixedCoupled.has('u-c'), false);
  // 清单类高扇出文件（package.json）改动必须联动无文本引用的所有分片
  const manifestCoupled = findCoupledShards(units, ['package.json'], { workspaceRoot: coupledDir });
  assert.ok(manifestCoupled.has('u-a') && manifestCoupled.has('u-c'), '清单文件变动必须联动全部候选分片');
});

test('3) Diff 锚点准确区分修改/新建/删除与纯删除补丁，不输出 L0 且严禁泄露源码或凭据', t => {
  const secretToken = 'sk-proj-' + 'z'.repeat(48);
  const tracked = 'src/tracked.js';
  const pureDel = 'src/puredel.js';
  const removed = 'src/removed.js';
  const cjkFile = 'src/中文文档.md';
  const stagedNew = 'src/staged-new.js';
  const fresh = 'src/newfile.js';
  const f = createConvergenceFixture(t, {
    strategy: 'single',
    finalAuditScope: 'phase_only',
    tier: 'L2',
    preCommittedFiles: {
      [tracked]: 'line1\nline2\nline3\nline4\n',
      [pureDel]: 'keep1\ndrop2\ndrop3\nkeep4\n',
      [removed]: 'gone1\ngone2\ngone3\n',
      [cjkFile]: '第一行\n第二行\n'
    }
  });

  f.write('eng', tracked, `line1\n${secretToken}\nline3\nline4\nadded5\n`, roles.l2Worker);
  f.write('eng', pureDel, 'keep1\nkeep4\n', roles.l2Worker);
  unlinkSync(join(f.workspaceRoot, removed));
  f.write('eng', cjkFile, '第一行\n第二行已改\n第三行新增\n', roles.l2Worker);
  f.write('eng', stagedNew, 'export const staged = 1;\n', roles.l2Worker);
  execFileSync('git', ['-C', f.workspaceRoot, 'add', stagedNew], { stdio: 'ignore' });
  f.write('eng', fresh, `export const s = '${secretToken}';\nexport const v = 2;\n`, roles.l2Worker);
  f.advance('in_review');

  const anchors = captureReviewDiffAnchors(f.workspaceRoot, [tracked, pureDel, removed, cjkFile, stagedNew, fresh]);
  assert.equal(anchors[tracked].added, 2);
  assert.equal(anchors[tracked].removed, 1);
  assert.equal(anchors[tracked].isNewFile, false, '--- /dev/null 不得错归上一文件');
  assert.ok(anchors[tracked].hunks.some(h => h.startsWith('L2')));
  assert.equal(anchors[stagedNew].isNewFile, true, 'git diff 新文件应正确标为 isNewFile');
  assert.equal(anchors[removed].isDeletedFile, true, '删除文件应正确标为 isDeletedFile');
  assert.ok(anchors[removed].hunks.every(h => !h.includes('L0') && h.startsWith('del@L')), JSON.stringify(anchors[removed]));
  assert.ok(anchors[pureDel].hunks.every(h => !h.includes('L0') && h.startsWith('del@L')), JSON.stringify(anchors[pureDel]));
  assert.ok(anchors[cjkFile].hunks.length > 0 && anchors[cjkFile].hunks.some(h => h.startsWith('L2')), '含中文路径文件的变更行段不得因 quotepath 丢失');
  assert.equal(anchors[fresh].isNewFile, true);
  assert.equal(anchors[fresh].added, 2);

  const pre = f.preflight();
  assert.ok(pre.review.diffAnchors[tracked]);
  assert.equal(pre.review.diffAnchors[removed]?.isDeletedFile, true, 'describeReview 必须向预检透传 isDeletedFile');
  assert.ok(pre.review.diffAnchors[cjkFile]?.hunks?.length > 0, '中文路径锚点应透传至预检');
  assert.ok(!JSON.stringify(pre).includes(secretToken), 'Diff 锚点与预检输出严禁包含源码正文或密钥');
});

test('4) 两级返修熔断 + 反绕过加固：build 须有失败回执且不可绕过熔断、篡改蓝图 JSON 无效、主规划写锁禁直改状态文件', t => {
  const f = createConvergenceFixture(t, { strategy: 'single', tier: 'L1', maxRepairRounds: 3, hardRepairRounds: 5 });
  const file = 'src/core.js';
  f.write('eng', file, 'export const v = 0;\n');
  f.advance('in_review');

  // 主规划写锁必须禁止直改 .tiangong/swarm-blueprint.json 与 .tiangong/relay-state.json，仍放行 execution-board.md
  const settings = sanitizeSettings({ modules: { quotaGuard: { swarmWorkflow: { requireBlueprintGate: true } } } });
  const denyBp = evaluateCoordinatorWriteLock(
    { conversationId: 'root', workspaceRoot: f.workspaceRoot, toolCall: { name: 'edit_file' } },
    { Path: join(f.workspaceRoot, '.tiangong', 'swarm-blueprint.json') },
    { settings, dataDir: f.dataDir, appDataDir: f.appDataDir }
  );
  assert.equal(denyBp?.decision, 'deny', '主规划写锁必须拦截直改 swarm-blueprint.json');
  const denyRelay = evaluateCoordinatorWriteLock(
    { conversationId: 'root', workspaceRoot: f.workspaceRoot, toolCall: { name: 'edit_file' } },
    { Path: join(f.workspaceRoot, '.tiangong', 'relay-state.json') },
    { settings, dataDir: f.dataDir, appDataDir: f.appDataDir }
  );
  assert.equal(denyRelay?.decision, 'deny', '主规划写锁必须拦截直改 relay-state.json');
  const allowBoard = evaluateCoordinatorWriteLock(
    { conversationId: 'root', workspaceRoot: f.workspaceRoot, toolCall: { name: 'edit_file' } },
    { Path: join(f.workspaceRoot, '.tiangong', 'execution-board.md') },
    { settings, dataDir: f.dataDir, appDataDir: f.appDataDir }
  );
  assert.equal(allowBoard, null, '仍应允许主规划维护 execution-board.md');

  // 零构建失败证据时传 --repair-kind build 必须拒绝（防 A-Major-2）
  const fakeBuild = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'fix-b0', reason: '无编译失败强传build', repairKind: 'build', model: roles.l1Core });
  assert.equal(fakeBuild.ok, false);
  assert.equal(fakeBuild.code, 'BUILD_FAILURE_EVIDENCE_REQUIRED');

  // 存在真实失败命令回执后，--repair-kind build 合法放行且不占 3 轮审查软熔断
  f.failCommand('eng', 'dotnet build');
  const gb = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'fix-b1', reason: '修补编译缺失 using', repairKind: 'build', model: roles.l1Core });
  assert.ok(gb.ok, gb.message);
  assert.equal(gb.repairKind, 'build');
  f.write('fix-b1', file, 'export const v = 1;\n', roles.l1Core);
  f.advance('in_review');

  // 第 1、2、3 轮审查返修正常放行
  for (let i = 1; i <= 3; i += 1) {
    const g = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: `fix-r${i}`, reason: `第${i}轮审查缺陷`, model: roles.l1Core });
    assert.ok(g.ok, g.message);
    f.write(`fix-r${i}`, file, `export const v = ${i + 1};\n`, roles.l1Core);
    f.advance('in_review');
  }

  // 第 4 轮审查返修未带 --design-reviewed -> L1 软熔断（即使带失败回执传 build 亦不可绕过已触达的审查软熔断）
  const softBlocked = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'fix-r4', reason: '第4轮缺陷', model: roles.l1Core });
  assert.equal(softBlocked.ok, false);
  assert.equal(softBlocked.code, 'REPAIR_CIRCUIT_BREAKER');
  f.failCommand('fix-r3', 'dotnet build');
  const softBuildBypass = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'fix-r4', reason: '企图借build绕过软熔断', repairKind: 'build', model: roles.l1Core });
  assert.equal(softBuildBypass.ok, false);
  assert.equal(softBuildBypass.code, 'REPAIR_CIRCUIT_BREAKER');

  // 第 4、5 轮带 --design-reviewed 放行至硬上限 5
  for (let i = 4; i <= 5; i += 1) {
    const g = grantSliceRepair({
      ...f.opts(), sliceId: 'S1', memberName: `fix-r${i}`, reason: `第${i}轮审查缺陷`,
      designReviewed: '已回设计层冻结权限评估与状态机不变量规格', model: roles.l1Core
    });
    assert.ok(g.ok, g.message);
    f.write(`fix-r${i}`, file, `export const v = ${i + 1};\n`, roles.l1Core);
    f.advance('in_review');
  }

  const bp5 = f.current();
  const rep5 = engineeringReport(bp5, evaluateBlueprintSchedule(bp5, { checkWriteScopesConflict }));
  assert.ok(rep5.lines.some(l => l.includes('返修硬熔断拦截') && l.includes('S1')));

  // 第 6 轮：即使传 --design-reviewed 或 --repair-kind build 也必须触发 REPAIR_HARD_STOP
  const hardBlocked = grantSliceRepair({
    ...f.opts(), sliceId: 'S1', memberName: 'fix-r6', reason: '第6轮缺陷',
    designReviewed: '试图靠设计说明自解硬熔断应当被拒', model: roles.l1Core
  });
  assert.equal(hardBlocked.ok, false);
  assert.equal(hardBlocked.code, 'REPAIR_HARD_STOP');
  assert.equal(hardBlocked.needsDecision, true);
  assert.match(hardBlocked.signature, /^[a-f0-9]{64}$/);

  f.failCommand('fix-r5', 'dotnet build');
  const hardBuildBypass = grantSliceRepair({
    ...f.opts(), sliceId: 'S1', memberName: 'fix-r6', reason: '企图借build绕过硬熔断',
    repairKind: 'build', designReviewed: '试图用build绕过硬熔断', model: roles.l1Core
  });
  assert.equal(hardBuildBypass.ok, false);
  assert.equal(hardBuildBypass.code, 'REPAIR_HARD_STOP');

  // 反篡改测试（A-Critical-1）：手工篡改 .tiangong/swarm-blueprint.json 的 extraRepairBudget、convergeMode 与 attempts[].repairKind 必须完全无效
  const rawBp = JSON.parse(readFileSync(f.blueprintPath, 'utf8'));
  rawBp.runtime.sliceEvidence.S1.extraRepairBudget = 99;
  rawBp.runtime.sliceEvidence.S1.convergeMode = 'critical_only';
  for (const att of rawBp.runtime.attempts) {
    if (att.mode === 'repair') att.repairKind = 'build';
  }
  writeFileSync(f.blueprintPath, JSON.stringify(rawBp, null, 2));
  const afterTamper = grantSliceRepair({
    ...f.opts(), sliceId: 'S1', memberName: 'fix-r6', reason: '篡改JSON后重试',
    designReviewed: '已冻结不变量但JSON被手工篡改', model: roles.l1Core
  });
  assert.equal(afterTamper.ok, false, '篡改蓝图 JSON 的 extraRepairBudget/repairKind 必须无效');
  assert.equal(afterTamper.code, 'REPAIR_HARD_STOP');
  assert.ok(!f.preflight().review.convergeMode, '未获根会话用户签认时篡改 convergeMode 不得生效');

  // 子成员伪造、格式畸形（2xyz）及错误签名的收敛放行口令均不得生效（回归 Minor #4）
  f.userInput(`批准续修 S1 1 ${hardBlocked.signature}`, 'fake-child');
  f.userInput(`批准续修 S1 2xyz ${hardBlocked.signature}`, 'root');
  f.userInput(`收敛放行 S1 ${'0'.repeat(64)}`, 'root');
  const stillBlocked = grantSliceRepair({
    ...f.opts(), sliceId: 'S1', memberName: 'fix-r6', reason: '第6轮缺陷',
    designReviewed: '已冻结不变量等待用户审批', model: roles.l1Core
  });
  assert.equal(stillBlocked.ok, false);
  assert.equal(stillBlocked.code, 'REPAIR_HARD_STOP');
  assert.ok(!f.preflight().review.convergeMode, '错误签名的收敛放行口令不得点亮 convergeMode');

  // 根会话先发 收敛放行 后又改发更新时间戳的 批准续修 覆盖同签名 -> 按最新时间戳判 extend，preflight 不得误亮 convergeMode
  f.userInput(`收敛放行 S1 ${hardBlocked.signature}`, 'root');
  f.userInput(`批准续修 S1 1 ${hardBlocked.signature}`, 'root');
  const unlocked1 = grantSliceRepair({
    ...f.opts(), sliceId: 'S1', memberName: 'fix-r6', reason: '用户批准续修第6轮',
    designReviewed: '按用户批准追加 1 轮收口剩余缺陷', model: roles.l1Core
  });
  assert.ok(unlocked1.ok, unlocked1.message);
  assert.equal(unlocked1.hardStopUnlocked.mode, 'extend');
  f.write('fix-r6', file, 'export const v = 7;\n', roles.l1Core);
  f.advance('in_review');
  assert.ok(!f.preflight().review.convergeMode, '同签名更新时间戳的 批准续修 覆盖先前的 收敛放行 后，preflight 不得误亮 convergeMode');

  // 第 7 轮再次触达新硬上限（6），旧签名不可重放；根会话用户输入 收敛放行 后切入 critical_only
  const hardBlocked2 = grantSliceRepair({
    ...f.opts(), sliceId: 'S1', memberName: 'fix-r7', reason: '第7轮缺陷',
    designReviewed: '再次触达硬熔断需收敛口径', model: roles.l1Core
  });
  assert.equal(hardBlocked2.ok, false);
  assert.equal(hardBlocked2.code, 'REPAIR_HARD_STOP');
  assert.notEqual(hardBlocked2.signature, hardBlocked.signature);

  f.userInput(`收敛放行 S1 ${hardBlocked2.signature}`, 'root');
  const unlocked2 = grantSliceRepair({
    ...f.opts(), sliceId: 'S1', memberName: 'fix-r7', reason: '按收敛放行口径仅修阻断 Critical',
    designReviewed: '按用户拍板切入 critical_only 收敛模式收口', model: roles.l1Core
  });
  assert.ok(unlocked2.ok, unlocked2.message);
  assert.equal(unlocked2.convergeMode, 'critical_only');
  f.write('fix-r7', file, 'export const v = 8;\n', roles.l1Core);
  f.advance('in_review');
  assert.equal(f.preflight().review.convergeMode, 'critical_only', '真实根会话用户收敛放行后 preflight 应显示 critical_only');
});

test('5) 结构性写归属硬阻塞：Fail-Closed 拒误报干净、未授权覆盖绑定哈希、阶段合流禁跨切片漂白且永久禁自证', t => {
  const f = createConvergenceFixture(t, {
    strategy: 'single',
    finalAuditScope: 'phase_only',
    tier: 'L1',
    preDirtyFiles: { 'src/s1/legacy.js': 'export const old = 1;\n' },
    extraSlices: [{
      id: 'S2',
      owner: 'eng2',
      tier: 'L1',
      title: '第二切片',
      writeScopes: ['src/s2/**'],
      inputs: ['api.txt'],
      requires: [],
      dependsOn: [],
      verifyCmd: 'npm test'
    }]
  });
  const owned = 'src/s1/owned.js';
  const helperFile = 'src/s1/helper.js';
  const s2File = 'src/s2/other.js';

  f.write('eng', owned, 'export const owned = 1;\n');
  // 模拟未授权子成员私自写入 S1 新文件并覆盖作者文件 owned
  f.write('rogue-helper', helperFile, 'export const rogue = 1;\n', roles.l1Core);
  f.write('rogue-helper', owned, 'export const owned = 2;\n', roles.l1Core);
  f.advance('in_review', 'S1');

  // C-Major-1 反向：宿主库不可用时 acknowledgeSliceWrites 必须 Fail-Closed（绝不假报 alreadyClean）
  const badAppDir = mkdtempSync(join(tmpdir(), 'tg-no-db-'));
  t.after(() => rmSync(badAppDir, { recursive: true, force: true }));
  const unavailableAck = acknowledgeSliceWrites({ ...f.opts(), appDataDir: badAppDir, sliceId: 'S1' });
  assert.equal(unavailableAck.ok, false, '宿主库缺失时严禁假报 alreadyClean');
  assert.equal(unavailableAck.code, 'STRUCTURAL_CHECK_FAILED');

  const pre = f.preflight('S1');
  assert.equal(pre.ok, false);
  assert.equal(pre.code, 'STRUCTURAL_BLOCKER');
  assert.equal(pre.hasStructuralBlocker, true);
  assert.match(pre.ownershipSignature, /^[a-f0-9]{64}$/);

  const repairBlocked = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'fix-1', reason: '试图空转返修', model: roles.l1Core });
  assert.equal(repairBlocked.ok, false);
  assert.equal(repairBlocked.code, 'STRUCTURAL_BLOCKER');

  const ackMissing = acknowledgeSliceWrites({ ...f.opts(), sliceId: 'S1' });
  assert.equal(ackMissing.ok, false);
  assert.equal(ackMissing.code, 'WRITE_ACK_REQUIRED');

  // 根会话用户输入精确签名口令并登记
  f.userInput(`确认写入归属 S1 ${pre.ownershipSignature}`, 'root');
  const ackOk = acknowledgeSliceWrites({ ...f.opts(), sliceId: 'S1' });
  assert.ok(ackOk.ok, ackOk.message);
  assert.ok(f.current().runtime.sliceEvidence.S1.writeAck.files[owned], '未授权写入者覆盖的作者文件亦须绑定内容哈希');

  // 反向（A-Major-5）：若 rogue-helper 再次覆盖 owned（内容变更为 v3），签名必须改变并重新触发 STRUCTURAL_BLOCKER
  f.write('rogue-helper', owned, 'export const owned = 3;\n', roles.l1Core);
  f.advance('in_review', 'S1');
  const preAfterRewrite = f.preflight('S1');
  assert.equal(preAfterRewrite.code, 'STRUCTURAL_BLOCKER', '已签认后未授权者再次覆盖文件必须重新拦截');
  assert.notEqual(preAfterRewrite.ownershipSignature, pre.ownershipSignature);

  // 还原 owned 为 v2 并完成 S1 验收（先验证 rogue-helper 永久禁自证）
  f.write('rogue-helper', owned, 'export const owned = 2;\n', roles.l1Core);
  f.advance('in_review', 'S1');
  f.review('rogue-helper', ['src/s1/legacy.js', owned, helperFile], { pass: true, model: roles.codeReviewer });
  f.verify();
  assert.equal(f.step('accepted', 'S1').ok, false, '已签认归属的未授权写入者仍永久禁止自证复核');

  f.review('reviewer-clean', ['src/s1/legacy.js', owned, helperFile], { pass: true, model: roles.codeReviewer });
  f.verify();
  f.advance('accepted', 'S1');

  // S2 正常实施验收，随后 rogue-helper 写入 S1 之外的新文件 src/extra.js -> 阶段合流严禁因 S1 签认而把 rogue-helper 提升为全阶段 authors！
  f.write('eng2', s2File, 'export const s2 = 1;\n');
  f.advance('in_review', 'S2');
  f.review('reviewer-s2', [s2File], { pass: true, model: roles.codeReviewer, digest: f.current().runtime.sliceEvidence.S2.outputDigest });
  f.verify();
  f.advance('accepted', 'S2');

  const rogueExtra = 'src/extra.js';
  f.write('rogue-helper', rogueExtra, 'export const extra = 999;\n', roles.l1Core);
  const pCheck = advanceBlueprintStage({ ...f.opts(), phaseId: 'P1', stage: 'review', status: 'in_progress' });
  assert.ok(pCheck.ok, pCheck.message);
  const phaseDigest = f.current().phases[0].checkpoint.digest;
  f.review('phase-rev-1', ['src/s1/legacy.js', owned, helperFile, s2File, rogueExtra], { pass: true, model: roles.codeReviewer, digest: phaseDigest });
  f.review('final-1', ['src/s1/legacy.js', owned, helperFile, s2File, rogueExtra], { pass: true, final: true, model: roles.codeReviewer, digest: phaseDigest });
  const escalated = advanceBlueprintStage({ ...f.opts(), phaseId: 'P1', stage: 'review', status: 'completed' });
  assert.equal(escalated.ok, false, 'S1 的未授权写入签认严禁在阶段合流时漂白 rogue-helper 对阶段外围文件的越权写入');
  assert.match(escalated.message, /非作者写入了交付范围/, escalated.message);
});

test('6) 跨棒滞留硬闸门：开局不误停、触达水位硬停、防篡改私密账本、旧版兼容、根会话放行与阶段推进解锁', async t => {
  // 校验 maxStagnantHops 配置裁剪边界
  assert.equal(sanitizeSettings({ modules: { quotaGuard: { sessionRelay: { maxStagnantHops: 0 } } } }).modules.quotaGuard.sessionRelay.maxStagnantHops, 1);
  assert.equal(sanitizeSettings({ modules: { quotaGuard: { sessionRelay: { maxStagnantHops: 99 } } } }).modules.quotaGuard.sessionRelay.maxStagnantHops, 10);
  assert.equal(sanitizeSettings({ modules: { quotaGuard: { sessionRelay: { maxStagnantHops: Number.NaN } } } }).modules.quotaGuard.sessionRelay.maxStagnantHops, 2);

  const dir = mkdtempSync(join(tmpdir(), 'tg-relay-stag-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspaceRoot = join(dir, 'work');
  const appDataDir = join(dir, 'ag');
  const dataDir = join(dir, 'data');
  for (const p of [workspaceRoot, appDataDir, dataDir]) mkdirSync(p, { recursive: true });
  execFileSync('git', ['init', workspaceRoot], { stdio: 'ignore' });
  execFileSync('git', ['-C', workspaceRoot, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', workspaceRoot, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  writeFileSync(join(workspaceRoot, 'README.md'), 'init\n');
  execFileSync('git', ['-C', workspaceRoot, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', workspaceRoot, 'commit', '-m', 'init'], { stdio: 'ignore' });

  let now = Date.now() - 10_000;
  createBlueprintProof({ workspaceRoot, appDataDir, dataDir, conversationId: 'conv-root', now: ++now });

  const { statePath } = initRelayState({
    workspaceRoot,
    projectTitle: '跨棒滞留测试',
    stages: [{ id: 'P2A', title: '权限切流' }, { id: 'P2B', title: '删旧IAM' }],
    conversationId: 'conv-root',
    dataDir
  });

  // 写入连续 2 棒停留在 P2A 且水位无变化的交棒历史，并同步私密防篡改账本
  const st = readRelayState(statePath);
  st.hopCount = 2;
  st.activeConversationId = 'conv-root';
  const hop1 = { hopIndex: 1, fromConversationId: 'c0', toConversationId: 'c1', stageId: 'P2A', baselineCommit: 'abc', model: roles.l1Core, spawnedAt: now - 5000, acceptedSlices: 0, landedPhases: 0, completedStages: 0 };
  const hop2 = { hopIndex: 2, fromConversationId: 'c1', toConversationId: 'conv-root', stageId: 'P2A', baselineCommit: 'abc', model: roles.l1Core, spawnedAt: now - 2000, acceptedSlices: 0, landedPhases: 0, completedStages: 0 };
  st.hops = [hop1, hop2];
  writeRelayState(statePath, st);
  recordRelayHopLedger(st, hop1, { dataDir, now });
  recordRelayHopLedger(st, hop2, { dataDir, now });

  const settings = sanitizeSettings({ modules: { quotaGuard: { sessionRelay: { maxStagnantHops: 2, maxCompactions: 1 } } } });
  saveSettings(settings, { dataDir });

  // 1) B-Critical-2：棒 2 刚开局未触达换棒水位（0 压缩、低上下文）时，绝不误触发 stage_stagnated 瘫痪开局
  const startupReadiness = evaluateRelayReadiness('conv-root', { settings, dataDir, appDataDir, workspaceRoot, statePath, now });
  assert.equal(startupReadiness.shouldRelay, false);
  assert.equal(startupReadiness.blockedBy, '', '新棒开局未触达换棒水位时不得误置 stage_stagnated');
  assert.equal(startupReadiness.stagnation?.stagnated, true, '仍应保留 informational stagnation 供 status 预警');
  const startupPreMsg = evaluateRelayPreInvocation(
    { conversationId: 'conv-root', workspaceRoot },
    { settings, dataDir, appDataDir, now }
  );
  assert.equal(startupPreMsg, null, '棒 2 开局首轮不得注入滞留劝停提示');

  // 2) 非工程 pendingHandoff 对账期应优先返回 handoff_pending
  const pendingStatePath = join(dir, 'pending-relay-state.json');
  writeFileSync(pendingStatePath, JSON.stringify({
    ...st,
    pendingHandoff: { nonce: 'n1', source: 'conv-root', stageId: 'P2A', fingerprint: 'f'.repeat(64), toConversationId: '', at: now }
  }, null, 2));
  const pendingReadiness = evaluateRelayReadiness('conv-root', { settings, dataDir, appDataDir, workspaceRoot, statePath: pendingStatePath, now });
  assert.equal(pendingReadiness.blockedBy, 'handoff_pending');

  // 3) 触达换棒水位（写入 1 条 CHECKPOINT 压缩事件）后，evaluateRelayReadiness 与 PreInvocation 均触发 stage_stagnated
  const convLogDir = join(appDataDir, 'brain', 'conv-root', '.system_generated', 'logs');
  mkdirSync(convLogDir, { recursive: true });
  writeFileSync(join(convLogDir, 'transcript.jsonl'), JSON.stringify({ type: 'CHECKPOINT', created_at: new Date(++now).toISOString() }) + '\n');

  const triggeredReadiness = evaluateRelayReadiness('conv-root', { settings, dataDir, appDataDir, workspaceRoot, statePath, now });
  assert.equal(triggeredReadiness.shouldRelay, false);
  assert.equal(triggeredReadiness.blockedBy, 'stage_stagnated');

  const preMsg = evaluateRelayPreInvocation(
    { conversationId: 'conv-root', workspaceRoot },
    { settings, dataDir, appDataDir, now }
  );
  assert.ok(preMsg?.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('跨棒滞留硬停'));
  const preMsg2 = evaluateRelayPreInvocation(
    { conversationId: 'conv-root', workspaceRoot },
    { settings, dataDir, appDataDir, now }
  );
  assert.equal(preMsg2, null, '同棒去重不重复刷屏');

  // 4) A-Critical-1 反篡改：手工篡改 .tiangong/relay-state.json 的 hops 水位与阶段名，私密 dataDir 账本仍须拦截 handoff
  const tamperedSt = readRelayState(statePath);
  tamperedSt.hops = [{ ...hop2, acceptedSlices: 99, stageId: 'FAKE' }];
  writeRelayState(statePath, tamperedSt);
  const blockedHandoff = await executeRelayHandoff({
    workspaceRoot, statePath, conversationId: 'conv-root',
    lsAddress: '127.0.0.1:9999', csrfToken: 'tok', forceQuota: true, dataDir, appDataDir, now
  });
  assert.equal(blockedHandoff.ok, false);
  assert.equal(blockedHandoff.code, 'RELAY_STAGE_STAGNATED');
  assert.equal(blockedHandoff.needsDecision, true);

  // 恢复正常 hops 以测根会话放行与推进解锁
  writeRelayState(statePath, st);

  // 5) 子会话伪造放行口令无效；根会话用户输入「批准继续接力 P2A <sig>」后放行
  const stag = detectRelayStagnation(st, { targetStage: st.stages[0], maxStagnantHops: 2, conversationId: 'conv-root', dataDir, appDataDir, now });
  assert.equal(stag.stagnated, true);
  const childLogDir = join(appDataDir, 'brain', 'child-fake', '.system_generated', 'logs');
  mkdirSync(childLogDir, { recursive: true });
  writeFileSync(join(childLogDir, 'transcript_full.jsonl'), JSON.stringify({
    type: 'USER_INPUT', status: 'DONE', created_at: new Date(++now).toISOString(),
    content: `<USER_REQUEST>\n批准继续接力 P2A ${stag.signature}\n</USER_REQUEST>`
  }) + '\n');
  assert.equal(detectRelayStagnation(st, { targetStage: st.stages[0], maxStagnantHops: 2, conversationId: 'conv-root', dataDir, appDataDir, now: ++now }).stagnated, true);

  appendFileSync(join(convLogDir, 'transcript_full.jsonl'), JSON.stringify({
    type: 'USER_INPUT', status: 'DONE', created_at: new Date(++now).toISOString(),
    content: `<USER_REQUEST>\n批准继续接力 P2A ${stag.signature}\n</USER_REQUEST>`
  }) + '\n');
  const unlockedStag = detectRelayStagnation(st, { targetStage: st.stages[0], maxStagnantHops: 2, conversationId: 'conv-root', dataDir, appDataDir, now: ++now });
  assert.equal(unlockedStag.stagnated, false);
  assert.equal(unlockedStag.approved, true);

  // 6) 新阶段完成（completedStages 递增）自动解除滞留，且旧版无水位非工程记录不误报
  const progressed = structuredClone(st);
  progressed.stages[0].status = 'completed';
  const progressedStag = detectRelayStagnation(progressed, { targetStage: progressed.stages[0], maxStagnantHops: 2, conversationId: 'conv-root', dataDir, appDataDir, now: ++now });
  assert.equal(progressedStag.stagnated, false, '阶段进展变化后自动解除滞留');

  const legacyNonEng = {
    workspaceRoot,
    createdAt: 123456,
    hopCount: 2,
    stages: [{ id: 'S1', status: 'in_progress' }],
    hops: [
      { hopIndex: 1, stageId: 'S1', spawnedAt: now - 5000 },
      { hopIndex: 2, stageId: 'S1', spawnedAt: now - 2000 }
    ]
  };
  const legacyRes = detectRelayStagnation(legacyNonEng, { targetStage: legacyNonEng.stages[0], maxStagnantHops: 2, conversationId: 'conv-root', dataDir, appDataDir, now: ++now });
  assert.equal(legacyRes.stagnated, false, '旧版无水位字段的非工程接力历史不得误触发滞留硬停');
});
