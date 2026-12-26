// 增量只裁剪本片的读回范围。检查点、当前独立成员和机检仍须重新核实，阶段审查不走此路径。
// 多轮已验收后再次单步返修时，每个未变文件均直溯其原始完整读回验收证明，绝不串接未读证明。
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { collectBlueprintGraph, evaluateCondition, getBlueprintReviewScope } from './blueprint-graph.mjs';
import { detectCredentialLabel } from './privacy-redact.mjs';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hash = /^[a-f0-9]{64}$/;

export const DEFAULT_REVIEW_SHARD_MAX_TOKENS = 160000;
export const DEFAULT_REVIEW_SHARD_MAX_FILES = 18;

export function sliceNeedsFinal(phase, snapshot, checkpoint, slice = null, _previous = null, reviewScope = '') {
  const files = snapshot.scopedFiles || [];
  if (slice?.requireFinalAudit === true) return true;
  if (phase?.stages?.review?.finalAuditScope === 'phase_only' || reviewScope === 'final_only') {
    // phase_only 与 final_only 将干净 L1 终审统一收敛在合流点执行一次；
    // 切片级仅对显式声明 requireFinalAudit: true 触发切片终审，不再因返修轮次或文件数叠加三重全审。
    return false;
  }
  return Boolean(phase.stages.review.requireCleanFinalAudit || checkpoint.repairs >= 2 || files.length > 35 ||
    files.reduce((n, f) => n + (snapshot.lineCounts?.[f] ?? 501), 0) > 500);
}

function requirements(phase, slice) {
  return [...new Set([...(slice.dependsOn || []).map(id => `accepted:${id}`), ...(slice.requires || []),
    ...(slice.kind === 'freeze' ? [] : phase.requires || [])])];
}

// 统一计算审查上下文指纹与上游依赖集合（已验收基线与未验收分片账本共享同一真相源）。
export function computeReviewContext(bp, phase, slice, snapshot) {
  const detail = snapshot?.review;
  if (bp?.version !== 3 || !bp.orchestration || !detail?.complete || snapshot?.isFullFallback ||
      !snapshot?.scopedFiles?.length || !bp.approvalHash) return null;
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
  // 仅绑定不可变的审查契约与不变量（绝不绑定动态进度摘要 phase.stages.review.note，防止进入阶段终审更新 summary 时作废全部已验收切片复用凭据）
  const context = digest([detail.context, versions, bp.envCheck, phase.stages.freeze?.versionDigest,
    Array.isArray(phase.stages.review.invariants) ? phase.stages.review.invariants : [],
    phase.stages.verify?.mode, phase.stages.verify?.visualCheck,
    ...(phase.stages.review.finalAuditScope && phase.stages.review.finalAuditScope !== 'slice_and_phase' ? [phase.stages.review.finalAuditScope] : []),
    ...(slice.requireFinalAudit ? ['slice_final'] : [])]);
  const files = Object.fromEntries(snapshot.scopedFiles.map(name => [digest(name), detail.versions[name]]));
  return { context, files, upstream };
}

// 构造当前候选快照的审查指纹。previous 仅在已验收且单步递增返修时用于判断是否豁免单切片终审。
export function reviewCandidate(bp, phase, slice, snapshot, checkpoint, previous = null) {
  if (!checkpoint || checkpoint.digest !== snapshot?.scopedDigest ||
      sliceNeedsFinal(phase, snapshot, checkpoint, slice, previous, getBlueprintReviewScope(bp))) return null;
  return computeReviewContext(bp, phase, slice, snapshot);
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

export function compareReview(candidate, previous, checkpoint, snapshot, bp, slice, { workspaceRoot = '', depGraph = null } = {}) {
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

  let required = [], reusable = [];
  const priorFiles = [];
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

  // 可选 CodeGraph 符号级依赖注入：补齐已验收基线复核中的跨文件反向依赖漏报（不传 depGraph 时保持原行为 100% 一致）
  let couplingDiag = null;
  if (depGraph && typeof depGraph === 'object') {
    const candidateUnits = reusable.map(name => ({ id: name, files: [name] }));
    const analysis = analyzeShardCoupling(candidateUnits, required, {
      workspaceRoot,
      depGraph,
      onlyRegexHighFanout: true
    });
    if (analysis.coupledIds.size > 0) {
      const moved = new Set(analysis.coupledIds);
      required = [...required, ...reusable.filter(name => moved.has(name))];
      reusable = reusable.filter(name => !moved.has(name));
      if (hasMultiProofs) {
        for (const [idx, files] of reusableByProof.entries()) {
          const kept = files.filter(f => !moved.has(f));
          if (kept.length) reusableByProof.set(idx, kept);
          else reusableByProof.delete(idx);
        }
      }
      if (!reusable.length) return null;
    }
    couplingDiag = {
      couplingSource: analysis.couplingSource,
      codegraphImpactedFiles: analysis.codegraphImpactedFiles,
      coupledByCodegraph: [...analysis.coupledIds].filter(id => analysis.coupledReasons[id]?.includes('codegraph')),
      coupledReasons: analysis.coupledReasons
    };
  }

  const proofGroups = hasMultiProofs
    ? [...reusableByProof.entries()].map(([idx, files]) => ({ proof: proofs[idx], files }))
    : [{ proof: normalizeProofEntry(previous), files: priorFiles }];
  if (proofGroups.some(g => !g.proof)) return null;
  return {
    previous,
    priorFiles,
    required,
    reusable,
    proofGroups,
    ...(couplingDiag || {})
  };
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

const MANIFEST_HIGH_FANOUT_RE = /(?:^|\/)(?:package(?:-lock)?\.json|(?:pnpm-lock|pnpm-workspace)\.yaml|yarn\.lock|bun\.lockb?|tsconfig[^/]*\.json|jsconfig[^/]*\.json|[^/]+\.config\.[^/]+|[^/]+\.(?:csproj|fsproj|vbproj|slnx?|props|targets)|Cargo\.(?:toml|lock)|go\.(?:mod|sum)|pyproject\.toml|poetry\.lock|uv\.lock|requirements[^/]*\.txt|pom\.xml|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|global\.json|nuget\.config|Dockerfile|Makefile|CMakeLists\.txt)$/i;
const SHARED_HIGH_FANOUT_RE = /(?:^|\/)(?:I[A-Z][A-Za-z0-9_]*\.cs|[^/]*(?:AuthContext|Context|Contracts?|Interfaces?|Helpers?|SqlHelper|Constants?|Options?|Models?|Entities|Dtos?|Extensions?|Registration|Shared|Common)\.cs|(?:index|types?|contracts?|constants?|schema|context|store|helpers?|utils?|shared|common)\.(?:[cm]?[jt]sx?|d\.ts)|(?:__init__|types|models|schemas|constants|context|helpers|utils|mod|lib)\.(?:py|go|rs))$/i;

/**
 * 判定路径是否属于清单/配置/锁/全局构建文件（此类文件始终保守走全量联动，严禁经 CodeGraph 豁免）。
 */
export function isManifestOrGlobalConfigFile(filePath) {
  const norm = String(filePath || '').trim().replace(/\\/g, '/');
  if (!norm) return false;
  return MANIFEST_HIGH_FANOUT_RE.test(norm);
}

/**
 * 判定切片内部某文件是否属于高扇出共享枢纽（接口、上下文、公共 helper、契约 DTO 或工程清单）。
 * 该类文件在返修中被改动时，必须联动失效引用它的未改动分片，防跨分片契约/调用面暗病漏检。
 */
export function isHighFanoutSharedFile(filePath) {
  const norm = String(filePath || '').trim().replace(/\\/g, '/');
  if (!norm) return false;
  return MANIFEST_HIGH_FANOUT_RE.test(norm) || SHARED_HIGH_FANOUT_RE.test(norm);
}

const BARREL_STEM_RE = /^(?:index|__init__|mod|lib)$/i;

function normalizeGraphRelPath(rawPath) {
  let p = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!p) return '';
  while (p.startsWith('./')) p = p.slice(2);
  while (p.includes('/./')) p = p.replace(/\/\.\//g, '/');
  p = p.replace(/\/+$/, '');
  return p === '.' ? '' : p;
}

function graphPathKey(rawPath) {
  return normalizeGraphRelPath(rawPath).toLowerCase();
}

/**
 * 纯内存规范化外部注入的 CodeGraph 依赖图（严格零 SQLite、零外部查询模块导入、全链路 Fail-Open）。
 */
function normalizeInjectedDepGraph(depGraph) {
  try {
    if (!depGraph || typeof depGraph !== 'object' || Array.isArray(depGraph) || depGraph.available !== true) {
      return { usable: false };
    }
    if (!depGraph.reverseDepsByFile || typeof depGraph.reverseDepsByFile !== 'object' || Array.isArray(depGraph.reverseDepsByFile)) {
      return { usable: false };
    }
    const reverseDepsByKey = new Map();
    for (const [rawTarget, rawDeps] of Object.entries(depGraph.reverseDepsByFile)) {
      const targetKey = graphPathKey(rawTarget);
      if (!targetKey) continue;
      if (!reverseDepsByKey.has(targetKey)) reverseDepsByKey.set(targetKey, new Set());
      const depSet = reverseDepsByKey.get(targetKey);
      if (Array.isArray(rawDeps)) {
        for (const dep of rawDeps) {
          const dk = graphPathKey(dep);
          if (dk && dk !== targetKey) depSet.add(dk);
        }
      }
    }
    const toKeySet = (arr) => {
      const set = new Set();
      if (Array.isArray(arr)) {
        for (const item of arr) {
          const k = graphPathKey(item);
          if (k) set.add(k);
        }
      }
      return set;
    };
    const freshKeys = toKeySet(depGraph.freshFiles);
    const staleKeys = toKeySet(depGraph.staleFiles);
    const indexedKeys = toKeySet(depGraph.indexedFiles);
    const truncated = depGraph.truncated === true;

    const hasReverseDepEntry = (key) => reverseDepsByKey.has(key);
    const isFileFresh = (key) => Boolean(
      key &&
      freshKeys.has(key) &&
      !staleKeys.has(key) &&
      (indexedKeys.size === 0 || indexedKeys.has(key))
    );
    const getReverseDeps = (key, maxHops = 2) => {
      const result = new Set();
      if (!key || !reverseDepsByKey.has(key)) return result;
      let frontier = [key];
      const visited = new Set([key]);
      const hops = Math.max(1, Math.min(3, Math.floor(Number(maxHops) || 2)));
      for (let hop = 0; hop < hops && frontier.length > 0; hop += 1) {
        const nextFrontier = [];
        for (const node of frontier) {
          const deps = reverseDepsByKey.get(node);
          if (!deps) continue;
          for (const depKey of deps) {
            if (visited.has(depKey)) continue;
            visited.add(depKey);
            result.add(depKey);
            nextFrontier.push(depKey);
          }
        }
        frontier = nextFrontier;
      }
      return result;
    };

    return {
      usable: true,
      truncated,
      freshKeys,
      staleKeys,
      indexedKeys,
      hasReverseDepEntry,
      isFileFresh,
      getReverseDeps
    };
  } catch {
    return { usable: false };
  }
}

function rawFileStem(filePath) {
  const norm = String(filePath || '').trim().replace(/\\/g, '/');
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  return base.replace(/(?:\.d)?\.[A-Za-z0-9]+$/, '').split('.')[0];
}

function fileStemForCoupling(filePath) {
  const stem = rawFileStem(filePath);
  if (!stem || BARREL_STEM_RE.test(stem)) return '';
  return stem.length >= 4 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(stem) ? stem : '';
}

function parentDirToken(filePath) {
  const norm = String(filePath || '').trim().replace(/\\/g, '/');
  const parts = norm.split('/').filter(Boolean);
  if (parts.length < 2) return '';
  const dirName = parts[parts.length - 2];
  return dirName.length >= 3 && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(dirName) ? dirName : '';
}

function dirSubtreePrefix(filePath) {
  const norm = String(filePath || '').trim().replace(/\\/g, '/');
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(0, idx + 1) : '';
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readShardFileCached(root, rel, fileContentCache) {
  const key = graphPathKey(rel);
  if (fileContentCache.has(key)) return fileContentCache.get(key);
  const abs = join(root, rel);
  let res;
  try {
    if (!existsSync(abs)) {
      res = { ok: false, content: '' };
    } else {
      const st = statSync(abs);
      if (st.size > 4 * 1024 * 1024) {
        res = { ok: false, content: '' };
      } else {
        res = { ok: true, content: readFileSync(abs, 'utf8') };
      }
    }
  } catch {
    res = { ok: false, content: '' };
  }
  fileContentCache.set(key, res);
  return res;
}

function isShardCoupledByRegexFallback(shard, fileRel, { root = '', fileContentCache }) {
  if (isManifestOrGlobalConfigFile(fileRel)) return true;
  const stem = fileStemForCoupling(fileRel);
  const scanTokens = [];
  const fallbackGroup = shardGroupKey(fileRel);

  if (!stem) {
    const prefix = dirSubtreePrefix(fileRel).toLowerCase();
    const hitSubtree = shard.files.some(f => {
      const nf = normalizeGraphRelPath(f).toLowerCase();
      return prefix ? nf.startsWith(prefix) : !nf.includes('/');
    });
    if (hitSubtree) return true;
    const pTok = parentDirToken(fileRel);
    if (pTok) scanTokens.push(pTok);
  } else {
    scanTokens.push(stem);
  }

  if (!root) {
    return shard.files.some(f => shardGroupKey(f) === fallbackGroup);
  }
  if (!scanTokens.length) return false;

  const stemRegex = new RegExp(`\\b(?:${scanTokens.map(escapeRegExp).join('|')})\\b`);
  for (const rel of shard.files) {
    const fileRes = readShardFileCached(root, rel, fileContentCache);
    if (!fileRes.ok || stemRegex.test(fileRes.content)) {
      return true;
    }
  }
  return false;
}

/**
 * 分片耦合分析（支持纯数据依赖注入 CodeGraph 反向依赖图，契约 evidence-signals-v1）：
 * - 规则 1（补齐漏报）：depGraph.available === true 时，任意变动文件的反向依赖命中目标分片即强制标为耦合；
 * - 规则 2（消除误报）：高扇出正则命中文件仅在 depGraph 可用、未截断、非清单/配置/锁、改动与目标分片全量 fresh 且零反向依赖时豁免误废；
 * - 规则 3（安全回退）：无 depGraph、不可用、truncated、存在 stale/未索引文件或清单改动一律 100% 回退原正则/目录子树策略。
 */
export function analyzeShardCoupling(
  candidateShards,
  changedFiles,
  { workspaceRoot = '', depGraph = null, onlyRegexHighFanout = false } = {}
) {
  const coupledIds = new Set();
  const coupledReasonsMap = new Map();
  const codegraphImpactedSet = new Set();
  const codegraphTriggerSet = new Set();
  const codegraphExemptedSet = new Set();
  const fallbackSet = new Set();

  const addReason = (shardId, reason) => {
    if (!coupledReasonsMap.has(shardId)) coupledReasonsMap.set(shardId, new Set());
    coupledReasonsMap.get(shardId).add(reason);
  };

  if (!Array.isArray(candidateShards) || !candidateShards.length || !Array.isArray(changedFiles) || !changedFiles.length) {
    return {
      coupledIds,
      couplingSource: 'regex_fallback',
      coupledReasons: {},
      codegraphImpactedFiles: [],
      codegraphChangedTriggers: [],
      codegraphExemptedFiles: [],
      fallbackFiles: []
    };
  }

  const normalizedChanged = [...new Set(changedFiles.map(normalizeGraphRelPath).filter(Boolean))];
  if (!normalizedChanged.length) {
    return {
      coupledIds,
      couplingSource: 'regex_fallback',
      coupledReasons: {},
      codegraphImpactedFiles: [],
      codegraphChangedTriggers: [],
      codegraphExemptedFiles: [],
      fallbackFiles: []
    };
  }

  const graph = normalizeInjectedDepGraph(depGraph);
  const root = workspaceRoot ? resolve(workspaceRoot) : '';
  const fileContentCache = new Map();

  for (const f of normalizedChanged) {
    const fk = graphPathKey(f);
    const revDeps = graph.usable ? graph.getReverseDeps(fk, 2) : null;

    // 规则 1：CodeGraph 反向依赖补齐漏报（即使文件名普通或处于高扇出正则之外，只要有真实反向依赖即联动失效）
    if (graph.usable && revDeps && revDeps.size > 0) {
      for (const shard of candidateShards) {
        const hitFiles = [];
        for (const sf of (Array.isArray(shard.files) ? shard.files : [])) {
          const sfNorm = normalizeGraphRelPath(sf);
          if (sfNorm && revDeps.has(graphPathKey(sfNorm))) {
            hitFiles.push(sfNorm);
          }
        }
        if (hitFiles.length > 0) {
          coupledIds.add(shard.id);
          addReason(shard.id, 'codegraph');
          codegraphTriggerSet.add(f);
          for (const hf of hitFiles) codegraphImpactedSet.add(hf);
        }
      }
    }

    // 清单/配置/锁/全局构建文件始终保守全量联动，绝不经 CodeGraph 豁免
    if (isManifestOrGlobalConfigFile(f)) {
      fallbackSet.add(f);
      for (const shard of candidateShards) {
        coupledIds.add(shard.id);
        addReason(shard.id, 'manifest');
      }
      continue;
    }

    // 若仅对高扇出正则候选执行正则/子树判定，则普通文件在完成规则 1 后直接结束
    const isRegexCandidate = onlyRegexHighFanout ? isHighFanoutSharedFile(f) : true;
    if (!isRegexCandidate) continue;

    // 规则 2 & 规则 3：对高扇出正则命中文件逐分片判断是否满足全部 4 条 CodeGraph 精准豁免条件
    const fileCanExempt = Boolean(
      graph.usable &&
      !graph.truncated &&
      graph.hasReverseDepEntry(fk) &&
      graph.isFileFresh(fk)
    );

    for (const shard of candidateShards) {
      const shardFiles = Array.isArray(shard.files) ? shard.files : [];
      const alreadyCodegraphHit = coupledReasonsMap.get(shard.id)?.has('codegraph');
      if (alreadyCodegraphHit) continue;

      const shardAllFresh = fileCanExempt &&
        shardFiles.length > 0 &&
        shardFiles.every(sf => graph.isFileFresh(graphPathKey(sf)));
      const zeroReverseOverlap = shardAllFresh &&
        (!revDeps || !shardFiles.some(sf => revDeps.has(graphPathKey(sf))));

      if (shardAllFresh && zeroReverseOverlap) {
        codegraphExemptedSet.add(f);
        continue;
      }

      // 任一安全条件不满足：100% 自动回退原正则/目录子树/文本扫描逻辑
      fallbackSet.add(f);
      if (isShardCoupledByRegexFallback(shard, f, { root, fileContentCache })) {
        coupledIds.add(shard.id);
        addReason(shard.id, 'regex_fallback');
      }
    }
  }

  const codegraphImpactedFiles = [...codegraphImpactedSet].sort();
  const codegraphChangedTriggers = [...codegraphTriggerSet].sort();
  const codegraphExemptedFiles = [...codegraphExemptedSet].sort();
  const fallbackFiles = [...fallbackSet].sort();
  const coupledReasons = Object.fromEntries(
    [...coupledReasonsMap.entries()].map(([id, set]) => [id, [...set]])
  );
  const couplingSource = (
    graph.usable &&
    !graph.truncated &&
    fallbackFiles.length === 0 &&
    (codegraphImpactedFiles.length > 0 || codegraphExemptedFiles.length > 0)
  ) ? 'codegraph' : 'regex_fallback';

  return {
    coupledIds,
    couplingSource,
    coupledReasons,
    codegraphImpactedFiles,
    codegraphChangedTriggers,
    codegraphExemptedFiles,
    fallbackFiles
  };
}

/**
 * 检查未改动分片是否引用了本轮改动的高扇出共享文件（兼容既有 Set 返回值，支持可选 depGraph 依赖注入）。
 */
export function findCoupledShards(candidateShards, highFanoutFiles, { workspaceRoot = '', depGraph = null } = {}) {
  return analyzeShardCoupling(candidateShards, highFanoutFiles, {
    workspaceRoot,
    depGraph,
    onlyRegexHighFanout: false
  }).coupledIds;
}

/**
 * 未验收态分片级审查账本复用规划（选项 A：按分片级复用 + 高扇出文件联动 + 可选 CodeGraph 符号依赖注入）：
 * - 上轮已有足够独立审查员（单审 ≥1、双审/正交 ≥2；L1 必含核心模型）完整读回并 PASS 0/0/0 的文件，
 *   若本轮未改动、所在分片 0 文件改动且未受高扇出共享文件变动（含回滚）或 CodeGraph 反向依赖波及，则整片自动复用；
 * - 上下文/契约/输入/锁文件任意变动时全量失效，绝不错误复用。
 */
export function buildInReviewLedgerPlan({
  bp,
  phase,
  slice,
  snapshot,
  checkpoint,
  ledger = [],
  disallowedIds = new Set(),
  requireCoreCoverage = false,
  requiredCount = 1,
  workspaceRoot = '',
  depGraph = null
} = {}) {
  if (!checkpoint || checkpoint.digest !== snapshot?.scopedDigest || !Array.isArray(ledger) || !ledger.length) return null;
  const ctx = computeReviewContext(bp, phase, slice, snapshot);
  if (!ctx) return null;
  const needCount = Math.max(1, Math.floor(Number(requiredCount) || 1));
  const blocked = disallowedIds instanceof Set ? disallowedIds : new Set(disallowedIds || []);
  const fullSharding = planReviewShards(snapshot.scopedFiles, {
    fileBytes: snapshot.fileBytes,
    lineCounts: snapshot.lineCounts
  });
  // 多分片大切片（>18 文件或 >160K tokens）与 fullInitialVerified 保持一致的并集覆盖模型：
  // 每个未改分片由 1 名独立审查员（L1 必为核心模型）完整读回即可复用，验收端仍强校验复用+新增独立审查员总数 >= needCount。
  // 小切片（单片）维持原有每文件 >= needCount 严格双审复用语义。
  const shardedUnion = fullSharding.shards.length > 1;
  const perFileNeedCount = shardedUnion ? 1 : needCount;

  // 从最新到最旧挑选匹配当前上下文且身份独立的账本记录（双审/正交 L1 允许 1 核心 + 1 轻量，核心覆盖在逐文件层强校验）
  const eligibleEntries = ledger
    .filter(e =>
      e && typeof e === 'object' &&
      e.context === ctx.context &&
      hash.test(e.digest || '') &&
      typeof e.reviewerId === 'string' && hash.test(e.reviewerId) &&
      !blocked.has(e.reviewerId) &&
      Number.isFinite(e.checkpointAt) && Number.isFinite(e.reportAt) &&
      e.reportAt < checkpoint.at &&
      (perFileNeedCount > 1 || !requireCoreCoverage || e.isCoreReviewer === true) &&
      e.files && typeof e.files === 'object'
    )
    .sort((a, b) => (b.reportAt || 0) - (a.reportAt || 0));
  if (!eligibleEntries.length) return null;

  const hasUsableDepGraph = Boolean(depGraph && typeof depGraph === 'object' && depGraph.available === true);

  // 逐账本条目核查高扇出共享文件及（启用 CodeGraph 时）条目内已审普通文件相对该条目审查时的快照版本是否变化（防 v1 -> v2 -> v1 回滚漏联动）
  const currentHighFanoutFiles = snapshot.scopedFiles.filter(isHighFanoutSharedFile);
  const currentHfVersions = new Map(currentHighFanoutFiles.map(f => [f, ctx.files[digest(f)]]));
  const entryCoupledFiles = new Map();
  const entryCodegraphCoupledFiles = new Set();
  const detectedHighFanoutChanges = new Set();
  const allCodegraphImpactedFiles = new Set();
  let anyFallbackOccurred = false;
  let anyCodegraphDecision = false;

  for (const entry of eligibleEntries) {
    const prevHfSnap = entry.highFanoutSnapshot && typeof entry.highFanoutSnapshot === 'object' && !Array.isArray(entry.highFanoutSnapshot)
      ? entry.highFanoutSnapshot
      : null;
    const changedForEntry = [];
    if (!prevHfSnap) {
      // 缺少历史高扇出快照时保守将当前全部高扇出文件视为相对变化
      if (currentHighFanoutFiles.length) changedForEntry.push(...currentHighFanoutFiles);
    } else {
      for (const [hf, curVer] of currentHfVersions) {
        if (prevHfSnap[hf] !== curVer) changedForEntry.push(hf);
      }
      for (const prevHf of Object.keys(prevHfSnap)) {
        if (!currentHfVersions.has(prevHf)) changedForEntry.push(prevHf);
      }
    }
    for (const f of changedForEntry) detectedHighFanoutChanges.add(f);

    if (hasUsableDepGraph) {
      for (const sf of snapshot.scopedFiles) {
        const key = digest(sf);
        if (Object.hasOwn(entry.files, key) && entry.files[key] !== ctx.files[key] && !changedForEntry.includes(sf)) {
          changedForEntry.push(sf);
        }
      }
    }

    if (changedForEntry.length) {
      const entryFileCandidates = snapshot.scopedFiles
        .filter(f => entry.files[digest(f)] === ctx.files[digest(f)] && !changedForEntry.includes(f))
        .map(f => ({ id: f, files: [f] }));
      const entryAnalysis = analyzeShardCoupling(entryFileCandidates, changedForEntry, {
        workspaceRoot,
        depGraph,
        onlyRegexHighFanout: true
      });
      entryCoupledFiles.set(entry, entryAnalysis.coupledIds);
      for (const impacted of entryAnalysis.codegraphImpactedFiles) allCodegraphImpactedFiles.add(impacted);
      for (const [cid, reasons] of Object.entries(entryAnalysis.coupledReasons)) {
        if (reasons.includes('codegraph')) entryCodegraphCoupledFiles.add(cid);
      }
      if (entryAnalysis.fallbackFiles.length > 0) anyFallbackOccurred = true;
      if (entryAnalysis.couplingSource === 'codegraph') anyCodegraphDecision = true;
    }
  }

  // 逐文件汇总经独立审查员 PASS 的有效记录（同一审查员取最新一条；且排除相对该条目受高扇出/CodeGraph 联动失效的文件）
  const passesByFile = new Map();
  const coupledFilesByEntry = new Set();
  for (const name of snapshot.scopedFiles) {
    const key = digest(name);
    const curVer = ctx.files[key];
    if (!hash.test(curVer || '')) return null;
    const byReviewer = new Map();
    for (const entry of eligibleEntries) {
      if (entry.files[key] !== curVer) continue;
      if (entryCoupledFiles.get(entry)?.has(name)) {
        coupledFilesByEntry.add(name);
        continue;
      }
      if (!byReviewer.has(entry.reviewerId)) {
        byReviewer.set(entry.reviewerId, entry);
      }
    }
    const entries = [...byReviewer.values()];
    const hasCore = !requireCoreCoverage || entries.some(e => e.isCoreReviewer === true);
    if (entries.length >= perFileNeedCount && hasCore) {
      // 优先保留核心审查员 + 最新异构/独立审查员，凑满 perFileNeedCount
      const selected = [];
      if (requireCoreCoverage) {
        const core = entries.find(e => e.isCoreReviewer === true);
        if (core) selected.push(core);
      }
      for (const e of entries) {
        if (selected.length >= perFileNeedCount) break;
        if (!selected.includes(e)) selected.push(e);
      }
      passesByFile.set(name, selected);
    }
  }
  if (!passesByFile.size || passesByFile.size === snapshot.scopedFiles.length) return null;

  const modifiedOrUncovered = snapshot.scopedFiles.filter(f => !passesByFile.has(f));
  const highFanoutChanged = [...new Set([
    ...modifiedOrUncovered.filter(isHighFanoutSharedFile),
    ...detectedHighFanoutChanges
  ])];

  // 分片级复用单元：多片场景沿用 planReviewShards 确定的分片；小切片内按「审查员组合 + 目录模块聚簇」分片，避免跨模块无辜连坐
  let units;
  if (shardedUnion) {
    units = fullSharding.shards;
  } else {
    const byGroup = new Map();
    const unpassed = [];
    for (const f of snapshot.scopedFiles) {
      const selected = passesByFile.get(f);
      if (!selected) {
        unpassed.push(f);
        continue;
      }
      const ek = `${selected.map(e => `${e.digest}:${e.reviewerId}`).sort().join('|')}::${shardGroupKey(f)}`;
      if (!byGroup.has(ek)) byGroup.set(ek, { id: `passed-${byGroup.size + 1}`, files: [] });
      byGroup.get(ek).files.push(f);
    }
    units = [...byGroup.values(), ...(unpassed.length ? [{ id: 'changed', files: unpassed }] : [])];
  }

  // 仅当整片内 100% 文件均满足 needCount + 核心模型覆盖时，该分片才具备复用候选资格
  const candidateReusableUnits = [];
  const baseRequiredFiles = [];
  const coupledByHighFanout = [];
  const coupledByCodegraph = [];
  for (const unit of units) {
    if (unit.files.length > 0 && unit.files.every(f => passesByFile.has(f))) {
      candidateReusableUnits.push(unit);
    } else {
      baseRequiredFiles.push(...unit.files);
      if (unit.files.some(f => coupledFilesByEntry.has(f))) {
        if (unit.files.some(f => entryCodegraphCoupledFiles.has(f))) {
          coupledByCodegraph.push(unit.id);
        }
        coupledByHighFanout.push(unit.id);
      }
    }
  }
  if (!candidateReusableUnits.length) return null;

  // 高扇出共享文件 + （启用 CodeGraph 时）全部改动文件的符号反向依赖联动分析
  const triggerFiles = hasUsableDepGraph
    ? [...new Set([...modifiedOrUncovered, ...highFanoutChanged])]
    : highFanoutChanged;
  const unitAnalysis = analyzeShardCoupling(candidateReusableUnits, triggerFiles, {
    workspaceRoot,
    depGraph,
    onlyRegexHighFanout: true
  });
  for (const impacted of unitAnalysis.codegraphImpactedFiles) allCodegraphImpactedFiles.add(impacted);
  if (unitAnalysis.fallbackFiles.length > 0) anyFallbackOccurred = true;
  if (unitAnalysis.couplingSource === 'codegraph') anyCodegraphDecision = true;

  const coupledIds = unitAnalysis.coupledIds;
  const reusable = [];
  const required = [...baseRequiredFiles];
  for (const unit of candidateReusableUnits) {
    if (coupledIds.has(unit.id)) {
      required.push(...unit.files);
      const reasons = unitAnalysis.coupledReasons[unit.id] || [];
      if (reasons.includes('codegraph') && !coupledByCodegraph.includes(unit.id)) {
        coupledByCodegraph.push(unit.id);
      }
      if (!coupledByHighFanout.includes(unit.id)) coupledByHighFanout.push(unit.id);
    } else {
      reusable.push(...unit.files);
    }
  }
  if (!reusable.length || !required.length) return null;

  // 按原始账本条目归组，供验收阶段对宿主回执逐条实时重放核验（双审/正交保留全部 needCount 位独立审查员条目）
  const entryGroupsMap = new Map();
  for (const f of reusable) {
    for (const entry of (passesByFile.get(f) || [])) {
      const ek = `${entry.digest}:${entry.reviewerId}`;
      if (!entryGroupsMap.has(ek)) entryGroupsMap.set(ek, { entry, files: [] });
      entryGroupsMap.get(ek).files.push(f);
    }
  }
  const ledgerEntries = [...entryGroupsMap.values()];
  const evidence = digest(ledgerEntries.map(g => [g.entry.digest, g.entry.reviewerId, g.files.slice().sort()]));
  const couplingSource = (
    hasUsableDepGraph &&
    depGraph.truncated !== true &&
    !anyFallbackOccurred &&
    anyCodegraphDecision
  ) ? 'codegraph' : 'regex_fallback';

  return {
    kind: 'in_review_ledger',
    context: ctx.context,
    upstream: ctx.upstream,
    requiredCount: needCount,
    shardedUnion,
    required: required.sort(),
    reusable: reusable.sort(),
    coupledByHighFanout,
    coupledByCodegraph,
    highFanoutChanged,
    couplingSource,
    codegraphImpactedFiles: [...allCodegraphImpactedFiles].sort(),
    coupledReasons: unitAnalysis.coupledReasons,
    ledgerEntries,
    evidence
  };
}

// 文件名和标识也可能夹带指令、路径或凭据。提示只允许普通相对片段，不插入命令、报文和异常原文。
export function displayName(value) {
  if (typeof value !== 'string' || value.length > 160 || !/^[\p{L}\p{N}._ /-]+$/u.test(value) ||
      value.split('/').some(p => !p || p === '.' || p === '..') || detectCredentialLabel(value)) return '〔已隐藏〕';
  return value;
}

const preview = list => list.slice(0, 5).join('、') + (list.length > 5 ? `等 ${list.length} 项` : '');

export const REVIEW_GUIDANCE = '逐个 read_file 读完整文件；删除项在工程根目录逐个执行 git diff --no-ext-diff --no-textconv --no-renames HEAD -- 相对路径，须有完整补丁。若输出截断，签发前用 read_file 读全本步骤的 output.txt；遇 Partial read，按相同行区间和返回的 ByteOffset 续读至末尾。只读审查不编译、不运行脚本或测试，机检另由主规划执行。审查聚焦变更锚点与本阶段不变量，缺陷须标注 [INTRODUCED] 或 [PRE-EXISTING]；存量非关键项记入技术债不阻断本片。';

export function describeReview(phase, slice, snapshot, checkpoint, plan, acceptedBaseline = null, { diffAnchors = null, convergeMode = '', reviewScope = '' } = {}) {
  const final = checkpoint && sliceNeedsFinal(phase, snapshot, checkpoint, slice, acceptedBaseline || plan?.previous || null, reviewScope);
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
  const isLedgerReuse = plan?.kind === 'in_review_ledger';
  const evidenceRef = isLedgerReuse ? plan.evidence : plan?.previous?.receiptRef;
  const sanitizedAnchors = {};
  if (diffAnchors && typeof diffAnchors === 'object') {
    for (const f of rawRequired) {
      const info = diffAnchors[f];
      if (!info) continue;
      const safeName = displayName(f);
      if (safeName === '〔已隐藏〕') continue;
      sanitizedAnchors[safeName] = {
        added: Number(info.added || 0),
        removed: Number(info.removed || 0),
        hunks: Array.isArray(info.hunks) ? info.hunks.slice(0, 8) : [],
        ...(info.moreHunks > 0 ? { moreHunks: Number(info.moreHunks) } : {}),
        ...(info.isNewFile ? { isNewFile: true } : {}),
        ...(info.isDeletedFile ? { isDeletedFile: true } : {})
      };
    }
  }
  const item = {
    phaseId: displayName(phase.id), sliceId: displayName(slice.id), mode: plan ? 'incremental' : 'full',
    ...(plan ? { reuseKind: isLedgerReuse ? 'in_review_ledger' : 'accepted_baseline' } : {}),
    ...(isLedgerReuse && plan.shardedUnion ? { shardedUnion: true } : {}),
    ...(strategy === 'orthogonal' ? { strategy } : {}),
    requireFinal: Boolean(final), ...(stale ? {} : { digest: checkpoint.digest }),
    deleted: (snapshot.deletedFiles || []).filter(f => rawRequired.includes(f)).map(displayName),
    required: rawRequired.map(displayName), dependencies,
    reusable: (plan?.reusable || []).map(displayName),
    ...(plan?.couplingSource ? { couplingSource: plan.couplingSource } : {}),
    ...(plan?.codegraphImpactedFiles?.length ? { codegraphImpactedFiles: plan.codegraphImpactedFiles.map(displayName) } : {}),
    ...(plan?.coupledByCodegraph?.length ? { coupledByCodegraph: plan.coupledByCodegraph } : {}),
    ...(isLedgerReuse && plan.highFanoutChanged?.length ? { highFanoutChanged: plan.highFanoutChanged.map(displayName) } : {}),
    ...(isLedgerReuse && plan.coupledByHighFanout?.length ? { coupledByHighFanout: plan.coupledByHighFanout } : {}),
    ...(Object.keys(sanitizedAnchors).length ? { diffAnchors: sanitizedAnchors } : {}),
    ...(convergeMode ? { convergeMode } : {}),
    ...(rawSharding.sharded ? {
      sharded: true,
      totalEstTokens: rawSharding.totalEstTokens,
      shards: sanitizedShards
    } : {}),
    ...(evidenceRef ? { evidence: evidenceRef } : {})
  };
  const action = stale
    ? '重新交回并完整审查'
    : final
      ? (plan ? '分片增量复核后执行全新独立终审' : '完整初审及全新独立终审')
      : plan
        ? (isLedgerReuse ? '返修分片增量复核' : '增量独立复核')
        : '完整独立审查';
  const orthogonalHint = !stale && strategy === 'orthogonal'
    ? (isLedgerReuse && plan.shardedUnion
        ? '（分片账本已复用已过分片，本轮仅需新派独立成员覆盖剩余待审分片即可满足正交并集覆盖）'
        : '（建议并行派 2–3 名正交视角审查员首轮扫清）')
    : '';
  const shardHint = !stale && rawSharding.sharded
    ? `；建议拆为 ${sanitizedShards.length} 个分片并行派审（约 ${Math.round(rawSharding.totalEstTokens / 1000)}K tokens，每片 ≤${Math.round(rawSharding.maxTokens / 1000)}K 防爆压缩，并集覆盖 100% 即可签发）`
    : '';
  const highFanoutHint = isLedgerReuse && plan.coupledByHighFanout?.length
    ? `；高扇出共享文件改动（${preview(item.highFanoutChanged || [])}）已联动重审 ${plan.coupledByHighFanout.length} 个关联分片`
    : '';
  const codegraphHint = plan?.coupledByCodegraph?.length
    ? `；CodeGraph 符号依赖已联动重审 ${plan.coupledByCodegraph.length} 个关联分片`
    : '';
  const convergeHint = convergeMode === 'critical_only'
    ? '；已启用用户拍板收敛口径（仅阻断 Critical 与明确越权/崩溃/数据损坏，其余记技术债）'
    : '';
  const line = `- ${item.sliceId} ${action}${orthogonalHint}：${preview(item.required) || '待核实范围'}` +
    (dependencies.length ? `；核对依赖 ${preview(dependencies)}` : '') +
    (plan ? `；可复用已审 ${preview(item.reusable)}（${String(evidenceRef || '').slice(0, 12)}）；新成员读回，主规划重跑机检` : '') +
    highFanoutHint +
    codegraphHint +
    convergeHint +
    shardHint +
    (item.deleted.length ? `；删除 ${item.deleted.length} 项须读完整差异` : '') +
    (stale ? '' : `；派审前 check-acceptance --slice ${item.sliceId} 查必读清单及机检`);
  return { item, line };
}
