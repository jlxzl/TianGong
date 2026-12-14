/**
 * DSH 开发服务器托管单元测试
 * - 覆盖：空工作区列表、参数校验、配置增删、真实短生命周期进程的启动/就绪/日志/停止、卸载清理
 * - 使用独立临时 dataDir 与临时工作区，进程在测试结束时确保回收
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createDevServerService } from '../src/hosts/dsh/dev-servers.mjs';
import { registerDevServerTools } from '../src/hosts/dsh/dev-servers.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';

function makeEnv(tag) {
  const root = mkdtempSync(join(tmpdir(), `tg-dsh-dev-${tag}-`));
  const workspace = join(root, 'workspace');
  mkdirSync(join(workspace, '.tiangong'), { recursive: true });
  const runtime = createRuntime({ dataDir: join(root, 'data'), tiangongHome: join(root, 'home') }, { version: '0.25.5' });
  return { root, workspace, runtime };
}

test('开发服务器：空工作区列表与参数校验', async () => {
  const { root, workspace, runtime } = makeEnv('list');
  const service = createDevServerService(runtime);
  try {
    const list = await service.client.request('/servers/list', { body: { workspaceRoot: workspace } });
    assert.equal(list.ok, true);
    assert.ok(Array.isArray(list.data.servers));
    assert.equal(list.data.servers.length, 0);

    const missing = await service.client.request('/servers/list', { body: {} });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'INVALID_REQUEST');

    const badStart = await service.client.request('/servers/start', { body: { workspaceRoot: workspace } });
    assert.equal(badStart.ok, false);
    assert.equal(badStart.code, 'INVALID_REQUEST');

    const both = await service.client.request('/servers/start', { body: { workspaceRoot: workspace, name: 'a', group: 'b' } });
    assert.equal(both.ok, false);
    assert.equal(both.code, 'INVALID_PARAMS');

    const unknown = await service.client.request('/servers/nope', { body: {} });
    assert.equal(unknown.ok, false);
  } finally {
    service.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('开发服务器：配置写入与删除经同一份 launch.json', async () => {
  const { root, workspace, runtime } = makeEnv('config');
  const service = createDevServerService(runtime);
  try {
    const upsert = await service.client.request('/servers/configure', {
      body: {
        workspaceRoot: workspace,
        action: 'upsert',
        target: 'launch.json',
        config: { name: 'probe-demo', runtimeExecutable: process.execPath, runtimeArgs: ['-e', 'setInterval(()=>{},1000)'] }
      }
    });
    assert.equal(upsert.ok, true);
    assert.equal(upsert.data.saved, true);
    assert.equal(upsert.data.servers.some((item) => item.name === 'probe-demo'), true);

    const del = await service.client.request('/servers/configure', {
      body: { workspaceRoot: workspace, action: 'delete', name: 'probe-demo', target: 'launch.json' }
    });
    assert.equal(del.ok, true);
    assert.equal(del.data.deleted, true);
    assert.equal(del.data.servers.some((item) => item.name === 'probe-demo'), false);
  } finally {
    service.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('开发服务器：真实进程启动、就绪、日志与停止', async () => {
  const { root, workspace, runtime } = makeEnv('proc');
  const script = "console.log('probe-ready');setInterval(()=>{},1000)";
  writeFileSync(join(workspace, '.tiangong', 'launch.json'), JSON.stringify({
    version: '0.0.1',
    configurations: [{
      name: 'probe-proc',
      runtimeExecutable: process.execPath,
      runtimeArgs: ['-e', script],
      readyCheck: { type: 'logRegex', pattern: 'probe-ready', timeoutSec: 25 }
    }]
  }, null, 2), 'utf8');

  const service = createDevServerService(runtime);
  try {
    const started = await service.client.request('/servers/start', {
      body: { workspaceRoot: workspace, name: 'probe-proc', waitForReady: true, timeoutSec: 25 }
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    const server = started.data.server || started.data;
    assert.ok(['running', 'starting'].includes(server.status), `状态异常：${JSON.stringify(started.data)}`);

    const logs = await service.client.request('/servers/logs', { body: { workspaceRoot: workspace, name: 'probe-proc', tail: 50 } });
    assert.equal(logs.ok, true);
    assert.match(JSON.stringify(logs.data), /probe-ready/);

    const stopped = await service.client.request('/servers/stop', { body: { workspaceRoot: workspace, name: 'probe-proc' } });
    assert.equal(stopped.ok, true);
    const listed = await service.client.request('/servers/list', { body: { workspaceRoot: workspace } });
    const after = listed.data.servers.find((item) => item.name === 'probe-proc');
    assert.ok(!after || ['stopped', 'idle'].includes(after.status), `停止后状态异常：${JSON.stringify(after)}`);
  } finally {
    service.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('开发服务器：DSH 工具注册后 workspaceRoot 可省略并按会话工作区补齐', async () => {
  const { root, workspace, runtime } = makeEnv('tools');
  const registered = [];
  const fakeCtx = {
    tools: {
      register(definition) {
        registered.push(definition);
        return () => {};
      }
    },
    get: (name) => (name === 'workingDirectory' ? { get: () => workspace } : undefined)
  };
  const dispose = registerDevServerTools(fakeCtx, runtime);
  try {
    assert.deepEqual(registered.map((item) => item.name).sort(), [
      'dev_server_configure',
      'dev_server_list',
      'dev_server_logs',
      'dev_server_start',
      'dev_server_stop'
    ]);
    const listTool = registered.find((item) => item.name === 'dev_server_list');
    assert.ok(!(listTool.parameters.required || []).includes('workspaceRoot'), 'DSH 侧 workspaceRoot 应为可选');
    assert.match(listTool.parameters.properties.workspaceRoot.description, /当前会话工作区/);

    const result = await listTool.execute({}, { agent: { session: { id: 's1' } } });
    assert.equal(typeof result.text, 'string');
    assert.match(result.text, /暂无已配置开发服务器/);
    const rendered = listTool.output.render({}, result);
    assert.equal(rendered[0].type, 'text');
  } finally {
    dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
