/**
 * 天工（TianGong）v0.22.0 跨端全文检索 Sidecar 调度与 RPC 集成单测
 *
 * 严格隔离约束：
 * - 所有用例均使用独立临时 dataDir / appDataDir / claudeProjectsDir
 * - ANTIGRAVITY_CDP_PORT_FILE 指向临时不存在路径，绝不连接真实宿主或读取真实语料
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { insertFrictionSignals } from '../src/core/evolution-store.mjs';
import { INSIGHTS_RPC_METHODS } from '../src/core/insights-contract.mjs';
import { getSearchFtsDbPath } from '../src/core/session-search-fts.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { startSidecar } from '../src/sidecar/main.mjs';

function createIsolatedEnv(prefix = 'tg-search-e2e-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'antigravity');
  const claudeProjectsDir = join(root, 'claude_projects');
  const wsA = join(root, 'ws-alpha');
  const wsB = join(root, 'ws-beta');
  const missingPortFile = join(root, 'missing-DevToolsActivePort');

  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  mkdirSync(claudeProjectsDir, { recursive: true });
  mkdirSync(join(wsA, '.git'), { recursive: true });
  mkdirSync(join(wsB, '.git'), { recursive: true });

  const prevCdpEnv = process.env.ANTIGRAVITY_CDP_PORT_FILE;
  const prevPluginDataEnv = process.env.PLUGIN_DATA;
  process.env.ANTIGRAVITY_CDP_PORT_FILE = missingPortFile;
  process.env.PLUGIN_DATA = dataDir;

  return {
    root,
    dataDir,
    appDataDir,
    claudeProjectsDir,
    wsA,
    wsB,
    missingPortFile,
    cleanup() {
      if (prevCdpEnv === undefined) {
        delete process.env.ANTIGRAVITY_CDP_PORT_FILE;
      } else {
        process.env.ANTIGRAVITY_CDP_PORT_FILE = prevCdpEnv;
      }
      if (prevPluginDataEnv === undefined) {
        delete process.env.PLUGIN_DATA;
      } else {
        process.env.PLUGIN_DATA = prevPluginDataEnv;
      }
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  };
}

async function startIsolatedSidecar(env, extraOptions = {}) {
  const { omitDirs = false, ...restOptions } = extraOptions;
  return startSidecar({
    dataDir: env.dataDir,
    ...(omitDirs ? {} : { appDataDir: env.appDataDir, claudeProjectsDir: env.claudeProjectsDir }),
    workspaceRoots: [env.wsA, env.wsB],
    port: 0,
    registerSignals: false,
    exitProcess: false,
    settingsPollMs: 5000,
    disablePricingSync: true,
    disableQuotaSampler: true,
    disableCacheMonitor: true,
    disableContextLedger: true,
    disableEvolution: true,
    disableReminderEngine: true,
    searchInitialDelayMs: 60_000,
    cdpBridgeOptions: {
      portFile: env.missingPortFile,
      pollIntervalMs: 60_000,
      maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] })
    },
    ...restOptions
  });
}

async function httpJson(port, token, pathname, { method = 'GET', body } = {}) {
  const headers = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { rawText: text };
  }
  return { status: res.status, ok: res.ok, json };
}

function callRpc(handle, method, params = {}) {
  return httpJson(handle.port, handle.token, '/rpc', {
    method: 'POST',
    body: { method, params }
  });
}

function writeAgTranscript(appDataDir, convId, entries) {
  const filePath = join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  return filePath;
}

function appendAgTranscript(appDataDir, convId, entries) {
  const filePath = join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  const prev = existsSync(filePath) ? readFileSync(filePath, 'utf8') : '';
  const extra = entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
  writeFileSync(filePath, prev + extra, 'utf8');
  return filePath;
}

function writeClaudeJsonl(claudeProjectsDir, projectName, relFileName, entries) {
  const filePath = join(claudeProjectsDir, projectName, relFileName);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  return filePath;
}

async function waitFor(predicate, timeoutMs = 5000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`waitFor 超时（${timeoutMs}ms）`);
}

test('1. FTS5 中英文检索、高亮摘要、多维筛选分页及 <3 字 LIKE 参数化防注入', async () => {
  const env = createIsolatedEnv('tg-search-t1-');
  let handle = null;
  const baseTs = Date.now() - 3600_000;

  try {
    writeAgTranscript(env.appDataDir, 'conv-alpha-1', [
      {
        type: 'USER_INPUT',
        content: '请排查 中文检索关键词 与 fts_alpha_token 所在模块',
        ts: baseTs + 10000
      },
      {
        type: 'PLANNER_RESPONSE',
        content: '正在工作区执行检查并处理 db 索引',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run verify_alpha', cwd: env.wsA } }],
        ts: baseTs + 11000
      },
      {
        type: 'GENERIC',
        error: 'compile failed',
        content: 'Fatal error in wsA alpha_err_marker',
        ts: baseTs + 12000
      }
    ]);

    writeAgTranscript(env.appDataDir, 'conv-alpha-2', [
      {
        type: 'USER_INPUT',
        content: 'literal_special_hit %_\'"\\ injection_safe_row',
        ts: baseTs + 20000
      },
      {
        type: 'PLANNER_RESPONSE',
        content: 'decoy_percent_underscore_row without literal chars',
        ts: baseTs + 21000
      },
      {
        type: 'USER_INPUT',
        content: 'paged_alpha_item number_1',
        ts: baseTs + 22000
      },
      {
        type: 'USER_INPUT',
        content: 'paged_alpha_item number_2',
        ts: baseTs + 23000
      },
      {
        type: 'USER_INPUT',
        content: 'paged_alpha_item number_3',
        ts: baseTs + 24000
      }
    ]);

    writeAgTranscript(env.appDataDir, 'conv-beta-1', [
      {
        type: 'USER_INPUT',
        content: 'wsB 中的 中文检索关键词 对照记录',
        ts: baseTs + 30000
      },
      {
        type: 'PLANNER_RESPONSE',
        content: '在 beta 执行测试',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'node beta_cmd.mjs', cwd: env.wsB } }],
        ts: baseTs + 31000
      }
    ]);

    handle = await startIsolatedSidecar(env);
    const batchRes = await handle.sessionSearchIndexer.triggerNow();
    assert.equal(batchRes.ok, true);
    assert.ok(batchRes.indexedDocs >= 8);

    // 1) >=3 字符中文 FTS5 检索 + \u0001/\u0002 摘要 + highlight 纯文本偏移
    const zhRes = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
      query: '中文检索关键词'
    });
    assert.equal(zhRes.status, 200);
    assert.equal(zhRes.json?.ok, true);
    const zhPayload = zhRes.json.result;
    assert.equal(zhPayload.ftsAvailable, true);
    assert.equal(zhPayload.degradedLike, false);
    assert.equal(zhPayload.total, 2);
    for (const item of zhPayload.items) {
      assert.ok(item.snippet.includes('\u0001') && item.snippet.includes('\u0002'));
      const plain = item.snippet.replace(/[\u0001\u0002]/g, '');
      assert.ok(item.highlight.length >= 1);
      const [s, e] = item.highlight[0];
      assert.equal(plain.slice(s, e), '中文检索关键词');
    }

    // 2) >=3 字符英文 FTS5 检索
    const enRes = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
      query: 'fts_alpha_token'
    });
    assert.equal(enRes.status, 200);
    assert.equal(enRes.json.result.total, 1);
    assert.equal(enRes.json.result.degradedLike, false);
    const enItem = enRes.json.result.items[0];
    const enPlain = enItem.snippet.replace(/[\u0001\u0002]/g, '');
    const [es, ee] = enItem.highlight[0];
    assert.equal(enPlain.slice(es, ee), 'fts_alpha_token');

    // 3) 工作区筛选
    const wsARes = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
      query: '中文检索关键词',
      workspaceRoot: env.wsA
    });
    assert.equal(wsARes.status, 200);
    assert.equal(wsARes.json.result.total, 1);
    assert.equal(wsARes.json.result.items[0].conversationId, 'conv-alpha-1');

    // 4) 时间范围筛选
    const timeRes = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
      query: '中文检索关键词',
      fromMs: baseTs + 25000,
      toMs: baseTs + 35000
    });
    assert.equal(timeRes.status, 200);
    assert.equal(timeRes.json.result.total, 1);
    assert.equal(timeRes.json.result.items[0].conversationId, 'conv-beta-1');

    // 5) 仅报错与仅命令筛选
    const errRes = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
      query: 'alpha_err_marker',
      onlyErrors: true
    });
    assert.equal(errRes.status, 200);
    assert.equal(errRes.json.result.total, 1);
    assert.equal(errRes.json.result.items[0].role, 'error');

    const cmdRes = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
      query: 'verify_alpha',
      onlyCommands: true
    });
    assert.equal(cmdRes.status, 200);
    assert.equal(cmdRes.json.result.total, 1);
    assert.equal(cmdRes.json.result.items[0].role, 'command');

    // 6) 分页 limit / offset / hasMore
    const page1 = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
      query: 'paged_alpha_item',
      limit: 2,
      offset: 0
    });
    assert.equal(page1.status, 200);
    assert.equal(page1.json.result.total, 3);
    assert.equal(page1.json.result.items.length, 2);
    assert.equal(page1.json.result.hasMore, true);

    const page2 = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
      query: 'paged_alpha_item',
      limit: 2,
      offset: 2
    });
    assert.equal(page2.status, 200);
    assert.equal(page2.json.result.total, 3);
    assert.equal(page2.json.result.items.length, 1);
    assert.equal(page2.json.result.hasMore, false);

    // 7) <3 字符查询走 LIKE 降级，并对 % _ \ ' " 注入字符参数化字面匹配无注入
    const shortRes = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
      query: 'db'
    });
    assert.equal(shortRes.status, 200);
    assert.equal(shortRes.json.result.degradedLike, true);
    assert.equal(shortRes.json.result.total, 1);
    const shortItem = shortRes.json.result.items[0];
    assert.ok(shortItem.snippet.includes('\u0001') && shortItem.snippet.includes('\u0002'));

    for (const specialNeedle of ['%', '%_', "_'", "'\"", '"\\', '\\', "'", '"']) {
      const spRes = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
        query: specialNeedle
      });
      assert.equal(spRes.status, 200, `特殊字符 ${specialNeedle} 查询不得报错`);
      assert.equal(spRes.json.result.degradedLike, true);
      assert.equal(spRes.json.result.total, 1, `特殊字符 ${specialNeedle} 应仅字面命中 literal_special_hit 行`);
      assert.ok(spRes.json.result.items[0].body.includes('literal_special_hit'));
    }

    // 单独验证 _ 作为字面下划线匹配，不会作为 LIKE 单字符通配符误命中无下划线的纯中英文行
    const underscoreRes = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
      query: '_'
    });
    assert.equal(underscoreRes.status, 200);
    assert.equal(underscoreRes.json.result.degradedLike, true);
    assert.equal(underscoreRes.json.result.total, 9);
    assert.equal(
      underscoreRes.json.result.items.some((item) => item.body.includes('对照记录')),
      false
    );

    // 包含全部 5 种特殊字符的复合查询同样无注入
    const comboRes = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
      query: "%_'\"\\"
    });
    assert.equal(comboRes.status, 200);
    assert.equal(comboRes.json.result.total, 1);
    assert.ok(comboRes.json.result.items[0].body.includes('literal_special_hit'));
  } finally {
    try {
      if (handle) await handle.shutdown('t1-cleanup');
    } finally {
      env.cleanup();
    }
  }
});

test('2. 反向用例：空查询、>200 字查询与非法参数经 RPC 与 HTTP /rpc 返回 INVALID_PARAMS (400)', async () => {
  const env = createIsolatedEnv('tg-search-t2-');
  let handle = null;

  try {
    handle = await startIsolatedSidecar(env);

    const badPayloads = [
      {},
      { query: '' },
      { query: '   \t\n  ' },
      { query: null },
      { query: 12345 },
      { query: 'a'.repeat(201) },
      { query: 'valid', sources: 'claude' },
      { query: 'valid', sources: ['unknown_source'] },
      { query: 'valid', limit: 0 },
      { query: 'valid', limit: 101 },
      { query: 'valid', limit: '10' },
      { query: 'valid', limit: null },
      { query: 'valid', offset: -1 },
      { query: 'valid', offset: 1.5 },
      { query: 'valid', fromMs: -10 },
      { query: 'valid', toMs: 'bad-ts' },
      { query: 'valid', onlyErrors: 'true' },
      { query: 'valid', onlyCommands: 1 },
      { query: 'valid', workspaceRoot: 999 }
    ];

    for (const params of badPayloads) {
      // 1) 直接校验 cdpBridge.dispatchRpc 抛出对象（code + status）
      await assert.rejects(
        () => handle.cdpBridge.dispatchRpc(INSIGHTS_RPC_METHODS.searchSessions, params),
        (err) => err && err.code === 'INVALID_PARAMS' && err.status === 400
      );

      // 2) 校验 HTTP POST /rpc 精确返回 400 JSON（而非 500）
      const httpRes = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, params);
      assert.equal(httpRes.status, 400, `参数 ${JSON.stringify(params)} 应返回 HTTP 400`);
      assert.equal(httpRes.json?.ok, false);
      assert.equal(httpRes.json?.code, 'INVALID_PARAMS');
      assert.ok(typeof httpRes.json?.error === 'string' && httpRes.json.error.length > 0);
    }

    // 边界合法值：trim 后 1 字与 200 字均返回 HTTP 200
    for (const okQuery of [' a ', 'k'.repeat(200)]) {
      const okRes = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, { query: okQuery });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.json?.ok, true);
      assert.equal(okRes.json?.result?.total, 0);
    }
  } finally {
    try {
      if (handle) await handle.shutdown('t2-cleanup');
    } finally {
      env.cleanup();
    }
  }
});

test('3. Claude 开关门控、热改不重启联动与 sourcePath 透出（并跳过 subagents/）', async () => {
  const env = createIsolatedEnv('tg-search-t3-');
  let handle = null;
  const baseTs = Date.now() - 3600_000;
  const recentIso1 = new Date(baseTs + 1000).toISOString();
  const recentIso2 = new Date(baseTs + 2000).toISOString();
  const recentIso3 = new Date(baseTs + 3000).toISOString();

  try {
    writeAgTranscript(env.appDataDir, 'conv-ag-gate', [
      { type: 'USER_INPUT', content: 'ag_gate_common_marker', ts: baseTs + 1000 }
    ]);

    const claudeMainPath = writeClaudeJsonl(env.claudeProjectsDir, 'proj-gate', 'sess-gate-main.jsonl', [
      { type: 'custom-title', customTitle: 'Claude 门控测试会话', cwd: env.wsA, timestamp: recentIso1 },
      { type: 'user', cwd: env.wsA, timestamp: recentIso2, message: { content: 'claude_gate_unique_token ag_gate_common_marker' } }
    ]);

    writeClaudeJsonl(env.claudeProjectsDir, 'proj-gate', join('sess-gate-main', 'subagents', 'agent-sub.jsonl'), [
      { type: 'user', cwd: env.wsA, timestamp: recentIso3, message: { content: 'claude_subagent_never_index' } }
    ]);

    handle = await startIsolatedSidecar(env);
    await handle.sessionSearchIndexer.triggerNow();

    // 1) 未开 indexClaudeHistory：status.claudeEnabled=false, claudeFiles=0，即使传 sources:['claude'] 结果为空
    const statusOff = await callRpc(handle, INSIGHTS_RPC_METHODS.searchStatus);
    assert.equal(statusOff.status, 200);
    assert.equal(statusOff.json.result.ok, true);
    assert.equal(statusOff.json.result.status.claudeEnabled, false);
    assert.equal(statusOff.json.result.status.agFiles, 1);
    assert.equal(statusOff.json.result.status.claudeFiles, 0);

    const clDeniedAll = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
      query: 'claude_gate_unique_token'
    });
    assert.equal(clDeniedAll.status, 200);
    assert.equal(clDeniedAll.json.result.total, 0);

    const clDeniedExplicit = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
      query: 'ag_gate_common_marker',
      sources: ['claude']
    });
    assert.equal(clDeniedExplicit.status, 200);
    assert.equal(clDeniedExplicit.json.result.total, 0);
    assert.deepEqual(clDeniedExplicit.json.result.items, []);

    // 2) 通过 panel.saveSettings 热开启 indexClaudeHistory（不重启 Sidecar），自动触发后台增量索引
    const enableClaudeRes = await callRpc(handle, 'panel.saveSettings', {
      patch: {
        modules: {
          insights: {
            search: {
              indexClaudeHistory: true
            }
          }
        }
      }
    });
    assert.equal(enableClaudeRes.status, 200);

    await waitFor(async () => {
      const st = await callRpc(handle, INSIGHTS_RPC_METHODS.searchStatus);
      return st.json?.result?.status?.claudeFiles === 1 && st.json?.result?.status?.indexing === false;
    });

    const clHitRes = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
      query: 'claude_gate_unique_token',
      sources: ['claude']
    });
    assert.equal(clHitRes.status, 200);
    assert.equal(clHitRes.json.result.total, 1);
    assert.equal(clHitRes.json.result.items[0].source, 'claude');
    assert.equal(clHitRes.json.result.items[0].sourcePath, claudeMainPath);
    assert.equal(existsSync(clHitRes.json.result.items[0].sourcePath), true);

    // 子代理目录始终跳过
    const subHitRes = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
      query: 'claude_subagent_never_index'
    });
    assert.equal(subHitRes.status, 200);
    assert.equal(subHitRes.json.result.total, 0);

    // 3) 再次热关闭 indexClaudeHistory（不重启 Sidecar）：即使库里已有 Claude 行，查询结果仍恒为空
    await callRpc(handle, 'panel.saveSettings', {
      patch: {
        modules: {
          insights: {
            search: {
              indexClaudeHistory: false
            }
          }
        }
      }
    });
    const clReDisabledRes = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
      query: 'claude_gate_unique_token',
      sources: ['claude']
    });
    assert.equal(clReDisabledRes.status, 200);
    assert.equal(clReDisabledRes.json.result.indexStatus.claudeEnabled, false);
    assert.equal(clReDisabledRes.json.result.total, 0);
  } finally {
    try {
      if (handle) await handle.shutdown('t3-cleanup');
    } finally {
      env.cleanup();
    }
  }
});

test('4. 后台索引进行中并发发起多路 HTTP /rpc 查询不阻塞且不报 SQLITE_BUSY', async () => {
  const env = createIsolatedEnv('tg-search-t4-');
  let handle = null;
  const baseTs = Date.now() - 3600_000;

  try {
    for (let i = 0; i < 24; i += 1) {
      writeAgTranscript(env.appDataDir, `conv-conc-${i}`, [
        { type: 'USER_INPUT', content: `concurrent_rpc_token item_${i}`, ts: baseTs + 10000 + i },
        { type: 'PLANNER_RESPONSE', content: `concurrent_rpc_reply item_${i}`, ts: baseTs + 11000 + i }
      ]);
    }

    handle = await startIsolatedSidecar(env, {
      sessionSearchOptions: {
        maxFiles: 4,
        catchupDelayMs: 10
      }
    });

    const batchPromise = handle.sessionSearchIndexer.triggerNow();

    // 索引尚未完成时立即并发发起 12 路 HTTP /rpc 查询与状态探测
    const concurrentJobs = [];
    for (let i = 0; i < 8; i += 1) {
      concurrentJobs.push(
        callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, { query: 'concurrent_rpc_token' })
      );
    }
    for (let i = 0; i < 4; i += 1) {
      concurrentJobs.push(callRpc(handle, INSIGHTS_RPC_METHODS.searchStatus));
    }

    const concurrentResults = await Promise.all(concurrentJobs);
    for (const res of concurrentResults) {
      assert.equal(res.status, 200, `并发查询不得返回非 200（实际 ${res.status}）`);
      assert.equal(res.json?.ok, true);
      assert.equal(JSON.stringify(res.json).includes('SQLITE_BUSY'), false);
    }
    assert.equal(typeof concurrentResults[8].json.result.status.indexing, 'boolean');

    const firstBatch = await batchPromise;
    assert.equal(firstBatch.ok, true);
    assert.equal(firstBatch.hasMoreWork, true);

    await waitFor(async () => {
      const st = await callRpc(handle, INSIGHTS_RPC_METHODS.searchStatus);
      return st.json?.result?.status?.totalFiles === 24 && st.json?.result?.status?.indexing === false;
    }, 8000);

    const finalSearch = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
      query: 'concurrent_rpc_token'
    });
    assert.equal(finalSearch.status, 200);
    assert.equal(finalSearch.json.result.total, 24);
  } finally {
    try {
      if (handle) await handle.shutdown('t4-cleanup');
    } finally {
      env.cleanup();
    }
  }
});

test('5. 关闭 modules.insights.search.enabled 后追加 transcript 并触发调度零写入，重开后恢复', async () => {
  const env = createIsolatedEnv('tg-search-t5-');
  let handle = null;
  const baseTs = Date.now() - 3600_000;

  try {
    writeAgTranscript(env.appDataDir, 'conv-toggle-e2e', [
      { type: 'USER_INPUT', content: 'toggle_initial_hit', ts: baseTs + 1000 }
    ]);

    handle = await startIsolatedSidecar(env);
    await handle.sessionSearchIndexer.triggerNow();

    const beforeStatus = await callRpc(handle, INSIGHTS_RPC_METHODS.searchStatus);
    assert.equal(beforeStatus.json.result.status.totalDocs, 1);

    // 1) 关闭 search.enabled
    await callRpc(handle, 'panel.saveSettings', {
      patch: {
        modules: {
          insights: {
            search: {
              enabled: false
            }
          }
        }
      }
    });

    const offStatus = await callRpc(handle, INSIGHTS_RPC_METHODS.searchStatus);
    assert.equal(offStatus.status, 200);
    assert.equal(offStatus.json.result.status.enabled, false);

    const offSearch = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
      query: 'toggle_initial_hit'
    });
    assert.equal(offSearch.status, 200);
    assert.equal(offSearch.json.result.indexStatus.enabled, false);

    // 2) 追加新行与新会话并触发调度：必须跳过且零写入
    appendAgTranscript(env.appDataDir, 'conv-toggle-e2e', [
      { type: 'PLANNER_RESPONSE', content: 'should_not_index_while_disabled', ts: baseTs + 2000 }
    ]);
    writeAgTranscript(env.appDataDir, 'conv-toggle-e2e-2', [
      { type: 'USER_INPUT', content: 'new_conv_blocked_while_disabled', ts: baseTs + 3000 }
    ]);

    const skipRes = await handle.sessionSearchIndexer.triggerNow();
    assert.equal(skipRes.skipped, true);
    assert.equal(skipRes.reason, 'disabled');

    const afterSkipStatus = await callRpc(handle, INSIGHTS_RPC_METHODS.searchStatus);
    assert.equal(afterSkipStatus.json.result.status.totalDocs, 1);
    assert.equal(
      (await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, { query: 'should_not_index_while_disabled' })).json.result.total,
      0
    );
    assert.equal(
      (await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, { query: 'new_conv_blocked_while_disabled' })).json.result.total,
      0
    );

    // 3) 重新开启 search.enabled 后，热重载自动触发索引追平新增内容
    await callRpc(handle, 'panel.saveSettings', {
      patch: {
        modules: {
          insights: {
            search: {
              enabled: true
            }
          }
        }
      }
    });

    await waitFor(async () => {
      const st = await callRpc(handle, INSIGHTS_RPC_METHODS.searchStatus);
      return st.json?.result?.status?.totalDocs === 3;
    });

    const recoveredHit = await callRpc(handle, INSIGHTS_RPC_METHODS.searchSessions, {
      query: 'should_not_index_while_disabled'
    });
    assert.equal(recoveredHit.status, 200);
    assert.equal(recoveredHit.json.result.total, 1);
  } finally {
    try {
      if (handle) await handle.shutdown('t5-cleanup');
    } finally {
      env.cleanup();
    }
  }
});

test('6. insights.searchStatus 在未建库与禁用时不新建 search-fts.db，且默认隔离目录不读宿主语料', async () => {
  const envA = createIsolatedEnv('tg-search-t6a-');
  const envB = createIsolatedEnv('tg-search-t6b-');
  let handleA = null;
  let handleB = null;

  try {
    const dbPathA = getSearchFtsDbPath({ dataDir: envA.dataDir });
    handleA = await startIsolatedSidecar(envA, { searchInitialDelayMs: 60_000 });

    // 未建库时查询状态与搜索绝不新建 search-fts.db
    const st1 = await callRpc(handleA, INSIGHTS_RPC_METHODS.searchStatus);
    assert.equal(st1.status, 200);
    assert.equal(st1.json.result.ok, true);
    assert.equal(st1.json.result.status.enabled, true);
    assert.equal(st1.json.result.status.totalDocs, 0);
    assert.equal(st1.json.result.status.dbBytes, 0);
    assert.equal(existsSync(dbPathA), false);

    const sr1 = await callRpc(handleA, INSIGHTS_RPC_METHODS.searchSessions, { query: 'anything_missing' });
    assert.equal(sr1.status, 200);
    assert.equal(sr1.json.result.total, 0);
    assert.equal(existsSync(dbPathA), false);

    // 禁用开关并触发调度与状态查询后仍不新建 search-fts.db
    saveSettings({ modules: { insights: { search: { enabled: false } } } }, { dataDir: envA.dataDir });
    const trigRes = await handleA.sessionSearchIndexer.triggerNow();
    assert.equal(trigRes.skipped, true);
    const stDisabled = await callRpc(handleA, INSIGHTS_RPC_METHODS.searchStatus);
    assert.equal(stDisabled.status, 200);
    assert.equal(stDisabled.json.result.status.enabled, false);
    assert.equal(existsSync(dbPathA), false);

    // 仅传 dataDir 时自动落到 .isolated-app / .isolated-claude-projects，绝不扫描真实宿主历史语料
    handleB = await startIsolatedSidecar(envB, { omitDirs: true });
    const isoBatch = await handleB.sessionSearchIndexer.triggerNow();
    assert.equal(isoBatch.ok, true);
    assert.equal(isoBatch.scannedFiles, 0);
    assert.equal(isoBatch.indexedDocs, 0);
    const isoStatus = await callRpc(handleB, INSIGHTS_RPC_METHODS.searchStatus);
    assert.equal(isoStatus.status, 200);
    assert.equal(isoStatus.json.result.status.totalFiles, 0);
    assert.equal(isoStatus.json.result.status.totalDocs, 0);
  } finally {
    try {
      if (handleA) await handleA.shutdown('t6a-cleanup');
    } finally {
      try {
        if (handleB) await handleB.shutdown('t6b-cleanup');
      } finally {
        envA.cleanup();
        envB.cleanup();
      }
    }
  }
});

test('7. panel.getCapabilities 经 HTTP /rpc 正常透出 scultaInjectStats 统计字段', async () => {
  const env = createIsolatedEnv('tg-search-t7-');
  let handle = null;

  try {
    handle = await startIsolatedSidecar(env);

    // 1) 空库初始返回零值默认统计
    const emptyCap = await callRpc(handle, 'panel.getCapabilities', { workspaceRoot: env.wsA });
    assert.equal(emptyCap.status, 200);
    assert.equal(emptyCap.json?.ok, true);
    assert.deepEqual(emptyCap.json?.result?.scultaInjectStats, {
      totalInjects: 0,
      editedCount: 0,
      noEditCount: 0,
      pendingCount: 0,
      adoptionRatePct: null,
      lastInjectAt: 0
    });

    // 2) 写入隔离 Sculta 注入与采纳信号后再次经 /rpc 获取精确聚合
    const tBase = Date.parse('2026-12-10T10:00:00Z');
    insertFrictionSignals(
      [
        { uid: 'rpc-sc-1', ts: tBase + 1000, workspaceHash: 'ws-sc', conversationId: 'c1', signalType: 'inject', target: 'sculta_3d', processed: 1 },
        { uid: 'rpc-sc-2', ts: tBase + 2000, workspaceHash: 'ws-sc', conversationId: 'c2', signalType: 'inject', target: 'sculta3d', processed: 1 },
        { uid: 'rpc-sc-3', ts: tBase + 5000, workspaceHash: 'ws-sc', conversationId: 'c3', signalType: 'inject', target: 'sculta_3d', processed: 0 },
        { uid: 'rpc-sc-o1', ts: tBase + 3000, workspaceHash: 'ws-sc', conversationId: 'c1', signalType: 'inject_outcome', target: 'sculta_3d', fingerprint: 'edited' },
        { uid: 'rpc-sc-o2', ts: tBase + 4000, workspaceHash: 'ws-sc', conversationId: 'c2', signalType: 'inject_outcome', target: 'sculta3d', fingerprint: 'no_edit' }
      ],
      { dataDir: env.dataDir, now: tBase }
    );

    const populatedCap = await callRpc(handle, 'panel.getCapabilities', { workspaceRoot: env.wsA });
    assert.equal(populatedCap.status, 200);
    assert.equal(populatedCap.json?.ok, true);
    assert.deepEqual(populatedCap.json?.result?.scultaInjectStats, {
      totalInjects: 3,
      editedCount: 1,
      noEditCount: 1,
      pendingCount: 1,
      adoptionRatePct: 50,
      lastInjectAt: tBase + 5000
    });
  } finally {
    try {
      if (handle) await handle.shutdown('t7-cleanup');
    } finally {
      env.cleanup();
    }
  }
});
