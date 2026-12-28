/**
 * 天工（TianGong）知识资产体检、项目建档与手动增量同步统一 CLI（打包至 dist/context-ops-cli.mjs）
 *
 * 子命令：
 * - audit                ：全局 + 当前项目资产体检（6 桶记忆硬筛含外部导入、个人/项目规则、docs 死链、CodeGraph 实况）
 * - init                 ：新/旧项目统一建档（默认预览；加 --apply 落盘地图、L2 文档源与本机私有水位线；支持 --local-only）
 * - sync                 ：按本机私有 Git 水位线算漂移与死链（可附 --refresh-auto 与 --advance-watermark）
 * - apply-memory-actions ：按用户批复的 JSON 动作清单批量直接落盘 verify / dismiss / restore / convert / archive / downgrade / update / forget（不产生收件箱提案）
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { auditDisplayText } from '../core/audit-display.mjs';
import { formatUnifiedAssetAuditText, runUnifiedAssetAudit } from '../core/asset-audit.mjs';
import { CLI_EXIT_CODES, CLI_OUTCOMES, formatDoneLine } from '../core/cli-contract.mjs';
import { applyBatchMemoryActions } from '../core/memory-service.mjs';
import { redactCredentialsDeep } from '../core/privacy-redact.mjs';
import { formatProjectOpsText, runProjectInit, runProjectSync } from '../core/project-context-ops.mjs';

const SUBCOMMANDS = new Set(['audit', 'init', 'sync', 'apply-memory-actions']);
const VALUE_FLAGS = new Set([
  'workspace', 'scope', 'since-days', 'stale-days', 'zombie-days', 'host',
  'file', 'home', 'data-dir', 'app-data-dir', 'brain-dir', 'ag-config-root', 'claude-dir', 'codex-dir'
]);
const BOOL_FLAGS = new Set([
  'json', 'text', 'help', 'apply', 'local-only', 'link-agents',
  'refresh-auto', 'advance-watermark', 'dry-run'
]);

function parseArgs(argv) {
  const list = Array.isArray(argv) ? argv : [];
  let subcommand = '';
  const flags = {};

  for (let i = 0; i < list.length; i += 1) {
    const token = String(list[i] ?? '');
    if (!token) continue;
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (!token.startsWith('-') && !subcommand) {
      subcommand = token.trim().toLowerCase();
      continue;
    }
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const rawKey = eq > 2 ? token.slice(2, eq) : token.slice(2);
      const hasInline = eq > 2;
      if (BOOL_FLAGS.has(rawKey)) {
        flags[rawKey] = hasInline ? !['false', '0'].includes(token.slice(eq + 1).trim().toLowerCase()) : true;
        continue;
      }
      if (VALUE_FLAGS.has(rawKey)) {
        let val = '';
        if (hasInline) {
          val = token.slice(eq + 1);
        } else {
          const next = list[i + 1];
          if (next === undefined || String(next).startsWith('--') || String(next) === '-h') {
            return { error: `参数 --${rawKey} 缺少值`, subcommand, flags };
          }
          val = String(next);
          i += 1;
        }
        flags[rawKey] = val;
        continue;
      }
      return { error: `未知参数：--${rawKey}`, subcommand, flags };
    }
    return { error: `不支持的位置参数：${token}`, subcommand, flags };
  }

  return { error: '', subcommand, flags };
}

function usageText() {
  return [
    '用法：node context-ops-cli.mjs <audit|init|sync|apply-memory-actions> [选项]',
    '',
    '子命令：',
    '  audit                资产体检与瘦身（带 --workspace 默认 --scope project 聚焦当前项目；不带或显式 --scope all 扫全库所有项目并输出项目分布与碎片簇；--scope global 仅扫全局规则/技能/全局记忆）',
    '  init                 新/旧项目统一建档（默认预览；--apply 落盘；--local-only 仅写私有目录；--link-agents 追加 AGENTS.md 引用）',
    '  sync                 按私有 Git 水位线算漂移与死链（--refresh-auto 刷自动区与 L2 缓存；--advance-watermark 推进水位线）',
    '  apply-memory-actions 按 JSON 动作清单批量执行记忆处置（--file <actions.json>，支持 --dry-run）',
    '',
    '通用选项：',
    '  --workspace <目录>   目标项目根目录',
    '  --text / --json      输出中文摘要或结构化 JSON（默认 --json）',
    '  --since-days <天数>  CodeGraph 统计窗口天数（默认 30）',
    '  --stale-days <天数>  记忆高龄待验天数（默认 60）',
    '  --zombie-days <天数> 记忆零送达僵尸天数（默认 30）',
    '  --home / --data-dir  覆盖天工主目录与数据目录（隔离测试用）'
  ].join('\n');
}

function baseOptsFromFlags(flags) {
  return {
    ...(flags.host ? { host: flags.host } : {}),
    ...(flags.home ? { homeDir: flags.home, tiangongHome: flags.home } : {}),
    ...(flags['data-dir'] ? { dataDir: flags['data-dir'] } : {}),
    ...(flags['app-data-dir'] ? { appDataDir: flags['app-data-dir'] } : {}),
    ...(flags['brain-dir'] ? { brainDir: flags['brain-dir'] } : {}),
    ...(flags['ag-config-root'] ? { agConfigRoot: flags['ag-config-root'] } : {}),
    ...(flags['claude-dir'] ? { claudeConfigDir: flags['claude-dir'] } : {}),
    ...(flags['codex-dir'] ? { codexConfigDir: flags['codex-dir'] } : {})
  };
}

export function runContextOpsCli(argv = process.argv.slice(2)) {
  const { error, subcommand, flags } = parseArgs(argv);
  if (error) {
    return {
      exitCode: CLI_EXIT_CODES.USAGE,
      stdout: '',
      stderr: `${error}\n${usageText()}\n${formatDoneLine('context-ops', { ok: false, exit: CLI_EXIT_CODES.USAGE, outcome: CLI_OUTCOMES.USAGE })}`
    };
  }
  if (flags.help) {
    return {
      exitCode: CLI_EXIT_CODES.OK,
      stdout: usageText(),
      stderr: ''
    };
  }
  if (!subcommand) {
    return {
      exitCode: CLI_EXIT_CODES.USAGE,
      stdout: '',
      stderr: `请指定子命令：audit | init | sync | apply-memory-actions\n${usageText()}\n${formatDoneLine('context-ops', { ok: false, exit: CLI_EXIT_CODES.USAGE, outcome: CLI_OUTCOMES.USAGE })}`
    };
  }
  if (!SUBCOMMANDS.has(subcommand)) {
    return {
      exitCode: CLI_EXIT_CODES.USAGE,
      stdout: '',
      stderr: `未知子命令：${subcommand}\n${usageText()}\n${formatDoneLine('context-ops', { ok: false, exit: CLI_EXIT_CODES.USAGE, outcome: CLI_OUTCOMES.USAGE })}`
    };
  }

  const common = baseOptsFromFlags(flags);
  const asText = Boolean(flags.text && !flags.json);
  const prevTiangongHome = process.env.TIANGONG_HOME;
  const overrideHome = Boolean(flags.home && process.env.TIANGONG_HOME_PER_DATA_DIR !== '1');
  if (overrideHome) process.env.TIANGONG_HOME = flags.home;

  try {
    if (subcommand === 'audit') {
      const requestedScope = String(flags.scope || '').trim().toLowerCase();
      const effectiveScope = requestedScope || (flags.workspace ? 'project' : 'all');
      const effectiveWorkspace = flags.workspace || (effectiveScope === 'project' ? process.cwd() : '');
      const report = runUnifiedAssetAudit({
        ...common,
        workspaceRoot: effectiveWorkspace,
        scope: effectiveScope,
        ...(flags['since-days'] ? { sinceDays: Number(flags['since-days']) } : {}),
        ...(flags['stale-days'] ? { staleDays: Number(flags['stale-days']) } : {}),
        ...(flags['zombie-days'] ? { zombieDays: Number(flags['zombie-days']) } : {})
      });
      if (!report.ok) {
        return {
          exitCode: CLI_EXIT_CODES.ERROR,
          stdout: asText ? '' : JSON.stringify(redactCredentialsDeep(report).value, null, 2),
          stderr: asText ? `${report.message || report.code || '资产体检执行失败'}\n${formatDoneLine('context-ops-audit', { ok: false, exit: CLI_EXIT_CODES.ERROR, outcome: CLI_OUTCOMES.ERROR })}` : ''
        };
      }
      const exitCode = report.status === 'needs_attention'
        ? CLI_EXIT_CODES.NEEDS_DECISION
        : (report.status === 'warn' ? CLI_EXIT_CODES.OK_WITH_WARNINGS : CLI_EXIT_CODES.OK);
      const outcome = report.status === 'needs_attention'
        ? CLI_OUTCOMES.NEEDS_DECISION
        : (report.status === 'warn' ? CLI_OUTCOMES.WARNINGS : CLI_OUTCOMES.OK);
      if (asText) {
        const rendered = auditDisplayText(formatUnifiedAssetAuditText(report), { singleLine: false });
        return {
          exitCode,
          stdout: `${rendered}\n${formatDoneLine('context-ops-audit', { ok: exitCode === CLI_EXIT_CODES.OK, exit: exitCode, outcome, actionable: report.actionableCount })}`,
          stderr: ''
        };
      }
      return { exitCode, stdout: JSON.stringify(redactCredentialsDeep(report).value, null, 2), stderr: '' };
    }

    if (subcommand === 'init') {
      const ws = flags.workspace || process.cwd();
      const res = runProjectInit(ws, {
        ...common,
        apply: Boolean(flags.apply),
        localOnly: Boolean(flags['local-only']),
        linkAgents: Boolean(flags['link-agents'])
      });
      if (!res.ok) {
        return {
          exitCode: CLI_EXIT_CODES.ERROR,
          stdout: asText ? '' : JSON.stringify(redactCredentialsDeep(res).value, null, 2),
          stderr: asText ? `${res.message || res.code}\n${formatDoneLine('context-ops-init', { ok: false, exit: CLI_EXIT_CODES.ERROR, outcome: CLI_OUTCOMES.ERROR })}` : ''
        };
      }
      if (asText) {
        const rendered = auditDisplayText(formatProjectOpsText('init', res), { singleLine: false });
        return {
          exitCode: CLI_EXIT_CODES.OK,
          stdout: `${rendered}\n${formatDoneLine('context-ops-init', { ok: true, exit: CLI_EXIT_CODES.OK, outcome: CLI_OUTCOMES.OK, applied: res.applied })}`,
          stderr: ''
        };
      }
      return { exitCode: CLI_EXIT_CODES.OK, stdout: JSON.stringify(redactCredentialsDeep(res).value, null, 2), stderr: '' };
    }

    if (subcommand === 'sync') {
      const ws = flags.workspace || process.cwd();
      const res = runProjectSync(ws, {
        ...common,
        refreshAuto: Boolean(flags['refresh-auto']),
        advanceWatermark: Boolean(flags['advance-watermark']),
        ...(flags['local-only'] !== undefined ? { localOnly: Boolean(flags['local-only']) } : {})
      });
      if (!res.ok) {
        return {
          exitCode: CLI_EXIT_CODES.ERROR,
          stdout: asText ? '' : JSON.stringify(redactCredentialsDeep(res).value, null, 2),
          stderr: asText ? `${res.message || res.code}\n${formatDoneLine('context-ops-sync', { ok: false, exit: CLI_EXIT_CODES.ERROR, outcome: CLI_OUTCOMES.ERROR })}` : ''
        };
      }
      const exitCode = res.drift?.needsSemanticUpdate ? CLI_EXIT_CODES.OK_WITH_WARNINGS : CLI_EXIT_CODES.OK;
      const outcome = res.drift?.needsSemanticUpdate ? CLI_OUTCOMES.WARNINGS : CLI_OUTCOMES.OK;
      if (asText) {
        const rendered = auditDisplayText(formatProjectOpsText('sync', res), { singleLine: false });
        return {
          exitCode,
          stdout: `${rendered}\n${formatDoneLine('context-ops-sync', { ok: exitCode === CLI_EXIT_CODES.OK, exit: exitCode, outcome, commits: res.commitsSinceSync })}`,
          stderr: ''
        };
      }
      return { exitCode, stdout: JSON.stringify(redactCredentialsDeep(res).value, null, 2), stderr: '' };
    }

    if (subcommand === 'apply-memory-actions') {
      if (!flags.file || !existsSync(flags.file)) {
        return {
          exitCode: CLI_EXIT_CODES.USAGE,
          stdout: '',
          stderr: `缺少或找不到动作文件 --file\n${formatDoneLine('context-ops-apply', { ok: false, exit: CLI_EXIT_CODES.USAGE, outcome: CLI_OUTCOMES.USAGE })}`
        };
      }
      const raw = readFileSync(flags.file, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      const actions = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.actions) ? parsed.actions : null);
      if (!actions) {
        return {
          exitCode: CLI_EXIT_CODES.USAGE,
          stdout: '',
          stderr: `动作文件须为数组或 { actions: [...] } JSON\n${formatDoneLine('context-ops-apply', { ok: false, exit: CLI_EXIT_CODES.USAGE, outcome: CLI_OUTCOMES.USAGE })}`
        };
      }
      const res = applyBatchMemoryActions(actions, {
        ...common,
        ...(flags.workspace ? { workspaceRoot: flags.workspace } : {}),
        actor: 'kb_audit',
        dryRun: Boolean(flags['dry-run'])
      });
      const exitCode = res.failed > 0 ? CLI_EXIT_CODES.OK_WITH_WARNINGS : CLI_EXIT_CODES.OK;
      const outcome = res.failed > 0 ? CLI_OUTCOMES.WARNINGS : CLI_OUTCOMES.OK;
      if (asText) {
        const lines = [
          `【天工批量记忆处置（${res.dryRun ? '预览' : '已执行'}）】总计 ${res.total}｜成功 ${res.succeeded}｜失败 ${res.failed}`,
          ...res.results.map((r) => `- #${r.id} [${r.action}] ${r.ok ? '成功' : '失败'}：${r.message || r.title || r.code || ''}`)
        ];
        return {
          exitCode,
          stdout: `${auditDisplayText(lines.join('\n'), { singleLine: false })}\n${formatDoneLine('context-ops-apply', { ok: res.failed === 0, exit: exitCode, outcome, succeeded: res.succeeded, failed: res.failed })}`,
          stderr: ''
        };
      }
      return { exitCode, stdout: JSON.stringify(redactCredentialsDeep(res).value, null, 2), stderr: '' };
    }
  } catch (err) {
    const msg = String(err?.message || err || '未知错误');
    return {
      exitCode: CLI_EXIT_CODES.ERROR,
      stdout: '',
      stderr: `执行失败：${msg}\n${formatDoneLine('context-ops', { ok: false, exit: CLI_EXIT_CODES.ERROR, outcome: CLI_OUTCOMES.ERROR })}`
    };
  } finally {
    if (overrideHome) {
      if (prevTiangongHome === undefined) delete process.env.TIANGONG_HOME;
      else process.env.TIANGONG_HOME = prevTiangongHome;
    }
  }
  return { exitCode: CLI_EXIT_CODES.ERROR, stdout: '', stderr: '' };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const res = runContextOpsCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(`${res.stdout}\n`);
  if (res.stderr) process.stderr.write(`${res.stderr}\n`);
  process.exitCode = res.exitCode;
}
