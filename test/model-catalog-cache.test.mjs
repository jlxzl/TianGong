import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  MAX_CATALOG_CACHE_BYTES,
  extractModelCatalogFromJson,
  getModelCatalogCachePath,
  maybeUpdateModelCatalog,
  readModelCatalogCache,
  resetModelCatalogCacheMemory
} from '../src/core/model-catalog-cache.mjs';
import {
  MODEL_CATALOG,
  composeModelId,
  estimateUsageCostUsd,
  formatModelLabel,
  getEffectiveCatalog,
  getEffectiveCatalogInfo,
  hasKnownModelPricing,
  isThirdPartyModel,
  isValidCatalogModelId,
  resolveModelPricingInfo
} from '../src/core/models.mjs';
import { sanitizeSettings } from '../src/core/settings.mjs';
import {
  fetchQuotaBucketsFromLs,
  resetCatalogExtractionState,
  sampleQuotaOnce,
  startQuotaSampler
} from '../src/core/quota-sampler.mjs';

test('model-catalog-cache: 动态模型提取（efforts 数组与后缀合并）及 models/settings 联动与定价隔离', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-catalog-sync-'));
  const prevPluginData = process.env.PLUGIN_DATA;
  try {
    resetModelCatalogCacheMemory();

    // 1) 未落盘时回退内置目录
    const initInfo = getEffectiveCatalogInfo({ dataDir: dir });
    assert.equal(initInfo.source, 'builtin');
    assert.equal(initInfo.fetchedAt, 0);
    assert.equal(initInfo.models.length, MODEL_CATALOG.length);

    // 2) efforts 数组格式提取
    const fromArray = extractModelCatalogFromJson({
      userStatus: {
        models: [
          {
            id: 'gemini-5-alpha',
            displayName: 'Gemini 5 Alpha',
            efforts: ['xhigh', 'low', 'invalid-level', 'high']
          }
        ]
      }
    }, { isThirdPartyFn: isThirdPartyModel, builtinCatalog: MODEL_CATALOG });

    assert.deepEqual(fromArray, [
      {
        id: 'gemini-5-alpha',
        label: 'Gemini 5 Alpha',
        efforts: ['low', 'high', 'xhigh']
      }
    ]);

    // 3) -xhigh / -high 后缀变体 + modelOrAlias.model 合并提取
    const fromVariants = extractModelCatalogFromJson({
      userStatus: {
        cascadeModelConfigData: {
          clientModelConfigs: [
            {
              label: 'Gemini 5 Alpha (XHigh)',
              modelId: 'gemini-5-alpha-xhigh'
            },
            {
              label: 'Gemini 5 Alpha (High)',
              modelOrAlias: { model: 'gemini-5-alpha-high' }
            }
          ]
        }
      }
    }, { isThirdPartyFn: isThirdPartyModel, builtinCatalog: MODEL_CATALOG });

    assert.deepEqual(fromVariants, [
      {
        id: 'gemini-5-alpha',
        label: 'Gemini 5 Alpha',
        efforts: ['high', 'xhigh']
      }
    ]);

    const saveRes = maybeUpdateModelCatalog(fromVariants, {
      dataDir: dir,
      source: 'ls',
      now: 1700000001000,
      builtinCatalog: MODEL_CATALOG
    });
    assert.deepEqual(saveRes, { updated: true, count: 1 });

    // 验证落盘文件无 UTF-8 BOM
    const cachePath = getModelCatalogCachePath({ dataDir: dir });
    const rawBuf = readFileSync(cachePath);
    assert.notDeepEqual([...rawBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);

    // 验证 getEffectiveCatalog / getEffectiveCatalogInfo / models 辅助函数
    const effective = getEffectiveCatalog({ dataDir: dir });
    assert.equal(effective.length, MODEL_CATALOG.length + 1);
    assert.ok(effective.some((m) => m.id === 'gemini-5-alpha' && m.label === 'Gemini 5 Alpha'));

    const info = getEffectiveCatalogInfo({ dataDir: dir });
    assert.equal(info.source, 'ls');
    assert.equal(info.fetchedAt, 1700000001000);
    assert.equal(info.models.length, MODEL_CATALOG.length + 1);

    assert.equal(isValidCatalogModelId('gemini-5-alpha-xhigh', { dataDir: dir }), true);
    assert.equal(isValidCatalogModelId('gemini-5-alpha-high', { dataDir: dir }), true);
    assert.equal(isValidCatalogModelId('gemini-5-alpha-low', { dataDir: dir }), false);
    assert.equal(composeModelId('gemini-5-alpha', 'xhigh', { dataDir: dir }), 'gemini-5-alpha-xhigh');
    assert.equal(composeModelId('gemini-5-alpha', 'low', { dataDir: dir }), 'gemini-5-alpha-high');
    assert.equal(formatModelLabel('gemini-5-alpha-xhigh', { dataDir: dir }), 'Gemini 5 Alpha (XHigh)');

    // 验证 settings.mjs sanitizeSettings 通过 PLUGIN_DATA 自动识别动态模型
    process.env.PLUGIN_DATA = dir;
    const sanitized = sanitizeSettings({
      modules: {
        quotaGuard: {
          modelRouting: {
            roles: {
              l1Core: 'gemini-5-alpha-xhigh',
              monitor: 'gemini-5-alpha-low'
            }
          }
        }
      }
    });
    assert.equal(sanitized.modules.quotaGuard.modelRouting.roles.l1Core, 'gemini-5-alpha-xhigh');
    assert.equal(sanitized.modules.quotaGuard.modelRouting.roles.monitor, 'gemini-4-hydrogen-low');

    // 验证未知动态模型绝不错误套用 Neon 定价
    assert.equal(hasKnownModelPricing('gemini-5-alpha'), false);
    assert.equal(resolveModelPricingInfo('gemini-5-alpha').known, false);
    assert.equal(resolveModelPricingInfo('gemini-5-alpha').pricing, null);
    assert.equal(
      estimateUsageCostUsd({ inputTokens: 1_000_000, model: 'gemini-5-alpha', strictUnpriced: true }).unpriced,
      true
    );
  } finally {
    if (prevPluginData === undefined) {
      delete process.env.PLUGIN_DATA;
    } else {
      process.env.PLUGIN_DATA = prevPluginData;
    }
    resetModelCatalogCacheMemory();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('model-catalog-cache: 同 ID 冲突严格保留内置条目，排除 3P、非法 ID、禁用项与深层循环引用并限制 64 条', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-catalog-filter-'));
  try {
    resetModelCatalogCacheMemory();

    // 构造循环引用与深度超限结构
    const deepLeaf = { id: 'gemini-5-too-deep', label: 'Too Deep' };
    let nested = deepLeaf;
    for (let i = 0; i < 15; i += 1) {
      nested = { child: nested };
    }
    const cyclic = { id: 'gemini-5-valid', displayName: 'Gemini 5 Valid', thinkingLevels: ['medium', 'xhigh'] };
    cyclic.self = cyclic;

    const extracted = extractModelCatalogFromJson({
      cyclic,
      nested,
      items: [
        { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
        { id: 'gpt-5.2-high', label: 'GPT 5.2 (High)' },
        { id: 'gemini-3p-proxy', label: 'Gemini 3P Proxy' },
        { id: 'gemini-via-claude', label: 'Claude via Gemini' },
        { id: 'gemini/bad-slash', label: 'Bad Slash' },
        { id: 'gemini bad space', label: 'Bad Space' },
        { id: 'other-model-1', label: 'Not Gemini' },
        { id: `gemini-${'a'.repeat(70)}`, label: 'Too Long' },
        { id: 'gemini-5-disabled', label: 'Disabled Model', disabled: true },
        { id: 'gemini-5-locked', label: 'Locked Model', locked: true },
        { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon' }, // 缺省 efforts 沿用 builtin 的 ['low','medium','high']
        { id: 'gemini-4-neon', label: 'Tampered Neon', efforts: ['low'] }
      ]
    }, { isThirdPartyFn: isThirdPartyModel, builtinCatalog: MODEL_CATALOG });

    const byId = new Map(extracted.map((m) => [m.id, m]));
    assert.equal(byId.has('gemini-5-valid'), true);
    assert.deepEqual(byId.get('gemini-5-valid').efforts, ['medium', 'xhigh']);
    assert.deepEqual(byId.get('gemini-4-carbon').efforts, ['low', 'medium', 'high']);
    assert.equal(byId.has('gemini-5-too-deep'), false);
    assert.equal(byId.has('claude-opus-5-5'), false);
    assert.equal(byId.has('gpt-5.2'), false);
    assert.equal(byId.has('gemini-3p-proxy'), false);
    assert.equal(byId.has('gemini-via-claude'), false);
    assert.equal(byId.has('gemini/bad-slash'), false);
    assert.equal(byId.has('gemini bad space'), false);
    assert.equal(byId.has('other-model-1'), false);
    assert.equal(byId.has('gemini-5-disabled'), false);
    assert.equal(byId.has('gemini-5-locked'), false);

    // 写入被篡改的内置同名模型，getEffectiveCatalog 必须严格保留内置条目
    maybeUpdateModelCatalog(extracted, { dataDir: dir, builtinCatalog: MODEL_CATALOG });
    const effective = getEffectiveCatalog({ dataDir: dir });
    const neon = effective.find((m) => m.id === 'gemini-4-neon');
    assert.equal(neon.label, 'Gemini 4 Neon');
    assert.deepEqual(neon.efforts, ['low', 'medium', 'high', 'xhigh']);
    assert.deepEqual(neon.pricing, { input: 3.0, cache: 0.15, output: 15.0 });

    // 超过 64 条时按 id 字典序排序并截断至 64 条
    const many = Array.from({ length: 70 }, (_, idx) => ({
      id: `gemini-9-m${String(70 - idx).padStart(2, '0')}`,
      label: `Gemini 9 M${70 - idx}`,
      efforts: ['high']
    }));
    const capped = extractModelCatalogFromJson({ many });
    assert.equal(capped.length, 64);
    assert.equal(capped[0].id, 'gemini-9-m01');
    assert.equal(capped[63].id, 'gemini-9-m64');
  } finally {
    resetModelCatalogCacheMemory();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('model-catalog-cache: BOM、超 64KB、损坏 JSON、非法 schemaVersion 返回 null 且不互相污染内存缓存', () => {
  const dirA = mkdtempSync(join(tmpdir(), 'tg-catalog-bad-a-'));
  const dirB = mkdtempSync(join(tmpdir(), 'tg-catalog-bad-b-'));
  try {
    resetModelCatalogCacheMemory();
    const pathA = getModelCatalogCachePath({ dataDir: dirA });
    const pathB = getModelCatalogCachePath({ dataDir: dirB });
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    // 1) 文件缺失
    assert.equal(readModelCatalogCache({ dataDir: dirA }), null);

    // 2) UTF-8 BOM 返回 null
    const validJson = JSON.stringify({
      schemaVersion: 1,
      fetchedAt: 100,
      source: 'ls',
      models: [{ id: 'gemini-5-bom', label: 'Gemini 5 BOM', efforts: ['high'] }]
    });
    writeFileSync(pathA, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(validJson, 'utf8')]));
    assert.equal(readModelCatalogCache({ dataDir: dirA }), null);

    // 3) 超过 64KB 返回 null
    const oversized = JSON.stringify({
      schemaVersion: 1,
      fetchedAt: 100,
      source: 'ls',
      models: [{ id: 'gemini-5-big', label: 'X'.repeat(MAX_CATALOG_CACHE_BYTES + 200), efforts: ['high'] }]
    });
    assert.ok(Buffer.byteLength(oversized, 'utf8') > MAX_CATALOG_CACHE_BYTES);
    writeFileSync(pathA, oversized, 'utf8');
    utimesSync(pathA, new Date(1700000002000), new Date(1700000002000));
    assert.equal(readModelCatalogCache({ dataDir: dirA }), null);

    // 4) 损坏 JSON 返回 null
    writeFileSync(pathA, '{invalid-json', 'utf8');
    utimesSync(pathA, new Date(1700000003000), new Date(1700000003000));
    assert.equal(readModelCatalogCache({ dataDir: dirA }), null);

    // 5) 非法 schemaVersion 与非数组 models 返回 null
    writeFileSync(pathA, JSON.stringify({ schemaVersion: 2, fetchedAt: 1, source: 'ls', models: [] }), 'utf8');
    utimesSync(pathA, new Date(1700000004000), new Date(1700000004000));
    assert.equal(readModelCatalogCache({ dataDir: dirA }), null);

    writeFileSync(pathA, JSON.stringify({ schemaVersion: 1, fetchedAt: 1, source: 'ls', models: {} }), 'utf8');
    utimesSync(pathA, new Date(1700000005000), new Date(1700000005000));
    assert.equal(readModelCatalogCache({ dataDir: dirA }), null);

    // 6) 不同 dataDir 内存缓存互不干扰，且 mtimeMs:size 命中后外部修改若改变 stamp 可感知
    maybeUpdateModelCatalog(
      [{ id: 'gemini-5-dirb', label: 'Gemini 5 DirB', efforts: ['high'] }],
      { dataDir: dirB, now: 1700000006000 }
    );
    assert.equal(readModelCatalogCache({ dataDir: dirA }), null);
    const hitB = readModelCatalogCache({ dataDir: dirB });
    assert.equal(hitB?.models[0]?.id, 'gemini-5-dirb');
    // 修改返回副本不得污染进程内 mtimeMs:size 缓存
    hitB.models[0].label = 'Mutated';
    assert.equal(readModelCatalogCache({ dataDir: dirB })?.models[0]?.label, 'Gemini 5 DirB');

    // 手动重写 pathB 并推进 mtimeMs，验证缓存自动刷新
    const updatedPayload = JSON.stringify({
      schemaVersion: 1,
      fetchedAt: 1700000007000,
      source: 'redux',
      models: [{ id: 'gemini-5-dirb-2', label: 'Gemini 5 DirB2', efforts: ['xhigh'] }]
    });
    writeFileSync(pathB, updatedPayload, 'utf8');
    utimesSync(pathB, new Date(1700000008000), new Date(1700000008000));
    const reloaded = readModelCatalogCache({ dataDir: dirB });
    assert.equal(reloaded?.source, 'redux');
    assert.equal(reloaded?.models[0]?.id, 'gemini-5-dirb-2');
  } finally {
    resetModelCatalogCacheMemory();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('model-catalog-cache: models 与 source 未变时不重复写盘，空列表不覆盖已有缓存', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-catalog-nowrite-'));
  try {
    resetModelCatalogCacheMemory();
    const cachePath = getModelCatalogCachePath({ dataDir: dir });

    const first = maybeUpdateModelCatalog(
      [{ id: 'gemini-5-alpha', label: 'Gemini 5 Alpha', efforts: ['xhigh', 'high'] }],
      { dataDir: dir, source: 'ls', now: 1700000010000 }
    );
    assert.deepEqual(first, { updated: true, count: 1 });

    // 人为将 mtime 固定为过去时间，以精确验证后续无变化不会触发写盘
    const fixedPast = new Date(1700000000000);
    utimesSync(cachePath, fixedPast, fixedPast);
    const mtimeBefore = statSync(cachePath).mtimeMs;

    // fetchedAt 变化但 models/source 规范化等价 -> 不写盘
    const second = maybeUpdateModelCatalog(
      [{ id: 'gemini-5-alpha', label: 'Gemini 5 Alpha', efforts: ['high', 'xhigh'] }],
      { dataDir: dir, source: 'ls', now: 1700000099999 }
    );
    assert.deepEqual(second, { updated: false, count: 1 });
    assert.equal(statSync(cachePath).mtimeMs, mtimeBefore);
    assert.equal(readModelCatalogCache({ dataDir: dir })?.fetchedAt, 1700000010000);

    // 空列表或全为 3P 不得覆盖现有缓存
    const emptyRes = maybeUpdateModelCatalog([], { dataDir: dir, now: 1700000100000 });
    assert.deepEqual(emptyRes, { updated: false, count: 0 });
    const only3pRes = maybeUpdateModelCatalog(
      [{ id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['high'] }],
      { dataDir: dir, now: 1700000100000 }
    );
    assert.deepEqual(only3pRes, { updated: false, count: 0 });
    assert.equal(readModelCatalogCache({ dataDir: dir })?.models[0]?.id, 'gemini-5-alpha');

    // source 变更时触发更新
    const sourceChanged = maybeUpdateModelCatalog(
      [{ id: 'gemini-5-alpha', label: 'Gemini 5 Alpha', efforts: ['high', 'xhigh'] }],
      { dataDir: dir, source: 'redux', now: 1700000200000 }
    );
    assert.deepEqual(sourceChanged, { updated: true, count: 1 });
    assert.equal(readModelCatalogCache({ dataDir: dir })?.source, 'redux');
  } finally {
    resetModelCatalogCacheMemory();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('quota-sampler: GetUserStatus 主路径补调与降级路径联动更新目录缓存，连续 3 次空提取触发 fallback', async () => {
  const dirMain = mkdtempSync(join(tmpdir(), 'tg-catalog-ls-main-'));
  const dirFallback = mkdtempSync(join(tmpdir(), 'tg-catalog-ls-fb-'));
  const dirSampler = mkdtempSync(join(tmpdir(), 'tg-catalog-sampler-'));
  try {
    resetModelCatalogCacheMemory();
    resetCatalogExtractionState();
    const now = Date.parse('2026-12-01T10:00:00Z');
    const resetIso = new Date(now + 3600_000).toISOString();

    // 1) 主路径 RetrieveUserQuotaSummary 成功 + 补调 GetUserStatus 时联动更新模型目录
    const mainAuxFetcher = async (url) => {
      if (url.endsWith('/RetrieveUserQuotaSummary')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            response: {
              groups: [
                {
                  displayName: 'Gemini Models',
                  buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.9, resetTime: resetIso }]
                }
              ]
            }
          })
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          userStatus: {
            email: 'tester@example.com',
            cascadeModelConfigData: {
              clientModelConfigs: [
                { label: 'Gemini 5 Main (XHigh)', modelId: 'gemini-5-main-xhigh' },
                { label: 'Claude Opus 5.5 (High)', modelId: 'claude-opus-5-5-high' }
              ]
            }
          }
        })
      };
    };

    const mainSample = await sampleQuotaOnce({
      dataDir: dirMain,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      resolveAccountEmail: true,
      fetcher: mainAuxFetcher,
      now
    });
    assert.equal(mainSample.ok, true);
    assert.equal(mainSample.source, 'RetrieveUserQuotaSummary');
    const mainCache = readModelCatalogCache({ dataDir: dirMain });
    assert.equal(mainCache?.source, 'ls');
    assert.deepEqual(mainCache?.models, [
      { id: 'gemini-5-main', label: 'Gemini 5 Main', efforts: ['xhigh'] }
    ]);

    // 2) 降级路径 GetUserStatus 成功提取目录，且连续 3 次空提取触发 fallback 回调并写入 source: 'redux'
    let returnModels = true;
    const emptyOrModelFetcher = async (url) => {
      if (url.endsWith('/RetrieveUserQuotaSummary')) {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          userStatus: {
            cascadeModelConfigData: {
              clientModelConfigs: returnModels
                ? [{ label: 'Gemini 5 Ls (High)', modelId: 'gemini-5-ls-high' }]
                : [{ label: 'Claude Opus 5.5 (High)', modelId: 'claude-opus-5-5-high' }]
            }
          }
        })
      };
    };

    let fallbackCalls = 0;
    const onFallback = async () => {
      fallbackCalls += 1;
      return [{ id: 'gemini-5-redux', label: 'Gemini 5 Redux', efforts: ['high', 'xhigh'] }];
    };

    // 2a) 有模型时写 ls，重置空提取计数
    await fetchQuotaBucketsFromLs({
      dataDir: dirFallback,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      fetcher: emptyOrModelFetcher,
      onCatalogFallbackNeeded: onFallback,
      now
    });
    assert.equal(readModelCatalogCache({ dataDir: dirFallback })?.models[0]?.id, 'gemini-5-ls');
    assert.equal(fallbackCalls, 0);

    // 2b) 连续 2 次空提取不触发 fallback
    returnModels = false;
    await fetchQuotaBucketsFromLs({
      dataDir: dirFallback,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      fetcher: emptyOrModelFetcher,
      onCatalogFallbackNeeded: onFallback,
      now: now + 60_000
    });
    await fetchQuotaBucketsFromLs({
      dataDir: dirFallback,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      fetcher: emptyOrModelFetcher,
      onCatalogFallbackNeeded: onFallback,
      now: now + 120_000
    });
    assert.equal(fallbackCalls, 0);

    // 2c) 第 3 次空提取触发 fallback 并写入 source: 'redux'
    await fetchQuotaBucketsFromLs({
      dataDir: dirFallback,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      fetcher: emptyOrModelFetcher,
      onCatalogFallbackNeeded: onFallback,
      now: now + 180_000
    });
    assert.equal(fallbackCalls, 1);
    const reduxCache = readModelCatalogCache({ dataDir: dirFallback });
    assert.equal(reduxCache?.source, 'redux');
    assert.deepEqual(reduxCache?.models, [
      { id: 'gemini-5-redux', label: 'Gemini 5 Redux', efforts: ['high', 'xhigh'] }
    ]);

    // 2d) 第 4 次空提取因计数复位不会刷屏重复触发
    await fetchQuotaBucketsFromLs({
      dataDir: dirFallback,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      fetcher: emptyOrModelFetcher,
      onCatalogFallbackNeeded: onFallback,
      now: now + 240_000
    });
    assert.equal(fallbackCalls, 1);

    // 3) startQuotaSampler 实例在 fallback 抛错时仍保持 Fail-Open 与内置目录
    let throwingCalls = 0;
    let samplerUserStatusCalls = 0;
    const sampler = startQuotaSampler({
      dataDir: dirSampler,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      resolveAccountEmail: true,
      pollIntervalMs: 60_000,
      initialDelayMs: 60_000,
      fetcher: async (url) => {
        if (url.endsWith('/RetrieveUserQuotaSummary')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              response: {
                groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.8, resetTime: resetIso }] }]
              }
            })
          };
        }
        samplerUserStatusCalls += 1;
        return { ok: true, status: 200, json: async () => ({ userStatus: {} }) };
      },
      onCatalogFallbackNeeded: async () => {
        throwingCalls += 1;
        throw new Error('cdp_unavailable');
      }
    });
    try {
      await sampler.sampleNow({ force: true, now });
      await sampler.sampleNow({ force: true, now: now + 60_000 });
      const res3 = await sampler.sampleNow({ force: true, now: now + 120_000 });
      assert.equal(res3.ok, true);
      assert.equal(samplerUserStatusCalls, 3);
      assert.equal(throwingCalls, 1);
      assert.equal(readModelCatalogCache({ dataDir: dirSampler }), null);
      assert.equal(getEffectiveCatalog({ dataDir: dirSampler }).length, MODEL_CATALOG.length);
    } finally {
      sampler.stop();
    }

    // 4) M2 回归：未调用 GetUserStatus 时，仅 RetrieveUserQuotaSummary 成功不得计入连续空提取兜底触发
    const dirSummaryOnly = mkdtempSync(join(tmpdir(), 'tg-catalog-summary-only-'));
    try {
      let userStatusCalls = 0;
      let summaryFallbackCalls = 0;
      const summaryOnlyOk = async (url) => {
        if (url.endsWith('/GetUserStatus')) {
          userStatusCalls += 1;
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            response: {
              groups: [{
                displayName: 'Gemini Models',
                buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.75, resetTime: resetIso }]
              }]
            }
          })
        };
      };
      const onSummaryFallback = async () => {
        summaryFallbackCalls += 1;
        return [];
      };
      for (let i = 0; i < 3; i += 1) {
        const res = await fetchQuotaBucketsFromLs({
          dataDir: dirSummaryOnly,
          lsAddress: '127.0.0.1:5387',
          csrfToken: 'tok',
          resolveAccountEmail: false,
          fetcher: summaryOnlyOk,
          onCatalogFallbackNeeded: onSummaryFallback,
          now: now + i * 60_000
        });
        assert.equal(res.ok, true);
      }
      assert.equal(userStatusCalls, 0);
      assert.equal(summaryFallbackCalls, 0);
    } finally {
      rmSync(dirSummaryOnly, { recursive: true, force: true });
    }
  } finally {
    resetModelCatalogCacheMemory();
    resetCatalogExtractionState();
    rmSync(dirMain, { recursive: true, force: true });
    rmSync(dirFallback, { recursive: true, force: true });
    rmSync(dirSampler, { recursive: true, force: true });
  }
});
