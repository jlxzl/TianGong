// 日常选测和存量报告诊断独立便携 CLI 入口，绝不执行仓库脚本，也不签发正式凭据。
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactCredentialText } from '../core/privacy-redact.mjs';
import { verificationDiagnostic } from '../core/verification-diagnostic.mjs';

export { verificationDiagnostic };

const VALUE_FLAGS = new Set(['workspace', 'paths', 'file']);
const BOOL_FLAGS = new Set(['compact', 'json', 'help']);

function parseVerificationCliArgs(argv) {
  const flags = {};
  let command = '';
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
      const key = eqIdx > 2 ? token.slice(2, eqIdx) : token.slice(2);
      const hasInline = eqIdx > 2;
      if (BOOL_FLAGS.has(key)) {
        if (hasInline) {
          const v = token.slice(eqIdx + 1).trim().toLowerCase();
          flags[key] = v !== 'false' && v !== '0';
        } else {
          flags[key] = true;
        }
        continue;
      }
      if (VALUE_FLAGS.has(key)) {
        if (hasInline) {
          flags[key] = token.slice(eqIdx + 1);
        } else {
          const next = list[i + 1];
          if (next === undefined || String(next).startsWith('--') || String(next) === '-h') {
            return { error: `参数 --${key} 缺少值`, command, flags };
          }
          flags[key] = String(next);
          i += 1;
        }
        continue;
      }
      return { error: `未知参数：--${key}`, command, flags };
    }
    if (token.startsWith('-') && token.length > 1) {
      return { error: `未知短参数：${token}`, command, flags };
    }
    if (!command) {
      command = token;
    } else {
      return { error: `多余的位置参数：${token}`, command, flags };
    }
  }
  return { error: '', command, flags };
}

function formatVerificationUsage(errorMsg = '') {
  const lines = [];
  if (errorMsg) lines.push(`参数提示：${redactCredentialText(errorMsg)}`, '');
  lines.push(
    '天工（TianGong）只读选测与测试报告诊断 CLI',
    '用法：node dist/verification-cli.mjs <test-plan|test-report> [选项]',
    '',
    '选项：',
    '  --workspace <dir>         工作区根目录（默认当前目录）',
    '  --paths <p1,p2|[...]>     指定变更相对路径（test-plan 省略时读取 Git 变更）',
    '  --file <path>             测试报告路径（test-report 必填）或历史耗时文件（test-plan 可选）',
    '  --compact                 输出精简人类可读摘要',
    '  --json                    输出 JSON 结构（默认）',
    '  --help, -h                显示帮助'
  );
  return lines.join('\n') + '\n';
}

export function runVerificationCli(argv = process.argv.slice(2), io = {}) {
  const writeOut = typeof io.stdout === 'function' ? io.stdout : (s) => process.stdout.write(s);
  const writeErr = typeof io.stderr === 'function' ? io.stderr : (s) => process.stderr.write(s);
  const list = Array.isArray(argv) ? argv : [];
  if (list.length === 0) {
    writeOut(formatVerificationUsage());
    return 0;
  }
  const { error, command, flags } = parseVerificationCliArgs(list);
  if (flags.help) {
    writeOut(formatVerificationUsage());
    return 0;
  }
  if (error) {
    writeErr(formatVerificationUsage(error));
    return 2;
  }
  if (command !== 'test-plan' && command !== 'test-report') {
    writeErr(formatVerificationUsage(`不支持的子命令：${command || '(空)'}`));
    return 2;
  }
  try {
    const root = resolve(flags.workspace || process.cwd());
    const result = verificationDiagnostic(command, root, flags);
    if (flags.compact && !flags.json) {
      writeOut(result.lines.join('\n') + '\n');
    } else {
      writeOut(JSON.stringify(result.data, null, 2) + '\n');
    }
    return 0;
  } catch (err) {
    writeErr(`${redactCredentialText(String(err?.message || err))}\n`);
    return 1;
  }
}

const isDirectEntry = Boolean(
  process.argv[1] &&
  resolve(fileURLToPath(import.meta.url)).toLowerCase() === resolve(process.argv[1]).toLowerCase()
);

if (isDirectEntry) {
  process.exitCode = runVerificationCli();
}
