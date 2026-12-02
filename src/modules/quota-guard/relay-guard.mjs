/**
 * Quota Guard - 长任务阶段自动接力 Hook 联动守卫（PreInvocation 规则 11 + Stop 防忘拉兜底）
 *
 * 护栏与防误伤机制：
 * 1. 仅对已显式绑定 .claude/relay-state.json 的顶层主会话生效（未登记接力的交互会话 O(1) 零开销短路）
 * 2. PreInvocation 亮灯不打断当前工作：去重提示本阶段/本卡提交闭环并退役 worker 后执行 relay-cli.mjs handoff
 * 3. Stop 仅在 NO_TOOL_CALL + fullyIdle + !continuationActive + executionNum === 0 + 无在途业务 worker + 非低配额
 *    + 已越换棒红线 + 仍有剩余阶段 + 尚未拉起下一棒时兜底拦截 1 次（按阶段与棒次持久化去重）
 */

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { appendEvent } from '../../core/events.mjs';
import { evaluateRelayReadiness, getRelayBinding } from '../../core/relay.mjs';
import { hasStateKey, markStateKey } from '../../core/state.mjs';
import { hasEscapeHatch } from './helpers.mjs';

function resolveRelayCliPath() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const bundled = join(here, 'relay-cli.mjs');
    if (existsSync(bundled)) return bundled.replace(/\\/g, '/');
    const repoDist = resolve(here, '../../../dist/relay-cli.mjs');
    if (existsSync(repoDist)) return repoDist.replace(/\\/g, '/');
  } catch {
    // 忽略路径解析异常，回退默认插件运行路径
  }
  return join(homedir(), '.gemini', 'config', 'plugins', 'tiangong', 'dist', 'relay-cli.mjs').replace(/\\/g, '/');
}

function buildPreInvocationRelayMessage(evalRes) {
  const ws = String(evalRes.state?.workspaceRoot || '').replace(/\\/g, '/');
  const cliPath = resolveRelayCliPath();
  const nextStage = evalRes.targetStage;
  const stageDesc = nextStage ? `${nextStage.id}（${nextStage.title}）` : '剩余阶段';
  const boardFile = String(evalRes.state?.boardFile || '.claude/execution-board.md').replace(/\\/g, '/');

  return [
    `【天工阶段接力换棒提醒】当前主会话已触达质量/成本换棒红线（${evalRes.reasons.join('；')}）。`,
    `- 剩余目标：${stageDesc}（剩余 ${evalRes.metrics.remainingCount} 项，已接力 ${evalRes.metrics.hopCount} 棒）`,
    '- 操作指引（勿半路中断）：请专注把当前任务卡或阶段做到构建测试全绿、提交基线 commit、退役全部业务 worker 并更新交接板 `' + boardFile + '`；',
    `- 完成后切勿在当前会话继续开启下一个大阶段，请直接运行确定性接力命令拉起全新干净会话：`,
    `  node "${cliPath}" handoff --workspace "${ws}"`,
    '- 如本次确需留在当前会话收官，可在消息中附带 #skip-relay 跳过提醒；若已全部收官请运行 `stop` 子命令结束接力链。'
  ].join('\n');
}

function buildStopRelayGateReason(evalRes) {
  const ws = String(evalRes.state?.workspaceRoot || '').replace(/\\/g, '/');
  const cliPath = resolveRelayCliPath();
  const nextStage = evalRes.targetStage;
  const stageDesc = nextStage ? `${nextStage.id}（${nextStage.title}）` : '后续阶段';
  const boardFile = String(evalRes.state?.boardFile || '.claude/execution-board.md').replace(/\\/g, '/');

  return [
    `【天工阶段接力防忘拉兜底】检测到本会话已绑定自动接力计划且触达换棒红线（${evalRes.reasons.join('；')}），尚有未完成阶段（下一步：${stageDesc}），但尚未拉起下一棒新会话。`,
    `请核对工作区已提交基线 commit 且交接板 ${boardFile} 已更新，然后执行以下命令拉起并核验下一棒会话：`,
    `node "${cliPath}" handoff --workspace "${ws}"`,
    '若全部阶段均已彻底完成，或本次因硬停止/人工暂停有意终止，请运行 `stop` 结束接力链或在消息中附带 #skip-relay 后即可正常结束。'
  ].join('\n');
}

/**
 * PreInvocation 规则 11：已绑定接力会话触达换棒红线时注入去重提示
 */
export function evaluateRelayPreInvocation(payload, ctx, { getHierarchy } = {}) {
  const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = ctx;
  const sr = settings?.modules?.quotaGuard?.sessionRelay;
  if (!sr?.enabled) return null;

  const conversationId = String(payload?.conversationId || '');
  if (!conversationId) return null;

  const lastUserInput = String(payload?.lastUserInput || '');
  if (hasEscapeHatch(lastUserInput, '#skip-relay')) return null;

  // O(1) 快速短路：未绑定接力状态的普通会话直接放行，零 SQLite 与文件开销
  const workspaceHint = String(payload?.workspaceRoot || payload?.cwd || '').trim();
  const binding = getRelayBinding(conversationId, { dataDir, now });
  if (!binding && !workspaceHint) return null;

  const evalRes = evaluateRelayReadiness(conversationId, {
    settings,
    dataDir,
    appDataDir,
    quotaSamplesPath,
    workspaceRoot: workspaceHint,
    now,
    includeQuotaCheck: true
  });
  if (!evalRes.active || !evalRes.shouldRelay) return null;

  if (typeof getHierarchy === 'function') {
    const hierarchy = getHierarchy();
    if (hierarchy?.self?.isChild) return null;
  }

  // 按「阶段 ID + 棒次 + 是否已压缩」去重：同一棒正常只亮灯 1 次，若后续首次撞上被动压缩再补亮 1 次
  const stageKey = evalRes.targetStage?.id || 'stage';
  const compTag = evalRes.metrics.compactionCount >= sr.maxCompactions ? 'compacted' : 'watermark';
  const dedupeKey = `${conversationId}::relayRemind::${evalRes.metrics.hopCount}::${stageKey}::${compTag}`;
  if (hasStateKey(dedupeKey, { dataDir, now })) return null;

  markStateKey(dedupeKey, {
    stageId: stageKey,
    hopCount: evalRes.metrics.hopCount,
    ctxTokens: evalRes.metrics.ctxTokens,
    compactionCount: evalRes.metrics.compactionCount
  }, { dataDir, now });

  appendEvent({
    ts: now,
    event: 'PreInvocation',
    rule: 'relay_should_handoff',
    action: 'inject',
    conversationId,
    target: `${stageKey} (${evalRes.metrics.ctxK}K / cp=${evalRes.metrics.compactionCount})`,
    reason: evalRes.reasons.join('；')
  }, { dataDir });

  return {
    injectSteps: [
      {
        systemMessage: { systemMessage: buildPreInvocationRelayMessage(evalRes) }
      }
    ]
  };
}

/**
 * Stop 防忘拉兜底门禁：满足换棒条件却未拉起下一棒即准备退出时，拦截一次促其执行 handoff
 */
export function evaluateRelayStopGate(payload, ctx, { getHierarchy } = {}) {
  const { settings, dataDir, appDataDir, quotaSamplesPath, now = Date.now() } = ctx;
  const sr = settings?.modules?.quotaGuard?.sessionRelay;
  if (!sr?.enabled) return null;

  const conversationId = String(payload?.conversationId || '');
  if (!conversationId) return null;

  const lastUserInput = String(payload?.lastUserInput || '');
  if (hasEscapeHatch(lastUserInput, '#skip-relay')) return null;

  const workspaceHint = String(payload?.workspaceRoot || payload?.cwd || '').trim();
  const binding = getRelayBinding(conversationId, { dataDir, now });
  if (!binding && !workspaceHint) return null;

  const evalRes = evaluateRelayReadiness(conversationId, {
    settings,
    dataDir,
    appDataDir,
    quotaSamplesPath,
    workspaceRoot: workspaceHint,
    now,
    includeQuotaCheck: true
  });
  if (!evalRes.active || !evalRes.shouldRelay) return null;

  // 若仍有在途业务 worker 尚未退役，说明还在等 worker 回报，绝不误拦
  if ((evalRes.metrics.activeBusinessWorkers || []).length > 0) return null;

  // 确认当前会话尚未拉起过下一棒（若已拉起则放行退出）
  const alreadySpawned = (evalRes.state?.hops || []).some(
    (h) => h.fromConversationId === conversationId && h.toConversationId
  );
  if (alreadySpawned) return null;

  if (typeof getHierarchy === 'function') {
    const hierarchy = getHierarchy();
    if (hierarchy?.self?.isChild) return null;
  }

  // 三重防死循环第 3 重：按棒次与目标阶段持久化去重，每棒最多兜底拦截 1 次
  const stageKey = evalRes.targetStage?.id || 'stage';
  const dedupeKey = `${conversationId}::relayStopGate::${evalRes.metrics.hopCount}::${stageKey}`;
  if (hasStateKey(dedupeKey, { dataDir, now })) return null;

  markStateKey(dedupeKey, {
    stageId: stageKey,
    hopCount: evalRes.metrics.hopCount
  }, { dataDir, now });

  appendEvent({
    ts: now,
    event: 'Stop',
    rule: 'relay_stop_require_handoff',
    action: 'continue',
    conversationId,
    target: `Relay ${stageKey} (剩余 ${evalRes.metrics.remainingCount} 项)`,
    reason: `触达换棒红线且尚有后续阶段却未拉起下一棒，已触发一次兜底续跑`
  }, { dataDir });

  return {
    decision: 'continue',
    reason: buildStopRelayGateReason(evalRes)
  };
}
