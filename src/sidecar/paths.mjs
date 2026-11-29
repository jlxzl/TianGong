/**
 * 天工（TianGong）跨平台路径与运行环境探测模块（零第三方依赖）
 * - 识别 WSL2 与 SSH 远端会话环境
 * - 解析 Antigravity 用户数据目录与 DevToolsActivePort 路径
 * - 定位 agy-powertools 只读防撞车状态文件路径
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';

const WSL_SKIP_USER_DIRS = new Set([
  'public',
  'default',
  'default user',
  'all users',
  'desktop.ini'
]);

function joinForPlatform(platform, ...parts) {
  if (platform === 'win32') {
    return win32.join(...parts);
  }
  const first = parts[0] ? String(parts[0]) : '';
  if (first.includes('\\') || /^[A-Za-z]:/.test(first)) {
    return join(...parts);
  }
  return posix.join(...parts);
}

/**
 * 将 Windows 盘符路径转为 WSL `/mnt/<drive>/...` 路径
 */
export function windowsPathToWslMount(winPath) {
  const raw = String(winPath || '').trim();
  const match = raw.match(/^([A-Za-z]):[\\/](.*)$/);
  if (!match) return '';
  const drive = match[1].toLowerCase();
  const rest = match[2].replace(/\\/g, '/').replace(/\/+$/, '');
  return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
}

/**
 * 判断当前是否运行在 WSL2 Linux 环境中
 */
export function isWslEnvironment({ platform = process.platform, env = process.env, procVersion } = {}) {
  if (platform !== 'linux') return false;
  if (env?.WSL_DISTRO_NAME || env?.WSL_INTEROP) return true;
  if (typeof procVersion === 'string') {
    return /microsoft|wsl/i.test(procVersion);
  }
  if (env === process.env && existsSync('/proc/version')) {
    try {
      const content = readFileSync('/proc/version', 'utf8');
      return /microsoft|wsl/i.test(content);
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * 判断当前是否处于 SSH 远端窗口环境中
 */
export function isRemoteSshEnvironment({ platform = process.platform, env = process.env, wsl } = {}) {
  if (env?.SSH_CONNECTION || env?.SSH_CLIENT || env?.SSH_TTY) {
    return true;
  }
  const isWsl = typeof wsl === 'boolean' ? wsl : isWslEnvironment({ platform, env });
  if (!isWsl && platform === 'linux' && /^(ssh|remote-ssh)$/i.test(String(env?.ANTIGRAVITY_REMOTE_KIND || '').trim())) {
    return true;
  }
  return false;
}

/**
 * 在 WSL2 环境下探测宿主机 Windows 侧的 Antigravity 用户数据目录
 */
function probeWslHostUserDataDir({ env = process.env, wslUsersRoot = '/mnt/c/Users' } = {}) {
  const hostOverride = env?.ANTIGRAVITY_HOST_USER_DATA_DIR?.trim();
  if (hostOverride) return hostOverride;

  const envAppData = (env?.WSL_APPDATA || env?.APPDATA || '').trim();
  if (envAppData) {
    if (envAppData.startsWith('/mnt/')) {
      return posix.join(envAppData, 'Antigravity');
    }
    const mounted = windowsPathToWslMount(envAppData);
    if (mounted) {
      return posix.join(mounted, 'Antigravity');
    }
  }

  try {
    if (!existsSync(wslUsersRoot)) return '';
    const entries = readdirSync(wslUsersRoot, { withFileTypes: true });
    let fallbackDir = '';
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || WSL_SKIP_USER_DIRS.has(entry.name.toLowerCase())) continue;
      const candidate = joinForPlatform('linux', wslUsersRoot, entry.name, 'AppData', 'Roaming', 'Antigravity');
      if (!existsSync(candidate)) continue;
      if (existsSync(joinForPlatform('linux', candidate, 'DevToolsActivePort'))) {
        return candidate;
      }
      if (!fallbackDir) {
        fallbackDir = candidate;
      }
    }
    return fallbackDir;
  } catch {
    return '';
  }
}

/**
 * 解析 Antigravity 用户数据目录（支持环境变量覆盖、Windows、macOS、Linux 与 WSL2）
 */
export function antigravityUserDataDir({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  wsl,
  wslUsersRoot
} = {}) {
  const override = env?.ANTIGRAVITY_USER_DATA_DIR?.trim();
  if (override) return override;

  if (platform === 'win32') {
    const appData = env?.APPDATA?.trim() || joinForPlatform('win32', home, 'AppData', 'Roaming');
    return joinForPlatform('win32', appData, 'Antigravity');
  }

  if (platform === 'darwin') {
    return joinForPlatform('darwin', home, 'Library', 'Application Support', 'Antigravity');
  }

  const isWsl = typeof wsl === 'boolean' ? wsl : isWslEnvironment({ platform, env });
  if (isWsl) {
    const hostDir = probeWslHostUserDataDir({ env, wslUsersRoot });
    if (hostDir) return hostDir;
  }

  const xdgConfig = env?.XDG_CONFIG_HOME?.trim();
  const baseConfig = xdgConfig || joinForPlatform('linux', home, '.config');
  return joinForPlatform('linux', baseConfig, 'Antigravity');
}

/**
 * 解析 DevToolsActivePort 文件路径（优先读取环境覆盖变量）
 */
export function devToolsPortFile(options = {}) {
  const env = options.env || process.env;
  const direct = env?.ANTIGRAVITY_CDP_PORT_FILE?.trim();
  if (direct) return direct;

  const legacy = env?.AGY_BROWSER_ACTIVE_PORT_FILE?.trim();
  if (legacy) return legacy;

  const platform = options.platform || process.platform;
  const userDataDir = antigravityUserDataDir(options);
  return joinForPlatform(platform, userDataDir, 'DevToolsActivePort');
}

/**
 * 返回 agy-powertools 重启协调状态文件路径（仅作只读防撞车检查使用）
 */
export function powertoolsRelaunchStatePath({ home = homedir() } = {}) {
  return join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools', 'relaunch-state.json');
}
