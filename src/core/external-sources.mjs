/**
 * 天工（TianGong）外部来源接口（§2.4、§2.7）：可选、只读、单向的外部记忆导入
 * - 通用接口：状态、增量读取、已跳过清单、未关联清单、来源删除、连续读不到、转为天工记忆（见 memory-service.convertExternalMemory）
 * - 适配器：每个外部工具一个（现有 Claude），负责目录解析、存在性检查、列文件、解析与编码目录名匹配；接口本身与工具无关
 * - 静默原则：没装就当不存在（只做存在性检查，不创建、不读取、不写日志）；装了也不打扰；出错只记在导入状态里
 * - 导入是快照：真相仍是源文件；天工不往外部目录写任何内容
 * - 明细缓存：<天工目录>/state/imports/<来源>.json（UTF-8 无 BOM、原子写）；进度与导入数据在库内一起提交
 * - 零第三方运行时依赖，全链路 Fail-Open
 */

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry, withFileLockSync } from './atomic-fs.mjs';
import { claudeSourceAdapter } from './claude-source.mjs';
import { appendEvent } from './events.mjs';
import { readExternalDeliveryIds } from './external-delivery-state.mjs';
import {
  applyExternalImportOps,
  getMemoryIndexPath,
  listExternalMemoryRows,
  listRecordedWorkspaceMetas,
  normalizeExternalRefKey,
  readEvolutionMeta,
  readMemoryIndex,
  rebuildMemoryIndex
} from './evolution-store.mjs';
import { resolvePluginDataDir } from './friction-log.mjs';
import { redactCredentialsDeep } from './privacy-redact.mjs';
import { assertManagedFile, readTiangongConfig, resolveTiangongHomeForData, updateTiangongConfig, unsafeMemoryPath } from './tiangong-home.mjs';
import { normalizeWorkspaceRoot, workspaceHash as computeWorkspaceHash } from './workspace-key.mjs';

const DAY_MS = 24 * 3600 * 1000;

export const EXTERNAL_SOURCE_ADAPTERS = Object.freeze({
  [claudeSourceAdapter.id]: claudeSourceAdapter
});
export const EXTERNAL_SOURCE_IDS = Object.freeze(Object.keys(EXTERNAL_SOURCE_ADAPTERS));

/** 来源目录连续读不到超过该时长后停止送达（§2.7） */
export const EXTERNAL_UNREACHABLE_STOP_MS = 7 * DAY_MS;
/** 未开启导入时的低频检测间隔（Sidecar 启动时一次，之后每天一次） */
export const EXTERNAL_DETECT_INTERVAL_MS = DAY_MS;
/** 每轮最多读取正文的文件数（其余留到下一轮） */
export const DEFAULT_EXTERNAL_MAX_FILES_PER_ROUND = 200;

const STATE_VERSION = 2;
const MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_LIST_ITEMS = 500;

const SKIP_REASON_TEXT = Object.freeze({
  sensitive_path: '来源路径含疑似凭据，未读取或关联',
  too_large: '超出大小上限',
  encoding: '编码不对（不是 UTF-8 文本）',
  format: '格式错误（没有可用的正文）',
  read_error: '读取失败',
  not_file: '不是普通文件或指向目录之外'
});

function nowOf(now) {
  const n = Number(now);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : Date.now();
}

function getAdapter(sourceId) {
  const adapter = EXTERNAL_SOURCE_ADAPTERS[String(sourceId || '')];
  if (!adapter) throw new Error(`未知的外部来源：${sourceId}`);
  return adapter;
}

function homeOf({ tiangongHome, dataDir } = {}) {
  return tiangongHome || resolveTiangongHomeForData(dataDir);
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function sourceNameKey(name) {
  const raw = String(name || '');
  return process.platform === 'win32' ? raw.toLowerCase() : raw;
}

// =============================================================================
// 1. 配置（config.json 的 imports.<来源>）
// =============================================================================

/**
 * 读取外部来源配置：{ ok: true, enabled, links: { 编码目录名: 工作区路径 }, hintDismissedAt, everEnabledAt }
 * everEnabledAt 为第一次开启导入的时间：开启过又关闭的来源视为明确不要，不再低频检测，也不再出现一次性提示。
 * config.json 读不出时返回 { ok: false, code, message, backupPath }：开关状态未知，调用方不得当作「未开启」去停止送达或做检测
 */
export function readExternalSourceConfig(sourceId, opts = {}) {
  getAdapter(sourceId);
  const read = readTiangongConfig(homeOf(opts));
  if (!read.ok) return { ok: false, code: read.code, message: read.message, backupPath: read.backupPath || '' };
  const cfg = read.config;
  const raw = isPlainObject(cfg?.imports?.[sourceId]) ? cfg.imports[sourceId] : {};
  const links = {};
  if (isPlainObject(raw.links)) {
    for (const [k, v] of Object.entries(raw.links)) {
      if (unsafeMemoryPath(k) || unsafeMemoryPath(v)) continue;
      if (typeof v === 'string' && v.trim() && !['__proto__', 'constructor', 'prototype'].includes(k)) links[k] = v.trim();
    }
  }
  return {
    ok: true,
    enabled: raw.enabled === true,
    links,
    hintDismissedAt: Number(raw.hintDismissedAt) > 0 ? Number(raw.hintDismissedAt) : 0,
    everEnabledAt: Number(raw.everEnabledAt) > 0 ? Number(raw.everEnabledAt) : 0
  };
}

function configFailure(res) {
  return { ok: false, code: res?.code || 'CONFIG_WRITE_FAILED', message: res?.message || '写入天工配置文件失败', backupPath: res?.backupPath || '' };
}

/**
 * 只改 config.json 里 imports.<来源> 补丁出现的键；读不出时不写，返回错误
 */
function patchExternalSourceConfig(sourceId, patch, opts = {}) {
  return updateTiangongConfig({ imports: { [sourceId]: patch } }, homeOf(opts));
}

/**
 * 关闭记忆台里的一次性行内提示（关闭后不再出现）
 */
export function dismissExternalSourceHint(sourceId, opts = {}) {
  getAdapter(sourceId);
  const res = patchExternalSourceConfig(sourceId, { hintDismissedAt: nowOf(opts.now) }, opts);
  if (!res.ok) return configFailure(res);
  return { ok: true };
}

/**
 * 手动指定编码目录对应的工作区（workspaceRoot 为空表示取消手动关联）；下一轮同步按新关联改挂
 */
export function linkExternalProject(sourceId, projectKey, workspaceRoot, opts = {}) {
  getAdapter(sourceId);
  const key = String(projectKey || '').trim();
  if (!key || key.includes('/') || key.includes('\\') || key === '.' || key === '..') {
    return { ok: false, code: 'INVALID_PARAMS', message: '无效的来源项目目录名' };
  }
  const raw = String(workspaceRoot || '').trim();
  if (unsafeMemoryPath(key) || unsafeMemoryPath(raw)) {
    return { ok: false, code: 'SECRET_DETECTED', message: '关联路径含疑似凭据，请检查来源和工作区目录名' };
  }
  // 兼容旧配置中保留的项目名大小写。解除关联时一并清除等价键，不能在下次改名后恢复旧关联。
  const cfg = readExternalSourceConfig(sourceId, opts);
  if (!cfg.ok) return configFailure(cfg);
  const patch = Object.fromEntries(Object.keys(cfg.links).filter((k) => sourceNameKey(k) === sourceNameKey(key)).map((k) => [k, '']));
  if (!raw) {
    const cleared = patchExternalSourceConfig(sourceId, { links: { ...patch, [key]: '' } }, opts);
    if (!cleared.ok) return configFailure(cleared);
    return { ok: true, projectKey: key, workspaceRoot: '' };
  }
  if (!isAbsolute(raw)) return { ok: false, code: 'INVALID_PARAMS', message: '工作区路径必须是绝对路径' };
  let norm = '';
  try {
    norm = normalizeWorkspaceRoot(raw, { collapseWorktree: true, requireExists: true });
  } catch {
    return { ok: false, code: 'INVALID_WORKSPACE', message: `工作区路径不存在或无法访问：${raw}` };
  }
  const linked = patchExternalSourceConfig(sourceId, { links: { ...patch, [key]: norm } }, opts);
  if (!linked.ok) return configFailure(linked);
  return { ok: true, projectKey: key, workspaceRoot: norm, workspaceHash: computeWorkspaceHash(norm, { requireExists: false }) };
}

// =============================================================================
// 2. 导入状态文件
// =============================================================================

export function getExternalImportStatePath(sourceId, opts = {}) {
  return join(homeOf(opts), 'state', 'imports', `${sourceId}.json`);
}

function emptyState(sourceId) {
  return {
    version: STATE_VERSION,
    source: sourceId,
    detection: null,
    lastSyncAt: 0,
    lastSyncOkAt: 0,
    lastResult: null,
    hasImported: false,
    rootMissingSince: 0,
    files: {},
    projects: {},
    failures: {}
  };
}

/**
 * 读取导入状态（缺失、BOM、超限或损坏时返回空状态，不写盘）
 */
export function readExternalImportState(sourceId, opts = {}) {
  const empty = emptyState(sourceId);
  try {
    const p = getExternalImportStatePath(sourceId, opts);
    assertManagedFile(homeOf(opts), p);
    const st = statSync(p, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size <= 0 || st.size > MAX_STATE_BYTES) return empty;
    const buf = readFileSyncWithRetry(p, { encoding: null });
    if (!Buffer.isBuffer(buf) || (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf)) return empty;
    // 状态是可重建缓存。命中时清掉旧文件映射，不能把脱敏后的路径继续用作增量或删除依据。
    const checked = redactCredentialsDeep(JSON.parse(buf.toString('utf8')));
    const parsed = checked.value;
    if (!isPlainObject(parsed)) return empty;
    if (checked.count || checked.failed || parsed.version !== STATE_VERSION) {
      parsed.files = {};
      parsed.projects = {};
      parsed.failures = {};
    }
    return {
      ...empty,
      ...parsed,
      files: isPlainObject(parsed.files) ? parsed.files : {},
      projects: isPlainObject(parsed.projects) ? parsed.projects : {},
      failures: isPlainObject(parsed.failures) ? parsed.failures : {}
    };
  } catch {
    return empty;
  }
}

function writeExternalImportState(sourceId, state, opts = {}) {
  try {
    const p = getExternalImportStatePath(sourceId, opts);
    const lock = `${p}.lock`;
    const check = () => assertManagedFile(homeOf(opts), p);
    assertManagedFile(homeOf(opts), lock);
    withFileLockSync(lock, () => {
      check();
      const text = JSON.stringify({ ...state, version: STATE_VERSION, source: sourceId }, null, 2);
      if (Buffer.byteLength(text) + 1 > MAX_STATE_BYTES) throw new Error('导入明细超过大小上限');
      atomicWriteFileSync(p, `${text}\n`, { beforeReplace: check });
    }, { timeoutMs: 120 });
    return true;
  } catch {
    return false;
  }
}

function stateFileExists(sourceId, opts) {
  try {
    const path = getExternalImportStatePath(sourceId, opts);
    assertManagedFile(homeOf(opts), path);
    return Boolean(statSync(path, { throwIfNoEntry: false }));
  } catch {
    return false;
  }
}

// =============================================================================
// 3. 检测（存在性检查与低频检测）
// =============================================================================

/**
 * 存在性检查：只做一次文件状态检查（不读取、不创建、不写日志）
 */
export function probeExternalSource(sourceId, adapterOpts = {}) {
  return getAdapter(sourceId).probe(adapterOpts);
}

/**
 * 用户是否开启过该来源的导入：开启时记下的 everEnabledAt，或导入状态里已导入过记忆（开启导入才会导入）
 */
function hasEverEnabled(sourceId, cfg, ctxOpts, state = null) {
  if (cfg.everEnabledAt > 0) return true;
  return (state || readExternalImportState(sourceId, ctxOpts)).hasImported === true;
}

/**
 * 是否需要做低频检测：只对从未开启过导入的来源做（开启中的由同步负责）；开启过又关闭的视为明确不要该来源，
 * 不再检测，也不再提示——不论当时是否导入到了记忆。config.json 读不出时开关状态未知，不检测
 */
export function shouldDetectExternalSource(sourceId, opts = {}) {
  getAdapter(sourceId);
  const ctxOpts = { tiangongHome: homeOf(opts), dataDir: opts.dataDir };
  const cfg = readExternalSourceConfig(sourceId, ctxOpts);
  if (!cfg.ok || cfg.enabled) return false;
  return !hasEverEnabled(sourceId, cfg, ctxOpts);
}

/**
 * 低频检测（Sidecar 启动时与每天一次）：目录不存在时只有一次存在性检查；存在时只列目录与文件名统计有记忆的项目数，
 * 不读文件内容。目录不存在且从未记录过状态时不写任何文件
 */
export function detectExternalSource(sourceId, opts = {}) {
  const adapter = getAdapter(sourceId);
  const nowMs = nowOf(opts.now);
  const probe = adapter.probe(opts.adapterOpts || {});
  if (!probe.exists) {
    const detection = { checkedAt: nowMs, exists: false, projects: 0, memoryFiles: 0, code: probe.code || '' };
    if (stateFileExists(sourceId, opts)) {
      const state = readExternalImportState(sourceId, opts);
      state.detection = detection;
      writeExternalImportState(sourceId, state, opts);
    }
    return { ...detection, probeMs: probe.elapsedMs };
  }
  const counted = adapter.countMemories(probe.path);
  const detection = {
    checkedAt: nowMs,
    exists: true,
    projects: counted.ok ? counted.projects : 0,
    memoryFiles: counted.ok ? counted.memoryFiles : 0,
    code: counted.ok ? '' : counted.code
  };
  const state = readExternalImportState(sourceId, opts);
  state.detection = detection;
  writeExternalImportState(sourceId, state, opts);
  return { ...detection, probeMs: probe.elapsedMs };
}

// =============================================================================
// 4. 工作区关联
// =============================================================================

/**
 * 天工已知的工作区（记忆目录里的 workspace.json 与调用方观察到的工作区），规范化去重
 */
export function collectKnownWorkspaceRoots({ dataDir, extraRoots = [] } = {}) {
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    if (typeof raw !== 'string' || !raw.trim() || !isAbsolute(raw.trim()) || unsafeMemoryPath(raw)) return;
    let norm = '';
    try {
      norm = normalizeWorkspaceRoot(raw.trim(), { collapseWorktree: true, requireExists: false });
    } catch {
      return;
    }
    if (unsafeMemoryPath(norm)) return;
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(norm);
  };
  for (const r of Array.isArray(extraRoots) ? extraRoots : []) push(r);
  try {
    for (const meta of listRecordedWorkspaceMetas({ dataDir })) push(meta?.workspaceRoot);
  } catch {
    // Fail-Open
  }
  return out;
}

function resolveProjectLink(adapter, projectKey, links, knownRoots) {
  const manual = links.get(sourceNameKey(projectKey));
  if (manual) {
    try {
      const norm = normalizeWorkspaceRoot(manual, { collapseWorktree: true, requireExists: false });
      return { status: 'manual', workspaceRoot: norm, workspaceHash: computeWorkspaceHash(norm, { requireExists: false }), candidates: [] };
    } catch {
      return { status: 'unlinked', workspaceRoot: '', workspaceHash: '', candidates: [] };
    }
  }
  const match = adapter.matchProject(projectKey, knownRoots);
  if (match.status !== 'linked') {
    return { status: match.status, workspaceRoot: '', workspaceHash: '', candidates: match.candidates || [] };
  }
  try {
    return {
      status: 'linked',
      workspaceRoot: match.workspaceRoot,
      workspaceHash: computeWorkspaceHash(match.workspaceRoot, { requireExists: false }),
      candidates: []
    };
  } catch {
    return { status: 'unlinked', workspaceRoot: '', workspaceHash: '', candidates: [] };
  }
}

// =============================================================================
// 5. 同步
// =============================================================================

function errorCode(code) {
  return typeof code === 'string' && /^E[A-Z0-9_]{1,30}$/.test(code) ? code : 'UNKNOWN';
}

// 旧版的首败时间只在明细缓存中。首次升级仅接收已知字段；库中即使为空对象也优先于过期明细。
function readFailures(raw, legacy) {
  let parsed = legacy;
  if (raw) {
    try { parsed = JSON.parse(raw); } catch { /* 沿用明细中的有效记录 */ }
  }
  const failures = {};
  for (const [scope, f] of Object.entries(isPlainObject(parsed) ? parsed : {})) {
    if (scope !== 'root' && (!/^project:[^/\\]+$/.test(scope) || unsafeMemoryPath(scope))) continue;
    if (!Number.isSafeInteger(f?.since) || f.since <= 0) continue;
    const code = errorCode(f.code);
    const logged = Array.isArray(f.logged) ? [...new Set(f.logged.map(errorCode))] : f.logged ? [code] : [];
    failures[scope] = { since: f.since, lastAt: Number.isSafeInteger(f.lastAt) ? f.lastAt : f.since, code, logged };
  }
  return failures;
}

function noteFailure(state, scopeKey, error, nowMs, { warnings, sourceId, label }) {
  const prev = isPlainObject(state.failures[scopeKey]) ? state.failures[scopeKey] : null;
  const code = errorCode(error);
  const f = prev || { since: nowMs, logged: [] };
  f.lastAt = nowMs;
  f.code = code;
  if (!f.logged.includes(code)) {
    warnings.push({
      ts: nowMs,
      event: 'ExternalImport',
      rule: `${sourceId}_read_failed`,
      action: 'warn',
      target: scopeKey,
      reason: `${label} 记忆目录读取失败（${code}），继续使用上次读到的内容，连续 7 天读不到后停止送达`
    });
    f.logged.push(code);
  }
  state.failures[scopeKey] = f;
  return nowMs - Number(f.since || nowMs) >= EXTERNAL_UNREACHABLE_STOP_MS;
}

function rowsForProject(rows, projectKey) {
  const key = sourceNameKey(projectKey);
  return rows.filter((row) => sourceNameKey(row.projectKey) === key);
}

function rebuildAffectedIndexes(affected, { dataDir, now }) {
  const rebuilt = [];
  for (const wsHash of affected) {
    if (!wsHash) continue;
    try {
      const prev = readMemoryIndex(wsHash, { dataDir });
      const stackTags = Array.isArray(prev?.entries)
        ? [...new Set(prev.entries.filter((e) => e.scope === 'stack' && e.stackTag).map((e) => e.stackTag))]
        : [];
      let published = false;
      const next = rebuildMemoryIndex(wsHash, { dataDir, stackTags, now, onPublished: () => { published = true; } });
      if (!published) continue;
      // 写索引失败时底层仍返回内存里的结果。只把读回一致的工作区算作已重建。
      const stored = readMemoryIndex(wsHash, { dataDir });
      if (stored?.generatedMs === next.generatedMs && stored.entries.length === next.entries.length &&
          stored.entries.every((entry, i) => entry.id === next.entries[i].id)) rebuilt.push(wsHash);
    } catch {
      // 单个工作区索引重建失败不影响其余
    }
  }
  return rebuilt;
}

function stateOpsForRows(rows, state, reason) {
  const ids = rows.filter((r) => r.externalState !== state).map((r) => r.id);
  return ids.length > 0 ? [{ op: 'state', ids, state, reason }] : [];
}

// 每批项目一起翻文件页。只有正文额度耗尽的页需要再记一个页内位置，不保存未经检查的来源名。
function importCursor(value) {
  const offset = (v) => Number.isSafeInteger(v) && v > 0 ? v : 0;
  const reads = {};
  for (const [k, v] of Object.entries(isPlainObject(value?.reads) ? value.reads : {})) {
    if (/^\d{1,16}:\d{1,16}$/.test(k) && offset(v)) reads[k] = v;
  }
  return { project: offset(value?.project), file: offset(value?.file), reads };
}

// 库和送达索引分开落盘。上轮删除、暂停或去重后索引写失败，需要继续补建。
function pendingIndexes(source, changed, dataDir) {
  const affected = new Set([...source.pending, ...changed]);
  const inactiveIds = new Set();
  const workspaces = new Set();
  for (const row of source.allRows) {
    if (!row.workspaceHash) continue;
    if (row.externalState !== 'active') inactiveIds.add(row.id);
    workspaces.add(row.workspaceHash);
  }
  for (const hash of workspaces) {
    if (affected.has(hash)) continue;
    const index = readMemoryIndex(hash, { dataDir });
    if (!index || index.entries.some((e) => inactiveIds.has(e.id))) {
      affected.add(hash);
    } else if (index.entries.some(e => e.sourceType === 'external')) {
      // 旧版升级或许可丢失时也要从库重建，不从现有索引反推有效性。
      const ids = readExternalDeliveryIds(getMemoryIndexPath(hash, dataDir), resolvePluginDataDir({ dataDir }));
      if (index.entries.some(e => e.sourceType === 'external' && !ids.has(e.id))) affected.add(hash);
    }
  }
  return affected;
}

// 关闭与卸载都以数据库为准，不能依赖可能已丢失的导入缓存。独占锁或索引写入失败后，维护轮次继续补齐。
function pauseSource(sourceId, reason, counts, { dataDir, now }) {
  const base = { skipped: true, reason, counts, affectedWorkspaces: [] };
  try {
    const source = listExternalMemoryRows({ dataDir, importer: sourceId });
    if (!source.ok) return { ...base, ok: false, reason: 'pause_pending' };
    const active = source.allRows.filter((row) => row.externalState === 'active');
    const ops = stateOpsForRows(active, 'paused', reason);
    const applied = applyExternalImportOps(ops, { dataDir, importer: sourceId, now, expectedRevision: source.revision });
    if (applied.skipped) return { ...base, ok: false, reason: applied.reason };
    counts.stateChanges = applied.results[0]?.changed || 0;
    const affected = pendingIndexes(source, applied.affectedWorkspaces, dataDir);
    const rebuilt = rebuildAffectedIndexes(affected, { dataDir, now });
    if (rebuilt.length !== affected.size) return { ...base, ok: false, reason: 'index_pending', affectedWorkspaces: rebuilt };
    return { ...base, ok: true, affectedWorkspaces: rebuilt };
  } catch {
    return { ...base, ok: false, reason: 'pause_pending' };
  }
}

/**
 * 执行一轮外部来源同步：
 * - 未开启：不读取任何内容；此前导入过的外部记忆停止送达（paused）
 * - 来源目录不存在（未安装或已卸载）：停止送达（paused），不写日志
 * - 目录暂时读不到：继续用上次内容，同一个错误只记一次，连续 7 天读不到后停止送达（unreachable）
 * - 增量：按修改时间、大小判断是否需要读正文，读后按内容哈希判断是否真的变化；每轮最多读 maxFilesPerRound 个文件，
 *   超出大小上限的文件不读、记入已跳过
 * - 编码目录名对不上或有歧义的项目：导入但不关联工作区（不送达），记入未关联清单，可手动指定
 * - 已「转为天工记忆」的源文件不再跟随
 * - config.json 读不出：开关与手动关联都读不到，本轮什么都不做（不读外部目录、不停止送达、不写状态），返回 config_unreadable
 * 返回 { ok, skipped?, reason?, counts, affectedWorkspaces }
 */
export function syncExternalSource(sourceId, opts = {}) {
  const adapter = getAdapter(sourceId);
  const nowMs = nowOf(opts.now);
  const dataDir = opts.dataDir;
  const home = homeOf(opts);
  const ctxOpts = { tiangongHome: home, dataDir };
  const maxFiles = Math.max(1, Math.trunc(Number(opts.maxFilesPerRound) || DEFAULT_EXTERNAL_MAX_FILES_PER_ROUND));
  const cfg = readExternalSourceConfig(sourceId, ctxOpts);
  const counts = {
    projects: 0, files: 0, read: 0, imported: 0, updated: 0, unchanged: 0, skipped: 0, deleted: 0, deferred: 0,
    unlinkedProjects: 0, converted: 0, stateChanges: 0
  };

  if (!cfg.ok) {
    return { ok: false, skipped: true, reason: 'config_unreadable', code: cfg.code, message: cfg.message, counts, affectedWorkspaces: [] };
  }

  if (!cfg.enabled) {
    return pauseSource(sourceId, 'disabled', counts, { dataDir, now: nowMs });
  }

  const probe = adapter.probe(opts.adapterOpts || {});
  const state = readExternalImportState(sourceId, ctxOpts);
  state.lastSyncAt = nowMs;
  // 开关不是经 setExternalSourceEnabled 打开的（如手工改 config.json）：同步时补记「开启过」
  if (!cfg.everEnabledAt) {
    try {
      patchExternalSourceConfig(sourceId, { everEnabledAt: nowMs }, ctxOpts);
    } catch {
      // 补记失败不影响同步；导入过记忆后 hasImported 同样算开启过
    }
  }

  if (!probe.exists && !probe.code) {
    // 来源目录不存在：未安装或已卸载 -> 停止送达，不写日志
    if (!state.rootMissingSince) state.rootMissingSince = nowMs;
    const paused = pauseSource(sourceId, 'missing', counts, { dataDir, now: nowMs });
    if (!paused.ok) return paused;
    if (stateFileExists(sourceId, ctxOpts)) {
      state.lastResult = { at: nowMs, reason: 'missing', counts };
      writeExternalImportState(sourceId, state, ctxOpts);
    }
    return paused;
  }
  state.rootMissingSince = 0;

  const source = listExternalMemoryRows({ dataDir, importer: sourceId });
  if (!source.ok) return { ok: false, skipped: true, reason: 'db_unavailable', counts, affectedWorkspaces: [] };
  const { rows, allRows, converted } = source;
  const cursor = importCursor(source.cursor);
  const ops = [];
  const label = adapter.label;
  const warnings = [];
  const legacyFailures = !source.failures && Object.keys(state.failures).length > 0;
  state.failures = readFailures(source.failures, state.failures);
  const apply = (nextCursor = null) => {
    const changed = legacyFailures || JSON.stringify(state.failures) !== (source.failures || '{}');
    try {
      const result = applyExternalImportOps(ops, {
        dataDir, importer: sourceId, now: nowMs, cursor: nextCursor, expectedRevision: source.revision,
        failures: changed ? state.failures : null
      });
      if (result.skipped) {
        // 持有旧快照的轮次不能覆盖已提交的停送、首败时间或游标。
        const locked = result.reason === 'exclusive_lock';
        return {
          ok: locked && !changed, skipped: true, reason: result.reason, counts, affectedWorkspaces: [],
          message: locked ? '导入遇到独占锁，本轮未提交，下轮同步将重试' : '导入状态已变化，下轮同步将重试'
        };
      }
      for (const event of warnings) appendEvent(event, { dataDir });
      return result;
    } catch {
      return {
        ok: false, skipped: true, reason: 'import_write_failed', code: 'IMPORT_WRITE_FAILED',
        message: '导入记录或送达状态未能提交，下轮同步将重试', counts, affectedWorkspaces: []
      };
    }
  };

  // 根目录读不到：继续用上次内容，7 天后停止
  const listed = probe.code ? { ok: false, projects: [], code: probe.code } : adapter.listProjects(probe.path, cursor.project);
  if (!listed.ok) {
    const stop = noteFailure(state, 'root', listed.code, nowMs, { warnings, sourceId, label });
    if (stop) ops.push(...stateOpsForRows(allRows.filter((r) => r.externalState === 'active'), 'unreachable', 'unreachable_7d'));
    const applied = apply();
    if (applied.skipped) return applied;
    counts.stateChanges = applied.results[0]?.changed || 0;
    const affected = pendingIndexes(source, applied.affectedWorkspaces, dataDir);
    const rebuilt = rebuildAffectedIndexes(affected, { dataDir, now: nowMs });
    state.lastResult = { at: nowMs, reason: 'read_failed', code: listed.code || 'UNKNOWN', counts };
    if (!writeExternalImportState(sourceId, state, ctxOpts)) {
      return {
        ok: false, skipped: true, reason: 'state_write_failed', code: 'IMPORT_STATE_WRITE_FAILED',
        message: '来源读取失败，首败时间已记录，明细缓存未能保存，下轮同步将重试', counts, affectedWorkspaces: rebuilt
      };
    }
    return { ok: false, skipped: true, reason: 'read_failed', code: listed.code, counts, affectedWorkspaces: rebuilt };
  }
  delete state.failures.root;

  const knownRoots = collectKnownWorkspaceRoots({ dataDir, extraRoots: opts.workspaceRoots });
  const links = new Map(Object.entries(cfg.links).map(([k, v]) => [sourceNameKey(k), v]));
  const previousFiles = new Map(Object.entries(state.files).map(([k, v]) => [sourceNameKey(k), v]));
  const previousProjects = new Map(Object.entries(state.projects).map(([k, v]) => [sourceNameKey(k), v]));
  const seenRefKeys = new Set();
  const nextFiles = {};
  const nextProjects = Object.create(null);
  const deferredFiles = new Map();
  const failedProjects = new Set();
  const deferred = (key, file) => listed.deferred?.has(sourceNameKey(key)) || deferredFiles.get(sourceNameKey(key))?.has(sourceNameKey(file));
  const page = `${cursor.project}:${cursor.file}`;
  const readStart = cursor.reads[page] || 0;
  let nextFile = 0;
  let readBudget = maxFiles;
  const skipSource = (path, prior, reason = 'sensitive_path') => {
    const key = 'skipped-' + createHash('sha256').update(path).digest('hex').slice(0, 24);
    counts.skipped += 1;
    nextFiles[key] = { displayPath: key, status: 'skipped', reason, at: nowMs };
    for (const row of prior) seenRefKeys.add(normalizeExternalRefKey(row.externalRef));
    ops.push(...stateOpsForRows(prior.filter((r) => r.externalState === 'active'), 'paused', reason));
  };

  if (listed.unsafeDirectory) skipSource(probe.path, allRows, 'not_file');
  for (const project of listed.projects) {
    const projectKey = project.projectKey;
    if (project.unsafeDirectory || unsafeMemoryPath(projectKey) || unsafeMemoryPath(project.memoryDir)) {
      skipSource(project.memoryDir, rowsForProject(allRows, projectKey), project.unsafeDirectory ? 'not_file' : 'sensitive_path');
      continue;
    }
    const nameKey = sourceNameKey(projectKey);
    const link = resolveProjectLink(adapter, projectKey, links, knownRoots);
    const failureKey = `project:${nameKey}`;
    const filesRes = project.unreadable
      ? { ok: false, files: [], code: 'EACCES' }
      : adapter.listFiles(project.memoryDir, cursor.file);
    if (!filesRes.ok) {
      // 该项目的记忆目录读不到：保留上次内容与状态，7 天后停止送达
      failedProjects.add(failureKey);
      const stop = noteFailure(state, failureKey, filesRes.code, nowMs, { warnings, sourceId, label });
      const projectRows = rowsForProject(allRows, projectKey);
      for (const r of projectRows) seenRefKeys.add(normalizeExternalRefKey(r.externalRef));
      if (stop) ops.push(...stateOpsForRows(projectRows.filter((r) => r.externalState === 'active'), 'unreachable', 'unreachable_7d'));
      for (const [k, v] of Object.entries(state.files)) {
        if (v && sourceNameKey(v.projectKey) === nameKey) nextFiles[k] = v;
      }
      const previous = previousProjects.get(nameKey);
      nextProjects[projectKey] = { ...link, files: Number(previous?.files || 0), readFailed: true };
      continue;
    }
    if (!filesRes.files.length && !filesRes.deferred?.size) continue;
    counts.projects += 1;
    if (link.status !== 'linked' && link.status !== 'manual') counts.unlinkedProjects += 1;
    if (filesRes.deferred?.size) deferredFiles.set(nameKey, filesRes.deferred);
    nextFile = Math.max(nextFile, filesRes.nextOffset || 0);
    nextProjects[projectKey] = {
      ...link, files: filesRes.files.length + (filesRes.deferred?.size || 0)
    };

    for (const fileName of filesRes.files) {
      counts.files += 1;
      const filePath = join(project.memoryDir, fileName);
      const refKey = normalizeExternalRefKey(filePath);
      if (unsafeMemoryPath(fileName) || unsafeMemoryPath(filePath)) {
        skipSource(filePath, rows.has(refKey) ? [rows.get(refKey)] : []);
        continue;
      }
      seenRefKeys.add(refKey);
      const stateKey = `${projectKey}/${fileName}`;
      const cached = previousFiles.get(sourceNameKey(stateKey));
      const prev = isPlainObject(cached) ? cached : null;
      const displayPath = adapter.displayPath(projectKey, fileName);
      const base = { projectKey, fileName, displayPath, path: filePath };

      if (converted.has(refKey)) {
        counts.converted += 1;
        nextFiles[stateKey] = { ...base, status: 'converted', at: prev?.at || nowMs };
        continue;
      }
      if (!adapter.isFileInside(project.memoryDir, filePath)) {
        counts.skipped += 1;
        nextFiles[stateKey] = { ...base, status: 'skipped', reason: 'not_file', at: nowMs };
        continue;
      }
      let st;
      try {
        st = lstatSync(filePath).isSymbolicLink() ? statSync(filePath) : lstatSync(filePath);
      } catch (err) {
        counts.skipped += 1;
        nextFiles[stateKey] = { ...base, status: 'skipped', reason: 'read_error', code: String(err?.code || ''), at: nowMs };
        continue;
      }
      const row = rows.get(refKey) || null;
      if (row && row.externalState === 'dismissed') {
        counts.dismissed = (counts.dismissed || 0) + 1;
        nextFiles[stateKey] = { ...base, status: 'dismissed', at: prev?.at || nowMs, memoryId: row.id };
        continue;
      }
      const mtimeMs = Math.trunc(Number(st.mtimeMs || 0));
      const size = Number(st.size || 0);
      if (size > adapter.maxFileBytes) {
        counts.skipped += 1;
        nextFiles[stateKey] = { ...base, status: 'skipped', reason: 'too_large', size, mtimeMs, at: nowMs, memoryId: row?.id || 0 };
        continue;
      }
      // 即使修改时间与长度未变，改名后也需核对一次正文。旧缓存若对应同源的另一编号同样不能复用。
      const sameStat = !row?.needsTriggerRefresh && prev?.path === filePath && (!row || row.id === prev.memoryId) &&
        Number(prev.mtimeMs) === mtimeMs && Number(prev.size) === size;
      if (sameStat && (row || prev.status === 'skipped')) {
        // 修改时间与大小都没变：不读正文
        if (row) {
          if (row.externalState !== 'active') ops.push({ op: 'state', ids: [row.id], state: 'active', reason: 'source_available' });
          if (row.workspaceHash !== link.workspaceHash) ops.push({ op: 'relink', ids: [row.id], workspaceHash: link.workspaceHash });
        }
        if (prev.status === 'skipped') counts.skipped += 1;
        else counts.unchanged += 1;
        nextFiles[stateKey] = { ...prev, ...base, workspaceHash: link.workspaceHash };
        continue;
      }
      if (counts.files <= readStart || readBudget <= 0) {
        counts.deferred += 1;
        if (prev) nextFiles[stateKey] = prev;
        continue;
      }
      readBudget -= 1;
      if (!readBudget) cursor.reads[page] = counts.files;
      counts.read += 1;
      let buf;
      try {
        buf = readFileSync(filePath);
      } catch (err) {
        counts.skipped += 1;
        nextFiles[stateKey] = { ...base, status: 'skipped', reason: 'read_error', code: String(err?.code || ''), at: nowMs, memoryId: row?.id || 0 };
        continue;
      }
      const parsed = adapter.parseFile(buf, { filePath });
      if (!parsed.ok) {
        // 解析不了：跳过并写明原因；此前导入过的快照保持不变
        counts.skipped += 1;
        nextFiles[stateKey] = { ...base, status: 'skipped', reason: parsed.reason, size, mtimeMs, at: nowMs, memoryId: row?.id || 0 };
        continue;
      }
      // 旧版本曾从未脱敏原文中取词，即使文件哈希没变也要按源重建。
      const refreshTriggers = row && (row.needsTriggerRefresh || !prev);
      if (row && !refreshTriggers && row.contentHash === parsed.hash) {
        if (row.externalState !== 'active') ops.push({ op: 'state', ids: [row.id], state: 'active', reason: 'source_available' });
        if (row.workspaceHash !== link.workspaceHash) ops.push({ op: 'relink', ids: [row.id], workspaceHash: link.workspaceHash });
        counts.unchanged += 1;
        nextFiles[stateKey] = { ...base, status: 'imported', size, mtimeMs, hash: parsed.hash, memoryId: row.id, workspaceHash: link.workspaceHash, at: prev?.at || nowMs };
        continue;
      }
      ops.push({
        op: 'upsert',
        key: stateKey,
        reason: row ? '来源文件已修改' : `导入 ${label} 记忆`,
        record: {
          ...parsed.memory,
          refreshTriggers,
          externalRef: filePath,
          contentHash: parsed.hash,
          workspaceHash: link.workspaceHash,
          projectKey,
          fileName,
          displayPath
        }
      });
      nextFiles[stateKey] = { ...base, status: 'imported', size, mtimeMs, hash: parsed.hash, memoryId: row?.id || 0, workspaceHash: link.workspaceHash, at: nowMs, pending: true };
    }
  }

  // 仅保留目录枚举证实仍存在、但不在本页的条目。不能把缓存里的文件路径拿来直接探测。
  for (const key of Object.keys(state.failures)) {
    if (!failedProjects.has(key) && !listed.deferred?.has(key.slice('project:'.length))) delete state.failures[key];
  }
  for (const [key, project] of Object.entries(state.projects)) {
    if (listed.deferred?.has(sourceNameKey(key))) nextProjects[key] = project;
  }
  for (const [key, file] of Object.entries(state.files)) {
    if (isPlainObject(file) && deferred(file.projectKey, file.fileName)) nextFiles[key] = file;
  }

  // 来源文件被删除（所在项目目录能列出、文件已不在）：停止送达并标记「来源已删除」
  const deletedRows = [];
  const redundant = [];
  for (const row of allRows) {
    const refKey = normalizeExternalRefKey(row.externalRef);
    if (seenRefKeys.has(refKey) || deferred(row.projectKey, basename(row.externalRef))) {
      if (row.externalState === 'active' && (rows.get(refKey)?.id !== row.id || converted.has(refKey))) redundant.push(row);
      continue;
    }
    if (row.externalState === 'deleted' || row.externalState === 'dismissed') continue;
    deletedRows.push(row);
  }
  ops.push(...stateOpsForRows(redundant, 'paused', 'duplicate_source'));
  if (deletedRows.length > 0) {
    ops.push({ op: 'state', ids: deletedRows.map((r) => r.id), state: 'deleted', reason: 'source_deleted' });
  }
  // 保留已删除来源的状态条目（记忆详情显示来源状态）
  for (const [k, v] of Object.entries(state.files)) {
    if (nextFiles[k] || !isPlainObject(v)) continue;
    const refKey = v.path ? normalizeExternalRefKey(v.path) : '';
    if (refKey && rows.has(refKey) && !seenRefKeys.has(refKey)) {
      nextFiles[k] = { ...v, status: 'deleted', deletedAt: v.deletedAt || nowMs };
    }
  }

  if (readBudget > 0 || cursor.reads[page] === counts.files) delete cursor.reads[page];
  if (!nextFile) cursor.project = listed.nextOffset || 0;
  cursor.file = nextFile;
  const previous = importCursor(source.cursor);
  const moved = cursor.project !== previous.project || cursor.file !== previous.file ||
    cursor.reads[page] !== previous.reads[page];
  const applied = apply(moved ? cursor : null);
  if (applied.skipped) return applied;
  for (const row of deletedRows) {
    appendEvent({
      ts: nowMs,
      event: 'ExternalImport',
      rule: `${sourceId}_source_deleted`,
      action: 'info',
      target: row.projectKey || '',
      reason: `${label} 记忆来源文件已删除，记忆 #${row.id}「${row.title}」停止送达`
    }, { dataDir });
  }
  for (const res of applied.results) {
    if (res.op === 'upsert') {
      const entry = nextFiles[res.key];
      if (!res.ok) {
        if (entry) nextFiles[res.key] = { ...entry, status: 'skipped', reason: 'format', pending: false };
        counts.skipped += 1;
        continue;
      }
      if (res.skipped && res.reason === 'dismissed') {
        if (entry) nextFiles[res.key] = { ...entry, status: 'dismissed', memoryId: res.id, pending: false };
        counts.dismissed = (counts.dismissed || 0) + 1;
        continue;
      }
      if (entry) nextFiles[res.key] = { ...entry, memoryId: res.id, pending: false };
      if (res.created) counts.imported += 1;
      else if (res.updated) counts.updated += 1;
      else counts.unchanged += 1;
    } else if (res.op === 'state') {
      counts.stateChanges += res.changed;
      if (res.state === 'deleted') counts.deleted += res.changed;
    }
  }
  for (const k of Object.keys(nextFiles)) {
    if (nextFiles[k]?.pending !== undefined) delete nextFiles[k].pending;
  }
  const affected = pendingIndexes(source, applied.affectedWorkspaces, dataDir);
  const rebuilt = rebuildAffectedIndexes(affected, { dataDir, now: nowMs });
  const indexPending = rebuilt.length !== affected.size;

  state.files = nextFiles;
  state.projects = nextProjects;
  delete state.projectOffset;
  if (!indexPending) state.lastSyncOkAt = nowMs;
  state.hasImported = state.hasImported || counts.imported > 0 || rows.size > 0;
  state.lastResult = { at: nowMs, reason: indexPending ? 'index_pending' : '', counts };
  if (!state.detection || !state.detection.exists) {
    state.detection = { checkedAt: nowMs, exists: true, projects: counts.projects, memoryFiles: counts.files, code: '' };
  }
  if (!writeExternalImportState(sourceId, state, ctxOpts)) {
    return {
      ok: false, skipped: false, reason: 'state_write_failed', code: 'IMPORT_STATE_WRITE_FAILED',
      message: '本轮导入已提交，明细缓存未能保存，下轮同步将重试', counts, affectedWorkspaces: rebuilt
    };
  }
  if (indexPending) {
    return {
      ok: false, skipped: false, reason: 'index_pending', code: 'IMPORT_INDEX_PENDING',
      message: '导入记录已更新，送达索引尚未更新，下轮同步将重试', counts, affectedWorkspaces: rebuilt
    };
  }
  return { ok: true, skipped: false, reason: '', counts, affectedWorkspaces: rebuilt };
}

/**
 * 开启或关闭导入：关闭时立即停止送达（不读外部目录）；开启时由下一轮同步读取（调用方可紧接着调用 syncExternalSource）。
 * 第一次开启时记下 everEnabledAt，之后关闭即视为明确不要该来源。config.json 读不出或写不进时不改任何东西，返回错误
 */
export function setExternalSourceEnabled(sourceId, enabled, opts = {}) {
  getAdapter(sourceId);
  const nowMs = nowOf(opts.now);
  const on = enabled === true;
  const prev = readExternalSourceConfig(sourceId, opts);
  if (!prev.ok) return configFailure(prev);
  // 开启时记下；从开启状态关闭而还没有记录的（如开关由旧版本打开）关闭时补记
  const markEver = !prev.everEnabledAt && (on || prev.enabled);
  const written = patchExternalSourceConfig(sourceId, { enabled: on, ...(markEver ? { everEnabledAt: nowMs } : {}) }, opts);
  if (!written.ok) return configFailure(written);
  if (on) return { ok: true, enabled: true, affectedWorkspaces: [] };
  const res = syncExternalSource(sourceId, { ...opts, now: nowMs });
  if (!res.ok) {
    return {
      ...res, enabled: false, code: 'IMPORT_PAUSE_PENDING',
      message: '导入开关已关闭，暂停来源或重建送达索引尚未完成，下轮维护会重试'
    };
  }
  return { ok: true, enabled: false, affectedWorkspaces: res.affectedWorkspaces || [] };
}

// =============================================================================
// 6. 状态汇总（迁移与导入视图、记忆台一次性提示）
// =============================================================================

function describeFailure(f) {
  if (!isPlainObject(f)) return null;
  const since = Number(f.since || 0);
  return {
    since,
    lastAt: Number(f.lastAt || since),
    code: String(f.code || ''),
    stopped: since > 0 && Number(f.lastAt || since) - since >= EXTERNAL_UNREACHABLE_STOP_MS
  };
}

/**
 * 外部来源状态：开关、是否检测到、项目记忆数、已导入 / 已跳过 / 未关联 / 来源已删除清单、读取失败、上次同步时间、一次性提示
 * 只做一次存在性检查；目录存在且从未检测过时补一次只列文件名的检测。
 * config.json 读不出时开关状态未知：不检测、不提示，带 configError（enabled 为 false 只是占位，界面据 configError 禁用开关）
 */
export function getExternalSourceStatus(sourceId, opts = {}) {
  const adapter = getAdapter(sourceId);
  const nowMs = nowOf(opts.now);
  const ctxOpts = { tiangongHome: homeOf(opts), dataDir: opts.dataDir };
  const cfgRead = readExternalSourceConfig(sourceId, ctxOpts);
  const configError = cfgRead.ok ? null : { code: cfgRead.code, message: cfgRead.message, backupPath: cfgRead.backupPath || '' };
  const cfg = cfgRead.ok ? cfgRead : { enabled: false, links: {}, hintDismissedAt: 0, everEnabledAt: 0 };
  const probe = adapter.probe(opts.adapterOpts || {});
  let state = readExternalImportState(sourceId, ctxOpts);
  // 从未开启过导入的来源才做检测与一次性提示；开启过又关闭的视为明确不要；配置读不出时不检测、不提示
  const neverEnabled = !configError && !cfg.enabled && !hasEverEnabled(sourceId, cfg, ctxOpts, state);
  if (probe.exists && (!state.detection || !state.detection.exists) && opts.detect !== false && neverEnabled) {
    detectExternalSource(sourceId, { ...ctxOpts, adapterOpts: opts.adapterOpts, now: nowMs });
    state = readExternalImportState(sourceId, ctxOpts);
  }
  const files = Object.values(state.files).filter(isPlainObject);
  const skipped = files
    .filter((f) => f.status === 'skipped')
    .slice(0, MAX_LIST_ITEMS)
    .map((f) => ({
      file: f.displayPath || `${f.projectKey}/${f.fileName}`,
      reason: String(f.reason || ''),
      reasonText: SKIP_REASON_TEXT[f.reason] || String(f.reason || ''),
      at: Number(f.at || 0),
      memoryId: Number(f.memoryId || 0)
    }));
  const deleted = files.filter((f) => f.status === 'deleted').slice(0, MAX_LIST_ITEMS)
    .map((f) => ({ file: f.displayPath || `${f.projectKey}/${f.fileName}`, memoryId: Number(f.memoryId || 0), at: Number(f.deletedAt || 0) }));
  const unlinked = Object.entries(state.projects)
    .filter(([, p]) => isPlainObject(p) && p.status !== 'linked' && p.status !== 'manual')
    .slice(0, MAX_LIST_ITEMS)
    .map(([projectKey, p]) => ({
      projectKey,
      status: String(p.status || 'unlinked'),
      candidates: Array.isArray(p.candidates) ? p.candidates.slice(0, 8) : [],
      files: Number(p.files || 0)
    }));
  const projects = Object.entries(state.projects)
    .filter(([, p]) => isPlainObject(p))
    .slice(0, MAX_LIST_ITEMS)
    .map(([projectKey, p]) => ({
      projectKey,
      status: String(p.status || 'unlinked'),
      workspaceRoot: String(p.workspaceRoot || ''),
      workspaceHash: String(p.workspaceHash || ''),
      files: Number(p.files || 0),
      readFailed: Boolean(p.readFailed)
    }));
  const storedFailures = cfg.enabled ? readEvolutionMeta(`external_failures:${sourceId}`, ctxOpts) : '';
  const failures = Object.entries(readFailures(storedFailures, state.failures))
    .map(([scope, f]) => ({ scope, ...describeFailure(f) }))
    .filter((f) => f.since > 0);
  const detection = state.detection && isPlainObject(state.detection) ? state.detection : null;
  const projectsWithMemory = probe.exists ? Number(detection?.projects || 0) : 0;
  return {
    id: sourceId,
    label: adapter.label,
    enabled: cfg.enabled,
    available: probe.exists,
    configDir: unsafeMemoryPath(probe.path) ? '' : probe.path,
    probeCode: probe.code || '',
    probeMs: probe.elapsedMs,
    hasProjectMemories: projectsWithMemory > 0,
    detection,
    lastSyncAt: Number(state.lastSyncAt || 0),
    lastSyncOkAt: Number(state.lastSyncOkAt || 0),
    counts: {
      imported: files.filter((f) => f.status === 'imported').length,
      skipped: skipped.length,
      unlinked: unlinked.length,
      deleted: deleted.length,
      converted: files.filter((f) => f.status === 'converted').length
    },
    skipped,
    deleted,
    unlinked,
    projects,
    links: cfg.links,
    readFailure: failures.length > 0 ? failures : null,
    configError,
    hint: {
      show: neverEnabled && probe.exists && projectsWithMemory > 0 && !cfg.hintDismissedAt,
      projects: projectsWithMemory
    }
  };
}

/**
 * 全部外部来源的状态（面板一次取齐）
 */
export function listExternalSourceStatuses(opts = {}) {
  return EXTERNAL_SOURCE_IDS.map((id) => {
    try {
      return getExternalSourceStatus(id, opts);
    } catch (err) {
      return { id, label: id, enabled: false, available: false, error: String(err?.message || err) };
    }
  });
}
