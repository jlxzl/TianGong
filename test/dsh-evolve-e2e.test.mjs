/**
 * 真实链路：创建回合 → 固化响应写提案 → 导入收件箱 → 二次回收幂等。
 *
 * 让 `runSemanticEvolution` 完整跑一遍（扫描线索 → 导出证据 → 登记 → 提示词 → 执行器 → 导入 → 收尾），
 * 执行器用确定性响应扮演模型、只读 scan.json 拿许可主题。验证的是链路与文件契约，不是模型输出质量。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getEvolveRunsRoot } from '../src/core/evolve-workspace.mjs';
import { completeSemanticRound, runSemanticEvolution } from '../src/hosts/dsh/evolution-semantic.mjs';
import { insertFrictionSignals, listInboxProposals } from '../src/core/evolution-store.mjs';
import { createRuntime } from '../src/hosts/dsh/runtime.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';

const QUOTE = '以后每次汇报都先给结论';

/** 固化响应：只读 scan.json 拿许可主题，按报告契约写出 decisions 与 proposals。 */
function deterministicModel(seen) {
  return async ({ runDir, runId }) => {
    seen.push({ runDir, runId });
    const scan = JSON.parse(readFileSync(join(runDir, 'scan.json'), 'utf8'));
    assert.ok(Array.isArray(scan.topics) && scan.topics.length > 0, 'scan.json 必须列出许可主题');
    const decisions = [];
    const proposals = [];
    for (const topic of scan.topics) {
      const targets = Array.isArray(topic.allowedTargets) ? topic.allowedTargets : [];
      if (targets.length === 0) {
        decisions.push({ topicKey: topic.topicKey, verdict: 'discarded', reason: '没有可落地的目标' });
        continue;
      }
      decisions.push({
        topicKey: topic.topicKey,
        verdict: 'accepted',
        reason: '三个独立会话重复出现同一要求',
        proposalIndexes: [proposals.length]
      });
      proposals.push({
        targetKind: targets[0],
        title: QUOTE,
        rationale: '三个会话都要求先给结论',
        draftPayload: {
          title: QUOTE,
          guidance: '汇报时先给结论，再列验证结果与依据。',
          category: 'feedback',
          memoryType: 'feedback',
          why: '方便快速确认结果',
          howToApply: '本项目汇报与收尾时'
        }
      });
    }
    writeFileSync(join(runDir, 'proposals.json'), JSON.stringify({ runId, decisions, proposals }, null, 2), 'utf8');
    // 绑定会话：真实执行器跑完会把执行会话编号交回，导入阶段据此核对来源。
    return { ok: true, model: 'deterministic-fixture', conversationId: 'dsh-evolve-session-1' };
  };
}

test('真实链路：一轮语义提炼从线索扫描跑到收件箱，再回收同一回合不重复入箱', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-evolve-e2e-'));
  const workspace = join(root, 'workspace');
  const dataDir = join(root, 'data');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(workspace, 'README.md'), '# 合成项目\n');
  const at = Date.parse('2026-12-14T12:00:00Z');
  const wsHash = workspaceHash(workspace);
  insertFrictionSignals([
    { uid: 'e2e-1', ts: at - 3000, conversationId: 's-1', workspaceHash: wsHash, signalType: 'user_feedback', payload: { category: 'instruction', quote: QUOTE } },
    { uid: 'e2e-2', ts: at - 2000, conversationId: 's-2', workspaceHash: wsHash, signalType: 'user_feedback', payload: { category: 'instruction', quote: QUOTE } },
    { uid: 'e2e-3', ts: at - 1000, conversationId: 's-3', workspaceHash: wsHash, signalType: 'user_feedback', payload: { category: 'instruction', quote: QUOTE } }
  ], { dataDir, now: at });

  // 隔离辅助把 TIANGONG_HOME_PER_DATA_DIR 设成 1 时，共享库解析到 <dataDir>/.tiangong-home；
  // 这里按同一口径断言隔离落点，且不使用宿主的真实 tiangongHome 覆盖。
  const runtime = createRuntime({ dataDir, workspace }, { version: '0.25.5' });
  const runsRoot = getEvolveRunsRoot({ dataDir });
  try {
    // 门禁：回合目录必须落在本测试的临时天工库里，绝不能写进真实 ~/.tiangong。
    const effectiveHome = resolveTiangongHomeForData({ dataDir });
    assert.ok(effectiveHome.startsWith(root), `回合根必须来自临时天工库，实际 ${effectiveHome}`);
    assert.ok(runsRoot.startsWith(root), `回合目录必须位于临时目录内，实际 ${runsRoot}`);
    const seen = [];
    const result = await runSemanticEvolution(runtime, {
      workspaceRoot: workspace,
      now: at,
      runAgent: deterministicModel(seen)
    });

    const brief = {
      ok: result.ok,
      stage: result.stage,
      reason: result.reason,
      error: result.error,
      accepted: result.accepted,
      runId: result.runId
    };
    assert.equal(result.ok, true, `回合应成功：${JSON.stringify(brief)}`);
    assert.equal(seen.length, 1, '执行器应被调用一次');
    assert.ok(result.runId > 0, '应解析出回合编号');
    assert.ok(Number(result.accepted) > 0, '至少应采纳一条提案');

    const dirs = existsSync(runsRoot) ? readdirSync(runsRoot) : [];
    assert.equal(dirs.length, 1, `应有且只有一个回合目录，实际 ${dirs.length}`);

    const inbox = listInboxProposals({ dataDir, status: 'pending', limit: 20 });
    assert.ok(inbox.length > 0, '导入成功后收件箱应有提案');
    assert.ok(inbox.some((item) => String(item.title || '').includes('先给结论')), '收件箱应包含本轮提案');

    // 同一回合重复回收（沿用同一个 runDir/runId）：幂等，不重复入箱。
    const before = inbox.length;
    const replayed = await completeSemanticRound(runtime, {
      runDir: result.runDir,
      runId: result.runId,
      now: at + 1000
    });
    assert.equal(replayed.ok, true, `同一回合回收应成功：${JSON.stringify({ reason: replayed.reason, error: replayed.error })}`);
    assert.equal(replayed.replayed, true, '同一回合二次回收应标记 replayed');
    const after = listInboxProposals({ dataDir, status: 'pending', limit: 20 });
    assert.equal(after.length, before, `二次回收不得重复入箱，实际 ${after.length} vs ${before}`);
    const dirsAfter = existsSync(runsRoot) ? readdirSync(runsRoot) : [];
    assert.equal(dirsAfter.length, 1, '二次回收不得新建回合目录');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
