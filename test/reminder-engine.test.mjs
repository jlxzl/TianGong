/**
 * 轻提醒引擎（src/core/reminder-engine.mjs）单元测试
 * 覆盖：>=150k 窗口命中、边界排除、同闲置区间去重、新请求重触发、cooldownSec 冷却后补、开关禁用、损坏文件 Fail-Open 与未读确认清零
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_REMINDER_INTERVAL_MS,
  MIN_REMINDER_CTX_TOKENS,
  createReminderEngine,
  evaluateCacheIdleReminders,
  readCacheStatsConversations,
  resetReminderCacheStatsMemory
} from '../src/core/reminder-engine.mjs';

function makeSettings(overrides = {}) {
  return {
    enabled: overrides.enabled ?? true,
    modules: {
      insights: {
        enabled: overrides.insightsEnabled ?? true,
        reminders: {
          titleBadgeEnabled: overrides.titleBadgeEnabled ?? true,
          systemNotificationEnabled: overrides.systemNotificationEnabled ?? false,
          cacheIdleLeadMinutes: overrides.cacheIdleLeadMinutes ?? 8,
          cooldownSec: overrides.cooldownSec ?? 60
        }
      }
    }
  };
}

test('reminder-engine：窗口 [lead, lead+2) 与 >=150K 阈值精确命中，低于阈值或越窗不触发', () => {
  const baseNow = 1_800_000_000_000;
  const settings = makeSettings({ cacheIdleLeadMinutes: 8, cooldownSec: 60 });

  const conversations = {
    'conv-small': { lastCtxTokens: 149_999, lastRequestMs: baseNow - 8.5 * 60_000, lastModel: 'gemini-4-neon' },
    'conv-early': { lastCtxTokens: 200_000, lastRequestMs: baseNow - 7.9 * 60_000, lastModel: 'gemini-4-neon' },
    'conv-late': { lastCtxTokens: 200_000, lastRequestMs: baseNow - 10.0 * 60_000, lastModel: 'gemini-4-neon' },
    'conv-hit': { lastCtxTokens: MIN_REMINDER_CTX_TOKENS, lastRequestMs: baseNow - 8.2 * 60_000, lastModel: 'gemini-4-neon' }
  };

  const res = evaluateCacheIdleReminders({
    conversations,
    settings,
    now: baseNow,
    emittedIntervals: new Map(),
    lastEmitAt: 0
  });

  assert.equal(res.reminders.length, 1);
  const item = res.reminders[0];
  assert.equal(item.kind, 'cache_idle');
  assert.equal(item.conversationId, 'conv-hit');
  assert.equal(item.ctxTokens, 150_000);
  assert.equal(item.idleMinutes, 8.2);
  assert.equal(item.id, `cache_idle:conv-hit:${baseNow - 8.2 * 60_000}`);
  assert.equal(item.titleBadgeEnabled, true);
  assert.equal(item.systemNotificationEnabled, false);
});

test('reminder-engine：同闲置区间严格去重一次，新请求推进 lastRequestMs 后可再次触发', () => {
  const emitted = [];
  let now = 1_800_000_000_000;
  let lastReq = now - 8.1 * 60_000;

  const engine = createReminderEngine({
    getSettings: () => makeSettings({ cacheIdleLeadMinutes: 8, cooldownSec: 30 }),
    readConversationsFn: () => ({
      'conv-1': { lastCtxTokens: 185_000, lastRequestMs: lastReq, lastModel: 'gemini-4-neon' }
    }),
    onReminder: (payload) => emitted.push(payload),
    nowFn: () => now
  });

  // 第一次命中
  const r1 = engine.evaluateOnce({ now });
  assert.equal(r1.reminders.length, 1);
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].unreadCount, 1);

  // 30 秒后仍在窗口内（8.6 分钟），但同一闲置区间绝不重复提醒
  now += 30_000;
  const r2 = engine.evaluateOnce({ now });
  assert.equal(r2.reminders.length, 0);
  assert.equal(emitted.length, 1);

  // 发生新请求后，又过了 8.5 分钟进入新闲置区间，应再次提醒
  lastReq = now + 10_000;
  now = lastReq + 8.5 * 60_000;
  const r3 = engine.evaluateOnce({ now });
  assert.equal(r3.reminders.length, 1);
  assert.equal(emitted.length, 2);
  assert.equal(emitted[1].lastRequestMs, lastReq);
});

test('reminder-engine：cooldownSec 冷却期内暂缓推送，不丢候选，冷却结束后在窗口内补发', () => {
  const emitted = [];
  let now = 1_800_000_000_000;
  const reqA = now - 8.1 * 60_000;
  const reqB = now - 8.1 * 60_000;

  const engine = createReminderEngine({
    getSettings: () => makeSettings({ cacheIdleLeadMinutes: 8, cooldownSec: 60 }),
    getActiveConversationId: () => 'conv-b',
    readConversationsFn: () => ({
      'conv-a': { lastCtxTokens: 260_000, lastRequestMs: reqA, lastModel: 'gemini-4-neon' },
      'conv-b': { lastCtxTokens: 180_000, lastRequestMs: reqB, lastModel: 'gemini-4-neon' }
    }),
    onReminder: (payload) => emitted.push(payload),
    nowFn: () => now
  });

  // 活跃会话 conv-b 优先触发
  const r1 = engine.evaluateOnce({ now });
  assert.equal(r1.reminders.length, 1);
  assert.equal(r1.reminders[0].conversationId, 'conv-b');
  assert.equal(r1.reminders[0].isActive, true);

  // 30s 后仍在 60s 冷却期内，conv-a 被暂缓
  now += 30_000;
  const r2 = engine.evaluateOnce({ now });
  assert.equal(r2.reminders.length, 0);
  assert.equal(r2.reason, 'cooldown');

  // 再过 30s（共 60s，idleMinutes = 9.1 < 10），conv-a 冷却结束补发
  now += 30_000;
  const r3 = engine.evaluateOnce({ now });
  assert.equal(r3.reminders.length, 1);
  assert.equal(r3.reminders[0].conversationId, 'conv-a');
  assert.equal(emitted.length, 2);
  assert.equal(engine.getUnreadState().unreadCount, 2);

  // 单会话确认与全部确认
  const afterOne = engine.acknowledge({ conversationId: 'conv-b' });
  assert.equal(afterOne.unreadCount, 1);
  assert.equal(afterOne.items[0].conversationId, 'conv-a');

  const afterAll = engine.acknowledge({ all: true });
  assert.equal(afterAll.unreadCount, 0);
});

test('reminder-engine：标题角标与系统通知均关闭时不触发，并正确报告状态', () => {
  const now = 1_800_000_000_000;
  const engine = createReminderEngine({
    getSettings: () => makeSettings({ titleBadgeEnabled: false, systemNotificationEnabled: false }),
    readConversationsFn: () => ({
      'conv-1': { lastCtxTokens: 220_000, lastRequestMs: now - 8.5 * 60_000 }
    }),
    nowFn: () => now
  });

  const res = engine.evaluateOnce({ now });
  assert.equal(res.reminders.length, 0);
  assert.equal(res.reason, 'disabled');
  assert.equal(engine.getStatus().enabled, false);
  assert.equal(engine.getStatus().intervalMs, DEFAULT_REMINDER_INTERVAL_MS);
});

test('reminder-engine：从真实临时目录读取 cache-stats.json，损坏/缺失时 Fail-Open', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'tg-reminder-test-'));
  try {
    resetReminderCacheStatsMemory();
    // 缺失文件
    assert.deepEqual(readCacheStatsConversations({ dataDir: tempDir }), {});

    // 损坏 JSON
    const statsFile = join(tempDir, 'cache-stats.json');
    writeFileSync(statsFile, '{broken-json', 'utf8');
    assert.deepEqual(readCacheStatsConversations({ dataDir: tempDir }), {});

    // 正常 cache-stats.json
    const now = 1_800_000_000_000;
    writeFileSync(
      statsFile,
      JSON.stringify({
        version: 1,
        updatedAt: now,
        conversations: {
          'conv-real': {
            lastRequestMs: now - 9 * 60_000,
            lastCtxTokens: 175_000,
            lastModel: 'gemini-4-neon'
          },
          'conv-bad': { lastRequestMs: 0, lastCtxTokens: 200_000 }
        },
        hourlyBuckets: []
      }),
      'utf8'
    );
    resetReminderCacheStatsMemory();
    const convs = readCacheStatsConversations({ dataDir: tempDir });
    assert.equal(Object.keys(convs).length, 1);
    assert.equal(convs['conv-real'].lastCtxTokens, 175_000);

    const engine = createReminderEngine({
      dataDir: tempDir,
      getSettings: () => makeSettings({ cacheIdleLeadMinutes: 8, cooldownSec: 60 }),
      nowFn: () => now
    });
    const out = engine.evaluateOnce({ now });
    assert.equal(out.reminders.length, 1);
    assert.equal(out.reminders[0].conversationId, 'conv-real');
  } finally {
    resetReminderCacheStatsMemory();
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('reminder-engine：start/stop 停机清理定时器零残留触发，且 onReminder 重入 evaluateOnce 返回 in_flight', async () => {
  const now = 1_800_000_000_000;
  let readCalls = 0;
  let reentrantResult = null;
  const emitted = [];

  const engine = createReminderEngine({
    intervalMs: 1000,
    getSettings: () => makeSettings({ cacheIdleLeadMinutes: 8, cooldownSec: 60 }),
    readConversationsFn: () => {
      readCalls += 1;
      return {
        'conv-reentrant': { lastCtxTokens: 200_000, lastRequestMs: now - 8.5 * 60_000, lastModel: 'gemini-4-neon' }
      };
    },
    onReminder: (payload) => {
      emitted.push(payload);
      if (emitted.length === 1) {
        reentrantResult = engine.evaluateOnce({ now });
      }
    },
    nowFn: () => now
  });

  const firstRes = engine.evaluateOnce({ now });
  assert.equal(firstRes.reminders.length, 1);
  assert.equal(emitted.length, 1);
  assert.ok(reentrantResult);
  assert.equal(reentrantResult.ok, true);
  assert.equal(reentrantResult.skipped, true);
  assert.equal(reentrantResult.reason, 'in_flight');
  assert.equal(reentrantResult.reminders.length, 0);
  assert.equal(engine.getStatus().running, false);

  engine.start();
  assert.equal(engine.getStatus().stopped, false);
  engine.stop();
  assert.equal(engine.getStatus().stopped, true);

  const callsAfterStop = readCalls;
  await new Promise((r) => setTimeout(r, 1150));
  assert.equal(readCalls, callsAfterStop, 'stop() 后定时器应彻底清理且零残留触发');
  assert.equal(emitted.length, 1);
});
