/**
 * Quota Guard - 工程蓝图单活租约守卫与开局读取提示
 *
 * 极简租约原则（彻底取代旧接棒两阶段票据与迟到写入回溯）：
 * 1. 仅认蓝图文件中的 activeConversationId 与 cycle.state 为唯一真相源；
 * 2. 当蓝图处于 awaiting_fresh_session 等待 Sidecar 停旧启新时，禁止旧会话继续派工或改码；
 * 3. 当蓝图已由新租约会话接管时，若原淘汰会话被事后误唤醒，拦截其派工与工程修改，严防双主并发。
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { getBlueprintBinding, readBlueprint, resolveBlueprintPath } from '../../core/blueprint.mjs';
import { getStateKey, markStateKey } from '../../core/state.mjs';
import { readInvocationTranscriptTail } from './live-verification-guard.mjs';

const hash = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 24);

const READONLY_TOOLS = new Set([
  'read_file',
  'grep_search',
  'list_dir',
  'find_by_name',
  'read_board',
  'view_file',
  'search_files',
  'update_focus',
  'update_steps'
]);

/**
 * 解析当前顶层会话持有的活跃工程蓝图（仅匹配当前 activeConversationId 且同工作区）
 */
export function currentEngineering(payload, ctx) {
  const id = payload?.conversationId;
  if (!id || payload?.parentConversationId || (payload?.rootConversationId && payload.rootConversationId !== id)) {
    return null;
  }
  const binding = getBlueprintBinding(id, ctx);
  const root = binding?.workspaceRoot || payload.workspacePaths?.[0] || payload.workspaceRoot || payload.cwd;
  if (!root) return null;
  const bpPath = resolveBlueprintPath(id, { ...ctx, workspaceRoot: root });
  const bp = bpPath && existsSync(bpPath) ? readBlueprint(bpPath) : null;
  if (!bp || bp.kind !== 'engineering' || bp.activeConversationId !== id || relative(resolve(root), resolve(bp.workspaceRoot))) {
    return null;
  }
  return bp;
}

/**
 * 极简蓝图单活租约守卫：
 * - 蓝图已退场等待 Sidecar 拉起新会话（awaiting_fresh_session）时，禁止继续派工或修改业务代码；
 * - 若当前会话是已淘汰的旧主调度（previousRoots 中或与运行中的 activeConversationId 不符），禁止继续派工/委派。
 */
export function evaluateBlueprintLeaseGuard(payload, ctx, tool, args = {}) {
  const id = String(payload?.conversationId || '').trim();
  if (!id || payload?.parentConversationId || (payload?.rootConversationId && payload.rootConversationId !== id)) {
    return null;
  }
  if (READONLY_TOOLS.has(tool)) return null;
  if (tool === 'swarm' && ['list', 'status', 'inspect'].includes(args?.action)) return null;
  const cmdStr = tool === 'run_command' ? String(args?.CommandLine ?? args?.command ?? '').trim() : '';
  const isCleanSimpleCmd = Boolean(cmdStr && !/[\r\n;|&<>`$]/.test(cmdStr));
  if (isCleanSimpleCmd) {
    if (/^git\s+status(?:\s+--(?:short|branch|porcelain(?:=v[12])?))*$/i.test(cmdStr)) return null;
    if (/^node\s+"?[^"\r\n]*[\\/]blueprint-cli\.mjs"?\s+(?:status|validate|pause|close)(?:\s|$)/i.test(cmdStr)) {
      return null;
    }
  }

  const binding = getBlueprintBinding(id, ctx);
  const candidateRoots = [];
  if (binding?.workspaceRoot) candidateRoots.push(binding.workspaceRoot);
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p.trim()) candidateRoots.push(p.trim());
    }
  }
  if (payload?.workspaceRoot) candidateRoots.push(payload.workspaceRoot);
  if (payload?.cwd) candidateRoots.push(payload.cwd);
  const primaryRoot = candidateRoots[0] || '';
  if (!primaryRoot) return null;

  const bpPath = resolveBlueprintPath(id, {
    ...ctx,
    workspaceRoot: primaryRoot,
    workspacePaths: payload?.workspacePaths
  });
  const bp = bpPath && existsSync(bpPath) ? readBlueprint(bpPath) : null;
  if (!bp || bp.kind !== 'engineering' || !['ready', 'executing'].includes(bp.status)) return null;
  const belongsToWorkspace = candidateRoots.some((r) => {
    try {
      return !relative(resolve(r), resolve(bp.workspaceRoot));
    } catch {
      return false;
    }
  });
  if (!belongsToWorkspace) return null;

  const cycle = bp.runtime?.cycle || {};
  const isPrevYielder = cycle.yieldedFromConversationId === id;
  const isRetiredRoot = Array.isArray(bp.runtime?.previousRoots) && bp.runtime.previousRoots.includes(id);
  const isClaimCmd = Boolean(
    isCleanSimpleCmd && /^node\s+"?[^"\r\n]*[\\/]blueprint-cli\.mjs"?\s+claim(?:\s|$)/i.test(cmdStr)
  );

  // 非原退场会话且非历史淘汰根的新会话允许执行 blueprint-cli claim（人工接管）
  if (isClaimCmd && !isPrevYielder && !isRetiredRoot) {
    return null;
  }
  if (isClaimCmd && (isPrevYielder || isRetiredRoot)) {
    return {
      decision: 'deny',
      reason: '已退场或历史淘汰会话禁止执行 blueprint-cli claim 自我夺回租约，请由人工新开的干净会话接管。'
    };
  }

  // 场景 1：蓝图正处于 awaiting_fresh_session（已收口退场，等待 Sidecar 拉起新会话）
  if (cycle.state === 'awaiting_fresh_session') {
    if (isPrevYielder || ['swarm', 'invoke_subagent', 'run_workflow'].includes(tool)) {
      return {
        decision: 'deny',
        reason: isPrevYielder
          ? '本会话已执行 yield 释放蓝图租约，禁止继续派工、改码或自我夺回租约；请直接结束本轮回复，等待天工 Sidecar 确认空闲后自动拉起全新干净会话（若需取消自动换脑请先执行 blueprint-cli pause）。'
          : '该工程蓝图正处于等待自动换脑状态（awaiting_fresh_session），禁止并发派工；如需手动接管请先运行 blueprint-cli claim。'
      };
    }
  }

  // 场景 2：本会话是已退场的历史根会话，且蓝图已有新的活跃租约持有者
  if (isRetiredRoot && bp.activeConversationId && bp.activeConversationId !== id) {
    if (['swarm', 'invoke_subagent', 'run_workflow'].includes(tool)) {
      return {
        decision: 'deny',
        reason: `本工程已由新主调度会话（${bp.activeConversationId}）接管，旧会话不得再派工或驱动原工程。`
      };
    }
  }

  return null;
}

/**
 * 只在开局按已有会话尾部判断重复读取；分页、多段查阅和明确逐份阅读不触发拦截。
 */
export function openingReadHint(bp, payload, ctx, tokens = 0) {
  if (!bp?.runtime || bp.paused || bp.activeConversationId !== payload.conversationId ||
      !['ready', 'executing'].includes(bp.status) || bp.runtime.attempts.some((a) => a.generation === bp.runtime.generation &&
        ['confirmed', 'handed_back', 'retired'].includes(a.status))) {
    return '';
  }
  const key = payload.conversationId + '::openingRead::' + hash([bp.id, bp.createdAt, bp.runtime.generation]);
  const threshold = ctx.settings?.modules?.quotaGuard?.sessionCycle?.ctxThresholdTokens;
  const high = threshold > 0 && tokens >= threshold;
  const state = getStateKey(key, ctx);
  if (state?.high || (state && !high)) return '';
  const entries = readInvocationTranscriptTail(payload, ctx.appDataDir);
  const seen = new Set();
  let repeat = 0;
  for (const e of entries) {
    for (const call of e.tool_calls || []) {
      if (call.name !== 'read_file' || !call.args?.Path) continue;
      const { toolSummary, ...args } = call.args;
      const id = hash(args);
      if (seen.has(id)) repeat++;
      seen.add(id);
    }
  }
  if (!high && repeat < 2) return '';
  markStateKey(key, { high }, ctx);
  return (high ? '首次有效派工前上下文已达换脑预防水位。' : '开局存在相同范围的重复读取请求。') +
    '核对必读范围和已有证据，停止无关通扫，按职责分配局部核实。必读无法容纳时明确报告冲突，禁止无进展空转；不放宽配额、暂停或硬上限。';
}

export function engineeringReminderKey(bp, gaps) {
  return `${bp.activeConversationId}::blueprintStopGate::${hash([bp.id, bp.approvalHash, bp.runtime?.generation,
    bp.phases.map((p) => p.checkpoint?.digest), Object.values(bp.runtime?.sliceEvidence || {}).map((e) => [e.outputDigest, e.reviewStatus, e.invalidated]), gaps])}`;
}
