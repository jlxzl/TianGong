import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  findFreePort,
  findPortOwner,
  isPortFree,
  killPortOwner
} from '../src/modules/dev-servers/ports.mjs';
import {
  createServerSupervisor,
  resolveDependencyOrder
} from '../src/modules/dev-servers/supervisor.mjs';
import { isPidAlive } from '../src/core/atomic-fs.mjs';

function createTempWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'tg-topo-'));
  const ws = join(root, 'workspace');
  const dataDir = join(root, 'data');
  mkdirSync(join(ws, '.claude'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  return { root, ws, dataDir };
}

function writeLaunchJson(ws, configurations, groups) {
  const doc = {
    version: '0.0.1',
    configurations,
    ...(groups !== undefined ? { groups } : {})
  };
  writeFileSync(
    join(ws, '.claude', 'launch.json'),
    JSON.stringify(doc, null, 2) + '\n',
    'utf8'
  );
}

function listenEphemeral(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen({ port: 0, host, exclusive: true }, () => {
      const addr = srv.address();
      resolve({ server: srv, port: addr.port });
    });
  });
}

function closeServer(srv) {
  return new Promise((resolve) => {
    if (!srv) return resolve();
    try {
      srv.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

test('resolveDependencyOrder: Kahn 拓扑顺序、传递依赖、环路径与未知依赖检测', () => {
  const configs = {
    db: { name: 'db' },
    cache: { name: 'cache' },
    auth: { name: 'auth', dependsOn: ['db'] },
    api: { name: 'api', dependsOn: ['db', 'cache'] },
    web: { name: 'web', dependsOn: ['api', 'auth'] },
    unrelatedBroken: { name: 'unrelatedBroken', dependsOn: ['missing-svc'] }
  };

  // 传递依赖解析仅遍历目标子图，不被无关坏服务干扰
  const order = resolveDependencyOrder(configs, ['web']);
  assert.equal(order.length, 5);
  assert.equal(order.includes('unrelatedBroken'), false);
  assert.ok(order.indexOf('db') < order.indexOf('api'));
  assert.ok(order.indexOf('cache') < order.indexOf('api'));
  assert.ok(order.indexOf('db') < order.indexOf('auth'));
  assert.ok(order.indexOf('api') < order.indexOf('web'));
  assert.ok(order.indexOf('auth') < order.indexOf('web'));

  // 支持 Map 输入
  const mapInput = new Map(Object.entries(configs));
  const apiOrder = resolveDependencyOrder(mapInput, ['api']);
  assert.deepEqual(apiOrder.slice(0, 2).sort(), ['cache', 'db']);
  assert.equal(apiOrder[2], 'api');

  // 未知依赖抛出 DEPENDENCY_UNKNOWN 且含未知依赖名
  assert.throws(
    () => resolveDependencyOrder(configs, ['unrelatedBroken']),
    (err) => err?.code === 'DEPENDENCY_UNKNOWN' && err?.message.includes('missing-svc')
  );

  // 两节点环依赖抛出 DEPENDENCY_CYCLE 且带环路径 a -> b -> a
  const twoCycle = {
    a: { name: 'a', dependsOn: ['b'] },
    b: { name: 'b', dependsOn: ['a'] }
  };
  assert.throws(
    () => resolveDependencyOrder(twoCycle, ['a']),
    (err) => err?.code === 'DEPENDENCY_CYCLE' && /a\s*->\s*b\s*->\s*a/.test(err.message)
  );

  // 带前缀的三节点环依赖应精确裁出环路径
  const threeCycle = {
    entry: { name: 'entry', dependsOn: ['x'] },
    x: { name: 'x', dependsOn: ['y'] },
    y: { name: 'y', dependsOn: ['z'] },
    z: { name: 'z', dependsOn: ['x'] }
  };
  assert.throws(
    () => resolveDependencyOrder(threeCycle, ['entry']),
    (err) => err?.code === 'DEPENDENCY_CYCLE' && /x\s*->\s*y\s*->\s*z\s*->\s*x/.test(err.message)
  );
});

test('supervisor 拓扑编排 E2E: startGroup 成功/途中失败中止与 stopGroup 逆序停止', async () => {
  const { root, ws, dataDir } = createTempWorkspace();
  const supervisor = createServerSupervisor({ dataDir, logThrottleMs: 10 });

  try {
    const pDb = await findFreePort(44100, 100);
    const pApi = await findFreePort((pDb || 44100) + 1, 100);
    const pWeb = await findFreePort((pApi || 44110) + 1, 100);
    assert.ok(pDb && pApi && pWeb);

    const eventsLogFile = join(root, 'order.log');
    writeFileSync(
      join(ws, 'svc.mjs'),
      [
        "import http from 'node:http';",
        "import { appendFileSync } from 'node:fs';",
        "const [,, name, portStr, logFile, mode] = process.argv;",
        "if (mode === 'crash') { console.error('boom on ' + name); process.exit(1); }",
        "const srv = http.createServer((req, res) => { res.end(name); });",
        "srv.listen(Number(portStr), '127.0.0.1', () => {",
        "  appendFileSync(logFile, 'start:' + name + '\\n', 'utf8');",
        "  console.log('Listening http://localhost:' + portStr);",
        "});",
        "const onStop = () => { appendFileSync(logFile, 'stop:' + name + '\\n', 'utf8'); process.exit(0); };",
        "process.on('SIGTERM', onStop); process.on('SIGINT', onStop);"
      ].join('\n'),
      'utf8'
    );

    writeLaunchJson(
      ws,
      [
        {
          name: 'db',
          runtimeExecutable: process.execPath,
          runtimeArgs: ['svc.mjs', 'db', String(pDb), eventsLogFile, 'ok'],
          port: pDb,
          autoPort: false
        },
        {
          name: 'api',
          runtimeExecutable: process.execPath,
          runtimeArgs: ['svc.mjs', 'api', String(pApi), eventsLogFile, 'ok'],
          port: pApi,
          autoPort: false,
          dependsOn: ['db']
        },
        {
          name: 'web',
          runtimeExecutable: process.execPath,
          runtimeArgs: ['svc.mjs', 'web', String(pWeb), eventsLogFile, 'ok'],
          port: pWeb,
          autoPort: false,
          dependsOn: ['api']
        },
        {
          name: 'broken-api',
          runtimeExecutable: process.execPath,
          runtimeArgs: ['svc.mjs', 'broken-api', String(pApi + 50), eventsLogFile, 'crash'],
          port: pApi + 50,
          autoPort: false,
          dependsOn: ['db']
        },
        {
          name: 'broken-web',
          runtimeExecutable: process.execPath,
          runtimeArgs: ['svc.mjs', 'broken-web', String(pWeb + 50), eventsLogFile, 'ok'],
          port: pWeb + 50,
          autoPort: false,
          dependsOn: ['broken-api']
        }
      ],
      {
        fullstack: ['web'],
        failing: ['broken-web']
      }
    );

    const listed = await supervisor.listWorkspace(ws);
    assert.deepEqual(listed.groups, {
      fullstack: ['web'],
      failing: ['broken-web']
    });

    // 未配置组抛 GROUP_NOT_FOUND
    await assert.rejects(
      () => supervisor.startGroup({ workspaceRoot: ws, group: 'missing-group' }),
      (err) => err?.code === 'GROUP_NOT_FOUND'
    );

    // 1. startGroup 成功（通过传递依赖自动按 db -> api -> web 启动）
    const up = await supervisor.startGroup({ workspaceRoot: ws, group: 'fullstack', timeoutSec: 10 });
    assert.equal(up.ok, true);
    assert.equal(up.group, 'fullstack');
    assert.deepEqual(up.order, ['db', 'api', 'web']);
    assert.deepEqual(up.started, ['db', 'api', 'web']);
    assert.equal(up.failed, null);
    assert.deepEqual(up.remaining, []);

    const startLines = readFileSync(eventsLogFile, 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter((l) => l.startsWith('start:'));
    assert.deepEqual(startLines, ['start:db', 'start:api', 'start:web']);

    // 2. stopGroup 按拓扑逆序 web -> api -> db 停止
    const down = await supervisor.stopGroup({ workspaceRoot: ws, group: 'fullstack' });
    assert.equal(down.ok, true);
    assert.equal(down.group, 'fullstack');
    assert.deepEqual(down.stopped, ['web', 'api', 'db']);
    assert.equal(supervisor.hasRunningServers(), false);

    // 3. startGroup 途中失败中止后续并返回 { started, failed, remaining }
    const partial = await supervisor.startGroup({ workspaceRoot: ws, group: 'failing', timeoutSec: 5 });
    assert.equal(partial.ok, false);
    assert.equal(partial.group, 'failing');
    assert.deepEqual(partial.order, ['db', 'broken-api', 'broken-web']);
    assert.deepEqual(partial.started, ['db']);
    assert.equal(partial.failed?.name, 'broken-api');
    assert.equal(partial.failed?.code, 'SERVER_CRASHED');
    assert.ok(partial.failed?.error.includes('boom on broken-api'));
    assert.deepEqual(partial.remaining, ['broken-web']);
  } finally {
    await supervisor.stopAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('readyCheck E2E: HTTP /health 探针与 logRegex 探针（仅监听端口不提前 ready）', async () => {
  const { root, ws, dataDir } = createTempWorkspace();
  const supervisor = createServerSupervisor({ dataDir, logThrottleMs: 10 });

  try {
    const httpPort = await findFreePort(44400, 100);
    const regexPort = await findFreePort((httpPort || 44400) + 1, 100);
    assert.ok(httpPort && regexPort);

    // HTTP 服务：立即监听端口并打印 URL，但 /health 前 600ms 返回 503，之后返回 200
    writeFileSync(
      join(ws, 'http-probe-srv.mjs'),
      [
        "import http from 'node:http';",
        `const port = ${httpPort};`,
        "let ready = false;",
        "setTimeout(() => { ready = true; }, 600);",
        "const srv = http.createServer((req, res) => {",
        "  if (req.url === '/health') {",
        "    res.writeHead(ready ? 200 : 503);",
        "    res.end(ready ? 'ok' : 'warming');",
        "    return;",
        "  }",
        "  res.end('hi');",
        "});",
        "srv.listen(port, '127.0.0.1', () => {",
        "  console.log('Listening on http://127.0.0.1:' + port);",
        "});"
      ].join('\n'),
      'utf8'
    );

    // logRegex 服务：立即监听端口并打印 URL，但延迟 550ms 才输出目标就绪日志
    writeFileSync(
      join(ws, 'regex-probe-srv.mjs'),
      [
        "import http from 'node:http';",
        `const port = ${regexPort};`,
        "const srv = http.createServer((req, res) => res.end('ok'));",
        "srv.listen(port, '127.0.0.1', () => {",
        "  console.log('Listening on http://127.0.0.1:' + port);",
        "  setTimeout(() => {",
        "    console.log('APPLICATION READY FOR TRAFFIC');",
        "  }, 550);",
        "});"
      ].join('\n'),
      'utf8'
    );

    writeLaunchJson(ws, [
      {
        name: 'http-svc',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['http-probe-srv.mjs'],
        port: httpPort,
        autoPort: false,
        readyCheck: { type: 'http', path: '/health', expectStatus: [200, 299], timeoutSec: 8 }
      },
      {
        name: 'regex-svc',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['regex-probe-srv.mjs'],
        port: regexPort,
        autoPort: false,
        readyCheck: { type: 'logRegex', pattern: 'READY FOR TRAFFIC$', timeoutSec: 8 }
      }
    ]);

    // 1. 验证 HTTP 探针在 503 期间不会提前置 running
    const httpStartPromise = supervisor.startServer(ws, 'http-svc', { waitForReady: true });
    await new Promise((r) => setTimeout(r, 250));
    const midHttpList = await supervisor.listWorkspace(ws);
    const midHttp = midHttpList.servers.find((s) => s.name === 'http-svc');
    assert.equal(midHttp.status, 'starting', '端口监听但 /health 返回 503 时不得提前置 running');

    const httpDone = await httpStartPromise;
    assert.equal(httpDone.ready, true);
    assert.equal(httpDone.server.status, 'running');
    assert.equal(httpDone.server.actualPort, httpPort);

    // 2. 验证 logRegex 探针在端口监听后但未输出正则日志前不提前置 running
    const regexStartPromise = supervisor.startServer(ws, 'regex-svc', { waitForReady: true });
    await new Promise((r) => setTimeout(r, 250));
    const midRegexList = await supervisor.listWorkspace(ws);
    const midRegex = midRegexList.servers.find((s) => s.name === 'regex-svc');
    assert.equal(midRegex.status, 'starting', '配置 logRegex 时仅端口监听不得提前置 running');

    const regexDone = await regexStartPromise;
    assert.equal(regexDone.ready, true);
    assert.equal(regexDone.server.status, 'running');
  } finally {
    await supervisor.stopAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('autoRestart E2E: 指数退避重启、超限 crashed 附尾部 5 行、手动 restart 清零与 stop/dispose 清理定时器', async () => {
  const { root, ws, dataDir } = createTempWorkspace();
  const supervisor = createServerSupervisor({ dataDir, logThrottleMs: 10 });

  try {
    const counterFile = join(root, 'runs.txt');
    writeFileSync(
      join(ws, 'flaky.mjs'),
      [
        "import { appendFileSync } from 'node:fs';",
        `const counterFile = ${JSON.stringify(counterFile)};`,
        "appendFileSync(counterFile, Date.now() + '\\n', 'utf8');",
        "for (let i = 1; i <= 7; i++) console.error('ERR_TAIL_LINE_' + i);",
        "process.exit(2);"
      ].join('\n'),
      'utf8'
    );

    writeFileSync(
      join(ws, 'slow-crash.mjs'),
      [
        "console.log('booting...');",
        "setTimeout(() => { console.error('late crash'); process.exit(1); }, 80);"
      ].join('\n'),
      'utf8'
    );

    writeLaunchJson(ws, [
      {
        name: 'flaky',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['flaky.mjs'],
        autoRestart: {
          enabled: true,
          maxRetries: 2,
          backoffMs: 120,
          maxBackoffMs: 1000
        }
      },
      {
        name: 'cancel-me',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['slow-crash.mjs'],
        autoRestart: {
          enabled: true,
          maxRetries: 5,
          backoffMs: 5000,
          maxBackoffMs: 10000
        }
      }
    ]);

    // 1. 首次启动 + 自动重启 2 次（共 3 次运行）后置 crashed 且附尾部 5 行日志
    await supervisor.startServer(ws, 'flaky', { waitForReady: true, timeoutSec: 5 });

    const deadline = Date.now() + 6000;
    let finalSnap = null;
    while (Date.now() < deadline) {
      const listed = await supervisor.listWorkspace(ws);
      const snap = listed.servers.find((s) => s.name === 'flaky');
      if (snap && snap.status === 'crashed' && snap.autoRestartCount === 2) {
        finalSnap = snap;
        break;
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.ok(finalSnap, '应在耗尽 maxRetries 后进入 crashed 状态');
    assert.equal(finalSnap.autoRestartCount, 2);

    const runTimestamps = readFileSync(counterFile, 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map(Number);
    assert.equal(runTimestamps.length, 3, '初始启动 1 次 + 自动重启 2 次 = 共执行 3 次');
    // 验证指数退避：第 2 次退避(240ms) >= 第 1 次退避(120ms)
    const gap1 = runTimestamps[1] - runTimestamps[0];
    const gap2 = runTimestamps[2] - runTimestamps[1];
    assert.ok(gap1 >= 80, `首次退避间隔过短: ${gap1}ms`);
    assert.ok(gap2 >= 180, `二次指数退避间隔过短: ${gap2}ms`);

    // 验证 error 附带最近日志尾部 5 行（含 LINE_3..7，不含更早的 LINE_1）
    assert.ok(finalSnap.error.includes('ERR_TAIL_LINE_7'));
    assert.ok(finalSnap.error.includes('ERR_TAIL_LINE_3'));
    assert.equal(finalSnap.error.includes('ERR_TAIL_LINE_1'), false);

    // 2. 手动 restart: true 清零自动重启计数并重新拉起
    writeFileSync(counterFile, '', 'utf8');
    await supervisor.startServer(ws, 'flaky', { restart: true, waitForReady: true, timeoutSec: 5 });
    const afterManualRestart = (await supervisor.listWorkspace(ws)).servers.find((s) => s.name === 'flaky');
    assert.ok(afterManualRestart.autoRestartCount <= 1, '手动 restart 应清零历史重试计数');

    // 等待本轮彻底结束或直接 stopServer 取消挂起定时器
    const stopRes = await supervisor.stopServer(ws, 'flaky');
    assert.equal(stopRes.server.status, 'stopped');
    assert.equal(stopRes.server.autoRestartCount, 0);

    // 3. 验证处于退避等待中的定时任务可被 stopServer / dispose 彻底取消（不留悬空句柄）
    await supervisor.startServer(ws, 'cancel-me', { waitForReady: false });
    await new Promise((r) => setTimeout(r, 200));
    const stoppedPending = await supervisor.stopServer(ws, 'cancel-me');
    assert.equal(stoppedPending.stopped, true);
    assert.equal(stoppedPending.server.status, 'stopped');

    // 再次启动并验证 dispose 清理所有定时器
    await supervisor.startServer(ws, 'cancel-me', { waitForReady: false });
    await new Promise((r) => setTimeout(r, 200));
    await supervisor.dispose();
  } finally {
    await supervisor.stopAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('findPortOwner: Windows netstat+tasklist 与 POSIX lsof 解析及 Fail-Open', async () => {
  // Windows mock（包含 51730 干扰项、IPv4/IPv6、带千分位逗号的 tasklist CSV）
  const winMockExec = async (file, args) => {
    if (file === 'netstat') {
      return {
        stdout: [
          'Active Connections',
          '  Proto  Local Address          Foreign Address        State           PID',
          '  TCP    127.0.0.1:51730        0.0.0.0:0              LISTENING       9999',
          '  TCP    0.0.0.0:5173           0.0.0.0:0              ESTABLISHED     8888',
          '  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       24568'
        ].join('\r\n')
      };
    }
    if (file === 'tasklist') {
      assert.ok(args.includes('PID eq 24568'));
      return { stdout: '"node.exe","24568","Console","1","45,120 K"\r\n' };
    }
    if (file === 'powershell.exe') {
      return { stdout: 'node scripts/dev.mjs --port 5173\r\n' };
    }
    return { stdout: '' };
  };

  const winOwner = await findPortOwner(5173, {
    platform: 'win32',
    execFileAsyncFn: winMockExec
  });
  assert.deepEqual(winOwner, {
    port: 5173,
    pid: 24568,
    processName: 'node.exe',
    commandSummary: 'node scripts/dev.mjs --port 5173'
  });

  // POSIX mock（lsof + ps）
  const posixMockExec = async (file) => {
    if (file === 'lsof') {
      return {
        stdout: [
          'COMMAND   PID USER   FD   TYPE DEVICE SIZE/OFF NODE NAME',
          'python3 31204  dev   12u  IPv4 0x1234      0t0  TCP 127.0.0.1:8000 (LISTEN)'
        ].join('\n')
      };
    }
    if (file === 'ps') {
      return { stdout: 'python3 -m uvicorn app:app --port 8000\n' };
    }
    return { stdout: '' };
  };

  const posixOwner = await findPortOwner(8000, {
    platform: 'linux',
    execFileAsyncFn: posixMockExec
  });
  assert.deepEqual(posixOwner, {
    port: 8000,
    pid: 31204,
    processName: 'python3',
    commandSummary: 'python3 -m uvicorn app:app --port 8000'
  });

  // 无效端口与命令抛错均 Fail-Open 返回 null
  assert.equal(await findPortOwner(0), null);
  assert.equal(
    await findPortOwner(5173, {
      platform: 'linux',
      execFileAsyncFn: async () => {
        throw new Error('lsof ENOENT');
      }
    }),
    null
  );
});

test('killPortOwner & supervisor 占端口诊断: TOCTOU 防护、低位 PID 与系统进程拦截', async () => {
  // 1. confirmPid 不一致拒绝
  const mismatch = await killPortOwner({ port: 5173, pid: 1234, confirmPid: 5678 });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'PID_MISMATCH');

  // 2. PID < 100 拒绝
  const lowPid = await killPortOwner({ port: 5173, pid: 4, confirmPid: 4 });
  assert.equal(lowPid.ok, false);
  assert.equal(lowPid.code, 'PROTECTED_PROCESS');

  // 3. 系统关键进程名拒绝（System / svchost.exe / wininit.exe / services.exe / lsass.exe）
  for (const sysName of ['System', 'svchost.exe', 'wininit.exe', 'services.exe', 'lsass.exe', 'systemd']) {
    const res = await killPortOwner({
      port: 5173,
      pid: 1500,
      confirmPid: 1500,
      findPortOwnerFn: async () => ({ port: 5173, pid: 1500, processName: sysName, commandSummary: '' }),
      killProcessTreeFn: async () => {
        throw new Error('不应执行清理');
      }
    });
    assert.equal(res.ok, false, `${sysName} 必须被拒绝`);
    assert.equal(res.code, 'PROTECTED_PROCESS');
  }

  // 4. TOCTOU 复测：占用者已变更与已释放均拒绝
  const changed = await killPortOwner({
    port: 5173,
    pid: 1500,
    confirmPid: 1500,
    findPortOwnerFn: async () => ({ port: 5173, pid: 2999, processName: 'node.exe', commandSummary: '' })
  });
  assert.equal(changed.ok, false);
  assert.equal(changed.code, 'PORT_OWNER_CHANGED');
  assert.equal(changed.current?.pid, 2999);

  const notOccupied = await killPortOwner({
    port: 5173,
    pid: 1500,
    confirmPid: 1500,
    findPortOwnerFn: async () => null
  });
  assert.equal(notOccupied.ok, false);
  assert.equal(notOccupied.code, 'PORT_NOT_OCCUPIED');

  // 5. 合法匹配成功清理
  const killedPids = [];
  const okKill = await killPortOwner({
    port: 5173,
    pid: 24568,
    confirmPid: 24568,
    findPortOwnerFn: async () => ({ port: 5173, pid: 24568, processName: 'node.exe', commandSummary: 'node app.js' }),
    killProcessTreeFn: async (targetPid) => {
      killedPids.push(targetPid);
    }
  });
  assert.deepEqual(okKill, {
    ok: true,
    port: 5173,
    pid: 24568,
    processName: 'node.exe'
  });
  assert.deepEqual(killedPids, [24568]);

  // 6. supervisor PORT_IN_USE 携带 portOwner 且 killPortOwnerAndRetry 清理后重启动成功
  const { root, ws, dataDir } = createTempWorkspace();
  const holder = await listenEphemeral('127.0.0.1');
  let holderClosed = false;
  const supervisor = createServerSupervisor({
    dataDir,
    findPortOwnerFn: async (port) => {
      if (!holderClosed && port === holder.port) {
        return { port, pid: 34567, processName: 'node.exe', commandSummary: 'stale dev server' };
      }
      return null;
    },
    killPortOwnerFn: async ({ port, pid, confirmPid }) => {
      if (pid !== confirmPid) return { ok: false, code: 'PID_MISMATCH' };
      await closeServer(holder.server);
      holderClosed = true;
      return { ok: true, port, pid: confirmPid, processName: 'node.exe' };
    }
  });

  try {
    writeFileSync(
      join(ws, 'app.mjs'),
      [
        "import http from 'node:http';",
        `const srv = http.createServer((req, res) => res.end('ok'));`,
        `srv.listen(${holder.port}, '127.0.0.1', () => console.log('Listening http://localhost:' + ${holder.port}));`
      ].join('\n'),
      'utf8'
    );
    writeLaunchJson(ws, [
      {
        name: 'app',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['app.mjs'],
        port: holder.port,
        autoPort: false
      }
    ]);

    const diag = await supervisor.diagnosePortConflict(holder.port);
    assert.equal(diag?.pid, 34567);

    await assert.rejects(
      () => supervisor.startServer(ws, 'app'),
      (err) => err?.code === 'PORT_IN_USE' && err?.portOwner?.pid === 34567
    );
    const snapBefore = (await supervisor.listWorkspace(ws)).servers.find((s) => s.name === 'app');
    assert.equal(snapBefore.portOwner?.pid, 34567);

    const retryRes = await supervisor.killPortOwnerAndRetry({
      workspaceRoot: ws,
      name: 'app',
      port: holder.port,
      pid: 34567,
      confirmPid: 34567,
      retryStart: true
    });
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.retried, true);
    assert.equal(retryRes.ready, true);
    assert.equal(retryRes.server?.status, 'running');
    assert.equal(isPidAlive(retryRes.server?.pid), true);
  } finally {
    await supervisor.stopAll();
    if (!holderClosed) await closeServer(holder.server);
    rmSync(root, { recursive: true, force: true });
  }
});

test('findPortOwner: Windows netstat -ano 支持 IPv6 监听与 UDP 过滤', async () => {
  const capturedArgs = [];
  const winIpv6MockExec = async (file, args) => {
    if (file === 'netstat') {
      capturedArgs.push(args);
      return {
        stdout: [
          'Active Connections',
          '  Proto  Local Address          Foreign Address        State           PID',
          '  UDP    0.0.0.0:5173           *:*                                    1111',
          '  UDP    [::1]:5174             *:*                                    2222',
          '  TCP    [::1]:5173             [::]:0                 LISTENING       24569',
          '  TCP    [::]:5174              [::]:0                 LISTENING       24570'
        ].join('\r\n')
      };
    }
    if (file === 'tasklist') {
      if (args.includes('PID eq 24569')) {
        return { stdout: '"node.exe","24569","Console","1","12,000 K"\r\n' };
      }
      if (args.includes('PID eq 24570')) {
        return { stdout: '"vite.exe","24570","Console","1","18,000 K"\r\n' };
      }
      return { stdout: '' };
    }
    if (file === 'powershell.exe') {
      return { stdout: 'node dev.mjs\r\n' };
    }
    return { stdout: '' };
  };

  const owner1 = await findPortOwner(5173, { platform: 'win32', execFileAsyncFn: winIpv6MockExec });
  const owner2 = await findPortOwner(5174, { platform: 'win32', execFileAsyncFn: winIpv6MockExec });
  assert.deepEqual(capturedArgs, [['-ano'], ['-ano']]);
  assert.equal(owner1?.pid, 24569);
  assert.equal(owner1?.processName, 'node.exe');
  assert.equal(owner2?.pid, 24570);
  assert.equal(owner2?.processName, 'vite.exe');
});

test('HTTP readyCheck 在途 fetch 随 stopServer/readyTimer 中止取消 + autoRestart 退避接管与 stopAll 计入', async () => {
  const { root, ws, dataDir } = createTempWorkspace();
  const supervisor = createServerSupervisor({ dataDir, logThrottleMs: 10, graceMs: 100 });

  try {
    const hangPort = await findFreePort(44700, 100);
    const timeoutPort = await findFreePort((hangPort || 44700) + 1, 100);
    const healthyPort = await findFreePort((timeoutPort || 44710) + 1, 100);
    assert.ok(hangPort && timeoutPort && healthyPort);

    const probeTraceFile = join(root, 'probe-trace.log');
    const timeoutTraceFile = join(root, 'timeout-trace.log');
    writeFileSync(
      join(ws, 'hang-http.mjs'),
      [
        "import http from 'node:http';",
        "import { appendFileSync } from 'node:fs';",
        "const [,, portStr, traceFile] = process.argv;",
        "let exiting = false;",
        "process.on('SIGTERM', () => {",
        "  setTimeout(() => { exiting = true; process.exit(0); }, 60);",
        "});",
        "const srv = http.createServer((req, res) => {",
        "  if (req.url === '/health') {",
        "    appendFileSync(traceFile, 'hit:' + Date.now() + '\\n', 'utf8');",
        "    req.on('close', () => {",
        "      if (!exiting && !res.writableEnded) appendFileSync(traceFile, 'aborted:' + Date.now() + '\\n', 'utf8');",
        "    });",
        "    return;",
        "  }",
        "  res.end('ok');",
        "});",
        "srv.listen(Number(portStr), '127.0.0.1', () => {",
        "  console.log('Listening on http://127.0.0.1:' + portStr);",
        "});"
      ].join('\n'),
      'utf8'
    );

    const modeFile = join(root, 'svc-mode.txt');
    writeFileSync(modeFile, 'crash', 'utf8');
    writeFileSync(
      join(ws, 'takeover-svc.mjs'),
      [
        "import http from 'node:http';",
        "import { readFileSync } from 'node:fs';",
        "const [,, portStr, mFile] = process.argv;",
        "const mode = readFileSync(mFile, 'utf8').trim();",
        "if (mode === 'crash') { console.error('crash once'); process.exit(2); }",
        "const srv = http.createServer((req, res) => res.end('ok'));",
        "srv.listen(Number(portStr), '127.0.0.1', () => {",
        "  console.log('Listening on http://127.0.0.1:' + portStr);",
        "});"
      ].join('\n'),
      'utf8'
    );

    writeLaunchJson(ws, [
      {
        name: 'hang-stop',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['hang-http.mjs', String(hangPort), probeTraceFile],
        port: hangPort,
        autoPort: false,
        readyCheck: { type: 'http', path: '/health', expectStatus: [200, 299], timeoutSec: 10 }
      },
      {
        name: 'hang-timeout',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['hang-http.mjs', String(timeoutPort), timeoutTraceFile],
        port: timeoutPort,
        autoPort: false,
        readyCheck: { type: 'http', path: '/health', expectStatus: [200, 299], timeoutSec: 1 }
      },
      {
        name: 'takeover',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['takeover-svc.mjs', String(healthyPort), modeFile],
        port: healthyPort,
        autoPort: false,
        autoRestart: {
          enabled: true,
          maxRetries: 2,
          backoffMs: 220,
          maxBackoffMs: 1000
        }
      }
    ]);

    // 1. 对挂起 /health 启动，等待探针命中后立即 stopServer：在途 fetch 必须在 <500ms 内中止，且随后不回写状态
    const startHangPromise = supervisor.startServer(ws, 'hang-stop', { waitForReady: true });
    const hitDeadline = Date.now() + 2500;
    while (Date.now() < hitDeadline) {
      try {
        if (readFileSync(probeTraceFile, 'utf8').includes('hit:')) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(readFileSync(probeTraceFile, 'utf8').includes('hit:'), '应已发起 /health 探针请求');

    const tStopStart = Date.now();
    const stopHangRes = await supervisor.stopServer(ws, 'hang-stop');
    const stopElapsedMs = Date.now() - tStopStart;
    assert.equal(stopHangRes.stopped, true);
    assert.equal(stopHangRes.server.status, 'stopped');

    const traceLines = readFileSync(probeTraceFile, 'utf8').trim().split(/\r?\n/);
    const abortLine = traceLines.find((l) => l.startsWith('aborted:'));
    assert.ok(abortLine, 'stopServer 必须立即中止挂起中的 /health 请求');
    const abortLatencyMs = Number(abortLine.split(':')[1]) - tStopStart;
    assert.ok(abortLatencyMs < 500, `stopServer 触发中止在途 fetch 应在 <500ms 内生效，实际 ${abortLatencyMs}ms`);
    assert.ok(stopElapsedMs < 1500, `stopServer 应在 <1500ms 内退出（不被 fetch 拖死），实际 ${stopElapsedMs}ms`);

    const hangOutcome = await startHangPromise;
    assert.equal(hangOutcome.ready, false);
    await new Promise((r) => setTimeout(r, 250));
    const afterStopSnap = (await supervisor.listWorkspace(ws)).servers.find((s) => s.name === 'hang-stop');
    assert.equal(afterStopSnap.status, 'stopped');
    assert.equal(afterStopSnap.error, '');

    // 2. readyTimer(1000ms) 超时立即中止在途 fetch（无需等待 stopServer 或 1500ms fetch 超时）
    const timeoutOutcome = await supervisor.startServer(ws, 'hang-timeout', { waitForReady: true });
    assert.equal(timeoutOutcome.ready, false);
    assert.match(timeoutOutcome.server.error, /就绪探针超时/);
    await new Promise((r) => setTimeout(r, 40));
    const timeoutTraceBeforeStop = readFileSync(timeoutTraceFile, 'utf8');
    assert.ok(timeoutTraceBeforeStop.includes('aborted:'), 'readyTimer 超时后必须立即中止在途 /health fetch（进程尚存活时即已中断）');
    await supervisor.stopServer(ws, 'hang-timeout');

    // 3. autoRestart 退避期间 stopAll() 必须计入 stopped（Minor-3）
    await supervisor.startServer(ws, 'takeover', { waitForReady: false });
    const backoffWaitDeadline = Date.now() + 2000;
    while (Date.now() < backoffWaitDeadline) {
      const snap = (await supervisor.listWorkspace(ws)).servers.find((s) => s.name === 'takeover');
      if (snap?.status === 'starting' && snap.autoRestartCount === 1) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const stopAllRes = await supervisor.stopAll();
    assert.equal(stopAllRes.stopped.length, 1, 'stopAll() 必须包含处于 autoRestart 退避等待中的服务');

    // 4. 退避期间被手动 startServer({ restart: true }) 接管后，旧路径不覆写为 crashed
    await supervisor.startServer(ws, 'takeover', { waitForReady: false });
    const backoff2Deadline = Date.now() + 2000;
    while (Date.now() < backoff2Deadline) {
      const snap = (await supervisor.listWorkspace(ws)).servers.find((s) => s.name === 'takeover');
      if (snap?.status === 'starting' && snap.autoRestartCount === 1) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    writeFileSync(modeFile, 'healthy', 'utf8');
    const takeoverRes = await supervisor.startServer(ws, 'takeover', { restart: true, waitForReady: true });
    assert.equal(takeoverRes.ready, true);
    assert.equal(takeoverRes.server.status, 'running');
    assert.equal(takeoverRes.server.autoRestartCount, 0);

    await new Promise((r) => setTimeout(r, 350));
    const finalTakeoverSnap = (await supervisor.listWorkspace(ws)).servers.find((s) => s.name === 'takeover');
    assert.equal(finalTakeoverSnap.status, 'running', '退避期接管后不得被旧重启路径覆写为 crashed');
  } finally {
    await supervisor.stopAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('回归 Major-1: dispose() 与在途 startServer() 端口探测竞态无孤儿泄漏且销毁后拒启', async () => {
  const { root, ws, dataDir } = createTempWorkspace();
  const supervisor = createServerSupervisor({ dataDir, logThrottleMs: 10 });

  try {
    const port = await findFreePort(45100, 100);
    assert.ok(port);

    const pidTraceFile = join(root, 'spawned-pids.log');
    writeFileSync(
      join(ws, 'race-svc.mjs'),
      [
        "import http from 'node:http';",
        "import { appendFileSync } from 'node:fs';",
        `const pidTraceFile = ${JSON.stringify(pidTraceFile)};`,
        "appendFileSync(pidTraceFile, String(process.pid) + '\\n', 'utf8');",
        `const srv = http.createServer((req, res) => res.end('ok'));`,
        `srv.listen(${port}, '127.0.0.1');`
      ].join('\n'),
      'utf8'
    );

    writeLaunchJson(ws, [
      {
        name: 'race-svc',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['race-svc.mjs'],
        port,
        autoPort: false
      }
    ]);

    const startPromise = supervisor.startServer(ws, 'race-svc', { waitForReady: false });
    const disposePromise = Promise.all([supervisor.dispose(), supervisor.dispose()]);

    await assert.rejects(
      () => startPromise,
      (err) => err?.code === 'SUPERVISOR_DISPOSED'
    );
    await disposePromise;

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(existsSync(pidTraceFile), false, '在途端口探测期间 dispose() 绝不允许子进程 spawn 落地');
    assert.equal(supervisor.hasRunningServers(), false);

    await assert.rejects(
      () => supervisor.startServer(ws, 'race-svc', { waitForReady: false }),
      (err) => err?.code === 'SUPERVISOR_DISPOSED'
    );
    assert.equal(existsSync(pidTraceFile), false, 'dispose() 完成后再次 startServer 必须抛出 SUPERVISOR_DISPOSED');
  } finally {
    await supervisor.stopAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('回归 Major-2 & Minor-3: startGroup 强制 waitForReady: true 与 logRegex 迟到就绪清空过期 error', async () => {
  const { root, ws, dataDir } = createTempWorkspace();
  const supervisor = createServerSupervisor({ dataDir, logThrottleMs: 10 });

  try {
    const pDb = await findFreePort(45300, 100);
    const pWeb = await findFreePort((pDb || 45300) + 1, 100);
    const pLate = await findFreePort((pWeb || 45310) + 1, 100);
    assert.ok(pDb && pWeb && pLate);

    writeFileSync(
      join(ws, 'group-svc.mjs'),
      [
        "import http from 'node:http';",
        "const [,, portStr, delayMsStr, readyMsg] = process.argv;",
        "const srv = http.createServer((req, res) => res.end('ok'));",
        "setTimeout(() => {",
        "  srv.listen(Number(portStr), '127.0.0.1', () => {",
        "    console.log('Listening http://127.0.0.1:' + portStr);",
        "    if (readyMsg) console.log(readyMsg);",
        "  });",
        "}, Number(delayMsStr) || 0);"
      ].join('\n'),
      'utf8'
    );

    writeLaunchJson(
      ws,
      [
        {
          name: 'db',
          runtimeExecutable: process.execPath,
          runtimeArgs: ['group-svc.mjs', String(pDb), '200', 'DB_READY'],
          port: pDb,
          autoPort: false,
          readyCheck: { type: 'logRegex', pattern: 'DB_READY$', timeoutSec: 5 }
        },
        {
          name: 'web',
          runtimeExecutable: process.execPath,
          runtimeArgs: ['group-svc.mjs', String(pWeb), '50', 'WEB_READY'],
          port: pWeb,
          autoPort: false,
          dependsOn: ['db'],
          readyCheck: { type: 'logRegex', pattern: 'WEB_READY$', timeoutSec: 5 }
        },
        {
          name: 'late-regex',
          runtimeExecutable: process.execPath,
          runtimeArgs: ['group-svc.mjs', String(pLate), '1350', 'LATE_READY'],
          port: pLate,
          autoPort: false,
          readyCheck: { type: 'logRegex', pattern: 'LATE_READY$', timeoutSec: 1 }
        }
      ],
      {
        fullstack: ['web']
      }
    );

    // 1. startGroup 即使显式传入 waitForReady: false 也不得误报 READY_TIMEOUT
    const groupRes = await supervisor.startGroup({
      workspaceRoot: ws,
      group: 'fullstack',
      waitForReady: false,
      timeoutSec: 5
    });
    assert.equal(groupRes.ok, true);
    assert.deepEqual(groupRes.order, ['db', 'web']);
    assert.deepEqual(groupRes.started, ['db', 'web']);
    assert.equal(groupRes.failed, null);
    assert.deepEqual(groupRes.remaining, []);

    // 2. logRegex 超时后迟到命中正则置 running 时必须清空过期 error
    const timedOutStart = await supervisor.startServer(ws, 'late-regex', { waitForReady: true });
    assert.equal(timedOutStart.ready, false);
    assert.match(timedOutStart.server.error, /就绪探针超时/);

    const recoverDeadline = Date.now() + 3500;
    let recoveredSnap = null;
    while (Date.now() < recoverDeadline) {
      const snap = (await supervisor.listWorkspace(ws)).servers.find((s) => s.name === 'late-regex');
      if (snap?.status === 'running') {
        recoveredSnap = snap;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(recoveredSnap, '迟到就绪日志命中后应进入 running 状态');
    assert.equal(recoveredSnap.error, '', '置为 running 时必须清空过期超时 error');
  } finally {
    await supervisor.stopAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('回归 Major-5: killPortOwner 拦截自身 PID、父进程 PID 与未知空进程名（Fail-Closed）', async () => {
  let killCalls = 0;
  const trackKill = async () => {
    killCalls += 1;
  };

  // 1. 自身 PID 拒绝
  const selfRes = await killPortOwner({
    port: 5173,
    pid: process.pid,
    confirmPid: process.pid,
    findPortOwnerFn: async () => ({ port: 5173, pid: process.pid, processName: 'node.exe', commandSummary: '' }),
    killProcessTreeFn: trackKill
  });
  assert.equal(selfRes.ok, false);
  assert.equal(selfRes.code, 'PROTECTED_PROCESS');
  assert.equal(killCalls, 0);

  // 2. 父进程 PID（>0）拒绝
  if (Number.isInteger(process.ppid) && process.ppid > 0) {
    const parentRes = await killPortOwner({
      port: 5173,
      pid: process.ppid,
      confirmPid: process.ppid,
      findPortOwnerFn: async () => ({ port: 5173, pid: process.ppid, processName: 'node.exe', commandSummary: '' }),
      killProcessTreeFn: trackKill
    });
    assert.equal(parentRes.ok, false);
    assert.equal(parentRes.code, 'PROTECTED_PROCESS');
    assert.equal(killCalls, 0);
  }

  // 3. 进程名为空（无法识别）Fail-Closed 拒绝
  const safePid = [24568, 24569, 24570, 24571].find((p) => p !== process.pid && p !== process.ppid);
  for (const emptyName of ['', '   ']) {
    const unknownNameRes = await killPortOwner({
      port: 5173,
      pid: safePid,
      confirmPid: safePid,
      findPortOwnerFn: async () => ({ port: 5173, pid: safePid, processName: emptyName, commandSummary: '' }),
      killProcessTreeFn: trackKill
    });
    assert.equal(unknownNameRes.ok, false);
    assert.equal(unknownNameRes.code, 'PROTECTED_PROCESS');
    assert.equal(killCalls, 0);
  }
});
