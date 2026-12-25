/**
 * Antigravity 2.40 的 Hub 可由本机语言服务以 HTTP 承载。
 * 必须先把页面来源与宿主关联，不能只凭窗口标题、路由或页面上的某个控件授权。
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

function localUrl(value, protocols) {
  try {
    const u = new URL(value);
    if (!protocols.includes(u.protocol) || !LOOPBACK.has(u.hostname) || u.username || u.password) return null;
    return u;
  } catch {
    return null;
  }
}

/** 列举窗口及确认主框架时使用相同的内置路由范围。 */
export function httpPageOrigin(url) {
  const page = localUrl(url, ['http:']);
  if (!page?.port) return '';
  if (!/^\/(?:index\.html|(?:c|forked|view|battle)\/[^/]+(?:\/.*)?|(?:feeds|settings|automations|customizations|plugins|tiangong)(?:\/.*)?)?$/.test(page.pathname)) return '';
  return page.origin;
}

export function httpHubOrigin(target, port) {
  if (target?.type !== 'page' || !Number.isInteger(port)) return '';
  const ws = localUrl(target.webSocketDebuggerUrl, ['ws:', 'wss:']);
  if (!ws || Number(ws.port) !== port || !ws.pathname.startsWith('/devtools/page/')) return '';
  return httpPageOrigin(target.url);
}

export function matchesLocalService(origin, address) {
  const raw = typeof address === 'string' ? address.trim() : '';
  if (!raw) return false;
  const page = localUrl(origin, ['http:']);
  const service = localUrl(/^https?:\/\//i.test(raw) ? raw : 'http://' + raw, ['http:']);
  // 宿主常用 localhost 声明 IPv4 服务。同端口的 IPv6 可能是另一进程。
  return Boolean(page?.port && service && page.port === service.port &&
    ((page.hostname === '[::1]') === (service.hostname === '[::1]')) &&
    service.pathname === '/' && !service.search && !service.hash);
}

// 部分 Windows 桌面启动方式没有传递语言服务地址。此时只接受同一安装下的宿主进程
// 及其直接启动的语言服务。脚本只回传布尔结果，不读取命令行、标题、会话或应用数据。
const VERIFIED_LISTENER_TTL_MS = 60_000;
const verifiedListeners = new Map();
const verifiedInFlight = new Map();
let verifiedListenerEpoch = 0;

export function clearVerifiedDesktopListenerCache() {
  verifiedListenerEpoch += 1;
  verifiedListeners.clear();
  verifiedInFlight.clear();
}

const NETSTAT_LOOPBACK_LISTEN_RE = /^\s*TCP\s+(127\.0\.0\.1|\[::1\]):(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i;

/**
 * 解析 Windows netstat -ano 输出中指定端口在本地回环（127.0.0.1 / ::1）上的监听 PID 集合
 */
export function parseNetstatListeningPids(stdout, targetPorts) {
  const wanted = new Set(targetPorts.map((p) => Number(p)).filter((p) => Number.isInteger(p) && p >= 1 && p <= 65535));
  const byPort = new Map();
  for (const p of wanted) byPort.set(p, new Set());
  if (typeof stdout !== 'string' || !stdout || wanted.size === 0) return byPort;
  const lines = stdout.split(/\r?\n/);
  for (const line of lines) {
    const m = NETSTAT_LOOPBACK_LISTEN_RE.exec(line);
    if (!m) continue;
    const portNum = Number(m[2]);
    if (!wanted.has(portNum)) continue;
    const pid = Number(m[3]);
    if (Number.isSafeInteger(pid) && pid > 0) {
      byPort.get(portNum).add(pid);
    }
  }
  return byPort;
}

// 轻量 WMI 进程归属核验：直调 .NET ManagementObjectSearcher，免加载 NetTCPIP 与 CimCmdlets 重模块
const FAST_PROCESS_CHECK = `
$ErrorActionPreference = 'Stop'
$dp = [int]$env:TG_DESKTOP_PID
$hp = [int]$env:TG_HUB_PID
$s = New-Object System.Management.ManagementObjectSearcher("SELECT ProcessId,ParentProcessId,ExecutablePath FROM Win32_Process WHERE ProcessId=$dp OR ProcessId=$hp")
$map = @{}
foreach ($p in $s.Get()) { $map[[int]$p['ProcessId']] = $p }
$d = $map[$dp]
$h = $map[$hp]
if ($d -and $h -and $d['ExecutablePath'] -eq $env:TG_DESKTOP_EXE -and $h['ExecutablePath'] -eq $env:TG_HUB_EXE -and [int]$h['ParentProcessId'] -eq [int]$d['ProcessId']) { Write-Output 'verified' }
`;

// 仅在 netstat.exe 不可用时兜底使用的原版单次 PowerShell 校验
const OWNER_CHECK_FALLBACK = `
$ErrorActionPreference = 'Stop'
$sockets = Get-NetTCPConnection -State Listen -LocalPort @([int]$env:TG_HUB_PORT, [int]$env:TG_DESKTOP_PORT)
function Get-TianGongListener([int]$number) {
  $owners = @($sockets | Where-Object { $_.LocalPort -eq $number -and $_.LocalAddress -in '127.0.0.1','::1' } |
    Select-Object -ExpandProperty OwningProcess -Unique)
  if ($owners.Count -ne 1) { throw 'unknown' }
  Get-CimInstance Win32_Process -Filter ('ProcessId=' + $owners[0])
}
$desktop = Get-TianGongListener $env:TG_DESKTOP_PORT
$hub = Get-TianGongListener $env:TG_HUB_PORT
if ($desktop.ExecutablePath -eq $env:TG_DESKTOP_EXE -and $hub.ExecutablePath -eq $env:TG_HUB_EXE -and
    $hub.ParentProcessId -eq $desktop.ProcessId) { Write-Output 'verified' }
`;

function verifyPidsViaFastWmi(system, desktop, hubExe, desktopPid, hubPid) {
  return new Promise((resolve) => {
    execFile(
      join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', FAST_PROCESS_CHECK],
      {
        windowsHide: true,
        timeout: 4500,
        maxBuffer: 16384,
        env: {
          SystemRoot: system,
          WINDIR: system,
          PATH: join(system, 'System32'),
          TG_DESKTOP_PID: String(desktopPid),
          TG_HUB_PID: String(hubPid),
          TG_DESKTOP_EXE: desktop,
          TG_HUB_EXE: hubExe
        }
      },
      (error, stdout) => resolve(!error && stdout.trim() === 'verified')
    );
  });
}

function verifyViaPowerShellFallback(system, desktop, hubExe, hubPort, desktopPort) {
  return new Promise((resolve) => {
    execFile(
      join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', OWNER_CHECK_FALLBACK],
      {
        windowsHide: true,
        timeout: 6000,
        maxBuffer: 16384,
        env: {
          SystemRoot: system,
          WINDIR: system,
          PATH: join(system, 'System32'),
          TG_HUB_PORT: String(hubPort),
          TG_DESKTOP_PORT: String(desktopPort),
          TG_DESKTOP_EXE: desktop,
          TG_HUB_EXE: hubExe
        }
      },
      (error, stdout) => resolve(!error && stdout.trim() === 'verified')
    );
  });
}

export function verifyDesktopListener(origin, port, env = process.env) {
  const page = localUrl(origin, ['http:']);
  const hubPort = Number(page?.port || 0);
  if (process.platform !== 'win32' || !Number.isInteger(hubPort) || hubPort < 1 || hubPort > 65535 || !Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(false);
  }
  const desktop = basename(process.execPath).toLowerCase() === 'antigravity.exe'
    ? process.execPath : env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'antigravity', 'Antigravity.exe');
  const system = process.env.SystemRoot;
  if (!system || !desktop || !existsSync(desktop)) return Promise.resolve(false);

  const cacheKey = `${origin}|${port}|${desktop}`;
  const cachedAt = verifiedListeners.get(cacheKey);
  if (cachedAt && Date.now() - cachedAt < VERIFIED_LISTENER_TTL_MS) {
    return Promise.resolve(true);
  }
  if (verifiedInFlight.has(cacheKey)) {
    return verifiedInFlight.get(cacheKey);
  }

  const hubExe = join(dirname(desktop), 'resources', 'bin', 'language_server.exe');
  const startEpoch = verifiedListenerEpoch;
  const job = new Promise((resolve) => {
    execFile(
      join(system, 'System32', 'netstat.exe'),
      ['-ano'],
      {
        windowsHide: true,
        timeout: 3000,
        maxBuffer: 2 * 1024 * 1024,
        env: { SystemRoot: system, WINDIR: system, PATH: join(system, 'System32') }
      },
      async (netstatErr, stdout) => {
        if (netstatErr || typeof stdout !== 'string') {
          resolve(await verifyViaPowerShellFallback(system, desktop, hubExe, hubPort, port));
          return;
        }
        const byPort = parseNetstatListeningPids(stdout, [port, hubPort]);
        const desktopPids = byPort.get(port);
        const hubPids = byPort.get(hubPort);
        if (!desktopPids || desktopPids.size !== 1 || !hubPids || hubPids.size !== 1) {
          resolve(false);
          return;
        }
        const [desktopPid] = desktopPids;
        const [hubPid] = hubPids;
        resolve(await verifyPidsViaFastWmi(system, desktop, hubExe, desktopPid, hubPid));
      }
    );
  }).then((ok) => {
    if (startEpoch === verifiedListenerEpoch) {
      if (ok) {
        verifiedListeners.set(cacheKey, Date.now());
      } else {
        verifiedListeners.delete(cacheKey);
      }
    }
    return ok;
  }).finally(() => {
    if (verifiedInFlight.get(cacheKey) === job) {
      verifiedInFlight.delete(cacheKey);
    }
  });

  verifiedInFlight.set(cacheKey, job);
  return job;
}

/** 等待宿主导航实际出现。语言服务也可提供其他页面，不向这些页面或内嵌框架建立绑定。 */
export function httpHubProbe(origin) {
  return `(function(){
    try {
      if (globalThis.top !== globalThis || location.origin !== ${JSON.stringify(origin)}) return false;
      if (!globalThis.electronNative || !globalThis.agent || !globalThis.nativeStorage) return false;
      const nav = document.querySelector('[data-testid="sidebar-navigation-items"]');
      return !!(nav && (document.querySelector('[data-testid="plugins-button"]') ||
        document.querySelector('[data-testid="new-conversation-button"]')));
    } catch { return false; }
  })()`;
}
