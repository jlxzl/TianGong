/**
 * 天工（TianGong）前端交互确定性静态扫描 CLI（打包至 dist/ui-audit-cli.mjs）
 * - 零第三方依赖，Fail-Open，默认输出 JSON，始终退出码 0
 */

import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditFrontendFiles, formatUiAuditFindings } from '../core/ui-static-audit.mjs';

const KNOWN_VALUE_FLAGS = new Set(['files', 'workspace', 'max-items']);
const KNOWN_BOOL_FLAGS = new Set(['git-diff', 'json', 'text', 'help']);

function parseCliArgs(argv) {
  const flags = {};
  const positionals = [];
  const list = Array.isArray(argv) ? argv : [];

  for (let i = 0; i < list.length; i += 1) {
    const token = String(list[i] ?? '');
    if (!token) continue;

    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }

    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const rawKey = eqIdx > 2 ? token.slice(2, eqIdx) : token.slice(2);
      const hasInlineVal = eqIdx > 2;

      if (KNOWN_BOOL_FLAGS.has(rawKey)) {
        if (hasInlineVal) {
          const val = token.slice(eqIdx + 1).trim().toLowerCase();
          flags[rawKey] = val !== 'false' && val !== '0';
        } else {
          flags[rawKey] = true;
        }
        continue;
      }

      if (KNOWN_VALUE_FLAGS.has(rawKey)) {
        let val = '';
        if (hasInlineVal) {
          val = token.slice(eqIdx + 1);
        } else {
          const next = list[i + 1];
          if (next === undefined || String(next).startsWith('--') || String(next) === '-h') {
            return { error: `参数 --${rawKey} 缺少值`, flags, positionals };
          }
          val = String(next);
          i += 1;
        }
        if (rawKey === 'files') {
          flags.files = Array.isArray(flags.files) ? [...flags.files, val] : [val];
        } else {
          flags[rawKey] = val;
        }
        continue;
      }

      return { error: `未知参数：--${rawKey}`, flags, positionals };
    }

    if (token.startsWith('-') && token.length > 1) {
      return { error: `未知短参数：${token}`, flags, positionals };
    }

    positionals.push(token);
  }

  return { error: '', flags, positionals };
}

function collectGitDiffFiles(workspaceRoot) {
  const collected = [];
  const seen = new Set();
  const pushLine = (line) => {
    const clean = String(line || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    collected.push(clean);
  };

  try {
    const diffOut = execFileSync(
      'git',
      ['-c', 'core.quotepath=false', '-C', workspaceRoot, 'diff', '--name-only', 'HEAD'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }
    );
    for (const line of diffOut.split(/\r?\n/)) {
      pushLine(line);
    }
  } catch {
    // 兜底：无 HEAD 的全新仓库尝试读取 status --porcelain
    try {
      const stOut = execFileSync(
        'git',
        ['-c', 'core.quotepath=false', '-C', workspaceRoot, 'status', '--porcelain'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }
      );
      for (const line of stOut.split(/\r?\n/)) {
        if (!line || line.length < 4) continue;
        const body = line.slice(3).trim();
        const arrowIdx = body.lastIndexOf(' -> ');
        pushLine(arrowIdx >= 0 ? body.slice(arrowIdx + 4).trim() : body);
      }
    } catch {
      // Fail-Open：非 git 仓库或 git 不可用时静默返回
    }
  }

  try {
    const untrackedOut = execFileSync(
      'git',
      ['-c', 'core.quotepath=false', '-C', workspaceRoot, 'ls-files', '--others', '--exclude-standard'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }
    );
    for (const line of untrackedOut.split(/\r?\n/)) {
      pushLine(line);
    }
  } catch {
    // Fail-Open
  }

  return collected;
}

function printUsage(errorMsg = '') {
  const lines = [];
  if (errorMsg) {
    lines.push(`参数提示：${errorMsg}`, '');
  }
  lines.push(
    '天工（TianGong）前端交互确定性静态扫描 CLI',
    '用法：node dist/ui-audit-cli.mjs [选项] [文件路径...]',
    '',
    '选项：',
    '  --files <path1,path2>  待扫描文件列表（支持逗号分隔或重复传入，亦可直接传位置参数）',
    '  --workspace <dir>      工作区根目录（默认当前目录）',
    '  --git-diff             自动采集 git diff --name-only HEAD 与未追踪文件（Fail-Open）',
    '  --json                 输出 JSON 结果（默认）',
    '  --text                 输出紧凑人类可读文本',
    '  --max-items <n>        formatted 字段与文本模式最多展示条数（默认 8）',
    '  --help, -h             显示帮助'
  );
  process.stdout.write(lines.join('\n') + '\n');
}

export async function runUiAuditCli(argv = process.argv.slice(2)) {
  const list = Array.isArray(argv) ? argv : [];
  if (list.length === 0) {
    printUsage();
    return 0;
  }

  const { error, flags, positionals } = parseCliArgs(list);
  if (error) {
    printUsage(error);
    return 0;
  }
  if (flags.help) {
    printUsage();
    return 0;
  }

  let maxItems = 8;
  if (flags['max-items'] !== undefined) {
    const parsed = Number(flags['max-items']);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      printUsage(`--max-items 需要正整数，收到：${String(flags['max-items'])}`);
      return 0;
    }
    maxItems = parsed;
  }

  const workspaceRoot = typeof flags.workspace === 'string' && flags.workspace.trim()
    ? resolve(flags.workspace.trim())
    : process.cwd();

  const candidateFiles = [];
  if (Array.isArray(flags.files)) {
    for (const chunk of flags.files) {
      for (const item of String(chunk).split(',')) {
        const clean = item.trim();
        if (clean) candidateFiles.push(clean);
      }
    }
  }
  for (const pos of positionals) {
    const clean = String(pos || '').trim();
    if (clean) candidateFiles.push(clean);
  }
  if (flags['git-diff']) {
    candidateFiles.push(...collectGitDiffFiles(workspaceRoot));
  }

  let report;
  let formatted = '';
  try {
    report = auditFrontendFiles(candidateFiles, { cwd: workspaceRoot });
    formatted = formatUiAuditFindings(report, { maxItems });
  } catch {
    report = {
      scannedFiles: [],
      findings: [],
      summary: { total: 0, high: 0, medium: 0, low: 0, byRule: {} }
    };
    formatted = '';
  }

  if (flags.text && !flags.json) {
    const output = formatted || `静态前端扫描：已扫描 ${report.scannedFiles.length} 个前端文件，未命中高置信风险。`;
    process.stdout.write(output + '\n');
  } else {
    process.stdout.write(JSON.stringify({
      ok: true,
      scannedFiles: report.scannedFiles,
      findings: report.findings,
      summary: report.summary,
      formatted
    }, null, 2) + '\n');
  }

  return 0;
}

const isDirectEntry = Boolean(
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirectEntry) {
  runUiAuditCli().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    process.stderr.write(`${err?.message || String(err)}\n`);
    process.exitCode = 0;
  });
}
