// 只投影已有事实，不发放写权，不从文件名猜测重要性或权限。
import {
  getBlueprintReviewScope,
  getEffectiveReviewPhaseForSlice,
  hasLandedPhase,
  isFinalReviewPhase,
  requiresMigration,
  sliceRequiresReview
} from './blueprint-graph.mjs';
import {
  buildRepairDigest,
  formatRepairDigestLines,
  normalizeRepairObservation,
  REPAIR_CAUSATION_NOTICE
} from './repair-convergence.mjs';
import { getStateKey } from './state.mjs';

export const DEFAULT_MAX_REPAIR_ROUNDS = 3;
export const DEFAULT_HARD_REPAIR_ROUNDS = 5;
export const DEFAULT_TOTAL_REPAIR_HARD_LIMIT = 8;
export const DEFAULT_PHASE_REVIEW_EXTRA_REPAIR_ROUNDS = 3;
export const DEFAULT_PHASE_REVIEW_HARD_REPAIR_ROUNDS = DEFAULT_PHASE_REVIEW_EXTRA_REPAIR_ROUNDS;
export const MAX_REPAIR_AUDIT_ENTRIES_PER_SLICE = 30;

export function blueprintRepairAuditKey(blueprintId, sliceId) {
  const bpId = String(blueprintId || '').trim();
  const sid = String(sliceId || '').trim();
  if (!bpId || !sid) return '';
  return `blueprintRepairAudit::${bpId}::${sid}`;
}

/**
 * 读取蓝图各切片在私密 dataDir 中的防篡改返修审计账本（契约 stall-handoff-v1）。
 * Fail-Open：输入缺失、蓝图无 ID 或存储不可读时返回 {}。
 */
export function readBlueprintRepairAudits(bp, { dataDir, now = Date.now() } = {}) {
  try {
    if (!bp || typeof bp !== 'object' || !bp.id) return {};
    const sliceIds = new Set();
    for (const phase of (Array.isArray(bp.phases) ? bp.phases : [])) {
      for (const wave of (Array.isArray(phase?.stages?.build?.waves) ? phase.stages.build.waves : [])) {
        for (const slice of (Array.isArray(wave?.slices) ? wave.slices : [])) {
          if (slice && typeof slice.id === 'string' && slice.id.trim()) {
            sliceIds.add(slice.id.trim());
          }
        }
      }
    }
    for (const att of (Array.isArray(bp.runtime?.attempts) ? bp.runtime.attempts : [])) {
      if (att && typeof att.sliceId === 'string' && att.sliceId.trim()) {
        sliceIds.add(att.sliceId.trim());
      }
    }
    if (bp.runtime?.sliceEvidence && typeof bp.runtime.sliceEvidence === 'object') {
      for (const sid of Object.keys(bp.runtime.sliceEvidence)) {
        if (sid && sid.trim()) sliceIds.add(sid.trim());
      }
    }

    const auditsBySlice = {};
    for (const sliceId of sliceIds) {
      const key = blueprintRepairAuditKey(bp.id, sliceId);
      if (!key) continue;
      const stored = getStateKey(key, { dataDir, now });
      const rawEntries = Array.isArray(stored?.entries) ? stored.entries : [];
      if (rawEntries.length === 0) continue;
      const cleanEntries = rawEntries
        .filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry))
        .slice(-MAX_REPAIR_AUDIT_ENTRIES_PER_SLICE)
        .map((entry) => {
          const norm = normalizeRepairObservation(entry);
          return {
            attemptId: typeof entry.attemptId === 'string' ? entry.attemptId.trim() : '',
            sliceId: typeof entry.sliceId === 'string' && entry.sliceId.trim() ? entry.sliceId.trim() : sliceId,
            memberName: typeof entry.memberName === 'string' ? entry.memberName.trim().slice(0, 64) : '',
            ...(typeof entry.status === 'string' && entry.status.trim() ? { status: entry.status.trim() } : {}),
            ...norm
          };
        });
      if (cleanEntries.length > 0) {
        auditsBySlice[sliceId] = cleanEntries;
      }
    }
    return auditsBySlice;
  } catch {
    return {};
  }
}

/**
 * 单源聚合蓝图返修排障摘要（契约 stall-handoff-v1：封装 readBlueprintRepairAudits + buildRepairDigest）。
 * Fail-Open：异常时返回空切片列表并保留因果声明。
 */
export function getBlueprintRepairDigest(bp, {
  dataDir,
  now = Date.now(),
  privateAuditsBySlice = null,
  maxSlices,
  maxEntriesPerSlice
} = {}) {
  try {
    if (!bp || typeof bp !== 'object') {
      return buildRepairDigest(null, { maxSlices, maxEntriesPerSlice });
    }
    const audits = privateAuditsBySlice && typeof privateAuditsBySlice === 'object' && !Array.isArray(privateAuditsBySlice)
      ? privateAuditsBySlice
      : readBlueprintRepairAudits(bp, { dataDir, now });
    return buildRepairDigest(bp, {
      privateAuditsBySlice: audits,
      ...(maxSlices !== undefined ? { maxSlices } : {}),
      ...(maxEntriesPerSlice !== undefined ? { maxEntriesPerSlice } : {})
    });
  } catch {
    return {
      slices: [],
      truncatedCount: 0,
      causationNotice: REPAIR_CAUSATION_NOTICE
    };
  }
}

/**
 * 统一计算切片软/硬返修上限（二维独立硬熔断）：
 * - 普通切片初审/建测期：严格维持软熔断（默认 3）与硬熔断（审查 5 / 累计 8）；
 * - 切片经合法阶段级独立终审检查点（verifiedPhaseReview，由私密 dataDir 核实，防手改工作区 JSON 伪造）被打回返修时，
 *   授予阶段终审独立返修上限（默认 3 轮，总审查上限 5+3=8、累计 8+3=11）：
 *   既避免切片前期已耗轮次导致阶段终审首次打回即触发硬停，又严防切片期 0 返修的切片在阶段终审死循环白烧 8 轮；
 * - 切片期用户追加的 extraBudget 不得顺延赠送给阶段终审独立上限，阶段终审仅计入 phaseReviewExtraBudget。
 */
export function resolveSliceRepairLimits(phase, slice, sliceAttempts = [], {
  extraBudget = 0,
  phaseReviewExtraBudget = 0,
  privateEntries = [],
  verifiedPhaseReview = null
} = {}) {
  const softLimit = Number.isSafeInteger(phase?.stages?.review?.maxRepairRounds)
    ? phase.stages.review.maxRepairRounds
    : DEFAULT_MAX_REPAIR_ROUNDS;
  const baseHardReviewLimit = Number.isSafeInteger(phase?.stages?.review?.hardRepairRounds)
    ? Math.max(softLimit + 1, phase.stages.review.hardRepairRounds)
    : Math.max(DEFAULT_HARD_REPAIR_ROUNDS, softLimit + 2);
  const baseTotalHardLimit = Math.max(DEFAULT_TOTAL_REPAIR_HARD_LIMIT, baseHardReviewLimit + 3);
  const hasPrivatePhaseReview = Array.isArray(privateEntries) && privateEntries.some(
    e => e && e.repairStage === 'phase_review' && String(e.status || '').trim().toLowerCase() !== 'aborted'
  );
  const hasAttemptPhaseReview = Array.isArray(sliceAttempts) && sliceAttempts.some(a => a && a.repairStage === 'phase_review' && a.status !== 'aborted');
  // 当调用方提供私密 dataDir 真源 verifiedPhaseReview（布尔值）时严格防篡改：不信任工作区 JSON 单方伪造的 review.status 或 attempts[].repairStage；
  // 仅纯只读展示层（verifiedPhaseReview === null）回落至 phase.checkpoint.digest + attempts[].repairStage。
  const inPhaseReview = typeof verifiedPhaseReview === 'boolean'
    ? ((verifiedPhaseReview && phase?.stages?.review?.status === 'in_progress') || hasPrivatePhaseReview)
    : ((Boolean(phase?.checkpoint?.digest) && phase?.stages?.review?.status === 'in_progress') || hasPrivatePhaseReview || hasAttemptPhaseReview);
  const phaseReviewBonus = inPhaseReview ? DEFAULT_PHASE_REVIEW_EXTRA_REPAIR_ROUNDS : 0;
  const basePhaseReviewLimit = inPhaseReview ? DEFAULT_PHASE_REVIEW_HARD_REPAIR_ROUNDS : 0;
  const extra = Math.max(0, Math.floor(Number(extraBudget) || 0));
  const phaseExtra = Math.max(0, Math.floor(Number(phaseReviewExtraBudget) || 0));
  return {
    softLimit,
    baseHardReviewLimit,
    baseTotalHardLimit,
    basePhaseReviewLimit,
    inPhaseReview,
    phaseReviewBonus,
    effectiveHardReviewLimit: baseHardReviewLimit + phaseReviewBonus + extra,
    effectivePhaseReviewLimit: inPhaseReview ? (basePhaseReviewLimit + phaseExtra) : 0,
    effectiveTotalHardLimit: baseTotalHardLimit + phaseReviewBonus + extra
  };
}

export function validateReadingPlan(bp) {
  if (bp.readingPlan === undefined) return [];
  if (!Array.isArray(bp.readingPlan)) return ['readingPlan 须为资料索引数组'];
  const ids = new Set(bp.phases.flatMap(p => [p.id, ...p.stages.build.waves.flatMap(w => w.slices.map(s => s.id))]));
  const errors = [];
  for (const [i, row] of bp.readingPlan.entries()) {
    const bad = typeof row?.file !== 'string' || !bp.charterFiles.includes(row.file) ||
      /[\r\n\0]/.test(row.file) || Object.keys(row).some(k => !['file', 'required', 'targets', 'section'].includes(k)) ||
      (row.required !== undefined && typeof row.required !== 'boolean') ||
      (row.section !== undefined && (typeof row.section !== 'string' || /[\r\n\0]/.test(row.section) || row.section.length > 160)) ||
      (row.required ? row.section !== undefined || row.targets !== undefined :
        !Array.isArray(row.targets) || !row.targets.length || row.targets.some(t => !ids.has(t)));
    if (bad) errors.push(`readingPlan[${i}] 须引用已登记的宪章文件，全文必读不设范围，按需项须指向已有阶段或切片`);
  }
  return errors;
}

function list(items, limit = 5) {
  return items.slice(0, limit).join('、') + (items.length > limit ? `等 ${items.length} 项` : '');
}

export function readingForMember(bp, id) {
  if (!bp.readingPlan?.length || validateReadingPlan(bp).length) return [];
  const phase = bp.phases.find(p => p.stages.build.waves.some(w => w.slices.some(s => s.id === id)));
  if (!phase) return [];
  return bp.readingPlan.filter(r => !r.required && (r.targets.includes(id) || r.targets.includes(phase.id)))
    .map(r => [r.file, r.section].filter(Boolean).join(' '));
}

// 自动裁剪可选资料索引，不改用户要求、原始验收锚点和工具返回内容。
export function readingWindow(bp, schedule, phaseId = '', extraFiles = []) {
  const focus = new Set([phaseId, ...[...schedule.inReview, ...schedule.batch, ...schedule.inProgress].flatMap(s => [s.phaseId, s.id])]);
  for (const phase of bp.phases) if (phase.checkpoint && !hasLandedPhase(bp, phase)) focus.add(phase.id);
  const rows = validateReadingPlan(bp).length ? [] : bp.readingPlan || [];
  const mandatory = new Set(rows.filter(r => r.required).map(r => r.file));
  const indexed = new Set(rows.map(r => r.file));
  const resources = new Set(rows.filter(r => !r.required && !mandatory.has(r.file) && r.targets.some(t => focus.has(t)))
    .map(r => r.file + (r.section ? ` ${r.section}` : '')));
  for (const f of [...(bp.charterFiles || []), ...extraFiles]) {
    if (!indexed.has(f) && !/(^|[\\/])\.tiangong[\\/](?:swarm-blueprint\.json|execution-board\.md)$/.test(f)) resources.add(f);
  }
  for (const r of bp.requirements || []) if ((focus.has(r.phaseId) || focus.has(r.sliceId)) && r.source) resources.add(`${r.id}：${r.source}`);
  const level = schedule.policy?.budget?.level;
  const [limit, chars] = level === 'boundary' ? [1, 160] : level === 'tight' ? [2, 240] : level === 'limited' ? [4, 480] : [8, 960];
  const selected = [];
  let used = 0;
  for (const item of resources) {
    if (selected.length >= limit) break;
    if (used + item.length + 1 > chars) continue;
    selected.push(item);
    used += item.length + 1;
  }
  return { mandatory: [...mandatory], selected, deferred: resources.size - selected.length, optionalChars: chars,
    maxLines: schedule.policy?.budget?.maxLines ?? null };
}

export function readingBrief(bp, schedule, phaseId = '', extraFiles = []) {
  const { mandatory, selected, deferred } = readingWindow(bp, schedule, phaseId, extraFiles);
  const lines = formatReadingIndex(mandatory, selected);
  if (deferred) lines.push('其余 ' + deferred + ' 条按需查 readingPlan、charterFiles 和验收来源，未读不算已核实。');
  return lines;
}

export function formatReadingIndex(full, scoped) {
  const lines = ['宿主规范、仓库规则和用户指定全文优先，不以摘要代替。'];
  if (full.length) lines.push(`全文必读：${full.join('、')}`);
  if (scoped.length) lines.push(`按任务查：${list(scoped, 8)}。其余按蓝图 readingPlan、charterFiles 与验收来源定位。`);
  lines.push('主规划先查断点、缺证和接口，沿用未变证据；源码按写范围交成员读取，不在首次派工前通扫。版本变化或索引不全回查原文，必读超限报告冲突，不空转重试。');
  return lines;
}

// 首屏只给可行动的差异，完整缺口、原始要求和命令仍由蓝图、执行板与 CLI 持有。
export function recoveryBrief(bp, schedule, pack, phaseId, extraFiles, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const lines = [`【可恢复工作集】编排 ${bp.orchestration || 'subagent'} · 评审 ${getBlueprintReviewScope(bp)} · 审批 ${bp.approvalHash || '未确认'} · 换脑轮次 ${Number(bp.runtime?.cycle?.cycleCount || 0) + 1} · 主规划不得直写业务代码`];
  if (options.includeNonGoals !== false && bp.nonGoals?.length) {
    lines.push(`禁止越界：${bp.nonGoals.join('；')}`);
  }
  const repairLines = options.includeRepairDigest === false
    ? []
    : (Array.isArray(pack?.repairDigestLines)
        ? pack.repairDigestLines
        : formatRepairDigestLines(
            pack?.repairDigest || getBlueprintRepairDigest(bp, {
              dataDir: options.dataDir,
              now: options.now,
              privateAuditsBySlice: options.privateAuditsBySlice
            })
          ));
  return [
    ...lines,
    ...formatRecovery(pack, schedule.report.lines, schedule.accepted.map(s => s.id)),
    ...readingBrief(bp, schedule, phaseId, extraFiles),
    ...repairLines
  ];
}

export function formatRecovery(pack, reportLines, accepted) {
  const lines = [];
  if (pack.outstanding.length) lines.push(`待接续责任：${list(pack.outstanding.map(s => s.length > 100 ? s.slice(0, 98) + '…' : s), 6)}。详见 status，缺证不得落地。`);
  lines.push(...reportLines);
  if (pack.frozenContracts.length) lines.push(`已冻结契约：${list(pack.frozenContracts.map(s => s.length > 80 ? s.slice(0, 65) + '…' + s.slice(-9) : s), 4)}`);
  if (accepted.length) lines.push(`可复用候选：${list(accepted, 8)}，核对版本后复用。`);
  return lines;
}

// 与执行门禁分层：这里只计入已有凭据，实际交付还须按当前快照重验。
export function engineeringReport(bp, schedule) {
  const { accepted, inReview, inProgress, ready, blocked, skipped, batch, suggestions } = schedule;
  const phases = bp.phases.length;
  const total = accepted.length + inReview.length + inProgress.length + ready.length + blocked.length + skipped.length;
  const counts = { total, implemented: accepted.length + inReview.filter(x => x.status === 'in_review' && !x.evidence?.invalidated).length,
    accepted: accepted.length, reviewed: 0, verified: 0, landed: 0, phases };
  const gaps = [], requirements = [], phaseStates = [];
  const legacy = requiresMigration(bp);
  for (const phase of bp.phases) {
    const ev = bp.runtime?.phaseEvidence?.[phase.id];
    const valid = !legacy && !ev?.invalidated && /^[a-f0-9]{64}$/.test(ev?.digest) && ev.digest === phase.checkpoint?.digest;
    const { review, verify } = phase.stages;
    const reviewSkipped = getBlueprintReviewScope(bp) === 'final_only' && !isFinalReviewPhase(bp, phase) && review.status === 'skipped';
    const reviewed = reviewSkipped || (valid && review.status === 'completed' && (!review.requireCleanFinalAudit || ev.finalAudited));
    const verified = valid && verify.status === 'completed' && ev.regressionPassed && (!verify.visualCheck || ev.visualVerified);
    if (reviewed) counts.reviewed++;
    if (verified) counts.verified++;
    const landed = hasLandedPhase(bp, phase);
    phaseStates.push({ id: phase.id, reviewed: Boolean(reviewed), verified: Boolean(verified), landed });
    if (landed) counts.landed++;
    else if (phase.status !== 'pending' || phase.checkpoint || ev) {
      const needs = [!reviewed && '终审', !verified && '验证', '落地'].filter(Boolean);
      gaps.push(`${phase.id} 待${needs.join('、')}`);
    }
    for (const req of (bp.requirements || []).filter(r => r.phaseId === phase.id)) {
      const check = valid && ev.checks?.find(c => c.id === req.id);
      requirements.push({ id: req.id, phaseId: phase.id, scope: req.scope, status: check?.status || '未核实',
        rawStatus: check?.rawStatus || '', disposition: check?.disposition || '', requiresSignoff: req.requiresSignoff === true });
    }
  }
  const lines = [`切片：已交回 ${counts.implemented}/${total}，已验收 ${counts.accepted}/${total}，待复核 ${inReview.length}，在途 ${inProgress.length}。`,
    `阶段：独立终审 ${counts.reviewed}/${phases}，验证 ${counts.verified}/${phases}，落地 ${counts.landed}/${phases}。`];
  if (schedule.policy?.lines) lines.push(...schedule.policy.lines);
  const assignments = batch.filter(s => s.slice.autoTier && s.slice.tierReason).map(s => s.id + '=' + s.tier + '（' + s.slice.tierReason + '）');
  if (assignments.length) lines.push('已定档：' + assignments.join('、'));
  const needReviewSlices = inReview.filter(item => sliceRequiresReview(bp, item.slice));
  const fastTrackSlices = inReview.filter(item => !sliceRequiresReview(bp, item.slice));
  if (needReviewSlices.length && !legacy) lines.push('派审前查 status 的 review，再用 check-acceptance --slice <编号> 核实必读、终审和主规划机检。缺项时补证，不重复确认交回。');
  else if (fastTrackSlices.length && !legacy) lines.push('免逐片审切片请主规划核对写归属并在当前快照跑通 verifyCmd 后，用 check-acceptance --slice <编号> 验真并直接 advance accepted。');
  const revision = bp.runtime?.revisions?.at(-1);
  if (revision) lines.push('最近调度修订：' + list(revision.targets) + ' · ' + revision.reason + '，按当前批准图执行。');
  if (gaps.length) lines.push(list(gaps, 4));
  if (schedule.globalBlockReason) lines.push(schedule.globalBlockReason);
  else if (batch.length) lines.push(`全图就绪：${list(batch.map(s => `${s.id}[${s.phaseId}]→${s.owner}`), 6)}（建议同批，派工前复核写权）。`);
  if (needReviewSlices.length) lines.push(`待独立复核：${list(needReviewSlices.map(s => s.id))}`);
  if (fastTrackSlices.length) lines.push(`待机检验收（免逐片审）：${list(fastTrackSlices.map(s => s.id))}`);
  const attempts = Array.isArray(bp.runtime?.attempts) ? bp.runtime.attempts : [];
  const repairAlerts = [];
  const hardStopAlerts = [];
  for (const phase of bp.phases) {
    const effectivePhase = getEffectiveReviewPhaseForSlice(bp, phase);
    const phaseCpAt = Number(effectivePhase?.checkpoint?.firstAt || effectivePhase?.checkpoint?.at || 0) || 0;
    for (const s of phase.stages.build.waves.flatMap(w => w.slices)) {
      if (s.status === 'accepted' || s.status === 'skipped' || s.status === 'in_progress') continue;
      const valid = attempts.filter(a => a && a.sliceId === s.id && a.mode === 'repair' && a.status !== 'aborted');
      const reviewCount = valid.filter(a => a.repairKind !== 'build').length;
      const buildCount = valid.length - reviewCount;
      const ev = bp.runtime?.sliceEvidence?.[s.id] || {};
      const limits = resolveSliceRepairLimits(effectivePhase, s, valid, {
        extraBudget: ev.extraRepairBudget || 0,
        phaseReviewExtraBudget: ev.phaseReviewExtraRepairBudget || 0
      });
      const phaseReviewCount = limits.inPhaseReview
        ? valid.filter(a => a.repairKind !== 'build' && (
          a.repairStage === 'phase_review' ||
          (!a.repairStage && phaseCpAt > 0 && (Number(a.requestedAt) || 0) >= phaseCpAt)
        )).length
        : 0;
      const hardLimit = limits.effectiveHardReviewLimit;
      const phaseHardLimit = limits.effectivePhaseReviewLimit;
      const totalLimit = limits.effectiveTotalHardLimit;
      const suffix = buildCount > 0 ? `+编译${buildCount}` : '';
      const phaseTag = limits.phaseReviewBonus > 0 ? '·含终审+3' : '';
      if (reviewCount >= hardLimit || valid.length >= totalLimit) {
        hardStopAlerts.push(`${s.id}(审改${reviewCount}/${hardLimit}${suffix}${phaseTag})`);
      } else if (limits.inPhaseReview && phaseReviewCount >= phaseHardLimit) {
        hardStopAlerts.push(`${s.id}(终审返修${phaseReviewCount}/${phaseHardLimit}·总${reviewCount}/${hardLimit}${suffix})`);
      } else if (reviewCount >= limits.softLimit) {
        repairAlerts.push(`${s.id}(审改${reviewCount}/${limits.softLimit}${suffix})`);
      }
    }
  }
  if (hardStopAlerts.length) {
    lines.push(`返修硬熔断拦截：${list(hardStopAlerts, 4)} 已达硬上限，禁止自填 --design-reviewed 继续叠补丁，须由当前根会话用户显式拍板（批准续修或收敛放行）。`);
  }
  if (repairAlerts.length) {
    lines.push(`返修熔断提醒：${list(repairAlerts, 4)} 须先回设计层冻结不变量，grant-repair 带 --design-reviewed（≥8字）方可继续授修。`);
  }
  const triggers = [...new Set(blocked.flatMap(s => s.blockedBy.map(b => b.nextTrigger)).filter(Boolean))];
  if (triggers.length && !schedule.globalBlockReason) lines.push(`阻塞 ${blocked.length} 项，解锁：${list(triggers, 3)}`);
  if (suggestions.length) lines.push(`拆分建议 ${suggestions.length} 项（未授权）：${list(suggestions.map(s => s.id))}，详见 status。`);
  const local = requirements.filter(r => r.scope === 'local' && r.status !== 'passed');
  const production = requirements.filter(r => r.scope === 'production');
  if (local.length) lines.push(`本地要求待核：${list(local.map(r => `${r.id}${r.requiresSignoff ? '（需签认）' : ''}`), 6)}`);
  if (production.length) lines.push(`生产另行授权核对：${list(production.map(r => r.id))}`);
  return { counts, lines, gaps, requirements, phaseStates, updatedAt: bp.updatedAt, generation: bp.runtime?.generation || 1 };
}
