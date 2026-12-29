/**
 * 天工（TianGong）仓库共享经验同步：<仓库>/.tiangong/memory.json（随 Git 共享的天工记忆）-> 统一索引
 * - 内容层是仓库文件，evolution.db 只做送达与检索索引；增量判断按文件修改时间、大小与条目聚合哈希
 * - 增量状态落在宿主插件数据目录 projects/<工作区哈希>/repo-memory-sync.json（宿主侧缓存，原子写、无 BOM）；升级时由数据归位从
 *   0.22.3 的桥接水位转写而来的状态带 verifyIndex，第一次同步只补库里缺的与改过的条目，不把已有条目整体重写一遍
 * - 严格拒绝 BOM、非法 JSON、结构不符与超限文件；只读源文件，不改写仓库
 * - 外部工具的记忆（如 Claude）不在这里处理，见 external-sources.mjs
 * - 零第三方运行时依赖，全链路 Fail-Open
 */

import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { readFileSyncWithRetry } from './atomic-fs.mjs';
import { parseLosslessJson } from './checked-json.mjs';
import {
  MAX_MEMORY_BODY_CHARS,
  MAX_MEMORY_ERROR_SIGNATURES,
  MAX_MEMORY_GLOBS,
  MAX_MEMORY_KEYWORDS,
  MEMORY_TYPES
} from './evolution-contract.mjs';
import { resolvePluginDataDir } from './friction-log.mjs';
import { findTriggerCredentials, redactCredentialsDeep, redactCredentialText } from './privacy-redact.mjs';
import { isManagedHomePath, readManagedRecord, unsafeMemoryPath } from './tiangong-home.mjs';
import { ensureRepoTiangongMigrated, getRepoTiangongPath, REPO_REL } from './repo-tiangong.mjs';
import { decodeUtf8Text } from './text-file-encoding.mjs';
import { normalizeWorkspaceRoot, workspaceHash } from './workspace-key.mjs';
import { sharedEntryHash, sharedMemoryTitle } from './repo-memory-key.mjs';

export const MAX_REPO_MEMORY_FILE_BYTES = 256 * 1024;
export const REPO_MEMORY_SYNC_STATE_FILENAME = 'repo-memory-sync.json';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// 旧水位只证明同步过正文，不能证明库中有逐条原件摘要。沿用原字段，首次升级时必须复核。
const ENTRY_HASH_PREFIX = 'entries-v1:';

function hasBomPrefix(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return false;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return true;
  return (buf[0] === 0xfe && buf[1] === 0xff) || (buf[0] === 0xff && buf[1] === 0xfe);
}

function safeTruncateChars(text, maxChars) {
  const raw = String(text || '');
  if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
  if (raw.length <= maxChars) return raw;
  let end = maxChars;
  const prev = raw.charCodeAt(end - 1);
  const curr = raw.charCodeAt(end);
  if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) end -= 1;
  return raw.slice(0, end).trimEnd();
}

function sanitizeStringList(list, maxItems, maxItemChars = 120, { normalizeSlash = false } = {}) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string' || item.includes('[已脱敏:') || findTriggerCredentials(item).length) continue;
    let val = item.trim();
    if (!val) continue;
    if (normalizeSlash) val = val.replace(/\\/g, '/').replace(/^\.\/+/, '');
    val = safeTruncateChars(val, maxItemChars);
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
    if (out.length >= maxItems) break;
  }
  return out;
}

/**
 * 文本字段先脱敏再截断（仓库文件可被手工编辑，凭据跨截断点时不留残片）
 */
function safeText(value, maxChars) {
  return safeTruncateChars(redactCredentialText(String(value ?? '')).trim(), maxChars);
}

/**
 * 条目内容哈希：sha256(scope | 标题 | 归一化正文)
 */
export function computeRepoMemoryContentHash(scope, title, guidance) {
  const normScope = String(scope || '').trim();
  const normTitle = String(title || '').trim().replace(/\s+/g, ' ');
  const normGuidance = String(guidance || '').trim().replace(/\s+/g, ' ');
  return createHash('sha256').update(`${normScope}|${normTitle}|${normGuidance}`, 'utf8').digest('hex');
}

function computeAggregateEntriesHash(items) {
  const parts = items.map((item) => `${computeRepoMemoryContentHash(item.scope, item.title, item.guidance)}:${item.category || ''}:${item.contentHash}`);
  return ENTRY_HASH_PREFIX + createHash('sha256').update(parts.join('\n'), 'utf8').digest('hex');
}

/**
 * 解析并校验仓库共享经验 .tiangong/memory.json（拒绝 BOM、非法 JSON、结构不符与超限文件）
 */
export function parseRepoMemoryFile(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MAX_REPO_MEMORY_FILE_BYTES) {
    return { ok: false, entries: [], reason: 'empty_or_oversize' };
  }
  if (hasBomPrefix(buf)) return { ok: false, entries: [], reason: 'bom_rejected' };
  const text = decodeUtf8Text(buf);
  if (text === null) return { ok: false, entries: [], reason: 'invalid_encoding' };
  let parsed;
  try {
    parsed = parseLosslessJson(text);
  } catch {
    return { ok: false, entries: [], reason: 'invalid_json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, entries: [], reason: 'invalid_root' };
  if (parsed.version !== 1 || !Array.isArray(parsed.entries)) return { ok: false, entries: [], reason: 'invalid_schema' };

  const entries = [];
  for (const entry of parsed.entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    // 先按完整条目的语境识别，不能让取值在截断或路径规范化后脱离原来的口令标签。
    const { value: raw, failed } = redactCredentialsDeep(entry);
    if (failed) return { ok: false, entries: [], reason: 'credential_check_failed' };
    const title = sharedMemoryTitle(raw.title);
    const guidance = safeText(raw.guidance, MAX_MEMORY_BODY_CHARS);
    if (!title || !guidance) continue;
    const category = safeText(raw.category || 'general', 64) || 'general';
    const codeAnchors = Array.isArray(raw.codeAnchors)
      ? raw.codeAnchors
          .filter((a) => a && typeof a === 'object' && !Array.isArray(a) && typeof a.file === 'string' && !unsafeMemoryPath(a.file))
          .slice(0, 10)
          .map((a) => ({
            file: safeTruncateChars(a.file.trim().replace(/\\/g, '/'), 200),
            line: Number.isInteger(Number(a.line)) && Number(a.line) > 0 ? Math.trunc(Number(a.line)) : 1,
            snippet: safeText(a.snippet, 80)
          }))
      : [];
    const memoryType = MEMORY_TYPES.includes(String(raw.memoryType || raw.type || ''))
      ? String(raw.memoryType || raw.type)
      : (MEMORY_TYPES.includes(category) ? category : 'lesson');
    const triggers = Array.isArray(raw.triggers)
      ? raw.triggers
          .filter((tr) => tr && typeof tr === 'object' && typeof tr.kind === 'string' && typeof tr.value === 'string')
          .filter((tr) => !unsafeMemoryPath(tr.kind) && !tr.value.includes('[已脱敏:') && !findTriggerCredentials(tr.value).length)
          .slice(0, 50)
          .map((tr) => ({ kind: tr.kind.trim(), value: safeTruncateChars(tr.value.trim(), 160) }))
      : [];
    entries.push({
      scope: 'project_shared',
      contentHash: sharedEntryHash(entry),
      sourceType: 'native',
      category,
      memoryType,
      title,
      guidance,
      ...(typeof raw.description === 'string' && raw.description.trim() ? { description: safeText(raw.description, 200) } : {}),
      ...(typeof raw.why === 'string' && raw.why.trim() ? { why: safeText(raw.why, MAX_MEMORY_BODY_CHARS) } : {}),
      ...(typeof raw.howToApply === 'string' && raw.howToApply.trim() ? { howToApply: safeText(raw.howToApply, MAX_MEMORY_BODY_CHARS) } : {}),
      ...(Array.isArray(raw.hosts) ? { hosts: sanitizeStringList(raw.hosts, 4, 32) } : {}),
      ...(triggers.length > 0 ? { triggers } : {}),
      pathGlobs: sanitizeStringList(raw.pathGlobs, MAX_MEMORY_GLOBS, 120, { normalizeSlash: true }),
      errorSignatures: sanitizeStringList(raw.errorSignatures, MAX_MEMORY_ERROR_SIGNATURES, 64),
      keywords: sanitizeStringList(raw.keywords, MAX_MEMORY_KEYWORDS, 64),
      codeAnchors
    });
  }
  return { ok: true, entries, reason: '' };
}

/**
 * 增量状态文件路径：<插件数据目录>/projects/<工作区哈希>/repo-memory-sync.json
 */
export function getRepoMemorySyncStatePath(wsHash, dataDir) {
  const safeHash = String(wsHash || '').trim();
  if (!safeHash) throw new Error('workspaceHash 不能为空。');
  const baseDir = resolvePluginDataDir(typeof dataDir === 'string' ? { dataDir } : dataDir);
  return join(baseDir, 'projects', safeHash, REPO_MEMORY_SYNC_STATE_FILENAME);
}

function readSyncState(parsed) {
  try {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    for (const k of Object.keys(parsed)) if (FORBIDDEN_KEYS.has(k)) return null;
    const mtimeMs = Number(parsed.mtimeMs);
    const size = Number(parsed.size);
    const hash = typeof parsed.hash === 'string' ? parsed.hash : '';
    return Number.isFinite(mtimeMs) && Number.isFinite(size) && hash
      ? { mtimeMs, size, hash, verifyIndex: parsed.verifyIndex === true || !hash.startsWith(ENTRY_HASH_PREFIX) }
      : null;
  } catch {
    return null;
  }
}

/**
 * 库里已有的本工作区仓库共享经验（天工记忆，不含外部导入）：标题 -> { guidance, category }；读不到返回 null
 */
async function listIndexedRepoEntries(wsHash, dataDir, listMemories) {
  try {
    let list = typeof listMemories === 'function' ? listMemories : null;
    if (!list) list = (await import('./evolution-store.mjs')).listProjectMemories;
    const rows = await list({ dataDir, workspaceHash: wsHash, scope: 'project_shared' });
    if (!Array.isArray(rows)) return null;
    const out = new Map();
    for (const m of rows) {
      if (m.externalRef) continue;
      out.set(String(m.title || ''), m);
    }
    return out;
  } catch {
    return null;
  }
}

function sameVisibleFields(row, incoming) {
  return ['title', 'guidance', 'category', 'why', 'howToApply', 'description', 'memoryType']
    .every(key => String(row[key] || '') === String(incoming[key] || '')) &&
    JSON.stringify(row.hosts || []) === JSON.stringify(incoming.hosts || []);
}

/**
 * 增量同步一个工作区的仓库共享经验：文件未变时零读取；条目聚合哈希未变时只刷新元数据；遇 CLI 独占锁或写失败不推进状态。
 * 由旧版桥接水位转写来的水位（verifyIndex）第一次使用时核对一次索引：文件内容与水位一致时只补库里缺的条目，已有条目不改写
 * （不刷新更新时间），核对后去掉标记
 */
export async function syncRepoSharedMemories(
  workspaceRoot,
  { dataDir, upsertMemory, archiveMissing, rebuildIndex, listMemories, stackTags = [], now = Date.now(), skipIfLocked = true } = {}
) {
  const result = {
    ok: true,
    workspaceHash: '',
    scannedFiles: 0,
    changedFiles: 0,
    upsertedCount: 0,
    removedCount: 0,
    skippedLocked: false,
    errors: []
  };
  let normRoot = '';
  let wsHash = '';
  try {
    normRoot = normalizeWorkspaceRoot(workspaceRoot, { collapseWorktree: true, requireExists: true });
    wsHash = workspaceHash(normRoot);
    result.workspaceHash = wsHash;
  } catch (err) {
    result.ok = false;
    result.errors.push(err?.message || '工作区路径规范化失败');
    return result;
  }

  ensureRepoTiangongMigrated(normRoot);
  const filePath = getRepoTiangongPath(normRoot, 'memory');
  let stateRecord = null;
  let prevState = null;
  try {
    stateRecord = readManagedRecord(resolvePluginDataDir(dataDir), getRepoMemorySyncStatePath(wsHash, dataDir), { allowBom: false });
    prevState = readSyncState(stateRecord.value);
  } catch {
    // 下游重建索引也写在同一个项目目录，水位路径不可信时不能继续。
    result.errors.push('读取同步状态失败，已保留原件');
    return result;
  }

  if (!isManagedHomePath(normRoot, filePath)) return result;
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return result;
  }
  if (!st.isFile()) return result;
  result.scannedFiles = 1;
  if (st.size <= 0 || st.size > MAX_REPO_MEMORY_FILE_BYTES) {
    if (st.size > MAX_REPO_MEMORY_FILE_BYTES) result.errors.push(`${REPO_REL.memory} 超过 256KB 上限，已忽略`);
    return result;
  }
  if (prevState && prevState.mtimeMs === st.mtimeMs && prevState.size === st.size && !prevState.verifyIndex) return result;

  let rawBuf;
  try {
    rawBuf = readFileSyncWithRetry(filePath, { encoding: null });
  } catch (err) {
    result.errors.push(`读取 ${REPO_REL.memory} 失败：${err?.message || String(err)}`);
    return result;
  }
  const parsed = parseRepoMemoryFile(rawBuf);
  if (!parsed.ok) {
    result.errors.push(`${REPO_REL.memory} 解析被拒绝 (${parsed.reason})`);
    return result;
  }
  const allMemories = parsed.entries.map((entry) => ({
    workspaceHash: wsHash,
    ...entry,
    status: 'active',
    replaceTriggers: true,
    governance: 'approved',
    sourceEvidence: { sourceFile: REPO_REL.memory, bridge: 'repo_memory_json' }
  }));
  const fileHash = computeAggregateEntriesHash(allMemories);
  const writeState = () => {
    try {
      stateRecord.write({ mtimeMs: st.mtimeMs, size: st.size, hash: fileHash });
    } catch (err) {
      result.errors.push(`写入同步状态失败：${err?.message || String(err)}`);
    }
  };
  if (prevState && !prevState.verifyIndex && prevState.hash === fileHash) {
    if (stateRecord) writeState();
    return result;
  }
  let memories = allMemories;
  const hashOnly = new Map();
  if (prevState?.verifyIndex) {
    // 转写来的水位第一次使用：库里已有且正文、分类与文件一致的条目不改写（不刷新更新时间），只写缺的与改过的（如旧库被重置过）
    const indexed = await listIndexedRepoEntries(wsHash, dataDir, listMemories);
    if (!indexed) {
      result.errors.push('读取已有仓库共享经验失败，下次重试');
      return result;
    }
    memories = allMemories.filter((m) => {
      const row = indexed.get(m.title);
      if (!row || row.status !== 'active' || !sameVisibleFields(row, m)) return true;
      if (row.contentHash === m.contentHash) return false;
      if (!row.contentHash && row.id && !m.triggers?.length && !row.triggers?.length &&
          !m.pathGlobs.length && !m.errorSignatures.length && !m.keywords.length && !m.codeAnchors.length) {
        hashOnly.set(m.title, row.id);
      }
      return true;
    });
  }

  const hasCustomUpsert = typeof upsertMemory === 'function';
  let resolvedUpsert = hasCustomUpsert ? upsertMemory : null;
  let resolvedArchiveMissing = typeof archiveMissing === 'function' ? archiveMissing : null;
  let resolvedRebuild = typeof rebuildIndex === 'function' ? rebuildIndex : null;
  if (!resolvedUpsert || (!resolvedArchiveMissing && !hasCustomUpsert) || (!resolvedRebuild && !hasCustomUpsert)) {
    try {
      const store = await import('./evolution-store.mjs');
      if (!resolvedUpsert) resolvedUpsert = store.upsertProjectMemory;
      if (!resolvedArchiveMissing && !hasCustomUpsert) resolvedArchiveMissing = store.archiveMissingRepoSharedMemories;
      if (!resolvedRebuild && !hasCustomUpsert) resolvedRebuild = store.rebuildMemoryIndex;
    } catch (err) {
      result.errors.push(`加载 evolution-store 失败：${err?.message || String(err)}`);
      return result;
    }
  }

  // 审批中的暂时版本可能在排队等待写锁时已经回滚。锁内按原始字节确认，不能以时间戳代替。
  const verifySource = () => isManagedHomePath(normRoot, filePath) &&
    readFileSyncWithRetry(filePath, { encoding: null })?.equals(rawBuf);
  let allSucceeded = true;
  for (const mem of memories) {
    try {
      const res = await resolvedUpsert(mem, { dataDir, skipIfLocked, now, verifySource, backfillHashFor: hashOnly.get(mem.title) });
      if (res && res.skipped === true) {
        result.skippedLocked = true;
        allSucceeded = false;
        break;
      }
      if (res && (res.ok === false || (res.id === null && res.created === false && res.updated === false))) {
        allSucceeded = false;
        result.errors.push(res.error || `写入记忆失败：${mem.title}`);
        if (['recovery_required', 'source_changed'].includes(res?.reason)) break;
        continue;
      }
      if (!res?.hashOnly) result.upsertedCount += 1;
    } catch (err) {
      allSucceeded = false;
      result.errors.push(`写入记忆异常 (${mem.title})：${err?.message || String(err)}`);
    }
  }

  // 双向同步：归档已被 .tiangong/memory.json 移除的共享经验条目
  if (allSucceeded && !result.skippedLocked && typeof resolvedArchiveMissing === 'function') {
    try {
      const activeTitles = allMemories.map((m) => m.title);
      const archRes = await resolvedArchiveMissing(wsHash, activeTitles, { dataDir, skipIfLocked, now, verifySource });
      if (archRes && archRes.skipped === true) {
        result.skippedLocked = true;
        allSucceeded = false;
      } else if (archRes && archRes.ok === false) {
        allSucceeded = false;
        result.errors.push(archRes.error || '归档已移除共享经验失败');
      } else if (Number(archRes?.archivedCount || 0) > 0) {
        result.removedCount += Number(archRes.archivedCount);
      }
    } catch (err) {
      allSucceeded = false;
      result.errors.push(`归档已移除共享经验异常：${err?.message || String(err)}`);
    }
  }

  if (result.upsertedCount > 0 || result.removedCount > 0) result.changedFiles = 1;

  let rebuildFailed = false;
  const needsRebuild = result.upsertedCount > 0 || result.removedCount > 0 ||
    (Boolean(prevState) && prevState.hash !== fileHash);
  if (needsRebuild && !result.skippedLocked && typeof resolvedRebuild === 'function') {
    try {
      await resolvedRebuild(wsHash, { dataDir, stackTags, now });
    } catch (err) {
      rebuildFailed = true;
      result.errors.push(`重建记忆索引失败：${err?.message || String(err)}`);
    }
  }
  // 遇独占锁、写失败或索引重建失败时不推进状态，待下次重试
  if (allSucceeded && !rebuildFailed && stateRecord) writeState();
  return result;
}

/**
 * 同步版工作区仓库共享经验双向同步（供同步 CLI 直接调用；调用方须传入同步版 store 回调）
 */
export function syncRepoSharedMemoriesSync(
  workspaceRoot,
  { dataDir, upsertMemory, archiveMissing, rebuildIndex, listMemories, stackTags = [], now = Date.now(), skipIfLocked = false } = {}
) {
  const result = {
    ok: true,
    workspaceHash: '',
    scannedFiles: 0,
    changedFiles: 0,
    upsertedCount: 0,
    removedCount: 0,
    skippedLocked: false,
    errors: []
  };
  let normRoot = '';
  let wsHash = '';
  try {
    normRoot = normalizeWorkspaceRoot(workspaceRoot, { collapseWorktree: true, requireExists: true });
    wsHash = workspaceHash(normRoot);
    result.workspaceHash = wsHash;
  } catch (err) {
    result.ok = false;
    result.errors.push(err?.message || '工作区路径规范化失败');
    return result;
  }

  ensureRepoTiangongMigrated(normRoot);
  const filePath = getRepoTiangongPath(normRoot, 'memory');
  let stateRecord = null;
  let prevState = null;
  try {
    stateRecord = readManagedRecord(resolvePluginDataDir(dataDir), getRepoMemorySyncStatePath(wsHash, dataDir), { allowBom: false });
    prevState = readSyncState(stateRecord.value);
  } catch {
    result.errors.push('读取同步状态失败，已保留原件');
    return result;
  }

  if (!isManagedHomePath(normRoot, filePath)) return result;
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return result;
  }
  if (!st.isFile()) return result;
  result.scannedFiles = 1;
  if (st.size <= 0 || st.size > MAX_REPO_MEMORY_FILE_BYTES) {
    if (st.size > MAX_REPO_MEMORY_FILE_BYTES) result.errors.push(`${REPO_REL.memory} 超过 256KB 上限，已忽略`);
    return result;
  }
  if (prevState && prevState.mtimeMs === st.mtimeMs && prevState.size === st.size && !prevState.verifyIndex) return result;

  let rawBuf;
  try {
    rawBuf = readFileSyncWithRetry(filePath, { encoding: null });
  } catch (err) {
    result.errors.push(`读取 ${REPO_REL.memory} 失败：${err?.message || String(err)}`);
    return result;
  }
  const parsed = parseRepoMemoryFile(rawBuf);
  if (!parsed.ok) {
    result.errors.push(`${REPO_REL.memory} 解析被拒绝 (${parsed.reason})`);
    return result;
  }
  const allMemories = parsed.entries.map((entry) => ({
    workspaceHash: wsHash,
    ...entry,
    status: 'active',
    replaceTriggers: true,
    governance: 'approved',
    sourceEvidence: { sourceFile: REPO_REL.memory, bridge: 'repo_memory_json' }
  }));
  const fileHash = computeAggregateEntriesHash(allMemories);
  const writeState = () => {
    try {
      stateRecord.write({ mtimeMs: st.mtimeMs, size: st.size, hash: fileHash });
    } catch (err) {
      result.errors.push(`写入同步状态失败：${err?.message || String(err)}`);
    }
  };
  if (prevState && !prevState.verifyIndex && prevState.hash === fileHash) {
    if (stateRecord) writeState();
    return result;
  }

  let memories = allMemories;
  const hashOnly = new Map();
  if (prevState?.verifyIndex) {
    let indexed = null;
    try {
      if (typeof listMemories === 'function') {
        const rows = listMemories({ dataDir, workspaceHash: wsHash, scope: 'project_shared' });
        if (Array.isArray(rows)) {
          indexed = new Map();
          for (const m of rows) {
            if (m.externalRef) continue;
            const title = String(m.title || '');
            if (!indexed.has(title) || m.status === 'active') indexed.set(title, m);
          }
        }
      }
    } catch {
      indexed = null;
    }
    if (!indexed) {
      result.errors.push('读取已有仓库共享经验失败，下次重试');
      return result;
    }
    memories = allMemories.filter((m) => {
      const row = indexed.get(m.title);
      if (!row || row.status !== 'active' || !sameVisibleFields(row, m)) return true;
      if (row.contentHash === m.contentHash) return false;
      if (!row.contentHash && row.id && !m.triggers?.length && !row.triggers?.length &&
          !m.pathGlobs.length && !m.errorSignatures.length && !m.keywords.length && !m.codeAnchors.length) {
        hashOnly.set(m.title, row.id);
      }
      return true;
    });
  }

  if (typeof upsertMemory !== 'function') {
    result.ok = false;
    result.errors.push('缺少同步写入回调 upsertMemory');
    return result;
  }

  const verifySource = () => isManagedHomePath(normRoot, filePath) &&
    readFileSyncWithRetry(filePath, { encoding: null })?.equals(rawBuf);
  let allSucceeded = true;
  for (const mem of memories) {
    try {
      const res = upsertMemory(mem, { dataDir, skipIfLocked, now, verifySource, backfillHashFor: hashOnly.get(mem.title) });
      if (res && res.skipped === true) {
        result.skippedLocked = true;
        allSucceeded = false;
        break;
      }
      if (res && (res.ok === false || (res.id === null && res.created === false && res.updated === false))) {
        allSucceeded = false;
        result.errors.push(res.error || `写入记忆失败：${mem.title}`);
        if (['recovery_required', 'source_changed'].includes(res?.reason)) break;
        continue;
      }
      if (!res?.hashOnly) result.upsertedCount += 1;
    } catch (err) {
      allSucceeded = false;
      result.errors.push(`写入记忆异常 (${mem.title})：${err?.message || String(err)}`);
    }
  }

  if (allSucceeded && !result.skippedLocked && typeof archiveMissing === 'function') {
    try {
      const activeTitles = allMemories.map((m) => m.title);
      const archRes = archiveMissing(wsHash, activeTitles, { dataDir, skipIfLocked, now, verifySource });
      if (archRes && archRes.skipped === true) {
        result.skippedLocked = true;
        allSucceeded = false;
      } else if (archRes && archRes.ok === false) {
        allSucceeded = false;
        result.errors.push(archRes.error || '归档已移除共享经验失败');
      } else if (Number(archRes?.archivedCount || 0) > 0) {
        result.removedCount += Number(archRes.archivedCount);
      }
    } catch (err) {
      allSucceeded = false;
      result.errors.push(`归档已移除共享经验异常：${err?.message || String(err)}`);
    }
  }

  if (result.upsertedCount > 0 || result.removedCount > 0) result.changedFiles = 1;

  let rebuildFailed = false;
  const needsRebuild = result.upsertedCount > 0 || result.removedCount > 0 ||
    (Boolean(prevState) && prevState.hash !== fileHash);
  if (needsRebuild && !result.skippedLocked && typeof rebuildIndex === 'function') {
    try {
      rebuildIndex(wsHash, { dataDir, stackTags, now });
    } catch (err) {
      rebuildFailed = true;
      result.errors.push(`重建记忆索引失败：${err?.message || String(err)}`);
    }
  }
  if (allSucceeded && !rebuildFailed && stateRecord) writeState();
  return result;
}
