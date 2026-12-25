/**
 * 天工（TianGong）工程蓝图 v2 全图依赖调度、冲突检测与精确失效引擎（纯计算、零副作用、零第三方依赖）
 *
 * 核心原则：
 * - 阶段（Phase）组织交付里程碑，依赖（dependsOn / requires）决定开工，资源（resources）限制并发，证据决定完成
 * - 所有下游（CLI / Hook / 执行板 / Fleet 视图 / Sidecar 自动换脑）消费同一套计算结果，不维护第二份 DAG
 */

export const VALID_REQUIREMENT_KINDS = Object.freeze(['contract', 'accepted', 'landed']);
export const MAX_SWARM_OWNER_LENGTH = 24;
const REQUIREMENT_RE = /^(contract|accepted|landed):([A-Za-z0-9._-]+)$/;
const RESERVED_OWNER_RE = /^(?:coordinator(?:[-_].*)?|all|(?:swarm[-_])?monitor(?:[-_]?\d+)?|(?:swarm[-_])?narrator(?:[-_]?\d+)?|(?:reviewer|final|visual|audit|recheck|verify|(?:light|l2)[-_]?review(?:er)?)[-_]?\d+)$/i;
const RESERVED_SYSTEM_ONLY_RE = /^(?:coordinator(?:[-_].*)?|all|(?:swarm[-_])?monitor(?:[-_]?\d+)?|(?:swarm[-_])?narrator(?:[-_]?\d+)?)$/i;
const SWARM_OWNER_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/i;
const BUILD_RESOURCE_RE = /^(?:dotnet|pnpm|npm|yarn|bun|cargo|gradle|maven|mvn|go|pytest|tsc|vite|webpack|build|compile|test-build)[:/]/i;

export function validateSwarmOwnerName(rawOwner, { orchestration = '', allowReviewerNames = false } = {}) {
  const clean = String(rawOwner || '').trim();
  const lower = clean.toLowerCase();
  const reservedRe = allowReviewerNames ? RESERVED_SYSTEM_ONLY_RE : RESERVED_OWNER_RE;
  if (!lower || reservedRe.test(lower)) {
    return {
      ok: false,
      error: `非法或与系统/审查角色冲突：${clean || '(空)'}`,
      warning: ''
    };
  }
  if (orchestration === 'swarm' || orchestration === 'hybrid') {
    if (clean.length > MAX_SWARM_OWNER_LENGTH || !SWARM_OWNER_RE.test(clean)) {
      return {
        ok: false,
        error: `"${clean}" 不符合 AG 蜂群成员命名上限（须为 1–${MAX_SWARM_OWNER_LENGTH} 字符的 ASCII 字母/数字/连字符/下划线，且以字母或数字开头）`,
        warning: ''
      };
    }
    if (/[A-Z]/.test(clean)) {
      return {
        ok: true,
        error: '',
        warning: `成员名 "${clean}" 包含大写字母，AG 蜂群成员名要求全小写（建议改为 "${lower}" 以免宿主拒绝）`
      };
    }
  }
  return { ok: true, error: '', warning: '' };
}

export const VALID_REVIEW_SCOPES = new Set(['final_only', 'per_phase']);

export function getBlueprintReviewScope(bp) {
  return String(bp?.reviewScope || '').trim().toLowerCase() === 'final_only' ? 'final_only' : 'per_phase';
}

export function getFinalReviewPhase(bp) {
  if (getBlueprintReviewScope(bp) !== 'final_only') return null;
  if (!Array.isArray(bp?.phases) || bp.phases.length === 0) return null;
  const activePhases = bp.phases.filter(p => p && p.status !== 'skipped');
  return activePhases[activePhases.length - 1] || bp.phases[bp.phases.length - 1] || null;
}

export function isFinalReviewPhase(bp, phase) {
  if (getBlueprintReviewScope(bp) !== 'final_only') return true;
  if (!phase?.id || !Array.isArray(bp?.phases) || bp.phases.length === 0) return true;
  const lastPhase = getFinalReviewPhase(bp);
  return Boolean(lastPhase && lastPhase.id === phase.id);
}

/**
 * 解析切片在返修上限与终审检查点核验时对应的有效阶段：
 * final_only 下前序阶段 review=skipped，当最终聚合阶段已进入 review=in_progress 且存在 checkpoint 时，
 * 前序切片（含被总审打回的 freeze/契约切片，后者在 isFinalOnlyCrossPhaseRepair 中仍按契约规则触发下游失效）
 * 均挂靠至最终阶段核验独立终审返修预算（+3 轮）。
 */
export function getEffectiveReviewPhaseForSlice(bp, slicePhase) {
  if (getBlueprintReviewScope(bp) === 'final_only') {
    const finalPhase = getFinalReviewPhase(bp);
    if (finalPhase && finalPhase.id !== slicePhase?.id &&
        finalPhase.stages?.review?.status === 'in_progress' && finalPhase.checkpoint) {
      return finalPhase;
    }
  }
  return slicePhase;
}

/**
 * 判定切片是否处于 final_only 最终总审期的跨阶段定向返修（非契约/非 freeze 切片，不推倒前序阶段与无关下游）。
 */
export function isFinalOnlyCrossPhaseRepair(bp, slice, slicePhase) {
  if (getBlueprintReviewScope(bp) !== 'final_only' || !slice || !slicePhase) return false;
  const finalPhase = getFinalReviewPhase(bp);
  return Boolean(
    finalPhase &&
    finalPhase.id !== slicePhase.id &&
    finalPhase.stages?.review?.status === 'in_progress' &&
    finalPhase.checkpoint &&
    slice.kind !== 'freeze' &&
    !(Array.isArray(slice.producesContracts) && slice.producesContracts.length > 0)
  );
}

/**
 * 判定 final_only 工程是否处于「全工程业务切片已验收、即将/正在进入最终聚合终审与分层实机 E2E」的自然交棒边界。
 */
export function isAtFinalOnlyGateBoundary(bp) {
  if (!bp || bp.kind !== 'engineering' || getBlueprintReviewScope(bp) !== 'final_only') return false;
  const finalPhase = getFinalReviewPhase(bp);
  if (!finalPhase || hasLandedPhase(bp, finalPhase)) return false;
  const activePhases = (bp.phases || []).filter(p => p && p.status !== 'skipped');
  if (!activePhases.length) return false;
  let sliceCount = 0;
  for (const p of activePhases) {
    for (const w of (p.stages?.build?.waves || [])) {
      for (const s of (w?.slices || [])) {
        if (!s || s.status === 'skipped') continue;
        sliceCount += 1;
        if (!hasAcceptedSlice(bp, s)) return false;
      }
    }
  }
  if (sliceCount === 0) return false;
  const reviewStatus = finalPhase.stages?.review?.status || 'pending';
  const verifyStatus = finalPhase.stages?.verify?.status || 'pending';
  // 仅在尚未开启终审（review=pending 且无检查点）或终审已完尚未开启实机（review=completed && verify=pending）时判定为自然交棒边界，
  // 避免主规划已选择在当前会话开启 review/verify=in_progress 后与 Stop 门禁信号打架。
  const beforeFinalReview = reviewStatus === 'pending' && !finalPhase.checkpoint;
  const beforeFinalVerify = reviewStatus === 'completed' && verifyStatus === 'pending';
  return beforeFinalReview || beforeFinalVerify;
}

export function sliceRequiresReview(bp, slice) {
  if (getBlueprintReviewScope(bp) !== 'final_only') return true;
  if (!slice) return true;
  if (typeof slice.reviewGate === 'boolean') return slice.reviewGate;
  return slice.kind === 'freeze';
}

export function isV2Blueprint(bp) {
  return Boolean(bp && typeof bp === 'object' && [2, 3].includes(Number(bp.version)));
}

// v3 只升级验收协议，复用 v2 依赖图。图层只判证据结构，执行入口另核本地凭据和当前快照。
export function requiresMigration(bp) {
  return bp?.kind === 'engineering' && (bp.version !== 3 || bp.acceptanceVersion !== 1 ||
    !['swarm', 'subagent', 'hybrid'].includes(bp.orchestration));
}

const digestPattern = /^[a-f0-9]{64}$/;
export function hasAcceptedSlice(bp, slice) {
  const ev = bp.runtime?.sliceEvidence?.[slice.id];
  if (slice.status !== 'accepted' || ev?.invalidated) return false;
  if (bp.kind !== 'engineering') return true;
  const needReview = sliceRequiresReview(bp, slice);
  const reviewers = Array.isArray(ev?.reviewers) ? ev.reviewers : [];
  return !requiresMigration(bp) && ev?.reviewStatus === 'passed' && ev.verifyPassed === true && ev.verifyCmd === slice.verifyCmd &&
    ev.independenceLevel === 'new_member_independent_review' && digestPattern.test(ev.outputDigest) && digestPattern.test(ev.receiptRef) &&
    ev.authors?.length > 0 && (!needReview || reviewers.length > 0) && reviewers.every(id => digestPattern.test(id) &&
      !ev.authors.includes(id) && !ev.repairers?.includes(id));
}

export function hasLandedPhase(bp, phase) {
  if (phase.status !== 'completed' || phase.stages?.land?.status !== 'completed') return false;
  if (bp.kind !== 'engineering') return true;
  const ev = bp.runtime?.phaseEvidence?.[phase.id];
  const reviewOk = isFinalReviewPhase(bp, phase)
    ? phase.stages.review.status === 'completed'
    : ['completed', 'skipped'].includes(phase.stages.review.status);
  return !requiresMigration(bp) && !ev?.invalidated && ev?.regressionPassed === true && ev?.landed === true &&
    digestPattern.test(ev.receiptRef) && ev.digest === phase.checkpoint?.digest &&
    reviewOk && phase.stages.verify.status === 'completed' &&
    phase.stages.build.waves.every(w => w.slices.every(s => hasAcceptedSlice(bp, s)));

}

export function parseRequirementToken(raw) {
  const clean = String(raw || '').trim();
  const match = REQUIREMENT_RE.exec(clean);
  if (!match) return null;
  return { kind: match[1], target: match[2], token: `${match[1]}:${match[2]}` };
}

/**
 * 展开全蓝图索引（Phase / Wave / Slice / Contract 生产者）
 */
export function collectBlueprintGraph(bp) {
  const phasesById = new Map();
  const slicesById = new Map();
  const contractProducers = new Map(); // contractId -> [{ type: 'slice'|'phase_freeze', id, phaseId, files }]
  const allSlices = [];

  if (!bp || !Array.isArray(bp.phases)) {
    return { phasesById, slicesById, contractProducers, allSlices };
  }

  const addContractProducer = (contractId, producer) => {
    const clean = String(contractId || '').trim();
    if (!clean) return;
    if (!contractProducers.has(clean)) contractProducers.set(clean, []);
    contractProducers.get(clean).push(producer);
  };

  for (let pIdx = 0; pIdx < bp.phases.length; pIdx += 1) {
    const phase = bp.phases[pIdx];
    if (!phase || typeof phase !== 'object') continue;
    phasesById.set(phase.id, { phase, phaseIdx: pIdx, sliceIds: [] });

    const freezeContracts = Array.isArray(phase.stages?.freeze?.contracts) ? phase.stages.freeze.contracts : [];
    const freezeFiles = Array.isArray(phase.stages?.freeze?.sharedFiles) ? phase.stages.freeze.sharedFiles : [];
    const waves = Array.isArray(phase.stages?.build?.waves) ? phase.stages.build.waves : [];
    const sliceProducedContracts = new Set();

    for (let wIdx = 0; wIdx < waves.length; wIdx += 1) {
      const wave = waves[wIdx];
      const slices = Array.isArray(wave?.slices) ? wave.slices : [];
      for (let sIdx = 0; sIdx < slices.length; sIdx += 1) {
        const slice = slices[sIdx];
        if (!slice || typeof slice !== 'object') continue;
        const entry = { slice, phase, phaseId: phase.id, phaseIdx: pIdx, wave, waveId: wave.id, waveIdx: wIdx, sliceIdx: sIdx };
        allSlices.push(entry);
        if (!slicesById.has(slice.id)) {
          slicesById.set(slice.id, entry);
        }
        phasesById.get(phase.id).sliceIds.push(slice.id);
        for (const cid of (Array.isArray(slice.producesContracts) ? slice.producesContracts : [])) {
          const clean = String(cid || '').trim();
          if (!clean) continue;
          sliceProducedContracts.add(clean);
          addContractProducer(clean, {
            type: 'slice',
            id: slice.id,
            phaseId: phase.id,
            files: Array.isArray(slice.writeScopes) ? slice.writeScopes : []
          });
        }
      }
    }

    // 仅当某契约未被同阶段内的专属 freeze slice 认领时，才归属阶段 freeze 块，避免双重登记误报
    for (const cid of freezeContracts) {
      const clean = String(cid || '').trim();
      if (!clean || sliceProducedContracts.has(clean)) continue;
      addContractProducer(clean, {
        type: 'phase_freeze',
        id: phase.id,
        phaseId: phase.id,
        files: freezeFiles
      });
    }
  }

  return { phasesById, slicesById, contractProducers, allSlices };
}

/**
 * 构建全图统一依赖邻接表（涵盖 slice、contract、phase 三类节点），用于检环与可达性分析
 */
function buildUnifiedDependencyEdges(bp, graph) {
  const { phasesById, slicesById, contractProducers, allSlices } = graph;
  const adj = new Map(); // nodeKey -> Set<depNodeKey>
  const ensureNode = (key) => {
    if (!adj.has(key)) adj.set(key, new Set());
    return adj.get(key);
  };

  for (const [cid, producers] of contractProducers.entries()) {
    const cNode = `contract:${cid}`;
    const deps = ensureNode(cNode);
    for (const prod of producers) {
      if (prod.type === 'slice') deps.add(`slice:${prod.id}`);
      else deps.add(`freeze:${prod.phaseId}`);
    }
  }

  for (const [pid, meta] of phasesById.entries()) {
    const pNode = `phase:${pid}`;
    const deps = ensureNode(pNode);
    for (const sid of meta.sliceIds) {
      deps.add(`slice:${sid}`);
    }
    for (const req of (Array.isArray(meta.phase.requires) ? meta.phase.requires : [])) {
      const parsed = parseRequirementToken(req);
      if (!parsed) continue;
      if (parsed.kind === 'contract') deps.add(`contract:${parsed.target}`);
      else if (parsed.kind === 'accepted') deps.add(`slice:${parsed.target}`);
      else if (parsed.kind === 'landed') deps.add(`phase:${parsed.target}`);
    }
  }

  for (const { slice, phase, phaseId } of allSlices) {
    const sNode = `slice:${slice.id}`;
    const deps = ensureNode(sNode);
    for (const depId of (Array.isArray(slice.dependsOn) ? slice.dependsOn : [])) {
      if (slicesById.has(depId)) deps.add(`slice:${depId}`);
    }
    for (const req of (Array.isArray(slice.requires) ? slice.requires : [])) {
      const parsed = parseRequirementToken(req);
      if (!parsed) continue;
      if (parsed.kind === 'contract' && contractProducers.has(parsed.target)) deps.add(`contract:${parsed.target}`);
      else if (parsed.kind === 'accepted' && slicesById.has(parsed.target)) deps.add(`slice:${parsed.target}`);
      else if (parsed.kind === 'landed' && phasesById.has(parsed.target)) deps.add(`phase:${parsed.target}`);
    }
    // 非 freeze 切片显式继承所属阶段的 phase.requires，使全图检环与并发冲突校验准确反映阶段级依赖
    if (slice.kind !== 'freeze') {
      for (const req of (Array.isArray(phase?.requires) ? phase.requires : [])) {
        const parsed = parseRequirementToken(req);
        if (!parsed) continue;
        if (parsed.kind === 'contract' && contractProducers.has(parsed.target)) deps.add(`contract:${parsed.target}`);
        else if (parsed.kind === 'accepted' && slicesById.has(parsed.target)) deps.add(`slice:${parsed.target}`);
        else if (parsed.kind === 'landed' && phasesById.has(parsed.target)) deps.add(`phase:${parsed.target}`);
      }
      const freeze = phase?.stages?.freeze;
      const hasPhaseFreezeSlice = allSlices.some((x) => x.phaseId === phaseId && x.slice.kind === 'freeze');
      const hasPhaseFreeze = Boolean(
        freeze && (
          (freeze.contracts || []).some((cid) => (contractProducers.get(cid) || []).some((p) => p.type === 'phase_freeze')) ||
          (!hasPhaseFreezeSlice && (freeze.sharedFiles || []).length > 0)
        )
      );
      if (hasPhaseFreeze && (slice.producesContracts || []).length === 0) {
        deps.add(`freeze:${phaseId}`);
      }
    }
  }

  return adj;
}

function isReachable(adj, startNode, targetNode) {
  if (startNode === targetNode) return true;
  const visited = new Set([startNode]);
  const queue = [startNode];
  for (let i = 0; i < queue.length; i += 1) {
    const cur = queue[i];
    const nexts = adj.get(cur);
    if (!nexts) continue;
    for (const nxt of nexts) {
      if (nxt === targetNode) return true;
      if (!visited.has(nxt)) {
        visited.add(nxt);
        queue.push(nxt);
      }
    }
  }
  return false;
}

/**
 * v2 全图确定性结构校验：
 * - 悬空/重复/自依赖/重复边（dependsOn 与 requires accepted:* 重复）
 * - 显式依赖声明要求（缺失不等于空数组）
 * - 契约生产者唯一性
 * - 统一全图三色 DFS 检环（含阶段落地回边、契约生产者环、跨阶段环）
 * - 同名多重并发认领、未声明共享写点（跨波/跨阶段写范围碰撞且无序依赖）
 */
export function validateBlueprintGraphV2(bp, { checkWriteScopesConflict }) {
  const errors = [];
  const warnings = [];
  const graph = collectBlueprintGraph(bp);
  const { phasesById, slicesById, contractProducers, allSlices } = graph;

  // 1) 契约生产者唯一性
  for (const [cid, producers] of contractProducers.entries()) {
    if (producers.length > 1) {
      const desc = producers.map((p) => `${p.type}:${p.id}`).join('、');
      errors.push(`契约 ${cid} 存在多个生产者（必须唯一）：${desc}`);
    }
  }

  // 2) 阶段级 requires 校验
  for (const phase of (bp.phases || [])) {
    const seenReq = new Set();
    for (const rawReq of (Array.isArray(phase.requires) ? phase.requires : [])) {
      const parsed = parseRequirementToken(rawReq);
      if (!parsed) {
        errors.push(`阶段 ${phase.id} 的 requires 条件格式非法（仅允许 contract:/accepted:/landed:）：${rawReq}`);
        continue;
      }
      if (seenReq.has(parsed.token)) {
        errors.push(`阶段 ${phase.id} 重复声明了条件：${parsed.token}`);
        continue;
      }
      seenReq.add(parsed.token);
      if (parsed.kind === 'landed' && parsed.target === phase.id) {
        errors.push(`阶段 ${phase.id} 不能自依赖 landed:${phase.id}`);
      } else if (parsed.kind === 'landed' && !phasesById.has(parsed.target)) {
        errors.push(`阶段 ${phase.id} 依赖了不存在的阶段：landed:${parsed.target}`);
      } else if (parsed.kind === 'accepted' && !slicesById.has(parsed.target)) {
        errors.push(`阶段 ${phase.id} 依赖了不存在的切片：accepted:${parsed.target}`);
      } else if (parsed.kind === 'contract' && !contractProducers.has(parsed.target)) {
        errors.push(`阶段 ${phase.id} 依赖了无生产者的契约：contract:${parsed.target}`);
      }
    }
  }

  // 3) 切片级声明校验
  for (const { slice, phaseId } of allSlices) {
    if (bp.kind === 'engineering' && slice.dependenciesDeclared === false) {
      errors.push(`阶段 ${phaseId} 切片 ${slice.id} 未显式声明依赖（无上游时请显式写 dependsOn: [] 或 requires: []）`);
    }
    if (bp.orchestration) {
      const ownerCheck = validateSwarmOwnerName(slice.owner, { orchestration: bp.orchestration });
      if (!ownerCheck.ok) {
        errors.push(`切片 ${slice.id} 的计划负责人 owner ${ownerCheck.error}`);
      } else if (ownerCheck.warning) {
        warnings.push(`切片 ${slice.id} 的计划负责人 owner：${ownerCheck.warning}`);
      }
    }
    if (Array.isArray(slice.verifyResources) && slice.verifyResources.length > 0 && Array.isArray(slice.resources) && slice.resources.length > 0) {
      const dupRes = slice.verifyResources.filter(r => slice.resources.includes(r));
      if (dupRes.length > 0) {
        warnings.push(`切片 ${slice.id} 将资源 ${dupRes.join('、')} 同时声明在 resources 与 verifyResources（编码期仍会被独占锁死，建议仅保留在 verifyResources）`);
      }
    }
    const depSet = new Set();
    for (const depId of (slice.dependsOn || [])) {
      if (depId === slice.id) {
        errors.push(`切片 ${slice.id} 不能自依赖`);
      } else if (!slicesById.has(depId)) {
        errors.push(`切片 ${slice.id} 依赖了不存在的切片 ID：${depId}`);
      }
      depSet.add(depId);
    }

    const reqSeen = new Set();
    for (const rawReq of (slice.requires || [])) {
      const parsed = parseRequirementToken(rawReq);
      if (!parsed) {
        errors.push(`切片 ${slice.id} 的 requires 条件格式非法（仅允许 contract:/accepted:/landed:）：${rawReq}`);
        continue;
      }
      if (reqSeen.has(parsed.token)) {
        errors.push(`切片 ${slice.id} 重复声明条件：${parsed.token}`);
        continue;
      }
      reqSeen.add(parsed.token);
      if (parsed.kind === 'accepted') {
        if (parsed.target === slice.id) {
          errors.push(`切片 ${slice.id} 不能自依赖 accepted:${slice.id}`);
        } else if (depSet.has(parsed.target)) {
          errors.push(`切片 ${slice.id} 在 dependsOn 与 requires(accepted:${parsed.target}) 中重复维护了同一条边`);
        } else if (!slicesById.has(parsed.target)) {
          errors.push(`切片 ${slice.id} 依赖了不存在的切片：accepted:${parsed.target}`);
        }
      } else if (parsed.kind === 'contract') {
        if (!contractProducers.has(parsed.target)) {
          errors.push(`切片 ${slice.id} 依赖了无生产者的契约：contract:${parsed.target}`);
        } else if ((slice.producesContracts || []).includes(parsed.target)) {
          errors.push(`切片 ${slice.id} 不能同时生产并依赖同一契约：contract:${parsed.target}`);
        }
      } else if (parsed.kind === 'landed') {
        if (!phasesById.has(parsed.target)) {
          errors.push(`切片 ${slice.id} 依赖了不存在的阶段：landed:${parsed.target}`);
        } else if (parsed.target === phaseId) {
          errors.push(`切片 ${slice.id} 属于阶段 ${phaseId}，不能等待本阶段落地 landed:${phaseId}`);
        }
      }
    }

    // 检查同一切片 writeScopes 与 inputs 自冲突（若为只读输入却又列入写范围，提示警告）
    if (Array.isArray(slice.inputs) && slice.inputs.length > 0 && Array.isArray(slice.writeScopes) && slice.writeScopes.length > 0) {
      const selfOverlap = checkWriteScopesConflict(slice.inputs, slice.writeScopes);
      if (selfOverlap.length > 0) {
        warnings.push(`切片 ${slice.id} 的只读 inputs 与自身 writeScopes 存在重叠：${selfOverlap[0].scopeA}`);
      }
    }
  }

  // 4) 全图统一三色 DFS 检环（slice + contract + phase）
  const adj = buildUnifiedDependencyEdges(bp, graph);
  const color = new Map();
  const stack = [];
  const reportedCycles = new Set();
  const visit = (node) => {
    color.set(node, 1);
    stack.push(node);
    for (const dep of (adj.get(node) || [])) {
      const c = color.get(dep) || 0;
      if (c === 1) {
        const idx = stack.indexOf(dep);
        const cyclePath = [...stack.slice(idx), dep].join(' -> ');
        if (!reportedCycles.has(cyclePath)) {
          reportedCycles.add(cyclePath);
          errors.push(`全图依赖存在环路：${cyclePath}`);
        }
      } else if (c === 0) {
        visit(dep);
      }
    }
    stack.pop();
    color.set(node, 2);
  };
  for (const node of adj.keys()) {
    if (!color.get(node)) visit(node);
  }

  // 5) 写范围重叠 & 潜在并发切片同名多重认领检查
  if (bp.kind === 'engineering' && errors.length === 0) {
    for (let i = 0; i < allSlices.length; i += 1) {
      for (let j = i + 1; j < allSlices.length; j += 1) {
        const a = allSlices[i];
        const b = allSlices[j];
        const nodeA = `slice:${a.slice.id}`;
        const nodeB = `slice:${b.slice.id}`;
        const ordered = isReachable(adj, nodeA, nodeB) || isReachable(adj, nodeB, nodeA);

        // 潜在并发的两切片：禁止同名 owner 多重认领
        if (!ordered && bp.orchestration && a.slice.owner && b.slice.owner && a.slice.owner.toLowerCase() === b.slice.owner.toLowerCase()) {
          errors.push(`切片 ${a.slice.id}（${a.phaseId}）与 ${b.slice.id}（${b.phaseId}）无先后依赖却同名认领负责人 "${a.slice.owner}"`);
        }

        // 写范围重叠检测：
        // - 同阶段内任意两切片（即使有先后依赖）共享 writeScopes 会导致后切片改写破坏前切片局部快照并引发归属互锁，一律禁止；
        // - 跨阶段两切片仅在后切片显式/传递依赖前阶段 landed:<phaseId> 时允许演进同一文件，否则一律禁止。
        const overlaps = checkWriteScopesConflict(a.slice.writeScopes, b.slice.writeScopes);
        if (overlaps.length > 0) {
          const detail = overlaps.slice(0, 2).map((o) => `${o.scopeA} ∩ ${o.scopeB}`).join('，');
          if (a.phaseId === b.phaseId) {
            errors.push(`同阶段写范围重叠：切片 ${a.slice.id} 与 ${b.slice.id}（${a.phaseId}）存在重叠写范围 ${detail}；请确保同阶段内每个文件由唯一切片独占（如公共装配/配置归最后集成片或按具体路径拆分），避免后切片改写导致前切片验收快照失效互锁`);
          } else {
            const landedOrdered =
              isReachable(adj, nodeA, `phase:${b.phaseId}`) ||
              isReachable(adj, nodeB, `phase:${a.phaseId}`);
            if (!landedOrdered) {
              errors.push(`未声明共享写点：切片 ${a.slice.id}（${a.phaseId}）与 ${b.slice.id}（${b.phaseId}）存在跨阶段重叠写范围 ${detail}；请拆分为互斥写范围，或在后阶段显式依赖 landed:${a.phaseId} 待前阶段落地后再演进`);
            }
          }
        }

        // 潜在并发且写范围/输入完全互斥的两切片：若在 resources 中共享构测类资源，提示迁移至 verifyResources 释放并行编码
        if (!ordered && overlaps.length === 0 &&
            checkWriteScopesConflict(a.slice.inputs || [], b.slice.writeScopes).length === 0 &&
            checkWriteScopesConflict(a.slice.writeScopes, b.slice.inputs || []).length === 0) {
          const sharedBuildRes = (a.slice.resources || []).filter(r => (b.slice.resources || []).includes(r) && BUILD_RESOURCE_RE.test(r));
          if (sharedBuildRes.length > 0) {
            warnings.push(`切片 ${a.slice.id} 与 ${b.slice.id} 写范围互斥却共享构测类资源 ${sharedBuildRes.join('、')}，会在编码阶段强行串行；建议移至 verifyResources 仅在构测窗口互斥`);
          }
        }
      }
    }

    // 检查阶段级 freeze.sharedFiles（未被本阶段 kind:'freeze' 切片认领的基线文件）与切片的写范围重叠
    for (const [phaseId, phaseMeta] of phasesById.entries()) {
      const sharedFiles = Array.isArray(phaseMeta.phase?.stages?.freeze?.sharedFiles)
        ? phaseMeta.phase.stages.freeze.sharedFiles.filter(Boolean)
        : [];
      if (!sharedFiles.length) continue;
      const freezeSliceScopes = allSlices
        .filter((x) => x.phaseId === phaseId && x.slice.kind === 'freeze')
        .flatMap((x) => x.slice.writeScopes || []);
      const unclaimedShared = freezeSliceScopes.length > 0
        ? sharedFiles.filter((sf) => !freezeSliceScopes.some((fs) => scopeCoversTarget(fs, sf)))
        : sharedFiles;
      if (!unclaimedShared.length) continue;
      for (const entry of allSlices) {
        if (entry.phaseId === phaseId && entry.slice.kind === 'freeze') continue;
        const overlaps = checkWriteScopesConflict(unclaimedShared, entry.slice.writeScopes);
        if (!overlaps.length) continue;
        const detail = overlaps.slice(0, 2).map((o) => `${o.scopeA} ∩ ${o.scopeB}`).join('，');
        if (entry.phaseId === phaseId) {
          errors.push(`同阶段写范围重叠：阶段 ${phaseId} 的 freeze.sharedFiles 与切片 ${entry.slice.id} 存在重叠写范围 ${detail}；请将冻结基线文件归属到唯一 freeze 切片或拆分为互斥路径`);
        } else if (!isReachable(adj, `slice:${entry.slice.id}`, `phase:${phaseId}`)) {
          errors.push(`未声明共享写点：阶段 ${phaseId} 的 freeze.sharedFiles 与跨阶段切片 ${entry.slice.id}（${entry.phaseId}）存在重叠写范围 ${detail}；请拆分为互斥写范围，或在后阶段显式依赖 landed:${phaseId} 待前阶段落地后再演进`);
        }
      }
    }
  }

  return { errors, warnings };
}

/**
 * 判定某个具名条件在当前运行时状态下是否已满足
 */
export function evaluateCondition(bp, graph, rawCondition) {
  const parsed = parseRequirementToken(rawCondition);
  if (!parsed) {
    return { satisfied: false, kind: 'invalid', target: String(rawCondition || ''), reason: `非法条件：${rawCondition}` };
  }

  const runtime = bp.runtime || {};
  const contracts = runtime.contracts || {};
  const sliceEvidence = runtime.sliceEvidence || {};

  if (parsed.kind === 'contract') {
    const cid = parsed.target;
    const prodList = graph.contractProducers.get(cid) || [];
    const prod = prodList[0];
    if (!prod) {
      return { satisfied: false, kind: 'contract', target: parsed.token, reason: `缺少契约 ${cid} 的生产者`, nextTrigger: `定义并冻结契约 ${cid}` };
    }
    const rec = contracts[cid];
    if (rec?.status === 'frozen' && rec.versionDigest && !rec.invalidated) {
      if (prod.type === 'slice') {
        const sMeta = graph.slicesById.get(prod.id);
        if (sMeta && hasAcceptedSlice(bp, sMeta.slice) && rec.versionDigest === sliceEvidence[prod.id]?.outputDigest) {
          return { satisfied: true, kind: 'contract', target: parsed.token, versionDigest: rec.versionDigest };
        }
      } else {
        const pMeta = graph.phasesById.get(prod.phaseId);
        if (pMeta?.phase?.stages?.freeze?.status === 'completed') {
          return { satisfied: true, kind: 'contract', target: parsed.token, versionDigest: rec.versionDigest };
        }
      }
    }
    // 兼容阶段 freeze 已完成且含契约但未显式建 runtime.contracts 记录的场景（仅限阶段级 freeze，且要求非 slice 契约）
    if (prod.type === 'phase_freeze') {
      const pMeta = graph.phasesById.get(prod.phaseId);
      if (pMeta?.phase?.stages?.freeze?.status === 'completed' && !rec?.invalidated && pMeta.phase.stages.freeze.versionDigest) {
        return { satisfied: true, kind: 'contract', target: parsed.token, versionDigest: pMeta.phase.stages.freeze.versionDigest };
      }
    }
    const holder = prod.type === 'slice' ? (graph.slicesById.get(prod.id)?.slice?.owner || prod.id) : prod.phaseId;
    return {
      satisfied: false,
      kind: 'contract',
      target: parsed.token,
      holder,
      reason: `等待契约 ${cid} 冻结并通过契约检查（生产者：${prod.id}）`,
      nextTrigger: `contract:${cid} 冻结核实`
    };
  }

  if (parsed.kind === 'accepted') {
    const sid = parsed.target;
    const meta = graph.slicesById.get(sid);
    if (!meta) {
      return { satisfied: false, kind: 'dependency', target: parsed.token, reason: `上游切片 ${sid} 不存在`, nextTrigger: '修正蓝图依赖' };
    }
    const ev = sliceEvidence[sid];
    const isAccepted = hasAcceptedSlice(bp, meta.slice);
    if (isAccepted) {
      return { satisfied: true, kind: 'dependency', target: parsed.token, outputDigest: ev?.outputDigest || '' };
    }
    const statusHint = meta.slice.status === 'in_review'
      ? `切片 ${sid} 已交回但尚在独立审改中（未 accepted）`
      : (meta.slice.status === 'in_progress'
          ? `切片 ${sid} 正在实施中（负责人：${meta.slice.owner || sid}）`
          : (ev?.invalidated
              ? `切片 ${sid} 证据已失效（${ev.invalidationReason || '上游变更'}），待复核`
              : `等待上游切片 ${sid} 通过独立审查与验收`));
    return {
      satisfied: false,
      kind: 'dependency',
      target: parsed.token,
      holder: meta.slice.owner || sid,
      reason: statusHint,
      nextTrigger: `accepted:${sid}`
    };
  }

  if (parsed.kind === 'landed') {
    const pid = parsed.target;
    const meta = graph.phasesById.get(pid);
    if (!meta) {
      return { satisfied: false, kind: 'milestone', target: parsed.token, reason: `上游阶段 ${pid} 不存在`, nextTrigger: '修正蓝图依赖' };
    }
    const landed = hasLandedPhase(bp, meta.phase);
    if (landed) {
      return { satisfied: true, kind: 'milestone', target: parsed.token };
    }
    return {
      satisfied: false,
      kind: 'milestone',
      target: parsed.token,
      holder: pid,
      reason: `等待里程碑阶段 ${pid}（${meta.phase.title}）完成验收落地`,
      nextTrigger: `landed:${pid}`
    };
  }

  return { satisfied: false, kind: 'invalid', target: parsed.token, reason: '未知条件类型' };
}

/**
 * 计算每个切片的下游关键路径权重（直接+传递解除阻塞数 & 最大剩余依赖深度）
 */
function computePriorityMetrics(graph) {
  const reverseAdj = new Map(); // sliceId -> Set<downstreamSliceId>
  for (const { slice } of graph.allSlices) {
    if (!reverseAdj.has(slice.id)) reverseAdj.set(slice.id, new Set());
  }

  for (const { slice } of graph.allSlices) {
    const upstreams = new Set();
    for (const depId of (slice.dependsOn || [])) upstreams.add(depId);
    for (const req of (slice.requires || [])) {
      const parsed = parseRequirementToken(req);
      if (!parsed) continue;
      if (parsed.kind === 'accepted') upstreams.add(parsed.target);
      else if (parsed.kind === 'contract') {
        for (const prod of (graph.contractProducers.get(parsed.target) || [])) {
          if (prod.type === 'slice') upstreams.add(prod.id);
        }
      } else if (parsed.kind === 'landed') {
        const pMeta = graph.phasesById.get(parsed.target);
        for (const sid of (pMeta?.sliceIds || [])) upstreams.add(sid);
      }
    }
    for (const up of upstreams) {
      if (reverseAdj.has(up)) reverseAdj.get(up).add(slice.id);
    }
  }

  const depthMemo = new Map();
  const getDepth = (sid, visiting = new Set()) => {
    if (depthMemo.has(sid)) return depthMemo.get(sid);
    if (visiting.has(sid)) return 0;
    visiting.add(sid);
    let maxChild = 0;
    for (const child of (reverseAdj.get(sid) || [])) {
      const childEntry = graph.slicesById.get(child);
      if (childEntry && !['accepted', 'completed', 'skipped'].includes(childEntry.slice.status)) {
        maxChild = Math.max(maxChild, 1 + getDepth(child, visiting));
      }
    }
    visiting.delete(sid);
    depthMemo.set(sid, maxChild);
    return maxChild;
  };

  const unblockCountMemo = new Map();
  const getUnblockCount = (sid) => {
    if (unblockCountMemo.has(sid)) return unblockCountMemo.get(sid);
    const seen = new Set();
    const queue = [...(reverseAdj.get(sid) || [])];
    for (let i = 0; i < queue.length; i += 1) {
      const cur = queue[i];
      if (seen.has(cur)) continue;
      const entry = graph.slicesById.get(cur);
      if (entry && !['accepted', 'completed', 'skipped'].includes(entry.slice.status)) {
        seen.add(cur);
        for (const nxt of (reverseAdj.get(cur) || [])) {
          if (!seen.has(nxt)) queue.push(nxt);
        }
      }
    }
    unblockCountMemo.set(sid, seen.size);
    return seen.size;
  };

  const metrics = new Map();
  for (const { slice } of graph.allSlices) {
    metrics.set(slice.id, {
      unblockCount: getUnblockCount(slice.id),
      remainingDepth: getDepth(slice.id)
    });
  }
  return metrics;
}

/**
 * 收集所有仍在占用写权/读入/资源的活跃或待核实（unconfirmed_timeout）租约
 */
export function collectActiveLeases(bp, graph) {
  const leases = [];
  const attempts = Array.isArray(bp?.runtime?.attempts) ? bp.runtime.attempts : [];
  const activeAttemptStatuses = new Set(['reserved', 'confirmed', 'unconfirmed_timeout']);
  const seenSliceIds = new Set();

  for (const att of attempts) {
    if (!att || !activeAttemptStatuses.has(att.status)) continue;
    const isWritable = ['implement', 'freeze', 'repair'].includes(att.mode);
    leases.push({
      source: 'attempt',
      attemptId: att.attemptId,
      sliceId: att.sliceId || '',
      owner: att.memberName || att.plannedOwner || '',
      mode: att.mode,
      status: att.status,
      writeScopes: isWritable ? (Array.isArray(att.writeScopes) ? att.writeScopes : []) : [],
      inputs: Array.isArray(att.inputs) ? att.inputs : [],
      resources: Array.isArray(att.resources) ? att.resources : []
    });
    if (att.sliceId && isWritable) seenSliceIds.add(att.sliceId);
  }

  // 兼容直接置为 in_progress 但尚未登记 attempt 记录的切片（防状态脱节漏互斥）
  for (const { slice } of graph.allSlices) {
    if (slice.status === 'in_progress' && !seenSliceIds.has(slice.id)) {
      leases.push({
        source: 'slice',
        attemptId: '',
        sliceId: slice.id,
        owner: slice.owner || '',
        mode: slice.kind === 'freeze' ? 'freeze' : 'implement',
        status: 'confirmed',
        writeScopes: Array.isArray(slice.writeScopes) ? slice.writeScopes : [],
        inputs: Array.isArray(slice.inputs) ? slice.inputs : [],
        resources: Array.isArray(slice.resources) ? slice.resources : []
      });
    }
  }

  const activeResources = new Map();
  for (const lease of leases) {
    for (const res of lease.resources) {
      activeResources.set(res, { holderType: lease.source, holderId: lease.sliceId || lease.attemptId, owner: lease.owner, status: lease.status });
    }
  }
  const externalRes = bp?.runtime?.activeResources && typeof bp.runtime.activeResources === 'object'
    ? bp.runtime.activeResources
    : {};
  for (const [resKey, info] of Object.entries(externalRes)) {
    if (info && typeof info === 'object') {
      activeResources.set(resKey, {
        holderType: info.holderType || 'command',
        holderId: info.holderId || info.commandId || resKey,
        owner: info.owner || 'coordinator',
        status: info.status || 'active'
      });
    }
  }

  return { leases, activeResources };
}

/**
 * 全图依赖调度核心计算：返回就绪候选、阻塞诊断、在途/审改/已验收集合与全局阻塞原因
 */
export function evaluateBlueprintSchedule(bp, { checkWriteScopesConflict }) {
  const graph = collectBlueprintGraph(bp);
  const { leases, activeResources } = collectActiveLeases(bp, graph);
  const ready = [];
  const blocked = [];
  const inProgress = [];
  const inReview = [];
  const accepted = [];
  const skipped = [];

  let globalBlockReason = '';
  if (!bp || typeof bp !== 'object') {
    globalBlockReason = '蓝图无效';
  } else if (requiresMigration(bp)) {
    globalBlockReason = '工程未启用强制取证，待安全迁移';
  } else if (bp.status === 'completed') {
    globalBlockReason = '蓝图已完成';
  } else if (bp.status === 'abandoned') {
    globalBlockReason = '蓝图已放弃';
  } else if (bp.status === 'draft') {
    globalBlockReason = '蓝图处于草稿态，尚未通过校验';
  } else if (bp.status === 'needs_confirmation') {
    globalBlockReason = '蓝图存在待用户确认项（needs_confirmation）';
  } else if (bp.paused) {
    globalBlockReason = '蓝图已暂停派工（paused）';
  }

  const priorityMetrics = computePriorityMetrics(graph);
  const sliceEvidence = bp?.runtime?.sliceEvidence || {};
  const engineering = bp?.kind === 'engineering';
  const planning = engineering && !bp.paused && !requiresMigration(bp) && ['draft', 'needs_confirmation'].includes(bp.status);
  const splitCandidates = [];
  // 草稿、待批仍对外显示原来的全局阻塞，仅在内部分析实际依赖，不产生就绪项。
  const block = (item, blockedBy = []) => blocked.push({
    ...item,
    blockedBy: globalBlockReason ? [{
      kind: bp?.paused ? 'paused' : 'needs_confirmation', targets: [bp?.status || 'unknown'], holders: [],
      reason: globalBlockReason, nextTrigger: bp?.paused ? '执行 resume 恢复' : '完成 approve 确认'
    }] : blockedBy
  });

  for (const entry of graph.allSlices) {
    const { slice, phase, phaseId, phaseIdx, waveId, waveIdx } = entry;
    const baseItem = {
      id: slice.id,
      title: slice.title,
      kind: slice.kind || 'implementation',
      phaseId,
      phaseTitle: phase.title,
      waveId,
      owner: slice.owner,
      tier: slice.tier,
      writeScopes: slice.writeScopes || [],
      inputs: slice.inputs || [],
      resources: slice.resources || [],
      verifyResources: slice.verifyResources || [],
      producesContracts: slice.producesContracts || [],
      verifyCmd: slice.verifyCmd || '',
      status: slice.status,
      slice
    };

    if (hasAcceptedSlice(bp, slice)) {
      accepted.push(baseItem);
      continue;
    }
    if (bp.kind === 'engineering' && ['accepted', 'completed', 'skipped'].includes(slice.status)) {
      inReview.push({ ...baseItem, evidence: null, reason: '缺少有效独立验收凭据' });
      continue;
    }
    if (slice.status === 'skipped') {
      skipped.push(baseItem);
      continue;
    }
    if (slice.status === 'in_progress') {
      const lease = leases.find((l) => l.sliceId === slice.id);
      inProgress.push({ ...baseItem, attemptId: lease?.attemptId || '', leaseStatus: lease?.status || 'confirmed' });
      continue;
    }
    if (slice.status === 'in_review') {
      inReview.push({ ...baseItem, evidence: sliceEvidence[slice.id] || null });
      continue;
    }

    if (globalBlockReason && !planning) {
      block(baseItem);
      continue;
    }

    if (slice.status === 'blocked') {
      block(baseItem, [{ kind: 'external_blocker', targets: [slice.id], holders: [slice.owner || slice.id], reason: slice.blockedReason || '显式标记为外部阻塞', nextTrigger: '解除阻塞并重置状态' }]);
      continue;
    }

    // 1) 检查是否存在未核实超时占用
    const unconfirmed = leases.find((l) => l.sliceId === slice.id && l.status === 'unconfirmed_timeout');
    if (unconfirmed) {
      block(baseItem, [{ kind: 'unconfirmed_attempt', targets: [unconfirmed.attemptId], holders: [unconfirmed.owner], reason: `前次派工 ${unconfirmed.attemptId} 处于待核实态，未确认前禁止重派`, nextTrigger: '核实宿主成员状态' }]);
      continue;
    }

    const blockers = [];

    // 2) 检查上游依赖条件（dependsOn 等价于 accepted:<id>；requires 精确求值）
    for (const depId of (slice.dependsOn || [])) {
      const cond = evaluateCondition(bp, graph, `accepted:${depId}`);
      if (!cond.satisfied) {
        blockers.push({ kind: cond.kind, targets: [cond.target], holders: cond.holder ? [cond.holder] : [], reason: cond.reason, nextTrigger: cond.nextTrigger });
      }
    }
    for (const req of (slice.requires || [])) {
      const cond = evaluateCondition(bp, graph, req);
      if (!cond.satisfied) {
        blockers.push({ kind: cond.kind, targets: [cond.target], holders: cond.holder ? [cond.holder] : [], reason: cond.reason, nextTrigger: cond.nextTrigger });
      }
    }
    // 切片自身的 landed 与阶段继承的 landed 同名也不能当成粗阶段墙。
    const hasDirectBlocker = blockers.length > 0;
    // 阶段级显式 requires（若当前切片不是 freeze 切片且阶段声明了 requires）
    if (slice.kind !== 'freeze') {
      for (const req of (Array.isArray(phase.requires) ? phase.requires : [])) {
        const cond = evaluateCondition(bp, graph, req);
        if (!cond.satisfied) {
          blockers.push({ kind: cond.kind, targets: [cond.target], holders: cond.holder ? [cond.holder] : [], reason: cond.reason, nextTrigger: cond.nextTrigger });
        }
      }
      // 阶段级 freeze（仅当阶段声明了非 slice 认领的 freeze 共享项且 freeze 未完成时约束同阶段非 freeze 切片）
      const freeze = phase.stages?.freeze;
      const hasPhaseLevelFreeze = Boolean(
        freeze &&
        freeze.status !== 'completed' &&
        freeze.status !== 'skipped' &&
        (
          (freeze.sharedFiles || []).length > 0 ||
          (freeze.contracts || []).some((cid) => (graph.contractProducers.get(cid) || []).some((p) => p.type === 'phase_freeze'))
        )
      );
      if (hasPhaseLevelFreeze && (slice.producesContracts || []).length === 0) {
        blockers.push({
          kind: 'contract',
          targets: [`freeze:${phaseId}`],
          holders: [phaseId],
          reason: `等待阶段 ${phaseId} 共享基线冻结（freeze）完成`,
          nextTrigger: `${phaseId} freeze completed`
        });
      }
    }

    // 3) 检查与所有在途/待核实租约的写写、读写、负责人碰撞
    const ownerLower = String(slice.owner || '').trim().toLowerCase();
    for (const lease of leases) {
      if (ownerLower && lease.owner && lease.owner.toLowerCase() === ownerLower) {
        blockers.push({
          kind: 'owner_busy',
          targets: [lease.sliceId || lease.attemptId],
          holders: [lease.owner],
          reason: `负责人 ${lease.owner} 正在执行 ${lease.sliceId || lease.attemptId}（${lease.status}）`,
          nextTrigger: `${lease.sliceId || lease.owner} 交回`
        });
      }
      if (lease.writeScopes.length > 0 && (slice.writeScopes || []).length > 0) {
        const ww = checkWriteScopesConflict(slice.writeScopes, lease.writeScopes);
        if (ww.length > 0) {
          blockers.push({
            kind: 'write_conflict',
            targets: [ww[0].scopeA],
            holders: [lease.owner || lease.sliceId],
            reason: `写范围 ${ww[0].scopeA} 与在途切片 ${lease.sliceId} 冲突`,
            nextTrigger: `${lease.sliceId} 交回写权`
          });
        }
      }
      if (lease.writeScopes.length > 0 && (slice.inputs || []).length > 0) {
        const rw = checkWriteScopesConflict(slice.inputs, lease.writeScopes);
        if (rw.length > 0) {
          blockers.push({
            kind: 'read_write_conflict',
            targets: [rw[0].scopeA],
            holders: [lease.owner || lease.sliceId],
            reason: `只读输入 ${rw[0].scopeA} 正在被在途切片 ${lease.sliceId} 写入`,
            nextTrigger: `${lease.sliceId} 交回写权`
          });
        }
      }
      if (lease.inputs.length > 0 && (slice.writeScopes || []).length > 0) {
        const wr = checkWriteScopesConflict(slice.writeScopes, lease.inputs);
        if (wr.length > 0) {
          blockers.push({
            kind: 'read_write_conflict',
            targets: [wr[0].scopeA],
            holders: [lease.owner || lease.sliceId],
            reason: `写范围 ${wr[0].scopeA} 正被在途切片 ${lease.sliceId} 作为只读输入使用`,
            nextTrigger: `${lease.sliceId} 结束读取`
          });
        }
      }
    }

    // 4) 检查互斥资源锁（一次检查全部资源，防部分持有死锁）
    for (const resKey of (slice.resources || [])) {
      const holder = activeResources.get(resKey);
      if (holder) {
        blockers.push({
          kind: 'resource',
          targets: [resKey],
          holders: [holder.owner || holder.holderId],
          reason: `独占资源 ${resKey} 正被 ${holder.holderId}（${holder.owner}）占用`,
          nextTrigger: `资源 ${resKey} 释放`
        });
      }
    }

    // 只复用调度已核实的阻塞事实。独立准备可评估阶段墙；其余拆分必须完整保留硬前置。
    if (engineering && slice.status === 'pending' && !['completed', 'skipped'].includes(phase.status)) {
      const wall = !hasDirectBlocker && blockers.length > 0 && blockers.every(b => b.kind === 'milestone');
      const separable = baseItem.kind === 'implementation' && baseItem.writeScopes.length > 1 &&
        blockers.every(b => ['contract', 'dependency', 'milestone'].includes(b.kind) && !b.targets[0].startsWith('freeze:'));
      if (wall || separable) splitCandidates.push({ item: baseItem, phase, barriers: wall ? blockers.flatMap(b => b.targets) : [] });
    }
    if (blockers.length > 0 || globalBlockReason) {
      block(baseItem, blockers);
    } else {
      const pm = priorityMetrics.get(slice.id) || { unblockCount: 0, remainingDepth: 0 };
      ready.push({
        ...baseItem,
        unblockCount: pm.unblockCount,
        remainingDepth: pm.remainingDepth,
        readySince: Number(slice.readySince || 0) || 0,
        phaseIdx,
        waveIdx
      });
    }
  }

  // 优先级排序：先解除最多下游阻塞 -> 最长剩余依赖链 -> 更早等待 -> 阶段/波次软偏好 -> 稳定 ID
  ready.sort((a, b) => {
    if (b.unblockCount !== a.unblockCount) return b.unblockCount - a.unblockCount;
    if (b.remainingDepth !== a.remainingDepth) return b.remainingDepth - a.remainingDepth;
    if (a.readySince !== b.readySince) {
      if (a.readySince === 0) return 1;
      if (b.readySince === 0) return -1;
      return a.readySince - b.readySince;
    }
    if (a.phaseIdx !== b.phaseIdx) return a.phaseIdx - b.phaseIdx;
    if (a.waveIdx !== b.waveIdx) return a.waveIdx - b.waveIdx;
    return a.id.localeCompare(b.id);
  });

  const activePhaseSet = new Set();
  for (const item of [...ready, ...inProgress, ...inReview]) activePhaseSet.add(item.phaseId);
  for (const phase of (bp?.phases || [])) {
    if (phase.status === 'in_progress') activePhaseSet.add(phase.id);
  }

  return {
    ready,
    ...(engineering ? {
      ...recommendBatch(ready, { checkWriteScopesConflict }),
      suggestions: suggestPhaseSplits(bp, graph, splitCandidates, { checkWriteScopesConflict })
    } : {}),
    blocked,
    inProgress,
    inReview,
    accepted,
    skipped,
    activePhaseIds: [...activePhaseSet],
    activeResources: Object.fromEntries(activeResources.entries()),
    globalBlockReason,
    isAllSlicesAccepted: graph.allSlices.length > 0 && graph.allSlices.every(
      ({ slice }) => hasAcceptedSlice(bp, slice) || (bp.kind !== 'engineering' && slice.status === 'skipped')
    )
  };
}

/**
 * 批量预占前的组内两两冲突检查（整批通过或整批拒绝，不互持部分资源）
 */
export function checkBatchDispatchConflicts(candidateSlices, { checkWriteScopesConflict }) {
  const list = Array.isArray(candidateSlices) ? candidateSlices : [];
  const seenIds = new Set();
  const seenOwners = new Set();
  const seenResources = new Map();

  for (let i = 0; i < list.length; i += 1) {
    const a = list[i];
    if (seenIds.has(a.id)) {
      return { ok: false, error: `同一批派工包含重复切片：${a.id}` };
    }
    seenIds.add(a.id);

    const ownerLower = String(a.owner || '').trim().toLowerCase();
    if (ownerLower) {
      if (seenOwners.has(ownerLower)) {
        return { ok: false, error: `同一批派工包含同名负责人：${a.owner}` };
      }
      seenOwners.add(ownerLower);
    }

    for (const res of (a.resources || [])) {
      if (seenResources.has(res)) {
        return { ok: false, error: `同一批派工争用同一独占资源 ${res}（${seenResources.get(res)} 与 ${a.id}），整批拒绝以防死锁` };
      }
      seenResources.set(res, a.id);
    }

    for (let j = i + 1; j < list.length; j += 1) {
      const b = list[j];
      const ww = checkWriteScopesConflict(a.writeScopes, b.writeScopes);
      if (ww.length > 0) {
        return { ok: false, error: `同一批派工写范围冲突（${a.id} 与 ${b.id}：${ww[0].scopeA} ∩ ${ww[0].scopeB}）` };
      }
      const rw = checkWriteScopesConflict(a.inputs, b.writeScopes);
      if (rw.length > 0) {
        return { ok: false, error: `同一批派工读写冲突（${a.id} 输入 ${rw[0].scopeA} 与 ${b.id} 写范围冲突）` };
      }
      const wr = checkWriteScopesConflict(a.writeScopes, b.inputs);
      if (wr.length > 0) {
        return { ok: false, error: `同一批派工读写冲突（${a.id} 写范围 ${wr[0].scopeA} 与 ${b.id} 输入冲突）` };
      }
    }
  }
  return { ok: true };
}

// 与蓝图单波建议上限一致，仅限制推荐规模，不限制 ready 或赋予实际派工权。
const BATCH_LIMIT = 6;

export function recommendBatch(ready, { checkWriteScopesConflict, limit = BATCH_LIMIT }) {
  const capacity = Math.max(0, Math.min(BATCH_LIMIT, Math.trunc(limit) || 0));
  const conflict = (item, selected) => {
    for (const peer of selected) {
      const result = checkBatchDispatchConflicts([peer, item], { checkWriteScopesConflict });
      if (!result.ok) return { reason: result.error, nextTrigger: `${peer.id} 交回后重算` };
    }
    return null;
  };
  const select = (omit) => {
    const selected = [];
    for (const item of ready) {
      if (selected.length === capacity) break;
      if (item === omit || conflict(item, selected)) continue;
      selected.push(item);
    }
    return selected;
  };

  // 优先级贪心若未填满，逐一让出一个入选项重放；只接受更宽的批次，同宽保留更高优先级。
  // 从低优先级开始试让，最多扫描 6 轮，不枚举全图子集。
  const first = select();
  let batch = first;
  for (let i = first.length - 1; i >= 0 && batch.length < capacity; i--) {
    const alt = select(first[i]);
    if (alt.length > batch.length) batch = alt;
  }
  const deferred = [];
  for (const item of ready) {
    if (batch.includes(item)) continue;
    const wait = conflict(item, batch) || {
      reason: capacity ? `本批已推荐 ${capacity} 路` : '当前推荐上限为 0 路', nextTrigger: '本批出现空位后重算'
    };
    deferred.push({ id: item.id, phaseId: item.phaseId, ...wait });
  }
  return { batch, deferred };
}

// 先找能直接指向原写点子集的验证入口。仅认完整路径参数，不从任务名、命令名或章节描述猜业务归属。
function findSplitBoundary(item, requirements, contracts, checkWriteScopesConflict) {
  const { inputs, writeScopes, verifyCmd } = item;
  const local = requirements.filter(r => r.scope === 'local' && r.kind === 'test' && !r.dependsOn?.length && !r.requiresSignoff);
  const commands = [...local, { command: verifyCmd }];
  const path = value => value.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  for (const { id, command } of commands) {
    if (!command || /[;&|<>`$\r\n]/.test(command) || requirements.some(r => r.command === command && !local.includes(r))) continue;
    const args = new Set(command.split(/\s+/).slice(1).map(arg => path(arg.replace(/^["']|["']$/g, ''))));
    const group = writeScopes.filter(scope => args.has(path(scope)));
    if (group.length && group.length < writeScopes.length) {
      return { group, command, reason: `${id ? `本地需求 ${id}` : '原片'}的验证参数明确指向部分写点` };
    }
  }

  // 路径对应只产生待核实假设；整体验证不能冒充子片验证。同目录文件须至少两组输入对应，不能凭后缀分工。
  const stem = scope => path(scope).split('/').at(-1).replace(/\.[^.]+$/, '');
  const anchors = new Map();
  for (const { target, files } of contracts) {
    if (checkWriteScopesConflict(inputs, files).length) anchors.set(target.toLowerCase(), `契约 contract:${target} 及其只读输入`);
  }
  for (const input of inputs) {
    const name = stem(input);
    if (name && !/[*?\[{]/.test(input) && !anchors.has(name)) anchors.set(name, `只读输入 ${input}`);
  }
  const paired = new Set(writeScopes.map(stem).filter(name => anchors.has(name)));
  for (const [name, source] of anchors) {
    const group = writeScopes.filter(scope => path(scope).split('/').slice(0, -1).includes(name) ||
      (paired.size > 1 && stem(scope) === name));
    if (group.length && group.length < writeScopes.length) {
      return { group, command: '', reason: `${source}与写点中的 ${name} 同名，需核实能否单独验证` };
    }
  }
  return null;
}

function draftSliceSplit(bp, graph, item, target, barriers, dependencies, requirements, boundary) {
  const { id, phaseId, owner, inputs, writeScopes, verifyCmd, resources, slice } = item;
  const { group, command, reason } = boundary;
  const mergeWriteScopes = writeScopes.filter(scope => !group.includes(scope));
  const requirementIds = requirements.map(r => r.id);
  const base = ['ready', 'executing'].includes(bp.status) ? bp.approvalHash || '' : '';
  const needs = [];
  if (!base) needs.push('base');
  if (!command) needs.push('split.verifyCmd');
  let splitId = `${id}-prep`;
  for (let i = 2; graph.slicesById.has(splitId); i++) splitId = `${id}-prep-${i}`;
  // revise 自动继承资源、让原片等待新片并保留验收锚点。两片有序，沿用原负责人，不虚构新成员。
  const dependsOn = [...(slice.dependsOn || [])];
  const accepted = dependsOn.map(dep => `accepted:${dep}`);
  const requires = dependencies.filter(t => !barriers.includes(t) && !accepted.includes(t));
  const split = { id: splitId, title: `${item.title || id}：准备 ${group[0]}`, owner, inputs: [...inputs],
    writeScopes: group, requires, dependsOn, verifyCmd: command };
  const revision = { base, reason: reason.slice(0, 240), changes: [{ sliceId: id, split }] };
  const retained = [...requires, ...accepted];
  const summary = `目标：评估拆出 ${target} 的 ${group.join('、')}；理由：${reason}；只读输入：${inputs.join('、')}；` +
    (retained.length ? `保留前置：${retained.join('、')}；` : '') + (resources.length ? `继承独占资源：${resources.join('、')}；` : '') +
    `准备验证：${command || '需补独立验证命令'}；${owner} 负责准备及合流，原片保留 ${mergeWriteScopes.join('、')}，` +
    `在 ${[...barriers, `accepted:${splitId}`].join('、')} 后执行 ${verifyCmd}${requirementIds.length ? `，保留验收要求 ${requirementIds.join('、')}` : ''}；` +
    `${!base ? '需补当前批准指纹；' : ''}仅供预演，修订获用户批准前不改图、不派工。`;
  return { id, phaseId, kind: 'slice_split', target, barriers, inputs: split.inputs, writeScopes: group, verifyCmd: command,
    mergeOwner: owner, mergeWriteScopes, mergeVerifyCmd: verifyCmd, resources: [...resources], requirementIds,
    reason, needs, revision, requiresApproval: true, summary };
}

// 一个原片只给一份建议。能明确移交写点时优先细拆，否则只保留有依据的阶段墙评估。
function suggestPhaseSplits(bp, graph, candidates, options) {
  if (!candidates.length) return [];
  const { checkWriteScopesConflict } = options;
  const remaining = graph.allSlices.filter(({ slice }) => !hasAcceptedSlice(bp, slice));
  const pendingShared = bp.phases.flatMap(phase => {
    const freeze = phase.stages?.freeze;
    return freeze && !['completed', 'skipped'].includes(freeze.status) ? freeze.sharedFiles || [] : [];
  });
  const attempted = new Set((bp.runtime?.attempts || []).map(a => a?.sliceId));
  const untouched = s => s.status === 'pending' && !s.transfer && !attempted.has(s.id) && !bp.runtime?.sliceEvidence?.[s.id];
  const suggestions = [];
  let edges;
  for (const { item, phase, barriers } of candidates) {
    const { id, phaseId, title, kind, owner, inputs, writeScopes, verifyCmd, producesContracts, slice } = item;
    if (!['implementation', 'verification'].includes(kind) || producesContracts.length || slice.dependenciesDeclared === false ||
        !owner || !verifyCmd || !inputs.length || !writeScopes.length) continue;
    if (barriers.some(token => {
      const upstream = graph.phasesById.get(parseRequirementToken(token).target)?.phase;
      return !upstream || upstream.id === phaseId || ['completed', 'skipped'].includes(upstream.status);
    })) continue;
    // 阶段墙提示仍可在占用解除后恢复；只有未施工且满足 revise 约束的切片才给具体拆分草案。
    const canSplit = kind === 'implementation' && writeScopes.length > 1 && untouched(slice) && !phase.checkpoint &&
      !bp.runtime?.phaseEvidence?.[phaseId] && (!barriers.length || phase.stages.build.waves.every(w => w.slices.every(untouched)));
    if (!canSplit && !barriers.length) continue;
    const dependencies = [...new Set([...(slice.requires || []), ...(phase.requires || [])])];
    const contracts = [];
    if ((slice.dependsOn || []).some(dep => dep === id || !graph.slicesById.has(dep)) || dependencies.some(token => {
      const parsed = parseRequirementToken(token);
      if (!parsed) return true;
      const { kind, target } = parsed;
      if (kind === 'accepted') return target === id || !graph.slicesById.has(target);
      if (kind === 'landed') return target === phaseId || !graph.phasesById.has(target);
      const producers = graph.contractProducers.get(target);
      if (producers?.length !== 1) return true;
      contracts.push({ target, files: producers[0].files });
      return false;
    })) continue;
    const requirements = (bp.requirements || []).filter(r => r?.phaseId === phaseId && r.sliceId === id);
    const boundary = canSplit && findSplitBoundary(item, requirements, contracts, checkWriteScopesConflict);
    if (!boundary && !barriers.length) continue;
    if (checkWriteScopesConflict(inputs, writeScopes).length ||
        checkWriteScopesConflict([...inputs, ...writeScopes], pendingShared).length ||
        (boundary && checkWriteScopesConflict(boundary.group, writeScopes.filter(s => !boundary.group.includes(s))).length)) continue;

    // 下游仍须等原片；不提前跨墙的细拆也保留全部上游，因此只有无序切片可能争用。
    const overlaps = remaining.some(({ slice: other }) => {
      if (other === slice || checkBatchDispatchConflicts([item, other], options).ok) return false;
      edges ??= buildUnifiedDependencyEdges(bp, graph);
      return !isReachable(edges, `slice:${other.id}`, `slice:${id}`) &&
        (barriers.length > 0 || !isReachable(edges, `slice:${id}`, `slice:${other.id}`));
    });
    if (overlaps) continue;

    const target = `${phaseId}/${id} ${title || id}`;
    if (boundary) {
      suggestions.push(draftSliceSplit(bp, graph, item, target, barriers, dependencies, requirements, boundary));
      continue;
    }
    const reason = '仅受阶段落地条件阻塞，已声明输入和写点与潜在并行工作无冲突';
    const summary = `目标：核查能否提前拆出 ${target} 的独立准备；理由：${reason}；独立输入：${inputs.join('、')}（只读）；` +
      `互斥写范围：${writeScopes.join('、')}；验证入口：${verifyCmd}；` +
      `合流：${owner} 负责在 ${barriers.join('、')} 后合流验收；需修订计划并获用户批准，批准前不改依赖、不派工。`;
    suggestions.push({ id, phaseId, kind: 'phase_wall', target, barriers, inputs: [...inputs], writeScopes: [...writeScopes], verifyCmd,
      mergeOwner: owner, reason, requiresApproval: true, summary });
  }
  return suggestions;
}

/**
 * 精确计算上游切片或契约变更后的受影响下游集合（仅传递依赖链，不影响无关切片）
 */
export function computeDownstreamInvalidation(bp, { changedSliceId = '', changedContractId = '' } = {}) {
  const graph = collectBlueprintGraph(bp);
  const affectedSlices = new Set();
  const affectedContracts = new Set();
  const affectedPhases = new Set();
  const queue = [];

  const enqueuedPhases = new Set();
  const markPhaseAffected = (pid) => {
    if (!pid) return;
    affectedPhases.add(pid);
    if (!enqueuedPhases.has(pid)) {
      enqueuedPhases.add(pid);
      queue.push({ type: 'phase', id: pid });
    }
  };

  if (changedContractId) {
    affectedContracts.add(changedContractId);
    queue.push({ type: 'contract', id: changedContractId });
  }
  if (changedSliceId && graph.slicesById.has(changedSliceId)) {
    queue.push({ type: 'slice', id: changedSliceId });
    const origin = graph.slicesById.get(changedSliceId);
    markPhaseAffected(origin.phaseId);
    // 只有显式声明契约变更才触发 contract 失效；普通实现改版仅失效依赖 accepted:<changedSliceId> 与 landed:<originPhase> 的下游
  }

  for (let i = 0; i < queue.length; i += 1) {
    const cur = queue[i];
    for (const { slice, phase, phaseId } of graph.allSlices) {
      if (affectedSlices.has(slice.id)) continue;
      const effectiveReqs = [
        ...(Array.isArray(slice.requires) ? slice.requires : []),
        ...(slice.kind !== 'freeze' && Array.isArray(phase?.requires) ? phase.requires : [])
      ];
      let hit = false;
      if (cur.type === 'slice') {
        if ((slice.dependsOn || []).includes(cur.id)) hit = true;
        if (effectiveReqs.includes(`accepted:${cur.id}`)) hit = true;
      } else if (cur.type === 'contract') {
        if (effectiveReqs.includes(`contract:${cur.id}`)) hit = true;
      } else if (cur.type === 'phase') {
        if (effectiveReqs.includes(`landed:${cur.id}`)) hit = true;
      }
      if (hit) {
        affectedSlices.add(slice.id);
        markPhaseAffected(phaseId);
        queue.push({ type: 'slice', id: slice.id });
      }
    }
  }

  const inProgressToReconcile = [];
  for (const sid of affectedSlices) {
    const meta = graph.slicesById.get(sid);
    if (meta?.slice?.status === 'in_progress') {
      inProgressToReconcile.push(sid);
    }
  }

  return {
    affectedSliceIds: [...affectedSlices],
    affectedContractIds: [...affectedContracts],
    affectedPhaseIds: [...affectedPhases],
    inProgressToReconcile
  };
}

function scopeCoversTarget(holderScope, targetScope) {
  const norm = (s) => {
    let p = String(s || '').trim().replace(/\\/g, '/');
    while (p.startsWith('./')) p = p.slice(2);
    while (p.includes('/./')) p = p.replace(/\/\.\//g, '/');
    return p.replace(/\/+$/, '').toLowerCase();
  };
  const holderRaw = String(holderScope || '').trim().replace(/\\/g, '/');
  const targetRaw = String(targetScope || '').trim().replace(/\\/g, '/');
  const h = norm(holderScope);
  const t = norm(targetScope);
  if (!h || !t) return false;
  if (h.split('/').includes('..') || t.split('/').includes('..')) return false;
  if (h === '.' || h === '*' || h === '**') return true;
  const hBase = h.endsWith('/**') ? h.slice(0, -3) : h;
  if (!hBase) return false;
  const lastSeg = hBase.split('/').pop() || '';
  const hasExt = /\.[a-z0-9_-]+$/i.test(lastSeg) && !lastSeg.startsWith('.');
  const holderIsDir = holderRaw.endsWith('/') || holderRaw.endsWith('/**') || !hasExt;
  if (h === t) {
    if (targetRaw.endsWith('/') && !holderIsDir) return false;
    return true;
  }
  if (!/[*?[\]{}]/.test(hBase) && (t === hBase || t.startsWith(hBase + '/')) && holderIsDir) {
    return true;
  }
  return false;
}

/**
 * 收集已合法启动/交回/验收且传递依赖 landed:<phaseId> 的跨阶段后继切片写范围，
 * 供已落地阶段校验跨阶段文件演进时使用。
 */
export function collectPostLandSuccessorScopes(bp, phaseId) {
  if (!bp || !phaseId) return [];
  const graph = collectBlueprintGraph(bp);
  if (!graph.phasesById.has(phaseId)) return [];
  const adj = buildUnifiedDependencyEdges(bp, graph);
  const attempts = Array.isArray(bp.runtime?.attempts) ? bp.runtime.attempts : [];
  const activeSliceIds = new Set(
    attempts
      .filter((a) => a && a.sliceId && ['implement', 'freeze', 'repair'].includes(a.mode) && a.status !== 'aborted')
      .map((a) => a.sliceId)
  );
  const scopes = [];
  for (const entry of graph.allSlices) {
    if (entry.phaseId === phaseId) continue;
    const authorized = activeSliceIds.has(entry.slice.id) || hasAcceptedSlice(bp, entry.slice);
    if (!authorized) continue;
    if (isReachable(adj, `slice:${entry.slice.id}`, `phase:${phaseId}`)) {
      scopes.push(...(entry.slice.writeScopes || []));
    }
  }
  return [...new Set(scopes)];
}

function hasPriorSliceWork(bp, sid) {
  const ev = bp.runtime?.sliceEvidence?.[sid];
  const reviewStatus = String(ev?.reviewStatus || '').trim().toLowerCase();
  const hasEv = Boolean(
    ev && (
      ev.outputDigest || ev.receiptRef ||
      (Array.isArray(ev.authors) && ev.authors.length > 0) ||
      (Array.isArray(ev.repairers) && ev.repairers.length > 0) ||
      (Array.isArray(ev.repairAuthorized) && ev.repairAuthorized.length > 0) ||
      Number(ev.reviewRound) > 0 ||
      Number(ev.repairs) > 0 ||
      (reviewStatus && reviewStatus !== 'pending')
    )
  );
  if (hasEv) return true;
  return (Array.isArray(bp.runtime?.attempts) ? bp.runtime.attempts : []).some(
    (a) => a && a.sliceId === sid && a.status !== 'aborted'
  );
}

/**
 * 应用精确失效到蓝图运行时状态（不自动回滚工作区文件；在途成员标为待对账，已验收切片回退待重审，
 * 已交回的 in_review 切片保持交回态并标记失效以便继续授修或重建快照，从未开工的 pending 切片不写空壳证据）
 */
export function applyDownstreamInvalidation(bp, { changedSliceId = '', changedContractId = '', reason = '', now = Date.now() } = {}) {
  const impact = computeDownstreamInvalidation(bp, { changedSliceId, changedContractId });
  if (!bp.runtime || typeof bp.runtime !== 'object') bp.runtime = {};
  if (!bp.runtime.contracts || typeof bp.runtime.contracts !== 'object') bp.runtime.contracts = {};
  if (!bp.runtime.sliceEvidence || typeof bp.runtime.sliceEvidence !== 'object') bp.runtime.sliceEvidence = {};
  if (!Array.isArray(bp.runtime.attempts)) bp.runtime.attempts = [];

  const invReason = String(reason || (changedContractId ? `契约 ${changedContractId} 已变更` : `上游切片 ${changedSliceId} 已修改`)).trim();
  const graph = collectBlueprintGraph(bp);

  for (const cid of impact.affectedContractIds) {
    const prev = bp.runtime.contracts[cid] || {};
    bp.runtime.contracts[cid] = {
      ...prev,
      status: 'invalidated',
      invalidated: true,
      invalidatedAt: now,
      invalidationReason: invReason
    };
  }

  for (const sid of impact.affectedSliceIds) {
    const meta = graph.slicesById.get(sid);
    if (!meta) continue;
    if (meta.slice.status === 'pending' && !hasPriorSliceWork(bp, sid)) continue;
    const prevEv = bp.runtime.sliceEvidence[sid] || {};
    bp.runtime.sliceEvidence[sid] = {
      ...prevEv,
      invalidated: true,
      invalidatedAt: now,
      invalidationReason: invReason
    };
    if (meta.slice.status === 'accepted') {
      meta.slice.status = 'pending';
    } else if (meta.slice.status === 'in_progress') {
      for (const att of bp.runtime.attempts) {
        if (att && att.sliceId === sid && ['reserved', 'confirmed'].includes(att.status)) {
          att.needsReconciliation = true;
          att.reconciliationReason = invReason;
        }
      }
    }
  }

  for (const pid of impact.affectedPhaseIds) {
    const meta = graph.phasesById.get(pid);
    if (!meta) continue;
    const phase = meta.phase;
    if (phase.stages?.review?.status === 'completed') {
      phase.stages.review.status = 'pending';
      phase.stages.review.cleanZero = false;
    }
    if (phase.stages?.verify?.status === 'completed') {
      phase.stages.verify.status = 'pending';
    }
    if (phase.stages?.land?.status === 'completed') {
      phase.stages.land.status = 'pending';
      if (phase.status === 'completed') phase.status = 'in_progress';
    }
    if (bp.runtime.phaseEvidence?.[pid]) {
      bp.runtime.phaseEvidence[pid] = {
        ...bp.runtime.phaseEvidence[pid],
        invalidated: true,
        invalidatedAt: now,
        invalidationReason: invReason
      };
    }
  }

  return impact;
}
