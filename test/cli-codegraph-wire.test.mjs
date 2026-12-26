/**
 * 天工（TianGong）P1-S6 单测：
 * - blueprint-cli CodeGraph 跨切片隐式耦合预警（init / validate）
 * - blueprint-cli check-acceptance / status / advance CodeGraph 依赖注入（补漏报、去误报、陈旧回退）
 * - blueprint-cli status --compact / JSON repairDigest 与 render-board 单源一致
 * - blueprint-cli grant-repair 命中 REPAIR_CIRCUIT_BREAKER 时输出 Stall 原因码与趋势（退出码 4）
 * - daily-review-guard Red->Green 测试验证线索提示与 Fail-Open 行为
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { readBlueprint } from '../src/core/blueprint.mjs';
import { buildFreshSessionPrompt } from '../src/core/blueprint-supervisor.mjs';
import { REPAIR_CAUSATION_NOTICE } from '../src/core/repair-convergence.mjs';
import { DEFAULT_SETTINGS, sanitizeSettings, saveSettings } from '../src/core/settings.mjs';
import {
  recordPendingTestRun,
  recordTestFailureObservation,
  sealTestReceipt
} from '../src/core/test-receipts.mjs';
import { dispatchHookEvent } from '../src/hooks/dispatch.mjs';
import { createBlueprintProof, initEmptyGitRepo } from './helpers/blueprint-proof.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_ENTRY = join(REPO_ROOT, 'src', 'cli', 'blueprint-cli.mjs');
const ROLES = DEFAULT_SETTINGS.modules.quotaGuard.modelRouting.roles;

function cleanGitEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
}

function git(cwd, ...args) {
  return execFileSync(
    'git',
    ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args],
    { encoding: 'utf8', env: cleanGitEnv(), stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function buildCodegraphDb(wsRoot, relFiles, edges, { staleFiles = new Set() } = {}) {
  const cgDir = join(wsRoot, '.codegraph');
  mkdirSync(cgDir, { recursive: true });
  const dbPath = join(cgDir, 'codegraph.db');
  rmSync(dbPath, { force: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE files (path TEXT PRIMARY KEY, size INTEGER, modified_at INTEGER);
      CREATE TABLE nodes (id TEXT PRIMARY KEY, file_path TEXT);
      CREATE TABLE edges (source TEXT, target TEXT);
    `);
    const insFile = db.prepare('INSERT INTO files (path, size, modified_at) VALUES (?, ?, ?)');
    const insNode = db.prepare('INSERT INTO nodes (id, file_path) VALUES (?, ?)');
    const insEdge = db.prepare('INSERT INTO edges (source, target) VALUES (?, ?)');
    db.exec('BEGIN');
    for (const rel of relFiles) {
      const st = statSync(join(wsRoot, rel));
      const isStale = staleFiles.has(rel);
      insFile.run(rel, isStale ? st.size + 512 : st.size, isStale ? Math.floor(st.mtimeMs) - 600_000 : Math.floor(st.mtimeMs));
      insNode.run(`node:${rel}`, rel);
    }
    for (const [srcRel, dstRel] of edges) {
      insEdge.run(`node:${srcRel}`, `node:${dstRel}`);
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  return dbPath;
}

function createCliFixture(t, { prefix = 'tg-cli-cg-', convId = 'cli-root' } = {}) {
  const base = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const workspaceRoot = join(base, 'repo');
  const dataDir = join(base, 'data');
  const appDataDir = join(base, 'ag');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });

  saveSettings(sanitizeSettings({ modules: { quotaGuard: { modelRouting: { roles: ROLES } } } }), { dataDir });
  createBlueprintProof({ workspaceRoot, conversationId: convId, dataDir, appDataDir });
  writeFileSync(join(workspaceRoot, 'api.txt'), 'v1\n', 'utf8');
  git(workspaceRoot, 'add', '-A');
  git(workspaceRoot, 'commit', '-m', 'base');

  const logDir = (id) => join(appDataDir, 'brain', id, '.system_generated', 'logs');
  mkdirSync(logDir(convId), { recursive: true });
  appendFileSync(join(logDir(convId), 'transcript_full.jsonl'), JSON.stringify({
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: new Date().toISOString(),
    content: '<USER_REQUEST>\n启动 CLI CodeGraph 接线测试\n</USER_REQUEST>'
  }) + '\n', 'utf8');

  const ensureMember = (name) => {
    const id = `${convId}-${name}`;
    const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
    try {
      db.prepare(`INSERT OR REPLACE INTO conversation_summaries
        (conversation_id, agent_name, parent_conversation_id, killed, status, last_modified_time, project_id, workspace_uris)
        VALUES (?, ?, ?, 1, 'CASCADE_RUN_STATUS_IDLE', ?, 'fixture', ?)`)
        .run(id, name, convId, new Date().toISOString(), JSON.stringify([pathToFileURL(workspaceRoot).href]));
    } finally {
      db.close();
    }
    return id;
  };

  const receipt = (memberName, toolName, toolArgs, content, model = ROLES.l1Core, extra = {}) => {
    const id = memberName === convId ? convId : ensureMember(memberName);
    mkdirSync(logDir(id), { recursive: true });
    const nowIso = new Date().toISOString();
    const rows = [
      { type: 'PLANNER_RESPONSE', created_at: nowIso, model, tool_calls: [{ name: toolName, args: toolArgs }] },
      { type: 'GENERIC', created_at: nowIso, status: 'DONE', content, ...extra }
    ];
    appendFileSync(join(logDir(id), 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  };

  const writeAs = (memberName, rel, text, model = ROLES.l1Core) => {
    const abs = join(workspaceRoot, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text, 'utf8');
    receipt(memberName, 'write_file', { Path: abs }, 'Wrote file.', model);
  };

  const reviewAs = (reviewerName, files, digest, headerSuffix, bodyLine = '审查依据：已完整核对目标文件与调用边界。', model = ROLES.codeReviewer) => {
    for (const rel of files) {
      const abs = join(workspaceRoot, rel);
      const raw = readFileSync(abs, 'utf8');
      const total = Math.max(1, raw.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length);
      receipt(reviewerName, 'read_file', { Path: abs }, `Showing lines 1-${total} of ${total}\n1: ok`, model);
    }
    receipt(reviewerName, 'post_message', { text: `TG-REVIEW ${digest} ${headerSuffix}\n${bodyLine}` }, 'Posted message.', model);
  };

  const runCli = (args) => {
    const res = spawnSync(
      process.execPath,
      [
        '--import', './test/helpers/isolate-tiangong-home.mjs',
        CLI_ENTRY,
        ...args,
        '--workspace', workspaceRoot,
        '--conversation', convId,
        '--data-dir', dataDir,
        '--app-data-dir', appDataDir
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true, timeout: 25000 }
    );
    let json = null;
    try {
      json = JSON.parse((res.stdout || '').trim());
    } catch {
      json = null;
    }
    return { status: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || '', json };
  };

  return { base, workspaceRoot, dataDir, appDataDir, convId, writeAs, reviewAs, receipt, runCli };
}

function makeBlueprintSpec({ slices, maxRepairRounds = 4, hardRepairRounds = 6 } = {}) {
  return {
    version: 3,
    kind: 'engineering',
    projectTitle: 'CLI CodeGraph 接线测试工程',
    reviewScope: 'per_phase',
    goal: '验证 CLI CodeGraph 注入与 Stall 视图',
    nonGoals: ['禁止越界改无关文件'],
    acceptanceVersion: 1,
    acceptanceCriteria: [],
    requirements: [],
    orchestration: 'swarm',
    envCheck: { checked: true },
    phases: [{
      id: 'P1',
      title: '接线验证阶段',
      stages: {
        freeze: { contracts: [] },
        build: { waves: [{ id: 'W1', slices }] },
        review: {
          strategy: 'single',
          finalAuditScope: 'phase_only',
          requireCleanFinalAudit: false,
          maxRepairRounds,
          hardRepairRounds,
          invariants: ['无隐式耦合漏报']
        },
        verify: { mode: 'live', entryPoints: ['npm test'] },
        land: { regressionCmd: 'npm test' }
      }
    }]
  };
}

test('1) blueprint-cli init/validate 在存在 .codegraph 索引时附带跨切片隐式耦合非阻断预警，无索引或损坏库静默 Fail-Open', (t) => {
  const fx = createCliFixture(t, { prefix: 'tg-cli-cg-warn-' });
  mkdirSync(join(fx.workspaceRoot, 'src', 'core'), { recursive: true });
  mkdirSync(join(fx.workspaceRoot, 'src', 'ui'), { recursive: true });
  writeFileSync(join(fx.workspaceRoot, 'src', 'core', 'order-math.mjs'), 'export const calc = (n) => n * 2;\n', 'utf8');
  writeFileSync(join(fx.workspaceRoot, 'src', 'ui', 'panel.mjs'), 'import { calc } from "../core/order-math.mjs";\nexport const show = () => calc(2);\n', 'utf8');
  git(fx.workspaceRoot, 'add', '-A');
  git(fx.workspaceRoot, 'commit', '-m', 'add files');

  const bpSpec = makeBlueprintSpec({
    slices: [
      { id: 'S-core', owner: 'eng-core', tier: 'L1', title: '核心数学', writeScopes: ['src/core/**'], inputs: ['api.txt'], requires: [], dependsOn: [], verifyCmd: 'npm test' },
      { id: 'S-ui', owner: 'eng-ui', tier: 'L2', title: '面板界面', writeScopes: ['src/ui/**'], inputs: ['api.txt'], requires: [], dependsOn: [], verifyCmd: 'npm test' }
    ]
  });
  const bpFile = join(fx.base, 'bp.json');
  writeFileSync(bpFile, JSON.stringify(bpSpec, null, 2), 'utf8');

  // 1A: 无索引时静默跳过，不产生隐式耦合预警
  const valNoIdx = fx.runCli(['validate', '--file', bpFile]);
  assert.equal(valNoIdx.status, 0, valNoIdx.stderr || valNoIdx.stdout);
  assert.equal(valNoIdx.json?.ok, true);
  assert.equal(valNoIdx.json?.implicitCouplingWarnings, undefined);

  // 1B: 建立真实 .codegraph/codegraph.db 后，validate 与 init 均输出非阻断隐式耦合预警
  buildCodegraphDb(
    fx.workspaceRoot,
    ['src/core/order-math.mjs', 'src/ui/panel.mjs'],
    [['src/ui/panel.mjs', 'src/core/order-math.mjs']]
  );
  const valWithIdx = fx.runCli(['validate', '--file', bpFile]);
  assert.equal(valWithIdx.status, 0, valWithIdx.stdout);
  assert.equal(valWithIdx.json?.ok, true);
  assert.ok(Array.isArray(valWithIdx.json?.implicitCouplingWarnings) && valWithIdx.json.implicitCouplingWarnings.length === 1);
  assert.equal(valWithIdx.json.implicitCouplingWarnings[0].fromSliceId, 'S-ui');
  assert.equal(valWithIdx.json.implicitCouplingWarnings[0].toSliceId, 'S-core');
  assert.ok(valWithIdx.json.warnings.some((w) => w.includes('CodeGraph')));

  const valCompact = fx.runCli(['validate', '--file', bpFile, '--compact']);
  assert.equal(valCompact.status, 0);
  assert.match(valCompact.stdout, /CodeGraph 隐式耦合预警/);

  const initWithIdx = fx.runCli(['init', '--file', bpFile]);
  assert.equal(initWithIdx.status, 0, initWithIdx.stdout);
  assert.equal(initWithIdx.json?.ok, true);
  assert.ok(initWithIdx.json?.warnings?.some((w) => w.includes('CodeGraph')));

  // 1C: 损坏的 codegraph.db 时静默 Fail-Open，不阻断 validate
  writeFileSync(join(fx.workspaceRoot, '.codegraph', 'codegraph.db'), 'not-a-valid-sqlite-file', 'utf8');
  const valCorrupt = fx.runCli(['validate', '--file', bpFile]);
  assert.equal(valCorrupt.status, 0);
  assert.equal(valCorrupt.json?.ok, true);
});

test('2) blueprint-cli check-acceptance/status/advance 经 CodeGraph DI 补漏报、去误报并支持陈旧索引回退', async (t) => {
  // 2A: 补齐普通文件名反向依赖漏报 + advance 补漏阻断
  {
    const fx = createCliFixture(t, { prefix: 'tg-cli-cg-catch-' });
    const bpFile = join(fx.base, 'bp.json');
    writeFileSync(bpFile, JSON.stringify(makeBlueprintSpec({
      slices: [{ id: 'S1', owner: 'eng', tier: 'L1', title: '核心切片', writeScopes: ['src/**'], inputs: ['api.txt'], requires: [], dependsOn: [], verifyCmd: 'npm test' }]
    }), null, 2), 'utf8');
    assert.equal(fx.runCli(['init', '--file', bpFile]).status, 0);
    await sleep(25);

    fx.writeAs('eng', 'src/core/order-math.mjs', 'export const calc = (x) => x + 1;\n');
    fx.writeAs('eng', 'src/modB/ReportService.mjs', 'import { calc } from "../core/order-math.mjs";\nexport const run = () => calc(2);\n');
    fx.writeAs('eng', 'src/modC/Independent.mjs', 'export const indep = () => 1;\n');
    buildCodegraphDb(
      fx.workspaceRoot,
      ['src/core/order-math.mjs', 'src/modB/ReportService.mjs', 'src/modC/Independent.mjs'],
      [['src/modB/ReportService.mjs', 'src/core/order-math.mjs']]
    );
    await sleep(25);
    assert.equal(fx.runCli(['advance', '--slice', 'S1', '--status', 'in_review']).status, 0);
    const d1 = readBlueprint(join(fx.workspaceRoot, '.tiangong', 'swarm-blueprint.json')).runtime.sliceEvidence.S1.outputDigest;
    await sleep(25);

    fx.reviewAs('rev-pass', ['src/modB/ReportService.mjs', 'src/modC/Independent.mjs'], d1, 'PASS 0/0/0');
    fx.reviewAs('rev-fail', ['src/core/order-math.mjs'], d1, 'FAIL 0/1/0');
    await sleep(25);
    assert.equal(fx.runCli(['grant-repair', '--slice', 'S1', '--member', 'fix-1', '--model', ROLES.l1Core, '--reason', '修复 order-math']).status, 0);
    await sleep(25);

    fx.writeAs('fix-1', 'src/core/order-math.mjs', 'export const calc = (x) => x + 2;\n');
    buildCodegraphDb(
      fx.workspaceRoot,
      ['src/core/order-math.mjs', 'src/modB/ReportService.mjs', 'src/modC/Independent.mjs'],
      [['src/modB/ReportService.mjs', 'src/core/order-math.mjs']]
    );
    await sleep(25);
    assert.equal(fx.runCli(['advance', '--slice', 'S1', '--status', 'in_review']).status, 0);
    const d2 = readBlueprint(join(fx.workspaceRoot, '.tiangong', 'swarm-blueprint.json')).runtime.sliceEvidence.S1.outputDigest;
    await sleep(25);

    const checkJson = fx.runCli(['check-acceptance', '--slice', 'S1']);
    assert.equal(checkJson.json?.couplingSource, 'codegraph');
    assert.ok(checkJson.json?.codegraphImpactedFiles?.includes('src/modB/ReportService.mjs'));
    assert.ok(checkJson.json?.review?.required?.includes('src/modB/ReportService.mjs'));
    assert.ok(checkJson.json?.review?.reusable?.includes('src/modC/Independent.mjs'));

    const checkCompact = fx.runCli(['check-acceptance', '--slice', 'S1', '--compact']);
    assert.match(checkCompact.stdout, /耦合分析来源：codegraph/);
    assert.match(checkCompact.stdout, /src\/modB\/ReportService\.mjs/);

    const statusJson = fx.runCli(['status']);
    assert.equal(statusJson.status, 0);
    const revItem = statusJson.json?.schedule?.review?.items?.find((i) => i.sliceId === 'S1');
    assert.equal(revItem?.couplingSource, 'codegraph');
    assert.ok(revItem?.required?.includes('src/modB/ReportService.mjs'));

    // 若新审查员只审了 order-math.mjs 却漏审受 CodeGraph 波及的 ReportService.mjs，advance accepted 必须拦截
    fx.reviewAs('rev-r2', ['src/core/order-math.mjs'], d2, 'PASS 0/0/0');
    fx.receipt(fx.convId, 'run_command', { CommandLine: 'npm test', Cwd: fx.workspaceRoot }, 'Command exited with code 0.\n');
    await sleep(25);
    const blockedAdvance = fx.runCli(['advance', '--slice', 'S1', '--status', 'accepted']);
    assert.notEqual(blockedAdvance.status, 0, '漏审 CodeGraph 波及文件时严禁放行 accepted');
    assert.equal(blockedAdvance.json?.couplingSource, 'codegraph');
    assert.ok(blockedAdvance.json?.codegraphImpactedFiles?.includes('src/modB/ReportService.mjs'));
  }

  // 2B: 全量 fresh 消除 utils.mjs 正则误废，陈旧索引自动回退正则，无关陈旧文件不误污染且 in_review 不捏造 couplingSource
  {
    const fx = createCliFixture(t, { prefix: 'tg-cli-cg-fp-' });
    // 预置 src/** 下未改动且不在切片变更集中的历史文件，用于验证宽目录 glob 下无关陈旧索引不误污染回退判定
    mkdirSync(join(fx.workspaceRoot, 'src', 'legacy'), { recursive: true });
    writeFileSync(join(fx.workspaceRoot, 'src', 'legacy', 'untouched.mjs'), 'export const legacy = () => 0;\n', 'utf8');
    git(fx.workspaceRoot, 'add', '-A');
    git(fx.workspaceRoot, 'commit', '-m', 'add untouched legacy file');

    const bpFile = join(fx.base, 'bp.json');
    writeFileSync(bpFile, JSON.stringify(makeBlueprintSpec({
      slices: [{ id: 'S1', owner: 'eng', tier: 'L1', title: '工具切片', writeScopes: ['src/**'], inputs: ['api.txt'], requires: [], dependsOn: [], verifyCmd: 'npm test' }]
    }), null, 2), 'utf8');
    assert.equal(fx.runCli(['init', '--file', bpFile]).status, 0);
    await sleep(25);

    fx.writeAs('eng', 'src/core/utils.mjs', 'export const fmt = (s) => String(s);\n');
    fx.writeAs('eng', 'src/modB/ReportService.mjs', '// comment mentions utils only\nexport const run = () => 1;\n');
    buildCodegraphDb(fx.workspaceRoot, ['src/core/utils.mjs', 'src/modB/ReportService.mjs', 'src/legacy/untouched.mjs'], []);
    await sleep(25);
    assert.equal(fx.runCli(['advance', '--slice', 'S1', '--status', 'in_review']).status, 0);
    const d1 = readBlueprint(join(fx.workspaceRoot, '.tiangong', 'swarm-blueprint.json')).runtime.sliceEvidence.S1.outputDigest;
    await sleep(25);

    fx.reviewAs('rev-pass', ['src/modB/ReportService.mjs'], d1, 'PASS 0/0/0');
    fx.reviewAs('rev-fail', ['src/core/utils.mjs'], d1, 'FAIL 0/1/0');
    await sleep(25);
    assert.equal(fx.runCli(['grant-repair', '--slice', 'S1', '--member', 'fix-1', '--model', ROLES.l1Core, '--reason', '修复 utils']).status, 0);
    await sleep(25);

    fx.writeAs('fix-1', 'src/core/utils.mjs', 'export const fmt = (s) => String(s).trim();\n');
    // 存在陈旧索引文件时推进 in_review：必须成功且严禁凭空捏造 couplingSource
    buildCodegraphDb(
      fx.workspaceRoot,
      ['src/core/utils.mjs', 'src/modB/ReportService.mjs', 'src/legacy/untouched.mjs'],
      [],
      { staleFiles: new Set(['src/core/utils.mjs']) }
    );
    await sleep(25);
    const inRevRes = fx.runCli(['advance', '--slice', 'S1', '--status', 'in_review']);
    assert.equal(inRevRes.status, 0, inRevRes.stderr || inRevRes.stdout);
    assert.equal(inRevRes.json?.couplingSource ?? '', '', 'in_review 推进在陈旧索引态不得凭空捏造 couplingSource');
    await sleep(25);

    // 全量 fresh 且零边 -> ReportService.mjs 保留在 reusable（去误报）
    buildCodegraphDb(fx.workspaceRoot, ['src/core/utils.mjs', 'src/modB/ReportService.mjs', 'src/legacy/untouched.mjs'], []);
    const checkFresh = fx.runCli(['check-acceptance', '--slice', 'S1']);
    assert.equal(checkFresh.json?.couplingSource, 'codegraph');
    assert.ok(checkFresh.json?.review?.reusable?.includes('src/modB/ReportService.mjs'));
    assert.ok(!checkFresh.json?.review?.required?.includes('src/modB/ReportService.mjs'));

    // 置为陈旧索引 -> 自动回退 regex_fallback，ReportService.mjs 重新纳入必审清单
    buildCodegraphDb(
      fx.workspaceRoot,
      ['src/core/utils.mjs', 'src/modB/ReportService.mjs', 'src/legacy/untouched.mjs'],
      [],
      { staleFiles: new Set(['src/core/utils.mjs']) }
    );
    const checkStale = fx.runCli(['check-acceptance', '--slice', 'S1']);
    assert.equal(checkStale.json?.couplingSource, 'regex_fallback');
    assert.ok(checkStale.json?.review?.required?.includes('src/modB/ReportService.mjs'));

    // 写入 rev-r2-utils（仅审 src/core/utils.mjs）与 npm test 回执，在陈旧索引态先核验 advance 拒绝且统一报告 regex_fallback
    const d2 = readBlueprint(join(fx.workspaceRoot, '.tiangong', 'swarm-blueprint.json')).runtime.sliceEvidence.S1.outputDigest;
    fx.reviewAs('rev-r2-utils', ['src/core/utils.mjs'], d2, 'PASS 0/0/0');
    fx.receipt(fx.convId, 'run_command', { CommandLine: 'npm test', Cwd: fx.workspaceRoot }, 'Command exited with code 0.\n');
    await sleep(25);
    const staleAcceptRes = fx.runCli(['advance', '--slice', 'S1', '--status', 'accepted']);
    assert.notEqual(staleAcceptRes.status, 0, '陈旧索引回退正则后漏审 ReportService.mjs 时严禁放行 accepted');
    assert.equal(staleAcceptRes.json?.couplingSource, 'regex_fallback');

    // 恢复切片变更文件（utils.mjs / ReportService.mjs）为 fresh，仅让 src/** 下未改动的无关文件 src/legacy/untouched.mjs 保持 stale
    // -> check-acceptance 与 advance accepted 仍通过且保持 couplingSource === 'codegraph'（不被无关陈旧文件误污染）
    buildCodegraphDb(
      fx.workspaceRoot,
      ['src/core/utils.mjs', 'src/modB/ReportService.mjs', 'src/legacy/untouched.mjs'],
      [],
      { staleFiles: new Set(['src/legacy/untouched.mjs']) }
    );
    const checkUnrelatedStale = fx.runCli(['check-acceptance', '--slice', 'S1']);
    assert.equal(checkUnrelatedStale.json?.couplingSource, 'codegraph');
    assert.ok(checkUnrelatedStale.json?.review?.reusable?.includes('src/modB/ReportService.mjs'));

    const acceptRes = fx.runCli(['advance', '--slice', 'S1', '--status', 'accepted']);
    assert.equal(acceptRes.status, 0, acceptRes.stderr || acceptRes.stdout);
    assert.equal(acceptRes.json?.ok, true);
    assert.equal(acceptRes.json?.couplingSource, 'codegraph');
    assert.equal(
      readBlueprint(join(fx.workspaceRoot, '.tiangong', 'swarm-blueprint.json')).phases[0].stages.build.waves[0].slices[0].status,
      'accepted'
    );
  }

  // 2C: 宽目录/Glob writeScopes 在 >=200 扇出仓库下不因未改动索引文件挤爆 maxFanoutFiles 而触发字典序截断漏报
  {
    const fx = createCliFixture(t, { prefix: 'tg-cli-cg-fanout-' });
    mkdirSync(join(fx.workspaceRoot, 'src', 'a'), { recursive: true });
    writeFileSync(join(fx.workspaceRoot, 'src', 'a', 'base.mjs'), 'export const base = () => 1;\n', 'utf8');
    const baselineFiles = ['src/a/base.mjs'];
    const baselineEdges = [];
    for (let i = 1; i <= 210; i += 1) {
      const rel = `src/a/ref-${String(i).padStart(3, '0')}.mjs`;
      writeFileSync(join(fx.workspaceRoot, rel), `import { base } from "./base.mjs";\nexport const r${i} = () => base();\n`, 'utf8');
      baselineFiles.push(rel);
      baselineEdges.push([rel, 'src/a/base.mjs']);
    }
    git(fx.workspaceRoot, 'add', '-A');
    git(fx.workspaceRoot, 'commit', '-m', 'add 211 high-fanout untouched baseline files');

    const bpFile = join(fx.base, 'bp.json');
    writeFileSync(bpFile, JSON.stringify(makeBlueprintSpec({
      slices: [{ id: 'S1', owner: 'eng', tier: 'L1', title: '高扇出宽目录切片', writeScopes: ['src/**'], inputs: ['api.txt'], requires: [], dependsOn: [], verifyCmd: 'npm test' }]
    }), null, 2), 'utf8');
    assert.equal(fx.runCli(['init', '--file', bpFile]).status, 0);
    await sleep(25);

    fx.writeAs('eng', 'src/z/order-math.mjs', 'export const calc = (x) => x + 1;\n');
    fx.writeAs('eng', 'src/z/ReportService.mjs', 'import { calc } from "./order-math.mjs";\nexport const run = () => calc(2);\n');
    fx.writeAs('eng', 'src/z/Independent.mjs', 'export const indep = () => 1;\n');
    const allFiles = [...baselineFiles, 'src/z/order-math.mjs', 'src/z/ReportService.mjs', 'src/z/Independent.mjs'];
    const allEdges = [...baselineEdges, ['src/z/ReportService.mjs', 'src/z/order-math.mjs']];
    assert.equal(allFiles.length, 214);
    assert.equal(allEdges.length, 211);
    buildCodegraphDb(fx.workspaceRoot, allFiles, allEdges);
    await sleep(25);
    assert.equal(fx.runCli(['advance', '--slice', 'S1', '--status', 'in_review']).status, 0);
    const d1 = readBlueprint(join(fx.workspaceRoot, '.tiangong', 'swarm-blueprint.json')).runtime.sliceEvidence.S1.outputDigest;
    await sleep(25);

    fx.reviewAs('rev-pass-report', ['src/z/ReportService.mjs'], d1, 'PASS 0/0/0');
    fx.reviewAs('rev-pass-indep', ['src/z/Independent.mjs'], d1, 'PASS 0/0/0');
    fx.reviewAs('rev-fail', ['src/z/order-math.mjs'], d1, 'FAIL 0/1/0');
    await sleep(25);
    assert.equal(fx.runCli(['grant-repair', '--slice', 'S1', '--member', 'fix-1', '--model', ROLES.l1Core, '--reason', '修复 order-math']).status, 0);
    await sleep(25);

    fx.writeAs('fix-1', 'src/z/order-math.mjs', 'export const calc = (x) => x + 2;\n');
    buildCodegraphDb(fx.workspaceRoot, allFiles, allEdges);
    await sleep(25);
    assert.equal(fx.runCli(['advance', '--slice', 'S1', '--status', 'in_review']).status, 0);
    const d2 = readBlueprint(join(fx.workspaceRoot, '.tiangong', 'swarm-blueprint.json')).runtime.sliceEvidence.S1.outputDigest;
    await sleep(25);

    // 私有快照已收紧查询集，严禁混入 src/a/* 挤爆 maxFanoutFiles=200，稳定命中 CodeGraph 并精准补漏
    const checkJson = fx.runCli(['check-acceptance', '--slice', 'S1']);
    assert.equal(checkJson.json?.couplingSource, 'codegraph');
    assert.ok(checkJson.json?.codegraphImpactedFiles?.includes('src/z/ReportService.mjs'));
    assert.ok(checkJson.json?.review?.required?.includes('src/z/ReportService.mjs'));
    assert.ok(checkJson.json?.review?.reusable?.includes('src/z/Independent.mjs'));

    // 审查员仅审 order-math.mjs 漏审受波及的 ReportService.mjs -> advance accepted 必须硬拦截
    fx.reviewAs('rev-r2', ['src/z/order-math.mjs'], d2, 'PASS 0/0/0');
    fx.receipt(fx.convId, 'run_command', { CommandLine: 'npm test', Cwd: fx.workspaceRoot }, 'Command exited with code 0.\n');
    await sleep(25);
    const blockedAdvance = fx.runCli(['advance', '--slice', 'S1', '--status', 'accepted']);
    assert.notEqual(blockedAdvance.status, 0, '高扇出宽目录仓库下漏审 CodeGraph 波及文件时严禁放行 accepted');
    assert.equal(blockedAdvance.json?.couplingSource, 'codegraph');
    assert.ok(blockedAdvance.json?.codegraphImpactedFiles?.includes('src/z/ReportService.mjs'));
  }
});

test('3) blueprint-cli status --compact 展示单源 repairDigest，grant-repair 停滞熔断打印原因码与趋势（退出码 4）', async (t) => {
  const fx = createCliFixture(t, { prefix: 'tg-cli-stall-' });
  const bpFile = join(fx.base, 'bp.json');
  writeFileSync(bpFile, JSON.stringify(makeBlueprintSpec({
    slices: [{ id: 'S1', owner: 'eng', tier: 'L1', title: '停滞切片', writeScopes: ['src/**'], inputs: ['api.txt'], requires: [], dependsOn: [], verifyCmd: 'npm test' }],
    maxRepairRounds: 4,
    hardRepairRounds: 6
  }), null, 2), 'utf8');
  assert.equal(fx.runCli(['init', '--file', bpFile]).status, 0);
  await sleep(25);

  fx.writeAs('eng', 'src/engine.mjs', 'export const v = 0;\n');
  await sleep(25);
  assert.equal(fx.runCli(['advance', '--slice', 'S1', '--status', 'in_review']).status, 0);
  const d1 = readBlueprint(join(fx.workspaceRoot, '.tiangong', 'swarm-blueprint.json')).runtime.sliceEvidence.S1.outputDigest;
  await sleep(25);

  fx.reviewAs('rev-1', ['src/engine.mjs'], d1, 'FAIL 1/2/0', '发现 1 Critical 与 2 Major。');
  await sleep(25);
  assert.equal(fx.runCli(['grant-repair', '--slice', 'S1', '--member', 'fix-1', '--model', ROLES.l1Core, '--reason', '修复 R1 缺陷']).status, 0);
  await sleep(25);

  fx.writeAs('fix-1', 'src/engine.mjs', 'export const v = 1;\n');
  await sleep(25);
  assert.equal(fx.runCli(['advance', '--slice', 'S1', '--status', 'in_review']).status, 0);
  const d2 = readBlueprint(join(fx.workspaceRoot, '.tiangong', 'swarm-blueprint.json')).runtime.sliceEvidence.S1.outputDigest;
  await sleep(25);

  fx.reviewAs('rev-2', ['src/engine.mjs'], d2, 'FAIL 1/2/0', '复核仍有 1 Critical 与 2 Major。');
  await sleep(25);

  // grant-repair 命中停滞提前软熔断（退出码 4）
  const g2Json = fx.runCli(['grant-repair', '--slice', 'S1', '--member', 'fix-2', '--model', ROLES.l1Core, '--reason', '继续补丁']);
  assert.equal(g2Json.status, 4);
  assert.equal(g2Json.json?.code, 'REPAIR_CIRCUIT_BREAKER');
  assert.equal(g2Json.json?.stall?.reasonCode, 'review_not_converging');
  assert.match(g2Json.json?.stall?.trend || '', /1\/2\/0 -> 1\/2\/0/);

  const g2Compact = fx.runCli(['grant-repair', '--slice', 'S1', '--member', 'fix-2', '--model', ROLES.l1Core, '--reason', '继续补丁', '--compact']);
  assert.equal(g2Compact.status, 4);
  assert.match(g2Compact.stdout, /停滞原因码：review_not_converging/);
  assert.match(g2Compact.stdout, /1\/2\/0 -> 1\/2\/0/);
  assert.match(g2Compact.stdout, /stallReason=review_not_converging/);

  // status --compact / JSON / render-board / buildFreshSessionPrompt 四处单源一致
  assert.equal(fx.runCli(['render-board']).status, 0);
  const boardText = readFileSync(join(fx.workspaceRoot, '.tiangong', 'execution-board.md'), 'utf8');
  const statusCompact = fx.runCli(['status', '--compact']);
  assert.equal(statusCompact.status, 0);
  assert.match(statusCompact.stdout, /【返修排障摘要】/);
  assert.match(statusCompact.stdout, /- S1 \[in_review\] 返修 1 轮/);
  assert.ok(statusCompact.stdout.includes(REPAIR_CAUSATION_NOTICE));

  const statusJson = fx.runCli(['status']);
  assert.equal(statusJson.status, 0);
  assert.equal(statusJson.json?.repairDigest?.slices?.[0]?.sliceId, 'S1');
  assert.equal(statusJson.json?.repairDigest?.causationNotice, REPAIR_CAUSATION_NOTICE);

  const bpNow = readBlueprint(join(fx.workspaceRoot, '.tiangong', 'swarm-blueprint.json'));
  const promptText = buildFreshSessionPrompt(bpNow, { dataDir: fx.dataDir });
  assert.ok(boardText.includes('【返修排障摘要】') && boardText.includes(REPAIR_CAUSATION_NOTICE));
  assert.ok(promptText.includes('【返修排障摘要】') && promptText.includes(REPAIR_CAUSATION_NOTICE));
});

function createDailyReviewEnv(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-dr-r2g-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'workspace');
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  mkdirSync(join(workspaceRoot, 'docs'), { recursive: true });
  writeFileSync(join(workspaceRoot, 'docs', 'review-checklist.md'), '# 清单\n- 核对边界\n', 'utf8');
  initEmptyGitRepo(workspaceRoot);
  git(workspaceRoot, 'add', '-A');
  git(workspaceRoot, 'commit', '-m', 'init daily review repo');

  const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  try {
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        agent_name text NOT NULL DEFAULT '',
        parent_conversation_id text NOT NULL DEFAULT '',
        killed numeric NOT NULL DEFAULT 0,
        status text NOT NULL DEFAULT '',
        last_modified_time datetime NOT NULL DEFAULT ''
      );
    `);
  } finally {
    db.close();
  }

  const addConv = (id) => {
    const conn = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
    try {
      conn.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, '', '', 0, 'CASCADE_RUN_STATUS_IDLE', new Date().toISOString());
    } finally {
      conn.close();
    }
  };

  const writeTranscript = (convId, entries) => {
    const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'transcript.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  };

  const makeBigEdit = (stepIndex, fileRel) => {
    const replacement = Array.from({ length: 70 }, (_, i) => `export const v${i} = ${i};`).join('\n');
    return {
      type: 'PLANNER_RESPONSE',
      step_index: stepIndex,
      created_at: new Date().toISOString(),
      tool_calls: [{ name: 'edit_file', args: { Path: fileRel, Target: 'export const v0 = 0;', Replacement: replacement } }]
    };
  };

  return { workspaceRoot, dataDir, appDataDir, addConv, writeTranscript, makeBigEdit };
}

test('4) daily-review-guard 在提交前与收尾审查提醒中接入 Red->Green / 窄跑 / 未转绿线索，无记录时 Fail-Open', (t) => {
  const baseNow = Date.now() - 20_000;

  // 4A: Red -> Green 收敛证据命中
  {
    const env = createDailyReviewEnv(t);
    const convId = 'dr-r2g-hit';
    env.addConv(convId);
    env.writeTranscript(convId, [{ type: 'USER_INPUT', step_index: 1 }, env.makeBigEdit(2, 'src/order.mjs')]);

    recordTestFailureObservation(env.workspaceRoot, env.dataDir, {
      at: baseNow + 1000,
      conversationId: convId,
      command: 'node --test test/order.test.mjs',
      exitCode: 1,
      failedCount: 2,
      totalCount: 8,
      passedCount: 6
    }, { now: baseNow + 1000 });
    const pending = recordPendingTestRun(env.workspaceRoot, env.dataDir, {
      callId: 'p-r2g',
      conversationId: convId,
      command: 'node --test test/order.test.mjs',
      tier: 't0',
      scope: 'node-targeted'
    }, { now: baseNow + 2000 });
    sealTestReceipt(env.workspaceRoot, env.dataDir, pending.id, {
      exitCode: 0,
      skipped: false,
      outputText: '[TianGong test] 合计 8 条，通过 8，失败 0，取消 0，跳过 0，待办 0'
    }, { now: baseNow + 3000 });

    const commitRes = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m feat' } }
    }, { ...env, now: baseNow + 4000 });
    assert.equal(commitRes.decision, 'deny');
    assert.match(commitRes.reason, /测试验证线索：已捕获 Red->Green 收敛证据（原失败 2 项 -> 洁净通过）/);

    const stopRes = dispatchHookEvent('Stop', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      lastUserInput: '#skip-verify'
    }, { ...env, now: baseNow + 4500 });
    assert.equal(stopRes.decision, 'continue');
    assert.match(stopRes.reason, /测试验证线索：已捕获 Red->Green 收敛证据（原失败 2 项 -> 洁净通过）/);
  }

  // 4B: 窄跑（narrowScreen）提示核对测试覆盖完整度
  {
    const env = createDailyReviewEnv(t);
    const convId = 'dr-r2g-narrow';
    env.addConv(convId);
    env.writeTranscript(convId, [{ type: 'USER_INPUT', step_index: 1 }, env.makeBigEdit(2, 'src/order.mjs')]);

    recordTestFailureObservation(env.workspaceRoot, env.dataDir, {
      at: baseNow + 1000,
      conversationId: convId,
      command: 'npm test',
      exitCode: 1,
      failedCount: 3,
      totalCount: 15,
      passedCount: 12
    }, { now: baseNow + 1000 });
    const pending = recordPendingTestRun(env.workspaceRoot, env.dataDir, {
      callId: 'p-narrow',
      conversationId: convId,
      command: 'node --test --test-name-pattern=smoke test/order.test.mjs',
      tier: 't0',
      scope: 'node-targeted'
    }, { now: baseNow + 2000 });
    sealTestReceipt(env.workspaceRoot, env.dataDir, pending.id, {
      exitCode: 0,
      skipped: false,
      outputText: '[TianGong test] 合计 2 条，通过 2，失败 0，取消 0，跳过 0，待办 0'
    }, { now: baseNow + 3000 });

    const commitRes = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m feat' } }
    }, { ...env, now: baseNow + 4000 });
    assert.equal(commitRes.decision, 'deny');
    assert.match(commitRes.reason, /narrowScreen.*核对测试覆盖完整度/);
  }

  // 4C: 存在未转绿近期失败观测 -> 提醒审查员核对测试覆盖完整度
  {
    const env = createDailyReviewEnv(t);
    const convId = 'dr-r2g-red';
    env.addConv(convId);
    env.writeTranscript(convId, [{ type: 'USER_INPUT', step_index: 1 }, env.makeBigEdit(2, 'src/order.mjs')]);

    recordTestFailureObservation(env.workspaceRoot, env.dataDir, {
      at: baseNow + 1000,
      conversationId: convId,
      command: 'node --test test/order.test.mjs',
      exitCode: 1,
      failedCount: 1,
      totalCount: 5,
      passedCount: 4
    }, { now: baseNow + 1000 });

    const commitRes = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m feat' } }
    }, { ...env, now: baseNow + 4000 });
    assert.equal(commitRes.decision, 'deny');
    assert.match(commitRes.reason, /未转绿失败观测.*核对测试覆盖完整度/);
  }

  // 4D: 无任何测试记录时 Fail-Open，不附加测试验证线索且不改变原门禁决策
  {
    const env = createDailyReviewEnv(t);
    const convId = 'dr-r2g-empty';
    env.addConv(convId);
    env.writeTranscript(convId, [{ type: 'USER_INPUT', step_index: 1 }, env.makeBigEdit(2, 'src/order.mjs')]);

    const commitRes = dispatchHookEvent('PreToolUse', {
      conversationId: convId,
      workspacePaths: [env.workspaceRoot],
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m feat' } }
    }, { ...env, now: baseNow + 4000 });
    assert.equal(commitRes.decision, 'deny');
    assert.doesNotMatch(commitRes.reason, /测试验证线索/);
  }

  // 4E: 严禁跨非空 conversationId 借用其他会话的 Red->Green / 失败记录，仅允许短窗内匿名（conversationId === ''）CLI 记录
  {
    const env = createDailyReviewEnv(t);
    const convA = 'dr-r2g-conv-a';
    const convB = 'dr-r2g-conv-b';
    env.addConv(convA);
    env.addConv(convB);
    env.writeTranscript(convA, [{ type: 'USER_INPUT', step_index: 1 }, env.makeBigEdit(2, 'src/order.mjs')]);

    // 另一非空会话 convB 写入失败观测与洁净通过回执
    recordTestFailureObservation(env.workspaceRoot, env.dataDir, {
      at: baseNow + 1000,
      conversationId: convB,
      command: 'node --test test/order.test.mjs',
      exitCode: 1,
      failedCount: 2,
      totalCount: 6,
      passedCount: 4
    }, { now: baseNow + 1000 });
    const pendingB = recordPendingTestRun(env.workspaceRoot, env.dataDir, {
      callId: 'p-conv-b',
      conversationId: convB,
      command: 'node --test test/order.test.mjs',
      tier: 't0',
      scope: 'node-targeted'
    }, { now: baseNow + 2000 });
    sealTestReceipt(env.workspaceRoot, env.dataDir, pendingB.id, {
      exitCode: 0,
      skipped: false,
      outputText: '[TianGong test] 合计 6 条，通过 6，失败 0，取消 0，跳过 0，待办 0'
    }, { now: baseNow + 3000 });

    const commitConvA = dispatchHookEvent('PreToolUse', {
      conversationId: convA,
      workspacePaths: [env.workspaceRoot],
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m feat' } }
    }, { ...env, now: baseNow + 4000 });
    assert.equal(commitConvA.decision, 'deny');
    assert.doesNotMatch(commitConvA.reason, /测试验证线索/, '不得跨非空 conversationId 借用其他会话的 Red->Green 记录');

    // 再写入一条匿名 CLI 失败观测（conversationId === ''）-> convA 短窗内仅采信该匿名记录，不混入 convB 的通过回执
    recordTestFailureObservation(env.workspaceRoot, env.dataDir, {
      at: baseNow + 4200,
      conversationId: '',
      command: 'node --test test/anon.test.mjs',
      exitCode: 1,
      failedCount: 1,
      totalCount: 4,
      passedCount: 3
    }, { now: baseNow + 4200 });
    const stopConvA = dispatchHookEvent('Stop', {
      conversationId: convA,
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      lastUserInput: '#skip-verify'
    }, { ...env, now: baseNow + 4500 });
    assert.equal(stopConvA.decision, 'continue');
    assert.match(stopConvA.reason, /未转绿失败观测（失败 1 项）/);
  }

  // 4E-1: 同 15 分钟窗口并存 convB 非空会话记录 + 匿名失败后先匿名全量转绿再顺手跑匿名 t0 smoke -> 仍命中 Red->Green（不误报 narrowScreen）
  {
    const env = createDailyReviewEnv(t);
    const convA = 'dr-r2g-anon-multi-a';
    const convB = 'dr-r2g-anon-multi-b';
    env.addConv(convA);
    env.addConv(convB);
    env.writeTranscript(convA, [{ type: 'USER_INPUT', step_index: 1 }, env.makeBigEdit(2, 'src/order.mjs')]);

    // convB 同窗写入非空会话记录（确保走匿名隔离分支，且绝不借用 convB）
    recordTestFailureObservation(env.workspaceRoot, env.dataDir, {
      at: baseNow + 1000,
      conversationId: convB,
      command: 'node --test test/other.test.mjs',
      exitCode: 1,
      failedCount: 3,
      totalCount: 9,
      passedCount: 6
    }, { now: baseNow + 1000 });
    const pendingB = recordPendingTestRun(env.workspaceRoot, env.dataDir, {
      callId: 'p-4e1-convb',
      conversationId: convB,
      command: 'node --test test/other.test.mjs',
      tier: 't0',
      scope: 'node-targeted'
    }, { now: baseNow + 1200 });
    sealTestReceipt(env.workspaceRoot, env.dataDir, pendingB.id, {
      exitCode: 0,
      skipped: false,
      outputText: '[TianGong test] 合计 9 条，通过 9，失败 0，取消 0，跳过 0，待办 0'
    }, { now: baseNow + 1500 });

    // 匿名失败 -> 先匿名全量转绿（t 较早）-> 再顺手跑匿名 t0 smoke（t 更新）
    recordTestFailureObservation(env.workspaceRoot, env.dataDir, {
      at: baseNow + 2000,
      conversationId: '',
      command: 'npm test',
      exitCode: 1,
      failedCount: 2,
      totalCount: 10,
      passedCount: 8
    }, { now: baseNow + 2000 });
    const pendingAnonFull = recordPendingTestRun(env.workspaceRoot, env.dataDir, {
      callId: 'p-4e1-anon-full',
      conversationId: '',
      command: 'npm test',
      tier: 'full',
      scope: 'full'
    }, { now: baseNow + 2500 });
    sealTestReceipt(env.workspaceRoot, env.dataDir, pendingAnonFull.id, {
      exitCode: 0,
      skipped: false,
      outputText: '[TianGong test] 合计 10 条，通过 10，失败 0，取消 0，跳过 0，待办 0'
    }, { now: baseNow + 3000 });
    const pendingAnonSmoke = recordPendingTestRun(env.workspaceRoot, env.dataDir, {
      callId: 'p-4e1-anon-smoke',
      conversationId: '',
      command: 'node --test --test-name-pattern=smoke test/order.test.mjs',
      tier: 't0',
      scope: 'node-targeted'
    }, { now: baseNow + 3500 });
    sealTestReceipt(env.workspaceRoot, env.dataDir, pendingAnonSmoke.id, {
      exitCode: 0,
      skipped: false,
      outputText: '[TianGong test] 合计 2 条，通过 2，失败 0，取消 0，跳过 0，待办 0'
    }, { now: baseNow + 4000 });

    const commitRes = dispatchHookEvent('PreToolUse', {
      conversationId: convA,
      workspacePaths: [env.workspaceRoot],
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m feat' } }
    }, { ...env, now: baseNow + 4500 });
    assert.equal(commitRes.decision, 'deny');
    assert.match(commitRes.reason, /测试验证线索：已捕获 Red->Green 收敛证据（原失败 2 项 -> 洁净通过）/);
    assert.doesNotMatch(commitRes.reason, /narrowScreen/);
  }

  // 4E-2a: 同窗并存 convB 晚于失败的全量通过 + 匿名同命令通过但用例数腰斩（20 -> 2）-> 准确命中 narrowScreen 且绝不借用 convB
  {
    const env = createDailyReviewEnv(t);
    const convA = 'dr-r2g-anon-drop-a';
    const convB = 'dr-r2g-anon-drop-b';
    env.addConv(convA);
    env.addConv(convB);
    env.writeTranscript(convA, [{ type: 'USER_INPUT', step_index: 1 }, env.makeBigEdit(2, 'src/order.mjs')]);

    recordTestFailureObservation(env.workspaceRoot, env.dataDir, {
      at: baseNow + 1000,
      conversationId: '',
      command: 'npm test',
      exitCode: 1,
      failedCount: 5,
      totalCount: 20,
      passedCount: 15
    }, { now: baseNow + 1000 });
    // convB 在匿名失败之后写入一条 20/20 全量通过回执，严禁被 convA 借用
    const pendingBFull = recordPendingTestRun(env.workspaceRoot, env.dataDir, {
      callId: 'p-4e2a-convb-full',
      conversationId: convB,
      command: 'node --test',
      tier: 'full',
      scope: 'full'
    }, { now: baseNow + 1500 });
    sealTestReceipt(env.workspaceRoot, env.dataDir, pendingBFull.id, {
      exitCode: 0,
      skipped: false,
      outputText: '[TianGong test] 合计 20 条，通过 20，失败 0，取消 0，跳过 0，待办 0'
    }, { now: baseNow + 2000 });

    // 同命令匿名通过但用例数腰斩（20 -> 2）
    const pendingAnonDrop = recordPendingTestRun(env.workspaceRoot, env.dataDir, {
      callId: 'p-4e2a-anon-drop',
      conversationId: '',
      command: 'npm test',
      tier: 'full',
      scope: 'full'
    }, { now: baseNow + 2500 });
    sealTestReceipt(env.workspaceRoot, env.dataDir, pendingAnonDrop.id, {
      exitCode: 0,
      skipped: false,
      outputText: '[TianGong test] 合计 2 条，通过 2，失败 0，取消 0，跳过 0，待办 0'
    }, { now: baseNow + 3000 });

    const commitRes = dispatchHookEvent('PreToolUse', {
      conversationId: convA,
      workspacePaths: [env.workspaceRoot],
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m feat' } }
    }, { ...env, now: baseNow + 3500 });
    assert.equal(commitRes.decision, 'deny');
    assert.match(commitRes.reason, /narrowScreen.*核对测试覆盖完整度/);
    assert.doesNotMatch(commitRes.reason, /已捕获 Red->Green 收敛证据/);
  }

  // 4E-2b: 同窗并存 convB 全量通过 + 匿名 tier='full' 带 --test-name-pattern=smoke（未显式传 hasFilterExclusion）-> 准确命中 narrowScreen 且绝不借用 convB
  {
    const env = createDailyReviewEnv(t);
    const convA = 'dr-r2g-anon-flag-a';
    const convB = 'dr-r2g-anon-flag-b';
    env.addConv(convA);
    env.addConv(convB);
    env.writeTranscript(convA, [{ type: 'USER_INPUT', step_index: 1 }, env.makeBigEdit(2, 'src/order.mjs')]);

    recordTestFailureObservation(env.workspaceRoot, env.dataDir, {
      at: baseNow + 1000,
      conversationId: '',
      command: 'npm test',
      exitCode: 1,
      failedCount: 5,
      totalCount: 20,
      passedCount: 15
    }, { now: baseNow + 1000 });
    const pendingBFull = recordPendingTestRun(env.workspaceRoot, env.dataDir, {
      callId: 'p-4e2b-convb-full',
      conversationId: convB,
      command: 'node --test',
      tier: 'full',
      scope: 'full'
    }, { now: baseNow + 1500 });
    sealTestReceipt(env.workspaceRoot, env.dataDir, pendingBFull.id, {
      exitCode: 0,
      skipped: false,
      outputText: '[TianGong test] 合计 20 条，通过 20，失败 0，取消 0，跳过 0，待办 0'
    }, { now: baseNow + 2000 });

    // 未显式传 hasFilterExclusion，但命令含 --test-name-pattern=smoke 且用例数未腰斩（18/18）
    const pendingAnonFlag = recordPendingTestRun(env.workspaceRoot, env.dataDir, {
      callId: 'p-4e2b-anon-flag',
      conversationId: '',
      command: 'npm test -- --test-name-pattern=smoke',
      tier: 'full',
      scope: 'full'
    }, { now: baseNow + 2500 });
    sealTestReceipt(env.workspaceRoot, env.dataDir, pendingAnonFlag.id, {
      exitCode: 0,
      skipped: false,
      outputText: '[TianGong test] 合计 18 条，通过 18，失败 0，取消 0，跳过 0，待办 0'
    }, { now: baseNow + 3000 });

    const commitRes = dispatchHookEvent('PreToolUse', {
      conversationId: convA,
      workspacePaths: [env.workspaceRoot],
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m feat' } }
    }, { ...env, now: baseNow + 3500 });
    assert.equal(commitRes.decision, 'deny');
    assert.match(commitRes.reason, /narrowScreen.*核对测试覆盖完整度/);
    assert.doesNotMatch(commitRes.reason, /已捕获 Red->Green 收敛证据/);
  }

  // 4F-a: 外部 CLI 匿名失败 + 当前会话 convA 自身运行同命令取得洁净通过（无其他外部会话 convB）-> 命中 Red->Green，不误报未转绿
  {
    const env = createDailyReviewEnv(t);
    const convA = 'dr-r2g-anon-self-a';
    env.addConv(convA);
    env.writeTranscript(convA, [{ type: 'USER_INPUT', step_index: 1 }, env.makeBigEdit(2, 'src/order.mjs')]);

    recordTestFailureObservation(env.workspaceRoot, env.dataDir, {
      at: baseNow + 1000,
      conversationId: '',
      command: 'node --test test/order.test.mjs',
      exitCode: 1,
      failedCount: 2,
      totalCount: 8,
      passedCount: 6
    }, { now: baseNow + 1000 });
    const pendingSelf = recordPendingTestRun(env.workspaceRoot, env.dataDir, {
      callId: 'p-4fa-self',
      conversationId: convA,
      command: 'node --test test/order.test.mjs',
      tier: 't0',
      scope: 'node-targeted'
    }, { now: baseNow + 2000 });
    sealTestReceipt(env.workspaceRoot, env.dataDir, pendingSelf.id, {
      exitCode: 0,
      skipped: false,
      outputText: '[TianGong test] 合计 8 条，通过 8，失败 0，取消 0，跳过 0，待办 0'
    }, { now: baseNow + 3000 });

    const commitRes = dispatchHookEvent('PreToolUse', {
      conversationId: convA,
      workspacePaths: [env.workspaceRoot],
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m feat' } }
    }, { ...env, now: baseNow + 4000 });
    assert.equal(commitRes.decision, 'deny');
    assert.match(commitRes.reason, /测试验证线索：已捕获 Red->Green 收敛证据（原失败 2 项 -> 洁净通过）/);
    assert.doesNotMatch(commitRes.reason, /未转绿失败观测/);
  }

  // 4F-b: 同 15 分钟窗口并存 convB 失败/通过记录 + 外部 CLI 匿名失败 + convA 自身洁净通过 -> 绝不借用 convB，convA 转绿后准确命中 Red->Green
  {
    const env = createDailyReviewEnv(t);
    const convA = 'dr-r2g-anon-self-mix-a';
    const convB = 'dr-r2g-anon-self-mix-b';
    env.addConv(convA);
    env.addConv(convB);
    env.writeTranscript(convA, [{ type: 'USER_INPUT', step_index: 1 }, env.makeBigEdit(2, 'src/order.mjs')]);

    // 外部 CLI 匿名失败
    recordTestFailureObservation(env.workspaceRoot, env.dataDir, {
      at: baseNow + 1000,
      conversationId: '',
      command: 'node --test test/order.test.mjs',
      exitCode: 1,
      failedCount: 2,
      totalCount: 8,
      passedCount: 6
    }, { now: baseNow + 1000 });

    // convB 同窗写入失败与晚于匿名失败的全量通过回执，严禁被 convA 借用
    recordTestFailureObservation(env.workspaceRoot, env.dataDir, {
      at: baseNow + 1100,
      conversationId: convB,
      command: 'node --test test/other.test.mjs',
      exitCode: 1,
      failedCount: 3,
      totalCount: 9,
      passedCount: 6
    }, { now: baseNow + 1100 });
    const pendingBFull = recordPendingTestRun(env.workspaceRoot, env.dataDir, {
      callId: 'p-4fb-convb-full',
      conversationId: convB,
      command: 'node --test',
      tier: 'full',
      scope: 'full'
    }, { now: baseNow + 1500 });
    sealTestReceipt(env.workspaceRoot, env.dataDir, pendingBFull.id, {
      exitCode: 0,
      skipped: false,
      outputText: '[TianGong test] 合计 12 条，通过 12，失败 0，取消 0，跳过 0，待办 0'
    }, { now: baseNow + 1800 });

    // convA 自身尚未转绿前：绝不借用 convB 的全量通过回执，准确提示匿名未转绿失败
    const beforeSelfPass = dispatchHookEvent('PreToolUse', {
      conversationId: convA,
      workspacePaths: [env.workspaceRoot],
      toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m feat' } }
    }, { ...env, now: baseNow + 2000 });
    assert.equal(beforeSelfPass.decision, 'deny');
    assert.match(beforeSelfPass.reason, /未转绿失败观测（失败 2 项）/);
    assert.doesNotMatch(beforeSelfPass.reason, /已捕获 Red->Green 收敛证据/);

    // convA 自身运行同命令取得洁净通过 -> 准确命中 Red->Green，不误报未转绿
    const pendingSelf = recordPendingTestRun(env.workspaceRoot, env.dataDir, {
      callId: 'p-4fb-self',
      conversationId: convA,
      command: 'node --test test/order.test.mjs',
      tier: 't0',
      scope: 'node-targeted'
    }, { now: baseNow + 2500 });
    sealTestReceipt(env.workspaceRoot, env.dataDir, pendingSelf.id, {
      exitCode: 0,
      skipped: false,
      outputText: '[TianGong test] 合计 8 条，通过 8，失败 0，取消 0，跳过 0，待办 0'
    }, { now: baseNow + 3000 });

    const afterSelfPass = dispatchHookEvent('Stop', {
      conversationId: convA,
      workspacePaths: [env.workspaceRoot],
      terminationReason: 'NO_TOOL_CALL',
      lastUserInput: '#skip-verify'
    }, { ...env, now: baseNow + 3500 });
    assert.equal(afterSelfPass.decision, 'continue');
    assert.match(afterSelfPass.reason, /测试验证线索：已捕获 Red->Green 收敛证据（原失败 2 项 -> 洁净通过）/);
    assert.doesNotMatch(afterSelfPass.reason, /未转绿失败观测/);
  }
});
