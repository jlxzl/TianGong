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
import { isSafeConversationId, parseWorkspaceUri } from './insights-contract.mjs';
import {
  analyzeQuotaCycle,
  buildQuotaBaselinesAndHealth,
  extractAccountEmailFromId,
  extractBucketIdFromRecord,
  getQuotaPoolKey,
  getQuotaPoolLabel,
  getWindowName,
  hasCheckpointObservation,
  isIdleQuotaCycle,
  toFiniteOrNull
} from './quota-calibration.mjs';
import {
  HOT_RETENTION_DAYS,
  applyLiveQuotaSample,
  buildCycleKey,
  quotaSampleFraction,
  queryActiveQuotaFromStore,
  queryQuotaHistoryFromStore,
  readByokStateFromStore,
  readQuotaCycleDetailFromStore
} from './quota-store.mjs';
import {
  detectHostByokConfig,
  getByokStateJsonPath,
  normalizeByokState,
  readByokStateJsonFile
} from './host-byok.mjs';

export const BUILTIN_SUBAGENT_NAMES = Object.freeze(new Set([
  'research',
  'browser',
  'self',
  'image-generator'
]));

export const DESKTOP_SUBAGENT_NAMES = Object.freeze(new Set([
  'desktop',
  'tiangong:desktop',
  'tiangong-desktop:desktop'
]));

export const READ_ONLY_OR_SANDBOX_SUBAGENTS = Object.freeze(new Set([
  'research',
  'browser',
  ...DESKTOP_SUBAGENT_NAMES,
  'image-generator'
]));

export const MONITOR_NAME_REGEX = /^(?:swarm[-_])?monitor(?:[-_]?\d+)?$/i;

export const NARRATOR_NAME_REGEX = /^(?:swarm[-_])?narrator(?:[-_]?\d+)?$/i;

const AUTOMATION_SOURCE_REGEX = /(?:^|[^a-z])(?:automation|scheduled|schedule|cron)(?:$|[^a-z])/i;
const AUTOMATION_EXACT_TAGS = Object.freeze(new Set([
  'automation',
  'scheduled',
  'scheduled-automation',
  'schedule',
  'cron'
]));

export function isAutomationSourceString(raw) {
  const clean = String(raw || '').trim();
  if (!clean) return false;
  return AUTOMATION_SOURCE_REGEX.test(clean);
}

export function hasAutomationTag(tags) {
  if (!Array.isArray(tags) || tags.length === 0) return false;
  for (const tag of tags) {
    const clean = String(tag || '').trim().toLowerCase();
    if (clean && AUTOMATION_EXACT_TAGS.has(clean)) return true;
  }
  return false;
}

export function isAutomationHookPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.isAutomation === true || payload.isScheduledAutomation === true) return true;
  for (const field of ['source', 'conversationSource', 'triggerSource', 'origin']) {
    if (isAutomationSourceString(payload[field])) return true;
  }
  if (hasAutomationTag(payload.tags)) return true;
  if (hasAutomationTag(payload.metadata?.tags)) return true;
  if (hasAutomationTag(payload.annotations?.tags)) return true;
  return false;
}

function hasAutomationTagInAnnotationFile(conversationId, appDataDir) {
  if (!isSafeConversationId(conversationId)) return false;
  try {
    const pbPath = join(getAntigravityRoot(appDataDir), 'annotations', `${conversationId}.pb`);
    if (!existsSync(pbPath)) return false;
    const st = statSync(pbPath);
    if (!st.isFile() || st.size <= 0 || st.size > 64 * 1024) return false;
    const buf = readFileSyncWithRetry(pbPath, { encoding: null });
    if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
    const fields = decodeFields(buf);
    for (const values of fields.values()) {
      if (!Array.isArray(values)) continue;
      for (const val of values) {
        if (!Buffer.isBuffer(val) || val.length === 0 || val.length > 64) continue;
        const text = val.toString('utf8').trim().toLowerCase();
        if (AUTOMATION_EXACT_TAGS.has(text)) return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * 判定 Swarm 成员名是否属于官方系统观察角色（monitor 看门狗 / narrator 叙事观察员）
 */
export function isSwarmSystemRoleName(agentName) {
  const name = String(agentName || '').trim();
  if (!name) return false;
  return MONITOR_NAME_REGEX.test(name) || NARRATOR_NAME_REGEX.test(name);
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

/**
 * 以单条只读 SQLite 连接包裹对同一会话库的多次查询，统一关闭句柄避免重复开关库
 */
export function withConversationReadOnlyDb(conversationId, appDataDir, fn) {
  if (!isSafeConversationId(conversationId) || typeof fn !== 'function') return fn(null);
  const dbPath = join(getAntigravityRoot(appDataDir), 'conversations', `${conversationId}.db`);
  let db = null;
  try {
    try {
      db = openReadOnlyDb(dbPath);
    } catch {
      db = null;
    }
    return fn(db);
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

function getTableColumns(db, tableName, onIncomplete) {
  const cols = new Set();
  try {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all();
    for (const r of rows) {
      if (r?.name) cols.add(String(r.name).toLowerCase());
    }
  } catch {
    onIncomplete?.();
  }
  return cols;
}

function getSummaryColumns(db) {
  return getTableColumns(db, 'conversation_summaries');
}

function hasConversationParentsTable(db) {
  const parentCols = getTableColumns(db, 'conversation_parents');
  return parentCols.has('parent_id') && parentCols.has('conversation_id');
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
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) ? n : 0;
  }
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
 * 解码 conversation_summaries.raw_summary 中记录的分叉源会话 ID（field 24）
 */
export function decodeSummaryForkParentId(rawSummaryBytes, selfConversationId = '') {
  if (!rawSummaryBytes) return '';
  try {
    const f = decodeFields(rawSummaryBytes);
    const parentId = stringField(f, 24).trim();
    if (!parentId) return '';
    if (selfConversationId && parentId === selfConversationId) return '';
    return parentId;
  } catch {
    return '';
  }
}

const EMPTY_WORKFLOW_ORIGIN = Object.freeze({
  isWorkflowAgent: false,
  workflowParentId: '',
  workflowStepIndex: null,
  workflowRole: '',
  parentConversationId: '',
  rootConversationId: '',
  agentName: ''
});

function safeNestedFields(fields, fieldNumber) {
  try {
    return nestedFields(fields, fieldNumber);
  } catch {
    return new Map();
  }
}

function decodeTrajectoryMetadataFields(metaFields, selfConversationId = '') {
  if (!metaFields || metaFields.size === 0) return EMPTY_WORKFLOW_ORIGIN;
  const selfId = String(selfConversationId || '').trim();
  const agentName = stringField(safeNestedFields(metaFields, 4), 1).trim();
  const rawDirectParent = stringField(metaFields, 5).trim();
  const directParentId =
    rawDirectParent && rawDirectParent !== selfId && isSafeConversationId(rawDirectParent)
      ? rawDirectParent
      : '';
  const rawRoot = stringField(metaFields, 6).trim();
  const rootConversationId = rawRoot && isSafeConversationId(rawRoot) ? rawRoot : '';

  let isWorkflowAgent = false;
  let workflowParentId = '';
  let workflowStepIndex = null;
  let workflowRole = '';

  const originMsg = safeNestedFields(metaFields, 12);
  // field 12 为联合体：f1 为 run_workflow 派生来源，f2 为定时自动化（严禁误判定时自动化为工作流子代理）
  if (originMsg && originMsg.size > 0 && !originMsg.has(2)) {
    const wfMsg = safeNestedFields(originMsg, 1);
    const rawWfParent = stringField(wfMsg, 1).trim();
    if (rawWfParent && rawWfParent !== selfId && isSafeConversationId(rawWfParent)) {
      isWorkflowAgent = true;
      workflowParentId = rawWfParent;
      const rawStep = firstField(wfMsg, 2, null);
      if (typeof rawStep === 'number' && Number.isFinite(rawStep) && rawStep >= 0) {
        workflowStepIndex = Math.trunc(rawStep);
      }
      workflowRole = stringField(wfMsg, 4).trim();
    }
  }

  return {
    isWorkflowAgent,
    workflowParentId,
    workflowStepIndex,
    workflowRole,
    parentConversationId: workflowParentId || directParentId,
    rootConversationId,
    agentName
  };
}

/**
 * 解码 conversation_summaries.raw_summary（field 17）中记录的 run_workflow 工作流子代理溯源信息
 * 实机核验：工作流子代理 parent_conversation_id=""、nesting_depth=0、agent_name="self"，
 * 真实父子关系与 role 写在 raw_summary.f17.f12.f1（f1=父会话ID, f2=stepIndex, f4=role）
 */
export function decodeSummaryWorkflowOrigin(rawSummaryBytes, selfConversationId = '') {
  if (!rawSummaryBytes) return EMPTY_WORKFLOW_ORIGIN;
  try {
    const f = decodeFields(rawSummaryBytes);
    const meta = nestedFields(f, 17);
    if (!meta || meta.size === 0) return EMPTY_WORKFLOW_ORIGIN;
    return decodeTrajectoryMetadataFields(meta, selfConversationId);
  } catch {
    return EMPTY_WORKFLOW_ORIGIN;
  }
}

/**
 * 从单会话 conversations/<id>.db 的 trajectory_metadata_blob 读取父子/工作流溯源（用于首轮尚未落入 conversation_summaries.db 的竞态回退）
 */
export function readConversationTrajectoryOrigin(conversationId, { appDataDir } = {}) {
  if (!isSafeConversationId(conversationId)) return EMPTY_WORKFLOW_ORIGIN;
  const dbPath = join(getAntigravityRoot(appDataDir), 'conversations', `${conversationId}.db`);
  let db = null;
  try {
    db = openReadOnlyDb(dbPath);
    if (!db) return EMPTY_WORKFLOW_ORIGIN;
    for (const tableName of ['trajectory_metadata_blob', 'trajectory_metadata']) {
      try {
        const cols = getTableColumns(db, tableName);
        if (!cols.has('data')) continue;
        const row = db.prepare(`SELECT data FROM ${tableName} LIMIT 1`).get();
        if (!row?.data) continue;
        const origin = decodeTrajectoryMetadataFields(decodeFields(row.data), conversationId);
        if (origin.isWorkflowAgent || origin.parentConversationId || origin.agentName || origin.rootConversationId) {
          return origin;
        }
      } catch {
        // 单表损坏或字段截断时继续尝试备表
      }
    }
    return EMPTY_WORKFLOW_ORIGIN;
  } catch {
    return EMPTY_WORKFLOW_ORIGIN;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 解码父会话 run_workflow 步骤（step_type=132, field 140.f2.f3.f10[].f4）中记录的工作流子代理清单
 */
export function decodeWorkflowStepAgents(stepPayloadBytes) {
  if (!stepPayloadBytes) return [];
  try {
    const f = decodeFields(stepPayloadBytes);
    // 仅识别工具名明确为 run_workflow 的步骤，严禁误把 manage_subagents / invoke_subagent 或匿名卡片步骤当作工作流派生
    const toolName = stringField(safeNestedFields(safeNestedFields(f, 5), 4), 2).trim().toLowerCase();
    if (toolName !== 'run_workflow') return [];
    const f140 = nestedFields(f, 140);
    if (!f140 || f140.size === 0) return [];
    const f2 = nestedFields(f140, 2);
    const f3 = nestedFields(f2, 3);
    if (!f3 || f3.size === 0) return [];
    const out = [];
    const seen = new Set();
    for (const item of repeatedNestedFields(f3, 10)) {
      const agentMsg = nestedFields(item, 4);
      if (!agentMsg || agentMsg.size === 0) continue;
      const cid = stringField(agentMsg, 1).trim();
      if (!cid || !isSafeConversationId(cid) || seen.has(cid)) continue;
      seen.add(cid);
      out.push({
        conversationId: cid,
        role: stringField(agentMsg, 2).trim(),
        typeName: stringField(agentMsg, 3).trim()
      });
    }
    return out;
  } catch {
    return [];
  }
}

const MAX_WORKFLOW_STEP_PAYLOAD_BYTES = 4 * 1024 * 1024;

/**
 * 从父会话 conversations/<parentId>.db 的 run_workflow 步骤提取已派生工作流子代理列表（Fail-Open）
 */
export function readWorkflowChildrenFromParentSteps(parentConversationId, { appDataDir } = {}) {
  if (!isSafeConversationId(parentConversationId)) return [];
  const dbPath = join(getAntigravityRoot(appDataDir), 'conversations', `${parentConversationId}.db`);
  let db = null;
  try {
    db = openReadOnlyDb(dbPath);
    if (!db) return [];
    const cols = getTableColumns(db, 'steps');
    if (!cols.has('idx') || !cols.has('step_payload')) return [];
    const hasStepType = cols.has('step_type');
    const hasStatus = cols.has('status');
    const whereClause = hasStepType
      ? `WHERE (step_type = 132 OR step_type = '132' OR step_type = 'CORTEX_STEP_TYPE_GENERIC') AND step_payload IS NOT NULL AND length(step_payload) <= ${MAX_WORKFLOW_STEP_PAYLOAD_BYTES}`
      : `WHERE step_payload IS NOT NULL AND length(step_payload) <= ${MAX_WORKFLOW_STEP_PAYLOAD_BYTES}`;
    const statusExpr = hasStatus ? 'status' : "'' AS status";
    const rows = db.prepare(
      `SELECT idx, ${statusExpr}, step_payload FROM steps ${whereClause} ORDER BY idx ASC`
    ).all();
    const out = [];
    const seen = new Set();
    for (const r of rows) {
      if (!r?.step_payload) continue;
      const agents = decodeWorkflowStepAgents(r.step_payload);
      if (agents.length === 0) continue;
      const stepIndex = Number.isInteger(Number(r.idx)) ? Math.trunc(Number(r.idx)) : null;
      const stepStatus = String(r.status ?? '');
      for (const a of agents) {
        if (a.conversationId === parentConversationId || seen.has(a.conversationId)) continue;
        seen.add(a.conversationId);
        out.push({
          conversationId: a.conversationId,
          parentConversationId,
          stepIndex,
          stepStatus,
          role: a.role,
          typeName: a.typeName || 'self'
        });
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
 * 定向查询挂在指定父会话集合下的工作流子代理摘要行（避免全表解码：仅筛选 parent_conversation_id='' 且 agent_name!='' 的极小候选集）
 */
function queryWorkflowChildSummaryRows(db, cols, selectSql, parentIds) {
  if (!db || !cols?.has('raw_summary') || !cols?.has('agent_name') || !cols?.has('parent_conversation_id')) {
    return [];
  }
  const cleanParents = [...new Set((parentIds || []).map((id) => String(id || '').trim()).filter(Boolean))];
  if (cleanParents.length === 0) return [];
  const parentSet = new Set(cleanParents);

  try {
    const matched = [];
    const seenCids = new Set();
    // 大批父会话只扫一遍候选摘要，再用集合匹配。单会话保留原有的字节预筛。
    const narrow = cleanParents.length <= 4;
    const clause = narrow ? ` AND (${cleanParents.map(() => 'instr(raw_summary, ?) > 0').join(' OR ')})` : '';
    const rows = db.prepare(
      `SELECT ${selectSql} FROM conversation_summaries WHERE (parent_conversation_id IS NULL OR parent_conversation_id = '') AND agent_name IS NOT NULL AND agent_name != '' AND raw_summary IS NOT NULL${clause}`
    ).iterate(...(narrow ? cleanParents.map(id => Buffer.from(id)) : []));
    for (const r of rows) {
      const cid = String(r?.conversation_id || '').trim();
      if (!cid || seenCids.has(cid) || !r?.raw_summary) continue;
      const origin = decodeSummaryWorkflowOrigin(r.raw_summary, cid);
      if (origin.isWorkflowAgent && parentSet.has(origin.workflowParentId)) {
        seenCids.add(cid);
        matched.push({ row: r, origin });
      }
    }
    return matched;
  } catch {
    return [];
  }
}

/**
 * 解码 steps.step_payload 中的会话分叉系统提示（step_type=101, field 114, field 114.3 === 'fork_notice'）
 */
export function decodeForkNoticeStep(stepPayloadBytes) {
  const empty = {
    isForkNotice: false,
    tag: '',
    title: '',
    summary: '',
    rawText: ''
  };
  if (!stepPayloadBytes) return empty;
  try {
    const f = decodeFields(stepPayloadBytes);
    const sysMsg = nestedFields(f, 114);
    if (!sysMsg || sysMsg.size === 0) return empty;
    const rawText = stringField(sysMsg, 1).trim();
    const displayObj = nestedFields(sysMsg, 2);
    const title = stringField(displayObj, 1).trim();
    const summary = stringField(displayObj, 2).trim();
    const tag = stringField(sysMsg, 3).trim();
    const isForkNotice = (
      tag === 'fork_notice' ||
      rawText.includes('<fork_notice>') ||
      /^Conversation Forked$/i.test(title)
    );
    if (!isForkNotice) return empty;
    return {
      isForkNotice: true,
      tag: tag || 'fork_notice',
      title: title || 'Conversation Forked',
      summary,
      rawText
    };
  } catch {
    return empty;
  }
}

const EMPTY_FORK_INFO = Object.freeze({
  isForked: false,
  forkParentConversationId: '',
  inheritedCutoffStepIdx: -1,
  forkNoticeStepIndex: null,
  forkCreatedMs: null,
  references: Object.freeze([])
});

/**
 * 读取指定会话的 Conversation Forking 分叉元信息（自动过滤同会话 /compact 自引用，支持级联分叉取最大截断点）
 */
function readConversationForkInfoFromDb(db, conversationId, onIncomplete) {
  if (!db) {
    onIncomplete?.();
    return { ...EMPTY_FORK_INFO, references: [] };
  }
  try {
    const refCols = getTableColumns(db, 'parent_references', onIncomplete);
    if (!refCols.has('data')) {
      return { ...EMPTY_FORK_INFO, references: [] };
    }

    const refRows = refCols.has('idx')
      ? db.prepare('SELECT idx, data FROM parent_references ORDER BY idx ASC').all()
      : db.prepare('SELECT rowid AS idx, data FROM parent_references ORDER BY rowid ASC').all();

    if (!refRows || refRows.length === 0) {
      return { ...EMPTY_FORK_INFO, references: [] };
    }

    const references = [];
    for (const row of refRows) {
      if (!row || !row.data) continue;
      try {
        const f = decodeFields(row.data);
        const parentCascadeId = stringField(f, 6).trim();
        // 严禁把同会话 /compact 产生的自引用（field 6 === 自身会话 ID）误判为跨会话分叉
        if (!parentCascadeId || parentCascadeId === conversationId) continue;
        const parentTrajectoryId = stringField(f, 1).trim();
        const rawForkStep = firstField(f, 2, null);
        const forkAtStepIndex = (typeof rawForkStep === 'number' && Number.isFinite(rawForkStep) && rawForkStep >= 0)
          ? Math.trunc(rawForkStep)
          : -1;
        const parentTrajectoryType = Number(firstField(f, 3, 0)) || 0;
        const forkStepType = Number(firstField(f, 4, 0)) || 0;
        const refKind = Number(firstField(f, 5, 0)) || 0;
        references.push({
          idx: Number(row.idx) || 0,
          parentCascadeId,
          parentTrajectoryId,
          forkAtStepIndex,
          parentTrajectoryType,
          forkStepType,
          refKind
        });
      } catch {
        onIncomplete?.();
      }
    }

    if (references.length === 0) {
      return { ...EMPTY_FORK_INFO, references: [] };
    }

    let inheritedCutoffStepIdx = -1;
    let directRef = references[references.length - 1];
    for (const ref of references) {
      if (ref.forkAtStepIndex > inheritedCutoffStepIdx) {
        inheritedCutoffStepIdx = ref.forkAtStepIndex;
        directRef = ref;
      } else if (ref.forkAtStepIndex === inheritedCutoffStepIdx && ref.idx >= (directRef?.idx ?? -1)) {
        directRef = ref;
      }
    }

    let forkCreatedMs = null;
    try {
      const metaCols = getTableColumns(db, 'trajectory_metadata', onIncomplete);
      if (metaCols.has('data')) {
        const metaRow = db.prepare('SELECT data FROM trajectory_metadata LIMIT 1').get();
        if (metaRow?.data) {
          const mf = decodeFields(metaRow.data);
          const createdTs = timestampMs(firstField(mf, 2));
          if (typeof createdTs === 'number' && Number.isFinite(createdTs) && createdTs > 0) {
            forkCreatedMs = createdTs;
          }
        }
      }
    } catch {
      onIncomplete?.();
    }

    let forkNoticeStepIndex = null;
    try {
      const stepCols = getTableColumns(db, 'steps', onIncomplete);
      if (stepCols.has('idx') && stepCols.has('step_payload')) {
        const minIdx = Math.max(0, inheritedCutoffStepIdx);
        const maxIdx = inheritedCutoffStepIdx >= 0 ? inheritedCutoffStepIdx + 8 : 8;
        const typeExpr = stepCols.has('step_type') ? 'step_type' : "'' AS step_type";
        const metaExpr = stepCols.has('metadata') ? 'metadata' : 'NULL AS metadata';
        const candidateSteps = db
          .prepare(`SELECT idx, ${typeExpr}, ${metaExpr}, step_payload FROM steps WHERE idx >= ? AND idx <= ? ORDER BY idx ASC`)
          .all(minIdx, maxIdx);
        // 级联分叉时，inheritedCutoffStepIdx 处可能是父分叉遗留的旧 fork_notice，优先匹配 idx > inheritedCutoffStepIdx 的本分支新 fork_notice
        let fallbackMatch = null;
        for (const st of candidateSteps) {
          const stType = String(st?.step_type ?? '');
          if (stType && stType !== '101' && !/SYSTEM_MESSAGE/i.test(stType)) continue;
          const decoded = decodeForkNoticeStep(st?.step_payload);
          if (!decoded.isForkNotice) continue;
          const idxNum = Number(st.idx);
          if (inheritedCutoffStepIdx < 0 || idxNum > inheritedCutoffStepIdx) {
            forkNoticeStepIndex = idxNum;
            if (!forkCreatedMs && st.metadata) {
              const timings = decodeStepTimings(st.metadata);
              const noticeTs = timings.createdMs || timings.viewableMs || timings.completedMs || null;
              if (noticeTs && noticeTs > 0) forkCreatedMs = noticeTs;
            }
            break;
          }
          if (!fallbackMatch) {
            fallbackMatch = { idxNum, metadata: st.metadata };
          }
        }
        if (forkNoticeStepIndex === null && fallbackMatch) {
          forkNoticeStepIndex = fallbackMatch.idxNum;
          if (!forkCreatedMs && fallbackMatch.metadata) {
            const timings = decodeStepTimings(fallbackMatch.metadata);
            const noticeTs = timings.createdMs || timings.viewableMs || timings.completedMs || null;
            if (noticeTs && noticeTs > 0) forkCreatedMs = noticeTs;
          }
        }
      }
    } catch {
      onIncomplete?.();
    }

    return {
      isForked: true,
      forkParentConversationId: directRef?.parentCascadeId || '',
      inheritedCutoffStepIdx,
      forkNoticeStepIndex,
      forkCreatedMs,
      references
    };
  } catch {
    onIncomplete?.();
    return { ...EMPTY_FORK_INFO, references: [] };
  }
}

export function readConversationForkInfo(conversationId, { appDataDir, onIncomplete, db = null } = {}) {
  if (!isSafeConversationId(conversationId)) {
    return { ...EMPTY_FORK_INFO, references: [] };
  }
  if (db) return readConversationForkInfoFromDb(db, conversationId, onIncomplete);
  const dbPath = join(getAntigravityRoot(appDataDir), 'conversations', `${conversationId}.db`);
  let ownedDb = null;
  try {
    ownedDb = openReadOnlyDb(dbPath);
    return readConversationForkInfoFromDb(ownedDb, conversationId, onIncomplete);
  } catch {
    onIncomplete?.();
    return { ...EMPTY_FORK_INFO, references: [] };
  } finally {
    try { ownedDb?.close(); } catch { /* noop */ }
  }
}

/**
 * 判定单条 stepIndex 是否属于分叉前从父会话继承的历史步骤（不重复计费）
 */
export function isInheritedStepIndex(stepIndex, forkInfo) {
  if (!forkInfo || !forkInfo.isForked) return false;
  const cutoff = Number.isInteger(forkInfo.inheritedCutoffStepIdx) ? forkInfo.inheritedCutoffStepIdx : -1;
  if (cutoff < 0) return false;
  const idx = Number(stepIndex);
  return Number.isFinite(idx) && idx <= cutoff;
}

/**
 * 判定单条 gen_metadata 是否属于分叉前从父会话原样复制的历史调用（不重复计费与校准）
 */
export function isInheritedGeneration(gen, forkInfo, { rowTs = 0 } = {}) {
  if (!forkInfo || !forkInfo.isForked) return false;
  const cutoff = Number.isInteger(forkInfo.inheritedCutoffStepIdx) ? forkInfo.inheritedCutoffStepIdx : -1;
  const stepIndices = Array.isArray(gen?.stepIndices) ? gen.stepIndices : [];
  if (stepIndices.length > 0 && cutoff >= 0) {
    let maxStep = -Infinity;
    for (const s of stepIndices) {
      const n = Number(s);
      if (Number.isFinite(n) && n > maxStep) maxStep = n;
    }
    if (Number.isFinite(maxStep)) {
      return maxStep <= cutoff;
    }
  }
  const ts = Number(rowTs || 0);
  const createdMs = Number(forkInfo.forkCreatedMs || 0);
  if (ts > 0 && createdMs > 0) {
    return ts < createdMs;
  }
  return false;
}

/**
 * 判定一条 conversation_summaries 记录是否属于顶层分叉会话（而非子代理或 Swarm worker）
 * 实机核验：
 * - 常规持久化分叉：parent_conversation_id="", nesting_depth=0, agent_name="", raw_summary field 24 非空
 * - 侧边/临时分叉（trajectory_type=22）：同样 parent_conversation_id="", nesting_depth=0, agent_name=""，但可能写入 conversation_parents
 */
function isTopLevelForkSummaryRow(row, { appDataDir, forkCheckCache = null, checkDbIfAmbiguous = false } = {}) {
  if (!row) return false;
  const cid = String(row.conversation_id || '').trim();
  const directParent = String(row.parent_conversation_id || '').trim();
  const agentName = String(row.agent_name || '').trim();
  const nestingDepth = Math.max(0, Number(row.nesting_depth) || 0);
  if (directParent || agentName || nestingDepth > 0) return false;

  const rawForkParent = decodeSummaryForkParentId(row.raw_summary, cid);
  if (rawForkParent) return true;

  const trajType = Number(row.trajectory_type) || 0;
  if (trajType === 22) return true;

  if (checkDbIfAmbiguous && cid) {
    if (forkCheckCache && forkCheckCache.has(cid)) {
      return forkCheckCache.get(cid);
    }
    const isFork = Boolean(readConversationForkInfo(cid, { appDataDir }).isForked);
    if (forkCheckCache) forkCheckCache.set(cid, isFork);
    return isFork;
  }
  return false;
}

const SUMMARY_IN_CHUNK_SIZE = 400;

function buildSummarySelectSql(cols) {
  const colExpr = (name, fallbackSql) => (cols.has(name) ? name : `${fallbackSql} AS ${name}`);
  return [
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
    colExpr('group_id', "''"),
    colExpr('raw_summary', 'NULL'),
    colExpr('trajectory_type', '0')
  ].join(', ');
}

function enrichAndFormatSummaryRows(
  db,
  rows,
  { hasParentsTable = false, preloadedParentMap = null, preloadedWorkflowMap = null, appDataDir = undefined, forkCheckCache = null } = {}
) {
  const parentFallbackById = preloadedParentMap ? new Map(preloadedParentMap) : new Map();
  const localForkCache = forkCheckCache || new Map();
  const rowById = new Map();
  const forkParentById = new Map();
  const workflowOriginById = new Map();

  for (const r of rows) {
    const cid = String(r?.conversation_id || '').trim();
    if (!cid) continue;
    rowById.set(cid, r);
    const forkParent = decodeSummaryForkParentId(r.raw_summary, cid);
    if (forkParent) forkParentById.set(cid, forkParent);
    const decodedWf = decodeSummaryWorkflowOrigin(r.raw_summary, cid);
    const preWf = preloadedWorkflowMap?.get(cid) || null;
    const hasDirectParent = Boolean(String(r.parent_conversation_id || '').trim());
    if (decodedWf.isWorkflowAgent) {
      workflowOriginById.set(cid, {
        isWorkflowAgent: true,
        workflowParentId: decodedWf.workflowParentId,
        workflowStepIndex: decodedWf.workflowStepIndex ?? preWf?.workflowStepIndex ?? null,
        workflowRole: decodedWf.workflowRole || preWf?.workflowRole || ''
      });
    } else if (!hasDirectParent && preWf?.isWorkflowAgent && preWf.workflowParentId) {
      workflowOriginById.set(cid, {
        isWorkflowAgent: true,
        workflowParentId: preWf.workflowParentId,
        workflowStepIndex: preWf.workflowStepIndex ?? null,
        workflowRole: preWf.workflowRole || ''
      });
    }
  }

  if (hasParentsTable && rows.length > 0) {
    const missingParentIds = [];
    const missingSeen = new Set();
    for (const r of rows) {
      const cid = String(r?.conversation_id || '').trim();
      const directParent = String(r?.parent_conversation_id || '').trim();
      if (!cid || directParent || workflowOriginById.has(cid) || parentFallbackById.has(cid) || missingSeen.has(cid)) continue;
      // 已知为顶层分叉会话时，不从 conversation_parents 回填 parentConversationId
      if (isTopLevelForkSummaryRow(r, { appDataDir, forkCheckCache: localForkCache, checkDbIfAmbiguous: false })) {
        continue;
      }
      missingSeen.add(cid);
      missingParentIds.push(cid);
    }
    if (missingParentIds.length > 0) {
      try {
        for (let i = 0; i < missingParentIds.length; i += SUMMARY_IN_CHUNK_SIZE) {
          const chunk = missingParentIds.slice(i, i + SUMMARY_IN_CHUNK_SIZE);
          const placeholders = chunk.map(() => '?').join(', ');
          const relRows = db
            .prepare(`SELECT conversation_id, parent_id FROM conversation_parents WHERE conversation_id IN (${placeholders})`)
            .all(...chunk);
          for (const rel of relRows) {
            const cid = String(rel?.conversation_id || '').trim();
            const pid = String(rel?.parent_id || '').trim();
            if (!cid || !pid || parentFallbackById.has(cid)) continue;
            const targetRow = rowById.get(cid);
            if (isTopLevelForkSummaryRow(targetRow, { appDataDir, forkCheckCache: localForkCache, checkDbIfAmbiguous: true })) {
              continue;
            }
            parentFallbackById.set(cid, pid);
          }
        }
      } catch {
        // 忽略关联表异常
      }
    }
  }

  const out = [];
  for (const r of rows) {
    const conversationId = String(r?.conversation_id || '').trim();
    if (!conversationId) continue;
    const lastModifiedTime = String(r.last_modified_time ?? '');
    const lastUserInputTime = String(r.last_user_input_time ?? '');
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
    const directParent = String(r.parent_conversation_id || '').trim();
    const wfOrigin = workflowOriginById.get(conversationId) || null;
    const isTopFork = !directParent && !wfOrigin?.isWorkflowAgent && isTopLevelForkSummaryRow(r, {
      appDataDir,
      forkCheckCache: localForkCache,
      checkDbIfAmbiguous: parentFallbackById.has(conversationId)
    });
    const parentConversationId = directParent || (wfOrigin?.workflowParentId || '') || (isTopFork ? '' : (parentFallbackById.get(conversationId) || ''));
    const forkParentConversationId = forkParentById.get(conversationId) || '';

    out.push({
      conversationId,
      title: String(r.title || '').trim(),
      preview: String(r.preview || '').trim(),
      stepCount: Math.max(0, Number(r.step_count) || 0),
      lastModifiedTime,
      lastModifiedMs: parseModifiedTimeMs(r.last_modified_time),
      workspaceUris,
      workspaces,
      status,
      source: String(r.source || ''),
      projectId: String(r.project_id || ''),
      agentName: String(r.agent_name || '').trim(),
      parentConversationId,
      forkParentConversationId,
      isForked: Boolean(forkParentConversationId || isTopFork),
      isWorkflowAgent: Boolean(wfOrigin?.isWorkflowAgent),
      workflowStepIndex: wfOrigin?.isWorkflowAgent ? (wfOrigin.workflowStepIndex ?? null) : null,
      workflowRole: wfOrigin?.isWorkflowAgent ? (wfOrigin.workflowRole || '') : '',
      nestingDepth: Math.max(0, Number(r.nesting_depth) || (wfOrigin?.isWorkflowAgent ? 1 : 0)),
      notFullyIdle,
      killed,
      isRunning: !killed && (status === 'CASCADE_RUN_STATUS_RUNNING' || notFullyIdle),
      lastUserInputTime,
      lastUserInputMs: parseModifiedTimeMs(r.last_user_input_time),
      lastUserInputStepIndex,
      groupId: String(r.group_id || '')
    });
  }
  return out;
}

/**
 * 只读读取全局会话摘要列表（按 last_modified_time 降序，自动兼容缺列历史表结构与 Fail-Open）
 * 支持可选 conversationIds 定点批量查询与 sinceModifiedMs 索引时间窗口过滤
 */
export function readConversationSummaries({ appDataDir, limit, conversationIds = null, sinceModifiedMs = null } = {}) {
  const dbPath = join(getAntigravityRoot(appDataDir), 'conversation_summaries.db');
  let db = null;
  try {
    db = openReadOnlyDb(dbPath);
    if (!db) return [];

    const cols = getSummaryColumns(db);
    if (!cols.has('conversation_id')) return [];

    const selectSql = buildSummarySelectSql(cols);
    const hasLastModified = cols.has('last_modified_time');
    const orderClause = hasLastModified ? ' ORDER BY last_modified_time DESC' : '';
    const numLimit = (
      limit !== null &&
      limit !== undefined &&
      typeof limit !== 'boolean' &&
      !(typeof limit === 'string' && limit.trim() === '')
    ) ? Number(limit) : NaN;
    const safeLimit = Number.isFinite(numLimit) && numLimit > 0
      ? Math.min(10000, Math.floor(numLimit))
      : 0;

    const effectiveSinceMs = (
      typeof sinceModifiedMs === 'number' &&
      Number.isFinite(sinceModifiedMs) &&
      sinceModifiedMs > 0
    ) ? sinceModifiedMs : 0;

    let rows = [];
    if (Array.isArray(conversationIds)) {
      const cleanIds = [...new Set(conversationIds.map((id) => String(id || '').trim()).filter(Boolean))];
      if (cleanIds.length === 0) return [];
      for (let i = 0; i < cleanIds.length; i += SUMMARY_IN_CHUNK_SIZE) {
        const chunk = cleanIds.slice(i, i + SUMMARY_IN_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');
        const chunkRows = db
          .prepare(`SELECT ${selectSql} FROM conversation_summaries WHERE conversation_id IN (${placeholders})`)
          .all(...chunk);
        rows.push(...chunkRows);
      }
      if (hasLastModified) {
        rows.sort((a, b) => parseModifiedTimeMs(b.last_modified_time) - parseModifiedTimeMs(a.last_modified_time));
      }
      if (effectiveSinceMs > 0 && hasLastModified) {
        rows = rows.filter((r) => {
          const ms = parseModifiedTimeMs(r.last_modified_time);
          return ms === 0 || ms >= effectiveSinceMs;
        });
      }
      if (safeLimit > 0 && rows.length > safeLimit) {
        rows = rows.slice(0, safeLimit);
      }
    } else if (effectiveSinceMs > 0 && hasLastModified) {
      // 两次 O(log N) 极值探测列实际存储类型，支持纯文本、纯数值、TEXT affinity 数字文本与混合存储且防止负时区偏移漏行
      const minRow = db
        .prepare("SELECT typeof(last_modified_time) AS t, last_modified_time AS v FROM conversation_summaries WHERE last_modified_time IS NOT NULL AND last_modified_time != '' ORDER BY last_modified_time ASC LIMIT 1")
        .get();
      const maxRow = db
        .prepare("SELECT typeof(last_modified_time) AS t, last_modified_time AS v FROM conversation_summaries WHERE last_modified_time IS NOT NULL AND last_modified_time != '' ORDER BY last_modified_time DESC LIMIT 1")
        .get();
      const minType = minRow?.t;
      const maxType = maxRow?.t;

      const isNumericType = (t) => t === 'integer' || t === 'real';
      const ISO_DATE_PREFIX_RE = /^\d{4}-/;
      const numFloor = Math.max(0, effectiveSinceMs - 60_000);
      const textFloor = new Date(Math.max(0, effectiveSinceMs - 24 * 3600 * 1000)).toISOString().replace('T', ' ');
      const numericTextSql =
        `SELECT ${selectSql} FROM conversation_summaries WHERE last_modified_time >= '' AND last_modified_time NOT LIKE '____-%' AND CAST(last_modified_time AS REAL) >= ?`;

      const rawRows = [];
      const seenIds = new Set();
      const appendUnique = (list) => {
        for (const r of list) {
          const cid = String(r?.conversation_id || '').trim();
          if (cid && !seenIds.has(cid)) {
            seenIds.add(cid);
            rawRows.push(r);
          }
        }
      };

      if (!minType || !maxType) {
        // 无有效时间戳行
      } else if (minType === 'text' && maxType === 'text') {
        appendUnique(
          db.prepare(`SELECT ${selectSql} FROM conversation_summaries WHERE last_modified_time >= ?${orderClause}`).all(textFloor)
        );
        if (!ISO_DATE_PREFIX_RE.test(String(minRow?.v ?? '').trim())) {
          appendUnique(db.prepare(numericTextSql).all(numFloor));
        }
      } else if (isNumericType(minType) && isNumericType(maxType)) {
        appendUnique(
          db.prepare(`SELECT ${selectSql} FROM conversation_summaries WHERE last_modified_time >= ?${orderClause}`).all(numFloor)
        );
      } else {
        appendUnique(
          db.prepare(`SELECT ${selectSql} FROM conversation_summaries WHERE last_modified_time >= ? AND last_modified_time < ''${orderClause}`).all(numFloor)
        );
        appendUnique(
          db.prepare(`SELECT ${selectSql} FROM conversation_summaries WHERE last_modified_time >= ?${orderClause}`).all(textFloor)
        );
        const minTextRow = db
          .prepare("SELECT last_modified_time AS v FROM conversation_summaries WHERE last_modified_time >= '' AND last_modified_time != '' ORDER BY last_modified_time ASC LIMIT 1")
          .get();
        const minTextVal = String(minTextRow?.v ?? '').trim();
        if (minTextVal && !ISO_DATE_PREFIX_RE.test(minTextVal)) {
          appendUnique(db.prepare(numericTextSql).all(numFloor));
        }
      }

      rows = rawRows.filter((r) => parseModifiedTimeMs(r.last_modified_time) >= effectiveSinceMs);
      rows.sort((a, b) => parseModifiedTimeMs(b.last_modified_time) - parseModifiedTimeMs(a.last_modified_time));
      if (safeLimit > 0 && rows.length > safeLimit) {
        rows = rows.slice(0, safeLimit);
      }
    } else {
      rows = safeLimit > 0
        ? db.prepare(`SELECT ${selectSql} FROM conversation_summaries${orderClause} LIMIT ?`).all(safeLimit)
        : db.prepare(`SELECT ${selectSql} FROM conversation_summaries${orderClause}`).all();
    }

    const hasParentsTable = hasConversationParentsTable(db);
    return enrichAndFormatSummaryRows(db, rows, { hasParentsTable, appDataDir });
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 批量定向查询指定父会话的直接子会话计数（合并 conversation_summaries 与 conversation_parents 并按 (parentId, childId) 去重，Fail-Open）
 */
export function readConversationChildCounts(parentIds, { appDataDir } = {}) {
  const counts = new Map();
  if (!Array.isArray(parentIds) || parentIds.length === 0) return counts;
  const cleanIds = [...new Set(parentIds.map((id) => String(id || '').trim()).filter(Boolean))];
  if (cleanIds.length === 0) return counts;

  const dbPath = join(getAntigravityRoot(appDataDir), 'conversation_summaries.db');
  let db = null;
  try {
    db = openReadOnlyDb(dbPath);
    if (!db) return counts;

    const cols = getSummaryColumns(db);
    const hasParentCol = cols.has('conversation_id') && cols.has('parent_conversation_id');
    const hasParentsTable = hasConversationParentsTable(db);
    if (!hasParentCol && !hasParentsTable) return counts;

    const childrenByParent = new Map();
    const recordPair = (pid, cid) => {
      if (!pid || !cid || pid === cid) return;
      let set = childrenByParent.get(pid);
      if (!set) {
        set = new Set();
        childrenByParent.set(pid, set);
      }
      set.add(cid);
    };

    const forkCheckCache = new Map();
    const relCandidatePairs = [];
    const relCandidateIds = [];
    const relCandidateSeen = new Set();

    for (let i = 0; i < cleanIds.length; i += SUMMARY_IN_CHUNK_SIZE) {
      const chunk = cleanIds.slice(i, i + SUMMARY_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => '?').join(', ');
      if (hasParentCol) {
        const rows = db
          .prepare(`SELECT parent_conversation_id, conversation_id FROM conversation_summaries WHERE parent_conversation_id IN (${placeholders})`)
          .all(...chunk);
        for (const r of rows) {
          recordPair(String(r?.parent_conversation_id || '').trim(), String(r?.conversation_id || '').trim());
        }
      }
      if (hasParentsTable) {
        try {
          const relRows = db
            .prepare(`SELECT parent_id, conversation_id FROM conversation_parents WHERE parent_id IN (${placeholders})`)
            .all(...chunk);
          for (const rel of relRows) {
            const pid = String(rel?.parent_id || '').trim();
            const cid = String(rel?.conversation_id || '').trim();
            if (!pid || !cid || pid === cid) continue;
            if (childrenByParent.get(pid)?.has(cid)) continue;
            relCandidatePairs.push([pid, cid]);
            if (!relCandidateSeen.has(cid)) {
              relCandidateSeen.add(cid);
              relCandidateIds.push(cid);
            }
          }
        } catch {
          // 忽略关联表异常
        }
      }
    }

    if (relCandidatePairs.length > 0) {
      const candidateMetaById = new Map();
      if (cols.has('conversation_id') && relCandidateIds.length > 0) {
        const colExpr = (name, fallbackSql) => (cols.has(name) ? name : `${fallbackSql} AS ${name}`);
        const metaSql = [
          'conversation_id',
          colExpr('parent_conversation_id', "''"),
          colExpr('agent_name', "''"),
          colExpr('nesting_depth', '0'),
          colExpr('raw_summary', 'NULL'),
          colExpr('trajectory_type', '0')
        ].join(', ');
        for (let i = 0; i < relCandidateIds.length; i += SUMMARY_IN_CHUNK_SIZE) {
          const chunk = relCandidateIds.slice(i, i + SUMMARY_IN_CHUNK_SIZE);
          const placeholders = chunk.map(() => '?').join(', ');
          try {
            const rows = db
              .prepare(`SELECT ${metaSql} FROM conversation_summaries WHERE conversation_id IN (${placeholders})`)
              .all(...chunk);
            for (const r of rows) {
              const cid = String(r?.conversation_id || '').trim();
              if (cid) candidateMetaById.set(cid, r);
            }
          } catch {
            // 忽略摘要补查异常
          }
        }
      }
      for (const [pid, cid] of relCandidatePairs) {
        const metaRow = candidateMetaById.get(cid);
        if (metaRow && isTopLevelForkSummaryRow(metaRow, { appDataDir, forkCheckCache, checkDbIfAmbiguous: true })) {
          continue;
        }
        recordPair(pid, cid);
      }
    }

    // 补充统计 run_workflow 工作流子代理（parent_conversation_id=""，溯源在 raw_summary.f17.f12.f1）
    const wfMatches = queryWorkflowChildSummaryRows(
      db,
      cols,
      'conversation_id, raw_summary',
      cleanIds
    );
    for (const { row, origin } of wfMatches) {
      recordPair(origin.workflowParentId, String(row?.conversation_id || '').trim());
    }

    for (const [pid, childSet] of childrenByParent.entries()) {
      counts.set(pid, childSet.size);
    }
    return counts;
  } catch {
    return new Map();
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 按层定向查询任意会话所属完整家族的摘要列表（向上查祖先、向下按层查后代并合并 conversation_parents，零全表扫描，Fail-Open）
 */
export function readConversationFamilySummaries(
  anchorConversationId,
  { appDataDir, maxAncestorHops = 8, maxDescendantDepth = 6 } = {}
) {
  const anchorId = String(anchorConversationId || '').trim();
  if (!anchorId) return [];

  const safeMaxUp = Number.isFinite(Number(maxAncestorHops))
    ? Math.max(0, Math.min(32, Math.floor(Number(maxAncestorHops))))
    : 8;
  const safeMaxDown = Number.isFinite(Number(maxDescendantDepth))
    ? Math.max(0, Math.min(32, Math.floor(Number(maxDescendantDepth))))
    : 6;

  const dbPath = join(getAntigravityRoot(appDataDir), 'conversation_summaries.db');
  let db = null;
  try {
    db = openReadOnlyDb(dbPath);
    if (!db) return [];

    const cols = getSummaryColumns(db);
    if (!cols.has('conversation_id')) return [];

    const selectSql = buildSummarySelectSql(cols);
    const hasParentCol = cols.has('parent_conversation_id');
    const hasParentsTable = hasConversationParentsTable(db);

    const rowById = new Map();
    const fetchedIds = new Set();
    const parentByChild = new Map();
    const workflowMetaById = new Map();
    const forkCheckCache = new Map();

    const recordWorkflowMeta = (cid, origin) => {
      if (!cid || !origin?.isWorkflowAgent || !origin.workflowParentId) return;
      const prev = workflowMetaById.get(cid);
      workflowMetaById.set(cid, {
        isWorkflowAgent: true,
        workflowParentId: origin.workflowParentId,
        workflowStepIndex: origin.workflowStepIndex ?? prev?.workflowStepIndex ?? null,
        workflowRole: origin.workflowRole || prev?.workflowRole || ''
      });
      if (!parentByChild.has(cid)) {
        parentByChild.set(cid, origin.workflowParentId);
      }
    };

    const fetchRowsByIds = (ids) => {
      const pending = [];
      for (const rawId of ids) {
        const cid = String(rawId || '').trim();
        if (cid && !fetchedIds.has(cid)) {
          fetchedIds.add(cid);
          pending.push(cid);
        }
      }
      if (pending.length === 0) return;

      for (let i = 0; i < pending.length; i += SUMMARY_IN_CHUNK_SIZE) {
        const chunk = pending.slice(i, i + SUMMARY_IN_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');
        const fetched = db
          .prepare(`SELECT ${selectSql} FROM conversation_summaries WHERE conversation_id IN (${placeholders})`)
          .all(...chunk);
        for (const r of fetched) {
          const cid = String(r?.conversation_id || '').trim();
          if (!cid) continue;
          rowById.set(cid, r);
          const wfOrigin = decodeSummaryWorkflowOrigin(r.raw_summary, cid);
          if (wfOrigin.isWorkflowAgent) {
            recordWorkflowMeta(cid, wfOrigin);
          }
        }

        if (hasParentsTable) {
          const needParentLookup = chunk.filter((cid) => {
            const existing = rowById.get(cid);
            const direct = String(existing?.parent_conversation_id || '').trim();
            if (direct || workflowMetaById.has(cid) || parentByChild.has(cid)) return false;
            if (existing && isTopLevelForkSummaryRow(existing, { appDataDir, forkCheckCache, checkDbIfAmbiguous: false })) {
              return false;
            }
            return true;
          });
          if (needParentLookup.length > 0) {
            try {
              const relPlaceholders = needParentLookup.map(() => '?').join(', ');
              const relRows = db
                .prepare(`SELECT conversation_id, parent_id FROM conversation_parents WHERE conversation_id IN (${relPlaceholders})`)
                .all(...needParentLookup);
              for (const rel of relRows) {
                const cid = String(rel?.conversation_id || '').trim();
                const pid = String(rel?.parent_id || '').trim();
                if (!cid || !pid || parentByChild.has(cid)) continue;
                const existing = rowById.get(cid);
                if (existing && isTopLevelForkSummaryRow(existing, { appDataDir, forkCheckCache, checkDbIfAmbiguous: true })) {
                  continue;
                }
                parentByChild.set(cid, pid);
              }
            } catch {
              // 忽略关联表异常
            }
          }
        }
      }
    };

    const resolveParentId = (cid) => {
      const existing = rowById.get(cid);
      const direct = String(existing?.parent_conversation_id || '').trim();
      if (direct) return direct;
      const wfMeta = workflowMetaById.get(cid);
      if (wfMeta?.workflowParentId) return wfMeta.workflowParentId;
      const existingIsFork = Boolean(
        existing && isTopLevelForkSummaryRow(existing, { appDataDir, forkCheckCache, checkDbIfAmbiguous: false })
      );
      if (!existing || !existingIsFork) {
        // 首轮尚未写入 summaries 或仅存在骨架行（缺 parent 且 raw_summary 未含 f12.f1）时，回退读取 trajectory_metadata_blob
        const blobOrigin = readConversationTrajectoryOrigin(cid, { appDataDir });
        if (blobOrigin.isWorkflowAgent) {
          recordWorkflowMeta(cid, blobOrigin);
          return blobOrigin.workflowParentId;
        }
        if (blobOrigin.parentConversationId && !existing) {
          parentByChild.set(cid, blobOrigin.parentConversationId);
          return blobOrigin.parentConversationId;
        }
      }
      if (existing && (existingIsFork || isTopLevelForkSummaryRow(existing, { appDataDir, forkCheckCache, checkDbIfAmbiguous: parentByChild.has(cid) }))) {
        return '';
      }
      return parentByChild.get(cid) || '';
    };

    // 1. 从锚点向上回溯至顶层 rootId
    fetchRowsByIds([anchorId]);
    let rootId = anchorId;
    let cursorParent = resolveParentId(anchorId);
    const seenUp = new Set([anchorId]);
    let hops = 0;
    while (cursorParent && hops < safeMaxUp && !seenUp.has(cursorParent)) {
      seenUp.add(cursorParent);
      rootId = cursorParent;
      fetchRowsByIds([cursorParent]);
      cursorParent = resolveParentId(cursorParent);
      hops += 1;
    }

    // 2. 从 rootId 按层向下定向批量查询后代（合并 conversation_summaries、conversation_parents、raw_summary.f17.f12.f1 与父 steps f140）
    const visitedDown = new Set([rootId]);
    let frontier = [rootId];
    for (let depth = 1; depth <= safeMaxDown && frontier.length > 0; depth++) {
      const nextFrontier = [];
      const relCandidates = [];
      const relMissingIds = [];
      const relMissingSeen = new Set();

      for (let i = 0; i < frontier.length; i += SUMMARY_IN_CHUNK_SIZE) {
        const chunk = frontier.slice(i, i + SUMMARY_IN_CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');

        if (hasParentCol) {
          const directRows = db
            .prepare(`SELECT ${selectSql} FROM conversation_summaries WHERE parent_conversation_id IN (${placeholders})`)
            .all(...chunk);
          for (const r of directRows) {
            const cid = String(r?.conversation_id || '').trim();
            if (!cid) continue;
            rowById.set(cid, r);
            fetchedIds.add(cid);
            if (!visitedDown.has(cid)) {
              visitedDown.add(cid);
              nextFrontier.push(cid);
            }
          }
        }

        if (hasParentsTable) {
          try {
            const relRows = db
              .prepare(`SELECT conversation_id, parent_id FROM conversation_parents WHERE parent_id IN (${placeholders})`)
              .all(...chunk);
            for (const rel of relRows) {
              const cid = String(rel?.conversation_id || '').trim();
              const pid = String(rel?.parent_id || '').trim();
              if (!cid || !pid || visitedDown.has(cid)) continue;
              relCandidates.push([cid, pid]);
              if (!rowById.has(cid) && !relMissingSeen.has(cid)) {
                relMissingSeen.add(cid);
                relMissingIds.push(cid);
              }
            }
          } catch {
            // 忽略关联表异常
          }
        }
      }

      if (relCandidates.length > 0) {
        const tempFetched = new Map();
        for (let i = 0; i < relMissingIds.length; i += SUMMARY_IN_CHUNK_SIZE) {
          const chunk = relMissingIds.slice(i, i + SUMMARY_IN_CHUNK_SIZE);
          const placeholders = chunk.map(() => '?').join(', ');
          try {
            const fetched = db
              .prepare(`SELECT ${selectSql} FROM conversation_summaries WHERE conversation_id IN (${placeholders})`)
              .all(...chunk);
            for (const r of fetched) {
              const cid = String(r?.conversation_id || '').trim();
              if (cid) tempFetched.set(cid, r);
            }
          } catch {
            // 忽略补查异常
          }
        }
        for (const [cid, pid] of relCandidates) {
          if (visitedDown.has(cid)) continue;
          const candidateRow = rowById.get(cid) || tempFetched.get(cid) || null;
          if (candidateRow && isTopLevelForkSummaryRow(candidateRow, { appDataDir, forkCheckCache, checkDbIfAmbiguous: true })) {
            continue;
          }
          if (candidateRow) {
            rowById.set(cid, candidateRow);
            fetchedIds.add(cid);
          }
          if (!parentByChild.has(cid)) {
            parentByChild.set(cid, pid);
          }
          visitedDown.add(cid);
          nextFrontier.push(cid);
        }
      }

      // 补查挂在本层父节点下的 run_workflow 工作流子代理（raw_summary.f17.f12.f1）
      const wfSummaryMatches = queryWorkflowChildSummaryRows(db, cols, selectSql, frontier);
      for (const { row, origin } of wfSummaryMatches) {
        const cid = String(row?.conversation_id || '').trim();
        if (!cid) continue;
        rowById.set(cid, row);
        fetchedIds.add(cid);
        recordWorkflowMeta(cid, origin);
        if (!visitedDown.has(cid)) {
          visitedDown.add(cid);
          nextFrontier.push(cid);
        }
      }

      // 兜底补读父会话 steps(step_type=132, f140)：补齐尚未写入 summaries 或缺失 role 的工作流成员（仅对非工作流叶子父节点执行，避免百级扇出）
      if (depth <= 2) {
        const stepMissingIds = [];
        const stepMetaByChild = new Map();
        for (const pid of frontier) {
          if (workflowMetaById.has(pid)) continue;
          const stepChildren = readWorkflowChildrenFromParentSteps(pid, { appDataDir });
          for (const sc of stepChildren) {
            recordWorkflowMeta(sc.conversationId, {
              isWorkflowAgent: true,
              workflowParentId: pid,
              workflowStepIndex: sc.stepIndex,
              workflowRole: sc.role
            });
            stepMetaByChild.set(sc.conversationId, sc);
            if (!visitedDown.has(sc.conversationId)) {
              if (!rowById.has(sc.conversationId)) {
                stepMissingIds.push(sc.conversationId);
              }
              visitedDown.add(sc.conversationId);
              nextFrontier.push(sc.conversationId);
            }
          }
        }
        if (stepMissingIds.length > 0) {
          fetchRowsByIds(stepMissingIds);
          for (const cid of stepMissingIds) {
            if (rowById.has(cid)) continue;
            const sc = stepMetaByChild.get(cid);
            if (!sc) continue;
            const rawStatus = String(sc.stepStatus || '').trim();
            const stepActivelyRunning =
              rawStatus === '1' ||
              rawStatus === '2' ||
              rawStatus === '9' ||
              /RUNNING|IN_PROGRESS|PENDING|WAITING|GENERATING/i.test(rawStatus);
            rowById.set(cid, {
              conversation_id: cid,
              title: '',
              preview: '',
              step_count: 0,
              last_modified_time: '',
              workspace_uris: '',
              status: stepActivelyRunning ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
              source: '',
              project_id: '',
              agent_name: sc.typeName || 'self',
              parent_conversation_id: sc.parentConversationId,
              nesting_depth: 1,
              not_fully_idle: 0,
              killed: 0,
              last_user_input_time: '',
              last_user_input_step_index: null,
              group_id: '',
              raw_summary: null,
              trajectory_type: 0
            });
          }
        }
      }

      frontier = nextFrontier;
    }

    const formatted = enrichAndFormatSummaryRows(db, Array.from(rowById.values()), {
      hasParentsTable,
      preloadedParentMap: parentByChild,
      preloadedWorkflowMap: workflowMetaById,
      appDataDir,
      forkCheckCache
    });
    formatted.sort((a, b) => (b.lastModifiedMs || 0) - (a.lastModifiedMs || 0));
    return formatted;
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 只读读取指定会话的全部 gen_metadata 记录（按 idx 升序，跳过损坏单行，全链路 Fail-Open）
 */
function readConversationGenerationsFromDb(db, { afterIdx = null } = {}) {
  if (!db) return [];
  try {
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
  }
}

export function readConversationGenerations(conversationId, { appDataDir, afterIdx = null, db = null } = {}) {
  if (!isSafeConversationId(conversationId)) return [];
  if (db) return readConversationGenerationsFromDb(db, { afterIdx });
  const dbPath = join(getAntigravityRoot(appDataDir), 'conversations', `${conversationId}.db`);
  let ownedDb = null;
  try {
    ownedDb = openReadOnlyDb(dbPath);
    return readConversationGenerationsFromDb(ownedDb, { afterIdx });
  } catch {
    return [];
  } finally {
    try { ownedDb?.close(); } catch { /* noop */ }
  }
}

function readConversationStepsFromDb(db, { includePayload = false, afterIdx = null, throughIdx = null, maxPayloadBytes = null, includeMetadata = false, stepTypes = null, minimal = false } = {}) {
  if (!db) return [];
  try {
    const cols = getTableColumns(db, 'steps');
    if (!cols.has('idx')) return [];

    const colExpr = (name, fallbackSql) => (cols.has(name) ? name : `${fallbackSql} AS ${name}`);
    const selectCols = minimal
      ? ['idx', colExpr('metadata', 'NULL')]
      : [
          'idx',
          colExpr('step_type', "''"),
          colExpr('status', "''"),
          colExpr('has_subtrajectory', '0'),
          colExpr('metadata', 'NULL'),
          colExpr('error_details', 'NULL'),
          colExpr('step_format', "''")
        ];
    if (!minimal && includePayload) {
      selectCols.push(cols.has('step_payload') && Number.isSafeInteger(maxPayloadBytes) && maxPayloadBytes >= 0
        ? `CASE WHEN length(step_payload) <= ${maxPayloadBytes} THEN step_payload END AS step_payload`
        : colExpr('step_payload', 'NULL'));
    }

    const filters = [], args = [];
    if (Number.isInteger(afterIdx)) { filters.push('idx > ?'); args.push(afterIdx); }
    if (Number.isInteger(throughIdx)) { filters.push('idx <= ?'); args.push(throughIdx); }
    if (!minimal && Array.isArray(stepTypes) && stepTypes.length > 0 && cols.has('step_type')) {
      const cleanTypes = stepTypes.filter((v) => v !== null && v !== undefined && String(v).trim() !== '');
      if (cleanTypes.length > 0) {
        filters.push(`step_type IN (${cleanTypes.map(() => '?').join(', ')})`);
        args.push(...cleanTypes);
      }
    }
    const where = filters.length ? ` WHERE ${filters.join(' AND ')}` : '';
    const rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM steps${where} ORDER BY idx ASC`).all(...args);

    if (minimal) {
      return rows.map((r) => {
        const timings = decodeStepTimings(r.metadata);
        return {
          idx: Number(r.idx),
          timings,
          timestampMs: timings.completedMs || timings.finishedMs || timings.createdMs || null
        };
      });
    }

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
      if (includeMetadata) item.metadata = r.metadata ?? null;
      if (includePayload) {
        item.stepPayload = r.step_payload ?? null;
      }
      return item;
    });
  } catch {
    return [];
  }
}

/**
 * 按 idx 升序只读会话步骤。可限定索引范围；请求载荷时，超过单条字节上限的载荷返回 null。
 */
export function readConversationSteps(conversationId, { appDataDir, includePayload = false, afterIdx = null, throughIdx = null, maxPayloadBytes = null, includeMetadata = false, stepTypes = null, minimal = false, db = null } = {}) {
  if (!isSafeConversationId(conversationId)) return [];
  if (db) {
    return readConversationStepsFromDb(db, { includePayload, afterIdx, throughIdx, maxPayloadBytes, includeMetadata, stepTypes, minimal });
  }
  const dbPath = join(getAntigravityRoot(appDataDir), 'conversations', `${conversationId}.db`);
  let ownedDb = null;
  try {
    ownedDb = openReadOnlyDb(dbPath);
    return readConversationStepsFromDb(ownedDb, { includePayload, afterIdx, throughIdx, maxPayloadBytes, includeMetadata, stepTypes, minimal });
  } catch {
    return [];
  } finally {
    try { ownedDb?.close(); } catch { /* noop */ }
  }
}

/**
 * 复用单条只读 SQLite 连接一次性读取边界切片所需的分叉信息、最小步骤时间与生成记录
 */
export function readConversationBoundaryBundle(conversationId, { appDataDir, onIncomplete } = {}) {
  if (!isSafeConversationId(conversationId)) {
    return { forkInfo: { ...EMPTY_FORK_INFO, references: [] }, steps: [], gens: [] };
  }
  return withConversationReadOnlyDb(conversationId, appDataDir, (db) => {
    if (!db) {
      onIncomplete?.();
      return { forkInfo: { ...EMPTY_FORK_INFO, references: [] }, steps: [], gens: [] };
    }
    const forkInfo = readConversationForkInfoFromDb(db, conversationId, onIncomplete);
    const steps = readConversationStepsFromDb(db, { afterIdx: -1, minimal: true });
    const gens = readConversationGenerationsFromDb(db, { afterIdx: -1 });
    return { forkInfo, steps, gens };
  });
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
      forkParentConversationId: '',
      isForked: false,
      isWorkflowAgent: false,
      workflowRole: '',
      workflowStepIndex: null,
      rootConversationId: String(conversationId || ''),
      isChild: false,
      kind: 'root',
      isMonitor: false,
      isNarrator: false,
      isReadOnlyOrSandboxed: false,
      source: '',
      isAutomation: false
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
    if (!db) {
      // summaries 不可用时，仍尝试从单会话 .db 的 trajectory_metadata_blob 识别首轮子代理/工作流身份
      const blobOrigin = readConversationTrajectoryOrigin(conversationId, { appDataDir });
      if (blobOrigin.isWorkflowAgent || blobOrigin.parentConversationId || blobOrigin.agentName) {
        const isChild = true;
        const rootId = blobOrigin.rootConversationId || blobOrigin.parentConversationId || String(conversationId);
        return {
          ...fallback,
          self: {
            ...fallback.self,
            agentName: blobOrigin.agentName,
            parentConversationId: blobOrigin.parentConversationId,
            isWorkflowAgent: blobOrigin.isWorkflowAgent,
            workflowRole: blobOrigin.workflowRole,
            workflowStepIndex: blobOrigin.workflowStepIndex,
            rootConversationId: rootId,
            isChild,
            kind: 'subagent',
            isReadOnlyOrSandboxed: !blobOrigin.isWorkflowAgent && READ_ONLY_OR_SANDBOX_SUBAGENTS.has(blobOrigin.agentName.toLowerCase())
          }
        };
      }
      return fallback;
    }

    const cols = getSummaryColumns(db);
    if (!cols.has('conversation_id')) return fallback;
    const hasParentCol = cols.has('parent_conversation_id');
    const hasNotFullyIdle = cols.has('not_fully_idle');
    const hasLastModified = cols.has('last_modified_time');
    const selectCols = [
      'conversation_id',
      cols.has('agent_name') ? 'agent_name' : "'' AS agent_name",
      hasParentCol ? 'parent_conversation_id' : "'' AS parent_conversation_id",
      cols.has('nesting_depth') ? 'nesting_depth' : '0 AS nesting_depth',
      cols.has('killed') ? 'killed' : '0 AS killed',
      cols.has('status') ? 'status' : "'' AS status",
      cols.has('source') ? 'source' : "'' AS source",
      cols.has('project_id') ? 'project_id' : "'' AS project_id",
      hasNotFullyIdle ? 'not_fully_idle' : '0 AS not_fully_idle',
      hasLastModified ? 'last_modified_time' : "'' AS last_modified_time",
      cols.has('raw_summary') ? 'raw_summary' : 'NULL AS raw_summary',
      cols.has('trajectory_type') ? 'trajectory_type' : '0 AS trajectory_type'
    ].join(', ');

    const byIdStmt = db.prepare(`SELECT ${selectCols} FROM conversation_summaries WHERE conversation_id = ?`);
    const hasParentsTable = hasConversationParentsTable(db);
    const parentFallbackStmt = hasParentsTable
      ? db.prepare('SELECT parent_id FROM conversation_parents WHERE conversation_id = ?')
      : null;
    const forkCheckCache = new Map();
    const wfOriginCache = new Map();
    const getWfOrigin = (row, cid) => {
      if (!cid) return EMPTY_WORKFLOW_ORIGIN;
      if (wfOriginCache.has(cid)) return wfOriginCache.get(cid);
      const decoded = row?.raw_summary ? decodeSummaryWorkflowOrigin(row.raw_summary, cid) : EMPTY_WORKFLOW_ORIGIN;
      wfOriginCache.set(cid, decoded);
      return decoded;
    };

    const lookupParentId = (row, cid) => {
      const direct = String(row?.parent_conversation_id || '').trim();
      if (direct) return direct;
      const wfOrigin = getWfOrigin(row, cid);
      if (wfOrigin.isWorkflowAgent && wfOrigin.workflowParentId) {
        return wfOrigin.workflowParentId;
      }
      if (!parentFallbackStmt || !cid) return '';
      if (row && isTopLevelForkSummaryRow(row, { appDataDir, forkCheckCache, checkDbIfAmbiguous: false })) {
        return '';
      }
      try {
        const relParent = String(parentFallbackStmt.get(cid)?.parent_id || '').trim();
        if (!relParent) return '';
        if (row && isTopLevelForkSummaryRow(row, { appDataDir, forkCheckCache, checkDbIfAmbiguous: true })) {
          return '';
        }
        return relParent;
      } catch {
        return '';
      }
    };

    const selfRow = byIdStmt.get(conversationId);
    const selfRowDirectParent = String(selfRow?.parent_conversation_id || '').trim();
    const selfSummaryWfOrigin = selfRow ? getWfOrigin(selfRow, conversationId) : EMPTY_WORKFLOW_ORIGIN;
    // 首轮尚未写入 conversation_summaries.db，或仅插入骨架行（缺 parent 且 raw_summary 尚未带 f12.f1）时，回退读取 trajectory_metadata_blob 防误判主会话
    const needsSelfBlobFallback = !selfRow || (!selfRowDirectParent && !selfSummaryWfOrigin.isWorkflowAgent);
    const selfBlobOrigin = needsSelfBlobFallback ? readConversationTrajectoryOrigin(conversationId, { appDataDir }) : EMPTY_WORKFLOW_ORIGIN;
    const selfWfOrigin = selfSummaryWfOrigin.isWorkflowAgent ? selfSummaryWfOrigin : selfBlobOrigin;
    const selfAgentName = String(selfRow?.agent_name || '').trim() || selfBlobOrigin.agentName || '';
    const selfSource = String(selfRow?.source || '').trim();
    const selfForkParentId = decodeSummaryForkParentId(selfRow?.raw_summary, conversationId);
    const selfIsForked = Boolean(
      selfForkParentId ||
      (!selfWfOrigin.isWorkflowAgent && selfRow && isTopLevelForkSummaryRow(selfRow, { appDataDir, forkCheckCache, checkDbIfAmbiguous: false }))
    );
    const immediateParentId = lookupParentId(selfRow, conversationId) || selfBlobOrigin.parentConversationId || '';
    const selfIsWorkflowAgent = Boolean(selfWfOrigin.isWorkflowAgent);
    const selfWorkflowRole = selfWfOrigin.workflowRole || '';
    const selfWorkflowStepIndex = selfWfOrigin.workflowStepIndex ?? null;

    // 向上回溯祖先链，定位顶层主会话 rootConversationId（中间节点在 summaries 缺行或骨架行时同样回退 trajectory_metadata_blob）
    const ancestors = [];
    const seenUp = new Set([conversationId]);
    let cursorParent = immediateParentId;
    while (cursorParent && ancestors.length < 8 && !seenUp.has(cursorParent)) {
      seenUp.add(cursorParent);
      const pRow = byIdStmt.get(cursorParent);
      let nextParent = lookupParentId(pRow, cursorParent);
      let pAgentName = String(pRow?.agent_name || '').trim();
      if (!nextParent && (!pRow || !getWfOrigin(pRow, cursorParent).isWorkflowAgent)) {
        const pBlob = readConversationTrajectoryOrigin(cursorParent, { appDataDir });
        if (pBlob.parentConversationId) nextParent = pBlob.parentConversationId;
        if (!pAgentName && pBlob.agentName) pAgentName = pBlob.agentName;
      }
      ancestors.push({
        conversationId: cursorParent,
        agentName: pAgentName,
        parentConversationId: nextParent,
        killed: Boolean(pRow?.killed),
        status: String(pRow?.status || '')
      });
      cursorParent = nextParent;
    }

    const rootConversationId = ancestors.length > 0
      ? ancestors[ancestors.length - 1].conversationId
      : (selfBlobOrigin.rootConversationId && selfBlobOrigin.rootConversationId !== conversationId
        ? selfBlobOrigin.rootConversationId
        : conversationId);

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

    // 实机验证：顶层用户会话 agent_name 恒为 ""；run_workflow 子智能体 parent_conversation_id 为 "" 但 agent_name 非空且 raw_summary.f17.f12.f1 指向父会话
    const isChild = Boolean(immediateParentId || selfAgentName || selfIsWorkflowAgent);
    let selfKind = 'root';
    if (isChild) {
      selfKind = (!selfIsWorkflowAgent && immediateParentId && isSwarmWorkerName(selfAgentName, getCustomSet()))
        ? 'swarm_worker'
        : 'subagent';
    }
    const isReadOnlyOrSandboxed = isChild && !selfIsWorkflowAgent && READ_ONLY_OR_SANDBOX_SUBAGENTS.has(selfAgentName.toLowerCase());

    // 按层级定向批量查询子会话并缓存，避免在无限历史库上把全部无关历史子会话一次性加载进内存排序
    const orderClause = hasLastModified ? ' ORDER BY last_modified_time DESC' : '';
    const childrenByParent = new Map();
    const fetchedParents = new Set();
    const loadChildrenForParents = (parentIds) => {
      const missing = [];
      for (const pid of parentIds) {
        const clean = String(pid || '').trim();
        if (clean && !fetchedParents.has(clean)) {
          fetchedParents.add(clean);
          childrenByParent.set(clean, []);
          missing.push(clean);
        }
      }
      if (missing.length === 0) return;

      const CHUNK_SIZE = 200;
      const matchedIds = new Set();
      for (let i = 0; i < missing.length; i += CHUNK_SIZE) {
        const chunk = missing.slice(i, i + CHUNK_SIZE);
        const placeholders = chunk.map(() => '?').join(', ');
        if (hasParentCol) {
          const rows = db.prepare(
            `SELECT ${selectCols} FROM conversation_summaries WHERE parent_conversation_id IN (${placeholders})${orderClause}`
          ).all(...chunk);
          for (const r of rows) {
            const pid = String(r.parent_conversation_id || '').trim();
            const cid = String(r.conversation_id || '').trim();
            if (!pid || !cid) continue;
            childrenByParent.get(pid)?.push(r);
            matchedIds.add(`${pid}::${cid}`);
          }
        }

        // 若存在 conversation_parents 补充表，一并补齐仅在关联表登记的子关系
        if (hasParentsTable) {
          try {
            const relRows = db.prepare(
              `SELECT conversation_id, parent_id FROM conversation_parents WHERE parent_id IN (${placeholders})`
            ).all(...chunk);
            for (const rel of relRows) {
              const pid = String(rel.parent_id || '').trim();
              const cid = String(rel.conversation_id || '').trim();
              if (!pid || !cid || matchedIds.has(`${pid}::${cid}`)) continue;
              const childRow = byIdStmt.get(cid);
              if (childRow) {
                if (isTopLevelForkSummaryRow(childRow, { appDataDir, forkCheckCache, checkDbIfAmbiguous: true })) {
                  continue;
                }
                childrenByParent.get(pid)?.push(childRow);
                matchedIds.add(`${pid}::${cid}`);
              }
            }
          } catch {
            // 忽略关联表异常
          }
        }
      }

      // 补齐挂在 missing 父节点下的 run_workflow 工作流子代理（raw_summary.f17.f12.f1）
      const wfMatches = queryWorkflowChildSummaryRows(db, cols, selectCols, missing);
      for (const { row, origin } of wfMatches) {
        const cid = String(row?.conversation_id || '').trim();
        const pid = origin.workflowParentId;
        if (!pid || !cid || matchedIds.has(`${pid}::${cid}`)) continue;
        wfOriginCache.set(cid, origin);
        childrenByParent.get(pid)?.push(row);
        matchedIds.add(`${pid}::${cid}`);
      }
    };

    // 向下广度遍历收集全部直接与多层后代（涵盖 worker -> helper、子代理与工作流代理）
    const allSwarmWorkers = [];
    const allSubagents = [];
    const visitedDown = new Set([conversationId]);
    let frontier = [conversationId];
    for (let depth = 1; depth <= 4 && frontier.length > 0; depth++) {
      // 解析本层所有父节点登记过的自定义子代理名称，防止嵌套自定义子代理被误判为 Swarm worker
      loadCustomNamesForIds(frontier);
      loadChildrenForParents(frontier);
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
          const wfOrigin = getWfOrigin(r, cid);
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
            isWorkflowAgent: Boolean(wfOrigin.isWorkflowAgent),
            workflowRole: wfOrigin.workflowRole || '',
            workflowStepIndex: wfOrigin.workflowStepIndex ?? null,
            lastModifiedTime: String(r.last_modified_time || '')
          };

          if (!wfOrigin.isWorkflowAgent && isSwarmWorkerName(agentName, currentCustomSet)) {
            allSwarmWorkers.push(entry);
          } else {
            allSubagents.push(entry);
          }
        }
      }
      frontier = nextFrontier;
    }

    const activeSwarmWorkers = allSwarmWorkers.filter((w) => !w.killed);
    const activeNonMonitorSwarmWorkers = activeSwarmWorkers.filter((w) => !isSwarmSystemRoleName(w.agentName));
    const activeSubagents = allSubagents.filter((s) => s.isRunning);
    const hasActiveMultiAgent = activeNonMonitorSwarmWorkers.length > 0 || activeSubagents.length > 0;
    const isMonitor = Boolean(isChild && MONITOR_NAME_REGEX.test(selfAgentName));
    const isNarrator = Boolean(isChild && NARRATOR_NAME_REGEX.test(selfAgentName));

    // 判定当前会话所在的整棵会话树是否处于活跃 Swarm 状态（支持多层后代遍历，排除 monitor / narrator 系统观察者）
    let treeHasActiveSwarm =
      activeNonMonitorSwarmWorkers.length > 0 ||
      (selfKind === 'swarm_worker' && !isMonitor && !isNarrator);
    if (!treeHasActiveSwarm && isChild && rootConversationId && rootConversationId !== conversationId) {
      const seenTree = new Set([rootConversationId]);
      let treeFrontier = [rootConversationId];
      for (let d = 1; d <= 4 && treeFrontier.length > 0 && !treeHasActiveSwarm; d++) {
        loadCustomNamesForIds(treeFrontier);
        loadChildrenForParents(treeFrontier);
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
            const childWfOrigin = getWfOrigin(r, cid);
            if (!r.killed && !childWfOrigin.isWorkflowAgent && isSwarmWorkerName(childAgentName, currentCustomSet) && !isSwarmSystemRoleName(childAgentName)) {
              treeHasActiveSwarm = true;
              break;
            }
          }
          if (treeHasActiveSwarm) break;
        }
        treeFrontier = nextTree;
      }
    }

    const isAutomation = Boolean(
      !isChild && (
        isAutomationSourceString(selfSource) ||
        hasAutomationTagInAnnotationFile(conversationId, appDataDir)
      )
    );

    return {
      self: {
        conversationId,
        agentName: selfAgentName,
        projectId: String(selfRow?.project_id || ''),
        parentConversationId: immediateParentId,
        forkParentConversationId: selfForkParentId,
        isForked: selfIsForked,
        isWorkflowAgent: selfIsWorkflowAgent,
        workflowRole: selfWorkflowRole,
        workflowStepIndex: selfWorkflowStepIndex,
        rootConversationId,
        isChild,
        kind: selfKind,
        isMonitor,
        isNarrator,
        isReadOnlyOrSandboxed,
        source: selfSource,
        isAutomation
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

const FIXER_WORKER_NAME_REGEX = /(?:^|[-_])fix(?:er)?(?:$|[-_\d])/i;
export const REVIEW_WORKER_NAME_REGEX = /(?:^|[-_])(?:reviewer|auditor)(?:$|[-_\d])|(?:^|[-_])audit(?:[-_]?\d+)?$/i;
const REVIEW_WORD_NAME_REGEX = /(?:^|[-_])review(?:$|[-_\d])/i;
const REVIEW_IMPL_QUALIFIER_REGEX = /(?:^|[-_])(?:page|panel|form|view|ui|impl|cli|writer|component|modal|drawer)(?:$|[-_\d])/i;

/**
 * 统一判定 Swarm 成员名称是否属于独立审查/终审员（先排除 fix/fixer，防 preview-panel / review-ui-page / review-fixer 误判，兼容 review-core）
 */
export function isReviewWorkerName(agentName) {
  const name = String(agentName || '').trim();
  if (!name) return false;
  if (FIXER_WORKER_NAME_REGEX.test(name)) return false;
  if (REVIEW_WORKER_NAME_REGEX.test(name)) return true;
  if (REVIEW_WORD_NAME_REGEX.test(name)) {
    return !REVIEW_IMPL_QUALIFIER_REGEX.test(name);
  }
  return false;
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
    if (!cols.has('conversation_id')) return empty;
    const hasParentCol = cols.has('parent_conversation_id');
    const hasParentsTable = hasConversationParentsTable(db);
    if (!hasParentCol && !hasParentsTable) return empty;
    const hasNotFullyIdle = cols.has('not_fully_idle');
    const hasLastModified = cols.has('last_modified_time');
    const selectCols = [
      'conversation_id',
      cols.has('agent_name') ? 'agent_name' : "'' AS agent_name",
      hasParentCol ? 'parent_conversation_id' : "'' AS parent_conversation_id",
      cols.has('nesting_depth') ? 'nesting_depth' : '0 AS nesting_depth',
      cols.has('killed') ? 'killed' : '0 AS killed',
      cols.has('status') ? 'status' : "'' AS status",
      hasNotFullyIdle ? 'not_fully_idle' : '0 AS not_fully_idle',
      hasLastModified ? 'last_modified_time' : "'' AS last_modified_time",
      cols.has('raw_summary') ? 'raw_summary' : 'NULL AS raw_summary',
      cols.has('trajectory_type') ? 'trajectory_type' : '0 AS trajectory_type'
    ].join(', ');
    const orderClause = hasLastModified ? ' ORDER BY last_modified_time DESC' : '';

    const rowById = new Map();
    if (hasParentCol) {
      const directRows = db.prepare(
        `SELECT ${selectCols} FROM conversation_summaries WHERE parent_conversation_id = ?${orderClause}`
      ).all(parentConversationId);
      for (const r of directRows) {
        const cid = String(r?.conversation_id || '').trim();
        if (cid && !rowById.has(cid)) {
          rowById.set(cid, r);
        }
      }
    }

    if (hasParentsTable) {
      try {
        const relRows = db
          .prepare('SELECT conversation_id FROM conversation_parents WHERE parent_id = ?')
          .all(parentConversationId);
        const extraIds = [];
        const extraSeen = new Set();
        for (const rel of relRows) {
          const cid = String(rel?.conversation_id || '').trim();
          if (!cid || rowById.has(cid) || extraSeen.has(cid)) continue;
          extraSeen.add(cid);
          extraIds.push(cid);
        }
        for (let i = 0; i < extraIds.length; i += SUMMARY_IN_CHUNK_SIZE) {
          const chunk = extraIds.slice(i, i + SUMMARY_IN_CHUNK_SIZE);
          const placeholders = chunk.map(() => '?').join(', ');
          const extraRows = db
            .prepare(`SELECT ${selectCols} FROM conversation_summaries WHERE conversation_id IN (${placeholders})`)
            .all(...chunk);
          for (const r of extraRows) {
            const cid = String(r?.conversation_id || '').trim();
            if (!cid || rowById.has(cid)) continue;
            if (isTopLevelForkSummaryRow(r, { appDataDir, checkDbIfAmbiguous: true })) continue;
            rowById.set(cid, r);
          }
        }
      } catch {
        // 忽略关联表异常
      }
    }

    const allWorkers = [];
    for (const r of rowById.values()) {
      const agentName = String(r.agent_name || '').trim();
      const cid = String(r.conversation_id || '').trim();
      if (decodeSummaryWorkflowOrigin(r.raw_summary, cid).isWorkflowAgent) continue;
      if (!isSwarmWorkerName(agentName, customSet)) continue;
      const killed = Boolean(r.killed);
      const status = String(r.status || '');
      const notFullyIdle = Boolean(r.not_fully_idle);
      const lastModifiedTime = String(r.last_modified_time ?? '');
      allWorkers.push({
        conversationId: String(r.conversation_id || ''),
        agentName,
        killed,
        status,
        isRunning: !killed && (status === 'CASCADE_RUN_STATUS_RUNNING' || notFullyIdle),
        lastModifiedTime,
        modifiedMs: parseModifiedTimeMs(r.last_modified_time)
      });
    }
    allWorkers.sort((a, b) => b.modifiedMs - a.modifiedMs);

    const activeWorkers = allWorkers.filter((w) => !w.killed);
    const nonMonitorWorkers = allWorkers.filter((w) => !isSwarmSystemRoleName(w.agentName));
    const runningNonMonitorWorkers = nonMonitorWorkers.filter((w) => w.isRunning);
    const hasNonMonitorWorker = nonMonitorWorkers.length > 0;
    const reviewWorkers = allWorkers.filter((w) => isReviewWorkerName(w.agentName));
    const hasReviewWorker = reviewWorkers.length > 0;

    // 区分非 monitor 且非审查/终审的实施 worker，以支持多阶段批次审查判定
    const implWorkers = nonMonitorWorkers.filter((w) => !isReviewWorkerName(w.agentName));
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

function formatQuotaCycleEntry(item, freshnessMinutes, now) {
  const checkpoints = Array.isArray(item.checkpoints) ? item.checkpoints : [];
  const lastCp = checkpoints.length > 0 ? checkpoints[checkpoints.length - 1] : null;
  const fraction = quotaSampleFraction(item);
  if (fraction === null) return null;
  const lastAt = Number(item.lastAt || lastCp?.atMs || 0);
  const resetTimeMs = Number(item.resetTimeMs || 0);
  const ageMinutes = lastAt > 0 ? (now - lastAt) / 60000 : Infinity;
  const isWindowReset = resetTimeMs > 0 && now >= resetTimeMs;
  const fresh = item.active === true && !isWindowReset && Number.isFinite(ageMinutes) && ageMinutes >= -5 && ageMinutes <= freshnessMinutes;

  // 若存在原始 checkpoints，按 v2 无偏净分段算法实时回算，兼容历史旧 JSON 快照
  const hasObservedCps = checkpoints.some(hasCheckpointObservation);
  const cal = checkpoints.length > 0 ? analyzeQuotaCycle(item, { now: lastAt || now }) : null;

  const bucketId = extractBucketIdFromRecord(item);
  const poolKey = getQuotaPoolKey(bucketId, item.id, item.group);
  const windowName = getWindowName(item.window, bucketId, item.id);
  const cycleStartMs = cal?.cycleStartMs ?? toFiniteOrNull(item.cycleStartMs);

  const observedCostUsd = hasObservedCps ? cal.observedCostUsd : toFiniteOrNull(item.observedCostUsd);
  const observedTokens = hasObservedCps ? cal.observedTokens : toFiniteOrNull(item.observedTokens);
  const observedRequests = hasObservedCps ? cal.observedRequests : toFiniteOrNull(item.observedRequests);
  const estimateUsd = hasObservedCps ? cal.estimateUsd : toFiniteOrNull(item.estimateUsd);
  const usdPerPct = hasObservedCps ? cal.usdPerPct : toFiniteOrNull(item.usdPerPct);
  const remainingUsd = hasObservedCps ? cal.remainingUsd : toFiniteOrNull(item.remainingUsd);
  const estimateTokens = hasObservedCps ? cal.estimateTokens : toFiniteOrNull(item.estimateTokens);
  const remainingTokens = hasObservedCps ? cal.remainingTokens : toFiniteOrNull(item.remainingTokens);
  const rawConf = hasObservedCps ? cal.confidence : item.confidence;
  const confidence = rawConf === 'high' || rawConf === 'medium' || rawConf === 'low' ? rawConf : 'unknown';

  const entry = {
    cycleKey: buildCycleKey(item),
    id: item.id,
    accountEmail: extractAccountEmailFromId(item.id),
    poolKey,
    poolLabel: getQuotaPoolLabel(poolKey),
    bucketId,
    group: typeof item.group === 'string' ? item.group : '',
    window: windowName,
    active: item.active === true,
    fraction,
    remainingPct: Number((fraction * 100).toFixed(2)),
    usedPct: Number(((1 - fraction) * 100).toFixed(2)),
    cycleStartMs: cycleStartMs && cycleStartMs > 0 ? cycleStartMs : null,
    lastAt,
    resetTimeMs,
    ageMinutes: Number.isFinite(ageMinutes) ? Number(ageMinutes.toFixed(1)) : null,
    fresh,
    checkpointCount: checkpoints.length,
    hasRemoteGap: hasObservedCps ? Boolean(cal.hasRemoteGap) : Boolean(item.hasRemoteGap),
    remoteGapLocked: hasObservedCps ? Boolean(cal.remoteGapLocked) : Boolean(item.remoteGapLocked),
    hasByokOverlap: hasObservedCps
      ? Boolean(cal.hasByokOverlap)
      : Boolean(item.hasByokOverlap || Number(item.byokExcludedRequests || 0) > 0),
    byokExcludedRequests: hasObservedCps
      ? Number(cal.byokExcludedRequests || 0)
      : Math.max(0, Math.round(Number(item.byokExcludedRequests || 0))),
    byokExcludedCostUsd: hasObservedCps
      ? cal.byokExcludedCostUsd
      : toFiniteOrNull(item.byokExcludedCostUsd),
    observedCostUsd,
    observedTokens,
    observedRequests,
    unpricedRequests: hasObservedCps ? Number(cal.unpricedRequests || 0) : Number(item.unpricedRequests || 0),
    estimateUsd,
    usdPerPct,
    remainingUsd,
    estimateTokens,
    remainingTokens,
    confidence,
    reboundCount: cal ? Number(cal.reboundCount || 0) : Number(item.reboundCount || 0),
    activeMs: cal ? cal.activeMs : toFiniteOrNull(item.activeMs),
    burnBasis: cal ? cal.burnBasis : ((item.burnBasis === 'active' || item.burnBasis === 'checkpoint') ? item.burnBasis : 'none'),
    burnPctPerHour: cal ? cal.burnPctPerHour : toFiniteOrNull(item.burnPctPerHour),
    burnUsdPerHour: cal ? cal.burnUsdPerHour : toFiniteOrNull(item.burnUsdPerHour),
    estimatedHoursToDeplete: cal ? cal.estimatedHoursToDeplete : toFiniteOrNull(item.estimatedHoursToDeplete)
  };
  entry.isIdle = isIdleQuotaCycle({ ...entry, checkpoints });
  return entry;
}

function parseQuotaBucket(entries, suffix, freshnessMinutes, now, verifySamples, forProtection) {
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

  const entry = formatQuotaCycleEntry(latest, freshnessMinutes, now);
  if (!entry) return null;
  if (Object.hasOwn(latest, 'liveSample')) {
    if (!entry.checkpointCount) return null;
    const current = applyLiveQuotaSample(entry, { ...latest.liveSample, id: latest.id }, forProtection && !verifySamples);
    return current?.fraction === latest.fraction ? current : null;
  }
  if (!entry.checkpointCount) return entry;
  // 旧 JSON 只有检查点时，以实际测量时刻核实新鲜度。老采样器曾把越界值钳成满额，
  // 同时写入摘要和检查点，无法区分的双份满额须等新采样。
  const last = latest.checkpoints.at(-1);
  if (verifySamples && (!Number.isSafeInteger(last.atMs) || last.atMs > entry.lastAt ||
      (latest.fraction === undefined && now - last.atMs > freshnessMinutes * 60_000) ||
      latest.fraction === 1)) return null;
  return latest.fraction === undefined ? entry : applyLiveQuotaSample(entry, {
    id: latest.id, atMs: entry.lastAt, resetTimeMs: entry.resetTimeMs, fraction: latest.fraction
  });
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
 * 读取当前生效的个人 Gemini API Key（BYOK）公开布尔状态（零凭证，支持 SQLite / 自定义 JSON / 公开配置文件兜底）
 */
export function readEffectiveByokState({ quotaSamplesPath, dataDir, appDataDir } = {}) {
  if (!quotaSamplesPath) {
    const fromStore = readByokStateFromStore({ dataDir, appDataDir });
    if (fromStore && fromStore.detected) {
      return normalizeByokState(fromStore);
    }
  } else {
    const fromJson = readByokStateJsonFile(getByokStateJsonPath(quotaSamplesPath));
    if (fromJson?.state?.detected) {
      return normalizeByokState(fromJson.state);
    }
  }
  // 仅在非隔离测试环境（未显式指定独立 dataDir / appDataDir / quotaSamplesPath）时回退探测宿主公开配置，防止污染隔离测试
  if (!dataDir && !appDataDir && !quotaSamplesPath) {
    const cfg = detectHostByokConfig();
    if (cfg.detected) {
      return normalizeByokState({
        active: cfg.active,
        detected: true,
        source: cfg.source,
        updatedAt: 0
      });
    }
  }
  return { active: false, detected: false, source: '', updatedAt: 0 };
}

/**
 * 读取天工自有 Gemini 5h 与周限额实时快照（优先走 SQLite 热库 active=1 索引 <1ms；未建库或显式指定 JSON 路径时回退读 JSON）
 */
export function readQuotaSamples({
  quotaSamplesPath, dataDir, appDataDir, freshnessMinutes = 10, now = Date.now(), verifySamples = false, forProtection = false
} = {}) {
  const resolveByokFallback = (existingByok) => {
    if (existingByok && existingByok.detected) return normalizeByokState(existingByok);
    return readEffectiveByokState({ quotaSamplesPath, dataDir, appDataDir });
  };
  if (!quotaSamplesPath) {
    const fromStore = queryActiveQuotaFromStore({ dataDir, appDataDir, freshnessMinutes, now, verifySamples, forProtection });
    if (fromStore) {
      return {
        ...fromStore,
        byok: resolveByokFallback(fromStore.byok)
      };
    }
  }
  const filePath = quotaSamplesPath || getDefaultQuotaSamplesPath({ dataDir, appDataDir });
  const fallbackByok = readEffectiveByokState({ quotaSamplesPath, dataDir, appDataDir });
  if (!filePath || !existsSync(filePath)) {
    return { available: false, path: filePath, accountEmail: '', fiveHour: null, weekly: null, byok: fallbackByok };
  }
  try {
    const rawText = readFileSyncWithRetry(filePath);
    if (rawText === null) {
      return { available: false, path: filePath, accountEmail: '', fiveHour: null, weekly: null, byok: fallbackByok };
    }
    const raw = rawText.replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return { available: false, path: filePath, accountEmail: '', fiveHour: null, weekly: null, byok: fallbackByok };
    }
    const fiveHour = parseQuotaBucket(parsed, '::gemini-5h', freshnessMinutes, now, verifySamples, forProtection);
    const weekly = parseQuotaBucket(parsed, '::gemini-weekly', freshnessMinutes, now, verifySamples, forProtection);
    const accountEmail = fiveHour?.accountEmail || weekly?.accountEmail || '';
    return {
      available: Boolean(fiveHour || weekly),
      path: filePath,
      engine: 'json',
      accountEmail,
      fiveHour,
      weekly,
      byok: fallbackByok
    };
  } catch {
    return { available: false, path: filePath, accountEmail: '', fiveHour: null, weekly: null, byok: fallbackByok };
  }
}

/**
 * 读取天工自有额度多周期留档历史（支持 30天/90天/1年/全部，优先冷热分库 SQLite，自动附加跨周期基线与健康度评估）
 */
export function readQuotaHistory({
  quotaSamplesPath,
  dataDir,
  appDataDir,
  bucketId = '',
  pool = '',
  window = '',
  accountEmail = '',
  rangeDays = 30,
  includeCheckpoints = true,
  limit = 500,
  freshnessMinutes = 10,
  now = Date.now()
} = {}) {
  if (!quotaSamplesPath) {
    const fromStore = queryQuotaHistoryFromStore({
      dataDir,
      appDataDir,
      bucketId,
      pool,
      window,
      accountEmail,
      rangeDays,
      includeCheckpoints,
      limit,
      freshnessMinutes,
      now
    });
    if (fromStore) {
      const { baselines, cycles } = buildQuotaBaselinesAndHealth(fromStore.cycles);
      const effectiveByok = fromStore.byok?.detected
        ? normalizeByokState(fromStore.byok)
        : readEffectiveByokState({ quotaSamplesPath, dataDir, appDataDir });
      return {
        ...fromStore,
        byok: effectiveByok,
        baselines,
        cycles
      };
    }
  }

  const hasExplicitRange = rangeDays !== null && rangeDays !== undefined && typeof rangeDays !== 'boolean' && String(rangeDays).trim() !== '';
  const parsedRange = hasExplicitRange ? Number(rangeDays) : NaN;
  const safeRangeDays = Number.isFinite(parsedRange) && parsedRange >= 0
    ? Math.round(parsedRange)
    : 30;

  const filePath = quotaSamplesPath || getDefaultQuotaSamplesPath({ dataDir, appDataDir });
  if (!filePath || !existsSync(filePath)) {
    return {
      available: false,
      path: filePath,
      engine: 'json',
      rangeDays: safeRangeDays,
      hotRetentionDays: HOT_RETENTION_DAYS,
      accounts: [],
      baselines: {},
      usageRhythm: {},
      cycles: [],
      storageStats: { engine: 'json', hotRetentionDays: HOT_RETENTION_DAYS, hotRows: 0, archiveYears: [], queriedArchiveYears: [] }
    };
  }
  try {
    const rawText = readFileSyncWithRetry(filePath);
    if (rawText === null) {
      return {
        available: false,
        path: filePath,
        engine: 'json',
        rangeDays: safeRangeDays,
        hotRetentionDays: HOT_RETENTION_DAYS,
        accounts: [],
        baselines: {},
        cycles: [],
        storageStats: { engine: 'json', hotRetentionDays: HOT_RETENTION_DAYS, hotRows: 0, archiveYears: [], queriedArchiveYears: [] }
      };
    }
    const parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
    if (!Array.isArray(parsed)) {
      return {
        available: false,
        path: filePath,
        engine: 'json',
        rangeDays: safeRangeDays,
        hotRetentionDays: HOT_RETENTION_DAYS,
        accounts: [],
        baselines: {},
        cycles: [],
        storageStats: { engine: 'json', hotRetentionDays: HOT_RETENTION_DAYS, hotRows: 0, archiveYears: [], queriedArchiveYears: [] }
      };
    }
    const filterBucket = String(bucketId || '').trim().toLowerCase();
    const filterPool = String(pool || '').trim().toLowerCase();
    const filterWindow = String(window || '').trim().toLowerCase();
    const filterAccount = String(accountEmail || '').trim().toLowerCase();
    const fromMs = safeRangeDays > 0 ? Math.max(0, now - safeRangeDays * 24 * 3600 * 1000) : 0;
    const safeLimit = Math.max(1, Math.min(5000, Number(limit) || 500));

    const allFormatted = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string') continue;
      const formatted = formatQuotaCycleEntry(item, freshnessMinutes, now);
      if (!formatted) continue;
      allFormatted.push({
        formatted,
        checkpoints: Array.isArray(item.checkpoints) ? item.checkpoints : []
      });
    }
    allFormatted.sort((a, b) => {
      const actDiff = (b.formatted.active ? 1 : 0) - (a.formatted.active ? 1 : 0);
      if (actDiff !== 0) return actDiff;
      return Number(b.formatted.lastAt || 0) - Number(a.formatted.lastAt || 0);
    });

    const accountsSet = new Set();
    const filteredCycles = [];
    for (const row of allFormatted) {
      if (row.formatted.accountEmail) {
        accountsSet.add(row.formatted.accountEmail);
      }
      if (filterBucket && row.formatted.bucketId.toLowerCase() !== filterBucket) continue;
      if (filterPool && filterPool !== 'all' && row.formatted.poolKey !== filterPool) continue;
      if (filterWindow && row.formatted.window !== filterWindow) continue;
      if (filterAccount === '__legacy__') {
        if (row.formatted.accountEmail) continue;
      } else if (filterAccount && row.formatted.accountEmail.toLowerCase() !== filterAccount) {
        continue;
      }
      if (fromMs > 0 && !row.formatted.active) {
        const refMs = Math.max(Number(row.formatted.resetTimeMs || 0), Number(row.formatted.lastAt || 0));
        if (refMs > 0 && refMs < fromMs) continue;
      }
      filteredCycles.push(
        includeCheckpoints
          ? { ...row.formatted, checkpoints: row.checkpoints }
          : row.formatted
      );
    }

    const sliced = filteredCycles.slice(0, safeLimit);
    const { baselines, cycles } = buildQuotaBaselinesAndHealth(sliced);
    const jsonByok = readEffectiveByokState({ quotaSamplesPath, dataDir, appDataDir });
    return {
      available: cycles.length > 0,
      path: filePath,
      engine: 'json',
      rangeDays: safeRangeDays,
      hotRetentionDays: HOT_RETENTION_DAYS,
      accounts: Array.from(accountsSet),
      baselines,
      usageRhythm: {},
      byok: jsonByok,
      cycles,
      storageStats: {
        engine: 'json',
        hotRetentionDays: HOT_RETENTION_DAYS,
        hotRows: allFormatted.length,
        archiveYears: [],
        queriedArchiveYears: []
      }
    };
  } catch {
    return {
      available: false,
      path: filePath,
      engine: 'json',
      rangeDays: safeRangeDays,
      hotRetentionDays: HOT_RETENTION_DAYS,
      accounts: [],
      baselines: {},
      usageRhythm: {},
      cycles: [],
      storageStats: { engine: 'json', hotRetentionDays: HOT_RETENTION_DAYS, hotRows: 0, archiveYears: [], queriedArchiveYears: [] }
    };
  }
}

/**
 * 按需读取单条额度周期的完整 checkpoints 轨迹明细（SQLite 热库优先，未命中自动穿透按年冷库，或回退旧 JSON）
 */
export function readQuotaCycleDetail({
  cycleKey = '',
  quotaSamplesPath,
  dataDir,
  appDataDir,
  resetTimeMs = 0,
  lastAt = 0,
  freshnessMinutes = 10,
  now = Date.now()
} = {}) {
  const key = String(cycleKey || '').trim();
  if (!key) {
    return { available: false, cycleKey: '', cycle: null, checkpoints: [] };
  }
  if (!quotaSamplesPath) {
    const fromStore = readQuotaCycleDetailFromStore(key, {
      dataDir,
      appDataDir,
      resetTimeMs,
      lastAt,
      freshnessMinutes,
      now
    });
    if (fromStore.available || fromStore.invalid) return fromStore;
  }

  const filePath = quotaSamplesPath || getDefaultQuotaSamplesPath({ dataDir, appDataDir });
  if (!filePath || !existsSync(filePath)) {
    return { available: false, cycleKey: key, cycle: null, checkpoints: [] };
  }
  try {
    const rawText = readFileSyncWithRetry(filePath);
    if (rawText === null) return { available: false, cycleKey: key, cycle: null, checkpoints: [] };
    const parsed = JSON.parse(rawText.replace(/^\uFEFF/, ''));
    if (!Array.isArray(parsed)) return { available: false, cycleKey: key, cycle: null, checkpoints: [] };
    for (const item of parsed) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string') continue;
      if (buildCycleKey(item) !== key) continue;
      const cycle = formatQuotaCycleEntry(item, freshnessMinutes, now);
      const checkpoints = Array.isArray(item.checkpoints) ? item.checkpoints : [];
      return { available: Boolean(cycle), cycleKey: key, cycle, checkpoints };
    }
    return { available: false, cycleKey: key, cycle: null, checkpoints: [] };
  } catch {
    return { available: false, cycleKey: key, cycle: null, checkpoints: [] };
  }
}
