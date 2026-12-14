/**
 * 天工 DSH 宿主适配单元测试
 * - 覆盖：宿主上下文解析与脱敏、运行时日志/配置缓存/工作区解析、事件中心计数与用量、
 *   诊断工具注册与返回值
 * - 全部使用独立临时目录，不读写本机真实 ~/.tiangong 与 ~/.dsh
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DSH_HOST_ID,
  createDshHostContext,
  describeDshHostContext,
  resolveDshDataDir,
  resolveDshHome,
  resolveDshProfile
} from '../src/hosts/dsh/host-context.mjs';
import { createRuntime, resolveCallWorkspace } from '../src/hosts/dsh/runtime.mjs';
import { projectSettingsForDsh } from '../src/hosts/dsh/runtime.mjs';
import { createEventHub } from '../src/hosts/dsh/events.mjs';
import { buildStatusValue, registerStatusTools } from '../src/hosts/dsh/tools/status.mjs';

function tempDir(tag) {
  return mkdtempSync(join(tmpdir(), `tg-dsh-${tag}-`));
}

test('DSH 宿主上下文：显式参数优先，默认落在 DSH_HOME 下的 profile 目录', () => {
  const root = tempDir('host');
  try {
    const explicit = createDshHostContext({
      dataDir: join(root, 'data'),
      tiangongHome: join(root, 'tg-home'),
      profile: 'web',
      version: '9.9.9',
      dshVersion: '0.3.0-rc.1'
    });
    assert.equal(explicit.hostId, DSH_HOST_ID);
    assert.equal(explicit.profile, 'web');
    assert.equal(explicit.dataDir, join(root, 'data'));
    assert.equal(explicit.tiangongHome, join(root, 'tg-home'));
    assert.equal(explicit.versions.plugin, '9.9.9');
    assert.equal(explicit.versions.dsh, '0.3.0-rc.1');

    const fallback = resolveDshDataDir({ dshHome: join(root, 'dsh-home'), profile: 'desktop', dataDir: '' });
    assert.equal(fallback, join(root, 'dsh-home', 'tiangong', 'plugin-data', 'desktop'));
    const savedProfile = process.env.DSH_PROFILE;
    process.env.DSH_PROFILE = '';
    try {
      assert.equal(resolveDshDataDir({ dshHome: join(root, 'dsh-home'), profile: '', dataDir: '' }), join(root, 'dsh-home', 'tiangong', 'plugin-data', 'default'));
    } finally {
      if (savedProfile === undefined) delete process.env.DSH_PROFILE;
      else process.env.DSH_PROFILE = savedProfile;
    }
    assert.equal(resolveDshHome({ dshHome: join(root, 'dsh-home') }), join(root, 'dsh-home'));
    assert.equal(resolveDshProfile({ profile: 'web' }), 'web');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('DSH 宿主摘要只暴露目录名，不泄露完整主目录', () => {
  const root = tempDir('describe');
  try {
    const ctx = createDshHostContext({
      dataDir: join(root, 'data'),
      tiangongHome: join(root, 'shared-home'),
      profile: 'desktop',
      version: '1.2.3'
    });
    const description = describeDshHostContext(ctx);
    const serialized = JSON.stringify(description);
    assert.equal(description.hostId, 'dsh');
    assert.equal(description.tiangongHome, 'shared-home');
    assert.equal(description.pluginVersion, '1.2.3');
    assert.ok(!serialized.includes(root), '摘要不应包含完整临时路径');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('DSH 运行时：日志脱敏落盘、配置读写生效、工作区按会话解析', () => {
  const root = tempDir('runtime');
  try {
    const dataDir = join(root, 'data');
    const runtime = createRuntime({ dataDir, tiangongHome: join(root, 'tg-home') }, { version: '0.25.5' });
    assert.equal(runtime.host.dataDir, dataDir);

    runtime.logger.log('test/secret', { token: 'sk-proj-abcdefghijklmnopqrstuvwxyz123456', note: 'ok' });
    const logPath = join(dataDir, 'logs', `dsh-host-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}.jsonl`);
    assert.ok(existsSync(logPath), '日志文件应写入数据目录');
    const line = readFileSync(logPath, 'utf8').trim().split('\n').pop();
    const record = JSON.parse(line);
    assert.equal(record.kind, 'test/secret');
    assert.ok(!line.includes('sk-proj-abcdefghijklmnopqrstuvwxyz123456'), '日志必须脱敏');
    assert.ok(!line.includes(root), '日志不应包含完整临时路径');

    const settings = runtime.settings();
    assert.equal(typeof settings.enabled, 'boolean');
    const next = runtime.updateSettings({ enabled: false });
    assert.equal(next.enabled, false);
    assert.equal(runtime.settings().enabled, false, '写入后缓存应失效并读到新值');

    const explicit = resolveCallWorkspace({ get: () => undefined }, {}, '/tmp/project');
    assert.equal(explicit, '/tmp/project');
    const fromSession = resolveCallWorkspace(
      { get: (name) => (name === 'workingDirectory' ? { get: () => '/workspace/a' } : undefined) },
      { agent: { session: { id: 's1' } } },
      ''
    );
    assert.equal(fromSession, '/workspace/a');
    assert.equal(resolveCallWorkspace({ get: () => undefined }, {}, ''), '');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('DSH 事件中心：按会话累计轮次、步骤、工具与用量，并限制会话数量', () => {
  const root = tempDir('events');
  try {
    const runtime = createRuntime({ dataDir: join(root, 'data'), tiangongHome: join(root, 'tg-home') }, { version: '0.25.5' });
    const hub = createEventHub(runtime);
    const session = { id: 'session-a' };
    hub.noteSessionEvent(session, { type: 'turn/start', time: 1 });
    hub.noteSessionEvent(session, { type: 'step/start', time: 2 });
    hub.noteSessionEvent(session, { type: 'tool/call', time: 3 });
    hub.noteSessionEvent(session, { type: 'tool/result', time: 4, data: { error: { code: 'E' } } });
    hub.noteSessionEvent(session, { type: 'assistant/message', time: 5, data: { usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 6, cacheWriteTokens: 0 } } });
    hub.noteSessionEvent(session, { type: 'assistant/message', time: 6, data: { usage: { inputTokens: 5, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 2 } } });
    const facts = hub.sessions.get('session-a');
    assert.equal(facts.turns, 1);
    assert.equal(facts.steps, 1);
    assert.equal(facts.toolCalls, 1);
    assert.equal(facts.toolErrors, 1);
    assert.deepEqual(facts.usage, { inputTokens: 15, outputTokens: 5, cacheReadTokens: 6, cacheWriteTokens: 2 });
    assert.equal(hub.counters['session/turn/start'], 1);

    for (let i = 0; i < 80; i += 1) hub.noteSessionEvent({ id: `s-${i}` }, { type: 'turn/start', time: i });
    assert.ok(hub.sessions.size <= 64, '会话事实缓存必须有上界');
    assert.ok(hub.recent.length <= 400, '最近事件环形缓冲必须有上界');
    assert.equal(hub.summary().sessions, hub.sessions.size);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('DSH 诊断工具：注册可调用的 tiangong_status，返回宿主与子系统状态', async () => {
  const root = tempDir('status');
  try {
    const runtime = createRuntime({ dataDir: join(root, 'data'), tiangongHome: join(root, 'tg-home') }, { version: '0.25.5' });
    runtime.status = {
      markReady() {},
      markFailed() {},
      snapshot: () => ({ ready: ['events', 'prompt', 'tools'], failed: [{ id: 'x', message: 'boom' }] })
    };
    const registered = [];
    const ctx = {
      tools: {
        register(definition) {
          registered.push(definition);
          return () => {};
        }
      }
    };
    const dispose = registerStatusTools(ctx, runtime);
    assert.equal(typeof dispose, 'function');
    assert.equal(registered.length, 1);
    const tool = registered[0];
    assert.equal(tool.name, 'tiangong_status');
    assert.equal(tool.parameters.type, 'object');
    const value = await tool.execute();
    assert.equal(value.hostId, 'dsh');
    assert.equal(value.pluginVersion, '0.25.5');
    assert.deepEqual(value.subsystems.ready, ['events', 'prompt', 'tools']);
    assert.equal(value.subsystems.failed.length, 1);
    const rendered = tool.output.render({}, value);
    assert.equal(rendered[0].type, 'text');
    assert.match(rendered[0].text, /宿主：dsh/);
    assert.match(rendered[0].text, /装配失败：x: boom/);

    const direct = buildStatusValue(runtime);
    assert.equal(direct.enabled, true);
    dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('DSH 设置投影：AG 专属字段被安全替换，固定模型绑定标注不适用，原对象不被修改', () => {
  const source = {
    enabled: true,
    modules: {
      quotaGuard: { modelRouting: { roles: { l1Core: 'gemini-4-neon' } } },
      devServers: { autoEnableCdp: true, enabled: true }
    }
  };
  const projected = projectSettingsForDsh(source);
  assert.equal(projected.modules.devServers.autoEnableCdp, false, 'DSH 不提供 CDP 自动开启');
  assert.equal(projected.modules.devServers.enabled, true, '其它字段保持原值');
  assert.equal(projected.modules.quotaGuard.modelRouting.fixedGeminiDefaultsHidden, true);
  assert.equal(source.modules.devServers.autoEnableCdp, true, '不得修改调用方对象');
  assert.equal(projectSettingsForDsh(null), null);
});
