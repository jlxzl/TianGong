#!/usr/bin/env node
/**
 * 天工 DSH 安装通道验收（开发/验收用，不随插件分发）
 *
 * 在隔离 DSH_HOME 上走宿主自己的插件通道：
 *   1. `dsh plugin --profile web add <packages/dsh>` 安装
 *   2. `--dump-config` 确认组合里出现 tiangong 行
 *   3. 起 web，认证后调用 `/tg/api` 的 `status` 确认子系统装配
 *   4. 停服务，`dsh plugin remove` 卸载
 *   5. 再次 `--dump-config` 确认行已消失，并核对 profile 目录无残留
 *
 * 不触碰真实 profile；所有临时目录打印在最后，可自行删除。
 */

import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireDshRuntime } from './dsh-runtime-paths.mjs';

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

function resolveRuntime() {
  const runtime = requireDshRuntime();
  return { nodeExe: runtime.nodeExe, bin: runtime.cli, binFound: runtime.ok, source: runtime.source };
}

async function dsh(runtime, env, cwd, args) {
  return run(runtime.nodeExe, [runtime.bin, ...args], { cwd, env });
}

function startedUrl(stdout) {
  const match = stdout.match(/(http:\/\/[^\s]+token=[A-Za-z0-9_-]+)/);
  return match ? match[1] : '';
}

async function main() {
  const runtime = resolveRuntime();
  const pkgArg = process.argv.indexOf('--package');
  const explicitPackage = pkgArg >= 0 ? process.argv[pkgArg + 1] : '';
  if (!explicitPackage) {
    const build = await run(process.execPath, [join(rootDir, 'scripts', 'build-dsh.mjs')], { cwd: rootDir });
    if (build.code !== 0) throw new Error('build:dsh 失败\n' + build.stdout + build.stderr);
    process.stdout.write(build.stdout);
  }

  const root = mkdtempSync(join(tmpdir(), 'tg-dsh-install-'));
  const dshHome = join(root, 'home');
  const dataDir = join(root, 'data');
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    DSH_HOME: dshHome,
    DSH_PROFILE: '',
    TIANGONG_DSH_DATA: dataDir
  };
  const result = { root, steps: [] };
  const record = (name, okValue, detail) => {
    result.steps.push({ name, ok: okValue, detail });
    process.stdout.write(`[install-check] ${okValue ? 'OK  ' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}\n`);
  };

  try {
    const pkgDir = explicitPackage ? resolve(rootDir, explicitPackage) : join(rootDir, 'packages', 'dsh');
    record('package directory exists', existsSync(pkgDir), pkgDir);
    const add = await dsh(runtime, env, root, ['plugin', '--profile', 'web', 'add', pkgDir]);
    record('install', add.code === 0, add.code === 0 ? '' : add.stdout + add.stderr);

    const dumpAfterInstall = await dsh(runtime, env, root, ['--profile', 'web', '--dump-config']);
    record('dump-config contains tiangong row', dumpAfterInstall.code === 0 && /name: '@tiangong\/dsh'/.test(dumpAfterInstall.stdout));

    const web = spawn(runtime.nodeExe, [runtime.bin, '--profile', 'web', '--no-open', '--port', '0'], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let webOut = '';
    let webErr = '';
    web.stdout.on('data', (chunk) => { webOut += chunk.toString('utf8'); });
    web.stderr.on('data', (chunk) => { webErr += chunk.toString('utf8'); });

    const deadline = Date.now() + 45000;
    let url = '';
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      url = startedUrl(webOut);
      if (url) break;
      if (web.exitCode !== null) break;
    }
    record('web boot printed entry url', Boolean(url), url ? '' : (webOut + webErr).slice(0, 300));

    let apiOk = false;
    let apiDetail = '';
    if (url) {
      const origin = url.split('/?')[0];
      const token = url.split('token=')[1];
      // 用 token 换 Cookie，再调控制台接口。token 交换返回 303 + Set-Cookie，
      // 必须手动处理重定向，不能依赖 fetch 的自动跳转（它不会保留 Cookie）。
      const cookieJar = [];
      try {
        const login = await fetch(`${origin}/?token=${token}`, { redirect: 'manual' });
        for (const [name, value] of login.headers) {
          if (name.toLowerCase() === 'set-cookie') cookieJar.push(value.split(';')[0]);
        }
        if (cookieJar.length === 0 && login.status >= 300 && login.status < 400) {
          const location = login.headers.get('location') || '';
          const retry = await fetch(`${origin}/${location.replace(/^\//, '')}`, { redirect: 'manual' });
          for (const [name, value] of retry.headers) {
            if (name.toLowerCase() === 'set-cookie') cookieJar.push(value.split(';')[0]);
          }
        }
        const response = await fetch(`${origin}/tg/api`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: cookieJar.join('; ') },
          body: JSON.stringify({ op: 'status' })
        });
        const payload = await response.json();
        apiOk = response.status === 200 && payload?.ok === true && Array.isArray(payload?.data?.subsystems?.ready);
        apiDetail = apiOk ? payload.data.subsystems.ready.join(',') : JSON.stringify(payload).slice(0, 300);
      } catch (error) {
        apiDetail = String(error && error.message ? error.message : error);
      }
    }
    record('installed plugin answers /tg/api status', apiOk, apiDetail);

    try {
      web.kill();
    } catch {
      // 忽略
    }
    await new Promise((r) => setTimeout(r, 1500));

    const remove = await dsh(runtime, env, root, ['plugin', '--profile', 'web', 'remove', '@tiangong/dsh']);
    record('uninstall', remove.code === 0, remove.code === 0 ? '' : remove.stdout + remove.stderr);

    const dumpAfterRemove = await dsh(runtime, env, root, ['--profile', 'web', '--dump-config']);
    record('dump-config no longer contains tiangong row', dumpAfterRemove.code === 0 && !/@tiangong\/dsh/.test(dumpAfterRemove.stdout));

    const profileManifest = join(dshHome, 'profiles', 'web', 'package.json');
    const manifest = existsSync(profileManifest) ? JSON.parse(readFileSync(profileManifest, 'utf8')) : {};
    const bundles = manifest?.dsh?.profile?.bundles || [];
    const deps = manifest?.dependencies || {};
    record('profile manifest cleaned', !bundles.includes('@tiangong/dsh') && !('@tiangong/dsh' in deps), JSON.stringify(bundles));
  } finally {
    const failed = result.steps.filter((step) => !step.ok);
    writeFileSync(join(root, 'result.json'), JSON.stringify(result, null, 2), 'utf8');
    process.stdout.write(`\n[install-check] root=${root}\n[install-check] passed=${result.steps.length - failed.length}/${result.steps.length}\n`);
    // 版本门槛：把同一份包声明的 engines.dsh 改成不兼容范围，宿主必须拒绝激活并报 incompatible-version。
    let versionGateOk = true;
    if (process.argv.includes('--version-check')) {
      const gateRoot = mkdtempSync(join(tmpdir(), 'tg-dsh-version-'));
      const gatePkg = join(gateRoot, 'pkg');
      cpSync(explicitPackage ? resolve(rootDir, explicitPackage) : join(rootDir, 'packages', 'dsh'), gatePkg, { recursive: true });
      const manifestPath = join(gatePkg, 'package.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      manifest.engines = { dsh: '^9.0.0' };
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
      const gateEnv = {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        DSH_HOME: join(gateRoot, 'home'),
        DSH_PROFILE: ''
      };
      // 宿主在安装阶段就拒绝：命令非 0 退出，并在 stderr 给出 incompatible 说明与放行命令。
      const gateAdd = await dsh(runtime, gateEnv, gateRoot, ['plugin', '--profile', 'web', 'add', gatePkg]);
      const gateDump = await dsh(runtime, gateEnv, gateRoot, ['--profile', 'web', '--dump-config']);
      const text = `${gateAdd.stdout}\n${gateAdd.stderr}\n${gateDump.stdout}\n${gateDump.stderr}`;
      const rejected = /incompatible/i.test(text) && /nothing was installed|未安装/i.test(text);
      const rowPresent = /name: '@tiangong\/dsh'/.test(gateDump.stdout);
      versionGateOk = gateAdd.code !== 0 && rejected && !rowPresent;
      process.stdout.write(
        `[install-check] ${versionGateOk ? 'OK  ' : 'FAIL'} incompatible engines.dsh rejected :: ` +
        `installExit=${gateAdd.code} rowPresent=${rowPresent} incompatibleMessage=${rejected}\n`
      );
      // 保持根目录清理
      result.versionGate = { rejected, rowPresent };
    }
    process.exitCode = failed.length === 0 && versionGateOk ? 0 : 1;
  }
}

main().catch((error) => {
  process.stderr.write(String(error && error.stack ? error.stack : error) + '\n');
  process.exitCode = 1;
});
