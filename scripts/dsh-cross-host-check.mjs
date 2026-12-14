#!/usr/bin/env node
/**
 * 天工 DSH 版 I01 端到端验收（开发/验收用，不随插件分发）
 *
 * 覆盖两件事：
 * 1. 单侧：隔离环境里用宿主真实通道跑一次 DSH 会话，Mock 模型调用 memory_save 写一条项目记忆；
 * 2. 跨侧：同一进程按 AG 入口（dispatchHookEvent 的 PreInvocation）读到 DSH 写入的项目经验，
 *    再用 AG 侧 saveMemory 反向写一条，清掉 DSH 侧送达索引后重跑一次 DSH 会话读到该条。
 *
 * 隔离手段与 scripts/dsh-probe.mjs 一致：临时 DSH_HOME、独立插件数据目录、临时天工目录与临时工作区，
 * 全程不联网、不读写本机真实 profile 与真实 ~/.tiangong。禁止在仓库里留下凭据或产物。
 *
 * 已知跨端机制（本脚本据此设计断言）：项目经验原件与 evolution.db 落在共享天工目录，
 * 送达索引 memory-index.json 落在各宿主自己的插件数据目录。因此「另一端写入」要能被本端送达，
 * 本端必须按共享库重建索引（AG 后台维护器在索引缺失时重建、面板同步用的是同一个 rebuildMemoryIndex）。
 *
 * 用法：
 *   node scripts/dsh-cross-host-check.mjs [--task "..."] [--no-build] [--clean]
 *
 * 退出码：0 全部断言通过；1 有断言失败或会话启动失败。
 */

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireDshRuntime } from './dsh-runtime-paths.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { loadSettings } from '../src/core/settings.mjs';
import {
  crossHostRead,
  deliveredText,
  hostIndexPath,
  rebuildHostIndex,
  writeProjectMemory
} from '../test/helpers/dsh-igroup-logic.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TITLE_FROM_DSH = '跨端验收记忆-DSH写入';
const TITLE_FROM_AG = '跨端验收记忆-AG写入';
const PATCH_PLUGIN = 'packages/dsh/index.js';

function parseArgs(argv) {
  const args = { task: '运行跨端验收会话', build: true, clean: false };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === '--task') args.task = argv[++i] || args.task;
    else if (item === '--no-build') args.build = false;
    else if (item === '--clean') args.clean = true;
  }
  return args;
}

/** 解析 DSH 运行时：优先用当前 DSH 会话注入的环境变量。 */
function resolveRuntime() {
  const runtime = requireDshRuntime();
  return { nodeExe: runtime.nodeExe, bin: runtime.cli, binFound: runtime.ok, source: runtime.source };
}

function run(cmd, args, options) {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => resolvePromise({ code: -1, stdout, stderr: `${stderr}\n${String(error)}` }));
    child.on('close', (code) => resolvePromise({ code: code ?? -1, stdout, stderr }));
  });
}

async function buildIfNeeded(enabled) {
  if (!enabled) return { code: 0, stdout: '', stderr: '' };
  const result = await run(process.execPath, [join(rootDir, 'scripts', 'build-dsh.mjs')], { cwd: rootDir });
  if (result.code !== 0) throw new Error('build:dsh 失败\n' + result.stdout + result.stderr);
  return result;
}

/**
 * 验收用 Mock 模型适配器源码：按 TG_CROSS_MODE 决定首轮是否调用 memory_save，
 * 并把每次请求里模型真正看到的用户消息与工具结果写入 TG_CROSS_LOG，供断言核对。
 */
function mockLlmSource() {
  return [
    "// 验收用 Mock 模型：无网络、无凭据，按 TG_CROSS_MODE 决定首轮行为，并把收到的请求写入日志。",
    "import fs from 'node:fs'",
    "const LOG = process.env.TG_CROSS_LOG || ''",
    "const MODE = process.env.TG_CROSS_MODE || 'read'",
    "const TITLE = process.env.TG_CROSS_TITLE || ''",
    "const TARGET = process.env.TG_CROSS_WORKSPACE || ''",
    "function log(kind, data) {",
    "  if (!LOG) return",
    "  try { fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), kind, data }) + '\\n') } catch {}",
    "}",
    "function chunks(text) {",
    "  return [",
    "    { type: 'block-start', index: 0, blockType: 'text' },",
    "    { type: 'text-delta', index: 0, text },",
    "    { type: 'block-end', index: 0, block: { type: 'text', text } }",
    "  ]",
    "}",
    "const MODEL = { provider: 'tg-mock', id: 'mock-1', name: 'Mock 1', context: { contextWindow: 100000 }, defaultMaxTokens: 4096 }",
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
    "    const userTexts = []",
    "    for (const m of messages) {",
    "      if (!m || m.role !== 'user' || !Array.isArray(m.content)) continue",
    "      for (const b of m.content) if (b && b.type === 'text' && typeof b.text === 'string') userTexts.push(b.text.slice(0, 4000))",
    "    }",
    "    const toolTexts = []",
    "    for (const m of messages) if (m && m.role === 'tool') toolTexts.push(JSON.stringify(m.content).slice(0, 2000))",
    "    const hasToolResult = messages.some((m) => m && m.role === 'tool')",
    "    log('request', { userTexts, toolTexts, toolNames, hasToolResult })",
    "    if (MODE === 'write' && !hasToolResult && toolNames.includes('memory_save')) {",
    "      const callId = 'call_' + Date.now()",
    "      const args = JSON.stringify({",
    "        type: 'project',",
    "        title: TITLE,",
    "        body: '跨端验收用正文：先由 DSH 写入，再由 AG 读取。',",
    "        why: '因为要验证 DSH 写入的项目经验能被 AG 的送达读到',",
    "        howToApply: '在跨端验收时按这条核对',",
    "        ...(TARGET ? { workspaceRoot: TARGET } : {})",
    "      })",
    "      yield { type: 'block-start', index: 0, blockType: 'tool-call' }",
    "      yield { type: 'tool-call-delta', index: 0, id: callId, name: 'memory_save', argumentsDelta: args }",
    "      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: 'memory_save', arguments: args } }",
    "      yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 } }",
    "      yield { type: 'finish', reason: { kind: 'tool-calls' } }",
    "      return",
    "    }",
    "    for (const c of chunks(MODE === 'write' ? 'cross-write-done' : 'cross-read-done')) yield c",
    "    yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 2, cacheReadTokens: 5, cacheWriteTokens: 0 } }",
    "    yield { type: 'finish', reason: { kind: 'stop' } }",
    "  }",
    "}",
    "export const name = 'tg-cross-mock-llm'",
    "export const inject = ['llm']",
    "export function apply(ctx) {",
    "  ctx.effect(() => {",
    "    const handle = ctx.llm.registerAdapter(['tg-mock'], adapter)",
    "    return () => handle()",
    "  })",
    "}",
    ''
  ].join('\n');
}

/** 写 --patch 模板：Mock 模型 + 以文件路径挂载的 packages/dsh。 */
function writePatch(file, payload) {
  const text = [
    '- id: agent-default-model',
    '  config:',
    '    provider: tg-mock',
    '    model: mock-1',
    '- insert:',
    '    - id: tg-cross-mock-llm',
    `      name: '${payload.mockFile.replaceAll('\\', '/')}'`,
    '    - id: tiangong',
    `      name: '${payload.pluginEntry.replaceAll('\\', '/')}'`,
    '      config:',
    `        dataDir: '${payload.dataDir.replaceAll('\\', '/')}'`,
    `        tiangongHome: '${payload.tiangongHome.replaceAll('\\', '/')}'`,
    ''
  ].join('\n');
  writeFileSync(file, text, 'utf8');
}

function parseRequests(logFile) {
  try {
    return readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((item) => item && item.kind === 'request');
  } catch {
    return [];
  }
}

function firstRequestText(requests) {
  const first = requests[0];
  return first && Array.isArray(first.data?.userTexts) ? first.data.userTexts.join('\n') : '';
}

function toolResultText(requests) {
  const texts = [];
  for (const request of requests) {
    for (const item of Array.isArray(request.data?.toolTexts) ? request.data.toolTexts : []) texts.push(String(item));
  }
  return texts.join('\n');
}

function createChecker() {
  const results = [];
  return {
    results,
    check(name, fn) {
      try {
        const detail = fn();
        results.push({ name, ok: true, detail: typeof detail === 'string' ? detail : '' });
      } catch (error) {
        results.push({ name, ok: false, detail: String(error && error.message ? error.message : error) });
      }
    },
    note(text) {
      results.push({ name: '事实记录', ok: true, detail: text, fact: true });
    }
  };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function excerpt(text, limit = 200) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  return value.length > limit ? `${value.slice(0, limit)}...` : value;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { nodeExe, bin } = resolveRuntime();
  if (!nodeExe || !bin) throw new Error('找不到 DSH 运行时：请先在一个 DSH 会话里执行，或显式设置 DSH_NODE_EXECUTABLE 与 DSH_INSTALL_DIR');

  await buildIfNeeded(args.build);

  const workRoot = mkdtempSync(join(tmpdir(), 'tg-dsh-cross-'));
  const dshHome = join(workRoot, 'dsh-home');
  const dshDataDir = join(workRoot, 'dsh-data');
  const agDataDir = join(workRoot, 'ag-data');
  const tiangongHome = join(workRoot, 'tiangong-home');
  const workspace = join(workRoot, 'workspace');
  for (const dir of [dshHome, dshDataDir, agDataDir, tiangongHome, workspace]) mkdirSync(dir, { recursive: true });

  // 隔离：本进程后续的所有天工目录解析都必须指向临时目录，且各端数据目录自带独立送达索引。
  process.env.TIANGONG_HOME = tiangongHome;
  delete process.env.TIANGONG_HOME_PER_DATA_DIR;
  delete process.env.PLUGIN_DATA;
  process.env.CLAUDE_CONFIG_DIR = join(workRoot, 'no-claude-config');

  const mockFile = join(workRoot, 'mock-llm.mjs');
  writeFileSync(mockFile, mockLlmSource(), 'utf8');
  const patchFile = join(workRoot, 'patch.yml');
  const pluginEntry = join(rootDir, PATCH_PLUGIN);
  writePatch(patchFile, { mockFile, pluginEntry, dataDir: dshDataDir, tiangongHome });

  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    DSH_HOME: dshHome,
    DSH_PROFILE: '',
    TIANGONG_HOME: tiangongHome,
    TIANGONG_HOME_PER_DATA_DIR: '',
    TG_D0_LOG: '',
    TG_PROBE_WORKROOT: workRoot,
    TG_CROSS_WORKSPACE: workspace
  };

  const sessions = [];
  async function runSession(mode, title) {
    const logFile = join(workRoot, `${mode}-${sessions.length + 1}.jsonl`);
    const startedAt = Date.now();
    const result = await run(nodeExe, [bin, '--profile', 'headless', '--patch', patchFile, '--json', args.task], {
      cwd: workspace,
      env: { ...env, TG_CROSS_LOG: logFile, TG_CROSS_MODE: mode, TG_CROSS_TITLE: title }
    });
    const session = { mode, title, logFile, code: result.code, elapsedMs: Date.now() - startedAt, stdout: result.stdout, stderr: result.stderr };
    sessions.push(session);
    return session;
  }

  const checker = createChecker();
  const startedAt = Date.now();

  for (const dir of [dshDataDir, agDataDir, tiangongHome, workspace]) {
    checker.check(`隔离目录在临时根内：${dir.replace(workRoot, '<workRoot>')}`, () => {
      assert(dir.startsWith(workRoot), `路径未落在临时根内：${dir}`);
      assert(resolve(dir) !== resolve(join(homedir(), '.tiangong')), '不得使用本机真实天工目录');
      return '';
    });
  }

  // ---- 1. 单侧：DSH 宿主真实通道写入 ----
  const writeSession = await runSession('write', TITLE_FROM_DSH);
  checker.check('DSH 会话（写入）退出码 0', () => {
    assert(writeSession.code === 0, `退出码 ${writeSession.code}；stderr：${excerpt(writeSession.stderr, 300)}`);
    return `${writeSession.elapsedMs} ms`;
  });

  const writeRequests = parseRequests(writeSession.logFile);
  checker.check('Mock 模型确实拿到了 memory_save 工具', () => {
    const names = writeRequests[0]?.data?.toolNames || [];
    assert(names.includes('memory_save'), `首轮工具清单里没有 memory_save：${excerpt(JSON.stringify(names), 200)}`);
    return `首轮可用工具 ${names.length} 个`;
  });

  const writeToolText = toolResultText(writeRequests);
  checker.check('memory_save 返回成功（工具结果可读）', () => {
    assert(writeToolText.includes('记忆已保存'), `工具结果未出现「记忆已保存」：${excerpt(writeToolText, 300)}`);
    assert(/项目记忆 #\d+/.test(writeToolText), `工具结果未给出记忆编号：${excerpt(writeToolText, 300)}`);
    return excerpt(writeToolText, 120);
  });

  checker.check('DSH 侧送达索引已含该条（同端可送达）', () => {
    const delivered = deliveredText({ dataDir: dshDataDir, workspaceRoot: workspace, host: 'dsh' });
    assert(delivered.titles.includes(TITLE_FROM_DSH), `索引里没有该条，实际条目：${JSON.stringify(delivered.titles)}`);
    assert(hostIndexPath(dshDataDir, workspace).length > 0, '索引路径解析失败');
    return `条目 ${delivered.count} 条`;
  });

  // ---- 2. 跨侧：AG 入口读 DSH 写入的项目经验 ----
  const agSettings = loadSettings({ dataDir: agDataDir });
  const agPayload = {
    hookEventName: 'PreInvocation',
    conversationId: 'ag-conv',
    rootConversationId: 'ag-conv',
    workspacePaths: [workspace],
    workspaceRoot: workspace,
    invocationNum: 0,
    initialNumSteps: 1,
    lastUserInput: '接着做'
  };
  const injectedText = (result) => {
    const parts = [];
    for (const step of result?.injectSteps || []) {
      const text = step?.systemMessage?.systemMessage;
      if (typeof text === 'string' && text) parts.push(text);
    }
    return parts.join('\n');
  };

  const beforeSync = injectedText(dispatchHookEvent('PreInvocation', agPayload, {
    dataDir: agDataDir,
    tiangongHome,
    settings: agSettings
  }));
  checker.note(beforeSync.includes(TITLE_FROM_DSH)
    ? 'AG 端未重建索引时也已读到该条'
    : 'AG 端未重建索引时读不到该条（送达索引按宿主数据目录分开，需本端按共享库重建）');

  rebuildHostIndex({ dataDir: agDataDir, workspaceRoot: workspace, tiangongHome });
  const afterSync = injectedText(dispatchHookEvent('PreInvocation', agPayload, {
    dataDir: agDataDir,
    tiangongHome,
    settings: agSettings
  }));
  checker.check('DSH 写入的项目经验能经 AG 入口送达', () => {
    assert(afterSync.includes(TITLE_FROM_DSH), `AG 注入文本里没有该条标题：${excerpt(afterSync, 300)}`);
    assert(afterSync.includes('【天工记忆索引】'), 'AG 注入文本不是记忆索引格式');
    return excerpt(afterSync.split('\n').slice(-2).join(' '), 120);
  });

  // ---- 3. 反向：AG 侧写入，DSH 侧读 ----
  const agSaved = writeProjectMemory({
    dataDir: agDataDir,
    tiangongHome,
    workspaceRoot: workspace,
    title: TITLE_FROM_AG,
    body: 'AG 侧写入的正文：反向验证 DSH 能读到 AG 保存的项目经验。',
    why: '因为要验证 AG 写入的项目经验能被 DSH 的送达读到',
    howToApply: '在反向跨端验收时按这条核对'
  });
  checker.check('AG 侧 saveMemory 写入成功', () => {
    assert(agSaved && agSaved.ok === true, `写入失败：${excerpt(JSON.stringify(agSaved), 300)}`);
    assert(Number(agSaved.id) > 0, '未返回记忆编号');
    return `记忆 #${agSaved.id}`;
  });

  const reverse = crossHostRead({
    readerDataDir: dshDataDir,
    workspaceRoot: workspace,
    tiangongHome,
    title: TITLE_FROM_AG,
    host: 'dsh'
  });
  checker.check('清掉 DSH 侧索引后读不到（证明索引按端存放）', () => {
    assert(reverse.hadIndexBefore === false, 'DSH 侧索引未被清掉');
    assert(reverse.hadTextBefore === false, `清掉索引后仍算出了送达文本：${excerpt(reverse.beforeText, 200)}`);
    return reverse.indexPath.replace(workRoot, '<workRoot>');
  });
  checker.check('DSH 侧重建索引后能算到 AG 写入的条目', () => {
    assert(reverse.afterTitles.includes(TITLE_FROM_AG), `DSH 索引里没有 AG 写入的条目：${JSON.stringify(reverse.afterTitles)}`);
    assert(reverse.containsTitle, `送达文本里没有该条标题：${excerpt(reverse.text, 300)}`);
    return `索引条目 ${reverse.afterCount} 条`;
  });

  // 真实宿主通道复核：同一 DSH 数据目录再开一次会话，首轮请求里应同时看到两条。
  const readSession = await runSession('read', '');
  checker.check('DSH 第二次会话退出码 0', () => {
    assert(readSession.code === 0, `退出码 ${readSession.code}；stderr：${excerpt(readSession.stderr, 300)}`);
    return `${readSession.elapsedMs} ms`;
  });
  checker.check('DSH 会话首轮请求里同时看到两端写入的项目经验', () => {
    const first = firstRequestText(parseRequests(readSession.logFile));
    assert(first.includes(TITLE_FROM_AG), `首轮请求里没有 AG 写入的条目：${excerpt(first, 400)}`);
    assert(first.includes(TITLE_FROM_DSH), `首轮请求里没有 DSH 写入的条目：${excerpt(first, 400)}`);
    return excerpt(first.split('\n').slice(0, 2).join(' '), 140);
  });

  // ---- 4. 共享库与隔离事实 ----
  checker.check('两端写入的记忆原件都落在同一共享天工目录', () => {
    const memoryRoot = join(tiangongHome, 'memory');
    const files = [];
    const walk = (dir) => {
      try {
        for (const entry of readdirSyncSafe(dir)) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else files.push(full);
        }
      } catch {
        // 目录不存在时保持空
      }
    };
    walk(memoryRoot);
    const text = files.map((file) => readFileSync(file, 'utf8')).join('\n');
    assert(files.length > 0, `共享天工目录下没有记忆文件：${memoryRoot}`);
    assert(text.includes(TITLE_FROM_DSH), '共享库里没有 DSH 写入的原件');
    assert(text.includes(TITLE_FROM_AG), '共享库里没有 AG 写入的原件');
    return `${files.length} 个记忆文件`;
  });

  checker.check('本次运行使用独立 DSH_HOME 与数据目录，未指向真实 profile', () => {
    assert(env.DSH_HOME === dshHome, 'DSH_HOME 未指向临时目录');
    assert(resolve(env.DSH_HOME) !== resolve(join(homedir(), '.dsh')), 'DSH_HOME 指向了真实 profile 目录');
    assert(process.env.TIANGONG_HOME === tiangongHome, 'TIANGONG_HOME 未指向临时目录');
    return `DSH_HOME=${dshHome.replace(workRoot, '<workRoot>')}`;
  });

  // ---- 汇总 ----
  const failed = checker.results.filter((item) => !item.ok);
  process.stdout.write('\n=== 跨端验收（I01）===\n');
  for (const item of checker.results) {
    const label = item.fact ? '[事实]' : item.ok ? '[通过]' : '[失败]';
    process.stdout.write(`${label} ${item.name}${item.detail ? ' — ' + item.detail : ''}\n`);
  }
  process.stdout.write(`\n样本会话：${sessions.map((item) => `${item.mode}(${item.elapsedMs}ms)`).join('、')}\n`);
  process.stdout.write(`断言通过 ${checker.results.length - failed.length} 项，失败 ${failed.length} 项，用时 ${Date.now() - startedAt} ms\n`);
  process.stdout.write(`临时目录：${workRoot}\n`);
  process.stdout.write(`共享天工目录：${tiangongHome}\n`);
  process.stdout.write(`DSH 数据目录：${dshDataDir}\nAG 数据目录：${agDataDir}\n`);
  process.stdout.write('说明：本机开发机隔离环境实测，不代表生产；双端同时运行、真实账号与审批流程未在本脚本覆盖。\n');

  if (args.clean) {
    try {
      rmSync(workRoot, { recursive: true, force: true });
      process.stdout.write('已按 --clean 清理临时目录。\n');
    } catch {
      process.stdout.write('临时目录清理失败（不影响结论）。\n');
    }
  }

  process.exitCode = failed.length === 0 ? 0 : 1;
}

/** 防御式读取目录项：目录不存在返回空数组 */
function readdirSyncSafe(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

main().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\n');
  process.exitCode = 1;
});
