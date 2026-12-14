/**
 * DSH 演进执行引擎（H05 引擎）单元测试
 *
 * 覆盖：
 * 1. 隔离建造：`agents.create` 收到的选项（cwd 指向回合目录、无历史注入、模型路由来自默认模型服务）；
 * 2. 系统提示只由注入 prompt 组成（complete 分区），prompt 作为首条用户消息提交；
 * 3. 正常完成返回 `{ ok: true }` 并给出可绑定的会话编号，执行结束必回收会话；
 * 4. 会话卡住时按超时取消并返回 `{ ok: false, reason: 'timeout' }`；
 * 5. 模型报错时返回 `{ ok: false, reason: 'agent_failed' }`；
 * 6. 服务缺失时 `engineReason` 为 `agent_service_unavailable`，且 `runSemanticEvolution` 仍给提示词；
 * 7. 卸载后 `runtime.evolution.runAgent` 被清空，卸载时会让在跑的会话退出。
 *
 * 全部使用临时目录与假宿主服务；不联网、不跑真实模型、不读写真实天工目录。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { insertFrictionSignals } from '../src/core/evolution-store.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { createSessionExecutor, installEvolveEngine } from '../src/hosts/dsh/evolve-engine.mjs';
import { runSemanticEvolution } from '../src/hosts/dsh/evolution-semantic.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';

const NOW = Date.parse('2026-12-14T10:00:00Z');
const PROMPT = '【语义提炼回合】只读 scan.json 与 evidence.json，按主题写 proposals.json。runId=7';
const SESSION_ID_PATTERN = /^[a-z0-9_-]{1,128}$/i;

/** 临时工作区 + 插件数据目录 + 运行时（不碰真实天工目录）。 */
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-evolve-engine-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const workspace = join(root, 'workspace');
  const runDir = join(root, 'run-1');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(workspace, 'README.md'), '# 合成项目\n');
  const runtime = createRuntime(
    { dataDir, tiangongHome: join(dataDir, '.tiangong-home'), workspace },
    { version: '0.26.0' }
  );
  return { root, dataDir, workspace, runDir, runtime, wsHash: workspaceHash(workspace) };
}

/**
 * 假宿主：只实现引擎用到的服务。
 * - `agents.create(options)` 记录选项、跑一遍 setup，再交回假 Agent 与 dispose；
 * - 假 Agent 的 followup 记录首条消息，whenIdle 在被打断的脚本里结算或被卡住；
 * - 假 Session 的 readEvents 返回脚本化日志，供引擎判定轮次结果。
 */
function createFakeHost(options = {}) {
  const record = {
    createOptions: [],
    sections: [],
    messages: [],
    cancels: [],
    cancelsByDispose: 0,
    disposals: 0,
    setupErrors: []
  };
  const outcome = options.outcome || { kind: 'completed' };
  const stuck = options.stuck === true;

  function createFakeAgent() {
    let notifyDone = null;
    let done = false;
    const agent = {
      status: 'idle',
      session: {
        async readEvents() {
          if (options.events) return options.events;
          return [
            { type: 'turn/start', seq: 0, data: { turn: 1 } },
            {
              type: 'assistant/message',
              seq: 1,
              data: { turn: 1, step: 0, message: { role: 'assistant', content: [{ type: 'text', text: '已写完提案' }] } }
            },
            { type: 'turn/end', seq: 2, data: { turn: 1, reason: outcome } }
          ];
        }
      },
      followup(message) {
        record.messages.push(message);
        agent.status = 'running';
        // 卡住的会话永远不结算：只能靠取消或超时结束。
        if (stuck) return;
        setTimeout(() => {
          done = true;
          agent.status = 'idle';
          if (notifyDone) notifyDone();
        }, 1);
      },
      whenIdle() {
        if (done) return Promise.resolve();
        // 卡住的会话永不结算：只能靠取消或超时结束。
        if (stuck) return new Promise(() => {});
        return new Promise((resolve) => {
          notifyDone = resolve;
        });
      },
      cancel(cause) {
        record.cancels.push(cause);
        if (stuck) return;
        done = true;
        agent.status = 'idle';
        if (notifyDone) notifyDone();
      }
    };
    return agent;
  }

  const agents = {
    async create(createOptions) {
      record.createOptions.push(createOptions);
      const agent = createFakeAgent();
      if (typeof createOptions.setup === 'function') {
        try {
          await createOptions.setup({
            get: (name) => (name === 'systemPrompt' ? systemPrompt : undefined),
            systemPrompt
          }, agent);
        } catch (error) {
          record.setupErrors.push(String(error && error.message ? error.message : error));
          throw error;
        }
      }
      return {
        agent,
        async dispose() {
          record.disposals += 1;
          if (!stuck && !done) {
            record.cancelsByDispose += 1;
            done = true;
            if (notifyDone) notifyDone();
          }
        }
      };
    }
  };

  const systemPrompt = {
    section(section) {
      record.sections.push(section);
      return () => {};
    }
  };

  const ctx = {
    get(name) {
      if (name === 'agents') return agents;
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'stub-provider', model: 'stub-model', reasoningEffort: 'high' }) };
      return undefined;
    }
  };
  return { ctx, record, agents };
}

test('隔离建会话：cwd 指向回合目录、无历史注入、系统提示只含注入提示词，完成后回收会话', async (t) => {
  const f = fixture(t);
  const host = createFakeHost();
  const executor = createSessionExecutor(host.ctx, f.runtime, { timeoutMs: 5000, disposeGraceMs: 200 });

  const result = await executor({ prompt: PROMPT, runDir: f.runDir, runId: 7 });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.match(result.sessionId, SESSION_ID_PATTERN, '会话编号必须符合共享核心的校验口径');
  assert.equal(result.conversationId, result.sessionId, '本轮必须带回可绑定的独立会话编号');

  assert.equal(host.record.createOptions.length, 1, '一轮只建一个会话');
  const createOptions = host.record.createOptions[0];
  assert.equal(createOptions.meta.cwd, f.runDir, '工作目录必须是回合目录');
  assert.equal(createOptions.agentOptions.provider, 'stub-provider');
  assert.equal(createOptions.agentOptions.model, 'stub-model');
  assert.equal(createOptions.agentOptions.reasoningEffort, 'high');
  assert.match(createOptions.sessionId, SESSION_ID_PATTERN);

  // 主会话历史未被带入：不传 seed / parentSource / inheritedEventCount / 父会话或种子标记。
  assert.equal('seed' in createOptions, false, '不得注入任何历史事件');
  assert.equal('parentSource' in createOptions, false, '不得指向父会话前缀');
  assert.equal('inheritedEventCount' in createOptions, false, '不得声明继承前缀');
  assert.equal('parentSession' in createOptions.meta, false, '不得挂到主会话下');
  assert.equal('isSeeded' in createOptions.meta, false, '不得标记为分叉种子');

  // 系统提示：唯一一条 complete 分区，内容就是注入的 prompt。
  assert.deepEqual(host.record.setupErrors, []);
  assert.equal(host.record.sections.length, 1, '系统提示只注册一条分区');
  assert.equal(host.record.sections[0].name, 'tiangong:evolve-round');
    assert.equal(
      host.record.sections[0].complete,
      false,
      '提炼协议只替换天工自己的分区，不能整体覆盖宿主人格与工具说明'
    );
  assert.ok(host.record.sections[0].text.includes(PROMPT), '系统提示必须包含注入的 prompt');

  // 首条用户消息就是 prompt。
  assert.equal(host.record.messages.length, 1);
  assert.equal(host.record.messages[0].role, 'user');
  assert.equal(host.record.messages[0].content.length, 1);
  assert.equal(host.record.messages[0].content[0].type, 'text');
  assert.ok(host.record.messages[0].content[0].text.includes(PROMPT));
  assert.equal(host.record.messages[0].source.kind, 'user');

  // 执行结束回收会话。
  assert.equal(host.record.disposals, 1, '执行结束必须回收提炼会话');
  assert.deepEqual(host.record.cancels, [], '正常完成不应触发取消');
});

test('会话卡住时按超时取消并返回 timeout，同时回收会话', async (t) => {
  const f = fixture(t);
  const host = createFakeHost({ stuck: true });
  const executor = createSessionExecutor(host.ctx, f.runtime, { timeoutMs: 40, disposeGraceMs: 0 });

  const started = Date.now();
  const result = await executor({ prompt: PROMPT, runDir: f.runDir, runId: 8 });
  const elapsed = Date.now() - started;

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'timeout');
  assert.match(result.sessionId, SESSION_ID_PATTERN, '超时也要带回会话编号，便于清理与排障');
  assert.ok(elapsed < 3000, '超时必须按约定时间返回，实际 ' + elapsed + ' ms');
  assert.equal(host.record.cancels.length, 1, '超时必须取消提炼会话');
  assert.equal(host.record.cancels[0].kind, 'hook');
  assert.match(host.record.cancels[0].reason, /timeout/);
  assert.equal(host.record.disposals, 1, '超时后同样必须回收会话');
});

test('模型报错时返回 agent_failed 并带上结构化原因', async (t) => {
  const f = fixture(t);
  const host = createFakeHost({
    outcome: { kind: 'error', error: { message: '模型拒绝了本次请求', code: 'PROVIDER_REJECTED' } }
  });
  const executor = createSessionExecutor(host.ctx, f.runtime, { timeoutMs: 5000, disposeGraceMs: 200 });

  const result = await executor({ prompt: PROMPT, runDir: f.runDir, runId: 9 });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'agent_failed');
  assert.match(result.error, /模型拒绝了本次请求/);
  assert.match(result.error, /PROVIDER_REJECTED/);
  assert.equal(result.conversationId, result.sessionId, '失败也要给出会话编号便于排障与绑定');
  assert.equal(host.record.disposals, 1);
});

test('没有任何提示词分区服务时按 agent_failed 返回并回收会话', async (t) => {
  const f = fixture(t);
  // 抹掉 systemPrompt 服务：无法建立隔离系统提示，必须显式失败而不是沿用宿主默认提示。
  const created = [];
  const noPromptCtx = {
    get(name) {
      if (name === 'agents') {
        return {
          async create(createOptions) {
            created.push(createOptions);
            await createOptions.setup({ get: () => undefined }, {});
            return { agent: { followup() {}, whenIdle: async () => {}, cancel() {} }, async dispose() {} };
          }
        };
      }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'stub-provider', model: 'stub-model' }) };
      return undefined;
    }
  };
  const executor = createSessionExecutor(noPromptCtx, f.runtime, { timeoutMs: 1000, disposeGraceMs: 200 });

  const result = await executor({ prompt: PROMPT, runDir: f.runDir, runId: 10 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'agent_failed');
  assert.match(result.error, /systemPrompt/);
  assert.equal(created.length, 1);
});

test('服务缺失：engineReason 为 agent_service_unavailable，语义回合仍返回提示词', async (t) => {
  const f = fixture(t);
  // 假宿主没有 agents 服务。
  const ctx = { get: () => undefined };
  const disposer = installEvolveEngine(ctx, f.runtime);

  assert.equal(f.runtime.evolutionState.engineInstalled, false);
  assert.equal(f.runtime.evolutionState.engineReason, 'agent_service_unavailable');
  assert.equal(f.runtime.evolutionState.executorKind, 'none');
  assert.equal(typeof f.runtime.evolution?.runAgent, 'undefined', '装不上引擎时不得留下执行器');

  // 让本轮有可提炼的证据，才会走到「创建成功但没有引擎」的分支。
  insertFrictionSignals([
    { uid: 'seed-1', ts: NOW - 2000, conversationId: 's-1', workspaceHash: f.wsHash, signalType: 'user_feedback', payload: { category: 'instruction', quote: '先给结论再列验证' } },
    { uid: 'seed-2', ts: NOW - 1000, conversationId: 's-2', workspaceHash: f.wsHash, signalType: 'user_feedback', payload: { category: 'instruction', quote: '先给结论再列验证' } },
    { uid: 'seed-3', ts: NOW, conversationId: 's-3', workspaceHash: f.wsHash, signalType: 'user_feedback', payload: { category: 'instruction', quote: '先给结论再列验证' } }
  ], { dataDir: f.dataDir, now: NOW });

  const outcome = await runSemanticEvolution(f.runtime, { workspaceRoot: f.workspace, now: NOW });
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.equal(outcome.stage, 'created', '没有引擎时只创建回合，不执行也不导入');
  assert.equal(outcome.reason, 'engine_unavailable');
  assert.ok(outcome.prompt.length > 0, '无引擎时仍要把提示词交给调用方');
  assert.ok(outcome.prompt.includes('【DSH 宿主执行说明】'));
  assert.equal(outcome.engine, 'unavailable');

  await disposer();
});

test('装得上引擎时写入 runtime.evolution.runAgent，卸载后清空', async (t) => {
  const f = fixture(t);
  const host = createFakeHost();
  const disposer = installEvolveEngine(host.ctx, f.runtime, { timeoutMs: 5000, disposeGraceMs: 0 });

  assert.equal(f.runtime.evolutionState.engineInstalled, true);
  assert.equal(f.runtime.evolutionState.engineReason, '');
  assert.equal(f.runtime.evolutionState.executorKind, 'session');
  assert.equal(typeof f.runtime.evolution.runAgent, 'function', '执行器必须落到 runtime.evolution.runAgent');

  await disposer();
  assert.equal(typeof f.runtime.evolution.runAgent, 'undefined', '卸载后必须清空执行器');
  assert.equal(f.runtime.evolutionState.engineInstalled, false);
  assert.equal(f.runtime.evolutionState.engineReason, 'engine_uninstalled');
  assert.equal(f.runtime.evolutionState.executorKind, 'none');
});

test('卸载会让仍在跑的提炼会话退出并回收', async (t) => {
  const f = fixture(t);
  const host = createFakeHost({ stuck: true });
  const disposer = installEvolveEngine(host.ctx, f.runtime, { timeoutMs: 60_000, disposeGraceMs: 0 });

  const pending = f.runtime.evolution.runAgent({ prompt: PROMPT, runDir: f.runDir, runId: 11 });
  // 等到会话建好并已提交首条消息，再卸载引擎。
  for (let i = 0; i < 200 && host.record.messages.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(host.record.messages.length, 1, '卸载前应已提交首条用户消息');

  await disposer();
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'uninstalled');
  assert.equal(host.record.cancels.length, 1, '卸载必须让在跑的会话退出');
  assert.equal(host.record.disposals, 1, '退出后同样回收会话');
});

test('回合目录缺失时按 invalid_request 返回，不建会话', async (t) => {
  const f = fixture(t);
  const host = createFakeHost();
  const executor = createSessionExecutor(host.ctx, f.runtime, { timeoutMs: 1000, disposeGraceMs: 0 });

  const result = await executor({ prompt: PROMPT, runDir: '', runId: 12 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'invalid_request');
  assert.equal(host.record.createOptions.length, 0, '参数不足时不得建会话');
});
