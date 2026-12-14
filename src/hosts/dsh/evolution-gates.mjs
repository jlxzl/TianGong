/**
 * DSH 主动演进门槛判定（H04）。
 *
 * 判定只消费两类输入：
 * 1. `runtime.settings()` 给出的天工设置（总开关、演进模块、自动演进开关、时间窗与收件箱上限）；
 * 2. 调用方传入的事实快照（空闲、余额或预算、任务上限、项目滚动 24 小时、周或新证据）。
 *
 * 硬约束：
 * - 不调用 Antigravity 的 quota-sampler / host-byok，不读取 AG 账号状态，也不推算 Gemini 固定窗口。
 * - 余额或用户预算无法核实时不放行自动消耗，只保留手动入口，并写明具体原因；未知既不当 0，也不默认放行。
 * - 手动触发（`facts.manual === true`）跳过空闲与余额门槛，但仍受总开关、任务上限与幂等约束。
 * - 所有事实缺失都按「不可核实」处理，不按乐观默认值放行。
 */

/** 默认每 30 分钟检查一次是否该自动提炼（检查频率，不是提炼频率）。 */
export const EVOLUTION_INTERVAL_MS = 30 * 60 * 1000;
/** 项目滚动窗口：同一个项目 24 小时内只自动提炼一次。 */
export const PROJECT_WINDOW_MS = 24 * 60 * 60 * 1000;
/** 周窗口：一周内没有提炼过时把证据门槛降到 1，避免小项目永远达不到门槛。 */
export const WEEK_MS = 7 * PROJECT_WINDOW_MS;
/** 未到周窗口时，自动提炼需要的新增证据条数（与共享核心 policy.projectSignals 的默认值一致）。 */
export const DEFAULT_EVIDENCE_THRESHOLD = 10;
/** 同一时刻只允许一个提炼任务，防止并发重复认领。 */
export const MAX_CONCURRENT_RUNS = 1;

/** 门槛原因文案：状态面板、控制台与日志共用同一套说法。 */
export const GATE_REASONS = Object.freeze({
  settings_unknown: '无法核实天工设置，已暂停',
  module_disabled: '天工总开关或演进模块已关闭',
  auto_disabled: '自动演进开关已关闭，仅保留手动入口',
  balance_unknown: '余额不可知，自动消耗已暂停',
  budget_absent: '没有可靠的可用余额，也没有用户配置的预算，自动消耗已暂停',
  balance_low: '可用余额或预算已用尽，自动消耗已暂停',
  idle_unknown: '无法确认宿主空闲，自动消耗已暂停',
  host_busy: '仍有运行中的会话，自动消耗已暂停',
  task_limit: '已有提炼任务在进行，本轮不重复认领',
  project_window: '本项目 24 小时内已提炼过，等待滚动窗口',
  insufficient_evidence: '没有达到门槛的新证据，自动提炼已暂停'
});

function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 读取演进相关开关。结构异常时抛错，由调用方按「无法核实」暂停。
 * @param {object} runtime 宿主运行时
 */
export function readEvolutionSwitches(runtime) {
  const settings = typeof runtime?.settings === 'function' ? runtime.settings() : undefined;
  if (!isPlainObject(settings)) throw new Error('天工设置不可读');
  const modules = settings.modules;
  const guard = modules?.quotaGuard;
  const evolution = guard?.evolution;
  for (const value of [modules, guard, evolution]) {
    if (value !== undefined && !isPlainObject(value)) throw new Error('天工设置结构异常');
  }
  const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
  const enabled = bool(settings.enabled, true);
  const guardEnabled = bool(guard?.enabled, true);
  const evolutionEnabled = bool(evolution?.enabled, true);
  const miningIntervalHours = clampNumber(evolution?.miningIntervalHours, 6, 1, 24);
  return {
    enabled,
    guardEnabled,
    evolutionEnabled,
    moduleEnabled: enabled && guardEnabled && evolutionEnabled,
    autoEvolveEnabled: bool(evolution?.autoEvolveEnabled, false),
    frictionCollectionEnabled: bool(evolution?.frictionCollectionEnabled, true),
    miningIntervalHours,
    miningIntervalMs: miningIntervalHours * 3_600_000,
    inboxSoftCap: clampNumber(evolution?.inboxSoftCap, 100, 20, 500)
  };
}

/**
 * 子系统装配前的探测：没有演进设置或总开关关闭时返回 false，不抛错也不写日志。
 * @param {object} runtime 宿主运行时
 */
export function evolutionAvailable(runtime) {
  try {
    const switches = readEvolutionSwitches(runtime);
    return switches.moduleEnabled;
  } catch {
    return false;
  }
}

function normaliseIdle(raw) {
  const known = isPlainObject(raw) ? raw.known === true : false;
  const running = isPlainObject(raw) ? Math.max(0, Math.trunc(Number(raw.running) || 0)) : 0;
  return { known, running };
}

function normaliseLimit(raw) {
  const cap = isPlainObject(raw) ? clampNumber(raw.cap, MAX_CONCURRENT_RUNS, 1, 8) : MAX_CONCURRENT_RUNS;
  const running = isPlainObject(raw) ? Math.max(0, Math.trunc(Number(raw.running) || 0)) : 0;
  return { cap, running };
}

function normaliseWindow(raw) {
  const lastRunMs = isPlainObject(raw) ? Math.max(0, Math.trunc(Number(raw.lastRunMs) || 0)) : 0;
  const windowMs = isPlainObject(raw) ? clampNumber(raw.windowMs, PROJECT_WINDOW_MS, 3_600_000, WEEK_MS) : PROJECT_WINDOW_MS;
  return { lastRunMs, windowMs };
}

function normaliseEvidence(raw) {
  const presentedSignals = isPlainObject(raw) ? Math.max(0, Math.trunc(Number(raw.presentedSignals) || 0)) : 0;
  const threshold = isPlainObject(raw)
    ? clampNumber(raw.threshold, DEFAULT_EVIDENCE_THRESHOLD, 1, 100)
    : DEFAULT_EVIDENCE_THRESHOLD;
  const weeklyDue = isPlainObject(raw) ? raw.weeklyDue === true : false;
  return { presentedSignals, threshold, weeklyDue };
}

function normaliseBalance(raw) {
  if (!isPlainObject(raw)) return { known: false, fresh: false, remaining: NaN, source: 'none' };
  const remaining = Number(raw.remaining);
  return {
    known: raw.known === true,
    fresh: raw.fresh === true,
    remaining: Number.isFinite(remaining) ? remaining : NaN,
    source: String(raw.source || 'unknown')
  };
}

function normaliseBudget(raw) {
  if (!isPlainObject(raw)) return { configured: false, remaining: NaN };
  const remaining = Number(raw.remaining);
  return {
    configured: raw.configured === true,
    remaining: Number.isFinite(remaining) ? remaining : NaN
  };
}

/**
 * 余额与用户预算门槛。返回原因码，空串表示可核实且充足。
 * 只有「已核实、新鲜、数值有效」的余额，或用户明确配置且仍有余量的预算，才放行自动消耗。
 */
function moneyCode(facts) {
  const balance = normaliseBalance(facts.balance);
  if (balance.known) {
    if (!balance.fresh || !Number.isFinite(balance.remaining)) return 'balance_unknown';
    return balance.remaining > 0 ? '' : 'balance_low';
  }
  const budget = normaliseBudget(facts.budget);
  if (budget.configured) {
    if (!Number.isFinite(budget.remaining)) return 'budget_absent';
    return budget.remaining > 0 ? '' : 'balance_low';
  }
  return 'balance_unknown';
}

/**
 * 判定本次提炼是否允许启动。
 * @param {object} runtime 宿主运行时（提供设置）
 * @param {{
 *   manual?: boolean, now?: number,
 *   idle?: { known: boolean, running: number },
 *   balance?: { known: boolean, fresh?: boolean, remaining?: number, source?: string },
 *   budget?: { configured: boolean, remaining?: number },
 *   taskLimit?: { running: number, cap: number },
 *   projectWindow?: { lastRunMs: number, windowMs?: number },
 *   newEvidence?: { presentedSignals: number, threshold?: number, weeklyDue?: boolean }
 * }} [facts]
 * @returns {{ allowed: boolean, reasons: string[], codes: string[], manual: boolean }}
 */
export function evaluateDshEvolutionGates(runtime, facts = {}) {
  const manual = facts.manual === true;
  const reasons = [];
  const codes = [];
  const deny = (code) => {
    if (!Object.hasOwn(GATE_REASONS, code) || codes.includes(code)) return;
    codes.push(code);
    reasons.push(GATE_REASONS[code]);
  };

  let switches;
  try {
    switches = readEvolutionSwitches(runtime);
  } catch {
    deny('settings_unknown');
    return { allowed: false, reasons, codes, manual };
  }
  // 总开关关闭时手动入口同样不可用：没有演进模块就没有可写的目的地。
  if (!switches.moduleEnabled) {
    deny('module_disabled');
    return { allowed: false, reasons, codes, manual };
  }

  const limit = normaliseLimit(facts.taskLimit);
  if (limit.running >= limit.cap) deny('task_limit');

  if (!manual) {
    // 各条自动门槛都要给出原因：面板要看到「为什么暂停」，不能只报第一条。
    if (!switches.autoEvolveEnabled) deny('auto_disabled');
    // 余额先于空闲：自动消耗的暂停原因应指向「能不能花」，而不是「现在忙不忙」。
    const money = moneyCode(facts);
    if (money) deny(money);
    const idle = normaliseIdle(facts.idle);
    if (!idle.known) deny('idle_unknown');
    else if (idle.running > 0) deny('host_busy');

    const now = Number.isFinite(Number(facts.now)) ? Math.trunc(Number(facts.now)) : Date.now();
    const window = normaliseWindow(facts.projectWindow);
    if (window.lastRunMs > 0 && now - window.lastRunMs < window.windowMs) deny('project_window');

    const evidence = normaliseEvidence(facts.newEvidence);
    if (evidence.presentedSignals <= 0) deny('insufficient_evidence');
    else if (!evidence.weeklyDue && evidence.presentedSignals < evidence.threshold) deny('insufficient_evidence');
  }

  return { allowed: reasons.length === 0, reasons, codes, manual };
}

/** 把门槛原因拼成一句话，供状态面板与日志复用。 */
export function describeGateReasons(gate) {
  if (!gate || !Array.isArray(gate.reasons) || gate.reasons.length === 0) return '';
  return gate.reasons.join('；');
}
