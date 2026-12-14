#!/usr/bin/env node
/**
 * 天工 DSH 隔离探针运行器（开发/验收用，不随插件分发）
 *
 * 作用：用临时 DSH_HOME、临时天工数据目录与临时共享库启动一次 headless 会话，
 * 通过 --patch 叠加探针插件或 packages/dsh，验证宿主行为，不触碰本机正式 profile。
 *
 * 用法：
 *   node scripts/dsh-probe.mjs --patch .tmp/dsh-d1/patch.template.yml --task "运行适配探针"
 *
 * 环境：
 *   DSH_NODE_EXECUTABLE / DSH_INSTALL_DIR 由当前 DSH 会话提供；缺失时按参数或默认安装路径查找。
 */

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireDshRuntime } from './dsh-runtime-paths.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { EVOLUTION_SCHEMA_VERSION } from '../src/core/evolution-contract.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const args = { patch: '', task: '运行天工适配探针', build: true, keep: false, tag: 'probe', seedMemory: false };
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === '--patch') args.patch = argv[++i] || '';
    else if (item === '--task') args.task = argv[++i] || '';
    else if (item === '--tag') args.tag = argv[++i] || 'probe';
    else if (item === '--no-build') args.build = false;
    else if (item === '--keep') args.keep = true;
    else if (item === '--seed-memory') args.seedMemory = true;
  }
  return args;
}

/**
 * 写入一条合成的项目记忆索引，用来验证开局送达（不触碰真实天工库）。
 */
function seedMemoryIndex({ dataDir, workspace, patchFile }) {
  const hash = workspaceHash(workspace, { requireExists: false });
  const dir = join(dataDir, 'projects', hash);
  mkdirSync(dir, { recursive: true });
  const entries = [
    {
      id: 1,
      scope: 'project',
      memoryType: 'decision',
      tier: 'T1',
      title: '探针项目约定',
      description: '所有探针命令都在隔离目录执行',
      howToApply: '执行探针前先确认 DSH_HOME 指向临时目录',
      hosts: [],
      hostFiles: ['dsh'],
      sourceType: 'native',
      pathGlobs: [],
      errorHashes: [],
      errorCategories: [],
      commands: [],
      behaviors: [],
      keywords: [],
      health: '',
      rankScore: 0,
      updatedMs: Date.now()
    }
  ];
  writeFileSync(
    join(dir, 'memory-index.json'),
    JSON.stringify({ schemaVersion: EVOLUTION_SCHEMA_VERSION, generatedMs: Date.now(), workspaceHash: hash, entries }, null, 2),
    'utf8'
  );
  return { hash, entries: entries.length, patchFile };
}

function resolveRuntime() {
  const runtime = requireDshRuntime();
  return { nodeExe: runtime.nodeExe, bin: runtime.cli, binFound: runtime.ok, source: runtime.source };
}

function run(cmd, args, options) {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => resolvePromise({ code: -1, stdout, stderr: stderr + '\n' + String(error) }));
    child.on('close', (code) => resolvePromise({ code: code ?? -1, stdout, stderr }));
  });
}

async function buildIfNeeded(enabled) {
  if (!enabled) return;
  const result = await run(process.execPath, [join(rootDir, 'scripts', 'build-dsh.mjs')], { cwd: rootDir });
  if (result.code !== 0) {
    process.stderr.write(result.stdout + result.stderr);
    throw new Error('build:dsh 失败');
  }
  process.stdout.write(result.stdout);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.patch) throw new Error('缺少 --patch <模板文件>');
  const { nodeExe, bin } = resolveRuntime();

  await buildIfNeeded(args.build);

  const workRoot = mkdtempSync(join(tmpdir(), `tg-dsh-${args.tag}-`));
  const dshHome = join(workRoot, 'dsh-home');
  const dataDir = join(workRoot, 'tg-data');
  const tiangongHome = join(workRoot, 'tiangong-home');
  const workspace = join(workRoot, 'workspace');
  for (const dir of [dshHome, dataDir, tiangongHome, workspace]) mkdirSync(dir, { recursive: true });

  const template = readFileSync(resolve(rootDir, args.patch), 'utf8');
  const rendered = template
    .replaceAll('__TG_REPO__', rootDir.replaceAll('\\', '/'))
    .replaceAll('__TG_DATA_DIR__', dataDir.replaceAll('\\', '/'))
    .replaceAll('__TG_HOME__', tiangongHome.replaceAll('\\', '/'))
    .replaceAll('__TG_WORKSPACE__', workspace.replaceAll('\\', '/'));
  const patchFile = join(workRoot, 'patch.yml');
  writeFileSync(patchFile, rendered, 'utf8');

  let seeded = null;
  if (args.seedMemory) seeded = seedMemoryIndex({ dataDir, workspace, patchFile });

  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    DSH_HOME: dshHome,
    DSH_PROFILE: '',
    TIANGONG_DSH_DATA: dataDir,
    TIANGONG_HOME: tiangongHome,
    TIANGONG_HOME_PER_DATA_DIR: '1',
    TG_D0_LOG: join(workRoot, 'mock.jsonl'),
    TG_PROBE_WORKROOT: workRoot
  };

  const result = await run(nodeExe, [bin, '--profile', 'headless', '--patch', patchFile, '--json', args.task], {
    cwd: workspace,
    env
  });

  process.stdout.write(result.stdout);
  if (result.stderr.trim()) process.stderr.write('\n--- stderr ---\n' + result.stderr);
  if (seeded) process.stdout.write(`\n[probe] memoryIndex=${seeded.hash} entries=${seeded.entries}`);
  try {
    const mockLog = readFileSync(join(workRoot, 'mock.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const first = mockLog.find((item) => item.kind === 'mock/request');
    const heads = first ? first.data.userTextHeads || [] : [];
    const catalog = heads.join(' ');
    process.stdout.write('\n[probe] firstRequest=' + JSON.stringify(heads));
    const skillNames = ['evolve', 'handoff', 'pause', 'resume', 'relay', 'review', 'sculta-3d', 'swarm-playbook', 'ui-craft'];
    const found = skillNames.filter((name) => catalog.includes(name));
    process.stdout.write('\n[probe] skillsInCatalog=' + JSON.stringify(found));
  } catch {
    process.stdout.write('\n[probe] firstRequest=(no mock log)');
  }
  process.stdout.write(`\n[probe] workRoot=${workRoot}\n[probe] exit=${result.code}\n`);
  process.exitCode = result.code === 0 ? 0 : 1;
}

main().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\n');
  process.exitCode = 1;
});
