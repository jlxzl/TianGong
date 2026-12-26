import './helpers/isolate-tiangong-home.mjs';

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { estimateUsageCostUsd } from '../src/core/models.mjs';
import {
  EXIT_CODES,
  bootstrapConfidenceInterval,
  calculateSampleCost,
  checkConditionDrift,
  computeConditionSignature,
  createSeededRng,
  enrichSampleFromConversationDb,
  evaluateAbEffort,
  filterEvaluationSamples,
  formatChineseReport,
  loadSamplesFromFile
} from '../scripts/eval-ab-effort.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'eval-ab-effort.mjs');
const EMOJI_RE = /[\p{Extended_Pictographic}]/u;

function createTempDir(t, prefix = 'tg-eval-ab-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

// 轻量 Protobuf 编码辅助，仅用于构造临时只读会话测试库
function encodeVarint(num) {
  let n = BigInt(num);
  const bytes = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    bytes.push(b);
  } while (n > 0n);
  return Buffer.from(bytes);
}

function pbVarint(fieldNo, value) {
  return Buffer.concat([encodeVarint((fieldNo << 3) | 0), encodeVarint(value)]);
}

function pbBytes(fieldNo, buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return Buffer.concat([encodeVarint((fieldNo << 3) | 2), encodeVarint(data.length), data]);
}

function encodeTimestamp(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = Math.round((ms - sec * 1000) * 1e6);
  return Buffer.concat([pbVarint(1, sec), nanos > 0 ? pbVarint(2, nanos) : Buffer.alloc(0)]);
}

function encodeStepMeta(createdMs, completedMs) {
  return Buffer.concat([
    pbBytes(1, encodeTimestamp(createdMs)),
    pbBytes(8, encodeTimestamp(completedMs))
  ]);
}

function encodeGenMeta({
  modelName,
  inputTokens = 0,
  outputTokens = 0,
  cacheReadTokens = 0,
  thinkingTokens = 0,
  stepIndices = []
}) {
  const usage = Buffer.concat([
    pbVarint(2, inputTokens),
    pbVarint(3, outputTokens),
    pbVarint(5, cacheReadTokens),
    pbVarint(9, thinkingTokens)
  ]);
  const chat = Buffer.concat([
    pbBytes(4, usage),
    pbBytes(21, modelName)
  ]);
  const stepParts = stepIndices.map((idx) => pbVarint(2, idx));
  return Buffer.concat([pbBytes(1, chat), ...stepParts]);
}

function createSampleDb(dbPath, { gens = [], steps = [], forkParentId = '', forkAtStepIndex = -1 } = {}) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);
      CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, data BLOB);
    `);
    const insGen = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
    for (const g of gens) {
      insGen.run(g.idx, encodeGenMeta(g));
    }
    const insStep = db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)');
    for (const s of steps) {
      insStep.run(s.idx, encodeStepMeta(s.createdMs, s.completedMs));
    }
    if (forkParentId) {
      const ref = Buffer.concat([
        pbBytes(1, 'traj-parent'),
        pbVarint(2, forkAtStepIndex),
        pbBytes(6, forkParentId)
      ]);
      db.prepare('INSERT INTO parent_references (idx, data) VALUES (?, ?)').run(0, ref);
    }
  } finally {
    db.close();
  }
}

function baseCondition(overrides = {}) {
  return {
    repoCommit: 'b898f6d',
    taskSetHash: 'tasks-v1',
    model: 'gemini-4-neon-high',
    effort: 'high',
    rulesHash: 'rules-abc',
    promptTemplateHash: 'tpl-v1',
    workspaceMode: 'inherit',
    ...overrides
  };
}

function makeSample(id, taskId, arm, overrides = {}) {
  return {
    id,
    taskId,
    arm,
    model: 'gemini-4-neon-high',
    condition: baseCondition(),
    tokens: { input: 10000, cachedInput: 40000, output: 2000, thinking: 500 },
    readCount: 3,
    toolCalls: 4,
    durationMs: 12000,
    turns: 3,
    passed: true,
    ...overrides
  };
}

test('复用 pricing-store 与 models 定价计算真实美元成本（区分缓存命中/未命中/写入/调价与未知模型）', (t) => {
  const dataDir = createTempDir(t);

  const cachedSample = makeSample('s-cached', 't1', 'A', {
    model: 'Gemini 4 Neon (High)',
    tokens: { input: 10000, cachedInput: 50000, output: 2000, thinking: 500 }
  });
  const uncachedSample = makeSample('s-uncached', 't2', 'B', {
    model: 'gemini-4-neon-high',
    tokens: { input: 60000, cachedInput: 0, output: 2000, thinking: 500 }
  });

  const cachedCost = calculateSampleCost(cachedSample, { dataDir });
  const uncachedCost = calculateSampleCost(uncachedSample, { dataDir });
  const expectedCached = estimateUsageCostUsd({
    inputTokens: 10000,
    cacheReadTokens: 50000,
    outputTokens: 2000,
    model: 'gemini-4-neon-high'
  });

  assert.equal(cachedCost.unpriced, false);
  assert.equal(cachedCost.costUsd, expectedCached.totalUsd);
  assert.ok(uncachedCost.costUsd > cachedCost.costUsd * 2.5, '非缓存输入成本应显著高于缓存命中成本');
  assert.equal(cachedCost.breakdown.inputUsd, 0.03);
  assert.equal(cachedCost.breakdown.cacheReadUsd, 0.0075);
  assert.equal(cachedCost.breakdown.outputUsd, 0.03);

  // 缓存写入拆账（按模型 input 单价计费并单独记录 cacheWriteUsd）
  const writeCost = calculateSampleCost(makeSample('s-cw', 't3', 'A', {
    tokens: { input: 10000, cachedInput: 20000, cacheWrite: 5000, output: 1000, thinking: 200 }
  }), { dataDir });
  assert.equal(writeCost.breakdown.inputUsd, 0.03);
  assert.equal(writeCost.breakdown.cacheWriteUsd, 0.015);
  assert.equal(writeCost.breakdown.cacheReadUsd, 0.003);
  assert.equal(writeCost.breakdown.outputUsd, 0.015);
  assert.equal(writeCost.costUsd, 0.063);

  // 思考 token：outputTokens > 0 时不重复计费；outputTokens === 0 时回退思考 token；显式分离时累加
  const thinkFallback = calculateSampleCost(makeSample('s-th1', 't4', 'A', {
    tokens: { input: 0, cachedInput: 0, output: 0, thinking: 1000 }
  }), { dataDir });
  assert.equal(thinkFallback.breakdown.outputUsd, 0.015);

  const thinkSeparate = calculateSampleCost(makeSample('s-th2', 't5', 'A', {
    tokens: { input: 0, cachedInput: 0, output: 1000, thinking: 1000, outputIncludesThinking: false }
  }), { dataDir });
  assert.equal(thinkSeparate.breakdown.outputUsd, 0.03);

  // 计划调价：gemini-4-carbon 在 2026-12-01 前后单价切换
  const carbonSample = makeSample('s-cb', 't6', 'A', {
    model: 'gemini-4-carbon-high',
    tokens: { input: 100000, cachedInput: 0, output: 0, thinking: 0 }
  });
  const promoCost = calculateSampleCost(carbonSample, { dataDir, date: '2026-11-15', pricingMode: 'promo' });
  const stdCost = calculateSampleCost(carbonSample, { dataDir, date: '2026-12-20', pricingMode: 'promo' });
  assert.equal(promoCost.costUsd, 0.2);
  assert.equal(stdCost.costUsd, 0.4);

  // DB 补齐多轮 _generationUsages 样本在传入显式 --date 覆写时，显式 date 须优先于历史 gen.date
  const enrichedCarbonSample = makeSample('s-cb-db', 't6b', 'A', {
    model: 'gemini-4-carbon-high',
    _generationUsages: [
      { model: 'gemini-4-carbon-high', date: '2026-11-15', inputTokens: 100000, cacheReadTokens: 0, outputTokens: 0, thinkingTokens: 0 }
    ]
  });
  const dbNaturalCost = calculateSampleCost(enrichedCarbonSample, { dataDir, pricingMode: 'promo' });
  const dbOverrideCost = calculateSampleCost(enrichedCarbonSample, { dataDir, date: '2026-12-20', pricingMode: 'promo' });
  assert.equal(dbNaturalCost.costUsd, 0.2, '未传显式 date 时沿用历史 gen.date');
  assert.equal(dbOverrideCost.costUsd, 0.4, '传入显式 date 覆写时必须覆盖历史 gen.date');

  // 自定义本地 pricing-cache.json 覆写费率
  writeFileSync(join(dataDir, 'pricing-cache.json'), JSON.stringify({
    status: 'live',
    checkedAt: '2026-12-25T00:00:00Z',
    checkedAtMs: Date.now(),
    rates: [
      { model: 'gemini-4-neon', input: 10.0, cache: 1.0, output: 50.0, source: 'test-cache', verifiedAt: '2026-12-25' }
    ]
  }), 'utf8');
  const overrideCost = calculateSampleCost(makeSample('s-ov', 't7', 'A', {
    tokens: { input: 100000, cachedInput: 0, output: 0 }
  }), { dataDir });
  assert.equal(overrideCost.costUsd, 1.0);

  // 未知模型严格模式下返回 unpriced: true 且 costUsd 为 null（不静默套用 Neon 费率）
  const unknownCost = calculateSampleCost(makeSample('s-un', 't8', 'A', {
    model: 'completely-unknown-model-999'
  }), { dataDir });
  assert.equal(unknownCost.unpriced, true);
  assert.equal(unknownCost.costUsd, null);
});

test('冻结条件 SHA-256 签名稳定且严格拦截跨组与组内 CONDITION_DRIFT', () => {
  const sig1 = computeConditionSignature({
    repoCommit: 'abc',
    nested: { b: 2, a: 1 },
    rulesHash: 'r1',
    arm: 'A'
  });
  const sig2 = computeConditionSignature({
    rulesHash: 'r1',
    nested: { a: 1, b: 2 },
    repoCommit: 'abc',
    variant: 'treatment'
  });
  assert.equal(sig1.length, 64);
  assert.equal(sig1, sig2, '键序变化及自变量 arm/variant 不应影响冻结条件签名');

  // 跨组漂移
  const drifted = evaluateAbEffort({
    samples: [
      makeSample('a1', 't1', 'A', { condition: baseCondition({ rulesHash: 'r1' }) }),
      makeSample('a2', 't2', 'A', { condition: baseCondition({ rulesHash: 'r1' }) }),
      makeSample('b1', 't1', 'B', { condition: baseCondition({ rulesHash: 'r2' }) }),
      makeSample('b2', 't2', 'B', { condition: baseCondition({ rulesHash: 'r2' }) })
    ]
  });
  assert.equal(drifted.valid, false);
  assert.equal(drifted.conditionDrift, true);
  assert.equal(drifted.rejectionReason, 'CONDITION_DRIFT');
  assert.equal(drifted.metrics, null);
  assert.deepEqual(drifted.conditionDriftDetails.driftFields, ['rulesHash']);

  // 组内漂移与缺失 vs null 差异
  const inArmDrift = checkConditionDrift([
    makeSample('a1', 't1', 'A', { condition: { repoCommit: 'x', extra: null } }),
    makeSample('a2', 't2', 'A', { condition: { repoCommit: 'x' } })
  ]);
  assert.equal(inArmDrift.conditionDrift, true);
  assert.deepEqual(inArmDrift.driftFields, ['extra']);

  // allowDrift 仅用于排障预览，仍保持 valid=false 且醒目标记 conditionDrift=true
  const preview = evaluateAbEffort({
    samples: [
      makeSample('a1', 't1', 'A', { condition: baseCondition({ effort: 'high' }) }),
      makeSample('a2', 't2', 'A', { condition: baseCondition({ effort: 'high' }) }),
      makeSample('b1', 't1', 'B', { condition: baseCondition({ effort: 'low' }) }),
      makeSample('b2', 't2', 'B', { condition: baseCondition({ effort: 'low' }) })
    ]
  }, { allowDrift: true });
  assert.equal(preview.valid, false);
  assert.equal(preview.previewOnly, true);
  assert.equal(preview.allowDriftUsed, true);
  assert.equal(preview.conditionDrift, true);
  assert.equal(preview.rejectionReason, 'CONDITION_DRIFT');
  assert.ok(preview.metrics && preview.metrics.costUsd, 'allowDrift 应输出排障预览指标');
});

test('显式剔除零读取跑飞、中断与缺字段样本并输出 excludedSamples 审计清单', () => {
  const res = filterEvaluationSamples([
    makeSample('ok-1', 't1', 'A', { readCount: 2, passed: false }),
    makeSample('ok-exempt', 't2', 'A', { readCount: 0, exemptZeroRead: true }),
    makeSample('zr-read', 't3', 'A', { readCount: 0 }),
    makeSample('zr-tool', 't4', 'B', { readCount: 2, toolCalls: 0, tokens: { input: 1000, cachedInput: 0, output: 500 } }),
    makeSample('aborted-1', 't5', 'B', { aborted: true }),
    makeSample('cancelled-1', 't6', 'B', { status: 'cancelled' }),
    { id: 'no-metrics', taskId: 't7', arm: 'A' },
    makeSample('neg-metrics', 't8', 'B', { tokens: { input: -5, cachedInput: 0, output: 10 } }),
    'not-an-object'
  ]);

  assert.deepEqual(res.validSamples.map((s) => s.id), ['ok-1', 'ok-exempt']);
  assert.equal(res.excludedSamples.length, 7);
  assert.equal(res.excludedSummary.byReason.zero_read_runaway, 2);
  assert.equal(res.excludedSummary.byReason.aborted, 2);
  assert.equal(res.excludedSummary.byReason.missing_metrics, 1);
  assert.equal(res.excludedSummary.byReason.invalid_metrics, 1);
  assert.equal(res.excludedSummary.byReason.malformed_sample, 1);
});

test('确定性 Bootstrap 95% CI（配对/非配对、同 seed 复现、显著区间与样本不足 Fail-Open）', () => {
  const rng1 = createSeededRng(42);
  const rng2 = createSeededRng(42);
  assert.deepEqual(
    Array.from({ length: 5 }, () => rng1()),
    Array.from({ length: 5 }, () => rng2())
  );

  const paired1 = bootstrapConfidenceInterval([100, 102, 98, 101, 99, 103], [70, 72, 68, 71, 69, 73], {
    paired: true,
    seed: 42,
    iterations: 2000
  });
  const paired2 = bootstrapConfidenceInterval([100, 102, 98, 101, 99, 103], [70, 72, 68, 71, 69, 73], {
    paired: true,
    seed: 42,
    iterations: 2000
  });
  assert.deepEqual(paired1, paired2);
  assert.equal(paired1.mode, 'paired');
  assert.equal(paired1.delta, -30);
  assert.ok(paired1.ci95.low <= paired1.delta && paired1.delta <= paired1.ci95.high);
  assert.equal(paired1.significant, true);
  assert.equal(paired1.direction, 'decrease');
  assert.ok(paired1.ci95.high < 0, '显著下降样本 95% CI 上界应小于 0');

  // 完整评测：配对模式
  const cond = baseCondition();
  const armA = [1, 2, 3, 4, 5].map((i) => makeSample(`a${i}`, `task-${i}`, 'A', {
    condition: cond,
    tokens: { input: 20000 + i * 500, cachedInput: 10000, output: 3000, thinking: 500 },
    durationMs: 15000 + i * 200,
    turns: 5,
    passed: i <= 4,
    score: 0.8
  }));
  const armB = [1, 2, 3, 4, 5].map((i) => makeSample(`b${i}`, `task-${i}`, 'B', {
    condition: cond,
    tokens: { input: 10000 + i * 500, cachedInput: 10000, output: 1500, thinking: 200 },
    durationMs: 9000 + i * 200,
    turns: 3,
    passed: true,
    score: 0.95
  }));
  const pairedReport = evaluateAbEffort({ armA, armB }, { seed: 77, iterations: 1000 });
  assert.equal(pairedReport.valid, true);
  assert.equal(pairedReport.mode, 'paired');
  assert.equal(pairedReport.metrics.costUsd.significant, true);
  assert.equal(pairedReport.metrics.costUsd.direction, 'decrease');
  assert.equal(pairedReport.metrics.turns.delta, -2);
  assert.equal(pairedReport.metrics.score.delta, 0.15);
  assert.equal(pairedReport.metrics.cacheWriteTokens.relDeltaPct, null, 'meanA=0 时 relDeltaPct 应为 null 而非 NaN/Infinity');

  // 非配对模式（taskId 部分重叠触发提示并回落 unpaired）
  const unpairedReport = evaluateAbEffort({
    armA: [
      makeSample('a1', 't1', 'A'),
      makeSample('a2', 't2', 'A'),
      makeSample('a3', 't3', 'A')
    ],
    armB: [
      makeSample('b1', 't1', 'B'),
      makeSample('b2', 't8', 'B'),
      makeSample('b3', 't9', 'B')
    ]
  }, { seed: 42, iterations: 500 });
  assert.equal(unpairedReport.valid, true);
  assert.equal(unpairedReport.mode, 'unpaired');
  assert.ok(unpairedReport.warnings.some((w) => w.includes('taskId')));

  // 样本不足 Fail-Open（不抛错、不含 NaN）
  const smallReport = evaluateAbEffort({
    armA: [makeSample('a1', 't1', 'A')],
    armB: [makeSample('b1', 't1', 'B'), makeSample('b2', 't2', 'B')]
  });
  assert.equal(smallReport.valid, false);
  assert.equal(smallReport.rejectionReason, 'INSUFFICIENT_SAMPLES');
  assert.equal(smallReport.metrics, null);
  assert.ok(!JSON.stringify(smallReport).includes('NaN'));
});

test('经 antigravity-db 只读补齐缺失 token/模型/轮次/时长并过滤分叉继承轮次（Fail-Open）', (t) => {
  const root = createTempDir(t, 'tg-ag-root-');
  const convId = 'conv-ab-001';
  const dbPath = join(root, 'conversations', `${convId}.db`);

  // 第 0 轮为分叉前继承轮次（forkAtStepIndex=1），第 1 轮为本会话真实新增轮次
  createSampleDb(dbPath, {
    forkParentId: 'conv-parent-000',
    forkAtStepIndex: 1,
    steps: [
      { idx: 1, createdMs: 1_760_000_000_000, completedMs: 1_760_000_002_000 },
      { idx: 2, createdMs: 1_760_000_010_000, completedMs: 1_760_000_015_000 },
      { idx: 3, createdMs: 1_760_000_015_000, completedMs: 1_760_000_022_000 }
    ],
    gens: [
      { idx: 0, modelName: 'Gemini 4 Neon (High)', inputTokens: 99999, outputTokens: 9999, cacheReadTokens: 0, stepIndices: [1] },
      { idx: 1, modelName: 'Gemini 4 Hydrogen (Low)', inputTokens: 10000, outputTokens: 1000, cacheReadTokens: 20000, thinkingTokens: 300, stepIndices: [2] },
      { idx: 2, modelName: 'Gemini 4 Hydrogen (Low)', inputTokens: 5000, outputTokens: 1000, cacheReadTokens: 30000, thinkingTokens: 200, stepIndices: [3] }
    ]
  });

  const enriched = enrichSampleFromConversationDb(
    { id: 's-db', taskId: 't1', arm: 'A', conversationId: convId, condition: baseCondition() },
    { appDataDir: root }
  );
  assert.equal(enriched.enriched, true);
  assert.equal(enriched.sample.model, 'gemini-4-hydrogen-low');
  assert.deepEqual(enriched.sample.tokens, { input: 15000, cachedInput: 50000, output: 2000, thinking: 500 });
  assert.equal(enriched.sample.turns, 2);
  assert.equal(enriched.sample.durationMs, 12000);

  const dbCost = calculateSampleCost(enriched.sample);
  // Hydrogen: input=1.5, cache=0.075, output=7.5 -> 0.0225 + 0.00375 + 0.015 = 0.04125
  assert.equal(dbCost.costUsd, 0.04125);

  // 直接指定单文件 --db 路径
  const directEnriched = enrichSampleFromConversationDb(
    { id: 's-db-direct', taskId: 't2', arm: 'B', conversationId: convId },
    { dbPath }
  );
  assert.equal(directEnriched.enriched, true);
  assert.equal(directEnriched.sample.tokens.input, 15000);

  // 缺失库与非法 conversationId 均 Fail-Open 保留原字段
  const missingRes = enrichSampleFromConversationDb(
    { id: 's-miss', conversationId: 'conv-missing', model: 'gemini-4-neon', tokens: { input: 100, output: 50 } },
    { appDataDir: root }
  );
  assert.equal(missingRes.enriched, false);
  assert.equal(missingRes.sample.model, 'gemini-4-neon');
  assert.ok(missingRes.warnings.length > 0);

  const unsafeRes = enrichSampleFromConversationDb(
    { id: 's-bad', conversationId: '../etc/passwd' },
    { appDataDir: root }
  );
  assert.equal(unsafeRes.enriched, false);
  assert.ok(unsafeRes.warnings.some((w) => w.includes('非法')));
});

test('真实 CLI 子进程调用（--json、中文报告、JSONL 双臂输入、漂移退码 2、样本不足退码 3、非法参数退码 1）', (t) => {
  const dir = createTempDir(t, 'tg-eval-cli-');
  const manifestPath = join(dir, 'manifest.json');
  const armAPath = join(dir, 'arm-a.jsonl');
  const armBPath = join(dir, 'arm-b.json');
  const driftPath = join(dir, 'drift.json');
  const smallPath = join(dir, 'small.json');
  const outJsonPath = join(dir, 'report.json');

  const cond = baseCondition();
  const armA = [1, 2, 3, 4].map((i) => makeSample(`a${i}`, `t${i}`, 'A', {
    condition: cond,
    tokens: { input: 30000, cachedInput: 10000, output: 4000, thinking: 500 },
    durationMs: 20000,
    turns: 6
  }));
  const armB = [1, 2, 3, 4].map((i) => makeSample(`b${i}`, `t${i}`, 'B', {
    condition: cond,
    tokens: { input: 10000, cachedInput: 10000, output: 2000, thinking: 300 },
    durationMs: 11000,
    turns: 3
  }));

  writeFileSync(manifestPath, JSON.stringify({ condition: cond, armA, armB }), 'utf8');
  writeFileSync(armAPath, armA.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');
  writeFileSync(armBPath, JSON.stringify({ condition: cond, samples: armB }), 'utf8');
  writeFileSync(driftPath, JSON.stringify({
    armA: armA.map((s) => ({ ...s, condition: baseCondition({ repoCommit: 'c1' }) })),
    armB: armB.map((s) => ({ ...s, condition: baseCondition({ repoCommit: 'c2' }) }))
  }), 'utf8');
  writeFileSync(smallPath, JSON.stringify({ armA: [armA[0]], armB: [armB[0]] }), 'utf8');

  // 验证 loadSamplesFromFile 兼容 JSONL 与 { condition, samples }
  assert.equal(loadSamplesFromFile(armAPath).format, 'jsonl');
  assert.equal(loadSamplesFromFile(armBPath).samples.length, 4);

  // 1. --input --json + --output
  const stdoutJson = execFileSync(
    process.execPath,
    [SCRIPT_PATH, '--input', manifestPath, '--seed', '42', '--iterations', '1000', '--json', '--output', outJsonPath],
    { encoding: 'utf8' }
  );
  const parsed = JSON.parse(stdoutJson);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.mode, 'paired');
  assert.equal(parsed.metrics.costUsd.direction, 'decrease');
  assert.ok(!stdoutJson.includes('NaN'));
  assert.ok(!EMOJI_RE.test(stdoutJson));
  const rawOutFile = readFileSync(outJsonPath);
  assert.ok(!(rawOutFile[0] === 0xef && rawOutFile[1] === 0xbb && rawOutFile[2] === 0xbf), '输出 JSON 不得带 UTF-8 BOM');

  // 2. --arm-a (jsonl) --arm-b (json) 默认中文报告
  const textOut = execFileSync(
    process.execPath,
    [SCRIPT_PATH, '--arm-a', armAPath, '--arm-b', armBPath, '--iterations', '500'],
    { encoding: 'utf8' }
  );
  assert.ok(textOut.includes('天工离线 A/B 实证评测报告'));
  assert.ok(textOut.includes('成本(USD)'));
  assert.ok(textOut.includes('mode=paired'));
  assert.ok(textOut.includes('iterations=500'));
  assert.ok(textOut.includes('显著(decrease)'));
  assert.ok(!textOut.includes('NaN'));
  assert.ok(!EMOJI_RE.test(textOut));
  const textOut1000 = execFileSync(
    process.execPath,
    [SCRIPT_PATH, '--arm-a', armAPath, '--arm-b', armBPath, '--seed', '42', '--iterations', '1000'],
    { encoding: 'utf8' }
  );
  assert.equal(textOut1000.trim(), formatChineseReport(parsed).trim());

  // 3. 条件漂移退出码 2
  const driftProc = spawnSync(process.execPath, [SCRIPT_PATH, '--input', driftPath, '--json'], { encoding: 'utf8' });
  assert.equal(driftProc.status, EXIT_CODES.CONDITION_DRIFT);
  const driftJson = JSON.parse(driftProc.stdout);
  assert.equal(driftJson.valid, false);
  assert.equal(driftJson.rejectionReason, 'CONDITION_DRIFT');
  assert.deepEqual(driftJson.conditionDriftDetails.driftFields, ['repoCommit']);

  // 4. --allow-drift 排障预览退出码 0 但 valid=false
  const allowProc = spawnSync(process.execPath, [SCRIPT_PATH, '--input', driftPath, '--allow-drift', '--json'], { encoding: 'utf8' });
  assert.equal(allowProc.status, EXIT_CODES.OK);
  const allowJson = JSON.parse(allowProc.stdout);
  assert.equal(allowJson.valid, false);
  assert.equal(allowJson.previewOnly, true);
  assert.equal(allowJson.conditionDrift, true);
  assert.ok(allowJson.metrics.costUsd);

  // 5. 样本不足退出码 3
  const smallProc = spawnSync(process.execPath, [SCRIPT_PATH, '--input', smallPath, '--json'], { encoding: 'utf8' });
  assert.equal(smallProc.status, EXIT_CODES.INSUFFICIENT_SAMPLES);
  assert.equal(JSON.parse(smallProc.stdout).rejectionReason, 'INSUFFICIENT_SAMPLES');

  // 6. 非法参数退出码 1 & --help 退出码 0
  const badProc = spawnSync(process.execPath, [SCRIPT_PATH, '--bogus'], { encoding: 'utf8' });
  assert.equal(badProc.status, EXIT_CODES.ERROR);
  const helpProc = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], { encoding: 'utf8' });
  assert.equal(helpProc.status, EXIT_CODES.OK);
  assert.ok(helpProc.stdout.includes('--allow-drift'));
});
