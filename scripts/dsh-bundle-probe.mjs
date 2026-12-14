/**
 * DSH 包外安装探针（开发验收用）
 *
 * 把 packages/dsh 复制成一个满足 Node 包解析的临时目录：
 *   <root>/node_modules/@tiangong/dsh/...
 * 再用 --patch 以包名（而不是文件路径）挂载，验证客户端 bundle 能被宿主识别。
 *
 * 用法：node scripts/dsh-bundle-probe.mjs [--task "..."] [--seed-memory] [--keep]
 */

import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireDshRuntime } from './dsh-runtime-paths.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { EVOLUTION_SCHEMA_VERSION } from '../src/core/evolution-contract.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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

async function main() {
  const argv = process.argv.slice(2);
  const option = (name, fallback = '') => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : fallback;
  };
  const task = option('--task', '运行包外安装探针');
  const seedMemory = argv.includes('--seed-memory');

  const build = await run(process.execPath, [join(rootDir, 'scripts', 'build-dsh.mjs')], { cwd: rootDir });
  if (build.code !== 0) throw new Error('build:dsh 失败\n' + build.stdout + build.stderr);

  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-bundle-'));
  const pkgTarget = join(root, 'node_modules', '@tiangong', 'dsh');
  mkdirSync(dirname(pkgTarget), { recursive: true });
  cpSync(join(rootDir, 'packages', 'dsh'), pkgTarget, { recursive: true });

  const dshHome = join(root, 'dsh-home');
  const dataDir = join(root, 'tg-data');
  const tiangongHome = join(root, 'tiangong-home');
  const workspace = join(root, 'workspace');
  for (const dir of [dshHome, dataDir, tiangongHome, workspace]) mkdirSync(dir, { recursive: true });

  if (seedMemory) {
    const hash = workspaceHash(workspace, { requireExists: false });
    const dir = join(dataDir, 'projects', hash);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'memory-index.json'), JSON.stringify({
      schemaVersion: EVOLUTION_SCHEMA_VERSION,
      generatedMs: Date.now(),
      workspaceHash: hash,
      entries: [{
        id: 1,
        scope: 'project',
        memoryType: 'decision',
        tier: 'T1',
        title: '探针项目约定',
        description: '所有探针命令都在隔离目录执行',
        howToApply: '执行探针前先确认 DSH_HOME 指向临时目录',
        hosts: [],
        sourceType: 'native',
        pathGlobs: [],
        errorHashes: [],
        errorCategories: [],
        commands: [],
        behaviors: [],
        keywords: [],
        health: '',
        rankScore: 0
      }]
    }, null, 2), 'utf8');
  }

  const patchFile = join(root, 'patch.yml');
  writeFileSync(patchFile, [
    '- id: agent-default-model',
    '  config:',
    '    provider: tg-mock',
    '    model: mock-1',
    '- insert:',
    '    - id: tg-d0-mock-llm',
    `      name: '${join(rootDir, '.tmp', 'dsh-d0', 'mock-llm.mjs').replaceAll('\\', '/')}'`,
    '    - id: tiangong',
    "      name: '@tiangong/dsh'",
    '      config:',
    `        dataDir: '${dataDir.replaceAll('\\', '/')}'`,
    `        tiangongHome: '${tiangongHome.replaceAll('\\', '/')}'`,
    ''
  ].join('\n'), 'utf8');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'tg-bundle-probe', private: true, type: 'module' }, null, 2), 'utf8');

  // 入口随安装布局变化（旧版 bin.js / 新版 dsh-desktop-host cli.js），统一交给共享发现逻辑。
  const resolved = requireDshRuntime();
  const nodeExe = resolved.nodeExe;
  const bin = resolved.cli;

  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    DSH_HOME: dshHome,
    DSH_PROFILE: '',
    TIANGONG_DSH_DATA: dataDir,
    TIANGONG_HOME: tiangongHome,
    TIANGONG_HOME_PER_DATA_DIR: '1'
  };
  const result = await run(nodeExe, [bin, '--profile', 'headless', '--patch', patchFile, '--json', task], { cwd: workspace, env });
  process.stdout.write(result.stdout);
  if (result.stderr.trim()) process.stderr.write('\n--- stderr ---\n' + result.stderr);
  const webResult = await run(nodeExe, [bin, '--profile', 'headless', '--patch', patchFile, '--dump-config'], { cwd: workspace, env });
  process.stdout.write('\n[bundle-probe] configDumpExit=' + webResult.code + '\n');
  process.stdout.write('[bundle-probe] root=' + root + '\n[bundle-probe] exit=' + result.code + '\n');
  process.exitCode = result.code === 0 ? 0 : 1;
}

main().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\n');
  process.exitCode = 1;
});
