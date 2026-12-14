/**
 * 天工（TianGong）记忆送达索引与状态核心（宿主无关部分）
 *
 * 从 memory-delivery.mjs 拆出，供 DeepSeek Harness 宿主直接复用，不引入 Antigravity 数据库依赖：
 * - 送达索引读取（memory-index.json）与进程内缓存
 * - 送达范围与会话身份解析
 * - 会话内送达状态读写与送达记账
 * - 可送达条目与常驻去重
 * - 子代理简报队列、开局补注
 *
 * 情境提醒、PreToolUse 派工补注与命令守卫仍在 memory-delivery.mjs（AG 侧），
 * 其中需要索引与状态的部分从本文件 import。
 * 约束：只依赖 node 内置模块与宿主无关的 src/core 模块；不引用 antigravity-db、
 * prefix-fingerprint、resident-rules；全链路 Fail-Open。
 */

import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join, posix as posixPath, relative, resolve } from 'node:path';
import { assertManagedFile, readImportEnabledForDelivery } from '../../core/tiangong-home.mjs';
import { readExternalDeliveryIds } from '../../core/external-delivery-state.mjs';
import { readFileSyncWithRetry } from '../../core/atomic-fs.mjs';
import {
  DELIVERY_HOST_ID,
  EVOLUTION_SCHEMA_VERSION,
  GLOBAL_MEMORY_INDEX_KEY,
  MAX_MEMORY_INDEX_BYTES,
  MAX_MEMORY_INDEX_ENTRIES,
  MEMORY_TYPES
} from '../../core/evolution-contract.mjs';
import { appendPendingSignal, resolvePluginDataDir, safeSignalIdentifier } from '../../core/friction-log.mjs';
import {
  hostAllows,
  renderSessionStartIndex,
  renderSubSessionIndex,
  selectSubSessionEntries,
  subagentCanRunCommands
} from '../../core/memory-delivery-format.mjs';
import { getEffectivePolicyMeta } from '../../core/project-policy.mjs';
import { emptyResidentCorpus, findResidentMemoryIds } from '../../core/resident-memory-ids.mjs';
import { getStateKey, updateStateKey } from '../../core/state.mjs';
import { normalizeWorkspaceRoot, resolveGitMainWorktreeRoot, workspaceHash } from '../../core/workspace-key.mjs';

const MAX_INDEX_CACHE_ENTRIES = 256;
const MAX_STATE_IDS = 400;
export const MAX_PENDING_REMINDERS = 8;
const MAX_SUBAGENT_BRIEFS = 16;
const SUBAGENT_BRIEF_TTL_MS = 30 * 60 * 1000;
const NEW_SESSION_MAX_INITIAL_STEPS = 3;
const VALID_TYPES = new Set(MEMORY_TYPES);

// 进程内 memory-index.json 读缓存（键为规范路径，值为 { stamp, value }）
const memoryIndexCache = new Map();

// =============================================================================
// 送达索引读取（插件数据目录 projects/<工作区哈希或 _global>/memory-index.json）
// =============================================================================

function sanitizeWorkspaceSegment(wsHash) {
  const raw = String(wsHash ?? '').trim();
  if (!raw || raw === '.' || raw === '..' || raw.includes('..') || /[\\/:*?"<>|\x00]/.test(raw)) {
    const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
    return cleaned || 'default';
  }
  return raw;
}

function normalizeStringList(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const item of rawList) {
    const clean = String(item ?? '').trim();
    if (clean) out.push(clean);
  }
  return out;
}

function parseEntryId(rawId) {
  if (rawId === null || rawId === undefined) return '';
  if (typeof rawId === 'number') return Number.isFinite(rawId) && rawId > 0 ? Math.trunc(rawId) : '';
  const text = String(rawId).trim();
  if (!text) return '';
  const num = Number(text);
  return Number.isInteger(num) && num > 0 && String(num) === text ? num : text;
}

function setMemoryIndexCacheEntry(filePath, entry) {
  if (!memoryIndexCache.has(filePath) && memoryIndexCache.size >= MAX_INDEX_CACHE_ENTRIES) {
    const oldestKey = memoryIndexCache.keys().next().value;
    if (oldestKey !== undefined) memoryIndexCache.delete(oldestKey);
  }
  memoryIndexCache.set(filePath, entry);
}

function normalizeHookEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = parseEntryId(raw.id);
  if (!id || (typeof id === 'string' && safeSignalIdentifier(id) !== id)) return null;
  const pathGlobs = normalizeStringList(raw.pathGlobs);
  const errorHashes = normalizeStringList(raw.errorHashes).map((h) => h.toLowerCase());
  const errorCategories = normalizeStringList(raw.errorCategories).map((c) => c.toLowerCase());
  const commands = normalizeStringList(raw.commands);
  const behaviors = normalizeStringList(raw.behaviors).map((b) => b.toLowerCase());
  const keywords = normalizeStringList(raw.keywords);
  const hasTriggers = [pathGlobs, errorHashes, errorCategories, commands, behaviors, keywords].some((a) => a.length > 0);
  const memoryType = VALID_TYPES.has(String(raw.memoryType || '')) ? String(raw.memoryType) : 'lesson';
  return {
    id,
    scope: String(raw.scope || ''),
    stackTag: String(raw.stackTag || ''),
    memoryType,
    category: String(raw.category || ''),
    // 旧版索引没有档位字段：带触发器的按情境提醒档处理，保持升级前的召回能力
    tier: typeof raw.tier === 'string' && raw.tier ? raw.tier : (hasTriggers ? 'T2' : 'T1'),
    ...(raw.tier === 'T3' && raw.guard && { guard: raw.guard }),
    pinned: Boolean(raw.pinned),
    title: String(raw.title || ''),
    description: String(raw.description || ''),
    guidance: String(raw.guidance || ''),
    bodyFull: String(raw.bodyFull || ''),
    howToApply: String(raw.howToApply || ''),
    hosts: normalizeStringList(raw.hosts),
    filePath: String(raw.filePath || ''),
    sourceRef: String(raw.sourceRef || ''),
    sourceType: String(raw.sourceType || 'native'),
    pathGlobs,
    errorHashes,
    errorCategories,
    commands,
    behaviors,
    keywords,
    health: raw.health === 'outdated' ? 'outdated' : '',
    rankScore: Number.isFinite(raw.rankScore) ? raw.rankScore : 0,
    lastUsedMs: Number.isFinite(raw.lastUsedMs) ? raw.lastUsedMs : undefined,
    lastHitMs: Number.isFinite(Number(raw.lastHitMs)) ? Number(raw.lastHitMs) : 0,
    updatedMs: Number.isFinite(Number(raw.updatedMs)) ? Number(raw.updatedMs) : 0
  };
}

function cloneMemoryIndex(index) {
  if (!index || typeof index !== 'object') return null;
  return {
    schemaVersion: Number(index.schemaVersion || EVOLUTION_SCHEMA_VERSION),
    generatedMs: Number(index.generatedMs || 0),
    workspaceHash: String(index.workspaceHash || ''),
    entries: Array.isArray(index.entries)
      ? index.entries.map((e) => ({
          ...e,
          ...(e.guard && { guard: structuredClone(e.guard) }),
          hosts: [...e.hosts],
          pathGlobs: [...e.pathGlobs],
          errorHashes: [...e.errorHashes],
          errorCategories: [...e.errorCategories],
          commands: [...e.commands],
          behaviors: [...e.behaviors],
          keywords: [...e.keywords]
        }))
      : []
  };
}

/**
 * 送达索引文件路径：${PLUGIN_DATA}/projects/<工作区哈希或 _global>/memory-index.json
 */
export function getMemoryIndexPathForHook(wsHash, opts = {}) {
  const baseDir = resolvePluginDataDir(opts);
  return join(baseDir, 'projects', sanitizeWorkspaceSegment(wsHash), 'memory-index.json');
}

/**
 * 清空 Hook 侧送达索引进程内缓存（供单元测试隔离验证）
 */
export function clearMemoryIndexHookCache() {
  memoryIndexCache.clear();
}

/**
 * Hook 侧只读送达索引加载器：按 mtimeNs:size:ino 缓存；拒绝 UTF-8 BOM、超限、非法 JSON 或版本不符；缺失或损坏返回 null
 */
export function readMemoryIndexForHook(wsHash, opts = {}) {
  return cloneMemoryIndex(readCachedIndex(wsHash, opts));
}

// 内部送达只读条目。对外返回副本，避免调用方修改缓存；命令守卫直接读取缓存对象，省一次深拷贝。
export function readCachedIndex(wsHash, opts) {
  try {
    const cleanWs = String(wsHash ?? '').trim();
    if (!cleanWs) return null;
    const indexPath = getMemoryIndexPathForHook(cleanWs, opts);
    let st;
    try {
      // 缓存命中也要检查链接，添加硬链接不会改变缓存使用的文件标记。
      st = assertManagedFile(resolvePluginDataDir(opts), indexPath, { bigint: true });
    } catch {
      memoryIndexCache.delete(indexPath);
      return null;
    }
    if (!st || st.size <= 0n || st.size > BigInt(MAX_MEMORY_INDEX_BYTES * 2)) {
      memoryIndexCache.delete(indexPath);
      return null;
    }
    const stamp = `${st.mtimeNs}:${st.size}:${st.ino}`;
    const cached = memoryIndexCache.get(indexPath);
    if (cached && cached.stamp === stamp) return cached.value;

    // JSON 直接读 UTF-8 文本，仍在读后核对字节上限并拒绝 BOM，不能只依赖读前大小。
    const text = readFileSyncWithRetry(indexPath);
    if (!text || text.charCodeAt(0) === 0xfeff || Buffer.byteLength(text) > MAX_MEMORY_INDEX_BYTES * 2) {
      setMemoryIndexCacheEntry(indexPath, { stamp, value: null });
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      setMemoryIndexCacheEntry(indexPath, { stamp, value: null });
      return null;
    }
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      Number(parsed.schemaVersion) !== EVOLUTION_SCHEMA_VERSION ||
      !Array.isArray(parsed.entries)
    ) {
      setMemoryIndexCacheEntry(indexPath, { stamp, value: null });
      return null;
    }
    const entries = [];
    for (const rawEntry of parsed.entries) {
      if (entries.length >= MAX_MEMORY_INDEX_ENTRIES) break;
      const entry = normalizeHookEntry(rawEntry);
      if (entry) entries.push(entry);
    }
    const normalized = {
      schemaVersion: EVOLUTION_SCHEMA_VERSION,
      generatedMs: Number(parsed.generatedMs || 0),
      workspaceHash: String(parsed.workspaceHash || ''),
      entries
    };
    setMemoryIndexCacheEntry(indexPath, { stamp, value: normalized });
    return normalized;
  } catch {
    return null;
  }
}

// =============================================================================
// 会话与工作区
// =============================================================================

/**
 * 解析送达范围：载荷带工作区时用该工作区的索引（项目 + 全局 + 技术栈），否则用全局索引（无工作区会话只送全局记忆）
 */
export function resolveDeliveryScope(payload, ctx) {
  const paths = payload?.workspacePaths;
  const wsPaths = Array.isArray(paths)
    ? paths.map((p) => String(p || '').trim()).filter(Boolean)
    : [];
  const explicit = String(payload?.workspaceRoot || '').trim();
  const primary = wsPaths[0] || explicit;
  const globalScope = { hasWorkspace: false, indexKey: GLOBAL_MEMORY_INDEX_KEY, wsHash: '', roots: [], workspaceRoots: [] };
  if (!primary) return globalScope;
  let wsHash = '';
  try {
    // Hook 已在同次调用中解析了项目策略。策略优先 workspaceRoot，而送达优先
    // workspacePaths[0]，只有两者严格一致时才能复用，不跨请求缓存工作区键。
    const policyHash = ctx?._policyResolved && ctx.workspaceRoot === primary
      ? getEffectivePolicyMeta(ctx.settings)?.workspaceHash : '';
    wsHash = /^[a-f0-9]{16}$/.test(policyHash) ? policyHash : workspaceHash(primary, { requireExists: false });
  } catch {
    wsHash = '';
  }
  if (!wsHash) return globalScope;
  const workspaceRoots = wsPaths.length ? wsPaths : [primary];
  // 只有按编辑路径匹配才需要多种根路径。报错与关键词提醒只用上面已算出的工作区键。
  let pathRoots;
  return {
    hasWorkspace: true, indexKey: wsHash, wsHash, workspaceRoots,
    get roots() { return pathRoots ??= resolvePathRoots(workspaceRoots); }
  };
}

function resolvePathRoots(workspaceRoots) {
  const roots = [];
  const seen = new Set();
  const addRoot = (p) => {
    const clean = String(p || '').trim();
    if (!clean) return;
    const key = clean.replace(/\\/g, '/').toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(clean);
  };
  for (const raw of workspaceRoots) {
    try { addRoot(resolve(raw)); } catch { /* 忽略无效路径 */ }
    try {
      const canonical = normalizeWorkspaceRoot(raw, { collapseWorktree: false, requireExists: false });
      addRoot(canonical);
      addRoot(resolveGitMainWorktreeRoot(canonical));
    } catch { /* 忽略无效路径 */ }
    if (roots.length >= 12) break;
  }
  return roots;
}

/**
 * 会话身份只看钩子载荷：rootConversationId 不等于自身即子会话（W0 实测子代理首轮会话库里还没有记录）；
 * 载荷缺 rootConversationId 时退回会话层级查询
 */
export function resolveSessionIdentity(payload, getHierarchy = null) {
  const conversationId = String(payload?.conversationId || '').trim();
  const root = String(payload?.rootConversationId || '').trim();
  if (root) return { conversationId, rootConversationId: root, isSubsession: root !== conversationId };
  let isChild = false;
  let parent = '';
  try {
    const self = typeof getHierarchy === 'function' ? getHierarchy()?.self : null;
    isChild = Boolean(self?.isChild);
    if (isChild) parent = String(self.rootConversationId || self.parentConversationId || '');
  } catch {
    isChild = false;
  }
  return { conversationId, rootConversationId: isChild ? parent : conversationId, isSubsession: isChild };
}

export function isDeliveryEnabled(ctx) {
  const settings = ctx?.settings;
  const qg = settings?.modules?.quotaGuard;
  const evo = qg?.evolution;
  return Boolean(settings?.enabled && qg?.enabled && evo?.enabled && evo?.memoryRecallEnabled);
}

export function nowOf(ctx) {
  const n = Number(ctx?.now);
  return Number.isFinite(n) && n > 0 ? n : Date.now();
}

// =============================================================================
// 会话内送达状态（state/<会话>.json 的 <会话>::memoryDelivery 键）
// =============================================================================

export function deliveryStateKey(conversationId) {
  return `${conversationId}::memoryDelivery`;
}

export function normalizeDeliveryState(raw) {
  const ids = (list) => (Array.isArray(list) ? list.map((v) => String(v)).filter(Boolean).slice(-MAX_STATE_IDS) : []);
  return {
    startAt: Number(raw?.startAt || 0),
    startIds: ids(raw?.startIds),
    residentIds: ids(raw?.residentIds),
    reminded: ids(raw?.reminded),
    behaviorReminded: ids(raw?.behaviorReminded),
    pending: Array.isArray(raw?.pending) ? raw.pending.filter((p) => p && typeof p.text === 'string').slice(-MAX_PENDING_REMINDERS) : [],
    root: String(raw?.root || '')
  };
}

export function readDeliveryState(conversationId, ctx) {
  return normalizeDeliveryState(getStateKey(deliveryStateKey(conversationId), { dataDir: ctx?.dataDir, now: nowOf(ctx) }));
}

/**
 * 在锁内改写会话送达状态：写入成功返回改写后的状态，写不进去（取锁超时、磁盘错误等）返回 null。
 * 「同会话只送一次 / 只拦一次」都靠这份状态：写不进去时调用方一律放弃本次送达或拦截（Fail-Open），
 * 不能拦截后又记不住，否则首次拦截会退化成每次都拦
 */
export function patchDeliveryState(conversationId, ctx, mutate, overBudget) {
  let snapshot = null;
  const written = updateStateKey(deliveryStateKey(conversationId), (prev) => {
    const next = normalizeDeliveryState(prev);
    if (mutate(next) === false) return null;
    snapshot = next;
    return next;
  }, { dataDir: ctx?.dataDir, now: nowOf(ctx), overBudget });
  return written ? snapshot : null;
}

export function addIds(list, ids) {
  const set = new Set(list);
  for (const id of ids) set.add(String(id));
  return Array.from(set).slice(-MAX_STATE_IDS);
}

export const MAX_PENDING_REMINDERS_LIMIT = MAX_PENDING_REMINDERS;

export function recordDelivery({ channel, ids, conversationId = '', parentConversationId = '', isSubsession = false, workspaceHash: wsHash = '', extra = {} }, ctx) {
  try {
    const cleanIds = (ids || []).map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0);
    if (cleanIds.length === 0) return;
    appendPendingSignal({
      type: 'memory_delivery',
      signalType: 'memory_delivery',
      conversationId,
      workspaceHash: wsHash,
      target: channel,
      fingerprint: `${channel}:${extra.workerName || ''}:${cleanIds.join(',')}`,
      payload: {
        channel,
        ids: cleanIds,
        isSubsession: Boolean(isSubsession),
        ...(parentConversationId ? { parentConversationId } : {}),
        ...extra
      },
      ts: nowOf(ctx)
    }, { dataDir: ctx?.dataDir });
  } catch {
    // 记账失败不影响送达
  }
}

// =============================================================================
// 可送达条目与常驻去重
// =============================================================================

/**
 * 读取可送达条目：索引内条目 + 外部来源许可 + 宿主过滤。
 * @param {object} scope resolveDeliveryScope 的结果
 * @param {object} ctx 至少包含 dataDir
 * @param {string} [host] 宿主标识；缺省取 ctx.hostId，再缺省按 delivery host 常量（AG 旧入口行为不变）
 */
export function loadDeliverableEntries(scope, ctx, host = '') {
  const deliveryHost = String(host || ctx?.hostId || DELIVERY_HOST_ID).trim() || DELIVERY_HOST_ID;
  const index = readCachedIndex(scope.indexKey, { dataDir: ctx?.dataDir });
  const entries = Array.isArray(index?.entries) ? index.entries : [];
  // 仅外部条目需要额外读取。即使命中旧索引缓存或开关未知，排队与即时送达仍须有最新许可。
  const ids = entries.some(e => e.sourceType === 'external') && readImportEnabledForDelivery('claude', ctx) !== false
    ? readExternalDeliveryIds(getMemoryIndexPathForHook(scope.indexKey, ctx), resolvePluginDataDir(ctx)) : null;
  return entries.filter(e => (e.sourceType !== 'external' || ids?.has(e.id)) && e.tier !== 'T0' && hostAllows(e, deliveryHost));
}

export function computeResidency(entries, scope, ctx) {
  if (entries.length === 0) return { resident: new Set(), indexResident: new Set() };
  // 常驻规则来源由宿主入口注入（AG 注入 collectResidentCorpus，DSH 不读 AG 目录）。
  const corpus = typeof ctx?.collectResidentCorpus === 'function'
    ? ctx.collectResidentCorpus({
      appDataDir: ctx?.appDataDir,
      configRoot: ctx?.agConfigRoot,
      workspaceRoots: scope.workspaceRoots
    })
    : emptyResidentCorpus();
  return findResidentMemoryIds(entries, corpus);
}

// =============================================================================
// 子代理任务文本队列（父会话 PreToolUse 记下，子代理首轮 PreInvocation 取用）
// =============================================================================

function subagentQueueKey(rootId) {
  return `${rootId}::subagentBriefs`;
}

export function pushSubagentBrief(rootId, item, ctx) {
  if (!rootId) return;
  const now = nowOf(ctx);
  updateStateKey(subagentQueueKey(rootId), (prev) => {
    const items = (Array.isArray(prev?.items) ? prev.items : []).filter((i) => now - Number(i?.ts || 0) <= SUBAGENT_BRIEF_TTL_MS);
    items.push(item);
    return { items: items.slice(-MAX_SUBAGENT_BRIEFS) };
  }, { dataDir: ctx?.dataDir, now });
}

export function popSubagentBrief(rootId, ctx) {
  if (!rootId) return null;
  const now = nowOf(ctx);
  let popped = null;
  updateStateKey(subagentQueueKey(rootId), (prev) => {
    const items = (Array.isArray(prev?.items) ? prev.items : []).filter((i) => now - Number(i?.ts || 0) <= SUBAGENT_BRIEF_TTL_MS);
    if (items.length === 0) return prev ? { items: [] } : null;
    popped = items.shift();
    return { items };
  }, { dataDir: ctx?.dataDir, now });
  return popped;
}

// =============================================================================
// 开局补注（主会话索引 / 子代理精简版）
// =============================================================================

/**
 * 计算一次开局补注（纯计算 + 只读）：主会话为索引，子会话为与任务相关的精简版。返回 { rendered, residentIds }
 */
export function computeSessionStartDelivery({ entries, isSubsession = false, taskText = '', typeName = '', residency = null }) {
  const res = residency || { resident: new Set(), indexResident: new Set() };
  const visible = entries.filter((e) => !res.resident.has(e.id) && !res.indexResident.has(e.id));
  const rendered = isSubsession
    ? renderSubSessionIndex(selectSubSessionEntries(visible, { taskText, canRunCommands: subagentCanRunCommands(typeName) }))
    : renderSessionStartIndex(visible);
  return { rendered, residentIds: Array.from(res.resident).map(String) };
}

export function evaluateSessionStart(payload, ctx, identity, scope) {
  const invNum = Number(payload?.invocationNum);
  if (!(invNum === 0)) return null;
  const entries = loadDeliverableEntries(scope, ctx);
  // 没有任何可送达的记忆时不写状态（下次首轮调用再看），避免为每个会话落盘
  if (entries.length === 0) return null;
  const initialSteps = Number(payload?.initialNumSteps);
  // 只在新会话首轮注入：已在运行的会话（插件中途启用、状态过期）不改其上下文
  if (Number.isFinite(initialSteps) && initialSteps > NEW_SESSION_MAX_INITIAL_STEPS) {
    patchDeliveryState(identity.conversationId, ctx, (s) => {
      if (!s.startAt) s.startAt = nowOf(ctx);
      if (!s.root) s.root = identity.rootConversationId;
    });
    return null;
  }
  const residency = computeResidency(entries, scope, ctx);
  let brief = null;
  if (identity.isSubsession) brief = popSubagentBrief(identity.rootConversationId, ctx);
  const { rendered, residentIds } = computeSessionStartDelivery({
    entries,
    isSubsession: identity.isSubsession,
    taskText: String(brief?.taskText || ''),
    typeName: String(brief?.typeName || ''),
    residency
  });
  const saved = patchDeliveryState(identity.conversationId, ctx, (s) => {
    s.startAt = nowOf(ctx);
    s.root = identity.rootConversationId;
    s.residentIds = residentIds;
    s.startIds = rendered ? rendered.ids.map(String) : [];
  });
  // 记不住「已补注」时不补：否则每次调用都会重复注入开局索引
  if (!rendered || !saved) return null;
  recordDelivery({
    channel: 'session_start',
    ids: rendered.ids,
    conversationId: identity.conversationId,
    parentConversationId: identity.isSubsession ? String(brief?.callerId || identity.rootConversationId || '') : '',
    isSubsession: identity.isSubsession,
    workspaceHash: scope.wsHash,
    extra: { tokens: rendered.tokens, ...(rendered.mode ? { mode: rendered.mode } : {}) }
  }, ctx);
  return rendered.text;
}
