/**
 * 天工（TianGong）Antigravity 本地只读数据访问层
 * 读取：
 * 1. conversation_summaries.db（活跃 Swarm worker 与审查员检查）
 * 2. conversations/<id>.db（末条 gen_metadata 模型名、上下文 token、末次请求时间）
 * 3. ${PLUGIN_DATA}/quota-samples.json（天工内置采集的 5h 与周限额实时采样）
 *
 * 所有读取严格遵循 Fail-Open：PRAGMA query_only=ON; PRAGMA busy_timeout=500; 任何异常返回 null/降级值。
 */

import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { readFileSyncWithRetry } from './atomic-fs.mjs';
import {
  decodeFields,
  durationMs,
  firstField,
  nestedFields,
  repeatedNestedFields,
  stringField,
  timestampMs
} from './protobuf.mjs';
import { normalizeModelId } from './models.mjs';
import { parseWorkspaceUri } from './insights-contract.mjs';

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

export const MONITOR_NAME_REGEX = /^(?:swarm[-_])?monitor(?:[-_]?\d+)?$/i;
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;

function isSafeConversationId(conversationId) {
  if (typeof conversationId !== 'string') return false;
  if (CONTROL_CHAR_REGEX.test(conversationId)) return false;
  const trimmed = conversationId.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) return false;
  return true;
}

/**
 * 统计 SQLite 主库与伴生 WAL 日志的组合水位（mtimeMs 取最大值，fingerprint 同时编码主库与 WAL 尺寸）
 */
export function statSqliteWatermark(dbPath) {
  if (!dbPath || typeof dbPath !== 'string') return null;
  let dbSt = null;
  try {
    dbSt = statSync(dbPath);
  } catch {
    return null;
  }
  let walSt = null;
  try {
    walSt = statSync(`${dbPath}-wal`);
  } catch {
    // 无伴生 WAL 文件属正常情况
  }
  const dbMtimeMs = Math.floor(dbSt.mtimeMs || 0);
  const dbSize = Math.max(0, Math.floor(dbSt.size || 0));
  const walSize = walSt ? Math.max(0, Math.floor(walSt.size || 0)) : 0;
  // 只读打开 WAL 库时 SQLite 可能生成 0 字节 -wal 占位文件，仅在 walSize > 0 时计入 WAL 时间戳
  const walMtimeMs = walSt && walSize > 0 ? Math.floor(walSt.mtimeMs || 0) : 0;
  return {
    mtimeMs: Math.max(dbMtimeMs, walMtimeMs),
    dbSize,
    walSize,
    fingerprint: `${dbMtimeMs}:${dbSize}|${walMtimeMs}:${walSize}`
  };
}

export function getAntigravityRoot(overrideRoot) {
  if (overrideRoot && typeof overrideRoot === 'string') return overrideRoot;
  return join(homedir(), '.gemini', 'antigravity');
}

export function getDefaultQuotaSamplesPath(optionsOrAppDataDir) {
  if (typeof optionsOrAppDataDir === 'string' && optionsOrAppDataDir) {
    return join(getAntigravityRoot(optionsOrAppDataDir), 'plugin_data', 'tiangong', 'quota-samples.json');
  }
  const opts = optionsOrAppDataDir && typeof optionsOrAppDataDir === 'object' ? optionsOrAppDataDir : {};
  if (typeof opts.dataDir === 'string' && opts.dataDir) {
    return join(opts.dataDir, 'quota-samples.json');
  }
  if (typeof opts.appDataDir === 'string' && opts.appDataDir) {
    return join(getAntigravityRoot(opts.appDataDir), 'plugin_data', 'tiangong', 'quota-samples.json');
  }
  if (process.env.PLUGIN_DATA) {
    return join(process.env.PLUGIN_DATA, 'quota-samples.json');
  }
  return join(getAntigravityRoot(), 'plugin_data', 'tiangong', 'quota-samples.json');
}

function openReadOnlyDb(dbPath) {
  if (!dbPath || !existsSync(dbPath)) return null;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=500;');
    return db;
  } catch (err) {
    try { db.close(); } catch { /* noop */ }
    throw err;
  }
}

function getTableColumns(db, tableName) {
  const cols = new Set();
  try {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
    for (const r of rows) {
      if (r?.name) cols.add(String(r.name).toLowerCase());
    }
  } catch {
    // ignore
  }
  return cols;
}

function getSummaryColumns(db) {
  return getTableColumns(db, 'conversation_summaries');
}

function parseWorkspaceUrisField(raw) {
  if (Array.isArray(raw)) {
    return raw.map((u) => String(u || '').trim()).filter(Boolean);
  }
  const s = String(raw || '').trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) {
        return parsed.map((u) => String(u || '').trim()).filter(Boolean);
      }
    } catch {
      // 回落为纯文本解析
    }
  }
  if (s.includes('\n')) {
    return s.split(/\r?\n/).map((u) => u.trim()).filter(Boolean);
  }
  if (/,(?=(?:file|vscode-remote|ssh):\/\/)/i.test(s)) {
    return s.split(/,(?=(?:file|vscode-remote|ssh):\/\/)/i).map((u) => u.trim()).filter(Boolean);
  }
  return [s];
}

function decodeContextCategories(contextMap) {
  const categories = [];
  try {
    const breakdowns = repeatedNestedFields(contextMap, 3);
    for (const bd of breakdowns) {
      const groups = repeatedNestedFields(bd, 1);
      for (const grp of groups) {
        const label = stringField(grp, 1);
        const tokens = Math.max(0, Number(firstField(grp, 4, 0)) || 0);
        const children = [];
        for (const child of repeatedNestedFields(grp, 5)) {
          const childLabel = stringField(child, 1);
          const childTokens = Math.max(0, Number(firstField(child, 3, 0)) || 0);
          if (childLabel || childTokens > 0) {
            children.push({ label: childLabel, tokens: childTokens });
          }
        }
        if (label || tokens > 0 || children.length > 0) {
          categories.push({ label, tokens, children });
        }
      }
    }
  } catch {
    // 子字段异常时 Fail-Open 返回已解码部分
  }
  return categories;
}

function parseModifiedTimeMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const s = String(raw || '').trim();
  if (!s) return 0;
  // 兼容 "2026-11-28 14:14:40.730299+00:00" 与 "2026-11-27 12:00:00"
  const normalized = s
    .replace(' ', 'T')
    .replace(/\.(\d{3})\d+/, '.$1');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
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
  const rawModelEnum = firstField(chat, 3, null);
  const modelEnum = typeof rawModelEnum === 'number' && Number.isFinite(rawModelEnum) ? rawModelEnum : null;
  const inputTokens = Math.max(0, Number(firstField(usage, 2, 0)) || 0);
  const outputTokens = Math.max(0, Number(firstField(usage, 3, 0)) || 0);
  const cacheReadTokens = Math.max(0, Number(firstField(usage, 5, 0)) || 0);
  const thinkingTokens = Math.max(0, Number(firstField(usage, 9, 0)) || 0);
  const answerTokens = Math.max(0, Number(firstField(usage, 10, 0)) || 0);
  const hasUsage = usage.has(2) || usage.has(5);
  const providerInputTokens = hasUsage ? inputTokens + cacheReadTokens : null;
  const contextUsedTokens = Math.max(0, Number(firstField(context, 1, 0)) || 0);
  const contextMaxTokens = Math.max(0, Number(firstField(context, 4, 0)) || 0);
  const ctxTokens = providerInputTokens !== null ? providerInputTokens : contextUsedTokens;
  const ttftMs = durationMs(firstField(chat, 11));
  const streamingMs = durationMs(firstField(chat, 12));
  const retries = Math.max(0, Number(firstField(chat, 14, 0)) || 0);
  const contextCategories = decodeContextCategories(context);

  return {
    modelName,
    normalizedModel: normalizeModelId(modelName),
    modelEnum,
    stepIndices,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    thinkingTokens,
    answerTokens,
    providerInputTokens,
    contextUsedTokens,
    contextMaxTokens,
    ctxTokens,
    ttftMs,
    streamingMs,
    retries,
    contextCategories
  };
}

/**
 * 解码 steps.metadata 全量时间戳（created[1] / viewable[6] / finished[7] / completed[8]）及起止耗时
 */
export function decodeStepTimings(metadataBytes) {
  const empty = {
    createdMs: null,
    viewableMs: null,
    finishedMs: null,
    completedMs: null,
    startMs: null,
    endMs: null,
    durationMs: null
  };
  if (!metadataBytes) return empty;
  try {
    const f = decodeFields(metadataBytes);
    const createdMs = timestampMs(firstField(f, 1));
    const viewableMs = timestampMs(firstField(f, 6));
    const finishedMs = timestampMs(firstField(f, 7));
    const completedMs = timestampMs(firstField(f, 8));
    const startMs = createdMs ?? viewableMs ?? null;
    const endMs = completedMs ?? finishedMs ?? (createdMs !== null ? viewableMs : null) ?? null;
    const durationMsVal = (startMs !== null && endMs !== null)
      ? Math.max(0, Math.round((endMs - startMs) * 1000) / 1000)
      : null;
    return {
      createdMs,
      viewableMs,
      finishedMs,
      completedMs,
      startMs,
      endMs,
      durationMs: durationMsVal
    };
  } catch {
    return empty;
  }
}

/**
 * 解码 steps.metadata 时间戳（优先 completedMs / finishedMs / createdMs）
 */
export function decodeStepTimestampMs(metadataBytes) {
  const t = decodeStepTimings(metadataBytes);
  return t.completedMs || t.finishedMs || t.createdMs || null;
}

/**
 * 只读读取全局会话摘要列表（按 last_modified_time 降序，自动兼容缺列历史表结构与 Fail-Open）
 */
export function readConversationSummaries({ appDataDir, limit } = {}) {
  const dbPath = join(getAntigravityRoot(appDataDir), 'conversation_summaries.db');
  let db = null;
  try {
    db = openReadOnlyDb(dbPath);
    if (!db) return [];

    const cols = getSummaryColumns(db);
    if (!cols.has('conversation_id')) return [];

    const colExpr = (name, fallbackSql) => (cols.has(name) ? name : `${fallbackSql} AS ${name}`);
    const selectSql = [
      'conversation_id',
      colExpr('title', "''"),
      colExpr('preview', "''"),
      colExpr('step_count', '0'),
      colExpr('last_modified_time', "''"),
      colExpr('workspace_uris', "''"),
      colExpr('status', "''"),
      colExpr('source', "''"),
      colExpr('project_id', "''"),
      colExpr('agent_name', "''"),
      colExpr('parent_conversation_id', "''"),
      colExpr('nesting_depth', '0'),
      colExpr('not_fully_idle', '0'),
      colExpr('killed', '0'),
      colExpr('last_user_input_time', "''"),
      colExpr('last_user_input_step_index', 'NULL'),
      colExpr('group_id', "''")
    ].join(', ');

    const orderClause = cols.has('last_modified_time') ? ' ORDER BY last_modified_time DESC' : '';
    const numLimit = (
      limit !== null &&
      limit !== undefined &&
      typeof limit !== 'boolean' &&
      !(typeof limit === 'string' && limit.trim() === '')
    ) ? Number(limit) : NaN;
    const safeLimit = Number.isFinite(numLimit) && numLimit > 0
      ? Math.min(10000, Math.floor(numLimit))
      : 0;

    const rows = safeLimit > 0
      ? db.prepare(`SELECT ${selectSql} FROM conversation_summaries${orderClause} LIMIT ?`).all(safeLimit)
      : db.prepare(`SELECT ${selectSql} FROM conversation_summaries${orderClause}`).all();

    const out = [];
    for (const r of rows) {
      const conversationId = String(r.conversation_id || '').trim();
      if (!conversationId) continue;
      const lastModifiedTime = String(r.last_modified_time || '');
      const lastUserInputTime = String(r.last_user_input_time || '');
      const workspaceUris = parseWorkspaceUrisField(r.workspace_uris);
      const workspaces = workspaceUris
        .map((u) => parseWorkspaceUri(u))
        .filter((w) => w.path || w.name);
      const status = String(r.status || '');
      const notFullyIdle = Boolean(r.not_fully_idle);
      const killed = Boolean(r.killed);
      const rawStepIdx = r.last_user_input_step_index;
      const lastUserInputStepIndex = (
        rawStepIdx !== null &&
        rawStepIdx !== undefined &&
        rawStepIdx !== '' &&
        Number.isFinite(Number(rawStepIdx))
      ) ? Math.trunc(Number(rawStepIdx)) : null;

      out.push({
        conversationId,
        title: String(r.title || '').trim(),
        preview: String(r.preview || '').trim(),
        stepCount: Math.max(0, Number(r.step_count) || 0),
        lastModifiedTime,
        lastModifiedMs: parseModifiedTimeMs(lastModifiedTime),
        workspaceUris,
        workspaces,
        status,
        source: String(r.source || ''),
        projectId: String(r.project_id || ''),
        agentName: String(r.agent_name || '').trim(),
        parentConversationId: String(r.parent_conversation_id || '').trim(),
        nestingDepth: Math.max(0, Number(r.nesting_depth) || 0),
        notFullyIdle,
        killed,
        isRunning: !killed && (status === 'CASCADE_RUN_STATUS_RUNNING' || notFullyIdle),
        lastUserInputTime,
        lastUserInputMs: parseModifiedTimeMs(lastUserInputTime),
        lastUserInputStepIndex,
        groupId: String(r.group_id || '')
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 只读读取指定会话的全部 gen_metadata 记录（按 idx 升序，跳过损坏单行，全链路 Fail-Open）
 */
export function readConversationGenerations(conversationId, { appDataDir, afterIdx = null } = {}) {
  if (!isSafeConversationId(conversationId)) return [];
  const dbPath = join(getAntigravityRoot(appDataDir), 'conversations', `${conversationId}.db`);
  let db = null;
  try {
    db = openReadOnlyDb(dbPath);
    if (!db) return [];

    const rows = Number.isInteger(afterIdx)
      ? db.prepare('SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx ASC').all(afterIdx)
      : db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();

    const out = [];
    for (const row of rows) {
      if (!row || !row.data) continue;
      try {
        const gen = decodeGenerationMetadata(row.data);
        out.push({
          idx: Number(row.idx),
          ...gen
        });
      } catch {
        // 跳过单条损坏 Protobuf 记录，保持其余轮次可读
      }
    }
    return out;
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 只读读取指定会话的全部 steps 记录（按 idx 升序，含 stepType/status/timings，按需包含 stepPayload）
 */
export function readConversationSteps(conversationId, { appDataDir, includePayload = false, afterIdx = null } = {}) {
  if (!isSafeConversationId(conversationId)) return [];
  const dbPath = join(getAntigravityRoot(appDataDir), 'conversations', `${conversationId}.db`);
  let db = null;
  try {
    db = openReadOnlyDb(dbPath);
    if (!db) return [];

    const cols = getTableColumns(db, 'steps');
    if (!cols.has('idx')) return [];

    const colExpr = (name, fallbackSql) => (cols.has(name) ? name : `${fallbackSql} AS ${name}`);
    const selectCols = [
      'idx',
      colExpr('step_type', "''"),
      colExpr('status', "''"),
      colExpr('has_subtrajectory', '0'),
      colExpr('metadata', 'NULL'),
      colExpr('error_details', 'NULL'),
      colExpr('step_format', "''")
    ];
    if (includePayload) {
      selectCols.push(colExpr('step_payload', 'NULL'));
    }

    const selectSql = selectCols.join(', ');
    const rows = Number.isInteger(afterIdx)
      ? db.prepare(`SELECT ${selectSql} FROM steps WHERE idx > ? ORDER BY idx ASC`).all(afterIdx)
      : db.prepare(`SELECT ${selectSql} FROM steps ORDER BY idx ASC`).all();

    return rows.map((r) => {
      const timings = decodeStepTimings(r.metadata);
      const errRaw = r.error_details;
      const hasError = Boolean(
        errRaw && (typeof errRaw === 'string' ? errRaw.length > 0 : errRaw.byteLength > 0)
      );
      const item = {
        idx: Number(r.idx),
        stepType: String(r.step_type || ''),
        status: String(r.status || ''),
        hasSubtrajectory: Boolean(r.has_subtrajectory),
        hasError,
        stepFormat: String(r.step_format || ''),
        timings,
        timestampMs: timings.completedMs || timings.finishedMs || timings.createdMs || null
      };
      if (includePayload) {
        item.stepPayload = r.step_payload ?? null;
      }
      return item;
    });
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 读取指定会话的末条 generation 指标（上下文体积、真实运行模型、末次请求时间戳）
 * 当传入有效 targetModel 时，额外沿历史记录查找该目标模型在本会话最近一次预热时间戳与上下文体积
 */
export function readLatestGeneration(
  conversationId,
  { appDataDir, targetModel = '', historyLimit = 128 } = {}
) {
  if (!isSafeConversationId(conversationId)) return null;
  const dbPath = join(getAntigravityRoot(appDataDir), 'conversations', `${conversationId}.db`);
  const targetNormalized = targetModel ? normalizeModelId(targetModel) : '';
  const queryLimit = targetNormalized
    ? Math.max(5, Math.min(500, Number(historyLimit) || 128))
    : 5;

  let db = null;
  try {
    db = openReadOnlyDb(dbPath);
    if (!db) return null;

    // 向前最多取 5 条（或指定上限）gen_metadata：若末条因异常/取消缺失 stepIndices，向前找最近有效模型调用时间，避免误读刚入库的 USER_INPUT
    const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx DESC LIMIT ?').all(queryLimit);
    const row = rows[0];
    if (!row || !row.data) return null;

    const gen = decodeGenerationMetadata(row.data);
    let lastRequestMs = null;

    const tryStepIndicesTs = (stepIndices) => {
      if (!Array.isArray(stepIndices) || stepIndices.length === 0) return null;
      const targetStepIdx = Math.max(...stepIndices);
      try {
        const stepRow = db.prepare('SELECT metadata FROM steps WHERE idx = ?').get(targetStepIdx);
        return decodeStepTimestampMs(stepRow?.metadata);
      } catch {
        return null;
      }
    };

    lastRequestMs = tryStepIndicesTs(gen.stepIndices);

    if (!lastRequestMs && rows.length > 1) {
      const tsFallbackEnd = Math.min(rows.length, 5);
      for (let i = 1; i < tsFallbackEnd; i++) {
        if (!rows[i]?.data) continue;
        try {
          const prevGen = decodeGenerationMetadata(rows[i].data);
          const prevTs = tryStepIndicesTs(prevGen.stepIndices);
          if (prevTs) {
            lastRequestMs = prevTs;
            break;
          }
        } catch {
          // 跳过单条损坏历史记录
        }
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
      lastRequestMs = statSqliteWatermark(dbPath)?.mtimeMs ?? null;
    }

    const baseResult = {
      conversationId,
      generationIdx: row.idx,
      ...gen,
      lastRequestMs
    };

    if (!targetNormalized) {
      return baseResult;
    }

    let targetModelSeen = false;
    let targetModelLastRequestMs = null;
    let targetModelLastCtxTokens = 0;

    if (gen.normalizedModel === targetNormalized) {
      targetModelSeen = true;
      targetModelLastRequestMs = lastRequestMs;
      targetModelLastCtxTokens = gen.ctxTokens;
    } else {
      for (let i = 1; i < rows.length; i++) {
        if (!rows[i]?.data) continue;
        let prevGen;
        try {
          prevGen = decodeGenerationMetadata(rows[i].data);
        } catch {
          continue;
        }
        if (prevGen.normalizedModel !== targetNormalized) continue;

        targetModelSeen = true;
        targetModelLastCtxTokens = prevGen.ctxTokens;
        let matchedTs = tryStepIndicesTs(prevGen.stepIndices);
        if (!matchedTs) {
          const fallbackEnd = Math.min(rows.length, i + 6);
          for (let j = i + 1; j < fallbackEnd; j++) {
            if (!rows[j]?.data) continue;
            try {
              const olderGen = decodeGenerationMetadata(rows[j].data);
              const olderTs = tryStepIndicesTs(olderGen.stepIndices);
              if (olderTs) {
                matchedTs = olderTs;
                break;
              }
            } catch {
              // 跳过损坏行
            }
          }
        }
        targetModelLastRequestMs = matchedTs;
        break;
      }
    }

    return {
      ...baseResult,
      targetModelSeen,
      targetModelLastRequestMs,
      targetModelLastCtxTokens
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
      isMonitor: false,
      isReadOnlyOrSandboxed: false
    },
    ancestors: [],
    allSwarmWorkers: [],
    activeSwarmWorkers: [],
    activeNonMonitorSwarmWorkers: [],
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

    const cols = getSummaryColumns(db);
    const hasNotFullyIdle = cols.has('not_fully_idle');
    const hasLastModified = cols.has('last_modified_time');
    const selectCols = [
      'conversation_id',
      'agent_name',
      'parent_conversation_id',
      'killed',
      'status',
      hasNotFullyIdle ? 'not_fully_idle' : '0 AS not_fully_idle',
      hasLastModified ? 'last_modified_time' : "'' AS last_modified_time"
    ].join(', ');

    const byIdStmt = db.prepare(`SELECT ${selectCols} FROM conversation_summaries WHERE conversation_id = ?`);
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

    // 合并自定义子代理名称集合，并在 BFS 向下展开时对中间子会话继续增量解析
    const mergedCustom = normalizeCustomNameSet(customSubagentNames) || new Set();
    const resolvedCustomIds = new Set();
    const loadCustomNamesForIds = (ids) => {
      if (typeof resolveCustomSubagentNames !== 'function') return;
      const pending = [];
      for (const id of ids) {
        const clean = String(id || '').trim();
        if (clean && !resolvedCustomIds.has(clean)) {
          resolvedCustomIds.add(clean);
          pending.push(clean);
        }
      }
      if (!pending.length) return;
      const dynamicSet = normalizeCustomNameSet(resolveCustomSubagentNames(pending));
      if (dynamicSet) {
        for (const n of dynamicSet) mergedCustom.add(n);
      }
    };

    loadCustomNamesForIds([conversationId, ...ancestors.map((a) => a.conversationId)]);
    const getCustomSet = () => (mergedCustom.size > 0 ? mergedCustom : null);

    // 实机验证：顶层用户会话 agent_name 恒为 ""；run_workflow 子智能体 parent_conversation_id 为 "" 但 agent_name 非空（如 "self"）
    const isChild = Boolean(immediateParentId || selfAgentName);
    let selfKind = 'root';
    if (isChild) {
      selfKind = immediateParentId && isSwarmWorkerName(selfAgentName, getCustomSet())
        ? 'swarm_worker'
        : 'subagent';
    }
    const isReadOnlyOrSandboxed = isChild && READ_ONLY_OR_SANDBOX_SUBAGENTS.has(selfAgentName.toLowerCase());

    // 单次扫出全部子关系构建内存 parent -> children 映射，避免无 parent_conversation_id 索引时多次全表扫描
    const orderClause = hasLastModified ? ' ORDER BY last_modified_time DESC' : '';
    const allChildRows = db.prepare(
      `SELECT ${selectCols} FROM conversation_summaries WHERE parent_conversation_id != ''${orderClause}`
    ).all();
    const childrenByParent = new Map();
    for (const r of allChildRows) {
      const pid = String(r.parent_conversation_id || '').trim();
      if (!pid) continue;
      if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
      childrenByParent.get(pid).push(r);
    }

    // 向下广度遍历收集全部直接与多层后代（涵盖 worker -> helper、子代理嵌套）
    const allSwarmWorkers = [];
    const allSubagents = [];
    const visitedDown = new Set([conversationId]);
    let frontier = [conversationId];
    for (let depth = 1; depth <= 4 && frontier.length > 0; depth++) {
      // 解析本层所有父节点登记过的自定义子代理名称，防止嵌套自定义子代理被误判为 Swarm worker
      loadCustomNamesForIds(frontier);
      const currentCustomSet = getCustomSet();
      const nextFrontier = [];
      for (const pid of frontier) {
        const rows = childrenByParent.get(pid) || [];
        for (const r of rows) {
          const cid = String(r.conversation_id || '');
          if (!cid || visitedDown.has(cid)) continue;
          visitedDown.add(cid);
          nextFrontier.push(cid);

          const agentName = String(r.agent_name || '').trim();
          const killed = Boolean(r.killed);
          const status = String(r.status || '');
          const notFullyIdle = Boolean(r.not_fully_idle);
          const isRunning = !killed && (status === 'CASCADE_RUN_STATUS_RUNNING' || notFullyIdle);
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

          if (isSwarmWorkerName(agentName, currentCustomSet)) {
            allSwarmWorkers.push(entry);
          } else {
            allSubagents.push(entry);
          }
        }
      }
      frontier = nextFrontier;
    }

    const activeSwarmWorkers = allSwarmWorkers.filter((w) => !w.killed);
    const activeNonMonitorSwarmWorkers = activeSwarmWorkers.filter((w) => !MONITOR_NAME_REGEX.test(w.agentName));
    const activeSubagents = allSubagents.filter((s) => s.isRunning);
    const hasActiveMultiAgent = activeNonMonitorSwarmWorkers.length > 0 || activeSubagents.length > 0;
    const isMonitor = Boolean(isChild && MONITOR_NAME_REGEX.test(selfAgentName));

    // 判定当前会话所在的整棵会话树是否处于活跃 Swarm 状态（支持多层后代遍历）
    let treeHasActiveSwarm = activeNonMonitorSwarmWorkers.length > 0 || (selfKind === 'swarm_worker' && !isMonitor);
    if (!treeHasActiveSwarm && isChild && rootConversationId && rootConversationId !== conversationId) {
      const seenTree = new Set([rootConversationId]);
      let treeFrontier = [rootConversationId];
      for (let d = 1; d <= 4 && treeFrontier.length > 0 && !treeHasActiveSwarm; d++) {
        loadCustomNamesForIds(treeFrontier);
        const currentCustomSet = getCustomSet();
        const nextTree = [];
        for (const pid of treeFrontier) {
          const rows = childrenByParent.get(pid) || [];
          for (const r of rows) {
            const cid = String(r.conversation_id || '');
            if (!cid || seenTree.has(cid)) continue;
            seenTree.add(cid);
            nextTree.push(cid);
            const childAgentName = String(r.agent_name || '').trim();
            if (!r.killed && isSwarmWorkerName(childAgentName, currentCustomSet) && !MONITOR_NAME_REGEX.test(childAgentName)) {
              treeHasActiveSwarm = true;
              break;
            }
          }
          if (treeHasActiveSwarm) break;
        }
        treeFrontier = nextTree;
      }
    }

    return {
      self: {
        conversationId,
        agentName: selfAgentName,
        parentConversationId: immediateParentId,
        rootConversationId,
        isChild,
        kind: selfKind,
        isMonitor,
        isReadOnlyOrSandboxed
      },
      ancestors,
      allSwarmWorkers,
      activeSwarmWorkers,
      activeNonMonitorSwarmWorkers,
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
    runningNonMonitorWorkers: [],
    hasNonMonitorWorker: false,
    hasReviewWorker: false,
    hasReviewForLatestBatch: false,
    latestNonMonitorId: ''
  };
  if (!parentConversationId) return empty;
  const dbPath = join(getAntigravityRoot(appDataDir), 'conversation_summaries.db');
  const customSet = normalizeCustomNameSet(customSubagentNames);
  let db = null;
  try {
    db = openReadOnlyDb(dbPath);
    if (!db) return empty;

    const cols = getSummaryColumns(db);
    const hasNotFullyIdle = cols.has('not_fully_idle');
    const hasLastModified = cols.has('last_modified_time');
    const selectCols = [
      'conversation_id',
      'agent_name',
      'killed',
      'status',
      hasNotFullyIdle ? 'not_fully_idle' : '0 AS not_fully_idle',
      hasLastModified ? 'last_modified_time' : "'' AS last_modified_time"
    ].join(', ');
    const orderClause = hasLastModified ? ' ORDER BY last_modified_time DESC' : '';

    const rows = db.prepare(
      `SELECT ${selectCols} FROM conversation_summaries WHERE parent_conversation_id = ?${orderClause}`
    ).all(parentConversationId);

    const allWorkers = [];
    for (const r of rows) {
      const agentName = String(r.agent_name || '').trim();
      if (!isSwarmWorkerName(agentName, customSet)) continue;
      const killed = Boolean(r.killed);
      const status = String(r.status || '');
      const notFullyIdle = Boolean(r.not_fully_idle);
      const lastModifiedTime = String(r.last_modified_time || '');
      allWorkers.push({
        conversationId: String(r.conversation_id || ''),
        agentName,
        killed,
        status,
        isRunning: !killed && (status === 'CASCADE_RUN_STATUS_RUNNING' || notFullyIdle),
        lastModifiedTime,
        modifiedMs: parseModifiedTimeMs(lastModifiedTime)
      });
    }

    const activeWorkers = allWorkers.filter((w) => !w.killed);
    const nonMonitorWorkers = allWorkers.filter((w) => !MONITOR_NAME_REGEX.test(w.agentName));
    const runningNonMonitorWorkers = nonMonitorWorkers.filter((w) => w.isRunning);
    const hasNonMonitorWorker = nonMonitorWorkers.length > 0;
    const reviewWorkers = allWorkers.filter((w) => /review/i.test(w.agentName));
    const hasReviewWorker = reviewWorkers.length > 0;

    // 区分非 monitor 且非 review 的实施 worker，以支持多阶段批次审查判定
    const implWorkers = nonMonitorWorkers.filter((w) => !/review/i.test(w.agentName));
    const latestImpl = implWorkers[0] || nonMonitorWorkers[0] || null;
    const latestReview = reviewWorkers[0] || null;

    let hasReviewForLatestBatch = false;
    if (hasReviewWorker) {
      if (!latestImpl) {
        hasReviewForLatestBatch = true;
      } else if (latestImpl.modifiedMs > 0 && latestReview.modifiedMs > 0) {
        hasReviewForLatestBatch = latestReview.modifiedMs >= latestImpl.modifiedMs;
      } else {
        hasReviewForLatestBatch = true;
      }
    }

    return {
      allWorkers,
      activeWorkers,
      runningNonMonitorWorkers,
      hasNonMonitorWorker,
      hasReviewWorker,
      hasReviewForLatestBatch,
      latestNonMonitorId: latestImpl ? latestImpl.conversationId : ''
    };
  } catch {
    return empty;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 解析 `swarm(action: "model", name?)` 的目标会话 ID 与真实 agentName
 * - 未传 name 或 name === "coordinator" -> 返回当前调用方自身（含真实 agentName，防 monitor 省略 name 绕过）
 * - worker 显式传入自身名字 -> 返回自身会话 ID
 * - 否则在整棵存活 Swarm 后代树（含二级 helper）中按 agent_name 查找匹配项
 */
export function resolveSwarmTargetMember(
  callerConversationId,
  memberName,
  { appDataDir, customSubagentNames = null, resolveCustomSubagentNames = null } = {}
) {
  const name = String(memberName || '').trim();
  const lower = name.toLowerCase();
  const hierarchy = getConversationHierarchy(callerConversationId, {
    appDataDir,
    customSubagentNames,
    resolveCustomSubagentNames
  });

  if (!name || lower === 'coordinator') {
    return {
      conversationId: callerConversationId || null,
      agentName: hierarchy.self.agentName || 'coordinator',
      isSelf: true
    };
  }

  if (hierarchy.self.agentName && hierarchy.self.agentName.toLowerCase() === lower) {
    return {
      conversationId: callerConversationId || null,
      agentName: hierarchy.self.agentName,
      isSelf: true
    };
  }

  const aliveMatch = hierarchy.activeSwarmWorkers.find((w) => !w.killed && w.agentName.toLowerCase() === lower);
  return {
    conversationId: aliveMatch ? aliveMatch.conversationId : null,
    agentName: aliveMatch ? aliveMatch.agentName : name,
    isSelf: false
  };
}

/**
 * 解析 `swarm(action: "model", name?)` 的目标会话 ID（兼容旧导出签名）
 */
export function resolveSwarmTargetConversationId(parentConversationId, memberName, { appDataDir } = {}) {
  return resolveSwarmTargetMember(parentConversationId, memberName, { appDataDir }).conversationId;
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
 * - 超过 maxStaleHours（默认 24h）未更新的僵尸 RUNNING 记录自动豁免，防止崩溃残留永久阻塞热更
 */
export function hasRunningConversations({ appDataDir, now = Date.now(), maxStaleHours = 24 } = {}) {
  const dbPath = join(getAntigravityRoot(appDataDir), 'conversation_summaries.db');
  if (!existsSync(dbPath)) return false;
  let db = null;
  try {
    db = openReadOnlyDb(dbPath);
    if (!db) return false;
    const cols = getSummaryColumns(db);
    const hasLastModified = cols.has('last_modified_time');
    const selectCols = hasLastModified ? 'conversation_id, last_modified_time' : 'conversation_id';
    const rows = db.prepare(
      `SELECT ${selectCols} FROM conversation_summaries WHERE killed = 0 AND (status = 'CASCADE_RUN_STATUS_RUNNING' OR not_fully_idle = 1)`
    ).all();
    if (!rows.length) return false;
    if (!hasLastModified) return true;

    const staleMs = Math.max(1, Number(maxStaleHours || 24)) * 3600 * 1000;
    return rows.some((r) => {
      const modMs = parseModifiedTimeMs(r.last_modified_time);
      if (modMs <= 0) return true;
      return now - modMs <= staleMs;
    });
  } catch {
    return true;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 读取天工自有 Gemini 5h 与周限额采样（Fail-Open，过期即标记 fresh: false）
 */
export function readQuotaSamples({ quotaSamplesPath, dataDir, appDataDir, freshnessMinutes = 10, now = Date.now() } = {}) {
  const filePath = quotaSamplesPath || getDefaultQuotaSamplesPath({ dataDir, appDataDir });
  if (!filePath || !existsSync(filePath)) {
    return { available: false, path: filePath, fiveHour: null, weekly: null };
  }
  try {
    const rawText = readFileSyncWithRetry(filePath);
    if (rawText === null) {
      return { available: false, path: filePath, fiveHour: null, weekly: null };
    }
    const raw = rawText.replace(/^\uFEFF/, '');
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
