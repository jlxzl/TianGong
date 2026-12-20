import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import {
  advanceBlueprintStage,
  computeBlueprintHash,
  grantSliceRepair,
  initBlueprint,
  matchPathToScopes as match,
  readBlueprint,
  reviseBlueprint,
  setBlueprintPaused,
  validateBlueprint
} from '../src/core/blueprint.mjs';
import { sliceEvidenceKey, verifyStoredDelivery } from '../src/core/blueprint-evidence.mjs';
import { loadSettings } from '../src/core/settings.mjs';
import { resolve } from 'node:path';
import { captureScopedBlueprintSnapshot } from '../src/core/blueprint-snapshot.mjs';
import { getStateKey, markStateKey } from '../src/core/state.mjs';

function makeTempEnv(t, prefix = 'tg-scope-own-') {
  const base = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const workspaceRoot = join(base, 'work');
  const dataDir = join(base, 'data');
  const appDataDir = join(base, 'ag');
  for (const dir of [workspaceRoot, dataDir, appDataDir]) mkdirSync(dir, { recursive: true });
  execFileSync('git', ['-C', workspaceRoot, 'init', '-q'], { windowsHide: true });
  execFileSync('git', ['-C', workspaceRoot, 'config', 'user.email', 'test@example.com'], { windowsHide: true });
  execFileSync('git', ['-C', workspaceRoot, 'config', 'user.name', 'Tester'], { windowsHide: true });
  return { base, workspaceRoot, dataDir, appDataDir, conversationId: 'root-scope-test' };
}

function makeSlice(id, extra = {}) {
  return {
    id,
    title: `切片 ${id}`,
    owner: `dev-${id.toLowerCase()}`,
    tier: 'L1',
    kind: 'implementation',
    writeScopes: [`src/${id}.js`],
    inputs: [],
    dependsOn: [],
    requires: [],
    producesContracts: [],
    resources: [],
    verifyCmd: `node --test test/${id}.test.mjs`,
    ...extra
  };
}

function makePhase(id, slices, extra = {}) {
  return {
    id,
    title: `阶段 ${id}`,
    requires: extra.requires || [],
    stages: {
      freeze: { sharedFiles: extra.sharedFiles || [], contracts: extra.contracts || [] },
      build: {
        waves: slices.map((slice, idx) => ({
          id: `W${idx}`,
          title: `Wave ${idx}`,
          slices: [slice]
        }))
      },
      review: { invariants: ['关键不变量核验'], requireCleanFinalAudit: false },
      verify: { mode: 'live', entryPoints: ['node verify.mjs'], scenarios: ['主链路验证'] },
      land: { regressionCmd: 'node --test test/all.test.mjs' }
    }
  };
}

function makeBlueprint(phases) {
  return {
    version: 3,
    kind: 'engineering',
    orchestration: 'swarm',
    acceptanceVersion: 1,
    projectTitle: '文件所有权与失效回归测试',
    goal: '验证跨切片写范围重叠拦截、合规修订、局部锁文件收敛、已落地跨阶段演进与暂停态看门狗静默',
    envCheck: { checked: true, available: ['node'], gaps: [] },
    phases
  };
}

test('静态体检硬拦截同阶段有序重叠、未认领 freeze.sharedFiles 重叠及无 landed 跨阶段重叠，仅放行显式 landed 跨阶段演进', () => {
  // 1) 同阶段存在先后依赖仍共享 Bozhon.Auth.sln -> 必拒
  const samePhaseOverlap = makeBlueprint([
    makePhase('P1', [
      makeSlice('P1-S1', {
        kind: 'freeze',
        writeScopes: ['libs/Auth/Auth.sln', 'libs/Auth/src/Abstractions/**'],
        producesContracts: ['auth-abs']
      }),
      makeSlice('P1-S6', {
        kind: 'integration',
        writeScopes: ['libs/Auth/tests/**', 'libs/Auth/Auth.sln'],
        dependsOn: ['P1-S1'],
        requires: ['contract:auth-abs']
      })
    ])
  ]);
  const r1 = validateBlueprint(samePhaseOverlap);
  assert.equal(r1.ok, false);
  assert.ok(r1.errors.some((e) => e.includes('同阶段写范围重叠') && e.includes('P1-S1') && e.includes('P1-S6')), JSON.stringify(r1.errors));

  // 2) 未被 freeze 切片完整认领的阶段级 freeze.sharedFiles 与同阶段切片重叠 -> 必拒（含仅部分覆盖目录场景）
  const sharedOverlap = makeBlueprint([
    makePhase('P1', [
      makeSlice('P1-S1', { writeScopes: ['src/shared.ts', 'src/mod.ts'] })
    ], { sharedFiles: ['src/shared.ts'] })
  ]);
  const rShared = validateBlueprint(sharedOverlap);
  assert.equal(rShared.ok, false);
  assert.ok(rShared.errors.some((e) => e.includes('freeze.sharedFiles') && e.includes('P1-S1')), JSON.stringify(rShared.errors));

  const partialFreezeShared = makeBlueprint([
    makePhase('P1', [
      makeSlice('P1-F', { kind: 'freeze', writeScopes: ['src/shared/a.ts'] }),
      makeSlice('P1-S1', { writeScopes: ['src/shared/b.ts'], dependsOn: ['P1-F'] })
    ], { sharedFiles: ['src/shared/'] })
  ]);
  const rPartialShared = validateBlueprint(partialFreezeShared);
  assert.equal(rPartialShared.ok, false);
  assert.ok(rPartialShared.errors.some((e) => e.includes('freeze.sharedFiles') && e.includes('P1-S1')), JSON.stringify(rPartialShared.errors));

  // 父目录穿越型 sharedFiles 不得被 freeze 切片误判覆盖
  const dotDotShared = makeBlueprint([
    makePhase('P1', [
      makeSlice('P1-F', { kind: 'freeze', writeScopes: ['src/shared/**'] }),
      makeSlice('P1-S1', { writeScopes: ['src/shared/../other.ts'], dependsOn: ['P1-F'] })
    ], { sharedFiles: ['src/shared/../other.ts'] })
  ]);
  const rDotDotShared = validateBlueprint(dotDotShared);
  assert.equal(rDotDotShared.ok, false);
  assert.ok(rDotDotShared.errors.some((e) => e.includes('freeze.sharedFiles') && e.includes('P1-S1')), JSON.stringify(rDotDotShared.errors));

  // 3) 跨阶段无 landed:P1（仅 dependsOn/contract）共享文件 -> 必拒
  const crossPhaseNoLanded = makeBlueprint([
    makePhase('P1', [
      makeSlice('P1-S1', {
        kind: 'freeze',
        writeScopes: ['libs/Auth/verify.mjs'],
        producesContracts: ['c-p1']
      })
    ]),
    makePhase('P2', [
      makeSlice('P2-S1', {
        writeScopes: ['libs/Auth/verify.mjs'],
        dependsOn: ['P1-S1'],
        requires: ['contract:c-p1']
      })
    ])
  ]);
  const r2 = validateBlueprint(crossPhaseNoLanded);
  assert.equal(r2.ok, false);
  assert.ok(r2.errors.some((e) => e.includes('跨阶段重叠写范围') && e.includes('landed:P1')), JSON.stringify(r2.errors));

  // 4) 跨阶段显式依赖 landed:P1 演进同一文件 -> 放行
  const crossPhaseLanded = makeBlueprint([
    makePhase('P1', [
      makeSlice('P1-S1', {
        kind: 'freeze',
        writeScopes: ['libs/Auth/verify.mjs'],
        producesContracts: ['c-p1']
      })
    ]),
    makePhase('P2', [
      makeSlice('P2-S1', {
        writeScopes: ['libs/Auth/verify.mjs'],
        dependsOn: ['P1-S1'],
        requires: ['landed:P1']
      })
    ])
  ]);
  const r3 = validateBlueprint(crossPhaseLanded);
  assert.equal(r3.ok, true, JSON.stringify(r3.errors));
});

test('reviseBlueprint 修订 writeScopes/inputs 时归一化防哈希漂移，并硬拒重叠、空数组、穿越路径与全仓通配', (t) => {
  const env = makeTempEnv(t);
  const proof = createBlueprintProof(env);
  const bpInput = makeBlueprint([
    makePhase('P1', [
      makeSlice('S1', { writeScopes: ['src/a.js'] }),
      makeSlice('S2', { writeScopes: ['src/b.js'], dependsOn: ['S1'] })
    ])
  ]);
  const init = initBlueprint(bpInput, proof.opts());
  assert.equal(init.ok, true, JSON.stringify(init.validation));

  const bp0 = readBlueprint(init.blueprintPath);
  const badCases = [
    { writeScopes: ['src/a.js', 'src/b.js'] },
    { writeScopes: [] },
    { writeScopes: ['**/*'] },
    { writeScopes: ['././*'] },
    { writeScopes: ['../outside.js'] },
    { writeScopes: ['/abs/path.js'] }
  ];
  for (const patch of badCases) {
    const res = reviseBlueprint({
      ...proof.opts(),
      dryRun: true,
      revision: { base: bp0.approvalHash, reason: '非法范围测试', changes: [{ sliceId: 'S2', ...patch }] }
    });
    assert.equal(res.ok, false, JSON.stringify(patch));
  }

  // 含 ./ 与反斜杠的合法路径先归一化再算签名，落盘后 approvalHash 必须与磁盘计算完全一致
  const goodRevision = {
    base: bp0.approvalHash,
    reason: '细化 S2 写范围并补充只读输入',
    changes: [{ sliceId: 'S2', writeScopes: ['./src\\b.js', 'src/./b-helper.js'], inputs: ['./src/a.js'] }]
  };
  const preview = reviseBlueprint({ ...proof.opts(), dryRun: true, revision: goodRevision });
  assert.equal(preview.ok, true, preview.message);
  assert.equal(reviseBlueprint({ ...proof.opts(), dryRun: false, revision: goodRevision }).ok, false);

  const rootTranscriptPath = join(env.appDataDir, 'brain', env.conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
  mkdirSync(dirname(rootTranscriptPath), { recursive: true });
  appendFileSync(
    rootTranscriptPath,
    JSON.stringify({
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date().toISOString(),
      content: `<USER_REQUEST>批准调度修订 ${preview.signature}</USER_REQUEST>`
    }) + '\n'
  );
  const applied = reviseBlueprint({ ...proof.opts(), dryRun: false, revision: goodRevision });
  assert.equal(applied.ok, true, applied.message);
  const bp1 = readBlueprint(init.blueprintPath);
  assert.equal(bp1.approvalHash, computeBlueprintHash(bp1));
  const s2 = bp1.phases[0].stages.build.waves[1].slices[0];
  assert.deepEqual(s2.writeScopes, ['src/b.js', 'src/b-helper.js']);
  assert.deepEqual(s2.inputs, ['src/a.js']);
});

test('局部快照锁文件作用域收敛：无关兄弟子项目锁变更不污染后端切片，大小写混排同子树与根锁仍精确失效，**/* 回退全仓', (t) => {
  const env = makeTempEnv(t);
  const backendFile = join(env.workspaceRoot, 'libs/Auth/Core.cs');
  const feFile = join(env.workspaceRoot, 'Tools/Web/src/index.ts');
  const feLock = join(env.workspaceRoot, 'Tools/Web/pnpm-lock.yaml');
  for (const f of [backendFile, feFile, feLock]) mkdirSync(dirname(f), { recursive: true });
  writeFileSync(backendFile, 'public class Core {}\n');
  writeFileSync(feFile, 'export const v = 1;\n');
  writeFileSync(feLock, 'lockfileVersion: 9.0\nv: 1\n');
  execFileSync('git', ['-C', env.workspaceRoot, 'add', '.'], { windowsHide: true });
  execFileSync('git', ['-C', env.workspaceRoot, 'commit', '-q', '-m', 'init'], { windowsHide: true });
  writeFileSync(backendFile, 'public class Core { public int A => 1; }\n');
  writeFileSync(feFile, 'export const v = 2;\n');

  const snapBackendBefore = captureScopedBlueprintSnapshot(env.workspaceRoot, { scopes: ['libs/Auth/**'], inputs: [], match });
  // 小写 scope 对应大写 Tools/Web 目录，仍须命中 Tools/Web/pnpm-lock.yaml
  const snapFeBefore = captureScopedBlueprintSnapshot(env.workspaceRoot, { scopes: ['tools/web/src/**'], inputs: [], match });
  const snapWildcardAll = captureScopedBlueprintSnapshot(env.workspaceRoot, { scopes: ['**/*'], inputs: [], match });
  assert.equal(snapBackendBefore.ok, true);
  assert.equal(snapFeBefore.ok, true);
  assert.equal(snapWildcardAll.isFullFallback, true);
  assert.equal(snapBackendBefore.review.dependencies.includes('Tools/Web/pnpm-lock.yaml'), false);
  assert.equal(snapFeBefore.review.dependencies.includes('Tools/Web/pnpm-lock.yaml'), true);

  writeFileSync(feLock, 'lockfileVersion: 9.0\nv: 2\n');
  const snapBackendAfterFeLock = captureScopedBlueprintSnapshot(env.workspaceRoot, { scopes: ['libs/Auth/**'], inputs: [], match });
  const snapFeAfterFeLock = captureScopedBlueprintSnapshot(env.workspaceRoot, { scopes: ['tools/web/src/**'], inputs: [], match });
  assert.equal(snapBackendAfterFeLock.scopedDigest, snapBackendBefore.scopedDigest);
  assert.notEqual(snapFeAfterFeLock.scopedDigest, snapFeBefore.scopedDigest);

  const rootLock = join(env.workspaceRoot, 'package-lock.json');
  writeFileSync(rootLock, '{"lockfileVersion":3}\n');
  execFileSync('git', ['-C', env.workspaceRoot, 'add', 'package-lock.json'], { windowsHide: true });
  const snapWithRootLock1 = captureScopedBlueprintSnapshot(env.workspaceRoot, { scopes: ['libs/Auth/**'], inputs: [], match });
  assert.equal(snapWithRootLock1.review.dependencies.includes('package-lock.json'), true);
  writeFileSync(rootLock, '{"lockfileVersion":3,"rev":2}\n');
  const snapWithRootLock2 = captureScopedBlueprintSnapshot(env.workspaceRoot, { scopes: ['libs/Auth/**'], inputs: [], match });
  assert.notEqual(snapWithRootLock2.scopedDigest, snapWithRootLock1.scopedDigest);
});

test('已 landed 阶段跨阶段合法演进放行，但未派工、暂存区篡改、契约消费漂移与缺上下文历史记录均严格拒绝', (t) => {
  const env = makeTempEnv(t);
  const proof = createBlueprintProof(env);
  const bpInput = makeBlueprint([
    makePhase('P1', [
      makeSlice('P1-S1', {
        kind: 'freeze',
        writeScopes: ['libs/verify.mjs', 'libs/core.mjs'],
        producesContracts: ['p1-ready']
      })
    ]),
    makePhase('P2', [
      makeSlice('P2-S1', {
        writeScopes: ['libs/verify.mjs'],
        dependsOn: ['P1-S1'],
        requires: ['landed:P1']
      })
    ])
  ]);
  const coreFile = join(env.workspaceRoot, 'libs/core.mjs');
  mkdirSync(dirname(coreFile), { recursive: true });
  writeFileSync(coreFile, 'export const core = 1;\n');
  execFileSync('git', ['-C', env.workspaceRoot, 'add', 'libs/core.mjs'], { windowsHide: true });
  execFileSync('git', ['-C', env.workspaceRoot, 'commit', '-q', '-m', 'seed core'], { windowsHide: true });

  const init = initBlueprint(bpInput, proof.opts());
  assert.equal(init.ok, true, JSON.stringify(init.validation));
  proof.land('P1');

  const verifyFile = join(env.workspaceRoot, 'libs/verify.mjs');
  const origVerify = readFileSync(verifyFile, 'utf8');
  const origCore = readFileSync(coreFile, 'utf8');

  // 1) 未派工（仅将 P2-S1 置 blocked）时修改 libs/verify.mjs -> 必拒
  proof.advance({ sliceId: 'P2-S1', status: 'blocked', summary: '尚未派工' });
  writeFileSync(verifyFile, origVerify + '// unauthorized\n');
  assert.equal(verifyStoredDelivery(readBlueprint(init.blueprintPath), { ...proof.opts(), match, sliceIds: new Set(['P1-S1']) }).ok, false);
  writeFileSync(verifyFile, origVerify);
  const bpReset = readBlueprint(init.blueprintPath);
  bpReset.phases[1].stages.build.waves[0].slices[0].status = 'pending';
  writeFileSync(init.blueprintPath, JSON.stringify(bpReset, null, 2));

  // 2) 合法派工启动 P2-S1 后修改 libs/verify.mjs：普通校验放行，但 forContract 契约消费校验拦截冻结契约漂移
  const dispatch = dispatchHookEvent('PreToolUse', {
    conversationId: env.conversationId,
    workspacePaths: [env.workspaceRoot],
    lastUserInput: '派工 P2-S1',
    toolCall: {
      id: 'dispatch-p2-s1',
      name: 'swarm',
      args: { action: 'add', name: 'dev-p2-s1', model: 'gemini-4-neon-xhigh', brief: '实施 P2-S1' }
    }
  }, proof.opts());
  assert.equal(dispatch.decision, 'allow', dispatch.reason);
  writeFileSync(verifyFile, origVerify + '// P2-S1 evolution\n');
  assert.equal(verifyStoredDelivery(readBlueprint(init.blueprintPath), { ...proof.opts(), match, sliceIds: new Set(['P1-S1']) }).ok, true);
  assert.equal(verifyStoredDelivery(readBlueprint(init.blueprintPath), { ...proof.opts(), match, sliceIds: new Set(['P1-S1']), forContract: true }).ok, false);

  // 3) 仅篡改 libs/core.mjs 的 Git 暂存区内容（随后恢复磁盘为原内容，制造索引层与磁盘层分裂）-> 必须拦截
  writeFileSync(coreFile, 'export const stagedTamper = true;\n');
  execFileSync('git', ['-C', env.workspaceRoot, 'add', 'libs/core.mjs'], { windowsHide: true });
  writeFileSync(coreFile, origCore);
  assert.equal(verifyStoredDelivery(readBlueprint(init.blueprintPath), { ...proof.opts(), match, sliceIds: new Set(['P1-S1']) }).ok, false);
  execFileSync('git', ['-C', env.workspaceRoot, 'reset', '-q', '--', 'libs/core.mjs'], { windowsHide: true });
  assert.equal(verifyStoredDelivery(readBlueprint(init.blueprintPath), { ...proof.opts(), match, sliceIds: new Set(['P1-S1']) }).ok, true);

  // 4) 缺少 scopedContext 的旧记录必须 Fail-Closed 拒绝演进；但若文件未改且与 v1.3.3 全仓锁旧口径 SHA-256 精确吻合，支持热更新平滑兼容
  const bpNow = readBlueprint(init.blueprintPath);
  const p1s1 = bpNow.phases[0].stages.build.waves[0].slices[0];
  const key = sliceEvidenceKey(bpNow, p1s1);
  const saved = getStateKey(key, proof.opts());
  markStateKey(key, { ...saved, scopedContext: '', scopedVersions: undefined }, proof.opts());
  assert.equal(verifyStoredDelivery(bpNow, { ...proof.opts(), match, sliceIds: new Set(['P1-S1']) }).ok, false);

  // 5) 真实命中 verifyStoredDelivery 的 legacyMatch 正反例：模拟 v1.3.3 全仓锁历史凭据（无 scopedContext）
  const legacyEnv = makeTempEnv(t, 'tg-legacy-lock-');
  const legacyProof = createBlueprintProof(legacyEnv);
  const legacyFeLock = join(legacyEnv.workspaceRoot, 'Tools/Web/pnpm-lock.yaml');
  mkdirSync(dirname(legacyFeLock), { recursive: true });
  writeFileSync(legacyFeLock, 'lockfileVersion: 9.0\n');
  execFileSync('git', ['-C', legacyEnv.workspaceRoot, 'add', 'Tools/Web/pnpm-lock.yaml'], { windowsHide: true });
  execFileSync('git', ['-C', legacyEnv.workspaceRoot, 'commit', '-q', '-m', 'seed fe lock'], { windowsHide: true });
  const legacyInit = initBlueprint(makeBlueprint([makePhase('P1', [makeSlice('P1-S1', { kind: 'freeze', writeScopes: ['libs/core.mjs'] })])]), legacyProof.opts());
  assert.equal(legacyInit.ok, true);
  legacyProof.accept('P1-S1');
  const legacyBp = readBlueprint(legacyInit.blueprintPath);
  const legPhase = legacyBp.phases[0];
  const legS1 = legPhase.stages.build.waves[0].slices[0];
  const legKey = sliceEvidenceKey(legacyBp, legS1);
  const legRec = getStateKey(legKey, legacyProof.opts());
  assert.ok(legRec.scopedContext, 'v1.3.4 验收凭据须落盘 scopedContext');

  // 新版 v1.3.4 验收凭据免疫无关前端锁修改
  writeFileSync(legacyFeLock, 'lockfileVersion: 9.0\nv: 2\n');
  assert.equal(verifyStoredDelivery(legacyBp, { ...legacyProof.opts(), match, sliceIds: new Set(['P1-S1']) }).ok, true);

  // 还原锁文件后构造无 scopedContext 的 v1.3.3 全仓锁历史凭据，真实穿透 legacyMatch 正例与两个反例
  writeFileSync(legacyFeLock, 'lockfileVersion: 9.0\n');
  const sha = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
  const phaseKey = `v2bp_${sha([resolve(legacyBp.workspaceRoot), String(legacyBp.id)]).slice(0, 12)}::delivery::${sha([resolve(legacyBp.workspaceRoot), legacyBp.id, legacyBp.createdAt, legacyBp.approvalHash, legPhase.id]).slice(0, 24)}`;
  const phaseStored = getStateKey(phaseKey, legacyProof.opts());
  const roles = loadSettings({ dataDir: legacyEnv.dataDir }).modules.quotaGuard.modelRouting.roles;
  const planVer = sha([legacyBp.id, legacyBp.createdAt, legacyBp.goal, legacyBp.nonGoals, legacyBp.orchestration, legacyBp.acceptanceCriteria,
    legacyBp.requirements.filter(r => r.sliceId === legS1.id), legPhase.id, legPhase.requires, legPhase.stages.review.invariants,
    legPhase.stages.review.strategy, legPhase.stages.review.requireCleanFinalAudit, legS1.id, legS1.owner, legS1.tier,
    legS1.kind, legS1.writeScopes, legS1.inputs, legS1.requires, legS1.dependsOn, legS1.producesContracts, legS1.resources, legS1.verifyCmd]);
  const legSnap = captureScopedBlueprintSnapshot(legacyEnv.workspaceRoot, {
    baseHead: phaseStored?.baseHead, scopes: legS1.writeScopes, inputs: legS1.inputs, contractFiles: [],
    environment: sha([planVer, legPhase.id, legS1.id, roles, process.version, process.platform, process.arch]),
    commands: [legS1.verifyCmd], approvalHash: planVer, coverageRequirements: legS1.writeScopes, includeAllLocks: true, match
  });
  assert.equal(legSnap.ok, true);
  assert.notEqual(legSnap.scopedDigest, legacyBp.runtime.sliceEvidence['P1-S1'].outputDigest);
  const legEv = legacyBp.runtime.sliceEvidence['P1-S1'];
  const legReceiptRef = sha([legacyBp.id, legS1.id, legSnap.scopedDigest, legEv.authors, legEv.reviewers, legS1.verifyCmd]);
  legEv.outputDigest = legSnap.scopedDigest;
  legEv.receiptRef = legReceiptRef;
  markStateKey(legKey, { ...legRec, scopedContext: undefined, scopedVersions: undefined, dependencyVersions: undefined,
    checkpoint: { ...legRec.checkpoint, digest: legSnap.scopedDigest }, receiptRef: legReceiptRef }, legacyProof.opts());
  // 正例：无 scopedContext 且锁未改 -> 精确命中 legacyMatch 放行
  assert.equal(verifyStoredDelivery(legacyBp, { ...legacyProof.opts(), match, sliceIds: new Set(['P1-S1']) }).ok, true);
  // 反例 1：改动旧全仓锁 -> legacyMatch 亦必拒绝
  writeFileSync(legacyFeLock, 'lockfileVersion: 9.0\nv: tampered\n');
  assert.equal(verifyStoredDelivery(legacyBp, { ...legacyProof.opts(), match, sliceIds: new Set(['P1-S1']) }).ok, false);
  // 反例 2：锁还原但存在 scopedContext（非历史记录）-> 不允许走 legacyMatch，必拒绝
  writeFileSync(legacyFeLock, 'lockfileVersion: 9.0\n');
  markStateKey(legKey, { ...legRec, scopedContext: 'non-empty-ctx', checkpoint: { ...legRec.checkpoint, digest: legSnap.scopedDigest }, receiptRef: legReceiptRef }, legacyProof.opts());
  assert.equal(verifyStoredDelivery(legacyBp, { ...legacyProof.opts(), match, sliceIds: new Set(['P1-S1']) }).ok, false);
});

test('级联失效保留 in_review、不污染未开工切片，且纯 dependsOn 重交回强制刷新检查点防复用旧 PASS', (t) => {
  const env = makeTempEnv(t);
  const proof = createBlueprintProof(env);
  const bpInput = makeBlueprint([
    makePhase('P1', [
      makeSlice('S1', { kind: 'freeze', writeScopes: ['src/s1.js'] }),
      makeSlice('S2', { writeScopes: ['src/s2.js'], dependsOn: ['S1'] }),
      makeSlice('S3', { writeScopes: ['src/s3.js'], dependsOn: ['S2'] })
    ]),
    makePhase('P2', [
      makeSlice('P2-S1', { writeScopes: ['src/p2.js'], dependsOn: ['S2'] }),
      makeSlice('P2-S2', { writeScopes: ['src/p2-2.js'], dependsOn: ['P2-S1'] })
    ])
  ]);
  const init = initBlueprint(bpInput, proof.opts());
  assert.equal(init.ok, true, JSON.stringify(init.validation));
  proof.accept('S1');
  proof.accept('S2');

  // 将 P2-S1 推进到 in_review 并由独立审查员签发失效前的旧 PASS 0/0/0
  const dispatch = dispatchHookEvent('PreToolUse', {
    conversationId: env.conversationId,
    workspacePaths: [env.workspaceRoot],
    lastUserInput: '派工 P2-S1',
    toolCall: {
      id: 'dispatch-p2-s1',
      name: 'swarm',
      args: { action: 'add', name: 'dev-p2-s1', model: 'gemini-4-neon-xhigh', brief: '实施 P2-S1' }
    }
  }, proof.opts());
  assert.equal(dispatch.decision, 'allow', dispatch.reason);
  const p2File = join(env.workspaceRoot, 'src/p2.js');
  mkdirSync(dirname(p2File), { recursive: true });
  writeFileSync(p2File, 'export const p2 = 1;\n');
  const dbPath = join(env.appDataDir, 'conversation_summaries.db');
  const workerId = `${env.conversationId}-dev-p2-s1`;
  const db = new DatabaseSync(dbPath);
  try {
    db.prepare(`INSERT OR REPLACE INTO conversation_summaries
      (conversation_id, agent_name, parent_conversation_id, killed, status, last_modified_time, project_id, workspace_uris)
      VALUES (?, 'dev-p2-s1', ?, 0, 'CASCADE_RUN_STATUS_IDLE', ?, 'fixture', ?)`)
      .run(workerId, env.conversationId, new Date().toISOString(), JSON.stringify([pathToFileURL(env.workspaceRoot).href]));
  } finally { db.close(); }
  const workerLogDir = join(env.appDataDir, 'brain', workerId, '.system_generated', 'logs');
  mkdirSync(workerLogDir, { recursive: true });
  const writeEntry = JSON.stringify({
    type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', created_at: new Date().toISOString(),
    tool_calls: [{ name: 'write_file', args: { Path: p2File } }]
  }) + '\n' + JSON.stringify({
    type: 'GENERIC', status: 'DONE', created_at: new Date().toISOString(), content: 'Wrote file.'
  }) + '\n';
  for (const f of ['transcript.jsonl', 'transcript_full.jsonl']) appendFileSync(join(workerLogDir, f), writeEntry);
  proof.advance({ sliceId: 'P2-S1', status: 'in_review' });
  const p2s1Slice = readBlueprint(init.blueprintPath).phases[1].stages.build.waves[0].slices[0];
  proof.review(readBlueprint(init.blueprintPath).runtime.sliceEvidence['P2-S1'].outputDigest, [p2s1Slice]);
  proof.verify(p2s1Slice.verifyCmd);

  // 对上游 S1 授修触发全链路下游级联失效
  const g1 = grantSliceRepair({
    ...proof.opts(),
    sliceId: 'S1',
    memberName: 'fixer-s1',
    model: 'gemini-4-neon-xhigh',
    reason: '修复 S1 上游缺陷'
  });
  assert.equal(g1.ok, true, g1.message);

  const afterBp = readBlueprint(init.blueprintPath);
  // 1) 从未开工的 S3 / P2-S2 不写空壳证据且仍可 revise
  assert.equal(afterBp.runtime.sliceEvidence['S3'], undefined);
  assert.equal(afterBp.runtime.sliceEvidence['P2-S2'], undefined);
  assert.equal(reviseBlueprint({
    ...proof.opts(),
    dryRun: true,
    revision: { base: afterBp.approvalHash, reason: '调整未开工切片', changes: [{ sliceId: 'P2-S2', writeScopes: ['src/p2-2-new.js'] }] }
  }).ok, true);

  // 2) P2-S1 保持 in_review + invalidated=true；上游未满足时既禁 accepted 也禁 in_review 重建快照
  assert.equal(afterBp.phases[1].stages.build.waves[0].slices[0].status, 'in_review');
  assert.equal(afterBp.runtime.sliceEvidence['P2-S1'].invalidated, true);
  assert.equal(advanceBlueprintStage({ ...proof.opts(), sliceId: 'P2-S1', status: 'accepted' }).code, 'SLICE_INVALIDATED');
  assert.equal(advanceBlueprintStage({ ...proof.opts(), sliceId: 'P2-S1', status: 'in_review' }).code, 'UPSTREAM_UNSATISFIED');

  // 3) S1 与 S2 重新验收后，P2-S1 执行 advance in_review 强制刷新 checkpoint.at，失效前旧 PASS 不得复用
  proof.accept('S1');
  const gS2 = grantSliceRepair({
    ...proof.opts(),
    sliceId: 'S2',
    memberName: 'fixer-s2',
    model: 'gemini-4-neon-xhigh',
    reason: '适配 S1 修复'
  });
  assert.equal(gS2.ok, true, gS2.message);
  proof.accept('S2');

  proof.advance({ sliceId: 'P2-S1', status: 'in_review' });
  const staleAccept = advanceBlueprintStage({ ...proof.opts(), sliceId: 'P2-S1', status: 'accepted' });
  assert.equal(staleAccept.ok, false, '失效前的旧 PASS 结论绝不可被复用');

  // 4) 对 P2-S1 授修应成功；对未开工 S3 授修必拒 SLICE_NOT_HANDED_BACK
  assert.equal(grantSliceRepair({ ...proof.opts(), sliceId: 'S3', memberName: 'fixer-s3', model: 'gemini-4-neon-xhigh', reason: '未开工禁授修' }).code, 'SLICE_NOT_HANDED_BACK');
  const gP2S1 = grantSliceRepair({ ...proof.opts(), sliceId: 'P2-S1', memberName: 'dev-p2-s1', model: 'gemini-4-neon-xhigh', reason: '修复 P2-S1 审出缺陷' });
  assert.equal(gP2S1.ok, true, gP2S1.message);
});

test('蓝图 paused 期间看门狗静默严格按根会话隔离，覆盖多字段变体、配额早退与再次暂停重注', (t) => {
  const env = makeTempEnv(t);
  const proof = createBlueprintProof(env);
  const bpInput = makeBlueprint([
    makePhase('P1', [makeSlice('S1', { kind: 'freeze', writeScopes: ['src/s1.js'] })])
  ]);
  const init = initBlueprint(bpInput, proof.opts());
  assert.equal(init.ok, true, JSON.stringify(init.validation));

  const monitorId = `${env.conversationId}-monitor`;
  const otherRootId = 'unrelated-root-conv';
  const otherMonitorId = `${otherRootId}-monitor`;
  const workerId = `${env.conversationId}-dev-s1`;
  const dbPath = join(env.appDataDir, 'conversation_summaries.db');
  const wsUri = JSON.stringify([pathToFileURL(env.workspaceRoot).href]);
  const db = new DatabaseSync(dbPath);
  try {
    const stmt = db.prepare(`INSERT OR REPLACE INTO conversation_summaries
      (conversation_id, agent_name, parent_conversation_id, killed, status, last_modified_time, project_id, workspace_uris)
      VALUES (?, ?, ?, 0, ?, ?, 'fixture', ?)`);
    const ts = new Date().toISOString();
    stmt.run(monitorId, 'monitor', env.conversationId, 'CASCADE_RUN_STATUS_RUNNING', ts, wsUri);
    stmt.run(workerId, 'dev-s1', env.conversationId, 'CASCADE_RUN_STATUS_IDLE', ts, wsUri);
    stmt.run(otherRootId, '', '', 'CASCADE_RUN_STATUS_IDLE', ts, wsUri);
    stmt.run(otherMonitorId, 'monitor', otherRootId, 'CASCADE_RUN_STATUS_RUNNING', ts, wsUri);
  } finally { db.close(); }

  // 写入新鲜配额采样以覆盖 PreInvocation 配额检查内 L302 原本可能早退的路径
  writeFileSync(join(env.dataDir, 'quota-samples.json'), JSON.stringify({
    updatedAt: Date.now(),
    fiveHour: { remainingPct: 80, resetTimeMs: Date.now() + 3600_000, fresh: true },
    weekly: { remainingPct: 80, resetTimeMs: Date.now() + 86400_000, fresh: true }
  }));

  assert.equal(setBlueprintPaused({ ...proof.opts(), paused: true }).ok, true);

  // 1) 本根 monitor PreInvocation 必注一次静默提示且去重；无关根 monitor 不受影响
  const inv1 = dispatchHookEvent('PreInvocation', {
    conversationId: monitorId,
    workspacePaths: [env.workspaceRoot],
    invocationNum: 1,
    modelName: 'gemini-4-hydrogen-low'
  }, proof.opts());
  assert.match((inv1.injectSteps || []).map((s) => s?.systemMessage?.systemMessage || '').join('\n'), /天工暂停静默提示/);

  const inv2 = dispatchHookEvent('PreInvocation', {
    conversationId: monitorId,
    workspacePaths: [env.workspaceRoot],
    invocationNum: 2,
    modelName: 'gemini-4-hydrogen-low'
  }, proof.opts());
  assert.doesNotMatch((inv2.injectSteps || []).map((s) => s?.systemMessage?.systemMessage || '').join('\n'), /天工暂停静默提示/);

  const otherInv = dispatchHookEvent('PreInvocation', {
    conversationId: otherMonitorId,
    workspacePaths: [env.workspaceRoot],
    invocationNum: 1,
    modelName: 'gemini-4-hydrogen-low'
  }, proof.opts());
  assert.doesNotMatch((otherInv.injectSteps || []).map((s) => s?.systemMessage?.systemMessage || '').join('\n'), /天工暂停静默提示/);

  // 2) PreToolUse 拦截本根 monitor 的 [stall]（含 text:"" + message 变体），绝不误拦无关根 monitor、业务 worker 或 [done]
  const stallText = dispatchHookEvent('PreToolUse', {
    conversationId: monitorId,
    workspacePaths: [env.workspaceRoot],
    toolCall: { id: 'm-1', name: 'post_message', args: { text: '@coordinator [stall] 所有成员均在 waiting' } }
  }, proof.opts());
  assert.equal(stallText.decision, 'deny');

  const stallEmptyTextWithMessage = dispatchHookEvent('PreToolUse', {
    conversationId: monitorId,
    workspacePaths: [env.workspaceRoot],
    toolCall: { id: 'm-1b', name: 'post_message', args: { text: '', message: '@coordinator [STALL] 第2次提醒' } }
  }, proof.opts());
  assert.equal(stallEmptyTextWithMessage.decision, 'deny');

  const otherMonitorStall = dispatchHookEvent('PreToolUse', {
    conversationId: otherMonitorId,
    workspacePaths: [env.workspaceRoot],
    toolCall: { id: 'm-other', name: 'post_message', args: { text: '@coordinator [stall] 另一根工程停滞' } }
  }, proof.opts());
  assert.notEqual(otherMonitorStall.decision, 'deny');

  const workerStall = dispatchHookEvent('PreToolUse', {
    conversationId: workerId,
    workspacePaths: [env.workspaceRoot],
    toolCall: { id: 'm-w', name: 'post_message', args: { text: '@coordinator [stall] 普通成员文本' } }
  }, proof.opts());
  assert.notEqual(workerStall.decision, 'deny');

  const doneAllowed = dispatchHookEvent('PreToolUse', {
    conversationId: monitorId,
    workspacePaths: [env.workspaceRoot],
    toolCall: { id: 'm-2', name: 'post_message', args: { text: '@coordinator [done] 看门狗休眠' } }
  }, proof.opts());
  assert.notEqual(doneAllowed.decision, 'deny');

  // 3) resume 后恢复放行，再次 pause（新 updatedAt）能重新注入一次暂停静默提示
  assert.equal(setBlueprintPaused({ ...proof.opts(), paused: false }).ok, true);
  const stallAfterResume = dispatchHookEvent('PreToolUse', {
    conversationId: monitorId,
    workspacePaths: [env.workspaceRoot],
    toolCall: { id: 'm-3', name: 'post_message', args: { text: '@coordinator [stall] 复工后真实停滞' } }
  }, proof.opts());
  assert.notEqual(stallAfterResume.decision, 'deny');

  assert.equal(setBlueprintPaused({ ...proof.opts(), paused: true, now: Date.now() + 5000 }).ok, true);
  const invRepause = dispatchHookEvent('PreInvocation', {
    conversationId: monitorId,
    workspacePaths: [env.workspaceRoot],
    invocationNum: 3,
    modelName: 'gemini-4-hydrogen-low'
  }, proof.opts());
  assert.match((invRepause.injectSteps || []).map((s) => s?.systemMessage?.systemMessage || '').join('\n'), /天工暂停静默提示/);
});
