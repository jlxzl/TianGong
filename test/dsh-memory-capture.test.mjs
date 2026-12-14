/**
 * DSH 兜底补记（B03）实测：明确嘱咐但本轮没写记忆时，收尾生成一次可核对的待审提案。
 * - 命中「记一下 / 记住 / 免得下次」等意图才跟踪；
 * - 本轮已有 memory_save/update/forget 则不生成；
 * - 同一轮重复收尾只生成一次；
 * - 纯讨论（未命中意图）不生成。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerGuardBus } from '../src/hosts/dsh/guards.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';
import { listInboxProposals } from '../src/core/evolution-store.mjs';

function makeSession(id, cwd) {
  return {
    id,
    header: { id, cwd, isSeeded: false },
    seq: 0,
    snapshotEvents: () => [],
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

async function emit(ctx, event, args) {
  for (const handler of ctx.handlers.get(event) || []) await handler(...args);
}

function userEvent(text, turn = 1) {
  return { type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text }], turn } };
}

test('兜底补记：明确嘱咐未写入时生成一次待审提案，已写入或纯讨论时不生成', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-capture-'));
  try {
    const workspace = join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const runtime = createRuntime({ dataDir: join(root, 'data'), tiangongHome: join(root, 'home') }, { version: '0.25.5' });
    const session = makeSession('sess-capture', workspace);
    const ctx = makeCtx([session]);
    const dispose = registerGuardBus(ctx, runtime);
    try {
      // 1) 明确嘱咐 + 未写入 → 生成
      await emit(ctx, 'session/event', [session, userEvent('记得记一下：发布前必须同步版本号，免得下次忘')]);
      await emit(ctx, 'agent/turn-stopping', [{ agent: { session, steer() {} }, turn: 1 }]);
      let inbox = listInboxProposals({ dataDir: runtime.host.dataDir, status: 'pending', limit: 10 });
      assert.equal(inbox.length, 1, `应生成 1 条待审提案，实际 ${inbox.length}`);
      assert.match(inbox[0].title, /补记|记/);

      // 2) 同一轮再次收尾 → 不重复
      await emit(ctx, 'agent/turn-stopping', [{ agent: { session, steer() {} }, turn: 1 }]);
      inbox = listInboxProposals({ dataDir: runtime.host.dataDir, status: 'pending', limit: 10 });
      assert.equal(inbox.length, 1, '同一轮只生成一次');

      // 3) 命中嘱咐但本轮调用了 memory_save → 不生成
      await emit(ctx, 'session/event', [session, userEvent('记住这个决定：先审后发', 2)]);
      await emit(ctx, 'tools/result', [{ name: 'memory_save', agent: { session } }, { isError: false }]);
      await emit(ctx, 'agent/turn-stopping', [{ agent: { session, steer() {} }, turn: 2 }]);
      inbox = listInboxProposals({ dataDir: runtime.host.dataDir, status: 'pending', limit: 10 });
      assert.equal(inbox.length, 1, '已有写入时不再补记');

      // 4) 纯讨论 → 不生成
      await emit(ctx, 'session/event', [session, userEvent('这个接口返回什么结构', 3)]);
      await emit(ctx, 'agent/turn-stopping', [{ agent: { session, steer() {} }, turn: 3 }]);
      inbox = listInboxProposals({ dataDir: runtime.host.dataDir, status: 'pending', limit: 10 });
      assert.equal(inbox.length, 1, '纯讨论不生成提案');
    } finally {
      dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
