/**
 * D03 预算提醒接线实测：余额可得且配置阈值时提醒一次，回升后重新武装；
 * 余额不可知时既不提醒也不拦截。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { budgetOf, evaluateBudget, readBalance, resetBalanceState } from '../src/hosts/dsh/balance.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';

function makeRuntime(tag, config = {}) {
  const root = mkdtempSync(join(tmpdir(), `tg-dsh-balance-${tag}-`));
  const runtime = createRuntime({ dataDir: join(root, 'data'), tiangongHome: join(root, 'home'), ...config }, { version: '0.25.5' });
  return { root, runtime };
}

test('余额读取：宿主有账号服务时归一化钱包，无服务时明确不可知', async () => {
  resetBalanceState();
  const { root, runtime } = makeRuntime('read');
  try {
    const withService = {
      get: (name) => (name === 'deepseekAccount' ? {
        getBalance: async () => ({
          status: 'ready',
          value: [{ currency: 'CNY', balance: '12.50' }],
          bonusWallets: [{ currency: 'CNY', balance: '3' }]
        })
      } : undefined)
    };
    const value = await readBalance(withService, { dataDir: runtime.host.dataDir, ttlMs: 0 });
    assert.equal(value.ok, true);
    assert.equal(value.ready, true);
    assert.deepEqual(value.wallets.map((wallet) => `${wallet.kind}:${wallet.currency}:${wallet.balance}`), [
      'recharge:CNY:12.5',
      'bonus:CNY:3'
    ]);

    const signedOut = {
      get: (name) => (name === 'deepseekAccount' ? { getBalance: async () => null } : undefined)
    };
    const second = await readBalance(signedOut, { dataDir: runtime.host.dataDir, ttlMs: 0 });
    assert.equal(second.ok, false);
    assert.equal(second.reason, 'signed_out');

    const none = await readBalance({ get: () => undefined }, { dataDir: runtime.host.dataDir, ttlMs: 0 });
    assert.equal(none.reason, 'account_service_unavailable');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('预算提醒：低于阈值提醒一次，回升后重新武装', () => {
  const budget = { cny: 20 };
  const state = new Map();
  const low = { ready: true, wallets: [{ kind: 'recharge', currency: 'CNY', balance: 12.5 }] };
  const first = evaluateBudget(low, budget, state);
  assert.equal(first.remind, true);
  assert.equal(first.reason, 'below_budget');
  assert.match(first.text, /余额 12\.5 已低于阈值 20/);

  const second = evaluateBudget(low, budget, state);
  assert.equal(second.remind, false);
  assert.equal(second.reason, 'already_reminded');

  const high = { ready: true, wallets: [{ kind: 'recharge', currency: 'CNY', balance: 99 }] };
  assert.equal(evaluateBudget(high, budget, state).reason, 'above_budget');
  const again = evaluateBudget(low, budget, state);
  assert.equal(again.remind, true, '回升后再次跌破应重新提醒');
});

test('预算提醒：没有预算或余额不可知时不提醒', () => {
  const state = new Map();
  const unknown = { ready: false, reason: 'account_service_unavailable', wallets: [] };
  const noBudget = evaluateBudget(unknown, null, state);
  assert.equal(noBudget.remind, false);
  assert.equal(noBudget.reason, 'no_budget');
  const unknownBalance = evaluateBudget(unknown, { cny: 10 }, state);
  assert.equal(unknownBalance.remind, false);
  assert.equal(unknownBalance.reason, 'account_service_unavailable');
});

test('预算配置：只接受正数阈值，缺省为无预算', () => {
  const { root, runtime } = makeRuntime('config', { budget: { cny: 50, usd: 0 } });
  try {
    assert.deepEqual(budgetOf(runtime), { cny: 50 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  const { root: emptyRoot, runtime: emptyRuntime } = makeRuntime('no-budget');
  try {
    assert.equal(budgetOf(emptyRuntime), null);
  } finally {
    rmSync(emptyRoot, { recursive: true, force: true });
  }
});

test('余额异常：ready 但钱包缺失/为空不算可得，无匹配钱包或非有限余额不算 above_budget', async () => {
  resetBalanceState();
  const { root, runtime } = makeRuntime('unknown');
  try {
    const makeService = (detail) => ({
      get: (name) => (name === 'deepseekAccount' ? { getBalance: async () => detail } : undefined)
    });
    for (const detail of [
      { status: 'ready' },
      { status: 'ready', value: [], bonusWallets: [] }
    ]) {
      const value = await readBalance(makeService(detail), { dataDir: runtime.host.dataDir, ttlMs: 0 });
      assert.equal(value.ok, false);
      assert.equal(value.ready, false);
      assert.equal(value.reason, 'balance_payload_invalid');
      assert.deepEqual(value.wallets, []);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  const noMatch = evaluateBudget(
    { ready: true, wallets: [{ kind: 'recharge', currency: 'USD', balance: 1 }] },
    { cny: 20 },
    new Map()
  );
  assert.equal(noMatch.remind, false);
  assert.equal(noMatch.reason, 'balance_unknown');

  const nonFinite = evaluateBudget(
    { ready: true, wallets: [{ kind: 'recharge', currency: 'CNY', balance: null }] },
    { cny: 20 },
    new Map()
  );
  assert.equal(nonFinite.remind, false);
  assert.equal(nonFinite.reason, 'balance_unknown');

  const empty = evaluateBudget({ ready: true, wallets: [] }, { cny: 20 }, new Map());
  assert.equal(empty.reason, 'balance_unknown');
});
