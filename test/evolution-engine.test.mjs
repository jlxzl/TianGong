/**
 * 天工（TianGong）主动演进引擎单元测试（D2 / D3 / D4 / D5 / D6）
 * 覆盖：R1 黄金命令对、D6+R2 门禁校准、R3 僵尸清理、D5 代码/依赖锚点防腐、D4 全 7 类落盘（含 BOM/损坏拒绝）、独占锁让步与提案校验
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  acquireExclusiveLock,
  createInboxProposal,
  getEvolutionDbPath,
  getMemoryIndexPath,
  insertFrictionSignals,
  listInboxProposals,
  listProjectMemories,
  openEvolutionDb,
  readMemoryIndex,
  readWorkspaceMeta,
  rebuildMemoryIndex,
  releaseExclusiveLock,
  upsertProjectMemory
} from '../src/core/evolution-store.mjs';
import {
  applyInboxProposalDecision,
  auditMemoryAnchors,
  buildSemanticEvolvePrompt,
  getRecentSemanticEvolveLaunchMs,
  formatDeterministicMiningSummary,
  resetSemanticEvolveLaunchState,
  runDeterministicMining,
  triggerSemanticEvolveSession,
  validateProposalInput
} from '../src/core/evolution-engine.mjs';
import { loadProjectHygieneConfig, auditWorkspaceHygiene } from '../src/core/repo-hygiene-audit.mjs';
import { normalizeWorkspaceRoot, workspaceHash as computeWorkspaceHash } from '../src/core/workspace-key.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'tg-evo-eng-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const DAY_MS = 24 * 3600 * 1000;

test('validateProposalInput: 覆盖 D3 合法提案 token 税估算与各类非法输入拒绝', () => {
  const validMem = validateProposalInput({
    targetKind: 'memory_stack',
    title: 'Dotnet 构建跳过重复还原',
    rationale: '多次命中还原慢',
    evidence: { sessions: ['c1'], commands: ['dotnet build --no-restore'] },
    draftPayload: {
      category: 'cmd_pattern',
      guidance: '使用 --no-restore 加速增量构建',
      pathGlobs: ['src/**/*.csproj'],
      errorSignatures: ['abc123'],
      keywords: ['dotnet'],
      stackTag: 'dotnet'
    },
    estimatedTokenTax: 999
  });
  assert.equal(validMem.ok, true);
  assert.equal(validMem.value.estimatedTokenTax, 0, '非 skill_draft 提案 token 税必须强制归 0');

  const content = 'a'.repeat(100);
  const validDraft = validateProposalInput({
    targetKind: 'skill_draft',
    title: '自动生成检查脚本草案',
    rationale: '复用多步流程',
    draftPayload: {
      name: 'my-draft_01',
      content
    }
  });
  assert.equal(validDraft.ok, true);
  assert.equal(validDraft.value.estimatedTokenTax, 25);

  // memory_stack 缺 stackTag
  assert.equal(
    validateProposalInput({
      targetKind: 'memory_stack',
      title: '缺 stackTag',
      draftPayload: { guidance: 'xxx' }
    }).ok,
    false
  );

  // title > 120
  assert.equal(
    validateProposalInput({
      targetKind: 'memory_private',
      title: 'x'.repeat(121),
      draftPayload: { guidance: 'xxx' }
    }).ok,
    false
  );

  // guidance > 800
  assert.equal(
    validateProposalInput({
      targetKind: 'memory_private',
      title: '长 guidance',
      draftPayload: { guidance: 'x'.repeat(801) }
    }).ok,
    false
  );

  // hygiene_rule 非法正则与路径穿越与非法 severity
  assert.equal(
    validateProposalInput({
      targetKind: 'hygiene_rule',
      title: '坏正则',
      draftPayload: { pattern: '(unclosed[', message: 'bad', severity: 'warn' }
    }).ok,
    false
  );
  assert.equal(
    validateProposalInput({
      targetKind: 'hygiene_rule',
      title: '越界 files',
      draftPayload: { pattern: 'foo', message: 'ok', files: ['../secret.js'], severity: 'block' }
    }).ok,
    false
  );
  assert.equal(
    validateProposalInput({
      targetKind: 'hygiene_rule',
      title: '非法 severity',
      draftPayload: { pattern: 'foo', message: 'ok', severity: 'fatal' }
    }).ok,
    false
  );

  // skill_draft 非法名称与超 64KB
  assert.equal(
    validateProposalInput({
      targetKind: 'skill_draft',
      title: '非法名',
      draftPayload: { name: '../Evil', content: 'hello' }
    }).ok,
    false
  );
  assert.equal(
    validateProposalInput({
      targetKind: 'skill_draft',
      title: '超大内容',
      draftPayload: { name: 'big-skill', content: 'x'.repeat(65537) }
    }).ok,
    false
  );
});

test('R1 黄金命令对：阈值达成生成提案、单会话不达标保留、黑名单丢弃、重复挖掘去重累加', () => {
  const dataDir = makeTempDir('tg-r1-data-');
  const now = Date.parse('2026-12-10T10:00:00Z');
  const wsHash = 'ws-r1-001';

  // 1) 初始仅 2 次（不达 3 次阈值），不应生成提案也不应标为 processed=1
  insertFrictionSignals(
    [
      {
        uid: 'r1-a-1',
        ts: now - 5000,
        workspaceHash: wsHash,
        conversationId: 'conv-1',
        signalType: 'cmd_fail_then_fix',
        target: 'npm test | Missing build output',
        fingerprint: 'fp-build-miss',
        payload: { failedCommand: 'npm test', successCommand: 'npm run build && npm test', program: 'npm', errorSummary: 'Missing build output' }
      },
      {
        uid: 'r1-a-2',
        ts: now - 4000,
        workspaceHash: wsHash,
        conversationId: 'conv-2',
        signalType: 'cmd_fail_then_fix',
        target: 'npm test | Missing build output',
        fingerprint: 'fp-build-miss',
        payload: { failedCommand: 'npm test', successCommand: 'npm run build && npm test', program: 'npm', errorSummary: 'Missing build output' }
      },
      // 2) 单会话 3 次（uniqueSessions = 1 < 2），不应生成提案
      {
        uid: 'r1-single-1',
        ts: now - 3000,
        workspaceHash: wsHash,
        conversationId: 'conv-only-1',
        signalType: 'cmd_fail_then_fix',
        target: 'node app.mjs | port busy',
        fingerprint: 'fp-single-sess',
        payload: { failedCommand: 'node app.mjs', successCommand: 'node app.mjs --port 0', program: 'node' }
      },
      {
        uid: 'r1-single-2',
        ts: now - 2000,
        workspaceHash: wsHash,
        conversationId: 'conv-only-1',
        signalType: 'cmd_fail_then_fix',
        target: 'node app.mjs | port busy',
        fingerprint: 'fp-single-sess',
        payload: { failedCommand: 'node app.mjs', successCommand: 'node app.mjs --port 0', program: 'node' }
      },
      {
        uid: 'r1-single-3',
        ts: now - 1000,
        workspaceHash: wsHash,
        conversationId: 'conv-only-1',
        signalType: 'cmd_fail_then_fix',
        target: 'node app.mjs | port busy',
        fingerprint: 'fp-single-sess',
        payload: { failedCommand: 'node app.mjs', successCommand: 'node app.mjs --port 0', program: 'node' }
      },
      // 3) 命中黑名单 ECONNREFUSED（3 次 3 会话），应直接丢弃并标 processed=1
      {
        uid: 'r1-net-1',
        ts: now - 3000,
        workspaceHash: wsHash,
        conversationId: 'conv-n1',
        signalType: 'cmd_fail_then_fix',
        target: 'curl http://localhost:3000 | ECONNREFUSED 127.0.0.1:3000',
        fingerprint: 'fp-econnrefused'
      },
      {
        uid: 'r1-net-2',
        ts: now - 2000,
        workspaceHash: wsHash,
        conversationId: 'conv-n2',
        signalType: 'cmd_fail_then_fix',
        target: 'curl http://localhost:3000 | ECONNREFUSED 127.0.0.1:3000',
        fingerprint: 'fp-econnrefused'
      },
      {
        uid: 'r1-net-3',
        ts: now - 1000,
        workspaceHash: wsHash,
        conversationId: 'conv-n3',
        signalType: 'cmd_fail_then_fix',
        target: 'curl http://localhost:3000 | ECONNREFUSED 127.0.0.1:3000',
        fingerprint: 'fp-econnrefused'
      }
    ],
    { dataDir, now }
  );

  const round1 = runDeterministicMining({ dataDir, workspaceHash: wsHash, now });
  assert.equal(round1.skipped, false);
  assert.equal(round1.r1.proposalsCreated, 0);
  assert.equal(round1.r1.blacklisted, 3);
  assert.equal(listInboxProposals({ dataDir, workspaceHash: wsHash }).length, 0);

  // 验证黑名单行已标 processed=1，未达标行仍为 processed=0
  const dbCheck = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const netRows = dbCheck.prepare("SELECT processed FROM friction_signals WHERE fingerprint = 'fp-econnrefused'").all();
    assert.ok(netRows.every((r) => r.processed === 1), '黑名单信号应立即标记 processed=1');
    const pendingRows = dbCheck.prepare("SELECT processed FROM friction_signals WHERE fingerprint = 'fp-build-miss'").all();
    assert.ok(pendingRows.every((r) => r.processed === 0), '未达标信号应保留 processed=0 等待累积');
  } finally {
    dbCheck.close();
  }

  // 4) 补齐第 3 次（conv-3），达到阈值并生成提案
  insertFrictionSignals(
    [
      {
        uid: 'r1-a-3',
        ts: now + 1000,
        workspaceHash: wsHash,
        conversationId: 'conv-3',
        signalType: 'cmd_fail_then_fix',
        target: 'npm test | Missing build output',
        fingerprint: 'fp-build-miss',
        payload: { failedCommand: 'npm test', successCommand: 'npm run build && npm test', program: 'npm', errorSummary: 'Missing build output' }
      }
    ],
    { dataDir, now: now + 1000 }
  );

  const round2 = runDeterministicMining({ dataDir, workspaceHash: wsHash, now: now + 2000 });
  assert.equal(round2.r1.proposalsCreated, 1);
  assert.equal(round2.r1.consumedSignals, 3);

  const proposals = listInboxProposals({ dataDir, workspaceHash: wsHash, status: 'pending' });
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].targetKind, 'memory_private');
  assert.equal(proposals[0].estimatedTokenTax, 0);
  assert.equal(proposals[0].draftPayload.category, 'cmd_pattern');
  assert.deepEqual(proposals[0].draftPayload.errorSignatures, ['fp-build-miss']);
  assert.match(proposals[0].draftPayload.guidance, /症状/);
  assert.match(proposals[0].draftPayload.guidance, /成功做法/);
  assert.equal(proposals[0].evidence.count, 3);

  // 5) 再次出现同指纹 3 次（2 会话），应命中 pending 去重并累加 evidence.count=6
  insertFrictionSignals(
    [
      { uid: 'r1-b-1', ts: now + 5000, workspaceHash: wsHash, conversationId: 'conv-4', signalType: 'cmd_fail_then_fix', target: 'npm test | Missing build output', fingerprint: 'fp-build-miss' },
      { uid: 'r1-b-2', ts: now + 6000, workspaceHash: wsHash, conversationId: 'conv-5', signalType: 'cmd_fail_then_fix', target: 'npm test | Missing build output', fingerprint: 'fp-build-miss' },
      { uid: 'r1-b-3', ts: now + 7000, workspaceHash: wsHash, conversationId: 'conv-5', signalType: 'cmd_fail_then_fix', target: 'npm test | Missing build output', fingerprint: 'fp-build-miss' }
    ],
    { dataDir, now: now + 7000 }
  );

  const round3 = runDeterministicMining({ dataDir, workspaceHash: wsHash, now: now + 8000 });
  assert.equal(round3.r1.deduplicated, 1);
  const proposalsAfterDup = listInboxProposals({ dataDir, workspaceHash: wsHash, status: 'pending' });
  assert.equal(proposalsAfterDup.length, 1, '同工作区+同指纹提案 pending 态应去重而不新增行');
  assert.equal(proposalsAfterDup[0].evidence.count, 6);
});

test('D6+R2 门禁校准：UI Craft 无编辑 >=5 与 skip-review >=5 生成校准提案（含 30m 边界与 review_defect 抑制）', () => {
  const dataDir = makeTempDir('tg-r2-data-');
  const now = Date.parse('2026-12-10T12:00:00Z');
  const wsUi = 'ws-r2-ui';
  const wsRevNoDefect = 'ws-r2-rev-clean';
  const wsRevWithDefect = 'ws-r2-rev-defect';

  // 1) UI Craft：1 条 30 分钟内有编辑（edited）、1 条超出 30 分钟编辑（no_edit）、加上另外 4 条纯无编辑 => 共 5 条 no_edit
  const tBase = now - 60 * 60 * 1000;
  insertFrictionSignals(
    [
      // 有编辑（10 分钟后发生 repeat_file_edit）-> edited
      { uid: 'inj-ui-edited', ts: tBase, workspaceHash: wsUi, conversationId: 'c-ui-edited', signalType: 'inject', target: 'ui_craft', payload: { channel: 'ui_craft', signal: 'intent' } },
      { uid: 'edit-in-window', ts: tBase + 10 * 60 * 1000, workspaceHash: wsUi, conversationId: 'c-ui-edited', signalType: 'repeat_file_edit', target: 'src/App.tsx' },
      // 35 分钟后才编辑 -> 超出 30m 窗口 -> no_edit (#1)
      { uid: 'inj-ui-late', ts: tBase, workspaceHash: wsUi, conversationId: 'c-ui-late', signalType: 'inject', target: 'ui_craft', payload: { channel: 'ui_craft', signal: 'intent' } },
      { uid: 'edit-out-window', ts: tBase + 35 * 60 * 1000, workspaceHash: wsUi, conversationId: 'c-ui-late', signalType: 'repeat_file_edit', target: 'src/App.tsx' },
      // 另外 4 条无编辑 -> no_edit (#2..#5)
      { uid: 'inj-ui-n2', ts: tBase + 1000, workspaceHash: wsUi, conversationId: 'c-ui-2', signalType: 'inject', target: 'ui_craft', payload: { channel: 'ui_craft', signal: 'intent' } },
      { uid: 'inj-ui-n3', ts: tBase + 2000, workspaceHash: wsUi, conversationId: 'c-ui-3', signalType: 'inject', target: 'ui_craft', payload: { channel: 'ui_craft', signal: 'intent' } },
      { uid: 'inj-ui-n4', ts: tBase + 3000, workspaceHash: wsUi, conversationId: 'c-ui-4', signalType: 'inject', target: 'ui_craft', payload: { channel: 'ui_craft', signal: 'intent' } },
      { uid: 'inj-ui-n5', ts: tBase + 4000, workspaceHash: wsUi, conversationId: 'c-ui-5', signalType: 'inject', target: 'ui_craft', payload: { channel: 'ui_craft', signal: 'intent' } }
    ],
    { dataDir, now }
  );

  // 2) skip-review：clean 工作区 5 次且 0 defect；defect 工作区 5 次但 2 天前有 1 次 review_defect
  const skipSignals = [];
  for (let i = 1; i <= 5; i++) {
    skipSignals.push({
      uid: `skip-clean-${i}`,
      ts: now - i * 60_000,
      workspaceHash: wsRevNoDefect,
      conversationId: `c-clean-${i}`,
      signalType: 'escape_hatch',
      target: '#skip-review',
      fingerprint: 'skip-review'
    });
    skipSignals.push({
      uid: `skip-def-${i}`,
      ts: now - i * 60_000,
      workspaceHash: wsRevWithDefect,
      conversationId: `c-def-${i}`,
      signalType: 'escape_hatch',
      target: '#skip-review',
      fingerprint: 'skip-review'
    });
  }
  skipSignals.push({
    uid: 'defect-recent-1',
    ts: now - 2 * DAY_MS,
    workspaceHash: wsRevWithDefect,
    conversationId: 'c-def-1',
    signalType: 'review_defect',
    target: 'missing null check',
    fingerprint: 'fp-def'
  });
  insertFrictionSignals(skipSignals, { dataDir, now });

  const miningRes = runDeterministicMining({ dataDir, now });
  assert.equal(miningRes.skipped, false);
  assert.equal(miningRes.d6.processedInjects, 6);
  assert.equal(miningRes.d6.edited, 1);
  assert.equal(miningRes.d6.noEdit, 5);
  assert.equal(miningRes.r2.proposalsCreated, 2, '应分别为 UI Craft 与无缺陷 skip-review 生成各 1 条校准提案');

  const uiProposals = listInboxProposals({ dataDir, workspaceHash: wsUi, status: 'pending' });
  assert.equal(uiProposals.length, 1);
  assert.equal(uiProposals[0].targetKind, 'tiangong_calibration');
  assert.equal(uiProposals[0].draftPayload.settingPath, 'uiCraft.autoInjectEnabled');
  assert.equal(uiProposals[0].estimatedTokenTax, 0);

  const cleanRevProposals = listInboxProposals({ dataDir, workspaceHash: wsRevNoDefect, status: 'pending' });
  assert.equal(cleanRevProposals.length, 1);
  assert.equal(cleanRevProposals[0].targetKind, 'tiangong_calibration');
  assert.equal(cleanRevProposals[0].draftPayload.settingPath, 'dailyReview.minSubstantiveFiles');

  const defectRevProposals = listInboxProposals({ dataDir, workspaceHash: wsRevWithDefect, status: 'pending' });
  assert.equal(defectRevProposals.length, 0, '近 7 天内存在 review_defect 时绝不可建议放宽审查阈值');
  assert.equal(existsSync(join(dataDir, 'settings.json')), false, 'R2 绝不自动改写 settings.json');
});

test('R3 60 天僵尸清理：合并为每工作区 1 条 stale_cleanup 提案且不新增重复行', () => {
  const dataDir = makeTempDir('tg-r3-data-');
  const now = Date.parse('2026-12-10T12:00:00Z');
  const wsHash = 'ws-r3-001';

  const mOldHit = upsertProjectMemory(
    { workspaceHash: wsHash, scope: 'project_private', category: 'cmd_pattern', title: '旧命中记忆', guidance: 'g1', lastHitMs: now - 65 * DAY_MS },
    { dataDir, now: now - 90 * DAY_MS }
  );
  const mOldNeverHit = upsertProjectMemory(
    { workspaceHash: wsHash, scope: 'project_private', category: 'cmd_pattern', title: '创建超60天未命中', guidance: 'g2' },
    { dataDir, now: now - 62 * DAY_MS }
  );
  upsertProjectMemory(
    { workspaceHash: wsHash, scope: 'project_private', category: 'cmd_pattern', title: '近期命中记忆', guidance: 'g3', lastHitMs: now - 10 * DAY_MS },
    { dataDir, now: now - 70 * DAY_MS }
  );

  const r1 = runDeterministicMining({ dataDir, workspaceHash: wsHash, now });
  assert.equal(r1.r3.candidateMemories, 2);
  assert.equal(r1.r3.proposalsCreated, 1);

  const inbox = listInboxProposals({ dataDir, workspaceHash: wsHash, targetKind: 'stale_cleanup', status: 'pending' });
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].estimatedTokenTax, 0);
  assert.equal(inbox[0].draftPayload.reason, 'inactive_60d');
  assert.deepEqual([...inbox[0].draftPayload.memoryIds].sort((a, b) => a - b), [mOldHit.id, mOldNeverHit.id].sort((a, b) => a - b));

  // 重复执行去重不新增行
  const r2 = runDeterministicMining({ dataDir, workspaceHash: wsHash, now: now + 1000 });
  assert.equal(r2.r3.deduplicated, 1);
  assert.equal(listInboxProposals({ dataDir, workspaceHash: wsHash, targetKind: 'stale_cleanup', status: 'pending' }).length, 1);
});

test('D5 代码锚点防腐：行号漂移自愈、文件缺失/内容变迁与依赖缺失判 stale 并立即移出索引、10 分钟节流', () => {
  const dataDir = makeTempDir('tg-d5-data-');
  const wsRoot = makeTempDir('tg-d5-ws-');
  const wsHash = computeWorkspaceHash(wsRoot);
  const now = Date.parse('2026-12-10T14:00:00Z');

  mkdirSync(join(wsRoot, 'src'), { recursive: true });
  writeFileSync(
    join(wsRoot, 'src', 'shifted.mjs'),
    [
      '// header 1',
      '// header 2',
      '// header 3',
      '// header 4',
      'export function computeOrderTotal(items) {',
      '  return items.length;',
      '}'
    ].join('\n'),
    'utf8'
  );
  writeFileSync(
    join(wsRoot, 'src', 'changed.mjs'),
    'export function completelyDifferentImpl() { return "new"; }\n',
    'utf8'
  );
  writeFileSync(
    join(wsRoot, 'package.json'),
    JSON.stringify({ name: 'demo', dependencies: { 'kept-pkg': '^1.0.0' } }),
    'utf8'
  );

  // 1) 行号从 3 漂移到 5（在 ±3 窗口内），应自愈行号保持 active
  const memShifted = upsertProjectMemory(
    {
      workspaceHash: wsHash,
      scope: 'project_private',
      category: 'arch',
      title: '漂移自愈记忆',
      guidance: '使用 computeOrderTotal 计算订单总额',
      codeAnchors: [{ file: 'src/shifted.mjs', line: 3, snippet: 'export function computeOrderTotal(items) {' }]
    },
    { dataDir, now }
  );
  // 2) 内容彻底改变 -> stale
  const memChanged = upsertProjectMemory(
    {
      workspaceHash: wsHash,
      scope: 'project_private',
      category: 'arch',
      title: '内容变迁失效记忆',
      guidance: '旧函数 oldLegacyHandler',
      codeAnchors: [{ file: 'src/changed.mjs', line: 1, snippet: 'export function oldLegacyHandler() {' }]
    },
    { dataDir, now }
  );
  // 3) 文件缺失 -> stale
  const memMissingFile = upsertProjectMemory(
    {
      workspaceHash: wsHash,
      scope: 'project_private',
      category: 'arch',
      title: '文件删除失效记忆',
      guidance: '参考 removed.mjs',
      codeAnchors: [{ file: 'src/removed.mjs', line: 1, snippet: 'const x = 1;' }]
    },
    { dataDir, now }
  );
  // 4) 依赖缺失 -> stale；依赖存在 -> active
  const memMissingPkg = upsertProjectMemory(
    {
      workspaceHash: wsHash,
      scope: 'project_private',
      category: 'dep',
      title: '已移除依赖记忆',
      guidance: '使用 legacy-orm',
      codeAnchors: [{ pkg: 'legacy-orm' }]
    },
    { dataDir, now }
  );
  const memKeptPkg = upsertProjectMemory(
    {
      workspaceHash: wsHash,
      scope: 'project_private',
      category: 'dep',
      title: '保留依赖记忆',
      guidance: '使用 kept-pkg',
      codeAnchors: [{ pkg: 'kept-pkg' }]
    },
    { dataDir, now }
  );

  rebuildMemoryIndex(wsHash, { dataDir, now });
  assert.equal(readMemoryIndex(wsHash, { dataDir }).entries.length, 5);

  const audit1 = auditMemoryAnchors({ dataDir, workspaceRoot: wsRoot, now });
  assert.equal(audit1.skipped, false);
  assert.equal(audit1.checked, 5);
  assert.equal(audit1.updatedLines, 1);
  assert.equal(audit1.staled, 3);
  assert.deepEqual([...audit1.staledIds].sort((a, b) => a - b), [memChanged.id, memMissingFile.id, memMissingPkg.id].sort((a, b) => a - b));

  // 验证行号已自愈更新为 5，失效记忆已置 stale
  const activeAfter = listProjectMemories({ dataDir, workspaceHash: wsHash, status: 'active' });
  assert.equal(activeAfter.length, 2);
  const healed = activeAfter.find((m) => m.id === memShifted.id);
  assert.equal(healed.codeAnchors[0].line, 5);
  assert.ok(activeAfter.some((m) => m.id === memKeptPkg.id));

  // 验证 memory-index.json 已立即移除 stale 记忆
  const indexAfter = readMemoryIndex(wsHash, { dataDir });
  assert.equal(indexAfter.entries.length, 2);
  const indexIds = new Set(indexAfter.entries.map((e) => e.id));
  assert.ok(indexIds.has(memShifted.id));
  assert.ok(indexIds.has(memKeptPkg.id));
  assert.equal(indexIds.has(memChanged.id), false);

  // 验证生成了 stale_cleanup 提案
  const cleanupInbox = listInboxProposals({ dataDir, workspaceHash: wsHash, targetKind: 'stale_cleanup', status: 'pending' });
  assert.equal(cleanupInbox.length, 1);
  assert.equal(cleanupInbox[0].draftPayload.memoryIds.length, 3);

  // 验证 10 分钟节流 + force=true 绕过节流
  const throttled = auditMemoryAnchors({ dataDir, workspaceRoot: wsRoot, now: now + 5 * 60 * 1000 });
  assert.equal(throttled.skipped, true);
  assert.equal(throttled.reason, 'throttled');

  const forced = auditMemoryAnchors({ dataDir, workspaceRoot: wsRoot, now: now + 5 * 60 * 1000, force: true });
  assert.equal(forced.skipped, false);

  // 验证路径穿越锚点判 stale + .git/HEAD mtimeMs 变化检测
  const gitWs = makeTempDir('tg-d5-git-');
  const gitDir = join(gitWs, '.git');
  mkdirSync(gitDir, { recursive: true });
  const headPath = join(gitDir, 'HEAD');
  writeFileSync(headPath, 'ref: refs/heads/main\n', 'utf8');
  const t1 = new Date(now - 20 * 60 * 1000);
  utimesSync(headPath, t1, t1);
  const gitWsHash = computeWorkspaceHash(gitWs);

  const outsideDir = makeTempDir('tg-d5-outside-');
  writeFileSync(join(outsideDir, 'secret.mjs'), 'export const secret = 1;\n', 'utf8');
  const memEscape = upsertProjectMemory(
    {
      workspaceHash: gitWsHash,
      scope: 'project_private',
      category: 'arch',
      title: '越界锚点必须判 stale',
      guidance: 'g',
      codeAnchors: [{ file: '../secret.mjs', line: 1, snippet: 'export const secret = 1;' }]
    },
    { dataDir, now }
  );

  const firstGitAudit = auditMemoryAnchors({ dataDir, workspaceRoot: gitWs, now, onlyIfGitHeadChanged: true });
  assert.equal(firstGitAudit.skipped, false);
  assert.deepEqual(firstGitAudit.staledIds, [memEscape.id]);

  // 超过 10 分钟但 .git/HEAD mtimeMs 未变 -> 跳过
  const unchangedGitAudit = auditMemoryAnchors({
    dataDir,
    workspaceRoot: gitWs,
    now: now + 15 * 60 * 1000,
    onlyIfGitHeadChanged: true
  });
  assert.equal(unchangedGitAudit.skipped, true);
  assert.equal(unchangedGitAudit.reason, 'git_head_unchanged');

  // .git/HEAD mtimeMs 变化 -> 允许执行
  const t2 = new Date(now + 16 * 60 * 1000);
  utimesSync(headPath, t2, t2);
  const changedGitAudit = auditMemoryAnchors({
    dataDir,
    workspaceRoot: gitWs,
    now: now + 20 * 60 * 1000,
    onlyIfGitHeadChanged: true
  });
  assert.equal(changedGitAudit.skipped, false);
});

test('D6 transcript.jsonl 写入工具检测与 D4 targetMode=private 降级及 checklist 新小节追加', () => {
  const dataDir = makeTempDir('tg-d6-tr-data-');
  const appDataDir = makeTempDir('tg-d6-tr-app-');
  const wsRoot = makeTempDir('tg-d6-tr-ws-');
  const wsHash = computeWorkspaceHash(wsRoot);
  const now = Date.parse('2026-12-10T18:00:00Z');
  const convId = '11111111-2222-3333-4444-555555555555';

  // 创建真实目录结构的 transcript.jsonl，在注入 5 分钟后记录 edit_file
  const logsDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const injectTs = now - 20 * 60 * 1000;
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      ts: injectTs + 5 * 60 * 1000,
      tool_calls: [{ name: 'edit_file', args: { TargetFile: join(wsRoot, 'src', 'Button.tsx') } }]
    }) + '\n',
    'utf8'
  );

  insertFrictionSignals(
    [
      {
        uid: 'inj-tr-1',
        ts: injectTs,
        workspaceHash: wsHash,
        conversationId: convId,
        signalType: 'inject',
        target: 'ui_craft',
        payload: { channel: 'ui_craft', signal: 'intent' }
      }
    ],
    { dataDir, now: injectTs }
  );

  const mRes = runDeterministicMining({ dataDir, appDataDir, workspaceHash: wsHash, now });
  assert.equal(mRes.d6.processedInjects, 1);
  assert.equal(mRes.d6.edited, 1);

  // targetMode='private' 覆盖 memory_shared 提案：仅落私有库，不创建 .claude/tiangong-memory.json
  const pSharedProp = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'memory_shared',
      title: '仅私有采纳',
      rationale: 'r',
      draftPayload: { category: 'cmd_pattern', guidance: '仅本机生效' }
    },
    { dataDir, now }
  );
  const privOverride = applyInboxProposalDecision({
    dataDir,
    proposalId: pSharedProp.id,
    decision: 'approved',
    targetMode: 'private',
    workspaceRoot: wsRoot,
    now
  });
  assert.equal(privOverride.ok, true);
  assert.equal(privOverride.targetKind, 'memory_private');
  assert.equal(existsSync(join(wsRoot, '.claude', 'tiangong-memory.json')), false);
  assert.equal(listProjectMemories({ dataDir, workspaceHash: wsHash, scope: 'project_private' }).length, 1);

  // checklist_item 向已存在文件追加新小节
  mkdirSync(join(wsRoot, 'docs'), { recursive: true });
  writeFileSync(join(wsRoot, 'docs', 'review-checklist.md'), '# 清单\n\n## 已有小节\n\n- 原有条目\n', 'utf8');
  const pChkNew = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'checklist_item',
      title: '新增性能小节',
      rationale: 'r',
      draftPayload: { heading: '性能与缓存', item: '避免在热路径同步扫描大目录' }
    },
    { dataDir, now }
  );
  assert.equal(
    applyInboxProposalDecision({ dataDir, proposalId: pChkNew.id, decision: 'approved', workspaceRoot: wsRoot, now }).ok,
    true
  );
  const chkAfter = readFileSync(join(wsRoot, 'docs', 'review-checklist.md'), 'utf8');
  assert.match(chkAfter, /## 已有小节[\s\S]*- 原有条目[\s\S]*## 性能与缓存[\s\S]*- 避免在热路径同步扫描大目录/);
});

test('D4 四类落盘动作：全部 7 种 targetKind 幂等落盘、targetMode 覆写、BOM 与损坏 JSON 拒绝写', () => {
  const dataDir = makeTempDir('tg-d4-data-');
  const wsRoot = makeTempDir('tg-d4-ws-');
  const wsHash = computeWorkspaceHash(wsRoot);
  const now = Date.parse('2026-12-10T15:00:00Z');

  // 1) memory_private + memory_stack + memory_global
  const pPriv = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'memory_private',
      title: '私有避坑',
      rationale: 'r',
      draftPayload: { category: 'cmd_pattern', guidance: '私有经验建议' }
    },
    { dataDir, now }
  );
  const resPriv = applyInboxProposalDecision({ dataDir, proposalId: pPriv.id, decision: 'approved', workspaceRoot: wsRoot, now });
  assert.equal(resPriv.ok, true);
  assert.equal(listProjectMemories({ dataDir, workspaceHash: wsHash, scope: 'project_private' }).length, 1);

  const pStack = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'memory_stack',
      title: 'Node 栈避坑',
      rationale: 'r',
      draftPayload: { category: 'env', guidance: '使用 node:sqlite', stackTag: 'node22' }
    },
    { dataDir, now }
  );
  const resStack = applyInboxProposalDecision({
    dataDir,
    proposalId: pStack.id,
    decision: 'approved',
    workspaceRoot: wsRoot,
    stackTags: ['node22'],
    now
  });
  assert.equal(resStack.ok, true);
  assert.equal(listProjectMemories({ dataDir, scope: 'stack', stackTag: 'node22' }).length, 1);

  const pGlobal = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'memory_global',
      title: '全局编码约定',
      rationale: 'r',
      draftPayload: { category: 'env', guidance: '所有 JSON 无 BOM' }
    },
    { dataDir, now }
  );
  const resGlobal = applyInboxProposalDecision({ dataDir, proposalId: pGlobal.id, decision: 'approved', workspaceRoot: wsRoot, now });
  assert.equal(resGlobal.ok, true);
  assert.equal(listProjectMemories({ dataDir, scope: 'global' }).length, 1);

  // 2) memory_shared（含重复审批幂等不重）
  const pShared = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'memory_shared',
      title: '团队共享规范',
      rationale: 'r',
      draftPayload: { category: 'review_rule', guidance: '禁止提交个人路径', keywords: ['hygiene'] }
    },
    { dataDir, now }
  );
  const resShared1 = applyInboxProposalDecision({ dataDir, proposalId: pShared.id, decision: 'approved', workspaceRoot: wsRoot, now });
  const resShared2 = applyInboxProposalDecision({ dataDir, proposalId: pShared.id, decision: 'approved', workspaceRoot: wsRoot, now });
  assert.equal(resShared1.ok, true);
  assert.equal(resShared2.ok, true);

  const mirrorPath = join(wsRoot, '.claude', 'tiangong-memory.json');
  const mirrorBytes = readFileSync(mirrorPath);
  assert.equal(mirrorBytes[0] === 0xef, false, '写入的 tiangong-memory.json 不得带 BOM');
  const mirrorDoc = JSON.parse(mirrorBytes.toString('utf8'));
  assert.equal(mirrorDoc.version, 1);
  assert.equal(mirrorDoc.entries.length, 1, '重复审批 memory_shared 不应重复追加条目');
  assert.equal(listProjectMemories({ dataDir, workspaceHash: wsHash, scope: 'project_shared' }).length, 1);

  // targetMode='shared' 可将 memory_private 升级写入仓库共享
  const pPromote = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'memory_private',
      title: '升级共享经验',
      rationale: 'r',
      draftPayload: { category: 'cmd_pattern', guidance: '统一正斜杠' }
    },
    { dataDir, now }
  );
  const resPromote = applyInboxProposalDecision({
    dataDir,
    proposalId: pPromote.id,
    decision: 'approved',
    targetMode: 'shared',
    workspaceRoot: wsRoot,
    now
  });
  assert.equal(resPromote.ok, true);
  assert.equal(resPromote.targetKind, 'memory_shared');
  assert.equal(JSON.parse(readFileSync(mirrorPath, 'utf8')).entries.length, 2);

  // 3) hygiene_rule（写入 .claude/hygiene.json 并验证被 repo-hygiene-audit 识别）
  const pHyg = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'hygiene_rule',
      title: '禁用eval',
      rationale: '安全红线',
      draftPayload: { pattern: '\\beval\\(', message: '禁止使用 eval', files: ['src/**'], severity: 'block' }
    },
    { dataDir, now }
  );
  assert.equal(applyInboxProposalDecision({ dataDir, proposalId: pHyg.id, decision: 'approved', workspaceRoot: wsRoot, now }).ok, true);
  assert.equal(applyInboxProposalDecision({ dataDir, proposalId: pHyg.id, decision: 'approved', workspaceRoot: wsRoot, now }).ok, true);
  const hygCfg = loadProjectHygieneConfig(wsRoot);
  assert.equal(hygCfg.customRules.length, 1, '重复审批 hygiene_rule 按 pattern 去重');
  mkdirSync(join(wsRoot, 'src'), { recursive: true });
  writeFileSync(join(wsRoot, 'src', 'bad.js'), 'eval("1");\n', 'utf8');
  assert.equal(auditWorkspaceHygiene(['src/bad.js'], { workspaceRoot: wsRoot, hasRemote: false }).blockCount, 1);

  // 4) checklist_item（新建与追加到同名小节 + 全文去重）
  const pChk1 = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'checklist_item',
      title: '锁检查',
      rationale: '并发保护',
      draftPayload: { heading: '并发与锁', item: '写库前检查 CLI 独占锁' }
    },
    { dataDir, now }
  );
  const pChk2 = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'checklist_item',
      title: '同小节第二条',
      rationale: '并发保护',
      draftPayload: { heading: '并发与锁', item: '多进程写 JSON 必须使用 withFileLockSync' }
    },
    { dataDir, now }
  );
  assert.equal(applyInboxProposalDecision({ dataDir, proposalId: pChk1.id, decision: 'approved', workspaceRoot: wsRoot, now }).ok, true);
  assert.equal(applyInboxProposalDecision({ dataDir, proposalId: pChk1.id, decision: 'approved', workspaceRoot: wsRoot, now }).ok, true);
  assert.equal(applyInboxProposalDecision({ dataDir, proposalId: pChk2.id, decision: 'approved', workspaceRoot: wsRoot, now }).ok, true);
  const chkText = readFileSync(join(wsRoot, 'docs', 'review-checklist.md'), 'utf8');
  assert.match(chkText, /^# 项目代码审查自检清单/m);
  assert.equal(chkText.match(/写库前检查 CLI 独占锁/g).length, 1, 'checklist_item 重复审批必须全文去重');
  assert.equal(chkText.match(/## 并发与锁/g).length, 1, '同小节应追加在同一标题下');

  // 5) skill_draft（仅写入 ${PLUGIN_DATA}/evolution-drafts，绝不写仓库 skills/）
  const pDraft = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'skill_draft',
      title: '数据库迁移检查草案',
      rationale: '多步自动化',
      draftPayload: { name: 'db_migrate_check', content: '---\nname: db_migrate_check\ndescription: demo\n---\n步骤正文\n' }
    },
    { dataDir, now }
  );
  const resDraft = applyInboxProposalDecision({ dataDir, proposalId: pDraft.id, decision: 'approved', workspaceRoot: wsRoot, now });
  assert.equal(resDraft.ok, true);
  assert.equal(resDraft.filePath, join(dataDir, 'evolution-drafts', `${wsHash}-db_migrate_check.md`));
  assert.equal(existsSync(resDraft.filePath), true);
  assert.equal(existsSync(join(wsRoot, 'skills')), false, 'skill_draft 绝不自动写入目标仓库 skills/');

  // 6) tiangong_calibration（仅标记 approved，不改配置）
  const pCal = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'tiangong_calibration',
      title: '建议调整阈值',
      rationale: 'r',
      draftPayload: { settingPath: 'dailyReview.minSubstantiveFiles', suggestedValue: 5, reason: 'skip-review >= 5' }
    },
    { dataDir, now }
  );
  assert.equal(applyInboxProposalDecision({ dataDir, proposalId: pCal.id, decision: 'approved', workspaceRoot: wsRoot, now }).ok, true);
  assert.equal(existsSync(join(dataDir, 'settings.json')), false);

  // 7) stale_cleanup（归档记忆并从索引移除）
  const pStale = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'stale_cleanup',
      title: '归档旧记忆',
      rationale: 'r',
      draftPayload: { memoryIds: [resPriv.memoryId], action: 'archive', reason: 'inactive_60d' }
    },
    { dataDir, now }
  );
  assert.equal(applyInboxProposalDecision({ dataDir, proposalId: pStale.id, decision: 'approved', workspaceRoot: wsRoot, now }).ok, true);
  assert.equal(listProjectMemories({ dataDir, workspaceHash: wsHash, status: 'archived' }).length, 1);
  assert.equal(readMemoryIndex(wsHash, { dataDir }).entries.some((e) => e.id === resPriv.memoryId), false);

  // 8) 驳回动作
  const pRej = createInboxProposal(
    { workspaceHash: wsHash, targetKind: 'memory_private', title: '待驳回提案', rationale: 'r', draftPayload: { guidance: 'g' } },
    { dataDir, now }
  );
  assert.equal(applyInboxProposalDecision({ dataDir, proposalId: pRej.id, decision: 'rejected', now }).ok, true);
  assert.equal(listInboxProposals({ dataDir, workspaceHash: wsHash, status: 'rejected' }).length, 1);

  // 9) BOM 与损坏 JSON 拒绝写入验证（tiangong-memory.json & hygiene.json）
  const bomWs = makeTempDir('tg-d4-bom-');
  mkdirSync(join(bomWs, '.claude'), { recursive: true });
  const bomPrefix = Buffer.from([0xef, 0xbb, 0xbf]);
  writeFileSync(
    join(bomWs, '.claude', 'tiangong-memory.json'),
    Buffer.concat([bomPrefix, Buffer.from('{"version":1,"entries":[]}', 'utf8')])
  );
  writeFileSync(join(bomWs, '.claude', 'hygiene.json'), '{broken json', 'utf8');

  const bomWsHash = computeWorkspaceHash(bomWs);
  const pBomMem = createInboxProposal(
    { workspaceHash: bomWsHash, targetKind: 'memory_shared', title: 'BOM 拒写', rationale: 'r', draftPayload: { guidance: 'g' } },
    { dataDir, now }
  );
  const bomMemRes = applyInboxProposalDecision({ dataDir, proposalId: pBomMem.id, decision: 'approved', workspaceRoot: bomWs, now });
  assert.equal(bomMemRes.ok, false);
  assert.equal(bomMemRes.reason, 'bom_rejected');
  assert.equal(readFileSync(join(bomWs, '.claude', 'tiangong-memory.json'))[0], 0xef, '含 BOM 文件必须保持原样不被覆盖');

  const pCorruptHyg = createInboxProposal(
    { workspaceHash: bomWsHash, targetKind: 'hygiene_rule', title: '损坏 JSON 拒写', rationale: 'r', draftPayload: { pattern: 'foo', message: 'm', severity: 'warn' } },
    { dataDir, now }
  );
  const corruptHygRes = applyInboxProposalDecision({ dataDir, proposalId: pCorruptHyg.id, decision: 'approved', workspaceRoot: bomWs, now });
  assert.equal(corruptHygRes.ok, false);
  assert.equal(corruptHygRes.reason, 'invalid_json');
  assert.equal(readFileSync(join(bomWs, '.claude', 'hygiene.json'), 'utf8'), '{broken json', '损坏 hygiene.json 必须保持原样不被覆盖');
  assert.equal(listInboxProposals({ dataDir, workspaceHash: bomWsHash, status: 'pending' }).length, 2, '写文件失败时提案必须维持 pending');
});

test('独占锁存在时：挖掘、锚点防腐与提案落盘在 skipIfLocked=true 下全部让步跳过', () => {
  const dataDir = makeTempDir('tg-lock-eng-');
  const wsRoot = makeTempDir('tg-lock-ws-');
  const wsHash = computeWorkspaceHash(wsRoot);
  const now = Date.parse('2026-12-10T16:00:00Z');

  const p = createInboxProposal(
    { workspaceHash: wsHash, targetKind: 'memory_private', title: '锁测试提案', rationale: 'r', draftPayload: { guidance: 'g' } },
    { dataDir, now }
  );

  const lock = acquireExclusiveLock({ dataDir, pid: process.pid, now });
  assert.equal(lock.acquired, true);
  try {
    const mRes = runDeterministicMining({ dataDir, workspaceHash: wsHash, now: now + 1000 });
    assert.equal(mRes.skipped, true);
    assert.equal(mRes.reason, 'exclusive_lock');

    const aRes = auditMemoryAnchors({ dataDir, workspaceRoot: wsRoot, now: now + 1000 });
    assert.equal(aRes.skipped, true);
    assert.equal(aRes.reason, 'exclusive_lock');

    const dRes = applyInboxProposalDecision({ dataDir, proposalId: p.id, decision: 'approved', workspaceRoot: wsRoot, now: now + 1000 });
    assert.equal(dRes.skipped, true);
    assert.equal(dRes.reason, 'exclusive_lock');
    assert.equal(listInboxProposals({ dataDir, workspaceHash: wsHash, status: 'pending' }).length, 1);
  } finally {
    releaseExclusiveLock(lock);
  }
});

test('Major-1 D6 窗口延期结案与 dryRun/缺时间戳过滤：未满 30m 延后、dryRun 与无时间戳 edit_file 不误判 edited', () => {
  const dataDir = makeTempDir('tg-d6-defer-data-');
  const appDataDir = makeTempDir('tg-d6-defer-app-');
  const wsRoot = makeTempDir('tg-d6-defer-ws-');
  const wsHash = computeWorkspaceHash(wsRoot);
  const injectTs = Date.parse('2026-12-10T18:00:00Z');
  const convId = '22222222-3333-4444-5555-666666666666';

  const logsDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  writeFileSync(
    join(logsDir, 'transcript.jsonl'),
    [
      // 1) fast_apply_edits({ dryRun: true }) 在窗口内但属于只读试跑，不得判为 edited
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        ts: injectTs + 2 * 60 * 1000,
        tool_calls: [
          {
            name: 'fast_apply_edits',
            args: { dryRun: true, edits: [{ path: join(wsRoot, 'src', 'a.mjs'), oldText: 'a', newText: 'b' }] }
          }
        ]
      }),
      // 2) call_mcp_tool 包装的 fast_apply_edits({ dryRun: true }) 也不得判为 edited
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        ts: injectTs + 3 * 60 * 1000,
        tool_calls: [
          {
            name: 'call_mcp_tool',
            args: {
              ToolName: 'fast_apply_edits',
              Arguments: JSON.stringify({ dryRun: true, edits: [{ path: join(wsRoot, 'src', 'b.mjs') }] })
            }
          }
        ]
      }),
      // 3) 缺时间戳的 edit_file 不得绕过时间窗判为 edited
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'edit_file', args: { TargetFile: join(wsRoot, 'src', 'legacy.mjs') } }
        ]
      })
    ].join('\n') + '\n',
    'utf8'
  );

  insertFrictionSignals(
    [
      {
        uid: 'inj-defer-1',
        ts: injectTs,
        workspaceHash: wsHash,
        conversationId: convId,
        signalType: 'inject',
        target: 'ui_craft',
        payload: { channel: 'ui_craft', signal: 'intent' }
      }
    ],
    { dataDir, now: injectTs }
  );

  // 注入后仅过去 10 分钟（未满 30 分钟窗口且无真实写操作）-> 必须延期保持 processed = 0
  const earlyRun = runDeterministicMining({
    dataDir,
    appDataDir,
    workspaceHash: wsHash,
    now: injectTs + 10 * 60 * 1000
  });
  assert.equal(earlyRun.skipped, false);
  assert.equal(earlyRun.d6.processedInjects, 0);
  assert.equal(earlyRun.d6.edited, 0);
  assert.equal(earlyRun.d6.noEdit, 0);
  assert.equal(earlyRun.d6.deferred, 1);

  const dbCheck1 = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const injRow = dbCheck1.prepare("SELECT processed FROM friction_signals WHERE uid = 'inj-defer-1'").get();
    assert.equal(injRow.processed, 0, '未满 30 分钟且未发生真实编辑时 inject 必须保持 processed=0');
    const outCnt = dbCheck1.prepare("SELECT COUNT(*) AS c FROM friction_signals WHERE signal_type = 'inject_outcome'").get();
    assert.equal(outCnt.c, 0, '未满 30 分钟不得提前插入 inject_outcome');
  } finally {
    dbCheck1.close();
  }

  // 推进 now 至 injectTs + 31m -> 窗口到期结案为 no_edit
  const lateRun = runDeterministicMining({
    dataDir,
    appDataDir,
    workspaceHash: wsHash,
    now: injectTs + 31 * 60 * 1000
  });
  assert.equal(lateRun.skipped, false);
  assert.equal(lateRun.d6.processedInjects, 1);
  assert.equal(lateRun.d6.edited, 0);
  assert.equal(lateRun.d6.noEdit, 1);
  assert.equal(lateRun.d6.deferred, 0);

  const dbCheck2 = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const injRow = dbCheck2.prepare("SELECT processed FROM friction_signals WHERE uid = 'inj-defer-1'").get();
    assert.equal(injRow.processed, 1);
    const outRow = dbCheck2.prepare("SELECT fingerprint, payload_json FROM friction_signals WHERE signal_type = 'inject_outcome'").get();
    assert.equal(outRow.fingerprint, 'no_edit');
    assert.equal(JSON.parse(outRow.payload_json).outcome, 'no_edit');
  } finally {
    dbCheck2.close();
  }
});

test('Major-3 D4 memory_private 缺哈希拦截与 memory_shared 写库/决策失败文件回滚', () => {
  const dataDir = makeTempDir('tg-d4-rb-data-');
  const wsRoot = makeTempDir('tg-d4-rb-ws-');
  const wsHash = computeWorkspaceHash(wsRoot);
  const now = Date.parse('2026-12-10T19:00:00Z');

  // 1) memory_private 既无 workspaceHash 又无 workspaceRoot -> 返回 missing_workspace_hash 且不写库
  const pNoWs = createInboxProposal(
    {
      workspaceHash: '',
      targetKind: 'memory_private',
      title: '缺少工作区哈希的私有提案',
      rationale: 'r',
      draftPayload: { category: 'cmd_pattern', guidance: '不应成为孤儿记录' }
    },
    { dataDir, now }
  );
  const noWsRes = applyInboxProposalDecision({
    dataDir,
    proposalId: pNoWs.id,
    decision: 'approved',
    now
  });
  assert.equal(noWsRes.ok, false);
  assert.equal(noWsRes.reason, 'missing_workspace_hash');
  assert.equal(listProjectMemories({ dataDir, scope: 'project_private' }).length, 0);
  assert.equal(listInboxProposals({ dataDir, workspaceHash: '', status: 'pending' }).length, 1);

  // 2) memory_shared 原不存在 .claude/tiangong-memory.json，写文件后 DB upsert 失败 -> 回滚删除新文件
  const pSharedNew = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'memory_shared',
      title: '测试回滚删除新建镜像',
      rationale: 'r',
      draftPayload: { category: 'review_rule', guidance: '写入 DB 失败时必须删除新建文件' }
    },
    { dataDir, now }
  );
  const mirrorPath = join(wsRoot, '.claude', 'tiangong-memory.json');

  let dbTrig = openEvolutionDb({ dataDir });
  try {
    dbTrig.exec("CREATE TRIGGER tg_block_mem_insert BEFORE INSERT ON project_memories BEGIN SELECT RAISE(ABORT, 'mock_upsert_fail'); END;");
  } finally {
    dbTrig.close();
  }

  const upsertFailRes = applyInboxProposalDecision({
    dataDir,
    proposalId: pSharedNew.id,
    decision: 'approved',
    workspaceRoot: wsRoot,
    now
  });
  assert.equal(upsertFailRes.ok, false);
  assert.equal(upsertFailRes.reason, 'upsert_failed');
  assert.equal(existsSync(mirrorPath), false, '原不存在的 tiangong-memory.json 写库失败后必须回滚删除');
  assert.equal(listInboxProposals({ dataDir, workspaceHash: wsHash, status: 'pending' }).length, 1);

  dbTrig = openEvolutionDb({ dataDir });
  try {
    dbTrig.exec('DROP TRIGGER IF EXISTS tg_block_mem_insert;');
  } finally {
    dbTrig.close();
  }

  // 3) memory_shared 原已存在 .claude/tiangong-memory.json，写文件且 upsert 后 decide 失败 -> 内容精确还原且不留半写记忆
  mkdirSync(join(wsRoot, '.claude'), { recursive: true });
  const initialMirrorJson = JSON.stringify({
    version: 1,
    entries: [{ category: 'arch', title: '既有共享记忆', guidance: '保留原内容' }]
  }, null, 2) + '\n';
  writeFileSync(mirrorPath, initialMirrorJson, 'utf8');

  dbTrig = openEvolutionDb({ dataDir });
  try {
    dbTrig.exec("CREATE TRIGGER tg_block_inbox_decide BEFORE UPDATE ON evolution_inbox BEGIN SELECT RAISE(ABORT, 'mock_decide_fail'); END;");
  } finally {
    dbTrig.close();
  }

  const decideFailRes = applyInboxProposalDecision({
    dataDir,
    proposalId: pSharedNew.id,
    decision: 'approved',
    workspaceRoot: wsRoot,
    now
  });
  assert.equal(decideFailRes.ok, false);
  assert.equal(decideFailRes.reason, 'decide_failed');
  assert.equal(readFileSync(mirrorPath, 'utf8'), initialMirrorJson, '已存在的 tiangong-memory.json 必须回滚恢复原内容');
  assert.equal(listProjectMemories({ dataDir, workspaceHash: wsHash, scope: 'project_shared' }).length, 0, '回滚后不得遗留半写共享记忆');
  assert.equal(listInboxProposals({ dataDir, workspaceHash: wsHash, status: 'pending' }).length, 1);

  dbTrig = openEvolutionDb({ dataDir });
  try {
    dbTrig.exec('DROP TRIGGER IF EXISTS tg_block_inbox_decide;');
  } finally {
    dbTrig.close();
  }
});

test('Minor-1 挖掘中途出现 CLI 独占锁：R1/R2/R3 写库节点前复查并立即让步跳过', () => {
  const dataDir = makeTempDir('tg-mid-lock-data-');
  const now = Date.parse('2026-12-10T20:00:00Z');
  const wsHash = 'ws-mid-lock-001';

  insertFrictionSignals(
    [
      {
        uid: 'mid-inj-1',
        ts: now - 5 * 60 * 1000,
        workspaceHash: wsHash,
        conversationId: 'conv-mid-1',
        signalType: 'inject',
        target: 'ui_craft'
      },
      {
        uid: 'mid-cmd-1',
        ts: now - 4000,
        workspaceHash: wsHash,
        conversationId: 'conv-mid-1',
        signalType: 'cmd_fail_then_fix',
        target: 'npm test | miss',
        fingerprint: 'fp-mid-1'
      },
      {
        uid: 'mid-cmd-2',
        ts: now - 3000,
        workspaceHash: wsHash,
        conversationId: 'conv-mid-2',
        signalType: 'cmd_fail_then_fix',
        target: 'npm test | miss',
        fingerprint: 'fp-mid-1'
      },
      {
        uid: 'mid-cmd-3',
        ts: now - 2000,
        workspaceHash: wsHash,
        conversationId: 'conv-mid-2',
        signalType: 'cmd_fail_then_fix',
        target: 'npm test | miss',
        fingerprint: 'fp-mid-1'
      }
    ],
    { dataDir, now }
  );

  let acquiredLock = null;
  try {
    const res = runDeterministicMining({
      dataDir,
      workspaceHash: wsHash,
      now,
      readTranscriptEntries: () => {
        if (!acquiredLock) {
          acquiredLock = acquireExclusiveLock({ dataDir, pid: process.pid, now });
        }
        return [];
      }
    });
    assert.equal(res.skipped, true);
    assert.equal(res.reason, 'exclusive_lock');
    assert.equal(listInboxProposals({ dataDir, workspaceHash: wsHash }).length, 0);
  } finally {
    if (acquiredLock) releaseExclusiveLock(acquiredLock);
  }
});

test('formatDeterministicMiningSummary: 未达门槛与 /evolve 原始线索给出明确原因，命中新增提案准确播报', () => {
  const dataDir = makeTempDir('tg-mine-sum-data-');
  const now = Date.parse('2026-12-10T21:00:00Z');
  const wsHash = 'ws-mine-sum';

  insertFrictionSignals(
    [
      {
        uid: 'ms-r1-1',
        ts: now - 5000,
        workspaceHash: wsHash,
        conversationId: 'conv-a',
        signalType: 'cmd_fail_then_fix',
        target: 'npm test | fail A',
        fingerprint: 'fp-under-1'
      },
      {
        uid: 'ms-r1-2',
        ts: now - 4000,
        workspaceHash: wsHash,
        conversationId: 'conv-b',
        signalType: 'cmd_fail_then_fix',
        target: 'npm test | fail A',
        fingerprint: 'fp-under-1'
      },
      {
        uid: 'ms-inj-1',
        ts: now - 5 * 60 * 1000,
        workspaceHash: wsHash,
        conversationId: 'conv-a',
        signalType: 'inject',
        target: 'ui_craft'
      },
      {
        uid: 'ms-raw-1',
        ts: now - 3000,
        workspaceHash: wsHash,
        conversationId: 'conv-a',
        signalType: 'cmd_fail',
        target: 'node foo.mjs'
      }
    ],
    { dataDir, now }
  );

  const mining = runDeterministicMining({
    dataDir,
    workspaceHash: wsHash,
    now,
    readTranscriptEntries: () => []
  });
  assert.equal(mining.r1.belowThresholdGroups, 1);
  assert.equal(mining.r1.maxGroupOccurrences, 2);
  assert.equal(mining.d6.deferred, 1);

  const zeroMsg = formatDeterministicMiningSummary({
    mining,
    summary: { signalsBreakdown: { deterministicPending: 3, evolvePending: 12 } }
  });
  assert.match(zeroMsg, /暂无新增提案/);
  assert.match(zeroMsg, /1 组命令修复未达 >=3 次且跨 >=2 会话门槛/);
  assert.match(zeroMsg, /1 条注入观测未满 30 分钟窗口/);
  assert.match(zeroMsg, /12 条原始摩擦线索需在会话运行 \/evolve/);

  const hitMsg = formatDeterministicMiningSummary({
    mining: {
      skipped: false,
      r1: { proposalsCreated: 2, deduplicated: 1 },
      r2: { proposalsCreated: 0, deduplicated: 0 },
      r3: { proposalsCreated: 0, deduplicated: 0 }
    },
    summary: { signalsBreakdown: { deterministicPending: 0, evolvePending: 5 } }
  });
  assert.match(hitMsg, /新增提案 2 条/);
  assert.match(hitMsg, /去重累加 1 条/);
  assert.match(hitMsg, /\/evolve/);

  const failMsg = formatDeterministicMiningSummary({
    mining: { ok: false, skipped: false, reason: 'disk_io_error' }
  });
  assert.equal(failMsg, '演进挖掘失败（disk_io_error）');
});

test('triggerSemanticEvolveSession: 正常拉起 flash 隔离会话、运行中防重入、低配额/独占锁拦截与缺凭据/非环回拒绝', async () => {
  const dataDir = makeTempDir('tg-sem-evo-data-');
  const wsDir = makeTempDir('tg-sem-evo-ws-');
  const now = Date.parse('2026-12-10T22:00:00Z');
  resetSemanticEvolveLaunchState();

  // 1) 缺凭据或非环回 LS 地址：诚实降级并绝不发 HTTP 请求
  let calledFetch = 0;
  const guardFetch = async () => {
    calledFetch += 1;
    throw new Error('不应触发请求');
  };
  const noTokenRes = await triggerSemanticEvolveSession({
    workspaceRoot: wsDir,
    dataDir,
    now,
    env: {},
    fetchImpl: guardFetch,
    skipQuotaCheck: true
  });
  assert.equal(noTokenRes.ok, false);
  assert.equal(noTokenRes.code, 'LS_UNAVAILABLE');
  assert.match(noTokenRes.summary, /\/evolve/);
  assert.equal(calledFetch, 0);

  const nonLoopbackRes = await triggerSemanticEvolveSession({
    workspaceRoot: wsDir,
    dataDir,
    now,
    env: { ANTIGRAVITY_LS_ADDRESS: 'https://evil.example.com:8443', ANTIGRAVITY_CSRF_TOKEN: 'tok-1' },
    fetchImpl: guardFetch,
    skipQuotaCheck: true
  });
  assert.equal(nonLoopbackRes.ok, false);
  assert.equal(nonLoopbackRes.code, 'LS_UNAVAILABLE');
  assert.equal(calledFetch, 0);

  // 2) 独占锁存在时安全跳过
  const lockHandle = acquireExclusiveLock({ dataDir, pid: process.pid, now });
  try {
    const lockedRes = await triggerSemanticEvolveSession({
      workspaceRoot: wsDir,
      dataDir,
      now,
      env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387', ANTIGRAVITY_CSRF_TOKEN: 'tok-1' },
      fetchImpl: guardFetch,
      skipQuotaCheck: true
    });
    assert.equal(lockedRes.skipped, true);
    assert.equal(lockedRes.code, 'EXCLUSIVE_LOCK');
    assert.equal(calledFetch, 0);
  } finally {
    releaseExclusiveLock(lockHandle);
  }

  // 3) 非 BYOK 低配额保护区拦截
  const quotaSamplesPath = join(dataDir, 'quota-samples.json');
  writeFileSync(
    quotaSamplesPath,
    JSON.stringify([
      {
        id: 'test::gemini-5h',
        active: true,
        lastAt: now - 30_000,
        resetTimeMs: now + 3_600_000,
        checkpoints: [{ atMs: now - 30_000, fraction: 0.05 }]
      },
      {
        id: 'test::gemini-weekly',
        active: true,
        lastAt: now - 30_000,
        resetTimeMs: now + 86_400_000,
        checkpoints: [{ atMs: now - 30_000, fraction: 0.8 }]
      }
    ]),
    'utf8'
  );
  const lowQuotaRes = await triggerSemanticEvolveSession({
    workspaceRoot: wsDir,
    dataDir,
    quotaSamplesPath,
    now,
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387', ANTIGRAVITY_CSRF_TOKEN: 'tok-1' },
    fetchImpl: guardFetch
  });
  assert.equal(lowQuotaRes.skipped, true);
  assert.equal(lowQuotaRes.code, 'LOW_QUOTA');
  assert.equal(calledFetch, 0);

  // 4) 正常拉起：先 ListConversations，未运行时调用 CreateConversation（固定 flash、带 SKILL.md 路径）
  const requests = [];
  let runningConvs = [];
  const mockFetch = async (url, init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    requests.push({ url, headers: init?.headers || {}, body });
    if (url.endsWith('/ListConversations')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ conversations: runningConvs })
      };
    }
    if (url.endsWith('/CreateConversation')) {
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ conversation: { id: 'conv-evolve-12345678' } })
      };
    }
    return { ok: false, status: 404, text: async () => 'not found' };
  };

  const launchRes = await triggerSemanticEvolveSession({
    workspaceRoot: wsDir,
    workspaceName: 'DemoRepo',
    dataDir,
    now,
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387', ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf' },
    fetchImpl: mockFetch,
    skipQuotaCheck: true
  });
  assert.equal(launchRes.ok, true);
  assert.equal(launchRes.alreadyRunning, false);
  assert.equal(launchRes.conversationId, 'conv-evolve-12345678');
  assert.equal(launchRes.model, 'flash');
  assert.match(launchRes.summary, /DemoRepo/);
  assert.match(launchRes.summary, /flash/);

  const createCall = requests.find((r) => r.url.endsWith('/CreateConversation'));
  assert.ok(createCall, '应调用 CreateConversation');
  assert.equal(createCall.headers['x-antigravity-csrf-token'], 'secret-csrf');
  assert.equal(createCall.body.model, 'flash');
  assert.ok(createCall.body.tags.includes('tiangong-evolve'));
  const promptText = createCall.body.prompt?.[0]?.text || '';
  assert.match(promptText, /skills\/evolve\/SKILL\.md/);
  assert.match(promptText, /dist\/evolution-cli\.mjs/);
  assert.match(promptText, /天工主动演进语义提炼/);
  assert.match(promptText, / evidence --workspace ".+" --since-days 7 --cluster "<聚类键>" --json/);
  assert.match(promptText, /review\.command/);
  assert.equal(createCall.body.title, '天工语义提炼：DemoRepo');
  assert.equal(getRecentSemanticEvolveLaunchMs(launchRes.workspaceHash), now, '拉起时间供目标工作区轮转使用');
  assert.equal(getRecentSemanticEvolveLaunchMs('ws-never-launched'), 0);

  // 5) 已有 RUN_STATE_RUNNING 同工作区会话时防重入，不再调用 CreateConversation
  runningConvs = [{ id: 'conv-evolve-12345678', state: { runState: 'RUN_STATE_RUNNING' } }];
  const prevCreateCount = requests.filter((r) => r.url.endsWith('/CreateConversation')).length;
  const dupRes = await triggerSemanticEvolveSession({
    workspaceRoot: wsDir,
    workspaceName: 'DemoRepo',
    dataDir,
    now: now + 1000,
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387', ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf' },
    fetchImpl: mockFetch,
    skipQuotaCheck: true
  });
  assert.equal(dupRes.ok, true);
  assert.equal(dupRes.alreadyRunning, true);
  assert.equal(dupRes.code, 'ALREADY_RUNNING');
  assert.equal(requests.filter((r) => r.url.endsWith('/CreateConversation')).length, prevCreateCount);

  // 5.5) ListConversations 返回 200 空数组（索引延迟）且处于 60s 冷却内，仍须防重拦截（RECENTLY_LAUNCHED）
  runningConvs = [];
  const coolRes = await triggerSemanticEvolveSession({
    workspaceRoot: wsDir,
    workspaceName: 'DemoRepo',
    dataDir,
    now: now + 5000,
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:5387', ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf' },
    fetchImpl: mockFetch,
    skipQuotaCheck: true
  });
  assert.equal(coolRes.ok, true);
  assert.equal(coolRes.alreadyRunning, true);
  assert.equal(coolRes.code, 'RECENTLY_LAUNCHED');
  assert.equal(requests.filter((r) => r.url.endsWith('/CreateConversation')).length, prevCreateCount);

  // buildSemanticEvolvePrompt 单独校验
  const builtPrompt = buildSemanticEvolvePrompt({ workspaceRoot: wsDir, sinceDays: 14 });
  assert.match(builtPrompt, /--since-days 14/);
});

test('validateProposalInput & applyInboxProposalDecision: scopeReason 保留、4 类记忆跨范围切换与非记忆覆盖拦截', () => {
  const dataDir = makeTempDir('tg-evo-scope-override-data-');
  const wsDir = makeTempDir('tg-evo-scope-override-ws-');
  const wsHash = computeWorkspaceHash(wsDir, { requireExists: true });
  const now = Date.parse('2026-12-11T09:10:00Z');

  // 1) validateProposalInput 保留合法 scopeReason 并拒绝非字符串 scopeReason
  const validWithReason = validateProposalInput({
    targetKind: 'memory_global',
    title: 'Windows PowerShell 避免内联复杂正则',
    rationale: '跨多个项目反复踩坑',
    draftPayload: {
      category: 'shell',
      guidance: '改用单引号 here-string 或临时 .mjs 执行',
      scopeReason: '属于 Windows 本机 Shell 通用坑点，跨所有项目生效'
    }
  });
  assert.equal(validWithReason.ok, true);
  assert.equal(validWithReason.value.draftPayload.scopeReason, '属于 Windows 本机 Shell 通用坑点，跨所有项目生效');

  const badReason = validateProposalInput({
    targetKind: 'memory_global',
    title: '非法理由类型',
    draftPayload: { guidance: '内容', scopeReason: 123 }
  });
  assert.equal(badReason.ok, false);

  // 2) memory_global -> 覆盖落盘为 memory_private（绑定 workspaceHash 并记录 workspace-meta）
  const propGlobalToPriv = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'memory_global',
      title: '全局降级为项目私有测试',
      rationale: '用户改选仅当前项目私有生效',
      draftPayload: { category: 'pitfall', guidance: '仅对当前项目生效的指引' }
    },
    { dataDir, now }
  );
  const resPriv = applyInboxProposalDecision({
    dataDir,
    proposalId: propGlobalToPriv.id,
    decision: 'approved',
    targetKind: 'memory_private',
    workspaceRoot: wsDir,
    now
  });
  assert.equal(resPriv.ok, true);
  assert.equal(resPriv.targetKind, 'memory_private');
  const privMems = listProjectMemories({ dataDir, scope: 'project_private', workspaceHash: wsHash });
  assert.equal(privMems.some((m) => m.title === '全局降级为项目私有测试'), true);
  assert.equal(
    readWorkspaceMeta(wsHash, { dataDir })?.workspaceRoot,
    normalizeWorkspaceRoot(wsDir, { collapseWorktree: true, requireExists: true })
  );

  // 3) memory_global -> 覆盖落盘为 memory_shared（双写仓库 .claude/tiangong-memory.json）
  const propGlobalToShared = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'memory_global',
      title: '全局改选写入仓库共享测试',
      rationale: '用户决定共享给团队',
      draftPayload: { category: 'pitfall', guidance: '写入仓库共享镜像' }
    },
    { dataDir, now: now + 1000 }
  );
  const resShared = applyInboxProposalDecision({
    dataDir,
    proposalId: propGlobalToShared.id,
    decision: 'approved',
    targetKind: 'memory_shared',
    workspaceRoot: wsDir,
    now: now + 1000
  });
  assert.equal(resShared.ok, true);
  assert.equal(resShared.targetKind, 'memory_shared');
  assert.equal(existsSync(join(wsDir, '.claude', 'tiangong-memory.json')), true);

  // 4) memory_private -> 升级落盘为 memory_global（workspace_hash 置空）
  const propPrivToGlobal = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'memory_private',
      title: '项目私有升格为全局记忆测试',
      rationale: '跨仓通用经验',
      draftPayload: { category: 'tooling', guidance: '全局生效指引' }
    },
    { dataDir, now: now + 2000 }
  );
  const resGlobal = applyInboxProposalDecision({
    dataDir,
    proposalId: propPrivToGlobal.id,
    decision: 'approved',
    targetKind: 'memory_global',
    workspaceRoot: wsDir,
    now: now + 2000
  });
  assert.equal(resGlobal.ok, true);
  assert.equal(resGlobal.targetKind, 'memory_global');
  const globalMems = listProjectMemories({ dataDir, scope: 'global' });
  const savedGlobal = globalMems.find((m) => m.title === '项目私有升格为全局记忆测试');
  assert.ok(savedGlobal);
  assert.equal(savedGlobal.workspaceHash, '');

  // 5) 非记忆类提案严禁覆盖为记忆类
  const propChecklist = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'checklist_item',
      title: '不可覆写类型的检查项',
      rationale: '测试非法覆盖拦截',
      draftPayload: { heading: '常规检查', item: '核对边界条件' }
    },
    { dataDir, now: now + 3000 }
  );
  const badOverride = applyInboxProposalDecision({
    dataDir,
    proposalId: propChecklist.id,
    decision: 'approved',
    targetKind: 'memory_global',
    workspaceRoot: wsDir,
    now: now + 3000
  });
  assert.equal(badOverride.ok, false);
  assert.equal(badOverride.reason, 'invalid_target_override');

  // 6) memory_stack 改选为 memory_private / memory_global 时必须清零残留 stackTag
  const propStackToPriv = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'memory_stack',
      title: '栈记忆降级为项目私有清零标签',
      rationale: '测试 stackTag 清零',
      draftPayload: { category: 'pitfall', stackTag: 'dotnet', guidance: '仅当前项目私有生效' }
    },
    { dataDir, now: now + 4000 }
  );
  const resStackToPriv = applyInboxProposalDecision({
    dataDir,
    proposalId: propStackToPriv.id,
    decision: 'approved',
    targetKind: 'memory_private',
    workspaceRoot: wsDir,
    now: now + 4000
  });
  assert.equal(resStackToPriv.ok, true);
  const savedPrivClean = listProjectMemories({ dataDir, scope: 'project_private', workspaceHash: wsHash })
    .find((m) => m.title === '栈记忆降级为项目私有清零标签');
  assert.ok(savedPrivClean);
  assert.equal(savedPrivClean.stackTag, '', '从 memory_stack 降级后不得残留 stackTag');

  // 7) 跨工作区覆盖：原提案带 hashA，审批传 wsB，应落盘 hashB 且绝不污染 hashA 的 workspace-meta.json
  const wsDirB = makeTempDir('tg-evo-scope-override-ws-b-');
  const wsHashB = computeWorkspaceHash(wsDirB, { requireExists: true });
  const propCrossWs = createInboxProposal(
    {
      workspaceHash: wsHash,
      targetKind: 'memory_global',
      title: '跨工作区定向落盘私有测试',
      rationale: '测试显式 workspaceRoot 优先级与元信息隔离',
      draftPayload: { category: 'pitfall', guidance: '应精确归属 wsDirB' }
    },
    { dataDir, now: now + 5000 }
  );
  const resCrossWs = applyInboxProposalDecision({
    dataDir,
    proposalId: propCrossWs.id,
    decision: 'approved',
    targetKind: 'memory_private',
    workspaceRoot: wsDirB,
    now: now + 5000
  });
  assert.equal(resCrossWs.ok, true);
  assert.equal(
    listProjectMemories({ dataDir, scope: 'project_private', workspaceHash: wsHashB }).some((m) => m.title === '跨工作区定向落盘私有测试'),
    true
  );
  assert.equal(
    listProjectMemories({ dataDir, scope: 'project_private', workspaceHash: wsHash }).some((m) => m.title === '跨工作区定向落盘私有测试'),
    false
  );
  const normWsDirB = normalizeWorkspaceRoot(wsDirB, { collapseWorktree: true, requireExists: true });
  assert.notEqual(readWorkspaceMeta(wsHash, { dataDir })?.workspaceRoot, normWsDirB, '不得污染原 hashA 的 workspace-meta');
  assert.equal(readWorkspaceMeta(wsHashB, { dataDir })?.workspaceRoot, normWsDirB);
});
