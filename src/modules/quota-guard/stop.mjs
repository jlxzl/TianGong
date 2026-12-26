/**
 * Quota Guard - Stop 处理器（收尾质量与任务看板轻量兜底门禁）
 *
 * 护栏与防误伤机制：
 * 1. 仅顶层主会话生效（排除 Swarm worker / 子代理 / 工作流子智能体）
 * 2. 等待态避让：payload.fullyIdle === false 或仍有运行中业务成员时不打断
 * 3. 三重防死循环护栏：!continuationActive + executionNum === 0 + 按内容指纹去重
 * 4. 低配额收尾态自动避让，全链路 Fail-Open
 */

import { existsSync } from 'node:fs';
import { getConversationHierarchy, getSwarmChildren, readQuotaSamples } from '../../core/antigravity-db.mjs';
import { appendEvent } from '../../core/events.mjs';
import { hasBlockedFinalReply } from '../../core/evolve-proposal-exemption.mjs';
import { hasStateKey, markStateKey } from '../../core/state.mjs';
import { readWorkspaceTaskBoard } from '../../core/task-board.mjs';
import {
  getCustomSubagentTypes,
  hasEscapeHatch,
  isConversationInWindDown,
  isSilentActive,
  listActiveWritableSubagents,
  resolveEffectiveHookCtx,
  resolveWorkspaceHintFromPayload,
  runWithSilentProbeDataDir
} from './helpers.mjs';
import { evaluateDailyReviewStopGate } from './daily-review-guard.mjs';
import {
  evaluateLiveVerificationStopGate,
  readTranscriptTailEntries,
  resolveTranscriptPath
} from './live-verification-guard.mjs';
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

function evaluateTaskBoardStopReminder(payload, ctx) {
  try {
    const { dataDir, appDataDir, now = Date.now() } = ctx;
    const conversationId = String(payload?.conversationId || '').trim();
    if (!conversationId) return null;
    const lastUserInput = String(payload?.lastUserInput || '');
    if (hasEscapeHatch(lastUserInput, '#skip-plan')) return null;
    if (/^\/(?:pause|handoff)(?:\s|$)/i.test(lastUserInput.trim())) return null;

    const wsHint = resolveWorkspaceHintFromPayload(payload);
    if (!wsHint) return null;
    const board = readWorkspaceTaskBoard(wsHint, { includeExecutionFallback: false });
    if (!board || !board.isTaskBoard || board.uncheckedCount <= 0) return null;

    // 若最终回复已明确声明 BLOCKED / PARTIAL，直接放行不强行续跑
    const transcriptPath = resolveTranscriptPath(payload, { appDataDir });
    if (transcriptPath && existsSync(transcriptPath)) {
      const tail = readTranscriptTailEntries(transcriptPath, 256 * 1024);
      if (hasBlockedFinalReply(tail)) return null;
      const lastPlanner = [...tail].reverse().find((e) => String(e?.type || '').toUpperCase() === 'PLANNER_RESPONSE');
      const replyText = String(lastPlanner?.content ?? lastPlanner?.response ?? '').trim();
      if (/\b(?:BLOCKED|PARTIAL)\b/.test(replyText)) return null;
    }

    const dedupeKey = `${conversationId}::stopTaskBoard::${board.contentHash}`;
    if (hasStateKey(dedupeKey, { dataDir, now })) return null;
    markStateKey(dedupeKey, { relPath: board.relPath, uncheckedCount: board.uncheckedCount }, { dataDir, now });

    const sampleLines = board.uncheckedSamples.slice(0, 4).map((s) => `  - [ ] ${s}`);
    const reason = [
      `【天工任务看板收尾提醒】检测到 ${board.relPath} 尚有 ${board.uncheckedCount}/${board.totalItems} 项未勾选：`,
      ...sampleLines,
      '- 若已实际完成请顺手勾选 `- [x]` 后收尾；若确实受外部环境阻塞，请明确回报 `BLOCKED` / `PARTIAL` 及剩余清单即可放行（单次跳过 #skip-plan）。'
    ].join('\n');

    appendEvent({
      ts: now,
      event: 'Stop',
      rule: 'stop_task_board_unchecked',
      action: 'continue',
      conversationId,
      target: `${board.relPath} (${board.uncheckedCount} unchecked)`,
      reason: `任务看板尚有 ${board.uncheckedCount} 项未勾选，已温和提醒一次`
    }, { dataDir });

    return { decision: 'continue', reason };
  } catch {
    return null;
  }
}

export function handleStop(payload, ctx) {
  const effectiveCtx = resolveEffectiveHookCtx(payload, ctx);
  const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = effectiveCtx;
  const qg = settings?.modules?.quotaGuard;
  if (!settings?.enabled || !qg?.enabled) return {};

  const conversationId = String(payload.conversationId || '');
  if (!conversationId) return {};

  // 先行 Fail-Open 封存本轮或子会话已通过的测试回执（早于门禁开关与早退，无在途测试时 <1ms 空返）
  sealWorkspaceTestReceipts(payload, effectiveCtx);

  const dailyReviewGateEnabled = Boolean(qg.dailyReview?.enabled !== false && qg.dailyReview?.stopGateEnabled !== false);
  const liveVerifyGateEnabled = Boolean(qg.liveVerification?.enabled !== false && qg.liveVerification?.stopGateEnabled !== false);

  // 仅在模型正常无工具结束时介入
  if (payload.terminationReason !== 'NO_TOOL_CALL') return {};
  if (payload.fullyIdle === false) return {};
  if (payload.continuationActive) return {};
  if (Number(payload.executionNum ?? 0) !== 0) return {};

  // 排除一切非顶层子会话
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

  // 低配额收尾态下不再强行续跑（BYOK 生效时保留门禁）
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

  let cachedSwarmChildren = null;
  const getChildren = () => {
    if (!cachedSwarmChildren) {
      const customSubagentNames = getCustomSubagentTypes([conversationId], { dataDir, now });
      cachedSwarmChildren = getSwarmChildren(conversationId, { appDataDir, customSubagentNames });
    }
    return cachedSwarmChildren;
  };
  const hasActiveBusinessWorkers = () => {
    if ((getChildren().runningNonMonitorWorkers || []).length > 0) return true;
    return listActiveWritableSubagents(getHierarchy(), { appDataDir }).length > 0;
  };
  if (hasActiveBusinessWorkers()) return {};

  const silentActive = isSilentActive(now, { dataDir });

  // 轻量任务看板未勾选提醒（仅 .tiangong/task-board.md 存在且有 - [ ] 时触发，按内容指纹温和提醒 1 次）
  if (!silentActive) {
    const boardStop = evaluateTaskBoardStopReminder(payload, effectiveCtx);
    if (boardStop) return withStopDraftRetentionNotice(boardStop);
  }

  // 质量出口：轻量增量审查 + 实机流程验证并轨核验
  const qualityGates = [];
  if (dailyReviewGateEnabled) {
    qualityGates.push([evaluateDailyReviewStopGate, 'stop_require_daily_review', '日常代码审查']);
  }
  if (liveVerifyGateEnabled) {
    qualityGates.push([evaluateLiveVerificationStopGate, 'stop_require_live_verification', '实机流程验证']);
  }
  if (qualityGates.length > 0) {
    const reasons = [];
    for (const [evaluate, rule, label] of qualityGates) {
      const run = (gateCtx) => evaluate(payload, gateCtx, { getHierarchy, getChildren });
      if (silentActive) {
        const probe = runWithSilentProbeDataDir(effectiveCtx, conversationId, run);
        if (probe?.result) {
          appendEvent({
            ts: now,
            event: 'Stop',
            rule,
            action: 'silent_skip',
            conversationId,
            target: probe.events?.[0]?.target || label,
            reason: `临时静默期内已跳过 Stop ${label}门禁`
          }, { dataDir });
        }
      } else {
        const hit = run(effectiveCtx);
        if (hit) reasons.push(hit.reason);
      }
    }
    if (reasons.length > 0) {
      if (reasons.length > 1) {
        reasons.unshift('本次收尾有两项缺口，请一次处理。若审查后又修改源码，请在最后一次修改后实测，再统一回复。');
      }
      return withStopDraftRetentionNotice({ decision: 'continue', reason: reasons.join('\n\n') });
    }
  }

  return {};
}
