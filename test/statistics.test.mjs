import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createFixtureEnv } from './helpers/hooks-fixture.mjs';
import { createStatistics } from '../src/sidecar/statistics.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';
import { createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';

test('无额度快照时首屏不等待采样，手动刷新明确返回失败', { timeout: 5000 }, async t => {
  const env = createFixtureEnv();
  let started = false;
  const pending = Promise.withResolvers();
  const supervisor = createServerSupervisor({ dataDir: env.dataDir });
  const bridge = createCdpBridge({ ...env, supervisor, onRefreshQuota: ({ force }) => {
    if (force) return { ok: false };
    started = true;
    return pending.promise;
  } });
  t.after(async () => { pending.resolve(); await bridge.stop(); await supervisor.stopAll(); env.cleanup(); });
  const state = await bridge.dispatchRpc('panel.getState', {});
  assert.equal(started, true);
  assert.ok(state.settings);
  await assert.rejects(bridge.dispatchRpc('panel.getState', { refreshQuota: true }), /采样未完成/);
});

test('统计进程合并重复请求，异常退出清空排队任务，下次调用恢复', async t => {
  const env = createFixtureEnv();
  const file = join(env.dataDir, 'worker.mjs');
  writeFileSync(file, `process.on('message', ({id,args}) => {
    if (args.crash) process.exit(2);
    if (!args.wait) process.send({id,result:args.value});
  });`);
  const service = createStatistics({ ...env, entry: pathToFileURL(file) });
  t.after(async () => { await service.stop(); env.cleanup(); });
  const first = service.run('quota', { crash: true });
  assert.equal(first, service.run('quota', { crash: true }));
  await Promise.all([first, service.run('quota')].map(p => assert.rejects(p, /统计进程退出 2/)));
  assert.equal(await service.run('quota', { value: 42 }), 42);
  const pending = assert.rejects(service.run('quota', { wait: true }), /已停止/);
  await service.stop();
  await pending;
  await assert.rejects(service.run('quota'), /已停止/);
});

test('overview 统计通道空闲自动休眠、主进程快照复用与透明重拉恢复', async t => {
  const env = createFixtureEnv();
  const ledgerPath = join(env.dataDir, 'context-ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({ version: 1, updatedAt: Date.now(), dailyBuckets: {}, conversations: {}, watermarks: {} }));
  const file = join(env.dataDir, 'overview-worker.mjs');
  writeFileSync(file, `let hits = 0;
  process.on('message', ({id, kind, args}) => {
    hits += 1;
    process.send({
      id,
      result: {
        schemaVersion: 1,
        updatedAt: 1000,
        range: args?.params?.range || 'cycle',
        kpi: { sessionsCount: hits, totalTokens: hits * 100 },
        workerHits: hits
      }
    });
  });`);
  const service = createStatistics({
    ...env,
    entry: pathToFileURL(file),
    overviewIdleMs: 80
  });
  t.after(async () => { await service.stop(); env.cleanup(); });

  const first = await service.warmupOverview({ range: '7d' });
  assert.equal(first?.workerHits, 1);
  assert.equal(service.hasActiveLane('overview'), true);

  // 空闲超过 overviewIdleMs 后 overview 子进程自动退出释放内存
  await new Promise((r) => setTimeout(r, 220));
  assert.equal(service.hasActiveLane('overview'), false, 'overview 子进程空闲超时后应自动休眠退出');

  // 账本未变时直接命中主进程快照（零 worker 启动）
  const cached = await service.run('overview', { params: { range: '7d' } });
  assert.equal(cached.workerHits, 1);
  assert.equal(service.hasActiveLane('overview'), false, '命中主进程快照时不应唤醒已休眠 worker');

  // 账本文件变更后自动穿透主进程快照并透明重拉 worker
  writeFileSync(ledgerPath, JSON.stringify({ version: 1, updatedAt: Date.now() + 5000, dailyBuckets: {}, conversations: { a: {} }, watermarks: {} }));
  const refreshed = await service.run('overview', { params: { range: '7d' } });
  assert.equal(refreshed.workerHits, 1, '重拉的新 worker 计数应从 1 起步且正常返回最新结果');
  assert.equal(service.hasActiveLane('overview'), true);
});

test('overview 主进程快照防并发 TOCTOU 投毒、尊重 hasLiveEndClip 禁缓存与 forceRefresh 穿透', async t => {
  const env = createFixtureEnv();
  const ledgerPath = join(env.dataDir, 'context-ledger.json');
  writeFileSync(ledgerPath, JSON.stringify({ version: 1, updatedAt: 1000, dailyBuckets: {}, conversations: {}, watermarks: {} }));
  const workerPath = join(env.dataDir, 'sidecar.mjs');
  const lightWorkerPath = join(env.dataDir, 'statistics-worker.mjs');
  writeFileSync(workerPath, 'throw new Error("不应在同级存在 statistics-worker.mjs 时回退加载 sidecar.mjs");');
  writeFileSync(lightWorkerPath, `let hits = 0;
  process.on('message', ({id, kind, args, readOnly}) => {
    hits += 1;
    const delay = Number(args?.params?.delayMs || 0);
    const respond = () => process.send({
      id,
      result: {
        schemaVersion: 1,
        updatedAt: 1000 + hits,
        range: args?.params?.range || 'cycle',
        quotaCycle: { available: true, mode: 'cycle', startMs: 1000, endMs: Date.now(), resetTimeMs: Date.now() + 3600_000 },
        kpi: { sessionsCount: hits, totalTokens: hits * 100 },
        workerHits: hits,
        readOnly
      },
      meta: { hasLiveEndClip: Boolean(args?.params?.simulateLiveClip), usedPrefixChanges: false }
    });
    if (delay > 0) setTimeout(respond, delay);
    else respond();
  });`);

  const service = createStatistics({
    ...env,
    entry: pathToFileURL(workerPath),
    overviewIdleMs: 0
  });
  t.after(async () => { await service.stop(); env.cleanup(); });

  // 1. 并发 TOCTOU：请求 A 在途时磁盘账本变更为 S2，A 的旧结果绝不得写入 S2 键
  const slowReq = service.run('overview', { params: { range: '7d', delayMs: 80 } });
  await new Promise((r) => setTimeout(r, 20));
  writeFileSync(ledgerPath, JSON.stringify({ version: 1, updatedAt: 2000, dailyBuckets: {}, conversations: { newer: {} }, watermarks: {} }));
  const slowRes = await slowReq;
  assert.equal(slowRes.workerHits, 1);
  const afterDrift = await service.run('overview', { params: { range: '7d', delayMs: 0 } });
  assert.equal(afterDrift.workerHits, 2, '异步期间 stamp 漂移后不得复用旧快照，必须重新向 worker 取值');

  // 2. hasLiveEndClip=true 时拒绝写入主进程快照
  const clip1 = await service.run('overview', { params: { range: 'cycle', simulateLiveClip: true } });
  const clip2 = await service.run('overview', { params: { range: 'cycle', simulateLiveClip: true } });
  assert.equal(clip2.workerHits, clip1.workerHits + 1, '存在 hasLiveEndClip 时主进程快照不得复用');

  // 3. forceRefresh 必须穿透主进程快照并路由到非只读 ledger 写通道
  const forced = await service.run('overview', { params: { range: '7d', forceRefresh: true } });
  assert.equal(forced.readOnly, false, 'forceRefresh 必须走可写 ledger 通道而非只读 overview 通道');
});
