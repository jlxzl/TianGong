import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { readDerived } from '../src/core/derived-cache.mjs';

import {
  analyzeQuotaCycle,
  createLocalUsageObserver,
  fetchQuotaBucketsFromLs,
  mergeAndSaveQuotaSamples,
  parseQuotaSummaryResponse,
  parseUserStatusFallbackResponse,
  resolveSafeLsOrigin,
  sampleQuotaOnce,
  startQuotaSampler
} from '../src/core/quota-sampler.mjs';
import { readQuotaHistory, readQuotaSamples } from '../src/core/antigravity-db.mjs';
import { getQuotaHotDbPath, listQuotaArchiveFiles, rolloverColdQuotaCycles } from '../src/core/quota-store.mjs';
import { startSidecar } from '../src/sidecar/main.mjs';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './helpers/protobuf-fixture.mjs';

test('resolveSafeLsOrigin: 仅允许本机环回地址与合法端口，拒绝公网或带凭据 URL', () => {
  assert.equal(resolveSafeLsOrigin('localhost:5387'), 'http://localhost:5387');
  assert.equal(resolveSafeLsOrigin('127.0.0.1:41001'), 'http://127.0.0.1:41001');
  assert.equal(resolveSafeLsOrigin('http://[::1]:5387'), 'http://[::1]:5387');
  assert.equal(resolveSafeLsOrigin('https://127.0.0.1:8443'), 'https://127.0.0.1:8443');
  assert.equal(resolveSafeLsOrigin('evil.example.com:5387'), null);
  assert.equal(resolveSafeLsOrigin('http://user:pass@127.0.0.1:5387'), null);
  assert.equal(resolveSafeLsOrigin('127.0.0.1:99999'), null);
});

test('parseQuotaSummaryResponse: 正确提取 Gemini 5h/周限额与 3P 桶，并兼容 Protobuf3 零值省略', () => {
  const now = Date.parse('2026-11-30T09:00:00Z');
  const buckets = parseQuotaSummaryResponse({
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            {
              bucketId: 'gemini-weekly',
              window: 'weekly',
              remainingFraction: 0.8904,
              resetTime: '2026-12-06T07:53:13Z'
            },
            {
              // 模拟 Protobuf3 省略 0 值字段但携带未来 resetTime 的耗尽态
              bucketId: 'gemini-5h',
              window: '5h',
              resetTime: '2026-11-30T12:21:27Z'
            }
          ]
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            {
              bucketId: '3p-5h',
              window: '5h',
              remainingFraction: 1
            },
            {
              // 既无 remainingFraction 又无 resetTime 的无效记录应被跳过
              bucketId: '3p-weekly',
              window: 'weekly'
            }
          ]
        }
      ]
    }
  }, { now });

  const byId = new Map(buckets.map((b) => [b.bucketId, b]));
  assert.equal(byId.size, 3);
  assert.equal(byId.get('gemini-weekly').id, 'tiangong::gemini-weekly');
  assert.equal(byId.get('gemini-weekly').fraction, 0.8904);
  assert.equal(byId.get('gemini-weekly').resetTimeMs, Date.parse('2026-12-06T07:53:13Z'));
  assert.equal(byId.get('gemini-5h').id, 'tiangong::gemini-5h');
  assert.equal(byId.get('gemini-5h').fraction, 0);
  assert.equal(byId.get('gemini-5h').resetTimeMs, Date.parse('2026-11-30T12:21:27Z'));
  assert.equal(byId.get('3p-5h').fraction, 1);
});

test('parseUserStatusFallbackResponse: 从 GetUserStatus 过滤 3P 并取最严 Gemini 窗口', () => {
  const now = Date.parse('2026-11-30T09:00:00Z');
  const buckets = parseUserStatusFallbackResponse({
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Claude Opus 5.5 (High)',
            modelId: 'claude-opus-5-5-high',
            quotaInfo: { remainingFraction: 0.01, resetTime: '2026-11-30T12:00:00Z' }
          },
          {
            label: 'Gemini 4 Neon (XHigh)',
            modelId: 'gemini-4-neon-xhigh',
            quotaInfo: { remainingFraction: 0.42, resetTime: '2026-11-30T12:00:00Z' }
          },
          {
            label: 'Gemini 4 Hydrogen (XHigh)',
            modelId: 'gemini-4-hydrogen-xhigh',
            quotaInfo: { remainingFraction: 0.35, resetTime: '2026-11-30T12:00:00Z' }
          }
        ]
      }
    }
  }, { now });

  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].id, 'tiangong::gemini-5h');
  assert.equal(buckets[0].fraction, 0.35);
});

test('parseUserStatusFallbackResponse: v2.37.0 升级锁定模型不得污染余额，全耗尽仍识别 0%', () => {
  const now = Date.parse('2026-11-30T09:00:00Z');
  const buckets = parseUserStatusFallbackResponse({
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini 4 Neon (XHigh)',
            modelId: 'gemini-4-neon-xhigh',
            requiresUpgrade: true,
            quotaInfo: { resetTime: '2026-11-30T12:00:00Z' }
          },
          {
            label: 'Gemini 4 Carbon (High)',
            modelId: 'gemini-4-carbon-high',
            disabled: true,
            quotaInfo: { remainingFraction: 0, resetTime: '2026-11-30T12:00:00Z' }
          },
          {
            // 未带升级标志但缺省 remainingFraction 的灰色模型，不得覆盖同窗口显式正余额
            label: 'Orchestrator (Neon)',
            modelId: 'gemini-pro-orchestrator-neon',
            quotaInfo: { resetTime: '2026-11-30T12:00:00Z' }
          },
          {
            label: 'Gemini 4 Hydrogen (High)',
            modelId: 'gemini-4-hydrogen-high',
            quotaInfo: { remainingFraction: 0.68, resetTime: '2026-11-30T12:00:00Z' }
          }
        ]
      }
    }
  }, { now });

  assert.equal(buckets.length, 1);
  assert.equal(buckets[0].id, 'tiangong::gemini-5h');
  assert.equal(buckets[0].fraction, 0.68);

  // 当所有可用模型都省略 remainingFraction 且带未来 resetTime 时，仍按 Protobuf3 零值省略识别为 0%
  const exhausted = parseUserStatusFallbackResponse({
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini 4 Hydrogen (High)',
            modelId: 'gemini-4-hydrogen-high',
            quotaInfo: { resetTime: '2026-11-30T12:00:00Z' }
          }
        ]
      }
    }
  }, { now });
  assert.equal(exhausted.length, 1);
  assert.equal(exhausted[0].fraction, 0);
});

test('parseUserStatusFallbackResponse R1 回归: 状态字符串边界正则防误杀、短路消除、显式 0 压过正余额与 5h/weekly 混排', () => {
  const now = Date.parse('2026-11-30T09:00:00Z');
  const reset5h = '2026-11-30T12:00:00Z';
  const resetWeekly = '2026-12-06T12:00:00Z';

  // 1) MODEL_ACCESS_STATUS_UNLOCKED / PLAN_UPGRADED / NO_UPGRADE_REQUIRED 均不得被误过滤（先独立单候选校验防遮蔽，再测合并取最小值）
  const unlockedSingleCases = [
    {
      label: 'Gemini 4 Neon (XHigh)',
      modelId: 'gemini-4-neon-xhigh',
      accessStatus: 'MODEL_ACCESS_STATUS_UNLOCKED',
      quotaInfo: { remainingFraction: 0.52, resetTime: reset5h }
    },
    {
      label: 'Gemini 4 Hydrogen (High)',
      modelId: 'gemini-4-hydrogen-high',
      planStatus: 'PLAN_UPGRADED',
      quotaInfo: { remainingFraction: 0.44, resetTime: reset5h }
    },
    {
      label: 'Gemini 4 Hydrogen (Low)',
      modelId: 'gemini-4-hydrogen-low',
      planStatus: 'NO_UPGRADE_REQUIRED',
      quotaInfo: { remainingFraction: 0.31, resetTime: reset5h }
    }
  ];
  for (const cfg of unlockedSingleCases) {
    const singleRes = parseUserStatusFallbackResponse({
      userStatus: { cascadeModelConfigData: { clientModelConfigs: [cfg] } }
    }, { now });
    assert.equal(singleRes.length, 1);
    assert.equal(singleRes[0].bucketId, 'gemini-5h');
    assert.equal(singleRes[0].fraction, cfg.quotaInfo.remainingFraction);
  }

  const unlockedBuckets = parseUserStatusFallbackResponse({
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: unlockedSingleCases
      }
    }
  }, { now });
  assert.equal(unlockedBuckets.length, 1);
  assert.equal(unlockedBuckets[0].bucketId, 'gemini-5h');
  assert.equal(unlockedBuckets[0].fraction, 0.31);

  // 2) accessStatus: 'AVAILABLE' 且 planStatus: 'UPGRADE_REQUIRED'（以及 quotaInfo 嵌套锁定字段）必须被过滤，不得短路放行
  const filteredBuckets = parseUserStatusFallbackResponse({
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini 4 Neon (XHigh)',
            modelId: 'gemini-4-neon-xhigh',
            accessStatus: 'AVAILABLE',
            planStatus: 'UPGRADE_REQUIRED',
            quotaInfo: { remainingFraction: 0, resetTime: reset5h }
          },
          {
            label: 'Gemini 4 Carbon (High)',
            modelId: 'gemini-4-carbon-high',
            accessStatus: 'AVAILABLE',
            quotaInfo: { isLocked: true, remainingFraction: 0, resetTime: reset5h }
          },
          {
            label: 'Gemini 4 Carbon (Low)',
            modelId: 'gemini-4-carbon-low',
            quotaInfo: { available: false, remainingFraction: 0, resetTime: reset5h }
          },
          {
            label: 'Gemini 4 Hydrogen (High)',
            modelId: 'gemini-4-hydrogen-high',
            accessStatus: 'AVAILABLE',
            quotaInfo: { remainingFraction: 0.68, resetTime: reset5h }
          }
        ]
      }
    }
  }, { now });
  assert.equal(filteredBuckets.length, 1);
  assert.equal(filteredBuckets[0].fraction, 0.68);

  // 3) 显式 remainingFraction: 0 必须压过同窗口 0.68 输出 0
  const explicitZeroBuckets = parseUserStatusFallbackResponse({
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini 4 Hydrogen (High)',
            modelId: 'gemini-4-hydrogen-high',
            quotaInfo: { remainingFraction: 0.68, resetTime: reset5h }
          },
          {
            label: 'Gemini 4 Neon (XHigh)',
            modelId: 'gemini-4-neon-xhigh',
            quotaInfo: { remainingFraction: 0, resetTime: reset5h }
          }
        ]
      }
    }
  }, { now });
  assert.equal(explicitZeroBuckets.length, 1);
  assert.equal(explicitZeroBuckets[0].bucketId, 'gemini-5h');
  assert.equal(explicitZeroBuckets[0].fraction, 0);

  // 4) 5h 显式 0.68 + weekly 省略（未来 resetTime）混排必须输出 gemini-5h: 0.68 与 gemini-weekly: 0
  const mixedWindowBuckets = parseUserStatusFallbackResponse({
    userStatus: {
      cascadeModelConfigData: {
        clientModelConfigs: [
          {
            label: 'Gemini 4 Hydrogen (High)',
            modelId: 'gemini-4-hydrogen-high',
            quotaInfo: { remainingFraction: 0.68, resetTime: reset5h }
          },
          {
            label: 'Gemini 4 Neon (XHigh)',
            modelId: 'gemini-4-neon-xhigh',
            quotaInfo: { resetTime: resetWeekly }
          }
        ]
      }
    }
  }, { now });
  const mixedById = new Map(mixedWindowBuckets.map((b) => [b.bucketId, b]));
  assert.equal(mixedById.size, 2);
  assert.equal(mixedById.get('gemini-5h').fraction, 0.68);
  assert.equal(mixedById.get('gemini-weekly').fraction, 0);
});

test('fetchQuotaBucketsFromLs: 缺凭据跳过、主接口优先、主接口失败自动降级 GetUserStatus', async () => {
  const now = Date.parse('2026-11-30T09:00:00Z');
  const skipped = await fetchQuotaBucketsFromLs({ csrfToken: '', env: {} });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, 'missing_csrf_token');

  const calls = [];
  const fallbackFetcher = async (url, init) => {
    calls.push({ url, token: init.headers['x-codeium-csrf-token'] });
    if (url.endsWith('/RetrieveUserQuotaSummary')) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        userStatus: {
          cascadeModelConfigData: {
            clientModelConfigs: [
              {
                label: 'Gemini 4 Neon (XHigh)',
                modelId: 'gemini-4-neon-xhigh',
                quotaInfo: { remainingFraction: 0.64, resetTime: '2026-11-30T12:00:00Z' }
              }
            ]
          }
        }
      })
    };
  };

  const res = await fetchQuotaBucketsFromLs({
    lsAddress: '127.0.0.1:5387',
    csrfToken: 'secret-csrf',
    fetcher: fallbackFetcher,
    now
  });
  assert.equal(res.ok, true);
  assert.equal(res.source, 'GetUserStatus');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].token, 'secret-csrf');
  assert.equal(res.buckets[0].fraction, 0.64);
});

test('mergeAndSaveQuotaSamples + sampleQuotaOnce: 同周期累积 checkpoint、换周期重置与 minIntervalMs 缓存防重', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-quota-'));
  try {
    const t0 = Date.parse('2026-11-30T09:00:00Z');
    const reset1 = Date.parse('2026-11-30T14:00:00Z');
    const resetWeekly = Date.parse('2026-12-06T08:00:00Z');

    let rpcCount = 0;
    let current5h = 0.88;
    let currentReset = reset1;
    const mockFetcher = async () => {
      rpcCount += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          response: {
            groups: [
              {
                displayName: 'Gemini Models',
                buckets: [
                  {
                    bucketId: 'gemini-5h',
                    window: '5h',
                    remainingFraction: current5h,
                    resetTime: new Date(currentReset).toISOString()
                  },
                  {
                    bucketId: 'gemini-weekly',
                    window: 'weekly',
                    remainingFraction: 0.72,
                    resetTime: new Date(resetWeekly).toISOString()
                  }
                ]
              }
            ]
          }
        })
      };
    };

    // 首次采样落盘并被 readQuotaSamples 正确读取
    const r1 = await sampleQuotaOnce({
      dataDir,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      fetcher: mockFetcher,
      now: t0
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.skipped, false);
    assert.equal(r1.source, 'RetrieveUserQuotaSummary');
    assert.equal(r1.quota.available, true);
    assert.equal(r1.quota.fiveHour.remainingPct, 88);
    assert.equal(r1.quota.fiveHour.fresh, true);
    assert.equal(r1.quota.weekly.remainingPct, 72);
    assert.equal(rpcCount, 1);

    // 30 秒内且带 minIntervalMs=60000 时直接命中本地新鲜缓存，不再发 RPC
    const rCached = await sampleQuotaOnce({
      dataDir,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      fetcher: mockFetcher,
      minIntervalMs: 60_000,
      now: t0 + 30_000
    });
    assert.equal(rCached.ok, true);
    assert.equal(rCached.skipped, true);
    assert.equal(rCached.reason, 'fresh_cache');
    assert.equal(rpcCount, 1);

    // 同周期 65 秒后再次采样，checkpoints 追加为 2 条
    current5h = 0.82;
    const r2 = await sampleQuotaOnce({
      dataDir,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      fetcher: mockFetcher,
      now: t0 + 65_000
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.quota.fiveHour.remainingPct, 82);
    assert.equal(existsSync(getQuotaHotDbPath({ dataDir })), true, '应写入冷热分库 SQLite 热库 db/quota.db');
    const histMid = readQuotaHistory({ dataDir, bucketId: 'gemini-5h', includeCheckpoints: true, now: t0 + 65_000 });
    const fiveRecMid = histMid.cycles.find((x) => x.id === 'tiangong::gemini-5h' && x.active);
    assert.ok(fiveRecMid);
    assert.equal(fiveRecMid.active, true);
    assert.equal(fiveRecMid.checkpoints.length, 2);

    // 新周期（resetTimeMs 推进 5 小时），新周期 checkpoints 为 1 条且旧周期作为 active: false 留档
    current5h = 0.99;
    currentReset = reset1 + 5 * 3600 * 1000;
    const r3 = await sampleQuotaOnce({
      dataDir,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      fetcher: mockFetcher,
      now: reset1 + 60_000
    });
    assert.equal(r3.ok, true);
    assert.equal(r3.quota.fiveHour.remainingPct, 99);
    const histReset = readQuotaHistory({ dataDir, bucketId: 'gemini-5h', includeCheckpoints: true, now: reset1 + 60_000 });
    const fiveRecReset = histReset.cycles.find((x) => x.id === 'tiangong::gemini-5h' && x.active);
    assert.ok(fiveRecReset);
    assert.equal(fiveRecReset.active, true);
    assert.equal(fiveRecReset.checkpoints.length, 1);
    const archivedFive = histReset.cycles.filter((x) => x.id === 'tiangong::gemini-5h' && x.active === false);
    assert.equal(archivedFive.length, 1);
    assert.equal(archivedFive[0].resetTimeMs, reset1);
    assert.equal(archivedFive[0].checkpoints.length, 2);

    // 直接使用 readQuotaSamples({ dataDir }) 与 readQuotaHistory({ dataDir }) 读取
    const directRead = readQuotaSamples({ dataDir, freshnessMinutes: 10, now: reset1 + 120_000 });
    assert.equal(directRead.available, true);
    assert.equal(directRead.fiveHour.remainingPct, 99);
    assert.equal(directRead.fiveHour.fresh, true);

    const hist = readQuotaHistory({ dataDir, bucketId: 'gemini-5h', now: reset1 + 120_000 });
    assert.equal(hist.available, true);
    assert.equal(hist.cycles.length, 2);
    assert.equal(hist.cycles[0].active, true);
    assert.equal(hist.cycles[0].remainingPct, 99);
    assert.equal(hist.cycles[1].active, false);
    assert.equal(hist.cycles[1].remainingPct, 82);
    assert.equal(hist.cycles[1].checkpoints.length, 2);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('startQuotaSampler: 支持停用跳过、强制刷新与 onSampled 回调', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-sampler-'));
  try {
    let enabled = false;
    let sampledPayloads = [];
    const mockFetcher = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        response: {
          groups: [
            {
              displayName: 'Gemini Models',
              buckets: [
                {
                  bucketId: 'gemini-5h',
                  window: '5h',
                  remainingFraction: 0.55,
                  resetTime: new Date(Date.now() + 3600_000).toISOString()
                }
              ]
            }
          ]
        }
      })
    });

    const sampler = startQuotaSampler({
      dataDir,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      fetcher: mockFetcher,
      pollIntervalMs: 60_000,
      initialDelayMs: 60_000,
      getSettings: () => ({ enabled, modules: { quotaGuard: { enabled: true, quota: { enabled: true, freshnessMinutes: 10 } } } }),
      onSampled: (quota) => sampledPayloads.push(quota)
    });

    try {
      const skipped = await sampler.sampleNow({ force: false });
      assert.equal(skipped.skipped, true);
      assert.equal(skipped.reason, 'disabled');
      assert.equal(sampledPayloads.length, 0);

      // 强制刷新（面板点击刷新）即使后台轮询关闭也能即时拉取
      const forced = await sampler.sampleNow({ force: true });
      assert.equal(forced.ok, true);
      assert.equal(forced.quota.fiveHour.remainingPct, 55);
      assert.equal(sampledPayloads.length, 1);

      enabled = true;
      const normal = await sampler.sampleNow({ force: false });
      assert.equal(normal.ok, true);
      assert.equal(sampledPayloads.length, 2);
    } finally {
      sampler.stop();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('mergeAndSaveQuotaSamples: 空输入安全返回 null', () => {
  assert.equal(mergeAndSaveQuotaSamples([]), null);
});

test('startSidecar: 自动启动内置额度采集器落盘并在停机时干净回收', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-sidecar-quota-'));
  let sampledCount = 0;
  const mockFetcher = async () => {
    sampledCount += 1;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        response: {
          groups: [
            {
              displayName: 'Gemini Models',
              buckets: [
                {
                  bucketId: 'gemini-5h',
                  window: '5h',
                  remainingFraction: 0.77,
                  resetTime: new Date(Date.now() + 3600_000).toISOString()
                },
                {
                  bucketId: 'gemini-weekly',
                  window: 'weekly',
                  remainingFraction: 0.66,
                  resetTime: new Date(Date.now() + 86400_000).toISOString()
                }
              ]
            }
          ]
        }
      })
    };
  };

  const sidecar = await startSidecar({
    dataDir,
    registerSignals: false,
    exitProcess: false,
    cdpBridgeOptions: {
      portFile: join(dataDir, 'missing-port'),
      pollIntervalMs: 60_000,
      maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] })
    },
    quotaSamplerOptions: {
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'sidecar-test-tok',
      fetcher: mockFetcher,
      pollIntervalMs: 60_000
    }
  });
  try {
    assert.ok(sidecar.quotaSampler, 'Sidecar 应初始化内置额度采集器');
    await sidecar.quotaSampler.sampleNow({ force: true });
    assert.ok(sampledCount >= 1);
    const snap = readQuotaSamples({ dataDir, freshnessMinutes: 10 });
    assert.equal(snap.available, true);
    assert.equal(snap.fiveHour.remainingPct, 77);
    assert.equal(snap.weekly.remainingPct, 66);
  } finally {
    await sidecar.shutdown('test-done');
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('mergeAndSaveQuotaSamples: 余额无变化不挤占 checkpoint，旧版平直心跳自动折叠，且保留周期首点锚点与 400 天按年冷库滚存', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-quota-change-only-'));
  try {
    const t0 = Date.parse('2026-12-01T08:00:00Z');
    const resetMs = t0 + 5 * 3600 * 1000;
    const quotaPath = join(dataDir, 'quota-samples.json');

    // 预置旧版 v0.8.1 的冗余平直心跳点 + 15 天前真实历史周期（应保留在热库）+ 410 天前超期周期（应自动滚存到按年冷库）
    writeFileSync(quotaPath, JSON.stringify([
      {
        id: 'tiangong::gemini-5h',
        active: true,
        bucketId: 'gemini-5h',
        group: 'Gemini Models',
        window: '5h',
        lastAt: t0 + 9 * 60_000,
        resetTimeMs: resetMs,
        checkpoints: [
          { atMs: t0, fraction: 0.91 },
          { atMs: t0 + 60_000, fraction: 0.91 },
          { atMs: t0 + 120_000, fraction: 0.91 },
          { atMs: t0 + 180_000, fraction: 0.89 },
          { atMs: t0 + 240_000, fraction: 0.89 },
          { atMs: t0 + 300_000, fraction: 0.89 }
        ]
      },
      {
        id: 'tiangong::gemini-5h',
        active: false,
        bucketId: 'gemini-5h',
        group: 'Gemini Models',
        window: '5h',
        lastAt: t0 - 15 * 24 * 3600 * 1000,
        resetTimeMs: t0 - 15 * 24 * 3600 * 1000,
        checkpoints: [{ atMs: t0 - 15 * 24 * 3600 * 1000, fraction: 0.5 }]
      },
      {
        id: 'tiangong::gemini-5h',
        active: false,
        bucketId: 'gemini-5h',
        group: 'Gemini Models',
        window: '5h',
        lastAt: t0 - 410 * 24 * 3600 * 1000,
        resetTimeMs: t0 - 410 * 24 * 3600 * 1000,
        checkpoints: [{ atMs: t0 - 410 * 24 * 3600 * 1000, fraction: 0.42 }]
      }
    ]), 'utf8');

    // 连续 8 次余额不变（或微小抖动 < 0.0005）轮询，checkpoints 折叠为 2 点且绝不新增，lastAt 正常推进保持新鲜
    for (let i = 1; i <= 8; i++) {
      const sampleAt = t0 + (10 + i) * 60_000;
      mergeAndSaveQuotaSamples([{
        id: 'tiangong::gemini-5h',
        bucketId: 'gemini-5h',
        group: 'Gemini Models',
        window: '5h',
        fraction: 0.89 + (i % 2 === 0 ? 0.0001 : 0),
        resetTimeMs: resetMs,
        atMs: sampleAt
      }], { dataDir, now: sampleAt });
    }

    rolloverColdQuotaCycles({ dataDir, now: t0 + 18 * 60_000 });
    const hotHist = readQuotaHistory({ dataDir, rangeDays: 365, includeCheckpoints: true, now: t0 + 18 * 60_000 });
    assert.equal(hotHist.cycles.length, 2, '热库应保留当前活跃周期与 15 天前历史周期，并将 410 天前记录移入冷库');
    assert.equal(hotHist.cycles[0].checkpoints.length, 2, '旧版冗余心跳应被折叠且无变化不新增点');
    assert.equal(hotHist.cycles[0].checkpoints[0].fraction, 0.91);
    assert.equal(hotHist.cycles[0].checkpoints[1].fraction, 0.89);
    assert.equal(hotHist.cycles[0].lastAt, t0 + 18 * 60_000);

    const archives = listQuotaArchiveFiles({ dataDir });
    assert.equal(archives.length, 1, '410 天前记录应自动滚存到按年冷库文件');
    const allHist = readQuotaHistory({ dataDir, rangeDays: 0, includeCheckpoints: true, now: t0 + 18 * 60_000 });
    assert.equal(allHist.cycles.length, 3, '查询全部范围时应无缝合并热库与按年冷库');

    const snap = readQuotaSamples({ dataDir, freshnessMinutes: 5, now: t0 + 20 * 60_000 });
    assert.equal(snap.fiveHour.fresh, true);
    assert.equal(snap.fiveHour.remainingPct, 89.01, '最新读数独立于 89% 的历史检查点');
    assert.equal(snap.fiveHour.checkpointCount, 2);

    // 超过 5h 单周期 64 点上限时，保留周期首点（0.91）+ 最近 63 个变化点
    for (let k = 1; k <= 70; k++) {
      const sampleAt = t0 + (20 + k) * 60_000;
      const frac = Number((0.89 - k * 0.01).toFixed(4));
      mergeAndSaveQuotaSamples([{
        id: 'tiangong::gemini-5h',
        bucketId: 'gemini-5h',
        group: 'Gemini Models',
        window: '5h',
        fraction: Math.max(0.01, frac),
        resetTimeMs: resetMs,
        atMs: sampleAt
      }], { dataDir, now: sampleAt });
    }
    const pruned = readQuotaHistory({ dataDir, bucketId: 'gemini-5h', includeCheckpoints: true, now: t0 + 100 * 60_000 });
    const actPruned = pruned.cycles.find((c) => c.active);
    assert.equal(actPruned.checkpoints.length, 64);
    assert.equal(actPruned.checkpoints[0].fraction, 0.91, '裁剪时必须保留周期首点作为起始锚点');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('mergeAndSaveQuotaSamples + analyzeQuotaCycle: 分段回归校准、跨设备/暗扣缺口隔离与未定价模型保护', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-quota-cal-'));
  try {
    const t0 = Date.parse('2026-12-01T10:00:00Z');
    const resetMs = t0 + 5 * 3600 * 1000;

    // 模拟 4 阶段：
    // 1) 首点已掉 5% 但本机 0 请求（他机消耗或采样前消耗）-> hasRemoteGap=true
    // 2) 本机消耗 $10 / 10 req / 5M tok，官方余额 95% -> 93%（-2%）
    // 3) 间隔 2 分钟发生 3% 纯外部/暗扣（93% -> 90%，本机请求不变）-> remoteGapLocked=true 并跳过该段
    // 4) 本机再消耗 $15 / 15 req / 7.5M tok，官方余额 90% -> 87%（-3%）
    const timeline = [
      { atMs: t0, frac: 0.95, obs: { observedCost: 0, observedTokens: 0, observedRequests: 0 } },
      { atMs: t0 + 120_000, frac: 0.93, obs: { observedCost: 10, observedTokens: 5_000_000, observedRequests: 10 } },
      { atMs: t0 + 240_000, frac: 0.90, obs: { observedCost: 10, observedTokens: 5_000_000, observedRequests: 10 } },
      { atMs: t0 + 360_000, frac: 0.87, obs: { observedCost: 25, observedTokens: 12_500_000, observedRequests: 25 } }
    ];

    for (const step of timeline) {
      mergeAndSaveQuotaSamples([{
        id: 'tiangong::gemini-5h',
        bucketId: 'gemini-5h',
        group: 'Gemini Models',
        window: '5h',
        fraction: step.frac,
        resetTimeMs: resetMs,
        atMs: step.atMs
      }], {
        dataDir,
        now: step.atMs,
        observeUsage: ({ untilMs }) => {
          // 按时间点回算精确返回该时刻对应的累计观测
          let matched = timeline[0].obs;
          for (const item of timeline) {
            if (item.atMs <= untilMs) matched = item.obs;
          }
          return matched;
        }
      });
    }

    const snap = readQuotaSamples({ dataDir, freshnessMinutes: 10, now: t0 + 400_000 });
    assert.equal(snap.fiveHour.hasRemoteGap, true, '应识别出跨设备/未归因扣费缺口');
    assert.equal(snap.fiveHour.observedCostUsd, 25);
    assert.equal(snap.fiveHour.observedRequests, 25);
    // 有效本机分段合计 -5% 对应 $25 => 满池 $500、每 1% = $5.00、剩余 87% = $435
    assert.equal(snap.fiveHour.estimateUsd, 500);
    assert.equal(snap.fiveHour.usdPerPct, 5);
    assert.equal(snap.fiveHour.remainingUsd, 435);
    assert.equal(snap.fiveHour.confidence, 'medium');

    // 验证未定价新模型（unpricedRequests > 0）保护：保留 token 估算但暂停美元外推
    const unpricedCal = analyzeQuotaCycle({
      id: 'tiangong::gemini-5h',
      bucketId: 'gemini-5h',
      window: '5h',
      resetTimeMs: resetMs,
      lastAt: t0 + 180_000,
      checkpoints: [
        { atMs: t0, fraction: 1, observedCost: 0, observedTokens: 0, observedRequests: 0 },
        { atMs: t0 + 120_000, fraction: 0.96, observedCost: 8, observedTokens: 4_000_000, observedRequests: 6, unpricedRequests: 2 }
      ]
    }, { now: t0 + 180_000 });
    assert.equal(unpricedCal.estimateUsd, null, '存在未定价请求时必须暂停美元外推');
    assert.equal(unpricedCal.usdPerPct, null);
    assert.equal(unpricedCal.estimateTokens, 100_000_000);
    assert.equal(unpricedCal.confidence, 'low');

    // 验证首点延迟回算恢复（anchorRecoveredFromZero）：首点由 0 req 补全为 5 req 后自动解除未锁定 hasRemoteGap
    const recoverDir = mkdtempSync(join(tmpdir(), 'tg-quota-recover-'));
    try {
      let flushed = false;
      mergeAndSaveQuotaSamples([{
        id: 'tiangong::gemini-5h',
        bucketId: 'gemini-5h',
        group: 'Gemini Models',
        window: '5h',
        fraction: 0.98,
        resetTimeMs: resetMs,
        atMs: t0
      }], {
        dataDir: recoverDir,
        now: t0,
        observeUsage: () => ({ observedCost: 0, observedTokens: 0, observedRequests: 0 })
      });
      assert.equal(readQuotaSamples({ dataDir: recoverDir, now: t0 + 10_000 }).fiveHour.hasRemoteGap, true);

      flushed = true;
      mergeAndSaveQuotaSamples([{
        id: 'tiangong::gemini-5h',
        bucketId: 'gemini-5h',
        group: 'Gemini Models',
        window: '5h',
        fraction: 0.95,
        resetTimeMs: resetMs,
        atMs: t0 + 120_000
      }], {
        dataDir: recoverDir,
        now: t0 + 120_000,
        observeUsage: ({ untilMs }) => {
          if (!flushed) return { observedCost: 0, observedTokens: 0, observedRequests: 0 };
          return untilMs <= t0
            ? { observedCost: 10, observedTokens: 4_000_000, observedRequests: 5 }
            : { observedCost: 25, observedTokens: 10_000_000, observedRequests: 12 };
        }
      });
      const recoveredSnap = readQuotaSamples({ dataDir: recoverDir, now: t0 + 130_000 });
      assert.equal(recoveredSnap.fiveHour.hasRemoteGap, false, '首点回算恢复后应自动清除临时缺口标记');
      assert.equal(recoveredSnap.fiveHour.estimateUsd, 500);
      assert.equal(recoveredSnap.fiveHour.usdPerPct, 5);
    } finally {
      rmSync(recoverDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('createLocalUsageObserver + sampleQuotaOnce: 基于临时 SQLite 增量统计同周期可见消费并严格按池隔离', async () => {
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-quota-sql-app-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-quota-sql-data-'));
  try {
    const convDir = join(appRoot, 'conversations');
    mkdirSync(convDir, { recursive: true });

    const now = Date.parse('2026-12-01T12:00:00Z');
    const reset5h = now + 2 * 3600 * 1000; // cycleStart = now - 3h = 09:00Z
    const resetWeekly = now + 5 * 24 * 3600 * 1000;

    const dbPath = join(convDir, 'conv-quota-obs-1.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);');

    // 1) 周期之前的旧 Gemini 调用（08:00Z，不应计入当前 5h 窗口，但应计入周窗口）
    db.prepare('INSERT INTO steps VALUES (?, ?)').run(1, buildStepMetadataBlob(now - 4 * 3600 * 1000));
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, buildGenMetadataBlob({
      modelName: 'Gemini 4 Neon (XHigh)',
      inputTokens: 1_000_000, // $3.00
      cacheReadTokens: 0,
      outputTokens: 0,
      stepIndex: 1
    }));

    // 2) 当前 5h 周期内的 4 次 Gemini 4 Neon 调用（每条 $3.00 -> 合计 $12.00）
    for (let i = 0; i < 4; i++) {
      const stepIdx = 10 + i;
      db.prepare('INSERT INTO steps VALUES (?, ?)').run(stepIdx, buildStepMetadataBlob(now - (40 - i * 5) * 60_000));
      db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(stepIdx, buildGenMetadataBlob({
        modelName: 'Gemini 4 Neon (XHigh)',
        inputTokens: 500_000,   // $1.50
        cacheReadTokens: 0,
        outputTokens: 100_000,  // $1.50 => $3.00/req
        stepIndex: stepIdx
      }));
    }

    // 3) 当前 5h 周期内的 Claude 3P 调用（绝不能混入 Gemini 池！）
    db.prepare('INSERT INTO steps VALUES (?, ?)').run(30, buildStepMetadataBlob(now - 10 * 60_000));
    db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(30, buildGenMetadataBlob({
      modelName: 'Claude Opus 5.5 (High)',
      inputTokens: 1_000_000, // $4.00
      cacheReadTokens: 0,
      outputTokens: 0,
      stepIndex: 30
    }));
    db.close();

    const observer = createLocalUsageObserver({ appDataDir: appRoot, dataDir });
    const mockFetcher = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        response: {
          groups: [
            {
              displayName: 'Gemini Models',
              buckets: [
                { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.96, resetTime: new Date(reset5h).toISOString() },
                { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.99, resetTime: new Date(resetWeekly).toISOString() }
              ]
            },
            {
              displayName: 'Claude and GPT models',
              buckets: [
                { bucketId: '3p-5h', window: '5h', remainingFraction: 0.98, resetTime: new Date(reset5h).toISOString() }
              ]
            }
          ]
        }
      })
    });

    const res = await sampleQuotaOnce({
      dataDir,
      appDataDir: appRoot,
      lsAddress: '127.0.0.1:5387',
      csrfToken: 'tok',
      fetcher: mockFetcher,
      usageObserver: observer,
      now
    });

    assert.equal(res.ok, true);
    assert.equal(observer.getCachedCount(), 1);
    // 5h 仅计入周期内的 4 次 Neon ($12.00)，排除周期前的 $3 与 Claude 的 $4
    assert.equal(res.quota.fiveHour.observedRequests, 4);
    assert.equal(res.quota.fiveHour.observedCostUsd, 12);
    assert.equal(res.quota.fiveHour.estimateUsd, 300); // $12 / 4% = $300
    assert.equal(res.quota.fiveHour.usdPerPct, 3);
    assert.equal(res.quota.fiveHour.remainingUsd, 288);
    assert.equal(res.quota.fiveHour.hasRemoteGap, false);

    // weekly 计入 5 次 Gemini ($15.00)，同样不含 Claude
    assert.equal(res.quota.weekly.observedRequests, 5);
    assert.equal(res.quota.weekly.observedCostUsd, 15);
    assert.equal(res.quota.weekly.estimateUsd, 1500); // $15 / 1% = $1500

    // 校验 3p 桶独立归因了 Claude $4.00
    const hist3p = readQuotaHistory({ dataDir, bucketId: '3p-5h', now });
    assert.equal(hist3p.cycles.length, 1);
    assert.equal(hist3p.cycles[0].observedRequests, 1);
    assert.equal(hist3p.cycles[0].observedCostUsd, 4);

    const cache = join(dataDir, 'usage-observer.cache');
    const restore = (start, options = {}) => {
      const next = createLocalUsageObserver({ appDataDir: appRoot, dataDir, ...options });
      next.refresh(now, start);
      return next.measureRange('gemini', start, now);
    };
    const week = now - 7 * 86400000;
    assert.equal(readDerived(cache).rows.length, 1);
    assert.equal(restore(week).observedRequests, 5);
    const priceKey = readDerived(cache).source;
    restore(week, { getPricingRates: () => [] });
    assert.notEqual(readDerived(cache).source, priceKey);
    writeFileSync(cache, '{');
    assert.equal(restore(now - 3600000).observedRequests, 4);
    assert.equal(restore(week).observedRequests, 5);
    const writer = new DatabaseSync(dbPath);
    try {
      writer.exec('PRAGMA journal_mode=WAL; DELETE FROM gen_metadata WHERE idx=1');
      assert.equal(restore(week).observedRequests, 4);
      writer.exec('DELETE FROM gen_metadata WHERE idx=10');
      assert.equal(restore(week).observedRequests, 3);
    } finally { writer.close(); }
    rmSync(dbPath);
    assert.equal(restore(week).observedRequests, 0);
    assert.deepEqual(readDerived(cache).rows, []);
  } finally {
    rmSync(appRoot, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
