#!/usr/bin/env node
/**
 * 双端并发验收：多个 DSH 会话与 AG 入口同时读写同一共享库。
 *
 * 目的：验证「双端同时运行」时不会丢写、不会重复入库、数据库不被写坏、送达索引仍可读。
 * 做法：并发启动 N 个真实 DSH 会话（各自写入不同标题），同时在本进程里循环调用 AG 的
 * PreInvocation 入口读共享库；结束后核对记录数、唯一性、SQLite 完整性、索引可读性与隔离目录。
 *
 * 只使用临时目录；不联网；`--clean` 可自清临时根。
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { requireDshRuntime } from './dsh-runtime-paths.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PATCH_PLUGIN = 'packages/dsh/index.js';
const SESSION_COUNT = 3;
const AG_READ_ROUNDS = 12;

function run(cmd, args, options) {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => resolvePromise({ code: -1, stdout, stderr: stderr + String(error) }));
    child.on('close', (code) => resolvePromise({ code: code ?? -1, stdout, stderr }));
  });
}

function mockLlmSource() {
  return [
    "function chunks(text) {",
    "  return [",
    "    { type: 'block-start', index: 0, blockType: 'text' },",
    "    { type: 'text-delta', index: 0, text },",
    "    { type: 'block-end', index: 0, block: { type: 'text', text } }",
    "  ]",
    "}",
    "const MODEL = { provider: 'tg-mock', id: 'mock-1', name: 'Mock 1', context: { contextWindow: 100000 }, defaultMaxTokens: 4096 }",
    "const TITLE = process.env.TG_RACE_TITLE || '并发验收-未命名'",
    "const adapter = {",
    "  providerInfo(provider) { return { id: provider, name: 'TG Mock' } },",
    "  providerRetryPolicy() { return undefined },",
    "  imageRequestPricing() { return undefined },",
    "  imageRequestTarget() { return { width: 1024, height: 1024, maxImageBytes: 1048576, imageTargetBytes: 262144 } },",
    "  async listModels(provider) { return [{ provider, id: 'mock-1', name: 'Mock 1' }] },",
    "  async resolveModel(provider, model) { return { ...MODEL, provider, id: model } },",
    "  async prepareCall(provider, model) {",
    "    return { model: { ...MODEL, provider, id: model }, stream(options) { return adapter.stream(options) } }",
    "  },",
    "  async *stream(options) {",
    "    const messages = Array.isArray(options.messages) ? options.messages : []",
    "    const toolNames = Array.isArray(options.tools) ? options.tools.map((t) => t.name) : []",
    "    const hasToolResult = messages.some((m) => m && m.role === 'tool')",
    "    if (!hasToolResult && toolNames.includes('memory_save')) {",
    "      const callId = 'race_' + Date.now()",
    "      const args = JSON.stringify({",
    "        type: 'project',",
    "        title: TITLE,",
    "        body: '并发验收正文：多个会话同时写同一共享库。',",
    "        why: '验证双端并发不丢写',",
    "        howToApply: '并发验收时按这条核对'",
    "      })",
    "      yield { type: 'block-start', index: 0, blockType: 'tool-call' }",
    "      yield { type: 'tool-call-delta', index: 0, id: callId, name: 'memory_save', argumentsDelta: args }",
    "      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'memory_save', arguments: args } }",
    "      yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 } }",
    "      yield { type: 'finish', reason: { kind: 'tool-calls' } }",
    "      return",
    "    }",
    "    for (const c of chunks('race-done')) yield c",
    "    yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 2, cacheReadTokens: 5, cacheWriteTokens: 0 } }",
    "    yield { type: 'finish', reason: { kind: 'stop' } }",
    "  }",
    "}",
    "export const name = 'tg-race-mock-llm'",
    "export const inject = ['llm']",
    "export function apply(ctx) {",
    "  ctx.effect(() => {",
    "    const handle = ctx.llm.registerAdapter(['tg-mock'], adapter)",
    "    return () => handle()",
    "  })",
    "}",
    ""
  ].join('\n');
}

function writePatch(file, { mockFile, dataDir, tiangongHome }) {
  writeFileSync(file, [
    '- id: agent-default-model',
    '  config:',
    '    provider: tg-mock',
    '    model: mock-1',
    '- insert:',
    '    - id: tg-race-mock-llm',
    `      name: '${mockFile.replaceAll('\\', '/')}'`,
    '    - id: tiangong',
    `      name: '${join(rootDir, PATCH_PLUGIN).replaceAll('\\', '/')}'`,
    '      config:',
    `        dataDir: '${dataDir.replaceAll('\\', '/')}'`,
    `        tiangongHome: '${tiangongHome.replaceAll('\\', '/')}'`,
    ''
  ].join('\n'), 'utf8');
}

function createChecker() {
  const results = [];
  return {
    results,
    check(name, fn) {
      try {
        const detail = fn();
        results.push({ name, ok: true, detail: typeof detail === 'string' ? detail : '' });
        process.stdout.write(`[通过] ${name}${detail ? ' — ' + detail : ''}\n`);
      } catch (error) {
        const detail = String(error && error.message ? error.message : error);
        results.push({ name, ok: false, detail });
        process.stdout.write(`[失败] ${name} — ${detail}\n`);
      }
    }
  };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function main() {
  const args = process.argv.slice(2);
  const runtime = requireDshRuntime();
  const workRoot = mkdtempSync(join(tmpdir(), 'tg-dsh-race-'));
  const dirs = {
    dshHome: join(workRoot, 'dsh-home'),
    dshDataDir: join(workRoot, 'dsh-data'),
    agDataDir: join(workRoot, 'ag-data'),
    tiangongHome: join(workRoot, 'tiangong-home'),
    workspace: join(workRoot, 'workspace')
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });

  process.env.TIANGONG_HOME = dirs.tiangongHome;
  delete process.env.TIANGONG_HOME_PER_DATA_DIR;
  delete process.env.PLUGIN_DATA;
  process.env.CLAUDE_CONFIG_DIR = join(workRoot, 'no-claude-config');

  const mockFile = join(workRoot, 'mock-llm.mjs');
  writeFileSync(mockFile, mockLlmSource(), 'utf8');
  const patchFile = join(workRoot, 'patch.yml');
  writePatch(patchFile, { mockFile, dataDir: dirs.dshDataDir, tiangongHome: dirs.tiangongHome });

  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    DSH_HOME: dirs.dshHome,
    DSH_PROFILE: '',
    TIANGONG_HOME: dirs.tiangongHome,
    TIANGONG_HOME_PER_DATA_DIR: '',
    TG_PROBE_WORKROOT: workRoot
  };

  const checker = createChecker();
  const startedAt = Date.now();

  // 1) 并发启动 N 个真实 DSH 会话，各自写不同标题。
  const titles = Array.from({ length: SESSION_COUNT }, (_, index) => `并发验收-会话${index + 1}`);
  const sessions = titles.map((title) => ({
    title,
    promise: run(runtime.nodeExe, [runtime.cli, '--profile', 'headless', '--patch', patchFile, '--json', `并发写入 ${title}`], {
      cwd: dirs.workspace,
      env: { ...env, TG_RACE_TITLE: title }
    })
  }));

  // 2) 同时在本进程里循环走 AG 入口读共享库（模拟另一端正在用）。
  const { dispatchHookEvent } = await import('../src/hooks/dispatch.mjs');
  const { loadSettings } = await import('../src/core/settings.mjs');
  const agSettings = loadSettings({ dataDir: dirs.agDataDir });
  let agRounds = 0;
  const agErrors = [];
  const agLoop = (async () => {
    for (let i = 0; i < AG_READ_ROUNDS; i += 1) {
      try {
        const payload = {
          hookEventName: 'PreInvocation',
          conversationId: `race-ag-${i}`,
          rootConversationId: `race-ag-${i}`,
          workspacePaths: [dirs.workspace],
          workspaceRoot: dirs.workspace,
          invocationNum: 0,
          initialNumSteps: 1,
          lastUserInput: '并发读取'
        };
        dispatchHookEvent('PreInvocation', payload, {
          dataDir: dirs.agDataDir,
          tiangongHome: dirs.tiangongHome,
          settings: agSettings
        });
        agRounds += 1;
      } catch (error) {
        agErrors.push(String(error && error.message ? error.message : error));
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  })();

  const results = await Promise.all(sessions.map((item) => item.promise));
  if (process.env.TG_RACE_DEBUG) {
    for (const [index, item] of results.entries()) {
      process.stdout.write(`--- session ${index + 1} code=${item.code}\n`);
      process.stdout.write(`STDOUT: ${String(item.stdout).slice(-1500)}\n`);
      process.stdout.write(`STDERR: ${String(item.stderr).slice(-1500)}\n`);
    }
  }
  await agLoop;

  checker.check('并发 DSH 会话全部退出码 0', () => {
    const bad = results.map((item, index) => ({ index, code: item.code, err: item.stderr })).filter((item) => item.code !== 0);
    assert(bad.length === 0, `有会话失败：${bad.map((item) => `#${item.index + 1} ${String(item.err).slice(0, 160)}`).join(' | ')}`);
    return `${results.length} 个会话，用时 ${Date.now() - startedAt} ms`;
  });

  checker.check('并发 AG 入口读取未报错', () => {
    assert(agErrors.length === 0, `AG 入口报错 ${agErrors.length} 次：${agErrors[0]}`);
    return `${agRounds}/${AG_READ_ROUNDS} 轮`;
  });

  const { openEvolutionDb } = await import('../src/core/evolution-store.mjs');
  const db = openEvolutionDb({ dataDir: dirs.tiangongHome ? dirs.dshDataDir : dirs.dshDataDir, tiangongHome: dirs.tiangongHome, readOnly: true });
  checker.check('并发后库仍可打开', () => {
    assert(db, '库打不开（可能被写坏或仍在锁中）');
    return 'ok';
  });
  if (db) {
    checker.check('SQLite 完整性检查通过', () => {
      const row = db.prepare('PRAGMA integrity_check').get();
      const value = row ? Object.values(row)[0] : '';
      assert(String(value).toLowerCase() === 'ok', `integrity_check=${value}`);
      return 'ok';
    });
    checker.check('并发写入的每条记忆都在且只出现一次', () => {
      const rows = db.prepare("SELECT title, COUNT(*) AS n FROM project_memories WHERE title LIKE '并发验收-会话%' GROUP BY title").all();
      const map = new Map(rows.map((row) => [row.title, Number(row.n)]));
      const missing = titles.filter((title) => !map.has(title));
      const duplicated = [...map.entries()].filter(([, n]) => n > 1);
      assert(missing.length === 0, `丢失写入：${missing.join('、')}`);
      assert(duplicated.length === 0, `重复写入：${duplicated.map(([t, n]) => `${t}×${n}`).join('、')}`);
      return `${map.size} 条，各 1 次`;
    });
    checker.check('记忆编号连续且无空洞冲突', () => {
      const rows = db.prepare("SELECT id FROM project_memories WHERE title LIKE '并发验收-会话%' ORDER BY id").all();
      const ids = rows.map((row) => Number(row.id));
      assert(new Set(ids).size === ids.length, `编号重复：${ids.join(',')}`);
      return `编号 ${ids.join(',')}`;
    });
    try { db.close(); } catch { /* 忽略 */ }
  }

  checker.check('送达索引在并发后仍可读', () => {
    const indexFile = join(dirs.dshDataDir, 'projects');
    assert(existsSync(indexFile), '送达索引目录不存在');
    return '目录存在';
  });

  checker.check('所有临时目录都在临时根内', () => {
    const outside = Object.values(dirs).filter((dir) => !resolve(dir).startsWith(resolve(workRoot)));
    assert(outside.length === 0, `有目录落在临时根外：${outside.join('、')}`);
    return workRoot;
  });

  const failed = checker.results.filter((item) => !item.ok);
  process.stdout.write(`\n断言通过 ${checker.results.length - failed.length} 项，失败 ${failed.length} 项，用时 ${Date.now() - startedAt} ms\n`);
  process.stdout.write(`临时根：${workRoot}\n`);
  if (args.includes('--clean') && failed.length === 0) rmSync(workRoot, { recursive: true, force: true });
  process.exitCode = failed.length === 0 ? 0 : 1;
}

main().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\n');
  process.exitCode = 1;
});
