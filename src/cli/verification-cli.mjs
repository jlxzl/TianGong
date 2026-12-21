// 日常选测和存量报告诊断不依赖工程蓝图，绝不执行仓库脚本，也不签发正式凭据。
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requirePlainPath } from '../core/secret-scan.mjs';
import { planVerification } from '../core/verification-plan.mjs';
import { parseTestReport, MAX_TEST_REPORT_BYTES } from '../core/test-results.mjs';
import { captureBlueprintSnapshot } from '../core/blueprint-snapshot.mjs';
import { redactCredentialText } from '../core/privacy-redact.mjs';

function localText(root, file) {
  if (!file || typeof file !== 'string') throw Error('需要工作区内的测试报告');
  const full = resolve(root, file);
  const name = relative(root, full).replaceAll('\\', '/');
  if (!name || isAbsolute(name) || /^(?:\.\.\/)|(?:^|\/)\.(?:git|env|ssh)(?:[./]|$)/i.test(name) ||
      !/\.(?:xml|trx|json|ndjson|jsonl|log|txt)$/i.test(name) || requirePlainPath(full).size > MAX_TEST_REPORT_BYTES) throw Error('报告路径或大小不支持');
  return readFileSync(full, 'utf8');
}

function report(root, file) {
  const parsed = parseTestReport(localText(root, file));
  // 不输出报告原件、环境属性、堆栈和参数化用例的参数。
  const { recognized, ok, total, passed, failed, skipped, cancelled, pending, reason } = parsed;
  const rows = (parsed.cases || []).filter(c => Number.isFinite(c.durationMs) && c.durationMs >= 0);
  const slowest = rows.sort((a,b) => b.durationMs - a.durationMs).slice(0, 10).map(c => ({
    name: redactCredentialText(String(c.name || '').split(/[([]/)[0].slice(0, 150)), durationMs: c.durationMs
  }));
  return { recognized, ok: recognized && ok, total, passed, failed, skipped, cancelled, pending, reason, slowest };
}

export function verificationDiagnostic(command, root, flags) {
  if (command === 'test-report') {
    const data = report(root, flags.file);
    return { data, lines: [data.recognized ? `测试 ${data.total} 项，通过 ${data.passed}，失败 ${data.failed}，跳过 ${data.skipped}，取消 ${data.cancelled}，待办 ${data.pending}` : '没有可核实的终态',
      ...(data.reason ? [data.reason] : []), ...data.slowest.map(s => `${s.durationMs} ms：${s.name}`), '仅诊断，不作为验收凭据。'] };
  }
  let paths;
  if (flags.paths != null) {
    paths = flags.paths.trim().startsWith('[') ? JSON.parse(flags.paths) : flags.paths.split(',');
    if (!Array.isArray(paths) || !paths.length || paths.some(f => typeof f !== 'string' || !f.trim())) throw Error('需要相对工作区的变更路径');
  } else {
    // 复用稳定 Git 清单，含删除、未跟踪及暂存差异，未知时不能宣称无需测试。
    const snapshot = captureBlueprintSnapshot(root);
    if (!snapshot.ok) throw Error('无法核实 Git 变更，请用 --paths 指定变更或运行完整回归');
    paths = snapshot.files;
  }
  // 历史只影响首轮排序和风险提示；不根据历史推断覆盖、通过或可复用性。
  let history = [];
  if (flags.file) {
    const data = JSON.parse(localText(root, flags.file));
    history = Array.isArray(data) ? data : data?.version === 1 && data.success === true && data.files
      ? Object.entries(data.files).map(([file,durationMs]) => ({file,durationMs})) : null;
    if (!Array.isArray(history) || !history.length || history.some(r => !r || typeof r.file !== 'string' ||
        !Number.isFinite(r.durationMs) || r.durationMs < 0)) throw Error('请提供有效的文件耗时记录');
  }
  const plan = planVerification({ workspaceRoot: root, paths, history });
  const lines = ['只读选测建议，不代表已执行。', ...plan.levels.map(l => `${l.level} ${l.title}：${l.files.length} 份，${l.budgetMs == null ? '独立预算' : l.budgetMs / 1000 + ' 秒'}`),
    `首轮（含启动与构建共 30 秒）：${plan.firstRound.slice(0, 10).join('、') || '无可确认的快速用例，先做局部静态检查并补测'}`,
    `剩余关联测试 ${plan.requiredLater.length} 份${plan.fallback ? '；须完整回归' : ''}${plan.incomplete ? '；清单不全，请使用原生完整入口' : ''}`,
    ...plan.reasons.slice(0, 10)];
  return { data: { ...plan, ok: true, advisory: true }, lines };
}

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
