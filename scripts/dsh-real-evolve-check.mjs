#!/usr/bin/env node
/**
 * 真模型语义提炼一轮（H05 的真实模型验证）
 *
 * 用当前 DSH 配置的默认模型跑一轮完整语义提炼：
 *   线索扫描 → 导出回合 → 建隔离会话执行提示词 → 模型写 proposals.json → 导入收件箱 → 收尾。
 *
 * 与 dsh-evolve-e2e.test.mjs 的区别：执行器是真实宿主会话（evolve-engine），不是确定性响应。
 * 只在临时 DSH_HOME / 临时共享库里跑，不触碰真实 profile 与真实 ~/.tiangong，但会消耗一次模型额度。
 *
 * 用法：node scripts/dsh-real-evolve-check.mjs [--keep]
 */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { requireDshRuntime } from './dsh-runtime-paths.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const QUOTE = '以后每次汇报都先给结论，再列验证结果';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function main() {
  const keep = process.argv.includes('--keep');
  const runtime = requireDshRuntime();
  const workRoot = mkdtempSync(join(tmpdir(), 'tg-dsh-real-evolve-'));
  const dirs = {
    dshHome: join(workRoot, 'dsh-home'),
    dataDir: join(workRoot, 'dsh-data'),
    home: join(workRoot, 'tiangong-home'),
    workspace: join(workRoot, 'workspace')
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });

  // 隔离：后续所有天工目录解析都在临时根内。
  process.env.TIANGONG_HOME = dirs.home;
  delete process.env.TIANGONG_HOME_PER_DATA_DIR;
  delete process.env.PLUGIN_DATA;
  process.env.CLAUDE_CONFIG_DIR = join(workRoot, 'no-claude-config');

  const patchFile = join(workRoot, 'patch.yml');
  writeFileSync(patchFile, [
    '- insert:',
    '    - id: tiangong',
    `      name: '${join(rootDir, 'packages/dsh/index.js').replaceAll('\\', '/')}'`,
    '      config:',
    `        dataDir: '${dirs.dataDir.replaceAll('\\', '/')}'`,
    `        tiangongHome: '${dirs.home.replaceAll('\\', '/')}'`,
    ''
  ].join('\n'), 'utf8');

  const { createRuntime } = await import('../src/hosts/dsh/runtime.mjs');
  const { runSemanticEvolution } = await import('../src/hosts/dsh/evolution-semantic.mjs');
  const { insertFrictionSignals, listInboxProposals } = await import('../src/core/evolution-store.mjs');
  const { workspaceHash } = await import('../src/core/workspace-key.mjs');
  const { getEvolveRunsRoot } = await import('../src/core/evolve-workspace.mjs');

  const at = Date.now();
  const wsHash = workspaceHash(dirs.workspace);
  insertFrictionSignals([
    { uid: 'real-1', ts: at - 3000, conversationId: 'real-s1', workspaceHash: wsHash, signalType: 'user_feedback', payload: { category: 'instruction', quote: QUOTE } },
    { uid: 'real-2', ts: at - 2000, conversationId: 'real-s2', workspaceHash: wsHash, signalType: 'user_feedback', payload: { category: 'instruction', quote: QUOTE } },
    { uid: 'real-3', ts: at - 1000, conversationId: 'real-s3', workspaceHash: wsHash, signalType: 'user_feedback', payload: { category: 'instruction', quote: QUOTE } }
  ], { dataDir: dirs.dataDir, now: at });

  const runtimeObj = createRuntime({ dataDir: dirs.dataDir, tiangongHome: dirs.home, workspace: dirs.workspace }, { version: '0.25.5' });

  // 真实执行器：起一个隔离 DSH 会话跑注入的提示词，由 evolve-engine 负责建会话与回收。
  const { spawn } = await import('node:child_process');
  const promptDir = join(workRoot, 'prompt');
  mkdirSync(promptDir, { recursive: true });

  const runAgent = async ({ prompt, runDir, runId }) => {
    const promptFile = join(promptDir, `round-${runId}.md`);
    writeFileSync(promptFile, String(prompt || ''), 'utf8');
    // 把回合目录写进提示词尾部：真实模型据此只知道该目录，其余协议由提示词本身给出。
    const task = `${prompt}\n\n【本机执行提示】本轮回合目录：${runDir}\n只读写该目录下的 scan.json、evidence.json 与 proposals.json。\n`;
    const writeFile = join(workRoot, 'real-agent-task.md');
    writeFileSync(writeFile, task, 'utf8');
    return new Promise((resolvePromise) => {
      const child = spawn(runtime.nodeExe, [
        runtime.cli, '--profile', 'headless', '--patch', patchFile, '--json',
        `读取 ${writeFile} 并按其内容完成本轮提炼，把结论写入 ${join(runDir, 'proposals.json')}`
      ], {
        cwd: dirs.workspace,
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: '1',
          DSH_HOME: dirs.dshHome,
          DSH_PROFILE: '',
          TIANGONG_HOME: dirs.home,
          TIANGONG_HOME_PER_DATA_DIR: ''
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
      child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
      child.on('close', (code) => {
        resolvePromise({ ok: code === 0, code, stdout, stderr, conversationId: `real-evolve-${runId}` });
      });
    });
  };

  process.stdout.write('[real-evolve] 开始：线索扫描 → 导出回合 → 真实模型执行\n');
  const startedAt = Date.now();
  const result = await runSemanticEvolution(runtimeObj, {
    workspaceRoot: dirs.workspace,
    runAgent
  });
  const elapsed = Date.now() - startedAt;

  const brief = {
    ok: result.ok,
    stage: result.stage,
    reason: result.reason,
    runId: result.runId,
    accepted: result.accepted,
    deduplicated: result.deduplicated,
    error: result.error
  };
  process.stdout.write(`[real-evolve] 结果：${JSON.stringify(brief)}\n`);
  process.stdout.write(`[real-evolve] 用时：${elapsed} ms\n`);

  const runsRoot = getEvolveRunsRoot({ dataDir: dirs.dataDir });
  const dirsList = existsSync(runsRoot) ? readdirSync(runsRoot) : [];
  const proposalsPath = result.runDir ? join(result.runDir, 'proposals.json') : '';
  const hasProposals = proposalsPath && existsSync(proposalsPath);
  process.stdout.write(`[real-evolve] 回合目录：${result.runDir || '(无)'}\n`);
  process.stdout.write(`[real-evolve] proposals.json：${hasProposals ? '已写出' : '未写出'}\n`);
  if (hasProposals) {
    const text = readFileSync(proposalsPath, 'utf8');
    process.stdout.write(`[real-evolve] proposals 预览：${text.slice(0, 600)}\n`);
  }
  const inbox = listInboxProposals({ dataDir: dirs.dataDir, status: 'pending', limit: 20 });
  process.stdout.write(`[real-evolve] 收件箱待审：${inbox.length} 条${inbox.length ? '（' + inbox.map((item) => item.title).join('、') + '）' : ''}\n`);

  const checks = [
    ['回合已创建', Boolean(result.runId > 0 || result.runDir)],
    ['执行器返回成功', result.ok === true || result.stage === 'created'],
    ['模型写出了 proposals.json', hasProposals],
    ['导入收件箱', Number(result.accepted) > 0 || inbox.length > 0],
    ['只建了一个回合目录', dirsList.length === 1]
  ];
  let failed = 0;
  for (const [name, ok] of checks) {
    process.stdout.write(`[real-evolve] ${ok ? '通过' : '失败'} ${name}\n`);
    if (!ok) failed += 1;
  }
  process.stdout.write(`[real-evolve] 临时根：${workRoot}\n`);
  if (!keep && failed === 0) rmSync(workRoot, { recursive: true, force: true });
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\n');
  process.exitCode = 1;
});
