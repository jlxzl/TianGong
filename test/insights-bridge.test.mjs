import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getCacheStatsPath } from '../src/core/cache-monitor.mjs';
import { getContextLedgerPath, queryInsightsOverview } from '../src/core/context-ledger.mjs';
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

test('insights-bridge: 8 个 insights.* RPC 全链路闭环、settings 透传与参数校验', async () => {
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
      defaultOverviewRange: 'cycle',
      defaultTimelineGranularity: 'turn',
      defaultTimelineMode: 'total',
      contextPlacement: 'all',
      overviewAutoSteps: 200,
      defaultDeltaBase: 'turn',
      defaultToolSort: 'size',
      defaultFileSort: 'count',
      contextJumpEnabled: true,
      contextModalShortcut: 'Ctrl+Alt+K',
      accountEmailPrivacy: 'auto',
      numberFormat: 'en',
      reminders: {
        titleBadgeEnabled: true,
        systemNotificationEnabled: false,
        cacheIdleLeadMinutes: 8,
        cooldownSec: 60
      }
    });

    const saveRes = await invokeRpc('rpc-save', 'panel.saveSettings', {
      patch: {
        modules: {
          insights: {
            fleetTabVisibility: 'when-children',
            defaultOverviewRange: '30d',
            contextPlacement: 'sidebar',
            overviewAutoSteps: 0,
            defaultDeltaBase: 'step',
            defaultToolSort: 'count',
            defaultFileSort: 'lines',
            contextJumpEnabled: false,
            contextModalShortcut: 'Alt+Shift+C'
          }
        }
      }
    });
    assert.equal(saveRes.ok, true);
    const settingsEvt = await waitFor(() => mockCdp.extractPushedMessages().find(
      (m) => m.type === 'event' && m.event === 'settings-changed' && m.payload?.insights?.fleetTabVisibility === 'when-children'
    ));
    assert.equal(settingsEvt.payload.insights.defaultOverviewRange, '30d');
    assert.equal(settingsEvt.payload.insights.contextPlacement, 'sidebar');
    assert.equal(settingsEvt.payload.insights.overviewAutoSteps, 0);
    assert.equal(settingsEvt.payload.insights.defaultDeltaBase, 'step');
    assert.equal(settingsEvt.payload.insights.defaultToolSort, 'count');
    assert.equal(settingsEvt.payload.insights.defaultFileSort, 'lines');
    assert.equal(settingsEvt.payload.insights.contextJumpEnabled, false);
    assert.equal(settingsEvt.payload.insights.contextModalShortcut, 'Alt+Shift+C');

    // 验证修改后再次 servers.ping 也返回最新持久化后的 7 项新字段（含 overviewAutoSteps === 0）
    const pingAfterRes = await invokeRpc('rpc-ping-after', 'servers.ping', {});
    assert.equal(pingAfterRes.ok, true);
    assert.equal(pingAfterRes.result.settings.insights.contextPlacement, 'sidebar');
    assert.equal(pingAfterRes.result.settings.insights.overviewAutoSteps, 0);
    assert.equal(pingAfterRes.result.settings.insights.contextJumpEnabled, false);
    assert.equal(pingAfterRes.result.settings.insights.contextModalShortcut, 'Alt+Shift+C');

    // 2. insights.overview（含 forceRefresh 触发前缀指纹与账本增量刷新，以及 startDate/endDate/coverage/pick 透传）
    const ovRes = await invokeRpc('rpc-overview', 'insights.overview', {
      range: '7d',
      forceRefresh: true
    });
    assert.equal(ovRes.ok, true);
    assert.equal(ovRes.result.schemaVersion, 1);
    assert.ok(ovRes.result.kpi.sessionsCount >= 1);
    assert.ok(Array.isArray(ovRes.result.sessions));

    const nowDt = new Date();
    const localDayKey = `${nowDt.getFullYear()}-${String(nowDt.getMonth() + 1).padStart(2, '0')}-${String(nowDt.getDate()).padStart(2, '0')}`;
    const ovFilteredRes = await invokeRpc('rpc-overview-filtered', 'insights.overview', {
      startDate: localDayKey,
      endDate: localDayKey,
      coverage: 'active',
      pick: { field: 'model', value: 'gemini-4-neon-xhigh' }
    });
    assert.equal(ovFilteredRes.ok, true);
    assert.equal(ovFilteredRes.result.startDate, localDayKey);
    assert.equal(ovFilteredRes.result.endDate, localDayKey);
    assert.equal(ovFilteredRes.result.coverage, 'active');
    assert.deepEqual(ovFilteredRes.result.pick, { field: 'model', value: 'gemini-4-neon-xhigh' });
    assert.ok(ovFilteredRes.result.sessions.some((s) => s.conversationId === 'conv-root'));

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

    // 5.5 insights.sessionDelta / insights.sessionHistory / insights.sessionOverviewCard
    const deltaRes = await invokeRpc('rpc-session-delta', 'insights.sessionDelta', {
      conversationId: 'conv-root',
      seq: 1,
      baseMode: 'turn'
    });
    assert.equal(deltaRes.ok, true);
    assert.equal(deltaRes.result.found, true);
    assert.equal(deltaRes.result.conversationId, 'conv-root');
    assert.ok(Array.isArray(deltaRes.result.categoryDiffs));

    const historyDefaultRes = await invokeRpc('rpc-session-history-default', 'insights.sessionHistory', {
      conversationId: 'conv-root'
    });
    assert.equal(historyDefaultRes.ok, true);
    assert.equal(historyDefaultRes.result.found, true);
    assert.equal(historyDefaultRes.result.part, 'steps');
    assert.ok(Array.isArray(historyDefaultRes.result.items));

    for (const part of ['steps', 'events', 'files', 'commands']) {
      const histPartRes = await invokeRpc(`rpc-session-history-${part}`, 'insights.sessionHistory', {
        conversationId: 'conv-root',
        part,
        limit: 10
      });
      assert.equal(histPartRes.ok, true);
      assert.equal(histPartRes.result.found, true);
      assert.equal(histPartRes.result.part, part);
      assert.ok(Array.isArray(histPartRes.result.items));
    }

    const overviewCardRes = await invokeRpc('rpc-session-overview-card', 'insights.sessionOverviewCard', {
      conversationId: 'conv-root'
    });
    assert.equal(overviewCardRes.ok, true);
    assert.equal(overviewCardRes.result.found, true);
    assert.equal(overviewCardRes.result.conversationId, 'conv-root');
    assert.ok(overviewCardRes.result.counts && typeof overviewCardRes.result.counts.tools === 'number');
    assert.equal(typeof overviewCardRes.result.freeTokens, 'number');
    assert.ok(Array.isArray(overviewCardRes.result.segments));
    assert.equal('recentBars' in overviewCardRes.result, false);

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

    // [C1] CDP 侧绝不可信任外部传入的未绑定/越界 workspaceRoot
    const outsideDir = mkdtempSync(join(tmpdir(), 'tg-ins-outside-'));
    try {
      const outsideSecret = join(outsideDir, 'secret.txt');
      writeFileSync(outsideSecret, 'TOP_SECRET', 'utf8');
      const rootAttachDir = join(appRoot, 'brain', 'conv-root', '.user_uploaded');
      mkdirSync(rootAttachDir, { recursive: true });
      writeFileSync(join(rootAttachDir, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

      const forgedBoundRes = await invokeRpc('rpc-preview-forged-bound', 'insights.previewFile', {
        conversationId: 'conv-root',
        filePath: 'secret.txt',
        workspaceRoot: outsideDir
      });
      assert.equal(forgedBoundRes.ok, true);
      assert.equal(forgedBoundRes.result.ok, false);
      assert.equal(forgedBoundRes.result.code, 'OUT_OF_BOUNDS');

      const forgedBoundAbsRes = await invokeRpc('rpc-preview-forged-bound-abs', 'insights.previewFile', {
        conversationId: 'conv-root',
        filePath: outsideSecret,
        workspaceRoot: outsideDir
      });
      assert.equal(forgedBoundAbsRes.ok, true);
      assert.equal(forgedBoundAbsRes.result.ok, false);
      assert.equal(forgedBoundAbsRes.result.code, 'OUT_OF_BOUNDS');

      const forgedUnregRes = await invokeRpc('rpc-preview-forged-unreg', 'insights.previewFile', {
        conversationId: 'unregistered-conv',
        filePath: 'secret.txt',
        workspaceRoot: outsideDir
      });
      assert.equal(forgedUnregRes.ok, true);
      assert.equal(forgedUnregRes.result.ok, false);
      assert.equal(forgedUnregRes.result.code, 'OUT_OF_BOUNDS');

      const forgedUnregAbsRes = await invokeRpc('rpc-preview-forged-unreg-abs', 'insights.previewFile', {
        conversationId: 'unregistered-conv',
        filePath: outsideSecret,
        workspaceRoot: outsideDir
      });
      assert.equal(forgedUnregAbsRes.ok, true);
      assert.equal(forgedUnregAbsRes.result.ok, false);
      assert.equal(forgedUnregAbsRes.result.code, 'OUT_OF_BOUNDS');

      const omittedWsBrainRes = await invokeRpc('rpc-preview-brain-omit-ws', 'insights.previewFile', {
        conversationId: 'conv-root',
        filePath: '.user_uploaded/shot.png'
      });
      assert.equal(omittedWsBrainRes.ok, true);
      assert.equal(omittedWsBrainRes.result.ok, true);
      assert.equal(omittedWsBrainRes.result.kind, 'image');

      const validMissingRes = await invokeRpc('rpc-preview-valid-missing', 'insights.previewFile', {
        conversationId: 'conv-root',
        filePath: 'src/nonexistent.mjs',
        workspaceRoot: wsDir
      });
      assert.equal(validMissingRes.ok, true);
      assert.equal(validMissingRes.result.ok, false);
      assert.equal(validMissingRes.result.code, 'NOT_FOUND');

      // [终审 Critical-1] conversationId='.' 绝不得越权读取整个 brain/ 目录
      const dotConvRes = await invokeRpc('rpc-preview-dot-conv', 'insights.previewFile', {
        conversationId: '.',
        filePath: 'conv-root/.user_uploaded/shot.png'
      });
      assert.equal(dotConvRes.ok, true);
      assert.equal(dotConvRes.result.ok, false);
      assert.equal(dotConvRes.result.code, 'INVALID_PATH');
    } finally {
      rmSync(outsideDir, { recursive: true, force: true });
    }

    // 7. 严格参数校验（均应返回 INVALID_PARAMS）
    const badCalls = [
      ['bad-sess', 'insights.session', { conversationId: '   ' }],
      ['bad-step-id', 'insights.stepDetail', { conversationId: '', stepIndex: 0 }],
      ['bad-step-idx-neg', 'insights.stepDetail', { conversationId: 'conv-root', stepIndex: -1 }],
      ['bad-step-idx-str', 'insights.stepDetail', { conversationId: 'conv-root', stepIndex: '1' }],
      ['bad-fleet', 'insights.fleet', {}],
      ['bad-preview-path', 'insights.previewFile', { conversationId: 'conv-root', filePath: '' }],
      ['bad-preview-ws-obj', 'insights.previewFile', { conversationId: 'conv-root', filePath: 'src/demo.mjs', workspaceRoot: {} }],
      ['bad-delta-id', 'insights.sessionDelta', { conversationId: '  ' }],
      ['bad-delta-seq-neg', 'insights.sessionDelta', { conversationId: 'conv-root', seq: -1 }],
      ['bad-delta-seq-str', 'insights.sessionDelta', { conversationId: 'conv-root', seq: '1' }],
      ['bad-delta-seq-float', 'insights.sessionDelta', { conversationId: 'conv-root', seq: 1.5 }],
      ['bad-delta-baseSeq-neg', 'insights.sessionDelta', { conversationId: 'conv-root', baseSeq: -1 }],
      ['bad-delta-baseSeq-str', 'insights.sessionDelta', { conversationId: 'conv-root', baseSeq: '0' }],
      ['bad-delta-baseMode', 'insights.sessionDelta', { conversationId: 'conv-root', baseMode: 'invalid' }],
      ['bad-history-id', 'insights.sessionHistory', {}],
      ['bad-history-part', 'insights.sessionHistory', { conversationId: 'conv-root', part: 'invalid' }],
      ['bad-history-part-num', 'insights.sessionHistory', { conversationId: 'conv-root', part: 123 }],
      ['bad-history-cursor-neg', 'insights.sessionHistory', { conversationId: 'conv-root', part: 'steps', beforeStepIndex: -1 }],
      ['bad-history-cursor-str', 'insights.sessionHistory', { conversationId: 'conv-root', part: 'steps', beforeStepIndex: '1' }],
      ['bad-history-limit-zero', 'insights.sessionHistory', { conversationId: 'conv-root', part: 'steps', limit: 0 }],
      ['bad-history-limit-null', 'insights.sessionHistory', { conversationId: 'conv-root', part: 'steps', limit: null }],
      ['bad-history-limit-str', 'insights.sessionHistory', { conversationId: 'conv-root', part: 'steps', limit: '10' }],
      ['bad-card-id', 'insights.sessionOverviewCard', { conversationId: '' }]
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

test('insights-bridge & sidecar/main R1 回归: M9 超大响应降级 RESPONSE_TOO_LARGE、M6 先指纹后账本归因与 CacheMonitor 隔离', async () => {
  // [M9] 超出 maxRpcResponseBytes 阈值时下发 RESPONSE_TOO_LARGE 降级响应而非静默吞错
  const m9DataDir = mkdtempSync(join(tmpdir(), 'tg-ins-m9-data-'));
  const m9AppRoot = mkdtempSync(join(tmpdir(), 'tg-ins-m9-app-'));
  const m9WsDir = mkdtempSync(join(tmpdir(), 'tg-ins-m9-ws-'));
  const m9PortFile = join(m9DataDir, 'DevToolsActivePort');
  const m9MockCdp = createMockCdpServer();
  const m9Port = await m9MockCdp.start();
  writeFileSync(m9PortFile, `${m9Port}\n/devtools/browser/mock\n`, 'utf8');
  seedInsightsFixture(m9AppRoot, m9WsDir);

  const m9Supervisor = createServerSupervisor({ dataDir: m9DataDir });
  const m9Bridge = createCdpBridge({
    dataDir: m9DataDir,
    appDataDir: m9AppRoot,
    version: '0.8.0-m9',
    supervisor: m9Supervisor,
    portFile: m9PortFile,
    pollIntervalMs: 80,
    skipHubProbe: true,
    maxRpcResponseBytes: 1024,
    recordDebugPortReadyFn: () => {},
    maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] })
  });

  try {
    m9Bridge.start();
    await waitFor(() => m9Bridge.getStatus().attachedWindows === 1);
    m9MockCdp.emitBindingCall('__tiangongHost', {
      id: 'rpc-oversize',
      method: 'insights.session',
      params: { conversationId: 'conv-root' }
    });
    const oversizeRes = await waitFor(() =>
      m9MockCdp.extractPushedMessages().find((m) => m.type === 'response' && m.id === 'rpc-oversize')
    );
    assert.equal(oversizeRes.ok, false);
    assert.equal(oversizeRes.code, 'RESPONSE_TOO_LARGE');
    assert.match(oversizeRes.error, /insights\.session/);
    assert.match(oversizeRes.error, /MB/);
  } finally {
    await m9Bridge.stop();
    await m9Supervisor.stopAll();
    await m9MockCdp.close();
    rmSync(m9DataDir, { recursive: true, force: true });
    rmSync(m9AppRoot, { recursive: true, force: true });
    rmSync(m9WsDir, { recursive: true, force: true });
  }

  // [M6] sidecar/main: beforeScan 先扫描前缀指纹再做账本归因，且 startCacheMonitor 传入隔离 appDataDir
  const m6Root = mkdtempSync(join(tmpdir(), 'tg-ins-m6-'));
  const m6DataDir = join(m6Root, 'plugin_data');
  const m6AppRoot = join(m6Root, 'agy');
  const m6ConfigRoot = join(m6Root, 'config');
  const m6WsDir = join(m6Root, 'ws');
  mkdirSync(m6DataDir, { recursive: true });
  mkdirSync(m6ConfigRoot, { recursive: true });
  writeFileSync(join(m6ConfigRoot, 'AGENTS.md'), '# Baseline rules v1\n', 'utf8');
  seedInsightsFixture(m6AppRoot, m6WsDir);

  const m6PortFile = join(m6DataDir, 'DevToolsActivePort');
  const m6MockCdp = createMockCdpServer();
  const m6Port = await m6MockCdp.start();
  writeFileSync(m6PortFile, `${m6Port}\n/devtools/browser/mock\n`, 'utf8');

  let m6Handle = null;
  try {
    m6Handle = await startSidecar({
      dataDir: m6DataDir,
      appDataDir: m6AppRoot,
      version: '0.8.0-m6',
      registerSignals: false,
      exitProcess: false,
      disableQuotaSampler: true,
      disableCacheMonitor: false,
      settingsPollMs: 5000,
      cacheMonitorOptions: {
        initialDelayMs: 60_000,
        pollIntervalMs: 60_000
      },
      contextLedgerOptions: {
        initialDelayMs: 60_000,
        intervalMs: 60_000
      },
      cdpBridgeOptions: {
        portFile: m6PortFile,
        pollIntervalMs: 80,
        skipHubProbe: true,
        recordDebugPortReadyFn: () => {},
        maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] })
      }
    });

    await m6Handle.contextLedgerMonitor.triggerNow({ force: true });
    await m6Handle.cacheMonitor.scanNow({ force: true });

    // 修改 configRoot/AGENTS.md 并向 conv-root.db 追加短间隔掉缓存 generation
    writeFileSync(join(m6ConfigRoot, 'AGENTS.md'), '# Modified rules v2 causing cache drop\n', 'utf8');
    const nowTs = Date.now();
    const convDb = new DatabaseSync(join(m6AppRoot, 'conversations', 'conv-root.db'));
    convDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      1,
      buildGenMetadataBlob({
        modelName: 'Gemini 4 Neon (XHigh)',
        inputTokens: 90000,
        cacheReadTokens: 0,
        outputTokens: 500,
        contextUsedTokens: 90000,
        contextMaxTokens: 1000000,
        stepIndex: 2
      })
    );
    convDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?)').run(
      2, 15, 3, 0, buildStepMetadataBlob({ createdMs: nowTs - 100, completedMs: nowTs })
    );
    convDb.close();

    await m6Handle.contextLedgerMonitor.triggerNow({ force: true });

    const ov = queryInsightsOverview({ range: '7d' }, { dataDir: m6DataDir, appDataDir: m6AppRoot, now: nowTs + 1000 });
    const rootSession = ov.sessions.find((s) => s.conversationId === 'conv-root');
    assert.ok(rootSession);
    assert.equal(rootSession.lastDropCause, 'prefix_rule_changed', '应先扫描前缀指纹再账本归因，不得滞后误记 upstream_eviction');

    const cacheStatsRaw = JSON.parse(readFileSync(getCacheStatsPath(m6DataDir), 'utf8'));
    const recordedConvIds = Object.keys(cacheStatsRaw.conversations || {});
    assert.ok(recordedConvIds.includes('conv-root'), 'CacheMonitor 应实际扫描并记录隔离目录内的 conv-root');
    assert.ok(recordedConvIds.every((id) => id === 'conv-root' || id === 'conv-worker'), 'CacheMonitor 必须严格隔离在测试 appDataDir 内');

    // [R2-m1] beforeScan 应透传 triggerNow 注入的 { now } 给 scanPrefixFingerprintsOnce
    const customTriggerNow = nowTs + 12_345;
    writeFileSync(join(m6ConfigRoot, 'AGENTS.md'), '# Modified rules v3 for custom now check\n', 'utf8');
    await m6Handle.contextLedgerMonitor.triggerNow({ force: true, now: customTriggerNow });
    const fpState = JSON.parse(readFileSync(getPrefixFingerprintPath(m6DataDir), 'utf8'));
    const latestChange = fpState.changes[fpState.changes.length - 1];
    assert.equal(latestChange.detectedAtMs, customTriggerNow, 'beforeScan 必须把 triggerNow 传入的 now 透传给前缀指纹扫描');
  } finally {
    if (m6Handle) await m6Handle.shutdown('m6-finally');
    await m6MockCdp.close();
    rmSync(m6Root, { recursive: true, force: true });
  }
});
