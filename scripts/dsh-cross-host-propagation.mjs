#!/usr/bin/env node
/**
 * 天工 DSH 版 I01 跨端传播验收（开发/验收用，不随插件分发）
 *
 * 补齐 scripts/dsh-cross-host-check.mjs 没覆盖的四类传播：审批、修订、停送、撤销，
 * 外加「只装了 DSH」的单宿主主流程。全部在隔离共享库里跑，逐条打印 [通过]/[失败]。
 *
 * 跨端机制（本脚本据此设计断言）：
 * - 记忆原件（~/<天工目录>/memory）与 evolution.db 落在共享天工目录，两端读的是同一份库；
 * - 送达索引 projects/<工作区哈希>/memory-index.json 按宿主数据目录分开存放，是派生缓存；
 * - 所以「另一端改了库」要能被本端送达，本端必须按共享库重建索引：
 *   AG 侧用共享的 rebuildMemoryIndex（后台维护器与面板同步同款入口），
 *   DSH 侧用 src/hosts/dsh/memory-index-sync.mjs 的 ensureMemoryIndex（宿主真实通道）。
 *
 * 隔离（严格执行）：
 * - 临时 DSH_HOME、DSH 数据目录、AG 数据目录、临时共享天工目录、临时工作区都在同一个临时根下；
 * - 每个目录在创建时与使用前都要断言落在临时根内，且不等于本机真实 ~/.tiangong 与真实 DSH profile；
 * - 不联网；结束打印临时根，--clean 时自清。
 *
 * 用法：
 *   node scripts/dsh-cross-host-propagation.mjs [--no-build] [--clean] [--task "..."]
 *
 * 退出码：0 全部断言通过；1 有断言失败（失败项写明期望与实际）。
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireDshRuntime } from './dsh-runtime-paths.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PATCH_PLUGIN = 'packages/dsh/index.js';

/** 贯穿全脚本的样本数据（全部为合成文本，不含任何真实凭据） */
const SAMPLE = Object.freeze({
  title: '跨端传播验收-修订前',
  titleAfterRevision: '跨端传播验收-修订后',
  body: '旧正文-BODY-OLD：跨端修订前的内容标记。',
  bodyAfterRevision: '新正文-BODY-NEW：跨端修订后的内容标记。',
  why: '因为要验证审批、修订、停送、撤销都能跨端传播',
  howToApply: '在跨端验收脚本里按编号核对',
  approvedTitle: '跨端传播验收-待审提案',
  approvedBody: '审批正文-BODY-APPROVED：审批通过后才应出现。',
  agTitle: '跨端传播验收-AG写入',
  agTitleRevised: '跨端传播验收-AG写入-模型修订',
  agBodyRevised: '模型在 DSH 会话里修订后的正文-MODEL-REVISED。'
});

function parseArgs(argv) {
  const args = { task: '运行跨端传播验收会话', build: true, clean: false };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === '--task') args.task = argv[++i] || args.task;
    else if (item === '--no-build') args.build = false;
    else if (item === '--clean') args.clean = true;
  }
  return args;
}

/** 解析 DSH 运行时：优先用当前 DSH 会话注入的环境变量（与 scripts/dsh-probe.mjs 一致） */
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

/**
 * 验收用 Mock 模型适配器源码：按 TG_XH_STEP 决定本轮做什么，并把每次请求里模型真正看到的内容写入日志。
 * - step=write：首轮调用 memory_save 写一条项目记忆；
 * - step=revise：首轮调用 memory_update（模拟 DSH 会话里的模型自查修订）；
 * - step=forget：首轮调用 memory_forget；
 * - 其余（read）：只回一句话，用于读取首轮开局送达。
 */
function mockLlmSource() {
  return [
    "// 验收用 Mock 模型：无网络、无凭据，按 TG_XH_STEP 决定首轮工具调用，并把收到的请求写入日志。",
    "import fs from 'node:fs'",
    "const LOG = process.env.TG_XH_LOG || ''",
    "const STEP = process.env.TG_XH_STEP || 'read'",
    "const TARGET = process.env.TG_XH_WORKSPACE || ''",
    "const MEMORY_ID = Number(process.env.TG_XH_MEMORY_ID || 0)",
    "const TITLE = process.env.TG_XH_TITLE || ''",
    "const TITLE_2 = process.env.TG_XH_TITLE2 || ''",
    "const BODY = process.env.TG_XH_BODY || ''",
    "const BODY_2 = process.env.TG_XH_BODY2 || ''",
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
    "function toolCall(name, args) {",
    "  const callId = 'call_' + Date.now()",
    "  const text = JSON.stringify(args)",
    "  return [",
    "    { type: 'block-start', index: 0, blockType: 'tool-call' },",
    "    { type: 'tool-call-delta', index: 0, id: callId, name, argumentsDelta: text },",
    "    { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name, arguments: text } },",
    "    { type: 'usage', usage: { inputTokens: 11, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 } },",
    "    { type: 'finish', reason: { kind: 'tool-calls' } }",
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
    "      for (const b of m.content) if (b && b.type === 'text' && typeof b.text === 'string') userTexts.push(b.text.slice(0, 8000))",
    "    }",
    "    const toolTexts = []",
    "    for (const m of messages) if (m && m.role === 'tool') toolTexts.push(JSON.stringify(m.content).slice(0, 3000))",
    "    const hasToolResult = messages.some((m) => m && m.role === 'tool')",
    "    log('request', { step: STEP, userTexts, toolTexts, toolNames, hasToolResult })",
    "    if (!hasToolResult) {",
    "      let items = null",
    "      if (STEP === 'write' && toolNames.includes('memory_save')) {",
    "        items = toolCall('memory_save', { type: 'project', title: TITLE, body: BODY, why: '因为要验证跨端传播', howToApply: '在跨端验收脚本里按编号核对', ...(TARGET ? { workspaceRoot: TARGET } : {}) })",
    "      } else if (STEP === 'revise' && toolNames.includes('memory_update')) {",
    "        items = toolCall('memory_update', { id: MEMORY_ID, title: TITLE_2, body: BODY_2, reason: '跨端传播验收：修订草案' })",
    "      } else if (STEP === 'forget' && toolNames.includes('memory_forget')) {",
    "        items = toolCall('memory_forget', { id: MEMORY_ID, reason: '跨端传播验收：停用草案' })",
    "      }",
    "      if (items) {",
    "        for (const item of items) yield item",
    "        return",
    "      }",
    "    }",
    "    for (const c of chunks('cross-step-done')) yield c",
    "    yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 2, cacheReadTokens: 5, cacheWriteTokens: 0 } }",
    "    yield { type: 'finish', reason: { kind: 'stop' } }",
    "  }",
    "}",
    "export const name = 'tg-xh-mock-llm'",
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

/** --patch 模板：Mock 模型 + 以文件路径挂载的 packages/dsh（数据目录指向本端） */
function writePatch(file, payload) {
  const text = [
    '- id: agent-default-model',
    '  config:',
    '    provider: tg-mock',
    '    model: mock-1',
    '- insert:',
    '    - id: tg-xh-mock-llm',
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

/** 一次会话里模型真正看到的用户消息（首轮优先；开局送达只出现在首轮） */
function requestUserText(requests, { firstOnly = false } = {}) {
  const picked = firstOnly ? requests.slice(0, 1) : requests;
  const parts = [];
  for (const request of picked) {
    for (const text of Array.isArray(request?.data?.userTexts) ? request.data.userTexts : []) parts.push(String(text));
  }
  return parts.join('\n');
}

/** 一次会话里全部工具结果（查 memory_save/update/forget 的回执） */
function requestToolText(requests) {
  const parts = [];
  for (const request of requests) {
    for (const text of Array.isArray(request?.data?.toolTexts) ? request.data.toolTexts : []) parts.push(String(text));
  }
  return parts.join('\n');
}

function createChecker() {
  const results = [];
  return {
    results,
    /** 记一条带期望与实际的断言；fn 返回 judge* 的结果对象 */
    judge(name, fn) {
      let judged;
      try {
        judged = fn();
      } catch (error) {
        results.push({ name, ok: false, detail: `判定过程抛错：${String(error && error.message ? error.message : error)}` });
        return;
      }
      const ok = Boolean(judged && judged.ok);
      results.push({
        name,
        ok,
        detail: ok ? String(judged.actual || '') : `期望：${judged?.expected || '?'}；实际：${judged?.actual || '?'}`
      });
    },
    /** 记一条普通断言：不成立即失败，失败原因同样写明期望与实际 */
    check(name, fn) {
      let detail;
      try {
        detail = fn();
      } catch (error) {
        results.push({ name, ok: false, detail: String(error && error.message ? error.message : error) });
        return;
      }
      results.push({ name, ok: true, detail: typeof detail === 'string' ? detail : '' });
    },
    note(text) {
      results.push({ name: '事实记录', ok: true, detail: text, fact: true });
    },
    section(title) {
      results.push({ name: title, ok: true, detail: '', section: true });
    }
  };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function excerpt(text, limit = 240) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  return value.length > limit ? `${value.slice(0, limit)}...` : value;
}

/** 同步等待若干毫秒（验收脚本是单线程串行流程，用 Atomics.wait 不会烧 CPU） */
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, Math.trunc(ms)));
  } catch {
    // 极端环境下拿不到共享内存就退化为忙等
    const until = Date.now() + ms;
    while (Date.now() < until) { /* 忙等 */ }
  }
}

/**
 * 从送达文本里取出记忆索引条目的精确标题（`#<编号> [<作用域>] <标题> — <适用条件>`）。
 * AG 的注入文本里可能混有其他段落（例如天工自身的应用标题），按条目行解析才不会把无关文字误判成记忆标题。
 */
function deliveredTitles(text) {
  const titles = [];
  for (const line of String(text || '').split('\n')) {
    const match = /^#\d+\s+\[[^\]]+\]\s+(.+?)(?:\s+—\s+.*)?$/.exec(line.trim());
    if (match) titles.push(match[1]);
  }
  return titles;
}

/** 列出目录下的全部文件（相对路径），用于失败时给出可核对的现场 */
function listFiles(dir) {
  const found = [];
  const walk = (current) => {
    let entries = [];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else found.push(full.slice(dir.length + 1));
    }
  };
  walk(dir);
  return found;
}

/**
 * 隔离根守卫：记录创建过的目录，并在创建时与使用前断言「必须在临时根内」。
 * 这是脚本红线：任何真实 ~/.tiangong 或真实 DSH profile 都不允许出现在这里。
 */
function createIsolation(root, forbidden, judgePathIsolated) {
  const created = [];
  return {
    created,
    mkdir(dir) {
      mkdirSync(dir, { recursive: true });
      created.push(dir);
      this.assert(dir);
      return dir;
    },
    assert(path) {
      const judged = judgePathIsolated({ path, root, forbidden });
      if (!judged.ok) throw new Error(`隔离断言失败：${judged.actual}`);
      return path;
    }
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const runtime = resolveRuntime();
  const startedAt = Date.now();

  const workRoot = mkdtempSync(join(tmpdir(), 'tg-dsh-xh-'));
  const forbidden = [
    join(homedir(), '.tiangong'),
    join(homedir(), '.dsh'),
    join(homedir(), '.gemini'),
    join(homedir(), '.claude', 'projects')
  ];
  // 判定口径与 src 都要在建目录之前就绪：先能断言路径，再建目录。
  const {
    judgeApprovedProposal,
    judgeDeliveryText,
    judgeDisabled,
    judgeExactTitles,
    judgeIndexChanged,
    judgePathIsolated,
    judgeRevived,
    judgeRevision,
    judgeSingleHostIsolation
  } = await import('../test/helpers/dsh-igroup-parity.mjs');
  const { dispatchHookEvent } = await import('../src/hooks/dispatch.mjs');
  const { loadSettings } = await import('../src/core/settings.mjs');
  const { workspaceHash, normalizeWorkspaceRoot } = await import('../src/core/workspace-key.mjs');
  const memoryService = await import('../src/core/memory-service.mjs');
  const store = await import('../src/core/evolution-store.mjs');
  const { applyInboxProposalDecision } = await import('../src/core/evolution-engine.mjs');
  const { MEMORY_TOOL_SPECS } = await import('../src/operations/memory-tools.mjs');
  const { resetMemoryIndexSync, markMemoryIndexDirty, ensureMemoryIndex } = await import('../src/hosts/dsh/memory-index-sync.mjs');
  const deliveryIndex = await import('../src/modules/quota-guard/memory-delivery-index.mjs');
  const { clearMemoryIndexHookCache } = deliveryIndex;
  const { rebuildMemoryIndex } = store;

  const isolation = createIsolation(workRoot, forbidden, judgePathIsolated);
  const dshHome = isolation.mkdir(join(workRoot, 'dsh-home'));
  const dshDataDir = isolation.mkdir(join(workRoot, 'dsh-data'));
  const agDataDir = isolation.mkdir(join(workRoot, 'ag-data'));
  const tiangongHome = isolation.mkdir(join(workRoot, 'tiangong-home'));
  const workspace = isolation.mkdir(join(workRoot, 'workspace'));

  // 隔离：本进程后续所有天工目录解析都指向临时目录；各端数据目录自带独立送达索引。
  process.env.TIANGONG_HOME = tiangongHome;
  process.env.TIANGONG_HOME_PER_DATA_DIR = '';
  delete process.env.PLUGIN_DATA;
  process.env.CLAUDE_CONFIG_DIR = join(workRoot, 'no-claude-config');

  const mockFile = join(workRoot, 'mock-llm.mjs');
  writeFileSync(mockFile, mockLlmSource(), 'utf8');

  const checker = createChecker();
  const sessions = [];
  const soloSessions = [];

  /** 跑一次 DSH 会话：环境变量显式覆盖，父进程可能带着的 TG_XH_* 一律先清成空串 */
  async function spawnSession({ home, dataDir, tgHome, ws, patch, logFile, step, extra = {} }) {
    const env = {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      DSH_HOME: home,
      DSH_PROFILE: '',
      TIANGONG_HOME: tgHome,
      TIANGONG_HOME_PER_DATA_DIR: '',
      TG_D0_LOG: '',
      TG_PROBE_WORKROOT: dirname(home),
      TG_XH_LOG: logFile,
      TG_XH_STEP: step,
      TG_XH_WORKSPACE: ws,
      TG_XH_MEMORY_ID: '',
      TG_XH_TITLE: '',
      TG_XH_TITLE2: '',
      TG_XH_BODY: '',
      TG_XH_BODY2: ''
    };
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined && value !== null) env[key] = String(value);
    }
    const started = Date.now();
    const result = await run(runtime.nodeExe, [runtime.bin, '--profile', 'headless', '--patch', patch, '--json', args.task], {
      cwd: ws,
      env
    });
    return {
      step,
      dataDir,
      logFile,
      code: result.code,
      elapsedMs: Date.now() - started,
      requests: parseRequests(logFile),
      stdout: result.stdout,
      stderr: result.stderr
    };
  }

  const patchFile = join(workRoot, 'patch.yml');
  writePatch(patchFile, { mockFile, pluginEntry: join(rootDir, PATCH_PLUGIN), dataDir: dshDataDir, tiangongHome });

  /** 主流程的 DSH 会话（共享库 + 独立 DSH 数据目录） */
  async function runSession(step, extra = {}) {
    const logFile = join(workRoot, `session-${sessions.length + 1}-${step}.jsonl`);
    const session = await spawnSession({
      home: dshHome, dataDir: dshDataDir, tgHome: tiangongHome, ws: workspace, patch: patchFile, logFile, step, extra
    });
    sessions.push(session);
    return session;
  }

  function sessionFailure(session) {
    const tail = excerpt(`${session.stdout}\n${session.stderr}`, 400);
    return `DSH 会话退出码 ${session.code}${tail ? `，输出：${tail}` : ''}`;
  }

  /**
   * 工作区哈希必须按共享实现的规范化路径算：保存记忆时共享层会先把路径规范化（盘符小写等）再登记，
   * 用原始字符串算出来的哈希可能只差大小写，却指向另一个索引目录。
   */
  const hashOf = (wsRoot) => workspaceHash(
    normalizeWorkspaceRoot(wsRoot, { collapseWorktree: true, requireExists: false }),
    { requireExists: false }
  );
  const wsHash = hashOf(workspace);
  const agSettings = loadSettings({ dataDir: agDataDir });

  /**
   * 按 AG 入口（PreInvocation）算出注入文本。
   * 注意：AG 的记忆送达状态按会话持久化，「同一个会话只送一次开局索引」是产品行为，
   * 所以每次核对都必须用新会话号（调用方传 agConversation('用途')），否则第二次起必然返回空。
   */
  let agConversationSeq = 0;
  const agConversation = (tag = 'check') => `ag-${tag}-${agConversationSeq += 1}`;

  function agInjectedText(conversationId = agConversation('default'), options = {}) {
    // AG 侧送达读的是它自己插件数据目录里的索引；这里模拟 AG 维护器先按共享库重建一次，
    // 否则判定的只是「AG 侧还没同步」，不能反映共享库里的真实状态。
    try {
      rebuildMemoryIndex(wsHash, { dataDir: agDataDir, tiangongHome });
      clearMemoryIndexHookCache();
    } catch {
      // 重建失败时按原样判定，不掩盖问题
    }
    const payload = {
      hookEventName: 'PreInvocation',
      conversationId,
      rootConversationId: conversationId,
      workspacePaths: [workspace],
      workspaceRoot: workspace,
      invocationNum: 0,
      initialNumSteps: 1,
      lastUserInput: '接着做'
    };
    const result = dispatchHookEvent('PreInvocation', payload, {
      dataDir: agDataDir,
      tiangongHome,
      settings: agSettings,
      ...options
    });
    const error = result?.blockMessage || result?.reason || '';
    if (result?.error || result?.blocked) throw new Error(`AG 入口返回失败：${excerpt(error, 300)}`);
    const parts = [];
    for (const step of result?.injectSteps || []) {
      const text = step?.systemMessage?.systemMessage;
      if (typeof text === 'string' && text) parts.push(text);
    }
    return parts.join('\n');
  }

  /**
   * 清掉某端送达索引（连同进程内缓存），模拟「这一端还没同步过」。
   * 传进来的哈希必须是库/宿主自己算出的那个：共享实现登记工作区时会先把路径规范化成小写盘符形式，
   * 直接对原始字符串算 workspaceHash 可能与实际索引目录差一个大小写。
   */
  function clearHostIndex(dataDir, hash) {
    const path = deliveryIndex.getMemoryIndexPathForHook(hash, { dataDir });
    if (existsSync(path)) rmSync(path, { force: true });
    clearMemoryIndexHookCache();
    return path;
  }

  /** 按共享库重建某端送达索引，再按投递读取口径读回 */
  function rebuildAndRead(dataDir, host, wsRoot = workspace) {
    const hash = hashOf(wsRoot);
    clearMemoryIndexHookCache();
    rebuildMemoryIndex(hash, { dataDir, stackTags: [] });
    clearMemoryIndexHookCache();
    const scope = deliveryIndex.resolveDeliveryScope({ workspaceRoot: wsRoot, workspacePaths: [wsRoot] }, { dataDir });
    const entries = deliveryIndex.loadDeliverableEntries(scope, { dataDir }, host);
    const computed = deliveryIndex.computeSessionStartDelivery({ entries, isSubsession: false });
    const indexPath = deliveryIndex.getMemoryIndexPathForHook(hash, { dataDir });
    const raw = existsSync(indexPath) ? readFileSync(indexPath, 'utf8') : '';
    if (process.env.TG_XH_DEBUG) {
      const textLen = String(computed && computed.rendered ? computed.rendered.text : '').length;
      process.stderr.write(`[debug] rebuildAndRead dir=${dataDir} hash=${hash} entries=${entries.length} textLen=${textLen}\n`);
    }
    return {
      entries,
      titles: entries.map((entry) => entry.title),
      text: computed && computed.rendered ? String(computed.rendered.text || '') : '',
      raw
    };
  }

  /** DSH 侧真实通道：按宿主实现（memory-index-sync）重建，再读回 */
  function dshEnsureIndex() {
    resetMemoryIndexSync();
    markMemoryIndexDirty(wsHash);
    // 必须带上共享库根：只给 dataDir 时重建会回落到环境变量默认根，读到另一份库。
    const outcome = ensureMemoryIndex({ host: { dataDir: dshDataDir, tiangongHome }, logger: { log() {} } }, wsHash);
    clearMemoryIndexHookCache();
    return { outcome, ...rebuildAndRead(dshDataDir, 'dsh') };
  }

  function memoryRow(id, dataDir = dshDataDir) {
    return store.getProjectMemoryById(id, { dataDir }) || null;
  }

  /**
   * 会话进程退出后，它的写入在库/原件上的可见可能滞后一小会儿（另一个进程刚释放连接）。
   * 按上限轮询而不是固定 sleep，拿到即返回；超时返回最后一次结果，交给断言如实失败。
   */
  function waitFor(check, { timeoutMs = 4000, intervalMs = 100 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let last;
    for (;;) {
      last = check();
      if (last) return last;
      if (Date.now() >= deadline) return last;
      sleepSync(intervalMs);
    }
  }

  /** 扫共享天工目录下全部记忆原件（目录名由共享实现按工作区推导，这里不猜命名） */
  function memoryFileText() {
    const texts = [];
    const walk = (current) => {
      let entries = [];
      try {
        entries = readdirSync(current, { withFileTypes: true });
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.md')) texts.push(readFileSync(full, 'utf8'));
      }
    };
    walk(join(tiangongHome, 'memory'));
    return texts.join('\n');
  }

  /** 记忆原件里出现的全部标题字面量（`# 标题` 行与 `title: 标题` 行），用于精确标题核对 */
  function memoryFileTitles() {
    const titles = [];
    for (const line of memoryFileText().split('\n')) {
      const heading = /^#{1,6}\s+(.+?)\s*$/.exec(line);
      if (heading) titles.push(heading[1]);
      // 记忆文件头的字段名固定为 `name:`；不把 `title:` 计入，避免把外部来源文件的通用字段当成记忆标题。
      const field = /^\s*name\s*[:：]\s*(.+?)\s*$/.exec(line);
      if (field) titles.push(field[1]);
    }
    return titles;
  }

  await (async () => {
    if (!args.build) return;
    const result = await run(process.execPath, [join(rootDir, 'scripts', 'build-dsh.mjs')], { cwd: rootDir });
    if (result.code !== 0) throw new Error('build:dsh 失败\n' + result.stdout + result.stderr);
  })();

  // ===========================================================================
  // 0. 隔离与前置
  // ===========================================================================
  checker.section('0. 隔离与前置');
  for (const [name, dir] of [['DSH_HOME', dshHome], ['DSH 数据目录', dshDataDir], ['AG 数据目录', agDataDir], ['共享天工目录', tiangongHome], ['临时工作区', workspace]]) {
    checker.judge(`隔离目录在临时根内：${name}`, () => judgePathIsolated({ path: dir, root: workRoot, forbidden }));
  }
  checker.check('各端环境变量都指向临时目录', () => {
    assert(process.env.TIANGONG_HOME === tiangongHome, `TIANGONG_HOME 未指向临时目录：${process.env.TIANGONG_HOME}`);
    assert(process.env.TIANGONG_HOME_PER_DATA_DIR === '', 'TIANGONG_HOME_PER_DATA_DIR 未清空');
    assert(process.env.PLUGIN_DATA === undefined, `PLUGIN_DATA 未清空：${process.env.PLUGIN_DATA}`);
    return `TIANGONG_HOME=${tiangongHome.replace(workRoot, '<临时根>')}`;
  });
  checker.judge('DSH 运行时可用', () => ({
    ok: runtime.binFound,
    expected: '能定位到 DSH 入口 lib/bin.js',
    actual: runtime.binFound ? `入口 ${runtime.bin}` : `找不到 DSH 入口：${runtime.bin}（请先在一个 DSH 会话里执行，或设置 DSH_INSTALL_DIR）`
  }));

  /** DSH 工具通道（与 AG 共用同一份共享操作层） */
  const dshToolRun = (name, input) => {
    const spec = MEMORY_TOOL_SPECS.find((item) => item.name === name);
    if (!spec) throw new Error(`共享操作层没有工具 ${name}`);
    return spec.run(input, { dataDir: dshDataDir });
  };

  // ===========================================================================
  // 1. DSH 侧写入 → AG 入口送达可见
  // ===========================================================================
  checker.section('1. DSH 写入 → AG 入口送达');
  const writeSession = await runSession('write', { TG_XH_TITLE: SAMPLE.title, TG_XH_BODY: SAMPLE.body });
  checker.judge('1.1 DSH 会话（真实通道写记忆）退出码 0', () =>
    writeSession.code === 0
      ? { ok: true, expected: '退出码 0', actual: `退出码 0，用时 ${writeSession.elapsedMs} ms` }
      : { ok: false, expected: '退出码 0', actual: sessionFailure(writeSession) });
  const writeToolText = requestToolText(writeSession.requests);
  checker.check('1.2 模型拿到 memory_save 并执行成功', () => {
    const names = writeSession.requests[0]?.data?.toolNames || [];
    assert(names.includes('memory_save'), `首轮工具清单里没有 memory_save（实际 ${names.length} 个工具）`);
    assert(writeToolText.includes('记忆已保存'), `工具结果未出现「记忆已保存」：${excerpt(writeToolText, 300)}`);
    return excerpt(writeToolText, 120);
  });
  const writtenId = (() => {
    const match = /项目记忆 #(\d+)/.exec(writeToolText);
    return match ? Number(match[1]) : 0;
  })();
  checker.check('1.3 DSH 写入的记忆落在共享库', () => {
    assert(writtenId > 0, '工具结果里没有记忆编号');
    if (process.env.TG_XH_DEBUG) {
      const dbgRow = memoryRow(writtenId);
      process.stderr.write(`[debug] 1.3 dir=${join(tiangongHome, 'memory')} row=${dbgRow ? dbgRow.title : 'null'} titles=${JSON.stringify(memoryFileTitles())}\n`);
    }
    // 写库可见可能有滞后：会话刚退出时另开连接可能还读不到，轮询到出现为止（超时如实失败）。
    const row = waitFor(() => {
      const found = memoryRow(writtenId);
      return found && found.title === SAMPLE.title ? found : null;
    });
    assert(row, `共享库里没有该条（#${writtenId}）：实际 ${memoryRow(writtenId) ? `标题「${memoryRow(writtenId).title}」` : '读不到'}`);
    const titles = waitFor(() => {
      const found = memoryFileTitles();
      return found.includes(SAMPLE.title) || found.includes(SAMPLE.titleAfterRevision) ? found : null;
    }) || memoryFileTitles();
    // 记忆文件头里的 `name: 标题` 行是写入当时的标题，改成修订后标题后不会回写；两条都算该条的原件。
    assert(titles.includes(SAMPLE.title) || titles.includes(SAMPLE.titleAfterRevision),
      `共享天工目录下没有该记忆原件（实际标题：${titles.join('、') || '无'}）`);
    return `记忆 #${writtenId}`;
  });
  const agAfterDshWrite = agInjectedText(agConversation('dsh-write'));
  checker.judge('1.4 AG 入口（PreInvocation）能送达 DSH 写入的条目', () =>
    judgeDeliveryText({ text: agAfterDshWrite, mustInclude: [SAMPLE.title] }));
  if (!agAfterDshWrite) {
    checker.note(`1.4 的 AG 注入文本为空；AG 数据目录下现有文件：${listFiles(agDataDir).join('、') || '无'}`);
  }
  checker.check('1.5 送达文本是天工记忆索引格式', () => {
    assert(agAfterDshWrite.includes('【天工记忆索引】'), `AG 注入文本不是记忆索引格式：${excerpt(agAfterDshWrite, 200)}`);
    return excerpt(agAfterDshWrite.split('\n').slice(-1)[0] || '', 120);
  });

  // ===========================================================================
  // 2. AG 侧修订 → 清掉 DSH 索引重建 → DSH 会话首轮看到修订后内容
  // ===========================================================================
  checker.section('2. AG 修订 → DSH 送达修订后内容');
  const agUpdate = memoryService.updateMemory({
    id: writtenId,
    title: SAMPLE.titleAfterRevision,
    body: SAMPLE.bodyAfterRevision,
    reason: '跨端传播验收：AG 侧修订'
  }, { dataDir: agDataDir, tiangongHome, actor: 'user', source: 'panel' });
  checker.check('2.1 AG 侧修订入口生效（当场修订，可撤销）', () => {
    assert(agUpdate && agUpdate.ok === true, `修订失败：${excerpt(JSON.stringify(agUpdate), 300)}`);
    assert(agUpdate.governance === 'immediate', `修订未当场生效，governance=${agUpdate.governance}`);
    const row = memoryRow(writtenId);
    assert(row && row.title === SAMPLE.titleAfterRevision, `共享库里标题未更新：${row ? row.title : '不存在'}`);
    assert(String(row.guidance).includes(SAMPLE.bodyAfterRevision), `共享库里正文未更新：${excerpt(row.guidance, 160)}`);
    return `修订 #${agUpdate.revisionId}，记忆 #${writtenId}`;
  });

  const clearedIndexPath = clearHostIndex(dshDataDir, wsHash);
  checker.check('2.2 清掉 DSH 侧送达索引（证明索引按端存放）', () => {
    assert(!existsSync(clearedIndexPath), `DSH 侧索引未被清掉：${clearedIndexPath}`);
    const agRead = rebuildAndRead(agDataDir, 'antigravity');
    assert(agRead.text.includes(SAMPLE.titleAfterRevision), `AG 侧按共享库重建后读不到修订后内容：${excerpt(agRead.text, 200)}`);
    return 'DSH 侧索引已清；AG 侧独立索引仍读得到修订后内容';
  });

  const reviseSession = await runSession('read');
  checker.judge('2.3 DSH 会话（真实通道，索引已清）退出码 0', () =>
    reviseSession.code === 0
      ? { ok: true, expected: '退出码 0', actual: `退出码 0，用时 ${reviseSession.elapsedMs} ms` }
      : { ok: false, expected: '退出码 0', actual: sessionFailure(reviseSession) });
  const reviseFirstText = requestUserText(reviseSession.requests, { firstOnly: true });
  checker.judge('2.4 DSH 会话首轮请求出现修订后的内容', () =>
    judgeRevision({
      text: reviseFirstText,
      newTitles: [SAMPLE.titleAfterRevision],
      oldTitles: [SAMPLE.title],
      bodyFields: reviseFirstText
    }));
  checker.judge('2.5 DSH 会话首轮请求里没有旧正文', () =>
    judgeDeliveryText({ text: reviseFirstText, mustInclude: [], mustExclude: [SAMPLE.body] }));
  checker.check('2.6 DSH 侧索引确实被重建（内容为修订后）', () => {
    assert(existsSync(clearedIndexPath), `会话结束后 DSH 侧索引仍不存在：${clearedIndexPath}`);
    const raw = readFileSync(clearedIndexPath, 'utf8');
    const entries = Array.isArray(JSON.parse(raw)?.entries) ? JSON.parse(raw).entries : [];
    const titles = entries.map((entry) => String(entry.title));
    assert(titles.includes(SAMPLE.titleAfterRevision), `重建后的索引里没有修订后标题（实际：${titles.join('、') || '无'}）`);
    // 「修订前标题」是修订后标题的前缀，这里按条目字段精确比对，不用子串判断。
    assert(!titles.includes(SAMPLE.title), '重建后的索引里仍有修订前标题的条目');
    return `索引 ${Buffer.byteLength(raw, 'utf8')} 字节，条目 ${titles.length} 条`;
  });

  // ===========================================================================
  // 3. AG 侧停用 → DSH 重建后读不到
  // ===========================================================================
  checker.section('3. AG 停用 → DSH 不可见');
  const dshBeforeForget = dshEnsureIndex();
  const agForget = memoryService.forgetMemory({ id: writtenId, reason: '跨端传播验收：AG 侧停用' }, {
    dataDir: agDataDir,
    tiangongHome,
    actor: 'user',
    source: 'panel'
  });
  checker.check('3.1 AG 侧停用入口生效（当场删除，可撤销）', () => {
    assert(agForget && agForget.ok === true, `停用失败：${excerpt(JSON.stringify(agForget), 300)}`);
    assert(agForget.governance === 'immediate', `停用未当场生效，governance=${agForget.governance}`);
    assert(memoryRow(writtenId) === null, `停用后共享库仍能读到 #${writtenId}`);
    return `停用修订 #${agForget.revisionId}`;
  });
  const dshAfterForget = dshEnsureIndex();
  checker.judge('3.2 DSH 侧按共享库重建后读不到该条', () =>
    judgeDisabled({ text: dshAfterForget.text, id: writtenId, title: SAMPLE.titleAfterRevision }));
  checker.judge('3.3 重建前后 DSH 索引内容确实发生了变化', () =>
    judgeIndexChanged({ before: dshBeforeForget.raw, after: dshAfterForget.raw }));
  const forgetSession = await runSession('read');
  checker.judge('3.4 DSH 会话（真实通道，停用后另开）首轮请求里没有该条', () =>
    forgetSession.code === 0
      ? judgeDisabled({ text: requestUserText(forgetSession.requests, { firstOnly: true }), id: writtenId, title: SAMPLE.titleAfterRevision })
      : { ok: false, expected: 'DSH 会话退出码 0 且首轮不含该条', actual: sessionFailure(forgetSession) });

  // ===========================================================================
  // 4. 撤销 → DSH 再重建后重新可见
  // ===========================================================================
  checker.section('4. 撤销停用 → DSH 重新可见');
  const agRollback = memoryService.rollbackMemoryRevision(agForget.revisionId, {
    dataDir: agDataDir,
    tiangongHome,
    actor: 'user'
  });
  checker.check('4.1 共享撤销入口按原编号恢复记忆', () => {
    assert(agRollback && agRollback.ok === true, `撤销失败：${excerpt(JSON.stringify(agRollback), 300)}`);
    const row = memoryRow(writtenId);
    assert(row, `撤销后共享库里仍没有 #${writtenId}`);
    assert(Number(row.id) === Number(writtenId), `撤销后记忆编号变了：期望 #${writtenId}，实际 #${row.id}`);
    assert(row.title === SAMPLE.titleAfterRevision, `撤销后标题未恢复：${row.title}`);
    assert(String(row.guidance).includes(SAMPLE.bodyAfterRevision), '撤销后正文未恢复');
    return `撤销修订 #${agRollback.revisionId}，恢复 #${row.id}`;
  });
  const dshAfterRollback = dshEnsureIndex();
  checker.judge('4.2 DSH 侧按共享库重建后重新可见', () =>
    judgeRevived({ text: dshAfterRollback.text, id: writtenId, title: SAMPLE.titleAfterRevision }));
  checker.judge('4.3 重建前后的 DSH 索引内容再次发生变化', () =>
    judgeIndexChanged({ before: dshAfterForget.raw, after: dshAfterRollback.raw }));
  const reviveSession = await runSession('read');
  checker.judge('4.4 DSH 会话首轮请求重新看到该条', () =>
    reviveSession.code === 0
      ? judgeRevived({ text: requestUserText(reviveSession.requests, { firstOnly: true }), id: writtenId, title: SAMPLE.titleAfterRevision })
      : { ok: false, expected: 'DSH 会话退出码 0 且首轮送达该条', actual: sessionFailure(reviveSession) });

  // ===========================================================================
  // 5. 审批：DSH 侧待审提案 → AG 侧入口审批 → DSH 收件箱已处理且记忆库出现该条
  // ===========================================================================
  checker.section('5. DSH 待审提案 → AG 审批 → DSH 生效');
  const proposal = store.createInboxProposal({
    targetKind: 'memory_private',
    workspaceHash: wsHash,
    title: SAMPLE.approvedTitle,
    rationale: '跨端传播验收：DSH 侧生成的待审记忆提案',
    evidence: { source: 'dsh-cross-host-propagation' },
    draftPayload: {
      title: SAMPLE.approvedTitle,
      guidance: SAMPLE.approvedBody,
      category: 'project',
      memoryType: 'project',
      why: SAMPLE.why,
      howToApply: SAMPLE.howToApply
    }
  }, { dataDir: dshDataDir, now: Date.now() });
  checker.check('5.1 DSH 侧生成一条待审提案（收件箱 pending）', () => {
    assert(proposal && proposal.id > 0 && !proposal.rejected, `提案创建失败：${excerpt(JSON.stringify(proposal), 300)}`);
    const [item] = store.listInboxProposals({ dataDir: dshDataDir, proposalId: proposal.id });
    assert(item && item.status === 'pending', `提案状态不是 pending：${item ? item.status : '不存在'}`);
    return `提案 #${proposal.id}`;
  });
  const pendingDelivered = rebuildAndRead(dshDataDir, 'dsh');
  checker.judge('5.2 未审批前该提案的记忆不进入送达', () =>
    judgeDeliveryText({ text: pendingDelivered.text, mustInclude: [], mustExclude: [SAMPLE.approvedTitle] }));

  const agDecision = applyInboxProposalDecision({
    dataDir: agDataDir,
    appDataDir: '',
    proposalId: proposal.id,
    decision: 'approved',
    workspaceRoot: workspace,
    settings: agSettings,
    now: Date.now(),
    skipIfLocked: true
  });
  checker.check('5.3 AG 侧审批入口返回成功', () => {
    assert(agDecision && agDecision.ok === true, `审批失败：${excerpt(JSON.stringify(agDecision), 400)}`);
    assert(Number(agDecision.memoryId) > 0, `审批未返回记忆编号：${excerpt(JSON.stringify(agDecision), 200)}`);
    return `记忆 #${agDecision.memoryId}`;
  });
  const decidedItem = store.listInboxProposals({ dataDir: dshDataDir, proposalId: proposal.id })[0] || null;
  const approvedRow = memoryRow(agDecision.memoryId);
  checker.judge('5.4 DSH 侧收件箱显示已处理，且记忆库出现对应记忆', () =>
    judgeApprovedProposal({
      inboxItem: decidedItem,
      decision: 'approved',
      memoryRow: approvedRow,
      memoryId: agDecision.memoryId,
      title: SAMPLE.approvedTitle
    }));
  checker.check('5.5 DSH 侧记忆库里的正文来自提案草案', () => {
    assert(approvedRow, `DSH 数据目录里没有记忆 #${agDecision.memoryId}`);
    assert(String(approvedRow.guidance).includes(SAMPLE.approvedBody), `正文不是提案草案：${excerpt(approvedRow.guidance, 160)}`);
    assert(Number(decidedItem?.decidedMs) > 0, '提案没有决策时间');
    return `批准时间 ${decidedItem.decidedMs}`;
  });
  const dshAfterApproval = dshEnsureIndex();
  checker.judge('5.6 DSH 侧重建索引后能看到审批落地的记忆', () =>
    judgeDeliveryText({ text: dshAfterApproval.text, mustInclude: [SAMPLE.approvedTitle] }));
  const approveSession = await runSession('read');
  checker.judge('5.7 DSH 会话首轮请求看到审批落地的记忆', () =>
    approveSession.code === 0
      ? judgeDeliveryText({ text: requestUserText(approveSession.requests, { firstOnly: true }), mustInclude: [SAMPLE.approvedTitle] })
      : { ok: false, expected: 'DSH 会话退出码 0 且首轮送达审批记忆', actual: sessionFailure(approveSession) });

  // ===========================================================================
  // 6. 反向：DSH 会话里改 AG 写入的记忆（memory_update / memory_forget 走宿主真实通道）
  // ===========================================================================
  checker.section('6. DSH 会话改 AG 写入的记忆');
  const agSaved = memoryService.saveMemory({
    type: 'project',
    title: SAMPLE.agTitle,
    body: 'AG 侧写入的正文：验证 DSH 会话能修订与停用它。',
    why: SAMPLE.why,
    howToApply: SAMPLE.howToApply,
    workspaceRoot: workspace
  }, { dataDir: agDataDir, tiangongHome, actor: 'model', source: 'memory_save' });
  checker.check('6.1 AG 侧 saveMemory 写入成功', () => {
    assert(agSaved && agSaved.ok === true && agSaved.id > 0, `写入失败：${excerpt(JSON.stringify(agSaved), 300)}`);
    return `记忆 #${agSaved.id}`;
  });
  const reviseByModel = await runSession('revise', {
    TG_XH_MEMORY_ID: agSaved.id,
    TG_XH_TITLE2: SAMPLE.agTitleRevised,
    TG_XH_BODY2: SAMPLE.agBodyRevised
  });
  checker.judge('6.2 DSH 会话里 memory_update 修订到共享库并传到 AG 侧', () => {
    if (reviseByModel.code !== 0) return { ok: false, expected: 'DSH 会话退出码 0', actual: sessionFailure(reviseByModel) };
    const row = memoryRow(agSaved.id);
    if (!row || row.title !== SAMPLE.agTitleRevised) {
      return { ok: false, expected: `共享库里标题改为「${SAMPLE.agTitleRevised}」`, actual: row ? `实际标题「${row.title}」` : '共享库里找不到该条' };
    }
    // 修订前后标题是前缀关系：旧标题消失必须按精确标题核对，不能用子串包含。
    const exact = judgeExactTitles({ titles: rebuildAndRead(agDataDir, 'antigravity').titles, mustInclude: [SAMPLE.agTitleRevised], mustExclude: [SAMPLE.agTitle] });
    if (!exact.ok) return exact;
    // AG 入口的注入文本里混有天工自身的应用标题（不含其余记忆标题），这里同样按精确标题核对。
    return judgeExactTitles({
      titles: deliveredTitles(agInjectedText(agConversation('dsh-revise'))),
      mustInclude: [SAMPLE.agTitleRevised],
      mustExclude: [SAMPLE.agTitle]
    });
  });
  const forgetByModel = await runSession('forget', { TG_XH_MEMORY_ID: agSaved.id });
  checker.judge('6.3 DSH 会话里 memory_forget 停用后 AG 侧也不再送达', () => {
    if (forgetByModel.code !== 0) return { ok: false, expected: 'DSH 会话退出码 0', actual: sessionFailure(forgetByModel) };
    if (memoryRow(agSaved.id) !== null) {
      return { ok: false, expected: `共享库里 #${agSaved.id} 已删除`, actual: '共享库里仍能读到该条' };
    }
    return judgeExactTitles({
      titles: deliveredTitles(agInjectedText(agConversation('dsh-forget'))),
      mustInclude: [],
      mustExclude: [SAMPLE.agTitleRevised]
    });
  });
  checker.check('6.4 DSH 工具通道（memory_get）能读到审批落地的记忆', () => {
    const result = dshToolRun('memory_get', { id: agDecision.memoryId, workspaceRoot: workspace });
    assert(result && result.ok === true, `memory_get 失败：${excerpt(JSON.stringify(result), 300)}`);
    assert(String(result.text).includes(SAMPLE.approvedBody), `memory_get 正文不对：${excerpt(result.text, 200)}`);
    return excerpt(result.text, 100);
  });

  // ---- 审批与撤销的稳定性：同一批入口再跑一遍，结论必须一致（防偶发通过）----
  checker.section('5b. 重复执行一致性（防偶发）');
  const secondProposal = store.createInboxProposal({
    targetKind: 'memory_private',
    workspaceHash: wsHash,
    title: '跨端传播验收-待审提案-二次',
    rationale: '跨端传播验收：重复执行一致性',
    evidence: { source: 'dsh-cross-host-propagation-repeat' },
    draftPayload: {
      title: '跨端传播验收-待审提案-二次',
      guidance: '审批正文-BODY-APPROVED-2：第二轮的审批内容。',
      category: 'project',
      memoryType: 'project',
      why: SAMPLE.why,
      howToApply: SAMPLE.howToApply
    }
  }, { dataDir: dshDataDir, now: Date.now() });
  const secondDecision = applyInboxProposalDecision({
    dataDir: agDataDir,
    appDataDir: '',
    proposalId: secondProposal.id,
    decision: 'approved',
    workspaceRoot: workspace,
    settings: agSettings,
    now: Date.now(),
    skipIfLocked: true
  });
  checker.judge('5b.1 第二轮审批同样跨端生效', () =>
    judgeApprovedProposal({
      inboxItem: store.listInboxProposals({ dataDir: dshDataDir, proposalId: secondProposal.id })[0] || null,
      decision: 'approved',
      memoryRow: memoryRow(secondDecision.memoryId),
      memoryId: secondDecision.memoryId,
      title: '跨端传播验收-待审提案-二次'
    }));
  const secondForget = memoryService.forgetMemory({ id: agDecision.memoryId, reason: '跨端传播验收：第二轮停用' }, {
    dataDir: agDataDir,
    tiangongHome,
    actor: 'user',
    source: 'panel'
  });
  checker.judge('5b.2 第二轮停用后 DSH 侧不再送达', () => {
    if (!secondForget || secondForget.ok !== true) {
      return { ok: false, expected: '第二轮停用成功', actual: excerpt(JSON.stringify(secondForget), 300) };
    }
    // 第二轮新建的标题是「…-待审提案-二次」，与被停用的「…-待审提案」互为前缀，
    // 子串判定会把新条目误当成旧条目仍可见，因此这里按精确标题核对。
    const after = dshEnsureIndex();
    const titles = Array.isArray(after.titles) ? after.titles : [];
    return judgeExactTitles({ titles, mustInclude: [], mustExclude: [SAMPLE.approvedTitle] });
  });
  const secondRollback = memoryService.rollbackMemoryRevision(secondForget.revisionId, {
    dataDir: agDataDir,
    tiangongHome,
    actor: 'user'
  });
  checker.judge('5b.3 第二轮撤销后 DSH 侧重新可见', () => {
    if (!secondRollback || secondRollback.ok !== true) {
      return { ok: false, expected: '第二轮撤销成功', actual: excerpt(JSON.stringify(secondRollback), 300) };
    }
    return judgeRevived({ text: dshEnsureIndex().text, id: agDecision.memoryId, title: SAMPLE.approvedTitle });
  });

  // ===========================================================================
  // 7. 未安装另一宿主：只用 DSH 数据目录完成「写入 → 重建 → 送达」
  // ===========================================================================
  checker.section('7. 未安装另一宿主的单宿主主流程');
  const soloRoot = mkdtempSync(join(tmpdir(), 'tg-dsh-xh-solo-'));
  const soloIsolation = createIsolation(soloRoot, forbidden, judgePathIsolated);
  const soloDshHome = soloIsolation.mkdir(join(soloRoot, 'dsh-home'));
  const soloDataDir = soloIsolation.mkdir(join(soloRoot, 'dsh-data'));
  const soloHome = soloIsolation.mkdir(join(soloRoot, 'tiangong-home'));
  const soloWorkspace = soloIsolation.mkdir(join(soloRoot, 'workspace'));
  const soloPatch = join(soloRoot, 'patch.yml');
  writePatch(soloPatch, { mockFile, pluginEntry: join(rootDir, PATCH_PLUGIN), dataDir: soloDataDir, tiangongHome: soloHome });
  // 故意不创建 AG 数据目录：模拟这台机器没有安装 AG。
  const soloAgDir = join(soloRoot, 'ag-data');
  const soloHash = hashOf(soloWorkspace);

  async function runSoloSession(step, extra = {}) {
    const logFile = join(soloRoot, `solo-${soloSessions.length + 1}-${step}.jsonl`);
    const session = await spawnSession({
      home: soloDshHome, dataDir: soloDataDir, tgHome: soloHome, ws: soloWorkspace, patch: soloPatch, logFile, step, extra
    });
    soloSessions.push(session);
    return session;
  }

  /** 单宿主场景的送达读取：只读 solo 数据目录与 solo 工作区 */
  function soloDelivery() {
    clearMemoryIndexHookCache();
    const scope = deliveryIndex.resolveDeliveryScope({ workspaceRoot: soloWorkspace, workspacePaths: [soloWorkspace] }, { dataDir: soloDataDir });
    const entries = deliveryIndex.loadDeliverableEntries(scope, { dataDir: soloDataDir }, 'dsh');
    const computed = deliveryIndex.computeSessionStartDelivery({ entries, isSubsession: false });
    return { titles: entries.map((entry) => entry.title), text: computed && computed.rendered ? String(computed.rendered.text || '') : '' };
  }

  const soloTitle = '单宿主验收-仅DSH';
  const soloWrite = await runSoloSession('write', { TG_XH_TITLE: soloTitle, TG_XH_BODY: '单宿主正文：只装 DSH 也应能写入并送达。' });
  checker.judge('7.1 仅 DSH 环境写入退出码 0', () =>
    soloWrite.code === 0
      ? { ok: true, expected: '退出码 0', actual: `退出码 0，用时 ${soloWrite.elapsedMs} ms` }
      : { ok: false, expected: '退出码 0', actual: excerpt(`${soloWrite.stdout}\n${soloWrite.stderr}`, 400) });
  checker.check('7.2 只建了 DSH 数据目录，没有创建 AG 数据目录', () => {
    assert(!existsSync(soloAgDir), `不应存在的 AG 数据目录被创建了：${soloAgDir}`);
    const inside = [soloHome, soloDataDir, soloDshHome].filter((dir) => dir.startsWith(soloAgDir));
    assert(inside.length === 0, `有目录落在 AG 数据目录之下：${inside.join('、')}`);
    return `AG 数据目录不存在：${soloAgDir.replace(soloRoot, '<单宿主临时根>')}`;
  });
  checker.check('7.3 仅 DSH：宿主实现（ensureMemoryIndex）能按共享库重建索引', () => {
    resetMemoryIndexSync();
    markMemoryIndexDirty(soloHash);
    // 先删索引：宿主实现在「索引存在且未被标记过期」时直接返回 fresh，只有缺失/损坏/刚写过才重建。
    // 这一步对应真实时点「另一端刚改过共享库、本端还没同步」。
    clearHostIndex(soloDataDir, soloHash);
    const ensured = ensureMemoryIndex({ host: { dataDir: soloDataDir, tiangongHome: soloHome }, logger: { log() {} } }, soloHash);
    clearMemoryIndexHookCache();
    assert(ensured && ensured.rebuilt === true, `未触发重建：${excerpt(JSON.stringify(ensured), 200)}`);
    return `reason=${ensured.reason}`;
  });
  checker.judge('7.4 仅 DSH：重建后送达读得到该条', () =>
    judgeDeliveryText({ text: soloDelivery().text, mustInclude: [soloTitle] }));
  const soloRead2 = await runSoloSession('read');
  checker.judge('7.5 仅 DSH：真实会话首轮请求看到该条', () =>
    soloRead2.code === 0
      ? judgeDeliveryText({ text: requestUserText(soloRead2.requests, { firstOnly: true }), mustInclude: [soloTitle] })
      : { ok: false, expected: 'DSH 会话退出码 0 且首轮送达', actual: excerpt(`${soloRead2.stdout}\n${soloRead2.stderr}`, 400) });
  checker.judge('7.6 仅 DSH：全程未创建、未访问 AG 数据目录', () =>
    judgeSingleHostIsolation({
      root: soloRoot,
      hostDirs: { 'DSH 数据目录': soloDataDir, '共享天工目录': soloHome, DSH_HOME: soloDshHome },
      createdDirs: soloIsolation.created,
      touchedDirs: soloIsolation.created,
      agDataDir: soloAgDir,
      absentDirs: [soloAgDir]
    }));

  // ---- 汇总 ----
  const failed = checker.results.filter((item) => !item.ok);
  const total = checker.results.filter((item) => !item.section).length;
  process.stdout.write('\n=== 跨端传播验收（I01：审批、修订、停送、撤销）===\n');
  for (const item of checker.results) {
    if (item.section) {
      process.stdout.write(`\n${item.name}\n`);
      continue;
    }
    const label = item.fact ? '[事实]' : item.ok ? '[通过]' : '[失败]';
    process.stdout.write(`${label} ${item.name}${item.detail ? ' — ' + item.detail : ''}\n`);
  }
  process.stdout.write(`\nDSH 会话（主流程）：${sessions.map((item) => `${item.step}(${item.elapsedMs}ms)`).join('、') || '无'}\n`);
  process.stdout.write(`DSH 会话（单宿主）：${soloSessions.map((item) => `${item.step}(${item.elapsedMs}ms)`).join('、') || '无'}\n`);
  process.stdout.write(`断言通过 ${total - failed.length} 项，失败 ${failed.length} 项，用时 ${Date.now() - startedAt} ms\n`);
  process.stdout.write(`临时根：${workRoot}\n`);
  process.stdout.write(`单宿主临时根：${soloRoot}\n`);
  process.stdout.write(`共享天工目录：${tiangongHome}\nDSH 数据目录：${dshDataDir}\nAG 数据目录：${agDataDir}\n`);
  process.stdout.write('说明：本机开发机隔离环境实测，不代表生产；双端同时运行与真实账号审批流程不在本脚本覆盖范围。\n');

  if (args.clean) {
    for (const dir of [workRoot, soloRoot]) {
      try {
        rmSync(dir, { recursive: true, force: true });
        process.stdout.write(`已按 --clean 清理临时目录：${dir}\n`);
      } catch {
        process.stdout.write(`临时目录清理失败（不影响结论）：${dir}\n`);
      }
    }
  }

  process.exitCode = failed.length === 0 ? 0 : 1;
}

main().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\n');
  process.exitCode = 1;
});
