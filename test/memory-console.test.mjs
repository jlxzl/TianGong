/**
 * 天工（TianGong）记忆台与迁移视图后端 RPC 单元测试（经 cdp-bridge 转发，真实库与临时目录）
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createCdpBridge } from '../src/sidecar/cdp-bridge.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';
import {
  applyExternalImportOps,
  consumeMemoryFeedbackSignals, createInboxProposal, insertFrictionSignals, listMemoryRevisions, listProjectMemories, recordWorkspaceMeta,
  recordMemoryEvents, updateMemoryStatus, upsertProjectMemory, updateMemoryContent
} from '../src/core/evolution-store.mjs';
import { reconcileMemoryFiles, saveMemory, updateMemory } from '../src/core/memory-service.mjs';
import { syncRepoSharedMemories } from '../src/core/repo-memory-sync.mjs';
import { runMemoryHealthAdjustment } from '../src/core/memory-health.mjs';
import { runMemoryAttribution } from '../src/core/memory-attribution.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { setMigrationSection, setRepoMigrationStatus } from '../src/core/migration-status.mjs';
import { resolveTiangongHomeForData, updateTiangongConfig } from '../src/core/tiangong-home.mjs';
import { normalizeWorkspaceRoot, workspaceHash } from '../src/core/workspace-key.mjs';

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

async function withBridge(fn) {
  const base = makeTempDir('tg-console-rpc-');
  const dataDir = join(base, 'plugin-data');
  mkdirSync(dataDir, { recursive: true });
  const ws = join(base, 'ws-console');
  mkdirSync(join(ws, '.tiangong'), { recursive: true });
  const wsNorm = normalizeWorkspaceRoot(ws, { collapseWorktree: true, requireExists: true });
  const wsHash = workspaceHash(wsNorm);
  recordWorkspaceMeta(wsHash, { workspaceRoot: wsNorm, dataDir });
  const supervisor = createServerSupervisor({ dataDir });
  saveSettings({ modules: { devServers: { autoEnableCdp: false } } }, { dataDir });
  const bridge = createCdpBridge({
    dataDir,
    appDataDir: join(base, 'antigravity'),
    claudeConfigDir: join(base, 'no-claude'),
    supervisor,
    portFile: join(base, 'missing-port')
  });
  try {
    await fn({ base, dataDir, ws, wsNorm, wsHash, bridge });
  } finally {
    await bridge.stop();
    await supervisor.stopAll();
  }
}

test('记忆台：非 UTF-8 的待处理提示，放弃手改以当前版本与备份为准', async () => {
  await withBridge(async ({ dataDir, ws, bridge }) => {
    const saved = saveMemory({ type: 'project', title: '同步测试', body: '原正文', why: '防止误写', howToApply: '测试时', workspaceRoot: ws }, { dataDir });
    const raw = Buffer.from('2320b2e2cad40a0ab2e2cad4', 'hex');
    writeFileSync(saved.filePath, raw);
    reconcileMemoryFiles({ dataDir });
    const issues = async () => (await bridge.dispatchRpc('evolution.getConsoleState', {})).fileIssues;
    const [item] = await issues();
    assert.equal(item.memoryId, saved.id);
    assert.deepEqual(readFileSync(item.backupPath), raw);
    const params = { id: saved.id, hash: item.hash };
    const discard = (confirm) => bridge.dispatchRpc('evolution.discardMemoryFileEdit', { ...params, confirm });
    assert.equal((await discard(false)).requiresConfirmation, true);
    writeFileSync(saved.filePath, Buffer.concat([raw, Buffer.from('!')]));
    await assert.rejects(() => discard(true), (e) => e.code === 'CONFLICT');
    writeFileSync(saved.filePath, raw);
    writeFileSync(item.backupPath, '副本被改动');
    await assert.rejects(() => discard(true), (e) => e.code === 'CONFLICT');
    assert.deepEqual(readFileSync(saved.filePath), raw);
    writeFileSync(item.backupPath, raw);
    assert.equal((await discard(true)).ok, true);
    assert.ok(readFileSync(saved.filePath, 'utf8').includes('原正文'));
    assert.deepEqual(readFileSync(item.backupPath), raw);
    assert.deepEqual(await issues(), []);
    writeFileSync(saved.filePath, raw);
    await bridge.dispatchRpc('evolution.resyncMemoryFiles', {});
    assert.equal((await issues()).length, 1);
    writeFileSync(saved.filePath, '---\nname: 已改为 UTF-8\n---\n\n恢复同步');
    await bridge.dispatchRpc('evolution.resyncMemoryFiles', {});
    assert.deepEqual(await issues(), []);
    assert.equal(listProjectMemories({ dataDir, ids: [saved.id] })[0].guidance, '恢复同步');
  });
});

test('记忆台：面板新增遇到同名记忆的非 UTF-8 手改，保留库和磁盘两份内容', async () => {
  await withBridge(async ({ dataDir, ws, bridge }) => {
    const saved = saveMemory({ type: 'project', title: '面板同名', body: '原正文', why: '防止误写', howToApply: '测试时', workspaceRoot: ws }, { dataDir });
    const raw = Buffer.from('2320b2e2cad40a0ab2e2cad4', 'hex');
    writeFileSync(saved.filePath, raw);
    await assert.rejects(() => bridge.dispatchRpc('evolution.upsertMemory', {
      scope: 'project_private', title: '面板同名', guidance: '面板新增', workspaceRoot: ws
    }), (e) => e.code === 'ENCODING_BLOCKED');
    assert.equal(listProjectMemories({ dataDir, ids: [saved.id] })[0].guidance, '原正文');
    assert.deepEqual(readFileSync(saved.filePath), raw);
  });
});

test('记忆台：最近记下与撤销、详情（文件、修订、事件）、编辑写文件并记修订、置顶与软档位、删除后撤销恢复', async () => {
  await withBridge(async ({ dataDir, ws, wsHash, bridge }) => {
    const saved = saveMemory({ type: 'feedback', title: '先回答再动手', body: '用户提问时先回答。', why: '用户多次纠正', howToApply: '用户最后一条消息是提问时', workspaceRoot: ws }, { dataDir, actor: 'model', source: 'memory_save' });
    assert.equal(saved.ok, true);
    const state = await bridge.dispatchRpc('evolution.getConsoleState', { workspaceHash: wsHash });
    assert.equal(state.instantMemoryEnabled, true);
    assert.equal(state.recentSaved[0].memoryId, saved.id);
    assert.equal(state.recentSaved[0].action, 'create');
    assert.deepEqual(state.externalHints, [], '没有 Claude 目录时不提示');

    const detail = await bridge.dispatchRpc('evolution.getMemoryDetail', { id: saved.id });
    assert.equal(detail.file.exists, true);
    assert.equal(detail.file.body, '用户提问时先回答。');
    assert.equal(detail.revisions[0].action, 'create');
    assert.ok(detail.events.some((e) => e.eventType === 'created'));
    assert.equal(detail.memory.workspaceRoot !== undefined, true);

    const edited = await bridge.dispatchRpc('evolution.editMemory', { id: saved.id, body: '用户提问时先回答，再动手。' });
    assert.equal(edited.ok, true);
    assert.ok(readFileSync(edited.revisionId ? listProjectMemories({ dataDir, ids: [saved.id] })[0].filePath : '', 'utf8').includes('再动手'));

    await bridge.dispatchRpc('evolution.setMemoryPinned', { id: saved.id, pinned: true });
    await bridge.dispatchRpc('evolution.setMemoryTier', { id: saved.id, tier: 'T2' });
    const after = listProjectMemories({ dataDir, ids: [saved.id] })[0];
    assert.equal(after.pinned, true);
    assert.equal(after.tier, 'T2');
    await assert.rejects(() => bridge.dispatchRpc('evolution.setMemoryTier', { id: saved.id, tier: 'T3' }), (e) => e.code === 'INVALID_TIER');

    // 撤销编辑：恢复编辑前正文
    const editRev = (await bridge.dispatchRpc('evolution.getMemoryDetail', { id: saved.id })).revisions.find((r) => r.reason === '面板编辑');
    await bridge.dispatchRpc('evolution.rollbackRevision', { revisionId: editRev.id, memoryId: saved.id });
    assert.equal(listProjectMemories({ dataDir, ids: [saved.id] })[0].guidance, '用户提问时先回答。');

    // 删除后撤销恢复
    await bridge.dispatchRpc('evolution.deleteMemory', { id: saved.id });
    assert.equal(listProjectMemories({ dataDir, ids: [saved.id] }).length, 0);
    const recent = await bridge.dispatchRpc('evolution.getConsoleState', {});
    assert.equal(recent.recentSaved[0].memoryExists, false);
    const { listMemoryRevisions } = await import('../src/core/evolution-store.mjs');
    const forgetRev = listMemoryRevisions(saved.id, { dataDir }).find((r) => r.action === 'forget');
    await bridge.dispatchRpc('evolution.rollbackRevision', { revisionId: forgetRev.id });
    assert.equal(listProjectMemories({ dataDir, ids: [saved.id] }).length, 1);
  });
});

test('最近变化按实际使用筛选，已确认的提炼会话取全文仍可查账但不抬高结果', async () => {
  await withBridge(async ({ base, dataDir, bridge }) => {
    const now = Date.now();
    const appDataDir = join(base, 'antigravity');
    mkdirSync(appDataDir, { recursive: true });
    const home = resolveTiangongHomeForData(dataDir);
    assert.ok(updateTiangongConfig({ evolve: { projectId: 'internal' } }, home).ok);
    const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
    const ids = [];
    try {
      db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, project_id TEXT, workspace_uris TEXT)');
      for (const kind of ['internal', 'ordinary']) {
        const conversationId = 'read-' + kind;
        db.prepare("INSERT INTO conversation_summaries VALUES (?, '', ?, '')").run(conversationId, kind);
        const { id } = upsertProjectMemory({ title: '旧的说明 ' + kind, guidance: '先检查文件', scope: 'global' },
          { dataDir, now: now - 5000 });
        ids.push(id);
        assert.equal(recordMemoryEvents([{ memoryId: id, eventType: 'delivered', channel: 'memory_get', conversationId }],
          { dataDir, now: now - 500 }).inserted, 1);
      }
    } finally { db.close(); }
    assert.equal(insertFrictionSignals([{
      uid: 'internal-hit', conversationId: 'read-internal', signalType: 'memory_delivery',
      ts: now - 400, payload: { ids: [ids[0]], channel: 'context_reminder' }
    }], { dataDir, now }).inserted, 1);
    assert.equal(consumeMemoryFeedbackSignals({ dataDir, now }).hitUpdates, 1);
    assert.equal(runMemoryAttribution({ dataDir, appDataDir, now }).ok, true);
    const recent = await bridge.dispatchRpc('evolution.listMemories', { changedSinceMs: now - 1000 });
    assert.deepEqual(recent.items.map(m => m.id), [ids[1]]);
    const detail = await bridge.dispatchRpc('evolution.getMemoryDetail', { id: ids[0] });
    assert.equal(detail.events.filter(e => e.channel === 'memory_get').length, 1);
    assert.equal(detail.events.find(e => e.channel === 'memory_get').evolveExcluded, true);
  });
});

test('记忆台最近变化包含健康调整，不篡改正文更新时间', async () => {
  await withBridge(async ({ dataDir, wsHash, bridge }) => {
    const now = Date.now();
    const created = now - 31 * 86_400_000;
    const { id } = upsertProjectMemory({
      workspaceHash: wsHash, scope: 'project_private', title: '校验运行参数', guidance: '检查端口'
    }, { dataDir, now: created });
    const list = query => bridge.dispatchRpc('evolution.listMemories', { changedSinceMs: now - 1000, query });
    assert.equal((await list('')).total, 0);
    const result = runMemoryHealthAdjustment({ dataDir, now });
    assert.equal(result.adjustments[0].memoryId, id);
    for (const query of ['', '运行参数']) {
      const matches = await list(query);
      assert.equal(matches.total, 1);
      assert.equal(matches.items[0].id, id);
      assert.equal(matches.items[0].updatedMs, created);
    }
  });
});

test('记忆台：仓库共享经验编辑需确认并写回仓库文件；关键词检索跨工作区走全文索引；修订提案附当前内容', async () => {
  await withBridge(async ({ dataDir, ws, wsHash, bridge }) => {
    writeFileSync(join(ws, '.tiangong', 'memory.json'), JSON.stringify({ version: 1, entries: [{ title: '共享经验甲', guidance: '写库前检查独占锁。', category: 'lesson' }] }));
    const up = upsertProjectMemory({ scope: 'project_shared', workspaceHash: wsHash, sourceType: 'native', category: 'lesson', title: '共享经验甲', guidance: '写库前检查独占锁。' }, { dataDir });
    await syncRepoSharedMemories(ws, { dataDir });
    const viewed = (await bridge.dispatchRpc('evolution.getMemoryDetail', { id: up.id })).memory;
    assert.ok(viewed.sharedVersion);
    const need = await bridge.dispatchRpc('evolution.editMemory', { id: up.id, body: '写库前检查 CLI 独占锁。' });
    assert.equal(need.requiresConfirmation, true);
    assert.equal(need.targetPath, '.tiangong/memory.json');
    const done = await bridge.dispatchRpc('evolution.editMemory', {
      id: up.id, body: '写库前检查 CLI 独占锁。', confirmSharedWrite: true, sharedVersion: viewed.sharedVersion
    });
    assert.equal(done.ok, true);
    assert.ok(readFileSync(join(ws, '.tiangong', 'memory.json'), 'utf8').includes('CLI 独占锁'));

    // 关键词检索：不选工作区也能检索到项目记忆
    saveMemory({ type: 'lesson', title: '模拟器串口超时', body: '串口读超时设为 3 秒。', workspaceRoot: ws }, { dataDir });
    const found = await bridge.dispatchRpc('evolution.listMemories', { query: '串口读超时' });
    assert.ok(found.items.some((m) => m.title === '模拟器串口超时'));
    const typed = await bridge.dispatchRpc('evolution.listMemories', { memoryType: 'lesson', sourceType: 'native' });
    assert.ok(typed.items.every((m) => m.memoryType === 'lesson'));

    // 全局记忆修订提案：收件箱附目标记忆当前内容
    const g = upsertProjectMemory({ scope: 'global', workspaceHash: '', sourceType: 'native', memoryType: 'user', category: 'user', title: '全程中文', guidance: '用中文沟通。' }, { dataDir });
    const prop = updateMemory({ id: g.id, reason: '补充', body: '全程用中文沟通与汇报。' }, { dataDir, actor: 'model' });
    assert.equal(prop.governance, 'inbox');
    const inbox = await bridge.dispatchRpc('evolution.listInbox', { status: 'pending' });
    const item = inbox.items.find((i) => i.id === prop.proposalId);
    assert.equal(item.memoryBefore.body, '用中文沟通。');
    assert.equal(item.draftPayload.patch.body, '全程用中文沟通与汇报。');
  });
});

test('最近自动调整：迁移升档与补触发器的修订可查看与撤销', async () => {
  await withBridge(async ({ dataDir, ws, wsHash, bridge }) => {
    const saved = saveMemory({ type: 'lesson', title: '内联脚本引号', body: 'PowerShell 内联脚本注意引号。', workspaceRoot: ws }, { dataDir });
    const res = updateMemoryContent(saved.id, { tier: 'T2' }, { dataDir, action: 'migrate', actor: 'migration', reason: '产品迁移：进入情境提醒档' });
    assert.equal(res.ok, true);
    const state = await bridge.dispatchRpc('evolution.getConsoleState', { workspaceHash: wsHash });
    const auto = state.recentAuto.find((r) => r.memoryId === saved.id);
    assert.ok(auto);
    await bridge.dispatchRpc('evolution.rollbackRevision', { revisionId: auto.revisionId, memoryId: saved.id });
    assert.equal(listProjectMemories({ dataDir, ids: [saved.id] })[0].tier, 'T1');
    const state2 = await bridge.dispatchRpc('evolution.getConsoleState', { workspaceHash: wsHash });
    assert.ok(state2.recentAuto.find((r) => r.revisionId === auto.revisionId).rolledBackMs > 0);
  });
});

test('迁移与导入、审查清单 RPC：迁移状态含数据归位与仓库迁移、确认已读；审查清单按小节解析', async () => {
  await withBridge(async ({ dataDir, ws, wsNorm, wsHash, bridge }) => {
    const home = resolveTiangongHomeForData(dataDir);
    setMigrationSection('product', { status: 'done', at: 1, memories: { convertedToFiles: 2 } }, home);
    setMigrationSection('relocation', { status: 'done', at: 2, evolutionDb: { state: 'moved' } }, home);
    setRepoMigrationStatus(wsHash, { workspaceRoot: wsNorm, at: 3, moved: [{ from: '.claude/tiangong.json', to: '.tiangong/policy.json' }], needsCommit: true }, home);
    const st = await bridge.dispatchRpc('migration.getStatus', {});
    assert.equal(st.product.status, 'done');
    assert.equal(st.relocation.evolutionDb.state, 'moved');
    assert.equal(st.repos[0].workspaceHash, wsHash);
    assert.equal(st.repos[0].workspaceName, 'ws-console');
    await bridge.dispatchRpc('migration.acknowledgeRepo', { workspaceHash: wsHash });
    assert.ok((await bridge.dispatchRpc('migration.getStatus', {})).repos[0].acknowledgedAt > 0);

    const none = await bridge.dispatchRpc('review.getChecklist', { workspaceRoot: ws });
    assert.equal(none.exists, false);
    assert.equal(none.rel, '.tiangong/review-checklist.md');
    writeFileSync(join(ws, '.tiangong', 'review-checklist.md'), '# 清单\n\n## 并发与锁\n\n- **写库前检查独占锁**\n- 重试要有上限\n\n## 界面\n\n- 弹窗关闭后归还焦点\n');
    const cl = await bridge.dispatchRpc('review.getChecklist', { workspaceRoot: ws });
    assert.equal(cl.exists, true);
    assert.equal(cl.itemCount, 3);
    assert.deepEqual(cl.sections.map((s) => s.heading), ['并发与锁', '界面']);
    assert.ok(existsSync(cl.path));
  });
});

test('审查清单面板按 GBK、UTF-16 原编码展示，截断时不切开多字节字符', async () => {
  await withBridge(async ({ ws, bridge }) => {
    const dir = join(ws, '.tiangong');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'review-checklist.md');
    const content = '## 审查清单\r\n- 中文测试\r\n';
    for (const buf of [
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(content, 'utf16le')]),
      Buffer.from('232320c9f3b2e9c7e5b5a50d0a2d20d6d0cec4b2e2cad40d0a', 'hex'),
      Buffer.from(content + '- ' + '测'.repeat(90000))
    ]) {
      writeFileSync(path, buf);
      const out = await bridge.dispatchRpc('review.getChecklist', { workspaceRoot: ws });
      assert.equal(out.sections[0]?.heading, '审查清单');
      assert.ok(JSON.stringify(out.sections).includes('中文测试'));
      assert.ok(!JSON.stringify(out.sections).includes('\uFFFD'));
      assert.equal(out.truncated, buf.length > 256 * 1024);
      assert.deepEqual(readFileSync(path), buf);
    }
  });
});

test('W1R2-14 面板 RPC：config.json 读不出时迁移状态带配置错误与备份位置，技能库状态带 configError，改开关返回错误且不改写配置', async () => {
  await withBridge(async ({ dataDir, bridge }) => {
    const home = resolveTiangongHomeForData(dataDir);
    mkdirSync(home, { recursive: true });
    const cfgPath = join(home, 'config.json');
    const broken = Buffer.from('{ "imports": { "claude": { "enabled": true } }, }');
    writeFileSync(cfgPath, broken);
    const st = await bridge.dispatchRpc('migration.getStatus', {});
    assert.equal(st.config?.ok, false, '迁移状态带配置读不出的提示');
    assert.equal(st.config.reason, 'parse_error');
    assert.ok(st.config.backupPath && existsSync(st.config.backupPath), '原文件已备份');
    assert.deepEqual(readFileSync(st.config.backupPath), broken);
    const skills = await bridge.dispatchRpc('skills.getStatus', {});
    assert.equal(skills.configError.code, 'CONFIG_UNREADABLE');
    await assert.rejects(() => bridge.dispatchRpc('skills.setHostEnabled', { host: 'antigravity', enabled: false }), (e) => e.code === 'CONFIG_UNREADABLE');
    await assert.rejects(() => bridge.dispatchRpc('external.dismissHint', { sourceId: 'claude' }), (e) => e.code === 'CONFIG_UNREADABLE');
    assert.deepEqual(readFileSync(cfgPath), broken, '配置文件不被改写');
    // 修正后恢复
    writeFileSync(cfgPath, '{ "imports": { "claude": { "enabled": false } } }');
    assert.equal((await bridge.dispatchRpc('migration.getStatus', {})).config.ok, true);
  });
});

test('技能草案提案在收件箱以「加入技能库」落地；外部来源状态在没有 Claude 目录时只报未检测到', async () => {
  await withBridge(async ({ dataDir, bridge }) => {
    const st = await bridge.dispatchRpc('external.getStatus', {});
    assert.equal(st.sources[0].available, false);
    assert.equal(st.sources[0].hint.show, false);
    const p = createInboxProposal({ targetKind: 'skill_draft', title: '周报汇总', rationale: '多次重复', draftPayload: { name: 'weekly-sum', content: '# 周报汇总\n\n步骤\n' } }, { dataDir });
    const res = await bridge.dispatchRpc('evolution.decideProposal', { proposalId: p.id, action: 'approve_private' });
    assert.equal(res.ok, true);
    const skills = await bridge.dispatchRpc('skills.getStatus', {});
    assert.ok(skills.skills.some((s) => s.name === 'weekly-sum'));
  });
});

test('记忆台 RPC：外部静音墓碑隐藏于默认/active、归入 archived（含 query 检索），面板状态操作真切 dismiss/restore 外部记忆', async () => {
  await withBridge(async ({ base, dataDir, ws, wsHash, bridge }) => {
    const activeNative = saveMemory({
      type: 'project',
      title: '外部墓碑联调原生生效条目',
      body: '普通原生生效正文',
      why: '联调测试',
      howToApply: '测试时',
      workspaceRoot: ws
    }, { dataDir });
    const archivedNative = saveMemory({
      type: 'project',
      title: '外部墓碑联调原生归档条目',
      body: '普通原生归档正文',
      why: '联调测试',
      howToApply: '测试时',
      workspaceRoot: ws
    }, { dataDir });
    assert.equal((await bridge.dispatchRpc('evolution.updateMemoryStatus', { id: archivedNative.id, status: 'archived' })).ok, true);

    const extRes = applyExternalImportOps([
      {
        op: 'upsert',
        key: 'ws/ext-active.md',
        reason: '导入活跃外部记忆',
        record: {
          title: '外部墓碑联调外部生效条目',
          body: '外部生效正文内容',
          memoryType: 'project',
          externalRef: join(base, 'ext-active.md'),
          contentHash: 'h-ext-active',
          workspaceHash: wsHash,
          projectKey: 'ws',
          fileName: 'ext-active.md',
          displayPath: 'ws/memory/ext-active.md'
        }
      },
      {
        op: 'upsert',
        key: 'ws/ext-dismissed.md',
        reason: '导入静音外部记忆',
        record: {
          title: '外部墓碑联调外部静音条目',
          body: '外部静音正文内容',
          memoryType: 'project',
          externalRef: join(base, 'ext-dismissed.md'),
          contentHash: 'h-ext-dismissed',
          workspaceHash: wsHash,
          projectKey: 'ws',
          fileName: 'ext-dismissed.md',
          displayPath: 'ws/memory/ext-dismissed.md'
        }
      }
    ], { dataDir, importer: 'claude' });
    const extActiveId = extRes.results[0].id;
    const extDismissedId = extRes.results[1].id;

    // 1) 通过面板 RPC 将外部记忆退役静音 -> 必须写 externalState='dismissed' 并记 dismiss 修订，而非仅改 status
    const dismissRpc = await bridge.dispatchRpc('evolution.updateMemoryStatus', { id: extDismissedId, status: 'archived' });
    assert.equal(dismissRpc.ok, true);
    assert.equal(dismissRpc.externalState, 'dismissed');
    const dismissedRow = listProjectMemories({ dataDir, ids: [extDismissedId] })[0];
    assert.equal(dismissedRow.externalState, 'dismissed');
    assert.equal(dismissedRow.status, 'active');
    assert.ok(listMemoryRevisions(extDismissedId, { dataDir }).some((r) => r.action === 'dismiss'));

    // 2) getSummary：外部静音墓碑单列至 dismissed，不计入 active
    const summary = await bridge.dispatchRpc('evolution.getSummary', {});
    assert.equal(summary.memoriesByStatus.active, 2);
    assert.equal(summary.memoriesByStatus.archived, 1);
    assert.equal(summary.memoriesByStatus.dismissed, 1);

    // 3) listMemories 非 query 与 query 两条分支在默认/active/archived/全部 下口径一致
    const idsOf = (res) => res.items.map((m) => m.id).sort((a, b) => a - b);
    for (const q of [undefined, '外部墓碑联调']) {
      const defList = await bridge.dispatchRpc('evolution.listMemories', { excludeArchived: true, ...(q ? { query: q } : {}) });
      assert.deepEqual(idsOf(defList), [activeNative.id, extActiveId].sort((a, b) => a - b), `默认视图 query=${q}`);

      const activeOnly = await bridge.dispatchRpc('evolution.listMemories', { status: 'active', ...(q ? { query: q } : {}) });
      assert.deepEqual(idsOf(activeOnly), [activeNative.id, extActiveId].sort((a, b) => a - b), `仅生效中 query=${q}`);

      const archivedList = await bridge.dispatchRpc('evolution.listMemories', { status: 'archived', excludeArchived: true, ...(q ? { query: q } : {}) });
      assert.deepEqual(idsOf(archivedList), [archivedNative.id, extDismissedId].sort((a, b) => a - b), `已归档/已退役 query=${q}`);

      const allList = await bridge.dispatchRpc('evolution.listMemories', { ...(q ? { query: q } : {}) });
      assert.deepEqual(idsOf(allList), [activeNative.id, archivedNative.id, extActiveId, extDismissedId].sort((a, b) => a - b), `全部 query=${q}`);
    }

    // 4) 模拟遗留旧面板同时把外部记忆 status 设为 archived 且 externalState='dismissed'，点恢复生效须双字段归位 active
    updateMemoryStatus(extDismissedId, 'archived', { dataDir });
    const restoreRpc = await bridge.dispatchRpc('evolution.updateMemoryStatus', { id: extDismissedId, status: 'active' });
    assert.equal(restoreRpc.ok, true);
    assert.equal(restoreRpc.externalState, 'active');
    const restoredRow = listProjectMemories({ dataDir, ids: [extDismissedId] })[0];
    assert.equal(restoredRow.externalState, 'active');
    assert.equal(restoredRow.status, 'active');
    assert.ok(listMemoryRevisions(extDismissedId, { dataDir }).some((r) => r.action === 'restore'));
  });
});
