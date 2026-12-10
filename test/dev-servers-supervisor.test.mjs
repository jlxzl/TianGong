import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  createLogBuffer,
  extractLocalUrl,
  stripAnsi
} from '../src/modules/dev-servers/log-buffer.mjs';
import {
  buildSafeSpawnSpec,
  findFreePort,
  isPortFree,
  isPortListening,
  killProcessTree,
  resolveExecutable,
  rewritePortInArgs
} from '../src/modules/dev-servers/ports.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';
import { isPidAlive } from '../src/core/atomic-fs.mjs';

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

function createTempWorkspace() {
  const root = mkdtempSync(join(tmpdir(), 'tg-devsrv-'));
  const ws = join(root, 'workspace');
  const dataDir = join(root, 'data');
  mkdirSync(join(ws, '.claude'), { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  return { root, ws, dataDir };
}

function writeLaunchJson(ws, configurations) {
  writeFileSync(
    join(ws, '.claude', 'launch.json'),
    JSON.stringify({ version: '0.0.1', configurations }, null, 2) + '\n',
    'utf8'
  );
}

test('log-buffer: ANSI 清理、换行与 \\r 覆盖、环形淘汰、截断、增量查询与 URL 归一化', () => {
  assert.equal(stripAnsi('\x1b[32m  Local:\x1b[0m \x1b[1;36mhttp://localhost:5173/\x1b[39;22m'), '  Local: http://localhost:5173/');
  assert.equal(stripAnsi('\x1b]8;;https://example.com\x07点击打开\x1b]8;;\x07'), '点击打开');

  assert.deepEqual(
    extractLocalUrl('\x1b[32m  ➜  Local:   \x1b[36mhttp://0.0.0.0:\x1b[1m5173\x1b[22m/\x1b[39m'),
    { url: 'http://localhost:5173/', port: 5173 }
  );
  assert.deepEqual(
    extractLocalUrl('Listening on http://[::]:4000/api'),
    { url: 'http://localhost:4000/api', port: 4000 }
  );
  assert.deepEqual(
    extractLocalUrl('Ready on http://[::1]:8080'),
    { url: 'http://[::1]:8080', port: 8080 }
  );
  assert.deepEqual(
    extractLocalUrl('Now listening on: http://localhost:5000'),
    { url: 'http://localhost:5000', port: 5000 }
  );
  assert.equal(extractLocalUrl('bad port http://localhost:99999'), null);

  const buf = createLogBuffer(3);
  buf.push('stdout', '第一行\r\n第二行\n进度 10%\r进度 100%\n');
  let lines = buf.query();
  assert.equal(lines.length, 3);
  assert.deepEqual(lines.map((l) => l.text), ['第一行', '第二行', '进度 100%']);

  // 超长单行截断并触发环形淘汰
  buf.push('stdout', 'X'.repeat(4200) + '\n');
  lines = buf.query();
  assert.equal(lines.length, 3);
  assert.equal(lines[0].text, '第二行');
  assert.equal(lines[2].text.endsWith('…[truncated]'), true);
  assert.equal(lines[2].text.length, 4096 + '…[truncated]'.length);

  // stderr 统计与过滤
  buf.push('stderr', '\x1b[31mFATAL: port conflict\x1b[0m\n');
  const st = buf.stats();
  assert.equal(st.totalBuffered, 3);
  assert.equal(st.stderrCount, 1);
  assert.equal(st.lastErrorLine, 'FATAL: port conflict');
  assert.equal(buf.query({ stream: 'stderr' }).length, 1);
  assert.equal(buf.query({ grep: 'PORT CONFLICT' }).length, 1);
  assert.equal(buf.query({ tail: 1 })[0].text, 'FATAL: port conflict');

  // sinceSeq 游标严格衔接 nextSeq
  const nextCursor = st.nextSeq;
  assert.equal(buf.query({ sinceSeq: nextCursor }).length, 0);
  buf.push('stdout', '增量日志\n');
  const inc = buf.query({ sinceSeq: nextCursor });
  assert.equal(inc.length, 1);
  assert.equal(inc[0].text, '增量日志');

  buf.clear();
  assert.equal(buf.stats().totalBuffered, 0);
  assert.equal(buf.stats().stderrCount, 0);
  assert.equal(buf.stats().lastErrorLine, '');
  assert.equal(buf.stats().nextSeq > nextCursor, true);
});

test('ports: 双栈占坑探测、顺延查找、参数替换与安全 spawn 构造', async () => {
  const holder4 = await listenEphemeral('127.0.0.1');
  try {
    assert.equal(await isPortFree(holder4.port), false);
    assert.equal(await isPortListening(holder4.port, 300), true);
    const freePort = await findFreePort(holder4.port, 15);
    assert.equal(typeof freePort, 'number');
    assert.equal(freePort > holder4.port, true);
    assert.equal(await isPortFree(freePort), true);
  } finally {
    await closeServer(holder4.server);
  }
  assert.equal(await isPortFree(holder4.port), true);

  // IPv6 ::1 双栈探测（环境不支持 IPv6 或沙箱禁用 ::1 出站连接时按能力校验）
  let holder6 = null;
  try {
    holder6 = await listenEphemeral('::1');
  } catch {
    holder6 = null;
  }
  if (holder6) {
    try {
      assert.equal(await isPortFree(holder6.port), false);
      const canConnectV6 = await new Promise((resolve) => {
        const sock = net.createConnection({ host: '::1', port: holder6.port });
        sock.once('connect', () => { sock.destroy(); resolve(true); });
        sock.once('error', () => { sock.destroy(); resolve(false); });
      });
      if (canConnectV6) {
        assert.equal(await isPortListening(holder6.port, 300), true);
      }
    } finally {
      await closeServer(holder6.server);
    }
  }

  // rewritePortInArgs 不修改原数组且覆盖多种端口写法
  const rawArgs = ['run', 'dev', '--', '--port', '5173', '--port=5173', '-p', '5173', '--urls', 'http://localhost:5173'];
  const rewritten = rewritePortInArgs(rawArgs, 5173, 5178);
  assert.deepEqual(rawArgs, ['run', 'dev', '--', '--port', '5173', '--port=5173', '-p', '5173', '--urls', 'http://localhost:5173']);
  assert.deepEqual(rewritten, ['run', 'dev', '--', '--port', '5178', '--port=5178', '-p', '5178', '--urls', 'http://localhost:5178']);

  // 安全拦截换行与空字节
  assert.throws(() => buildSafeSpawnSpec('node\nwhoami', []), /换行|控制|非法/);
  assert.throws(() => buildSafeSpawnSpec('node', ['--ok', 'bad\0arg']), /空字节|控制|非法/);
  assert.throws(() => buildSafeSpawnSpec('node', ['--ok', 'bad\rarg']), /换行|控制|非法/);

  // Windows .cmd 转义与 shell: false 验证
  const tempBin = mkdtempSync(join(tmpdir(), 'tg-pathex-'));
  try {
    writeFileSync(join(tempBin, 'pnpm.cmd'), '@echo off\r\n', 'utf8');
    const resolved = resolveExecutable('pnpm', {
      platform: 'win32',
      env: { PATH: tempBin, PATHEXT: '.COM;.EXE;.BAT;.CMD' }
    });
    assert.equal(resolved.isBatch, true);
    assert.equal(resolved.resolved.toLowerCase().endsWith('pnpm.cmd'), true);

    const winSpec = buildSafeSpawnSpec('pnpm', ['run', 'dev', 'a&b'], {
      platform: 'win32',
      env: { ComSpec: 'cmd.exe', PATH: tempBin, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      cwd: tempBin
    });
    assert.equal(winSpec.options.shell, false);
    assert.equal(winSpec.options.windowsVerbatimArguments, true);
    assert.equal(winSpec.options.windowsHide, true);
    assert.deepEqual(winSpec.args.slice(0, 3), ['/d', '/s', '/c']);
    assert.equal(winSpec.args[3].includes('^&'), true);

    const posixSpec = buildSafeSpawnSpec('node', ['server.mjs'], {
      platform: 'linux',
      env: { PATH: '/usr/bin' },
      cwd: tempBin
    });
    assert.equal(posixSpec.options.shell, false);
    assert.equal(posixSpec.options.detached, true);
  } finally {
    rmSync(tempBin, { recursive: true, force: true });
  }
});

test('supervisor E2E: 启动就绪、幂等、restart 切换 PID 与增量日志', async () => {
  const { root, ws, dataDir } = createTempWorkspace();
  const events = [];
  const supervisor = createServerSupervisor({
    dataDir,
    logThrottleMs: 50,
    onEvent: (evt) => events.push(evt)
  });

  try {
    const freePort = await findFreePort(43100, 100);
    assert.ok(freePort);

    const serverScript = join(ws, 'mini-http.mjs');
    writeFileSync(
      serverScript,
      [
        "import http from 'node:http';",
        "const port = Number(process.env.PORT || process.argv[2] || 0);",
        "const server = http.createServer((req, res) => { res.end('ok'); });",
        "server.listen(port, '127.0.0.1', () => {",
        "  const actual = server.address().port;",
        "  console.log('Mini server ready at http://0.0.0.0:' + actual);",
        "});"
      ].join('\n'),
      'utf8'
    );

    writeLaunchJson(ws, [
      {
        name: 'web',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['mini-http.mjs', String(freePort)],
        port: freePort,
        autoPort: false
      }
    ]);

    const r1 = await supervisor.startServer(ws, 'web', { waitForReady: true, timeoutSec: 10 });
    assert.equal(r1.ready, true);
    assert.equal(r1.server.status, 'running');
    assert.equal(r1.server.actualPort, freePort);
    assert.equal(r1.url, `http://localhost:${freePort}`);
    assert.equal(typeof r1.server.pid, 'number');
    assert.equal(isPidAlive(r1.server.pid), true);
    assert.equal(supervisor.hasRunningServers(), true);

    // 幂等启动：不重复拉起新进程
    const r2 = await supervisor.startServer(ws, 'web');
    assert.equal(r2.server.pid, r1.server.pid);
    assert.equal(r2.server.status, 'running');

    // restart: true 切换为新 PID 且旧进程已退出
    const r3 = await supervisor.startServer(ws, 'web', { restart: true, waitForReady: true, timeoutSec: 10 });
    assert.equal(r3.ready, true);
    assert.equal(r3.server.status, 'running');
    assert.notEqual(r3.server.pid, r1.server.pid);
    assert.equal(isPidAlive(r1.server.pid), false);
    assert.equal(isPidAlive(r3.server.pid), true);

    const listed = await supervisor.listWorkspace(ws);
    assert.equal(listed.servers.length, 1);
    assert.equal(listed.servers[0].pid, r3.server.pid);
    assert.deepEqual(listed.groups, {});
    assert.equal(supervisor.listAllRunning().length, 1);

    const logs1 = supervisor.getLogs(ws, 'web');
    assert.equal(logs1.lines.some((l) => l.text.includes(`http://localhost:${freePort}`) || l.text.includes(`http://0.0.0.0:${freePort}`)), true);
    const cleared = supervisor.clearLogs(ws, 'web');
    assert.equal(cleared.cleared, true);
    assert.equal(supervisor.getLogs(ws, 'web').totalBuffered, 0);

    // 等待节流日志事件与即时状态事件
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(events.some((e) => e.type === 'server-state'), true);
    assert.equal(events.some((e) => e.type === 'server-logs'), true);
  } finally {
    await supervisor.stopAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('supervisor E2E: autoPort 顺延与 autoPort=false 返回 PORT_IN_USE', async () => {
  const { root, ws, dataDir } = createTempWorkspace();
  const holder = await listenEphemeral('127.0.0.1');
  const supervisor = createServerSupervisor({ dataDir });

  try {
    const script = join(ws, 'port-srv.mjs');
    writeFileSync(
      script,
      [
        "import http from 'node:http';",
        "let port = Number(process.env.PORT || 0);",
        "const idx = process.argv.indexOf('--port');",
        "if (idx !== -1 && process.argv[idx + 1]) port = Number(process.argv[idx + 1]);",
        "const server = http.createServer((req, res) => res.end('ok'));",
        "server.listen(port, '127.0.0.1', () => {",
        "  console.log('Listening http://localhost:' + server.address().port);",
        "});"
      ].join('\n'),
      'utf8'
    );

    writeLaunchJson(ws, [
      {
        name: 'auto-srv',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['port-srv.mjs', '--port', String(holder.port)],
        port: holder.port,
        autoPort: true
      },
      {
        name: 'strict-srv',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['port-srv.mjs', '--port', String(holder.port)],
        port: holder.port,
        autoPort: false
      }
    ]);

    // autoPort: true 顺延到空闲端口并改写参数与 PORT 环境变量
    const started = await supervisor.startServer(ws, 'auto-srv', { waitForReady: true, timeoutSec: 10 });
    assert.equal(started.ready, true);
    assert.equal(started.server.status, 'running');
    assert.notEqual(started.server.actualPort, holder.port);
    assert.equal(started.server.actualPort > holder.port, true);

    // autoPort: false 拒绝启动并保留 stopped
    await assert.rejects(
      () => supervisor.startServer(ws, 'strict-srv'),
      (err) => err?.code === 'PORT_IN_USE' && err?.port === holder.port
    );
    const wsState = await supervisor.listWorkspace(ws);
    const strictState = wsState.servers.find((s) => s.name === 'strict-srv');
    assert.equal(strictState.status, 'stopped');

    // 未配置服务抛 SERVER_NOT_FOUND
    await assert.rejects(
      () => supervisor.startServer(ws, 'not-exists'),
      (err) => err?.code === 'SERVER_NOT_FOUND'
    );
  } finally {
    await supervisor.stopAll();
    await closeServer(holder.server);
    rmSync(root, { recursive: true, force: true });
  }
});

test('supervisor E2E: 立即退出进入 crashed 捕获 stderr 与无端口 worker 切 running', async () => {
  const { root, ws, dataDir } = createTempWorkspace();
  const supervisor = createServerSupervisor({ dataDir });

  try {
    writeFileSync(
      join(ws, 'crash.mjs'),
      "console.error('第一行报错'); console.error('FATAL: missing secret key'); process.exit(1);\n",
      'utf8'
    );
    writeFileSync(
      join(ws, 'worker.mjs'),
      "console.log('background worker started'); setInterval(() => {}, 1000);\n",
      'utf8'
    );

    writeLaunchJson(ws, [
      {
        name: 'crasher',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['crash.mjs']
      },
      {
        name: 'worker',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['worker.mjs']
      }
    ]);

    const crashed = await supervisor.startServer(ws, 'crasher', { waitForReady: true, timeoutSec: 5 });
    assert.equal(crashed.ready, false);
    assert.equal(crashed.server.status, 'crashed');
    assert.equal(crashed.server.exitCode, 1);
    assert.equal(crashed.server.error.includes('FATAL: missing secret key'), true);
    assert.equal(supervisor.hasRunningServers(), false);

    // 无 HTTP 端口的后台 worker 在超时后不应被误杀，状态切为 running
    const workerRes = await supervisor.startServer(ws, 'worker', { waitForReady: true, timeoutSec: 1 });
    assert.equal(workerRes.ready, false);
    assert.equal(workerRes.server.status, 'running');
    assert.equal(workerRes.url, '');
    assert.equal(isPidAlive(workerRes.server.pid), true);
  } finally {
    await supervisor.stopAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('supervisor E2E: stopServer 清理派生子进程树并释放端口 + 并发锁防重复拉起', async () => {
  const { root, ws, dataDir } = createTempWorkspace();
  const supervisor = createServerSupervisor({ dataDir });

  try {
    const port = await findFreePort(43300, 100);
    assert.ok(port);

    writeFileSync(
      join(ws, 'grandchild.mjs'),
      [
        "import http from 'node:http';",
        "const port = Number(process.argv[2]);",
        "const srv = http.createServer((req, res) => res.end('grandchild'));",
        "srv.listen(port, '127.0.0.1', () => {",
        "  console.log('GRANDCHILD_PID=' + process.pid);",
        "  console.log('Listening http://localhost:' + port);",
        "});"
      ].join('\n'),
      'utf8'
    );

    writeFileSync(
      join(ws, 'parent.mjs'),
      [
        "import { spawn } from 'node:child_process';",
        "const child = spawn(process.execPath, ['grandchild.mjs', process.argv[2]], { stdio: 'inherit' });",
        "child.on('exit', (code) => process.exit(code ?? 0));"
      ].join('\n'),
      'utf8'
    );

    writeLaunchJson(ws, [
      {
        name: 'tree',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['parent.mjs', String(port)],
        port,
        autoPort: false
      }
    ]);

    // 并发调用 startServer 应串行化为同一个进程实例
    const [a, b] = await Promise.all([
      supervisor.startServer(ws, 'tree', { waitForReady: true, timeoutSec: 10 }),
      supervisor.startServer(ws, 'tree', { waitForReady: true, timeoutSec: 10 })
    ]);
    assert.equal(a.server.pid, b.server.pid);
    assert.equal(a.server.status, 'running');

    const logs = supervisor.getLogs(ws, 'tree');
    const pidLine = logs.lines.find((l) => l.text.startsWith('GRANDCHILD_PID='));
    assert.ok(pidLine, '应捕获派生子进程 PID');
    const grandchildPid = Number(pidLine.text.split('=')[1]);
    assert.equal(isPidAlive(grandchildPid), true);

    const stopRes = await supervisor.stopServer(ws, 'tree');
    assert.equal(stopRes.stopped, true);
    assert.equal(stopRes.server.status, 'stopped');
    assert.equal(isPidAlive(a.server.pid), false);
    assert.equal(isPidAlive(grandchildPid), false);
    assert.equal(await isPortFree(port), true);
  } finally {
    await supervisor.stopAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('supervisor E2E: 外部附着模式 attached 不计入托管活跃进程', async () => {
  const { root, ws, dataDir } = createTempWorkspace();
  const extServer = http.createServer((req, res) => res.end('external'));
  await new Promise((resolve) => extServer.listen(0, '127.0.0.1', resolve));
  const extPort = extServer.address().port;
  const supervisor = createServerSupervisor({ dataDir });

  try {
    writeLaunchJson(ws, [
      {
        name: 'ext',
        url: `http://localhost:${extPort}`
      }
    ]);

    const res = await supervisor.startServer(ws, 'ext');
    assert.equal(res.ready, true);
    assert.equal(res.server.status, 'attached');
    assert.equal(res.server.pid, null);
    assert.equal(res.server.actualPort, extPort);
    assert.equal(res.url, `http://localhost:${extPort}`);
    assert.equal(supervisor.hasRunningServers(), false);
    assert.equal(supervisor.listAllRunning().length, 1);

    const stopRes = await supervisor.stopServer(ws, 'ext');
    assert.equal(stopRes.stopped, true);
    assert.equal(stopRes.server.status, 'stopped');
    // 外部服务未被杀死
    assert.equal(await isPortListening(extPort, 300), true);
  } finally {
    await supervisor.stopAll();
    await closeServer(extServer);
    rmSync(root, { recursive: true, force: true });
  }
});

test('回归: BatBadBut 防护、ComSpec/PATH 引号消毒、端口误改防护、log-buffer 边界与 killProcessTree', async () => {
  // m1: 无冒号不误改 localhost5173
  assert.deepEqual(rewritePortInArgs(['localhost5173', 'localhost:5173'], 5173, 5178), ['localhost5173', 'localhost:5178']);

  // m2 & M2: setMaxLines 动态截断与 nextSeq 单调递增 + 空串/布尔 tail/sinceSeq 不误返空数组
  const buf = createLogBuffer(5);
  buf.push('stdout', 'L1\nL2\nL3\n');
  const seqBeforeShrink = buf.stats().nextSeq;
  assert.equal(buf.query({ tail: '' }).length, 3);
  assert.equal(buf.query({ tail: false }).length, 3);
  assert.equal(buf.query({ sinceSeq: '' }).length, 3);
  assert.equal(buf.query({ sinceSeq: true }).length, 3);
  buf.setMaxLines(2);
  assert.deepEqual(buf.query().map((l) => l.text), ['L2', 'L3']);
  buf.push('stdout', 'L4\n');
  assert.deepEqual(buf.query().map((l) => l.text), ['L3', 'L4']);
  assert.equal(buf.stats().nextSeq > seqBeforeShrink, true);

  // M4: killProcessTree 非法 pid 与 POSIX 自定义 isAlive 安全退出
  await killProcessTree(0);
  await killProcessTree(-1);
  await killProcessTree(999999, { platform: 'linux', isAlive: () => false });

  // C1 & m1: 批处理路径 % 拦截、恶意 ComSpec 回退、引号 PATH 解析与 Windows 实测防注入
  assert.throws(
    () => buildSafeSpawnSpec('C:\\bad%OS%\\tool.cmd', ['run'], { platform: 'win32' }),
    /非法字符/
  );
  const tempBin = mkdtempSync(join(tmpdir(), 'tg-batbadbut-'));
  try {
    writeFileSync(join(tempBin, 'pnpm.cmd'), '@echo off\r\n', 'utf8');
    const quotedResolved = resolveExecutable('pnpm', {
      platform: 'win32',
      env: { PATH: `"${tempBin}"`, PATHEXT: '.COM;.EXE;.BAT;.CMD' }
    });
    assert.equal(quotedResolved.isBatch, true);

    const evilSpec = buildSafeSpawnSpec('pnpm', ['run'], {
      platform: 'win32',
      env: { ComSpec: 'C:\\evil.exe', PATH: tempBin, PATHEXT: '.COM;.EXE;.BAT;.CMD' }
    });
    assert.equal(evilSpec.command, 'cmd.exe');

    if (process.platform === 'win32') {
      const echoArgsScript = join(tempBin, 'echo-args.mjs');
      writeFileSync(echoArgsScript, 'console.log(JSON.stringify(process.argv.slice(2)));\n', 'utf8');
      const forwardCmd = join(tempBin, 'forward.cmd');
      writeFileSync(forwardCmd, `@echo off\r\n"${process.execPath}" "${echoArgsScript}" %*\r\n`, 'utf8');

      const payload = ['run', 'hello world', 'a"&echo INJECTED&"', '%OS%', 'a|echo INJECTED'];
      const cmdSpec = buildSafeSpawnSpec(forwardCmd, payload, {
        platform: 'win32',
        cwd: tempBin,
        env: process.env
      });

      const stdout = await new Promise((resolve, reject) => {
        const child = spawn(cmdSpec.command, cmdSpec.args, {
          ...cmdSpec.options,
          stdio: ['ignore', 'pipe', 'pipe']
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
        child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
        child.once('error', reject);
        child.once('close', (code) => {
          if (code !== 0) reject(new Error(`cmd 退出码 ${code}: ${err}`));
          else resolve(out);
        });
      });

      const lines = stdout.trim().split(/\r?\n/);
      assert.equal(lines.some((line) => line.trim() === 'INJECTED'), false);
      assert.equal(lines.length, 1);
      assert.deepEqual(JSON.parse(lines[0]), payload);
    }
  } finally {
    rmSync(tempBin, { recursive: true, force: true });
  }
});

test('回归: supervisor 运行中防 URL 劫持、autoPort 模板端口替换、PORT_IN_USE 事件、小写 port 与并发 restart 隔离', async () => {
  const { root, ws, dataDir } = createTempWorkspace();
  const holder = await listenEphemeral('127.0.0.1');
  const events = [];
  const supervisor = createServerSupervisor({
    dataDir,
    logThrottleMs: 20,
    onEvent: (evt) => events.push(evt)
  });

  try {
    // M1(1): running 后业务日志打印其他本地 URL 不覆写 server.url 与 actualPort
    const stablePort = await findFreePort(43600, 100);
    assert.ok(stablePort);
    writeFileSync(
      join(ws, 'proxy-log.mjs'),
      [
        "import http from 'node:http';",
        `const srv = http.createServer((req, res) => res.end('ok'));`,
        `srv.listen(${stablePort}, '127.0.0.1', () => {`,
        `  console.log('Ready http://localhost:' + ${stablePort});`,
        `  setTimeout(() => console.log('Proxy http://localhost:59999/api'), 60);`,
        `});`
      ].join('\n'),
      'utf8'
    );

    // M1(2) & M2(2): env.port 小写被覆盖 + autoPort 顺延同步替换 config.url 端口
    writeFileSync(
      join(ws, 'env-port-srv.mjs'),
      [
        "import http from 'node:http';",
        "const port = Number(process.env.PORT || process.env.port || 0);",
        "const srv = http.createServer((req, res) => res.end('ok'));",
        "srv.listen(port, '127.0.0.1', () => {",
        "  console.log('Listening http://localhost:' + srv.address().port);",
        "});"
      ].join('\n'),
      'utf8'
    );

    // M3: 延迟 600ms 才监听的慢服务，验证并发 startServer + restart 快照隔离
    const slowPort = await findFreePort(stablePort + 10, 100);
    assert.ok(slowPort);
    writeFileSync(
      join(ws, 'slow-srv.mjs'),
      [
        "import http from 'node:http';",
        `const srv = http.createServer((req, res) => res.end('slow'));`,
        `setTimeout(() => {`,
        `  srv.listen(${slowPort}, '127.0.0.1', () => {`,
        `    console.log('Slow ready http://localhost:' + ${slowPort});`,
        `  });`,
        `}, 600);`
      ].join('\n'),
      'utf8'
    );

    writeLaunchJson(ws, [
      {
        name: 'web',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['proxy-log.mjs']
      },
      {
        name: 'templated',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['env-port-srv.mjs'],
        port: holder.port,
        autoPort: true,
        url: `http://localhost:${holder.port}/app`,
        env: { port: String(holder.port) }
      },
      {
        name: 'strict-busy',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['env-port-srv.mjs'],
        port: holder.port,
        autoPort: false
      },
      {
        name: 'slow',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['slow-srv.mjs'],
        port: slowPort,
        autoPort: false
      }
    ]);

    // M2(4): 带前后空白的服务名在 startServer / stopServer 均可匹配
    const webRes = await supervisor.startServer(ws, ' web ', { waitForReady: true, timeoutSec: 10 });
    assert.equal(webRes.ready, true);
    assert.equal(webRes.url, `http://localhost:${stablePort}`);
    await new Promise((r) => setTimeout(r, 150));
    const afterProxyList = await supervisor.listWorkspace(ws);
    const webSnap = afterProxyList.servers.find((s) => s.name === 'web');
    assert.equal(webSnap.url, `http://localhost:${stablePort}`);
    assert.equal(webSnap.actualPort, stablePort);
    const webStop = await supervisor.stopServer(ws, ' web ');
    assert.equal(webStop.stopped, true);

    // M1(2) & M2(2): 模板 URL 替换端口 + 小写 env.port 清理
    const tplRes = await supervisor.startServer(ws, 'templated', { waitForReady: true, timeoutSec: 10 });
    assert.equal(tplRes.ready, true);
    assert.notEqual(tplRes.server.actualPort, holder.port);
    assert.equal(tplRes.url, `http://localhost:${tplRes.server.actualPort}/app`);

    // M2(1): PORT_IN_USE 发出含 error 的 server-state 事件
    const evtStartIdx = events.length;
    await assert.rejects(
      () => supervisor.startServer(ws, 'strict-busy'),
      (err) => err?.code === 'PORT_IN_USE'
    );
    const portInUseEvt = events.slice(evtStartIdx).find(
      (e) => e.type === 'server-state' && e.name === 'strict-busy' && e.server?.status === 'stopped' && e.server?.error
    );
    assert.ok(portInUseEvt, 'PORT_IN_USE 应发出含 error 的 server-state 事件');

    // M3: 并发 startServer 与 restart 交错，p1 快照不被 p2 污染
    const p1Promise = supervisor.startServer(ws, 'slow', { waitForReady: true, timeoutSec: 5 });
    await new Promise((r) => setTimeout(r, 80));
    const p2Promise = supervisor.startServer(ws, 'slow', { restart: true, waitForReady: true, timeoutSec: 5 });
    const [p1, p2] = await Promise.all([p1Promise, p2Promise]);
    assert.equal(p1.ready, false);
    assert.equal(p1.server.status, 'stopped');
    assert.notEqual(p1.server.pid, p2.server.pid);
    assert.equal(p2.ready, true);
    assert.equal(p2.server.status, 'running');
  } finally {
    await supervisor.stopAll();
    await closeServer(holder.server);
    rmSync(root, { recursive: true, force: true });
  }
});

test('回归: 空闲端口默认注入 PORT 环境变量，且显式指定 PORT/port 时不被覆盖', async () => {
  const { root, ws, dataDir } = createTempWorkspace();
  const supervisor = createServerSupervisor({ dataDir, logThrottleMs: 20 });
  const hadHostPort = Object.prototype.hasOwnProperty.call(process.env, 'PORT');
  const prevHostPort = process.env.PORT;

  try {
    const port1 = await findFreePort(43800, 100);
    const port2 = await findFreePort((port1 || 43800) + 1, 100);
    const port3 = await findFreePort((port2 || 43810) + 1, 100);
    const explicitUpperPort = await findFreePort((port3 || 43820) + 1, 100);
    const explicitLowerPort = await findFreePort((explicitUpperPort || 43830) + 1, 100);
    assert.ok(port1 && port2 && port3 && explicitUpperPort && explicitLowerPort);

    writeFileSync(
      join(ws, 'free-port-env.mjs'),
      [
        "import http from 'node:http';",
        "const portKeys = Object.keys(process.env).filter((k) => k.toLowerCase() === 'port');",
        "const envVal = process.env.PORT ?? process.env.port ?? '';",
        "const listenPort = Number(envVal || 0);",
        "const srv = http.createServer((req, res) => res.end('ok'));",
        "srv.listen(listenPort, '127.0.0.1', () => {",
        "  console.log(`PORT_KEYS=${portKeys.join(',')} ENV_VAL=${envVal} ACTUAL=${srv.address().port}`);",
        "  console.log('Listening http://localhost:' + srv.address().port);",
        '});'
      ].join('\n'),
      'utf8'
    );

    writeLaunchJson(ws, [
      {
        name: 'free-inject',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['free-port-env.mjs'],
        port: port1,
        autoPort: true
      },
      {
        name: 'explicit-upper',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['free-port-env.mjs'],
        port: port2,
        autoPort: true,
        env: { PORT: String(explicitUpperPort) }
      },
      {
        name: 'explicit-lower',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['free-port-env.mjs'],
        port: port3,
        autoPort: true,
        env: { port: String(explicitLowerPort) }
      }
    ]);

    // 模拟宿主进程已存在干扰 PORT，验证空闲端口注入与显式 env.port 均不受污染
    process.env.PORT = '59991';

    const res1 = await supervisor.startServer(ws, 'free-inject', { waitForReady: true, timeoutSec: 10 });
    assert.equal(res1.ready, true);
    assert.equal(res1.server.actualPort, port1);
    const logs1 = res1.recentLogs.map((l) => l.text).join('\n');
    assert.match(logs1, new RegExp(`PORT_KEYS=PORT ENV_VAL=${port1} ACTUAL=${port1}`));

    const res2 = await supervisor.startServer(ws, 'explicit-upper', { waitForReady: true, timeoutSec: 10 });
    assert.equal(res2.ready, true);
    const logs2 = res2.recentLogs.map((l) => l.text).join('\n');
    assert.match(logs2, new RegExp(`PORT_KEYS=PORT ENV_VAL=${explicitUpperPort} ACTUAL=${explicitUpperPort}`));

    const res3 = await supervisor.startServer(ws, 'explicit-lower', { waitForReady: true, timeoutSec: 10 });
    assert.equal(res3.ready, true);
    const logs3 = res3.recentLogs.map((l) => l.text).join('\n');
    assert.match(logs3, new RegExp(`PORT_KEYS=port ENV_VAL=${explicitLowerPort} ACTUAL=${explicitLowerPort}`));
  } finally {
    if (hadHostPort) {
      process.env.PORT = prevHostPort;
    } else {
      delete process.env.PORT;
    }
    await supervisor.stopAll();
    rmSync(root, { recursive: true, force: true });
  }
});

test('supervisor E2E: startServer 支持一次性临时 env 覆盖且不改写磁盘配置', async () => {
  const { root, ws, dataDir } = createTempWorkspace();
  const supervisor = createServerSupervisor({ dataDir });

  try {
    const port = await findFreePort(43900, 100);
    assert.ok(port);

    writeFileSync(
      join(ws, 'env-echo.mjs'),
      [
        "import http from 'node:http';",
        "const listenPort = Number(process.env.PORT || 0);",
        "const srv = http.createServer((req, res) => res.end('ok'));",
        "srv.listen(listenPort, '127.0.0.1', () => {",
        "  console.log(`ENV_CHECK BASE=${process.env.BASE_VAL || ''} OVER=${process.env.OVERRIDE_VAL || ''} TEMP=${process.env.TEMP_DATA_DIR || ''}`);",
        "  console.log('Listening http://localhost:' + srv.address().port);",
        '});'
      ].join('\n'),
      'utf8'
    );

    writeLaunchJson(ws, [
      {
        name: 'env-srv',
        runtimeExecutable: process.execPath,
        runtimeArgs: ['env-echo.mjs'],
        port,
        autoPort: true,
        env: { BASE_VAL: 'keep-me', OVERRIDE_VAL: 'from-config' }
      }
    ]);

    const res = await supervisor.startServer(ws, 'env-srv', {
      waitForReady: true,
      timeoutSec: 10,
      env: {
        OVERRIDE_VAL: 'from-ephemeral',
        TEMP_DATA_DIR: 'C:/Temp/e2e-run-1',
        __proto__: 'ignored'
      }
    });
    assert.equal(res.ready, true);
    const logs = res.recentLogs.map((l) => l.text).join('\n');
    assert.match(logs, /ENV_CHECK BASE=keep-me OVER=from-ephemeral TEMP=C:\/Temp\/e2e-run-1/);

    // 确认磁盘 launch.json 未被临时 env 污染
    const savedRaw = readFileSync(join(ws, '.claude', 'launch.json'), 'utf8');
    assert.equal(savedRaw.includes('from-ephemeral'), false);
    assert.equal(savedRaw.includes('e2e-run-1'), false);
  } finally {
    await supervisor.stopAll();
    rmSync(root, { recursive: true, force: true });
  }
});
