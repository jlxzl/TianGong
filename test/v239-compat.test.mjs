/**
 * Antigravity App v2.39.0 全面适配专项回归测试
 * 覆盖：
 * 1. Conversation Forking（分叉元数据解码、/compact 自引用过滤、链式分叉截断、顶层分叉与子代理/Swarm 严格隔离）
 * 2. Conversation Forking 全链路零双倍记账（context-ledger / cache-monitor / fleet-view / session-detail / createLocalUsageObserver）
 * 3. BYOK 个人 Gemini API Key 零凭据探测、SQLite/JSON 状态时间轴、Gemini 池校准隔离与 Hook 分层豁免
 * 4. 侧栏 456px+ 宽度与 ResizeObserver、CDP 路由探测与 BYOK 实时推送、Worktree 分叉双屏聚焦、云端 Remote Agents 静默隐藏、Forked from 横幅避让与 Fork Conversation 工具条兼容
 * 5. P1/P2 收口：Agent Plugins 1.1.0 归因、默认快捷键避让与老用户保留、relay-cli 沙箱网络隔离提示与技能正文同步
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as esbuild from 'esbuild';

import {
  decodeForkNoticeStep,
  decodeSummaryForkParentId,
  getConversationHierarchy,
  readConversationChildCounts,
  readConversationFamilySummaries,
  readConversationForkInfo,
  readConversationSummaries,
  readQuotaHistory,
  readQuotaSamples
} from '../src/core/antigravity-db.mjs';
import { scanCacheTelemetryOnce } from '../src/core/cache-monitor.mjs';
import { queryInsightsOverview, scanContextLedgerOnce } from '../src/core/context-ledger.mjs';
import { readEvents } from '../src/core/events.mjs';
import { readSessionFleet } from '../src/core/fleet-view.mjs';
import {
  detectHostByokConfig,
  parseUserStatusByokFlag
} from '../src/core/host-byok.mjs';
import {
  classifyCacheDrop,
  discoverLocalToolSources,
  scanPrefixFingerprintsOnce
} from '../src/core/prefix-fingerprint.mjs';
import {
  createLocalUsageObserver,
  mergeAndSaveQuotaSamples
} from '../src/core/quota-sampler.mjs';
import {
  readByokStateFromStore,
  readByokTimelineFromStore,
  recordByokStateInStore
} from '../src/core/quota-store.mjs';
import {
  evaluateRelayReadiness,
  initRelayState,
  markRelayStageCompleted
} from '../src/core/relay.mjs';
import {
  readSessionDetail,
  readSessionStepDetail
} from '../src/core/session-detail.mjs';
import {
  cloneDefaults,
  loadSettings,
  saveSettings
} from '../src/core/settings.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';
import { runRelayCli } from '../src/cli/relay-cli.mjs';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// -------------------- Protobuf 构造辅助 --------------------

function encodeVarint(num) {
  let v = BigInt(Math.max(0, Math.trunc(Number(num) || 0)));
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

function pbTag(fieldNum, wireType) {
  return encodeVarint((fieldNum << 3) | wireType);
}

function pbVarint(fieldNum, val) {
  return Buffer.concat([pbTag(fieldNum, 0), encodeVarint(val)]);
}

function pbBytes(fieldNum, bufOrStr) {
  const b = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
  return Buffer.concat([pbTag(fieldNum, 2), encodeVarint(b.length), b]);
}

function pbTimestamp(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = Math.round((ms % 1000) * 1e6);
  const parts = [pbVarint(1, sec)];
  if (nanos > 0) parts.push(pbVarint(2, nanos));
  return Buffer.concat(parts);
}

function buildGenPayload({
  model = 'gemini-4-neon-xhigh',
  inputTokens = 10000,
  outputTokens = 1000,
  cacheReadTokens = 0,
  contextMaxTokens = 1000000,
  stepIndex = 0
}) {
  const usage = Buffer.concat([
    pbVarint(2, inputTokens),
    pbVarint(3, outputTokens),
    ...(cacheReadTokens > 0 ? [pbVarint(5, cacheReadTokens)] : [])
  ]);
  const ctx = Buffer.concat([
    pbVarint(1, inputTokens + cacheReadTokens),
    pbVarint(4, contextMaxTokens)
  ]);
  const start = pbBytes(10, ctx);
  const chat = Buffer.concat([
    pbBytes(4, usage),
    pbBytes(9, start),
    pbBytes(21, model)
  ]);
  return Buffer.concat([
    pbBytes(1, chat),
    pbVarint(2, stepIndex)
  ]);
}

function buildStepMetadata(tsMs) {
  if (!tsMs || tsMs <= 0) return Buffer.alloc(0);
  const ts = pbTimestamp(tsMs);
  return Buffer.concat([pbBytes(1, ts), pbBytes(8, ts)]);
}

function buildParentRefPayload({ cutoffStepIdx, parentId }) {
  return Buffer.concat([
    pbVarint(2, cutoffStepIdx),
    pbBytes(6, parentId)
  ]);
}

function buildForkNoticeStepPayload(noticeText, summary = 'Forked from parent') {
  const displayObj = Buffer.concat([
    pbBytes(1, 'Conversation Forked'),
    pbBytes(2, summary)
  ]);
  const inner = Buffer.concat([
    pbBytes(1, noticeText),
    pbBytes(2, displayObj),
    pbBytes(3, 'fork_notice')
  ]);
  return pbBytes(114, inner);
}

function buildSummaryBlob({ title = 'Demo', forkParentId = '' } = {}) {
  const parts = [pbBytes(1, title)];
  if (forkParentId) parts.push(pbBytes(24, forkParentId));
  return Buffer.concat(parts);
}

function createConvDb(dbPath, {
  parentRefs = [],
  trajectoryCreatedAtMs = 0,
  steps = [],
  gens = []
} = {}) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS trajectory_metadata (id INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE IF NOT EXISTS parent_references (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status TEXT, metadata BLOB, step_payload BLOB);
      CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    `);
    if (trajectoryCreatedAtMs > 0) {
      db.prepare('INSERT INTO trajectory_metadata (id, data) VALUES (1, ?)').run(
        pbBytes(2, pbTimestamp(trajectoryCreatedAtMs))
      );
    }
    const insRef = db.prepare('INSERT INTO parent_references (idx, data) VALUES (?, ?)');
    parentRefs.forEach((ref, i) => {
      insRef.run(i, buildParentRefPayload(ref));
    });
    const stepMap = new Map();
    for (const s of steps) {
      stepMap.set(s.stepIndex, s);
    }
    // 若 gen 指定了 tsMs 且对应 step 未显式提供，自动补齐带时间戳的 step 元数据行
    for (const g of gens) {
      const existing = stepMap.get(g.stepIndex);
      if (existing) {
        if (!existing.tsMs && g.tsMs) existing.tsMs = g.tsMs;
      } else {
        stepMap.set(g.stepIndex, { stepIndex: g.stepIndex, stepType: 2, tsMs: g.tsMs });
      }
    }
    const insStep = db.prepare('INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)');
    for (const s of [...stepMap.values()].sort((a, b) => a.stepIndex - b.stepIndex)) {
      insStep.run(
        s.stepIndex,
        s.stepType ?? 2,
        s.status || 'DONE',
        s.tsMs ? buildStepMetadata(s.tsMs) : Buffer.alloc(0),
        s.payload || Buffer.alloc(0)
      );
    }
    const insGen = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
    gens.forEach((g, i) => {
      insGen.run(i, buildGenPayload(g));
    });
  } finally {
    db.close();
  }
}

function createSummariesDb(appDataDir, { summaries = [], parents = [] } = {}) {
  const dbPath = join(appDataDir, 'conversation_summaries.db');
  mkdirSync(appDataDir, { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        last_modified_time INTEGER,
        created_time INTEGER,
        step_count INTEGER,
        status INTEGER,
        workspace_uris TEXT,
        parent_conversation_id TEXT,
        agent_name TEXT,
        nesting_depth INTEGER,
        trajectory_type INTEGER,
        raw_summary BLOB
      );
      CREATE TABLE IF NOT EXISTS conversation_parents (
        parent_id TEXT,
        conversation_id TEXT
      );
    `);
    const ins = db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, last_modified_time, created_time, step_count, status,
        workspace_uris, parent_conversation_id, agent_name, nesting_depth, trajectory_type, raw_summary
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const s of summaries) {
      ins.run(
        s.id,
        s.title || s.id,
        s.lastModifiedMs || Date.now(),
        s.createdMs || Date.now(),
        s.stepCount || 0,
        s.status ?? 1,
        JSON.stringify(s.workspaceUris || []),
        s.parentConversationId || '',
        s.agentName || '',
        s.nestingDepth ?? 0,
        s.trajectoryType ?? 1,
        s.rawSummary || buildSummaryBlob({ title: s.title || s.id, forkParentId: s.forkParentId || '' })
      );
    }
    const insP = db.prepare('INSERT INTO conversation_parents (parent_id, conversation_id) VALUES (?, ?)');
    for (const p of parents) {
      insP.run(p.parentId, p.childId);
    }
  } finally {
    db.close();
  }
}

function createIsolatedEnv(prefix = 'tg-v239-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const appDataDir = join(root, 'antigravity');
  const dataDir = join(root, 'plugin_data');
  const workspaceRoot = join(root, 'repo');
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  mkdirSync(join(appDataDir, 'brain'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });
  return {
    root,
    appDataDir,
    dataDir,
    workspaceRoot,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

// ============================================================================
// 测试 1：Conversation Forking 解码、/compact 过滤、链式分叉与家族树隔离
// ============================================================================
test('v2.39.0 Fork 解码与守卫隔离：顶层分叉与链式 Worktree 分叉绝不混入 isChild / childCount / 家族树', () => {
  const env = createIsolatedEnv('tg-v239-fork-db-');
  try {
    const t0 = Date.now() - 3600_000;
    const tFork1 = t0 + 600_000;
    const tFork2 = t0 + 1200_000;
    const parentId = 'conv-parent-001';
    const fork1Id = 'conv-fork-001';
    const fork2Id = 'conv-fork-worktree-002';
    const subagentId = 'conv-subagent-001';
    const compactOnlyId = 'conv-compact-self-001';

    // 纯 protobuf 工具函数校验
    const rawBlob = buildSummaryBlob({ title: 'Fork 1', forkParentId: parentId });
    assert.equal(decodeSummaryForkParentId(rawBlob), parentId);
    const noticeBuf = buildForkNoticeStepPayload('<fork_notice>Conversation Forked from conv-parent-001</fork_notice>');
    const decodedNotice = decodeForkNoticeStep(noticeBuf);
    assert.equal(decodedNotice.isForkNotice, true);
    assert.equal(decodedNotice.tag, 'fork_notice');
    assert.match(decodedNotice.rawText, /<fork_notice>Conversation Forked/);

    // 1. 构造父会话 DB（无 parent_references）
    createConvDb(join(env.appDataDir, 'conversations', `${parentId}.db`), {
      trajectoryCreatedAtMs: t0,
      steps: [{ stepIndex: 0, stepType: 1 }, { stepIndex: 1, stepType: 2 }],
      gens: [{ stepIndex: 1, tsMs: t0 + 1000, inputTokens: 20000, outputTokens: 1000 }]
    });

    // 2. 构造单次分叉 DB（cutoff=10，step 11 为 fork_notice step_type=101）
    createConvDb(join(env.appDataDir, 'conversations', `${fork1Id}.db`), {
      trajectoryCreatedAtMs: tFork1,
      parentRefs: [{ cutoffStepIdx: 10, parentId }],
      steps: [
        { stepIndex: 0, stepType: 1 },
        { stepIndex: 10, stepType: 2 },
        { stepIndex: 11, stepType: 101, payload: noticeBuf },
        { stepIndex: 12, stepType: 1 }
      ],
      gens: []
    });

    // 3. 构造链式 Worktree 分叉 DB（两条 parent_references: 10 与 18，外加 1 条 /compact 自引用，trajectory_type=22；
    //    并在 step 18 放入父分叉遗留 fork_notice、step 19 放入本分支新 fork_notice，验证优先命中 19）
    createConvDb(join(env.appDataDir, 'conversations', `${fork2Id}.db`), {
      trajectoryCreatedAtMs: tFork2,
      parentRefs: [
        { cutoffStepIdx: 10, parentId },
        { cutoffStepIdx: 18, parentId: fork1Id },
        { cutoffStepIdx: 25, parentId: fork2Id } // /compact 自引用必须忽略
      ],
      steps: [
        { stepIndex: 18, stepType: 101, payload: buildForkNoticeStepPayload('<fork_notice>Inherited Parent Fork Notice</fork_notice>') },
        { stepIndex: 19, stepType: 101, payload: buildForkNoticeStepPayload('<fork_notice>Chained Worktree Fork</fork_notice>') }
      ],
      gens: []
    });

    // 4. 构造纯 /compact 自引用会话（非分叉）
    createConvDb(join(env.appDataDir, 'conversations', `${compactOnlyId}.db`), {
      trajectoryCreatedAtMs: t0,
      parentRefs: [{ cutoffStepIdx: 30, parentId: compactOnlyId }],
      steps: [{ stepIndex: 0, stepType: 1 }],
      gens: []
    });

    // 5. 写入 conversation_summaries.db 与 conversation_parents（模拟宿主将分叉与子代理都写入 conversation_parents）
    createSummariesDb(env.appDataDir, {
      summaries: [
        { id: parentId, title: '主会话', stepCount: 11, lastModifiedMs: t0 + 1000 },
        {
          id: fork1Id,
          title: '普通分叉',
          stepCount: 13,
          lastModifiedMs: tFork1 + 2000,
          parentConversationId: '',
          agentName: '',
          nestingDepth: 0,
          trajectoryType: 1,
          forkParentId: parentId
        },
        {
          id: fork2Id,
          title: '链式 Worktree 分叉',
          stepCount: 22,
          lastModifiedMs: tFork2 + 2000,
          parentConversationId: '',
          agentName: '',
          nestingDepth: 0,
          trajectoryType: 22
        },
        {
          id: subagentId,
          title: '真实子代理',
          stepCount: 5,
          lastModifiedMs: t0 + 5000,
          parentConversationId: parentId,
          agentName: 'worker-1',
          nestingDepth: 1,
          trajectoryType: 1
        },
        {
          id: compactOnlyId,
          title: '普通压缩会话',
          stepCount: 35,
          lastModifiedMs: t0 + 8000
        }
      ],
      parents: [
        { parentId, childId: fork1Id },
        { parentId: fork1Id, childId: fork2Id },
        { parentId, childId: subagentId }
      ]
    });

    // 核验 readConversationForkInfo
    assert.equal(readConversationForkInfo(parentId, { appDataDir: env.appDataDir }).isForked, false);
    assert.equal(readConversationForkInfo(compactOnlyId, { appDataDir: env.appDataDir }).isForked, false);

    const f1 = readConversationForkInfo(fork1Id, { appDataDir: env.appDataDir });
    assert.equal(f1.isForked, true);
    assert.equal(f1.inheritedCutoffStepIdx, 10);
    assert.equal(f1.forkNoticeStepIndex, 11);
    assert.equal(f1.forkParentConversationId, parentId);
    assert.equal(f1.forkCreatedMs, tFork1);

    const f2 = readConversationForkInfo(fork2Id, { appDataDir: env.appDataDir });
    assert.equal(f2.isForked, true);
    assert.equal(f2.inheritedCutoffStepIdx, 18, '链式分叉应取去自引用后的最大截断点 18');
    assert.equal(f2.forkNoticeStepIndex, 19);
    assert.equal(f2.forkParentConversationId, fork1Id);

    // 核验 getConversationHierarchy：顶层分叉严禁被判为 isChild
    const hFork1 = getConversationHierarchy(fork1Id, { appDataDir: env.appDataDir });
    assert.equal(hFork1.self.isChild, false);
    assert.equal(hFork1.self.kind, 'root');
    assert.equal(hFork1.self.parentConversationId, '');

    const hFork2 = getConversationHierarchy(fork2Id, { appDataDir: env.appDataDir });
    assert.equal(hFork2.self.isChild, false);
    assert.equal(hFork2.self.kind, 'root');
    assert.equal(hFork2.self.parentConversationId, '');

    const hSub = getConversationHierarchy(subagentId, { appDataDir: env.appDataDir });
    assert.equal(hSub.self.isChild, true);
    assert.equal(hSub.self.parentConversationId, parentId);

    // 核验 readConversationChildCounts 与 readConversationFamilySummaries 剔除分叉
    const childCounts = readConversationChildCounts([parentId, fork1Id], { appDataDir: env.appDataDir });
    assert.equal(childCounts.get(parentId), 1, '父会话子代理数只能计入真实 subagent，严禁把分叉算作子代理');
    assert.equal(childCounts.get(fork1Id) || 0, 0, '单次分叉不应把链式分叉算作自己的子代理');

    const family = readConversationFamilySummaries(parentId, { appDataDir: env.appDataDir });
    const familyIds = family.map((m) => m.conversationId).sort();
    assert.deepEqual(familyIds, [parentId, subagentId].sort());

    const summaries = readConversationSummaries({ appDataDir: env.appDataDir });
    const sFork1 = summaries.find((s) => s.conversationId === fork1Id);
    assert.ok(sFork1);
    assert.equal(sFork1.parentConversationId, '');
    assert.equal(sFork1.isForked, true);
    assert.equal(sFork1.forkParentConversationId, parentId);
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// 测试 2：Conversation Forking 全链路零双倍记账（账本/缓存监控/编队/详情/本地消费观察器）
// ============================================================================
test('v2.39.0 Fork 零双倍记账：账本、缓存监控、单会话详情、编队与本地消费统计仅计分叉后增量', () => {
  const env = createIsolatedEnv('tg-v239-fork-acct-');
  try {
    const now = Date.now();
    const tPre1 = now - 900_000;
    const tPre2 = now - 840_000;
    const tFork = now - 300_000;
    const tPost1 = now - 180_000;
    const tPost2 = now - 120_000;

    const parentId = 'conv-acct-parent';
    const forkId = 'conv-acct-fork';
    const wsUri = `file:///${env.workspaceRoot.replace(/\\/g, '/')}`;

    // 父会话：2 次分叉前生成（steps 1, 3）
    const preGens = [
      { stepIndex: 1, tsMs: tPre1, inputTokens: 80000, outputTokens: 2000, cacheReadTokens: 0 },
      { stepIndex: 3, tsMs: tPre2, inputTokens: 100000, outputTokens: 2500, cacheReadTokens: 78000 }
    ];
    createConvDb(join(env.appDataDir, 'conversations', `${parentId}.db`), {
      trajectoryCreatedAtMs: tPre1 - 5000,
      steps: [
        { stepIndex: 0, stepType: 1 },
        { stepIndex: 1, stepType: 2 },
        { stepIndex: 2, stepType: 1 },
        { stepIndex: 3, stepType: 2 }
      ],
      gens: preGens
    });

    // 分叉会话：完整拷贝了 2 次分叉前生成（ts < tFork, stepIndex <= 3）+ 新增 2 次分叉后生成（首调 cacheRead=0 属 fork_cold_start，次调高命中）
    const noticeBuf = buildForkNoticeStepPayload('<fork_notice>Conversation Forked at step 3</fork_notice>');
    createConvDb(join(env.appDataDir, 'conversations', `${forkId}.db`), {
      trajectoryCreatedAtMs: tFork,
      parentRefs: [{ cutoffStepIdx: 3, parentId }],
      steps: [
        { stepIndex: 0, stepType: 1 },
        { stepIndex: 1, stepType: 2 },
        { stepIndex: 2, stepType: 1 },
        { stepIndex: 3, stepType: 2 },
        { stepIndex: 4, stepType: 101, payload: noticeBuf },
        { stepIndex: 5, stepType: 1 },
        { stepIndex: 6, stepType: 2 },
        { stepIndex: 7, stepType: 1 },
        { stepIndex: 8, stepType: 2 }
      ],
      gens: [
        ...preGens,
        { stepIndex: 6, tsMs: tPost1, inputTokens: 110000, outputTokens: 1500, cacheReadTokens: 0 },
        { stepIndex: 8, tsMs: tPost2, inputTokens: 115000, outputTokens: 1200, cacheReadTokens: 108000 }
      ]
    });

    // 写入分叉会话的轻量 transcript.jsonl（含继承步骤与分叉后步骤，不写 step 4 以测试 SQLite 回退解码 fork_notice）
    const logDir = join(env.appDataDir, 'brain', forkId, '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    const lines = [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: new Date(tPre1 - 1000).toISOString(), content: '原问题 1' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(tPre1).toISOString(), content: '原回答 1' },
      { step_index: 2, type: 'USER_INPUT', status: 'DONE', created_at: new Date(tPre2 - 1000).toISOString(), content: '原问题 2' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(tPre2).toISOString(), content: '原回答 2' },
      { step_index: 5, type: 'USER_INPUT', status: 'DONE', created_at: new Date(tPost1 - 1000).toISOString(), content: '分叉后追问 1' },
      { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(tPost1).toISOString(), content: '分叉后回答 1' },
      { step_index: 7, type: 'USER_INPUT', status: 'DONE', created_at: new Date(tPost2 - 1000).toISOString(), content: '分叉后追问 2' },
      { step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: new Date(tPost2).toISOString(), content: '分叉后回答 2' }
    ];
    writeFileSync(join(logDir, 'transcript.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

    createSummariesDb(env.appDataDir, {
      summaries: [
        { id: parentId, title: '父会话', stepCount: 4, lastModifiedMs: tPre2, workspaceUris: [wsUri] },
        { id: forkId, title: '分叉会话', stepCount: 9, lastModifiedMs: tPost2, workspaceUris: [wsUri], forkParentId: parentId }
      ],
      parents: [{ parentId, childId: forkId }]
    });

    // 1. createLocalUsageObserver（用于额度校准）：父 2 次 + 分叉增量 2 次 = 4 次（绝非 6 次）
    const observer = createLocalUsageObserver({ appDataDir: env.appDataDir });
    observer.refresh(now);
    const usage = observer.measureRange('gemini', tPre1 - 60_000, now + 60_000);
    assert.equal(usage.observedRequests, 4, '分叉复制的 2 条历史 gen_metadata 不得重复计入额度本地消费');

    // 2. scanCacheTelemetryOnce：父首轮豁免后计 1 次 + 分叉跳过 2 次继承后计 2 次增量 = 3 次（0 异常掉缓存）
    const cacheRes = scanCacheTelemetryOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(cacheRes.ok, true);
    assert.equal(cacheRes.stats.summary24h.unexpectedDrops, 0, '分叉首调冷启动不得计为异常掉缓存');
    assert.equal(cacheRes.stats.summary24h.calls, 3, '扣除父会话首轮豁免后应为父 1 + 分叉增量 2 = 3 次（零双倍记账）');

    // 3. scanContextLedgerOnce + queryInsightsOverview：零双倍记账且步数不被 summary 覆盖
    const ledgerRes = scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(ledgerRes.ok, true);
    const overview = queryInsightsOverview({ range: '1d' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    const forkRow = overview.sessions.find((s) => s.conversationId === forkId);
    assert.ok(forkRow, '总览应包含分叉会话');
    assert.equal(forkRow.unexpectedDrops, 0);
    assert.ok(forkRow.stepsCount <= 5, `分叉会话增量步数不应被 summary 全量 9 步覆盖（实际 ${forkRow.stepsCount}）`);
    const totalModelCalls = overview.models.reduce((sum, m) => sum + (m.calls || 0), 0);
    assert.equal(totalModelCalls, 4, '跨会话总览模型调用数应为 4（零双倍记账）');

    // 4. readSessionDetail + readSessionStepDetail：明确标出继承前缀与分叉起点，统计仅计增量
    const detail = readSessionDetail(forkId, { dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.equal(detail.found, true);
    assert.equal(detail.meta.isForked, true);
    assert.equal(detail.meta.forkParentConversationId, parentId);
    assert.equal(detail.meta.forkAtStepIndex, 3);
    assert.equal(detail.meta.forkNoticeStepIndex, 4);
    assert.equal(detail.stats.generationsCount, 2, '单会话统计仅计分叉后 2 次生成');
    assert.equal(detail.stats.inheritedGenerationsCount, 2, '应记录剥离的 2 次继承生成');
    assert.ok(detail.stats.inheritedCostUsd > 0, '应给出继承前缀历史成本供参考');
    assert.equal(detail.stats.unexpectedDrops, 0);

    const forkEv = detail.events.find((e) => e.type === 'fork_branch');
    assert.ok(forkEv, '事件流应包含 fork_branch 分叉起点事件');
    const forkColdDrop = detail.events.find((e) => e.type === 'cache_drop' && e.cause === 'fork_cold_start');
    assert.ok(forkColdDrop, '分叉首调冷启动应归因为 fork_cold_start');
    assert.equal(forkColdDrop.severity, 'info');

    const step0 = detail.steps.find((s) => s.stepIndex === 0);
    const step4 = detail.steps.find((s) => s.stepIndex === 4);
    const step6 = detail.steps.find((s) => s.stepIndex === 6);
    assert.equal(step0?.isInherited, true);
    assert.equal(step4?.isForkNotice, true);
    assert.equal(step6?.isInherited, false);

    // SQLite step_type=101 fork_notice 回退解码
    const step4Detail = readSessionStepDetail(forkId, 4, { appDataDir: env.appDataDir });
    assert.equal(step4Detail.found, true);
    assert.match(step4Detail.text, /Conversation Forked at step 3/);

    // 5. readSessionFleet：单会话编队视图同样仅计分叉后增量
    const fleet = readSessionFleet(forkId, { dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.equal(fleet.found, true);
    assert.equal(fleet.members.length, 1, '顶层分叉的编队视图应作为独立根会话展示，不包含父会话');
    assert.equal(fleet.members[0].unexpectedDrops, 0);

    // 6. classifyCacheDrop 优先级
    assert.equal(
      classifyCacheDrop({
        prevModel: 'gemini-4-neon',
        currModel: 'gemini-4-neon',
        gapMs: 10_000,
        transcriptSignals: { forkColdStart: true, compaction: true }
      }).cause,
      'fork_cold_start'
    );
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// 测试 3：BYOK 零凭据探测、SQLite 时间轴、Gemini 校准隔离与 Hook 分层豁免
// ============================================================================
test('v2.39.0 BYOK 探测、时间轴校准隔离与 Hook 分层豁免（豁免规则 9/低配额拦截，保留规则 8/3P/Stop 审改实机门禁）', () => {
  const env = createIsolatedEnv('tg-v239-byok-');
  try {
    // 1. 零凭据探测纯函数（仅读布尔标识，不碰密钥明文；proto3 省略 false 默认值）
    assert.deepEqual(
      parseUserStatusByokFlag({ userStatus: { isUsingLocalGeminiApiKey: true } }),
      { detected: true, active: true }
    );
    assert.deepEqual(
      parseUserStatusByokFlag({ userStatus: { isUsingLocalGeminiApiKey: false } }),
      { detected: true, active: false }
    );
    assert.deepEqual(
      parseUserStatusByokFlag({ userStatus: { apiKey: 'AIzaSyFakeKeyShouldBeIgnored' } }),
      { detected: true, active: false }
    );
    assert.deepEqual(
      parseUserStatusByokFlag({}),
      { detected: false, active: false }
    );

    const cfgPath = join(env.root, 'host-config.json');
    writeFileSync(cfgPath, JSON.stringify({
      isUsingLocalGeminiApiKey: true,
      geminiApiKey: 'NEVER_READ_THIS_SECRET'
    }), 'utf8');
    const cfgProbe = detectHostByokConfig({ configJsonPath: cfgPath, appStoragePath: join(env.root, 'missing-storage.json') });
    assert.equal(cfgProbe.detected, true);
    assert.equal(cfgProbe.active, true);

    // 2. SQLite BYOK 状态时间轴记录与 Gemini 池校准隔离（3P 池不受影响）
    const baseMs = Date.now() - 3 * 3600_000;
    const tSub1 = baseMs + 10 * 60_000;
    const tSub2 = baseMs + 20 * 60_000;
    const tByokOn = baseMs + 30 * 60_000;
    const tByokReq1 = baseMs + 35 * 60_000;
    const tByokReq2 = baseMs + 40 * 60_000;
    const tByokReq3 = baseMs + 45 * 60_000;
    const tByokOff = baseMs + 50 * 60_000;

    recordByokStateInStore(false, { source: 'host_redux', dataDir: env.dataDir, appDataDir: env.appDataDir, now: baseMs });
    recordByokStateInStore(true, { source: 'host_redux', dataDir: env.dataDir, appDataDir: env.appDataDir, now: tByokOn });
    recordByokStateInStore(false, { source: 'host_redux', dataDir: env.dataDir, appDataDir: env.appDataDir, now: tByokOff });

    const byokState = readByokStateFromStore({ dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.equal(byokState.detected, true);
    assert.equal(byokState.active, false);
    const tl = readByokTimelineFromStore({ dataDir: env.dataDir, appDataDir: env.appDataDir });
    assert.equal(tl.length, 3);

    // 写入 5 次 Gemini 生成（2 次在订阅时段，3 次在 BYOK 时段）+ 1 次 3P 生成（在 BYOK 时段）
    const convId = 'conv-byok-cal';
    createConvDb(join(env.appDataDir, 'conversations', `${convId}.db`), {
      trajectoryCreatedAtMs: baseMs,
      gens: [
        { stepIndex: 1, tsMs: tSub1, model: 'gemini-4-neon-xhigh', inputTokens: 40000, outputTokens: 1000 },
        { stepIndex: 2, tsMs: tSub2, model: 'gemini-4-neon-xhigh', inputTokens: 40000, outputTokens: 1000 },
        { stepIndex: 3, tsMs: tByokReq1, model: 'gemini-4-neon-xhigh', inputTokens: 60000, outputTokens: 1500 },
        { stepIndex: 4, tsMs: tByokReq2, model: 'gemini-4-neon-xhigh', inputTokens: 60000, outputTokens: 1500 },
        { stepIndex: 5, tsMs: tByokReq3, model: 'gemini-4-neon-xhigh', inputTokens: 60000, outputTokens: 1500 },
        { stepIndex: 6, tsMs: tByokReq2, model: 'claude-sonnet-4-6', inputTokens: 30000, outputTokens: 1000 }
      ]
    });

    const resetMs = baseMs + 5 * 3600_000;
    const observer = createLocalUsageObserver({ appDataDir: env.appDataDir });
    mergeAndSaveQuotaSamples(
      [
        { id: '::gemini-5h', bucketId: 'gemini-5h', group: 'Gemini', window: '5h', fraction: 1.0, resetTimeMs: resetMs },
        { id: '::3p-weekly', bucketId: '3p-weekly', group: '3P', window: 'weekly', fraction: 1.0, resetTimeMs: resetMs }
      ],
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now: baseMs + 5 * 60_000, usageObserver: observer, byokDetected: true, byokActive: false }
    );
    mergeAndSaveQuotaSamples(
      [
        { id: '::gemini-5h', bucketId: 'gemini-5h', group: 'Gemini', window: '5h', fraction: 0.8, resetTimeMs: resetMs },
        { id: '::3p-weekly', bucketId: '3p-weekly', group: '3P', window: 'weekly', fraction: 0.9, resetTimeMs: resetMs }
      ],
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now: tByokOff + 60_000, usageObserver: observer, byokDetected: true, byokActive: false }
    );

    const hist = readQuotaHistory({ dataDir: env.dataDir, appDataDir: env.appDataDir, rangeDays: 30, now: tByokOff + 60_000 });
    const gemCycle = hist.cycles.find((c) => c.poolKey === 'gemini' && c.window === '5h');
    const tpCycle = hist.cycles.find((c) => c.poolKey === '3p');
    assert.ok(gemCycle, '应落盘 Gemini 5h 周期');
    assert.equal(gemCycle.hasByokOverlap, true, 'Gemini 周期应标记存在 BYOK 隔离重叠');
    assert.equal(gemCycle.byokExcludedRequests, 3, '应隔离 BYOK 时段内的 3 次 Gemini 请求');
    assert.ok(gemCycle.byokExcludedCostUsd > 0);
    assert.equal(gemCycle.observedRequests, 2, '订阅校准观测请求数应仅保留非 BYOK 的 2 次请求');
    assert.ok(tpCycle, '应落盘 3P 周期');
    assert.equal(tpCycle.hasByokOverlap, false, 'Gemini BYOK 不应影响 3P 池');
    assert.equal(tpCycle.observedRequests, 1);

    // 3. 对比 BYOK 关闭（0% 触发低配额保护）与开启（豁免规则 9/5 但保留规则 8/4/Stop 门禁）
    const tNow = tByokOff + 120_000;
    mergeAndSaveQuotaSamples(
      [
        { id: '::gemini-5h', bucketId: 'gemini-5h', group: 'Gemini', window: '5h', fraction: 0.0, resetTimeMs: resetMs },
        { id: '::gemini-weekly', bucketId: 'gemini-weekly', group: 'Gemini', window: 'weekly', fraction: 0.0, resetTimeMs: resetMs + 7 * 24 * 3600_000 }
      ],
      { dataDir: env.dataDir, appDataDir: env.appDataDir, now: tNow, byokDetected: true, byokActive: false }
    );
    const hookConvId = 'conv-byok-hook';
    const settings = cloneDefaults();
    const ctx = { settings, dataDir: env.dataDir, appDataDir: env.appDataDir, now: tNow };

    // 负向对照：BYOK 关闭且额度 0% 时，PreInvocation 规则 9 应注入强收尾、PreToolUse 规则 5 应拦截派工
    const preInvNoByok = dispatchHookEvent('PreInvocation', {
      conversationId: 'conv-nobyk-ctrl',
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续完成任务'
    }, ctx);
    assert.ok(Array.isArray(preInvNoByok.injectSteps) && preInvNoByok.injectSteps.length === 1, 'BYOK 关闭且 0% 额度时规则 9 应触发强收尾');
    const toolNoByok = dispatchHookEvent('PreToolUse', {
      conversationId: 'conv-nobyk-ctrl',
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'gemini-4-hydrogen-xhigh', brief: '执行任务' } }
    }, ctx);
    assert.equal(toolNoByok.decision, 'deny', 'BYOK 关闭且 0% 额度时规则 5 应拦截新派工');

    // 开启 BYOK 后，核验分层豁免与必保底线
    recordByokStateInStore(true, { source: 'host_redux', dataDir: env.dataDir, appDataDir: env.appDataDir, now: tNow + 1000 });
    const snap = readQuotaSamples({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: tNow + 1000 });
    assert.equal(snap.byok?.active, true);
    assert.equal(snap.fiveHour?.remainingPct, 0);

    const ctxByok = { settings, dataDir: env.dataDir, appDataDir: env.appDataDir, now: tNow + 1000 };

    // (a) PreInvocation 规则 9（低配额拦截）在 BYOK 生效 + Gemini 模型时自动豁免
    const preInvNormal = dispatchHookEvent('PreInvocation', {
      conversationId: hookConvId,
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续完成任务'
    }, ctxByok);
    assert.deepEqual(preInvNormal, {}, 'BYOK 生效时 Gemini 模型应豁免规则 9 低配额自动收尾拦截');

    // (b) PreInvocation 规则 8（冷启动分治熔断/提醒）在 BYOK 下必须完整保留！
    const coldConvId = 'conv-byok-cold';
    const coldLastAt = tNow - 90 * 60_000;
    createConvDb(join(env.appDataDir, 'conversations', `${coldConvId}.db`), {
      trajectoryCreatedAtMs: coldLastAt - 60_000,
      gens: [{ stepIndex: 1, tsMs: coldLastAt, model: 'gemini-4-neon-xhigh', inputTokens: 200000, outputTokens: 2000 }]
    });
    // (b1) 同模型纯闲置默认返回 warn 注入而不 terminate
    const preInvColdIdle = dispatchHookEvent('PreInvocation', {
      conversationId: coldConvId,
      invocationNum: 0,
      modelName: 'gemini-4-neon-xhigh',
      lastUserInput: '继续改代码'
    }, ctxByok);
    assert.equal(preInvColdIdle.terminationBehavior, undefined, 'BYOK 下同模型纯闲置规则 8 应默认 warn 而不终止');
    assert.match(preInvColdIdle.injectSteps?.[0]?.systemMessage?.systemMessage || '', /冷启动|缓存|200K/);
    const idleWarnEvents = readEvents({ dataDir: env.dataDir, rule: 'cold_start_idle_warn' });
    assert.equal(idleWarnEvents.length, 1);

    // (b2) 切模型冷启动仍触发 terminate 硬熔断
    const preInvColdSwitch = dispatchHookEvent('PreInvocation', {
      conversationId: coldConvId,
      invocationNum: 0,
      modelName: 'gemini-4-hydrogen-xhigh',
      lastUserInput: '继续改代码'
    }, ctxByok);
    assert.equal(preInvColdSwitch.terminationBehavior, 'terminate', 'BYOK 下规则 8 切模型大上下文冷启动熔断闸必须保持生效');
    assert.match(preInvColdSwitch.injectSteps?.[0]?.errorMessage?.userMessage || '', /冷启动|缓存|200K/);

    // (c) PreToolUse：BYOK 豁免规则 5 低配额派工拦截，但规则 4 禁切 3P 必须继续拦截
    const toolAddGemini = dispatchHookEvent('PreToolUse', {
      conversationId: hookConvId,
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'gemini-4-hydrogen-xhigh', brief: '执行任务' } }
    }, ctxByok);
    assert.equal(toolAddGemini.decision, 'allow', 'BYOK 生效时应豁免 PreToolUse 低配额派工拦截');

    const toolAdd3p = dispatchHookEvent('PreToolUse', {
      conversationId: hookConvId,
      toolCall: { name: 'swarm', args: { action: 'add', name: 'worker-3p', model: 'claude-opus-4-6', brief: '切第三方池' } }
    }, ctxByok);
    assert.equal(toolAdd3p.decision, 'deny', 'BYOK 严禁豁免规则 4 禁切 3P 池门禁');

    // (d) Stop：BYOK 下即使处于 0% 额度状态，也不得因低配额 wind-down 跳过未实机验证门禁
    const stopConvId = 'conv-byok-stop';
    const stopLogDir = join(env.appDataDir, 'brain', stopConvId, '.system_generated', 'logs');
    mkdirSync(stopLogDir, { recursive: true });
    writeFileSync(
      join(stopLogDir, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: new Date(tNow - 5000).toISOString(), content: '修改核心逻辑' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: new Date(tNow - 3000).toISOString(),
          tool_calls: [{ name: 'edit_file', args: { Path: 'D:/DemoProject/src/index.mjs' } }]
        })
      ].join('\n') + '\n',
      'utf8'
    );
    const stopRes = dispatchHookEvent('Stop', {
      conversationId: stopConvId,
      terminationReason: 'NO_TOOL_CALL',
      continuationActive: false,
      executionNum: 0,
      lastUserInput: '修改核心逻辑'
    }, ctxByok);
    assert.equal(stopRes.decision, 'continue', 'BYOK 下即使额度为 0% 仍须执行 Stop 实机验证门禁');
    assert.match(stopRes.reason || '', /实机|验证|降级/);

    // (e) relay.mjs：BYOK 生效时豁免 LOW_QUOTA 换棒拦截
    const charterPath = join(env.workspaceRoot, 'CHARTER.md');
    writeFileSync(charterPath, '# Charter\n', 'utf8');
    initRelayState({
      workspaceRoot: env.workspaceRoot,
      projectTitle: 'BYOK Relay Test',
      charterFiles: ['CHARTER.md'],
      stages: ['P0:底座', 'P1:核心'],
      conversationId: coldConvId,
      dataDir: env.dataDir
    });
    markRelayStageCompleted({
      workspaceRoot: env.workspaceRoot,
      stageId: 'P0',
      summary: 'P0 done',
      conversationId: coldConvId,
      dataDir: env.dataDir
    });
    const relayEval = evaluateRelayReadiness(coldConvId, {
      settings,
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      workspaceRoot: env.workspaceRoot,
      now: tNow + 1000
    });
    assert.notEqual(relayEval.blockedBy, 'LOW_QUOTA', 'BYOK 生效时接力评估应豁免 LOW_QUOTA 拦截');
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// 测试 4：侧栏 456px+ 与 ResizeObserver、CDP BYOK RPC、Worktree 双屏、云端避让与 Fork UI
// ============================================================================
test('v2.39.0 侧栏 456px+ / ResizeObserver / CDP BYOK 推送 / Worktree 双屏 / 云端静默避让 / Fork 工具条', async () => {
  const env = createIsolatedEnv('tg-v239-ui-');
  try {
    // --- A. cdp-bridge: panel.reportHostByokState 持久化 + 广播 quota-updated ---
    const broadcasts = [];
    const bridge = createCdpBridge({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      supervisor: {
        listWorkspace: async () => ({ workspaceRoot: env.workspaceRoot, servers: [], detected: [] }),
        listAllRunning: () => [],
        hasRunningServers: () => false
      }
    });
    await assert.rejects(
      () => bridge.dispatchRpc('panel.reportHostByokState', { active: 'yes' }),
      /布尔值/
    );
    const byokRpcRes = await bridge.dispatchRpc('panel.reportHostByokState', {
      active: true,
      source: 'host_redux'
    });
    assert.equal(byokRpcRes.ok, true);
    assert.equal(byokRpcRes.changed, true);
    assert.equal(byokRpcRes.byok.active, true);
    assert.equal(readByokStateFromStore({ dataDir: env.dataDir, appDataDir: env.appDataDir }).active, true);

    const byokRpcAgain = await bridge.dispatchRpc('panel.reportHostByokState', {
      active: true,
      source: 'host_redux'
    });
    assert.equal(byokRpcAgain.changed, false, '重复相同 BYOK 状态不应标记 changed');
    assert.equal(broadcasts.length, 0);

    // --- B. sidebar-panel.js: [data-testid="plugins-button"] 锚点 + 456px 宽度 + ResizeObserver ---
    const sidebarBuilt = await esbuild.build({
      entryPoints: [join(ROOT_DIR, 'src/sidecar/sidebar-panel.js')],
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      plugins: [{
        name: 'stub-ui-app',
        setup(build) {
          build.onResolve({ filter: /^\.\.\/ui\/app\.ts$/ }, () => ({
            path: 'stub-ui-app',
            namespace: 'stub-ui-app'
          }));
          build.onLoad({ filter: /.*/, namespace: 'stub-ui-app' }, () => ({
            contents: `export function mountTianGongPanel() {
              return {
                unmount() {},
                setTheme() {},
                setHostHideEmail() {},
                updateQuota() {},
                updateCacheStats() {},
                notifyInsightsUpdated() {},
                hasOpenDialog() { return false; }
              };
            }`,
            loader: 'js'
          }));
        }
      }],
      define: {
        __TIANGONG_VERSION__: JSON.stringify('0.14.1'),
        __TIANGONG_PANEL_TEMPLATE_AST__: JSON.stringify([['div', { id: 'root-tpl' }, ['ok']]]),
        __TIANGONG_PANEL_STYLES_CSS__: JSON.stringify(''),
        __TIANGONG_LOGO_AST__: JSON.stringify(['svg', { viewBox: '0 0 16 16' }, []])
      },
      write: false,
      minify: false
    });
    const makeSimpleEl = (tag) => {
      const el = {
        tagName: tag.toUpperCase(),
        nodeType: 1,
        attributes: new Map(),
        children: [],
        parentNode: null,
        style: {},
        className: '',
        textContent: '',
        listeners: new Map(),
        classList: {
          add(...names) {
            const set = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
            for (const n of names) if (n) set.add(n);
            el.className = [...set].join(' ');
          },
          remove(...names) {
            const set = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
            for (const n of names) set.delete(n);
            el.className = [...set].join(' ');
          },
          contains(n) { return String(el.className || '').split(/\s+/).filter(Boolean).includes(n); },
          toggle(n, force) {
            const has = this.contains(n);
            const next = force === undefined ? !has : Boolean(force);
            if (next) this.add(n);
            else this.remove(n);
            return next;
          }
        },
        _rect: { left: 0, top: 0, width: 200, height: 32, right: 200, bottom: 32 },
        getElementById(id) { return this.querySelector('#' + id); },
        get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; },
        get nextSibling() {
          if (!this.parentNode) return null;
          const idx = this.parentNode.children.indexOf(this);
          return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null;
        },
        get firstChild() { return this.children[0] || null; },
        get isConnected() {
          let c = this;
          while (c) {
            if (c.tagName === 'HTML' || c.tagName === 'BODY' || c.tagName === 'HEAD') return true;
            c = c.parentNode;
          }
          return false;
        },
        setAttribute(k, v) { this.attributes.set(k, String(v)); if (k === 'class') this.className = String(v); },
        getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; },
        hasAttribute(k) { return this.attributes.has(k); },
        removeAttribute(k) { this.attributes.delete(k); },
        appendChild(child) {
          if (child.parentNode) child.remove();
          child.parentNode = this;
          this.children.push(child);
          return child;
        },
        insertBefore(child, ref) {
          if (child.parentNode) child.remove();
          child.parentNode = this;
          const idx = ref ? this.children.indexOf(ref) : -1;
          if (idx >= 0) this.children.splice(idx, 0, child);
          else this.children.push(child);
          return child;
        },
        removeChild(child) {
          const idx = this.children.indexOf(child);
          if (idx >= 0) {
            this.children.splice(idx, 1);
            child.parentNode = null;
          }
          return child;
        },
        replaceChildren(...nodes) {
          for (const c of [...this.children]) c.parentNode = null;
          this.children.length = 0;
          for (const n of nodes) this.appendChild(n);
        },
        remove() {
          if (!this.parentNode) return;
          const idx = this.parentNode.children.indexOf(this);
          if (idx >= 0) this.parentNode.children.splice(idx, 1);
          this.parentNode = null;
        },
        contains(other) {
          let c = other;
          while (c) { if (c === this) return true; c = c.parentNode; }
          return false;
        },
        addEventListener(type, fn) {
          if (!this.listeners.has(type)) this.listeners.set(type, new Set());
          this.listeners.get(type).add(fn);
        },
        removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); },
        getBoundingClientRect() { return this._rect; },
        attachShadow() { return makeSimpleEl('shadow-root'); },
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
        querySelectorAll(sel) {
          const out = [];
          const match = (n, s) => {
            if (s.includes(',')) return s.split(',').some((p) => match(n, p.trim()));
            if (s === '[role="navigation"][aria-label="Sidebar"]') {
              return n.getAttribute('role') === 'navigation' && n.getAttribute('aria-label') === 'Sidebar';
            }
            const attrMatch = s.match(/^\[([^=\]]+)="([^"]+)"\]$/);
            if (attrMatch) return n.getAttribute(attrMatch[1]) === attrMatch[2];
            const tagAttr = s.match(/^([a-z]+)\[([^=\]]+)="([^"]+)"\]$/i);
            if (tagAttr) return n.tagName.toLowerCase() === tagAttr[1].toLowerCase() && n.getAttribute(tagAttr[2]) === tagAttr[3];
            if (s.startsWith('#')) return n.getAttribute('id') === s.slice(1);
            return false;
          };
          const walk = (node) => {
            if (!node || !Array.isArray(node.children)) return;
            for (const c of node.children) {
              if (c && c.nodeType === 1 && match(c, sel)) out.push(c);
              walk(c);
            }
          };
          walk(this);
          return out;
        }
      };
      return el;
    };
    const doc = {
      documentElement: makeSimpleEl('html'),
      head: makeSimpleEl('head'),
      body: makeSimpleEl('body'),
      createElement: (t) => makeSimpleEl(t),
      createElementNS: (_ns, t) => makeSimpleEl(t),
      createTextNode: (t) => ({ nodeType: 3, textContent: String(t), parentNode: null, remove() {} }),
      addEventListener() {},
      removeEventListener() {},
      querySelector(s) { return this.documentElement.querySelector(s); },
      querySelectorAll(s) { return this.documentElement.querySelectorAll(s); }
    };
    doc.documentElement.appendChild(doc.head);
    doc.documentElement.appendChild(doc.body);

    const sidebarOuter = makeSimpleEl('nav');
    sidebarOuter.setAttribute('role', 'navigation');
    sidebarOuter.setAttribute('aria-label', 'Sidebar');
    sidebarOuter._rect = { left: 0, top: 0, width: 456, height: 900, right: 456, bottom: 900 };
    const navItems = makeSimpleEl('div');
    navItems.setAttribute('data-testid', 'sidebar-navigation-items');
    const pluginRow = makeSimpleEl('div');
    const pluginsBtn = makeSimpleEl('button');
    pluginsBtn.setAttribute('data-testid', 'plugins-button');
    pluginRow.appendChild(pluginsBtn);
    navItems.appendChild(pluginRow);
    sidebarOuter.appendChild(navItems);
    doc.body.appendChild(sidebarOuter);

    const resizeObservers = [];
    class MockResizeObserver {
      constructor(cb) {
        this.cb = cb;
        this.observed = new Set();
        this.disconnected = false;
        resizeObservers.push(this);
      }
      observe(el) { this.observed.add(el); }
      disconnect() { this.observed.clear(); this.disconnected = true; }
      trigger() { this.cb([]); }
    }

    const sidebarSandbox = {
      document: doc,
      window: { innerWidth: 1440, innerHeight: 900, addEventListener() {}, removeEventListener() {} },
      location: { pathname: '/c/demo' },
      ResizeObserver: MockResizeObserver,
      setTimeout: (fn) => ({ _fn: fn, unref() {} }),
      clearTimeout() {},
      Promise,
      __tiangongNative: {
        active: true,
        callHost: async () => ({}),
        onEvent: () => () => {},
        registerCleanup: () => () => {},
        registerOwnNode: () => () => {},
        registerSync: () => () => {}
      }
    };
    sidebarSandbox.globalThis = sidebarSandbox;
    vm.runInNewContext(sidebarBuilt.outputFiles[0].text, sidebarSandbox);

    assert.equal(navItems.children.length, 2, '仅有 [data-testid="plugins-button"] 时也应成功挂载天工入口');
    assert.equal(navItems.children[1].getAttribute('data-testid'), 'tiangong-sidebar-trigger');

    // 打开降级覆层，确认 456px 侧栏宽度测算精准（旧 440 上限会回退 260），且 ResizeObserver 拖拽重算生效
    sidebarSandbox.__tiangongNative.panel.open();
    const overlayEl = doc.body.querySelector('[data-testid="tiangong-fallback-overlay"]');
    assert.ok(overlayEl);
    assert.equal(overlayEl.style.left, '456px');
    assert.ok(resizeObservers.length >= 1 && resizeObservers[0].observed.has(sidebarOuter));

    sidebarOuter._rect = { left: 0, top: 0, width: 488, height: 900, right: 488, bottom: 900 };
    resizeObservers[0].trigger();
    assert.equal(overlayEl.style.left, '488px', '拖拽侧栏至 488px 时 ResizeObserver 应同步更新覆层左边界');

    sidebarSandbox.__tiangongNative.panel.dispose();
    assert.equal(resizeObservers[0].disconnected, true, 'dispose 必须断开侧栏 ResizeObserver');

    // --- C. overview-client.js + session-tabs.js: Worktree 分叉 URI 优先级、云端 Remote Agents 避让、Redux BYOK 推送、Fork 工具条与横幅避让 ---
    const overviewSrc = readFileSync(join(ROOT_DIR, 'src/sidecar/overview-client.js'), 'utf8');
    const tabsBuilt = await esbuild.build({
      entryPoints: [join(ROOT_DIR, 'src/sidecar/session-tabs.js')],
      bundle: true,
      platform: 'browser',
      format: 'iife',
      target: 'es2022',
      define: {
        __TIANGONG_VERSION__: JSON.stringify('0.14.1'),
        __TIANGONG_LOGO_AST__: JSON.stringify(['svg', { viewBox: '0 0 16 16' }, []]),
        __TIANGONG_SESSION_VIEWS_CSS__: JSON.stringify('')
      },
      write: false,
      minify: false
    });

    const rpcLog = [];
    const storeListeners = new Set();
    let reduxState = {
      userStatus: { isUsingLocalGeminiApiKey: true },
      multiConvoLayout: {
        focusedPaneId: 'pane-right',
        rootNode: {
          type: 'split',
          children: [
            { type: 'leaf', id: 'pane-left', cascadeId: 'conv-src-1' },
            { type: 'leaf', id: 'pane-right', cascadeId: 'conv-wt-2' }
          ]
        }
      },
      trajectorySummaries: {
        summaries: {
          'conv-src-1': {
            title: '原会话',
            cloud: false,
            workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/OriginRepo' }]
          },
          'conv-wt-2': {
            title: 'Worktree 分叉',
            cloud: false,
            trajectoryType: 22,
            forkParentConversationId: 'conv-src-1',
            trajectoryMetadata: {
              environmentId: 'env-local-worktree-123',
              workspaceUris: ['file:///C:/Users/Test/.gemini/antigravity/worktrees/OriginRepo/wt-1']
            },
            workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/OriginRepo' }]
          },
          'conv-cloud-3': {
            title: '云端远程会话',
            cloud: true,
            trajectoryMetadata: { environmentId: 'env-cloud-999' },
            workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/OriginRepo' }]
          }
        },
        externalSummaries: {}
      }
    };
    const mockStore = {
      getState: () => reduxState,
      subscribe: (fn) => {
        storeListeners.add(fn);
        return () => storeListeners.delete(fn);
      },
      emit() { for (const fn of storeListeners) fn(); }
    };

    const doc2 = {
      documentElement: makeSimpleEl('html'),
      head: makeSimpleEl('head'),
      body: makeSimpleEl('body'),
      title: 'Antigravity',
      createElement: (t) => makeSimpleEl(t),
      createElementNS: (_ns, t) => makeSimpleEl(t),
      createTextNode: (t) => ({ nodeType: 3, textContent: String(t), parentNode: null, remove() {} }),
      createDocumentFragment() {
        const frag = makeSimpleEl('#frag');
        return frag;
      },
      addEventListener() {},
      removeEventListener() {},
      getElementById(id) { return this.documentElement.querySelector('#' + id); },
      querySelector(s) { return this.documentElement.querySelector(s); },
      querySelectorAll(s) { return this.documentElement.querySelectorAll(s); }
    };
    doc2.documentElement.appendChild(doc2.head);
    doc2.documentElement.appendChild(doc2.body);

    const rootDiv = makeSimpleEl('div');
    rootDiv.setAttribute('id', 'root');
    rootDiv['__reactFiber$mock'] = {
      tag: 10,
      memoizedProps: { value: { store: mockStore }, store: mockStore },
      return: null
    };
    const titlebar = makeSimpleEl('div');
    const titlebarAnchor = makeSimpleEl('button');
    titlebarAnchor.setAttribute('data-testid', 'titlebar-more-actions');
    titlebarAnchor._rect = { left: 900, top: 8, width: 24, height: 24, right: 924, bottom: 32 };
    titlebar.appendChild(titlebarAnchor);
    rootDiv.appendChild(titlebar);

    const hostPane = makeSimpleEl('div');
    hostPane.setAttribute('data-testid', 'overview-panel-host');
    hostPane._rect = { left: 260, top: 40, width: 900, height: 800, right: 1160, bottom: 840 };
    const chatPane = makeSimpleEl('div');
    chatPane.setAttribute('data-testid', 'chat-main-pane');
    chatPane._rect = { left: 260, top: 40, width: 640, height: 800, right: 900, bottom: 840 };

    // Forked from 横幅位于 chatPane 顶部 36px
    const forkBanner = makeSimpleEl('div');
    forkBanner.setAttribute('data-testid', 'forked-from-banner');
    forkBanner.textContent = 'Forked from 原会话';
    forkBanner._rect = { left: 260, top: 40, width: 640, height: 36, right: 900, bottom: 76 };
    chatPane.appendChild(forkBanner);

    // 助手回复 + v2.39.0 [data-testid="cascade-system-message-toolbar"]（含 Fork Conversation 按钮）
    const turnBox = makeSimpleEl('div');
    const respNode = makeSimpleEl('div');
    respNode.setAttribute('data-testid', 'agent-response');
    const toolbar = makeSimpleEl('div');
    toolbar.setAttribute('data-testid', 'cascade-system-message-toolbar');
    const forkBtn = makeSimpleEl('button');
    forkBtn.setAttribute('aria-label', 'Fork Conversation');
    toolbar.appendChild(forkBtn);
    turnBox.appendChild(respNode);
    turnBox.appendChild(toolbar);
    chatPane.appendChild(turnBox);

    const overviewPanel = makeSimpleEl('div');
    overviewPanel.setAttribute('data-testid', 'overview-panel');
    overviewPanel._rect = { left: 900, top: 40, width: 260, height: 800, right: 1160, bottom: 840 };
    hostPane.appendChild(chatPane);
    hostPane.appendChild(overviewPanel);
    rootDiv.appendChild(hostPane);
    doc2.body.appendChild(rootDiv);

    const loc = { pathname: '/forked/conv-src-1/conv-wt-2' };
    const sb2 = {
      document: doc2,
      window: { innerWidth: 1440, innerHeight: 900, addEventListener() {}, removeEventListener() {} },
      location: loc,
      history: {
        pushState(_s, _t, url) { loc.pathname = String(url); },
        replaceState(_s, _t, url) { loc.pathname = String(url); }
      },
      getComputedStyle: () => ({ display: 'flex', flexDirection: 'row', position: 'relative', visibility: 'visible' }),
      setTimeout: (fn) => ({ _fn: fn, unref() {} }),
      clearTimeout() {},
      setInterval: () => ({ unref() {} }),
      clearInterval() {},
      Promise,
      __tiangongHost(raw) {
        const msg = JSON.parse(raw);
        rpcLog.push(msg);
        let result = {};
        if (msg.method === 'servers.ping') result = { ok: true, settings: { enabled: true, globalEnabled: true } };
        else if (msg.method === 'servers.list') result = { workspaceRoot: msg.params.workspaceRoot, servers: [], detected: [], otherRunning: [] };
        else if (msg.method === 'panel.reportHostByokState') result = { ok: true, changed: true };
        else if (msg.method === 'insights.sessionOverviewCard') result = { found: false };
        else if (msg.method === 'insights.session') result = { found: false };
        queueMicrotask(() => {
          sb2.__tiangongReceive?.({ type: 'response', id: msg.id, ok: true, result });
        });
      }
    };
    sb2.globalThis = sb2;

    vm.runInNewContext(overviewSrc, sb2);
    vm.runInNewContext(tabsBuilt.outputFiles[0].text, sb2);
    await new Promise((r) => setTimeout(r, 20));

    // 1. 验证 Worktree 分叉 URI 优先取 trajectoryMetadata.workspaceUris，且本地 environmentId 不误判为云端
    const ovState = sb2.__tiangongNative.getState();
    assert.equal(ovState.conversationId, 'conv-wt-2');
    assert.equal(ovState.isCloudRemote, false, '本地 Worktree 分叉虽带 environmentId 但 cloud:false 不得判为云端');
    assert.equal(ovState.workspaceRoot, 'C:/Users/Test/.gemini/antigravity/worktrees/OriginRepo/wt-1');
    assert.ok(overviewPanel.querySelector('[data-tiangong-root="dev-servers"]'), '本地 Worktree 分叉应正常挂载服务器区块');

    // 2. 验证 Redux BYOK 自动推送 panel.reportHostByokState
    const byokPushes = rpcLog.filter((m) => m.method === 'panel.reportHostByokState');
    assert.equal(byokPushes.length, 1);
    assert.equal(byokPushes[0].params.active, true);
    assert.equal(byokPushes[0].params.source, 'host_redux');

    // 3. 验证 Fork Conversation 工具条挂入 Context Jump 按钮，且打开上下文覆层时避让 Forked from 横幅（top=36px）
    assert.ok(toolbar.querySelector('[data-tiangong-root="session-ctx-jump"]'), '应兼容挂载到 cascade-system-message-toolbar');
    sb2.__tiangongNative.sessionTabs.setActiveTab('context');
    const ctxOverlay = chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    assert.ok(ctxOverlay);
    assert.equal(ctxOverlay.style.top, '36px', '上下文覆层应自动避让 36px 高的 Forked from 横幅');

    // 4. 切换到云端 Remote Agents 会话（cloud: true）：隐藏服务器区块、隐藏三 Tab 与概览卡、停止本地轮询
    const rpcCountBeforeCloud = rpcLog.length;
    loc.pathname = '/c/conv-cloud-3';
    sb2.__tiangongNative.refresh();
    await new Promise((r) => setTimeout(r, 20));

    const ovCloudState = sb2.__tiangongNative.getState();
    assert.equal(ovCloudState.conversationId, 'conv-cloud-3');
    assert.equal(ovCloudState.isCloudRemote, true);
    assert.equal(overviewPanel.querySelector('[data-tiangong-root="dev-servers"]'), null, '云端会话应静默隐藏本地服务器区块');

    const tabsCloudState = sb2.__tiangongNative.sessionTabs.getState();
    assert.equal(tabsCloudState.isCloudRemote, true);
    assert.equal(tabsCloudState.tabbarMode, 'none', '云端会话应隐藏三 Tab 胶囊');
    assert.equal(overviewPanel.querySelector('[data-tiangong-root="session-ctx-ovcard"]'), null, '云端会话应隐藏上下文概览卡');

    const newRpcsOnCloud = rpcLog.slice(rpcCountBeforeCloud).filter((m) =>
      m.method === 'servers.list' || m.method.startsWith('insights.')
    );
    assert.equal(newRpcsOnCloud.length, 0, '云端会话不得发起任何本地 servers.list 或 insights.* RPC');

    sb2.__tiangongNative.dispose();
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// 测试 5：P1/P2 收口（Plugins 1.1.0 归因、默认快捷键避让与旧配置保留、relay-cli 沙箱提示、技能正文同步）
// ============================================================================
test('v2.39.0 P1/P2 收口：Plugins 1.1.0 目录扫描、默认 Ctrl+Alt+K、relay-cli 沙箱提示与技能正文同步', async () => {
  const env = createIsolatedEnv('tg-v239-p1p2-');
  try {
    // 1. Agent Plugins 1.1.0：全局 .antigravity-plugin/.gemini-plugin 与工作区 .agents/plugins
    const configRoot = join(env.root, 'gemini-config');
    const p1Dir = join(configRoot, 'plugins', 'ext-agy');
    mkdirSync(join(p1Dir, '.antigravity-plugin'), { recursive: true });
    writeFileSync(join(p1Dir, '.antigravity-plugin', 'plugin.json'), JSON.stringify({ name: 'ext-agy' }), 'utf8');
    writeFileSync(join(p1Dir, 'mcp_config.json'), JSON.stringify({ mcpServers: { 'agy-srv': { command: 'node' } } }), 'utf8');

    const p2Dir = join(configRoot, 'plugins', 'ext-gem');
    mkdirSync(join(p2Dir, '.gemini-plugin'), { recursive: true });
    writeFileSync(join(p2Dir, '.gemini-plugin', 'plugin.json'), JSON.stringify({ name: 'ext-gem' }), 'utf8');
    writeFileSync(join(p2Dir, 'mcp_config.json'), JSON.stringify({ mcpServers: { 'gem-srv': { command: 'node' } } }), 'utf8');

    const wsPluginDir = join(env.workspaceRoot, '.agents', 'plugins', 'ws-local-plug');
    mkdirSync(join(wsPluginDir, '.antigravity-plugin'), { recursive: true });
    writeFileSync(join(wsPluginDir, '.antigravity-plugin', 'plugin.json'), JSON.stringify({ name: 'ws-local-plug' }), 'utf8');
    writeFileSync(join(wsPluginDir, 'mcp_config.json'), JSON.stringify({ mcpServers: { 'ws-srv': { command: 'node' } } }), 'utf8');

    const scanRes = scanPrefixFingerprintsOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      configRoot,
      workspaceRoot: env.workspaceRoot
    });
    assert.equal(scanRes.ok, true);
    const toolSources = discoverLocalToolSources({
      appDataDir: env.appDataDir,
      configRoot,
      workspaceRoot: env.workspaceRoot
    });
    assert.ok(toolSources.mcpServers.includes('agy-srv'), '应识别 .antigravity-plugin/plugin.json 插件的 MCP');
    assert.ok(toolSources.mcpServers.includes('gem-srv'), '应识别 .gemini-plugin/plugin.json 插件的 MCP');
    assert.ok(toolSources.mcpServers.includes('ws-srv'), '应识别工作区 .agents/plugins/ 插件的 MCP');

    // 2. 新装默认 Ctrl+Alt+K，老用户已持久化 Ctrl+Shift+K 完整保留
    assert.equal(loadSettings({ dataDir: env.dataDir }).modules.insights.contextModalShortcut, 'Ctrl+Alt+K');
    saveSettings({ modules: { insights: { contextModalShortcut: 'Ctrl+Shift+K' } } }, { dataDir: env.dataDir });
    assert.equal(loadSettings({ dataDir: env.dataDir }).modules.insights.contextModalShortcut, 'Ctrl+Shift+K');

    // 3. relay-cli handoff 在缺少本机 LS 环境变量时给出 v2.39+ 终端沙箱网络隔离排查提示
    const charterFile = join(env.workspaceRoot, 'DOC.md');
    writeFileSync(charterFile, '# Doc\n', 'utf8');
    initRelayState({
      workspaceRoot: env.workspaceRoot,
      projectTitle: 'Sandbox Hint Test',
      charterFiles: ['DOC.md'],
      stages: ['S1:第一阶段', 'S2:第二阶段'],
      conversationId: 'conv-cli-sandbox',
      dataDir: env.dataDir
    });
    const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const prevToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
    delete process.env.ANTIGRAVITY_LS_ADDRESS;
    delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    let capturedOut = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => {
      capturedOut += String(chunk);
      return true;
    };
    try {
      const code = await runRelayCli([
        'handoff',
        '--workspace', env.workspaceRoot,
        '--conversation', 'conv-cli-sandbox',
        '--data-dir', env.dataDir,
        '--app-data-dir', env.appDataDir,
        '--allow-dirty'
      ]);
      assert.equal(code, 1);
      const parsed = JSON.parse(capturedOut);
      assert.equal(parsed.ok, false);
      assert.match(parsed.message || parsed.error || '', /沙箱|127\.0\.0\.1|回环|环回/);
    } finally {
      process.stdout.write = origWrite;
      if (prevAddr !== undefined) process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
      if (prevToken !== undefined) process.env.ANTIGRAVITY_CSRF_TOKEN = prevToken;
    }

    // 4. 技能正文同步校验
    const flowSkill = readFileSync(join(ROOT_DIR, 'skills/flow-image/SKILL.md'), 'utf8');
    const relaySkill = readFileSync(join(ROOT_DIR, 'skills/relay/SKILL.md'), 'utf8');
    assert.match(flowSkill, /Google Workspace/);
    assert.match(flowSkill, /Save Image/);
    assert.match(relaySkill, /Conversation Forking|会话分叉/);
  } finally {
    env.cleanup();
  }
});

// ============================================================================
// 测试 6：存量升级自动回洗（v0.13.3/v0.14.0 已入账旧分叉在指纹未变时自动去重重算）
// ============================================================================
test('v0.14.1 存量旧分叉自动回洗：指纹未变时自动扣减旧双倍账本切片并回洗 7 天缓存统计且幂等', () => {
  const env = createIsolatedEnv('tg-v239-fork-backwash-');
  try {
    const now = Date.now();
    const staleMtimeSec = Math.floor((now - 180_000) / 1000);
    const tPre1 = now - 900_000;
    const tPre2 = now - 840_000;
    const tFork = now - 300_000;
    const tPost1 = now - 240_000;
    const tPost2 = now - 200_000;

    const parentId = 'conv-bw-parent';
    const forkId = 'conv-bw-fork';
    const wsUri = `file:///${env.workspaceRoot.replace(/\\/g, '/')}`;

    const preGens = [
      { stepIndex: 1, tsMs: tPre1, inputTokens: 80000, outputTokens: 2000, cacheReadTokens: 0 },
      { stepIndex: 3, tsMs: tPre2, inputTokens: 100000, outputTokens: 2500, cacheReadTokens: 78000 }
    ];
    const parentDbPath = join(env.appDataDir, 'conversations', `${parentId}.db`);
    createConvDb(parentDbPath, {
      trajectoryCreatedAtMs: tPre1 - 5000,
      steps: [
        { stepIndex: 0, stepType: 1 },
        { stepIndex: 1, stepType: 2 },
        { stepIndex: 2, stepType: 1 },
        { stepIndex: 3, stepType: 2 }
      ],
      gens: preGens
    });

    const noticeBuf = buildForkNoticeStepPayload('<fork_notice>Conversation Forked at step 3</fork_notice>');
    const forkDbPath = join(env.appDataDir, 'conversations', `${forkId}.db`);
    createConvDb(forkDbPath, {
      trajectoryCreatedAtMs: tFork,
      parentRefs: [{ cutoffStepIdx: 3, parentId }],
      steps: [
        { stepIndex: 0, stepType: 1 },
        { stepIndex: 1, stepType: 2 },
        { stepIndex: 2, stepType: 1 },
        { stepIndex: 3, stepType: 2 },
        { stepIndex: 4, stepType: 101, payload: noticeBuf },
        { stepIndex: 5, stepType: 1 },
        { stepIndex: 6, stepType: 2 },
        { stepIndex: 7, stepType: 1 },
        { stepIndex: 8, stepType: 2 }
      ],
      gens: [
        ...preGens,
        { stepIndex: 6, tsMs: tPost1, inputTokens: 110000, outputTokens: 1500, cacheReadTokens: 0 },
        { stepIndex: 8, tsMs: tPost2, inputTokens: 115000, outputTokens: 1200, cacheReadTokens: 108000 }
      ]
    });

    // 把 DB mtime 设为 3 分钟前，确保超出 RECENT_WRITE_GRACE_MS，不靠热写窗口触发重扫
    utimesSync(parentDbPath, staleMtimeSec, staleMtimeSec);
    utimesSync(forkDbPath, staleMtimeSec, staleMtimeSec);

    const logDir = join(env.appDataDir, 'brain', forkId, '.system_generated', 'logs');
    mkdirSync(logDir, { recursive: true });
    const lines = [
      { step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: new Date(tPre1 - 1000).toISOString(), content: '原问题 1' },
      { step_index: 2, type: 'USER_INPUT', status: 'DONE', created_at: new Date(tPre2 - 1000).toISOString(), content: '原问题 2' },
      { step_index: 5, type: 'USER_INPUT', status: 'DONE', created_at: new Date(tPost1 - 1000).toISOString(), content: '分叉追问 1' },
      { step_index: 7, type: 'USER_INPUT', status: 'DONE', created_at: new Date(tPost2 - 1000).toISOString(), content: '分叉追问 2' }
    ];
    const transcriptPath = join(logDir, 'transcript.jsonl');
    writeFileSync(transcriptPath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

    createSummariesDb(env.appDataDir, {
      summaries: [
        { id: parentId, title: '父会话', stepCount: 4, lastModifiedMs: tPre2, workspaceUris: [wsUri] },
        { id: forkId, title: '存量旧分叉', stepCount: 9, lastModifiedMs: tPost2, workspaceUris: [wsUri], forkParentId: parentId }
      ],
      parents: [{ parentId, childId: forkId }]
    });

    // 先正常扫描一次作为真值基线，然后把 fork 条目人为篡改为「v0.13.3 升级前残留双倍状态」（指纹完全一致、forkCutoffStepIdx=-1、无 forkMigrated）
    scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    const cleanOverview = queryInsightsOverview({ range: '7d' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    const ledgerPath = join(env.dataDir, 'context-ledger.json');
    const ledgerRaw = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    const forkRec = ledgerRaw.conversations[forkId];
    assert.equal(forkRec.forkCutoffStepIdx, 3);
    assert.equal(forkRec.forkMigrated, true);

    const dateKey = Object.keys(forkRec.dailySlices)[0];
    assert.ok(dateKey, '应存在当日分叉日切片');

    // 注入模拟 v0.13.3 存量双倍脏数（保持 lastDbFingerprint / lastMtimeMs / lastTranscriptOffset 与磁盘完全一致）
    forkRec.forkCutoffStepIdx = -1;
    delete forkRec.forkMigrated;
    forkRec.postForkGenCount = 0;
    forkRec.turnsCount += 2;
    forkRec.stepsCount += 4;
    forkRec.dbStepsCount += 4;
    forkRec.estimatedCostUsd = Number((forkRec.estimatedCostUsd + 2.41).toFixed(6));
    forkRec.unexpectedDrops += 1;
    forkRec.unexpectedWasteUsd = Number((forkRec.unexpectedWasteUsd + 1.04).toFixed(4));
    forkRec.dailySlices[dateKey].calls += 2;
    forkRec.dailySlices[dateKey].turnsCount += 2;
    forkRec.dailySlices[dateKey].stepsCount += 4;
    forkRec.dailySlices[dateKey].inputTokens += 102000;
    forkRec.dailySlices[dateKey].cacheReadTokens += 78000;
    forkRec.dailySlices[dateKey].estimatedCostUsd = Number((forkRec.dailySlices[dateKey].estimatedCostUsd + 2.41).toFixed(6));
    forkRec.dailySlices[dateKey].unexpectedDrops += 1;
    forkRec.dailySlices[dateKey].unexpectedWasteUsd = Number((forkRec.dailySlices[dateKey].unexpectedWasteUsd + 1.04).toFixed(4));

    const dayBucket = ledgerRaw.dailyBuckets[dateKey];
    dayBucket.calls += 2;
    dayBucket.turnsCount += 2;
    dayBucket.stepsCount += 4;
    dayBucket.inputTokens += 102000;
    dayBucket.cacheReadTokens += 78000;
    dayBucket.estimatedCostUsd = Number((dayBucket.estimatedCostUsd + 2.41).toFixed(6));
    dayBucket.unexpectedDrops += 1;
    dayBucket.unexpectedWasteUsd = Number((dayBucket.unexpectedWasteUsd + 1.04).toFixed(4));
    writeFileSync(ledgerPath, JSON.stringify(ledgerRaw, null, 2) + '\n', 'utf8');

    // 1. 不改动任何 .db 文件，触发扫描：应自动识别并回洗存量旧分叉，恢复与干净基线完全一致
    const res1 = scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(res1.ok, true);
    assert.equal(res1.scannedFiles, 1, '仅应定点重扫 1 个存量旧分叉，不重扫非分叉父会话');
    assert.equal(res1.changed, true);

    const fixedOverview = queryInsightsOverview({ range: '7d' }, { dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(fixedOverview.kpi.calls, cleanOverview.kpi.calls, '总览 calls 应完全回洗至真值');
    assert.equal(fixedOverview.kpi.unexpectedDrops, cleanOverview.kpi.unexpectedDrops, '总览异常掉缓存应完全回洗至 0');
    assert.ok(
      Math.abs(fixedOverview.kpi.estimatedCostUsd - cleanOverview.kpi.estimatedCostUsd) < 1e-5,
      `总览费用应精确回到真值 (${fixedOverview.kpi.estimatedCostUsd} vs ${cleanOverview.kpi.estimatedCostUsd})`
    );
    const afterLedger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    assert.equal(afterLedger.conversations[forkId].forkCutoffStepIdx, 3);
    assert.equal(afterLedger.conversations[forkId].forkMigrated, true);
    assert.equal(afterLedger.conversations[forkId].postForkGenCount, 2);

    // 2. 再次扫描必须幂等（0 文件重扫，不陷入循环）
    const res2 = scanContextLedgerOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(res2.scannedFiles, 0, '回洗完成后二次扫描不得重复触发');
    assert.equal(res2.changed, false);

    // 3. 缓存监控 cache-stats.json 存量旧分叉回洗与幂等性校验（含 3 天前非分叉会话，确保回洗不丢失第 2–7 天历史小时桶）
    const older3dId = 'conv-bw-older-3d';
    const tOlder3d1 = now - 3 * 24 * 3600_000 - 60_000;
    const tOlder3d2 = now - 3 * 24 * 3600_000;
    const older3dDbPath = join(env.appDataDir, 'conversations', `${older3dId}.db`);
    createConvDb(older3dDbPath, {
      trajectoryCreatedAtMs: tOlder3d1 - 5000,
      steps: [
        { stepIndex: 0, stepType: 1 },
        { stepIndex: 1, stepType: 2 },
        { stepIndex: 2, stepType: 1 },
        { stepIndex: 3, stepType: 2 }
      ],
      gens: [
        { stepIndex: 1, tsMs: tOlder3d1, inputTokens: 60000, outputTokens: 1000, cacheReadTokens: 0 },
        { stepIndex: 3, tsMs: tOlder3d2, inputTokens: 70000, outputTokens: 1200, cacheReadTokens: 60000 }
      ]
    });
    const older3dSec = Math.floor(tOlder3d2 / 1000);
    utimesSync(older3dDbPath, older3dSec, older3dSec);

    const cleanCache = scanCacheTelemetryOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      now,
      activeWindowMs: 7 * 24 * 3600_000,
      emitEvents: false
    });
    assert.equal(cleanCache.stats.summary24h.calls, 3);
    assert.equal(cleanCache.stats.summary7d.calls, 4, '基线 7 天应包含 3 天前会话的 1 次非首轮调用');
    assert.equal(cleanCache.stats.summary24h.unexpectedDrops, 0);

    const cacheStatsPath = join(env.dataDir, 'cache-stats.json');
    const cacheRaw = JSON.parse(readFileSync(cacheStatsPath, 'utf8'));
    cacheRaw.conversations[forkId].forkCutoffStepIdx = -1;
    delete cacheRaw.conversations[forkId].forkMigrated;
    cacheRaw.hourlyBuckets[cacheRaw.hourlyBuckets.length - 1].calls += 2;
    cacheRaw.hourlyBuckets[cacheRaw.hourlyBuckets.length - 1].unexpectedDrops += 1;
    cacheRaw.hourlyBuckets[cacheRaw.hourlyBuckets.length - 1].unexpectedWasteUsd = Number(
      (cacheRaw.hourlyBuckets[cacheRaw.hourlyBuckets.length - 1].unexpectedWasteUsd + 1.04).toFixed(4)
    );
    writeFileSync(cacheStatsPath, JSON.stringify(cacheRaw, null, 2) + '\n', 'utf8');

    // 使用默认 24h activeWindowMs 触发回洗，验证 7 天历史小时桶（含 3 天前会话）被完整保留
    const backwashCache = scanCacheTelemetryOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now, emitEvents: true });
    assert.equal(backwashCache.ok, true);
    assert.equal(backwashCache.changed, true);
    assert.equal(backwashCache.stats.summary24h.calls, 3, 'cache-stats 24h 应自动回洗并去除旧双倍调用');
    assert.equal(backwashCache.stats.summary7d.calls, 4, 'cache-stats 7d 回洗必须完整保留第 2-7 天历史会话桶');
    assert.equal(backwashCache.stats.summary24h.unexpectedDrops, 0, 'cache-stats 应去除旧分叉误报的异常掉缓存');
    assert.equal(backwashCache.stats.summary24h.idleOrRestartDrops, 1);

    const afterCacheRaw = JSON.parse(readFileSync(cacheStatsPath, 'utf8'));
    assert.equal(afterCacheRaw.conversations[forkId].forkCutoffStepIdx, 3);
    assert.equal(afterCacheRaw.conversations[forkId].forkMigrated, true);

    // 二次扫描幂等
    const idleCache = scanCacheTelemetryOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now, emitEvents: false });
    assert.equal(idleCache.scannedFiles, 0, 'cache-stats 回洗完成后二次扫描不得重复触发');
    assert.equal(idleCache.changed, false);
  } finally {
    env.cleanup();
  }
});
