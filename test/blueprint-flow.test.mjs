/**
 * 天工（TianGong）蓝图 + 接力 + Hook 与 blueprint-cli 端到端闭环集成测试
 * - 从 test/blueprint.test.mjs 拆出真实 Git 闭环，避免单文件长尾拖慢并发与 T0 首轮选测
 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  BLUEPRINT_REL_PATH,
  advanceBlueprintStage,
  approveBlueprint,
  checkBlueprintWorkspaceScope,
  closeBlueprint,
  initBlueprint,
  readBlueprint
} from '../src/core/blueprint.mjs';
import { readRelayState } from '../src/core/relay.mjs';
import { readSessionFleet } from '../src/core/fleet-view.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { readEvents } from '../src/core/events.mjs';
import { runBlueprintCli } from '../src/cli/blueprint-cli.mjs';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';
import { createBlueprintFixtureEnv, makeSampleEngineeringBlueprint } from './helpers/blueprint-fixture.mjs';

test('blueprint + relay + Hook 全链路闭环：前置拦截、确认解锁、Wave 0 门禁、自动联动接力、Stop 闭环与压缩重注', () => {
  const env = createBlueprintFixtureEnv();
  try {
    const now = 1_796_900_000_000;
    const convId = 'c-bp-e2e-root';
    env.addConv(convId);
    env.setConvGen(convId, { ctxTokens: 90_000, lastRequestMs: now - 30_000 });
    env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });

    // 1) 未建蓝图直接 swarm.add -> PreToolUse 拦截 require_swarm_blueprint
    const noBp = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '/swarm 开始开发',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'gemini-4-hydrogen-xhigh', brief: '做 A' } }
    }, { ...env, now });
    assert.equal(noBp.decision, 'deny');
    assert.match(noBp.reason, /蓝图前置门禁/);

    // 逃生口 #skip-plan 单次放行
    const skipBp = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '/swarm 临时查一下 #skip-plan',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'gemini-4-hydrogen-xhigh', brief: '查 A' } }
    }, { ...env, now: now + 10 });
    assert.equal(skipBp.decision, 'allow');

    // 2) 初始化含 2 个 Phase 且有真机环境缺口的蓝图 -> 进入 needs_confirmation 并自动联动生成 relay-state.json
    const twoPhaseInput = makeSampleEngineeringBlueprint({
      envCheck: { checked: true, available: ['node'], gaps: ['缺少本地 Redis'], degradationPlan: '降级并按 4 项披露' },
      phases: [
        ...makeSampleEngineeringBlueprint().phases,
        {
          id: 'P2',
          title: '面板扩展与收官',
          stages: {
            build: {
              waves: [{ id: 'W1', slices: [{ id: 'P2-S1', owner: 'ui-worker', writeScopes: ['src/ui/'], verifyCmd: 'npm run build' }] }]
            },
            review: { invariants: ['零 innerHTML'] },
            verify: { mode: 'live', entryPoints: ['Sidecar'], scenarios: ['实机打开面板'] },
            land: { regressionCmd: 'npm test' }
          }
        }
      ]
    });
    const initRes = initBlueprint(twoPhaseInput, {
      workspaceRoot: env.workspaceRoot,
      conversationId: convId,
      dataDir: env.dataDir,
      now: now + 20
    });
    assert.equal(initRes.ok, true);
    assert.equal(initRes.status, 'needs_confirmation');
    assert.equal(initRes.relayLinked, true);
    assert.equal(existsSync(join(env.workspaceRoot, BLUEPRINT_REL_PATH)), true);
    assert.equal(existsSync(join(env.workspaceRoot, '.tiangong', 'execution-board.md')), true);
    const relayState = readRelayState(join(env.workspaceRoot, '.tiangong', 'relay-state.json'));
    assert.ok(relayState, '多 Phase 蓝图必须自动初始化 .tiangong/relay-state.json');
    assert.deepEqual(relayState.stages.map((s) => s.id), ['P1', 'P2']);

    // needs_confirmation 态仍拦截派工
    const waitConfirm = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '继续',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'gemini-4-hydrogen-xhigh', brief: '做 A' } }
    }, { ...env, now: now + 30 });
    assert.equal(waitConfirm.decision, 'deny');
    assert.match(waitConfirm.reason, /蓝图待确认/);

    // 3) 批准后进入 ready；不能仅靠 wave0-* 角色名绕过冻结或认领计划外写权。
    const proof = createBlueprintProof({ ...env, conversationId: convId, now: now + 110 });
    const approved = approveBlueprint({ workspaceRoot: env.workspaceRoot, conversationId: convId, dataDir: env.dataDir, now: now + 40 });
    assert.equal(approved.ok, true);
    assert.equal(approved.blueprint.status, 'ready');
    assert.equal(approved.blueprint.version, 3);
    assert.equal(approved.blueprint.acceptanceVersion, 1);
    assert.equal(approved.blueprint.orchestration, 'swarm');
    assert.deepEqual(approved.blueprint.phases[1].stages.build.waves[0].slices[0].requires, ['landed:P1']);

    const blockWave0 = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '开始干活',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'gemini-4-hydrogen-xhigh', brief: '做 A' } }
    }, { ...env, now: now + 50 });
    assert.equal(blockWave0.decision, 'deny');
    assert.match(blockWave0.reason, /共享基线冻结（freeze）/);

    const unplannedFreeze = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '先做 Wave 0',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'wave0-contracts', model: 'gemini-4-neon-xhigh', brief: '冻结契约' } }
    }, { ...env, now: now + 55 });
    assert.equal(unplannedFreeze.decision, 'deny');
    assert.match(unplannedFreeze.reason, /owner/);

    // 4) 推进 freeze 完成 -> 放行普通并行切片 worker-a
    proof.advance({ phaseId: 'P1', stage: 'freeze', summary: 'types.mjs 已冻结', now: now + 60 });
    const allowBuild = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '开始并行切片',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'gemini-4-hydrogen-xhigh', brief: '做 A' } }
    }, { ...env, now: now + 70 });
    assert.equal(allowBuild.decision, 'allow');
    assert.match(allowBuild.overwrite.brief, /src\/mod-a/);
    const parallel = dispatchHookEvent('PreToolUse', {
      conversationId: convId, workspacePaths: [env.workspaceRoot], lastUserInput: '并行做 B',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-b', model: 'gemini-4-hydrogen-xhigh', brief: '做 B' } }
    }, { ...env, now: now + 75 });
    assert.equal(parallel.decision, 'allow', parallel.reason);

    // 5) PreInvocation 注入次级手册与蓝图锚点，且压缩发生后自动重注 1 次
    const preFirst = dispatchHookEvent('PreInvocation', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      invocationNum: 0,
      lastUserInput: '/swarm 推进'
    }, { ...env, now: now + 80 });
    assert.equal(preFirst.injectSteps?.length, 1);
    assert.match(preFirst.injectSteps[0].systemMessage.systemMessage, /swarm-playbook\/SKILL\.md/);
    assert.match(preFirst.injectSteps[0].systemMessage.systemMessage, /blueprint-cli\.mjs/);

    // 未压缩时重复调用不刷屏
    const preDup = dispatchHookEvent('PreInvocation', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      invocationNum: 1,
      lastUserInput: '/swarm 推进'
    }, { ...env, now: now + 85 });
    assert.deepEqual(preDup, {});

    // 写入 1 次 CHECKPOINT 压缩后，自动重注锚点（并同步触发接力换棒提醒，验证规则 10/11 不再丢提醒）
    env.writeTranscript(convId, [
      { type: 'PLANNER_RESPONSE', content: 'x' },
      { type: 'CHECKPOINT', content: '# compacted' }
    ]);
    const preAfterCompaction = dispatchHookEvent('PreInvocation', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      invocationNum: 1,
      lastUserInput: '/swarm 推进'
    }, { ...env, now: now + 90 });
    assert.ok((preAfterCompaction.injectSteps?.length || 0) >= 1);
    assert.ok(
      preAfterCompaction.injectSteps.some((s) => /压缩后锚点重注/.test(s.systemMessage?.systemMessage || ''))
    );

    // 6) Stop 蓝图闭环门禁：P1 仅完成 freeze，缺 build/review/verify/land -> 拦截 1 次并精准列出缺失段
    const stopIncomplete = dispatchHookEvent('Stop', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      executionNum: 0,
      lastUserInput: '做完了'
    }, { ...env, now: now + 100 });
    assert.equal(stopIncomplete.decision, 'continue');
    assert.match(stopIncomplete.reason, /蓝图闭环门禁/);
    assert.match(stopIncomplete.reason, /review/);
    assert.match(stopIncomplete.reason, /verify/);

    // 7) checkBlueprintWorkspaceScope 精准识别片内与片外越界文件
    const scopeRes = checkBlueprintWorkspaceScope({
      workspaceRoot: env.workspaceRoot,
      conversationId: convId,
      phaseId: 'P1',
      dataDir: env.dataDir,
      gitChangedFilesFn: () => ['src/shared/types.mjs', 'src/mod-a/core.mjs', 'src/unauthorized/hack.mjs', '.tiangong/swarm-blueprint.json']
    });
    assert.equal(scopeRes.ok, true);
    assert.deepEqual(scopeRes.inScope, ['src/shared/types.mjs', 'src/mod-a/core.mjs']);
    assert.deepEqual(scopeRes.outOfScope, ['src/unauthorized/hack.mjs']);

    // 8) 主规划的完成声明不能落地，独立取证通过后才同步 relay。
    for (const stage of ['build', 'review', 'verify', 'land']) {
      const claimed = advanceBlueprintStage({ ...proof.opts(), phaseId: 'P1', stage, status: 'completed',
        rounds: 2, cleanZero: true, evidence: '实机 CLI 跑通', commitHash: 'abc1234' });
      assert.equal(claimed.ok, false, stage);
    }
    const landRes = proof.land('P1');
    assert.equal(landRes.ok, true);
    assert.equal(landRes.relaySync?.synced, true);
    assert.equal(landRes.relaySync?.shouldRelay, true, '已触发 1 次压缩且尚有 P2，应立即提示换棒');

    // 9) Fleet 视图聚合包含完整 5 段蓝图摘要
    const fleet = readSessionFleet(convId, {
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      forceRefresh: true,
      now: now + 150
    });
    assert.equal(fleet.found, true);
    assert.ok(fleet.blueprint, 'Fleet 视图应返回已绑定的全链路蓝图');
    assert.equal(fleet.blueprint.activePhaseId, 'P2');
    assert.equal(fleet.blueprint.relayLinked, true);
    assert.equal(fleet.blueprint.phases[0].stages.land, 'completed');

    // 10) 换棒提醒不等于交付；P2 未做时只能明确放弃并停用接力链。
    assert.equal(closeBlueprint(proof.opts()).ok, false);
    assert.equal(readRelayState(join(env.workspaceRoot, '.tiangong', 'relay-state.json')).enabled, true);
    const closed = closeBlueprint({ ...proof.opts(), abandoned: true, reason: '明确放弃二期' });
    assert.equal(closed.ok, true);
    assert.equal(readBlueprint(join(env.workspaceRoot, BLUEPRINT_REL_PATH)).status, 'abandoned');
    assert.equal(readRelayState(join(env.workspaceRoot, '.tiangong', 'relay-state.json')).enabled, false);

    // 审计事件已记录关键规则，新图冻结阻塞属于整批派工检查。
    const events = readEvents({ dataDir: env.dataDir, limit: 50 });
    const rules = new Set(events.map(e => e.rule));
    assert.ok(rules.has('require_swarm_blueprint'));
    assert.ok(events.some(e => e.action === 'deny' && /共享基线冻结/.test(e.reason)));
    assert.ok(rules.has('stop_blueprint_incomplete'));
  } finally {
    env.cleanup();
  }
});

test('blueprint-cli: 端到端命令行 init -> status -> advance -> close 闭环', async () => {
  const env = createBlueprintFixtureEnv();
  try {
    const inputPath = join(env.root, 'bp-input.json');
    writeFileSync(inputPath, JSON.stringify(makeSampleEngineeringBlueprint(), null, 2), 'utf8');

    const origWrite = process.stdout.write;
    const capture = async (argv) => {
      let buf = '';
      process.stdout.write = (chunk) => {
        buf += String(chunk);
        return true;
      };
      try {
        const code = await runBlueprintCli(argv);
        return { code, json: JSON.parse(buf) };
      } finally {
        process.stdout.write = origWrite;
      }
    };

    const conversationId = 'c-cli-owner';
    const proof = createBlueprintProof({ ...env, conversationId });
    const args = ['--workspace', env.workspaceRoot, '--conversation', conversationId, '--data-dir', env.dataDir, '--app-data-dir', env.appDataDir];
    const r1 = await capture(['init', ...args, '--file', inputPath]);
    assert.equal(r1.code, 0);
    assert.equal(r1.json.ok, true);
    assert.equal(r1.json.status, 'ready');

    const r2 = await capture(['status', ...args]);
    assert.equal(r2.code, 0);
    assert.equal(r2.json.status, 'ready');
    assert.equal(r2.json.activePhase.id, 'P1');

    const r3 = await capture(['advance', ...args, '--phase', 'P1', '--stage', 'freeze', '--status', 'completed']);
    assert.equal(r3.code, 0);
    assert.equal(r3.json.phase.stages.freeze.status, 'completed');

    const refused = await capture(['close', ...args]);
    assert.notEqual(refused.code, 0);
    assert.equal(refused.json.ok, false);
    proof.land('P1');
    const r4 = await capture(['close', ...args]);
    assert.equal(r4.code, 0);
    assert.equal(r4.json.blueprint.status, 'completed');
  } finally {
    env.cleanup();
  }
});
