/**
 * 天工（TianGong）多阶段大任务自动接力核心引擎
 *
 * 职责边界：
 * 1. 状态与绑定：维护工作区 .tiangong/relay-state.json 与会话绑定指针（零依赖、原子锁写入）
 * 2. 客观水位评估：直接读取 Antigravity 本地 SQLite（ctxTokens/idle）、transcript.jsonl（增量 CHECKPOINT 计数）
 *    与 members.json（业务 worker 计数），按质量优先的可配置阈值输出精确决策
 * 3. 确定性拉起执行：校验单调防重锁、配额、工作树、在途 worker 后调用 ConversationService/CreateConversation，
 *    回查 GetConversation 确认 RUN_STATE_RUNNING 后落盘交棒并自动绑定下一棒会话
 */

import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { readFileSyncWithRetry } from './atomic-fs.mjs';
import { cleanPlanRecord, readPlanJson, requirePlanTarget, withPlanFileLock } from './plan-file.mjs';
import { safeSignalIdentifier } from './friction-log.mjs';
import { detectCredentialLabel, redactCredentialText, redactCredentialsDeep } from './privacy-redact.mjs';
import {
  emptyHostQuota,
  hostLatestGeneration,
  hostQuotaSamples,
  hostRoot,
  isSwarmSystemRoleName
} from './host-facts.mjs';
import { isSafeConversationId } from './insights-contract.mjs';
import { appendEvent } from './events.mjs';
import { loadSettings } from './settings.mjs';
import { getStateKey, markStateKey } from './state.mjs';
import {
  REPO_PROCESS_FILE_REL_PATHS,
  REPO_REL,
  REPO_TIANGONG_DIRNAME,
  ensureRepoTiangongMigrated,
  getRepoTiangongPath
} from './repo-tiangong.mjs';

export const RELAY_STATE_VERSION = 1;
export const RELAY_STATE_REL_PATH = REPO_REL.relayState;
export const DEFAULT_BOARD_REL_PATH = REPO_REL.board;

const IGNORED_DIRTY_PREFIXES = REPO_PROCESS_FILE_REL_PATHS;

const CHECKPOINT_LINE_RE = /"type"\s*:\s*"CHECKPOINT"/;

function normalizeSlashPath(p) {
  return String(p || '').replace(/\\/g, '/');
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

export function getWorkspaceRelayStatePath(workspaceRoot) {
  const root = String(workspaceRoot || '').trim();
  if (!root) return '';
  ensureRepoTiangongMigrated(root);
  return getRepoTiangongPath(root, 'relayState');
}

export function bindRelayConversation(conversationId, workspaceRoot, { statePath = '', dataDir, now = Date.now() } = {}) {
  if (!isSafeConversationId(conversationId)) return false;
  const resolvedStatePath = statePath
    ? resolve(statePath)
    : getWorkspaceRelayStatePath(workspaceRoot);
  if (!resolvedStatePath) return false;
  const resolvedWorkspace = workspaceRoot
    ? resolve(workspaceRoot)
    : dirname(dirname(resolvedStatePath));
  return markStateKey(`${conversationId}::relayBinding`, {
    workspaceRoot: resolvedWorkspace,
    statePath: resolvedStatePath
  }, { dataDir, now });
}

export function clearRelayBinding(conversationId, { dataDir, now = Date.now() } = {}) {
  if (!isSafeConversationId(conversationId)) return false;
  return markStateKey(`${conversationId}::relayBinding`, {
    workspaceRoot: '',
    statePath: '',
    cleared: true
  }, { dataDir, now });
}

export function getRelayBinding(conversationId, { dataDir, now = Date.now() } = {}) {
  if (!isSafeConversationId(conversationId)) return null;
  const rec = getStateKey(`${conversationId}::relayBinding`, { dataDir, now });
  if (!rec || rec.cleared || !rec.statePath) return null;
  return {
    workspaceRoot: String(rec.workspaceRoot || ''),
    statePath: String(rec.statePath || '')
  };
}

export function resolveRelayStatePath(conversationId, {
  workspaceRoot = '',
  workspacePaths = [],
  statePath = '',
  dataDir,
  now = Date.now()
} = {}) {
  if (statePath && typeof statePath === 'string') return resolve(statePath);

  // 多工作区场景优先尊重当前会话已绑定的接力状态路径，避免误读列表首仓库的无关接力文件
  const binding = getRelayBinding(conversationId, { dataDir, now });
  if (binding?.statePath && existsSync(binding.statePath)) {
    return binding.statePath;
  }

  const candidates = [];
  if (Array.isArray(workspacePaths)) {
    for (const p of workspacePaths) {
      if (typeof p === 'string' && p.trim()) candidates.push(p.trim());
    }
  }
  if (workspaceRoot && typeof workspaceRoot === 'string' && workspaceRoot.trim()) {
    candidates.push(workspaceRoot.trim());
  }

  for (const dir of candidates) {
    const candidate = getWorkspaceRelayStatePath(dir);
    if (existsSync(candidate)) return candidate;
  }
  if (binding?.statePath) return binding.statePath;
  if (candidates.length > 0) {
    return getWorkspaceRelayStatePath(candidates[0]);
  }
  return '';
}

function normalizeStageItem(raw, idx) {
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return null;
    // 先取原始分隔位置，不能把脱敏占位中的冒号当成阶段分隔符。
    const colonIdx = text.indexOf(':');
    const originalId = (colonIdx > 0 ? text.slice(0, colonIdx) : text).trim();
    const id = safeSignalIdentifier(originalId);
    const clean = redactCredentialText(text);
    const title = (colonIdx > 0 && id === originalId ? clean.slice(colonIdx + 1) : clean).trim() || id;
    return {
      id,
      title,
      status: 'pending',
      baselineCommit: '',
      summary: '',
      conversationId: ''
    };
  }
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || `stage-${idx + 1}`).trim();
  const title = String(raw.title || id).trim();
  const statusRaw = String(raw.status || 'pending').trim().toLowerCase();
  const status = ['pending', 'in_progress', 'completed', 'skipped'].includes(statusRaw)
    ? statusRaw
    : 'pending';
  return {
    id,
    title,
    status,
    baselineCommit: String(raw.baselineCommit || '').trim(),
    summary: String(raw.summary || '').trim(),
    conversationId: String(raw.conversationId || '').trim(),
    completedAt: Number(raw.completedAt || 0) || 0
  };
}

export function sanitizeRelayState(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const stages = Array.isArray(raw.stages)
    ? raw.stages.map(normalizeStageItem).filter(Boolean)
    : [];
  const charterFiles = dedupeStrings(raw.charterFiles);
  const acceptanceCriteria = dedupeStrings(raw.acceptanceCriteria);
  const tags = Array.isArray(raw.tags)
    ? [...new Set(raw.tags.map((s) => String(s || '').trim()).filter(Boolean))]
    : ['tiangong-relay'];
  const hops = Array.isArray(raw.hops)
    ? raw.hops
      .filter((h) => h && typeof h === 'object')
      .map((h) => ({
        hopIndex: Number(h.hopIndex || 0) || 0,
        fromConversationId: String(h.fromConversationId || '').trim(),
        toConversationId: String(h.toConversationId || '').trim(),
        stageId: String(h.stageId || '').trim(),
        baselineCommit: String(h.baselineCommit || '').trim(),
        model: String(h.model || '').trim(),
        spawnedAt: Number(h.spawnedAt || 0) || 0
      }))
    : [];
  const mode = String(raw.mode || 'swarm').trim().toLowerCase() === 'single' ? 'single' : 'swarm';

  return cleanPlanRecord({
    version: RELAY_STATE_VERSION,
    enabled: raw.enabled !== false,
    projectTitle: String(raw.projectTitle || '').trim(),
    workspaceRoot: String(raw.workspaceRoot || '').trim(),
    charterFiles,
    acceptanceCriteria,
    boardFile: String(raw.boardFile || DEFAULT_BOARD_REL_PATH).trim() || DEFAULT_BOARD_REL_PATH,
    mode,
    tags: tags.length > 0 ? tags : ['tiangong-relay'],
    conversationGroupId: String(raw.conversationGroupId || '').trim(),
    model: String(raw.model || '').trim(),
    stages,
    activeConversationId: String(raw.activeConversationId || '').trim(),
    rootConversationId: String(raw.rootConversationId || '').trim(),
    hopCount: Math.max(0, Math.floor(Number(raw.hopCount ?? hops.length) || 0)),
    hops,
    hardStopped: Boolean(raw.hardStopped),
    hardStopReason: String(raw.hardStopReason || '').trim(),
    updatedAt: Number(raw.updatedAt || 0) || 0
  });
}

export function readRelayState(statePath) {
  if (!statePath || !existsSync(statePath)) return null;
  try {
    return sanitizeRelayState(readPlanJson(statePath));
  } catch {
    return null;
  }
}

export function writeRelayState(statePath, state) {
  const sanitized = sanitizeRelayState(state);
  if (!sanitized) throw new Error('无效的接力状态对象');
  withPlanFileLock(statePath, (write) => write(sanitized));
  return sanitized;
}

export function updateRelayState(statePath, updater) {
  let result = null;
  withPlanFileLock(statePath, (write, old) => {
    const current = old ? sanitizeRelayState(JSON.parse(old)) : null;
    const next = updater(current);
    if (!next) return;
    const sanitized = sanitizeRelayState(next);
    if (!sanitized) return;
    write(sanitized);
    result = sanitized;
  });
  return result;
}

/**
 * 初始化接力状态文件并绑定当前会话（若首项为 pending 自动标记为 in_progress）
 */
export function initRelayState({
  workspaceRoot,
  statePath = '',
  projectTitle = '',
  charterFiles = [],
  acceptanceCriteria = [],
  boardFile = DEFAULT_BOARD_REL_PATH,
  stages = [],
  mode = 'swarm',
  tags = [],
  conversationGroupId = '',
  model = '',
  conversationId = '',
  dataDir,
  now = Date.now()
}) {
  const resolvedWorkspace = resolve(requirePlanTarget(workspaceRoot || process.cwd()));
  requirePlanTarget(statePath);
  const targetStatePath = statePath ? resolve(statePath) : getWorkspaceRelayStatePath(resolvedWorkspace);
  const normalizedStages = stages.map(normalizeStageItem).filter(Boolean);
  if (normalizedStages.length === 0) {
    throw new Error('初始化接力计划至少需要 1 个阶段（--stages）');
  }
  if (!normalizedStages.some((s) => s.status === 'in_progress')) {
    const firstPending = normalizedStages.find((s) => s.status === 'pending');
    if (firstPending) {
      firstPending.status = 'in_progress';
      if (conversationId) firstPending.conversationId = conversationId;
    }
  }

  const finalTags = ['tiangong-relay', ...(Array.isArray(tags) ? tags : [])]
    .map((t) => String(t || '').trim())
    .filter(Boolean);

  const state = writeRelayState(targetStatePath, {
    version: RELAY_STATE_VERSION,
    enabled: true,
    projectTitle: String(projectTitle || '').trim() || resolvedWorkspace.split(/[\\/]/).filter(Boolean).pop() || '多阶段接力任务',
    workspaceRoot: resolvedWorkspace,
    charterFiles,
    acceptanceCriteria,
    boardFile,
    mode,
    tags: [...new Set(finalTags)],
    conversationGroupId,
    model,
    stages: normalizedStages,
    activeConversationId: conversationId || '',
    rootConversationId: conversationId || '',
    hopCount: 0,
    hops: [],
    hardStopped: false,
    hardStopReason: '',
    updatedAt: now
  });

  if (conversationId) {
    bindRelayConversation(conversationId, resolvedWorkspace, {
      statePath: targetStatePath,
      dataDir,
      now
    });
  }

  return { statePath: targetStatePath, state };
}

/**
 * 标记指定阶段（或当前 in_progress 阶段）已完成，记录基线提交号
 */
export function markRelayStageCompleted({
  workspaceRoot = '',
  statePath = '',
  stageId = '',
  baselineCommit = '',
  summary = '',
  conversationId = '',
  syncBlueprint = true,
  dataDir,
  now = Date.now()
}) {
  const resolvedPath = resolveRelayStatePath(conversationId, { workspaceRoot, statePath, dataDir, now });
  if (!resolvedPath || !existsSync(resolvedPath)) {
    throw new Error('未找到接力状态文件 .tiangong/relay-state.json');
  }

  let completedStage = null;
  const nextState = updateRelayState(resolvedPath, (cur) => {
    if (!cur) return null;
    const target = stageId
      ? cur.stages.find((s) => s.id === safeSignalIdentifier(stageId))
      : (cur.stages.find((s) => s.status === 'in_progress') || cur.stages.find((s) => s.status === 'pending'));
    if (!target) {
      throw new Error(stageId ? `未找到阶段 "${safeSignalIdentifier(stageId)}"` : '没有可标记完成的进行中或待办阶段');
    }
    target.status = 'completed';
    if (baselineCommit) target.baselineCommit = String(baselineCommit).trim();
    if (summary) target.summary = redactCredentialText(summary).trim();
    target.completedAt = now;
    completedStage = { ...target };
    cur.updatedAt = now;
    return cur;
  });

  // 直接通过 relay-cli complete-stage 收口阶段时，反向同步同工作区蓝图的对应 Phase land 状态，消除蓝图与接力双源漂移
  if (syncBlueprint !== false && completedStage && nextState?.workspaceRoot) {
    try {
      const bpPath = getRepoTiangongPath(nextState.workspaceRoot, 'blueprint');
      if (existsSync(bpPath)) {
        withPlanFileLock(bpPath, (write, rawBp) => {
          if (!rawBp) return;
          const parsedBp = cleanPlanRecord(JSON.parse(rawBp));
          if (!parsedBp || !Array.isArray(parsedBp.phases)) return;
          const phase = parsedBp.phases.find((p) => p && p.id === completedStage.id);
          if (!phase || !phase.stages || !phase.stages.land) return;
          if (phase.stages.land.status !== 'completed') {
            phase.stages.land.status = 'completed';
            if (baselineCommit) phase.stages.land.commitHash = String(baselineCommit).trim();
            if (summary) phase.stages.land.summary = completedStage.summary;
            phase.stages.land.updatedAt = now;
          }
          if (baselineCommit) phase.baselineCommit = String(baselineCommit).trim();
          if (summary) phase.summary = completedStage.summary;
          phase.status = 'completed';
          const nextPending = parsedBp.phases.find((p) => p && p.status === 'pending');
          if (nextPending && !parsedBp.phases.some((p) => p && p.status === 'in_progress')) {
            nextPending.status = 'in_progress';
          }
          if (parsedBp.phases.every((p) => p && (p.status === 'completed' || p.status === 'skipped'))) {
            parsedBp.status = 'completed';
          }
          parsedBp.updatedAt = now;
          write(parsedBp);
        }, nextState.workspaceRoot);
      }
    } catch {
      // 反向同步 Fail-Open，不阻断接力阶段记录
    }
  }

  return { statePath: resolvedPath, state: nextState, completedStage };
}

/**
 * 增量统计 transcript.jsonl 中的 CHECKPOINT（被动/主动压缩）次数（零整文件爆内存，带偏移缓存）
 */
export function countTranscriptCompactions(conversationId, { appDataDir, dataDir, now = Date.now() } = {}) {
  if (!isSafeConversationId(conversationId)) return 0;
  const transcriptPath = join(
    hostRoot(appDataDir),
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

  const cacheKey = `${conversationId}::relayCompactionCache`;
  const cached = getStateKey(cacheKey, { dataDir, now });
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs && Number.isFinite(Number(cached.count))) {
    return Number(cached.count);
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

    markStateKey(cacheKey, {
      offset: lastCommittedOffset,
      count,
      size,
      mtimeMs
    }, { dataDir, now });

    return count + tailCount;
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
  const membersPath = join(
    hostRoot(appDataDir),
    'brain',
    conversationId,
    '.system_generated',
    'swarm',
    'members.json'
  );
  if (!existsSync(membersPath)) {
    return { hasSwarm: false, totalWorkers: 0, activeWorkers: [] };
  }
  try {
    const raw = readFileSyncWithRetry(membersPath);
    if (raw === null) return { hasSwarm: true, totalWorkers: 0, activeWorkers: [] };
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    const membersObj = parsed?.members && typeof parsed.members === 'object' && !Array.isArray(parsed.members)
      ? parsed.members
      : {};
    let totalWorkers = 0;
    const activeWorkers = [];
    for (const [name, info] of Object.entries(membersObj)) {
      const cleanName = String(name || '').trim();
      if (!cleanName) continue;
      const role = String(info?.role || '').trim().toLowerCase();
      if (cleanName.toLowerCase() === 'coordinator' || role === 'coordinator') continue;
      if (isSwarmSystemRoleName(cleanName)) continue;
      totalWorkers += 1;
      if (!info?.killed) {
        activeWorkers.push(safeSignalIdentifier(cleanName));
      }
    }
    return { hasSwarm: true, totalWorkers, activeWorkers };
  } catch {
    return { hasSwarm: true, totalWorkers: 0, activeWorkers: [] };
  }
}

function getIncompleteStages(state) {
  return (state?.stages || []).filter((s) => s.status !== 'completed' && s.status !== 'skipped');
}

export function getTargetNextStage(state) {
  const incomplete = getIncompleteStages(state);
  if (incomplete.length === 0) return null;
  const inProgress = incomplete.find((s) => s.status === 'in_progress');
  return inProgress || incomplete[0];
}

function checkQuotaBlockedForRelay(settings, { quotaSamplesPath, dataDir, appDataDir, now }) {
  const qg = settings?.modules?.quotaGuard;
  if (!qg?.quota?.enabled) return { blocked: false, reason: '' };
  const quota = hostQuotaSamples({
    quotaSamplesPath,
    dataDir,
    appDataDir,
    forProtection: true,
    freshnessMinutes: qg.quota.freshnessMinutes,
    now
  }) || emptyHostQuota();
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
 * 客观评估当前会话是否已触达换棒红线（4 维联合判定，绝不误伤未登记接力的交互会话）
 */
export function evaluateRelayReadiness(conversationId, {
  settings,
  dataDir,
  appDataDir,
  quotaSamplesPath,
  workspaceRoot = '',
  workspacePaths = [],
  statePath = '',
  now = Date.now(),
  includeQuotaCheck = true
} = {}) {
  const resolvedSettings = settings || loadSettings({ dataDir });
  const qg = resolvedSettings?.modules?.quotaGuard;
  const sr = qg?.sessionRelay;
  if (!resolvedSettings?.enabled || !qg?.enabled || !sr?.enabled) {
    return { active: false, shouldRelay: false, blockedBy: 'disabled' };
  }

  const resolvedPath = resolveRelayStatePath(conversationId, { workspaceRoot, workspacePaths, statePath, dataDir, now });
  if (!resolvedPath) return { active: false, shouldRelay: false, blockedBy: 'not_bound' };

  const state = readRelayState(resolvedPath);
  if (!state || !state.enabled || state.hardStopped) {
    return { active: false, shouldRelay: false, blockedBy: state?.hardStopped ? 'hard_stopped' : 'inactive' };
  }

  // 严格只对当前执棒的主会话生效（有 activeConversationId 时须精确匹配；为空时仅允许已显式绑定该状态文件的会话认领，禁止通配误伤同仓无关会话）
  if (conversationId) {
    if (state.activeConversationId) {
      if (state.activeConversationId !== conversationId) {
        return { active: false, shouldRelay: false, blockedBy: 'not_active_conversation', statePath: resolvedPath, state };
      }
    } else {
      const binding = getRelayBinding(conversationId, { dataDir, now });
      if (!binding || binding.statePath !== resolvedPath) {
        return { active: false, shouldRelay: false, blockedBy: 'not_active_conversation', statePath: resolvedPath, state };
      }
    }
  }

  // CLI 调用未透传 ANTIGRAVITY_CONVERSATION_ID 时，回退使用状态中登记的 activeConversationId 采样真实水位与压缩次数
  const effectiveConvId = conversationId || state.activeConversationId || '';

  const incompleteStages = getIncompleteStages(state);
  const targetStage = getTargetNextStage(state);
  const completedStages = state.stages.filter((s) => s.status === 'completed');
  const lastCompletedStage = completedStages.length > 0 ? completedStages[completedStages.length - 1] : null;
  const remainingCount = incompleteStages.length;

  const latestGen = effectiveConvId ? hostLatestGeneration(effectiveConvId, { appDataDir }) : null;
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
    remainingCount,
    hopCount: state.hopCount,
    latestModel: detectCredentialLabel(latestGen?.modelName) ? '' : redactCredentialText(latestGen?.normalizedModel || latestGen?.modelName || '')
  };

  if (remainingCount === 0) {
    return {
      active: true,
      shouldRelay: false,
      blockedBy: 'no_remaining_stages',
      reasons: [],
      isFinalItem: false,
      statePath: resolvedPath,
      state,
      targetStage: null,
      lastCompletedStage,
      metrics
    };
  }

  if (state.hopCount >= sr.maxHops) {
    return {
      active: true,
      shouldRelay: false,
      blockedBy: 'max_hops_reached',
      reasons: [],
      isFinalItem: remainingCount === 1,
      statePath: resolvedPath,
      state,
      targetStage,
      lastCompletedStage,
      metrics
    };
  }

  if (includeQuotaCheck) {
    const quotaGate = checkQuotaBlockedForRelay(resolvedSettings, { quotaSamplesPath, dataDir, appDataDir, now });
    if (quotaGate.blocked) {
      return {
        active: true,
        shouldRelay: false,
        blockedBy: 'low_quota',
        quotaReason: quotaGate.reason,
        reasons: [],
        isFinalItem: remainingCount === 1,
        statePath: resolvedPath,
        state,
        targetStage,
        lastCompletedStage,
        metrics
      };
    }
  }

  const cp = qg.cacheProtection || {};
  const coldMinCtx = Number(cp.coldStartMinCtxTokens || 150000);
  const coldIdleMin = Number(cp.coldStartIdleMinutes || 60);

  const isFinalItem = remainingCount === 1;
  const ctxLimit = isFinalItem ? sr.finalItemMaxCtxTokens : sr.ctxThresholdTokens;
  const reasons = [];

  if (compactionCount >= sr.maxCompactions) {
    reasons.push(`已触发 ${compactionCount} 次上下文压缩（质量红线 ≥ ${sr.maxCompactions} 次）`);
  }
  if (ctxTokens >= ctxLimit) {
    const label = isFinalItem ? '末项质量保护上限' : '预防换棒水位';
    reasons.push(`当前上下文约 ${Math.round(ctxTokens / 1000)}K tokens（已达${label} ≥ ${Math.round(ctxLimit / 1000)}K）`);
  }
  if (!isFinalItem && sr.maxWorkers > 0 && workersInfo.totalWorkers >= sr.maxWorkers) {
    reasons.push(`当前会话累计业务 worker ${workersInfo.totalWorkers} 个（已达蜂群规模上限 ≥ ${sr.maxWorkers} 个）`);
  }
  if (idleMinutes > coldIdleMin && ctxTokens >= coldMinCtx) {
    reasons.push(`缓存已闲置 ${Math.round(idleMinutes)} 分钟且上下文约 ${Math.round(ctxTokens / 1000)}K（冷启动重读不如新会话省钱）`);
  }

  return {
    active: true,
    shouldRelay: reasons.length > 0,
    blockedBy: '',
    reasons,
    isFinalItem,
    ctxLimit,
    statePath: resolvedPath,
    state,
    targetStage,
    lastCompletedStage,
    metrics
  };
}

function parsePorcelainDirtyPaths(statusRaw) {
  const paths = [];
  for (const rawLine of String(statusRaw || '').split(/\r?\n/)) {
    const trimmed = rawLine.trimEnd();
    if (!trimmed) continue;
    let pathPart = trimmed.slice(3).trim();
    if (pathPart.includes(' -> ')) {
      pathPart = pathPart.split(' -> ').pop().trim();
    }
    pathPart = pathPart.replace(/^"(.*)"$/, '$1');
    const normalized = normalizeSlashPath(pathPart);
    if (normalized) paths.push(normalized);
  }
  return paths;
}

function inspectGitWorkspace(workspaceRoot) {
  const result = { isGitRepo: false, branch: '', headShort: '', dirtyFiles: [] };
  if (!workspaceRoot || !existsSync(workspaceRoot)) return result;
  let branch = '';
  let headShort = '';
  try {
    branch = execFileSync('git', ['-C', workspaceRoot, 'branch', '--show-current'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000
    }).trim();
    headShort = execFileSync('git', ['-C', workspaceRoot, 'rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000
    }).trim();
  } catch {
    return result;
  }

  try {
    // 不使用全局 -uall 避免大仓库未跟踪目录引发 ENOBUFS/卡顿；若出现折叠的 .tiangong/ 目录再做定向子探测
    const statusRaw = execFileSync('git', ['-c', 'core.quotePath=false', '-C', workspaceRoot, 'status', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024
    });
    const rawPaths = parsePorcelainDirtyPaths(statusRaw);
    const expandedPaths = [];
    let needsClaudeExpand = false;
    for (const rel of rawPaths) {
      if (rel === REPO_TIANGONG_DIRNAME || rel === `${REPO_TIANGONG_DIRNAME}/`) {
        needsClaudeExpand = true;
      } else {
        expandedPaths.push(rel);
      }
    }
    if (needsClaudeExpand) {
      const claudeRaw = execFileSync(
        'git',
        ['-c', 'core.quotePath=false', '-C', workspaceRoot, 'status', '--porcelain', '-uall', '--', REPO_TIANGONG_DIRNAME],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 5000,
          maxBuffer: 4 * 1024 * 1024
        }
      );
      expandedPaths.push(...parsePorcelainDirtyPaths(claudeRaw));
    }
    const dirtyFiles = expandedPaths.filter(
      (rel) => !IGNORED_DIRTY_PREFIXES.some((ign) => rel === ign || rel.startsWith(`${ign}/`))
    );
    return { isGitRepo: true, branch, headShort, dirtyFiles };
  } catch (err) {
    // 确认在 Git 仓库内但 status 失败（如 ENOBUFS / 超时）时 Fail-Closed，绝不误判为干净工作区
    const code = String(err?.code || 'status_error');
    return { isGitRepo: true, branch, headShort, dirtyFiles: [`<git-status-failed:${code}>`] };
  }
}

/**
 * 按固定模板组装确定性接力首条 Prompt（绝不依赖旧会话临时口述总结）
 */
export function buildRelayPrompt(state, {
  targetStage,
  branch = '',
  baselineCommit = '',
  cliPath = '',
  appDataDir
} = {}) {
  state = cleanPlanRecord(state);
  if (targetStage) targetStage = cleanPlanRecord(targetStage);
  requirePlanTarget(cliPath);
  requirePlanTarget(appDataDir);
  const ws = normalizeSlashPath(state.workspaceRoot);
  const hopNext = Number(state.hopCount || 0) + 1;
  const completedIds = state.stages.filter((s) => s.status === 'completed').map((s) => s.id);
  const remainingList = getIncompleteStages(state).map((s) => `${s.id}（${s.title}）`);
  const cliCmd = cliPath
    ? `node "${normalizeSlashPath(cliPath)}"`
    : 'node "<天工插件目录>/dist/relay-cli.mjs"';
  const agyRoot = normalizeSlashPath(hostRoot(appDataDir));
  const nativeSwarmSkillPath = `${agyRoot}/builtin/skills/native_swarm/SKILL.md`;
  const swarmPaneSkillPath = `${agyRoot}/builtin/skills/swarm_pane/SKILL.md`;
  const blueprintAbs = state.workspaceRoot ? getRepoTiangongPath(state.workspaceRoot, 'blueprint') : '';
  const hasBlueprintFile = Boolean(blueprintAbs && existsSync(blueprintAbs));

  const lines = [];
  const prefix = state.mode === 'swarm' ? '/swarm ' : '';
  lines.push(`${prefix}你是「${state.projectTitle}」的第 ${hopNext} 棒接力主协调者，负责从全新干净上下文接续推进剩余阶段。`);
  lines.push('');
  lines.push('【工作位置与最新基线】');
  lines.push(`- 仓库路径：${ws}`);
  if (branch) lines.push(`- 当前分支：${branch}`);
  if (baselineCommit) lines.push(`- 最新基线提交：${baselineCommit}`);
  lines.push(`- 已完成阶段：${completedIds.length > 0 ? completedIds.join('、') : '无'}`);
  lines.push(`- 本棒首要目标：${targetStage ? `${targetStage.id}（${targetStage.title}）` : '按交接板推进剩余阶段'}`);
  lines.push(`- 全部剩余阶段：${remainingList.join(' -> ')}`);
  lines.push('');
  const acceptanceCriteria = dedupeStrings(state?.acceptanceCriteria);
  if (acceptanceCriteria.length > 0) {
    lines.push('【原始硬性验收锚点（严禁漂移或遗漏）】');
    for (const criterion of acceptanceCriteria) {
      lines.push(`- [ ] ${criterion}`);
    }
    lines.push('');
  }
  lines.push('【开局必读（严格按顺序读完再动手，不可跳过）】');
  if (state.mode === 'swarm') {
    lines.push(`- Antigravity 原生蜂群协调者指南（HTTP CreateConversation 不会自动展开斜杠技能，首步必须 read_file）：${nativeSwarmSkillPath}`);
    lines.push(`- Antigravity Swarm UI 总览指南：${swarmPaneSkillPath}`);
  }
  if (state.charterFiles.length > 0) {
    for (const cf of state.charterFiles) {
      lines.push(`- 宪章/规范文件：${normalizeSlashPath(cf)}`);
    }
  }
  if (hasBlueprintFile && !state.charterFiles.some((f) => normalizeSlashPath(f).endsWith('.tiangong/swarm-blueprint.json'))) {
    lines.push('- 全链路施工蓝图：.tiangong/swarm-blueprint.json');
  }
  lines.push(`- 当前交接板：${normalizeSlashPath(state.boardFile)}`);
  lines.push(`- 接力状态文件：${RELAY_STATE_REL_PATH}`);
  lines.push('');
  lines.push('【执行与下一棒交接纪律】');
  if (state.mode === 'swarm') {
    lines.push('- 启动蜂群后按天工次级施工手册与全链路蓝图（Freeze -> Build -> Review -> Verify -> Land）拆片派工与验收；plan.json 按 1–6 个大阶段归组，勿写入 monitor/narrator。');
  }
  if (hasBlueprintFile) {
    const bpCliPath = cliPath
      ? normalizeSlashPath(join(dirname(resolve(cliPath)), 'blueprint-cli.mjs'))
      : '<天工插件目录>/dist/blueprint-cli.mjs';
    lines.push('- 每完成一个阶段并通过门禁提交基线后，先运行蓝图推进（自动同步交接板与接力状态）：');
    lines.push(`  node "${bpCliPath}" advance --workspace "${ws}" --phase "<已完成阶段ID>" --stage land --status completed --commit "<基线提交号>"`);
  } else {
    lines.push('- 每完成一个阶段并通过门禁提交基线后，先更新交接板，再运行：');
    lines.push(`  ${cliCmd} complete-stage --workspace "${ws}" --stage "<已完成阶段ID>"`);
  }
  lines.push('- 若收到天工换棒提醒（或上述命令提示应换棒），在当前阶段/任务卡提交干净且全部 worker 退役后，运行：');
  lines.push(`  ${cliCmd} handoff --workspace "${ws}"`);
  lines.push('- 全部阶段彻底完成后运行 `stop` 结束接力链；若触发低配额强收尾或项目硬停止，立即按 /handoff 安全停机，不要拉起新会话。');
  lines.push('- 读完上述必读文档后直接推进，无需复述，无需等待确认。');

  return redactCredentialText(lines.join('\n'));
}

async function callConversationApi(lsAddress, csrfToken, method, body, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(`http://${lsAddress}/product.v1.ConversationService/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrfToken
    },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // 保留原文便于排错
  }
  return { ok: res.ok, status: res.status, text, json };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 确定性拉起下一棒新会话并核验进入 RUN_STATE_RUNNING（单调防重锁 + 安全门全检）
 */
export async function executeRelayHandoff({
  workspaceRoot = '',
  statePath = '',
  conversationId = process.env.ANTIGRAVITY_CONVERSATION_ID || '',
  projectId = process.env.ANTIGRAVITY_PROJECT_ID || '',
  lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || '',
  csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || '',
  modelOverride = '',
  titleOverride = '',
  cliPath = '',
  allowDirty = false,
  forceQuota = false,
  forceSpawn = false,
  settings,
  dataDir,
  appDataDir,
  quotaSamplesPath,
  now = Date.now(),
  fetchImpl = globalThis.fetch,
  sleepImpl = sleep,
  gitInspector = inspectGitWorkspace
} = {}) {
  const resolvedSettings = settings || loadSettings({ dataDir });
  const sr = resolvedSettings.modules.quotaGuard.sessionRelay;
  const resolvedPath = resolveRelayStatePath(conversationId, { workspaceRoot, statePath, dataDir, now });
  if (!resolvedPath || !existsSync(resolvedPath)) {
    return { ok: false, code: 'STATE_NOT_FOUND', message: '未找到接力状态文件 .tiangong/relay-state.json，请先执行 init。' };
  }

  const state = readRelayState(resolvedPath);
  if (!state) {
    return { ok: false, code: 'STATE_CORRUPTED', message: '接力状态文件 .tiangong/relay-state.json 解析失败。' };
  }
  if (!state.enabled || state.hardStopped) {
    return {
      ok: false,
      code: 'RELAY_STOPPED',
      message: state.hardStopped ? `接力链已硬停止：${state.hardStopReason || '未说明原因'}` : '接力链已关闭。'
    };
  }

  // CLI 未透传 ANTIGRAVITY_CONVERSATION_ID 时，回退使用状态中登记的 activeConversationId 兜底幂等锁、在途 worker 检查与模型探测
  const effectiveConvId = conversationId || state.activeConversationId || '';

  // 1) 单调防重幂等锁：同一源会话只允许拉起 1 个后继会话
  if (!forceSpawn && effectiveConvId) {
    const existingHop = state.hops.find((h) => h.fromConversationId === effectiveConvId && h.toConversationId);
    if (existingHop) {
      return {
        ok: true,
        alreadySpawned: true,
        conversationId: existingHop.toConversationId,
        hopIndex: existingHop.hopIndex,
        stageId: existingHop.stageId,
        message: `当前会话已拉起过第 ${existingHop.hopIndex} 棒接力会话 ${existingHop.toConversationId}，幂等返回。`
      };
    }
  }

  // 2) 最大接力棒数上限防死循环
  if (state.hopCount >= sr.maxHops) {
    return {
      ok: false,
      code: 'MAX_HOPS_REACHED',
      message: `已达连续自动接力上限（${state.hopCount}/${sr.maxHops} 棒），为防异常循环已停止自动拉起，请改走人工 /handoff 复核。`
    };
  }

  // 3) 剩余阶段检查
  const targetStage = getTargetNextStage(state);
  if (!targetStage) {
    return {
      ok: false,
      code: 'NO_REMAINING_STAGES',
      message: '接力计划中全部阶段均已完成，无需拉起新会话。'
    };
  }

  // 4) 配额硬门禁
  if (!forceQuota) {
    const quotaGate = checkQuotaBlockedForRelay(resolvedSettings, { quotaSamplesPath, dataDir, appDataDir, now });
    if (quotaGate.blocked) {
      return {
        ok: false,
        code: 'LOW_QUOTA',
        fallback: 'handoff',
        message: `当前处于低配额保护区（${quotaGate.reason}），禁止拉起新会话，请直接执行 /handoff 安全停机。`
      };
    }
  }

  // 5) 在途业务 worker 检查（严禁旧会话仍有 worker 写文件时新会话同时启动）
  if (effectiveConvId) {
    const workersInfo = inspectSwarmBusinessWorkers(effectiveConvId, { appDataDir });
    if (workersInfo.activeWorkers.length > 0) {
      return {
        ok: false,
        code: 'ACTIVE_WORKERS',
        activeWorkers: workersInfo.activeWorkers,
        message: `仍有活跃业务 worker 未退役（${workersInfo.activeWorkers.join('、')}），请先收回回报并 kill 退役后再拉起下一棒。`
      };
    }
  }

  // 6) 工作树干净检查
  const gitInfo = gitInspector(state.workspaceRoot);
  if (!allowDirty && gitInfo.isGitRepo && gitInfo.dirtyFiles.length > 0) {
    return {
      ok: false,
      code: 'DIRTY_WORKTREE',
      dirtyFiles: gitInfo.dirtyFiles.slice(0, 15).map(redactCredentialText),
      message: `工作区存在未提交改动（${gitInfo.dirtyFiles.slice(0, 8).map(redactCredentialText).join('、')}${gitInfo.dirtyFiles.length > 8 ? ` 等 ${gitInfo.dirtyFiles.length} 个` : ''}），请先验收提交基线 commit 后再交棒（或显式传 --allow-dirty）。`
    };
  }

  // 7) 校验本地 ConversationService 环境变量
  if (!lsAddress || !csrfToken) {
    return {
      ok: false,
      code: 'MISSING_LS_ENV',
      fallback: 'handoff',
      message: '缺少 ANTIGRAVITY_LS_ADDRESS 或 ANTIGRAVITY_CSRF_TOKEN，无法调用本地 ConversationService（若在 Antigravity v2.39+ 终端沙箱内执行，请核查终端沙箱环境变量透传与本机环回网络隔离设置），请回落 /handoff 手动交接。'
    };
  }

  // 8) 推断目标模型与标题
  const latestGen = effectiveConvId ? hostLatestGeneration(effectiveConvId, { appDataDir }) : null;
  const targetModel = String(
    modelOverride ||
    state.model ||
    latestGen?.normalizedModel ||
    latestGen?.modelName ||
    resolvedSettings.modules.quotaGuard.modelRouting.roles.l1Core ||
    'gemini-4-neon-xhigh'
  ).trim();

  const hopIndex = state.hopCount + 1;
  const title = redactCredentialText(String(titleOverride || '').trim() || `[${state.projectTitle}] ${targetStage.id} ${targetStage.title} (棒${hopIndex})`);
  const baselineCommit = gitInfo.headShort || state.stages.filter((s) => s.status === 'completed').slice(-1)[0]?.baselineCommit || '';
  if ([effectiveConvId, projectId, targetModel, baselineCommit, cliPath, appDataDir].some(detectCredentialLabel)
      || (!modelOverride && !state.model && detectCredentialLabel(latestGen?.modelName))) {
    return { ok: false, code: 'UNSAFE_TARGET', message: '接力执行路径或标识含疑似凭据，已取消本次拉起。' };
  }
  const promptText = buildRelayPrompt(state, {
    targetStage,
    branch: gitInfo.branch,
    baselineCommit,
    cliPath,
    appDataDir
  });

  const createPayload = {
    title,
    model: targetModel,
    tags: state.tags,
    prompt: [{ text: promptText }]
  };
  if (projectId) createPayload.projectId = projectId;

  // 9) 调用 CreateConversation（网络瞬断自动重试 1 次）
  let createRes = null;
  let lastError = '';
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      createRes = await callConversationApi(lsAddress, csrfToken, 'CreateConversation', createPayload, fetchImpl);
      if (createRes.ok) break;
      const errorText = createRes.json ? JSON.stringify(redactCredentialsDeep(createRes.json).value) : redactCredentialText(createRes.text);
      lastError = `HTTP ${createRes.status}: ${errorText.slice(0, 200)}`;
    } catch (err) {
      lastError = redactCredentialText(err?.message || String(err));
    }
    if (attempt < 2) await sleepImpl(500);
  }

  const newConvId = createRes?.ok
    ? String(createRes.json?.conversation?.id || createRes.json?.id || '').trim()
    : '';
  if (!newConvId || detectCredentialLabel(newConvId)) {
    const sandboxHint = /ECONNREFUSED|EPERM|EACCES|ENETUNREACH|fetch failed|network|socket|timeout|aborted/i.test(lastError)
      ? '；若已开启 Antigravity v2.39+ 终端沙箱网络隔离，本机环回（localhost）连接可能被拦截，请检查沙箱网络放行设置或在非隔离终端执行'
      : '';
    return {
      ok: false,
      code: 'CREATE_FAILED',
      fallback: 'handoff',
      message: `CreateConversation 调用失败（${lastError || '未返回新会话 ID'}${sandboxHint}），请改走 /handoff 手动交接。`
    };
  }

  // 可选：归组到同一 conversationGroupId（若已配置）
  if (state.conversationGroupId) {
    try {
      await callConversationApi(lsAddress, csrfToken, 'UpdateConversation', {
        conversationId: newConvId,
        annotations: { conversationGroupId: state.conversationGroupId }
      }, fetchImpl);
    } catch {
      // 分组失败不影响主接力
    }
  }

  // 10) 回查 GetConversation 确认真正进入运行态（或已平稳执行完首轮）
  let confirmedRunState = String(createRes.json?.conversation?.state?.runState || '');
  const timeoutSec = Math.max(3, Math.min(60, Number(sr.confirmRunningTimeoutSec || 15)));
  const maxPolls = Math.max(1, Math.ceil(timeoutSec));
  if (confirmedRunState !== 'RUN_STATE_RUNNING') {
    for (let i = 0; i < maxPolls; i += 1) {
      await sleepImpl(1000);
      try {
        const getRes = await callConversationApi(lsAddress, csrfToken, 'GetConversation', {
          conversationId: newConvId
        }, fetchImpl);
        const rs = String(getRes.json?.state?.runState || getRes.json?.conversation?.state?.runState || '');
        if (rs) confirmedRunState = rs;
        if (rs === 'RUN_STATE_RUNNING' || rs === 'RUN_STATE_IDLE') break;
      } catch {
        // 继续轮询至超时
      }
    }
  }

  // 11) 原子写回状态锁 + 绑定新会话 + 审计事件
  updateRelayState(resolvedPath, (cur) => {
    if (!cur) return null;
    cur.activeConversationId = newConvId;
    cur.hopCount = Number(cur.hopCount || 0) + 1;
    cur.hops.push({
      hopIndex: cur.hopCount,
      fromConversationId: effectiveConvId || '',
      toConversationId: newConvId,
      stageId: targetStage.id,
      baselineCommit,
      model: targetModel,
      spawnedAt: now
    });
    const stg = cur.stages.find((s) => s.id === targetStage.id);
    if (stg) {
      stg.status = 'in_progress';
      stg.conversationId = newConvId;
    }
    cur.updatedAt = now;
    return cur;
  });

  bindRelayConversation(newConvId, state.workspaceRoot, {
    statePath: resolvedPath,
    dataDir,
    now
  });

  // 若工作区存在全链路蓝图文件，同步将下一棒会话绑定到该蓝图并更新 activeConversationId
  try {
    const bpPath = getRepoTiangongPath(state.workspaceRoot, 'blueprint');
    if (existsSync(bpPath)) {
      withPlanFileLock(bpPath, (write, rawBp) => {
        if (!rawBp) return;
        const parsedBp = cleanPlanRecord(JSON.parse(rawBp));
        if (parsedBp && typeof parsedBp === 'object') {
          parsedBp.activeConversationId = newConvId;
          parsedBp.updatedAt = now;
          write(parsedBp);
        }
      }, state.workspaceRoot);
      markStateKey(`${newConvId}::blueprintBinding`, {
        workspaceRoot: resolve(state.workspaceRoot),
        blueprintPath: bpPath
      }, { dataDir, now });
    }
  } catch {
    // 蓝图交棒绑定失败 Fail-Open，不影响主接力
  }

  appendEvent({
    ts: now,
    event: 'Relay',
    rule: 'relay_session_spawned',
    action: 'spawn',
    conversationId: conversationId || newConvId,
    target: `${targetStage.id} -> ${newConvId.slice(0, 8)} (${targetModel})`,
    reason: `第 ${hopIndex} 棒接力会话已拉起并确认状态 ${confirmedRunState || 'UNKNOWN'}`
  }, { dataDir });

  return {
    ok: true,
    alreadySpawned: false,
    conversationId: newConvId,
    runState: redactCredentialText(confirmedRunState || 'UNKNOWN'),
    title,
    model: targetModel,
    stageId: targetStage.id,
    stageTitle: targetStage.title,
    hopIndex,
    baselineCommit,
    statePath: resolvedPath
  };
}

/**
 * 停止或硬终止接力链（收官或命中项目硬停止时调用）
 */
export function stopRelayChain({
  workspaceRoot = '',
  statePath = '',
  conversationId = '',
  hardStop = false,
  reason = '',
  dataDir,
  now = Date.now()
}) {
  const resolvedPath = resolveRelayStatePath(conversationId, { workspaceRoot, statePath, dataDir, now });
  if (!resolvedPath || !existsSync(resolvedPath)) {
    if (conversationId) clearRelayBinding(conversationId, { dataDir, now });
    return { ok: true, statePath: resolvedPath, state: null };
  }
  const nextState = updateRelayState(resolvedPath, (cur) => {
    if (!cur) return null;
    cur.enabled = false;
    if (hardStop) {
      cur.hardStopped = true;
      cur.hardStopReason = String(reason || '').trim();
    }
    cur.updatedAt = now;
    return cur;
  });
  if (conversationId) clearRelayBinding(conversationId, { dataDir, now });
  return { ok: true, statePath: resolvedPath, state: nextState };
}
