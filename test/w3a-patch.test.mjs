/** 只在独立临时目录内验证真实收件箱、审批、维护、文件与记忆修订。 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  createInboxProposal, decideInboxProposal, getMemoryRevision, getProjectMemoryById, listInboxProposals,
  openEvolutionDb, recordMemoryHits
} from '../src/core/evolution-store.mjs';
import { rollbackMemoryRevision, saveMemory } from '../src/core/memory-service.mjs';
import { getTiangongRulesPath, requestResidentRuleChange } from '../src/core/resident-rule-link.mjs';
import {
  applyPendingRulePatchNow, approveRulePatch, cancelPendingRulePatch, listRulePatches, previewRulePatch,
  processPendingRulePatches, undoRulePatch, validateRulePatchDraft
} from '../src/core/rule-patch.mjs';
import { resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

const warm = () => ({ cold: false, reason: 'warm' });
const text = '修改接口后运行契约测试。';
function env(t) {
  const base = mkdtempSync(join(tmpdir(), 'tg-rule-patch-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dirs = { dataDir: join(base, 'data'), appDataDir: join(base, 'app'), workspaceRoot: join(base, 'work'),
    pluginRoot: join(base, 'plugin'), configRoot: join(base, 'config') };
  for (const dir of Object.values(dirs)) mkdirSync(dir);
  return dirs;
}
function submit(opts, target, extra = {}) {
  const created = createInboxProposal({
    workspaceHash: target.startsWith('project') ? workspaceHash(opts.workspaceRoot) : '',
    targetKind: 'rule_patch', title: target + ' 规则' + (extra.text || ''), draftPayload: { target, text, ...extra }
  }, opts);
  assert.ok(created.id, created.reason);
  return { ...opts, proposalId: created.id };
}
function preview(opts) {
  const value = previewRulePatch(opts);
  assert.equal(value.ok, true, value.reason);
  return value;
}
function approve(opts, extra = {}) {
  return approveRulePatch({ ...opts, approvalHash: preview(opts).approvalHash, ...extra });
}
function getStatus(opts) {
  const [row] = listRulePatches(opts);
  assert.ok(row);
  return row.status;
}
function setFile(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
function sql(opts, statement) {
  const db = openEvolutionDb(opts);
  try { db.exec(statement); } finally { db.close(); }
}
function memory(opts) {
  const saved = saveMemory({
    title: '接口测试', body: text, type: 'feedback', why: '避免回归', howToApply: '修改后执行',
    workspaceRoot: opts.workspaceRoot
  }, opts);
  assert.equal(saved.ok, true, saved.code);
  return saved;
}

// 独立线程无共享模块缓存，仍使用同一组明确传入的隔离目录。
function separateCall(action, opts) {
  const module = new URL('../src/core/rule-patch.mjs', import.meta.url).href;
  const code = [
    "import { parentPort, workerData } from 'node:worker_threads';",
    'const api = await import(workerData.module);',
    'parentPort.postMessage(api[workerData.action](workerData.opts));'
  ].join('\n');
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(code)), {
      workerData: { action, opts, module }, execArgv: []
    });
    worker.once('error', reject);
    worker.once('message', resolve);
  });
}

test('W1 接入模板的真实差异、无 BOM、备份与按原字节撤销，保留宿主引用', t => {
  const ctx = env(t);
  assert.equal(requestResidentRuleChange('connect', { ...ctx, mode: 'now' }).ok, true);
  const path = getTiangongRulesPath(ctx);
  const host = join(ctx.configRoot, 'AGENTS.md');
  const ref = readFileSync(host);
  const original = readFileSync(path);
  const one = submit(ctx, 'global');
  const diff = preview(one);
  assert.equal(diff.path, path);
  assert.match(diff.diff, /^--- a\/rules\/global\.md/);
  assert.ok(diff.diff.includes(' <!-- 由天工维护'));
  assert.ok(diff.diff.includes('+- ' + text));
  assert.equal(approveRulePatch(one).ok, false);
  assert.equal(approve(one).status, 'applied');
  assert.deepEqual(readFileSync(path), Buffer.concat([original, Buffer.from('- ' + text + '\n')]));
  assert.equal(approveRulePatch({ ...one, approvalHash: diff.approvalHash }).ok, false);
  const backups = join(resolveTiangongHomeForData(ctx), 'backups', 'rule-patches');
  const backup = join(backups, readdirSync(backups)[0]);
  assert.deepEqual(readFileSync(backup), original);
  const two = submit(ctx, 'global', { text: '改完再次检查兼容性。' });
  assert.equal(approve(two).status, 'applied');
  assert.equal(undoRulePatch(one).status, 'undo_conflict');
  assert.equal(undoRulePatch(two).status, 'undone');
  assert.equal(undoRulePatch(one).status, 'undone');
  assert.equal(undoRulePatch(one).ok, false);
  assert.deepEqual(readFileSync(path), original);
  assert.deepEqual(readFileSync(host), ref);
});

test('真实摘要库阻止活动会话和未过期缓存，跨线程重启消费，排队撤销可以取消', async t => {
  const ctx = env(t);
  const opts = submit(ctx, 'global');
  const path = getTiangongRulesPath(ctx);
  const db = new DatabaseSync(join(ctx.appDataDir, 'conversation_summaries.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT,last_modified_time INTEGER,killed INTEGER,status TEXT,not_fully_idle INTEGER)');
  const now = Date.now();
  db.prepare("INSERT INTO conversation_summaries VALUES ('test',?,0,'CASCADE_RUN_STATUS_RUNNING',1)").run(now - 90 * 60000);
  const result = approve(opts);
  assert.equal(result.status, 'queued');
  assert.equal(result.reason, 'running');
  db.exec("UPDATE conversation_summaries SET status='idle',not_fully_idle=0");
  db.close();
  const settings = { modules: { quotaGuard: { cacheProtection: { coldStartIdleMinutes: 120 } } } };
  const retry = processPendingRulePatches({ ...ctx, immediate: true, settings });
  assert.equal(retry.results[0].reason, 'warm');
  assert.equal(existsSync(path), false);
  const resumed = await separateCall('processPendingRulePatches', ctx);
  assert.equal(resumed.results[0].status, 'applied');
  assert.ok(readFileSync(path, 'utf8').startsWith('# 天工常驻规则\n'));
  assert.equal(undoRulePatch({ ...opts, settings }).status, 'undo_queued');
  assert.equal(cancelPendingRulePatch(opts).status, 'applied');
  assert.equal(undoRulePatch({ ...opts, settings }).status, 'undo_queued');
  assert.equal(applyPendingRulePatchNow({ ...opts, settings }).status, 'undone');
  assert.equal(existsSync(path), false);
  assert.ok(listRulePatches(opts)[0].history.some(e => e.immediate === 1 && e.status === 'undone'));
});

test('项目受管片段须二次确认。写入和撤销最后一刻转热时原件、档位和修订一起保留', t => {
  const ctx = env(t);
  const mem = memory(ctx);
  const opts = submit(ctx, 'project', { memoryId: mem.id });
  const manual = join(ctx.workspaceRoot, 'AGENTS.md');
  setFile(manual, '手写内容');
  const p = preview(opts);
  assert.equal(p.requiresProjectConfirmation, true);
  assert.equal(p.fromTier, 'T1');
  assert.equal(p.toTier, 'T4');
  assert.equal(p.path, join(ctx.workspaceRoot, '.agents', 'rules', 'tiangong.md'));
  assert.equal(approve(opts).reason, 'confirmation_required');
  const armed = { ...opts, confirmProject: true };
  function turningWarm() {
    let n = 0;
    return () => ++n === 1 ? { cold: true } : warm();
  }
  assert.equal(approve(armed, { cacheStateFn: turningWarm() }).status, 'queued');
  assert.equal(existsSync(p.path), false);
  assert.equal(getProjectMemoryById(mem.id, ctx).tier, 'T1');
  assert.equal(applyPendingRulePatchNow(opts).reason, 'confirmation_required');
  const [done] = processPendingRulePatches(ctx).results;
  assert.equal(done.status, 'applied');
  assert.equal(done.indexPending, false);
  assert.equal(getProjectMemoryById(mem.id, ctx).tier, 'T4');
  const revision = getMemoryRevision(done.revisionId, ctx);
  assert.equal(revision.action, 'rule_patch');
  assert.equal(revision.evidence.proposalId, opts.proposalId);
  assert.equal(rollbackMemoryRevision(done.revisionId, ctx).code, 'RULE_PATCH');
  assert.ok(readFileSync(p.path, 'utf8').startsWith('---\ntrigger: always_on\n'));
  assert.equal(undoRulePatch(opts).reason, 'confirmation_required');
  recordMemoryHits([mem.id], ctx);
  assert.equal(undoRulePatch({ ...armed, cacheStateFn: turningWarm() }).status, 'undo_queued');
  assert.equal(getProjectMemoryById(mem.id, ctx).tier, 'T4');
  assert.equal(getMemoryRevision(done.revisionId, ctx).rolledBackMs, null);
  const [undone] = processPendingRulePatches(ctx).results;
  assert.equal(undone.status, 'undone');
  assert.equal(getProjectMemoryById(mem.id, ctx).tier, 'T1');
  assert.equal(getProjectMemoryById(mem.id, ctx).hitCount, 1);
  assert.ok(getMemoryRevision(done.revisionId, ctx).rolledBackMs > 0);
  assert.equal(getMemoryRevision(undone.undoRevisionId, ctx).action, 'rule_patch_undo');
  assert.equal(rollbackMemoryRevision(undone.undoRevisionId, ctx).code, 'RULE_PATCH');
  assert.equal(existsSync(p.path), false);
  assert.equal(readFileSync(manual, 'utf8'), '手写内容');
  assert.equal(existsSync(join(ctx.workspaceRoot, '.git')), false);
});

test('手写规则只读，既有原文、无末行换行、真实行号在差异中可见；插件导出结构化版本待办不依赖 rules/AGENTS.md', t => {
  const ctx = env(t);
  const content = '第一行\n第二行\n第三行\n原有规则';
  for (const [target, path] of [
    ['project_suggestion', join(ctx.workspaceRoot, '.agents', 'AGENTS.md')],
    ['host', join(ctx.configRoot, 'AGENTS.md')]
  ]) {
    setFile(path, content);
    const opts = submit(ctx, target);
    const p = preview(opts);
    assert.equal(p.path, path);
    assert.match(p.diff, /@@ -1,4 \+1,5 @@/);
    assert.ok(p.diff.includes('-原有规则\n\\ No newline at end of file\n+原有规则\n+- ' + text));
    const res = approve(opts, { cacheStateFn: warm });
    assert.equal(res.status, 'suggested');
    assert.equal(res.outputPath, '');
    assert.equal(undoRulePatch(opts).ok, false);
    assert.equal(readFileSync(path, 'utf8'), content);
  }

  // 插件待办脱离 rules/AGENTS.md 假 diff，记录发现版本并在升级后提示核实
  setFile(join(ctx.pluginRoot, 'plugin.json'), JSON.stringify({ name: 'tiangong', version: '1.6.0' }));
  const pluginOpts = submit(ctx, 'plugin', { pluginVersion: '1.4.0' });
  const p = preview(pluginOpts);
  assert.equal(p.path, p.outputPath);
  assert.match(p.diff, /# 天工插件开发待办/);
  assert.match(p.diff, /发现时插件版本：v1\.4\.0/);
  assert.equal(p.diff.includes('@@ -'), false, '插件待办不得生成针对 rules/AGENTS.md 的假 unified diff');
  assert.equal(p.pluginVersion, '1.4.0');
  assert.equal(p.currentPluginVersion, '1.6.0');
  assert.equal(p.versionOutdated, true);
  assert.match(p.pluginUpgradeNotice, /1\.4\.0.*1\.6\.0/);
  const res = approve(pluginOpts, { cacheStateFn: warm });
  assert.equal(res.status, 'exported');
  assert.equal(readFileSync(res.outputPath, 'utf8'), p.diff);
  assert.equal(undoRulePatch(pluginOpts).status, 'undone');
  assert.equal(existsSync(res.outputPath), false);
});

test('预览哈希绑定收件箱行和原件，拒绝改目标、改草案、串项目、用旧差异批准及驳回后重放', t => {
  const ctx = env(t);
  const first = submit(ctx, 'project');
  const hash = preview(first).approvalHash;
  assert.equal(previewRulePatch({ ...first, workspaceRoot: dirname(ctx.workspaceRoot) }).ok, false);
  assert.equal(approveRulePatch({ ...first, approvalHash: '0'.repeat(64), confirmProject: true }).ok, false);
  const other = submit(ctx, 'global');
  assert.equal(approveRulePatch({ ...other, approvalHash: hash }).reason, 'preview_changed');
  sql(ctx, "UPDATE evolution_inbox SET title='其他标题'");
  assert.equal(approveRulePatch({ ...first, approvalHash: hash, confirmProject: true }).reason, 'preview_changed');
  assert.equal(listInboxProposals({ ...ctx, status: 'pending' }).length, 2);
  const next = preview(first);
  decideInboxProposal(first.proposalId, 'rejected', ctx);
  assert.equal(approveRulePatch({ ...first, approvalHash: next.approvalHash, confirmProject: true }).ok, false);
  assert.equal(existsSync(next.path), false);
  const suggestion = submit(ctx, 'project_suggestion');
  const p = preview(suggestion);
  setFile(p.path, '刚刚改过');
  assert.equal(approveRulePatch({ ...suggestion, approvalHash: p.approvalHash }).reason, 'preview_changed');
  assert.equal(listRulePatches(ctx).length, 0);
});

test('字段、个人路径、敏感内容、引用和异常编码在预览前拒绝，原件及凭据不进入输出', t => {
  const ctx = env(t);
  const secret = 'ghp_' + 'X7ju3n'.repeat(6);
  for (const entry of [
    { target: 'project', text, path: '../memo.md' }, { target: 'global', text, immediate: true },
    { target: 'project_suggestion', text, memoryId: 1 }, { target: 'rules/global.md', text },
    ...['\uFEFF正文', 'x\u0000y', 'abc\u202Edef', '@[外部](../其他.md)', 'C:/Users/demo/notes.md',
      '/home/demo/files.md', secret, 'x'.repeat(8193), ''].map(value => ({ target: 'global', text: value }))
  ]) {
    const result = validateRulePatchDraft(entry);
    assert.equal(result.ok, false);
    assert.ok(!JSON.stringify(result).includes(secret));
  }
  const opts = submit(ctx, 'global');
  const path = getTiangongRulesPath(ctx);
  for (const bytes of [Buffer.from([0xe0, 0xa4]), Buffer.from('\uFEFF# 标题'), Buffer.from('正文', 'utf16le'),
    Buffer.from('# 天工常驻规则\n手写'), Buffer.from(secret), Buffer.alloc(1024 * 1024 + 1, 97)]) {
    setFile(path, bytes);
    const result = previewRulePatch(opts);
    assert.equal(result.ok, false);
    assert.ok(!JSON.stringify(result).includes(secret));
    assert.deepEqual(readFileSync(path), bytes);
  }
});

test('链接祖先、硬链接、手写同名文件拒绝接管。批准后换成链接也不越界', t => {
  const ctx = env(t);
  const outside = join(ctx.pluginRoot, 'rules');
  const other = join(outside, 'tiangong.md');
  setFile(other, '保留');
  const p = submit(ctx, 'project');
  const dest = preview(p);
  setFile(dest.path, '其他人的文件');
  assert.equal(previewRulePatch(p).reason, 'unmanaged_file');
  rmSync(dest.path);
  linkSync(other, dest.path);
  assert.equal(previewRulePatch(p).reason, 'unsafe_path');
  rmSync(dest.path);
  assert.equal(approve(p, { confirmProject: true, cacheStateFn: warm }).status, 'queued');
  rmSync(dirname(dest.path), { recursive: true });
  symlinkSync(outside, dirname(dest.path), 'junction');
  assert.equal(processPendingRulePatches(ctx).results[0].status, 'conflict');
  assert.equal(readFileSync(other, 'utf8'), '保留');
  assert.equal(previewRulePatch(p).ok, false);
});

test('撤销时保留手改，文件被并发替换或备份损坏不覆盖，修复后可重试', t => {
  const ctx = env(t);
  assert.equal(requestResidentRuleChange('connect', { ...ctx, mode: 'now' }).ok, true);
  const opts = submit(ctx, 'global');
  const res = approve(opts);
  const original = readFileSync(res.path);
  setFile(res.path, '手改内容');
  assert.equal(undoRulePatch(opts).status, 'undo_conflict');
  assert.equal(readFileSync(res.path, 'utf8'), '手改内容');
  setFile(res.path, original);
  const backups = join(resolveTiangongHomeForData(ctx), 'backups', 'rule-patches');
  const backup = join(backups, readdirSync(backups)[0]);
  const bytes = readFileSync(backup);
  setFile(backup, '备份已变');
  assert.equal(undoRulePatch(opts).status, 'undo_conflict');
  assert.deepEqual(readFileSync(res.path), original);
  setFile(backup, bytes);
  let call = 0;
  const race = undoRulePatch({ ...opts, cacheStateFn() {
    if (++call === 2) setFile(res.path, '最后一刻修改');
    return { cold: true };
  } });
  assert.equal(race.status, 'undo_conflict');
  assert.equal(readFileSync(res.path, 'utf8'), '最后一刻修改');
  setFile(res.path, original);
  assert.equal(undoRulePatch(opts).status, 'undone');
  assert.deepEqual(readFileSync(res.path), bytes);
});

test('并发批准相同和相异提案只允许一次发布，取消后重启不再执行', async t => {
  const ctx = env(t);
  const a = submit(ctx, 'global');
  const b = submit(ctx, 'global', { text: '改完检查文档。' });
  const jobs = [a, b, a].map(opts => ({ ...opts, approvalHash: preview(opts).approvalHash }));
  const results = await Promise.all(jobs.map(opts => separateCall('approveRulePatch', opts)));
  assert.equal(results.filter(entry => entry.ok).length, 1);
  const path = getTiangongRulesPath(ctx);
  assert.equal((readFileSync(path, 'utf8').match(/^- /gm) || []).length, 1);
  assert.equal(listRulePatches(ctx).length, 1);
  const later = submit(ctx, 'global', { text: '稍后检查性能。' });
  assert.equal(approve(later, { cacheStateFn: warm }).status, 'queued');
  assert.equal(cancelPendingRulePatch(later).status, 'cancelled');
  assert.equal((await separateCall('processPendingRulePatches', ctx)).results.length, 0);
  assert.ok(!readFileSync(path, 'utf8').includes('稍后'));
});

test('排队期间记忆发生变化不升档，外部或已处于硬档的记忆禁止重复接管', t => {
  const ctx = env(t);
  const mem = memory(ctx);
  const opts = submit(ctx, 'project', { memoryId: mem.id });
  const path = preview(opts).path;
  const other = submit(ctx, 'global', { memoryId: mem.id });
  assert.equal(previewRulePatch(other).reason, 'memory_changed');
  for (const clause of ["tier='T3'", "tier='T4'", "tier='T1',source_type='external'"]) {
    sql(ctx, 'UPDATE project_memories SET ' + clause);
    assert.equal(previewRulePatch(opts).reason, 'memory_changed');
  }
  sql(ctx, "UPDATE project_memories SET source_type='native'");
  assert.equal(approve(opts, { cacheStateFn: warm, confirmProject: true }).status, 'queued');
  setFile(mem.filePath, '手工改过');
  assert.equal(processPendingRulePatches(ctx).results[0].status, 'conflict');
  assert.equal(existsSync(path), false);
  assert.equal(getProjectMemoryById(mem.id, ctx).tier, 'T1');
});

test('最后一次检查转热并明确中止后，不把用户另存的同内容文件当作中断恢复件', t => {
  const ctx = env(t);
  const opts = submit(ctx, 'global');
  let n = 0;
  const waiting = approve(opts, { cacheStateFn: () => ++n === 1 ? { cold: true } : warm() });
  assert.equal(waiting.status, 'queued');
  assert.equal(existsSync(waiting.path), false);
  const manual = waiting.diff.split('\n').slice(3, -1).map(line => line.slice(1)).join('\n') + '\n';
  setFile(waiting.path, manual);
  const [result] = processPendingRulePatches(ctx).results;
  assert.equal(result.status, 'conflict');
  assert.equal(undoRulePatch(opts).ok, false);
  assert.equal(readFileSync(waiting.path, 'utf8'), manual);
});

test('宿主库损坏默认等待，同一文件不接受第二个排队任务，立即操作只授权这一次', t => {
  const ctx = env(t);
  setFile(join(ctx.appDataDir, 'conversation_summaries.db'), '无效摘要库');
  const opts = submit(ctx, 'global');
  const waiting = approve(opts);
  assert.equal(waiting.status, 'queued');
  assert.ok(['running', 'read_failed'].includes(waiting.reason));
  const later = submit(ctx, 'global', { text: '补充检查构建输出。' });
  assert.equal(approve(later).reason, 'patch_pending');
  assert.equal(existsSync(waiting.path), false);
  assert.equal(applyPendingRulePatchNow(opts).status, 'applied');
  assert.equal(undoRulePatch(opts).status, 'undo_queued');
  assert.equal(processPendingRulePatches({ ...ctx, immediate: true }).results[0].status, 'undo_queued');
  assert.ok(readFileSync(waiting.path, 'utf8').includes(text));
  assert.equal(applyPendingRulePatchNow(opts).status, 'undone');
});

test('备份目录若被替换为联接，不创建外部文件，不修改现有规则', t => {
  const ctx = env(t);
  assert.equal(requestResidentRuleChange('connect', { ...ctx, mode: 'now' }).ok, true);
  const opts = submit(ctx, 'global');
  const p = preview(opts);
  const original = readFileSync(p.path);
  const outside = join(ctx.pluginRoot, 'external');
  mkdirSync(outside);
  const backups = join(resolveTiangongHomeForData(ctx), 'backups', 'rule-patches');
  mkdirSync(dirname(backups), { recursive: true });
  symlinkSync(outside, backups, 'junction');
  const response = approve(opts);
  assert.equal(response.ok, false);
  assert.equal(response.status, 'conflict');
  assert.deepEqual(readFileSync(p.path), original);
  assert.deepEqual(readdirSync(outside), []);
});

test('文件已发布但数据库提交失败，重启核对落盘结果后只补记一次，撤销同样可恢复', async t => {
  const ctx = env(t);
  const mem = memory(ctx);
  const opts = submit(ctx, 'project', { memoryId: mem.id });
  const queued = approve(opts, { cacheStateFn: warm, confirmProject: true });
  assert.equal(queued.status, 'queued');
  // 延迟外键在 COMMIT 时才触发，确实走完文件系统路径而数据库事务回滚。
  sql(ctx, "CREATE TABLE fault_probe(id INTEGER REFERENCES rule_patch_jobs(seq) DEFERRABLE INITIALLY DEFERRED);" +
    "CREATE TRIGGER stop_commit AFTER UPDATE OF status ON rule_patch_jobs WHEN NEW.status IN ('applied','undone') " +
    "BEGIN INSERT INTO fault_probe VALUES(-1); END;");
  let [failed] = processPendingRulePatches(ctx).results;
  assert.equal(failed.ok, false);
  assert.equal(getStatus(opts), 'queued');
  assert.equal(getProjectMemoryById(mem.id, ctx).tier, 'T1');
  const actual = readFileSync(queued.path);
  assert.equal(cancelPendingRulePatch(opts).reason, 'recovery_required');
  const [resumed] = (await separateCall('processPendingRulePatches', ctx)).results;
  assert.equal(resumed.ok, false);
  assert.deepEqual(readFileSync(queued.path), actual);
  sql(ctx, 'DROP TRIGGER stop_commit');
  const [fixed] = (await separateCall('processPendingRulePatches', ctx)).results;
  assert.equal(fixed.status, 'applied');
  assert.equal(fixed.reason, 'recovered');
  assert.equal(getProjectMemoryById(mem.id, ctx).tier, 'T4');
  assert.deepEqual(readFileSync(queued.path), actual);
  sql(ctx, "CREATE TRIGGER stop_undo AFTER UPDATE OF status ON rule_patch_jobs WHEN NEW.status='undone' " +
    "BEGIN INSERT INTO fault_probe VALUES(-1); END;");
  failed = undoRulePatch({ ...opts, confirmProject: true });
  assert.equal(failed.ok, false);
  assert.equal(getStatus(opts), 'undo_queued');
  assert.equal(existsSync(queued.path), false);
  assert.equal(getProjectMemoryById(mem.id, ctx).tier, 'T4');
  assert.equal(getMemoryRevision(fixed.revisionId, ctx).rolledBackMs, null);
  sql(ctx, 'DROP TRIGGER stop_undo');
  const [undone] = (await separateCall('processPendingRulePatches', ctx)).results;
  assert.equal(undone.status, 'undone');
  assert.equal(undone.reason, 'recovered');
  assert.equal(getProjectMemoryById(mem.id, ctx).tier, 'T1');
  assert.equal(processPendingRulePatches(ctx).results.length, 0);
});
