import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import {
  DEFAULT_PRICING_TTL_MS,
  getPricingCachePath,
  hydrateRuntimePricing,
  lookupRateInList,
  parseOfficialPricingMarkdown,
  parsePartnerPricingHtml,
  readPricingCache,
  refreshPricingCache,
  resolveEffectiveRate,
  startPricingSync
} from '../src/core/pricing-store.mjs';
import {
  estimateUsageCostUsd,
  getModelPricing,
  hasKnownModelPricing,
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
    assert.equal(fetchCalls, 2);

    const saved = JSON.parse(readFileSync(getPricingCachePath(dataDir), 'utf8'));
    assert.equal(saved.status, 'live');
    assert.equal(hasKnownModelPricing('Gemini 5 Nova (High)'), true);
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
    assert.equal(fetchCalls, 2);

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
    assert.ok(readFileSync(getAccountTimelinePath({ dataDir }), 'utf8').includes('bob@example.com'));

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
