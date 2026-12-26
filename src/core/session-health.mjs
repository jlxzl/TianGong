/**
 * 天工（TianGong）会话健康评估、压缩计数、工作区脏状态与客观成果指纹核心模块
 *
 * 职责边界：
 * 1. 压缩计数：增量扫描 transcript.jsonl 中的 CHECKPOINT 事件（零整文件爆内存，带偏移缓存）
 * 2. 活跃成员核验：读取 members.json 统计当前会话的业务 worker（自动排除 coordinator 与系统观察员）
 * 3. 工作区脏检查：忽略 .tiangong/* 过程文件，Fail-Closed 处理 git status 异常，并按蓝图写范围区分范围内增量与范围外未知改动
 * 4. 换脑水位评估：统一评估蓝图主调度会话的 4 维换脑红线与普通会话的轻量上下文健康提醒
 * 5. 客观成果指纹：仅对已验收切片、已落地阶段与已冻结契约计算摘要，用于无进展熔断与冷启动简报
 */

import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { readFileSyncWithRetry } from './atomic-fs.mjs';
import {
  getAntigravityRoot,
  isReviewWorkerName,
  isSwarmSystemRoleName,
  READ_ONLY_OR_SANDBOX_SUBAGENTS,
  readConversationSummaries,
  readLatestGeneration,
  readQuotaSamples
} from './antigravity-db.mjs';
import {
  collectBlueprintGraph,
  evaluateCondition,
  getBlueprintReviewScope,
  getFinalReviewPhase,
  hasAcceptedSlice,
  hasLandedPhase,
  isAtFinalOnlyGateBoundary,
  isFinalReviewPhase,
  sliceRequiresReview
} from './blueprint-graph.mjs';
import { getBlueprintRepairDigest } from './engineering-brief.mjs';
import { safeSignalIdentifier } from './friction-log.mjs';
import { isSafeConversationId } from './insights-contract.mjs';
import { detectCredentialLabel, redactCredentialText } from './privacy-redact.mjs';
import { formatRepairDigestLines } from './repair-convergence.mjs';
import { REPO_PROCESS_FILE_REL_PATHS, REPO_TIANGONG_DIRNAME } from './repo-tiangong.mjs';
import { loadSettings } from './settings.mjs';
import { getStateKey, markStateKey } from './state.mjs';

const CHECKPOINT_LINE_RE = /"type"\s*:\s*"CHECKPOINT"/;
const BLUEPRINT_READONLY_ROLE_RE = /^(?:reviewer|final|visual|audit|recheck|verify|(?:light|l2)[-_]?review(?:er)?)(?:[-_]?\d+)?$/i;

function normalizeSlashPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function digestJson(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * 增量统计 transcript.jsonl 中的 CHECKPOINT（被动/主动压缩）次数（零整文件爆内存，带偏移缓存）
 */
export function countTranscriptCompactions(conversationId, { appDataDir, dataDir, now = Date.now() } = {}) {
  if (!isSafeConversationId(conversationId)) return 0;
  const transcriptPath = join(
    getAntigravityRoot(appDataDir),
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  if (!existsSync(transcriptPath)) return 0;

  let st;
  try {
    st = statSync(transcriptPath);
  } catch {
    return 0;
  }
  const size = Number(st.size || 0);
  const mtimeMs = Math.floor(Number(st.mtimeMs || 0));
  if (size <= 0) return 0;

  const cacheKey = `${conversationId}::compactionCache`;
  const cached = getStateKey(cacheKey, { dataDir, now });
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs && Number.isFinite(Number(cached.count))) {
    return Number(cached.count) + Math.max(0, Number(cached.tailCount || 0));
  }

  let offset = 0;
  let count = 0;
  if (cached && Number(cached.offset) > 0 && Number(cached.offset) <= size) {
    offset = Number(cached.offset);
    count = Number(cached.count || 0);
  }

  let fd = -1;
  try {
    fd = openSync(transcriptPath, 'r');
    const chunkSize = 256 * 1024;
    const buf = Buffer.allocUnsafe(chunkSize);
    let pos = offset;
    let carry = '';
    let lastCommittedOffset = offset;

    while (pos < size) {
      const toRead = Math.min(chunkSize, size - pos);
      const bytesRead = readSync(fd, buf, 0, toRead, pos);
      if (bytesRead <= 0) break;
      const chunkText = buf.subarray(0, bytesRead).toString('utf8');
      const combined = carry + chunkText;
      const lastNl = combined.lastIndexOf('\n');
      if (lastNl === -1) {
        carry = combined;
      } else {
        const completeBlock = combined.slice(0, lastNl);
        const remainder = combined.slice(lastNl + 1);
        const lines = completeBlock.split('\n');
        for (const line of lines) {
          if (line.includes('CHECKPOINT') && CHECKPOINT_LINE_RE.test(line)) {
            count += 1;
          }
        }
        carry = remainder;
        lastCommittedOffset = pos + bytesRead - Buffer.byteLength(remainder, 'utf8');
      }
      pos += bytesRead;
    }

    // 处理末尾无换行符的完整 JSON 行（不前推 offset，防止半行写完前漏计）
    let tailCount = 0;
    if (carry.trim().endsWith('}') && carry.includes('CHECKPOINT') && CHECKPOINT_LINE_RE.test(carry)) {
      tailCount = 1;
    }

    const totalCount = count + tailCount;
    if (cached || totalCount > 0 || size >= 65536) {
      markStateKey(cacheKey, {
        offset: lastCommittedOffset,
        count,
        tailCount,
        size,
        mtimeMs
      }, { dataDir, now });
    }

    return totalCount;
  } catch {
    return count;
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * 读取当前 Swarm 会话的业务 worker 统计（自动排除 coordinator 与 monitor/narrator）
 */
export function inspectSwarmBusinessWorkers(conversationId, { appDataDir } = {}) {
  if (!isSafeConversationId(conversationId)) {
    return { hasSwarm: false, totalWorkers: 0, activeWorkers: [] };
  }
  const sysGenDir = join(
    getAntigravityRoot(appDataDir),
    'brain',
    conversationId,
    '.system_generated'
  );
  const membersPath = join(sysGenDir, 'swarm', 'members.json');
  let hasSwarm = false;
  let swarmActiveWorkers = 0;
  let totalWorkers = 0;
  let unknown = false;
  const activeWorkers = [];

  if (existsSync(membersPath)) {
    hasSwarm = true;
    try {
      const raw = readFileSyncWithRetry(membersPath);
      const parsed = JSON.parse(raw?.replace(/^\uFEFF/, '') || 'null');
      const membersObj = parsed?.members;
      if (!membersObj || typeof membersObj !== 'object' || Array.isArray(membersObj)) {
        return { hasSwarm: true, swarmActiveWorkers: 0, totalWorkers: 0, activeWorkers: [], unknown: true };
      }
      for (const [name, info] of Object.entries(membersObj)) {
        const cleanName = String(name || '').trim();
        if (!cleanName) continue;
        const role = String(info?.role || '').trim().toLowerCase();
        if (cleanName.toLowerCase() === 'coordinator' || role === 'coordinator') continue;
        if (isSwarmSystemRoleName(cleanName)) continue;
        totalWorkers += 1;
        if (!info?.killed) {
          swarmActiveWorkers += 1;
          activeWorkers.push(safeSignalIdentifier(cleanName));
        }
      }
    } catch {
      return { hasSwarm: true, swarmActiveWorkers: 0, totalWorkers: 0, activeWorkers: [], unknown: true };
    }
  }

  // 同步核验 orchestration=subagent 下仍在运行/排队中的非只读业务子代理（排除只读审查员并与宿主 DB 交叉核验防陈旧描述符假豁免）
  const ACTIVE_SUBAGENT_STATES = new Set([
    'SUBAGENT_STATE_RUNNING',
    'SUBAGENT_STATE_QUEUED',
    'SUBAGENT_STATE_STARTING',
    'SUBAGENT_STATE_PENDING',
    'SUBAGENT_STATE_INITIALIZING'
  ]);
  const subagentsDir = join(sysGenDir, 'subagents');
  if (existsSync(subagentsDir)) {
    try {
      const files = readdirSync(subagentsDir).filter(f => f.endsWith('.json'));
      const seenActive = new Set(activeWorkers.map(n => n.toLowerCase()));
      const seenSubagentIds = new Set();
      const activeCandidates = [];
      for (const fn of files) {
        const raw = readFileSyncWithRetry(join(subagentsDir, fn));
        const desc = JSON.parse(raw?.replace(/^\uFEFF/, '') || 'null');
        const sub = desc?.subagentDescriptor;
        if (!sub) continue;
        const typeLower = String(sub.typeName || '').trim().toLowerCase();
        if (!typeLower || typeLower === 'worker' || READ_ONLY_OR_SANDBOX_SUBAGENTS.has(typeLower)) continue;
        const roleName = String(sub.role || typeLower).trim();
        if (!roleName || isSwarmSystemRoleName(roleName) || isReviewWorkerName(roleName) || BLUEPRINT_READONLY_ROLE_RE.test(roleName)) continue;
        const cid = String(desc?.conversationId || desc?.id || fn.replace(/\.json$/i, '')).trim();
        const subKey = cid.toLowerCase();
        if (subKey && !seenSubagentIds.has(subKey)) {
          seenSubagentIds.add(subKey);
          totalWorkers += 1;
        }
        const state = String(desc?.state || '').trim().toUpperCase();
        if (ACTIVE_SUBAGENT_STATES.has(state)) {
          activeCandidates.push({ cid, roleName });
        }
      }
      if (activeCandidates.length > 0) {
        const dbRowMap = new Map();
        try {
          const rows = readConversationSummaries({
            appDataDir,
            conversationIds: activeCandidates.map(c => c.cid).filter(Boolean)
          });
          for (const r of (Array.isArray(rows) ? rows : [])) {
            if (r?.conversationId) dbRowMap.set(r.conversationId, r);
          }
        } catch {
          // DB 不可读时保守沿用 JSON 状态
        }
        for (const { cid, roleName } of activeCandidates) {
          const row = dbRowMap.get(cid);
          // 若宿主 DB 已有该子代理记录且明确标记已结束/已杀死/非运行，说明 JSON 描述符陈旧滞留，不再误判为在途
          if (row && (row.killed || row.isRunning === false || (row.status && row.status !== 'CASCADE_RUN_STATUS_RUNNING' && !row.notFullyIdle))) {
            continue;
          }
          const safe = safeSignalIdentifier(roleName);
          if (safe && !seenActive.has(safe.toLowerCase())) {
            seenActive.add(safe.toLowerCase());
            activeWorkers.push(safe);
          }
        }
      }
    } catch {
      unknown = true;
    }
  }

  return unknown
    ? { hasSwarm, swarmActiveWorkers, totalWorkers, activeWorkers, unknown: true }
    : { hasSwarm, swarmActiveWorkers, totalWorkers, activeWorkers };
}

function parsePorcelainDirtyPaths(statusRaw) {
  const paths = [];
  for (const rawLine of String(statusRaw || '').split(/\r?\n/)) {
    const trimmed = rawLine.trimEnd();
    if (!trimmed) continue;
    const pathPart = trimmed.slice(3).trim();
    if (pathPart.includes(' -> ')) {
      for (const seg of pathPart.split(' -> ')) {
        const normalized = normalizeSlashPath(seg.trim().replace(/^"(.*)"$/, '$1'));
        if (normalized) paths.push(normalized);
      }
      continue;
    }
    const normalized = normalizeSlashPath(pathPart.replace(/^"(.*)"$/, '$1'));
    if (normalized) paths.push(normalized);
  }
  return [...new Set(paths)];
}

/**
 * 核验工作区 Git 状态（忽略 .tiangong/* 过程文件及其锁/临时文件；在 Git 仓库内若 status 失败则 Fail-Closed）
 * 禁止全局 `-uall`（防大仓库 ENOBUFS）；仅对 `.tiangong/` 及与蓝图写范围可能重叠的未跟踪目录做定向 `-uall` 展开。
 */
export function inspectGitWorkspace(workspaceRoot, { scopeMatcher = null, shouldExpandDir = null } = {}) {
  const result = {
    isGitRepo: false,
    branch: '',
    headShort: '',
    dirtyFiles: [],
    scopedDirtyFiles: [],
    outOfScopeDirtyFiles: [],
    statusFailed: false
  };
  if (!workspaceRoot || !existsSync(workspaceRoot)) return result;
  let branch = '';
  let headShort = '';
  let insideWorkTree = false;
  try {
    const wt = execFileSync('git', ['-C', workspaceRoot, 'rev-parse', '--is-inside-work-tree'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000
    }).trim();
    insideWorkTree = wt === 'true';
  } catch (err) {
    // 明确存在 .git 目录/文件或命令超时时不得静默误报非 Git 仓库（Fail-Closed）
    if (existsSync(join(workspaceRoot, '.git')) || err?.code === 'ETIMEDOUT' || err?.killed) {
      const marker = `<git-probe-failed:${String(err?.code || 'timeout')}>`;
      return {
        isGitRepo: true,
        branch: '',
        headShort: '',
        dirtyFiles: [marker],
        scopedDirtyFiles: [],
        outOfScopeDirtyFiles: [marker],
        statusFailed: true
      };
    }
    return result;
  }
  if (!insideWorkTree) return result;

  try {
    branch = execFileSync('git', ['-C', workspaceRoot, 'branch', '--show-current'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000
    }).trim();
  } catch { /* 分离 HEAD 或空仓库允许继续走 status */ }
  try {
    headShort = execFileSync('git', ['-C', workspaceRoot, 'rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000
    }).trim();
  } catch { /* 新仓库尚无 HEAD 时仍须继续核实未跟踪文件 */ }

  try {
    const statusRaw = execFileSync('git', ['-c', 'core.quotePath=false', '-C', workspaceRoot, 'status', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024
    });
    const rawPaths = parsePorcelainDirtyPaths(statusRaw);
    const expandedPaths = [];
    const dirsToExpand = [];
    for (const rel of rawPaths) {
      if (rel === REPO_TIANGONG_DIRNAME || rel === `${REPO_TIANGONG_DIRNAME}/`) {
        dirsToExpand.push(REPO_TIANGONG_DIRNAME);
      } else if (rel.endsWith('/') && typeof shouldExpandDir === 'function' && shouldExpandDir(rel)) {
        dirsToExpand.push(rel.replace(/\/+$/, ''));
      } else {
        expandedPaths.push(rel);
      }
    }
    if (dirsToExpand.length > 0) {
      const uniqueDirs = [...new Set(dirsToExpand)];
      const subRaw = execFileSync(
        'git',
        ['-c', 'core.quotePath=false', '-C', workspaceRoot, 'status', '--porcelain', '-uall', '--', ...uniqueDirs],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 5000,
          maxBuffer: 8 * 1024 * 1024
        }
      );
      expandedPaths.push(...parsePorcelainDirtyPaths(subRaw));
    }
    const isIgnoredProcessFile = (rel) => (
      rel === `${REPO_TIANGONG_DIRNAME}/.migrate.lock` ||
      REPO_PROCESS_FILE_REL_PATHS.some((ign) =>
        rel === ign || rel.startsWith(`${ign}/`) || rel === `${ign}.lock` || rel.startsWith(`${ign}.tmp`)
      )
    );
    const dirtyFiles = expandedPaths.filter((rel) => !isIgnoredProcessFile(rel));
    const scopedDirtyFiles = [];
    const outOfScopeDirtyFiles = [];
    for (const rel of dirtyFiles) {
      if (typeof scopeMatcher === 'function' && scopeMatcher(rel)) {
        scopedDirtyFiles.push(rel);
      } else {
        outOfScopeDirtyFiles.push(rel);
      }
    }
    return {
      isGitRepo: true,
      branch,
      headShort,
      dirtyFiles,
      scopedDirtyFiles,
      outOfScopeDirtyFiles,
      statusFailed: false
    };
  } catch (err) {
    const code = String(err?.code || 'status_error');
    const marker = `<git-status-failed:${code}>`;
    return {
      isGitRepo: true,
      branch,
      headShort,
      dirtyFiles: [marker],
      scopedDirtyFiles: [],
      outOfScopeDirtyFiles: [marker],
      statusFailed: true
    };
  }
}

/**
 * 检查当前配额是否已触及软冻结/强收尾线（BYOK 生效时豁免）
 */
export function checkQuotaBlockedForCycle(settings, { quotaSamplesPath, dataDir, appDataDir, now = Date.now() } = {}) {
  const qg = settings?.modules?.quotaGuard;
  if (!qg?.quota?.enabled) return { blocked: false, reason: '' };
  const quota = readQuotaSamples({
    quotaSamplesPath,
    dataDir,
    appDataDir,
    forProtection: true,
    freshnessMinutes: qg.quota.freshnessMinutes,
    now
  });
  if (quota?.byok?.active) return { blocked: false, reason: '' };
  const reasons = [];
  if (quota.fiveHour?.fresh && quota.fiveHour.remainingPct <= qg.quota.swarm5hSoftFreezePct) {
    reasons.push(`Gemini 5h 窗口仅剩 ${quota.fiveHour.remainingPct}%（≤ 软冻结线 ${qg.quota.swarm5hSoftFreezePct}%）`);
  }
  if (quota.weekly?.fresh && quota.weekly.remainingPct <= qg.quota.weeklySoftFreezePct) {
    reasons.push(`Gemini 周限额仅剩 ${quota.weekly.remainingPct}%（≤ 软冻结线 ${qg.quota.weeklySoftFreezePct}%）`);
  }
  return {
    blocked: reasons.length > 0,
    reason: reasons.join('，')
  };
}

/**
 * 客观计算蓝图可恢复成果指纹（只对已验收切片、已落地阶段、已冻结契约与客观待续项取摘要；
 * 不把时间戳、轮换次数、纯返修次数/返修日志或自报文字算作进展）
 */
export function computeBlueprintWorkset(bp, graphOrOpts = undefined, maybeOpts = undefined) {
  const isGraph = Boolean(
    graphOrOpts &&
    typeof graphOrOpts === 'object' &&
    Array.isArray(graphOrOpts.allSlices) &&
    graphOrOpts.contractProducers instanceof Map
  );
  const opts = isGraph
    ? (maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : {})
    : (graphOrOpts && typeof graphOrOpts === 'object' ? graphOrOpts : {});
  const graph = isGraph
    ? graphOrOpts
    : (opts.graph && Array.isArray(opts.graph.allSlices) ? opts.graph : collectBlueprintGraph(bp));
  const progressFacts = [];
  const worksetFacts = [];
  const outstanding = [];
  const frozenContracts = [];
  const rt = bp?.runtime || {};

  for (const { slice, phaseId } of graph.allSlices) {
    const ev = rt.sliceEvidence?.[slice.id];
    const key = `${phaseId}/${slice.id}`;
    const hasSnapshot = /^[a-f0-9]{64}$/.test(ev?.outputDigest);
    if (hasAcceptedSlice(bp, slice)) {
      const fact = [key, 'accepted', ev.outputDigest, ev.receiptRef];
      progressFacts.push(fact);
      worksetFacts.push(fact);
    } else if (slice.status === 'blocked' || ev?.invalidated || ev?.reviewStatus === 'failed') {
      const reason = slice.blockedReason || ev?.invalidationReason || '';
      outstanding.push(`${key} 待修/受阻${reason ? '：' + reason : ''}`);
      if (hasSnapshot && reason) worksetFacts.push([key, 'repair', ev.outputDigest, reason]);
    } else if (slice.status === 'in_review' || slice.status === 'accepted' || slice.status === 'completed') {
      const needReview = sliceRequiresReview(bp, slice);
      outstanding.push(`${key} ${needReview ? '待独立复核及验证' : '待机检验收（免逐片审）'}${slice.verifyCmd ? '：' + slice.verifyCmd : ''}`);
      if (slice.status === 'in_review' && hasSnapshot) worksetFacts.push([key, 'review', ev.outputDigest]);
    }
  }

  for (const id of graph.contractProducers.keys()) {
    const contract = evaluateCondition(bp, graph, `contract:${id}`);
    if (contract.satisfied && /^[a-f0-9]{64}$/.test(contract.versionDigest)) {
      const fact = ['contract', id, contract.versionDigest];
      progressFacts.push(fact);
      worksetFacts.push(fact);
      frozenContracts.push(`${id}@${contract.versionDigest.slice(0, 8)}`);
    }
  }

  const finalRepairedSet = new Set(Array.isArray(rt.finalReviewRepairedSlices) ? rt.finalReviewRepairedSlices : []);
  for (const phase of (bp?.phases || [])) {
    const evidence = rt.phaseEvidence?.[phase.id];
    if (hasLandedPhase(bp, phase)) {
      const fact = [phase.id, 'land', evidence.receiptRef];
      progressFacts.push(fact);
      worksetFacts.push(fact);
      if (finalRepairedSet.size > 0) {
        const repairedInPhase = (phase.stages?.build?.waves || [])
          .flatMap(w => w?.slices || [])
          .filter(s => finalRepairedSet.has(s.id))
          .map(s => s.id);
        if (repairedInPhase.length > 0) {
          outstanding.push(`${phase.id} 含终审跨阶段返修切片（${repairedInPhase.join('、')}），待最终阶段汇总复验`);
        }
      }
      continue;
    }
    if (phase.status === 'pending' && !phase.checkpoint && !evidence) continue;
    if (phase.checkpoint?.digest) worksetFacts.push([phase.id, 'checkpoint', phase.checkpoint.digest]);
    if (evidence?.digest && !evidence.invalidated) {
      worksetFacts.push([phase.id, evidence.digest, evidence.finalAudited, evidence.visualVerified, evidence.regressionPassed]);
      if (phase.stages?.review?.status === 'completed' || evidence.finalAudited) {
        progressFacts.push([phase.id, 'review', evidence.digest, Boolean(evidence.finalAudited)]);
      }
      if (phase.stages?.verify?.status === 'completed' || evidence.regressionPassed || evidence.visualVerified) {
        progressFacts.push([phase.id, 'verify', evidence.digest, Boolean(evidence.regressionPassed), Boolean(evidence.visualVerified)]);
      }
    }
    const gaps = [];
    const reviewSkipped = getBlueprintReviewScope(bp) === 'final_only' && !isFinalReviewPhase(bp, phase) && phase.stages?.review?.status === 'skipped';
    if (!reviewSkipped && (evidence?.invalidated || phase.stages?.review?.status !== 'completed' ||
        (phase.stages?.review?.requireCleanFinalAudit && !evidence?.finalAudited))) {
      gaps.push('跨片终审');
    }
    if (evidence?.invalidated || !evidence?.regressionPassed || (phase.stages?.verify?.visualCheck && !evidence?.visualVerified)) {
      gaps.push(`验证/回归（${[...(phase.stages?.verify?.scenarios || []), phase.stages?.land?.regressionCmd].filter(Boolean).join('、') || '按蓝图'}）`);
    }
    outstanding.push(`${phase.id} 待${[...gaps, '落地核验'].join('、')}`);
  }

  for (const att of (rt.attempts || [])) {
    if (['review', 'verify', 'visual'].includes(att.mode) && ['aborted', 'retired'].includes(att.status) && !att.snapshotAfter) {
      outstanding.push(`${att.sliceId || att.phaseId} ${att.mode} 委托已结束，待接续核对`);
    }
  }

  const progressDigest = progressFacts.length ? digestJson(progressFacts) : '';
  const repairDigest = getBlueprintRepairDigest(bp, {
    dataDir: opts.dataDir,
    now: opts.now,
    privateAuditsBySlice: opts.privateAuditsBySlice,
    maxSlices: opts.maxSlices,
    maxEntriesPerSlice: opts.maxEntriesPerSlice
  });
  const repairDigestLines = formatRepairDigestLines(repairDigest);

  return {
    progressDigest,
    worksetHash: progressDigest,
    workset: worksetFacts.length ? digestJson(worksetFacts) : '',
    outstanding: [...new Set(outstanding)],
    frozenContracts,
    repairDigest,
    repairDigestLines
  };
}

/**
 * 客观评估蓝图主调度会话是否已触达自动换脑红线（4 维联合判定）
 */
export function evaluateSessionCycleReadiness(bp, conversationId, {
  settings,
  dataDir,
  appDataDir,
  quotaSamplesPath,
  now = Date.now(),
  includeQuotaCheck = true
} = {}) {
  const resolvedSettings = settings || loadSettings({ dataDir });
  const qg = resolvedSettings?.modules?.quotaGuard;
  const sc = qg?.sessionCycle;
  if (!resolvedSettings?.enabled || !qg?.enabled || !sc?.enabled) {
    return { active: false, shouldYield: false, blockedBy: 'disabled' };
  }
  if (!bp || bp.kind !== 'engineering' || !['ready', 'executing'].includes(bp.status)) {
    return { active: false, shouldYield: false, blockedBy: 'inactive' };
  }
  if (bp.paused) {
    return { active: false, shouldYield: false, blockedBy: 'paused' };
  }
  const cycle = bp.runtime?.cycle || {};
  if (cycle.state && cycle.state !== 'running') {
    return { active: false, shouldYield: false, blockedBy: cycle.state };
  }
  if (conversationId && bp.activeConversationId && bp.activeConversationId !== conversationId) {
    return { active: false, shouldYield: false, blockedBy: 'not_active_conversation' };
  }

  const effectiveConvId = conversationId || bp.activeConversationId || '';
  const unlandedPhases = (bp.phases || []).filter((p) => !hasLandedPhase(bp, p));
  const landedPhases = (bp.phases || []).filter((p) => hasLandedPhase(bp, p));
  const remainingCount = unlandedPhases.length;
  const targetPhase = unlandedPhases[0] || null;
  const lastLandedPhase = landedPhases.length > 0 ? landedPhases[landedPhases.length - 1] : null;

  const latestGen = effectiveConvId ? readLatestGeneration(effectiveConvId, { appDataDir }) : null;
  const ctxTokens = Number(latestGen?.ctxTokens || 0);
  const idleMinutes = latestGen?.lastRequestMs ? Math.max(0, (now - latestGen.lastRequestMs) / 60000) : 0;
  const compactionCount = effectiveConvId ? countTranscriptCompactions(effectiveConvId, { appDataDir, dataDir, now }) : 0;
  const workersInfo = effectiveConvId
    ? inspectSwarmBusinessWorkers(effectiveConvId, { appDataDir })
    : { hasSwarm: false, totalWorkers: 0, activeWorkers: [] };

  const metrics = {
    ctxTokens,
    ctxK: Math.round(ctxTokens / 1000),
    idleMinutes: Math.round(idleMinutes),
    compactionCount,
    businessWorkerCount: workersInfo.totalWorkers,
    activeBusinessWorkers: workersInfo.activeWorkers,
    workersUnknown: Boolean(workersInfo.unknown),
    remainingCount,
    cycleCount: Number(cycle.cycleCount || 0),
    noProgressCycles: Number(cycle.noProgressCycles || 0),
    latestModel: detectCredentialLabel(latestGen?.modelName)
      ? ''
      : redactCredentialText(latestGen?.normalizedModel || latestGen?.modelName || '')
  };

  if (remainingCount === 0) {
    return {
      active: true,
      shouldYield: false,
      blockedBy: 'no_remaining_phases',
      reasons: [],
      isFinalPhase: false,
      targetPhase: null,
      lastLandedPhase,
      metrics
    };
  }

  if (metrics.cycleCount >= sc.maxCycles) {
    return {
      active: true,
      shouldYield: false,
      blockedBy: 'max_cycles_reached',
      reasons: [`已达自动换脑次数上限（${metrics.cycleCount}/${sc.maxCycles} 轮）`],
      isFinalPhase: remainingCount === 1,
      targetPhase,
      lastLandedPhase,
      metrics
    };
  }

  if (includeQuotaCheck) {
    const quotaGate = checkQuotaBlockedForCycle(resolvedSettings, { quotaSamplesPath, dataDir, appDataDir, now });
    if (quotaGate.blocked) {
      return {
        active: true,
        shouldYield: false,
        blockedBy: 'low_quota',
        quotaReason: quotaGate.reason,
        reasons: [],
        isFinalPhase: remainingCount === 1,
        targetPhase,
        lastLandedPhase,
        metrics
      };
    }
  }

  const cp = qg.cacheProtection || {};
  const coldMinCtx = Number(cp.coldStartMinCtxTokens || 150000);
  const coldIdleMin = Number(cp.coldStartIdleMinutes || 60);

  const reviewScope = getBlueprintReviewScope(bp);
  const isFinalPhase = remainingCount === 1;
  const atFinalOnlyGate = reviewScope === 'final_only' && isAtFinalOnlyGateBoundary(bp);
  const currentGenAttempts = (bp?.runtime?.attempts || []).filter(a =>
    a && a.generation === (bp?.runtime?.generation || 1) &&
    ['implement', 'freeze', 'repair'].includes(a.mode) &&
    !['aborted', 'unconfirmed_timeout'].includes(a.status)
  ).length;
  const effectiveTotalWorkers = Math.max(workersInfo.totalWorkers, currentGenAttempts);
  metrics.totalWorkers = effectiveTotalWorkers;

  const ctxLimit = (reviewScope === 'per_phase' && isFinalPhase) ? sc.finalItemMaxCtxTokens : sc.ctxThresholdTokens;
  const preFinalGateLimit = Math.min(ctxLimit, Number(sc.preFinalGateCtxTokens || 240000));
  const reasons = [];
  let primaryReason = '';

  if (compactionCount >= sc.maxCompactions) {
    primaryReason = primaryReason || 'compaction';
    reasons.push(`已触发 ${compactionCount} 次上下文压缩（质量红线 ≥ ${sc.maxCompactions} 次）`);
  }
  if (ctxTokens >= ctxLimit) {
    primaryReason = primaryReason || 'watermark';
    const label = (reviewScope === 'per_phase' && isFinalPhase) ? '末阶段质量保护上限' : '预防换脑水位';
    reasons.push(`当前上下文约 ${Math.round(ctxTokens / 1000)}K tokens（已达${label} ≥ ${Math.round(ctxLimit / 1000)}K）`);
  } else if (atFinalOnlyGate && ctxTokens >= preFinalGateLimit) {
    primaryReason = primaryReason || 'pre_final_gate';
    reasons.push(`全工程切片已验收、即将进入最终聚合终审与分层实机 E2E，当前上下文约 ${Math.round(ctxTokens / 1000)}K（≥ ${Math.round(preFinalGateLimit / 1000)}K），建议先交棒给全新干净会话专注终审验收`);
  }
  if (!isFinalPhase && sc.maxWorkers > 0 && effectiveTotalWorkers >= sc.maxWorkers) {
    primaryReason = primaryReason || 'workers';
    reasons.push(`当前会话累计业务成员 ${effectiveTotalWorkers} 个（已达单会话成员上限 ≥ ${sc.maxWorkers} 个）`);
  }
  if (idleMinutes > coldIdleMin && ctxTokens >= coldMinCtx) {
    primaryReason = primaryReason || 'cold_cache';
    reasons.push(`缓存已闲置 ${Math.round(idleMinutes)} 分钟且上下文约 ${Math.round(ctxTokens / 1000)}K（冷启动重读不如新会话省钱）`);
  }

  return {
    active: true,
    shouldYield: reasons.length > 0,
    blockedBy: '',
    primaryReason,
    reasons,
    reviewScope,
    atFinalOnlyGate,
    isFinalPhase,
    ctxLimit: atFinalOnlyGate ? preFinalGateLimit : ctxLimit,
    targetPhase,
    lastLandedPhase,
    metrics
  };
}

/**
 * 普通无蓝图会话的轻量上下文健康检查（仅用于提醒走 /handoff，不拦截、不自动拉起）
 */
export function evaluatePlainSessionHealth(conversationId, {
  settings,
  dataDir,
  appDataDir,
  now = Date.now()
} = {}) {
  const resolvedSettings = settings || loadSettings({ dataDir });
  const qg = resolvedSettings?.modules?.quotaGuard;
  const sc = qg?.sessionCycle;
  if (!resolvedSettings?.enabled || !qg?.enabled || !sc?.enabled || !isSafeConversationId(conversationId)) {
    return { shouldRemind: false, reasons: [], metrics: null };
  }

  const latestGen = readLatestGeneration(conversationId, { appDataDir });
  const ctxTokens = Number(latestGen?.ctxTokens || 0);
  const compactionCount = countTranscriptCompactions(conversationId, { appDataDir, dataDir, now });
  const reasons = [];
  if (compactionCount >= sc.maxCompactions) {
    reasons.push(`已发生 ${compactionCount} 次上下文压缩`);
  }
  if (ctxTokens >= sc.ctxThresholdTokens) {
    reasons.push(`当前上下文约 ${Math.round(ctxTokens / 1000)}K tokens（≥ ${Math.round(sc.ctxThresholdTokens / 1000)}K）`);
  }

  return {
    shouldRemind: reasons.length > 0,
    reasons,
    metrics: {
      ctxTokens,
      ctxK: Math.round(ctxTokens / 1000),
      compactionCount
    }
  };
}
