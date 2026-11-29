import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { saveSettings } from '../src/core/settings.mjs';
import { requestSidecar } from '../src/core/sidecar-client.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';
import { buildInjectionScript, createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';
import { createControlServer } from '../src/sidecar/control-server.mjs';
import { startSidecar } from '../src/sidecar/main.mjs';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeWsFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(String(payloadBuf || ''), 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function createMockCdpServer({ onCdpCommand } = {}) {
  const receivedCommands = [];
  const commandTargets = [];
  const sockets = new Set();
  let wsPort = 0;

  const httpServer = createServer((req, res) => {
    if (req.url === '/json/list') {
      const payload = JSON.stringify([
        {
          id: 'target-devtools',
          type: 'page',
          title: 'DevTools',
          url: 'devtools://devtools/bundled/inspector.html',
          webSocketDebuggerUrl: `ws://127.0.0.1:${wsPort}/devtools/page/target-devtools`
        },
        {
          id: 'target-vite',
          type: 'page',
          title: 'Vite App',
          url: 'http://localhost:5173/',
          webSocketDebuggerUrl: `ws://127.0.0.1:${wsPort}/devtools/page/target-vite`
        },
        {
          id: 'target-http-fake',
          type: 'page',
          title: 'Antigravity Preview',
          url: 'http://127.0.0.1:3000/c/fake',
          webSocketDebuggerUrl: `ws://127.0.0.1:${wsPort}/devtools/page/target-http-fake`
        },
        {
          id: 'target-hub',
          type: 'page',
          title: 'Antigravity',
          url: 'https://127.0.0.1:41234/c/conv-demo',
          webSocketDebuggerUrl: `ws://127.0.0.1:${wsPort}/devtools/page/target-hub`
        }
      ]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(payload);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  function sendJsonToSocket(socket, obj) {
    if (socket.destroyed) return;
    socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
  }

  httpServer.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = createHash('sha1').update(String(key) + WS_MAGIC_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);

    let buffer = Buffer.alloc(0);
    const fragments = [];

    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const b0 = buffer[0];
        const b1 = buffer[1];
        const fin = Boolean(b0 & 0x80);
        const opcode = b0 & 0x0f;
        const masked = Boolean(b1 & 0x80);
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buffer.length < offset + 2) return;
          payloadLen = buffer.readUInt16BE(offset);
          offset += 2;
        } else if (payloadLen === 127) {
          if (buffer.length < offset + 8) return;
          payloadLen = Number(buffer.readBigUInt64BE(offset));
          offset += 8;
        }

        const maskLen = masked ? 4 : 0;
        if (buffer.length < offset + maskLen + payloadLen) return;

        let maskKey = null;
        if (masked) {
          maskKey = buffer.subarray(offset, offset + 4);
          offset += 4;
        }

        const payload = Buffer.from(buffer.subarray(offset, offset + payloadLen));
        buffer = buffer.subarray(offset + payloadLen);

        if (masked && maskKey) {
          for (let i = 0; i < payload.length; i++) {
            payload[i] ^= maskKey[i % 4];
          }
        }

        if (opcode === 0x8) {
          socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
          socket.end();
          return;
        }
        if (opcode === 0x9) {
          socket.write(encodeWsFrame(0xa, payload));
          continue;
        }
        if (opcode === 0x1 || opcode === 0x0) {
          fragments.push(payload);
          if (!fin) continue;
          const text = Buffer.concat(fragments).toString('utf8');
          fragments.length = 0;

          let msg;
          try {
            msg = JSON.parse(text);
          } catch {
            continue;
          }
          receivedCommands.push(msg);
          commandTargets.push({ targetPath: req.url || '', ...msg });
          const customResult = typeof onCdpCommand === 'function' ? onCdpCommand(msg, socket) : undefined;
          let result = customResult;
          if (result === undefined) {
            if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
              result = { identifier: 'tg-script-1' };
            } else if (msg.method === 'Runtime.evaluate' && msg.params?.returnByValue) {
              result = { result: { type: 'boolean', value: true } };
            } else {
              result = {};
            }
          }
          sendJsonToSocket(socket, { id: msg.id, result });
        }
      }
    });

    socket.on('close', () => {
      sockets.delete(socket);
    });
    socket.on('error', () => {
      sockets.delete(socket);
    });
  });

  return {
    receivedCommands,
    commandTargets,
    async start() {
      await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
      wsPort = httpServer.address().port;
      return wsPort;
    },
    emitBindingCall(name, payloadObj) {
      const eventMsg = {
        method: 'Runtime.bindingCalled',
        params: {
          name,
          payload: typeof payloadObj === 'string' ? payloadObj : JSON.stringify(payloadObj)
        }
      };
      for (const s of sockets) {
        sendJsonToSocket(s, eventMsg);
      }
    },
    async close() {
      for (const s of sockets) {
        try { s.destroy(); } catch {}
      }
      sockets.clear();
      await new Promise((resolve) => httpServer.close(() => resolve()));
    }
  };
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('等待条件超时');
}

function createMinimalMockDom({ pathname = '/c/conv-42', title = 'Antigravity', workspaceUri = 'file:///D:/Demo%20Workspace', sshRemote = null } = {}) {
  class MockNode {
    constructor(tagName) {
      this.tagName = String(tagName || '').toUpperCase();
      this.nodeType = 1;
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this.style = {};
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.type = '';
      this.placeholder = '';
      this.title = '';
      this.scrollHeight = 100;
      this.scrollTop = 100;
      this.clientHeight = 100;
      this._textContent = '';
    }
    get className() {
      return this.attributes.get('class') || '';
    }
    set className(v) {
      this.attributes.set('class', String(v || ''));
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.children = [];
      this._textContent = String(v ?? '');
    }
    get firstChild() {
      return this.children[0] || null;
    }
    get firstElementChild() {
      return this.children[0] || null;
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    appendChild(child) {
      if (child.tagName === '#FRAGMENT') {
        const moved = [...child.children];
        child.children = [];
        for (const c of moved) this.appendChild(c);
        return child;
      }
      if (child.parentNode) child.remove();
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    }
    remove() {
      if (this.parentNode) {
        this.parentNode.removeChild(this);
      }
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    matchesSelector(sel) {
      const s = sel.trim();
      const tagAttr = s.match(/^([a-zA-Z0-9_-]*)\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/);
      if (tagAttr) {
        const [, tag, attr, val] = tagAttr;
        if (tag && this.tagName !== tag.toUpperCase()) return false;
        return this.getAttribute(attr) === val;
      }
      return false;
    }
    querySelectorAll(selector) {
      const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
      const found = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (parts.some((p) => c.matchesSelector(p))) {
            found.push(c);
          }
          walk(c);
        }
      };
      walk(this);
      return found;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const head = new MockNode('head');
  const body = new MockNode('body');
  const documentElement = new MockNode('html');
  documentElement.appendChild(head);
  documentElement.appendChild(body);

  const rootEl = new MockNode('div');
  rootEl.setAttribute('id', 'root');
  const overviewPanel = new MockNode('div');
  overviewPanel.setAttribute('data-testid', 'overview-panel');
  const otherPluginSection = new MockNode('section');
  otherPluginSection.setAttribute('data-existing-sibling', 'keep-me');
  otherPluginSection.textContent = '其他区块';
  overviewPanel.appendChild(otherPluginSection);
  rootEl.appendChild(overviewPanel);
  body.appendChild(rootEl);

  const convId = pathname.replace(/^\/c\//, '');
  const mockStore = {
    getState() {
      return {
        trajectorySummaries: {
          summaries: {
            [convId]: {
              trajectoryMetadata: {
                workspaces: workspaceUri ? [{ workspaceFolderAbsoluteUri: workspaceUri }] : []
              }
            }
          }
        }
      };
    }
  };
  rootEl.__reactFiber$test = {
    memoizedProps: { store: mockStore },
    child: null,
    sibling: null,
    return: null
  };

  const storage = new Map();
  const winListeners = new Map();
  const origPushState = () => 'orig-push';
  const origReplaceState = () => 'orig-replace';

  const documentObj = {
    title,
    head,
    body,
    documentElement,
    createElement: (tag) => new MockNode(tag),
    createDocumentFragment: () => new MockNode('#FRAGMENT'),
    getElementById: (id) => (id === 'root' ? rootEl : null),
    querySelector: (sel) => documentElement.querySelector(sel),
    querySelectorAll: (sel) => documentElement.querySelectorAll(sel)
  };

  const historyObj = {
    pushState: origPushState,
    replaceState: origReplaceState
  };

  const windowObj = {
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      winListeners.get(type)?.delete(fn);
    }
  };

  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
  }

  return {
    documentObj,
    windowObj,
    historyObj,
    origPushState,
    origReplaceState,
    overviewPanel,
    otherPluginSection,
    head,
    body,
    storage,
    locationObj: { pathname },
    localStorageObj: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); }
    },
    MutationObserver: MockMutationObserver,
    sshRemote
  };
}

test('control-server: Bearer Token 常量时间 fail-closed 鉴权、请求体上限与 URL/配置安全打开', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-ctrl-auth-'));
  const wsDir = mkdtempSync(join(tmpdir(), 'tg-ctrl-ws-'));
  const openedUrls = [];
  const openedFiles = [];
  let stopCalled = false;
  let busy = true;

  const mockSupervisor = {
    listAllRunning: () => (busy ? [{ name: 'web', status: 'running' }] : []),
    hasRunningServers: () => busy,
    listWorkspace: async () => ({ workspaceRoot: wsDir, workspaceKey: 'k1', servers: [], detected: [], otherRunning: [] }),
    stopServer: async () => ({ stopped: false, server: null })
  };

  const token = randomBytes(24).toString('hex');
  const ctrl = createControlServer({
    token,
    version: '0.5.0-test',
    dataDir: dir,
    supervisor: mockSupervisor,
    openUrlFn: async (u) => { openedUrls.push(u); },
    openFileFn: async (p) => { openedFiles.push(p); },
    onRequestStop: async () => { stopCalled = true; },
    onReloadSettings: async () => true
  });

  const started = await ctrl.start(0);
  const baseUrl = `http://127.0.0.1:${started.port}`;

  try {
    // 1. 鉴权 fail-closed 校验
    for (const badAuth of [undefined, '', 'Bearer', 'Bearer ', 'Bearer wrong', `Bearer ${'0'.repeat(48)}`, `Basic ${token}`]) {
      const headers = badAuth === undefined ? {} : { Authorization: badAuth };
      const res = await fetch(`${baseUrl}/health`, { headers });
      assert.equal(res.status, 401);
      const body = await res.json();
      assert.equal(body.code, 'UNAUTHORIZED');
    }

    const authHeaders = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    };

    // 2. 合法 /health
    const healthRes = await fetch(`${baseUrl}/health`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.id, 'tiangong-bridge');
    assert.equal(health.version, '0.5.0-test');
    assert.equal(health.pid, process.pid);
    assert.equal(health.runningCount, 1);
    assert.equal(health.settingsEnabled, true);
    assert.equal(typeof health.cdp.connected, 'boolean');

    // 3. 请求体 > 512KB 拦截
    const bigPayload = JSON.stringify({ pad: 'a'.repeat(530 * 1024) });
    const bigRes = await fetch(`${baseUrl}/servers/all`, {
      method: 'POST',
      headers: authHeaders,
      body: bigPayload
    });
    assert.equal(bigRes.status, 413);
    const bigBody = await bigRes.json();
    assert.equal(bigBody.code, 'PAYLOAD_TOO_LARGE');

    // 4. /servers/open-url 严防非法协议/外域/凭据/控制字符
    for (const badUrl of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://example.com:8080',
      'http://user:pass@localhost:3000',
      'http://localhost:3000\ncalc',
      ''
    ]) {
      const r = await fetch(`${baseUrl}/servers/open-url`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ url: badUrl })
      });
      assert.equal(r.status, 400, `应拦截非法 URL: ${badUrl}`);
      const j = await r.json();
      assert.equal(j.code, 'INVALID_URL');
    }

    for (const goodUrl of ['http://localhost:5173', 'https://127.0.0.1:8443/app', 'http://[::1]:3000']) {
      const r = await fetch(`${baseUrl}/servers/open-url`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ url: goodUrl })
      });
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.equal(j.opened, true);
      assert.equal(j.url, goodUrl);
    }
    assert.deepEqual(openedUrls, ['http://localhost:5173', 'https://127.0.0.1:8443/app', 'http://[::1]:3000']);

    // 5. /servers/open-config 自动初始化空 launch.json 并调用安全打开器
    const openCfgRes = await fetch(`${baseUrl}/servers/open-config`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ workspaceRoot: wsDir, source: 'launch.json' })
    });
    assert.equal(openCfgRes.status, 200);
    const openCfgBody = await openCfgRes.json();
    assert.equal(openCfgBody.opened, true);
    assert.equal(existsSync(openCfgBody.path), true);
    assert.deepEqual(JSON.parse(readFileSync(openCfgBody.path, 'utf8')), {
      version: '0.0.1',
      configurations: []
    });
    assert.equal(openedFiles.length, 1);

    // 6. /runtime/stop?onlyIfIdle=1 忙碌避让与空闲停机
    const busyStopRes = await fetch(`${baseUrl}/runtime/stop?onlyIfIdle=1`, {
      method: 'POST',
      headers: authHeaders
    });
    assert.equal(busyStopRes.status, 200);
    const busyStop = await busyStopRes.json();
    assert.equal(busyStop.ok, true);
    assert.equal(busyStop.skipped, 'busy');
    assert.equal(busyStop.runningCount, 1);
    assert.equal(stopCalled, false);

    busy = false;
    const idleStopRes = await fetch(`${baseUrl}/runtime/stop?onlyIfIdle=1`, {
      method: 'POST',
      headers: authHeaders
    });
    assert.equal(idleStopRes.status, 200);
    const idleStop = await idleStopRes.json();
    assert.equal(idleStop.ok, true);
    assert.equal(idleStop.stopping, true);
    await waitFor(() => stopCalled);
  } finally {
    await ctrl.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('control-server: 联合真实 supervisor 验证配置增删、404/409 状态码、真实进程启停与日志接口', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-ctrl-sup-data-'));
  const wsDir = mkdtempSync(join(tmpdir(), 'tg-ctrl-sup-ws-'));
  const miniScript = join(wsDir, 'mini-srv.mjs');
  writeFileSync(
    miniScript,
    [
      "import { createServer } from 'node:http';",
      "const port = Number(process.env.PORT || process.argv[2] || 0);",
      "const s = createServer((req, res) => { res.end('ok'); });",
      "s.listen(port, '127.0.0.1', () => {",
      "  const p = s.address().port;",
      "  console.log(`Ready at http://localhost:${p}`);",
      '});'
    ].join('\n'),
    'utf8'
  );

  // 预先占用一个端口测试 409 PORT_IN_USE
  const blocker = createNetServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const blockedPort = blocker.address().port;

  const supervisor = createServerSupervisor({ dataDir, graceMs: 1000 });
  const token = randomBytes(24).toString('hex');
  const ctrl = createControlServer({
    token,
    dataDir,
    supervisor,
    cdpActions: {
      configureLaunchers: () => ({ updated: [], patchedCount: 0 }),
      restoreLaunchers: () => ({ restored: [] }),
      manualLaunchCommand: () => '"Antigravity.exe" --remote-debugging-port=0'
    }
  });
  const started = await ctrl.start(0);
  const baseUrl = `http://127.0.0.1:${started.port}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  };

  try {
    // 1. 404 SERVER_NOT_FOUND
    const notFoundRes = await fetch(`${baseUrl}/servers/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceRoot: wsDir, name: 'missing-srv' })
    });
    assert.equal(notFoundRes.status, 404);
    assert.equal((await notFoundRes.json()).code, 'SERVER_NOT_FOUND');

    // 2. 配置占用端口且 autoPort: false → 409 PORT_IN_USE
    const cfgBlocked = await fetch(`${baseUrl}/servers/configure`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workspaceRoot: wsDir,
        action: 'upsert',
        target: 'launch.json',
        config: {
          name: 'blocked',
          runtimeExecutable: process.execPath,
          runtimeArgs: ['mini-srv.mjs'],
          port: blockedPort,
          autoPort: false
        }
      })
    });
    assert.equal(cfgBlocked.status, 200);
    const conflictRes = await fetch(`${baseUrl}/servers/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceRoot: wsDir, name: 'blocked' })
    });
    assert.equal(conflictRes.status, 409);
    assert.equal((await conflictRes.json()).code, 'PORT_IN_USE');

    // 3. 配置并启动真实服务 + 查日志 + 清空日志 + 停止 + 删除
    const cfgOk = await fetch(`${baseUrl}/servers/configure`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        workspaceRoot: wsDir,
        action: 'upsert',
        target: 'launch.json',
        config: {
          name: 'web',
          runtimeExecutable: process.execPath,
          runtimeArgs: ['mini-srv.mjs', '0'],
          autoPort: true
        }
      })
    });
    assert.equal(cfgOk.status, 200);

    const startRes = await fetch(`${baseUrl}/servers/start`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceRoot: wsDir, name: 'web', waitForReady: true, timeoutSec: 10 })
    });
    assert.equal(startRes.status, 200);
    const startedData = await startRes.json();
    assert.equal(startedData.ready, true);
    assert.equal(startedData.server.status, 'running');
    assert.match(startedData.url, /^http:\/\/localhost:\d+$/);

    const allRes = await fetch(`${baseUrl}/servers/all`, { method: 'POST', headers, body: '{}' });
    assert.equal(allRes.status, 200);
    const allData = await allRes.json();
    assert.equal(allData.running.some((s) => s.name === 'web' && s.status === 'running'), true);

    const logsRes = await fetch(`${baseUrl}/servers/logs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceRoot: wsDir, name: 'web', tail: 20 })
    });
    assert.equal(logsRes.status, 200);
    const logsData = await logsRes.json();
    assert.ok(logsData.lines.some((l) => l.text.includes('Ready at http://localhost:')));

    const clrRes = await fetch(`${baseUrl}/servers/clear-logs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceRoot: wsDir, name: 'web' })
    });
    assert.equal(clrRes.status, 200);
    assert.equal((await clrRes.json()).cleared, true);

    const cdpCmdRes = await fetch(`${baseUrl}/cdp/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'getManualCommand' })
    });
    assert.equal(cdpCmdRes.status, 200);
    const cdpCmd = await cdpCmdRes.json();
    assert.equal(cdpCmd.ok, true);
    assert.match(cdpCmd.command, /--remote-debugging-port=0/);

    // 删除运行中的配置时自动先停止再删除
    const delRes = await fetch(`${baseUrl}/servers/configure`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceRoot: wsDir, action: 'delete', name: 'web' })
    });
    assert.equal(delRes.status, 200);
    const delBody = await delRes.json();
    assert.equal(delBody.saved, true);
    assert.equal(delBody.deleted, true);
    assert.equal(supervisor.hasRunningServers(), false);
  } finally {
    await supervisor.stopAll();
    await ctrl.close();
    await new Promise((resolve) => blocker.close(() => resolve()));
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('control-server: openConfig 拦截指向工作区外部的符号链接，且 relaunchWithCdp 失败返回中文 error 与 manualCommand', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-ctrl-sec-data-'));
  const wsDir = mkdtempSync(join(tmpdir(), 'tg-ctrl-sec-ws-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'tg-ctrl-sec-out-'));
  const openedFiles = [];
  const token = randomBytes(24).toString('hex');

  symlinkSync(outsideDir, join(wsDir, '.claude'), process.platform === 'win32' ? 'junction' : 'dir');

  const ctrl = createControlServer({
    token,
    dataDir,
    supervisor: {
      listAllRunning: () => [],
      hasRunningServers: () => false
    },
    openFileFn: async (p) => { openedFiles.push(p); },
    cdpActions: {
      configureLaunchers: () => ({ updated: [], patchedCount: 0 }),
      restoreLaunchers: () => ({ restored: [] }),
      manualLaunchCommand: () => '"Antigravity.exe" --remote-debugging-port=0',
      scheduleRelaunchWithDebugPort: async () => ({
        scheduled: true,
        target: 'Antigravity.exe',
        launchMethod: 'shortcut',
        reason: 'scheduled'
      }),
      verifyRelaunchStarted: async () => ({
        ok: false,
        blocked: true,
        reason: 'ack-timeout-blocked-24h'
      })
    }
  });
  const started = await ctrl.start(0);
  const baseUrl = `http://127.0.0.1:${started.port}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  };

  try {
    const openRes = await fetch(`${baseUrl}/servers/open-config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ workspaceRoot: wsDir, source: 'launch.json' })
    });
    assert.equal(openRes.status, 400);
    const openBody = await openRes.json();
    assert.equal(openBody.code, 'INVALID_PATH');
    assert.equal(existsSync(join(outsideDir, 'launch.json')), false);
    assert.equal(openedFiles.length, 0);

    const relaunchRes = await fetch(`${baseUrl}/cdp/action`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ action: 'relaunchWithCdp' })
    });
    assert.equal(relaunchRes.status, 200);
    const relaunchBody = await relaunchRes.json();
    assert.equal(relaunchBody.ok, false);
    assert.equal(relaunchBody.scheduled, true);
    assert.equal(relaunchBody.verified?.blocked, true);
    assert.equal(typeof relaunchBody.error, 'string');
    assert.ok(relaunchBody.error.length > 0, 'relaunchWithCdp 失败时应返回非空中文 error');
    assert.match(relaunchBody.manualCommand, /--remote-debugging-port=0/);
  } finally {
    await ctrl.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('cdp-bridge: 模拟 CDP 服务发现 Hub 页面、绑定 __tiangongHost、零污染注入、双向 RPC 与主动事件推送', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-cdp-bridge-data-'));
  const wsDir = mkdtempSync(join(tmpdir(), 'tg-cdp-bridge-ws-'));
  const portFile = join(dataDir, 'DevToolsActivePort');
  const mockCdp = createMockCdpServer();
  const cdpPort = await mockCdp.start();
  writeFileSync(portFile, `${cdpPort}\n/devtools/browser/mock\n`, 'utf8');

  const openedUrls = [];
  const supervisor = createServerSupervisor({ dataDir });
  const bridge = createCdpBridge({
    dataDir,
    version: '0.5.0-test',
    supervisor,
    portFile,
    pollIntervalMs: 120,
    openUrlFn: async (u) => { openedUrls.push(u); },
    recordDebugPortReadyFn: () => {},
    maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] })
  });

  try {
    bridge.start();
    await waitFor(() => bridge.getStatus().attachedWindows === 1);

    const status = bridge.getStatus();
    assert.equal(status.connected, true);
    assert.equal(status.everConnected, true);
    assert.equal(status.attachedWindows, 1);

    // 校验下发的 CDP 命令：仅 target-hub 收到 Runtime.addBinding，普通 http:// 目标绝不挂载
    const addBindingTargets = mockCdp.commandTargets.filter(
      (c) => c.method === 'Runtime.addBinding' && c.params?.name === '__tiangongHost'
    );
    assert.equal(addBindingTargets.length, 1, '仅应向 1 个 Hub 目标下发 Runtime.addBinding');
    assert.equal(addBindingTargets[0].targetPath, '/devtools/page/target-hub');

    const probeCmd = mockCdp.receivedCommands.find(
      (c) => c.method === 'Runtime.evaluate' && c.params?.returnByValue === true
    );
    assert.ok(probeCmd, '应先下发 HUB_PROBE_EXPRESSION 探测');
    const httpProbeResult = vm.runInNewContext(probeCmd.params.expression, {
      location: { protocol: 'http:', pathname: '/c/conv-demo' },
      navigator: { userAgent: 'Antigravity/2.0' },
      document: { title: 'Antigravity', querySelector: () => null }
    });
    assert.equal(httpProbeResult, false, 'http: 协议即使含 Antigravity UA 也不应通过 Hub 探测');
    const httpsProbeResult = vm.runInNewContext(probeCmd.params.expression, {
      location: { protocol: 'https:', pathname: '/c/conv-demo' },
      navigator: { userAgent: 'Antigravity/2.0' },
      document: { title: 'Antigravity', querySelector: () => null }
    });
    assert.equal(httpsProbeResult, true, 'https: 协议且符合 Hub 特征应通过探测');

    const addBindingCmd = addBindingTargets[0];
    assert.ok(addBindingCmd, '应下发 Runtime.addBinding("__tiangongHost")');

    const newDocCmd = mockCdp.receivedCommands.find(
      (c) => c.method === 'Page.addScriptToEvaluateOnNewDocument'
    );
    assert.ok(newDocCmd, '应下发 Page.addScriptToEvaluateOnNewDocument');
    const injectedSource = String(newDocCmd.params?.source || '');
    assert.ok(injectedSource.includes('data-tiangong-root'), '注入脚本应包含 data-tiangong-root');
    assert.ok(injectedSource.includes('"0.5.0-test"'), '注入脚本应包含注入后的版本号');
    assert.equal(injectedSource.includes('agy-powertools'), false, '注入脚本严禁包含 agy-powertools 符号');
    assert.equal(injectedSource.includes('/main.js'), false, '注入脚本严禁包含 /main.js 抓取逻辑');

    // 模拟前端通过 __tiangongHost 发起 servers.ping 与 servers.configure / servers.list / servers.openUrl RPC
    mockCdp.emitBindingCall('__tiangongHost', {
      id: 'rpc-ping-1',
      method: 'servers.ping',
      params: {}
    });

    const pingEval = await waitFor(() => mockCdp.receivedCommands.find(
      (c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('"rpc-ping-1"')
    ));
    assert.ok(pingEval.params.expression.includes('globalThis.__tiangongReceive?.'));
    assert.ok(pingEval.params.expression.includes('"ok":true'));
    assert.ok(pingEval.params.expression.includes('"version":"0.5.0-test"'));

    mockCdp.emitBindingCall('__tiangongHost', {
      id: 'rpc-bad-params',
      method: 'servers.ping',
      params: ['invalid-array']
    });
    const badParamsEval = await waitFor(() => mockCdp.receivedCommands.find(
      (c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('"rpc-bad-params"')
    ));
    assert.ok(badParamsEval.params.expression.includes('"INVALID_PARAMS"'));

    mockCdp.emitBindingCall('__tiangongHost', {
      id: 'rpc-open-1',
      method: 'servers.openUrl',
      params: { url: 'http://localhost:5173' }
    });
    await waitFor(() => mockCdp.receivedCommands.find(
      (c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('"rpc-open-1"')
    ));
    assert.deepEqual(openedUrls, ['http://localhost:5173']);

    // 主动推送 server-state 事件
    await bridge.broadcastEvent('server-state', {
      workspaceRoot: wsDir,
      name: 'web',
      server: { name: 'web', status: 'running' }
    });
    const pushedEvent = await waitFor(() => mockCdp.receivedCommands.find(
      (c) => c.method === 'Runtime.evaluate' &&
        String(c.params?.expression || '').includes('"event":"server-state"') &&
        String(c.params?.expression || '').includes('"name":"web"')
    ));
    assert.ok(pushedEvent);

    // 关闭挂载开关后应移除新文档脚本并调用 dispose()
    await bridge.syncMountState(false);
    assert.equal(bridge.getStatus().attachedWindows, 0);
    assert.ok(
      mockCdp.receivedCommands.some((c) => c.method === 'Page.removeScriptToEvaluateOnNewDocument'),
      '卸载时应移除 addScriptToEvaluateOnNewDocument'
    );
    assert.ok(
      mockCdp.receivedCommands.some(
        (c) => c.method === 'Runtime.evaluate' && String(c.params?.expression || '').includes('__tiangongNative?.dispose?.()')
      ),
      '卸载时应调用 __tiangongNative.dispose()'
    );
  } finally {
    await bridge.stop();
    await supervisor.stopAll();
    await mockCdp.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('cdp-bridge: 安装宽限期（install-grace-period）不锁死自动激活，过期后重试一次再停止', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-cdp-grace-data-'));
  const supervisor = createServerSupervisor({ dataDir });
  let activateCalls = 0;

  const bridge = createCdpBridge({
    dataDir,
    supervisor,
    portFile: join(dataDir, 'no-port-file'),
    pollIntervalMs: 50,
    activateRetryDelayMs: 20,
    maybeActivateCdpFn: async () => {
      activateCalls += 1;
      if (activateCalls === 1) {
        return { action: 'cooldown', reason: 'install-grace-period', patched: [] };
      }
      return { action: 'prompted', reason: 'prompt-dismissed', patched: [] };
    }
  });

  try {
    bridge.start();
    await waitFor(() => activateCalls >= 2);
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(activateCalls, 2, '宽限期过后应仅再触发一次自动激活，不应第 3 次调用');
  } finally {
    await bridge.stop();
    await supervisor.stopAll();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('overview-client.js: 语法、零 innerHTML、全 .tg-srv- 类名隔离门禁与沙箱 DOM 挂载/dispose 清理', async () => {
  const clientPath = new URL('../src/sidecar/overview-client.js', import.meta.url);
  const rawBuf = readFileSync(clientPath);
  // 无 UTF-8 BOM
  assert.equal(rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf, false, 'overview-client.js 不应含 UTF-8 BOM');

  const src = rawBuf.toString('utf8');
  // 1. 合法 JS 语法
  assert.doesNotThrow(() => new vm.Script(src));
  assert.doesNotThrow(() => new vm.Script(buildInjectionScript('0.5.0-gate')));

  // 2. 零 innerHTML / outerHTML / insertAdjacentHTML / 零外部符号 / 零 /main.js 抓取 / 无 emoji
  assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(src), false, '禁止出现 innerHTML/outerHTML/insertAdjacentHTML');
  assert.equal(src.includes('agy-powertools'), false, '禁止包含 agy-powertools 符号');
  assert.equal(src.includes('/main.js'), false, '禁止包含 /main.js 抓取');
  assert.equal(/\p{Extended_Pictographic}/u.test(src), false, '禁止包含 emoji');

  // 3. 全部 CSS 类名均以 .tg-srv- 开头
  const styleMatch = src.match(/const STYLE_CSS = `([\s\S]*?)`;/);
  assert.ok(styleMatch, '应定义 STYLE_CSS 模板字符串');
  const cssText = styleMatch[1];
  const classTokens = cssText.match(/\.[a-zA-Z_-][a-zA-Z0-9_-]*/g) || [];
  assert.ok(classTokens.length > 10, '应包含样式类名定义');
  for (const cls of classTokens) {
    assert.ok(cls.startsWith('.tg-srv-'), `样式类名必须以 .tg-srv- 开头，发现非法类名：${cls}`);
  }

  // 4. 在轻量 Mock DOM 沙箱中验证挂载、Redux Fiber 工作区提取、不动兄弟节点、以及 dispose() 完整清理
  const dom = createMinimalMockDom({
    pathname: '/c/conv-42',
    title: 'Antigravity',
    workspaceUri: 'file:///D:/Demo%20Workspace'
  });
  const hostCalls = [];
  const sandbox = {
    document: dom.documentObj,
    window: dom.windowObj,
    location: dom.locationObj,
    history: dom.historyObj,
    localStorage: dom.localStorageObj,
    MutationObserver: dom.MutationObserver,
    navigator: {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    __tiangongHost: (raw) => {
      hostCalls.push(JSON.parse(raw));
    }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(buildInjectionScript('0.5.0-sandbox'), sandbox);

  assert.equal(sandbox.__tiangongNative.active, true);
  assert.equal(sandbox.__tiangongNative.version, '0.5.0-sandbox');

  // 挂载到 overview-panel 末尾，且不动原有兄弟节点
  assert.equal(dom.overviewPanel.children.length, 2);
  assert.equal(dom.overviewPanel.children[0], dom.otherPluginSection);
  const mountedSec = dom.overviewPanel.children[1];
  assert.equal(mountedSec.getAttribute('data-tiangong-root'), 'dev-servers');
  assert.equal(mountedSec.getAttribute('data-testid'), 'tg-dev-servers-panel');
  assert.equal(dom.head.querySelectorAll('style[data-tiangong-style="dev-servers"]').length, 1);

  // 自动提取工作区路径并触发 servers.list RPC
  const listCall = hostCalls.find((c) => c.method === 'servers.list');
  assert.ok(listCall, '应自动发起 servers.list RPC');
  assert.equal(listCall.params.workspaceRoot, 'D:/Demo Workspace');

  // 模拟返回服务列表、展开日志并连续推送含同 seq 的 \r 覆盖日志，验证不重复且按最终文本更新
  sandbox.__tiangongReceive({
    type: 'response',
    id: listCall.id,
    ok: true,
    result: {
      workspaceRoot: 'D:/Demo Workspace',
      servers: [
        {
          name: 'web',
          source: 'launch.json',
          status: 'running',
          actualPort: 5173,
          url: 'http://localhost:5173',
          config: { name: 'web', runtimeExecutable: 'pnpm', runtimeArgs: ['run', 'dev'] }
        }
      ],
      detected: [],
      otherRunning: []
    }
  });

  const findButtonsByText = (root, text) => {
    const res = [];
    const walk = (n) => {
      if (n.tagName === 'BUTTON' && n.textContent === text) res.push(n);
      for (const c of n.children || []) walk(c);
    };
    walk(root);
    return res;
  };
  const logButtons = await waitFor(() => {
    const btns = findButtonsByText(mountedSec, '日志');
    return btns.length === 1 ? btns : null;
  });
  assert.equal(logButtons.length, 1);
  for (const fn of logButtons[0].listeners.get('click') || []) fn();

  const logsCall = await waitFor(() => hostCalls.find((c) => c.method === 'servers.logs'));
  sandbox.__tiangongReceive({
    type: 'response',
    id: logsCall.id,
    ok: true,
    result: {
      status: 'running',
      actualPort: 5173,
      url: 'http://localhost:5173',
      nextSeq: 1,
      totalBuffered: 0,
      lines: []
    }
  });
  await new Promise((r) => setTimeout(r, 10));

  sandbox.__tiangongReceive({
    type: 'event',
    event: 'server-logs',
    payload: {
      workspaceRoot: 'D:/Demo Workspace',
      name: 'web',
      nextSeq: 2,
      lines: [
        { seq: 1, stream: 'stdout', text: '10%' },
        { seq: 1, stream: 'stdout', text: '50%' }
      ]
    }
  });
  sandbox.__tiangongReceive({
    type: 'event',
    event: 'server-logs',
    payload: {
      workspaceRoot: 'D:/Demo Workspace',
      name: 'web',
      nextSeq: 3,
      lines: [
        { seq: 1, stream: 'stdout', text: '100%' },
        { seq: 2, stream: 'stdout', text: 'done' }
      ]
    }
  });
  const inlineBox = mountedSec.querySelector('[data-tg-log-viewport="inline"]');
  assert.ok(inlineBox, '应渲染内联日志视口');
  assert.deepEqual(
    inlineBox.children.map((c) => c.textContent),
    ['100%', 'done']
  );

  // 打开编辑/添加弹窗后切换会话路由触发 syncContextAndRefresh，验证旧弹窗节点被彻底清理移除
  const addButtons = findButtonsByText(mountedSec, '+ 添加');
  assert.equal(addButtons.length, 1);
  for (const fn of addButtons[0].listeners.get('click') || []) fn();
  assert.equal(dom.body.querySelectorAll('[data-tiangong-root="dev-servers-modal"]').length, 1);

  dom.locationObj.pathname = '/c/conv-other';
  sandbox.__tiangongNative.refresh();
  assert.equal(dom.body.querySelectorAll('[data-tiangong-root="dev-servers-modal"]').length, 0);

  // 调用 dispose() 后应彻底移除挂载节点、样式标签、恢复 history 并保留原有兄弟节点
  sandbox.__tiangongNative.dispose();
  assert.equal(sandbox.__tiangongNative.active, false);
  assert.equal(dom.overviewPanel.children.length, 1);
  assert.equal(dom.overviewPanel.children[0], dom.otherPluginSection);
  assert.equal(dom.head.querySelectorAll('style[data-tiangong-style="dev-servers"]').length, 0);
  assert.equal(dom.historyObj.pushState, dom.origPushState);
  assert.equal(dom.historyObj.replaceState, dom.origReplaceState);
  assert.equal(sandbox.__tiangongReceive, undefined);

  // 5. 验证 SSH 远端窗口只读提示态（不发起本机 servers.list）
  const sshDom = createMinimalMockDom({
    pathname: '/c/conv-ssh',
    title: 'my-repo (SSH: dev-box)',
    workspaceUri: 'vscode-remote://ssh-remote+dev-box/home/dev/repo'
  });
  const sshCalls = [];
  const sshSandbox = {
    document: sshDom.documentObj,
    window: sshDom.windowObj,
    location: sshDom.locationObj,
    history: sshDom.historyObj,
    localStorage: sshDom.localStorageObj,
    MutationObserver: sshDom.MutationObserver,
    navigator: {},
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    __tiangongHost: (raw) => { sshCalls.push(JSON.parse(raw)); }
  };
  sshSandbox.globalThis = sshSandbox;
  vm.createContext(sshSandbox);
  vm.runInContext(buildInjectionScript('0.5.0-ssh'), sshSandbox);

  assert.equal(sshSandbox.__tiangongNative.getState().isSshRemote, true);
  assert.equal(sshCalls.some((c) => c.method === 'servers.list'), false, 'SSH 远端窗口不应触发本机 servers.list');
  assert.ok(sshDom.overviewPanel.children[1].textContent.includes('SSH'));
  sshSandbox.__tiangongNative.dispose();
});

test('sidecars/native-bridge 清单合规与 main.mjs 编程式启停、runtime 登记及 settings 重载联动', async () => {
  // 1. 校验 sidecar.json 无 BOM 且符合规范
  const manifestPath = new URL('../sidecars/native-bridge/sidecar.json', import.meta.url);
  const manifestBuf = readFileSync(manifestPath);
  assert.equal(
    manifestBuf[0] === 0xef && manifestBuf[1] === 0xbb && manifestBuf[2] === 0xbf,
    false,
    'sidecar.json 不应包含 UTF-8 BOM'
  );
  const manifest = JSON.parse(manifestBuf.toString('utf8'));
  assert.equal(manifest.command, 'node');
  assert.deepEqual(manifest.args, ['main.mjs']);
  assert.equal(manifest.env.NODE_USE_ENV_PROXY, '0');
  assert.equal(manifest.restart_policy, 'always');
  assert.equal(manifest.has_web_ui, false);
  assert.equal(manifest.agent_permissions.allows_user_interactions, false);

  const entryPath = new URL('../sidecars/native-bridge/main.mjs', import.meta.url);
  assert.equal(readFileSync(entryPath, 'utf8').trim(), "import '../../dist/sidecar.mjs';");

  // 2. 启动 startSidecar 并通过真实 sidecar-client.mjs 通信验证闭环
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-sidecar-main-'));
  let handle = null;
  try {
    handle = await startSidecar({
      dataDir,
      version: '0.5.0-main',
      registerSignals: false,
      exitProcess: false,
      settingsPollMs: 5000,
      cdpBridgeOptions: {
        portFile: join(dataDir, 'no-port-file'),
        pollIntervalMs: 5000,
        maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] })
      }
    });

    assert.equal(existsSync(handle.runtimeFile), true);
    const healthRes = await requestSidecar('/health', { dataDir });
    assert.equal(healthRes.ok, true);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.data.id, 'tiangong-bridge');
    assert.equal(healthRes.data.version, '0.5.0-main');
    assert.equal(healthRes.data.settingsEnabled, true);

    // 修改配置关闭 overviewPanelEnabled 并调用 /settings/reload 立即联动
    saveSettings({ modules: { devServers: { overviewPanelEnabled: false } } }, { dataDir });
    const reloadRes = await requestSidecar('/settings/reload', { method: 'POST', dataDir, body: {} });
    assert.equal(reloadRes.ok, true);
    assert.equal(reloadRes.data.settingsEnabled, false);

    const healthAfter = await requestSidecar('/health', { dataDir });
    assert.equal(healthAfter.data.settingsEnabled, false);

    // 并发调用 reloadSettings()（先写 true 立即再写 false）应按串行链收敛到最终状态 false
    saveSettings({ modules: { devServers: { overviewPanelEnabled: true } } }, { dataDir });
    const reloadTruePromise = handle.reloadSettings();
    await Promise.resolve();
    saveSettings({ modules: { devServers: { overviewPanelEnabled: false } } }, { dataDir });
    const reloadFalsePromise = handle.reloadSettings();
    await Promise.all([reloadTruePromise, reloadFalsePromise]);

    const healthConcurrent = await requestSidecar('/health', { dataDir });
    assert.equal(healthConcurrent.data.settingsEnabled, false);

    await handle.shutdown('test-done');
    handle = null;

    assert.equal(existsSync(join(dataDir, 'runtime')), true);
    const afterStop = await requestSidecar('/health', { dataDir });
    assert.equal(afterStop.ok, false);
    assert.equal(afterStop.code, 'SIDECAR_UNAVAILABLE');
  } finally {
    if (handle) {
      await handle.shutdown('finally');
    }
    rmSync(dataDir, { recursive: true, force: true });
  }
});
