import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  decodeSummaryWorkflowOrigin,
  decodeWorkflowStepAgents,
  getConversationHierarchy,
  getSwarmChildren,
  readConversationChildCounts,
  readConversationFamilySummaries,
  readConversationSummaries,
  readWorkflowChildrenFromParentSteps
} from '../src/core/antigravity-db.mjs';
import { readSessionFleet } from '../src/core/fleet-view.mjs';
import { getContextLedgerPath, scanContextLedgerOnce, queryInsightsOverview } from '../src/core/context-ledger.mjs';
import { getCacheStatsPath, scanCacheTelemetryOnce } from '../src/core/cache-monitor.mjs';
import { readSessionOverviewCard } from '../src/core/session-detail.mjs';
import { readRoutingStats, recordLightweightRoute } from '../src/core/routing-stats.mjs';
import { estimateLightweightRouteSavedUsd } from '../src/core/models.mjs';
import { cloneDefaults, saveSettings } from '../src/core/settings.mjs';
import { handlePreToolUse } from '../src/modules/quota-guard/pre-tool-use.mjs';
import { scanWorkflowScript } from '../src/modules/quota-guard/workflow-guard.mjs';
import { resolveSessionIdentity } from '../src/modules/quota-guard/memory-delivery.mjs';
import { evaluateOnDemandConfigInject } from '../src/modules/quota-guard/on-demand-inject.mjs';
import { analyzeCurrentTurnDailyReview, evaluateDailyReviewStopGate } from '../src/modules/quota-guard/daily-review-guard.mjs';
import { evaluateLiveVerificationStopGate } from '../src/modules/quota-guard/live-verification-guard.mjs';

// 轻量 Protobuf 编码辅助，构造与真实 Antigravity 完全同结构的二进制夹具
function encodeVarint(value) {
  let v = BigInt(value);
  const bytes = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function pbFieldVarint(fieldNum, value) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(value)]);
}

function pbFieldBytes(fieldNum, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(b.length), b]);
}

function buildWorkflowMetadataBlob({ parentId, stepIndex, role, agentName = 'self' }) {
  const f4 = pbFieldBytes(1, agentName);
  const f12Sub1 = Buffer.concat([
    pbFieldBytes(1, parentId),
    pbFieldVarint(2, stepIndex),
    pbFieldBytes(4, role)
  ]);
  const f12 = Buffer.concat([
    pbFieldVarint(3, 1),
    pbFieldBytes(1, f12Sub1)
  ]);
  return Buffer.concat([
    pbFieldBytes(4, f4),
    pbFieldBytes(6, parentId),
    pbFieldBytes(12, f12),
    pbFieldVarint(25, 2)
  ]);
}

function buildWorkflowRawSummary({ parentId, stepIndex, role, agentName = 'self' }) {
  const metaBlob = buildWorkflowMetadataBlob({ parentId, stepIndex, role, agentName });
  return Buffer.concat([
    pbFieldBytes(17, metaBlob),
    pbFieldVarint(28, 8)
  ]);
}

function buildAutomationRawSummary(selfId, automationName = 'orchestrator-cache-watch') {
  const f12Sub2 = pbFieldBytes(1, automationName);
  const f12 = pbFieldBytes(2, f12Sub2);
  const metaBlob = Buffer.concat([
    pbFieldBytes(6, selfId),
    pbFieldBytes(12, f12),
    pbFieldVarint(25, 1)
  ]);
  return Buffer.concat([
    pbFieldBytes(17, metaBlob),
    pbFieldVarint(28, 4)
  ]);
}

function buildWorkflowStepPayload({ toolName = 'run_workflow', agents = [] }) {
  const f5 = pbFieldBytes(4, pbFieldBytes(2, toolName));
  const f10Items = agents.map((a) => {
    const f4 = Buffer.concat([
      pbFieldBytes(1, a.conversationId),
      pbFieldBytes(2, a.role || ''),
      pbFieldBytes(3, a.typeName || 'self')
    ]);
    return pbFieldBytes(10, pbFieldBytes(4, f4));
  });
  const f3 = Buffer.concat(f10Items);
  const f2 = pbFieldBytes(3, f3);
  const f140 = pbFieldBytes(2, f2);
  return Buffer.concat([
    pbFieldVarint(1, 132),
    pbFieldBytes(5, f5),
    pbFieldBytes(140, f140)
  ]);
}

function buildGenMetadataBlob({ modelName, inputTokens = 1000, cacheReadTokens = 4000, outputTokens = 200, stepIdx = 1 }) {
  const usage = Buffer.concat([
    pbFieldVarint(2, inputTokens),
    pbFieldVarint(3, outputTokens),
    pbFieldVarint(5, cacheReadTokens)
  ]);
  const ctx = Buffer.concat([
    pbFieldVarint(1, inputTokens + cacheReadTokens),
    pbFieldVarint(4, 512000)
  ]);
  const start = pbFieldBytes(10, ctx);
  const chat = Buffer.concat([
    pbFieldBytes(4, usage),
    pbFieldBytes(9, start),
    pbFieldBytes(21, modelName)
  ]);
  return Buffer.concat([
    pbFieldBytes(1, chat),
    pbFieldVarint(2, stepIdx)
  ]);
}

function createConvDb(appDataDir, convId, { gens = [], steps = [], metaBlob = null } = {}) {
  const convDir = join(appDataDir, 'conversations');
  mkdirSync(convDir, { recursive: true });
  const db = new DatabaseSync(join(convDir, `${convId}.db`));
  db.exec(`
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER DEFAULT 0);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER DEFAULT 0, status INTEGER DEFAULT 3, has_subtrajectory NUMERIC DEFAULT 0, metadata BLOB, error_details BLOB, step_payload BLOB, step_format INTEGER DEFAULT 0);
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
  `);
  for (let i = 0; i < gens.length; i += 1) {
    const b = buildGenMetadataBlob(gens[i]);
    db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(i, b, b.length);
  }
  for (const st of steps) {
    db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)')
      .run(st.idx, st.stepType ?? 132, st.status ?? 3, st.payload ?? null);
  }
  if (metaBlob) {
    db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run('main', metaBlob);
  }
  db.close();
}

function createSummaryDb(appDataDir, rows = []) {
  mkdirSync(appDataDir, { recursive: true });
  const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      project_id TEXT NOT NULL DEFAULT '',
      agent_name TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      not_fully_idle INTEGER NOT NULL DEFAULT 0,
      killed INTEGER NOT NULL DEFAULT 0,
      last_user_input_time TEXT NOT NULL DEFAULT '',
      last_user_input_step_index INTEGER DEFAULT -1,
      raw_summary BLOB,
      group_id TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL
    ) WITHOUT ROWID;
  `);
  const ins = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, step_count, last_modified_time, workspace_uris, status,
      agent_name, parent_conversation_id, nesting_depth, not_fully_idle, killed, raw_summary
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    ins.run(
      r.conversationId,
      r.title || '',
      r.stepCount || 0,
      r.lastModifiedTime || new Date().toISOString(),
      JSON.stringify(r.workspaceUris || []),
      r.status || 'CASCADE_RUN_STATUS_IDLE',
      r.agentName || '',
      r.parentConversationId || '',
      r.nestingDepth || 0,
      r.notFullyIdle ? 1 : 0,
      r.killed ? 1 : 0,
      r.rawSummary || null
    );
  }
  db.close();
}

function makeTempEnv(prefix = 'tg-wf-test-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'plugin-data');
  const appDataDir = join(root, 'ag-root');
  const workspaceDir = join(root, 'workspace');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  return {
    root,
    dataDir,
    appDataDir,
    workspaceDir,
    cleanup: () => rmSync(root, { recursive: true, force: true })
  };
}

test('antigravity-db: 精准解码 raw_summary.f17.f12.f1 工作流溯源、严排定时自动化与非 run_workflow 步骤', () => {
  const rootId = '11111111-1111-4111-8111-111111111111';
  const wfId = '22222222-2222-4222-8222-222222222222';
  const autoId = '33333333-3333-4333-8333-333333333333';
  const subId = '44444444-4444-4444-8444-444444444444';

  const wfOrigin = decodeSummaryWorkflowOrigin(
    buildWorkflowRawSummary({ parentId: rootId, stepIndex: 137, role: 'Translate activity_p01' }),
    wfId
  );
  assert.equal(wfOrigin.isWorkflowAgent, true);
  assert.equal(wfOrigin.workflowParentId, rootId);
  assert.equal(wfOrigin.workflowStepIndex, 137);
  assert.equal(wfOrigin.workflowRole, 'Translate activity_p01');

  // 反向：f17.f12.f2 定时自动化严禁误判为工作流子代理
  const autoOrigin = decodeSummaryWorkflowOrigin(buildAutomationRawSummary(autoId), autoId);
  assert.equal(autoOrigin.isWorkflowAgent, false);
  assert.equal(autoOrigin.workflowParentId, '');

  // step_type=132 解码仅认 run_workflow，严禁误解 manage_subagents
  const wfStepAgents = decodeWorkflowStepAgents(buildWorkflowStepPayload({
    toolName: 'run_workflow',
    agents: [{ conversationId: wfId, role: 'Locale p01', typeName: 'self' }]
  }));
  assert.equal(wfStepAgents.length, 1);
  assert.equal(wfStepAgents[0].conversationId, wfId);
  assert.equal(wfStepAgents[0].role, 'Locale p01');

  const manageStepAgents = decodeWorkflowStepAgents(buildWorkflowStepPayload({
    toolName: 'manage_subagents',
    agents: [{ conversationId: subId, role: 'Researcher', typeName: 'research' }]
  }));
  assert.equal(manageStepAgents.length, 0);
});

test('antigravity-db & fleet-view: 完整归队工作流子代理、首轮未入库竞态回退、批次任务匹配与防 self 碰撞', () => {
  const env = makeTempEnv();
  try {
    const nowIso = new Date().toISOString();
    const rootId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const subId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const wf1 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
    const wf2 = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc2';
    const wfUnflushed = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3';
    const wsUri = `file:///${env.workspaceDir.replace(/\\/g, '/')}`;

    createSummaryDb(env.appDataDir, [
      { conversationId: rootId, title: '主翻译任务', stepCount: 140, lastModifiedTime: nowIso, workspaceUris: [wsUri] },
      { conversationId: subId, agentName: 'research', parentConversationId: rootId, nestingDepth: 1, stepCount: 12, lastModifiedTime: nowIso, workspaceUris: [wsUri] },
      {
        conversationId: wf1,
        agentName: 'self',
        parentConversationId: '',
        nestingDepth: 0,
        stepCount: 8,
        lastModifiedTime: nowIso,
        workspaceUris: [wsUri],
        rawSummary: buildWorkflowRawSummary({ parentId: rootId, stepIndex: 137, role: 'Locale part_01' })
      },
      {
        conversationId: wf2,
        agentName: 'self',
        parentConversationId: '',
        nestingDepth: 0,
        stepCount: 6,
        status: 'CASCADE_RUN_STATUS_RUNNING',
        lastModifiedTime: nowIso,
        workspaceUris: [wsUri],
        rawSummary: buildWorkflowRawSummary({ parentId: rootId, stepIndex: 137, role: 'Locale part_02' })
      }
    ]);

    // 父会话 DB 包含 run_workflow step 137 以及 manage_subagents step 140（验证不会把 research 误标为 workflow）
    createConvDb(env.appDataDir, rootId, {
      gens: [{ modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 10000, cacheReadTokens: 80000, outputTokens: 500 }],
      steps: [
        {
          idx: 137,
          stepType: 132,
          status: 3,
          payload: buildWorkflowStepPayload({
            toolName: 'run_workflow',
            agents: [
              { conversationId: wf1, role: 'Locale part_01', typeName: 'self' },
              { conversationId: wf2, role: 'Locale part_02', typeName: 'self' }
            ]
          })
        },
        {
          idx: 140,
          stepType: 132,
          status: 3,
          payload: buildWorkflowStepPayload({
            toolName: 'manage_subagents',
            agents: [{ conversationId: subId, role: 'Researcher', typeName: 'research' }]
          })
        }
      ]
    });
    createConvDb(env.appDataDir, subId, {
      gens: [{ modelName: 'Gemini Helium (XHigh)', inputTokens: 2000, cacheReadTokens: 10000, outputTokens: 300 }]
    });
    createConvDb(env.appDataDir, wf1, {
      gens: [{ modelName: 'Gemini Helium (XHigh)', inputTokens: 3000, cacheReadTokens: 12000, outputTokens: 400 }]
    });
    createConvDb(env.appDataDir, wf2, {
      gens: [{ modelName: 'Gemini Helium (XHigh)', inputTokens: 4000, cacheReadTokens: 15000, outputTokens: 500 }]
    });
    // 模拟首轮尚未落盘到 conversation_summaries.db 的工作流子代理（仅有自身 trajectory_metadata_blob）
    createConvDb(env.appDataDir, wfUnflushed, {
      metaBlob: buildWorkflowMetadataBlob({ parentId: rootId, stepIndex: 138, role: 'Locale part_03' })
    });

    // 写父会话 transcript 包含 run_workflow 调用记录
    const logsDir = join(env.appDataDir, 'brain', rootId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 135,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        tool_calls: [{ name: 'run_workflow', args: { Description: 'Translate locale chunks', Args: { model: 'Gemini Helium (XHigh)' } } }]
      }) + '\n'
    );

    // 1. childCounts 与 familySummaries
    const childCounts = readConversationChildCounts([rootId], { appDataDir: env.appDataDir });
    assert.equal(childCounts.get(rootId), 3);

    const family = readConversationFamilySummaries(wf1, { appDataDir: env.appDataDir });
    assert.equal(family.length, 4);
    const wf1Sum = family.find((r) => r.conversationId === wf1);
    assert.equal(wf1Sum.parentConversationId, rootId);
    assert.equal(wf1Sum.isWorkflowAgent, true);
    assert.equal(wf1Sum.workflowRole, 'Locale part_01');
    assert.equal(wf1Sum.workflowStepIndex, 137);

    // 2. getConversationHierarchy：父会话可见在途工作流、子会话溯源至根、首轮未入库竞态不误判为 root
    const rootH = getConversationHierarchy(rootId, { appDataDir: env.appDataDir });
    assert.equal(rootH.allSubagents.length, 3);
    assert.equal(rootH.activeSubagents.length, 1);
    assert.equal(rootH.hasActiveMultiAgent, true);
    assert.equal(getSwarmChildren(rootId, { appDataDir: env.appDataDir }).allWorkers.length, 0);

    const wf1H = getConversationHierarchy(wf1, { appDataDir: env.appDataDir });
    assert.equal(wf1H.self.isChild, true);
    assert.equal(wf1H.self.isWorkflowAgent, true);
    assert.equal(wf1H.self.parentConversationId, rootId);
    assert.equal(wf1H.self.rootConversationId, rootId);

    const raceH = getConversationHierarchy(wfUnflushed, { appDataDir: env.appDataDir });
    assert.equal(raceH.self.isChild, true);
    assert.equal(raceH.self.isWorkflowAgent, true);
    assert.equal(raceH.self.parentConversationId, rootId);
    assert.equal(raceH.self.rootConversationId, rootId);

    // 3. readWorkflowChildrenFromParentSteps 不含 manage_subagents 里的 research
    const stepKids = readWorkflowChildrenFromParentSteps(rootId, { appDataDir: env.appDataDir });
    assert.deepEqual(stepKids.map((k) => k.conversationId), [wf1, wf2]);

    // 4. readSessionFleet 完整统计、类型与工作流批次任务匹配
    const fleet = readSessionFleet(rootId, { dataDir: env.dataDir, appDataDir: env.appDataDir, forceRefresh: true });
    assert.equal(fleet.summary.totalMembers, 4);
    assert.equal(fleet.summary.runningCount, 1);
    const wfMembers = fleet.members.filter((m) => m.kind === 'workflow');
    assert.equal(wfMembers.length, 2);
    assert.equal(wfMembers.find((m) => m.conversationId === wf1)?.displayName, 'Locale part_01');
    assert.equal(fleet.members.find((m) => m.conversationId === subId)?.kind, 'subagent');
    const wfTasks = fleet.tasks.filter((t) => t.group === '工作流编排');
    assert.equal(wfTasks.length, 1);
    assert.equal(wfTasks[0].status, 'in_progress');
    assert.equal(wfTasks[0].memberCount, 2);
    assert.deepEqual(wfTasks[0].memberIds.sort(), [wf1, wf2].sort());

    // 5. session-detail 概览卡子代理计数包含工作流成员
    const overviewCard = readSessionOverviewCard(rootId, { dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.equal(overviewCard.counts.subagents, 3);
  } finally {
    env.cleanup();
  }
});

test('context-ledger: 工作流子代理费用归并至父会话且默认不刷屏主会话卡片列表', () => {
  const env = makeTempEnv();
  try {
    const midday = new Date();
    midday.setHours(12, 0, 0, 0);
    const nowMs = midday.getTime();
    const nowIso = new Date(nowMs).toISOString();
    const rootId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const wf1 = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1';
    const wsUri = `file:///${env.workspaceDir.replace(/\\/g, '/')}`;

    createSummaryDb(env.appDataDir, [
      { conversationId: rootId, title: '主会话卡片', stepCount: 10, lastModifiedTime: nowIso, workspaceUris: [wsUri] },
      {
        conversationId: wf1,
        agentName: 'self',
        parentConversationId: '',
        nestingDepth: 0,
        stepCount: 5,
        lastModifiedTime: nowIso,
        workspaceUris: [wsUri],
        rawSummary: buildWorkflowRawSummary({ parentId: rootId, stepIndex: 5, role: 'ChunkAlpha' })
      }
    ]);
    createConvDb(env.appDataDir, rootId, {
      gens: [{ modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 10000, cacheReadTokens: 20000, outputTokens: 1000 }]
    });
    createConvDb(env.appDataDir, wf1, {
      gens: [{ modelName: 'Gemini Helium (XHigh)', inputTokens: 50000, cacheReadTokens: 100000, outputTokens: 5000 }]
    });

    scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: nowMs, maxScanFiles: 20 });
    const defaultOv = queryInsightsOverview({ range: '7d' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now: nowMs });

    // 默认卡片列表仅显示父会话，不铺开工作流 self 卡片，且父会话 teamTokens 包含工作流子代理用量
    assert.equal(defaultOv.sessions.length, 1);
    assert.equal(defaultOv.sessions[0].conversationId, rootId);
    assert.equal(defaultOv.sessions[0].childCount, 1);
    assert.ok(defaultOv.sessions[0].teamTokens > defaultOv.sessions[0].totalInputTokens + defaultOv.sessions[0].outputTokens);
    assert.ok(defaultOv.sessions[0].teamCostUsd > defaultOv.sessions[0].estimatedCostUsd);

    // 显式搜索角色名时可定位到工作流子代理
    const searched = queryInsightsOverview({ range: '7d', query: 'ChunkAlpha' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now: nowMs });
    assert.equal(searched.sessions.length, 1);
    assert.equal(searched.sessions[0].conversationId, wf1);
    assert.equal(searched.sessions[0].isWorkflowAgent, true);
    assert.equal(searched.sessions[0].workflowRole, 'ChunkAlpha');
  } finally {
    env.cleanup();
  }
});

test('workflow-guard & pre-tool-use: 接管 Args.model、内联脚本、校验外部脚本、拦截 3P / 安全围栏 / 活跃蓝图写锁并累计分流统计', () => {
  const env = makeTempEnv();
  try {
    const settings = cloneDefaults();
    settings.modules.quotaGuard.modelRouting.overrideSubagentFlash = true;
    settings.modules.quotaGuard.modelRouting.researchSubagentModel = 'gemini-helium-xhigh';
    saveSettings(settings, { dataDir: env.dataDir });

    const basePayload = {
      conversationId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      workspaceRoot: env.workspaceDir,
      workspacePaths: [env.workspaceDir],
      lastUserInput: '请批量翻译语言包'
    };
    const ctx = { settings, dataDir: env.dataDir, appDataDir: env.appDataDir, now: Date.now() };

    // 1. Args.model="flash" + 读取 args.get('model') 的外部脚本 -> 自动 overwrite Args.model 为 Gemini Helium (XHigh)
    const argsScript = join(env.workspaceDir, 'wf_args.py');
    writeFileSync(argsScript, "model_tier = args.get('model', 'flash')\na = agent('hi', schema={'type':'string'}, model=model_tier)\n", 'utf8');
    const resArgs = handlePreToolUse(
      {
        ...basePayload,
        toolCall: {
          name: 'run_workflow',
          args: {
            Description: 'Translate 10 files',
            ScriptPath: argsScript,
            Args: { model: 'flash', ids: ['a', 'b', 'c', 'd'] }
          }
        }
      },
      ctx
    );
    assert.equal(resArgs.decision, 'allow');
    assert.equal(resArgs.overwrite.Args.model, 'Gemini Helium (XHigh)');
    const statsAfter = readRoutingStats({ dataDir: env.dataDir });
    assert.equal(statsAfter.byTool.runWorkflow, 4);
    assert.equal(statsAfter.byFamily.helium, 4);

    // 2. 外部脚本硬编码 model="flash" 或省略 model= -> deny 并报出行号
    const hardcodedScript = join(env.workspaceDir, 'wf_hardcoded.py');
    writeFileSync(hardcodedScript, "a = agent('task1', schema={'type':'string'}, model='flash')\nb = agent('task2', schema={'type':'string'})\n", 'utf8');
    const resHardcoded = handlePreToolUse(
      {
        ...basePayload,
        toolCall: { name: 'run_workflow', args: { Description: 'Hardcoded', ScriptPath: hardcodedScript } }
      },
      ctx
    );
    assert.equal(resHardcoded.decision, 'deny');
    assert.match(resHardcoded.reason, /L1.*flash/);
    assert.match(resHardcoded.reason, /L2.*省略 model/);

    // 3. 内联 Script 自动改写 flash/省略，但保留字符串字面量、obj.agent() 与显式 pro / 具名模型
    const inlineCode = [
      '# agent("comment", model="flash")',
      'note = "agent(model=\'flash\')"',
      'obj.agent("skip")',
      'r1 = await agent("t1", schema={"type":"string"}, model="flash")',
      'r2 = await agent("t2", schema={"type":"string"})',
      'r3 = await agent("t3", schema={"type":"string"}, model="pro")'
    ].join('\n');
    const resInline = handlePreToolUse(
      {
        ...basePayload,
        toolCall: { name: 'run_workflow', args: { Description: 'Inline wf', Script: inlineCode } }
      },
      ctx
    );
    assert.equal(resInline.decision, 'allow');
    assert.ok(resInline.overwrite.Script.includes('model="Gemini Helium (XHigh)"'));
    assert.ok(resInline.overwrite.Script.includes('model="pro"'));
    assert.ok(resInline.overwrite.Script.includes('note = "agent(model=\'flash\')"'));
    assert.ok(resInline.overwrite.Script.includes('obj.agent("skip")'));

    // 4. 3P 模型拦截 + #allow-3p 放行
    const res3p = handlePreToolUse(
      {
        ...basePayload,
        toolCall: {
          name: 'run_workflow',
          args: { Description: '3P test', Script: 'await agent("x", schema={"type":"string"}, model="claude-4-sonnet")' }
        }
      },
      ctx
    );
    assert.equal(res3p.decision, 'deny');
    assert.match(res3p.reason, /3P/);

    const res3pAllow = handlePreToolUse(
      {
        ...basePayload,
        lastUserInput: '请使用 claude 跑这次工作流 #allow-3p',
        toolCall: {
          name: 'run_workflow',
          args: { Description: '3P allow test', Script: 'await agent("x", schema={"type":"string"}, model="claude-4-sonnet")' }
        }
      },
      ctx
    );
    assert.notEqual(res3pAllow.decision, 'deny');

    // 5. 内嵌 call_tool('run_command', ...) 安全围栏拦截高危删库/强删
    const resFence = handlePreToolUse(
      {
        ...basePayload,
        toolCall: {
          name: 'run_workflow',
          args: {
            Description: 'Dangerous cmd',
            Script: 'await call_tool("run_command", CommandLine="rm -rf /")'
          }
        }
      },
      ctx
    );
    assert.equal(resFence.decision, 'deny');

    // 6. routing-stats 与 models 支持 >50 批量计数（前序 Args 4 条 + 内联脚本 2 条轻量改写，排除 pro + 本次 150 = 156）
    const saved = estimateLightweightRouteSavedUsd('helium', { source: 'run_workflow', count: 150 });
    assert.ok(saved > 0);
    const rec = recordLightweightRoute({ family: 'helium', tool: 'runWorkflow', count: 150, estimatedSavedUsd: saved }, { dataDir: env.dataDir });
    assert.equal(rec.byTool.runWorkflow, 156);

    // 7. 扫描器校验
    const scanned = scanWorkflowScript(inlineCode);
    assert.equal(scanned.agentCalls.length, 3);

    // 8. 活跃工程编排蓝图写锁禁止顶层主规划者借 run_workflow 绕过
    mkdirSync(join(env.workspaceDir, '.tiangong'), { recursive: true });
    writeFileSync(
      join(env.workspaceDir, '.tiangong', 'swarm-blueprint.json'),
      JSON.stringify({
        version: 3,
        acceptanceVersion: 1,
        id: 'bp-wf-lock-test',
        projectTitle: '测试工程',
        workspaceRoot: env.workspaceDir,
        kind: 'engineering',
        status: 'executing',
        activeConversationId: basePayload.conversationId,
        orchestration: 'swarm',
        runtime: { coordinatorWriteLocked: true, previousRoots: [] },
        phases: []
      }, null, 2),
      'utf8'
    );
    const resLocked = handlePreToolUse(
      {
        ...basePayload,
        toolCall: {
          name: 'run_workflow',
          args: { Description: 'Bypass write lock', Script: 'await agent("x", schema={"type":"string"}, model="Gemini Helium (XHigh)")' }
        }
      },
      ctx
    );
    assert.equal(resLocked.decision, 'deny');
    assert.match(resLocked.reason, /写锁/);
  } finally {
    env.cleanup();
  }
});

test('工作流子会话 Hook 防误判与父会话 Stop 审查/实机验证覆盖', () => {
  const env = makeTempEnv();
  try {
    const rootId = '12121212-1212-4121-8121-121212121212';
    const wfId = '34343434-3434-4343-8343-343434343434';
    const nowIso = new Date().toISOString();

    createSummaryDb(env.appDataDir, [
      { conversationId: rootId, title: '主会话', stepCount: 20, lastModifiedTime: nowIso },
      {
        conversationId: wfId,
        agentName: 'self',
        parentConversationId: '',
        nestingDepth: 0,
        stepCount: 4,
        lastModifiedTime: nowIso,
        rawSummary: buildWorkflowRawSummary({ parentId: rootId, stepIndex: 10, role: 'EditChunk' })
      }
    ]);

    // 1. memory-delivery resolveSessionIdentity：即使 payload.rootConversationId === conversationId，也能通过 hierarchy 识别为子会话
    const identity = resolveSessionIdentity(
      { conversationId: wfId, rootConversationId: wfId },
      () => getConversationHierarchy(wfId, { appDataDir: env.appDataDir })
    );
    assert.equal(identity.isSubsession, true);
    assert.equal(identity.rootConversationId, rootId);

    // 2. on-demand-inject 通道 F（CodeGraph）：对工作流子代理跳过注入
    mkdirSync(join(env.workspaceDir, '.codegraph'), { recursive: true });
    writeFileSync(join(env.workspaceDir, '.codegraph', 'codegraph.db'), 'SQLite format 3\0stub', 'utf8');
    const settings = cloneDefaults();
    const inj = evaluateOnDemandConfigInject(
      { conversationId: wfId, workspaceRoot: env.workspaceDir, workspacePaths: [env.workspaceDir], lastUserInput: '请翻译文件' },
      { settings, dataDir: env.dataDir, appDataDir: env.appDataDir, now: Date.now() },
      { getHierarchy: () => getConversationHierarchy(wfId, { appDataDir: env.appDataDir }) }
    );
    const hasCg = (inj?.injectSteps || []).some((s) => String(s?.systemMessage?.systemMessage || '').includes('CodeGraph'));
    assert.equal(hasCg, false);

    // 3. daily-review-guard：不把 run_workflow 误认作独立盲审完成凭证
    const reviewAnalysis = analyzeCurrentTurnDailyReview([
      { step_index: 1, type: 'USER_INPUT', created_at: nowIso, content: '请修改多个文件' },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        tool_calls: [
          { name: 'edit_file', args: { Path: 'src/a.js', Target: 'a', Replacement: 'a1\n'.repeat(30) } },
          { name: 'edit_file', args: { Path: 'src/b.js', Target: 'b', Replacement: 'b1\n'.repeat(30) } },
          { name: 'edit_file', args: { Path: 'src/c.js', Target: 'c', Replacement: 'c1\n'.repeat(30) } }
        ]
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        tool_calls: [
          { name: 'run_workflow', args: { Description: 'Code review workflow', Script: 'await agent("review")' } }
        ]
      }
    ]);
    assert.equal(reviewAnalysis.needsReview, true);
    assert.equal(reviewAnalysis.reasonCode, 'no_review_after_write');

    // 4. 父会话 Stop 门禁：工作流子代理在各自转录中修改业务源码时，被 daily-review-guard 与 live-verification-guard 捕获
    createConvDb(env.appDataDir, rootId, {
      steps: [
        {
          idx: 10,
          stepType: 132,
          status: 3,
          payload: buildWorkflowStepPayload({
            toolName: 'run_workflow',
            agents: [{ conversationId: wfId, role: 'EditChunk', typeName: 'self' }]
          })
        }
      ]
    });
    const rootLogs = join(env.appDataDir, 'brain', rootId, '.system_generated', 'logs');
    const wfLogs = join(env.appDataDir, 'brain', wfId, '.system_generated', 'logs');
    mkdirSync(rootLogs, { recursive: true });
    mkdirSync(wfLogs, { recursive: true });
    const turnStartIso = new Date(Date.now() - 5000).toISOString();
    const editIso = new Date(Date.now() - 2000).toISOString();
    writeFileSync(
      join(rootLogs, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: turnStartIso, content: '批量改三个业务模块' }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          created_at: editIso,
          tool_calls: [{ name: 'run_workflow', args: { Description: 'Patch 3 modules', Script: 'await agent("edit", model="Gemini Helium (XHigh)")' } }]
        })
      ].join('\n') + '\n',
      'utf8'
    );
    writeFileSync(
      join(wfLogs, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: editIso,
        tool_calls: [
          { name: 'edit_file', args: { Path: 'src/mod1.js', Target: 'a', Replacement: 'a2\n'.repeat(25) } },
          { name: 'edit_file', args: { Path: 'src/mod2.js', Target: 'b', Replacement: 'b2\n'.repeat(25) } },
          { name: 'edit_file', args: { Path: 'src/mod3.js', Target: 'c', Replacement: 'c2\n'.repeat(25) } }
        ]
      }) + '\n',
      'utf8'
    );

    const stopPayload = {
      conversationId: rootId,
      rootConversationId: rootId,
      workspaceRoot: env.workspaceDir,
      workspacePaths: [env.workspaceDir],
      lastUserInput: '批量改三个业务模块',
      transcriptPath: join(rootLogs, 'transcript.jsonl')
    };
    const stopCtx = { settings, dataDir: env.dataDir, appDataDir: env.appDataDir, now: Date.now() };
    const getHierarchy = () => getConversationHierarchy(rootId, { appDataDir: env.appDataDir });

    const dailyStopRes = evaluateDailyReviewStopGate(stopPayload, stopCtx, { getHierarchy });
    assert.equal(dailyStopRes?.decision, 'continue');
    assert.match(String(dailyStopRes?.reason || ''), /审查/);

    const liveStopRes = evaluateLiveVerificationStopGate(stopPayload, stopCtx, { getHierarchy });
    assert.equal(liveStopRes?.decision, 'continue');
    assert.match(String(liveStopRes?.reason || ''), /实机|验证/);
  } finally {
    env.cleanup();
  }
});

test('盲审回归（专家 A/B）：Python 注释剥离防绕过、尾随逗号+注释语法安全、相对路径脚本、工作流后合法盲审放行、骨架行与错态合成与裁剪保护', () => {
  const env = makeTempEnv('tg-wf-audit-reg-');
  try {
    const settings = cloneDefaults();
    settings.modules.quotaGuard.modelRouting.overrideSubagentFlash = true;
    settings.modules.quotaGuard.modelRouting.researchSubagentModel = 'gemini-helium-xhigh';
    saveSettings(settings, { dataDir: env.dataDir });

    const basePayload = {
      conversationId: '99999999-9999-4999-8999-999999999999',
      workspaceRoot: env.workspaceDir,
      workspacePaths: [env.workspaceDir],
      lastUserInput: '执行边界回归测试'
    };
    const ctx = { settings, dataDir: env.dataDir, appDataDir: env.appDataDir, now: Date.now() };

    // B-1 [Critical]: 参数行尾 # 注释严禁绕过 3P / 安全围栏 / 模型接管，且支持 call_tool 字典参数
    const r3pComment = handlePreToolUse({
      ...basePayload,
      toolCall: {
        name: 'run_workflow',
        args: { Description: '3P comment bypass', Script: 'await agent(\n  prompt="x",\n  model="claude-opus-5-5"  # 3p\n)' }
      }
    }, ctx);
    assert.equal(r3pComment.decision, 'deny');
    assert.match(r3pComment.reason, /3P/);

    const rFenceComment = handlePreToolUse({
      ...basePayload,
      toolCall: {
        name: 'run_workflow',
        args: { Description: 'Fence comment', Script: 'await call_tool(\n  "run_command",\n  CommandLine="rm -rf /"  # cleanup\n)' }
      }
    }, ctx);
    assert.equal(rFenceComment.decision, 'deny');

    const rFenceDict = handlePreToolUse({
      ...basePayload,
      toolCall: {
        name: 'run_workflow',
        args: { Description: 'Fence dict', Script: 'await call_tool("run_command", {"CommandLine": "rm -rf /"})' }
      }
    }, ctx);
    assert.equal(rFenceDict.decision, 'deny');

    // 第 2 轮盲审回归：Windows \\n 路径单遍反转义不破坏安全围栏；长空白 3P 默认值拦截；非 model 默认值字符串不误报 args.get('model')
    const rWinEnv = handlePreToolUse({
      ...basePayload,
      toolCall: {
        name: 'run_workflow',
        args: { Description: 'Win backslash-n env', Script: 'await call_tool("run_command", CommandLine="cat D:\\\\app\\\\new\\\\.env")' }
      }
    }, ctx);
    assert.equal(rWinEnv.decision, 'deny');

    const rLong3pDefault = handlePreToolUse({
      ...basePayload,
      toolCall: {
        name: 'run_workflow',
        args: {
          Description: 'Long whitespace 3P default',
          Script: 'm = args.get("model",                                         "claude-opus-4-6")\nawait agent("x", model=m)'
        }
      }
    }, ctx);
    assert.equal(rLong3pDefault.decision, 'deny');
    assert.match(rLong3pDefault.reason, /3P/);

    const statsBeforeDescArgs = readRoutingStats({ dataDir: env.dataDir }).byTool.runWorkflow;
    const rDescFakeArgs = handlePreToolUse({
      ...basePayload,
      toolCall: {
        name: 'run_workflow',
        args: {
          Description: 'Non-model args.get default text',
          Script: 'desc = args.get("description", "example: args.get(\'model\')")\nawait agent(desc, model="pro")',
          Args: {}
        }
      }
    }, ctx);
    assert.equal(rDescFakeArgs.overwrite, undefined);
    assert.equal(readRoutingStats({ dataDir: env.dataDir }).byTool.runWorkflow, statsBeforeDescArgs);

    // B-2 [Major]: 尾随逗号 + # 注释内联改写不得产生双逗号 SyntaxError
    const rTrailingComment = handlePreToolUse({
      ...basePayload,
      toolCall: {
        name: 'run_workflow',
        args: {
          Description: 'Trailing comma comment',
          Script: 'await agent(\n  prompt="do task",  # trailing comment\n)'
        }
      }
    }, ctx);
    assert.equal(rTrailingComment.decision, 'allow');
    assert.ok(rTrailingComment.overwrite?.Script?.includes('model="Gemini Helium (XHigh)"'));
    assert.ok(!rTrailingComment.overwrite.Script.includes('\n, model='), `不应产生双逗号: ${rTrailingComment.overwrite.Script}`);

    // B-7 [Minor]: 注释中的 args.get("model") 不得误注入 Args.model 或虚增分流统计
    const statsBeforePro = readRoutingStats({ dataDir: env.dataDir }).byTool.runWorkflow;
    const rCommentArgs = handlePreToolUse({
      ...basePayload,
      toolCall: {
        name: 'run_workflow',
        args: {
          Description: 'Commented args.get with pro',
          Script: '# old: m = args.get("model", "flash")\nawait agent("audit", model="pro")',
          Args: {}
        }
      }
    }, ctx);
    assert.equal(rCommentArgs.overwrite, undefined);
    assert.equal(readRoutingStats({ dataDir: env.dataDir }).byTool.runWorkflow, statsBeforePro);

    // B-8 [Minor]: 相对路径 ScriptPath 按 workspaceRoot 解析并触发外部脚本硬编码拦截
    mkdirSync(join(env.workspaceDir, 'scripts'), { recursive: true });
    writeFileSync(join(env.workspaceDir, 'scripts', 'rel_bad.py'), 'await agent("a", model="flash"  # fast\n)\n', 'utf8');
    const rRel = handlePreToolUse({
      ...basePayload,
      toolCall: { name: 'run_workflow', args: { Description: 'Rel path', ScriptPath: 'scripts/rel_bad.py' } }
    }, ctx);
    assert.equal(rRel.decision, 'deny');
    assert.match(rRel.reason, /L1/);

    // 显式 Args.model="pro" 原样保留；research 蓝图不触发写锁
    const argsGoodScript = join(env.workspaceDir, 'scripts', 'args_good.py');
    writeFileSync(argsGoodScript, 'm = args.get("model")\nawait agent("ok", model=m)\n', 'utf8');
    const rProKeep = handlePreToolUse({
      ...basePayload,
      toolCall: { name: 'run_workflow', args: { Description: 'Keep pro', ScriptPath: argsGoodScript, Args: { model: 'pro' } } }
    }, ctx);
    assert.equal(rProKeep.overwrite, undefined);

    mkdirSync(join(env.workspaceDir, '.tiangong'), { recursive: true });
    writeFileSync(
      join(env.workspaceDir, '.tiangong', 'swarm-blueprint.json'),
      JSON.stringify({
        version: 3, acceptanceVersion: 1, id: 'bp-res', projectTitle: 'Research',
        workspaceRoot: env.workspaceDir, kind: 'research', status: 'executing',
        activeConversationId: basePayload.conversationId, orchestration: 'swarm', phases: []
      }),
      'utf8'
    );
    const rResBp = handlePreToolUse({
      ...basePayload,
      toolCall: { name: 'run_workflow', args: { Description: 'Research bp allow', Script: 'await agent("ok", model="Gemini Helium (XHigh)")' } }
    }, ctx);
    assert.notEqual(rResBp.decision, 'deny');

    // A-6 [Minor]: decodeWorkflowStepAgents 严格要求工具名为 run_workflow（拒绝空工具名）
    assert.equal(
      decodeWorkflowStepAgents(buildWorkflowStepPayload({
        toolName: '',
        agents: [{ conversationId: '11111111-2222-4333-8444-555555555555', role: 'Anon', typeName: 'self' }]
      })).length,
      0
    );

    // A-2 [Major] & A-3 [Major]: 错态/取消未落盘步骤合成 IDLE（非 RUNNING）；骨架行仍回退 trajectory_metadata_blob
    const root2 = '10101010-1010-4010-8010-101010101010';
    const wfFailed = '20202020-2020-4020-8020-202020202020';
    const wfSkeleton = '30303030-3030-4030-8030-303030303030';
    const wfPending = '40404040-4040-4040-8040-404040404040';
    const nowIso = new Date().toISOString();
    createSummaryDb(env.appDataDir, [
      { conversationId: root2, title: '主会话2', stepCount: 30, lastModifiedTime: nowIso },
      // 骨架行：已插表但 parent_conversation_id="" 且 raw_summary=null
      { conversationId: wfSkeleton, agentName: '', parentConversationId: '', nestingDepth: 0, stepCount: 2, lastModifiedTime: nowIso, rawSummary: null },
      {
        conversationId: wfPending,
        agentName: 'self',
        parentConversationId: '',
        nestingDepth: 0,
        stepCount: 0,
        status: 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedTime: nowIso,
        rawSummary: buildWorkflowRawSummary({ parentId: root2, stepIndex: 25, role: 'PendingPart' })
      }
    ]);
    createConvDb(env.appDataDir, root2, {
      gens: [{ modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 5000, cacheReadTokens: 10000, outputTokens: 200 }],
      steps: [
        {
          idx: 25,
          stepType: 132,
          status: 4, // ERROR 态，不得合成 RUNNING 死锁接力
          payload: buildWorkflowStepPayload({
            toolName: 'run_workflow',
            agents: [
              { conversationId: wfFailed, role: 'FailedPart', typeName: 'self' },
              { conversationId: wfPending, role: 'PendingPart', typeName: 'self' }
            ]
          })
        }
      ]
    });
    createConvDb(env.appDataDir, wfSkeleton, {
      metaBlob: buildWorkflowMetadataBlob({ parentId: root2, stepIndex: 26, role: 'SkeletonPart' })
    });
    const fam2 = readConversationFamilySummaries(root2, { appDataDir: env.appDataDir });
    const failedRow = fam2.find((r) => r.conversationId === wfFailed);
    assert.ok(failedRow);
    assert.equal(failedRow.isRunning, false, '报错未落盘步骤严禁合成 isRunning=true');
    const skelH = getConversationHierarchy(wfSkeleton, { appDataDir: env.appDataDir });
    assert.equal(skelH.self.isChild, true);
    assert.equal(skelH.self.isWorkflowAgent, true);
    assert.equal(skelH.self.parentConversationId, root2);
    // 第 2 轮盲审回归：readConversationFamilySummaries(maxDescendantDepth: 0) 从骨架行向上回溯必须找到父会话 root2
    const skelAncestors = readConversationFamilySummaries(wfSkeleton, { appDataDir: env.appDataDir, maxDescendantDepth: 0 });
    assert.ok(skelAncestors.some((r) => r.conversationId === root2), '骨架行向上回溯必须能找到顶层父会话');

    // A-5 [Major] & A-8 [Minor]: 失败 run_workflow(>10 步前) 不抢后续批次，全未启动批次不标 completed
    const root2Logs = join(env.appDataDir, 'brain', root2, '.system_generated', 'logs');
    mkdirSync(root2Logs, { recursive: true });
    writeFileSync(
      join(root2Logs, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: nowIso,
        tool_calls: [{ name: 'run_workflow', args: { Description: 'Earlier failed wf' } }]
      }) + '\n',
      'utf8'
    );
    const fleet2 = readSessionFleet(root2, { dataDir: env.dataDir, appDataDir: env.appDataDir, forceRefresh: true });
    const batchTask25 = fleet2.tasks.find((t) => t.workflowStepIndex === 25);
    assert.ok(batchTask25);
    assert.notEqual(batchTask25.title, 'Earlier failed wf', '超过 10 步距离的前序失败委托不得抢占后续批次');
    assert.equal(batchTask25.status, 'pending');
    assert.match(batchTask25.detail || '', /待启动/);

    // B-3 [Major] & B-6 [Minor]: 工作流同秒写入后补做独立 research 盲审应被识别通过
    const root3 = '50505050-5050-4050-8050-505050505050';
    const wfWrite = '60606060-6060-4060-8060-606060606060';
    const revSub = '70707070-7070-4070-8070-707070707070';
    const baseSecMs = Math.floor(Date.now() / 1000) * 1000;
    const tUser = new Date(baseSecMs + 800).toISOString();
    const tWfTrunc = new Date(baseSecMs).toISOString(); // 同秒整秒截断
    const tRev = new Date(baseSecMs + 3000).toISOString();
    createConvDb(env.appDataDir, root3, {
      steps: [{
        idx: 10, stepType: 132, status: 3,
        payload: buildWorkflowStepPayload({ toolName: 'run_workflow', agents: [{ conversationId: wfWrite, role: 'Coder', typeName: 'self' }] })
      }]
    });
    const r3Logs = join(env.appDataDir, 'brain', root3, '.system_generated', 'logs');
    const wfWLogs = join(env.appDataDir, 'brain', wfWrite, '.system_generated', 'logs');
    const revLogs = join(env.appDataDir, 'brain', revSub, '.system_generated', 'logs');
    mkdirSync(r3Logs, { recursive: true });
    mkdirSync(wfWLogs, { recursive: true });
    mkdirSync(revLogs, { recursive: true });
    writeFileSync(join(r3Logs, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: tUser, content: '经工作流修改并独立审查' }),
      JSON.stringify({ step_index: 9, type: 'PLANNER_RESPONSE', created_at: tUser, tool_calls: [{ name: 'run_workflow', args: { Description: 'Edit 3 files', Script: 'await agent("edit", model="Gemini Helium (XHigh)")' } }] }),
      JSON.stringify({ step_index: 15, type: 'PLANNER_RESPONSE', created_at: tRev, tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Code Reviewer', Prompt: '盲审本次改动 src/m1.js src/m2.js src/m3.js' } }] }),
      JSON.stringify({ step_index: 16, type: 'GENERIC', created_at: tRev, content: `Created the following subagent:\n{"conversationId":"${revSub}"}` }),
      JSON.stringify({ step_index: 17, type: 'SYSTEM_MESSAGE', created_at: new Date(baseSecMs + 5000).toISOString(), content: `[Message] sender=${revSub} content=已完成审查：0 Critical / 0 Major / 0 Minor` })
    ].join('\n') + '\n', 'utf8');
    writeFileSync(join(wfWLogs, 'transcript.jsonl'), JSON.stringify({
      step_index: 1, type: 'PLANNER_RESPONSE', created_at: tWfTrunc,
      tool_calls: [
        { name: 'edit_file', args: { Path: 'src/m1.js', Target: 'a', Replacement: 'b\n'.repeat(25) } },
        { name: 'edit_file', args: { Path: 'src/m2.js', Target: 'a', Replacement: 'b\n'.repeat(25) } },
        { name: 'edit_file', args: { Path: 'src/m3.js', Target: 'a', Replacement: 'b\n'.repeat(25) } }
      ]
    }) + '\n', 'utf8');
    writeFileSync(join(revLogs, 'transcript.jsonl'), JSON.stringify({
      step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date(baseSecMs + 4000).toISOString(),
      tool_calls: [
        { name: 'read_file', args: { Path: 'src/m1.js' } },
        { name: 'read_file', args: { Path: 'src/m2.js' } },
        { name: 'read_file', args: { Path: 'src/m3.js' } }
      ]
    }) + '\n', 'utf8');
    const reviewEntries = readFileSync(join(r3Logs, 'transcript.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const afterReviewAnalysis = analyzeCurrentTurnDailyReview(reviewEntries, {
      brainConvDir: join(env.appDataDir, 'brain', root3)
    });
    assert.equal(afterReviewAnalysis.hasSubstantiveWrite, true, '同秒整秒截断的工作流写入应被完整计入');
    assert.equal(afterReviewAnalysis.needsReview, false, '工作流写入后补做独立 research 盲审应判通过而非误废');

    // 第 2 轮盲审回归：同轮 wf1(step 5) -> 独立审查(step 7) -> wf2(step 8, 步距<=10, 同秒截断) 必须匹配到 wf2 触发审后再审
    const root4 = '80808080-8080-4080-8080-808080808080';
    const wfAfterRev = '81818181-8181-4181-8181-818181818181';
    const revSub4 = '82828282-8282-4282-8282-828282828282';
    createConvDb(env.appDataDir, root4, {
      steps: [{
        idx: 10, stepType: 132, status: 3,
        payload: buildWorkflowStepPayload({ toolName: 'run_workflow', agents: [{ conversationId: wfAfterRev, role: 'PostRevCoder', typeName: 'self' }] })
      }]
    });
    const r4Logs = join(env.appDataDir, 'brain', root4, '.system_generated', 'logs');
    const wf4Logs = join(env.appDataDir, 'brain', wfAfterRev, '.system_generated', 'logs');
    const rev4Logs = join(env.appDataDir, 'brain', revSub4, '.system_generated', 'logs');
    mkdirSync(r4Logs, { recursive: true });
    mkdirSync(wf4Logs, { recursive: true });
    mkdirSync(rev4Logs, { recursive: true });
    const tSameSec = new Date(baseSecMs).toISOString();
    writeFileSync(join(r4Logs, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', created_at: tSameSec, content: '审后再用工作流改文件' }),
      JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', created_at: tSameSec, tool_calls: [{ name: 'run_workflow', args: { Description: 'Wf1' } }] }),
      JSON.stringify({ step_index: 7, type: 'PLANNER_RESPONSE', created_at: new Date(baseSecMs + 100).toISOString(), tool_calls: [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Code Reviewer', Prompt: '盲审 src/m1.js src/m2.js src/m3.js' } }] }),
      JSON.stringify({ step_index: 7, type: 'GENERIC', created_at: new Date(baseSecMs + 100).toISOString(), content: `Created the following subagent:\n{"conversationId":"${revSub4}"}` }),
      JSON.stringify({ step_index: 7, type: 'SYSTEM_MESSAGE', created_at: new Date(baseSecMs + 150).toISOString(), content: `[Message] sender=${revSub4} content=已完成审查：0 Critical / 0 Major / 0 Minor` }),
      JSON.stringify({ step_index: 8, type: 'PLANNER_RESPONSE', created_at: tSameSec, tool_calls: [{ name: 'run_workflow', args: { Description: 'Wf2 after review' } }] })
    ].join('\n') + '\n', 'utf8');
    writeFileSync(join(wf4Logs, 'transcript.jsonl'), JSON.stringify({
      step_index: 1, type: 'PLANNER_RESPONSE', created_at: tSameSec,
      tool_calls: [
        { name: 'edit_file', args: { Path: 'src/m1.js', Target: 'a', Replacement: 'c\n'.repeat(30) } },
        { name: 'edit_file', args: { Path: 'src/m2.js', Target: 'a', Replacement: 'c\n'.repeat(30) } },
        { name: 'edit_file', args: { Path: 'src/m3.js', Target: 'a', Replacement: 'c\n'.repeat(30) } }
      ]
    }) + '\n', 'utf8');
    writeFileSync(join(rev4Logs, 'transcript.jsonl'), JSON.stringify({
      step_index: 1, type: 'PLANNER_RESPONSE', created_at: new Date(baseSecMs + 120).toISOString(),
      tool_calls: [
        { name: 'read_file', args: { Path: 'src/m1.js' } },
        { name: 'read_file', args: { Path: 'src/m2.js' } },
        { name: 'read_file', args: { Path: 'src/m3.js' } }
      ]
    }) + '\n', 'utf8');
    const r4Entries = readFileSync(join(r4Logs, 'transcript.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const r4Analysis = analyzeCurrentTurnDailyReview(r4Entries, {
      brainConvDir: join(env.appDataDir, 'brain', root4)
    });
    assert.equal(r4Analysis.needsReview, true, '审后通过 run_workflow #2 修改已审文件不得被误归到审前 run_workflow #1');

    // A-4 [Major]: 账本裁剪至少保护 75% 非工作流主会话，绝不用更旧的工作流挤出更新的主会话
    const nowMs = Date.now();
    const ledgerEnv = makeTempEnv('tg-wf-evict-');
    try {
      const sumRows = [];
      for (let i = 0; i < 9; i += 1) {
        const cid = `aaaa0000-0000-4000-8000-00000000000${i}`;
        const ts = new Date(nowMs - i * 1000).toISOString();
        sumRows.push({ conversationId: cid, title: `Main ${i}`, stepCount: 5, lastModifiedTime: ts });
        createConvDb(ledgerEnv.appDataDir, cid, { gens: [{ modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 1000, cacheReadTokens: 1000, outputTokens: 100 }] });
      }
      const oldTsMs = nowMs - 12 * 3600_000;
      const oldTs = new Date(oldTsMs).toISOString();
      const oldDate = new Date(oldTsMs);
      for (let j = 0; j < 2; j += 1) {
        const wcid = `bbbb0000-0000-4000-8000-00000000000${j}`;
        sumRows.push({
          conversationId: wcid, agentName: 'self', parentConversationId: '', nestingDepth: 0, stepCount: 2,
          lastModifiedTime: oldTs,
          rawSummary: buildWorkflowRawSummary({ parentId: 'aaaa0000-0000-4000-8000-000000000000', stepIndex: 3, role: `OldWf${j}` })
        });
        createConvDb(ledgerEnv.appDataDir, wcid, { gens: [{ modelName: 'Gemini Helium (XHigh)', inputTokens: 500, cacheReadTokens: 500, outputTokens: 50 }] });
        utimesSync(join(ledgerEnv.appDataDir, 'conversations', `${wcid}.db`), oldDate, oldDate);
      }
      createSummaryDb(ledgerEnv.appDataDir, sumRows);
      scanContextLedgerOnce({
        dataDir: ledgerEnv.dataDir,
        appDataDir: ledgerEnv.appDataDir,
        now: nowMs,
        maxScanFiles: 20,
        maxStoredConversations: 10
      });
      const ledgerState = JSON.parse(readFileSync(getContextLedgerPath(ledgerEnv.dataDir), 'utf8'));
      const keptIds = Object.keys(ledgerState.conversations || {});
      assert.equal(keptIds.length, 10);
      for (let i = 0; i < 9; i += 1) {
        assert.ok(keptIds.includes(`aaaa0000-0000-4000-8000-00000000000${i}`), `较新主会话 Main ${i} 不得被旧工作流挤出`);
      }
      scanCacheTelemetryOnce({ dataDir: ledgerEnv.dataDir, appDataDir: ledgerEnv.appDataDir, now: nowMs, maxScanFiles: 20 });
      const cacheStats = JSON.parse(readFileSync(getCacheStatsPath(ledgerEnv.dataDir), 'utf8'));
      assert.equal(cacheStats.conversations['bbbb0000-0000-4000-8000-000000000000']?.isWorkflowAgent, true);
    } finally {
      ledgerEnv.cleanup();
    }
  } finally {
    env.cleanup();
  }
});
