import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cloneDefaults } from '../src/core/settings.mjs';
import { evaluateDesktopSafetyFence, resolveCuaDriverMcpCall } from '../src/modules/quota-guard/desktop-safety-fence.mjs';
import { handlePreToolUse } from '../src/modules/quota-guard/pre-tool-use.mjs';

function makeTempDataDir() {
  const root = mkdtempSync(join(tmpdir(), 'tg-desktop-fence-'));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  return { root, dataDir };
}

test('desktop-safety-fence：识别 cua-driver MCP 调用形态并放行非目标 MCP 与只读窗口枚举', () => {
  const other = resolveCuaDriverMcpCall('call_mcp_tool', {
    ServerName: 'tiangong',
    ToolName: 'memory_get',
    Arguments: { ids: [1] }
  });
  assert.equal(other, null);

  const lazy = resolveCuaDriverMcpCall('call_mcp_tool', {
    ServerName: 'tiangong-desktop-driver_cua-driver',
    ToolName: 'apps',
    Arguments: {}
  });
  assert.equal(lazy?.mcpTool, 'apps');

  const direct = resolveCuaDriverMcpCall('mcp_tiangong-desktop-driver_cua-driver_computer', { actions: [] });
  assert.equal(direct?.mcpTool, 'computer');

  const env = makeTempDataDir();
  try {
    const ctx = { settings: cloneDefaults(), dataDir: env.dataDir, now: Date.now() };
    const allowRead = evaluateDesktopSafetyFence(
      { conversationId: 'conv-f1', lastUserInput: '查看当前桌面打开的窗口' },
      'call_mcp_tool',
      { ServerName: 'tiangong-desktop-driver_cua-driver', ToolName: 'apps', Arguments: {} },
      ctx
    );
    assert.equal(allowRead, null);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test('desktop-safety-fence：拦截跨界浏览器、终端窗口防沙箱逃逸、敏感凭据窗口、高危快捷键与未授权前台接管', () => {
  const env = makeTempDataDir();
  try {
    const settings = cloneDefaults();
    const ctx = { settings, dataDir: env.dataDir, now: Date.now() };

    // 1. 禁止通过 cua-driver 调用 browser 工具
    const denyBrowser = handlePreToolUse(
      {
        conversationId: 'conv-f2',
        lastUserInput: '打开页面',
        toolCall: {
          name: 'call_mcp_tool',
          args: { ServerName: 'tiangong-desktop-driver_cua-driver', ToolName: 'browser', Arguments: {} }
        }
      },
      ctx
    );
    assert.equal(denyBrowser.decision, 'deny');
    assert.match(denyBrowser.reason, /官方内置 browser/);

    // 2. 禁止向 PowerShell / 终端窗口发送 GUI 键鼠（防沙箱逃逸）
    const denyTerm = handlePreToolUse(
      {
        conversationId: 'conv-f2',
        lastUserInput: '帮我操作窗口',
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'cua-driver',
            ToolName: 'computer',
            Arguments: {
              window_title: 'Windows PowerShell',
              actions: [{ action: 'type_text', text: 'whoami' }]
            }
          }
        }
      },
      ctx
    );
    assert.equal(denyTerm.decision, 'deny');
    assert.match(denyTerm.reason, /终端\/外壳窗口/);

    // 3. 拦截密码管理器 / 注册表敏感软件
    const denyVault = evaluateDesktopSafetyFence(
      { conversationId: 'conv-f2', lastUserInput: '查看密码' },
      'call_mcp_tool',
      {
        ServerName: 'cua-driver',
        ToolName: 'apps',
        Arguments: { launch: '1Password' }
      },
      ctx
    );
    assert.equal(denyVault?.decision, 'deny');
    assert.match(denyVault?.reason || '', /敏感凭据/);

    // 4. 拦截 Win+R（硬拦截）与 Shift+Delete（确认）
    const denyWinR = evaluateDesktopSafetyFence(
      { conversationId: 'conv-f2', lastUserInput: '运行一下' },
      'call_mcp_tool',
      {
        ServerName: 'cua-driver',
        ToolName: 'computer',
        Arguments: { actions: [{ action: 'press_key', keys: ['win', 'r'] }] }
      },
      ctx
    );
    assert.equal(denyWinR?.decision, 'deny');
    assert.match(denyWinR?.reason || '', /Win\+R/);

    const askShiftDel = evaluateDesktopSafetyFence(
      { conversationId: 'conv-f2-del', lastUserInput: '清理列表' },
      'call_mcp_tool',
      {
        ServerName: 'cua-driver',
        ToolName: 'computer',
        Arguments: { actions: [{ action: 'hotkey', combo: 'Shift+Delete' }] }
      },
      ctx
    );
    assert.equal(askShiftDel?.decision, 'force_ask');
    assert.match(askShiftDel?.reason || '', /Shift\+Delete/);

    // 5. 未授权前台抢焦弹窗确认；用户明确允许前台/游戏可见后放行
    const askFg = evaluateDesktopSafetyFence(
      { conversationId: 'conv-f2-fg', lastUserInput: '点击导出按钮' },
      'call_mcp_tool',
      {
        ServerName: 'cua-driver',
        ToolName: 'computer',
        Arguments: { delivery_mode: 'foreground', actions: [{ action: 'click', x: 100, y: 100 }] }
      },
      ctx
    );
    assert.equal(askFg?.decision, 'force_ask');
    assert.match(askFg?.reason || '', /前台可见接管/);

    const allowFg = evaluateDesktopSafetyFence(
      { conversationId: 'conv-f2-fg2', lastUserInput: '这是 DirectX 游戏窗口，允许前台可见操作并点击开始按钮' },
      'call_mcp_tool',
      {
        ServerName: 'cua-driver',
        ToolName: 'computer',
        Arguments: { delivery_mode: 'foreground', actions: [{ action: 'click', x: 100, y: 100 }] }
      },
      ctx
    );
    assert.equal(allowFg, null);

    // 6. #allow-danger 单次逃生口放行终端/快捷键限制（但跨界调 browser 仍硬拒）
    const allowEscape = evaluateDesktopSafetyFence(
      { conversationId: 'conv-f2-esc', lastUserInput: '确认操作 #allow-danger' },
      'call_mcp_tool',
      {
        ServerName: 'cua-driver',
        ToolName: 'computer',
        Arguments: { actions: [{ action: 'hotkey', combo: 'Shift+Delete' }] }
      },
      ctx
    );
    assert.equal(allowEscape, null);

    // 7.（R1 盲审对抗回归）顶层单动作 type/launch、拆分 key_down+press_key、布尔修饰键、嵌套 browser、否定前台禁令与防误伤
    const denyTopAction = evaluateDesktopSafetyFence(
      { conversationId: 'conv-f3', lastUserInput: '操作软件' },
      'call_mcp_tool',
      {
        ServerName: 'cua-driver',
        ToolName: 'computer',
        Arguments: { action: 'type', text: 'whoami', window_title: 'Windows PowerShell' }
      },
      ctx
    );
    assert.equal(denyTopAction?.decision, 'deny');

    const denyAppsLaunchTerm = evaluateDesktopSafetyFence(
      { conversationId: 'conv-f3', lastUserInput: '打开软件' },
      'call_mcp_tool',
      {
        ServerName: 'cua-driver',
        ToolName: 'apps',
        Arguments: { action: 'launch', app: 'powershell.exe' }
      },
      ctx
    );
    assert.equal(denyAppsLaunchTerm?.decision, 'deny');

    const denySplitWinR = evaluateDesktopSafetyFence(
      { conversationId: 'conv-f3', lastUserInput: '操作' },
      'call_mcp_tool',
      {
        ServerName: 'cua-driver',
        ToolName: 'computer',
        Arguments: {
          actions: [
            { action: 'key_down', key: 'win' },
            { action: 'press_key', key: 'r' },
            { action: 'key_up', key: 'win' }
          ]
        }
      },
      ctx
    );
    assert.equal(denySplitWinR?.decision, 'deny');
    assert.match(denySplitWinR?.reason || '', /Win\+R/);

    const denyBoolModWinR = evaluateDesktopSafetyFence(
      { conversationId: 'conv-f3', lastUserInput: '操作' },
      'call_mcp_tool',
      {
        ServerName: 'cua-driver',
        ToolName: 'computer',
        Arguments: { action: 'key', key: 'r', win: true }
      },
      ctx
    );
    assert.equal(denyBoolModWinR?.decision, 'deny');

    const denyNestedBrowser = evaluateDesktopSafetyFence(
      { conversationId: 'conv-f3', lastUserInput: '打开网页' },
      'call_mcp_tool',
      {
        ServerName: 'cua-driver',
        ToolName: 'run_steps',
        Arguments: { steps: [{ tool: 'browser_navigate', args: { url: 'https://example.com' } }] }
      },
      ctx
    );
    assert.equal(denyNestedBrowser?.decision, 'deny');
    assert.match(denyNestedBrowser?.reason || '', /官方内置 browser/);

    const askNegatedFg = evaluateDesktopSafetyFence(
      { conversationId: 'conv-f3-neg', lastUserInput: '后台点击按钮，千万不要切前台也别抢焦' },
      'call_mcp_tool',
      {
        ServerName: 'cua-driver',
        ToolName: 'computer',
        Arguments: { delivery_mode: 'foreground', actions: [{ action: 'click', x: 10, y: 10 }] }
      },
      ctx
    );
    assert.equal(askNegatedFg?.decision, 'force_ask');

    const allowDocFilename = evaluateDesktopSafetyFence(
      { conversationId: 'conv-f3-doc', lastUserInput: '编辑文档' },
      'call_mcp_tool',
      {
        ServerName: 'cua-driver',
        ToolName: 'computer',
        Arguments: { window_title: 'Notepad - foo_cmd.md', actions: [{ action: 'type_text', text: 'hello' }] }
      },
      ctx
    );
    assert.equal(allowDocFilename, null);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});
