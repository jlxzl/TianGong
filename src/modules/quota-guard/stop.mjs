/**
 * Quota Guard - Stop 处理器（Swarm 未审查防偷懒兜底门禁）
 *
 * 护栏与防误伤机制：
 * 1. 仅顶层主会话生效（排除 Swarm worker / helper / 子代理 / 工作流子智能体）
 * 2. 等待态避让：payload.fullyIdle === false 或仍有运行中非 monitor worker 时不打断、不消耗去重键
 * 3. 三重防死循环护栏：!continuationActive + executionNum === 0 + 按实施批次锚定的持久化去重键
 * 4. 多阶段批次感知：新一波实施 worker 晚于历史审查员时重新生效，避免第 2 阶段起失效
 */

import { existsSync } from 'node:fs';
import { getConversationHierarchy, getSwarmChildren, READ_ONLY_OR_SANDBOX_SUBAGENTS, readQuotaSamples } from '../../core/antigravity-db.mjs';
import { inspectSwarmBusinessWorkers } from '../../core/session-health.mjs';
import {
  getIncompleteBlueprintGates,
  inspectBlueprintDelivery,
  getBlueprintBinding,
  readBlueprint,
  resolveBlueprintPath,
  resolveWorkspaceHintFromPayload
} from '../../core/blueprint.mjs';
import { appendEvent } from '../../core/events.mjs';
import { hasStateKey, markStateKey } from '../../core/state.mjs';
import {
  getCustomSubagentTypes,
  hasEscapeHatch,
  isConversationInWindDown,
  isSilentActive,
  resolveEffectiveHookCtx,
  runWithSilentProbeDataDir
} from './helpers.mjs';
import { evaluateBlueprintStopGate, listActiveWritableSubagents } from './blueprint-guard.mjs';
import { evaluateDailyReviewStopGate } from './daily-review-guard.mjs';
import { evaluateLiveVerificationStopGate } from './live-verification-guard.mjs';
import { currentEngineering, engineeringReminderKey } from './engineering-ownership.mjs';
import { requiresMigration } from '../../core/blueprint-graph.mjs';
import { evaluateSessionCycleStopGate } from './session-cycle-guard.mjs';
import { sealWorkspaceTestReceipts } from './test-craft-guard.mjs';

const STOP_DRAFT_RETENTION_NOTICE =
  '- 收尾回复完整性提醒：被 Stop 门禁拦截的前一条草稿回复可能已被折叠进过程日志；完成门禁要求最终收尾时，请务必将对用户原问题的核心解答与结论完整呈现在最终回复中，勿仅简写「补审/验证已完成」。';

function withStopDraftRetentionNotice(gateResult) {
  if (!gateResult || typeof gateResult !== 'object') return gateResult;
  if (gateResult.decision !== 'continue' || typeof gateResult.reason !== 'string' || !gateResult.reason.trim()) {
    return gateResult;
  }
  if (gateResult.reason.includes('收尾回复完整性提醒')) {
    return gateResult;
  }
  return {
    ...gateResult,
    reason: `${gateResult.reason}\n${STOP_DRAFT_RETENTION_NOTICE}`
  };
}

export function handleStop(payload, ctx) {
  const effectiveCtx = resolveEffectiveHookCtx(payload, ctx);
  const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = effectiveCtx;
  const qg = settings?.modules?.quotaGuard;
  if (!settings?.enabled || !qg?.enabled) return {};

  const conversationId = String(payload.conversationId || '');
  if (!conversationId) return {};

  // 先行 Fail-Open 封存本轮或子会话已通过的测试回执（早于门禁开关、fullyIdle/isChild/低配额等早退，且无在途测试时 <1ms 空返）
  sealWorkspaceTestReceipts(payload, effectiveCtx);

  const blueprintGateEnabled = Boolean(qg.swarmWorkflow?.requireBlueprintGate !== false);
  const reviewGateEnabled = Boolean(qg.swarmWorkflow?.autoReviewLoopEnabled && qg.swarmWorkflow?.stopGateRequireReview);
  const dailyReviewGateEnabled = Boolean(qg.dailyReview?.enabled !== false && qg.dailyReview?.stopGateEnabled !== false);
  const liveVerifyGateEnabled = Boolean(qg.liveVerification?.enabled !== false && qg.liveVerification?.stopGateEnabled !== false);
  const cycleGateEnabled = Boolean(qg.sessionCycle?.enabled);
  if (!blueprintGateEnabled && !reviewGateEnabled && !dailyReviewGateEnabled && !liveVerifyGateEnabled && !cycleGateEnabled) {
    return {};
  }

  // 仅在模型正常无工具结束时介入
  if (payload.terminationReason !== 'NO_TOOL_CALL') return {};

  // 后台任务尚未全部空闲（等待派出的 worker / 子任务回报）时直接放行，绝不提前误唤醒并烧毁去重键
  if (payload.fullyIdle === false) return {};

  // 三重防死循环护栏（第 1、2 重：continuationActive 与 executionNum 严格等于 0，NaN 亦直接放行）
  if (payload.continuationActive) return {};
  if (Number(payload.executionNum ?? 0) !== 0) return {};

  const lastUserInput = String(payload.lastUserInput || '');

  // 排除一切非顶层子会话（例如 L2 worker 自行派生 helper 后汇报结束，严禁强迫 worker 自己开审改 LOOP 或接力）
  let cachedHierarchy = null;
  const getHierarchy = () => {
    if (!cachedHierarchy) {
      cachedHierarchy = getConversationHierarchy(conversationId, {
        appDataDir,
        resolveCustomSubagentNames: (ids) => getCustomSubagentTypes(ids, { dataDir, now })
      });
    }
    return cachedHierarchy;
  };
  if (getHierarchy().self.isChild) return {};

  const engineering = (blueprintGateEnabled || cycleGateEnabled) && currentEngineering(payload, effectiveCtx);
  if (engineering && (engineering.paused || /^\/pause(?:\s|$)/i.test(lastUserInput.trim()) ||
      /^(?:请)?(?:阶段性)?(?:汇报|报告)(?:一下)?(?:当前|整体|阶段性)*(?:进度|情况)(?:[，, ](?:给我|告诉我).{0,16}(?:完成比|百分比|进度))?[。？！? ]*$/u.test(lastUserInput.trim()))) return {};

  // 低配额收尾或 Swarm 5% 只收不发态下不再强行续跑审改或接力，避免与禁新派工冲突；BYOK 生效时自动豁免低配额跳过，完整保留 Stop 审改与实机验证门禁
  if (qg.quota.enabled) {
    const quota = readQuotaSamples({
      quotaSamplesPath,
      dataDir,
      appDataDir,
      forProtection: true,
      freshnessMinutes: qg.quota.freshnessMinutes,
      now
    });
    if (!quota?.byok?.active && isConversationInWindDown(conversationId, quota, qg, { dataDir, now, includeSoftFreeze: true })) {
      return {};
    }
  }

  // 查询本会话派出的在途 Swarm worker 及非只读业务子代理（避免 subagent 异步等待态被 Stop 门禁误唤醒）
  let cachedSwarmChildren = null;
  const getChildren = () => {
    if (!cachedSwarmChildren) {
      const customSubagentNames = getCustomSubagentTypes([conversationId], { dataDir, now });
      cachedSwarmChildren = getSwarmChildren(conversationId, { appDataDir, customSubagentNames });
    }
    return cachedSwarmChildren;
  };
  let cachedHasRunningBusinessWorkers = null;
  const hasActiveBusinessWorkers = () => {
    if (cachedHasRunningBusinessWorkers !== null) return cachedHasRunningBusinessWorkers;
    if ((getChildren().runningNonMonitorWorkers || []).length > 0) {
      cachedHasRunningBusinessWorkers = true;
      return true;
    }
    if (inspectSwarmBusinessWorkers(conversationId, { appDataDir }).activeWorkers.length > 0) {
      cachedHasRunningBusinessWorkers = true;
      return true;
    }
    const activeWritableSubs = listActiveWritableSubagents(getHierarchy(), { appDataDir });
    cachedHasRunningBusinessWorkers = activeWritableSubs.length > 0;
    return cachedHasRunningBusinessWorkers;
  };

  const silentActive = isSilentActive(now, { dataDir });
  let silentSkippedGate = false;

  // 蓝图已达换脑边界且有未落地阶段时，优先促其执行 yield 退场释放租约，而非逼旧会话硬扛后续阶段；
  // 仅当本轮实际发出 continue 提醒时短路，若已提醒过但旧会话仍选择留在本会话续作，绝不吞掉后续 Gate 0/1/1.5/2 质量门禁。
  if (engineering && !requiresMigration(engineering) && cycleGateEnabled && !hasActiveBusinessWorkers()) {
    const cycleStop = evaluateSessionCycleStopGate(payload, effectiveCtx, { getHierarchy });
    if (cycleStop) return withStopDraftRetentionNotice(cycleStop);
  }
  // 门禁 0：活跃 5 段蓝图精准闭环门禁（若已绑定工程蓝图且当前 Phase 缺 review / verify / land 时优先精准提醒 1 次）
  if (blueprintGateEnabled) {
    if (!hasActiveBusinessWorkers()) {
      if (silentActive) {
        const probe = runWithSilentProbeDataDir(effectiveCtx, conversationId, (probeCtx) =>
          evaluateBlueprintStopGate(payload, probeCtx, { getHierarchy })
        );
        if (probe?.result) {
          appendEvent({
            ts: now,
            event: 'Stop',
            rule: probe.events?.[0]?.rule || 'stop_blueprint_incomplete',
            action: 'silent_skip',
            conversationId,
            target: probe.events?.[0]?.target || '蓝图闭环门禁',
            reason: '临时静默期内已跳过 Stop 蓝图闭环门禁'
          }, { dataDir });
          silentSkippedGate = true;
        }
      } else {
        const bpStop = evaluateBlueprintStopGate(payload, effectiveCtx, { getHierarchy });
        if (bpStop) return withStopDraftRetentionNotice(bpStop);
      }
    }
  }

  // 同一工程已按完整缺口提醒过时，不能再退回按成员名判断的普通 Swarm/日常门禁（仅当蓝图门禁开启时才接管下游门禁）。
  const governed = blueprintGateEnabled && engineering && !requiresMigration(engineering) && !['abandoned','draft','needs_confirmation'].includes(engineering.status);
  if (governed && engineering.status !== 'completed' && getIncompleteBlueprintGates(engineering).length) {
    return {};
  }
  const delivery = !silentActive && blueprintGateEnabled &&
    !hasEscapeHatch(lastUserInput, '#skip-plan') &&
    !hasEscapeHatch(lastUserInput, '#skip-review') &&
    !hasEscapeHatch(lastUserInput, '#skip-verify') &&
    !hasActiveBusinessWorkers()
    ? inspectBlueprintDelivery(payload, effectiveCtx, 'stop') : null;
  if (delivery && !delivery.ok) {
    const key = engineering ? engineeringReminderKey(engineering, delivery.message) : conversationId + '::blueprintUnverified::' + delivery.message;
    if (!hasStateKey(key, { dataDir, now })) {
      markStateKey(key, {}, { dataDir, now });
      return withStopDraftRetentionNotice({ decision: 'continue', reason: '【天工验收未闭环】' + delivery.message + '。请核实在途状态和证据；确实阻塞则报 PARTIAL，不重复派工。' });
    }
  }

  // 只有已核实的工程交付或纯调研可豁免，不能依赖手写 review.status。
  if (governed && delivery) return {};
  if (!silentSkippedGate && reviewGateEnabled && !hasEscapeHatch(lastUserInput, '#skip-review')) {
    let exemptedByBlueprint = false;
    const wsHint = resolveWorkspaceHintFromPayload(payload);
    const bpBinding = getBlueprintBinding(conversationId, { dataDir, now });
    if (wsHint || bpBinding) {
      const bpPath = resolveBlueprintPath(conversationId, {
        workspaceRoot: wsHint,
        workspacePaths: payload?.workspacePaths,
        cwd: payload?.cwd,
        dataDir,
        now
      });
      const bp = bpPath && existsSync(bpPath) ? readBlueprint(bpPath) : null;
      const isTrackedBp = Boolean(
        bp && (bp.status === 'ready' || bp.status === 'executing' || bp.status === 'completed')
      );
      const belongsToSession = Boolean(
        isTrackedBp && (
          (bp.activeConversationId && bp.activeConversationId === conversationId) ||
          (!bp.activeConversationId && bpBinding?.blueprintPath === bpPath)
        )
      );
      exemptedByBlueprint = belongsToSession && bp.kind === 'research' && !bpBinding?.engineeringId;
    }

    // 查询本会话派出的 Swarm worker（已自动排除内置及运行期登记的自定义子代理）
    const children = exemptedByBlueprint ? null : getChildren();
    if (
      children &&
      children.hasNonMonitorWorker &&
      children.runningNonMonitorWorkers.length === 0 &&
      !children.hasReviewForLatestBatch
    ) {
      // 三重防死循环护栏（第 3 重：按最新非审查实施 worker 批次锚定去重键，同一波只提醒 1 次，下阶段新派工可重新介入）
      const batchId = children.latestNonMonitorId || 'default';
      const dedupeKey = `${conversationId}::stopReviewGate::${batchId}`;
      if (!hasStateKey(dedupeKey, { dataDir, now })) {
        if (silentActive) {
          appendEvent({
            ts: now,
            event: 'Stop',
            rule: 'stop_require_review_loop',
            action: 'silent_skip',
            conversationId,
            target: `Swarm (${children.allWorkers.length} workers, 0 reviewers)`,
            reason: '临时静默期内已跳过 Stop Swarm 审改闭环门禁'
          }, { dataDir });
          silentSkippedGate = true;
        } else {
          markStateKey(dedupeKey, { workers: children.allWorkers.length, batchId }, { dataDir, now });
          const reason = [
            '【天工审改闭环门禁】检测到本 Swarm 会话已派出实施 worker，但尚未派出独立代码审查员（名称含 review 或 audit）。',
            '请补充独立只读审查，按编号交原作者返修并独立复审；若本次确属纯调研或零代码改动，请向用户简要说明原因后即可正常结束（或在消息中附带 #skip-review）。'
          ].join('\n');

          appendEvent({
            ts: now,
            event: 'Stop',
            rule: 'stop_require_review_loop',
            action: 'continue',
            conversationId,
            target: `Swarm (${children.allWorkers.length} workers, 0 reviewers)`,
            reason: '检测到实施 worker 未经独立审查即拟收尾，已触发一次提醒'
          }, { dataDir });

          return withStopDraftRetentionNotice({
            decision: 'continue',
            reason
          });
        }
      }
    }
  }

  // 门禁 1.5 + 2：分别核验、各自去重记账，向宿主只要求一次续跑。蓝图交付只豁免日常审查。
  const qualityGates = [];
  if (!delivery?.ok && dailyReviewGateEnabled) {
    qualityGates.push([evaluateDailyReviewStopGate, 'stop_require_daily_review', '日常代码审查']);
  }
  if (liveVerifyGateEnabled && !(governed && hasEscapeHatch(lastUserInput, '#skip-verify'))) {
    qualityGates.push([evaluateLiveVerificationStopGate, 'stop_require_live_verification', '实机流程验证']);
  }
  if (!silentSkippedGate && qualityGates.length && !hasActiveBusinessWorkers()) {
    const reasons = [];
    for (const [evaluate, rule, label] of qualityGates) {
      const run = gateCtx => evaluate(payload, gateCtx, { getHierarchy, getChildren });
      if (silentActive) {
        const probe = runWithSilentProbeDataDir(effectiveCtx, conversationId, run);
        if (probe?.result) {
          appendEvent({ ts: now, event: 'Stop', rule, action: 'silent_skip', conversationId,
            target: probe.events?.[0]?.target || label, reason: `临时静默期内已跳过 Stop ${label}门禁` }, { dataDir });
        }
      } else {
        const hit = run(effectiveCtx);
        if (hit) reasons.push(hit.reason);
      }
    }
    if (reasons.length) {
      if (reasons.length > 1) reasons.unshift('本次收尾有两项缺口，请一次处理。若审查后又修改源码，请在最后一次修改后实测，再统一回复。');
      return withStopDraftRetentionNotice({ decision: 'continue', reason: reasons.join('\n\n') });
    }
  }

  return {};
}
