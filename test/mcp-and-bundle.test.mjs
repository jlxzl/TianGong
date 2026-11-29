import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { appendEvent, readEvents } from '../src/core/events.mjs';
import { readRoutingStats, recordLightweightRoute } from '../src/core/routing-stats.mjs';
import {
  collectReleaseBundle,
  encodeReleaseBundle,
  releaseBundleFilename,
  sha256Hex,
  validateReleaseBundle
} from '../src/core/release-package.mjs';
import { runUpdateInstall } from '../src/core/updater.mjs';
import { createTianGongMcpServer } from '../src/mcp/server.mjs';

const ALLOWED_PLUGIN_JSON_KEYS = new Set([
  'name',
  'displayName',
  'version',
  'description',
  'logo',
  'suggestedPrompts',
  'author',
  'homepage',
  'repository',
  'disabled'
]);

function runMcpSession(args, requests, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TIANGONG_DISABLE_BG_UPDATER: '1', ...extraEnv }
    });
    let buf = '';
    let stderr = '';
    const byId = new Map();

    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.stdout.on('data', (d) => {
      buf += d.toString();
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined) byId.set(msg.id, msg);
        } catch {}
      }
    });

    const waitId = async (id) => {
      for (let i = 0; i < 60; i++) {
        if (byId.has(id)) return byId.get(id);
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error(`MCP timeout for id=${id}; stderr=${stderr}`);
    };

    (async () => {
      try {
        const results = {};
        for (const req of requests) {
          child.stdin.write(JSON.stringify(req) + '\n');
          if (req.id !== undefined) {
            results[req.id] = await waitId(req.id);
          }
        }
        child.kill();
        resolve({ results, stderr });
      } catch (err) {
        child.kill();
        reject(err);
      }
    })();
  });
}

test('MCP App bundle: visibility=["app"] 隔离、global+aux_pane 双入口、CSP 自包含 HTML 与持久化闭环', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-mcp-'));
  try {
    appendEvent({
      ts: 1795800001000,
      event: 'PreToolUse',
      rule: 'block_3p_model_switch',
      action: 'deny',
      conversationId: 'c-mcp',
      target: 'swarm.model',
      reason: 'test-event',
      estimatedSavedUsd: 1.25
    }, { dataDir });
    recordLightweightRoute({
      family: 'hydrogen',
      tool: 'swarmAdd',
      count: 2,
      estimatedSavedUsd: 0.27,
      now: 1795800002000
    }, { dataDir });

    const { results, stderr } = await runMcpSession(
      ['dist/mcp-server.mjs', '--data-dir', dataDir],
      [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } },
        { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'ui://tiangong/app.html' } },
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'open_tiangong', arguments: {} } },
        {
          jsonrpc: '2.0',
          id: 5,
          method: 'tools/call',
          params: {
            name: 'tg_save_settings',
            arguments: {
              patch: {
                modules: {
                  quotaGuard: {
                    quota: { singleSession5hWindDownPct: 4 },
                    modelRouting: { roles: { monitor: 'gemini-3.8-flash-low' } }
                  }
                }
              }
            }
          }
        },
        { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'tg_get_state', arguments: {} } },
        { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'tg_reset_settings', arguments: {} } },
        { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'tg_get_events', arguments: { event: 'PreToolUse', action: 'deny' } } },
        { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'tg_clear_events', arguments: {} } },
        { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'tg_clear_events', arguments: { resetRoutingStats: true } } }
      ]
    );

    const nonWarningStderr = stderr
      .split(/\r?\n/)
      .filter((line) => line.trim() && !/ExperimentalWarning:\s*SQLite|--trace-warnings/.test(line))
      .join('\n');
    assert.equal(nonWarningStderr, '');
    assert.equal(results[1].result.serverInfo.name, 'tiangong');

    // 验证 6 个模型可见工具与 10 个 App 私有工具（全部严格设 visibility: ["app"]）
    const tools = results[2].result.tools;
    const expectedModelTools = new Set([
      'open_tiangong',
      'dev_server_list',
      'dev_server_configure',
      'dev_server_start',
      'dev_server_stop',
      'dev_server_logs'
    ]);
    const modelVisible = tools.filter((t) => {
      const vis = t._meta?.ui?.visibility;
      return !Array.isArray(vis) || vis.includes('model');
    });
    assert.equal(modelVisible.length, 6);
    assert.deepEqual(new Set(modelVisible.map((t) => t.name)), expectedModelTools);

    const openTool = modelVisible.find((t) => t.name === 'open_tiangong');
    assert.ok(openTool);
    assert.equal(openTool._meta.ui.resourceUri, 'ui://tiangong/app.html');
    assert.deepEqual(openTool._meta['com.google.antigravity/ui'].entrypoints, [
      { type: 'aux_pane', title: '天工' },
      { type: 'global', title: '天工' }
    ]);

    const appOnly = tools.filter((t) => !expectedModelTools.has(t.name));
    assert.equal(appOnly.length, 10);
    const appOnlyNames = new Set(appOnly.map((t) => t.name));
    assert.ok(appOnlyNames.has('tg_check_update'));
    assert.ok(appOnlyNames.has('tg_apply_update'));
    assert.ok(appOnlyNames.has('tg_dev_servers_status'));
    assert.ok(appOnlyNames.has('tg_dev_servers_action'));
    assert.ok(appOnlyNames.has('tg_dev_servers_cdp_action'));
    for (const t of appOnly) {
      assert.deepEqual(t._meta?.ui?.visibility, ['app'], `${t.name} 必须严格设置 visibility: ["app"]`);
    }

    // 验证单文件 HTML 资源与严格 CSP（含「关于」区块且无外链/内联事件）
    const contentItem = results[3].result.contents[0];
    assert.equal(contentItem.mimeType, 'text/html;profile=mcp-app');
    const html = contentItem.text;
    const pkgVer = JSON.parse(readFileSync('package.json', 'utf8')).version;
    assert.ok(html.length > 5000 && Buffer.byteLength(html, 'utf8') < 1024 * 1024);
    assert.match(html, /<meta name="color-scheme" content="light dark">/);
    assert.match(html, /启动时自动检查更新/);
    assert.match(html, /空闲时自动热更新/);
    assert.ok(html.includes(`id="header-version"`) && html.includes(`>v${pkgVer}<`), '顶栏与首帧 HTML 版本号必须由构建脚本与 package.json 同步注入');
    assert.equal(/step="10"|step="5"/.test(html), false, '数字阈值输入框不得使用 step=5/10 导致合法值被 stepMismatch 回滚');
    assert.ok(html.includes('value="rolled-back"') && html.includes('value="failed"'), '日志筛选应包含 failed 与 rolled-back');
    assert.ok(html.includes('id="weekly-soft-pct"'), '设置面板应包含周限额软冻结线输入框');
    assert.equal(html.includes('id="max-review-rounds"'), false, '设置面板不应再保留带病放行的最大审改轮次输入框');
    assert.ok(html.includes('events-stats-bar') && html.includes('id="stat-lightweight-count"') && html.includes('id="stat-blocked-count"') && html.includes('id="stat-total-saved"'), '拦截日志页签顶部应包含正反馈统计条');
    assert.equal(/<script[^>]+src=/i.test(html), false, '禁止外链脚本');
    assert.equal(/<link[^>]+href=["']https?:/i.test(html), false, '禁止外链样式表');
    assert.equal(/\sonclick=/i.test(html), false, '禁止内联 onclick 处理器');

    // 验证读写与恢复默认闭环（含 autoUpdate 默认全部开启）
    assert.equal(results[4].result.structuredContent.initialTab, 'quota-guard');
    assert.equal(results[4].result.structuredContent.settings.autoUpdate.autoCheckOnStart, true);
    assert.equal(results[4].result.structuredContent.settings.autoUpdate.autoInstallOnIdle, true);
    assert.equal(results[5].result.structuredContent.settings.modules.quotaGuard.quota.singleSession5hWindDownPct, 4);
    assert.equal(results[6].result.structuredContent.settings.modules.quotaGuard.modelRouting.roles.monitor, 'gemini-3.8-flash-low');
    assert.deepEqual(results[7].result.structuredContent.settings.modules.quotaGuard.modelRouting.roles, {
      l1Core: 'gemini-4-neon-xhigh',
      codeReviewer: 'gemini-4-neon-xhigh',
      visualReviewer: 'gemini-4-neon-xhigh',
      l2Worker: 'gemini-4-hydrogen-xhigh',
      fixer: 'gemini-4-hydrogen-xhigh',
      monitor: 'gemini-4-hydrogen-low'
    });
    assert.equal(results[6].result.structuredContent.routingStats.lightweightRoutes, 2);
    assert.equal(results[6].result.structuredContent.routingStats.estimatedSavedUsd, 0.27);
    assert.equal(results[8].result.structuredContent.events.length, 1);
    assert.equal(results[8].result.structuredContent.totalSavedUsd, 1.25);
    assert.equal(results[8].result.structuredContent.routingStats.lightweightRoutes, 2);
    assert.equal(results[9].result.structuredContent.cleared, true);
    assert.equal(results[9].result.structuredContent.routingStats.lightweightRoutes, 2, '默认清空拦截日志应保留合规轻量分流统计');
    assert.equal(results[10].result.structuredContent.cleared, true);
    assert.equal(results[10].result.structuredContent.routingStats.lightweightRoutes, 0, '显式 resetRoutingStats=true 必须清零统计');
    assert.equal(results[10].result.structuredContent.routingStats.estimatedSavedUsd, 0);
    assert.equal(readRoutingStats({ dataDir }).lightweightRoutes, 0, '磁盘 routing-stats.json 必须真实清零');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('tg_clear_events: resetRoutingStats 失败时不得谎报成功', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-mcp-clear-fail-'));
  // 构造同名目录占用 routing-stats.json，使 atomicWriteFileSync 重命名替换稳定失败
  mkdirSync(join(dataDir, 'routing-stats.json'), { recursive: true });
  const conn = await connectInMemoryMcp({ dataDir });
  try {
    const res = await conn.client.callTool({
      name: 'tg_clear_events',
      arguments: { resetRoutingStats: true }
    });
    assert.equal(res.content[0].text, 'FAILED');
    assert.equal(res.structuredContent.cleared, false);
  } finally {
    await conn.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('仓库编码与合规门禁：.ps1 UTF-8 带 BOM、JSON 无 BOM、plugin.json 白名单、AGENTS.md 无硬编码模型', () => {
  // .ps1 必须带 UTF-8 BOM
  const ps1 = readFileSync('scripts/install.ps1');
  assert.deepEqual([...ps1.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'scripts/install.ps1 必须为 UTF-8 带 BOM');

  // JSON 必须无 BOM（含已落盘的 Sidecar 声明文件）
  const jsonTargets = ['plugin.json', 'hooks.json', 'mcp_config.json', 'package.json'];
  if (existsSync('sidecars/native-bridge/sidecar.json')) {
    jsonTargets.push('sidecars/native-bridge/sidecar.json');
  }
  for (const jsonFile of jsonTargets) {
    const buf = readFileSync(jsonFile);
    assert.notDeepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${jsonFile} 不能带 UTF-8 BOM`);
    JSON.parse(buf.toString('utf8'));
  }

  // plugin.json 顶层键白名单
  const pluginJson = JSON.parse(readFileSync('plugin.json', 'utf8'));
  for (const key of Object.keys(pluginJson)) {
    assert.ok(ALLOWED_PLUGIN_JSON_KEYS.has(key), `plugin.json 存在未知顶层字段：${key}`);
  }
  assert.equal(pluginJson.name, 'tiangong');
  assert.equal(pluginJson.displayName, '天工');
  assert.equal(pluginJson.suggestedPrompts.length, 3);

  // plugin.json 与 package.json 版本一致性，且 UI 模板使用 __TIANGONG_VERSION__ 占位符无过时版本号
  const pkgJson = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(pluginJson.version, pkgJson.version);
  assert.ok(readFileSync('src/ui/index.html', 'utf8').includes('v__TIANGONG_VERSION__'));
  assert.ok(readFileSync('src/ui/app.ts', 'utf8').includes('res?.isError'));
  assert.match(readFileSync('README.md', 'utf8'), /tiangong-v\*\/ 子目录/);

  // rules/AGENTS.md 无 frontmatter、不硬编码具体模型 ID、包含完整审改 LOOP、拆审阈值、防误唤醒、Wave 0 与双工作区指引
  const agentsMd = readFileSync('rules/AGENTS.md', 'utf8');
  assert.equal(agentsMd.startsWith('---'), false, '插件内 rules/AGENTS.md 不应包含 YAML frontmatter');
  assert.equal(/gemini-4-(?:neon|hydrogen|carbon|argon)|gemini-3\.8-flash|(?:gemini|claude|gpt)-[a-z0-9]/i.test(agentsMd), false, '静态规则不应写死具体模型 ID');
  assert.match(agentsMd, /审查出方案、修复只落地/);
  assert.match(agentsMd, /唯一拍板的修复规格/);
  assert.match(agentsMd, /严禁开放式方向表述/);
  assert.match(agentsMd, /缺决策退回规则/);
  assert.match(agentsMd, /精确现象、报错原文与期望标准/);
  assert.match(agentsMd, /同款决策完备修复规格/);
  assert.match(agentsMd, /dev_server_start/);
  assert.match(agentsMd, /不设硬轮次上限/);
  assert.match(agentsMd, /0 Critical \/ 0 Major \/ 0 Minor/);
  assert.match(agentsMd, /扩展复审/);
  assert.match(agentsMd, /反证检查/);
  assert.match(agentsMd, /干净 L1 终审/);
  assert.match(agentsMd, />500 行/);
  assert.match(agentsMd, /3,500/);
  assert.match(agentsMd, /@coordinator/);
  assert.match(agentsMd, /Wave 0/);
  assert.match(agentsMd, /workspace: "inherit"/);
  assert.match(agentsMd, /workspace: "share"/);
  assert.equal(agentsMd.includes('最大审改轮次'), false, 'rules/AGENTS.md 不应再包含满轮数带病放行条款');

  // skills/handoff/SKILL.md 包含 inherit 与 share 双工作区收口与清理指引
  const handoffSkill = readFileSync('skills/handoff/SKILL.md', 'utf8');
  assert.match(handoffSkill, /workspace: "inherit"/);
  assert.match(handoffSkill, /workspace: "share"/);
  assert.match(handoffSkill, /严禁触碰 Git 暂存区/);
});

async function connectInMemoryMcp(options = {}) {
  const server = createTianGongMcpServer(options);
  const client = new Client({ name: 'tiangong-unit-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport)
  ]);
  return {
    client,
    server,
    async close() {
      await Promise.allSettled([client.close(), server.close()]);
    }
  };
}

test('MCP Server dev_server 门控、热更新联动与离线兜底行为', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-mcp-gate-'));
  const calls = [];
  let forceOffline = false;

  const mockSidecarRequest = async (path, opts = {}) => {
    calls.push({ path, opts });
    if (forceOffline) {
      return {
        ok: false,
        status: 0,
        code: 'SIDECAR_UNAVAILABLE',
        error: '天工 Sidecar 尚未运行，请重启 Antigravity 以激活服务器管理底座。'
      };
    }
    if (path === '/settings/reload') {
      return { ok: true, status: 200, data: { ok: true } };
    }
    if (path === '/servers/start') {
      return {
        ok: true,
        status: 200,
        data: {
          server: { name: opts.body?.name, status: 'running', pid: 4321, url: 'http://localhost:5173' },
          ready: true,
          url: 'http://localhost:5173',
          recentLogs: []
        }
      };
    }
    return { ok: true, status: 200, data: {} };
  };

  const session = await connectInMemoryMcp({ dataDir, sidecarRequestFn: mockSidecarRequest });
  try {
    const listed = await session.client.listTools();
    const modelTools = listed.tools.filter((t) => {
      const vis = t._meta?.ui?.visibility;
      return !Array.isArray(vis) || vis.includes('model');
    });
    const appTools = listed.tools.filter((t) => !modelTools.some((m) => m.name === t.name));
    assert.equal(modelTools.length, 6);
    assert.equal(appTools.length, 10);

    // 1. open_tiangong 支持 dev-servers 页签
    const opened = await session.client.callTool({ name: 'open_tiangong', arguments: { tab: 'dev-servers' } });
    assert.equal(opened.structuredContent.initialTab, 'dev-servers');

    // 2. dev_server_start client timeoutMs 须覆盖 (timeoutSec + 10) * 1000
    await session.client.callTool({
      name: 'dev_server_start',
      arguments: { workspaceRoot: process.cwd(), name: 'web', timeoutSec: 45 }
    });
    const startCall = calls.find((c) => c.path === '/servers/start');
    assert.ok(startCall);
    assert.equal(startCall.opts.body.waitForReady, true);
    assert.ok(startCall.opts.timeoutMs >= 55000);

    // 3. 保存配置异步触发 /settings/reload，关闭 agentToolsEnabled 后门控 5 个模型工具返回 AGENT_TOOLS_DISABLED
    calls.length = 0;
    await session.client.callTool({
      name: 'tg_save_settings',
      arguments: { patch: { modules: { devServers: { agentToolsEnabled: false } } } }
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(calls.some((c) => c.path === '/settings/reload'));

    const gatedCalls = [
      ['dev_server_list', { workspaceRoot: process.cwd() }],
      ['dev_server_configure', { workspaceRoot: process.cwd(), action: 'upsert', config: { name: 'web', runtimeExecutable: 'node' } }],
      ['dev_server_start', { workspaceRoot: process.cwd(), name: 'web' }],
      ['dev_server_stop', { workspaceRoot: process.cwd(), name: 'web' }],
      ['dev_server_logs', { workspaceRoot: process.cwd(), name: 'web' }]
    ];
    const callCountBeforeGate = calls.length;
    for (const [toolName, args] of gatedCalls) {
      const res = await session.client.callTool({ name: toolName, arguments: args });
      assert.equal(res.isError, true, `${toolName} 在 agentToolsEnabled=false 时必须返回 isError: true`);
      assert.equal(res.structuredContent?.code, 'AGENT_TOOLS_DISABLED');
    }
    assert.equal(calls.length, callCountBeforeGate, '被门控拦截时不得继续请求 Sidecar');

    // 4. 恢复默认重新开启并验证 Sidecar 离线兜底
    await session.client.callTool({ name: 'tg_reset_settings', arguments: {} });
    await new Promise((r) => setTimeout(r, 20));
    forceOffline = true;

    const offlineList = await session.client.callTool({
      name: 'dev_server_list',
      arguments: { workspaceRoot: process.cwd() }
    });
    assert.equal(offlineList.structuredContent.sidecarReady, false);
    assert.deepEqual(offlineList.structuredContent.servers, []);

    const offlineManual = await session.client.callTool({
      name: 'tg_dev_servers_cdp_action',
      arguments: { action: 'getManualCommand' }
    });
    assert.equal(offlineManual.isError, undefined);
    assert.equal(offlineManual.structuredContent.ok, true);
    assert.match(offlineManual.structuredContent.command, /--remote-debugging-port=0/);
  } finally {
    await session.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('MCP Server Mock Sidecar 控制面端到端转发：runtime 鉴权与全部新增工具闭环', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-mcp-mock-sc-'));
  const rtDir = join(dataDir, 'runtime');
  mkdirSync(rtDir, { recursive: true });

  const expectedToken = 'b'.repeat(48);
  const requestsSeen = [];

  const mockServer = createServer(async (req, res) => {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'UNAUTHORIZED', error: 'missing or invalid token' }));
      return;
    }

    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const body = bodyText ? JSON.parse(bodyText) : null;
    requestsSeen.push({ method: req.method, url: req.url, body });

    const sendJson = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };

    if (req.method === 'GET' && req.url === '/health') {
      return sendJson(200, {
        id: 'tiangong-bridge',
        version: '0.5.0',
        pid: process.pid,
        cdp: { connected: true, attachedWindows: 1, everConnected: true, lastError: '' },
        runningCount: 1,
        settingsEnabled: true
      });
    }
    if (req.method === 'POST' && req.url === '/servers/all') {
      return sendJson(200, {
        running: [{ name: 'web', status: 'running', actualPort: 5173, url: 'http://localhost:5173' }]
      });
    }
    if (req.method === 'POST' && req.url === '/servers/list') {
      return sendJson(200, {
        workspaceRoot: body.workspaceRoot,
        servers: [{ name: 'web', status: 'stopped', configuredPort: 5173 }],
        detected: body.includeDetected ? [{ name: 'api', runtimeExecutable: 'node', detected: true }] : [],
        otherRunning: []
      });
    }
    if (req.method === 'POST' && req.url === '/servers/configure') {
      return sendJson(200, {
        saved: true,
        targetPath: join(body.workspaceRoot, '.claude', 'launch.json'),
        source: body.target || 'launch.json',
        config: body.config,
        servers: [body.config]
      });
    }
    if (req.method === 'POST' && req.url === '/servers/start') {
      if (body.name === 'port-conflict') {
        return sendJson(409, { code: 'PORT_IN_USE', error: '端口 5173 已被占用' });
      }
      return sendJson(200, {
        server: { name: body.name, status: 'running', pid: 8888, actualPort: 5173, url: 'http://localhost:5173' },
        ready: true,
        url: 'http://localhost:5173',
        recentLogs: [{ seq: 1, ts: Date.now(), stream: 'stdout', text: 'Local: http://localhost:5173/' }]
      });
    }
    if (req.method === 'POST' && req.url === '/servers/logs') {
      return sendJson(200, {
        name: body.name,
        status: 'running',
        actualPort: 5173,
        url: 'http://localhost:5173',
        nextSeq: 2,
        totalBuffered: 1,
        lines: [{ seq: 1, ts: Date.now(), stream: 'stdout', text: 'ready in 120ms' }]
      });
    }
    if (req.method === 'POST' && req.url === '/servers/stop') {
      return sendJson(200, {
        stopped: body.all ? ['web'] : [body.name],
        servers: [{ name: body.name || 'web', status: 'stopped', pid: null }]
      });
    }
    if (req.method === 'POST' && req.url === '/servers/open-url') {
      return sendJson(200, { opened: true, url: body.url });
    }
    if (req.method === 'POST' && req.url === '/cdp/action') {
      if (body?.action === 'relaunchWithCdp') {
        return sendJson(200, {
          ok: false,
          scheduled: true,
          reason: 'ack-timeout-blocked-24h',
          error: '重启器未能在预期时间内响应（可能被安全软件拦截，已暂时熔断），请改用手动启动命令。',
          verified: { ok: false, blocked: true, reason: 'ack-timeout-blocked-24h' },
          manualCommand: '"Antigravity.exe" --remote-debugging-port=0'
        });
      }
      return sendJson(200, { patchedCount: 1, updated: ['mock/Antigravity.lnk'] });
    }
    return sendJson(404, { code: 'NOT_FOUND', error: 'unknown route' });
  });

  await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
  const addr = mockServer.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;

  writeFileSync(
    join(rtDir, `${process.pid}-mock.json`),
    JSON.stringify({
      id: 'tiangong-bridge',
      pid: process.pid,
      version: '0.5.0',
      port,
      token: expectedToken,
      startedAt: Date.now()
    }),
    'utf8'
  );

  let session = null;
  try {
    session = await connectInMemoryMcp({ dataDir });
    const ws = process.cwd();

    const listRes = await session.client.callTool({
      name: 'dev_server_list',
      arguments: { workspaceRoot: ws, includeDetected: true }
    });
    assert.equal(listRes.structuredContent.sidecarReady, true);
    assert.equal(listRes.structuredContent.servers.length, 1);
    assert.equal(listRes.structuredContent.detected.length, 1);

    const cfgRes = await session.client.callTool({
      name: 'dev_server_configure',
      arguments: {
        workspaceRoot: ws,
        action: 'upsert',
        target: 'launch.json',
        config: { name: 'web', runtimeExecutable: 'pnpm', runtimeArgs: ['run', 'dev'], port: 5173 }
      }
    });
    assert.equal(cfgRes.structuredContent.saved, true);
    assert.equal(cfgRes.structuredContent.source, 'launch.json');

    const startRes = await session.client.callTool({
      name: 'dev_server_start',
      arguments: { workspaceRoot: ws, name: 'web' }
    });
    assert.equal(startRes.structuredContent.ready, true);
    assert.equal(startRes.structuredContent.url, 'http://localhost:5173');

    const logsRes = await session.client.callTool({
      name: 'dev_server_logs',
      arguments: { workspaceRoot: ws, name: 'web' }
    });
    assert.equal(logsRes.structuredContent.lines.length, 1);
    assert.equal(logsRes.structuredContent.nextSeq, 2);
    const logsReq = requestsSeen.find((r) => r.url === '/servers/logs');
    assert.equal(logsReq.body.tail, 80);

    const stopRes = await session.client.callTool({
      name: 'dev_server_stop',
      arguments: { workspaceRoot: ws, name: 'web' }
    });
    assert.deepEqual(stopRes.structuredContent.stopped, ['web']);

    const statusRes = await session.client.callTool({
      name: 'tg_dev_servers_status',
      arguments: {}
    });
    assert.equal(statusRes.structuredContent.sidecarReady, true);
    assert.equal(statusRes.structuredContent.health.cdp.attachedWindows, 1);
    assert.equal(statusRes.structuredContent.running.length, 1);
    assert.match(statusRes.structuredContent.manualCommand, /--remote-debugging-port=0/);

    const restartAct = await session.client.callTool({
      name: 'tg_dev_servers_action',
      arguments: { action: 'restart', workspaceRoot: ws, name: 'web' }
    });
    assert.equal(restartAct.structuredContent.ok, true);
    assert.equal(restartAct.structuredContent.action, 'restart');
    const restartReq = requestsSeen.filter((r) => r.url === '/servers/start').pop();
    assert.equal(restartReq.body.restart, true);

    const stopAllAct = await session.client.callTool({
      name: 'tg_dev_servers_action',
      arguments: { action: 'stopAll' }
    });
    assert.equal(stopAllAct.structuredContent.ok, true);
    const stopAllReq = requestsSeen.filter((r) => r.url === '/servers/stop').pop();
    assert.equal(stopAllReq.body.all, true);

    const openUrlAct = await session.client.callTool({
      name: 'tg_dev_servers_action',
      arguments: { action: 'openUrl', url: 'http://localhost:5173' }
    });
    assert.equal(openUrlAct.structuredContent.ok, true);

    const failAct = await session.client.callTool({
      name: 'tg_dev_servers_action',
      arguments: { action: 'start', workspaceRoot: ws, name: 'port-conflict' }
    });
    assert.equal(failAct.isError, true);
    assert.equal(failAct.structuredContent.ok, false);
    assert.equal(failAct.structuredContent.code, 'PORT_IN_USE');

    const cdpAct = await session.client.callTool({
      name: 'tg_dev_servers_cdp_action',
      arguments: { action: 'patchLaunchers' }
    });
    assert.equal(cdpAct.structuredContent.ok, true);
    assert.equal(cdpAct.structuredContent.patchedCount, 1);

    const relaunchAct = await session.client.callTool({
      name: 'tg_dev_servers_cdp_action',
      arguments: { action: 'relaunchWithCdp' }
    });
    assert.equal(relaunchAct.isError, undefined);
    assert.equal(relaunchAct.structuredContent.ok, false);
    assert.equal(relaunchAct.structuredContent.verified?.blocked, true);
    assert.equal(relaunchAct.structuredContent.manualCommand, '"Antigravity.exe" --remote-debugging-port=0');
  } finally {
    if (session) await session.close();
    await new Promise((resolve) => mockServer.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('updater 热更新 Sidecar 联动：空闲停机与活跃服务避让备注', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-upd-sc-'));
  const pluginRoot = join(root, 'plugin');
  const dataDir = join(root, 'data');
  mkdirSync(pluginRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const buildMockBundle = (version) => {
    const base = collectReleaseBundle(process.cwd());
    const files = base.files.map((item) => {
      if (item.path !== 'plugin.json') return { ...item };
      const meta = JSON.parse(Buffer.from(item.data, 'base64').toString('utf8'));
      meta.version = version;
      const buf = Buffer.from(JSON.stringify(meta, null, 2) + '\n', 'utf8');
      return { path: 'plugin.json', sha256: sha256Hex(buf), data: buf.toString('base64') };
    });
    return validateReleaseBundle({ format: 1, id: 'tiangong', version, files });
  };

  try {
    const bundleV2 = buildMockBundle('0.2.0');
    const gzV2 = encodeReleaseBundle(bundleV2);
    const shaV2 = sha256Hex(gzV2);
    const assetName = releaseBundleFilename('0.2.0');

    const mockFetcher = async (url) => {
      if (url.includes('/releases/latest')) {
        const body = JSON.stringify({
          tag_name: 'v0.2.0',
          assets: [{ name: assetName, state: 'uploaded', digest: `sha256:${shaV2}` }]
        });
        const buf = Buffer.from(body, 'utf8');
        return {
          ok: true,
          status: 200,
          url,
          body: (async function* () { yield buf; })(),
          async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); }
        };
      }
      return {
        ok: true,
        status: 200,
        url: 'https://objects.githubusercontent.com/bundle',
        body: (async function* () { yield gzV2; })(),
        async arrayBuffer() { return gzV2.buffer.slice(gzV2.byteOffset, gzV2.byteOffset + gzV2.byteLength); }
      };
    };

    const stopCalls = [];
    const idleOutcome = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.1.0',
      fetcher: mockFetcher,
      restartFn: async () => ({ restarted: true }),
      stopSidecarFn: async (dir, opts) => {
        stopCalls.push({ dir, opts });
        return { stopped: 1, skippedBusy: 0 };
      },
      now: 1_800_000_000_000
    });
    assert.equal(idleOutcome.updated, true);
    assert.equal(stopCalls.length, 1);
    assert.deepEqual(stopCalls[0].opts, { onlyIfIdle: true });
    assert.equal(idleOutcome.state.sidecarNotice, '');

    const busyOutcome = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.1.0',
      fetcher: mockFetcher,
      restartFn: async () => ({ restarted: true }),
      stopSidecarFn: async () => ({ stopped: 0, skippedBusy: 1 }),
      now: 1_800_000_100_000
    });
    assert.equal(busyOutcome.updated, true);
    assert.match(busyOutcome.state.sidecarNotice, /存在运行中的开发服务，Sidecar 将在服务停止或重启客户端后生效/);
    const autoEvents = readEvents({ dataDir, event: 'AutoUpdate' });
    assert.ok(autoEvents.some((e) => e.reason.includes('存在运行中的开发服务，Sidecar 将在服务停止或重启客户端后生效')));

    const syncThrowOutcome = await runUpdateInstall({
      dataDir,
      pluginRoot,
      currentVersion: '0.1.0',
      fetcher: mockFetcher,
      restartFn: async () => ({ restarted: true }),
      stopSidecarFn: () => { throw new Error('sync-boom'); },
      now: 1_800_000_200_000
    });
    assert.equal(syncThrowOutcome.updated, true);
    assert.equal(syncThrowOutcome.sidecar.stopped, 0);
    assert.equal(syncThrowOutcome.sidecar.skippedBusy, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
