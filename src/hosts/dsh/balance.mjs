/**
 * DSH 账号余额与预算提醒（D02 / D03）。
 *
 * 余额只有一个可靠来源：宿主 `deepseekAccount` 服务的 `getBalance`（返回钱包数组）。
 * 取不到就明确「不可知」——不按 0 计算、不误报、不拦截正常对话；
 * 只有在余额可得且用户配置了预算阈值时才提醒一次。
 *
 * 提醒规则：同一会话同一币种只在跨过阈值时提醒一次；余额回升到阈值以上后重新武装。
 */

const BALANCE_TTL_MS = 60_000;
const state = new Map();

function cacheOf(runtime) {
  const key = runtime.host && runtime.host.dataDir ? runtime.host.dataDir : 'default';
  let entry = state.get(key);
  if (!entry) {
    entry = { at: 0, value: null };
    state.set(key, entry);
  }
  return entry;
}

/** 测试用：清空余额缓存与提醒状态。 */
export function resetBalanceState() {
  state.clear();
}

function accountService(ctx) {
  try {
    const service = ctx && typeof ctx.get === 'function' ? ctx.get('deepseekAccount') : undefined;
    if (service && typeof service.getBalance === 'function') return service;
  } catch {
    // 宿主没有账号服务时按不可知处理
  }
  return null;
}

/**
 * 读取余额。
 * @returns {Promise<{ok:boolean, ready:boolean, wallets:Array, reason:string, at:number}>}
 */
export async function readBalance(ctx, options = {}) {
  const now = Date.now();
  const cache = cacheOf({ host: { dataDir: options.dataDir || 'default' } });
  const ttl = Number(options.ttlMs) >= 0 ? Number(options.ttlMs) : BALANCE_TTL_MS;
  if (cache.value && now - cache.at < ttl) return cache.value;

  const service = accountService(ctx);
  if (!service) {
    const value = { ok: false, ready: false, wallets: [], reason: 'account_service_unavailable', at: now };
    cache.at = now;
    cache.value = value;
    return value;
  }
  let detail = null;
  try {
    detail = await service.getBalance({
      version: String(options.version || '0.25.5'),
      locale: String(options.locale || 'zh-CN'),
      timezoneOffsetSeconds: Number.isFinite(options.timezoneOffsetSeconds)
        ? Number(options.timezoneOffsetSeconds)
        : -new Date().getTimezoneOffset() * 60
    });
  } catch (error) {
    const value = {
      ok: false,
      ready: false,
      wallets: [],
      reason: 'balance_query_failed',
      detail: String(error && error.message ? error.message : error),
      at: now
    };
    cache.at = now;
    cache.value = value;
    return value;
  }

  if (!detail) {
    const value = { ok: false, ready: false, wallets: [], reason: 'signed_out', at: now };
    cache.at = now;
    cache.value = value;
    return value;
  }
  if (detail.status !== 'ready') {
    const value = { ok: false, ready: false, wallets: [], reason: 'balance_unavailable', at: now };
    cache.at = now;
    cache.value = value;
    return value;
  }

  // ready 也必须真的给出钱包数组；缺数组或空钱包不能当作「高于预算」。
  if (!Array.isArray(detail.value) && !Array.isArray(detail.bonusWallets)) {
    const value = { ok: false, ready: false, wallets: [], reason: 'balance_payload_invalid', at: now };
    cache.at = now;
    cache.value = value;
    return value;
  }
  const wallets = [];
  for (const wallet of Array.isArray(detail.value) ? detail.value : []) {
    const balance = Number(wallet && wallet.balance);
    wallets.push({
      kind: 'recharge',
      currency: String(wallet && wallet.currency ? wallet.currency : ''),
      balance: Number.isFinite(balance) ? balance : null,
      raw: String(wallet && wallet.balance ? wallet.balance : '')
    });
  }
  for (const wallet of Array.isArray(detail.bonusWallets) ? detail.bonusWallets : []) {
    const balance = Number(wallet && wallet.balance);
    wallets.push({
      kind: 'bonus',
      currency: String(wallet && wallet.currency ? wallet.currency : ''),
      balance: Number.isFinite(balance) ? balance : null,
      raw: String(wallet && wallet.balance ? wallet.balance : '')
    });
  }
  if (wallets.length === 0) {
    const value = { ok: false, ready: false, wallets: [], reason: 'balance_payload_invalid', at: now };
    cache.at = now;
    cache.value = value;
    return value;
  }
  const value = { ok: true, ready: true, wallets, reason: '', at: now };
  cache.at = now;
  cache.value = value;
  return value;
}

/** 从插件配置里取预算阈值：{ cny?: number, usd?: number }。 */
export function budgetOf(runtime) {
  let config = {};
  try {
    config = runtime.config() || {};
  } catch {
    config = {};
  }
  const budget = config && typeof config === 'object' ? config.budget : null;
  if (!budget || typeof budget !== 'object') return null;
  const cny = Number(budget.cny);
  const usd = Number(budget.usd);
  const value = {};
  if (Number.isFinite(cny) && cny > 0) value.cny = cny;
  if (Number.isFinite(usd) && usd > 0) value.usd = usd;
  return Object.keys(value).length ? value : null;
}

/**
 * 计算预算提醒：仅当余额可得且配置了对应币种预算，且余额低于阈值时返回提醒文本。
 * 返回值同时给出 `belowBudget` 与 `reason`，便于控制台展示与测试断言。
 */
export function evaluateBudget(balance, budget, walletState = new Map()) {
  if (!budget) return { remind: false, reason: 'no_budget', belowBudget: false, text: '' };
  if (!balance || !balance.ready) {
    return { remind: false, reason: balance ? balance.reason || 'balance_unknown' : 'balance_unknown', belowBudget: false, text: '' };
  }
  const hits = [];
  const wallets = Array.isArray(balance.wallets) ? balance.wallets : [];
  const targets = [];
  for (const wallet of wallets) {
    if (!wallet || wallet.kind !== 'recharge') continue;
    const currency = wallet.currency === 'CNY' ? 'cny' : wallet.currency === 'USD' ? 'usd' : '';
    if (!currency) continue;
    const limit = budget[currency];
    if (!Number.isFinite(limit)) continue;
    targets.push({ wallet, currency, limit });
  }
  if (targets.length === 0) {
    // 没有与预算币种匹配的可用钱包：余额不可知，不能当作「高于预算」。
    return { remind: false, reason: 'balance_unknown', belowBudget: false, text: '' };
  }
  let unknownBalance = false;
  for (const { wallet, currency, limit } of targets) {
    if (!Number.isFinite(wallet.balance)) {
      unknownBalance = true;
      continue;
    }
    if (wallet.balance < limit) hits.push({ currency: wallet.currency, balance: wallet.balance, limit });
  }
  if (hits.length === 0) {
    if (unknownBalance) {
      // 余额不是有限数值时同样不可知，不当作高于预算。
      return { remind: false, reason: 'balance_unknown', belowBudget: false, text: '' };
    }
    for (const wallet of wallets) walletState.delete(wallet.currency || '');
    return { remind: false, reason: 'above_budget', belowBudget: false, text: '' };
  }
  const fresh = hits.find((hit) => !walletState.has(hit.currency));
  if (!fresh) return { remind: false, reason: 'already_reminded', belowBudget: true, text: '' };
  walletState.set(fresh.currency, true);
  const text = `【天工预算提醒】${fresh.currency} 余额 ${fresh.balance} 已低于阈值 ${fresh.limit}。`
    + '新派工会先确认预算；余额来源为宿主账号服务，若刚充值请忽略。';
  return { remind: true, reason: 'below_budget', belowBudget: true, text };
}
