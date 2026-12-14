/**
 * DSH 复审与硬约束接口（H06 复审看板 / H03 命令守卫与常驻规则）。
 *
 * 职责边界：
 * - 本文件只做编排：整组复审、规则补丁审批/放行/撤销/取消、命令守卫选项与近七天匹配预览，
 *   判定与落盘全部复用 `src/core` 的既有实现（evolution-engine、evolution-store、memory-review、
 *   memory-tier-change、rule-patch、rule-patch-files、command-guard）。
 * - 近七天误拦核实按 AG 侧 `command-guard-review.mjs` 的口径核对；该模块依赖 `antigravity-db.mjs`，
 *   被 DSH 构建门禁禁止打入宿主包，因此这里只回「不可用」与原因，不伪造统计。
 * - 不直接读写演进库，不自己拼 SQL，也不解析 Antigravity 数据库。
 * - 整组复审先整组预检（存在、状态、版本/原件哈希、合并目标、改判依据），任何一条不符就整组不写；
 *   预检通过后逐条提交，单条失败立刻停在失败项并回报已完成项，不把非原子执行说成原子。
 * - 批量复审只处理记忆提案与规则补丁，不触碰业务源码；普通源码仍走常规审查，本接口不提供豁免。
 *
 * 与 AG 面板的命名差异：AG 的 `evolution.reviewMemories` 是只读复审证据，这里同一个控制台操作
 * 带 `decision` 时走整组决定，不带 `decision` 时返回只读证据，两者共用一份 memory-review 实现。
 */

import { createHash } from 'node:crypto';

import { matchGuardPatterns } from '../../core/command-guard.mjs';
import { applyInboxProposalDecision } from '../../core/evolution-engine.mjs';
import { readEvolutionPolicy } from '../../core/evolution-policy.mjs';
import { getEvolutionDecision } from '../../core/evolution-reports.mjs';
import { listInboxProposals } from '../../core/evolution-store.mjs';
import { reviewMemories as reviewMemoriesEvidence } from '../../core/memory-review.mjs';
import { getGuardOptions as readGuardOptions } from '../../core/memory-tier-change.mjs';
import {
  applyPendingRulePatchNow, cancelPendingRulePatch, listRulePatches as listRulePatchesShared,
  undoRulePatch as undoRulePatchShared
} from '../../core/rule-patch.mjs';

/** 单次整组复审的条目上限：批量审批期间不允许无限扩大写窗口。 */
const MAX_BATCH_ITEMS = 50;
/** 剔除理由的长度上限，与提案理由字段保持一致。 */
const MAX_REASON_CHARS = 400;
/** 近七天匹配预览的窗口与扫描上界。 */
const PREVIEW_DAYS = 7;
const PREVIEW_MAX_SESSIONS = 40;
const PREVIEW_MAX_EVENTS = 5000;
const DAY_MS = 86_400_000;

/** 需要逐项审批的硬档：T3 命令守卫与 T4 常驻规则，必须带预览时算出的审批哈希。 */
const HARD_TARGET_KINDS = Object.freeze(['tier_change', 'rule_patch']);
/** 记忆类提案：合并只在这类提案之间成立，避免把规则补丁并进记忆条目。 */
const MEMORY_TARGET_KINDS = Object.freeze([
  'memory_private', 'memory_shared', 'memory_stack', 'memory_global', 'memory_update'
]);
const DECISIONS = Object.freeze(['approve', 'reject', 'merge', 'reconsider']);
/** DSH 命令工具名：与 evolution.mjs 的采集口径一致。 */
const COMMAND_TOOLS = new Set(['run_command', 'execute_command', 'bash', 'pwsh', 'shell', 'cmd', 'powershell']);

/** 规则补丁失败原因到控制台错误码的固定映射，未列出的按原因大写兜底。 */
const PATCH_FAILURE_CODES = Object.freeze({
  not_pending: 'NOT_PENDING',
  missing_patch: 'PATCH_NOT_FOUND',
  patch_changed: 'PATCH_CHANGED',
  plan_changed: 'PLAN_CHANGED',
  proposal_changed: 'PROPOSAL_CHANGED',
  preview_changed: 'PREVIEW_CHANGED',
  confirmation_required: 'CONFIRMATION_REQUIRED',
  file_changed: 'FILE_CHANGED',
  undo_conflict: 'UNDO_CONFLICT',
  recovery_required: 'RECOVERY_REQUIRED',
  patch_pending: 'PATCH_PENDING',
  exclusive_lock: 'EXCLUSIVE_LOCK',
  not_applied: 'NOT_APPLIED',
  warm: 'CACHE_WARM',
  running: 'CACHE_RUNNING',
  read_failed: 'CACHE_UNKNOWN',
  workspace_mismatch: 'WORKSPACE_MISMATCH',
  unsafe_project: 'UNSAFE_WORKSPACE',
  backup_changed: 'BACKUP_CHANGED',
  memory_changed: 'MEMORY_CHANGED',
  revision_changed: 'REVISION_CHANGED',
  path_changed: 'PATH_CHANGED',
  unmanaged_file: 'UNMANAGED_FILE',
  invalid_original: 'INVALID_ORIGINAL',
  patch_unavailable: 'PATCH_UNAVAILABLE'
});

const RECONSIDER_GAP = '定点改判需要创建 reconsider 回合，但 DSH 本批的 evolution-semantic.createSemanticRound ' +
  '只接受 semantic 回合（缺 review/global/reconsider 三类回合与 decisionId 传递）；原剔除记录保持只读。';

function textOf(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function positiveInt(value) {
  const n = Math.trunc(Number(value));
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function dataDirOf(runtime) {
  const dir = runtime && runtime.host && runtime.host.dataDir;
  return typeof dir === 'string' && dir.trim() ? dir.trim() : '';
}

function workspaceRootOf(runtime) {
  try {
    return typeof runtime?.workspaceRoot === 'function' ? textOf(runtime.workspaceRoot()) : '';
  } catch {
    return '';
  }
}

function settingsOf(runtime) {
  try {
    return typeof runtime?.settings === 'function' ? runtime.settings() : null;
  } catch {
    return null;
  }
}

function logOf(runtime, kind, payload = {}) {
  try {
    if (typeof runtime?.logger?.log === 'function') runtime.logger.log(kind, payload);
  } catch {
    // 日志失败不影响业务结果
  }
}

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * 提案版本：编号、去重键、创建时间与状态的摘要，状态也参与，因此已被处理过的提案必然版本不符。
 * 与 `console-ops.mjs` 里 `evolution.decide` 使用同一个算法，面板可以把 `evolution.inbox` 的版本直接交给整组复审。
 */
export function proposalVersion(proposal) {
  const source = [proposal?.id, proposal?.dedupeKey || '', proposal?.createdMs || 0, proposal?.status || ''].join('|');
  return sha256(source).slice(0, 16);
}

/** 提案原件哈希：草案与证据的摘要，用来发现「同一状态下草案被改写」的情况。 */
export function proposalStamp(proposal) {
  return sha256(JSON.stringify([proposal?.draftPayload ?? {}, proposal?.evidence ?? {}]));
}

/** 规则补丁失败原因对应的控制台错误码。 */
function patchCode(reason) {
  const key = textOf(reason);
  if (!key) return 'PATCH_UNAVAILABLE';
  return PATCH_FAILURE_CODES[key] || key.toUpperCase();
}

function patchFailure(proposalId, result, action) {
  const reason = textOf(result?.reason) || 'patch_unavailable';
  const status = textOf(result?.status);
  return {
    ok: false,
    action,
    proposalId,
    code: status === 'undo_conflict' ? 'UNDO_CONFLICT' : patchCode(reason),
    reason,
    error: textOf(result?.error) || reason,
    status,
    path: textOf(result?.path),
    outputPath: textOf(result?.outputPath),
    keptOriginal: status === 'undo_conflict' || reason === 'file_changed'
  };
}

function patchOptions(runtime, extra = {}) {
  return {
    dataDir: dataDirOf(runtime),
    // DSH 没有 Antigravity 应用数据目录与插件规则目录；只影响宿主手写建议与插件待办导出，
    // 受管的全局/项目补丁都不依赖它们。
    appDataDir: '',
    pluginRoot: '',
    settings: settingsOf(runtime),
    ...extra
  };
}

// =============================================================================
// 规则补丁：列表、一次放行、撤销、取消
// =============================================================================

/**
 * 列出已批准的规则补丁（含状态、差异与审批哈希）。
 * @param {object} runtime 宿主运行时
 * @param {{ proposalId?: number, memoryId?: number, beforeSeq?: number, limit?: number }} [filter]
 */
export function listRulePatches(runtime, filter = {}) {
  const dataDir = dataDirOf(runtime);
  if (!dataDir) return { ok: false, code: 'HOST_DATA_UNAVAILABLE', reason: '宿主数据目录不可用', items: [] };
  const options = patchOptions(runtime);
  const source = filter && typeof filter === 'object' && !Array.isArray(filter) ? filter : {};
  for (const key of ['proposalId', 'memoryId', 'beforeSeq', 'limit']) {
    if (source[key] === undefined) continue;
    const value = positiveInt(source[key]);
    if (!value) {
      return { ok: false, code: 'INVALID_ARGUMENT', reason: `规则筛选参数 ${key} 必须是正整数`, items: [] };
    }
    options[key] = value;
  }
  const items = listRulePatchesShared(options);
  return { ok: true, items: Array.isArray(items) ? items : [], count: Array.isArray(items) ? items.length : 0 };
}

/**
 * 立即执行一条排队中的规则补丁（T4 常驻规则）。
 * 必须带审批哈希：哈希与原批准记录不一致时直接拒绝，不读写任何文件。
 */
export function applyRulePatchNow(runtime, request = {}) {
  const dataDir = dataDirOf(runtime);
  if (!dataDir) return { ok: false, code: 'HOST_DATA_UNAVAILABLE', reason: '宿主数据目录不可用' };
  const source = request && typeof request === 'object' && !Array.isArray(request) ? request : {};
  const proposalId = positiveInt(source.id ?? source.proposalId);
  if (!proposalId) return { ok: false, code: 'INVALID_ARGUMENT', reason: '缺少有效的补丁编号 id' };
  const approvalHash = textOf(source.approvalHash);
  if (!approvalHash) {
    return {
      ok: false, code: 'APPROVAL_HASH_REQUIRED', proposalId,
      reason: 'T3/T4 补丁必须带逐项审批时算出的审批哈希（approvalHash）'
    };
  }
  const [current] = listRulePatchesShared({ ...patchOptions(runtime), proposalId });
  if (!current) return { ok: false, code: 'PATCH_NOT_FOUND', proposalId, reason: `未找到已批准的补丁 #${proposalId}` };
  if (current.ok !== true) {
    return { ok: false, code: 'PATCH_CHANGED', proposalId, reason: textOf(current.reason) || '审批记录已损坏，请核对原件' };
  }
  if (textOf(current.approvalHash) !== approvalHash) {
    return {
      ok: false, code: 'APPROVAL_HASH_MISMATCH', proposalId,
      reason: '审批哈希与已批准的补丁不一致，已拒绝执行并保留原件'
    };
  }
  const expectedStatus = textOf(source.expectedStatus);
  const result = applyPendingRulePatchNow(patchOptions(runtime, {
    proposalId,
    approvalHash,
    ...(expectedStatus ? { expectedStatus } : {}),
    // 项目文件补丁必须由调用方显式确认，默认不越过共享实现的二次确认。
    confirmProject: source.confirmProject === true,
    // 一次放行只用于本次调用，不写进下次自动重试的许可。
    immediate: true
  }));
  if (!result || result.ok !== true) return patchFailure(proposalId, result, 'apply');
  return {
    ok: true, action: 'apply', proposalId, status: textOf(result.status), target: textOf(result.target),
    path: textOf(result.path), outputPath: textOf(result.outputPath), queued: result.queued === true,
    revisionId: Number(result.revisionId) || 0
  };
}

/**
 * 撤销已落地的规则补丁（T4）。
 * 撤销前核对原件字节：原件被手改或有较新补丁时保留原件，返回 UNDO_CONFLICT 与冲突原因。
 */
export function undoRulePatch(runtime, request = {}) {
  const dataDir = dataDirOf(runtime);
  if (!dataDir) return { ok: false, code: 'HOST_DATA_UNAVAILABLE', reason: '宿主数据目录不可用' };
  const source = request && typeof request === 'object' && !Array.isArray(request) ? request : {};
  const proposalId = positiveInt(source.id ?? source.proposalId);
  if (!proposalId) return { ok: false, code: 'INVALID_ARGUMENT', reason: '缺少有效的补丁编号 id' };
  const approvalHash = textOf(source.approvalHash);
  const expectedStatus = textOf(source.expectedStatus);
  const result = undoRulePatchShared(patchOptions(runtime, {
    proposalId,
    ...(approvalHash ? { approvalHash } : {}),
    ...(expectedStatus ? { expectedStatus } : {}),
    confirmProject: source.confirmProject === true,
    immediate: true
  }));
  if (!result || result.ok !== true) return patchFailure(proposalId, result, 'undo');
  return {
    ok: true, action: 'undo', proposalId, status: textOf(result.status), target: textOf(result.target),
    path: textOf(result.path), outputPath: textOf(result.outputPath), revisionId: Number(result.revisionId) || 0
  };
}

/** 取消排队中的规则补丁：只改队列状态，不触碰规则文件。 */
export function cancelRulePatch(runtime, request = {}) {
  const dataDir = dataDirOf(runtime);
  if (!dataDir) return { ok: false, code: 'HOST_DATA_UNAVAILABLE', reason: '宿主数据目录不可用' };
  const source = request && typeof request === 'object' && !Array.isArray(request) ? request : {};
  const proposalId = positiveInt(source.id ?? source.proposalId);
  if (!proposalId) return { ok: false, code: 'INVALID_ARGUMENT', reason: '缺少有效的补丁编号 id' };
  const approvalHash = textOf(source.approvalHash);
  const expectedStatus = textOf(source.expectedStatus);
  const result = cancelPendingRulePatch(patchOptions(runtime, {
    proposalId,
    ...(approvalHash ? { approvalHash } : {}),
    ...(expectedStatus ? { expectedStatus } : {})
  }));
  if (!result || result.ok !== true) return patchFailure(proposalId, result, 'cancel');
  return { ok: true, action: 'cancel', proposalId, status: textOf(result.status), queued: result.queued === true };
}

// =============================================================================
// 命令守卫选项与近七天匹配预览（H03）
// =============================================================================

function previewUnavailable(reason, code = 'GUARD_PREVIEW_UNAVAILABLE') {
  return {
    supported: false, days: PREVIEW_DAYS, code, reason, sessions: 0, commands: 0, matched: 0,
    failed: 0, partial: false, patterns: []
  };
}

/** 从 DSH 工具调用里取命令行；不解析、不回显命令全文。 */
function commandOf(data) {
  let args = data && data.arguments !== undefined ? data.arguments : data?.args;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      return '';
    }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '';
  for (const key of ['command', 'CommandLine', 'commandLine', 'Command', 'cmd', 'script']) {
    const value = args[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return '';
}

/**
 * 近七天匹配预览：用本机 DSH 会话里实际执行过的命令核对候选守卫模式。
 * 只统计条数，不返回命令原文；没有会话查询服务时明确返回 supported:false，不估算、不补零。
 */
async function previewGuardMatches(runtime, patterns, options = {}) {
  const ctx = options.ctx || runtime?.evolution?.ctx || null;
  const service = ctx && typeof ctx.get === 'function' ? ctx.get('sessionQuery') : undefined;
  if (!service || typeof service.listSessions !== 'function' || typeof service.readSession !== 'function') {
    return previewUnavailable('宿主没有 sessionQuery，无法统计近七天命令匹配', 'SESSION_QUERY_UNAVAILABLE');
  }
  if (!Array.isArray(patterns) || patterns.length === 0) {
    return previewUnavailable('没有可预览的守卫模式（校准未通过或规则版本不符）', 'GUARD_PATTERNS_EMPTY');
  }
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const sinceMs = now - PREVIEW_DAYS * DAY_MS;
  let sessions;
  try {
    sessions = await service.listSessions();
  } catch {
    return previewUnavailable('列出会话失败，近七天匹配数不可知', 'SESSION_LIST_FAILED');
  }
  if (!Array.isArray(sessions)) return previewUnavailable('会话列表格式不符合约定', 'SESSION_LIST_INVALID');
  const recent = sessions
    .filter((session) => session && session.header)
    .map((session) => ({ header: session.header, createdAt: Number(session.header.createdAt) || 0 }))
    .filter((session) => !session.createdAt || session.createdAt >= sinceMs)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, PREVIEW_MAX_SESSIONS);
  const counts = new Map(patterns.map((pattern) => [pattern, 0]));
  let commands = 0;
  let matched = 0;
  let events = 0;
  let truncated = false;
  let failed = 0;
  for (const session of recent) {
    let record;
    try {
      record = await service.readSession(session.header.id);
    } catch {
      // 读取失败不能当作「这个会话没有匹配」静默跳过：计数不完整必须写出来。
      failed += 1;
      continue;
    }
    const list = Array.isArray(record?.events) ? record.events : [];
    for (const event of list) {
      if (events >= PREVIEW_MAX_EVENTS) {
        truncated = true;
        break;
      }
      events += 1;
      if (!event || event.type !== 'tool/call') continue;
      if (event.time !== undefined && Number(event.time) < sinceMs) continue;
      const name = String(event.data?.name || '').toLowerCase();
      if (!COMMAND_TOOLS.has(name)) continue;
      const command = commandOf(event.data);
      if (!command) continue;
      commands += 1;
      const hit = matchGuardPatterns(patterns, command);
      if (!hit.length) continue;
      matched += 1;
      for (const pattern of hit) counts.set(pattern, (counts.get(pattern) || 0) + 1);
    }
    if (truncated) break;
  }
  if (failed > 0 && failed === recent.length) {
    // 一个都没读到：匹配数不可知，不能给出一份全 0 的 supported:true。
    return {
      supported: false,
      days: PREVIEW_DAYS,
      sinceMs,
      code: 'SESSION_READ_FAILED',
      reason: `读取 ${failed} 个会话失败，近七天匹配数不可知`,
      sessions: recent.length,
      failed,
      partial: true,
      commands: 0,
      matched: 0,
      truncated,
      patterns: []
    };
  }
  return {
    supported: true,
    days: PREVIEW_DAYS,
    sinceMs,
    code: '',
    reason: failed > 0 ? `${failed} 个会话读取失败，匹配计数不完整` : '',
    sessions: recent.length,
    failed,
    partial: failed > 0,
    commands,
    matched,
    truncated,
    patterns: patterns.map((pattern) => ({ pattern, count: counts.get(pattern) || 0 }))
  };
}

/**
 * 近七天误拦核实（AG 由 `src/core/command-guard-review.mjs` 提供）。
 *
 * DSH 宿主包不能静态引入该模块：它依赖 `src/core/antigravity-db.mjs` 读取 Antigravity 转录，
 * 而 `scripts/build-dsh.mjs` 明确拒绝产物出现 `antigravity-db.mjs` / `CDP_PORT` 等 AG 专用运行时引用。
 * 这里按「取不到就返回 supported:false」处理，不估算、不补零，也不引用命令原文。
 */
function reviewGuardResults() {
  return {
    supported: false,
    code: 'GUARD_REVIEW_HOST_UNAVAILABLE',
    reason: 'DSH 宿主包不包含 Antigravity 转录模块，近七天误拦核实不可用；匹配预览见 preview',
    checked: 0,
    inserted: 0
  };
}

/**
 * 当前可用的命令守卫选项与近七天匹配预览。
 * 选项本身来自共享的 memory-tier-change（校准与已有守卫），预览来自 DSH 会话事实，
 * 误拦核实来自 command-guard-review；任一来源缺失都在对应字段写 supported:false 与原因。
 */
export async function getGuardOptions(runtime, filter = {}) {
  const source = filter && typeof filter === 'object' && !Array.isArray(filter) ? filter : {};
  const base = {
    supported: false, code: 'GUARD_OPTIONS_UNAVAILABLE', reason: '', memoryId: 0, guard: null,
    options: [], calibration: null, preview: previewUnavailable('守卫选项不可用，未统计匹配', 'GUARD_OPTIONS_UNAVAILABLE'),
    review: { supported: false, code: 'GUARD_REVIEW_UNAVAILABLE', reason: '守卫选项不可用，未回核误拦', checked: 0, inserted: 0 }
  };
  const dataDir = dataDirOf(runtime);
  if (!dataDir) return { ...base, code: 'HOST_DATA_UNAVAILABLE', reason: '宿主数据目录不可用' };
  const memoryId = positiveInt(source.memoryId);
  if (!memoryId) {
    return {
      ...base, code: 'INVALID_ARGUMENT',
      reason: '缺少有效记忆编号 memoryId；命令守卫按记忆逐条给出选项与校准'
    };
  }
  const patterns = Array.isArray(source.patterns)
    ? source.patterns.filter((item) => typeof item === 'string' && item.trim())
    : undefined;
  const read = readGuardOptions({ dataDir, memoryId, ...(patterns ? { patterns } : {}) });
  if (!read || read.ok !== true) {
    return {
      ...base,
      memoryId,
      code: patchCode(read?.reason || 'guard_options_unavailable'),
      reason: textOf(read?.error) || '记忆、提案或守卫已变化，请核对最新内容'
    };
  }
  const options = Array.isArray(read.patterns) ? read.patterns.slice() : [];
  return {
    ok: true,
    supported: true,
    code: '',
    reason: '',
    memoryId,
    guard: read.guard ?? null,
    options,
    calibration: read.calibration ?? null,
    preview: await previewGuardMatches(runtime, options, { ctx: source.ctx, now: source.now }),
    review: reviewGuardResults()
  };
}

// =============================================================================
// 整组复审（H06）
// =============================================================================

function batchFailure(code, reason, extra = {}) {
  return { ok: false, code, reason, ...extra };
}

/** 归一化整组复审请求：id 可以写成数字，也可以写成 `{ id, version, hash, approvalHash }`。 */
function normaliseBatchRequest(request) {
  const source = request && typeof request === 'object' && !Array.isArray(request) ? request : {};
  const decision = textOf(source.decision).toLowerCase();
  if (!DECISIONS.includes(decision)) {
    return batchFailure('INVALID_ARGUMENT', 'decision 只能是 approve、reject、merge 或 reconsider');
  }
  const raw = Array.isArray(source.ids) ? source.ids
    : Array.isArray(source.items) ? source.items
      : source.id !== undefined ? [source] : [];
  if (!raw.length) return batchFailure('INVALID_ARGUMENT', '缺少待复审的提案编号 ids');
  if (raw.length > MAX_BATCH_ITEMS) {
    return batchFailure('INVALID_ARGUMENT', `单次整组复审最多 ${MAX_BATCH_ITEMS} 条提案`);
  }
  const versions = source.versions && typeof source.versions === 'object' && !Array.isArray(source.versions)
    ? source.versions : {};
  const singleVersion = textOf(source.version ?? source.expectedVersion);
  const singleHash = textOf(source.hash ?? source.expectedHash);
  const singleApprovalHash = textOf(source.approvalHash);
  const items = [];
  const seen = new Set();
  for (const entry of raw) {
    const object = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : { id: entry };
    const id = positiveInt(object.id ?? entry);
    if (!id) return batchFailure('INVALID_ARGUMENT', '提案编号必须是正整数');
    if (seen.has(id)) return batchFailure('DUPLICATE_ID', `提案 #${id} 在本次复审里重复出现`);
    seen.add(id);
    items.push({
      id,
      version: textOf(object.version ?? object.expectedVersion)
        || textOf(versions[id]) || textOf(versions[String(id)])
        || (raw.length === 1 ? singleVersion : ''),
      hash: textOf(object.hash ?? object.expectedHash) || (raw.length === 1 ? singleHash : ''),
      approvalHash: textOf(object.approvalHash) || (raw.length === 1 ? singleApprovalHash : ''),
      confirmProject: object.confirmProject === true || source.confirmProject === true,
      decisionId: positiveInt(object.decisionId),
      reason: textOf(object.reason || source.reason)
    });
  }
  const reason = textOf(source.reason);
  if (reason.length > MAX_REASON_CHARS) {
    return batchFailure('INVALID_ARGUMENT', `剔除理由最多 ${MAX_REASON_CHARS} 个字符`);
  }
  if ((decision === 'reject' || decision === 'merge') && !reason) {
    return batchFailure('INVALID_ARGUMENT', '驳回与合并必须写明理由，便于按原提案核对');
  }
  const mergeInto = positiveInt(source.mergeInto);
  if (decision === 'merge') {
    if (!mergeInto) return batchFailure('INVALID_ARGUMENT', '合并必须指定并入的目标提案编号 mergeInto');
    if (seen.has(mergeInto)) return batchFailure('INVALID_ARGUMENT', '合并目标不能是本次被并入的提案之一');
  }
  return {
    ok: true,
    decision,
    reason,
    mergeInto,
    immediate: source.immediate === true,
    workspaceRoot: textOf(source.workspaceRoot),
    items
  };
}

function sameScope(proposal, target) {
  if (!proposal || !target) return false;
  if (textOf(proposal.workspaceHash) !== textOf(target.workspaceHash)) return false;
  const memoryKind = MEMORY_TARGET_KINDS.includes(proposal.targetKind);
  const targetMemoryKind = MEMORY_TARGET_KINDS.includes(target.targetKind);
  return memoryKind === targetMemoryKind;
}

/**
 * 整组预检：任何一条不符就把整组判为 stale 并返回逐条原因，此时不写库、不动状态。
 * @returns {{ ok: true, items: Array<object> } | { ok: false, code: 'stale', items: Array<object> }}
 */
function preflight(dataDir, spec) {
  const items = [];
  const proposals = new Map();
  let failed = 0;
  for (const item of spec.items) {
    const [proposal] = listInboxProposals({ dataDir, proposalId: item.id });
    proposals.set(item.id, proposal || null);
    const entry = {
      id: item.id,
      version: proposal ? proposalVersion(proposal) : '',
      hash: proposal ? proposalStamp(proposal) : '',
      targetKind: proposal ? proposal.targetKind : '',
      status: proposal ? proposal.status : '',
      approvalHash: item.approvalHash,
      ok: true,
      reason: ''
    };
    const reject = (reason) => {
      entry.ok = false;
      entry.reason = reason;
      failed += 1;
    };
    if (!proposal) reject('missing');
    else if (!item.version && !item.hash) reject('version_required');
    else if (item.version && entry.version !== item.version) reject('version_mismatch');
    else if (item.hash && entry.hash !== item.hash) reject('hash_mismatch');
    else if (entry.status !== 'pending') reject('not_pending');
    else if (spec.decision === 'approve' && HARD_TARGET_KINDS.includes(entry.targetKind) && !item.approvalHash) {
      reject('approval_hash_required');
    }
    items.push(entry);
  }

  if (spec.decision === 'merge') {
    const [target] = listInboxProposals({ dataDir, proposalId: spec.mergeInto });
    for (const entry of items) {
      if (!entry.ok) continue;
      if (!target) {
        entry.ok = false;
        entry.reason = 'merge_target_missing';
        failed += 1;
      } else if (target.status === 'rejected') {
        entry.ok = false;
        entry.reason = 'merge_target_rejected';
        failed += 1;
      } else if (!sameScope(proposals.get(entry.id), target)) {
        entry.ok = false;
        entry.reason = 'merge_scope_mismatch';
        failed += 1;
      }
    }
  }

  if (spec.decision === 'reconsider') {
    for (const entry of items) {
      if (!entry.ok) continue;
      const item = spec.items.find((candidate) => candidate.id === entry.id);
      entry.decisionId = item ? item.decisionId : 0;
      if (!entry.decisionId) {
        entry.ok = false;
        entry.reason = 'decision_required';
        failed += 1;
        continue;
      }
      const found = getEvolutionDecision({ dataDir, decisionId: entry.decisionId });
      if (!found || found.ok !== true) {
        entry.ok = false;
        entry.reason = 'decision_missing';
        failed += 1;
        continue;
      }
      const decision = found.decision || {};
      const proposalIds = Array.isArray(decision.proposalIds) ? decision.proposalIds : [];
      if (!proposalIds.includes(entry.id)) {
        entry.ok = false;
        entry.reason = 'decision_mismatch';
        failed += 1;
      } else if (decision.canReconsider !== true) {
        entry.ok = false;
        entry.reason = 'reconsider_unavailable';
        entry.detail = textOf(decision.reconsiderReason);
        failed += 1;
      } else {
        entry.verdict = textOf(decision.verdict);
      }
    }
  }

  if (failed) {
    return batchFailure('stale', '有提案已变化或合并目标不可用，整组未写入', {
      verified: items.length - failed,
      total: items.length,
      items
    });
  }
  return { ok: true, items };
}

/** 逐条提交整组决定；失败即停，剩余条目显式标记为未执行。 */
function applyBatch(runtime, dataDir, spec, verified) {
  if (spec.decision === 'reconsider') {
    return batchFailure('reconsider_unavailable', RECONSIDER_GAP, {
      items: verified.map((entry) => ({
        ...entry, ok: false, reason: 'reconsider_unavailable',
        decisionId: entry.decisionId || 0, verdict: entry.verdict || ''
      })),
      total: verified.length,
      applied: 0
    });
  }
  const workspaceRoot = spec.workspaceRoot || workspaceRootOf(runtime);
  const settings = settingsOf(runtime);
  const results = [];
  for (let index = 0; index < verified.length; index += 1) {
    const entry = verified[index];
    const decision = spec.decision === 'approve' ? 'approved' : 'rejected';
    const outcome = applyInboxProposalDecision({
      dataDir,
      appDataDir: '',
      pluginRoot: '',
      proposalId: entry.id,
      decision,
      // 只有审批需要审批哈希；驳回路径不据此做任何判断。
      ...(decision === 'approved' && entry.approvalHash ? { approvalHash: entry.approvalHash } : {}),
      confirmProject: entry.confirmProject === true,
      immediate: spec.immediate === true,
      workspaceRoot,
      settings,
      now: Date.now(),
      skipIfLocked: true
    });
    if (!outcome || outcome.ok !== true) {
      const reason = textOf(outcome?.reason) || 'decide_failed';
      results.push({
        id: entry.id, ok: false, reason,
        code: reason === 'exclusive_lock' ? 'EXCLUSIVE_LOCK' : 'APPLY_FAILED',
        error: textOf(outcome?.error) || reason, version: entry.version
      });
      for (const rest of verified.slice(index + 1)) {
        results.push({
          id: rest.id, ok: false, reason: 'batch_aborted',
          code: 'BATCH_ABORTED', error: '前一条未完成，本次整组复审已停止', version: rest.version
        });
      }
      return batchFailure(reason === 'exclusive_lock' ? 'exclusive_lock' : 'apply_failed',
        reason === 'exclusive_lock' ? '演进库正被独占，本次整组复审未完成' : '整组复审在提交阶段中止，已完成的条目保留',
        { failedAt: entry.id, items: results, total: verified.length, applied: results.filter((item) => item.ok).length });
    }
    const [after] = listInboxProposals({ dataDir, proposalId: entry.id });
    results.push({
      id: entry.id,
      ok: true,
      decision: spec.decision,
      targetKind: textOf(outcome.targetKind) || entry.targetKind,
      status: after ? after.status : decision,
      memoryId: Number(outcome.memoryId) || 0,
      version: after ? proposalVersion(after) : '',
      ...(spec.decision === 'merge' ? { mergedInto: spec.mergeInto } : {})
    });
  }
  return {
    ok: true,
    decision: spec.decision,
    reason: spec.reason,
    mergeInto: spec.mergeInto || 0,
    items: results,
    total: results.length,
    applied: results.length
  };
}

/**
 * 整组复审：对一批提案同时审批、驳回、合并或发起定点改判。
 *
 * 请求形如 `{ ids: [{ id, version, approvalHash? }], decision, reason, mergeInto? }`，
 * `ids` 也可以直接写编号并配合 `versions: { [id]: version }`。
 * 任何一条提案已变化、已处理，或合并目标跨范围/已删除时，整组不写并返回 `{ ok:false, code:'stale', items }`。
 * 硬档（T3 命令守卫 / T4 常驻规则）的审批必须带逐项审批哈希，否则整组预检即拒绝。
 */
export function reviewMemoriesBatch(runtime, request = {}) {
  const spec = normaliseBatchRequest(request);
  if (!spec.ok) return spec;
  const dataDir = dataDirOf(runtime);
  if (!dataDir) return batchFailure('HOST_DATA_UNAVAILABLE', '宿主数据目录不可用', { items: [] });
  const verified = preflight(dataDir, spec);
  if (!verified.ok) return verified;
  const outcome = applyBatch(runtime, dataDir, spec, verified.items);
  logOf(runtime, 'evolution/review-batch', {
    decision: spec.decision,
    ids: spec.items.map((item) => item.id),
    mergeInto: spec.mergeInto,
    reason: spec.reason,
    applied: outcome.applied === undefined ? 0 : outcome.applied,
    failed: outcome.ok === true ? 0 : verified.items.length - (outcome.applied || 0)
  });
  return outcome;
}

/**
 * 只读复审证据：复用 memory-review 的可见主题与候选（不写库、不改档）。
 * 与 AG 的 `evolution.reviewMemories` 同名只读语义，供面板在看板上展示「采纳、拆分、跨范围」的核对依据。
 */
export function listReviewEvidence(runtime, filter = {}) {
  const dataDir = dataDirOf(runtime);
  if (!dataDir) return { ok: false, supported: false, reason: '宿主数据目录不可用', topics: [], candidates: [] };
  const source = filter && typeof filter === 'object' && !Array.isArray(filter) ? filter : {};
  try {
    const evidence = reviewMemoriesEvidence({
      dataDir,
      workspaceHash: textOf(source.workspaceHash),
      policy: readEvolutionPolicy({ dataDir })
    });
    if (!evidence || evidence.ok !== true) {
      return {
        ok: false, supported: false, code: patchCode(evidence?.reason || 'review_unavailable'),
        reason: textOf(evidence?.error) || '记忆复审证据暂不可核对', topics: [], candidates: []
      };
    }
    return { ok: true, supported: true, reason: '', ...evidence };
  } catch {
    return { ok: false, supported: false, code: 'REVIEW_UNAVAILABLE', reason: '记忆复审证据暂不可核对', topics: [], candidates: [] };
  }
}

/**
 * 定点改判（H06）：核对报告里的剔除项是否还能改判，再把结果如实写成「暂不可用」。
 * 创建 reconsider 回合所需的模型回合能力本批未实现，这里不伪造启动结果，也不改原剔除记录。
 */
export function reconsiderDecision(runtime, request = {}) {
  const dataDir = dataDirOf(runtime);
  const source = request && typeof request === 'object' && !Array.isArray(request) ? request : {};
  const decisionId = positiveInt(source.decisionId ?? source.id);
  if (!dataDir) return batchFailure('HOST_DATA_UNAVAILABLE', '宿主数据目录不可用');
  if (!decisionId) return batchFailure('INVALID_ARGUMENT', '缺少有效的剔除项编号 decisionId');
  const found = getEvolutionDecision({ dataDir, decisionId });
  if (!found || found.ok !== true) {
    return batchFailure('DECISION_NOT_FOUND', textOf(found?.error) || `未找到剔除项 #${decisionId}`);
  }
  const decision = found.decision || {};
  const brief = {
    decisionId,
    runId: Number(decision.runId) || 0,
    verdict: textOf(decision.verdict),
    proposalIds: Array.isArray(decision.proposalIds) ? decision.proposalIds : [],
    canReconsider: decision.canReconsider === true,
    reconsiderRunId: Number(decision.reconsiderRunId) || 0
  };
  if (decision.canReconsider !== true) {
    return batchFailure('RECONSIDER_UNAVAILABLE', textOf(decision.reconsiderReason) || '该剔除项当前不能改判', { decision: brief });
  }
  logOf(runtime, 'evolution/reconsider', { decisionId, supported: false });
  return batchFailure('ROUND_KIND_UNSUPPORTED', RECONSIDER_GAP, {
    supported: false, decision: brief, recovery: '请在 AG 侧发起定点改判，或等 DSH 补齐 reconsider 回合创建'
  });
}
