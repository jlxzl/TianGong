#!/usr/bin/env node
/**
 * 真模型语义提炼 · 第二阶段：回收真实模型写出的 proposals.json 并导入收件箱。
 *
 * 参数：--root <阶段一打印的临时根>
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

async function main() {
  const args = process.argv.slice(2);
  const rootIndex = args.indexOf('--root');
  const root = rootIndex >= 0 ? args[rootIndex + 1] : '';
  if (!root) throw new Error('缺少 --root');

  const dataDir = join(root, 'data');
  const home = join(root, 'tiangong-home');
  const workspace = join(root, 'workspace');
  process.env.TIANGONG_HOME = home;
  delete process.env.TIANGONG_HOME_PER_DATA_DIR;
  delete process.env.PLUGIN_DATA;

  const { completeSemanticRound } = await import('../src/hosts/dsh/evolution-semantic.mjs');
  const { createRuntime } = await import('../src/hosts/dsh/runtime.mjs');
  const { listInboxProposals } = await import('../src/core/evolution-store.mjs');
  const { getEvolveRunsRoot } = await import('../src/core/evolve-workspace.mjs');

  const runsRoot = getEvolveRunsRoot({ dataDir });
  const { readdirSync } = await import('node:fs');
  const dirs = existsSync(runsRoot) ? readdirSync(runsRoot) : [];
  if (dirs.length !== 1) {
    process.stdout.write(`[real-evolve] 回合目录应为 1 个，实际 ${dirs.length}\n`);
    process.exitCode = 1;
    return;
  }
  const runDir = join(runsRoot, dirs[0]);
  const proposalsPath = join(runDir, 'proposals.json');
  process.stdout.write(`[real-evolve] 回合目录：${runDir}\n`);
  process.stdout.write(`[real-evolve] proposals.json：${existsSync(proposalsPath) ? '存在' : '缺失'}\n`);
  if (existsSync(proposalsPath)) {
    const text = readFileSync(proposalsPath, 'utf8');
    process.stdout.write(`[real-evolve] 预览：${text.replace(/\s+/g, ' ').slice(0, 300)}\n`);
  }

  const runtime = createRuntime({ dataDir, tiangongHome: home, workspace }, { version: '0.25.5' });
  const completed = await completeSemanticRound(runtime, { runDir, runId: 1, result: { conversationId: process.env.REAL_EVOLVE_CONVERSATION || 'real-evolve-session-1', ok: true } });
  const brief = {
    ok: completed.ok,
    stage: completed.stage,
    reason: completed.reason,
    accepted: completed.accepted,
    deduplicated: completed.deduplicated,
    rejected: completed.rejected,
    error: completed.error
  };
  process.stdout.write(`[real-evolve] 导入结果：${JSON.stringify(brief)}\n`);

  const inbox = listInboxProposals({ dataDir, status: 'pending', limit: 20 });
  process.stdout.write(`[real-evolve] 收件箱待审：${inbox.length} 条\n`);
  for (const item of inbox) process.stdout.write(`  - #${item.id} ${item.title}（${item.targetKind}）\n`);

  const failed = [];
  if (!completed.ok) failed.push(`导入未成功：${completed.reason || completed.error || '未知'}`);
  if (inbox.length === 0) failed.push('收件箱没有提案');
  if (failed.length) {
    process.stdout.write(`[real-evolve] 失败：${failed.join('；')}\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write('[real-evolve] 通过：真实模型产出已被插件导入收件箱\n');
  }
}

main().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\n');
  process.exitCode = 1;
});
