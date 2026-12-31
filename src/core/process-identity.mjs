/**
 * 跨平台进程身份与诞生时刻只读探测工具（零第三方依赖）
 * - 专用于 Sidecar 单实例锁与运行记录防 OS PID 复用死锁，不侵入短临界区 Hook 锁
 * - 仅在 PID 存活且本地 /health 未直接证实身份时按需调用，正常无冲突路径零额外开销
 * - 外部查询失败、超时或受限时一律返回 null（Fail-Safe），绝不误夺运行中的真实实例
 */

import { execFile } from 'node:child_process';
import { readFileSync, readlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { isPidAlive } from './atomic-fs.mjs';

export const PROC_CREATED_AT_TOLERANCE_MS = 15_000;
export const RECORD_CAUSALITY_GRACE_MS = 60_000;

const ALLOWED_RUNTIME_BASES = new Set([
  'node',
  'nodejs',
  'antigravity',
  'electron',
  'bun',
  'deno',
  'iojs'
]);

const HOST_ELECTRON_BASES = new Set(['antigravity', 'electron']);

const WINDOWS_PROCESS_INSPECT_SCRIPT = `
$ErrorActionPreference = 'Stop'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8NoBom
$OutputEncoding = $utf8NoBom
$pidVal = [int]$env:TG_TARGET_PID
$s = New-Object System.Management.ManagementObjectSearcher("SELECT ProcessId,Name,ExecutablePath,CommandLine,CreationDate FROM Win32_Process WHERE ProcessId=$pidVal")
$found = $null
foreach ($p in $s.Get()) { $found = $p; break }
if (-not $found) {
  Write-Output '{"alive":false}'
  exit 0
}
$createdMs = 0
if ($found['CreationDate']) {
  $dt = [System.Management.ManagementDateTimeConverter]::ToDateTime([string]$found['CreationDate']).ToUniversalTime()
  $epoch = New-Object DateTime 1970,1,1,0,0,0,([DateTimeKind]::Utc)
  $createdMs = [int64][Math]::Floor(($dt - $epoch).TotalMilliseconds)
}
$nameVal = if ($null -ne $found['Name']) { [string]$found['Name'] } else { '' }
$exeVal = if ($null -ne $found['ExecutablePath']) { [string]$found['ExecutablePath'] } else { '' }
$cmdVal = if ($null -ne $found['CommandLine']) { [string]$found['CommandLine'] } else { '' }
if ($cmdVal.Length -gt 8192) {
  $cmdVal = $cmdVal.Substring(0, 4096) + ' ... ' + $cmdVal.Substring($cmdVal.Length - 4096)
}
$out = [ordered]@{
  alive = $true
  pid = [int]$found['ProcessId']
  name = $nameVal
  executablePath = $exeVal
  commandLine = $cmdVal
  createdAtMs = [int64]$createdMs
}
$out | ConvertTo-Json -Compress
`;

/**
 * 估算当前 Node 进程诞生时刻（UTC 毫秒，零子进程开销）
 */
export function getSelfProcessCreatedAtMs(nowMs = Date.now(), uptimeSec = process.uptime()) {
  const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const safeUp = Number.isFinite(uptimeSec) && uptimeSec >= 0 ? uptimeSec : 0;
  return Math.max(1, Math.round(safeNow - safeUp * 1000));
}

function normalizeBinaryBase(rawPathOrName) {
  const clean = String(rawPathOrName || '').trim().replace(/\s+\(deleted\)$/i, '');
  if (!clean) return '';
  const base = basename(clean.replace(/\\/g, '/')).toLowerCase();
  return base.endsWith('.exe') ? base.slice(0, -4) : base;
}

function isLikelyRuntimeBinary(base) {
  if (!base) return true;
  if (ALLOWED_RUNTIME_BASES.has(base)) return true;
  if (/^(?:node|antigravity|electron|bun|deno|iojs)(?:[-.\d].*)?$/.test(base)) return true;
  if (base.includes('antigravity') || base.includes('agy-node')) return true;
  return false;
}

function inspectWindowsProcess(pid, { execFileImpl = execFile, timeoutMs = 4500, env = process.env } = {}) {
  const system = env.SystemRoot || env.WINDIR;
  if (!system) return Promise.resolve(null);
  const psExe = join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve) => {
    execFileImpl(
      psExe,
      ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_INSPECT_SCRIPT],
      {
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 256 * 1024,
        env: {
          SystemRoot: system,
          WINDIR: system,
          PATH: join(system, 'System32'),
          TG_TARGET_PID: String(pid)
        }
      },
      (err, stdout) => {
        if (err || typeof stdout !== 'string' || !stdout.trim()) {
          resolve(null);
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim());
          if (!parsed || typeof parsed !== 'object') {
            resolve(null);
            return;
          }
          if (parsed.alive === false) {
            resolve({ alive: false, pid });
            return;
          }
          resolve({
            alive: true,
            pid: Number(parsed.pid) || pid,
            name: typeof parsed.name === 'string' ? parsed.name : '',
            executablePath: typeof parsed.executablePath === 'string' ? parsed.executablePath : '',
            commandLine: typeof parsed.commandLine === 'string' ? parsed.commandLine : '',
            createdAtMs: Number.isFinite(Number(parsed.createdAtMs)) ? Number(parsed.createdAtMs) : 0
          });
        } catch {
          resolve(null);
        }
      }
    );
  });
}

function inspectLinuxProcess(pid, { readFileSyncImpl = readFileSync, readlinkSyncImpl = readlinkSync } = {}) {
  try {
    const statRaw = readFileSyncImpl(`/proc/${pid}/stat`, 'utf8');
    const closeIdx = statRaw.lastIndexOf(')');
    const openIdx = statRaw.indexOf('(');
    if (openIdx < 0 || closeIdx <= openIdx) return null;
    const comm = statRaw.slice(openIdx + 1, closeIdx);
    const rest = statRaw.slice(closeIdx + 2).trim().split(/\s+/);
    // stat 字段从 pid(1), (comm)(2) 之后第 3 个起：starttime 为第 22 字段，即 rest[19]
    const startTicks = Number(rest[19]);
    let createdAtMs = 0;
    if (Number.isFinite(startTicks) && startTicks >= 0) {
      try {
        const procStat = readFileSyncImpl('/proc/stat', 'utf8');
        const btimeMatch = /^btime\s+(\d+)/m.exec(procStat);
        if (btimeMatch) {
          const btimeSec = Number(btimeMatch[1]);
          if (Number.isFinite(btimeSec) && btimeSec > 0) {
            createdAtMs = Math.round((btimeSec + startTicks / 100) * 1000);
          }
        }
      } catch {
        // 忽略 /proc/stat 读取异常
      }
    }
    let commandLine = '';
    try {
      commandLine = readFileSyncImpl(`/proc/${pid}/cmdline`, 'utf8').replace(/\0+/g, ' ').trim();
    } catch {
      // 权限不足时忽略
    }
    let executablePath = '';
    try {
      executablePath = readlinkSyncImpl(`/proc/${pid}/exe`);
    } catch {
      // 权限不足时忽略
    }
    return {
      alive: true,
      pid,
      name: comm,
      executablePath,
      commandLine,
      createdAtMs
    };
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ESRCH') {
      return { alive: false, pid };
    }
    return null;
  }
}

function runPsField(field, pid, { execFileImpl, timeoutMs }) {
  return new Promise((resolve) => {
    execFileImpl(
      'ps',
      ['-o', `${field}=`, '-p', String(pid)],
      {
        timeout: timeoutMs,
        maxBuffer: 128 * 1024,
        env: { ...process.env, LC_ALL: 'C' }
      },
      (err, stdout) => {
        if (err || typeof stdout !== 'string') {
          resolve(null);
          return;
        }
        resolve(stdout.trim());
      }
    );
  });
}

async function inspectDarwinProcess(pid, { execFileImpl = execFile, timeoutMs = 3000, isAlive = isPidAlive } = {}) {
  // 分字段独立查询，避免 macOS 路径含空格（如 Visual Studio Code.app）时单行分割截断 comm
  const [lstartRaw, commRaw, argsRaw] = await Promise.all([
    runPsField('lstart', pid, { execFileImpl, timeoutMs }),
    runPsField('comm', pid, { execFileImpl, timeoutMs }),
    runPsField('args', pid, { execFileImpl, timeoutMs })
  ]);
  if (lstartRaw === null || commRaw === null) {
    return isAlive(pid) ? null : { alive: false, pid };
  }
  if (!lstartRaw && !commRaw) {
    return isAlive(pid) ? null : { alive: false, pid };
  }
  const parsedMs = lstartRaw ? Date.parse(lstartRaw) : NaN;
  const comm = commRaw.trim();
  const args = typeof argsRaw === 'string' ? argsRaw.trim() : '';
  return {
    alive: true,
    pid,
    name: basename(comm),
    executablePath: comm,
    commandLine: args,
    createdAtMs: Number.isFinite(parsedMs) ? parsedMs : 0
  };
}

/**
 * 跨平台只读查询目标 PID 的进程身份与诞生时刻
 * - 进程不存在明确返回 { alive: false, pid }
 * - 查询失败、超时或平台不支持时返回 null（调用方保守判活）
 */
export async function inspectProcessIdentity(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return { alive: false, pid };
  const isAliveFn = typeof options.isAlive === 'function' ? options.isAlive : isPidAlive;
  if (!isAliveFn(pid)) return { alive: false, pid };

  const platform = options.platform || process.platform;
  if (pid === process.pid && !options.forceOsQuery) {
    return {
      alive: true,
      pid,
      name: basename(process.execPath),
      executablePath: process.execPath,
      commandLine: process.argv.join(' '),
      createdAtMs: getSelfProcessCreatedAtMs()
    };
  }

  if (platform === 'win32') {
    return inspectWindowsProcess(pid, options);
  }
  if (platform === 'linux') {
    return inspectLinuxProcess(pid, options);
  }
  if (platform === 'darwin') {
    return inspectDarwinProcess(pid, { ...options, isAlive: isAliveFn });
  }
  return null;
}

/**
 * 裁决目标 PID 是否已不再是原 Sidecar 持有者（已退出或 PID 已被无关进程复用）
 * - procInfo 为 null 时保守返回 stale: false，绝不因查询故障误夺真活实例
 */
export function evaluateSidecarProcessStaleness(procInfo, recordMeta = {}) {
  if (!procInfo || typeof procInfo !== 'object') {
    return { stale: false, reason: 'unknown_process' };
  }
  if (procInfo.alive === false) {
    return { stale: true, reason: 'pid_exited' };
  }

  const createdAtMs = Number(procInfo.createdAtMs || 0);
  const procCreatedAt = Number(recordMeta.procCreatedAt || 0);
  const recordedAt = Number(recordMeta.recordedAt || 0);

  // 1. 新版锁/记录自带进程诞生时刻：与当前 OS 进程诞生时刻偏差超过容差即为 PID 复用
  if (
    Number.isFinite(procCreatedAt) &&
    procCreatedAt > 0 &&
    Number.isFinite(createdAtMs) &&
    createdAtMs > 0 &&
    Math.abs(createdAtMs - procCreatedAt) > PROC_CREATED_AT_TOLERANCE_MS
  ) {
    return { stale: true, reason: 'pid_reused_proc_created_mismatch' };
  }

  // 2. 因果倒置（专治旧版无 procCreatedAt 的残锁）：进程诞生晚于写锁/记录时间 60s 以上必为 PID 复用
  if (
    Number.isFinite(recordedAt) &&
    recordedAt > 0 &&
    Number.isFinite(createdAtMs) &&
    createdAtMs > 0 &&
    createdAtMs > recordedAt + RECORD_CAUSALITY_GRACE_MS
  ) {
    return { stale: true, reason: 'pid_reused_started_after_record' };
  }

  // 3. 进程映像校验：排除明确非运行时进程（如微信/浏览器/系统服务）与宿主 Chromium 子进程
  const base = normalizeBinaryBase(procInfo.executablePath || procInfo.name);
  if (base && !isLikelyRuntimeBinary(base)) {
    return { stale: true, reason: 'pid_reused_unrelated_binary' };
  }

  const cmd = String(procInfo.commandLine || '');
  if (
    base &&
    HOST_ELECTRON_BASES.has(base) &&
    /(?:^|\s)--type=/.test(cmd) &&
    !/(?:sidecar|native-bridge|main\.mjs)/i.test(cmd)
  ) {
    return { stale: true, reason: 'pid_reused_host_subprocess' };
  }

  return { stale: false, reason: 'holder_alive_or_indeterminate' };
}
