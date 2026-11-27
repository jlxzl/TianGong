/**
 * 天工（TianGong）Antigravity 本地只读数据访问层
 * 读取：
 * 1. conversation_summaries.db（活跃 Swarm worker 与审查员检查）
 * 2. conversations/<id>.db（末条 gen_metadata 模型名、上下文 token、末次请求时间）
 * 3. plugin_data/agy-powertools/quota-samples.json（5h 与周限额实时采样）
 *
 * 所有读取严格遵循 Fail-Open：PRAGMA query_only=ON; PRAGMA busy_timeout=500; 任何异常返回 null/降级值。
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { decodeFields, firstField, nestedFields, stringField, timestampMs } from './protobuf.mjs';
import { normalizeModelId } from './models.mjs';

export const BUILTIN_SUBAGENT_NAMES = Object.freeze(new Set([
  'research',
  'browser',
  'self',
  'image-generator'
]));

export const READ_ONLY_OR_SANDBOX_SUBAGENTS = Object.freeze(new Set([
  'research',
  'browser',
  'image-generator'
]));

export const MONITOR_NAME_REGEX = /^(?:monitor)(?:$|[-_\d])|(?:^|[-_])monitor$/i;

export function getAntigravityRoot(overrideRoot) {
  if (overrideRoot && typeof overrideRoot === 'string') return overrideRoot;
  return join(homedir(), '.gemini', 'antigravity');
}

export function getDefaultQuotaSamplesPath(appDataDir) {
  return join(getAntigravityRoot(appDataDir), 'plugin_data', 'agy-powertools', 'quota-samples.json');
}

function openReadOnlyDb(dbPath) {
  if (!dbPath || !existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=500;');
  return db;
}

/**
 * 解码单条 gen_metadata Protobuf 二进制数据
 */
export function decodeGenerationMetadata(bytes) {
  const gen = decodeFields(bytes);
  const chat = nestedFields(gen, 1);
  const usage = nestedFields(chat, 4);
  const start = nestedFields(chat, 9);
  const context = nestedFields(start, 10);

  const stepIndices = (gen.get(2) || []).flatMap((value) => {
    if (typeof value === 'number') return [value];
    const indices = [];
    let acc = 0;
    let shift = 0;
    for (const byte of value) {
      acc |= (byte & 0x7f) << shift;
      if (byte & 0x80) {
        shift += 7;
      } else {
        indices.push(acc);
        acc = 0;
        shift = 0;
      }
    }
    return indices;
  });

  const modelName = stringField(chat, 21) || stringField(chat, 19);
  const inputTokens = firstField(usage, 2, 0) || 0;
  const outputTokens = firstField(usage, 3, 0) || 0;
  const cacheReadTokens = firstField(usage, 5, 0) || 0;
  const hasUsage = usage.has(2) || usage.has(5);
  const providerInputTokens = hasUsage ? inputTokens + cacheReadTokens : null;
  const contextUsedTokens = firstField(context, 1, 0) || 0;
  const contextMaxTokens = firstField(context, 4, 0) || 0;
  const ctxTokens = providerInputTokens !== null ? providerInputTokens : contextUsedTokens;

  return {
    modelName,
    normalizedModel: normalizeModelId(modelName),
    stepIndices,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    providerInputTokens,
    contextUsedTokens,
    contextMaxTokens,
    ctxTokens
  };
}

/**
 * 解码 steps.metadata 时间戳（优先 completedMs / finishedMs / createdMs）
 */
export function decodeStepTimestampMs(metadataBytes) {
  if (!metadataBytes) return null;
  try {
    const f = decodeFields(metadataBytes);
    const createdMs = timestampMs(firstField(f, 1));
    const finishedMs = timestampMs(firstField(f, 7));
    const completedMs = timestampMs(firstField(f, 8));
    return completedMs || finishedMs || createdMs || null;
  } catch {
    return null;
  }
}

/**
 * 读取指定会话的末条 generation 指标（上下文体积、真实运行模型、末次请求时间戳）
 */
export function readLatestGeneration(conversationId, { appDataDir } = {}) {
  if (!conversationId) return null;
  const dbPath = join(getAntigravityRoot(appDataDir), 'conversations', `${conversationId}.db`);
  let db = null;
  try {
    db = openReadOnlyDb(dbPath);
    if (!db) return null;

    const row = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT 1').get();
    if (!row || !row.data) return null;

    const gen = decodeGenerationMetadata(row.data);
    let lastRequestMs = null;

    if (gen.stepIndices.length > 0) {
      const targetStepIdx = Math.max(...gen.stepIndices);
      try {
        const stepRow = db.prepare('SELECT metadata FROM steps WHERE idx = ?').get(targetStepIdx);
        lastRequestMs = decodeStepTimestampMs(stepRow?.metadata);
      } catch {
        // 忽略单步读取失败，尝试 fallback
      }
    }

    if (!lastRequestMs) {
      try {
        const lastStep = db.prepare('SELECT metadata FROM steps ORDER BY idx DESC LIMIT 1').get();
        lastRequestMs = decodeStepTimestampMs(lastStep?.metadata);
      } catch {
        // 忽略 fallback 失败
      }
    }

    if (!lastRequestMs) {
      try {
        lastRequestMs = statSync(dbPath).mtimeMs;
      } catch {
        lastRequestMs = null;
      }
    }

    return {
      conversationId,
      generationIdx: row.idx,
      ...gen,
      lastRequestMs
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 判定子会话的 agent_name 是否属于 Swarm worker（排除 4 类内置子代理及运行期登记的自定义子代理）
 */
export function isSwarmWorkerName(agentName, customSubagentNames = null) {
  const name = String(agentName || '').trim();
  if (!name) return false;
  const lower = name.toLowerCase();
  if (BUILTIN_SUBAGENT_NAMES.has(lower)) return false;
  if (customSubagentNames && customSubagentNames.has(lower)) return false;
  return true;
}

function normalizeCustomNameSet(customSubagentNames) {
  if (!customSubagentNames) return null;
  if (customSubagentNames instanceof Set) {
    const out = new Set();
    for (const n of customSubagentNames) {
      const s = String(n || '').trim().toLowerCase();
      if (s) out.add(s);
    }
    return out.size > 0 ? out : null;
  }
  if (Array.isArray(customSubagentNames)) {
    return normalizeCustomNameSet(new Set(customSubagentNames));
  }
  return null;
}

/**
 * 查询某会话的父子层级关系与完整后代树（识别顶层主会话、Swarm worker/helper 与内置/自定义子代理）
 * - 支持多级祖先回溯（上限 8 层）与后代广度遍历（上限 4 层），自带环保护与 Fail-Open
 * - 若传入 resolveCustomSubagentNames(convIds)，会按涉及会话 ID 动态读取已登记的自定义子代理类型名
 */
export function getConversationHierarchy(
  conversationId,
  { appDataDir, customSubagentNames = null, resolveCustomSubagentNames = null } = {}
) {
  const fallback = {
    self: {
      conversationId: String(conversationId || ''),
      agentName: '',
      parentConversationId: '',
      rootConversationId: String(conversationId || ''),
      isChild: false,
      kind: 'root',
      isReadOnlyOrSandboxed: false
    },
    ancestors: [],
    allSwarmWorkers: [],
    activeSwarmWorkers: [],
    allSubagents: [],
    activeSubagents: [],
    hasActiveMultiAgent: false,
    treeHasActiveSwarm: false
  };
  if (!conversationId) return fallback;

  const dbPath = join(getAntigravityRoot(appDataDir), 'conversation_summaries.db');
  let db = null;
  try {
    db = openReadOnlyDb(dbPath);
    if (!db) return fallback;

    const byIdStmt = db.prepare(
      'SELECT conversation_id, agent_name, parent_conversation_id, killed, status, last_modified_time FROM conversation_summaries WHERE conversation_id = ?'
    );
    const byParentStmt = db.prepare(
      'SELECT conversation_id, agent_name, parent_conversation_id, killed, status, last_modified_time FROM conversation_summaries WHERE parent_conversation_id = ? ORDER BY last_modified_time DESC'
    );

    const selfRow = byIdStmt.get(conversationId);
    const selfAgentName = String(selfRow?.agent_name || '').trim();
    const immediateParentId = String(selfRow?.parent_conversation_id || '').trim();

    // 向上回溯祖先链，定位顶层主会话 rootConversationId
    const ancestors = [];
    const seenUp = new Set([conversationId]);
    let cursorParent = immediateParentId;
    while (cursorParent && ancestors.length < 8 && !seenUp.has(cursorParent)) {
      seenUp.add(cursorParent);
      const pRow = byIdStmt.get(cursorParent);
      const nextParent = String(pRow?.parent_conversation_id || '').trim();
      ancestors.push({
        conversationId: cursorParent,
        agentName: String(pRow?.agent_name || '').trim(),
        parentConversationId: nextParent,
        killed: Boolean(pRow?.killed),
        status: String(pRow?.status || '')
      });
      cursorParent = nextParent;
    }

    const rootConversationId = ancestors.length > 0
      ? ancestors[ancestors.length - 1].conversationId
      : conversationId;

    // 合并自定义子代理名称集合（结合传入静态集合与按祖先/自身解析的动态集合）
    const mergedCustom = normalizeCustomNameSet(customSubagentNames) || new Set();
    if (typeof resolveCustomSubagentNames === 'function') {
      const lookupIds = [conversationId, ...ancestors.map((a) => a.conversationId)];
      const dynamicSet = normalizeCustomNameSet(resolveCustomSubagentNames(lookupIds));
      if (dynamicSet) {
        for (const n of dynamicSet) mergedCustom.add(n);
      }
    }
    const customSet = mergedCustom.size > 0 ? mergedCustom : null;

    const isChild = Boolean(immediateParentId);
    let selfKind = 'root';
    if (isChild) {
      selfKind = isSwarmWorkerName(selfAgentName, customSet) ? 'swarm_worker' : 'subagent';
    }
    const isReadOnlyOrSandboxed = isChild && READ_ONLY_OR_SANDBOX_SUBAGENTS.has(selfAgentName.toLowerCase());

    // 向下广度遍历收集全部直接与多层后代（涵盖 worker -> helper、子代理嵌套）
    const allSwarmWorkers = [];
    const allSubagents = [];
    const visitedDown = new Set([conversationId]);
    let frontier = [conversationId];
    for (let depth = 1; depth <= 4 && frontier.length > 0; depth++) {
      const nextFrontier = [];
      for (const pid of frontier) {
        const rows = byParentStmt.all(pid);
        for (const r of rows) {
          const cid = String(r.conversation_id || '');
          if (!cid || visitedDown.has(cid)) continue;
          visitedDown.add(cid);
          nextFrontier.push(cid);

          const agentName = String(r.agent_name || '').trim();
          const killed = Boolean(r.killed);
          const status = String(r.status || '');
          const isRunning = !killed && status === 'CASCADE_RUN_STATUS_RUNNING';
          const entry = {
            conversationId: cid,
            agentName,
            parentConversationId: pid,
            depth,
            killed,
            status,
            isRunning,
            lastModifiedTime: String(r.last_modified_time || '')
          };

          if (isSwarmWorkerName(agentName, customSet)) {
            allSwarmWorkers.push(entry);
          } else {
            allSubagents.push(entry);
          }
        }
      }
      frontier = nextFrontier;
    }

    const activeSwarmWorkers = allSwarmWorkers.filter((w) => !w.killed);
    const activeSubagents = allSubagents.filter((s) => s.isRunning);
    const hasActiveMultiAgent = activeSwarmWorkers.length > 0 || activeSubagents.length > 0;

    // 判定当前会话所在的整棵会话树是否处于活跃 Swarm 状态
    let treeHasActiveSwarm = activeSwarmWorkers.length > 0 || selfKind === 'swarm_worker';
    if (!treeHasActiveSwarm && isChild && rootConversationId && rootConversationId !== conversationId) {
      const rootChildren = byParentStmt.all(rootConversationId);
      treeHasActiveSwarm = rootChildren.some(
        (r) => !r.killed && isSwarmWorkerName(String(r.agent_name || '').trim(), customSet)
      );
    }

    return {
      self: {
        conversationId,
        agentName: selfAgentName,
        parentConversationId: immediateParentId,
        rootConversationId,
        isChild,
        kind: selfKind,
        isReadOnlyOrSandboxed
      },
      ancestors,
      allSwarmWorkers,
      activeSwarmWorkers,
      allSubagents,
      activeSubagents,
      hasActiveMultiAgent,
      treeHasActiveSwarm
    };
  } catch {
    return fallback;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 查询某主会话派出的全部 Swarm worker 状态（已排除内置及已登记自定义子代理）
 */
export function getSwarmChildren(parentConversationId, { appDataDir, customSubagentNames = null } = {}) {
  const empty = {
    allWorkers: [],
    activeWorkers: [],
    hasNonMonitorWorker: false,
    hasReviewWorker: false
  };
  if (!parentConversationId) return empty;
  const dbPath = join(getAntigravityRoot(appDataDir), 'conversation_summaries.db');
  const customSet = normalizeCustomNameSet(customSubagentNames);
  let db = null;
  try {
    db = openReadOnlyDb(dbPath);
    if (!db) return empty;

    const rows = db.prepare(
      'SELECT conversation_id, agent_name, killed, status, last_modified_time FROM conversation_summaries WHERE parent_conversation_id = ? ORDER BY last_modified_time DESC'
    ).all(parentConversationId);

    const allWorkers = [];
    for (const r of rows) {
      const agentName = String(r.agent_name || '').trim();
      if (!isSwarmWorkerName(agentName, customSet)) continue;
      allWorkers.push({
        conversationId: String(r.conversation_id || ''),
        agentName,
        killed: Boolean(r.killed),
        status: String(r.status || ''),
        lastModifiedTime: String(r.last_modified_time || '')
      });
    }

    const activeWorkers = allWorkers.filter((w) => !w.killed);
    const hasNonMonitorWorker = allWorkers.some((w) => !MONITOR_NAME_REGEX.test(w.agentName));
    const hasReviewWorker = allWorkers.some((w) => /review/i.test(w.agentName));

    return { allWorkers, activeWorkers, hasNonMonitorWorker, hasReviewWorker };
  } catch {
    return empty;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 解析 `swarm(action: "model", name?)` 的目标会话 ID
 * - 未传 name 或 name === "coordinator" -> 返回当前 conversationId
 * - 否则在当前会话的活跃/历史子会话中按 agent_name 查找最新匹配项
 */
export function resolveSwarmTargetConversationId(parentConversationId, memberName, { appDataDir } = {}) {
  const name = String(memberName || '').trim();
  if (!name || name.toLowerCase() === 'coordinator') {
    return parentConversationId || null;
  }
  const { allWorkers } = getSwarmChildren(parentConversationId, { appDataDir });
  const lower = name.toLowerCase();
  // 仅匹配当前存活（!killed）的同名 worker，避免新 worker 未落库时误读已退役旧 worker 的上下文/模型
  const aliveMatch = allWorkers.find((w) => !w.killed && w.agentName.toLowerCase() === lower);
  return aliveMatch ? aliveMatch.conversationId : null;
}

function parseQuotaBucket(entries, suffix, freshnessMinutes, now) {
  let latest = null;
  for (const item of entries) {
    if (!item || item.active !== true || typeof item.id !== 'string') continue;
    if (!item.id.endsWith(suffix)) continue;
    const itemLastAt = Number(item.lastAt || 0);
    if (!latest || itemLastAt > Number(latest.lastAt || 0)) {
      latest = item;
    }
  }
  if (!latest) return null;

  const checkpoints = Array.isArray(latest.checkpoints) ? latest.checkpoints : [];
  const lastCp = checkpoints.length > 0 ? checkpoints[checkpoints.length - 1] : null;
  const rawFraction = lastCp?.fraction;
  if (typeof rawFraction !== 'number' || !Number.isFinite(rawFraction) || rawFraction < 0 || rawFraction > 1.0001) {
    return null;
  }
  const fraction = rawFraction;

  const lastAt = Number(latest.lastAt || lastCp?.atMs || 0);
  const resetTimeMs = Number(latest.resetTimeMs || 0);
  const ageMinutes = lastAt > 0 ? (now - lastAt) / 60000 : Infinity;
  const isWindowReset = resetTimeMs > 0 && now >= resetTimeMs;
  const fresh = !isWindowReset && Number.isFinite(ageMinutes) && ageMinutes >= -5 && ageMinutes <= freshnessMinutes;

  return {
    id: latest.id,
    fraction: Math.max(0, Math.min(1, fraction)),
    remainingPct: Number((Math.max(0, Math.min(1, fraction)) * 100).toFixed(2)),
    lastAt,
    resetTimeMs,
    ageMinutes: Number.isFinite(ageMinutes) ? Number(ageMinutes.toFixed(1)) : null,
    fresh
  };
}

/**
 * 检测本机当前是否存在仍在运行中的 Antigravity 会话（供空闲时自动热更新避让）
 * - 库文件不存在时返回 false（视为空闲）
 * - 读库异常或锁冲突时保守返回 true（暂缓本次热更新，避免打断活跃任务）
 */
export function hasRunningConversations({ appDataDir } = {}) {
  const dbPath = join(getAntigravityRoot(appDataDir), 'conversation_summaries.db');
  if (!existsSync(dbPath)) return false;
  let db = null;
  try {
    db = openReadOnlyDb(dbPath);
    if (!db) return false;
    const row = db.prepare(
      "SELECT count(*) AS busy FROM conversation_summaries WHERE killed = 0 AND (status = 'CASCADE_RUN_STATUS_RUNNING' OR not_fully_idle = 1)"
    ).get();
    return Number(row?.busy || 0) > 0;
  } catch {
    return true;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 读取 agy-powertools 的 Gemini 5h 与周限额采样（Fail-Open，过期即标记 fresh: false）
 */
export function readQuotaSamples({ quotaSamplesPath, appDataDir, freshnessMinutes = 10, now = Date.now() } = {}) {
  const filePath = quotaSamplesPath || getDefaultQuotaSamplesPath(appDataDir);
  if (!filePath || !existsSync(filePath)) {
    return { available: false, path: filePath, fiveHour: null, weekly: null };
  }
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return { available: false, path: filePath, fiveHour: null, weekly: null };
    }
    const fiveHour = parseQuotaBucket(parsed, '::gemini-5h', freshnessMinutes, now);
    const weekly = parseQuotaBucket(parsed, '::gemini-weekly', freshnessMinutes, now);
    return {
      available: Boolean(fiveHour || weekly),
      path: filePath,
      fiveHour,
      weekly
    };
  } catch {
    return { available: false, path: filePath, fiveHour: null, weekly: null };
  }
}
