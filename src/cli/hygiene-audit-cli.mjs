/**
 * 天工（TianGong）确定性仓库卫生扫描 CLI（打包至 dist/hygiene-audit-cli.mjs）
 * - 零第三方依赖，默认输出 JSON，退出码对齐 CLI_EXIT_CODES：
 *   0=干净(ok) / 1=异常(error) / 2=参数错误(usage) / 3=仅告警(warn) / 4=存在阻塞项(blocked)
 */

import { auditDisplayText } from '../core/audit-display.mjs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  auditWorkspaceHygiene,
  collectGitChangedFiles,
  collectWorkspaceTestFiles,
  formatHygieneFindings
} from '../core/repo-hygiene-audit.mjs';
import {
  CLI_EXIT_CODES,
  CLI_OUTCOMES,
  formatDoneLine
} from '../core/cli-contract.mjs';

const KNOWN_VALUE_FLAGS = new Set(['files', 'workspace', 'max-items']);
const KNOWN_BOOL_FLAGS = new Set(['git-diff', 'staged', 'all-tests', 'json', 'text', 'help']);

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

function printUsage(errorMsg = '') {
  const lines = [];
  if (errorMsg) {
    lines.push(`参数提示：${auditDisplayText(errorMsg, { singleLine: true })}`, '');
  }
  lines.push(
    '天工（TianGong）确定性仓库卫生扫描 CLI',
    '用法：node dist/hygiene-audit-cli.mjs [选项] [文件路径...]',
    '',
    '选项：',
    '  --workspace <dir>      工作区根目录（默认当前目录）',
    '  --files <path1,path2>  待扫描文件列表（支持逗号分隔或重复传入，亦可传位置参数）',
    '  --git-diff             自动采集 git diff --diff-filter=ACMR HEAD 与未追踪文件',
    '  --staged               按 Git 暂存版本扫描待提交文件，不读取同名工作区改动',
    '  --all-tests            全仓扫描所有测试与测试配置文件的构造反模式（适用于干净工作区 /test-craft organize 体检）',
    '  --json                 输出 JSON 结果（默认）',
    '  --text                 输出阻塞置顶清单与末尾 tg-done 状态行',
    '  --max-items <n>        formatted 与文本模式最多展示条数（默认 8；block 项免截断置顶）',
    '  --help, -h             显示帮助',
    '',
    '退出码：0=干净(ok) | 1=异常(error) | 2=参数错误(usage) | 3=仅告警(warn) | 4=存在阻塞项(blocked)'
  );
  process.stdout.write(lines.join('\n') + '\n');
}

export async function runHygieneAuditCli(argv = process.argv.slice(2)) {
  const list = Array.isArray(argv) ? argv : [];
  if (list.length === 0) {
    printUsage();
    return CLI_EXIT_CODES.OK;
  }

  const { error, flags, positionals } = parseCliArgs(list);
  if (error) {
    printUsage(error);
    return CLI_EXIT_CODES.USAGE;
  }
  if (flags.help) {
    printUsage();
    return CLI_EXIT_CODES.OK;
  }

  let maxItems = 8;
  if (flags['max-items'] !== undefined) {
    const parsed = Number(flags['max-items']);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      printUsage(`--max-items 需要正整数，收到：${String(flags['max-items'])}`);
      return CLI_EXIT_CODES.USAGE;
    }
    maxItems = parsed;
  }

  let workspaceRoot = typeof flags.workspace === 'string' && flags.workspace.trim()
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
  const explicitCount = candidateFiles.length;
  if (flags['all-tests'] && (flags['git-diff'] || flags.staged || explicitCount > 0)) {
    printUsage('--all-tests 与 --git-diff / --staged / 显式文件列表互斥，请单独使用 --all-tests');
    return CLI_EXIT_CODES.USAGE;
  }

  let stagedBlobs;
  let allTestsTruncated = false;
  if (flags.staged) {
    const gitRes = collectGitChangedFiles(workspaceRoot, { stagedOnly: true });
    // Git 返回仓库根相对路径；手工指定的额外文件仍相对调用目录。
    if (gitRes.workspaceRoot && gitRes.workspaceRoot !== workspaceRoot) {
      for (const [i, file] of candidateFiles.entries()) candidateFiles[i] = resolve(workspaceRoot, file);
      workspaceRoot = gitRes.workspaceRoot;
    }
    stagedBlobs = gitRes.stagedBlobs;
    candidateFiles.push(...gitRes.files);
  } else if (flags['git-diff']) {
    const gitRes = collectGitChangedFiles(workspaceRoot, { stagedOnly: false });
    candidateFiles.push(...gitRes.files);
  } else if (flags['all-tests']) {
    const collected = collectWorkspaceTestFiles(workspaceRoot);
    candidateFiles.push(...collected.files);
    allTestsTruncated = Boolean(collected.truncated);
  }

  const testOnly = Boolean(flags['all-tests']);

  let report;
  let formatted = '';
  let scanFailed = false;
  let scanError = '';
  try {
    report = auditWorkspaceHygiene(candidateFiles, { workspaceRoot, stagedBlobs, testOnly });
    formatted = formatHygieneFindings(report, { maxItems, includeWarnings: true });
  } catch (err) {
    scanFailed = true;
    scanError = auditDisplayText(err?.message || String(err), { singleLine: true });
    report = {
      scannedFiles: [],
      findings: [],
      blockCount: 0,
      warnCount: 0,
      hasRemote: false,
      projectConfigLoaded: false
    };
    formatted = '';
  }

  const byCode = {};
  for (const item of report.findings) {
    const code = String(item?.code || 'unknown');
    byCode[code] = (byCode[code] || 0) + 1;
  }

  let exitCode = CLI_EXIT_CODES.OK;
  let outcome = CLI_OUTCOMES.OK;
  if (scanFailed) {
    exitCode = CLI_EXIT_CODES.ERROR;
    outcome = CLI_OUTCOMES.ERROR;
  } else if (report.blockCount > 0) {
    exitCode = CLI_EXIT_CODES.NEEDS_DECISION;
    outcome = 'blocked';
  } else if (report.warnCount > 0) {
    exitCode = CLI_EXIT_CODES.OK_WITH_WARNINGS;
    outcome = 'warn';
  }

  if (flags.text && !flags.json) {
    const truncHint = allTestsTruncated ? '\n[提示] 仓库测试文件数超过单次扫描上限，结果已截断，请按子目录分域复检。' : '';
    const body = scanFailed
      ? `仓库卫生扫描异常：${scanError || '未知错误'}`
      : ((formatted || `仓库卫生扫描：已扫描 ${report.scannedFiles.length} 个文件，未发现阻塞或告警问题。`) + truncHint);
    const doneLine = formatDoneLine('hygiene-audit', {
      ok: !scanFailed && report.blockCount === 0,
      exit: exitCode,
      outcome,
      files: report.scannedFiles.length,
      block: report.blockCount,
      warn: report.warnCount,
      total: report.findings.length
    });
    process.stdout.write(`${body}\n${doneLine}\n`);
  } else {
    process.stdout.write(JSON.stringify({
      ok: !scanFailed && report.blockCount === 0,
      exitCode,
      outcome,
      ...(scanError ? { error: scanError } : {}),
      ...(allTestsTruncated ? { truncated: true } : {}),
      workspaceRoot: auditDisplayText(workspaceRoot),
      hasRemote: report.hasRemote,
      projectConfigLoaded: report.projectConfigLoaded,
      scannedFiles: report.scannedFiles,
      findings: report.findings,
      blockCount: report.blockCount,
      warnCount: report.warnCount,
      summary: {
        total: report.findings.length,
        block: report.blockCount,
        warn: report.warnCount,
        byCode
      },
      formatted
    }, null, 2) + '\n');
  }

  return exitCode;
}

const isDirectEntry = Boolean(
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirectEntry) {
  runHygieneAuditCli().then((code) => {
    process.exitCode = code;
  }).catch((err) => {
    process.stderr.write(`${auditDisplayText(err?.message || String(err))}\n`);
    process.exitCode = CLI_EXIT_CODES.ERROR;
  });
}
