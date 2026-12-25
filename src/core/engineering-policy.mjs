// 工程调度策略只收窄图已经允许的候选，不生成写权。模型仅在批准前解析为既有 L1/L2。
import { verificationConflict } from './verification-policy.mjs';
import { getBlueprintReviewScope, hasLandedPhase, recommendBatch } from './blueprint-graph.mjs';

const finite = n => Number.isFinite(n) && n >= 0;
const validRate = n => finite(n) && n <= 1;
const slicesOf = bp => bp.phases.flatMap(p => p.stages.build.waves.flatMap(w => w.slices));
function sampleFor(experience, id) {
  const h = Object.hasOwn(experience?.bySlice || {}, id) ? experience.bySlice[id] : null;
  return h?.projects >= 2 && h.samples >= 5 ? h : null;
}

// 一次工程不能把低样本波动固化为默认策略；结构风险不因历史表现好而降档。
export function chooseEngineeringTier(slice, requirements, history) {
  const reasons = [];
  const relevant = requirements.filter(r => r?.sliceId === slice.id);
  if (relevant.some(r => r.scope === 'production' || r.kind === 'recovery')) reasons.push('生产或恢复验收');
  if (slice.kind === 'integration' && (slice.dependsOn.length + slice.requires.length >= 2)) reasons.push('多前置合流');
  if (slice.producesContracts.length > 1 || (slice.kind === 'freeze' && slice.producesContracts.length)) reasons.push('共享契约冻结');
  if (slice.writeScopes.length >= 3 && (slice.resources.length || slice.inputs.length >= 3)) reasons.push('跨范围共享操作');
  if (history?.projects >= 2 && history.samples >= 5 && history.l2Projects >= 2 && history.l2Samples >= 3 && validRate(history.l2RepairRate) && history.l2RepairRate >= 0.5 &&
      !(history.l1Samples >= 3 && validRate(history.l1RepairRate) && history.l1RepairRate >= history.l2RepairRate)) {
    reasons.push('同类 L2 返修频繁');
  }
  return { tier: reasons.length ? 'L1' : 'L2', reason: reasons.join('、') || '独立实施，未命中升级条件' };
}

export function resolvePlannedTiers(bp, experience, prior) {
  if (bp.kind !== 'engineering' || bp.version !== 3) return;
  const previous = new Map(prior ? slicesOf(prior).map(s => [s.id, s]) : []);
  for (const slice of slicesOf(bp)) {
    if (!slice.autoTier) continue;
    // 重复提交同一开工计划时，历史样本或当下配额不能改变原批准版本。
    const existing = previous.get(slice.id);
    if (existing?.autoTier) {
      slice.tier = existing.tier;
      slice.tierReason = existing.tierReason;
      continue;
    }
    const choice = chooseEngineeringTier(slice, bp.requirements || [], sampleFor(experience, slice.id));
    slice.tier = choice.tier;
    slice.tierReason = choice.reason;
  }
}

export function contextBudget(bp, qg, tokens) {
  const sc = qg?.sessionCycle;
  const finalOnly = getBlueprintReviewScope(bp) === 'final_only';
  const last = bp.phases.filter(p => !hasLandedPhase(bp, p)).length === 1;
  const ceiling = (!finalOnly && last) ? sc?.finalItemMaxCtxTokens : sc?.ctxThresholdTokens;
  if (sc?.enabled === false || !(ceiling > 0) || !finite(tokens) || tokens === 0) return null;
  const remaining = Math.max(0, ceiling - tokens);
  const ratio = remaining / ceiling;
  // 是距换脑线的预算，不假设宿主的模型窗口，也不把字符换算成 token。
  // final_only 快车道实施期放缓过早限流（<=15% 温和收敛、<=8% 收紧），避免 225K 就腰斩并发。
  const limitedRatio = finalOnly ? 0.15 : 0.25;
  const tightRatio = finalOnly ? 0.08 : 0.10;
  const level = ratio === 0 ? 'boundary' : ratio <= tightRatio ? 'tight' : ratio <= limitedRatio ? 'limited' : 'normal';
  const maxLines = level === 'normal' ? null : level === 'limited' ? 160 : 80;
  return { ceiling, remaining, level, maxLines, finalOnly };
}

function recentThroughput(bp, now) {
  // 使用已交回的有效快照估计本工程处理速度，不把预占超时、取消或暂停当成完成。
  // final_only 下返修集中在最终总审，剔除 repair 以防总审返修误判实施期降速。
  const allowedModes = getBlueprintReviewScope(bp) === 'final_only'
    ? ['implement', 'freeze']
    : ['implement', 'freeze', 'repair'];
  const samples = (bp.runtime?.attempts || []).filter(a => allowedModes.includes(a.mode) &&
    a.status === 'handed_back' && /^[a-f0-9]{64}$/.test(a.snapshotAfter) && a.endedAt <= now &&
    a.endedAt > a.requestedAt && a.requestedAt >= Math.max(bp.createdAt, bp.runtime.resumedAt || 0) && a.generation === bp.runtime.generation)
    .sort((a,b) => b.endedAt - a.endedAt).slice(0, 8);
  if (samples.length < 6) return null;
  const median = group => group.map(a => a.endedAt - a.requestedAt).sort((a,b) => a-b)[1];
  const recentMs = median(samples.slice(0,3));
  const priorMs = median(samples.slice(3,6));
  return { recentMs, priorMs, slowing: recentMs >= priorMs * 2 && recentMs - priorMs >= 60000 };
}

function quotaLimit(qg, quota) {
  const cfg = qg?.quota;
  if (!cfg?.enabled || quota?.byok?.active) return 6;
  let limit = 6;
  for (const [bucket, threshold] of [[quota?.fiveHour, Math.max(cfg.swarm5hSoftFreezePct, cfg.swarm5hHardWindDownPct)],
    [quota?.weekly, Math.max(cfg.weeklySoftFreezePct, cfg.weeklyWindDownPct)]]) {
    if (!bucket?.fresh || !finite(bucket.remainingPct) || !finite(threshold)) continue;
    const margin = bucket.remainingPct - threshold;
    limit = Math.min(limit, margin <= 0 ? 0 : margin <= 2 ? 1 : margin <= 5 ? 2 : margin <= 10 ? 4 : 6);
  }
  return limit;
}

export function dispatchBudget(bp, schedule, { qg, quota, tokens, now = Date.now(), experience } = {}) {
  const reasons = [];
  let limit = 6;
  const constrain = (cap, reason) => {
    if (cap < limit) { limit = cap; reasons.push(reason); }
  };
  const budget = contextBudget(bp, qg, tokens);
  const throughput = recentThroughput(bp, now);
  const quotaCap = quotaLimit(qg, quota);
  constrain(quotaCap, quotaCap ? '接近额度保护线' : '额度冻结');
  // 水位触发后是否可交接仍由原有安全点决定；无可移交成果时不制造空棒死锁。
  // 预防水位不能截断已启动阶段的最后一个并行片。只在恰有一路在途时补同阶段最后一路。
  const runningPhase = schedule.inProgress.length === 1 && schedule.inProgress[0].phaseId;
  const finishing = runningPhase && schedule.ready.filter(s => s.phaseId === runningPhase);
  const finishId = budget?.level === 'boundary' && finishing?.length === 1 && quotaCap >= 2 ? finishing[0].id : null;
  if (budget?.maxLines) {
    const cap = budget.level === 'limited'
      ? (budget.finalOnly ? 4 : 3)
      : (budget.level === 'tight' && budget.finalOnly ? 2 : (finishId ? 2 : 1));
    constrain(cap, finishId ? '只补在途阶段最后一路' : '预留收尾上下文');
  }
  if (throughput?.slowing) constrain(3, '最近交回明显变慢');
  const work = schedule.ready.map(s => sampleFor(experience, s.id)).filter(h => h?.samples >= 3 && validRate(h.repairRate));
  if (work.length && work.filter(h => h.repairRate >= 0.5).length * 2 >= schedule.ready.length) constrain(3, '同类任务返修集中');
  const running = schedule.inProgress.length;
  let available = Math.max(0, limit - running);
  const maxWorkers = qg?.sessionCycle?.maxWorkers;
  if (qg?.sessionCycle?.enabled && maxWorkers > 0) {
    const used = (bp.runtime?.attempts || []).filter(a => a.generation === bp.runtime.generation &&
      ['implement','freeze','repair'].includes(a.mode) && !['aborted','unconfirmed_timeout'].includes(a.status)).length;
    if (maxWorkers - used < available) { available = Math.max(1, maxWorkers - used); reasons.push('接近本轮成员上限'); }
  }
  return { limit, running, available, reasons, budget, throughput, quotaCap, finishId };
}

function scopeDirPrefix(scope) {
  const parts = String(scope || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').split('/').filter(Boolean);
  if (!parts.length) return '';
  if (parts.length === 1) return parts[0].toLowerCase();
  return `${parts[0]}/${parts[1]}`.toLowerCase();
}

function sharesScopeNeighborhood(scopesA, scopesB) {
  if (!Array.isArray(scopesA) || !Array.isArray(scopesB) || !scopesA.length || !scopesB.length) return false;
  const setA = new Set(scopesA.map(scopeDirPrefix).filter(Boolean));
  return scopesB.some(s => setA.has(scopeDirPrefix(s)));
}

function computeWarmWorkerReuse(bp, schedule, inputs) {
  const warmList = Array.isArray(inputs?.warmWorkers) ? inputs.warmWorkers : [];
  if (!warmList.length || !Array.isArray(schedule?.batch) || !schedule.batch.length) {
    return { direct: [], candidates: [] };
  }
  const roles = inputs?.qg?.modelRouting?.roles || {};
  const busyOwners = new Set([
    ...(schedule.inProgress || []).map(s => String(s.owner || '').trim().toLowerCase()),
    ...(schedule.batch || []).map(s => String(s.owner || '').trim().toLowerCase())
  ].filter(Boolean));
  for (const att of (Array.isArray(bp?.runtime?.attempts) ? bp.runtime.attempts : [])) {
    if (!att || !['reserved', 'confirmed', 'unconfirmed_timeout'].includes(att.status)) continue;
    if (att.memberName) busyOwners.add(String(att.memberName).trim().toLowerCase());
    if (att.plannedOwner) busyOwners.add(String(att.plannedOwner).trim().toLowerCase());
  }
  const warmByName = new Map(warmList.map(w => [String(w.name || '').trim().toLowerCase(), w]));
  const direct = [];
  const candidates = [];
  const claimedWarm = new Set();

  for (const item of schedule.batch) {
    const ownerLower = String(item.owner || '').trim().toLowerCase();
    const expectedModel = String(
      item.tier === 'L1' ? roles.l1Core : (item.slice?.transfer ? roles.fixer : roles.l2Worker)
    ).trim().toLowerCase();
    const directHit = warmByName.get(ownerLower);
    if (directHit && (!expectedModel || !directHit.model || directHit.model === expectedModel)) {
      direct.push({
        sliceId: item.id,
        owner: directHit.name,
        ctxTokens: directHit.ctxTokens
      });
      claimedWarm.add(ownerLower);
      continue;
    }
    const candidate = warmList.find(w => {
      const wLower = String(w.name || '').trim().toLowerCase();
      if (!wLower || busyOwners.has(wLower) || claimedWarm.has(wLower)) return false;
      if (w.lastPhaseId && w.lastPhaseId !== item.phaseId) return false;
      if (expectedModel && w.model && w.model !== expectedModel) return false;
      return sharesScopeNeighborhood(item.writeScopes, w.lastWriteScopes);
    });
    if (candidate) {
      claimedWarm.add(String(candidate.name || '').trim().toLowerCase());
      candidates.push({
        sliceId: item.id,
        plannedOwner: item.owner,
        warmOwner: candidate.name,
        ctxTokens: candidate.ctxTokens,
        lastSliceId: candidate.lastSliceId || ''
      });
    }
  }
  return { direct, candidates };
}

export function applyDispatchPolicy(bp, schedule, inputs, checkWriteScopesConflict) {
  if (bp.kind !== 'engineering' || bp.version !== 3 || schedule.globalBlockReason || bp.paused) return;
  const capacity = dispatchBudget(bp, schedule, inputs);
  const { budget, available, limit, running, reasons } = capacity;
  const lines = [];
  const held = new Set(inputs.recovery?.deferredSliceIds || []);
  const priority = new Set(inputs.recovery?.prioritySliceIds || []);
  const deferred = schedule.ready.filter(s => held.has(s.id)).map(s => ({ id: s.id, phaseId:s.phaseId,
    reason:'异常待对账', nextTrigger:'核实成员、写权和现有产物后重算' }));
  for (const s of schedule.ready) {
    if (held.has(s.id)) continue;
    const reason = verificationConflict(bp, inputs.testRuns?.pending, s, checkWriteScopesConflict);
    if (reason) {
      held.add(s.id);
      deferred.push({ id: s.id, phaseId: s.phaseId, reason, nextTrigger: '后台任务终态后重核资源与快照' });
    }
  }
  const eligible = schedule.ready.filter(s => !held.has(s.id) && (!capacity.finishId || s.id === capacity.finishId));
  if (inputs.testRuns?.pending.size) lines.push('后台验证期间只补独立切片或只读复核；任务结束后再核对候选和回执。');
  if (capacity.finishId) for (const s of schedule.ready) {
    if (!held.has(s.id) && s.id !== capacity.finishId) deferred.push({ id:s.id, phaseId:s.phaseId,
      reason:'水位已达，仅补在途阶段最后一路', nextTrigger:'当前阶段交回后核对安全点' });
  }
  // 相同依赖优先级才利用历史耗时提前启动长线，不越过依赖、占用和等待优先级。
  const duration = s => {
    const h = sampleFor(inputs.experience, s.id);
    return h?.timedSamples >= 3 && finite(h.medianMs) ? h.medianMs : 0;
  };
  eligible.sort((a,b) => Number(priority.has(b.id)) - Number(priority.has(a.id)) ||
    b.unblockCount - a.unblockCount || b.remainingDepth - a.remainingDepth ||
    (a.readySince || Infinity) - (b.readySince || Infinity) || duration(b) - duration(a));
  const next = available ? recommendBatch(eligible, { checkWriteScopesConflict, limit: available }) : {
    batch: [], deferred: eligible.map(s => ({ id: s.id, phaseId: s.phaseId, reason: reasons.join('、') || '本轮无空位',
      nextTrigger: capacity.quotaCap ? '在途交回后重算' : '额度恢复后重算' }))
  };
  schedule.batch = next.batch;
  schedule.deferred = [...deferred, ...next.deferred];
  if (reasons.length || running + eligible.length > limit) {
    lines.push(`本轮可补 ${available} 路（在途 ${running}，并发上限 ${limit}）：${reasons.join('、') || '按在途占用补位'}。`);
  }
  if (budget?.maxLines) lines.push(`接近换脑水位：非必读源码每次先取 ${budget.maxLines} 行，优先核验缺口，不截断指定全文。`);
  const learned = schedule.suggestions.filter(s => {
    const h = inputs.experience?.bySlice?.[s.id];
    return h?.splitProjects >= 2 && h.successfulSplits >= 3;
  });
  if (learned.length) lines.push('同类拆分曾经通过验收，优先核对：' + learned.slice(0, 4).map(s => s.id).join('、') + '，仍须预演批准。');
  const warmReuse = computeWarmWorkerReuse(bp, schedule, inputs);
  if (warmReuse.direct.length) {
    lines.push('热缓存直续（勿 kill 重开）：' + warmReuse.direct.slice(0, 4).map(d => `${d.sliceId}→${d.owner}(~${Math.round(d.ctxTokens / 1000)}K)`).join('、') + '。');
  }
  if (warmReuse.candidates.length) {
    lines.push('热缓存复用建议（可选 reassign 减冷启动，审改仍独立）：' +
      warmReuse.candidates.slice(0, 3).map(c => `${c.sliceId} 可复用同阶段空闲成员 ${c.warmOwner}(~${Math.round(c.ctxTokens / 1000)}K)`).join('、') + '。');
  }
  schedule.policy = { ...capacity, lines, deferredForRecovery: deferred.map(d => d.id),
    ...(warmReuse.direct.length || warmReuse.candidates.length ? { warmReuse } : {}),
    routing: schedule.batch.map(({id, tier, slice}) => ({ id, tier, automatic: !!slice.autoTier,
      reason: slice.autoTier ? slice.tierReason : '按批准档位' })) };
}
