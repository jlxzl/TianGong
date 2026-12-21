/**
 * 天工（TianGong）蓝图盲审与 v0.17 暗病回归集成测试
 * - 从 test/blueprint.test.mjs 拆出多阶段真实 Git 回归用例，支持与 blueprint-flow.test.mjs 并行执行
 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  BLUEPRINT_REL_PATH,
  advanceBlueprintStage,
  approveBlueprint,
  checkBlueprintWorkspaceScopeAsync,
  grantSliceRepair,
  initBlueprint,
  matchPathToScopes,
  readBlueprint,
  resolveBlueprintPath,
  scopesOverlap
} from '../src/core/blueprint.mjs';
import { markRelayStageCompleted, readRelayState, updateRelayState } from '../src/core/relay.mjs';
import { readSessionFleet, readSessionFleetAsync } from '../src/core/fleet-view.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';
import { createBlueprintFixtureEnv, makeSampleEngineeringBlueprint } from './helpers/blueprint-fixture.mjs';

test('blueprint 盲审回归(Major-1..4 & Minor-1..5): 分段 glob、Wave0 in_progress 门禁、终段停接力、boardFile 防穿越与首注误标修复', () => {
  // Major-3: 分段级 glob 精确重叠判定与后缀严格区分
  assert.equal(scopesOverlap('src/mod-*.mjs', 'src/mod-a.mjs'), true, '文件名前缀通配符必须命中重叠');
  assert.equal(scopesOverlap('src/mod-*.mjs', 'src/mod-a.ts'), false, '不同扩展名不得误报重叠');
  assert.equal(matchPathToScopes('src/mod-a.mjs', ['src/mod-*.mjs']), true);
  assert.equal(matchPathToScopes('src/foo/a.ts', ['src/foo/*.mjs']), false, '不同后缀越界改动不得被目录前缀误放行');
  assert.equal(matchPathToScopes('src/foo/sub/a.mjs', ['src/foo/**/*.mjs']), true);

  const env = createBlueprintFixtureEnv();
  try {
    const now = 1_796_950_000_000;
    const conv1 = 'c-bp-reg-1';
    env.addConv(conv1);
    env.setConvGen(conv1, { ctxTokens: 90_000, lastRequestMs: now - 10_000 });
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });

    // Minor-4: 会话在首次 /swarm 注入前已有 CHECKPOINT 时，首注不得误标「压缩后锚点重注」
    const compacted = 'c-bp-reg-compacted';
    env.addConv(compacted);
    env.writeTranscript(compacted, [{ type: 'CHECKPOINT', content: '# old' }]);
    const firstInject = dispatchHookEvent('PreInvocation', {
      conversationId: compacted,
      workspacePaths: [env.workspaceRoot],
      invocationNum: 0,
      lastUserInput: '/swarm 首注检查'
    }, { ...env, now });
    assert.equal(firstInject.injectSteps?.length, 1);
    assert.equal(/压缩后锚点重注/.test(firstInject.injectSteps[0].systemMessage.systemMessage), false);

    // Minor-1 & Minor-3: boardFile 试图路径穿越越出工作区必须安全回退至工作区内默认路径；needs_confirmation 禁止直接 advance
    const bpInit = initBlueprint(makeSampleEngineeringBlueprint({
      boardFile: '../../outside-evil.md',
      envCheck: { checked: true, available: ['node'], gaps: ['缺测试库'], degradationPlan: '降级' },
      phases: [
        ...makeSampleEngineeringBlueprint().phases,
        {
          id: 'P2',
          title: '终段',
          stages: {
            build: { waves: [{ id: 'W1', slices: [{ id: 'P2-S1', owner: 'w2', writeScopes: ['src/p2.mjs'], verifyCmd: 'npm test' }] }] },
            review: { invariants: ['无回归'] },
            verify: { mode: 'live', entryPoints: ['cli'], scenarios: ['实跑'] },
            land: { regressionCmd: 'npm test' }
          }
        }
      ]
    }), { workspaceRoot: env.workspaceRoot, conversationId: conv1, dataDir: env.dataDir, now: now + 10 });
    assert.equal(bpInit.ok, true);
    assert.equal(bpInit.boardPath, join(env.workspaceRoot, '.tiangong', 'execution-board.md'));
    assert.equal(existsSync(join(env.workspaceRoot, '../../outside-evil.md')), false);

    const rejectUnapproved = advanceBlueprintStage({
      workspaceRoot: env.workspaceRoot,
      conversationId: conv1,
      phaseId: 'P1',
      stage: 'freeze',
      status: 'completed',
      dataDir: env.dataDir,
      now: now + 20
    });
    assert.equal(rejectUnapproved.ok, false);
    assert.equal(rejectUnapproved.code, 'BLUEPRINT_NOT_EXECUTABLE', '待批准属于需要用户决策，不是已批准版本漂移');
    assert.equal(readBlueprint(bpInit.blueprintPath).status, 'needs_confirmation');

    const proof = createBlueprintProof({ ...env, conversationId: conv1, now: now + 60 });
    assert.ok(approveBlueprint({ workspaceRoot: env.workspaceRoot, conversationId: conv1, dataDir: env.dataDir, now: now + 30 }).ok);

    // Major-4: Wave 0 处于 in_progress 时，仍必须拦截普通并行 worker。
    proof.advance({ phaseId: 'P1', stage: 'freeze', status: 'in_progress', now: now + 40 });
    const blockDuringInProgress = dispatchHookEvent('PreToolUse', {
      conversationId: conv1,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '继续',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'gemini-4-hydrogen-xhigh', brief: '抢跑' } }
    }, { ...env, now: now + 50 });
    assert.equal(blockDuringInProgress.decision, 'deny');
    assert.match(blockDuringInProgress.reason, /共享基线冻结（freeze）/);

    // Minor-3: 全部切片独立验收后不得手填 pending；授予返修权后 build 必须同步回落。
    proof.advance({ phaseId: 'P1', stage: 'freeze' });
    proof.accept('S1');
    proof.accept('S2');
    assert.equal(readBlueprint(bpInit.blueprintPath).phases[0].stages.build.status, 'completed');
    assert.equal(advanceBlueprintStage({ ...proof.opts(), sliceId: 'S2', status: 'pending' }).code, 'RECONCILE_REQUIRED');
    const repair = grantSliceRepair({ ...proof.opts(), sliceId: 'S2', memberName: 'fixer-b',
      model: 'gemini-4-hydrogen-xhigh', reason: '补齐 B 的导出边界' });
    assert.equal(repair.ok, true, repair.message);
    assert.equal(readBlueprint(bpInit.blueprintPath).phases[0].stages.build.status, 'in_progress');

    // Major-1 & Minor-5: 推进全部 Phase 到 land 完成 -> 蓝图 completed、自动停用旧 relay-state.json、Fleet 不再扫描 scopeAudit
    proof.land('P1');
    const finalLand = proof.land('P2');
    assert.equal(finalLand.blueprintStatus, 'completed');
    assert.equal(finalLand.relaySync?.relayClosed, true);
    assert.equal(readRelayState(join(env.workspaceRoot, '.tiangong', 'relay-state.json')).enabled, false);

    const fleetCompleted = readSessionFleet(conv1, { ...proof.opts(), forceRefresh: true });
    assert.equal(fleetCompleted.blueprint?.status, 'completed');
    assert.equal(fleetCompleted.blueprint?.scopeAudit, null, '已闭环蓝图不得继续触发 git 片外扫描');

    // Major-1 续: 同工作区新会话启动新多 Phase 蓝图时必须自动重建 relay-state.json 并绑定到新会话
    const conv2 = 'c-bp-reg-2';
    env.addConv(conv2);
    const reinit = initBlueprint(makeSampleEngineeringBlueprint({
      projectTitle: '二期新任务',
      phases: [
        { ...makeSampleEngineeringBlueprint().phases[0], id: 'N1', title: '新段一' },
        { ...makeSampleEngineeringBlueprint().phases[0], id: 'N2', title: '新段二', stages: { ...makeSampleEngineeringBlueprint().phases[0].stages, freeze: { sharedFiles: [], contracts: [] }, build: { waves: [{ id: 'W1', slices: [{ id: 'N2-S1', owner: 'wn2', writeScopes: ['src/n2.mjs'], verifyCmd: 'npm test' }] }] } } }
      ]
    }), { ...proof.opts(), conversationId: conv2 });
    assert.equal(reinit.ok, true, reinit.message || JSON.stringify(reinit.validation));
    const newRelay = readRelayState(join(env.workspaceRoot, '.tiangong', 'relay-state.json'));
    assert.equal(newRelay.enabled, true);
    assert.equal(newRelay.activeConversationId, conv2);
    assert.deepEqual(newRelay.stages.map((s) => s.id), ['N1', 'N2']);
  } finally {
    env.cleanup();
  }
});

test('blueprint & relay v0.17 暗病回归: 空ID隔离、research免接力/免Gate1、P2半途不误杀、多工作区优先绑定、batch tasks校验与异步范围检查', async () => {
  const env = createBlueprintFixtureEnv();
  const now = 1_766_200_000_000;
  try {
    // 1) 空 activeConversationId 的蓝图不得通配误拦同仓库无关普通单会话（Stop Gate 0）
    const convInitEmpty = 'c-bp-unbound';
    env.addConv(convInitEmpty);
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });
    const bpEmpty = initBlueprint(makeSampleEngineeringBlueprint(), {
      workspaceRoot: env.workspaceRoot,
      conversationId: '', // 模拟 CLI 无环境变量直接 init
      dataDir: env.dataDir,
      now
    });
    assert.equal(bpEmpty.ok, false, '新工程不能使用空会话身份初始化');
    const unboundPath = join(env.workspaceRoot, BLUEPRINT_REL_PATH);
    assert.equal(existsSync(unboundPath), false);
    mkdirSync(join(env.workspaceRoot, '.tiangong'), { recursive: true });
    const raw = JSON.stringify(makeSampleEngineeringBlueprint({
      version: 1, workspaceRoot: env.workspaceRoot, status: 'ready', activeConversationId: ''
    }));
    writeFileSync(unboundPath, raw);
    assert.equal(readBlueprint(unboundPath).activeConversationId, '');
    const unboundAdvance = advanceBlueprintStage({
      workspaceRoot: env.workspaceRoot,
      conversationId: '',
      phaseId: 'P1',
      stage: 'freeze',
      status: 'completed',
      dataDir: env.dataDir,
      now: now + 5
    });
    assert.equal(unboundAdvance.ok, false);
    assert.equal(readFileSync(unboundPath, 'utf8'), raw);
    const unrelatedStop = dispatchHookEvent('Stop', {
      conversationId: convInitEmpty,
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '普通问答'
    }, { ...env, now: now + 10 });
    assert.deepEqual(unrelatedStop, {}, '未绑定空 activeConversationId 蓝图的普通会话不得被 Stop 门禁 0 误拦');

    // 2) research 多 Phase 蓝图绝不自动初始化 relay，且 Stop Gate 1（stop_require_review_loop）自动豁免 research 蓝图
    const convResearch = 'c-bp-research';
    env.addConv(convResearch);
    const wsRes = join(env.root, 'ws-research');
    mkdirSync(wsRes, { recursive: true });
    const resInit = initBlueprint({
      kind: 'research',
      projectTitle: '纯调研蓝图',
      goal: '跨模块代码梳理',
      phases: [
        { id: 'R1', title: '调研一' },
        { id: 'R2', title: '调研二' }
      ]
    }, { workspaceRoot: wsRes, conversationId: convResearch, dataDir: env.dataDir, now: now + 20 });
    assert.equal(resInit.ok, true);
    assert.equal(resInit.relayLinked, false, 'research 蓝图不得自动联动接力');
    assert.equal(existsSync(join(wsRes, '.tiangong', 'relay-state.json')), false);

    // 模拟该 research 会话派出了非 monitor worker 后收尾 -> Stop Gate 1 不误拦要求代码审查
    env.addConv('w-research-1', 'research-worker', convResearch);
    const researchStop = dispatchHookEvent('Stop', {
      conversationId: convResearch,
      workspacePaths: [wsRes],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '汇总调研报告'
    }, { ...env, now: now + 30 });
    assert.deepEqual(researchStop, {}, 'research 蓝图须豁免 Stop Gate 1 未审查拦截');

    // 3) 多工作区场景：绑定路径优先于 workspacePaths[0]
    const wsOther = join(env.root, 'ws-other');
    mkdirSync(wsOther, { recursive: true });
    const resolvedForResearch = resolveBlueprintPath(convResearch, {
      workspacePaths: [env.workspaceRoot, wsRes],
      dataDir: env.dataDir,
      now: now + 35
    });
    assert.equal(resolvedForResearch, resInit.blueprintPath, '多工作区必须优先解析当前会话绑定蓝图而非列表首仓库');

    // 4) 工程蓝图：P1 完成后在热缓存中推进 P2 Wave 2（build=in_progress）即使上下文 310K 也不得被接力硬闸半途误杀；
    // 同会话重 init 保留 hops 历史；接力登记不得反向落地工程。
    const wsEng = join(env.root, 'ws-eng2');
    mkdirSync(wsEng, { recursive: true });
    const convEng = 'c-bp-eng2';
    const proof = createBlueprintProof({ ...env, workspaceRoot: wsEng, conversationId: convEng, now: now + 60 });
    env.setConvGen(convEng, { ctxTokens: 310_000, lastRequestMs: now });
    const threePhaseBp = makeSampleEngineeringBlueprint({
      phases: [
        makeSampleEngineeringBlueprint().phases[0],
        {
          id: 'P2',
          title: '第二阶段扩展',
          status: 'pending',
          stages: {
            freeze: { status: 'skipped', sharedFiles: [], contracts: [] },
            build: { waves: [{ id: 'W1', slices: [
              { id: 'P2-S1', owner: 'worker-c', writeScopes: ['src/mod-c/**'], verifyCmd: 'npm test' },
              { id: 'P2-S2', owner: 'worker-d', writeScopes: ['src/mod-d/**'], verifyCmd: 'npm test' }
            ] }] },
            review: { strategy: 'single', invariants: ['无回归'] },
            verify: { mode: 'live', entryPoints: ['npm test'], scenarios: ['P2主流程'] },
            land: { regressionCmd: 'npm test', commitStrategy: '阶段提交' }
          }
        }
      ]
    });
    // P2 不是最后一项，310K 应走预防水位而不是末项上限；P3 必须在批准前写入。
    const nextPhase = id => ({
      id, title: `${id} 收口`,
      stages: { ...structuredClone(threePhaseBp.phases[1].stages), build: { waves: [{ id: 'W1', slices: [
        { id: `${id}-S1`, owner: `worker-${id}`, writeScopes: [`src/${id}.mjs`], verifyCmd: 'npm test' }
      ] }] } }
    });
    threePhaseBp.phases.push(nextPhase('P3'));
    const engBp = initBlueprint(threePhaseBp, {
      workspaceRoot: wsEng,
      conversationId: convEng,
      dataDir: env.dataDir,
      now: now + 40
    });
    assert.equal(engBp.ok, true);
    assert.equal(engBp.relayLinked, true);

    // 外来会话尝试直接复用 convEng 的蓝图 -> PreToolUse 拦截要求重新 init
    const convForeign = 'c-bp-foreign';
    env.addConv(convForeign);
    const foreignDeny = dispatchHookEvent('PreToolUse', {
      conversationId: convForeign,
      workspacePaths: [wsEng],
      lastUserInput: '/swarm 新任务',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'gemini-4-hydrogen-xhigh', brief: 'x' } }
    }, { ...env, now: now + 45 });
    assert.equal(foreignDeny.decision, 'deny');
    assert.match(foreignDeny.reason, /归属其他会话/);

    // 模拟接力链已有 1 棒历史，再重新 init 调整阶段 -> 增量合并不得清零 hopCount/hops
    const relayPath = join(wsEng, '.tiangong', 'relay-state.json');
    updateRelayState(relayPath, (cur) => {
      cur.hopCount = 1;
      cur.hops = [{ hopIndex: 1, fromConversationId: 'c-prev', toConversationId: convEng, stageId: 'P1', baselineCommit: 'abc', model: 'm', spawnedAt: now }];
      return cur;
    });
    const reInitMerge = initBlueprint({
      ...threePhaseBp,
      phases: [...threePhaseBp.phases, nextPhase('P4')]
    }, { workspaceRoot: wsEng, conversationId: convEng, dataDir: env.dataDir, now: now + 50 });
    assert.equal(reInitMerge.ok, false, '不能通过 init 擅自增加已批准阶段');
    assert.equal(reInitMerge.code, 'PLAN_IN_PROGRESS');
    const resumed = initBlueprint(threePhaseBp, proof.opts());
    assert.equal(resumed.resumed, true);
    const mergedRelay = readRelayState(relayPath);
    assert.equal(mergedRelay.hopCount, 1, '同活跃链重 init 不得清零 hopCount');
    assert.equal(mergedRelay.hops.length, 1, '同活跃链重 init 不得清零 hops');
    assert.deepEqual(mergedRelay.stages.map((s) => s.id), ['P1', 'P2', 'P3']);

    // 接力状态只接受蓝图验收的正向同步，不得靠 baselineCommit 反向制造通过。
    const beforeMark = readBlueprint(engBp.blueprintPath);
    assert.throws(() => markRelayStageCompleted({
      ...proof.opts(), stageId: 'P1', baselineCommit: 'deadbeef', summary: 'relay 侧收口 P1'
    }), /工程蓝图.*验收/);
    assert.deepEqual(readBlueprint(engBp.blueprintPath), beforeMark);
    assert.deepEqual(readRelayState(relayPath), mergedRelay);
    proof.land('P1');
    const syncedBp = readBlueprint(engBp.blueprintPath);
    assert.equal(syncedBp.phases[0].stages.land.status, 'completed');
    assert.equal(syncedBp.phases[0].status, 'completed');
    assert.equal(readRelayState(relayPath).stages[0].status, 'completed');
    assert.equal(syncedBp.phases[1].stages.build.status, 'pending');
    const boundaryAt = proof.opts().now;

    // 此时处于 P1->P2 边界（P2 尚未开始）且 ctx=310K -> 接力硬闸应拦截新开实施 worker，但放行 verifier/final-audit
    const boundaryDeny = dispatchHookEvent('PreToolUse', {
      conversationId: convEng,
      workspacePaths: [wsEng],
      lastUserInput: '继续 P2',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-c', model: 'gemini-4-hydrogen-xhigh', brief: '开 P2' } }
    }, { ...env, now: boundaryAt });
    assert.equal(boundaryDeny.decision, 'deny');
    assert.match(boundaryDeny.reason, /接力换棒硬闸/);
    assert.match(boundaryDeny.reason, /--conversation/);

    const verifierPass = dispatchHookEvent('PreToolUse', {
      conversationId: convEng,
      workspacePaths: [wsEng],
      lastUserInput: '收尾验证',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'final-p1', model: 'gemini-4-neon-xhigh', brief: '[readonly]\nTG-TASK final P1\n独立核对 P1 契约' } }
    }, { ...env, now: boundaryAt + 2 });
    assert.equal(verifierPass.decision, 'allow', verifierPass.reason);
    assert.deepEqual(Object.keys(verifierPass.overwrite), ['brief']);
    assert.match(verifierPass.overwrite.brief, /^\[readonly\]\nTG-TASK final P1\n独立核对 P1 契约\n【天工独立审查】P1：.*TG-FINAL/);

    // 用户在边界明确要求继续，P2 实际存在在途切片后，后续派工不再需要逃生口。
    proof.advance({ phaseId: 'P2', stage: 'freeze', now: boundaryAt + 4 });
    const startP2 = dispatchHookEvent('PreToolUse', {
      conversationId: convEng, workspacePaths: [wsEng], lastUserInput: '本棒继续 P2 #skip-relay',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-d', model: 'gemini-4-hydrogen-xhigh', brief: '开 P2' } }
    }, { ...env, now: boundaryAt + 5 });
    assert.equal(startP2.decision, 'allow', startP2.reason);
    const midPhasePass = dispatchHookEvent('PreToolUse', {
      conversationId: convEng,
      workspacePaths: [wsEng],
      lastUserInput: '派发 P2 Wave 2',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-c', model: 'gemini-4-hydrogen-xhigh', brief: 'P2 W2' } }
    }, { ...env, now: boundaryAt + 10 });
    assert.equal(midPhasePass.decision, 'allow', 'P2 已开始实施且未撞压缩时不得误杀同阶段后续波次');
    assert.match(midPhasePass.overwrite.brief, /src\/mod-c/);

    // 5) 异步范围巡检 checkBlueprintWorkspaceScopeAsync & readSessionFleetAsync 正常回填 scopeAudit
    const asyncScope = await checkBlueprintWorkspaceScopeAsync({
      workspaceRoot: wsEng,
      blueprintPath: engBp.blueprintPath,
      conversationId: convEng,
      phaseId: 'P2',
      dataDir: env.dataDir,
      now: boundaryAt + 20,
      gitChangedFilesAsyncFn: async () => ['src/mod-c/index.mjs', 'src/outside.mjs']
    });
    assert.equal(asyncScope.ok, true);
    assert.deepEqual(asyncScope.inScope, ['src/mod-c/index.mjs']);
    assert.deepEqual(asyncScope.outOfScope, ['src/outside.mjs']);

    const fleetAsync = await readSessionFleetAsync(convEng, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      forceRefresh: true,
      now: boundaryAt + 25
    });
    assert.equal(fleetAsync.found, true);
    assert.ok(fleetAsync.blueprint);

    // 6) 波间全员退役发生压缩后（无活跃子会话且用户未再输 /swarm），PreInvocation 依然重注 Swarm 配表与施工手册
    const preFirst = dispatchHookEvent('PreInvocation', {
      conversationId: convEng,
      workspacePaths: [wsEng],
      invocationNum: 1,
      lastUserInput: '/swarm 启动'
    }, { ...env, now: boundaryAt + 30 });
    assert.ok(preFirst.injectSteps?.some((s) => s.systemMessage?.systemMessage?.includes('天工实时配置表')));
    env.writeTranscript(convEng, [{ type: 'CHECKPOINT', step_index: 99 }]);
    const preAfterCompact = dispatchHookEvent('PreInvocation', {
      conversationId: convEng,
      workspacePaths: [wsEng],
      invocationNum: 2,
      lastUserInput: '继续 P2'
    }, { ...env, now: boundaryAt + 40 });
    assert.ok(
      preAfterCompact.injectSteps?.some((s) => s.systemMessage?.systemMessage?.includes('天工压缩后锚点重注')),
      '波间全员退役压缩后须借助绑定蓝图自动重注 Swarm 配表与手册'
    );
  } finally {
    env.cleanup();
  }
});
