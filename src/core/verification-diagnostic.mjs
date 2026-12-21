// 日常选测和存量报告诊断核心逻辑（无顶层 CLI 入口副作用，供 blueprint-cli 与 verification-cli 共用）。
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve, relative } from 'node:path';
import { requirePlainPath } from './plain-path.mjs';
import { planVerification } from './verification-plan.mjs';
import { parseTestReport, MAX_TEST_REPORT_BYTES } from './test-results.mjs';
import { captureBlueprintSnapshot } from './blueprint-snapshot.mjs';
import { redactCredentialText } from './privacy-redact.mjs';
import { loadTestTiers } from './test-tiers.mjs';

function localText(root, file) {
  if (!file || typeof file !== 'string') throw Error('需要工作区内的测试报告');
  const full = resolve(root, file);
  const name = relative(root, full).replaceAll('\\', '/');
  if (!name || isAbsolute(name) || /^(?:\.\.\/)|(?:^|\/)\.(?:git|env|ssh)(?:[./]|$)/i.test(name) ||
      !/\.(?:xml|trx|json|ndjson|jsonl|log|txt)$/i.test(name) || requirePlainPath(full).size > MAX_TEST_REPORT_BYTES) throw Error('报告路径或大小不支持');
  return readFileSync(full, 'utf8');
}

const WALL_UNIT_MS = { ms: 1, s: 1000, m: 60000, h: 3600000 };

function extractReportWallDurationMs(text) {
  let totalWall = 0;
  let matched = false;
  for (const m of String(text || '').matchAll(/(?:持续时间|Duration|Total time)\s*[:：]\s*([0-9.,\s]+(?:ms|h|m|s)(?:\s+[0-9.,]+\s*(?:ms|h|m|s))*)/gi)) {
    let partMs = 0;
    let valid = false;
    for (const seg of m[1].matchAll(/(\d+(?:[.,]\d+)?)\s*(ms|h|m|s)\b/gi)) {
      const val = Number(seg[1].replace(',', '.'));
      const unit = WALL_UNIT_MS[seg[2].toLowerCase()];
      if (Number.isFinite(val) && unit) {
        partMs += val * unit;
        valid = true;
      }
    }
    if (valid) {
      totalWall += partMs;
      matched = true;
    }
  }
  if (matched) return Math.round(totalWall);
  for (const m of String(text || '').matchAll(/^(?:ℹ|#)\s+duration_ms\s+([\d.]+)/gim)) {
    const val = Number(m[1]);
    if (Number.isFinite(val) && val >= 0) {
      totalWall += val;
      matched = true;
    }
  }
  return matched ? Math.round(totalWall) : null;
}

function report(root, file) {
  const rawText = localText(root, file);
  const parsed = parseTestReport(rawText);
  // 不输出报告原件、环境属性、堆栈和参数化用例的参数。
  const { recognized, ok, total, passed, failed, skipped, cancelled, pending, reason } = parsed;
  const rows = (parsed.cases || []).filter(c => Number.isFinite(c.durationMs) && c.durationMs >= 0);
  const slowest = rows.sort((a,b) => b.durationMs - a.durationMs).slice(0, 10).map(c => ({
    name: redactCredentialText(String(c.name || '').split(/[([]/)[0].slice(0, 150)), durationMs: c.durationMs
  }));
  const loadedContract = loadTestTiers(root);
  const budgets = {
    slowCaseMs: loadedContract.valid ? loadedContract.config.budgets.slowCaseMs : 10_000,
    t1MaxMs: loadedContract.valid ? loadedContract.config.budgets.t1MaxMs : 180_000
  };
  const totalDurationMs = rows.reduce((sum, c) => sum + c.durationMs, 0);
  const wallDurationMs = extractReportWallDurationMs(rawText);
  const slowCases = rows.filter(c => c.durationMs > budgets.slowCaseMs);
  const alerts = [];
  if (loadedContract.exists && !loadedContract.valid) {
    alerts.push(`项目测试契约解析失败（${loadedContract.rel}）：${loadedContract.error || '格式无效'}，已回退默认预算`);
  }
  if (slowCases.length > 0) {
    alerts.push(`慢测退化预警：发现 ${slowCases.length} 个用例超过单例阈值 ${budgets.slowCaseMs} ms（最慢 ${Math.round(slowest[0].durationMs)} ms：${slowest[0].name}），建议排查串行锁、绕过复用池或拆分专项`);
  }
  const effectiveDurationMs = wallDurationMs ?? totalDurationMs;
  if (effectiveDurationMs > budgets.t1MaxMs) {
    const label = wallDurationMs != null
      ? `报告墙钟总耗时 ${Math.round(wallDurationMs / 1000)} 秒`
      : `已解析用例累计耗时 ${Math.round(totalDurationMs / 1000)} 秒（如并行执行请以实际墙钟为准）`;
    alerts.push(`回归总耗时超预算：${label}，超出常规回归预算 ${Math.round(budgets.t1MaxMs / 1000)} 秒，建议按 /test-craft organize 做 T0/T1/T2 分层`);
  }
  return { recognized, ok: recognized && ok, total, passed, failed, skipped, cancelled, pending, reason, slowest, totalDurationMs, wallDurationMs, budgets, alerts };
}

export function verificationDiagnostic(command, root, flags) {
  if (command === 'test-report') {
    const data = report(root, flags.file);
    return { data, lines: [data.recognized ? `测试 ${data.total} 项，通过 ${data.passed}，失败 ${data.failed}，跳过 ${data.skipped}，取消 ${data.cancelled}，待办 ${data.pending}` : '没有可核实的终态',
      ...(data.reason ? [data.reason] : []), ...data.alerts, ...data.slowest.map(s => `${s.durationMs} ms：${s.name}`), '仅诊断，不作为验收凭据。'] };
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
  const contractLines = [];
  if (plan.tiersContractError) {
    contractLines.push(`项目测试契约解析失败（${plan.tiersContractError.rel}）：${plan.tiersContractError.error}，已回退默认分级`);
  }
  if (plan.tiersContract) {
    const c = plan.tiersContract;
    const t0Cmd = c.t0?.command || c.t0?.filterTemplate || '-';
    const t1Cmd = c.t1?.command || '-';
    contractLines.push(`项目测试契约（${c.rel}）：T0=${t0Cmd} | T1=${t1Cmd}`);
    if (c.matchedT1Domains?.length) {
      contractLines.push(`命中受影响域 T1：${c.matchedT1Domains.map(d => `${d.id}(${d.command})`).join('；')}`);
    }
    if (c.t2Triggered?.length) {
      contractLines.push(`命中 T2 专项：${c.t2Triggered.map(t => `${t.name}(${t.command})`).join('；')}`);
    }
    if (c.harness?.sharedPool) {
      contractLines.push(`共享隔离底座：${c.harness.sharedPool}`);
    }
  }
  const lines = ['只读选测建议，不代表已执行。', ...contractLines, ...plan.levels.map(l => `${l.level} ${l.title}：${l.files.length} 份，${l.budgetMs == null ? '独立预算' : l.budgetMs / 1000 + ' 秒'}`),
    `首轮（含启动与构建共 30 秒）：${plan.firstRound.slice(0, 10).join('、') || '无可确认的快速用例，先做局部静态检查并补测'}`,
    `剩余关联测试 ${plan.requiredLater.length} 份${plan.fallback ? '；须完整回归' : ''}${plan.incomplete ? '；清单不全，请使用原生完整入口' : ''}`,
    ...plan.reasons.slice(0, 10)];
  return { data: { ...plan, ok: true, advisory: true }, lines };
}
