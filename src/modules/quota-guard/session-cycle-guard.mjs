/**
 * Quota Guard - 会话自动换脑与上下文健康守卫（PreInvocation / PreToolUse / Stop）
 *
 * 职责边界（仅管“刹车收口退场”，绝不由旧会话拉起新会话）：
 * 1. 活跃工程蓝图：触达水位/压缩/worker 红线时引导本波收口并执行 `blueprint-cli yield` 释放租约，
 *    由 Sidecar 外部驱动确认旧会话彻底空闲后拉起全新干净会话；低配额时不触发换脑
 * 2. 无蓝图普通会话：触达上下文水位或发生被动压缩时发一次轻量健康提醒（建议走 /handoff），绝不强拦
 * 3. 逃生口：#skip-cycle
 */

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isSwarmSystemRoleName } from '../../core/antigravity-db.mjs';
import { getActiveBlueprintPhase, getBlueprintSchedule } from '../../core/blueprint.mjs';
import { isV2Blueprint } from '../../core/blueprint-graph.mjs';
import { appendEvent } from '../../core/events.mjs';
import { evaluatePlainSessionHealth, evaluateSessionCycleReadiness } from '../../core/session-health.mjs';
import { hasStateKey, markStateKey } from '../../core/state.mjs';
import { currentEngineering, openingReadHint } from './engineering-ownership.mjs';
import { hasEscapeHatch, inferRoleMatchByName } from './helpers.mjs';

const WIND_DOWN_EXTRA_ROLE_RE = /(?:^|[-_])(?:verif(?:y|ier|ication)|audit(?:or)?|final[-_]?audit|l1[-_]?audit|qa|repair(?:er)?|recheck)(?:$|[-_\d])/i;

function isWindDownOrReviewWorkerName(workerName) {
  const name = String(workerName || '').trim().toLowerCase();
  if (!name) return false;
  if (isSwarmSystemRoleName(name)) return true;
  if (WIND_DOWN_EXTRA_ROLE_RE.test(name)) return true;
  const role = inferRoleMatchByName(name, {
    codeReviewer: 'review',
    lightReviewer: 'light_review',
    visualReviewer: 'visual',
    fixer: 'fixer',
    l2Worker: 'l2'
  });
  return Boolean(role && (role.roleKey === 'codeReviewer' || role.roleKey === 'lightReviewer' || role.roleKey === 'visualReviewer' || role.roleKey === 'fixer'));
}

function areAllWindDownOrReviewWorkers(args) {
  const baseName = String(args?.name || '').trim();
  const hasTasks = Array.isArray(args?.tasks) && args.tasks.length > 0;
  if (!hasTasks) {
    return Boolean(baseName && isWindDownOrReviewWorkerName(baseName));
  }
  const names = [];
  if (baseName) names.push(baseName);
  for (const t of args.tasks) {
    const clean = String(t || '').trim();
    if (clean) names.push(clean);
  }
  if (names.length === 0) return false;
  return names.every((n) => isWindDownOrReviewWorkerName(n));
}

function resolveBlueprintCliPath() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const bundled = join(here, 'blueprint-cli.mjs');
    if (existsSync(bundled)) return bundled.replace(/\\/g, '/');
    const repoDist = resolve(here, '../../../dist/blueprint-cli.mjs');
    if (existsSync(repoDist)) return repoDist.replace(/\\/g, '/');
  } catch {
    // 回退默认插件运行路径
  }
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong', 'dist', 'blueprint-cli.mjs').replace(/\\/g, '/');
}

function buildPreInvocationCycleMessage(bp, evalRes, conversationId = '') {
  const ws = String(bp?.workspaceRoot || '').replace(/\\/g, '/');
  const convArg = conversationId ? ` --conversation "${conversationId}"` : '';
  const reasonArg = evalRes.primaryReason ? ` --reason "${evalRes.primaryReason}"` : '';
  const cliPath = resolveBlueprintCliPath();
  const nextPhase = evalRes.targetPhase;
  const phaseDesc = nextPhase ? `${nextPhase.id}（${nextPhase.title}）` : '剩余阶段';

  const guideLine = evalRes.atFinalOnlyGate
    ? '- 操作指引（终审前自然交棒点）：全工程切片已验收，建议在开启最终聚合终审与分层实机 E2E 前先释放租约交棒，让全新干净会话专注把关最终质量与实机流程；'
    : '- 操作指引（勿半路中断）：请专注把当前在途波次/阶段收口干净、确认无在途业务成员，切勿在当前老会话开启下一个大阶段；';

  return [
    `【天工自动换脑提醒】当前主调度会话已触达上下文/质量红线（${evalRes.reasons.join('；')}）。`,
    `- 剩余目标：${phaseDesc}（剩余 ${evalRes.metrics.remainingCount} 阶段，已换脑 ${evalRes.metrics.cycleCount} 轮）`,
    guideLine,
    '- 收口完成后运行退场命令释放租约，并直接结束本轮回复，天工 Sidecar 确认本会话彻底空闲后会自动拉起全新干净会话续跑：',
    `  node "${cliPath}" yield --workspace "${ws}"${convArg}${reasonArg}`,
    '- 如本次确需留在当前会话收官，可在消息中附带 #skip-cycle 跳过；若已全部收官请运行 `close` 结束工程。'
  ].join('\n');
}

function buildStopCycleGateReason(bp, evalRes, conversationId = '') {
  const ws = String(bp?.workspaceRoot || '').replace(/\\/g, '/');
  const convArg = conversationId ? ` --conversation "${conversationId}"` : '';
  const reasonArg = evalRes.primaryReason ? ` --reason "${evalRes.primaryReason}"` : '';
  const cliPath = resolveBlueprintCliPath();
  const nextPhase = evalRes.targetPhase;
  const phaseDesc = nextPhase ? `${nextPhase.id}（${nextPhase.title}）` : '后续阶段';

  return [
    `【天工自动换脑退场兜底】当前工程蓝图尚有未完成阶段（下一步：${phaseDesc}），且本主调度会话已触达换脑红线（${evalRes.reasons.join('；')}），但尚未执行 yield 释放租约。`,
    '请确认无在途业务成员且无蓝图写范围外未知脏改动，执行以下命令收口退场，然后结束本轮等待 Sidecar 自动拉起新会话：',
    `node "${cliPath}" yield --workspace "${ws}"${convArg}${reasonArg}`,
    '若计划人工暂停请运行 `pause`，若全部阶段已完成请运行 `close`，或附带 #skip-cycle 跳过。'
  ].join('\n');
}

/**
 * PreInvocation：蓝图会话换脑提醒 + 硬停汇报提示 + 普通会话上下文健康提醒
 */
export function evaluateSessionCyclePreInvocation(payload, ctx, { getHierarchy } = {}) {
  const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = ctx;
  const sc = settings?.modules?.quotaGuard?.sessionCycle;
  if (!sc?.enabled) return null;

  const conversationId = String(payload?.conversationId || '');
  if (!conversationId) return null;

  const lastUserInput = String(payload?.lastUserInput || '');
  if (hasEscapeHatch(lastUserInput, '#skip-cycle')) return null;

  if (typeof getHierarchy === 'function') {
    const hierarchy = getHierarchy();
    if (hierarchy?.self?.isChild) return null;
  }

  const bp = currentEngineering(payload, ctx);
  if (!bp) {
    // 普通无蓝图会话：仅做轻量上下文健康提醒，绝不拦截、绝不自动拉起
    const plain = evaluatePlainSessionHealth(conversationId, { settings, dataDir, appDataDir, now });
    if (!plain.shouldRemind) return null;
    const compTag = plain.metrics.compactionCount >= sc.maxCompactions ? 'compacted' : 'watermark';
    const key = `${conversationId}::plainCtxHealth::${compTag}`;
    if (hasStateKey(key, { dataDir, now })) return null;
    markStateKey(key, plain.metrics, { dataDir, now });
    appendEvent({
      ts: now,
      event: 'PreInvocation',
      rule: 'session_context_health_remind',
      action: 'inject',
      conversationId,
      target: `${plain.metrics.ctxK}K / cp=${plain.metrics.compactionCount}`,
      reason: plain.reasons.join('；')
    }, { dataDir });
    return {
      injectSteps: [{
        systemMessage: {
          systemMessage: [
            `【天工上下文健康提醒】当前会话已触达质量/缓存建议线（${plain.reasons.join('；')}）。`,
            '- 建议在本步收尾后执行 `/handoff` 落盘交接板并开启全新干净会话继续，避免继续膨胀或被动压缩失真（单次跳过请附带 #skip-cycle）。'
          ].join('\n')
        }
      }]
    };
  }

  if (bp.runtime?.cycle?.state === 'hard_stopped') {
    const hardKey = `${conversationId}::cycleHardStopped::${bp.runtime.cycle.cycleCount}`;
    if (!hasStateKey(hardKey, { dataDir, now })) {
      markStateKey(hardKey, { reason: bp.runtime.cycle.hardStopReason }, { dataDir, now });
      return {
        injectSteps: [{
          systemMessage: {
            systemMessage: [
              `【天工自动换脑已硬停】${bp.runtime.cycle.hardStopReason || '已触达无进展或换脑轮次上限'}。`,
              '- 禁止继续自动换脑空转；请立即向用户汇报当前卡点、待验收缺口与建议处置，经用户确认后再执行 `resume` / `claim` 或 `close --abandoned`。'
            ].join('\n')
          }
        }]
      };
    }
    return null;
  }

  const evalRes = evaluateSessionCycleReadiness(bp, conversationId, {
    settings,
    dataDir,
    appDataDir,
    quotaSamplesPath,
    now,
    includeQuotaCheck: true
  });
  if (!evalRes.active) return null;

  if (!evalRes.shouldYield) {
    if (evalRes.blockedBy === 'max_cycles_reached') {
      const capKey = `${conversationId}::cycleMaxReached::${evalRes.metrics?.cycleCount || 0}`;
      if (!hasStateKey(capKey, { dataDir, now })) {
        markStateKey(capKey, { cycleCount: evalRes.metrics?.cycleCount || 0 }, { dataDir, now });
        return {
          injectSteps: [{
            systemMessage: {
              systemMessage: [
                `【天工自动换脑已达轮次上限】${(evalRes.reasons || []).join('；') || '已达自动换脑轮次上限'}。`,
                '- 本会话不再自动触发换脑；请向用户汇报当前进度、剩余未验收项与处置建议，由用户决定继续收尾或调整配置。'
              ].join('\n')
            }
          }]
        };
      }
      return null;
    }
    if (!evalRes.metrics?.activeBusinessWorkers?.length) {
      try {
        const hint = openingReadHint(bp, payload, ctx, evalRes.metrics?.ctxTokens);
        if (hint) return { injectSteps: [{ systemMessage: { systemMessage: hint } }] };
      } catch { /* 宿主记录不完整不影响正常执行 */ }
    }
    return null;
  }

  const phaseKey = evalRes.targetPhase?.id || 'phase';
  const compTag = evalRes.metrics.compactionCount >= sc.maxCompactions ? 'compacted' : 'watermark';
  const dedupeKey = `${conversationId}::cycleRemind::${evalRes.metrics.cycleCount}::${phaseKey}::${compTag}`;
  if (hasStateKey(dedupeKey, { dataDir, now })) return null;

  markStateKey(dedupeKey, {
    phaseId: phaseKey,
    cycleCount: evalRes.metrics.cycleCount,
    ctxTokens: evalRes.metrics.ctxTokens,
    compactionCount: evalRes.metrics.compactionCount
  }, { dataDir, now });

  appendEvent({
    ts: now,
    event: 'PreInvocation',
    rule: 'cycle_should_yield',
    action: 'inject',
    conversationId,
    target: `${phaseKey} (${evalRes.metrics.ctxK}K / cp=${evalRes.metrics.compactionCount})`,
    reason: evalRes.reasons.join('；')
  }, { dataDir });

  return {
    injectSteps: [{
      systemMessage: { systemMessage: buildPreInvocationCycleMessage(bp, evalRes, conversationId) }
    }]
  };
}

/**
 * Stop 防忘退场兜底门禁：仅对活跃工程蓝图生效，每轮最多兜底提醒 1 次
 */
export function evaluateSessionCycleStopGate(payload, ctx, { getHierarchy } = {}) {
  const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = ctx;
  const sc = settings?.modules?.quotaGuard?.sessionCycle;
  if (!sc?.enabled) return null;

  const conversationId = String(payload?.conversationId || '');
  if (!conversationId) return null;

  const lastUserInput = String(payload?.lastUserInput || '');
  if (hasEscapeHatch(lastUserInput, '#skip-cycle')) return null;

  if (typeof getHierarchy === 'function') {
    const hierarchy = getHierarchy();
    if (hierarchy?.self?.isChild) return null;
  }

  const bp = currentEngineering(payload, ctx);
  if (!bp) return null;

  const evalRes = evaluateSessionCycleReadiness(bp, conversationId, {
    settings,
    dataDir,
    appDataDir,
    quotaSamplesPath,
    now,
    includeQuotaCheck: true
  });
  if (!evalRes.active || !evalRes.shouldYield) return null;
  if ((evalRes.metrics?.activeBusinessWorkers || []).length > 0) return null;
  if (evalRes.metrics?.workersUnknown) return null;
  // 若蓝图仍有在途切片、未收口委托或活跃资源锁，yield 会被拒绝；交回蓝图闭环门禁而非催退场
  if (isV2Blueprint(bp)) {
    const schedule = getBlueprintSchedule(bp);
    const hasActiveAttempt = (bp.runtime?.attempts || []).some((a) =>
      a.needsReconciliation || ['reserved', 'confirmed', 'unconfirmed_timeout'].includes(a.status)
    );
    const hasActiveResources = Boolean(bp.runtime?.activeResources && Object.keys(bp.runtime.activeResources).length > 0);
    if (schedule.inProgress.length > 0 || hasActiveAttempt || hasActiveResources) return null;
  }

  const phaseKey = evalRes.targetPhase?.id || 'phase';
  const dedupeKey = `${conversationId}::cycleStopGate::${evalRes.metrics.cycleCount}::${phaseKey}`;
  if (hasStateKey(dedupeKey, { dataDir, now })) return null;

  markStateKey(dedupeKey, { phaseId: phaseKey, cycleCount: evalRes.metrics.cycleCount }, { dataDir, now });

  appendEvent({
    ts: now,
    event: 'Stop',
    rule: 'cycle_stop_require_yield',
    action: 'continue',
    conversationId,
    target: `Cycle ${phaseKey} (剩余 ${evalRes.metrics.remainingCount} 阶段)`,
    reason: '触达自动换脑红线且尚有后续阶段却未执行 yield 退场，已触发一次兜底续跑'
  }, { dataDir });

  return {
    decision: 'continue',
    reason: buildStopCycleGateReason(bp, evalRes, conversationId)
  };
}

/**
 * PreToolUse 换脑硬闸：活跃蓝图触达换脑红线且进入阶段切换边界/已撞压缩时，拦住老会话继续开新阶段实施 worker
 */
export function evaluateSessionCyclePreToolSpawnGate(payload, args, ctx, { getHierarchy, dispatchMode = '' } = {}) {
  const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = ctx;
  const sc = settings?.modules?.quotaGuard?.sessionCycle;
  if (!sc?.enabled) return null;

  const conversationId = String(payload?.conversationId || '');
  if (!conversationId) return null;

  const lastUserInput = String(payload?.lastUserInput || '');
  if (hasEscapeHatch(lastUserInput, '#skip-cycle')) return null;

  const toolName = String(payload?.toolCall?.name || '').trim().toLowerCase();
  const isDirect = toolName === 'invoke_subagent';
  const isWorkflow = toolName === 'run_workflow';
  const workerName = String(args?.name ?? args?.Role ?? args?.role ?? '').trim();
  const dispatchText = String(args?.brief ?? args?.Prompt ?? args?.prompt ?? '');

  if (dispatchMode === 'repair') return null;
  if (!dispatchMode && areAllWindDownOrReviewWorkers({ ...args, name: workerName })) return null;
  if (!dispatchMode && !args.tasks?.length && Number(args.n ?? 1) === 1 && !args.writeScopes && !args.files &&
      /^\[readonly\]\s*\r?\nTG-TASK (?:review|final|visual|verify) [\w.-]+(?:\s|$)/.test(dispatchText)) {
    return null;
  }

  if (typeof getHierarchy === 'function') {
    const hierarchy = getHierarchy();
    if (hierarchy?.self?.isChild) return null;
  }

  const bp = currentEngineering(payload, ctx);
  if (!bp) return null;

  const evalRes = evaluateSessionCycleReadiness(bp, conversationId, {
    settings,
    dataDir,
    appDataDir,
    quotaSamplesPath,
    now,
    includeQuotaCheck: true
  });
  if (!evalRes.active || !evalRes.shouldYield) return null;
  if ((evalRes.metrics?.activeBusinessWorkers || []).length > 0) return null;

  // 确认已经到达阶段切换边界或已撞被动压缩（不误杀半途并行波次）
  const hasLandedAnyPhase = Boolean(evalRes.lastLandedPhase);
  const hitCompaction = Number(evalRes.metrics?.compactionCount || 0) >= Number(sc.maxCompactions || 1);
  if (!hasLandedAnyPhase && !hitCompaction) return null;

  if (!hitCompaction && hasLandedAnyPhase) {
    if (isV2Blueprint(bp)) {
      const schedule = getBlueprintSchedule(bp);
      if (schedule.inProgress.length > 0) return null;
    } else {
      const activePhase = getActiveBlueprintPhase(bp);
      const st = activePhase?.stages;
      const midPhaseWorkStarted = Boolean(
        st &&
        st.land?.status !== 'completed' &&
        (
          st.build?.status === 'in_progress' ||
          st.build?.status === 'completed' ||
          st.freeze?.status === 'in_progress' ||
          st.freeze?.status === 'completed'
        )
      );
      if (midPhaseWorkStarted) return null;
    }
  }

  const ws = String(bp.workspaceRoot || '').replace(/\\/g, '/');
  const convArg = conversationId ? ` --conversation "${conversationId}"` : '';
  const reasonArg = evalRes.primaryReason ? ` --reason "${evalRes.primaryReason}"` : '';
  const cliPath = resolveBlueprintCliPath();
  const nextPhase = evalRes.targetPhase;
  const phaseDesc = nextPhase ? `${nextPhase.id}（${nextPhase.title}）` : '下一阶段';
  const toolTarget = isWorkflow
    ? 'run_workflow'
    : (isDirect ? `invoke_subagent(${workerName || 'unnamed'})` : `swarm.add(${workerName || 'unnamed'})`);

  const reason = [
    `【天工自动换脑硬闸】已拦截在当前老会话中继续 ${toolTarget} 开启新实施波次：`,
    `- 触发红线：${evalRes.reasons.join('；')}`,
    `- 剩余目标：${phaseDesc}（剩余 ${evalRes.metrics.remainingCount} 阶段，已换脑 ${evalRes.metrics.cycleCount} 轮）`,
    '- 请先确认当前波次已收口干净，执行退场命令释放租约并结束本轮，由天工 Sidecar 确认空闲后自动拉起全新干净会话：',
    `  node "${cliPath}" yield --workspace "${ws}"${convArg}${reasonArg}`,
    '- 如确需在当前会话强行继续，请在用户消息中加入 #skip-cycle 放行。'
  ].join('\n');

  appendEvent({
    ts: now,
    event: 'PreToolUse',
    rule: 'cycle_block_next_phase_in_old_session',
    action: 'deny',
    conversationId,
    target: `${toolTarget} -> ${phaseDesc}`,
    reason: `已越换脑红线且无在途业务成员，拦截老会话硬扛开下阶段（${evalRes.reasons.join('；')}）`
  }, { dataDir });

  return { decision: 'deny', reason };
}
