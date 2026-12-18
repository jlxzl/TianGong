import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyInboxProposalDecision, preflightInbox } from '../src/core/evolution-engine.mjs';
import { attachEvolutionRun, checkProposalEvidenceInTx, importEvolutionReport, startEvolutionRun } from '../src/core/evolution-reports.mjs';
import { getEvolveRunsRoot } from '../src/core/evolve-workspace.mjs';
import {
  createInboxProposal, getProjectMemoryById, listInboxProposals, listMemoryRevisions,
  recordMemoryEvents, upsertProjectMemory, withEvolutionWriteTransaction, insertMemoryRevisionInTx, readMemorySnapshotInTx, writeMemoryHealthInTx
} from '../src/core/evolution-store.mjs';
import { applyMemoryHealthProposal, runMemoryHealthAdjustment } from '../src/core/memory-health.mjs';
import { reviewMemories } from '../src/core/memory-review.mjs';
import { applyMemoryPatch, rollbackMemoryRevision, saveMemory } from '../src/core/memory-service.mjs';
import { previewTierChange } from '../src/core/memory-tier-change.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const DAY = 86_400_000;
function isolate(t) {
  const root = mkdtempSync(join(process.env.TIANGONG_HOME, 'a4-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspaceRoot = mkdirSync(join(root, 'project'), { recursive: true });
  const ctx = { dataDir: join(root, 'data'), workspaceRoot, now: Date.now() };
  const write = fn => withEvolutionWriteTransaction(fn, ctx).value;
  const inbox = id => listInboxProposals(ctx).find(p => p.id === id);
  return { ctx, write, inbox, hash: workspaceHash(workspaceRoot) };
}

function review(t) {
  const { ctx, write, inbox, hash } = isolate(t);
  const { now, workspaceRoot } = ctx;
  const { id, filePath } = saveMemory({ workspaceRoot, type: 'lesson', title: '脚本参数',
    body: '先核对命令', why: '参数转义', howToApply: '运行脚本前' }, { ...ctx, now: now - 10000 });
  assert.ok(applyMemoryPatch(id, { body: '先核对命令和引号' }, { actor: 'panel' }, { ...ctx, now: now - 5000 }).ok);
  const failures = [1, 2, 3].map(i => ({ memoryId: id, workspaceHash: hash, eventType: 'failed',
    ts: now - 1000 + i, conversationId: 'case-' + i, detail: { source: 'attribution', signalType: 'cmd_fail',
      command: 'python -c "print(\\"x\\")"', reportedExitCode: 1, deliveredMs: now - 2000 } }));
  assert.equal(recordMemoryEvents(failures, ctx).inserted, 3);
  const [topic] = reviewMemories(ctx).topics;
  assert.equal(topic.snapshot.promotion.failedSessions, 3);
  const proposals = topic.snapshot.candidates;
  assert.deepEqual(proposals.map(p => p.targetKind), ['memory_update', 'tier_change']);
  const runDir = join(getEvolveRunsRoot(ctx), 'review');
  mkdirSync(runDir, { recursive: true });
  const { runId } = startEvolutionRun({ ...ctx, runDir, kind: 'review', topics: [topic] });
  assert.ok(attachEvolutionRun({ ...ctx, runId, conversationId: 'a4-review' }).ok);
  const file = join(runDir, 'proposals.json');
  writeFileSync(file, JSON.stringify({ runId, proposals, decisions: [{ topicKey: topic.topicKey, verdict: 'accepted',
    memoryId: id, reason: '复核三个会话', proposalIndexes: [0, 1] }] }));
  const result = importEvolutionReport({ ...ctx, runId, file });
  assert.ok(result.ok, result.error);
  const [rewrite, guard] = write(db => JSON.parse(db.prepare('SELECT evidence_json FROM evolve_decisions WHERE run_id=?')
    .get(runId).evidence_json).proposalIds);
  const decide = (proposalId, decision = 'approved') => applyInboxProposalDecision({ ...ctx, proposalId, decision,
    approvalHash: decision === 'approved' && proposalId !== rewrite ? previewTierChange({ ...ctx, proposalId }).approvalHash : undefined });
  const correct = () => write(db => db.prepare(`UPDATE memory_events SET event_type='related',
    detail_json=json_set(detail_json, '$.correction', json(?)) WHERE id=?`)
    .run(JSON.stringify({ state: 'review', dependent: true }), topic.eventIds[0]));
  return { ctx, id, filePath, write, inbox, hash, topic, rewrite, guard, decide, correct };
}

for (const change of ['原事件证伪', '原事件缺失', '事件内容变化', '同文重存', '修订原件变化', '缺失摘要', '次提案关联丢失', '原提案来源丢失']) {
  test('复审升档仍满足两个失守会话时也须核对第二个提案的原证据：' + change, t => {
    const f = review(t);
    const { ctx, topic, write, id, rewrite, guard, inbox, decide } = f;
    if (change === '原事件证伪') f.correct();
    if (change === '原事件缺失') write(db => db.prepare('DELETE FROM memory_events WHERE id=?').run(topic.eventIds[0]));
    if (change === '事件内容变化') write(db => db.prepare(`UPDATE memory_events SET detail_json=json_set(detail_json,
      '$.reportedExitCode', 2) WHERE id=?`).run(topic.eventIds[0]));
    if (change === '同文重存') assert.ok(applyMemoryPatch(id, { body: topic.snapshot.memory.body }, { actor: 'panel' },
      { ...ctx, now: ctx.now - 5000 }).ok);
    if (change === '修订原件变化') write(db => db.prepare(`UPDATE memory_revisions SET before_json=json_set(before_json,
      '$.body', '另一个旧版本') WHERE id=?`).run(topic.snapshot.promotion.revisionId));
    if (change === '缺失摘要') write(db => db.exec(`UPDATE evolve_decisions SET evidence_json=json_remove(evidence_json,'$.digest')`));
    if (change === '次提案关联丢失') write(db => db.exec(`UPDATE evolve_decisions SET evidence_json=json_remove(evidence_json,'$.proposalIds[1]')`));
    if (change === '原提案来源丢失') write(db => db.prepare(`UPDATE evolution_inbox SET evidence_json='{}' WHERE id=?`).run(guard));
    const before = readFileSync(f.filePath), revisions = listMemoryRevisions(id, ctx);
    assert.ok(reviewMemories(ctx).topics[0].snapshot.promotion.eligible);
    for (const p of [guard, ...(change.startsWith('次提案') || change.startsWith('原提案') ? [] : [rewrite])]) {
      const result = decide(p);
      assert.equal(result.ok, false);
      assert.match(result.error, /重新核验/);
      assert.equal(inbox(p).status, 'pending');
    }
    assert.deepEqual(readFileSync(f.filePath), before);
    assert.deepEqual(listMemoryRevisions(id, ctx), revisions);
    assert.equal(getProjectMemoryById(id, ctx).tier, 'T1');
    assert.ok(decide(guard, 'rejected').ok);
    assert.equal(inbox(guard).status, 'rejected');
  });
}

test('同证据换标题重提不入箱；新增独立反例后允许重提', t => {
  const { ctx, id, hash, rewrite, guard, decide } = review(t);
  assert.ok(decide(rewrite, 'rejected').ok);
  assert.ok(decide(guard, 'rejected').ok);
  function submit(name) {
    const [topic] = reviewMemories(ctx).topics;
    const runDir = join(getEvolveRunsRoot(ctx), name);
    mkdirSync(runDir, { recursive: true });
    const { runId } = startEvolutionRun({ ...ctx, runDir, kind: 'review', topics: [topic] });
    assert.ok(attachEvolutionRun({ ...ctx, runId, conversationId: name }).ok);
    const file = join(runDir, 'proposals.json');
    writeFileSync(file, JSON.stringify({ runId, proposals: topic.snapshot.candidates.map(p => ({ ...p, title: p.title + name })),
      decisions: [{ topicKey: topic.topicKey, verdict: 'accepted', reason: '重新核对', proposalIndexes: [0, 1] }] }));
    return importEvolutionReport({ ...ctx, runId, file });
  }
  const duplicate = submit('same');
  assert.ok(duplicate.ok && duplicate.accepted === 0 && duplicate.pending === 1);
  assert.equal(listInboxProposals({ ...ctx, status: 'pending' }).length, 0);
  assert.equal(recordMemoryEvents([{ memoryId: id, workspaceHash: hash, ts: ctx.now - 1, conversationId: 'new-session',
    eventType: 'failed', detail: { source: 'attribution', deliveredMs: ctx.now - 10, reportedExitCode: 1 } }], ctx).inserted, 1);
  assert.equal(submit('independent').accepted, 2);
});

for (const change of ['新增纠正', '提案草案变化']) test('入箱后复核：' + change, t => {
  const { ctx, id, hash, rewrite, decide, inbox, write } = review(t);
  if (change === '新增纠正') {
    assert.equal(recordMemoryEvents([{ memoryId: id, workspaceHash: hash, ts: ctx.now - 1, conversationId: 'new-user',
      eventType: 'corrected', detail: { source: 'attribution', quote: '只在周末生效' } }], ctx).inserted, 1);
  } else {
    write(db => db.prepare(`UPDATE evolution_inbox SET draft_payload_json=json_set(draft_payload_json,'$.patch.body',?)
      WHERE id=?`).run('不是原提案', rewrite));
  }
  assert.equal(decide(rewrite).ok, false);
  assert.equal(inbox(rewrite).status, 'pending');
  assert.equal(getProjectMemoryById(id, ctx).guidance, '先核对命令和引号');
});

test('出题后、登记前失效的事件不能按新内容补签原主题', t => {
  const { ctx, topic, correct } = review(t);
  correct();
  const runDir = join(getEvolveRunsRoot(ctx), 'invalid');
  mkdirSync(runDir, { recursive: true });
  const result = startEvolutionRun({ ...ctx, runDir, kind: 'review', topics: [topic] });
  assert.equal(result.reason, 'insufficient_evidence');
});

test('去重提案不能只验证最新回合；旧回合原件缺失时保持待审', t => {
  const { ctx, topic, write, guard, inbox, decide } = review(t);
  const runDir = join(getEvolveRunsRoot(ctx), 'again');
  mkdirSync(runDir, { recursive: true });
  const { runId } = startEvolutionRun({ ...ctx, runDir, kind: 'review', topics: [topic] });
  assert.ok(attachEvolutionRun({ ...ctx, runId, conversationId: 'a4-again' }).ok);
  const file = join(runDir, 'proposals.json');
  writeFileSync(file, JSON.stringify({ runId, proposals: topic.snapshot.candidates, decisions: [{ topicKey: topic.topicKey,
    verdict: 'accepted', reason: '再次复核', proposalIndexes: [0, 1] }] }));
  assert.equal(importEvolutionReport({ ...ctx, runId, file }).deduplicated, 2);
  assert.equal(inbox(guard).evidence.runId, runId);
  assert.ok(write(db => checkProposalEvidenceInTx(db, guard, ctx)).ok);
  write(db => db.prepare('DELETE FROM evolve_decisions WHERE run_id<>?').run(runId));
  const result = decide(guard);
  assert.equal(result.ok, false);
  assert.match(result.error, /重新核验/);
  assert.equal(inbox(guard).status, 'pending');
});

test('有效的次提案可批准；后续证伪既不自动撤销，也不阻断独立手工操作', t => {
  const { ctx, id, hash, guard, inbox, decide, correct } = review(t);
  const result = decide(guard);
  assert.ok(result.ok, result.error);
  correct();
  assert.equal(inbox(guard).status, 'approved');
  assert.equal(getProjectMemoryById(id, ctx).tier, 'T3');
  assert.ok(rollbackMemoryRevision(result.revisionId, { ...ctx, now: ctx.now + 1 }).ok);
  const manual = createInboxProposal({ title: '人工复核', targetKind: 'tier_change', workspaceHash: hash,
    draftPayload: { memoryId: id, fromTier: 'T1', toTier: 'T0', reason: '仅按需检索' } }, ctx);
  const applied = decide(manual.id);
  assert.ok(applied.ok, applied.error);
  assert.equal(getProjectMemoryById(id, ctx).tier, 'T0');
});

test('健康日调只跳过引用失效依据的记忆，不影响同批其他记忆', t => {
  const { ctx, id, hash, correct } = review(t);
  correct();
  const other = upsertProjectMemory({ title: '独立记录', guidance: '仅作对照', workspaceHash: hash }, ctx).id;
  const before = listMemoryRevisions(id, ctx);
  const result = runMemoryHealthAdjustment({ ...ctx, now: ctx.now + 32 * DAY });
  assert.ok(result.ok);
  assert.ok(result.deferred.some(d => d.memoryId === id && d.reason === 'correction_pending'));
  assert.deepEqual(listMemoryRevisions(id, ctx), before);
  assert.ok(result.proposals.some(p => p.memoryId === other));
});

test('闲置提案不因仍满足闲置天数而放行已改写的原事件', t => {
  const { ctx, hash, inbox, write } = isolate(t);
  const memoryId = upsertProjectMemory({ title: '闲置', guidance: '仅作对照', workspaceHash: hash }, ctx).id;
  assert.equal(recordMemoryEvents([{ memoryId, ts: ctx.now, eventType: 'delivered', channel: 'context_reminder',
    conversationId: 'a4-reminder', workspaceHash: hash }], ctx).inserted, 1);
  const later = { ...ctx, now: ctx.now + 32 * DAY };
  const [p] = runMemoryHealthAdjustment(later).proposals;
  const [eventId] = inbox(p.id).evidence.eventIds;
  write(db => db.prepare(`UPDATE memory_events SET detail_json='{"reason":"内容已变"}' WHERE id=?`).run(eventId));
  const result = applyMemoryHealthProposal(p.draftPayload, { ...later, proposalId: p.id });
  assert.equal(result.ok, false);
  assert.match(result.reason, /重新核验/);
  assert.equal(inbox(p.id).status, 'pending');
});

function checkPending(f) {
  return preflightInbox(listInboxProposals({ ...f.ctx, status: 'pending' }), f.ctx);
}

function afterReport(f, eventType = 'failed', detail = {}) {
  f.ctx.now += 100;
  const recorded = recordMemoryEvents([{ memoryId: f.id, workspaceHash: f.hash, eventType, ts: f.ctx.now - 1,
    conversationId: 'later-' + f.ctx.now, detail: { source: 'attribution', signalType: 'cmd_fail',
      reportedExitCode: 1, deliveredMs: f.ctx.now - 2, ...detail } }], f.ctx);
  assert.equal(recorded.inserted, 1);
}

function adjust(f, fields) {
  f.ctx.now += 100;
  f.write(db => {
    const before = readMemorySnapshotInTx(db, f.id);
    const after = writeMemoryHealthInTx(db, before, { ...before, health: before.health === 'observing' ? 'not_holding' : 'observing', ...fields }, f.ctx);
    insertMemoryRevisionInTx(db, { memoryId: f.id, actor:'auto', action:'health_adjust', before, after,
      now:f.ctx.now - 1, reason:'自动维护', evidence:{ source:'memory_health' } });
  });
}

test('待审预检只读：同向新增失守可重核，旧事件被改动时最终审批仍拒绝', t => {
  const f = review(t);
  const before = readFileSync(f.filePath);
  const original = f.inbox(f.rewrite);
  const checks = checkPending(f);
  assert.equal(checks.get(f.rewrite).state, 'ready');
  assert.match(checks.get(f.rewrite).message, new RegExp('#' + f.guard));
  afterReport(f);
  for (const id of [f.guard,f.rewrite]) assert.equal(checkPending(f).get(id).state, 'revalidated');
  assert.deepEqual(f.inbox(f.rewrite), original);
  assert.deepEqual(readFileSync(f.filePath), before);
  f.correct();
  assert.equal(f.decide(f.rewrite).ok, false);
  assert.equal(checkPending(f).get(f.rewrite).state, 'stale');
  assert.equal(f.inbox(f.rewrite).status,'pending');
});

test('同向新增不改变原授权，采纳一个提案后同一记忆旧版提案被替代', t => {
  const f = review(t);
  afterReport(f);
  const result = f.decide(f.rewrite);
  assert.ok(result.ok, result.error);
  assert.equal(checkPending(f).get(f.guard).state, 'superseded');
  assert.equal(f.decide(f.guard).ok, false);
  assert.ok(f.decide(f.guard,'rejected').ok);
});

for (const type of ['corrected','held','guard_false_block','anchor_verified','misdelivered','different','zero']) {
  test('出现新反证或无法确认同源时保留待审：' + type, t => {
    const f = review(t);
    afterReport(f, ['different','zero'].includes(type) ? 'failed' : type,
      type === 'different' ? { category:'different' } : type === 'zero' ? { reportedExitCode:0 } : {});
    for (const id of [f.guard,f.rewrite]) {
      const check = checkPending(f).get(id);
      assert.equal(check.state, 'stale');
      assert.equal(check.route, 'review');
      assert.equal(f.decide(id).ok, false);
      assert.equal(f.inbox(id).status, 'pending');
    }
  });
}

test('只有健康字段的自动维护不影响原提案；原始摘要仍须完全匹配', t => {
  const f = review(t);
  adjust(f, {});
  const check = checkPending(f).get(f.rewrite);
  assert.equal(check.state, 'revalidated', check.message);
  const result = f.decide(f.rewrite);
  assert.ok(result.ok, result.error);
});

test('后台同时更改档位不算纯健康维护，不能借同向失守放行', t => {
  const f = review(t);
  adjust(f, {tier:'T2'});
  afterReport(f);
  assert.equal(checkPending(f).get(f.rewrite).state, 'superseded');
  assert.equal(f.decide(f.rewrite).ok, false);
});

test('旧项目回合不能跨域写全局，预检给全局提炼入口而不是反复重试', t => {
  const f = review(t);
  f.write(db => db.prepare(`UPDATE evolution_inbox SET target_kind='memory_global',
    evidence_json=json_set(evidence_json, '$.sourceKind', 'semantic') WHERE id=?`).run(f.rewrite));
  const check = checkPending(f).get(f.rewrite);
  assert.equal(check.state, 'stale');
  assert.equal(check.route, 'global');
  assert.match(check.message, /全局提炼/);
  assert.equal(f.decide(f.rewrite).ok, false);
  assert.equal(f.inbox(f.rewrite).status, 'pending');
});

test('同向失守和纯健康维护共存时先还原原许可，再重新核对当前守卫条件', t => {
  const f = review(t);
  adjust(f, {});
  afterReport(f);
  const check = checkPending(f).get(f.guard);
  assert.equal(check.state, 'revalidated', check.message);
  assert.ok(f.decide(f.guard).ok);
  assert.equal(getProjectMemoryById(f.id, f.ctx).tier, 'T3');
});

test('原件被手动改写时，预检提示恢复而不写入文件', t => {
  const f = review(t);
  writeFileSync(f.filePath, '尚未同步的文件');
  const check = checkPending(f).get(f.rewrite);
  assert.equal(check.state, 'stale');
  assert.match(check.message, /原件/);
  assert.equal(readFileSync(f.filePath,'utf8'), '尚未同步的文件');
});

test('新一轮同名提案与失效旧稿分开，不能合并旧许可或偷改待审状态', t => {
  const f = review(t);
  const original = f.inbox(f.rewrite);
  afterReport(f, 'held');
  const [topic] = reviewMemories(f.ctx).topics;
  const runDir = join(getEvolveRunsRoot(f.ctx), 'new-evidence');
  mkdirSync(runDir, { recursive:true });
  const { runId } = startEvolutionRun({ ...f.ctx, runDir, kind:'review', topics:[topic] });
  assert.ok(attachEvolutionRun({ ...f.ctx, runId, conversationId:'new-report' }).ok);
  const file = join(runDir, 'proposals.json');
  writeFileSync(file, JSON.stringify({ runId, proposals:[{...topic.snapshot.candidates[0],title:original.title}],
    decisions:[{topicKey:topic.topicKey,verdict:'accepted',reason:'重新核验',proposalIndexes:[0]}] }));
  const result = importEvolutionReport({ ...f.ctx, runId, file });
  assert.equal(result.accepted,1,JSON.stringify(result));
  const fresh = listInboxProposals(f.ctx).find(p => p.evidence.runId === runId);
  assert.notEqual(fresh.id, original.id);
  assert.deepEqual(f.inbox(f.rewrite), original);
  assert.equal(checkPending(f).get(fresh.id).state,'ready');
  assert.equal(checkPending(f).get(f.rewrite).state,'stale');
});
