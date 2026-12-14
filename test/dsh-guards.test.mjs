/**
 * DSH 守卫总线单元测试
 * - 覆盖：监听器注册、危险命令被收紧、普通命令放行、宿主 deny 不被放宽、
 *   收尾门禁只续跑有限次数、卸载后恢复宿主事实提供者
 * - 全部使用合成会话与临时数据目录，不启动真实进程
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerGuardBus } from '../src/hosts/dsh/guards.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';
import { getHostFactsProvider, hostHierarchy } from '../src/core/host-facts.mjs';
import { evaluateHostCacheState } from '../src/core/host-cache-state.mjs';

function makeSession(id, { cwd = '', events = [] } = {}) {
  return {
    id,
    header: { id, cwd, isSeeded: false },
    seq: events.length,
    snapshotEvents: () => events,
    deriveMessages: () => []
  };
}

function makeCtx(sessions) {
  const handlers = new Map();
  return {
    handlers,
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
      return () => {};
    },
    get(name) {
      if (name === 'sessions') return { list: () => sessions };
      return undefined;
    }
  };
}

async function callHandlers(ctx, event, args) {
  const list = ctx.handlers.get(event) || [];
  let last;
  for (const handler of list) last = await handler(...args);
  return last;
}

function makeExec(session, name, args) {
  return { name, arguments: args, agent: { session }, callId: 'call-1' };
}

test('守卫总线：危险命令被 deny/ask 收紧，普通命令放行，宿主 deny 不被放宽', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-guards-'));
  try {
    const runtime = createRuntime({ dataDir: join(root, 'data'), tiangongHome: join(root, 'home') }, { version: '0.25.5' });
    const session = makeSession('sess-1', { cwd: join(root, 'workspace') });
    const ctx = makeCtx([session]);
    const providerBefore = getHostFactsProvider();
    const dispose = registerGuardBus(ctx, runtime);
    try {
      assert.equal(typeof getHostFactsProvider(), 'object', '应注册 DSH 宿主事实提供者');
      assert.equal(hostHierarchy('sess-1').self.conversationId, 'sess-1');

      await callHandlers(ctx, 'session/event', [session, { type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text: '清理构建目录' }] } }]);

      const dangerousDecision = await callHandlers(ctx, 'tools/pre-execute', [makeExec(session, 'pwsh', { command: 'rm -rf /' }), async () => ({ kind: 'allow' })]);
      assert.ok(dangerousDecision, '应有决策');
      assert.ok(['deny', 'ask'].includes(dangerousDecision.kind), `危险命令应被收紧，实际 ${JSON.stringify(dangerousDecision)}`);

      const benign = await (async () => {
        let result = null;
        for (const handler of ctx.handlers.get('tools/pre-execute')) {
          result = await handler(makeExec(session, 'pwsh', { command: 'ls -la' }), async () => ({ kind: 'allow' }));
        }
        return result;
      })();
      assert.equal(benign.kind, 'allow', `普通只读命令应放行，实际 ${JSON.stringify(benign)}`);

      // 宿主已拒绝时天工必须保持拒绝
      let hostDenied = null;
      for (const handler of ctx.handlers.get('tools/pre-execute')) {
        hostDenied = await handler(makeExec(session, 'pwsh', { command: 'ls -la' }), async () => ({ kind: 'deny', reason: '宿主策略拒绝' }));
      }
      assert.equal(hostDenied.kind, 'deny');
      assert.equal(hostDenied.reason, '宿主策略拒绝');
    } finally {
      dispose();
    }
    assert.equal(getHostFactsProvider(), providerBefore, '卸载后应恢复原有的宿主事实状态');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('守卫总线：收尾门禁续跑有上限且用 steer 注入说明', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-guards-stop-'));
  try {
    const runtime = createRuntime({ dataDir: join(root, 'data'), tiangongHome: join(root, 'home') }, { version: '0.25.5' });
    const session = makeSession('sess-stop', { cwd: join(root, 'workspace') });
    const ctx = makeCtx([session]);
    const steers = [];
    const agent = { session, steer: (message) => steers.push(message) };
    const dispose = registerGuardBus(ctx, runtime);
    try {
      await callHandlers(ctx, 'session/event', [session, { type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text: '改了两个文件' }] } }]);
      for (let i = 0; i < 5; i += 1) {
        await callHandlers(ctx, 'agent/turn-stopping', [{ agent, turn: 1, signal: { aborted: false } }]);
      }
      assert.ok(steers.length <= 2, `收尾续跑不得超过上限，实际 ${steers.length}`);
      for (const message of steers) {
        assert.equal(message.role, 'user');
        assert.equal(message.source.kind, 'system-prompt');
      }
    } finally {
      dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('守卫总线：卸载会调用 ctx.on 返回的 disposer，监听全部摘除', () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-guards-dispose-'));
  try {
    const runtime = createRuntime({ dataDir: join(root, 'data'), tiangongHome: join(root, 'home') }, { version: '0.25.5' });
    const session = makeSession('sess-dispose', { cwd: join(root, 'workspace') });
    const handlers = new Map();
    let offCalls = 0;
    const ctx = {
      handlers,
      on(event, handler) {
        if (!handlers.has(event)) handlers.set(event, new Set());
        handlers.get(event).add(handler);
        return () => {
          offCalls += 1;
          handlers.get(event).delete(handler);
        };
      },
      get(name) {
        if (name === 'sessions') return { list: () => [session], get: () => session };
        return undefined;
      }
    };
    const dispose = registerGuardBus(ctx, runtime);
    const count = () => [...handlers.values()].reduce((n, set) => n + set.size, 0);
    const before = count();
    assert.ok(before >= 6, `应至少注册 6 个监听，实际 ${before}`);
    dispose();
    assert.equal(offCalls, before, '卸载必须调用 ctx.on 返回的每个 disposer');
    assert.equal(count(), 0, '卸载后不得残留监听');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('守卫总线：活会话读取失败不得当空闲，收尾阶段记录未知原因且不续跑', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-guards-unknown-'));
  try {
    const runtime = createRuntime({ dataDir: join(root, 'data'), tiangongHome: join(root, 'home') }, { version: '0.25.5' });
    const session = makeSession('sess-unknown', { cwd: join(root, 'workspace') });
    const ctx = {
      handlers: new Map(),
      on(event, handler) {
        if (!this.handlers.has(event)) this.handlers.set(event, []);
        this.handlers.get(event).push(handler);
        return () => {};
      },
      get(name) {
        if (name === 'sessions') {
          return {
            get: () => session,
            list: () => { throw new Error('sessions.list 失败'); }
          };
        }
        return undefined;
      }
    };
    const logs = [];
    const originalLog = runtime.logger.log;
    runtime.logger.log = (kind, payload) => {
      logs.push({ kind, payload });
      return originalLog(kind, payload);
    };
    const steers = [];
    const dispose = registerGuardBus(ctx, runtime);
    try {
      await callHandlers(ctx, 'session/event', [session, { type: 'user/message', seq: 0, time: 1, data: { content: [{ type: 'text', text: '改了两个文件' }] } }]);
      await callHandlers(ctx, 'agent/turn-stopping', [{
        agent: { session, steer: (message) => steers.push(message) },
        turn: 1,
        signal: { aborted: false }
      }]);
      assert.equal(steers.length, 0, '无法确认子会话状态时不得续跑');
      assert.ok(logs.some((entry) => entry.kind === 'guards/stop-sessions-unknown' && entry.payload && entry.payload.sessionId === 'sess-unknown'),
        '活会话读取失败必须记录未知原因，不能静默当空闲');
    } finally {
      runtime.logger.log = originalLog;
      dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('宿主缓存判定：DSH 没有会话库根时按读失败处理，不把未知当冷缓存', () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-guards-cache-'));
  try {
    const runtime = createRuntime({ dataDir: join(root, 'data'), tiangongHome: join(root, 'home') }, { version: '0.25.5' });
    const session = makeSession('sess-cache', { cwd: join(root, 'workspace') });
    const ctx = makeCtx([session]);
    const dispose = registerGuardBus(ctx, runtime);
    try {
      const state = evaluateHostCacheState({ appDataDir: '', now: Date.now() });
      assert.equal(state.cold, false, '宿主根为空时不能判成冷缓存并直接写入规则/技能');
      assert.equal(state.reason, 'read_failed');
    } finally {
      dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
