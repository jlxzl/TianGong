/**
 * 天工（TianGong）蓝图单真相停旧启新（yield / claim / Sidecar Supervisor / 换脑守卫）全链路测试
 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  claimBlueprintSession,
  closeBlueprint,
  initBlueprint,
  readBlueprint,
  reserveBlueprintCycleSpawn,
  setBlueprintPaused,
  yieldBlueprintSession
} from '../src/core/blueprint.mjs';
import { listActiveBlueprints } from '../src/core/blueprint-registry.mjs';
import {
  buildFreshSessionPrompt,
  runBlueprintSupervisorTick
} from '../src/core/blueprint-supervisor.mjs';
import { createAntigravitySessionDriver } from '../src/core/host-session-driver.mjs';
import { countTranscriptCompactions, inspectGitWorkspace } from '../src/core/session-health.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { createBlueprintFixtureEnv, makeSampleEngineeringBlueprint } from './helpers/blueprint-fixture.mjs';
import { createBlueprintProof } from './helpers/blueprint-proof.mjs';

function makeTwoPhaseBlueprint() {
  return makeSampleEngineeringBlueprint({
    phases: [
      makeSampleEngineeringBlueprint().phases[0],
      {
        id: 'P2',
        title: '第二阶段收官',
        stages: {
          freeze: { sharedFiles: [], contracts: [] },
          build: { waves: [{ id: 'W1', slices: [{ id: 'P2-S1', owner: 'worker-p2', writeScopes: ['src/p2/**'], verifyCmd: 'npm test' }] }] },
          review: { invariants: ['无回归'] },
          verify: { mode: 'live', entryPoints: ['cli'], scenarios: ['实跑'] },
          land: { regressionCmd: 'npm test' }
        }
      }
    ]
  });
}

function startMockConversationServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const parsed = body ? JSON.parse(body) : {};
        const method = req.url.split('/').pop();
        const result = handler({ method, headers: req.headers, body: parsed });
        res.writeHead(result.status || 200, { 'Content-Type': result.contentType || 'application/json' });
        res.end(typeof result.payload === 'string' ? result.payload : JSON.stringify(result.payload));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        lsAddress: `127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}

test('停旧启新全闭环：yield 释放租约 -> 旧会话仍在运行不抢跑 -> 彻底 idle 后经本地 HTTP 服务单次拉起新会话', async (t) => {
  const env = createBlueprintFixtureEnv();
  t.after(() => env.cleanup());
  const now = 1_798_000_000_000;
  const root1 = 'conv-cycle-root-1';
  execFileSync('git', ['-C', env.workspaceRoot, 'init'], { stdio: 'ignore' });
  writeFileSync(join(env.workspaceRoot, '.gitkeep'), '', 'utf8');
  execFileSync('git', ['-C', env.workspaceRoot, 'add', '.gitkeep'], { stdio: 'ignore' });
  execFileSync('git', ['-C', env.workspaceRoot, '-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], { stdio: 'ignore' });
  env.addConv(root1, '', '', 0, 'CASCADE_RUN_STATUS_RUNNING');
  env.setConvGen(root1, { ctxTokens: 390_000, modelName: 'gemini-4-neon-xhigh', lastRequestMs: now - 5000 });
  env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });

  const init = initBlueprint(makeTwoPhaseBlueprint(), {
    workspaceRoot: env.workspaceRoot,
    conversationId: root1,
    dataDir: env.dataDir,
    now
  });
  assert.equal(init.ok, true);
  assert.equal(listActiveBlueprints({ dataDir: env.dataDir }).length, 1);

  // P1 验收落地产生真实客观进展
  const proof = createBlueprintProof({ ...env, conversationId: root1, now: now + 100 });
  const land = proof.land('P1');
  assert.equal(land.ok, true);
  assert.equal(land.cycleCheck?.shouldYield, true);

  // 允许蓝图写范围内的半阶段增量文件，拦截蓝图写范围外的未知脏改动
  mkdirSync(join(env.workspaceRoot, 'src', 'outside'), { recursive: true });
  writeFileSync(join(env.workspaceRoot, 'src', 'outside', 'stray.mjs'), 'export const x = 1;\n', 'utf8');
  const outScopeYield = yieldBlueprintSession({
    workspaceRoot: env.workspaceRoot,
    conversationId: root1,
    reason: 'watermark',
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: now + 200
  });
  assert.equal(outScopeYield.ok, false);
  assert.equal(outScopeYield.code, 'OUT_OF_SCOPE_DIRTY');

  // 清除范围外文件，改放蓝图声明范围内的增量文件 -> 经真实 git 核验放行 yield
  unlinkSync(join(env.workspaceRoot, 'src', 'outside', 'stray.mjs'));
  mkdirSync(join(env.workspaceRoot, 'src', 'p2'), { recursive: true });
  writeFileSync(join(env.workspaceRoot, 'src', 'p2', 'draft.mjs'), 'export const ok = true;\n', 'utf8');
  const cleanYield = yieldBlueprintSession({
    workspaceRoot: env.workspaceRoot,
    conversationId: root1,
    reason: 'watermark',
    projectId: 'proj-01',
    model: 'gemini-4-neon-xhigh',
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    quotaSamplesPath: env.quotaSamplesPath,
    now: now + 300
  });
  assert.equal(cleanYield.ok, true, cleanYield.message);
  assert.ok(cleanYield.scopedDirtyCount >= 1);
  assert.equal(readBlueprint(init.blueprintPath).activeConversationId, '');
  assert.equal(readBlueprint(init.blueprintPath).runtime.cycle.state, 'awaiting_fresh_session');

  // 起本地真实 HTTP mock ConversationService，验证单次 CreateConversation 与 Header/Payload 契约
  const apiCalls = [];
  const server = await startMockConversationServer(({ method, headers, body }) => {
    apiCalls.push({ method, csrf: headers['x-antigravity-csrf-token'], body });
    if (method === 'ListConversations') {
      return { payload: { conversations: [] } };
    }
    if (method === 'CreateConversation') {
      return { payload: { conversation: { id: 'conv-cycle-root-2', projectId: body.projectId } } };
    }
    return { status: 404, payload: { error: 'not_found' } };
  });
  t.after(() => server.close());

  const driver = createAntigravitySessionDriver({
    lsAddress: server.lsAddress,
    csrfToken: 'test-csrf-token',
    appDataDir: env.appDataDir,
    dataDir: env.dataDir
  });

  // 1) 旧会话仍处于 RUNNING 时，Sidecar 绝不抢跑拉起新会话（模拟旧会话刚跑完 yield、尚未结束本轮回复）
  env.addConv(root1, '', '', 0, 'CASCADE_RUN_STATUS_RUNNING');
  const tickBusy = await runBlueprintSupervisorTick({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    driver,
    now: now + 400
  });
  assert.equal(tickBusy.spawned.length, 0);
  assert.equal(tickBusy.skipped[0]?.reason, 'previous_session_still_running');
  assert.equal(apiCalls.length, 0);

  // 2) 旧会话彻底 idle，但尚有在途非系统子会话时，Sidecar 依然不抢跑
  env.addConv(root1, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
  env.addConv('child-still-busy', 'worker-a', root1, 0, 'CASCADE_RUN_STATUS_RUNNING');
  const tickChildBusy = await runBlueprintSupervisorTick({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    driver,
    now: now + 500
  });
  assert.equal(tickChildBusy.spawned.length, 0);
  assert.equal(tickChildBusy.skipped[0]?.reason, 'previous_children_active');

  // 3) 子会话退役后，Sidecar 核验彻底空闲 -> 自动拉起新会话并原子绑定新租约
  env.addConv('child-still-busy', 'worker-a', root1, 1, 'CASCADE_RUN_STATUS_IDLE');
  const tickOk = await runBlueprintSupervisorTick({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    driver,
    now: now + 600
  });
  assert.equal(tickOk.spawned.length, 1);
  assert.equal(tickOk.spawned[0].newConversationId, 'conv-cycle-root-2');

  const createCall = apiCalls.find((c) => c.method === 'CreateConversation');
  assert.ok(createCall);
  assert.equal(createCall.csrf, 'test-csrf-token');
  assert.equal(createCall.body.projectId, 'proj-01');
  assert.equal(createCall.body.model, 'gemini-4-neon-xhigh');
  assert.match(createCall.body.title, /蓝图闭环测试 \[续跑#1\]/);
  assert.match(createCall.body.prompt[0].text, /天工自动换脑续跑 · 第 1 轮/);
  assert.match(createCall.body.prompt[0].text, /项目「蓝图闭环测试」/);
  assert.match(createCall.body.prompt[0].text, /blueprint-cli\.mjs/);

  const bpAfter = readBlueprint(init.blueprintPath);
  assert.equal(bpAfter.activeConversationId, 'conv-cycle-root-2');
  assert.equal(bpAfter.runtime.generation, 2);
  assert.deepEqual(bpAfter.runtime.previousRoots, [root1]);
  assert.equal(bpAfter.runtime.cycle.state, 'running');
  assert.equal(bpAfter.runtime.cycle.cycleCount, 1);

  // 关闭工程后自动从活跃登记表摘除
  assert.equal(closeBlueprint({ workspaceRoot: env.workspaceRoot, conversationId: 'conv-cycle-root-2', abandoned: true, reason: '测试结束', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 700 }).ok, true);
  assert.equal(listActiveBlueprints({ dataDir: env.dataDir }).length, 0);
});

test('安全边界：低配额不自动拉起、崩溃不自动拉起、无进展连续 2 轮硬停、unconfirmed 禁重试、人工暂停优先与 claim 认领', async (t) => {
  const env = createBlueprintFixtureEnv();
  t.after(() => env.cleanup());
  const now = 1_798_100_000_000;
  const root1 = 'conv-guard-1';
  env.addConv(root1, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
  env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });

  const init = initBlueprint(makeTwoPhaseBlueprint(), {
    workspaceRoot: env.workspaceRoot,
    conversationId: root1,
    dataDir: env.dataDir,
    now
  });
  assert.equal(init.ok, true);

  let spawnCalls = 0;
  const fakeDriver = {
    getSessionHealth: () => ({ exists: true, isRunning: false, notFullyIdle: false, killed: false, isIdle: true, ctxTokens: 0, compactionCount: 0, model: '' }),
    listActiveChildren: () => ({ unknown: false, activeWorkers: [], activeSubsessions: [] }),
    spawnSession: async () => {
      spawnCalls += 1;
      return { ok: true, unconfirmed: false, conversationId: `conv-auto-${spawnCalls}` };
    }
  };

  // 1) 蓝图处于 running（哪怕宿主显示原会话已空闲/崩溃），Sidecar 绝不自动自愈拉起
  const crashTick = await runBlueprintSupervisorTick({ dataDir: env.dataDir, appDataDir: env.appDataDir, driver: fakeDriver, now: now + 100 });
  assert.equal(crashTick.spawned.length, 0);
  assert.equal(spawnCalls, 0);

  // 2) 低配额时调用 yield -> 直接平稳 paused，不进入 awaiting_fresh_session
  env.setQuota({ fiveHourPct: 3, weeklyPct: 80, now: now + 200 });
  const lowQuotaYield = yieldBlueprintSession({
    workspaceRoot: env.workspaceRoot,
    conversationId: root1,
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    quotaSamplesPath: env.quotaSamplesPath,
    now: now + 200
  });
  assert.equal(lowQuotaYield.ok, false);
  assert.equal(lowQuotaYield.code, 'LOW_QUOTA_PAUSED');
  assert.equal(readBlueprint(init.blueprintPath).paused, true);
  assert.equal(readBlueprint(init.blueprintPath).runtime.cycle.state, 'paused');

  // 即使后续额度恢复，paused 态蓝图也不会被 Sidecar 自动拉起
  env.setQuota({ fiveHourPct: 90, weeklyPct: 90, now: now + 300 });
  const pausedTick = await runBlueprintSupervisorTick({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    quotaSamplesPath: env.quotaSamplesPath,
    driver: fakeDriver,
    now: now + 300
  });
  assert.equal(pausedTick.spawned.length, 0);
  assert.equal(spawnCalls, 0);

  // 3) 人工新会话通过 claimBlueprintSession 接管 paused 蓝图
  const claimed = claimBlueprintSession({
    workspaceRoot: env.workspaceRoot,
    conversationId: 'conv-manual-2',
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: now + 400
  });
  assert.equal(claimed.ok, true);
  assert.equal(readBlueprint(init.blueprintPath).activeConversationId, 'conv-manual-2');
  assert.equal(readBlueprint(init.blueprintPath).paused, false);

  // 原活跃会话在运行时，其他会话禁止强行 claim 双主抢占
  env.addConv('conv-manual-2', '', '', 0, 'CASCADE_RUN_STATUS_RUNNING');
  const hijack = claimBlueprintSession({
    workspaceRoot: env.workspaceRoot,
    conversationId: 'conv-hijack',
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: now + 450
  });
  assert.equal(hijack.ok, false);
  assert.equal(hijack.code, 'ACTIVE_OWNER_RUNNING');

  // 4) 连续 2 轮无新增客观验收成果 -> 第 2 次 yield 直接触发 hard_stopped 熔断
  const y1 = yieldBlueprintSession({
    workspaceRoot: env.workspaceRoot,
    conversationId: 'conv-manual-2',
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: now + 500
  });
  assert.equal(y1.ok, true);
  assert.equal(y1.cycle.noProgressCycles, 1);

  // 拉起一次新会话（此时仍无任何新增验收成果）
  const t1 = await runBlueprintSupervisorTick({ dataDir: env.dataDir, appDataDir: env.appDataDir, driver: fakeDriver, now: now + 600 });
  assert.equal(t1.spawned.length, 1);
  const auto1 = t1.spawned[0].newConversationId;

  // auto1 未做任何新验收再次 yield -> 连续第 2 轮无进展 -> 硬停
  const y2 = yieldBlueprintSession({
    workspaceRoot: env.workspaceRoot,
    conversationId: auto1,
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: now + 700
  });
  assert.equal(y2.ok, false);
  assert.equal(y2.code, 'CYCLE_HARD_STOPPED');
  assert.equal(readBlueprint(init.blueprintPath).runtime.cycle.state, 'hard_stopped');
  assert.equal(readBlueprint(init.blueprintPath).paused, true);

  // 5) hard_stopped 未带 --force 禁止直接 resume/claim 绕过；原会话确认空闲且带 --force 后方可接管
  const resumeNoForce = setBlueprintPaused({
    workspaceRoot: env.workspaceRoot,
    conversationId: auto1,
    paused: false,
    dataDir: env.dataDir,
    now: now + 750
  });
  assert.equal(resumeNoForce.ok, false);
  assert.equal(resumeNoForce.code, 'HARD_STOPPED_REQUIRES_CONFIRM');

  const claimNoForce = claimBlueprintSession({
    workspaceRoot: env.workspaceRoot,
    conversationId: 'conv-unconf-src',
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: now + 760
  });
  assert.equal(claimNoForce.ok, false);
  assert.equal(claimNoForce.code, 'HARD_STOPPED_REQUIRES_FORCE');

  // 原主会话未登记在 DB（模拟 DB 缺行）时，即使带 --force 也必须 Fail-Closed 拒绝抢占
  const claimUnverified = claimBlueprintSession({
    workspaceRoot: env.workspaceRoot,
    conversationId: 'conv-unconf-src',
    force: true,
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: now + 770
  });
  assert.equal(claimUnverified.ok, false);
  assert.equal(claimUnverified.code, 'ACTIVE_OWNER_RUNNING');

  // 确认 auto1 空闲且带 --force 后允许新会话接管；再测 unconfirmed 拉起失败立即转 blocked 严禁二次创建
  env.addConv(auto1, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
  assert.equal(claimBlueprintSession({
    workspaceRoot: env.workspaceRoot,
    conversationId: 'conv-unconf-src',
    force: true,
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: now + 800
  }).ok, true);
  assert.equal(yieldBlueprintSession({
    workspaceRoot: env.workspaceRoot,
    conversationId: 'conv-unconf-src',
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    quotaSamplesPath: env.quotaSamplesPath,
    now: now + 900
  }).ok, true);
  const unconfDriver = {
    ...fakeDriver,
    spawnSession: async () => ({ ok: false, unconfirmed: true, code: 'CREATE_TIMEOUT', message: '超时未确认' })
  };
  const tUnconf = await runBlueprintSupervisorTick({ dataDir: env.dataDir, appDataDir: env.appDataDir, quotaSamplesPath: env.quotaSamplesPath, driver: unconfDriver, now: now + 50_000 });
  assert.equal(tUnconf.failed.length, 1);
  assert.equal(tUnconf.failed[0].nextState, 'blocked');
  assert.equal(readBlueprint(init.blueprintPath).runtime.cycle.state, 'blocked');
  assert.equal(readBlueprint(init.blueprintPath).paused, true);
});

test('普通无蓝图会话：仅做轻量上下文健康提醒，绝不拦截派工或 Stop', (t) => {
  const env = createBlueprintFixtureEnv();
  t.after(() => env.cleanup());
  const now = 1_798_200_000_000;
  const plainConv = 'conv-plain-high-ctx';
  env.addConv(plainConv);
  env.setConvGen(plainConv, { ctxTokens: 320_000, lastRequestMs: now - 5000 });

  const pre1 = dispatchHookEvent('PreInvocation', {
    conversationId: plainConv,
    workspacePaths: [env.workspaceRoot],
    invocationNum: 1,
    lastUserInput: '继续聊聊架构'
  }, { ...env, now });
  assert.ok(pre1.injectSteps?.some((s) => /上下文健康提醒/.test(s.systemMessage?.systemMessage || '')));
  assert.ok(pre1.injectSteps?.some((s) => /\/handoff/.test(s.systemMessage?.systemMessage || '')));

  // 同水位去重不刷屏
  const pre2 = dispatchHookEvent('PreInvocation', {
    conversationId: plainConv,
    workspacePaths: [env.workspaceRoot],
    invocationNum: 2,
    lastUserInput: '再问一句'
  }, { ...env, now: now + 100 });
  assert.equal((pre2.injectSteps || []).some((s) => /上下文健康提醒/.test(s.systemMessage?.systemMessage || '')), false);

  // Stop 不因普通会话高水位强拦
  const stopPlain = dispatchHookEvent('Stop', {
    conversationId: plainConv,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '好了'
  }, { ...env, now: now + 200 });
  assert.deepEqual(stopPlain, {});
});

test('buildFreshSessionPrompt 输出确定性工作集摘要且不含凭据泄漏', (t) => {
  const env = createBlueprintFixtureEnv();
  t.after(() => env.cleanup());
  const init = initBlueprint(makeTwoPhaseBlueprint(), {
    workspaceRoot: env.workspaceRoot,
    conversationId: 'conv-prompt-check',
    dataDir: env.dataDir
  });
  const text = buildFreshSessionPrompt(init.blueprint);
  assert.match(text, /【天工自动换脑续跑 · 第 1 轮】/);
  assert.match(text, /项目「蓝图闭环测试」/);
  assert.match(text, /【可恢复工作集】/);
  assert.match(text, /blueprint-cli\.mjs/);
  assert.match(text, /yield/);
});

test('盲审反向回归：spawning 中断防重、DB 缺失 Fail-Closed、多工作区租约守卫、无换行压缩缓存、rename 双端脏改与二次 Stop 不吞门禁', async (t) => {
  const env = createBlueprintFixtureEnv();
  t.after(() => env.cleanup());
  const now = 1_798_500_000_000;
  const root1 = 'conv-adv-root-1';
  env.addConv(root1, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');
  env.setConvGen(root1, { ctxTokens: 320_000, lastRequestMs: now - 2000 });
  env.setQuota({ fiveHourPct: 80, weeklyPct: 80, now });

  // 1) 无末尾换行符的 CHECKPOINT 行：第 1 次与第 2 次缓存命中都必须返回 1
  const tailConv = 'conv-tail-no-nl';
  const tailDir = join(env.appDataDir, 'brain', tailConv, '.system_generated', 'logs');
  mkdirSync(tailDir, { recursive: true });
  writeFileSync(join(tailDir, 'transcript.jsonl'), '{"type":"CHECKPOINT","content":"x"}', 'utf8');
  assert.equal(countTranscriptCompactions(tailConv, { appDataDir: env.appDataDir, dataDir: env.dataDir, now }), 1);
  assert.equal(countTranscriptCompactions(tailConv, { appDataDir: env.appDataDir, dataDir: env.dataDir, now: now + 10 }), 1);

  // 2) git rename 把范围外文件移入范围内 -> 源路径必须进 outOfScopeDirtyFiles
  execFileSync('git', ['-C', env.workspaceRoot, 'init'], { stdio: 'ignore' });
  mkdirSync(join(env.workspaceRoot, 'outside'), { recursive: true });
  mkdirSync(join(env.workspaceRoot, 'src', 'p2'), { recursive: true });
  writeFileSync(join(env.workspaceRoot, 'outside', 'secret.mjs'), 'export const s = 1;\n', 'utf8');
  execFileSync('git', ['-C', env.workspaceRoot, 'add', 'outside/secret.mjs'], { stdio: 'ignore' });
  execFileSync('git', ['-C', env.workspaceRoot, '-c', 'user.name=t', '-c', 'user.email=t@e.com', 'commit', '-m', 'init'], { stdio: 'ignore' });
  execFileSync('git', ['-C', env.workspaceRoot, 'mv', 'outside/secret.mjs', 'src/p2/secret.mjs'], { stdio: 'ignore' });
  const gitRename = inspectGitWorkspace(env.workspaceRoot, { scopeMatcher: (rel) => rel.startsWith('src/p2/') });
  assert.ok(gitRename.outOfScopeDirtyFiles.includes('outside/secret.mjs'), 'rename 源路径超出写范围必须被拦截');
  execFileSync('git', ['-C', env.workspaceRoot, 'mv', 'src/p2/secret.mjs', 'outside/secret.mjs'], { stdio: 'ignore' });

  // 3) DB 不可读/缺行时 getSessionHealth 与 listActiveChildren 严格 Fail-Closed
  const missingDbDriver = createAntigravitySessionDriver({ appDataDir: join(env.root, 'no-such-ag'), dataDir: env.dataDir });
  const hMissing = missingDbDriver.getSessionHealth(root1, { now });
  assert.equal(hMissing.checked, false);
  assert.equal(hMissing.isIdle, false);
  assert.equal(missingDbDriver.listActiveChildren(root1).unknown, true);

  // 4) ListConversations 失败或返回多条重复会话时绝不穿透到 CreateConversation
  let dupCreateCalls = 0;
  const dupServer = await startMockConversationServer(({ method }) => {
    if (method === 'ListConversations') {
      return {
        payload: {
          conversations: [
            { id: 'c-dup-1', tags: ['tg-dup-tag'] },
            { id: 'c-dup-2', tags: ['tg-dup-tag'] }
          ]
        }
      };
    }
    dupCreateCalls += 1;
    return { payload: { conversation: { id: 'c-should-not-create' } } };
  });
  t.after(() => dupServer.close());
  const dupDriver = createAntigravitySessionDriver({ lsAddress: dupServer.lsAddress, csrfToken: 'tok', appDataDir: env.appDataDir, dataDir: env.dataDir });
  const dupRes = await dupDriver.spawnSession({ prompt: 'hi', uniqueTag: 'tg-dup-tag' });
  assert.equal(dupRes.ok, false);
  assert.equal(dupRes.unconfirmed, true);
  assert.equal(dupRes.code, 'DUPLICATE_TAG_CONVERSATIONS');
  assert.equal(dupCreateCalls, 0);

  // 5) 蓝图初始化并进入 executing（freeze 完成、无在途切片）+ 二次 Stop 不得吞掉 Gate 0 蓝图闭环门禁
  const init = initBlueprint(makeTwoPhaseBlueprint(), { workspaceRoot: env.workspaceRoot, conversationId: root1, dataDir: env.dataDir, now });
  assert.equal(init.ok, true);
  const advProof = createBlueprintProof({ ...env, conversationId: root1, now: now + 20 });
  advProof.advance({ phaseId: 'P1', stage: 'freeze', summary: '契约冻结完成', now: now + 30 });
  const stop1 = dispatchHookEvent('Stop', {
    conversationId: root1,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '完成了'
  }, { ...env, now: now + 50 });
  assert.equal(stop1.decision, 'continue');
  assert.match(stop1.reason, /自动换脑退场兜底/);

  const stop2 = dispatchHookEvent('Stop', {
    conversationId: root1,
    workspacePaths: [env.workspaceRoot],
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    executionNum: 0,
    lastUserInput: '完成了'
  }, { ...env, now: now + 60 });
  assert.equal(stop2.decision, 'continue', '二次 Stop 不得静默吞掉后续蓝图闭环门禁');
  assert.match(stop2.reason, /蓝图闭环门禁/);

  // 6) yield 后：多工作区下租约守卫仍拦截旧会话，且原退场会话禁止自我 claim，原根运行时禁止新会话 claim/close
  const y = yieldBlueprintSession({
    workspaceRoot: env.workspaceRoot,
    conversationId: root1,
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    quotaSamplesPath: env.quotaSamplesPath,
    now: now + 100
  });
  assert.equal(y.ok, true);

  const otherWs = join(env.root, 'unrelated-ws');
  mkdirSync(otherWs, { recursive: true });
  const multiWsDeny = dispatchHookEvent('PreToolUse', {
    conversationId: root1,
    workspacePaths: [otherWs, env.workspaceRoot],
    lastUserInput: '继续派工',
    toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'gemini-4-hydrogen-xhigh', brief: '越权' } }
  }, { ...env, now: now + 110 });
  assert.equal(multiWsDeny.decision, 'deny');

  const selfReclaim = claimBlueprintSession({
    workspaceRoot: env.workspaceRoot,
    conversationId: root1,
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: now + 120
  });
  assert.equal(selfReclaim.ok, false);
  assert.equal(selfReclaim.code, 'YIELDED_SESSION_CANNOT_RECLAIM');

  env.addConv(root1, '', '', 0, 'CASCADE_RUN_STATUS_RUNNING');
  assert.equal(claimBlueprintSession({ workspaceRoot: env.workspaceRoot, conversationId: 'conv-other', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 130 }).ok, false);
  assert.equal(closeBlueprint({ workspaceRoot: env.workspaceRoot, conversationId: 'conv-other', abandoned: true, reason: 'try', dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 135 }).ok, false);
  env.addConv(root1, '', '', 0, 'CASCADE_RUN_STATUS_IDLE');

  // 7) Sidecar 预占 spawning 后崩溃超期：严禁再发 CreateConversation；按原 uniqueTag 只读回查，查不到转 blocked
  const reserved = reserveBlueprintCycleSpawn(init.blueprintPath, { now: now + 200, cooldownMs: 10_000 });
  assert.equal(reserved.ok, true);
  assert.ok(reserved.uniqueTag);
  // 在途 spawning 期间禁止 claim 夺权
  const claimDuringSpawn = claimBlueprintSession({
    workspaceRoot: env.workspaceRoot,
    conversationId: 'conv-race',
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: now + 250
  });
  assert.equal(claimDuringSpawn.ok, false);
  assert.equal(claimDuringSpawn.code, 'SPAWN_IN_FLIGHT');

  let staleCreateCalls = 0;
  let probedTag = '';
  const staleDriver = {
    getSessionHealth: () => ({ checked: true, exists: true, isRunning: false, notFullyIdle: false, killed: false, isIdle: true }),
    listActiveChildren: () => ({ unknown: false, activeWorkers: [], activeSubsessions: [] }),
    probeSpawnedByTag: async ({ uniqueTag }) => {
      probedTag = uniqueTag;
      return { ok: true, found: false, conversationId: '' };
    },
    spawnSession: async () => {
      staleCreateCalls += 1;
      return { ok: true, unconfirmed: false, conversationId: 'should-never-spawn' };
    }
  };
  const staleTick = await runBlueprintSupervisorTick({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    quotaSamplesPath: env.quotaSamplesPath,
    driver: staleDriver,
    now: now + 300_000
  });
  assert.equal(staleCreateCalls, 0, 'spawning 落盘前中断超期后绝不能二次调用 CreateConversation');
  assert.equal(probedTag, reserved.uniqueTag, '必须按原持久化 uniqueTag 回查');
  assert.equal(staleTick.failed[0]?.code, 'SPAWN_INTERRUPTED_UNCONFIRMED');
  assert.equal(readBlueprint(init.blueprintPath).runtime.cycle.state, 'blocked');
});
