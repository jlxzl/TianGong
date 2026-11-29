/**
 * 天工（TianGong）静态独立 Antigravity 重启执行器（零第三方依赖）
 * - 严格白名单校验 relaunch-job.json（可执行文件名、60 秒时效、参数白名单、防路径穿越）
 * - 立写含随机 nonce 的 ACK 文件，便于 Sidecar 校验重启器是否被安全软件拦截
 * - 温和关闭旧 Antigravity 进程树后 detached 拉起带调试端口的新实例
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync, realpathSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  atomicWriteFileSync,
  isPidAlive,
  readFileSyncWithRetry,
  sleepSyncMs
} from '../core/atomic-fs.mjs';

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_JOB_AGE_MS = 60 * 1000;
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const NONCE_REGEX = /^[A-Za-z0-9_-]{4,128}$/;
const WSL_DISTRO_ARG_REGEX = /^--wsl-distro=[A-Za-z0-9._-]{1,64}$/;
const ALLOWED_TARGET_BASENAME_REGEX = /^antigravity(?:\.exe|\.app)?$/i;
const FORBIDDEN_TARGET_FRAGMENT_REGEX = /(?:antigravity\s+helper|contents[\\/]frameworks)/i;
const ALLOWED_ACK_BASENAME_REGEX = /^relaunch-ack(?:-[A-Za-z0-9._-]{1,64})?\.json$/i;

export function isWslWindowsTarget(platform, target = '') {
  return platform !== 'win32' && /\.exe$/i.test(String(target || ''));
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function hasPathTraversal(rawPath) {
  const segments = String(rawPath || '').split(/[\\/]+/);
  return segments.includes('..');
}

function extractBasename(rawPath) {
  const normalized = String(rawPath || '').replace(/[\\/]+$/, '');
  const parts = normalized.split(/[\\/]/);
  return parts[parts.length - 1] || '';
}

function isAllowedArg(arg) {
  if (typeof arg !== 'string' || !arg || CONTROL_CHAR_REGEX.test(arg)) return false;
  if (arg === '--remote-debugging-port=0') return true;
  if (WSL_DISTRO_ARG_REGEX.test(arg)) return true;
  return false;
}

/**
 * 严格白名单校验重启任务清单，防止任意可执行文件启动与参数注入
 */
export function validateRelaunchJob(job, { now = Date.now(), maxAgeMs = DEFAULT_MAX_JOB_AGE_MS, jobPath } = {}) {
  if (!isPlainObject(job)) {
    return { ok: false, reason: 'invalid-job-object' };
  }

  if (typeof job.nonce !== 'string' || !NONCE_REGEX.test(job.nonce.trim())) {
    return { ok: false, reason: 'invalid-nonce' };
  }

  const createdAt = Number(job.createdAt);
  if (!Number.isFinite(createdAt) || createdAt <= 0) {
    return { ok: false, reason: 'invalid-created-at' };
  }
  if (createdAt > now + 5000) {
    return { ok: false, reason: 'job-from-future' };
  }
  if (now - createdAt > maxAgeMs) {
    return { ok: false, reason: 'job-expired' };
  }
  if (job.expiresAt !== undefined) {
    const expiresAt = Number(job.expiresAt);
    if (!Number.isFinite(expiresAt) || now > expiresAt) {
      return { ok: false, reason: 'job-expired' };
    }
  }

  if (typeof job.target !== 'string' || !job.target.trim() || CONTROL_CHAR_REGEX.test(job.target)) {
    return { ok: false, reason: 'invalid-target' };
  }
  const target = job.target.trim();
  if (hasPathTraversal(target)) {
    return { ok: false, reason: 'path-traversal-rejected' };
  }
  if (/^(?:\\\\|\/\/)/.test(target)) {
    return { ok: false, reason: 'unc-target-rejected' };
  }
  if (FORBIDDEN_TARGET_FRAGMENT_REGEX.test(target)) {
    return { ok: false, reason: 'helper-target-rejected' };
  }
  const baseName = extractBasename(target);
  if (!ALLOWED_TARGET_BASENAME_REGEX.test(baseName)) {
    return { ok: false, reason: 'target-not-whitelisted' };
  }

  if (job.args !== undefined) {
    if (!Array.isArray(job.args) || job.args.length > 8) {
      return { ok: false, reason: 'invalid-args' };
    }
    for (const arg of job.args) {
      if (!isAllowedArg(arg)) {
        return { ok: false, reason: 'arg-not-whitelisted' };
      }
    }
  }

  if (job.ackPath !== undefined) {
    if (
      typeof job.ackPath !== 'string' ||
      !job.ackPath.trim() ||
      CONTROL_CHAR_REGEX.test(job.ackPath) ||
      hasPathTraversal(job.ackPath)
    ) {
      return { ok: false, reason: 'invalid-ack-path' };
    }
    const trimmedAck = job.ackPath.trim();
    const ackName = extractBasename(trimmedAck);
    if (!ALLOWED_ACK_BASENAME_REGEX.test(ackName)) {
      return { ok: false, reason: 'invalid-ack-path' };
    }
    if (jobPath) {
      const resolvedAck = resolve(trimmedAck);
      const expectedAck = resolve(dirname(resolve(jobPath)), ackName);
      const isSamePath = process.platform === 'win32'
        ? resolvedAck.toLowerCase() === expectedAck.toLowerCase()
        : resolvedAck === expectedAck;
      if (!isSamePath) {
        return { ok: false, reason: 'ack-path-outside-job-dir' };
      }
    }
  }

  if (job.pids !== undefined) {
    if (
      !Array.isArray(job.pids) ||
      job.pids.length > 32 ||
      job.pids.some((p) => !Number.isInteger(p) || p <= 4)
    ) {
      return { ok: false, reason: 'invalid-pids' };
    }
  }

  return { ok: true };
}

async function discoverAntigravityPids(platform, target = '', execFileFn = execFileAsync) {
  try {
    if (platform === 'win32' || /\.exe$/i.test(target)) {
      const tasklistCmd = platform === 'win32' ? 'tasklist' : 'tasklist.exe';
      const { stdout } = await execFileFn(
        tasklistCmd,
        ['/FI', 'IMAGENAME eq Antigravity.exe', '/FO', 'CSV', '/NH'],
        { windowsHide: true, timeout: 4000 }
      );
      const pids = [];
      for (const line of String(stdout || '').split(/\r?\n/)) {
        const match = line.match(/^"Antigravity\.exe","(\d+)"/i);
        if (match) {
          const pid = Number(match[1]);
          if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
            pids.push(pid);
          }
        }
      }
      return pids;
    }

    if (platform === 'darwin') {
      const { stdout } = await execFileFn('pgrep', ['-x', 'Antigravity'], { timeout: 3000 });
      return String(stdout || '')
        .split(/\r?\n/)
        .map((s) => Number(s.trim()))
        .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
    }

    const { stdout } = await execFileFn('pgrep', ['-x', 'antigravity'], { timeout: 3000 });
    return String(stdout || '')
      .split(/\r?\n/)
      .map((s) => Number(s.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
  } catch {
    return [];
  }
}

async function waitForPidsExit(pids, timeoutMs = 4500, getAlivePidsFn = null) {
  const checkAlive = async () => {
    if (typeof getAlivePidsFn === 'function') {
      const aliveSet = new Set(await getAlivePidsFn());
      return pids.some((pid) => aliveSet.has(pid));
    }
    return pids.some((pid) => isPidAlive(pid));
  };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await checkAlive())) return true;
    await new Promise((r) => setTimeout(r, 120));
  }
  return !(await checkAlive());
}

export async function defaultCloseAntigravityPids(pids, {
  platform = process.platform,
  target = '',
  waitMs = 4500,
  execFileFn = execFileAsync,
  discoverPidsFn
} = {}) {
  const targets = pids.filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid);
  if (targets.length === 0) return;

  if (platform === 'win32' || /\.exe$/i.test(target)) {
    const taskkillCmd = platform === 'win32' ? 'taskkill' : 'taskkill.exe';
    const isWslWinTarget = isWslWindowsTarget(platform, target);
    const effectiveDiscoverPids = typeof discoverPidsFn === 'function'
      ? () => discoverPidsFn(platform, target)
      : () => discoverAntigravityPids(platform, target, execFileFn);
    const getAlivePidsFn = isWslWinTarget ? effectiveDiscoverPids : null;

    for (const pid of targets) {
      try {
        await execFileFn(taskkillCmd, ['/PID', String(pid), '/T'], { windowsHide: true, timeout: 3000 });
      } catch {
        // 进程可能已退出
      }
    }
    const exited = await waitForPidsExit(targets, waitMs, getAlivePidsFn);
    if (!exited) {
      const wslAliveSet = isWslWinTarget ? new Set(await effectiveDiscoverPids()) : null;
      for (const pid of targets) {
        if (isWslWinTarget ? !wslAliveSet.has(pid) : !isPidAlive(pid)) continue;
        try {
          await execFileFn(taskkillCmd, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 3000 });
        } catch {
          // 忽略已退出进程
        }
      }
      await waitForPidsExit(targets, 1500, getAlivePidsFn);
    }
    return;
  }

  if (platform === 'darwin') {
    try {
      await execFileFn('osascript', ['-e', 'tell application "Antigravity" to quit'], { timeout: 3000 });
    } catch {
      for (const pid of targets) {
        try { process.kill(pid, 'SIGTERM'); } catch { /* noop */ }
      }
    }
    const exited = await waitForPidsExit(targets, waitMs);
    if (!exited) {
      for (const pid of targets) {
        if (!isPidAlive(pid)) continue;
        try { process.kill(pid, 'SIGKILL'); } catch { /* noop */ }
      }
      await waitForPidsExit(targets, 1000);
    }
    return;
  }

  for (const pid of targets) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* noop */ }
  }
  const exited = await waitForPidsExit(targets, waitMs);
  if (!exited) {
    for (const pid of targets) {
      if (!isPidAlive(pid)) continue;
      try { process.kill(pid, 'SIGKILL'); } catch { /* noop */ }
    }
    await waitForPidsExit(targets, 1000);
  }
}

/**
 * 执行一次经白名单校验的 Antigravity 带调试端口重启任务
 */
export async function runRelaunchJob(jobPath, options = {}) {
  const {
    now = Date.now(),
    maxAgeMs = DEFAULT_MAX_JOB_AGE_MS,
    platform = process.platform,
    readFileFn = (p) => readFileSyncWithRetry(p),
    writeAckFn = (ackPath, payload) => atomicWriteFileSync(ackPath, JSON.stringify(payload, null, 2) + '\n'),
    findPidsFn,
    closePidsFn,
    spawnFn = spawn,
    unlinkFn = unlinkSync
  } = options;

  let rawText = null;
  try {
    rawText = readFileFn(jobPath);
  } catch {
    return { ok: false, reason: 'job-read-failed' };
  }
  if (!rawText) {
    return { ok: false, reason: 'job-missing' };
  }

  let job;
  try {
    job = JSON.parse(String(rawText).replace(/^\uFEFF/, ''));
  } catch {
    return { ok: false, reason: 'job-corrupt-json' };
  }

  const check = validateRelaunchJob(job, { now, maxAgeMs, jobPath });
  if (!check.ok) {
    return { ok: false, reason: check.reason };
  }

  const ackPath = job.ackPath ? job.ackPath.trim() : join(dirname(jobPath), 'relaunch-ack.json');
  writeAckFn(ackPath, {
    nonce: job.nonce.trim(),
    ok: true,
    pid: process.pid,
    ts: now
  });

  const target = job.target.trim();
  const launchArgs = Array.isArray(job.args) && job.args.length > 0
    ? [...job.args]
    : ['--remote-debugging-port=0'];

  const effectiveFindPidsFn = options.findPidsFn || (() => discoverAntigravityPids(platform, target));
  let pids;
  if (Array.isArray(job.pids) && job.pids.length > 0) {
    const requestedPids = job.pids.filter((p) => Number.isInteger(p) && p > 4 && p !== process.pid);
    if (typeof closePidsFn === 'function') {
      pids = requestedPids;
    } else {
      const discoveredSet = new Set(await effectiveFindPidsFn());
      const intersection = requestedPids.filter((p) => discoveredSet.has(p));
      pids = intersection.length > 0 ? intersection : [...discoveredSet];
    }
  } else {
    pids = await effectiveFindPidsFn();
  }

  if (pids.length > 0) {
    const effectiveClosePidsFn = closePidsFn || ((list) => defaultCloseAntigravityPids(list, {
      platform,
      target,
      waitMs: options.waitMs ?? 4500,
      discoverPidsFn: options.findPidsFn
    }));
    await effectiveClosePidsFn(pids);
  }

  // 短暂缓冲，确保单实例锁文件与端口完成释放
  if (!options.closePidsFn) {
    sleepSyncMs(250);
  }

  let child;
  if (platform === 'darwin' && /\.app$/i.test(target)) {
    child = spawnFn('open', ['-na', target, '--args', ...launchArgs], {
      detached: true,
      stdio: 'ignore',
      shell: false
    });
  } else {
    child = spawnFn(target, launchArgs, {
      detached: true,
      stdio: 'ignore',
      shell: false,
      windowsHide: false
    });
  }
  child?.unref?.();

  try {
    if (existsSync(jobPath)) {
      unlinkFn(jobPath);
    }
  } catch {
    // 清理临时任务文件失败忽略
  }

  return { ok: true };
}

function isExecutedAsEntryScript() {
  if (!process.argv[1]) return false;
  try {
    const argvPath = existsSync(process.argv[1]) ? realpathSync(process.argv[1]) : resolve(process.argv[1]);
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    return (
      basename(selfPath).toLowerCase() === 'relaunch-worker.mjs' &&
      argvPath.toLowerCase() === selfPath.toLowerCase()
    );
  } catch {
    try {
      const argvResolved = resolve(process.argv[1]);
      const selfResolved = resolve(fileURLToPath(import.meta.url));
      return (
        basename(selfResolved).toLowerCase() === 'relaunch-worker.mjs' &&
        argvResolved.toLowerCase() === selfResolved.toLowerCase()
      );
    } catch {
      return false;
    }
  }
}

if (isExecutedAsEntryScript()) {
  const defaultDataDir = process.env.PLUGIN_DATA || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'tiangong');
  const jobPath = process.argv[2] || join(defaultDataDir, 'relaunch-job.json');
  runRelaunchJob(jobPath)
    .then((res) => {
      if (!res?.ok) process.exitCode = 1;
    })
    .catch(() => {
      process.exitCode = 1;
    });
}
