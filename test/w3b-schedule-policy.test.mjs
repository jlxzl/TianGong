import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluateMemoryHealth, runMemoryHealthAdjustment } from '../src/core/memory-health.mjs';
import { rollbackMemoryRevision } from '../src/core/memory-service.mjs';
import {
  createInboxProposal, decideInboxProposal, getProjectMemoryById, recordMemoryEvents,
  upsertProjectMemory, withEvolutionWriteTransaction
} from '../src/core/evolution-store.mjs';
import { calibrateEvolutionPolicy, normalizeEvolutionPolicy, readEvolutionPolicy } from '../src/core/evolution-policy.mjs';
import { getEvolutionDashboard } from '../src/core/evolution-scheduler.mjs';
import { loadSettings, saveSettings } from '../src/core/settings.mjs';

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-schedule-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, now: Date.now() };
}

const DAY = 86_400_000;

function decide(ctx, status, n) {
  for (let i = 0; i < n; i++) {
    const { id } = createInboxProposal({ targetKind: 'memory_update', title: '记忆修订 ' + i }, ctx);
    assert.equal(decideInboxProposal(id, status, ctx).updated, 1);
  }
}

test('自动提炼默认启用，保存关闭后读取时保留用户选择', t => {
  const ctx = fixture(t);
  saveSettings({ modules: { quotaGuard: { evolution: { autoEvolveEnabled: false } } } }, ctx);
  assert.equal(loadSettings(ctx).modules.quotaGuard.evolution.autoEvolveEnabled, false);
  assert.equal(loadSettings(fixture(t)).modules.quotaGuard.evolution.autoEvolveEnabled, true);
});

test('健康评估按当周校准后的门槛判断漏送、误送，硬档和闲置天数不被策略覆盖', () => {
  const now = Date.now();
  const memory = { id: 1, tier: 'T1', status: 'active', createdMs: now - 100 };
  const events = Array.from({ length: 5 }, (_, i) => ({
    id: i + 1, ts: now - 1, conversationId: 'sample-' + i, eventType: 'missed'
  }));
  const policy = { missedSessions: 3, reminderCount: 6, idleDays: 0, failedSessions: 99 };
  const evaluate = (rows, item = memory) => evaluateMemoryHealth(item, rows, { now, policy, automatic: true });
  assert.equal(evaluate(events.slice(0, 2)).health, 'observing');
  assert.equal(evaluate(events.slice(0, 3)).tier, 'T2');
  assert.equal(evaluate(events, { ...memory, tier: 'T3' }).tier, 'T3');
  assert.equal(evaluate(events.slice(0, 2).map(e => ({ ...e, eventType: 'failed' }))).health, 'not_holding');
  const reminders = events.flatMap(e => [
    { ...e, eventType: 'delivered', channel: 'context_reminder' },
    { ...e, ts: now, id: e.id + 10, eventType: 'misdelivered', detail: { deliveryId: e.id } }
  ]);
  assert.equal(evaluate(reminders).health, 'observing');
  assert.equal(evaluate([], { ...memory, createdMs: now - 30 * 86_400_000 }).tier, 'T0');
});

test('真实周校准读取批准、驳回和撤销，重启后日调按已记录门槛判断，新周期不重复统计', t => {
  const ctx = fixture(t);
  const { id } = upsertProjectMemory({ title: '校准用例', guidance: '先检查构建', tier: 'T1', workspaceHash: 'unit' }, ctx);
  const miss = (conversationId, ts) => {
    assert.equal(recordMemoryEvents([{ memoryId: id, conversationId, ts, eventType: 'missed' }], ctx).inserted, 1);
  };
  miss('first', ctx.now + 1);
  miss('second', ctx.now + 1);
  ctx.now += 10;
  const prior = runMemoryHealthAdjustment(ctx).adjustments[0];
  assert.equal(prior.tier, 'T2');
  assert.ok(rollbackMemoryRevision(prior.revisionId, { ...ctx, now: ctx.now + 1 }).ok);
  ctx.now += 2;
  decide(ctx, 'rejected', 1);
  decide(ctx, 'approved', 1);
  const first = calibrateEvolutionPolicy(ctx);
  assert.ok(first.ok);
  assert.equal(first.entry.feedback.undone, 1);
  assert.equal(first.entry.feedback.approved, 1);
  assert.equal(first.entry.feedback.rejected, 1);
  assert.equal(first.entry.healthFeedback.undone, 1);
  assert.equal(first.entry.health, 'stricter');
  assert.equal(first.policy.missedSessions, 3);
  assert.equal(first.policy.reminderCount, 6);
  assert.equal(first.policy.minEvidenceSessions, 3);
  assert.equal(first.policy.projectSignals, 11);
  assert.deepEqual(readEvolutionPolicy(ctx), first.policy);
  assert.equal(calibrateEvolutionPolicy(ctx).reason, 'weekly_limit');
  miss('third', ctx.now + 1);
  miss('fourth', ctx.now + 2);
  ctx.now += DAY;
  assert.equal(runMemoryHealthAdjustment(ctx).ok, true);
  assert.equal(getProjectMemoryById(id, ctx).tier, 'T1');
  miss('fifth', ctx.now + 1);
  ctx.now += DAY;
  assert.ok(runMemoryHealthAdjustment(ctx).ok);
  assert.equal(getProjectMemoryById(id, ctx).tier, 'T2');
  decide(ctx, 'approved', 3);
  ctx.now += 5 * DAY;
  const next = calibrateEvolutionPolicy(ctx);
  assert.equal(next.entry.feedback.rejected, 0);
  assert.equal(next.entry.feedback.undone, 0);
  assert.equal(next.entry.health, 'lighter');
  assert.equal(next.policy.missedSessions, 2);
  const logs = getEvolutionDashboard(ctx).calibrations;
  assert.equal(logs.length, 2);
  assert.deepEqual(logs[0].before, first.policy);
  assert.deepEqual(logs[0].after, next.policy);
});

test('跨周只计实际改变的原剔除项；校准明确上下限，忽略界外字段', t => {
  const ctx = fixture(t);
  const initial = calibrateEvolutionPolicy(ctx);
  assert.equal(initial.entry.extraction, 'insufficient');
  withEvolutionWriteTransaction(db => {
    const run = db.prepare("INSERT INTO evolve_runs(started_ms,status) VALUES(?,'completed')").run(ctx.now - 1).lastInsertRowid;
    const insert = db.prepare("INSERT INTO evolve_decisions(run_id,topic_key,verdict,reason,created_ms,overturned_ms) " +
      "VALUES(?,?,'discarded','复审证据',?,?)");
    insert.run(run, 'before', ctx.now - 1, ctx.now + 5);
    insert.run(run, 'after', ctx.now + 1, ctx.now + 6);
    insert.run(run, 'unchanged', ctx.now + 2, null);
    insert.run(run, 'older', ctx.now - 2, ctx.now - 1);
  }, ctx);
  ctx.now += DAY * 7;
  const next = calibrateEvolutionPolicy(ctx);
  assert.equal(next.entry.feedback.overturned, 2);
  assert.equal(next.entry.feedback.discarded, 3);
  assert.equal(next.entry.feedback.overturnRate, 2 / 3);
  assert.equal(next.entry.extraction, 'overturned');
  assert.equal(next.policy.minEvidenceSessions, 2);
  assert.equal(next.policy.globalSignals, 9);
  assert.equal(next.policy.missedSessions, 2);
  ctx.now += DAY * 7;
  assert.equal(calibrateEvolutionPolicy(ctx).entry.feedback.overturned, 0);
  assert.deepEqual(normalizeEvolutionPolicy({
    missedSessions: 0, minEvidenceSessions: 99, projectSignals: -1, globalSignals: 1000, reminderCount: 1000,
    guard: false, idleDays: 1, failedSessions: 1, quota: 0
  }), { missedSessions: 2, minEvidenceSessions: 4, projectSignals: 5, globalSignals: 30, reminderCount: 10 });
  assert.equal(normalizeEvolutionPolicy({ minEvidenceSessions: 1 }).minEvidenceSessions, 2);
});

test('合并或拆分后的整组撤销按同一份复审提案只计一次', t => {
  const ctx = fixture(t);
  withEvolutionWriteTransaction(db => {
    const insert = db.prepare(
      "INSERT INTO memory_revisions(memory_id,ts,action,actor,evidence_json,rolled_back_ms) " +
      "VALUES(?,?,'review','approval',?,?)"
    );
    const evidence = JSON.stringify({ operation: 'split', proposalId: 1, group: [1, 2, 3] });
    for (const id of [1, 2, 3]) insert.run(id, ctx.now - 2, evidence, ctx.now - 1);
  }, ctx);
  const result = calibrateEvolutionPolicy(ctx);
  assert.equal(result.entry.feedback.undone, 1);
  assert.equal(result.entry.healthFeedback.undone, 1);
  assert.equal(result.entry.extraction, 'insufficient');
});
