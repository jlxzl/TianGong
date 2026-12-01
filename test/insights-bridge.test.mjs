import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getContextLedgerPath } from '../src/core/context-ledger.mjs';
import { getPrefixFingerprintPath } from '../src/core/prefix-fingerprint.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';
import { createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';
import { startSidecar } from '../src/sidecar/main.mjs';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './helpers/protobuf-fixture.mjs';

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

function createMockCdpServer() {
  const receivedCommands = [];
  const sockets = new Set();
  let wsPort = 0;

  const httpServer = createServer((req, res) => {
    if (req.url === '/json/list') {
      const payload = JSON.stringify([
        {
          id: 'target-hub',
          type: 'page',
          title: 'Antigravity',
          url: 'https://127.0.0.1:41234/c/conv-root',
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

          let result = {};
          if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
            result = { identifier: 'tg-script-1' };
          } else if (msg.method === 'Runtime.evaluate' && msg.params?.returnByValue) {
            result = { result: { type: 'boolean', value: true } };
          }
          sendJsonToSocket(socket, { id: msg.id, result });
        }
      }
    });

    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });

  function extractPushedMessages() {
    const out = [];
    const prefix = 'globalThis.__tiangongReceive?.(';
    for (const cmd of receivedCommands) {
      if (cmd.method !== 'Runtime.evaluate') continue;
      const expr = String(cmd.params?.expression || '');
      if (!expr.startsWith(prefix) || !expr.endsWith(')')) continue;
      try {
        out.push(JSON.parse(expr.slice(prefix.length, -1)));
      } catch {
        // ignore
      }
    }
    return out;
  }

  return {
    receivedCommands,
    extractPushedMessages,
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

async function waitFor(predicate, timeoutMs = 4000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('等待条件超时');
}

function seedInsightsFixture(appRoot, wsDir) {
  const now = Date.now();
  mkdirSync(join(appRoot, 'conversations'), { recursive: true });
  mkdirSync(join(wsDir, 'src'), { recursive: true });
  writeFileSync(join(wsDir, 'src', 'demo.mjs'), 'export const value = 42;\n', 'utf8');

  const sumDb = new DatabaseSync(join(appRoot, 'conversation_summaries.db'));
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      step_count INTEGER,
      last_modified_time TEXT,
      workspace_uris TEXT,
      status TEXT,
      source TEXT,
      project_id TEXT,
      agent_name TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER,
      not_fully_idle INTEGER,
      killed INTEGER,
      last_user_input_time TEXT,
      last_user_input_step_index INTEGER,
      group_id TEXT
    );
  `);
  const insertSum = sumDb.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time,
      workspace_uris, status, source, project_id, agent_name,
      parent_conversation_id, nesting_depth, not_fully_idle, killed,
      last_user_input_time, last_user_input_step_index, group_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const wsUri = `file:///${wsDir.replace(/\\/g, '/')}`;
  const modIso = new Date(now).toISOString();
  insertSum.run('conv-root', '洞察集成主会话', 'preview', 2, modIso, wsUri, 'CASCADE_RUN_STATUS_IDLE', '', 'p1', '', '', 0, 0, 0, '', null, '');
  insertSum.run('conv-worker', 'worker 子任务', 'preview', 1, modIso, wsUri, 'CASCADE_RUN_STATUS_RUNNING', '', 'p1', 'worker-a', 'conv-root', 1, 1, 0, '', null, '');
  sumDb.close();

  const rootDb = new DatabaseSync(join(appRoot, 'conversations', 'conv-root.db'));
  rootDb.exec(`
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, has_subtrajectory INTEGER, metadata BLOB);
  `);
  rootDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
    0,
    buildGenMetadataBlob({
      modelName: 'Gemini 4 Neon (XHigh)',
      inputTokens: 15000,
      cacheReadTokens: 35000,
      outputTokens: 1200,
      thinkingTokens: 500,
      answerTokens: 700,
      contextUsedTokens: 50000,
      contextMaxTokens: 1000000,
      ttftMs: 320,
      streamingMs: 600,
      stepIndex: 1
    })
  );
  rootDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(0, 14, 3, 0, buildStepMetadataBlob({ createdMs: now - 3000, completedMs: now - 2900 }));
  rootDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(1, 15, 3, 0, buildStepMetadataBlob({ createdMs: now - 2800, completedMs: now - 1800 }));
  rootDb.close();

  const workerDb = new DatabaseSync(join(appRoot, 'conversations', 'conv-worker.db'));
  workerDb.exec(`
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, has_subtrajectory INTEGER, metadata BLOB);
  `);
  workerDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
    0,
    buildGenMetadataBlob({
      modelName: 'Gemini 4 Hydrogen (XHigh)',
      inputTokens: 4000,
      cacheReadTokens: 12000,
      outputTokens: 600,
      contextUsedTokens: 16000,
      contextMaxTokens: 1000000,
      stepIndex: 0
    })
  );
  workerDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(0, 15, 3, 0, buildStepMetadataBlob({ createdMs: now - 1500, completedMs: now - 500 }));
  workerDb.close();

  const rootLogDir = join(appRoot, 'brain', 'conv-root', '.system_generated', 'logs');
  mkdirSync(rootLogDir, { recursive: true });
  writeFileSync(
    join(rootLogDir, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: new Date(now - 3000).toISOString(), content: '请检查 demo.mjs' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: new Date(now - 2000).toISOString(),
        model: 'gemini-4-neon-xhigh',
        thinking: '读取目标文件并派发 worker',
        content: '已完成检查',
        tool_calls: [{ name: 'swarm', args: { action: 'add', name: 'worker-a', model: 'gemini-4-hydrogen-xhigh' } }]
      })
    ].join('\n') + '\n',
    'utf8'
  );

  const swarmDir = join(appRoot, 'brain', 'conv-root', '.system_generated', 'swarm');
  mkdirSync(swarmDir, { recursive: true });
  writeFileSync(
    join(swarmDir, 'plan.json'),
    JSON.stringify({
      tasks: { 'worker-a': 'Inspect module' },
      threads: [{ id: 't-1', title: '洞察验证组', tasks: ['worker-a'] }]
    }),
    'utf8'
  );
}

test('insights-bridge: 5 个 insights.* RPC 全链路闭环、settings 透传与参数校验', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-ins-bridge-data-'));
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-ins-bridge-app-'));
  const wsDir = mkdtempSync(join(tmpdir(), 'tg-ins-bridge-ws-'));
  const portFile = join(dataDir, 'DevToolsActivePort');
  const mockCdp = createMockCdpServer();
  const cdpPort = await mockCdp.start();
  writeFileSync(portFile, `${cdpPort}\n/devtools/browser/mock\n`, 'utf8');

  seedInsightsFixture(appRoot, wsDir);

  const supervisor = createServerSupervisor({ dataDir });
  const bridge = createCdpBridge({
    dataDir,
    appDataDir: appRoot,
    version: '0.8.0-test',
    supervisor,
    portFile,
    pollIntervalMs: 80,
    skipHubProbe: true,
    recordDebugPortReadyFn: () => {},
    maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] })
  });

  async function invokeRpc(id, method, params = {}) {
    mockCdp.emitBindingCall('__tiangongHost', { id, method, params });
    return waitFor(() => mockCdp.extractPushedMessages().find((m) => m.type === 'response' && m.id === id));
  }

  try {
    bridge.start();
    await waitFor(() => bridge.getStatus().attachedWindows === 1);

    // 1. servers.ping 应透传 modules.insights 配置，且 panel.saveSettings 联动 settings-changed
    const pingRes = await invokeRpc('rpc-ping', 'servers.ping', {});
    assert.equal(pingRes.ok, true);
    assert.deepEqual(pingRes.result.settings.insights, {
      enabled: true,
      sessionTabsEnabled: true,
      resetTabOnConversationChange: true,
      fleetTabVisibility: 'always',
      defaultOverviewRange: '7d',
      defaultTimelineGranularity: 'turn',
      defaultTimelineMode: 'total'
    });

    const saveRes = await invokeRpc('rpc-save', 'panel.saveSettings', {
      patch: {
        modules: {
          insights: {
            fleetTabVisibility: 'when-children',
            defaultOverviewRange: '30d'
          }
        }
      }
    });
    assert.equal(saveRes.ok, true);
    const settingsEvt = await waitFor(() => mockCdp.extractPushedMessages().find(
      (m) => m.type === 'event' && m.event === 'settings-changed' && m.payload?.insights?.fleetTabVisibility === 'when-children'
    ));
    assert.equal(settingsEvt.payload.insights.defaultOverviewRange, '30d');

    // 2. insights.overview（含 forceRefresh 触发前缀指纹与账本增量刷新）
    const ovRes = await invokeRpc('rpc-overview', 'insights.overview', {
      range: '7d',
      forceRefresh: true
    });
    assert.equal(ovRes.ok, true);
    assert.equal(ovRes.result.schemaVersion, 1);
    assert.ok(ovRes.result.kpi.sessionsCount >= 1);
    assert.ok(Array.isArray(ovRes.result.sessions));

    // 3. insights.session
    const sessRes = await invokeRpc('rpc-session', 'insights.session', {
      conversationId: 'conv-root',
      granularity: 'turn',
      forceRefresh: true
    });
    assert.equal(sessRes.ok, true);
    assert.equal(sessRes.result.found, true);
    assert.equal(sessRes.result.meta.conversationId, 'conv-root');
    assert.ok(sessRes.result.steps.length >= 2);

    // 4. insights.stepDetail
    const stepRes = await invokeRpc('rpc-step', 'insights.stepDetail', {
      conversationId: 'conv-root',
      stepIndex: 1,
      includeFull: false
    });
    assert.equal(stepRes.ok, true);
    assert.equal(stepRes.result.found, true);
    assert.equal(stepRes.result.stepIndex, 1);

    // 5. insights.fleet（从子会话锚定也能还原完整编队）
    const fleetRes = await invokeRpc('rpc-fleet', 'insights.fleet', {
      conversationId: 'conv-worker'
    });
    assert.equal(fleetRes.ok, true);
    assert.equal(fleetRes.result.found, true);
    assert.equal(fleetRes.result.rootConversationId, 'conv-root');
    assert.equal(fleetRes.result.hasSwarmPlan, true);
    assert.equal(fleetRes.result.members.length, 2);

    // 6. insights.previewFile（正常读取与越界拦截）
    const previewOk = await invokeRpc('rpc-preview-ok', 'insights.previewFile', {
      conversationId: 'conv-root',
      filePath: 'src/demo.mjs',
      workspaceRoot: wsDir
    });
    assert.equal(previewOk.ok, true);
    assert.equal(previewOk.result.ok, true);
    assert.equal(previewOk.result.kind, 'code');
    assert.match(previewOk.result.content, /export const value = 42/);

    const previewEscape = await invokeRpc('rpc-preview-escape', 'insights.previewFile', {
      conversationId: 'conv-root',
      filePath: '../outside.txt',
      workspaceRoot: wsDir
    });
    assert.equal(previewEscape.ok, true);
    assert.equal(previewEscape.result.ok, false);
    assert.equal(previewEscape.result.code, 'OUT_OF_BOUNDS');

    // 7. 严格参数校验（均应返回 INVALID_PARAMS）
    const badCalls = [
      ['bad-sess', 'insights.session', { conversationId: '   ' }],
      ['bad-step-id', 'insights.stepDetail', { conversationId: '', stepIndex: 0 }],
      ['bad-step-idx-neg', 'insights.stepDetail', { conversationId: 'conv-root', stepIndex: -1 }],
      ['bad-step-idx-str', 'insights.stepDetail', { conversationId: 'conv-root', stepIndex: '1' }],
      ['bad-fleet', 'insights.fleet', {}],
      ['bad-preview-path', 'insights.previewFile', { conversationId: 'conv-root', filePath: '' }]
    ];
    for (const [id, method, params] of badCalls) {
      const badRes = await invokeRpc(id, method, params);
      assert.equal(badRes.ok, false, `${id} 应校验失败`);
      assert.equal(badRes.code, 'INVALID_PARAMS', `${id} 错误码应为 INVALID_PARAMS`);
    }
  } finally {
    await bridge.stop();
    await supervisor.stopAll();
    await mockCdp.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(appRoot, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('sidecar/main: 启动 contextLedgerMonitor 联动刷新前缀指纹、推送 insights-updated 并安全停机', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-ins-main-data-'));
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-ins-main-app-'));
  const wsDir = mkdtempSync(join(tmpdir(), 'tg-ins-main-ws-'));
  const portFile = join(dataDir, 'DevToolsActivePort');
  const mockCdp = createMockCdpServer();
  const cdpPort = await mockCdp.start();
  writeFileSync(portFile, `${cdpPort}\n/devtools/browser/mock\n`, 'utf8');

  seedInsightsFixture(appRoot, wsDir);

  let handle = null;
  let disabledHandle = null;
  const disabledDir = mkdtempSync(join(tmpdir(), 'tg-ins-main-dis-'));

  try {
    handle = await startSidecar({
      dataDir,
      appDataDir: appRoot,
      version: '0.8.0-main',
      registerSignals: false,
      exitProcess: false,
      disableQuotaSampler: true,
      disableCacheMonitor: true,
      settingsPollMs: 5000,
      contextLedgerOptions: {
        initialDelayMs: 250,
        intervalMs: 350
      },
      cdpBridgeOptions: {
        portFile,
        pollIntervalMs: 80,
        skipHubProbe: true,
        recordDebugPortReadyFn: () => {},
        maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] })
      }
    });

    assert.ok(handle.contextLedgerMonitor, 'startSidecar 应暴露 contextLedgerMonitor');
    assert.equal(typeof handle.contextLedgerMonitor.stop, 'function');
    assert.equal(typeof handle.contextLedgerMonitor.triggerNow, 'function');

    await waitFor(() => handle.cdpBridge.getStatus().attachedWindows === 1);
    const findInsightsUpdated = () => mockCdp.extractPushedMessages().find(
      (m) => m.type === 'event' && m.event === 'insights-updated'
    );
    if (!findInsightsUpdated()) {
      await handle.contextLedgerMonitor.triggerNow({ force: true });
    }
    const updatedEvt = await waitFor(findInsightsUpdated);
    assert.equal(updatedEvt.payload.ok, true);
    assert.equal(existsSync(getContextLedgerPath(dataDir)), true, '应生成隔离账本文件');
    assert.equal(existsSync(getPrefixFingerprintPath(dataDir)), true, '更新回调应同步刷新隔离前缀指纹文件');

    await handle.shutdown('test-done');
    handle = null;

    // 禁用开关时不应创建 contextLedgerMonitor
    disabledHandle = await startSidecar({
      dataDir: disabledDir,
      appDataDir: appRoot,
      version: '0.8.0-main',
      registerSignals: false,
      exitProcess: false,
      disableQuotaSampler: true,
      disableCacheMonitor: true,
      disableContextLedger: true,
      settingsPollMs: 5000,
      cdpBridgeOptions: {
        portFile: join(disabledDir, 'no-port'),
        pollIntervalMs: 5000,
        maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] })
      }
    });
    assert.equal(disabledHandle.contextLedgerMonitor, null);
    await disabledHandle.shutdown('disabled-done');
    disabledHandle = null;
  } finally {
    if (handle) await handle.shutdown('finally');
    if (disabledHandle) await disabledHandle.shutdown('finally-disabled');
    await mockCdp.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(appRoot, { recursive: true, force: true });
    rmSync(wsDir, { recursive: true, force: true });
    rmSync(disabledDir, { recursive: true, force: true });
  }
});
