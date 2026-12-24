import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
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
