import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  BLUEPRINT_REL_PATH,
  advanceBlueprintStage,
  approveBlueprint,
  checkWriteScopesConflict,
  closeBlueprint,
  computeBlueprintHash,
  initBlueprint,
  readBlueprint,
  reassignBlueprintSlice,
  setBlueprintPaused,
  renderExecutionBoardMarkdown,
  sanitizeBlueprint,
  scopesOverlap,
  validateBlueprint
} from '../src/core/blueprint.mjs';
import { buildRelayPrompt, readRelayState, updateRelayState } from '../src/core/relay.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { runBlueprintCli } from '../src/cli/blueprint-cli.mjs';
import { initEmptyGitRepo } from './helpers/blueprint-proof.mjs';
import { createBlueprintFixtureEnv, makeSampleEngineeringBlueprint } from './helpers/blueprint-fixture.mjs';

test('自主编排：派工方式进审批与执行板，旧图保持原指纹，禁止借新建覆盖在途计划', (t) => {
  const env = createBlueprintFixtureEnv();
  t.after(env.cleanup);
  const ctx = { ...env, conversationId: 'root-a' };
  const input = makeSampleEngineeringBlueprint({ orchestration: 'hybrid', routingReason: '契约冻结后可分别验证' });
  const first = initBlueprint(input, ctx);
  assert.equal(first.ok, true);
  const old = sanitizeBlueprint(makeSampleEngineeringBlueprint());
  assert.ok(!old.orchestration);
  assert.notEqual(first.blueprint.approvalHash, computeBlueprintHash(old));
  assert.match(readFileSync(first.boardPath, 'utf8'), /hybrid.*契约冻结/);
  assert.equal(validateBlueprint({ ...input, orchestration: 'unknown' }).ok, false);
  assert.equal(initBlueprint(input, { ...ctx, conversationId: 'root-b' }).ok, false);
  assert.equal(advanceBlueprintStage({ ...ctx, stage: 'freeze', conversationId: 'root-b' }).ok, false);
  assert.equal(approveBlueprint({ ...ctx, conversationId: 'root-b' }).ok, false);
  assert.equal(closeBlueprint({ ...ctx, conversationId: 'root-b', abandoned: true }).ok, false);
  assert.equal(readBlueprint(first.blueprintPath).activeConversationId, 'root-a');
});

test('自主编排：单靠状态和协调者声明不能越过独立审查、验证、终审或接力', (t) => {
  const env = createBlueprintFixtureEnv();
  t.after(env.cleanup);
  const ctx = { ...env, conversationId: 'root-a' };
  const input = makeSampleEngineeringBlueprint({ orchestration: 'swarm', routingReason: '多线返修' });
  const first = initBlueprint(input, ctx);
  assert.ok(first.ok);
  for (const stage of ['review','verify','land']) {
    assert.equal(advanceBlueprintStage({ ...ctx, stage, cleanZero: true, evidence: '我已验收' }).ok, false, stage);
  }
  assert.equal(closeBlueprint(ctx).ok, false);
  initEmptyGitRepo(env.workspaceRoot);
  assert.ok(advanceBlueprintStage({ ...ctx, stage: 'freeze' }).ok);
  assert.ok(initBlueprint(input, ctx).ok);
  assert.equal(readBlueprint(first.blueprintPath).phases[0].stages.freeze.status, 'completed');
  assert.equal(initBlueprint({ ...input, goal: '换个任务' }, ctx).ok, false);
  assert.equal(initBlueprint({ ...input, orchestration: undefined }, ctx).ok, false);
});

test('自主编排：暂停、重启仍保留预占，未确认退役禁止转权，替补只能接管原范围', t => {
  const env = createBlueprintFixtureEnv();
  t.after(env.cleanup);
  const ctx = { ...env, conversationId: 'root-swap' };
  initEmptyGitRepo(env.workspaceRoot);
  const first = initBlueprint(makeSampleEngineeringBlueprint({ orchestration: 'swarm' }), ctx);
  assert.equal(first.ok, true);
  assert.equal(advanceBlueprintStage({ ...ctx, stage: 'freeze' }).ok, true);
  assert.equal(advanceBlueprintStage({ ...ctx, sliceId: 'S1', status: 'in_progress' }).code, 'DISPATCH_CLAIM_REQUIRED');
  assert.equal(dispatchHookEvent('PreToolUse', {
    conversationId: ctx.conversationId,
    workspacePaths: [env.workspaceRoot],
    lastUserInput: '开始实施 S1',
    toolCall: { id: 'req-swap-s1', name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'gemini-4-hydrogen-xhigh', brief: '做 A' } }
  }, { ...env }).decision, 'allow');
  assert.equal(setBlueprintPaused({ ...ctx, paused: true }).ok, true);
  assert.equal(advanceBlueprintStage({ ...ctx, sliceId: 'S1' }).ok, false);
  assert.equal(setBlueprintPaused({ ...ctx, paused: false, conversationId: 'other' }).ok, false);
  assert.ok(setBlueprintPaused({ ...ctx, paused: false }).ok);
  const swap = () => reassignBlueprintSlice({ ...ctx, sliceId: 'S1', owner: 'fixer-a', reason: '原作者离线且差异已核实' });
  assert.equal(swap().ok, false);
  const db = new DatabaseSync(join(env.appDataDir, 'conversation_summaries.db'));
  db.exec("ALTER TABLE conversation_summaries ADD COLUMN project_id TEXT DEFAULT 'ledger'; ALTER TABLE conversation_summaries ADD COLUMN not_fully_idle INTEGER DEFAULT 0;");
  db.exec("INSERT INTO conversation_summaries(conversation_id,agent_name,parent_conversation_id,status) VALUES ('root-swap','','','CASCADE_RUN_STATUS_RUNNING'), ('author-a','worker-a','root-swap','CASCADE_RUN_STATUS_IDLE')");
  assert.equal(swap().ok, false, '仅空闲不转权');
  db.exec("UPDATE conversation_summaries SET killed=1 WHERE conversation_id='author-a'");
  db.close();
  assert.equal(swap().ok, true);
  const bp = readBlueprint(first.blueprintPath);
  const slice = bp.phases[0].stages.build.waves[0].slices[0];
  assert.equal(slice.transfer.from, 'worker-a');
  assert.equal(slice.owner, 'fixer-a');
  assert.deepEqual(slice.writeScopes, first.blueprint.phases[0].stages.build.waves[0].slices[0].writeScopes);
  assert.equal(bp.approvalHash, computeBlueprintHash(bp));
  assert.equal(swap().ok, false);
});

test('blueprint: writeScopes 重叠判定、DAG 检环、五段完整体检与自动确认双轨', () => {
  assert.equal(scopesOverlap('src/core', 'src/core/relay.mjs'), true);
  assert.equal(scopesOverlap('src/core/*', 'src/core/a.mjs'), true);
  assert.equal(scopesOverlap('src/core/*', 'src/core/a/b.mjs'), false);
  assert.equal(scopesOverlap('src/core/**', 'src/core/a/b.mjs'), true);
  assert.equal(scopesOverlap('src/core', 'src/core-v2/relay.mjs'), false);
  assert.equal(checkWriteScopesConflict(['src/a.mjs'], ['src/b.mjs']).length, 0);
  assert.equal(checkWriteScopesConflict(['src/a/'], ['src/a/sub.mjs']).length, 1);

  // 1) 完整无缺口工程蓝图 -> ok=true 且 needsConfirmation=false（自动开干）
  const good = validateBlueprint(makeSampleEngineeringBlueprint());
  assert.equal(good.ok, true);
  assert.equal(good.needsConfirmation, false);

  // 2) 同波 writeScopes 碰撞 + 缺验收命令 + 缺 review/verify/land -> 全部精准拦截
  const bad = validateBlueprint({
    kind: 'engineering',
    goal: '冲突测试',
    phases: [
      {
        id: 'P1',
        title: '冲突阶段',
        stages: {
          build: {
            waves: [
              {
                id: 'W1',
                slices: [
                  { id: 'S1', owner: 'w1', writeScopes: ['src/core'], verifyCmd: 'npm test' },
                  { id: 'S2', owner: 'w2', writeScopes: ['src/core/relay.mjs'], verifyCmd: '' }
                ]
              }
            ]
          },
          review: { invariants: [] },
          verify: { mode: 'live', entryPoints: [], scenarios: [] },
          land: { regressionCmd: '' }
        }
      }
    ]
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => /writeScopes 重叠/.test(e)));
  assert.ok(bad.errors.some((e) => /verifyCmd/.test(e)));
  assert.ok(bad.errors.some((e) => /review 段/.test(e)));
  assert.ok(bad.errors.some((e) => /verify 段/.test(e)));
  assert.ok(bad.errors.some((e) => /land 段/.test(e)));

  // 3) DAG 环检测与同波前后依赖检测
  const cyclic = validateBlueprint(makeSampleEngineeringBlueprint({
    phases: [
      {
        id: 'P1',
        title: '环路检测',
        stages: {
          build: {
            waves: [
              {
                id: 'W1',
                slices: [
                  { id: 'S1', writeScopes: ['src/a.mjs'], dependsOn: ['S2'], verifyCmd: 'npm test' },
                  { id: 'S2', writeScopes: ['src/b.mjs'], dependsOn: ['S1'], verifyCmd: 'npm test' }
                ]
              }
            ]
          },
          review: { invariants: ['不变量'] },
          verify: { mode: 'live', entryPoints: ['cli'], scenarios: ['实跑'] },
          land: { regressionCmd: 'npm test' }
        }
      }
    ]
  }));
  assert.equal(cyclic.ok, false);
  assert.ok(cyclic.errors.some((e) => /环路/.test(e)));

  // 4) 存在真机环境缺口或降级验证且用户尚未同意 -> 触发 needsConfirmation=true
  const envGap = validateBlueprint(makeSampleEngineeringBlueprint({
    envCheck: { checked: true, available: ['node'], gaps: ['本地 SQL Server 未启动'], degradationPlan: '使用内存替身并披露风险' }
  }));
  assert.equal(envGap.ok, true);
  assert.equal(envGap.needsConfirmation, true);
  assert.ok(envGap.confirmationReasons.some((r) => /SQL Server/.test(r)));

  // 5) 纯只读调研蓝图（kind: research）自动豁免工程五段校验
  const research = validateBlueprint({
    kind: 'research',
    goal: '对比三个方案优劣',
    phases: [{ id: 'R1', title: '并行调研', stages: { build: { waves: [{ id: 'W1', slices: [{ id: 'S1', owner: 'r-1', title: '查方案A' }] }] } } }]
  });
  assert.equal(research.ok, true);
  assert.equal(research.needsConfirmation, false);
});

test('blueprint acceptanceCriteria: 向后兼容、指纹感知、执行板渲染、CLI 透出与多 Phase relay 自动透传', async () => {
  const env = createBlueprintFixtureEnv();
  try {
    const now = 1_796_980_000_000;

    // 1) 旧蓝图 JSON 缺少 acceptanceCriteria 字段 -> 向后兼容为 []，且执行板不渲染锚点段
    const legacyRaw = makeSampleEngineeringBlueprint();
    delete legacyRaw.acceptanceCriteria;
    const legacyBp = sanitizeBlueprint(legacyRaw);
    assert.deepEqual(legacyBp.acceptanceCriteria, []);
    const legacyBoard = renderExecutionBoardMarkdown(legacyBp);
    assert.equal(legacyBoard.includes('## 原始验收锚点（不可漂移）'), false);

    // 读盘旧格式文件也向后兼容为空数组
    const legacyPath = join(env.workspaceRoot, '.tiangong', 'legacy-bp.json');
    mkdirSync(join(env.workspaceRoot, '.tiangong'), { recursive: true });
    writeFileSync(legacyPath, JSON.stringify(legacyRaw, null, 2), 'utf8');
    assert.deepEqual(readBlueprint(legacyPath).acceptanceCriteria, []);

    // 2) 带 acceptanceCriteria -> trim/去重、指纹感知、执行板逐条渲染
    const criteria = [
      '全部 CLI 输出必须保持零第三方依赖与 UTF-8 无 BOM',
      '多 Phase 换棒后禁止漏掉首轮约定的兼容旧档边界'
    ];
    const withCriteriaBp = sanitizeBlueprint(makeSampleEngineeringBlueprint({
      acceptanceCriteria: [`  ${criteria[0]}  `, criteria[1], criteria[0], '   ']
    }));
    assert.deepEqual(withCriteriaBp.acceptanceCriteria, criteria);

    const hashA = computeBlueprintHash(withCriteriaBp);
    const hashB = computeBlueprintHash(sanitizeBlueprint(makeSampleEngineeringBlueprint({
      acceptanceCriteria: [criteria[0], '改为另一条硬性要求']
    })));
    const hashEmpty = computeBlueprintHash(legacyBp);
    assert.notEqual(hashA, hashEmpty, '新增 acceptanceCriteria 必须改变蓝图结构指纹');
    assert.notEqual(hashA, hashB, '改写 acceptanceCriteria 任意条目必须改变蓝图结构指纹');

    const boardMd = renderExecutionBoardMarkdown(withCriteriaBp);
    assert.match(boardMd, /## 原始验收锚点（不可漂移）/);
    assert.ok(boardMd.includes(`- [ ] ${criteria[0]}`));
    assert.ok(boardMd.includes(`- [ ] ${criteria[1]}`));

    // 3) blueprint-cli: init / validate / status 的 JSON 与 --text 输出透出 acceptanceCriteria
    const mapRequirements = anchors => anchors.map((_, criterionIndex) => ({
      id: `R${criterionIndex + 1}`, criterionIndex, source: `§${criterionIndex + 1}`,
      phaseId: 'P1', sliceId: criterionIndex === 1 ? 'S2' : 'S1',
      scope: 'local', kind: 'test', command: 'npm test', environment: 'ci', reportPath: 'artifacts/test.json',
      cases: [{ id: `T${criterionIndex + 1}`, assertions: ['A1'] }], requiresSignoff: false
    }));
    const twoPhaseInput = makeSampleEngineeringBlueprint({
      acceptanceCriteria: criteria,
      requirements: mapRequirements(criteria),
      phases: [
        makeSampleEngineeringBlueprint().phases[0],
        {
          id: 'P2',
          title: '第二阶段收口',
          stages: {
            freeze: { status: 'skipped', sharedFiles: [], contracts: [] },
            build: { waves: [{ id: 'W1', slices: [{ id: 'P2-S1', owner: 'worker-c', writeScopes: ['src/mod-c/'], verifyCmd: 'npm test' }] }] },
            review: { strategy: 'single', invariants: ['无回归'] },
            verify: { mode: 'live', entryPoints: ['dist/cli.mjs'], scenarios: ['实机跑通 P2'] },
            land: { regressionCmd: 'npm test', commitStrategy: '阶段提交' }
          }
        }
      ]
    });
    const inputPath = join(env.root, 'bp-criteria.json');
    writeFileSync(inputPath, JSON.stringify(twoPhaseInput, null, 2), 'utf8');

    const captureCli = async (argv) => {
      const origWrite = process.stdout.write;
      let buf = '';
      process.stdout.write = (chunk) => {
        buf += String(chunk);
        return true;
      };
      try {
        const code = await runBlueprintCli(argv);
        return { code, stdout: buf };
      } finally {
        process.stdout.write = origWrite;
      }
    };

    const valJsonRes = await captureCli(['validate', '--workspace', env.workspaceRoot, '--file', inputPath, '--data-dir', env.dataDir]);
    assert.equal(valJsonRes.code, 0);
    const valJson = JSON.parse(valJsonRes.stdout);
    assert.deepEqual(valJson.acceptanceCriteria, criteria);
    assert.equal(valJson.acceptanceCriteriaCount, 2);

    const valTextRes = await captureCli(['validate', '--workspace', env.workspaceRoot, '--file', inputPath, '--data-dir', env.dataDir, '--text']);
    assert.equal(valTextRes.code, 0);
    assert.match(valTextRes.stdout, /原始验收锚点（2 项）：/);
    assert.ok(valTextRes.stdout.includes(`- [ ] ${criteria[0]}`));
    assert.match(valTextRes.stdout, /acceptanceCriteriaCount=2/);

    const convId = 'c-bp-criteria-1';
    const ctx = { workspaceRoot: env.workspaceRoot, conversationId: convId, dataDir: env.dataDir, now, saveDraftOnError: false };
    const incomplete = initBlueprint({ ...twoPhaseInput, requirements: twoPhaseInput.requirements.slice(0, 1) }, ctx);
    assert.equal(incomplete.ok, false);
    assert.match(incomplete.validation.errors.join(' '), /锚点\[1\]尚未映射/);
    const initJsonRes = await captureCli(['init', '--workspace', env.workspaceRoot, '--file', inputPath, '--conversation', convId, '--data-dir', env.dataDir]);
    assert.equal(initJsonRes.code, 0);
    const initJson = JSON.parse(initJsonRes.stdout);
    assert.deepEqual(initJson.acceptanceCriteria, criteria);
    assert.equal(initJson.acceptanceCriteriaCount, 2);
    assert.equal(initJson.relayLinked, true);

    const statusJsonRes = await captureCli(['status', '--workspace', env.workspaceRoot, '--conversation', convId, '--data-dir', env.dataDir]);
    assert.equal(statusJsonRes.code, 0);
    const statusJson = JSON.parse(statusJsonRes.stdout);
    assert.deepEqual(statusJson.acceptanceCriteria, criteria);
    assert.equal(statusJson.acceptanceCriteriaCount, 2);

    const statusTextRes = await captureCli(['status', '--workspace', env.workspaceRoot, '--conversation', convId, '--data-dir', env.dataDir, '--text']);
    assert.equal(statusTextRes.code, 0);
    assert.match(statusTextRes.stdout, /原始验收锚点（2 项）：/);
    assert.ok(statusTextRes.stdout.includes(`- [ ] ${criteria[1]}`));
    assert.match(statusTextRes.stdout, /acceptanceCriteriaCount=2/);

    const initTextWs = join(env.root, 'ws-cli-text');
    mkdirSync(initTextWs, { recursive: true });
    const initTextRes = await captureCli(['init', '--workspace', initTextWs, '--file', inputPath, '--conversation', 'c-bp-criteria-text', '--data-dir', env.dataDir, '--text']);
    assert.equal(initTextRes.code, 0);
    assert.match(initTextRes.stdout, /原始验收锚点（2 项）：/);
    assert.ok(initTextRes.stdout.includes(`- [ ] ${criteria[0]}`));
    assert.match(initTextRes.stdout, /acceptanceCriteriaCount=2/);

    // 4) 多 Phase 蓝图联动 relay-state 自动透传 acceptanceCriteria，且接力开场白原样包含全部验收锚点
    const relayStatePath = join(env.workspaceRoot, '.tiangong', 'relay-state.json');
    const relayState = readRelayState(relayStatePath);
    assert.ok(relayState);
    assert.deepEqual(relayState.acceptanceCriteria, criteria);

    const handoffPrompt = buildRelayPrompt(relayState, {
      targetStage: relayState.stages[1],
      branch: 'main',
      baselineCommit: 'abc1234',
      appDataDir: env.appDataDir
    });
    assert.match(handoffPrompt, /【原始硬性验收锚点（严禁漂移或遗漏）】/);
    for (const c of criteria) {
      assert.ok(handoffPrompt.includes(`- [ ] ${c}`), `接力开场白必须原样包含验收锚点：${c}`);
    }

    // 5) 同活跃链重 init 更新 acceptanceCriteria 时，同步更新 relay-state.json 并保留既有 hop 历史
    updateRelayState(relayStatePath, (cur) => {
      cur.hopCount = 1;
      cur.hops = [{ hopIndex: 1, fromConversationId: 'c-0', toConversationId: convId, stageId: 'P1', baselineCommit: 'abc', model: 'm', spawnedAt: now }];
      return cur;
    });
    const updatedCriteria = [...criteria, '新增第三条不可漂移硬约束'];
    const beforeUpdate = readBlueprint(join(env.workspaceRoot, BLUEPRINT_REL_PATH));
    const rewritten = mapRequirements(updatedCriteria);
    rewritten[0].environment = 'another';
    assert.equal(initBlueprint({ ...twoPhaseInput, acceptanceCriteria: updatedCriteria, requirements: rewritten }, ctx).ok, false);
    const reInitRes = initBlueprint({
      ...twoPhaseInput,
      acceptanceCriteria: updatedCriteria, requirements: mapRequirements(updatedCriteria)
    }, { ...ctx, now: now + 10 });
    assert.equal(reInitRes.ok, true, reInitRes.message);
    assert.notEqual(reInitRes.blueprint.approvalHash, beforeUpdate.approvalHash);
    assert.deepEqual(reInitRes.blueprint.requirements, mapRequirements(updatedCriteria));
    const syncedRelay = readRelayState(relayStatePath);
    assert.equal(syncedRelay.hopCount, 1);
    assert.deepEqual(syncedRelay.acceptanceCriteria, updatedCriteria);

    // 6) R1 回归(m1): 非字符串脏元素不得被强转混入 acceptanceCriteria 或其他字符串数组字段
    const dirtyBp = sanitizeBlueprint(makeSampleEngineeringBlueprint({
      acceptanceCriteria: ['valid', { a: 1 }, 123, true, null, undefined, '  '],
      nonGoals: ['valid-goal', { b: 2 }, 456, false, null]
    }));
    assert.deepEqual(dirtyBp.acceptanceCriteria, ['valid']);
    assert.deepEqual(dirtyBp.nonGoals, ['valid-goal']);
  } finally {
    env.cleanup();
  }
});
