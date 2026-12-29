/**
 * 天工（TianGong）知识资产体检、项目建档与手动增量同步统一 CLI（打包至 dist/context-ops-cli.mjs）
 *
 * 子命令：
 * - audit                ：全局 + 当前项目资产体检（6 桶记忆硬筛含外部导入、演进收件箱待审提案、个人/项目规则、docs 死链、CodeGraph 实况）
 * - init                 ：新/旧项目统一建档（默认预览；加 --apply 落盘地图、L2 文档源与本机私有水位线；支持 --local-only）
 * - sync                 ：按本机私有 Git 水位线算漂移与死链（可附 --refresh-auto 与 --advance-watermark）
 * - apply-memory-actions ：按用户批复的 JSON 动作清单批量直接落盘 verify / dismiss / restore / convert / archive / downgrade / update / forget / approve_proposal / reject_proposal（不产生收件箱提案）
 */

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { auditDisplayText } from '../core/audit-display.mjs';
import { exportActiveMemoriesByProject, formatUnifiedAssetAuditText, runUnifiedAssetAudit } from '../core/asset-audit.mjs';
import { CLI_EXIT_CODES, CLI_OUTCOMES, formatDoneLine } from '../core/cli-contract.mjs';
import { applyInboxProposalDecision, preflightInbox } from '../core/evolution-engine.mjs';
import {
  archiveMissingRepoSharedMemories,
  listInboxProposals,
  listProjectMemories,
  readWorkspaceMeta,
  rebuildMemoryIndex,
  upsertProjectMemory
} from '../core/evolution-store.mjs';
import { resolvePluginDataDir } from '../core/friction-log.mjs';
import { applyBatchMemoryActions } from '../core/memory-service.mjs';
import { redactCredentialsDeep } from '../core/privacy-redact.mjs';
import { formatProjectOpsText, runProjectInit, runProjectSync } from '../core/project-context-ops.mjs';
import { syncRepoSharedMemoriesSync } from '../core/repo-memory-sync.mjs';
import { loadSettings } from '../core/settings.mjs';
import { normalizeWorkspaceRoot, workspaceHash as computeWorkspaceHash } from '../core/workspace-key.mjs';

const SUBCOMMANDS = new Set(['audit', 'init', 'sync', 'apply-memory-actions']);
const PROPOSAL_BATCH_ACTIONS = new Set(['approve_proposal', 'reject_proposal']);
const VALUE_FLAGS = new Set([
  'workspace', 'scope', 'since-days', 'stale-days', 'zombie-days', 'host',
  'file', 'export-active', 'home', 'data-dir', 'app-data-dir', 'brain-dir', 'ag-config-root', 'claude-dir', 'codex-dir'
]);
const BOOL_FLAGS = new Set([
  'json', 'text', 'help', 'apply', 'local-only', 'link-agents',
  'refresh-auto', 'advance-watermark', 'dry-run', 'sync-shared'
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
    '  audit                资产体检与瘦身（--scope project|all|global；--export-active <dir> 按项目分片脱敏导出活跃记忆）',
    '  init                 新/旧项目统一建档（默认预览；--apply 落盘；--local-only 仅写私有目录；--link-agents 追加 AGENTS.md 引用）',
    '  sync                 按私有 Git 水位线算漂移与死链（--refresh-auto 刷自动区与 L2 缓存；--advance-watermark 推进水位线；--sync-shared 双向同步 .tiangong/memory.json）',
    '  apply-memory-actions 按 JSON 动作清单批量执行记忆处置与收件箱提案裁决（--file <actions.json>，支持 --dry-run 与 --sync-shared）',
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

const MEMORY_CREATE_KINDS = new Set(['memory_private', 'memory_shared', 'memory_stack', 'memory_global']);
const VALID_INBOX_TARGET_KINDS = new Set([
  'memory_private', 'memory_shared', 'memory_stack', 'memory_global', 'memory_update',
  'hygiene_rule', 'checklist_item', 'skill_draft', 'tier_change', 'rule_patch',
  'tiangong_calibration', 'stale_cleanup'
]);
const WORKSPACE_REQUIRED_KINDS = new Set(['memory_shared', 'hygiene_rule', 'checklist_item']);

function resolveEffectiveProposalTarget(proposal, item) {
  let effectiveKind = String(proposal?.targetKind || '').trim();
  const cleanTargetKind = typeof item?.targetKind === 'string' ? item.targetKind.trim() : '';
  const cleanMode = typeof item?.targetMode === 'string' ? item.targetMode.trim().toLowerCase() : '';
  const cleanStackTag = typeof item?.stackTag === 'string' ? item.stackTag.trim() : '';
  if (cleanTargetKind) {
    if (!VALID_INBOX_TARGET_KINDS.has(cleanTargetKind)) {
      return { ok: false, code: 'INVALID_TARGET_OVERRIDE', message: `无效的落地范围覆盖：${cleanTargetKind}` };
    }
    if (cleanTargetKind !== proposal.targetKind) {
      if (!MEMORY_CREATE_KINDS.has(proposal.targetKind) || !MEMORY_CREATE_KINDS.has(cleanTargetKind)) {
        return { ok: false, code: 'INVALID_TARGET_OVERRIDE', message: `提案类型 ${proposal.targetKind} 不支持切换为 ${cleanTargetKind}` };
      }
      effectiveKind = cleanTargetKind;
    }
  } else if (cleanMode === 'shared' && proposal.targetKind === 'memory_private') {
    effectiveKind = 'memory_shared';
  } else if (cleanMode === 'private' && proposal.targetKind === 'memory_shared') {
    effectiveKind = 'memory_private';
  }

  const fromReport = proposal.evidence?.source === 'evolve_report';
  const allowReportGlobalHint =
    proposal.evidence?.sourceKind === 'semantic' &&
    proposal.targetKind === 'memory_private' &&
    effectiveKind === 'memory_global' &&
    proposal.draftPayload?.scopeHint === 'global';
  if (fromReport && ((effectiveKind !== proposal.targetKind && !allowReportGlobalHint) || cleanStackTag)) {
    return { ok: false, code: 'SCOPE_MISMATCH', message: '提炼报告绑定了原项目和写入范围，请按原提案审批。' };
  }
  return { ok: true, effectiveKind };
}

function resolveProposalWorkspaceRoot(proposal, item, ctx, resolvedDataDir, effectiveKindInput = '') {
  const effectiveKind = String(effectiveKindInput || item?.targetKind || proposal?.targetKind || '').trim();
  const explicitRaw = typeof item?.workspaceRoot === 'string' ? item.workspaceRoot.trim() : '';
  const ctxWsRaw = typeof ctx?.workspaceRoot === 'string' ? ctx.workspaceRoot.trim() : '';

  // rule_patch 须严格保持原始目录，不可折叠 worktree 或改写大小写，交由 approveRulePatch 内 projectRoot() 做精确绑定校验
  if (proposal.targetKind === 'rule_patch') {
    if (explicitRaw) {
      if (!existsSync(explicitRaw)) {
        return { ok: false, code: 'INVALID_WORKSPACE', message: `指定工作区不存在或无法访问：${explicitRaw}` };
      }
      return { ok: true, workspaceRoot: explicitRaw };
    }
    if (!proposal.workspaceHash) return { ok: true, workspaceRoot: '' };
    if (ctxWsRaw && existsSync(ctxWsRaw)) return { ok: true, workspaceRoot: ctxWsRaw };
    try {
      const meta = readWorkspaceMeta(proposal.workspaceHash, { dataDir: resolvedDataDir });
      if (meta?.workspaceRoot && existsSync(meta.workspaceRoot)) {
        return { ok: true, workspaceRoot: meta.workspaceRoot };
      }
    } catch { /* ignore */ }
    return { ok: true, workspaceRoot: '' };
  }

  const isGlobalOverride =
    (!proposal.workspaceHash && ['memory_global', 'memory_stack', 'tiangong_calibration'].includes(proposal.targetKind)) ||
    (MEMORY_CREATE_KINDS.has(proposal.targetKind) && ['memory_global', 'memory_stack'].includes(effectiveKind));
  if (explicitRaw) {
    let normExplicit = '';
    try {
      normExplicit = normalizeWorkspaceRoot(explicitRaw, { collapseWorktree: true, requireExists: true });
    } catch {
      normExplicit = '';
    }
    if (!normExplicit) {
      return { ok: false, code: 'INVALID_WORKSPACE', message: `指定工作区不存在或无法访问：${explicitRaw}` };
    }
    if (proposal.workspaceHash && !isGlobalOverride) {
      const explicitHash = computeWorkspaceHash(normExplicit, { requireExists: false });
      if (explicitHash !== proposal.workspaceHash) {
        return {
          ok: false,
          code: 'WORKSPACE_MISMATCH',
          message: `提案 #${proposal.id} 归属其他工作区（${proposal.workspaceHash.slice(0, 8)}），不可错绑至 ${explicitRaw}`
        };
      }
    }
    return { ok: true, workspaceRoot: normExplicit };
  }

  if (!proposal.workspaceHash || isGlobalOverride) {
    return { ok: true, workspaceRoot: '' };
  }

  // 优先核对 CLI 传入的 --workspace 是否恰好匹配提案归属工作区，绝不跨项目错绑
  if (ctxWsRaw) {
    try {
      const normCtx = normalizeWorkspaceRoot(ctxWsRaw, { collapseWorktree: true, requireExists: true });
      if (normCtx && computeWorkspaceHash(normCtx, { requireExists: false }) === proposal.workspaceHash) {
        return { ok: true, workspaceRoot: normCtx };
      }
    } catch { /* ignore */ }
  }

  try {
    const meta = readWorkspaceMeta(proposal.workspaceHash, { dataDir: resolvedDataDir });
    if (meta?.workspaceRoot && existsSync(meta.workspaceRoot)) {
      return { ok: true, workspaceRoot: meta.workspaceRoot };
    }
  } catch { /* ignore */ }

  return { ok: true, workspaceRoot: '' };
}

function isHardTierMemoryUpdateProposal(proposal, resolvedDataDir) {
  if (proposal?.targetKind !== 'memory_update') return false;
  const mid = Math.trunc(Number(proposal.draftPayload?.memoryId));
  if (!Number.isInteger(mid) || mid <= 0) return false;
  const mem = listProjectMemories({ dataDir: resolvedDataDir, ids: [mid] })[0];
  if (!mem || (mem.tier !== 'T3' && mem.tier !== 'T4')) return false;
  const isForget = proposal.draftPayload?.action === 'forget';
  const patchKeys = Object.keys(proposal.draftPayload?.patch || {});
  const metadataOnly = !isForget && patchKeys.length > 0 && patchKeys.every((k) => k === 'pinned' || k === 'duplicateOf');
  return !metadataOnly;
}

function isFallbackProposalNeedsRewrite(proposal) {
  if (proposal?.evidence?.source !== 'correction_fallback') return false;
  const draft = proposal?.draftPayload || {};
  const how = String(draft.howToApply || '').trim();
  const guidance = String(draft.guidance || '').trim();
  return !how || how.includes('待补充') || guidance.startsWith('用户原话：');
}

function executeInboxProposalAction(item, ctx = {}) {
  const action = String(item?.action || '').trim().toLowerCase();
  const id = Math.trunc(Number(item?.proposalId ?? item?.id));
  const dryRun = Boolean(ctx.dryRun);
  const resolvedDataDir = resolvePluginDataDir({ dataDir: ctx.dataDir });
  const nowMs = Number(ctx.now || Date.now());

  if (!Number.isInteger(id) || id <= 0) {
    return { id: item?.proposalId ?? item?.id ?? null, entityType: 'proposal', action, ok: false, code: 'INVALID_ACTION', message: '无效的提案编号' };
  }

  const proposal = listInboxProposals({ dataDir: resolvedDataDir, proposalId: id })[0];
  if (!proposal) {
    return { id, proposalId: id, entityType: 'proposal', action, ok: false, code: 'NOT_FOUND', message: `未找到演进提案 #${id}` };
  }
  if (proposal.status !== 'pending') {
    return {
      id,
      proposalId: id,
      entityType: 'proposal',
      action,
      ok: false,
      code: 'PROPOSAL_CHANGED',
      title: proposal.title,
      currentStatus: proposal.status,
      message: `提案 #${id} 当前状态为 ${proposal.status}，已处理无需重复执行`
    };
  }

  if (action === 'reject_proposal') {
    if (dryRun) {
      return {
        id,
        proposalId: id,
        entityType: 'proposal',
        action,
        ok: true,
        dryRun: true,
        title: proposal.title,
        targetKind: proposal.targetKind,
        message: `预览：将驳回提案 #${id}（${proposal.title}）`
      };
    }
    const res = applyInboxProposalDecision({
      dataDir: resolvedDataDir,
      proposalId: id,
      decision: 'rejected',
      now: nowMs,
      skipIfLocked: true
    });
    if (!res?.ok) {
      return {
        id,
        proposalId: id,
        entityType: 'proposal',
        action,
        ok: false,
        code: String(res?.reason || 'REJECT_FAILED').toUpperCase(),
        title: proposal.title,
        message: res?.error || `驳回提案 #${id} 失败`
      };
    }
    const reasonText = typeof item?.reason === 'string' && item.reason.trim() ? `｜理由：${item.reason.trim()}` : '';
    return {
      id,
      proposalId: id,
      entityType: 'proposal',
      action,
      ok: true,
      decision: 'rejected',
      targetKind: res.targetKind || proposal.targetKind,
      title: proposal.title,
      message: `已驳回提案 #${id}（${proposal.title}）${reasonText}`
    };
  }

  // approve_proposal
  if (proposal.evidence?.source === 'engineering_experience') {
    return {
      id,
      proposalId: id,
      entityType: 'proposal',
      action,
      ok: false,
      ...(dryRun ? { dryRun: true } : {}),
      code: 'OBSOLETE_SOURCE',
      title: proposal.title,
      targetKind: proposal.targetKind,
      message: '旧版蓝图工程经验来源已随 v2.0.0 退役，请改用 reject_proposal 驳回该旧提案。'
    };
  }
  if ((proposal.targetKind === 'rule_patch' || proposal.targetKind === 'tier_change') && !String(item?.approvalHash || '').trim()) {
    return {
      id,
      proposalId: id,
      entityType: 'proposal',
      action,
      ok: false,
      ...(dryRun ? { dryRun: true } : {}),
      code: 'PANEL_APPROVAL_REQUIRED',
      title: proposal.title,
      targetKind: proposal.targetKind,
      message: `提案 #${id} 为 ${proposal.targetKind} 类型，须先在天工面板预览确认后批准；若需放弃请改用 reject_proposal`
    };
  }
  if (isHardTierMemoryUpdateProposal(proposal, resolvedDataDir)) {
    return {
      id,
      proposalId: id,
      entityType: 'proposal',
      action,
      ok: false,
      ...(dryRun ? { dryRun: true } : {}),
      code: 'CONFLICT',
      title: proposal.title,
      targetKind: proposal.targetKind,
      message: '提案指向硬档（T3/T4）记忆，须先在演进与记忆面板撤销或降级硬约束后再批准，或改用 reject_proposal 驳回'
    };
  }
  if (isFallbackProposalNeedsRewrite(proposal) && item?.allowFallbackDraft !== true) {
    return {
      id,
      proposalId: id,
      entityType: 'proposal',
      action,
      ok: false,
      ...(dryRun ? { dryRun: true } : {}),
      code: 'FALLBACK_NEEDS_REWRITE',
      title: proposal.title,
      targetKind: proposal.targetKind,
      message: `提案 #${id} 为未完善的兜底草稿（含待补充占位符），禁止原样直批污染记忆库；请先写精炼记忆后 reject_proposal，或直接 reject_proposal 忽略`
    };
  }

  const targetCheck = resolveEffectiveProposalTarget(proposal, item);
  if (!targetCheck.ok) {
    return {
      id,
      proposalId: id,
      entityType: 'proposal',
      action,
      ok: false,
      ...(dryRun ? { dryRun: true } : {}),
      code: targetCheck.code,
      title: proposal.title,
      targetKind: proposal.targetKind,
      message: targetCheck.message
    };
  }

  const wsResolved = resolveProposalWorkspaceRoot(proposal, item, ctx, resolvedDataDir, targetCheck.effectiveKind);
  if (!wsResolved.ok) {
    return {
      id,
      proposalId: id,
      entityType: 'proposal',
      action,
      ok: false,
      ...(dryRun ? { dryRun: true } : {}),
      code: wsResolved.code,
      title: proposal.title,
      message: wsResolved.message
    };
  }

  if (WORKSPACE_REQUIRED_KINDS.has(targetCheck.effectiveKind) && !wsResolved.workspaceRoot) {
    return {
      id,
      proposalId: id,
      entityType: 'proposal',
      action,
      ok: false,
      ...(dryRun ? { dryRun: true } : {}),
      code: 'MISSING_WORKSPACE_ROOT',
      title: proposal.title,
      targetKind: targetCheck.effectiveKind,
      message: `写入 ${targetCheck.effectiveKind} 需要有效的 workspaceRoot`
    };
  }

  if (dryRun) {
    const pf = preflightInbox([proposal], { dataDir: resolvedDataDir, now: nowMs }).get(id)
      || { state: 'unavailable', message: '暂时无法核验' };
    const ready = pf.state === 'ready' || pf.state === 'revalidated';
    return {
      id,
      proposalId: id,
      entityType: 'proposal',
      action,
      ok: ready,
      dryRun: true,
      ...(ready ? {} : { code: 'PREFLIGHT_FAILED' }),
      preflightState: pf.state,
      title: proposal.title,
      targetKind: targetCheck.effectiveKind,
      message: ready
        ? `预览：预检通过（${pf.state}），将采纳提案 #${id}（${proposal.title}）`
        : `预览未通过（${pf.state}）：${pf.message}`
    };
  }

  const res = applyInboxProposalDecision({
    dataDir: resolvedDataDir,
    appDataDir: ctx.appDataDir,
    pluginRoot: ctx.pluginRoot,
    settings: loadSettings({ dataDir: resolvedDataDir }),
    approvalHash: item?.approvalHash,
    confirmProject: item?.confirmProject === true,
    immediate: item?.immediate === true,
    proposalId: id,
    decision: 'approved',
    targetMode: typeof item?.targetMode === 'string' ? item.targetMode.trim() : '',
    targetKind: typeof item?.targetKind === 'string' ? item.targetKind.trim() : '',
    stackTag: typeof item?.stackTag === 'string' ? item.stackTag.trim() : '',
    workspaceRoot: wsResolved.workspaceRoot,
    now: nowMs,
    skipIfLocked: true
  });
  if (!res?.ok) {
    return {
      id,
      proposalId: id,
      entityType: 'proposal',
      action,
      ok: false,
      code: String(res?.reason || 'APPROVE_FAILED').toUpperCase(),
      title: proposal.title,
      message: res?.error || `采纳提案 #${id} 失败`
    };
  }
  const extraParts = [];
  if (res.memoryId) extraParts.push(`记忆 #${res.memoryId}`);
  if (res.skillName) extraParts.push(`技能 ${res.skillName}`);
  if (res.filePath) extraParts.push(res.filePath);
  return {
    id,
    proposalId: id,
    entityType: 'proposal',
    action,
    ok: true,
    decision: 'approved',
    targetKind: res.targetKind || proposal.targetKind,
    ...(res.memoryId ? { memoryId: res.memoryId } : {}),
    ...(res.revisionId ? { revisionId: res.revisionId } : {}),
    ...(res.filePath ? { filePath: res.filePath } : {}),
    ...(res.skillName ? { skillName: res.skillName } : {}),
    title: proposal.title,
    message: `已采纳提案 #${id}（${proposal.title}）${extraParts.length ? ` → ${extraParts.join('｜')}` : ''}`
  };
}

/**
 * 统一执行 /kb-audit 用户批复清单：按原顺序支持记忆 8 动作与收件箱提案 2 动作（approve_proposal / reject_proposal）
 */
export function applyContextOpsBatchActions(actions = [], ctx = {}) {
  const list = Array.isArray(actions) ? actions : [];
  const dryRun = Boolean(ctx.dryRun);
  const results = [];
  let succeeded = 0;
  let failed = 0;

  for (const item of list) {
    const action = String(item?.action || '').trim().toLowerCase();
    let res;
    if (PROPOSAL_BATCH_ACTIONS.has(action)) {
      res = executeInboxProposalAction(item, ctx);
    } else {
      const memBatch = applyBatchMemoryActions([item], ctx);
      res = memBatch.results[0] || { id: item?.id ?? null, action, ok: false, code: 'INTERNAL_ERROR', message: '批处理返回为空' };
    }
    if (res?.ok) succeeded += 1;
    else failed += 1;
    results.push(res);
  }

  return { ok: failed === 0, total: list.length, succeeded, failed, dryRun, results };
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
      const hasExportActive = Object.prototype.hasOwnProperty.call(flags, 'export-active');
      const exportActiveDir = hasExportActive ? String(flags['export-active'] ?? '').trim() : '';
      if (hasExportActive && !exportActiveDir) {
        return {
          exitCode: CLI_EXIT_CODES.USAGE,
          stdout: '',
          stderr: `参数 --export-active 不能为空白目录\n${formatDoneLine('context-ops-audit', { ok: false, exit: CLI_EXIT_CODES.USAGE, outcome: CLI_OUTCOMES.USAGE })}`
        };
      }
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
      let activeExport = null;
      if (hasExportActive) {
        activeExport = exportActiveMemoriesByProject({
          outDir: exportActiveDir,
          auditReport: report,
          dataDir: common.dataDir
        });
        report.activeExport = activeExport;
      }
      const exportFailed = Boolean(activeExport && !activeExport.ok);
      if (exportFailed) report.ok = false;
      const exitCode = exportFailed
        ? CLI_EXIT_CODES.ERROR
        : (report.status === 'needs_attention'
          ? CLI_EXIT_CODES.NEEDS_DECISION
          : (report.status === 'warn' ? CLI_EXIT_CODES.OK_WITH_WARNINGS : CLI_EXIT_CODES.OK));
      const outcome = exportFailed
        ? CLI_OUTCOMES.ERROR
        : (report.status === 'needs_attention'
          ? CLI_OUTCOMES.NEEDS_DECISION
          : (report.status === 'warn' ? CLI_OUTCOMES.WARNINGS : CLI_OUTCOMES.OK));
      if (asText) {
        const exportLine = activeExport?.ok
          ? `\n- 活跃记忆分片导出：${activeExport.totalActive} 条 / ${activeExport.projectCount} 个项目 -> ${activeExport.indexPath}`
          : (activeExport ? `\n- 活跃记忆分片导出失败：${activeExport.message || activeExport.code}` : '');
        const rendered = auditDisplayText(`${formatUnifiedAssetAuditText(report)}${exportLine}`, { singleLine: false });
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
        ...(flags['local-only'] !== undefined ? { localOnly: Boolean(flags['local-only']) } : {}),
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
      let sharedMemorySync = null;
      if (flags['sync-shared']) {
        sharedMemorySync = syncRepoSharedMemoriesSync(ws, {
          dataDir: common.dataDir,
          upsertMemory: upsertProjectMemory,
          archiveMissing: archiveMissingRepoSharedMemories,
          rebuildIndex: rebuildMemoryIndex,
          listMemories: listProjectMemories,
          skipIfLocked: false
        });
      }
      const res = runProjectSync(ws, {
        ...common,
        refreshAuto: Boolean(flags['refresh-auto']),
        advanceWatermark: Boolean(flags['advance-watermark']),
        ...(flags['local-only'] !== undefined ? { localOnly: Boolean(flags['local-only']) } : {})
      });
      if (sharedMemorySync) res.sharedMemorySync = sharedMemorySync;
      if (!res.ok) {
        return {
          exitCode: CLI_EXIT_CODES.ERROR,
          stdout: asText ? '' : JSON.stringify(redactCredentialsDeep(res).value, null, 2),
          stderr: asText ? `${res.message || res.code}\n${formatDoneLine('context-ops-sync', { ok: false, exit: CLI_EXIT_CODES.ERROR, outcome: CLI_OUTCOMES.ERROR })}` : ''
        };
      }
      const hasSharedErr = Boolean(sharedMemorySync && (!sharedMemorySync.ok || (sharedMemorySync.errors && sharedMemorySync.errors.length > 0)));
      if (hasSharedErr) res.ok = false;
      const exitCode = (sharedMemorySync && !sharedMemorySync.ok)
        ? CLI_EXIT_CODES.ERROR
        : ((res.drift?.needsSemanticUpdate || hasSharedErr) ? CLI_EXIT_CODES.OK_WITH_WARNINGS : CLI_EXIT_CODES.OK);
      const outcome = (sharedMemorySync && !sharedMemorySync.ok)
        ? CLI_OUTCOMES.ERROR
        : ((res.drift?.needsSemanticUpdate || hasSharedErr) ? CLI_OUTCOMES.WARNINGS : CLI_OUTCOMES.OK);
      if (asText) {
        const sharedLine = sharedMemorySync
          ? `\n- 仓库共享经验同步（.tiangong/memory.json）：更新 ${sharedMemorySync.upsertedCount} 条｜自动归档已移除 ${sharedMemorySync.removedCount} 条${sharedMemorySync.errors?.length ? `｜错误：${sharedMemorySync.errors.join('；')}` : ''}`
          : '';
        const rendered = auditDisplayText(`${formatProjectOpsText('sync', res)}${sharedLine}`, { singleLine: false });
        return {
          exitCode,
          stdout: `${rendered}\n${formatDoneLine('context-ops-sync', { ok: exitCode === CLI_EXIT_CODES.OK, exit: exitCode, outcome, commits: res.commitsSinceSync })}`,
          stderr: ''
        };
      }
      return { exitCode, stdout: JSON.stringify(redactCredentialsDeep(res).value, null, 2), stderr: '' };
    }

    if (subcommand === 'apply-memory-actions') {
      const wantSyncShared = Boolean(flags['sync-shared']);
      if (!flags.file && !wantSyncShared) {
        return {
          exitCode: CLI_EXIT_CODES.USAGE,
          stdout: '',
          stderr: `缺少动作文件 --file（或显式传入 --sync-shared）\n${formatDoneLine('context-ops-apply', { ok: false, exit: CLI_EXIT_CODES.USAGE, outcome: CLI_OUTCOMES.USAGE })}`
        };
      }
      let actions = [];
      if (flags.file) {
        if (!existsSync(flags.file)) {
          return {
            exitCode: CLI_EXIT_CODES.USAGE,
            stdout: '',
            stderr: `缺少或找不到动作文件 --file\n${formatDoneLine('context-ops-apply', { ok: false, exit: CLI_EXIT_CODES.USAGE, outcome: CLI_OUTCOMES.USAGE })}`
          };
        }
        const raw = readFileSync(flags.file, 'utf8').replace(/^\uFEFF/, '');
        const parsed = JSON.parse(raw);
        actions = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.actions) ? parsed.actions : null);
        if (!actions) {
          return {
            exitCode: CLI_EXIT_CODES.USAGE,
            stdout: '',
            stderr: `动作文件须为数组或 { actions: [...] } JSON\n${formatDoneLine('context-ops-apply', { ok: false, exit: CLI_EXIT_CODES.USAGE, outcome: CLI_OUTCOMES.USAGE })}`
          };
        }
      }
      const dryRun = Boolean(flags['dry-run']);
      const res = actions.length > 0
        ? applyContextOpsBatchActions(actions, {
            ...common,
            ...(flags.workspace ? { workspaceRoot: flags.workspace } : {}),
            actor: 'kb_audit',
            dryRun
          })
        : { ok: true, total: 0, succeeded: 0, failed: 0, dryRun, results: [] };
      let sharedMemorySync = null;
      if (wantSyncShared && !dryRun) {
        const ws = flags.workspace || process.cwd();
        sharedMemorySync = syncRepoSharedMemoriesSync(ws, {
          dataDir: common.dataDir,
          upsertMemory: upsertProjectMemory,
          archiveMissing: archiveMissingRepoSharedMemories,
          rebuildIndex: rebuildMemoryIndex,
          listMemories: listProjectMemories,
          skipIfLocked: false
        });
        res.sharedMemorySync = sharedMemorySync;
        if (!sharedMemorySync.ok || (sharedMemorySync.errors && sharedMemorySync.errors.length > 0)) {
          res.ok = false;
        }
      }
      const hasSharedErr = Boolean(sharedMemorySync && (!sharedMemorySync.ok || sharedMemorySync.errors?.length > 0));
      const exitCode = (res.failed > 0 || hasSharedErr) ? CLI_EXIT_CODES.OK_WITH_WARNINGS : CLI_EXIT_CODES.OK;
      const outcome = (res.failed > 0 || hasSharedErr) ? CLI_OUTCOMES.WARNINGS : CLI_OUTCOMES.OK;
      if (asText) {
        const lines = [
          `【天工批量资产处置（${res.dryRun ? '预览' : '已执行'}）】总计 ${res.total}｜成功 ${res.succeeded}｜失败 ${res.failed}`,
          ...res.results.map((r) => `- ${r.entityType === 'proposal' ? `提案 #${r.id}` : `#${r.id}`} [${r.action}] ${r.ok ? '成功' : '失败'}：${r.message || r.title || r.code || ''}`)
        ];
        if (sharedMemorySync) {
          lines.push(`- 仓库共享经验同步（.tiangong/memory.json）：更新 ${sharedMemorySync.upsertedCount} 条｜自动归档已移除 ${sharedMemorySync.removedCount} 条${sharedMemorySync.errors?.length ? `｜错误：${sharedMemorySync.errors.join('；')}` : ''}`);
        }
        return {
          exitCode,
          stdout: `${auditDisplayText(lines.join('\n'), { singleLine: false })}\n${formatDoneLine('context-ops-apply', { ok: res.failed === 0 && !hasSharedErr, exit: exitCode, outcome, succeeded: res.succeeded, failed: res.failed })}`,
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
