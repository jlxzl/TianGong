/**
 * 插件详情页里写的配置项必须真的生效（防止文档跑在实现前面）。
 * 只测文档明确承诺的键：workspace、budget.cny、budget.usd；未知币种必须被忽略。
 * 同时锁定详情页的关键承诺（卸载、共享库、已知差异），防止重写时丢失。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { budgetOf } from '../src/hosts/dsh/balance.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';
import { CONFIG_SCHEMA } from '../src/hosts/dsh/plugin-config.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function makeRuntime(config) {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-doc-config-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const runtime = createRuntime({ dataDir: join(root, 'data'), workspace, ...config }, { version: '0.25.5' });
  return { root, runtime };
}

test('详情页承诺的配置键真的生效', () => {
  const withCny = makeRuntime({ budget: { cny: 50 } });
  try {
    assert.deepEqual(budgetOf(withCny.runtime), { cny: 50 });
  } finally {
    rmSync(withCny.root, { recursive: true, force: true });
  }

  const withUsd = makeRuntime({ budget: { usd: 5 } });
  try {
    assert.deepEqual(budgetOf(withUsd.runtime), { usd: 5 });
  } finally {
    rmSync(withUsd.root, { recursive: true, force: true });
  }

  const unknown = makeRuntime({ budget: { eur: 5 } });
  try {
    assert.equal(budgetOf(unknown.runtime), null, '未知币种不应被当成预算');
  } finally {
    rmSync(unknown.root, { recursive: true, force: true });
  }

  const withWorkspace = makeRuntime({});
  try {
    assert.equal(withWorkspace.runtime.workspaceRoot().length > 0, true, 'workspace 键应生效');
  } finally {
    rmSync(withWorkspace.root, { recursive: true, force: true });
  }
});

test('配置 schema 与实现一致：只声明实际支持的键', () => {
  const properties = Object.keys(CONFIG_SCHEMA.properties || {});
  assert.deepEqual(properties.sort(), ['budget', 'dataDir', 'profile', 'tiangongHome', 'workspace']);
  assert.deepEqual(Object.keys(CONFIG_SCHEMA.properties.budget.properties || {}).sort(), ['cny', 'usd']);
});

test('详情页保留关键承诺与已知差异', () => {
  const detail = readFileSync(join(rootDir, 'packages', 'dsh', 'docs', 'DETAIL.md'), 'utf8');
  for (const promise of [
    '卸载',
    '共享库',
    '已知差异',
    '不读取 Antigravity 数据库',
    '不做 Google 账号',
    'Fail-Open'
  ]) {
    assert.ok(detail.includes(promise), `详情页缺少承诺：${promise}`);
  }
  assert.match(detail, /会话三 Tab/, '已知差异必须写明宿主原生能力');
  assert.match(detail, /宿主未提供/, '编队消息流要如实标注宿主未提供字段');
});
