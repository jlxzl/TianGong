/**
 * 由 Sidecar 登记提炼范围，CLI 只回填逐主题判断。非受信输入不能创建回合、扩大范围或审批提案。
 * 进行中许可存在 summary_json，提交后移入各自的 evidence_json，历史报告不依赖导出目录的保留期。
 */
import { createHash } from 'node:crypto';
import { readConversationGenerations } from './antigravity-db.mjs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { INBOX_TARGET_KINDS, NEW_TRIGGER_GUIDE, REVIEW_TRIGGER_GUIDE } from './evolution-contract.mjs';
import { validateProposalInput } from './evolution-engine.mjs';
import { deriveSignalCluster } from './evolution-scan.mjs';
import { readVerificationScope } from './verification-scope.mjs';
import { verificationEvidenceFilter } from './evolution-policy.mjs';
import { canRetireInTx, reviewEvidenceDigestInTx, supportsReviewDeltaInTx } from './memory-review.mjs';
import { getCurrentPluginVersion } from './updater.mjs';
import {
  reminderPatchIssue, createInboxProposalInTx, findMemoryUniqueKeyOwnerInTx, openEvolutionDb,
  readMemorySnapshotInTx, withEvolutionWriteTransaction, withExclusiveLock
} from './evolution-store.mjs';
import { getEvolveRunsRoot } from './evolve-workspace.mjs';
import { redactCredentialText, redactCredentialsDeep } from './privacy-redact.mjs';
import { requirePlainPath } from './secret-scan.mjs';
import { updateStateKey } from './state.mjs';
import { digestManagedFile, readManagedRecord, resolveTiangongHomeForData, unsafeMemoryPath } from './tiangong-home.mjs';

const MODEL = 'gemini-4-neon-xhigh';
const KINDS = ['semantic', 'global', 'review', 'reconsider'];
const VERDICTS = ['accepted', 'merged', 'discarded', 'pending'];
const MAX_BYTES = 8 * 1024 * 1024;
const validId = id => Number.isSafeInteger(id) && id > 0;
const validWorkspace = value => typeof value === 'string' && (!value || /^[a-f0-9]{16}$/.test(value));
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const only = (value, keys) => object(value) && Object.keys(value).every(k => keys.includes(k));
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const nowMs = opts => validId(opts.now) ? opts.now : Date.now();

class ReportError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

function check(ok, reason, message) {
  if (!ok) throw new ReportError(reason, message);
}

function evidence(ok) {
  check(ok, 'insufficient_evidence', '主题证据不足或已变化，请重新提炼。');
}

function scope(ok) {
  check(ok, 'scope_mismatch', '主题、工作区或提案目标超出本轮许可。');
}

function decision(ok) {
  check(ok, 'invalid_decision', '请为每个许可主题提交一次有效结论，核对理由、关联记忆和提案下标。');
}

function failure(err) {
  return err instanceof ReportError
    ? { ok: false, reason: err.reason, error: err.message }
    : { ok: false, reason: 'report_unavailable', error: '提炼报告暂不可用，请检查演进库和回合目录。' };
}

function read(opts, fn) {
  let db;
  try {
    db = openEvolutionDb({ dataDir: opts.dataDir, readOnly: true });
    db?.exec('BEGIN');
    return fn(db);
  } catch (err) { return failure(err); }
  finally { db?.close(); }
}

function write(opts, fn) {
  try {
    const tx = withEvolutionWriteTransaction(fn, opts);
    check(!tx.skipped, 'exclusive_lock', '演进库正被占用，请稍后重试。');
    return tx.value;
  } catch (err) { return failure(err); }
}

function loadRun(db, id) {
  const row = validId(id) && db?.prepare('SELECT * FROM evolve_runs WHERE id=?').get(id);
  check(row, 'run_not_found', '未找到此提炼回合。');
  return { ...row, summary: JSON.parse(row.summary_json) };
}

function running(run) {
  check(run.status === 'running' && run.model === MODEL && KINDS.includes(run.kind),
    'run_closed', '本轮提炼已结束或模型与登记不符。');
}

function ids(value = []) {
  evidence(Array.isArray(value) && value.length <= 4096 && value.every(validId) && new Set(value).size === value.length);
  return value;
}

function normalizeTopic(input, kind, workspaceHash) {
  evidence(object(input));
  const { topicKey, allowedTargets, snapshot = {} } = input;
  const ws = input.workspaceHash ?? workspaceHash;
  scope(validWorkspace(ws) && (kind === 'review' && !workspaceHash || ws === workspaceHash));
  evidence(typeof topicKey === 'string' && topicKey.trim() === topicKey && topicKey.length > 0 &&
    topicKey.length <= 1024 && !/[\x00-\x1f\x7f]/u.test(topicKey) && redactCredentialText(topicKey) === topicKey);
  scope(Array.isArray(allowedTargets) && allowedTargets.every(k => INBOX_TARGET_KINDS.includes(k)));
  const safe = redactCredentialsDeep(snapshot);
  evidence(object(snapshot) && !safe.failed);
  const topic = {
    topicKey, workspaceHash: ws, allowedTargets, memoryIds: ids(input.memoryIds),
    signalIds: ids(input.signalIds), eventIds: ids(input.eventIds), snapshot: safe.value
  };
  evidence(kind === 'review' ? topic.memoryIds.length : topic.signalIds.length);
  return topic;
}

// 只比较影响判断或授权的内容。审阅位、命中次数等运行统计变化不应使同一份真实证据失效。
// 只在审批中回看自动健康日调。逐版比对前后快照，回退的是验签输入，不回写库、不回退当前审批条件。
function originalMemory(db, current, after) {
  const rows = db.prepare('SELECT id,actor,action,before_json,after_json,evidence_json,rolled_back_ms FROM memory_revisions WHERE memory_id=? AND ts>? ORDER BY id DESC LIMIT 65').all(current.id, after);
  if (!rows.length) return current;
  const replaced = () => { throw new ReportError('superseded', '关联记忆已有实质修订，原提案已被替代，请重新核验后再提炼。'); };
  if (rows.length > 64 || rows[0].id !== current.revision) replaced();
  let health = current.health;
  for (const row of rows) {
    if (row.actor !== 'auto' || row.action !== 'health_adjust' || row.rolled_back_ms != null ||
        JSON.parse(row.evidence_json)?.source !== 'memory_health') replaced();
    const before = JSON.parse(row.before_json), next = JSON.parse(row.after_json);
    if (!before || !next || before.id !== current.id || next.health !== health || before.health === next.health ||
        ['conflicted','outdated'].includes(next.health) || !isDeepStrictEqual({ ...before, health: next.health }, next)) replaced();
    health = before.health;
  }
  const revision = db.prepare('SELECT MAX(id) AS id FROM memory_revisions WHERE memory_id=? AND id<?').get(current.id, rows.at(-1).id).id;
  return { ...current, revision, health };
}

function liveEvidence(db, topic, kind, verification, approval = null) {
  const { workspaceHash, signalIds, memoryIds, eventIds } = topic;
  evidence(!verification.excludes(workspaceHash));
  const signals = db.prepare('SELECT id,uid,ts,workspace_hash,conversation_id,signal_type,target,fingerprint,payload_json ' +
    'FROM friction_signals WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id').all(JSON.stringify(signalIds));
  const events = db.prepare('SELECT * FROM memory_events WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id')
    .all(JSON.stringify(eventIds));
  const memories = db.prepare('SELECT id,scope,workspace_hash,source_type,title,guidance,content_hash,created_ms,tier,memory_type,health, ' +
    '(SELECT MAX(r.id) FROM memory_revisions r WHERE r.memory_id=project_memories.id) AS revision ' +
    "FROM project_memories WHERE status='active' AND id IN (SELECT value FROM json_each(?)) ORDER BY id")
    .all(JSON.stringify(memoryIds));
  evidence(signals.length === signalIds.length && events.length === eventIds.length && memories.length === memoryIds.length);
  const delta = approval ? { after: approval.after, ids: [] } : null;
  const basis = [signals, events, memories];
  // 全局回合也须核对每件原始证据。补登记不改变原件摘要，却会使旧许可失效。
  evidence(!basis.some(rows => rows.some(row => verification.excludes(row.workspace_hash, row.conversation_id))));
  if (kind === 'review' && topic.snapshot.evidenceDigest !== undefined) {
    evidence(reviewEvidenceDigestInTx(db, topic, verification, delta) === topic.snapshot.evidenceDigest);
    basis.push(topic.snapshot.evidenceDigest);
  }
  // 首先核对原摘要。即使当前又满足某一门槛，也不能忽略丢失或被篡改的历史证据。
  let healthOnly = false;
  if (approval && hash(basis) !== approval.digest) {
    basis[2] = memories.map(m => originalMemory(db, m, approval.after));
    healthOnly = basis[2].some((m,i) => m !== memories[i]);
  }
  if (kind === 'review' && topic.snapshot.revisionIds !== undefined) {
    const revisions = new Map(basis[2].map(m => [m.id, m.revision]));
    evidence(isDeepStrictEqual(topic.snapshot.revisionIds, memoryIds.map(id => revisions.get(id))));
  }
  for (const signal of signals) {
    scope(kind === 'global' || signal.workspace_hash === workspaceHash);
    evidence(deriveSignalCluster(signal).key === topic.topicKey);
  }
  for (const m of memories) {
    scope(m.scope === 'global' || workspaceHash && m.workspace_hash === workspaceHash &&
      ['project_private', 'project_shared'].includes(m.scope));
  }
  for (const event of events) {
    evidence(memoryIds.includes(event.memory_id));
    if (event.event_type === 'related') evidence(JSON.parse(event.detail_json)?.correction?.state !== 'review');
  }
  const sessions = [...new Set([...signals, ...events].map(row => row.conversation_id)
    .filter(s => s && redactCredentialText(s) === s))];
  const digest = hash(basis);
  if (approval) evidence(digest === approval.digest);
  if (delta?.ids.length && !supportsReviewDeltaInTx(db, topic, events, delta.ids, approval.targetKind, approval.draftPayload, approval.now, verification)) {
    throw new ReportError('counter_evidence', '原报告后出现纠正、反例或无法确认方向的新记录，请重新核验并发起复审。');
  }
  const signalCoverage = new Map();
  for (const s of signals) {
    const sWs = String(s.workspace_hash || '');
    const cid = String(s.conversation_id || '');
    const tsVal = Number(s.ts) || 0;
    if (!cid || redactCredentialText(cid) !== cid || tsVal <= 0) continue;
    let bySession = signalCoverage.get(sWs);
    if (!bySession) {
      bySession = new Map();
      signalCoverage.set(sWs, bySession);
    }
    const prevTs = bySession.get(cid) || 0;
    if (tsVal > prevTs) bySession.set(cid, tsVal);
  }
  return { digest, memories, events, sessions, healthOnly, additions: delta?.ids.length || 0,
    projects: new Set(signals.map(s => s.workspace_hash).filter(Boolean)), signalCoverage };
}

// 一份导出目录只能交给一个回合。库里仅保存相对名称和目录身份，不保存绝对个人路径。
function directory(opts, name) {
  try {
    const root = getEvolveRunsRoot(opts);
    const path = name ? join(root, name) : resolve(opts.runDir);
    const part = basename(path);
    if (relative(root, dirname(path)) || !/^[a-z0-9_-]{1,120}$/i.test(part) || unsafeMemoryPath(path)) throw new Error();
    const st = requirePlainPath(path, { directory: true });
    return { name: part, identity: hash([st.dev, st.ino, st.birthtimeMs]) };
  } catch {
    throw new ReportError('invalid_directory', '本轮目录不存在、包含链接或不属于提炼工作区。');
  }
}

function originalDecision(db, decisionId) {
  const row = validId(decisionId) && db?.prepare('SELECT * FROM evolve_decisions WHERE id=?').get(decisionId);
  check(row, 'decision_not_found', '未找到此主题的判断。');
  return { row, run: loadRun(db, row.run_id), record: JSON.parse(row.evidence_json) };
}

function reconsiderable(db, { row, run, record }, verification) {
  check(row.verdict === 'discarded' && !row.overturned_ms && run.status === 'completed' && run.kind !== 'reconsider',
    'not_discarded', '只能对原回合中尚未改判的剔除项发起定点提炼。');
  check(!db.prepare("SELECT 1 FROM evolve_runs WHERE kind='reconsider' AND status IN ('running','completed') " +
    "AND json_extract(summary_json,'$.decisionId')=?").get(row.id),
  'already_reconsidered', '该剔除项已发起过定点提炼，请查看对应回合。');
  evidence(!verification.excludes(run.workspace_hash, run.conversation_id) && record.topic && row.topic_key === record.topic.topicKey &&
    record.digest === liveEvidence(db, record.topic, run.kind, verification).digest);
}

export function startEvolutionRun(opts = {}) {
  const { kind, workspaceHash = '', model = MODEL, automatic = false, decisionId = null } = opts;
  return write(opts, db => {
    check(KINDS.includes(kind) && model === MODEL && typeof automatic === 'boolean', 'invalid_run', '提炼类型或模型不符合约定。');
    scope(validWorkspace(workspaceHash) && (kind !== 'semantic' || workspaceHash) && (kind !== 'global' || !workspaceHash));
    // agentapi 无法附带会话标签。跨进程在登记事务内按范围核对未完成回合，
    // 直连接口恢复后也不能重发。超时沿用调度器的未绑定 15 分钟、已绑定 24 小时。
    if (opts.projectId && kind !== 'reconsider') {
      const now = nowMs(opts);
      const active = db.prepare(`SELECT id FROM evolve_runs WHERE kind=? AND workspace_hash=? AND status='running'
        AND started_ms > CASE WHEN conversation_id='' THEN ? ELSE ? END
        AND (?=1 OR json_extract(summary_json,'$.agentApi')=1) ORDER BY id DESC LIMIT 1`)
        .get(kind, workspaceHash, now - 15 * 60_000, now - 86_400_000, opts.agentApi ? 1 : 0);
      if (active) return { ok: false, reason: 'active_run', runId: active.id };
    }
    const dir = directory(opts);
    check(!db.prepare("SELECT 1 FROM evolve_runs WHERE json_extract(summary_json,'$.directory.name')=?").get(dir.name),
      'directory_reused', '本轮目录已被使用，请重新导出。');
    const verification = readVerificationScope(db);
    evidence(!verification.excludes(workspaceHash));
    let sourceKind = kind;
    let topics;
    if (kind === 'reconsider') {
      scope(!automatic);
      const prev = originalDecision(db, decisionId);
      reconsiderable(db, prev, verification);
      sourceKind = prev.run.kind;
      const topic = prev.record.topic;
      scope(workspaceHash === topic.workspaceHash);
      if (opts.topics !== undefined) {
        scope(Array.isArray(opts.topics) && opts.topics.length === 1 &&
          isDeepStrictEqual(normalizeTopic(opts.topics[0], sourceKind, workspaceHash), topic));
      }
      topics = [topic];
    } else {
      scope(decisionId === null);
      evidence(Array.isArray(opts.topics) && opts.topics.length && opts.topics.length <= 1024);
      topics = opts.topics.map(t => normalizeTopic(t, kind, workspaceHash));
      evidence(new Set(topics.map(t => t.topicKey)).size === topics.length);
    }
    const grants = topics.map(topic => ({ topic, digest: liveEvidence(db, topic, sourceKind, verification).digest }));
    const summary = { directory: dir, automatic, sourceKind, decisionId, topicCount: grants.length, grants };
    if (opts.projectId) summary.projectId = opts.projectId;
    if (opts.agentApi) summary.agentApi = true;
    const json = JSON.stringify(summary);
    check(Buffer.byteLength(json) <= MAX_BYTES, 'too_large', '主题快照过大，请缩小本轮范围。');
    const result = db.prepare('INSERT INTO evolve_runs(started_ms,workspace_hash,kind,model,summary_json) VALUES(?,?,?,?,?)')
      .run(nowMs(opts), workspaceHash, kind, model, json);
    return { ok: true, runId: Number(result.lastInsertRowid) };
  });
}

export function validEvolutionConversationId(id) {
  return typeof id === 'string' && /^[a-z0-9_-]{1,128}$/i.test(id) && redactCredentialText(id) === id;
}

function writeStateWithRetry(key, updater, opts = {}) {
  const stateOpts = { dataDir: opts.dataDir, now: nowMs(opts) };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      if (updateStateKey(key, updater, stateOpts)) return true;
    } catch {
      // 状态文件锁短暂竞争时重试一次
    }
  }
  return false;
}

export function attachEvolutionRun(opts = {}) {
  const { runId, conversationId } = opts;
  let attached;
  const res = write(opts, db => {
    const run = loadRun(db, runId);
    running(run);
    check(validEvolutionConversationId(conversationId) && (!run.conversation_id || run.conversation_id === conversationId) &&
      !db.prepare('SELECT 1 FROM evolve_runs WHERE conversation_id=? AND id<>?').get(conversationId, runId),
    'invalid_conversation', '每轮提炼都必须绑定独立创建的强模型会话。');
    db.prepare('UPDATE evolve_runs SET conversation_id=? WHERE id=?').run(conversationId, runId);
    if (run.summary.projectId && run.summary.directory?.name && run.summary.directory?.identity) {
      attached = {
        active: true,
        closed: false,
        projectId: run.summary.projectId,
        conversationId,
        runId: run.id,
        dir: run.summary.directory
      };
    }
    return { ok: true, runId };
  });
  if (res?.ok && attached) {
    writeStateWithRetry(attached.conversationId + '::evolveAttached', () => attached, opts);
    writeStateWithRetry(
      attached.conversationId + '::evolveImportFailed',
      () => ({ active: false, cleared: true, runId: attached.runId }),
      opts
    );
  }
  return res;
}

export function failEvolutionRun(opts = {}) {
  let closedConv = null;
  const res = write(opts, db => {
    const run = loadRun(db, opts.runId);
    if (run.status !== 'failed') {
      running(run);
      const { grants, ...summary } = run.summary;
      summary.reason = redactCredentialText(String(opts.reason || 'launch_failed')).slice(0, 240);
      db.prepare("UPDATE evolve_runs SET status='failed', finished_ms=?, summary_json=? WHERE id=?")
        .run(nowMs(opts), JSON.stringify(summary), run.id);
    }
    if (run.conversation_id) {
      closedConv = { conversationId: run.conversation_id, runId: run.id };
    }
    return { ok: true, runId: run.id };
  });
  if (res?.ok && closedConv) {
    writeStateWithRetry(
      closedConv.conversationId + '::evolveAttached',
      () => ({ active: false, closed: true, status: 'failed', runId: closedConv.runId }),
      opts
    );
    writeStateWithRetry(
      closedConv.conversationId + '::evolveImportFailed',
      () => ({ active: false, cleared: true, runId: closedConv.runId }),
      opts
    );
  }
  return res;
}

function readResultFile(opts, dir) {
  try {
    const home = resolveTiangongHomeForData(opts);
    const expected = join(getEvolveRunsRoot(opts), dir.name, 'proposals.json');
    if (relative(expected, resolve(opts.file)) || !isDeepStrictEqual(directory(opts, dir.name), dir)) throw new Error();
    const record = readManagedRecord(home, expected, { maxBytes: MAX_BYTES, allowBom: false });
    if (!record.value) throw new Error();
    return record;
  } catch {
    throw new ReportError('invalid_file', '仅接受本轮目录的 proposals.json，请检查路径、链接、凭据及 UTF-8 无 BOM 编码。');
  }
}

function bindDecisions(db, run, input) {
  const { grants, sourceKind } = run.summary;
  const verification = readVerificationScope(db);
  evidence(!verification.excludes(run.workspace_hash, run.conversation_id));
  decision(only(input, ['runId', 'decisions', 'proposals']) && input.runId === run.id &&
    Array.isArray(input.decisions) && Array.isArray(input.proposals) && input.decisions.length === grants.length &&
    grants.length && input.proposals.length <= 1024);
  const unclaimed = new Map(grants.map(g => [g.topic.topicKey, g]));
  const owners = input.proposals.map(() => []);
  const rows = input.decisions.map(item => {
    decision(only(item, ['topicKey', 'verdict', 'reason', 'memoryId', 'proposalIndexes']));
    const { topicKey, verdict, reason, memoryId = null, proposalIndexes = [] } = item;
    const grant = unclaimed.get(topicKey);
    decision(grant && VERDICTS.includes(verdict) && typeof reason === 'string' && reason.trim() &&
      reason.length <= 2000 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\p{Cs}/u.test(reason));
    unclaimed.delete(topicKey);
    const { topic, digest } = grant;
    scope(memoryId === null || topic.memoryIds.includes(memoryId));
    decision(Array.isArray(proposalIndexes) && new Set(proposalIndexes).size === proposalIndexes.length &&
      proposalIndexes.every(i => Number.isSafeInteger(i) && i >= 0 && i < owners.length));
    if (verdict === 'discarded' || verdict === 'pending') decision(!memoryId && !proposalIndexes.length);
    if (verdict === 'accepted') decision(proposalIndexes.length);
    if (verdict === 'merged') decision(memoryId || proposalIndexes.length);
    const live = liveEvidence(db, topic, sourceKind, verification);
    evidence(live.digest === digest);
    const row = { topic, digest, live, verdict, reason: reason.trim(), memoryId, proposalIndexes };
    for (const i of proposalIndexes) owners[i].push(row);
    return row;
  });
  for (const refs of owners) {
    decision(refs.length && refs.filter(r => r.verdict === 'accepted').length <= 1 &&
      refs.some(r => r.verdict === 'accepted' || r.memoryId));
  }
  return { rows, owners };
}

const TARGET_SCOPES = new Map([
  ['memory_private', 'project_private'], ['memory_global', 'global'], ['memory_shared', 'project_shared']
]);

function checkTarget(db, kind, { targetKind, draftPayload: draft }, row, ctx) {
  const { topic, live } = row;
  const ws = topic.workspaceHash;
  scope(topic.allowedTargets.includes(targetKind) && !['memory_stack', 'stale_cleanup'].includes(targetKind));
  // 项目内的纠正只授权本项目。无项目来源的全局要求不属于从项目扩域。
  if (kind !== 'review' && (targetKind === 'memory_global' || targetKind === 'rule_patch' && draft.target === 'global')) {
    scope(kind === 'global' && live.projects.size !== 1);
  }
  if (kind === 'global') {
    scope(targetKind === 'memory_global' || targetKind === 'rule_patch' && draft.target === 'global');
  }
  if (!ws) scope(['memory_global', 'memory_update', 'tier_change', 'rule_patch'].includes(targetKind));
  if (targetKind === 'rule_patch') {
    scope(ws || !['project', 'project_suggestion'].includes(draft.target));
  }
  if (draft.memoryId) {
    const mem = live.memories.find(m => m.id === draft.memoryId);
    scope(mem && mem.source_type === 'native' && ['project_private', 'global'].includes(mem.scope));
    if (targetKind === 'memory_update' && draft.action === 'update') {
      const issue = reminderPatchIssue(readMemorySnapshotInTx(db, mem.id), draft.patch);
      if (issue) throw new ReportError('invalid_proposal', issue.message);
    }
    if (kind === 'review') {
      const primary = topic.snapshot?.memory?.id ?? topic.memoryIds[0];
      scope(mem.id === primary);
      if (targetKind === 'tier_change' && topic.snapshot?.promotion) {
        const expected = topic.snapshot.candidates?.find(item => item.targetKind === 'tier_change')?.draftPayload;
        scope(expected && expected.toTier === draft.toTier && expected.fromTier === draft.fromTier &&
          expected.guard?.mode === draft.guard?.mode &&
          isDeepStrictEqual([...expected.guard.patterns].sort(), [...draft.guard.patterns].sort()));
      }
      if (targetKind === 'memory_update') {
        const allowed = topic.snapshot?.operations;
        scope(!Array.isArray(allowed) || allowed.includes(draft.operation));
        const duplicate = draft.patch?.duplicateOf?.memoryId;
        if (duplicate) {
          scope(topic.snapshot.externalDuplicateIds?.includes(duplicate) &&
            live.memories.some(m => m.id === duplicate && m.source_type === 'external' && m.scope === mem.scope));
        }
        for (const mergeId of draft.mergeIds || []) {
          scope(topic.snapshot.merge?.some(m => m.id === mergeId) &&
            live.memories.some(m => m.id === mergeId && m.source_type === 'native' && m.scope === mem.scope));
        }
        if (draft.operation === 'expand_scope') {
          scope(mem.scope === 'project_private' && !Object.keys(draft.patch).length && ids(topic.snapshot?.expansion?.eventIds).length);
        }
        if (draft.operation === 'retire') {
          check(canRetireInTx(db, draft.memoryId, topic.snapshot, ctx),
            'insufficient_evidence', '无法确认原守卫持续覆盖全部命令，或已有新反例。保留原提醒，请重新复审。');
        }
      }
    } else scope(!draft.operation);
    if (targetKind === 'rule_patch') scope(draft.target === (mem.scope === 'global' ? 'global' : 'project'));
    if (targetKind === 'tier_change') {
      scope(mem.tier !== 'T4' && (!draft.fromTier || draft.fromTier === mem.tier) &&
        (draft.toTier !== 'T3' || mem.memory_type === 'lesson' && mem.health !== 'conflicted'));
    }
  }
  if (TARGET_SCOPES.has(targetKind)) {
    const targetScope = TARGET_SCOPES.get(targetKind);
    const workspaceHash = targetScope === 'global' ? '' : ws;
    scope(!findMemoryUniqueKeyOwnerInTx(db, { workspaceHash, scope: targetScope, title: draft.title }));
    // 有原件要取代时使用带版本校验的复审修订，新增提案不能顺带归档其他记忆。
    scope(!draft.supersedes?.length);
  }
}

function linkEvidence(run, refs) {
  const union = key => [...new Set(refs.flatMap(r => r.topic[key]))];
  const signalIds = union('signalIds');
  const eventIds = union('eventIds');
  return {
    source: 'evolve_report', runId: run.id, sourceKind: run.summary.sourceKind, topicKeys: refs.map(r => r.topic.topicKey),
    memoryIds: union('memoryIds'), signalIds, eventIds, count: signalIds.length + eventIds.length || 1,
    sessions: [...new Set(refs.flatMap(r => r.live.sessions))]
  };
}

function validateProposal(db, run, raw, refs, ctx, index) {
  const ws = refs[0].topic.workspaceHash;
  scope(only(raw, ['workspaceHash', 'targetKind', 'title', 'rationale', 'draftPayload', 'evidence']) &&
    INBOX_TARGET_KINDS.includes(raw.targetKind) &&
    (raw.workspaceHash === undefined || raw.workspaceHash === ws) && refs.every(r => r.topic.workspaceHash === ws) &&
    (raw.evidence === undefined || only(raw.evidence, [])));
  const review = run.summary.sourceKind === 'review';
  // 兼容字段只供旧库及非具名提案使用，强模型不能用 errorSignatures 绕过内部指纹保护。
  if (TARGET_SCOPES.has(raw.targetKind) && !only(raw.draftPayload, [
    'title', 'guidance', 'memoryType', 'category', 'why', 'howToApply', 'hosts', 'triggers', 'scopeReason',
    'scopeHint', 'description', 'supersedes'
  ])) {
    throw new ReportError('invalid_proposal', '请核对 proposals[' + index + '].draftPayload 中的字段。' + NEW_TRIGGER_GUIDE);
  }
  if (raw.draftPayload?.scopeHint !== undefined && (raw.targetKind !== 'memory_private' || raw.draftPayload.scopeHint !== 'global')) {
    throw new ReportError('invalid_proposal', 'proposals[' + index + '].draftPayload.scopeHint 仅允许在 memory_private 提案中设为 "global"。');
  }
  let normalized = review && raw.targetKind === 'memory_update' && raw.draftPayload?.operation === undefined
    ? { ...raw, draftPayload: { ...raw.draftPayload, operation: raw.draftPayload?.action === 'forget' ? 'retire' : 'rewrite' } }
    : raw;
  if (normalized.targetKind === 'rule_patch' && normalized.draftPayload?.target === 'plugin' && !normalized.draftPayload.pluginVersion) {
    normalized = {
      ...normalized,
      draftPayload: { ...normalized.draftPayload, pluginVersion: getCurrentPluginVersion(ctx?.pluginRoot) }
    };
  }
  const result = validateProposalInput(normalized);
  if (!result.ok) {
    // 只显示固定格式和数组位置，不回显未经验证的原文、命令、字段名或凭据。
    const at = 'proposals[' + index + ']';
    if (result.field) {
      const guide = result.field === 'patch.triggers' ? REVIEW_TRIGGER_GUIDE : NEW_TRIGGER_GUIDE;
      throw new ReportError('invalid_proposal', '请核对 ' + at + '.draftPayload.' + result.field + '。' +
        (result.broad ? '命令模式过宽，请限定程序及具体参数。' : '') + guide);
    }
    const patch = normalized.draftPayload?.patch;
    const triggerError = normalized.targetKind === 'memory_update' && object(patch) &&
      (Object.hasOwn(patch, 'triggers') || Object.hasOwn(patch, 'triggerKinds')) &&
      (!Array.isArray(patch.triggers) || result.reason?.includes('触发器'));
    throw new ReportError('invalid_proposal', triggerError
      ? '请核对 ' + at + '.draftPayload.patch.triggers。' + REVIEW_TRIGGER_GUIDE
      : at + ' 无效，请核对目标类型、草案字段和守卫校准要求。');
  }
  const proposal = result.value;
  const draft = proposal.draftPayload;
  if (review) scope(['memory_update', 'tier_change', 'rule_patch'].includes(proposal.targetKind) && validId(draft.memoryId));
  scope(!draft.memoryId || draft.memoryId === raw.draftPayload.memoryId);
  scope(raw.draftPayload.supersedes === undefined || isDeepStrictEqual(raw.draftPayload.supersedes, draft.supersedes));
  for (const ref of refs) checkTarget(db, run.summary.sourceKind, proposal, ref, ctx);
  const evidence = linkEvidence(run, refs);
  if (review && draft.operation === 'expand_scope') {
    scope(refs.length === 1);
    evidence.expansionEventIds = ids(refs[0].topic.snapshot.expansion.eventIds);
  }
  return { ...proposal, workspaceHash: ws, evidence };
}

/** 收件箱去重会合并多轮依据，proposal_id 只存首项。即使来源字段丢失，也不能把次提案当成手工申请。 */
export function checkProposalEvidenceInTx(db, proposalId, {
  dataDir, now = Date.now(), status = 'pending', requireReview = false
} = {}) {
  try {
    evidence(db?.isTransaction && validId(proposalId) && ['pending', 'approved'].includes(status));
    const item = db.prepare('SELECT * FROM evolution_inbox WHERE id=? AND status=?').get(proposalId, status);
    evidence(item);
    const verification = readVerificationScope(db);
    if (verificationEvidenceFilter(db, verification)(item)) {
      return { ok: false, reason: 'insufficient_evidence', error: '提案包含验收工作区的证据，不能批准。请驳回后重新提炼。' };
    }
    const proof = JSON.parse(item.evidence_json);
    const rows = db.prepare(`SELECT run_id,topic_key,proposal_id,verdict,overturned_ms,evidence_json
      FROM evolve_decisions WHERE proposal_id=? OR EXISTS (
        SELECT 1 FROM json_each(CASE WHEN json_valid(evidence_json) THEN evidence_json END,'$.proposalIds')
        WHERE value=?) ORDER BY id`).all(proposalId, proposalId);
    if (!rows.length && !requireReview && proof.source !== 'evolve_report') return { ok: true };
    const kind = proof.sourceKind;
    const draftPayload = JSON.parse(item.draft_payload_json);
    const targetKind = item.target_kind;
    evidence(rows.length && proof.source === 'evolve_report' && ['semantic', 'global', 'review'].includes(kind) &&
      (!requireReview || kind === 'review') && rows.at(-1).run_id === proof.runId);
    if (kind === 'semantic' && (targetKind === 'memory_global' || targetKind === 'rule_patch' && draftPayload.target === 'global')) {
      return { ok: false, reason: 'scope_mismatch', route: 'global', error: '项目提炼不能直接写入全局。请用全局提炼重新核验适用范围。' };
    }
    if (kind === 'review') {
      evidence(['memory_update', 'tier_change', 'rule_patch'].includes(targetKind) && validId(draftPayload.memoryId) &&
        (targetKind !== 'memory_update' || draftPayload.operation));
    }
    const runs = new Map();
    let revalidated = false;
    for (const row of rows) {
      const { topic, digest, proposalIds, approvals } = JSON.parse(row.evidence_json);
      evidence(['accepted', 'merged'].includes(row.verdict) && row.overturned_ms === null &&
        row.topic_key === topic.topicKey && topic.workspaceHash === item.workspace_hash &&
        ids(proposalIds).includes(proposalId) && proposalIds[0] === row.proposal_id);
      if (!runs.has(row.run_id)) {
        const run = loadRun(db, row.run_id);
        evidence(run.status === 'completed' && run.model === MODEL && run.summary.sourceKind === kind &&
          !verification.excludes(run.workspace_hash, run.conversation_id));
        runs.set(run.id, { run, refs: [] });
      }
      const run = runs.get(row.run_id).run;
      if (run.summary.approvalVersion) {
        evidence(approvals?.[proposalIds.indexOf(proposalId)] === proposalStamp(item));
        if (run.summary.projectId) evidence(run.summary.confirmedModel === MODEL && run.summary.generations > 0);
      }
      const approval = status === 'pending' && run.summary.approvalVersion === 1 && validId(run.finished_ms) && run.finished_ms <= now
        ? { after: run.finished_ms, targetKind, draftPayload, digest, now } : null;
      if (!approval && kind === 'review' && topic.snapshot?.revisionIds) {
        const version = topic.snapshot.revisionIds[topic.memoryIds.indexOf(draftPayload.memoryId)];
        if (validId(version) && db.prepare('SELECT 1 FROM memory_revisions WHERE memory_id=? AND id>? LIMIT 1')
          .get(draftPayload.memoryId, version)) {
          throw new ReportError('superseded', '关联记忆已有修订，旧版提案无法重建许可，请重新核验后再提炼。');
        }
      }
      const live = liveEvidence(db, topic, kind, verification, approval);
      evidence(live.digest === digest);
      revalidated ||= live.healthOnly || live.additions > 0;
      // 后来出现的失守可供下轮复审，不能补签本轮原本不具备升档条件的建议。
      if (kind === 'review' && (targetKind === 'tier_change' && draftPayload.guard || targetKind === 'rule_patch')) {
        const original = topic.snapshot.promotion;
        evidence(original?.eligible === true && validId(original.revisionId) && original.failedSessions >= 2 &&
          original.eventIds?.length >= 2 && original.eventIds.every(validId) &&
          (topic.snapshot.evidenceDigest || original.eventIds.every(id => topic.eventIds.includes(id))));
      }
      try {
        checkTarget(db, kind, { targetKind, draftPayload }, { topic, live }, { dataDir, now });
      } catch (err) {
        if (err instanceof ReportError) return { ...failure(err), error: err.message + '请重新核验原提案。' };
        throw err;
      }
      if (draftPayload.operation === 'expand_scope') {
        evidence(isDeepStrictEqual(topic.snapshot.expansion.eventIds, proof.expansionEventIds));
      }
      runs.get(row.run_id).refs.push({ topic, live });
    }
    // 按原入箱顺序重组索引。即使另一个主题或回合仍然有效，也不能忽略丢失的判断。
    const links = [...runs.values()].map(({ run, refs }) => linkEvidence(run, refs));
    evidence(proof.count === links.reduce((sum, link) => sum + link.count, 0));
    for (const key of ['topicKeys', 'memoryIds', 'signalIds', 'eventIds']) {
      let values = links[0][key];
      for (const link of links.slice(1)) {
        values = [...new Set([...values, ...link[key]])].slice(key === 'topicKeys' ? -50 : -4096);
      }
      evidence(isDeepStrictEqual(values, proof[key]));
    }
    return revalidated ? { ok: true, revalidated: true } : { ok: true };
  } catch (err) {
    if (err instanceof ReportError && ['superseded', 'counter_evidence'].includes(err.reason)) {
      return { ok: false, reason: 'insufficient_evidence', state: err.reason === 'superseded' ? 'superseded' : 'stale', error: err.message };
    }
    return { ok: false, reason: 'insufficient_evidence', error: '原提案的事件、改写修订或证据摘要已变化或缺失，请重新核验后再提案。' };
  }
}

export function checkReviewGrantInTx(db, proposalId, opts = {}) {
  return checkProposalEvidenceInTx(db, proposalId, { ...opts, requireReview: true });
}

export function checkProposalEvidence(opts) {
  return read(opts, db => checkProposalEvidenceInTx(db, opts.proposalId, opts));
}

// 文件导入后不再依赖可编辑的结果文件。每个判断独立绑定本次批准的内容、范围与理由。
function proposalStamp(item) {
  return hash([item.workspace_hash, item.target_kind, item.title, item.rationale, JSON.parse(item.draft_payload_json)]);
}

/**
 * 语义/全局提炼回合对 user_feedback:<category> 给出明确裁决（非 pending）后，
 * 在同一事务内按 Fail-Closed 口径安全清理同工作区同类别已被逐会话完全覆盖的 pending correction_fallback 兜底草稿：
 * - global 回合的 discarded 仅允许清理无工作区全局兜底（''），严禁删除项目级草稿；
 * - 任一兜底草稿若缺 conversationIds / lastAt <= 0 / 发生 conversationIdsTruncated 截断，或任一会话存在晚于本轮快照时间戳的新纠正，均保留不删。
 */
function cleanupCoveredCorrectionFallbacksInTx(db, topic, live, sourceKind, verdict) {
  if (!['semantic', 'global'].includes(sourceKind)) return 0;
  if (!['accepted', 'merged', 'discarded'].includes(verdict)) return 0;
  const key = String(topic?.topicKey || '');
  if (!key.startsWith('user_feedback:')) return 0;
  const category = key.slice('user_feedback:'.length).trim();
  if (!category) return 0;
  const coverage = live?.signalCoverage instanceof Map ? live.signalCoverage : null;
  if (!coverage || coverage.size === 0) return 0;

  let targetWorkspaces;
  if (sourceKind === 'semantic') {
    targetWorkspaces = [String(topic.workspaceHash || '')];
  } else if (verdict === 'discarded') {
    // 全局回合判“无跨项目共性”而 discarded 时，项目级兜底应留给项目级 semantic 回合，仅清理无工作区全局草稿
    targetWorkspaces = coverage.has('') ? [''] : [];
  } else {
    targetWorkspaces = [...coverage.keys()];
  }

  const selectFallback = db.prepare(`
    SELECT id, evidence_json FROM evolution_inbox
    WHERE status = 'pending'
      AND workspace_hash = ?
      AND dedupe_key = ?
      AND json_valid(evidence_json)
      AND json_extract(evidence_json, '$.source') = 'correction_fallback'
      AND NOT EXISTS (SELECT 1 FROM schema_meta WHERE key = 'inbox_file_intent:' || evolution_inbox.id)
  `);
  const deleteFallback = db.prepare("DELETE FROM evolution_inbox WHERE id = ? AND status = 'pending'");
  let removed = 0;

  for (const wsHash of targetWorkspaces) {
    const bySession = coverage.get(wsHash);
    if (!(bySession instanceof Map) || bySession.size === 0) continue;
    const dedupeKey = `correction:${wsHash || 'global'}:${category}`;
    const pendingRows = selectFallback.all(wsHash, dedupeKey);
    for (const pending of pendingRows) {
      let ev;
      try {
        ev = JSON.parse(pending.evidence_json);
      } catch {
        continue;
      }
      if (!ev || ev.source !== 'correction_fallback') continue;
      if (ev.conversationIdsTruncated === true) continue;
      const convIds = Array.isArray(ev.conversationIds) ? ev.conversationIds.filter(Boolean) : [];
      const lastAt = Number(ev.lastAt) || 0;
      if (convIds.length === 0 || lastAt <= 0) continue;
      if (!convIds.every(cid => bySession.has(cid))) continue;

      const sessionLastAt = ev.sessionLastAt && typeof ev.sessionLastAt === 'object' && !Array.isArray(ev.sessionLastAt)
        ? ev.sessionLastAt
        : null;
      let fullyCovered = false;
      if (sessionLastAt && convIds.every(cid => Number(sessionLastAt[cid]) > 0)) {
        fullyCovered = convIds.every(cid => Number(sessionLastAt[cid]) <= bySession.get(cid));
      } else {
        // 兼容历史不含 sessionLastAt 的旧草稿：用各涉及会话快照覆盖时间的最小值作为保守上界，防同会话夹层新纠正被误删
        let minCoveredTs = Infinity;
        for (const cid of convIds) {
          const ts = bySession.get(cid);
          if (ts < minCoveredTs) minCoveredTs = ts;
        }
        fullyCovered = Number.isFinite(minCoveredTs) && lastAt <= minCoveredTs;
      }
      if (fullyCovered) {
        removed += deleteFallback.run(pending.id).changes;
      }
    }
  }
  return removed;
}

function persistDecisions(db, run, rows, proposals, now) {
  const insert = db.prepare('INSERT INTO evolve_decisions ' +
    '(run_id,topic_key,verdict,reason,model,proposal_id,memory_id,evidence_json,created_ms) VALUES(?,?,?,?,?,?,?,?,?)');
  const { grants, ...summary } = run.summary;
  Object.assign(summary, { approvalVersion: 1, accepted: 0, merged: 0, discarded: 0, pending: 0,
    proposalCount: proposals.filter(Boolean).length });
  const item = db.prepare('SELECT * FROM evolution_inbox WHERE id=?');
  let cleanedFallbacks = 0;
  for (const row of rows) {
    const { topic, digest, proposalIndexes } = row;
    let { verdict, memoryId, reason } = row;
    const proposalIds = proposalIndexes.map(i => proposals[i]?.id).filter(validId);
    if (proposalIndexes.length && !proposalIds.length) {
      verdict = 'pending';
      memoryId = null;
      reason = '用户已驳回相同依据的提案，等待新增证据。';
    }
    const approvals = proposalIds.map(id => proposalStamp(item.get(id)));
    const record = { topic, digest, proposalIds, approvals, sessions: row.live.sessions };
    insert.run(run.id, topic.topicKey, verdict, reason, run.model, proposalIds[0] ?? null,
      memoryId, JSON.stringify(record), now);
    summary[verdict]++;
    if (verdict !== 'pending') {
      cleanedFallbacks += cleanupCoveredCorrectionFallbacksInTx(db, topic, row.live, run.summary.sourceKind, verdict);
    }
  }
  if (cleanedFallbacks > 0) summary.cleanedFallbacks = cleanedFallbacks;
  // 发起、未完成及维持原判都不计入改判。只有本次结论确实改变才更新原记录。
  if (run.kind === 'reconsider' && !summary.discarded && !summary.pending) {
    const changed = db.prepare("UPDATE evolve_decisions SET overturned_ms=? WHERE id=? AND topic_key=? " +
      "AND verdict='discarded' AND overturned_ms IS NULL").run(now, summary.decisionId, rows[0].topic.topicKey);
    scope(changed.changes === 1);
  }
  return summary;
}

// 换标题、理由或回合不产生新的证据；同时保留同一主题下不同操作的独立审批。
function alreadyRejected(db, proposal, refs) {
  const prior = db.prepare(`SELECT draft_payload_json, evidence_json FROM evolution_inbox
    WHERE target_kind=? AND workspace_hash=? AND status='rejected' AND json_valid(evidence_json)
      AND json_extract(evidence_json,'$.source')='evolve_report'`);
  const draft = proposal.draftPayload;
  const proof = proposal.evidence;
  const ids = refs.flatMap(r => r.live.events.filter(e => !['delivered','used'].includes(e.event_type)).map(e => e.id));
  for (const row of prior.iterate(proposal.targetKind, proposal.workspaceHash)) {
    const old = JSON.parse(row.draft_payload_json), evidence = JSON.parse(row.evidence_json);
    if (old.memoryId !== draft.memoryId || old.operation !== draft.operation || old.target !== draft.target ||
        old.toTier !== draft.toTier || evidence.sourceKind !== proof.sourceKind) continue;
    if (proof.topicKeys.every(k => evidence.topicKeys.includes(k)) && proof.signalIds.every(id => evidence.signalIds.includes(id)) &&
        ids.every(id => evidence.eventIds.includes(id)) &&
        (proof.expansionEventIds || []).every(id => evidence.expansionEventIds?.includes(id))) return true;
  }
  return false;
}

function submit(db, opts, run, record, generation) {
  const input = record.value;
  const resultHash = hash(input);
  scope(opts.workspaceHash === undefined || opts.workspaceHash === run.workspace_hash);
  if (run.status === 'completed') {
    check(run.summary.resultHash === resultHash, 'result_conflict', '本轮已完成，不可更改已提交的结果。');
    return { ok: true, runId: run.id, replayed: true, accepted: 0, deduplicated: run.summary.proposalCount, rejected: [] };
  }
  running(run);
  check(run.conversation_id, 'not_attached', '强模型会话尚未绑定，不能提交。');
  if (run.summary.projectId) {
    check(generation?.conversationId === run.conversation_id && generation.count > 0,
      'model_unverified', '实际生成模型暂不可核实或本轮存在换模，保留待判，不导入提案。');
    run.summary.confirmedModel = MODEL;
    run.summary.generations = generation.count;
  }
  const { rows, owners } = bindDecisions(db, run, input);
  const now = nowMs(opts);
  const proposals = input.proposals.map((raw, i) => validateProposal(db, run, raw, owners[i], {
    dataDir: opts.dataDir, now, pluginRoot: opts.pluginRoot
  }, i));
  for (const row of rows) {
    if (row.memoryId && row.proposalIndexes.length) {
      decision(row.proposalIndexes.some(index => {
        const draft = proposals[index].draftPayload;
        return draft.memoryId === row.memoryId || draft.supersedes?.includes(row.memoryId);
      }));
    }
  }
  const inserted = proposals.map((proposal, index) => {
    if (alreadyRejected(db, proposal, owners[index])) return null;
    // 同名新报告不能并入已经失效的许可。保留旧项与历史关联，另给本次已核验的草案分配去重键。
    const result = createInboxProposalInTx(db, proposal, { inboxSoftCap: opts.inboxSoftCap, now, pluginRoot: opts.pluginRoot,
      staleReport: id => !checkProposalEvidenceInTx(db, id, { dataDir: opts.dataDir, now }).ok });
    check(!result.rejected && validId(result.id), result.reason || 'insert_failed', '提案无法入库，本轮判断与提案已全部回滚。');
    return result;
  });
  const kept = inserted.filter(Boolean);
  decision(new Set(kept.map(r => r.id)).size === kept.length);
  const summary = persistDecisions(db, run, rows, inserted, now);
  summary.resultHash = resultHash;
  db.prepare("UPDATE evolve_runs SET status='completed', finished_ms=?, summary_json=? WHERE id=?")
    .run(now, JSON.stringify(summary), run.id);
  record.check();
  const deduplicated = kept.filter(r => r.deduplicated).length;
  return { ok: true, runId: run.id, accepted: kept.length - deduplicated, deduplicated, rejected: [],
    ...(summary.pending ? { pending: summary.pending } : {}) };
}

export function importEvolutionReport(opts = {}) {
  let failedContext = null;
  const recordImportFailure = (reason) => {
    if (!failedContext || reason === 'run_closed' || reason === 'run_not_found') return;
    const { conversationId, projectId, runId, dir } = failedContext;
    // 复查数据库最新状态，防止在并发 failEvolutionRun / 另路提交成功后将已终态回合的失败回执写回 active=true
    try {
      const latest = read(opts, db => loadRun(db, runId));
      if (!latest || latest.ok === false || latest.status !== 'running') return;
    } catch {
      return;
    }
    let fingerprint = failedContext.fingerprint || '';
    if (!fingerprint) {
      try {
        const home = resolveTiangongHomeForData(opts);
        const expected = join(getEvolveRunsRoot(opts), dir.name, 'proposals.json');
        // 仅当调用方传入的 --file 确实指向本轮受管 proposals.json 且目录身份未变时才计算失败原件指纹
        if (typeof opts.file === 'string' && opts.file && !relative(expected, resolve(opts.file)) &&
            isDeepStrictEqual(directory(opts, dir.name), dir)) {
          fingerprint = digestManagedFile(home, expected, { maxBytes: MAX_BYTES });
        }
      } catch {
        fingerprint = '';
      }
    }
    if (!fingerprint) return;
    const payload = {
      active: true,
      cleared: false,
      projectId,
      conversationId,
      runId,
      dir,
      fingerprint,
      reason: redactCredentialText(String(reason || 'report_unavailable')).slice(0, 120)
    };
    writeStateWithRetry(conversationId + '::evolveImportFailed', () => payload, opts);
  };
  try {
    const initial = read(opts, db => loadRun(db, opts.runId));
    if (initial?.ok === false) return initial;
    const dir = initial.summary.directory;
    if (initial.status === 'running' && initial.summary.projectId && validEvolutionConversationId(initial.conversation_id) &&
        dir?.name && dir?.identity) {
      failedContext = {
        conversationId: initial.conversation_id,
        projectId: initial.summary.projectId,
        runId: initial.id,
        dir,
        fingerprint: ''
      };
    }
    let generation;
    // 宿主读取放在写锁之外。独立会话内混用了其他档位、无法读取或损坏的记录都不能凭请求模型补齐。
    if (initial.status === 'running' && initial.summary.projectId && initial.conversation_id) {
      const rows = readConversationGenerations(initial.conversation_id, { appDataDir: opts.appDataDir });
      if (rows.length && rows.every((r, i) => r.normalizedModel === MODEL && (!i || r.idx === rows[i - 1].idx + 1))) {
        generation = { conversationId: initial.conversation_id, count: rows.length };
      }
    }
    const record = readResultFile(opts, dir);
    if (failedContext) {
      failedContext.fingerprint = record.fingerprint();
    }
    let receipt;
    let replayClose = null;
    const result = withExclusiveLock(() => write({ ...opts, skipIfLocked: false }, db => {
      const run = loadRun(db, opts.runId);
      if (run.status !== 'running') failedContext = null;
      scope(isDeepStrictEqual(run.summary.directory, dir));
      const submitted = submit(db, opts, run, record, generation);
      if (run.summary.projectId && !submitted.replayed) {
        receipt = { projectId: run.summary.projectId, conversationId: run.conversation_id,
          runId: run.id, dir, fingerprint: record.fingerprint() };
      } else if (run.summary.projectId && submitted.replayed && run.conversation_id) {
        replayClose = { conversationId: run.conversation_id, runId: run.id };
      }
      return submitted;
    }), opts);
    // 提交后只发摘要，并关闭进行中绑定与失败回执防止后续改写回退豁免。Hook 不接触演进数据库。
    if (result?.ok) {
      if (receipt) {
        writeStateWithRetry(receipt.conversationId + '::evolveSubmitted', () => receipt, opts);
        writeStateWithRetry(
          receipt.conversationId + '::evolveAttached',
          () => ({ active: false, closed: true, status: 'completed', runId: receipt.runId }),
          opts
        );
        writeStateWithRetry(
          receipt.conversationId + '::evolveImportFailed',
          () => ({ active: false, cleared: true, runId: receipt.runId }),
          opts
        );
      } else if (replayClose) {
        writeStateWithRetry(
          replayClose.conversationId + '::evolveAttached',
          () => ({ active: false, closed: true, status: 'completed', runId: replayClose.runId }),
          opts
        );
        writeStateWithRetry(
          replayClose.conversationId + '::evolveImportFailed',
          () => ({ active: false, cleared: true, runId: replayClose.runId }),
          opts
        );
      }
    } else if (result?.ok === false) {
      recordImportFailure(result.reason);
    }
    return result;
  } catch (err) {
    const out = failure(err);
    recordImportFailure(out.reason);
    return out;
  }
}

function reportView(row) {
  const { grants, directory, resultHash, projectId, ...summary } = row.summary || JSON.parse(row.summary_json);
  return {
    id: row.id, runId: row.id, kind: row.kind, workspaceHash: row.workspace_hash,
    model: row.model, conversationId: row.conversation_id, status: row.status,
    startedMs: row.started_ms, finishedMs: row.finished_ms, summary
  };
}

function decisionView(db, original, verification = readVerificationScope(db)) {
  const { row, run, record } = original;
  const { topic, proposalIds, sessions } = record;
  const proposals = db.prepare(`SELECT id, status, title FROM evolution_inbox
    WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id`).all(JSON.stringify(proposalIds || []));
  const retry = row.verdict === 'discarded' && run.kind !== 'reconsider' && db.prepare(`
    SELECT id, status FROM evolve_runs WHERE kind='reconsider' AND json_valid(summary_json)
      AND json_extract(summary_json, '$.decisionId')=? ORDER BY id DESC LIMIT 1
  `).get(row.id);
  let canReconsider = row.verdict === 'discarded' && !row.overturned_ms && run.kind !== 'reconsider';
  let reconsiderReason = '';
  if (canReconsider) {
    try {
      reconsiderable(db, original, verification);
    } catch (err) {
      canReconsider = false;
      reconsiderReason = failure(err).reason;
    }
  }
  return {
    id: row.id, runId: run.id, topicKey: row.topic_key, verdict: row.verdict, reason: row.reason,
    model: row.model, proposalId: row.proposal_id, proposalIds, memoryId: row.memory_id,
    proposals, reconsiderRunId: retry?.id ?? null, reconsiderStatus: retry?.status ?? null,
    createdMs: row.created_ms, overturnedMs: row.overturned_ms, canReconsider, reconsiderReason,
    evidence: { workspaceHash: topic.workspaceHash, memoryIds: topic.memoryIds, signalIds: topic.signalIds,
      eventIds: topic.eventIds, sessions }
  };
}

// 诊断包不读取整份证据、会话编号或工作区。历史 reason 可能是自由文本，只导出已知原因。
export function recentRunDiagnostics({ dataDir } = {}) {
  const reasons = ['launch_failed', 'create_failed', 'create_unconfirmed', 'attach_failed', 'protocol_unavailable',
    'preparation_timeout', 'report_timeout', 'session_killed', 'session_blocked', 'session_idle_timeout',
    'legacy_stale_run_recovered', 'low_quota', 'auto_paused', 'host_busy', 'evidence_changed'];
  const result = read({ dataDir }, db => db?.prepare(`
    SELECT id, kind, status, started_ms, conversation_id <> '' AS bound,
      json_extract(summary_json, '$.agentApi') AS agentApi,
      json_extract(summary_json, '$.automatic') AS automatic, json_extract(summary_json, '$.reason') AS reason
    FROM evolve_runs WHERE json_valid(summary_json) ORDER BY id DESC LIMIT 5
  `).all().map(row => ({
    runId: row.id, startedMs: validId(row.started_ms) ? row.started_ms : 0,
    automatic: Boolean(row.automatic), bound: Boolean(row.bound), agentApi: row.agentApi === 1,
    kind: KINDS.includes(row.kind) ? row.kind : 'unknown',
    status: ['running', 'failed', 'completed'].includes(row.status) ? row.status : 'unknown',
    reason: reasons.includes(row.reason) ? row.reason : row.reason ? 'other' : ''
  })) || []);
  return Array.isArray(result) ? result : [];
}

export function listEvolutionReports({ dataDir, workspaceHash, beforeId, limit = 30 } = {}) {
  return read({ dataDir }, db => {
    scope(workspaceHash === undefined || validWorkspace(workspaceHash));
    check(validId(limit) && limit <= 100 && (beforeId === undefined || validId(beforeId)),
      'invalid_page', '每页可查询 1 到 100 份提炼报告。');
    const reports = db?.prepare('SELECT * FROM evolve_runs WHERE id < ? AND (? IS NULL OR workspace_hash=?) ORDER BY id DESC LIMIT ?')
      .all(beforeId ?? Number.MAX_SAFE_INTEGER, workspaceHash ?? null, workspaceHash ?? null, limit).map(reportView) || [];
    return redactCredentialsDeep({ ok: true, reports }).value;
  });
}

export function getEvolutionReport(opts = {}) {
  return read(opts, db => {
    const run = loadRun(db, opts.runId);
    const verification = readVerificationScope(db);
    const decisions = db.prepare('SELECT * FROM evolve_decisions WHERE run_id=? ORDER BY id').all(run.id)
      .map(row => decisionView(db, { row, run, record: JSON.parse(row.evidence_json) }, verification));
    return redactCredentialsDeep({ ok: true, report: reportView(run), decisions }).value;
  });
}

export function getEvolutionDecision(opts = {}) {
  return read(opts, db => {
    const original = originalDecision(db, opts.decisionId);
    return redactCredentialsDeep({
      ok: true, report: reportView(original.run), decision: decisionView(db, original), topic: original.record.topic
    }).value;
  });
}
