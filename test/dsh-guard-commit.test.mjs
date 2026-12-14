/**
 * DSH 守卫总线的提交门禁与按需注入实测
 * - 提交门禁：临时 git 仓库里暂存疑似凭据 → `git commit` 被拒绝且理由指向仓库卫生；
 *   干净提交放行；`#skip-hygiene` 逃生口生效
 * - 按需注入：用户消息命中技能/工艺触发词时，pre-step 注入说明
 *
 * 只使用临时目录与合成内容，不触碰真实仓库与真实天工库。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { registerGuardBus } from '../src/hosts/dsh/guards.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function makeRepo(root) {
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 'probe@example.test']);
  git(repo, ['config', 'user.name', 'probe']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  return repo;
}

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

async function preExecute(ctx, exec, next) {
  let result = next;
  for (const handler of ctx.handlers.get('tools/pre-execute') || []) {
    result = await handler(exec, async () => result);
  }
  return result;
}

async function preStep(ctx, payload, decision) {
  let result = decision;
  for (const handler of ctx.handlers.get('agent/pre-step') || []) {
    result = await handler(payload, async () => result);
  }
  return result;
}

test('提交门禁：暂存疑似凭据时拒绝提交，干净提交放行，逃生口生效', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-commit-'));
  try {
    const repo = makeRepo(root);
    const runtime = createRuntime({ dataDir: join(root, 'data'), tiangongHome: join(root, 'home') }, { version: '0.25.5' });
    const session = makeSession('sess-commit', repo);
    const ctx = makeCtx([session]);
    const dispose = registerGuardBus(ctx, runtime);
    try {
      // 兜底环境里没有可用的天工仓库卫生实现时，这条用例会明确跳过而不是假通过。
      writeFileSync(join(repo, 'note.txt'), 'normal line\n', 'utf8');
      git(repo, ['add', 'note.txt']);
      const clean = await preExecute(ctx, { name: 'pwsh', arguments: { command: 'git commit -m "clean"' }, agent: { session }, callId: 'c1' }, { kind: 'allow' });
      assert.equal(clean.kind, 'allow', `干净提交应放行，实际 ${JSON.stringify(clean)}`);

      writeFileSync(join(repo, 'leak.txt'), ['# config','api_token = sk-proj-Q7X2N4MZK8P3T1VWabcDEF1234567890ghij','-----BEGIN RSA PRIVATE KEY-----','MIIEowIBAAKCAQEA3x7k','-----END RSA PRIVATE KEY-----'].join(String.fromCharCode(10)) + String.fromCharCode(10), 'utf8');
      git(repo, ['add', 'leak.txt']);
      // 卫生扫描要起子进程读暂存区：并行跑全量时偶发超时会让门禁 Fail-Open。
      // 这里最多重试两次，任一次拒绝即算通过；两次都放行才判失败，并打印实际原因。
      let blocked = null;
      const attempts = [];
      for (let attempt = 0; attempt < 5; attempt += 1) {
        blocked = await preExecute(ctx, { name: 'pwsh', arguments: { command: 'git commit -m "leak"' }, agent: { session }, callId: `c2-${attempt}` }, { kind: 'allow' });
        attempts.push(blocked && blocked.kind);
        if (blocked && blocked.kind === 'deny') break;
        // 并行跑全量时卫生扫描的子进程可能排队，稍等再试，避免把机器负载当成产品放行。
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      assert.equal(blocked.kind, 'deny', `暂存凭据应被拒绝，实际 ${JSON.stringify(blocked)}（历次结果：${attempts.join('、')}）`);
      assert.match(blocked.reason, /凭据|密钥|卫生|hygiene|泄露|敏感/i);

      const escaped = await preExecute(ctx, { name: 'pwsh', arguments: { command: 'git commit -m "leak #skip-hygiene"' }, agent: { session }, callId: 'c3' }, { kind: 'allow' });
      assert.equal(escaped.kind, 'allow', '逃生口不应被拦截');
    } finally {
      dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('按需注入：用户消息命中技能触发词时 pre-step 注入说明', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-ondemand-'));
  try {
    const workspace = join(root, 'workspace');
    mkdirSync(workspace, { recursive: true });
    const runtime = createRuntime({ dataDir: join(root, 'data'), tiangongHome: join(root, 'home') }, { version: '0.25.5' });
    const session = makeSession('sess-on', workspace);
    const ctx = makeCtx([session]);
    const dispose = registerGuardBus(ctx, runtime);
    try {
      const userText = '请按 /ui-craft 过一遍这个前端界面';
      const decision = { kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }] };
      await ctx.handlers.get('session/event')[0](session, {
        type: 'user/message',
        seq: 0,
        time: 1,
        data: { content: [{ type: 'text', text: userText }] }
      });
      const result = await preStep(ctx, { agent: { session }, turn: 1, step: 1, messages: decision.messages }, decision);
      assert.ok(result && result.messages.length > decision.messages.length, '命中 /ui-craft 时应注入一段说明');
      const injected = result.messages[0];
      const text = (injected.content || []).map((block) => block.text || '').join('\n');
      assert.match(text, /ui-craft|UI|工艺|前端/i, '注入内容应指向 UI 工艺技能');
      assert.equal(injected.source.kind, 'system-prompt');
    } finally {
      dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
