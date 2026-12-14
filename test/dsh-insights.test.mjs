/**
 * DSH 用量洞察与控制台接口单元测试
 * - 覆盖：会话事件折叠、总览按日/项目/模型汇总、采集上界与失败跳过、控制台路由鉴权与错误码
 * - 全部使用合成数据，不读写真实会话
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';

import {
  buildUsageOverview,
  collectSessionUsage,
  foldSessionUsage,
  summarizeSessionUsage
} from '../src/hosts/dsh/insights.mjs';
import { createConsoleHandler } from '../src/hosts/dsh/console-api.mjs';
import { registerBaseConsoleOps, registerInsightConsoleOps } from '../src/hosts/dsh/console-ops.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';

const DAY = 24 * 60 * 60 * 1000;

function evt(type, seq, time, data = {}) {
  return { type, seq, time, data };
}

test('用量折叠：统计轮次、步骤、工具、打断与按模型用量', () => {
  const events = [
    evt('turn/start', 0, 1000, { turn: 1 }),
    evt('step/start', 1, 1001, { turn: 1, step: 1 }),
    evt('tool/call', 2, 1002, { turn: 1, step: 1, name: 'read' }),
    evt('tool/result', 3, 1003, { turn: 1, step: 1, error: { code: 'E' } }),
    evt('assistant/message', 4, 1004, { turn: 1, step: 1, usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 300 }, message: { source: { model: 'deepseek-chat' } } }),
    evt('turn/end', 5, 1005, { turn: 1, reason: { kind: 'aborted' } }),
    evt('turn/start', 6, 2000, { turn: 2 }),
    evt('assistant/message', 7, 2001, { turn: 2, step: 1, usage: { inputTokens: 50, outputTokens: 5 }, message: { source: { model: 'deepseek-chat' } } })
  ];
  const facts = foldSessionUsage({ id: 's1', cwd: 'C:/work/demo', createdAt: 900 }, events);
  assert.equal(facts.turns, 2);
  assert.equal(facts.steps, 1);
  assert.equal(facts.toolCalls, 1);
  assert.equal(facts.toolErrors, 1);
  assert.equal(facts.abortedTurns, 1);
  assert.equal(facts.project, 'demo');
  assert.equal(facts.usage.inputTokens, 150);
  assert.equal(facts.usage.outputTokens, 15);
  assert.equal(facts.usage.cacheReadTokens, 300);
  assert.equal(facts.usage.calls, 2);
  assert.equal(facts.models['deepseek-chat'].inputTokens, 150);
  assert.equal(facts.firstAt, 1000);
  assert.equal(facts.lastAt, 2001);
});

test('总览汇总：按日、按项目、按模型，并过滤窗口外会话', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');
  const sessions = [
    { sessionId: 'a', project: 'demo', lastAt: now - DAY, usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 50, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 }, models: { 'm1': { inputTokens: 100, outputTokens: 10, cacheReadTokens: 50, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 } } },
    { sessionId: 'b', project: 'demo', lastAt: now - DAY, usage: { inputTokens: 20, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 }, models: { 'm2': { inputTokens: 20, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 } } },
    { sessionId: 'c', project: 'old', lastAt: now - 400 * DAY, usage: { inputTokens: 999, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, calls: 1 }, models: {} }
  ];
  const overview = buildUsageOverview(sessions, { now, days: 14 });
  assert.equal(overview.range.days, 14);
  assert.equal(overview.days.length, 14);
  assert.equal(overview.totals.sessions, 2, '窗口外会话不计入');
  assert.equal(overview.totals.inputTokens, 120);
  assert.equal(overview.projects.length, 1);
  assert.equal(overview.projects[0].project, 'demo');
  assert.equal(overview.projects[0].sessions, 2);
  const modelNames = overview.models.map((m) => m.model).sort();
  assert.deepEqual(modelNames, ['m1', 'm2']);
  assert.ok(overview.cacheHitRatio > 0 && overview.cacheHitRatio < 1);
  const day = overview.days.find((d) => d.sessions > 0);
  assert.ok(day, '有会话的日期应计数');
});

test('采集：宿主 sessionQuery 缺失时返回不支持，单会话读取失败只跳过', async () => {
  const noQuery = await collectSessionUsage({ get: () => undefined }, {});
  assert.equal(noQuery.supported, false);

  const fake = {
    get: (name) => (name === 'sessionQuery' ? {
      async listSessions() {
        return [
          { header: { id: 's1', createdAt: 10, cwd: '/p/one' } },
          { header: { id: 's2', createdAt: 20, cwd: '/p/two' } }
        ];
      },
      async readSession(id) {
        if (id === 's2') throw new Error('corrupt');
        return { session: { id: 's1', createdAt: 10, cwd: '/p/one' }, events: [evt('assistant/message', 0, 11, { usage: { inputTokens: 7, outputTokens: 1 } })] };
      }
    } : undefined)
  };
  const collected = await collectSessionUsage(fake, { limit: 10 });
  assert.equal(collected.supported, true);
  assert.equal(collected.records.length, 1);
  assert.equal(collected.records[0].sessionId, 's1');
  assert.equal(collected.records[0].usage.inputTokens, 7);

  const summary = summarizeSessionUsage(collected.records[0]);
  assert.equal(summary.contextTokens, 7);
  assert.equal(summary.turns, 0);
});

function fakeResponse() {
  const response = {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    end(body) {
      this.body = String(body || '');
    }
  };
  return response;
}

function fakeRequest(method, body) {
  const req = new EventEmitter();
  req.method = method;
  setImmediate(() => {
    if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
    req.emit('end');
  });
  req.destroy = () => {};
  return req;
}

test('控制台接口：鉴权、方法、未知操作与成功路径', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-console-'));
  try {
    const runtime = createRuntime({ dataDir: join(root, 'data'), tiangongHome: join(root, 'home') }, { version: '0.25.5' });
    const disposeBase = registerBaseConsoleOps(runtime);
    const handler = createConsoleHandler(runtime, { log: () => {} });
    try {
      const denied = fakeResponse();
      await handler(fakeRequest('POST', { op: 'status' }), denied, undefined);
      assert.equal(denied.statusCode, 403);

      const wrongMethod = fakeResponse();
      await handler(fakeRequest('GET'), wrongMethod, { id: 'peer' });
      assert.equal(wrongMethod.statusCode, 405);

      const unknown = fakeResponse();
      await handler(fakeRequest('POST', { op: 'nope' }), unknown, { id: 'peer' });
      assert.equal(unknown.statusCode, 404);
      assert.equal(JSON.parse(unknown.body).code, 'UNKNOWN_OP');

      const ok = fakeResponse();
      await handler(fakeRequest('POST', { op: 'status' }), ok, { id: 'peer' });
      assert.equal(ok.statusCode, 200);
      const payload = JSON.parse(ok.body);
      assert.equal(payload.ok, true);
      assert.equal(payload.data.host.hostId, 'dsh');
      assert.equal(payload.data.enabled, true);

      const recent = fakeResponse();
      await handler(fakeRequest('POST', { op: 'log.recent', args: { limit: 5 } }), recent, { id: 'peer' });
      assert.equal(JSON.parse(recent.body).ok, true);
      assert.ok(Array.isArray(JSON.parse(recent.body).data.lines));
    } finally {
      disposeBase();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('洞察操作：总览在无 sessionQuery 时明确标注不支持', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-insightops-'));
  try {
    const runtime = createRuntime({ dataDir: join(root, 'data'), tiangongHome: join(root, 'home') }, { version: '0.25.5' });
    const dispose = registerInsightConsoleOps({ get: () => undefined }, runtime);
    const handler = createConsoleHandler(runtime, { log: () => {} });
    try {
      const response = fakeResponse();
      await handler(fakeRequest('POST', { op: 'insights.overview' }), response, { id: 'peer' });
      const payload = JSON.parse(response.body);
      assert.equal(payload.ok, true);
      assert.equal(payload.data.supported, false);
      assert.match(payload.data.reason, /sessionQuery/);
    } finally {
      dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
