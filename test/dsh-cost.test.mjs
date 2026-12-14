/**
 * DSH 费用估算与缓存诊断单元测试
 * - 覆盖：缓存读不重复计入输入、缺缓存单价时的假设、effectiveFrom 取最新、
 *   未定价模型与混币种分列、目录对齐生成费率表、快照缺失降级、
 *   缓存命中率正常/突降/单日/全零，以及 insights.cost / insights.cache 控制台操作 200 返回
 * - 全部使用合成数据与临时目录，不读写真实天工目录与真实 DSH profile
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';

import {
  NO_PRICING_SNAPSHOT,
  buildCostTableFromCatalog,
  computeCost,
  createCostTable,
  summarizeCost
} from '../src/hosts/dsh/usage-cost.mjs';
import { analyzeCache } from '../src/hosts/dsh/cache-diagnostics.mjs';
import { createConsoleHandler } from '../src/hosts/dsh/console-api.mjs';
import { registerBaseConsoleOps, registerCostConsoleOps, registerInsightConsoleOps } from '../src/hosts/dsh/console-ops.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';

const USD_PRICE = {
  currency: 'USD',
  inputPerMTok: 2,
  outputPerMTok: 8,
  cacheReadPerMTok: 0.2,
  cacheWritePerMTok: 2.5
};

function usage(inputTokens, outputTokens, cacheReadTokens = 0, cacheWriteTokens = 0) {
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
}

test('计价：缓存读、缓存写各自计价，缓存读不重复计入输入未命中', () => {
  const cost = computeCost(
    usage(1_000_000, 100_000, 2_000_000, 500_000),
    USD_PRICE
  );
  assert.equal(cost.currency, 'USD');
  assert.equal(cost.input, 2, '输入只按未命中的 100 万 token 计价');
  assert.equal(cost.cacheRead, 0.4);
  assert.equal(cost.cacheWrite, 1.25);
  assert.equal(cost.output, 0.8);
  assert.equal(cost.total, 4.45);
  assert.notEqual(cost.input, 6, '缓存读不得混入输入未命中');
  assert.deepEqual(cost.assumptions, []);

  assert.equal(computeCost(usage(0, 0), null), null, '没有费率时不按 0 计价');
});

test('计价：缺缓存单价时按输入未命中单价计并写明假设', () => {
  const cost = computeCost(usage(1_000_000, 0, 1_000_000), {
    currency: 'CNY',
    inputPerMTok: 4,
    outputPerMTok: 16
  });
  assert.equal(cost.currency, 'CNY');
  assert.equal(cost.input, 4);
  assert.equal(cost.cacheRead, 4);
  assert.equal(cost.total, 8);
  assert.ok(cost.assumptions.some((text) => text.includes('缓存读')), '回退口径必须写明');
});

test('价格索引：同一 provider+model 取 effectiveFrom 最新的一条', () => {
  const table = createCostTable([
    { provider: 'deepseek', model: 'deepseek-chat', currency: 'USD', inputPerMTok: 1, outputPerMTok: 2, effectiveFrom: '2026-01-01' },
    { provider: 'deepseek', model: 'deepseek-chat', currency: 'USD', inputPerMTok: 3, outputPerMTok: 6, effectiveFrom: '2026-06-01' },
    { provider: 'deepseek', model: 'deepseek-chat', currency: 'USD', inputPerMTok: 2, outputPerMTok: 5, effectiveFrom: '2025-12-01' }
  ]);
  assert.equal(table.entries.length, 1);
  assert.equal(table.lookup('deepseek', 'deepseek-chat').inputPerMTok, 3);
  assert.equal(table.lookup('', 'deepseek-chat').inputPerMTok, 3, '唯一同名模型允许跨供应商匹配');
  assert.equal(table.lookup('moonshot', 'deepseek-chat'), null, '供应商不同不套用别家价格');
});

test('费用汇总：未定价模型进 unpricedModels，币种混用分列不混算', () => {
  const table = createCostTable([
    { provider: 'deepseek', model: 'model-a', currency: 'USD', inputPerMTok: 1, outputPerMTok: 1, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1 },
    { provider: 'moonshot', model: 'model-b', currency: 'CNY', inputPerMTok: 7, outputPerMTok: 7, cacheReadPerMTok: 0.7, cacheWritePerMTok: 7 }
  ]);
  const overview = {
    range: { days: 2 },
    totals: usage(2_500_000, 2_500_000),
    days: [
      { date: '2026-12-13', ...usage(1_500_000, 1_500_000) },
      { date: '2026-12-14', ...usage(1_000_000, 1_000_000) }
    ],
    projects: [{ project: 'demo', ...usage(2_500_000, 2_500_000) }],
    models: [
      { model: 'model-a', ...usage(1_000_000, 1_000_000) },
      { model: 'model-b', ...usage(1_000_000, 1_000_000) },
      { model: 'model-x', ...usage(500_000, 500_000) }
    ]
  };
  const summary = summarizeCost(overview, table);

  assert.deepEqual(summary.unpricedModels, ['model-x']);
  assert.deepEqual(summary.currencies, ['CNY', 'USD']);
  assert.equal(summary.priced, true);
  assert.equal(summary.currency, null, '混币种不给出单一币种');
  assert.equal(summary.total, null, '混币种不做跨币种相加');
  assert.equal(summary.partial, true, '存在未定价模型时标记部分计价');

  const usd = summary.byCurrency.find((item) => item.currency === 'USD');
  const cny = summary.byCurrency.find((item) => item.currency === 'CNY');
  assert.equal(usd.total, 2);
  assert.equal(cny.total, 14);

  const modelX = summary.models.find((item) => item.model === 'model-x');
  assert.equal(modelX.priced, false);
  assert.equal(modelX.total, null, '未知模型不按 0 计价');
  assert.deepEqual(modelX.unpricedModels, ['model-x']);
  assert.equal(summary.models.find((item) => item.model === 'model-a').priced, true);

  // 按日汇总没有模型拆分时按 token 占比分摊，并明确标注估算
  assert.equal(summary.days.length, 2);
  assert.equal(summary.days[0].estimated, true);
  const dayUsd = summary.days[0].byCurrency.find((item) => item.currency === 'USD');
  assert.equal(dayUsd.total, 1.2, '首日占 3/5 的 token，USD 费用按占比分摊');
  assert.equal(summary.days[1].byCurrency.find((item) => item.currency === 'USD').total, 0.8);
  assert.equal(summary.projects[0].estimated, true);

  // 条目自带按模型拆分时改为精确计价，不再估算
  const exact = summarizeCost(
    {
      ...overview,
      days: [{
        date: '2026-12-14',
        ...usage(2_000_000, 2_000_000),
        models: { 'model-a': usage(1_000_000, 1_000_000), 'model-b': usage(1_000_000, 1_000_000) }
      }]
    },
    table
  );
  assert.equal(exact.days[0].estimated, false);
  assert.equal(exact.days[0].priced, true);
  assert.deepEqual(exact.days[0].currencies, ['CNY', 'USD']);
});

test('目录与快照：按宿主模型目录对齐，快照缺失返回空表与 missing 标记', () => {
  const models = [
    { provider: 'deepseek', id: 'deepseek-chat', name: 'DeepSeek Chat' },
    { provider: 'moonshot', id: 'kimi-k2', name: 'Kimi K2' }
  ];
  const snapshot = {
    updatedAt: '2026-12-14T00:00:00.000Z',
    currency: 'USD',
    entries: [
      { provider: 'deepseek', model: 'deepseek-chat', inputPerMTok: 0.3, outputPerMTok: 1.2, cacheReadPerMTok: 0.05, cacheWritePerMTok: 0.3 },
      { model: 'Kimi K2', inputPerMTok: 0.6, outputPerMTok: 2.4 }
    ]
  };
  const table = buildCostTableFromCatalog(models, snapshot);
  assert.equal(table.updatedAt, snapshot.updatedAt);
  assert.equal(table.currency, 'USD', '条目缺币种时用快照顶层币种');
  assert.equal(table.missing, null);
  assert.equal(table.lookup('deepseek', 'deepseek-chat').inputPerMTok, 0.3);
  assert.equal(table.lookup('moonshot', 'kimi-k2').inputPerMTok, 0.6, '按目录显示名对齐出别名费率');

  const missing = buildCostTableFromCatalog(models, null);
  assert.deepEqual(missing.entries, []);
  assert.equal(missing.missing, NO_PRICING_SNAPSHOT);
  assert.equal(missing.currency, null);

  const emptyEntries = buildCostTableFromCatalog(models, { updatedAt: '', currency: 'USD', entries: [] });
  assert.deepEqual(emptyEntries.entries, []);
  assert.equal(emptyEntries.missing, NO_PRICING_SNAPSHOT);
});

function cacheDay(date, inputTokens, cacheReadTokens, cacheWriteTokens = 0) {
  return { date, inputTokens, cacheReadTokens, cacheWriteTokens, sessions: 1 };
}

function cacheOverview(days) {
  const totals = days.reduce((acc, day) => ({
    inputTokens: acc.inputTokens + day.inputTokens,
    cacheReadTokens: acc.cacheReadTokens + day.cacheReadTokens,
    cacheWriteTokens: acc.cacheWriteTokens + day.cacheWriteTokens
  }), { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
  return { totals, days };
}

test('缓存诊断：平稳期命中率与逐日差值，无突降', () => {
  const overview = cacheOverview([
    cacheDay('2026-12-12', 4000, 6000),
    cacheDay('2026-12-13', 3800, 6200),
    cacheDay('2026-12-14', 4200, 5800)
  ]);
  const result = analyzeCache(overview);
  assert.equal(result.hitRatio, 0.6);
  assert.equal(result.byDay.length, 3);
  assert.equal(result.byDay[0].delta, null);
  assert.equal(result.byDay[1].delta, 0.02);
  assert.equal(result.byDay[2].delta, -0.04);
  assert.deepEqual(result.drops, []);
  assert.deepEqual(result.inference.items, []);
  assert.match(result.basis.hitRatio, /cacheReadTokens/);
});

test('缓存诊断：单日突降超过阈值与绝对量时记录 drop 并给出推断原因', () => {
  const overview = cacheOverview([
    cacheDay('2026-12-13', 2000, 10000),
    cacheDay('2026-12-14', 10000, 2000)
  ]);
  const result = analyzeCache(overview);
  assert.equal(result.drops.length, 1);
  const drop = result.drops[0];
  assert.equal(drop.date, '2026-12-14');
  assert.equal(drop.from, 0.8333);
  assert.equal(drop.to, 0.1667);
  assert.equal(drop.dropRatio, 0.8);
  assert.equal(drop.tokensLost, 8000);

  assert.equal(result.inference.items.length, 1);
  const item = result.inference.items[0];
  assert.equal(item.date, '2026-12-14');
  assert.ok(item.causes.length >= 3);
  for (const cause of item.causes) {
    assert.equal(cause.certainty, '推断', '推断字段必须标注');
    assert.match(cause.basis, /推断/, '推断必须附依据文本');
  }
  assert.match(result.inference.note, /推断/);
});

test('缓存诊断：降幅大但绝对量不足 1000 时不记 drop', () => {
  const overview = cacheOverview([
    cacheDay('2026-12-13', 500, 500),
    cacheDay('2026-12-14', 900, 100)
  ]);
  const result = analyzeCache(overview);
  assert.deepEqual(result.drops, []);
});

test('缓存诊断：只有一天数据、全零与无用量日都不产生 NaN 或误报', () => {
  const single = analyzeCache(cacheOverview([cacheDay('2026-12-14', 3000, 1000)]));
  assert.equal(single.byDay.length, 1);
  assert.equal(single.byDay[0].delta, null);
  assert.deepEqual(single.drops, []);
  assert.equal(single.hitRatio, 0.25);

  const empty = analyzeCache(cacheOverview([cacheDay('2026-12-13', 0, 0), cacheDay('2026-12-14', 0, 0)]));
  assert.equal(empty.hitRatio, 0);
  assert.ok(empty.byDay.every((day) => Number.isFinite(day.hitRatio) && day.hitRatio === 0));
  assert.ok(empty.byDay.every((day) => day.delta === null), '无用量日不给命中率差值');
  assert.deepEqual(empty.drops, []);

  const idleBreak = analyzeCache(cacheOverview([
    cacheDay('2026-12-12', 2000, 8000),
    cacheDay('2026-12-13', 0, 0),
    cacheDay('2026-12-14', 2000, 8000)
  ]));
  assert.deepEqual(idleBreak.drops, [], '中间无用量的一天不得误报突降');

  const none = analyzeCache(null);
  assert.equal(none.hitRatio, 0);
  assert.deepEqual(none.byDay, []);
  assert.deepEqual(none.drops, []);
});

function fakeResponse() {
  return {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    end(body) {
      this.body = String(body || '');
    }
  };
}

function fakeRequest(method, body) {
  const req = new EventEmitter();
  req.method = method;
  setImmediate(() => {
    if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
    req.emit('end');
  });
  req.destroy = () => {};
  return req;
}

function fakeSessionQuery(now, model = 'deepseek-chat') {
  return {
    async listSessions() {
      return [{ header: { id: 's1', createdAt: now - 60_000, cwd: 'D:/work/demo' } }];
    },
    async readSession() {
      return {
        session: { id: 's1', createdAt: now - 60_000, cwd: 'D:/work/demo' },
        events: [
          { type: 'turn/start', seq: 0, time: now - 50_000, data: {} },
          {
            type: 'assistant/message',
            seq: 1,
            time: now - 40_000,
            data: {
              usage: { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 500_000, cacheWriteTokens: 0 },
              message: { source: { model } }
            }
          }
        ]
      };
    }
  };
}

test('控制台：价格快照缺失时 insights.cost 降级为未定价，写入快照后按模型计价', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-cost-'));
  try {
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    const runtime = createRuntime({ dataDir, tiangongHome: join(root, 'home') }, { version: '0.26.0' });
    const ctx = { get: (name) => (name === 'sessionQuery' ? fakeSessionQuery(Date.now()) : undefined) };
    const disposers = [
      registerBaseConsoleOps(runtime),
      registerInsightConsoleOps(ctx, runtime),
      registerCostConsoleOps(runtime)
    ];
    const handler = createConsoleHandler(runtime, { log: () => {} });
    try {
      const missing = fakeResponse();
      await handler(fakeRequest('POST', { op: 'insights.cost' }), missing, { id: 'peer' });
      assert.equal(missing.statusCode, 200);
      const missingPayload = JSON.parse(missing.body);
      assert.equal(missingPayload.ok, true);
      assert.equal(missingPayload.data.supported, true);
      assert.equal(missingPayload.data.priced, false);
      assert.match(missingPayload.data.reason, /价格快照/);
      assert.equal(missingPayload.data.pricing.available, false);
      assert.deepEqual(missingPayload.data.unpricedModels, ['deepseek-chat']);
      assert.equal(missingPayload.data.overview.totals.inputTokens, 1_000_000);

      writeFileSync(
        join(dataDir, 'pricing-snapshot.json'),
        JSON.stringify({
          updatedAt: '2026-12-14T00:00:00.000Z',
          currency: 'USD',
          entries: [{
            provider: 'deepseek',
            model: 'deepseek-chat',
            inputPerMTok: 0.3,
            outputPerMTok: 1.2,
            cacheReadPerMTok: 0.05,
            cacheWritePerMTok: 0.3
          }]
        }),
        'utf8'
      );

      const priced = fakeResponse();
      await handler(fakeRequest('POST', { op: 'insights.cost', args: { refresh: true } }), priced, { id: 'peer' });
      assert.equal(priced.statusCode, 200);
      const pricedPayload = JSON.parse(priced.body);
      assert.equal(pricedPayload.ok, true);
      assert.equal(pricedPayload.data.priced, true);
      assert.equal(pricedPayload.data.reason, '');
      assert.deepEqual(pricedPayload.data.currencies, ['USD']);
      assert.deepEqual(pricedPayload.data.unpricedModels, []);
      assert.equal(pricedPayload.data.pricing.available, true);
      assert.equal(pricedPayload.data.pricing.entries, 1);
      assert.equal(pricedPayload.data.pricing.updatedAt, '2026-12-14T00:00:00.000Z');
      assert.equal(pricedPayload.data.cost.total.currency, 'USD');
      assert.equal(pricedPayload.data.cost.total.input, 0.3);
      assert.equal(pricedPayload.data.cost.total.cacheRead, 0.025);
      assert.equal(pricedPayload.data.cost.total.output, 0.12);
      assert.equal(pricedPayload.data.cost.total.total, 0.445);
      assert.equal(pricedPayload.data.cost.models[0].model, 'deepseek-chat');
      assert.equal(pricedPayload.data.cost.days.some((day) => day.estimated), true);

      const cacheRes = fakeResponse();
      await handler(fakeRequest('POST', { op: 'insights.cache', args: { refresh: true } }), cacheRes, { id: 'peer' });
      assert.equal(cacheRes.statusCode, 200);
      const cachePayload = JSON.parse(cacheRes.body);
      assert.equal(cachePayload.ok, true);
      assert.equal(cachePayload.data.supported, true);
      assert.equal(cachePayload.data.cache.hitRatio, 0.3333);
      assert.equal(cachePayload.data.cache.byDay.length > 0, true);
      assert.ok(cachePayload.data.cache.basis.hitRatio);
      assert.ok(cachePayload.data.cache.inference.note);
    } finally {
      for (const dispose of disposers.reverse()) {
        try {
          dispose();
        } catch {
          // 忽略卸载异常
        }
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('控制台：未注册总览操作时 insights.cost / insights.cache 返回 200 并说明原因', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-cost-nofeed-'));
  try {
    const runtime = createRuntime({ dataDir: join(root, 'data'), tiangongHome: join(root, 'home') }, { version: '0.26.0' });
    const disposeBase = registerBaseConsoleOps(runtime);
    const disposeCost = registerCostConsoleOps(runtime);
    const handler = createConsoleHandler(runtime, { log: () => {} });
    try {
      const costRes = fakeResponse();
      await handler(fakeRequest('POST', { op: 'insights.cost' }), costRes, { id: 'peer' });
      assert.equal(costRes.statusCode, 200);
      const costPayload = JSON.parse(costRes.body);
      assert.equal(costPayload.ok, true);
      assert.equal(costPayload.data.supported, false);
      assert.match(costPayload.data.reason, /insights\.overview/);
      assert.equal(costPayload.data.priced, false);

      const cacheRes = fakeResponse();
      await handler(fakeRequest('POST', { op: 'insights.cache' }), cacheRes, { id: 'peer' });
      assert.equal(cacheRes.statusCode, 200);
      const cachePayload = JSON.parse(cacheRes.body);
      assert.equal(cachePayload.ok, true);
      assert.equal(cachePayload.data.supported, false);
      assert.deepEqual(cachePayload.data.cache.byDay, []);
      assert.deepEqual(cachePayload.data.cache.drops, []);
    } finally {
      disposeCost();
      disposeBase();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('控制台：价格快照存在但格式非法时 insights.cost 降级为未定价且不报错', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-cost-bad-snapshot-'));
  try {
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    const snapshotPath = join(dataDir, 'pricing-snapshot.json');
    const runtime = createRuntime({ dataDir, tiangongHome: join(root, 'home') }, { version: '0.26.0' });
    const ctx = { get: (name) => (name === 'sessionQuery' ? fakeSessionQuery(Date.now()) : undefined) };
    const disposers = [
      registerBaseConsoleOps(runtime),
      registerInsightConsoleOps(ctx, runtime),
      registerCostConsoleOps(runtime)
    ];
    const handler = createConsoleHandler(runtime, { log: () => {} });
    try {
      const cases = [
        { name: '坏 JSON', text: '{"entries": [', reason: /JSON/ },
        { name: '顶层不是对象', text: '[]', reason: /entries/ },
        { name: 'entries 非数组', text: '{"currency":"USD","entries":"nope"}', reason: /entries/ },
        {
          name: '币种字段缺失',
          text: JSON.stringify({
            updatedAt: '2026-12-14T00:00:00.000Z',
            entries: [{ provider: 'deepseek', model: 'deepseek-chat', inputPerMTok: 1, outputPerMTok: 2 }]
          }),
          reason: /费率/
        }
      ];
      for (const item of cases) {
        writeFileSync(snapshotPath, item.text, 'utf8');
        const response = fakeResponse();
        await handler(fakeRequest('POST', { op: 'insights.cost' }), response, { id: 'peer' });
        assert.equal(response.statusCode, 200, `${item.name} 不得报错`);
        const payload = JSON.parse(response.body);
        assert.equal(payload.ok, true, `${item.name} 必须返回 ok:true`);
        assert.equal(payload.data.priced, false, `${item.name} 必须降级为未定价`);
        assert.ok(payload.data.reason, `${item.name} 必须给出原因`);
        assert.match(payload.data.reason, item.reason, `${item.name} 的原因要说明问题`);
        assert.deepEqual(payload.data.unpricedModels, ['deepseek-chat'], `${item.name} 未知模型不按 0 计价`);
        assert.equal(payload.data.cost.total, null, `${item.name} 不得给出费用合计`);
      }

      // 合法 JSON 但没有任何可用费率时，快照本身可读，费用仍然不可用
      const readableWithoutRates = fakeResponse();
      await handler(fakeRequest('POST', { op: 'insights.cost', args: { refresh: true } }), readableWithoutRates, { id: 'peer' });
      const readablePayload = JSON.parse(readableWithoutRates.body);
      assert.equal(readablePayload.data.pricing.available, true);
      assert.equal(readablePayload.data.pricing.entries, 0);
      assert.equal(readablePayload.data.priced, false);
    } finally {
      for (const dispose of disposers.reverse()) {
        try {
          dispose();
        } catch {
          // 忽略卸载异常
        }
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('控制台：总览返回 supported:false 时 insights.cost / insights.cache 返回 200 并说明原因', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-cost-unsupported-'));
  try {
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    const runtime = createRuntime({ dataDir, tiangongHome: join(root, 'home') }, { version: '0.26.0' });
    const disposers = [
      registerBaseConsoleOps(runtime),
      // 有洞察操作但宿主机没有 sessionQuery，总览走 supported:false 分支
      registerInsightConsoleOps({ get: () => undefined }, runtime),
      registerCostConsoleOps(runtime)
    ];
    const handler = createConsoleHandler(runtime, { log: () => {} });
    try {
      const costRes = fakeResponse();
      await handler(fakeRequest('POST', { op: 'insights.cost' }), costRes, { id: 'peer' });
      assert.equal(costRes.statusCode, 200);
      const costPayload = JSON.parse(costRes.body);
      assert.equal(costPayload.ok, true);
      assert.equal(costPayload.data.supported, false);
      assert.equal(costPayload.data.priced, false);
      assert.match(costPayload.data.reason, /sessionQuery/);

      const cacheRes = fakeResponse();
      await handler(fakeRequest('POST', { op: 'insights.cache' }), cacheRes, { id: 'peer' });
      assert.equal(cacheRes.statusCode, 200);
      const cachePayload = JSON.parse(cacheRes.body);
      assert.equal(cachePayload.ok, true);
      assert.equal(cachePayload.data.supported, false);
      assert.match(cachePayload.data.reason, /sessionQuery/);
      assert.equal(cachePayload.data.cache.hitRatio, 0);
      assert.ok(cachePayload.data.cache.byDay.length > 0, '总览仍给出空日期序列');
      assert.ok(cachePayload.data.cache.byDay.every((day) => day.hitRatio === 0 && day.active === false));
      assert.deepEqual(cachePayload.data.cache.drops, []);
    } finally {
      for (const dispose of disposers.reverse()) {
        try {
          dispose();
        } catch {
          // 忽略卸载异常
        }
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
