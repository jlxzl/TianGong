import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from '../src/core/settings.mjs';
import {
  getEffectiveReviewPhaseForSlice,
  getFinalReviewPhase,
  isAtFinalOnlyGateBoundary,
  isFinalOnlyCrossPhaseRepair
} from '../src/core/blueprint-graph.mjs';
import { evaluateAcceptanceRequirements } from '../src/core/blueprint-acceptance.mjs';
import { initBlueprint, readBlueprint, sanitizeBlueprint } from '../src/core/blueprint.mjs';
import { computeBlueprintWorkset, evaluateSessionCycleReadiness, inspectSwarmBusinessWorkers } from '../src/core/session-health.mjs';
import { applyDispatchPolicy, contextBudget, dispatchBudget } from '../src/core/engineering-policy.mjs';
import { engineeringReport } from '../src/core/engineering-brief.mjs';
import { buildFreshSessionPrompt } from '../src/core/blueprint-supervisor.mjs';
import { observeBlueprintFleet } from '../src/core/fleet-view.mjs';
import { checkForRelease, runUpdateCheck } from '../src/core/updater.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { evaluateOnDemandConfigInject } from '../src/modules/quota-guard/on-demand-inject.mjs';
import { checkWriteScopesConflict } from '../src/core/blueprint.mjs';
import { createBlueprintFixtureEnv } from './helpers/blueprint-fixture.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const sha = (v) => createHash('sha256').update(String(v)).digest('hex');

test('主线 A：final_only 跨阶段终审挂靠、onlySliceIds 正反向与 dependsOn 闭包、workset 阶段里程碑、策略限流边界对照', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tg-v15-track-a-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, 'ws');
  mkdirSync(join(ws, 'reports'), { recursive: true });

  const now = 1_799_000_000_000;
  const authorId = sha('author-a');
  const d1 = sha('d1');
  const d2 = sha('d2');
  const bp = sanitizeBlueprint({
    id: 'bp-track-a',
    version: 3,
    acceptanceVersion: 1,
    kind: 'engineering',
    orchestration: 'subagent',
    reviewScope: 'final_only',
    workspaceRoot: ws,
    activeConversationId: 'conv-root',
    status: 'executing',
    createdAt: now - 50000,
    updatedAt: now,
    acceptanceCriteria: ['P1-S0 前置通过', 'P1-S1 通过', 'P1-S2 通过'],
    requirements: [
      { id: 'R0', criterionIndex: 0, source: 'spec', phaseId: 'P1', sliceId: 'S0', scope: 'local', kind: 'test', environment: 'isolated', command: 'node r0.mjs', reportPath: 'reports/r0.json', cases: [{ id: 'C0', assertions: ['ok'] }], requiresSignoff: false },
      { id: 'R1', criterionIndex: 1, source: 'spec', phaseId: 'P1', sliceId: 'S1', dependsOn: ['R0'], scope: 'local', kind: 'test', environment: 'isolated', command: 'node r1.mjs', reportPath: 'reports/r1.json', cases: [{ id: 'C1', assertions: ['ok'] }], requiresSignoff: false },
      { id: 'R2', criterionIndex: 2, source: 'spec', phaseId: 'P1', sliceId: 'S2', scope: 'local', kind: 'test', environment: 'isolated', command: 'node r2.mjs', reportPath: 'reports/r2.json', cases: [{ id: 'C2', assertions: ['ok'] }], requiresSignoff: false }
    ],
    phases: [
      {
        id: 'P1',
        title: '基础阶段',
        status: 'completed',
        checkpoint: { digest: sha('p1-cp'), at: now - 30000, authors: [authorId], reviewers: [] },
        stages: {
          freeze: { status: 'skipped' },
          build: {
            status: 'completed',
            waves: [{
              id: 'W1',
              slices: [
                { id: 'S0', title: '片0', owner: 'eng-0', writeScopes: ['src/s0.mjs'], verifyCmd: 'node t0.mjs', status: 'accepted' },
                { id: 'S1', title: '片1', owner: 'eng-1', writeScopes: ['src/s1.mjs'], verifyCmd: 'node t1.mjs', status: 'accepted' },
                { id: 'S2', title: '片2', owner: 'eng-2', writeScopes: ['src/s2.mjs'], verifyCmd: 'node t2.mjs', status: 'accepted' }
              ]
            }]
          },
          review: { status: 'skipped' },
          verify: { status: 'completed', mode: 'live', entryPoints: ['cli'] },
          land: { status: 'completed', regressionCmd: 'node t1.mjs' }
        }
      },
      {
        id: 'P2',
        title: '最终交付',
        status: 'in_progress',
        checkpoint: { digest: sha('p2-cp'), at: now - 10000, firstAt: now - 10000, authors: [authorId], reviewers: [] },
        stages: {
          freeze: { status: 'skipped' },
          build: {
            status: 'completed',
            waves: [{
              id: 'W1',
              slices: [
                { id: 'S3', title: '片3', owner: 'eng-3', writeScopes: ['src/s3.mjs'], verifyCmd: 'node t3.mjs', status: 'accepted' }
              ]
            }]
          },
          review: { status: 'in_progress', invariants: ['不变量'] },
          verify: {
            status: 'pending',
            mode: 'live',
            entryPoints: ['web'],
            flows: [{ id: 'F1', role: 'admin', kind: 'mutation', steps: ['提交并刷新'], persistCheck: true }]
          },
          land: { status: 'pending', regressionCmd: 'node t3.mjs' }
        }
      }
    ],
    runtime: {
      generation: 1,
      finalReviewRepairedSlices: ['S1'],
      sliceEvidence: {
        S0: { reviewStatus: 'passed', verifyPassed: true, verifyCmd: 'node t0.mjs', independenceLevel: 'new_member_independent_review', outputDigest: sha('d0'), receiptRef: sha('rec-s0'), authors: [authorId], reviewers: [] },
        S1: { reviewStatus: 'passed', verifyPassed: true, verifyCmd: 'node t1.mjs', independenceLevel: 'new_member_independent_review', outputDigest: d1, receiptRef: sha('rec-s1'), authors: [authorId], reviewers: [] },
        S2: { reviewStatus: 'passed', verifyPassed: true, verifyCmd: 'node t2.mjs', independenceLevel: 'new_member_independent_review', outputDigest: d2, receiptRef: sha('rec-s2'), authors: [authorId], reviewers: [] },
        S3: { reviewStatus: 'passed', verifyPassed: true, verifyCmd: 'node t3.mjs', independenceLevel: 'new_member_independent_review', outputDigest: sha('d3'), receiptRef: sha('rec-s3'), authors: [authorId], reviewers: [] }
      },
      phaseEvidence: {
        P1: { digest: sha('p1-cp'), regressionPassed: true, landed: true, receiptRef: sha('land-p1') },
        P2: { digest: sha('p2-cp'), finalAudited: false, regressionPassed: false, visualVerified: false }
      }
    }
  });

  // 1) 共享终审阶段挂靠 & 跨阶段修复识别；review=in_progress 时不判为交棒边界（防与 PreToolUse 打架）
  assert.equal(getFinalReviewPhase(bp)?.id, 'P2');
  assert.equal(getEffectiveReviewPhaseForSlice(bp, bp.phases[0])?.id, 'P2');
  assert.equal(isFinalOnlyCrossPhaseRepair(bp, bp.phases[0].stages.build.waves[0].slices[1], bp.phases[0]), true);
  assert.equal(isAtFinalOnlyGateBoundary(bp), false, 'review=in_progress 进行中不应判定为终审前交棒边界');

  // 2) evaluateAcceptanceRequirements onlySliceIds：排除未波及 S2（即使 S2 缺报告/未跑），但沿 dependsOn 拉入 R0
  const r0Bytes = Buffer.from(JSON.stringify({
    version: 1, scope: 'local', kind: 'test', environment: 'isolated',
    startedAt: now - 9000, completedAt: now - 8000,
    cases: [{ id: 'C0', status: 'passed', assertions: [{ id: 'ok', status: 'passed' }] }]
  }));
  const r1Bytes = Buffer.from(JSON.stringify({
    version: 1, scope: 'local', kind: 'test', environment: 'isolated',
    startedAt: now - 5000, completedAt: now - 4000,
    cases: [{ id: 'C1', status: 'passed', assertions: [{ id: 'ok', status: 'passed' }] }]
  }));
  writeFileSync(join(ws, 'reports', 'r0.json'), r0Bytes);
  writeFileSync(join(ws, 'reports', 'r1.json'), r1Bytes);
  const r0Digest = createHash('sha256').update(r0Bytes).digest('hex');
  const r1Digest = createHash('sha256').update(r1Bytes).digest('hex');

  // 反向：若缺 R0 回执，即使 onlySliceIds 仅含 S1，因 R1 dependsOn R0 必须阻断
  const accMissingDep = evaluateAcceptanceRequirements(bp, {
    phaseId: 'P1',
    onlySliceIds: new Set(['S1']),
    workspaceRoot: ws,
    candidateDigest: sha('p2-cp'),
    receipts: [{ name: 'run_command', cwd: ws, command: 'node r1.mjs', at: now - 6000, completedAt: now - 3000, passed: true, reportDigest: r1Digest }],
    authorIds: [authorId],
    signoffs: [],
    authorizations: [],
    scope: 'local'
  });
  assert.equal(accMissingDep.ok, false, '缺少 dependsOn 前置 R0 回执必须拦截');

  // 正向：补齐 R0 与 R1 回执后，未波及的 S2（R2）完全无回执也应精准通过
  const accFiltered = evaluateAcceptanceRequirements(bp, {
    phaseId: 'P1',
    onlySliceIds: new Set(['S1']),
    workspaceRoot: ws,
    candidateDigest: sha('p2-cp'),
    receipts: [
      { name: 'run_command', cwd: ws, command: 'node r0.mjs', at: now - 9500, completedAt: now - 7500, passed: true, reportDigest: r0Digest },
      { name: 'run_command', cwd: ws, command: 'node r1.mjs', at: now - 6000, completedAt: now - 3000, passed: true, reportDigest: r1Digest }
    ],
    authorIds: [authorId],
    signoffs: [],
    authorizations: [],
    scope: 'local'
  });
  assert.equal(accFiltered.ok, true, JSON.stringify(accFiltered.gaps));
  assert.deepEqual(accFiltered.items.map(i => i.id), ['R0', 'R1']);

  // 3) computeBlueprintWorkset 将阶段终审/验证里程碑纳入 progressDigest，并在已落地前序阶段标出跨阶段返修切片
  const wsBefore = computeBlueprintWorkset(bp);
  assert.ok(wsBefore.outstanding.some(line => line.includes('P1') && line.includes('S1')));
  bp.phases[1].stages.review.status = 'completed';
  bp.runtime.phaseEvidence.P2.finalAudited = true;
  assert.equal(isAtFinalOnlyGateBoundary(bp), true, 'review=completed 且 verify=pending 应识别为实机前自然交棒边界');
  const wsAfterReview = computeBlueprintWorkset(bp);
  assert.notEqual(wsAfterReview.progressDigest, wsBefore.progressDigest, '完成全工程终审应刷新 progressDigest 防误触无进展硬停');

  // 4) final_only vs per_phase 策略预算对照：final_only 225K 满 6 路、260K 限 4 路、278K 限 2 路；per_phase 末阶段仍 380K
  const qg = DEFAULT_SETTINGS.modules.quotaGuard;
  assert.equal(contextBudget(bp, qg, 225000).ceiling, 300000);
  assert.equal(contextBudget(bp, qg, 225000).level, 'normal');
  assert.equal(contextBudget(bp, qg, 260000).level, 'limited');
  assert.equal(contextBudget(bp, qg, 278000).level, 'tight');
  const sch = {
    ready: Array.from({ length: 6 }, (_, i) => ({
      id: `X${i}`, phaseId: 'P2', owner: `w-${i}`, writeScopes: [`src/x${i}.mjs`],
      slice: { id: `X${i}`, writeScopes: [`src/x${i}.mjs`], inputs: [] }, remainingDepth: 1, unblockCount: 0
    })),
    blocked: [], suggestions: [], inProgress: []
  };
  applyDispatchPolicy(bp, sch, { qg, tokens: 225000 }, checkWriteScopesConflict);
  assert.equal(sch.batch.length, 6, 'final_only 225K 不应提前砍半并发');
  assert.equal(dispatchBudget(bp, sch, { qg, tokens: 260000 }).limit, 4, 'final_only 260K 温和收敛至 4 路');
  assert.equal(dispatchBudget(bp, sch, { qg, tokens: 278000 }).limit, 2, 'final_only 278K tight 档限 2 路');
  const perPhaseBp = structuredClone(bp);
  perPhaseBp.reviewScope = 'per_phase';
  perPhaseBp.phases[0].stages.review.status = 'completed';
  for (const sid of ['S0', 'S1', 'S2']) perPhaseBp.runtime.sliceEvidence[sid].reviewers = [sha('rev-p1')];
  assert.equal(contextBudget(perPhaseBp, qg, 285000).ceiling, 380000, 'per_phase 末阶段仍保留 380K 上限');
});

test('主线 B + C：v3 默认 subagent（全灭 Swarm 也落 subagent）、只读审查派工+send_message、DB 活性交叉核验防假豁免、通道 A 排只读审、240K 正反向交棒', (t) => {
  const env = createBlueprintFixtureEnv();
  t.after(() => env.cleanup());
  const now = 1_799_100_000_000;
  const rootConv = 'c-v15-sub-root';
  env.addConv(rootConv);
  env.setConvGen(rootConv, { ctxTokens: 250_000, modelName: 'gemini-4-neon-xhigh', lastRequestMs: now - 5000 });
  env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });

  // 即使目录下存在已全员 killed 的旧 Swarm members.json，新 v3 蓝图仍应默认落 subagent
  const swarmDir = join(env.appDataDir, 'brain', rootConv, '.system_generated', 'swarm');
  mkdirSync(swarmDir, { recursive: true });
  writeFileSync(join(swarmDir, 'members.json'), JSON.stringify({
    members: { 'old-worker': { role: 'worker', killed: true } }
  }));

  const initRes = initBlueprint({
    version: 3,
    kind: 'engineering',
    goal: '验证默认 subagent 编排',
    envCheck: { checked: true },
    phases: [{
      id: 'P1',
      title: '交付',
      stages: {
        build: { waves: [{ id: 'W1', slices: [
          { id: 'S0', title: '契约底座', kind: 'freeze', owner: 'eng-freeze', writeScopes: ['src/contract.mjs'], dependsOn: [], verifyCmd: 'node --test' },
          { id: 'S1', title: '实施', owner: 'eng-sub', writeScopes: ['src/a.mjs'], dependsOn: ['S0'], verifyCmd: 'node --test' }
        ] }] },
        review: { invariants: ['正确'] },
        verify: { mode: 'live', entryPoints: ['cli'], flows: [{ id: 'F1', role: 'admin', kind: 'mutation', steps: ['写入并刷新'], persistCheck: true }] },
        land: { regressionCmd: 'node --test' }
      }
    }]
  }, { workspaceRoot: env.workspaceRoot, conversationId: rootConv, dataDir: env.dataDir, appDataDir: env.appDataDir, now });
  assert.equal(initRes.ok, true, JSON.stringify(initRes.validation));
  assert.equal(initRes.blueprint.orchestration, 'subagent');
  assert.equal(initRes.blueprint.reviewScope, 'final_only');

  // 1) subagent 模式下通过 invoke_subagent(TypeName="self" 和 "research") 派发独立只读终审员均受 reviewer 模型锁保护并注入 send_message
  for (const typeName of ['self', 'research']) {
    const revAllow = dispatchHookEvent('PreToolUse', {
      conversationId: rootConv,
      workspacePaths: [env.workspaceRoot],
      lastUserInput: '开始独立终审',
      toolCall: {
        name: 'invoke_subagent',
        args: {
          TypeName: typeName,
          Role: `final-${typeName === 'self' ? '1' : '2'}`,
          Model: DEFAULT_SETTINGS.modules.quotaGuard.modelRouting.roles.codeReviewer,
          Prompt: '[readonly]\nTG-TASK final P1\n审查 P1 改动'
        }
      }
    }, { ...env, now: now + 10 });
    assert.equal(revAllow.decision, 'allow', `${typeName} 独立终审员应放行: ${JSON.stringify(revAllow)}`);
    assert.match(String(revAllow.overwrite?.Prompt || ''), /【天工独立审查】.*send_message/, `${typeName} 应注入 send_message 回报要求`);
  }

  // 错用非审查档位模型派 final-3 必须被拦截
  const revWrongModel = dispatchHookEvent('PreToolUse', {
    conversationId: rootConv,
    workspacePaths: [env.workspaceRoot],
    lastUserInput: '派错档位终审',
    toolCall: {
      name: 'invoke_subagent',
      args: { TypeName: 'research', Role: 'final-3', Model: 'flash_lite', Prompt: '[readonly]\nTG-TASK final P1\n审查 P1 改动' }
    }
  }, { ...env, now: now + 20 });
  assert.equal(revWrongModel.decision, 'deny');
  assert.match(revWrongModel.reason, /模型档位/);

  // 2) inspectSwarmBusinessWorkers：计入排队中业务子代理、排除只读审查员、DB 已 IDLE 时不采信陈旧 JSON 描述符
  const subDir = join(env.appDataDir, 'brain', rootConv, '.system_generated', 'subagents');
  mkdirSync(subDir, { recursive: true });
  writeFileSync(join(subDir, 'c-sub-eng-1.json'), JSON.stringify({
    conversationId: 'c-sub-eng-1',
    state: 'SUBAGENT_STATE_QUEUED',
    subagentDescriptor: { typeName: 'self', role: 'eng-sub' }
  }));
  writeFileSync(join(subDir, 'c-sub-rev-1.json'), JSON.stringify({
    conversationId: 'c-sub-rev-1',
    state: 'SUBAGENT_STATE_RUNNING',
    subagentDescriptor: { typeName: 'self', role: 'final-1' }
  }));
  writeFileSync(join(subDir, 'c-sub-stale.json'), JSON.stringify({
    conversationId: 'c-sub-stale',
    state: 'SUBAGENT_STATE_RUNNING',
    subagentDescriptor: { typeName: 'self', role: 'stale-eng' }
  }));
  env.addConv('c-sub-stale', rootConv, 'self', 1, 'CASCADE_RUN_STATUS_IDLE');
  const inspected = inspectSwarmBusinessWorkers(rootConv, { appDataDir: env.appDataDir });
  assert.equal(inspected.totalWorkers, 3, '旧 killed Swarm 1 + 业务子代理 2，排除只读审查员 final-1');
  assert.deepEqual(inspected.activeWorkers, ['eng-sub'], '仅运行/排队中业务子代理活跃，排除 final-1 与 DB 已 IDLE 的 stale-eng');

  // 将蓝图标为 executing 且 S1 in_progress，Stop 门禁应因在途子代理静默避让
  const bpNow = readBlueprint(initRes.blueprintPath);
  bpNow.status = 'executing';
  bpNow.phases[0].status = 'in_progress';
  bpNow.phases[0].stages.build.status = 'in_progress';
  bpNow.phases[0].stages.build.waves[0].slices[1].status = 'in_progress';
  writeFileSync(initRes.blueprintPath, JSON.stringify(bpNow, null, 2));
  const stopWhileSubRunning = dispatchHookEvent('Stop', {
    conversationId: rootConv,
    workspacePaths: [env.workspaceRoot],
    lastUserInput: '继续推进',
    fullyIdle: true,
    executionNum: 0,
    continuationActive: false
  }, { ...env, now: now + 30 });
  assert.deepEqual(stopWhileSubRunning, {}, 'subagent 在途等待时 Stop 不得误唤醒主规划者');

  // observeBlueprintFleet 通过 subagentDescriptor.role 匹配到 eng-sub，且不被同名 workflow 成员干扰为 duplicate
  const fleetObs = observeBlueprintFleet(bpNow, [
    { conversationId: 'c-sub-eng-1', isRoot: false, depth: 1, agentName: 'self', displayName: 'self', killed: false, isRunning: true },
    { conversationId: 'c-wf-1', isRoot: false, depth: 1, kind: 'workflow', isWorkflowAgent: true, agentName: 'self', displayName: 'eng-sub', killed: false, isRunning: true }
  ], null, [bpNow.phases[0]], { appDataDir: env.appDataDir });
  assert.equal(fleetObs.observations.length, 1);
  assert.equal(fleetObs.observations[0].state, 'running');
  assert.equal(fleetObs.observations[0].needsReconciliation, false);

  // 3) 通道 A 向 subagent 实施子代理注入边界提醒，但不向 [readonly] TG-TASK 只读审查员注入可写实施提醒
  const subInject = evaluateOnDemandConfigInject(
    { conversationId: 'c-sub-eng-1', workspacePaths: [env.workspaceRoot], lastUserInput: '实施 S1' },
    { settings: DEFAULT_SETTINGS, dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 40 },
    { getHierarchy: () => ({ self: { isChild: true, rootConversationId: rootConv, kind: 'subagent', agentName: 'self' }, treeHasActiveSwarm: false }) }
  );
  const subInjectText = (subInject?.injectSteps || []).map(s => s.systemMessage?.systemMessage || '').join('\n');
  assert.match(subInjectText, /天工工程成员提醒/, 'subagent 编排下的可写子代理应收到通道 A 边界提醒');

  const readonlyRevInject = evaluateOnDemandConfigInject(
    { conversationId: 'c-sub-rev-1', workspacePaths: [env.workspaceRoot], lastUserInput: '[readonly]\nTG-TASK final P1\n审查改动' },
    { settings: DEFAULT_SETTINGS, dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 45 },
    { getHierarchy: () => ({ self: { isChild: true, rootConversationId: rootConv, kind: 'subagent', agentName: 'self' }, treeHasActiveSwarm: false }) }
  );
  const readonlyRevText = (readonlyRevInject?.injectSteps || []).map(s => s.systemMessage?.systemMessage || '').join('\n');
  assert.doesNotMatch(readonlyRevText, /天工工程成员提醒/, '只读 TG-TASK 审查员不应收到可写实施边界提醒');

  // 4) 全片验收进入 final_only 终审前边界：230K (<240K) 不交棒，250K (>=240K) 触发 pre_final_gate；per_phase 不触发
  const [s0, s1] = bpNow.phases[0].stages.build.waves[0].slices;
  const aHash = sha('a1');
  const rHash = sha('r1');
  s0.status = 'accepted';
  s1.status = 'accepted';
  bpNow.runtime.sliceEvidence = {
    S0: { reviewStatus: 'passed', verifyPassed: true, verifyCmd: 'node --test', independenceLevel: 'new_member_independent_review', outputDigest: sha('o0'), receiptRef: sha('rec0'), authors: [aHash], reviewers: [rHash] },
    S1: { reviewStatus: 'passed', verifyPassed: true, verifyCmd: 'node --test', independenceLevel: 'new_member_independent_review', outputDigest: sha('o1'), receiptRef: sha('rec1'), authors: [aHash], reviewers: [] }
  };
  writeFileSync(initRes.blueprintPath, JSON.stringify(bpNow, null, 2));

  // 反向：230K < 240K -> 0 棒直通
  env.setConvGen(rootConv, { ctxTokens: 230_000, modelName: 'gemini-4-neon-xhigh', lastRequestMs: now - 5000 });
  const readinessLow = evaluateSessionCycleReadiness(bpNow, rootConv, {
    settings: DEFAULT_SETTINGS, dataDir: env.dataDir, appDataDir: env.appDataDir, quotaSamplesPath: env.quotaSamplesPath, now: now + 48
  });
  assert.equal(readinessLow.shouldYield, false, '230K 低于 240K 终审前交棒线不应提前交棒');

  // 正向：250K >= 240K -> 触发 pre_final_gate
  env.setConvGen(rootConv, { ctxTokens: 250_000, modelName: 'gemini-4-neon-xhigh', lastRequestMs: now - 5000 });
  const readiness = evaluateSessionCycleReadiness(bpNow, rootConv, {
    settings: DEFAULT_SETTINGS, dataDir: env.dataDir, appDataDir: env.appDataDir, quotaSamplesPath: env.quotaSamplesPath, now: now + 50
  });
  assert.equal(readiness.shouldYield, true);
  assert.equal(readiness.primaryReason, 'pre_final_gate');
  assert.equal(readiness.atFinalOnlyGate, true);

  // 反向：per_phase 不触发 pre_final_gate
  const bpPerPhase = structuredClone(bpNow);
  bpPerPhase.reviewScope = 'per_phase';
  const readinessPer = evaluateSessionCycleReadiness(bpPerPhase, rootConv, {
    settings: DEFAULT_SETTINGS, dataDir: env.dataDir, appDataDir: env.appDataDir, quotaSamplesPath: env.quotaSamplesPath, now: now + 52
  });
  assert.equal(readinessPer.shouldYield, false, 'per_phase 末阶段 250K 远低于 380K 不触发换脑');

  const prompt = buildFreshSessionPrompt(bpNow);
  assert.match(prompt, /orchestration=subagent \| reviewScope=final_only/);
  assert.match(prompt, /F1\[mutation\/admin\/persist\]/);
  assert.match(prompt, /invoke_subagent \/ send_message/);

  // 5) engineeringReport：纯免逐片审给出机检验收提示，含 freeze 切片时仍给出派审提示
  s1.status = 'in_review';
  const repFast = engineeringReport(bpNow, {
    accepted: [], inReview: [{ id: 'S1', phaseId: 'P1', slice: s1 }],
    inProgress: [], ready: [], blocked: [], skipped: [], batch: [], suggestions: []
  });
  assert.ok(repFast.lines.some(l => l.includes('免逐片审切片请主规划核对写归属')));
  assert.ok(!repFast.lines.some(l => l.includes('派审前查 status 的 review')));

  s0.status = 'in_review';
  const repFreeze = engineeringReport(bpNow, {
    accepted: [], inReview: [{ id: 'S0', phaseId: 'P1', slice: s0 }],
    inProgress: [], ready: [], blocked: [], skipped: [], batch: [], suggestions: []
  });
  assert.ok(repFreeze.lines.some(l => l.includes('派审前查 status 的 review')));
});

test('主线 D + CLI + Updater：重试/5xx降级/恶意Origin拦截/HEAD 405回落、CLI research 不误标 subagent、前端源码契约', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tg-v15-updater-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1) checkForRelease 瞬态 ECONNRESET 重试 1 次成功
  let calls = 0;
  const retryOk = await checkForRelease({
    currentVersion: '1.15.0',
    retryDelayMs: 0,
    fetcher: async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });
      return new Response(JSON.stringify({ tag_name: 'v1.15.1', assets: [] }), { status: 200 });
    }
  });
  assert.equal(calls, 2);
  assert.equal(retryOk.status, 'available');
  assert.equal(retryOk.latestVersion, '1.15.1');

  // 2) 全部失败时 update-state 透出 ECONNRESET 根因
  const failCheck = await runUpdateCheck({
    dataDir: root,
    currentVersion: '1.15.0',
    fetcher: async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('Client network socket disconnected'), { code: 'ECONNRESET' }) });
    }
  });
  assert.equal(failCheck.result.status, 'failed');
  assert.match(failCheck.result.error, /ECONNRESET/);

  // 3) API 连续 503 降级 302 探测 + HEAD 405 自动回落 Range GET (206)
  const webFallback = await checkForRelease({
    currentVersion: '1.15.0',
    retryDelayMs: 0,
    fetcher: async (url, init = {}) => {
      if (String(url).includes('api.github.com')) return new Response('', { status: 503 });
      if (String(url).endsWith('/releases/latest')) {
        return new Response('', { status: 302, headers: { location: 'https://github.com/jlxzl/TianGong/releases/tag/v1.15.1' } });
      }
      if (init.method === 'HEAD') return new Response('', { status: 405 });
      if (init.method === 'GET' && init.headers?.Range === 'bytes=0-0') return new Response('a', { status: 206 });
      return new Response('', { status: 404 });
    }
  });
  assert.equal(webFallback.status, 'available');
  assert.equal(webFallback.canInstall, true);

  // 4) 恶意域名 302 Location 必须被拒绝
  const evilRedirect = await checkForRelease({
    currentVersion: '1.15.0',
    retryDelayMs: 0,
    fetcher: async (url) => {
      if (String(url).includes('api.github.com')) return new Response('', { status: 429 });
      return new Response('', { status: 302, headers: { location: 'https://evil.example/jlxzl/TianGong/releases/tag/v9.9.9' } });
    }
  });
  assert.equal(evilRedirect.status, 'rate-limited');

  // 5) settings preFinalGateCtxTokens 规范化与边界钳制
  saveSettings({ modules: { quotaGuard: { sessionCycle: { ctxThresholdTokens: 260000, preFinalGateCtxTokens: 320000 } } } }, { dataDir: root });
  const norm = loadSettings({ dataDir: root });
  assert.equal(norm.modules.quotaGuard.sessionCycle.preFinalGateCtxTokens, 260000);

  // 6) 真实 CLI 入口（dist/blueprint-cli.mjs）：research 蓝图不误标 subagent；v3 工程蓝图输出 subagent · final_only
  const cliPath = join(REPO_ROOT, 'dist', 'blueprint-cli.mjs');
  const wsRes = join(root, 'ws-research');
  mkdirSync(wsRes, { recursive: true });
  const resInput = join(root, 'research.json');
  writeFileSync(resInput, JSON.stringify({
    kind: 'research',
    goal: '只读调研',
    envCheck: { checked: true },
    phases: [{ id: 'P1', title: '调研', stages: { build: { waves: [] }, review: {}, verify: {}, land: {} } }]
  }));
  const envCli = { ...process.env, TIANGONG_DATA_DIR: join(root, 'cli-data') };
  execFileSync(process.execPath, [cliPath, 'init', '--workspace', wsRes, '--conversation', 'c-cli-res', '--file', resInput], { env: envCli });
  const resStatus = JSON.parse(execFileSync(process.execPath, [cliPath, 'status', '--workspace', wsRes, '--json'], { env: envCli, encoding: 'utf8' }));
  assert.equal(resStatus.orchestration, '', 'research 蓝图不应误标为 subagent');

  const wsEng = join(root, 'ws-eng');
  mkdirSync(wsEng, { recursive: true });
  const engInput = join(root, 'eng.json');
  writeFileSync(engInput, JSON.stringify({
    version: 3,
    kind: 'engineering',
    goal: '新工程默认验证',
    envCheck: { checked: true },
    phases: [{ id: 'P1', title: '交付', stages: {
      build: { waves: [{ id: 'W1', slices: [{ id: 'S1', title: '片1', owner: 'eng-1', writeScopes: ['src/a.mjs'], dependsOn: [], verifyCmd: 'node --test' }] }] },
      review: { invariants: ['ok'] }, verify: { mode: 'live', entryPoints: ['cli'] }, land: { regressionCmd: 'node --test' }
    } }]
  }));
  execFileSync(process.execPath, [cliPath, 'init', '--workspace', wsEng, '--conversation', 'c-cli-eng', '--file', engInput], { env: envCli });
  const engStatus = JSON.parse(execFileSync(process.execPath, [cliPath, 'status', '--workspace', wsEng, '--json'], { env: envCli, encoding: 'utf8' }));
  assert.equal(engStatus.orchestration, 'subagent');
  assert.equal(engStatus.reviewScope, 'final_only');

  // 7) 前端源码相对路径断言：session-tabs 监听 blueprint-cycle-changed 且 forceRefresh: true；CSS 含 is-unverified
  const sessionTabsSrc = readFileSync(join(REPO_ROOT, 'src', 'sidecar', 'session-tabs.js'), 'utf8');
  assert.match(sessionTabsSrc, /name === 'blueprint-cycle-changed'[\s\S]{0,400}forceRefresh:\s*true/);
  const cssSrc = readFileSync(join(REPO_ROOT, 'src', 'ui', 'session-views.css'), 'utf8');
  assert.match(cssSrc, /\.tg-fleet-bp-phase-pill\.is-unverified[\s\S]{0,160}--tg-v-warning/);
  assert.match(cssSrc, /\.tg-fleet-bp-stage\.is-unverified[\s\S]{0,160}--tg-v-warning/);
});
