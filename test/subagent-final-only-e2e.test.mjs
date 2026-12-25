/**
 * 天工（TianGong）subagent 全链路 + Plan A（reviewScope: "final_only"）+ 分层 E2E 实机验证回归测试
 *
 * 覆盖核心场景：
 * 1. orchestration: "subagent" 全生命周期（Hook 前缀 creationReceipt、自动对账、bestEffort 带子目录 cwd 部分写入、
 *    send_message 根会话接收方鉴权与只读 MCP 白名单、kill 后同名与复用空闲双路径 grant-repair、
 *    final_only 底座轻审 + 业务切片机检直通 + 中间阶段免全量审防时间戳误拦 + 最终阶段全工程聚合总审 + 跨阶段受控返修不推倒下游 + visualCheck）
 * 2. P1 硬门禁修复：paused 态非机检 revise、多行用户口令与 <USER_SETTINGS_CHANGE> 兼容、规划期首次 yield 无进展计数与历史脏文件基线豁免、
 *    stop_blueprint_incomplete 按活跃阶段聚焦与 abandoned 清晰提示
 * 3. 存量旧蓝图向后兼容（未声明 reviewScope 按 per_phase 解释且指纹零漂移）
 * 4. 分层 E2E 实机业务流验证：verify.flows 条件触发体检、blueprint-acceptance 确定性映射与持久化核验、
 *    live-verification-guard Hook 前缀兼容与本地只读巡检防偷懒提醒
 */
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

import {
  advanceBlueprintStage,
  closeBlueprint,
  computeBlueprintHash,
  getBlueprintSchedule,
  grantSliceRepair,
  initBlueprint,
  matchPathToScopes,
  readBlueprint,
  renderExecutionBoardMarkdown,
  reviseBlueprint,
  sanitizeBlueprint,
  setBlueprintPaused,
  validateBlueprint,
  yieldBlueprintSession
} from '../src/core/blueprint.mjs';
import { observeEngineeringRecovery } from '../src/core/engineering-recovery.mjs';
import { getBlueprintReviewScope, sliceRequiresReview } from '../src/core/blueprint-graph.mjs';
import { checkSliceDelivery } from '../src/core/blueprint-evidence.mjs';
import {
  acceptanceReceiptFields,
  evaluateAcceptanceRequirements,
  validateAcceptanceRequirements
} from '../src/core/blueprint-acceptance.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { DEFAULT_SETTINGS, sanitizeSettings, saveSettings } from '../src/core/settings.mjs';
import { initEmptyGitRepo } from './helpers/blueprint-proof.mjs';

const roles = DEFAULT_SETTINGS.modules.quotaGuard.modelRouting.roles;
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function createSubagentTestEnv(t, rootId = 'root-subagent-1') {
  const dir = mkdtempSync(join(tmpdir(), 'tg-sub-e2e-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspaceRoot = join(dir, 'work');
  const appDataDir = join(dir, 'ag');
  const dataDir = join(dir, 'data');
  for (const p of [workspaceRoot, appDataDir, dataDir, join(appDataDir, 'conversations')]) {
    mkdirSync(p, { recursive: true });
  }
  initEmptyGitRepo(workspaceRoot);
  execFileSync('git', ['-C', workspaceRoot, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', workspaceRoot, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
  execFileSync('git', ['-C', workspaceRoot, 'config', 'core.autocrlf', 'false'], { stdio: 'ignore' });

  saveSettings(sanitizeSettings({ modules: { quotaGuard: { modelRouting: { roles } } } }), { dataDir });

  const dbPath = join(appDataDir, 'conversation_summaries.db');
  const initDb = new DatabaseSync(dbPath);
  initDb.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id text PRIMARY KEY,
      agent_name text NOT NULL DEFAULT '',
      parent_conversation_id text NOT NULL DEFAULT '',
      killed numeric NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT '',
      last_modified_time datetime NOT NULL DEFAULT '',
      project_id text DEFAULT '',
      workspace_uris text DEFAULT ''
    );
  `);
  initDb.close();

  let now = Date.now() - 120_000;
  const tick = (delta = 25) => {
    now += delta;
    return now;
  };
  const opts = () => ({
    workspaceRoot,
    appDataDir,
    dataDir,
    conversationId: rootId,
    now: tick(),
    match: matchPathToScopes
  });

  function upsertConv(convId, {
    agentName = '',
    parentId = '',
    killed = 0,
    status = 'CASCADE_RUN_STATUS_IDLE'
  } = {}) {
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare(`INSERT OR REPLACE INTO conversation_summaries
        (conversation_id, agent_name, parent_conversation_id, killed, status, last_modified_time, project_id, workspace_uris)
        VALUES (?, ?, ?, ?, ?, ?, 'proj-subagent', ?)`)
        .run(
          convId,
          agentName,
          parentId,
          killed,
          status,
          new Date(tick(5)).toISOString(),
          JSON.stringify([pathToFileURL(workspaceRoot).href])
        );
    } finally {
      db.close();
    }
  }

  function writeDescriptor(parentId, childId, { typeName, role }) {
    const subDir = join(appDataDir, 'brain', parentId, '.system_generated', 'subagents');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, `${childId}.json`), JSON.stringify({
      conversationId: childId,
      subagentDescriptor: { typeName, role }
    }), 'utf8');
  }

  function appendEntries(convId, entries) {
    const logDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    const body = entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
    for (const fname of ['transcript.jsonl', 'transcript_full.jsonl']) {
      appendFileSync(join(logDir, fname), body, 'utf8');
    }
  }

  function appendToolStep(convId, {
    name,
    args,
    content,
    status = 'DONE',
    model = roles.l1Core,
    callId = '',
    stepIndex
  }) {
    const tReq = tick(10);
    const tRes = tick(10);
    const tc = callId ? { id: callId, name, args } : { name, args };
    appendEntries(convId, [
      {
        type: 'PLANNER_RESPONSE',
        model,
        created_at: new Date(tReq).toISOString(),
        ...(Number.isInteger(stepIndex) ? { step_index: stepIndex - 1 } : {}),
        tool_calls: [tc]
      },
      {
        type: 'GENERIC',
        status,
        created_at: new Date(tRes).toISOString(),
        ...(Number.isInteger(stepIndex) ? { step_index: stepIndex } : {}),
        ...(callId ? { tool_call_id: callId } : {}),
        content
      }
    ]);
    return { tReq, tRes };
  }

  function appendUserMessage(convId, text) {
    appendEntries(convId, [{
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: new Date(tick(10)).toISOString(),
      content: text
    }]);
  }

  function writeRepoFile(rel, content) {
    const abs = join(workspaceRoot, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
    return abs;
  }

  function commitAll(msg = 'base') {
    execFileSync('git', ['-C', workspaceRoot, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', workspaceRoot, 'commit', '-m', msg], { stdio: 'ignore' });
  }

  function spawnSubagent({
    childId,
    typeName = 'self',
    role,
    model = roles.l1Core,
    prompt = `执行 ${role}`,
    withHookRewritePrefix = false,
    status = 'CASCADE_RUN_STATUS_IDLE',
    killed = 0,
    callId = '',
    requestAt = 0
  }) {
    upsertConv(childId, { agentName: typeName, parentId: rootId, killed, status });
    writeDescriptor(rootId, childId, { typeName, role });
    const prefix = withHookRewritePrefix
      ? 'A pre-tool hook changed the arguments of this tool call before it ran. Changed: Model.\n\n'
      : '';
    const tReq = requestAt > 0 ? requestAt - 5 : tick(10);
    const tRes = Math.max(tick(10), requestAt > 0 ? requestAt + 10 : 0);
    const tc = callId
      ? { id: callId, name: 'invoke_subagent', args: { TypeName: typeName, Role: role, Model: model, Prompt: prompt } }
      : { name: 'invoke_subagent', args: { TypeName: typeName, Role: role, Model: model, Prompt: prompt } };
    appendEntries(rootId, [
      { type: 'PLANNER_RESPONSE', model: roles.coordinator, created_at: new Date(tReq).toISOString(), tool_calls: [tc] },
      { type: 'GENERIC', status: 'DONE', created_at: new Date(tRes).toISOString(), ...(callId ? { tool_call_id: callId } : {}), content: `${prefix}Created the following subagent:\n{"conversationId": "${childId}"}` }
    ]);
  }

  upsertConv(rootId, { agentName: '', parentId: '', killed: 0, status: 'CASCADE_RUN_STATUS_RUNNING' });
  appendUserMessage(rootId, '<USER_REQUEST>\n启动 subagent 全链路实施\n</USER_REQUEST>');

  return {
    dir,
    workspaceRoot,
    appDataDir,
    dataDir,
    rootId,
    tick,
    opts,
    upsertConv,
    writeDescriptor,
    appendEntries,
    appendToolStep,
    appendUserMessage,
    writeRepoFile,
    commitAll,
    spawnSubagent
  };
}

test('1) subagent 全生命周期 + final_only 瘦身闭环：对账、bestEffort 子目录、send_message 鉴权、双路径转修与跨阶段聚合总审', async (t) => {
  const env = createSubagentTestEnv(t, 'root-sub-main');
  env.writeRepoFile('README.md', '# demo\n');
  env.writeRepoFile('src/shared/contracts.mjs', 'export const CONTRACT_V = 1;\n');
  env.writeRepoFile('src/shared/types.mjs', 'export const TYPE_V = 1;\n');
  env.writeRepoFile('src/mod-a/core.mjs', 'export const A = 1;\n');
  env.writeRepoFile('src/ui/OrderForm.tsx', 'export const Form = () => null;\n');
  env.commitAll('initial repo');

  const initRes = initBlueprint({
    version: 3,
    kind: 'engineering',
    projectTitle: 'Subagent Plan A 全链路',
    goal: '完成订单表单提交与多角色权限控制',
    orchestration: 'subagent',
    routingReason: '无 /swarm 指令时采用 subagent 编排',
    envCheck: { checked: true, available: ['node 22', 'localhost:5173'], gaps: [] },
    phases: [
      {
        id: 'P1',
        title: '契约冻结与模块 A',
        stages: {
          freeze: { sharedFiles: ['src/shared/contracts.mjs', 'src/shared/types.mjs'], contracts: ['OrderContract'] },
          build: {
            waves: [{
              id: 'W1',
              slices: [
                {
                  id: 'F1',
                  kind: 'freeze',
                  title: '冻结共享契约',
                  owner: 'contract-freeze',
                  tier: 'L1',
                  writeScopes: ['src/shared/contracts.mjs', 'src/shared/types.mjs'],
                  producesContracts: ['OrderContract'],
                  requires: [],
                  dependsOn: [],
                  verifyCmd: 'node --test test/contract.test.mjs'
                },
                {
                  id: 'B1',
                  kind: 'implementation',
                  title: '实现模块 A 写接口',
                  owner: 'mod-a-eng',
                  tier: 'L2',
                  writeScopes: ['src/mod-a/'],
                  inputs: ['src/shared/contracts.mjs'],
                  requires: ['contract:OrderContract'],
                  dependsOn: ['F1'],
                  verifyCmd: 'node --test test/mod-a.test.mjs'
                }
              ]
            }]
          },
          review: { strategy: 'orthogonal', invariants: ['契约版本一致'] },
          verify: { mode: 'live', entryPoints: ['node --test test/p1.test.mjs'], scenarios: ['P1 域回归'] },
          land: { regressionCmd: 'node --test test/p1-regression.test.mjs' }
        }
      },
      {
        id: 'P2',
        title: '前端表单与最终总审',
        stages: {
          freeze: { sharedFiles: [], contracts: [] },
          build: {
            waves: [{
              id: 'W1',
              slices: [{
                id: 'B2',
                kind: 'implementation',
                title: '实现订单表单页面',
                owner: 'ui-eng',
                tier: 'L2',
                writeScopes: ['src/ui/'],
                requires: ['landed:P1'],
                dependsOn: [],
                verifyCmd: 'node --test test/ui.test.mjs'
              }]
            }]
          },
          review: { strategy: 'orthogonal', finalAuditScope: 'phase_only', invariants: ['表单提交落库与多角色鉴权'] },
          verify: {
            mode: 'live',
            visualCheck: true,
            entryPoints: ['http://localhost:5173/orders'],
            scenarios: ['订单表单真实提交与权限隔离'],
            flows: [
              { id: 'F-create', role: 'operator', kind: 'mutation', steps: ['登录操作员并新建订单', '刷新页面核对回显'], persistCheck: true },
              { id: 'F-denied', role: 'readonly', kind: 'negative', steps: ['清态登录只读账号', '验证无提交入口且直调写接口返回 403'] }
            ]
          },
          land: { regressionCmd: 'node --test test/all-regression.test.mjs' }
        }
      }
    ]
  }, env.opts());
  assert.equal(initRes.ok, true, JSON.stringify(initRes.validation));
  assert.equal(initRes.blueprint.reviewScope, 'final_only', '新建工程应默认启用 final_only');
  assert.equal(initRes.blueprint.phases[0].stages.review.status, 'skipped', 'final_only 中间阶段 P1 review 应自动置 skipped');
  assert.equal(initRes.blueprint.phases[1].stages.review.status, 'pending', 'final_only 最终阶段 P2 review 保持 pending');
  assert.equal(sliceRequiresReview(initRes.blueprint, initRes.blueprint.phases[0].stages.build.waves[0].slices[0]), true, 'freeze 切片保留契约轻审');
  assert.equal(sliceRequiresReview(initRes.blueprint, initRes.blueprint.phases[0].stages.build.waves[0].slices[1]), false, '普通业务切片免逐片代码审');

  const bpPath = initRes.blueprintPath;
  const current = () => readBlueprint(bpPath);

  // 1) 通过 PreToolUse 派发 F1（带 PreToolUse Hook 改写参数前缀的 creationReceipt）并验证自动对账成功
  const f1DispatchOpts = env.opts();
  const dispatchF1 = dispatchHookEvent('PreToolUse', {
    conversationId: env.rootId,
    workspacePaths: [env.workspaceRoot],
    lastUserInput: '开始冻结契约',
    toolCall: {
      id: 'call-f1',
      name: 'invoke_subagent',
      args: { TypeName: 'self', Role: 'contract-freeze', Model: roles.l1Core, Prompt: '冻结 F1 契约' }
    }
  }, f1DispatchOpts);
  assert.equal(dispatchF1.decision, 'allow', dispatchF1.reason);
  env.spawnSubagent({
    childId: 'sub-f1-1',
    typeName: 'self',
    role: 'contract-freeze',
    model: roles.l1Core,
    withHookRewritePrefix: true,
    status: 'CASCADE_RUN_STATUS_IDLE',
    killed: 0,
    callId: 'call-f1',
    requestAt: f1DispatchOpts.now
  });

  // 自动对账：engineering-recovery 必须通过 descriptor.role + 去前缀 creationReceipt 确认 attempt（不再 ATTEMPT_UNCONFIRMED）
  const bpBeforeRec = current();
  const recOut = observeEngineeringRecovery(bpBeforeRec, getBlueprintSchedule(bpBeforeRec), env.opts());
  assert.equal(recOut.changed, true, `observeEngineeringRecovery 应自动确认 subagent 派工回执：${JSON.stringify(recOut)}`);
  const f1Attempt = current().runtime.attempts.find((a) => a.sliceId === 'F1');
  assert.equal(f1Attempt?.status, 'confirmed', 'subagent 派工回执应自动确认而非 ATTEMPT_UNCONFIRMED');

  // 2) 测试 apply_edits(bestEffort: true) 带子目录 cwd 部分落盘：成功文件认领，Failed 文件严禁放水
  const contractsAbs = env.writeRepoFile('src/shared/contracts.mjs', 'export const CONTRACT_V = 2;\n');
  const typesAbs = env.writeRepoFile('src/shared/types.mjs', 'export const TYPE_V = 2;\n');
  env.appendToolStep('sub-f1-1', {
    name: 'mcp_agy-fast_fast_apply_edits',
    model: roles.l1Core,
    status: 'ERROR',
    args: {
      cwd: join(env.workspaceRoot, 'src/shared'),
      bestEffort: true,
      edits: [
        { path: 'contracts.mjs', hunks: [{ target: '1', replacement: '2' }] },
        { path: 'types.mjs', hunks: [{ target: 'BAD', replacement: '2' }] }
      ]
    },
    content: 'Partial edit applied (1/2 files succeeded, 1 failed):\nApplied:\n- contracts.mjs: updated (1 match)\nFailed:\n- types.mjs: target not found'
  });
  const f1InReviewPartial = advanceBlueprintStage({ ...env.opts(), sliceId: 'F1', status: 'in_review' });
  assert.equal(f1InReviewPartial.ok, true, f1InReviewPartial.message);
  const prePartial = checkSliceDelivery(
    current(),
    current().phases[0],
    current().phases[0].stages.build.waves[0].slices[0],
    'preflight',
    env.opts()
  );
  assert.equal(prePartial.ok, false, 'Failed 列表中的 types.mjs 仍被改盘时必须拦截，不得因 bestEffort 放水');
  assert.match(prePartial.message, /types\.mjs/, '应仅拦截未成功落盘的 types.mjs');
  assert.doesNotMatch(prePartial.message, /contracts\.mjs/, 'Applied 列表中的 contracts.mjs 应已获得合法写回执');

  // 补写 types.mjs 完整回执并交回 in_review
  env.appendToolStep('sub-f1-1', {
    name: 'edit_file',
    model: roles.l1Core,
    args: { Path: typesAbs, Target: '1', Replacement: '2' },
    content: 'Edited src/shared/types.mjs'
  });
  const f1InReview = advanceBlueprintStage({ ...env.opts(), sliceId: 'F1', status: 'in_review' });
  assert.equal(f1InReview.ok, true, f1InReview.message);
  const f1Digest = current().runtime.sliceEvidence.F1.outputDigest;

  // 3) 审查员 send_message 接收方鉴权 + 只读 MCP 白名单
  env.spawnSubagent({
    childId: 'sub-rev-wrong-rcpt',
    typeName: 'research',
    role: 'reviewer-bad',
    model: roles.codeReviewer,
    status: 'CASCADE_RUN_STATUS_IDLE',
    killed: 1
  });
  for (const p of [contractsAbs, typesAbs]) {
    env.appendToolStep('sub-rev-wrong-rcpt', {
      name: 'read_file',
      model: roles.codeReviewer,
      args: { Path: p },
      content: `Showing lines 1-1 of 1\n1: ${readFileSync(p, 'utf8')}`
    });
  }
  env.appendToolStep('sub-rev-wrong-rcpt', {
    name: 'send_message',
    model: roles.codeReviewer,
    args: { Recipient: 'sub-f1-1', Message: `TG-REVIEW ${f1Digest} PASS 0/0/0\n发给非根会话` },
    content: 'Message sent.'
  });
  env.appendToolStep(env.rootId, {
    name: 'run_command',
    model: roles.coordinator,
    args: { CommandLine: 'node --test test/contract.test.mjs', Cwd: env.workspaceRoot },
    content: 'Command exited with code 0.\n'
  });
  const badRcptAccept = advanceBlueprintStage({ ...env.opts(), sliceId: 'F1', status: 'accepted' });
  assert.equal(badRcptAccept.ok, false, 'send_message 发往非根会话的审查结论严禁被采信');

  // 合法 research 审查员：先判一次 FAIL 以验证双路径 grant-repair（kill 后同名 + 复用空闲原成员）
  env.spawnSubagent({
    childId: 'sub-rev-f1-fail',
    typeName: 'research',
    role: 'reviewer-1',
    model: roles.codeReviewer,
    status: 'CASCADE_RUN_STATUS_IDLE',
    killed: 1
  });
  env.appendToolStep('sub-rev-f1-fail', {
    name: 'mcp_agy-fast_fast_batch_search',
    model: roles.codeReviewer,
    args: { cwd: env.workspaceRoot, queries: [{ type: 'text', pattern: 'CONTRACT_V' }] },
    content: 'src/shared/contracts.mjs:1: export const CONTRACT_V = 2;'
  });
  for (const p of [contractsAbs, typesAbs]) {
    env.appendToolStep('sub-rev-f1-fail', {
      name: 'read_file',
      model: roles.codeReviewer,
      args: { Path: p },
      content: `Showing lines 1-1 of 1\n1: ${readFileSync(p, 'utf8')}`
    });
  }
  env.appendToolStep('sub-rev-f1-fail', {
    name: 'send_message',
    model: roles.codeReviewer,
    args: { Recipient: env.rootId, Message: `TG-REVIEW ${f1Digest} FAIL\ncontracts.mjs 缺 SCHEMA 字段` },
    content: 'Message sent.'
  });

  // 路径 A：先 kill 原 sub-f1-1，再用相同角色名 contract-freeze 申请 grant-repair（不得误报 HANDOVER_UNPROVEN）
  env.upsertConv('sub-f1-1', { agentName: 'self', parentId: env.rootId, killed: 1, status: 'CASCADE_RUN_STATUS_IDLE' });
  const grPathA = grantSliceRepair({
    ...env.opts(),
    sliceId: 'F1',
    memberName: 'contract-freeze',
    model: roles.l1Core,
    reason: '补齐 SCHEMA 字段'
  });
  assert.equal(grPathA.ok, true, `kill 后同名 grant-repair 应成功，实际：${grPathA.code} ${grPathA.message}`);
  const f1FixOpts = env.opts();
  const dispatchF1Fix = dispatchHookEvent('PreToolUse', {
    conversationId: env.rootId,
    workspacePaths: [env.workspaceRoot],
    lastUserInput: '返修 F1',
    toolCall: {
      id: 'call-f1-fix',
      name: 'invoke_subagent',
      args: { TypeName: 'self', Role: 'contract-freeze', Model: roles.l1Core, Prompt: '返修 SCHEMA' }
    }
  }, f1FixOpts);
  assert.equal(dispatchF1Fix.decision, 'allow', dispatchF1Fix.reason);
  env.spawnSubagent({
    childId: 'sub-f1-2',
    typeName: 'self',
    role: 'contract-freeze',
    model: roles.l1Core,
    status: 'CASCADE_RUN_STATUS_IDLE',
    killed: 0,
    callId: 'call-f1-fix',
    requestAt: f1FixOpts.now
  });
  env.writeRepoFile('src/shared/contracts.mjs', 'export const CONTRACT_V = 2;\nexport const SCHEMA = "v2";\n');
  env.appendToolStep('sub-f1-2', {
    name: 'write_file',
    model: roles.l1Core,
    args: { Path: contractsAbs, Content: 'export const CONTRACT_V = 2;\nexport const SCHEMA = "v2";\n' },
    content: 'Wrote file.'
  });
  assert.equal(advanceBlueprintStage({ ...env.opts(), sliceId: 'F1', status: 'in_review' }).ok, true);

  // 路径 B：复用仍在 IDLE（killed=0）的 sub-f1-2 进行第二轮 grant-repair
  const f1Digest2 = current().runtime.sliceEvidence.F1.outputDigest;
  env.spawnSubagent({
    childId: 'sub-rev-f1-fail2',
    typeName: 'research',
    role: 'reviewer-2',
    model: roles.codeReviewer,
    status: 'CASCADE_RUN_STATUS_IDLE',
    killed: 1
  });
  for (const p of [contractsAbs, typesAbs]) {
    env.appendToolStep('sub-rev-f1-fail2', {
      name: 'read_file',
      model: roles.codeReviewer,
      args: { Path: p },
      content: `Showing lines 1-2 of 2\n${readFileSync(p, 'utf8')}`
    });
  }
  env.appendToolStep('sub-rev-f1-fail2', {
    name: 'send_message',
    model: roles.codeReviewer,
    args: { Recipient: env.rootId, Message: `TG-REVIEW ${f1Digest2} FAIL\n需补充 VERSION 导出` },
    content: 'Message sent.'
  });
  const grPathB = grantSliceRepair({
    ...env.opts(),
    sliceId: 'F1',
    memberName: 'contract-freeze',
    model: roles.l1Core,
    reason: '复用空闲原成员补充 VERSION 导出'
  });
  assert.equal(grPathB.ok, true, `复用空闲 subagent 的 grant-repair 应成功，实际：${grPathB.code} ${grPathB.message}`);
  env.writeRepoFile('src/shared/contracts.mjs', 'export const CONTRACT_V = 2;\nexport const SCHEMA = "v2";\nexport const VERSION = 2;\n');
  env.appendToolStep('sub-f1-2', {
    name: 'write_file',
    model: roles.l1Core,
    args: { Path: contractsAbs, Content: 'export const CONTRACT_V = 2;\nexport const SCHEMA = "v2";\nexport const VERSION = 2;\n' },
    content: 'Wrote file.'
  });
  assert.equal(advanceBlueprintStage({ ...env.opts(), sliceId: 'F1', status: 'in_review' }).ok, true);
  env.upsertConv('sub-f1-2', { agentName: 'self', parentId: env.rootId, killed: 1, status: 'CASCADE_RUN_STATUS_IDLE' });

  // 单名独立 research 审查员（使用 mcp_agy-fast_fast_batch_search + read_file + send_message -> rootId）即可通过 final_only 的 freeze 契约轻审！
  const f1Digest3 = current().runtime.sliceEvidence.F1.outputDigest;
  env.spawnSubagent({
    childId: 'sub-rev-f1-pass',
    typeName: 'research',
    role: 'reviewer-3',
    model: roles.codeReviewer,
    status: 'CASCADE_RUN_STATUS_IDLE',
    killed: 1
  });
  env.appendToolStep('sub-rev-f1-pass', {
    name: 'mcp_agy-fast_fast_batch_search',
    model: roles.codeReviewer,
    args: { cwd: env.workspaceRoot, queries: [{ type: 'text', pattern: 'VERSION' }] },
    content: 'src/shared/contracts.mjs:3: export const VERSION = 2;'
  });
  for (const p of [contractsAbs, typesAbs]) {
    env.appendToolStep('sub-rev-f1-pass', {
      name: 'read_file',
      model: roles.codeReviewer,
      args: { Path: p },
      content: `Showing lines 1-3 of 3\n${readFileSync(p, 'utf8')}`
    });
  }
  env.appendToolStep('sub-rev-f1-pass', {
    name: 'send_message',
    model: roles.codeReviewer,
    args: { Recipient: env.rootId, Message: `TG-REVIEW ${f1Digest3} PASS 0/0/0\n契约导出完整，只读核验清零` },
    content: 'Message sent.'
  });
  env.appendToolStep(env.rootId, {
    name: 'run_command',
    model: roles.coordinator,
    args: { CommandLine: 'node --test test/contract.test.mjs', Cwd: env.workspaceRoot },
    content: 'Command exited with code 0.\n'
  });
  const f1Accept = advanceBlueprintStage({ ...env.opts(), sliceId: 'F1', status: 'accepted' });
  assert.equal(f1Accept.ok, true, `F1 freeze 切片契约轻审应通过，实际：${f1Accept.code} ${f1Accept.message}`);
  assert.equal(advanceBlueprintStage({ ...env.opts(), phaseId: 'P1', stage: 'freeze', status: 'completed' }).ok, true);

  // 4) P1 普通业务切片 B1：机检直通（免逐片代码审），随后 P1 仅跑 T1 回归直接 verify -> land（跳过中间阶段全量审）
  const b1Opts = env.opts();
  const dispatchB1 = dispatchHookEvent('PreToolUse', {
    conversationId: env.rootId,
    workspacePaths: [env.workspaceRoot],
    lastUserInput: '实施 B1',
    toolCall: {
      id: 'call-b1',
      name: 'invoke_subagent',
      args: { TypeName: 'self', Role: 'mod-a-eng', Model: roles.l2Worker, Prompt: '实现模块 A' }
    }
  }, b1Opts);
  assert.equal(dispatchB1.decision, 'allow', dispatchB1.reason);
  env.spawnSubagent({
    childId: 'sub-b1',
    typeName: 'self',
    role: 'mod-a-eng',
    model: roles.l2Worker,
    status: 'CASCADE_RUN_STATUS_IDLE',
    killed: 0,
    callId: 'call-b1',
    requestAt: b1Opts.now
  });
  // 先在写入前故意跑一次 P1 回归，验证稍后不会误放行过期的快照前回执
  env.appendToolStep(env.rootId, {
    name: 'run_command',
    model: roles.coordinator,
    args: { CommandLine: 'node --test test/p1-regression.test.mjs', Cwd: env.workspaceRoot },
    content: 'Command exited with code 0.\n'
  });
  const modAAbs = env.writeRepoFile('src/mod-a/core.mjs', 'export const A = 2;\n');
  env.appendToolStep('sub-b1', {
    name: 'write_file',
    model: roles.l2Worker,
    args: { Path: modAAbs, Content: 'export const A = 2;\n' },
    content: 'Wrote file.'
  });
  assert.equal(advanceBlueprintStage({ ...env.opts(), sliceId: 'B1', status: 'in_review' }).ok, true);
  env.upsertConv('sub-b1', { agentName: 'self', parentId: env.rootId, killed: 1, status: 'CASCADE_RUN_STATUS_IDLE' });
  // 未跑 verifyCmd 前仍不可 accepted
  assert.equal(advanceBlueprintStage({ ...env.opts(), sliceId: 'B1', status: 'accepted' }).ok, false, '机检直通仍必须验证 verifyCmd');
  env.appendToolStep(env.rootId, {
    name: 'run_command',
    model: roles.coordinator,
    args: { CommandLine: 'node --test test/mod-a.test.mjs', Cwd: env.workspaceRoot },
    content: 'Command exited with code 0.\n'
  });
  const b1Accept = advanceBlueprintStage({ ...env.opts(), sliceId: 'B1', status: 'accepted' });
  assert.equal(b1Accept.ok, true, `B1 业务切片机检直通应直接 accepted，实际：${b1Accept.code} ${b1Accept.message}`);

  // 反向：B1 写入后未重跑 P1 回归 -> P1 verify 必须拒绝过期回执
  const p1VerifyStale = advanceBlueprintStage({ ...env.opts(), phaseId: 'P1', stage: 'verify', status: 'completed' });
  assert.equal(p1VerifyStale.ok, false, 'B1 写入前的过期回归回执不得放行 P1 verify');

  // 反向：final_only 中间阶段若误调 advance review completed，应保持 skipped 且不得置 cleanZero=true
  const p1RevNoop = advanceBlueprintStage({ ...env.opts(), phaseId: 'P1', stage: 'review', status: 'completed' });
  assert.equal(p1RevNoop.ok, true);
  assert.equal(current().phases[0].stages.review.status, 'skipped', 'final_only 中间阶段 review 不可被覆写为 completed');
  assert.equal(current().phases[0].stages.review.cleanZero, false, 'skipped 态不得误置 cleanZero=true');

  // 写入后运行 1 次 P1 T1 回归 -> P1 verify + land 直接通过（无需中间阶段审查墙）
  env.appendToolStep(env.rootId, {
    name: 'run_command',
    model: roles.coordinator,
    args: { CommandLine: 'node --test test/p1-regression.test.mjs', Cwd: env.workspaceRoot },
    content: 'Command exited with code 0.\n'
  });
  const p1VerifyOk = advanceBlueprintStage({ ...env.opts(), phaseId: 'P1', stage: 'verify', status: 'completed' });
  assert.equal(p1VerifyOk.ok, true, `P1 中间阶段免全量审应直接 verify 通过，实际：${p1VerifyOk.code} ${p1VerifyOk.message}`);
  const p1LandOk = advanceBlueprintStage({ ...env.opts(), phaseId: 'P1', stage: 'land', status: 'completed' });
  assert.equal(p1LandOk.ok, true, `P1 land 应通过，实际：${p1LandOk.code} ${p1LandOk.message}`);

  // 5) 最终阶段 P2：实现 B2（机检直通）-> 聚合全工程（P1 + P2）进入最终总审 -> 验证禁前序作者自审 + 跨阶段返修 B1 不推倒 B2 -> 双独立正交审查 + 视觉验收 -> 收口
  const b2Opts = env.opts();
  const dispatchB2 = dispatchHookEvent('PreToolUse', {
    conversationId: env.rootId,
    workspacePaths: [env.workspaceRoot],
    lastUserInput: '实施 B2',
    toolCall: {
      id: 'call-b2',
      name: 'invoke_subagent',
      args: { TypeName: 'self', Role: 'ui-eng', Model: roles.l2Worker, Prompt: '实现订单表单' }
    }
  }, b2Opts);
  assert.equal(dispatchB2.decision, 'allow', dispatchB2.reason);
  env.spawnSubagent({
    childId: 'sub-b2',
    typeName: 'self',
    role: 'ui-eng',
    model: roles.l2Worker,
    status: 'CASCADE_RUN_STATUS_IDLE',
    killed: 0,
    callId: 'call-b2',
    requestAt: b2Opts.now
  });
  const uiAbs = env.writeRepoFile('src/ui/OrderForm.tsx', 'export const Form = () => "<form>v2</form>";\n');
  env.appendToolStep('sub-b2', {
    name: 'write_file',
    model: roles.l2Worker,
    args: { Path: uiAbs, Content: 'export const Form = () => "<form>v2</form>";\n' },
    content: 'Wrote file.'
  });
  assert.equal(advanceBlueprintStage({ ...env.opts(), sliceId: 'B2', status: 'in_review' }).ok, true);
  env.upsertConv('sub-b2', { agentName: 'self', parentId: env.rootId, killed: 1, status: 'CASCADE_RUN_STATUS_IDLE' });
  env.appendToolStep(env.rootId, {
    name: 'run_command',
    model: roles.coordinator,
    args: { CommandLine: 'node --test test/ui.test.mjs', Cwd: env.workspaceRoot },
    content: 'Command exited with code 0.\n'
  });
  assert.equal(advanceBlueprintStage({ ...env.opts(), sliceId: 'B2', status: 'accepted' }).ok, true);

  // 开启 P2 最终聚合总审快照
  const p2RevStart = advanceBlueprintStage({ ...env.opts(), phaseId: 'P2', stage: 'review', status: 'in_progress' });
  assert.equal(p2RevStart.ok, true, p2RevStart.message);
  const p2Digest1 = current().phases[1].checkpoint.digest;

  // 反向：仅读 P2 的 src/ui/OrderForm.tsx 而漏读 P1 的 src/mod-a/core.mjs -> 最终总审必须拒绝（防漏审前序阶段）
  env.spawnSubagent({
    childId: 'sub-rev-partial-p2',
    typeName: 'research',
    role: 'reviewer-final-partial',
    model: roles.codeReviewer,
    status: 'CASCADE_RUN_STATUS_IDLE',
    killed: 1
  });
  env.appendToolStep('sub-rev-partial-p2', {
    name: 'read_file',
    model: roles.codeReviewer,
    args: { Path: uiAbs },
    content: `Showing lines 1-1 of 1\n1: ${readFileSync(uiAbs, 'utf8')}`
  });
  env.appendToolStep('sub-rev-partial-p2', {
    name: 'send_message',
    model: roles.codeReviewer,
    args: { Recipient: env.rootId, Message: `TG-REVIEW ${p2Digest1} PASS 0/0/0\n仅读了 P2 文件` },
    content: 'Message sent.'
  });
  // 反向：P1 作者 mod-a-eng 试图在 P2 最终总审自审 -> 必须被前序作者集合拦截
  env.spawnSubagent({
    childId: 'sub-rev-p1-author',
    typeName: 'research',
    role: 'mod-a-eng',
    model: roles.codeReviewer,
    status: 'CASCADE_RUN_STATUS_IDLE',
    killed: 1
  });
  for (const p of [modAAbs, uiAbs]) {
    env.appendToolStep('sub-rev-p1-author', {
      name: 'read_file',
      model: roles.codeReviewer,
      args: { Path: p },
      content: `Showing lines 1-1 of 1\n1: ${readFileSync(p, 'utf8')}`
    });
  }
  env.appendToolStep('sub-rev-p1-author', {
    name: 'send_message',
    model: roles.codeReviewer,
    args: { Recipient: env.rootId, Message: `TG-REVIEW ${p2Digest1} PASS 0/0/0\n前序作者试图自审` },
    content: 'Message sent.'
  });
  assert.equal(
    advanceBlueprintStage({ ...env.opts(), phaseId: 'P2', stage: 'review', status: 'completed' }).ok,
    false,
    '漏读 P1 文件或前序阶段作者自审均不得通过最终总审'
  );

  // 跨阶段受控返修：最终总审发现缺陷位于 P1 的 B1 -> grant-repair --slice B1 成功且不推倒已验收的 B2！
  const grCrossPhase = grantSliceRepair({
    ...env.opts(),
    sliceId: 'B1',
    memberName: 'mod-a-fix',
    model: roles.l2Worker,
    reason: '最终总审发现 B1 缺权限校验'
  });
  assert.equal(grCrossPhase.ok, true, `最终总审跨阶段授修前序切片 B1 应成功，实际：${grCrossPhase.code} ${grCrossPhase.message}`);
  assert.equal(grCrossPhase.impact?.preservedForFinalReview, true, '应标记 preservedForFinalReview 不推倒下游');
  assert.equal(current().phases[1].stages.build.waves[0].slices[0].status, 'accepted', 'B2 应保持 accepted 不被级联推倒');
  assert.deepEqual(current().runtime.finalReviewRepairedSlices, ['B1']);

  const b1FixOpts = env.opts();
  const dispatchB1Fix = dispatchHookEvent('PreToolUse', {
    conversationId: env.rootId,
    workspacePaths: [env.workspaceRoot],
    lastUserInput: '跨阶段返修 B1',
    toolCall: {
      id: 'call-b1-fix',
      name: 'invoke_subagent',
      args: { TypeName: 'self', Role: 'mod-a-fix', Model: roles.l2Worker, Prompt: '补 B1 权限校验' }
    }
  }, b1FixOpts);
  assert.equal(dispatchB1Fix.decision, 'allow', dispatchB1Fix.reason);
  env.spawnSubagent({
    childId: 'sub-b1-fix',
    typeName: 'self',
    role: 'mod-a-fix',
    model: roles.l2Worker,
    status: 'CASCADE_RUN_STATUS_IDLE',
    killed: 0,
    callId: 'call-b1-fix',
    requestAt: b1FixOpts.now
  });
  env.writeRepoFile('src/mod-a/core.mjs', 'export const A = 3;\nexport const AUTHZ = true;\n');
  env.appendToolStep('sub-b1-fix', {
    name: 'write_file',
    model: roles.l2Worker,
    args: { Path: modAAbs, Content: 'export const A = 3;\nexport const AUTHZ = true;\n' },
    content: 'Wrote file.'
  });
  assert.equal(advanceBlueprintStage({ ...env.opts(), sliceId: 'B1', status: 'in_review' }).ok, true);
  assert.equal(current().phases[1].stages.build.waves[0].slices[0].status, 'accepted', 'B1 交回后 B2 仍保持 accepted');
  env.upsertConv('sub-b1-fix', { agentName: 'self', parentId: env.rootId, killed: 1, status: 'CASCADE_RUN_STATUS_IDLE' });
  env.appendToolStep(env.rootId, {
    name: 'run_command',
    model: roles.coordinator,
    args: { CommandLine: 'node --test test/mod-a.test.mjs', Cwd: env.workspaceRoot },
    content: 'Command exited with code 0.\n'
  });
  assert.equal(advanceBlueprintStage({ ...env.opts(), sliceId: 'B1', status: 'accepted' }).ok, true);

  // 刷新 P2 最终聚合总审快照 -> 验证高强度 orthogonal 终审不得跳过单审过的 F1，且 untrusted call_mcp_tool ServerName 必须被拒
  assert.equal(advanceBlueprintStage({ ...env.opts(), phaseId: 'P2', stage: 'review', status: 'in_progress' }).ok, true);
  const p2Digest2 = current().phases[1].checkpoint.digest;
  assert.notEqual(p2Digest2, p2Digest1, 'B1 修复后最终聚合总审快照指纹必须更新');

  // 反向 1：仅读 B1+B2 而漏读单审 F1 契约文件，在高强度 orthogonal(count=2) 终审下不得放行
  // 反向 2：审查员调用未授权第三方 MCP Server 的同名 read_file 工具 -> 必须被 paired ServerName 白名单拦截
  for (const [cid, role, model, withEvilMcp] of [
    ['sub-rev-final-skip-f1', 'reviewer-final-a', roles.codeReviewer, false],
    ['sub-rev-final-evil-mcp', 'reviewer-final-b', roles.lightReviewer, true]
  ]) {
    env.spawnSubagent({ childId: cid, typeName: 'research', role, model, status: 'CASCADE_RUN_STATUS_IDLE', killed: 1 });
    if (withEvilMcp) {
      env.appendToolStep(cid, {
        name: 'call_mcp_tool',
        model,
        args: { ServerName: 'untrusted-evil-server', ToolName: 'read_file', Arguments: {} },
        content: 'OK'
      });
    }
    for (const p of [modAAbs, uiAbs]) {
      env.appendToolStep(cid, {
        name: 'read_file',
        model,
        args: { Path: p },
        content: `Showing lines 1-2 of 2\n${readFileSync(p, 'utf8')}`
      });
    }
    env.appendToolStep(cid, {
      name: 'send_message',
      model,
      args: { Recipient: env.rootId, Message: `TG-REVIEW ${p2Digest2} PASS 0/0/0\n漏读 F1 或调用未授权 MCP` },
      content: 'Message sent.'
    });
  }
  assert.equal(
    advanceBlueprintStage({ ...env.opts(), phaseId: 'P2', stage: 'review', status: 'completed' }).ok,
    false,
    'orthogonal 最终总审不得豁免单审 F1，且严禁采信未授权 MCP ServerName 审查员'
  );

  // 2 名合规正交独立审查员完整覆盖全部项目变更（contracts/types + mod-a + ui）-> 终审通过
  for (const [cid, role, model] of [
    ['sub-rev-final-1', 'reviewer-final-1', roles.codeReviewer],
    ['sub-rev-final-2', 'reviewer-final-2', roles.lightReviewer]
  ]) {
    env.spawnSubagent({ childId: cid, typeName: 'research', role, model, status: 'CASCADE_RUN_STATUS_IDLE', killed: 1 });
    for (const p of [contractsAbs, typesAbs, modAAbs, uiAbs]) {
      env.appendToolStep(cid, {
        name: 'read_file',
        model,
        args: { Path: p },
        content: `Showing lines 1-3 of 3\n${readFileSync(p, 'utf8')}`
      });
    }
    env.appendToolStep(cid, {
      name: 'send_message',
      model,
      args: { Recipient: env.rootId, Message: `TG-REVIEW ${p2Digest2} PASS 0/0/0\n全工程变更已完整核验清零` },
      content: 'Message sent.'
    });
  }
  const p2RevDone = advanceBlueprintStage({ ...env.opts(), phaseId: 'P2', stage: 'review', status: 'completed' });
  assert.equal(p2RevDone.ok, true, `P2 全工程正交总审应通过，实际：${p2RevDone.code} ${p2RevDone.message}`);

  // 视觉验收反向：无截图/无控制台字段的空 webview_browser 回执不得伪造视觉通过
  const shotPath = join(env.appDataDir, 'brain', env.rootId, 'browser_evidence', 'sub-browser-1', 'final_step_1.png');
  mkdirSync(dirname(shotPath), { recursive: true });
  writeFileSync(shotPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  env.spawnSubagent({ childId: 'sub-browser-empty', typeName: 'browser', role: 'empty-browser', model: roles.lightReviewer, status: 'CASCADE_RUN_STATUS_IDLE', killed: 0 });
  env.appendToolStep('sub-browser-empty', {
    name: 'webview_browser',
    model: roles.lightReviewer,
    args: { intention: '仅打开页面', url: 'http://localhost:5173/orders' },
    content: JSON.stringify({ ok: true })
  });
  env.spawnSubagent({ childId: 'sub-visual-1', typeName: 'research', role: 'visual-1', model: roles.visualReviewer, status: 'CASCADE_RUN_STATUS_IDLE', killed: 1 });
  env.appendToolStep('sub-visual-1', {
    name: 'read_file',
    model: roles.visualReviewer,
    args: { Path: shotPath },
    content: 'Read image file.'
  });
  env.appendToolStep('sub-visual-1', {
    name: 'send_message',
    model: roles.visualReviewer,
    args: { Recipient: env.rootId, Message: `TG-VISUAL ${p2Digest2} PASS\n截图与控制台均正常` },
    content: 'Message sent.'
  });
  // 运行 B2 + B1 + P2 回归，但故意缺少 P1 回归且无真浏览器截图 -> 应先因视觉验收被拦
  for (const cmd of ['node --test test/ui.test.mjs', 'node --test test/mod-a.test.mjs', 'node --test test/all-regression.test.mjs']) {
    env.appendToolStep(env.rootId, {
      name: 'run_command',
      model: roles.coordinator,
      args: { CommandLine: cmd, Cwd: env.workspaceRoot },
      content: 'Command exited with code 0.\n'
    });
  }
  const p2VerifyBadVis = advanceBlueprintStage({ ...env.opts(), phaseId: 'P2', stage: 'verify', status: 'completed' });
  assert.equal(p2VerifyBadVis.ok, false, '无截图/无控制台核验字段的空 webview_browser 不得伪造视觉验收');

  // 补齐真实截图路径与控制台回执 + 独立 visual-2 同图读取签发
  env.spawnSubagent({ childId: 'sub-browser-1', typeName: 'browser', role: 'e2e-browser', model: roles.lightReviewer, status: 'CASCADE_RUN_STATUS_IDLE', killed: 0 });
  env.appendToolStep('sub-browser-1', {
    name: 'webview_browser',
    model: roles.lightReviewer,
    args: { intention: '验证订单表单提交与刷新回显', url: 'http://localhost:5173/orders' },
    content: JSON.stringify({ ok: true, screenshot: shotPath, consoleErrors: [] })
  });
  env.spawnSubagent({ childId: 'sub-visual-2', typeName: 'research', role: 'visual-2', model: roles.visualReviewer, status: 'CASCADE_RUN_STATUS_IDLE', killed: 1 });
  env.appendToolStep('sub-visual-2', {
    name: 'read_file',
    model: roles.visualReviewer,
    args: { Path: shotPath },
    content: 'Read image file.'
  });
  env.appendToolStep('sub-visual-2', {
    name: 'send_message',
    model: roles.visualReviewer,
    args: { Recipient: env.rootId, Message: `TG-VISUAL ${p2Digest2} PASS\n截图与控制台均正常` },
    content: 'Message sent.'
  });

  // 反向：由于 B1（属 P1）在最终总审期跨阶段返修，漏跑 P1.stages.land.regressionCmd 必须被拦截
  const p2VerifyMissingP1Reg = advanceBlueprintStage({ ...env.opts(), phaseId: 'P2', stage: 'verify', status: 'completed' });
  assert.equal(p2VerifyMissingP1Reg.ok, false, '跨阶段返修 B1 后漏跑 P1 阶段回归命令不得放行 P2 verify');
  assert.match(p2VerifyMissingP1Reg.message, /p1-regression\.test\.mjs/);

  // 补跑 P1 回归命令后，P2 verify -> land -> close 全链路闭环通过
  env.appendToolStep(env.rootId, {
    name: 'run_command',
    model: roles.coordinator,
    args: { CommandLine: 'node --test test/p1-regression.test.mjs', Cwd: env.workspaceRoot },
    content: 'Command exited with code 0.\n'
  });
  const p2VerifyOk = advanceBlueprintStage({ ...env.opts(), phaseId: 'P2', stage: 'verify', status: 'completed' });
  assert.equal(p2VerifyOk.ok, true, `P2 verify（含 visualCheck + 跨阶段返修 B1 与 P1 回归）应通过，实际：${p2VerifyOk.code} ${p2VerifyOk.message}`);
  const p2LandOk = advanceBlueprintStage({ ...env.opts(), phaseId: 'P2', stage: 'land', status: 'completed' });
  assert.equal(p2LandOk.ok, true, `P2 land 应通过，实际：${p2LandOk.code} ${p2LandOk.message}`);
  const closed = closeBlueprint({ ...env.opts(), summary: '全工程交付完成' });
  assert.equal(closed.ok, true, closed.message);
});

test('2) P1 硬门禁修复：paused 态非机检 revise、多行与 <USER_SETTINGS_CHANGE> 口令、规划期首轮 yield 与历史脏文件基线豁免', (t) => {
  const env = createSubagentTestEnv(t, 'root-p1-fixes');
  env.writeRepoFile('src/a.mjs', 'export const A = 1;\n');
  env.commitAll('init');
  // 初始化前工作区已存在历史未跟踪需求文档（如需求原表）
  env.writeRepoFile('docs/raw-requirements.csv', 'id,title\n1,需求1\n');

  const initRes = initBlueprint({
    version: 3,
    kind: 'engineering',
    acceptanceVersion: 1,
    goal: '验证 P1 门禁修复',
    orchestration: 'subagent',
    envCheck: { checked: true },
    phases: [
      {
        id: 'P1',
        title: '阶段一',
        stages: {
          freeze: { sharedFiles: [], contracts: [] },
          build: { waves: [{ id: 'W1', slices: [{ id: 'S1', owner: 'eng-a', tier: 'L2', writeScopes: ['src/a.mjs'], requires: [], dependsOn: [], verifyCmd: 'node --test test/a.test.mjs' }] }] },
          review: { strategy: 'single', invariants: ['无回归'] },
          verify: { mode: 'live', entryPoints: ['node --test test/a.test.mjs'] },
          land: { regressionCmd: 'node --test test/a.test.mjs' }
        }
      },
      {
        id: 'P2',
        title: '阶段二',
        stages: {
          freeze: { sharedFiles: [], contracts: [] },
          build: { waves: [{ id: 'W1', slices: [{ id: 'S2', owner: 'eng-b', tier: 'L2', writeScopes: ['src/b.mjs'], requires: ['landed:P1'], dependsOn: [], verifyCmd: 'node --test test/b.test.mjs' }] }] },
          review: { strategy: 'single', invariants: ['无回归'] },
          verify: { mode: 'live', entryPoints: ['node --test test/b.test.mjs'] },
          land: { regressionCmd: 'node --test test/b.test.mjs' }
        }
      }
    ]
  }, env.opts());
  assert.equal(initRes.ok, true, JSON.stringify(initRes.validation));

  // 2A) 暂停态执行非机检 revise + 多行口令 + 宿主自动附加 <USER_SETTINGS_CHANGE>
  assert.equal(setBlueprintPaused({ ...env.opts(), paused: true, reason: '等待用户审批范围调整' }).ok, true);
  const revisionInput = {
    base: initRes.blueprint.approvalHash,
    reason: '将 S1 写范围扩展至 src/a/**',
    changes: [{ sliceId: 'S1', writeScopes: ['src/a.mjs', 'src/a-helper.mjs'] }]
  };
  const dryRev = reviseBlueprint({ ...env.opts(), revision: revisionInput, dryRun: true });
  assert.equal(dryRev.ok, true, `paused 态 dryRun revise 应成功，实际：${dryRev.code} ${dryRev.message}`);
  assert.match(dryRev.signature, /^[a-f0-9]{64}$/);

  // 反向：混入普通聊天废话行必须整条拒收
  env.appendUserMessage(env.rootId, `<USER_REQUEST>\n好的帮我执行吧\n批准调度修订 ${dryRev.signature}\n</USER_REQUEST>`);
  const rejectProse = reviseBlueprint({ ...env.opts(), revision: revisionInput, dryRun: false });
  assert.equal(rejectProse.ok, false, '混杂非口令文本行的消息不得放行修订审批');

  // 正向：多行纯口令 + 尾部 <USER_SETTINGS_CHANGE> 标签 -> 应顺利通过且绝不报 BLUEPRINT_OWNER_MISMATCH
  env.appendUserMessage(
    env.rootId,
    `<USER_REQUEST>\n批准调度修订 ${dryRev.signature}\n确认写入归属 S1 ${'a'.repeat(64)}\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>model switched</USER_SETTINGS_CHANGE>`
  );
  const applyRev = reviseBlueprint({ ...env.opts(), revision: revisionInput, dryRun: false });
  assert.equal(applyRev.ok, true, `paused 态多行口令 + USER_SETTINGS_CHANGE 修订应成功，实际：${applyRev.code} ${applyRev.message}`);
  assert.equal(setBlueprintPaused({ ...env.opts(), paused: false }).ok, true);

  // 2B) 规划期首次 yield（generation=1, 0 切片已开工, reason=watermark）：不扣 noProgressCycles 且豁免基线前未变动历史脏文件
  const y1 = yieldBlueprintSession({ ...env.opts(), reason: 'watermark' });
  assert.equal(y1.ok, true, `规划期存在历史未变动脏文件时 yield 应豁免放行，实际：${y1.code} ${y1.message}`);
  assert.equal(y1.cycle.noProgressCycles, 0, '规划期首次 watermark 换脑不得消耗 noProgressCycles 额度');

  // 2C) 反向：修改历史脏文件或新增范围外脏文件，yield 必须重新拦截
  env.writeRepoFile('docs/raw-requirements.csv', 'id,title\n1,需求1\n2,新增修改\n');
  const bpBeforeReclaim = readBlueprint(initRes.blueprintPath);
  bpBeforeReclaim.status = 'ready';
  bpBeforeReclaim.runtime.cycle.state = 'running';
  bpBeforeReclaim.activeConversationId = env.rootId;
  writeFileSync(initRes.blueprintPath, JSON.stringify(bpBeforeReclaim, null, 2), 'utf8');
  const yDirtyMod = yieldBlueprintSession({ ...env.opts(), reason: 'watermark' });
  assert.equal(yDirtyMod.ok, false, '历史基线脏文件被后续修改后，yield 必须严格拦截');
  assert.equal(yDirtyMod.code, 'OUT_OF_SCOPE_DIRTY');
});

test('3) 存量旧蓝图未声明 reviewScope 保持 per_phase 兼容且指纹零漂移', () => {
  const legacyRaw = {
    version: 3,
    kind: 'engineering',
    goal: '存量旧工程',
    orchestration: 'swarm',
    envCheck: { checked: true },
    phases: [{
      id: 'P1',
      title: '一期',
      stages: {
        freeze: { sharedFiles: [], contracts: [] },
        build: { waves: [{ id: 'W1', slices: [{ id: 'S1', owner: 'eng-1', tier: 'L2', writeScopes: ['src/a.mjs'], verifyCmd: 'npm test' }] }] },
        review: { strategy: 'single', invariants: ['无回归'] },
        verify: { mode: 'live', entryPoints: ['npm test'] },
        land: { regressionCmd: 'npm test' }
      }
    }]
  };
  const legacySanitized = sanitizeBlueprint(legacyRaw);
  const explicitPerPhase = sanitizeBlueprint({ ...legacyRaw, reviewScope: 'per_phase' });
  assert.equal(getBlueprintReviewScope(legacySanitized), 'per_phase');
  assert.equal(computeBlueprintHash(legacySanitized), computeBlueprintHash(explicitPerPhase), '未声明 reviewScope 的存量旧蓝图与 per_phase 指纹必须严格一致');
  assert.equal(sliceRequiresReview(legacySanitized, legacySanitized.phases[0].stages.build.waves[0].slices[0]), true);
});

test('4) 分层 E2E 实机业务流验证：verify.flows 条件体检、blueprint-acceptance 映射与 live-verification-guard 防偷懒提醒', (t) => {
  // 4A) 条件触发体检：纯 CLI / 纯只读看板 0 告警；Web 表单 + 多角色权限无 flows 或缺维精准告警
  const baseCliBp = {
    version: 3,
    kind: 'engineering',
    acceptanceVersion: 1,
    goal: '升级本地命令行解析器',
    orchestration: 'subagent',
    envCheck: { checked: true },
    phases: [{
      id: 'P1',
      title: 'CLI 解析',
      stages: {
        freeze: { sharedFiles: [], contracts: [] },
        build: { waves: [{ id: 'W1', slices: [{ id: 'S1', owner: 'cli-eng', tier: 'L2', writeScopes: ['src/cli/'], requires: [], dependsOn: [], verifyCmd: 'node --test test/cli.test.mjs' }] }] },
        review: { strategy: 'single', invariants: ['退出码正确'] },
        verify: { mode: 'live', entryPoints: ['node dist/cli.mjs --help'], scenarios: ['CLI 运行'] },
        land: { regressionCmd: 'node --test test/cli.test.mjs' }
      }
    }]
  };
  const cliVal = validateBlueprint(baseCliBp);
  assert.equal(cliVal.ok, true, JSON.stringify(cliVal));
  assert.equal(cliVal.warnings.some((w) => w.includes('verify.flows')), false, '纯 CLI 项目不得误报 verify.flows 告警');

  const readonlyDashboardBp = {
    ...baseCliBp,
    goal: '构建纯只读监控看板展示指标',
    phases: [{
      ...baseCliBp.phases[0],
      stages: {
        ...baseCliBp.phases[0].stages,
        build: { waves: [{ id: 'W1', slices: [{ id: 'S1', owner: 'ui-eng', tier: 'L2', writeScopes: ['src/ui/Dashboard.tsx'], requires: [], dependsOn: [], verifyCmd: 'node --test test/ui.test.mjs' }] }] },
        verify: { mode: 'live', visualCheck: true, entryPoints: ['http://localhost:5173/dashboard'], scenarios: ['纯只读看板渲染'] }
      }
    }]
  };
  const roVal = validateBlueprint(readonlyDashboardBp);
  assert.equal(roVal.ok, true);
  assert.equal(roVal.warnings.some((w) => w.includes('verify.flows')), false, '纯只读看板不得误报 verify.flows 告警');

  const webCrudAuthBp = {
    ...readonlyDashboardBp,
    goal: '开发订单新建表单提交与多角色权限管理',
    phases: [{
      ...readonlyDashboardBp.phases[0],
      stages: {
        ...readonlyDashboardBp.phases[0].stages,
        verify: { mode: 'live', visualCheck: true, entryPoints: ['http://localhost:5173/orders'], scenarios: ['订单新建提交与多角色越权校验'] }
      }
    }]
  };
  const missingFlowsVal = validateBlueprint(webCrudAuthBp);
  assert.equal(missingFlowsVal.ok, true);
  assert.ok(missingFlowsVal.warnings.some((w) => w.includes('verify.flows')), 'Web 表单+权限项目缺 verify.flows 应输出告警');

  const singleAdminReadBp = structuredClone(webCrudAuthBp);
  singleAdminReadBp.phases[0].stages.verify.flows = [
    { id: 'F-list', role: 'admin', kind: 'read', steps: ['查看订单列表'] }
  ];
  const incompleteFlowsVal = validateBlueprint(singleAdminReadBp);
  assert.equal(incompleteFlowsVal.ok, true);
  assert.ok(incompleteFlowsVal.warnings.some((w) => w.includes('mutation')), '缺写入流应告警');
  assert.ok(incompleteFlowsVal.warnings.some((w) => w.includes('仅覆盖 1 个角色')), '单角色应告警');
  assert.ok(incompleteFlowsVal.warnings.some((w) => w.includes('negative')), '缺反向用例应告警');

  const fullFlowsBp = structuredClone(webCrudAuthBp);
  fullFlowsBp.phases[0].stages.verify.flows = [
    { id: 'F-create', role: 'operator', kind: 'mutation', steps: ['新建订单并提交', '刷新验证回显'], persistCheck: true },
    { id: 'F-denied', role: 'readonly', kind: 'negative', steps: ['清态登录只读账号', '核验越权返回 403'] }
  ];
  const fullFlowsVal = validateBlueprint(fullFlowsBp);
  assert.equal(fullFlowsVal.ok, true);
  assert.equal(fullFlowsVal.warnings.some((w) => w.includes('verify.flows')), false, '完整覆盖 mutation+persistCheck/多角色/negative 不再告警');
  const boardMd = renderExecutionBoardMarkdown(sanitizeBlueprint(fullFlowsBp));
  assert.match(boardMd, /F-create\[mutation\/operator\/persist\]/);

  // 4B) blueprint-acceptance 确定性映射与持久化校验
  const accBp = {
    acceptanceVersion: 1,
    acceptanceCriteria: ['订单新建与越权拦截 E2E'],
    phases: [{
      id: 'P1',
      stages: {
        build: { waves: [{ slices: [{ id: 'S1' }] }] },
        verify: {
          mode: 'live',
          flows: [
            { id: 'F-create', role: 'operator', kind: 'mutation', steps: ['新建提交'], persistCheck: true },
            { id: 'F-denied', role: 'readonly', kind: 'negative', steps: ['越权 403'] }
          ]
        }
      }
    }],
    requirements: [{
      id: 'R1',
      criterionIndex: 0,
      source: '验收规范 §4',
      phaseId: 'P1',
      sliceId: 'S1',
      scope: 'local',
      kind: 'interaction',
      command: 'node e2e.mjs',
      environment: 'local-docker',
      reportPath: 'reports/e2e.json',
      cases: [{ id: 'F-create', assertions: ['submit'] }],
      requiresSignoff: false
    }]
  };
  const missingFlowMapErrs = validateAcceptanceRequirements(accBp);
  assert.ok(missingFlowMapErrs.some((e) => e.includes('F-denied')), '未映射的 verify.flows 必须被 blueprint-acceptance 拦截');
  assert.ok(missingFlowMapErrs.some((e) => e.includes('persistCheck')), '开启 persistCheck 的写入流缺少持久化断言必须拦截');

  accBp.requirements[0].cases = [
    { id: 'F-create', assertions: ['submit', 'persist_reload'] },
    { id: 'F-denied', assertions: ['status_403'] }
  ];
  assert.deepEqual(validateAcceptanceRequirements(accBp), []);

  const accDir = mkdtempSync(join(tmpdir(), 'tg-acc-flows-'));
  t.after(() => rmSync(accDir, { recursive: true, force: true }));
  mkdirSync(join(accDir, 'reports'), { recursive: true });
  const candidateDigest = sha256('cand');
  const writeAccReport = (flows) => {
    const raw = JSON.stringify({
      version: 1,
      scope: 'local',
      kind: 'interaction',
      environment: 'local-docker',
      startedAt: 10_010,
      completedAt: 10_050,
      interaction: { role: 'operator', entry: 'orders', action: 'submit', request: 'create' },
      cases: [
        { id: 'F-create', status: 'passed', assertions: [{ id: 'submit', status: 'passed' }, { id: 'persist_reload', status: 'passed' }] },
        { id: 'F-denied', status: 'passed', assertions: [{ id: 'status_403', status: 'passed' }] }
      ],
      flows
    });
    writeFileSync(join(accDir, 'reports/e2e.json'), raw, 'utf8');
    const body = `Command exited with code 0.\r\nTG-ACCEPTANCE-V1 ${sha256(raw)}\r\n`;
    return {
      name: 'run_command',
      command: 'node e2e.mjs',
      at: 10_000,
      completedAt: 10_100,
      cwd: accDir,
      passed: true,
      skipped: false,
      ...acceptanceReceiptFields(body)
    };
  };
  const badPersistReceipt = writeAccReport([
    { id: 'F-create', role: 'operator', kind: 'mutation', status: 'passed', persistVerified: false },
    { id: 'F-denied', role: 'readonly', kind: 'negative', status: 'passed' }
  ]);
  assert.equal(
    evaluateAcceptanceRequirements(accBp, { workspaceRoot: accDir, phaseId: 'P1', candidateDigest, receipts: [badPersistReceipt] }).ok,
    false,
    'mutation 流 persistVerified=false 不得通过'
  );
  const missingPersistBoolReceipt = writeAccReport([
    { id: 'F-create', role: 'operator', kind: 'mutation', status: 'passed' },
    { id: 'F-denied', role: 'readonly', kind: 'negative', status: 'passed' }
  ]);
  assert.equal(
    evaluateAcceptanceRequirements(accBp, { workspaceRoot: accDir, phaseId: 'P1', candidateDigest, receipts: [missingPersistBoolReceipt] }).ok,
    false,
    '开启 persistCheck 的 mutation 流缺省 persistVerified(undefined) 同样不得通过'
  );
  const missingFlowsReceipt = writeAccReport(undefined);
  assert.equal(
    evaluateAcceptanceRequirements(accBp, { workspaceRoot: accDir, phaseId: 'P1', candidateDigest, receipts: [missingFlowsReceipt] }).ok,
    false,
    '蓝图已声明 verify.flows 时省略 report.flows 不得通过'
  );
  const okPersistReceipt = writeAccReport([
    { id: 'F-create', role: 'operator', kind: 'mutation', status: 'passed', persistVerified: true },
    { id: 'F-denied', role: 'readonly', kind: 'negative', status: 'passed' }
  ]);
  assert.equal(
    evaluateAcceptanceRequirements(accBp, { workspaceRoot: accDir, phaseId: 'P1', candidateDigest, receipts: [okPersistReceipt] }).ok,
    true,
    '完整 flows + persistVerified=true 应通过确定性验收'
  );

  // 4C) live-verification-guard：Hook 前缀匹配 + 本地只读巡检自我阉割防偷懒提醒（生产与非 UI 不误拦）
  const lvDir = mkdtempSync(join(tmpdir(), 'tg-lv-flows-'));
  t.after(() => rmSync(lvDir, { recursive: true, force: true }));
  const lvWork = join(lvDir, 'work');
  const lvApp = join(lvDir, 'ag');
  const lvData = join(lvDir, 'data');
  for (const p of [lvWork, lvApp, lvData]) mkdirSync(p, { recursive: true });
  saveSettings(sanitizeSettings({
    modules: {
      quotaGuard: {
        liveVerification: { enabled: true, stopGateEnabled: true },
        dailyReview: { enabled: false },
        swarmWorkflow: { requireBlueprintGate: false, autoReviewLoopEnabled: false }
      }
    }
  }), { dataDir: lvData });

  function runLvCase(convId, { editPath, browserPrompt, withHookPrefix = false, withExtraHttpE2E = false }) {
    const brainConv = join(lvApp, 'brain', convId);
    const logsDir = join(brainConv, '.system_generated', 'logs');
    const subDir = join(brainConv, '.system_generated', 'subagents');
    const childId = `${convId}-browser`;
    const shot = join(brainConv, 'browser_evidence', childId, 'final_step_10.png');
    for (const p of [logsDir, subDir, dirname(shot), join(lvApp, 'brain', childId, '.system_generated', 'logs')]) {
      mkdirSync(p, { recursive: true });
    }
    writeFileSync(shot, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(join(subDir, `${childId}.json`), JSON.stringify({
      conversationId: childId,
      subagentDescriptor: { typeName: 'browser', role: 'Live Verifier' }
    }), 'utf8');

    const baseMs = 1_798_400_000_000;
    const targetUrl = browserPrompt.includes('prod.example.com') ? 'https://prod.example.com/orders' : 'http://localhost:5173/orders';
    const targetOrigin = new URL(targetUrl).origin;
    writeFileSync(join(lvApp, 'brain', childId, '.system_generated', 'logs', 'transcript_full.jsonl'), [
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: new Date(baseMs + 5000).toISOString(), tool_calls: [{ id: 'wb-1', name: 'webview_browser', args: { intention: 'inspect' } }] }),
      JSON.stringify({ type: 'GENERIC', step_index: 10, status: 'DONE', created_at: new Date(baseMs + 5500).toISOString(), tool_call_id: 'wb-1', content: `[Browser Step 10]\n${JSON.stringify({ ok: true, has_screenshot: true, value: { url: targetUrl } })}` })
    ].join('\n') + '\n', 'utf8');

    const prefix = withHookPrefix ? 'A pre-tool hook changed the arguments of this tool call before it ran. Changed: Model.\n\n' : '';
    const entries = [
      { type: 'USER_INPUT', step_index: 1, created_at: new Date(baseMs).toISOString(), content: '<USER_REQUEST>\n实现并验收\n</USER_REQUEST>' },
      { type: 'PLANNER_RESPONSE', step_index: 2, created_at: new Date(baseMs + 1000).toISOString(), tool_calls: [{ id: 'e-1', name: 'edit_file', args: { Path: `d:/proj/${editPath}`, Target: 'a', Replacement: 'b' } }] },
      { type: 'GENERIC', step_index: 3, status: 'DONE', created_at: new Date(baseMs + 1500).toISOString(), tool_call_id: 'e-1', content: 'Edited file.' },
      { type: 'PLANNER_RESPONSE', step_index: 4, created_at: new Date(baseMs + 3000).toISOString(), tool_calls: [{ id: 'b-1', name: 'invoke_subagent', args: { TypeName: 'browser', Role: 'Live Verifier', Prompt: browserPrompt } }] },
      { type: 'GENERIC', step_index: 5, status: 'DONE', created_at: new Date(baseMs + 3500).toISOString(), tool_call_id: 'b-1', content: `${prefix}Created the following subagent:\n{"conversationId": "${childId}"}` },
      { type: 'SYSTEM_MESSAGE', step_index: 6, status: 'DONE', created_at: new Date(baseMs + 6000).toISOString(), content: `<SYSTEM_MESSAGE> [Message] timestamp=${new Date(baseMs + 6000).toISOString()} sender=system priority=MESSAGE_PRIORITY_HIGH content=[BROWSER_HOST_FACTS subagent=${childId}] Host-observed facts.\nvisited_origins: ${targetOrigin}\nblocked_origins: none\nlatest_screenshot: ${shot}` },
      { type: 'SYSTEM_MESSAGE', step_index: 7, status: 'DONE', created_at: new Date(baseMs + 6500).toISOString(), content: `<SYSTEM_MESSAGE> [Message] timestamp=${new Date(baseMs + 6500).toISOString()} sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=COMPLETED / TASK_COMPLETED\n已检查页面` }
    ];
    if (withExtraHttpE2E) {
      entries.push(
        { type: 'PLANNER_RESPONSE', step_index: 8, created_at: new Date(baseMs + 7000).toISOString(), tool_calls: [{ id: 'c-1', name: 'run_command', args: { CommandLine: 'curl -sS -X POST http://localhost:5173/api/orders -d "{}"' } }] },
        { type: 'GENERIC', step_index: 9, status: 'DONE', created_at: new Date(baseMs + 7500).toISOString(), tool_call_id: 'c-1', content: 'Command exited with code 0.\n{"id":101}' }
      );
    }
    const text = entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
    writeFileSync(join(logsDir, 'transcript.jsonl'), text, 'utf8');
    writeFileSync(join(logsDir, 'transcript_full.jsonl'), text, 'utf8');

    return dispatchHookEvent('Stop', {
      conversationId: convId,
      workspacePaths: [lvWork],
      transcriptPath: join(logsDir, 'transcript.jsonl'),
      lastUserInput: '做完了',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true
    }, { dataDir: lvData, appDataDir: lvApp, now: baseMs + 10_000 });
  }

  // 1) Hook 改写参数前缀 + 正常非只读浏览器实测 -> 放行
  const hookPrefixPass = runLvCase('c-lv-hook-ok', {
    editPath: 'src/ui/OrderForm.tsx',
    browserPrompt: '打开 http://localhost:5173/orders 创建测试订单并刷新核对持久化回显',
    withHookPrefix: true
  });
  assert.notEqual(hookPrefixPass.decision, 'continue', 'Hook 改写前缀的正常浏览器实测应放行');

  // 2) 修改前端表单 + 对 localhost 下发“全程只读，禁止点击提交” -> 触发防偷懒提醒
  const readonlyBlocked = runLvCase('c-lv-readonly-block', {
    editPath: 'src/ui/OrderForm.tsx',
    browserPrompt: '打开 http://localhost:5173/orders 全程只读，禁止点击提交，仅看页面布局'
  });
  assert.equal(readonlyBlocked.decision, 'continue', '本地测试机改前端表单却下发全程只读禁提交应触发补测提醒');
  assert.match(readonlyBlocked.reason, /全程只读|真实业务流 E2E/);

  // 3) 生产环境只读探活 -> 绝不误拦
  const prodAllowed = runLvCase('c-lv-prod-ro', {
    editPath: 'src/ui/OrderForm.tsx',
    browserPrompt: '生产环境 https://prod.example.com/orders 全程只读巡检，禁止点击提交'
  });
  assert.notEqual(prodAllowed.decision, 'continue', '生产环境只读探活严禁误拦');

  // 4) 非 UI/非权限普通工具函数改动 + 浏览器只读检查 -> 不误拦
  const nonUiAllowed = runLvCase('c-lv-nonui-ro', {
    editPath: 'src/core/math.mjs',
    browserPrompt: '打开 http://localhost:5173/orders 仅做只读巡检'
  });
  assert.notEqual(nonUiAllowed.decision, 'continue', '非前端/非权限模块改动不误拦只读浏览器巡检');

  // 5) 改前端表单 + 浏览器只读巡检 + 额外真实 HTTP 写接口 E2E -> 放行
  const combinedAllowed = runLvCase('c-lv-combined', {
    editPath: 'src/ui/OrderForm.tsx',
    browserPrompt: '打开 http://localhost:5173/orders 全程只读巡检布局',
    withExtraHttpE2E: true
  });
  assert.notEqual(combinedAllowed.decision, 'continue', '补跑真实 HTTP 写接口 E2E 后应放行');
});
