/**
 * 天工（TianGong）演进管道 P0 / P1 / P2 优化综合回归测试
 * - P0-1：minEvidenceSessions 下限锁定为 2
 * - P0-2：废除 R1 机械命令避坑提案 + isSameCommandTarget 按子命令与带值选项精准配对
 * - P1-3：fast_run_checks 失败子块独立拆解与归因，彻底隔离 [PASS] 噪声
 * - P1-4：scan.json relatedMemories 补齐 FTS5 语义召回并守住外部禁用隔离
 * - P1-5：semantic scopeHint:"global" 跨项目推荐落盘 + plugin 结构化版本待办与升级提醒
 * - P2-6：收件箱来源分层归类 + CLI 旧工作区私有记忆迁移/归档与对账一致性
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { runEvolutionCli } from '../src/cli/evolution-cli.mjs';
import {
  applyInboxProposalDecision,
  preflightInbox,
  runDeterministicMining,
  validateProposalInput
} from '../src/core/evolution-engine.mjs';
import { calibrateEvolutionPolicy, normalizeEvolutionPolicy } from '../src/core/evolution-policy.mjs';
import { attachEvolutionRun, importEvolutionReport, startEvolutionRun } from '../src/core/evolution-reports.mjs';
import { exportEvolveRound } from '../src/core/evolve-round-export.mjs';
import { scanWorkspaceEvolution } from '../src/core/evolution-scan.mjs';
import {
  createInboxProposal,
  getProjectMemoryById,
  insertFrictionSignals,
  listInboxProposals,
  listProjectMemories,
  openEvolutionDb,
  readMemoryIndex,
  refreshMemoryFtsInTx,
  searchMemoryIdsByFtsInTx,
  withEvolutionWriteTransaction
} from '../src/core/evolution-store.mjs';
import {
  collectFrictionSignalsOnce,
  extractBatchCheckSubBlocks,
  isSameCommandTarget
} from '../src/core/friction-collector.mjs';
import {
  archiveWorkspaceMemories,
  migrateWorkspaceMemories,
  reconcileMemoryFiles,
  saveMemory
} from '../src/core/memory-service.mjs';
import { approveRulePatch, previewRulePatch, undoRulePatch } from '../src/core/rule-patch.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

function makeTempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// =============================================================================
// P0-1 & P0-2：策略下限与命令目标精准配对
// =============================================================================

test('P0-1: minEvidenceSessions 下限锁定为 2，高批准率周校准仅下调信号触发数不降会话门槛', (t) => {
  const dataDir = makeTempDir(t, 'tg-p0-policy-');
  assert.equal(normalizeEvolutionPolicy({ minEvidenceSessions: 1 }).minEvidenceSessions, 2);
  assert.equal(normalizeEvolutionPolicy({ minEvidenceSessions: 0 }).minEvidenceSessions, 2);

  const baseNow = Date.parse('2026-12-01T00:00:00Z');
  withEvolutionWriteTransaction((db) => {
    for (let i = 0; i < 5; i += 1) {
      db.prepare(`
        INSERT INTO evolution_inbox(created_ms, workspace_hash, target_kind, title, rationale, evidence_json, draft_payload_json, dedupe_key, status, decided_ms)
        VALUES (?, 'ws-a', 'memory_private', ?, 'r', '{}', '{}', ?, 'approved', ?)
      `).run(baseNow - 2000 + i, `标题-${i}`, `dk-${i}`, baseNow - 1000 + i);
    }
  }, { dataDir, now: baseNow });

  const cal = calibrateEvolutionPolicy({ dataDir, now: baseNow + 1000 });
  assert.equal(cal.ok, true);
  assert.equal(cal.entry.extraction, 'lighter');
  assert.equal(cal.policy.projectSignals, 9);
  assert.equal(cal.policy.minEvidenceSessions, 2, 'lighter 不得把普通经验的 minEvidenceSessions 降到 1');
});

test('P0-2: isSameCommandTarget 跳过带值选项并严格区分脚本子命令与无定位参数的裸 flag', () => {
  // 脚本 CLI 子命令不同不得错配（根治 check-acceptance 与 grant-repair 错配）
  assert.equal(
    isSameCommandTarget(
      'node "dist/blueprint-cli.mjs" check-acceptance --workspace "d:/repo" --slice P1-S5 --compact',
      'node "dist/blueprint-cli.mjs" grant-repair --workspace "d:/repo" --slice P1-S4 --member fixer'
    ),
    false
  );
  // 同一脚本 CLI 相同子命令可正常配对
  assert.equal(
    isSameCommandTarget(
      'node "dist/blueprint-cli.mjs" check-acceptance --workspace "d:/repo" --slice P1-S5',
      'node "dist/blueprint-cli.mjs" check-acceptance --workspace "d:/repo" --slice P1-S5 --compact'
    ),
    true
  );
  // 单用途脚本切换选项名（--repo -> --workspace）仍可正常配对
  assert.equal(
    isSameCommandTarget(
      'node dist/hygiene-audit-cli.mjs --repo d:/repo',
      'node dist/hygiene-audit-cli.mjs --workspace d:/repo --git-diff'
    ),
    true
  );
  // 带值选项 -C 不得把目录当成子命令导致 git commit 与 git status 错配
  assert.equal(
    isSameCommandTarget('git -C d:/repo commit -m "init"', 'git -C d:/repo status'),
    false
  );
  assert.equal(
    isSameCommandTarget('git -C d:/repo commit -m "init"', 'git -C d:/repo commit -m "fix"'),
    true
  );
  // 带值选项前置（--workspace d:/repo / --workspace=d:/repo）不得遮蔽其后的脚本子命令
  assert.equal(
    isSameCommandTarget(
      'node "dist/blueprint-cli.mjs" --workspace "d:/repo" check-acceptance --slice P1-S5',
      'node "dist/blueprint-cli.mjs" --workspace "d:/repo" grant-repair --slice P1-S5'
    ),
    false
  );
  assert.equal(
    isSameCommandTarget(
      'node "dist/blueprint-cli.mjs" --workspace=d:/repo check-acceptance --slice P1-S5',
      'node "dist/blueprint-cli.mjs" check-acceptance --workspace d:/repo'
    ),
    true
  );
  // node -e 不得错配到任意脚本
  assert.equal(isSameCommandTarget('node -e "throw 1"', 'node dist/app.mjs'), false);
  assert.equal(isSameCommandTarget('node -e "throw 1"', 'node -e "console.log(1)"'), true);
});

// =============================================================================
// P1-3：fast_run_checks 失败子块拆解
// =============================================================================

test('P1-3: fast_run_checks 切分 [FAIL]/[TIMEOUT] 子块并彻底丢弃 [PASS] 测试文件噪声', (t) => {
  const dataDir = makeTempDir(t, 'tg-p1-batch-');
  const appDataDir = makeTempDir(t, 'tg-p1-batch-app-');
  const wsDir = makeTempDir(t, 'tg-p1-batch-ws-');
  const wsHash = workspaceHash(wsDir);
  const convId = 'conv-batch-split-1';
  const now = Date.now();

  const batchOut = [
    'Checks: 2/3 passed, 1 failed (wall: 120359ms)',
    '- [PASS 17633ms] typecheck (`pnpm typecheck`): > tsc --noEmit',
    '- [PASS 3517ms] locale-vitest (`pnpm exec vitest run tests/config/localeParity.test.ts`): 45 passed',
    '## [TIMEOUT] rust-count-tokens (120352ms)',
    '$ cargo test --manifest-path src-tauri/Cargo.toml --lib count_tokens',
    'Compiling cc-switch v4.0.59',
    'timeout exceeded while compiling'
  ].join('\n');

  const parsed = extractBatchCheckSubBlocks(batchOut, [
    { name: 'typecheck', command: 'pnpm typecheck' },
    { name: 'locale-vitest', command: 'pnpm exec vitest run tests/config/localeParity.test.ts' },
    { name: 'rust-count-tokens', command: 'cargo test --manifest-path src-tauri/Cargo.toml --lib count_tokens' }
  ]);
  assert.equal(parsed.isBatchFormat, true);
  assert.equal(parsed.passedBlocks.length, 2);
  assert.equal(parsed.failedBlocks.length, 1);
  assert.equal(parsed.failedBlocks[0].command, 'cargo test --manifest-path src-tauri/Cargo.toml --lib count_tokens');
  assert.equal(parsed.failedBlocks[0].output.includes('localeParity.test.ts'), false);

  // ## [FAIL] 详情 stdout 内嵌套 "- [PASS]" / "- [FAIL]" 行不得提前切块或产生虚假 pass 块
  const nestedOut = [
    'Checks: 0/1 passed, 1 failed (wall: 512ms)',
    '## [FAIL exit 1] unit-suite (510ms)',
    '$ node --test test/demo.test.mjs',
    '- [PASS] inner case 1',
    '- [FAIL] inner case 2: expected 1 to equal 2',
    '$ echo should stay inside stdout'
  ].join('\n');
  const nestedParsed = extractBatchCheckSubBlocks(nestedOut, [
    { name: 'unit-suite', command: 'node --test test/demo.test.mjs' }
  ]);
  assert.equal(nestedParsed.isBatchFormat, true);
  assert.equal(nestedParsed.passedBlocks.length, 0);
  assert.equal(nestedParsed.failedBlocks.length, 1);
  assert.equal(nestedParsed.failedBlocks[0].command, 'node --test test/demo.test.mjs');
  assert.ok(nestedParsed.failedBlocks[0].output.includes('- [PASS] inner case 1'));
  assert.ok(nestedParsed.failedBlocks[0].output.includes('- [FAIL] inner case 2'));
  assert.ok(nestedParsed.failedBlocks[0].output.includes('$ echo should stay inside stdout'));

  const logDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logDir, { recursive: true });
  const lines = [
    {
      step_index: 1,
      ts: now - 5000,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{
        id: 'call-batch-1',
        name: 'mcp_agy-fast_fast_run_checks',
        args: {
          cwd: wsDir,
          commands: [
            { name: 'typecheck', command: 'pnpm typecheck' },
            { name: 'locale-vitest', command: 'pnpm exec vitest run tests/config/localeParity.test.ts' },
            { name: 'rust-count-tokens', command: 'cargo test --manifest-path src-tauri/Cargo.toml --lib count_tokens' }
          ]
        }
      }]
    },
    {
      step_index: 2,
      ts: now - 4000,
      type: 'GENERIC',
      tool_call_id: 'call-batch-1',
      status: 'DONE',
      content: batchOut
    },
    // 随后单独用 run_command 运行 cargo test 成功，应精准配对为 cmd_fail_then_fix
    {
      step_index: 3,
      ts: now - 2000,
      type: 'PLANNER_RESPONSE',
      tool_calls: [{
        id: 'call-fix-1',
        name: 'run_command',
        args: { CommandLine: 'cargo test --manifest-path src-tauri/Cargo.toml --lib count_tokens' }
      }]
    },
    {
      step_index: 4,
      ts: now - 1000,
      type: 'GENERIC',
      tool_call_id: 'call-fix-1',
      status: 'DONE',
      content: 'Command exited with code 0\ntest result: ok. 12 passed; 0 failed;'
    }
  ];
  writeFileSync(join(logDir, 'transcript.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');

  const summariesDb = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
  try {
    summariesDb.exec('CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT)');
    summariesDb.prepare('INSERT INTO conversation_summaries (conversation_id, workspace_uris) VALUES (?, ?)')
      .run(convId, JSON.stringify([pathToFileURL(wsDir).href]));
  } finally {
    summariesDb.close();
  }

  const collected = collectFrictionSignalsOnce({ dataDir, appDataDir, now, skipIfLocked: false });
  assert.ok(collected.inserted >= 2, `应采集 cmd_fail 与 cmd_fail_then_fix，收到：${JSON.stringify(collected)}`);

  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const fails = db.prepare("SELECT target, payload_json FROM friction_signals WHERE signal_type = 'cmd_fail'").all();
    assert.equal(fails.length, 1);
    const p = JSON.parse(fails[0].payload_json);
    assert.equal(p.command, 'cargo test --manifest-path src-tauri/Cargo.toml --lib count_tokens');
    assert.equal(p.program, 'cargo');
    assert.notEqual(p.testFile, 'tests/config/localeParity.test.ts', '不得把已通过的 vitest 文件错归为 Rust 超时的失败测试文件');
    assert.equal(p.errorSummary.includes('localeParity'), false);

    const fixes = db.prepare("SELECT payload_json FROM friction_signals WHERE signal_type = 'cmd_fail_then_fix'").all();
    assert.equal(fixes.length, 1);
    const fp = JSON.parse(fixes[0].payload_json);
    assert.equal(fp.failedCommand, 'cargo test --manifest-path src-tauri/Cargo.toml --lib count_tokens');
    assert.equal(fp.successCommand, 'cargo test --manifest-path src-tauri/Cargo.toml --lib count_tokens');
  } finally {
    db.close();
  }

  // 同时验证：废除 R1 后，scan.json 仍能完整附带 fixes 证据，且确定性挖掘不直出机械提案
  const mining = runDeterministicMining({ dataDir, workspaceHash: wsHash, now, skipIfLocked: false });
  assert.equal('r1' in mining, false);
  assert.equal(listInboxProposals({ dataDir, workspaceHash: wsHash }).length, 0);

  const scan = scanWorkspaceEvolution({ dataDir, appDataDir, workspaceRoot: wsDir, now, issueTicket: false });
  const cargoCluster = scan.clusters.find((c) => c.type === 'cmd_fail');
  assert.ok(cargoCluster, 'scan 应保留 cargo 超时失败簇');
  assert.equal(cargoCluster.fixes?.length, 1, 'scan 应把 cmd_fail_then_fix 作为 fixes 证据呈现给 /evolve');
});

// =============================================================================
// P1-4：scan.json relatedMemories FTS5 语义召回
// =============================================================================

test('P1-4: scan.json 为无显式触发器的全局记忆补充 FTS5 语义召回，且不破坏导出与 covered 判定', (t) => {
  const dataDir = makeTempDir(t, 'tg-p1-fts-');
  const appDataDir = makeTempDir(t, 'tg-p1-fts-app-');
  const wsDir = makeTempDir(t, 'tg-p1-fts-ws-');
  const wsHash = workspaceHash(wsDir);
  const now = Date.now();

  // 写入一条 triggers=[] 的全局记忆（模拟真实全局 #199）
  const pGlobal = createInboxProposal({
    workspaceHash: '',
    targetKind: 'memory_global',
    title: '非 Swarm 中大型改动提交前须派独立只读审查',
    rationale: '防止提交前门禁拦截',
    draftPayload: {
      category: 'workflow',
      memoryType: 'lesson',
      title: '非 Swarm 中大型改动提交前须派独立只读审查',
      guidance: '非 Swarm 中大型实质改动在 git commit 前必须派独立只读审查员完成日常审查盲审。',
      why: '避免未审直接提交触发拦截',
      howToApply: '中大型改动提交前派 research 只读盲审',
      triggers: []
    }
  }, { dataDir, now: now - 10_000, skipIfLocked: false });
  const approved = applyInboxProposalDecision({
    dataDir,
    proposalId: pGlobal.id,
    decision: 'approved',
    now: now - 9_000,
    skipIfLocked: false
  });
  assert.equal(approved.ok, true);

  // 插入 2 个不同会话的 daily_review_before_commit 门禁拦截信号
  insertFrictionSignals([
    {
      uid: 'gi-1',
      ts: now - 3000,
      workspaceHash: wsHash,
      conversationId: 'conv-gi-1',
      signalType: 'gate_intercept',
      target: 'daily_review_before_commit',
      payload: { rule: 'daily_review_before_commit', reason: '未完成提交前日常审查' }
    },
    {
      uid: 'gi-2',
      ts: now - 2000,
      workspaceHash: wsHash,
      conversationId: 'conv-gi-2',
      signalType: 'gate_intercept',
      target: 'daily_review_before_commit',
      payload: { rule: 'daily_review_before_commit', reason: '未完成提交前日常审查' }
    }
  ], { dataDir, now });

  const exported = exportEvolveRound({ dataDir, appDataDir, workspaceRoot: wsDir, now });
  assert.equal(exported.ok, true);
  const scan = JSON.parse(readFileSync(exported.scanFile, 'utf8'));
  const cluster = scan.clusters.find((c) => c.key === 'gate_intercept:daily_review_before_commit');
  assert.ok(cluster);
  const semanticHit = cluster.relatedMemories.find((m) => m.memoryId === approved.memoryId);
  assert.ok(semanticHit, '无 triggers 的全局审查记忆应经 FTS5 出现在 relatedMemories 中');
  assert.equal(semanticHit.matchKind, 'semantic_fts');
  assert.deepEqual(semanticHit.recurrences, []);
  assert.equal(semanticHit.recurrenceCount, 0);

  const topic = scan.topics.find((tp) => tp.topicKey === 'gate_intercept:daily_review_before_commit');
  assert.ok(topic.memoryIds.includes(approved.memoryId), '导出主题的 memoryIds 应包含语义召回记忆编号');
  assert.equal(topic.covered, undefined, '纯语义参考召回不得把未归因主题误标为已覆盖');

  // 注入 8 条同关键词的未发布 stack 记忆与禁用外部记忆并刷入 FTS，验证：(1) 不会泄露进召回，(2) 不会占满 LIMIT 6 饿死合法全局记忆
  withEvolutionWriteTransaction((db) => {
    for (let i = 0; i < 8; i += 1) {
      const inserted = db.prepare(`
        INSERT INTO project_memories(
          created_ms, updated_ms, workspace_hash, scope, stack_tag, category, title, guidance, why, how_to_apply,
          source_type, external_ref, external_state, status, tier, pinned, confidence,
          memory_type, file_path, content_hash
        ) VALUES (?, ?, '', ?, ?, 'workflow', ?, ?, 'w', 'h', ?, ?, ?, 'active', 'T1', 1, 0.9, 'lesson', '', '')
      `).run(
        now - 500 + i,
        now - 500 + i,
        i < 4 ? 'stack' : 'global',
        i < 4 ? 'dotnet' : '',
        `隐藏干扰日常审查-${i}`,
        '非 Swarm 中大型实质改动提交前日常审查 daily_review_before_commit',
        i < 4 ? 'native' : 'external',
        i < 4 ? '' : `claude:hidden-${i}`,
        i < 4 ? '' : 'disabled'
      );
      refreshMemoryFtsInTx(db, Number(inserted.lastInsertRowid));
    }
  }, { dataDir, now });
  const exported2 = exportEvolveRound({ dataDir, appDataDir, workspaceRoot: wsDir, now: now + 500 });
  assert.equal(exported2.ok, true);
  const scan2 = JSON.parse(readFileSync(exported2.scanFile, 'utf8'));
  const cluster2 = scan2.clusters.find((c) => c.key === 'gate_intercept:daily_review_before_commit');
  assert.ok(cluster2.relatedMemories.some((m) => m.memoryId === approved.memoryId), '大量隐藏/禁用记忆不得占满 LIMIT 饿死合法记忆');
  assert.equal(cluster2.relatedMemories.some((m) => m.title.startsWith('隐藏干扰日常审查-')), false);

  // 验证无 memories_fts 表时 LIKE 降级路径同样支持 allowedIds 精准过滤
  const likeDb = openEvolutionDb({ dataDir, readOnly: false });
  try {
    likeDb.exec('DROP TABLE IF EXISTS memories_fts');
    const likeHits = searchMemoryIdsByFtsInTx(likeDb, {
      workspaceHash: wsHash,
      query: '日常审查',
      limit: 6,
      allowedIds: [approved.memoryId]
    });
    assert.deepEqual(likeHits.map((h) => h.id), [approved.memoryId]);
    const likeEmpty = searchMemoryIdsByFtsInTx(likeDb, {
      workspaceHash: wsHash,
      query: '日常审查',
      limit: 6,
      allowedIds: []
    });
    assert.deepEqual(likeEmpty, []);
  } finally {
    likeDb.close();
  }
});

// =============================================================================
// P1-5：semantic scopeHint:"global" + plugin 版本化结构待办
// =============================================================================

test('P1-5a: semantic 回合支持 scopeHint:"global" 审批升格为全局记忆，同时维持普通报告范围锁', (t) => {
  const dataDir = makeTempDir(t, 'tg-p1-scope-');
  const appDataDir = makeTempDir(t, 'tg-p1-scope-app-');
  const wsDir = makeTempDir(t, 'tg-p1-scope-ws-');
  const pluginRoot = makeTempDir(t, 'tg-p1-scope-plugin-');
  const wsHash = workspaceHash(wsDir);
  const now = Date.now();
  writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'tiangong', version: '1.5.0' }), 'utf8');

  // validateProposalInput 拒绝非 memory_private 或非法值的 scopeHint
  assert.equal(validateProposalInput({
    targetKind: 'memory_shared',
    title: '非法 scopeHint',
    draftPayload: { title: '非法 scopeHint', guidance: '正文', scopeHint: 'global' }
  }).ok, false);
  assert.equal(validateProposalInput({
    targetKind: 'memory_private',
    title: '非法 scopeHint 值',
    draftPayload: { title: '非法 scopeHint 值', guidance: '正文', scopeHint: 'shared' }
  }).ok, false);

  // 插入跨 2 会话的真实命令失败信号，走完整 export -> importEvolutionReport -> approve
  insertFrictionSignals([
    {
      uid: 'sh-1',
      ts: now - 4000,
      workspaceHash: wsHash,
      conversationId: 'conv-sh-1',
      signalType: 'cmd_fail',
      target: 'node dist/relay-cli.mjs reconcile',
      fingerprint: 'fp-mcp-identity',
      payload: { command: 'node dist/relay-cli.mjs reconcile', errorSummary: 'BLUEPRINT_OWNER_MISMATCH' }
    },
    {
      uid: 'sh-2',
      ts: now - 3000,
      workspaceHash: wsHash,
      conversationId: 'conv-sh-2',
      signalType: 'cmd_fail',
      target: 'node dist/relay-cli.mjs reconcile',
      fingerprint: 'fp-mcp-identity',
      payload: { command: 'node dist/relay-cli.mjs reconcile', errorSummary: 'BLUEPRINT_OWNER_MISMATCH' }
    },
    {
      uid: 'sh-3',
      ts: now - 2500,
      workspaceHash: wsHash,
      conversationId: 'conv-sh-1',
      signalType: 'cmd_fail',
      target: 'dotnet build',
      fingerprint: 'fp-proj-only',
      payload: { command: 'dotnet build', errorSummary: 'local db port busy' }
    },
    {
      uid: 'sh-4',
      ts: now - 2000,
      workspaceHash: wsHash,
      conversationId: 'conv-sh-2',
      signalType: 'cmd_fail',
      target: 'dotnet build',
      fingerprint: 'fp-proj-only',
      payload: { command: 'dotnet build', errorSummary: 'local db port busy' }
    }
  ], { dataDir, now });

  const round = exportEvolveRound({ dataDir, appDataDir, workspaceRoot: wsDir, now });
  assert.equal(round.ok, true);
  const scan = JSON.parse(readFileSync(round.scanFile, 'utf8'));
  const tTool = scan.topics.find((tp) => tp.topicKey.includes('fp-mcp-identity'));
  const tProj = scan.topics.find((tp) => tp.topicKey.includes('fp-proj-only'));
  assert.ok(tTool && tProj, `topics=${JSON.stringify(scan.topics.map((tp) => tp.topicKey))}`);

  const started = startEvolutionRun({
    dataDir,
    runDir: round.runDir,
    kind: 'semantic',
    workspaceHash: wsHash,
    topics: scan.topics,
    now
  });
  assert.ok(started.runId > 0, `startEvolutionRun failed: ${JSON.stringify(started)}`);
  attachEvolutionRun({
    dataDir,
    runId: started.runId,
    conversationId: 'conv-evolve-runner-1',
    now
  });

  const reportFile = join(round.runDir, 'proposals.json');
  writeFileSync(reportFile, JSON.stringify({
    runId: started.runId,
    decisions: [
      { topicKey: tTool.topicKey, verdict: 'accepted', reason: '跨会话 MCP 缺宿主会话身份', proposalIndexes: [0] },
      { topicKey: tProj.topicKey, verdict: 'accepted', reason: '项目本地测试端口约定', proposalIndexes: [1] }
    ],
    proposals: [
      {
        targetKind: 'memory_private',
        title: '天工会话敏感 CLI 须用原生 run_command',
        rationale: '宿主级 MCP 子进程不继承会话身份，跨项目通用',
        draftPayload: {
          title: '天工会话敏感 CLI 须用原生 run_command',
          guidance: '调用依赖宿主会话身份的 relay-cli 或 blueprint-cli 时须用原生 run_command。',
          memoryType: 'lesson',
          category: 'workflow',
          why: '2026-12-20 跨 2 会话验证 MCP 子进程缺失会话身份',
          howToApply: '执行 relay-cli 或 blueprint-cli 写操作前改用原生 run_command',
          scopeHint: 'global',
          scopeReason: '属 Antigravity 与天工通用工具约束，建议审批时升格为全局记忆'
        }
      },
      {
        targetKind: 'memory_private',
        title: '本项目 dotnet test 使用独立隔离端口',
        rationale: '仅本项目的测试数据库端口约定',
        draftPayload: {
          title: '本项目 dotnet test 使用独立隔离端口',
          guidance: '运行本项目 dotnet test 时使用独立隔离端口避免冲突。',
          memoryType: 'lesson',
          category: 'testing',
          why: '2026-12-20 跨 2 会话发生测试端口冲突',
          howToApply: '执行 dotnet test 前确认测试端口空闲'
        }
      }
    ]
  }, null, 2), 'utf8');

  const imp = importEvolutionReport({
    dataDir,
    appDataDir,
    pluginRoot,
    runId: started.runId,
    file: reportFile,
    workspaceRoot: wsDir,
    now: now + 1000
  });
  assert.equal(imp.ok, true, imp.error);
  const pending = listInboxProposals({ dataDir, workspaceHash: wsHash, status: 'pending' });
  const hinted = pending.find((p) => p.draftPayload?.scopeHint === 'global');
  const normal = pending.find((p) => !p.draftPayload?.scopeHint);
  assert.ok(hinted && normal);

  // 无 scopeHint 的普通报告提案仍禁止改写为 memory_global
  const blockedPromote = applyInboxProposalDecision({
    dataDir,
    proposalId: normal.id,
    decision: 'approved',
    targetKind: 'memory_global',
    workspaceRoot: wsDir,
    now: now + 2000,
    skipIfLocked: false
  });
  assert.equal(blockedPromote.ok, false);
  assert.equal(blockedPromote.reason, 'scope_mismatch');

  // 带 scopeHint:'global' 的报告提案允许直接批准升格为全局记忆
  const promoted = applyInboxProposalDecision({
    dataDir,
    proposalId: hinted.id,
    decision: 'approved',
    targetKind: 'memory_global',
    workspaceRoot: wsDir,
    now: now + 2000,
    skipIfLocked: false
  });
  assert.equal(promoted.ok, true, promoted.error);
  assert.equal(promoted.targetKind, 'memory_global');
  const globalMem = getProjectMemoryById(promoted.memoryId, { dataDir });
  assert.equal(globalMem.scope, 'global');
  assert.equal(globalMem.workspaceHash, '');

  // 已按 memory_global 升格批准后的相同重发应幂等返回 already_decided
  const retryPromoted = applyInboxProposalDecision({
    dataDir,
    proposalId: hinted.id,
    decision: 'approved',
    targetKind: 'memory_global',
    workspaceRoot: wsDir,
    now: now + 2500,
    skipIfLocked: false
  });
  assert.equal(retryPromoted.ok, true);
  assert.equal(retryPromoted.skipped, true);
  assert.equal(retryPromoted.reason, 'already_decided');
  assert.equal(retryPromoted.targetKind, 'memory_global');
});

test('P1-5b: plugin 待办自动记录发现版本、升级后在预检与预览中给出轻量提醒，且不依赖 rules/AGENTS.md', (t) => {
  const dataDir = makeTempDir(t, 'tg-p1-plugin-');
  const pluginRoot = makeTempDir(t, 'tg-p1-plugin-root-');
  writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'tiangong', version: '1.4.0' }), 'utf8');

  // 故意不创建 rules/AGENTS.md，验证 plugin 待办完全脱离旧假 diff 机制
  const created = createInboxProposal({
    workspaceHash: '',
    targetKind: 'rule_patch',
    title: '演进采集器待办：过滤预检噪声',
    rationale: '结构化开发待办测试',
    draftPayload: { target: 'plugin', text: '过滤 blueprint-cli check-acceptance 预检非零退出噪声。' }
  }, { dataDir, pluginRoot, skipIfLocked: false });
  assert.ok(created.id > 0);

  const [item] = listInboxProposals({ dataDir, proposalId: created.id });
  assert.equal(item.draftPayload.pluginVersion, '1.4.0', '入箱时应自动记录发现时的插件版本');

  // 同版本时无过时提醒
  const sameCheck = preflightInbox([item], { dataDir, pluginRoot }).get(item.id);
  assert.equal(sameCheck.state, 'ready');
  assert.equal(sameCheck.pluginUpgradeNotice, undefined);

  // 模拟插件升级至 1.6.0
  writeFileSync(join(pluginRoot, 'plugin.json'), JSON.stringify({ name: 'tiangong', version: '1.6.0' }), 'utf8');
  const upgradedCheck = preflightInbox([item], { dataDir, pluginRoot }).get(item.id);
  assert.equal(upgradedCheck.state, 'ready', '升级提醒为非阻断轻提示');
  assert.match(upgradedCheck.pluginUpgradeNotice, /1\.4\.0.*1\.6\.0/);

  const prev = previewRulePatch({ dataDir, pluginRoot, proposalId: item.id });
  assert.equal(prev.ok, true, prev.reason);
  assert.equal(prev.versionOutdated, true);
  assert.equal(prev.diff.includes('@@ -'), false);
  assert.match(prev.diff, /发现时插件版本：v1\.4\.0/);

  const approved = approveRulePatch({ dataDir, pluginRoot, proposalId: item.id, approvalHash: prev.approvalHash });
  assert.equal(approved.status, 'exported');
  assert.equal(existsSync(approved.outputPath), true);

  const undone = undoRulePatch({ dataDir, pluginRoot, proposalId: item.id });
  assert.equal(undone.status, 'undone');
  assert.equal(existsSync(approved.outputPath), false);
});

// =============================================================================
// P2-6b：CLI 旧工作区私有记忆迁移与归档
// =============================================================================

test('P2-6b: CLI migrate-workspace 与 archive-workspace 保持文件、DB、T3 守卫、对账与索引全链路一致', async (t) => {
  const dataDir = makeTempDir(t, 'tg-p2-cli-');
  const oldWs = makeTempDir(t, 'tg-p2-old-ws-');
  const newWs = makeTempDir(t, 'tg-p2-new-ws-');
  const oldHash = workspaceHash(oldWs);
  const newHash = workspaceHash(newWs);
  const now = Date.now();

  // 在旧工作区写入 2 条记忆（1 条普通、1 条同名冲突），以及目标工作区 1 条同名记忆
  const m1 = saveMemory({
    scope: 'project',
    workspaceRoot: oldWs,
    type: 'lesson',
    title: '数据库查询先查表结构',
    body: '对 fde_dt 写手工 SQL 前先核实精确列名。',
    why: '避免猜错列名',
    howToApply: '写 psql 前先查迁移或完整表定义'
  }, { dataDir, now });
  assert.equal(m1.ok, true);

  const m2 = saveMemory({
    scope: 'project',
    workspaceRoot: oldWs,
    type: 'project',
    title: '同名测试约束',
    body: '来自旧工作区的同名约束说明。',
    why: '测试重名冲突策略',
    howToApply: '迁移时按 on-conflict 处理'
  }, { dataDir, now: now + 100 });
  assert.equal(m2.ok, true);

  const mNewDup = saveMemory({
    scope: 'project',
    workspaceRoot: newWs,
    type: 'project',
    title: '同名测试约束',
    body: '目标工作区已存在的同名记忆。',
    why: '目标工作区既有版本',
    howToApply: '保留目标工作区既有版本'
  }, { dataDir, now: now + 200 });
  assert.equal(mNewDup.ok, true);

  const oldFileBefore = getProjectMemoryById(m1.id, { dataDir }).filePath;
  assert.ok(oldFileBefore && existsSync(oldFileBefore));

  // 删除旧目录，验证仅凭 16 位哈希即可完成 dry-run 与真实迁入
  rmSync(oldWs, { recursive: true, force: true });

  // 1) dry-run 预览（默认 on-conflict=skip）
  let dryOut = '';
  const dryExit = await runEvolutionCli(
    ['migrate-workspace', '--from', oldHash, '--to', newWs, '--dry-run', '--data-dir', dataDir, '--json'],
    { dataDir, stdout: (s) => { dryOut += s; } }
  );
  assert.equal(dryExit, 0);
  const dryRes = JSON.parse(dryOut);
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.counts.migrated, 1);
  assert.equal(dryRes.counts.skipped, 1);
  assert.equal(dryRes.skipped[0].reason, 'title_conflict');
  assert.equal(getProjectMemoryById(m1.id, { dataDir }).workspaceHash, oldHash, 'dry-run 不得改动库');

  // 2) 真实迁移（--on-conflict skip）：仅迁 m1，m2 留在旧工作区
  let migOut = '';
  const migExit = await runEvolutionCli(
    ['migrate-workspace', '--from', oldHash, '--to', newWs, '--on-conflict', 'skip', '--data-dir', dataDir, '--json'],
    { dataDir, stdout: (s) => { migOut += s; } }
  );
  assert.equal(migExit, 0, migOut);
  const migRes = JSON.parse(migOut);
  assert.equal(migRes.ok, true);
  assert.equal(migRes.counts.migrated, 1);
  assert.equal(migRes.counts.skipped, 1);

  const movedM1 = getProjectMemoryById(m1.id, { dataDir });
  assert.equal(movedM1.workspaceHash, newHash);
  assert.ok(movedM1.filePath && existsSync(movedM1.filePath));
  assert.equal(existsSync(oldFileBefore), false, '旧目录源文件应已清理防止对账复活幽灵');

  // 核对新工作区 memory-index.json 已含迁入记忆，且对账不会复活旧文件
  const newIdx = readMemoryIndex(newHash, { dataDir });
  assert.ok(newIdx.entries.some((e) => e.id === m1.id));
  const recAfterMigrate = reconcileMemoryFiles({ dataDir, now: now + 1000 });
  assert.equal(recAfterMigrate.added, 0, '迁移后对账不得把旧目录残留误判为新增');

  // 3) 对旧工作区剩余的 m2 执行 archive-workspace
  const m2OldFile = getProjectMemoryById(m2.id, { dataDir }).filePath;
  assert.ok(m2OldFile && existsSync(m2OldFile));
  let archOut = '';
  const archExit = await runEvolutionCli(
    ['archive-workspace', '--from', oldHash, '--reason', '旧目录已废弃', '--data-dir', dataDir, '--json'],
    { dataDir, stdout: (s) => { archOut += s; } }
  );
  assert.equal(archExit, 0);
  const archRes = JSON.parse(archOut);
  assert.equal(archRes.ok, true);
  assert.equal(archRes.counts.archived, 1);
  assert.equal(getProjectMemoryById(m2.id, { dataDir }).status, 'archived');
  assert.equal(existsSync(m2OldFile), false, '归档后旧记忆文件应已清理');
  assert.equal(listProjectMemories({ dataDir, workspaceHash: oldHash, status: 'active' }).length, 0);

  // 归档后再执行 on-conflict=rename 测试（另建一条验证 rename 分支）
  const extraWs = makeTempDir(t, 'tg-p2-extra-ws-');
  const mRename = saveMemory({
    scope: 'project',
    workspaceRoot: extraWs,
    type: 'project',
    title: '同名测试约束',
    body: '待自动重命名迁入的同名约束。',
    why: '验证 rename 分支',
    howToApply: '验证重命名后缀'
  }, { dataDir, now: now + 2000 });
  assert.equal(mRename.ok, true);
  const renRes = migrateWorkspaceMemories({
    fromWorkspace: extraWs,
    toWorkspaceRoot: newWs,
    onConflict: 'rename'
  }, { dataDir, now: now + 2100, skipIfLocked: false });
  assert.equal(renRes.ok, true);
  assert.equal(renRes.counts.migrated, 1);
  assert.equal(renRes.migrated[0].renamed, true);
  assert.match(renRes.migrated[0].newTitle, /同名测试约束（迁移自 /);

  // 校验 migrate-workspace 与 archive-workspace 对硬档守卫（T3/T4）的双重跳过保护，防止破坏已签名 permit
  const hardWs = makeTempDir(t, 'tg-p2-hard-ws-');
  const hardHash = workspaceHash(hardWs);
  const mHard = saveMemory({
    scope: 'project',
    workspaceRoot: hardWs,
    type: 'lesson',
    title: '硬档保护测试',
    body: '验证 migrate/archive-workspace 不破坏硬档命令守卫与 permit 签名。',
    why: '保护硬档守卫一致性',
    howToApply: '迁移与归档均自动跳过硬档'
  }, { dataDir, now: now + 2200 });
  withEvolutionWriteTransaction((db) => {
    db.prepare("UPDATE project_memories SET tier = 'T3' WHERE id = ?").run(mHard.id);
    db.prepare('INSERT OR REPLACE INTO schema_meta(key, value) VALUES (?, ?)')
      .run(`command_guard:${mHard.id}`, JSON.stringify({ workspaceHash: hardHash, pattern: 'psql -d fde_dt', mode: 'warn' }));
  }, { dataDir, now: now + 2300 });

  const hardMigDry = migrateWorkspaceMemories({ fromWorkspace: hardWs, toWorkspaceRoot: newWs, dryRun: true }, { dataDir, now: now + 2350 });
  assert.equal(hardMigDry.ok, true);
  assert.equal(hardMigDry.counts.migrated, 0);
  assert.equal(hardMigDry.counts.skipped, 1);
  assert.equal(hardMigDry.skipped[0].reason, 'hard_tier_guard');

  const hardMig = migrateWorkspaceMemories({ fromWorkspace: hardWs, toWorkspaceRoot: newWs }, { dataDir, now: now + 2360, skipIfLocked: false });
  assert.equal(hardMig.ok, true);
  assert.equal(hardMig.counts.migrated, 0);
  assert.equal(hardMig.counts.skipped, 1);
  assert.equal(hardMig.skipped[0].reason, 'hard_tier_guard');
  assert.equal(getProjectMemoryById(mHard.id, { dataDir }).workspaceHash, hardHash, '硬档记忆不得被迁离原工作区');
  const guardStillIntact = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const gv = JSON.parse(guardStillIntact.prepare('SELECT value FROM schema_meta WHERE key = ?').get(`command_guard:${mHard.id}`).value);
    assert.equal(gv.workspaceHash, hardHash, '硬档 command_guard 元数据必须保持原绑定');
  } finally {
    guardStillIntact.close();
  }

  const hardArch = archiveWorkspaceMemories({ fromWorkspace: hardWs }, { dataDir, now: now + 2400, skipIfLocked: false });
  assert.equal(hardArch.ok, true);
  assert.equal(hardArch.counts.archived, 0);
  assert.equal(hardArch.counts.skipped, 1);
  assert.equal(hardArch.skipped[0].reason, 'hard_tier_guard');
});
