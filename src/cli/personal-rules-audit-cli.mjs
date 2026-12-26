/**
 * 天工（TianGong）个人规则与环境文档膨胀体检 CLI（打包至 dist/personal-rules-audit-cli.mjs）
 * - 零第三方依赖，只读不改任何手写规则文件
 * - 退出码对齐 CLI_EXIT_CODES：0=健康(ok) / 1=异常(error) / 2=参数错误(usage) / 3=建议瘦身(warn) / 4=逼近截断(blocked)
 */

import { fileURLToPath } from 'node:url';
import { auditDisplayText } from '../core/audit-display.mjs';
import { CLI_EXIT_CODES, CLI_OUTCOMES, formatDoneLine } from '../core/cli-contract.mjs';
import {
  auditPersonalRules,
  formatPersonalRulesAuditText
} from '../core/personal-rules-audit.mjs';

const KNOWN_VALUE_FLAGS = new Set(['host', 'home', 'ag-config-root', 'claude-dir', 'codex-dir', 'data-dir']);
const KNOWN_BOOL_FLAGS = new Set(['json', 'text', 'help']);

function parseCliArgs(argv) {
  const flags = {};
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
        flags[rawKey] = hasInlineVal
          ? !['false', '0'].includes(token.slice(eqIdx + 1).trim().toLowerCase())
          : true;
        continue;
      }
      if (KNOWN_VALUE_FLAGS.has(rawKey)) {
        let val = '';
        if (hasInlineVal) {
          val = token.slice(eqIdx + 1);
        } else {
          const next = list[i + 1];
          if (next === undefined || String(next).startsWith('--') || String(next) === '-h') {
            return { error: `参数 --${rawKey} 缺少值`, flags };
          }
          val = String(next);
          i += 1;
        }
        flags[rawKey] = val;
        continue;
      }
      return { error: `未知参数：--${rawKey}`, flags };
    }
    return { error: `不支持的位置参数：${token}`, flags };
  }
  return { error: '', flags };
}

function usageText() {
  return [
    '用法：node personal-rules-audit-cli.mjs [选项]',
    '',
    '选项：',
    '  --host <antigravity|claude|codex|auto>  指定检查的宿主全局规则（默认 auto）',
    '  --text                                  输出可读中文体检报告',
    '  --json                                  输出结构化 JSON（默认）',
    '  --home <目录>                           覆盖用户主目录（测试用）',
    '  --data-dir <目录>                       覆盖插件数据目录（测试用）',
    '  -h, --help                              显示帮助'
  ].join('\n');
}

export function runPersonalRulesAuditCli(argv = process.argv.slice(2)) {
  const { error, flags } = parseCliArgs(argv);
  if (error) {
    return {
      exitCode: CLI_EXIT_CODES.USAGE,
      stdout: '',
      stderr: `${error}\n${usageText()}\n${formatDoneLine('personal-rules-audit', { ok: false, exit: CLI_EXIT_CODES.USAGE, outcome: CLI_OUTCOMES.USAGE })}`
    };
  }
  if (flags.help) {
    return {
      exitCode: CLI_EXIT_CODES.OK,
      stdout: usageText(),
      stderr: ''
    };
  }
  try {
    const report = auditPersonalRules({
      host: flags.host || 'auto',
      ...(flags.home ? { homeDir: flags.home } : {}),
      ...(flags['ag-config-root'] ? { agConfigRoot: flags['ag-config-root'] } : {}),
      ...(flags['claude-dir'] ? { claudeConfigDir: flags['claude-dir'] } : {}),
      ...(flags['codex-dir'] ? { codexConfigDir: flags['codex-dir'] } : {}),
      ...(flags['data-dir'] ? { dataDir: flags['data-dir'] } : {})
    });

    const exitCode = report.status === 'critical'
      ? CLI_EXIT_CODES.NEEDS_DECISION
      : (report.status === 'warn' ? CLI_EXIT_CODES.OK_WITH_WARNINGS : CLI_EXIT_CODES.OK);
    const outcome = report.status === 'critical'
      ? CLI_OUTCOMES.NEEDS_DECISION
      : (report.status === 'warn' ? CLI_OUTCOMES.WARNINGS : CLI_OUTCOMES.OK);

    if (flags.text && !flags.json) {
      const rendered = formatPersonalRulesAuditText(report);
      const displayed = auditDisplayText(rendered, { singleLine: false });
      return {
        exitCode,
        stdout: `${displayed}\n${formatDoneLine('personal-rules-audit', {
          ok: exitCode === CLI_EXIT_CODES.OK,
          exit: exitCode,
          outcome,
          status: report.status,
          bytes: report.summary.totalExpandedBytes
        })}`,
        stderr: ''
      };
    }

    return {
      exitCode,
      stdout: JSON.stringify(report, null, 2),
      stderr: ''
    };
  } catch (err) {
    const msg = String(err?.message || err || '未知错误');
    return {
      exitCode: CLI_EXIT_CODES.ERROR,
      stdout: '',
      stderr: `体检执行失败：${msg}\n${formatDoneLine('personal-rules-audit', { ok: false, exit: CLI_EXIT_CODES.ERROR, outcome: CLI_OUTCOMES.ERROR })}`
    };
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const res = runPersonalRulesAuditCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(`${res.stdout}\n`);
  if (res.stderr) process.stderr.write(`${res.stderr}\n`);
  process.exitCode = res.exitCode;
}
