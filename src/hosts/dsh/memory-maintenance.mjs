/**
 * DSH 记忆维护：把共享的「记忆水位与闲置归档」接入宿主定时器。
 *
 * Antigravity 版由 Sidecar 的维护循环按日调用 `runMemoryHealthAdjustment`；
 * DSH 没有那个循环，因此在插件内按固定间隔尝试一次，共享实现自己按日去重。
 * 维护只生成待审提案或归档闲置记忆，不擅自改正文。
 */

import { runMemoryHealthAdjustment } from '../../core/memory-health.mjs';

const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MIN_INTERVAL_MS = 60 * 1000;

function stateOf(runtime) {
  if (!runtime.memoryMaintenance) {
    runtime.memoryMaintenance = { lastRunAt: 0, lastResult: null, timerMs: 0, runs: 0 };
  }
  return runtime.memoryMaintenance;
}

/** 开关：与主动演进共用总开关；关闭时不排程。 */
export function maintenanceEnabled(runtime) {
  try {
    const settings = runtime.settings();
    const qg = settings?.modules?.quotaGuard;
    return Boolean(settings?.enabled !== false && qg?.enabled !== false && qg?.evolution?.enabled !== false);
  } catch {
    return false;
  }
}

/**
 * 运行一次维护（共享实现按日去重；同一天重复调用会返回 skipped）。
 * @returns {{ ran: boolean, reason: string, adjustments: number, proposals: number, deferred: number }}
 */
export function runMaintenanceOnce(runtime, options = {}) {
  const state = stateOf(runtime);
  const now = Number(options.now) || Date.now();
  if (!maintenanceEnabled(runtime)) {
    return { ran: false, reason: 'disabled', adjustments: 0, proposals: 0, deferred: 0 };
  }
  let result;
  try {
    result = runMemoryHealthAdjustment({ dataDir: runtime.host.dataDir, now, skipIfLocked: true });
  } catch (error) {
    runtime.logger.log('memory/maintenance-failed', { error: String(error && error.message ? error.message : error) });
    return { ran: false, reason: 'failed', adjustments: 0, proposals: 0, deferred: 0 };
  }
  // `ok` 只表示调用成功；`daily_limit` 等 reason 说明本次实际没有调整。
  const effective = Boolean(result && result.ok) && (!result.reason || result.reason === 'ok');
  state.lastRunAt = now;
  state.runs += 1;
  state.lastResult = {
    ok: Boolean(result && result.ok),
    effective,
    reason: String((result && result.reason) || ''),
    adjustments: Array.isArray(result?.adjustments) ? result.adjustments.length : 0,
    proposals: Array.isArray(result?.proposals) ? result.proposals.length : 0,
    deferred: Array.isArray(result?.deferred) ? result.deferred.length : 0,
    at: now
  };
  runtime.logger.log('memory/maintenance', { ...state.lastResult });
  return {
    ran: effective,
    reason: state.lastResult.reason,
    adjustments: state.lastResult.adjustments,
    proposals: state.lastResult.proposals,
    deferred: state.lastResult.deferred
  };
}

/** 维护状态：最近一次结果、排程间隔与开关。 */
export function readMaintenanceStatus(runtime) {
  const state = stateOf(runtime);
  return {
    enabled: maintenanceEnabled(runtime),
    scheduled: state.timerMs > 0,
    intervalMs: state.timerMs,
    runs: state.runs,
    lastRunAt: state.lastRunAt,
    lastResult: state.lastResult,
    note: '维护只生成待审提案或归档闲置记忆，不擅自改正文；同一天重复调用由共享实现去重。'
  };
}

/**
 * 用宿主 timer 排程。返回 disposer；timer 不可用或开关关闭时返回空 disposer。
 * @param {object} runtime
 * @param {{ interval?: Function }} timer
 */
export function scheduleMemoryMaintenance(runtime, timer, options = {}) {
  const state = stateOf(runtime);
  if (!maintenanceEnabled(runtime)) {
    runtime.logger.log('memory/maintenance-skipped', { reason: 'disabled' });
    return () => {};
  }
  if (!timer || typeof timer.interval !== 'function') {
    runtime.logger.log('memory/maintenance-skipped', { reason: 'timer_unavailable' });
    return () => {};
  }
  const requested = Number(options.intervalMs);
  const intervalMs = Number.isFinite(requested) && requested >= MIN_INTERVAL_MS ? requested : DEFAULT_INTERVAL_MS;
  let disposed = false;
  let handle = null;
  try {
    handle = timer.interval(() => {
      if (disposed) return;
      try {
        runMaintenanceOnce(runtime);
      } catch {
        // 维护失败不影响宿主
      }
    }, intervalMs);
  } catch (error) {
    runtime.logger.log('memory/maintenance-schedule-failed', { error: String(error && error.message ? error.message : error) });
    return () => {};
  }
  state.timerMs = intervalMs;
  runtime.logger.log('memory/maintenance-scheduled', { intervalMs });
  return () => {
    disposed = true;
    state.timerMs = 0;
    try {
      if (handle && typeof handle.dispose === 'function') handle.dispose();
      else if (handle && typeof handle[Symbol.dispose] === 'function') handle[Symbol.dispose]();
      else if (typeof handle === 'function') handle();
    } catch {
      // 取消失败不影响卸载
    }
  };
}
