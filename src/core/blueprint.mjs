/**
 * 天工（TianGong）Swarm 全链路 5 段式施工蓝图核心引擎
 *
 * 职责边界：
 * 1. 单一事实源：维护工作区 .tiangong/swarm-blueprint.json（零第三方依赖、原子锁写入）
 * 2. 确定性体检：路径包含/重叠检测、DAG 环与悬空依赖检测、5 段（Freeze/Build/Review/Verify/Land）完整性校验
 * 3. 自动双轨决策：无歧义且实机环境就绪时体检全绿直接置 ready 自动开干；有分叉或环境缺口自动置 needs_confirmation
 * 4. 下游投影联动：自动渲染 .tiangong/execution-board.md；登记活跃工程供 Sidecar 停旧启新自动换脑
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { atomicWriteFileSync } from './atomic-fs.mjs';
import { cleanPlanRecord, readPlanJson, requirePlanTarget, withPlanFileLock } from './plan-file.mjs';
import { safeSignalIdentifier } from './friction-log.mjs';
import {
  captureBlueprintBaseline,
  verifyStoredDelivery, recoverMigratedSlice,
  checkBlueprintDelivery,
  checkSliceDelivery,
  collectSliceReviewObservations,
  confirmRetiredAuthor, hasRevisionApproval,
  hasRepairHardStopApproval,
  getVerifiedPhaseReviewCheckpoint,
  inspectBuildRepairEligibility,
  resolveVerifiedRepairUnlocks,
  confirmSliceWriteHandover,
  filterPreExistingBaselineDirtyFiles,
  inspectBlueprintRootIdle,
  inspectOrphanSliceUnclaimed,
  inspectSliceStructuralBlockers,
  refreshSliceReviewContextBeforeRepair,
  resolveAttemptHostIdentity,
  sliceEvidenceKey,
  transferBlueprintBaseline
} from './blueprint-evidence.mjs';
import { captureBlueprintSnapshot, captureScopedBlueprintSnapshot } from './blueprint-snapshot.mjs';
import { loadTestTiers } from './test-tiers.mjs';
import { readLatestTestFailureObservation } from './test-receipts.mjs';
import { evaluateRepairStall, formatRepairDigestLines, normalizeRepairObservation } from './repair-convergence.mjs';
import { unsafeMemoryPath } from './tiangong-home.mjs';
import {
  applyDownstreamInvalidation,
  checkBatchDispatchConflicts,
  collectBlueprintGraph,
  computeDownstreamInvalidation,
  evaluateBlueprintSchedule,
  evaluateCondition,
  getBlueprintReviewScope,
  getEffectiveReviewPhaseForSlice,
  getFinalReviewPhase,
  hasAcceptedSlice, hasLandedPhase, requiresMigration,
  isFinalOnlyCrossPhaseRepair,
  isFinalReviewPhase,
  isV2Blueprint,
  parseRequirementToken,
  sliceRequiresReview,
  VALID_REVIEW_SCOPES,
  validateBlueprintGraphV2,
  validateSwarmOwnerName
} from './blueprint-graph.mjs';
import { applyDispatchPolicy, resolvePlannedTiers } from './engineering-policy.mjs';
import {
  blueprintRepairAuditKey,
  DEFAULT_HARD_REPAIR_ROUNDS,
  DEFAULT_MAX_REPAIR_ROUNDS,
  DEFAULT_TOTAL_REPAIR_HARD_LIMIT,
  engineeringReport,
  getBlueprintRepairDigest,
  MAX_REPAIR_AUDIT_ENTRIES_PER_SLICE,
  readBlueprintRepairAudits,
  resolveSliceRepairLimits,
  validateReadingPlan
} from './engineering-brief.mjs';
import { checkVerificationPolicy } from './verification-policy.mjs';
import { onlyInspection, validCommand, validateAcceptanceRequirements } from './blueprint-acceptance.mjs';
import { blueprintDegradeEvent } from './blueprint-degrade.mjs';
import { appendEvent } from './events.mjs';
import { workspaceHash } from './workspace-key.mjs';
import { detectCredentialLabel, redactCredentialText } from './privacy-redact.mjs';
import { readConversationFamilySummaries, readConversationSummaries, readLatestGeneration, isSwarmSystemRoleName } from './antigravity-db.mjs';
import { isSafeConversationId } from './insights-contract.mjs';
import { getPluginDataDir, loadSettings } from './settings.mjs';
import { observeEngineeringExperience, readEngineeringExperience } from './engineering-experience.mjs';
import {
  REPO_PROCESS_FILE_REL_PATHS,
  REPO_REL,
  REPO_TIANGONG_DIRNAME,
  ensureRepoTiangongMigrated,
  getRepoTiangongPath
} from './repo-tiangong.mjs';
import { getStateKey, markStateKey, updateStateKey } from './state.mjs';
import { registerActiveBlueprint, unregisterActiveBlueprint } from './blueprint-registry.mjs';
import {
  checkQuotaBlockedForCycle,
  computeBlueprintWorkset,
  evaluateSessionCycleReadiness,
  inspectGitWorkspace,
  inspectSwarmBusinessWorkers
} from './session-health.mjs';

export { getBlueprintRepairDigest, readBlueprintRepairAudits };

function appendBlueprintRepairAuditEntry(bpId, sliceId, entry, {
  dataDir,
  now = Date.now(),
  phaseReviewUnlockSignature = ''
} = {}) {
  const auditKey = blueprintRepairAuditKey(bpId, sliceId);
  if (!auditKey || !entry || typeof entry !== 'object') return false;
  const norm = normalizeRepairObservation(entry);
  const cleanEntry = {
    attemptId: String(entry.attemptId || '').trim(),
    sliceId: String(entry.sliceId || sliceId || '').trim(),
    memberName: redactCredentialText(String(entry.memberName || '').trim()).slice(0, 64),
    ...norm,
    at: norm.at > 0 ? norm.at : now
  };
  return updateStateKey(auditKey, (prev) => {
    const prevEntries = Array.isArray(prev?.entries) ? [...prev.entries] : [];
    const nextEntries = [...prevEntries, cleanEntry].slice(-MAX_REPAIR_AUDIT_ENTRIES_PER_SLICE);
    const phaseReviewUnlockSignatures = dedupeStrings([
      ...(Array.isArray(prev?.phaseReviewUnlockSignatures) ? prev.phaseReviewUnlockSignatures : []),
      ...(phaseReviewUnlockSignature ? [phaseReviewUnlockSignature] : [])
    ]).slice(-32);
    return {
      entries: nextEntries,
      ...(phaseReviewUnlockSignatures.length ? { phaseReviewUnlockSignatures } : {})
    };
  }, { dataDir, now });
}

function backfillBlueprintRepairSnapshotAfter(bpId, sliceId, snapDigest, {
  attemptIds = [],
  dataDir,
  now = Date.now()
} = {}) {
  const digestVal = String(snapDigest || '').trim().slice(0, 128);
  const auditKey = blueprintRepairAuditKey(bpId, sliceId);
  if (!auditKey || !digestVal) return false;
  const targetIds = new Set(
    (Array.isArray(attemptIds) ? attemptIds : [])
      .map((id) => String(id || '').trim())
      .filter(Boolean)
  );
  return updateStateKey(auditKey, (prev) => {
    if (!prev || !Array.isArray(prev.entries) || prev.entries.length === 0) return null;
    let changed = false;
    const nextEntries = prev.entries.map((item) => (item && typeof item === 'object' ? { ...item } : item));
    if (targetIds.size > 0) {
      for (const item of nextEntries) {
        if (
          item &&
          typeof item === 'object' &&
          targetIds.has(String(item.attemptId || '').trim()) &&
          !item.snapshotAfter &&
          String(item.status || '').trim().toLowerCase() !== 'aborted'
        ) {
          item.snapshotAfter = digestVal;
          changed = true;
        }
      }
    } else {
      const tail = nextEntries[nextEntries.length - 1];
      if (tail && typeof tail === 'object' && !tail.snapshotAfter && String(tail.status || '').trim().toLowerCase() !== 'aborted') {
        tail.snapshotAfter = digestVal;
        changed = true;
      }
    }
    if (!changed) return null;
    return {
      ...prev,
      entries: nextEntries.slice(-MAX_REPAIR_AUDIT_ENTRIES_PER_SLICE)
    };
  }, { dataDir, now });
}

function markBlueprintRepairAuditAborted(bpId, sliceId, attemptId, {
  dataDir,
  now = Date.now(),
  expectedCheckpointDigest = '',
  sliceEvidenceStateKey = ''
} = {}) {
  try {
    const targetId = String(attemptId || '').trim();
    const auditKey = blueprintRepairAuditKey(bpId, sliceId);
    const cleanExpectedDigest = String(expectedCheckpointDigest || '').trim();
    const cleanEvKey = String(sliceEvidenceStateKey || '').trim();
    if (!auditKey || !targetId) return false;
    return updateStateKey(auditKey, (prev) => {
      if (!prev || !Array.isArray(prev.entries) || prev.entries.length === 0) return null;
      const lastIdx = prev.entries.length - 1;
      const tail = prev.entries[lastIdx];
      const tailBefore = String(tail?.snapshotBefore || '').trim();
      const liveEvDigest = cleanEvKey ? String(getStateKey(cleanEvKey, { dataDir, now })?.checkpoint?.digest || '').trim() : '';
      if (
        !tail ||
        typeof tail !== 'object' ||
        String(tail.attemptId || '').trim() !== targetId ||
        String(tail.snapshotAfter || '').trim() ||
        String(tail.status || '').trim().toLowerCase() === 'aborted' ||
        (cleanExpectedDigest && /^[a-f0-9]{64}$/.test(tailBefore) && tailBefore !== cleanExpectedDigest) ||
        (liveEvDigest && cleanExpectedDigest && liveEvDigest !== cleanExpectedDigest) ||
        (liveEvDigest && /^[a-f0-9]{64}$/.test(tailBefore) && liveEvDigest !== tailBefore)
      ) {
        return null;
      }
      const nextEntries = prev.entries.map((item, idx) => (
        idx === lastIdx ? { ...tail, status: 'aborted' } : (item && typeof item === 'object' ? { ...item } : item)
      ));
      return {
        ...prev,
        entries: nextEntries.slice(-MAX_REPAIR_AUDIT_ENTRIES_PER_SLICE)
      };
    }, { dataDir, now });
  } catch {
    return false;
  }
}

function verifyRepairAttemptAbortable(bp, slice, attemptId, {
  dataDir,
  now = Date.now()
} = {}) {
  const targetId = String(attemptId || '').trim();
  if (!bp?.id || !slice?.id || !targetId) {
    return { ok: true, checkpointDigest: '' };
  }
  const auditKey = blueprintRepairAuditKey(bp.id, slice.id);
  const privateAudit = auditKey ? getStateKey(auditKey, { dataDir, now }) : null;
  const entries = Array.isArray(privateAudit?.entries) ? privateAudit.entries : [];
  let matchedIdx = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = entries[i];
    if (item && typeof item === 'object' && String(item.attemptId || '').trim() === targetId) {
      matchedIdx = i;
      break;
    }
  }
  const matched = matchedIdx >= 0 ? entries[matchedIdx] : null;
  if (matched) {
    if (matchedIdx !== entries.length - 1) {
      return { ok: false, reason: '非最新私密返修账本尾条，禁止事后撤销' };
    }
    if (String(matched.snapshotAfter || '').trim()) {
      return { ok: false, reason: '私密返修账本已存在交回快照，禁止事后撤销' };
    }
  }

  const storedSliceEv = bp.orchestration ? getStateKey(sliceEvidenceKey(bp, slice), { dataDir, now }) : null;
  const checkpointDigest = String(storedSliceEv?.checkpoint?.digest || '').trim();
  const expectedBefore = String(matched?.snapshotBefore || '').trim();
  if (checkpointDigest && /^[a-f0-9]{64}$/.test(expectedBefore) && checkpointDigest !== expectedBefore) {
    return { ok: false, reason: '切片私密检查点已推进离开返修前快照，禁止事后撤销' };
  }

  if (bp.workspaceRoot && existsSync(join(bp.workspaceRoot, '.git'))) {
    if (bp.orchestration && storedSliceEv) {
      const storedVersions = storedSliceEv.checkpointReviewVersions;
      const storedScopedFiles = Array.isArray(storedSliceEv.checkpointScopedFiles)
        ? storedSliceEv.checkpointScopedFiles
        : [];
      const hasValidStoredVersions = Boolean(
        storedVersions && typeof storedVersions === 'object' && !Array.isArray(storedVersions)
      );
      if (
        (!hasValidStoredVersions || Object.keys(storedVersions).length === 0) &&
        storedScopedFiles.length > 0
      ) {
        return { ok: false, reason: '缺少切片私密检查点文件版本指纹，禁止撤销返修' };
      }
      if (!hasValidStoredVersions && checkpointDigest) {
        return { ok: false, reason: '缺少切片私密检查点文件版本指纹，禁止撤销返修' };
      }
      if (hasValidStoredVersions) {
        const liveSnap = captureScopedBlueprintSnapshot(bp.workspaceRoot, {
          baseHead: storedSliceEv.checkpointBaseHead || '',
          scopes: slice.writeScopes,
          inputs: slice.inputs || [],
          approvalHash: bp.approvalHash || '',
          match: matchPathToScopes
        });
        if (!liveSnap?.ok) {
          return { ok: false, reason: '无法采集切片实时工作树快照，禁止撤销返修' };
        }
        const liveVersions = liveSnap.review?.versions && typeof liveSnap.review.versions === 'object'
          ? liveSnap.review.versions
          : Object.fromEntries(
              (Array.isArray(liveSnap.scopedFiles) ? liveSnap.scopedFiles : [])
                .map((name) => [name, liveSnap.versions?.[name] || ''])
            );
        const expectedKeys = Object.keys(storedVersions).sort();
        const liveKeys = Object.keys(liveVersions).sort();
        if (
          expectedKeys.length !== liveKeys.length ||
          expectedKeys.some((k, idx) => k !== liveKeys[idx] || storedVersions[k] !== liveVersions[k])
        ) {
          return { ok: false, reason: '切片工作树已偏离返修前快照，禁止通过撤销抹除真实返修轮次' };
        }
      }
    } else if (/^[a-f0-9]{64}$/.test(expectedBefore)) {
      const liveSnap = captureScopedBlueprintSnapshot(bp.workspaceRoot, {
        scopes: slice.writeScopes,
        inputs: slice.inputs || [],
        approvalHash: bp.approvalHash || '',
        match: matchPathToScopes
      });
      if (!liveSnap?.ok || liveSnap.scopedDigest !== expectedBefore) {
        return { ok: false, reason: '切片工作树已偏离返修前快照，禁止通过撤销抹除真实返修轮次' };
      }
    }
  }

  return { ok: true, checkpointDigest };
}

const DEFAULT_BOARD_REL_PATH = REPO_REL.board;
const VALID_CYCLE_STATES = new Set(['running', 'awaiting_fresh_session', 'paused', 'blocked', 'hard_stopped']);

export {
  applyDownstreamInvalidation,
  checkBatchDispatchConflicts,
  collectBlueprintGraph,
  computeDownstreamInvalidation,
  isV2Blueprint,
  parseRequirementToken
};

const execFileAsync = promisify(execFile);
const SCOPE_AUDIT_CACHE_TTL_MS = 30000;
const SCOPE_AUDIT_CACHE_MAX = 64;
const scopeAuditCache = new Map();

export const BLUEPRINT_VERSION = 3;
export const SUPPORTED_BLUEPRINT_VERSIONS = Object.freeze([1, 2, 3]);
export const BLUEPRINT_REL_PATH = REPO_REL.blueprint;
export const BLUEPRINT_STAGES = Object.freeze(['freeze', 'build', 'review', 'verify', 'land']);

const VALID_KINDS = new Set(['engineering', 'research']);
const VALID_BP_STATUS = new Set(['draft', 'needs_confirmation', 'ready', 'executing', 'completed', 'abandoned']);
const VALID_STAGE_STATUS = new Set(['pending', 'in_progress', 'completed', 'skipped']);
const VALID_SLICE_STATUS_V2 = new Set(['pending', 'in_progress', 'in_review', 'accepted', 'completed', 'blocked', 'skipped']);
const VALID_SLICE_KINDS = new Set(['implementation', 'freeze', 'integration', 'verification']);
const VALID_ATTEMPT_MODES = new Set(['implement', 'freeze', 'review', 'repair', 'verify', 'visual']);
const VALID_ATTEMPT_STATUS = new Set(['reserved', 'confirmed', 'unconfirmed_timeout', 'handed_back', 'retired', 'aborted']);
const VALID_TIERS = new Set(['L1', 'L2']);
const VALID_WORKSPACE_MODES = new Set(['inherit', 'share', 'branch']);
const VALID_REVIEW_STRATEGIES = new Set(['single', 'dual', 'orthogonal']);
const VALID_FINAL_AUDIT_SCOPES = new Set(['slice_and_phase', 'phase_only']);
const VALID_VERIFY_MODES = new Set(['live', 'degraded', 'not_applicable']);
const VALID_VERIFY_FLOW_KINDS = new Set(['read', 'mutation', 'negative']);
const SAFE_VERIFY_FLOW_ID_RE = /^[\p{L}\p{N}][\p{L}\p{N}._:-]{0,95}$/u;
const VERIFY_WEB_UI_SCOPE_RE = /(?:^|\/)(?:src\/(?:ui|pages|views|components|web|frontend|client|app)|pages|views|components|wwwroot)\b|\.(?:tsx|jsx|vue|svelte|html|razor|cshtml)$/i;
const VERIFY_WEB_UI_ENTRY_RE = /^https?:\/\/|(?:localhost|127\.0\.0\.1|browser|浏览器|前端|页面)/i;
const VERIFY_MUTATION_CONTEXT_RE = /(?:表单|新建|新增|创建|提交|编辑|修改|保存|审批|闭环|入库|出库|导入|导出|删除|状态流转|增删改|CRUD|\b(?:POST|PUT|PATCH|DELETE)\b|submit|create|update|approve)/i;
const VERIFY_READONLY_EXPLICIT_RE = /(?:纯只读|仅只读|只读看板|只读查询|read-?only(?:\s+only)?)/i;
const VERIFY_AUTH_ROLE_CONTEXT_RE = /(?:权限|角色|鉴权|越权|多角色|登录|账号|RBAC|租户|数据隔离|菜单显隐|按钮权限|permission|role|authz|authorize)/i;

function sanitizeVerifyFlows(rawFlows) {
  if (!Array.isArray(rawFlows)) return [];
  const out = [];
  for (const raw of rawFlows) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const id = String(raw.id || '').trim();
    const role = String(raw.role || '').trim();
    const kRaw = String(raw.kind || 'read').trim().toLowerCase();
    const kind = VALID_VERIFY_FLOW_KINDS.has(kRaw) ? kRaw : 'read';
    const steps = dedupeStrings(
      Array.isArray(raw.steps)
        ? raw.steps
        : (typeof raw.steps === 'string' && raw.steps.trim() ? [raw.steps] : [])
    );
    const persistCheck = Boolean(raw.persistCheck);
    const note = String(raw.note || '').trim();
    out.push({
      id,
      role,
      kind,
      steps,
      ...(persistCheck ? { persistCheck: true } : {}),
      ...(note ? { note } : {})
    });
  }
  return out;
}

const IGNORED_SCOPE_PREFIXES = REPO_PROCESS_FILE_REL_PATHS;

const MAX_RECOMMENDED_FILES_PER_SLICE = 8;
const MAX_RECOMMENDED_EXPANDED_FILES_PER_SLICE = 12;
const MAX_RECOMMENDED_SLICES_PER_WAVE = 6;
const VALID_REPAIR_KINDS = new Set(['review', 'build']);
const VALID_CONVERGE_MODES = new Set(['', 'critical_only']);
const EXPAND_SKIP_DIRS = new Set(['.git', 'node_modules', 'bin', 'obj', 'dist', 'build', '.vs', 'target', 'coverage', '.tiangong']);
const COMPILE_ONLY_VERIFY_RE = /(?:^|&&\s*)(?:dotnet\s+build\b|tsc\b|(?:pnpm|npm|yarn|bun)\b[^\n&]*\b(?:typecheck|tsc|build(?::[\w-]+)?)\b|cargo\s+(?:check|build)\b|go\s+build\b|mvn\s+compile\b|gradle\s+compile\b)/i;
const TEST_RUNNER_VERIFY_RE = /\b(?:test|tests|vitest|jest|pytest|mocha|ava|playwright|cypress|verify|spec|check-acceptance|nunit|xunit|mstest)\b|node\s+--test\b/i;

function isCompileOnlyVerifyCmd(cmd) {
  const clean = String(cmd || '').trim();
  if (!clean) return false;
  return COMPILE_ONLY_VERIFY_RE.test(clean) && !TEST_RUNNER_VERIFY_RE.test(clean);
}

function parseStrictInt(raw) {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) ? raw : NaN;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^-?\d+$/.test(trimmed)) return NaN;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : NaN;
  }
  return NaN;
}

function countExpandedScopeFiles(workspaceRoot, scopes, limit = 500) {
  if (!workspaceRoot || !existsSync(workspaceRoot) || !Array.isArray(scopes) || !scopes.length) {
    return { count: 0, capped: false };
  }
  const rootAbs = resolve(workspaceRoot);
  let rootReal;
  try {
    rootReal = realpathSync(rootAbs);
  } catch {
    return { count: 0, capped: false };
  }
  const safeResolveInside = (rel) => {
    const abs = rel ? resolve(rootAbs, rel) : rootAbs;
    const relCheck = relative(rootAbs, abs);
    if (relCheck.startsWith('..') || isAbsolute(relCheck)) return '';
    return abs;
  };
  const hasNoSymlinkAncestor = (absPath) => {
    const rel = relative(rootAbs, absPath);
    if (rel.startsWith('..') || isAbsolute(rel)) return false;
    if (rel) {
      const parts = rel.split(/[\\/]+/).filter(Boolean);
      let cur = rootAbs;
      for (const part of parts) {
        cur = join(cur, part);
        try {
          if (lstatSync(cur).isSymbolicLink()) return false;
        } catch {
          return false;
        }
      }
    }
    try {
      const real = realpathSync(absPath);
      const relReal = relative(rootReal, real);
      return !relReal.startsWith('..') && !isAbsolute(relReal);
    } catch {
      return false;
    }
  };
  const isPlainDir = (absPath) => {
    if (!hasNoSymlinkAncestor(absPath)) return false;
    try {
      const st = lstatSync(absPath);
      return st.isDirectory() && !st.isSymbolicLink();
    } catch {
      return false;
    }
  };
  const hasWildcardOrDir = scopes.some(s => {
    if (/[*?]/.test(s)) return true;
    const abs = safeResolveInside(normalizeScopePath(s));
    return Boolean(abs && isPlainDir(abs));
  });
  if (!hasWildcardOrDir) return { count: 0, capped: false };
  const roots = new Set();
  for (const raw of scopes) {
    const norm = normalizeScopePath(raw);
    if (!norm || norm === '.') { roots.add(''); continue; }
    const wildcardIdx = norm.search(/[*?]/);
    if (wildcardIdx === -1) {
      roots.add(norm);
    } else {
      const before = norm.slice(0, wildcardIdx);
      const slash = before.lastIndexOf('/');
      const prefix = slash === -1 ? '' : before.slice(0, slash).replace(/\/+$/, '');
      roots.add(prefix);
    }
  }
  const matched = new Set();
  let scanned = 0;
  let capped = false;
  const walk = (relDir) => {
    if (capped) return;
    const absDir = safeResolveInside(relDir);
    if (!absDir || !isPlainDir(absDir)) return;
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (capped) return;
      scanned += 1;
      if (scanned > limit) { capped = true; return; }
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (EXPAND_SKIP_DIRS.has(ent.name)) continue;
        walk(relDir ? `${relDir}/${ent.name}` : ent.name);
      } else if (ent.isFile()) {
        const relPath = relDir ? `${relDir}/${ent.name}` : ent.name;
        if (matchPathToScopes(relPath, scopes)) {
          matched.add(relPath);
          if (matched.size > MAX_RECOMMENDED_EXPANDED_FILES_PER_SLICE * 3) {
            capped = true;
            return;
          }
        }
      }
    }
  };
  for (const r of roots) {
    if (capped) break;
    const abs = safeResolveInside(r);
    if (!abs || !existsSync(abs) || !hasNoSymlinkAncestor(abs)) continue;
    let st;
    try { st = lstatSync(abs); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) walk(r);
    else if (st.isFile() && r && matchPathToScopes(r, scopes)) matched.add(r);
  }
  return { count: matched.size, capped };
}

export function normalizeScopePath(rawPath) {
  let p = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!p) return '';
  while (p.startsWith('./')) p = p.slice(2);
  while (p.includes('/./')) p = p.replace(/\/\.\//g, '/');
  p = p.replace(/\/+$/, '');
  if (p === '.' || p === '') return '.';
  return p;
}

function validateAndNormalizeScopeList(rawList, { allowEmpty = false, fieldName = 'writeScopes' } = {}) {
  if (!Array.isArray(rawList)) return { ok: false, error: `${fieldName} 必须为字符串数组` };
  if (!allowEmpty && rawList.length === 0) return { ok: false, error: `${fieldName} 必须为非空字符串数组` };
  const normalized = [];
  for (const item of rawList) {
    if (typeof item !== 'string' || !item.trim() || item !== item.trim()) {
      return { ok: false, error: `${fieldName} 含无效或带首尾空白的路径项` };
    }
    try {
      requirePlanTarget(item, fieldName);
    } catch (err) {
      return { ok: false, error: err?.message || `${fieldName} 包含非法路径` };
    }
    const slashNorm = item.replace(/\\/g, '/');
    if (isAbsolute(item) || /^[a-zA-Z]:[\\/]/.test(item) || slashNorm.startsWith('/')) {
      return { ok: false, error: `${fieldName} 禁止绝对路径：${item}` };
    }
    if (slashNorm.split('/').includes('..')) {
      return { ok: false, error: `${fieldName} 禁止父目录穿越（..）：${item}` };
    }
    const clean = normalizeScopePath(item);
    const segs = clean.split('/').filter(Boolean);
    if (!clean || clean === '.' || (segs.length > 0 && segs.every((s) => /^\*+$/.test(s)))) {
      return { ok: false, error: `${fieldName} 禁止全仓通配模式：${item}` };
    }
    normalized.push(clean);
  }
  return { ok: true, scopes: dedupeStrings(normalized) };
}

function collectUnmetSlicePrerequisites(bp, phase, slice) {
  const graph = collectBlueprintGraph(bp);
  const unmet = [];
  for (const depId of (slice.dependsOn || [])) {
    const cond = evaluateCondition(bp, graph, `accepted:${depId}`);
    if (!cond.satisfied) unmet.push(cond.target || depId);
  }
  const effectiveReqs = [
    ...(slice.requires || []),
    ...(slice.kind !== 'freeze' && Array.isArray(phase?.requires) ? phase.requires : [])
  ];
  for (const req of effectiveReqs) {
    const cond = evaluateCondition(bp, graph, req);
    if (!cond.satisfied) unmet.push(cond.target || req);
  }
  return dedupeStrings(unmet);
}

function isGlobPattern(str) {
  return /[*?[{]/.test(str);
}

function escapeRegexChar(ch) {
  return ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function globSegmentToRegex(seg) {
  let out = '^';
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    if (ch === '*') {
      out += '[^/]*';
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += escapeRegexChar(ch);
    }
  }
  out += '$';
  return new RegExp(out, 'i');
}

function globSegmentsOverlap(segA, segB) {
  const a = segA.toLowerCase();
  const b = segB.toLowerCase();
  if (a === b) return true;
  if (a === '*' || b === '*') return true;
  const aGlob = isGlobPattern(a);
  const bGlob = isGlobPattern(b);
  if (!aGlob && !bGlob) return false;
  if (aGlob && !bGlob) return globSegmentToRegex(a).test(b);
  if (!aGlob && bGlob) return globSegmentToRegex(b).test(a);
  // 双方均含通配符：比对静态前缀与静态后缀是否存在兼容交集
  const preA = a.slice(0, a.search(/[*?[{]/));
  const preB = b.slice(0, b.search(/[*?[{]/));
  const minPre = Math.min(preA.length, preB.length);
  if (minPre > 0 && preA.slice(0, minPre) !== preB.slice(0, minPre)) return false;
  const sufA = a.slice(Math.max(a.lastIndexOf('*'), a.lastIndexOf('?')) + 1);
  const sufB = b.slice(Math.max(b.lastIndexOf('*'), b.lastIndexOf('?')) + 1);
  const minSuf = Math.min(sufA.length, sufB.length);
  if (minSuf > 0 && sufA.slice(-minSuf) !== sufB.slice(-minSuf)) return false;
  return true;
}

function parseScopeForMatch(rawPath) {
  const raw = String(rawPath || '').trim().replace(/\\/g, '/');
  const trailingSlash = /\/+$/.test(raw);
  const norm = normalizeScopePath(raw);
  if (!norm) return null;
  if (norm === '.' || norm === '*' || norm === '**') {
    return { wildcardAll: true, isDirLike: true, segments: [] };
  }
  const segments = norm.split('/').filter(Boolean);
  const lastSeg = segments[segments.length - 1] || '';
  const hasExt = /\.[a-z0-9_-]+$/i.test(lastSeg) && !lastSeg.startsWith('.');
  const isDirLike = trailingSlash || lastSeg === '**' || (!isGlobPattern(lastSeg) && !hasExt);
  return { wildcardAll: false, isDirLike, segments };
}

function segmentListOverlap(segsA, idxA, dirA, segsB, idxB, dirB, memo) {
  const key = `${idxA}:${idxB}`;
  if (memo.has(key)) return memo.get(key);
  memo.set(key, false);

  const endA = idxA >= segsA.length;
  const endB = idxB >= segsB.length;
  if (endA && endB) {
    memo.set(key, true);
    return true;
  }
  if (endA) {
    const res = dirA || segsB.slice(idxB).every((s) => s === '**');
    memo.set(key, res);
    return res;
  }
  if (endB) {
    const res = dirB || segsA.slice(idxA).every((s) => s === '**');
    memo.set(key, res);
    return res;
  }

  const a = segsA[idxA];
  const b = segsB[idxB];
  let res = false;
  if (a === '**' && b === '**') {
    res = segmentListOverlap(segsA, idxA + 1, dirA, segsB, idxB, dirB, memo) ||
      segmentListOverlap(segsA, idxA, dirA, segsB, idxB + 1, dirB, memo);
  } else if (a === '**') {
    res = segmentListOverlap(segsA, idxA + 1, dirA, segsB, idxB, dirB, memo) ||
      segmentListOverlap(segsA, idxA, dirA, segsB, idxB + 1, dirB, memo);
  } else if (b === '**') {
    res = segmentListOverlap(segsA, idxA, dirA, segsB, idxB + 1, dirB, memo) ||
      segmentListOverlap(segsA, idxA + 1, dirA, segsB, idxB, dirB, memo);
  } else if (globSegmentsOverlap(a, b)) {
    res = segmentListOverlap(segsA, idxA + 1, dirA, segsB, idxB + 1, dirB, memo);
  }

  memo.set(key, res);
  return res;
}

/**
 * 判定两条文件/目录/glob 范围是否存在交集或包含碰撞（分段级通配符与后缀精确匹配）
 */
export function scopesOverlap(scopeA, scopeB) {
  const pa = parseScopeForMatch(scopeA);
  const pb = parseScopeForMatch(scopeB);
  if (!pa || !pb) return false;
  if (pa.wildcardAll || pb.wildcardAll) return true;
  return segmentListOverlap(pa.segments, 0, pa.isDirLike, pb.segments, 0, pb.isDirLike, new Map());
}

/**
 * 检查两组 writeScopes 是否存在碰撞，返回命中的冲突对
 */
export function checkWriteScopesConflict(scopesA, scopesB) {
  const listA = Array.isArray(scopesA) ? scopesA.map((x) => String(x || '').trim()).filter(Boolean) : [];
  const listB = Array.isArray(scopesB) ? scopesB.map((x) => String(x || '').trim()).filter(Boolean) : [];
  const conflicts = [];
  for (const a of listA) {
    for (const b of listB) {
      if (scopesOverlap(a, b)) {
        conflicts.push({ scopeA: normalizeScopePath(a), scopeB: normalizeScopePath(b) });
      }
    }
  }
  return conflicts;
}

/**
 * 检查单个相对路径是否命中给定 writeScopes 白名单（严格区分 glob 文件后缀）
 */
export function matchPathToScopes(relPath, scopes) {
  const norm = normalizeScopePath(relPath);
  if (!norm) return false;
  const pathSegs = norm.split('/').filter(Boolean);
  const list = Array.isArray(scopes) ? scopes : [];
  for (const rawScope of list) {
    const sp = parseScopeForMatch(rawScope);
    if (!sp) continue;
    if (sp.wildcardAll) return true;
    // 文件路径本身不是目录（dirB = false），严格按目标 scope 是否目录或 glob 匹配
    if (segmentListOverlap(sp.segments, 0, sp.isDirLike, pathSegs, 0, false, new Map())) {
      return true;
    }
  }
  return false;
}

function dedupeStrings(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    if (typeof item !== 'string') continue;
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function sanitizeStageStatus(val, fallback = 'pending') {
  const clean = String(val || '').trim().toLowerCase();
  return VALID_STAGE_STATUS.has(clean) ? clean : fallback;
}

function sanitizeSliceStatus(val, version, fallback = 'pending') {
  const clean = String(val || '').trim().toLowerCase();
  if (version >= 2) {
    return VALID_SLICE_STATUS_V2.has(clean) ? clean : fallback;
  }
  return VALID_STAGE_STATUS.has(clean) ? clean : fallback;
}

function detectImplicitBlueprintVersion(raw) {
  if (raw.version !== undefined && raw.version !== null) {
    const n = Number(raw.version);
    return Number.isInteger(n) && SUPPORTED_BLUEPRINT_VERSIONS.includes(n) ? n : null;
  }
  if (raw.runtime && typeof raw.runtime === 'object') return 2;
  if (Array.isArray(raw.phases)) {
    for (const p of raw.phases) {
      if (!p || typeof p !== 'object') continue;
      if (Array.isArray(p.requires) && p.requires.length > 0) return 2;
      const waves = Array.isArray(p.stages?.build?.waves) ? p.stages.build.waves : [];
      const slices = [...waves.flatMap(w => Array.isArray(w?.slices) ? w.slices : []), ...(Array.isArray(p.slices) ? p.slices : [])];
      for (const s of slices) {
        if (!s || typeof s !== 'object') continue;
        if (s.kind === 'freeze' ||
            Array.isArray(s.inputs) ||
            Array.isArray(s.resources) ||
            Array.isArray(s.requires) ||
            Array.isArray(s.producesContracts) ||
            ['in_review', 'accepted', 'blocked'].includes(String(s.status || '').toLowerCase())) {
          return 2;
        }
      }
    }
  }
  return 1;
}

function sanitizeSlice(raw, waveIdx, sliceIdx, version = 1) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || `W${waveIdx + 1}-S${sliceIdx + 1}`).trim();
  const title = String(raw.title || id).trim();
  const owner = String(raw.owner || raw.worker || '').trim();
  const tierRaw = String(raw.tier || 'L2').trim().toUpperCase();
  const tier = VALID_TIERS.has(tierRaw) ? tierRaw : 'L2';
  const wsModeRaw = String(raw.workspaceMode || 'inherit').trim().toLowerCase();
  const workspaceMode = VALID_WORKSPACE_MODES.has(wsModeRaw) ? wsModeRaw : 'inherit';
  const writeScopes = dedupeStrings(
    (Array.isArray(raw.writeScopes) ? raw.writeScopes : (Array.isArray(raw.files) ? raw.files : []))
      .map((path) => normalizeScopePath(requirePlanTarget(path)))
  );
  const dependsOn = dedupeStrings(raw.dependsOn);
  const verifyCmd = String(raw.verifyCmd || raw.verify || '').trim();
  const status = sanitizeSliceStatus(raw.status, version, 'pending');
  const base = {
    id,
    title,
    owner,
    ...(raw.transfer && /^[a-f0-9]{64}$/.test(raw.transfer.retired) && /^[a-f0-9]{64}$/.test(raw.transfer.before) ? {
      transfer: { from: requirePlanTarget(String(raw.transfer.from)), retired: raw.transfer.retired,
        before: raw.transfer.before, reason: String(raw.transfer.reason || '').slice(0, 160) }
    } : {}),
    tier,
    ...(version === 3 && (raw.tier == null || tierRaw === 'AUTO' || raw.autoTier === true)
      ? { autoTier: true, tierReason: String(raw.tierReason || '').slice(0,120) } : {}),
    workspaceMode,
    writeScopes,
    dependsOn,
    verifyCmd,
    status
  };
  if (version < 2) return base;

  const kindRaw = String(raw.kind || 'implementation').trim().toLowerCase();
  const kind = VALID_SLICE_KINDS.has(kindRaw) ? kindRaw : 'implementation';
  const inputs = dedupeStrings(
    (Array.isArray(raw.inputs) ? raw.inputs : []).map((path) => normalizeScopePath(requirePlanTarget(path)))
  );
  const producesContracts = dedupeStrings(raw.producesContracts);
  const requires = dedupeStrings(raw.requires);
  const resources = dedupeStrings(raw.resources);
  const verifyResources = dedupeStrings(raw.verifyResources);
  const dependenciesDeclared = raw.dependenciesDeclared !== undefined
    ? Boolean(raw.dependenciesDeclared)
    : (Array.isArray(raw.dependsOn) || Array.isArray(raw.requires));
  return {
    ...base,
    kind,
    inputs,
    producesContracts,
    requires,
    resources,
    ...(verifyResources.length ? { verifyResources } : {}),
    ...(raw.requireFinalAudit === true ? { requireFinalAudit: true } : {}),
    ...(typeof raw.reviewGate === 'boolean' ? { reviewGate: raw.reviewGate } : {}),
    dependenciesDeclared,
    ...(raw.blockedReason ? { blockedReason: String(raw.blockedReason).trim().slice(0, 240) } : {}),
    ...(Number.isSafeInteger(Number(raw.readySince)) && Number(raw.readySince) > 0 ? { readySince: Number(raw.readySince) } : {})
  };
}

function sanitizeWave(raw, waveIdx, version = 1) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || `W${waveIdx + 1}`).trim();
  const title = String(raw.title || '').trim();
  const rawSlices = Array.isArray(raw.slices) ? raw.slices : [];
  const slices = rawSlices
    .map((s, sIdx) => sanitizeSlice(s, waveIdx, sIdx, version))
    .filter(Boolean);
  return { id, title, slices };
}

function sanitizePhase(raw, idx, kind, version = 1) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || `P${idx + 1}`).trim();
  const title = String(raw.title || id).trim();
  const status = sanitizeStageStatus(raw.status, 'pending');
  const stagesRaw = raw.stages && typeof raw.stages === 'object' ? raw.stages : {};

  // Freeze (Wave 0)
  const fr = stagesRaw.freeze && typeof stagesRaw.freeze === 'object' ? stagesRaw.freeze : {};
  const sharedFiles = dedupeStrings(
    (Array.isArray(fr.sharedFiles) ? fr.sharedFiles : []).map((path) => normalizeScopePath(requirePlanTarget(path)))
  );
  const contracts = dedupeStrings(fr.contracts);
  const hasFreezeWork = sharedFiles.length > 0 || contracts.length > 0;
  const freezeDefaultStatus = kind === 'research' || !hasFreezeWork ? 'skipped' : 'pending';
  const freeze = {
    status: sanitizeStageStatus(fr.status, freezeDefaultStatus),
    sharedFiles,
    contracts,
    note: String(fr.note || '').trim(),
    ...(version >= 2 && fr.versionDigest ? { versionDigest: String(fr.versionDigest).trim() } : {}),
    ...(version >= 2 && Number(fr.checkedAt) > 0 ? { checkedAt: Number(fr.checkedAt) } : {})
  };

  // Build (Waves -> Slices)
  const br = stagesRaw.build && typeof stagesRaw.build === 'object' ? stagesRaw.build : {};
  let waves = [];
  if (Array.isArray(br.waves) && br.waves.length > 0) {
    waves = br.waves.map((w, wIdx) => sanitizeWave(w, wIdx, version)).filter(Boolean);
  } else if (Array.isArray(raw.slices) && raw.slices.length > 0) {
    waves = [sanitizeWave({ id: 'W1', slices: raw.slices }, 0, version)];
  }
  const build = {
    status: sanitizeStageStatus(br.status, 'pending'),
    waves,
    summary: String(br.summary || '').trim()
  };

  // Review (审改 LOOP)
  const rr = stagesRaw.review && typeof stagesRaw.review === 'object' ? stagesRaw.review : {};
  const stratRaw = String(rr.strategy || 'single').trim().toLowerCase();
  const auditScopeRaw = String(rr.finalAuditScope || '').trim().toLowerCase();
  const maxRepairRaw = parseStrictInt(rr.maxRepairRounds);
  const hardRepairRaw = parseStrictInt(rr.hardRepairRounds);
  const review = {
    status: sanitizeStageStatus(rr.status, kind === 'research' ? 'skipped' : 'pending'),
    strategy: VALID_REVIEW_STRATEGIES.has(stratRaw) ? stratRaw : 'single',
    invariants: dedupeStrings(rr.invariants),
    requireCleanFinalAudit: Boolean(rr.requireCleanFinalAudit),
    ...(VALID_FINAL_AUDIT_SCOPES.has(auditScopeRaw) && auditScopeRaw !== 'slice_and_phase' ? { finalAuditScope: auditScopeRaw } : {}),
    ...(Number.isSafeInteger(maxRepairRaw) && maxRepairRaw >= 1 && maxRepairRaw <= 20 && maxRepairRaw !== DEFAULT_MAX_REPAIR_ROUNDS ? { maxRepairRounds: maxRepairRaw } : {}),
    ...(Number.isSafeInteger(hardRepairRaw) && hardRepairRaw >= 2 && hardRepairRaw <= 30 && hardRepairRaw !== DEFAULT_HARD_REPAIR_ROUNDS ? { hardRepairRounds: hardRepairRaw } : {}),
    rounds: Math.max(0, Math.floor(Number(rr.rounds || 0) || 0)),
    cleanZero: Boolean(rr.cleanZero),
    note: String(rr.note || '').trim()
  };

  // Verify (实机流程与视觉验证)
  const vr = stagesRaw.verify && typeof stagesRaw.verify === 'object' ? stagesRaw.verify : {};
  const modeRaw = String(vr.mode || (kind === 'research' ? 'not_applicable' : 'live')).trim().toLowerCase();
  const verifyFlows = sanitizeVerifyFlows(vr.flows);
  const verify = {
    status: sanitizeStageStatus(vr.status, kind === 'research' ? 'skipped' : 'pending'),
    mode: VALID_VERIFY_MODES.has(modeRaw) ? modeRaw : 'live',
    entryPoints: dedupeStrings(vr.entryPoints),
    scenarios: dedupeStrings(vr.scenarios),
    ...(verifyFlows.length > 0 ? { flows: verifyFlows } : {}),
    visualCheck: Boolean(vr.visualCheck),
    degradedReason: String(vr.degradedReason || '').trim(),
    evidence: String(vr.evidence || '').trim()
  };

  // Land (阶段收口与接力)
  const lr = stagesRaw.land && typeof stagesRaw.land === 'object' ? stagesRaw.land : {};
  const land = {
    status: sanitizeStageStatus(lr.status, 'pending'),
    regressionCmd: String(lr.regressionCmd || '').trim(),
    commitStrategy: String(lr.commitStrategy || '').trim(),
    commitHash: String(lr.commitHash || '').trim(),
    summary: String(lr.summary || '').trim()
  };

  return {
    id,
    title,
    status,
    ...(version >= 2 && Array.isArray(raw.requires) && raw.requires.length > 0 ? { requires: dedupeStrings(raw.requires) } : {}),
    baselineCommit: String(raw.baselineCommit || '').trim(),
    summary: String(raw.summary || '').trim(),
    ...(/^[a-f0-9]{64}$/.test(raw.checkpoint?.digest) && Number.isSafeInteger(raw.checkpoint.at) ? {
      checkpoint: {
        digest: raw.checkpoint.digest, at: raw.checkpoint.at,
        ...(Number.isSafeInteger(raw.checkpoint.firstAt) && raw.checkpoint.firstAt > 0 ? { firstAt: raw.checkpoint.firstAt } : {}),
        repairs: Math.max(0, Math.floor(Number(raw.checkpoint.repairs) || 0)),
        authors: dedupeStrings(raw.checkpoint.authors).filter(x => /^[a-f0-9]{64}$/.test(x)),
        reviewers: dedupeStrings(raw.checkpoint.reviewers).filter(x => /^[a-f0-9]{64}$/.test(x))
      }
    } : {}),
    stages: { freeze, build, review, verify, land }
  };
}

function sanitizeRuntime(raw) {
  const rt = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const generation = Math.max(1, Math.floor(Number(rt.generation || 1) || 1));
  const previousRoots = dedupeStrings(rt.previousRoots);
  const baseline = rt.baseline && typeof rt.baseline === 'object' && !Array.isArray(rt.baseline)
    ? {
        frozenAt: Number(rt.baseline.frozenAt || 0) || 0,
        digest: String(rt.baseline.digest || '').trim(),
        capturedByRoot: String(rt.baseline.capturedByRoot || '').trim(),
        preExistingDirtyCount: Math.max(0, Math.floor(Number(rt.baseline.preExistingDirtyCount || 0) || 0))
      }
    : null;

  const contracts = {};
  if (rt.contracts && typeof rt.contracts === 'object' && !Array.isArray(rt.contracts)) {
    for (const [cid, rec] of Object.entries(rt.contracts)) {
      if (!cid || !rec || typeof rec !== 'object') continue;
      contracts[cid] = {
        status: ['pending', 'frozen', 'invalidated'].includes(String(rec.status || '')) ? String(rec.status) : 'pending',
        producerSliceId: String(rec.producerSliceId || '').trim(),
        versionDigest: String(rec.versionDigest || '').trim(),
        frozenAt: Number(rec.frozenAt || 0) || 0,
        checkedAt: Number(rec.checkedAt || 0) || 0,
        files: dedupeStrings((Array.isArray(rec.files) ? rec.files : []).map(normalizeScopePath)),
        generation: Math.max(1, Math.floor(Number(rec.generation || 1) || 1)),
        ...(rec.invalidated ? { invalidated: true, invalidatedAt: Number(rec.invalidatedAt || 0) || 0, invalidationReason: String(rec.invalidationReason || '').slice(0, 240) } : {})
      };
    }
  }

  const attempts = [];
  if (Array.isArray(rt.attempts)) {
    for (const att of rt.attempts) {
      if (!att || typeof att !== 'object') continue;
      const attemptId = String(att.attemptId || '').trim();
      if (!attemptId) continue;
      const modeRaw = String(att.mode || 'implement').trim().toLowerCase();
      const statusRaw = String(att.status || 'reserved').trim().toLowerCase();
      attempts.push({
        attemptId,
        sliceId: String(att.sliceId || '').trim(),
        phaseId: String(att.phaseId || '').trim(),
        rootConversationId: String(att.rootConversationId || '').trim(),
        generation: Math.max(1, Math.floor(Number(att.generation || 1) || 1)),
        plannedOwner: String(att.plannedOwner || '').trim(),
        memberName: String(att.memberName || '').trim(),
        memberIdentity: String(att.memberIdentity || '').trim(),
        model: String(att.model || '').trim(),
        mode: VALID_ATTEMPT_MODES.has(modeRaw) ? modeRaw : 'implement',
        writeScopes: dedupeStrings((Array.isArray(att.writeScopes) ? att.writeScopes : []).map(normalizeScopePath)),
        inputs: dedupeStrings((Array.isArray(att.inputs) ? att.inputs : []).map(normalizeScopePath)),
        resources: dedupeStrings(att.resources),
        status: VALID_ATTEMPT_STATUS.has(statusRaw) ? statusRaw : 'reserved',
        requestId: String(att.requestId || '').trim(),
        requestedAt: Number(att.requestedAt || 0) || 0,
        confirmedAt: Number(att.confirmedAt || 0) || 0,
        endedAt: Number(att.endedAt || 0) || 0,
        handoverReason: String(att.handoverReason || '').trim().slice(0, 240),
        ...(att.repairKind === 'build' ? { repairKind: 'build' } : {}),
        ...(att.repairStage === 'phase_review' ? { repairStage: 'phase_review' } : {}),
        ...(att.designReviewNote ? { designReviewNote: String(att.designReviewNote).trim().slice(0, 240) } : {}),
        snapshotBefore: String(att.snapshotBefore || '').trim(),
        snapshotAfter: String(att.snapshotAfter || '').trim(),
        ...(att.needsReconciliation ? { needsReconciliation: true, reconciliationReason: String(att.reconciliationReason || '').slice(0, 240) } : {})
      });
    }
  }

  const activeResources = {};
  if (rt.activeResources && typeof rt.activeResources === 'object' && !Array.isArray(rt.activeResources)) {
    for (const [rk, info] of Object.entries(rt.activeResources)) {
      if (!rk || !info || typeof info !== 'object') continue;
      activeResources[rk] = {
        holderType: String(info.holderType || 'command').trim(),
        holderId: String(info.holderId || '').trim(),
        owner: String(info.owner || '').trim(),
        attemptId: String(info.attemptId || '').trim(),
        acquiredAt: Number(info.acquiredAt || 0) || 0,
        status: String(info.status || 'active').trim()
      };
    }
  }

  const sliceEvidence = {};
  if (rt.sliceEvidence && typeof rt.sliceEvidence === 'object' && !Array.isArray(rt.sliceEvidence)) {
    for (const [sid, ev] of Object.entries(rt.sliceEvidence)) {
      if (!sid || !ev || typeof ev !== 'object') continue;
      sliceEvidence[sid] = {
        inputDigest: String(ev.inputDigest || '').trim(),
        outputDigest: String(ev.outputDigest || '').trim(),
        verifyCmd: String(ev.verifyCmd || '').trim(),
        verifyPassed: Boolean(ev.verifyPassed),
        verifyAt: Number(ev.verifyAt || 0) || 0,
        reviewStatus: String(ev.reviewStatus || 'pending').trim(),
        reviewRound: Math.max(0, Math.floor(Number(ev.reviewRound || 0) || 0)),
        repairs: Math.max(0, Math.floor(Number(ev.repairs || 0) || 0)),
        authors: dedupeStrings(ev.authors),
        repairers: dedupeStrings(ev.repairers),
        repairAuthorized: dedupeStrings(ev.repairAuthorized),
        reviewers: dedupeStrings(ev.reviewers),
        boardHistoryRead: Boolean(ev.boardHistoryRead),
        independenceLevel: String(ev.independenceLevel || '').trim(),
        receiptRef: String(ev.receiptRef || '').trim(),
        generation: Math.max(1, Math.floor(Number(ev.generation || 1) || 1)),
        ...(Number.isSafeInteger(ev.extraRepairBudget) && ev.extraRepairBudget > 0 ? { extraRepairBudget: ev.extraRepairBudget } : {}),
        ...(Number.isSafeInteger(ev.phaseReviewExtraRepairBudget) && ev.phaseReviewExtraRepairBudget > 0 ? { phaseReviewExtraRepairBudget: ev.phaseReviewExtraRepairBudget } : {}),
        ...(Array.isArray(ev.repairUnlockSignatures) && ev.repairUnlockSignatures.length ? { repairUnlockSignatures: dedupeStrings(ev.repairUnlockSignatures) } : {}),
        ...(VALID_CONVERGE_MODES.has(String(ev.convergeMode || '')) && ev.convergeMode ? { convergeMode: String(ev.convergeMode) } : {}),
        ...(ev.writeAck && typeof ev.writeAck === 'object' && /^[a-f0-9]{64}$/.test(ev.writeAck.signature || '') ? {
          writeAck: {
            signature: ev.writeAck.signature,
            at: Number(ev.writeAck.at || 0) || 0,
            missingWritesCount: Math.max(0, Math.floor(Number(ev.writeAck.missingWritesCount || 0) || 0)),
            unauthorizedWritersCount: Math.max(0, Math.floor(Number(ev.writeAck.unauthorizedWritersCount || 0) || 0)),
            ...(ev.writeAck.files && typeof ev.writeAck.files === 'object' && !Array.isArray(ev.writeAck.files)
              ? { files: Object.fromEntries(Object.entries(ev.writeAck.files).filter(([k, v]) => typeof k === 'string' && typeof v === 'string')) }
              : {}),
            ...(Array.isArray(ev.writeAck.unauthorizedWriterIds) && ev.writeAck.unauthorizedWriterIds.length
              ? { unauthorizedWriterIds: dedupeStrings(ev.writeAck.unauthorizedWriterIds) }
              : {})
          }
        } : {}),
        ...(ev.legacyVerified ? { legacyVerified: true } : {}),
        ...(ev.invalidated ? { invalidated: true, invalidatedAt: Number(ev.invalidatedAt || 0) || 0, invalidationReason: String(ev.invalidationReason || '').slice(0, 240) } : {})
      };
    }
  }

  const phaseEvidence = {};
  if (rt.phaseEvidence && typeof rt.phaseEvidence === 'object' && !Array.isArray(rt.phaseEvidence)) {
    for (const [pid, ev] of Object.entries(rt.phaseEvidence)) {
      if (!pid || !ev || typeof ev !== 'object') continue;
      phaseEvidence[pid] = {
        digest: String(ev.digest || '').trim(),
        verifiedAt: Number(ev.verifiedAt || 0) || 0,
        authors: dedupeStrings(ev.authors),
        reviewers: dedupeStrings(ev.reviewers),
        finalAudited: Boolean(ev.finalAudited),
        visualVerified: Boolean(ev.visualVerified),
        regressionPassed: Boolean(ev.regressionPassed),
        landed: ev.landed === true,
        receiptRef: String(ev.receiptRef || ''),
        checks: Array.isArray(ev.checks) ? ev.checks : [],
        generation: Math.max(1, Math.floor(Number(ev.generation || 1) || 1)),
        ...(ev.invalidated ? { invalidated: true, invalidatedAt: Number(ev.invalidatedAt || 0) || 0, invalidationReason: String(ev.invalidationReason || '').slice(0, 240) } : {})
      };
    }
  }

  const cycleRaw = rt.cycle && typeof rt.cycle === 'object' && !Array.isArray(rt.cycle) ? rt.cycle : {};
  const cycleStateRaw = String(cycleRaw.state || 'running').trim().toLowerCase();
  const cycle = {
    state: VALID_CYCLE_STATES.has(cycleStateRaw) ? cycleStateRaw : 'running',
    cycleCount: Math.max(0, Math.floor(Number(cycleRaw.cycleCount || 0) || 0)),
    noProgressCycles: Math.max(0, Math.floor(Number(cycleRaw.noProgressCycles || 0) || 0)),
    lastYieldWorkset: String(cycleRaw.lastYieldWorkset || '').trim(),
    lastYieldReason: String(cycleRaw.lastYieldReason || '').trim().slice(0, 120),
    yieldedFromConversationId: String(cycleRaw.yieldedFromConversationId || '').trim(),
    yieldedAt: Number(cycleRaw.yieldedAt || 0) || 0,
    pauseReason: String(cycleRaw.pauseReason || '').trim().slice(0, 240),
    hardStopReason: String(cycleRaw.hardStopReason || '').trim().slice(0, 240),
    lastSpawnAttemptAt: Number(cycleRaw.lastSpawnAttemptAt || 0) || 0,
    spawnFailCount: Math.max(0, Math.floor(Number(cycleRaw.spawnFailCount || 0) || 0)),
    spawning: cycleRaw.spawning && typeof cycleRaw.spawning === 'object' && !Array.isArray(cycleRaw.spawning) && cycleRaw.spawning.nonce
      ? {
          nonce: String(cycleRaw.spawning.nonce || '').trim().slice(0, 64),
          uniqueTag: String(cycleRaw.spawning.uniqueTag || '').trim().slice(0, 96),
          startedAt: Number(cycleRaw.spawning.startedAt || 0) || 0
        }
      : null
  };

  return {
    generation,
    coordinatorWriteLocked: Boolean(rt.coordinatorWriteLocked),
    previousRoots,
    ...(rt.projectId ? { projectId: String(rt.projectId).trim().slice(0, 128) } : {}),
    ...(rt.model ? { model: String(rt.model).trim().slice(0, 128) } : {}),
    cycle,
    ...(Number.isSafeInteger(rt.resumedAt) && rt.resumedAt > 0 ? { resumedAt: rt.resumedAt } : {}),
    ...(Array.isArray(rt.revisions) && rt.revisions.length ? { revisions: rt.revisions.filter(r =>
      /^[a-f0-9]{64}$/.test(r?.signature) && Array.isArray(r.targets)).map(r => ({ signature:r.signature, before:r.before,
        after:r.after, reason:String(r.reason || '').slice(0,240), at:Number(r.at), generation:Number(r.generation), targets:dedupeStrings(r.targets) })) } : {}),
    ...(rt.abandonedAudit && typeof rt.abandonedAudit === 'object' && !Array.isArray(rt.abandonedAudit) ? {
      abandonedAudit: {
        by: String(rt.abandonedAudit.by || '').trim(),
        reason: String(rt.abandonedAudit.reason || '').trim().slice(0, 240),
        at: Number(rt.abandonedAudit.at || 0) || 0,
        takeover: Boolean(rt.abandonedAudit.takeover)
      }
    } : {}),
    ...(Array.isArray(rt.finalReviewRepairedSlices) && rt.finalReviewRepairedSlices.length
      ? { finalReviewRepairedSlices: dedupeStrings(rt.finalReviewRepairedSlices) } : {}),
    baseline,
    contracts,
    attempts,
    activeResources,
    sliceEvidence,
    phaseEvidence
  };
}

export function sanitizeBlueprint(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const version = detectImplicitBlueprintVersion(raw);
  if (version === null) return null;

  const kindRaw = String(raw.kind || 'engineering').trim().toLowerCase();
  const kind = VALID_KINDS.has(kindRaw) ? kindRaw : 'engineering';
  const statusRaw = String(raw.status || 'draft').trim().toLowerCase();
  const status = VALID_BP_STATUS.has(statusRaw) ? statusRaw : 'draft';
  const wsModeRaw = String(raw.workspaceMode || 'inherit').trim().toLowerCase();
  const workspaceMode = VALID_WORKSPACE_MODES.has(wsModeRaw) ? wsModeRaw : 'inherit';

  const envRaw = raw.envCheck && typeof raw.envCheck === 'object' ? raw.envCheck : {};
  const envCheck = {
    checked: Boolean(envRaw.checked),
    available: dedupeStrings(envRaw.available),
    gaps: dedupeStrings(envRaw.gaps),
    degradationPlan: String(envRaw.degradationPlan || '').trim(),
    userAcceptedDegradation: Boolean(envRaw.userAcceptedDegradation)
  };

  const phases = Array.isArray(raw.phases)
    ? raw.phases.map((p, idx) => sanitizePhase(p, idx, kind, version)).filter(Boolean)
    : [];

  const reviewScopeRaw = String(raw.reviewScope || '').trim().toLowerCase();
  const reviewScope = VALID_REVIEW_SCOPES.has(reviewScopeRaw) ? reviewScopeRaw : '';

  return cleanPlanRecord({
    version,
    id: String(raw.id || '').trim() || `bp-${Date.now().toString(36)}`,
    kind,
    ...(reviewScope ? { reviewScope } : {}),
    projectTitle: String(raw.projectTitle || '').trim(),
    workspaceRoot: String(raw.workspaceRoot || '').trim(),
    goal: String(raw.goal || '').trim(),
    nonGoals: dedupeStrings(raw.nonGoals),
    acceptanceCriteria: dedupeStrings(raw.acceptanceCriteria),
    ...(raw.verification !== undefined ? { verification: structuredClone(raw.verification) } : {}),
    ...(version === 3 ? { acceptanceVersion: raw.acceptanceVersion,
      requirements: Array.isArray(raw.requirements) ? structuredClone(raw.requirements) : [] } : {}),
    charterFiles: dedupeStrings(raw.charterFiles),
    ...(kind === 'engineering' && raw.readingPlan !== undefined ? { readingPlan: structuredClone(raw.readingPlan) } : {}),
    boardFile: String(raw.boardFile || DEFAULT_BOARD_REL_PATH).trim() || DEFAULT_BOARD_REL_PATH,
    workspaceMode,
    ...(raw.orchestration ? {
      orchestration: String(raw.orchestration).trim() || 'invalid',
      routingReason: String(raw.routingReason || '').trim().slice(0, 240),
      paused: raw.paused === true
    } : {}),
    status,
    confirmationReasons: dedupeStrings(raw.confirmationReasons),
    openQuestions: dedupeStrings(raw.openQuestions),
    approvalHash: String(raw.approvalHash || '').trim(),
    envCheck,
    phases,
    ...(version >= 2 ? { runtime: sanitizeRuntime(raw.runtime) } : {}),
    ...(version >= 2 && raw.migratedFromVersion ? { migratedFromVersion: Number(raw.migratedFromVersion), migratedBackupRef: String(raw.migratedBackupRef || '').trim() } : {}),
    activeConversationId: String(raw.activeConversationId || '').trim(),
    createdAt: Number(raw.createdAt || 0) || 0,
    updatedAt: Number(raw.updatedAt || 0) || 0
  });
}

/**
 * 计算蓝图结构指纹（仅针对核心规划内容，不含运行进度、心跳、证据引用，用于判定是否被实质改写）
 */
export function computeBlueprintHash(bp) {
  if (!bp || typeof bp !== 'object') return '';
  const v2 = isV2Blueprint(bp);
  const canonical = {
    ...(v2 ? { version: bp.version } : {}),
    ...(bp.version === 3 ? { acceptanceVersion: bp.acceptanceVersion, requirements: bp.requirements, verification: bp.verification } : {}),
    kind: bp.kind,
    ...(bp.reviewScope === 'final_only' ? { reviewScope: 'final_only' } : {}),
    ...(bp.orchestration ? {
      orchestration: bp.orchestration, routingReason: bp.routingReason,
      ...(bp.readingPlan !== undefined ? { readingPlan: bp.readingPlan } : {}),
      charterFiles: bp.charterFiles, boardFile: bp.boardFile, available: bp.envCheck.available,
      degradation: bp.envCheck.degradationPlan, accepted: bp.envCheck.userAcceptedDegradation
    } : {}),
    goal: bp.goal,
    nonGoals: bp.nonGoals,
    acceptanceCriteria: dedupeStrings(bp.acceptanceCriteria),
    workspaceMode: bp.workspaceMode,
    envGaps: bp.envCheck?.gaps || [],
    phases: (bp.phases || []).map((p) => ({
      id: p.id,
      title: p.title,
      ...(v2 && Array.isArray(p.requires) && p.requires.length > 0 ? { requires: p.requires } : {}),
      freeze: { sharedFiles: p.stages?.freeze?.sharedFiles || [], contracts: p.stages?.freeze?.contracts || [] },
      waves: (p.stages?.build?.waves || []).map((w) => ({
        id: w.id,
        slices: (w.slices || []).map((s) => ({
          id: s.id,
          ...(v2 && s.kind && s.kind !== 'implementation' ? { kind: s.kind } : {}),
          owner: s.owner,
          ...(s.transfer ? { transfer: s.transfer } : {}),
          tier: s.tier,
          ...(s.autoTier ? { autoTier: true, tierReason: s.tierReason } : {}),
          writeScopes: s.writeScopes,
          ...(v2 ? {
            inputs: s.inputs || [],
            producesContracts: s.producesContracts || [],
            requires: s.requires || [],
            resources: s.resources || [],
            ...(s.verifyResources?.length ? { verifyResources: s.verifyResources } : {}),
            ...(s.requireFinalAudit ? { requireFinalAudit: true } : {}),
            ...(typeof s.reviewGate === 'boolean' ? { reviewGate: s.reviewGate } : {})
          } : {}),
          dependsOn: s.dependsOn,
          verifyCmd: s.verifyCmd
        }))
      })),
      review: {
        strategy: p.stages?.review?.strategy,
        invariants: p.stages?.review?.invariants || [],
        requireCleanFinalAudit: Boolean(p.stages?.review?.requireCleanFinalAudit),
        ...(p.stages?.review?.finalAuditScope && p.stages.review.finalAuditScope !== 'slice_and_phase' ? { finalAuditScope: p.stages.review.finalAuditScope } : {}),
        ...(Number.isSafeInteger(p.stages?.review?.maxRepairRounds) && p.stages.review.maxRepairRounds !== DEFAULT_MAX_REPAIR_ROUNDS ? { maxRepairRounds: p.stages.review.maxRepairRounds } : {}),
        ...(Number.isSafeInteger(p.stages?.review?.hardRepairRounds) && p.stages.review.hardRepairRounds !== DEFAULT_HARD_REPAIR_ROUNDS ? { hardRepairRounds: p.stages.review.hardRepairRounds } : {})
      },
      verify: {
        mode: p.stages?.verify?.mode,
        entryPoints: p.stages?.verify?.entryPoints || [],
        scenarios: p.stages?.verify?.scenarios || [],
        ...(Array.isArray(p.stages?.verify?.flows) && p.stages.verify.flows.length > 0 ? { flows: p.stages.verify.flows } : {}),
        visualCheck: Boolean(p.stages?.verify?.visualCheck)
      },
      land: {
        regressionCmd: p.stages?.land?.regressionCmd || ''
      }
    }))
  };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex').slice(0, 16);
}

/**
 * 确定性蓝图体检器：
 * 1. 基础必填字段与 Phase 唯一性
 * 2. 同波次 writeScopes 精确碰撞与父子目录包含冲突检测
 * 3. DAG 依赖环、悬空引用与同波前后依赖冲突检测
 * 4. 工程模式 5 段（Freeze/Build/Review/Verify/Land）完整性与非空验收检查
 * 5. 自动识别需要人工拍板的条件（需求歧义/未决问题/真机环境缺口）
 */
function inspectRawPhaseReviewConfigs(phases, rawPhases) {
  const errors = [];
  const warnings = [];
  const validRawPhases = Array.isArray(rawPhases) ? rawPhases.filter((p) => p && typeof p === 'object') : [];
  for (let pIdx = 0; pIdx < phases.length; pIdx += 1) {
    const phase = phases[pIdx];
    const rawRev = validRawPhases[pIdx]?.stages?.review;
    if (!rawRev || typeof rawRev !== 'object') continue;
    if (rawRev.strategy !== undefined && rawRev.strategy !== null && String(rawRev.strategy).trim() !== '') {
      const sRaw = String(rawRev.strategy).trim().toLowerCase();
      if (!VALID_REVIEW_STRATEGIES.has(sRaw)) {
        warnings.push(`阶段 ${phase.id} 的 review.strategy "${String(rawRev.strategy).trim()}" 不被识别（合法值：single / dual / orthogonal），已回退 single`);
      }
    }
    if (rawRev.finalAuditScope !== undefined && rawRev.finalAuditScope !== null && String(rawRev.finalAuditScope).trim() !== '') {
      const aRaw = String(rawRev.finalAuditScope).trim().toLowerCase();
      if (!VALID_FINAL_AUDIT_SCOPES.has(aRaw)) {
        errors.push(`阶段 ${phase.id} 的 review.finalAuditScope 非法："${String(rawRev.finalAuditScope).trim()}"（合法值：slice_and_phase / phase_only）`);
      }
    }
    if (rawRev.maxRepairRounds !== undefined && rawRev.maxRepairRounds !== null && rawRev.maxRepairRounds !== '') {
      const mRaw = parseStrictInt(rawRev.maxRepairRounds);
      if (!Number.isSafeInteger(mRaw) || mRaw < 1 || mRaw > 20) {
        errors.push(`阶段 ${phase.id} 的 review.maxRepairRounds 须为 1–20 的整数（当前：${String(rawRev.maxRepairRounds)}）`);
      }
    }
    if (rawRev.hardRepairRounds !== undefined && rawRev.hardRepairRounds !== null && rawRev.hardRepairRounds !== '') {
      const hRaw = parseStrictInt(rawRev.hardRepairRounds);
      if (!Number.isSafeInteger(hRaw) || hRaw < 2 || hRaw > 30) {
        errors.push(`阶段 ${phase.id} 的 review.hardRepairRounds 须为 2–30 的整数（当前：${String(rawRev.hardRepairRounds)}）`);
      }
    }
  }
  return { errors, warnings };
}

const DOTNET_TEST_HEAD_RE = /\bdotnet\s+test\b/i;
const DOTNET_TEST_FILTER_RE = /--filter(?:\s+|=)(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/i;
const DOTNET_VALUE_FLAGS = new Set([
  '-c', '--configuration', '-f', '--framework', '-r', '--runtime', '-o', '--output',
  '--filter', '-v', '--verbosity', '-l', '--logger', '-s', '--settings',
  '-a', '--test-adapter-path', '--results-directory', '--diag', '--collect', '--blame-hang-timeout'
]);
const BROAD_DOTNET_FILTER_RE = /^Category!=(?:RealStack|Benchmark|Slow)(?:&Category!=(?:RealStack|Benchmark|Slow))*$/i;
const NON_DOTNET_SCOPE_RE = /(?:^|\/)(?:docs|frontend|apps|packages|web|ui|public|assets)\/|\.(?:md|txt|vue|tsx?|jsx?|mjs|cjs|css|scss|less|html?|svg|png|json|ya?ml)$/i;
const BACKEND_DIR_SCOPE_RE = /(?:^|\/)(?:backend|server|libs)\//i;

function extractUnquotedSegment(text, startIdx) {
  let quote = '';
  for (let i = startIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '\r' || ch === '\n') return text.slice(startIdx, i);
    if (ch === '&' && text[i + 1] === '&') return text.slice(startIdx, i);
  }
  return text.slice(startIdx);
}

function tokenizeShellArgs(tail) {
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(String(tail || ''))) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3] ?? '');
  }
  return tokens;
}

function extractDotnetPositionalTarget(tail) {
  const tokens = tokenizeShellArgs(tail);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok || tok === '--') break;
    if (tok.startsWith('-')) {
      const lower = tok.toLowerCase();
      if (!lower.includes('=') && DOTNET_VALUE_FLAGS.has(lower)) {
        i += 1; // 跳过该选项对应的参数值
      }
      continue;
    }
    return tok.replace(/\\/g, '/').replace(/^\.\//, '');
  }
  return '';
}

function extractTestCommandMeta(cmd) {
  const trimmed = String(cmd || '').trim();
  if (!trimmed) return null;
  const dm = DOTNET_TEST_HEAD_RE.exec(trimmed);
  if (dm) {
    const tail = extractUnquotedSegment(trimmed, dm.index + dm[0].length);
    const rawTarget = extractDotnetPositionalTarget(tail);
    const target = rawTarget ? `dotnet:${rawTarget.toLowerCase()}` : 'dotnet:default';
    const fm = DOTNET_TEST_FILTER_RE.exec(tail);
    const filterVal = fm ? (fm[1] || fm[2] || fm[3] || '').trim() : '';
    const isNarrow = Boolean(filterVal) && !BROAD_DOTNET_FILTER_RE.test(filterVal);
    return { runner: 'dotnet', target, rawTarget, isSln: /\.slnx?$/i.test(rawTarget), hasFilter: Boolean(filterVal), isNarrow, cmd: trimmed };
  }
  const jsM = /\b(?:npm|pnpm|yarn)\s+(?:--dir\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s+)?(?:run\s+)?(test(?::[^\s;&|]+)?)(?=$|[\s;&|])/i.exec(trimmed);
  if (jsM) {
    const dir = (jsM[1] || jsM[2] || jsM[3] || '.').replace(/\\/g, '/').toLowerCase();
    const scriptName = String(jsM[4] || 'test').toLowerCase();
    const filterM = /--filter\s+(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(trimmed);
    const hasPassThroughArgs = /\s--\s+\S/.test(trimmed);
    const isNarrow = Boolean(filterM) || scriptName.includes(':') || hasPassThroughArgs;
    return { runner: 'js', target: `js-test:${dir}:${scriptName}`, rawTarget: `${dir}:${scriptName}`, isSln: false, hasFilter: isNarrow, isNarrow, cmd: trimmed };
  }
  return null;
}

function validatePhaseTestCommands(phase, phaseSlices, bp, testTiersConfig, warnings) {
  const landCmd = String(phase?.stages?.land?.regressionCmd || '').trim();
  const landMeta = extractTestCommandMeta(landCmd);
  const allWriteScopes = phaseSlices.flatMap((s) => Array.isArray(s.writeScopes) ? s.writeScopes : []);

  // (1) 同阶段命令字面分叉检测（指向同一重型测试目标却命令字面不同，导致无法复用同快照回执）
  if (landCmd && landMeta && !landMeta.isNarrow) {
    const seenDivergent = new Set();
    const candidates = [
      ...phaseSlices.map((s) => ({ label: `切片 ${s.id} verifyCmd`, cmd: String(s.verifyCmd || '').trim() })),
      ...(phase?.stages?.verify?.entryPoints || []).map((cmd) => ({ label: 'verify.entryPoints', cmd: String(cmd || '').trim() })),
      ...(Array.isArray(bp?.requirements) ? bp.requirements.filter((r) => r?.phaseId === phase.id).map((r) => ({ label: `需求 ${r.id}`, cmd: String(r.command || '').trim() })) : [])
    ];
    for (const item of candidates) {
      if (!item.cmd || item.cmd === landCmd) continue;
      const meta = extractTestCommandMeta(item.cmd);
      if (meta && meta.target === landMeta.target && !meta.isNarrow) {
        const key = `${item.cmd}=>${landCmd}`;
        if (seenDivergent.has(key)) continue;
        seenDivergent.add(key);
        warnings.push(
          `阶段 ${phase.id} 的 ${item.label} 与 land.regressionCmd 指向同一测试目标（${landMeta.target}）但命令字面不同，无法命中同快照回执复用并将触发重复全量运行；建议统一字面命令或将切片 verifyCmd 收窄为 T0 定向测试`
        );
      }
    }
  }

  // (2) 跨阶段无关域全量检测（本阶段全部写范围未触及某域，land.regressionCmd 却挂载该域全量）
  if (landCmd && allWriteScopes.length > 0) {
    const t1Domains = testTiersConfig?.tiers?.t1?.domains || [];
    let matchedDomainWarn = false;
    for (const domain of t1Domains) {
      if (domain.command && (landCmd === domain.command || landCmd.includes(domain.command))) {
        const overlaps = checkWriteScopesConflict(allWriteScopes, domain.paths);
        if (overlaps.length === 0) {
          matchedDomainWarn = true;
          warnings.push(
            `阶段 ${phase.id} 全部切片写范围未触及「${domain.id}」域，但 land.regressionCmd 仍挂载该域全量测试（${domain.command}）；建议按本阶段实际改动域裁剪`
          );
        }
      }
    }
    if (!matchedDomainWarn && landMeta?.runner === 'dotnet' && !landMeta.isNarrow) {
      const touchesDotnet = allWriteScopes.some((scope) => {
        const norm = String(scope || '').replace(/\\/g, '/');
        if (/\.(?:cs|csproj|slnx?|props|targets|sql)$/i.test(norm)) return true;
        if (BACKEND_DIR_SCOPE_RE.test(norm)) return true;
        return !NON_DOTNET_SCOPE_RE.test(norm);
      });
      if (!touchesDotnet) {
        warnings.push(
          `阶段 ${phase.id} 写范围均未触及 .NET/后端代码，但 land.regressionCmd 仍执行 ${landMeta.target} 全量测试；若无后端变动，建议裁剪为本阶段受影响域验证以防重复空跑`
        );
      }
    }
  }

  // (3) 重型全量/专项命令越级挂到切片 verifyCmd 检测
  const t0Exists = Boolean(testTiersConfig?.tiers?.t0?.command || testTiersConfig?.tiers?.t0?.filterTemplate);
  const t1Cmd = testTiersConfig?.tiers?.t1?.command || '';
  const t2Cmds = Object.values(testTiersConfig?.tiers?.t2 || {}).map((x) => x.command).filter(Boolean);
  for (const slice of phaseSlices) {
    const vCmd = String(slice.verifyCmd || '').trim();
    if (!vCmd) continue;
    if (t2Cmds.includes(vCmd)) {
      warnings.push(
        `阶段 ${phase.id} 切片 ${slice.id} 的 verifyCmd 直接挂载了契约 T2 重型专项命令，建议下沉至阶段合流或按需专项验证，切片级保留 T0 定向测试`
      );
      continue;
    }
    if (t1Cmd && vCmd === t1Cmd && t0Exists && (phaseSlices.length > 1 || (landCmd && landCmd !== vCmd))) {
      warnings.push(
        `阶段 ${phase.id} 切片 ${slice.id} 的 verifyCmd 直接挂载了契约 T1 全量回归命令，建议切片级收窄为 T0 定向测试，全量回归统一收口至阶段 land.regressionCmd`
      );
      continue;
    }
    const vMeta = extractTestCommandMeta(vCmd);
    if (vMeta?.runner === 'dotnet' && vMeta.isSln && !vMeta.hasFilter && phaseSlices.length > 1) {
      warnings.push(
        `阶段 ${phase.id} 含 ${phaseSlices.length} 个切片，切片 ${slice.id} 的 verifyCmd 直接执行无过滤的解决方案全量测试（${vMeta.rawTarget}）；建议切片级改为 --filter 定向单测，全量收口至 land.regressionCmd`
      );
    }
  }
}

function inspectRawPhaseVerifyFlows(bp, phases, rawPhases) {
  const errors = [];
  const warnings = [];
  const validRawPhases = Array.isArray(rawPhases) ? rawPhases.filter((p) => p && typeof p === 'object') : [];
  for (let pIdx = 0; pIdx < phases.length; pIdx += 1) {
    const phase = phases[pIdx];
    const ver = phase.stages?.verify;
    const rawVer = validRawPhases[pIdx]?.stages?.verify;
    if (rawVer && rawVer.flows !== undefined && rawVer.flows !== null) {
      if (!Array.isArray(rawVer.flows)) {
        errors.push(`阶段 ${phase.id} 的 verify.flows 须为数组`);
        continue;
      }
      const seenIds = new Set();
      for (let fIdx = 0; fIdx < rawVer.flows.length; fIdx += 1) {
        const rf = rawVer.flows[fIdx];
        if (!rf || typeof rf !== 'object' || Array.isArray(rf)) {
          errors.push(`阶段 ${phase.id} 的 verify.flows[${fIdx}] 须为对象`);
          continue;
        }
        const fid = String(rf.id || '').trim();
        if (!fid || !SAFE_VERIFY_FLOW_ID_RE.test(fid)) {
          errors.push(`阶段 ${phase.id} 的 verify.flows[${fIdx}] 缺少合法稳定编号 id`);
        } else if (seenIds.has(fid)) {
          errors.push(`阶段 ${phase.id} 的 verify.flows 存在重复编号：${fid}`);
        } else {
          seenIds.add(fid);
        }
        if (rf.kind !== undefined && rf.kind !== null && String(rf.kind).trim() !== '') {
          const kRaw = String(rf.kind).trim().toLowerCase();
          if (!VALID_VERIFY_FLOW_KINDS.has(kRaw)) {
            errors.push(`阶段 ${phase.id} 的 verify.flows[${fid || fIdx}].kind 非法："${String(rf.kind).trim()}"（合法值：read / mutation / negative）`);
          }
        }
        const role = String(rf.role || '').trim();
        if (!role) {
          errors.push(`阶段 ${phase.id} 的 verify.flows[${fid || fIdx}] 缺少执行角色 role`);
        }
        const steps = Array.isArray(rf.steps)
          ? rf.steps.map((s) => String(s || '').trim()).filter(Boolean)
          : (typeof rf.steps === 'string' && rf.steps.trim() ? [rf.steps.trim()] : []);
        const note = String(rf.note || '').trim();
        if (steps.length === 0 && !/^n\/a\b/i.test(note)) {
          errors.push(`阶段 ${phase.id} 的 verify.flows[${fid || fIdx}] 缺少操作步骤 steps（不适用时须在 note 注明 N/A 及原因）`);
        }
        const kindNorm = String(rf.kind || 'read').trim().toLowerCase();
        if (kindNorm === 'mutation' && !Boolean(rf.persistCheck)) {
          warnings.push(`阶段 ${phase.id} 的写入业务流 ${fid || fIdx} 未开启 persistCheck；建议刷新或重登验证持久化回显（persistCheck: true）`);
        }
      }
    }

    if (bp.kind !== 'engineering' || !ver || ver.status === 'skipped' || ver.mode !== 'live') continue;
    const isFinalPhase = isFinalReviewPhase(bp, phase);
    if (!isFinalPhase && !ver.visualCheck) continue;

    const flows = Array.isArray(ver.flows) ? ver.flows : [];
    const scopePhases = (isFinalPhase && getBlueprintReviewScope(bp) === 'final_only') ? phases : [phase];
    const scopePaths = scopePhases.flatMap((p) => [
      ...(p.stages?.freeze?.sharedFiles || []),
      ...(p.stages?.build?.waves || []).flatMap((w) => (w.slices || []).flatMap((s) => s.writeScopes || []))
    ]);
    const contextText = [
      bp.goal,
      ...(bp.acceptanceCriteria || []),
      phase.title,
      ...(ver.entryPoints || []),
      ...(ver.scenarios || [])
    ].join('\n');

    const hasWebUiSurface = Boolean(ver.visualCheck) ||
      scopePaths.some((p) => VERIFY_WEB_UI_SCOPE_RE.test(p)) ||
      (ver.entryPoints || []).some((e) => VERIFY_WEB_UI_ENTRY_RE.test(e));
    if (!hasWebUiSurface) continue;

    const isReadOnlyExplicit = VERIFY_READONLY_EXPLICIT_RE.test(contextText) && !VERIFY_MUTATION_CONTEXT_RE.test(contextText);
    const hasMutationScope = !isReadOnlyExplicit && VERIFY_MUTATION_CONTEXT_RE.test(contextText);
    const hasAuthRoleScope = VERIFY_AUTH_ROLE_CONTEXT_RE.test(contextText);
    if (!hasMutationScope && !hasAuthRoleScope) continue;

    if (flows.length === 0) {
      warnings.push(`阶段 ${phase.id} 涉及 Web 表单写入或角色权限（live 实机验证），但 verify.flows 未声明结构化业务流清单；建议补齐含写入回显（mutation + persistCheck）、多角色清态重登与反向防呆（negative）的 verify.flows，避免实机验收流于单管理员只读巡检`);
      continue;
    }
    if (hasMutationScope && !flows.some((f) => f.kind === 'mutation')) {
      warnings.push(`阶段 ${phase.id} 涉及表单写入/状态流转，但 verify.flows 缺少 kind="mutation" 真实写入与刷新持久化回显用例`);
    }
    if (hasAuthRoleScope) {
      const distinctRoles = new Set(flows.map((f) => String(f.role || '').trim().toLowerCase()).filter(Boolean));
      if (distinctRoles.size < 2) {
        warnings.push(`阶段 ${phase.id} 涉及多角色权限/隔离，但 verify.flows 仅覆盖 ${distinctRoles.size} 个角色；建议至少覆盖高权管理与普通/受限角色清态重登对照`);
      }
    }
    if (!flows.some((f) => f.kind === 'negative')) {
      warnings.push(`阶段 ${phase.id} 的 verify.flows 缺少 kind="negative" 反向防呆/越权拦截用例，建议补充至少 1 条核心反向约束校验`);
    }
  }
  return { errors, warnings };
}

export function validateBlueprint(rawBp, { preflight = false, rawSource = null } = {}) {
  if (rawBp && typeof rawBp === 'object' && !Array.isArray(rawBp) && rawBp.version !== undefined && rawBp.version !== null) {
    const vNum = Number(rawBp.version);
    if (!Number.isInteger(vNum) || !SUPPORTED_BLUEPRINT_VERSIONS.includes(vNum)) {
      return {
        ok: false,
        errors: [`不支持的蓝图版本：${String(rawBp.version)}（当前仅支持 v1 / v2 / v3，禁止清洗覆盖）`],
        warnings: [],
        needsConfirmation: false,
        confirmationReasons: []
      };
    }
  }
  const bp = sanitizeBlueprint(rawBp);
  const errors = [];
  const warnings = [];
  const confirmationReasons = [];

  if (!bp) {
    return {
      ok: false,
      errors: ['蓝图对象无效或不是 JSON 对象'],
      warnings: [],
      needsConfirmation: false,
      confirmationReasons: []
    };
  }

  if (bp.version === 3) {
    if (bp.kind !== 'engineering' || requiresMigration(bp)) errors.push('v3 工程必须声明有效派工模式与验收协议版本 1');
    errors.push(...validateReadingPlan(bp), ...checkVerificationPolicy(bp));
    if (bp.acceptanceCriteria.length || bp.requirements.length) errors.push(...validateAcceptanceRequirements(bp));
  }
  if (!bp.goal) {
    errors.push('缺少顶层目标 goal');
  }
  if (bp.phases.length === 0) {
    errors.push('至少需要规划 1 个阶段（phases）');
  }

  if (bp.orchestration && (!['swarm', 'hybrid', 'subagent'].includes(bp.orchestration) || bp.kind !== 'engineering')) {
    errors.push('工程编排方式须为 swarm、hybrid 或 subagent');
  }
  const v2 = isV2Blueprint(bp);
  const phaseIdSet = new Set();
  const allSlicesById = new Map();
  const phaseOrder = new Map(bp.phases.map((p, i) => [p.id, i]));
  const testTiersLoaded = bp.workspaceRoot ? loadTestTiers(bp.workspaceRoot) : { valid: false, config: null };
  const testTiersConfig = testTiersLoaded.valid ? testTiersLoaded.config : null;
  if (rawSource && rawSource.reviewScope !== undefined && rawSource.reviewScope !== null && String(rawSource.reviewScope).trim() !== '') {
    const rs = String(rawSource.reviewScope).trim().toLowerCase();
    if (!VALID_REVIEW_SCOPES.has(rs)) {
      errors.push(`蓝图顶层 reviewScope 非法："${String(rawSource.reviewScope).trim()}"（合法值：final_only / per_phase）`);
    }
  }
  const rawPhases = Array.isArray(rawSource?.phases) ? rawSource.phases : (Array.isArray(rawBp?.phases) ? rawBp.phases : []);
  const rawReviewDiag = inspectRawPhaseReviewConfigs(bp.phases, rawPhases);
  errors.push(...rawReviewDiag.errors);
  warnings.push(...rawReviewDiag.warnings);
  const rawVerifyFlowDiag = inspectRawPhaseVerifyFlows(bp, bp.phases, rawPhases);
  errors.push(...rawVerifyFlowDiag.errors);
  warnings.push(...rawVerifyFlowDiag.warnings);

  for (let pIdx = 0; pIdx < bp.phases.length; pIdx += 1) {
    const phase = bp.phases[pIdx];
    if (phaseIdSet.has(phase.id)) {
      errors.push(`存在重复的阶段 ID：${phase.id}`);
    }
    phaseIdSet.add(phase.id);

    const waves = phase.stages.build.waves || [];
    const scopeUsageBySlice = [];

    for (let wIdx = 0; wIdx < waves.length; wIdx += 1) {
      const wave = waves[wIdx];
      const slices = wave.slices || [];
      if (slices.length > MAX_RECOMMENDED_SLICES_PER_WAVE) {
        warnings.push(`阶段 ${phase.id} 波次 ${wave.id} 包含 ${slices.length} 个切片（建议单波 2–4 路、不超过 ${MAX_RECOMMENDED_SLICES_PER_WAVE} 路）`);
      }

      const owners = new Set();
      for (const slice of slices) {
        if (bp.orchestration && !v2) {
          const name = slice.owner.toLowerCase();
          const ownerCheck = validateSwarmOwnerName(slice.owner, { orchestration: bp.orchestration });
          if (!ownerCheck.ok || owners.has(name)) {
            errors.push('同波实施者须唯一且符合命名规范：' + slice.id + (ownerCheck.error ? `（${ownerCheck.error}）` : ''));
          } else if (ownerCheck.warning) {
            warnings.push(`切片 ${slice.id} 的计划负责人 owner：${ownerCheck.warning}`);
          }
          owners.add(name);
        }
        if (allSlicesById.has(slice.id)) {
          errors.push(`存在重复的切片 ID：${slice.id}`);
        } else {
          allSlicesById.set(slice.id, { phaseId: phase.id, waveIdx: wIdx, slice });
        }

        if (bp.kind === 'engineering') {
          if (slice.writeScopes.length === 0) {
            errors.push(`阶段 ${phase.id} 切片 ${slice.id} 缺少文件所有权 writeScopes`);
          }
          if (bp.version === 3 && slice.verifyCmd && onlyInspection(slice.verifyCmd)) {
            // 旧图已完成的切片保留历史凭据；阶段仍须独立复核原凭据并执行真正的回归，不允许据此签发新切片。
            const historical = hasAcceptedSlice(bp, slice) && bp.runtime.sliceEvidence[slice.id].receiptRef;
            if (historical) warnings.push(`切片 ${slice.id} 已验收，原查询只作为历史记录，不能替代阶段回归`);
            else (preflight ? warnings : errors).push(`切片 ${slice.id} 的验收命令只查询状态或空成功，请用 revise 修订 verifyCmd`);
          }
          if (!slice.verifyCmd) {
            errors.push(`阶段 ${phase.id} 切片 ${slice.id} 缺少可机检验收标准 verifyCmd`);
          }
          if (slice.writeScopes.length > MAX_RECOMMENDED_FILES_PER_SLICE) {
            warnings.push(`阶段 ${phase.id} 切片 ${slice.id} 包含 ${slice.writeScopes.length} 条写入路径（建议拆分，避免单 worker 过载）`);
          } else if (bp.workspaceRoot) {
            const expanded = countExpandedScopeFiles(bp.workspaceRoot, slice.writeScopes);
            if (expanded.count > MAX_RECOMMENDED_EXPANDED_FILES_PER_SLICE) {
              warnings.push(`阶段 ${phase.id} 切片 ${slice.id} 的写范围实际覆盖 ${expanded.count}${expanded.capped ? '+' : ''} 个现有文件（超过建议上限 ${MAX_RECOMMENDED_EXPANDED_FILES_PER_SLICE}，建议按子域拆分为 4–8 文件的小切片以提升并行度与审查检出率）`);
            }
          }
          if (slice.kind !== 'freeze' && slice.verifyCmd && isCompileOnlyVerifyCmd(slice.verifyCmd)) {
            warnings.push(`阶段 ${phase.id} 切片 ${slice.id} 的 verifyCmd 仅执行编译/类型检查（无自动化测试）；高危业务/权限/状态机切片建议配套不变量单测或集成测试矩阵，避免过度依赖多轮静态人眼审查`);
          }
        }
        if (slice.writeScopes.length > 0) {
          scopeUsageBySlice.push({ waveId: wave.id, sliceId: slice.id, writeScopes: slice.writeScopes });
        }
      }

      // 同波次任意两切片 writeScopes 碰撞检测（v1 必查；v2 无序碰撞由全图校验覆盖，同波若无依赖也在此一并提示）
      if (!v2) {
        for (let i = 0; i < slices.length; i += 1) {
          for (let j = i + 1; j < slices.length; j += 1) {
            const conflicts = checkWriteScopesConflict(slices[i].writeScopes, slices[j].writeScopes);
            if (conflicts.length > 0) {
              const detail = conflicts.slice(0, 3).map((c) => `${c.scopeA} ∩ ${c.scopeB}`).join('，');
              errors.push(`阶段 ${phase.id} 同波次 ${wave.id} 切片 ${slices[i].id} 与 ${slices[j].id} 存在 writeScopes 重叠：${detail}`);
            }
          }
        }
      }
    }

    // 检查跨切片反复修改同一文件却未在 Wave 0 冻结（给提示性警告）
    if (bp.kind === 'engineering') {
      const frozenScopes = phase.stages.freeze.sharedFiles || [];
      if (!v2) {
        for (let i = 0; i < scopeUsageBySlice.length; i += 1) {
          for (let j = i + 1; j < scopeUsageBySlice.length; j += 1) {
            if (scopeUsageBySlice[i].waveId === scopeUsageBySlice[j].waveId) continue;
            const overlaps = checkWriteScopesConflict(
              scopeUsageBySlice[i].writeScopes,
              scopeUsageBySlice[j].writeScopes
            );
            for (const ov of overlaps) {
              const alreadyFrozen = matchPathToScopes(ov.scopeA, frozenScopes) || matchPathToScopes(ov.scopeB, frozenScopes);
              if (!alreadyFrozen) {
                warnings.push(`阶段 ${phase.id} 跨波次切片 ${scopeUsageBySlice[i].sliceId} 与 ${scopeUsageBySlice[j].sliceId} 共同涉及 ${ov.scopeA}，建议评估是否前置入 Wave 0（freeze.sharedFiles）`);
                break;
              }
            }
          }
        }
      }

      // 5 段完整性校验（工程模式）
      const totalSlices = waves.reduce((sum, w) => sum + (w.slices?.length || 0), 0);
      if (totalSlices === 0 && phase.stages.freeze.sharedFiles.length === 0) {
        errors.push(`阶段 ${phase.id} 既无 Wave 0 冻结项也无 build 实施切片`);
      }

      const rev = phase.stages.review;
      if (rev.status !== 'skipped' && rev.invariants.length === 0 && !rev.note) {
        errors.push(`阶段 ${phase.id} 的 review 段未声明必查不变量（invariants）或审查要点（note）`);
      }
      if (isFinalReviewPhase(bp, phase) && rev.status !== 'skipped' && rev.strategy === 'single' && (rev.requireCleanFinalAudit || totalSlices >= 3)) {
        warnings.push(`阶段 ${phase.id} 含高风险终审要求或 ${totalSlices} 个切片但 review.strategy=single；建议设为 orthogonal（首轮 2–3 正交专家并行盲审）并配合 finalAuditScope: "phase_only"，一次挖全缺陷并避免每片重复终审`);
      }

      const ver = phase.stages.verify;
      if (ver.status !== 'skipped') {
        if (ver.mode === 'live' && ver.entryPoints.length === 0 && ver.scenarios.length === 0 && !(ver.flows?.length)) {
          errors.push(`阶段 ${phase.id} 的 verify 段为 live 模式，但缺少真实入口（entryPoints）与验收场景（scenarios）`);
        }
        if (ver.mode === 'degraded' && !ver.degradedReason && !bp.envCheck.degradationPlan) {
          errors.push(`阶段 ${phase.id} 的 verify 段为 degraded 降级模式，但未写明降级原因（degradedReason）或降级预案`);
        }
        if (ver.mode === 'degraded' && !bp.envCheck.userAcceptedDegradation) {
          confirmationReasons.push(`阶段 ${phase.id} 实机验证处于降级模式（${ver.degradedReason || bp.envCheck.degradationPlan || '本机缺少真实依赖'}），开工前须与用户确认是否开启环境或同意降级方案`);
        }
      }

      const land = phase.stages.land;
      if (bp.version === 3 && onlyInspection(land.regressionCmd)) errors.push('阶段 ' + phase.id + ' 的回归命令没有实际验证');
      if (land.status !== 'skipped' && !land.regressionCmd) {
        errors.push(`阶段 ${phase.id} 的 land 段缺少全量回归验收命令（regressionCmd）`);
      }

      const phaseSlices = (phase.stages.build.waves || []).flatMap((w) => w.slices || []);
      validatePhaseTestCommands(phase, phaseSlices, bp, testTiersConfig, warnings);
    }
  }

  if (v2) {
    // v2 全图统一结构校验：跨阶段/跨波显式依赖合法，契约生产者唯一性、隐式阶段回边、同名并发认领与未声明共享写点全图检环
    const graphRes = validateBlueprintGraphV2(bp, { checkWriteScopesConflict });
    errors.push(...graphRes.errors);
    warnings.push(...graphRes.warnings);
  } else {
    // v1 传统 DAG 校验：悬空引用、同波次前后依赖、循环依赖
    for (const [sliceId, meta] of allSlicesById.entries()) {
      for (const depId of meta.slice.dependsOn) {
        const depMeta = allSlicesById.get(depId);
        if (!depMeta) {
          errors.push(`切片 ${sliceId} 依赖了不存在的切片 ID：${depId}`);
          continue;
        }
        if (bp.orchestration && phaseOrder.get(depMeta.phaseId) > phaseOrder.get(meta.phaseId)) {
          errors.push('切片不能依赖尚未开始的后续阶段：' + sliceId);
        }
        if (depMeta.phaseId === meta.phaseId && depMeta.waveIdx >= meta.waveIdx) {
          errors.push(`阶段 ${meta.phaseId} 切片 ${sliceId} 依赖 ${depId}，但两者处于同一或逆序波次（W${meta.waveIdx + 1} vs W${depMeta.waveIdx + 1}）`);
        }
      }
    }

    // 三色 DFS 检环
    const color = new Map(); // 0/undefined=未访问, 1=访问中, 2=已完成
    const stack = [];
    const visit = (id) => {
      color.set(id, 1);
      stack.push(id);
      const meta = allSlicesById.get(id);
      if (meta) {
        for (const depId of meta.slice.dependsOn) {
          if (!allSlicesById.has(depId)) continue;
          const c = color.get(depId) || 0;
          if (c === 1) {
            const cycleStart = stack.indexOf(depId);
            const cyclePath = [...stack.slice(cycleStart), depId].join(' -> ');
            errors.push(`切片依赖存在环路：${cyclePath}`);
          } else if (c === 0) {
            visit(depId);
          }
        }
      }
      stack.pop();
      color.set(id, 2);
    };
    for (const id of allSlicesById.keys()) {
      if (!color.get(id)) visit(id);
    }
  }

  // 触发人工确认的客观条件
  for (const r of bp.confirmationReasons) {
    confirmationReasons.push(r);
  }
  for (const q of bp.openQuestions) {
    confirmationReasons.push(`待澄清决策：${q}`);
  }
  if (bp.kind === 'engineering' && bp.envCheck.gaps.length > 0 && !bp.envCheck.userAcceptedDegradation) {
    confirmationReasons.push(`本机实机验证存在环境缺口：${bp.envCheck.gaps.join('、')}`);
  }

  const dedupedConfirm = dedupeStrings(confirmationReasons);
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    needsConfirmation: dedupedConfirm.length > 0,
    confirmationReasons: dedupedConfirm
  };
}

export function getWorkspaceBlueprintPath(workspaceRoot) {
  const root = String(workspaceRoot || '').trim();
  if (!root) return '';
  ensureRepoTiangongMigrated(root);
  return getRepoTiangongPath(root, 'blueprint');
}

export function bindBlueprintConversation(conversationId, workspaceRoot, { blueprintPath = '', dataDir, now = Date.now() } = {}) {
  if (!isSafeConversationId(conversationId)) return false;
  const resolvedPath = blueprintPath
    ? resolve(blueprintPath)
    : getWorkspaceBlueprintPath(workspaceRoot);
  if (!resolvedPath) return false;
  const resolvedWorkspace = workspaceRoot
    ? resolve(workspaceRoot)
    : dirname(dirname(resolvedPath));
  const plan = readBlueprint(resolvedPath);
  return markStateKey(`${conversationId}::blueprintBinding`, {
    ...(plan?.kind === 'engineering' ? { engineeringId: plan.id, generation: plan.runtime?.generation || 1,
      acceptanceVersion: plan.acceptanceVersion || 0 } : {}),
    workspaceRoot: resolvedWorkspace,
    blueprintPath: resolvedPath
  }, { dataDir, now });
}

export function clearBlueprintBinding(conversationId, { dataDir, now = Date.now() } = {}) {
  if (!isSafeConversationId(conversationId)) return false;
  return markStateKey(`${conversationId}::blueprintBinding`, {
    workspaceRoot: '',
    blueprintPath: '',
    cleared: true
  }, { dataDir, now });
}

export function getBlueprintBinding(conversationId, { dataDir, now = Date.now() } = {}) {
  if (!isSafeConversationId(conversationId)) return null;
  const rec = getStateKey(`${conversationId}::blueprintBinding`, { dataDir, now });
  if (!rec || rec.cleared || !rec.blueprintPath) return null;
  return {
    workspaceRoot: String(rec.workspaceRoot || ''),
    blueprintPath: String(rec.blueprintPath || ''),
    ...(rec.engineeringId ? { engineeringId: rec.engineeringId, generation: rec.generation, acceptanceVersion: rec.acceptanceVersion } : {})
  };
}

export function resolveWorkspaceHintFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (Array.isArray(payload.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      const clean = String(p || '').trim();
      if (clean) return clean;
    }
  }
  const ws = String(payload.workspaceRoot || '').trim();
  if (ws) return ws;
  return String(payload.cwd || '').trim();
}

export function resolveBlueprintPath(conversationId, {
  workspaceRoot = '',
  workspacePaths = [],
  cwd = '',
  blueprintPath = '',
  dataDir,
  now = Date.now()
} = {}) {
  if (blueprintPath && typeof blueprintPath === 'string') return resolve(blueprintPath);

  // 多工作区场景优先尊重当前会话已绑定的蓝图文件，防止误读 workspacePaths 首目录的无关蓝图
  const binding = getBlueprintBinding(conversationId, { dataDir, now });
  if (binding?.blueprintPath && existsSync(binding.blueprintPath)) {
    return binding.blueprintPath;
  }

  const candidates = [];
  if (Array.isArray(workspacePaths)) {
    for (const p of workspacePaths) {
      if (typeof p === 'string' && p.trim()) candidates.push(p.trim());
    }
  }
  if (typeof workspaceRoot === 'string' && workspaceRoot.trim()) candidates.push(workspaceRoot.trim());
  if (typeof cwd === 'string' && cwd.trim()) candidates.push(cwd.trim());

  for (const dir of candidates) {
    const candidate = getWorkspaceBlueprintPath(dir);
    if (candidate && existsSync(candidate)) return candidate;
  }

  if (binding?.blueprintPath) return binding.blueprintPath;
  if (candidates.length > 0) return getWorkspaceBlueprintPath(candidates[0]);
  return '';
}

export function readBlueprint(blueprintPath) {
  if (!blueprintPath || !existsSync(blueprintPath)) return null;
  try {
    return sanitizeBlueprint(readPlanJson(blueprintPath));
  } catch {
    return null;
  }
}

export function writeBlueprint(blueprintPath, bp) {
  const sanitized = sanitizeBlueprint(bp);
  if (!sanitized) throw new Error('无效的蓝图对象');
  withPlanFileLock(blueprintPath, (write) => write(sanitized));
  return sanitized;
}

/**
 * 锁内原子 Read-Modify-Write 更新蓝图，消除并发 advance / approve / close / handoff 竞态丢更新
 */
export function updateBlueprint(blueprintPath, updater, { allowPause = false } = {}) {
  let out = { updated: false, blueprint: null, meta: null };
  withPlanFileLock(blueprintPath, (write, old) => {
    const parsedOld = old ? JSON.parse(old) : null;
    if (parsedOld && parsedOld.version !== undefined && !SUPPORTED_BLUEPRINT_VERSIONS.includes(Number(parsedOld.version))) {
      out = {
        updated: false,
        blueprint: null,
        meta: { ok: false, code: 'UNSUPPORTED_VERSION', message: `不支持的蓝图版本：${parsedOld.version}，已保留原件禁止覆写` }
      };
      return;
    }
    const current = parsedOld ? sanitizeBlueprint(parsedOld) : null;
    if (parsedOld && (!current || (current.version === 3 && current.kind !== 'engineering'))) {
      out.meta = migrationRequired();
      return;
    }
    if (current?.kind === 'engineering') {
      if (requiresMigration(current)) {
        out.meta = migrationRequired();
        return;
      }
    }
    const res = updater(current);
    if (!res || !res.blueprint) {
      out = { updated: false, blueprint: current, meta: res?.meta ?? null };
      return;
    }
    const sanitized = sanitizeBlueprint(res.blueprint);
    if (!sanitized) {
      out = { updated: false, blueprint: current, meta: res?.meta ?? null };
      return;
    }
    write(sanitized);
    out = { updated: true, blueprint: sanitized, meta: res?.meta ?? null };
  });
  return out;
}

/**
 * 仅用于展示焦点的活跃阶段选择，不再承担派工、证据、提交和接力全局判断。
 */
export function getActiveBlueprintPhase(bp) {
  if (!bp || !Array.isArray(bp.phases) || bp.phases.length === 0) return null;
  const inProgress = bp.phases.find((p) => p.status === 'in_progress');
  if (inProgress) return inProgress;
  const firstPending = bp.phases.find((p) => p.status === 'pending');
  return firstPending || bp.phases[bp.phases.length - 1];
}

/**
 * 返回全图所有处于活跃/可推进态的阶段集合（支持跨阶段并行执行）
 */
export function getActiveBlueprintPhases(bp) {
  if (!bp || !Array.isArray(bp.phases) || bp.phases.length === 0) return [];
  if (isV2Blueprint(bp)) {
    const sched = evaluateBlueprintSchedule(bp, { checkWriteScopesConflict });
    const ids = new Set(sched.activePhaseIds);
    const list = bp.phases.filter((p) => ids.has(p.id));
    if (list.length > 0) return list;
  }
  const active = bp.phases.filter((p) => p.status === 'in_progress');
  if (active.length > 0) return active;
  const fallback = getActiveBlueprintPhase(bp);
  return fallback ? [fallback] : [];
}

export function findBlueprintSlice(bp, sliceId) {
  const cleanId = safeSignalIdentifier(sliceId);
  if (!bp || !Array.isArray(bp.phases) || !cleanId) return null;
  for (const phase of bp.phases) {
    for (const wave of (phase?.stages?.build?.waves || [])) {
      const slice = (wave?.slices || []).find((s) => s.id === cleanId);
      if (slice) return { phase, wave, slice };
    }
  }
  return null;
}

/**
 * 统一全图调度计算入口（CLI / Hook / 执行板 / Fleet 视图 / Sidecar 消费同一份结果）
 */
export function getBlueprintSchedule(bp, inputs) {
  if (!bp || typeof bp !== 'object') {
    return { ready: [], blocked: [], inProgress: [], inReview: [], accepted: [], skipped: [], activePhaseIds: [], activeResources: {}, globalBlockReason: '蓝图无效', isAllSlicesAccepted: false };
  }
  if (isV2Blueprint(bp) || requiresMigration(bp)) {
    const schedule = evaluateBlueprintSchedule(bp, { checkWriteScopesConflict });
    if (bp.kind === 'engineering') {
      if (!schedule.globalBlockReason && bp.approvalHash !== computeBlueprintHash(bp)) {
        schedule.globalBlockReason = '批准指纹不一致，先核对蓝图';
        schedule.batch = [];
      }
      if (inputs) applyDispatchPolicy(bp, schedule, inputs, checkWriteScopesConflict);
      schedule.report = engineeringReport(bp, schedule);
    }
    return schedule;
  }
  // v1 兼容包装：保持旧单阶段波次屏障语义不变，返回与 v2 同构的调度视图
  const readySlices = getLegacyV1DispatchWindow(bp);
  const readyIds = new Set(readySlices.map((s) => s.id));
  const phase = getActiveBlueprintPhase(bp);
  const all = bp.phases.flatMap((p) => (p.stages?.build?.waves || []).flatMap((w) => (w.slices || []).map((s) => ({ slice: s, phase: p, wave: w }))));
  const ready = [];
  const blocked = [];
  const inProgress = [];
  const accepted = [];
  const skipped = [];
  for (const { slice, phase: p, wave } of all) {
    const item = {
      id: slice.id, title: slice.title, kind: 'implementation', phaseId: p.id, phaseTitle: p.title,
      waveId: wave.id, owner: slice.owner, tier: slice.tier, writeScopes: slice.writeScopes || [],
      inputs: [], resources: [], producesContracts: [], verifyCmd: slice.verifyCmd || '', status: slice.status, slice
    };
    if (slice.status === 'completed') accepted.push(item);
    else if (slice.status === 'skipped') skipped.push(item);
    else if (slice.status === 'in_progress') inProgress.push(item);
    else if (readyIds.has(slice.id)) ready.push({ ...item, unblockCount: 0, remainingDepth: 0 });
    else blocked.push({ ...item, blockedBy: [{ kind: 'dependency', targets: slice.dependsOn || [], holders: [], reason: bp.paused ? '已暂停' : '等待前置波次或依赖完成', nextTrigger: '前置完成' }] });
  }
  return {
    ready,
    blocked,
    inProgress,
    inReview: [],
    accepted,
    skipped,
    activePhaseIds: phase ? [phase.id] : [],
    activeResources: {},
    globalBlockReason: bp.paused ? '蓝图已暂停派工' : (!['ready', 'executing'].includes(bp.status) ? `蓝图状态为 ${bp.status}` : ''),
    isAllSlicesAccepted: all.length > 0 && all.every(({ slice }) => slice.status === 'completed' || slice.status === 'skipped')
  };
}

function getLegacyV1DispatchWindow(bp) {
  const phase = getActiveBlueprintPhase(bp);
  if (requiresMigration(bp) || !bp?.orchestration || bp.paused || !['ready', 'executing'].includes(bp.status) ||
      phase?.stages.freeze.status !== 'completed' || !['pending', 'in_progress'].includes(phase.stages.build.status)) return [];
  const waves = phase.stages.build.waves;
  const all = bp.phases.flatMap(p => p.stages.build.waves.flatMap(w => w.slices));
  const completed = new Set(all.filter(s => s.status === 'completed').map(s => s.id));
  const active = waves.flatMap(w => w.slices.filter(s => s.status === 'in_progress'));
  const waiting = [];
  const ready = [];
  for (const wave of waves) {
    const pending = wave.slices.filter(s => s.status === 'pending');
    for (const slice of pending) {
      if (slice.dependsOn.some(id => !completed.has(id)) || (!slice.dependsOn.length && waiting.length)) continue;
      const conflicts = other => other.owner === slice.owner || checkWriteScopesConflict(other.writeScopes, slice.writeScopes).length;
      if (!waiting.some(conflicts) && !active.some(conflicts)) ready.push(slice);
    }
    waiting.push(...wave.slices.filter(s => s.status === 'pending' || s.status === 'in_progress'));
  }
  return ready;
}

// Hook 与 CLI 使用同一个宿主取证入口；普通未接管会话不运行 Git 或遍历成员。
// 多阶段并行下核验全部已启动或未完结阶段，不再只查单个 activePhase。
export function inspectBlueprintDelivery(payload, ctx, stage) {
  const id = payload?.conversationId;
  if (!id || (payload.rootConversationId && id !== payload.rootConversationId)) return null;
  const hint = resolveWorkspaceHintFromPayload(payload);
  const binding = getBlueprintBinding(id, ctx);
  if (!hint && !binding) return null;
  const bp = readBlueprint(resolveBlueprintPath(id, { ...ctx, workspaceRoot: hint }));
  if (binding?.engineeringId && (!bp || bp.kind !== 'engineering' || binding.engineeringId !== bp.id)) return migrationRequired();
  if (!bp || bp.kind !== 'engineering' || bp.activeConversationId !== id || bp.status === 'abandoned') return null;
  const roots = payload.workspacePaths?.length ? payload.workspacePaths : [hint];
  if (hint && !roots.some(r => !relative(r, bp.workspaceRoot))) return null;
  if (bp.status === 'completed') {
    const [current] = readConversationSummaries({ conversationIds: [id], appDataDir: ctx.appDataDir });
    if (current?.lastUserInputMs > bp.updatedAt) return null;
  }
  if (requiresMigration(bp)) return migrationRequired();
  if (bp.status === 'completed' && bp.phases.some(p => !hasLandedPhase(bp, p))) return { ok:false, message:'阶段完成标记缺少对应的验收凭据' };
  if (isV2Blueprint(bp)) {
    // 尚未实质开工（draft / needs_confirmation / 刚 init 未启动任何切片）或用户主动暂停时，不应在 Stop/非相关提交误拦
    if (bp.status === 'draft' || bp.status === 'needs_confirmation') return stage === 'stop' ? null : migrationRequired();
    if (bp.paused && stage === 'stop') return null;
    const anySliceStarted = bp.phases.some(p =>
      p.stages.build.waves.some(w => w.slices.some(s => s.status !== 'pending'))
    );
    const anyAttemptStarted = Array.isArray(bp.runtime?.attempts) && bp.runtime.attempts.length > 0;
    if (bp.status === 'ready' && !anySliceStarted && !anyAttemptStarted) return null;
    if (bp.paused || !['executing', 'completed'].includes(bp.status) || bp.approvalHash !== computeBlueprintHash(bp)) {
      return { ok: false, message: '工程尚未完成当前版本的独立审查和验证' };
    }
    const phasesToCheck = bp.status === 'completed'
      ? bp.phases.filter(p => p.status !== 'skipped')
      : (() => {
          const active = bp.phases.filter(p =>
            p.status !== 'completed' && p.status !== 'skipped' &&
            (p.status === 'in_progress' || p.stages.build.waves.some(w => w.slices.some(s => s.status !== 'pending')))
          );
          // 跨阶段并行期间执行 git commit 收口先验完阶段时，只核验已过 review+verify 待 land 的阶段，不因并发在途的另一阶段死锁
          const phaseReviewDone = (p) =>
            p.stages.review.status === 'completed' ||
            (p.stages.review.status === 'skipped' && getBlueprintReviewScope(bp) === 'final_only' && !isFinalReviewPhase(bp, p));
          if (stage === 'land') {
            const readyToLand = active.filter(p =>
              phaseReviewDone(p) &&
              p.stages.verify.status === 'completed' &&
              p.stages.land.status !== 'completed'
            );
            if (readyToLand.length > 0) return readyToLand;
          }
          return active;
        })();
    if (phasesToCheck.length === 0) return { ok: false, message: '工程尚未完成当前版本的独立审查和验证' };
    const checkStage = stage === 'stop' ? 'land' : stage;
    for (const phase of phasesToCheck) {
      const reviewDone = phase.stages.review.status === 'completed' ||
        (phase.stages.review.status === 'skipped' && getBlueprintReviewScope(bp) === 'final_only' && !isFinalReviewPhase(bp, phase));
      if (phase.stages.verify.status !== 'completed' || !reviewDone) {
        return { ok: false, message: `阶段 ${phase.id} 尚未完成当前版本的独立审查和验证` };
      }
      if (phase.stages.build.waves.some(w => w.slices.some(s => !hasAcceptedSlice(bp,s)))) return {ok:false,message:'切片待复核：' + phase.id};
      const current = verifyStoredDelivery(bp, { ...ctx, match: matchPathToScopes, phaseId:phase.id });
      if (!current.ok) return current;
      const proof = checkBlueprintDelivery(bp, phase, checkStage, { ...ctx, match: matchPathToScopes });
      if (!proof.ok) return proof;
    }
    return { ok: true };
  }
  if (bp.paused || !['executing', 'completed'].includes(bp.status) || bp.approvalHash !== computeBlueprintHash(bp)) {
    return { ok: false, message: '工程尚未完成当前版本的独立审查和验证' };
  }
  const phase = getActiveBlueprintPhase(bp);
  const phaseReviewDone = phase && (phase.stages.review.status === 'completed' ||
    (phase.stages.review.status === 'skipped' && getBlueprintReviewScope(bp) === 'final_only' && !isFinalReviewPhase(bp, phase)));
  if (!phase || phase.stages.verify.status !== 'completed' || !phaseReviewDone) {
    return { ok: false, message: '工程尚未完成当前版本的独立审查和验证' };
  }
  return checkBlueprintDelivery(bp, phase, stage === 'stop' ? 'land' : stage, { ...ctx, match: matchPathToScopes });
}

// 波次仅在没有声明依赖时作为保守屏障。v2 全图按显式依赖/契约/资源/互斥计算就绪集合，允许跨阶段并行。
export function getBlueprintDispatchWindow(bp) {
  if (!bp || bp.paused || !['ready', 'executing'].includes(bp.status)) return [];
  if (isV2Blueprint(bp)) {
    return evaluateBlueprintSchedule(bp, { checkWriteScopesConflict }).ready.map((item) => item.slice);
  }
  return getLegacyV1DispatchWindow(bp);
}

function formatStageTag(status) {
  if (status === '待核实') return '[待核实]';
  if (status === 'completed') return '[DONE]';
  if (status === 'in_progress') return '[RUN]';
  if (status === 'skipped') return '[SKIP]';
  return '[TODO]';
}

/**
 * 将结构化蓝图确定性渲染为可读的 .tiangong/execution-board.md（供人工审阅、抗压缩与 /handoff 复用）
 */
export function renderExecutionBoardMarkdown(bp, opts = {}) {
  const rawBp = bp;
  const options = opts && typeof opts === 'object' ? opts : {};
  const repairDigest = (options.repairDigest && typeof options.repairDigest === 'object' && Array.isArray(options.repairDigest.slices))
    ? options.repairDigest
    : getBlueprintRepairDigest(rawBp, {
        dataDir: options.dataDir,
        now: options.now,
        privateAuditsBySlice: options.privateAuditsBySlice,
        maxSlices: options.maxSlices,
        maxEntriesPerSlice: options.maxEntriesPerSlice
      });
  const repairDigestLines = repairDigest?.slices?.length > 0
    ? formatRepairDigestLines(repairDigest)
    : [];
  bp = cleanPlanRecord(structuredClone(rawBp));
  const lines = [];
  const title = bp.projectTitle || 'Swarm 工程施工板';
  lines.push(`# ${title} · 执行板`);
  lines.push('');
  lines.push(`- 蓝图 ID：\`${bp.id}\`（版本：\`v${bp.version || 1}\`，类型：\`${bp.kind}\`，状态：\`${bp.status}\`）`);
  lines.push(`- 总目标：${bp.goal}`);
  if (requiresMigration(bp)) lines.push('- 旧工程：状态仅作历史记录，迁移核实前不能作为验收依据。');
  if (bp.orchestration) {
    const lockTag = isV2Blueprint(bp) && bp.runtime?.coordinatorWriteLocked ? '，主规划禁写业务代码已锁定' : '';
    const scopeTag = getBlueprintReviewScope(bp) === 'final_only' ? '，审查作用域：final_only（底座契约轻审 + 业务切片机检直通 + 最终分片总审）' : '';
    lines.push(`- 编排：${bp.orchestration}（${bp.routingReason || '未说明'}）${bp.paused ? '，暂停派工' : ''}${lockTag}${scopeTag}`);
  }
  const schedule = getBlueprintSchedule(bp);
  if (schedule.report) {
    lines.push('- 计划快照：批次为依赖图候选，实际并发、异常和复核范围以当前 status 为准。');
    lines.push(...schedule.report.lines.map(s => '- ' + s));
    if (schedule.suggestions.length) {
      lines.push('- 完整拆分建议（须预演并批准）：');
      for (const s of schedule.suggestions) lines.push('  - ' + s.summary);
    }
    // 仅调整板上的展示副本，历史自报或失效记录不得在明细又变成绿色通过。
    const reviewing = new Set(schedule.inReview.map(item => item.id));
    for (const p of bp.phases) {
      const state = schedule.report.phaseStates.find(s => s.id === p.id);
      if (!state.landed && p.status === 'completed') p.status = '待核实';
      for (const [stage, ok] of [['review', state.reviewed], ['verify', state.verified], ['land', state.landed]]) {
        if (!ok && p.stages[stage].status === 'completed') p.stages[stage].status = '待核实';
      }
      if (!state.reviewed) p.stages.review.cleanZero = false;
      if (requiresMigration(bp) && p.stages.freeze.status === 'completed') p.stages.freeze.status = '待核实';
      if (p.stages.build.status === 'completed' && !p.stages.build.waves.every(w => w.slices.every(s => hasAcceptedSlice(bp, s)))) {
        p.stages.build.status = '待核实';
      }
      for (const w of p.stages.build.waves) for (const s of w.slices) {
        if (reviewing.has(s.id) && s.status !== 'in_review') s.status = '待核实';
      }
    }
    for (const s of schedule.deferred) lines.push('- 同批暂缓 ' + s.id + '：' + s.reason + '；' + s.nextTrigger);
  } else if (schedule.ready.length) {
    lines.push('- 依赖满足、写范围互斥：' + schedule.ready.map(s => `${s.id} → ${s.owner}${isV2Blueprint(bp) ? ` [${s.phaseId}]` : ''}`).join('；'));
  }
  if (isV2Blueprint(bp)) {
    if (schedule.inProgress.length) {
      lines.push('- 正在实施/修复：' + schedule.inProgress.map(s => `${s.id} (${s.owner}, ${s.phaseId})`).join('；'));
    }
    if (schedule.inReview.length) {
      const needReviewItems = schedule.inReview.filter(s => sliceRequiresReview(bp, s.slice));
      const fastTrackItems = schedule.inReview.filter(s => !sliceRequiresReview(bp, s.slice));
      if (needReviewItems.length) {
        lines.push('- 待独立审改/复核：' + needReviewItems.map(s => `${s.id}${bp.runtime?.sliceEvidence?.[s.id]?.invalidated ? '[已失效待重审]' : ''} (${s.phaseId})`).join('；'));
      }
      if (fastTrackItems.length) {
        lines.push('- 待机检验收（免逐片审）：' + fastTrackItems.map(s => `${s.id}${bp.runtime?.sliceEvidence?.[s.id]?.invalidated ? '[已失效待重审]' : ''} (${s.phaseId})`).join('；'));
      }
    }
    const blockedPreview = schedule.blocked.slice(0, 6);
    if (blockedPreview.length) {
      lines.push('- 等待原因：' + blockedPreview.map(s => `${s.id} ← ${s.blockedBy?.[0]?.reason || '等待条件'}`).join('；'));
    }
    const resKeys = Object.keys(schedule.activeResources || {});
    if (resKeys.length) {
      lines.push('- 占用资源锁：' + resKeys.map(k => `${k} (${schedule.activeResources[k].holderId})`).join('、'));
    }
    const frozenContracts = Object.entries(bp.runtime?.contracts || {}).filter(([, c]) => c?.status === 'frozen' && !c.invalidated);
    if (frozenContracts.length) {
      lines.push('- 已冻结契约：' + frozenContracts.map(([cid, c]) => `${cid} (${String(c.versionDigest || '').slice(0, 8)})`).join('、'));
    }
  }
  if (bp.nonGoals.length > 0) {
    lines.push(`- 明确不做：${bp.nonGoals.join('；')}`);
  }
  const cycleState = bp.runtime?.cycle?.state || (bp.paused ? 'paused' : 'running');
  const cycleCount = Number(bp.runtime?.cycle?.cycleCount || 0);
  const reviewScope = getBlueprintReviewScope(bp);
  const orchPrefix = bp.kind === 'engineering'
    ? `编排模式：\`${bp.orchestration || (Number(bp.version || 1) < 3 ? 'swarm' : 'subagent')}\`；评审范围：\`${reviewScope}\`；`
    : '';
  lines.push(`- ${orchPrefix}工作区模式：\`${bp.workspaceMode}\`；自动换脑状态：\`${cycleState}\`（已换脑 ${cycleCount} 轮）`);
  if (bp.charterFiles.length > 0) {
    lines.push(`- 固定宪章：${bp.charterFiles.map((f) => `\`${f}\``).join('、')}`);
  }
  if (bp.confirmationReasons.length > 0 && bp.status === 'needs_confirmation') {
    lines.push(`- 待确认阻塞项：${bp.confirmationReasons.join('；')}`);
  }
  lines.push('');

  for (const phase of bp.phases) {
    if (!phase.checkpoint) continue;
    const { digest, repairs, authors, reviewers } = phase.checkpoint;
    lines.push(`- ${phase.id} 验收快照：${digest}；返修版本 ${repairs}；核实作者 ${authors.length}、独立审查 ${reviewers.length}。`);
  }
  for (const requirement of bp.requirements || []) {
    const ev = bp.runtime?.phaseEvidence?.[requirement.phaseId];
    const item = schedule.report?.requirements.find(c => c.id === requirement.id);
    const status = requirement.scope === 'production' ? '生产单列，须独立授权核验' :
      ev?.invalidated ? '已过期' : item?.status === 'passed' ? '已核实' : '待核实';
    lines.push('- ' + requirement.id + ' · ' + requirement.phaseId + '/' + requirement.sliceId + ' · ' + status + ' · ' + requirement.source);
  }
  const acceptanceCriteria = dedupeStrings(bp?.acceptanceCriteria);
  if (acceptanceCriteria.length > 0) {
    lines.push('## 原始验收锚点（不可漂移）');
    for (const criterion of acceptanceCriteria) {
      const mapped = (bp.requirements || []).filter(r => r.criterionIndex === acceptanceCriteria.indexOf(criterion));
      const done = mapped.length && mapped.every(r => {
        return schedule.report?.requirements.some(c => c.id === r.id && c.status === 'passed');
      });
      lines.push(`- [${done ? 'x' : ' '}] ${criterion}`);
    }
    lines.push('');
  }

  lines.push('## 环境预核查');
  lines.push(`- 已核查：${bp.envCheck.checked ? '是' : '否'}`);
  if (bp.envCheck.available.length > 0) {
    lines.push(`- 可用真机环境：${bp.envCheck.available.join('、')}`);
  }
  if (bp.envCheck.gaps.length > 0) {
    lines.push(`- 环境缺口：${bp.envCheck.gaps.join('、')}`);
    if (bp.envCheck.degradationPlan) {
      lines.push(`- 降级验证预案：${bp.envCheck.degradationPlan}`);
    }
  }
  lines.push('');

  lines.push('## 阶段五段闭环总览');
  lines.push('| Phase | 名称 | 状态 | Freeze | Build | Review | Verify | Land | 基线提交 |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const p of bp.phases) {
    const st = p.stages;
    lines.push(
      `| ${p.id} | ${p.title} | ${p.status} | ${formatStageTag(st.freeze.status)} | ${formatStageTag(st.build.status)} | ${formatStageTag(st.review.status)} | ${formatStageTag(st.verify.status)} | ${formatStageTag(st.land.status)} | ${p.baselineCommit || st.land.commitHash || '-'} |`
    );
  }
  lines.push('');

  if (repairDigestLines.length > 0) {
    lines.push('## 返修排障摘要');
    lines.push(...repairDigestLines);
    lines.push('');
  }

  for (const p of bp.phases) {
    lines.push(`## ${p.id}：${p.title}（${p.status}）`);
    const st = p.stages;
    if (st.freeze.sharedFiles.length > 0 || st.freeze.contracts.length > 0) {
      lines.push(`- **Wave 0 Freeze** ${formatStageTag(st.freeze.status)}：共享文件 ${st.freeze.sharedFiles.map((f) => `\`${f}\``).join('、') || '无'}；契约：${st.freeze.contracts.join('；') || '无'}`);
    }
    if (st.build.waves.length > 0) {
      lines.push('');
      lines.push('| 波次 | 切片 | 负责人 | 档位 | 文件所有权 | 依赖 | 机检验收 | 状态 |');
      lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
      for (const w of st.build.waves) {
        for (const s of w.slices) {
          const reviewTag = getBlueprintReviewScope(bp) === 'final_only'
            ? (sliceRequiresReview(bp, s) ? '（契约轻审）' : '（免逐片审）')
            : '';
          lines.push(
            `| ${w.id} | ${s.id}: ${s.title}${reviewTag} | ${s.owner || '-'}${s.transfer ? '（接替 ' + s.transfer.from + '）' : ''} | ${s.tier}${s.autoTier ? '（自动：' + s.tierReason + '）' : ''} | ${s.writeScopes.map((x) => `\`${x}\``).join(', ') || '-'} | ${[...s.dependsOn, ...(s.requires || []), ...(s.kind === 'freeze' ? [] : p.requires || [])].join(', ') || '-'} | ${s.verifyCmd ? `\`${s.verifyCmd}\`` : '-'} | ${s.status} |`
          );
        }
      }
      lines.push('');
    }
    lines.push(`- **Review** ${formatStageTag(st.review.status)}：策略 \`${st.review.strategy}\`${st.review.finalAuditScope === 'phase_only' ? '，终审作用域 `phase_only`' : ''}${Number.isSafeInteger(st.review.maxRepairRounds) ? `，返修熔断 ${st.review.maxRepairRounds} 轮` : ''}，已审 ${st.review.rounds} 轮，清零=${st.review.cleanZero ? '是' : '否'}${st.review.invariants.length ? `；必查不变量：${st.review.invariants.join('；')}` : ''}`);
    lines.push(`- **Verify** ${formatStageTag(st.verify.status)}：模式 \`${st.verify.mode}\`${st.verify.entryPoints.length ? `，入口：${st.verify.entryPoints.join('、')}` : ''}${st.verify.scenarios.length ? `，场景：${st.verify.scenarios.join('；')}` : ''}${st.verify.degradedReason ? `，降级说明：${st.verify.degradedReason}` : ''}${st.verify.evidence ? `，实证：${st.verify.evidence}` : ''}`);
    if (Array.isArray(st.verify.flows) && st.verify.flows.length > 0) {
      lines.push(`  - 业务流清单（verify.flows）：${st.verify.flows.map((f) => `${f.id}[${f.kind}/${f.role}${f.persistCheck ? '/persist' : ''}${f.note ? `·${f.note}` : ''}]`).join('；')}`);
    }
    lines.push(`- **Land** ${formatStageTag(st.land.status)}：全量回归 \`${st.land.regressionCmd || '-'}\`${st.land.commitHash ? `，基线 \`${st.land.commitHash}\`` : ''}`);
    lines.push('');
  }

  return redactCredentialText(lines.join('\n')).trimEnd() + '\n';
}

export function syncExecutionBoardFile(bp, opts = {}) {
  if (!bp || !bp.workspaceRoot) return '';
  const rootAbs = resolve(requirePlanTarget(bp.workspaceRoot));
  requirePlanTarget(bp.boardFile);
  const candidate = resolve(rootAbs, bp.boardFile || DEFAULT_BOARD_REL_PATH);
  const rel = relative(rootAbs, candidate);
  // 严禁 boardFile 路径穿越越出工作区根目录；越界安全回退默认交接板路径
  const boardPath = (!rel || rel.startsWith('..') || isAbsolute(rel))
    ? resolve(rootAbs, DEFAULT_BOARD_REL_PATH)
    : candidate;
  const content = renderExecutionBoardMarkdown(bp, opts);
  withPlanFileLock(boardPath, (write) => write(content), rootAbs);
  return boardPath;
}

/**
 * 初始化全链路蓝图：体检 -> 决定 ready / needs_confirmation -> 落盘 -> 渲染执行板 -> 登记活跃工程表
 */
// 在计划锁释放后刷新整组证据，避免返修、放弃和迟到写入继续影响下次决策。
export function refreshBlueprintExperience(bp, {dataDir, now = Date.now()} = {}) {
  if (bp?.kind === 'engineering' && bp.version === 3) observeEngineeringExperience(bp, { dataDir, now });
}

export function initBlueprint(rawInput, {
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  requireApproval = false,
  saveDraftOnError = false,
  dataDir,
  appDataDir,
  now = Date.now()
} = {}) {
  const resolvedWorkspace = resolve(requirePlanTarget(workspaceRoot || rawInput?.workspaceRoot || process.cwd()));
  requirePlanTarget(blueprintPath);
  const targetPath = blueprintPath ? resolve(blueprintPath) : getWorkspaceBlueprintPath(resolvedWorkspace);
  const projectTitle = String(rawInput?.projectTitle || '').trim()
    || resolvedWorkspace.split(/[\\/]/).filter(Boolean).pop()
    || 'Swarm 工程任务';

  if (rawInput && typeof rawInput === 'object' && rawInput.version !== undefined && !SUPPORTED_BLUEPRINT_VERSIONS.includes(Number(rawInput.version))) {
    return {
      ok: false,
      code: 'UNSUPPORTED_VERSION',
      message: `不支持的蓝图版本：${rawInput.version}（仅支持 v1 / v2 / v3）`
    };
  }
  const base = sanitizeBlueprint({
    ...rawInput,
    workspaceRoot: resolvedWorkspace,
    projectTitle,
    activeConversationId: conversationId || rawInput?.activeConversationId || '',
    createdAt: rawInput?.createdAt || now,
    updatedAt: now
  });

  const explicitOrchestration = Boolean(String(rawInput?.orchestration || '').trim());
  const originalBaseVersion = Number(base?.version || 1);
  if (!base) return { ok: false, code: 'VALIDATION_FAILED', message: '无效蓝图' };
  if (base.kind === 'engineering') {
    if (!conversationId) return missingConversationError();
    if (!isSafeConversationId(conversationId)) return ownerError();
    if (rawInput?.acceptanceVersion !== undefined && rawInput.acceptanceVersion !== 1) return migrationRequired();
    if (base.version === 1) expandLegacyDependencies(base);
    base.version = BLUEPRINT_VERSION;
    base.acceptanceVersion = 1;
    base.requirements = Array.isArray(rawInput.requirements) ? structuredClone(rawInput.requirements) : [];
    base.routingReason ??= '';
    base.paused = false;
  }

  const experience = base.phases.some(p => p.stages.build.waves.some(w => w.slices.some(s => s.autoTier)))
    ? readEngineeringExperience(base, {dataDir, now}) : null;
  // 在同一把计划锁内检查归属、联动接力并落盘，防止两条并发 init 都读到空计划。
  return withPlanFileLock(targetPath, (write, old) => {
    const parsedOld = old ? JSON.parse(old) : null;
    if (parsedOld && parsedOld.version !== undefined && !SUPPORTED_BLUEPRINT_VERSIONS.includes(Number(parsedOld.version))) {
      return { ok: false, code: 'UNSUPPORTED_VERSION', message: `现有蓝图版本不受支持（v${parsedOld.version}），禁止清洗覆盖` };
    }
    const prev = parsedOld ? sanitizeBlueprint(parsedOld) : null;
    if (old && !prev) return { ok: false, code: 'BLUEPRINT_CORRUPTED' };
    if (base.kind === 'engineering') {
      const ongoing = prev && !['completed','abandoned','draft'].includes(prev.status) && prev.activeConversationId === conversationId;
      // 未显式传 orchestration 时：同根续接保留原编排；旧 v1/v2 兼容落 swarm；新 v3 仅当前会话已处于活跃 Swarm 才落 swarm，否则默认 subagent
      if (!explicitOrchestration) {
        if (ongoing && prev?.orchestration) {
          base.orchestration = prev.orchestration;
        } else if (originalBaseVersion < 3) {
          base.orchestration = 'swarm';
        } else {
          const swInfo = conversationId ? inspectSwarmBusinessWorkers(conversationId, { appDataDir }) : null;
          const activeSwarm = Boolean(swInfo?.hasSwarm && !swInfo?.unknown && swInfo?.swarmActiveWorkers > 0);
          base.orchestration = activeSwarm ? 'swarm' : 'subagent';
        }
      }
      resolvePlannedTiers(base, experience, ongoing ? prev : null);
      // 须在幂等哈希比对前确定默认 reviewScope：新建工程默认 final_only；同根续接既有 per_phase 蓝图保留既有口径
      if (!rawInput?.reviewScope) {
        if (ongoing && getBlueprintReviewScope(prev) === 'per_phase') {
          delete base.reviewScope;
        } else {
          base.reviewScope = 'final_only';
        }
      }
    }
    const bound = getBlueprintBinding(conversationId, {dataDir,now});
    if (bound?.engineeringId && (!prev || prev.kind !== 'engineering' || prev.id !== bound.engineeringId ||
        (prev.status === 'completed' && prev.phases.some(p => !hasLandedPhase(prev,p))))) return ownerError();
    if (prev && !['completed', 'abandoned'].includes(prev.status)) {
      if (prev.activeConversationId && prev.activeConversationId !== conversationId) return ownerError();
      if (requiresMigration(prev)) return migrationRequired();
      if (prev.runtime?.cycle?.state === 'awaiting_fresh_session' && prev.runtime?.cycle?.spawning) return ownerError();
      if (prev.orchestration && prev.status !== 'draft') {
        const previousHash = computeBlueprintHash(prev);
        const rawReviewErrs = inspectRawPhaseReviewConfigs(base.phases, Array.isArray(rawInput?.phases) ? rawInput.phases : []).errors;
        if (base.openQuestions.join('\0') !== prev.openQuestions.join('\0')) return ownerError();
        if (rawReviewErrs.length === 0 && computeBlueprintHash(base) === previousHash) {
          return { ok: true, status: prev.status, blueprint: prev, blueprintPath: targetPath,
            boardPath: syncExecutionBoardFile(prev, { dataDir, now }), needsConfirmation: prev.status === 'needs_confirmation',
            validation: validateBlueprint(prev, { rawSource: rawInput }), resumed: true };
        }
        // 仅开工前允许同根追加验收锚点，不能借重新初始化降级、撤销审批或覆盖在途人员。
        const amended = { ...base, orchestration: base.orchestration || prev.orchestration,
          routingReason: base.routingReason ?? prev.routingReason, acceptanceCriteria: prev.acceptanceCriteria,
          requirements: base.requirements.filter(r => r?.criterionIndex < prev.acceptanceCriteria.length) };
        if (prev.status !== 'ready' || prev.paused || prev.approvalHash !== previousHash ||
            base.acceptanceCriteria.length <= prev.acceptanceCriteria.length ||
            !prev.acceptanceCriteria.every((value, i) => base.acceptanceCriteria[i] === value) ||
            computeBlueprintHash(amended) !== previousHash || prev.phases.some(p =>
              p.stages.build.waves.some(w => w.slices.some(s => s.status !== 'pending')))) {
          return { ok: false, code: 'PLAN_IN_PROGRESS', message: '当前计划仍在执行或待确认，先对账，不得重建覆盖。' };
        }
        Object.assign(base, { id: prev.id, createdAt: prev.createdAt, orchestration: amended.orchestration,
          routingReason: amended.routingReason, paused: false });
      }
    }
    if (base.orchestration) {
      if (!isSafeConversationId(conversationId)) return ownerError();
      // 输入蓝图是计划，不是批准或既往验收的凭证。
      base.envCheck.userAcceptedDegradation = false;
      for (const phase of base.phases) {
        delete phase.checkpoint;
        delete phase.stages.freeze.versionDigest;
        delete phase.stages.freeze.checkedAt;
        phase.baselineCommit = '';
        phase.stages.land.commitHash = '';
        phase.stages.verify.evidence = '';
        phase.stages.review.rounds = 0;
        phase.status = 'pending';
        for (const stage of BLUEPRINT_STAGES) phase.stages[stage].status = 'pending';
        if (getBlueprintReviewScope(base) === 'final_only' && !isFinalReviewPhase(base, phase)) {
          phase.stages.review.status = 'skipped';
        }
        phase.stages.review.cleanZero = false;
        for (const wave of phase.stages.build.waves) for (const slice of wave.slices) {
          delete slice.transfer;
          slice.status = 'pending';
        }
      }
      if (isV2Blueprint(base)) {
        const envProjectId = String(process.env.ANTIGRAVITY_PROJECT_ID || '').trim();
        base.runtime = sanitizeRuntime({
          generation: 1,
          coordinatorWriteLocked: true,
          previousRoots: [],
          projectId: envProjectId,
          model: '',
          cycle: { state: 'running', cycleCount: 0, noProgressCycles: 0 },
          baseline: null,
          contracts: {},
          attempts: [],
          activeResources: {},
          sliceEvidence: {},
          phaseEvidence: {}
        });
      }
    }
    return initializeOwnedBlueprint(base, prev, write, { resolvedWorkspace, targetPath, conversationId, requireApproval, saveDraftOnError, dataDir, now, rawInput });
  });
}

function migrationRequired() {
  return { ok: false, code: 'MIGRATION_REQUIRED', message: '当前工程缺少有效验收协议，先在安全点预演 migrate 并核实历史证据，禁止自动降级。' };
}

// 旧定义只推导前置条件，不从历史状态推导通过。新建的旧式输入也走相同的依赖转换。
function expandLegacyDependencies(bp) {
  let inferred = 0;
  for (const [index, phase] of bp.phases.entries()) {
    const waves = phase.stages.build.waves;
    for (const [i, wave] of waves.entries()) for (const slice of wave.slices) {
      Object.assign(slice, { kind: 'implementation', inputs: [], producesContracts: [], resources: [], requires: [], dependenciesDeclared: true });
      if (i && !slice.dependsOn.length) {
        slice.dependsOn = waves[i - 1].slices.map(s => s.id);
        inferred++;
      }
      if (!i && index) {
        slice.requires.push('landed:' + bp.phases[index - 1].id);
        inferred++;
      }
    }
  }
  return inferred;
}

function ownerError() {
  return { ok: false, code: 'BLUEPRINT_OWNER_MISMATCH', message: '请核对当前根会话、工程与已有蓝图归属，禁止覆盖或接管。' };
}

function missingConversationError() {
  return {
    ok: false,
    code: 'MISSING_CONVERSATION_ID',
    message: '未检测到当前宿主根会话标识（例如在 MCP 批量检查子进程中运行），请显式传入 --conversation <当前根会话ID> 后重试。'
  };
}

function initializeOwnedBlueprint(base, prevBp, write, { resolvedWorkspace, targetPath, conversationId, requireApproval, saveDraftOnError, dataDir, now, rawInput = null }) {
  const validation = validateBlueprint(base, { rawSource: rawInput });
  if (!validation.ok) {
    if (saveDraftOnError && base) {
      base.status = 'draft';
      write(base);
    }
    return {
      ok: false,
      code: 'VALIDATION_FAILED',
      blueprintPath: targetPath,
      validation,
      blueprint: base
    };
  }

  // 首个 pending Phase 设为 in_progress
  if (!base.phases.some((p) => p.status === 'in_progress')) {
    const first = base.phases.find((p) => p.status === 'pending');
    if (first) first.status = 'in_progress';
  }

  base.confirmationReasons = validation.confirmationReasons;
  if (base.verification) base.confirmationReasons.push('核实隔离验证范围、环境清单、预期测试数与跨阶段复用权限');
  if (base.verification || validation.needsConfirmation || requireApproval) {
    base.status = 'needs_confirmation';
    base.approvalHash = '';
  } else {
    base.status = 'ready';
    base.approvalHash = computeBlueprintHash(base);
  }

  const saved = sanitizeBlueprint(base);
  write(saved);
  if (conversationId) {
    bindBlueprintConversation(conversationId, resolvedWorkspace, {
      blueprintPath: targetPath,
      dataDir,
      now
    });
  }
  if (saved.kind === 'engineering' && !['completed', 'abandoned'].includes(saved.status)) {
    registerActiveBlueprint({
      workspaceRoot: resolvedWorkspace,
      blueprintPath: targetPath,
      blueprintId: saved.id,
      title: saved.projectTitle || saved.goal || '',
      projectId: saved.runtime?.projectId || String(process.env.ANTIGRAVITY_PROJECT_ID || '').trim(),
      model: saved.runtime?.model || '',
      activeConversationId: saved.activeConversationId,
      cycleState: saved.runtime?.cycle?.state || 'running',
      paused: Boolean(saved.paused),
      now
    }, { dataDir });
  }
  // v2 编排蓝图就绪时预采工作树基线，防止 freeze 切片完成后推进 review/verify/land 缺失基线死锁
  if (isV2Blueprint(saved) && saved.orchestration && saved.status === 'ready' && existsSync(join(resolvedWorkspace, '.git'))) {
    for (const p of saved.phases) {
      captureBlueprintBaseline(saved, p, { dataDir, now });
    }
  }
  const boardPath = syncExecutionBoardFile(saved, { dataDir, now });

  return {
    ok: true,
    blueprintPath: targetPath,
    boardPath,
    status: saved.status,
    needsConfirmation: saved.status === 'needs_confirmation',
    validation,
    blueprint: saved
  };
}

// 正式依赖只在批准后原子修订。既有任务和验收锚点不可删除，拆出的写点必须来自原切片。
export function reviseBlueprint({ workspaceRoot, blueprintPath, conversationId, dataDir, appDataDir,
  revision, dryRun = false, now = Date.now() }) {
  const ctx = { workspaceRoot, blueprintPath, dataDir, appDataDir, now };
  const path = resolveBlueprintPath(conversationId, ctx);
  if (!path || !existsSync(path)) return ownerError();
  const fail = message => ({ meta: { ok: false, code: 'INVALID_REVISION', message } });
  const only = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) && Object.keys(obj).every(k => keys.includes(k));
  const strings = xs => Array.isArray(xs) && xs.every(x => typeof x === 'string' && x.trim() && x === x.trim());
  const result = updateBlueprint(path, bp => {
    if (bp?.kind !== 'engineering' || (workspaceRoot && relative(resolve(workspaceRoot), resolve(bp.workspaceRoot)))) {
      return { meta: ownerError() };
    }
    if (!conversationId) return { meta: missingConversationError() };
    if (bp.activeConversationId !== conversationId ||
        !['ready','executing'].includes(bp.status) || bp.approvalHash !== computeBlueprintHash(bp)) return { meta: ownerError() };
    if (!only(revision, ['base', 'reason', 'changes']) || revision.base !== bp.approvalHash ||
        typeof revision.reason !== 'string' || !revision.reason.trim() || revision.reason.length > 240 ||
        !Array.isArray(revision.changes) || !revision.changes.length) return fail('须提供当前批准指纹 base、修订原因 reason 和 changes');
    const before = bp.approvalHash;
    const changes = [], touched = new Set();
    const commandsOnly = revision.changes.every(c =>
      (only(c, ['sliceId', 'verifyCmd']) && typeof c.verifyCmd === 'string') ||
      (only(c, ['phaseId', 'regressionCmd']) && typeof c.regressionCmd === 'string')
    );
    if (commandsOnly && (bp.version !== 3 || !bp.paused || !bp.orchestration ||
        Object.keys(bp.runtime.activeResources).length || bp.runtime.attempts.some(a => a.needsReconciliation ||
          !['handed_back', 'retired', 'aborted'].includes(a.status)) ||
        collectBlueprintGraph(bp).allSlices.some(x => x.slice.status === 'in_progress'))) {
      return fail('修订机检前请交回全部写权、释放资源并暂停工程，不能同时调整依赖');
    }
    for (const change of revision.changes) {
      if (commandsOnly) {
        if (Object.hasOwn(change, 'phaseId')) {
          const phase = bp.phases.find(p => p.id === change.phaseId);
          const phaseKey = `phase:${change.phaseId}`;
          if (!phase || touched.has(phaseKey) || phase.checkpoint || bp.runtime.phaseEvidence[phase.id] || phase.stages?.land?.status !== 'pending') {
            return fail('只允许修订尚未进入阶段验收与合流的阶段回归命令');
          }
          if (typeof change.regressionCmd !== 'string' || !change.regressionCmd.trim() || change.regressionCmd !== change.regressionCmd.trim() ||
              change.regressionCmd.length > 1024 || /[\x00-\x1f\x7f]/.test(change.regressionCmd) || unsafeMemoryPath(change.regressionCmd) ||
              onlyInspection(change.regressionCmd)) {
            return fail('阶段回归命令必须为独立、可实际验证的机检入口：' + phase.id);
          }
          touched.add(phaseKey);
          changes.push({ phaseId: phase.id, before: phase.stages.land.regressionCmd, after: change.regressionCmd });
          phase.stages.land.regressionCmd = change.regressionCmd;
          continue;
        }
        const found = findBlueprintSlice(bp, change.sliceId);
        if (!found || found.slice.id !== change.sliceId || touched.has(change.sliceId) || found.phase.checkpoint ||
            bp.runtime.phaseEvidence[found.phase.id] || !['pending','in_review'].includes(found.slice.status)) {
          return fail('只允许修订未开工或已交回待审、尚未进入阶段验收的切片');
        }
        const { slice, phase } = found;
        const allowTightenPending = slice.status === 'pending' && !bp.runtime.attempts.some(a => a.sliceId === slice.id) && !bp.runtime.sliceEvidence[slice.id]?.receiptRef;
        if ((!allowTightenPending && !onlyInspection(slice.verifyCmd)) || !validCommand(change.verifyCmd) || change.verifyCmd !== change.verifyCmd.trim()) {
          return fail('仅可将查询或空成功命令（或尚未开工的切片命令）替换为独立、可实际验证的机检入口：' + slice.id);
        }
        const ev = bp.runtime.sliceEvidence[slice.id];
        if (slice.status === 'in_review') {
          const original = checkSliceDelivery(bp, phase, slice, 'preflight', { ...ctx, match: matchPathToScopes });
          if (!ev?.outputDigest || ev.invalidated || original.review?.digest !== ev.outputDigest) return fail('原交回快照失效，请先对账：' + slice.id);
        } else if (bp.runtime.attempts.some(a => a.sliceId === slice.id) || ev?.receiptRef) return fail('原委托尚未核清：' + slice.id);
        touched.add(slice.id);
        changes.push({ phaseId: phase.id, sliceId: slice.id, before: slice.verifyCmd, after: change.verifyCmd,
          previousDigest: ev?.outputDigest || '', needsCheckpoint: slice.status === 'in_review' });
        slice.verifyCmd = change.verifyCmd;
        if (ev) Object.assign(ev, { verifyCmd: slice.verifyCmd, verifyAt: 0, verifyPassed: false, receiptRef: '', reviewers: [], outputDigest: '' });
        continue;
      }
      if (!only(change, ['sliceId', 'owner', 'requires', 'dependsOn', 'writeScopes', 'inputs', 'verifyResources', 'split']) || touched.has(change.sliceId)) return fail('修订字段错误或重复修订同一切片');
      const found = findBlueprintSlice(bp, change.sliceId);
      if (!found || found.slice.status !== 'pending' || found.slice.transfer || found.phase.checkpoint ||
          bp.runtime.attempts.some(a => a.sliceId === change.sliceId) || bp.runtime.sliceEvidence[change.sliceId] ||
          bp.runtime.phaseEvidence[found.phase.id]) return fail('只能调整尚未开工且没有委托或证据的切片');
      const { phase, slice } = found;
      touched.add(slice.id);
      const original = structuredClone(slice);
      const split = change.split;
      if (Object.hasOwn(change, 'owner')) {
        if (typeof change.owner !== 'string' || !change.owner.trim() || change.owner !== change.owner.trim()) return fail('owner 必须为非空字符串');
        slice.owner = change.owner;
      }
      if (Object.hasOwn(change, 'verifyResources')) {
        if (!strings(change.verifyResources)) return fail('verifyResources 必须为字符串数组');
        const vr = dedupeStrings(change.verifyResources);
        if (vr.length) slice.verifyResources = vr;
        else delete slice.verifyResources;
      }
      for (const key of ['requires', 'dependsOn']) if (Object.hasOwn(change, key)) {
        if (!strings(change[key])) return fail('依赖必须为字符串数组');
        slice[key] = dedupeStrings(change[key]);
      }
      if (Object.hasOwn(change, 'writeScopes')) {
        const checked = validateAndNormalizeScopeList(change.writeScopes, { allowEmpty: false, fieldName: 'writeScopes' });
        if (!checked.ok) return fail(checked.error);
        slice.writeScopes = checked.scopes;
      }
      if (Object.hasOwn(change, 'inputs')) {
        const checked = validateAndNormalizeScopeList(change.inputs, { allowEmpty: true, fieldName: 'inputs' });
        if (!checked.ok) return fail(checked.error);
        slice.inputs = checked.scopes;
      }
      // 将阶段墙等价下沉到其余未开工切片；不改变冻结任务、其他成员和已开工定义。
      const released = (phase.requires || []).filter(t => t.startsWith('landed:') &&
        ((change.requires && !change.requires.includes(t)) || (strings(split?.requires) && !split.requires.includes(t))));
      const siblings = phase.stages.build.waves.flatMap(w => w.slices);
      if (released.length) {
        if (siblings.some(s => s.status !== 'pending' || s.transfer || bp.runtime.sliceEvidence[s.id] ||
            bp.runtime.attempts.some(a => a.sliceId === s.id))) return fail('该阶段已有施工记录，不能下沉阶段前置');
        phase.requires = phase.requires.filter(t => !released.includes(t));
        for (const s of siblings) if (s.kind !== 'freeze' && (s !== slice || !change.requires)) s.requires = dedupeStrings([...s.requires, ...released]);
      }
      let addition;
      if (split !== undefined) {
        if (!only(split, ['id','title','owner','inputs','writeScopes','requires','dependsOn','verifyCmd']) ||
            !strings([split.id,split.title,split.owner,split.verifyCmd]) || !strings(split.writeScopes) || !split.writeScopes.length ||
            !strings(split.inputs) || !split.inputs.length || !strings(split.requires) || !strings(split.dependsOn) ||
            split.writeScopes.some(s => !slice.writeScopes.includes(s)) || findBlueprintSlice(bp, split.id) || slice.kind !== 'implementation') {
          return fail('拆分必须声明独立输入、原写点子集、唯一编号、标题、负责人、依赖与验证命令');
        }
        slice.writeScopes = slice.writeScopes.filter(s => !split.writeScopes.includes(s));
        if (!slice.writeScopes.length) return fail('原切片须保留写点和合流责任');
        addition = sanitizeSlice({
          ...split,
          resources: slice.resources,
          ...(slice.verifyResources?.length ? { verifyResources: slice.verifyResources } : {}),
          ...(slice.requireFinalAudit ? { requireFinalAudit: true } : {}),
          tier: slice.tier,
          workspaceMode: slice.workspaceMode
        }, 0, 0, 3);
        if (!addition.inputs.length || checkWriteScopesConflict(addition.writeScopes, slice.writeScopes).length) return fail('拆分输入缺失或写范围重叠');
        touched.add(addition.id);
        slice.dependsOn = dedupeStrings([...slice.dependsOn, addition.id]);
        const waves = phase.stages.build.waves;
        waves.splice(waves.findIndex(w => w.slices.includes(slice)), 0, { id: 'split-' + addition.id, slices: [addition] });
      }
      changes.push({ phaseId: phase.id, sliceId: slice.id, released, before: original, after: structuredClone(slice), addition });
    }
    const validation = validateBlueprint(bp);
    if (!validation.ok || validation.needsConfirmation) return fail(validation.errors[0] || '仍有待确认项');
    const after = computeBlueprintHash(bp);
    if (before === after) return fail('没有实际依赖、切片或机检变化');
    const signature = createHash('sha256').update(JSON.stringify([bp.id, bp.createdAt, conversationId,
      bp.runtime.generation, before, after, revision.reason, changes, bp.runtime.revisions?.at(-1)?.signature])).digest('hex');
    const meta = { ok: true, dryRun, before, after, changes, signature, reason: redactCredentialText(revision.reason) };
    if (dryRun) return { meta };
    if (!hasRevisionApproval(bp, signature, ctx)) return fail('当前工程根会话缺少独立用户输入：批准调度修订 ' + signature);
    bp.approvalHash = after;
    for (const phase of bp.phases) {
      if (!transferBlueprintBaseline(bp, phase, before, ctx) && (phase.checkpoint || phase.status === 'completed' || existsSync(join(bp.workspaceRoot,'.git')))) {
        return fail('原阶段基线未能核实或转存，保留原计划：' + phase.id);
      }
    }
    (bp.runtime.revisions ??= []).push({ signature, before, after, reason: meta.reason, at: now,
      generation: bp.runtime.generation, targets: [...touched] });
    bp.updatedAt = now;
    return { blueprint: bp, meta };
  });
  if (result.updated) syncExecutionBoardFile(result.blueprint, { dataDir, now });
  return result.meta || ownerError();
}

/**
 * 确认原作者已退役后，在原计划锁内交接同一范围（支持跨阶段查找，不因无关并行切片而误阻断）。
 */
export function reassignBlueprintSlice({ workspaceRoot, blueprintPath, conversationId, sliceId, owner, reason, dataDir, appDataDir, now = Date.now() }) {
  const path = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  const cleanOwner = String(owner || '').trim();
  if (!path || !existsSync(path) || !cleanOwner || !reason?.trim()) return ownerError();
  const result = updateBlueprint(path, bp => {
    if (!bp?.orchestration || (workspaceRoot && relative(resolve(workspaceRoot), resolve(bp.workspaceRoot)))) return null;
    const ownerCheck = validateSwarmOwnerName(cleanOwner, { orchestration: bp.orchestration });
    if (!ownerCheck.ok) {
      return { blueprint: null, meta: { ok: false, code: 'INVALID_OWNER', message: `替补负责人 owner ${ownerCheck.error}` } };
    }
    if (!conversationId) return { blueprint: null, meta: missingConversationError() };
    if (bp.paused || bp.status !== 'executing' || bp.activeConversationId !== conversationId ||
        computeBlueprintHash(bp) !== bp.approvalHash) return null;
    const found = isV2Blueprint(bp)
      ? findBlueprintSlice(bp, sliceId)
      : (() => {
          const phase = getActiveBlueprintPhase(bp);
          const slices = phase?.stages?.build?.waves?.flatMap(w => w.slices) || [];
          const hit = slices.find(s => s.id === sliceId);
          return hit ? { phase, slice: hit } : null;
        })();
    if (!found) return null;
    const { phase, slice } = found;
    if (slice.transfer || slice.status === 'pending') return null;
    if (isV2Blueprint(bp)) {
      // v2：仅阻断与本片写范围、输入、资源或负责人冲突的其他在途切片，不因无关并行线阻塞
      const otherActive = collectBlueprintGraph(bp).allSlices
        .map(x => x.slice)
        .filter(s => s.id !== slice.id && s.status === 'in_progress');
      const cleanOwnerLower = cleanOwner.toLowerCase();
      const hasConflict = otherActive.some(other =>
        String(other.owner || '').trim().toLowerCase() === cleanOwnerLower ||
        checkWriteScopesConflict(other.writeScopes, slice.writeScopes).length > 0 ||
        checkWriteScopesConflict(other.inputs || [], slice.writeScopes).length > 0 ||
        checkWriteScopesConflict(other.writeScopes, slice.inputs || []).length > 0 ||
        (other.resources || []).some(r => (slice.resources || []).includes(r))
      );
      if (hasConflict) return null;
    } else {
      const slices = phase.stages.build.waves.flatMap(w => w.slices);
      if (slices.some(s => s !== slice && s.status === 'in_progress')) return null;
    }
    const proof = confirmRetiredAuthor(bp, slice, cleanOwner, { dataDir, appDataDir });
    if (!proof) return null;
    const previous = bp.approvalHash;
    slice.transfer = { from: slice.owner, retired: proof.retired, before: proof.before, reason: redactCredentialText(reason).slice(0, 160) };
    slice.owner = cleanOwner;
    if ((phase.checkpoint?.repairs || 0) >= proof.limit) {
      slice.tier = 'L1';
      if (slice.autoTier) slice.tierReason = '返修达到升级线';
    }
    slice.status = 'pending';
    phase.stages.build.status = 'in_progress';
    phase.stages.review.status = (getBlueprintReviewScope(bp) === 'final_only' && !isFinalReviewPhase(bp, phase)) ? 'skipped' : 'pending';
    phase.stages.verify.status = 'pending';
    phase.stages.review.cleanZero = false;
    if (!validateBlueprint(bp).ok) return null;
    bp.approvalHash = computeBlueprintHash(bp);
    if (!isV2Blueprint(bp) && !transferBlueprintBaseline(bp, phase, previous, { dataDir, now })) return null;
    if (isV2Blueprint(bp)) {
      for (const item of bp.phases) transferBlueprintBaseline(bp, item, previous, { dataDir, now });
      applyDownstreamInvalidation(bp, { changedSliceId: slice.id, reason: `切片交接至 ${cleanOwner}：${reason}`, now });
    }
    delete phase.checkpoint;
    bp.updatedAt = now;
    return { blueprint: bp };
  });
  if (result.updated) refreshBlueprintExperience(result.blueprint, {dataDir, now});
  return result.updated ? { ok: true, boardPath: syncExecutionBoardFile(result.blueprint, { dataDir, now }) }
    : (result.meta || { ok: false, code: 'HANDOVER_UNPROVEN', message: '请核对当前切片、原作者退役、工作树基线与冲突在途成员，未授予替补写权。' });
}

/**
 * 受控审改转修权（v2）：审改成员先只读取证并报出客观缺陷，经主规划确认原写作者空闲/退役、抓局部快照后，
 * 撤回原写权并授予同一切片的有限修复写权；该成员自动记入不可自证清单，改完后必须由全新独立成员复核。
 */
export function grantSliceRepair({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  sliceId = '',
  memberName = '',
  model = '',
  reason = '',
  designReviewed = '',
  repairKind = 'review',
  observation = null,
  dataDir,
  appDataDir,
  now = Date.now()
} = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  const cleanMember = String(memberName || '').trim();
  const cleanReason = String(reason || '').trim();
  const cleanDesignReviewed = String(designReviewed || '').trim();
  const injectedObs = observation && typeof observation === 'object' && !Array.isArray(observation) ? observation : null;
  const kindRaw = String(repairKind || 'review').trim().toLowerCase();
  if (!VALID_REPAIR_KINDS.has(kindRaw)) {
    return { ok: false, code: 'INVALID_REPAIR_KIND', message: `非法的返修类型 "${kindRaw}"，仅支持 review 或 build。` };
  }
  const cleanRepairKind = kindRaw;
  if (!targetPath || !existsSync(targetPath) || !cleanMember || !cleanReason) {
    return { ok: false, code: 'INVALID_REPAIR_GRANT', message: '受控转修权须指定有效切片、目标工程师与客观缺陷理由。' };
  }
  let auditEntryToPersist = null;
  const res = updateBlueprint(targetPath, (bp) => {
    auditEntryToPersist = null;
    if (!bp || !isV2Blueprint(bp)) {
      return { blueprint: null, meta: { ok: false, code: 'V2_REQUIRED', message: '受控审改转修权仅适用于 v2 工程蓝图。' } };
    }
    let memberWarning = '';
    if (bp.orchestration) {
      const memberCheck = validateSwarmOwnerName(cleanMember, { orchestration: bp.orchestration, allowReviewerNames: true });
      if (!memberCheck.ok) {
        return { blueprint: null, meta: { ok: false, code: 'INVALID_REPAIR_MEMBER', message: `受控修复成员名 ${memberCheck.error}` } };
      }
      memberWarning = memberCheck.warning || '';
    }
    if (bp.orchestration && workspaceRoot && relative(resolve(workspaceRoot), resolve(bp.workspaceRoot))) {
      return { blueprint: null, meta: ownerError() };
    }
    if (bp.orchestration && !conversationId) {
      return { blueprint: null, meta: missingConversationError() };
    }
    if (bp.orchestration && bp.activeConversationId !== conversationId) {
      return { blueprint: null, meta: ownerError() };
    }
    if (bp.paused || !['ready', 'executing'].includes(bp.status) || (bp.approvalHash && bp.approvalHash !== computeBlueprintHash(bp))) {
      return { blueprint: null, meta: { ok: false, code: 'PLAN_NOT_CURRENT', message: '暂停、已结束或审批指纹不符。' } };
    }
    const found = findBlueprintSlice(bp, sliceId);
    if (!found) {
      return { blueprint: null, meta: { ok: false, code: 'SLICE_NOT_FOUND', message: `未找到切片 "${safeSignalIdentifier(sliceId)}"` } };
    }
    const { phase, slice } = found;
    const sliceAttempts = (bp.runtime?.attempts || []).filter(a => a && a.sliceId === slice.id && ['implement', 'freeze', 'repair'].includes(a.mode));
    const hasHandedBackInvalidated = slice.status === 'pending' &&
      Boolean(bp.runtime?.sliceEvidence?.[slice.id]?.invalidated) &&
      sliceAttempts.some(a => ['handed_back', 'retired'].includes(a.status)) &&
      !sliceAttempts.some(a => ['reserved', 'confirmed', 'unconfirmed_timeout'].includes(a.status));
    if (!['in_review', 'accepted', 'completed'].includes(slice.status) && !hasHandedBackInvalidated) {
      return { blueprint: null, meta: { ok: false, code: 'SLICE_NOT_HANDED_BACK', message: `切片 ${slice.id} 当前状态为 ${slice.status}，须先交回写权后才可授予修复权。` } };
    }

    // 结构性审计硬阻塞前置拦截：存在历史归属不明文件或未授权写入时，禁止继续空转授修，必须先交用户签认或重建基线
    if (bp.orchestration && bp.version === 3) {
      const blocker = inspectSliceStructuralBlockers(bp, phase, slice, { dataDir, appDataDir, match: matchPathToScopes, now });
      if (blocker.hasStructuralBlocker) {
        const wsArg = bp.workspaceRoot ? ` --workspace "${bp.workspaceRoot}"` : '';
        const convArg = bp.activeConversationId ? ` --conversation "${bp.activeConversationId}"` : '';
        return {
          blueprint: null,
          meta: {
            ok: false,
            code: 'STRUCTURAL_BLOCKER',
            needsDecision: true,
            sliceId: slice.id,
            structuralBlockers: blocker.structuralBlockers,
            missingWrites: blocker.missingWrites,
            unauthorizedWriters: blocker.unauthorizedWriters,
            ownershipSignature: blocker.ownershipSignature,
            acknowledgePrompt: blocker.acknowledgePrompt,
            message: `切片 ${slice.id} 存在不可通过继续审改自愈的结构性写归属阻塞（${blocker.structuralBlockers.join('；')}），严禁继续授修空转。请立即向用户汇报，由用户在当前根会话单独输入「${blocker.acknowledgePrompt}」后执行 blueprint-cli acknowledge-writes --slice ${slice.id}${wsArg}${convArg}，或由用户决定废弃旧蓝图重建基线。`
          }
        };
      }
      if (!blocker.ok && !blocker.unavailable) {
        return {
          blueprint: null,
          meta: {
            ok: false,
            code: 'STRUCTURAL_CHECK_FAILED',
            sliceId: slice.id,
            message: blocker.error || `无法核实切片 ${slice.id} 的写入归属状态，已按 Fail-Closed 拒绝继续授修。`
          }
        };
      }
    }

    // 两级返修熔断门禁：区分审查返修（review）与编译修复（build），软熔断须 --design-reviewed，硬熔断须根会话用户显式拍板；
    // 历史返修计数与私密 dataDir 审计账本取严格上界，extraRepairBudget 与 convergeMode 须实时回查根会话用户输入，防篡改 JSON 绕过。
    const prevEv = bp.runtime?.sliceEvidence?.[slice.id] || {};
    const validRepairs = sliceAttempts.filter(a => a.mode === 'repair' && a.status !== 'aborted');
    const auditKey = blueprintRepairAuditKey(bp.id, slice.id);
    const privateAudit = getStateKey(auditKey, { dataDir, now });
    const rawPrivateEntries = Array.isArray(privateAudit?.entries) ? privateAudit.entries : [];
    const activePrivateEntries = rawPrivateEntries.filter(
      (e) => e && typeof e === 'object' && String(e.status || '').trim().toLowerCase() !== 'aborted'
    );
    const privateById = new Map(
      activePrivateEntries
        .filter(e => typeof e.attemptId === 'string' && e.attemptId.trim())
        .map(e => [e.attemptId.trim(), e])
    );
    const mergedRepairs = new Map();
    for (const a of validRepairs) {
      const id = a.attemptId || `legacy-${mergedRepairs.size}`;
      const audited = privateById.get(id);
      mergedRepairs.set(id, {
        repairKind: audited ? (audited.repairKind === 'build' ? 'build' : 'review') : (a.repairKind === 'build' ? 'build' : 'review'),
        repairStage: audited
          ? (audited.repairStage === 'phase_review' ? 'phase_review' : (audited.repairStage === 'slice' ? 'slice' : ''))
          : (!bp.orchestration && a.repairStage === 'phase_review' ? 'phase_review' : ''),
        at: audited ? (Number(audited.at) || 0) : (Number(a.requestedAt) || 0)
      });
    }
    for (const [id, audited] of privateById) {
      if (!mergedRepairs.has(id)) {
        mergedRepairs.set(id, {
          repairKind: audited.repairKind === 'build' ? 'build' : 'review',
          repairStage: audited.repairStage === 'phase_review' ? 'phase_review' : (audited.repairStage === 'slice' ? 'slice' : ''),
          at: Number(audited.at) || 0
        });
      }
    }
    const mergedItems = [...mergedRepairs.values()];
    const priorAllRepairs = mergedItems.length;
    const priorReviewRepairs = mergedItems.filter(item => item.repairKind !== 'build').length;
    const priorBuildRepairs = priorAllRepairs - priorReviewRepairs;
    const liveUnlocks = resolveVerifiedRepairUnlocks(bp, slice.id, {
      appDataDir,
      now,
      recordedSignatures: prevEv.repairUnlockSignatures || [],
      phaseReviewSignatures: Array.isArray(privateAudit?.phaseReviewUnlockSignatures) ? privateAudit.phaseReviewUnlockSignatures : []
    });
    let extraBudget = liveUnlocks.verified ? liveUnlocks.extraRounds : 0;
    let phaseReviewExtraBudget = liveUnlocks.verified ? liveUnlocks.phaseReviewExtraRounds : 0;
    let unlockSignatures = liveUnlocks.verified ? [...liveUnlocks.verifiedSignatures] : [];
    let convergeMode = liveUnlocks.verified ? liveUnlocks.convergeMode : '';

    const effectiveReviewPhase = getEffectiveReviewPhaseForSlice(bp, phase);
    const phaseReviewInfo = bp.orchestration
      ? getVerifiedPhaseReviewCheckpoint(bp, effectiveReviewPhase, { dataDir, now })
      : { verified: effectiveReviewPhase?.stages?.review?.status === 'in_progress', checkpointAt: Number(effectiveReviewPhase?.checkpoint?.at || 0) || 0 };
    const repairLimits = resolveSliceRepairLimits(effectiveReviewPhase, slice, validRepairs, {
      extraBudget,
      phaseReviewExtraBudget,
      privateEntries: activePrivateEntries,
      verifiedPhaseReview: phaseReviewInfo.verified
    });
    const {
      softLimit,
      inPhaseReview,
      phaseReviewBonus,
      effectiveHardReviewLimit,
      effectivePhaseReviewLimit,
      effectiveTotalHardLimit
    } = repairLimits;
    const repairStage = inPhaseReview ? 'phase_review' : 'slice';
    const priorPhaseReviewRepairs = inPhaseReview
      ? mergedItems.filter(item => item.repairKind !== 'build' && (
        item.repairStage === 'phase_review' ||
        (!item.repairStage && phaseReviewInfo.checkpointAt > 0 && item.at >= phaseReviewInfo.checkpointAt)
      )).length
      : 0;
    // 二维独立硬熔断：切片期审查上限 5 / 阶段终审独立上限 3 / 总计上限 8(含终审11)；
    // 一旦任一审查硬熔断触达，即便是 build 类型也不可绕过用户拍板门禁。
    const hitHardReview = priorReviewRepairs >= effectiveHardReviewLimit;
    const hitHardPhaseReview = inPhaseReview && priorPhaseReviewRepairs >= effectivePhaseReviewLimit;
    const hitHardTotal = priorAllRepairs >= effectiveTotalHardLimit;
    let hardStopUnlocked = null;
    if (hitHardReview || hitHardPhaseReview || hitHardTotal) {
      const hardStopSignature = createHash('sha256').update(JSON.stringify(
        inPhaseReview
          ? ['repair-hard-stop-v1', bp.id, slice.id, priorReviewRepairs, priorAllRepairs, effectiveHardReviewLimit, effectiveTotalHardLimit, 'phase_review', priorPhaseReviewRepairs, effectivePhaseReviewLimit]
          : ['repair-hard-stop-v1', bp.id, slice.id, priorReviewRepairs, priorAllRepairs, effectiveHardReviewLimit, effectiveTotalHardLimit]
      )).digest('hex');
      const approval = !unlockSignatures.includes(hardStopSignature)
        ? hasRepairHardStopApproval(bp, slice.id, hardStopSignature, { appDataDir, now })
        : { ok: false, mode: '', extraRounds: 0 };
      if (!approval.ok) {
        const extendPrompt = `批准续修 ${slice.id} 2 ${hardStopSignature}`;
        const convergePrompt = `收敛放行 ${slice.id} ${hardStopSignature}`;
        const phaseDetail = inPhaseReview
          ? `，其中阶段终审独立返修 ${priorPhaseReviewRepairs}/${effectivePhaseReviewLimit} 轮`
          : '';
        return {
          blueprint: null,
          meta: {
            ok: false,
            code: 'REPAIR_HARD_STOP',
            needsDecision: true,
            sliceId: slice.id,
            reviewRepairs: priorReviewRepairs,
            buildRepairs: priorBuildRepairs,
            totalRepairs: priorAllRepairs,
            reviewLimit: effectiveHardReviewLimit,
            totalLimit: effectiveTotalHardLimit,
            ...(inPhaseReview ? {
              phaseReviewRepairs: priorPhaseReviewRepairs,
              phaseReviewLimit: effectivePhaseReviewLimit
            } : {}),
            signature: hardStopSignature,
            extendPrompt,
            convergePrompt,
            message: `切片 ${slice.id} 已触达返修硬熔断（审查返修 ${priorReviewRepairs}/${effectiveHardReviewLimit} 轮${phaseDetail}，编译修复 ${priorBuildRepairs} 轮，累计 ${priorAllRepairs}/${effectiveTotalHardLimit} 轮），不可仅靠 --design-reviewed 或改传 --repair-kind build 继续自解。请停手并向用户提交收敛决策包（区分 [INTRODUCED] 与 [PRE-EXISTING] 剩余项），由用户在当前根会话单独输入「${extendPrompt}」（追加 1-5 轮）或「${convergePrompt}」（切入仅拦 Critical/越权/崩溃/数据损坏收敛口径）后方可继续。`
          }
        };
      }
      extraBudget += approval.extraRounds;
      if (inPhaseReview) phaseReviewExtraBudget += approval.extraRounds;
      unlockSignatures = dedupeStrings([...unlockSignatures, hardStopSignature]);
      if (approval.mode === 'converge_critical_only') convergeMode = 'critical_only';
      hardStopUnlocked = { mode: approval.mode, extraRounds: approval.extraRounds, signature: hardStopSignature };
    }

    // 编译修复须存在真实构建/测试失败回执（防止零失败证据或审查 FAIL 后借 build 逃避软/硬熔断）
    if (cleanRepairKind === 'build' && bp.orchestration && bp.version === 3) {
      const buildCheck = inspectBuildRepairEligibility(bp, phase, slice, { dataDir, appDataDir, now });
      if (!buildCheck.ok) {
        return {
          blueprint: null,
          meta: {
            ok: false,
            code: buildCheck.code || 'BUILD_FAILURE_EVIDENCE_REQUIRED',
            needsDecision: true,
            sliceId: slice.id,
            message: buildCheck.message
          }
        };
      }
    }

    // 采集本轮客观返修观测向量并执行片内 Stall 收敛检测（以私密 dataDir 账本为真源，不信任手工编辑的工作区 JSON）
    const storedSliceEv = bp.orchestration ? getStateKey(sliceEvidenceKey(bp, slice), { dataDir, now }) : null;
    const liveSnapshotBefore = String(
      storedSliceEv?.checkpoint?.digest ||
      prevEv.outputDigest ||
      ''
    ).trim();
    const snapshotBefore = liveSnapshotBefore || String(injectedObs?.snapshotBefore || '').trim();

    let objectiveVerdict = null;
    if (cleanRepairKind === 'review' && bp.orchestration && bp.version === 3) {
      const reviewObsRes = collectSliceReviewObservations(bp, phase, slice, { dataDir, appDataDir, now });
      const latestObs = !reviewObsRes?.unavailable ? reviewObsRes?.latestReviewObservation : null;
      // 仅采信非 PASS（fail/invalid）审查观测作为缺陷向量，避免已通过切片在阶段终审打回时误将 PASS 0/0/0 当作失败基线
      if (latestObs && latestObs.status !== 'pass') {
        objectiveVerdict = {
          critical: latestObs.critical,
          major: latestObs.major,
          minor: latestObs.minor,
          countsKnown: Boolean(latestObs.countsKnown),
          protocolViolation: Boolean(latestObs.protocolViolation),
          touchedFilesDigest: String(latestObs.touchedFilesDigest || '')
        };
      }
    }

    let objectiveBuild = null;
    const resolvedDataDir = getPluginDataDir(dataDir);
    if (cleanRepairKind === 'build' && bp.workspaceRoot && resolvedDataDir) {
      const lastAuditAt = Math.max(
        0,
        ...activePrivateEntries
          .map((e) => Number(e.at || 0))
      );
      const buildSinceAt = Math.max(
        Number(storedSliceEv?.frozenAt || 0),
        Number(bp.runtime?.baseline?.frozenAt || 0),
        Number(bp.createdAt || 0),
        lastAuditAt > 0 ? lastAuditAt : 0
      );
      const latestFailObs = readLatestTestFailureObservation(bp.workspaceRoot, resolvedDataDir, { sinceAt: buildSinceAt, now });
      if (latestFailObs) {
        objectiveBuild = {
          failedCount: latestFailObs.failedCount,
          totalCount: latestFailObs.totalCount,
          cmdHash: latestFailObs.cmdHash,
          narrowScreen: Boolean(latestFailObs.narrowScreen)
        };
      }
    }

    const effectiveVerdict = objectiveVerdict ||
      (cleanRepairKind === 'review' && injectedObs?.verdict && typeof injectedObs.verdict === 'object' ? injectedObs.verdict : null);
    const effectiveBuild = objectiveBuild ||
      (cleanRepairKind === 'build' && injectedObs?.build && typeof injectedObs.build === 'object' ? injectedObs.build : null);

    const currentObservation = normalizeRepairObservation({
      repairKind: cleanRepairKind,
      repairStage,
      snapshotBefore,
      snapshotAfter: '',
      ...(effectiveVerdict ? { verdict: effectiveVerdict } : {}),
      ...(effectiveBuild ? { build: effectiveBuild } : {}),
      handoverReason: cleanReason,
      designReviewNote: '',
      at: now
    });

    const stall = evaluateRepairStall(activePrivateEntries, {
      repairKind: cleanRepairKind,
      currentObservation,
      stallWindow: 2
    });
    const hitStall = Boolean(stall?.stalled);
    const hitSoftReview = priorReviewRepairs >= softLimit;
    const hitSoftBuild = cleanRepairKind === 'build' && priorBuildRepairs >= 3;
    if ((hitSoftReview || hitSoftBuild || hitStall) && cleanDesignReviewed.length < 8) {
      const stallPayload = hitStall
        ? {
            stall: {
              reasonCode: stall.reasonCode,
              streak: stall.streak,
              trend: stall.trend,
              message: stall.message
            }
          }
        : {};
      return {
        blueprint: null,
        meta: {
          ok: false,
          code: 'REPAIR_CIRCUIT_BREAKER',
          needsDecision: true,
          sliceId: slice.id,
          repairs: priorReviewRepairs,
          buildRepairs: priorBuildRepairs,
          limit: softLimit,
          hardLimit: effectiveHardReviewLimit,
          ...stallPayload,
          message: hitStall
            ? `切片 ${slice.id} 触发返修停滞提前软熔断（${stall.reasonCode}：${stall.message}；累计审查返修 ${priorReviewRepairs} 轮、编译修复 ${priorBuildRepairs} 轮，硬熔断上限 ${effectiveHardReviewLimit} 轮），禁止继续盲目叠补丁。请先停下修补、回设计层冻结状态机与不变量规格（必要时拆分切片或请用户拍板）；完成设计收敛后，传 --design-reviewed "<至少 8 字架构/不变量收敛说明>" 方可继续授修。`
            : `切片 ${slice.id} 已累计审查返修 ${priorReviewRepairs} 轮、编译修复 ${priorBuildRepairs} 轮（软熔断阈值 ${softLimit} 轮，硬熔断上限 ${effectiveHardReviewLimit} 轮），禁止继续盲目叠补丁。请先停下修补、回设计层冻结状态机与不变量规格（必要时拆分切片或请用户拍板）；完成设计收敛后，传 --design-reviewed "<至少 8 字架构/不变量收敛说明>" 方可继续授修。`
        }
      };
    }
    // 检查与冲突在途切片互斥（写写、读写、资源）
    const schedule = evaluateBlueprintSchedule(bp, { checkWriteScopesConflict });
    const conflictInProg = schedule.inProgress.find(other =>
      other.id !== slice.id && (
        checkWriteScopesConflict(other.writeScopes, slice.writeScopes).length > 0 ||
        checkWriteScopesConflict(other.inputs || [], slice.writeScopes).length > 0 ||
        checkWriteScopesConflict(other.writeScopes, slice.inputs || []).length > 0 ||
        (other.resources || []).some(r => (slice.resources || []).includes(r))
      )
    );
    if (conflictInProg) {
      return { blueprint: null, meta: { ok: false, code: 'SCOPE_CONFLICT', message: `切片 ${slice.id} 与在途切片 ${conflictInProg.id} 存在范围或资源冲突。` } };
    }
    let handover = null;
    if (bp.orchestration) {
      handover = confirmSliceWriteHandover(bp, slice, cleanMember, { appDataDir, dataDir, match: matchPathToScopes });
      if (!handover) {
        return { blueprint: null, meta: { ok: false, code: 'HANDOVER_UNPROVEN', message: '无法核实原写作者已空闲交回或局部快照不可用，未授予修复权。' } };
      }
      refreshSliceReviewContextBeforeRepair(bp, phase, slice, { dataDir, now, match: matchPathToScopes });
    }
    if (!bp.runtime) bp.runtime = sanitizeRuntime({});
    // 撤回该切片任何残留可写租约
    for (const att of bp.runtime.attempts) {
      if (att.sliceId === slice.id && ['reserved', 'confirmed'].includes(att.status) && ['implement', 'freeze', 'repair'].includes(att.mode)) {
        att.status = 'handed_back';
        att.endedAt = now;
      }
    }
    const attemptId = `att-${randomUUID().slice(0, 12)}`;
    const repairAuthorized = dedupeStrings([
      ...(prevEv.repairAuthorized || []),
      cleanMember.toLowerCase(),
      ...(handover?.targetIdentity ? [handover.targetIdentity] : [])
    ]);
    const repairers = dedupeStrings([
      ...(prevEv.repairers || []),
      ...(handover?.targetIdentity ? [handover.targetIdentity] : [])
    ]);
    const authors = dedupeStrings([
      ...(prevEv.authors || []),
      ...(handover?.previousIdentities || []),
      ...(handover?.targetIdentity ? [handover.targetIdentity] : [])
    ]);

    const finalSnapshotBefore = snapshotBefore || handover?.before || '';
    bp.runtime.attempts.push({
      attemptId,
      sliceId: slice.id,
      phaseId: phase.id,
      rootConversationId: bp.activeConversationId,
      generation: bp.runtime.generation || 1,
      plannedOwner: slice.owner,
      memberName: cleanMember,
      memberIdentity: handover?.targetIdentity || '',
      model: String(model || '').trim(),
      mode: 'repair',
      ...(cleanRepairKind === 'build' ? { repairKind: 'build' } : {}),
      ...(repairStage === 'phase_review' ? { repairStage } : {}),
      writeScopes: [...slice.writeScopes],
      inputs: [...(slice.inputs || [])],
      resources: [...(slice.resources || [])],
      status: 'reserved',
      requestId: attemptId,
      requestedAt: now,
      confirmedAt: handover?.targetIdentity ? now : 0,
      endedAt: 0,
      handoverReason: redactCredentialText(cleanReason).slice(0, 240),
      ...(cleanDesignReviewed ? { designReviewNote: redactCredentialText(cleanDesignReviewed).slice(0, 240) } : {}),
      snapshotBefore: finalSnapshotBefore,
      snapshotAfter: ''
    });

    auditEntryToPersist = {
      attemptId,
      sliceId: slice.id,
      memberName: cleanMember,
      repairKind: cleanRepairKind,
      repairStage: repairStage === 'phase_review' ? 'phase_review' : 'slice',
      snapshotBefore: finalSnapshotBefore,
      snapshotAfter: '',
      verdict: currentObservation.verdict,
      build: currentObservation.build,
      designReviewNote: cleanDesignReviewed,
      handoverReason: cleanReason,
      at: now
    };

    bp.runtime.sliceEvidence[slice.id] = {
      ...prevEv,
      reviewStatus: 'repairing',
      repairs: (Number(prevEv.repairs) || 0) + 1,
      authors,
      repairers,
      repairAuthorized,
      extraRepairBudget: extraBudget,
      phaseReviewExtraRepairBudget: phaseReviewExtraBudget,
      repairUnlockSignatures: unlockSignatures,
      convergeMode,
      generation: bp.runtime.generation || 1
    };

    const crossPhaseFinalRepair = isFinalOnlyCrossPhaseRepair(bp, slice, phase);
    slice.status = 'in_progress';
    if (!crossPhaseFinalRepair) {
      phase.status = 'in_progress';
      phase.stages.build.status = 'in_progress';
    }
    bp.status = 'executing';
    if (crossPhaseFinalRepair) {
      if (!bp.runtime) bp.runtime = sanitizeRuntime({});
      bp.runtime.finalReviewRepairedSlices = dedupeStrings([...(bp.runtime.finalReviewRepairedSlices || []), slice.id]);
    }
    const impact = crossPhaseFinalRepair
      ? { invalidatedSlices: [], invalidatedContracts: [], invalidatedPhases: [], preservedForFinalReview: true }
      : applyDownstreamInvalidation(bp, { changedSliceId: slice.id, reason: `切片 ${slice.id} 触发受控缺陷修复：${cleanReason}`, now });
    bp.updatedAt = now;
    return {
      blueprint: bp,
      meta: {
        ok: true,
        attemptId,
        sliceId: slice.id,
        phaseId: phase.id,
        repairKind: cleanRepairKind,
        repairStage,
        ...(phaseReviewBonus > 0 ? {
          phaseReviewBonus,
          phaseReviewLimit: effectivePhaseReviewLimit + (hardStopUnlocked?.extraRounds || 0)
        } : {}),
        ...(hardStopUnlocked ? { hardStopUnlocked } : {}),
        ...(convergeMode ? { convergeMode } : {}),
        impact,
        ...(memberWarning ? { warning: memberWarning } : {})
      }
    };
  });

  if (res.updated) {
    // 同步追加写回私密 dataDir 防篡改返修账本（单切片有界保留最近 30 条）
    appendBlueprintRepairAuditEntry(
      res.blueprint.id,
      res.meta.sliceId,
      auditEntryToPersist || {
        attemptId: res.meta.attemptId,
        sliceId: res.meta.sliceId,
        memberName: cleanMember,
        repairKind: cleanRepairKind,
        repairStage: res.meta.repairStage === 'phase_review' ? 'phase_review' : 'slice',
        snapshotBefore: '',
        snapshotAfter: '',
        designReviewNote: cleanDesignReviewed,
        handoverReason: cleanReason,
        at: now
      },
      {
        dataDir,
        now,
        phaseReviewUnlockSignature: res.meta.hardStopUnlocked?.signature && res.meta.repairStage === 'phase_review'
          ? res.meta.hardStopUnlocked.signature
          : ''
      }
    );
    refreshBlueprintExperience(res.blueprint, {dataDir, now});
  }
  if (!res.updated) {
    return res.meta || { ok: false, code: 'REPAIR_GRANT_FAILED', message: '授予修复写权失败。' };
  }
  return { ...res.meta, boardPath: syncExecutionBoardFile(res.blueprint, { dataDir, now }), blueprint: res.blueprint };
}

/**
 * 经根会话用户显式签认后，合规登记切片历史脏文件/未授权写入的归属确认记录（不篡改审计日志、永久禁止未授权写入者自证复核）。
 */
export function acknowledgeSliceWrites({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  sliceId = '',
  dataDir,
  appDataDir,
  now = Date.now()
} = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!targetPath || !existsSync(targetPath) || !String(sliceId || '').trim()) {
    return { ok: false, code: 'INVALID_WRITE_ACK', message: '须指定有效蓝图与目标切片 --slice。' };
  }
  const res = updateBlueprint(targetPath, (bp) => {
    if (!bp || bp.version !== 3 || !bp.orchestration) {
      return { blueprint: null, meta: { ok: false, code: 'V3_REQUIRED', message: '仅 v3 编排工程支持写入归属签认。' } };
    }
    if (workspaceRoot && relative(resolve(workspaceRoot), resolve(bp.workspaceRoot))) {
      return { blueprint: null, meta: ownerError() };
    }
    if (!conversationId) {
      return { blueprint: null, meta: missingConversationError() };
    }
    if (bp.activeConversationId !== conversationId) {
      return { blueprint: null, meta: ownerError() };
    }
    if (!['ready', 'executing'].includes(bp.status) || (bp.approvalHash && bp.approvalHash !== computeBlueprintHash(bp))) {
      return { blueprint: null, meta: { ok: false, code: 'PLAN_NOT_CURRENT', message: '蓝图已结束或审批指纹不符。' } };
    }
    const found = findBlueprintSlice(bp, sliceId);
    if (!found) {
      return { blueprint: null, meta: { ok: false, code: 'SLICE_NOT_FOUND', message: `未找到切片 "${safeSignalIdentifier(sliceId)}"` } };
    }
    const { phase, slice } = found;
    const blocker = inspectSliceStructuralBlockers(bp, phase, slice, { dataDir, appDataDir, match: matchPathToScopes, now });
    if (!blocker.ok && !blocker.hasStructuralBlocker) {
      return {
        blueprint: null,
        meta: {
          ok: false,
          code: 'STRUCTURAL_CHECK_FAILED',
          sliceId: slice.id,
          message: blocker.error || `无法核实切片 ${slice.id} 的写入归属状态，请检查宿主会话与工作区配置后重试。`
        }
      };
    }
    if (!blocker.hasStructuralBlocker && !blocker.acknowledged) {
      return { blueprint: null, meta: { ok: true, alreadyClean: true, sliceId: slice.id, message: `切片 ${slice.id} 当前无归属不明文件或未授权成员写入，无需签认。` } };
    }
    if (blocker.hasStructuralBlocker) {
      return {
        blueprint: null,
        meta: {
          ok: false,
          code: 'WRITE_ACK_REQUIRED',
          needsDecision: true,
          sliceId: slice.id,
          ownershipSignature: blocker.ownershipSignature,
          acknowledgePrompt: blocker.acknowledgePrompt,
          missingWrites: blocker.missingWrites,
          unauthorizedWriters: blocker.unauthorizedWriters,
          message: `当前根会话缺少用户的显式归属签认输入，请在当前根会话单独输入：${blocker.acknowledgePrompt}`
        }
      };
    }
    if (!bp.runtime) bp.runtime = sanitizeRuntime({});
    const prevEv = bp.runtime.sliceEvidence[slice.id] || {};
    bp.runtime.sliceEvidence[slice.id] = {
      ...prevEv,
      authors: dedupeStrings([...(prevEv.authors || []), ...(blocker.unauthorizedWriterIds || [])]),
      writeAck: {
        signature: blocker.ownershipSignature,
        at: blocker.acknowledgedAt || now,
        missingWritesCount: (blocker.missingWrites || []).length,
        unauthorizedWritersCount: (blocker.unauthorizedWriters || []).length,
        ...(blocker.missingFileVersions ? { files: blocker.missingFileVersions } : {}),
        ...(Array.isArray(blocker.unauthorizedWriterIds) && blocker.unauthorizedWriterIds.length
          ? { unauthorizedWriterIds: blocker.unauthorizedWriterIds }
          : {})
      }
    };
    bp.updatedAt = now;
    return {
      blueprint: bp,
      meta: {
        ok: true,
        sliceId: slice.id,
        signature: blocker.ownershipSignature,
        acknowledgedAt: blocker.acknowledgedAt || now,
        missingWritesCount: (blocker.missingWrites || []).length,
        unauthorizedWritersCount: (blocker.unauthorizedWriters || []).length
      }
    };
  });
  if (res.updated) {
    appendEvent({
      ts: now,
      event: 'Blueprint',
      rule: 'blueprint_write_acknowledged',
      action: 'allow',
      conversationId,
      target: String(sliceId),
      reason: `根会话用户已显式签认写入归属 ${String(res.meta?.signature || '').slice(0, 12)}`
    }, { dataDir });
    return { ...res.meta, boardPath: syncExecutionBoardFile(res.blueprint, { dataDir, now }), blueprint: res.blueprint };
  }
  return res.meta || { ok: false, code: 'WRITE_ACK_FAILED', message: '写入归属签认失败。' };
}

function hasSubstantiveSliceEvidence(ev) {
  if (!ev || typeof ev !== 'object') return false;
  const reviewStatus = String(ev.reviewStatus || '').trim().toLowerCase();
  return Boolean(
    ev.outputDigest || ev.receiptRef ||
    (Array.isArray(ev.authors) && ev.authors.length > 0) ||
    (Array.isArray(ev.repairers) && ev.repairers.length > 0) ||
    (Array.isArray(ev.repairAuthorized) && ev.repairAuthorized.length > 0) ||
    Number(ev.reviewRound) > 0 ||
    Number(ev.repairs) > 0 ||
    (reviewStatus && reviewStatus !== 'pending')
  );
}

function reconcilePhasePendingAfterAbort(bp, phase) {
  if (!phase) return;
  const phaseSlices = (phase.stages?.build?.waves || []).flatMap(w => w.slices || []);
  if (phaseSlices.some(s => s.status !== 'pending')) return;
  const attempts = Array.isArray(bp.runtime?.attempts) ? bp.runtime.attempts : [];
  const sliceIds = new Set(phaseSlices.map(s => s.id));
  const hasPhaseHistory =
    phaseSlices.some(s => hasSubstantiveSliceEvidence(bp.runtime?.sliceEvidence?.[s.id])) ||
    attempts.some(a => sliceIds.has(a?.sliceId) && ['implement', 'freeze', 'repair'].includes(a.mode) && a.status !== 'aborted');
  if (hasPhaseHistory) return;
  if (phase.stages?.build) phase.stages.build.status = 'pending';
  if (
    phase.status === 'in_progress' &&
    !phase.checkpoint &&
    !bp.runtime?.phaseEvidence?.[phase.id] &&
    (phase.stages?.freeze?.status === 'pending' || phase.stages?.freeze?.status === 'skipped') &&
    (phase.stages?.review?.status === 'pending' || phase.stages?.review?.status === 'skipped') &&
    phase.stages?.verify?.status === 'pending' &&
    phase.stages?.land?.status === 'pending'
  ) {
    phase.status = 'pending';
  }
}

/**
 * 确认派工回执、超时标记或安全撤销（超时默认保留占用，仅明确确认未创建/已安全退役后才释放）
 */
export function confirmBlueprintAttempt({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  attemptId = '',
  sliceId = '',
  memberIdentity = '',
  identity = '',
  guard,
  status = 'confirmed',
  reason = '',
  dataDir,
  appDataDir,
  now = Date.now()
} = {}) {
  const resolvedIdentity = String(memberIdentity || identity || '').trim();
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!targetPath || !existsSync(targetPath)) {
    return { ok: false, code: 'BLUEPRINT_NOT_FOUND', message: '未找到 .tiangong/swarm-blueprint.json' };
  }
  const targetStatus = String(status || 'confirmed').trim().toLowerCase();
  if (!['confirmed', 'unconfirmed_timeout', 'handed_back', 'retired', 'aborted'].includes(targetStatus)) {
    return { ok: false, code: 'INVALID_STATUS', message: `无效的 attempt 状态：${status}` };
  }
  const res = updateBlueprint(targetPath, (bp) => {
    if (!bp || !isV2Blueprint(bp)) {
      return { blueprint: null, meta: { ok: false, code: 'V2_REQUIRED', message: 'attempt 核实仅适用于 v2 蓝图。' } };
    }
    if (bp.orchestration && workspaceRoot && relative(resolve(workspaceRoot), resolve(bp.workspaceRoot))) {
      return { blueprint: null, meta: ownerError() };
    }
    if (bp.orchestration && !conversationId) return { blueprint: null, meta: missingConversationError() };
    if (bp.orchestration && bp.activeConversationId !== conversationId) return { blueprint: null, meta: ownerError() };
    const attempts = bp.runtime?.attempts || [];
    const att = attemptId
      ? attempts.find(a => a.attemptId === attemptId)
      : attempts.findLast(a => a.sliceId === safeSignalIdentifier(sliceId) && ['reserved', 'confirmed', 'unconfirmed_timeout'].includes(a.status));
    if (!att) {
      const cleanSliceId = safeSignalIdentifier(sliceId);
      const foundOrphan = (!attemptId && cleanSliceId && targetStatus === 'aborted' && !guard && !resolvedIdentity)
        ? findBlueprintSlice(bp, cleanSliceId)
        : null;
      if (!foundOrphan || foundOrphan.slice.status !== 'in_progress') {
        return { blueprint: null, meta: { ok: false, code: 'ATTEMPT_NOT_FOUND', message: '未找到对应的派工尝试记录。' } };
      }
      if (!['ready', 'executing'].includes(bp.status) ||
          !bp.approvalHash || bp.approvalHash !== computeBlueprintHash(bp)) {
        return { blueprint: null, meta: { ok: false, code: 'PLAN_NOT_CURRENT', message: '蓝图未批准、已结束或审批指纹不符，拒绝回退孤儿在途切片。' } };
      }
      const orphanSlice = foundOrphan.slice;
      const hasNonAbortedWritableAttempt = attempts.some(
        a => a?.sliceId === orphanSlice.id &&
          ['implement', 'freeze', 'repair'].includes(a.mode) &&
          a.status !== 'aborted'
      );
      if (hasNonAbortedWritableAttempt) {
        return {
          blueprint: null,
          meta: {
            ok: false,
            code: 'ORPHAN_RESET_DENIED',
            message: `切片 ${orphanSlice.id} 存在既有可写派工记录，不能按无派工孤儿切片直接回退，请按 attempt 对账。`
          }
        };
      }
      if (hasSubstantiveSliceEvidence(bp.runtime?.sliceEvidence?.[orphanSlice.id])) {
        return {
          blueprint: null,
          meta: {
            ok: false,
            code: 'ORPHAN_RESET_DENIED',
            message: `切片 ${orphanSlice.id} 已存在交回或作者证据，不能直接回退为 pending。`
          }
        };
      }
      const hasHeldResource = Object.values(bp.runtime?.activeResources || {}).some(
        h => h?.holderId === orphanSlice.id
      );
      if (hasHeldResource) {
        return {
          blueprint: null,
          meta: {
            ok: false,
            code: 'ORPHAN_RESET_DENIED',
            message: `切片 ${orphanSlice.id} 仍持有独占资源锁，请先核实并释放资源后再对账。`
          }
        };
      }
      if (bp.orchestration) {
        const hostCheck = inspectOrphanSliceUnclaimed(bp, orphanSlice, { appDataDir });
        if (!hostCheck.ok) {
          return {
            blueprint: null,
            meta: {
              ok: false,
              code: 'ORPHAN_RESET_DENIED',
              message: hostCheck.reason
            }
          };
        }
      }
      orphanSlice.status = 'pending';
      reconcilePhasePendingAfterAbort(bp, foundOrphan.phase);
      bp.updatedAt = now;
      return {
        blueprint: bp,
        meta: {
          ok: true,
          orphanReset: true,
          sliceId: orphanSlice.id,
          attempt: {
            attemptId: '',
            sliceId: orphanSlice.id,
            phaseId: foundOrphan.phase.id,
            status: 'aborted',
            handoverReason: reason ? redactCredentialText(reason).slice(0, 240) : '核实无派工记录与宿主成员后回退孤儿在途切片'
          }
        }
      };
    }
    if (guard && !guard(bp, att)) {
      return { blueprint: null, meta: { ok: false, code: 'STALE_ATTEMPT', message: '当前代际、审批或派工身份已变化，取消自动对账。' } };
    }
    const normalizedIdentity = resolvedIdentity
      ? (/^[a-f0-9]{64}$/.test(resolvedIdentity)
          ? resolvedIdentity
          : createHash('sha256').update(JSON.stringify(resolvedIdentity)).digest('hex'))
      : '';
    // 迟到结果不得覆盖新一轮已推进或已结束的尝试；仅允许对同世代、尚无身份绑定且仍在待审（in_review）的 handed_back 记录单次补录成员身份（不重开租约）
    const foundSliceForBackfill = att.sliceId ? findBlueprintSlice(bp, att.sliceId)?.slice : null;
    const sameGeneration = !att.generation || !bp.runtime?.generation || att.generation === bp.runtime.generation;
    const allowIdentityBackfill = Boolean(
      att.status === 'handed_back' &&
      !att.memberIdentity &&
      normalizedIdentity &&
      ['confirmed', 'handed_back'].includes(targetStatus) &&
      foundSliceForBackfill?.status === 'in_review' &&
      sameGeneration
    );
    const isTerminal = ['handed_back', 'retired', 'aborted'].includes(att.status);
    if (isTerminal && !allowIdentityBackfill) {
      if (targetStatus !== att.status || (normalizedIdentity && normalizedIdentity !== att.memberIdentity)) {
        return { blueprint: null, meta: { ok: false, code: 'STALE_ATTEMPT', message: `尝试 ${att.attemptId} 已终态（${att.status}），忽略迟到状态更新。` } };
      }
      // 终态幂等重发不改写 endedAt、身份或活跃资源锁
      return { blueprint: bp, meta: { ok: true, attempt: { ...att } } };
    }
    if (!sameGeneration && (targetStatus === 'confirmed' || allowIdentityBackfill)) {
      return { blueprint: null, meta: { ok: false, code: 'STALE_GENERATION', message: '旧世代派工不能在新根世代确认。' } };
    }
    if (!allowIdentityBackfill && targetStatus === 'aborted' && String(att.snapshotAfter || '').trim()) {
      return {
        blueprint: null,
        meta: {
          ok: false,
          code: 'STALE_ATTEMPT',
          message: `尝试 ${att.attemptId} 已存在交回快照，禁止事后撤销。`
        }
      };
    }
    let abortCheck = null;
    if (!allowIdentityBackfill && targetStatus === 'aborted' && att.mode === 'repair') {
      const sliceForAbort = att.sliceId ? findBlueprintSlice(bp, att.sliceId)?.slice : null;
      if (sliceForAbort) {
        abortCheck = verifyRepairAttemptAbortable(bp, sliceForAbort, att.attemptId, { dataDir, now });
        if (!abortCheck.ok) {
          return {
            blueprint: null,
            meta: {
              ok: false,
              code: 'STALE_ATTEMPT',
              message: abortCheck.reason
            }
          };
        }
      }
    }
    if (!allowIdentityBackfill) {
      att.status = targetStatus;
    }
    if (normalizedIdentity) {
      att.memberIdentity = normalizedIdentity;
      if (att.sliceId && ['implement', 'freeze', 'repair'].includes(att.mode)) {
        const ev = bp.runtime.sliceEvidence[att.sliceId] || {};
        bp.runtime.sliceEvidence[att.sliceId] = {
          ...ev,
          authors: dedupeStrings([...(ev.authors || []), normalizedIdentity]),
          ...(att.mode === 'repair' ? {
            repairers: dedupeStrings([...(ev.repairers || []), normalizedIdentity]),
            repairAuthorized: dedupeStrings([...(ev.repairAuthorized || []), normalizedIdentity])
          } : {})
        };
      }
    }
    if ((targetStatus === 'confirmed' || allowIdentityBackfill) && !att.confirmedAt) {
      att.confirmedAt = allowIdentityBackfill
        ? Math.max(att.requestedAt || 0, att.endedAt || now)
        : now;
    }
    if (reason) att.handoverReason = redactCredentialText(reason).slice(0, 240);
    if (!allowIdentityBackfill && (targetStatus === 'aborted' || targetStatus === 'retired' || targetStatus === 'handed_back')) {
      att.endedAt = now;
      if (att.sliceId) {
        const found = findBlueprintSlice(bp, att.sliceId);
        if (found && targetStatus === 'aborted' && found.slice.status === 'in_progress') {
          found.slice.status = 'pending';
          reconcilePhasePendingAfterAbort(bp, found.phase);
        }
        // 释放该切片持有的互斥资源锁（仅当没有其他活跃尝试持有同一资源时）
        if (bp.runtime?.activeResources) {
          for (const [resKey, holder] of Object.entries(bp.runtime.activeResources)) {
            if (holder?.holderId === att.sliceId) {
              delete bp.runtime.activeResources[resKey];
            }
          }
        }
      }
    }
    // unconfirmed_timeout 故意保留 slice.status === 'in_progress' 与租约，绝不按超时自动释放！
    const abortedRepairAudit = (!isTerminal && !allowIdentityBackfill && targetStatus === 'aborted' && att.mode === 'repair' && att.attemptId && att.sliceId)
      ? {
          sliceId: att.sliceId,
          attemptId: att.attemptId,
          expectedCheckpointDigest: abortCheck?.checkpointDigest || ''
        }
      : null;
    bp.updatedAt = now;
    return {
      blueprint: bp,
      meta: {
        ok: true,
        attempt: { ...att },
        ...(abortedRepairAudit ? { abortedRepairAudit } : {})
      }
    };
  });
  if (!res.updated) return res.meta || { ok: false, code: 'CONFIRM_FAILED', message: '更新尝试状态失败。' };
  const abortedRepairAudit = res.meta?.abortedRepairAudit || null;
  if (abortedRepairAudit?.sliceId && abortedRepairAudit?.attemptId) {
    const abortedSlice = findBlueprintSlice(res.blueprint, abortedRepairAudit.sliceId)?.slice || null;
    markBlueprintRepairAuditAborted(
      res.blueprint.id,
      abortedRepairAudit.sliceId,
      abortedRepairAudit.attemptId,
      {
        dataDir,
        now,
        expectedCheckpointDigest: abortedRepairAudit.expectedCheckpointDigest || '',
        sliceEvidenceStateKey: abortedSlice && res.blueprint?.orchestration ? sliceEvidenceKey(res.blueprint, abortedSlice) : ''
      }
    );
  }
  const cleanMeta = res.meta ? { ...res.meta } : {};
  delete cleanMeta.abortedRepairAudit;
  return { ...cleanMeta, boardPath: syncExecutionBoardFile(res.blueprint, { dataDir, now }), blueprint: res.blueprint };
}

/**
 * 显式占用或释放外部互斥资源锁（如后台测试库回归命令在退出前持有资源）
 */
export function manageBlueprintResource({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  action = 'acquire',
  resourceKey = '',
  resource = '',
  holderId = '',
  owner = 'coordinator',
  dataDir,
  now = Date.now()
} = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  const key = String(resourceKey || resource || '').trim();
  if (!targetPath || !existsSync(targetPath) || !key) {
    return { ok: false, code: 'INVALID_RESOURCE', message: '必须指定有效工作区与资源键 resourceKey。' };
  }
  const res = updateBlueprint(targetPath, (bp) => {
    if (!bp || !isV2Blueprint(bp)) return { blueprint: null, meta: { ok: false, code: 'V2_REQUIRED', message: '资源锁仅适用于 v2 蓝图。' } };
    if (bp.orchestration && workspaceRoot && relative(resolve(workspaceRoot), resolve(bp.workspaceRoot))) return { blueprint: null, meta: ownerError() };
    if (bp.orchestration && !conversationId) return { blueprint: null, meta: missingConversationError() };
    if (bp.orchestration && bp.activeConversationId !== conversationId) return { blueprint: null, meta: ownerError() };
    if (!bp.runtime) bp.runtime = sanitizeRuntime({});
    const schedule = evaluateBlueprintSchedule(bp, { checkWriteScopesConflict });
    if (action === 'acquire') {
      const existing = schedule.activeResources[key];
      if (existing && existing.holderId !== holderId) {
        return { blueprint: null, meta: { ok: false, code: 'RESOURCE_BUSY', message: `资源 ${key} 正被 ${existing.holderId} 占用。` } };
      }
      bp.runtime.activeResources[key] = {
        holderType: 'command',
        holderId: holderId || `cmd-${now}`,
        owner: owner || 'coordinator',
        attemptId: '',
        acquiredAt: now,
        status: 'active'
      };
    } else if (action === 'release') {
      delete bp.runtime.activeResources[key];
    } else {
      return { blueprint: null, meta: { ok: false, code: 'INVALID_ACTION', message: 'action 仅支持 acquire 或 release' } };
    }
    bp.updatedAt = now;
    return { blueprint: bp, meta: { ok: true, resourceKey: key, activeResources: { ...bp.runtime.activeResources } } };
  });
  if (!res.updated) return res.meta || { ok: false, code: 'RESOURCE_FAILED', message: '操作资源锁失败。' };
  return { ...res.meta, boardPath: syncExecutionBoardFile(res.blueprint, { dataDir, now }) };
}

/**
 * 显式触发切片或契约改版失效传播（仅失效受影响下游，无关切片证据保留）
 */
export function invalidateBlueprintTarget({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  sliceId = '',
  contractId = '',
  reason = '',
  dataDir,
  now = Date.now()
} = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!targetPath || !existsSync(targetPath)) {
    return { ok: false, code: 'BLUEPRINT_NOT_FOUND', message: '未找到 .tiangong/swarm-blueprint.json' };
  }
  const res = updateBlueprint(targetPath, (bp) => {
    if (!bp || !isV2Blueprint(bp)) return { blueprint: null, meta: { ok: false, code: 'V2_REQUIRED', message: '精确失效传播仅适用于 v2 蓝图。' } };
    if (bp.orchestration && workspaceRoot && relative(resolve(workspaceRoot), resolve(bp.workspaceRoot))) return { blueprint: null, meta: ownerError() };
    if (bp.orchestration && !conversationId) return { blueprint: null, meta: missingConversationError() };
    if (bp.orchestration && bp.activeConversationId !== conversationId) return { blueprint: null, meta: ownerError() };
    const impact = applyDownstreamInvalidation(bp, { changedSliceId: sliceId, changedContractId: contractId, reason, now });
    bp.updatedAt = now;
    return { blueprint: bp, meta: { ok: true, impact } };
  });
  if (!res.updated) return res.meta || { ok: false, code: 'INVALIDATE_FAILED', message: '失效传播执行失败。' };
  refreshBlueprintExperience(res.blueprint, {dataDir, now});
  return { ...res.meta, boardPath: syncExecutionBoardFile(res.blueprint, { dataDir, now }), blueprint: res.blueprint };
}

/** 旧工程只读预演与安全点迁移。只重建有原始证据的切片，永不通过手填终态补签。 */
export function migrateBlueprint({ workspaceRoot = '', blueprintPath = '', conversationId = '', dataDir, appDataDir,
  dryRun = false, mapping = {}, now = Date.now() } = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!targetPath || !existsSync(targetPath)) return { ok: false, code: 'BLUEPRINT_NOT_FOUND' };
  const unsafe = message => ({ ok: false, code: 'UNSAFE_MIGRATION_POINT', message });
  const res = withPlanFileLock(targetPath, (write, old) => {
    let raw;
    try { raw = JSON.parse(old); } catch { return { ok: false, code: 'BLUEPRINT_CORRUPTED' }; }
    const before = sanitizeBlueprint(raw);
    if (!before || (before.version === 3 && before.acceptanceVersion !== 1)) return { ok: false, code: 'UNSUPPORTED_VERSION' };
    if (before.kind !== 'engineering') return { ok: false, code: 'NOT_ENGINEERING' };
    if (before.version === 3) return requiresMigration(before) ? migrationRequired() : { ok: true, alreadyCurrent: true, blueprint: before };
    if (!before.workspaceRoot || (workspaceRoot && relative(resolve(workspaceRoot), resolve(before.workspaceRoot)))) return ownerError();
    if (!conversationId) return missingConversationError();
    if (!isSafeConversationId(conversationId) || (before.activeConversationId && conversationId !== before.activeConversationId)) return ownerError();
    if (before.approvalHash && before.approvalHash !== computeBlueprintHash(before)) return { ok: false, code: 'APPROVAL_MISMATCH', message: '旧图批准版本与当前定义不一致' };
    const archived = ['completed', 'abandoned'].includes(before.status);
    if (archived && !dryRun) return unsafe('已结束工程只允许预演，不重写历史；复验时另建工程并关联原始证据。');
    if (before.runtime?.cycle?.state === 'awaiting_fresh_session' && before.runtime?.cycle?.spawning) return unsafe('自动换脑正在拉起新会话，暂不可迁移');
    const allSlices = p => p.stages.build.waves.flatMap(w => w.slices);
    if (before.phases.flatMap(allSlices).some(s => s.status === 'in_progress') ||
        before.runtime?.attempts.some(a => ['reserved','confirmed','unconfirmed_timeout'].includes(a.status)) ||
        Object.keys(before.runtime?.activeResources || {}).length) return unsafe('存在在途切片、资源或待核实租约');
    const family = readConversationFamilySummaries(conversationId, { appDataDir, maxAncestorHops: 0, maxDescendantDepth: 32 });
    const anchor = family.find(r => r.conversationId === conversationId);
    if (!dryRun && (!anchor || anchor.parentConversationId || !anchor.workspaceUris?.some(uri => !relative(fileURLToPath(uri), before.workspaceRoot)))) {
      return unsafe('宿主根身份和工作区不可核实，仅可预演');
    }
    const members = family.filter(r => r.conversationId !== conversationId && !isSwarmSystemRoleName(r.agentName));
    if (members.some(r => !r.killed && (r.isRunning || r.notFullyIdle))) return unsafe('仍有在途成员');
    const bp = structuredClone(before);
    const inferredDepsCount = before.version === 1 ? expandLegacyDependencies(bp) : 0;
    const previous = bp.runtime || sanitizeRuntime({});
    const owners = new Set(before.phases.flatMap(allSlices).map(s => s.owner));
    const channels = new Set();
    for (const member of members) {
      if (member.parentConversationId !== conversationId) continue;
      if (owners.has(member.agentName)) channels.add('swarm');
      if (member.agentName === 'self' && owners.has(member.subagentDescriptor?.role)) channels.add('subagent');
    }
    const mode = before.orchestration || mapping.orchestration || (channels.size > 1 ? 'hybrid' : [...channels][0]);
    const issues = [];
    if (!mode) issues.push('旧工程无法唯一推断派工模式，请提供 orchestration');
    Object.assign(bp, { version: BLUEPRINT_VERSION, acceptanceVersion: 1, activeConversationId: conversationId,
      orchestration: mode, routingReason: before.routingReason || '旧工程安全点接管', paused: Boolean(before.paused),
      requirements: mapping.requirements || [], migratedFromVersion: before.version, status: 'needs_confirmation',
      approvalHash: '', updatedAt: now, runtime: sanitizeRuntime({ ...previous, coordinatorWriteLocked: true,
        contracts: {}, sliceEvidence: {}, phaseEvidence: {} }) });
    const pending = [], recovered = [];
    for (const phase of bp.phases) {
      const source = before.phases.find(p => p.id === phase.id);
      if (Object.hasOwn(mapping.regressionCommands || {}, phase.id)) phase.stages.land.regressionCmd = String(mapping.regressionCommands[phase.id]);
      for (const slice of allSlices(phase)) {
        if (Object.hasOwn(mapping.sliceCommands || {}, slice.id)) slice.verifyCmd = String(mapping.sliceCommands[slice.id]);
        if (['pending', 'blocked'].includes(slice.status)) continue;
        const original = allSlices(source).find(s => s.id === slice.id);
        const proof = original.verifyCmd === slice.verifyCmd && before.version === 2 && before.orchestration && original.status === 'accepted' && before.approvalHash &&
          !previous.sliceEvidence[slice.id]?.invalidated && checkSliceDelivery(before, source, original, 'accept', {dataDir, appDataDir, match: matchPathToScopes, now});
        slice.status = 'in_review';
        const prior = previous.sliceEvidence[slice.id];
        bp.runtime.sliceEvidence[slice.id] = { repairAuthorized: prior?.repairAuthorized || [], repairs: prior?.repairs || 0,
          reviewStatus: 'pending_migration_verification', generation: previous.generation };
        if (proof?.ok && prior?.outputDigest === proof.scopedDigest) {
          recovered.push(slice.id);
          bp.runtime.sliceEvidence[slice.id].reviewStatus = 'migration_replay';
        } else pending.push(slice.id);
      }
      delete phase.checkpoint;
      delete phase.stages.freeze.versionDigest;
      phase.stages.review.cleanZero = false;
      phase.stages.verify.evidence = '';
      phase.status = allSlices(phase).some(s => s.status !== 'pending') ? 'in_progress' : 'pending';
      for (const gate of BLUEPRINT_STAGES) phase.stages[gate].status = 'pending';
    }
    const proposal = sanitizeBlueprint(bp);
    const validation = validateBlueprint(proposal);
    issues.push(...validation.errors);
    const summary = { blueprintPath: targetPath, dryRun, archived, inferredDepsCount, pending, recovered,
      legacyUnverifiedCount: pending.length, issues, validation, blueprint: proposal };
    if (dryRun) return { ...summary, ok: true, migrated: false };
    if (issues.length) return { ...summary, ok: false, code: 'MIGRATION_VALIDATION_FAILED', message: issues[0] };
    const backupDir = join(getPluginDataDir(dataDir), 'blueprint-backups');
    const backupPath = join(backupDir, safeSignalIdentifier(before.id) + '-v' + before.version + '-' + randomUUID() + '.json');
    try {
      mkdirSync(backupDir, { recursive: true });
      atomicWriteFileSync(backupPath, old);
    } catch { return { ok: false, code: 'BACKUP_FAILED', message: '无法备份，未覆盖原图' }; }
    proposal.migratedBackupRef = backupPath.replaceAll('\\','/');
    proposal.confirmationReasons = ['请核对迁移后的依赖、派工模式和验收要求，未核实的历史结论不可放行', ...validation.confirmationReasons];
    write(proposal);
    return { ...summary, ok: true, migrated: true, backupPath };
  });
  if (res.migrated) {
    bindBlueprintConversation(conversationId, res.blueprint.workspaceRoot, {blueprintPath:targetPath,dataDir,now});
    res.boardPath = syncExecutionBoardFile(res.blueprint, { dataDir, now });
  }
  return res;
}

export function setBlueprintPaused({ workspaceRoot, blueprintPath, conversationId, paused, reason = '', force = false, dataDir, now = Date.now() }) {
  const path = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!path || !existsSync(path)) return ownerError();
  const result = updateBlueprint(path, bp => {
    if (!bp?.orchestration || (workspaceRoot && relative(resolve(workspaceRoot), resolve(bp.workspaceRoot)))) return { blueprint: null, meta: ownerError() };
    if (!conversationId) return { blueprint: null, meta: missingConversationError() };
    const isOwner = bp.activeConversationId === conversationId;
    const canPauseWaiting = paused === true && !bp.activeConversationId && bp.runtime?.cycle?.state === 'awaiting_fresh_session';
    if ((!isOwner && !canPauseWaiting) ||
        !['ready', 'executing'].includes(bp.status) || bp.approvalHash !== computeBlueprintHash(bp)) return { blueprint: null, meta: ownerError() };
    if (!paused && bp.runtime?.cycle?.state === 'hard_stopped' && !force) {
      return { blueprint: null, meta: { ok: false, code: 'HARD_STOPPED_REQUIRES_CONFIRM', message: '蓝图已触发无进展/上限硬停，须经用户确认后附 --force 恢复或由新会话 claim --force 接管' } };
    }
    if (bp.paused && !paused && bp.runtime) bp.runtime.resumedAt = now;
    bp.paused = paused === true;
    if (bp.runtime?.cycle) {
      if (bp.paused) {
        bp.runtime.cycle.state = 'paused';
        bp.runtime.cycle.pauseReason = String(reason || 'user_pause').trim().slice(0, 240);
        bp.runtime.cycle.spawning = null;
      } else {
        if (bp.runtime.cycle.state === 'hard_stopped') {
          bp.runtime.cycle.noProgressCycles = 0;
        }
        bp.runtime.cycle.state = 'running';
        bp.runtime.cycle.pauseReason = '';
        bp.runtime.cycle.hardStopReason = '';
        bp.runtime.cycle.spawnFailCount = 0;
        bp.runtime.cycle.spawning = null;
      }
    }
    bp.updatedAt = now;
    return { blueprint: bp };
  }, { allowPause: true });
  if (!result.updated) return result.meta || ownerError();
  registerActiveBlueprint({
    workspaceRoot: result.blueprint.workspaceRoot,
    blueprintPath: path,
    blueprintId: result.blueprint.id,
    title: result.blueprint.projectTitle || result.blueprint.goal || '',
    projectId: result.blueprint.runtime?.projectId || '',
    model: result.blueprint.runtime?.model || '',
    activeConversationId: result.blueprint.activeConversationId,
    cycleState: result.blueprint.runtime?.cycle?.state || (result.blueprint.paused ? 'paused' : 'running'),
    paused: Boolean(result.blueprint.paused),
    now
  }, { dataDir });
  return { ok: true, paused: result.blueprint.paused, cycle: result.blueprint.runtime?.cycle || null, boardPath: syncExecutionBoardFile(result.blueprint, { dataDir, now }) };
}

/** 人工批准蓝图，未接受的降级不能自动解锁。 */
export function approveBlueprint({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  acceptDegradation = true,
  dataDir, appDataDir,
  now = Date.now()
} = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!targetPath || !existsSync(targetPath)) {
    return { ok: false, code: 'BLUEPRINT_NOT_FOUND', message: '未找到 .tiangong/swarm-blueprint.json' };
  }

  const res = updateBlueprint(targetPath, (cur) => {
    if (!cur) {
      return { blueprint: null, meta: { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' } };
    }
    if (cur.orchestration && workspaceRoot && relative(resolve(workspaceRoot), resolve(cur.workspaceRoot))) {
      return { blueprint: null, meta: ownerError() };
    }
    if (cur.orchestration && !conversationId) {
      return { blueprint: null, meta: missingConversationError() };
    }
    if (cur.orchestration && cur.activeConversationId !== conversationId) {
      return { blueprint: null, meta: ownerError() };
    }
    if (cur.orchestration && cur.status !== 'needs_confirmation') return { blueprint: null, meta: { ok: false, code: 'NOT_WAITING' } };
    cur.confirmationReasons = [];
    cur.openQuestions = [];
    if (acceptDegradation && cur.envCheck.gaps.length) {
      cur.envCheck.userAcceptedDegradation = true;
    }
    const validation = validateBlueprint(cur);
    if (!validation.ok) {
      return { blueprint: null, meta: { ok: false, code: 'VALIDATION_FAILED', validation, blueprintPath: targetPath } };
    }
    if (cur.orchestration && validation.needsConfirmation) {
      return { blueprint: null, meta: { ok: false, code: 'NEEDS_CONFIRMATION', validation } };
    }
    cur.status = 'ready';
    cur.approvalHash = computeBlueprintHash(cur);
    if (cur.migratedFromVersion) {
      const backupDir = resolve(getPluginDataDir(dataDir), 'blueprint-backups');
      if (!cur.migratedBackupRef || relative(backupDir, dirname(resolve(cur.migratedBackupRef)))) return {meta:migrationRequired()};
      const before = readBlueprint(cur.migratedBackupRef);
      if (!before || before.id !== cur.id || before.createdAt !== cur.createdAt || before.version !== cur.migratedFromVersion ||
          relative(cur.workspaceRoot, before.workspaceRoot) || (before.approvalHash && before.approvalHash !== computeBlueprintHash(before))) return {meta:migrationRequired()};
      for (const phase of cur.phases) {
        const opts = { dataDir, appDataDir, now, match:matchPathToScopes };
        if (before.version === 2 && before.approvalHash) transferBlueprintBaseline(cur,phase,before.approvalHash,opts);
        const slices = phase.stages.build.waves.flatMap(w => w.slices);
        for (const slice of slices) {
          const ev = cur.runtime.sliceEvidence[slice.id];
          if (ev?.reviewStatus !== 'migration_replay') continue;
          const proof = recoverMigratedSlice(before,cur,phase,slice,opts);
          if (!proof) { ev.reviewStatus = 'pending_migration_verification'; continue; }
          Object.assign(ev,{ verifyCmd:slice.verifyCmd, outputDigest:proof.scopedDigest, receiptRef:proof.receiptRef,
            verifyAt:before.runtime.sliceEvidence[slice.id].verifyAt, verifyPassed:true, reviewStatus:'passed', authors:proof.authors,
            repairers:proof.repairers, reviewers:proof.reviewers, independenceLevel:proof.independenceLevel });
          slice.status = 'accepted';
          for (const key of slice.producesContracts) cur.runtime.contracts[key] = {status:'frozen', producerSliceId:slice.id,
            versionDigest:proof.scopedDigest, files:slice.writeScopes, generation:cur.runtime.generation, checkedAt:now, frozenAt:now};
        }
        if (slices.length && slices.every(s => hasAcceptedSlice(cur,s))) phase.stages.build.status = 'completed';
      }
    }
    if (conversationId) cur.activeConversationId = conversationId;
    cur.updatedAt = now;
    return { blueprint: cur, meta: { ok: true } };
  });

  if (!res.updated) {
    return res.meta || { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' };
  }
  const saved = res.blueprint;
  if (conversationId) {
    bindBlueprintConversation(conversationId, saved.workspaceRoot, { blueprintPath: targetPath, dataDir, now });
  }
  if (isV2Blueprint(saved) && saved.orchestration && saved.status === 'ready' && existsSync(join(saved.workspaceRoot, '.git'))) {
    for (const p of saved.phases) {
      captureBlueprintBaseline(saved, p, { dataDir, now });
    }
  }
  const boardPath = syncExecutionBoardFile(saved, { dataDir, now });
  return { ok: true, blueprintPath: targetPath, boardPath, blueprint: saved };
}

/**
 * 推进指定 Phase 的某一段（freeze / build / review / verify / land）或单个切片状态
 * - 若推进 land 为 completed，自动评估自动换脑红线并返回 cycleCheck 结果
 * - 若全部 Phase 均已闭环，同步调用 stopRelayChain 结束接力链，防止旧接力态污染后续新任务
 */
export function advanceBlueprintStage({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  phaseId = '',
  stage = '',
  sliceId = '',
  status = 'completed',
  summary = '',
  evidence = '',
  commitHash = '',
  rounds,
  cleanZero,
  depGraph = null,
  dataDir,
  appDataDir,
  quotaSamplesPath,
  now = Date.now()
} = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!targetPath || !existsSync(targetPath)) {
    return { ok: false, code: 'BLUEPRINT_NOT_FOUND', message: '未找到 .tiangong/swarm-blueprint.json' };
  }

  const cleanStage = String(stage || '').trim().toLowerCase();
  if (!sliceId && !BLUEPRINT_STAGES.includes(cleanStage)) {
    return { ok:false, code:'INVALID_STAGE', message:'无效的阶段门：' + redactCredentialText(cleanStage) };
  }

  const depGraphOpt = depGraph ? { depGraph } : {};
  let inReviewAuditBackfill = null;
  let couplingInfo = null;
  const captureCoupling = (res) => {
    if (!res || typeof res !== 'object') return;
    const src = res.couplingSource || res.review?.couplingSource || '';
    const files = Array.isArray(res.codegraphImpactedFiles)
      ? res.codegraphImpactedFiles
      : (Array.isArray(res.review?.codegraphImpactedFiles) ? res.review.codegraphImpactedFiles : null);
    if (src || files) {
      couplingInfo = {
        ...(src ? { couplingSource: src } : {}),
        ...(files ? { codegraphImpactedFiles: [...files] } : {})
      };
    }
  };
  const rmw = updateBlueprint(targetPath, (cur) => {
    inReviewAuditBackfill = null;
    couplingInfo = null;
    if (!cur) {
      return { blueprint: null, meta: { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' } };
    }
    const v2 = isV2Blueprint(cur);
    let nextStatus = sliceId ? sanitizeSliceStatus(status, cur.version || 1, 'completed') : sanitizeStageStatus(status, 'completed');

    if (cur.orchestration && workspaceRoot && relative(resolve(workspaceRoot), resolve(cur.workspaceRoot))) {
      return { blueprint: null, meta: ownerError() };
    }
    if (cur.orchestration && !conversationId) {
      return { blueprint: null, meta: missingConversationError() };
    }
    if (cur.orchestration && cur.activeConversationId !== conversationId) {
      return { blueprint: null, meta: ownerError() };
    }
    if (cur.status === 'draft' || cur.status === 'needs_confirmation' || cur.status === 'abandoned') {
      return {
        blueprint: null,
        meta: {
          ok: false,
          code: 'BLUEPRINT_NOT_EXECUTABLE',
          message: `蓝图当前处于 ${cur.status} 状态，请先通过校验/确认（approve）后再推进阶段`
        }
      };
    }

    if (cur.orchestration && (cur.paused || cur.status === 'completed' || cur.approvalHash !== computeBlueprintHash(cur) || !validateBlueprint(cur).ok)) {
      return { blueprint: null, meta: { ok: false, code: 'PLAN_NOT_CURRENT', message: '暂停、已结束或审批指纹不符。' } };
    }
    // v2 支持跨阶段按 sliceId 全图定位所属阶段，不再局限于单个 activePhase
    let foundSliceMeta = null;
    if (sliceId && v2) {
      foundSliceMeta = findBlueprintSlice(cur, sliceId);
      if (!foundSliceMeta) {
        return {
          blueprint: null,
          meta: { ok: false, code: 'SLICE_NOT_FOUND', message: `全图未找到切片 "${safeSignalIdentifier(sliceId)}"` }
        };
      }
      if (phaseId && foundSliceMeta.phase.id !== safeSignalIdentifier(phaseId)) {
        return {
          blueprint: null,
          meta: { ok: false, code: 'SLICE_NOT_FOUND', message: `阶段 ${safeSignalIdentifier(phaseId)} 中未找到切片 "${safeSignalIdentifier(sliceId)}"` }
        };
      }
    }

    const targetPhase = foundSliceMeta
      ? foundSliceMeta.phase
      : (phaseId
          ? cur.phases.find((p) => p.id === safeSignalIdentifier(phaseId))
          : getActiveBlueprintPhase(cur));
    if (!targetPhase) {
      return { blueprint: null, meta: { ok: false, code: 'PHASE_NOT_FOUND', message: `未找到阶段 "${safeSignalIdentifier(phaseId)}"` } };
    }

    if (cur.orchestration) {
      const inFinalOnlyReviewRepair = Boolean(
        sliceId && isFinalOnlyCrossPhaseRepair(cur, foundSliceMeta?.slice, foundSliceMeta?.phase)
      );
      if (sliceId && nextStatus === 'in_review' && foundSliceMeta?.slice.status === 'accepted' && !inFinalOnlyReviewRepair) {
        applyDownstreamInvalidation(cur, { changedSliceId:sliceId, reason:'已验收切片重新交回', now });
      }
      if (!sliceId && ['build','review','verify','land'].includes(cleanStage) &&
          (nextStatus === 'completed' || cleanStage !== 'build')) {
        const slicesToConfirm = [...targetPhase.stages.build.waves.flatMap(w => w.slices)];
        if (getBlueprintReviewScope(cur) === 'final_only' && isFinalReviewPhase(cur, targetPhase) &&
            Array.isArray(cur.runtime?.finalReviewRepairedSlices) && cur.runtime.finalReviewRepairedSlices.length > 0) {
          const seenIds = new Set(slicesToConfirm.map(s => s.id));
          for (const sid of cur.runtime.finalReviewRepairedSlices) {
            if (seenIds.has(sid)) continue;
            const foundRepaired = findBlueprintSlice(cur, sid);
            if (foundRepaired?.slice) {
              slicesToConfirm.push(foundRepaired.slice);
              seenIds.add(sid);
            }
          }
        }
        const missing = slicesToConfirm.filter(s => !hasAcceptedSlice(cur, s));
        if (missing.length) return { blueprint:null, meta:{ok:false,code:'PENDING_ACCEPTANCE',message:'未核实切片：' + missing.map(s=>s.id).join('、')} };
        const phasesToVerifyStored = [targetPhase.id];
        if (getBlueprintReviewScope(cur) === 'final_only' && isFinalReviewPhase(cur, targetPhase) &&
            Array.isArray(cur.runtime?.finalReviewRepairedSlices) && cur.runtime.finalReviewRepairedSlices.length > 0) {
          for (const sid of cur.runtime.finalReviewRepairedSlices) {
            const foundRepaired = findBlueprintSlice(cur, sid);
            if (foundRepaired?.phase?.id && !phasesToVerifyStored.includes(foundRepaired.phase.id)) {
              phasesToVerifyStored.push(foundRepaired.phase.id);
            }
          }
        }
        for (const verifyPid of phasesToVerifyStored) {
          const current = verifyStoredDelivery(cur, { dataDir, now, match: matchPathToScopes, phaseId: verifyPid });
          if (!current.ok) return { blueprint:null, meta:current };
        }
      }
      if (v2) {
        if (nextStatus === 'skipped') {
          return { blueprint: null, meta: { ok: false, code: 'STAGE_ORDER', message: '编排蓝图不可跳过必经门禁或切片' } };
        }
        if (!sliceId) {
          const index = BLUEPRINT_STAGES.indexOf(cleanStage);
          const unmet = BLUEPRINT_STAGES.slice(0, index).filter(key => {
            const st = targetPhase.stages[key].status;
            return st !== 'completed' && st !== 'skipped';
          });
          if (unmet.length) {
            return { blueprint: null, meta: { ok: false, code: 'STAGE_ORDER', message: `阶段 ${targetPhase.id} 不可跳过前置门：${unmet.join('、')}` } };
          }
        }
      } else {
        const index = BLUEPRINT_STAGES.indexOf(sliceId ? 'build' : cleanStage);
        const unmet = BLUEPRINT_STAGES.slice(0, index).filter(key => targetPhase.stages[key].status !== 'completed' && targetPhase.stages[key].status !== 'skipped');
        if (targetPhase !== getActiveBlueprintPhase(cur) || unmet.length || nextStatus === 'skipped') {
          return { blueprint: null, meta: { ok: false, code: 'STAGE_ORDER', message: '不可跳过当前阶段或前置门：' + unmet.join('、') } };
        }
      }
    }
    if (cur.orchestration && sliceId && nextStatus === 'pending') {
      return { blueprint: null, meta: { ok: false, code: 'RECONCILE_REQUIRED', message: '不能直接解除预占，先核实成员并走 reassign 或 confirm 交接。' } };
    }
    if (cur.orchestration && !sliceId && cleanStage === 'freeze' && nextStatus === 'completed' &&
        !captureBlueprintBaseline(cur, targetPhase, { dataDir, now })) {
      return { blueprint: null, meta: { ok: false, code: 'BASELINE_UNAVAILABLE', message: '无法冻结工作树基线，禁止把未知变更归给新成员。' } };
    }
    if (cur.orchestration && !sliceId && ['review', 'verify', 'land'].includes(cleanStage)) {
      const skipMidPhaseReview = getBlueprintReviewScope(cur) === 'final_only' && !isFinalReviewPhase(cur, targetPhase);
      if (skipMidPhaseReview && cleanStage === 'review') {
        targetPhase.stages.review.status = 'skipped';
        targetPhase.stages.review.cleanZero = false;
        nextStatus = 'skipped';
      } else {
        const startReview = cleanStage === 'review' && nextStatus === 'in_progress';
        if (startReview || nextStatus === 'completed') {
          if (skipMidPhaseReview && !targetPhase.checkpoint) {
            const autoCp = checkBlueprintDelivery(cur, targetPhase, 'checkpoint', { dataDir, appDataDir, now, match: matchPathToScopes, ...depGraphOpt });
            captureCoupling(autoCp);
            if (!autoCp.ok) return { blueprint: null, meta: autoCp };
          }
          const proof = checkBlueprintDelivery(cur, targetPhase, startReview ? 'checkpoint' : cleanStage,
            { dataDir, appDataDir, now, match: matchPathToScopes, ...depGraphOpt });
          captureCoupling(proof);
          if (!proof.ok) return { blueprint: null, meta: proof };
          if (!startReview) {
            if (targetPhase.checkpoint) {
              targetPhase.checkpoint.authors = proof.authors;
              targetPhase.checkpoint.reviewers = proof.reviewers;
            }
            if (cleanStage === 'review') {
              rounds = (targetPhase.checkpoint?.repairs || 0) + 1;
              cleanZero = true;
            }
            if (v2) {
              if (!cur.runtime) cur.runtime = sanitizeRuntime({});
              cur.runtime.phaseEvidence[targetPhase.id] = {
                ...(cur.runtime.phaseEvidence[targetPhase.id] || {}),
                digest: targetPhase.checkpoint?.digest || '',
                verifiedAt: now,
                authors: proof.authors,
                reviewers: proof.reviewers,
                finalAudited: Boolean(proof.finalRequired),
                visualVerified: Boolean(targetPhase.stages.verify.visualCheck && cleanStage !== 'review'),
                regressionPassed: cleanStage !== 'review',
                invalidated: false, landed: cleanStage === 'land', receiptRef: proof.receiptRef || '', checks: proof.checks || [],
                generation: cur.runtime.generation || 1
              };
            }
          }
        }
      }
    }
    if (cur.status === 'ready') {
      cur.status = 'executing';
    }
    if (targetPhase.status === 'pending') {
      targetPhase.status = 'in_progress';
    }

    if (sliceId) {
      let foundSlice = foundSliceMeta?.slice || null;
      if (!foundSlice) {
        for (const w of targetPhase.stages.build.waves) {
          const hit = w.slices.find((s) => s.id === safeSignalIdentifier(sliceId));
          if (hit) {
            foundSlice = hit;
            break;
          }
        }
      }
      if (!foundSlice) {
        return {
          blueprint: null,
          meta: { ok: false, code: 'SLICE_NOT_FOUND', message: `阶段 ${targetPhase.id} 中未找到切片 "${safeSignalIdentifier(sliceId)}"` }
        };
      }

      if (v2) {
        if (!cur.runtime) cur.runtime = sanitizeRuntime({});
        if (cur.orchestration && nextStatus === 'accepted' && foundSlice.status !== 'in_review') {
          return { blueprint:null, meta:{ok:false,code:'SLICE_REVIEW_REQUIRED',message:'请先交回切片并建立当前版本审查快照'} };
        }
        if (cur.orchestration && nextStatus === 'completed') {
          return {
            blueprint: null,
            meta: {
              ok: false,
              code: 'SLICE_REVIEW_REQUIRED',
              message: 'v2 编排切片交回写权请使用 --status in_review，通过独立复核与机检验收后再使用 --status accepted。'
            }
          };
        }
        // in_review（交回写权，进入独立审改）
        if (nextStatus === 'in_review') {
          let snapDigest = '';
          if (cur.orchestration) {
            const wasInvalidated = Boolean(cur.runtime.sliceEvidence[foundSlice.id]?.invalidated);
            if (wasInvalidated) {
              const unmet = collectUnmetSlicePrerequisites(cur, targetPhase, foundSlice);
              if (unmet.length > 0) {
                return {
                  blueprint: null,
                  meta: {
                    ok: false,
                    code: 'UPSTREAM_UNSATISFIED',
                    message: `切片 ${foundSlice.id} 因上游变更已失效，且前置依赖尚未重新满足（${unmet.join('、')}），暂不可重建审查快照。`
                  }
                };
              }
            }
            // 交回前先尝试从宿主回执为尚未确认的活跃可写租约自动补齐成员身份，避免空身份静默落入 handed_back 死锁
            for (const att of cur.runtime.attempts) {
              if (att.sliceId !== foundSlice.id || !['reserved', 'unconfirmed_timeout'].includes(att.status) ||
                  !['implement', 'freeze', 'repair'].includes(att.mode) || (att.memberIdentity && att.confirmedAt)) {
                continue;
              }
              const resolved = resolveAttemptHostIdentity(cur, att, { appDataDir, now });
              if (resolved.ok) {
                att.memberIdentity = resolved.memberIdentity;
                att.confirmedAt = resolved.confirmedAt;
                const prevEv = cur.runtime.sliceEvidence[foundSlice.id] || {};
                cur.runtime.sliceEvidence[foundSlice.id] = {
                  ...prevEv,
                  authors: dedupeStrings([...(prevEv.authors || []), resolved.memberIdentity]),
                  ...(att.mode === 'repair' ? {
                    repairers: dedupeStrings([...(prevEv.repairers || []), resolved.memberIdentity]),
                    repairAuthorized: dedupeStrings([...(prevEv.repairAuthorized || []), resolved.memberIdentity])
                  } : {})
                };
              } else if (resolved.ambiguous || att.status === 'unconfirmed_timeout') {
                return {
                  blueprint: null,
                  meta: {
                    ok: false,
                    code: 'ATTEMPT_UNCONFIRMED',
                    message: `${resolved.reason || `切片 ${foundSlice.id} 存在未核实的超时派工（${att.attemptId}）`}，请先运行 blueprint-cli confirm 对账后再交回 in_review。`
                  }
                };
              }
            }
            const cp = checkSliceDelivery(cur, targetPhase, foundSlice, 'checkpoint', { dataDir, appDataDir, match: matchPathToScopes, now, forceRefresh: wasInvalidated, ...depGraphOpt });
            captureCoupling(cp);
            if (!cp.ok) return { blueprint: null, meta: cp };
            snapDigest = cp.scopedDigest;
            cur.runtime.sliceEvidence[foundSlice.id] = {
              ...(cur.runtime.sliceEvidence[foundSlice.id] || {}),
              outputDigest: cp.scopedDigest,
              verifyCmd: foundSlice.verifyCmd,
              reviewStatus: 'in_review', verifyPassed: false, receiptRef: '', reviewers: [],
              repairs: cp.checkpoint?.repairs || 0,
              generation: cur.runtime.generation || 1,
              invalidated: false
            };
          } else if (cur.workspaceRoot && existsSync(join(cur.workspaceRoot, '.git'))) {
            const scopedSnap = captureScopedBlueprintSnapshot(cur.workspaceRoot, {
              scopes: foundSlice.writeScopes,
              inputs: foundSlice.inputs || [],
              approvalHash: cur.approvalHash || '',
              match: matchPathToScopes
            });
            if (scopedSnap?.ok && scopedSnap.scopedDigest) {
              snapDigest = scopedSnap.scopedDigest;
            }
          }
          // 释放本切片的活跃可写租约与资源锁
          const handedBackRepairAttemptIds = [];
          let handedBackNonRepair = false;
          for (const att of cur.runtime.attempts) {
            if (att.sliceId === foundSlice.id && ['reserved', 'confirmed', 'unconfirmed_timeout'].includes(att.status) && ['implement', 'freeze', 'repair'].includes(att.mode)) {
              att.status = 'handed_back';
              att.endedAt = now;
              if (snapDigest) att.snapshotAfter = snapDigest;
              if (att.mode === 'repair' && att.attemptId) {
                handedBackRepairAttemptIds.push(att.attemptId);
              } else if (att.mode !== 'repair') {
                handedBackNonRepair = true;
              }
            }
          }
          let foundLatestWritableAttempt = false;
          if (handedBackRepairAttemptIds.length === 0 && !handedBackNonRepair && snapDigest) {
            for (let i = cur.runtime.attempts.length - 1; i >= 0; i -= 1) {
              const att = cur.runtime.attempts[i];
              if (att && att.sliceId === foundSlice.id && ['implement', 'freeze', 'repair'].includes(att.mode)) {
                foundLatestWritableAttempt = true;
                if (att.mode === 'repair' && ['handed_back', 'retired'].includes(att.status) && !att.snapshotAfter) {
                  att.snapshotAfter = snapDigest;
                  if (att.attemptId) handedBackRepairAttemptIds.push(att.attemptId);
                }
                break;
              }
            }
          }
          if (snapDigest && (handedBackRepairAttemptIds.length > 0 || (!handedBackNonRepair && !foundLatestWritableAttempt))) {
            inReviewAuditBackfill = {
              sliceId: foundSlice.id,
              snapDigest,
              attemptIds: handedBackRepairAttemptIds
            };
          }
          if (cur.runtime.activeResources) {
            for (const [resKey, holder] of Object.entries(cur.runtime.activeResources)) {
              if (holder?.holderId === foundSlice.id) {
                delete cur.runtime.activeResources[resKey];
              }
            }
          }
          foundSlice.status = 'in_review';
        } else if (nextStatus === 'accepted') {
          // accepted（切片独立审查与验收通过，释放下游依赖及契约）
          if (cur.runtime?.sliceEvidence?.[foundSlice.id]?.invalidated) {
            return {
              blueprint: null,
              meta: {
                ok: false,
                code: 'SLICE_INVALIDATED',
                message: `切片 ${foundSlice.id} 因上游变更已失效，请待上游重新验收后通过 advance --slice ${foundSlice.id} --status in_review 重建快照并复核，或先通过 grant-repair 授修。`
              }
            };
          }
          if (cur.orchestration) {
            const unmet = collectUnmetSlicePrerequisites(cur, targetPhase, foundSlice);
            if (unmet.length > 0) {
              return {
                blueprint: null,
                meta: {
                  ok: false,
                  code: 'UPSTREAM_UNSATISFIED',
                  message: `切片 ${foundSlice.id} 存在未满足的前置依赖（${unmet.join('、')}），暂不可验收放行。`
                }
              };
            }
          }
          const proof = checkSliceDelivery(cur, targetPhase, foundSlice, 'accept', { dataDir, appDataDir, match: matchPathToScopes, now, ...depGraphOpt });
          captureCoupling(proof);
          if (!proof.ok) return { blueprint: null, meta: proof };
          const outDigest = proof.scopedDigest;

          // 释放任何尚未关闭的尝试与本切片持有的资源锁
          for (const att of cur.runtime.attempts) {
            if (att.sliceId === foundSlice.id && ['reserved', 'confirmed'].includes(att.status)) {
              att.status = 'handed_back';
              att.endedAt = now;
              if (!att.snapshotAfter) att.snapshotAfter = outDigest;
            }
          }
          if (cur.runtime.activeResources) {
            for (const [resKey, holder] of Object.entries(cur.runtime.activeResources)) {
              if (holder?.holderId === foundSlice.id) {
                delete cur.runtime.activeResources[resKey];
              }
            }
          }
          const prevEv = cur.runtime.sliceEvidence[foundSlice.id] || {};
          cur.runtime.sliceEvidence[foundSlice.id] = {
            ...prevEv,
            outputDigest: outDigest,
            verifyCmd: foundSlice.verifyCmd,
            verifyPassed: true,
            verifyAt: now,
            reviewStatus: 'passed',
            reviewRound: (Number(prevEv.reviewRound) || 0) + 1,
            // proof 已包含全部在册作者和返修者，审查身份只绑定本次快照。
            authors: proof.authors,
            repairers: proof.repairers,
            reviewers: proof.reviewers,
            boardHistoryRead: Boolean(proof?.boardHistoryRead),
            independenceLevel: proof.independenceLevel, receiptRef: proof.receiptRef,
            generation: cur.runtime.generation || 1,
            invalidated: false
          };
          foundSlice.status = 'accepted';

          // 若该切片生产契约，冻结对应契约并按需完成阶段 freeze 门
          for (const cid of (foundSlice.producesContracts || [])) {
            const prevContract = cur.runtime.contracts[cid];
            const contractChanged = Boolean(prevContract?.versionDigest && prevContract.versionDigest !== outDigest);
            cur.runtime.contracts[cid] = {
              status: 'frozen',
              producerSliceId: foundSlice.id,
              versionDigest: outDigest,
              frozenAt: now,
              checkedAt: now,
              files: [...foundSlice.writeScopes],
              generation: cur.runtime.generation || 1
            };
            if (contractChanged) {
              applyDownstreamInvalidation(cur, { changedContractId: cid, reason: `契约 ${cid} 产出了新版本，需复核受影响下游`, now });
              cur.runtime.contracts[cid].status = 'frozen';
              delete cur.runtime.contracts[cid].invalidated;
            }
          }
          if (foundSlice.kind === 'freeze') {
            const phaseFreezeSlices = targetPhase.stages.build.waves.flatMap(w => w.slices).filter(s => s.kind === 'freeze');
            if (phaseFreezeSlices.length > 0 && phaseFreezeSlices.every(s => s.status === 'accepted')) {
              targetPhase.stages.freeze.status = 'completed';
              targetPhase.stages.freeze.versionDigest = outDigest;
              targetPhase.stages.freeze.checkedAt = now;
              if (cur.orchestration && existsSync(join(cur.workspaceRoot, '.git'))) {
                captureBlueprintBaseline(cur, targetPhase, { dataDir, now });
              }
            }
          }
        } else {
          const wasAccepted = foundSlice.status === 'accepted' || foundSlice.status === 'in_review';
          if (cur.orchestration && nextStatus === 'in_progress') {
            if (wasAccepted) {
              return {
                blueprint: null,
                meta: {
                  ok: false,
                  code: 'REPAIR_GRANT_REQUIRED',
                  message: `编排切片 ${foundSlice.id} 已处于 ${foundSlice.status}，重新修改必须通过 grant-repair 授予受控修复权并登记不可自证名单。`
                }
              };
            }
            return {
              blueprint: null,
              meta: {
                ok: false,
                code: 'DISPATCH_CLAIM_REQUIRED',
                message: `编排切片 ${foundSlice.id} 不可手工 advance 为 in_progress；请直接调用 swarm.add 或 invoke_subagent 由钩子自动原子预占并生成派工记录。`
              }
            };
          }
          foundSlice.status = nextStatus;
          if (nextStatus === 'blocked' && summary) foundSlice.blockedReason = redactCredentialText(summary).slice(0, 240);
          if (wasAccepted && (nextStatus === 'in_progress' || nextStatus === 'blocked')) {
            applyDownstreamInvalidation(cur, { changedSliceId: foundSlice.id, reason: `切片 ${foundSlice.id} 状态变更为 ${nextStatus}`, now });
          }
        }

        const allSlices = targetPhase.stages.build.waves.flatMap((w) => w.slices);
        if (allSlices.length > 0 && allSlices.every(s => hasAcceptedSlice(cur, s))) {
          targetPhase.stages.build.status = 'completed';
          const hasFreezeItems = (targetPhase.stages.freeze?.sharedFiles?.length || 0) > 0 ||
            (targetPhase.stages.freeze?.contracts?.length || 0) > 0 ||
            allSlices.some(s => s.kind === 'freeze');
          if (targetPhase.stages.freeze.status === 'pending' && !hasFreezeItems) {
            targetPhase.stages.freeze.status = 'completed';
            targetPhase.stages.freeze.checkedAt = now;
          }
        } else {
          targetPhase.stages.build.status = allSlices.some((s) => s.status !== 'pending') ? 'in_progress' : 'pending';
        }
      } else {
        foundSlice.status = nextStatus;
        const allSlices = targetPhase.stages.build.waves.flatMap((w) => w.slices);
        if (allSlices.length > 0 && allSlices.every((s) => s.status === 'completed' || s.status === 'skipped')) {
          targetPhase.stages.build.status = 'completed';
        } else {
          targetPhase.stages.build.status = allSlices.some((s) => s.status !== 'pending') ? 'in_progress' : 'pending';
        }
      }
    } else {
      const stObj = targetPhase.stages[cleanStage];
      stObj.status = nextStatus;
      if (cleanStage === 'freeze') {
        if (summary) stObj.note = summary;
        if (v2 && nextStatus === 'completed') {
          if (!cur.runtime) cur.runtime = sanitizeRuntime({});
          const snap = cur.workspaceRoot && existsSync(join(cur.workspaceRoot, '.git'))
            ? (stObj.sharedFiles.length > 0
                ? captureScopedBlueprintSnapshot(cur.workspaceRoot, { scopes: stObj.sharedFiles, approvalHash: cur.approvalHash || '', match: matchPathToScopes })
                : captureBlueprintSnapshot(cur.workspaceRoot))
            : null;
          if (cur.orchestration && !snap?.ok) return {meta:{ok:false,code:'BASELINE_UNAVAILABLE',message:'无法核实当前契约快照'}};
          const freezeDigest = snap?.ok ? (snap.scopedDigest || snap.digest) : `freeze-${targetPhase.id}-${now}`;
          stObj.versionDigest = freezeDigest;
          stObj.checkedAt = now;
          if (!cur.runtime.baseline && snap?.ok) {
            cur.runtime.baseline = {
              frozenAt: now,
              digest: snap.digest,
              capturedByRoot: cur.activeConversationId,
              preExistingDirtyCount: (snap.files || []).length
            };
          }
          for (const cid of (stObj.contracts || [])) {
            const existing = cur.runtime.contracts[cid];
            if (!existing || !existing.producerSliceId) {
              cur.runtime.contracts[cid] = {
                status: 'frozen',
                producerSliceId: '',
                versionDigest: freezeDigest,
                frozenAt: now,
                checkedAt: now,
                files: [...(stObj.sharedFiles || [])],
                generation: cur.runtime.generation || 1
              };
            }
          }
        }
      }
      if (cleanStage === 'build' && summary) stObj.summary = summary;
      if (cleanStage === 'review') {
        if (summary) stObj.note = summary;
        if (nextStatus === 'skipped') {
          stObj.cleanZero = false;
        } else {
          if (Number.isFinite(Number(rounds))) stObj.rounds = Math.max(0, Math.floor(Number(rounds)));
          if (typeof cleanZero === 'boolean') stObj.cleanZero = cleanZero;
          if (nextStatus === 'completed' && cleanZero === undefined) stObj.cleanZero = true;
        }
      }
      if (cleanStage === 'verify') {
        if (evidence || summary) stObj.evidence = evidence || summary;
      }
      if (cleanStage === 'land') {
        if (summary) stObj.summary = summary;
        if (commitHash) {
          stObj.commitHash = commitHash;
          targetPhase.baselineCommit = commitHash;
        }
        if (nextStatus === 'completed') {
          targetPhase.status = 'completed';
          if (summary) targetPhase.summary = summary;
          if (!v2) {
            const nextPending = cur.phases.find((p) => p.status === 'pending');
            if (nextPending) {
              nextPending.status = 'in_progress';
            }
          }
          if (cur.phases.every((p) => p.status === 'completed' || p.status === 'skipped')) {
            if (cur.kind === 'engineering') {
              const finalRepairedIds = Array.isArray(cur.runtime?.finalReviewRepairedSlices) ? cur.runtime.finalReviewRepairedSlices : [];
              for (const prior of cur.phases) {
                if (!hasLandedPhase(cur, prior)) return {blueprint:null,meta:{ok:false,code:'PENDING_ACCEPTANCE',message:'未完成阶段验收：' + prior.id}};
                if (prior === targetPhase) continue;
                const supersededByFinalAgg = getBlueprintReviewScope(cur) === 'final_only' &&
                  !isFinalReviewPhase(cur, prior) &&
                  finalRepairedIds.length > 0 &&
                  prior.stages.build.waves.some(w => w.slices.some(s => finalRepairedIds.includes(s.id)));
                if (supersededByFinalAgg) continue;
                const verified = checkBlueprintDelivery(cur, prior, 'land', { dataDir, appDataDir, now, match: matchPathToScopes, ...depGraphOpt });
                captureCoupling(verified);
                if (!verified.ok) return { blueprint:null, meta:verified };
              }
            }
            cur.status = 'completed';
            if (v2 && cur.runtime) cur.runtime.coordinatorWriteLocked = false;
          }
        }
      }
    }

    cur.updatedAt = now;
    return { blueprint: cur, meta: { ok: true, targetPhaseId: targetPhase.id, nextStatus } };
  });

  if (!rmw.updated) {
    return rmw.meta || { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' };
  }

  const saved = rmw.blueprint;
  if (inReviewAuditBackfill?.snapDigest) {
    backfillBlueprintRepairSnapshotAfter(
      saved.id,
      inReviewAuditBackfill.sliceId,
      inReviewAuditBackfill.snapDigest,
      {
        attemptIds: inReviewAuditBackfill.attemptIds,
        dataDir,
        now
      }
    );
  }
  if (sliceId || cleanStage === 'land' || cleanStage === 'freeze') refreshBlueprintExperience(saved, {dataDir, now});
  const targetPhase = saved.phases.find((p) => p.id === rmw.meta?.targetPhaseId) || getActiveBlueprintPhase(saved);
  if (!sliceId && cleanStage === 'verify' && targetPhase?.stages.verify.mode === 'degraded') {
    try {
      const event = blueprintDegradeEvent(saved, targetPhase, {
        workspaceHash: workspaceHash(saved.workspaceRoot || workspaceRoot, { requireExists: false }),
        conversationId, ts: now
      });
      if (event) appendEvent(event, { dataDir });
    } catch {
      // 阶段已经提交。记录不可用时不阻断收口，采集器还可从工作区蓝图补采。
    }
  }
  const boardPath = syncExecutionBoardFile(saved, { dataDir, now });

  // 阶段落地后同步活跃登记表，并评估当前会话是否已达自动换脑红线
  let cycleCheck = null;
  if (!sliceId && cleanStage === 'land' && rmw.meta?.nextStatus === 'completed') {
    if (saved.status === 'completed') {
      unregisterActiveBlueprint(saved.workspaceRoot, { dataDir });
      cycleCheck = { shouldYield: false, reasons: [], blockedBy: 'no_remaining_phases', targetPhase: null, metrics: null };
    } else if (saved.kind === 'engineering') {
      const effectiveConvId = conversationId || saved.activeConversationId || '';
      const readiness = evaluateSessionCycleReadiness(saved, effectiveConvId, {
        dataDir,
        appDataDir,
        quotaSamplesPath,
        now
      });
      cycleCheck = {
        shouldYield: Boolean(readiness.shouldYield),
        primaryReason: readiness.primaryReason || '',
        reasons: readiness.reasons || [],
        blockedBy: readiness.blockedBy || '',
        targetPhase: readiness.targetPhase ? { id: readiness.targetPhase.id, title: readiness.targetPhase.title } : null,
        metrics: readiness.metrics || null
      };
    }
  }

  return {
    ok: true,
    blueprintPath: targetPath,
    boardPath,
    phase: targetPhase,
    blueprintStatus: saved.status,
    cycleCheck,
    ...(couplingInfo || {}),
    blueprint: saved
  };
}

function buildScopeAuditOutput(phasesOrPhase, changedFiles) {
  const phaseList = Array.isArray(phasesOrPhase) ? phasesOrPhase : [phasesOrPhase];
  const declaredScopes = dedupeStrings(
    phaseList.flatMap((phase) => [
      ...(phase?.stages?.freeze?.sharedFiles || []),
      ...(phase?.stages?.build?.waves || []).flatMap((w) => (w.slices || []).flatMap((s) => s.writeScopes || []))
    ])
  );

  const filtered = changedFiles
    .map(normalizeScopePath)
    .filter((f) => f && !IGNORED_SCOPE_PREFIXES.some((ign) => f === ign || f.startsWith(`${ign}/`)));

  const inScope = [];
  const outOfScope = [];
  for (const file of filtered) {
    if (declaredScopes.length === 0 || matchPathToScopes(file, declaredScopes)) {
      inScope.push(redactCredentialText(file));
    } else {
      outOfScope.push(redactCredentialText(file));
    }
  }

  return {
    ok: true,
    phaseId: phaseList.length === 1 ? phaseList[0].id : phaseList.map((p) => p.id).join('+'),
    phaseIds: phaseList.map((p) => p.id),
    declaredScopes,
    totalChanged: filtered.length,
    inScope,
    outOfScope
  };
}

/**
 * 核对当前工作区实际改动文件与蓝图声明的 writeScopes + freeze.sharedFiles 偏差（同步版，支持跨阶段并行合集）
 */
export function checkBlueprintWorkspaceScope({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  phaseId = '',
  baseCommit = '',
  dataDir,
  now = Date.now(),
  gitChangedFilesFn
} = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!targetPath || !existsSync(targetPath)) {
    return { ok: false, code: 'BLUEPRINT_NOT_FOUND', message: '未找到 .tiangong/swarm-blueprint.json' };
  }
  const bp = readBlueprint(targetPath);
  if (!bp) {
    return { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' };
  }
  const safePhaseId = safeSignalIdentifier(phaseId);
  const phases = phaseId
    ? bp.phases.filter((p) => p.id === safePhaseId)
    : getActiveBlueprintPhases(bp);
  if (phases.length === 0) {
    return { ok: false, code: 'PHASE_NOT_FOUND', message: `未找到阶段 "${safePhaseId}"` };
  }

  let changedFiles = [];
  if (typeof gitChangedFilesFn === 'function') {
    changedFiles = gitChangedFilesFn(bp.workspaceRoot, baseCommit);
  } else {
    changedFiles = readGitChangedFiles(bp.workspaceRoot, baseCommit);
  }

  return buildScopeAuditOutput(phases, changedFiles);
}

/**
 * 异步核对工作区改动范围（30s TTL 缓存，绝不阻塞 Sidecar 主事件循环，支持多阶段并行合集）
 */
export async function checkBlueprintWorkspaceScopeAsync({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  phaseId = '',
  baseCommit = '',
  forceRefresh = false,
  dataDir,
  now = Date.now(),
  gitChangedFilesAsyncFn
} = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!targetPath || !existsSync(targetPath)) {
    return { ok: false, code: 'BLUEPRINT_NOT_FOUND', message: '未找到 .tiangong/swarm-blueprint.json' };
  }
  const bp = readBlueprint(targetPath);
  if (!bp) {
    return { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' };
  }
  const safePhaseId = safeSignalIdentifier(phaseId);
  const phases = phaseId
    ? bp.phases.filter((p) => p.id === safePhaseId)
    : getActiveBlueprintPhases(bp);
  if (phases.length === 0) {
    return { ok: false, code: 'PHASE_NOT_FOUND', message: `未找到阶段 "${safePhaseId}"` };
  }

  const effectiveBase = String(baseCommit || (phases.length === 1 ? phases[0].baselineCommit : '') || '').trim();
  const phaseKey = phases.map((p) => p.id).join('+');
  const cacheKey = `${targetPath}::${Number(bp.updatedAt || 0)}::${phaseKey}::${effectiveBase}`;
  if (!forceRefresh && typeof gitChangedFilesAsyncFn !== 'function') {
    const cached = scopeAuditCache.get(cacheKey);
    if (cached && now - cached.ts <= SCOPE_AUDIT_CACHE_TTL_MS) {
      return cached.value;
    }
  }

  const changedFiles = typeof gitChangedFilesAsyncFn === 'function'
    ? await gitChangedFilesAsyncFn(bp.workspaceRoot, effectiveBase)
    : await readGitChangedFilesAsync(bp.workspaceRoot, effectiveBase);

  const output = buildScopeAuditOutput(phases, changedFiles);
  if (typeof gitChangedFilesAsyncFn !== 'function') {
    if (scopeAuditCache.size >= SCOPE_AUDIT_CACHE_MAX) {
      const oldestKey = scopeAuditCache.keys().next().value;
      if (oldestKey !== undefined) scopeAuditCache.delete(oldestKey);
    }
    scopeAuditCache.set(cacheKey, { ts: now, value: output });
  }
  return output;
}

function isSafeGitRev(rev) {
  const s = String(rev || '').trim();
  return Boolean(s && !s.startsWith('-') && /^[A-Za-z0-9._~^/@{}-]+$/.test(s));
}

function parsePorcelainStatusIntoSet(stOut, filesSet) {
  let needsClaudeExpand = false;
  for (const line of String(stOut || '').split(/\r?\n/)) {
    const trimmed = line.trimEnd();
    if (!trimmed) continue;
    let pathPart = trimmed.slice(3).trim();
    if (pathPart.includes(' -> ')) {
      pathPart = pathPart.split(' -> ').pop().trim();
    }
    pathPart = pathPart.replace(/^"(.*)"$/, '$1');
    const normalized = pathPart.replace(/\\/g, '/');
    if (normalized === REPO_TIANGONG_DIRNAME || normalized === `${REPO_TIANGONG_DIRNAME}/`) {
      needsClaudeExpand = true;
    } else if (pathPart) {
      filesSet.add(pathPart);
    }
  }
  return needsClaudeExpand;
}

function readGitChangedFiles(workspaceRoot, baseCommit = '') {
  if (!workspaceRoot || !existsSync(workspaceRoot)) return [];
  const files = new Set();
  try {
    if (baseCommit && isSafeGitRev(baseCommit)) {
      const diffOut = execFileSync('git', ['-c', 'core.quotePath=false', '-C', workspaceRoot, 'diff', '--name-only', `${baseCommit.trim()}..HEAD`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
        maxBuffer: 16 * 1024 * 1024
      });
      for (const line of diffOut.split(/\r?\n/)) {
        if (line.trim()) files.add(line.trim());
      }
    }
    const stOut = execFileSync('git', ['-c', 'core.quotePath=false', '-C', workspaceRoot, 'status', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024
    });
    const needsClaudeExpand = parsePorcelainStatusIntoSet(stOut, files);
    if (needsClaudeExpand) {
      const claudeOut = execFileSync(
        'git',
        ['-c', 'core.quotePath=false', '-C', workspaceRoot, 'status', '--porcelain', '-uall', '--', REPO_TIANGONG_DIRNAME],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 5000,
          maxBuffer: 4 * 1024 * 1024
        }
      );
      parsePorcelainStatusIntoSet(claudeOut, files);
    }
  } catch {
    return [...files];
  }
  return [...files];
}

async function readGitChangedFilesAsync(workspaceRoot, baseCommit = '') {
  if (!workspaceRoot || !existsSync(workspaceRoot)) return [];
  const files = new Set();
  try {
    if (baseCommit && isSafeGitRev(baseCommit)) {
      const { stdout: diffOut } = await execFileAsync(
        'git',
        ['-c', 'core.quotePath=false', '-C', workspaceRoot, 'diff', '--name-only', `${baseCommit.trim()}..HEAD`],
        { encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024 }
      );
      for (const line of String(diffOut || '').split(/\r?\n/)) {
        if (line.trim()) files.add(line.trim());
      }
    }
    const { stdout: stOut } = await execFileAsync(
      'git',
      ['-c', 'core.quotePath=false', '-C', workspaceRoot, 'status', '--porcelain'],
      { encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024 }
    );
    const needsClaudeExpand = parsePorcelainStatusIntoSet(stOut, files);
    if (needsClaudeExpand) {
      const { stdout: claudeOut } = await execFileAsync(
        'git',
        ['-c', 'core.quotePath=false', '-C', workspaceRoot, 'status', '--porcelain', '-uall', '--', REPO_TIANGONG_DIRNAME],
        { encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024 }
      );
      parsePorcelainStatusIntoSet(claudeOut, files);
    }
  } catch {
    return [...files];
  }
  return [...files];
}

/**
 * 闭环或放弃蓝图（同步解绑并按需停止关联接力链）
 */
export function closeBlueprint({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  abandoned = false,
  reason = '',
  dataDir, appDataDir,
  now = Date.now()
} = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!targetPath || !existsSync(targetPath)) {
    if (conversationId) clearBlueprintBinding(conversationId, { dataDir, now });
    if (workspaceRoot) unregisterActiveBlueprint(workspaceRoot, { dataDir });
    return { ok: true, blueprintPath: targetPath, blueprint: null };
  }
  let takeoverAbandoned = false;
  let prevOwnerId = '';
  const rmw = updateBlueprint(targetPath, (cur) => {
    if (!cur) {
      return { blueprint: null, meta: { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' } };
    }
    if (cur.orchestration && workspaceRoot && relative(resolve(workspaceRoot), resolve(cur.workspaceRoot))) {
      return { blueprint: null, meta: ownerError() };
    }
    if (cur.orchestration && !conversationId) {
      return { blueprint: null, meta: missingConversationError() };
    }
    if (cur.orchestration && cur.activeConversationId !== conversationId) {
      // 仅允许新根会话安全废弃「已暂停（或已释放租约/已硬停）+ 无在途切片/租约/资源 + 本地 DB 实证原根家族无运行中成员」的孤儿蓝图
      const hasInProgressSlice = (cur.phases || []).some(p =>
        (p.stages?.build?.waves || []).some(w => (w.slices || []).some(s => s.status === 'in_progress'))
      );
      const hasActiveLease = (cur.runtime?.attempts || []).some(a =>
        ['implement', 'freeze', 'repair'].includes(a.mode) && ['reserved', 'confirmed', 'unconfirmed_timeout'].includes(a.status)
      );
      const hasActiveResources = Boolean(cur.runtime?.activeResources && Object.keys(cur.runtime.activeResources).length > 0);
      const cycleState = cur.runtime?.cycle?.state || 'running';
      const hasInFlightSpawn = Boolean(cur.runtime?.cycle?.spawning?.nonce);
      const isPausedOrStopped = Boolean(cur.paused || ['paused', 'hard_stopped', 'blocked', 'awaiting_fresh_session'].includes(cycleState));
      const ownerToCheck = cur.activeConversationId || cur.runtime?.cycle?.yieldedFromConversationId || '';
      const rootIdle = ownerToCheck && ownerToCheck !== conversationId
        ? inspectBlueprintRootIdle({ ...cur, activeConversationId: ownerToCheck }, { appDataDir })
        : { ok: true, checked: true };
      const canSafelyAbandonOrphan = Boolean(
        abandoned &&
        isSafeConversationId(conversationId) &&
        !['completed', 'abandoned'].includes(cur.status) &&
        isPausedOrStopped &&
        !hasInFlightSpawn &&
        !hasInProgressSlice &&
        !hasActiveLease &&
        !hasActiveResources &&
        rootIdle.ok &&
        rootIdle.checked
      );
      if (!canSafelyAbandonOrphan) {
        return { blueprint: null, meta: ownerError() };
      }
      takeoverAbandoned = true;
      prevOwnerId = cur.activeConversationId || cur.runtime?.cycle?.yieldedFromConversationId || '';
    }
    if (cur.orchestration && !abandoned && cur.status === 'completed') {
      const current = verifyStoredDelivery(cur, {dataDir,now,match:matchPathToScopes});
      if (!current.ok) return {blueprint:null,meta:current};
      if (cur.approvalHash !== computeBlueprintHash(cur) || cur.phases.some(p => !hasLandedPhase(cur,p))) {
        return { blueprint:null, meta:{ok:false,code:'PENDING_ACCEPTANCE',message:'阶段已过期或未核实验收，不能关闭'} };
      }
      if (isV2Blueprint(cur)) {
        const finalRepairedIds = Array.isArray(cur.runtime?.finalReviewRepairedSlices) ? cur.runtime.finalReviewRepairedSlices : [];
        for (const phase of cur.phases) {
          const supersededByFinalAgg = getBlueprintReviewScope(cur) === 'final_only' &&
            !isFinalReviewPhase(cur, phase) &&
            finalRepairedIds.length > 0 &&
            phase.stages.build.waves.some(w => w.slices.some(s => finalRepairedIds.includes(s.id)));
          if (supersededByFinalAgg) continue;
          const proof = checkBlueprintDelivery(cur, phase, 'land', { dataDir, appDataDir, now, match: matchPathToScopes });
          if (!proof.ok) return { blueprint: null, meta: proof };
        }
      } else {
        const proof = checkBlueprintDelivery(cur, getActiveBlueprintPhase(cur), 'land', { dataDir, appDataDir, now, match: matchPathToScopes });
        if (!proof.ok) return { blueprint: null, meta: proof };
      }
    }
    if (cur.orchestration && !abandoned && cur.status !== 'completed') {
      return { blueprint: null, meta: { ok: false, code: 'PENDING_ACCEPTANCE', message: '请通过 land 验收后关闭，不能以 close 代替验收。' } };
    }
    cur.status = abandoned ? 'abandoned' : 'completed';
    if (isV2Blueprint(cur) && cur.runtime) {
      cur.runtime.coordinatorWriteLocked = false;
      if (cur.runtime.cycle) {
        cur.runtime.cycle.spawning = null;
        if (abandoned) {
          cur.runtime.cycle.state = 'paused';
          cur.runtime.cycle.pauseReason = redactCredentialText(reason || 'abandoned').slice(0, 240);
        }
      }
      if (takeoverAbandoned) {
        cur.runtime.abandonedAudit = {
          by: conversationId,
          reason: redactCredentialText(reason || '').slice(0, 240),
          at: now,
          takeover: true
        };
      }
    }
    cur.updatedAt = now;
    return { blueprint: cur, meta: { ok: true } };
  }, { allowPause: true });
  if (!rmw.updated) {
    return rmw.meta || { ok: false, code: 'BLUEPRINT_CORRUPTED', message: '蓝图文件损坏无法解析' };
  }
  const saved = rmw.blueprint;
  refreshBlueprintExperience(saved, {dataDir, now});
  const boardPath = syncExecutionBoardFile(saved, { dataDir, now });

  if (conversationId) clearBlueprintBinding(conversationId, { dataDir, now });
  if (prevOwnerId && prevOwnerId !== conversationId) {
    clearBlueprintBinding(prevOwnerId, { dataDir, now });
  }
  unregisterActiveBlueprint(saved.workspaceRoot, { dataDir });
  return { ok: true, blueprintPath: targetPath, boardPath, blueprint: saved, ...(takeoverAbandoned ? { takeoverAbandoned: true } : {}) };
}

/**
 * 在全蓝图中查找与某 worker 命名匹配的切片及同波/在途活跃切片写范围碰撞（支持跨阶段并行检查）
 */
export function findBlueprintSliceConflictsForAdd(bp, workerName = '', brief = '') {
  if (!bp || bp.kind !== 'engineering') return [];
  const cleanWorker = String(workerName || '').trim().toLowerCase();
  if (!cleanWorker) return [];

  if (isV2Blueprint(bp)) {
    const graph = collectBlueprintGraph(bp);
    const matchedEntry = graph.allSlices.find(({ slice }) => {
      const owner = String(slice.owner || '').trim().toLowerCase();
      const sid = String(slice.id || '').trim().toLowerCase();
      return owner === cleanWorker || sid === cleanWorker;
    });
    if (!matchedEntry) return [];
    const matched = matchedEntry.slice;
    const conflicts = [];
    for (const { slice: peer, waveId } of graph.allSlices) {
      if (peer.id === matched.id) continue;
      if (['accepted', 'completed', 'skipped'].includes(peer.status)) continue;
      if (peer.status !== 'in_progress' && waveId !== matchedEntry.waveId) continue;
      const hit = checkWriteScopesConflict(matched.writeScopes, peer.writeScopes);
      if (hit.length > 0) {
        conflicts.push({
          waveId,
          sliceId: matched.id,
          peerSliceId: peer.id,
          peerOwner: peer.owner || peer.id,
          overlaps: hit
        });
      }
    }
    return conflicts;
  }

  const phase = getActiveBlueprintPhase(bp);
  if (!phase) return [];
  const waves = phase.stages?.build?.waves || [];

  for (const wave of waves) {
    const slices = wave.slices || [];
    const matched = slices.find((s) => {
      const owner = String(s.owner || '').trim().toLowerCase();
      const sid = String(s.id || '').trim().toLowerCase();
      return Boolean(cleanWorker && (owner === cleanWorker || sid === cleanWorker));
    });
    if (!matched) continue;

    const conflicts = [];
    for (const peer of slices) {
      if (peer.id === matched.id) continue;
      if (peer.status === 'completed' || peer.status === 'skipped') continue;
      const hit = checkWriteScopesConflict(matched.writeScopes, peer.writeScopes);
      if (hit.length > 0) {
        conflicts.push({
          waveId: wave.id,
          sliceId: matched.id,
          peerSliceId: peer.id,
          peerOwner: peer.owner || peer.id,
          overlaps: hit
        });
      }
    }
    return conflicts;
  }

  // 若未按 owner 命中蓝图切片，但在 brief 中显式声明了属于某切片的所有权，不做误伤猜测
  void brief;
  return [];
}

/**
 * 检查未闭环的工程门禁（v2 覆盖全部未完结阶段，v1 兼容当前活跃阶段；供 Stop Hook 与 Fleet 视图复用）
 */
export function getIncompleteBlueprintGates(bp) {
  if (!bp || bp.kind !== 'engineering') return [];
  if (bp.status === 'completed' || bp.status === 'abandoned') return [];

  const targetPhases = isV2Blueprint(bp)
    ? bp.phases.filter((p) => p && p.status !== 'completed' && p.status !== 'skipped')
    : (() => {
        const active = bp.phases.filter((p) => p && p.status === 'in_progress');
        if (active.length > 0) return active;
        const p = getActiveBlueprintPhase(bp);
        return p && p.status !== 'completed' && p.status !== 'skipped' ? [p] : [];
      })();

  const missing = [];
  for (const phase of targetPhases) {
    const st = phase.stages;
    for (const key of BLUEPRINT_STAGES) {
      const status = st?.[key]?.status;
      if (status && status !== 'completed' && status !== 'skipped') {
        missing.push({ phaseId: phase.id, phaseTitle: phase.title, stage: key, status });
      }
    }
  }
  return missing;
}

/**
 * 主调度会话在安全边界主动收口退场（停旧），释放租约并置为 awaiting_fresh_session 等待 Sidecar 拉起新会话。
 * - 触及低配额时绝不进入 awaiting_fresh_session，直接平稳置为 paused 等人恢复；
 * - 存在蓝图写范围外的未知脏改动时拒绝退场并提示人工核验；
 * - 连续无新增客观验收成果达到上限或达最大轮换次数时，直接置为 hard_stopped 熔断。
 */
export function yieldBlueprintSession({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  reason = 'watermark',
  projectId = '',
  model = '',
  settings,
  dataDir,
  appDataDir,
  quotaSamplesPath,
  gitInspector = inspectGitWorkspace,
  now = Date.now()
} = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!targetPath || !existsSync(targetPath)) {
    return { ok: false, code: 'BLUEPRINT_NOT_FOUND', message: '未找到工程蓝图 .tiangong/swarm-blueprint.json' };
  }
  const resolvedSettings = settings || loadSettings({ dataDir });
  const sc = resolvedSettings?.modules?.quotaGuard?.sessionCycle || {};
  const maxCycles = Math.max(1, Number(sc.maxCycles || 12));
  const maxStagnant = Math.max(1, Number(sc.maxStagnantCycles || 2));

  const rmw = updateBlueprint(targetPath, (cur) => {
    if (!cur || cur.kind !== 'engineering') {
      return { blueprint: null, meta: { ok: false, code: 'NOT_ENGINEERING', message: '仅工程蓝图支持自动换脑退场' } };
    }
    if (workspaceRoot && relative(resolve(workspaceRoot), resolve(cur.workspaceRoot))) {
      return { blueprint: null, meta: ownerError() };
    }
    if (!conversationId) {
      return { blueprint: null, meta: missingConversationError() };
    }
    if (!isSafeConversationId(conversationId) || cur.activeConversationId !== conversationId) {
      return { blueprint: null, meta: ownerError() };
    }
    if (!['ready', 'executing'].includes(cur.status)) {
      return { blueprint: null, meta: { ok: false, code: 'BLUEPRINT_NOT_EXECUTABLE', message: `蓝图当前状态为 ${cur.status}，无法退场换脑` } };
    }
    if (cur.paused) {
      return { blueprint: null, meta: { ok: false, code: 'BLUEPRINT_PAUSED', message: '蓝图处于暂停态，请先 resume 或保持暂停' } };
    }
    if (cur.approvalHash && cur.approvalHash !== computeBlueprintHash(cur)) {
      return { blueprint: null, meta: { ok: false, code: 'APPROVAL_MISMATCH', message: '蓝图定义已变更但未重新批准' } };
    }

    const unlandedPhases = (cur.phases || []).filter((p) => !hasLandedPhase(cur, p));
    if (unlandedPhases.length === 0) {
      return { blueprint: null, meta: { ok: false, code: 'NO_REMAINING_PHASES', message: '所有阶段均已验收落地，请直接 close 收官，无需换脑' } };
    }

    const graph = collectBlueprintGraph(cur);
    const hasInProgressSlice = graph.allSlices.some(({ slice }) => slice.status === 'in_progress');
    const hasActiveAttempt = (cur.runtime?.attempts || []).some((a) =>
      a.needsReconciliation || ['reserved', 'confirmed', 'unconfirmed_timeout'].includes(a.status)
    );
    const hasActiveResources = Boolean(cur.runtime?.activeResources && Object.keys(cur.runtime.activeResources).length > 0);
    if (hasInProgressSlice || hasActiveAttempt || hasActiveResources) {
      return { blueprint: null, meta: { ok: false, code: 'BLUEPRINT_IN_PROGRESS', message: '仍有在途切片、未收口委托或资源锁，请先收回全部成员后再退场' } };
    }
    const workers = inspectSwarmBusinessWorkers(conversationId, { appDataDir });
    if (workers.unknown || (workers.activeWorkers || []).length > 0) {
      return { blueprint: null, meta: { ok: false, code: 'ACTIVE_WORKERS_REMAIN', message: `仍有在途业务 worker（${(workers.activeWorkers || []).join('、') || 'unknown'}），请先退役后再退场` } };
    }

    const declaredScopes = dedupeStrings(
      (cur.phases || []).flatMap((p) => [
        ...(p?.stages?.freeze?.sharedFiles || []),
        ...(p?.stages?.build?.waves || []).flatMap((w) => (w.slices || []).flatMap((s) => s.writeScopes || []))
      ])
    );
    const gitInfo = gitInspector(cur.workspaceRoot, {
      scopeMatcher: (rel) => declaredScopes.length > 0 && matchPathToScopes(rel, declaredScopes),
      shouldExpandDir: (dirRel) => {
        const cleanDir = String(dirRel || '').replace(/\/+$/, '');
        if (!cleanDir || declaredScopes.length === 0) return false;
        return declaredScopes.some((sc) => {
          const s = String(sc || '').replace(/\\/g, '/').replace(/^\.\//, '');
          return s === cleanDir || s.startsWith(`${cleanDir}/`) || matchPathToScopes(`${cleanDir}/__probe__`, [s]);
        });
      }
    });
    if (gitInfo.statusFailed) {
      return { blueprint: null, meta: { ok: false, code: 'GIT_STATUS_FAILED', message: '无法可靠读取 Git 工作区状态，禁止退场换脑' } };
    }
    const effectiveOutOfScopeDirty = filterPreExistingBaselineDirtyFiles(cur, gitInfo.outOfScopeDirtyFiles || [], { dataDir, now });
    if (effectiveOutOfScopeDirty.length > 0) {
      return {
        blueprint: null,
        meta: {
          ok: false,
          code: 'OUT_OF_SCOPE_DIRTY',
          outOfScopeDirtyFiles: effectiveOutOfScopeDirty,
          message: `工作区存在蓝图写范围外的未提交改动（${effectiveOutOfScopeDirty.slice(0, 6).join('、')}），请先核实处理后再退场`
        }
      };
    }

    const quotaGate = checkQuotaBlockedForCycle(resolvedSettings, { quotaSamplesPath, dataDir, appDataDir, now });
    if (quotaGate.blocked) {
      cur.paused = true;
      cur.runtime.cycle.state = 'paused';
      cur.runtime.cycle.pauseReason = `low_quota:${quotaGate.reason}`;
      cur.runtime.cycle.spawning = null;
      cur.updatedAt = now;
      return {
        blueprint: cur,
        meta: {
          ok: false,
          code: 'LOW_QUOTA_PAUSED',
          paused: true,
          message: `已触及低配额保护线（${quotaGate.reason}），已将蓝图平稳暂停，不再自动拉起新会话`
        }
      };
    }

    const workset = computeBlueprintWorkset(cur, graph, { dataDir, now });
    const cycle = cur.runtime.cycle;
    const prevDigest = String(cycle.lastYieldWorkset || '').trim();
    const curDigest = String(workset.progressDigest || '').trim();
    const hasPriorCycle = cycle.cycleCount > 0 || Boolean(prevDigest);
    const madeProgress = Boolean(curDigest && curDigest !== prevDigest);
    const hasStartedAnyWork = (cur.runtime?.attempts || []).length > 0 ||
      graph.allSlices.some(({ slice }) => slice.status !== 'pending');
    const isInitialPlanningHandoff = !hasPriorCycle &&
      Number(cur.runtime?.generation || 1) <= 1 &&
      !hasStartedAnyWork &&
      /^(?:watermark|compaction)$/i.test(String(reason || 'watermark').trim());
    const nextNoProgress = !hasPriorCycle
      ? ((curDigest || isInitialPlanningHandoff) ? 0 : 1)
      : (madeProgress ? 0 : Number(cycle.noProgressCycles || 0) + 1);

    if (nextNoProgress >= maxStagnant || Number(cycle.cycleCount || 0) >= maxCycles) {
      const hardReason = nextNoProgress >= maxStagnant
        ? `连续 ${nextNoProgress} 轮换脑无新增客观验收成果（上限 ${maxStagnant}），已触发无进展硬停`
        : `已达自动换脑轮次上限（${cycle.cycleCount}/${maxCycles}），已硬停交人工复核`;
      cur.paused = true;
      cycle.noProgressCycles = nextNoProgress;
      cycle.state = 'hard_stopped';
      cycle.hardStopReason = hardReason;
      cycle.spawning = null;
      cur.updatedAt = now;
      return {
        blueprint: cur,
        meta: {
          ok: false,
          code: 'CYCLE_HARD_STOPPED',
          hardStopped: true,
          noProgressCycles: nextNoProgress,
          message: hardReason
        }
      };
    }

    const rawProjectId = String(projectId || cur.runtime.projectId || process.env.ANTIGRAVITY_PROJECT_ID || '').trim();
    const resolvedProjectId = rawProjectId && !detectCredentialLabel(rawProjectId) ? rawProjectId.slice(0, 128) : '';
    let rawModel = String(model || cur.runtime.model || '').trim();
    if (!rawModel) {
      const latestGen = readLatestGeneration(conversationId, { appDataDir });
      if (latestGen?.normalizedModel || latestGen?.modelName) {
        rawModel = String(latestGen.normalizedModel || latestGen.modelName).trim();
      }
    }
    const resolvedModel = rawModel && !detectCredentialLabel(rawModel) ? rawModel.slice(0, 128) : '';
    if (resolvedProjectId) cur.runtime.projectId = resolvedProjectId;
    if (resolvedModel) cur.runtime.model = resolvedModel;

    cycle.yieldedFromConversationId = cur.activeConversationId;
    cycle.yieldedAt = now;
    cycle.lastYieldReason = String(reason || 'watermark').trim().slice(0, 120);
    cycle.lastYieldWorkset = curDigest;
    cycle.noProgressCycles = nextNoProgress;
    cycle.state = 'awaiting_fresh_session';
    cycle.pauseReason = '';
    cycle.hardStopReason = '';
    cycle.spawnFailCount = 0;
    cycle.spawning = null;
    cur.activeConversationId = '';
    cur.updatedAt = now;
    return {
      blueprint: cur,
      meta: {
        ok: true,
        yieldedFrom: cycle.yieldedFromConversationId,
        scopedDirtyCount: (gitInfo.scopedDirtyFiles || []).length,
        progressDigest: curDigest,
        noProgressCycles: nextNoProgress
      }
    };
  }, { allowPause: true });

  if (!rmw.updated) {
    return rmw.meta || { ok: false, code: 'YIELD_FAILED', message: '退场换脑失败' };
  }
  const saved = rmw.blueprint;
  const boardPath = syncExecutionBoardFile(saved, { dataDir, now });
  registerActiveBlueprint({
    workspaceRoot: saved.workspaceRoot,
    blueprintPath: targetPath,
    blueprintId: saved.id,
    title: saved.projectTitle || saved.goal || '',
    projectId: saved.runtime?.projectId || '',
    model: saved.runtime?.model || '',
    activeConversationId: saved.activeConversationId,
    cycleState: saved.runtime?.cycle?.state || 'awaiting_fresh_session',
    paused: Boolean(saved.paused),
    now
  }, { dataDir });

  if (!rmw.meta?.ok) {
    return { ...rmw.meta, blueprintPath: targetPath, boardPath, blueprint: saved };
  }
  return {
    ok: true,
    blueprintPath: targetPath,
    boardPath,
    cycle: saved.runtime?.cycle,
    scopedDirtyCount: rmw.meta.scopedDirtyCount || 0,
    blueprint: saved
  };
}

/**
 * 极简租约认领：供人工新开会话从 paused / awaiting_fresh_session / blocked / hard_stopped 或原会话已离线态接管蓝图
 */
export function claimBlueprintSession({
  workspaceRoot = '',
  blueprintPath = '',
  conversationId = '',
  projectId = '',
  model = '',
  force = false,
  dataDir,
  appDataDir,
  now = Date.now()
} = {}) {
  const targetPath = resolveBlueprintPath(conversationId, { workspaceRoot, blueprintPath, dataDir, now });
  if (!targetPath || !existsSync(targetPath)) {
    return { ok: false, code: 'BLUEPRINT_NOT_FOUND', message: '未找到工程蓝图 .tiangong/swarm-blueprint.json' };
  }
  if (!conversationId) return missingConversationError();
  if (!isSafeConversationId(conversationId)) return ownerError();

  let previousOwner = '';
  const rmw = updateBlueprint(targetPath, (cur) => {
    if (!cur || cur.kind !== 'engineering') {
      return { blueprint: null, meta: { ok: false, code: 'NOT_ENGINEERING', message: '仅工程蓝图支持会话认领' } };
    }
    if (workspaceRoot && relative(resolve(workspaceRoot), resolve(cur.workspaceRoot))) {
      return { blueprint: null, meta: ownerError() };
    }
    if (['completed', 'abandoned'].includes(cur.status)) {
      return { blueprint: null, meta: { ok: false, code: 'BLUEPRINT_CLOSED', message: `蓝图已处于终态（${cur.status}），无法认领` } };
    }
    if (cur.activeConversationId === conversationId && !cur.paused && cur.runtime?.cycle?.state === 'running') {
      return { blueprint: cur, meta: { ok: true, alreadyOwned: true } };
    }
    const cycleState = cur.runtime?.cycle?.state || 'running';
    if (cycleState === 'awaiting_fresh_session' && cur.runtime?.cycle?.yieldedFromConversationId === conversationId) {
      return {
        blueprint: null,
        meta: { ok: false, code: 'YIELDED_SESSION_CANNOT_RECLAIM', message: '原已退场会话不得自我夺回租约，请结束本轮等待 Sidecar 拉起新会话或由新会话接管' }
      };
    }
    if (cycleState === 'hard_stopped' && !force) {
      return {
        blueprint: null,
        meta: { ok: false, code: 'HARD_STOPPED_REQUIRES_FORCE', message: '蓝图已触发无进展/上限硬停，请向用户汇报卡点并确认后再带 --force 接管' }
      };
    }
    const spawning = cur.runtime?.cycle?.spawning;
    const sc = loadSettings({ dataDir })?.modules?.quotaGuard?.sessionCycle || {};
    const spawnStaleWindowMs = Math.max(5, Number(sc.spawnCooldownSec || 30)) * 2 * 1000;
    if (spawning?.nonce && (!force || now - Number(spawning.startedAt || 0) < spawnStaleWindowMs)) {
      return {
        blueprint: null,
        meta: { ok: false, code: 'SPAWN_IN_FLIGHT', message: 'Sidecar 正在拉起或核实新会话，请稍候完成后再操作' }
      };
    }

    const ownerToCheck = cur.activeConversationId || cur.runtime?.cycle?.yieldedFromConversationId || '';
    if (ownerToCheck && ownerToCheck !== conversationId) {
      const rootIdle = inspectBlueprintRootIdle({ ...cur, activeConversationId: ownerToCheck }, { appDataDir });
      const canTakeover = Boolean(
        cur.paused ||
        ['paused', 'blocked', 'hard_stopped', 'awaiting_fresh_session'].includes(cycleState) ||
        (force && rootIdle.checked && rootIdle.ok)
      );
      if (!canTakeover || !rootIdle.checked || !rootIdle.ok) {
        return {
          blueprint: null,
          meta: {
            ok: false,
            code: 'ACTIVE_OWNER_RUNNING',
            message: !rootIdle.checked
              ? `无法可靠核实原主调度会话 ${ownerToCheck} 空闲状态（宿主数据库不可读或记录缺失），禁止并发抢占`
              : `原主调度会话 ${ownerToCheck} 仍持有运行租约或尚有在途子成员，禁止并发抢占`
          }
        };
      }
      previousOwner = ownerToCheck;
    }

    if (previousOwner && !cur.runtime.previousRoots.includes(previousOwner)) {
      cur.runtime.previousRoots.push(previousOwner);
    }
    if (previousOwner && previousOwner !== conversationId) {
      cur.runtime.generation = Math.max(1, Number(cur.runtime.generation || 1)) + 1;
    }
    cur.activeConversationId = conversationId;
    cur.paused = false;
    cur.runtime.resumedAt = now;
    const cleanPid = String(projectId || '').trim();
    const cleanModel = String(model || '').trim();
    if (cleanPid && !detectCredentialLabel(cleanPid)) cur.runtime.projectId = cleanPid.slice(0, 128);
    if (cleanModel && !detectCredentialLabel(cleanModel)) cur.runtime.model = cleanModel.slice(0, 128);
    cur.runtime.cycle.state = 'running';
    cur.runtime.cycle.pauseReason = '';
    cur.runtime.cycle.hardStopReason = '';
    cur.runtime.cycle.noProgressCycles = 0;
    cur.runtime.cycle.spawnFailCount = 0;
    cur.runtime.cycle.spawning = null;
    cur.updatedAt = now;
    return { blueprint: cur, meta: { ok: true, previousOwner } };
  }, { allowPause: true });

  if (!rmw.updated) {
    return rmw.meta || ownerError();
  }
  const saved = rmw.blueprint;
  bindBlueprintConversation(conversationId, saved.workspaceRoot, { blueprintPath: targetPath, dataDir, now });
  if (previousOwner && previousOwner !== conversationId) {
    clearBlueprintBinding(previousOwner, { dataDir, now });
  }
  registerActiveBlueprint({
    workspaceRoot: saved.workspaceRoot,
    blueprintPath: targetPath,
    blueprintId: saved.id,
    title: saved.projectTitle || saved.goal || '',
    projectId: saved.runtime?.projectId || '',
    model: saved.runtime?.model || '',
    activeConversationId: saved.activeConversationId,
    cycleState: saved.runtime?.cycle?.state || 'running',
    paused: false,
    now
  }, { dataDir });
  const boardPath = syncExecutionBoardFile(saved, { dataDir, now });
  return {
    ok: true,
    blueprintPath: targetPath,
    boardPath,
    previousOwner,
    generation: saved.runtime?.generation || 1,
    blueprint: saved
  };
}

/**
 * Sidecar Supervisor 专用：原子预占本轮新会话拉起权（写 spawning.nonce + lastSpawnAttemptAt）
 */
export function reserveBlueprintCycleSpawn(blueprintPath, { now = Date.now(), cooldownMs = 30_000 } = {}) {
  if (!blueprintPath || !existsSync(blueprintPath)) return { ok: false, code: 'BLUEPRINT_NOT_FOUND' };
  const nonce = randomUUID().replace(/-/g, '').slice(0, 12);
  const rmw = updateBlueprint(blueprintPath, (cur) => {
    if (!cur || cur.kind !== 'engineering' || cur.paused || !['ready', 'executing'].includes(cur.status)) {
      return { blueprint: null, meta: { ok: false, code: 'NOT_AWAITING' } };
    }
    const cycle = cur.runtime?.cycle;
    if (!cycle || cycle.state !== 'awaiting_fresh_session' || cur.activeConversationId) {
      return { blueprint: null, meta: { ok: false, code: 'NOT_AWAITING' } };
    }
    if (cycle.spawning?.nonce) {
      if (now - Number(cycle.spawning.startedAt || 0) < cooldownMs * 2) {
        return { blueprint: null, meta: { ok: false, code: 'SPAWNING_IN_FLIGHT' } };
      }
      // 前次拉起在落盘前中断：严禁覆盖生成新 nonce 再发 CreateConversation，交由 Supervisor 按原 uniqueTag 只读核查或转 blocked
      return {
        blueprint: null,
        meta: {
          ok: false,
          code: 'STALE_SPAWNING_NEEDS_RECOVERY',
          staleSpawning: { ...cycle.spawning },
          blueprint: cur
        }
      };
    }
    if (cycle.lastSpawnAttemptAt > 0 && now - cycle.lastSpawnAttemptAt < cooldownMs) {
      return { blueprint: null, meta: { ok: false, code: 'COOLDOWN' } };
    }
    const uniqueTag = `tg-cycle-${String(cur.id || 'bp').slice(0, 12)}-${nonce}`;
    cycle.spawning = { nonce, uniqueTag, startedAt: now };
    cycle.lastSpawnAttemptAt = now;
    cur.updatedAt = now;
    return { blueprint: cur, meta: { ok: true, nonce, uniqueTag } };
  }, { allowPause: true });

  if (!rmw.updated) return rmw.meta || { ok: false, code: 'RESERVE_FAILED' };
  return { ok: true, nonce: rmw.meta.nonce, uniqueTag: rmw.meta.uniqueTag, blueprint: rmw.blueprint };
}

/**
 * Sidecar Supervisor 专用：新会话拉起成功后原子绑定新租约并切回 running
 */
export function completeBlueprintCycleSpawn(blueprintPath, { nonce, newConversationId, dataDir, now = Date.now() } = {}) {
  if (!blueprintPath || !existsSync(blueprintPath) || !isSafeConversationId(newConversationId)) {
    return { ok: false, code: 'INVALID_ARGS' };
  }
  let prevId = '';
  const rmw = updateBlueprint(blueprintPath, (cur) => {
    const cycle = cur?.runtime?.cycle;
    if (!cur || !cycle || cycle.state !== 'awaiting_fresh_session' || cycle.spawning?.nonce !== nonce) {
      return { blueprint: null, meta: { ok: false, code: 'STALE_SPAWN_NONCE' } };
    }
    prevId = String(cycle.yieldedFromConversationId || '').trim();
    if (prevId && !cur.runtime.previousRoots.includes(prevId)) {
      cur.runtime.previousRoots.push(prevId);
    }
    cur.runtime.generation = Math.max(1, Number(cur.runtime.generation || 1)) + 1;
    cur.activeConversationId = newConversationId;
    cur.paused = false;
    cur.runtime.resumedAt = now;
    cycle.state = 'running';
    cycle.cycleCount = Math.max(0, Number(cycle.cycleCount || 0)) + 1;
    cycle.spawnFailCount = 0;
    cycle.spawning = null;
    cur.updatedAt = now;
    return { blueprint: cur, meta: { ok: true } };
  }, { allowPause: true });

  if (!rmw.updated) return rmw.meta || { ok: false, code: 'COMPLETE_FAILED' };
  const saved = rmw.blueprint;
  bindBlueprintConversation(newConversationId, saved.workspaceRoot, { blueprintPath, dataDir, now });
  if (prevId && prevId !== newConversationId) {
    clearBlueprintBinding(prevId, { dataDir, now });
  }
  registerActiveBlueprint({
    workspaceRoot: saved.workspaceRoot,
    blueprintPath,
    blueprintId: saved.id,
    title: saved.projectTitle || saved.goal || '',
    projectId: saved.runtime?.projectId || '',
    model: saved.runtime?.model || '',
    activeConversationId: saved.activeConversationId,
    cycleState: 'running',
    paused: false,
    now
  }, { dataDir });
  syncExecutionBoardFile(saved, { dataDir, now });
  return { ok: true, blueprint: saved };
}

/**
 * Sidecar Supervisor 专用：处理拉起失败（unconfirmed 立即转 blocked 严禁重试；明确拒收累计超限转 paused）
 */
export function failBlueprintCycleSpawn(blueprintPath, {
  nonce,
  unconfirmed = false,
  code = 'SPAWN_FAILED',
  message = '',
  maxFailures = 3,
  dataDir,
  now = Date.now()
} = {}) {
  if (!blueprintPath || !existsSync(blueprintPath)) return { ok: false, code: 'BLUEPRINT_NOT_FOUND' };
  const rmw = updateBlueprint(blueprintPath, (cur) => {
    const cycle = cur?.runtime?.cycle;
    if (!cur || !cycle || cycle.spawning?.nonce !== nonce) {
      return { blueprint: null, meta: { ok: false, code: 'STALE_SPAWN_NONCE' } };
    }
    cycle.spawning = null;
    if (unconfirmed) {
      cur.paused = true;
      cycle.state = 'blocked';
      cycle.pauseReason = `${code}:${String(message || '').slice(0, 180)}`;
    } else {
      cycle.spawnFailCount = Math.max(0, Number(cycle.spawnFailCount || 0)) + 1;
      if (cycle.spawnFailCount >= maxFailures) {
        cur.paused = true;
        cycle.state = 'paused';
        cycle.pauseReason = `spawn_failed(${cycle.spawnFailCount}):${code}`;
      }
    }
    cur.updatedAt = now;
    return { blueprint: cur, meta: { ok: true, nextState: cycle.state } };
  }, { allowPause: true });
  if (!rmw.updated) return rmw.meta || { ok: false, code: 'UPDATE_FAILED' };
  const saved = rmw.blueprint;
  registerActiveBlueprint({
    workspaceRoot: saved.workspaceRoot,
    blueprintPath,
    blueprintId: saved.id,
    title: saved.projectTitle || saved.goal || '',
    projectId: saved.runtime?.projectId || '',
    model: saved.runtime?.model || '',
    activeConversationId: saved.activeConversationId,
    cycleState: saved.runtime?.cycle?.state || 'paused',
    paused: Boolean(saved.paused),
    now
  }, { dataDir });
  syncExecutionBoardFile(saved, { dataDir, now });
  return { ok: true, nextState: rmw.meta.nextState, blueprint: saved };
}

/**
 * Sidecar Supervisor 专用：低配额或无进展硬停时平稳停机
 */
export function pauseBlueprintForSupervisor(blueprintPath, { cycleState = 'paused', reason = '', dataDir, now = Date.now() } = {}) {
  if (!blueprintPath || !existsSync(blueprintPath)) return { ok: false, code: 'BLUEPRINT_NOT_FOUND' };
  const targetState = cycleState === 'hard_stopped' ? 'hard_stopped' : 'paused';
  const rmw = updateBlueprint(blueprintPath, (cur) => {
    const cycle = cur?.runtime?.cycle;
    if (!cur || !cycle) return { blueprint: null, meta: { ok: false, code: 'INVALID_BLUEPRINT' } };
    cur.paused = true;
    cycle.state = targetState;
    cycle.spawning = null;
    if (targetState === 'hard_stopped') {
      cycle.hardStopReason = String(reason || '').slice(0, 240);
    } else {
      cycle.pauseReason = String(reason || '').slice(0, 240);
    }
    cur.updatedAt = now;
    return { blueprint: cur, meta: { ok: true } };
  }, { allowPause: true });
  if (!rmw.updated) return rmw.meta || { ok: false, code: 'UPDATE_FAILED' };
  const saved = rmw.blueprint;
  registerActiveBlueprint({
    workspaceRoot: saved.workspaceRoot,
    blueprintPath,
    blueprintId: saved.id,
    title: saved.projectTitle || saved.goal || '',
    projectId: saved.runtime?.projectId || '',
    model: saved.runtime?.model || '',
    activeConversationId: saved.activeConversationId,
    cycleState: targetState,
    paused: true,
    now
  }, { dataDir });
  syncExecutionBoardFile(saved, { dataDir, now });
  return { ok: true, blueprint: saved };
}
