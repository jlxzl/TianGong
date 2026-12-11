/**
 * 天工（TianGong）evolution-scan 单元测试
 * 覆盖：报错类别粗聚类与噪声识别、scan 主题聚类/修复示例/覆盖清单/审阅参数、
 *       mark-reviewed 确定性重算（新线索不误标、窗口外过期线索消费、截断主题保留）、
 *       evidence 定点取证（命令失败上下文与反复编辑时间线）、一键提炼目标工作区轮转排序
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { classifyErrorCategory, isNoiseErrorCategory } from '../src/core/error-fingerprint.mjs';
import {
  SCAN_MAX_CLUSTERS,
  collectClusterEvidence,
  deriveSignalCluster,
  markWorkspaceEvolveReviewed,
  orderSemanticEvolveCandidates,
  scanWorkspaceEvolution
} from '../src/core/evolution-scan.mjs';
import {
  acquireExclusiveLock,
  backfillSignalWorkspaces,
  createInboxProposal,
  getEvolutionSummary,
  getEvolutionDbPath,
  insertFrictionSignals,
  openEvolutionDb,
  readWorkspaceMeta,
  recordWorkspaceMeta,
  releaseExclusiveLock,
  upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import { workspaceHash as computeWorkspaceHash } from '../src/core/workspace-key.mjs';

const tempDirs = [];
const DAY_MS = 24 * 3600 * 1000;

function makeTempDir(prefix = 'tg-evo-scan-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function cmdFail(uid, { ts, ws, conv, command, program, error, fingerprint }) {
  return {
    uid,
    ts,
    workspaceHash: ws,
    conversationId: conv,
    signalType: 'cmd_fail',
    target: command.slice(0, 240),
    fingerprint,
    payload: { command, program, exitCode: 1, errorSummary: error, normalizedError: error.toLowerCase() }
  };
}

function processedMap(dataDir) {
  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    return new Map(db.prepare('SELECT uid, processed FROM friction_signals').all().map((r) => [r.uid, r.processed]));
  } finally {
    db.close();
  }
}

test('classifyErrorCategory: 同一根因跨指纹归类、噪声识别与未命中回退 other', () => {
  assert.equal(classifyErrorCategory("Command exited with code 1. Command output: ParserError: Line | 4 | const ids = [...x] | Missing type name after '['."), 'pwsh_parser_error');
  assert.equal(classifyErrorCategory('ParserError: Line | 22 | Unexpected token \')\' in expression or statement.'), 'pwsh_parser_error');
  assert.equal(classifyErrorCategory("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'esbuild'"), 'module_not_found');
  assert.equal(classifyErrorCategory('file:///D:/repo/[eval1]:4 db.exec("x") SyntaxError: missing ) after argument list'), 'inline_script_syntax');
  assert.equal(classifyErrorCategory("rg: regex parse error: (?:a|b=\\) ^ error: unclosed group"), 'regex_parse_error');
  assert.equal(classifyErrorCategory("Error: unknown --cli command 'grep'. Expected one of: search"), 'unknown_cli_option');
  assert.equal(classifyErrorCategory('rg: d:/repo/node_modules/x: IO error for operation on d:/repo/node_modules/x: 系统找不到指定的路径。 (os error 3)'), 'path_not_found');
  assert.equal(classifyErrorCategory('✖ settings-panel 回归 (12ms) ℹ fail 1'), 'test_failure');
  assert.equal(classifyErrorCategory('Tool is running as a background task with task id: abc/task-1'), 'noise_background');
  assert.equal(classifyErrorCategory('Showing lines 201-400 of 650 201: test(...)'), 'noise_misattributed_output');
  assert.equal(classifyErrorCategory('Partial read (lines 1-208 of 208). Command exited with code 1.'), 'noise_misattributed_output');
  assert.equal(classifyErrorCategory('Encountered error in step execution: tool call denied by pre-tool hook: 拦截'), 'noise_hook_denied');
  assert.equal(classifyErrorCategory('something odd happened'), 'other');
  assert.equal(classifyErrorCategory(''), 'other');
  assert.equal(isNoiseErrorCategory('noise_background'), true);
  assert.equal(isNoiseErrorCategory('pwsh_parser_error'), false);

  // 聚类键：Shell 层类别不区分程序；测试失败按测试文件；CLI 参数错误按脚本名；未归类按指纹
  const pwshA = deriveSignalCluster({ signal_type: 'cmd_fail', fingerprint: 'a1' }, { program: 'node', command: 'node -e "x"', errorSummary: 'ParserError: Line | 1' });
  const pwshB = deriveSignalCluster({ signal_type: 'cmd_fail', fingerprint: 'b2' }, { program: 'python', command: 'python -c "y"', errorSummary: 'ParserError: Line | 9' });
  assert.equal(pwshA.key, 'cmd_fail:pwsh_parser_error');
  assert.equal(pwshB.key, pwshA.key);
  assert.equal(
    deriveSignalCluster({ signal_type: 'cmd_fail', fingerprint: 'c3' }, { program: 'node', command: 'node --test test/foo.test.mjs', errorSummary: '✖ foo (3ms)' }).key,
    'cmd_fail:test_failure:foo.test.mjs'
  );
  assert.equal(
    deriveSignalCluster({ signal_type: 'cmd_fail', fingerprint: 'd4' }, { program: 'node', command: 'node "C:/x/dist/mcp-server.mjs" --cli grep -q a', errorSummary: "unknown --cli command 'grep'" }).key,
    'cmd_fail:unknown_cli_option:node/mcp-server.mjs'
  );
  assert.equal(
    deriveSignalCluster({ signal_type: 'cmd_fail', fingerprint: 'e5' }, { program: '', command: '"node --input-type=module -e x"', errorSummary: 'weird' }).key,
    'cmd_fail:node:fp:e5',
    '程序名缺失时从去引号后的命令推断'
  );
  assert.equal(deriveSignalCluster({ signal_type: 'cmd_fail' }, { errorSummary: 'Tool is running as a background task' }).noise, true);
  assert.equal(
    deriveSignalCluster({ signal_type: 'repeat_file_edit', fingerprint: 'f6' }, { filePath: 'C:/Users/u/.gemini/antigravity/brain/abc/.system_generated/swarm/plan.json' }).noise,
    true
  );
  assert.equal(deriveSignalCluster({ signal_type: 'gate_intercept', fingerprint: 'daily_review_before_commit' }, { rule: 'daily_review_before_commit' }).key, 'gate_intercept:daily_review_before_commit');
});

test('scan: 主题聚类、噪声剔除、修复示例、覆盖清单与审阅参数；mark-reviewed 确定性消费且不误标新线索', () => {
  const dataDir = makeTempDir('tg-scan-data-');
  const wsRoot = makeTempDir('tg-scan-ws-');
  const otherRoot = makeTempDir('tg-scan-other-');
  const wsHash = computeWorkspaceHash(wsRoot);
  const otherHash = computeWorkspaceHash(otherRoot);
  const now = Date.parse('2026-12-11T10:00:00Z');

  insertFrictionSignals([
    cmdFail('p1', { ts: now - 3 * 3600_000, ws: wsHash, conv: 'conv-a', command: 'node -e "a"', program: 'node', error: "ParserError: Line | 1 | Missing type name after '['.", fingerprint: 'fpa' }),
    cmdFail('p2', { ts: now - 2 * 3600_000, ws: wsHash, conv: 'conv-b', command: 'python -c "b"', program: 'python', error: 'ParserError: Line | 7 | Unexpected token', fingerprint: 'fpb' }),
    cmdFail('p3', { ts: now - 1 * 3600_000, ws: wsHash, conv: 'conv-c', command: 'rg -n "x|y\\"" src', program: 'rg', error: 'ParserError: Line | 1 | in expression or statement', fingerprint: 'fpc' }),
    cmdFail('m1', { ts: now - 4 * 3600_000, ws: wsHash, conv: 'conv-a', command: 'node C:/Temp/v.mjs', program: 'node', error: "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'esbuild'", fingerprint: 'fpm' }),
    cmdFail('n1', { ts: now - 5 * 3600_000, ws: wsHash, conv: 'conv-b', command: 'npm run build', program: 'npm', error: 'Tool is running as a background task with task id: x/task-1', fingerprint: 'fpn' }),
    {
      uid: 'r1', ts: now - 6 * 3600_000, workspaceHash: wsHash, conversationId: 'conv-c', signalType: 'repeat_file_edit',
      target: 'D:/repo/src/app.mjs', fingerprint: 'fpr', payload: { filePath: 'D:/repo/src/app.mjs', editCount: 4 }
    },
    {
      uid: 'r2', ts: now - 6 * 3600_000, workspaceHash: wsHash, conversationId: 'conv-c', signalType: 'repeat_file_edit',
      target: 'C:/Users/u/.gemini/antigravity/brain/conv-c/.system_generated/swarm/plan.json', fingerprint: 'fps',
      payload: { filePath: 'C:/Users/u/.gemini/antigravity/brain/conv-c/.system_generated/swarm/plan.json', editCount: 4 }
    },
    {
      uid: 'g1', ts: now - 7 * 3600_000, workspaceHash: wsHash, conversationId: 'conv-d', signalType: 'gate_intercept',
      target: 'daily_review_before_commit', fingerprint: 'daily_review_before_commit',
      payload: { rule: 'daily_review_before_commit', eventTarget: '8 文件', reason: '未经审查即提交' }
    },
    {
      uid: 'fx1', ts: now - 3 * 3600_000 + 60_000, workspaceHash: wsHash, conversationId: 'conv-a', signalType: 'cmd_fail_then_fix',
      target: 'node -e', fingerprint: 'fpa', payload: { failedCommand: 'node -e "a"', successCommand: 'node C:/Temp/a.mjs' }
    },
    cmdFail('old1', { ts: now - 20 * DAY_MS, ws: wsHash, conv: 'conv-old', command: 'git x', program: 'git', error: 'fatal: bad', fingerprint: 'fpo' }),
    cmdFail('ow1', { ts: now - 3600_000, ws: otherHash, conv: 'conv-z', command: 'node -e "z"', program: 'node', error: 'ParserError: z', fingerprint: 'fpz' })
  ], { dataDir, now });

  createInboxProposal({
    workspaceHash: wsHash,
    targetKind: 'memory_global',
    title: '已覆盖：PowerShell 内联脚本',
    rationale: 'r',
    draftPayload: { category: 'shell', guidance: 'g' }
  }, { dataDir, now });
  upsertProjectMemory({
    workspaceHash: '',
    scope: 'global',
    category: 'shell',
    title: '全局生效记忆',
    guidance: 'g'
  }, { dataDir, now });

  const scan = scanWorkspaceEvolution({ dataDir, workspaceRoot: wsRoot, sinceDays: 7, now });
  assert.equal(scan.dbExists, true);
  assert.equal(scan.totals.noiseSignals, 2, '后台任务输出与会话产物路径编辑应计为噪声');
  assert.equal(scan.totals.expiredSignals, 1);
  assert.equal(scan.totals.pendingSignals, 9);
  assert.equal(scan.totals.truncatedClusters, 0);
  const keys = scan.clusters.map((c) => c.key);
  assert.equal(keys[0], 'cmd_fail:pwsh_parser_error', '跨 3 个会话的同类根因排在最前');
  const pwsh = scan.clusters[0];
  assert.equal(pwsh.count, 3);
  assert.equal(pwsh.sessions, 3);
  assert.equal(pwsh.samples.length, 3);
  assert.deepEqual(new Set(pwsh.fingerprints), new Set(['fpa', 'fpb', 'fpc']));
  assert.equal(pwsh.fixes.length, 1);
  assert.equal(pwsh.fixes[0].fixed, 'node C:/Temp/a.mjs');
  assert.ok(keys.includes('cmd_fail:module_not_found:node'));
  assert.ok(keys.includes('gate_intercept:daily_review_before_commit'));
  const repeat = scan.clusters.find((c) => c.type === 'repeat_file_edit');
  assert.equal(repeat.samples[0].file, 'D:/repo/src/app.mjs', '工作区外路径保留绝对路径');
  assert.equal(keys.some((k) => k.includes('fpz')), false, '不得混入其他工作区线索');
  assert.ok(scan.hints.pwsh_parser_error);
  const coverageTitles = scan.coverage.map((c) => c.title);
  assert.ok(coverageTitles.includes('已覆盖：PowerShell 内联脚本'));
  assert.ok(coverageTitles.includes('全局生效记忆'));
  assert.ok(Number.isInteger(scan.review.untilId) && scan.review.untilId > 0);
  assert.equal(scan.review.cutoffTs, now - 7 * DAY_MS);

  // scan 之后才写入的新线索不得被本轮 mark-reviewed 误标
  insertFrictionSignals([
    cmdFail('late1', { ts: now - 30 * 60_000, ws: wsHash, conv: 'conv-e', command: 'node -e "late"', program: 'node', error: 'ParserError: late', fingerprint: 'fpl' })
  ], { dataDir, now: now + 1000 });

  const marked = markWorkspaceEvolveReviewed({
    dataDir,
    workspaceRoot: wsRoot,
    untilId: scan.review.untilId,
    cutoffTs: scan.review.cutoffTs,
    now: now + 2000
  });
  assert.equal(marked.marked, 9);
  assert.equal(marked.expiredSignals, 1);
  assert.equal(marked.noiseSignals, 2);
  const state = processedMap(dataDir);
  for (const uid of ['p1', 'p2', 'p3', 'm1', 'n1', 'r1', 'r2', 'g1', 'old1']) {
    assert.equal(state.get(uid), 1, `${uid} 应标记为已审阅`);
  }
  assert.equal(state.get('late1'), 0, 'scan 之后新增的线索必须保留待审阅');
  assert.equal(state.get('ow1'), 0, '其他工作区线索不得被标记');
  assert.equal(state.get('fx1'), 0, '确定性挖掘负责的修复对不由 /evolve 消费');
  assert.equal(readWorkspaceMeta(wsHash, { dataDir }).lastEvolveReviewMs, now + 2000);
  recordWorkspaceMeta(wsHash, { workspaceRoot: wsRoot, name: 'Renamed', dataDir, now: now + 2500 });
  assert.equal(readWorkspaceMeta(wsHash, { dataDir }).name, 'Renamed');
  assert.equal(readWorkspaceMeta(wsHash, { dataDir }).lastEvolveReviewMs, now + 2000, '常规登记不得覆盖上次审阅时间');

  const wsSummary = getEvolutionSummary({ dataDir, workspaceHash: wsHash });
  assert.equal(wsSummary.signalsBreakdown.evolvePending, 1, '待 /evolve 计数应只剩新线索');

  const rescan = scanWorkspaceEvolution({ dataDir, workspaceRoot: wsRoot, sinceDays: 7, now: now + 3000 });
  assert.deepEqual(rescan.clusters.map((c) => c.key), ['cmd_fail:pwsh_parser_error']);
  assert.equal(rescan.clusters[0].count, 1);
  assert.ok(rescan.lastReviewAt);

  assert.throws(
    () => markWorkspaceEvolveReviewed({ dataDir, workspaceRoot: wsRoot, untilId: 'abc', cutoffTs: now }),
    /until-id/
  );
});

test('scan / mark-reviewed: 超过主题上限时截断部分保留待下一轮，未建库时只读零创建', () => {
  const dataDir = makeTempDir('tg-scan-trunc-data-');
  const wsRoot = makeTempDir('tg-scan-trunc-ws-');
  const wsHash = computeWorkspaceHash(wsRoot);
  const now = Date.parse('2026-12-11T12:00:00Z');

  const empty = scanWorkspaceEvolution({ dataDir, workspaceRoot: wsRoot, now });
  assert.equal(empty.dbExists, false);
  assert.equal(empty.review, null);
  assert.equal(empty.clusters.length, 0);

  const signals = [];
  for (let i = 0; i < SCAN_MAX_CLUSTERS + 5; i += 1) {
    signals.push(cmdFail(`u${i}`, {
      ts: now - (i + 1) * 60_000,
      ws: wsHash,
      conv: `conv-${i}`,
      command: `tool${i} run`,
      program: `tool${i}`,
      error: `weird failure ${i}`,
      fingerprint: `fp${String(i).padStart(3, '0')}`
    }));
  }
  insertFrictionSignals(signals, { dataDir, now });
  const scan = scanWorkspaceEvolution({ dataDir, workspaceRoot: wsRoot, now });
  assert.equal(scan.clusters.length, SCAN_MAX_CLUSTERS);
  assert.equal(scan.totals.truncatedClusters, 5);

  const res = markWorkspaceEvolveReviewed({ dataDir, workspaceRoot: wsRoot, ...scan.review, now: now + 1000 });
  assert.equal(res.marked, SCAN_MAX_CLUSTERS);
  assert.equal(res.truncatedClusters, 5);
  const left = scanWorkspaceEvolution({ dataDir, workspaceRoot: wsRoot, now: now + 2000 });
  assert.equal(left.clusters.length, 5, '被截断的主题留待下一轮呈现');
  assert.ok(getEvolutionDbPath(dataDir));
});

test('evidence: 命令失败上下文含前序调用与随后处置，反复编辑输出时间线；未知聚类返回可用键', () => {
  const dataDir = makeTempDir('tg-evi-data-');
  const appDataDir = makeTempDir('tg-evi-app-');
  const wsRoot = makeTempDir('tg-evi-ws-');
  const wsHash = computeWorkspaceHash(wsRoot);
  const now = Date.parse('2026-12-11T09:00:00Z');
  const conv = '11111111-2222-3333-4444-555555555555';
  const failTs = now - 50_000;
  const editFile = 'D:/repo/src/app.mjs';

  const transcript = [
    { type: 'USER_INPUT', created_at: new Date(now - 70_000).toISOString(), content: '帮我检查' },
    { type: 'PLANNER_RESPONSE', created_at: new Date(now - 60_000).toISOString(), tool_calls: [{ name: 'run_command', args: { CommandLine: '"node -e \\"[x]\\""' } }] },
    { type: 'GENERIC', created_at: new Date(failTs).toISOString(), content: "Command exited with code 1.\nCommand output:\nParserError: Missing type name after '['." },
    { type: 'PLANNER_RESPONSE', created_at: new Date(now - 40_000).toISOString(), tool_calls: [{ name: 'write_file', args: { Path: `"${editFile}"` } }] },
    { type: 'PLANNER_RESPONSE', created_at: new Date(now - 35_000).toISOString(), tool_calls: [{ name: 'run_command', args: { CommandLine: '"node C:/Temp/check.mjs"' } }] },
    { type: 'GENERIC', created_at: new Date(now - 34_000).toISOString(), content: 'Command exited with code 0.\nCommand output:\nok' },
    { type: 'PLANNER_RESPONSE', created_at: new Date(now - 30_000).toISOString(), tool_calls: [{ name: 'edit_file', args: { Path: `"${editFile}"` } }] }
  ];
  const tPath = join(appDataDir, 'brain', conv, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(dirname(tPath), { recursive: true });
  writeFileSync(tPath, transcript.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

  insertFrictionSignals([
    cmdFail('e1', { ts: failTs, ws: wsHash, conv, command: 'node -e "[x]"', program: 'node', error: "ParserError: Missing type name after '['.", fingerprint: 'fpe' }),
    {
      uid: 'e2', ts: now - 30_000, workspaceHash: wsHash, conversationId: conv, signalType: 'repeat_file_edit',
      target: editFile, fingerprint: 'fpedit', payload: { filePath: editFile, editCount: 4 }
    }
  ], { dataDir, now });

  const ev = collectClusterEvidence({ dataDir, appDataDir, workspaceRoot: wsRoot, clusterKey: 'cmd_fail:pwsh_parser_error', now });
  assert.equal(ev.found, true);
  assert.equal(ev.items.length, 1);
  const item = ev.items[0];
  assert.equal(item.transcriptFound, true);
  assert.match(item.focus, /^失败输出: ParserError/);
  assert.equal(item.before.length, 1);
  assert.match(item.before[0], /run_command node -e/);
  assert.ok(item.after.some((s) => s.startsWith('成功输出')), '随后的成功处置步骤应被带出');

  const evEdit = collectClusterEvidence({ dataDir, appDataDir, workspaceRoot: wsRoot, clusterKey: 'repeat_file_edit:fpedit', now });
  assert.equal(evEdit.found, true);
  const timeline = evEdit.items[0].timeline;
  assert.equal(timeline.filter((s) => s.includes('编辑')).length, 2);
  assert.ok(timeline.some((s) => s.includes('命令 node -e') && s.includes('失败')));
  assert.ok(timeline.some((s) => s.includes('命令 node C:/Temp/check.mjs') && s.endsWith('成功')));

  const missing = collectClusterEvidence({ dataDir, appDataDir, workspaceRoot: wsRoot, clusterKey: 'cmd_fail:nope', now });
  assert.equal(missing.found, false);
  assert.ok(missing.availableKeys.includes('cmd_fail:pwsh_parser_error'));
  assert.throws(() => collectClusterEvidence({ dataDir, appDataDir, workspaceRoot: wsRoot, clusterKey: '' }), /cluster/);
});

test('orderSemanticEvolveCandidates: 冷却期内刚拉起过提炼的工作区后移，其余保持线索数降序', () => {
  const now = 10_000_000;
  const ranked = [
    { workspaceHash: 'ws-a', evolvePending: 120 },
    { workspaceHash: 'ws-b', evolvePending: 52 },
    { workspaceHash: 'ws-c', evolvePending: 4 }
  ];
  const launches = { 'ws-a': now - 10 * 60_000, 'ws-c': now - 5 * 3600_000 };
  const ordered = orderSemanticEvolveCandidates(ranked, { getLastLaunchMs: (ws) => launches[ws] || 0, now });
  assert.deepEqual(ordered.map((r) => r.workspaceHash), ['ws-b', 'ws-c', 'ws-a']);
  assert.equal(ordered[2].cooling, true);
  assert.deepEqual(orderSemanticEvolveCandidates(ranked, { now }).map((r) => r.workspaceHash), ['ws-a', 'ws-b', 'ws-c']);
  assert.deepEqual(orderSemanticEvolveCandidates(null), []);
});

test('mark-reviewed: 审阅票据精确标记实际呈现线索，审阅期间后台回填进来的线索保留；票据缺失时回退确定性重算', () => {
  const dataDir = makeTempDir('tg-ticket-data-');
  const wsRoot = makeTempDir('tg-ticket-ws-');
  const wsHash = computeWorkspaceHash(wsRoot);
  const now = Date.parse('2026-12-11T13:00:00Z');

  insertFrictionSignals([
    cmdFail('t1', { ts: now - 3600_000, ws: wsHash, conv: 'conv-t1', command: 'node -e "a"', program: 'node', error: 'ParserError: a', fingerprint: 'fp1' }),
    cmdFail('t2', { ts: now - 3000_000, ws: '', conv: 'conv-t2', command: 'node -e "b"', program: 'node', error: 'ParserError: b', fingerprint: 'fp2' })
  ], { dataDir, now });

  const scan = scanWorkspaceEvolution({ dataDir, workspaceRoot: wsRoot, now });
  assert.equal(scan.totals.presentedSignals, 1);
  const ticketDir = join(dataDir, 'evolve-review');
  assert.equal(readdirSync(ticketDir).length, 1, 'scan 应写入本轮审阅票据');

  // 审阅期间 Sidecar 把历史空工作区线索回填到当前工作区（id 仍 <= untilId）
  const bf = backfillSignalWorkspaces({ 'conv-t2': wsHash }, { dataDir, now: now + 500 });
  assert.equal(bf.updated, 1);

  const res = markWorkspaceEvolveReviewed({ dataDir, workspaceRoot: wsRoot, ...scan.review, now: now + 1000 });
  assert.equal(res.source, 'ticket');
  assert.equal(res.marked, 1);
  const state = processedMap(dataDir);
  assert.equal(state.get('t1'), 1);
  assert.equal(state.get('t2'), 0, '未在本轮呈现过的回填线索必须保留待审阅');
  assert.equal(readdirSync(ticketDir).length, 0, '标记完成后清理票据');

  // 票据缺失（如 scan 写票据失败）时按 untilId / cutoffTs 确定性重算
  const scan2 = scanWorkspaceEvolution({ dataDir, workspaceRoot: wsRoot, now: now + 2000 });
  rmSync(ticketDir, { recursive: true, force: true });
  const res2 = markWorkspaceEvolveReviewed({ dataDir, workspaceRoot: wsRoot, ...scan2.review, now: now + 3000 });
  assert.equal(res2.source, 'recompute');
  assert.equal(res2.marked, 1);
  assert.equal(processedMap(dataDir).get('t2'), 1);

  // 独占锁存在时回填让步跳过且不改库
  insertFrictionSignals([
    cmdFail('t3', { ts: now - 1000, ws: '', conv: 'conv-t3', command: 'x', program: 'x', error: 'boom', fingerprint: 'fp3' })
  ], { dataDir, now });
  const lock = acquireExclusiveLock({ dataDir, pid: process.pid, now: now + 4000 });
  try {
    const skipped = backfillSignalWorkspaces({ 'conv-t3': wsHash }, { dataDir, now: now + 4000 });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.updated, 0);
  } finally {
    releaseExclusiveLock(lock);
  }
});
