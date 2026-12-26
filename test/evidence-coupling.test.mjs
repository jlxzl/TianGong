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
import { DEFAULT_SETTINGS, sanitizeSettings } from '../src/core/settings.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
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
  git(workspaceRoot, 'init');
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

test('1) Hook 零 SQLite 闭包铁律与编码合规：目标源码零 node:sqlite 导入、无 BOM、无 emoji', () => {
  const guardedFiles = [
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
  assert.equal(fullFail2.narrowScreen, false);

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
