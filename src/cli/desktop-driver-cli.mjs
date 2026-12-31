/**
 * 天工（TianGong）本地桌面 GUI 驱动（cua-driver）独立 CLI 入口
 * 支持命令：
 *   - status / detect [--doctor] [--sync] [--json] [--plugin-root <dir>] [--data-dir <dir>] [--gemini-config-dir <dir>]
 *   - install-cmd [--json]
 */

import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildDesktopDriverInstallHint,
  detectCuaDriver,
  getCuaDriverInstallCommand,
  probeAndSyncDesktopDriver,
  readGlobalDesktopAgentRegistration
} from '../core/desktop-driver.mjs';
import { loadSettings } from '../core/settings.mjs';

function parseArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const cmd = String(args[0] && !args[0].startsWith('-') ? args[0] : 'status').trim().toLowerCase();
  const opts = {
    cmd,
    doctor: false,
    sync: false,
    json: false,
    pluginRoot: '',
    dataDir: '',
    geminiConfigDir: ''
  };
  for (let i = args[0] && !args[0].startsWith('-') ? 1 : 0; i < args.length; i += 1) {
    const tok = args[i];
    if (tok === '--doctor') opts.doctor = true;
    else if (tok === '--sync') opts.sync = true;
    else if (tok === '--json') opts.json = true;
    else if (tok === '--plugin-root' && args[i + 1]) opts.pluginRoot = args[++i];
    else if (tok === '--data-dir' && args[i + 1]) opts.dataDir = args[++i];
    else if (tok === '--gemini-config-dir' && args[i + 1]) opts.geminiConfigDir = args[++i];
  }
  return opts;
}

function defaultPluginRoot() {
  if (process.env.PLUGIN_ROOT) return resolve(process.env.PLUGIN_ROOT);
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '..');
}

export function runDesktopDriverCli(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const pluginRoot = opts.pluginRoot ? resolve(opts.pluginRoot) : defaultPluginRoot();
  const dataDir = opts.dataDir || undefined;
  const geminiConfigDir = opts.geminiConfigDir ? resolve(opts.geminiConfigDir) : undefined;

  if (opts.cmd === 'install-cmd' || opts.cmd === 'install-hint') {
    const payload = {
      platform: process.platform,
      installCommand: getCuaDriverInstallCommand(process.platform),
      verifyCommand: 'cua-driver doctor',
      hint: buildDesktopDriverInstallHint({ platform: process.platform })
    };
    process.stdout.write(opts.json ? `${JSON.stringify(payload, null, 2)}\n` : `${payload.hint}\n`);
    return 0;
  }

  const settings = loadSettings({ dataDir });
  const enabled = Boolean(
    settings?.enabled !== false &&
    settings?.modules?.quotaGuard?.enabled !== false &&
    settings?.modules?.quotaGuard?.desktopGui?.enabled !== false
  );

  const result = opts.sync
    ? probeAndSyncDesktopDriver({
        enabled,
        pluginRoot,
        geminiConfigDir,
        dataDir,
        runDoctor: opts.doctor
      })
    : (() => {
        const det = detectCuaDriver({ dataDir, runDoctor: opts.doctor, writeCache: true });
        const reg = readGlobalDesktopAgentRegistration({ pluginRoot, geminiConfigDir });
        return {
          ...det,
          enabled,
          registered: reg.registered,
          agentsJsonPath: reg.agentsJsonPath
        };
      })();

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }

  const lines = [
    `[天工桌面 GUI 驱动] 状态：${result.installed ? '已安装' : '未安装'}`,
    `- 开关状态：${result.enabled ? '已启用' : '已关闭'}`,
    `- 全局 desktop 子代理注册：${result.registered ? '已自动注册' : '未注册'}`
  ];
  if (result.installed) {
    if (result.version) lines.push(`- 版本：${result.version}`);
    if (result.binaryPath) lines.push(`- 路径：${result.binaryPath}${result.inPath ? '' : '（未在当前 PATH，建议重启 Antigravity）'}`);
    if (result.doctorChecked) lines.push(`- doctor 体检：${result.doctorOk ? '通过' : '异常'}${result.doctorSummary ? `（${result.doctorSummary}）` : ''}`);
  } else {
    lines.push(buildDesktopDriverInstallHint({ platform: result.platform }));
  }
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

const isEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  try {
    process.exitCode = runDesktopDriverCli(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`[天工桌面 GUI 驱动] 执行失败：${err?.message || String(err)}\n`);
    process.exitCode = 1;
  }
}
