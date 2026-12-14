/** DSH 数据兼容与索引恢复。所有宿主只使用本例的临时共享根。 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createRuntime } from '../src/hosts/dsh/runtime.mjs';
import { ensureMemoryIndex, resetMemoryIndexSync } from '../src/hosts/dsh/memory-index-sync.mjs';
import { loadSettings } from '../src/core/settings.mjs';
import { saveMemory } from '../src/core/memory-service.mjs';
import { readMemoryIndexForHook, clearMemoryIndexHookCache } from '../src/modules/quota-guard/memory-delivery-index.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { getEvolutionDbPath, getMemoryIndexPath, openEvolutionDb } from '../src/core/evolution-store.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeEnv(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-matrix-'));
  t.after(() => {
    resetMemoryIndexSync();
    clearMemoryIndexHookCache();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'data');
  const tiangongHome = join(root, 'home');
  mkdirSync(workspace);
  mkdirSync(dataDir);
  return { workspace, dataDir, tiangongHome };
}

function seedMemory(env) {
  const title = '版本矩阵验证记忆';
  const saved = saveMemory({
    type: 'project', scope: 'project', workspaceRoot: env.workspace, title,
    body: '重建后只保留这一条项目经验。', why: '验证数据一致性。', howToApply: '索引恢复时核对。'
  }, { ...env, actor: 'model', source: 'test' });
  assert.equal(saved.ok, true, saved.message);
  assert.equal(saved.action, 'create');
  const hash = workspaceHash(env.workspace, { requireExists: false });
  const indexPath = getMemoryIndexPath(hash, env.dataDir);
  function checkIndex() {
    clearMemoryIndexHookCache();
    const index = readMemoryIndexForHook(hash, { dataDir: env.dataDir });
    assert.deepEqual(index?.entries.map(entry => [entry.id, entry.title]), [[saved.id, title]]);
  }
  checkIndex();
  return { hash, indexPath, title, checkIndex };
}

test('同版：两次装配读到同一条记忆和相同设置', t => {
  const env = makeEnv(t);
  const { hash, checkIndex } = seedMemory(env);
  const snapshots = [1, 2].map(() => {
    const runtime = createRuntime(env, { version: '0.25.5' });
    resetMemoryIndexSync();
    assert.equal(ensureMemoryIndex(runtime, hash).reason, 'fresh');
    checkIndex();
    return runtime.settings();
  });
  assert.deepEqual(snapshots[1], snapshots[0]);
});

test('旧配置：补齐默认值，切换版本标识后仍保留原文件与旧值', t => {
  const env = makeEnv(t);
  const path = join(env.dataDir, 'settings.json');
  const original = JSON.stringify({
    schemaVersion: 1, enabled: true,
    modules: { quotaGuard: { evolution: { instantMemoryEnabled: false } } }
  }, null, 2);
  writeFileSync(path, original);
  for (const version of ['0.25.5', '0.25.4']) {
    const runtime = createRuntime(env, { version });
    assert.equal(runtime.host.versions.plugin, version);
    const { evolution } = loadSettings({ dataDir: env.dataDir }).modules.quotaGuard;
    assert.equal(evolution.instantMemoryEnabled, false);
    assert.equal(typeof evolution.memoryRecallEnabled, 'boolean');
    assert.equal(readFileSync(path, 'utf8'), original);
  }
});

test('损坏索引：从共享库恢复原记忆，编号与标题不变', t => {
  const env = makeEnv(t);
  const { hash, indexPath, checkIndex } = seedMemory(env);
  const runtime = createRuntime(env, { version: '0.25.5' });
  writeFileSync(indexPath, '{"schemaVersion":1,"entries":[');
  clearMemoryIndexHookCache();
  assert.equal(readMemoryIndexForHook(hash, env), null);
  const result = ensureMemoryIndex(runtime, hash);
  assert.equal(result.rebuilt, true);
  assert.equal(result.reason, 'corrupt');
  checkIndex();
});

test('损坏数据库：写连接拒绝实际共享库的损坏文件，原字节不变', t => {
  const env = makeEnv(t);
  createRuntime(env, { version: '0.25.5' });
  const path = getEvolutionDbPath(env.dataDir);
  assert.equal(path, join(env.tiangongHome, 'db', 'evolution.db'));
  mkdirSync(dirname(path), { recursive: true });
  const damaged = 'not a sqlite database';
  writeFileSync(path, damaged);
  assert.throws(() => openEvolutionDb({ dataDir: env.dataDir }).close(), /not a database|malformed/i);
  assert.equal(readFileSync(path, 'utf8'), damaged);
});

test('两个进程同时重建同一工作区索引，均读回唯一的原记忆', async t => {
  const env = makeEnv(t);
  const { hash, indexPath, title, checkIndex } = seedMemory(env);
  rmSync(indexPath);
  const children = [];
  try {
    for (const version of ['0.25.5', '0.25.6']) {
      const child = fork(new URL('./helpers/dsh-index-writer.mjs', import.meta.url), [env.workspace, hash, version], {
        execArgv: [], env: { ...process.env, PLUGIN_DATA: env.dataDir, TIANGONG_HOME: env.tiangongHome }
      });
      children.push(child);
    }
    const signal = AbortSignal.timeout(15000);
    const ready = await Promise.all(children.map(child => once(child, 'message', { signal })));
    assert.deepEqual(ready.map(([message]) => message), ['ready', 'ready']);
    const results = children.map(child => once(child, 'message', { signal }));
    const exits = children.map(child => once(child, 'exit', { signal }));
    for (const child of children) child.send('start');
    const [messages, statuses] = await Promise.all([Promise.all(results), Promise.all(exits)]);
    assert.deepEqual(statuses, [[0, null], [0, null]]);
    assert.equal(new Set(messages.map(([msg]) => msg.pid)).size, 2);
    for (const [{ result, titles }] of messages) {
      assert.equal(result.rebuilt, true, result.reason);
      assert.equal(result.path, indexPath);
      assert.deepEqual(titles, [title]);
    }
    checkIndex();
  } finally {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = once(child, 'close');
      child.kill();
      await closed;
    }));
  }
});

test('包目录复制：移除副本后重新复制仍保留两端产物与版本声明', () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-matrix-reinstall-'));
  try {
    const packaged = join(rootDir, 'packages', 'dsh');
    assert.ok(existsSync(join(packaged, 'package.json')), '插件包目录必须存在');
    const copy = join(root, 'pkg');
    cpSync(packaged, copy, { recursive: true });
    assert.ok(existsSync(join(copy, 'dist', 'host.mjs')), '分发包必须含构建产物');
    // 实际宿主安装与卸载由 scripts/dsh-install-check.mjs 验证。
    rmSync(copy, { recursive: true, force: true });
    assert.equal(existsSync(copy), false);
    cpSync(packaged, copy, { recursive: true });
    assert.ok(existsSync(join(copy, 'dist', 'client.js')), '重装后客户端产物必须仍在');
    const manifest = JSON.parse(readFileSync(join(copy, 'package.json'), 'utf8'));
    assert.equal(manifest.name, '@tiangong/dsh');
    assert.ok(manifest.engines && manifest.engines.dsh, '重装后版本门槛声明仍在');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
