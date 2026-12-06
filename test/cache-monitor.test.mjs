import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import {
  getCacheStatsPath,
  readCacheStats,
  scanCacheTelemetryOnce,
  startCacheMonitor
} from '../src/core/cache-monitor.mjs';
import { readEvents } from '../src/core/events.mjs';
import { setRuntimePricingRates } from '../src/core/models.mjs';
import { scanPrefixFingerprintsOnce } from '../src/core/prefix-fingerprint.mjs';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './helpers/protobuf-fixture.mjs';

function createMonitorEnv() {
  const root = mkdtempSync(join(tmpdir(), 'tg-cache-mon-'));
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

test('cache-monitor: 首轮豁免、24h/7d 加权命中率、切模型冷启动、大工具输出不误报与增量幂等', () => {
  const env = createMonitorEnv();
  const now = Date.now();
  const min = 60 * 1000;
  const hour = 60 * min;

  try {
    // 1. 历史会话（3 天前）：idx=0 首轮不计入分母，idx=1 计入 7d（80K/100K = 80%）
    const ts3d = now - 3 * 24 * hour;
    env.writeConvDb('conv-old-7d', [
      { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 40000, cacheReadTokens: 0, stepIndex: 2, ts: ts3d },
      { idx: 1, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 20000, cacheReadTokens: 80000, stepIndex: 4, ts: ts3d + min }
    ]);

    // 2. 当天 Orchestrator + 大工具输出会话：
    // - idx=0 首轮 Neon (35K, cache=0)：不计入命中率且不报异常
    // - idx=1 Neon 热命中 (10K in + 90K cache = 100K)
    // - idx=2 首次切入 Hydrogen (80K in + 0 cache = 80K)：记 firstSwitchColdStarts，不报异常
    // - idx=3 Hydrogen 正常大工具输出 (100K in + 100K cache = 200K, cache >= 80K*0.7)：不误报异常
    const tsRecent = now - 20 * min;
    env.writeConvDb('conv-orch-24h', [
      { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 35000, cacheReadTokens: 0, stepIndex: 2, ts: tsRecent },
      { idx: 1, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 10000, cacheReadTokens: 90000, stepIndex: 5, ts: tsRecent + min },
      { idx: 2, modelName: 'Gemini 4 Hydrogen (High)', inputTokens: 80000, cacheReadTokens: 0, stepIndex: 8, ts: tsRecent + 2 * min },
      { idx: 3, modelName: 'Gemini 4 Hydrogen (High)', inputTokens: 100000, cacheReadTokens: 100000, stepIndex: 10, ts: tsRecent + 3 * min }
    ]);

    const firstScan = scanCacheTelemetryOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(firstScan.ok, true);
    assert.equal(firstScan.newRecords, 6);
    assert.equal(firstScan.newUnexpectedDrops, 0);

    // 验证 24h 与 7d 加权命中率：
    // 24h: (90K + 0 + 100K) / (100K + 80K + 200K) = 190 / 380 = 50.0%
    // 7d:  (80K + 190K) / (100K + 380K) = 270 / 480 = 56.3% (56.25 -> 56.3)
    const stats1 = firstScan.stats;
    assert.equal(stats1.summary24h.calls, 3);
    assert.equal(stats1.summary24h.totalInputTokens, 380000);
    assert.equal(stats1.summary24h.cacheReadTokens, 190000);
    assert.equal(stats1.summary24h.hitRatePct, 50.0);
    assert.equal(stats1.summary24h.firstSwitchColdStarts, 1);
    assert.equal(stats1.summary24h.unexpectedDrops, 0);

    assert.equal(stats1.summary7d.calls, 4);
    assert.equal(stats1.summary7d.totalInputTokens, 480000);
    assert.equal(stats1.summary7d.cacheReadTokens, 270000);
    assert.equal(stats1.summary7d.hitRatePct, 56.3);
    assert.equal(readEvents({ dataDir: env.dataDir }).length, 0);

    // 3. 幂等二次扫描：不重复计数
    const secondScan = scanCacheTelemetryOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 1000 });
    assert.equal(secondScan.ok, true);
    assert.equal(secondScan.newRecords, 0);
    assert.equal(secondScan.stats.summary24h.calls, 3);
    assert.equal(secondScan.stats.summary7d.calls, 4);

    // 4. 增量追加 idx=4（Hydrogen 热缓存续跑 200K cache / 205K total）：仅增量统计第 4 条
    env.writeConvDb('conv-orch-24h', [
      { idx: 4, modelName: 'Gemini 4 Hydrogen (High)', inputTokens: 5000, cacheReadTokens: 200000, stepIndex: 12, ts: tsRecent + 4 * min }
    ]);
    const thirdScan = scanCacheTelemetryOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 2000 });
    assert.equal(thirdScan.newRecords, 1);
    assert.equal(thirdScan.stats.summary24h.calls, 4);
    assert.equal(thirdScan.stats.summary24h.totalInputTokens, 585000);
    assert.equal(thirdScan.stats.summary24h.cacheReadTokens, 390000);
    assert.equal(thirdScan.stats.summary24h.hitRatePct, 66.7);
  } finally {
    env.cleanup();
  }
});

test('cache-monitor: 精准区分长闲置/重启/压缩失效 与 同模型短间隔突发掉 0 异常', () => {
  const env = createMonitorEnv();
  const now = Date.now();
  const min = 60 * 1000;

  try {
    // 1. 长闲置（11 分钟 >= 10 分钟默认 TTL）掉 0 -> idleOrRestartDrops，不写异常
    env.writeConvDb('conv-idle-drop', [
      { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 60000, cacheReadTokens: 0, stepIndex: 2, ts: now - 21 * min },
      { idx: 1, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 65000, cacheReadTokens: 0, stepIndex: 5, ts: now - 10 * min }
    ]);

    // 2. 短间隔（2 分钟）但 transcript 含 server restart -> idleOrRestartDrops，不写异常
    env.writeConvDb('conv-restart-drop', [
      { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 60000, cacheReadTokens: 0, stepIndex: 2, ts: now - 8 * min },
      { idx: 1, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 62000, cacheReadTokens: 0, stepIndex: 6, ts: now - 6 * min }
    ]);
    env.writeTranscript('conv-restart-drop', [
      { step_index: 2, type: 'PLANNER_RESPONSE', content: 'ok' },
      { step_index: 4, type: 'SYSTEM_MESSAGE', content: '[Notice] All your subagents and background tasks have been stopped due to server restart.' },
      { step_index: 6, type: 'PLANNER_RESPONSE', content: 'restarted' }
    ]);

    // 3. 短间隔（1 分钟）但 transcript 含 CHECKPOINT 压缩标记 -> idleOrRestartDrops，不写异常
    env.writeConvDb('conv-compact-drop', [
      { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 80000, cacheReadTokens: 0, stepIndex: 2, ts: now - 7 * min },
      { idx: 1, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 55000, cacheReadTokens: 0, stepIndex: 5, ts: now - 6 * min }
    ]);
    env.writeTranscript('conv-compact-drop', [
      { step_index: 2, type: 'PLANNER_RESPONSE', content: 'working' },
      { step_index: 4, type: 'CHECKPOINT', content: '# Resuming from a compaction' },
      { step_index: 5, type: 'PLANNER_RESPONSE', content: 'resumed' }
    ]);

    // 4. 真实突发掉 0：同模型、间隔 2.5 分钟、无重启/压缩、91K cache_read=0
    env.writeConvDb('conv-unexpected-drop', [
      { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 85000, cacheReadTokens: 0, stepIndex: 2, ts: now - 5 * min },
      { idx: 1, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 3000, cacheReadTokens: 85000, stepIndex: 4, ts: now - 4 * min },
      { idx: 2, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 91000, cacheReadTokens: 0, stepIndex: 7, ts: now - 1.5 * min }
    ]);
    env.writeTranscript('conv-unexpected-drop', [
      { step_index: 2, type: 'PLANNER_RESPONSE', content: 'step 2' },
      { step_index: 4, type: 'PLANNER_RESPONSE', content: 'step 4' },
      { step_index: 5, type: 'USER_INPUT', content: '<USER_REQUEST>继续分析</USER_REQUEST>' },
      { step_index: 7, type: 'PLANNER_RESPONSE', content: 'step 7' }
    ]);

    const res = scanCacheTelemetryOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(res.ok, true);
    assert.equal(res.newUnexpectedDrops, 1);
    assert.equal(res.stats.summary24h.idleOrRestartDrops, 3);
    assert.equal(res.stats.summary24h.unexpectedDrops, 1);
    assert.ok(res.stats.summary24h.unexpectedWasteUsd > 0.2);

    const events = readEvents({ dataDir: env.dataDir });
    assert.equal(events.length, 1);
    assert.equal(events[0].id, 'cache-drop-conv-une-2');
    assert.equal(events[0].event, 'CacheMonitor');
    assert.equal(events[0].rule, 'cache_unexpected_drop');
    assert.equal(events[0].action, 'anomaly');
    assert.equal(events[0].estimatedSavedUsd, 0, '缓存掉0损耗绝不能计入节省额');
    assert.match(events[0].target, /Gemini 4 Neon \(XHigh\).*91K ctx/);
    assert.match(events[0].reason, /2\.5 分钟/);

    // 再次扫描不得重复写事件或重复累计
    const resAgain = scanCacheTelemetryOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 500 });
    assert.equal(resAgain.newUnexpectedDrops, 0);
    assert.equal(resAgain.stats.summary24h.unexpectedDrops, 1);
    assert.equal(readEvents({ dataDir: env.dataDir }).length, 1);
  } finally {
    env.cleanup();
  }
});

test('cache-monitor: 坏 JSON Fail-Open 与 startCacheMonitor 定时回调及停机清理', async () => {
  const env = createMonitorEnv();
  const now = Date.now();

  try {
    writeFileSync(getCacheStatsPath(env.dataDir), '{broken-cache-json', 'utf8');
    const fallback = readCacheStats({ dataDir: env.dataDir, now });
    assert.equal(fallback.version, 1);
    assert.equal(fallback.summary24h.calls, 0);
    assert.equal(fallback.summary24h.hitRatePct, null);

    env.writeConvDb('conv-live', [
      { idx: 0, modelName: 'Gemini 4 Hydrogen (High)', inputTokens: 30000, cacheReadTokens: 0, stepIndex: 1, ts: now - 120000 },
      { idx: 1, modelName: 'Gemini 4 Hydrogen (High)', inputTokens: 4000, cacheReadTokens: 30000, stepIndex: 3, ts: now - 60000 }
    ]);

    const updates = [];
    const monitor = startCacheMonitor({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      getSettings: () => ({ enabled: true, modules: { quotaGuard: { enabled: true } } }),
      pollIntervalMs: 60_000,
      initialDelayMs: 0,
      onUpdated: (stats) => updates.push(stats)
    });

    const scanRes = await monitor.scanNow({ force: true, now });
    monitor.stop();

    assert.equal(scanRes.ok, true);
    assert.ok(updates.length >= 1);
    assert.equal(updates[updates.length - 1].summary24h.calls, 1);
    assert.equal(updates[updates.length - 1].summary24h.hitRatePct, 88.2);
  } finally {
    env.cleanup();
  }
});

test('cache-monitor R1 回归: M1 WAL 增量水位不漏扫、旧状态不误重扫、M4 跨工作区归因隔离', () => {
  const env = createMonitorEnv();
  const now = Date.now();
  const min = 60 * 1000;
  let liveDb = null;

  try {
    // [M1] 1. WAL 模式 DB：插入首条记录后关闭并回拨主库 mtime 到 now - 60_000
    const walDbPath = join(env.appDataDir, 'conversations', 'conv-wal-mon.db');
    const initDb = new DatabaseSync(walDbPath);
    initDb.exec(
      'PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; ' +
      'CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); ' +
      'CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);'
    );
    initDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      buildGenMetadataBlob({
        modelName: 'Gemini 4 Neon (XHigh)',
        inputTokens: 60000,
        cacheReadTokens: 0,
        outputTokens: 200,
        stepIndex: 1
      })
    );
    initDb.prepare('INSERT INTO steps VALUES (?, ?)').run(1, buildStepMetadataBlob(now - 90_000));
    initDb.close();

    const oldDbSec = (now - 60_000) / 1000;
    utimesSync(walDbPath, oldDbSec, oldDbSec);
    const dbMtimeBefore = Math.floor(statSync(walDbPath).mtimeMs);

    const firstScan = scanCacheTelemetryOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(firstScan.ok, true);
    assert.equal(firstScan.newRecords, 1);

    // 验证去掉 lastDbFingerprint 的旧版 cache-stats.json 在无 .db-wal 时不触发全量重扫
    const statsFile = getCacheStatsPath(env.dataDir);
    const legacyJson = JSON.parse(readFileSync(statsFile, 'utf8'));
    delete legacyJson.conversations['conv-wal-mon'].lastDbFingerprint;
    writeFileSync(statsFile, JSON.stringify(legacyJson, null, 2), 'utf8');
    const legacyIdempotent = scanCacheTelemetryOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 1000 });
    assert.equal(legacyIdempotent.scannedFiles, 0);
    assert.equal(legacyIdempotent.newRecords, 0);

    // 保持连接打开并插入第 2 条记录（仅写 .db-wal，主 .db mtimeMs 不变），并把 wal mtime 回拨出 5s 宽限期
    liveDb = new DatabaseSync(walDbPath);
    liveDb.exec('PRAGMA wal_autocheckpoint=0;');
    liveDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      1,
      buildGenMetadataBlob({
        modelName: 'Gemini 4 Neon (XHigh)',
        inputTokens: 5000,
        cacheReadTokens: 60000,
        outputTokens: 200,
        stepIndex: 2
      })
    );
    liveDb.prepare('INSERT INTO steps VALUES (?, ?)').run(2, buildStepMetadataBlob(now - 45_000));
    const walPath = `${walDbPath}-wal`;
    const walSec = (now - 30_000) / 1000;
    utimesSync(walPath, walSec, walSec);
    assert.equal(Math.floor(statSync(walDbPath).mtimeMs), dbMtimeBefore, '主 .db mtime 不应变化');

    const walScan = scanCacheTelemetryOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: now + 2000 });
    assert.equal(walScan.ok, true);
    assert.equal(walScan.newRecords, 1, '仅写 .db-wal 时应检测到新记录');
    liveDb.close();
    liveDb = null;

    // [M4] 跨工作区掉缓存归因隔离：只修改 wsA/AGENTS.md，wsB 与远端会话事件不得含 <workspace>/AGENTS.md
    const wsA = join(env.root, 'ws-a');
    const wsB = join(env.root, 'ws-b');
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });
    const ruleA = join(wsA, 'AGENTS.md');
    writeFileSync(ruleA, '# WS-A v1', 'utf8');
    scanPrefixFingerprintsOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, workspaceRoots: [wsA, wsB], now: now - 10 * min });
    writeFileSync(ruleA, '# WS-A v2 modified', 'utf8');
    scanPrefixFingerprintsOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, workspaceRoots: [wsA, wsB], now: now - 2 * min });

    const sumDb = new DatabaseSync(join(env.appDataDir, 'conversation_summaries.db'));
    sumDb.exec('CREATE TABLE IF NOT EXISTS conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT);');
    sumDb.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?)').run(
      'conv-wsb-drop',
      JSON.stringify([`file:///${wsB.replace(/\\/g, '/')}`])
    );
    sumDb.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?)').run(
      'conv-remote-drop',
      JSON.stringify(['vscode-remote://ssh-remote+host/srv/app'])
    );
    sumDb.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?)').run(
      'conv-wsa-drop',
      JSON.stringify([`file:///${wsA.replace(/\\/g, '/')}`])
    );
    sumDb.close();

    for (const cid of ['conv-wsb-drop', 'conv-remote-drop', 'conv-wsa-drop']) {
      env.writeConvDb(cid, [
        { idx: 0, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 80000, cacheReadTokens: 0, stepIndex: 1, ts: now - 4 * min },
        { idx: 1, modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 85000, cacheReadTokens: 0, stepIndex: 3, ts: now - min }
      ]);
    }

    const dropScan = scanCacheTelemetryOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now });
    assert.equal(dropScan.ok, true);
    assert.equal(dropScan.newUnexpectedDrops, 2);
    assert.equal(dropScan.stats.summary24h.idleOrRestartDrops, 1);
    const events = readEvents({ dataDir: env.dataDir, event: 'CacheMonitor' });
    const evWsB = events.find((e) => e.conversationId === 'conv-wsb-drop');
    const evRemote = events.find((e) => e.conversationId === 'conv-remote-drop');
    const evWsA = events.find((e) => e.conversationId === 'conv-wsa-drop');
    assert.ok(evWsB && evRemote);
    assert.equal(evWsA, undefined, 'conv-wsa-drop 归因为 prefix_rule_changed，不得再发 cache_unexpected_drop 异常');
    assert.doesNotMatch(evWsB.reason, /<workspace>\/AGENTS\.md/);
    assert.doesNotMatch(evRemote.reason, /<workspace>\/AGENTS\.md/);
  } finally {
    try { liveDb?.close(); } catch { /* noop */ }
    env.cleanup();
  }
});

test('cache-monitor: 统一口径豁免前缀与图片归因，并按 rowTs 本地日期切换计划调价估算冷启动损耗', () => {
  const env = createMonitorEnv();
  const min = 60 * 1000;
  // 选用 2027-01-20 作为当前基准，使 2027-01-19 与 2027-01-20 处于 7 天窗口内，分别落在 until='2027-01-20' 前后
  const tsPromo = new Date(2027, 0, 19, 12, 0, 0, 0).getTime();
  const tsStd = new Date(2027, 0, 20, 12, 0, 0, 0).getTime();
  const now = tsStd + 5 * min;

  try {
    setRuntimePricingRates([
      {
        model: 'gemini-4-carbon',
        input: 2.0,
        cache: 0.1,
        output: 10.0,
        until: '2027-01-20',
        next: { input: 6.0, cache: 0.3, output: 30.0 }
      }
    ]);

    // 1. 构造 MCP 变更与图片附件掉 0 -> 均应计入 idleOrRestartDrops，不计入 unexpectedDrops
    const cfgDir = join(env.root, 'config');
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, 'mcp_config.json'), '{"mcpServers":{"a":{}}}', 'utf8');
    scanPrefixFingerprintsOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: tsStd - 30 * min });
    writeFileSync(join(cfgDir, 'mcp_config.json'), '{"mcpServers":{"a":{},"b":{}}}', 'utf8');
    scanPrefixFingerprintsOnce({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: tsStd - 23 * min });

    env.writeConvDb('conv-mcp-drop', [
      { idx: 0, modelName: 'Gemini 4 Carbon (High)', inputTokens: 80000, cacheReadTokens: 0, stepIndex: 1, ts: tsStd - 25 * min },
      { idx: 1, modelName: 'Gemini 4 Carbon (High)', inputTokens: 90000, cacheReadTokens: 0, stepIndex: 3, ts: tsStd - 22 * min }
    ]);

    env.writeConvDb('conv-img-only', [
      { idx: 0, modelName: 'Gemini 4 Carbon (High)', inputTokens: 80000, cacheReadTokens: 0, stepIndex: 1, ts: tsStd - 9 * min },
      { idx: 1, modelName: 'Gemini 4 Carbon (High)', inputTokens: 85000, cacheReadTokens: 0, stepIndex: 3, ts: tsStd - 7 * min }
    ]);
    env.writeTranscript('conv-img-only', [
      { step_index: 2, type: 'USER_INPUT', content: 'image attached', media: [{ mime_type: 'image/png' }] }
    ]);

    // 2. 分别在调价前（2027-01-19，promo: input=2, cache=0.1 -> 100K extraWaste = $0.19）与调价后（2027-01-20，standard: input=6, cache=0.3 -> 100K extraWaste = $0.57）发生 upstream_eviction
    env.writeConvDb('conv-promo-day', [
      { idx: 0, modelName: 'Gemini 4 Carbon (High)', inputTokens: 80000, cacheReadTokens: 0, stepIndex: 1, ts: tsPromo - 3 * min },
      { idx: 1, modelName: 'Gemini 4 Carbon (High)', inputTokens: 100000, cacheReadTokens: 0, stepIndex: 3, ts: tsPromo }
    ]);
    env.writeConvDb('conv-std-day', [
      { idx: 0, modelName: 'Gemini 4 Carbon (High)', inputTokens: 80000, cacheReadTokens: 0, stepIndex: 1, ts: tsStd - 3 * min },
      { idx: 1, modelName: 'Gemini 4 Carbon (High)', inputTokens: 100000, cacheReadTokens: 0, stepIndex: 3, ts: tsStd }
    ]);

    const res = scanCacheTelemetryOnce({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      now,
      activeWindowMs: 90 * 24 * 3600 * 1000
    });
    assert.equal(res.ok, true);
    assert.equal(res.newUnexpectedDrops, 2);
    assert.equal(res.stats.summary7d.idleOrRestartDrops, 2);
    assert.equal(res.stats.summary7d.unexpectedDrops, 2);

    const promoHour = Math.floor(tsPromo / (3600 * 1000)) * 3600 * 1000;
    const stdHour = Math.floor(tsStd / (3600 * 1000)) * 3600 * 1000;
    const promoBucket = res.stats.hourlyBuckets.find((b) => b.hourStartMs === promoHour);
    const stdBucket = res.stats.hourlyBuckets.find((b) => b.hourStartMs === stdHour);
    assert.ok(promoBucket && stdBucket);
    assert.equal(promoBucket.unexpectedWasteUsd, 0.19);
    assert.equal(stdBucket.unexpectedWasteUsd, 0.57);

    const events = readEvents({ dataDir: env.dataDir, event: 'CacheMonitor' });
    assert.equal(events.length, 1, '24h 内仅 conv-std-day 写入异常事件');
    assert.equal(events[0].conversationId, 'conv-std-day');
  } finally {
    setRuntimePricingRates(null);
    env.cleanup();
  }
});
