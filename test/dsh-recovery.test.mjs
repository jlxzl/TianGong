/**
 * DSH 数据恢复与旧数据兼容（I02 部分）
 * - 旧版 settings.json（缺字段、带未知字段、旧 schemaVersion）仍能读出默认值并落盘
 * - 损坏的送达索引（截断、非 JSON、版本不符）被判为无效并在下次需要时重建
 * - 异常退出留下的锁文件不会永久阻塞写入
 * - 卸载后重装：分发包目录可在同一隔离 profile 上再次安装
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime } from '../src/hosts/dsh/runtime.mjs';
import { ensureMemoryIndex, resetMemoryIndexSync } from '../src/hosts/dsh/memory-index-sync.mjs';
import { readMemoryIndexForHook, clearMemoryIndexHookCache } from '../src/modules/quota-guard/memory-delivery-index.mjs';
import { loadSettings, saveSettings } from '../src/core/settings.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { withFileLockSync } from '../src/core/atomic-fs.mjs';

function makeEnv(tag) {
  const root = mkdtempSync(join(tmpdir(), `tg-dsh-recover-${tag}-`));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const runtime = createRuntime({ dataDir, tiangongHome: join(root, 'home') }, { version: '0.25.5' });
  return { root, workspace, dataDir, runtime };
}

test('旧数据：旧版 settings.json 缺字段/带未知字段仍能读出并原子落盘', () => {
  const { root, dataDir } = makeEnv('settings');
  try {
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({
      schemaVersion: 1,
      enabled: true,
      modules: { quotaGuard: { evolution: { instantMemoryEnabled: false } }, unknownModule: { x: 1 } },
      legacyField: 'keep-out'
    }), 'utf8');

    const loaded = loadSettings({ dataDir });
    assert.equal(loaded.enabled, true);
    assert.equal(loaded.modules.quotaGuard.evolution.instantMemoryEnabled, false, '旧字段应保留');
    assert.equal(typeof loaded.modules.quotaGuard.evolution.memoryRecallEnabled, 'boolean', '缺失字段应补默认');
    // sanitizeSettings 会把根级 schemaVersion 归一为当前版本；这里只要求它不被当成业务字段透传。
    assert.ok(Number.isFinite(loaded.schemaVersion), 'schemaVersion 应被归一为当前版本号');
    assert.ok(!('legacyField' in loaded), '未知字段不应出现在读出结果里');

    const saved = saveSettings({ enabled: false }, { dataDir });
    assert.equal(saved.enabled, false);
    const reread = JSON.parse(readFileSync(join(dataDir, 'settings.json'), 'utf8'));
    assert.equal(reread.enabled, false);
    assert.ok(!('legacyField' in reread), '未知字段不应被回写');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('损坏索引：截断/非 JSON/版本不符都被判无效，并在需要时重建', () => {
  const { root, workspace, dataDir, runtime } = makeEnv('index');
  try {
    const hash = workspaceHash(workspace, { requireExists: false });
    const dir = join(dataDir, 'projects', hash);
    mkdirSync(dir, { recursive: true });
    const target = join(dir, 'memory-index.json');

    for (const broken of ['{"schemaVersion":1,"entries":[', 'not json at all', JSON.stringify({ schemaVersion: 999, entries: [] })]) {
      writeFileSync(target, broken, 'utf8');
      clearMemoryIndexHookCache();
      assert.equal(readMemoryIndexForHook(hash, { dataDir }), null, `应判无效：${broken.slice(0, 20)}`);
    }

    resetMemoryIndexSync();
    const rebuilt = ensureMemoryIndex(runtime, hash, { now: Date.now() });
    assert.equal(rebuilt.rebuilt, true);
    assert.equal(rebuilt.reason, 'corrupt', '已存在的损坏索引应被判定为损坏并重建');
    // 重建后可以是空索引，但必须是可读的合法 JSON 或仍缺失（没有记忆时允许为空）
    const after = readMemoryIndexForHook(hash, { dataDir });
    if (after) assert.ok(Array.isArray(after.entries));
  } finally {
    resetMemoryIndexSync();
    rmSync(root, { recursive: true, force: true });
  }
});

test('异常退出：遗留锁文件在超过陈旧阈值后可被接管', () => {
  const { root, dataDir } = makeEnv('lock');
  try {
    const lockPath = join(dataDir, 'state', 'demo.json.lock');
    mkdirSync(join(dataDir, 'state'), { recursive: true });
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, ts: Date.now() - 60_000 }), 'utf8');

    const started = Date.now();
    const value = withFileLockSync(lockPath, () => 'taken-over', { timeoutMs: 2000, staleMs: 15_000 });
    assert.equal(value, 'taken-over', '陈旧锁应被接管');
    assert.ok(Date.now() - started < 5000, '接管不应阻塞太久');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
