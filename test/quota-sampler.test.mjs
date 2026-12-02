import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  fetchQuotaBucketsFromLs,
  mergeAndSaveQuotaSamples,
  parseQuotaSummaryResponse,
  parseUserStatusFallbackResponse,
  resolveSafeLsOrigin,
  sampleQuotaOnce,
  startQuotaSampler
} from '../src/core/quota-sampler.mjs';
import { readQuotaSamples } from '../src/core/antigravity-db.mjs';
import { startSidecar } from '../src/sidecar/main.mjs';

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
    const savedMid = JSON.parse(readFileSync(join(dataDir, 'quota-samples.json'), 'utf8'));
    const fiveRecMid = savedMid.find((x) => x.id === 'tiangong::gemini-5h');
    assert.equal(fiveRecMid.active, true);
    assert.equal(fiveRecMid.checkpoints.length, 2);

    // 新周期（resetTimeMs 推进 5 小时），checkpoints 自动重置为 1 条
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
    const savedReset = JSON.parse(readFileSync(join(dataDir, 'quota-samples.json'), 'utf8'));
    const fiveRecReset = savedReset.find((x) => x.id === 'tiangong::gemini-5h');
    assert.equal(fiveRecReset.checkpoints.length, 1);

    // 直接使用 readQuotaSamples({ dataDir }) 读取
    const directRead = readQuotaSamples({ dataDir, freshnessMinutes: 10, now: reset1 + 120_000 });
    assert.equal(directRead.available, true);
    assert.equal(directRead.fiveHour.remainingPct, 99);
    assert.equal(directRead.fiveHour.fresh, true);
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
