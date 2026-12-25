import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';
import {
  advanceBlueprintStage,
  grantSliceRepair,
  initBlueprint,
  matchPathToScopes,
  readBlueprint,
  checkWriteScopesConflict
} from '../src/core/blueprint.mjs';
import {
  evaluateBlueprintEvidence,
  evaluateSliceEvidence,
  readIncrementalReview,
  sliceEvidenceKey
} from '../src/core/blueprint-evidence.mjs';
import {
  describeReview,
  estimateFileReviewTokens,
  planReviewShards
} from '../src/core/engineering-review.mjs';
import { applyDispatchPolicy } from '../src/core/engineering-policy.mjs';
import { dispatchInputs } from '../src/core/engineering-runtime.mjs';
import { DEFAULT_SETTINGS, loadSettings, sanitizeSettings, saveSettings } from '../src/core/settings.mjs';
import { handlePreInvocation } from '../src/modules/quota-guard/pre-invocation.mjs';
import { handlePreToolUse } from '../src/modules/quota-guard/pre-tool-use.mjs';
import { getStateKey } from '../src/core/state.mjs';

const defaultRoles = DEFAULT_SETTINGS.modules.quotaGuard.modelRouting.roles;

function createSliceFixture(t, { strategy = 'single', finalAuditScope = 'phase_only', tier = 'L2', roles = defaultRoles } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'tg-rev-eff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspaceRoot = join(dir, 'work');
  const appDataDir = join(dir, 'ag');
  const dataDir = join(dir, 'data');
  for (const p of [join(workspaceRoot, 'src'), appDataDir, dataDir]) mkdirSync(p, { recursive: true });
  const settings = sanitizeSettings({ modules: { quotaGuard: { modelRouting: { roles } } } });
  saveSettings(settings, { dataDir });

  let now = Date.now() - 10000;
  const opts = () => ({ workspaceRoot, appDataDir, dataDir, conversationId: 'root', now: ++now, match: matchPathToScopes });
  createBlueprintProof(opts());
  const put = (rel, text) => {
    const abs = join(workspaceRoot, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, text);
  };
  put('api.txt', 'v1');
  const init = initBlueprint({
    version: 3,
    kind: 'engineering',
    reviewScope: 'per_phase',
    goal: '审查提效与双档验证',
    orchestration: 'swarm',
    envCheck: { checked: true },
    phases: [{
      id: 'P',
      title: '交付',
      stages: {
        freeze: { contracts: [] },
        build: {
          waves: [{
            id: 'W',
            slices: [{
              id: 'S',
              owner: 'eng',
              tier,
              title: '切片',
              writeScopes: ['src/'],
              inputs: ['api.txt'],
              requires: [],
              dependsOn: [],
              verifyCmd: 'npm test'
            }]
          }]
        },
        review: { strategy, finalAuditScope, invariants: ['不得跳过验证'] },
        verify: { mode: 'live', entryPoints: ['test'] },
        land: { regressionCmd: 'npm test' }
      }
    }]
  }, opts());
  assert.ok(init.ok, JSON.stringify(init.validation));

  const current = () => readBlueprint(init.blueprintPath);
  const log = id => join(appDataDir, 'brain', id, '.system_generated', 'logs');
  const receipt = (id, name, args, content, model = roles.codeReviewer) => {
    if (id !== 'root') {
      const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
      try {
        db.prepare(`INSERT OR IGNORE INTO conversation_summaries
          SELECT ?, ?, 'root', 1, status, last_modified_time, project_id, workspace_uris
          FROM conversation_summaries WHERE conversation_id='root'`).run(id, id);
      } finally {
        db.close();
      }
    }
    mkdirSync(log(id), { recursive: true });
    const rows = [
      { type: 'PLANNER_RESPONSE', created_at: new Date(++now).toISOString(), model, tool_calls: [{ name, args }] },
      { type: 'GENERIC', created_at: new Date(++now).toISOString(), status: 'DONE', content }
    ];
    appendFileSync(join(log(id), 'transcript_full.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  };
  const write = (name, file, text, model = tier === 'L1' ? roles.l1Core : roles.l2Worker) => {
    put(file, text);
    receipt(name, 'write_file', { Path: join(workspaceRoot, file) }, 'Wrote file.', model);
  };
  const step = status => advanceBlueprintStage({ ...opts(), sliceId: 'S', status });
  const advance = status => {
    const r = step(status);
    assert.ok(r.ok, r.message);
  };
  const review = (name, files, { range = '1-2 of 2', model = roles.codeReviewer, final = false, digest = current().runtime.sliceEvidence.S.outputDigest } = {}) => {
    for (const f of files) {
      receipt(name, 'read_file', { Path: join(workspaceRoot, f) }, `Showing lines ${range}\n1: ok\n2: end`, model);
    }
    const body = `TG-REVIEW ${digest} PASS 0/0/0\n${final ? 'TG-FINAL\n' : ''}已核实变更与上下游调用，未见缺陷。`;
    receipt(name, 'post_message', { text: body }, 'Posted message.', model);
  };
  const verify = () => receipt('root', 'run_command', { CommandLine: 'npm test' }, 'Command exited with code 0.');
  const repair = (memberName, file, text, model = roles.codeReviewer) => {
    const g = grantSliceRepair({ ...opts(), sliceId: 'S', memberName, reason: '修复边界条件', model });
    assert.ok(g.ok, g.message);
    write(memberName, file, text, model);
    advance('in_review');
  };
  const inspect = () => readIncrementalReview(current(), opts());
  const key = sliceEvidenceKey(current(), { id: 'S' });
  return {
    opts, current, inspect, put, log, write, review, verify, step, advance, repair,
    state: () => getStateKey(key, opts()),
    settings
  };
}

test('1A 多轮直溯增量复核：已验收后第 2 轮单步返修直溯各文件原始完整读回证明，篡改首轮读回必拒', t => {
  const f = createSliceFixture(t, { strategy: 'single', finalAuditScope: 'phase_only', tier: 'L2' });
  const a = 'src/a.js', b = 'src/b.js', c = 'src/c.js';
  f.write('eng', a, 'a1\nend\n');
  f.write('eng', b, 'b1\nend\n');
  f.advance('in_review');
  f.review('reviewer-1', [a, b], { model: defaultRoles.lightReviewer });
  f.verify();
  f.advance('accepted');
  assert.equal(f.state().acceptedReview.proofs.length, 1);

  // 第 1 轮已验收后返修：只改 a，b 复用 repairs=0 证明
  f.repair('fix-1', a, 'a2\nend\n', defaultRoles.l2Worker);
  let status = f.inspect();
  assert.equal(status.items[0].mode, 'incremental');
  assert.deepEqual(status.items[0].required, [a]);
  assert.deepEqual(status.items[0].reusable, [b]);
  f.review('reviewer-2', [a], { model: defaultRoles.lightReviewer });
  f.verify();
  f.advance('accepted');
  assert.equal(f.state().acceptedReview.checkpoint.repairs, 1);
  assert.equal(f.state().acceptedReview.proofs.length, 2);

  // 第 2 轮已验收后再次单步返修：新增 c，a 直溯 repairs=1 证明，b 直溯 repairs=0 证明
  f.repair('fix-2', c, 'c1\nend\n', defaultRoles.l2Worker);
  status = f.inspect();
  assert.equal(status.items[0].mode, 'incremental', JSON.stringify(status));
  assert.deepEqual(status.items[0].required, [c]);
  assert.deepEqual(status.items[0].reusable.sort(), [a, b]);

  // 反向验证：篡改首轮 reviewer-1 对 b 的读回覆盖，第 2 轮增量复核必须拒绝
  f.review('reviewer-3', [c], { model: defaultRoles.lightReviewer });
  f.verify();
  const r1Log = join(f.log('reviewer-1'), 'transcript_full.jsonl');
  const r1Raw = readFileSync(r1Log, 'utf8');
  writeFileSync(r1Log, r1Raw.replaceAll('1-2 of 2', '1-1 of 2'));
  assert.equal(f.step('accepted').ok, false, '篡改直溯源头读回后不得放行');
  writeFileSync(r1Log, r1Raw);

  // 恢复后应精确放行
  f.advance('accepted');
  assert.equal(f.state().acceptedReview.checkpoint.repairs, 2);
});

test('1A 回归：首轮分片并集验收后单文件返修可走增量复核；全改文件轮次（reusable=[]）在 phase_only 下不丢已验收基线', t => {
  // 场景 A：R0 分片并集验收（r1 读 a，r2 读 b）→ R1 仅改 a，仍可走精准增量复核（修复 Major #A1）
  const f1 = createSliceFixture(t, { strategy: 'orthogonal', finalAuditScope: 'phase_only', tier: 'L2' });
  const a = 'src/a.js', b = 'src/b.js';
  f1.write('eng', a, 'a1\nend\n');
  f1.write('eng', b, 'b1\nend\n');
  f1.advance('in_review');
  f1.review('reviewer-1', [a], { model: defaultRoles.lightReviewer });
  f1.review('reviewer-2', [b], { model: defaultRoles.lightReviewer });
  f1.verify();
  f1.advance('accepted');
  f1.repair('fix-1', a, 'a2\nend\n', defaultRoles.l2Worker);
  const st1 = f1.inspect();
  assert.equal(st1.items[0].mode, 'incremental', JSON.stringify(st1));
  assert.deepEqual(st1.items[0].required, [a]);
  assert.deepEqual(st1.items[0].reusable, [b]);
  f1.review('reviewer-3', [a], { model: defaultRoles.lightReviewer });
  f1.review('reviewer-4', [a], { model: defaultRoles.lightReviewer });
  f1.verify();
  f1.advance('accepted');

  // 场景 B：单文件切片每轮全改（reusable=[]），R0 验收 → R1 验收 → R2 验收，不误判为连环未验收返修强制终审（修复 Major #B2）
  const f2 = createSliceFixture(t, { strategy: 'single', finalAuditScope: 'phase_only', tier: 'L2' });
  f2.write('eng', a, 'v1\nend\n');
  f2.advance('in_review');
  f2.review('reviewer-1', [a], { model: defaultRoles.lightReviewer });
  f2.verify();
  f2.advance('accepted');
  f2.repair('fix-1', a, 'v2\nend\n', defaultRoles.l2Worker);
  f2.review('reviewer-2', [a], { model: defaultRoles.lightReviewer });
  f2.verify();
  f2.advance('accepted');
  f2.repair('fix-2', a, 'v3\nend\n', defaultRoles.l2Worker);
  const st2 = f2.inspect();
  assert.equal(st2.items[0].requireFinal, false, `已验收后单步全改不应误触发终审: ${JSON.stringify(st2)}`);
  f2.review('reviewer-3', [a], { model: defaultRoles.lightReviewer });
  f2.verify();
  f2.advance('accepted');
  assert.ok(f2.state().acceptedReview, 'R2 验收后仍应保留最新已验收基线');
});

test('1B 大范围审查自动按估算 Token 与文件数分片，且支持多独立审查员并集覆盖签发', t => {
  const files = Array.from({ length: 12 }, (_, i) => `src/mod${i < 6 ? 'A' : 'B'}/f${i}.js`);
  const fileBytes = Object.fromEntries(files.map(f => [f, 140000])); // 每文件约 40K tokens，总计 ~480K
  const plan = planReviewShards(files, { fileBytes, maxTokens: 160000, maxFiles: 18 });
  assert.equal(plan.sharded, true);
  assert.ok(plan.shards.length >= 3, JSON.stringify(plan));
  for (const s of plan.shards) {
    assert.ok(s.estTokens <= 160000, `分片超预算: ${s.estTokens}`);
  }
  const union = plan.shards.flatMap(s => s.files).sort();
  assert.deepEqual(union, [...files].sort());
  assert.equal(estimateFileReviewTokens('src/modA/f0.js', { fileBytes }), Math.ceil(140000 / 3.5));

  const desc = describeReview(
    { id: 'P', stages: { review: { strategy: 'orthogonal', finalAuditScope: 'phase_only' } } },
    { id: 'S', requires: [], dependsOn: [] },
    { ok: true, scopedDigest: 'd'.repeat(64), scopedFiles: files, fileBytes, deletedFiles: [], review: { dependencies: [] } },
    { digest: 'd'.repeat(64), repairs: 0 },
    null
  );
  assert.equal(desc.item.sharded, true);
  assert.match(desc.line, /拆为 \d+ 个分片并行派审/);

  // 根目录文件 + 跨目录合并分片组名不得被 displayName 误脱敏，超大单文件 >160K 独立成片
  const edgeFiles = ['README.md', 'src/core/huge.js', 'src/core/s1.js', 'src/ui/u1.js'];
  const edgeBytes = { 'README.md': 10000, 'src/core/huge.js': 700000, 'src/core/s1.js': 350000, 'src/ui/u1.js': 350000 };
  const edgeDesc = describeReview(
    { id: 'P', stages: { review: { strategy: 'single', finalAuditScope: 'phase_only' } } },
    { id: 'S', requires: [], dependsOn: [] },
    { ok: true, scopedDigest: 'e'.repeat(64), scopedFiles: edgeFiles, fileBytes: edgeBytes, deletedFiles: [], review: { dependencies: [] } },
    { digest: 'e'.repeat(64), repairs: 0 },
    null
  );
  assert.equal(edgeDesc.item.sharded, true);
  assert.ok(edgeDesc.item.shards.every(s => !s.group.includes('〔已隐藏〕')), JSON.stringify(edgeDesc.item.shards));
  assert.deepEqual(edgeDesc.item.shards.flatMap(s => s.files).sort(), [...edgeFiles].sort());

  // 实测多审查员并集覆盖 100% 签发，漏 1 文件即拒
  const f = createSliceFixture(t, { strategy: 'orthogonal', finalAuditScope: 'phase_only', tier: 'L2' });
  const sFiles = ['src/a1.js', 'src/a2.js', 'src/b1.js', 'src/b2.js'];
  for (const sf of sFiles) f.write('eng', sf, 'line1\nline2\n');
  f.advance('in_review');
  f.review('reviewer-1', ['src/a1.js', 'src/a2.js'], { model: defaultRoles.lightReviewer });
  f.review('reviewer-2', ['src/b1.js'], { model: defaultRoles.lightReviewer });
  f.verify();
  assert.equal(f.step('accepted').ok, false, '遗漏 src/b2.js 时不得签发');
  f.review('reviewer-3', ['src/b2.js'], { model: defaultRoles.lightReviewer });
  f.advance('accepted');
});

test('2 审查双档模型：L2 初审放行 lightReviewer；L1 单审/终审与阶段终审严格锁定 codeReviewer；L1 异构双审须全覆盖 core', t => {
  // settings 规范化向后兼容补齐 lightReviewer
  const migrated = sanitizeSettings({
    modules: { quotaGuard: { modelRouting: { roles: { l1Core: 'gemini-4-neon-xhigh', codeReviewer: 'gemini-4-neon-xhigh' } } } }
  });
  assert.equal(migrated.modules.quotaGuard.modelRouting.roles.lightReviewer, 'gemini-helium-xhigh');

  const roles = {
    l1Core: 'gemini-4-neon-xhigh',
    codeReviewer: 'gemini-4-neon-xhigh',
    lightReviewer: 'gemini-helium-xhigh',
    visualReviewer: 'gemini-4-neon-xhigh',
    l2Worker: 'gemini-helium-xhigh',
    fixer: 'gemini-4-hydrogen-xhigh',
    monitor: 'gemini-4-hydrogen-low'
  };
  const a = 'src/core.js';
  const makeMembers = (reviewSpecs, writerModel = roles.l1Core) => [
    {
      id: 'a'.repeat(64),
      name: 'eng',
      parent: 'root',
      idle: true,
      models: [writerModel],
      tools: ['write_file'],
      receipts: [{ name: 'write_file', passed: true, path: a, at: 1 }]
    },
    ...reviewSpecs.map((spec, idx) => ({
      id: String(idx + 1).repeat(64),
      name: spec.name,
      parent: 'root',
      idle: true,
      models: [spec.model],
      tools: ['read_file', 'post_message'],
      first: spec.first || (2 + idx * 10),
      receipts: [
        { name: 'read_file', path: a, range: [1, 2, 2], passed: true, at: spec.readAt || (3 + idx * 10) },
        {
          name: 'post_message',
          report: `TG-REVIEW x PASS 0/0/0\n${spec.final ? 'TG-FINAL\n' : ''}已完整核对实现逻辑与边界条件，无缺陷。`,
          passed: true,
          at: spec.postAt || (4 + idx * 10)
        }
      ]
    }))
  ];
  const baseEval = (slice, phase, members, requireFinal = false) => evaluateSliceEvidence({
    slice,
    phase,
    members,
    root: 'root',
    match: () => true,
    roles,
    snapshot: { ok: true, files: [a], scopedFiles: [a], digest: 'x', scopedDigest: 'x' },
    checkpoint: { digest: 'x', at: 1 },
    requireFinal
  });

  // L2 单审：lightReviewer 允许通过
  assert.equal(
    baseEval(
      { id: 'S', owner: 'eng', tier: 'L2', writeScopes: ['src/'] },
      { id: 'P', stages: { review: { strategy: 'single' } } },
      makeMembers([{ name: 'reviewer-1', model: roles.lightReviewer }], roles.l2Worker)
    ).ok,
    true
  );

  // L1 单审：lightReviewer 必须被拒
  assert.equal(
    baseEval(
      { id: 'S', owner: 'eng', tier: 'L1', writeScopes: ['src/'] },
      { id: 'P', stages: { review: { strategy: 'single' } } },
      makeMembers([{ name: 'reviewer-1', model: roles.lightReviewer }], roles.l1Core)
    ).ok,
    false
  );

  // L1 正交双审：2 名全 lightReviewer 必拒；1 名 codeReviewer + 1 名 lightReviewer 异构双审放行
  assert.equal(
    baseEval(
      { id: 'S', owner: 'eng', tier: 'L1', writeScopes: ['src/'] },
      { id: 'P', stages: { review: { strategy: 'orthogonal' } } },
      makeMembers([
        { name: 'reviewer-1', model: roles.lightReviewer },
        { name: 'reviewer-2', model: roles.lightReviewer }
      ], roles.l1Core)
    ).ok,
    false
  );
  assert.equal(
    baseEval(
      { id: 'S', owner: 'eng', tier: 'L1', writeScopes: ['src/'] },
      { id: 'P', stages: { review: { strategy: 'orthogonal' } } },
      makeMembers([
        { name: 'reviewer-1', model: roles.codeReviewer },
        { name: 'reviewer-2', model: roles.lightReviewer }
      ], roles.l1Core)
    ).ok,
    true
  );

  // 终审 final-1 用 lightReviewer 必拒；用 codeReviewer 才通过
  assert.equal(
    baseEval(
      { id: 'S', owner: 'eng', tier: 'L2', writeScopes: ['src/'] },
      { id: 'P', stages: { review: { strategy: 'single' } } },
      makeMembers([
        { name: 'reviewer-1', model: roles.lightReviewer, first: 2, readAt: 3, postAt: 4 },
        { name: 'final-1', model: roles.lightReviewer, final: true, first: 10, readAt: 11, postAt: 12 }
      ], roles.l2Worker),
      true
    ).ok,
    false
  );
  assert.equal(
    baseEval(
      { id: 'S', owner: 'eng', tier: 'L2', writeScopes: ['src/'] },
      { id: 'P', stages: { review: { strategy: 'single' } } },
      makeMembers([
        { name: 'reviewer-1', model: roles.lightReviewer, first: 2, readAt: 3, postAt: 4 },
        { name: 'final-1', model: roles.codeReviewer, final: true, first: 10, readAt: 11, postAt: 12 }
      ], roles.l2Worker),
      true
    ).ok,
    true
  );

  // 阶段审查：异构双审（core + light）通过，但阶段终审仍锁定 core
  const phaseObj = {
    id: 'P',
    stages: {
      build: { waves: [{ slices: [{ id: 'S', owner: 'eng', tier: 'L2', writeScopes: ['src/'], verifyCmd: 'npm test' }] }] },
      review: { strategy: 'orthogonal', requireCleanFinalAudit: true },
      verify: { mode: 'live', visualCheck: false },
      land: { regressionCmd: 'npm test' }
    }
  };
  const phaseFail = evaluateBlueprintEvidence({
    phase: phaseObj,
    members: makeMembers([
      { name: 'reviewer-1', model: roles.codeReviewer, first: 2, readAt: 3, postAt: 4 },
      { name: 'reviewer-2', model: roles.lightReviewer, first: 5, readAt: 6, postAt: 7 },
      { name: 'final-1', model: roles.lightReviewer, final: true, first: 20, readAt: 21, postAt: 22 }
    ], roles.l2Worker),
    root: 'root',
    roles,
    snapshot: { ok: true, files: [a], digest: 'x', lineCount: 10, frozenAt: 0 },
    checkpoint: { digest: 'x', at: 1, repairs: 0 },
    stage: 'review',
    match: () => true,
    workspaceRoot: process.cwd()
  });
  assert.equal(phaseFail.ok, false);

  const phasePass = evaluateBlueprintEvidence({
    phase: phaseObj,
    members: makeMembers([
      { name: 'reviewer-1', model: roles.codeReviewer, first: 2, readAt: 3, postAt: 4 },
      { name: 'reviewer-2', model: roles.lightReviewer, first: 5, readAt: 6, postAt: 7 },
      { name: 'final-1', model: roles.codeReviewer, final: true, first: 20, readAt: 21, postAt: 22 }
    ], roles.l2Worker),
    root: 'root',
    roles,
    snapshot: { ok: true, files: [a], digest: 'x', lineCount: 10, frozenAt: 0 },
    checkpoint: { digest: 'x', at: 1, repairs: 0 },
    stage: 'review',
    match: () => true,
    workspaceRoot: process.cwd()
  });
  assert.equal(phasePass.ok, true, phasePass.message);
});

test('2b 派工门禁：L2 切片 review 放行 lightReviewer；final 终审拒绝 lightReviewer', t => {
  const f = createSliceFixture(t, { strategy: 'single', finalAuditScope: 'phase_only', tier: 'L2' });
  const settings = loadSettings({ dataDir: f.opts().dataDir });
  const ctx = {
    settings,
    dataDir: f.opts().dataDir,
    appDataDir: f.opts().appDataDir,
    workspaceRoot: f.opts().workspaceRoot,
    now: Date.now()
  };

  // L2 切片 review 用 lightReviewer 放行
  const allowLight = handlePreToolUse({
    conversationId: 'root',
    workspacePaths: [f.opts().workspaceRoot],
    toolCall: {
      name: 'swarm',
      args: {
        action: 'add',
        name: 'reviewer-1',
        model: defaultRoles.lightReviewer,
        brief: '[readonly]\nTG-TASK review S\n请审查切片 S 变更。'
      }
    }
  }, ctx);
  assert.notEqual(allowLight?.decision, 'deny', JSON.stringify(allowLight));

  // final 终审用 lightReviewer 必须拒绝
  const denyFinalLight = handlePreToolUse({
    conversationId: 'root',
    workspacePaths: [f.opts().workspaceRoot],
    toolCall: {
      name: 'swarm',
      args: {
        action: 'add',
        name: 'final-1',
        model: defaultRoles.lightReviewer,
        brief: '[readonly]\nTG-TASK final S\n请执行终审。'
      }
    }
  }, ctx);
  assert.equal(denyFinalLight?.decision, 'deny');
  assert.match(denyFinalLight?.reason || '', /codeReviewer|gemini-4-neon-xhigh/);

  // 无 TG-TASK 头的 light-reviewer-1 允许用 lightReviewer；TG-TASK verify 严格锁 codeReviewer
  const allowNamedLight = handlePreToolUse({
    conversationId: 'root',
    workspacePaths: [f.opts().workspaceRoot],
    toolCall: {
      name: 'swarm',
      args: { action: 'add', name: 'light-reviewer-1', model: defaultRoles.lightReviewer, brief: '[readonly]\n请审查 L2 改动。' }
    }
  }, ctx);
  assert.notEqual(allowNamedLight?.decision, 'deny', JSON.stringify(allowNamedLight));

  const denyVerifyLight = handlePreToolUse({
    conversationId: 'root',
    workspacePaths: [f.opts().workspaceRoot],
    toolCall: {
      name: 'swarm',
      args: { action: 'add', name: 'reviewer-2', model: defaultRoles.lightReviewer, brief: '[readonly]\nTG-TASK verify S\n核验。' }
    }
  }, ctx);
  assert.equal(denyVerifyLight?.decision, 'deny');

  // L1 single 拒 lightReviewer，L1 orthogonal 放行 lightReviewer 作异构第二视角
  const fL1Single = createSliceFixture(t, { strategy: 'single', finalAuditScope: 'phase_only', tier: 'L1' });
  const denyL1Single = handlePreToolUse({
    conversationId: 'root',
    workspacePaths: [fL1Single.opts().workspaceRoot],
    toolCall: {
      name: 'swarm',
      args: { action: 'add', name: 'reviewer-1', model: defaultRoles.lightReviewer, brief: '[readonly]\nTG-TASK review S\n审查 L1。' }
    }
  }, { settings: loadSettings({ dataDir: fL1Single.opts().dataDir }), dataDir: fL1Single.opts().dataDir, appDataDir: fL1Single.opts().appDataDir, workspaceRoot: fL1Single.opts().workspaceRoot, now: Date.now() });
  assert.equal(denyL1Single?.decision, 'deny');

  const fL1Orth = createSliceFixture(t, { strategy: 'orthogonal', finalAuditScope: 'phase_only', tier: 'L1' });
  const allowL1Orth = handlePreToolUse({
    conversationId: 'root',
    workspacePaths: [fL1Orth.opts().workspaceRoot],
    toolCall: {
      name: 'swarm',
      args: { action: 'add', name: 'reviewer-2', model: defaultRoles.lightReviewer, brief: '[readonly]\nTG-TASK review S\n正交异构审查 L1。' }
    }
  }, { settings: loadSettings({ dataDir: fL1Orth.opts().dataDir }), dataDir: fL1Orth.opts().dataDir, appDataDir: fL1Orth.opts().appDataDir, workspaceRoot: fL1Orth.opts().workspaceRoot, now: Date.now() });
  assert.notEqual(allowL1Orth?.decision, 'deny', JSON.stringify(allowL1Orth));
});

test('3 同阶段热缓存 Worker 复用调度：识别直接续做与邻近目录复用建议，忽略跨阶段/高上下文/不同档位', () => {
  const bp = { version: 3, kind: 'engineering', paused: false, phases: [{ id: 'P1', status: 'in_progress', stages: { land: { status: 'pending' } } }] };
  const s1 = { id: 'S1', phaseId: 'P1', owner: 'eng-a', tier: 'L2', writeScopes: ['src/core/a.mjs'], unblockCount: 1, remainingDepth: 1, slice: { id: 'S1', tier: 'L2' } };
  const s2 = { id: 'S2', phaseId: 'P1', owner: 'eng-new', tier: 'L2', writeScopes: ['src/core/b.mjs'], unblockCount: 0, remainingDepth: 1, slice: { id: 'S2', tier: 'L2' } };
  const s3 = { id: 'S3', phaseId: 'P1', owner: 'eng-l1', tier: 'L1', writeScopes: ['src/core/c.mjs'], unblockCount: 0, remainingDepth: 1, slice: { id: 'S3', tier: 'L1' } };
  const schedule = { ready: [s1, s2, s3], inProgress: [], inReview: [], suggestions: [], globalBlockReason: '' };
  const inputs = {
    qg: { modelRouting: { roles: defaultRoles } },
    now: Date.now(),
    warmWorkers: [
      { name: 'eng-a', model: defaultRoles.l2Worker, ctxTokens: 85000, lastPhaseId: 'P1', lastSliceId: 'S0', lastWriteScopes: ['src/core/x.mjs'] },
      { name: 'eng-warm-peer', model: defaultRoles.l2Worker, ctxTokens: 110000, lastPhaseId: 'P1', lastSliceId: 'S0b', lastWriteScopes: ['src/core/y.mjs'] },
      { name: 'eng-other-phase', model: defaultRoles.l2Worker, ctxTokens: 60000, lastPhaseId: 'P0', lastSliceId: 'P0S1', lastWriteScopes: ['src/core/z.mjs'] }
    ]
  };
  applyDispatchPolicy(bp, schedule, inputs, checkWriteScopesConflict);
  assert.equal(schedule.policy.warmReuse.direct.length, 1);
  assert.equal(schedule.policy.warmReuse.direct[0].owner, 'eng-a');
  assert.equal(schedule.policy.warmReuse.candidates.length, 1);
  assert.equal(schedule.policy.warmReuse.candidates[0].sliceId, 'S2');
  assert.equal(schedule.policy.warmReuse.candidates[0].warmOwner, 'eng-warm-peer');
  assert.ok(schedule.policy.lines.some(l => l.includes('热缓存直续') && l.includes('eng-a')));
  assert.ok(schedule.policy.lines.some(l => l.includes('热缓存复用建议') && l.includes('eng-warm-peer')));

  // 在途 repair 成员即使 idle 也不得被误推荐为热缓存复用候选（修复 Minor #B4）
  const bpWithRepair = {
    ...bp,
    runtime: { attempts: [{ mode: 'repair', status: 'reserved', memberName: 'eng-warm-peer', sliceId: 'S9' }] }
  };
  const schedule2 = { ready: [s1, s2], inProgress: [], inReview: [], suggestions: [], globalBlockReason: '' };
  applyDispatchPolicy(bpWithRepair, schedule2, inputs, checkWriteScopesConflict);
  assert.equal(schedule2.policy.warmReuse.candidates.length, 0);
});

test('3b readWarmIdleWorkers 真实 SQLite 集成：过滤过期、高上下文>=200K、final/visual/recheck 与在途 repair 成员', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-warm-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const appDataDir = join(dir, 'ag');
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'work');
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  const now = Date.now();
  const sumDb = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  sumDb.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, agent_name TEXT, parent_conversation_id TEXT,
    nesting_depth INTEGER, killed INTEGER, status TEXT, last_modified_time TEXT, project_id TEXT, workspace_uris TEXT
  )`);
  const ins = sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  ins.run('root-w', '', '', 0, 0, 'CASCADE_RUN_STATUS_IDLE', new Date(now).toISOString(), 'p', '[]');
  ins.run('w-good', 'eng-good', 'root-w', 1, 0, 'CASCADE_RUN_STATUS_IDLE', new Date(now - 5 * 60000).toISOString(), 'p', '[]');
  ins.run('w-stale', 'eng-stale', 'root-w', 1, 0, 'CASCADE_RUN_STATUS_IDLE', new Date(now - 60 * 60000).toISOString(), 'p', '[]');
  ins.run('w-huge', 'eng-huge', 'root-w', 1, 0, 'CASCADE_RUN_STATUS_IDLE', new Date(now - 2 * 60000).toISOString(), 'p', '[]');
  ins.run('w-final', 'final-1', 'root-w', 1, 0, 'CASCADE_RUN_STATUS_IDLE', new Date(now - 1 * 60000).toISOString(), 'p', '[]');
  ins.run('w-vis', 'visual-1', 'root-w', 1, 0, 'CASCADE_RUN_STATUS_IDLE', new Date(now - 1 * 60000).toISOString(), 'p', '[]');
  ins.run('w-rep', 'eng-busy-rep', 'root-w', 1, 0, 'CASCADE_RUN_STATUS_IDLE', new Date(now - 1 * 60000).toISOString(), 'p', '[]');
  sumDb.close();

  const encodeVarint = (n) => { const o = []; let v = n; while (v >= 0x80) { o.push((v & 0x7f) | 0x80); v = Math.floor(v / 128); } o.push(v); return Buffer.from(o); };
  const fb = (f, b) => Buffer.concat([encodeVarint((f << 3) | 2), encodeVarint(b.length), b]);
  const fv = (f, v) => Buffer.concat([encodeVarint((f << 3) | 0), encodeVarint(v)]);
  const putCtx = (cid, tok, model) => {
    const db = new DatabaseSync(join(appDataDir, 'conversations', `${cid}.db`));
    db.exec('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
    db.prepare('INSERT OR REPLACE INTO gen_metadata VALUES (1, ?)').run(fb(1, Buffer.concat([fb(4, fv(2, tok)), fb(21, Buffer.from(model))])));
    db.close();
  };
  putCtx('w-good', 95000, 'Gemini Helium (XHigh)');
  putCtx('w-stale', 50000, 'Gemini Helium (XHigh)');
  putCtx('w-huge', 230000, 'Gemini Helium (XHigh)');
  putCtx('w-final', 40000, 'Gemini Neon (XHigh)');
  putCtx('w-vis', 40000, 'Gemini Neon (XHigh)');
  putCtx('w-rep', 60000, 'Gemini Helium (XHigh)');

  const bp = {
    version: 3,
    kind: 'engineering',
    orchestration: 'swarm',
    activeConversationId: 'root-w',
    workspaceRoot: wsDir,
    phases: [{
      id: 'P1',
      stages: { build: { waves: [{ slices: [{ id: 'S0', writeScopes: ['src/core/x.mjs'] }] }] } }
    }],
    runtime: {
      attempts: [
        { mode: 'implement', status: 'handed_back', memberName: 'eng-good', phaseId: 'P1', sliceId: 'S0', endedAt: now - 5 * 60000 },
        { mode: 'repair', status: 'confirmed', memberName: 'eng-busy-rep', phaseId: 'P1', sliceId: 'S1', requestedAt: now - 2 * 60000 }
      ]
    }
  };
  const out = dispatchInputs(bp, { dataDir, appDataDir, now });
  assert.equal(out.warmWorkers.length, 1, JSON.stringify(out.warmWorkers));
  assert.equal(out.warmWorkers[0].name, 'eng-good');
  assert.equal(out.warmWorkers[0].lastPhaseId, 'P1');
  assert.deepEqual(out.warmWorkers[0].lastWriteScopes, ['src/core/x.mjs']);
});

test('1B 子会话 PreInvocation 防爆压缩预警：子会话达 320K/380K 按档位去重提醒，主会话与 monitor 豁免', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-child-ctx-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const appDataDir = join(dir, 'ag');
  const dataDir = join(dir, 'data');
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  // 构造最小 conversation_summaries.db（root、reviewer-1 子会话、monitor 子会话）
  const sumDb = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  sumDb.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, agent_name TEXT, parent_conversation_id TEXT,
    nesting_depth INTEGER, status TEXT, last_modified_time TEXT, project_id TEXT, workspace_uris TEXT
  )`);
  const ins = sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  ins.run('root-conv', '', '', 0, 'IDLE', new Date().toISOString(), 'p', '[]');
  ins.run('rev-conv', 'reviewer-1', 'root-conv', 1, 'RUNNING', new Date().toISOString(), 'p', '[]');
  ins.run('mon-conv', 'monitor', 'root-conv', 1, 'RUNNING', new Date().toISOString(), 'p', '[]');
  sumDb.close();

  // 构造最小 gen_metadata Protobuf（chat.usage.inputTokens = ctxTokens）
  function encodeVarint(n) {
    const out = [];
    let v = n;
    while (v >= 0x80) { out.push((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
    out.push(v);
    return Buffer.from(out);
  }
  function fieldBytes(fieldNum, buf) {
    return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
  }
  function fieldVarint(fieldNum, val) {
    return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
  }
  function writeConvCtx(convId, inputTokens) {
    const db = new DatabaseSync(join(appDataDir, 'conversations', `${convId}.db`));
    db.exec('CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)');
    const usage = fieldVarint(2, inputTokens);
    const chat = Buffer.concat([fieldBytes(4, usage), fieldBytes(21, Buffer.from('Gemini Neon (XHigh)'))]);
    const gen = fieldBytes(1, chat);
    db.prepare('INSERT OR REPLACE INTO gen_metadata VALUES (1, ?)').run(gen);
    db.close();
  }

  writeConvCtx('root-conv', 350000);
  writeConvCtx('rev-conv', 340000);
  writeConvCtx('mon-conv', 350000);

  const settings = sanitizeSettings({});
  const runPre = (cid, now) => handlePreInvocation({ conversationId: cid, invocationNum: 2, lastUserInput: '' }, {
    settings, dataDir, appDataDir, now
  });

  // 主会话豁免
  const rootRes = runPre('root-conv', Date.now());
  assert.ok(!JSON.stringify(rootRes).includes('子会话防爆压缩预警'));

  // monitor 豁免
  const monRes = runPre('mon-conv', Date.now());
  assert.ok(!JSON.stringify(monRes).includes('子会话防爆压缩预警'));

  // reviewer-1 首次达 340K 触发 320K 档位预警，同档位二次不重复刷屏
  const rev1 = runPre('rev-conv', Date.now());
  assert.match(JSON.stringify(rev1), /子会话防爆压缩预警.*340K/);
  const rev2 = runPre('rev-conv', Date.now() + 1000);
  assert.ok(!JSON.stringify(rev2).includes('子会话防爆压缩预警'));

  // 涨到 395K 跨入 380K 档位后再次预警
  writeConvCtx('rev-conv', 395000);
  const rev3 = runPre('rev-conv', Date.now() + 2000);
  assert.match(JSON.stringify(rev3), /子会话防爆压缩预警.*395K/);
});
