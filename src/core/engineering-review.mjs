// 增量只裁剪本片的读回范围。检查点、当前独立成员和机检仍须重新核实，阶段审查不走此路径。
// 多轮已验收后再次单步返修时，每个未变文件均直溯其原始完整读回验收证明，绝不串接未读证明。
import { createHash } from 'node:crypto';
import { collectBlueprintGraph, evaluateCondition } from './blueprint-graph.mjs';
import { detectCredentialLabel } from './privacy-redact.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hash = /^[a-f0-9]{64}$/;

export const DEFAULT_REVIEW_SHARD_MAX_TOKENS = 160000;
export const DEFAULT_REVIEW_SHARD_MAX_FILES = 18;

export function sliceNeedsFinal(phase, snapshot, checkpoint, slice = null, previous = null) {
  const files = snapshot.scopedFiles || [];
  if (slice?.requireFinalAudit === true) return true;
  if (phase?.stages?.review?.finalAuditScope === 'phase_only') {
    const prevRepairs = (
      previous &&
      Number.isSafeInteger(previous.checkpoint?.repairs) &&
      Number(previous.acceptedAt) > 0 &&
      Number(previous.checkpoint?.at) <= Number(previous.acceptedAt) &&
      Number(previous.acceptedAt) < Number(checkpoint?.at || 0)
    ) ? previous.checkpoint.repairs : -1;
    // 仅针对已验收基线的单步续修放行增量；连环未验收返修 ≥2 轮或轮次异常回退仍强制单切片终审
    if (prevRepairs >= 0 && Number.isSafeInteger(checkpoint?.repairs) && checkpoint.repairs < prevRepairs) {
      return true;
    }
    const unacceptedRepairs = prevRepairs >= 0 && Number.isSafeInteger(checkpoint?.repairs)
      ? checkpoint.repairs - prevRepairs
      : Number(checkpoint?.repairs || 0);
    return Boolean(unacceptedRepairs >= 2 || files.length > 35);
  }
  return Boolean(phase.stages.review.requireCleanFinalAudit || checkpoint.repairs >= 2 || files.length > 35 ||
    files.reduce((n, f) => n + (snapshot.lineCounts?.[f] ?? 501), 0) > 500);
}

function requirements(phase, slice) {
  return [...new Set([...(slice.dependsOn || []).map(id => `accepted:${id}`), ...(slice.requires || []),
    ...(slice.kind === 'freeze' ? [] : phase.requires || [])])];
}

// 构造当前候选快照的审查指纹。previous 仅在已验收且单步递增返修（phase_only）时用于判断是否豁免单切片终审。
export function reviewCandidate(bp, phase, slice, snapshot, checkpoint, previous = null) {
  const detail = snapshot.review;
  if (bp.version !== 3 || !bp.orchestration || !detail?.complete || snapshot.isFullFallback ||
      !snapshot.scopedFiles.length || sliceNeedsFinal(phase, snapshot, checkpoint, slice, previous) ||
      checkpoint.digest !== snapshot.scopedDigest || !bp.approvalHash) return null;
  const graph = collectBlueprintGraph(bp);
  const versions = [];
  const upstream = new Set();
  for (const req of requirements(phase, slice)) {
    const condition = evaluateCondition(bp, graph, req);
    if (!condition.satisfied) return null;
    const id = req.slice(req.indexOf(':') + 1);
    if (req.startsWith('contract:')) {
      const record = bp.runtime.contracts[id];
      // 未纳入本片实际读入集合的阶段契约没有可对照的文件版本。
      if (!slice.requires?.includes(req) || !record?.files?.length || record.invalidated || !hash.test(record.versionDigest)) return null;
      if (record.producerSliceId) upstream.add(record.producerSliceId);
      versions.push([req, record.producerSliceId, record.versionDigest, record.files]);
    } else if (req.startsWith('landed:')) {
      const ev = bp.runtime.phaseEvidence[id];
      for (const sid of graph.phasesById.get(id).sliceIds) upstream.add(sid);
      versions.push([req, ev.digest, ev.receiptRef]);
    } else {
      upstream.add(id);
      versions.push([req, condition.outputDigest, bp.runtime.sliceEvidence[id].receiptRef]);
    }
  }
  if ([...upstream].some(id => !graph.slicesById.has(id))) return null;
  const context = digest([detail.context, versions, bp.envCheck, phase.stages.freeze?.versionDigest,
    phase.stages.review.note, phase.stages.verify?.mode, phase.stages.verify?.visualCheck,
    ...(phase.stages.review.finalAuditScope && phase.stages.review.finalAuditScope !== 'slice_and_phase' ? [phase.stages.review.finalAuditScope] : []),
    ...(slice.requireFinalAudit ? ['slice_final'] : [])]);
  const files = Object.fromEntries(snapshot.scopedFiles.map(name => [digest(name), detail.versions[name]]));
  return { context, files, upstream };
}

function normalizeProofEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!raw.checkpoint || !hash.test(raw.checkpoint.digest) || !Number.isSafeInteger(raw.checkpoint.repairs)) return null;
  if (!(raw.checkpoint.at <= raw.acceptedAt)) return null;
  if (!Array.isArray(raw.reviewers) || !raw.reviewers.length || !Array.isArray(raw.authors) || !raw.authors.length) return null;
  if (!hash.test(raw.receiptRef)) return null;
  return {
    checkpoint: raw.checkpoint,
    acceptedAt: raw.acceptedAt,
    receiptRef: raw.receiptRef,
    authors: raw.authors,
    reviewers: raw.reviewers
  };
}

/**
 * 验收通过后构建可直溯的已验收审查基线：
 * - 若为完整覆盖验收（无 reviewPlan 或全部文件均由本轮完整读回），所有文件直接绑定本轮 proof；
 * - 若为增量验收（沿用 reviewPlan.reusable + 本轮完整读回 reviewPlan.required），未变文件直溯原 proof，
 *   变动文件绑定本轮 proof，绝不把仅读局部的新轮次伪装成未变文件的证明来源。
 */
export function buildAcceptedReviewRecord({
  checkpoint,
  acceptedAt,
  receiptRef,
  authors,
  reviewers,
  candidate,
  reviewPlan = null,
  scopedFiles = []
}) {
  if (!candidate || !checkpoint || !hash.test(checkpoint.digest) || !hash.test(receiptRef)) return null;
  const currentProof = {
    checkpoint,
    acceptedAt,
    receiptRef,
    authors: [...authors],
    reviewers: [...reviewers]
  };
  if (!reviewPlan || !reviewPlan.previous || !Array.isArray(reviewPlan.reusable) || !reviewPlan.reusable.length) {
    return {
      ...currentProof,
      context: candidate.context,
      files: candidate.files,
      proofs: [currentProof],
      fileProofIndex: Object.fromEntries(Object.keys(candidate.files).map(k => [k, 0]))
    };
  }
  const prev = reviewPlan.previous;
  const prevProofs = Array.isArray(prev.proofs) && prev.proofs.length
    ? prev.proofs.map(normalizeProofEntry)
    : [normalizeProofEntry(prev)];
  if (prevProofs.some(p => !p)) return null;
  const prevIndexMap = prev.fileProofIndex && typeof prev.fileProofIndex === 'object' ? prev.fileProofIndex : null;
  const reusableKeys = new Set(reviewPlan.reusable.map(name => digest(name)));
  const proofs = [];
  const proofIdxByRef = new Map();
  const addProof = (entry) => {
    const key = `${entry.checkpoint.digest}:${entry.receiptRef}`;
    if (proofIdxByRef.has(key)) return proofIdxByRef.get(key);
    const idx = proofs.length;
    proofs.push(entry);
    proofIdxByRef.set(key, idx);
    return idx;
  };
  const currentIdx = addProof(currentProof);
  const fileProofIndex = {};
  for (const name of scopedFiles) {
    const key = digest(name);
    if (!Object.hasOwn(candidate.files, key)) return null;
    if (reusableKeys.has(key)) {
      const oldIdx = prevIndexMap ? prevIndexMap[key] : 0;
      const origin = Number.isSafeInteger(oldIdx) ? prevProofs[oldIdx] : null;
      if (!origin) return null;
      fileProofIndex[key] = addProof(origin);
    } else {
      fileProofIndex[key] = currentIdx;
    }
  }
  return {
    ...currentProof,
    context: candidate.context,
    files: candidate.files,
    proofs,
    fileProofIndex
  };
}

export function compareReview(candidate, previous, checkpoint, snapshot, bp, slice) {
  if (!candidate || !previous || !checkpoint || !Number.isSafeInteger(checkpoint.repairs) ||
      !Number.isSafeInteger(previous.checkpoint?.repairs) ||
      checkpoint.repairs !== previous.checkpoint.repairs + 1 ||
      previous.checkpoint.digest === checkpoint.digest || !hash.test(previous.checkpoint.digest) ||
      !(previous.checkpoint.at <= previous.acceptedAt && previous.acceptedAt < checkpoint.at) ||
      previous.context !== candidate.context || !Array.isArray(previous.reviewers) || !previous.reviewers.length ||
      !Array.isArray(previous.authors) || !previous.authors.length ||
      previous.receiptRef !== digest([bp.id, slice.id, previous.checkpoint.digest, previous.authors, previous.reviewers, slice.verifyCmd]) ||
      !previous.files || Object.keys(previous.files).some(key => !Object.hasOwn(candidate.files, key))) return null;

  // 若携带多轮直溯 proofs 表，则校验每个证明条目的 receiptRef 与时间序均合法且未串接伪造
  const hasMultiProofs = Array.isArray(previous.proofs) && previous.proofs.length > 0 && previous.fileProofIndex;
  let proofs = null;
  if (hasMultiProofs) {
    proofs = previous.proofs.map(normalizeProofEntry);
    if (proofs.some(p => !p || p.acceptedAt >= checkpoint.at ||
        p.receiptRef !== digest([bp.id, slice.id, p.checkpoint.digest, p.authors, p.reviewers, slice.verifyCmd]))) {
      return null;
    }
  } else if (previous.checkpoint.repairs !== 0) {
    // 无逐文件直溯表的旧格式记录，仅接受 repairs === 0 的完整首轮基线
    return null;
  }

  const required = [], reusable = [], priorFiles = [];
  const reusableByProof = new Map(); // proofIdx -> string[]
  for (const name of snapshot.scopedFiles) {
    const key = digest(name);
    if (Object.hasOwn(previous.files, key)) priorFiles.push(name);
    if (!hash.test(candidate.files[key])) return null;
    if (previous.files[key] === candidate.files[key]) {
      reusable.push(name);
      if (hasMultiProofs) {
        const idx = previous.fileProofIndex[key];
        if (!Number.isSafeInteger(idx) || idx < 0 || idx >= proofs.length) return null;
        if (!reusableByProof.has(idx)) reusableByProof.set(idx, []);
        reusableByProof.get(idx).push(name);
      }
    } else {
      required.push(name);
    }
  }
  if (!required.length || !reusable.length) return null;
  const proofGroups = hasMultiProofs
    ? [...reusableByProof.entries()].map(([idx, files]) => ({ proof: proofs[idx], files }))
    : [{ proof: normalizeProofEntry(previous), files: priorFiles }];
  if (proofGroups.some(g => !g.proof)) return null;
  return { previous, priorFiles, required, reusable, proofGroups };
}

/**
 * 估算单文件全量读回消耗的上下文 Token（按字节优先保守估算，防审查员撞 512K 自动压缩）
 */
export function estimateFileReviewTokens(filePath, { fileBytes = {}, lineCounts = {} } = {}) {
  const bytes = Number(fileBytes?.[filePath]);
  if (Number.isFinite(bytes) && bytes > 0) {
    return Math.max(100, Math.ceil(bytes / 3.5));
  }
  const lines = Number(lineCounts?.[filePath]);
  if (Number.isFinite(lines) && lines > 0) {
    return Math.max(100, Math.ceil(lines * 14));
  }
  return 1600;
}

function shardGroupKey(filePath) {
  const parts = String(filePath || '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length <= 1) return 'root';
  if (parts.length === 2) return parts[0];
  return `${parts[0]}/${parts[1]}`;
}

/**
 * 大范围审查自动按估算 Token 与文件数分片（按目录聚簇、互斥装箱、并集 100% 覆盖），
 * 确保单个独立审查员保持在单窗口热缓存区（默认 <=160K tokens / <=18 文件），杜绝反复撞 512K 自动压缩。
 */
export function planReviewShards(
  files,
  {
    fileBytes = {},
    lineCounts = {},
    maxTokens = DEFAULT_REVIEW_SHARD_MAX_TOKENS,
    maxFiles = DEFAULT_REVIEW_SHARD_MAX_FILES
  } = {}
) {
  const list = Array.isArray(files) ? [...new Set(files.filter(Boolean))] : [];
  const safeMaxTok = Math.max(20000, Number(maxTokens) || DEFAULT_REVIEW_SHARD_MAX_TOKENS);
  const safeMaxFiles = Math.max(2, Math.floor(Number(maxFiles) || DEFAULT_REVIEW_SHARD_MAX_FILES));
  const items = list.map(file => ({
    file,
    group: shardGroupKey(file),
    estTokens: estimateFileReviewTokens(file, { fileBytes, lineCounts })
  }));
  const totalEstTokens = items.reduce((sum, x) => sum + x.estTokens, 0);
  if (!items.length || (totalEstTokens <= safeMaxTok && items.length <= safeMaxFiles)) {
    return {
      sharded: false,
      totalEstTokens,
      totalFiles: items.length,
      maxTokens: safeMaxTok,
      maxFiles: safeMaxFiles,
      shards: items.length ? [{
        id: 'shard-1',
        group: items.length === 1 ? items[0].group : 'all',
        files: items.map(x => x.file),
        fileCount: items.length,
        estTokens: totalEstTokens
      }] : []
    };
  }

  // 同目录聚簇后按组名确定性排序，组内按文件降序装箱以减少碎片
  const groups = new Map();
  for (const item of items) {
    if (!groups.has(item.group)) groups.set(item.group, []);
    groups.get(item.group).push(item);
  }
  const ordered = [...groups.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .flatMap(([, arr]) => arr.sort((a, b) => b.estTokens - a.estTokens || a.file.localeCompare(b.file)));

  const shards = [];
  for (const item of ordered) {
    // 优先放入同目录且容量足够的现有分片，否则找任意容量足够的分片，最后新建分片
    let target = shards.find(s => s.groups.has(item.group) && s.files.length < safeMaxFiles && s.estTokens + item.estTokens <= safeMaxTok)
      || shards.find(s => s.files.length < safeMaxFiles && s.estTokens + item.estTokens <= safeMaxTok);
    if (!target) {
      target = { id: `shard-${shards.length + 1}`, groups: new Set(), files: [], estTokens: 0 };
      shards.push(target);
    }
    target.groups.add(item.group);
    target.files.push(item.file);
    target.estTokens += item.estTokens;
  }

  return {
    sharded: shards.length > 1,
    totalEstTokens,
    totalFiles: items.length,
    maxTokens: safeMaxTok,
    maxFiles: safeMaxFiles,
    shards: shards.map((s, idx) => ({
      id: `shard-${idx + 1}`,
      group: [...s.groups].slice(0, 2).join(' - '),
      files: s.files.sort(),
      fileCount: s.files.length,
      estTokens: s.estTokens
    }))
  };
}

// 文件名和标识也可能夹带指令、路径或凭据。提示只允许普通相对片段，不插入命令、报文和异常原文。
export function displayName(value) {
  if (typeof value !== 'string' || value.length > 160 || !/^[\p{L}\p{N}._ /-]+$/u.test(value) ||
      value.split('/').some(p => !p || p === '.' || p === '..') || detectCredentialLabel(value)) return '〔已隐藏〕';
  return value;
}

const preview = list => list.slice(0, 5).join('、') + (list.length > 5 ? `等 ${list.length} 项` : '');

export const REVIEW_GUIDANCE = '逐个 read_file 读完整文件；删除项在工程根目录逐个执行 git diff --no-ext-diff --no-textconv --no-renames HEAD -- 相对路径，须有完整补丁。若输出截断，签发前用 read_file 读全本步骤的 output.txt；遇 Partial read，按相同行区间和返回的 ByteOffset 续读至末尾。只读审查不编译、不运行脚本或测试，机检另由主规划执行。';

export function describeReview(phase, slice, snapshot, checkpoint, plan, acceptedBaseline = null) {
  const final = checkpoint && sliceNeedsFinal(phase, snapshot, checkpoint, slice, acceptedBaseline || plan?.previous || null);
  const stale = !snapshot.ok || !checkpoint || checkpoint.digest !== snapshot.scopedDigest;
  const strategy = phase?.stages?.review?.strategy || 'single';
  const dependencies = [...(snapshot.review?.dependencies || []).map(displayName),
    ...requirements(phase, slice).map(req => {
      const [kind, id] = req.split(':');
      return ['contract', 'landed', 'accepted'].includes(kind) ? `${kind}:${displayName(id)}` : '〔已隐藏〕';
    })];
  const rawRequired = plan?.required || snapshot.scopedFiles || [];
  const rawSharding = planReviewShards(rawRequired, {
    fileBytes: snapshot?.fileBytes,
    lineCounts: snapshot?.lineCounts
  });
  const sanitizedShards = rawSharding.shards.map(s => ({
    id: s.id,
    group: displayName(s.group),
    files: s.files.map(displayName),
    fileCount: s.fileCount,
    estTokens: s.estTokens
  }));
  const item = {
    phaseId: displayName(phase.id), sliceId: displayName(slice.id), mode: plan ? 'incremental' : 'full',
    ...(strategy === 'orthogonal' ? { strategy } : {}),
    requireFinal: Boolean(final), ...(stale ? {} : { digest: checkpoint.digest }),
    deleted: (snapshot.deletedFiles || []).filter(f => snapshot.scopedFiles?.includes(f)).map(displayName),
    required: rawRequired.map(displayName), dependencies,
    reusable: (plan?.reusable || []).map(displayName),
    ...(rawSharding.sharded ? {
      sharded: true,
      totalEstTokens: rawSharding.totalEstTokens,
      shards: sanitizedShards
    } : {}),
    ...(plan ? { evidence: plan.previous.receiptRef } : {})
  };
  const action = stale ? '重新交回并完整审查' : final ? '完整初审及全新独立终审' : plan ? '增量独立复核' : '完整独立审查';
  const orthogonalHint = !stale && strategy === 'orthogonal' ? '（建议并行派 2–3 名正交视角审查员首轮扫清）' : '';
  const shardHint = !stale && rawSharding.sharded
    ? `；建议拆为 ${sanitizedShards.length} 个分片并行派审（约 ${Math.round(rawSharding.totalEstTokens / 1000)}K tokens，每片 ≤${Math.round(rawSharding.maxTokens / 1000)}K 防爆压缩，并集覆盖 100% 即可签发）`
    : '';
  const line = `- ${item.sliceId} ${action}${orthogonalHint}：${preview(item.required) || '待核实范围'}` +
    (dependencies.length ? `；核对依赖 ${preview(dependencies)}` : '') +
    (plan ? `；可复用已审 ${preview(item.reusable)}（${item.evidence.slice(0, 12)}）；新成员读回，主规划重跑机检` : '') +
    shardHint +
    (item.deleted.length ? `；删除 ${item.deleted.length} 项须读完整差异` : '') +
    (stale ? '' : `；派审前 check-acceptance --slice ${item.sliceId} 查必读清单及机检`);
  return { item, line };
}
