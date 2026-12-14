/**
 * DSH 主动演进（H04）单元测试
 *
 * 覆盖：门槛判定（余额不可知暂停自动、手动放行、总开关关闭全禁）、
 * 会话摩擦采集、同一时间窗的幂等复用、收件箱与控制台审批（含版本冲突不覆盖）、
 * 定时排程的开关与清理。
 *
 * 全部使用临时数据目录与合成会话，不联网、不跑模型、不读写真实天工目录。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { saveSettings } from '../src/core/settings.mjs';
import { getEvolutionDbPath, getExclusiveLockPath, openEvolutionDb } from '../src/core/evolution-store.mjs';
import { evaluateDshEvolutionGates } from '../src/hosts/dsh/evolution-gates.mjs';
import {
  collectEvolutionInputs,
  getEvolutionStatus,
  runEvolutionOnce,
  scheduleEvolution
} from '../src/hosts/dsh/evolution.mjs';
import { registerEvolutionConsoleOps } from '../src/hosts/dsh/console-ops.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';

const NOW = Date.parse('2026-12-14T10:00:00Z');
const BALANCE_PAUSED = '余额不可知，自动消耗已暂停';

function event(type, seq, time, data = {}) {
  return { type, seq, time, data };
}

function textBlock(text) {
  return [{ type: 'text', text }];
}

/** 一次「命令失败后修好」的合成会话；错误原文一致，因此三条线索落在同一指纹分组。 */
function pairedSession(id, cwd, createdAt) {
  const failedAt = createdAt + 1_000;
  const fixedAt = createdAt + 2_000;
  return {
    header: { id, createdAt, cwd, origin: '', parentSession: '', isSeeded: false },
    events: [
      event('turn/start', 0, createdAt, { turn: 1 }),
      event('user/message', 1, createdAt + 10, { content: textBlock('跑一下测试') }),
      event('assistant/message', 2, createdAt + 20, { message: { content: textBlock('先跑测试看输出。') } }),
      event('tool/call', 3, createdAt + 30, {
        name: 'pwsh',
        callId: 'call-1',
        arguments: JSON.stringify({ command: 'npm test' })
      }),
      event('tool/result', 4, failedAt, {
        callId: 'call-1',
        error: { code: 'E_FAIL' },
        message: { content: textBlock('AssertionError [ERR_ASSERTION]: 期望 1 实际 2\n[exit code: 1]') }
      }),
      event('tool/call', 5, fixedAt, {
        name: 'pwsh',
        callId: 'call-2',
        arguments: JSON.stringify({ command: 'npm test' })
      }),
      event('tool/result', 6, fixedAt + 10, {
        callId: 'call-2',
        message: { content: textBlock('通过\n[exit code: 0]') }
      }),
      event('turn/end', 7, fixedAt + 20, { reason: { kind: 'completed' } })
    ]
  };
}

function sessionQuery(sessions) {
  return {
    async listSessions() {
      return sessions.map((session) => ({ header: session.header }));
    },
    async readSession(id) {
      const found = sessions.find((session) => String(session.header.id) === String(id));
      if (!found) throw new Error('missing session');
      return { session: { id: found.header.id, header: found.header }, events: found.events };
    }
  };
}

function fakeTimer() {
  const intervals = [];
  return {
    intervals,
    interval(callback, ms) {
      const handle = { callback, ms, cleared: false };
      intervals.push(handle);
      return () => {
        handle.cleared = true;
      };
    }
  };
}

function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-evolve-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const workspace = join(root, 'workspace');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  if (options.settings) saveSettings(options.settings, { dataDir });
  const runtime = createRuntime(
    { dataDir, tiangongHome: join(root, 'home'), workspace },
    { version: '0.26.0' }
  );
  const sessions = options.sessions || [
    pairedSession('s-1', workspace, NOW - 4_000),
    pairedSession('s-2', workspace, NOW - 3_000),
    pairedSession('s-3', workspace, NOW - 2_000)
  ];
  const query = sessionQuery(sessions);
  const agents = { list: () => (options.busy ? [{ status: 'running' }] : [{ status: 'idle' }]) };
  const ctx = {
    get(name) {
      if (name === 'sessionQuery') return query;
      if (name === 'agents') return agents;
      return undefined;
    }
  };
  return { root, dataDir, workspace, runtime, ctx, sessions, query };
}

test('门槛：余额不可知时自动演进暂停，手动触发保留；总开关关闭时两者都不允许', t => {
  const f = fixture(t);
  const facts = {
    now: NOW,
    idle: { known: true, running: 0 },
    balance: { known: false, remaining: NaN, source: 'none' },
    budget: { configured: false, remaining: NaN },
    taskLimit: { running: 0, cap: 1 },
    projectWindow: { lastRunMs: 0, windowMs: 24 * 3600 * 1000 },
    newEvidence: { presentedSignals: 20, threshold: 10, weeklyDue: false }
  };

  const automatic = evaluateDshEvolutionGates(f.runtime, { ...facts, manual: false });
  assert.equal(automatic.allowed, false);
  assert.ok(automatic.reasons.includes(BALANCE_PAUSED), `自动判定应写明暂停原因：${automatic.reasons.join('；')}`);
  assert.equal(automatic.codes.includes('balance_unknown'), true);

  const manual = evaluateDshEvolutionGates(f.runtime, { ...facts, manual: true });
  assert.equal(manual.allowed, true, `手动入口不应被余额门槛挡住：${manual.reasons.join('；')}`);

  // 手动仍受任务上限约束。
  const limited = evaluateDshEvolutionGates(f.runtime, { ...facts, manual: true, taskLimit: { running: 1, cap: 1 } });
  assert.equal(limited.allowed, false);
  assert.ok(limited.reasons.some((reason) => reason.includes('不重复认领')));

  // 用户明确配置且仍有余量的预算可以放行自动。
  const budgeted = evaluateDshEvolutionGates(f.runtime, {
    ...facts,
    manual: false,
    budget: { configured: true, remaining: 100 }
  });
  assert.equal(budgeted.allowed, true, `有可靠预算时应放行：${budgeted.reasons.join('；')}`);

  saveSettings({ enabled: false }, { dataDir: f.dataDir });
  const off = createRuntime({ dataDir: f.dataDir, tiangongHome: join(f.root, 'home'), workspace: f.workspace });
  const offAuto = evaluateDshEvolutionGates(off, { ...facts, manual: false });
  const offManual = evaluateDshEvolutionGates(off, { ...facts, manual: true });
  assert.equal(offAuto.allowed, false);
  assert.equal(offManual.allowed, false, '总开关关闭时手动入口也不允许');
  assert.ok(offManual.reasons.some((reason) => reason.includes('总开关')));
});

test('采集：DSH 会话产出与 evolution-scan 同形的摩擦线索，读不到会话时明确不支持', async t => {
  const f = fixture(t);
  const collected = await collectEvolutionInputs(f.ctx, f.runtime, { sinceDays: 7, now: NOW });
  assert.equal(collected.supported, true);
  assert.equal(collected.sessions.length, 3);
  const failures = collected.signals.filter((signal) => signal.signalType === 'cmd_fail');
  const pairs = collected.signals.filter((signal) => signal.signalType === 'cmd_fail_then_fix');
  assert.equal(failures.length, 3);
  assert.equal(pairs.length, 3);
  for (const signal of collected.signals) {
    assert.ok(signal.uid && signal.conversationId && signal.workspaceHash, '线索必须带幂等键、会话与工作区');
    assert.ok(signal.payload && typeof signal.payload === 'object');
  }
  // 同一批事件重复采集得到相同 uid（落库幂等依赖这一点）。
  const again = await collectEvolutionInputs(f.ctx, f.runtime, { sinceDays: 7, now: NOW });
  assert.deepEqual(
    again.signals.map((signal) => signal.uid).sort(),
    collected.signals.map((signal) => signal.uid).sort()
  );

  const missing = await collectEvolutionInputs({ get: () => undefined }, f.runtime, {});
  assert.equal(missing.supported, false);
  assert.match(missing.reason, /sessionQuery/);
});

test('幂等：同一时间窗连续两次 runEvolutionOnce 只产生一轮，收件箱不重复写入', async t => {
  const f = fixture(t);
  const first = await runEvolutionOnce(f.runtime, { trigger: 'manual', ctx: f.ctx, now: NOW });
  assert.equal(first.ok, true, first.reasons.join('；'));
  assert.equal(first.ran, true);
  assert.equal(first.reason, 'ok');
  assert.ok(first.runId, '成功的轮次必须有 runId');
  assert.equal(first.proposals.length, 1, `确定性挖掘应产出一条提案：${JSON.stringify(first.proposals)}`);

  const second = await runEvolutionOnce(f.runtime, { trigger: 'manual', ctx: f.ctx, now: NOW + 60_000 });
  assert.equal(second.ran, false);
  assert.equal(second.reason, 'same_window');
  assert.equal(second.runId, first.runId, '同一时间窗必须复用上一轮的认领结果');
  assert.deepEqual(second.proposals, first.proposals);

  const status = getEvolutionStatus(f.runtime, null);
  assert.equal(status.lastRun.runId, first.runId);
  assert.equal(status.inbox.pending, 1);
  assert.equal(status.automatic.paused, true);
  assert.ok(status.automatic.reasons.includes(BALANCE_PAUSED));
  assert.ok(Array.isArray(status.unsupported) && status.unsupported.length > 0, '未实现能力必须显式列出');
});

test('收件箱与控制台：run 后有记录，approve 与 reject 改变状态，版本冲突不覆盖原件', async t => {
  const f = fixture(t);
  const disposeOps = registerEvolutionConsoleOps(f.ctx, f.runtime);
  t.after(() => disposeOps());
  const { getConsoleOp } = await import('../src/hosts/dsh/console-ops.mjs');
  const run = getConsoleOp('evolution.run');
  const inboxOp = getConsoleOp('evolution.inbox');
  const decideOp = getConsoleOp('evolution.decide');

  const outcome = await run.handler(f.runtime, {});
  assert.equal(outcome.ok, true);
  assert.equal(outcome.ran, true);

  const inbox = await inboxOp.handler(f.runtime, { status: 'pending', limit: 10 });
  assert.equal(inbox.status, 'pending');
  assert.equal(inbox.items.length, 1);
  const proposal = inbox.items[0];
  assert.equal(proposal.targetKind, 'memory_private');
  assert.ok(proposal.version, '收件箱必须给出可校验的版本');

  // 错误的版本必须被拒绝，且不改动提案。
  await assert.rejects(
    async () => decideOp.handler(f.runtime, { id: proposal.id, decision: 'approve', version: 'deadbeefdeadbeef' }),
    (error) => error.code === 'VERSION_CONFLICT'
  );
  const unchanged = await inboxOp.handler(f.runtime, { status: 'pending', limit: 10 });
  assert.equal(unchanged.items.length, 1, '版本冲突时原件必须保留');
  assert.equal(unchanged.items[0].status, 'pending');

  // 正常审批后落到已批状态，并写入项目记忆。
  const approved = await decideOp.handler(f.runtime, {
    id: proposal.id,
    decision: 'approve',
    version: proposal.version,
    workspaceRoot: f.workspace
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.status, 'approved');
  assert.ok(approved.memoryId > 0);
  const afterApprove = await inboxOp.handler(f.runtime, { status: 'pending', limit: 10 });
  assert.equal(afterApprove.items.length, 0);
  const approvedList = await inboxOp.handler(f.runtime, { status: 'approved', limit: 10 });
  assert.equal(approvedList.items.length, 1);

  // 已处理的提案再用旧版本审批必须冲突，且不改变状态。
  await assert.rejects(
    async () => decideOp.handler(f.runtime, { id: proposal.id, decision: 'approve', version: proposal.version }),
    (error) => error.code === 'VERSION_CONFLICT' || error.code === 'PROPOSAL_CHANGED'
  );

  // 找不到的提案返回明确错误码。
  await assert.rejects(
    async () => decideOp.handler(f.runtime, { id: 999999, decision: 'reject' }),
    (error) => error.code === 'PROPOSAL_NOT_FOUND'
  );
});

test('收件箱驳回：reject 后状态变为 rejected 且不再计入待审', async t => {
  const f = fixture(t);
  const disposeOps = registerEvolutionConsoleOps(f.ctx, f.runtime);
  t.after(() => disposeOps());
  const { getConsoleOp } = await import('../src/hosts/dsh/console-ops.mjs');
  const run = getConsoleOp('evolution.run');
  const inboxOp = getConsoleOp('evolution.inbox');
  const decideOp = getConsoleOp('evolution.decide');

  const outcome = await run.handler(f.runtime, {});
  assert.equal(outcome.ran, true);
  const inbox = await inboxOp.handler(f.runtime, { status: 'pending', limit: 10 });
  const proposal = inbox.items[0];
  const rejected = await decideOp.handler(f.runtime, {
    id: proposal.id,
    decision: 'reject',
    version: proposal.version,
    reason: '证据不足'
  });
  assert.equal(rejected.ok, true);
  assert.equal(rejected.status, 'rejected');
  const pending = await inboxOp.handler(f.runtime, { status: 'pending', limit: 10 });
  assert.equal(pending.items.length, 0);
  const rejectedList = await inboxOp.handler(f.runtime, { status: 'rejected', limit: 10 });
  assert.equal(rejectedList.items.length, 1);
  assert.equal(rejectedList.counts.rejected, 1);
});

test('dryRun 只采集与扫描，不写收件箱也不占时间窗', async t => {
  const f = fixture(t);
  const first = await runEvolutionOnce(f.runtime, { trigger: 'manual', ctx: f.ctx, now: NOW, dryRun: true });
  assert.equal(first.ok, true);
  assert.equal(first.ran, false);
  assert.equal(first.reason, 'dry_run');
  assert.ok(first.scan, '干跑也要给只读扫描结果');
  assert.ok(first.signals.collected >= 3, `干跑应采集到线索：${first.signals.collected}`);
  const status = getEvolutionStatus(f.runtime, null);
  assert.equal(status.inbox.pending, 0);
  assert.equal(status.lastRun, null);

  // 干跑不写入窗口记录，因此正式运行仍可执行。
  const real = await runEvolutionOnce(f.runtime, { trigger: 'manual', ctx: f.ctx, now: NOW });
  assert.equal(real.ran, true);
});

test('排程：自动开关开启时按 30 分钟排程，关闭时不排程，dispose 清掉定时器', t => {
  const enabledTimer = fakeTimer();
  const on = fixture(t);
  const disposeOn = scheduleEvolution(on.runtime, enabledTimer);
  assert.equal(enabledTimer.intervals.length, 1);
  assert.equal(enabledTimer.intervals[0].ms, 30 * 60 * 1000);
  assert.equal(getEvolutionStatus(on.runtime, null).scheduler.scheduled, true);
  disposeOn();
  assert.equal(enabledTimer.intervals[0].cleared, true);
  assert.equal(getEvolutionStatus(on.runtime, null).scheduler.scheduled, false);

  const offTimer = fakeTimer();
  const off = fixture(t, { settings: { modules: { quotaGuard: { evolution: { autoEvolveEnabled: false } } } } });
  const disposeOff = scheduleEvolution(off.runtime, offTimer);
  assert.equal(offTimer.intervals.length, 0, '自动开关关闭时不得排程');
  disposeOff();
  assert.equal(getEvolutionStatus(off.runtime, null).scheduler.scheduled, false);

  // 总开关关闭时同样不排程。
  const moduleOffTimer = fakeTimer();
  const moduleOff = fixture(t, { settings: { modules: { quotaGuard: { evolution: { enabled: false } } } } });
  const disposeModuleOff = scheduleEvolution(moduleOff.runtime, moduleOffTimer);
  assert.equal(moduleOffTimer.intervals.length, 0);
  disposeModuleOff();
});

test('排程回调按门槛执行：余额不可知时不写库，手动运行仍可产出一轮', async t => {
  const f = fixture(t);
  const timer = fakeTimer();
  const dispose = scheduleEvolution(f.runtime, timer);
  t.after(() => dispose());
  assert.equal(timer.intervals.length, 1);

  // 定时触发但没有可核实的余额或预算：自动消耗暂停，不写库。
  const paused = await runEvolutionOnce(f.runtime, { trigger: 'schedule', ctx: f.ctx, now: NOW });
  assert.equal(paused.ran, false);
  assert.equal(paused.reason, 'balance_unknown');
  assert.equal(getEvolutionStatus(f.runtime, null).inbox.pending, 0);

  // 手动入口仍然可用，并产出本轮提案。
  const manual = await runEvolutionOnce(f.runtime, { trigger: 'manual', ctx: f.ctx, now: NOW });
  assert.equal(manual.ran, true);
  assert.equal(getEvolutionStatus(f.runtime, null).inbox.pending, 1);

  // 同一时间窗内再次定时触发：复用上一轮的认领结果，不重复写。
  const scheduled = await runEvolutionOnce(f.runtime, { trigger: 'schedule', ctx: f.ctx, now: NOW + 60_000 });
  assert.equal(scheduled.ran, false);
  assert.equal(scheduled.reason, 'same_window');
  assert.equal(scheduled.runId, manual.runId);
  assert.equal(getEvolutionStatus(f.runtime, null).inbox.pending, 1);
});

test('自动路径：用户明确配置的预算可核实且宿主空闲时按门槛启动', async t => {
  const f = fixture(t);
  const outcome = await runEvolutionOnce(f.runtime, {
    trigger: 'schedule',
    ctx: f.ctx,
    now: NOW,
    lows: { budget: { configured: true, remaining: 100 } }
  });
  assert.equal(outcome.ok, true, outcome.reasons.join('；'));
  assert.equal(outcome.ran, true);
  assert.equal(outcome.reason, 'ok');
  assert.equal(outcome.proposals.length, 1);

  // 宿主忙碌时即使预算充足也不自动启动。
  const busy = fixture(t, { busy: true });
  const blocked = await runEvolutionOnce(busy.runtime, {
    trigger: 'schedule',
    ctx: busy.ctx,
    now: NOW,
    lows: { budget: { configured: true, remaining: 100 } }
  });
  assert.equal(blocked.ran, false);
  assert.equal(blocked.reason, 'host_busy');
});

test('读取失败要显形：上一轮记录损坏或演进库不可读时不得按从未运行继续', async t => {
  const f = fixture(t);
  const first = await runEvolutionOnce(f.runtime, { trigger: 'manual', ctx: f.ctx, now: NOW });
  assert.equal(first.ran, true);
  const db = openEvolutionDb({ dataDir: f.dataDir });
  db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run('dsh_evolution_last_run', '{broken-json');
  db.close();

  // 自动触发（预算充足、宿主空闲）：读不出上一轮记录时不能把它当成「从未运行」继续提炼。
  const scheduled = await runEvolutionOnce(f.runtime, {
    trigger: 'schedule',
    ctx: f.ctx,
    now: NOW + 60_000,
    lows: { budget: { configured: true, remaining: 100 } }
  });
  assert.equal(scheduled.ran, false);
  assert.equal(scheduled.ok, false, '损坏 JSON 必须报读取失败，而不是 ok:true');
  assert.equal(scheduled.reason, 'last_run_unreadable');
  assert.match(scheduled.reasons.join('；'), /JSON/);

  // 手动触发同样不能绕过幂等窗口。
  const manual = await runEvolutionOnce(f.runtime, { trigger: 'manual', ctx: f.ctx, now: NOW + 60_000 });
  assert.equal(manual.ran, false);
  assert.equal(manual.ok, false);
  assert.equal(manual.reason, 'last_run_unreadable');

  // 整个演进库损坏（文件在但打不开）：同样必须是读取失败，而不是首次运行。
  const broken = fixture(t);
  const brokenPath = getEvolutionDbPath(broken.dataDir);
  mkdirSync(dirname(brokenPath), { recursive: true });
  writeFileSync(brokenPath, 'not a sqlite database');
  const inaccessible = await runEvolutionOnce(broken.runtime, { trigger: 'manual', ctx: broken.ctx, now: NOW });
  assert.equal(inaccessible.ran, false);
  assert.equal(inaccessible.ok, false);
  assert.equal(inaccessible.reason, 'last_run_unreadable');
  assert.match(inaccessible.reasons.join('；'), /无法读取|读取失败/);
});

test('状态与收件箱：演进库读取失败显示不可知并带原因，不报全 0 与 ok:true', async t => {
  const f = fixture(t);
  const dispose = registerEvolutionConsoleOps(f.ctx, f.runtime);
  t.after(dispose);
  const dbPath = getEvolutionDbPath(f.dataDir);
  mkdirSync(dirname(dbPath), { recursive: true });
  writeFileSync(dbPath, 'not a sqlite database');

  const status = getEvolutionStatus(f.runtime, null);
  assert.equal(status.ok, false, '读取失败不能报 ok:true');
  assert.ok(Array.isArray(status.readErrors) && status.readErrors.length >= 2, '必须带读取失败原因列表');
  assert.ok(status.readErrors.some((item) => item.scope === 'summary' && /不可知|无法读取/.test(item.message)));
  assert.ok(status.readErrors.some((item) => item.scope === 'lastRun' && /不可知|无法读取/.test(item.message)));
  assert.equal(status.inbox.known, false);
  assert.equal(status.inbox.pending, null, '计数不可知不能用 0 冒充');
  assert.equal(status.inbox.approved, null);
  assert.equal(status.inbox.rejected, null);
  assert.equal(status.signals.known, false);
  assert.equal(status.signals.total, null);
  assert.equal(status.signals.unprocessed, null);
  assert.equal(status.lastRunKnown, false);
  assert.equal(status.lastRun, null);
  assert.ok(status.lastRunError.length > 0);
  assert.equal(status.automatic.allowed, false);
  assert.ok(status.automatic.codes.includes('evolution_summary_unreadable'));
  assert.ok(status.automatic.codes.includes('last_run_unreadable'));

  const { getConsoleOp } = await import('../src/hosts/dsh/console-ops.mjs');
  await assert.rejects(
    async () => getConsoleOp('evolution.inbox').handler(f.runtime, { status: 'pending', limit: 10 }),
    (error) => error && error.code === 'EVOLUTION_SUMMARY_UNREADABLE' && /不可知|无法读取/.test(String(error.message))
  );
});

test('锁故障：获取独占锁失败要显示为失败，不能伪装成被占用、ok:true', async t => {
  const f = fixture(t);
  const first = await runEvolutionOnce(f.runtime, { trigger: 'manual', ctx: f.ctx, now: NOW });
  assert.equal(first.ran, true);
  const lockPath = getExclusiveLockPath(f.dataDir);
  // 用目录占住锁路径：锁实现会以 reason=error 返回 acquired:false，这不是「被别的任务占用」。
  mkdirSync(lockPath, { recursive: true });
  const later = NOW + 7 * 3_600_000;
  const failed = await runEvolutionOnce(f.runtime, { trigger: 'manual', ctx: f.ctx, now: later });
  assert.equal(failed.ran, false);
  assert.equal(failed.ok, false, '锁实现故障必须报失败');
  assert.equal(failed.reason, 'lock_failed');
  assert.notEqual(failed.reason, 'exclusive_lock');
  assert.match(failed.reasons.join('；'), /独占锁失败/);

  // 对照：真正的有效占用仍返回 exclusive_lock 且 ok:true，不误报故障。
  rmSync(lockPath, { recursive: true, force: true });
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, ts: later, wallTs: Date.now(), nonce: 'holder-test' }));
  const occupied = await runEvolutionOnce(f.runtime, { trigger: 'manual', ctx: f.ctx, now: later + 60_000 });
  assert.equal(occupied.ran, false);
  assert.equal(occupied.ok, true);
  assert.equal(occupied.reason, 'exclusive_lock');
  rmSync(lockPath, { force: true });
});
