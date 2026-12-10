/**
 * 天工（TianGong）配置导入安全边界与端口清理防 TOCTOU / 控制面服务组路由单元测试
 * - 独立临时 dataDir + 隔离不存在的 ANTIGRAVITY_CDP_PORT_FILE
 * - 覆盖：panel.importSettings（正常导入/未确认拒绝/非法JSON/BOM/超256KB/__proto__隔离/sanitize纠偏）
 * - 覆盖：servers.killPortOwner（防TOCTOU/confirmPid校验/PID<100/宿主PID/受保护系统进程）与 /servers/* 新路由
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadSettings, saveSettings } from '../src/core/settings.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';
import { createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';
import { createControlServer, executeKillPortOwner } from '../src/sidecar/control-server.mjs';

test('panel.importSettings：正常导入、确认门禁、BOM/非法JSON/超限拒绝、原型污染隔离与 sanitizeSettings 纠偏', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-settings-import-'));
  const dataDir = join(root, 'data');
  const missingPortFile = join(root, 'missing-DevToolsActivePort');
  const prevCdpEnv = process.env.ANTIGRAVITY_CDP_PORT_FILE;
  process.env.ANTIGRAVITY_CDP_PORT_FILE = missingPortFile;
  mkdirSync(dataDir, { recursive: true });

  let settingsSyncCalls = 0;
  const supervisor = createServerSupervisor({ dataDir });
  const bridge = createCdpBridge({
    dataDir,
    supervisor,
    portFile: missingPortFile,
    onSettingsUpdated: () => {
      settingsSyncCalls += 1;
    }
  });

  try {
    // 预置一项初始值，用于验证被拒绝导入时原配置绝不被覆写
    saveSettings({
      modules: {
        quotaGuard: {
          quota: { freshnessMinutes: 15 }
        }
      }
    }, { dataDir });

    // 1. 未传 confirmOverwrite 或传 false 必须拒绝
    await assert.rejects(
      () => bridge.dispatchRpc('panel.importSettings', {
        settings: { enabled: false }
      }),
      (err) => err?.code === 'CONFIRMATION_REQUIRED'
    );
    await assert.rejects(
      () => bridge.dispatchRpc('panel.importSettings', {
        confirmOverwrite: false,
        settingsJson: '{"enabled":false}'
      }),
      (err) => err?.code === 'CONFIRMATION_REQUIRED'
    );
    assert.equal(loadSettings({ dataDir }).modules.quotaGuard.quota.freshnessMinutes, 15);
    assert.equal(settingsSyncCalls, 0);

    // 2. 拒绝 UTF-8 BOM
    await assert.rejects(
      () => bridge.dispatchRpc('panel.importSettings', {
        confirmOverwrite: true,
        settingsJson: '\uFEFF{"enabled":true}'
      }),
      (err) => err?.code === 'BOM_REJECTED'
    );

    // 3. 拒绝非法 JSON
    await assert.rejects(
      () => bridge.dispatchRpc('panel.importSettings', {
        confirmOverwrite: true,
        settingsJson: '{broken-json'
      }),
      (err) => err?.code === 'INVALID_JSON'
    );

    // 4. 拒绝非对象根节点（数组 / 字符串 / 数字 / null）
    for (const badRoot of ['[1, 2, 3]', '"hello"', '123', 'null']) {
      await assert.rejects(
        () => bridge.dispatchRpc('panel.importSettings', {
          confirmOverwrite: true,
          settingsJson: badRoot
        }),
        (err) => err?.code === 'INVALID_PARAMS'
      );
    }

    // 5. 拒绝超 256KB 配置
    const oversizedJson = JSON.stringify({ pad: 'x'.repeat(260 * 1024) });
    await assert.rejects(
      () => bridge.dispatchRpc('panel.importSettings', {
        confirmOverwrite: true,
        settingsJson: oversizedJson
      }),
      (err) => err?.code === 'PAYLOAD_TOO_LARGE'
    );

    // 6. 原型污染键剥离 + 越界数字与非法枚举纠正（通过 settingsJson）
    const maliciousJson = JSON.stringify({
      enabled: true,
      modules: {
        quotaGuard: {
          quota: { freshnessMinutes: 999999 },
          cacheProtection: {
            coldStartModelSwitchAction: 'bogus_switch',
            coldStartIdleAction: 'bogus_idle'
          },
          evolution: {
            miningIntervalHours: 0,
            inboxSoftCap: 9999
          },
          safetyFence: {
            enabled: true,
            maxForceAskPerTurn: 99
          }
        },
        projectPolicy: {
          defaultProfile: 'invalid_profile'
        },
        insights: {
          numberFormat: 'mars_format',
          reminders: {
            titleBadgeEnabled: true,
            systemNotificationEnabled: true,
            cacheIdleLeadMinutes: 1,
            cooldownSec: 9999
          }
        }
      }
    }).replace('{', '{"__proto__":{"tgPolluted":true},"constructor":{"prototype":{"tgPolluted2":true}},');

    const importJsonRes = await bridge.dispatchRpc('panel.importSettings', {
      confirmOverwrite: true,
      settingsJson: maliciousJson
    });
    assert.equal(importJsonRes.ok, true);
    assert.equal(settingsSyncCalls, 1);

    // 绝不可污染 Object.prototype
    assert.equal(({}).tgPolluted, undefined);
    assert.equal(({}).tgPolluted2, undefined);
    assert.equal(Object.prototype.tgPolluted, undefined);

    const diskPath = join(dataDir, 'settings.json');
    const diskBuf = readFileSync(diskPath);
    assert.equal(diskBuf[0] === 0xef && diskBuf[1] === 0xbb && diskBuf[2] === 0xbf, false, 'settings.json 不得带 UTF-8 BOM');
    const diskText = diskBuf.toString('utf8');
    assert.equal(diskText.includes('__proto__'), false);

    // 越界数字与非法枚举被 sanitizeSettings 纠正
    const s1 = importJsonRes.settings;
    assert.equal(s1.modules.quotaGuard.quota.freshnessMinutes, 1440);
    assert.equal(s1.modules.quotaGuard.cacheProtection.coldStartModelSwitchAction, 'terminate');
    assert.equal(s1.modules.quotaGuard.cacheProtection.coldStartIdleAction, 'warn');
    assert.equal(s1.modules.quotaGuard.evolution.miningIntervalHours, 1);
    assert.equal(s1.modules.quotaGuard.evolution.inboxSoftCap, 500);
    assert.equal(s1.modules.quotaGuard.safetyFence.maxForceAskPerTurn, 3);
    assert.equal(s1.modules.projectPolicy.defaultProfile, 'heavy_engineering');
    assert.equal(s1.modules.insights.numberFormat, 'en');
    assert.equal(s1.modules.insights.reminders.cacheIdleLeadMinutes, 2);
    assert.equal(s1.modules.insights.reminders.cooldownSec, 600);
    assert.equal(s1.modules.insights.reminders.systemNotificationEnabled, true);

    // 7. 通过 settings 对象整包替换导入（之前设置的 systemNotificationEnabled:true 应被新包默认值覆盖回 false）
    const importObjRes = await bridge.dispatchRpc('panel.importSettings', {
      confirmOverwrite: true,
      settings: {
        modules: {
          projectPolicy: {
            defaultProfile: 'light_mode'
          },
          insights: {
            numberFormat: 'zh'
          }
        }
      }
    });
    assert.equal(importObjRes.ok, true);
    assert.equal(settingsSyncCalls, 2);
    assert.equal(importObjRes.settings.modules.projectPolicy.defaultProfile, 'light_mode');
    assert.equal(importObjRes.settings.modules.insights.numberFormat, 'zh');
    assert.equal(importObjRes.settings.modules.insights.reminders.systemNotificationEnabled, false);
  } finally {
    await bridge.stop();
    await supervisor.stopAll();
    if (prevCdpEnv === undefined) {
      delete process.env.ANTIGRAVITY_CDP_PORT_FILE;
    } else {
      process.env.ANTIGRAVITY_CDP_PORT_FILE = prevCdpEnv;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('servers.killPortOwner 与控制面 /servers/*：防 TOCTOU、系统进程拒绝、服务组保存与互斥参数校验', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-kill-owner-'));
  const dataDir = join(root, 'data');
  const wsDir = join(root, 'ws');
  const missingPortFile = join(root, 'missing-DevToolsActivePort');
  const prevCdpEnv = process.env.ANTIGRAVITY_CDP_PORT_FILE;
  process.env.ANTIGRAVITY_CDP_PORT_FILE = missingPortFile;
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  // 控制端口占用模拟状态
  let currentOwner = {
    port: 5173,
    pid: 24568,
    processName: 'node.exe',
    commandSummary: 'node dev-server.mjs'
  };
  const killedPids = [];
  const startCalls = [];
  const stopGroupCalls = [];
  const startGroupCalls = [];
  const wsChangedEvents = [];

  const mockSupervisor = {
    listAllRunning: () => [],
    hasRunningServers: () => false,
    listWorkspace: async (ws) => ({
      workspaceRoot: ws,
      workspaceKey: 'ws1',
      servers: [],
      detected: [],
      otherRunning: [],
      groups: { fullstack: ['api', 'web'] },
      groupSources: { fullstack: { source: 'launch.json' } }
    }),
    startServer: async (ws, name, opts) => {
      startCalls.push({ ws, name, opts });
      return {
        server: { name, status: 'running', pid: 34567, actualPort: 5173, url: 'http://localhost:5173' },
        ready: true,
        url: 'http://localhost:5173',
        recentLogs: []
      };
    },
    stopServer: async () => ({ stopped: false, server: null }),
    startGroup: async (ws, group, opts) => {
      startGroupCalls.push({ ws, group, opts });
      return { ok: true, group, order: ['api', 'web'], started: ['api', 'web'], failed: null, remaining: [], servers: [] };
    },
    stopGroup: async (ws, group) => {
      stopGroupCalls.push({ ws, group });
      return { ok: true, group, stopped: ['web', 'api'], order: ['web', 'api'], servers: [] };
    }
  };

  const mockFindPortOwner = async (port) => (currentOwner && currentOwner.port === port ? currentOwner : null);
  const mockKillProcessTree = async (targetPid) => {
    killedPids.push(targetPid);
  };

  const bridge = createCdpBridge({
    dataDir,
    supervisor: mockSupervisor,
    portFile: missingPortFile,
    findPortOwnerFn: mockFindPortOwner,
    killProcessTreeFn: mockKillProcessTree
  });

  const token = randomBytes(24).toString('hex');
  const ctrl = createControlServer({
    token,
    dataDir,
    supervisor: mockSupervisor,
    findPortOwnerFn: mockFindPortOwner,
    killProcessTreeFn: mockKillProcessTree,
    onWorkspaceChanged: (ws) => wsChangedEvents.push(ws),
    onRpc: (method, params) => bridge.dispatchRpc(method, params)
  });

  const started = await ctrl.start(0);
  const baseUrl = `http://127.0.0.1:${started.port}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  };

  try {
    // 1. servers.findPortOwner 返回规范化 PortOwnerInfo（顶层平铺与 .owner 双兼容）
    const findRes = await bridge.dispatchRpc('servers.findPortOwner', { port: 5173 });
    assert.equal(findRes.ok, true);
    assert.equal(findRes.found, true);
    assert.equal(findRes.pid, 24568);
    assert.equal(findRes.processName, 'node.exe');
    assert.equal(findRes.commandLine, 'node dev-server.mjs');
    assert.equal(findRes.commandSummary, 'node dev-server.mjs');
    assert.equal(findRes.owner.pid, 24568);
    assert.equal(findRes.owner.commandLine, 'node dev-server.mjs');

    const findIdleRes = await bridge.dispatchRpc('servers.findPortOwner', { port: 59999 });
    assert.equal(findIdleRes.ok, true);
    assert.equal(findIdleRes.found, false);
    assert.equal(findIdleRes.pid, undefined);
    assert.equal(findIdleRes.owner, null);

    // 2. 缺失或不一致 confirmPid 拒绝（防 TOCTOU）
    await assert.rejects(
      () => bridge.dispatchRpc('servers.killPortOwner', { port: 5173, pid: 24568 }),
      (err) => err?.code === 'PID_MISMATCH'
    );
    await assert.rejects(
      () => bridge.dispatchRpc('servers.killPortOwner', { port: 5173, pid: 24568, confirmPid: 24569 }),
      (err) => err?.code === 'PID_MISMATCH'
    );

    // 3. 拒绝系统保留低位 PID (<100) 与当前进程自身 PID
    for (const badPid of [1, 4, 99, process.pid]) {
      await assert.rejects(
        () => bridge.dispatchRpc('servers.killPortOwner', { port: 5173, pid: badPid, confirmPid: badPid }),
        (err) => err?.code === 'PROTECTED_PROCESS'
      );
    }

    // 4. 直打生产 ports.mjs:killPortOwner 拒绝系统受保护进程（svchost.exe / lsass.exe / systemd）及未知空进程名
    for (const sysName of ['svchost.exe', 'lsass.exe', 'systemd']) {
      currentOwner = { port: 5173, pid: 1800, processName: sysName, commandSummary: sysName };
      await assert.rejects(
        () => bridge.dispatchRpc('servers.killPortOwner', { port: 5173, pid: 1800, confirmPid: 1800 }),
        (err) => err?.code === 'PROTECTED_PROCESS'
      );
    }
    currentOwner = { port: 5173, pid: 1801, processName: '', commandSummary: 'unknown' };
    const emptyNameRes = await fetch(`${baseUrl}/servers/kill-port-owner`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ port: 5173, pid: 1801, confirmPid: 1801 })
    });
    assert.equal(emptyNameRes.status, 403);
    assert.equal((await emptyNameRes.json()).code, 'PROTECTED_PROCESS');
    assert.equal(killedPids.length, 0);

    // 5. TOCTOU：查询时是 24568，提交清理时占用者已变更为 29999 -> 拒绝并返回 409 PORT_OWNER_CHANGED
    currentOwner = { port: 5173, pid: 29999, processName: 'python.exe', commandSummary: 'python -m http.server' };
    const httpChangedRes = await fetch(`${baseUrl}/servers/kill-port-owner`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ port: 5173, pid: 24568, confirmPid: 24568 })
    });
    assert.equal(httpChangedRes.status, 409);
    const httpChangedJson = await httpChangedRes.json();
    assert.equal(httpChangedJson.ok, false);
    assert.equal(httpChangedJson.code, 'PORT_OWNER_CHANGED');
    assert.equal(httpChangedJson.current?.pid, 29999);

    // 6. TOCTOU：端口已释放 -> 返回 404 PORT_NOT_OCCUPIED
    currentOwner = null;
    const httpGoneRes = await fetch(`${baseUrl}/servers/kill-port-owner`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ port: 5173, pid: 24568, confirmPid: 24568 })
    });
    assert.equal(httpGoneRes.status, 404);
    assert.equal((await httpGoneRes.json()).code, 'PORT_NOT_OCCUPIED');

    // 7. 合法匹配成功终止并重试启动原服务
    currentOwner = { port: 5173, pid: 24568, processName: 'node.exe', commandSummary: 'node old.mjs' };
    const killOkRes = await bridge.dispatchRpc('servers.killPortOwner', {
      workspaceRoot: wsDir,
      name: 'web',
      port: 5173,
      pid: 24568,
      confirmPid: 24568,
      retryStart: true
    });
    assert.equal(killOkRes.ok, true);
    assert.equal(killOkRes.killed, true);
    assert.equal(killOkRes.retried, true);
    assert.deepEqual(killedPids, [24568]);
    assert.equal(startCalls.length, 1);
    assert.equal(startCalls[0].name, 'web');

    // 7b. 未传入 supervisor 时 executeKillPortOwner 安全降级不抛 TypeError
    const noSupRes = await executeKillPortOwner(
      { workspaceRoot: wsDir, name: 'web', port: 5173, pid: 24568, confirmPid: 24568, retryStart: true },
      { findPortOwnerFn: mockFindPortOwner, killProcessTreeFn: mockKillProcessTree }
    );
    assert.equal(noSupRes.ok, true);
    assert.equal(noSupRes.killed, true);
    assert.equal(noSupRes.retried, false);
    assert.deepEqual(killedPids, [24568, 24568]);

    // 8. 控制面 /servers/groups 保存组配置并通知 onWorkspaceChanged
    const groupsRes = await fetch(`${baseUrl}/servers/groups`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workspaceRoot: wsDir,
        target: 'launch.json',
        groups: { fullstack: ['api', 'web'] }
      })
    });
    assert.equal(groupsRes.status, 200);
    const groupsBody = await groupsRes.json();
    assert.equal(groupsBody.ok, true);
    assert.equal(groupsBody.saved, true);
    assert.equal(existsSync(join(wsDir, '.claude', 'launch.json')), true);
    assert.ok(wsChangedEvents.length >= 1);

    // 9. /servers/start 与 /servers/stop 的 group 路由与互斥校验
    const badStartBoth = await fetch(`${baseUrl}/servers/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceRoot: wsDir, name: 'web', group: 'fullstack' })
    });
    assert.equal(badStartBoth.status, 400);
    assert.equal((await badStartBoth.json()).code, 'INVALID_PARAMS');

    const startGroupRes = await fetch(`${baseUrl}/servers/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceRoot: wsDir, group: 'fullstack' })
    });
    assert.equal(startGroupRes.status, 200);
    assert.equal((await startGroupRes.json()).ok, true);
    assert.equal(startGroupCalls.length, 1);
    assert.equal(startGroupCalls[0].group, 'fullstack');

    const badStopBoth = await fetch(`${baseUrl}/servers/stop`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceRoot: wsDir, group: 'fullstack', all: true })
    });
    assert.equal(badStopBoth.status, 400);
    assert.equal((await badStopBoth.json()).code, 'INVALID_PARAMS');

    const stopGroupRes = await fetch(`${baseUrl}/servers/stop`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceRoot: wsDir, group: 'fullstack' })
    });
    assert.equal(stopGroupRes.status, 200);
    assert.equal((await stopGroupRes.json()).ok, true);
    assert.equal(stopGroupCalls.length, 1);
    assert.equal(stopGroupCalls[0].group, 'fullstack');
  } finally {
    await ctrl.close();
    await bridge.stop();
    if (prevCdpEnv === undefined) {
      delete process.env.ANTIGRAVITY_CDP_PORT_FILE;
    } else {
      process.env.ANTIGRAVITY_CDP_PORT_FILE = prevCdpEnv;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
