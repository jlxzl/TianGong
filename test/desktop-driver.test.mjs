import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildDesktopDriverInstallHint,
  detectCuaDriver,
  detectCuaDriverAsync,
  findCuaDriverBinary,
  getCuaDriverInstallCommand,
  probeAndSyncDesktopDriver,
  probeAndSyncDesktopDriverAsync,
  probeDesktopDriverFast,
  readGlobalDesktopAgentRegistration,
  syncGlobalDesktopAgentRegistration
} from '../src/core/desktop-driver.mjs';
import { buildCapabilitiesSnapshot } from '../src/core/runtime-overview.mjs';
import { cloneDefaults, loadSettings, saveSettings } from '../src/core/settings.mjs';
import { handlePreInvocation } from '../src/modules/quota-guard/pre-invocation.mjs';
import { handlePreToolUse } from '../src/modules/quota-guard/pre-tool-use.mjs';
import { analyzeCurrentTurnVerification } from '../src/modules/quota-guard/live-verification-guard.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'tg-desktop-driver-'));
  const dataDir = join(root, 'plugin_data');
  const geminiConfigDir = join(root, 'gemini_config');
  const fakeBinDir = join(root, 'bin');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(geminiConfigDir, { recursive: true });
  mkdirSync(fakeBinDir, { recursive: true });
  return { root, dataDir, geminiConfigDir, fakeBinDir };
}

test('desktop-driver 探测：未安装与已安装（PATH / fallback 目录 / doctor）及安装提示文案', () => {
  const env = makeTempEnv();
  try {
    const missing = detectCuaDriver({
      dataDir: env.dataDir,
      platform: 'win32',
      env: { PATH: env.fakeBinDir, LOCALAPPDATA: join(env.root, 'local') },
      homeDir: env.root,
      runDoctor: true
    });
    assert.equal(missing.installed, false);
    assert.equal(missing.installCommand, getCuaDriverInstallCommand('win32'));
    assert.match(buildDesktopDriverInstallHint({ platform: 'win32' }), /irm https:\/\/cua\.ai\/driver\/install\.ps1 \| iex/);
    assert.match(buildDesktopDriverInstallHint({ platform: 'darwin' }), /curl -fsSL https:\/\/cua\.ai\/driver\/install\.sh/);

    // 模拟 Windows 官方默认安装目录（Programs\Cua\cua-driver\bin）在未刷新 PATH 时的兜底探测
    const fallbackCuaDir = join(env.root, 'local', 'Programs', 'Cua', 'cua-driver', 'bin');
    mkdirSync(fallbackCuaDir, { recursive: true });
    const fallbackExe = join(fallbackCuaDir, 'cua-driver.exe');
    writeFileSync(fallbackExe, 'stub', 'utf8');
    const locatedFallback = findCuaDriverBinary({
      platform: 'win32',
      env: { PATH: '', LOCALAPPDATA: join(env.root, 'local') },
      homeDir: env.root
    });
    assert.equal(locatedFallback.installed, true);
    assert.equal(locatedFallback.inPath, false);
    assert.equal(locatedFallback.source, 'fallback_dir');
    assert.equal(locatedFallback.binaryPath, fallbackExe);

    // homeDir 为空或 null 时保持 Fail-Open，不抛错且不误扫相对 cwd 路径
    const probedPaths = [];
    const emptyHomeWin = findCuaDriverBinary({
      platform: 'win32',
      env: { PATH: '', LOCALAPPDATA: '' },
      homeDir: '',
      existsSyncImpl: (p) => {
        probedPaths.push(String(p));
        return false;
      }
    });
    assert.equal(emptyHomeWin.installed, false);
    assert.deepEqual(probedPaths, []);

    const nullHomeLinux = findCuaDriverBinary({
      platform: 'linux',
      env: { PATH: '' },
      homeDir: null,
      existsSyncImpl: (p) => {
        probedPaths.push(String(p));
        return false;
      }
    });
    assert.equal(nullHomeLinux.installed, false);
    assert.ok(probedPaths.length > 0 && probedPaths.every((p) => /^[\\/]/.test(p)));

    // 模拟在 PATH 放入 cua-driver.exe
    const fakeExe = join(env.fakeBinDir, 'cua-driver.exe');
    writeFileSync(fakeExe, 'stub', 'utf8');
    const located = findCuaDriverBinary({
      platform: 'win32',
      env: { PATH: env.fakeBinDir },
      homeDir: env.root
    });
    assert.equal(located.installed, true);
    assert.equal(located.inPath, true);
    assert.equal(located.binaryPath, fakeExe);

    const detected = detectCuaDriver({
      dataDir: env.dataDir,
      platform: 'win32',
      env: { PATH: env.fakeBinDir },
      homeDir: env.root,
      runDoctor: true,
      execFileSyncImpl: (_bin, args) => {
        if (args[0] === '--version') return 'cua-driver 0.91.0\n';
        if (args[0] === 'doctor') return 'all checks passed\n';
        if (args[0] === 'status') return 'daemon running\n';
        return '';
      }
    });
    assert.equal(detected.installed, true);
    assert.equal(detected.version, '0.91.0');
    assert.equal(detected.doctorOk, true);
    assert.match(detected.doctorSummary, /all checks passed/);

    // 热路径快查命中缓存并复核文件仍存在
    const fast = probeDesktopDriverFast({
      dataDir: env.dataDir,
      platform: 'win32',
      env: { PATH: '' },
      homeDir: env.root
    });
    assert.equal(fast.installed, true);
    assert.equal(fast.fromCache, true);
    assert.equal(fast.version, '0.91.0');
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test('desktop-driver 方案二自动注册：装好自动登记 ~/.gemini/config/agents.json，保留用户条目；卸载或关闭自动撤回', () => {
  const env = makeTempEnv();
  try {
    const agentsJsonPath = join(env.geminiConfigDir, 'agents.json');
    // 预置用户已有条目与 inherits
    writeFileSync(
      agentsJsonPath,
      JSON.stringify({
        inherits: [{ path: '/shared/team-agents.json' }],
        entries: [{ path: '/my/custom-agents', include_only: ['my-agent.md'] }]
      }, null, 2),
      'utf8'
    );

    const reg = syncGlobalDesktopAgentRegistration({
      enabled: true,
      installed: true,
      pluginRoot: REPO_ROOT,
      geminiConfigDir: env.geminiConfigDir,
      dataDir: env.dataDir
    });
    assert.equal(reg.ok, true);
    assert.equal(reg.registered, true);
    assert.equal(reg.changed, true);

    const afterAdd = JSON.parse(readFileSync(agentsJsonPath, 'utf8'));
    assert.equal(afterAdd.inherits.length, 1);
    assert.equal(afterAdd.entries.length, 2);
    assert.equal(afterAdd.entries[0].path, '/my/custom-agents');
    assert.deepEqual(afterAdd.entries[1].include_only, ['desktop.md']);
    assert.match(afterAdd.entries[1].path, /assets\/desktop-agent$/);

    // 幂等重复同步不重复写入
    const reg2 = syncGlobalDesktopAgentRegistration({
      enabled: true,
      installed: true,
      pluginRoot: REPO_ROOT,
      geminiConfigDir: env.geminiConfigDir,
      dataDir: env.dataDir
    });
    assert.equal(reg2.changed, false);
    assert.equal(reg2.action, 'unchanged');

    // 关闭开关或卸载 cua-driver 时仅移除天工条目，保留用户条目
    const unreg = syncGlobalDesktopAgentRegistration({
      enabled: false,
      installed: true,
      pluginRoot: REPO_ROOT,
      geminiConfigDir: env.geminiConfigDir,
      dataDir: env.dataDir
    });
    assert.equal(unreg.ok, true);
    assert.equal(unreg.registered, false);
    const afterRemove = JSON.parse(readFileSync(agentsJsonPath, 'utf8'));
    assert.equal(afterRemove.entries.length, 1);
    assert.equal(afterRemove.entries[0].path, '/my/custom-agents');

    // 无其他内容时自动清理空 agents.json
    rmSync(agentsJsonPath, { force: true });
    syncGlobalDesktopAgentRegistration({
      enabled: true,
      installed: true,
      pluginRoot: REPO_ROOT,
      geminiConfigDir: env.geminiConfigDir,
      dataDir: env.dataDir
    });
    assert.equal(existsSync(agentsJsonPath), true);
    const cleaned = syncGlobalDesktopAgentRegistration({
      enabled: true,
      installed: false,
      pluginRoot: REPO_ROOT,
      geminiConfigDir: env.geminiConfigDir,
      dataDir: env.dataDir
    });
    assert.equal(cleaned.action, 'removed_empty_manifest');
    assert.equal(existsSync(agentsJsonPath), false);

    // 损坏的用户 agents.json Fail-Open 不覆盖
    writeFileSync(agentsJsonPath, '{ broken json', 'utf8');
    const skipped = syncGlobalDesktopAgentRegistration({
      enabled: true,
      installed: true,
      pluginRoot: REPO_ROOT,
      geminiConfigDir: env.geminiConfigDir,
      dataDir: env.dataDir
    });
    assert.equal(skipped.ok, false);
    assert.equal(skipped.action, 'skipped_invalid_json');
    assert.equal(readFileSync(agentsJsonPath, 'utf8'), '{ broken json');
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test('desktop 子代理 Hook 模型路由与未安装拦截 + PreInvocation 按需提示 + 能力快照', () => {
  const env = makeTempEnv();
  try {
    const settings = cloneDefaults();
    settings.modules.quotaGuard.modelRouting.roles.desktopGui = 'gemini-4-hydrogen-high';
    saveSettings(settings, { dataDir: env.dataDir });

    const loaded = loadSettings({ dataDir: env.dataDir });
    assert.equal(loaded.modules.quotaGuard.modelRouting.roles.desktopGui, 'gemini-4-hydrogen-high');
    assert.equal(loaded.modules.quotaGuard.desktopGui.enabled, true);

    // 1. 未安装 cua-driver 时，invoke_subagent(TypeName="desktop") 应前置拦截并给出官方安装提示
    const denyMissing = handlePreToolUse(
      {
        conversationId: 'conv-dg-1',
        toolCall: {
          name: 'invoke_subagent',
          args: { TypeName: 'desktop', Role: '桌面操控', Model: 'flash', Prompt: '点击窗口保存按钮' }
        }
      },
      {
        settings: loaded,
        dataDir: env.dataDir,
        env: { PATH: env.fakeBinDir, LOCALAPPDATA: join(env.root, 'none') },
        homeDir: env.root,
        now: Date.now()
      }
    );
    assert.equal(denyMissing.decision, 'deny');
    assert.match(denyMissing.reason, /cua-driver/);
    assert.match(denyMissing.reason, /cua\.ai\/driver\/install/);

    // 2. 未安装时，PreInvocation 遇到原生桌面操控意图给出安装引导（网页任务不误触发）
    const webOnly = handlePreInvocation(
      {
        conversationId: 'conv-dg-web',
        invocationNum: 0,
        lastUserInput: '帮我打开 localhost:3000 网页点击登录按钮'
      },
      {
        settings: loaded,
        dataDir: env.dataDir,
        env: { PATH: env.fakeBinDir, LOCALAPPDATA: join(env.root, 'none') },
        homeDir: env.root,
        now: Date.now()
      }
    );
    const webMsgs = (webOnly.injectSteps || []).map((s) => s?.systemMessage?.systemMessage || '').join('\n');
    assert.doesNotMatch(webMsgs, /本地桌面 GUI/);

    const missingHint = handlePreInvocation(
      {
        conversationId: 'conv-dg-hint',
        invocationNum: 0,
        lastUserInput: '帮我点击本地桌面应用 WPF 窗口里的导出按钮'
      },
      {
        settings: loaded,
        dataDir: env.dataDir,
        env: { PATH: env.fakeBinDir, LOCALAPPDATA: join(env.root, 'none') },
        homeDir: env.root,
        now: Date.now()
      }
    );
    const missingText = (missingHint.injectSteps || []).map((s) => s?.systemMessage?.systemMessage || '').join('\n');
    assert.match(missingText, /cua-driver/);

    // 3. 安装 cua-driver 并探测同步后，invoke_subagent(TypeName="desktop", Model="flash") 自动路由到 desktopGui 轻量视觉模型
    const fakeBin = join(env.fakeBinDir, process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver');
    writeFileSync(fakeBin, 'stub', 'utf8');
    const synced = probeAndSyncDesktopDriver({
      enabled: true,
      pluginRoot: REPO_ROOT,
      geminiConfigDir: env.geminiConfigDir,
      dataDir: env.dataDir,
      env: { PATH: env.fakeBinDir },
      homeDir: env.root,
      execFileSyncImpl: () => 'cua-driver 0.91.0\n'
    });
    assert.equal(synced.installed, true);
    assert.equal(synced.registered, true);
    assert.equal(
      readGlobalDesktopAgentRegistration({ pluginRoot: REPO_ROOT, geminiConfigDir: env.geminiConfigDir }).registered,
      true
    );

    const routed = handlePreToolUse(
      {
        conversationId: 'conv-dg-2',
        toolCall: {
          name: 'invoke_subagent',
          args: { TypeName: 'desktop', Role: '桌面操控', Model: 'flash', Prompt: '查看客户端窗口状态' }
        }
      },
      {
        settings: loaded,
        dataDir: env.dataDir,
        env: { PATH: env.fakeBinDir },
        homeDir: env.root,
        now: Date.now()
      }
    );
    assert.equal(routed.decision, 'allow');
    assert.match(String(routed.overwrite?.Model || ''), /Hydrogen/i);
    assert.doesNotMatch(String(routed.overwrite?.Prompt || ''), /审查防凑数/);

    // 4. 能力总览快照准确汇总 desktopGui 与 desktopDriver
    const cap = buildCapabilitiesSnapshot({
      pluginRoot: REPO_ROOT,
      settings: loaded,
      dataDir: env.dataDir,
      configRoot: env.geminiConfigDir
    });
    assert.ok(cap.roles.some((r) => r.key === 'desktopGui'));
    assert.deepEqual(cap.guardSummary.desktopGui, { enabled: true, safetyGuardEnabled: true });
    assert.equal(cap.desktopDriver.installed, true);
    assert.equal(cap.desktopDriver.registered, true);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test('desktop 子代理实机验证证据：核验子代理 transcript 真实 cua-driver 观察回执，拒绝纯文本自述', () => {
  const env = makeTempEnv();
  try {
    const brainRoot = join(env.root, 'brain');
    const parentConvDir = join(brainRoot, 'parent-conv');
    const childId = 'desktop-child-1';
    const childLogDir = join(brainRoot, childId, '.system_generated', 'logs');
    mkdirSync(parentConvDir, { recursive: true });
    mkdirSync(childLogDir, { recursive: true });

    const baseEntries = [
      { type: 'USER_INPUT', created_at: '2026-12-31T10:00:00.000Z', content: '修复 WPF 窗体导出按钮并实机验证' },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-12-31T10:00:05.000Z',
        tool_calls: [{ id: 'w1', name: 'edit_file', args: { Path: 'src/MainWindow.cs' } }]
      },
      { type: 'GENERIC', step_index: 1, tool_call_id: 'w1', status: 'DONE', created_at: '2026-12-31T10:00:06.000Z', content: 'Edited src/MainWindow.cs' },
      {
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        created_at: '2026-12-31T10:00:10.000Z',
        tool_calls: [{ id: 'd1', name: 'invoke_subagent', args: { TypeName: 'desktop', Role: '桌面实测', Model: 'flash', Prompt: '点击导出按钮并确认状态栏提示成功' } }]
      },
      {
        type: 'GENERIC',
        step_index: 2,
        tool_call_id: 'd1',
        status: 'DONE',
        created_at: '2026-12-31T10:00:11.000Z',
        content: `Created the following subagent:\n{\n  "conversationId": "${childId}"\n}`
      },
      {
        type: 'SYSTEM_MESSAGE',
        step_index: 3,
        status: 'DONE',
        created_at: '2026-12-31T10:00:25.000Z',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T10:00:25Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=状态：DONE，已点击导出按钮并确认成功`
      }
    ];

    // 情况 1：子代理 transcript 没有任何 cua-driver 工具观察记录 -> 不得放行
    writeFileSync(join(childLogDir, 'transcript_full.jsonl'), '{"type":"PLANNER_RESPONSE","created_at":"2026-12-31T10:00:15.000Z","tool_calls":[]}\n', 'utf8');
    const fakeRes = analyzeCurrentTurnVerification(baseEntries, { brainConvDir: parentConvDir });
    assert.equal(fakeRes.hasLiveAfterWrite, false);

    // 情况 2：子代理 transcript 包含真实的 cua-driver computer 观察调用与结构化回执 -> 认定通过实机验证
    const childTranscript = [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-12-31T10:00:15.000Z',
        tool_calls: [{
          id: 'cua1',
          name: 'call_mcp_tool',
          args: { ServerName: 'tiangong-desktop-driver_cua-driver', ToolName: 'computer', Arguments: {} }
        }]
      }),
      JSON.stringify({
        type: 'GENERIC',
        step_index: 1,
        tool_call_id: 'cua1',
        status: 'DONE',
        created_at: '2026-12-31T10:00:18.000Z',
        content: '{"window_id":"w-101","snapshot_id":"s0001","elements":[{"token":"s0001:1","name":"导出成功"}]}'
      })
    ].join('\n') + '\n';
    writeFileSync(join(childLogDir, 'transcript_full.jsonl'), childTranscript, 'utf8');
    const realRes = analyzeCurrentTurnVerification(baseEntries, { brainConvDir: parentConvDir });
    assert.equal(realRes.hasLiveAfterWrite, true);
    assert.ok(realRes.liveSamples.includes('桌面 GUI 子代理实测'));

    // 情况 3：子代理通过 system idle 通知收口也同样验证真实 transcript
    const idleEntries = [
      ...baseEntries.slice(0, -1),
      {
        type: 'SYSTEM_MESSAGE',
        step_index: 3,
        status: 'DONE',
        created_at: '2026-12-31T10:00:25.000Z',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T10:00:25Z sender=system priority=MESSAGE_PRIORITY_HIGH content=Subagent ${childId} has gone idle. This was the subagent's most recent response: DONE`
      }
    ];
    const idleRes = analyzeCurrentTurnVerification(idleEntries, { brainConvDir: parentConvDir });
    assert.equal(idleRes.hasLiveAfterWrite, true);

    // 情况 4（R1 盲审回归）：返回空 windows 数组、BLOCKED 报告或经 send_message 伪装非 desktop 子代理均不得放行
    const emptyWindowsTranscript = [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        step_index: 1,
        created_at: '2026-12-31T10:00:15.000Z',
        tool_calls: [{ id: 'cua-empty', name: 'call_mcp_tool', args: { ServerName: 'cua-driver', ToolName: 'apps', Arguments: {} } }]
      }),
      JSON.stringify({
        type: 'GENERIC',
        step_index: 1,
        tool_call_id: 'cua-empty',
        status: 'DONE',
        created_at: '2026-12-31T10:00:16.000Z',
        content: '{"windows":[]}'
      })
    ].join('\n') + '\n';
    writeFileSync(join(childLogDir, 'transcript_full.jsonl'), emptyWindowsTranscript, 'utf8');
    assert.equal(analyzeCurrentTurnVerification(baseEntries, { brainConvDir: parentConvDir }).hasLiveAfterWrite, false);

    // 恢复有效 transcript，验证 BLOCKED 报告被拒绝、无描述符的 send_message 冒充被拒绝
    writeFileSync(join(childLogDir, 'transcript_full.jsonl'), childTranscript, 'utf8');
    const blockedEntries = [
      ...baseEntries.slice(0, -1),
      {
        type: 'SYSTEM_MESSAGE',
        step_index: 3,
        status: 'DONE',
        created_at: '2026-12-31T10:00:25.000Z',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-31T10:00:25Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=状态：BLOCKED，目标窗口需要 UAC 提权`
      }
    ];
    assert.equal(analyzeCurrentTurnVerification(blockedEntries, { brainConvDir: parentConvDir }).hasLiveAfterWrite, false);

    const sendMsgWithoutDesc = [
      baseEntries[0],
      baseEntries[1],
      baseEntries[2],
      {
        type: 'PLANNER_RESPONSE',
        step_index: 2,
        created_at: '2026-12-31T10:00:10.000Z',
        tool_calls: [{ id: 'sm1', name: 'send_message', args: { Recipient: childId, Message: '继续' } }]
      },
      {
        type: 'GENERIC',
        step_index: 2,
        tool_call_id: 'sm1',
        status: 'DONE',
        created_at: '2026-12-31T10:00:11.000Z',
        content: `Message sent to "${childId}".`
      },
      baseEntries[5]
    ];
    assert.equal(analyzeCurrentTurnVerification(sendMsgWithoutDesc, { brainConvDir: parentConvDir }).hasLiveAfterWrite, false);

    // 补齐合法 desktop 子代理描述符后 send_message 续操通过；非 desktop 描述符仍被拒
    const descDir = join(parentConvDir, '.system_generated', 'subagents');
    mkdirSync(descDir, { recursive: true });
    writeFileSync(join(descDir, `${childId}.json`), JSON.stringify({
      conversationId: childId,
      subagentDescriptor: { typeName: 'research' }
    }), 'utf8');
    assert.equal(analyzeCurrentTurnVerification(sendMsgWithoutDesc, { brainConvDir: parentConvDir }).hasLiveAfterWrite, false);

    writeFileSync(join(descDir, `${childId}.json`), JSON.stringify({
      conversationId: childId,
      subagentDescriptor: { typeName: 'tiangong-desktop:desktop' }
    }), 'utf8');
    assert.equal(analyzeCurrentTurnVerification(sendMsgWithoutDesc, { brainConvDir: parentConvDir }).hasLiveAfterWrite, true);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});

test('desktop-driver 异步探测与同步（Sidecar 非阻塞路径）', async () => {
  const env = makeTempEnv();
  try {
    const fakeBin = join(env.fakeBinDir, process.platform === 'win32' ? 'cua-driver.exe' : 'cua-driver');
    writeFileSync(fakeBin, 'stub', 'utf8');
    const mockExecFile = (_bin, args, _opts, cb) => {
      const cmd = args.at(-1);
      if (cmd === '--version') return cb(null, 'cua-driver 0.92.1\n', '');
      if (cmd === 'doctor') return cb(null, 'doctor ok\n', '');
      if (cmd === 'status') return cb(null, 'daemon active\n', '');
      return cb(null, '', '');
    };
    const det = await detectCuaDriverAsync({
      dataDir: env.dataDir,
      env: { PATH: env.fakeBinDir },
      homeDir: env.root,
      runDoctor: true,
      execFileImpl: mockExecFile
    });
    assert.equal(det.installed, true);
    assert.equal(det.version, '0.92.1');
    assert.equal(det.doctorOk, true);

    const synced = await probeAndSyncDesktopDriverAsync({
      enabled: true,
      pluginRoot: REPO_ROOT,
      geminiConfigDir: env.geminiConfigDir,
      dataDir: env.dataDir,
      env: { PATH: env.fakeBinDir },
      homeDir: env.root,
      execFileImpl: mockExecFile
    });
    assert.equal(synced.registered, true);
  } finally {
    rmSync(env.root, { recursive: true, force: true });
  }
});
