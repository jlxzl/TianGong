/**
 * 天工（TianGong）本地桌面 GUI 驱动（cua-driver）探测、状态缓存与全局子代理自动注册模块
 * - 零第三方运行时依赖、全链路 Fail-Open
 * - 不内置/不自动下载执行第三方安装脚本，仅探测本机已安装的 cua-driver 并自动兼容接入
 * - 探测到已安装且开关开启时，自动将天工内置 desktop.md 登记到 ~/.gemini/config/agents.json；
 *   未安装或关闭时自动撤回天工登记项，确保未安装机器严格 0 侵入、0 固定 Token
 */

import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry, withFileLockSync } from './atomic-fs.mjs';
import { redactCredentialText } from './privacy-redact.mjs';
import { getPluginDataDir } from './settings.mjs';

export const DESKTOP_AGENT_NAME = 'desktop';
export const DESKTOP_AGENT_DIR_REL = 'assets/desktop-agent';
export const DESKTOP_AGENT_FILE = 'desktop.md';
export const DESKTOP_DRIVER_CACHE_FILE = 'desktop-driver-state.json';
export const DESKTOP_DRIVER_CACHE_TTL_MS = 5 * 60 * 1000;

export const CUA_DRIVER_INSTALL_COMMANDS = Object.freeze({
  win32: 'irm https://cua.ai/driver/install.ps1 | iex',
  darwin: '/bin/bash -c "$(curl -fsSL https://cua.ai/driver/install.sh)"',
  linux: '/bin/bash -c "$(curl -fsSL https://cua.ai/driver/install.sh)"'
});

const SUBPROCESS_VERSION_TIMEOUT_MS = 2500;
const SUBPROCESS_DOCTOR_TIMEOUT_MS = 5000;
const MAX_SUMMARY_CHARS = 320;

function agentsJsonLockPath(agentsJsonPath) {
  const dir = dirname(resolve(agentsJsonPath));
  mkdirSync(dir, { recursive: true });
  return join(dir, '.tiangong-agents.lock');
}

function normalizeSlashPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

function sameNormalizedPath(a, b, platform = process.platform) {
  const na = normalizeSlashPath(a);
  const nb = normalizeSlashPath(b);
  if (!na || !nb) return false;
  return platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

export function getCuaDriverInstallCommand(platform = process.platform) {
  return CUA_DRIVER_INSTALL_COMMANDS[platform] || CUA_DRIVER_INSTALL_COMMANDS.linux;
}

export function getDesktopDriverCachePath(dataDir) {
  return join(getPluginDataDir(dataDir), DESKTOP_DRIVER_CACHE_FILE);
}

export function resolveDesktopAgentDir(pluginRoot) {
  const root = String(pluginRoot || '').trim();
  if (!root) return '';
  return resolve(root, 'assets', 'desktop-agent');
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function candidateBinaryNames(platform) {
  return platform === 'win32' ? ['cua-driver.exe', 'cua-driver.cmd', 'cua-driver.bat'] : ['cua-driver'];
}

function collectFallbackSearchDirs({ platform = process.platform, env = process.env, homeDir = homedir() } = {}) {
  const dirs = [];
  const push = (p) => {
    const clean = String(p || '').trim();
    if (clean) dirs.push(clean);
  };
  const safeHome = typeof homeDir === 'string' ? homeDir.trim() : '';
  if (platform === 'win32') {
    const localAppData = String(env?.LOCALAPPDATA || '').trim() || (safeHome ? join(safeHome, 'AppData', 'Local') : '');
    if (safeHome) push(join(safeHome, '.local', 'bin'));
    if (localAppData) {
      push(join(localAppData, 'Programs', 'Cua', 'cua-driver', 'bin'));
      push(join(localAppData, 'Programs', 'Cua', 'cua-driver'));
      push(join(localAppData, 'cua-driver'));
      push(join(localAppData, 'cua-driver', 'bin'));
      push(join(localAppData, 'Programs', 'cua-driver'));
      push(join(localAppData, 'Programs', 'cua-driver', 'bin'));
    }
    if (safeHome) {
      push(join(safeHome, '.cua-driver', 'bin'));
      push(join(safeHome, '.cargo', 'bin'));
    }
  } else {
    if (safeHome) {
      push(join(safeHome, '.local', 'bin'));
      push(join(safeHome, '.cua-driver', 'bin'));
    }
    push('/usr/local/bin');
    if (platform === 'darwin') push('/opt/homebrew/bin');
    if (safeHome) push(join(safeHome, '.cargo', 'bin'));
  }
  return dirs;
}

/**
 * 极速静态定位本机 cua-driver 可执行文件（不拉起子进程，Hook 热路径可用）
 */
export function findCuaDriverBinary({
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
  existsSyncImpl = existsSync
} = {}) {
  const safeExists = (p) => {
    try {
      return Boolean(p && existsSyncImpl(p));
    } catch {
      return false;
    }
  };

  const explicit = String(env?.CUA_DRIVER_PATH || '').trim();
  if (explicit && safeExists(explicit)) {
    return { installed: true, binaryPath: explicit, inPath: true, source: 'env' };
  }

  const names = candidateBinaryNames(platform);
  const rawPath = String(env?.PATH || env?.Path || '');
  const pathDirs = rawPath
    .split(platform === 'win32' ? ';' : delimiter)
    .map((s) => s.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  for (const dir of pathDirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (safeExists(candidate)) {
        return { installed: true, binaryPath: candidate, inPath: true, source: 'path' };
      }
    }
  }

  const fallbackDirs = collectFallbackSearchDirs({ platform, env, homeDir });
  for (const dir of fallbackDirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (safeExists(candidate)) {
        return { installed: true, binaryPath: candidate, inPath: false, source: 'fallback_dir' };
      }
    }
  }

  return { installed: false, binaryPath: '', inPath: false, source: 'missing' };
}

function resolveSubcommandSpec(binaryPath, args, { platform = process.platform, env = process.env } = {}) {
  // Node.js >= 20.12.2 (CVE-2024-27980) 禁止直接 execFile/execFileSync 执行 Windows .cmd/.bat 包装脚本，
  // 仅对固定的内置静态子命令（--version / doctor / status）经 cmd.exe /d /c 兼容调用。
  const isWinBatch = platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(binaryPath || ''));
  return {
    execBin: isWinBatch ? (env?.ComSpec || 'cmd.exe') : binaryPath,
    execArgs: isWinBatch ? ['/d', '/c', binaryPath, ...args] : args
  };
}

function runCuaSubcommand(binaryPath, args, { timeoutMs, execFileSyncImpl = execFileSync, platform = process.platform, env = process.env } = {}) {
  try {
    const { execBin, execArgs } = resolveSubcommandSpec(binaryPath, args, { platform, env });
    const out = execFileSyncImpl(execBin, execArgs, {
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { ok: true, output: String(out || '').trim(), error: '' };
  } catch (err) {
    const stderr = typeof err?.stderr === 'string' ? err.stderr : Buffer.isBuffer(err?.stderr) ? err.stderr.toString('utf8') : '';
    const stdout = typeof err?.stdout === 'string' ? err.stdout : Buffer.isBuffer(err?.stdout) ? err.stdout.toString('utf8') : '';
    const msg = (stderr || stdout || err?.message || '命令执行失败').trim();
    return { ok: false, output: stdout.trim(), error: msg };
  }
}

function runCuaSubcommandAsync(binaryPath, args, { timeoutMs, execFileImpl = execFile, platform = process.platform, env = process.env } = {}) {
  return new Promise((resolveDone) => {
    try {
      const { execBin, execArgs } = resolveSubcommandSpec(binaryPath, args, { platform, env });
      execFileImpl(
        execBin,
        execArgs,
        {
          encoding: 'utf8',
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 256 * 1024
        },
        (err, stdout, stderr) => {
          const outText = typeof stdout === 'string' ? stdout : Buffer.isBuffer(stdout) ? stdout.toString('utf8') : '';
          const errText = typeof stderr === 'string' ? stderr : Buffer.isBuffer(stderr) ? stderr.toString('utf8') : '';
          if (err) {
            resolveDone({
              ok: false,
              output: outText.trim(),
              error: (errText || outText || err.message || '命令执行失败').trim()
            });
            return;
          }
          resolveDone({ ok: true, output: outText.trim(), error: '' });
        }
      );
    } catch (err) {
      resolveDone({ ok: false, output: '', error: String(err?.message || '命令执行失败').trim() });
    }
  });
}

function trimSummary(raw) {
  const clean = redactCredentialText(String(raw || '')).replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > MAX_SUMMARY_CHARS ? `${clean.slice(0, MAX_SUMMARY_CHARS - 3)}...` : clean;
}

function parseVersionText(raw) {
  const text = trimSummary(raw);
  if (!text) return '';
  const match = /\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(text);
  return match ? match[1] : text.slice(0, 64);
}

/**
 * 读取本地缓存的探测快照
 */
export function readCachedDesktopDriverState({ dataDir } = {}) {
  try {
    const filePath = getDesktopDriverCachePath(dataDir);
    const raw = readFileSyncWithRetry(filePath);
    if (!raw) return null;
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!isPlainObject(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 写入本地探测快照（Fail-Open）
 */
export function writeDesktopDriverCache(state, { dataDir } = {}) {
  try {
    const dir = getPluginDataDir(dataDir);
    mkdirSync(dir, { recursive: true });
    const filePath = getDesktopDriverCachePath(dir);
    atomicWriteFileSync(filePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * 完整探测本机 cua-driver 状态（Sidecar、控制台检测按钮与 CLI 使用）
 */
export function detectCuaDriver({
  dataDir,
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
  runDoctor = false,
  writeCache = true,
  now = Date.now(),
  existsSyncImpl = existsSync,
  execFileSyncImpl = execFileSync
} = {}) {
  const installCommand = getCuaDriverInstallCommand(platform);
  const locate = findCuaDriverBinary({ platform, env, homeDir, existsSyncImpl });

  if (!locate.installed) {
    const state = {
      installed: false,
      binaryPath: '',
      inPath: false,
      source: locate.source,
      version: '',
      doctorChecked: Boolean(runDoctor),
      doctorOk: false,
      doctorSummary: '',
      statusSummary: '',
      platform,
      installCommand,
      verifyCommand: 'cua-driver doctor',
      detectedAt: now
    };
    if (writeCache && dataDir !== null) writeDesktopDriverCache(state, { dataDir });
    return state;
  }

  const verRes = runCuaSubcommand(locate.binaryPath, ['--version'], {
    timeoutMs: SUBPROCESS_VERSION_TIMEOUT_MS,
    execFileSyncImpl,
    platform,
    env
  });
  let doctorOk = verRes.ok;
  let doctorSummary = verRes.ok ? '' : trimSummary(verRes.error);
  let statusSummary = '';

  if (runDoctor) {
    const docRes = runCuaSubcommand(locate.binaryPath, ['doctor'], {
      timeoutMs: SUBPROCESS_DOCTOR_TIMEOUT_MS,
      execFileSyncImpl,
      platform,
      env
    });
    const statusRes = runCuaSubcommand(locate.binaryPath, ['status'], {
      timeoutMs: SUBPROCESS_DOCTOR_TIMEOUT_MS,
      execFileSyncImpl,
      platform,
      env
    });
    doctorOk = Boolean(verRes.ok && docRes.ok);
    doctorSummary = trimSummary(docRes.ok ? docRes.output : docRes.error);
    statusSummary = trimSummary(statusRes.ok ? statusRes.output : statusRes.error);
  }

  const state = {
    installed: true,
    binaryPath: locate.binaryPath,
    inPath: locate.inPath,
    source: locate.source,
    version: parseVersionText(verRes.output),
    doctorChecked: Boolean(runDoctor),
    doctorOk,
    doctorSummary,
    statusSummary,
    platform,
    installCommand,
    verifyCommand: 'cua-driver doctor',
    detectedAt: now
  };
  if (writeCache && dataDir !== null) writeDesktopDriverCache(state, { dataDir });
  return state;
}

/**
 * 异步探测本机 cua-driver 状态（专供 Sidecar 主事件循环与面板 RPC 使用，严禁同步阻塞事件循环）
 */
export async function detectCuaDriverAsync({
  dataDir,
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
  runDoctor = false,
  writeCache = true,
  now = Date.now(),
  existsSyncImpl = existsSync,
  execFileImpl = execFile
} = {}) {
  const installCommand = getCuaDriverInstallCommand(platform);
  const locate = findCuaDriverBinary({ platform, env, homeDir, existsSyncImpl });

  if (!locate.installed) {
    const state = {
      installed: false,
      binaryPath: '',
      inPath: false,
      source: locate.source,
      version: '',
      doctorChecked: Boolean(runDoctor),
      doctorOk: false,
      doctorSummary: '',
      statusSummary: '',
      platform,
      installCommand,
      verifyCommand: 'cua-driver doctor',
      detectedAt: now
    };
    if (writeCache && dataDir !== null) writeDesktopDriverCache(state, { dataDir });
    return state;
  }

  const verRes = await runCuaSubcommandAsync(locate.binaryPath, ['--version'], {
    timeoutMs: SUBPROCESS_VERSION_TIMEOUT_MS,
    execFileImpl,
    platform,
    env
  });
  let doctorOk = verRes.ok;
  let doctorSummary = verRes.ok ? '' : trimSummary(verRes.error);
  let statusSummary = '';

  if (runDoctor) {
    const [docRes, statusRes] = await Promise.all([
      runCuaSubcommandAsync(locate.binaryPath, ['doctor'], {
        timeoutMs: SUBPROCESS_DOCTOR_TIMEOUT_MS,
        execFileImpl,
        platform,
        env
      }),
      runCuaSubcommandAsync(locate.binaryPath, ['status'], {
        timeoutMs: SUBPROCESS_DOCTOR_TIMEOUT_MS,
        execFileImpl,
        platform,
        env
      })
    ]);
    doctorOk = Boolean(verRes.ok && docRes.ok);
    doctorSummary = trimSummary(docRes.ok ? docRes.output : docRes.error);
    statusSummary = trimSummary(statusRes.ok ? statusRes.output : statusRes.error);
  }

  const state = {
    installed: true,
    binaryPath: locate.binaryPath,
    inPath: locate.inPath,
    source: locate.source,
    version: parseVersionText(verRes.output),
    doctorChecked: Boolean(runDoctor),
    doctorOk,
    doctorSummary,
    statusSummary,
    platform,
    installCommand,
    verifyCommand: 'cua-driver doctor',
    detectedAt: now
  };
  if (writeCache && dataDir !== null) writeDesktopDriverCache(state, { dataDir });
  return state;
}

/**
 * Hook 热路径极速探测（<= 2ms，不派生外部子进程）：
 * - 优先消费有效期内缓存并对二进制路径做 existsSync 复核
 * - 缓存过期、缺失或二进制变动时回退静态路径扫描，保证装好/卸载后立即生效
 */
export function probeDesktopDriverFast({
  dataDir,
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
  cacheTtlMs = DESKTOP_DRIVER_CACHE_TTL_MS,
  now = Date.now(),
  existsSyncImpl = existsSync
} = {}) {
  const cached = dataDir !== null ? readCachedDesktopDriverState({ dataDir }) : null;
  if (cached && typeof cached.detectedAt === 'number' && now - cached.detectedAt >= 0 && now - cached.detectedAt <= cacheTtlMs) {
    if (cached.installed && cached.binaryPath) {
      let stillThere = false;
      try {
        stillThere = existsSyncImpl(cached.binaryPath);
      } catch {
        stillThere = false;
      }
      if (stillThere) {
        return {
          ...cached,
          installCommand: cached.installCommand || getCuaDriverInstallCommand(platform),
          verifyCommand: 'cua-driver doctor',
          fromCache: true
        };
      }
    } else if (!cached.installed) {
      // 未安装缓存仍快速复扫一次，确保用户刚安装完 cua-driver 在本轮就能被立即识别
      const rescan = findCuaDriverBinary({ platform, env, homeDir, existsSyncImpl });
      if (!rescan.installed) {
        return {
          ...cached,
          installCommand: cached.installCommand || getCuaDriverInstallCommand(platform),
          verifyCommand: 'cua-driver doctor',
          fromCache: true
        };
      }
      return {
        installed: true,
        binaryPath: rescan.binaryPath,
        inPath: rescan.inPath,
        source: rescan.source,
        version: '',
        doctorChecked: false,
        doctorOk: true,
        doctorSummary: '',
        statusSummary: '',
        platform,
        installCommand: getCuaDriverInstallCommand(platform),
        verifyCommand: 'cua-driver doctor',
        detectedAt: now,
        fromCache: false
      };
    }
  }

  const locate = findCuaDriverBinary({ platform, env, homeDir, existsSyncImpl });
  return {
    installed: locate.installed,
    binaryPath: locate.binaryPath,
    inPath: locate.inPath,
    source: locate.source,
    version: '',
    doctorChecked: false,
    doctorOk: locate.installed,
    doctorSummary: '',
    statusSummary: '',
    platform,
    installCommand: getCuaDriverInstallCommand(platform),
    verifyCommand: 'cua-driver doctor',
    detectedAt: now,
    fromCache: false
  };
}

function isManagedDesktopAgentEntry(entry, targetDir, platform = process.platform) {
  if (!isPlainObject(entry) || typeof entry.path !== 'string') return false;
  const raw = normalizeSlashPath(entry.path.trim());
  if (!raw) return false;
  if (targetDir && sameNormalizedPath(raw, targetDir, platform)) return true;
  const lower = raw.toLowerCase();
  const matchesSuffix = lower.endsWith('/tiangong/assets/desktop-agent') || lower.endsWith('/assets/desktop-agent');
  if (!matchesSuffix) return false;
  if (Array.isArray(entry.include_only) && entry.include_only.length === 1 && entry.include_only[0] === DESKTOP_AGENT_FILE) {
    return true;
  }
  return false;
}

function readJsonObjectStrict(filePath) {
  if (!existsSync(filePath)) return { exists: false, data: null, invalid: false };
  try {
    const text = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    if (!text.trim()) return { exists: true, data: {}, invalid: false };
    const parsed = JSON.parse(text);
    if (!isPlainObject(parsed)) return { exists: true, data: null, invalid: true };
    return { exists: true, data: parsed, invalid: false };
  } catch {
    return { exists: true, data: null, invalid: true };
  }
}

function hasAnyOtherManifestContent(obj) {
  for (const [k, v] of Object.entries(obj)) {
    if (k === 'entries') {
      if (Array.isArray(v) && v.length > 0) return true;
      continue;
    }
    if (Array.isArray(v)) {
      if (v.length > 0) return true;
      continue;
    }
    if (v !== undefined && v !== null) return true;
  }
  return false;
}

/**
 * 读取当前全局 ~/.gemini/config/agents.json 中 desktop 子代理的注册状态
 */
export function readGlobalDesktopAgentRegistration({
  pluginRoot,
  geminiConfigDir = join(homedir(), '.gemini', 'config'),
  platform = process.platform
} = {}) {
  const agentsJsonPath = join(geminiConfigDir, 'agents.json');
  const targetDir = resolveDesktopAgentDir(pluginRoot);
  const loaded = readJsonObjectStrict(agentsJsonPath);
  if (!loaded.exists) {
    return { registered: false, agentsJsonPath, targetDir, invalid: false };
  }
  if (loaded.invalid) {
    return { registered: false, agentsJsonPath, targetDir, invalid: true };
  }
  const entries = Array.isArray(loaded.data.entries) ? loaded.data.entries : [];
  const hit = entries.find((item) => isManagedDesktopAgentEntry(item, targetDir, platform));
  return {
    registered: Boolean(hit),
    registeredPath: hit ? String(hit.path || '') : '',
    agentsJsonPath,
    targetDir,
    invalid: false
  };
}

/**
 * 方案二核心：按本机 cua-driver 探测结果与开关状态，自动维护 ~/.gemini/config/agents.json 中的天工托管条目
 * - 已安装且启用：幂等写入 { path: "<pluginRoot>/assets/desktop-agent", include_only: ["desktop.md"] }
 * - 未安装或关闭：仅移除天工托管条目，完整保留用户其他条目；若文件变空则安全清理
 * - 遇到损坏的用户 agents.json 时 Fail-Open 跳过，严禁覆盖用户文件
 */
export function syncGlobalDesktopAgentRegistration({
  enabled = true,
  installed = false,
  pluginRoot,
  geminiConfigDir = join(homedir(), '.gemini', 'config'),
  dataDir,
  platform = process.platform
} = {}) {
  const agentsJsonPath = join(geminiConfigDir, 'agents.json');
  const targetDir = resolveDesktopAgentDir(pluginRoot);
  const normalizedTargetDir = targetDir ? normalizeSlashPath(targetDir) : '';
  const shouldRegister = Boolean(enabled && installed && normalizedTargetDir && isAbsolute(targetDir) && existsSync(join(targetDir, DESKTOP_AGENT_FILE)));

  // 未安装且无既有 agents.json 时直接零写盘返回，绝不创建目录或锁文件
  if (!shouldRegister && !existsSync(agentsJsonPath)) {
    return { ok: true, registered: false, changed: false, action: 'noop', agentsJsonPath };
  }

  const doSync = () => {
    const loaded = readJsonObjectStrict(agentsJsonPath);
    if (loaded.invalid) {
      return { ok: false, registered: false, changed: false, action: 'skipped_invalid_json', agentsJsonPath };
    }

    const doc = loaded.exists ? { ...loaded.data } : {};
    const existingEntries = Array.isArray(doc.entries) ? doc.entries : [];
    const keptEntries = existingEntries.filter((item) => !isManagedDesktopAgentEntry(item, normalizedTargetDir, platform));
    const hadManaged = keptEntries.length !== existingEntries.length;

    if (shouldRegister) {
      const desiredEntry = {
        path: normalizedTargetDir,
        include_only: [DESKTOP_AGENT_FILE]
      };
      const alreadyExact = existingEntries.length === keptEntries.length + 1 && existingEntries.some(
        (item) =>
          isPlainObject(item) &&
          sameNormalizedPath(item.path, normalizedTargetDir, platform) &&
          Array.isArray(item.include_only) &&
          item.include_only.length === 1 &&
          item.include_only[0] === DESKTOP_AGENT_FILE
      );
      if (alreadyExact) {
        return { ok: true, registered: true, changed: false, action: 'unchanged', agentsJsonPath, targetDir: normalizedTargetDir };
      }
      const nextDoc = {
        ...doc,
        entries: [...keptEntries, desiredEntry]
      };
      mkdirSync(dirname(agentsJsonPath), { recursive: true });
      atomicWriteFileSync(agentsJsonPath, `${JSON.stringify(nextDoc, null, 2)}\n`, 'utf8');
      return { ok: true, registered: true, changed: true, action: hadManaged ? 'updated' : 'registered', agentsJsonPath, targetDir: normalizedTargetDir };
    }

    if (!loaded.exists || !hadManaged) {
      return { ok: true, registered: false, changed: false, action: 'noop', agentsJsonPath };
    }

    const nextDoc = { ...doc };
    if (keptEntries.length > 0) {
      nextDoc.entries = keptEntries;
    } else {
      delete nextDoc.entries;
    }

    if (!hasAnyOtherManifestContent(nextDoc)) {
      try {
        unlinkSync(agentsJsonPath);
        return { ok: true, registered: false, changed: true, action: 'removed_empty_manifest', agentsJsonPath };
      } catch {
        // 删除受阻时改写空对象撤回托管条目，若写回也失败则如实报告仍为注册态，绝不谎报已清除
        try {
          atomicWriteFileSync(agentsJsonPath, '{}\n', 'utf8');
          return { ok: true, registered: false, changed: true, action: 'cleared_manifest_fallback', agentsJsonPath };
        } catch {
          return { ok: false, registered: true, changed: false, action: 'unlink_failed', agentsJsonPath };
        }
      }
    }

    atomicWriteFileSync(agentsJsonPath, `${JSON.stringify(nextDoc, null, 2)}\n`, 'utf8');
    return { ok: true, registered: false, changed: true, action: 'unregistered', agentsJsonPath };
  };

  try {
    return withFileLockSync(agentsJsonLockPath(agentsJsonPath), doSync);
  } catch {
    return { ok: false, registered: false, changed: false, action: 'failed_open', agentsJsonPath };
  }
}

/**
 * 探测并同步全局 desktop 子代理状态（同步版：供 CLI 与单测调用；单次落盘避免双写）
 */
export function probeAndSyncDesktopDriver({
  enabled = true,
  pluginRoot,
  geminiConfigDir = join(homedir(), '.gemini', 'config'),
  dataDir,
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
  runDoctor = false,
  now = Date.now(),
  existsSyncImpl = existsSync,
  execFileSyncImpl = execFileSync
} = {}) {
  const detection = detectCuaDriver({
    dataDir,
    platform,
    env,
    homeDir,
    runDoctor,
    writeCache: false,
    now,
    existsSyncImpl,
    execFileSyncImpl
  });
  const registration = syncGlobalDesktopAgentRegistration({
    enabled,
    installed: detection.installed,
    pluginRoot,
    geminiConfigDir,
    dataDir,
    platform
  });
  const combined = {
    ...detection,
    enabled: Boolean(enabled),
    registered: Boolean(registration.registered),
    registrationAction: registration.action,
    agentsJsonPath: registration.agentsJsonPath
  };
  if (dataDir !== null) {
    writeDesktopDriverCache({
      ...detection,
      registered: combined.registered,
      registrationAction: combined.registrationAction
    }, { dataDir });
  }
  return combined;
}

/**
 * 异步探测并同步全局 desktop 子代理状态（Sidecar 主线程与面板 RPC 专用，零同步事件循环阻塞）
 */
export async function probeAndSyncDesktopDriverAsync({
  enabled = true,
  pluginRoot,
  geminiConfigDir = join(homedir(), '.gemini', 'config'),
  dataDir,
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
  runDoctor = false,
  now = Date.now(),
  existsSyncImpl = existsSync,
  execFileImpl = execFile
} = {}) {
  const detection = await detectCuaDriverAsync({
    dataDir,
    platform,
    env,
    homeDir,
    runDoctor,
    writeCache: false,
    now,
    existsSyncImpl,
    execFileImpl
  });
  const registration = syncGlobalDesktopAgentRegistration({
    enabled,
    installed: detection.installed,
    pluginRoot,
    geminiConfigDir,
    dataDir,
    platform
  });
  const combined = {
    ...detection,
    enabled: Boolean(enabled),
    registered: Boolean(registration.registered),
    registrationAction: registration.action,
    agentsJsonPath: registration.agentsJsonPath
  };
  if (dataDir !== null) {
    writeDesktopDriverCache({
      ...detection,
      registered: combined.registered,
      registrationAction: combined.registrationAction
    }, { dataDir });
  }
  return combined;
}

/**
 * 构造未安装 cua-driver 时的统一中文安装引导文案（仅提示，不擅自下载执行）
 */
export function buildDesktopDriverInstallHint({ platform = process.platform, reason = '' } = {}) {
  const cmd = getCuaDriverInstallCommand(platform);
  const osLabel = platform === 'win32' ? 'Windows (PowerShell)' : (platform === 'darwin' ? 'macOS' : 'Linux');
  const lines = [
    reason || '【天工本地桌面 GUI 能力未就绪】当前机器尚未检测到 MIT 独立组件 `cua-driver`，天工不自动安装第三方二进制。',
    `- 请在 ${osLabel} 终端自行执行官方安装命令：\`${cmd}\``,
    '- 安装完成后运行 `cua-driver doctor` 验证连通性（无需安装 Cua Spaces、虚拟机或 AGPL 的 `cua-perception` 扩展）。',
    '- 安装就绪后天工将自动探测并启用隔离的 `desktop` 子代理与轻量视觉模型路由，无需手动修改全局 MCP 配置。'
  ];
  return lines.join('\n');
}
