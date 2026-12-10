/**
 * 双栈端口探测、参数端口改写与安全跨平台进程树启停模块
 * - 零第三方依赖，仅使用 Node.js 内置模块与 atomic-fs
 * - 严禁 shell: true；Windows .cmd/.bat 使用受控 cmd.exe 元字符转义与 windowsVerbatimArguments
 */

import net from 'node:net';
import { existsSync, statSync, accessSync, constants } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { isPidAlive } from '../../core/atomic-fs.mjs';

const execFileAsync = promisify(execFile);
const CONTROL_CHAR_REGEX = /[\r\n\0]/;
const DEFAULT_PATHEXT = ['.com', '.exe', '.bat', '.cmd'];
const PROTECTED_PROCESS_NAME_REGEX =
  /^(?:system|svchost\.exe|wininit\.exe|services\.exe|lsass\.exe|csrss\.exe|smss\.exe|winlogon\.exe|init|systemd|launchd)$/i;

function assertNoControlChars(value, label) {
  const str = String(value);
  if (CONTROL_CHAR_REGEX.test(str)) {
    throw new Error(`${label} 包含非法的换行或空字节控制字符`);
  }
  return str;
}

function getEnvCaseInsensitive(env, targetKey) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(env, targetKey)) return env[targetKey];
  const lower = targetKey.toLowerCase();
  for (const [key, val] of Object.entries(env)) {
    if (key.toLowerCase() === lower) return val;
  }
  return undefined;
}

function isExistingFile(filePath) {
  try {
    return existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutablePosixFile(filePath) {
  if (!isExistingFile(filePath)) return false;
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function tryBindHost(host, port) {
  return new Promise((resolvePromise) => {
    const server = net.createServer();
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      resolvePromise(ok);
    };
    server.unref();
    server.once('error', (err) => {
      if (host === '::1' && (err?.code === 'EADDRNOTAVAIL' || err?.code === 'EAFNOSUPPORT')) {
        done(true);
        return;
      }
      done(false);
    });
    server.once('listening', () => {
      try {
        server.close(() => done(true));
      } catch {
        done(true);
      }
    });
    try {
      server.listen({ port, host, exclusive: true });
    } catch {
      done(false);
    }
  });
}

/**
 * 双栈检测本机端口是否空闲（依次试绑 127.0.0.1 与 ::1；系统不支持 IPv6 时忽略 ::1）
 */
export async function isPortFree(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  const ipv4Free = await tryBindHost('127.0.0.1', port);
  if (!ipv4Free) return false;
  return tryBindHost('::1', port);
}

/**
 * 从 startPort 起向上连续查找可用端口
 */
export async function findFreePort(startPort, maxAttempts = 50) {
  if (!Number.isInteger(startPort) || startPort < 1 || startPort > 65535) return null;
  const attempts = Number.isInteger(maxAttempts) && maxAttempts > 0 ? maxAttempts : 50;
  for (let i = 0; i < attempts; i++) {
    const candidate = startPort + i;
    if (candidate > 65535) break;
    if (await isPortFree(candidate)) {
      return candidate;
    }
  }
  return null;
}

function tryConnectHost(host, port, timeoutMs) {
  return new Promise((resolvePromise) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.destroy();
      } catch {
        // 忽略清理异常
      }
      resolvePromise(ok);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

/**
 * TCP 探活本机端口（同时探测 127.0.0.1 与 ::1，任一连通即返回 true）
 */
export async function isPortListening(port, timeoutMs = 200) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  const ms = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Math.round(Number(timeoutMs)) : 200;
  return new Promise((resolvePromise) => {
    let pending = 2;
    let finished = false;
    const onResult = (ok) => {
      if (finished) return;
      if (ok) {
        finished = true;
        resolvePromise(true);
        return;
      }
      pending -= 1;
      if (pending <= 0) {
        finished = true;
        resolvePromise(false);
      }
    };
    tryConnectHost('127.0.0.1', port, ms).then(onResult);
    tryConnectHost('::1', port, ms).then(onResult);
  });
}

/**
 * 按新端口替换启动参数中的显式端口声明（不修改原数组）
 */
export function rewritePortInArgs(args, oldPort, newPort) {
  if (!Array.isArray(args)) return [];
  const nextArgs = args.map((item) => String(item));
  if (!Number.isInteger(oldPort) || !Number.isInteger(newPort) || oldPort === newPort) {
    return nextArgs;
  }

  const oldStr = String(oldPort);
  const newStr = String(newPort);
  const urlPortRegex = new RegExp(
    `(https?:\\/\\/(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1\\]|\\[::\\]|\\*|\\+|[\\w.-]+)):${oldStr}(?=$|[/?#;,'\\"\\s])`,
    'gi'
  );
  const hostPortRegex = new RegExp(
    `(^|[\\s=;])((?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1\\]|\\[::\\])):(${oldStr})(?=$|[/?#;,\\s])`,
    'gi'
  );

  for (let i = 0; i < nextArgs.length; i++) {
    const arg = nextArgs[i];
    if ((arg === '--port' || arg === '-p' || arg === '-Port') && i + 1 < nextArgs.length && nextArgs[i + 1] === oldStr) {
      nextArgs[i + 1] = newStr;
      i += 1;
      continue;
    }
    if (arg === `--port=${oldStr}` || arg === `-p=${oldStr}`) {
      nextArgs[i] = arg.slice(0, arg.length - oldStr.length) + newStr;
      continue;
    }
    if (arg.includes(`:${oldStr}`)) {
      let updated = arg.replace(urlPortRegex, `$1:${newStr}`);
      updated = updated.replace(hostPortRegex, (full, prefix, host) => `${prefix}${host}:${newStr}`);
      nextArgs[i] = updated;
    }
  }
  return nextArgs;
}

function getWindowsPathExts(env) {
  const raw = getEnvCaseInsensitive(env, 'PATHEXT');
  if (typeof raw !== 'string' || !raw.trim()) return DEFAULT_PATHEXT;
  const exts = raw
    .split(';')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.startsWith('.'));
  return exts.length > 0 ? exts : DEFAULT_PATHEXT;
}

function hasExplicitWindowsPathExt(fileName, exts) {
  const lower = fileName.toLowerCase();
  return exts.some((ext) => lower.endsWith(ext));
}

/**
 * 解析可执行文件真实路径并判定是否为 Windows 批处理脚本（.cmd / .bat）
 */
export function resolveExecutable(executable, options = {}) {
  const rawExec = assertNoControlChars(executable, '可执行文件').trim();
  if (!rawExec) {
    throw new Error('可执行文件名称不能为空');
  }

  const platform = options?.platform || process.platform;
  const env = options?.env || process.env;
  const cwd = options?.cwd || process.cwd();
  const isWin = platform === 'win32';
  const hasPathSep = rawExec.includes('/') || rawExec.includes('\\') || (isWin && /^[A-Za-z]:/.test(rawExec));

  if (isWin) {
    const pathext = getWindowsPathExts(env);
    const hasExt = hasExplicitWindowsPathExt(rawExec, pathext);
    const tryResolveInDir = (candidateBase) => {
      if (hasExt && isExistingFile(candidateBase)) {
        return candidateBase;
      }
      if (!hasExt) {
        for (const ext of pathext) {
          const withExt = `${candidateBase}${ext}`;
          if (isExistingFile(withExt)) {
            return withExt;
          }
        }
      }
      return null;
    };

    if (hasPathSep) {
      const target = isAbsolute(rawExec) ? rawExec : resolve(cwd, rawExec);
      const found = tryResolveInDir(target) || (isExistingFile(target) ? target : target);
      return {
        resolved: found,
        isBatch: /\.(cmd|bat)$/i.test(found)
      };
    }

    const rawPath = getEnvCaseInsensitive(env, 'PATH') || '';
    const dirs = rawPath.split(';').map((d) => d.trim().replace(/^"+|"+$/g, '')).filter(Boolean);
    for (const dir of dirs) {
      const found = tryResolveInDir(join(dir, rawExec));
      if (found) {
        return {
          resolved: found,
          isBatch: /\.(cmd|bat)$/i.test(found)
        };
      }
    }

    return {
      resolved: rawExec,
      isBatch: /\.(cmd|bat)$/i.test(rawExec)
    };
  }

  // POSIX 路径解析
  if (hasPathSep) {
    const target = isAbsolute(rawExec) ? rawExec : resolve(cwd, rawExec);
    return { resolved: target, isBatch: false };
  }

  const rawPath = getEnvCaseInsensitive(env, 'PATH') || '';
  const dirs = rawPath.split(delimiter).map((d) => d.trim()).filter(Boolean);
  for (const dir of dirs) {
    const candidate = join(dir, rawExec);
    if (isExecutablePosixFile(candidate)) {
      return { resolved: candidate, isBatch: false };
    }
  }
  return { resolved: rawExec, isBatch: false };
}

function escapeCmdMeta(text) {
  return text.replace(/([()%!^"<>&|])/g, '^$1');
}

function quoteForWinArgv(text) {
  const escaped = text.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1');
  return `"${escaped}"`;
}

/**
 * 构造安全的跨平台 spawn 规格（全程禁止 shell: true）
 */
export function buildSafeSpawnSpec(executable, args = [], options = {}) {
  const execStr = assertNoControlChars(executable, '可执行文件');
  if (!execStr.trim()) {
    throw new Error('可执行文件不能为空');
  }
  if (args !== undefined && args !== null && !Array.isArray(args)) {
    throw new Error('启动参数 runtimeArgs 必须为数组');
  }
  const safeArgs = (args || []).map((item, idx) => assertNoControlChars(item, `启动参数[${idx}]`));

  const platform = options?.platform || process.platform;
  const env = options?.env || process.env;
  const cwd = options?.cwd !== undefined ? assertNoControlChars(options.cwd, '工作目录') : undefined;

  const { resolved, isBatch } = resolveExecutable(execStr, { platform, env, cwd });

  if (platform === 'win32' && isBatch) {
    if (/["%!\r\n\0]/.test(resolved)) {
      throw new Error('批处理可执行文件路径包含非法字符（引号或环境变量符号）');
    }
    const rawComspec = getEnvCaseInsensitive(env, 'ComSpec');
    const comspec =
      typeof rawComspec === 'string' &&
      !CONTROL_CHAR_REGEX.test(rawComspec) &&
      /^(?:cmd(?:\.exe)?|[A-Za-z]:\\(?:[^"<>|*?]+\\)*cmd\.exe)$/i.test(rawComspec.trim())
        ? rawComspec.trim()
        : 'cmd.exe';
    const quotedArgs = safeArgs.map((arg) => escapeCmdMeta(escapeCmdMeta(quoteForWinArgv(arg))));
    const inner = quotedArgs.length > 0 ? `"${resolved}" ${quotedArgs.join(' ')}` : `"${resolved}"`;
    const escapedLine = `"${inner}"`;
    return {
      command: comspec,
      args: ['/d', '/s', '/c', escapedLine],
      options: {
        shell: false,
        windowsVerbatimArguments: true,
        windowsHide: true,
        cwd,
        env
      }
    };
  }

  if (platform === 'win32') {
    return {
      command: resolved,
      args: safeArgs,
      options: {
        shell: false,
        windowsHide: true,
        cwd,
        env
      }
    };
  }

  return {
    command: resolved,
    args: safeArgs,
    options: {
      shell: false,
      detached: true,
      cwd,
      env
    }
  };
}

function runCommandNoThrow(command, args) {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise();
    };
    let child;
    try {
      child = spawn(command, args, {
        shell: false,
        windowsHide: true,
        stdio: 'ignore'
      });
    } catch {
      finish();
      return;
    }
    const timer = setTimeout(finish, 4000);
    if (typeof timer.unref === 'function') timer.unref();
    child.once('close', finish);
    child.once('error', finish);
  });
}

async function waitUntilPidDead(pid, timeoutMs, isAlive) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (isAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 40));
  }
  return true;
}

/**
 * 跨平台彻底清理进程树，防止僵尸端口残留
 */
export async function killProcessTree(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const {
    platform = process.platform,
    graceMs = 3000,
    isAlive = isPidAlive
  } = options || {};

  const grace = Number.isFinite(Number(graceMs)) && Number(graceMs) >= 0 ? Number(graceMs) : 3000;

  if (platform === 'win32') {
    if (!isAlive(pid)) return;
    await runCommandNoThrow('taskkill', ['/PID', String(pid), '/T']);
    if (await waitUntilPidDead(pid, grace, isAlive)) return;
    await runCommandNoThrow('taskkill', ['/PID', String(pid), '/T', '/F']);
    await waitUntilPidDead(pid, 2000, isAlive);
    return;
  }

  const hasCustomAlive = typeof options?.isAlive === 'function';
  const isGroupOrPidAlive = (targetPid) => {
    if (hasCustomAlive) return options.isAlive(targetPid);
    try {
      process.kill(-targetPid, 0);
      return true;
    } catch (err) {
      if (err?.code && err.code !== 'ESRCH') return true;
    }
    return isPidAlive(targetPid);
  };
  if (!isGroupOrPidAlive(pid)) return;

  try {
    process.kill(-pid, 'SIGTERM');
  } catch (err) {
    if (err?.code === 'ESRCH' || err?.code === 'EPERM') {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // 已退出时忽略
      }
    }
  }
  if (await waitUntilPidDead(pid, grace, isGroupOrPidAlive)) return;

  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 已退出时忽略
    }
  }
  await waitUntilPidDead(pid, 1500, isGroupOrPidAlive);
}

function parseCsvLine(line) {
  const fields = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields;
}

async function execCommandText(runExec, file, args, timeoutMs = 3000) {
  try {
    const res = await runExec(file, args, {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024
    });
    if (typeof res === 'string') return res;
    return String(res?.stdout ?? '');
  } catch {
    return '';
  }
}

function parseWindowsNetstatPid(stdout, port) {
  if (!stdout) return null;
  const lines = stdout.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 5) continue;
    if (parts[0].toUpperCase() !== 'TCP') continue;
    if (parts[3].toUpperCase() !== 'LISTENING') continue;

    const localAddr = parts[1];
    const colonIdx = localAddr.lastIndexOf(':');
    if (colonIdx <= 0) continue;
    const portStr = localAddr.slice(colonIdx + 1);
    if (!/^\d+$/.test(portStr)) continue;
    const localPort = Number.parseInt(portStr, 10);
    if (localPort !== port) continue;

    const pidStr = parts[4];
    if (!/^\d+$/.test(pidStr)) continue;
    const pid = Number.parseInt(pidStr, 10);
    if (Number.isInteger(pid) && pid > 0) {
      return pid;
    }
  }
  return null;
}

function parseWindowsTasklistName(stdout, pid) {
  if (!stdout) return '';
  const lines = stdout.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith('"')) continue;
    const fields = parseCsvLine(line);
    if (fields.length < 2) continue;
    const rowPid = Number.parseInt(String(fields[1]).trim(), 10);
    if (rowPid === pid) {
      return String(fields[0] || '').trim();
    }
  }
  return '';
}

function parsePosixLsofOwner(stdout) {
  if (!stdout) return null;
  const lines = stdout.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^COMMAND\s+PID\b/i.test(line)) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 2) continue;
    if (!/^\d+$/.test(cols[1])) continue;
    const pid = Number.parseInt(cols[1], 10);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const processName = cols[0].replace(/\\x20/g, ' ').trim();
    return { pid, processName };
  }
  return null;
}

/**
 * 异步探测监听指定本地 TCP 端口的进程信息（全程 Fail-Open，不阻塞事件循环）
 */
export async function findPortOwner(port, { execFileAsyncFn, platform } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  const runExec = typeof execFileAsyncFn === 'function' ? execFileAsyncFn : execFileAsync;
  const targetPlatform = platform || process.platform;

  try {
    if (targetPlatform === 'win32') {
      const netstatOut = await execCommandText(runExec, 'netstat', ['-ano'], 3000);
      const pid = parseWindowsNetstatPid(netstatOut, port);
      if (!pid) return null;

      const tasklistOut = await execCommandText(
        runExec,
        'tasklist',
        ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
        3000
      );
      const processName = parseWindowsTasklistName(tasklistOut, pid);

      let commandSummary = '';
      if (pid >= 100 && !PROTECTED_PROCESS_NAME_REGEX.test(processName)) {
        const psOut = await execCommandText(
          runExec,
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`
          ],
          1500
        );
        commandSummary = psOut.replace(/\s+/g, ' ').trim().slice(0, 240);
      }

      return {
        port,
        pid,
        processName,
        commandSummary
      };
    }

    const lsofOut = await execCommandText(
      runExec,
      'lsof',
      ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'],
      3000
    );
    const parsed = parsePosixLsofOwner(lsofOut);
    if (!parsed) return null;

    let commandSummary = '';
    if (parsed.pid >= 100 && !PROTECTED_PROCESS_NAME_REGEX.test(parsed.processName)) {
      const psOut = await execCommandText(runExec, 'ps', ['-p', String(parsed.pid), '-o', 'args='], 1500);
      commandSummary = psOut.replace(/\s+/g, ' ').trim().slice(0, 240);
    }

    return {
      port,
      pid: parsed.pid,
      processName: parsed.processName,
      commandSummary
    };
  } catch {
    return null;
  }
}

/**
 * 经 TOCTOU 二次校验与系统进程白名单防护后，安全终止占端口进程树
 */
export async function killPortOwner({ port, pid, confirmPid, findPortOwnerFn, killProcessTreeFn } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return {
      ok: false,
      code: 'INVALID_PORT',
      error: '端口号必须为 1..65535 之间的整数'
    };
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    return {
      ok: false,
      code: 'INVALID_PID',
      error: '目标进程 PID 必须为正整数'
    };
  }
  if (pid !== confirmPid) {
    return {
      ok: false,
      code: 'PID_MISMATCH',
      error: '确认 PID 与目标 PID 不一致，已拒绝终止操作'
    };
  }
  if (confirmPid < 100) {
    return {
      ok: false,
      code: 'PROTECTED_PROCESS',
      error: `拒绝终止系统保留低位进程（PID ${confirmPid}）`
    };
  }
  if (
    confirmPid === process.pid ||
    (Number.isInteger(process.ppid) && process.ppid > 0 && confirmPid === process.ppid)
  ) {
    return {
      ok: false,
      code: 'PROTECTED_PROCESS',
      error: `拒绝终止当前或父级宿主进程（PID ${confirmPid}）`
    };
  }

  const findOwner = typeof findPortOwnerFn === 'function' ? findPortOwnerFn : findPortOwner;
  let current = null;
  try {
    current = await findOwner(port);
  } catch {
    current = null;
  }

  if (!current || !Number.isInteger(current.pid)) {
    return {
      ok: false,
      code: 'PORT_NOT_OCCUPIED',
      error: `端口 ${port} 当前未被任何进程监听占用`
    };
  }

  if (current.pid !== confirmPid) {
    return {
      ok: false,
      code: 'PORT_OWNER_CHANGED',
      current,
      error: `端口 ${port} 当前占用者已变更为 PID ${current.pid}（${current.processName || '未知进程'}），已取消终止`
    };
  }

  const processName = String(current.processName || '').trim();
  if (!processName) {
    return {
      ok: false,
      code: 'PROTECTED_PROCESS',
      current,
      error: '无法识别占端口进程名称，出于安全拒绝终止'
    };
  }
  if (PROTECTED_PROCESS_NAME_REGEX.test(processName)) {
    return {
      ok: false,
      code: 'PROTECTED_PROCESS',
      current,
      error: `拒绝终止受保护的系统关键进程：${processName}`
    };
  }

  const killTree = typeof killProcessTreeFn === 'function' ? killProcessTreeFn : killProcessTree;
  try {
    await killTree(confirmPid);
  } catch (err) {
    return {
      ok: false,
      code: 'KILL_FAILED',
      error: err?.message || '终止占端口进程树失败'
    };
  }

  return {
    ok: true,
    port,
    pid: confirmPid,
    processName
  };
}
