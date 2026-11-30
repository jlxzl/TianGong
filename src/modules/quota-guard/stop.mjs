/**
 * Quota Guard - Stop 处理器（Swarm 未审查防偷懒兜底门禁）
 *
 * 护栏与防误伤机制：
 * 1. 仅顶层主会话生效（排除 Swarm worker / helper / 子代理 / 工作流子智能体）
 * 2. 等待态避让：payload.fullyIdle === false 或仍有运行中非 monitor worker 时不打断、不消耗去重键
 * 3. 三重防死循环护栏：!continuationActive + executionNum === 0 + 按实施批次锚定的持久化去重键
 * 4. 多阶段批次感知：新一波实施 worker 晚于历史审查员时重新生效，避免第 2 阶段起失效
 */

import { getConversationHierarchy, getSwarmChildren, readQuotaSamples } from '../../core/antigravity-db.mjs';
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

  // 后台任务尚未全部空闲（等待派出的 worker / 子任务回报）时直接放行，绝不提前误唤醒并烧毁去重键
  if (payload.fullyIdle === false) return {};

  // 三重防死循环护栏（第 1、2 重：continuationActive 与 executionNum 严格等于 0，NaN 亦直接放行）
  if (payload.continuationActive) return {};
  if (Number(payload.executionNum ?? 0) !== 0) return {};

  const lastUserInput = String(payload.lastUserInput || '');
  if (hasEscapeHatch(lastUserInput, '#skip-review')) return {};

  // 排除一切非顶层子会话（例如 L2 worker 自行派生 helper 后汇报结束，严禁强迫 worker 自己开审改 LOOP）
  const hierarchy = getConversationHierarchy(conversationId, {
    appDataDir,
    resolveCustomSubagentNames: (ids) => getCustomSubagentTypes(ids, { dataDir, now })
  });
  if (hierarchy.self.isChild) return {};

  // 低配额收尾或 Swarm 5% 只收不发态下不再强行续跑审改，避免与规则 5 禁新派工冲突
  if (qg.quota.enabled) {
    const quota = readQuotaSamples({
      quotaSamplesPath,
      dataDir,
      appDataDir,
      freshnessMinutes: qg.quota.freshnessMinutes,
      now
    });
    if (isConversationInWindDown(conversationId, quota, qg, { dataDir, now, includeSoftFreeze: true })) {
      return {};
    }
  }

  // 查询本会话派出的 Swarm worker（已自动排除内置及运行期登记的自定义子代理）
  const customSubagentNames = getCustomSubagentTypes([conversationId], { dataDir, now });
  const children = getSwarmChildren(conversationId, { appDataDir, customSubagentNames });
  if (!children.hasNonMonitorWorker) {
    return {};
  }

  // 若仍有实施 worker 处于运行态（未 killed 且 RUNNING/not_fully_idle），说明 Coordinator 仅在等待回报，直接放行
  if (children.runningNonMonitorWorkers.length > 0) {
    return {};
  }

  // 若当前最新实施批次已有审查员，放行
  if (children.hasReviewForLatestBatch) {
    return {};
  }

  // 三重防死循环护栏（第 3 重：按最新非审查实施 worker 批次锚定去重键，同一波只提醒 1 次，下阶段新派工可重新介入）
  const batchId = children.latestNonMonitorId || 'default';
  const dedupeKey = `${conversationId}::stopReviewGate::${batchId}`;
  if (hasStateKey(dedupeKey, { dataDir, now })) return {};

  markStateKey(dedupeKey, { workers: children.allWorkers.length, batchId }, { dataDir, now });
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
