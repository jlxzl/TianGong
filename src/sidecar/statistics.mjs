// 由同一份 Sidecar 产物启动。每类写任务串行，已有账本的普通查询可并行读取原子快照。
import { fork } from 'node:child_process';
import { stamp } from '../core/derived-cache.mjs';
import { existsSync } from 'node:fs';
import { scanCacheTelemetryOnce } from '../core/cache-monitor.mjs';
import { getContextLedgerPath, scanContextLedgerOnce, queryInsightsOverview } from '../core/context-ledger.mjs';
import { scanPrefixFingerprintsOnce } from '../core/prefix-fingerprint.mjs';
import { sampleQuotaOnce, createLocalUsageObserver } from '../core/quota-sampler.mjs';
import { getPricingCachePath, hydrateRuntimePricing } from '../core/pricing-store.mjs';

export function serveStatistics() {
  let pricingStamp;
  const catalogTracker = { emptyCount: 0 };
  let observer;
  async function execute(kind, args, dataDir, appDataDir, readOnly) {
    const opts = { dataDir, appDataDir, now: args.now ?? Date.now(), readOnly };
    const current = stamp(getPricingCachePath(dataDir));
    if (pricingStamp !== current) {
      const pricing = hydrateRuntimePricing({ dataDir });
      // 文件存在但未读到有效快照时，下次任务重试，避免把临时回退当作已同步。
      pricingStamp = current && !pricing.checkedAtMs ? undefined : current;
    }
    if (kind === 'quota') {
      if (args.enableUsageObservation || appDataDir) observer ??= createLocalUsageObserver(opts);
      return sampleQuotaOnce({ ...args, ...opts, catalogTracker, usageObserver: observer });
    }
    if (kind === 'cache') return scanCacheTelemetryOnce(opts);
    if (kind === 'ledger' || args.params?.forceRefresh) scanPrefixFingerprintsOnce(opts);
    if (kind === 'ledger') return scanContextLedgerOnce(opts);
    if (kind === 'overview') return queryInsightsOverview(args.params, opts);
    throw new Error('未知统计任务');
  }
  process.once('disconnect', () => process.exit(0));
  process.on('message', async ({ id, kind, args, dataDir, appDataDir, readOnly }) => {
    let response;
    try { response = { id, result: await execute(kind, args, dataDir, appDataDir, readOnly) }; }
    catch (err) { response = { id, error: String(err.message || err).slice(0, 240) }; }
    if (process.connected) process.send(response);
  });
}

export function createStatistics({ entry, dataDir, appDataDir, timeoutMs = 300000 }) {
  const lanes = new Map();
  const pending = new Map();
  let seq = 0;
  let stopped = false;
  function open(name) {
    // 文件锁以进程号判活，独立进程异常退出后才能安全回收遗留锁。
    const worker = fork(new URL(entry), ['--tiangong-statistics'], {
      execArgv: [], windowsHide: true, serialization: 'advanced', stdio: ['ignore', 'ignore', 'inherit', 'ipc']
    });
    const lane = { worker, queue: [] };
    lanes.set(name, lane);
    lane.close = error => {
      if (lanes.get(name) !== lane) return;
      lanes.delete(name);
      clearTimeout(lane.timer);
      for (const task of lane.queue.splice(0)) task.reject(error);
      if (!worker.pid || worker.exitCode !== null || worker.signalCode !== null) return;
      return new Promise(resolve => {
        worker.once('exit', resolve);
        worker.kill();
      });
    };
    lane.start = () => {
      const task = lane.queue[0];
      if (!task) return;
      lane.timer = setTimeout(() => lane.close(new Error('统计超时，请重试')), timeoutMs);
      try { worker.send(task.message); }
      catch (error) { lane.close(error); }
    };
    worker.on('message', ({ id, result, error }) => {
      if (lane.queue[0]?.message.id !== id) return;
      clearTimeout(lane.timer);
      const task = lane.queue.shift();
      if (error) task.reject(new Error(error));
      else task.resolve(result);
      lane.start();
    });
    worker.on('error', lane.close);
    worker.on('exit', code => lane.close(new Error(`统计进程退出 ${code}`)));
    return lane;
  }
  function run(kind, args = {}, retryOnWriter = false) {
    if (stopped) return Promise.reject(new Error('统计服务已停止'));
    const key = JSON.stringify([kind, args, retryOnWriter]);
    if (pending.has(key)) return pending.get(key);
    const name = kind === 'overview' && (retryOnWriter || args.params?.forceRefresh || !existsSync(getContextLedgerPath(dataDir))) ? 'ledger' : kind;
    const promise = new Promise((resolve, reject) => {
      const lane = lanes.get(name) || open(name);
      if (lane.queue.length >= 16) return reject(new Error('统计任务繁忙，请稍后重试'));
      lane.queue.push({ message: { id: ++seq, kind, args, dataDir, appDataDir, readOnly: name === 'overview' }, resolve, reject });
      if (lane.queue.length === 1) lane.start();
    }).then(result => name === 'overview' && result?.needsScan ? run(kind, args, true) : result)
      .finally(() => pending.delete(key));
    pending.set(key, promise);
    return promise;
  }
  return { run, async stop() {
    stopped = true;
    await Promise.all([...lanes.values()].map(lane => lane.close(new Error('统计服务已停止'))));
  } };
}
