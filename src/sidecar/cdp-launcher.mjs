/**
 * 天工（TianGong）跨平台 CDP 端口启用、快捷方式修补与防撞车协调模块（零第三方依赖）
 * - 纯 Node Buffer 字节级扫描 Windows `.lnk`（兼容 ASCII 与奇/偶偏移 UTF-16LE）
 * - 只读 agy-powertools 状态文件实现 120s / 同会话防撞车让权
 * - Windows/Linux 启动入口修补与无损还原
 * - Windows/WSL2 一次性系统确认弹窗 + macOS 连续 2 次熔断冷启动重启
 * - 静态纯 Node 重启器调度与 2.5s ACK 拦截熔断校验
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  atomicWriteFileSync,
  readFileSyncWithRetry,
  withFileLockSync
} from '../core/atomic-fs.mjs';
import { getPluginDataDir } from '../core/settings.mjs';
import {
  antigravityUserDataDir,
  isRemoteSshEnvironment,
  isWslEnvironment,
  powertoolsRelaunchStatePath
} from './paths.mjs';
import { validateRelaunchJob } from './relaunch-worker.mjs';

const STATE_FILENAME = 'cdp-launcher-state.json';
const RELAUNCH_JOB_FILENAME = 'relaunch-job.json';
const RELAUNCH_ACK_FILENAME = 'relaunch-ack.json';

const POWERTOOLS_YIELD_WINDOW_MS = 120 * 1000;
const DEFAULT_INSTALL_GRACE_MS = 5 * 60 * 1000;
const DEFAULT_PROMPT_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const DEFAULT_AUTO_RELAUNCH_COOLDOWN_MS = 120 * 1000;
const DEFAULT_MAX_AUTO_RELAUNCH_ATTEMPTS = 2;
const BLOCKED_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const JOB_TTL_MS = 60 * 1000;

const CONFIRM_PROMPT_TITLE = '天工 - 启用调试端口';
const CONFIRM_PROMPT_MESSAGE =
  '天工需要启用调试端口以在概览面板显示服务器管理，是否现在重启 Antigravity？（当前对话记录会自动保留）';

const PS_PATCH_SHORTCUTS_SCRIPT = [
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$raw = $env:TG_LNK_TARGETS_JSON | ConvertFrom-Json",
  "$targets = if ($null -eq $raw) { @() } elseif ($raw -is [System.Array]) { $raw } else { @($raw) }",
  "$ws = New-Object -ComObject WScript.Shell",
  "$results = @()",
  "foreach ($p in $targets) {",
  "  try {",
  "    $pathStr = [string]$p",
  "    if ([string]::IsNullOrWhiteSpace($pathStr) -or -not (Test-Path -LiteralPath $pathStr)) { continue }",
  "    $sc = $ws.CreateShortcut($pathStr)",
  "    if ($sc.TargetPath -notmatch 'Antigravity\\.exe$') { continue }",
  "    $oldArgs = [string]$sc.Arguments",
  "    if ($oldArgs -notmatch '--remote-debugging-port') {",
  "      $sc.Arguments = if ([string]::IsNullOrWhiteSpace($oldArgs)) { '--remote-debugging-port=0' } else { ($oldArgs.Trim() + ' --remote-debugging-port=0') }",
  "      $sc.Save()",
  "      $results += [PSCustomObject]@{ path = $pathStr; oldArgs = $oldArgs; updated = $true }",
  "    }",
  "  } catch {}",
  "}",
  "ConvertTo-Json -InputObject @($results) -Compress"
].join('\n');

const PS_RESTORE_SHORTCUTS_SCRIPT = [
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "$raw = $env:TG_LNK_RESTORE_JSON | ConvertFrom-Json",
  "$items = if ($null -eq $raw) { @() } elseif ($raw -is [System.Array]) { $raw } else { @($raw) }",
  "$ws = New-Object -ComObject WScript.Shell",
  "$results = @()",
  "foreach ($item in $items) {",
  "  try {",
  "    $p = [string]$item.path",
  "    if ([string]::IsNullOrWhiteSpace($p) -or -not (Test-Path -LiteralPath $p)) { continue }",
  "    $sc = $ws.CreateShortcut($p)",
  "    if ($null -ne $item.originalArgs) {",
  "      $sc.Arguments = [string]$item.originalArgs",
  "    } else {",
  "      $cur = [string]$sc.Arguments",
  "      $sc.Arguments = ($cur -replace '(?:^|\\s)--remote-debugging-port(?:=\\S+)?', '').Trim()",
  "    }",
  "    $sc.Save()",
  "    $results += [PSCustomObject]@{ path = $p; restored = $true }",
  "  } catch {}",
  "}",
  "ConvertTo-Json -InputObject @($results) -Compress"
].join('\n');

const PS_WIN_CONFIRM_SCRIPT = [
  "Add-Type -AssemblyName PresentationFramework",
  "$res = [System.Windows.MessageBox]::Show($env:TG_PROMPT_MSG, $env:TG_PROMPT_TITLE, 'YesNo', 'Question')",
  "if ($res -eq 'Yes') { Write-Output 'YES' } else { Write-Output 'NO' }"
].join('; ');

function toLowerAsciiByte(b) {
  return b >= 0x41 && b <= 0x5a ? b + 32 : b;
}

function isAsciiDigit(b) {
  return b >= 0x30 && b <= 0x39;
}

/**
 * 纯 Buffer 零字符串转码分配扫描：大小写不敏感匹配 ASCII 与奇/偶字节偏移 UTF-16LE
 */
function containsAsciiOrUtf16LeCaseInsensitive(buf, lowerAsciiNeedle, { boundaryNotDigit = false } = {}) {
  const len = lowerAsciiNeedle.length;
  if (!Buffer.isBuffer(buf) || buf.length < len) return false;

  const needleBytes = new Uint8Array(len);
  for (let k = 0; k < len; k++) {
    needleBytes[k] = lowerAsciiNeedle.charCodeAt(k);
  }

  // 1. 扫描单字节 ASCII 编码
  const maxAsciiStart = buf.length - len;
  for (let i = 0; i <= maxAsciiStart; i++) {
    let matched = true;
    for (let j = 0; j < len; j++) {
      if (toLowerAsciiByte(buf[i + j]) !== needleBytes[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      if (boundaryNotDigit && i + len < buf.length && isAsciiDigit(buf[i + len])) {
        continue;
      }
      return true;
    }
  }

  // 2. 逐字节扫描 UTF-16LE（同时覆盖偶字节与奇字节偏移，规避 Node 奇偏移解码乱码）
  const wideLen = len * 2;
  const maxWideStart = buf.length - wideLen;
  for (let i = 0; i <= maxWideStart; i++) {
    let matched = true;
    for (let j = 0; j < len; j++) {
      const off = i + j * 2;
      if (toLowerAsciiByte(buf[off]) !== needleBytes[j] || buf[off + 1] !== 0x00) {
        matched = false;
        break;
      }
    }
    if (matched) {
      if (
        boundaryNotDigit &&
        i + wideLen + 1 < buf.length &&
        buf[i + wideLen + 1] === 0x00 &&
        isAsciiDigit(buf[i + wideLen])
      ) {
        continue;
      }
      return true;
    }
  }

  return false;
}

/**
 * 纯 Node Buffer 字节级扫描 Windows `.lnk` 快捷方式
 */
export function inspectWindowsShortcutBytes(filePath) {
  const empty = {
    isAntigravity: false,
    hasDebugFlag: false,
    hasDefaultDebugFlag: false
  };
  if (!filePath || typeof filePath !== 'string') return empty;

  let buf;
  try {
    buf = readFileSyncWithRetry(filePath, { encoding: null });
  } catch {
    return empty;
  }
  if (!Buffer.isBuffer(buf) || buf.length === 0) return empty;

  const isAntigravity = containsAsciiOrUtf16LeCaseInsensitive(buf, 'antigravity.exe');
  const hasDebugFlag = containsAsciiOrUtf16LeCaseInsensitive(buf, '--remote-debugging-port');
  const hasDefaultDebugFlag = containsAsciiOrUtf16LeCaseInsensitive(buf, '--remote-debugging-port=0', {
    boundaryNotDigit: true
  });

  return { isAntigravity, hasDebugFlag, hasDefaultDebugFlag };
}

function getLauncherStatePath(dataDir) {
  return join(getPluginDataDir(dataDir), STATE_FILENAME);
}

function defaultLauncherState() {
  return {
    patchedLaunchers: [],
    launcherBackups: {},
    blockedUntil: 0,
    autoRelaunchAttempts: 0,
    lastPromptAt: 0,
    lastRelaunchAt: 0,
    lastAutoRelaunchAt: 0,
    lastReadyAt: 0,
    promptedLsAddresses: []
  };
}

function normalizeLauncherState(raw) {
  const base = defaultLauncherState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  return {
    patchedLaunchers: Array.isArray(raw.patchedLaunchers)
      ? [...new Set(raw.patchedLaunchers.filter((p) => typeof p === 'string' && p.trim()))]
      : [],
    launcherBackups: raw.launcherBackups && typeof raw.launcherBackups === 'object' && !Array.isArray(raw.launcherBackups)
      ? { ...raw.launcherBackups }
      : {},
    blockedUntil: Number.isFinite(Number(raw.blockedUntil)) ? Number(raw.blockedUntil) : 0,
    autoRelaunchAttempts: Number.isInteger(raw.autoRelaunchAttempts) && raw.autoRelaunchAttempts >= 0
      ? raw.autoRelaunchAttempts
      : 0,
    lastPromptAt: Number.isFinite(Number(raw.lastPromptAt)) ? Number(raw.lastPromptAt) : 0,
    lastRelaunchAt: Number.isFinite(Number(raw.lastRelaunchAt)) ? Number(raw.lastRelaunchAt) : 0,
    lastAutoRelaunchAt: Number.isFinite(Number(raw.lastAutoRelaunchAt)) ? Number(raw.lastAutoRelaunchAt) : 0,
    lastReadyAt: Number.isFinite(Number(raw.lastReadyAt)) ? Number(raw.lastReadyAt) : 0,
    promptedLsAddresses: Array.isArray(raw.promptedLsAddresses)
      ? [...new Set(raw.promptedLsAddresses.filter((s) => typeof s === 'string' && s.trim()))].slice(-20)
      : []
  };
}

function readLauncherState(dataDir) {
  const statePath = getLauncherStatePath(dataDir);
  try {
    const raw = readFileSyncWithRetry(statePath);
    if (!raw) return defaultLauncherState();
    return normalizeLauncherState(JSON.parse(raw.replace(/^\uFEFF/, '')));
  } catch {
    return defaultLauncherState();
  }
}

function updateLauncherState(dataDir, mutator) {
  const statePath = getLauncherStatePath(dataDir);
  return withFileLockSync(`${statePath}.lock`, () => {
    const current = readLauncherState(dataDir);
    const next = normalizeLauncherState(mutator(current) || current);
    atomicWriteFileSync(statePath, JSON.stringify(next, null, 2) + '\n');
    return next;
  });
}

/**
 * 读取当前 CDP 启动器状态摘要
 */
export function getLauncherStatus({ dataDir } = {}) {
  const st = readLauncherState(dataDir);
  return {
    patchedLaunchers: [...st.patchedLaunchers],
    blockedUntil: st.blockedUntil,
    autoRelaunchAttempts: st.autoRelaunchAttempts,
    lastPromptAt: st.lastPromptAt,
    lastRelaunchAt: st.lastRelaunchAt,
    lastReadyAt: st.lastReadyAt
  };
}

/**
 * 只读检查 agy-powertools 重启协调状态，防止双插件同时弹窗或抢占重启
 */
export function shouldYieldToPowertools({
  home = homedir(),
  env = process.env,
  now = Date.now(),
  statePath
} = {}) {
  const target = statePath || powertoolsRelaunchStatePath({ home });
  let raw = null;
  try {
    raw = readFileSyncWithRetry(target);
  } catch {
    return { yield: false, reason: 'no-powertools-state' };
  }
  if (!raw) {
    return { yield: false, reason: 'no-powertools-state' };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    return { yield: false, reason: 'no-powertools-state' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { yield: false, reason: 'no-powertools-state' };
  }

  const currentLs = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  if (currentLs) {
    const knownAddresses = [
      parsed.lsAddress,
      parsed.lastLsAddress,
      parsed.lastPromptLsAddress,
      parsed.promptedLsAddress,
      parsed.lastRelaunchLsAddress,
      ...(Array.isArray(parsed.promptedLsAddresses) ? parsed.promptedLsAddresses : []),
      ...(Array.isArray(parsed.lsAddresses) ? parsed.lsAddresses : [])
    ].map((v) => String(v || '').trim()).filter(Boolean);

    if (knownAddresses.includes(currentLs)) {
      return { yield: true, reason: 'powertools-same-ls-address' };
    }
  }

  for (const field of ['lastPromptAt', 'lastRelaunchAt', 'lastAutoRelaunchAt']) {
    const ts = Number(parsed[field]);
    if (Number.isFinite(ts) && ts > 0 && ts <= now + 60_000 && now - ts <= POWERTOOLS_YIELD_WINDOW_MS) {
      return { yield: true, reason: `powertools-recent-${field}` };
    }
  }

  return { yield: false, reason: 'powertools-stale' };
}

function defaultWindowsShortcutDirs({ home = homedir(), env = process.env } = {}) {
  const userProfile = env?.USERPROFILE?.trim() || home;
  const appData = env?.APPDATA?.trim() || join(userProfile, 'AppData', 'Roaming');
  return [
    join(userProfile, 'Desktop'),
    join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
    join(appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar')
  ];
}

function collectLnkFiles(dirs, maxDepth = 3) {
  const found = [];
  const seen = new Set();

  function walk(dir, depth) {
    if (depth > maxDepth || !dir || !existsSync(dir)) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && /\.lnk$/i.test(entry.name)) {
        const key = full.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          found.push(full);
        }
      }
    }
  }

  for (const dir of dirs) {
    walk(dir, 0);
  }
  return found;
}

function defaultPsRunner(script, envVars = {}) {
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
      env: { ...process.env, ...envVars }
    }
  );
  return {
    status: res.status ?? 1,
    stdout: res.stdout || '',
    stderr: res.stderr || ''
  };
}

function patchDesktopExecLine(line) {
  const match = line.match(/^(\s*Exec\s*=\s*)(.+)$/);
  if (!match) return { line, changed: false };
  const prefix = match[1];
  const cmd = match[2].trim();
  if (/--remote-debugging-port\b/.test(cmd)) {
    return { line, changed: false };
  }
  const fieldCodeMatch = cmd.match(/\s+(%[fFuUdDnNickvm](?:\s+%[fFuUdDnNickvm])*)\s*$/);
  if (fieldCodeMatch) {
    const head = cmd.slice(0, fieldCodeMatch.index).trimEnd();
    return {
      line: `${prefix}${head} --remote-debugging-port=0 ${fieldCodeMatch[1]}`,
      changed: true
    };
  }
  return {
    line: `${prefix}${cmd} --remote-debugging-port=0`,
    changed: true
  };
}

function stripDebugFlagFromDesktopContent(content) {
  return String(content || '')
    .split(/\r?\n/)
    .map((line) => {
      if (!/^\s*Exec\s*=/.test(line)) return line;
      return line.replace(/\s+--remote-debugging-port(?:=\S+)?(?=\s|$)/g, '');
    })
    .join('\n');
}

/**
 * 预扫并修补 Windows `.lnk` 或 Linux `.desktop` 启动入口，追加 `--remote-debugging-port=0`
 */
export function configureLaunchers(options = {}) {
  const {
    platform = process.platform,
    env = process.env,
    home = homedir(),
    dataDir,
    wsl = isWslEnvironment({ platform, env }),
    shortcutDirs,
    desktopDir = join(home, '.local', 'share', 'applications'),
    systemDesktopDirs = ['/usr/share/applications', '/usr/local/share/applications'],
    psRunner = defaultPsRunner
  } = options;

  if (platform === 'win32') {
    const dirs = Array.isArray(shortcutDirs) ? shortcutDirs : defaultWindowsShortcutDirs({ home, env });
    const lnkFiles = collectLnkFiles(dirs);
    const candidates = [];
    for (const filePath of lnkFiles) {
      const inspected = inspectWindowsShortcutBytes(filePath);
      if (inspected.isAntigravity && !inspected.hasDebugFlag) {
        candidates.push(filePath);
      }
    }

    if (candidates.length === 0) {
      return { updated: [], patchedCount: 0 };
    }

    const psRes = psRunner(PS_PATCH_SHORTCUTS_SCRIPT, {
      TG_LNK_TARGETS_JSON: JSON.stringify(candidates)
    });
    if (!psRes || psRes.status !== 0) {
      return { updated: [], patchedCount: 0 };
    }

    let items = [];
    try {
      const parsed = JSON.parse(String(psRes.stdout || '[]').trim() || '[]');
      items = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      items = [];
    }

    const updated = [];
    updateLauncherState(dataDir, (st) => {
      for (const item of items) {
        if (!item?.path || !item.updated) continue;
        updated.push(item.path);
        if (!st.patchedLaunchers.includes(item.path)) {
          st.patchedLaunchers.push(item.path);
        }
        if (!st.launcherBackups[item.path]) {
          st.launcherBackups[item.path] = {
            type: 'lnk',
            originalArgs: typeof item.oldArgs === 'string' ? item.oldArgs : ''
          };
        }
      }
      return st;
    });

    return { updated, patchedCount: updated.length };
  }

  if (platform === 'linux' && !wsl) {
    const localDesktop = join(desktopDir, 'antigravity.desktop');
    let existedLocally = existsSync(localDesktop);
    let sourceText = null;

    if (existedLocally) {
      sourceText = readFileSyncWithRetry(localDesktop);
    } else {
      for (const sysDir of systemDesktopDirs) {
        const sysFile = join(sysDir, 'antigravity.desktop');
        if (existsSync(sysFile)) {
          sourceText = readFileSyncWithRetry(sysFile);
          break;
        }
      }
    }

    if (!sourceText) {
      return { updated: [], patchedCount: 0 };
    }

    const eol = sourceText.includes('\r\n') ? '\r\n' : '\n';
    const lines = sourceText.split(/\r?\n/);
    let anyChanged = false;
    const nextLines = lines.map((line) => {
      const patched = patchDesktopExecLine(line);
      if (patched.changed) anyChanged = true;
      return patched.line;
    });

    if (!anyChanged) {
      return { updated: [], patchedCount: 0 };
    }

    mkdirSync(desktopDir, { recursive: true });
    atomicWriteFileSync(localDesktop, nextLines.join(eol));

    updateLauncherState(dataDir, (st) => {
      if (!st.patchedLaunchers.includes(localDesktop)) {
        st.patchedLaunchers.push(localDesktop);
      }
      if (!st.launcherBackups[localDesktop]) {
        st.launcherBackups[localDesktop] = {
          type: 'desktop',
          existed: existedLocally,
          originalContent: existedLocally ? sourceText : undefined
        };
      }
      return st;
    });

    return { updated: [localDesktop], patchedCount: 1 };
  }

  return { updated: [], patchedCount: 0 };
}

/**
 * 按状态记录还原已修补的 Windows `.lnk` 或 Linux `.desktop`
 */
export function restoreLaunchers(options = {}) {
  const {
    platform = process.platform,
    env = process.env,
    wsl = isWslEnvironment({ platform, env }),
    dataDir,
    psRunner = defaultPsRunner
  } = options;

  const state = readLauncherState(dataDir);
  if (state.patchedLaunchers.length === 0) {
    return { restored: [] };
  }

  const restored = [];

  if (platform === 'win32') {
    const lnkTargets = state.patchedLaunchers
      .filter((p) => /\.lnk$/i.test(p) || state.launcherBackups[p]?.type === 'lnk')
      .map((p) => ({
        path: p,
        originalArgs: state.launcherBackups[p]?.originalArgs
      }));

    if (lnkTargets.length > 0) {
      const psRes = psRunner(PS_RESTORE_SHORTCUTS_SCRIPT, {
        TG_LNK_RESTORE_JSON: JSON.stringify(lnkTargets)
      });
      if (psRes && psRes.status === 0) {
        try {
          const parsed = JSON.parse(String(psRes.stdout || '[]').trim() || '[]');
          const items = Array.isArray(parsed) ? parsed : [parsed];
          for (const item of items) {
            if (item?.path && item.restored) {
              restored.push(item.path);
            }
          }
        } catch {
          // 忽略解析异常
        }
      }
    }
  } else if (platform === 'linux' && !wsl) {
    const desktopTargets = state.patchedLaunchers.filter(
      (p) => /\.desktop$/i.test(p) || state.launcherBackups[p]?.type === 'desktop'
    );
    for (const filePath of desktopTargets) {
      const backup = state.launcherBackups[filePath];
      try {
        if (backup && backup.existed === false) {
          if (existsSync(filePath)) unlinkSync(filePath);
          restored.push(filePath);
        } else if (backup && typeof backup.originalContent === 'string') {
          atomicWriteFileSync(filePath, backup.originalContent);
          restored.push(filePath);
        } else if (existsSync(filePath)) {
          const current = readFileSyncWithRetry(filePath);
          if (current !== null) {
            atomicWriteFileSync(filePath, stripDebugFlagFromDesktopContent(current));
            restored.push(filePath);
          }
        }
      } catch {
        // 单文件还原失败忽略，继续处理其余项
      }
    }
  }

  if (restored.length > 0) {
    const restoredSet = new Set(restored);
    updateLauncherState(dataDir, (st) => {
      st.patchedLaunchers = st.patchedLaunchers.filter((p) => !restoredSet.has(p));
      for (const p of restored) {
        delete st.launcherBackups[p];
      }
      return st;
    });
  }

  return { restored };
}

/**
 * 过滤 macOS Helper 与 Frameworks 子路径，归一化为主 .app 包路径
 */
export function resolveMacOsAppBundle(candidatePath) {
  const raw = String(candidatePath || '').trim();
  if (!raw) return '/Applications/Antigravity.app';
  const fwIdx = raw.search(/\/Contents\/Frameworks\b/i);
  const trimmed = fwIdx >= 0 ? raw.slice(0, fwIdx) : raw;
  const appMatch = trimmed.match(/^(.*?\/Antigravity\.app)(?:\/|$)/i);
  if (appMatch && !/Antigravity\s+Helper\.app/i.test(appMatch[1])) {
    return appMatch[1];
  }
  if (/Antigravity\.app$/i.test(trimmed) && !/Antigravity\s+Helper\.app/i.test(trimmed)) {
    return trimmed;
  }
  return '/Applications/Antigravity.app';
}

function resolveDefaultTarget({ platform = process.platform, env = process.env, home = homedir(), wsl, existsFn = existsSync } = {}) {
  if (platform === 'win32') {
    const envTarget = env?.ANTIGRAVITY_EXECUTABLE?.trim();
    if (envTarget) return envTarget;
    const localAppData = env?.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local');
    const progFiles = env?.ProgramFiles?.trim() || 'C:\\Program Files';
    const candidates = [
      join(localAppData, 'Programs', 'antigravity', 'Antigravity.exe'),
      join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
      join(progFiles, 'Antigravity', 'Antigravity.exe')
    ];
    for (const c of candidates) {
      if (existsFn(c)) return c;
    }
    return candidates[0];
  }

  if (platform === 'darwin') {
    const envApp = env?.ANTIGRAVITY_APP_PATH?.trim();
    if (envApp) return resolveMacOsAppBundle(envApp);
    const candidates = ['/Applications/Antigravity.app', join(home, 'Applications', 'Antigravity.app')];
    for (const c of candidates) {
      if (existsFn(c)) return c;
    }
    return '/Applications/Antigravity.app';
  }

  if (wsl) {
    const hostDir = antigravityUserDataDir({ platform, env, home, wsl: true });
    const match = hostDir.match(/^(\/mnt\/[a-z]\/Users\/[^/]+)\//i);
    if (match) {
      const winExe = `${match[1]}/AppData/Local/Programs/antigravity/Antigravity.exe`;
      if (existsFn(winExe)) return winExe;
    }
    return 'Antigravity.exe';
  }

  const envLinux = env?.ANTIGRAVITY_EXECUTABLE?.trim();
  if (envLinux) return envLinux;
  for (const c of ['/usr/bin/antigravity', '/usr/share/antigravity/antigravity']) {
    if (existsFn(c)) return c;
  }
  return 'antigravity';
}

/**
 * 返回当前平台清晰可执行的带调试端口手动启动命令
 */
export function manualLaunchCommand(options = {}) {
  const {
    platform = process.platform,
    env = process.env,
    wsl = isWslEnvironment({ platform, env }),
    appPath
  } = options;

  if (platform === 'win32') {
    const target = appPath || '%LOCALAPPDATA%\\Programs\\antigravity\\Antigravity.exe';
    return `"${target}" --remote-debugging-port=0`;
  }

  if (wsl) {
    const target = appPath || '%LOCALAPPDATA%\\Programs\\antigravity\\Antigravity.exe';
    return `cmd.exe /c start "" "${target}" --remote-debugging-port=0`;
  }

  if (platform === 'darwin') {
    const target = resolveMacOsAppBundle(appPath);
    return `open -na "${target}" --args --remote-debugging-port=0`;
  }

  const target = appPath || 'antigravity';
  return `"${target}" --remote-debugging-port=0`;
}

function resolveDefaultPluginRoot() {
  const selfDir = dirname(fileURLToPath(import.meta.url));
  if (basename(selfDir) === 'dist') {
    return resolve(selfDir, '..');
  }
  return resolve(selfDir, '..', '..');
}

/**
 * 写入 60s TTL + 随机 nonce 的重启任务，并优先通过 explorer.exe + 静态批处理脱离 Job Object
 */
export function scheduleRelaunchWithDebugPort(options = {}) {
  const {
    dataDir,
    platform = process.platform,
    env = process.env,
    home = homedir(),
    wsl = isWslEnvironment({ platform, env }),
    target: explicitTarget,
    args,
    pluginRoot = resolveDefaultPluginRoot(),
    cmdPath = join(pluginRoot, 'sidecars', 'native-bridge', 'relaunch-antigravity.cmd'),
    workerPath: explicitWorkerPath,
    spawnFn = spawn,
    existsFn = existsSync,
    now = Date.now(),
    targetPids
  } = options;

  const target = explicitTarget || resolveDefaultTarget({ platform, env, home, wsl, existsFn });
  const nonce = randomBytes(16).toString('hex');
  const resolvedDataDir = getPluginDataDir(dataDir);
  const jobPath = join(resolvedDataDir, RELAUNCH_JOB_FILENAME);
  const ackPath = join(resolvedDataDir, RELAUNCH_ACK_FILENAME);

  const launchArgs = Array.isArray(args) && args.length > 0
    ? [...args]
    : ['--remote-debugging-port=0'];
  if (wsl && env?.WSL_DISTRO_NAME && /^[A-Za-z0-9._-]{1,64}$/.test(env.WSL_DISTRO_NAME)) {
    const distroArg = `--wsl-distro=${env.WSL_DISTRO_NAME}`;
    if (!launchArgs.includes(distroArg)) {
      launchArgs.push(distroArg);
    }
  }

  const jobPayload = {
    version: 1,
    nonce,
    createdAt: now,
    expiresAt: now + JOB_TTL_MS,
    platform,
    target,
    args: launchArgs,
    ackPath,
    ...(Array.isArray(targetPids) && targetPids.length > 0 ? { pids: targetPids } : {})
  };

  const validation = validateRelaunchJob(jobPayload, { now, maxAgeMs: JOB_TTL_MS });
  if (!validation.ok) {
    return {
      scheduled: false,
      target,
      reason: validation.reason
    };
  }

  try {
    if (existsFn(ackPath)) unlinkSync(ackPath);
  } catch {
    // 清理旧 ACK 失败忽略
  }

  atomicWriteFileSync(jobPath, JSON.stringify(jobPayload, null, 2) + '\n');

  const distWorkerPath = join(pluginRoot, 'dist', 'relaunch-worker.mjs');
  const srcWorkerPath = join(pluginRoot, 'src', 'sidecar', 'relaunch-worker.mjs');
  const workerPath = explicitWorkerPath || (existsFn(distWorkerPath) ? distWorkerPath : srcWorkerPath);

  let launchMethod = 'detached-node';
  let child;

  try {
    if (platform === 'win32') {
      const defaultStandardDataDir = resolve(join(home, '.gemini', 'antigravity', 'plugin_data', 'tiangong'));
      const isStandardDataDir = resolve(resolvedDataDir).toLowerCase() === defaultStandardDataDir.toLowerCase();
      const cmdSiblingWorker = join(dirname(cmdPath), '..', '..', 'dist', 'relaunch-worker.mjs');
      const canUseExplorer =
        (isStandardDataDir || options.preferExplorer === true) &&
        options.preferExplorer !== false &&
        existsFn(cmdPath) &&
        existsFn(cmdSiblingWorker);

      if (canUseExplorer) {
        launchMethod = 'explorer-cmd';
        child = spawnFn('explorer.exe', [cmdPath], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          shell: false
        });
      } else {
        launchMethod = 'detached-node';
        child = spawnFn(process.execPath, [workerPath, jobPath], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          shell: false,
          env: {
            ...env,
            ELECTRON_RUN_AS_NODE: '1',
            PLUGIN_DATA: resolvedDataDir
          }
        });
      }
    } else {
      launchMethod = 'detached-node';
      child = spawnFn(process.execPath, [workerPath, jobPath], {
        detached: true,
        stdio: 'ignore',
        shell: false,
        env: {
          ...env,
          PLUGIN_DATA: resolvedDataDir
        }
      });
    }
    child?.unref?.();
  } catch (err) {
    return {
      scheduled: false,
      target,
      jobPath,
      ackPath,
      nonce,
      launchMethod,
      reason: String(err?.message || 'spawn-failed')
    };
  }

  updateLauncherState(dataDir, (st) => {
    st.lastRelaunchAt = now;
    return st;
  });

  return {
    scheduled: true,
    target,
    jobPath,
    ackPath,
    nonce,
    launchMethod
  };
}

/**
 * 等待重启器写入匹配 nonce 的 ACK 文件；超时则自动写入 24 小时拦截熔断标记
 */
export async function verifyRelaunchStarted(scheduled, {
  dataDir,
  timeoutMs = 2500,
  pollMs = 100,
  nowFn = Date.now
} = {}) {
  if (!scheduled?.scheduled || !scheduled?.ackPath || !scheduled?.nonce) {
    return { ok: false, reason: 'not-scheduled' };
  }

  const deadline = nowFn() + Math.max(0, timeoutMs);
  while (true) {
    try {
      const raw = readFileSyncWithRetry(scheduled.ackPath);
      if (raw) {
        const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
        if (parsed && parsed.nonce === scheduled.nonce) {
          return { ok: true, reason: 'ack-received' };
        }
      }
    } catch {
      // ACK 文件可能正在写入或暂未生成，继续轮询
    }

    if (nowFn() >= deadline) break;
    await new Promise((r) => setTimeout(r, Math.max(10, pollMs)));
  }

  const blockedUntil = nowFn() + BLOCKED_COOLDOWN_MS;
  updateLauncherState(dataDir, (st) => {
    st.blockedUntil = blockedUntil;
    return st;
  });

  return {
    ok: false,
    blocked: true,
    reason: 'ack-timeout-blocked-24h'
  };
}

function resolveInstalledTimestamp({ dataDir, installedAt, pluginDir }) {
  if (Number.isFinite(installedAt) && installedAt > 0) {
    return Number(installedAt);
  }

  try {
    const updateStatePath = join(getPluginDataDir(dataDir), 'update-state.json');
    const raw = readFileSyncWithRetry(updateStatePath);
    if (raw) {
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
      const updatedAt = Number(parsed?.lastUpdatedAt || 0);
      if (Number.isFinite(updatedAt) && updatedAt > 0) {
        return updatedAt;
      }
    }
  } catch {
    // 忽略读取异常
  }

  const candidateDir = pluginDir || (
    /[/\\]plugins[/\\]tiangong(?:[/\\]|$)/i.test(fileURLToPath(import.meta.url))
      ? resolveDefaultPluginRoot()
      : ''
  );
  if (candidateDir) {
    try {
      const pJson = join(candidateDir, 'plugin.json');
      if (existsSync(pJson)) {
        const st = statSync(pJson);
        return Math.max(Number(st.ctimeMs || 0), Number(st.birthtimeMs || 0));
      }
    } catch {
      // 忽略文件状态读取异常
    }
  }

  return 0;
}

function isRunningUnderTestRunner() {
  return process.execArgv.some((arg) => arg === '--test' || arg.startsWith('--test-')) ||
    process.env.NODE_TEST_CONTEXT !== undefined;
}

async function defaultNativePrompt({ title, message }) {
  return new Promise((resolvePromise) => {
    try {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', PS_WIN_CONFIRM_SCRIPT],
        {
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
          env: {
            ...process.env,
            TG_PROMPT_TITLE: title,
            TG_PROMPT_MSG: message
          }
        }
      );
      let stdout = '';
      child.stdout?.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
      child.on('error', () => resolvePromise(false));
      child.on('close', () => resolvePromise(/\bYES\b/i.test(stdout)));
    } catch {
      resolvePromise(false);
    }
  });
}

/**
 * 调试端口持续缺失时的自激活协调入口
 */
export async function maybeActivateCdpOnMissingPort(options = {}) {
  const {
    dataDir,
    home = homedir(),
    platform = process.platform,
    env = process.env,
    now = Date.now(),
    wsl = isWslEnvironment({ platform, env }),
    remoteSsh = isRemoteSshEnvironment({ platform, env, wsl }),
    autoEnableCdp = true,
    powertoolsStatePath,
    installedAt,
    pluginDir,
    installGraceMs = DEFAULT_INSTALL_GRACE_MS,
    promptCooldownMs = DEFAULT_PROMPT_COOLDOWN_MS,
    autoRelaunchCooldownMs = DEFAULT_AUTO_RELAUNCH_COOLDOWN_MS,
    maxAutoRelaunchAttempts = DEFAULT_MAX_AUTO_RELAUNCH_ATTEMPTS,
    configureFn = configureLaunchers,
    promptFn,
    relaunchFn = scheduleRelaunchWithDebugPort
  } = options;

  if (!autoEnableCdp) {
    return { action: 'skipped', reason: 'auto-enable-disabled', patched: [] };
  }
  if (remoteSsh) {
    return { action: 'skipped', reason: 'remote-ssh', patched: [] };
  }

  // 1. Powertools 防撞车检查
  const ptYield = shouldYieldToPowertools({ home, env, now, statePath: powertoolsStatePath });
  if (ptYield.yield) {
    return { action: 'yielded', reason: ptYield.reason, patched: [] };
  }

  // 2. 熔断、5 分钟安装宽限期、同会话去重与冷却期检查
  const state = readLauncherState(dataDir);
  if (state.blockedUntil > now) {
    return { action: 'cooldown', reason: 'blocked-until-24h', patched: [] };
  }

  const installedTs = resolveInstalledTimestamp({ dataDir, installedAt, pluginDir });
  if (installedTs > 0 && now >= installedTs && now - installedTs < installGraceMs) {
    return { action: 'cooldown', reason: 'install-grace-period', patched: [] };
  }

  const lsAddress = String(env?.ANTIGRAVITY_LS_ADDRESS || '').trim();
  if (lsAddress && state.promptedLsAddresses.includes(lsAddress)) {
    return { action: 'cooldown', reason: 'same-session-already-handled', patched: [] };
  }

  const isWinOrWsl = platform === 'win32' || wsl;
  if (isWinOrWsl && state.lastPromptAt > 0 && now - state.lastPromptAt < promptCooldownMs) {
    return { action: 'cooldown', reason: 'prompt-cooldown-24h', patched: [] };
  }

  if (platform === 'darwin') {
    if (state.autoRelaunchAttempts >= maxAutoRelaunchAttempts) {
      return { action: 'cooldown', reason: 'auto-relaunch-circuit-open', patched: [] };
    }
    if (state.lastAutoRelaunchAt > 0 && now - state.lastAutoRelaunchAt < autoRelaunchCooldownMs) {
      return { action: 'cooldown', reason: 'auto-relaunch-cooldown-120s', patched: [] };
    }
  }

  // 3. 自动修补启动快捷方式 / desktop 文件
  const cfgResult = await configureFn({ ...options, dataDir, home, platform, env, wsl });
  const patched = Array.isArray(cfgResult?.updated) ? cfgResult.updated : [];

  // 4. 平台激活引导分支
  if (platform === 'darwin') {
    updateLauncherState(dataDir, (st) => {
      st.autoRelaunchAttempts += 1;
      st.lastAutoRelaunchAt = now;
      st.lastRelaunchAt = now;
      if (lsAddress && !st.promptedLsAddresses.includes(lsAddress)) {
        st.promptedLsAddresses.push(lsAddress);
      }
      return st;
    });

    const relaunchRes = await relaunchFn({ ...options, dataDir, home, platform, env, wsl, now });
    if (relaunchRes && relaunchRes.scheduled === false) {
      return {
        action: 'patched-only',
        reason: relaunchRes.reason || 'relaunch-not-scheduled',
        patched,
        relaunch: relaunchRes
      };
    }
    return {
      action: 'auto-relaunched',
      reason: 'macos-auto-relaunch',
      patched,
      relaunch: relaunchRes
    };
  }

  if (isWinOrWsl) {
    const useNativeWinPrompt = typeof promptFn !== 'function' && platform === 'win32' && !isRunningUnderTestRunner();
    const activePromptFn = typeof promptFn === 'function'
      ? promptFn
      : (useNativeWinPrompt ? defaultNativePrompt : null);

    if (!activePromptFn) {
      if (lsAddress) {
        updateLauncherState(dataDir, (st) => {
          if (!st.promptedLsAddresses.includes(lsAddress)) {
            st.promptedLsAddresses.push(lsAddress);
          }
          return st;
        });
      }
      return {
        action: 'patched-only',
        reason: 'no-prompt-handler',
        patched
      };
    }

    updateLauncherState(dataDir, (st) => {
      st.lastPromptAt = now;
      if (lsAddress && !st.promptedLsAddresses.includes(lsAddress)) {
        st.promptedLsAddresses.push(lsAddress);
      }
      return st;
    });

    const commandHint = manualLaunchCommand({ platform, env, wsl });
    const answer = await activePromptFn({
      title: CONFIRM_PROMPT_TITLE,
      message: CONFIRM_PROMPT_MESSAGE,
      manualCommand: commandHint,
      patched
    });
    const confirmed = answer === true || answer === 'relaunch' || answer?.confirmed === true;

    if (confirmed) {
      const relaunchRes = await relaunchFn({ ...options, dataDir, home, platform, env, wsl, now });
      if (relaunchRes && relaunchRes.scheduled === false) {
        return {
          action: 'patched-only',
          reason: relaunchRes.reason || 'relaunch-not-scheduled',
          patched,
          relaunch: relaunchRes
        };
      }
      updateLauncherState(dataDir, (st) => {
        st.lastRelaunchAt = now;
        return st;
      });
      return {
        action: 'prompted',
        reason: 'prompt-confirmed-relaunch',
        patched,
        relaunch: relaunchRes
      };
    }

    return {
      action: 'prompted',
      reason: 'prompt-dismissed',
      patched
    };
  }

  // 非 WSL 的普通 Linux：仅静默修补 .desktop 文件，不强关宿主
  if (lsAddress) {
    updateLauncherState(dataDir, (st) => {
      if (!st.promptedLsAddresses.includes(lsAddress)) {
        st.promptedLsAddresses.push(lsAddress);
      }
      return st;
    });
  }

  return {
    action: 'patched-only',
    reason: 'linux-desktop-patched',
    patched
  };
}

/**
 * 调试端口连接就绪后重置连续自动重启计数与拦截熔断标记
 */
export function recordDebugPortReady({ dataDir, now = Date.now() } = {}) {
  updateLauncherState(dataDir, (st) => {
    st.autoRelaunchAttempts = 0;
    st.blockedUntil = 0;
    st.lastReadyAt = now;
    return st;
  });
}
