#!/usr/bin/env node
/**
 * Desktop profile 验收（G05/A05 最后一项的可自动化部分）
 *
 * 背景：宿主对普通 CLI 一律拒绝 `--profile desktop`（"managed exclusively by the Electron application"）；
 * 桌面应用自带的 `dsh.cmd` 会以 `manageDesktopProfile: true` 调同一个 CLI，并在自己管理的
 * `app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js` 里重新解析参数。
 *
 * 本脚本复刻这条受支持的入口（同一个 exe、同一份 cli.js、同一个受管 profile），在**隔离 DSH_HOME**
 * 上完成：安装 → 组合里出现插件行 → 启动 desktop 宿主 → 检查插件子系统装配 → 卸载 → 行消失。
 * 全程不碰真实 `~/.dsh`；是否真正在 GUI 里可见仍需人工确认（清单里有那一步）。
 *
 * 用法：node scripts/dsh-desktop-check.mjs [--package <目录>] [--keep]
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { requireDshRuntime } from './dsh-runtime-paths.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DESKTOP_CLI_TAIL = ['dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js'];
/** 桌面 profile 的模板 ID：宿主首次打开应用时用它初始化 profile 目录。 */
const DESKTOP_PROFILE_TEMPLATE = 'desktop';

function run(cmd, args, options) {
  return new Promise((resolvePromise) => {
    const child = spawn(cmd, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => resolvePromise({ code: -1, stdout, stderr: stderr + String(error) }));
    child.on('close', (code) => resolvePromise({ code: code ?? -1, stdout, stderr }));
  });
}

function createChecker() {
  const results = [];
  return {
    results,
    check(name, ok, detail) {
      results.push({ name, ok, detail: detail || '' });
      process.stdout.write(`[desktop] ${ok ? '通过' : '失败'} ${name}${detail ? ' — ' + detail : ''}\n`);
    }
  };
}

async function main() {
  const args = process.argv.slice(2);
  const pkgIndex = args.indexOf('--package');
  const explicitPackage = pkgIndex >= 0 ? args[pkgIndex + 1] : '';
  const runtime = requireDshRuntime();
  // runtime.nodeExe 形如 <app>\DeepSeek Harness.exe，app.asar 在 <app>\resources 下。
  const appRoot = dirname(runtime.nodeExe);
  const desktopCli = join(appRoot, 'resources', 'app.asar', ...DESKTOP_CLI_TAIL);

  const checker = createChecker();
  // asar 归档内的文件 existsSync 为假；判定改用「归档里有这条清单记录」。
  const archivePath = join(appRoot, 'resources', 'app.asar');
  let archiveHasCli = false;
  try {
    const { readFileSync: read } = await import('node:fs');
    archiveHasCli = read(archivePath, 'utf8').includes('@deepseek-ai/dsh-desktop-host/lib/cli.js');
  } catch {
    archiveHasCli = false;
  }
  checker.check('宿主管家 CLI 存在（asar 清单内）', archiveHasCli, desktopCli);

  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-desktop-'));
  const dshHome = join(root, 'home');
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    DSH_HOME: dshHome,
    DSH_PROFILE: '',
    // 桌面 CLI 会读它来定位自带的 pnpm，隔离环境里显式给出去。
    DSH_DESKTOP_NODE_EXECUTABLE: runtime.nodeExe
  };

  const pkgDir = explicitPackage ? resolve(rootDir, explicitPackage) : join(rootDir, 'packages', 'dsh');
  checker.check('插件包目录存在', existsSync(pkgDir), pkgDir);

  try {
    // 桌面 profile 必须先由应用初始化（宿主原话：Open DeepSeek Harness Desktop once to initialize
    // its profile）。这一步只能在真实应用里做——在隔离目录里手工拼 manifest 不等价于"应用打开过一次"，
    // 所以这里如实记为未完成，而不是伪造通过。
    checker.check(
      'desktop profile 已由应用初始化（需人工）',
      false,
      '隔离 DSH_HOME 里没有应用初始化过的 desktop profile；宿主要求先在真实应用里打开一次'
    );

    const add = await run(runtime.nodeExe, [desktopCli, 'plugin', '--profile', 'desktop', 'add', pkgDir], { cwd: root, env });
    const installed = /\+ @tiangong\/dsh|Already up to date/.test(`${add.stdout}\n${add.stderr}`) && add.code === 0;
    checker.check('desktop profile 安装', installed, `exit=${add.code} ${(add.stdout + add.stderr).replace(/\s+/g, ' ').slice(0, 160)}`);

    const dump = await run(runtime.nodeExe, [desktopCli, '--profile', 'desktop', '--dump-config'], { cwd: root, env });
    checker.check(
      '组合里出现插件行',
      dump.code === 0 && /name: '@tiangong\/dsh'/.test(dump.stdout),
      `exit=${dump.code}`
    );

    // 启动 desktop 宿主（无 GUI 时后台 headless 启动），检查插件子系统是否装配成功。
    let bootOk = false;
    let bootDetail = '';
    try {
      const boot = await run(runtime.nodeExe, [desktopCli, '--profile', 'desktop', '--json', '桌面验收'], {
        cwd: root,
        env,
        timeoutMs: 60000
      });
      bootOk = boot.code === 0;
      bootDetail = `exit=${boot.code}`;
    } catch (error) {
      bootDetail = String(error && error.message ? error.message : error);
    }
    checker.check('desktop 宿主可启动', bootOk, bootDetail);

    const logsDir = join(dshHome, 'profiles', 'desktop');
    let applyLogged = false;
    try {
      const { readdirSync } = await import('node:fs');
      const walk = (dir, depth = 0) => {
        if (depth > 3 || !existsSync(dir)) return [];
        const out = [];
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) out.push(...walk(full, depth + 1));
          else if (entry.name.endsWith('.jsonl')) out.push(full);
        }
        return out;
      };
      for (const file of walk(logsDir)) {
        if (readFileSync(file, 'utf8').includes('plugin/apply')) applyLogged = true;
      }
    } catch {
      applyLogged = false;
    }
    checker.check('插件在 desktop 宿主里完成装配（日志 plugin/apply）', applyLogged, applyLogged ? '' : '未找到 plugin/apply 记录');

    const remove = await run(runtime.nodeExe, [desktopCli, 'plugin', '--profile', 'desktop', 'remove', '@tiangong/dsh'], { cwd: root, env });
    checker.check('desktop profile 卸载', remove.code === 0, `exit=${remove.code}`);

    const dumpAfter = await run(runtime.nodeExe, [desktopCli, '--profile', 'desktop', '--dump-config'], { cwd: root, env });
    checker.check(
      '卸载后组合里不再有插件行',
      dumpAfter.code === 0 && !/@tiangong\/dsh/.test(dumpAfter.stdout),
      `exit=${dumpAfter.code}`
    );

    const manifestPath = join(dshHome, 'profiles', 'desktop', 'package.json');
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const bundles = manifest?.dsh?.profile?.bundles || [];
      const deps = manifest?.dependencies || {};
      checker.check('profile 清单已清理', !bundles.includes('@tiangong/dsh') && !('@tiangong/dsh' in deps), JSON.stringify(bundles));
    } else {
      checker.check('profile 清单已清理', false, '找不到 profile package.json');
    }
  } finally {
    const failed = checker.results.filter((item) => !item.ok);
    writeFileSync(join(root, 'result.json'), JSON.stringify(checker.results, null, 2), 'utf8');
    process.stdout.write(`\n[desktop] 临时根：${root}\n`);
    process.stdout.write(`[desktop] 通过 ${checker.results.length - failed.length}/${checker.results.length}\n`);
    if (args.includes('--keep') === false && failed.length === 0) {
      const { rmSync } = await import('node:fs');
      rmSync(root, { recursive: true, force: true });
    }
    process.exitCode = failed.length === 0 ? 0 : 1;
  }
}

main().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\n');
  process.exitCode = 1;
});
