/**
 * DSH 运行时入口发现（验收脚本共用）。
 *
 * 安装布局随版本变化过两次：早期是 `resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js`，
 * 现在是 `resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js`，
 * 并且 PATH 上的 `dsh.cmd` 才是权威入口。这里按「环境变量 → PATH 上的 dsh.cmd → 已知布局」依次探测，
 * 找不到就返回空串并给出尝试过的路径，由调用方如实报错。
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const KNOWN_BIN_TAILS = [
  ['dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js'],
  ['dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js']
];

function candidatesFromPath() {
  const pathValue = process.env.PATH || '';
  const sep = process.platform === 'win32' ? ';' : ':';
  const found = [];
  for (const dir of pathValue.split(sep)) {
    if (!dir) continue;
    for (const name of process.platform === 'win32' ? ['dsh.cmd', 'dsh.exe', 'dsh'] : ['dsh']) {
      const full = join(dir, name);
      if (existsSync(full)) found.push(full);
    }
  }
  return found;
}

/** 从 dsh.cmd 内容里解析出可执行文件与入口脚本的绝对路径。 */
function parseCmdShim(shimPath) {
  try {
    const text = readFileSync(shimPath, 'utf8');
    const exeMatch = text.match(/"([^"]*DeepSeek Harness\.exe)"/i);
    const cliMatch = text.match(/--expose-internals\s+"([^"]*\.js)"/i)
      || text.match(/"([^"]*\.js)"\s+%\*/);
    if (!exeMatch || !cliMatch) return null;
    // .cmd 里用的是 `%~dp0..\..\..\...`（脚本自身目录 + 相对段），不能直接按 shim 目录拼接。
    const base = dirname(shimPath);
    const expand = (raw) => {
      const normalized = raw.replace(/%[-~]dp0\\?/gi, `${base}${sepOf(raw)}`);
      return resolve(normalized);
    };
    const exe = expand(exeMatch[1]);
    const cli = expand(cliMatch[1]);
    return { nodeExe: exe, cli };
  } catch {
    return null;
  }
}

/** 按出现形式挑分隔符：反斜杠路径用 `\`，正斜杠路径用 `/`。 */
function sepOf(raw) {
  return String(raw).includes('/') && !String(raw).includes('\\') ? '/' : '\\';
}

/**
 * @returns {{ ok: boolean, nodeExe: string, cli: string, source: string, tried: string[] }}
 */
export function resolveDshRuntime(options = {}) {
  const tried = [];
  const explicitExe = process.env.DSH_NODE_EXECUTABLE || '';
  const explicitCli = process.env.DSH_CLI || '';

  if (explicitExe && explicitCli) {
    tried.push(`${explicitExe} + ${explicitCli}`);
    if (existsSync(explicitExe) && existsSync(explicitCli)) {
      return { ok: true, nodeExe: explicitExe, cli: explicitCli, source: 'env', tried };
    }
  }

  const appRoot = options.appRoot
    || join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeek Harness');
  const exeDefault = join(appRoot, 'DeepSeek Harness.exe');

  for (const shim of candidatesFromPath()) {
    tried.push(shim);
    const parsed = parseCmdShim(shim);
    if (parsed && existsSync(parsed.nodeExe) && existsSync(parsed.cli)) {
      return { ok: true, nodeExe: parsed.nodeExe, cli: parsed.cli, source: 'PATH', tried };
    }
    if (parsed) {
      // .cmd 里的路径指向 app.asar 内部，existsSync 对打包内文件为假——Electron 能读，直接用。
      return { ok: true, nodeExe: parsed.nodeExe, cli: parsed.cli, source: 'PATH(shim)', tried };
    }
  }

  for (const tail of KNOWN_BIN_TAILS) {
    const cli = join(appRoot, 'resources', 'app.asar', ...tail);
    tried.push(cli);
    if (existsSync(cli) && existsSync(exeDefault)) {
      return { ok: true, nodeExe: exeDefault, cli, source: 'layout', tried };
    }
  }

  return { ok: false, nodeExe: '', cli: '', source: 'none', tried };
}

/** 便捷封装：找不到时抛出带尝试清单的错误。 */
export function requireDshRuntime(options = {}) {
  const runtime = resolveDshRuntime(options);
  if (!runtime.ok) {
    throw new Error(`找不到 DSH 运行时入口。已尝试：\n${runtime.tried.join('\n')}`);
  }
  return runtime;
}
