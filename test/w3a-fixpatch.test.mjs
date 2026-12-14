/** 规则审批历史、发布中断与首次接入都用独立的文件和数据库。 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  createInboxProposal, getMemoryRevision, getProjectMemoryById, openEvolutionDb
} from '../src/core/evolution-store.mjs';
import { applyMemoryPatch, reconcileMemoryFiles, saveMemory } from '../src/core/memory-service.mjs';
import {
  getResidentRuleStatus, processPendingResidentRuleChange, requestResidentRuleChange
} from '../src/core/resident-rule-link.mjs';
import { GLOBAL_TEMPLATE, backupPath } from '../src/core/rule-patch-files.mjs';
import {
  applyPendingRulePatchNow, approveRulePatch, cancelPendingRulePatch, listRulePatches, previewRulePatch,
  processPendingRulePatches, undoRulePatch
} from '../src/core/rule-patch.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const warm = () => ({ cold: false, reason: 'warm' });
const text = '提交前先检查接口。';
function context(t) {
  const base = mkdtempSync(join(tmpdir(), 'tg-rule-recovery-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dirs = { dataDir: join(base, 'data'), appDataDir: join(base, 'app'),
    workspaceRoot: join(base, 'project'), configRoot: join(base, 'config') };
  for (const dir of Object.values(dirs)) mkdirSync(dir);
  return dirs;
}

function submit(ctx, target, body, memoryId) {
  const out = createInboxProposal({
    targetKind: 'rule_patch', title: body, workspaceHash: target === 'project' ? workspaceHash(ctx.workspaceRoot) : '',
    draftPayload: { target, text: body, ...(memoryId ? { memoryId } : {}) }
  }, ctx);
  assert.ok(out.id, out.reason);
  const opts = { ...ctx, proposalId: out.id, confirmProject: target === 'project' };
  const preview = previewRulePatch(opts);
  assert.equal(preview.ok, true, preview.reason);
  return { ...opts, approvalHash: preview.approvalHash };
}

function linked(ctx) {
  const mem = saveMemory({ workspaceRoot: ctx.workspaceRoot, type: 'feedback', title: '接口', body: text,
    why: '避免回归', howToApply: '提交前执行' }, ctx);
  assert.equal(mem.ok, true, mem.code);
  const opts = submit(ctx, 'project', text, mem.id);
  return { mem, opts, read: () => getProjectMemoryById(mem.id, ctx) };
}

function sql(ctx, statement) {
  const db = openEvolutionDb(ctx);
  try { db.exec(statement); } finally { db.close(); }
}

// 真实事务延迟外键仅在提交时失败，此前的文件操作已发生。
function failCommit(ctx, status) {
  sql(ctx, 'CREATE TABLE IF NOT EXISTS commit_probe(id INTEGER REFERENCES rule_patch_jobs(seq) DEFERRABLE INITIALLY DEFERRED);' +
    "CREATE TRIGGER fail_commit AFTER UPDATE OF status ON rule_patch_jobs WHEN NEW.status='" + status +
    "' BEGIN INSERT INTO commit_probe VALUES(-1); END;");
  return () => sql(ctx, 'DROP TRIGGER fail_commit');
}

function interruptApply(ctx) {
  const job = linked(ctx);
  const queued = approveRulePatch({ ...job.opts, cacheStateFn: warm });
  assert.equal(queued.status, 'queued');
  const clear = failCommit(ctx, 'applied');
  assert.equal(processPendingRulePatches(ctx).results[0].ok, false);
  clear();
  assert.equal(job.read().tier, 'T1');
  assert.equal(cancelPendingRulePatch(job.opts).reason, 'recovery_required');
  const bytes = readFileSync(queued.path);
  assert.ok(bytes.toString().includes(text));
  return { ...job, path: queued.path, bytes };
}

function edit(ctx, id) {
  const changed = applyMemoryPatch(id, { body: '另行检查接口。', tier: 'T2' }, { actor: 'panel' }, ctx);
  assert.equal(changed.ok, true, changed.code);
}

test('规则记录跨过百条仍可稳定翻页及按记忆查找，旧补丁、排队和撤销冲突都有入口', t => {
  const ctx = context(t);
  const { mem, opts } = linked(ctx);
  assert.equal(approveRulePatch(opts).status, 'applied');
  const second = submit(ctx, 'project', '检查调用方。');
  assert.equal(approveRulePatch(second).status, 'applied');
  assert.equal(undoRulePatch(opts).status, 'undo_conflict');
  const global = submit(ctx, 'global', '先查看文档。');
  assert.equal(approveRulePatch({ ...global, cacheStateFn: warm }).status, 'queued');
  for (let i = 0; i < 101; i++) assert.equal(approveRulePatch(submit(ctx, 'host', '只读建议 ' + i)).status, 'suggested');
  const first = listRulePatches(ctx);
  assert.equal(first.length, 100);
  assert.deepEqual(listRulePatches({ ...ctx, memoryId: mem.id }).map(p => p.proposalId), [opts.proposalId]);
  const cursor = first.at(-1).seq;
  assert.ok(cursor > 0);
  const page = { ...ctx, beforeSeq: cursor };
  const rest = listRulePatches(page);
  assert.deepEqual(rest.map(p => p.status), ['suggested', 'queued', 'applied', 'undo_conflict']);
  assert.equal(new Set([...first, ...rest].map(p => p.seq)).size, 104);
  assert.equal(listRulePatches({ ...ctx, proposalId: global.proposalId })[0].status, 'queued');
  assert.equal(cancelPendingRulePatch(global).status, 'cancelled');
  assert.equal(undoRulePatch(second).status, 'undone');
  assert.equal(undoRulePatch(opts).status, 'undone');
  assert.equal(listRulePatches(page).length, 4);
  assert.deepEqual(listRulePatches({ ...ctx, memoryId: -1 }), []);
  assert.deepEqual(listRulePatches({ ...ctx, beforeSeq: '7' }), []);
});

test('发布后提交失败且关联记忆已改，按两次缓存检查安全回退，保留用户档位和正文', t => {
  const ctx = context(t);
  const { mem, opts, read, path, bytes } = interruptApply(ctx);
  edit(ctx, mem.id);
  const current = readFileSync(mem.filePath);
  let n = 0;
  const [wait] = processPendingRulePatches({ ...ctx, cacheStateFn: () => ++n === 1 ? { cold: true } : warm() }).results;
  assert.equal(wait.status, 'rollback_queued');
  assert.equal(wait.reason, 'warm');
  assert.equal(n, 2);
  assert.deepEqual(readFileSync(path), bytes);
  assert.equal(cancelPendingRulePatch(opts).reason, 'recovery_required');
  assert.equal(applyPendingRulePatchNow({ ...opts, confirmProject: false }).reason, 'confirmation_required');
  const restored = applyPendingRulePatchNow({ ...opts, expectedStatus: 'rollback_queued' });
  assert.equal(restored.status, 'cancelled');
  assert.equal(restored.reason, 'rolled_back');
  assert.equal(restored.revisionId, 0);
  assert.equal(existsSync(path), false);
  assert.equal(read().tier, 'T2');
  assert.equal(read().guidance, '另行检查接口。');
  assert.deepEqual(readFileSync(mem.filePath), current);
  assert.equal(processPendingRulePatches(ctx).results.length, 0);
  assert.ok(submit(ctx, 'project', '重新预览。').approvalHash);
});

test('已发布文件发生手改时保留恢复入口，恢复批准版本后才执行补偿', t => {
  const ctx = context(t);
  const { mem, read, path, bytes } = interruptApply(ctx);
  edit(ctx, mem.id);
  writeFileSync(path, '独立手改');
  const [blocked] = processPendingRulePatches(ctx).results;
  assert.equal(blocked.reason, 'file_changed');
  assert.equal(blocked.queued, true);
  assert.equal(readFileSync(path, 'utf8'), '独立手改');
  writeFileSync(path, bytes);
  assert.equal(processPendingRulePatches(ctx).results[0].reason, 'rolled_back');
  assert.equal(read().tier, 'T2');
  assert.equal(existsSync(path), false);
});

test('回退最后一刻出现手改仍保留原件，不能用新补丁绕过回退队列', t => {
  const ctx = context(t);
  const other = submit(ctx, 'project', '核对接口说明。');
  const { mem, read, path, bytes } = interruptApply(ctx);
  edit(ctx, mem.id);
  let n = 0;
  const [blocked] = processPendingRulePatches({ ...ctx, cacheStateFn() {
    if (++n === 2) writeFileSync(path, '回退期间手改');
    return { cold: true };
  } }).results;
  assert.equal(blocked.status, 'rollback_queued');
  assert.equal(blocked.reason, 'file_changed');
  assert.equal(readFileSync(path, 'utf8'), '回退期间手改');
  writeFileSync(path, bytes);
  assert.equal(processPendingRulePatches({ ...ctx, cacheStateFn: warm }).results[0].status, 'rollback_queued');
  rmSync(path);
  assert.equal(approveRulePatch(other).reason, 'patch_pending');
  assert.equal(processPendingRulePatches(ctx).results[0].reason, 'rolled_back');
  assert.equal(read().tier, 'T2');
  assert.equal(existsSync(path), false);
});

test('回退追加补丁核对备份，回退发布后再次提交失败只补登记，保留上一份规则', t => {
  const ctx = context(t);
  const first = submit(ctx, 'project', '先检查文档。');
  const original = readFileSync(approveRulePatch(first).path);
  const { mem, opts, path, bytes } = interruptApply(ctx);
  edit(ctx, mem.id);
  const backup = backupPath({ beforeHash: true, proposalId: opts.proposalId }, opts.approvalHash, ctx);
  assert.deepEqual(readFileSync(backup), original);
  writeFileSync(backup, '手改备份');
  assert.equal(processPendingRulePatches(ctx).results[0].status, 'rollback_queued');
  assert.deepEqual(readFileSync(path), bytes);
  writeFileSync(backup, original);
  const clear = failCommit(ctx, 'cancelled');
  assert.equal(processPendingRulePatches(ctx).results[0].ok, false);
  assert.deepEqual(readFileSync(path), original);
  clear();
  const [done] = processPendingRulePatches({ ...ctx, cacheStateFn: warm }).results;
  assert.equal(done.status, 'cancelled');
  assert.equal(done.reason, 'rolled_back');
  assert.deepEqual(readFileSync(path), original);
  assert.equal(undoRulePatch(first).status, 'undone');
});

test('已确认发布但用户自行还原原件，恢复时不会再次写入或把记忆升档', t => {
  const ctx = context(t);
  const { path, read } = interruptApply(ctx);
  rmSync(path);
  assert.equal(processPendingRulePatches(ctx).results[0].status, 'cancelled');
  assert.equal(read().tier, 'T1');
  assert.equal(existsSync(path), false);
});

test('未发布即出现关联记忆冲突时停止写入，保留用户自己新建的文件', t => {
  const ctx = context(t);
  const { mem, opts, read } = linked(ctx);
  const queued = approveRulePatch({ ...opts, cacheStateFn: warm });
  edit(ctx, mem.id);
  writeFileSync(join(ctx.workspaceRoot, 'AGENTS.md'), '自己维护');
  assert.equal(processPendingRulePatches(ctx).results[0].status, 'conflict');
  assert.equal(existsSync(queued.path), false);
  assert.equal(read().tier, 'T2');
  assert.equal(readFileSync(join(ctx.workspaceRoot, 'AGENTS.md'), 'utf8'), '自己维护');
});

test('撤销已发布但提交失败，记忆原件有手改且已对账时不得强制降档，恢复后只补记', t => {
  const ctx = context(t);
  const { mem, opts, read } = linked(ctx);
  const applied = approveRulePatch(opts);
  const before = readFileSync(mem.filePath);
  const clear = failCommit(ctx, 'undone');
  assert.equal(undoRulePatch(opts).ok, false);
  clear();
  assert.equal(existsSync(applied.path), false);
  writeFileSync(mem.filePath, before.toString().replace(text, '新的接口约定。'));
  reconcileMemoryFiles(ctx);
  assert.equal(read().guidance, '新的接口约定。');
  const [blocked] = processPendingRulePatches(ctx).results;
  assert.equal(blocked.status, 'undo_queued');
  assert.equal(blocked.reason, 'memory_changed');
  assert.equal(read().tier, 'T4');
  assert.equal(getMemoryRevision(applied.revisionId, ctx).rolledBackMs, null);
  writeFileSync(mem.filePath, before);
  reconcileMemoryFiles(ctx);
  const [fixed] = processPendingRulePatches({ ...ctx, cacheStateFn: warm }).results;
  assert.equal(fixed.reason, 'recovered');
  assert.equal(read().tier, 'T1');
  assert.equal(existsSync(applied.path), false);
  assert.ok(getMemoryRevision(applied.revisionId, ctx).rolledBackMs);
});

test('正文未变的置顶与行尾格式调整不阻断撤销，保留用户设置和记忆原件', t => {
  const ctx = context(t);
  const { mem, opts, read } = linked(ctx);
  assert.equal(approveRulePatch(opts).status, 'applied');
  const later = { ...ctx, now: Date.now() + 2 * 86400000 };
  assert.ok(applyMemoryPatch(mem.id, { pinned: true }, { actor: 'panel' }, later).ok);
  const crlf = readFileSync(mem.filePath, 'utf8').replace(/\r?\n/g, '\r\n');
  writeFileSync(mem.filePath, crlf);
  reconcileMemoryFiles(later);
  assert.equal(undoRulePatch({ ...opts, now: later.now }).status, 'undone');
  assert.equal(read().tier, 'T1');
  assert.ok(read().pinned);
  assert.equal(readFileSync(mem.filePath, 'utf8'), crlf);
});

test('并发恢复同一任务，只登记一次回退，文件和档位均不重放', async t => {
  const ctx = context(t);
  const { mem, opts, read, path } = interruptApply(ctx);
  edit(ctx, mem.id);
  const module = new URL('../src/core/rule-patch.mjs', import.meta.url).href;
  // 新线程没有主线程的模块副作用：与真实 AG 进程一样先注册宿主事实提供者，再跑待处理补丁。
  const hostFactsModule = new URL('../src/core/host-facts-antigravity.mjs', import.meta.url).href;
  const code = [
    "import { parentPort, workerData } from 'node:worker_threads';",
    'await import(workerData.hostFactsModule);',
    'const api = await import(workerData.module);',
    'parentPort.postMessage(api.processPendingRulePatches(workerData.ctx));'
  ].join('\n');
  const recover = () => new Promise((resolve, reject) => {
    const w = new Worker(new URL('data:text/javascript,' + encodeURIComponent(code)), {
      workerData: { module, ctx, hostFactsModule }, execArgv: []
    });
    w.once('error', reject);
    w.once('message', resolve);
  });
  const results = await Promise.all([recover(), recover(), recover()]);
  assert.ok(results.some(item => item.results.some(p => p.reason === 'rolled_back')));
  const [latest] = listRulePatches(opts);
  assert.equal(latest.status, 'cancelled');
  assert.equal(latest.history.filter(event => event.reason === 'rolled_back').length, 1);
  assert.equal(latest.history.filter(event => event.status === 'applied').length, 0);
  assert.equal(read().tier, 'T2');
  assert.equal(existsSync(path), false);
});

for (const queued of [false, true]) {
  test('首次全局补丁' + (queued ? '和接入都因热缓存排队，先处理补丁' : '已生效后再接入') + '，撤销保留模板和宿主引用', t => {
    const ctx = context(t);
    const opts = submit(ctx, 'global', text);
    const approved = approveRulePatch(queued ? { ...opts, cacheStateFn: warm } : opts);
    if (queued) {
      assert.equal(approved.status, 'queued');
      assert.ok(requestResidentRuleChange('connect', { ...ctx, cacheStateFn: warm }).queued);
      assert.equal(processPendingRulePatches(ctx).results[0].status, 'applied');
      assert.ok(processPendingResidentRuleChange(ctx).ok);
    } else {
      assert.equal(approved.status, 'applied');
      assert.ok(requestResidentRuleChange('connect', { ...ctx, mode: 'now' }).ok);
    }
    const host = join(ctx.configRoot, 'AGENTS.md');
    const original = readFileSync(host);
    const clear = failCommit(ctx, 'undone');
    assert.equal(undoRulePatch(opts).ok, false);
    clear();
    const status = getResidentRuleStatus(ctx);
    assert.equal(status.connected, true);
    assert.equal(status.globalExists, true);
    assert.equal(readFileSync(approved.path, 'utf8'), GLOBAL_TEMPLATE);
    assert.equal(processPendingRulePatches(ctx).results[0].status, 'undone');
    assert.deepEqual(readFileSync(host), original);
    assert.equal(readFileSync(approved.path, 'utf8'), GLOBAL_TEMPLATE);
  });
}

test('全局补丁仍排队时另行立即接入，不沿用已失效的创建差异覆盖模板', t => {
  const ctx = context(t);
  const opts = submit(ctx, 'global', text);
  const queued = approveRulePatch({ ...opts, cacheStateFn: warm });
  assert.ok(requestResidentRuleChange('connect', { ...ctx, mode: 'now' }).ok);
  assert.equal(processPendingRulePatches(ctx).results[0].reason, 'file_changed');
  assert.equal(readFileSync(queued.path, 'utf8'), GLOBAL_TEMPLATE);
  const fresh = submit(ctx, 'global', text);
  assert.notEqual(fresh.approvalHash, opts.approvalHash);
  assert.equal(approveRulePatch(fresh).status, 'applied');
  assert.equal(undoRulePatch(fresh).status, 'undone');
  assert.equal(readFileSync(queued.path, 'utf8'), GLOBAL_TEMPLATE);
});
