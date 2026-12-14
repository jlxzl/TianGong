/**
 * DSH 记忆台控制台适配单元测试
 * - 覆盖：状态查询、方法白名单、未知方法、非法参数、正常委托
 * - 使用独立临时数据目录，不触碰真实记忆库与 Antigravity 数据
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createMemoryConsole, registerMemoryConsoleOps } from '../src/hosts/dsh/memory-console.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';
import { getConsoleOp } from '../src/hosts/dsh/console-ops.mjs';

function makeRuntime(tag) {
  const root = mkdtempSync(join(tmpdir(), `tg-dsh-memconsole-${tag}-`));
  const runtime = createRuntime({ dataDir: join(root, 'data'), tiangongHome: join(root, 'home') }, { version: '0.25.5' });
  return { root, runtime };
}

test('记忆台：适配器可构造且能识别记忆台方法', () => {
  const { root, runtime } = makeRuntime('adapter');
  try {
    const rpc = createMemoryConsole(runtime);
    assert.ok(rpc, '记忆台适配器应可构造');
    assert.equal(typeof rpc.dispatch, 'function');
    assert.equal(rpc.handles('evolution.getConsoleState'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('记忆台：控制台操作的状态与方法白名单', async () => {
  const { root, runtime } = makeRuntime('ops');
  const dispose = registerMemoryConsoleOps(runtime);
  try {
    const status = getConsoleOp('memory.console.status');
    assert.ok(status, '应注册状态操作');
    const statusValue = await status.handler(runtime, {});
    assert.equal(statusValue.available, true);

    const handle = getConsoleOp('memory.console.handle');
    assert.ok(handle, '应注册统一入口');

    await assert.rejects(
      () => handle.handler(runtime, {}),
      (error) => error.code === 'INVALID_PARAMS'
    );
    await assert.rejects(
      () => handle.handler(runtime, { method: 'fs.list' }),
      (error) => error.code === 'METHOD_NOT_ALLOWED'
    );
    await assert.rejects(
      () => handle.handler(runtime, { method: 'evolution.notARealMethod' }),
      (error) => error.code === 'UNKNOWN_METHOD'
    );

    const result = await handle.handler(runtime, { op: 'evolution.getConsoleState', args: {} });
    assert.ok(result && typeof result === 'object', '正常委托应返回对象');
    assert.notEqual(result.ok, undefined);
  } finally {
    dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
