/**
 * DSH 控制台操作注册表：每个操作都是 `(runtime, args) => data` 的纯编排，
 * 业务逻辑复用 src/core 与 src/modules 的既有实现。
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { INBOX_STATUSES } from '../../core/evolution-contract.mjs';
import { applyInboxProposalDecision } from '../../core/evolution-engine.mjs';
import { listInboxProposals } from '../../core/evolution-store.mjs';
import { buildUsageOverview, collectSessionUsage, searchSessions, summarizeSessionUsage, traceSessionLineage } from './insights.mjs';
import { listRoles, resolveRole } from './roles.mjs';
import { groupRuleSections } from './content/rules-map.mjs';
import { readMaintenanceStatus, runMaintenanceOnce } from './memory-maintenance.mjs';
import { budgetOf, readBalance } from './balance.mjs';
import { collectFleetSnapshot } from './fleet.mjs';
import { collectContextTimeline, summarizeTimeline } from './context-timeline.mjs';
import { detectEngine, isNonModelingRequest, parseInspectOutput, parseLintOutput, planScultaCall } from './sculta.mjs';
import { analyzeCache } from './cache-diagnostics.mjs';
import { createCostTable, summarizeCost } from './usage-cost.mjs';
import { collectFileActivity } from './file-activity.mjs';
import { getEvolutionStatus, readEvolutionSummaryState, runEvolutionOnce } from './evolution.mjs';
import { completeSemanticRound, getSemanticStatus, runSemanticEvolution } from './evolution-semantic.mjs';
import {
  applyRulePatchNow,
  cancelRulePatch,
  getGuardOptions,
  listReviewEvidence,
  listRulePatches,
  reconsiderDecision,
  reviewMemoriesBatch,
  undoRulePatch
} from './evolution-review.mjs';
import { readChecklist, readPolicySnapshot } from './policy-console.mjs';
import { createDiagnosticBundle, serializeDiagnosticBundle } from './diagnostics.mjs';

const OPS = new Map();

/** 注册一个控制台操作；重复注册直接抛错，避免静默覆盖。 */
export function registerConsoleOp(name, handler, meta = {}) {
  const key = String(name || '').trim();
  if (!key) throw new Error('控制台操作必须有名字');
  if (typeof handler !== 'function') throw new Error(`控制台操作 ${key} 缺少 handler`);
  if (OPS.has(key)) throw new Error(`控制台操作重复注册：${key}`);
  OPS.set(key, { handler, ...meta });
  return () => OPS.delete(key);
}

export function getConsoleOp(name) {
  return OPS.get(String(name || '').trim());
}

export function listConsoleOps() {
  return [...OPS.keys()].sort();
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** 注册天工自带的基础操作（后续子系统可继续追加）。 */
export function registerBaseConsoleOps(runtime) {
  const disposers = [];
  disposers.push(registerConsoleOp('status', () => {
    const settings = runtime.settings();
    const describe = runtime.logger.describe();
    const status = runtime.status && typeof runtime.status.snapshot === 'function' ? runtime.status.snapshot() : { ready: [], failed: [] };
    return {
      host: describe,
      enabled: Boolean(settings && settings.enabled !== false),
      subsystems: status,
      counters: runtime.events && typeof runtime.events.summary === 'function' ? runtime.events.summary().counters : {}
    };
  }));

  disposers.push(registerConsoleOp('settings.get', () => runtime.settings()));

  disposers.push(registerConsoleOp('settings.set', (rt, args) => {
    const patch = args && typeof args.patch === 'object' && args.patch !== null ? args.patch : null;
    if (!patch) throw new Error('缺少 patch');
    return rt.updateSettings(patch);
  }));

  disposers.push(registerConsoleOp('log.recent', (rt, args) => {
    const limit = clampInt(args && args.limit, 80, 1, 400);
    const stamp = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    const file = join(rt.host.dataDir, 'logs', `dsh-host-${stamp}.jsonl`);
    try {
      const lines = readFileSync(file, 'utf8').trim().split('\n');
      return { file: `logs/dsh-host-${stamp}.jsonl`, lines: lines.slice(-limit) };
    } catch {
      return { file: `logs/dsh-host-${stamp}.jsonl`, lines: [] };
    }
  }));

  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 忽略卸载异常
      }
    }
  };
}

/**
 * 注册 Sculta 3D 操作（E08 的无引擎部分）：入口探测、调用计划、误触发判定与输出解析。
 * 真正跑引擎仍由会话里的命令行完成；这里只做只读判定与结构化，不代跑。
 */
export function registerScultaConsoleOps(runtime, ctx) {
  const disposers = [];
  disposers.push(registerConsoleOp('sculta.status', async (_rt, args) => {
    const engine = detectEngine({
      env: process.env,
      localPath: String((args && args.localPath) || ''),
      npxAvailable: (args && args.npxAvailable) === true
    });
    return {
      engine,
      subcommands: ['spec', 'eval', 'inspect', 'lint', 'export', 'render', 'preview', 'version', 'help'],
      note: engine.available
        ? '引擎入口可用；几何校验与导出由会话内命令行执行。'
        : '本机不可用：3D 建模、几何校验与四视图导出暂不支持，属外部引擎缺失而非宿主问题。'
    };
  }));
  disposers.push(registerConsoleOp('sculta.plan', (_rt, args) => planScultaCall({
    subcommand: (args && args.subcommand) || '',
    workspaceRoot: (args && args.workspaceRoot) || '',
    script: args && args.script,
    model: args && args.model,
    flags: args && args.flags,
    format: args && args.format,
    unit: args && args.unit,
    outputs: args && args.outputs,
    engine: args && args.engine
  })));
  disposers.push(registerConsoleOp('sculta.intent', (_rt, args) => {
    const text = String((args && args.text) || '');
    if (!text) throw new Error('缺少 text');
    return isNonModelingRequest(text);
  }));
  disposers.push(registerConsoleOp('sculta.parse', (_rt, args) => {
    const kind = String((args && args.kind) || 'lint');
    const stdout = String((args && args.stdout) || '');
    if (kind === 'inspect') return parseInspectOutput(stdout);
    return parseLintOutput(stdout);
  }));
  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 忽略卸载异常
      }
    }
  };
}

/** 注册编队与上下文操作：任务板快照（C06）与上下文时间线（C04）。 */
export function registerFleetContextConsoleOps(runtime, ctx) {
  const disposers = [];
  const hostCtx = () => ctx || runtime.ctx || null;
  disposers.push(registerConsoleOp('fleet.snapshot', async () => collectFleetSnapshot(hostCtx())));
  disposers.push(registerConsoleOp('context.timeline', async (_rt, args) => {
    const sessionId = String((args && args.sessionId) || '').trim();
    if (!sessionId) throw new Error('缺少 sessionId');
    const timeline = await collectContextTimeline(hostCtx(), {
      sessionId,
      limit: Number(args && args.limit) || undefined
    });
    return { ...timeline, summary: summarizeTimeline(timeline) };
  }));
  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 忽略卸载异常
      }
    }
  };
}

/** 注册记忆维护操作：手动运行一次与查看状态（H02）。 */
export function registerMaintenanceConsoleOps(runtime) {
  const disposers = [];
  disposers.push(registerConsoleOp('memory.maintenance.status', () => readMaintenanceStatus(runtime)));
  disposers.push(registerConsoleOp('memory.maintenance.run', (_rt, args) => {
    const now = Number(args && args.now);
    return runMaintenanceOnce(runtime, Number.isFinite(now) && now > 0 ? { now } : {});
  }));
  disposers.push(registerConsoleOp('balance.snapshot', async (rt, args, ctxArg) => {
    const ctx = ctxArg || runtime.ctx || null;
    const balance = await readBalance(ctx, {
      dataDir: runtime.host.dataDir,
      version: runtime.host.version,
      ttlMs: Number(args && args.fresh) ? 0 : undefined
    });
    return { balance, budget: budgetOf(runtime) };
  }));
  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 忽略卸载异常
      }
    }
  };
}

/**
 * 注册角色与规则映射操作：角色配表（D06）与 AG 常驻规则的 DSH 处置（E09）。
 * 模型选择取宿主默认模型服务，取不到就如实降级，不写死型号。
 */
export function registerRoleConsoleOps(ctx, runtime) {
  const disposers = [];
  const modelSelection = () => {
    try {
      const service = ctx && typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : undefined;
      if (service && typeof service.currentSelection === 'function') return service.currentSelection();
    } catch {
      // 宿主没有默认模型服务时按无可用模型处理
    }
    return null;
  };
  const presets = () => {
    try {
      const service = ctx && typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined;
      if (service && typeof service.list === 'function') {
        const value = service.list();
        if (Array.isArray(value)) return value.map((item) => String(item.id || item.name || '')).filter(Boolean);
      }
    } catch {
      // 读取失败不阻断角色展示
    }
    return [];
  };

  disposers.push(registerConsoleOp('roles.list', () => {
    const selection = modelSelection();
    return {
      roles: listRoles({ modelSelection: selection, presets: presets() }),
      modelSelection: selection || null,
      note: 'DSH 版角色不绑定固定型号：只有当前会话可用模型时全部角色仍可执行。'
    };
  }));

  disposers.push(registerConsoleOp('roles.resolve', (_rt, args) => {
    const role = String(args && args.role ? args.role : '').trim();
    if (!role) throw new Error('缺少 role');
    return resolveRole(role, { modelSelection: modelSelection(), presets: presets() });
  }));

  disposers.push(registerConsoleOp('rules.map', () => {
    const grouped = groupRuleSections();
    return {
      sections: grouped,
      note: 'excluded 两节为 AG 配额池与 Google Flow，已在验收表 3.2 记录依据。'
    };
  }));

  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 忽略卸载异常
      }
    }
  };
}

/** 带错误码的控制台错误：宿主接口会把 code 原样放进 `{ ok:false, code, message }`。 */
function consoleError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** 提案版本：编号、去重键、创建时间与状态的组合摘要；状态也参与，因此已被处理过的提案必然版本不符。 */
function proposalVersion(proposal) {
  const source = [proposal.id, proposal.dedupeKey || '', proposal.createdMs || 0, proposal.status || ''].join('|');
  return createHash('sha256').update(source, 'utf8').digest('hex').slice(0, 16);
}

function decisionTarget(raw) {
  const text = String(raw || '').trim().toLowerCase();
  if (text === 'approve' || text === 'approved') return 'approved';
  if (text === 'reject' || text === 'rejected') return 'rejected';
  return '';
}

/**
 * 注册主动演进控制台操作（H04、H06）。
 *
 * - `evolution.status`：只读汇总最近一次运行、收件箱、自动开关与暂停原因（余额不可知时写明原因）。
 * - `evolution.run`：手动触发一次提炼，`args.dryRun` 为真时只采集与扫描，不写库。
 * - `evolution.inbox`：按状态列收件箱，`args.status` 取 pending / approved / rejected。
 * - `evolution.decide`：审批或驳回单条提案，校验提案存在与版本；冲突时保留原件并返回冲突码。
 */
export function registerEvolutionConsoleOps(ctx, runtime) {
  const disposers = [];
  // 让 runEvolutionOnce / getEvolutionStatus 能从 runtime 找到当前上下文（排程与手动入口共用）。
  if (!runtime.evolution || typeof runtime.evolution !== 'object') runtime.evolution = {};
  runtime.evolution.ctx = ctx;

  const dataDir = () => {
    const dir = runtime.host && runtime.host.dataDir;
    if (typeof dir !== 'string' || !dir.trim()) throw consoleError('HOST_DATA_UNAVAILABLE', '宿主数据目录不可用');
    return dir;
  };

  const settingsOf = () => {
    try {
      return runtime.settings();
    } catch {
      return null;
    }
  };

  disposers.push(registerConsoleOp('evolution.status', (_rt, args) => {
    const lows = args && typeof args === 'object' && args.lows && typeof args.lows === 'object' ? args.lows : null;
    return getEvolutionStatus(runtime, lows);
  }));

  disposers.push(registerConsoleOp('evolution.run', async (_rt, args) => {
    const options = { trigger: 'manual', ctx };
    if (args && typeof args === 'object') {
      if (args.dryRun === true) options.dryRun = true;
      if (typeof args.workspaceRoot === 'string' && args.workspaceRoot.trim()) options.workspaceRoot = args.workspaceRoot.trim();
      if (args.lows && typeof args.lows === 'object') options.lows = args.lows;
    }
    const outcome = await runEvolutionOnce(runtime, options);
    runtime.logger.log('evolution/manual-run', {
      ran: outcome.ran,
      reason: outcome.reason,
      proposals: outcome.proposals.length,
      dryRun: outcome.dryRun === true
    });
    return outcome;
  }));

  disposers.push(registerConsoleOp('evolution.inbox', (_rt, args) => {
    const status = args && typeof args.status === 'string' && args.status.trim() ? args.status.trim() : 'pending';
    if (!INBOX_STATUSES.includes(status)) {
      throw consoleError('INVALID_ARGUMENT', `不支持的状态：${status}`);
    }
    const limit = clampInt(args && args.limit, 20, 1, 200);
    const dir = dataDir();
    const summaryState = readEvolutionSummaryState(dir);
    if (!summaryState.ok) {
      // 读取失败不能伪装成空收件箱或全 0：直接报读取失败，客户端显示不可知与原因。
      throw consoleError('EVOLUTION_SUMMARY_UNREADABLE', `收件箱计数不可知：${summaryState.error}`);
    }
    const items = listInboxProposals({ dataDir: dir, status, limit });
    return {
      status,
      limit,
      items: items.map((item) => ({
        id: item.id,
        targetKind: item.targetKind,
        title: item.title,
        workspaceHash: item.workspaceHash,
        status: item.status,
        createdMs: item.createdMs,
        decidedMs: item.decidedMs,
        version: proposalVersion(item)
      })),
      counts: summaryState.summary.inboxByStatus
    };
  }));

  disposers.push(registerConsoleOp('evolution.decide', (_rt, args) => {
    const id = Math.trunc(Number(args && args.id));
    if (!Number.isSafeInteger(id) || id <= 0) throw consoleError('INVALID_ARGUMENT', '缺少有效的提案编号 id');
    const target = decisionTarget(args && args.decision);
    if (!target) throw consoleError('INVALID_ARGUMENT', 'decision 只能是 approve 或 reject');
    const dir = dataDir();
    const [proposal] = listInboxProposals({ dataDir: dir, proposalId: id });
    if (!proposal) throw consoleError('PROPOSAL_NOT_FOUND', `未找到提案 #${id}`);

    const expected = String((args && (args.version || args.expectedVersion)) || '').trim();
    const version = proposalVersion(proposal);
    if (expected && expected !== version) {
      // 版本不符时不写库，原件与状态保持不变。
      throw consoleError('VERSION_CONFLICT', '提案已变化，请刷新收件箱后重新审批');
    }
    if (proposal.status !== 'pending') {
      if (proposal.status === target) {
        return { ok: true, alreadyDecided: true, proposalId: id, status: proposal.status, version };
      }
      throw consoleError('PROPOSAL_CHANGED', `提案已处理为 ${proposal.status}，原件保持不变`);
    }

    const reason = String((args && args.reason) || '').trim();
    const outcome = applyInboxProposalDecision({
      dataDir: dir,
      appDataDir: '',
      proposalId: id,
      decision: target,
      workspaceRoot: String((args && args.workspaceRoot) || '').trim(),
      settings: settingsOf(),
      now: Date.now(),
      skipIfLocked: true
    });
    if (!outcome || outcome.ok !== true) {
      const failure = String(outcome?.reason || 'decide_failed');
      const code = failure === 'proposal_changed' ? 'PROPOSAL_CHANGED'
        : failure === 'proposal_not_found' ? 'PROPOSAL_NOT_FOUND'
          : failure === 'scope_mismatch' ? 'SCOPE_MISMATCH'
            : 'DECIDE_FAILED';
      throw consoleError(code, String(outcome?.error || `审批未完成（${failure}）`));
    }
    const [after] = listInboxProposals({ dataDir: dir, proposalId: id });
    runtime.logger.log('evolution/decide', {
      proposalId: id,
      decision: target,
      targetKind: outcome.targetKind || proposal.targetKind,
      reasonChars: reason.length
    });
    return {
      ok: true,
      proposalId: id,
      decision: target,
      targetKind: outcome.targetKind || proposal.targetKind,
      status: after ? after.status : target,
      version: after ? proposalVersion(after) : '',
      memoryId: Number.isSafeInteger(Number(outcome.memoryId)) ? Number(outcome.memoryId) : 0,
      reason
    };
  }));

  return () => {
    if (runtime.evolution && runtime.evolution.ctx === ctx) delete runtime.evolution.ctx;
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 忽略卸载异常
      }
    }
  };
}

/**
 * 注册语义提炼控制台操作（H05）。
 *
 * - `evolution.semantic.status`：是否有进行中的回合、最近一次回合结果、引擎是否已注入。
 * - `evolution.semantic.start`：手动创建一轮（`args.dryRun` 只创建不执行；`args.workspaceRoot` 覆盖工作区），
 *   返回编号与提示词。引擎由宿主预置的 `runtime.evolution.runAgent` 提供，未注入时只返回提示词。
 * - `evolution.semantic.complete`：按 `args.runId` 回收本轮报告（`args.report` 为模型回报，可带会话编号），
 *   结果不明时只报告原因与恢复入口，不会再起一轮。
 */
export function registerSemanticConsoleOps(runtime) {
  const disposers = [];

  disposers.push(registerConsoleOp('evolution.semantic.status', (_rt, args) => {
    const options = args && typeof args === 'object' ? args : {};
    return getSemanticStatus(runtime, { now: options.now, runAgent: options.runAgent });
  }));

  disposers.push(registerConsoleOp('evolution.semantic.start', async (_rt, args) => {
    const source = args && typeof args === 'object' ? args : {};
    // 该标记只由编排器向下传递；调用方显式带上它意味着「我是被提炼回合再次触发的」，直接拒绝。
    if (source.skipSelfEvolve === true) {
      throw consoleError('SELF_EVOLVE_BLOCKED', '提炼回合内不能再触发新的语义提炼回合');
    }
    const options = {};
    if (source.dryRun === true) options.dryRun = true;
    if (typeof source.workspaceRoot === 'string' && source.workspaceRoot.trim()) {
      options.workspaceRoot = source.workspaceRoot.trim();
    }
    if (source.sinceDays !== undefined) options.sinceDays = source.sinceDays;
    if (source.timeoutMs !== undefined) options.timeoutMs = source.timeoutMs;
    const outcome = await runSemanticEvolution(runtime, options);
    runtime.logger.log('evolution/semantic-start', {
      stage: outcome.stage,
      runId: outcome.runId,
      reason: outcome.reason,
      engine: outcome.engine,
      dryRun: source.dryRun === true
    });
    return outcome;
  }));

  disposers.push(registerConsoleOp('evolution.semantic.complete', async (_rt, args) => {
    const source = args && typeof args === 'object' ? args : {};
    const runId = Math.trunc(Number(source.runId));
    if (!Number.isSafeInteger(runId) || runId <= 0) {
      throw consoleError('INVALID_ARGUMENT', '缺少有效的回合编号 runId');
    }
    const report = source.report && typeof source.report === 'object' && !Array.isArray(source.report)
      ? source.report
      : {};
    const conversationId = String(source.conversationId || report.conversationId || report.sessionId || '').trim();
    const outcome = await completeSemanticRound(runtime, {
      runId,
      result: { ...report, ...(conversationId ? { conversationId } : {}) }
    });
    runtime.logger.log('evolution/semantic-complete', {
      runId,
      ok: outcome.ok,
      replayed: outcome.replayed === true,
      reason: outcome.reason,
      accepted: outcome.accepted
    });
    return outcome;
  }));

  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 忽略卸载异常
      }
    }
  };
}

/**
 * 注册复审与硬约束控制台操作（H06 复审看板 / H03 命令守卫与常驻规则）。
 *
 * - `evolution.reviewMemories`：带 `decision` 时是整组复审（审批/驳回/合并/改判），
 *   不带 `decision` 时返回只读复审证据。整组版本或合并目标不符时以数据返回 `{ ok:false, code:'stale' }`，
 *   面板据此逐条展示冲突原因，原件保持不变。
 * - `evolution.listRulePatches`：列出已批准的规则补丁（状态、差异、审批哈希）。
 * - `evolution.applyRulePatchNow`：立即执行排队补丁，必须带 `approvalHash`，哈希不符直接拒绝。
 * - `evolution.undoRulePatch`：撤销已落地补丁，原件被手改时保留原件并返回 UNDO_CONFLICT。
 * - `evolution.cancelRulePatch`：取消排队补丁，不改动规则文件。
 * - `evolution.getGuardOptions`：按记忆取守卫选项、校准与近七天匹配预览。
 * - `evolution.reconsider`：核对剔除项是否可改判；DSH 本批没有 reconsider 回合创建能力，如实返回暂不可用。
 */
export function registerReviewConsoleOps(runtime) {
  const disposers = [];

  const plainArgs = (args) => (args && typeof args === 'object' && !Array.isArray(args) ? args : {});
  const unwrap = (result) => {
    if (result && result.ok === true) return result;
    throw consoleError(
      String((result && result.code) || 'CONSOLE_ERROR'),
      String((result && (result.reason || result.error)) || '操作未完成')
    );
  };

  disposers.push(registerConsoleOp('evolution.reviewMemories', (_rt, args) => {
    const source = plainArgs(args);
    const decision = typeof source.decision === 'string' ? source.decision.trim() : '';
    if (!decision) return listReviewEvidence(runtime, source);
    const outcome = reviewMemoriesBatch(runtime, source);
    if (outcome.ok !== true && (outcome.code === 'INVALID_ARGUMENT' || outcome.code === 'DUPLICATE_ID')) {
      throw consoleError(outcome.code, String(outcome.reason || ''));
    }
    // stale / apply_failed / reconsider_unavailable 都是可以逐条展示的结果，不折叠成异常。
    return outcome;
  }));

  disposers.push(registerConsoleOp('evolution.listRulePatches', (_rt, args) =>
    unwrap(listRulePatches(runtime, plainArgs(args)))));

  disposers.push(registerConsoleOp('evolution.applyRulePatchNow', (_rt, args) =>
    unwrap(applyRulePatchNow(runtime, plainArgs(args)))));

  disposers.push(registerConsoleOp('evolution.undoRulePatch', (_rt, args) =>
    unwrap(undoRulePatch(runtime, plainArgs(args)))));

  disposers.push(registerConsoleOp('evolution.cancelRulePatch', (_rt, args) =>
    unwrap(cancelRulePatch(runtime, plainArgs(args)))));

  disposers.push(registerConsoleOp('evolution.getGuardOptions', async (_rt, args) =>
    unwrap(await getGuardOptions(runtime, plainArgs(args)))));

  disposers.push(registerConsoleOp('evolution.reconsider', (_rt, args) => {
    const outcome = reconsiderDecision(runtime, plainArgs(args));
    if (outcome.ok !== true && outcome.code === 'INVALID_ARGUMENT') {
      throw consoleError('INVALID_ARGUMENT', String(outcome.reason || ''));
    }
    return outcome;
  }));

  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 忽略卸载异常
      }
    }
  };
}

const OVERVIEW_TTL_MS = 15000;
const PRICING_SNAPSHOT_FILE = 'pricing-snapshot.json';

/**
 * 注册洞察类操作：用量总览、单会话统计、全文检索、编队层级。
 * 采集有 TTL 缓存与上界，避免面板反复打开时重复扫描全部会话。
 */
export function registerInsightConsoleOps(ctx, runtime) {
  const disposers = [];
  const cache = { at: 0, value: null, collecting: null };

  async function overview(refresh) {
    const now = Date.now();
    if (!refresh && cache.value && now - cache.at < OVERVIEW_TTL_MS) return cache.value;
    if (cache.collecting) return cache.collecting;
    cache.collecting = (async () => {
      const collected = await collectSessionUsage(ctx, { limit: 200 });
      const value = {
        supported: collected.supported,
        reason: collected.reason,
        sessions: collected.records.length,
        overview: buildUsageOverview(collected.records, { now, days: 14 }),
        collectedAt: Date.now()
      };
      cache.value = value;
      cache.at = Date.now();
      return value;
    })();
    try {
      return await cache.collecting;
    } finally {
      cache.collecting = null;
    }
  }

  disposers.push(registerConsoleOp('insights.overview', (_rt, args) => overview(Boolean(args && args.refresh))));

  disposers.push(registerConsoleOp('insights.session', async (_rt, args) => {
    const sessionId = String(args && args.sessionId ? args.sessionId : '').trim();
    if (!sessionId) throw new Error('缺少 sessionId');
    const collected = await collectSessionUsage(ctx, { limit: 200 });
    const record = collected.records.find((item) => item.sessionId === sessionId);
    if (!record) return { found: false, reason: collected.reason || '会话不在最近的采集范围内' };
    return { found: true, summary: summarizeSessionUsage(record) };
  }));

  disposers.push(registerConsoleOp('insights.lineage', async (_rt, args) => {
    const sessionId = String(args && args.sessionId ? args.sessionId : '').trim();
    if (!sessionId) throw new Error('缺少 sessionId');
    return traceSessionLineage(ctx, sessionId);
  }));

  disposers.push(registerConsoleOp('insights.search', async (_rt, args) => {
    const query = String(args && args.query ? args.query : '').trim();
    if (!query) return { supported: true, items: [], nextCursor: null, reason: '' };
    return searchSessions(ctx, { query, limit: args && args.limit, cursor: args && args.cursor });
  }));

  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 忽略卸载异常
      }
    }
  };
}

/**
 * 读取本地价格快照（`${dataDir}/pricing-snapshot.json`）。
 * 缺失、不可读、不是合法 JSON 或缺 entries 数组时都返回 available:false，由调用方给出原因，绝不抛错。
 */
function readPricingSnapshot(runtime) {
  const dataDir = runtime && runtime.host && runtime.host.dataDir ? String(runtime.host.dataDir) : '';
  const unavailable = (reason) => ({ available: false, entries: [], currency: '', updatedAt: '', reason });
  if (!dataDir) return unavailable('宿主数据目录不可用');
  let text = '';
  try {
    text = readFileSync(join(dataDir, PRICING_SNAPSHOT_FILE), 'utf8');
  } catch (error) {
    const code = error && error.code ? String(error.code) : '';
    return unavailable(code === 'ENOENT' ? `没有价格快照 ${PRICING_SNAPSHOT_FILE}` : '价格快照不可读');
  }
  let parsed = null;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return unavailable('价格快照不是合法 JSON');
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
    return unavailable('价格快照缺少 entries 数组');
  }
  return {
    available: true,
    entries: parsed.entries,
    currency: typeof parsed.currency === 'string' ? parsed.currency : '',
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    reason: ''
  };
}

/**
 * 注册费用与缓存诊断操作。
 *
 * - `insights.cost`：复用同一处注册的 `insights.overview` 总览（不重复扫描会话），叠加按模型费用、
 *   未定价模型与币种列表；价格快照缺失时 priced:false 并给出原因，不按 0 计价。
 * - `insights.cache`：只给缓存命中率事实与突降候选推断，事实与推断分开输出。
 */
export function registerCostConsoleOps(runtime) {
  const disposers = [];

  async function readOverview(args) {
    const overviewOp = getConsoleOp('insights.overview');
    if (!overviewOp) {
      return { supported: false, reason: '洞察总览操作未注册（insights.overview）', overview: null, collectedAt: 0 };
    }
    const result = await overviewOp.handler(runtime, { refresh: Boolean(args && args.refresh) });
    return {
      supported: Boolean(result && result.supported),
      reason: result && result.reason ? String(result.reason) : '',
      overview: result && result.overview ? result.overview : null,
      collectedAt: result && result.collectedAt ? Number(result.collectedAt) : 0
    };
  }

  disposers.push(registerConsoleOp('insights.cost', async (_rt, args) => {
    const collected = await readOverview(args);
    const snapshot = readPricingSnapshot(runtime);
    const table = snapshot.available
      ? createCostTable(snapshot.entries, { currency: snapshot.currency, updatedAt: snapshot.updatedAt })
      : Object.assign(createCostTable([], {}), { missing: 'no-pricing-snapshot' });
    const cost = summarizeCost(collected.overview, table);
    const reason = !collected.supported
      ? collected.reason
      : snapshot.reason || cost.reason || '';
    return {
      supported: collected.supported,
      priced: Boolean(cost.priced),
      reason,
      range: collected.overview && collected.overview.range ? collected.overview.range : null,
      collectedAt: collected.collectedAt,
      pricing: {
        available: snapshot.available,
        file: PRICING_SNAPSHOT_FILE,
        updatedAt: snapshot.updatedAt,
        currency: snapshot.currency,
        entries: table.entries.length,
        ...(snapshot.reason ? { reason: snapshot.reason } : {})
      },
      overview: collected.overview,
      cost,
      unpricedModels: cost.unpricedModels,
      currencies: cost.currencies
    };
  }));

  disposers.push(registerConsoleOp('insights.cache', async (_rt, args) => {
    const collected = await readOverview(args);
    return {
      supported: collected.supported,
      reason: collected.reason,
      range: collected.overview && collected.overview.range ? collected.overview.range : null,
      collectedAt: collected.collectedAt,
      cache: analyzeCache(collected.overview)
    };
  }));

  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 忽略卸载异常
      }
    }
  };
}

/** 注册开发服务器控制台操作：列表、启动、停止、日志与最近事件。 */
export function registerDevServerConsoleOps(runtime) {
  const disposers = [];
  const service = () => {
    if (!runtime.devServers) throw new Error('开发服务器子系统未装配');
    return runtime.devServers;
  };

  function requireWorkspace(args) {
    const workspaceRoot = String(args && args.workspaceRoot ? args.workspaceRoot : '').trim();
    if (!workspaceRoot) throw new Error('缺少 workspaceRoot');
    return workspaceRoot;
  }

  disposers.push(registerConsoleOp('devservers.list', async (_rt, args) => {
    const workspaceRoot = requireWorkspace(args);
    return service().client.request('/servers/list', {
      body: { workspaceRoot, includeDetected: Boolean(args && args.includeDetected) }
    });
  }));

  disposers.push(registerConsoleOp('devservers.start', async (_rt, args) => {
    const workspaceRoot = requireWorkspace(args);
    const name = String(args && args.name ? args.name : '').trim();
    const group = String(args && args.group ? args.group : '').trim();
    return service().client.request('/servers/start', {
      body: { workspaceRoot, ...(name ? { name } : {}), ...(group ? { group } : {}), restart: Boolean(args && args.restart) }
    });
  }));

  disposers.push(registerConsoleOp('devservers.stop', async (_rt, args) => {
    const workspaceRoot = requireWorkspace(args);
    const name = String(args && args.name ? args.name : '').trim();
    const group = String(args && args.group ? args.group : '').trim();
    return service().client.request('/servers/stop', {
      body: { workspaceRoot, ...(args && args.all === true ? { all: true } : {}), ...(name ? { name } : {}), ...(group ? { group } : {}) }
    });
  }));

  disposers.push(registerConsoleOp('devservers.logs', async (_rt, args) => {
    const workspaceRoot = requireWorkspace(args);
    const name = String(args && args.name ? args.name : '').trim();
    if (!name) throw new Error('缺少 name');
    return service().client.request('/servers/logs', {
      body: { workspaceRoot, name, sinceSeq: args && args.sinceSeq, tail: args && args.tail, stream: args && args.stream, grep: args && args.grep }
    });
  }));

  disposers.push(registerConsoleOp('devservers.events', () => ({
    recent: runtime.devServers ? runtime.devServers.recentEvents() : [],
    running: runtime.devServers ? runtime.devServers.hasRunning() : false
  })));

  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 忽略卸载异常
      }
    }
  };
}

/**
 * 注册项目策略与脱敏诊断导出操作（B10 / G04）。
 *
 * - `policy.snapshot`：四层策略来源、每层值与覆盖关系、最终生效值；只读，不写事件、不改配置。
 * - `policy.checklist`：项目自检清单摘要；路径覆盖规则交给共享 `resolveReviewChecklistPath`。
 * - `diagnostics.bundle`：已脱敏诊断包；`args.format` 取 `json`（默认）或 `text`，
 *   `args.includeLogTail` 关闭或按行数收紧（缺省 50 行，上限 200 行）。
 */
export function registerPolicyConsoleOps(runtime) {
  const disposers = [];
  const plainArgs = (args) => (args && typeof args === 'object' && !Array.isArray(args) ? args : {});

  disposers.push(registerConsoleOp('policy.snapshot', (_rt, args) => {
    const source = plainArgs(args);
    return readPolicySnapshot(runtime, { workspaceRoot: source.workspaceRoot });
  }));

  disposers.push(registerConsoleOp('policy.checklist', (_rt, args) => {
    const source = plainArgs(args);
    return readChecklist(runtime, { workspaceRoot: source.workspaceRoot });
  }));

  disposers.push(registerConsoleOp('diagnostics.bundle', (_rt, args) => {
    const source = plainArgs(args);
    const format = typeof source.format === 'string' && source.format.trim() ? source.format.trim().toLowerCase() : 'json';
    if (format !== 'json' && format !== 'text') {
      throw consoleError('INVALID_ARGUMENT', `不支持 format：${format}（只能是 json 或 text）`);
    }
    const bundle = createDiagnosticBundle(runtime, {
      workspaceRoot: source.workspaceRoot,
      includeLogTail: source.includeLogTail
    });
    const content = serializeDiagnosticBundle(bundle, { format });
    const bytes = Buffer.byteLength(content, 'utf8');
    runtime.logger.log('diagnostics/bundle', {
      format,
      bytes,
      selfCheck: Boolean(bundle && bundle.selfCheck && bundle.selfCheck.ok === true),
      logLines: bundle && bundle.logs && Array.isArray(bundle.logs.lines) ? bundle.logs.lines.length : 0
    });
    return {
      supported: true,
      format,
      generatedAt: bundle.generatedAt,
      content,
      bytes,
      selfCheck: bundle.selfCheck || null,
      bundle
    };
  }));

  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 忽略卸载异常
      }
    }
  };
}

/**
 * 注册文件与命令活动操作（C05 只读部分）。
 *
 * - `files.activity`：`args = { sessionId, order?, groupBy?, limit? }`；
 *   `order` 取 time / path / status，`groupBy` 取 none / path / tool，`limit` 夹到 1..500。
 * - 数据只来自会话事件（`tool/call` 与 `tool/result`），不读文件内容；越界路径照常列出并标 `outsideWorkspace`。
 * - 宿主上下文由子系统装配时传入（与其他控制台操作一致）：本函数签名保持 `runtime` 在前，
 *   取不到 `sessionQuery` 时返回 `supported:false`，不伪造空结果。
 */
export function registerFileConsoleOps(runtime, ctx) {
  const disposers = [];

  disposers.push(registerConsoleOp('files.activity', async (_rt, args) => {
    const source = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const sessionId = String(source.sessionId || '').trim();
    if (!sessionId) throw consoleError('INVALID_ARGUMENT', '缺少 sessionId');
    const order = source.order === undefined || source.order === null ? 'time' : String(source.order).trim();
    if (order !== 'time' && order !== 'path' && order !== 'status') {
      throw consoleError('INVALID_ARGUMENT', `不支持 order：${order}（只能是 time、path、status）`);
    }
    const groupBy = source.groupBy === undefined || source.groupBy === null ? 'none' : String(source.groupBy).trim();
    if (groupBy !== 'none' && groupBy !== 'path' && groupBy !== 'tool') {
      throw consoleError('INVALID_ARGUMENT', `不支持 groupBy：${groupBy}（只能是 none、path、tool）`);
    }
    const limit = clampInt(source.limit, 200, 1, 500);
    if (!ctx || typeof ctx.get !== 'function') {
      return {
        supported: false,
        found: false,
        sessionId,
        reason: '控制台没有拿到宿主上下文，无法读取会话事件'
      };
    }
    return collectFileActivity(ctx, {
      sessionId,
      order,
      groupBy,
      limit,
      workspaceRoot: typeof runtime?.workspaceRoot === 'function' ? runtime.workspaceRoot() : ''
    });
  }));

  return () => {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      try {
        disposers[i]();
      } catch {
        // 忽略卸载异常
      }
    }
  };
}
