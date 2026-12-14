/**
 * Quota Guard - PreToolUse 处理器（覆盖规则 1 - 7 及 invoke_subagent 降档；放行后接记忆送达：派工补注、命令与行为条件提醒）
 * Phase 0 实测确认：
 * - swarm: toolCall.name === "swarm"，args 为小写键（action / name / model / brief）
 * - invoke_subagent: toolCall.name === "invoke_subagent"，args 为大驼峰键（TypeName / Role / Prompt / Model）
 */

import {
  classifyLightweightModel,
  estimateColdStartCostUsd,
  estimateLightweightRouteSavedUsd,
  isSameNormalizedModel,
  isThirdPartyModel,
  normalizeModelId
} from '../../core/models.mjs';
import { redactCredentialText } from '../../core/privacy-redact.mjs';
import {
  emptyHostHierarchy,
  emptyHostQuota,
  hostHierarchy,
  hostLatestGeneration,
  hostQuotaSamples,
  hostSwarmChildren,
  isSwarmSystemRoleName,
  MONITOR_NAME_REGEX,
  resolveSwarmTargetMemberFromHierarchy
} from '../../core/host-facts.mjs';
import { appendEvent } from '../../core/events.mjs';
import { recordLightweightRoute } from '../../core/routing-stats.mjs';
import { evaluateBlueprintPreToolSpawnGate } from './blueprint-guard.mjs';
import { evaluateDailyReviewCommitGate, isGitCommitCommand } from './daily-review-guard.mjs';
import { evaluateRelayPreToolSpawnGate } from './relay-guard.mjs';
import { evaluateRepoHygieneCommitGate } from './repo-hygiene-guard.mjs';
import { evaluateSafetyFence } from './safety-fence.mjs';
import {
  buildThirdPartyWindDownReason,
  formatRoleTableText,
  formatShortModelDisplay,
  getCustomSubagentTypes,
  hasEscapeHatch,
  inferRoleMatchByName,
  isSilentActive,
  recordCustomSubagentType,
  resolveEffectiveHookCtx,
  runWithSilentProbeDataDir,
  shouldUseMultiAgentQuotaThresholds
} from './helpers.mjs';
import { applyMemoryDeliveryPreToolUse } from './memory-delivery.mjs';

function resolveSwarmAddCount(args) {
  if (Array.isArray(args?.tasks) && args.tasks.length > 0) {
    return Math.min(50, args.tasks.length);
  }
  const n = Number(args?.n);
  if (Number.isFinite(n) && n >= 1) {
    return Math.min(50, Math.floor(n));
  }
  return 1;
}

/**
 * 放行轻量模型（Hydrogen / Flash）时独立累计正反馈分流统计（绝不写入 events.jsonl 污染拦截明细）
 */
function trackLightweightPass(effectiveModel, { tool, count = 1, isMonitor = false }, { dataDir, now }) {
  const family = classifyLightweightModel(effectiveModel);
  if (!family) return;
  const estimatedSavedUsd = estimateLightweightRouteSavedUsd(family, {
    source: tool === 'swarmAdd' ? 'swarm_add' : 'invoke_subagent',
    count,
    isMonitor
  });
  recordLightweightRoute({
    family,
    tool,
    count,
    estimatedSavedUsd,
    now
  }, { dataDir });
}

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

  const targetInfo = resolveSwarmTargetMemberFromHierarchy(
    payload.conversationId,
    explicitName,
    hostHierarchy(payload.conversationId, {
      appDataDir,
      resolveCustomSubagentNames: (ids) => getCustomSubagentTypes(ids, { dataDir, now })
    }) || emptyHostHierarchy(payload.conversationId)
  );
  const targetMember = explicitName || targetInfo.agentName || 'coordinator';

  // 系统角色（monitor 看门狗 / narrator 叙事观察员）锁定：禁止通过 swarm.model 切往非配置轻量模型（覆盖省略 name 切自己）
  if (
    qg.modelRouting.enforceMonitorModel &&
    targetModel &&
    (isSwarmSystemRoleName(targetMember) || isSwarmSystemRoleName(targetInfo.agentName))
  ) {
    const targetMonitorModel = qg.modelRouting.roles.monitor;
    if (targetMonitorModel && !isSameNormalizedModel(targetModel, targetMonitorModel)) {
      const isMonitorTarget = MONITOR_NAME_REGEX.test(targetMember) || MONITOR_NAME_REGEX.test(targetInfo.agentName);
      const reason = isMonitorTarget
        ? `【天工 monitor 模型锁定】已拦截将看门狗 "${targetMember}" 切换为 "${targetModel}"，当前配置锁定为 ${targetMonitorModel}（可在天工设置面板修改）。`
        : `【天工系统角色模型锁定】已拦截将叙事观察员 "${targetMember}" 切换为 "${targetModel}"，当前配置锁定为 ${targetMonitorModel}（可在天工设置面板修改）。`;
      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: 'enforce_monitor_model',
        action: 'deny',
        conversationId: payload.conversationId,
        target: `swarm.model(${targetMember} -> ${targetModel})`,
        reason: `拦截将 ${isMonitorTarget ? 'monitor' : 'narrator'} 切换为非锁定模型 ${targetModel}`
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
  const latestGen = targetConvId ? hostLatestGeneration(targetConvId, { appDataDir }) : null;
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

  const quota = hostQuotaSamples({
    quotaSamplesPath,
    dataDir,
    appDataDir,
    forProtection: true,
    freshnessMinutes: qg.quota.freshnessMinutes,
    now
  }) || emptyHostQuota();
  // 个人 Gemini API Key（BYOK）生效时豁免订阅低配额禁新派拦截，规则 1-7 与防切 3P 仍完整生效
  if (quota?.byok?.active) return null;
  if (!quota.fiveHour?.fresh && !quota.weekly?.fresh) return null;

  const hierarchy = hostHierarchy(payload.conversationId, {
    appDataDir,
    resolveCustomSubagentNames: (ids) => getCustomSubagentTypes(ids, { dataDir, now })
  }) || emptyHostHierarchy(payload.conversationId);
  const useMultiAgentThresholds = forceMultiAgentThreshold || shouldUseMultiAgentQuotaThresholds(hierarchy);

  const hard5hThreshold = useMultiAgentThresholds
    ? qg.quota.swarm5hHardWindDownPct
    : qg.quota.singleSession5hWindDownPct;

  const hit5hHard = Boolean(
    quota.fiveHour?.fresh &&
    quota.fiveHour.remainingPct <= hard5hThreshold
  );
  const hitWeeklyHard = Boolean(
    quota.weekly?.fresh &&
    quota.weekly.remainingPct <= qg.quota.weeklyWindDownPct
  );
  const hit5hSoft = Boolean(
    useMultiAgentThresholds &&
    !hit5hHard &&
    quota.fiveHour?.fresh &&
    quota.fiveHour.remainingPct <= qg.quota.swarm5hSoftFreezePct
  );
  const hitWeeklySoft = Boolean(
    useMultiAgentThresholds &&
    !hitWeeklyHard &&
    quota.weekly?.fresh &&
    quota.weekly.remainingPct <= qg.quota.weeklySoftFreezePct
  );

  if (!hit5hHard && !hitWeeklyHard && !hit5hSoft && !hitWeeklySoft) return null;

  const reasons = [];
  if (hit5hHard) {
    reasons.push(`Gemini 5h 窗口仅剩 ${quota.fiveHour.remainingPct}%（强收尾线 ≤ ${hard5hThreshold}%）`);
  } else if (hit5hSoft) {
    reasons.push(`Gemini 5h 窗口仅剩 ${quota.fiveHour.remainingPct}%（只收不发软冻结线 ≤ ${qg.quota.swarm5hSoftFreezePct}%）`);
  }
  if (hitWeeklyHard) {
    reasons.push(`Gemini 周限额仅剩 ${quota.weekly.remainingPct}%（强收尾线 ≤ ${qg.quota.weeklyWindDownPct}%）`);
  } else if (hitWeeklySoft) {
    reasons.push(`Gemini 周限额仅剩 ${quota.weekly.remainingPct}%（只收不发软冻结线 ≤ ${qg.quota.weeklySoftFreezePct}%）`);
  }

  const isHard = hit5hHard || hitWeeklyHard;
  const stageTag = isHard ? '强收尾' : '只收不发';
  const headline = isHard
    ? `【天工低配额强收尾·禁新派】当前已触达低配额强收尾线（${reasons.join('，')}），禁止调用 ${actionDesc}。`
    : `【天工低配额只收不发】当前已进入低配额软冻结保护区（${reasons.join('，')}），禁止调用 ${actionDesc}。`;

  const nextStep = hierarchy.self.isChild
    ? '当前为子会话：请立即停止派生下级，收口当前最小原子成果并回报顶层主会话，由主会话统一汇总交接（如用户明确要求继续，请在消息中加入 #continue）。'
    : '请由主会话统一通知在途 worker/子代理完成当前最小原子步骤并回报，核对各工作区 git status 后安全收尾并生成新会话提示词（如用户明确要求继续，请在消息中加入 #continue）。';

  const reason = [headline, nextStep].join('\n');

  appendEvent({
    ts: now,
    event: 'PreToolUse',
    rule: ruleName,
    action: 'deny',
    conversationId: payload.conversationId,
    target: targetLabel,
    reason: `低配额禁新派（${stageTag}）：${reasons.join('，')}`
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

  // 规则 5：低配额只收不发（禁止新增 worker；单次批量拉起多个 worker 时直接适用多代理软冻结线）
  const workerCount = resolveSwarmAddCount(args);
  const isBatchAdd = workerCount > 1;
  const lowQuotaDeny = checkLowQuotaSpawnBlock(payload, ctx, {
    ruleName: 'quota_swarm_block_add',
    actionDesc: `swarm(action="add") 新增 worker "${workerName || 'unnamed'}"`,
    targetLabel: `swarm.add(${workerName || 'unnamed'})`,
    forceMultiAgentThreshold: isBatchAdd
  });
  if (lowQuotaDeny) return lowQuotaDeny;

  // 延迟解析会话层级供蓝图门禁与接力换棒硬闸共用
  let cachedHierarchy = null;
  const getHierarchy = () => {
    if (!cachedHierarchy) {
      cachedHierarchy = hostHierarchy(payload.conversationId, {
        appDataDir: ctx.appDataDir,
        resolveCustomSubagentNames: (ids) => getCustomSubagentTypes(ids, { dataDir, now })
      }) || emptyHostHierarchy(payload.conversationId);
    }
    return cachedHierarchy;
  };

  // 规则 5.5：Swarm 5 段全链路蓝图前置门禁（缺蓝图 / 待确认 / Wave 0 未冻结 / 同波 writeScopes 碰撞拦截，逃生口 #skip-plan）
  if (isSilentActive(now, { dataDir })) {
    const bpProbe = runWithSilentProbeDataDir(ctx, payload.conversationId, (probeCtx) =>
      evaluateBlueprintPreToolSpawnGate(payload, args, probeCtx, { getHierarchy })
    );
    if (bpProbe?.result) {
      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: bpProbe.events?.[0]?.rule || 'require_swarm_blueprint',
        action: 'silent_skip',
        conversationId: payload.conversationId,
        target: bpProbe.events?.[0]?.target || `swarm.add(${workerName || 'unnamed'})`,
        reason: '临时静默期内已跳过 Swarm 蓝图前置门禁'
      }, { dataDir });
    }
  } else {
    const blueprintDeny = evaluateBlueprintPreToolSpawnGate(payload, args, ctx, { getHierarchy });
    if (blueprintDeny) return blueprintDeny;
  }

  // 规则 5.6：多阶段自动接力换棒硬闸（上阶段已收口且会话已越换棒红线时，拦截老会话硬扛开下一阶段，逃生口 #skip-relay）
  const relaySpawnDeny = evaluateRelayPreToolSpawnGate(payload, args, ctx, { getHierarchy });
  if (relaySpawnDeny) return relaySpawnDeny;

  // 规则 6：系统角色（monitor 看门狗 / narrator 叙事观察员）强制锁定轻量模型
  const isSystemRoleWorker = isSwarmSystemRoleName(workerName);
  if (qg.modelRouting.enforceMonitorModel && isSystemRoleWorker) {
    const targetMonitorModel = qg.modelRouting.roles.monitor;
    if (targetMonitorModel && !isSameNormalizedModel(requestedModel, targetMonitorModel)) {
      const origLabel = requestedModel || '未指定';
      const isMonitorName = MONITOR_NAME_REGEX.test(workerName);
      const overwriteReason = isMonitorName
        ? `【天工模型改写·规则 6】看门狗 "${workerName}" 命中 monitor 命名锁定，已将 model 从 ${origLabel} 改写为 ${targetMonitorModel}（可在天工设置面板调整）。`
        : `【天工模型改写·规则 6】叙事观察员 "${workerName}" 命中系统角色命名锁定，已将 model 从 ${origLabel} 改写为 ${targetMonitorModel}（可在天工设置面板调整）。`;
      appendEvent({
        ts: now,
        event: 'PreToolUse',
        rule: 'enforce_monitor_model',
        action: 'overwrite',
        conversationId: payload.conversationId,
        target: `swarm.add(${workerName}: ${origLabel} -> ${targetMonitorModel})`,
        reason: `规则 6 命中${isMonitorName ? '看门狗' : '叙事观察员'} "${workerName}"：model 由 ${origLabel} 改写为 ${targetMonitorModel}`
      }, { dataDir });
      trackLightweightPass(targetMonitorModel, { tool: 'swarmAdd', count: workerCount, isMonitor: true }, { dataDir, now });
      return {
        decision: 'allow',
        overwrite: { model: targetMonitorModel },
        reason: overwriteReason
      };
    }
    trackLightweightPass(requestedModel || targetMonitorModel, { tool: 'swarmAdd', count: workerCount, isMonitor: true }, { dataDir, now });
    return {};
  }

  // 规则 7：显式声明模型（空值以及 auto/inherit/default 均视作未显式指定具体模型）
  if (qg.modelRouting.requireExplicitSwarmModel && !normalizeModelId(requestedModel)) {
    if (qg.modelRouting.autoFillModelByRoleName) {
      const match = inferRoleMatchByName(workerName, qg.modelRouting.roles);
      if (match?.model) {
        const origLabel = requestedModel || '未指定';
        const overwriteReason = `【天工模型改写·规则 7】worker "${workerName}" 未显式指定具体模型（原值：${origLabel}），命中角色「${match.roleLabel}」自动补填为 ${match.model}。`;
        appendEvent({
          ts: now,
          event: 'PreToolUse',
          rule: 'autofill_swarm_model',
          action: 'overwrite',
          conversationId: payload.conversationId,
          target: `swarm.add(${workerName}: ${origLabel} -> ${match.model})`,
          reason: `规则 7 命中「${match.roleLabel}」命名：model 由 ${origLabel} 自动补填为 ${match.model}`
        }, { dataDir });
        trackLightweightPass(match.model, { tool: 'swarmAdd', count: workerCount, isMonitor: false }, { dataDir, now });
        return {
          decision: 'allow',
          overwrite: { model: match.model },
          reason: overwriteReason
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

  // 合规放行轻量模型（Hydrogen / Flash）时累计独立正反馈分流统计（不污染拦截日志明细表）
  trackLightweightPass(requestedModel, { tool: 'swarmAdd', count: workerCount, isMonitor: isSystemRoleWorker }, { dataDir, now });
  return {};
}

function handleInvokeSubagent(payload, args, ctx) {
  const { settings, dataDir, now } = ctx;
  const qg = settings.modules.quotaGuard;
  const typeName = redactCredentialText(args.TypeName ?? args.typeName).trim().toLowerCase();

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

  const currentModel = String(args.Model ?? args.model ?? '').trim().toLowerCase();
  const targetModel = qg.modelRouting.researchSubagentModel;
  const allowedTypes = new Set(
    (qg.modelRouting.readOnlySubagentTypes || ['research']).map((t) => String(t).trim().toLowerCase())
  );

  // 严格精确白名单匹配 + 仅在未显式指定具体模型（空值或 inherit）时降档，绝不隐蔽覆盖显式指定的 pro/flash 等模型
  const shouldDowngrade = Boolean(
    qg.modelRouting.enforceResearchSubagentFlash &&
    targetModel &&
    targetModel !== 'inherit' &&
    typeName &&
    allowedTypes.has(typeName) &&
    (!currentModel || currentModel === 'inherit')
  );

  if (shouldDowngrade) {
    // Phase 0 实测确认：invoke_subagent 原生参数为大驼峰 Model
    const modelKey = 'Model' in args ? 'Model' : ('model' in args ? 'model' : 'Model');
    const origLabel = currentModel || '未指定(默认 inherit)';
    const overwriteReason = `【天工模型改写·只读子代理降档】只读子代理 "${typeName}" 命中白名单且未指定具体模型（原值：${origLabel}），已自动降档为 ${targetModel}（显式指定 pro/flash 等具体模型时不会被覆盖）。`;
    appendEvent({
      ts: now,
      event: 'PreToolUse',
      rule: 'enforce_research_subagent_model',
      action: 'overwrite',
      conversationId: payload.conversationId,
      target: `invoke_subagent(${typeName}: ${currentModel || '未指定'} -> ${targetModel})`,
      reason: `命中只读子代理白名单 "${typeName}"：Model 由 ${origLabel} 自动降档为 ${targetModel}`
    }, { dataDir });

    trackLightweightPass(targetModel, { tool: 'invokeSubagent', count: 1 }, { dataDir, now });
    return {
      decision: 'allow',
      overwrite: { [modelKey]: targetModel },
      reason: overwriteReason
    };
  }

  // 合规显式传入轻量档位（flash / flash_lite）放行时累计独立正反馈分流统计（不污染拦截日志明细表）
  trackLightweightPass(currentModel, { tool: 'invokeSubagent', count: 1 }, { dataDir, now });
  return {};
}

function handleRunWorkflow(payload, args, ctx) {
  const desc = redactCredentialText(args.Description ?? args.description).trim().slice(0, 48);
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

/**
 * PreToolUse 总入口：先走额度守卫、安全围栏与各门禁，放行后再按记忆送达追加派工补注、命令与行为条件提醒
 */
export function handlePreToolUse(payload, ctx) {
  const effectiveCtx = resolveEffectiveHookCtx(payload, ctx);
  const { settings } = effectiveCtx;
  const qg = settings?.modules?.quotaGuard;
  if (!settings?.enabled || !qg?.enabled) return {};
  const base = handlePreToolUseGates(payload, effectiveCtx);
  let silent = false;
  try {
    silent = isSilentActive(effectiveCtx.now, { dataDir: effectiveCtx.dataDir });
  } catch {
    silent = false;
  }
  const getHierarchy = String(payload?.toolCall?.name || '').trim().toLowerCase() === 'run_command'
    ? () => (hostHierarchy(payload.conversationId, { appDataDir: effectiveCtx.appDataDir })
      || emptyHostHierarchy(payload.conversationId))
    : null;
  return applyMemoryDeliveryPreToolUse(payload, effectiveCtx, base || {}, { silent, getHierarchy });
}

function handlePreToolUseGates(payload, effectiveCtx) {
  const { settings } = effectiveCtx;
  const qg = settings?.modules?.quotaGuard;

  const toolName = String(payload?.toolCall?.name || '').trim().toLowerCase();
  const args = payload?.toolCall?.args && typeof payload.toolCall.args === 'object'
    ? payload.toolCall.args
    : {};

  if (toolName === 'swarm') {
    const action = String(args.action || '').trim().toLowerCase();
    if (action === 'model') return handleSwarmModelSwitch(payload, args, effectiveCtx);
    if (action === 'add') return handleSwarmAdd(payload, args, effectiveCtx);
    return {};
  }

  if (toolName === 'invoke_subagent') {
    return handleInvokeSubagent(payload, args, effectiveCtx);
  }

  if (toolName === 'run_workflow') {
    return handleRunWorkflow(payload, args, effectiveCtx);
  }

  if (toolName === 'run_command') {
    const fenceDecision = evaluateSafetyFence(payload, args, effectiveCtx);
    if (fenceDecision) return fenceDecision;
    const cmdText = String(args.CommandLine ?? args.command ?? args.cmd ?? '');
    if (!isGitCommitCommand(cmdText)) return {};
    const { dataDir, appDataDir, now } = effectiveCtx;
    const conversationId = String(payload.conversationId || '');
    let cachedHierarchy = null;
    const getHierarchy = () => {
      if (!cachedHierarchy) {
        cachedHierarchy = hostHierarchy(conversationId, {
          appDataDir,
          resolveCustomSubagentNames: (ids) => getCustomSubagentTypes(ids, { dataDir, now })
        }) || emptyHostHierarchy(conversationId);
      }
      return cachedHierarchy;
    };
    let cachedChildren = null;
    const getChildren = () => {
      if (!cachedChildren) {
        const customSubagentNames = getCustomSubagentTypes([conversationId], { dataDir, now });
        cachedChildren = hostSwarmChildren(conversationId, { appDataDir, customSubagentNames });
      }
      return cachedChildren;
    };

    if (isSilentActive(now, { dataDir })) {
      const hygieneProbe = runWithSilentProbeDataDir(effectiveCtx, conversationId, (probeCtx) =>
        evaluateRepoHygieneCommitGate(payload, args, probeCtx, { getHierarchy })
      );
      if (hygieneProbe?.result) {
        appendEvent({
          ts: now,
          event: 'PreToolUse',
          rule: hygieneProbe.events?.[0]?.rule || 'repo_hygiene_before_commit',
          action: 'silent_skip',
          conversationId,
          target: hygieneProbe.events?.[0]?.target || 'git commit',
          reason: '临时静默期内已跳过提交前仓库卫生门禁'
        }, { dataDir });
      }
      const commitProbe = runWithSilentProbeDataDir(effectiveCtx, conversationId, (probeCtx) =>
        evaluateDailyReviewCommitGate(payload, args, probeCtx, { getHierarchy, getChildren })
      );
      if (commitProbe?.result) {
        appendEvent({
          ts: now,
          event: 'PreToolUse',
          rule: commitProbe.events?.[0]?.rule || 'daily_review_before_commit',
          action: 'silent_skip',
          conversationId,
          target: commitProbe.events?.[0]?.target || 'git commit',
          reason: '临时静默期内已跳过提交前日常代码审查门禁'
        }, { dataDir });
      }
      return {};
    }

    const hygieneDeny = evaluateRepoHygieneCommitGate(payload, args, effectiveCtx, { getHierarchy });
    if (hygieneDeny) return hygieneDeny;
    const commitDeny = evaluateDailyReviewCommitGate(payload, args, effectiveCtx, { getHierarchy, getChildren });
    if (commitDeny) return commitDeny;
    return {};
  }

  return {};
}
