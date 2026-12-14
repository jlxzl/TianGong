#!/usr/bin/env node
/**
 * 真模型语义提炼 · 第一阶段：在隔离库里准备一轮并导出提示词。
 *
 * 产出（打印为 JSON，供第二阶段使用）：
 *   { root, dataDir, home, workspace, runDir, runId, prompt }
 *
 * 与生产执行器的差别：模型由主会话的子代理扮演（主会话本身有真实模型），
 * 而不是插件自己建的隔离会话；这一步只负责把「导出 + 提示词」做对，
 * 导入仍走插件的 completeSemanticRound。
 */

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const QUOTE = '以后每次汇报都先给结论，再列验证结果';

async function main() {
  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-real-'));
  const dirs = {
    dataDir: join(root, 'data'),
    home: join(root, 'tiangong-home'),
    workspace: join(root, 'workspace')
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });

  process.env.TIANGONG_HOME = dirs.home;
  delete process.env.TIANGONG_HOME_PER_DATA_DIR;
  delete process.env.PLUGIN_DATA;

  const { createRuntime } = await import('../src/hosts/dsh/runtime.mjs');
  const { createSemanticRound } = await import('../src/hosts/dsh/evolution-semantic.mjs');
  const { insertFrictionSignals } = await import('../src/core/evolution-store.mjs');
  const { workspaceHash } = await import('../src/core/workspace-key.mjs');

  const at = Date.now();
  const wsHash = workspaceHash(dirs.workspace);
  insertFrictionSignals([
    { uid: 'rm-1', ts: at - 3000, conversationId: 'rm-s1', workspaceHash: wsHash, signalType: 'user_feedback', payload: { category: 'instruction', quote: QUOTE } },
    { uid: 'rm-2', ts: at - 2000, conversationId: 'rm-s2', workspaceHash: wsHash, signalType: 'user_feedback', payload: { category: 'instruction', quote: QUOTE } },
    { uid: 'rm-3', ts: at - 1000, conversationId: 'rm-s3', workspaceHash: wsHash, signalType: 'user_feedback', payload: { category: 'instruction', quote: QUOTE } }
  ], { dataDir: dirs.dataDir, now: at });

  const runtime = createRuntime({ dataDir: dirs.dataDir, tiangongHome: dirs.home, workspace: dirs.workspace }, { version: '0.25.5' });
  const created = await createSemanticRound(runtime, { workspaceRoot: dirs.workspace, dryRun: true });
  if (!created.ok) {
    process.stdout.write(JSON.stringify({ ok: false, reason: created.reason, error: created.error }, null, 2) + '\n');
    process.exitCode = 1;
    return;
  }
  const promptFile = join(root, 'prompt.md');
  writeFileSync(promptFile, String(created.prompt || ''), 'utf8');
  process.stdout.write(JSON.stringify({
    ok: true,
    root,
    dataDir: dirs.dataDir,
    home: dirs.home,
    workspace: dirs.workspace,
    runDir: created.runDir,
    runId: created.runId,
    promptFile
  }, null, 2) + '\n');
}

main().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\n');
  process.exitCode = 1;
});
