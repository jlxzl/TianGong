/**
 * 天工（TianGong）技能静态体检与跨源查重确定性 CLI（打包至 dist/skill-audit-cli.mjs）
 * - 零第三方依赖，100% 离线，Fail-Open，默认输出 JSON，默认退出码 0（--strict-exit 启用分层退出码）
 * - 超过 9.5 KB 终端输出自动落盘并给出路径指引，防止宿主静默截断
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditDisplayText } from '../core/audit-display.mjs';
import {
  CLI_EXIT_CODES,
  CLI_OUTCOMES,
  emitCliOutputOrSpill,
  formatDoneLine
} from '../core/cli-contract.mjs';
import {
  DEFAULT_MAX_BODY_LINES,
  DEFAULT_MAX_DESC_CHARS,
  auditSkillPaths,
  formatSkillAuditFindings
} from '../core/skill-static-audit.mjs';

const KNOWN_VALUE_FLAGS = new Set([
  'workspace',
  'compare',
  'max-desc-chars',
  'max-body-lines',
  'max-items'
]);
const KNOWN_BOOL_FLAGS = new Set([
  'check-manifest',
  'json',
  'text',
  'strict-exit',
  'no-spill',
  'help'
]);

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
        if (rawKey === 'compare') {
          flags.compare = Array.isArray(flags.compare) ? [...flags.compare, val] : [val];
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

function resolveStrictExitFlag(argv) {
  let strict = false;
  for (const raw of (Array.isArray(argv) ? argv : [])) {
    const token = String(raw ?? '');
    if (token === '--strict-exit') {
      strict = true;
    } else if (token.startsWith('--strict-exit=')) {
      const val = token.slice('--strict-exit='.length).trim().toLowerCase();
      strict = val !== 'false' && val !== '0';
    }
  }
  return strict;
}

function splitCommaList(rawList) {
  const out = [];
  for (const entry of (Array.isArray(rawList) ? rawList : [])) {
    for (const seg of String(entry || '').split(',')) {
      const clean = seg.trim();
      if (clean) out.push(clean);
    }
  }
  return out;
}

function printUsage(errorMsg = '', stream = process.stdout) {
  const lines = [];
  if (errorMsg) {
    lines.push(`参数提示：${auditDisplayText(errorMsg, { singleLine: true })}`, '');
  }
  lines.push(
    '天工（TianGong）技能静态体检与跨源查重确定性 CLI（100% 离线）',
    '用法：node dist/skill-audit-cli.mjs [选项] [目录或 SKILL.md 路径...]',
    '',
    '选项：',
    '  --workspace <dir>         工作区根目录（默认当前目录）',
    '  --compare <dir1,dir2>     附加外部技能目录仅用于跨源同名与触发重叠查重（可重复传）',
    '  --check-manifest          核验目标技能是否已在分发清单（如 DEPLOY_FILES）中登记',
    `  --max-desc-chars <n>      description 字符硬上限（默认 ${DEFAULT_MAX_DESC_CHARS}）`,
    `  --max-body-lines <n>      SKILL.md 单体正文行数上限（默认 ${DEFAULT_MAX_BODY_LINES}）`,
    '  --max-items <n>           文本模式最多展示线索数（默认 12，高危始终免截断置顶）',
    '  --json                    输出结构化 JSON（默认）',
    '  --text                    输出人类可读文本（含去重 keepWhen/dropWhen 与 tg-done 尾行）',
    '  --strict-exit             启用分层退出码（0=通过 / 1=异常 / 2=参数错 / 3=命中线索）',
    '  --no-spill                禁用超过 9.5 KB 时的自动临时文件落盘',
    '  --help, -h                显示帮助'
  );
  stream.write(lines.join('\n') + '\n');
}

function parsePositiveIntOption(rawVal, flagName, defaultVal) {
  if (rawVal === undefined) return { ok: true, value: defaultVal };
  const parsed = Number(rawVal);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return { ok: false, error: `--${flagName} 需要正整数，收到：${String(rawVal)}` };
  }
  return { ok: true, value: parsed };
}

export async function runSkillAuditCli(argv = process.argv.slice(2), io = {}) {
  const stream = io.stream || process.stdout;
  const list = Array.isArray(argv) ? argv : [];
  if (list.length === 0) {
    printUsage('', stream);
    return CLI_EXIT_CODES.OK;
  }

  const { error, flags, positionals } = parseCliArgs(list);
  const strictExit = error ? resolveStrictExitFlag(list) : Boolean(flags['strict-exit']);
  if (error) {
    printUsage(error, stream);
    return strictExit ? CLI_EXIT_CODES.USAGE : CLI_EXIT_CODES.OK;
  }
  if (flags.help) {
    printUsage('', stream);
    return CLI_EXIT_CODES.OK;
  }

  const maxDesc = parsePositiveIntOption(flags['max-desc-chars'], 'max-desc-chars', DEFAULT_MAX_DESC_CHARS);
  if (!maxDesc.ok) {
    printUsage(maxDesc.error, stream);
    return strictExit ? CLI_EXIT_CODES.USAGE : CLI_EXIT_CODES.OK;
  }
  const maxBody = parsePositiveIntOption(flags['max-body-lines'], 'max-body-lines', DEFAULT_MAX_BODY_LINES);
  if (!maxBody.ok) {
    printUsage(maxBody.error, stream);
    return strictExit ? CLI_EXIT_CODES.USAGE : CLI_EXIT_CODES.OK;
  }
  const maxItems = parsePositiveIntOption(flags['max-items'], 'max-items', 12);
  if (!maxItems.ok) {
    printUsage(maxItems.error, stream);
    return strictExit ? CLI_EXIT_CODES.USAGE : CLI_EXIT_CODES.OK;
  }

  const workspaceRoot = typeof flags.workspace === 'string' && flags.workspace.trim()
    ? resolve(flags.workspace.trim())
    : process.cwd();

  const mainPaths = positionals.length > 0 ? positionals : [workspaceRoot];
  const comparePaths = splitCommaList(flags.compare);
  const targets = [
    ...mainPaths.map((p) => ({ path: p, isCompare: false })),
    ...comparePaths.map((p) => ({ path: p, isCompare: true }))
  ];

  const isText = Boolean(flags.text) && !Boolean(flags.json);
  const noSpill = Boolean(flags['no-spill']);

  try {
    const result = auditSkillPaths(targets, {
      workspaceRoot,
      checkManifest: Boolean(flags['check-manifest']),
      maxDescChars: maxDesc.value,
      maxBodyLines: maxBody.value
    });

    const hasFindings = result.summary.total > 0;
    const semanticExit = hasFindings ? CLI_EXIT_CODES.OK_WITH_WARNINGS : CLI_EXIT_CODES.OK;
    const outcome = hasFindings ? CLI_OUTCOMES.WARNINGS : CLI_OUTCOMES.OK;
    const formatted = formatSkillAuditFindings(result, { maxItems: maxItems.value });

    const doneFields = {
      ok: true,
      exit: semanticExit,
      outcome,
      skills: result.scannedSkills.length,
      compared: result.comparedSkills.length,
      total: result.summary.total,
      high: result.summary.high,
      medium: result.summary.medium,
      low: result.summary.low
    };

    if (isText) {
      const textOut = `${formatted}\n${formatDoneLine('skill-audit', doneFields)}\n`;
      emitCliOutputOrSpill(textOut, {
        cliName: 'skill-audit',
        ext: 'txt',
        noSpill,
        spillDir: io.spillDir,
        doneFields,
        stream,
        forceSpillCheck: Boolean(io.forceSpillCheck)
      });
    } else {
      // JSON 模式始终保持 stdout 为合法可解析 JSON，不替换成纯文本落盘提示
      const payload = {
        ok: true,
        exitCode: semanticExit,
        outcome,
        scannedSkills: result.scannedSkills,
        comparedSkills: result.comparedSkills,
        findings: result.findings,
        summary: result.summary,
        metrics: result.metrics,
        formatted
      };
      stream.write(JSON.stringify(payload, null, 2) + '\n');
    }

    return strictExit ? semanticExit : CLI_EXIT_CODES.OK;
  } catch (err) {
    const errMsg = auditDisplayText(err?.message || String(err), { singleLine: true });
    const doneFields = { ok: false, exit: CLI_EXIT_CODES.ERROR, outcome: CLI_OUTCOMES.ERROR };
    if (isText) {
      stream.write(`技能静态体检异常：${errMsg}\n${formatDoneLine('skill-audit', doneFields)}\n`);
    } else {
      stream.write(JSON.stringify({
        ok: false,
        exitCode: CLI_EXIT_CODES.ERROR,
        outcome: CLI_OUTCOMES.ERROR,
        error: errMsg
      }, null, 2) + '\n');
    }
    return strictExit ? CLI_EXIT_CODES.ERROR : CLI_EXIT_CODES.OK;
  }
}

const isDirect = Boolean(
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirect) {
  runSkillAuditCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
