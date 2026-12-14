/**
 * DSH 角色与规则映射控制台操作实测
 * - `roles.list` / `roles.resolve` / `rules.map` 三操作返回结构正确
 * - 宿主没有默认模型服务时明确降级，不伪造型号
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerRoleConsoleOps } from '../src/hosts/dsh/console-ops.mjs';
import { getConsoleOp } from '../src/hosts/dsh/console-ops.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';

function makeRuntime(tag) {
  const root = mkdtempSync(join(tmpdir(), `tg-dsh-roles-${tag}-`));
  const runtime = createRuntime({ dataDir: join(root, 'data'), tiangongHome: join(root, 'home') }, { version: '0.25.5' });
  return { root, runtime };
}

test('角色控制台：无模型服务时全部角色降级但仍可列出', async () => {
  const { root, runtime } = makeRuntime('nomodel');
  const dispose = registerRoleConsoleOps({ get: () => undefined }, runtime);
  try {
    const list = getConsoleOp('roles.list');
    const value = await list.handler(runtime, {});
    assert.equal(value.roles.length, 7);
    assert.equal(value.modelSelection, null);
    for (const role of value.roles) {
      assert.equal(role.degraded, true);
      assert.equal(role.model, null);
    }
    assert.match(value.note, /不绑定固定型号/);
  } finally {
    dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('角色控制台：有默认模型服务时解析出角色执行配置', async () => {
  const { root, runtime } = makeRuntime('model');
  const ctx = {
    get(name) {
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) };
      }
      if (name === 'agentPresets') {
        return { list: () => [{ id: 'standard' }, { id: 'chat' }] };
      }
      return undefined;
    }
  };
  const dispose = registerRoleConsoleOps(ctx, runtime);
  try {
    const resolve = getConsoleOp('roles.resolve');
    const review = await resolve.handler(runtime, { role: 'auditor' });
    assert.equal(review.found, true);
    assert.equal(review.roleId, 'review');
    assert.equal(review.model.provider, 'deepseek');
    assert.equal(review.preset, 'chat');
    // 处理函数同步抛错，包一层 async 才能被 assert.rejects 接住。
    await assert.rejects(async () => resolve.handler(runtime, {}), /缺少 role/);
  } finally {
    dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('规则映射控制台：九节分组与两节排除', async () => {
  const { root, runtime } = makeRuntime('rules');
  const dispose = registerRoleConsoleOps({ get: () => undefined }, runtime);
  try {
    const op = getConsoleOp('rules.map');
    const value = await op.handler(runtime, {});
    const total = value.sections.resident.length + value.sections.onDemand.length + value.sections.excluded.length;
    assert.equal(total, 9);
    assert.deepEqual(value.sections.excluded.map((item) => item.index), [4, 6]);
    assert.match(value.note, /3\.2/);
  } finally {
    dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
