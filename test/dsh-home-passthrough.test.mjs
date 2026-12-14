/**
 * 共享库根必须被透传：独立数据目录 + 自定义共享根时，
 * 重建送达索引只能读该共享根里的库，不能回落到环境变量解析的默认根。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ensureMemoryIndex, resetMemoryIndexSync } from '../src/hosts/dsh/memory-index-sync.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';
import { saveMemory } from '../src/core/memory-service.mjs';
import { listMemoryEvents, listMemoryFileHistory, listProjectMemories, readWorkspaceMeta } from '../src/core/evolution-store.mjs';
import { insertFrictionSignals, openEvolutionDb } from '../src/core/evolution-store.mjs';
import { applyInboxProposalDecision, runDeterministicMining } from '../src/core/evolution-engine.mjs';
import { createMemoryConsole } from '../src/hosts/dsh/memory-console.mjs';
import { resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { registerMemoryTools } from '../src/hosts/dsh/tools/memory.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { readMemoryIndexForHook, clearMemoryIndexHookCache } from '../src/modules/quota-guard/memory-delivery-index.mjs';

test('索引重建按宿主的共享库根读取，不落到环境变量默认根', () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-home-pass-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const explicitHome = join(root, 'explicit-home');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(explicitHome, { recursive: true });

  try {
    // 记忆写进「显式共享根」。
    const defaultHome = resolveTiangongHomeForData({ dataDir });
    const saved = saveMemory({
      type: 'project',
      title: '显式共享根记忆',
      body: '只应出现在显式共享根的库里。',
      why: '验证透传。',
      howToApply: '透传测试。',
      scope: 'project',
      workspaceRoot: workspace
    }, { dataDir, tiangongHome: explicitHome, actor: 'model', source: 'test' });
    assert.equal(saved.ok, true, saved.message);

    const hash = workspaceHash(workspace, { requireExists: false });
    const runtime = createRuntime({ dataDir, tiangongHome: explicitHome, workspace }, { version: '0.25.5' });
    assert.equal(runtime.host.tiangongHome, explicitHome, '运行时必须记住显式共享根');

    resetMemoryIndexSync();
    clearMemoryIndexHookCache();
    // 删掉已有索引，模拟「共享库刚被另一端改过、本端还没同步」。
    rmSync(join(dataDir, 'projects', hash, 'memory-index.json'), { force: true });
    const ensured = ensureMemoryIndex(runtime, hash, { now: Date.now() });
    assert.equal(ensured.rebuilt, true);

    clearMemoryIndexHookCache();
    const index = readMemoryIndexForHook(hash, { dataDir });
    assert.ok(index, '重建后索引必须可读');
    const titles = index.entries.map((item) => item.title);
    assert.ok(titles.includes('显式共享根记忆'), `索引必须来自显式共享根，实际 ${titles.join('、') || '（空）'}`);

    // 默认根下不应出现这份索引对应的库（证明没有回落到默认根）。
    assert.equal(existsSync(join(defaultHome, 'db', 'evolution.db')), false, '不得写进默认共享根');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('显式共享根：DSH 记忆工具保存、读取、检索、修订、删除都命中同一共享库', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-home-tools-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const explicitHome = join(root, 'explicit-home');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(explicitHome, { recursive: true });
  try {
    const registered = new Map();
    const ctx = {
      tools: {
        register(def) {
          registered.set(def.name, def);
          return () => registered.delete(def.name);
        }
      }
    };
    // 登记前先算一次「未绑定」的默认根：创建 runtime 后该 dataDir 会绑定到 explicitHome。
    const defaultHome = resolveTiangongHomeForData(dataDir);
    const runtime = createRuntime({ dataDir, tiangongHome: explicitHome, workspace }, { version: '0.25.5' });
    const dispose = registerMemoryTools(ctx, runtime);
    try {
      for (const name of ['memory_save', 'memory_update', 'memory_forget', 'memory_get', 'memory_search']) {
        assert.ok(registered.has(name), `缺少记忆工具：${name}`);
      }
      const saved = await registered.get('memory_save').execute({
        type: 'project',
        title: '显式根工具链路记忆',
        body: '只在显式共享根里。',
        why: '验证透传。',
        howToApply: '显式根回归。',
        scope: 'project',
        workspaceRoot: workspace
      }, {});
      assert.match(saved.text, /记忆已保存/);
      const id = Number((saved.text.match(/#(\d+)/) || [])[1]);
      assert.ok(id > 0, saved.text);

      // 记录必须落在显式共享根的库里，而不是环境变量解析的默认根。
      const hash = workspaceHash(workspace, { requireExists: false });
      const rows = listProjectMemories({ dataDir, tiangongHome: explicitHome, ids: [id] });
      assert.equal(rows.length, 1, 'memory_save 应写入显式共享根');
      assert.equal(rows[0].title, '显式根工具链路记忆');
      const meta = readWorkspaceMeta(hash, { dataDir, tiangongHome: explicitHome });
      assert.ok(meta && meta.workspaceHash === hash, 'workspace.json 必须登记在显式共享根');
      assert.ok(String(meta.memoryDir || '').startsWith(explicitHome), 'workspace meta 应指向显式共享根');
      assert.deepEqual(readWorkspaceMeta(hash, { dataDir }), meta, '登记后只传 dataDir 的读取也命中显式共享根');

      // 保存后的送达索引必须从显式根重建出来。
      clearMemoryIndexHookCache();
      const index = readMemoryIndexForHook(hash, { dataDir });
      assert.ok(index && index.entries.some((entry) => entry.id === id), '显式根保存后重建的索引应包含该记忆');

      const got = await registered.get('memory_get').execute({ ids: [id] }, {});
      assert.match(got.text, /显式根工具链路记忆/);
      const events = listMemoryEvents(id, { dataDir, tiangongHome: explicitHome });
      assert.ok(events.some((event) => event.eventType === 'delivered'), 'memory_get 的事件账本必须写进显式根库');
      assert.ok(listMemoryEvents(id, { dataDir }).some((event) => event.eventType === 'delivered'),
        '登记后只传 dataDir 的事件读取也命中显式共享根');
      const searched = await registered.get('memory_search').execute({ query: '显式根工具链路', workspaceRoot: workspace }, {});
      assert.match(searched.text, /显式根工具链路记忆/);
      const updated = await registered.get('memory_update').execute({ id, reason: '透传验证', title: '显式根工具链路记忆（修订）' }, {});
      assert.match(updated.text, /记忆已修订/);
      const history = listMemoryFileHistory([id], { dataDir, tiangongHome: explicitHome });
      assert.ok(history.get(id) && history.get(id).files.length > 0, '修订历史中的文件来历必须能从显式根读到');
      const readBack = await registered.get('memory_get').execute({ ids: [id] }, {});
      assert.match(readBack.text, /（修订）/);
      const forgotten = await registered.get('memory_forget').execute({ id, reason: '清理透传验证' }, {});
      assert.match(forgotten.text, /记忆已删除/);
      const after = await registered.get('memory_get').execute({ ids: [id] }, {});
      assert.match(after.text, /未找到/);
      // 默认共享根（隔离开关下是 dataDir/.tiangong-home）不得出现库或记忆文件。
      assert.equal(existsSync(join(defaultHome, 'db', 'evolution.db')), false, '显式共享根操作不得在默认根建库');
      assert.equal(existsSync(join(defaultHome, 'memory')), false, '显式共享根操作不得在默认根建记忆目录');
    } finally {
      dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('显式共享根绑定：DSH 记忆台编辑/回滚/置顶/删除都走显式共享根', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-home-console-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const explicitHome = join(root, 'explicit-home');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(explicitHome, { recursive: true });
  const unboundDefault = resolveTiangongHomeForData(dataDir);
  try {
    const runtime = createRuntime({ dataDir, tiangongHome: explicitHome, workspace }, { version: '0.25.5' });
    const saved = saveMemory({
      type: 'project', title: '显式根记忆台原题', body: '用于验证记忆台的显式共享根绑定。',
      why: '回归共享根。', howToApply: '显式根记忆台测试。', scope: 'project', workspaceRoot: workspace
    }, { dataDir, actor: 'model', source: 'test' });
    assert.equal(saved.ok, true, saved.message || saved.code);
    const id = saved.id;
    assert.equal(listProjectMemories({ dataDir, ids: [id] }).length, 1, '绑定后只传 dataDir 的读取命中显式根');
    assert.equal(listProjectMemories({ dataDir, tiangongHome: explicitHome, ids: [id] }).length, 1);

    const rpc = createMemoryConsole(runtime);
    assert.ok(rpc, '记忆台适配器应可构造');
    const detail = await rpc.dispatch('evolution.getMemoryDetail', { id });
    assert.equal(detail.memory.id, id);
    const edited = await rpc.dispatch('evolution.editMemory', {
      id, title: '显式根记忆台改题', body: '用于验证记忆台的显式共享根绑定（已编辑）。', reason: '显式根编辑'
    });
    assert.equal(edited.ok, true);
    assert.equal(listProjectMemories({ dataDir, tiangongHome: explicitHome, ids: [id] })[0].title, '显式根记忆台改题');
    const detail2 = await rpc.dispatch('evolution.getMemoryDetail', { id });
    const targetRev = detail2.revisions.find((rev) => rev.after && rev.after.title === '显式根记忆台改题');
    assert.ok(targetRev, '编辑后的修订应来自显式根');
    const rolled = await rpc.dispatch('evolution.rollbackRevision', { revisionId: targetRev.id, memoryId: id });
    assert.equal(rolled.ok, true);
    assert.equal(listProjectMemories({ dataDir, tiangongHome: explicitHome, ids: [id] })[0].title, '显式根记忆台原题');
    const pinned = await rpc.dispatch('evolution.setMemoryPinned', { id, pinned: true });
    assert.equal(pinned.ok, true);
    assert.equal(listProjectMemories({ dataDir, tiangongHome: explicitHome, ids: [id] })[0].pinned, true);
    const deleted = await rpc.dispatch('evolution.deleteMemory', { id, reason: '显式根记忆台删除测试' });
    assert.equal(deleted.ok, true);
    assert.equal(listProjectMemories({ dataDir, tiangongHome: explicitHome, ids: [id] }).length, 0);
    assert.equal(existsSync(join(unboundDefault, 'db', 'evolution.db')), false, '记忆台操作不得在默认根建库');
    assert.equal(existsSync(join(unboundDefault, 'memory')), false, '记忆台操作不得在默认根建记忆目录');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('显式共享根绑定：确定性挖掘与收件箱审批读写的都是显式根库', () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-home-mining-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const explicitHome = join(root, 'explicit-home');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(explicitHome, { recursive: true });
  const unboundDefault = resolveTiangongHomeForData(dataDir);
  try {
    const runtime = createRuntime({ dataDir, tiangongHome: explicitHome, workspace }, { version: '0.25.5' });
    const wsHash = workspaceHash(workspace, { requireExists: false });
    const now = Date.parse('2026-12-10T12:00:00Z');
    const rows = [1, 2, 3].map((n) => ({
      uid: `tg-home-bind-${n}`,
      ts: now - 4000 + n * 1000,
      workspaceHash: wsHash,
      conversationId: `conv-home-${n}`,
      signalType: 'cmd_fail_then_fix',
      target: 'npm test | Missing build output',
      fingerprint: 'fp-home-bind',
      payload: { failedCommand: 'npm test', successCommand: 'npm run build && npm test', program: 'npm', errorSummary: 'Missing build output' }
    }));
    insertFrictionSignals(rows, { dataDir, now, skipIfLocked: false });
    let proposalId = 0;
    const probe = openEvolutionDb({ dataDir, tiangongHome: explicitHome, readOnly: true });
    try {
      assert.equal(probe.prepare("SELECT COUNT(*) AS c FROM friction_signals WHERE fingerprint = 'fp-home-bind'").get().c, 3, '信号必须写进显式根库');
      const mining = runDeterministicMining({ dataDir, workspaceHash: wsHash, now });
      assert.equal(mining.r1.proposalsCreated, 1);
      const row = probe.prepare("SELECT id FROM evolution_inbox WHERE workspace_hash = ? AND target_kind = 'memory_private' ORDER BY id DESC LIMIT 1").get(wsHash);
      proposalId = Number(row?.id || 0);
    } finally {
      probe.close();
    }
    assert.ok(proposalId > 0, '挖掘提案必须写进显式根库');
    assert.equal(existsSync(join(unboundDefault, 'db', 'evolution.db')), false, '挖掘不得在默认根建库');
    const decided = applyInboxProposalDecision({
      dataDir, proposalId, decision: 'approved', workspaceRoot: workspace, now: now + 1000, settings: runtime.settings()
    });
    assert.equal(decided.ok, true, decided.error || decided.reason);
    const memories = listProjectMemories({ dataDir, tiangongHome: explicitHome, workspaceHash: wsHash });
    assert.ok(memories.length >= 1, '审批通过后的记忆必须出现在显式根库');
    assert.equal(listProjectMemories({ dataDir, workspaceHash: wsHash }).length >= 1, true, '绑定后只传 dataDir 也读到显式根的新记忆');
    assert.equal(existsSync(join(unboundDefault, 'memory')), false, '审批不得在默认根建记忆目录');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
