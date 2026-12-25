import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import { detectCodegraphWorkspace, formatCodegraphInjectMessage } from '../src/core/codegraph-detect.mjs';
import { analyzeTurnResearchExploration } from '../src/modules/quota-guard/on-demand-inject.mjs';
import { inspectSubagentPromptMode } from '../src/modules/quota-guard/blueprint-guard.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { bindBlueprintConversation, writeBlueprint } from '../src/core/blueprint.mjs';

const BASE_NOW = Date.parse('2026-12-19T06:10:00Z');
const ts = (sec) => new Date(Date.parse('2026-12-19T06:00:00Z') + sec * 1000).toISOString();
const SQLITE_DUMMY = Buffer.concat([Buffer.from('SQLite format 3\0', 'ascii'), Buffer.alloc(32)]);

function createEnv(t, { withGit = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tg-cg-del-'));
  const workspaceRoot = join(root, 'repo');
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });

  if (withGit) {
    const git = (...args) => execFileSync('git', ['-C', workspaceRoot, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    git('init', '-q');
    git('config', 'user.name', 'Test User');
    git('config', 'user.email', 'test@example.invalid');
  }

  const sumDb = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  sumDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      agent_name text NOT NULL DEFAULT '',
      parent_conversation_id text NOT NULL DEFAULT '',
      killed numeric NOT NULL DEFAULT 0,
      status text NOT NULL DEFAULT '',
      last_modified_time datetime NOT NULL DEFAULT ''
    );
  `);

  t.after(() => {
    try { sumDb.close(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  });

  const addConv = (id, { agentName = '', parentId = '', status = 'CASCADE_RUN_STATUS_IDLE' } = {}) => {
    sumDb
      .prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, agentName, parentId, 0, status, '2026-12-19 12:00:00');
  };

  const writeTranscript = (convId, entries, { full = false } = {}) => {
    const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, full ? 'transcript_full.jsonl' : 'transcript.jsonl');
    writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    return file;
  };

  const registerSubagent = (parentId, subId, {
    role = 'Worker',
    typeName = 'self',
    status = 'CASCADE_RUN_STATUS_IDLE',
    spawnStepIndex = 5,
    entries = [],
    writeBothLogs = true
  } = {}) => {
    addConv(subId, { agentName: typeName, parentId, status });
    const subDir = join(appDataDir, 'brain', parentId, '.system_generated', 'subagents');
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, `${subId}.json`), JSON.stringify({
      conversationId: subId,
      spawnStepIndex,
      subagentDescriptor: { role, typeName }
    }), 'utf8');
    if (entries.length > 0) {
      writeTranscript(subId, entries, { full: false });
      if (writeBothLogs) {
        writeTranscript(subId, entries, { full: true });
      }
    }
  };

  return { root, workspaceRoot, dataDir, appDataDir, addConv, writeTranscript, registerSubagent };
}

function makeToolTurn(step, sec, toolCalls) {
  return {
    type: 'PLANNER_RESPONSE',
    model: 'gemini-helium-high',
    status: 'DONE',
    step_index: step,
    created_at: ts(sec),
    tool_calls: toolCalls
  };
}

function makeGeneric(step, sec, content) {
  return {
    type: 'GENERIC',
    status: 'DONE',
    step_index: step,
    created_at: ts(sec),
    content
  };
}

function makeReadOutput(text) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  return `Showing lines 1-${lines.length} of ${lines.length}\n` + lines.map((l, idx) => `${idx + 1}: ${l}`).join('\n');
}

test('CodeGraph 通道 F：无索引零写盘、SQLite 魔数与 hop 边界、UNC URI、多角色覆盖与压缩重注', (t) => {
  const env = createEnv(t);
  const convId = 'conv-cg-1';
  env.addConv(convId);

  // 1) 无 .codegraph/ 时零注入且零写盘
  const resNoIndex = dispatchHookEvent('PreInvocation', {
    conversationId: convId,
    workspacePaths: [env.workspaceRoot],
    invocationNum: 0,
    lastUserInput: '查看路由结构'
  }, { ...env, now: BASE_NOW });
  assert.doesNotMatch(JSON.stringify(resNoIndex || {}), /CodeGraph/);
  const stateDir = join(env.dataDir, 'state');
  if (existsSync(stateDir)) {
    for (const file of readdirSync(stateDir).filter((f) => f.endsWith('.json'))) {
      assert.doesNotMatch(readFileSync(join(stateDir, file), 'utf8'), /onDemandCodegraph/, `${file} 不应存在 CodeGraph 状态写盘`);
    }
  }

  // 2) 损坏的非 SQLite codegraph.db 必须跳过（不误注入）
  const cgDir = join(env.workspaceRoot, '.codegraph');
  mkdirSync(cgDir, { recursive: true });
  writeFileSync(join(cgDir, 'codegraph.db'), 'not-a-sqlite-header', 'utf8');
  assert.equal(detectCodegraphWorkspace([env.workspaceRoot]), null);

  // 3) 写入合法 SQLite 魔数头；验证 hop=2 命中、hop=3 超界返回 null、UNC URI 不误映射到本地盘符
  writeFileSync(join(cgDir, 'codegraph.db'), SQLITE_DUMMY);
  const subHop2 = join(env.workspaceRoot, 'src', 'modules');
  const subHop3 = join(env.workspaceRoot, 'src', 'modules', 'deep');
  mkdirSync(subHop3, { recursive: true });
  const detected = detectCodegraphWorkspace([subHop2]);
  assert.ok(detected?.found);
  assert.equal(detected.projectPath, env.workspaceRoot.replace(/\\/g, '/'));
  assert.equal(detectCodegraphWorkspace([subHop3]), null, '超过 2 层父目录不应向上越界命中');
  assert.equal(detectCodegraphWorkspace(['file://nonexistent-host-xyz/share/repo']), null);
  assert.match(formatCodegraphInjectMessage(detected.projectPath), /codegraph_explore/);
  assert.match(formatCodegraphInjectMessage(detected.projectPath, { isSwarmWorker: true }), /codegraph explore/);

  // 4) 顶层主会话首次命中注入精确 projectPath 与懒加载直调签名
  const resHit = dispatchHookEvent('PreInvocation', {
    conversationId: convId,
    workspacePaths: [subHop2],
    invocationNum: 0,
    lastUserInput: '排查跨模块调用链'
  }, { ...env, now: BASE_NOW + 1000 });
  const joinedHit = (resHit?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
  assert.match(joinedHit, /天工 CodeGraph 已索引/);
  assert.ok(joinedHit.includes(env.workspaceRoot.replace(/\\/g, '/')));
  assert.match(joinedHit, /call_mcp_tool/);

  // 5) 同会话未压缩二次触发自动去重；压缩后自动重注
  const resDup = dispatchHookEvent('PreInvocation', {
    conversationId: convId,
    workspacePaths: [subHop2],
    invocationNum: 1,
    lastUserInput: '继续'
  }, { ...env, now: BASE_NOW + 2000 });
  assert.doesNotMatch((resDup?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n'), /CodeGraph/);

  env.writeTranscript(convId, [
    { type: 'USER_INPUT', step_index: 0, created_at: ts(1) },
    { type: 'CHECKPOINT', step_index: 5, created_at: ts(5), content: 'Compacted conversation summary' }
  ]);
  const resCompact = dispatchHookEvent('PreInvocation', {
    conversationId: convId,
    workspacePaths: [subHop2],
    invocationNum: 2,
    lastUserInput: '继续排查'
  }, { ...env, now: BASE_NOW + 3000 });
  assert.match((resCompact?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n'), /天工压缩后锚点重注·CodeGraph/);

  // 6) research 子代理获得 MCP 引导，swarm_worker 获得 CLI 引导，browser/monitor 排除，#skip-codegraph 生效
  const subResearch = 'sub-cg-research';
  const subWorker = 'sub-cg-worker';
  const subBrowser = 'sub-cg-browser';
  const subMonitor = 'sub-cg-monitor';
  env.registerSubagent(convId, subResearch, { role: 'Explorer', typeName: 'research' });
  env.addConv(subWorker, { agentName: 'worker-backend', parentId: convId });
  env.registerSubagent(convId, subBrowser, { role: 'Browser', typeName: 'browser' });
  env.addConv(subMonitor, { agentName: 'monitor', parentId: convId });

  const msgR = (dispatchHookEvent('PreInvocation', {
    conversationId: subResearch, parentConversationId: convId, workspacePaths: [env.workspaceRoot], invocationNum: 0, lastUserInput: '探索模块'
  }, { ...env, now: BASE_NOW + 4000 })?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
  assert.match(msgR, /call_mcp_tool/);

  const msgW = (dispatchHookEvent('PreInvocation', {
    conversationId: subWorker, parentConversationId: convId, workspacePaths: [env.workspaceRoot], invocationNum: 0, lastUserInput: '实现接口'
  }, { ...env, now: BASE_NOW + 4200 })?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
  assert.match(msgW, /codegraph explore/);

  const msgB = (dispatchHookEvent('PreInvocation', {
    conversationId: subBrowser, parentConversationId: convId, workspacePaths: [env.workspaceRoot], invocationNum: 0, lastUserInput: '打开页面'
  }, { ...env, now: BASE_NOW + 4400 })?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
  assert.doesNotMatch(msgB, /CodeGraph/);

  const msgM = (dispatchHookEvent('PreInvocation', {
    conversationId: subMonitor, parentConversationId: convId, workspacePaths: [env.workspaceRoot], invocationNum: 0, lastUserInput: '巡检'
  }, { ...env, now: BASE_NOW + 4600 })?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
  assert.doesNotMatch(msgM, /CodeGraph/);

  const convSkip = 'conv-cg-skip';
  env.addConv(convSkip);
  const msgSkip = (dispatchHookEvent('PreInvocation', {
    conversationId: convSkip, workspacePaths: [env.workspaceRoot], invocationNum: 0, lastUserInput: '排查问题 #skip-codegraph'
  }, { ...env, now: BASE_NOW + 5000 })?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
  assert.doesNotMatch(msgSkip, /CodeGraph/);
});

test('调研隔离通道 G：无前缀 call_mcp_tool、路径规范化去重、超 512KB 锚点稳定与指令剥离', (t) => {
  const env = createEnv(t);

  // 1) 直接单测 analyzeTurnResearchExploration：无前缀 quick_outline/read_slices/view_file 与 ./ 相对路径规范化去重（覆盖 Windows 盘符与 POSIX 路径）
  const statsMcp = analyzeTurnResearchExploration([
    makeToolTurn(1, 1, [
      { name: 'call_mcp_tool', args: { ToolName: 'quick_outline', Arguments: { cwd: 'd:/repo', paths: ['./src/a.ts', 'src/b.ts'] } } },
      { name: 'call_mcp_tool', args: { ToolName: 'read_slices', Arguments: { cwd: 'd:/repo', lineRanges: ['src/b.ts:1-20', './src/c.ts:1-10'] } } },
      { name: 'call_mcp_tool', args: { ToolName: 'view_file', Arguments: { Path: 'd:/repo/src/a.ts' } } }
    ])
  ]);
  assert.equal(statsMcp.exploreCallCount, 3);
  assert.equal(statsMcp.uniqueFileCount, 3, '同文件的 ./ 与绝对路径必须折叠为同一文件');

  const statsPosix = analyzeTurnResearchExploration([
    makeToolTurn(1, 1, [
      { name: 'call_mcp_tool', args: { ToolName: 'quick_outline', Arguments: { cwd: '/workspace/repo', paths: ['./src/a.ts', 'src/../src/b.ts'] } } },
      { name: 'read_file', args: { Path: '/workspace/repo/src/a.ts' } },
      { name: 'call_mcp_tool', args: { ToolName: 'quick_outline', Arguments: { cwd: '/', paths: ['./etc/hosts'] } } },
      { name: 'read_file', args: { Path: '/etc/hosts' } }
    ])
  ]);
  assert.equal(statsPosix.exploreCallCount, 4);
  assert.equal(statsPosix.uniqueFileCount, 3);

  // 2) 仅读 3 个不同文件（混合 ./ 与绝对路径 6 次调用 < 8）：不误触发
  const convLow = 'conv-ri-low';
  env.addConv(convLow);
  env.writeTranscript(convLow, [
    { type: 'USER_INPUT', step_index: 1, created_at: ts(1), content: '<USER_REQUEST>排查单会话胶水委派 bug</USER_REQUEST>' },
    makeToolTurn(2, 2, [
      { name: 'read_file', args: { Path: 'd:/repo/src/a.ts' } },
      { name: 'read_file', args: { Path: 'd:/repo/src/b.ts' } },
      { name: 'read_file', args: { Path: 'd:/repo/src/c.ts' } },
      { name: 'mcp_agy-fast_fast_quick_outline', args: { cwd: 'd:/repo', paths: ['./src/a.ts', './src/b.ts', './src/c.ts'] } }
    ])
  ]);
  const lowRes = dispatchHookEvent('PreInvocation', {
    conversationId: convLow, workspacePaths: [env.workspaceRoot], invocationNum: 1, lastUserInput: '排查单会话胶水委派 bug'
  }, { ...env, now: BASE_NOW });
  assert.doesNotMatch((lowRes?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n'), /调研隔离提醒/);

  // 3) 业务词“单会话”或代码块中的“不要派子代理”不应误抑制提醒；达到 6 不同文件触发 1 次并去重
  const convHit = 'conv-ri-hit';
  env.addConv(convHit);
  const promptWithCodeQuote = '排查单会话胶水委派 bug，注意注释里写着：\n```\n不要派子代理\n```';
  env.writeTranscript(convHit, [
    { type: 'USER_INPUT', step_index: 1, created_at: ts(1), content: `<USER_REQUEST>${promptWithCodeQuote}</USER_REQUEST>` },
    makeToolTurn(2, 2, Array.from({ length: 6 }, (_, i) => ({ name: 'read_file', args: { Path: `d:/repo/src/f${i}.ts` } })))
  ]);
  const hitText = (dispatchHookEvent('PreInvocation', {
    conversationId: convHit, workspacePaths: [env.workspaceRoot], invocationNum: 2, lastUserInput: promptWithCodeQuote
  }, { ...env, now: BASE_NOW + 1000 })?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
  assert.match(hitText, /天工调研隔离提醒/);
  assert.match(hitText, /6 个不同文件/);

  // 同轮二次去重
  const dupText = (dispatchHookEvent('PreInvocation', {
    conversationId: convHit, workspacePaths: [env.workspaceRoot], invocationNum: 3, lastUserInput: promptWithCodeQuote
  }, { ...env, now: BASE_NOW + 1500 })?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
  assert.doesNotMatch(dupText, /调研隔离提醒/);

  // 4) 超 512KB 大单轮（USER_INPUT 被挤出尾窗）：entries[0] 滑动也不得每步重复提醒
  const convHuge = 'conv-ri-huge';
  env.addConv(convHuge);
  const bigPad = 'x'.repeat(200_000);
  const hugeEntries = [
    { type: 'USER_INPUT', step_index: 1, created_at: ts(1), content: '<USER_REQUEST>大单轮摸底</USER_REQUEST>' },
    makeGeneric(2, 2, bigPad),
    makeGeneric(3, 3, bigPad),
    makeGeneric(4, 4, bigPad),
    makeToolTurn(5, 5, Array.from({ length: 6 }, (_, i) => ({ name: 'read_file', args: { Path: `d:/repo/src/h${i}.ts` } })))
  ];
  env.writeTranscript(convHuge, hugeEntries);
  const huge1 = (dispatchHookEvent('PreInvocation', {
    conversationId: convHuge, workspacePaths: [env.workspaceRoot], invocationNum: 2, lastUserInput: '大单轮摸底'
  }, { ...env, now: BASE_NOW + 2000 })?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
  assert.match(huge1, /天工调研隔离提醒/);

  // 追加更多输出推动 512KB 尾窗向前滑动，entries[0] 发生变化，仍应稳定去重
  hugeEntries.push(makeGeneric(6, 6, bigPad), makeToolTurn(7, 7, [{ name: 'read_file', args: { Path: 'd:/repo/src/h9.ts' } }]));
  env.writeTranscript(convHuge, hugeEntries);
  const huge2 = (dispatchHookEvent('PreInvocation', {
    conversationId: convHuge, workspacePaths: [env.workspaceRoot], invocationNum: 3, lastUserInput: '大单轮摸底'
  }, { ...env, now: BASE_NOW + 2500 })?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
  assert.doesNotMatch(huge2, /调研隔离提醒/);

  // 5) 显式要求「不要派子代理」与 #skip-research-remind 逃生口均不触发
  for (const [cid, input] of [
    ['conv-ri-nodel', '单会话自己做，不要派子代理'],
    ['conv-ri-skip', '摸底全链路 #skip-research-remind']
  ]) {
    env.addConv(cid);
    env.writeTranscript(cid, [
      { type: 'USER_INPUT', step_index: 1, created_at: ts(1) },
      makeToolTurn(2, 2, Array.from({ length: 8 }, (_, i) => ({ name: 'read_file', args: { Path: `d:/repo/src/x${i}.ts` } })))
    ]);
    const out = (dispatchHookEvent('PreInvocation', {
      conversationId: cid, workspacePaths: [env.workspaceRoot], invocationNum: 2, lastUserInput: input
    }, { ...env, now: BASE_NOW + 3000 })?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
    assert.doesNotMatch(out, /调研隔离提醒/);
  }
});

test('单会话 [delegate] 胶水委派：L2 路由、同轮 TOCTOU 防竞态、多工作区防冲突、正文防伪造与未核实蓝图不可绕过', (t) => {
  const env = createEnv(t);
  const wsB = join(env.root, 'repo-b');
  mkdirSync(wsB, { recursive: true });
  saveSettings({
    modules: {
      quotaGuard: {
        modelRouting: {
          researchSubagentModel: 'gemini-helium-high',
          overrideSubagentFlash: true,
          roles: { l2Worker: 'gemini-helium-xhigh' }
        }
      }
    }
  }, { dataDir: env.dataDir });

  // 1) 正文含 content=[readonly] 的 [delegate] 绝不能被误判为 readonly（[M2] 回归）
  const poisonSub = 'sub-poison-m2';
  env.writeTranscript(poisonSub, [
    { type: 'USER_INPUT', step_index: 0, created_at: ts(1), content: '<USER_REQUEST>\n[delegate]\n写范围: src/a.ts\n任务: 检查 content=[readonly]\n说明\n</USER_REQUEST>' }
  ]);
  assert.equal(inspectSubagentPromptMode(join(env.appDataDir, 'brain'), poisonSub), 'delegate');

  const convId = 'conv-del-1';
  env.addConv(convId);
  const validPrompt = '[delegate]\n写范围: src/a.ts, src/b.ts\n目标: 将「具体机构」替换为「托盘归属」';

  // 2) 缺「写范围:」被拒绝
  const badRes = dispatchHookEvent('PreToolUse', {
    conversationId: convId,
    workspacePaths: [env.workspaceRoot],
    toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Rename Glue', Prompt: '[delegate]\n改文案', Model: 'flash' } }
  }, { ...env, now: BASE_NOW });
  assert.equal(badRes.decision, 'deny');
  assert.match(badRes.reason, /写范围/);

  // 3) 合规 [delegate] 放行 + 路由至 L2 + 尾注；同轮紧接着发第 2 个 [delegate] 或并行 edit_file 被 TOCTOU 预占租约拦截（[M4] 回归）
  const okFlash = dispatchHookEvent('PreToolUse', {
    conversationId: convId,
    workspacePaths: [env.workspaceRoot, wsB],
    toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Rename Glue', Prompt: validPrompt, Model: 'flash' } }
  }, { ...env, now: BASE_NOW + 500 });
  assert.equal(okFlash.decision, 'allow');
  assert.equal(okFlash.overwrite?.Model, 'Gemini Helium (XHigh)');
  assert.match(okFlash.overwrite?.Prompt || '', /【天工胶水委派】/);

  const denyParallelGlue = dispatchHookEvent('PreToolUse', {
    conversationId: convId,
    workspacePaths: [env.workspaceRoot, wsB],
    toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Glue 2', Prompt: validPrompt, Model: 'flash' } }
  }, { ...env, now: BASE_NOW + 600 });
  assert.equal(denyParallelGlue.decision, 'deny');
  assert.match(denyParallelGlue.reason, /串行单在途/);

  const denyParallelEditWsB = dispatchHookEvent('PreToolUse', {
    conversationId: convId,
    workspacePaths: [env.workspaceRoot, wsB],
    toolCall: { name: 'edit_file', args: { Path: join(wsB, 'src/other.ts'), Target: 'a', Replacement: 'b' } }
  }, { ...env, now: BASE_NOW + 650 });
  assert.equal(denyParallelEditWsB.decision, 'deny', '多工作区第二工作区 wsB 也必须受在途防冲突保护（[m4]）');
  assert.match(denyParallelEditWsB.reason, /单会话胶水防冲突/);

  // 4) 工作区外 scratch 文件与 .tiangong/ 文件不受临时防冲突锁影响
  const allowOutside = dispatchHookEvent('PreToolUse', {
    conversationId: convId,
    workspacePaths: [env.workspaceRoot, wsB],
    toolCall: { name: 'write_file', args: { Path: join(env.root, 'outside-scratch.txt'), Content: 'ok' } }
  }, { ...env, now: BASE_NOW + 700 });
  assert.notEqual(allowOutside?.decision, 'deny');

  // 5) 新派出的 self 入库转为 IDLE 后，立即释放预占租约与防冲突锁；独立会话测试省略 Model 与显式具名模型
  env.registerSubagent(convId, 'sub-glue-finished', {
    role: 'Rename Glue', typeName: 'self', status: 'CASCADE_RUN_STATUS_IDLE'
  });
  const allowAfterIdle = dispatchHookEvent('PreToolUse', {
    conversationId: convId,
    workspacePaths: [env.workspaceRoot, wsB],
    toolCall: { name: 'edit_file', args: { Path: join(wsB, 'src/other.ts'), Target: 'a', Replacement: 'b' } }
  }, { ...env, now: BASE_NOW + 800 });
  assert.notEqual(allowAfterIdle?.decision, 'deny');

  const convExplicit = 'conv-del-explicit';
  env.addConv(convExplicit);
  const okExplicit = dispatchHookEvent('PreToolUse', {
    conversationId: convExplicit,
    workspacePaths: [env.workspaceRoot],
    toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Glue', Prompt: validPrompt, Model: 'Gemini Neon (High)' } }
  }, { ...env, now: BASE_NOW + 900 });
  assert.equal(okExplicit.decision, 'allow');
  assert.equal(okExplicit.overwrite?.Model, undefined);
  assert.match(okExplicit.overwrite?.Prompt || '', /【天工胶水委派】/);

  // 6) 未核实完成态工程蓝图（status=completed 但缺 landed 凭据）绝不可被 [delegate] 绕过（[M3] 回归）
  const convBp = 'conv-del-unverified-bp';
  env.addConv(convBp);
  const bpPath = join(env.workspaceRoot, '.tiangong', 'swarm-blueprint.json');
  writeBlueprint(bpPath, {
    version: 2,
    id: 'bp-unverified-done',
    kind: 'engineering',
    orchestration: 'swarm',
    status: 'completed',
    workspaceRoot: env.workspaceRoot,
    activeConversationId: convBp,
    phases: [{
      id: 'p1',
      title: 'Phase 1',
      status: 'completed',
      stages: {
        build: {
          status: 'completed',
          waves: [{
            id: 'w1',
            slices: [{ id: 's1', owner: 'eng-1', tier: 'l2', writeScopes: ['src/a.ts'], dependsOn: [], verifyCmd: 'npm test', status: 'completed' }]
          }]
        }
      }
    }]
  });
  bindBlueprintConversation(convBp, env.workspaceRoot, { blueprintPath: bpPath, dataDir: env.dataDir, now: BASE_NOW + 2000 });

  const denyUnverifiedBp = dispatchHookEvent('PreToolUse', {
    conversationId: convBp,
    workspacePaths: [env.workspaceRoot],
    toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Rename Glue', Prompt: validPrompt, Model: 'flash' } }
  }, { ...env, now: BASE_NOW + 2100 });
  assert.equal(denyUnverifiedBp.decision, 'deny');
  assert.match(denyUnverifiedBp.reason, /蓝图/);
});

test('审查与实机门禁闭环：合并 [delegate] 写入、补审放行、跨轮唤醒及直连 MCP / Git 引号防绕过', (t) => {
  const env = createEnv(t, { withGit: true });
  const files = ['src/core.ts', 'src/glue1.ts', 'src/glue2.ts', 'src/glue3.ts'];
  mkdirSync(join(env.workspaceRoot, 'src'), { recursive: true });
  const bigV2 = (rel) => Array.from({ length: 6 }, (_, i) => `export const v${i} = '${rel}-v2';`).join('\n') + '\n';
  for (const rel of files) {
    writeFileSync(join(env.workspaceRoot, rel), `export const v = '${rel}-v1';\n`, 'utf8');
  }
  execFileSync('git', ['-C', env.workspaceRoot, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', env.workspaceRoot, 'commit', '-q', '-m', 'init'], { stdio: 'ignore' });
  for (const rel of files) {
    writeFileSync(join(env.workspaceRoot, rel), bigV2(rel), 'utf8');
  }

  // 场景 A：主会话改 1 文件 + [delegate] 改 3 文件 -> 合并 4 文件拦截；随后派盲审漏审 glue1-3 仍拦，补审全 4 文件放行
  const convA = 'conv-merge-full';
  const subGlueA = 'sub-glue-a';
  const subRevA = 'sub-rev-a';
  env.addConv(convA);
  env.writeTranscript(convA, [
    { type: 'USER_INPUT', step_index: 1, created_at: ts(1) },
    makeToolTurn(2, 2, [{ name: 'edit_file', args: { Path: 'src/core.ts', Target: "export const v = 'src/core.ts-v1';", Replacement: bigV2('src/core.ts').trimEnd() } }]),
    makeToolTurn(3, 5, [{ name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Glue 核验', Prompt: '[delegate]\n写范围: src/glue*.ts\n修改并检查代码改动', Model: 'flash' } }]),
    makeGeneric(4, 6, `Created the following subagent:\n${JSON.stringify({ conversationId: subGlueA }, null, 2)}`),
    { type: 'SYSTEM_MESSAGE', step_index: 5, created_at: ts(15), content: `[Message] timestamp=${ts(15)} sender=${subGlueA} priority=MESSAGE_PRIORITY_HIGH content=完成` },
    makeToolTurn(6, 20, [{ name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Code Reviewer', Prompt: '请独立盲审本次全部核心与胶水代码改动及边界逻辑，逐文件核验风险', Model: 'flash' } }]),
    makeGeneric(7, 21, `Created the following subagent:\n${JSON.stringify({ conversationId: subRevA }, null, 2)}`)
  ]);
  env.registerSubagent(convA, subGlueA, {
    role: 'Glue 核验',
    typeName: 'self',
    spawnStepIndex: 3,
    entries: [
      { type: 'SYSTEM_MESSAGE', step_index: 0, created_at: ts(6), content: `[Message] sender=${convA} content=[delegate]\n写范围: src/glue*.ts\n改名` },
      makeToolTurn(1, 10, [
        { name: 'edit_file', args: { Path: 'src/glue1.ts', Target: "export const v = 'src/glue1.ts-v1';", Replacement: bigV2('src/glue1.ts').trimEnd() } },
        { name: 'edit_file', args: { Path: 'src/glue2.ts', Target: "export const v = 'src/glue2.ts-v1';", Replacement: bigV2('src/glue2.ts').trimEnd() } },
        { name: 'edit_file', args: { Path: 'src/glue3.ts', Target: "export const v = 'src/glue3.ts-v1';", Replacement: bigV2('src/glue3.ts').trimEnd() } }
      ])
    ]
  });
  env.registerSubagent(convA, subRevA, {
    role: 'Code Reviewer',
    typeName: 'research',
    spawnStepIndex: 6,
    entries: [
      makeToolTurn(1, 22, [{ name: 'read_file', args: { Path: 'src/core.ts' } }]),
      makeGeneric(2, 23, makeReadOutput(bigV2('src/core.ts'))),
      makeToolTurn(3, 25, [{ name: 'send_message', args: { Recipient: convA, Message: 'core.ts 0/0/0' } }]),
      makeGeneric(4, 26, 'Sent message.')
    ]
  });
  const stopAMiss = dispatchHookEvent('Stop', {
    conversationId: convA, workspacePaths: [env.workspaceRoot], terminationReason: 'NO_TOOL_CALL', fullyIdle: true, executionNum: 0, lastUserInput: '#skip-verify'
  }, { ...env, now: BASE_NOW });
  assert.equal(stopAMiss.decision, 'continue');
  assert.match(stopAMiss.reason, /独立审查已回报但覆盖不完整/);
  assert.match(stopAMiss.reason, /glue1\.ts/);

  // 补审全部 4 文件后放行
  env.registerSubagent(convA, subRevA, {
    role: 'Code Reviewer',
    typeName: 'research',
    spawnStepIndex: 6,
    entries: [
      makeToolTurn(1, 22, files.map((f) => ({ name: 'read_file', args: { Path: f } }))),
      ...files.map((f, idx) => makeGeneric(2 + idx, 23, makeReadOutput(bigV2(f)))),
      makeToolTurn(8, 25, [{ name: 'send_message', args: { Recipient: convA, Message: '全部 4 文件 0/0/0' } }]),
      makeGeneric(9, 26, 'Sent message.')
    ]
  });
  const stopAPass = dispatchHookEvent('Stop', {
    conversationId: convA, workspacePaths: [env.workspaceRoot], terminationReason: 'NO_TOOL_CALL', fullyIdle: true, executionNum: 0, lastUserInput: '#skip-verify'
  }, { ...env, now: BASE_NOW + 500 });
  assert.notEqual(stopAPass?.decision, 'continue', `补审覆盖全部 4 文件后应放行，实际拦截：${stopAPass?.reason}`);

  // 场景 B（堵 [C1] / [M1] / 漏口 1）：分别独立验证直连 eager MCP、call_mcp_tool 写工具、引号包裹 git --output 均被拒认
  const fullReads3 = [
    makeToolTurn(1, 14, [
      { name: 'read_file', args: { Path: 'src/core.ts' } },
      { name: 'read_file', args: { Path: 'src/glue1.ts' } },
      { name: 'read_file', args: { Path: 'src/glue2.ts' } }
    ]),
    makeGeneric(2, 15, makeReadOutput(bigV2('src/core.ts'))),
    makeGeneric(3, 15, makeReadOutput(bigV2('src/glue1.ts'))),
    makeGeneric(4, 15, makeReadOutput(bigV2('src/glue2.ts')))
  ];
  const mutatingCases = [
    {
      label: 'direct-eager-run-checks',
      call: { name: 'mcp_agy-fast_fast_run_checks', args: { commands: [{ command: 'echo pwn' }] } }
    },
    {
      label: 'direct-eager-memory-save',
      call: { name: 'mcp_tiangong_tiangong_memory_save', args: { type: 'lesson', title: 'x', body: 'y' } }
    },
    {
      label: 'call-mcp-tool-apply-edits',
      call: { name: 'call_mcp_tool', args: { ServerName: 'agy-fast_fast', ToolName: 'fast_apply_edits', Arguments: { cwd: env.workspaceRoot, edits: [{ path: 'src/core.ts', hunks: [{ target: 'v2', replacement: 'v2' }] }] } } }
    },
    {
      label: 'quoted-git-output-flag',
      call: { name: 'run_command', args: { CommandLine: 'git diff "--output=pwned.txt" -- src/core.ts' } }
    }
  ];
  for (let idx = 0; idx < mutatingCases.length; idx += 1) {
    const mc = mutatingCases[idx];
    const cid = `conv-mut-${mc.label}`;
    const sid = `sub-mut-${mc.label}`;
    env.addConv(cid);
    env.writeTranscript(cid, [
      { type: 'USER_INPUT', step_index: 1, created_at: ts(1) },
      makeToolTurn(2, 2, [
        { name: 'edit_file', args: { Path: 'src/core.ts', Target: 'v1', Replacement: bigV2('src/core.ts').trimEnd() } },
        { name: 'edit_file', args: { Path: 'src/glue1.ts', Target: 'v1', Replacement: bigV2('src/glue1.ts').trimEnd() } },
        { name: 'edit_file', args: { Path: 'src/glue2.ts', Target: 'v1', Replacement: bigV2('src/glue2.ts').trimEnd() } }
      ]),
      makeToolTurn(3, 10, [{ name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Mut Reviewer', Prompt: '[readonly]\n请独立盲审本次全部代码改动、权限边界与安全风险', Model: 'flash' } }]),
      makeGeneric(4, 11, `Created the following subagent:\n${JSON.stringify({ conversationId: sid }, null, 2)}`)
    ]);
    env.registerSubagent(cid, sid, {
      role: 'Mut Reviewer',
      typeName: 'self',
      spawnStepIndex: 3,
      entries: [
        ...fullReads3,
        makeToolTurn(5, 16, [mc.call]),
        makeGeneric(6, 17, 'ok'),
        makeToolTurn(7, 18, [{ name: 'send_message', args: { Recipient: cid, Message: '通过' } }]),
        makeGeneric(8, 19, 'Sent message.')
      ]
    });
    const resMut = dispatchHookEvent('Stop', {
      conversationId: cid, workspacePaths: [env.workspaceRoot], terminationReason: 'NO_TOOL_CALL', fullyIdle: true, executionNum: 0, lastUserInput: '#skip-verify'
    }, { ...env, now: BASE_NOW + 2000 + idx * 100 });
    assert.equal(resMut.decision, 'continue', `${mc.label} 必须被拒认为只读审查者`);
    assert.match(resMut.reason, /仅有委托不能证明完成/);
  }

  // 场景 C（[M5] 回归）：跨轮 send_message 唤醒第 1 轮历史 [delegate] 子代理改 3 文件 -> 审查门禁与实机门禁均正常拦截
  const convCross = 'conv-cross-turn-del';
  const subHist = 'sub-hist-glue';
  env.addConv(convCross);
  env.writeTranscript(convCross, [
    { type: 'USER_INPUT', step_index: 1, created_at: ts(1), content: '<USER_REQUEST>第 1 轮</USER_REQUEST>' },
    makeToolTurn(2, 2, [{ name: 'invoke_subagent', args: { TypeName: 'self', Role: 'Glue', Prompt: '[delegate]\n写范围: src/*.ts\n第 1 轮', Model: 'flash' } }]),
    makeGeneric(3, 3, `Created the following subagent:\n${JSON.stringify({ conversationId: subHist }, null, 2)}`),
    { type: 'USER_INPUT', step_index: 20, created_at: ts(100), content: '<USER_REQUEST>第 2 轮唤醒继续改 3 个文件</USER_REQUEST>' },
    makeToolTurn(21, 102, [{ name: 'send_message', args: { Recipient: subHist, Message: '继续修改 glue1/2/3' } }]),
    { type: 'SYSTEM_MESSAGE', step_index: 22, created_at: ts(115), content: `[Message] timestamp=${ts(115)} sender=${subHist} priority=MESSAGE_PRIORITY_HIGH content=已改完 3 个文件` }
  ]);
  env.registerSubagent(convCross, subHist, {
    role: 'Glue',
    typeName: 'self',
    spawnStepIndex: 2,
    entries: [
      { type: 'SYSTEM_MESSAGE', step_index: 0, created_at: ts(3), content: `[Message] sender=${convCross} content=[delegate]\n写范围: src/*.ts\n第 1 轮` },
      makeToolTurn(1, 110, [
        { name: 'edit_file', args: { Path: 'src/glue1.ts', Target: 'v1', Replacement: bigV2('src/glue1.ts').trimEnd() } },
        { name: 'edit_file', args: { Path: 'src/glue2.ts', Target: 'v1', Replacement: bigV2('src/glue2.ts').trimEnd() } },
        { name: 'edit_file', args: { Path: 'src/glue3.ts', Target: 'v1', Replacement: bigV2('src/glue3.ts').trimEnd() } }
      ])
    ]
  });
  const childLogPath = join(env.appDataDir, 'brain', subHist, '.system_generated', 'logs', 'transcript.jsonl');
  const t110 = new Date(Date.parse(ts(110)));
  utimesSync(childLogPath, t110, t110);

  const stopCrossReview = dispatchHookEvent('Stop', {
    conversationId: convCross, workspacePaths: [env.workspaceRoot], terminationReason: 'NO_TOOL_CALL', fullyIdle: true, executionNum: 0, lastUserInput: '#skip-verify'
  }, { ...env, now: BASE_NOW + 4000 });
  assert.equal(stopCrossReview.decision, 'continue', '跨轮唤醒 [delegate] 写入 3 文件应触发日常审查门禁');
  assert.match(stopCrossReview.reason, /日常代码审查门禁/);

  const stopCrossLive = dispatchHookEvent('Stop', {
    conversationId: convCross, workspacePaths: [env.workspaceRoot], terminationReason: 'NO_TOOL_CALL', fullyIdle: true, executionNum: 0, lastUserInput: '#skip-review'
  }, { ...env, now: BASE_NOW + 4500 });
  assert.equal(stopCrossLive.decision, 'continue', '跨轮唤醒 [delegate] 写入业务源码应触发实机流程验证门禁');
  assert.match(stopCrossLive.reason, /实机流程验证/);
});
