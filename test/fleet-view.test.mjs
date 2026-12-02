import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readSessionFleet } from '../src/core/fleet-view.mjs';
import { markStateKey } from '../src/core/state.mjs';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './helpers/protobuf-fixture.mjs';

function createSummaryDb(appRoot, rows) {
  mkdirSync(appRoot, { recursive: true });
  const dbPath = join(appRoot, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      step_count INTEGER,
      last_modified_time TEXT,
      workspace_uris TEXT,
      status TEXT,
      source TEXT,
      project_id TEXT,
      agent_name TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER,
      not_fully_idle INTEGER,
      killed INTEGER,
      last_user_input_time TEXT,
      last_user_input_step_index INTEGER,
      group_id TEXT
    );
  `);
  const stmt = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time,
      workspace_uris, status, source, project_id, agent_name,
      parent_conversation_id, nesting_depth, not_fully_idle, killed,
      last_user_input_time, last_user_input_step_index, group_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    stmt.run(
      r.conversation_id,
      r.title ?? '',
      r.preview ?? '',
      r.step_count ?? 0,
      r.last_modified_time ?? '2026-12-01 12:00:00',
      r.workspace_uris ?? 'file:///D:/Demo',
      r.status ?? 'CASCADE_RUN_STATUS_IDLE',
      r.source ?? '',
      r.project_id ?? 'proj-1',
      r.agent_name ?? '',
      r.parent_conversation_id ?? '',
      r.nesting_depth ?? 0,
      r.not_fully_idle ? 1 : 0,
      r.killed ? 1 : 0,
      r.last_user_input_time ?? '',
      r.last_user_input_step_index ?? null,
      r.group_id ?? ''
    );
  }
  db.close();
}

function createMemberDb(appRoot, convId, { generations = [], steps = [] } = {}) {
  const convDir = join(appRoot, 'conversations');
  mkdirSync(convDir, { recursive: true });
  const db = new DatabaseSync(join(convDir, `${convId}.db`));
  db.exec(`
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER,
      status INTEGER,
      has_subtrajectory INTEGER,
      metadata BLOB
    );
  `);
  const genStmt = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)');
  for (const g of generations) {
    genStmt.run(g.idx, buildGenMetadataBlob(g));
  }
  const stepStmt = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)');
  for (const s of steps) {
    stepStmt.run(
      s.idx,
      s.stepType ?? 15,
      s.status ?? 3,
      s.hasSubtrajectory ? 1 : 0,
      buildStepMetadataBlob(s.timings)
    );
  }
  db.close();
}

function writeTranscript(appRoot, convId, lines) {
  const logDir = join(appRoot, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logDir, { recursive: true });
  const text = lines.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('\n') + '\n';
  writeFileSync(join(logDir, 'transcript.jsonl'), text, 'utf8');
}

test('fleet-view: 三层家族树从任意节点锚定、plan.json 与跨 Agent 通信及泳道聚合', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-fleet-data-'));
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-fleet-app-'));
  const now = Date.UTC(2026, 11, 1, 14, 30, 0);

  try {
    createSummaryDb(appRoot, [
      {
        conversation_id: 'root-conv',
        title: '上下文洞察主控会话',
        step_count: 4,
        last_modified_time: '2026-12-01T14:25:00Z',
        status: 'CASCADE_RUN_STATUS_IDLE',
        agent_name: '',
        parent_conversation_id: '',
        nesting_depth: 0
      },
      {
        conversation_id: 'worker-conv',
        title: 'Fleet 聚合开发',
        step_count: 3,
        last_modified_time: '2026-12-01T14:28:00Z',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        agent_name: 'wave1-fleet',
        parent_conversation_id: 'root-conv',
        nesting_depth: 1,
        not_fully_idle: 1
      },
      {
        conversation_id: 'monitor-conv',
        title: '看门狗',
        step_count: 2,
        last_modified_time: '2026-12-01T14:24:00Z',
        status: 'CASCADE_RUN_STATUS_IDLE',
        agent_name: 'monitor',
        parent_conversation_id: 'root-conv',
        nesting_depth: 1
      },
      {
        conversation_id: 'research-conv',
        title: '代码结构检索',
        step_count: 2,
        last_modified_time: '2026-12-01T14:22:00Z',
        status: 'CASCADE_RUN_STATUS_IDLE',
        agent_name: 'research',
        parent_conversation_id: 'root-conv',
        nesting_depth: 1
      },
      {
        conversation_id: 'helper-conv',
        title: 'Protobuf 辅助解析',
        step_count: 2,
        last_modified_time: '2026-12-01T14:26:00Z',
        status: 'CASCADE_RUN_STATUS_IDLE',
        agent_name: 'parser-helper',
        parent_conversation_id: 'worker-conv',
        nesting_depth: 2,
        killed: 1
      },
      {
        conversation_id: 'custom-sub-conv',
        title: '数据库迁移检查',
        step_count: 1,
        last_modified_time: '2026-12-01T14:27:00Z',
        status: 'CASCADE_RUN_STATUS_IDLE',
        agent_name: 'db-migrator',
        parent_conversation_id: 'worker-conv',
        nesting_depth: 2
      }
    ]);

    // 登记自定义子代理类型以校验不被误判为 Swarm worker
    markStateKey('worker-conv::customSubagents', { types: ['db-migrator'] }, { dataDir, now });

    const t0 = Date.UTC(2026, 11, 1, 14, 18, 0);
    createMemberDb(appRoot, 'root-conv', {
      generations: [
        {
          idx: 0,
          modelName: 'Gemini 4 Neon (XHigh)',
          inputTokens: 40000,
          cacheReadTokens: 0,
          outputTokens: 2000,
          contextUsedTokens: 40000,
          contextMaxTokens: 1000000,
          ttftMs: 420,
          streamingMs: 800,
          stepIndex: 1
        },
        {
          idx: 1,
          modelName: 'Gemini 4 Neon (XHigh)',
          inputTokens: 5000,
          cacheReadTokens: 45000,
          outputTokens: 3000,
          contextUsedTokens: 50000,
          contextMaxTokens: 1000000,
          ttftMs: 310,
          streamingMs: 650,
          stepIndex: 3
        }
      ],
      steps: [
        { idx: 0, stepType: 14, timings: { createdMs: t0, completedMs: t0 + 100 } },
        { idx: 1, stepType: 15, timings: { createdMs: t0 + 200, completedMs: t0 + 1420 } },
        { idx: 2, stepType: 14, timings: { createdMs: t0 + 30000, completedMs: t0 + 30100 } },
        { idx: 3, stepType: 15, timings: { createdMs: t0 + 30200, completedMs: t0 + 31200 } }
      ]
    });

    // worker-conv 包含一次同模型 2 分钟短间隔突发掉 0（100K 上下文，cacheRead=0）
    createMemberDb(appRoot, 'worker-conv', {
      generations: [
        {
          idx: 0,
          modelName: 'Gemini 4 Hydrogen (XHigh)',
          inputTokens: 20000,
          cacheReadTokens: 80000,
          outputTokens: 2000,
          contextUsedTokens: 100000,
          contextMaxTokens: 1000000,
          stepIndex: 1
        },
        {
          idx: 1,
          modelName: 'Gemini 4 Hydrogen (XHigh)',
          inputTokens: 110000,
          cacheReadTokens: 0,
          outputTokens: 3000,
          contextUsedTokens: 110000,
          contextMaxTokens: 1000000,
          stepIndex: 2
        }
      ],
      steps: [
        { idx: 0, stepType: 101, timings: { createdMs: t0 + 10000, completedMs: t0 + 10500 } },
        { idx: 1, stepType: 15, timings: { createdMs: t0 + 11000, completedMs: t0 + 16000 } },
        { idx: 2, stepType: 15, timings: { createdMs: t0 + 130000, completedMs: t0 + 138000 } }
      ]
    });

    createMemberDb(appRoot, 'helper-conv', {
      generations: [
        {
          idx: 0,
          modelName: 'Gemini 4 Hydrogen (Medium)',
          inputTokens: 10000,
          cacheReadTokens: 30000,
          outputTokens: 1000,
          contextUsedTokens: 40000,
          contextMaxTokens: 1000000,
          stepIndex: 1
        }
      ],
      steps: [
        { idx: 0, stepType: 101, timings: { createdMs: t0 + 20000, completedMs: t0 + 20200 } },
        { idx: 1, stepType: 15, timings: { createdMs: t0 + 21000, completedMs: t0 + 25000 } }
      ]
    });

    // 写入优先路径 .system_generated/swarm/plan.json
    const primaryPlanDir = join(appRoot, 'brain', 'root-conv', '.system_generated', 'swarm');
    mkdirSync(primaryPlanDir, { recursive: true });
    writeFileSync(
      join(primaryPlanDir, 'plan.json'),
      JSON.stringify({
        goal: { title: 'TianGong Insights', line: 'Implement fleet and bridge.' },
        tasks: {
          'wave1-fleet': 'Build fleet aggregator & RPC bridge',
          'parser-helper': 'Parse protobuf steps metadata'
        },
        threads: [
          {
            id: 't-fleet',
            title: 'Wave 1 编队引擎',
            goal: '完成多 Agent 树聚合与任务解析',
            tasks: ['wave1-fleet', 'parser-helper']
          }
        ]
      }),
      'utf8'
    );

    // 写入多成员 transcript.jsonl（含 Antigravity 转义字符串参数与常规对象参数）
    writeTranscript(appRoot, 'root-conv', [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T14:18:10Z',
        tool_calls: [
          {
            name: 'swarm',
            args: {
              action: '"add"',
              name: '"wave1-fleet"',
              model: '"gemini-4-hydrogen-xhigh"',
              brief: '"Implement fleet view"'
            }
          },
          {
            name: 'invoke_subagent',
            args: {
              TypeName: 'research',
              Role: '检索现有文件结构',
              Model: 'flash',
              Prompt: '查找 antigravity-db 导出接口'
            }
          }
        ]
      },
      {
        step_index: 3,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T14:21:00Z',
        tool_calls: [
          {
            name: 'post_message',
            args: { text: '@wave1-fleet 请汇总进度' }
          },
          {
            name: 'swarm',
            args: { action: 'kill', name: 'parser-helper' }
          }
        ]
      }
    ]);

    writeTranscript(appRoot, 'worker-conv', [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T14:19:00Z',
        tool_calls: [
          {
            name: 'swarm',
            args: { action: 'add', name: 'parser-helper', model: 'gemini-4-hydrogen-medium', brief: 'Decode step blob' }
          },
          {
            name: 'invoke_subagent',
            args: { TypeName: 'db-migrator', Role: 'Schema Check', Prompt: 'Check columns' }
          },
          {
            name: 'send_message',
            args: { conversationId: 'custom-sub-conv', message: '请补充 step_type 枚举核对' }
          }
        ]
      }
    ]);

    writeTranscript(appRoot, 'helper-conv', [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T14:20:00Z',
        tool_calls: [
          {
            name: 'post_message',
            args: { text: '@wave1-fleet [done] protobuf 解码确认完成' }
          }
        ]
      }
    ]);

    // 从任意节点（root / worker / helper / monitor / research）锚定应返回同一棵完整家族树
    for (const anchorId of ['root-conv', 'worker-conv', 'helper-conv', 'monitor-conv', 'research-conv']) {
      const fleet = readSessionFleet(anchorId, { dataDir, appDataDir: appRoot, now });
      assert.equal(fleet.found, true, `锚点 ${anchorId} 应找到家族树`);
      assert.equal(fleet.anchorConversationId, anchorId);
      assert.equal(fleet.rootConversationId, 'root-conv');
      assert.equal(fleet.hasSwarmPlan, true);
      assert.ok(fleet.swarmPlanPath.replace(/\\/g, '/').endsWith('.system_generated/swarm/plan.json'));
      assert.equal(fleet.members.length, 6, `锚点 ${anchorId} 应返回全部 6 个家族成员`);

      const selfNodes = fleet.members.filter((m) => m.isSelf);
      assert.equal(selfNodes.length, 1);
      assert.equal(selfNodes[0].conversationId, anchorId);

      const byId = new Map(fleet.members.map((m) => [m.conversationId, m]));
      assert.equal(byId.get('root-conv').kind, 'root');
      assert.equal(byId.get('root-conv').isRoot, true);
      assert.equal(byId.get('root-conv').depth, 0);
      assert.equal(byId.get('worker-conv').kind, 'swarm_worker');
      assert.equal(byId.get('worker-conv').depth, 1);
      assert.equal(byId.get('monitor-conv').kind, 'monitor');
      assert.equal(byId.get('research-conv').kind, 'subagent');
      assert.equal(byId.get('helper-conv').kind, 'swarm_worker');
      assert.equal(byId.get('helper-conv').depth, 2);
      assert.equal(byId.get('helper-conv').killed, true);
      assert.equal(byId.get('custom-sub-conv').kind, 'subagent', '已登记自定义子代理不得误判为 swarm_worker');
    }

    const fleet = readSessionFleet('helper-conv', { dataDir, appDataDir: appRoot, now });
    const byId = new Map(fleet.members.map((m) => [m.conversationId, m]));

    // 校验 DB 实时指标与意外掉缓存统计
    const rootNode = byId.get('root-conv');
    assert.equal(rootNode.model, 'gemini-4-neon-xhigh');
    assert.equal(rootNode.modelLabel, 'Gemini 4 Neon (XHigh)');
    assert.equal(rootNode.stepsCount, 4);
    assert.equal(rootNode.turnsCount, 2);
    assert.equal(rootNode.ctxTokens, 50000);
    assert.equal(rootNode.contextMaxTokens, 1000000);
    assert.equal(rootNode.contextFillPct, 5);
    assert.equal(rootNode.cacheHitRatePct, 50);
    assert.ok(rootNode.estimatedCostUsd > 0);
    assert.ok(rootNode.activeDurationMs > 0);

    const workerNode = byId.get('worker-conv');
    assert.equal(workerNode.unexpectedDrops, 1);
    assert.equal(workerNode.isRunning, true);
    assert.equal(workerNode.turnsCount, 2);

    // 校验汇总 metrics
    assert.equal(fleet.summary.totalMembers, 6);
    assert.equal(fleet.summary.runningCount, 1);
    assert.equal(fleet.summary.killedCount, 1);
    assert.equal(fleet.summary.idleCount, 4);
    assert.ok(fleet.summary.totalTokens > 0);
    assert.ok(fleet.summary.totalCostUsd > 0);
    assert.ok(typeof fleet.summary.avgCacheHitRatePct === 'number');

    // 校验 Swarm 任务板与普通子代理委派任务合并
    const taskById = new Map(fleet.tasks.map((t) => [t.id, t]));
    assert.equal(taskById.get('wave1-fleet').group, 'Wave 1 编队引擎');
    assert.equal(taskById.get('wave1-fleet').status, 'running');
    assert.equal(taskById.get('parser-helper').status, 'done', '发送过 [done] 的退役成员任务状态应收口为 done');
    assert.equal(taskById.get('subagent-research-conv').title, '检索现有文件结构');
    assert.equal(taskById.get('subagent-custom-sub-conv').title, 'Schema Check');

    // 校验跨 Agent 消息时间线按升序排列，且包含各协作事件类型
    assert.ok(fleet.messages.length >= 7);
    for (let i = 1; i < fleet.messages.length; i++) {
      assert.ok(fleet.messages[i].tsMs >= fleet.messages[i - 1].tsMs);
    }
    const msgKinds = new Set(fleet.messages.map((m) => m.kind));
    assert.ok(msgKinds.has('swarm_add'));
    assert.ok(msgKinds.has('swarm_post'));
    assert.ok(msgKinds.has('invoke_subagent'));
    assert.ok(msgKinds.has('send_message'));
    assert.ok(msgKinds.has('status'));

    // 校验 spawn 边与 message 汇总边
    const spawnEdges = fleet.edges.filter((e) => e.kind === 'spawn');
    assert.equal(spawnEdges.length, 5);
    const msgEdges = fleet.edges.filter((e) => e.kind === 'message');
    assert.ok(msgEdges.some((e) => e.fromId === 'root-conv' && e.toId === 'worker-conv' && e.count >= 1));
    assert.ok(msgEdges.some((e) => e.fromId === 'helper-conv' && e.toId === 'worker-conv' && e.count >= 1));
    assert.ok(msgEdges.some((e) => e.fromId === 'worker-conv' && e.toId === 'custom-sub-conv' && e.count >= 1));

    // 校验泳道时间跨度
    assert.equal(fleet.swimlanes.length, 6);
    for (const lane of fleet.swimlanes) {
      assert.ok(lane.endMs >= lane.startMs);
      assert.ok(['running', 'idle', 'killed'].includes(lane.status));
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(appRoot, { recursive: true, force: true });
  }
});

test('fleet-view: 兼容备用 brain/<root>/swarm/plan.json 数组格式与工作流委派任务', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-fleet-alt-data-'));
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-fleet-alt-app-'));
  const now = Date.UTC(2026, 11, 1, 15, 0, 0);

  try {
    createSummaryDb(appRoot, [
      {
        conversation_id: 'root-alt',
        title: '备用计划格式测试',
        step_count: 1,
        last_modified_time: '2026-12-01T15:00:00Z',
        status: 'CASCADE_RUN_STATUS_IDLE'
      },
      {
        conversation_id: 'worker-alt',
        agent_name: 'builder',
        parent_conversation_id: 'root-alt',
        status: 'CASCADE_RUN_STATUS_IDLE'
      }
    ]);

    const fallbackPlanDir = join(appRoot, 'brain', 'root-alt', 'swarm');
    mkdirSync(fallbackPlanDir, { recursive: true });
    writeFileSync(
      join(fallbackPlanDir, 'plan.json'),
      JSON.stringify({
        tasks: [
          {
            id: 't-1',
            title: '编译模块',
            status: 'in_progress',
            owner: 'builder',
            dependencies: ['t-0'],
            detail: '执行增量打包'
          }
        ],
        threads: [
          {
            id: 'g-build',
            title: '构建组',
            tasks: ['t-1']
          }
        ]
      }),
      'utf8'
    );

    writeTranscript(appRoot, 'root-alt', [
      {
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T15:00:00Z',
        tool_calls: [
          { name: 'run_workflow', args: { Description: '批量静态校验' } }
        ]
      }
    ]);

    const fleet = readSessionFleet('root-alt', { dataDir, appDataDir: appRoot, now });
    assert.equal(fleet.found, true);
    assert.equal(fleet.hasSwarmPlan, true);
    assert.ok(fleet.swarmPlanPath.replace(/\\/g, '/').endsWith('/brain/root-alt/swarm/plan.json'));

    const t1 = fleet.tasks.find((t) => t.id === 't-1');
    assert.ok(t1);
    assert.equal(t1.status, 'in_progress');
    assert.equal(t1.group, '构建组');
    assert.deepEqual(t1.dependencies, ['t-0']);
    assert.equal(t1.detail, '执行增量打包');

    const wfTask = fleet.tasks.find((t) => t.group === '工作流编排');
    assert.ok(wfTask);
    assert.equal(wfTask.title, '批量静态校验');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(appRoot, { recursive: true, force: true });
  }
});

test('fleet-view: 无子代理单会话降级、40 成员 IO 上限保护、超大日志与异常输入 Fail-Open', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-fleet-single-data-'));
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-fleet-single-app-'));
  const now = Date.UTC(2026, 11, 1, 16, 0, 0);

  try {
    // 1. 不存在会话与非法路径 ID
    const missing = readSessionFleet('non-existent-id', { dataDir, appDataDir: appRoot, now });
    assert.equal(missing.found, false);
    assert.equal(missing.members.length, 0);

    const traversal = readSessionFleet('../escape', { dataDir, appDataDir: appRoot, now });
    assert.equal(traversal.found, false);
    assert.equal(traversal.members.length, 0);

    // 2. 单会话无子代理降级
    createSummaryDb(appRoot, [
      {
        conversation_id: 'solo-conv',
        title: '单会话问答',
        step_count: 2,
        last_modified_time: '2026-12-01T16:00:00Z',
        status: 'CASCADE_RUN_STATUS_IDLE'
      }
    ]);
    createMemberDb(appRoot, 'solo-conv', {
      generations: [
        {
          idx: 0,
          modelName: 'Gemini 4 Hydrogen (Low)',
          inputTokens: 1200,
          cacheReadTokens: 4800,
          outputTokens: 300,
          contextUsedTokens: 6000,
          contextMaxTokens: 1000000,
          stepIndex: 1
        }
      ],
      steps: [
        { idx: 0, stepType: 14, timings: { createdMs: now - 5000, completedMs: now - 4900 } },
        { idx: 1, stepType: 15, timings: { createdMs: now - 4800, completedMs: now - 3000 } }
      ]
    });

    const solo = readSessionFleet('solo-conv', { dataDir, appDataDir: appRoot, now });
    assert.equal(solo.found, true);
    assert.equal(solo.hasSwarmPlan, false);
    assert.equal(solo.swarmPlanPath, '');
    assert.equal(solo.members.length, 1);
    assert.equal(solo.members[0].kind, 'root');
    assert.equal(solo.members[0].isSelf, true);
    assert.equal(solo.members[0].isRoot, true);
    assert.equal(solo.edges.length, 0);
    assert.equal(solo.tasks.length, 0);
    assert.equal(solo.messages.length, 0);
    assert.equal(solo.swimlanes.length, 1);
    assert.equal(solo.summary.totalMembers, 1);
    assert.equal(solo.summary.avgCacheHitRatePct, 80);

    // 3. 大家族（45 个成员）与超大 transcript（>600KB）首尾截断读取 + 300 条消息上限
    const bulkRows = [
      {
        conversation_id: 'bulk-root',
        title: '大规模编队',
        step_count: 1,
        last_modified_time: '2026-12-01T16:10:00Z'
      }
    ];
    for (let i = 1; i <= 45; i++) {
      bulkRows.push({
        conversation_id: `bulk-w-${i}`,
        agent_name: `worker-${i}`,
        parent_conversation_id: 'bulk-root',
        step_count: 1,
        last_modified_time: '2026-12-01T16:10:00Z'
      });
    }
    createSummaryDb(appRoot, bulkRows);

    const headSpawn = JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T16:01:00Z',
      tool_calls: [{ name: 'swarm', args: { action: 'add', name: 'worker-1' } }]
    });
    const fillerLines = Array.from({ length: 340 }, (_, idx) => JSON.stringify({
      step_index: idx + 2,
      type: 'PLANNER_RESPONSE',
      created_at: `2026-12-01T16:02:${String(idx % 60).padStart(2, '0')}Z`,
      thinking: 'x'.repeat(2000),
      tool_calls: [{ name: 'post_message', args: { text: `@worker-1 ping-${idx}` } }]
    }));
    const tailPost = JSON.stringify({
      step_index: 999,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T16:09:00Z',
      tool_calls: [{ name: 'post_message', args: { text: '@worker-45 tail-check' } }]
    });
    writeTranscript(appRoot, 'bulk-root', [headSpawn, ...fillerLines, tailPost]);

    const bulkFleet = readSessionFleet('bulk-root', { dataDir, appDataDir: appRoot, now });
    assert.equal(bulkFleet.found, true);
    assert.equal(bulkFleet.members.length, 46);
    assert.ok(bulkFleet.messages.length <= 300, '消息时间线应裁剪至最多 300 条');
    assert.ok(bulkFleet.messages.some((m) => m.kind === 'swarm_add'), '大文件应保留头部 spawn 记录');
    assert.ok(bulkFleet.messages.some((m) => m.summary.includes('tail-check')), '大文件应保留尾部消息记录');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(appRoot, { recursive: true, force: true });
  }
});

test('fleet-view R1 回归: m1 边过滤与循环父链 root 防反向 spawn 边、m6 兼容 arguments/input 键', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-fleet-r1-data-'));
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-fleet-r1-app-'));
  const now = Date.UTC(2026, 11, 1, 17, 0, 0);

  try {
    // 构造循环父链：node-a.parent = node-b, node-b.parent = node-a（从 node-a 锚定或 rootConversationId=node-a）
    // 先验证正常 root-cyc（有 agent_name='' 且被子会话反指为 parent_conversation_id? 不，用两层互指：anchor=c-root, c-child.parent=c-root, c-root.parent=c-child）
    createSummaryDb(appRoot, [
      {
        conversation_id: 'c-root',
        title: '根会话',
        parent_conversation_id: 'c-child',
        last_modified_time: '2026-12-01T17:00:00Z'
      },
      {
        conversation_id: 'c-child',
        agent_name: 'worker-x',
        parent_conversation_id: 'c-root',
        last_modified_time: '2026-12-01T17:00:00Z'
      },
      {
        conversation_id: 'c-sub',
        agent_name: 'custom-auditor',
        parent_conversation_id: 'c-root',
        last_modified_time: '2026-12-01T17:00:00Z'
      }
    ]);

    writeTranscript(appRoot, 'c-root', [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T17:00:01Z',
        tool_calls: [
          {
            name: 'invoke_subagent',
            arguments: JSON.stringify({ TypeName: 'custom-auditor', Role: '审计' })
          },
          {
            name: 'swarm',
            input: { action: 'model', name: 'worker-x', model: 'gemini-4-neon-xhigh' }
          },
          {
            name: 'post_message',
            arguments: { text: '@worker-x 请核对接口' }
          }
        ]
      }
    ]);

    const fleet = readSessionFleet('c-child', { dataDir, appDataDir: appRoot, now });
    assert.equal(fleet.found, true);
    // c-child -> c-root 停止在 c-root（seen 环保护后 rootConversationId === 'c-child' 或 'c-root'，对真实 root 不发反向 spawn 边）
    const rootNode = fleet.members.find((m) => m.isRoot);
    assert.ok(rootNode);
    const spawnIntoRoot = fleet.edges.filter((e) => e.kind === 'spawn' && e.toId === rootNode.conversationId);
    assert.equal(spawnIntoRoot.length, 0, 'isRoot 节点不得存在入向 spawn 边');

    // [m1] message 边仅计入 swarm_post / send_message，不得把 invoke_subagent 或 status 计入 message 边
    const msgEdges = fleet.edges.filter((e) => e.kind === 'message');
    assert.equal(msgEdges.length, 1);
    assert.equal(msgEdges[0].toId, 'c-child');
    assert.equal(msgEdges[0].count, 1);

    // [m6] arguments / input 解包后正确识别 custom-auditor 为 subagent（而非 swarm_worker）
    const subNode = fleet.members.find((m) => m.conversationId === 'c-sub');
    assert.equal(subNode.kind, 'subagent');

    // [终审 Critical-1] conversationId='.' 不得把 brain/ 当作锚点目录伪造返回 found=true
    const dotFleet = readSessionFleet('.', { dataDir, appDataDir: appRoot, now });
    assert.equal(dotFleet.found, false);
    assert.deepEqual(dotFleet.members, []);

    // v2.37.0 兼容：narrator 系统角色应归类为 narrator 而非普通 swarm_worker
    createSummaryDb(appRoot, [
      {
        conversation_id: 'nar-root',
        title: '带叙事员的编队',
        last_modified_time: '2026-12-01T18:00:00Z'
      },
      {
        conversation_id: 'nar-1',
        agent_name: 'narrator-1',
        parent_conversation_id: 'nar-root',
        last_modified_time: '2026-12-01T18:00:01Z'
      }
    ]);
    const narFleet = readSessionFleet('nar-root', { dataDir, appDataDir: appRoot, now });
    assert.equal(narFleet.found, true);
    const narNode = narFleet.members.find((m) => m.conversationId === 'nar-1');
    assert.equal(narNode?.kind, 'narrator');
    assert.equal(
      narFleet.edges.find((e) => e.kind === 'spawn' && e.toId === 'nar-1')?.label,
      'narrator',
      'narrator 派生边 label 必须为 narrator'
    );
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(appRoot, { recursive: true, force: true });
  }
});
