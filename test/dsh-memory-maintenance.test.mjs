/**
 * DSH 记忆维护（H02）：
 * - 开关与总开关/演进开关联动；
 * - 运行一次返回结构化结果，同一天重复调用由共享实现去重；
 * - 排程注册与卸载回收；
 * - 只生成待审提案或归档，不擅自改正文（由共享实现保证）。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  readMaintenanceStatus,
  runMaintenanceOnce,
  scheduleMemoryMaintenance
} from '../src/hosts/dsh/memory-maintenance.mjs';
import { registerMaintenanceConsoleOps } from '../src/hosts/dsh/console-ops.mjs';
import { getConsoleOp } from '../src/hosts/dsh/console-ops.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';
import { saveMemory } from '../src/core/memory-service.mjs';

function makeEnv(tag) {
  const root = mkdtempSync(join(tmpdir(), `tg-dsh-maint-${tag}-`));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const runtime = createRuntime({ dataDir: join(root, 'data'), tiangongHome: join(root, 'home') }, { version: '0.25.5' });
  return { root, workspace, runtime };
}

test('记忆维护：运行一次返回结构化结果，同日重复被去重', () => {
  const { root, workspace, runtime } = makeEnv('run');
  try {
    const first = runMaintenanceOnce(runtime, { now: Date.parse('2026-12-14T10:00:00Z') });
    assert.equal(first.ran, true, first.reason);
    assert.ok(first.adjustments >= 0 && first.proposals >= 0);

    const status = readMaintenanceStatus(runtime);
    assert.equal(status.enabled, true);
    assert.equal(status.runs, 1);
    assert.ok(status.lastResult);
    assert.match(status.note, /不擅自改正文/);

    // 同一天再跑：共享实现按日去重，返回 ran:false
    const second = runMaintenanceOnce(runtime, { now: Date.parse('2026-12-14T18:00:00Z') });
    assert.equal(second.ran, false, `同一天不应重复调整，实际 ${JSON.stringify(second)}`);
    assert.equal(second.reason, 'daily_limit');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('记忆维护：总开关关闭时不运行也不排程', () => {
  const { root, runtime } = makeEnv('disabled');
  try {
    runtime.updateSettings({ enabled: false });
    const result = runMaintenanceOnce(runtime, { now: Date.now() });
    assert.equal(result.ran, false);
    assert.equal(result.reason, 'disabled');

    let scheduled = 0;
    const dispose = scheduleMemoryMaintenance(runtime, {
      interval: () => {
        scheduled += 1;
        return { dispose() {} };
      }
    });
    assert.equal(scheduled, 0, '关闭时不应排程');
    dispose();
    assert.equal(readMaintenanceStatus(runtime).scheduled, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('记忆维护：排程注册、回调触发与卸载回收', () => {
  const { root, runtime } = makeEnv('schedule');
  try {
    let callback = null;
    let disposed = 0;
    const timer = {
      interval(fn, ms) {
        callback = fn;
        assert.ok(ms >= 60_000, '间隔不应低于最小粒度');
        return { dispose() { disposed += 1; } };
      }
    };
    const dispose = scheduleMemoryMaintenance(runtime, timer, { intervalMs: 3_600_000 });
    assert.equal(typeof callback, 'function');
    assert.equal(readMaintenanceStatus(runtime).scheduled, true);
    assert.equal(readMaintenanceStatus(runtime).intervalMs, 3_600_000);

    callback();
    assert.ok(readMaintenanceStatus(runtime).runs >= 1);

    dispose();
    assert.equal(disposed, 1, '卸载应回收定时器');
    assert.equal(readMaintenanceStatus(runtime).scheduled, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('记忆维护控制台：状态与手动运行', async () => {
  const { root, workspace, runtime } = makeEnv('console');
  try {
    const saved = saveMemory({
      type: 'project',
      title: '维护用例记忆',
      body: '用于验证维护入口不会崩',
      why: '测试',
      howToApply: '仅测试',
      scope: 'project',
      workspaceRoot: workspace
    }, { dataDir: runtime.host.dataDir, tiangongHome: runtime.host.tiangongHome, actor: 'model', source: 'test' });
    assert.equal(saved.ok, true, saved.message);
    const original = readFileSync(saved.filePath);

    const dispose = registerMaintenanceConsoleOps(runtime);
    try {
      const statusOp = getConsoleOp('memory.maintenance.status');
      const status = await statusOp.handler(runtime, {});
      assert.equal(status.enabled, true);
      assert.equal(status.runs, 0);

      const runOp = getConsoleOp('memory.maintenance.run');
      const value = await runOp.handler(runtime, {});
      assert.equal(value.ran, true, value.reason);

      const after = await statusOp.handler(runtime, {});
      assert.equal(after.runs, 1);
      assert.deepEqual(readFileSync(saved.filePath), original, '维护不得改写记忆原件');
    } finally {
      dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
