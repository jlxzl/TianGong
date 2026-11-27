/**
 * Quota Guard - Stop 处理器（Swarm 未审查防偷懒兜底门禁）
 *
 * Phase 0 实测关键发现：
 * - Antigravity 2.31 下 Stop 续跑时 payload.continuationActive 可能仍为 false，
 *   但 payload.executionNum 会从 0 递增为 1, 2...。
 * - 因此本处理器采用三重防死循环护栏：
 *   1. !payload.continuationActive
 *   2. (payload.executionNum ?? 0) === 0
 *   3. 持久化去重键 `${conversationId}::stopReviewGate`
 */

import { getSwarmChildren, readQuotaSamples } from '../../core/antigravity-db.mjs';
import { appendEvent } from '../../core/events.mjs';
import { hasStateKey, markStateKey } from '../../core/state.mjs';
import { getCustomSubagentTypes, hasEscapeHatch, isConversationInWindDown } from './helpers.mjs';

export function handleStop(payload, ctx) {
  const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = ctx;
  const qg = settings?.modules?.quotaGuard;
  if (!settings?.enabled || !qg?.enabled) return {};
  if (!qg.swarmWorkflow.autoReviewLoopEnabled || !qg.swarmWorkflow.stopGateRequireReview) {
    return {};
  }

  const conversationId = String(payload.conversationId || '');
  if (!conversationId) return {};

  // 仅在模型正常无工具结束时介入
  if (payload.terminationReason !== 'NO_TOOL_CALL') return {};

  // 三重防死循环护栏（第 1、2 重：continuationActive 与 executionNum 严格等于 0，NaN 亦直接放行）
  if (payload.continuationActive) return {};
  if (Number(payload.executionNum ?? 0) !== 0) return {};

  const lastUserInput = String(payload.lastUserInput || '');
  if (hasEscapeHatch(lastUserInput, '#skip-review')) return {};

  // 低配额收尾或 Swarm 5% 只收不发态下不再强行续跑审改，避免与规则 5 禁新派工冲突
  if (qg.quota.enabled) {
    const quota = readQuotaSamples({
      quotaSamplesPath,
      appDataDir,
      freshnessMinutes: qg.quota.freshnessMinutes,
      now
    });
    if (isConversationInWindDown(conversationId, quota, qg, { dataDir, now, includeSoftFreeze: true })) {
      return {};
    }
  }

  // 三重防死循环护栏（第 3 重：持久化去重键）
  const dedupeKey = `${conversationId}::stopReviewGate`;
  if (hasStateKey(dedupeKey, { dataDir, now })) return {};

  // 查询本会话派出的 Swarm worker（已自动排除内置及运行期登记的自定义子代理）
  const customSubagentNames = getCustomSubagentTypes([conversationId], { dataDir, now });
  const children = getSwarmChildren(conversationId, { appDataDir, customSubagentNames });
  if (!children.hasNonMonitorWorker || children.hasReviewWorker) {
    return {};
  }

  markStateKey(dedupeKey, { workers: children.allWorkers.length }, { dataDir, now });
  const reason = [
    '【天工审改闭环门禁】检测到本 Swarm 会话已派出实施 worker，但尚未派出独立代码审查员（名称含 review）。',
    '请按天工编排协议补充 1 名独立只读代码审查员 + Fixer 完成审改 LOOP；若本次确属纯调研或零代码改动，请向用户简要说明原因后即可正常结束（或在消息中附带 #skip-review）。'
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

  return {
    decision: 'continue',
    reason
  };
}
