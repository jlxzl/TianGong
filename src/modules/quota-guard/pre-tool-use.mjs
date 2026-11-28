/**
 * Quota Guard - PreToolUse 处理器（覆盖规则 1 - 7 及 invoke_subagent 降档）
 * Phase 0 实测确认：
 * - swarm: toolCall.name === "swarm"，args 为小写键（action / name / model / brief）
 * - invoke_subagent: toolCall.name === "invoke_subagent"，args 为大驼峰键（TypeName / Role / Prompt / Model）
 */

import {
  estimateColdStartCostUsd,
  isSameNormalizedModel,
  isThirdPartyModel,
  normalizeModelId
} from '../../core/models.mjs';
import {
  getConversationHierarchy,
  MONITOR_NAME_REGEX,
  readLatestGeneration,
  readQuotaSamples,
  resolveSwarmTargetMember
} from '../../core/antigravity-db.mjs';
import { appendEvent } from '../../core/events.mjs';
import {
  buildThirdPartyWindDownReason,
  formatRoleTableText,
  formatShortModelDisplay,
  getCustomSubagentTypes,
  hasEscapeHatch,
  inferRoleModelByName,
  recordCustomSubagentType,
  shouldUseMultiAgentQuotaThresholds
} from './helpers.mjs';

function handleSwarmModelSwitch(payload, args, ctx) {
  const { settings, dataDir, appDataDir, now } = ctx;
  const qg = settings.modules.quotaGuard;
  const targetModel = String(args.model || '').trim();
  const explicitName = String(args.name || '').trim();
  const lastUserInput = String(payload.lastUserInput || '');

  // 规则 1：禁 3P 池并引导安全自动收尾
  if (
    qg.quota.blockThirdPartyPool &&
    targetModel &&
    isThirdPartyModel(targetModel) &&
    !hasEscapeHatch(lastUserInput, '#allow-3p')
  ) {
    const targetLabel = explicitName || 'coordinator';
    const reason = buildThirdPartyWindDownReason(targetModel);
    appendEvent({
      ts: now,
      event: 'PreToolUse',
      rule: 'block_3p_model_switch',
      action: 'deny',
      conversationId: payload.conversationId,
      target: `swarm.model(${targetLabel} -> ${targetModel})`,
      reason: `拦截切换至 3P 模型 ${targetModel}，已引导安全收尾`
    }, { dataDir });
    return { decision: 'deny', reason };
  }

  // 解析目标成员的真实会话 ID 与 agentName（支持 worker 切自身、切二级 helper、以及 monitor 省略 name 切自身）
  const needMemberLookup = Boolean(targetModel) && (
    qg.modelRouting.enforceMonitorModel ||
    qg.cacheProtection.blockDuplicateSameModelSwitch ||
    qg.cacheProtection.blockLargeCtxModelSwitch
  );
  if (!needMemberLookup) return {};

  const targetInfo = resolveSwarmTargetMember(
    payload.conversationId,
    explicitName,
    {
      appDataDir,
      resolveCustomSubagentNames: (ids) => getCustomSubagentTypes(ids, { dataDir, now })
    }
  );
  const targetMember = explicitName || targetInfo.agentName || 'coordinator';

  // monitor 看门狗锁定：禁止通过 swarm.model 将 monitor 切往非配置轻量模型（覆盖 monitor 省略 name 切自己）
  if (
    qg.modelRouting.enforceMonitorModel &&
    targetModel &&
    (MONITOR_NAME_REGEX.test(targetMember) || MONITOR_NAME_REGEX.test(targetInfo.agentName))
  ) {
    const targetMonitorModel = qg.modelRouting.roles.monitor;
    if (targetMonitorModel && !isSameNormalizedModel(targetModel, targetMonitorModel)) {
      const reason = `【天工 monitor 模型锁定】已拦截将看门狗 "${targetMember}" 切换为 "${targetModel}"，当前配置锁定为 ${targetMonitorModel}（可在天工设置面板修改）。`;
      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: 'enforce_monitor_model',
        action: 'deny',
        conversationId: payload.conversationId,
        target: `swarm.model(${targetMember} -> ${targetModel})`,
        reason: `拦截将 monitor 切换为非锁定模型 ${targetModel}`
      }, { dataDir });
      return { decision: 'deny', reason };
    }
  }

  // 解析目标会话的真实运行状态（用于规则 2 与规则 3）
  const needDbCheck = targetModel && (
    qg.cacheProtection.blockDuplicateSameModelSwitch ||
    qg.cacheProtection.blockLargeCtxModelSwitch
  );
  if (!needDbCheck) return {};

  const targetConvId = targetInfo.conversationId;
  const latestGen = targetConvId ? readLatestGeneration(targetConvId, { appDataDir }) : null;
  if (!latestGen) return {};

  // 规则 2：防同模型二次清缓存（swarm status 花名册重启滞后陷阱）
  if (
    qg.cacheProtection.blockDuplicateSameModelSwitch &&
    isSameNormalizedModel(latestGen.modelName, targetModel)
  ) {
    const cost = estimateColdStartCostUsd(latestGen.ctxTokens, targetModel);
    const ctxK = Math.round((latestGen.ctxTokens || 0) / 1000);
    const reason = [
      `【天工防二次清缓存】目标成员 "${targetMember}" 实际运行模型已是 ${formatShortModelDisplay(targetModel)}（${latestGen.normalizedModel}），无需重复调用 swarm(action="model")。`,
      `提示：客户端重启后 swarm status 花名册可能滞留旧模型名，重复切同模型会瞬间清空提示词缓存（当前约 ${ctxK}K tokens，预计避免白烧约 $${cost.extraWasteUsd.toFixed(2)}）。`
    ].join('\n');
    appendEvent({
      ts: now,
      event: 'PreToolUse',
      rule: 'block_duplicate_same_model_switch',
      action: 'deny',
      conversationId: payload.conversationId,
      target: `${targetMember} (${latestGen.normalizedModel})`,
      reason: `拦截重复切同模型（约 ${ctxK}K ctx）`,
      estimatedSavedUsd: cost.extraWasteUsd
    }, { dataDir });
    return { decision: 'deny', reason };
  }

  // 规则 3：防大上下文原地切模型（用户附带 #force，或 3P 目标且已附带 #allow-3p 时放行）
  const bypassLargeCtx = hasEscapeHatch(lastUserInput, '#force') ||
    (isThirdPartyModel(targetModel) && hasEscapeHatch(lastUserInput, '#allow-3p'));
  if (
    qg.cacheProtection.blockLargeCtxModelSwitch &&
    !bypassLargeCtx &&
    latestGen.ctxTokens >= qg.cacheProtection.largeCtxSwitchThresholdTokens
  ) {
    const decision = qg.cacheProtection.largeCtxSwitchAction === 'force_ask' ? 'force_ask' : 'deny';
    const cost = estimateColdStartCostUsd(latestGen.ctxTokens, targetModel);
    const ctxK = Math.round(latestGen.ctxTokens / 1000);
    const thresholdK = Math.round(qg.cacheProtection.largeCtxSwitchThresholdTokens / 1000);
    const reason = [
      `【天工大上下文切模型保护】成员 "${targetMember}" 当前上下文已达 ${ctxK}K tokens（阈值 ≥ ${thresholdK}K），原地切换至 ${targetModel} 会导致提示词缓存失效并触发 20 倍未命中输入计费（预计单次多花约 $${cost.extraWasteUsd.toFixed(2)}）。`,
      '建议改走「当前任务收口落盘提交 -> kill 退役旧 worker -> add 启动干净新 worker」路径（如确需原地强切请在消息中加入 #force）。'
    ].join('\n');
    appendEvent({
      ts: now,
      event: 'PreToolUse',
      rule: 'block_large_ctx_model_switch',
      action: decision,
      conversationId: payload.conversationId,
      target: `${targetMember} (${ctxK}K -> ${targetModel})`,
      reason: `拦截 ≥${thresholdK}K 原地切模型（当前 ${ctxK}K）`,
      estimatedSavedUsd: cost.extraWasteUsd
    }, { dataDir });
    return { decision, reason };
  }

  return {};
}

/**
 * 统一的低配额禁新派门禁（覆盖 swarm.add、invoke_subagent 与 run_workflow）
 */
function checkLowQuotaSpawnBlock(
  payload,
  ctx,
  { ruleName, actionDesc, targetLabel, forceMultiAgentThreshold = false }
) {
  const { settings, dataDir, appDataDir, quotaSamplesPath, now } = ctx;
  const qg = settings.modules.quotaGuard;
  const lastUserInput = String(payload.lastUserInput || '');
  if (!qg.quota.enabled || hasEscapeHatch(lastUserInput, '#continue')) return null;

  const quota = readQuotaSamples({
    quotaSamplesPath,
    appDataDir,
    freshnessMinutes: qg.quota.freshnessMinutes,
    now
  });
  if (!quota.fiveHour?.fresh && !quota.weekly?.fresh) return null;

  const hierarchy = getConversationHierarchy(payload.conversationId, {
    appDataDir,
    resolveCustomSubagentNames: (ids) => getCustomSubagentTypes(ids, { dataDir, now })
  });
  const useMultiAgentThresholds = forceMultiAgentThreshold || shouldUseMultiAgentQuotaThresholds(hierarchy);

  const hit5hSoft = Boolean(
    useMultiAgentThresholds &&
    quota.fiveHour?.fresh &&
    quota.fiveHour.remainingPct <= qg.quota.swarm5hSoftFreezePct
  );
  const hitWeeklyHard = Boolean(
    quota.weekly?.fresh &&
    quota.weekly.remainingPct <= qg.quota.weeklyWindDownPct
  );
  const hit5hHard = Boolean(
    quota.fiveHour?.fresh &&
    quota.fiveHour.remainingPct <= (useMultiAgentThresholds ? qg.quota.swarm5hHardWindDownPct : qg.quota.singleSession5hWindDownPct)
  );

  if (!hit5hSoft && !hit5hHard && !hitWeeklyHard) return null;

  const reasons = [];
  if (quota.fiveHour?.fresh && (hit5hSoft || hit5hHard)) {
    reasons.push(`Gemini 5h 仅剩 ${quota.fiveHour.remainingPct}%`);
  }
  if (quota.weekly?.fresh && hitWeeklyHard) {
    reasons.push(`Gemini 周限额仅剩 ${quota.weekly.remainingPct}%`);
  }

  const nextStep = hierarchy.self.isChild
    ? '当前为子会话：请立即停止派生下级，收口当前最小原子成果并回报顶层主会话，由主会话统一汇总交接（如用户明确要求继续，请在消息中加入 #continue）。'
    : '请由主会话统一通知在途 worker/子代理完成当前最小原子步骤并回报，核对各工作区 git status 后安全收尾并生成新会话提示词（如用户明确要求继续，请在消息中加入 #continue）。';

  const reason = [
    `【天工低配额只收不发】当前已进入低配额保护区（${reasons.join('，')}），禁止调用 ${actionDesc}。`,
    nextStep
  ].join('\n');

  appendEvent({
    ts: now,
    event: 'PreToolUse',
    rule: ruleName,
    action: 'deny',
    conversationId: payload.conversationId,
    target: targetLabel,
    reason: `低配额禁新派：${reasons.join('，')}`
  }, { dataDir });

  return { decision: 'deny', reason };
}

function handleSwarmAdd(payload, args, ctx) {
  const { settings, dataDir, now } = ctx;
  const qg = settings.modules.quotaGuard;
  const workerName = String(args.name || '').trim();
  const requestedModel = String(args.model || '').trim();
  const lastUserInput = String(payload.lastUserInput || '');

  // 规则 4：禁 3P 建 worker
  if (
    qg.quota.blockThirdPartyPool &&
    requestedModel &&
    isThirdPartyModel(requestedModel) &&
    !hasEscapeHatch(lastUserInput, '#allow-3p')
  ) {
    const reason = [
      `【天工禁切 3P 防护】已拦截为 Swarm worker "${workerName || 'unnamed'}" 分配第三方池模型 "${requestedModel}"。`,
      '请改用天工配置表中的 Gemini 模型，或在用户消息中加入 #allow-3p 临时放行。'
    ].join('\n');
    appendEvent({
      ts: now,
      event: 'PreToolUse',
      rule: 'block_3p_swarm_add',
      action: 'deny',
      conversationId: payload.conversationId,
      target: `swarm.add(${workerName || 'unnamed'} : ${requestedModel})`,
      reason: `拦截 3P worker 创建（${requestedModel}）`
    }, { dataDir });
    return { decision: 'deny', reason };
  }

  // 规则 5：低配额只收不发（禁止新增 worker；单次批量拉起多个 worker 时直接适用多代理 5% 线）
  const isBatchAdd = Number(args.n || 1) > 1 || (Array.isArray(args.tasks) && args.tasks.length > 1);
  const lowQuotaDeny = checkLowQuotaSpawnBlock(payload, ctx, {
    ruleName: 'quota_swarm_block_add',
    actionDesc: `swarm(action="add") 新增 worker "${workerName || 'unnamed'}"`,
    targetLabel: `swarm.add(${workerName || 'unnamed'})`,
    forceMultiAgentThreshold: isBatchAdd
  });
  if (lowQuotaDeny) return lowQuotaDeny;

  // 规则 6：monitor 看门狗强制锁定轻量模型
  if (qg.modelRouting.enforceMonitorModel && MONITOR_NAME_REGEX.test(workerName)) {
    const targetMonitorModel = qg.modelRouting.roles.monitor;
    if (targetMonitorModel && !isSameNormalizedModel(requestedModel, targetMonitorModel)) {
      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: 'enforce_monitor_model',
        action: 'overwrite',
        conversationId: payload.conversationId,
        target: `${workerName} (${requestedModel || '未指定'} -> ${targetMonitorModel})`,
        reason: `已将 monitor 模型自动锁定为 ${targetMonitorModel}`
      }, { dataDir });
      return {
        decision: 'allow',
        overwrite: { model: targetMonitorModel }
      };
    }
    return {};
  }

  // 规则 7：显式声明模型（空值以及 auto/inherit/default 均视作未显式指定具体模型）
  if (qg.modelRouting.requireExplicitSwarmModel && !normalizeModelId(requestedModel)) {
    if (qg.modelRouting.autoFillModelByRoleName) {
      const inferred = inferRoleModelByName(workerName, qg.modelRouting.roles);
      if (inferred) {
        appendEvent({
          ts: now,
          event: 'PreToolUse',
          rule: 'autofill_swarm_model',
          action: 'overwrite',
          conversationId: payload.conversationId,
          target: `${workerName} (空 -> ${inferred})`,
          reason: `按角色命名规范自动补填模型 ${inferred}`
        }, { dataDir });
        return {
          decision: 'allow',
          overwrite: { model: inferred }
        };
      }
    }

    const reason = [
      `【天工显式模型门禁】创建 Swarm worker "${workerName || 'unnamed'}" 时未显式指定 model，默认继承高价主会话模型易造成额度浪费。请显式传入 model 参数：`,
      formatRoleTableText(settings)
    ].join('\n');
    appendEvent({
      ts: now,
      event: 'PreToolUse',
      rule: 'require_explicit_swarm_model',
      action: 'deny',
      conversationId: payload.conversationId,
      target: `swarm.add(${workerName || 'unnamed'})`,
      reason: '未显式指定 worker model，已退回并附最新角色配置表'
    }, { dataDir });
    return { decision: 'deny', reason };
  }

  return {};
}

function handleInvokeSubagent(payload, args, ctx) {
  const { settings, dataDir, now } = ctx;
  const qg = settings.modules.quotaGuard;
  const typeName = String(args.TypeName ?? args.typeName ?? '').trim().toLowerCase();

  // 低配额保护区内禁止派生新子代理（内置与自定义子智能体统一拦截）
  const lowQuotaDeny = checkLowQuotaSpawnBlock(payload, ctx, {
    ruleName: 'quota_subagent_block_invoke',
    actionDesc: `invoke_subagent 派生子代理 "${typeName || 'unnamed'}"`,
    targetLabel: `invoke_subagent(${typeName || 'unnamed'})`
  });
  if (lowQuotaDeny) return lowQuotaDeny;

  // 登记自定义子代理类型名，供 Stop 审改门禁与 PreInvocation 会话树分类精准排除 Swarm 误判
  if (typeName) {
    recordCustomSubagentType(payload.conversationId, typeName, { dataDir, now });
  }

  if (!qg.modelRouting.enforceResearchSubagentFlash) return {};

  const targetModel = qg.modelRouting.researchSubagentModel;
  if (!targetModel || targetModel === 'inherit') return {};

  const allowedTypes = new Set(
    (qg.modelRouting.readOnlySubagentTypes || ['research']).map((t) => String(t).trim().toLowerCase())
  );
  if (!typeName || !allowedTypes.has(typeName)) return {};

  const currentModel = String(args.Model ?? args.model ?? '').trim().toLowerCase();
  if (currentModel && currentModel !== 'inherit') return {};

  // Phase 0 实测确认：invoke_subagent 原生参数为大驼峰 Model
  const modelKey = 'Model' in args ? 'Model' : ('model' in args ? 'model' : 'Model');
  appendEvent({
    ts: now,
    event: 'PreToolUse',
    rule: 'enforce_research_subagent_model',
    action: 'overwrite',
    conversationId: payload.conversationId,
    target: `subagent(${typeName}: ${currentModel || '未指定'} -> ${targetModel})`,
    reason: `只读子代理 ${typeName} 自动降档为 ${targetModel}`
  }, { dataDir });

  return {
    decision: 'allow',
    overwrite: { [modelKey]: targetModel }
  };
}

function handleRunWorkflow(payload, args, ctx) {
  const desc = String(args.Description ?? args.description ?? '').trim().slice(0, 48);
  // run_workflow 本身属于批量多代理编排，直接适用多代理 5% 只收不发阈值
  const lowQuotaDeny = checkLowQuotaSpawnBlock(payload, ctx, {
    ruleName: 'quota_workflow_block_run',
    actionDesc: `run_workflow 启动批量工作流${desc ? ` "${desc}"` : ''}`,
    targetLabel: `run_workflow(${desc || 'script'})`,
    forceMultiAgentThreshold: true
  });
  if (lowQuotaDeny) return lowQuotaDeny;
  return {};
}

export function handlePreToolUse(payload, ctx) {
  const { settings } = ctx;
  const qg = settings?.modules?.quotaGuard;
  if (!settings?.enabled || !qg?.enabled) return {};

  const toolName = String(payload?.toolCall?.name || '').trim().toLowerCase();
  const args = payload?.toolCall?.args && typeof payload.toolCall.args === 'object'
    ? payload.toolCall.args
    : {};

  if (toolName === 'swarm') {
    const action = String(args.action || '').trim().toLowerCase();
    if (action === 'model') return handleSwarmModelSwitch(payload, args, ctx);
    if (action === 'add') return handleSwarmAdd(payload, args, ctx);
    return {};
  }

  if (toolName === 'invoke_subagent') {
    return handleInvokeSubagent(payload, args, ctx);
  }

  if (toolName === 'run_workflow') {
    return handleRunWorkflow(payload, args, ctx);
  }

  return {};
}
