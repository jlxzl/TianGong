/**
 * DSH 宿主设置投影单元测试
 * - 覆盖：可见字段快照、白名单写回、非法键与非法类型被忽略、宿主设置服务缺失时静默降级
 * - 使用独立临时数据目录
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  HOST_EXPOSED_FIELDS,
  SETTINGS_NAMESPACE,
  applyHostSettings,
  readHostSettings,
  registerHostSettings
} from '../src/hosts/dsh/host-settings.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';

function makeRuntime(tag) {
  const root = mkdtempSync(join(tmpdir(), `tg-dsh-settings-${tag}-`));
  const runtime = createRuntime({ dataDir: join(root, 'data'), tiangongHome: join(root, 'home') }, { version: '0.25.5' });
  return { root, runtime };
}

test('宿主设置：可见字段快照与白名单写回', () => {
  const { root, runtime } = makeRuntime('roundtrip');
  try {
    const before = readHostSettings(runtime.host.dataDir);
    assert.deepEqual(Object.keys(before).sort(), Object.keys(HOST_EXPOSED_FIELDS).sort());
    assert.equal(before.enabled, true);
    assert.equal(before.instantMemoryEnabled, true);
    assert.equal(before.agentToolsEnabled, true);

    const result = applyHostSettings({ enabled: false, autoEvolveEnabled: false }, runtime.host.dataDir);
    assert.deepEqual(result.applied.sort(), ['autoEvolveEnabled', 'enabled']);
    assert.deepEqual(result.ignored, []);
    const after = readHostSettings(runtime.host.dataDir);
    assert.equal(after.enabled, false);
    assert.equal(after.autoEvolveEnabled, false);
    assert.equal(after.instantMemoryEnabled, true, '未提交的字段保持不变');

    // 运行时配置缓存应看到新值
    assert.equal(runtime.settings().enabled, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('宿主设置：非法键与非布尔值被忽略且不写入', () => {
  const { root, runtime } = makeRuntime('reject');
  try {
    const result = applyHostSettings({ unknownKey: true, enabled: 'yes', memoryRecallEnabled: false }, runtime.host.dataDir);
    assert.deepEqual(result.applied, ['memoryRecallEnabled']);
    assert.deepEqual(result.ignored.sort(), ['enabled', 'unknownKey']);
    const after = readHostSettings(runtime.host.dataDir);
    assert.equal(after.enabled, true, '非法类型不得改动原值');
    assert.equal(after.memoryRecallEnabled, false);

    const empty = applyHostSettings({}, runtime.host.dataDir);
    assert.deepEqual(empty.applied, []);
    assert.equal(empty.settings, null, '没有任何合法字段时不写盘');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('宿主设置：设置服务缺失或接口不匹配时静默降级', () => {
  const { root, runtime } = makeRuntime('degrade');
  try {
    const missing = registerHostSettings({ get: () => undefined }, runtime);
    assert.equal(missing.registered, false);
    assert.match(missing.reason, /unavailable/);

    const mismatched = registerHostSettings({ get: () => ({ describe() {} }) }, runtime);
    assert.equal(mismatched.registered, false);

    const calls = [];
    const fake = {
      configure(form) {
        calls.push(form);
      }
    };
    const ok = registerHostSettings({ get: () => fake }, runtime);
    assert.equal(ok.registered, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].namespace, SETTINGS_NAMESPACE);
    const field = calls[0].fields.find((item) => item.key === 'enabled');
    assert.equal(field.read(), true);
    assert.equal(field.write(false), true);
    assert.equal(field.read(), false);
    assert.equal(field.write('nope'), false, '非法值写回失败但不抛出');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
