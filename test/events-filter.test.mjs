import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import {
  getCacheStatsPath,
  readCacheStats,
  scanCacheTelemetryOnce
} from '../src/core/cache-monitor.mjs';
import { getEventsPath, readEvents } from '../src/core/events.mjs';
import { classifyCacheDrop } from '../src/core/prefix-fingerprint.mjs';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './helpers/protobuf-fixture.mjs';

function createFilterEnv() {
  const root = mkdtempSync(join(tmpdir(), 'tg-events-filter-'));
  const dataDir = join(root, 'plugin_data');
  const appDataDir = join(root, 'agy');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
  mkdirSync(join(appDataDir, 'brain'), { recursive: true });

  return {
    root,
    dataDir,
    appDataDir,
    writeConvDb(convId, rows) {
      const dbPath = join(appDataDir, 'conversations', `${convId}.db`);
      const db = new DatabaseSync(dbPath);
      db.exec(
        'CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); ' +
        'CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, metadata BLOB);'
      );
      for (const r of rows) {
        db.prepare('INSERT OR REPLACE INTO gen_metadata VALUES (?, ?)').run(
          r.idx,
          buildGenMetadataBlob({
            modelName: r.modelName,
            inputTokens: r.inputTokens,
            cacheReadTokens: r.cacheReadTokens,
            outputTokens: r.outputTokens ?? 200,
            stepIndex: r.stepIndex
          })
        );
        if (r.stepIndex !== undefined && r.ts !== undefined) {
          db.prepare('INSERT OR REPLACE INTO steps VALUES (?, ?)').run(
            r.stepIndex,
            buildStepMetadataBlob(r.ts)
          );
        }
      }
      db.close();
    },
    writeTranscript(convId, lines) {
      const dir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
      mkdirSync(dir, { recursive: true });
      const content = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
      writeFileSync(join(dir, 'transcript.jsonl'), content, 'utf8');
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

test('A1 events.jsonl 分流: upstream_eviction 仅计入 cache-stats.json 而不写 events.jsonl；本地可行动 drop 正常写盘且两者均累计统计', () => {
  const env = createFilterEnv();
  const now = Date.now();
  const min = 60 * 1000;

  try {
    // 1. upstream_eviction 场景：短间隔掉缓存、无本地改动
    env.writeConvDb('conv-upstream-evict', [
      { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 80000, cacheReadTokens: 0, stepIndex: 1, ts: now - 10 * min },
      { idx: 1, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 3000, cacheReadTokens: 80000, stepIndex: 3, ts: now - 9 * min },
      { idx: 2, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 90000, cacheReadTokens: 0, stepIndex: 5, ts: now - 7 * min }
    ]);

    // 2. 本地可行动非预期 drop（如 cache_cleanup）：短间隔掉缓存且由本地可行动原因导致
    env.writeConvDb('conv-local-cleanup', [
      { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 85000, cacheReadTokens: 0, stepIndex: 1, ts: now - 6 * min },
      { idx: 1, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 4000, cacheReadTokens: 85000, stepIndex: 3, ts: now - 5 * min },
      { idx: 2, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 95000, cacheReadTokens: 0, stepIndex: 5, ts: now - 3 * min }
    ]);
    env.writeTranscript('conv-local-cleanup', [
      { step_index: 4, type: 'USER_INPUT', content: 'cache_cleanup local state' }
    ]);

    // 3. 可解释压缩（compaction）：计入 idleOrRestartDrops，不计入 unexpectedDrops 也不写异常事件
    env.writeConvDb('conv-expected-compact', [
      { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 70000, cacheReadTokens: 0, stepIndex: 1, ts: now - 4 * min },
      { idx: 1, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 60000, cacheReadTokens: 0, stepIndex: 4, ts: now - 2 * min }
    ]);
    env.writeTranscript('conv-expected-compact', [
      { step_index: 2, type: 'CHECKPOINT', content: '# Resuming from a compaction' }
    ]);

    const res = scanCacheTelemetryOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      now,
      classifyDrop(args) {
        if (Number(args?.currGen?.providerInputTokens) === 95000) {
          return {
            cause: 'cache_cleanup',
            label: '本地缓存目录清理'
          };
        }
        return classifyCacheDrop(args);
      }
    });

    assert.equal(res.ok, true);
    assert.equal(res.newUnexpectedDrops, 2, 'upstream_eviction 与 cache_cleanup 均应计入 newUnexpectedDrops');
    assert.equal(res.stats.summary24h.unexpectedDrops, 2);
    assert.equal(res.stats.summary24h.idleOrRestartDrops, 1);
    assert.ok(res.stats.summary24h.unexpectedWasteUsd > 0.4, '两者 wasteUsd 均应累计');

    const persistedStats = JSON.parse(readFileSync(getCacheStatsPath(env.dataDir), 'utf8'));
    const statsSummary = readCacheStats({ dataDir: env.dataDir, now });
    assert.equal(persistedStats.hourlyBuckets.reduce((acc, b) => acc + b.unexpectedDrops, 0), 2);
    assert.equal(statsSummary.summary24h.unexpectedDrops, 2);

    // 校验 events.jsonl：仅出现本地可行动 drop（conv-local-cleanup），upstream_eviction 绝不写入
    const events = readEvents({ dataDir: env.dataDir, event: 'CacheMonitor' });
    assert.equal(events.length, 1);
    assert.equal(events[0].conversationId, 'conv-local-cleanup');
    assert.equal(events[0].rule, 'cache_unexpected_drop');
    assert.equal(events[0].action, 'anomaly');
    assert.match(events[0].reason, /本地缓存目录清理/);
    assert.equal(events.some((e) => e.conversationId === 'conv-upstream-evict'), false);

    // 幂等再扫一次，events.jsonl 与 cache-stats.json 不重复增长
    const resAgain = scanCacheTelemetryOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 1000 });
    assert.equal(resAgain.newUnexpectedDrops, 0);
    assert.equal(readEvents({ dataDir: env.dataDir, event: 'CacheMonitor' }).length, 1);
    assert.equal(readCacheStats({ dataDir: env.dataDir, now: now + 1000 }).summary24h.unexpectedDrops, 2);
  } finally {
    env.cleanup();
  }
});

test('A1 events.jsonl 分流: 默认生产路径下纯 upstream_eviction 不创建或追加 events.jsonl，统计照常保留', () => {
  const env = createFilterEnv();
  const now = Date.now();
  const min = 60 * 1000;

  try {
    env.writeConvDb('conv-pure-upstream', [
      { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 80000, cacheReadTokens: 0, stepIndex: 1, ts: now - 8 * min },
      { idx: 1, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 3000, cacheReadTokens: 80000, stepIndex: 3, ts: now - 7 * min },
      { idx: 2, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 92000, cacheReadTokens: 0, stepIndex: 5, ts: now - 5 * min }
    ]);

    const res = scanCacheTelemetryOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(res.ok, true);
    assert.equal(res.newUnexpectedDrops, 1);
    assert.equal(res.stats.summary24h.unexpectedDrops, 1);
    assert.ok(res.stats.summary24h.unexpectedWasteUsd > 0.2);
    assert.equal(existsSync(getEventsPath(env.dataDir)), false, '纯 upstream_eviction 场景不应写入 events.jsonl');
  } finally {
    env.cleanup();
  }
});
