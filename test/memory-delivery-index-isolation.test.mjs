/**
 * 记忆送达索引层的依赖隔离门禁
 * - 断言 memory-delivery-index.mjs 打包后不引入 Antigravity 数据库、规则来源收集与指纹模块
 * - 断言 memory-delivery.mjs 仍导出全部原有公共符号（迁移后对外契约不变）
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const FORBIDDEN_MODULES = [
  'src/core/antigravity-db.mjs',
  'src/core/prefix-fingerprint.mjs',
  'src/core/resident-rules.mjs'
];

const PUBLIC_SYMBOLS = [
  'getMemoryIndexPathForHook',
  'clearMemoryIndexHookCache',
  'readMemoryIndexForHook',
  'computeSessionStartDelivery',
  'resolveDeliveryScope',
  'resolveSessionIdentity',
  'deliveryStateKey',
  'normalizeDeliveryState',
  'readDeliveryState',
  'patchDeliveryState',
  'loadDeliverableEntries',
  'evaluateSessionStart',
  'evaluateMemoryDeliveryPreInvocation',
  'applyMemoryDeliveryPreToolUse',
  'computeDispatchBriefRewrite',
  'collectLastStepCommandErrors'
];

test('记忆送达索引层不引入 Antigravity 数据库', async () => {
  const result = await esbuild.build({
    entryPoints: [resolve(rootDir, 'src/modules/quota-guard/memory-delivery-index.mjs')],
    bundle: true,
    write: false,
    metafile: true,
    platform: 'node',
    format: 'esm',
    external: ['node:*'],
    logLevel: 'silent'
  });
  const inputs = Object.keys(result.metafile.inputs).map((path) => path.replaceAll('\\', '/'));
  for (const forbidden of FORBIDDEN_MODULES) {
    assert.ok(
      !inputs.some((path) => path.endsWith(forbidden.replace(/^.*\//, '')) && path.includes(forbidden.split('/')[1])),
      `索引层不应包含 ${forbidden}`
    );
  }
  assert.ok(inputs.some((path) => path.includes('memory-delivery-index.mjs')), '应包含索引层自身');
});

test('记忆送达对外契约：迁移后公共符号仍齐全', async () => {
  const mod = await import('../src/modules/quota-guard/memory-delivery.mjs');
  for (const name of PUBLIC_SYMBOLS) {
    assert.equal(typeof mod[name], 'function', `缺少公共符号 ${name}`);
  }
  const index = await import('../src/modules/quota-guard/memory-delivery-index.mjs');
  for (const name of ['computeSessionStartDelivery', 'resolveDeliveryScope', 'readDeliveryState', 'patchDeliveryState']) {
    assert.equal(mod[name], index[name], `${name} 必须是同一份实现，不得保留副本`);
  }
});
