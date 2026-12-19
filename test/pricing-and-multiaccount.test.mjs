import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import {
  DEFAULT_PRICING_RATES,
  DEFAULT_PRICING_TTL_MS,
  MODELS_DEV_PRICING_SOURCE,
  OFFICIAL_PRICING_SOURCE,
  PARTNER_PRICING_SOURCE,
  getPricingCachePath,
  hydrateRuntimePricing,
  lookupRateInList,
  parseModelsDevCatalog,
  parseOfficialPricingMarkdown,
  parsePartnerPricingHtml,
  readPricingCache,
  refreshPricingCache,
  resolveEffectiveRate,
  startPricingSync
} from '../src/core/pricing-store.mjs';
import {
  estimateColdStartCostUsd,
  estimateUsageCostUsd,
  getModelPricing,
  hasKnownModelPricing,
  resolveModelPricingInfo,
  setRuntimePricingRates
} from '../src/core/models.mjs';
import {
  createLocalUsageObserver,
  fetchQuotaBucketsFromLs,
  getAccountTimelinePath,
  parseUserStatusAccountEmail,
  readAccountTimeline,
  recordAccountSwitch,
  resolveEmailAtTimestamp,
  sampleQuotaOnce
} from '../src/core/quota-sampler.mjs';
import { readQuotaHistory, readQuotaSamples } from '../src/core/antigravity-db.mjs';
import { buildServicesSnapshot } from '../src/core/runtime-overview.mjs';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './helpers/protobuf-fixture.mjs';

test('pricing-store: 解析官方 Markdown（含计划调价与多档位跳过）与 Vertex Partner HTML', () => {
  const sampleMarkdown = [
    '# Pricing',
    '## Gemini 5 Nova {#id="gemini-5-nova"}',
    '{% tab title="Standard" %}',
    '* Input price',
    '  $2.50 per 1M tokens',
    '---',
    '* Output price',
    '  $12.50 per 1M tokens',
    '---',
    '* Context caching price',
    '  $0.25 per 1M tokens',
    '{% /tab %}',
    '## Gemini 4 Carbon {#id="gemini-4-carbon"}',
    '{% tab title="Standard" %}',
    'Promotional rate; standard pricing starting January 15, 2027.',
    '* Input price',
    '  $2.00 (promo) / $4.00 (standard)',
    '---',
    '* Output price',
    '  $10.00 (promo) / $20.00 (standard)',
    '---',
    '* Context caching price',
    '  $0.10 (promo) / $0.20 (standard)',
    '{% /tab %}',
    '## Gemini 4 Tiered {#id="gemini-4-tiered-demo"}',
    '{% tab title="Standard" %}',
    '* Input price',
    '  $1.25 <= 200k, $2.50 > 200k',
    '---',
    '* Output price',
    '  $5.00 <= 200k, $10.00 > 200k',
    '---',
    '* Context caching price',
    '  $0.125 <= 200k, $0.25 > 200k',
    '{% /tab %}',
    '## Gemini Image {#id="gemini-4-image-gen"}',
    '{% tab title="Standard" %}',
    '* Input price',
    '  $1.00',
    '---',
    '* Output price',
    '  $2.00',
    '---',
    '* Context caching price',
    '  $0.10',
    '{% /tab %}'
  ].join('\n');

  const official = parseOfficialPricingMarkdown(sampleMarkdown, '2026-12-02');
  assert.equal(official.length, 2, '应跳过非文本模型与无日期的多档位模型');

  const nova = official.find((r) => r.model === 'gemini-5-nova');
  assert.deepEqual(
    { input: nova.input, cache: nova.cache, output: nova.output },
    { input: 2.5, cache: 0.25, output: 12.5 }
  );

  const carbon = official.find((r) => r.model === 'gemini-4-carbon');
  assert.equal(carbon.until, '2027-01-15');
  assert.deepEqual(carbon.next, { input: 4, cache: 0.2, output: 20 });

  assert.deepEqual(
    resolveEffectiveRate(carbon, { pricingMode: 'promo', date: '2027-01-14' }),
    { input: 2, cache: 0.1, output: 10 }
  );
  assert.deepEqual(
    resolveEffectiveRate(carbon, { pricingMode: 'promo', date: '2027-01-15' }),
    { input: 4, cache: 0.2, output: 20 }
  );
  assert.deepEqual(
    resolveEffectiveRate(carbon, { pricingMode: 'standard', date: '2026-12-02' }),
    { input: 4, cache: 0.2, output: 20 }
  );

  assert.deepEqual(
    lookupRateInList('Gemini 5 Nova (High)', official, { date: '2026-12-02' }),
    { input: 2.5, cache: 0.25, output: 12.5 }
  );

  const partnerHtml = `
    <section>
      <h3>Claude Opus 5.5</h3>
      <td>Input $4.50</td><td>Output $22.50</td><td>Cache Read $0.225</td>
      <h3>Claude Sonnet 5.5</h3>
      <td>Input $2.20</td><td>Output $11.00</td><td>Cache Hit $0.11</td>
    </section>
  `;
  const partner = parsePartnerPricingHtml(partnerHtml, '2026-12-02');
  assert.equal(partner.length, 2);
  assert.deepEqual(
    partner.map((p) => ({ model: p.model, input: p.input, cache: p.cache, output: p.output })),
    [
      { model: 'claude-opus-5-5', input: 4.5, cache: 0.225, output: 22.5 },
      { model: 'claude-sonnet-5-5', input: 2.2, cache: 0.11, output: 11 }
    ]
  );
});

test('pricing-store + models: 24h 缓存持久化、TTL 跳过、离线 Fail-Open 与运行期模型定价热覆盖', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-pricing-'));
  try {
    setRuntimePricingRates(null);

    // 1) 无本地缓存时回落内置快照
    const initial = readPricingCache({ dataDir });
    assert.equal(initial.status, 'snapshot');
    assert.ok(initial.rates.length >= 7);
    assert.equal(hasKnownModelPricing('Gemini 5 Nova (High)'), false);

    // 2) 在线拉取成功写入 pricing-cache.json 并自动注入 models.mjs 运行期覆盖层
    const t0 = Date.parse('2026-12-02T02:00:00Z');
    let fetchCalls = 0;
    const mockOkFetcher = async (url) => {
      fetchCalls += 1;
      if (String(url).includes('aistudio.google.com')) {
        return {
          ok: true,
          status: 200,
          text: async () => [
            '## Gemini 5 Nova {#id="gemini-5-nova"}',
            '{% tab title="Standard" %}',
            '* Input price\n  $5.00',
            '---',
            '* Output price\n  $25.00',
            '---',
            '* Context caching price\n  $0.50',
            '{% /tab %}'
          ].join('\n')
        };
      }
      if (String(url).includes('models.dev')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            openai: {
              models: {
                'gpt-5.2': {
                  canonical_model_id: 'openai/gpt-5.2',
                  cost: { input: 1.75, cache_read: 0.175, output: 14.0 }
                }
              }
            }
          })
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => '<h3>Claude Opus 5.5</h3> Input $6.00 Output $30.00 Cache Hit $0.30'
      };
    };

    const res1 = await refreshPricingCache({ dataDir, fetcher: mockOkFetcher, now: t0 });
    assert.equal(res1.ok, true);
    assert.equal(res1.skipped, false);
    assert.equal(res1.cache.status, 'live');
    assert.equal(fetchCalls, 3);

    const saved = JSON.parse(readFileSync(getPricingCachePath(dataDir), 'utf8'));
    assert.equal(saved.status, 'live');
    assert.equal(hasKnownModelPricing('Gemini 5 Nova (High)'), true);
    assert.equal(hasKnownModelPricing('GPT-5.2 (High)'), true);
    assert.deepEqual(getModelPricing('Gemini 5 Nova (High)'), { input: 5, cache: 0.5, output: 25 });
    assert.equal(
      estimateUsageCostUsd({
        inputTokens: 1_000_000,
        cacheReadTokens: 0,
        outputTokens: 0,
        model: 'Claude Opus 5.5 (High)'
      }).totalUsd,
      6
    );

    // 3) 24h TTL 内再次调用自动跳过网络请求
    const res2 = await refreshPricingCache({
      dataDir,
      fetcher: mockOkFetcher,
      now: t0 + DEFAULT_PRICING_TTL_MS - 60_000
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.skipped, true);
    assert.equal(res2.reason, 'fresh_cache');
    assert.equal(fetchCalls, 3);

    // 4) 强制刷新但上游离线时 Fail-Open 保留旧缓存，不抛错也不破坏落盘数据
    const resFail = await refreshPricingCache({
      dataDir,
      fetcher: async () => { throw new Error('ECONNRESET'); },
      force: true,
      now: t0 + DEFAULT_PRICING_TTL_MS + 1000
    });
    assert.equal(resFail.ok, false);
    assert.equal(resFail.cache.status, 'live');
    assert.equal(hasKnownModelPricing('Gemini 5 Nova (High)'), true);

    // 5) 新进程启动 hydrateRuntimePricing + startPricingSync 可无网恢复缓存并干净停机
    setRuntimePricingRates(null);
    assert.equal(hasKnownModelPricing('Gemini 5 Nova (High)'), false);
    hydrateRuntimePricing({ dataDir });
    assert.equal(hasKnownModelPricing('Gemini 5 Nova (High)'), true);

    const syncer = startPricingSync({
      dataDir,
      initialDelayMs: 60_000,
      fetcher: mockOkFetcher
    });
    syncer.stop();
  } finally {
    setRuntimePricingRates(null);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('account-timeline + GetUserStatus 邮箱自动检测与多账号时间轴解析', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-acct-timeline-'));
  try {
    assert.equal(parseUserStatusAccountEmail({ userStatus: { email: '  Alice@Example.COM ' } }), 'alice@example.com');
    assert.equal(parseUserStatusAccountEmail({ userStatus: { userInfo: { email: 'bob@example.com' } } }), 'bob@example.com');
    assert.equal(parseUserStatusAccountEmail({ userStatus: { email: 'invalid-email' } }), '');

    const t1 = Date.parse('2026-12-01T08:00:00Z');
    const t2 = Date.parse('2026-12-01T10:00:00Z');
    const t3 = Date.parse('2026-12-01T12:00:00Z');

    const r1 = recordAccountSwitch('alice@example.com', { dataDir, now: t1 });
    assert.equal(r1.length, 1);
    assert.equal(r1[0].sinceMs, 0, '首个唯一账号起点应锚定为 0 以承接既有本地记录');

    const rSame = recordAccountSwitch('ALICE@example.com', { dataDir, now: t1 + 60_000 });
    assert.equal(rSame.length, 1);

    const r2 = recordAccountSwitch('bob@example.com', { dataDir, now: t2 });
    assert.equal(r2.length, 2);
    assert.equal(r2[1].email, 'bob@example.com');
    assert.equal(r2[1].sinceMs, t2);

    const r3 = recordAccountSwitch('alice@example.com', { dataDir, now: t3 });
    assert.equal(r3.length, 3);
    assert.equal(r3[2].email, 'alice@example.com');

    const onDisk = readAccountTimeline({ dataDir });
    assert.equal(onDisk.length, 3);
    assert.equal(onDisk[1].email, 'bob@example.com');

    assert.equal(resolveEmailAtTimestamp(onDisk, t1 - 3600_000), 'alice@example.com');
    assert.equal(resolveEmailAtTimestamp(onDisk, t2 - 1), 'alice@example.com');
    assert.equal(resolveEmailAtTimestamp(onDisk, t2), 'bob@example.com');
    assert.equal(resolveEmailAtTimestamp(onDisk, t3 - 1), 'bob@example.com');
    assert.equal(resolveEmailAtTimestamp(onDisk, t3), 'alice@example.com');

    // 验证 fetchQuotaBucketsFromLs 开启 resolveAccountEmail 时通过 GetUserStatus 自动补齐邮箱前缀
    const calledUrls = [];
    const mockFetcher = async (url) => {
      calledUrls.push(String(url));
      if (String(url).includes('RetrieveUserQuotaSummary')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            response: {
              groups: [{
                displayName: 'Gemini Models',
                buckets: [{
                  bucketId: 'gemini-5h',
                  window: '5h',
                  remainingFraction: 0.92,
                  resetTime: new Date(t2 + 5 * 3600_000).toISOString()
                }]
              }]
            }
          })
        };
      }
      if (String(url).includes('GetUserStatus')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ userStatus: { email: 'Alice@Example.com' } })
        };
      }
      return { ok: false, status: 404 };
    };

    const fetched = await fetchQuotaBucketsFromLs({
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      fetcher: mockFetcher,
      resolveAccountEmail: true,
      now: t2
    });
    assert.equal(fetched.ok, true);
    assert.equal(fetched.accountEmail, 'alice@example.com');
    assert.equal(fetched.buckets[0].id, 'alice@example.com::gemini-5h');
    assert.equal(calledUrls.length, 2);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('多账号完整切换 E2E: A -> B 严禁串号与旧桶泄漏，B -> A 切回无缝续接原周期且消费归属严格隔离', async () => {
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-multi-acct-app-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-multi-acct-data-'));
  let db = null;
  try {
    setRuntimePricingRates(null);
    const convDir = join(appRoot, 'conversations');
    mkdirSync(convDir, { recursive: true });

    const dbPath = join(convDir, 'conv-multi-acct.db');
    db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);');

    const insertNeonReq = (idx, tsMs) => {
      db.prepare('INSERT INTO steps VALUES (?, ?)').run(idx, buildStepMetadataBlob(tsMs));
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(idx, buildGenMetadataBlob({
        modelName: 'Gemini 4 Neon (XHigh)',
        inputTokens: 1_000_000, // $3.00
        cacheReadTokens: 0,
        outputTokens: 0,
        stepIndex: idx
      }));
    };

    const t1 = Date.parse('2026-12-01T10:00:00Z');
    const resetA5h = t1 + 4 * 3600 * 1000;
    const resetAWeekly = t1 + 6 * 24 * 3600 * 1000;
    const t2 = t1 + 10 * 60_000; // 10:10Z 切换到账号 B
    const resetB5h = t2 + 4 * 3600 * 1000;
    const t3 = t1 + 25 * 60_000; // 10:25Z 切回账号 A

    // 阶段 1：账号 A 在 09:50Z–09:56Z 发起 3 次调用（共 $9.00，余额 97% => $3/1%、满池 $300）
    insertNeonReq(1, t1 - 10 * 60_000);
    insertNeonReq(2, t1 - 7 * 60_000);
    insertNeonReq(3, t1 - 4 * 60_000);

    const observer = createLocalUsageObserver({ appDataDir: appRoot });
    let activeEmail = 'acct-a@example.com';
    let currentGroups = [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.97, resetTime: new Date(resetA5h).toISOString() },
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.99, resetTime: new Date(resetAWeekly).toISOString() }
        ]
      }
    ];
    const mockFetcher = async (url) => {
      if (String(url).includes('GetUserStatus')) {
        return { ok: true, status: 200, json: async () => ({ userStatus: { email: activeEmail } }) };
      }
      return { ok: true, status: 200, json: async () => ({ response: { groups: currentGroups } }) };
    };

    const rA1 = await sampleQuotaOnce({
      dataDir,
      appDataDir: appRoot,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      fetcher: mockFetcher,
      usageObserver: observer,
      resolveAccountEmail: true,
      now: t1
    });
    assert.equal(rA1.ok, true);
    assert.equal(rA1.quota.accountEmail, 'acct-a@example.com');
    assert.equal(rA1.quota.fiveHour.observedRequests, 3);
    assert.equal(rA1.quota.fiveHour.observedCostUsd, 9);
    assert.equal(rA1.quota.fiveHour.usdPerPct, 3);
    assert.equal(rA1.quota.weekly.remainingPct, 99);

    // 阶段 2：切到账号 B（故意只返回 5h 桶，不返回 weekly 桶，验证绝不会泄漏账号 A 的 weekly 桶）
    activeEmail = 'acct-b@example.com';
    currentGroups = [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 1, resetTime: new Date(resetB5h).toISOString() }
        ]
      }
    ];
    // 先切号采样（t2），记录时间轴边界 t2
    await sampleQuotaOnce({
      dataDir,
      appDataDir: appRoot,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      fetcher: mockFetcher,
      usageObserver: observer,
      resolveAccountEmail: true,
      now: t2
    });
    // 切号后账号 B 消耗 3 次 $3.00 = $9.00，余额由 100% 降至 97%
    insertNeonReq(4, t2 + 15_000);
    insertNeonReq(5, t2 + 30_000);
    insertNeonReq(6, t2 + 45_000);
    currentGroups = [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.97, resetTime: new Date(resetB5h).toISOString() }
        ]
      }
    ];
    const rB = await sampleQuotaOnce({
      dataDir,
      appDataDir: appRoot,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      fetcher: mockFetcher,
      usageObserver: observer,
      resolveAccountEmail: true,
      now: t2 + 60_000
    });
    assert.equal(rB.ok, true);
    assert.equal(rB.quota.accountEmail, 'acct-b@example.com');
    assert.equal(rB.quota.weekly, null, '切到账号 B 后绝不可泄漏账号 A 的旧周限额桶');
    assert.equal(rB.quota.fiveHour.observedRequests, 3, '账号 B 仅归因切号后自身 3 次调用，严禁混入账号 A 历史');
    assert.equal(rB.quota.fiveHour.observedCostUsd, 9);
    assert.equal(rB.quota.fiveHour.usdPerPct, 3);

    // 阶段 3：切回账号 A（t3），账号 A 再消耗 1 次 $3.00，余额由 97% 降至 96%
    activeEmail = 'acct-a@example.com';
    currentGroups = [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.97, resetTime: new Date(resetA5h).toISOString() },
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.99, resetTime: new Date(resetAWeekly).toISOString() }
        ]
      }
    ];
    await sampleQuotaOnce({
      dataDir,
      appDataDir: appRoot,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      fetcher: mockFetcher,
      usageObserver: observer,
      resolveAccountEmail: true,
      now: t3
    });

    insertNeonReq(7, t3 + 30_000); // 10:25:30Z 账号 A 新消耗 $3.00
    currentGroups = [
      {
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.96, resetTime: new Date(resetA5h).toISOString() },
          { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.98, resetTime: new Date(resetAWeekly).toISOString() }
        ]
      }
    ];
    const rA2 = await sampleQuotaOnce({
      dataDir,
      appDataDir: appRoot,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      fetcher: mockFetcher,
      usageObserver: observer,
      resolveAccountEmail: true,
      now: t3 + 60_000
    });
    assert.equal(rA2.ok, true);
    assert.equal(rA2.quota.accountEmail, 'acct-a@example.com');
    assert.equal(rA2.quota.fiveHour.checkpointCount, 2, '切回账号 A 应无缝续接原周期检查点序列');
    assert.equal(rA2.quota.fiveHour.observedRequests, 4, '账号 A 应统计自身 4 次调用，严格排除中间账号 B 的 3 次调用');
    assert.equal(rA2.quota.fiveHour.observedCostUsd, 12);
    assert.equal(rA2.quota.fiveHour.usdPerPct, 3);
    assert.equal(rA2.quota.fiveHour.estimateUsd, 300);

    // 校验 readQuotaHistory 多账号清单、筛选及 CDP panel.getState 载荷透传
    const histAll = readQuotaHistory({ dataDir, now: t3 + 60_000 });
    assert.deepEqual(histAll.accounts.sort(), ['acct-a@example.com', 'acct-b@example.com']);
    assert.equal(histAll.cycles.length, 3);

    const histB = readQuotaHistory({ dataDir, accountEmail: 'acct-b@example.com', now: t3 + 60_000 });
    assert.equal(histB.cycles.length, 1);
    assert.equal(histB.cycles[0].active, false);
    assert.equal(histB.cycles[0].accountEmail, 'acct-b@example.com');

    const snap = readQuotaSamples({ dataDir, now: t3 + 60_000 });
    assert.equal(snap.accountEmail, 'acct-a@example.com');
  } finally {
    try { db?.close(); } catch { /* noop */ }
    setRuntimePricingRates(null);
    rmSync(appRoot, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('pricing-store: models.dev 解析、订阅制 $0 套餐过滤与主流模型提取', () => {
  const sampleCatalog = {
    'zhipuai-coding-plan': {
      models: {
        'glm-5.3': { cost: { input: 0, output: 0 } }
      }
    },
    'kimi-code-plan-global': {
      models: {
        'kimi-k3': { cost: { input: 0, output: 0 } }
      }
    },
    'xiaomi-token-plan-cn': {
      models: {
        'mimo-v2.5': { cost: { input: 0, output: 0 } }
      }
    },
    'my-coding-plan': {
      models: {
        'gpt-5.2': { cost: { input: 0, output: 0 } }
      }
    },
    openai: {
      models: {
        'gpt-5.2': { canonical_model_id: 'openai/gpt-5.2', cost: { input: 1.75, cache_read: 0.175, output: 14.0 } },
        'gpt-4o': { cost: { input: 2.5, cache_read: 1.25, output: 10.0 } },
        o3: { cost: { input: 2.0, output: 8.0 } },
        'broken-null': { cost: { input: null, output: 10.0 } }
      }
    },
    anthropic: {
      models: {
        'claude-sonnet-4-5-20250929': { canonical_model_id: 'anthropic/claude-sonnet-4-5', cost: { input: 3.0, cache_read: 0.3, output: 15.0 } }
      }
    },
    google: {
      models: {
        'gemini-2.5-pro': { canonical_model_id: 'google/gemini-2.5-pro', cost: { input: 1.25, cache_read: 0.3125, output: 10.0 } },
        'gemini-2.5-flash': { canonical_model_id: 'google/gemini-2.5-flash', cost: { input: 0.15, cache_read: 0.0375, output: 0.6 } }
      }
    },
    deepseek: {
      models: {
        'deepseek-chat': { cost: { input: 0.27, cache_read: 0.07, output: 1.1 } },
        'deepseek-v3.2': { cost: { input: 0.28, cache_read: 0.028, output: 0.42 } }
      }
    },
    alibaba: {
      models: {
        'qwen3-max': { cost: { input: 1.2, cache_read: 0.24, output: 6.0 } }
      }
    },
    moonshotai: {
      models: {
        'kimi-k3': { canonical_model_id: 'moonshotai/kimi-k3', cost: { input: 0.6, cache_read: 0.15, output: 2.5 } }
      }
    },
    zhipuai: {
      models: {
        'glm-4.5': { cost: { input: 0.55, cache_read: 0.11, output: 2.0 } }
      }
    }
  };

  const parsed = parseModelsDevCatalog(sampleCatalog, '2026-12-02');
  assert.equal(parsed.some((r) => String(r.provider).includes('-plan')), false, '所有订阅制套餐分支必须被跳过');
  assert.equal(parsed.some((r) => r.model === 'broken-null'), false, '无效 null 单价条目必须被跳过');

  const o3 = parsed.find((r) => r.provider === 'openai' && r.model === 'o3');
  assert.deepEqual(
    { input: o3.input, cache: o3.cache, output: o3.output, source: o3.source },
    { input: 2.0, cache: 2.0, output: 8.0, source: MODELS_DEV_PRICING_SOURCE }
  );

  // 支持传入 JSON 字符串并在畸形输入下 Fail-Open
  assert.equal(parseModelsDevCatalog(JSON.stringify(sampleCatalog), '2026-12-02').length, parsed.length);
  assert.deepEqual(parseModelsDevCatalog('{invalid-json'), []);
  assert.deepEqual(parseModelsDevCatalog(null), []);
  assert.deepEqual(parseModelsDevCatalog([]), []);
});

test('pricing-store: lookupRateInList 8 级回退匹配与 Google/Partner 官方优先覆盖', () => {
  const modelsDevRates = parseModelsDevCatalog({
    openai: {
      models: {
        'gpt-5.2': { canonical_model_id: 'openai/gpt-5.2', cost: { input: 1.75, cache_read: 0.175, output: 14.0 } },
        'gpt-4o': { cost: { input: 2.5, cache_read: 1.25, output: 10.0 } }
      }
    },
    anthropic: {
      models: {
        'claude-sonnet-4-5-20250929': { canonical_model_id: 'anthropic/claude-sonnet-4-5', cost: { input: 3.0, cache_read: 0.3, output: 15.0 } },
        'claude-opus-5-5': { cost: { input: 99.0, cache_read: 9.0, output: 199.0 } }
      }
    },
    google: {
      models: {
        'gemini-4-neon': { cost: { input: 88.0, cache_read: 8.8, output: 188.0 } },
        'gemini-2.5-pro': { cost: { input: 1.25, cache_read: 0.3125, output: 10.0 } },
        'gemini-2.5-flash': { cost: { input: 0.15, cache_read: 0.0375, output: 0.6 } }
      }
    },
    'google-vertex': {
      models: {
        'gemini-2.5-flash': { cost: { input: 0.18, cache_read: 0.045, output: 0.72 } }
      }
    },
    'cloudflare-ai-gateway': {
      models: {
        'anthropic/claude-fable-5': { cost: { input: 5.0, cache_read: 0.5, output: 25.0 } }
      }
    },
    deepseek: {
      models: {
        'deepseek-v3.2': { cost: { input: 0.28, cache_read: 0.028, output: 0.42 } }
      }
    },
    alibaba: {
      models: {
        'qwen3-max': { cost: { input: 1.2, cache_read: 0.24, output: 6.0 } }
      }
    },
    moonshotai: {
      models: {
        'kimi-k3': { canonical_model_id: 'moonshotai/kimi-k3', cost: { input: 0.6, cache_read: 0.15, output: 2.5 } }
      }
    },
    openrouter: {
      models: {
        'moonshotai/kimi-k3': { canonical_model_id: 'moonshotai/kimi-k3', cost: { input: 0.75, cache_read: 0.2, output: 3.0 } },
        'partner-a/consensus-model': { cost: { input: 1.0, cache_read: 0.1, output: 2.0 } },
        'partner-a/conflict-model': { cost: { input: 1.0, cache_read: 0.1, output: 2.0 } }
      }
    },
    azure: {
      models: {
        'consensus-model': { cost: { input: 1.0, cache_read: 0.1, output: 2.0 } },
        'conflict-model': { cost: { input: 1.5, cache_read: 0.15, output: 3.0 } }
      }
    },
    zhipuai: {
      models: {
        'glm-4.5': { cost: { input: 0.55, cache_read: 0.11, output: 2.0 } }
      }
    }
  }, '2026-12-02');

  const combined = [...DEFAULT_PRICING_RATES, ...modelsDevRates];

  // 0) Google 官方与 Vertex Partner 始终优先覆盖 models.dev 冲突条目
  assert.deepEqual(lookupRateInList('Gemini 4 Neon (XHigh)', combined), { input: 3.0, cache: 0.15, output: 15.0 });
  assert.deepEqual(lookupRateInList('google-vertex/gemini-4-neon', combined), { input: 3.0, cache: 0.15, output: 15.0 });
  assert.deepEqual(lookupRateInList('claude-opus-5-5-high', combined), { input: 4.0, cache: 0.2, output: 20.0 });

  // 1) direct
  assert.deepEqual(lookupRateInList('gpt-5.2', combined, { provider: 'openai' }), { input: 1.75, cache: 0.175, output: 14.0 });

  // 2) branch-suffix（网关分支后缀）
  assert.deepEqual(
    lookupRateInList('claude-fable-5', combined, { provider: 'cloudflare-ai-gateway' }),
    { input: 5.0, cache: 0.5, output: 25.0 }
  );

  // 3) branch-normalized（区域前缀、版本后缀、日期后缀、点号与思考强度规范化）
  assert.deepEqual(
    lookupRateInList('us.anthropic.claude-sonnet-4-5-20250929-v1:0', combined),
    { input: 3.0, cache: 0.3, output: 15.0 }
  );
  assert.deepEqual(
    lookupRateInList('Claude Sonnet 4.5 (XHigh)', combined),
    { input: 3.0, cache: 0.3, output: 15.0 }
  );
  assert.deepEqual(
    lookupRateInList('openai/gpt-4o-2024-11-20', combined),
    { input: 2.5, cache: 1.25, output: 10.0 }
  );
  assert.deepEqual(
    lookupRateInList('accounts/fireworks/models/deepseek-v3.2@20250324', combined),
    { input: 0.28, cache: 0.028, output: 0.42 }
  );

  // 4) provider-alias（codex -> openai, google-vertex -> google, kimi-coding -> moonshotai）
  assert.deepEqual(lookupRateInList('codex/gpt-5.2', combined), { input: 1.75, cache: 0.175, output: 14.0 });
  assert.deepEqual(lookupRateInList('gpt-5.2', combined, { provider: 'codex' }), { input: 1.75, cache: 0.175, output: 14.0 });
  assert.deepEqual(lookupRateInList('google-vertex/gemini-2.5-pro', combined), { input: 1.25, cache: 0.3125, output: 10.0 });
  assert.deepEqual(lookupRateInList('kimi-k3', combined, { provider: 'kimi-coding' }), { input: 0.6, cache: 0.15, output: 2.5 });

  // 5) org-branch（自带直连分店优先于别名）
  assert.deepEqual(lookupRateInList('google-vertex/gemini-2.5-flash', combined), { input: 0.18, cache: 0.045, output: 0.72 });

  // 6) canonical-maker（网关挂牌通过 canonical_model_id 回溯原厂定价）
  assert.deepEqual(lookupRateInList('kimi-k3', combined), { input: 0.6, cache: 0.15, output: 2.5 });

  // 7) family 前缀匹配（qwen3-max 不误切 -max、glm-4.5、deepseek-v3-2、gemini-2.5-pro）
  assert.deepEqual(lookupRateInList('Qwen3 Max (High)', combined), { input: 1.2, cache: 0.24, output: 6.0 });
  assert.deepEqual(lookupRateInList('glm-4.5', combined), { input: 0.55, cache: 0.11, output: 2.0 });
  assert.deepEqual(lookupRateInList('deepseek-v3-2', combined), { input: 0.28, cache: 0.028, output: 0.42 });
  assert.deepEqual(lookupRateInList('gemini-2.5-pro', combined), { input: 1.25, cache: 0.3125, output: 10.0 });

  // 8) index 一致性兜底与歧义/未知拒绝
  assert.deepEqual(lookupRateInList('consensus-model', combined), { input: 1.0, cache: 0.1, output: 2.0 });
  assert.equal(lookupRateInList('conflict-model', combined), null, '多承运方价格分歧时不得盲猜');
  assert.equal(lookupRateInList('claude-sonnet-4-5', combined, { provider: 'openai' }), null, '单厂商分支不得借用友商价格');
  assert.equal(lookupRateInList('acme-private-model-2099', combined), null);
  assert.equal(lookupRateInList('glm-5.3-highspeed', combined), null);
});

test('pricing-store: models.dev 在线同步落盘、离线保留与两源隔离 Fail-Open', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-modelsdev-sync-'));
  try {
    setRuntimePricingRates(null);
    const t0 = Date.parse('2026-12-02T03:00:00Z');
    let devOnline = true;

    const fetcher = async (url) => {
      const s = String(url);
      if (s.includes('aistudio.google.com')) {
        return {
          ok: true,
          status: 200,
          text: async () => [
            '## Gemini 4 Neon {#id="gemini-4-neon"}',
            '{% tab title="Standard" %}',
            '* Input price\n  $3.00',
            '---',
            '* Output price\n  $15.00',
            '---',
            '* Context caching price\n  $0.15',
            '{% /tab %}'
          ].join('\n')
        };
      }
      if (s.includes('cloud.google.com')) {
        return {
          ok: true,
          status: 200,
          text: async () => '<h3>Claude Opus 5.5</h3> Input $4.00 Output $20.00 Cache Hit $0.20'
        };
      }
      if (!devOnline) {
        throw new Error('models.dev unreachable');
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          deepseek: {
            models: {
              'deepseek-chat': { cost: { input: 0.27, cache_read: 0.07, output: 1.1 } }
            }
          },
          google: {
            models: {
              'gemini-4-neon': { cost: { input: 99.0, cache_read: 9.9, output: 99.0 } }
            }
          }
        })
      };
    };

    const okRes = await refreshPricingCache({ dataDir, fetcher, now: t0 });
    assert.equal(okRes.ok, true);
    assert.equal(hasKnownModelPricing('deepseek-chat'), true);
    assert.deepEqual(getModelPricing('deepseek-chat'), { input: 0.27, cache: 0.07, output: 1.1 });
    assert.deepEqual(getModelPricing('Gemini 4 Neon (High)'), { input: 3.0, cache: 0.15, output: 15.0 }, '官方定价优先于 models.dev');

    // models.dev 后续宕机时，前两源刷新仍成功且已缓存的 models.dev 条目不丢失
    devOnline = false;
    const partialRes = await refreshPricingCache({
      dataDir,
      fetcher,
      force: true,
      now: t0 + DEFAULT_PRICING_TTL_MS + 1000
    });
    assert.equal(partialRes.ok, true);
    assert.equal(hasKnownModelPricing('deepseek-chat'), true);

    // 新建空目录且首次即遇 models.dev 故障时，前两源依然正常落盘生效
    const freshDir = mkdtempSync(join(tmpdir(), 'tg-modelsdev-failopen-'));
    try {
      const failDevRes = await refreshPricingCache({ dataDir: freshDir, fetcher, now: t0 });
      assert.equal(failDevRes.ok, true);
      assert.equal(failDevRes.cache.status, 'live');
      assert.equal(hasKnownModelPricing('Gemini 4 Neon (High)'), true);
    } finally {
      rmSync(freshDir, { recursive: true, force: true });
    }
  } finally {
    setRuntimePricingRates(null);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('models: resolveModelPricingInfo、strictUnpriced 与跨 until 日期自动切换 next 费率', () => {
  setRuntimePricingRates(null);

  // 1) 内置目录 / 历史目录 / Partner / 家族关键词 vs 未知模型
  const neonInfo = resolveModelPricingInfo('Gemini 4 Neon (XHigh)');
  assert.deepEqual(neonInfo, {
    pricing: { input: 3.0, cache: 0.15, output: 15.0 },
    known: true,
    source: 'catalog',
    isFallback: false
  });

  const argonInfo = resolveModelPricingInfo('Orchestrator (Argon)');
  assert.equal(argonInfo.known, true);
  assert.equal(argonInfo.isFallback, false);
  assert.equal(argonInfo.source, 'gemini_family');
  assert.equal(argonInfo.pricing.input, 4.0);

  const partnerInfo = resolveModelPricingInfo('claude-sonnet-5-5-high');
  assert.equal(partnerInfo.known, true);
  assert.equal(partnerInfo.isFallback, false);
  assert.equal(partnerInfo.source, 'partner');

  for (const unknownModel of ['acme-private-model-2099', 'deepseek-flash', '', 'auto']) {
    const info = resolveModelPricingInfo(unknownModel);
    assert.deepEqual(info, {
      pricing: null,
      known: false,
      source: 'unknown',
      isFallback: true
    });
  }

  // 2) strictUnpriced = true 未知模型返回 unpriced: true 且费用为 0；false 时保持回落 Neon 兼容行为
  assert.deepEqual(
    estimateUsageCostUsd({
      inputTokens: 1_000_000,
      cacheReadTokens: 500_000,
      outputTokens: 200_000,
      model: 'acme-private-model-2099',
      strictUnpriced: true
    }),
    { inputUsd: 0, cacheUsd: 0, outputUsd: 0, totalUsd: 0, unpriced: true }
  );
  assert.deepEqual(
    estimateUsageCostUsd({
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      model: 'acme-private-model-2099',
      strictUnpriced: true
    }),
    { inputUsd: 0, cacheUsd: 0, outputUsd: 0, totalUsd: 0, unpriced: true }
  );
  assert.deepEqual(
    estimateUsageCostUsd({
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      outputTokens: 0,
      model: 'acme-private-model-2099'
    }),
    { inputUsd: 3, cacheUsd: 0, outputUsd: 0, totalUsd: 3 }
  );

  // 3) 跨 until 日期自动切换 next 计划调价（覆盖 getModelPricing / estimateUsageCostUsd / estimateColdStartCostUsd）
  const scheduledRates = [
    {
      model: 'gemini-4-carbon',
      input: 2.0,
      cache: 0.1,
      output: 10.0,
      until: '2026-12-01',
      next: { input: 4.0, cache: 0.2, output: 20.0 },
      source: OFFICIAL_PRICING_SOURCE,
      verifiedAt: '2026-11-15'
    }
  ];

  assert.deepEqual(
    getModelPricing('Gemini 4 Carbon (High)', { rates: scheduledRates, date: '2026-11-30', pricingMode: 'promo' }),
    { input: 2.0, cache: 0.1, output: 10.0 }
  );
  assert.deepEqual(
    getModelPricing('Gemini 4 Carbon (High)', { rates: scheduledRates, date: '2026-12-01', pricingMode: 'promo' }),
    { input: 4.0, cache: 0.2, output: 20.0 }
  );
  assert.deepEqual(
    getModelPricing('Gemini 4 Carbon (High)', { rates: scheduledRates, date: '2026-11-30', pricingMode: 'standard' }),
    { input: 4.0, cache: 0.2, output: 20.0 }
  );

  assert.equal(
    estimateUsageCostUsd({
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      outputTokens: 0,
      model: 'Gemini 4 Carbon (High)',
      rates: scheduledRates,
      date: '2026-11-30',
      strictUnpriced: true
    }).totalUsd,
    2
  );
  assert.equal(
    estimateUsageCostUsd({
      inputTokens: 1_000_000,
      cacheReadTokens: 0,
      outputTokens: 0,
      model: 'Gemini 4 Carbon (High)',
      rates: scheduledRates,
      date: '2026-12-01',
      strictUnpriced: true
    }).totalUsd,
    4
  );

  assert.deepEqual(
    estimateColdStartCostUsd(1_000_000, 'Gemini 4 Carbon (High)', { rates: scheduledRates, date: '2026-11-30' }),
    { uncachedUsd: 2, cachedUsd: 0.1, extraWasteUsd: 1.9 }
  );
  assert.deepEqual(
    estimateColdStartCostUsd(1_000_000, 'Gemini 4 Carbon (High)', { rates: scheduledRates, date: '2026-12-01' }),
    { uncachedUsd: 4, cachedUsd: 0.2, extraWasteUsd: 3.8 }
  );
});

test('pricing-store R1 回归: Major-8 同分支同时含模型与带供应商前缀别名时按 normModel 优先精确命中', () => {
  const gatewayRates = parseModelsDevCatalog({
    openrouter: {
      models: {
        'gpt-5.2': { cost: { input: 1.75, cache_read: 0.175, output: 14.0 } },
        'azure/gpt-5.2': { cost: { input: 2.2, cache_read: 0.22, output: 16.0 } }
      }
    },
    openai: {
      models: {
        'gpt-5.2': { cost: { input: 1.75, cache_read: 0.175, output: 14.0 } },
        'azure/gpt-5.2': { cost: { input: 2.2, cache_read: 0.22, output: 16.0 } }
      }
    }
  }, '2026-12-02');

  assert.deepEqual(
    lookupRateInList('gpt-5.2-2025-12-11', gatewayRates, { provider: 'openrouter' }),
    { input: 1.75, cache: 0.175, output: 14.0 }
  );
  assert.deepEqual(
    lookupRateInList('gpt-5.2-2025-12-11', gatewayRates),
    { input: 1.75, cache: 0.175, output: 14.0 }
  );
});

test('pricing-store & models 终审回归: Major-1 org+effort / Major-2 双区单厂商隔离 / Major-3 3P防误归Gemini与原型键防护', () => {
  setRuntimePricingRates(null);
  const devRates = parseModelsDevCatalog({
    openai: {
      models: {
        'gpt-5.2': { cost: { input: 1.75, cache_read: 0.175, output: 14.0 } }
      }
    },
    anthropic: {
      models: {
        'claude-sonnet-4-5': { cost: { input: 3.0, cache_read: 0.3, output: 15.0 } }
      }
    },
    deepseek: {
      models: {
        'deepseek-v3.2': { cost: { input: 0.28, cache_read: 0.028, output: 0.42 } }
      }
    },
    alibaba: {
      models: {
        'qwen3-max': { cost: { input: 1.2, cache_read: 0.24, output: 6.0 } },
        qwen3: { cost: { input: 0.4, cache_read: 0.08, output: 1.6 } }
      }
    },
    zhipuai: {
      models: {
        'glm-4.5': { cost: { input: 0.55, cache_read: 0.11, output: 2.0 } }
      }
    },
    moonshotai: {
      models: {
        'kimi-k3': { cost: { input: 0.6, cache_read: 0.15, output: 2.5 } }
      }
    },
    minimax: {
      models: {
        'minimax-m2': { cost: { input: 0.3, cache_read: 0.03, output: 1.2 } }
      }
    },
    openrouter: {
      models: {
        'openai/gpt-5.2': { canonical_model_id: 'openai/gpt-5.2', cost: { input: 1.75, cache_read: 0.175, output: 14.0 } },
        'anthropic/claude-sonnet-4-5': { canonical_model_id: 'anthropic/claude-sonnet-4-5', cost: { input: 3.0, cache_read: 0.3, output: 15.0 } }
      }
    }
  }, '2026-12-02');

  // Major-1: 带 effort 后缀的 org 前缀单厂商模型命中，且 rawForm 严格优先于 strippedForm，跨厂仍拒绝
  assert.deepEqual(lookupRateInList('openai/gpt-5.2-high', devRates), { input: 1.75, cache: 0.175, output: 14.0 });
  assert.deepEqual(lookupRateInList('deepseek/deepseek-v3.2-xhigh', devRates), { input: 0.28, cache: 0.028, output: 0.42 });
  assert.deepEqual(lookupRateInList('us.anthropic.claude-sonnet-4-5-20250929-high', devRates), { input: 3.0, cache: 0.3, output: 15.0 });
  assert.deepEqual(lookupRateInList('alibaba/qwen3-max', devRates), { input: 1.2, cache: 0.24, output: 6.0 });
  assert.equal(lookupRateInList('openai/claude-sonnet-4-5-high', devRates), null);

  // Major-2: 双区单厂商（zhipuai/alibaba/moonshotai/minimax）及 openai 不得借用友商定价
  for (const prov of ['zhipuai', 'alibaba', 'moonshotai', 'minimax', 'openai']) {
    assert.equal(
      lookupRateInList('claude-sonnet-4-5', devRates, { provider: prov }),
      null,
      `单厂商 ${prov} 不得跨厂命中 Anthropic 定价`
    );
  }
  assert.deepEqual(
    lookupRateInList('claude-sonnet-4-5', devRates, { provider: 'openrouter' }),
    { input: 3.0, cache: 0.3, output: 15.0 }
  );

  // Major-3: 非 Google org/provider 不得误落 Gemini；无 org/无 provider 内部代号保留；原型敏感键拒绝
  for (const [m, opts] of [
    ['stepfun/step-1-flash', undefined],
    ['bytedance/doubao-1.5-flash', undefined],
    ['doubao-flash', { provider: 'bytedance' }]
  ]) {
    assert.deepEqual(
      resolveModelPricingInfo(m, opts),
      { pricing: null, known: false, source: 'unknown', isFallback: true }
    );
  }
  const argonInfo = resolveModelPricingInfo('Orchestrator (Argon)');
  assert.equal(argonInfo.known, true);
  assert.equal(argonInfo.source, 'gemini_family');

  assert.equal(lookupRateInList('unknown-proto-model', devRates, { provider: 'constructor' }), null);
  assert.equal(lookupRateInList('unknown-proto-model', devRates, { provider: 'toString' }), null);
  assert.equal(lookupRateInList('constructor/unknown-proto-model', devRates), null);

  assert.deepEqual(
    parseModelsDevCatalog({
      ' __proto__ ': { models: { 'bad-m': { cost: { input: 1, output: 2 } } } },
      Constructor: { models: { 'bad-m2': { cost: { input: 1, output: 2 } } } },
      openai: {
        models: {
          ' __proto__ ': { cost: { input: 1, output: 2 } },
          Prototype: { cost: { input: 1, output: 2 } }
        }
      }
    }, '2026-12-02'),
    []
  );
});

test('pricing-store: 解析新版 AI Studio Markdown HTML 表格（含计划调价、存储费剥离、多模态文本优先与 200k 阶梯跳过）', () => {
  const modernMarkdown = [
    '> ## AI Agent Context',
    '> - Full documentation index: https://aistudio.google.com/llms.txt',
    '',
    '# Gemini Developer API pricing',
    '',
    '## Gemini Carbon {#gemini-4-carbon}',
    '',
    '*[`gemini-4-carbon`](/docs/models/gemini-4-carbon)*',
    '',
    'Standard',
    '',
    '<table><thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr></thead>',
    '<tbody>',
    '<tr><th>Input price</th><th>Not available</th><th>$4.00</th></tr>',
    '<tr><td>Output price (including thinking tokens)</td><td>Not available</td><td>$20.00</td></tr>',
    '<tr><td>Context caching price</td><td>Not available</td><td>$0.20   \nImplicit caching only.</td></tr>',
    '</tbody></table>',
    '',
    'Batch',
    '',
    '<table><thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr></thead>',
    '<tbody>',
    '<tr><th>Input price</th><th>Not available</th><th>$2.00</th></tr>',
    '<tr><td>Output price</td><td>Not available</td><td>$10.00</td></tr>',
    '<tr><td>Context caching price</td><td>Not available</td><td>$0.10</td></tr>',
    '</tbody></table>',
    '',
    '## Gemini Helium {#gemini-helium}',
    '',
    '*[`gemini-helium`](/docs/models/gemini-helium)*',
    '',
    'Standard',
    '',
    '<table><thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr></thead>',
    '<tbody>',
    '<tr><th>Input price</th><th>Free of charge</th><th>$1.50</th></tr>',
    '<tr><td>Output price (including thinking tokens)</td><td>Free of charge</td><td>$7.50</td></tr>',
    '<tr><td>Context caching price</td><td>Free of charge</td><td>$0.075 Implicit caching only.</td></tr>',
    '</tbody></table>',
    '',
    '## Gemini 3.8 Flash {#gemini-3.8-flash}',
    '',
    '*[`gemini-3.8-flash`](/docs/models/gemini-3.8-flash)*',
    '',
    'Standard',
    '',
    '<table><thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr></thead>',
    '<tbody>',
    '<tr><th>Input price</th><th>Free of charge</th><th>$0.75 through December 31, 2026.\n$1.50 starting January 1, 2027.</th></tr>',
    '<tr><td>Output price (including thinking tokens)</td><td>Free of charge</td><td>$3.75 through December 31, 2026.\n$7.50 starting January 1, 2027.</td></tr>',
    '<tr><td>Context caching price</td><td>Free of charge</td><td>$0.075 through December 31, 2026.\n$0.15 starting January 1, 2027.\n$0.50 / 1,000,000 tokens per hour (storage price) through December 31, 2026.\n$1.00 / 1,000,000 tokens per hour (storage price) starting January 1, 2027.</td></tr>',
    '</tbody></table>',
    '',
    '## Gemini 3.1 Flash-Lite {#gemini-3.1-flash-lite}',
    '',
    '*[`gemini-3.1-flash-lite`](/docs/models/gemini-3.1-flash-lite)*',
    '',
    'Standard',
    '',
    '<table><thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr></thead>',
    '<tbody>',
    '<tr><th>Input price</th><th>Free of charge</th><th>$0.25 (text / image / video)\n$0.50 (audio)</th></tr>',
    '<tr><td>Output price (including thinking tokens)</td><td>Free of charge</td><td>$1.50</td></tr>',
    '<tr><td>Context caching price</td><td>Not available</td><td>$0.025 (text / image / video)\n$0.05 (audio)\n$1.00 / 1,000,000 tokens per hour (storage price)</td></tr>',
    '</tbody></table>',
    '',
    '## Gemini 3.1 Pro Preview {#gemini-3.1-pro-preview}',
    '',
    '*[`gemini-3.1-pro-preview`](/docs/models/gemini-3.1-pro-preview) and [`gemini-3.1-pro-preview-customtools`](/docs/models/gemini-3.1-pro-preview#customtools)*',
    '',
    'Standard',
    '',
    '<table><thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr></thead>',
    '<tbody>',
    '<tr><th>Input price</th><th>Not available</th><th>$2.00, prompts <= 200k tokens\n$4.00, prompts > 200k tokens</th></tr>',
    '<tr><td>Output price</td><td>Not available</td><td>$12.00, prompts <= 200k tokens\n$18.00, prompts > 200k</td></tr>',
    '<tr><td>Context caching price</td><td>Not available</td><td>$0.20, prompts <= 200k tokens\n$0.40, prompts > 200k\n$4.50 / 1,000,000 tokens per hour (storage price)</td></tr>',
    '</tbody></table>',
    '',
    '## Gemini Dual Preview {#gemini-dual-preview}',
    '',
    '*[`gemini-dual-a`](/docs/models/gemini-dual-a) and [`gemini-dual-b`](/docs/models/gemini-dual-b)*',
    '',
    'Standard',
    '',
    '<table><thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr></thead>',
    '<tbody>',
    '<tr><th>Input price</th><th>Free</th><th>$1.10.</th></tr>',
    '<tr><td>Output price</td><td>Free</td><td>$5.50.</td></tr>',
    '<tr><td>Context caching price</td><td>Free</td><td>$0.11.</td></tr>',
    '</tbody></table>',
    '',
    '## Gemini Spaced Modality {#gemini-spaced-modality}',
    '',
    '*[`gemini-spaced-modality`](/docs/models/gemini-spaced-modality)*',
    '',
    'Standard',
    '',
    '<table><thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr></thead>',
    '<tbody>',
    '<tr><th>Input price</th><th>Free</th><th>$0.25 (text)\n$0.50 (image / video)</th></tr>',
    '<tr><td>Output price</td><td>Free</td><td>$1.50</td></tr>',
    '<tr><td>Context caching price</td><td>Free</td><td>$0.025 (text)\n$0.05 (image / video)</td></tr>',
    '</tbody></table>',
    '',
    '## Gemini Tiered Scheduled {#gemini-tiered-scheduled}',
    '',
    '*[`gemini-tiered-scheduled`](/docs/models/gemini-tiered-scheduled)*',
    '',
    'Standard',
    '',
    '<table><thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr></thead>',
    '<tbody>',
    '<tr><th>Input price</th><th>Not available</th><th>$2.00, prompts <= 200k tokens\n$4.00, prompts > 200k tokens</th></tr>',
    '<tr><td>Output price</td><td>Not available</td><td>$12.00, prompts <= 200k tokens\n$18.00, prompts > 200k tokens</td></tr>',
    '<tr><td>Context caching price</td><td>Not available</td><td>$0.20 through December 31, 2026.\n$0.40 starting January 1, 2027.</td></tr>',
    '</tbody></table>',
    '',
    '## Gemini Transcribe 1 {#gemini-transcribe-1}',
    '',
    '*[`gemini-transcribe-1`](/docs/models/gemini-transcribe-1)*',
    '',
    'Standard',
    '',
    '<table><thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr></thead>',
    '<tbody>',
    '<tr><th>Input price</th><th>Free</th><th>$1.25 or $0.0019/min (audio)</th></tr>',
    '<tr><td>Output price</td><td>Free</td><td>$7.50 or $0.0013/min (text)</td></tr>',
    '<tr><td>Context caching price</td><td>Free</td><td>$0.12</td></tr>',
    '</tbody></table>',
    '',
    '## Gemini Decision 2 {#gemini-decision-2}',
    '',
    '*[`gemini-decision-2`](/docs/models/gemini-decision-2)*',
    '',
    'Standard',
    '',
    '<table><thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per 1M tokens in USD</th></tr></thead>',
    '<tbody>',
    '<tr><th>Input price</th><th>Free</th><th>$0.10</th></tr>',
    '<tr><td>Output price</td><td>Not applicable</td><td>Not applicable</td></tr>',
    '<tr><td>Context caching price</td><td>Not available</td><td>Not available</td></tr>',
    '</tbody></table>',
    '',
    '## Lyria 4 {#lyria-4}',
    '',
    '*[`lyria-4`](/docs/models/lyria-4)*',
    '',
    'Standard',
    '',
    '<table><thead><tr><th>Feature</th><th>Free Tier</th><th>Paid Tier, per request in USD</th></tr></thead>',
    '<tbody>',
    '<tr><th>Input price</th><th>Not available</th><th>$0.10 per song</th></tr>',
    '<tr><td>Output price</td><td>Not available</td><td>$0.10 per song</td></tr>',
    '<tr><td>Context caching price</td><td>Not available</td><td>$0.01 per song</td></tr>',
    '</tbody></table>'
  ].join('\n');

  const rates = parseOfficialPricingMarkdown(modernMarkdown, '2026-12-19');
  const byModel = new Map(rates.map((r) => [r.model, r]));

  assert.deepEqual(
    [...byModel.keys()].sort(),
    ['gemini-3.1-flash-lite', 'gemini-3.8-flash', 'gemini-4-carbon', 'gemini-dual-a', 'gemini-dual-b', 'gemini-helium', 'gemini-spaced-modality']
  );

  // 句末句号 ($1.10.) 与带空格的 (image / video) 模态标注应准确解析
  assert.deepEqual(
    { input: byModel.get('gemini-dual-a').input, cache: byModel.get('gemini-dual-a').cache, output: byModel.get('gemini-dual-a').output },
    { input: 1.1, cache: 0.11, output: 5.5 }
  );
  assert.deepEqual(
    { input: byModel.get('gemini-spaced-modality').input, cache: byModel.get('gemini-spaced-modality').cache, output: byModel.get('gemini-spaced-modality').output },
    { input: 0.25, cache: 0.025, output: 1.5 }
  );
  // 同时含 <= 200k 阶梯与 starting 调价日期的模型必须跳过，绝不可把 > 200k 阶梯价错写为 next
  assert.equal(byModel.has('gemini-tiered-scheduled'), false);

  // Carbon 应取 Standard ($4/$20/$0.2)，而非 Batch ($2/$10/$0.1)
  assert.deepEqual(
    { input: byModel.get('gemini-4-carbon').input, cache: byModel.get('gemini-4-carbon').cache, output: byModel.get('gemini-4-carbon').output },
    { input: 4, cache: 0.2, output: 20 }
  );
  assert.deepEqual(
    { input: byModel.get('gemini-helium').input, cache: byModel.get('gemini-helium').cache, output: byModel.get('gemini-helium').output },
    { input: 1.5, cache: 0.075, output: 7.5 }
  );
  // 3.8 Flash 应正确剥离 per hour 存储价并解析 2027-01-01 计划调价
  const flash38 = byModel.get('gemini-3.8-flash');
  assert.equal(flash38.until, '2027-01-01');
  assert.deepEqual({ input: flash38.input, cache: flash38.cache, output: flash38.output }, { input: 0.75, cache: 0.075, output: 3.75 });
  assert.deepEqual(flash38.next, { input: 1.5, cache: 0.15, output: 7.5 });

  // 3.1 Flash-Lite 应优先提取 text 模态价格且剥离存储价
  const lite31 = byModel.get('gemini-3.1-flash-lite');
  assert.deepEqual({ input: lite31.input, cache: lite31.cache, output: lite31.output }, { input: 0.25, cache: 0.025, output: 1.5 });

  // 3.1 Pro Preview 的 prompts <= 200k / > 200k 应被识别为无日期阶梯并跳过（<= 不可被误剥为标签）
  assert.equal(byModel.has('gemini-3.1-pro-preview'), false);
  assert.equal(byModel.has('gemini-3.1-pro-preview-customtools'), false);
  // 非文本对话模型（transcribe/decision/lyria）应跳过
  assert.equal(byModel.has('gemini-transcribe-1'), false);
  assert.equal(byModel.has('gemini-decision-2'), false);
  assert.equal(byModel.has('lyria-4'), false);
});

test('pricing-store: 主源 parse_empty 时降级落盘副源、不推进主源 TTL 且准确上报主源告警', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-pricing-partial-'));
  try {
    setRuntimePricingRates(null);
    const t0 = Date.parse('2026-12-19T04:00:00Z');
    const partialFetcher = async (url) => {
      if (String(url).includes('aistudio.google.com')) {
        return { ok: true, status: 200, text: async () => '<h1>Unexpected layout without model tables</h1>' };
      }
      if (String(url).includes('models.dev')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            openai: {
              models: {
                'gpt-5.4-demo': {
                  canonical_model_id: 'openai/gpt-5.4-demo',
                  cost: { input: 2.25, cache_read: 0.225, output: 18.0 }
                }
              }
            }
          })
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => '<h3>Claude Opus 5.5</h3> Input $5.50 Output $27.50 Cache Hit $0.275'
      };
    };

    const res = await refreshPricingCache({ dataDir, fetcher: partialFetcher, now: t0 });
    assert.equal(res.ok, false);
    assert.equal(res.partial, true);
    assert.equal(res.reason, 'parse_empty');
    assert.equal(res.cache.checkedAtMs, 0, '主源失败时不得推进主源 checkedAtMs，确保下次非强制刷新仍重试主源');

    // 副源费率已持久化并注入运行期；但空白缓存下不得伪造主源 status='live' 或非零 lastOkAt
    const saved = JSON.parse(readFileSync(getPricingCachePath(dataDir), 'utf8'));
    assert.equal(saved.status, 'snapshot');
    assert.equal(saved.checkedAtMs, 0);
    assert.deepEqual(getModelPricing('GPT-5.4-Demo'), { input: 2.25, cache: 0.225, output: 18 });
    assert.deepEqual(getModelPricing('Claude Opus 5.5 (High)'), { input: 5.5, cache: 0.275, output: 27.5 });

    // 下次非强制刷新不会因为副源落盘而触发 fresh_cache 跳过主源，且 runtime-overview 不伪造 lastOkAt
    let officialRetryCount = 0;
    const retryFetcher = async (url) => {
      if (String(url).includes('aistudio.google.com')) {
        officialRetryCount += 1;
      }
      return partialFetcher(url);
    };
    const syncer = startPricingSync({
      dataDir,
      initialDelayMs: 60_000,
      fetcher: retryFetcher
    });
    try {
      const retryRes = await syncer.syncNow({ force: false, now: t0 + 60_000 });
      assert.equal(officialRetryCount, 1);
      assert.equal(retryRes.ok, false);
      assert.equal(retryRes.partial, true);
      const st = syncer.getStatus();
      assert.equal(st.lastError, 'parse_empty');
      assert.match(st.lastSummary, /主源异常（parse_empty），已更新副源/);

      const snap = buildServicesSnapshot({
        dataDir,
        workers: { pricingSync: syncer },
        now: t0 + 61_000
      });
      const pricingTask = snap.tasks.find((t) => t.id === 'pricingSync');
      assert.equal(pricingTask.status, 'error');
      assert.equal(pricingTask.lastOkAt, 0, '主源从未成功时不得借快照日期伪造 lastOkAt');
    } finally {
      syncer.stop();
    }
  } finally {
    setRuntimePricingRates(null);
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('models + pricing-store: gemini-helium 内置快照与无版本号短显示名优先命中动态权威价目', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-pricing-helium-'));
  try {
    setRuntimePricingRates(null);
    // 直接校验 DEFAULT_PRICING_RATES 与 hydrateRuntimePricing 中内置 gemini-helium 快照
    assert.deepEqual(
      lookupRateInList('Gemini Helium (High)', DEFAULT_PRICING_RATES),
      { input: 1.5, cache: 0.075, output: 7.5 }
    );
    const hydrated = hydrateRuntimePricing({ dataDir });
    assert.ok(hydrated.rates.some((r) => r.model === 'gemini-helium'));
    const hydratedHelium = resolveModelPricingInfo('Gemini 4 Helium (High)');
    assert.equal(hydratedHelium.source, OFFICIAL_PRICING_SOURCE);
    assert.deepEqual(hydratedHelium.pricing, { input: 1.5, cache: 0.075, output: 7.5 });

    setRuntimePricingRates(null);
    const offlineHelium = resolveModelPricingInfo('Gemini Helium (High)');
    assert.equal(offlineHelium.known, true);
    assert.deepEqual(offlineHelium.pricing, { input: 1.5, cache: 0.075, output: 7.5 });

    const offlineCarbonShort = resolveModelPricingInfo('Gemini Carbon (High)');
    assert.equal(offlineCarbonShort.known, true);
    assert.deepEqual(offlineCarbonShort.pricing, { input: 4, cache: 0.2, output: 20 });

    // 动态权威价更新后，无版本号短显示名及带日期/区域前后缀变体优先命中动态价；非 Google 网关/供应商隔离不误抢
    setRuntimePricingRates([
      { model: 'gemini-4-carbon', input: 4.5, cache: 0.25, output: 22.5, source: OFFICIAL_PRICING_SOURCE, verifiedAt: '2026-12-19' },
      { model: 'gemini-4-neon', input: 3.2, cache: 0.16, output: 16.0, source: OFFICIAL_PRICING_SOURCE, verifiedAt: '2026-12-19' },
      { model: 'gemini-4-hydrogen', input: 1.6, cache: 0.08, output: 8.0, source: OFFICIAL_PRICING_SOURCE, verifiedAt: '2026-12-19' },
      { model: 'gemini-helium', input: 1.7, cache: 0.085, output: 8.5, source: OFFICIAL_PRICING_SOURCE, verifiedAt: '2026-12-19' },
      { model: 'gemini-2.5-pro', input: 1.25, cache: 0.125, output: 10.0, source: OFFICIAL_PRICING_SOURCE, verifiedAt: '2026-12-19' },
      { model: 'gpt-5.2', provider: 'openai', input: 1.75, cache: 0.175, output: 14.0, source: MODELS_DEV_PRICING_SOURCE, verifiedAt: '2026-12-19' },
      { model: 'openrouter/gemini-carbon', provider: 'openrouter', input: 9.0, cache: 0.9, output: 45.0, source: MODELS_DEV_PRICING_SOURCE, verifiedAt: '2026-12-19' },
      { model: 'openrouter/gemini-2.5-pro', provider: 'openrouter', input: 6.0, cache: 0.6, output: 30.0, source: MODELS_DEV_PRICING_SOURCE, verifiedAt: '2026-12-19' }
    ]);

    const liveCarbon = resolveModelPricingInfo('Gemini Carbon (High)');
    assert.equal(liveCarbon.source, OFFICIAL_PRICING_SOURCE);
    assert.deepEqual(liveCarbon.pricing, { input: 4.5, cache: 0.25, output: 22.5 });

    const liveCarbonDated = resolveModelPricingInfo('global.gemini-carbon-2026-12-01');
    assert.equal(liveCarbonDated.source, OFFICIAL_PRICING_SOURCE);
    assert.deepEqual(liveCarbonDated.pricing, { input: 4.5, cache: 0.25, output: 22.5 });

    const liveNeon = resolveModelPricingInfo('Gemini Neon (XHigh)');
    assert.equal(liveNeon.source, OFFICIAL_PRICING_SOURCE);
    assert.deepEqual(liveNeon.pricing, { input: 3.2, cache: 0.16, output: 16.0 });

    const liveHydrogen = resolveModelPricingInfo('Gemini Hydrogen (Low)');
    assert.equal(liveHydrogen.source, OFFICIAL_PRICING_SOURCE);
    assert.deepEqual(liveHydrogen.pricing, { input: 1.6, cache: 0.08, output: 8.0 });

    const liveHelium = resolveModelPricingInfo('gemini-4-helium@default');
    assert.equal(liveHelium.source, OFFICIAL_PRICING_SOURCE);
    assert.deepEqual(liveHelium.pricing, { input: 1.7, cache: 0.085, output: 8.5 });

    // 非 Google 网关/供应商不得被 Google 短别名或无 org 权威价抢占（即使调用方未显式传 provider）
    const openrouterCarbon = resolveModelPricingInfo('openrouter/gemini-carbon', { provider: 'openrouter' });
    assert.equal(openrouterCarbon.source, MODELS_DEV_PRICING_SOURCE);
    assert.deepEqual(openrouterCarbon.pricing, { input: 9.0, cache: 0.9, output: 45.0 });

    const openrouterImplicitProv = resolveModelPricingInfo('openrouter/gemini-2.5-pro');
    assert.equal(openrouterImplicitProv.source, MODELS_DEV_PRICING_SOURCE);
    assert.deepEqual(openrouterImplicitProv.pricing, { input: 6.0, cache: 0.6, output: 30.0 });

    const openrouterUnlistedHelium = resolveModelPricingInfo('openrouter/gemini-helium');
    assert.equal(openrouterUnlistedHelium.known, false);

    const crossProviderCarbon = resolveModelPricingInfo('gemini-carbon', { provider: 'openai' });
    assert.equal(crossProviderCarbon.known, false);
  } finally {
    setRuntimePricingRates(null);
    rmSync(dataDir, { recursive: true, force: true });
  }
});
