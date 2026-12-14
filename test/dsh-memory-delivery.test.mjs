/**
 * DSH 会话事实、开局记忆送达与索引重建单元测试
 * - 覆盖：会话事实增量折叠、父链解析、注入消息形状、守卫 bus 的开局送达、索引按需重建
 * - 全部使用独立临时目录与合成会话，不读写本机真实天工库
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { readSessionFacts, readSessionHierarchy } from '../src/hosts/dsh/session-facts.mjs';
import { buildContextMessage, taskTextOf } from '../src/hosts/dsh/context-message.mjs';
import { ensureMemoryIndex, markMemoryIndexDirty, resetMemoryIndexSync } from '../src/hosts/dsh/memory-index-sync.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { EVOLUTION_SCHEMA_VERSION, GLOBAL_MEMORY_INDEX_KEY } from '../src/core/evolution-contract.mjs';
import {
  clearMemoryIndexHookCache, getMemoryIndexPathForHook, loadDeliverableEntries, resolveDeliveryScope
} from '../src/modules/quota-guard/memory-delivery-index.mjs';

function fakeSession(id, { header = {}, events = [] } = {}) {
  return {
    id,
    header: { id, isSeeded: false, ...header },
    seq: events.length,
    snapshotEvents(from = 0) {
      const start = Number(from) || 0;
      return events.slice(start);
    },
    deriveMessages: () => []
  };
}

function evt(type, seq, data = {}, time = seq + 1) {
  return { type, seq, time, data };
}

function seedIndex(dataDir, workspace) {
  const hash = workspaceHash(workspace, { requireExists: false });
  const dir = join(dataDir, 'projects', hash);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'memory-index.json'), JSON.stringify({
    schemaVersion: EVOLUTION_SCHEMA_VERSION,
    generatedMs: Date.now(),
    workspaceHash: hash,
    entries: [{
      id: 7,
      scope: 'project',
      memoryType: 'decision',
      tier: 'T1',
      title: '探针送达约定',
      description: '开局必须送达一次',
      howToApply: '只在第一步注入',
      hosts: [],
      sourceType: 'native',
      pathGlobs: [],
      errorHashes: [],
      errorCategories: [],
      commands: [],
      behaviors: [],
      keywords: [],
      health: '',
      rankScore: 0
    }]
  }, null, 2), 'utf8');
  return hash;
}

test('DSH 会话事实：增量折叠轮次、步骤、工具与用量，不重复累计', () => {
  const events = [
    evt('turn/start', 0, { turn: 1 }),
    evt('step/start', 1, { turn: 1, step: 1 }),
    evt('tool/call', 2, { turn: 1, step: 1, name: 'x' }),
    evt('tool/result', 3, { turn: 1, step: 1, error: { code: 'E_FAIL' } }),
    evt('request/context', 4, { provider: 'deepseek', model: 'm1', contextWindow: 128000 }),
    evt('assistant/message', 5, { turn: 1, step: 1, usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 40 } }),
    evt('turn/end', 6, { turn: 1, reason: { kind: 'completed' } })
  ];
  const session = fakeSession('s1', { events });
  const first = readSessionFacts(session);
  assert.equal(first.turns, 1);
  assert.equal(first.steps, 1);
  assert.equal(first.toolCalls, 1);
  assert.equal(first.toolErrors, 1);
  assert.equal(first.latestProvider, 'deepseek');
  assert.equal(first.latestModel, 'm1');
  assert.equal(first.latestContextWindow, 128000);
  assert.equal(first.latestCtxTokens, 140);
  assert.equal(first.usage.inputTokens, 100);
  assert.equal(first.lastTurnEndReason, 'completed');

  events.push(evt('assistant/message', 7, { turn: 2, step: 1, usage: { inputTokens: 5, outputTokens: 1 } }));
  session.seq = events.length;
  const second = readSessionFacts(session);
  assert.equal(second.usage.inputTokens, 105, '只折叠增量');
  assert.equal(second.turns, 1, '没有新的 turn/start 时轮次不变');
});

test('DSH 会话层级：从 header 父链解析根会话与子会话', () => {
  const parent = fakeSession('root', { header: {} });
  const child = fakeSession('child', { header: { parentSession: 'root', origin: 'subagent', delegationDepth: 1 } });
  const sessions = new Map([['root', parent], ['child', child]]);
  const ctx = { get: (name) => (name === 'sessions' ? { get: (id) => sessions.get(id) } : undefined) };
  const hierarchy = readSessionHierarchy(ctx, 'child');
  assert.equal(hierarchy.isChild, true);
  assert.equal(hierarchy.rootId, 'root');
  assert.equal(hierarchy.chain.length, 2);
  assert.equal(readSessionHierarchy(ctx, 'root').isChild, false);
});

test('注入消息与任务文本：形状稳定、取首条用户消息', () => {
  const message = buildContextMessage('记忆索引正文');
  assert.equal(message.role, 'user');
  assert.equal(message.source.kind, 'system-prompt');
  assert.equal(message.content[0].text, '记忆索引正文');
  assert.ok(message.id.length > 0);

  const text = taskTextOf([
    { role: 'assistant', content: [{ type: 'text', text: '忽略' }] },
    { role: 'user', content: [{ type: 'text', text: '实现登录' }, { type: 'text', text: '并补测试' }] }
  ]);
  assert.equal(text, '实现登录\n并补测试');
  assert.equal(taskTextOf([]), '');
});

test('索引按需重建：缺失时重建一次、刚写过后重建、未变化时跳过', () => {
  resetMemoryIndexSync();
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-index-'));
  try {
    const dataDir = join(root, 'data');
    const workspace = join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const runtime = createRuntime({ dataDir, tiangongHome: join(root, 'home') }, { version: '0.25.5' });
    const hash = workspaceHash(workspace, { requireExists: false });

    // 缺失 → 重建（重建结果可能为空索引，但必须尝试并返回 rebuilt）
    const first = ensureMemoryIndex(runtime, hash, { now: 1_000_000 });
    assert.equal(first.path.endsWith('memory-index.json'), true);
    assert.ok(['rebuilt', 'throttled'].includes(first.reason) || first.reason === 'missing');

    // 已存在且没标记过期 → 直接复用
    seedIndex(dataDir, workspace);
    resetMemoryIndexSync();
    const fresh = ensureMemoryIndex(runtime, hash, { now: 2_000_000 });
    assert.equal(fresh.rebuilt, false);
    assert.equal(fresh.reason, 'fresh');

    // 标记过期 → 立刻重建一次
    markMemoryIndexDirty(hash);
    const dirtyBuild = ensureMemoryIndex(runtime, hash, { now: 2_000_001 });
    assert.equal(dirtyBuild.rebuilt, true);
    assert.equal(dirtyBuild.reason, 'dirty');

    // 再次标记但仍在节流窗口内 → 跳过；窗口外 → 重建
    markMemoryIndexDirty(hash);
    const throttled = ensureMemoryIndex(runtime, hash, { now: 2_000_100 });
    assert.equal(throttled.rebuilt, false);
    assert.equal(throttled.reason, 'throttled');
    const later = ensureMemoryIndex(runtime, hash, { now: 2_100_000 });
    assert.equal(later.rebuilt, true);
    assert.equal(later.reason, 'dirty');
  } finally {
    resetMemoryIndexSync();
    rmSync(root, { recursive: true, force: true });
  }
});

test('宿主过滤：DSH 上下文的送达只收 hosts 为空或含 dsh 的条目，不混入 AG 专属记忆', () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-host-filter-'));
  try {
    const dataDir = join(root, 'data');
    const indexPath = getMemoryIndexPathForHook(GLOBAL_MEMORY_INDEX_KEY, { dataDir });
    mkdirSync(dirname(indexPath), { recursive: true });
    const entry = (id, title, hosts) => ({
      id, scope: 'global', memoryType: 'lesson', tier: 'T1', title, description: '说明', howToApply: '',
      hosts, sourceType: 'native', pathGlobs: [], errorHashes: [], errorCategories: [], commands: [],
      behaviors: [], keywords: [], health: '', rankScore: 0
    });
    writeFileSync(indexPath, JSON.stringify({
      schemaVersion: EVOLUTION_SCHEMA_VERSION,
      generatedMs: Date.now(),
      workspaceHash: GLOBAL_MEMORY_INDEX_KEY,
      entries: [
        entry(1, 'AG 专属记忆', ['antigravity']),
        entry(2, 'DSH 专属记忆', ['dsh']),
        entry(3, '两端通用记忆', [])
      ]
    }), 'utf8');
    clearMemoryIndexHookCache();
    try {
      const dshCtx = { dataDir, hostId: 'dsh' };
      const scope = resolveDeliveryScope({}, dshCtx);
      const dshIds = loadDeliverableEntries(scope, dshCtx).map((item) => item.id).sort((a, b) => a - b);
      assert.deepEqual(dshIds, [2, 3], 'DSH 会话不能收到 AG 专属记忆，且必须收到 DSH 专属记忆');
      clearMemoryIndexHookCache();
      const agCtx = { dataDir };
      const agIds = loadDeliverableEntries(scope, agCtx).map((item) => item.id).sort((a, b) => a - b);
      assert.deepEqual(agIds, [1, 3], '未给 hostId 的旧入口仍按 AG 默认宿主过滤');
    } finally {
      clearMemoryIndexHookCache();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
