import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { appendEvent } from '../src/core/events.mjs';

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
        { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'tg_clear_events', arguments: {} } }
      ]
    );

    const nonWarningStderr = stderr
      .split(/\r?\n/)
      .filter((line) => line.trim() && !/ExperimentalWarning:\s*SQLite|--trace-warnings/.test(line))
      .join('\n');
    assert.equal(nonWarningStderr, '');
    assert.equal(results[1].result.serverInfo.name, 'tiangong');

    // 验证仅 1 个模型可见工具，其余全设 visibility: ["app"]
    const tools = results[2].result.tools;
    const modelVisible = tools.filter((t) => {
      const vis = t._meta?.ui?.visibility;
      return !Array.isArray(vis) || vis.includes('model');
    });
    assert.equal(modelVisible.length, 1);
    assert.equal(modelVisible[0].name, 'open_tiangong');
    assert.equal(modelVisible[0]._meta.ui.resourceUri, 'ui://tiangong/app.html');
    assert.deepEqual(modelVisible[0]._meta['com.google.antigravity/ui'].entrypoints, [
      { type: 'aux_pane', title: '天工' },
      { type: 'global', title: '天工' }
    ]);

    const appOnly = tools.filter((t) => t.name !== 'open_tiangong');
    assert.equal(appOnly.length, 7);
    const appOnlyNames = new Set(appOnly.map((t) => t.name));
    assert.ok(appOnlyNames.has('tg_check_update'));
    assert.ok(appOnlyNames.has('tg_apply_update'));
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
    assert.equal(results[8].result.structuredContent.events.length, 1);
    assert.equal(results[8].result.structuredContent.totalSavedUsd, 1.25);
    assert.equal(results[9].result.structuredContent.cleared, true);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('仓库编码与合规门禁：.ps1 UTF-8 带 BOM、JSON 无 BOM、plugin.json 白名单、AGENTS.md 无硬编码模型', () => {
  // .ps1 必须带 UTF-8 BOM
  const ps1 = readFileSync('scripts/install.ps1');
  assert.deepEqual([...ps1.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'scripts/install.ps1 必须为 UTF-8 带 BOM');

  // JSON 必须无 BOM
  for (const jsonFile of ['plugin.json', 'hooks.json', 'mcp_config.json', 'package.json']) {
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

  // rules/AGENTS.md 无 frontmatter、不硬编码具体模型 ID、包含决策完备审改分工与退回约束
  const agentsMd = readFileSync('rules/AGENTS.md', 'utf8');
  assert.equal(agentsMd.startsWith('---'), false, '插件内 rules/AGENTS.md 不应包含 YAML frontmatter');
  assert.equal(/gemini-4-(?:neon|hydrogen|carbon|argon)|gemini-3\.8-flash/i.test(agentsMd), false, '静态规则不应写死具体模型 ID');
  assert.match(agentsMd, /审查出方案、修复只落地/);
  assert.match(agentsMd, /唯一拍板的修复规格/);
  assert.match(agentsMd, /严禁开放式方向表述/);
  assert.match(agentsMd, /缺决策退回规则/);
  assert.match(agentsMd, /精确现象、报错原文与期望标准/);
  assert.match(agentsMd, /同款决策完备修复规格/);
});
