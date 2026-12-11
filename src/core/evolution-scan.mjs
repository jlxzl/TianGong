/**
 * 天工（TianGong）主动演进语义提炼：主题聚类扫描、审阅水位与定点取证
 * - scan：按报错类别把原始摩擦线索聚为主题，附命令/报错样本、涉及会话、已修复示例与已覆盖清单（只读）
 * - mark-reviewed：按 scan 返回的 untilId / cutoffTs 确定性重算同一批线索并标记已审阅（含窗口外过期线索）
 * - evidence：按聚类键定点抽取 transcript 上下文（失败输出与随后的处置步骤）
 * - 零第三方依赖、Fail-Open、UTF-8 无 BOM
 */

import { closeSync, existsSync, openSync, readdirSync, readSync, statSync, unlinkSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry, sleepSyncMs } from './atomic-fs.mjs';
import { getAntigravityRoot } from './antigravity-db.mjs';
import {
  SHELL_LEVEL_ERROR_CATEGORIES,
  classifyErrorCategory,
  isNoiseErrorCategory
} from './error-fingerprint.mjs';
import { EVOLVE_SIGNAL_TYPES } from './evolution-contract.mjs';
import { evaluateSingleMemoryAnchors } from './evolution-engine.mjs';
import {
  getEvolutionDbPath,
  openEvolutionDb,
  readWorkspaceMeta,
  recordWorkspaceMeta
} from './evolution-store.mjs';
import {
  canonicalEditFileKey,
  extractCommandOutcome,
  extractToolCallsFromEntry,
  isAgentScratchPath
} from './friction-collector.mjs';
import { resolvePluginDataDir } from './friction-log.mjs';
import { extractCommandProgram, isSafeConversationId } from './insights-contract.mjs';
import { normalizeWorkspaceRoot, workspaceHash as computeWorkspaceHash } from './workspace-key.mjs';

const DAY_MS = 24 * 3600 * 1000;
export const SCAN_MAX_CLUSTERS = 60;
export const SEMANTIC_EVOLVE_ROTATION_COOLDOWN_MS = 2 * 3600 * 1000;
const MAX_SAMPLES_MULTI = 3;
const MAX_SAMPLES_SINGLE = 1;
const MAX_CLUSTER_CONVERSATIONS = 8;
const MAX_CLUSTER_FIXES = 2;
const MAX_CLUSTER_FINGERPRINTS = 10;
const MAX_COVERAGE_INBOX = 60;
const MAX_COVERAGE_MEMORIES = 80;
const SAMPLE_CMD_CHARS = 220;
const SAMPLE_ERR_CHARS = 280;
const SINGLE_CMD_CHARS = 140;
const SINGLE_ERR_CHARS = 180;
const EVIDENCE_DEFAULT_ITEMS = 4;
const EVIDENCE_MAX_ITEMS = 6;
const EVIDENCE_FOCUS_CHARS = 1500;
const EVIDENCE_STEP_CHARS = 360;
const EVIDENCE_BEFORE_STEPS = 2;
const EVIDENCE_AFTER_STEPS = 6;
const EVIDENCE_TIMELINE_MAX = 14;
const MAX_TRANSCRIPT_READ_BYTES = 24 * 1024 * 1024;
const UPDATE_CHUNK_SIZE = 400;
const REVIEW_TICKET_DIR = 'evolve-review';
const REVIEW_TICKET_TTL_MS = 3 * DAY_MS;
const MAX_REVIEW_TICKET_BYTES = 4 * 1024 * 1024;
const MAX_BUSY_RETRIES = 6;

const SHELL_LEVEL_SET = new Set(SHELL_LEVEL_ERROR_CATEGORIES);
const SCRIPT_RUNNERS = new Set(['node', 'python', 'python3', 'py', 'pwsh', 'powershell', 'bun', 'deno', 'tsx', 'ts-node']);
const CMD_WRAPPER_RE = /^command exited with code \d+\.?\s*(?:command output:)?\s*/i;
const HEADER_LINE_RE = /^(?:Created At|Completed At):[^\n]*\n?/gim;

const CATEGORY_HINTS = Object.freeze({
  pwsh_parser_error: 'PowerShell 提前解析内联脚本中的引号、正则方括号或花括号导致语法错误',
  module_not_found: '模块或依赖解析失败（常见于临时脚本位置、裸包名或相对路径导入）',
  test_failure: '测试失败：开发迭代中的正常红灯不必沉淀，仅当同一测试跨会话反复失败或暴露共性陷阱时提炼',
  inline_script_syntax: '内联脚本（node -e / python -c 等）语法错误，多与 Shell 转义有关',
  regex_parse_error: '正则表达式在传参或转义后被破坏',
  unknown_cli_option: 'CLI 子命令或参数用法错误',
  path_not_found: '路径或文件不存在（含软链接目录、错误相对路径）',
  permission_denied: '权限不足或文件被占用',
  build_error: '编译或类型检查失败：多为开发迭代，仅反复出现的同类陷阱值得沉淀',
  runtime_error: '运行时类型或引用错误',
  network_error: '网络抖动或外部服务不可达：通常属一次性环境故障，默认剔除',
  timeout: '执行超时',
  git_error: 'Git 操作失败',
  other: '未归类报错（按原始指纹聚合）',
  repeat_file_edit: '同一文件在单会话内被反复编辑（>=4 次）：需结合取证判断是正常迭代还是反复试错',
  gate_intercept: '天工门禁拦截：反复拦截可能意味着流程习惯需调整或门禁阈值需校准',
  review_defect: '审查发现的缺陷模式'
});

// =============================================================================
// 1. 通用辅助
// =============================================================================

function normalizeNowMs(now) {
  const n = Number(now);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : Date.now();
}

function clip(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

function stripCommandWrapper(text) {
  return String(text ?? '').replace(HEADER_LINE_RE, '').trim().replace(CMD_WRAPPER_RE, '').trim();
}

function safeParseObject(raw) {
  try {
    const val = JSON.parse(String(raw || '{}'));
    return val && typeof val === 'object' && !Array.isArray(val) ? val : {};
  } catch {
    return {};
  }
}

function safeParseArray(raw) {
  try {
    const val = JSON.parse(String(raw || '[]'));
    return Array.isArray(val) ? val : [];
  } catch {
    return [];
  }
}

function toIso(ms) {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString().replace(/\.\d{3}Z$/, 'Z') : '';
}

function resolveSinceDays(sinceDays) {
  const n = Number(sinceDays);
  return Number.isFinite(n) && n > 0 ? n : 7;
}

function resolveWorkspace(workspaceRoot) {
  const normRoot = normalizeWorkspaceRoot(workspaceRoot, { collapseWorktree: true, requireExists: true });
  const wsHash = computeWorkspaceHash(normRoot, { requireExists: false });
  return { normRoot, wsHash };
}

function displayPathForWorkspace(rawPath, normRoot) {
  const p = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!p) return '';
  try {
    const rel = relative(resolve(normRoot), resolve(p)).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !/^[A-Za-z]:/.test(rel)) return rel;
  } catch {
    // 无法计算相对路径时保留原路径
  }
  return p;
}

function resolveCommandTool(command, program) {
  const prog = String(program || '').trim().toLowerCase();
  if (!SCRIPT_RUNNERS.has(prog)) return prog || 'unknown';
  const tokens = String(command || '').match(/"[^"]*"|'[^']*'|\S+/g) || [];
  for (let i = 1; i < tokens.length && i < 8; i += 1) {
    const tok = tokens[i].replace(/^["']|["']$/g, '');
    if (!tok || tok.startsWith('-')) continue;
    if (/\.(?:m?js|cjs|ts|py|ps1)$/i.test(tok)) {
      return `${prog}/${basename(tok.replace(/\\/g, '/')).toLowerCase()}`;
    }
    break;
  }
  return prog;
}

function extractTestTarget(command, program) {
  const text = String(command || '');
  const m = /([\w.-]+\.test\.[cm]?[jt]sx?)/i.exec(text);
  if (m) return m[1].toLowerCase();
  if (/\b(?:npm|pnpm|yarn)\s+(?:run\s+)?test\b/i.test(text)) return 'npm-test';
  return String(program || '').trim().toLowerCase() || 'unknown';
}

// =============================================================================
// 2. 主题聚类与确定性线索选取
// =============================================================================

/**
 * 计算单条原始线索的聚类描述（噪声线索返回 { noise: true }）
 */
export function deriveSignalCluster(row, payload = null) {
  const type = String(row?.signal_type ?? row?.signalType ?? '').trim();
  const fp = String(row?.fingerprint || '').trim();
  const data = payload && typeof payload === 'object' ? payload : safeParseObject(row?.payload_json);

  if (type === 'cmd_fail') {
    const errText = [data.errorSummary, data.normalizedError].filter(Boolean).join('\n') || String(row?.target || '');
    const category = classifyErrorCategory(errText);
    if (isNoiseErrorCategory(category)) return { noise: true, category };
    const command = String(data.command || row?.target || '');
    const program = String(data.program || '').trim().toLowerCase() ||
      String(extractCommandProgram(command.replace(/^[\s"'`]+/, '')) || '').trim().toLowerCase() ||
      'unknown';
    if (category === 'other') {
      return { key: `cmd_fail:${program}:fp:${fp || 'none'}`, type, category, tool: program };
    }
    if (SHELL_LEVEL_SET.has(category)) {
      return { key: `cmd_fail:${category}`, type, category, tool: '' };
    }
    if (category === 'test_failure') {
      const target = extractTestTarget(command, program);
      return { key: `cmd_fail:test_failure:${target}`, type, category, tool: target };
    }
    if (category === 'unknown_cli_option') {
      const tool = resolveCommandTool(command, program);
      return { key: `cmd_fail:unknown_cli_option:${tool}`, type, category, tool };
    }
    return { key: `cmd_fail:${category}:${program}`, type, category, tool: program };
  }

  if (type === 'repeat_file_edit') {
    const filePath = String(data.filePath || row?.target || '');
    if (isAgentScratchPath(filePath)) return { noise: true, category: 'noise_agent_scratch' };
    const fileKey = fp || canonicalEditFileKey(filePath) || 'unknown';
    return { key: `repeat_file_edit:${fileKey}`, type, category: 'repeat_file_edit', tool: '' };
  }

  if (type === 'gate_intercept') {
    const rule = String(data.rule || fp || row?.target || 'unknown').trim() || 'unknown';
    return { key: `gate_intercept:${rule}`, type, category: 'gate_intercept', tool: rule };
  }

  const fallback = fp || clip(row?.target, 60) || 'unknown';
  return { key: `${type || 'signal'}:${fallback}`, type, category: type || 'other', tool: '' };
}

function compareClusters(a, b) {
  return (b.convLast.size - a.convLast.size) ||
    (b.ids.length - a.ids.length) ||
    (b.lastTs - a.lastTs) ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
}

function loadEvolveSelection(db, { wsHash, cutoffTs, untilId, includeProcessed = false }) {
  const types = [...EVOLVE_SIGNAL_TYPES];
  const placeholders = types.map(() => '?').join(', ');
  const processedClause = includeProcessed ? '' : 'AND processed = 0';
  const rows = db.prepare(`
    SELECT id, ts, conversation_id, signal_type, target, fingerprint, payload_json
    FROM friction_signals
    WHERE workspace_hash = ? ${processedClause}
      AND id <= ? AND ts >= ?
      AND signal_type IN (${placeholders})
    ORDER BY ts ASC, id ASC
  `).all(wsHash, untilId, cutoffTs, ...types);

  const clusterMap = new Map();
  const noiseIds = [];
  const noiseByCategory = {};
  for (const row of rows) {
    const payload = safeParseObject(row.payload_json);
    const desc = deriveSignalCluster(row, payload);
    if (desc.noise) {
      noiseIds.push(Number(row.id));
      noiseByCategory[desc.category] = (noiseByCategory[desc.category] || 0) + 1;
      continue;
    }
    let cluster = clusterMap.get(desc.key);
    if (!cluster) {
      cluster = {
        key: desc.key,
        type: desc.type,
        category: desc.category,
        tool: desc.tool,
        ids: [],
        rows: [],
        convLast: new Map(),
        fingerprints: new Set(),
        firstTs: Number.POSITIVE_INFINITY,
        lastTs: 0
      };
      clusterMap.set(desc.key, cluster);
    }
    const ts = Number(row.ts) || 0;
    cluster.ids.push(Number(row.id));
    cluster.rows.push({ row, payload });
    const cid = String(row.conversation_id || '').trim();
    if (cid) cluster.convLast.set(cid, Math.max(cluster.convLast.get(cid) || 0, ts));
    if (row.fingerprint) cluster.fingerprints.add(String(row.fingerprint));
    cluster.firstTs = Math.min(cluster.firstTs, ts);
    cluster.lastTs = Math.max(cluster.lastTs, ts);
  }

  const clusters = [...clusterMap.values()].sort(compareClusters);
  return { rows, clusters, noiseIds, noiseByCategory };
}

function loadExpiredIds(db, { wsHash, cutoffTs, untilId }) {
  const types = [...EVOLVE_SIGNAL_TYPES];
  const placeholders = types.map(() => '?').join(', ');
  return db.prepare(`
    SELECT id FROM friction_signals
    WHERE workspace_hash = ? AND processed = 0 AND id <= ? AND ts < ?
      AND signal_type IN (${placeholders})
  `).all(wsHash, untilId, cutoffTs, ...types).map((r) => Number(r.id));
}

function pickSampleRows(rows, limit) {
  const sorted = [...rows].sort((a, b) => (Number(b.row.ts) - Number(a.row.ts)) || (Number(b.row.id) - Number(a.row.id)));
  const picked = [];
  const usedConvs = new Set();
  for (const item of sorted) {
    if (picked.length >= limit) break;
    const cid = String(item.row.conversation_id || '');
    if (usedConvs.has(cid)) continue;
    usedConvs.add(cid);
    picked.push(item);
  }
  for (const item of sorted) {
    if (picked.length >= limit) break;
    if (!picked.includes(item)) picked.push(item);
  }
  return picked;
}

function renderSample({ row, payload }, type, compact, normRoot) {
  const base = { conv: String(row.conversation_id || ''), at: toIso(row.ts) };
  if (type === 'cmd_fail') {
    return {
      ...base,
      cmd: clip(payload.command || row.target, compact ? SINGLE_CMD_CHARS : SAMPLE_CMD_CHARS),
      err: clip(stripCommandWrapper(payload.errorSummary || payload.normalizedError || ''), compact ? SINGLE_ERR_CHARS : SAMPLE_ERR_CHARS)
    };
  }
  if (type === 'repeat_file_edit') {
    return {
      ...base,
      file: displayPathForWorkspace(payload.filePath || row.target, normRoot),
      edits: Number(payload.editCount || 0)
    };
  }
  if (type === 'gate_intercept') {
    return {
      ...base,
      target: clip(payload.eventTarget || row.target, 120),
      reason: clip(payload.reason || '', compact ? SINGLE_ERR_CHARS : SAMPLE_ERR_CHARS)
    };
  }
  return { ...base, target: clip(row.target, 160) };
}

function buildFixIndex(db, { wsHash, cutoffTs, untilId }) {
  const index = new Map();
  try {
    const rows = db.prepare(`
      SELECT conversation_id, fingerprint, payload_json
      FROM friction_signals
      WHERE workspace_hash = ? AND signal_type = 'cmd_fail_then_fix' AND ts >= ? AND id <= ?
      ORDER BY ts DESC, id DESC
      LIMIT 400
    `).all(wsHash, cutoffTs, untilId);
    for (const r of rows) {
      const fp = String(r.fingerprint || '').trim();
      if (!fp) continue;
      const p = safeParseObject(r.payload_json);
      if (!p.failedCommand || !p.successCommand) continue;
      if (!index.has(fp)) index.set(fp, []);
      index.get(fp).push({
        conv: String(r.conversation_id || ''),
        failed: clip(p.failedCommand, 160),
        fixed: clip(p.successCommand, 160)
      });
    }
  } catch {
    // 修复示例仅为辅助信息，读取失败不影响扫描
  }
  return index;
}

function renderCluster(cluster, fixIndex, normRoot) {
  const sessions = cluster.convLast.size;
  const multi = sessions >= 2 || cluster.ids.length >= 2;
  const conversations = [...cluster.convLast.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_CLUSTER_CONVERSATIONS)
    .map(([cid]) => cid);
  const samples = pickSampleRows(cluster.rows, multi ? MAX_SAMPLES_MULTI : MAX_SAMPLES_SINGLE)
    .map((item) => renderSample(item, cluster.type, !multi, normRoot));

  const out = {
    key: cluster.key,
    type: cluster.type,
    category: cluster.category,
    count: cluster.ids.length,
    sessions,
    lastAt: toIso(cluster.lastTs)
  };
  if (cluster.firstTs !== cluster.lastTs) out.firstAt = toIso(cluster.firstTs);
  if (cluster.tool) out.tool = cluster.tool;
  if (sessions > 1) out.conversations = conversations;
  out.samples = samples;
  if (cluster.type === 'cmd_fail') {
    out.fingerprints = [...cluster.fingerprints].slice(0, MAX_CLUSTER_FINGERPRINTS);
    const fixes = [];
    for (const fp of cluster.fingerprints) {
      for (const fix of fixIndex.get(fp) || []) {
        if (fixes.length >= MAX_CLUSTER_FIXES) break;
        fixes.push(fix);
      }
      if (fixes.length >= MAX_CLUSTER_FIXES) break;
    }
    if (fixes.length > 0) out.fixes = fixes;
  }
  return out;
}

function loadCoverage(db, wsHash) {
  const seen = new Set();
  const out = [];
  try {
    const inboxRows = db.prepare(`
      SELECT title, target_kind, status FROM evolution_inbox
      WHERE workspace_hash = ? AND status IN ('pending', 'approved')
      ORDER BY created_ms DESC LIMIT ?
    `).all(wsHash, MAX_COVERAGE_INBOX);
    for (const r of inboxRows) {
      const title = String(r.title || '').trim();
      if (!title || seen.has(title)) continue;
      seen.add(title);
      out.push({ title, kind: `${r.target_kind}/${r.status}` });
    }
  } catch {
    // 覆盖清单为辅助信息，失败时返回已收集部分
  }
  try {
    const memRows = db.prepare(`
      SELECT title, scope FROM project_memories
      WHERE status = 'active' AND (workspace_hash = ? OR scope IN ('global', 'stack'))
      ORDER BY updated_ms DESC LIMIT ?
    `).all(wsHash, MAX_COVERAGE_MEMORIES);
    for (const r of memRows) {
      const title = String(r.title || '').trim();
      if (!title || seen.has(title)) continue;
      seen.add(title);
      out.push({ title, kind: `memory/${r.scope}` });
    }
  } catch {
    // 同上
  }
  return out;
}

function emptyTotals() {
  return {
    pendingSignals: 0,
    windowSignals: 0,
    presentedSignals: 0,
    noiseSignals: 0,
    expiredSignals: 0,
    clusters: 0,
    presentedClusters: 0,
    truncatedClusters: 0,
    noiseByCategory: {}
  };
}

// =============================================================================
// 3. scan：主题扫描（只读数据库，写入本轮审阅票据）
// =============================================================================

function getReviewTicketPath(dataDir, wsHash, untilId, cutoffTs) {
  return join(dataDir, REVIEW_TICKET_DIR, `${wsHash}-${untilId}-${cutoffTs}.json`);
}

function pruneReviewTickets(dataDir, nowMs) {
  try {
    const dir = join(dataDir, REVIEW_TICKET_DIR);
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const p = join(dir, name);
      try {
        if (nowMs - statSync(p).mtimeMs > REVIEW_TICKET_TTL_MS) unlinkSync(p);
      } catch {
        // 单个票据清理失败不影响扫描
      }
    }
  } catch {
    // Fail-Open
  }
}

/**
 * 记录本轮实际呈现给提炼会话的线索 ID，mark-reviewed 据此精确标记，避免审阅期间后台回填或新线索导致误标
 */
function writeReviewTicket(dataDir, ticket, nowMs) {
  try {
    pruneReviewTickets(dataDir, nowMs);
    atomicWriteFileSync(
      getReviewTicketPath(dataDir, ticket.workspaceHash, ticket.untilId, ticket.cutoffTs),
      `${JSON.stringify(ticket)}\n`
    );
    return true;
  } catch {
    return false;
  }
}

function readReviewTicket(dataDir, wsHash, untilId, cutoffTs) {
  const p = getReviewTicketPath(dataDir, wsHash, untilId, cutoffTs);
  try {
    if (!existsSync(p) || statSync(p).size > MAX_REVIEW_TICKET_BYTES) return null;
    const raw = readFileSyncWithRetry(p);
    if (typeof raw !== 'string' || raw.charCodeAt(0) === 0xfeff) return null;
    const t = JSON.parse(raw);
    if (!t || t.workspaceHash !== wsHash || t.untilId !== untilId || t.cutoffTs !== cutoffTs) return null;
    const toIds = (arr) => (Array.isArray(arr) ? arr.map(Number).filter((n) => Number.isInteger(n) && n > 0 && n <= untilId) : []);
    return {
      path: p,
      presentedIds: toIds(t.presentedIds),
      noiseIds: toIds(t.noiseIds),
      expiredIds: toIds(t.expiredIds),
      truncatedClusters: Number(t.truncatedClusters || 0)
    };
  } catch {
    return null;
  }
}

function isSqliteBusyError(err) {
  const msg = String(err?.message || err?.errstr || '').toUpperCase();
  const code = String(err?.errcode ?? err?.code ?? '').toUpperCase();
  return msg.includes('SQLITE_BUSY') || msg.includes('DATABASE IS LOCKED') || code.includes('SQLITE_BUSY');
}

function runBusyRetry(fn) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_BUSY_RETRIES; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_BUSY_RETRIES && isSqliteBusyError(err)) {
        sleepSyncMs(25 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

/**
 * 只读扫描工作区近 N 天待审阅摩擦线索，聚类为主题并附样本、修复示例、已覆盖清单与锚点健康度
 * （绝不建库、绝不写库；仅在插件数据目录写入本轮审阅票据）
 */
export function scanWorkspaceEvolution({
  dataDir,
  workspaceRoot,
  sinceDays = 7,
  now = Date.now()
} = {}) {
  const { normRoot, wsHash } = resolveWorkspace(workspaceRoot);
  const safeSinceDays = resolveSinceDays(sinceDays);
  const nowMs = normalizeNowMs(now);
  const cutoffTs = Math.trunc(nowMs - safeSinceDays * DAY_MS);
  const resolvedDataDir = resolvePluginDataDir(dataDir);
  const meta = readWorkspaceMeta(wsHash, { dataDir: resolvedDataDir });

  const result = {
    workspaceHash: wsHash,
    workspaceRoot: normRoot,
    sinceDays: safeSinceDays,
    dbExists: false,
    lastReviewAt: toIso(meta?.lastEvolveReviewMs),
    sessions: 0,
    totals: emptyTotals(),
    hints: {},
    clusters: [],
    coverage: [],
    review: null,
    anchorsChecked: 0,
    staleAnchors: [],
    staleAnchorCount: 0
  };

  let db = null;
  try {
    db = openEvolutionDb({ dataDir: resolvedDataDir, readOnly: true });
    if (!db) return result;
    result.dbExists = true;

    const untilId = Number(db.prepare('SELECT MAX(id) AS m FROM friction_signals').get()?.m || 0);
    const selection = loadEvolveSelection(db, { wsHash, cutoffTs, untilId });
    const presented = selection.clusters.slice(0, SCAN_MAX_CLUSTERS);
    const expiredIds = loadExpiredIds(db, { wsHash, cutoffTs, untilId });
    const fixIndex = buildFixIndex(db, { wsHash, cutoffTs, untilId });

    const sessions = new Set();
    for (const c of selection.clusters) {
      for (const cid of c.convLast.keys()) sessions.add(cid);
    }

    result.sessions = sessions.size;
    result.totals = {
      pendingSignals: selection.rows.length + expiredIds.length,
      windowSignals: selection.rows.length,
      presentedSignals: presented.reduce((sum, c) => sum + c.ids.length, 0),
      noiseSignals: selection.noiseIds.length,
      expiredSignals: expiredIds.length,
      clusters: selection.clusters.length,
      presentedClusters: presented.length,
      truncatedClusters: Math.max(0, selection.clusters.length - presented.length),
      noiseByCategory: selection.noiseByCategory
    };
    result.clusters = presented.map((c) => renderCluster(c, fixIndex, normRoot));
    for (const c of presented) {
      const hint = CATEGORY_HINTS[c.category] || CATEGORY_HINTS[c.type];
      if (hint && !result.hints[c.category]) result.hints[c.category] = hint;
    }
    result.coverage = loadCoverage(db, wsHash);
    result.review = { untilId, cutoffTs };
    writeReviewTicket(resolvedDataDir, {
      schemaVersion: 1,
      workspaceHash: wsHash,
      untilId,
      cutoffTs,
      createdMs: nowMs,
      presentedIds: presented.flatMap((c) => c.ids),
      noiseIds: selection.noiseIds,
      expiredIds,
      truncatedClusters: result.totals.truncatedClusters
    }, nowMs);

    const memRows = db.prepare(`
      SELECT id, title, code_anchors_json
      FROM project_memories
      WHERE workspace_hash = ? AND status = 'active'
    `).all(wsHash);
    const absRoot = resolve(normRoot);
    const pkgDepsCache = { value: undefined };
    for (const m of memRows) {
      const anchors = safeParseArray(m.code_anchors_json);
      if (anchors.length === 0) continue;
      result.anchorsChecked += anchors.length;
      const evalRes = evaluateSingleMemoryAnchors({ codeAnchors: anchors }, absRoot, pkgDepsCache);
      if (evalRes.stale) {
        result.staleAnchors.push({
          memoryId: Number(m.id),
          title: String(m.title || ''),
          reasons: evalRes.reasons
        });
      }
    }
    result.staleAnchorCount = result.staleAnchors.length;
    return result;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

// =============================================================================
// 4. mark-reviewed：确定性标记本轮已审阅线索
// =============================================================================

/**
 * 标记本轮已审阅线索：优先按 scan 写入的审阅票据精确标记实际呈现的主题、噪声与过期线索；
 * 票据缺失时按 untilId / cutoffTs 确定性重算同一批线索。调用方（CLI）负责持有独占锁
 */
export function markWorkspaceEvolveReviewed({
  dataDir,
  workspaceRoot,
  untilId,
  cutoffTs,
  now = Date.now()
} = {}) {
  const safeUntilId = Number(untilId);
  const safeCutoffTs = Number(cutoffTs);
  if (!Number.isInteger(safeUntilId) || safeUntilId < 0) {
    throw new Error(`--until-id 必须为非负整数，收到：${String(untilId)}`);
  }
  if (!Number.isInteger(safeCutoffTs) || safeCutoffTs <= 0) {
    throw new Error(`--cutoff-ts 必须为正整数毫秒时间戳，收到：${String(cutoffTs)}`);
  }

  const { normRoot, wsHash } = resolveWorkspace(workspaceRoot);
  const nowMs = normalizeNowMs(now);
  const resolvedDataDir = resolvePluginDataDir(dataDir);
  const summary = {
    workspaceHash: wsHash,
    marked: 0,
    presentedSignals: 0,
    noiseSignals: 0,
    expiredSignals: 0,
    truncatedClusters: 0,
    source: 'none'
  };

  if (existsSync(getEvolutionDbPath(resolvedDataDir))) {
    const ticket = readReviewTicket(resolvedDataDir, wsHash, safeUntilId, safeCutoffTs);
    const db = openEvolutionDb({ dataDir: resolvedDataDir });
    try {
      runBusyRetry(() => {
        db.exec('BEGIN IMMEDIATE;');
        try {
          let presentedIds;
          let noiseIds;
          let expiredIds;
          let truncatedClusters;
          if (ticket) {
            ({ presentedIds, noiseIds, expiredIds, truncatedClusters } = ticket);
          } else {
            const selection = loadEvolveSelection(db, { wsHash, cutoffTs: safeCutoffTs, untilId: safeUntilId });
            const presented = selection.clusters.slice(0, SCAN_MAX_CLUSTERS);
            presentedIds = presented.flatMap((c) => c.ids);
            noiseIds = selection.noiseIds;
            expiredIds = loadExpiredIds(db, { wsHash, cutoffTs: safeCutoffTs, untilId: safeUntilId });
            truncatedClusters = Math.max(0, selection.clusters.length - presented.length);
          }
          const ids = [...presentedIds, ...noiseIds, ...expiredIds];
          let marked = 0;
          for (let i = 0; i < ids.length; i += UPDATE_CHUNK_SIZE) {
            const chunk = ids.slice(i, i + UPDATE_CHUNK_SIZE);
            const placeholders = chunk.map(() => '?').join(', ');
            const res = db.prepare(
              `UPDATE friction_signals SET processed = 1 WHERE processed = 0 AND workspace_hash = ? AND id IN (${placeholders})`
            ).run(wsHash, ...chunk);
            marked += Number(res?.changes || 0);
          }
          db.exec('COMMIT;');
          summary.marked = marked;
          summary.presentedSignals = presentedIds.length;
          summary.noiseSignals = noiseIds.length;
          summary.expiredSignals = expiredIds.length;
          summary.truncatedClusters = truncatedClusters;
          summary.source = ticket ? 'ticket' : 'recompute';
        } catch (err) {
          try { db.exec('ROLLBACK;'); } catch { /* noop */ }
          throw err;
        }
      });
    } finally {
      db.close();
    }
    if (ticket) {
      try { unlinkSync(ticket.path); } catch { /* 票据清理失败不影响结果，过期后由 scan 清理 */ }
    }
  }

  recordWorkspaceMeta(wsHash, {
    workspaceRoot: normRoot,
    lastEvolveReviewMs: nowMs,
    dataDir: resolvedDataDir,
    now: nowMs
  });
  return summary;
}

// =============================================================================
// 5. evidence：按聚类键定点抽取 transcript 上下文
// =============================================================================

function readTranscriptEntries(transcriptPath) {
  let fd = null;
  try {
    const st = statSync(transcriptPath);
    if (!st.isFile() || st.size <= 0) return [];
    const size = Number(st.size);
    const start = size > MAX_TRANSCRIPT_READ_BYTES ? size - MAX_TRANSCRIPT_READ_BYTES : 0;
    const buf = Buffer.allocUnsafe(size - start);
    fd = openSync(transcriptPath, 'r');
    const bytesRead = readSync(fd, buf, 0, buf.length, start);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    const entries = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (obj && typeof obj === 'object') entries.push(obj);
      } catch {
        // 损坏行跳过
      }
    }
    return entries;
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

function entryTsMs(entry) {
  if (typeof entry?.ts === 'number' && Number.isFinite(entry.ts)) return Math.trunc(entry.ts);
  const parsed = Date.parse(String(entry?.created_at || entry?.timestamp || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

function unquoteArg(val) {
  if (typeof val !== 'string') {
    if (val === null || val === undefined) return '';
    try { return JSON.stringify(val); } catch { return String(val); }
  }
  const s = val.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // 保留原文本
    }
  }
  return s;
}

function summarizeToolCalls(entry) {
  const calls = Array.isArray(entry?.tool_calls) ? entry.tool_calls : [];
  return calls.slice(0, 4).map((tc) => {
    const name = String(tc?.name || '').trim();
    const args = tc?.args && typeof tc.args === 'object' ? tc.args : {};
    const pick = args.CommandLine ?? args.Path ?? args.TargetFile ?? args.Query ?? args.Prompt ??
      args.Message ?? args.Content ?? Object.values(args)[0] ?? '';
    return clip(`${name} ${unquoteArg(pick)}`, EVIDENCE_STEP_CHARS);
  });
}

function describeEntry(entry, maxChars = EVIDENCE_STEP_CHARS, { full = false } = {}) {
  const type = String(entry?.type || '').toUpperCase();
  if (type === 'PLANNER_RESPONSE') {
    const calls = summarizeToolCalls(entry);
    if (calls.length > 0) return `调用: ${calls.join(' | ')}`;
    return `说明: ${clip(entry?.content, maxChars)}`;
  }
  if (type === 'GENERIC') {
    const content = String(entry?.content || '');
    const outcome = extractCommandOutcome(content);
    if (outcome.kind === 'fail' || outcome.kind === 'success') {
      const label = outcome.kind === 'fail' ? '失败输出' : '成功输出';
      return `${label}: ${clip(stripCommandWrapper(content), maxChars)}`;
    }
    return `输出: ${clip(stripCommandWrapper(content), full ? maxChars : Math.min(maxChars, 160))}`;
  }
  return `${type || 'STEP'}: ${clip(entry?.content, maxChars)}`;
}

function findAnchorIndex(entries, signalTs, preferType) {
  let bestIdx = -1;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (preferType && String(e?.type || '').toUpperCase() !== preferType) continue;
    const diff = Math.abs(entryTsMs(e) - signalTs);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function buildEditTimeline(entries, filePath) {
  const targetKey = canonicalEditFileKey(filePath);
  const timeline = [];
  if (!targetKey) return timeline;
  let pendingCommand = null;
  for (const entry of entries) {
    const type = String(entry?.type || '').toUpperCase();
    if (type === 'PLANNER_RESPONSE') {
      for (const call of extractToolCallsFromEntry(entry)) {
        if (call.editPaths.some((p) => canonicalEditFileKey(p) === targetKey)) {
          timeline.push(`${toIso(entryTsMs(entry))} 编辑 ${call.toolName}`);
        }
        if (call.kind === 'command' && call.command) pendingCommand = call.command;
      }
    } else if (type === 'GENERIC' && pendingCommand) {
      const outcome = extractCommandOutcome(String(entry?.content || ''));
      if (outcome.kind === 'fail' || outcome.kind === 'success') {
        const tail = outcome.kind === 'fail' ? ` -> 失败: ${clip(stripCommandWrapper(outcome.cleanText), 160)}` : ' -> 成功';
        timeline.push(`${toIso(entryTsMs(entry))} 命令 ${clip(pendingCommand, 120)}${tail}`);
      }
      pendingCommand = null;
    }
  }
  if (timeline.length > EVIDENCE_TIMELINE_MAX) {
    return [...timeline.slice(0, 4), `…省略 ${timeline.length - EVIDENCE_TIMELINE_MAX + 4} 项…`, ...timeline.slice(-(EVIDENCE_TIMELINE_MAX - 5))];
  }
  return timeline;
}

function buildEvidenceItem({ row, payload }, cluster, brainDir, transcriptCache, normRoot) {
  const conv = String(row.conversation_id || '').trim();
  const signalTs = Number(row.ts) || 0;
  const item = {
    ...renderSample({ row, payload }, cluster.type, false, normRoot),
    transcriptFound: false
  };
  if (!conv || !isSafeConversationId(conv)) return item;

  if (!transcriptCache.has(conv)) {
    const transcriptPath = join(brainDir, conv, '.system_generated', 'logs', 'transcript.jsonl');
    transcriptCache.set(conv, existsSync(transcriptPath) ? readTranscriptEntries(transcriptPath) : []);
  }
  const entries = transcriptCache.get(conv);
  if (!entries || entries.length === 0) return item;
  item.transcriptFound = true;

  if (cluster.type === 'repeat_file_edit') {
    item.timeline = buildEditTimeline(entries, payload.filePath || row.target);
    return item;
  }

  const anchorIdx = findAnchorIndex(entries, signalTs, cluster.type === 'cmd_fail' ? 'GENERIC' : '');
  if (anchorIdx < 0) return item;
  const before = [];
  for (let i = anchorIdx - 1; i >= 0 && before.length < EVIDENCE_BEFORE_STEPS; i -= 1) {
    if (String(entries[i]?.type || '').toUpperCase() === 'PLANNER_RESPONSE') {
      before.unshift(describeEntry(entries[i]));
    }
  }
  const after = [];
  for (let i = anchorIdx + 1; i < entries.length && after.length < EVIDENCE_AFTER_STEPS; i += 1) {
    const type = String(entries[i]?.type || '').toUpperCase();
    if (type !== 'PLANNER_RESPONSE' && type !== 'GENERIC') continue;
    after.push(describeEntry(entries[i]));
  }
  item.before = before;
  item.focus = describeEntry(entries[anchorIdx], EVIDENCE_FOCUS_CHARS, { full: true });
  item.after = after;
  return item;
}

/**
 * 按聚类键定点抽取对应会话的 transcript 上下文（失败输出、前序调用与随后的处置步骤）
 */
export function collectClusterEvidence({
  dataDir,
  appDataDir,
  workspaceRoot,
  clusterKey,
  sinceDays = 7,
  limit = EVIDENCE_DEFAULT_ITEMS,
  now = Date.now()
} = {}) {
  const key = String(clusterKey || '').trim();
  if (!key) throw new Error('缺少必需参数：--cluster <聚类键>');
  const { normRoot, wsHash } = resolveWorkspace(workspaceRoot);
  const safeSinceDays = resolveSinceDays(sinceDays);
  const nowMs = normalizeNowMs(now);
  const cutoffTs = Math.trunc(nowMs - safeSinceDays * DAY_MS);
  const safeLimit = Number.isFinite(Number(limit)) && Number(limit) > 0
    ? Math.min(EVIDENCE_MAX_ITEMS, Math.trunc(Number(limit)))
    : EVIDENCE_DEFAULT_ITEMS;
  const resolvedDataDir = resolvePluginDataDir(dataDir);

  let db = null;
  let cluster = null;
  let availableKeys = [];
  try {
    db = openEvolutionDb({ dataDir: resolvedDataDir, readOnly: true });
    if (!db) {
      return { workspaceHash: wsHash, cluster: key, found: false, items: [], availableKeys: [] };
    }
    const untilId = Number(db.prepare('SELECT MAX(id) AS m FROM friction_signals').get()?.m || 0);
    const pending = loadEvolveSelection(db, { wsHash, cutoffTs, untilId });
    cluster = pending.clusters.find((c) => c.key === key) || null;
    if (!cluster) {
      const all = loadEvolveSelection(db, { wsHash, cutoffTs, untilId, includeProcessed: true });
      cluster = all.clusters.find((c) => c.key === key) || null;
      availableKeys = pending.clusters.slice(0, 15).map((c) => c.key);
    }
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }

  if (!cluster) {
    return { workspaceHash: wsHash, cluster: key, found: false, items: [], availableKeys };
  }

  const brainDir = join(getAntigravityRoot(appDataDir), 'brain');
  const transcriptCache = new Map();
  const items = pickSampleRows(cluster.rows, safeLimit)
    .map((item) => buildEvidenceItem(item, cluster, brainDir, transcriptCache, normRoot));
  return {
    workspaceHash: wsHash,
    cluster: key,
    found: true,
    type: cluster.type,
    category: cluster.category,
    count: cluster.ids.length,
    sessions: cluster.convLast.size,
    hint: CATEGORY_HINTS[cluster.category] || CATEGORY_HINTS[cluster.type] || '',
    items
  };
}

// =============================================================================
// 6. 一键语义提炼目标工作区轮转排序
// =============================================================================

/**
 * 对按待审阅线索数降序的候选工作区做轮转排序：冷却期内刚拉起过提炼的工作区后移，避免长期独占
 * @param {Array<{workspaceHash: string, evolvePending: number}>} ranked
 * @param {{ getLastLaunchMs?: (wsHash: string) => number, now?: number, cooldownMs?: number }} [opts]
 */
export function orderSemanticEvolveCandidates(
  ranked,
  { getLastLaunchMs = null, now = Date.now(), cooldownMs = SEMANTIC_EVOLVE_ROTATION_COOLDOWN_MS } = {}
) {
  const list = Array.isArray(ranked) ? ranked.filter((r) => r && r.workspaceHash) : [];
  const nowMs = normalizeNowMs(now);
  return list
    .map((item, idx) => {
      const launchedAt = typeof getLastLaunchMs === 'function' ? Number(getLastLaunchMs(item.workspaceHash) || 0) : 0;
      const cooling = launchedAt > 0 && nowMs - launchedAt >= 0 && nowMs - launchedAt < cooldownMs;
      return { item, idx, cooling };
    })
    .sort((a, b) => (Number(a.cooling) - Number(b.cooling)) || (a.idx - b.idx))
    .map(({ item, cooling }) => ({ ...item, cooling }));
}
