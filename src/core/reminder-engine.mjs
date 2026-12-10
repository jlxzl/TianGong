/**
 * 天工（TianGong）轻提醒引擎（零第三方依赖、全链路 Fail-Open）
 * - v0.21.0 首期聚焦「高上下文热缓存闲置」提醒 + 标题未读角标
 * - 每 30s 读取 cache-stats.json 中的会话级 lastRequestMs / lastCtxTokens
 * - 命中条件：ctxTokens >= 150000 且 cacheIdleLeadMinutes <= idleMinutes < cacheIdleLeadMinutes + 2
 * - 防打扰守卫：同会话同闲置区间（conversationId::lastRequestMs）最多提醒 1 次，并受 cooldownSec 冷却控制
 */

import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { readFileSyncWithRetry } from './atomic-fs.mjs';
import { getCacheStatsPath } from './cache-monitor.mjs';
import { loadSettings } from './settings.mjs';

export const DEFAULT_REMINDER_INTERVAL_MS = 30 * 1000;
export const MIN_REMINDER_CTX_TOKENS = 150000;
export const IDLE_WINDOW_WIDTH_MINUTES = 2;

const MAX_CACHE_STATS_BYTES = 4 * 1024 * 1024;
const MAX_MEM_CACHE_ENTRIES = 64;
const MAX_EMITTED_TRACK_KEYS = 2000;
const STALE_DEDUPE_GRACE_MS = 2 * 60 * 60 * 1000;

const cacheStatsMemory = new Map();

function clampInt(raw, min, max, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function setMemoryEntry(key, value) {
  if (!cacheStatsMemory.has(key) && cacheStatsMemory.size >= MAX_MEM_CACHE_ENTRIES) {
    const oldest = cacheStatsMemory.keys().next().value;
    if (oldest !== undefined) cacheStatsMemory.delete(oldest);
  }
  cacheStatsMemory.set(key, value);
}

/**
 * 重置进程内 cache-stats 读取缓存（供单测使用）
 */
export function resetReminderCacheStatsMemory() {
  cacheStatsMemory.clear();
}

/**
 * 只读解析 cache-stats.json 中的会话级状态（缺失、超限或损坏时 Fail-Open 返回空对象）
 */
export function readCacheStatsConversations({ dataDir } = {}) {
  try {
    const filePath = resolve(getCacheStatsPath(dataDir));
    let st;
    try {
      st = statSync(filePath);
    } catch {
      cacheStatsMemory.delete(filePath);
      return {};
    }
    if (!st.isFile() || st.size <= 0 || st.size > MAX_CACHE_STATS_BYTES) {
      return {};
    }
    const stamp = `${st.mtimeMs}:${st.size}`;
    const cached = cacheStatsMemory.get(filePath);
    if (cached && cached.stamp === stamp) {
      return cached.conversations;
    }

    const raw = readFileSyncWithRetry(filePath);
    if (raw === null) return {};
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const rawConvs = parsed.conversations;
    if (!rawConvs || typeof rawConvs !== 'object' || Array.isArray(rawConvs)) {
      return {};
    }

    const out = Object.create(null);
    for (const [convId, entry] of Object.entries(rawConvs)) {
      if (!convId || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const lastRequestMs = toNonNegInt(entry.lastRequestMs);
      const lastCtxTokens = toNonNegInt(entry.lastCtxTokens);
      if (lastRequestMs <= 0 || lastCtxTokens <= 0) continue;
      out[convId] = {
        lastRequestMs,
        lastCtxTokens,
        lastModel: typeof entry.lastModel === 'string' ? entry.lastModel : ''
      };
    }

    setMemoryEntry(filePath, { stamp, conversations: out });
    return out;
  } catch {
    return {};
  }
}

/**
 * 清理已超过窗口且不再需要保留的去重记录，避免长生命周期内存增长
 */
function pruneEmittedIntervals(emittedIntervals, conversations, now, expiryMs) {
  if (!(emittedIntervals instanceof Map) || emittedIntervals.size === 0) return;
  for (const [dedupeKey, info] of emittedIntervals.entries()) {
    const lastReqMs = Number(info?.lastRequestMs) || 0;
    const emittedAt = Number(info?.emittedAt) || 0;
    const convId = String(info?.conversationId || '');
    const liveEntry = convId && conversations && Object.prototype.hasOwnProperty.call(conversations, convId)
      ? conversations[convId]
      : null;
    const reqChanged = liveEntry && liveEntry.lastRequestMs !== lastReqMs;
    const expired = (lastReqMs > 0 && now - lastReqMs > expiryMs) ||
      (emittedAt > 0 && now - emittedAt > STALE_DEDUPE_GRACE_MS);
    if (reqChanged || expired) {
      emittedIntervals.delete(dedupeKey);
    }
  }
  while (emittedIntervals.size > MAX_EMITTED_TRACK_KEYS) {
    const oldest = emittedIntervals.keys().next().value;
    if (oldest === undefined) break;
    emittedIntervals.delete(oldest);
  }
}

/**
 * 纯函数计算当前周期应触发的高上下文热缓存闲置提醒（最多 1 条/冷却周期）
 */
export function evaluateCacheIdleReminders({
  conversations = {},
  settings = null,
  now = Date.now(),
  emittedIntervals = new Map(),
  lastEmitAt = 0,
  activeConversationId = '',
  minCtxTokens = MIN_REMINDER_CTX_TOKENS
} = {}) {
  const nowMs = Number.isFinite(Number(now)) && Number(now) > 0 ? Math.floor(Number(now)) : Date.now();
  const safeSettings = settings && typeof settings === 'object' ? settings : {};
  const globalEnabled = safeSettings.enabled !== false;
  const insightsEnabled = safeSettings.modules?.insights?.enabled !== false;
  const remCfg = safeSettings.modules?.insights?.reminders || {};
  const titleBadgeEnabled = remCfg.titleBadgeEnabled !== false;
  const systemNotificationEnabled = remCfg.systemNotificationEnabled === true;

  if (!globalEnabled || !insightsEnabled || (!titleBadgeEnabled && !systemNotificationEnabled)) {
    return {
      reminders: [],
      skippedReason: 'disabled',
      pendingCandidates: 0
    };
  }

  const leadMinutes = clampInt(remCfg.cacheIdleLeadMinutes, 2, 30, 8);
  const maxIdleMinutes = leadMinutes + IDLE_WINDOW_WIDTH_MINUTES;
  const cooldownSec = clampInt(remCfg.cooldownSec, 10, 600, 60);
  const cooldownMs = cooldownSec * 1000;
  const thresholdTokens = clampInt(minCtxTokens, 1000, 10_000_000, MIN_REMINDER_CTX_TOKENS);
  const normActiveId = typeof activeConversationId === 'string' ? activeConversationId.trim() : '';

  const expiryMs = (maxIdleMinutes + 60) * 60 * 1000;
  pruneEmittedIntervals(emittedIntervals, conversations, nowMs, expiryMs);

  const candidates = [];
  if (conversations && typeof conversations === 'object') {
    for (const [convId, entry] of Object.entries(conversations)) {
      if (!convId || !entry || typeof entry !== 'object') continue;
      const ctxTokens = toNonNegInt(entry.lastCtxTokens ?? entry.ctxTokens);
      const lastRequestMs = toNonNegInt(entry.lastRequestMs);
      if (ctxTokens < thresholdTokens || lastRequestMs <= 0 || lastRequestMs > nowMs) continue;

      const idleMinutes = (nowMs - lastRequestMs) / 60000;
      if (idleMinutes < leadMinutes || idleMinutes >= maxIdleMinutes) continue;

      const dedupeKey = `${convId}::${lastRequestMs}`;
      if (emittedIntervals instanceof Map && emittedIntervals.has(dedupeKey)) continue;

      candidates.push({
        dedupeKey,
        conversationId: convId,
        ctxTokens,
        idleMinutes,
        lastRequestMs,
        model: typeof entry.lastModel === 'string' ? entry.lastModel : '',
        isActive: Boolean(normActiveId && convId === normActiveId)
      });
    }
  }

  if (candidates.length === 0) {
    return {
      reminders: [],
      skippedReason: 'none',
      pendingCandidates: 0
    };
  }

  candidates.sort((a, b) => {
    if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
    if (b.ctxTokens !== a.ctxTokens) return b.ctxTokens - a.ctxTokens;
    if (b.idleMinutes !== a.idleMinutes) return b.idleMinutes - a.idleMinutes;
    return a.conversationId < b.conversationId ? -1 : (a.conversationId > b.conversationId ? 1 : 0);
  });

  if (lastEmitAt > 0 && nowMs - lastEmitAt < cooldownMs) {
    return {
      reminders: [],
      skippedReason: 'cooldown',
      pendingCandidates: candidates.length
    };
  }

  const chosen = candidates[0];
  const roundedIdle = Number(chosen.idleMinutes.toFixed(1));
  const ctxK = Math.round(chosen.ctxTokens / 1000);
  const reminder = {
    id: `cache_idle:${chosen.conversationId}:${chosen.lastRequestMs}`,
    kind: 'cache_idle',
    conversationId: chosen.conversationId,
    ctxTokens: chosen.ctxTokens,
    idleMinutes: roundedIdle,
    lastRequestMs: chosen.lastRequestMs,
    model: chosen.model,
    isActive: chosen.isActive,
    titleBadgeEnabled,
    systemNotificationEnabled,
    title: `热缓存闲置提醒（${ctxK}K）`,
    message: `高上下文会话已闲置 ${roundedIdle} 分钟，继续操作前请留意热缓存窗口`,
    createdAt: nowMs
  };

  return {
    reminders: [reminder],
    chosenDedupeKey: chosen.dedupeKey,
    skippedReason: '',
    pendingCandidates: candidates.length
  };
}

/**
 * 创建轻提醒引擎实例（由 Sidecar 每 30s 调度，推送 reminder 事件并追踪未读角标状态）
 */
export function createReminderEngine({
  dataDir,
  getSettings,
  getActiveConversationId,
  onReminder,
  intervalMs = DEFAULT_REMINDER_INTERVAL_MS,
  readConversationsFn,
  nowFn = () => Date.now(),
  minCtxTokens = MIN_REMINDER_CTX_TOKENS
} = {}) {
  const safeIntervalMs = clampInt(intervalMs, 1000, 600_000, DEFAULT_REMINDER_INTERVAL_MS);
  const emittedIntervals = new Map();
  const unreadByConversation = new Map();

  let timer = null;
  let stopped = false;
  let inFlight = false;
  let lastEmitAt = 0;
  let lastRunAt = 0;
  let lastOkAt = 0;
  let lastError = '';
  let emittedTotal = 0;
  let lastSummary = '等待首次检查';

  function safeReadSettings() {
    try {
      if (typeof getSettings === 'function') {
        const s = getSettings();
        if (s && typeof s === 'object') return s;
      }
    } catch {
      // Fail-Open 回退读盘
    }
    try {
      return loadSettings({ dataDir });
    } catch {
      return {};
    }
  }

  function safeActiveConversationId(overrideId) {
    if (typeof overrideId === 'string') return overrideId.trim();
    try {
      if (typeof getActiveConversationId === 'function') {
        const id = getActiveConversationId();
        return typeof id === 'string' ? id.trim() : '';
      }
    } catch {
      // Fail-Open
    }
    return '';
  }

  function getUnreadState() {
    const items = Array.from(unreadByConversation.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return {
      unreadCount: items.length,
      items
    };
  }

  function evaluateOnce({ now, activeConversationId, conversations } = {}) {
    if (inFlight) {
      return { ok: true, skipped: true, reason: 'in_flight', reminders: [], unreadCount: unreadByConversation.size };
    }
    inFlight = true;
    const nowMs = Number.isFinite(Number(now)) && Number(now) > 0 ? Math.floor(Number(now)) : nowFn();
    lastRunAt = nowMs;
    try {
      const settings = safeReadSettings();
      const convMap = conversations !== undefined
        ? conversations
        : (typeof readConversationsFn === 'function'
          ? readConversationsFn({ dataDir, now: nowMs })
          : readCacheStatsConversations({ dataDir }));

      const activeId = safeActiveConversationId(activeConversationId);
      const evalRes = evaluateCacheIdleReminders({
        conversations: convMap,
        settings,
        now: nowMs,
        emittedIntervals,
        lastEmitAt,
        activeConversationId: activeId,
        minCtxTokens
      });

      const emitted = [];
      for (const item of evalRes.reminders) {
        const dedupeKey = evalRes.chosenDedupeKey || `${item.conversationId}::${item.lastRequestMs}`;
        emittedIntervals.set(dedupeKey, {
          conversationId: item.conversationId,
          lastRequestMs: item.lastRequestMs,
          emittedAt: nowMs
        });
        unreadByConversation.set(item.conversationId, item);
        lastEmitAt = nowMs;
        emittedTotal += 1;
        const payload = {
          ...item,
          unreadCount: unreadByConversation.size
        };
        emitted.push(payload);
        if (typeof onReminder === 'function') {
          try {
            const ret = onReminder(payload);
            if (ret && typeof ret.catch === 'function') {
              ret.catch(() => {});
            }
          } catch {
            // Fail-Open：推送失败不中断状态更新
          }
        }
      }

      lastOkAt = nowMs;
      lastError = '';
      if (evalRes.skippedReason === 'disabled') {
        lastSummary = '轻提醒已停用';
      } else if (emitted.length > 0) {
        const first = emitted[0];
        lastSummary = `已提醒 ${Math.round(first.ctxTokens / 1000)}K 会话（闲置 ${first.idleMinutes} 分钟，未读 ${unreadByConversation.size}）`;
      } else if (evalRes.skippedReason === 'cooldown') {
        lastSummary = `冷却保护中（待提醒 ${evalRes.pendingCandidates} 个会话，未读 ${unreadByConversation.size}）`;
      } else {
        lastSummary = unreadByConversation.size > 0
          ? `巡检完成（当前未读 ${unreadByConversation.size}）`
          : '巡检完成（无高上下文闲置会话）';
      }

      return {
        ok: true,
        skipped: Boolean(evalRes.skippedReason && evalRes.skippedReason !== 'none'),
        reason: evalRes.skippedReason || '',
        reminders: emitted,
        unreadCount: unreadByConversation.size
      };
    } catch (err) {
      lastError = String(err?.message || err || 'reminder_eval_failed');
      lastSummary = `巡检异常：${lastError}`;
      return {
        ok: false,
        skipped: false,
        reason: 'error',
        error: lastError,
        reminders: [],
        unreadCount: unreadByConversation.size
      };
    } finally {
      inFlight = false;
    }
  }

  function acknowledge({ conversationId = '', all = false } = {}) {
    const cleanId = typeof conversationId === 'string' ? conversationId.trim() : '';
    if (all || !cleanId) {
      unreadByConversation.clear();
    } else {
      unreadByConversation.delete(cleanId);
    }
    return getUnreadState();
  }

  function start() {
    stopped = false;
    if (timer) return;
    timer = setInterval(() => {
      if (stopped) return;
      evaluateOnce();
    }, safeIntervalMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function getStatus() {
    const settings = safeReadSettings();
    const remCfg = settings?.modules?.insights?.reminders || {};
    const enabled = settings?.enabled !== false &&
      settings?.modules?.insights?.enabled !== false &&
      (remCfg.titleBadgeEnabled !== false || remCfg.systemNotificationEnabled === true);
    return {
      id: 'reminderEngine',
      enabled,
      running: inFlight,
      stopped,
      intervalMs: safeIntervalMs,
      lastRunAt,
      lastOkAt,
      lastError,
      emittedTotal,
      unreadCount: unreadByConversation.size,
      lastSummary
    };
  }

  return {
    start,
    stop,
    evaluateOnce,
    acknowledge,
    getUnreadState,
    getStatus
  };
}
