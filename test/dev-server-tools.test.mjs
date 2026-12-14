/**
 * 天工（TianGong）共享开发服务器操作层与 MCP 适配层单测
 * - createDevServerToolSpecs 的工具名、标题、描述与 JSON Schema（枚举、上下限、必填）与重构前 zod 语义一致
 * - 用假 client 覆盖 list / configure / start / stop / logs 的成功、失败与 INVALID_PARAMS 分支
 * - 门控关闭时 5 个工具返回同一段提示且不请求宿主执行器
 * - 共享层不依赖 MCP SDK、zod 与 src/sidecar/**；MCP 适配层不保留第二份实现
 * 全部使用独立临时 dataDir，不读写本机真实插件数据目录。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { saveSettings } from '../src/core/settings.mjs';
import {
  createDevServerToolSpecs,
  DEV_SERVER_TOOLS_DISABLED_MESSAGE,
  checkDevServerAgentToolsEnabled,
  formatDevServerListSummary,
  formatDevServerLogsResult,
  formatDevServerLogsSummary
} from '../src/operations/dev-server-tools.mjs';
import { jsonSchemaToZodRawShape } from '../src/operations/jsonschema-to-zod.mjs';
import {
  createTianGongMcpServer,
  formatDevServerListSummary as mcpFormatDevServerListSummary,
  formatDevServerLogsResult as mcpFormatDevServerLogsResult,
  formatDevServerLogsSummary as mcpFormatDevServerLogsSummary
} from '../src/mcp/server.mjs';

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function fakeClient(handlers = {}) {
  const calls = [];
  return {
    calls,
    async request(path, options = {}) {
      calls.push({ path, options });
      const handler = handlers[path];
      if (typeof handler !== 'function') throw new Error(`未预期的请求：${path}`);
      return handler(options);
    }
  };
}

function specOf(specs, name) {
  const found = specs.find((item) => item.name === name);
  assert.ok(found, `缺少工具契约：${name}`);
  return found;
}

const NAMES = ['dev_server_list', 'dev_server_configure', 'dev_server_start', 'dev_server_stop', 'dev_server_logs'];

test('共享操作层：5 个开发服务器工具的名字、标题与描述与 MCP 重构前逐字一致', () => {
  const specs = createDevServerToolSpecs(fakeClient());
  assert.ok(Object.isFrozen(specs), '工具契约必须是冻结的单一来源');
  assert.deepEqual(specs.map((item) => item.name), NAMES);
  const expected = {
    dev_server_list: [
      '列出开发服务器',
      '列出指定工作区已配置的本地开发服务器、运行状态、可选自动探测候选及其他工作区运行中服务。'
    ],
    dev_server_configure: [
      '配置开发服务器',
      '新增、更新或删除指定工作区的本地开发服务器配置（.tiangong/launch.json 或本机私密配置；.claude/launch.json 只读），仅校验落盘不自动启动。'
    ],
    dev_server_start: [
      '启动开发服务器',
      '按已配置的服务名称或服务组名称启动/重启本地开发服务器，并与概览面板同步运行态与实时日志；支持通过可选 env 传入本次启动的临时环境变量覆盖（不改写持久化配置；服务已在运行时需配合 restart: true 生效）。'
    ],
    dev_server_stop: [
      '停止开发服务器',
      '停止指定工作区中单个、服务组或全部运行中的本地开发服务器并清理派生进程树。'
    ],
    dev_server_logs: [
      '读取开发服务器日志',
      '查询指定开发服务器的控制台日志，支持尾部条数限制、增量序号拉取、输出流筛选与关键字过滤。'
    ]
  };
  for (const item of specs) {
    assert.ok(Object.isFrozen(item), `${item.name} 契约必须是冻结的`);
    assert.equal(item.title, expected[item.name][0], `${item.name} 标题必须逐字一致`);
    assert.equal(item.description, expected[item.name][1], `${item.name} 描述必须逐字一致`);
    assert.equal(typeof item.run, 'function', `${item.name} 必须提供 run`);
  }
  assert.throws(() => createDevServerToolSpecs(null), /宿主执行器/);
  assert.throws(() => createDevServerToolSpecs({}), /宿主执行器/);
});

test('共享操作层：JSON Schema 的字段、枚举、上下限与必填项与原 zod 语义一致', () => {
  const specs = createDevServerToolSpecs(fakeClient());
  const params = (name) => specOf(specs, name).parameters;

  const list = params('dev_server_list');
  assert.deepEqual(list.required, ['workspaceRoot']);
  assert.equal(list.additionalProperties, false);
  assert.deepEqual(list.properties.workspaceRoot, { type: 'string', minLength: 1 });
  assert.deepEqual(list.properties.includeDetected, { type: 'boolean' });

  const configure = params('dev_server_configure');
  assert.deepEqual(configure.required, ['workspaceRoot']);
  assert.deepEqual(configure.properties.action, { type: 'string', enum: ['upsert', 'delete'] });
  assert.deepEqual(configure.properties.target, { type: 'string', enum: ['launch.json', 'private'] });
  assert.deepEqual(configure.properties.name, { type: 'string' });
  const config = configure.properties.config;
  assert.deepEqual(config.required, ['name']);
  assert.deepEqual(Object.keys(config.properties), [
    'name', 'runtimeExecutable', 'runtimeArgs', 'cwd', 'port', 'autoPort', 'env',
    'url', 'autoVerify', 'dependsOn', 'readyCheck', 'autoRestart'
  ]);
  assert.deepEqual(config.properties.port, { type: ['integer', 'null'], minimum: 1, maximum: 65535 });
  assert.deepEqual(config.properties.env, { type: 'object', additionalProperties: { type: 'string' } });
  assert.deepEqual(config.properties.dependsOn, {
    type: 'array', items: { type: 'string', minLength: 1 }, maxItems: 16
  });
  const readyCheck = config.properties.readyCheck;
  assert.deepEqual(readyCheck.required, ['type']);
  assert.deepEqual(readyCheck.properties.type, { type: 'string', enum: ['http', 'logRegex'] });
  assert.deepEqual(readyCheck.properties.path, { type: 'string', minLength: 1, maxLength: 256 });
  assert.deepEqual(readyCheck.properties.expectStatus, {
    type: 'array',
    items: { type: 'integer', minimum: 100, maximum: 599 },
    minItems: 2,
    maxItems: 2
  });
  assert.deepEqual(readyCheck.properties.timeoutSec, { type: 'integer', minimum: 1, maximum: 120 });
  const autoRestart = config.properties.autoRestart;
  assert.deepEqual(autoRestart.required, ['enabled']);
  assert.deepEqual(autoRestart.properties.maxRetries, { type: 'integer', minimum: 0, maximum: 10 });
  assert.deepEqual(autoRestart.properties.backoffMs, { type: 'integer', minimum: 100, maximum: 60000 });
  assert.deepEqual(autoRestart.properties.maxBackoffMs, { type: 'integer', minimum: 500, maximum: 300000 });

  const start = params('dev_server_start');
  assert.deepEqual(start.required, ['workspaceRoot']);
  assert.deepEqual(start.properties.name, { type: 'string', minLength: 1 });
  assert.deepEqual(start.properties.group, { type: 'string', minLength: 1 });
  assert.deepEqual(start.properties.timeoutSec, { type: 'integer', minimum: 5, maximum: 120 });
  assert.deepEqual(start.properties.env, { type: 'object', additionalProperties: { type: 'string' } });

  const stop = params('dev_server_stop');
  assert.deepEqual(stop.required, ['workspaceRoot']);
  assert.deepEqual(stop.properties.name, { type: 'string' });
  assert.deepEqual(stop.properties.group, { type: 'string', minLength: 1 });
  assert.deepEqual(stop.properties.all, { type: 'boolean' });

  const logs = params('dev_server_logs');
  assert.deepEqual(logs.required, ['workspaceRoot', 'name']);
  assert.deepEqual(logs.properties.name, { type: 'string', minLength: 1 });
  assert.deepEqual(logs.properties.tail, { type: 'integer', minimum: 1, maximum: 500 });
  assert.deepEqual(logs.properties.sinceSeq, { type: 'integer', minimum: 0 });
  assert.deepEqual(logs.properties.stream, { type: 'string', enum: ['all', 'stdout', 'stderr'] });

  // JSON Schema 能无损转回 zod：必填、边界、枚举、可空与键值映射都仍生效
  const listSchema = z.object(jsonSchemaToZodRawShape(list));
  assert.throws(() => listSchema.parse({ workspaceRoot: '' }), (err) => err instanceof z.ZodError, 'workspaceRoot 不能为空');
  assert.deepEqual(listSchema.parse({ workspaceRoot: '/ws', includeDetected: true }), {
    workspaceRoot: '/ws', includeDetected: true
  });

  const configureSchema = z.object(jsonSchemaToZodRawShape(configure));
  assert.throws(() => configureSchema.parse({ workspaceRoot: '/ws', config: { name: 'web', port: 0 } }),
    (err) => err instanceof z.ZodError, 'port 下界 1');
  assert.throws(() => configureSchema.parse({ workspaceRoot: '/ws', config: { name: '' } }),
    (err) => err instanceof z.ZodError, 'config.name 不能为空');
  const configured = configureSchema.parse({
    workspaceRoot: '/ws',
    config: {
      name: 'web',
      port: null,
      env: { MODE: 'dev' },
      readyCheck: { type: 'http', expectStatus: [200, 299] }
    }
  });
  assert.equal(configured.config.port, null, 'port 允许 null');
  assert.deepEqual(configured.config.env, { MODE: 'dev' }, 'env 键值映射原样保留');

  const startSchema = z.object(jsonSchemaToZodRawShape(start));
  assert.throws(() => startSchema.parse({ workspaceRoot: '/ws', timeoutSec: 4 }),
    (err) => err instanceof z.ZodError, 'timeoutSec 下界 5');
  assert.deepEqual(startSchema.parse({ workspaceRoot: '/ws', name: 'web', env: { A: '1' } }).env, { A: '1' });

  const logsSchema = z.object(jsonSchemaToZodRawShape(logs));
  assert.throws(() => logsSchema.parse({ workspaceRoot: '/ws', name: 'web', tail: 501 }),
    (err) => err instanceof z.ZodError, 'tail 上界 500');
  assert.throws(() => logsSchema.parse({ workspaceRoot: '/ws', name: 'web', stream: 'all-x' }),
    (err) => err instanceof z.ZodError, 'stream 枚举');
});

test('dev_server_list：成功摘要、请求体与 SIDECAR_UNAVAILABLE 兜底', async () => {
  const dataDir = makeTempDir('tg-dev-ops-list-');
  const client = fakeClient({
    '/servers/list': () => ({
      ok: true,
      data: {
        workspaceRoot: '/ws',
        servers: [
          { name: 'web', status: 'running', actualPort: 5173, url: 'http://localhost:5173' },
          { name: 'api', status: 'crashed', configuredPort: 3000, error: '端口被占用' }
        ],
        detected: [{ name: 'worker' }],
        otherRunning: [{ name: 'docs', actualPort: 4000 }],
        groups: { fullstack: ['api', 'web'] },
        groupSources: { fullstack: 'launch.json' }
      }
    })
  });
  const spec = specOf(createDevServerToolSpecs(client), 'dev_server_list');

  const result = await spec.run({ workspaceRoot: '/ws', includeDetected: true }, { dataDir });
  assert.equal(result.ok, true);
  assert.deepEqual(client.calls[0], {
    path: '/servers/list',
    options: { method: 'POST', body: { workspaceRoot: '/ws', includeDetected: true } }
  });
  assert.deepEqual(result.structured, {
    workspaceRoot: '/ws',
    sidecarReady: true,
    servers: [
      { name: 'web', status: 'running', actualPort: 5173, url: 'http://localhost:5173' },
      { name: 'api', status: 'crashed', configuredPort: 3000, error: '端口被占用' }
    ],
    detected: [{ name: 'worker' }],
    otherRunning: [{ name: 'docs', actualPort: 4000 }],
    groups: { fullstack: ['api', 'web'] },
    groupSources: { fullstack: 'launch.json' },
    alertServersCount: 1
  });
  assert.equal(result.text, formatDevServerListSummary(result.structured));
  assert.match(result.text, /^工作区 \/ws：共 2 个服务（运行中 1，异常 1）/);
  assert.match(result.text, /! api \| crashed:cfg 3000 \| 端口被占用/);
  assert.match(result.text, /服务组（1）：fullstack\[api,web\]/);

  // Sidecar 离线：不是错误，返回可继续降级运行的固定文案与空数据
  const offline = fakeClient({
    '/servers/list': () => ({ ok: false, status: 0, code: 'SIDECAR_UNAVAILABLE' })
  });
  const offlineResult = await specOf(createDevServerToolSpecs(offline), 'dev_server_list')
    .run({ workspaceRoot: '/ws' }, { dataDir });
  assert.equal(offlineResult.ok, true, 'Sidecar 离线按降级结果返回，不能标记为工具错误');
  assert.equal(offlineResult.text, '天工 Sidecar 尚未运行，请重启 Antigravity 以激活服务器管理底座。');
  assert.deepEqual(offlineResult.structured, {
    workspaceRoot: '/ws',
    sidecarReady: false,
    servers: [],
    detected: [],
    otherRunning: [],
    groups: {},
    code: 'SIDECAR_UNAVAILABLE',
    error: '天工 Sidecar 尚未运行，请重启 Antigravity 以激活服务器管理底座。'
  });

  // 其他 Sidecar 失败：错误文案来自 Sidecar，结构化错误码保持原样
  const failed = fakeClient({
    '/servers/list': () => ({ ok: false, status: 500, data: { code: 'LS_FAILED', error: '读取工作区失败' } })
  });
  const failedResult = await specOf(createDevServerToolSpecs(failed), 'dev_server_list')
    .run({ workspaceRoot: '/ws' }, { dataDir });
  assert.equal(failedResult.ok, false);
  assert.equal(failedResult.text, '读取工作区失败');
  assert.deepEqual(failedResult.structured, { code: 'LS_FAILED', error: '读取工作区失败' });
});

test('dev_server_configure：参数缺失返回 INVALID_PARAMS 且不请求执行器，成功摘要与请求体不变', async () => {
  const dataDir = makeTempDir('tg-dev-ops-configure-');
  const client = fakeClient({
    '/servers/configure': () => ({
      ok: true,
      data: {
        saved: true,
        targetPath: 'D:/ws/.tiangong/launch.json',
        source: 'launch.json',
        config: { name: 'web', runtimeExecutable: 'node' },
        servers: [{ name: 'web', status: 'stopped' }]
      }
    })
  });
  const spec = specOf(createDevServerToolSpecs(client), 'dev_server_configure');

  const missingConfig = await spec.run({ workspaceRoot: '/ws' }, { dataDir });
  assert.equal(missingConfig.ok, false);
  assert.equal(missingConfig.text, '新增或更新开发服务器配置时必须提供 config 对象。');
  assert.deepEqual(missingConfig.structured, { code: 'INVALID_PARAMS' });

  const missingName = await spec.run({ workspaceRoot: '/ws', action: 'delete' }, { dataDir });
  assert.equal(missingName.ok, false);
  assert.equal(missingName.text, '删除开发服务器配置时必须提供服务名称 name。');
  assert.deepEqual(missingName.structured, { code: 'INVALID_PARAMS' });
  assert.equal(client.calls.length, 0, '参数不合法时不得请求宿主执行器');

  const config = { name: 'web', runtimeExecutable: 'node' };
  const saved = await spec.run({ workspaceRoot: '/ws', target: 'launch.json', config }, { dataDir });
  assert.equal(saved.ok, true);
  assert.equal(saved.text, '已将开发服务器「web」配置保存至 launch.json（D:/ws/.tiangong/launch.json）。');
  assert.deepEqual(client.calls[0], {
    path: '/servers/configure',
    options: {
      method: 'POST',
      body: { workspaceRoot: '/ws', action: 'upsert', target: 'launch.json', config }
    }
  });
  assert.equal(saved.structured.saved, true);
  assert.equal(saved.structured.targetPath, 'D:/ws/.tiangong/launch.json');
  assert.deepEqual(saved.structured.servers, [{ name: 'web', status: 'stopped' }]);

  // 敏感配置在共享层就地拒绝，不回显原文且不请求执行器
  const callsBeforeSecret = client.calls.length;
  const secret = await spec.run({
    workspaceRoot: '/ws',
    config: { name: 'web', runtimeExecutable: 'sqlcmd', runtimeArgs: ['-P', 'Pz8!kLm2Qa'] }
  }, { dataDir });
  assert.equal(secret.ok, false);
  assert.equal(secret.structured.code, 'SENSITIVE_SERVER_CONFIG');
  assert.equal(client.calls.length, callsBeforeSecret);
});

test('dev_server_start：单服务成功/崩溃摘要与组启动成功/中止摘要', async () => {
  const dataDir = makeTempDir('tg-dev-ops-start-');
  const responses = {
    running: {
      ok: true,
      data: {
        server: { name: 'web', status: 'running', pid: 8888, url: 'http://localhost:5173' },
        ready: true,
        url: 'http://localhost:5173',
        recentLogs: []
      }
    },
    crashed: {
      ok: true,
      data: {
        server: { name: 'web', status: 'crashed', error: '进程异常退出' },
        ready: false,
        recentLogs: [{ seq: 2, stream: 'stderr', text: 'Error: boom' }]
      }
    }
  };
  let current = responses.running;
  const client = fakeClient({ '/servers/start': () => current });
  const spec = specOf(createDevServerToolSpecs(client), 'dev_server_start');

  const started = await spec.run({ workspaceRoot: '/ws', name: 'web' }, { dataDir });
  assert.equal(started.ok, true);
  assert.equal(started.text, '开发服务器「web」已就绪（状态：running，地址：http://localhost:5173）。');
  assert.deepEqual(client.calls.at(-1).options.body, {
    workspaceRoot: '/ws', name: 'web', restart: false, waitForReady: true
  });

  const restarted = await spec.run({ workspaceRoot: '/ws', name: 'web', restart: true, waitForReady: false }, { dataDir });
  assert.equal(restarted.text, '开发服务器「web」已重启并就绪（状态：running，地址：http://localhost:5173）。');

  current = responses.crashed;
  const crashed = await spec.run({ workspaceRoot: '/ws', name: 'web' }, { dataDir });
  assert.equal(crashed.ok, false);
  assert.match(crashed.text, /^开发服务器「web」启动后异常退出：进程异常退出/);
  assert.match(crashed.text, /\[最近异常日志 · 1 条\]/);
  assert.match(crashed.text, /#2 \[stderr\] Error: boom/);
  assert.equal(crashed.structured.server.status, 'crashed');

  // 组启动：固定透传 waitForReady: true，成功与中途失败各有固定摘要
  current = {
    ok: true,
    data: { ok: true, group: 'fullstack', order: ['api', 'web'], started: ['api', 'web'], failed: null, remaining: [], servers: [] }
  };
  const groupOk = await spec.run({ workspaceRoot: '/ws', group: 'fullstack', waitForReady: false }, { dataDir });
  assert.equal(groupOk.ok, true);
  assert.equal(groupOk.text, '服务组「fullstack」已全部就绪（启动顺序：api -> web）。');
  assert.equal(client.calls.at(-1).options.body.waitForReady, true);

  current = {
    ok: true,
    data: {
      ok: false,
      group: 'fullstack',
      order: ['db', 'api', 'web'],
      started: ['db'],
      failed: { name: 'api', code: 'PORT_IN_USE', error: '端口 3000 已被占用' },
      remaining: ['web'],
      servers: []
    }
  };
  const groupFail = await spec.run({ workspaceRoot: '/ws', group: 'fullstack' }, { dataDir });
  assert.equal(groupFail.ok, false);
  assert.equal(groupFail.text, [
    '服务组「fullstack」启动中止：服务「api」失败（PORT_IN_USE：端口 3000 已被占用）',
    '已启动（1）：db',
    '未启动（1）：web'
  ].join('\n'));
  assert.deepEqual(groupFail.structured.started, ['db']);
  assert.deepEqual(groupFail.structured.remaining, ['web']);

  // 参数互斥与缺失在共享层拦截
  const callsBefore = client.calls.length;
  const neither = await spec.run({ workspaceRoot: '/ws' }, { dataDir });
  assert.equal(neither.text, '请提供要启动的服务名称 name 或服务组名称 group。');
  assert.deepEqual(neither.structured, { code: 'INVALID_PARAMS' });
  const both = await spec.run({ workspaceRoot: '/ws', name: 'web', group: 'fullstack' }, { dataDir });
  assert.equal(both.text, '参数 name 与 group 互斥，请仅提供其中一项。');
  assert.equal(client.calls.length, callsBefore);
});

test('dev_server_stop：单服务、服务组、全部与参数互斥', async () => {
  const dataDir = makeTempDir('tg-dev-ops-stop-');
  const client = fakeClient({
    '/servers/stop': () => ({
      ok: true,
      data: { stopped: ['web'], servers: [{ name: 'web', status: 'stopped' }] }
    })
  });
  const spec = specOf(createDevServerToolSpecs(client), 'dev_server_stop');

  const stopped = await spec.run({ workspaceRoot: '/ws', name: 'web' }, { dataDir });
  assert.equal(stopped.ok, true);
  assert.equal(stopped.text, '已停止开发服务器：web。');
  assert.deepEqual(client.calls[0].options.body, { workspaceRoot: '/ws', name: 'web', all: false });
  assert.deepEqual(stopped.structured.stopped, ['web']);

  const group = await spec.run({ workspaceRoot: '/ws', group: 'fullstack' }, { dataDir });
  assert.equal(group.text, '已停止服务组「fullstack」中的开发服务器：web。');
  assert.deepEqual(client.calls.at(-1).options.body, { workspaceRoot: '/ws', group: 'fullstack', all: false });

  const all = await spec.run({ workspaceRoot: '/ws', all: true }, { dataDir });
  assert.equal(all.text, '已停止开发服务器：web。');
  assert.deepEqual(client.calls.at(-1).options.body, { workspaceRoot: '/ws', all: true });

  const missing = await spec.run({ workspaceRoot: '/ws' }, { dataDir });
  assert.equal(missing.text, '请提供要停止的服务名称 name、服务组名称 group，或设置 all: true 停止工作区全部服务。');
  assert.deepEqual(missing.structured, { code: 'INVALID_PARAMS' });

  const conflict = await spec.run({ workspaceRoot: '/ws', name: 'web', group: 'fullstack', all: true }, { dataDir });
  assert.equal(conflict.text, '参数 name、group 与 all 互斥，请仅指定一种停止方式。');
  assert.deepEqual(conflict.structured, { code: 'INVALID_PARAMS' });

  // 空白 name 不透传，组停止没有命中时给固定文案
  const blank = await spec.run({ workspaceRoot: '/ws', name: '   ', group: 'fullstack' }, { dataDir });
  assert.ok(blank.ok);
  assert.equal(Object.prototype.hasOwnProperty.call(client.calls.at(-1).options.body, 'name'), false);
  const none = fakeClient({
    '/servers/stop': () => ({ ok: true, data: { stopped: [], servers: [] } })
  });
  const noneResult = await specOf(createDevServerToolSpecs(none), 'dev_server_stop')
    .run({ workspaceRoot: '/ws', group: 'fullstack' }, { dataDir });
  assert.equal(noneResult.text, '服务组「fullstack」中暂无运行中的开发服务器。');
});

test('dev_server_logs：请求体默认值、结构化预算账本与文本格式化一致', async () => {
  const dataDir = makeTempDir('tg-dev-ops-logs-');
  const response = {
    ok: true,
    data: {
      name: 'web',
      status: 'running',
      actualPort: 5173,
      url: 'http://localhost:5173',
      nextSeq: 2,
      totalBuffered: 1,
      lines: [{ seq: 1, stream: 'stdout', text: 'ready in 120ms' }]
    }
  };
  const client = fakeClient({ '/servers/logs': () => response });
  const spec = specOf(createDevServerToolSpecs(client), 'dev_server_logs');

  const result = await spec.run({ workspaceRoot: '/ws', name: 'web' }, { dataDir });
  assert.equal(result.ok, true);
  assert.deepEqual(client.calls[0].options.body, { workspaceRoot: '/ws', name: 'web', tail: 80 });
  assert.equal(result.text, formatDevServerLogsSummary({
    ...response.data,
    actualPort: response.data.actualPort,
    lines: response.data.lines
  }));
  assert.equal(result.structured.alertCount, 0);
  assert.equal(result.structured.omittedCount, 0);
  assert.equal(result.structured.budgetApplied, false);

  const filtered = await spec.run({
    workspaceRoot: '/ws', name: 'web', tail: 5, sinceSeq: 0, stream: 'stderr', grep: 'Error'
  }, { dataDir });
  assert.deepEqual(client.calls.at(-1).options.body, {
    workspaceRoot: '/ws', name: 'web', tail: 5, sinceSeq: 0, stream: 'stderr', grep: 'Error'
  });
  assert.ok(filtered.text.includes('[web] 状态：running（http://localhost:5173），返回 1 条日志（nextSeq=2，缓冲共 1 条）'));

  const failed = fakeClient({
    '/servers/logs': () => ({ ok: false, status: 500, data: { code: 'LOGS_FAILED', error: '日志读取失败' } })
  });
  const failedResult = await specOf(createDevServerToolSpecs(failed), 'dev_server_logs')
    .run({ workspaceRoot: '/ws', name: 'web' }, { dataDir });
  assert.equal(failedResult.ok, false);
  assert.equal(failedResult.text, '日志读取失败');
  assert.deepEqual(failedResult.structured, { code: 'LOGS_FAILED', error: '日志读取失败' });
});

test('门控关闭：5 个工具返回同一段提示且不请求宿主执行器', async () => {
  const dataDir = makeTempDir('tg-dev-ops-gate-');
  saveSettings({ modules: { devServers: { agentToolsEnabled: false } } }, { dataDir });

  const gate = checkDevServerAgentToolsEnabled(dataDir);
  assert.equal(gate.allowed, false);
  assert.deepEqual(gate.response.structuredContent, { code: 'AGENT_TOOLS_DISABLED' });
  assert.equal(gate.response.content[0].text, DEV_SERVER_TOOLS_DISABLED_MESSAGE);

  const client = fakeClient({});
  const calls = [
    ['dev_server_list', { workspaceRoot: '/ws' }],
    ['dev_server_configure', { workspaceRoot: '/ws', config: { name: 'web' } }],
    ['dev_server_start', { workspaceRoot: '/ws', name: 'web' }],
    ['dev_server_stop', { workspaceRoot: '/ws', name: 'web' }],
    ['dev_server_logs', { workspaceRoot: '/ws', name: 'web' }]
  ];
  const specs = createDevServerToolSpecs(client);
  for (const [name, args] of calls) {
    const result = await specOf(specs, name).run(args, { dataDir });
    assert.equal(result.ok, false, `${name} 在门控关闭时必须失败`);
    assert.equal(result.text, DEV_SERVER_TOOLS_DISABLED_MESSAGE, `${name} 必须返回统一提示`);
    assert.deepEqual(result.structured, { code: 'AGENT_TOOLS_DISABLED' });
  }
  assert.equal(client.calls.length, 0, '门控关闭时不得请求宿主执行器');
  await assert.rejects(
    () => specOf(specs, 'dev_server_list').run({ workspaceRoot: '/ws' }, {}),
    /开发服务器工具运行必须提供独立 dataDir/
  );
});

test('共享操作层不依赖 MCP SDK、zod 与 src/sidecar：静态导入闭包只含仓库内模块与 node 内置', () => {
  const entry = fileURLToPath(new URL('../src/operations/dev-server-tools.mjs', import.meta.url));
  const seen = new Set();
  const external = [];
  const sidecar = [];
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/(?:^|\n)\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
      const spec = match[1];
      if (spec.startsWith('.')) {
        const target = resolve(dirname(file), spec);
        if (target.includes(`${join('src', 'sidecar')}`)) sidecar.push(`${relative(process.cwd(), file)} -> ${spec}`);
        walk(target);
        continue;
      }
      if (!spec.startsWith('node:')) external.push(`${relative(process.cwd(), file)} -> ${spec}`);
    }
    // 动态 import 同样不得指向第三方包
    for (const match of source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const spec = match[1];
      if (!spec.startsWith('.') && !spec.startsWith('node:')) external.push(`dynamic -> ${spec}`);
    }
  };
  walk(entry);
  assert.deepEqual(external, [], '共享操作层只能依赖仓库内相对路径与 node 内置模块');
  assert.deepEqual(sidecar, [], '共享操作层不得 import src/sidecar/**');
  assert.ok(seen.size > 3, '导入闭包应覆盖门控与安全整形的核心依赖');
  const source = readFileSync(entry, 'utf8');
  assert.equal(/\bfrom\s+['"]zod['"]/.test(source), false, '共享操作层不得导入 zod');
  assert.equal(/\bfrom\s+['"]@modelcontextprotocol\/sdk[^'"]*['"]/.test(source), false, '共享操作层不得导入 MCP SDK');
});

test('MCP 适配层只剩一份契约与一份格式化实现，工具清单与共享层一致', async (t) => {
  // 三个格式化函数必须是同一个函数对象（转出而非复制）
  assert.equal(mcpFormatDevServerListSummary, formatDevServerListSummary);
  assert.equal(mcpFormatDevServerLogsResult, formatDevServerLogsResult);
  assert.equal(mcpFormatDevServerLogsSummary, formatDevServerLogsSummary);

  const src = readFileSync(new URL('../src/mcp/server.mjs', import.meta.url), 'utf8');
  for (const moved of [
    'function formatDevServerListSummary',
    'function formatDevServerLogsResult',
    'function formatDevServerLogsSummary',
    'function checkDevServerAgentToolsEnabled',
    'AGENT_TOOLS_DISABLED_MESSAGE',
    '进程异常退出，请调用 dev_server_logs 查看错误输出',
    'assertSafeServerInput'
  ]) {
    assert.equal(src.includes(moved), false, `MCP 适配层不得保留第二份实现或文案：${moved}`);
  }
  assert.ok(src.includes("from '../operations/dev-server-tools.mjs'"), 'MCP 适配层必须引用共享操作层');
  assert.ok(src.includes('jsonSchemaToZodRawShape(spec.parameters)'), 'MCP 适配层必须用共享 JSON Schema 生成 zod 入参');

  const dataDir = makeTempDir('tg-dev-ops-mcp-');
  const listData = {
    workspaceRoot: '/ws',
    servers: [{ name: 'web', status: 'running' }],
    groups: {}
  };
  const sidecarRequestFn = async (path, options = {}) => {
    if (path === '/servers/list') {
      return {
        ok: true,
        status: 200,
        data: { ...listData, workspaceRoot: options.body.workspaceRoot }
      };
    }
    return { ok: true, status: 200, data: {} };
  };
  const server = createTianGongMcpServer({ dataDir, sidecarRequestFn });
  const client = new Client({ name: 'tg-dev-ops-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await Promise.allSettled([client.close(), server.close()]);
  });

  const listed = await client.listTools();
  const devTools = listed.tools.filter((tool) => tool.name.startsWith('dev_server_'));
  assert.equal(devTools.length, 5);
  const specs = createDevServerToolSpecs(fakeClient());
  for (const item of specs) {
    const tool = devTools.find((candidate) => candidate.name === item.name);
    assert.ok(tool, `MCP 缺少工具：${item.name}`);
    assert.equal(tool.title, item.title, `${item.name} 标题必须来自共享契约`);
    assert.equal(tool.description, item.description, `${item.name} 描述必须来自共享契约`);
    assert.deepEqual(Object.keys(tool.inputSchema.properties), Object.keys(item.parameters.properties));
    assert.deepEqual(tool.inputSchema.required, item.parameters.required);
    assert.equal(tool.inputSchema.additionalProperties, false);
  }

  // MCP 文本必须与共享层 run 对同一份请求的产物逐字一致（不存在第二套实现）
  const expected = await specOf(
    createDevServerToolSpecs(fakeClient({ '/servers/list': () => ({ ok: true, data: listData }) })),
    'dev_server_list'
  ).run({ workspaceRoot: '/ws' }, { dataDir });
  const actual = await client.callTool({ name: 'dev_server_list', arguments: { workspaceRoot: '/ws' } });
  assert.equal(actual.isError, undefined);
  assert.equal(actual.content[0].text, expected.text);
  assert.deepEqual(actual.structuredContent, expected.structured);

  // 参数校验仍由共享 JSON Schema 生成的 zod 契约兜底
  const invalid = await client.callTool({ name: 'dev_server_logs', arguments: { workspaceRoot: '/ws', name: 'web', tail: 501 } });
  assert.equal(invalid.isError, true);
});
