import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { startSidecar } from '../src/sidecar/main.mjs';
import { listLiveRuntimeRecords, probeSidecarHealth, requestSidecar } from '../src/core/sidecar-client.mjs';
import {
  evaluateSidecarProcessStaleness,
  getSelfProcessCreatedAtMs,
  inspectProcessIdentity
} from '../src/core/process-identity.mjs';

function isolate(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-bridge-owner-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, registerSignals: false, disablePricingSync: true, disableSessionSearch: true,
    disableQuotaSampler: true, disableCacheMonitor: true, disableContextLedger: true,
    disableEvolution: true, disableReminderEngine: true,
    cdpBridgeOptions: { portFile: join(dataDir, 'no-port'), maybeActivateCdpFn: async () => ({ action: 'skipped' }) } };
}

test('同目录并发只启动一组服务，其他目录互不影响；正常关闭后可再次取得所有权', async t => {
  const a = isolate(t), b = isolate(t);
  const handles = await Promise.all([startSidecar(a), startSidecar(a), startSidecar(b)]);
  try {
    assert.equal(listLiveRuntimeRecords(a.dataDir).length, 1);
    assert.equal(listLiveRuntimeRecords(b.dataDir).length, 1);
    assert.equal(handles.filter(h => h.standby).length, 1);
    const owner = handles.find(h => !h.standby);
    assert.equal((await requestSidecar('/health', a)).ok, true);
    await owner.shutdown();
    const next = await startSidecar(a);
    handles.push(next);
    assert.ok(next.runtimeFile);
    await owner.shutdown();
    assert.equal(listLiveRuntimeRecords(a.dataDir).length, 1);
  } finally { await Promise.all(handles.map(h => h.shutdown())); }
});

test('已有正式进程登记时不得另开采集链，损坏记录不当作可接管凭据', async t => {
  const a = isolate(t);
  const dir = join(a.dataDir, 'runtime');
  mkdirSync(dir);
  writeFileSync(join(dir, 'old.json'), JSON.stringify({ id: 'tiangong-bridge', pid: process.pid, port: 5102,
    token: '0'.repeat(48), startedAt: Date.now(), version: '0.27.0' }));
  const second = await startSidecar(a);
  try {
    assert.equal(second.standby, true);
    assert.equal(second.evolutionMaintainer, undefined);
    assert.equal(listLiveRuntimeRecords(a.dataDir).length, 1);
  } finally { await second.shutdown(); }
});

test('真实子进程：旧宿主退出后待命进程接管，只有一个健康控制面', { timeout: 30000 }, async t => {
  const { dataDir } = isolate(t);
  const children = [];
  const env = { ...process.env, HOME: dataDir, USERPROFILE: dataDir, LOCALAPPDATA: dataDir, APPDATA: dataDir,
    TIANGONG_HOME: join(dataDir, 'home'), PLUGIN_DATA: dataDir, ANTIGRAVITY_APP_DATA_DIR: join(dataDir, 'app'),
    ANTIGRAVITY_CDP_PORT_FILE: join(dataDir, 'no-port'), TIANGONG_SIDECAR_NO_AUTOSTART: '0' };
  for (const key of ['PRICING_SYNC','SESSION_SEARCH','QUOTA_SAMPLER','CACHE_MONITOR','CONTEXT_LEDGER','EVOLUTION','REMINDER_ENGINE','PRODUCT_MIGRATION','BG_UPDATER']) env['TIANGONG_DISABLE_' + key] = '1';
  writeFileSync(join(dataDir, 'settings.json'), '{"modules":{"devServers":{"autoEnableCdp":false}}}');
  const start = () => {
    const child = spawn(process.execPath, ['src/sidecar/main.mjs'], { env, windowsHide: true, stdio: ['ignore','ignore','pipe'] });
    child.stderr.setEncoding('utf8').on('data', chunk => { if (chunk.includes('待命')) child.waiting = true; });
    children.push(child);
    return child;
  };
  const until = async fn => {
    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) { if (await fn()) return; await delay(80); }
    assert.fail('未在期限内观察到控制面切换');
  };
  const ready = async pid => listLiveRuntimeRecords(dataDir).length === 1 &&
    (await requestSidecar('/health', { dataDir, timeoutMs: 500 })).data?.pid === pid;
  const terminate = async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, 'exit');
    child.kill('SIGKILL');
    await exit;
  };
  try {
    const owner = start();
    await until(() => ready(owner.pid));
    const standby = start();
    await until(() => listLiveRuntimeRecords(dataDir).length > 1 || standby.exitCode !== null ||
      standby.waiting);
    assert.equal(await ready(owner.pid), true);
    await terminate(owner);
    await until(() => ready(standby.pid));
  } finally { await Promise.all(children.map(terminate)); }
});

test('PID 复用自愈：旧版残留 sidecar.lock 与 runtime 记录被无关进程复用时自动回收并接管', { timeout: 20000 }, async t => {
  const opts = isolate(t);
  const rtDir = join(opts.dataDir, 'runtime');
  mkdirSync(rtDir, { recursive: true });

  // 启动一个真实存活但并非 Sidecar 的占位子进程，模拟 Windows 重启后 PID 被复用
  const dummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
    windowsHide: true,
    stdio: 'ignore'
  });
  t.after(() => {
    try { dummy.kill('SIGKILL'); } catch {}
  });
  assert.ok(Number.isInteger(dummy.pid) && dummy.pid > 0);

  const oldTs = Date.now() - 8 * 3600 * 1000;
  const staleLockPath = join(rtDir, 'sidecar.lock');
  const staleRuntimePath = join(rtDir, `${dummy.pid}-legacy.json`);
  writeFileSync(staleLockPath, JSON.stringify({ pid: dummy.pid, nonce: `${dummy.pid}-old`, at: oldTs }));
  writeFileSync(staleRuntimePath, JSON.stringify({
    id: 'tiangong-bridge',
    pid: dummy.pid,
    version: '2.2.7',
    port: 65225,
    token: 'a'.repeat(48),
    startedAt: oldTs
  }));

  const handle = await startSidecar({
    ...opts,
    probeHealth: async () => false,
    inspectProcessIdentity: async (pid) => {
      assert.equal(pid, dummy.pid);
      return {
        alive: true,
        pid,
        name: 'WeChatAppEx.exe',
        executablePath: 'C:\\Program Files\\WeChat\\WeChatAppEx.exe',
        commandLine: '"C:\\Program Files\\WeChat\\WeChatAppEx.exe" --type=renderer',
        createdAtMs: Date.now() - 30_000
      };
    }
  });
  try {
    assert.equal(Boolean(handle.standby), false, '应自动回收假活锁与运行记录并成功接管');
    assert.equal(existsSync(staleRuntimePath), false, '假活旧 runtime 记录应已被清理');
    const lockJson = JSON.parse(readFileSync(staleLockPath, 'utf8'));
    assert.equal(lockJson.pid, process.pid);
    assert.ok(lockJson.procCreatedAt > 0, '新版 sidecar.lock 应写入 procCreatedAt');
    const live = listLiveRuntimeRecords(opts.dataDir);
    assert.equal(live.length, 1);
    assert.equal(live[0].pid, process.pid);
    assert.ok(live[0].procCreatedAt > 0, '新版 runtime 记录应写入 procCreatedAt');
    assert.equal(await probeSidecarHealth(live[0]), true, 'probeSidecarHealth 应准确验活本机控制面');
  } finally {
    await handle.shutdown();
  }
});

test('PID 复用护栏：OS 查询失败或 /health 健康时绝不误夺锁；宿主渲染子进程或 procCreatedAt 失配时安全回收', { timeout: 20000 }, async t => {
  const dummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], {
    windowsHide: true,
    stdio: 'ignore'
  });
  t.after(() => {
    try { dummy.kill('SIGKILL'); } catch {}
  });
  const now = Date.now();

  // 1. OS 查询返回 null（未知）且 /health 不可达时保守判活，不得误夺
  {
    const opts = isolate(t);
    const rtDir = join(opts.dataDir, 'runtime');
    mkdirSync(rtDir, { recursive: true });
    writeFileSync(join(rtDir, 'sidecar.lock'), JSON.stringify({ pid: dummy.pid, nonce: 'n1', at: now - 3600_000 }));
    const res = await startSidecar({
      ...opts,
      probeHealth: async () => false,
      inspectProcessIdentity: async () => null
    });
    assert.equal(res.standby, true, 'OS 查询未知时必须保守进入 standby');
    await res.shutdown();
  }

  // 2. /health 验明正身时直接保护活锁，不触发 OS 查询
  {
    const opts = isolate(t);
    const rtDir = join(opts.dataDir, 'runtime');
    mkdirSync(rtDir, { recursive: true });
    writeFileSync(join(rtDir, 'sidecar.lock'), JSON.stringify({ pid: dummy.pid, nonce: 'n2', at: now - 3600_000 }));
    writeFileSync(join(rtDir, `${dummy.pid}-live.json`), JSON.stringify({
      id: 'tiangong-bridge',
      pid: dummy.pid,
      version: '2.2.8',
      port: 61234,
      token: 'b'.repeat(48),
      startedAt: now - 3600_000
    }));
    let osQueryCalls = 0;
    const res = await startSidecar({
      ...opts,
      probeHealth: async () => true,
      inspectProcessIdentity: async () => {
        osQueryCalls += 1;
        return { alive: true, pid: dummy.pid, name: 'WeChatAppEx.exe', createdAtMs: now };
      }
    });
    assert.equal(res.standby, true);
    assert.equal(osQueryCalls, 0, '/health 已确认活实例时不应触发 OS 进程查询');
    await res.shutdown();
  }

  // 3. 新版锁 procCreatedAt 与当前 node.exe 诞生时刻不匹配（同机短时间内被另一 node 复用 PID）时应自动回收
  {
    const opts = isolate(t);
    const rtDir = join(opts.dataDir, 'runtime');
    mkdirSync(rtDir, { recursive: true });
    writeFileSync(join(rtDir, 'sidecar.lock'), JSON.stringify({
      pid: dummy.pid,
      nonce: 'n3',
      at: now - 10_000,
      procCreatedAt: now - 120_000
    }));
    const handle = await startSidecar({
      ...opts,
      probeHealth: async () => false,
      inspectProcessIdentity: async () => ({
        alive: true,
        pid: dummy.pid,
        name: 'node.exe',
        executablePath: 'C:\\Program Files\\nodejs\\node.exe',
        commandLine: 'node vite.js',
        createdAtMs: now - 2_000
      })
    });
    try {
      assert.equal(Boolean(handle.standby), false, 'procCreatedAt 明显失配应判定 PID 复用并回收');
    } finally {
      await handle.shutdown();
    }
  }
});

test('process-identity 跨平台判定矩阵与真实 OS 进程查询实测', { timeout: 15000 }, async () => {
  const baseTime = 1_798_677_600_000;
  assert.equal(evaluateSidecarProcessStaleness(null, { recordedAt: baseTime }).stale, false);
  assert.equal(evaluateSidecarProcessStaleness({ alive: false }, { recordedAt: baseTime }).stale, true);
  // 真实存活旧版 Antigravity agy-node sidecar（无 --type=，诞生早于记录时间）
  assert.equal(
    evaluateSidecarProcessStaleness({
      alive: true,
      name: 'Antigravity.exe',
      executablePath: 'C:\\Users\\demo\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
      commandLine: '"Antigravity.exe" --import=register_loader.js main.mjs',
      createdAtMs: baseTime - 3_000
    }, { recordedAt: baseTime }).stale,
    false
  );
  // 宿主渲染进程复用 PID（含 --type=renderer）
  assert.equal(
    evaluateSidecarProcessStaleness({
      alive: true,
      name: 'Antigravity.exe',
      executablePath: 'C:\\Users\\demo\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe',
      commandLine: '"Antigravity.exe" --type=renderer --lang=zh-CN',
      createdAtMs: baseTime - 1_000
    }, { recordedAt: baseTime }).stale,
    true
  );
  // 因果倒置（旧锁无 procCreatedAt，但新进程诞生晚于写锁 60s 以上）
  assert.equal(
    evaluateSidecarProcessStaleness({
      alive: true,
      name: 'node.exe',
      executablePath: 'node.exe',
      commandLine: 'node other.js',
      createdAtMs: baseTime + 120_000
    }, { recordedAt: baseTime }).stale,
    true
  );

  // Linux /proc 解析验证（含 (deleted) 原地升级后缀不得误判为无关进程）
  const linuxInfo = await inspectProcessIdentity(99999, {
    platform: 'linux',
    isAlive: () => true,
    readFileSyncImpl: (p) => {
      if (p === '/proc/99999/stat') return '99999 (my (app)) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 5000 0';
      if (p === '/proc/stat') return 'cpu 0 0\nbtime 1700000000\n';
      if (p === '/proc/99999/cmdline') return '/usr/bin/wechat\0--foo\0';
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    readlinkSyncImpl: () => '/usr/bin/wechat'
  });
  assert.equal(linuxInfo?.alive, true);
  assert.equal(linuxInfo?.name, 'my (app)');
  assert.equal(linuxInfo?.createdAtMs, (1700000000 + 50) * 1000);
  assert.equal(
    evaluateSidecarProcessStaleness({
      alive: true,
      name: 'node',
      executablePath: '/usr/bin/node (deleted)',
      commandLine: '/usr/bin/node main.mjs',
      createdAtMs: baseTime - 2_000
    }, { recordedAt: baseTime }).stale,
    false,
    'Linux 原地升级带 (deleted) 后缀的存活 node 不得误判为无关进程'
  );

  // macOS 分字段 ps 查询验证（路径含空格如 Visual Studio Code.app / John Doe 不得截断 comm）
  const darwinSpaceInfo = await inspectProcessIdentity(88888, {
    platform: 'darwin',
    isAlive: () => true,
    execFileImpl: (_cmd, args, _opts, cb) => {
      const field = args[1];
      if (field === 'lstart=') cb(null, 'Thu Dec 31 08:39:55 2026\n');
      else if (field === 'comm=') cb(null, '/Users/John Doe/.nvm/versions/node/v22.0.0/bin/node\n');
      else if (field === 'args=') cb(null, '/Users/John Doe/.nvm/versions/node/v22.0.0/bin/node main.mjs\n');
      else cb(new Error('unexpected'));
    }
  });
  assert.equal(darwinSpaceInfo?.alive, true);
  assert.equal(darwinSpaceInfo?.name, 'node');
  assert.equal(darwinSpaceInfo?.executablePath, '/Users/John Doe/.nvm/versions/node/v22.0.0/bin/node');
  assert.equal(
    evaluateSidecarProcessStaleness(darwinSpaceInfo, { recordedAt: darwinSpaceInfo.createdAtMs + 2000 }).stale,
    false,
    'macOS 含空格路径的存活 node 不得误判为无关进程'
  );

  // macOS 宿主渲染子进程（路径含空格 + --type=renderer）应准确判为 PID 复用
  const darwinRendererInfo = await inspectProcessIdentity(88889, {
    platform: 'darwin',
    isAlive: () => true,
    execFileImpl: (_cmd, args, _opts, cb) => {
      const field = args[1];
      if (field === 'lstart=') cb(null, 'Thu Dec 31 08:39:55 2026\n');
      else if (field === 'comm=') cb(null, '/Applications/Antigravity App.app/Contents/MacOS/Electron\n');
      else if (field === 'args=') cb(null, '/Applications/Antigravity App.app/Contents/MacOS/Electron --type=renderer\n');
      else cb(new Error('unexpected'));
    }
  });
  assert.equal(
    evaluateSidecarProcessStaleness(darwinRendererInfo, { recordedAt: darwinRendererInfo.createdAtMs + 2000 }).stale,
    true,
    'macOS 含空格路径的 Electron --type=renderer 应判为非 Sidecar 进程'
  );

  // 真实本机 OS 查询当前进程（验证 PowerShell 5.1 UTF-8 / Linux / macOS 真实脚本无语法错误且时间对齐）
  const realInfo = await inspectProcessIdentity(process.pid, { forceOsQuery: true });
  assert.ok(realInfo && realInfo.alive === true, '真实 OS 进程查询应成功识别当前 Node 进程');
  assert.equal(realInfo.pid, process.pid);
  assert.ok(realInfo.createdAtMs > 0, '真实 OS 查询应返回正数进程诞生时间戳');
  assert.ok(
    Math.abs(realInfo.createdAtMs - getSelfProcessCreatedAtMs()) < 15_000,
    `进程诞生时间偏差过大：os=${realInfo.createdAtMs}, self=${getSelfProcessCreatedAtMs()}`
  );
});
