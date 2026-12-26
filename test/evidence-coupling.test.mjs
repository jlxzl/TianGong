import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import {
  MAX_FAILURE_OBSERVATIONS,
  computeTestCommandHash,
  detectRedToGreenEvidence,
  readLatestTestFailureObservation,
  readTestFailureObservations,
  readWorkspaceTestLedger,
  recordPendingTestRun,
  recordTestFailureObservation,
  sealTestReceipt
} from '../src/core/test-receipts.mjs';
import {
  evaluateTestCommandPreToolUse,
  observeTestCommandPostToolUse,
  sealWorkspaceTestReceipts
} from '../src/modules/quota-guard/test-craft-guard.mjs';
import {
  analyzeShardCoupling,
  buildInReviewLedgerPlan,
  compareReview,
  findCoupledShards,
  isManifestOrGlobalConfigFile
} from '../src/core/engineering-review.mjs';
import {
  buildReviewObservationFromReceipt,
  checkSliceDelivery,
  collectSliceReviewObservations,
  evaluateBlueprintEvidence,
  evaluateSliceEvidence,
  readIncrementalReview,
  selectLatestReviewObservation
} from '../src/core/blueprint-evidence.mjs';
import {
  evaluateRepairStall,
  normalizeRepairObservation
} from '../src/core/repair-convergence.mjs';
import {
  advanceBlueprintStage,
  grantSliceRepair,
  initBlueprint,
  matchPathToScopes,
  readBlueprint
} from '../src/core/blueprint.mjs';
import { DEFAULT_SETTINGS, sanitizeSettings, saveSettings } from '../src/core/settings.mjs';
import { createBlueprintProof, initEmptyGitRepo } from './helpers/blueprint-proof.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const roles = DEFAULT_SETTINGS.modules.quotaGuard.modelRouting.roles;
const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function makeTempEnv(t, prefix = 'tg-evc-') {
  const base = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const workspaceRoot = join(base, 'repo');
  const dataDir = join(base, 'data');
  const appDataDir = join(base, 'ag');
  mkdirSync(workspaceRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(appDataDir, { recursive: true });
  return { base, workspaceRoot, dataDir, appDataDir };
}

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

function initSimpleRepo(workspaceRoot) {
  initEmptyGitRepo(workspaceRoot);
  mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
  mkdirSync(join(workspaceRoot, 'test'), { recursive: true });
  writeFileSync(join(workspaceRoot, 'package.json'), JSON.stringify({
    name: 'evc-demo',
    version: '1.0.0',
    scripts: {
      test: 'node --test',
      'test:quick': 'node --test test/a.test.mjs'
    }
  }, null, 2) + '\n', 'utf8');
  writeFileSync(join(workspaceRoot, 'src', 'a.mjs'), 'export const a = () => 1;\n', 'utf8');
  writeFileSync(join(workspaceRoot, 'test', 'a.test.mjs'), 'test("a", () => {});\n', 'utf8');
  writeFileSync(join(workspaceRoot, 'test', 'b.test.mjs'), 'test("b", () => {});\n', 'utf8');
  git(workspaceRoot, 'add', '-A');
  git(workspaceRoot, 'commit', '-m', 'init');
}

function writeTranscript(appDataDir, conversationId, entries) {
  const dir = join(appDataDir, 'brain', conversationId, '.system_generated', 'logs');
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, 'transcript.jsonl');
  writeFileSync(filePath, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  return filePath;
}

function createReviewBlueprintFixture(t, { strategy = 'single', tier = 'L1' } = {}) {
  const { base, workspaceRoot, dataDir, appDataDir } = makeTempEnv(t, 'tg-evc-bp-');
  mkdirSync(join(workspaceRoot, 'src'), { recursive: true });
  saveSettings(sanitizeSettings({ modules: { quotaGuard: { modelRouting: { roles } } } }), { dataDir });

  let now = Date.now() - 30_000;
  const opts = () => ({ workspaceRoot, appDataDir, dataDir, conversationId: 'root', now: ++now, match: matchPathToScopes });
  createBlueprintProof(opts());
  const rootLogDir = join(appDataDir, 'brain', 'root', '.system_generated', 'logs');
  mkdirSync(rootLogDir, { recursive: true });
  appendFileSync(join(rootLogDir, 'transcript_full.jsonl'), JSON.stringify({
    type: 'USER_INPUT',
    status: 'DONE',
    created_at: new Date(++now).toISOString(),
    content: '<USER_REQUEST>\n启动证据耦合验证\n</USER_REQUEST>'
  }) + '\n');

  const put = (rel, text) => {
    const abs = join(workspaceRoot, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text, 'utf8');
  };
  put('api.txt', 'v1\n');
  git(workspaceRoot, 'add', '-A');
  git(workspaceRoot, 'commit', '-m', 'base');

  const init = initBlueprint({
    version: 3,
    kind: 'engineering',
    reviewScope: 'per_phase',
    goal: 'CodeGraph 耦合与审查解析验证',
    orchestration: 'swarm',
    envCheck: { checked: true },
    phases: [{
      id: 'P1',
      title: '测试阶段',
      stages: {
        freeze: { contracts: [] },
        build: {
          waves: [{
            id: 'W1',
            slices: [{
              id: 'S1',
              owner: 'eng',
              tier,
              title: '核心切片',
              writeScopes: ['src/**'],
              inputs: ['api.txt'],
              requires: [],
              dependsOn: [],
              verifyCmd: 'npm test'
            }]
          }]
        },
        review: { strategy, finalAuditScope: 'phase_only', requireCleanFinalAudit: false, maxRepairRounds: 3, hardRepairRounds: 5, invariants: ['不变量'] },
        verify: { mode: 'live', entryPoints: ['npm test'] },
        land: { regressionCmd: 'npm test' }
      }
    }]
  }, opts());
  assert.ok(init.ok, JSON.stringify(init.validation));

  const current = () => readBlueprint(init.blueprintPath);
  const logDir = (id) => join(appDataDir, 'brain', id, '.system_generated', 'logs');
  const ensureDbMember = (id, name = id) => {
    if (id === 'root') return;
    const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
    try {
      db.prepare(`INSERT OR IGNORE INTO conversation_summaries
        SELECT ?, ?, 'root', 1, 'CASCADE_RUN_STATUS_IDLE', last_modified_time, project_id, workspace_uris
        FROM conversation_summaries WHERE conversation_id='root'`).run(id, name);
    } finally {
      db.close();
    }
  };
  const receipt = (id, name, args, content, model = roles.codeReviewer, agentName = id, extra = {}) => {
    ensureDbMember(id, agentName);
    mkdirSync(logDir(id), { recursive: true });
    const rows = [
      { type: 'PLANNER_RESPONSE', created_at: new Date(++now).toISOString(), model, tool_calls: [{ name, args }] },
      { type: 'GENERIC', created_at: new Date(++now).toISOString(), status: 'DONE', content, ...extra }
    ];
    appendFileSync(join(logDir(id), 'transcript_full.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  };
  const write = (name, file, text, model = tier === 'L1' ? roles.l1Core : roles.l2Worker) => {
    put(file, text);
    receipt(name, 'write_file', { Path: join(workspaceRoot, file) }, 'Wrote file.', model, name);
  };
  const postVerdict = (name, files, reportBody, { model = roles.codeReviewer } = {}) => {
    for (const f of files) {
      receipt(name, 'read_file', { Path: join(workspaceRoot, f) }, 'Showing lines 1-3 of 3\n1: ok\n2: ok\n3: end', model, name);
    }
    receipt(name, 'post_message', { text: reportBody }, 'Posted message.', model, name);
  };
  const verify = () => receipt('root', 'run_command', { CommandLine: 'npm test' }, 'Command exited with code 0.');
  const advance = (status, sliceId = 'S1') => {
    const r = advanceBlueprintStage({ ...opts(), sliceId, status });
    assert.ok(r.ok, r.message);
    return r;
  };
  const step = (status, sliceId = 'S1') => advanceBlueprintStage({ ...opts(), sliceId, status });

  return { base, workspaceRoot, dataDir, appDataDir, opts, current, put, write, postVerdict, verify, advance, step };
}

test('1) Hook 零 SQLite 闭包铁律与编码合规：4 个目标源码零 node:sqlite / codegraph-query 导入、无 BOM、无 emoji', () => {
  const guardedFiles = [
    'src/core/engineering-review.mjs',
    'src/core/blueprint-evidence.mjs',
    'src/core/test-receipts.mjs',
    'src/modules/quota-guard/test-craft-guard.mjs'
  ];
  const sqliteImportRe = /(?:import\s+[\s\S]*?from\s+['"]node:sqlite['"]|import\s*\(\s*['"]node:sqlite['"]\s*\)|require\s*\(\s*['"]node:sqlite['"]\s*\))/;
  const codegraphQueryRe = /codegraph-query/;

  for (const rel of guardedFiles) {
    const abs = join(REPO_ROOT, rel);
    const buf = readFileSync(abs);
    assert.equal(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, false, `${rel} 不得包含 UTF-8 BOM`);
    const src = buf.toString('utf8');
    assert.equal(sqliteImportRe.test(src), false, `${rel} 严禁导入 node:sqlite`);
    assert.equal(codegraphQueryRe.test(src), false, `${rel} 严禁引用或导入 codegraph-query.mjs`);
    assert.equal(EMOJI_RE.test(src), false, `${rel} 不得包含 emoji`);
  }
});

test('2) 失败测试观测账本：有界裁剪(20条)、隐私脱敏、cmdHash 归一化、narrowScreen 识别与 repair-convergence 对接', (t) => {
  const { workspaceRoot, dataDir } = makeTempEnv(t, 'tg-fail-obs-');
  initSimpleRepo(workspaceRoot);
  const baseNow = Date.now() - 120_000;

  // 1) 标准化命令哈希：去除空白和等价引号抖动
  const h1 = computeTestCommandHash('node --test "test/a.test.mjs"');
  const h2 = computeTestCommandHash("node   --test   'test/a.test.mjs'");
  const h3 = computeTestCommandHash('node --test test/a.test.mjs');
  assert.match(h1, /^[a-f0-9]{64}$/);
  assert.equal(h1, h2);
  assert.equal(h2, h3);

  // 2) 超过上限自动保留最近 MAX_FAILURE_OBSERVATIONS(20) 条
  for (let i = 1; i <= MAX_FAILURE_OBSERVATIONS + 5; i += 1) {
    const obs = recordTestFailureObservation(workspaceRoot, dataDir, {
      at: baseNow + i * 1000,
      conversationId: 'conv-cap',
      command: 'npm test',
      exitCode: 1,
      failedCount: i,
      totalCount: 40,
      passedCount: 40 - i,
      skippedCount: 0,
      summary: `第 ${i} 轮失败`
    }, { now: baseNow + i * 1000 });
    assert.ok(obs, `第 ${i} 条应写入成功`);
  }
  const allObs = readTestFailureObservations(workspaceRoot, dataDir, { now: baseNow + 40_000 });
  assert.equal(allObs.length, MAX_FAILURE_OBSERVATIONS);
  assert.equal(allObs[0].failedCount, 6, '应自动裁剪最早的 5 条记录');
  assert.equal(allObs.at(-1).failedCount, 25);
  const latest = readLatestTestFailureObservation(workspaceRoot, dataDir, { now: baseNow + 40_000 });
  assert.equal(latest.failedCount, 25);

  // 3) 敏感文本脱敏（明文 API key、GitHub token、password、个人目录路径）
  const secretEnv = makeTempEnv(t, 'tg-fail-redact-');
  initSimpleRepo(secretEnv.workspaceRoot);
  const fakeSk = 'sk-proj-' + 'Q'.repeat(32);
  const fakeGh = 'ghp_' + 'Z'.repeat(32);
  const fakeUserPath = 'C:\\Users\\RealSecretPerson\\repo\\secret.key';
  const redactedObs = recordTestFailureObservation(secretEnv.workspaceRoot, secretEnv.dataDir, {
    at: baseNow + 50_000,
    conversationId: 'conv-sec',
    command: `API_KEY=${fakeSk} node --test test/a.test.mjs`,
    exitCode: 1,
    outputText: `AssertionError: token=${fakeGh} password=MyTopSecret99 at ${fakeUserPath}\n[TianGong test] 合计 10 条，通过 9，失败 1，取消 0，跳过 0，待办 0`
  }, { now: baseNow + 50_000 });
  assert.ok(redactedObs);
  const rawLedgerJson = JSON.stringify(readWorkspaceTestLedger(secretEnv.workspaceRoot, secretEnv.dataDir));
  assert.equal(rawLedgerJson.includes(fakeSk), false, '落盘账本严禁泄露 sk- 密钥');
  assert.equal(rawLedgerJson.includes(fakeGh), false, '落盘账本严禁泄露 ghp_ 令牌');
  assert.equal(rawLedgerJson.includes('MyTopSecret99'), false, '落盘账本严禁泄露明文 password');
  assert.equal(rawLedgerJson.includes('RealSecretPerson'), false, '落盘账本严禁泄露个人用户名路径');
  assert.equal(redactedObs.failedCount, 1);
  assert.equal(redactedObs.totalCount, 10);
  assert.equal(redactedObs.passedCount, 9);
  assert.deepEqual(redactedObs.targetFiles, ['test/a.test.mjs']);

  // 4) narrowScreen 识别与 repair-convergence 停滞评估直接对接
  const narrowEnv = makeTempEnv(t, 'tg-fail-narrow-');
  initSimpleRepo(narrowEnv.workspaceRoot);
  const fullFail1 = recordTestFailureObservation(narrowEnv.workspaceRoot, narrowEnv.dataDir, {
    at: baseNow + 60_000,
    conversationId: 'conv-n',
    command: 'npm test',
    exitCode: 1,
    failedCount: 3,
    totalCount: 40,
    passedCount: 37,
    skippedCount: 0
  }, { now: baseNow + 60_000 });
  assert.equal(fullFail1.narrowScreen, false, '常规全量测试不应标为 narrowScreen');

  const fullFail2 = recordTestFailureObservation(narrowEnv.workspaceRoot, narrowEnv.dataDir, {
    at: baseNow + 65_000,
    conversationId: 'conv-n',
    command: 'npm test',
    exitCode: 1,
    failedCount: 3,
    totalCount: 40,
    passedCount: 37,
    skippedCount: 0
  }, { now: baseNow + 65_000 });
  const stallRes = evaluateRepairStall(
    [fullFail1, fullFail2].map((o) => normalizeRepairObservation({ repairKind: 'build', build: o, at: o.at })),
    { repairKind: 'build' }
  );
  assert.equal(stallRes.stalled, true);
  assert.equal(stallRes.reasonCode, 'build_not_converging');

  // 带单用例筛选参数 -> narrowScreen = true
  const filteredFail = recordTestFailureObservation(narrowEnv.workspaceRoot, narrowEnv.dataDir, {
    at: baseNow + 70_000,
    conversationId: 'conv-n',
    command: 'node --test --test-name-pattern "single case" test/a.test.mjs',
    exitCode: 1,
    failedCount: 1,
    totalCount: 1,
    passedCount: 0
  }, { now: baseNow + 70_000 });
  assert.equal(filteredFail.narrowScreen, true, '带 --test-name-pattern 应标为 narrowScreen');

  // 已有 full(40条)基准后再仅跑单测文件(5条) -> narrowScreen = true
  const singleFileFail = recordTestFailureObservation(narrowEnv.workspaceRoot, narrowEnv.dataDir, {
    at: baseNow + 75_000,
    conversationId: 'conv-n',
    command: 'node --test test/a.test.mjs',
    exitCode: 1,
    failedCount: 1,
    totalCount: 5,
    passedCount: 4
  }, { now: baseNow + 75_000 });
  assert.equal(singleFileFail.narrowScreen, true, '相比 full(40) 基准骤降至单文件(5) 应标为 narrowScreen');

  // 非失败记录（exitCode=0 且 failed=0）默认不写入失败观测
  const nonFail = recordTestFailureObservation(narrowEnv.workspaceRoot, narrowEnv.dataDir, {
    at: baseNow + 80_000,
    command: 'npm test',
    exitCode: 0,
    failedCount: 0,
    totalCount: 40,
    passedCount: 40
  }, { now: baseNow + 80_000 });
  assert.equal(nonFail, null);
});

test('3) detectRedToGreenEvidence：同命令与升档全量正向确认，窄跑/单用例筛选/用例骤降/复挂严格拒判', (t) => {
  const baseNow = Date.now() - 60_000;

  // 场景 A：同命令 Red -> Green（带引号/空格差异仍通过 cmdHash 匹配）
  {
    const { workspaceRoot, dataDir } = makeTempEnv(t, 'tg-r2g-same-');
    initSimpleRepo(workspaceRoot);
    recordTestFailureObservation(workspaceRoot, dataDir, {
      at: baseNow + 1000,
      conversationId: 'c1',
      command: 'node --test "test/a.test.mjs"',
      exitCode: 1,
      failedCount: 2,
      totalCount: 10,
      passedCount: 8
    }, { now: baseNow + 1000 });
    const pending = recordPendingTestRun(workspaceRoot, dataDir, {
      callId: 'p1',
      conversationId: 'c1',
      command: "node   --test  'test/a.test.mjs'",
      tier: 't0',
      scope: 'node-targeted'
    }, { now: baseNow + 2000 });
    const sealed = sealTestReceipt(workspaceRoot, dataDir, pending.id, {
      exitCode: 0,
      skipped: false,
      outputText: '[TianGong test] 合计 10 条，通过 10，失败 0，取消 0，跳过 0，待办 0'
    }, { now: baseNow + 3000 });
    assert.equal(sealed.sealed, true);

    const r2g = detectRedToGreenEvidence(workspaceRoot, dataDir, { now: baseNow + 4000 });
    assert.equal(r2g.detected, true);
    assert.equal(r2g.narrowScreen, false);
    assert.equal(r2g.failedCount, 2);
    assert.equal(r2g.failedAt, baseNow + 1000);
    assert.equal(r2g.passedAt, baseNow + 3000);
    assert.match(r2g.summary, /Red->Green 已确认/);
  }

  // 场景 B：t0 失败 -> full 全量洁净通过 -> 正向 Red->Green
  {
    const { workspaceRoot, dataDir } = makeTempEnv(t, 'tg-r2g-broad-');
    initSimpleRepo(workspaceRoot);
    recordTestFailureObservation(workspaceRoot, dataDir, {
      at: baseNow + 1000,
      conversationId: 'c2',
      command: 'node --test test/a.test.mjs',
      exitCode: 1,
      failedCount: 1,
      totalCount: 6,
      passedCount: 5
    }, { now: baseNow + 1000 });
    const pending = recordPendingTestRun(workspaceRoot, dataDir, {
      callId: 'p2',
      conversationId: 'c2',
      command: 'npm test',
      tier: 'full',
      scope: 'full'
    }, { now: baseNow + 2000 });
    sealTestReceipt(workspaceRoot, dataDir, pending.id, {
      exitCode: 0,
      skipped: false,
      outputText: '[TianGong test] 合计 30 条，通过 30，失败 0，取消 0，跳过 0，待办 0'
    }, { now: baseNow + 3000 });

    const r2g = detectRedToGreenEvidence(workspaceRoot, dataDir, { now: baseNow + 4000 });
    assert.equal(r2g.detected, true);
    assert.equal(r2g.narrowScreen, false);
    assert.equal(r2g.passedCommand, 'npm test');
  }

  // 场景 C：反向窄跑（full 失败 -> 仅跑单文件 t0 通过）必须拒判且标 narrowScreen: true
  {
    const { workspaceRoot, dataDir } = makeTempEnv(t, 'tg-r2g-narrow1-');
    initSimpleRepo(workspaceRoot);
    recordTestFailureObservation(workspaceRoot, dataDir, {
      at: baseNow + 1000,
      conversationId: 'c3',
      command: 'npm test',
      exitCode: 1,
      failedCount: 2,
      totalCount: 40,
      passedCount: 38
    }, { now: baseNow + 1000 });
    const pending = recordPendingTestRun(workspaceRoot, dataDir, {
      callId: 'p3',
      conversationId: 'c3',
      command: 'node --test test/a.test.mjs',
      tier: 't0',
      scope: 'node-targeted'
    }, { now: baseNow + 2000 });
    sealTestReceipt(workspaceRoot, dataDir, pending.id, {
      exitCode: 0,
      skipped: false,
      outputText: '[TianGong test] 合计 5 条，通过 5，失败 0，取消 0，跳过 0，待办 0'
    }, { now: baseNow + 3000 });

    const r2g = detectRedToGreenEvidence(workspaceRoot, dataDir, { now: baseNow + 4000 });
    assert.equal(r2g.detected, false);
    assert.equal(r2g.narrowScreen, true);
  }

  // 场景 D：反向窄跑（同文件失败 -> 加 --test-name-pattern 单用例筛选通过；或同命令用例骤降 >= 50%）
  {
    const { workspaceRoot, dataDir } = makeTempEnv(t, 'tg-r2g-narrow2-');
    initSimpleRepo(workspaceRoot);
    recordTestFailureObservation(workspaceRoot, dataDir, {
      at: baseNow + 1000,
      conversationId: 'c4',
      command: 'node --test test/a.test.mjs',
      exitCode: 1,
      failedCount: 1,
      totalCount: 20,
      passedCount: 19
    }, { now: baseNow + 1000 });

    const narrowFilter = detectRedToGreenEvidence(workspaceRoot, dataDir, {
      now: baseNow + 3000,
      currentPass: {
        at: baseNow + 2500,
        command: 'node --test --test-name-pattern "smoke" test/a.test.mjs',
        tests: { total: 1, passed: 1, failed: 0, skipped: 0, cancelled: 0, pending: 0, ok: true }
      }
    });
    assert.equal(narrowFilter.detected, false);
    assert.equal(narrowFilter.narrowScreen, true);

    const droppedCases = detectRedToGreenEvidence(workspaceRoot, dataDir, {
      now: baseNow + 3000,
      currentPass: {
        at: baseNow + 2600,
        command: 'node --test test/a.test.mjs',
        tests: { total: 4, passed: 4, failed: 0, skipped: 0, cancelled: 0, pending: 0, ok: true }
      }
    });
    assert.equal(droppedCases.detected, false);
    assert.equal(droppedCases.narrowScreen, true);
  }

  // 场景 E：反向复挂（Red -> Green -> Red）不得误报当前有效 Red->Green
  {
    const { workspaceRoot, dataDir } = makeTempEnv(t, 'tg-r2g-regressed-');
    initSimpleRepo(workspaceRoot);
    recordTestFailureObservation(workspaceRoot, dataDir, {
      at: baseNow + 1000,
      conversationId: 'c5',
      command: 'npm test',
      exitCode: 1,
      failedCount: 1,
      totalCount: 10
    }, { now: baseNow + 1000 });
    const pending = recordPendingTestRun(workspaceRoot, dataDir, {
      callId: 'p5',
      conversationId: 'c5',
      command: 'npm test',
      tier: 'full',
      scope: 'full'
    }, { now: baseNow + 2000 });
    sealTestReceipt(workspaceRoot, dataDir, pending.id, {
      exitCode: 0,
      skipped: false,
      outputText: '[TianGong test] 合计 10 条，通过 10，失败 0，取消 0，跳过 0，待办 0'
    }, { now: baseNow + 3000 });
    recordTestFailureObservation(workspaceRoot, dataDir, {
      at: baseNow + 4000,
      conversationId: 'c5',
      command: 'npm test',
      exitCode: 1,
      failedCount: 2,
      totalCount: 10
    }, { now: baseNow + 4000 });

    const r2g = detectRedToGreenEvidence(workspaceRoot, dataDir, { now: baseNow + 5000 });
    assert.equal(r2g.detected, false);
  }
});

test('4) test-craft-guard 钩子链路：PostToolUse 观测与 transcript 惰性封存双路径落盘失败并确认 Red->Green', (t) => {
  const { workspaceRoot, dataDir, appDataDir } = makeTempEnv(t, 'tg-guard-r2g-');
  initSimpleRepo(workspaceRoot);
  const settings = sanitizeSettings({});
  const baseNow = Date.now() - 40_000;

  // 路径 A：observeTestCommandPostToolUse 捕获失败并随后确认 Red->Green
  const failRes = observeTestCommandPostToolUse(
    { conversationId: 'conv-post', workspaceRoot, toolCall: { id: 'call-fail-1' } },
    'run_command',
    { CommandLine: 'node --test test/a.test.mjs' },
    {
      exitCode: 1,
      content: 'Command exited with code 1.\nAssertionError: expected 2 to equal 1\n[TianGong test] 合计 8 条，通过 7，失败 1，取消 0，跳过 0，待办 0'
    },
    { dataDir, appDataDir, settings, now: baseNow + 1000 }
  );
  assert.equal(failRes.observed, true);
  assert.equal(failRes.recordedObservations.length, 1);
  assert.equal(failRes.recordedObservations[0].failedCount, 1);
  assert.equal(failRes.recordedObservations[0].totalCount, 8);
  assert.equal(readTestFailureObservations(workspaceRoot, dataDir, { now: baseNow + 1500 }).length, 1);

  const passRes = observeTestCommandPostToolUse(
    { conversationId: 'conv-post', workspaceRoot, toolCall: { id: 'call-pass-1' } },
    'run_command',
    { CommandLine: 'node --test test/a.test.mjs' },
    {
      exitCode: 0,
      content: 'Command exited with code 0.\n[TianGong test] 合计 8 条，通过 8，失败 0，取消 0，跳过 0，待办 0'
    },
    { dataDir, appDataDir, settings, now: baseNow + 3000 }
  );
  assert.equal(passRes.observed, true);
  assert.equal(passRes.recordedObservations.length, 0);
  assert.equal(passRes.redToGreen?.detected, true);
  assert.equal(passRes.redToGreen?.narrowScreen, false);

  // 路径 B：AG 原生 PreToolUse 登记 pendingRun + sealWorkspaceTestReceipts 扫描失败落盘 + 再次通过封存并形成 Red->Green
  const envB = makeTempEnv(t, 'tg-guard-seal-r2g-');
  initSimpleRepo(envB.workspaceRoot);
  const convId = 'conv-seal-r2g';
  const pre1 = evaluateTestCommandPreToolUse(
    { conversationId: convId, workspaceRoot: envB.workspaceRoot, lastUserInput: '跑单测', toolCall: { id: 'tc-t0-fail' } },
    'run_command',
    { CommandLine: 'node --test test/a.test.mjs' },
    { dataDir: envB.dataDir, appDataDir: envB.appDataDir, settings, now: baseNow + 5000 }
  );
  assert.equal(pre1, null);
  assert.equal(readWorkspaceTestLedger(envB.workspaceRoot, envB.dataDir).pendingRuns.length, 1);

  const tPath1 = writeTranscript(envB.appDataDir, convId, [
    {
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(baseNow + 5000).toISOString(),
      tool_calls: [{ id: 'tc-t0-fail', name: 'run_command', args: { CommandLine: 'node --test test/a.test.mjs' } }]
    },
    {
      step_index: 2,
      type: 'TOOL_RESULT',
      tool_call_id: 'tc-t0-fail',
      created_at: new Date(baseNow + 6000).toISOString(),
      content: 'Command exited with code 1.\n[TianGong test] 合计 6 条，通过 5，失败 1，取消 0，跳过 0，待办 0'
    }
  ]);
  const seal1 = sealWorkspaceTestReceipts(
    { conversationId: convId, workspaceRoot: envB.workspaceRoot, transcriptPath: tPath1 },
    { dataDir: envB.dataDir, appDataDir: envB.appDataDir, settings, now: baseNow + 7000 }
  );
  assert.equal(seal1.sealedCount, 0);
  assert.equal(seal1.failedObservedCount, 1);
  assert.equal(readLatestTestFailureObservation(envB.workspaceRoot, envB.dataDir, { now: baseNow + 7500 })?.failedCount, 1);

  // 修复后再次执行同命令并通过
  const pre2 = evaluateTestCommandPreToolUse(
    { conversationId: convId, workspaceRoot: envB.workspaceRoot, lastUserInput: '再跑单测', toolCall: { id: 'tc-t0-pass' } },
    'run_command',
    { CommandLine: 'node --test test/a.test.mjs' },
    { dataDir: envB.dataDir, appDataDir: envB.appDataDir, settings, now: baseNow + 8000 }
  );
  assert.equal(pre2, null);
  const tPath2 = writeTranscript(envB.appDataDir, convId, [
    {
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      created_at: new Date(baseNow + 8000).toISOString(),
      tool_calls: [{ id: 'tc-t0-pass', name: 'run_command', args: { CommandLine: 'node --test test/a.test.mjs' } }]
    },
    {
      step_index: 4,
      type: 'TOOL_RESULT',
      tool_call_id: 'tc-t0-pass',
      created_at: new Date(baseNow + 9000).toISOString(),
      content: 'Command exited with code 0.\n[TianGong test] 合计 6 条，通过 6，失败 0，取消 0，跳过 0，待办 0'
    }
  ]);
  const seal2 = sealWorkspaceTestReceipts(
    { conversationId: convId, workspaceRoot: envB.workspaceRoot, transcriptPath: tPath2 },
    { dataDir: envB.dataDir, appDataDir: envB.appDataDir, settings, now: baseNow + 10_000 }
  );
  assert.equal(seal2.sealedCount, 1);
  assert.equal(seal2.redToGreen?.detected, true);
  assert.equal(seal2.redToGreen?.failedCount, 1);
});

test('5) CodeGraph 分片耦合 DI：规则 1 补漏报、规则 2 消误报、规则 3 全条件安全回退', (t) => {
  const { workspaceRoot } = makeTempEnv(t, 'tg-cg-di-');
  const writeSrc = (rel, content) => {
    const abs = join(workspaceRoot, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  };
  writeSrc('src/core/order-math.mjs', 'export const calc = (x) => x * 2;\n');
  writeSrc('src/shared/utils.mjs', 'export const fmt = (s) => String(s);\n');
  writeSrc('src/modA/consumer.mjs', 'import { fmt } from "../shared/utils.mjs";\nexport const a = () => fmt(1);\n');
  writeSrc('src/modB/invoice.mjs', 'import { calc } from "../core/order-math.mjs";\nexport const b = () => calc(2);\n');
  // 注释中含单词 utils，用于验证无 depGraph 时原正则会误废，而 fresh depGraph 可精准豁免
  writeSrc('src/modC/report.mjs', '// unrelated report module (not importing utils)\nexport const c = () => 3;\n');

  const shards = [
    { id: 'shard-a', files: ['src/modA/consumer.mjs'] },
    { id: 'shard-b', files: ['src/modB/invoice.mjs'] },
    { id: 'shard-c', files: ['src/modC/report.mjs'] }
  ];

  // (a) 规则 1：普通文件名 src/core/order-math.mjs（含 Windows 反斜杠与混合大小写）改动，无 depGraph 漏报，有 depGraph 准确捕获 shard-b
  const noGraphNormal = analyzeShardCoupling(shards, ['src/core/order-math.mjs'], {
    workspaceRoot,
    onlyRegexHighFanout: true
  });
  assert.equal(noGraphNormal.coupledIds.size, 0);
  assert.equal(noGraphNormal.couplingSource, 'regex_fallback');

  const depGraphNormal = {
    available: true,
    reason: 'ok',
    dbPath: '',
    reverseDepsByFile: {
      'src\\Core\\Order-Math.mjs': ['src\\ModB\\Invoice.mjs']
    },
    indexedFiles: ['src/core/order-math.mjs', 'src/modA/consumer.mjs', 'src/modB/invoice.mjs', 'src/modC/report.mjs'],
    freshFiles: ['src/core/order-math.mjs', 'src/modA/consumer.mjs', 'src/modB/invoice.mjs', 'src/modC/report.mjs'],
    staleFiles: [],
    truncated: false
  };
  const withGraphNormal = analyzeShardCoupling(shards, ['src/core/order-math.mjs'], {
    workspaceRoot,
    depGraph: depGraphNormal,
    onlyRegexHighFanout: true
  });
  assert.equal(withGraphNormal.coupledIds.has('shard-b'), true, 'CodeGraph 反向依赖必须补齐普通文件名的漏报');
  assert.equal(withGraphNormal.coupledIds.has('shard-c'), false);
  assert.equal(withGraphNormal.couplingSource, 'codegraph');
  assert.deepEqual(withGraphNormal.coupledReasons['shard-b'], ['codegraph']);
  assert.deepEqual(withGraphNormal.codegraphImpactedFiles, ['src/modB/invoice.mjs']);

  // (b) 规则 2：正则命中文件 src/shared/utils.mjs 改动时，无 depGraph 误废 shard-c，fresh depGraph 精准豁免 shard-c
  const noGraphUtils = analyzeShardCoupling(shards, ['src/shared/utils.mjs'], {
    workspaceRoot,
    onlyRegexHighFanout: true
  });
  assert.equal(noGraphUtils.coupledIds.has('shard-a'), true);
  assert.equal(noGraphUtils.coupledIds.has('shard-c'), true, '无 depGraph 时注释含 utils 触发保守文本扫描');
  assert.equal(noGraphUtils.couplingSource, 'regex_fallback');

  const freshGraphUtils = {
    available: true,
    reason: 'ok',
    dbPath: '',
    reverseDepsByFile: {
      'src/shared/utils.mjs': ['src/modA/consumer.mjs']
    },
    indexedFiles: ['src/shared/utils.mjs', 'src/modA/consumer.mjs', 'src/modB/invoice.mjs', 'src/modC/report.mjs'],
    freshFiles: ['src/shared/utils.mjs', 'src/modA/consumer.mjs', 'src/modB/invoice.mjs', 'src/modC/report.mjs'],
    staleFiles: [],
    truncated: false
  };
  const withGraphUtils = analyzeShardCoupling(shards, ['src/shared/utils.mjs'], {
    workspaceRoot,
    depGraph: freshGraphUtils,
    onlyRegexHighFanout: true
  });
  assert.equal(withGraphUtils.coupledIds.has('shard-a'), true, '真实反向依赖分片 shard-a 必须失效');
  assert.equal(withGraphUtils.coupledIds.has('shard-c'), false, '无反向依赖且全 fresh 的 shard-c 不应被误废');
  assert.equal(withGraphUtils.couplingSource, 'codegraph');
  assert.deepEqual(withGraphUtils.codegraphExemptedFiles, ['src/shared/utils.mjs']);
  assert.equal(findCoupledShards(shards, ['src/shared/utils.mjs'], { workspaceRoot, depGraph: freshGraphUtils }).has('shard-c'), false);

  // (c) 规则 3：以下 5 种不安全条件必须严格回退原正则/清单策略，绝不放漏
  // c1) truncated: true -> 回退正则，shard-c 再次被保守联动
  const truncRes = analyzeShardCoupling(shards, ['src/shared/utils.mjs'], {
    workspaceRoot,
    depGraph: { ...freshGraphUtils, truncated: true },
    onlyRegexHighFanout: true
  });
  assert.equal(truncRes.coupledIds.has('shard-c'), true, 'truncated: true 严禁豁免正则误废');
  assert.equal(truncRes.couplingSource, 'regex_fallback');

  // c2) 改动文件在 staleFiles -> 回退正则
  const staleChangedRes = analyzeShardCoupling(shards, ['src/shared/utils.mjs'], {
    workspaceRoot,
    depGraph: {
      ...freshGraphUtils,
      freshFiles: ['src/modA/consumer.mjs', 'src/modB/invoice.mjs', 'src/modC/report.mjs'],
      staleFiles: ['src/shared/utils.mjs']
    },
    onlyRegexHighFanout: true
  });
  assert.equal(staleChangedRes.coupledIds.has('shard-c'), true, '改动文件 stale 时必须回退正则');
  assert.equal(staleChangedRes.couplingSource, 'regex_fallback');

  // c3) 目标分片含未索引（不在 freshFiles）文件 -> 回退正则
  const unindexedTargetRes = analyzeShardCoupling(shards, ['src/shared/utils.mjs'], {
    workspaceRoot,
    depGraph: {
      ...freshGraphUtils,
      freshFiles: ['src/shared/utils.mjs', 'src/modA/consumer.mjs', 'src/modB/invoice.mjs']
    },
    onlyRegexHighFanout: true
  });
  assert.equal(unindexedTargetRes.coupledIds.has('shard-c'), true, '目标分片存在未索引文件时必须回退正则');
  assert.equal(unindexedTargetRes.couplingSource, 'regex_fallback');

  // c4) depGraph.available === false 或畸形对象 -> 安全 Fail-Open 回退
  const badGraphRes = analyzeShardCoupling(shards, ['src/shared/utils.mjs'], {
    workspaceRoot,
    depGraph: { available: false, reverseDepsByFile: null },
    onlyRegexHighFanout: true
  });
  assert.equal(badGraphRes.coupledIds.has('shard-c'), true);
  assert.equal(badGraphRes.couplingSource, 'regex_fallback');

  // c5) 清单/配置/锁文件（package.json / tsconfig.json / pnpm-lock.yaml / package-lock.json / vite.config.ts）绝不豁免
  for (const manifestFile of ['package.json', 'tsconfig.json', 'pnpm-lock.yaml', 'package-lock.json', 'vite.config.ts']) {
    assert.equal(isManifestOrGlobalConfigFile(manifestFile), true);
    const manRes = analyzeShardCoupling(shards, [manifestFile], {
      workspaceRoot,
      depGraph: {
        available: true,
        truncated: false,
        reverseDepsByFile: { [manifestFile]: [] },
        indexedFiles: [manifestFile, 'src/modA/consumer.mjs', 'src/modB/invoice.mjs', 'src/modC/report.mjs'],
        freshFiles: [manifestFile, 'src/modA/consumer.mjs', 'src/modB/invoice.mjs', 'src/modC/report.mjs'],
        staleFiles: []
      },
      onlyRegexHighFanout: true
    });
    assert.equal(manRes.coupledIds.size, shards.length, `${manifestFile} 变动必须保守失效全部分片`);
    assert.equal(manRes.couplingSource, 'regex_fallback');
  }
});

test('6) blueprint-evidence 全链路：parseReviewVerdict 结构化观测、协议违规检测、depGraph 透传与返修停滞联动', (t) => {
  const f = createReviewBlueprintFixture(t, { strategy: 'single', tier: 'L1' });
  const coreMath = 'src/core/order-math.mjs';
  const utilsFile = 'src/shared/utils.mjs';
  const modB = 'src/modB/invoice.mjs';
  const modC = 'src/modC/report.mjs';

  f.write('eng', coreMath, 'export const calc = (x) => x + 1;\n');
  f.write('eng', utilsFile, 'export const fmt = (x) => String(x);\n');
  f.write('eng', modB, 'import { calc } from "../core/order-math.mjs";\nexport const inv = () => calc(1);\n');
  f.write('eng', modC, '// note mentions utils word only\nexport const rep = () => 1;\n');
  f.advance('in_review');

  const d0 = f.current().runtime.sliceEvidence.S1.outputDigest;

  // 1) buildReviewObservationFromReceipt 覆盖 clean pass / FAIL C/M/m / 协议违规（短正文、伪 PASS、畸形头、空壳 FAIL）
  const obsClean = buildReviewObservationFromReceipt(
    { at: 100, report: `TG-REVIEW ${d0} PASS 0/0/0\n所有文件已完整读回并确认无任何缺陷。` },
    { expectedDigestId: d0, reviewerIdentity: 'a'.repeat(64), reviewerName: 'rev-1' }
  );
  assert.equal(obsClean.status, 'pass');
  assert.equal(obsClean.isCleanPass, true);
  assert.equal(obsClean.protocolViolation, false);

  const obsFail = buildReviewObservationFromReceipt(
    { at: 200, report: `TG-REVIEW ${d0} FAIL 1/2/3\n发现严重越权与边界缺陷，详见清单。` },
    { expectedDigestId: d0, reviewerIdentity: 'b'.repeat(64), reviewerName: 'rev-2', touchedFiles: [coreMath] }
  );
  assert.equal(obsFail.status, 'fail');
  assert.equal(obsFail.critical, 1);
  assert.equal(obsFail.major, 2);
  assert.equal(obsFail.minor, 3);
  assert.equal(obsFail.countsKnown, true);
  assert.equal(obsFail.protocolViolation, false);
  assert.match(obsFail.touchedFilesDigest, /^[a-f0-9]{64}$/);

  const obsShortPass = buildReviewObservationFromReceipt(
    { at: 210, report: `TG-REVIEW ${d0} PASS 0/0/0\n太短` },
    { expectedDigestId: d0 }
  );
  assert.equal(obsShortPass.status, 'invalid');
  assert.equal(obsShortPass.protocolViolation, true);

  const obsMalformed = buildReviewObservationFromReceipt(
    { at: 220, report: `TG-REVIEW ${d0} GIBBERISH` },
    { expectedDigestId: d0 }
  );
  assert.equal(obsMalformed.status, 'invalid');
  assert.equal(obsMalformed.protocolViolation, true);

  const obsEmptyFail = buildReviewObservationFromReceipt(
    { at: 230, report: `TG-REVIEW ${d0} FAIL` },
    { expectedDigestId: d0 }
  );
  assert.equal(obsEmptyFail.status, 'fail');
  assert.equal(obsEmptyFail.countsKnown, false);
  assert.equal(obsEmptyFail.protocolViolation, true);

  // selectLatestReviewObservation 在并发正交场景优先锁定非通过观测（不被晚到 PASS 掩盖）
  const picked = selectLatestReviewObservation([
    { ...obsFail, at: 200 },
    { ...obsClean, at: 250 }
  ]);
  assert.equal(picked.status, 'fail');
  assert.equal(picked.critical, 1);

  // 2) 在真实蓝图夹具上验证：先让 rev-pass 过 modB+modC，rev-fail 报 coreMath+utils FAIL 1/2/0
  f.postVerdict('rev-pass-0', [modB, modC], `TG-REVIEW ${d0} PASS 0/0/0\n已完整核验 modB 与 modC，确认无阻断缺陷。`);
  f.postVerdict('rev-fail-0', [coreMath, utilsFile], `TG-REVIEW ${d0} FAIL 1/2/0\n核验发现 order-math 与 utils 存在 1 个 Critical 与 2 个 Major 缺陷。`);

  const bp0 = f.current();
  const slice0 = bp0.phases[0].stages.build.waves[0].slices[0];
  const obsRes0 = collectSliceReviewObservations(bp0, bp0.phases[0], slice0, f.opts());
  assert.equal(obsRes0.ok, true);
  assert.equal(obsRes0.unavailable, false);
  assert.equal(obsRes0.reviewObservations.length, 2);
  assert.equal(obsRes0.latestReviewObservation?.status, 'fail');
  assert.equal(obsRes0.latestReviewObservation?.critical, 1);
  assert.equal(obsRes0.latestReviewObservation?.major, 2);

  // preflight / accept 失败返回同样透出 latestReviewObservation
  const preFail = checkSliceDelivery(bp0, bp0.phases[0], slice0, 'preflight', f.opts());
  assert.equal(preFail.ok, false);
  assert.equal(preFail.latestReviewObservation?.status, 'fail');
  assert.equal(preFail.latestReviewObservation?.critical, 1);
  assert.equal(preFail.latestReviewObservation?.major, 2);

  // 3) 授修后仅修改普通文件名 coreMath 与正则文件 utilsFile -> 验证 readIncrementalReview 与 checkSliceDelivery 透传 depGraph
  const g1 = grantSliceRepair({ ...f.opts(), sliceId: 'S1', memberName: 'fix-1', reason: '修复 order-math 与 utils', model: roles.l1Core });
  assert.ok(g1.ok, g1.message);
  f.write('fix-1', coreMath, 'export const calc = (x) => x + 2;\n', roles.l1Core);
  f.write('fix-1', utilsFile, 'export const fmt = (x) => String(x).trim();\n', roles.l1Core);
  f.advance('in_review');

  const bp1 = f.current();
  const slice1 = bp1.phases[0].stages.build.waves[0].slices[0];

  // 无 depGraph：utilsFile 触发正则扫到 modC 注释里的 utils 导致 modC 误废，同时漏掉普通文件名 coreMath -> modB 的反向依赖！
  const incWithoutGraph = readIncrementalReview(bp1, f.opts());
  assert.equal(incWithoutGraph.items[0].mode, 'incremental');
  assert.ok(incWithoutGraph.items[0].reusable.includes(modB), '无 depGraph 时漏报 coreMath -> modB 依赖');
  assert.ok(incWithoutGraph.items[0].required.includes(modC), '无 depGraph 时 utils 正则误废了 modC');

  // 注入 fresh depGraph：准确补齐 coreMath -> modB 漏报（modB 移入 required），并豁免 utils -> modC 误报（modC 保留 reusable）！
  const injectedGraph = {
    available: true,
    reason: 'ok',
    dbPath: '',
    reverseDepsByFile: {
      [coreMath]: [modB],
      [utilsFile]: []
    },
    indexedFiles: [coreMath, utilsFile, modB, modC],
    freshFiles: [coreMath, utilsFile, modB, modC],
    staleFiles: [],
    truncated: false
  };
  const incWithGraph = readIncrementalReview(bp1, { ...f.opts(), depGraph: injectedGraph });
  assert.equal(incWithGraph.items[0].mode, 'incremental');
  assert.equal(incWithGraph.items[0].couplingSource, 'codegraph');
  assert.ok(incWithGraph.items[0].required.includes(modB), '有 depGraph 时 modB 必须因 coreMath 反向依赖进入 required');
  assert.deepEqual(incWithGraph.items[0].reusable, [modC], '有 depGraph 时无依赖且 fresh 的 modC 必须保留 reusable');
  assert.deepEqual(incWithGraph.items[0].codegraphImpactedFiles, [modB]);

  const preWithGraph = checkSliceDelivery(bp1, bp1.phases[0], slice1, 'preflight', { ...f.opts(), depGraph: injectedGraph });
  assert.equal(preWithGraph.review.couplingSource, 'codegraph');
  assert.ok(preWithGraph.review.required.includes(modB));
  assert.deepEqual(preWithGraph.review.reusable, [modC]);

  // 4) 第二轮审查仍未收敛（协议违规 / 相同严重度）-> 与 repair-convergence evaluateRepairStall 贯通
  const d1 = bp1.runtime.sliceEvidence.S1.outputDigest;
  f.postVerdict('rev-bad-1', [coreMath, utilsFile, modB], `TG-REVIEW ${d1} PASS 0/0/0\n太短`);
  const obsRes1 = collectSliceReviewObservations(bp1, bp1.phases[0], slice1, f.opts());
  assert.equal(obsRes1.latestReviewObservation?.status, 'invalid');
  assert.equal(obsRes1.latestReviewObservation?.protocolViolation, true);

  const stallProtocol = evaluateRepairStall([
    normalizeRepairObservation({ repairKind: 'review', verdict: obsRes1.latestReviewObservation, at: 1000 }),
    normalizeRepairObservation({ repairKind: 'review', verdict: obsRes1.latestReviewObservation, at: 2000 })
  ], { repairKind: 'review' });
  assert.equal(stallProtocol.stalled, true);
  assert.equal(stallProtocol.reasonCode, 'review_not_converging');

  // 5) 验证核心函数导出完整
  assert.equal(typeof evaluateSliceEvidence, 'function');
  assert.equal(typeof evaluateBlueprintEvidence, 'function');
  assert.equal(typeof buildInReviewLedgerPlan, 'function');
  assert.equal(typeof compareReview, 'function');
});

test('7) fast_run_checks 批量工具 PostToolUse 失败观测与 Red->Green 检测', (t) => {
  const { workspaceRoot, dataDir, appDataDir } = makeTempEnv(t, 'tg-batch-obs-');
  initSimpleRepo(workspaceRoot);
  const settings = sanitizeSettings({});
  const baseNow = Date.now() - 20_000;

  const failBatch = observeTestCommandPostToolUse(
    { conversationId: 'conv-batch-obs', workspaceRoot, toolCall: { id: 'batch-1' } },
    'mcp_agy-fast_fast_run_checks',
    { commands: [{ name: 'unit', command: 'node --test test/a.test.mjs' }] },
    {
      content: [
        'Checks: 0/1 passed (wall: 500ms)',
        '## [FAIL] unit (exit 1, 500ms)',
        '$ node --test test/a.test.mjs',
        '[TianGong test] 合计 4 条，通过 3，失败 1，取消 0，跳过 0，待办 0'
      ].join('\n')
    },
    { dataDir, appDataDir, settings, now: baseNow + 1000 }
  );
  assert.equal(failBatch.observed, true);
  assert.equal(failBatch.recordedObservations.length, 1);
  assert.equal(failBatch.recordedObservations[0].failedCount, 1);

  const passBatch = observeTestCommandPostToolUse(
    { conversationId: 'conv-batch-obs', workspaceRoot, toolCall: { id: 'batch-2' } },
    'mcp_agy-fast_fast_run_checks',
    { commands: [{ name: 'unit', command: 'node --test test/a.test.mjs' }] },
    {
      content: [
        'Checks: 1/1 passed (wall: 400ms)',
        '## [PASS] unit (400ms)',
        '$ node --test test/a.test.mjs',
        '[TianGong test] 合计 4 条，通过 4，失败 0，取消 0，跳过 0，待办 0'
      ].join('\n')
    },
    { dataDir, appDataDir, settings, now: baseNow + 3000 }
  );
  assert.equal(passBatch.observed, true);
  assert.equal(passBatch.redToGreen?.detected, true);
  assert.equal(passBatch.redToGreen?.narrowScreen, false);
});

test('8) compareReview 与 evaluateBlueprintEvidence 透传 depGraph：补齐跨文件漏报并透出结构化 FAIL 观测', (t) => {
  const { workspaceRoot } = makeTempEnv(t, 'tg-cmp-di-');
  const hashOf = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
  const fA = 'src/core/order-math.mjs';
  const fB = 'src/modB/invoice.mjs';
  const fC = 'src/modC/report.mjs';
  const vA1 = '1'.repeat(64);
  const vA2 = '2'.repeat(64);
  const vB1 = '3'.repeat(64);
  const vC1 = '4'.repeat(64);
  const dPrev = 'a'.repeat(64);
  const dCur = 'b'.repeat(64);
  const ctxHash = 'c'.repeat(64);
  const authorId = 'd'.repeat(64);
  const revId = 'e'.repeat(64);
  const bp = { id: 'bp-cmp' };
  const slice = { id: 'S1', verifyCmd: 'npm test' };
  const receiptRef = hashOf([bp.id, slice.id, dPrev, [authorId], [revId], slice.verifyCmd]);

  const previous = {
    checkpoint: { digest: dPrev, at: 1000, repairs: 0 },
    acceptedAt: 2000,
    receiptRef,
    context: ctxHash,
    authors: [authorId],
    reviewers: [revId],
    files: { [hashOf(fA)]: vA1, [hashOf(fB)]: vB1, [hashOf(fC)]: vC1 }
  };
  const candidate = {
    context: ctxHash,
    files: { [hashOf(fA)]: vA2, [hashOf(fB)]: vB1, [hashOf(fC)]: vC1 }
  };
  const checkpoint = { digest: dCur, at: 3000, repairs: 1 };
  const snapshot = { scopedFiles: [fA, fB, fC] };

  const withoutGraph = compareReview(candidate, previous, checkpoint, snapshot, bp, slice);
  assert.deepEqual(withoutGraph.required, [fA]);
  assert.deepEqual(withoutGraph.reusable.sort(), [fB, fC].sort());

  const depGraph = {
    available: true,
    truncated: false,
    reverseDepsByFile: { [fA]: [fB] },
    indexedFiles: [fA, fB, fC],
    freshFiles: [fA, fB, fC],
    staleFiles: []
  };
  const withGraph = compareReview(candidate, previous, checkpoint, snapshot, bp, slice, { workspaceRoot, depGraph });
  assert.equal(withGraph.couplingSource, 'codegraph');
  assert.deepEqual(withGraph.required.sort(), [fA, fB].sort(), 'compareReview 注入 depGraph 后必须将依赖改动文件的 fB 移入 required');
  assert.deepEqual(withGraph.reusable, [fC]);
  assert.deepEqual(withGraph.codegraphImpactedFiles, [fB]);

  // 验证 evaluateBlueprintEvidence 在 preReviewedFileKeys + depGraph 下剔除受波及已审文件，并透出 FAIL 观测
  const rootId = 'root-ev';
  const rootHash = hashOf(rootId);
  const phaseDigest = 'f'.repeat(64);
  const phase = {
    id: 'P1',
    stages: {
      freeze: { sharedFiles: [] },
      build: {
        waves: [{
          id: 'W1',
          slices: [{
            id: 'S1',
            owner: 'eng',
            tier: 'L1',
            writeScopes: ['src/**'],
            verifyCmd: 'npm test'
          }]
        }]
      },
      review: { strategy: 'single', requireCleanFinalAudit: false },
      verify: { mode: 'live', visualCheck: false },
      land: { regressionCmd: 'npm test' }
    }
  };
  const members = [
    { id: rootHash, name: 'root', parent: '', idle: true, models: [roles.l1Core], receipts: [] },
    {
      id: authorId,
      name: 'eng',
      parent: rootId,
      idle: true,
      models: [roles.l1Core],
      receipts: [
        { name: 'write_file', path: fA, passed: true, at: 1500 },
        { name: 'write_file', path: fB, passed: true, at: 1500 }
      ]
    },
    {
      id: revId,
      name: 'reviewer-1',
      parent: rootId,
      idle: true,
      first: 2500,
      models: [roles.codeReviewer],
      tools: ['read_file', 'post_message'],
      receipts: [
        { name: 'read_file', path: fA, passed: true, at: 2600, fullRead: true },
        { name: 'post_message', passed: true, at: 2700, report: `TG-REVIEW ${phaseDigest} FAIL 0/2/1\n发现 2 个 Major 与 1 个 Minor 缺陷需要修复。` }
      ]
    }
  ];
  const phaseEval = evaluateBlueprintEvidence({
    phase,
    members,
    root: rootId,
    roles,
    snapshot: { ok: true, digest: phaseDigest, files: [fA, fB], deletedFiles: [], frozenAt: 1000, lineCount: 20, fileBytes: {}, lineCounts: {} },
    checkpoint: { digest: phaseDigest, at: 2000, repairs: 0 },
    stage: 'review',
    match: matchPathToScopes,
    workspaceRoot,
    preReviewedFileKeys: new Set([fB.toLowerCase()]),
    depGraph,
    now: 4000
  });
  assert.equal(phaseEval.ok, false);
  assert.equal(phaseEval.couplingSource, 'codegraph');
  assert.deepEqual(phaseEval.codegraphImpactedFiles, [fB]);
  assert.equal(phaseEval.latestReviewObservation?.status, 'fail');
  assert.equal(phaseEval.latestReviewObservation?.major, 2);
  assert.equal(phaseEval.latestReviewObservation?.minor, 1);

  // 回归：evaluateSliceEvidence 在 reviewPlan === null 且 depGraph 含当前目标陈旧文件时须报 regex_fallback，仅含无关陈旧文件时保持 codegraph
  const staleSliceEval = evaluateSliceEvidence({
    phase,
    slice: phase.stages.build.waves[0].slices[0],
    members,
    root: rootId,
    roles,
    snapshot: { ok: true, scopedDigest: phaseDigest, scopedFiles: [fA], files: [fA], deletedFiles: [], frozenAt: 1000, lineCount: 10, fileBytes: {}, lineCounts: {} },
    checkpoint: { digest: phaseDigest, at: 2000, repairs: 0 },
    stage: 'preflight',
    match: matchPathToScopes,
    workspaceRoot,
    reviewPlan: null,
    depGraph: { available: true, truncated: false, staleFiles: [fA], reverseDepsByFile: {}, indexedFiles: [fA] },
    now: 4000
  });
  assert.equal(staleSliceEval.couplingSource, 'regex_fallback', 'reviewPlan=null 且目标文件陈旧时必须降级报 regex_fallback');

  const unrelatedStaleSliceEval = evaluateSliceEvidence({
    phase,
    slice: phase.stages.build.waves[0].slices[0],
    members,
    root: rootId,
    roles,
    snapshot: { ok: true, scopedDigest: phaseDigest, scopedFiles: [fA], files: [fA], deletedFiles: [], frozenAt: 1000, lineCount: 10, fileBytes: {}, lineCounts: {} },
    checkpoint: { digest: phaseDigest, at: 2000, repairs: 0 },
    stage: 'preflight',
    match: matchPathToScopes,
    workspaceRoot,
    reviewPlan: null,
    depGraph: { available: true, truncated: false, staleFiles: ['src/unrelated.mjs'], reverseDepsByFile: {}, indexedFiles: [fA, 'src/unrelated.mjs'] },
    now: 4000
  });
  assert.equal(unrelatedStaleSliceEval.couplingSource, 'codegraph', '仅无关文件陈旧时不误降级 codegraph');
});

test('10) fast_run_checks 未启动的 [SKIP] 子项不得被误记为失败测试观测', (t) => {
  const { workspaceRoot, dataDir } = makeTempEnv(t, 'tg-skip-obs-');
  const now = Date.now();
  const skipOutput = [
    'Checks: 1/2 passed (1 not run)',
    '',
    '## [PASS] fast-suite (120ms)',
    '$ node --test test/a.test.mjs',
    '[TianGong test] 合计 2 条，通过 2，失败 0，取消 0，跳过 0，待办 0',
    '',
    '## [SKIP] deferred-suite (not run)',
    '$ node --test test/b.test.mjs',
    'Skipped: shared timeout budget exhausted before start'
  ].join('\n');

  const obsRes = observeTestCommandPostToolUse({
    conversationId: 'conv-skip',
    workspacePaths: [workspaceRoot],
    toolCall: {
      id: 'tc-skip-1',
      name: 'mcp_agy-fast_fast_run_checks',
      args: {
        cwd: workspaceRoot,
        commands: [
          { name: 'fast-suite', command: 'node --test test/a.test.mjs' },
          { name: 'deferred-suite', command: 'node --test test/b.test.mjs' }
        ]
      }
    },
    toolResult: {
      output: skipOutput,
      isError: false
    }
  }, { dataDir, now, settings: sanitizeSettings(DEFAULT_SETTINGS) });

  assert.equal(obsRes.recordedObservations?.length || 0, 0, '[SKIP] 未启动子项不得写入 failureObservations');
  const storedObs = readTestFailureObservations(workspaceRoot, dataDir, { now: now + 1000 });
  assert.equal(storedObs.length, 0, '工作区失败观测账本中不得残留 [SKIP] 伪失败记录');
});
