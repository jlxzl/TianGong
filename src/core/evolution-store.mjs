/**
 * 天工（TianGong）主动演进 SQLite 存储与索引引擎（Sidecar 主写者 / CLI 独占写者共用）
 * - 库路径：${PLUGIN_DATA}/db/evolution.db（Node 内置 node:sqlite DatabaseSync，零第三方依赖）
 * - 三方并发协议（C3）：Hook 仅追加 pending-signals.jsonl；Sidecar 为日常单写者；CLI 持 evolution.db.exclusive 时 Sidecar 让步跳过
 * - 全链路 Fail-Open、UTF-8 无 BOM、所有函数内连接均在 finally 释放，不泄漏句柄
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  atomicWriteFileSync,
  isPidAlive,
  readFileSyncWithRetry,
  sleepSyncMs,
  withFileLockSync
} from './atomic-fs.mjs';
import { appendEvent } from './events.mjs';
import {
  EVOLUTION_SCHEMA_VERSION,
  EVOLVE_SIGNAL_TYPES,
  INBOX_STATUSES,
  INBOX_TARGET_KINDS,
  MAX_INDEX_GUIDANCE_CHARS,
  MAX_MEMORY_INDEX_BYTES,
  MAX_MEMORY_INDEX_ENTRIES,
  MAX_PENDING_SIGNALS_FILE_BYTES,
  MAX_PENDING_SIGNALS_READ_BYTES,
  MAX_SIGNAL_LINE_BYTES,
  MAX_SIGNALS_PER_WORKSPACE,
  MEMORY_SCOPES,
  MEMORY_SOURCE_TYPES,
  MEMORY_STATUSES,
  SIGNAL_RETENTION_DAYS
} from './evolution-contract.mjs';
import {
  computeSignalUid,
  getPendingSignalsPath,
  resolvePluginDataDir
} from './friction-log.mjs';

export const EXCLUSIVE_LOCK_STALE_MS = 10 * 60 * 1000;
const LOCK_EVENT_THROTTLE_MS = 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const MAX_BUSY_RETRIES = 6;
const MAX_INDEX_CACHE_ENTRIES = 256;
const PENDING_HEAD_SAMPLE_BYTES = 64;
const VALID_MEMORY_SCOPES = new Set(MEMORY_SCOPES);
const VALID_MEMORY_SOURCES = new Set(MEMORY_SOURCE_TYPES);
const VALID_MEMORY_STATUSES = new Set(MEMORY_STATUSES);
const VALID_INBOX_TARGETS = new Set(INBOX_TARGET_KINDS);
const VALID_INBOX_STATUSES = new Set(INBOX_STATUSES);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// 独占锁让步审计事件节流表（按数据目录每小时最多记 1 条）
const lastExclusiveSkipEventByDir = new Map();
// memory-index.json 进程内读缓存（按文件规范路径 + mtime/size/ino 缓存）
const memoryIndexCache = new Map();
// workspace-meta.json 进程内写去重缓存（键为 metaPath，值为 `${workspaceRoot}\0${name}`）
const workspaceMetaWriteCache = new Map();
const MAX_WORKSPACE_META_BYTES = 16 * 1024;
const MAX_WORKSPACE_META_CACHE_ENTRIES = 256;

function resolveDataDirArg(dataDirOrOpts) {
  if (typeof dataDirOrOpts === 'string' && dataDirOrOpts.trim()) {
    return dataDirOrOpts.trim();
  }
  return resolvePluginDataDir(dataDirOrOpts);
}

function sanitizeWorkspaceSegment(workspaceHash) {
  const raw = String(workspaceHash ?? '').trim();
  if (!raw || raw === '.' || raw === '..' || raw.includes('..') || /[\\/:*?"<>|\x00]/.test(raw)) {
    const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_');
    return cleaned || 'default';
  }
  return raw;
}

function normalizeNowMs(now) {
  const n = Number(now);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : Date.now();
}

function safeTruncateChars(text, maxChars) {
  const str = String(text ?? '');
  if (str.length <= maxChars) return str;
  let end = maxChars;
  if (end > 0 && end < str.length) {
    const prev = str.charCodeAt(end - 1);
    const curr = str.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
      end -= 1;
    }
  }
  return str.slice(0, Math.max(0, end)).trimEnd();
}

function safeParseJson(raw, fallback) {
  if (typeof raw !== 'string' || !raw.trim()) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function safeParseJsonArray(raw) {
  const parsed = safeParseJson(raw, []);
  return Array.isArray(parsed) ? parsed : [];
}

function safeParseJsonObject(raw) {
  const parsed = safeParseJson(raw, {});
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

function sanitizePlainObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_KEYS.has(k) || v === undefined) continue;
    out[k] = v;
  }
  return out;
}

function normalizeStringArrayUnique(rawList) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    const clean = String(item ?? '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function mergeStringArraysUnique(existingArr, incomingArr) {
  const out = [];
  const seen = new Set();
  for (const list of [existingArr, incomingArr]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const clean = String(item ?? '').trim();
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function getAnchorDedupeKey(anchor) {
  if (anchor === null || anchor === undefined) return '';
  if (typeof anchor === 'string') {
    const clean = anchor.trim();
    return clean ? `s:${clean}` : '';
  }
  if (typeof anchor === 'object' && !Array.isArray(anchor)) {
    if (typeof anchor.pkg === 'string' && anchor.pkg.trim()) {
      return `pkg:${anchor.pkg.trim()}`;
    }
    if (typeof anchor.file === 'string' && anchor.file.trim()) {
      const line = Number.isFinite(Number(anchor.line)) ? Math.trunc(Number(anchor.line)) : 0;
      const snippet = String(anchor.snippet ?? '').trim();
      return `f:${anchor.file.trim()}:${line}:${snippet}`;
    }
    try {
      return `o:${JSON.stringify(sanitizePlainObject(anchor))}`;
    } catch {
      return '';
    }
  }
  return '';
}

function mergeCodeAnchorsUnique(existingArr, incomingArr) {
  const out = [];
  const seen = new Set();
  for (const list of [existingArr, incomingArr]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const key = getAnchorDedupeKey(item);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(typeof item === 'object' && item !== null ? sanitizePlainObject(item) : String(item).trim());
    }
  }
  return out;
}

function mergeEvidenceObjects(prevRaw, nextRaw) {
  const prev = sanitizePlainObject(prevRaw);
  const next = sanitizePlainObject(nextRaw);
  const merged = { ...prev };

  for (const [k, v] of Object.entries(next)) {
    if (k === 'count') continue;
    if (Array.isArray(v)) {
      merged[k] = mergeStringArraysUnique(Array.isArray(prev[k]) ? prev[k] : [], v);
    } else if (v && typeof v === 'object') {
      const prevSub = prev[k] && typeof prev[k] === 'object' && !Array.isArray(prev[k]) ? prev[k] : {};
      merged[k] = { ...prevSub, ...sanitizePlainObject(v) };
    } else {
      merged[k] = v;
    }
  }

  const hasPrevCount = Number.isFinite(Number(prev.count));
  const hasNextCount = Number.isFinite(Number(next.count));
  if (hasPrevCount || hasNextCount) {
    const pCount = hasPrevCount ? Math.max(0, Math.trunc(Number(prev.count))) : 1;
    const nCount = hasNextCount ? Math.max(0, Math.trunc(Number(next.count))) : 1;
    merged.count = pCount + nCount;
  }
  return merged;
}

function isSqliteBusyError(err) {
  const msg = String(err?.message || err?.errstr || '').toUpperCase();
  const code = String(err?.errcode ?? err?.code ?? '').toUpperCase();
  return msg.includes('SQLITE_BUSY') || msg.includes('DATABASE IS LOCKED') || code.includes('SQLITE_BUSY');
}

function runWithBusyRetry(fn) {
  let lastErr;
  for (let attempt = 0; attempt <= MAX_BUSY_RETRIES; attempt += 1) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      if (attempt < MAX_BUSY_RETRIES && isSqliteBusyError(err)) {
        sleepSyncMs(12 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

function setMemoryIndexCacheEntry(filePath, entry) {
  if (!memoryIndexCache.has(filePath) && memoryIndexCache.size >= MAX_INDEX_CACHE_ENTRIES) {
    const oldestKey = memoryIndexCache.keys().next().value;
    if (oldestKey !== undefined) memoryIndexCache.delete(oldestKey);
  }
  memoryIndexCache.set(filePath, entry);
}

function cloneMemoryIndex(index) {
  if (!index || typeof index !== 'object') return null;
  return {
    schemaVersion: Number(index.schemaVersion || EVOLUTION_SCHEMA_VERSION),
    generatedMs: Number(index.generatedMs || 0),
    workspaceHash: String(index.workspaceHash || ''),
    entries: Array.isArray(index.entries)
      ? index.entries.map((e) => ({
          id: Number(e.id),
          scope: String(e.scope || ''),
          stackTag: String(e.stackTag || ''),
          title: String(e.title || ''),
          guidance: String(e.guidance || ''),
          pathGlobs: Array.isArray(e.pathGlobs) ? [...e.pathGlobs] : [],
          errorHashes: Array.isArray(e.errorHashes) ? [...e.errorHashes] : [],
          keywords: Array.isArray(e.keywords) ? [...e.keywords] : [],
          lastHitMs: Number(e.lastHitMs || 0)
        }))
      : []
  };
}

// =============================================================================
// 1. 路径契约
// =============================================================================

/**
 * 获取主动演进数据库文件路径：${PLUGIN_DATA}/db/evolution.db
 */
export function getEvolutionDbPath(dataDir) {
  return join(resolveDataDirArg(dataDir), 'db', 'evolution.db');
}

/**
 * 获取 CLI 独占写锁文件路径：${PLUGIN_DATA}/db/evolution.db.exclusive
 */
export function getExclusiveLockPath(dataDir) {
  return join(resolveDataDirArg(dataDir), 'db', 'evolution.db.exclusive');
}

/**
 * 获取 pending-signals.jsonl 归并游标文件路径：${PLUGIN_DATA}/pending-signals.offset.json
 */
export function getPendingOffsetPath(dataDir) {
  return join(resolveDataDirArg(dataDir), 'pending-signals.offset.json');
}

/**
 * 获取工作区记忆索引文件路径：${PLUGIN_DATA}/projects/<workspaceHash>/memory-index.json
 */
export function getMemoryIndexPath(workspaceHash, dataDir) {
  const safeWs = sanitizeWorkspaceSegment(workspaceHash);
  return join(resolveDataDirArg(dataDir), 'projects', safeWs, 'memory-index.json');
}

/**
 * 获取工作区元信息文件路径：${PLUGIN_DATA}/projects/<workspaceHash>/workspace-meta.json（仅存本机私有目录）
 */
export function getWorkspaceMetaPath(workspaceHash, dataDir) {
  const safeWs = sanitizeWorkspaceSegment(workspaceHash);
  return join(resolveDataDirArg(dataDir), 'projects', safeWs, 'workspace-meta.json');
}

/**
 * 记录工作区哈希与项目名/根路径的本机私有映射（幂等原子写、零 BOM、仅接受绝对路径、磁盘被破坏时自动自愈，Fail-Open）
 */
export function recordWorkspaceMeta(
  workspaceHash,
  { workspaceRoot = '', name = '', lastEvolveReviewMs, dataDir, now = Date.now() } = {}
) {
  try {
    const wsHash = String(workspaceHash ?? '').trim();
    const cleanRoot = String(workspaceRoot ?? '').trim();
    if (!wsHash || !cleanRoot || !isAbsolute(cleanRoot)) return false;
    const cleanName = String(name ?? '').trim() || basename(cleanRoot.replace(/[\\/]+$/, '')) || cleanRoot;
    const metaPath = getWorkspaceMetaPath(wsHash, dataDir);
    const sigBase = `${cleanRoot}\0${cleanName}`;
    const hasReviewUpdate = lastEvolveReviewMs !== undefined && lastEvolveReviewMs !== null;
    const cached = workspaceMetaWriteCache.get(metaPath);
    if (cached && cached.sigBase === sigBase && !hasReviewUpdate) {
      try {
        const st = statSync(metaPath, { bigint: true });
        if (st.isFile() && st.size > 0n && `${st.mtimeNs}:${st.size}:${st.ino}` === cached.stamp) {
          return true;
        }
      } catch {
        // 文件缺失或不可读取时继续重写自愈
      }
    }

    // 未显式更新审阅时间时保留既有值，避免常规登记覆盖掉上次语义提炼审阅记录
    const reviewMs = hasReviewUpdate
      ? normalizeNowMs(lastEvolveReviewMs)
      : Number(readWorkspaceMeta(wsHash, { dataDir })?.lastEvolveReviewMs || 0);

    const payload = {
      schemaVersion: EVOLUTION_SCHEMA_VERSION,
      workspaceHash: wsHash,
      workspaceRoot: cleanRoot,
      name: cleanName,
      updatedMs: normalizeNowMs(now),
      ...(reviewMs > 0 ? { lastEvolveReviewMs: reviewMs } : {})
    };
    atomicWriteFileSync(metaPath, JSON.stringify(payload, null, 2) + '\n');
    try {
      const st = statSync(metaPath, { bigint: true });
      const stamp = st.isFile() && st.size > 0n ? `${st.mtimeNs}:${st.size}:${st.ino}` : '';
      if (!workspaceMetaWriteCache.has(metaPath) && workspaceMetaWriteCache.size >= MAX_WORKSPACE_META_CACHE_ENTRIES) {
        const oldestKey = workspaceMetaWriteCache.keys().next().value;
        if (oldestKey !== undefined) workspaceMetaWriteCache.delete(oldestKey);
      }
      workspaceMetaWriteCache.set(metaPath, { sigBase, stamp });
    } catch {
      workspaceMetaWriteCache.delete(metaPath);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * 只读读取单个工作区的本机元信息（拒绝 BOM 与超限文件，Fail-Open 返回 null）
 */
export function readWorkspaceMeta(workspaceHash, { dataDir } = {}) {
  try {
    const wsHash = String(workspaceHash ?? '').trim();
    if (!wsHash) return null;
    const metaPath = getWorkspaceMetaPath(wsHash, dataDir);
    let st;
    try {
      st = statSync(metaPath);
    } catch {
      return null;
    }
    if (!st.isFile() || st.size <= 0 || st.size > MAX_WORKSPACE_META_BYTES) {
      return null;
    }
    const buf = readFileSyncWithRetry(metaPath, { encoding: null });
    if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MAX_WORKSPACE_META_BYTES) {
      return null;
    }
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      return null;
    }
    const parsed = JSON.parse(buf.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const root = typeof parsed.workspaceRoot === 'string' ? parsed.workspaceRoot.trim() : '';
    const name = typeof parsed.name === 'string' ? parsed.name.trim() : '';
    const storedHash = typeof parsed.workspaceHash === 'string' ? parsed.workspaceHash.trim() : '';
    const effectiveHash = storedHash || wsHash;
    if (!effectiveHash || (!root && !name)) return null;
    return {
      workspaceHash: effectiveHash,
      workspaceRoot: root,
      name: name || basename(root.replace(/[\\/]+$/, '')) || effectiveHash.slice(0, 8),
      updatedMs: Number(parsed.updatedMs || 0),
      lastEvolveReviewMs: Number.isFinite(Number(parsed.lastEvolveReviewMs)) && Number(parsed.lastEvolveReviewMs) > 0
        ? Math.trunc(Number(parsed.lastEvolveReviewMs))
        : 0
    };
  } catch {
    return null;
  }
}

/**
 * 只读列出本机 projects 目录下已登记的全部工作区元信息（按最近更新时间降序，Fail-Open）
 */
export function listRecordedWorkspaceMetas({ dataDir } = {}) {
  try {
    const projectsDir = join(resolveDataDirArg(dataDir), 'projects');
    if (!existsSync(projectsDir)) return [];
    const entries = readdirSync(projectsDir, { withFileTypes: true });
    const out = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const meta = readWorkspaceMeta(entry.name, { dataDir });
      if (meta) out.push(meta);
    }
    out.sort((a, b) => (b.updatedMs - a.updatedMs) || a.workspaceHash.localeCompare(b.workspaceHash));
    return out;
  } catch {
    return [];
  }
}

// =============================================================================
// 2. CLI 独占锁协议（C3）
// =============================================================================

/**
 * 检测 CLI 独占锁是否处于有效占用状态，自动识别已退出 PID 与超 10 分钟陈旧锁
 */
export function isExclusiveLockActive(opts = {}) {
  const { dataDir } = opts && typeof opts === 'object' ? opts : {};
  const lockPath = getExclusiveLockPath(dataDir);
  const hasExplicitNow = Boolean(
    opts &&
    typeof opts === 'object' &&
    Object.prototype.hasOwnProperty.call(opts, 'now') &&
    opts.now !== undefined &&
    Number.isFinite(Number(opts.now))
  );
  const nowMs = hasExplicitNow ? Math.trunc(Number(opts.now)) : Date.now();

  let st;
  try {
    st = statSync(lockPath);
  } catch {
    return { active: false, stale: false };
  }

  let raw;
  try {
    raw = readFileSyncWithRetry(lockPath);
  } catch {
    return { active: true, stale: false };
  }
  if (raw === null) {
    return { active: false, stale: false };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    parsed = null;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const ageMs = Date.now() - Number(st.mtimeMs || 0);
    if (ageMs > 5000 || (hasExplicitNow && nowMs - Number(st.mtimeMs || 0) > 5000)) {
      return { active: false, stale: true };
    }
    return { active: true, stale: false };
  }

  const pid = Number(parsed.pid);
  const ts = Number(parsed.ts);
  const wallTs = Number(parsed.wallTs);
  const mtimeMs = Number(st.mtimeMs || 0);
  const holder = {
    pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    ts: Number.isFinite(ts) ? ts : null
  };

  if (!holder.pid || !isPidAlive(holder.pid)) {
    return { active: false, stale: true, holder };
  }

  let timeStale = false;
  if (!hasExplicitNow) {
    timeStale = Date.now() - mtimeMs > EXCLUSIVE_LOCK_STALE_MS;
  } else if (Number.isFinite(wallTs) && Math.abs(mtimeMs - wallTs) < 5000 && Number.isFinite(ts)) {
    // 由 acquireExclusiveLock 以注入逻辑时间创建的锁，mtimeMs 未做回溯修改，按逻辑时间判定是否超期
    timeStale = nowMs - ts > EXCLUSIVE_LOCK_STALE_MS;
  } else {
    timeStale =
      nowMs - mtimeMs > EXCLUSIVE_LOCK_STALE_MS ||
      (Number.isFinite(ts) && nowMs - ts > EXCLUSIVE_LOCK_STALE_MS);
  }

  if (timeStale) {
    return { active: false, stale: true, holder };
  }
  return { active: true, stale: false, holder };
}

function tryCreateExclusiveLockFile(lockPath, payload) {
  const fd = openSync(lockPath, 'wx');
  try {
    writeFileSync(fd, JSON.stringify(payload), 'utf8');
  } finally {
    closeSync(fd);
  }
}

/**
 * 原子获取 CLI 独占写锁（openSync 'wx'）；遇死 PID 或超时陈旧锁时清理并重试一次
 */
export function acquireExclusiveLock({ dataDir, pid = process.pid, now = Date.now() } = {}) {
  const lockPath = getExclusiveLockPath(dataDir);
  const safePid = Number.isInteger(Number(pid)) && Number(pid) > 0 ? Math.trunc(Number(pid)) : process.pid;
  const safeTs = normalizeNowMs(now);
  const nonce = `${safePid}-${safeTs}-${randomBytes(4).toString('hex')}`;
  const payload = { pid: safePid, ts: safeTs, wallTs: Date.now(), nonce };

  try {
    mkdirSync(dirname(lockPath), { recursive: true });
    try {
      tryCreateExclusiveLockFile(lockPath, payload);
      return { acquired: true, lockPath, pid: safePid, ts: safeTs, nonce };
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        return { acquired: false, lockPath, pid: null, ts: null, reason: err?.code || 'error' };
      }

      const state = isExclusiveLockActive({ dataDir, now: safeTs });
      if (state.stale) {
        try {
          unlinkSync(lockPath);
        } catch {
          // 并发清理时忽略 ENOENT
        }
        try {
          tryCreateExclusiveLockFile(lockPath, payload);
          return { acquired: true, lockPath, pid: safePid, ts: safeTs, nonce };
        } catch (retryErr) {
          const retryState = isExclusiveLockActive({ dataDir, now: safeTs });
          return {
            acquired: false,
            lockPath,
            pid: retryState.holder?.pid ?? null,
            ts: retryState.holder?.ts ?? null,
            reason: retryErr?.code === 'EEXIST' ? 'exclusive_lock' : (retryErr?.code || 'error')
          };
        }
      }

      return {
        acquired: false,
        lockPath,
        pid: state.holder?.pid ?? null,
        ts: state.holder?.ts ?? null,
        reason: 'exclusive_lock'
      };
    }
  } catch {
    return { acquired: false, lockPath, pid: null, ts: null, reason: 'error' };
  }
}

/**
 * 幂等释放 CLI 独占写锁（仅删除属于本句柄的锁文件）
 */
export function releaseExclusiveLock(lockHandle) {
  if (!lockHandle || !lockHandle.acquired || !lockHandle.lockPath) return false;
  try {
    if (!existsSync(lockHandle.lockPath)) return true;
    const raw = readFileSyncWithRetry(lockHandle.lockPath);
    if (raw === null) return true;
    let parsed = null;
    try {
      parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch {
      parsed = null;
    }
    if (!parsed || !lockHandle.nonce || parsed.nonce === lockHandle.nonce) {
      unlinkSync(lockHandle.lockPath);
    }
    return true;
  } catch (err) {
    return err?.code === 'ENOENT';
  }
}

/**
 * 在 CLI 独占写锁保护下执行回调，被占用时拒绝执行并抛错，结束或异常时在 finally 释放锁
 */
export function withExclusiveLock(fn, { dataDir, pid = process.pid, now = Date.now() } = {}) {
  if (typeof fn !== 'function') {
    throw new Error('withExclusiveLock 必须传入可执行回调');
  }
  const handle = acquireExclusiveLock({ dataDir, pid, now });
  if (!handle.acquired) {
    throw new Error(`无法获取 evolution.db 独占锁（当前占用 PID=${handle.pid ?? 'unknown'}）`);
  }

  let isAsync = false;
  try {
    const result = fn(handle);
    if (result && typeof result.then === 'function') {
      isAsync = true;
      return result.finally(() => {
        releaseExclusiveLock(handle);
      });
    }
    return result;
  } finally {
    if (!isAsync) {
      releaseExclusiveLock(handle);
    }
  }
}

function recordExclusiveLockSkipEvent(dataDir, nowMs) {
  try {
    const baseDir = resolveDataDirArg(dataDir);
    const prevMs = lastExclusiveSkipEventByDir.get(baseDir);
    if (typeof prevMs === 'number' && Math.abs(nowMs - prevMs) < LOCK_EVENT_THROTTLE_MS) {
      return;
    }
    lastExclusiveSkipEventByDir.set(baseDir, nowMs);
    appendEvent(
      {
        ts: nowMs,
        event: 'Sidecar',
        rule: 'evolution_exclusive_lock_skip',
        action: 'skip',
        target: 'evolution.db',
        reason: 'CLI 持有 evolution.db.exclusive 独占锁，Sidecar 本轮跳过写库'
      },
      { dataDir: baseDir }
    );
  } catch {
    // 审计日志 Fail-Open
  }
}

function shouldSkipForExclusiveLock(dataDir, { skipIfLocked = true, now = Date.now() } = {}) {
  if (!skipIfLocked) return false;
  const nowMs = normalizeNowMs(now);
  const lockState = isExclusiveLockActive({ dataDir, now: nowMs });
  if (!lockState.active) return false;
  recordExclusiveLockSkipEvent(dataDir, nowMs);
  return true;
}

/**
 * Sidecar 写操作前统一检查 CLI 独占锁（活跃时返回 true 并节流记录 evolution_exclusive_lock_skip 事件）
 */
export function checkExclusiveLockSkip({ dataDir, skipIfLocked = true, now = Date.now() } = {}) {
  return shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now });
}

// =============================================================================
// 3. 建库与 DDL 初始化（C1 - C2）
// =============================================================================

const EVOLUTION_SCHEMA_DDL = `
  CREATE TABLE IF NOT EXISTS schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS friction_signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    uid TEXT NOT NULL UNIQUE,
    ts INTEGER NOT NULL,
    workspace_hash TEXT NOT NULL DEFAULT '',
    conversation_id TEXT NOT NULL DEFAULT '',
    signal_type TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '',
    fingerprint TEXT NOT NULL DEFAULT '',
    payload_json TEXT NOT NULL DEFAULT '{}',
    processed INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_fs_ws_ts ON friction_signals(workspace_hash, ts DESC);
  CREATE INDEX IF NOT EXISTS idx_fs_fp ON friction_signals(signal_type, fingerprint, processed);
  CREATE INDEX IF NOT EXISTS idx_fs_conv ON friction_signals(conversation_id, ts);

  CREATE TABLE IF NOT EXISTS project_memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    scope TEXT NOT NULL,
    workspace_hash TEXT NOT NULL DEFAULT '',
    stack_tag TEXT NOT NULL DEFAULT '',
    source_type TEXT NOT NULL,
    category TEXT NOT NULL,
    title TEXT NOT NULL,
    guidance TEXT NOT NULL,
    path_globs_json TEXT NOT NULL DEFAULT '[]',
    error_signatures_json TEXT NOT NULL DEFAULT '[]',
    keywords_json TEXT NOT NULL DEFAULT '[]',
    code_anchors_json TEXT NOT NULL DEFAULT '[]',
    source_evidence_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'active',
    hit_count INTEGER NOT NULL DEFAULT 0,
    last_hit_ms INTEGER,
    created_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uq_mem
    ON project_memories(workspace_hash, scope, title);
  CREATE INDEX IF NOT EXISTS idx_mem_ws ON project_memories(workspace_hash, status, updated_ms DESC);
  CREATE INDEX IF NOT EXISTS idx_mem_stack ON project_memories(stack_tag, status);

  CREATE TABLE IF NOT EXISTS evolution_inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_ms INTEGER NOT NULL,
    workspace_hash TEXT NOT NULL DEFAULT '',
    target_kind TEXT NOT NULL,
    title TEXT NOT NULL,
    rationale TEXT NOT NULL,
    evidence_json TEXT NOT NULL DEFAULT '{}',
    draft_payload_json TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    estimated_token_tax INTEGER,
    status TEXT NOT NULL DEFAULT 'pending',
    decided_ms INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uq_inbox_pending
    ON evolution_inbox(dedupe_key) WHERE status = 'pending';
  CREATE INDEX IF NOT EXISTS idx_inbox_ws ON evolution_inbox(workspace_hash, status, created_ms DESC);
`;

function initEvolutionSchema(db) {
  try {
    const existing = db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get();
    if (existing && String(existing.value) === String(EVOLUTION_SCHEMA_VERSION)) {
      return;
    }
  } catch {
    // 尚未建表时进入初始化事务
  }

  runWithBusyRetry(() => {
    db.exec('BEGIN IMMEDIATE;');
    try {
      db.exec(EVOLUTION_SCHEMA_DDL);
      db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run(
        'schema_version',
        String(EVOLUTION_SCHEMA_VERSION)
      );
      db.exec('COMMIT;');
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch { /* noop */ }
      throw err;
    }
  });
}

/**
 * 打开 evolution.db（PRAGMA 打开顺序严格对齐 quota-store.mjs；只读模式未建库返回 null）
 * 注意：调用方必须在 finally 中执行 db.close()
 */
export function openEvolutionDb({ dataDir, readOnly = false } = {}) {
  const dbPath = getEvolutionDbPath(dataDir);
  if (readOnly) {
    if (!existsSync(dbPath)) return null;
    let db = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 3000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -2000;');
      return db;
    } catch {
      try { db?.close(); } catch { /* noop */ }
      // Windows WAL 未 checkpoint 时回退常规打开后立即开启只读模式
      try {
        db = new DatabaseSync(dbPath);
        db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 3000; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -2000;');
        return db;
      } catch {
        try { db?.close(); } catch { /* noop */ }
        return null;
      }
    }
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const isNew = !existsSync(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    // 最先设置 busy_timeout，避免多进程首次并发建库立即 SQLITE_BUSY
    db.exec('PRAGMA busy_timeout = 3000;');
    if (isNew) {
      db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    }
    runWithBusyRetry(() => {
      db.exec('PRAGMA journal_mode = WAL;');
    });
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA temp_store = MEMORY;');
    db.exec('PRAGMA cache_size = -4000;');
    db.exec('PRAGMA wal_autocheckpoint = 200;');
    initEvolutionSchema(db);
    return db;
  } catch (err) {
    try { db.close(); } catch { /* noop */ }
    throw err;
  }
}

function runWriteTransaction(dataDir, fn) {
  const db = openEvolutionDb({ dataDir });
  try {
    return runWithBusyRetry(() => {
      db.exec('BEGIN IMMEDIATE;');
      try {
        const res = fn(db);
        db.exec('COMMIT;');
        return res;
      } catch (err) {
        try { db.exec('ROLLBACK;'); } catch { /* noop */ }
        throw err;
      }
    });
  } finally {
    db.close();
  }
}

// =============================================================================
// 4. 摩擦信号写入与 pending-signals.jsonl 增量归并（C3）
// =============================================================================

function normalizeSignalRecord(raw, fallbackTs) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const signalType = String(raw.signalType ?? raw.signal_type ?? raw.type ?? '').trim();
  if (!signalType) return null;

  const rawTs = Number(raw.ts);
  const ts = Number.isFinite(rawTs) && rawTs > 0 ? Math.trunc(rawTs) : fallbackTs;
  const workspaceHash = String(raw.workspaceHash ?? raw.workspace_hash ?? '').trim();
  const conversationId = String(raw.conversationId ?? raw.conversation_id ?? '').trim();
  const target = String(raw.target ?? '');
  const fingerprint = String(raw.fingerprint ?? '').trim();
  const processed = Number(raw.processed) === 1 ? 1 : 0;

  let payloadJson = '{}';
  if (typeof raw.payload_json === 'string' && raw.payload_json.trim()) {
    try {
      JSON.parse(raw.payload_json);
      payloadJson = raw.payload_json;
    } catch {
      payloadJson = '{}';
    }
  } else if (raw.payload !== undefined && raw.payload !== null) {
    try {
      const val = typeof raw.payload === 'object' && !Array.isArray(raw.payload)
        ? sanitizePlainObject(raw.payload)
        : { value: raw.payload };
      payloadJson = JSON.stringify(val);
    } catch {
      payloadJson = '{}';
    }
  }

  let uid = typeof raw.uid === 'string' ? raw.uid.trim() : '';
  if (!uid) {
    uid = computeSignalUid({ ts, conversationId, signalType, target, fingerprint });
  }

  return {
    uid,
    ts,
    workspaceHash,
    conversationId,
    signalType,
    target,
    fingerprint,
    payloadJson,
    processed
  };
}

function insertNormalizedSignalsInTx(db, normalizedSignals) {
  const stmt = db.prepare(`
    INSERT OR IGNORE INTO friction_signals (
      uid, ts, workspace_hash, conversation_id, signal_type,
      target, fingerprint, payload_json, processed
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  let inserted = 0;
  for (const s of normalizedSignals) {
    const res = stmt.run(
      s.uid,
      s.ts,
      s.workspaceHash,
      s.conversationId,
      s.signalType,
      s.target,
      s.fingerprint,
      s.payloadJson,
      s.processed
    );
    inserted += Number(res?.changes || 0);
  }
  return inserted;
}

/**
 * 批量幂等写入摩擦信号（BEGIN IMMEDIATE + INSERT OR IGNORE 按 uid 去重）
 */
export function insertFrictionSignals(signals, { dataDir, skipIfLocked = true, now = Date.now() } = {}) {
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { ok: true, skipped: true, reason: 'exclusive_lock', inserted: 0 };
    }
    if (!Array.isArray(signals) || signals.length === 0) {
      return { ok: true, skipped: false, inserted: 0 };
    }
    const fallbackTs = normalizeNowMs(now);
    const normalized = [];
    for (const raw of signals) {
      const item = normalizeSignalRecord(raw, fallbackTs);
      if (item) normalized.push(item);
    }
    if (normalized.length === 0) {
      return { ok: true, skipped: false, inserted: 0 };
    }

    const inserted = runWriteTransaction(dataDir, (db) => insertNormalizedSignalsInTx(db, normalized));
    return { ok: true, skipped: false, inserted };
  } catch (err) {
    return { ok: false, skipped: false, inserted: 0, error: String(err?.message || 'db_error') };
  }
}

function readPendingOffset(offsetPath) {
  try {
    const raw = readFileSyncWithRetry(offsetPath);
    if (raw === null) return { offset: 0, headLen: 0, headDigest: '', existed: false };
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    const off = Number(parsed?.offset);
    const headLen = Number(parsed?.headLen);
    const headDigest = typeof parsed?.headDigest === 'string' ? parsed.headDigest : '';
    return {
      offset: Number.isFinite(off) && off >= 0 ? Math.trunc(off) : 0,
      headLen: Number.isFinite(headLen) && headLen > 0 ? Math.trunc(headLen) : 0,
      headDigest,
      existed: true
    };
  } catch {
    return { offset: 0, headLen: 0, headDigest: '', existed: false };
  }
}

function readFileHeadDigest(filePath, sampleBytes) {
  if (!sampleBytes || sampleBytes <= 0) return { headLen: 0, headDigest: '' };
  let fd = null;
  try {
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(sampleBytes);
    const readLen = readSync(fd, buf, 0, sampleBytes, 0);
    if (readLen <= 0) return { headLen: 0, headDigest: '' };
    const headDigest = createHash('sha256').update(buf.subarray(0, readLen)).digest('hex').slice(0, 16);
    return { headLen: readLen, headDigest };
  } catch {
    return { headLen: 0, headDigest: '' };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

function writePendingOffset(offsetPath, offset, headInfo = { headLen: 0, headDigest: '' }) {
  const safeOffset = Math.max(0, Math.trunc(offset));
  const payload = safeOffset > 0 && headInfo.headLen > 0 && headInfo.headDigest
    ? { offset: safeOffset, headLen: headInfo.headLen, headDigest: headInfo.headDigest }
    : { offset: safeOffset };
  atomicWriteFileSync(offsetPath, JSON.stringify(payload) + '\n');
}

function trySafeTruncatePendingSignals(jsonlPath, offsetPath, expectedOffset, thresholdBytes) {
  let truncated = false;
  try {
    withFileLockSync(`${jsonlPath}.lock`, () => {
      const latestSize = Math.max(0, Number(statSync(jsonlPath).size || 0));
      if (expectedOffset >= latestSize && latestSize > thresholdBytes) {
        truncateSync(jsonlPath, 0);
        writePendingOffset(offsetPath, 0);
        truncated = true;
      }
    }, { timeoutMs: 800, staleMs: 10000 });
  } catch {
    // 锁等待超时或瞬态异常 Fail-Open，下轮重试截断
  }
  return truncated;
}

/**
 * 增量归并 pending-signals.jsonl 到 evolution.db（不消费半行、轮转归零、超阈值且到尾截断为 0）
 */
export function mergePendingSignalsFile({
  dataDir,
  maxBytes = MAX_PENDING_SIGNALS_READ_BYTES,
  truncateThresholdBytes = MAX_PENDING_SIGNALS_FILE_BYTES,
  skipIfLocked = true,
  now = Date.now()
} = {}) {
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { skipped: true, reason: 'exclusive_lock', inserted: 0, truncated: false };
    }

    const jsonlPath = getPendingSignalsPath(dataDir);
    const offsetPath = getPendingOffsetPath(dataDir);
    if (!existsSync(jsonlPath)) {
      return { skipped: false, inserted: 0, truncated: false, offset: 0 };
    }

    const safeMaxBytes = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
      ? Math.trunc(Number(maxBytes))
      : MAX_PENDING_SIGNALS_READ_BYTES;
    const safeTruncateThreshold = Number.isFinite(Number(truncateThresholdBytes)) && Number(truncateThresholdBytes) > 0
      ? Math.trunc(Number(truncateThresholdBytes))
      : MAX_PENDING_SIGNALS_FILE_BYTES;

    let st;
    try {
      st = statSync(jsonlPath);
    } catch {
      return { skipped: false, inserted: 0, truncated: false, offset: 0 };
    }

    const fileSize = Math.max(0, Number(st.size || 0));
    const savedState = readPendingOffset(offsetPath);
    let offset = savedState.offset;
    let rotated = false;
    if (fileSize < offset) {
      offset = 0;
      rotated = true;
    } else if (offset > 0 && savedState.headLen > 0 && savedState.headDigest) {
      const curHead = readFileHeadDigest(jsonlPath, savedState.headLen);
      if (curHead.headLen !== savedState.headLen || curHead.headDigest !== savedState.headDigest) {
        // 文件头部内容变更（覆写/快速轮转后又迅速增长），重置游标避免丢行或切半行
        offset = 0;
        rotated = true;
      }
    }

    if (fileSize === 0 || fileSize <= offset) {
      if (offset >= fileSize && fileSize > safeTruncateThreshold) {
        if (trySafeTruncatePendingSignals(jsonlPath, offsetPath, offset, safeTruncateThreshold)) {
          return { skipped: false, inserted: 0, truncated: true, offset: 0 };
        }
      }
      if (rotated) {
        writePendingOffset(offsetPath, offset);
      }
      return { skipped: false, inserted: 0, truncated: false, offset };
    }

    const toRead = Math.min(fileSize - offset, safeMaxBytes);
    const buf = Buffer.allocUnsafe(toRead);
    let bytesRead = 0;
    let fd = null;
    try {
      fd = openSync(jsonlPath, 'r');
      bytesRead = readSync(fd, buf, 0, toRead, offset);
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch { /* noop */ }
      }
    }

    if (bytesRead <= 0) {
      return { skipped: false, inserted: 0, truncated: false, offset };
    }

    const slice = buf.subarray(0, bytesRead);
    const lastNl = slice.lastIndexOf(0x0a);

    if (lastNl < 0) {
      // 未出现完整换行符：若超出了正常单行上限且并非文件末尾半行，跳过异常超长残片避免阻塞
      if (offset + bytesRead < fileSize && bytesRead >= Math.max(safeMaxBytes, MAX_SIGNAL_LINE_BYTES)) {
        const skippedOffset = offset + bytesRead;
        const headInfo = readFileHeadDigest(jsonlPath, Math.min(PENDING_HEAD_SAMPLE_BYTES, skippedOffset));
        writePendingOffset(offsetPath, skippedOffset, headInfo);
        return { skipped: false, inserted: 0, truncated: false, offset: skippedOffset };
      }
      if (rotated) {
        writePendingOffset(offsetPath, offset);
      }
      return { skipped: false, inserted: 0, truncated: false, offset };
    }

    const consumedBytes = lastNl + 1;
    const newOffset = offset + consumedBytes;
    const textChunk = slice.subarray(0, consumedBytes).toString('utf8');
    const fallbackTs = normalizeNowMs(now);
    const signals = [];

    for (const line of textChunk.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        const norm = normalizeSignalRecord(parsed, fallbackTs);
        if (norm) signals.push(norm);
      } catch {
        // 损坏 JSON 行 Fail-Open 跳过
      }
    }

    let inserted = 0;
    if (signals.length > 0) {
      inserted = runWriteTransaction(dataDir, (db) => insertNormalizedSignalsInTx(db, signals));
    }

    const headInfo = readFileHeadDigest(jsonlPath, Math.min(PENDING_HEAD_SAMPLE_BYTES, newOffset));
    writePendingOffset(offsetPath, newOffset, headInfo);

    let truncated = false;
    let finalOffset = newOffset;
    if (newOffset >= fileSize && fileSize > safeTruncateThreshold) {
      if (trySafeTruncatePendingSignals(jsonlPath, offsetPath, newOffset, safeTruncateThreshold)) {
        finalOffset = 0;
        truncated = true;
      }
    }

    return {
      skipped: false,
      inserted,
      truncated,
      offset: finalOffset
    };
  } catch {
    return { skipped: false, inserted: 0, truncated: false };
  }
}

// =============================================================================
// 5. 项目记忆与演进收件箱（C2 / C4 / D4）
// =============================================================================

function mapMemoryRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    scope: String(row.scope || ''),
    workspaceHash: String(row.workspace_hash || ''),
    stackTag: String(row.stack_tag || ''),
    sourceType: String(row.source_type || ''),
    category: String(row.category || ''),
    title: String(row.title || ''),
    guidance: String(row.guidance || ''),
    pathGlobs: safeParseJsonArray(row.path_globs_json),
    errorSignatures: safeParseJsonArray(row.error_signatures_json),
    keywords: safeParseJsonArray(row.keywords_json),
    codeAnchors: safeParseJsonArray(row.code_anchors_json),
    sourceEvidence: safeParseJsonObject(row.source_evidence_json),
    status: String(row.status || 'active'),
    hitCount: Number(row.hit_count || 0),
    lastHitMs: row.last_hit_ms !== null && row.last_hit_ms !== undefined ? Number(row.last_hit_ms) : null,
    createdMs: Number(row.created_ms || 0),
    updatedMs: Number(row.updated_ms || 0)
  };
}

function mapInboxRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    createdMs: Number(row.created_ms || 0),
    workspaceHash: String(row.workspace_hash || ''),
    targetKind: String(row.target_kind || ''),
    title: String(row.title || ''),
    rationale: String(row.rationale || ''),
    evidence: safeParseJsonObject(row.evidence_json),
    draftPayload: safeParseJson(row.draft_payload_json, {}),
    dedupeKey: String(row.dedupe_key || ''),
    estimatedTokenTax: row.estimated_token_tax !== null && row.estimated_token_tax !== undefined
      ? Number(row.estimated_token_tax)
      : null,
    status: String(row.status || 'pending'),
    decidedMs: row.decided_ms !== null && row.decided_ms !== undefined ? Number(row.decided_ms) : null
  };
}

/**
 * 按 (workspace_hash, scope, title) 幂等写入或合并更新项目记忆（数组字段取并集，guidance 以新值为准）
 */
export function upsertProjectMemory(memory, { dataDir, skipIfLocked = true, now = Date.now() } = {}) {
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { skipped: true, reason: 'exclusive_lock' };
    }
    if (!memory || typeof memory !== 'object' || Array.isArray(memory)) {
      return { skipped: false, id: null, created: false, updated: false };
    }

    const title = String(memory.title ?? '').trim();
    if (!title) {
      return { skipped: false, id: null, created: false, updated: false };
    }

    const rawScope = String(memory.scope ?? 'project_private').trim();
    const scope = VALID_MEMORY_SCOPES.has(rawScope) ? rawScope : 'project_private';
    const workspaceHash = String(memory.workspaceHash ?? memory.workspace_hash ?? '').trim();
    const stackTag = String(memory.stackTag ?? memory.stack_tag ?? '').trim();
    const rawSourceType = String(memory.sourceType ?? memory.source_type ?? 'native').trim();
    const sourceType = VALID_MEMORY_SOURCES.has(rawSourceType) ? rawSourceType : 'native';
    const category = String(memory.category ?? 'general').trim() || 'general';
    const hasExplicitStatus = typeof memory.status === 'string' && VALID_MEMORY_STATUSES.has(memory.status.trim());
    const status = hasExplicitStatus ? memory.status.trim() : 'active';
    const guidance = String(memory.guidance ?? '');
    const nowMs = normalizeNowMs(now);

    const inPathGlobs = normalizeStringArrayUnique(memory.pathGlobs ?? memory.path_globs);
    const inErrorSigs = normalizeStringArrayUnique(memory.errorSignatures ?? memory.error_signatures);
    const inKeywords = normalizeStringArrayUnique(memory.keywords);
    const inCodeAnchors = mergeCodeAnchorsUnique([], memory.codeAnchors ?? memory.code_anchors);
    const inEvidence = sanitizePlainObject(memory.sourceEvidence ?? memory.source_evidence);

    const hasHitCount = Number.isFinite(Number(memory.hitCount ?? memory.hit_count));
    const inHitCount = hasHitCount ? Math.max(0, Math.trunc(Number(memory.hitCount ?? memory.hit_count))) : 0;
    const rawLastHit = memory.lastHitMs ?? memory.last_hit_ms;
    const hasLastHit = rawLastHit !== undefined && rawLastHit !== null && Number.isFinite(Number(rawLastHit));
    const inLastHitMs = hasLastHit ? Math.trunc(Number(rawLastHit)) : null;

    const outcome = runWriteTransaction(dataDir, (db) => {
      const existing = db.prepare(
        'SELECT * FROM project_memories WHERE workspace_hash = ? AND scope = ? AND title = ?'
      ).get(workspaceHash, scope, title);

      if (!existing) {
        const res = db.prepare(`
          INSERT INTO project_memories (
            scope, workspace_hash, stack_tag, source_type, category, title, guidance,
            path_globs_json, error_signatures_json, keywords_json, code_anchors_json,
            source_evidence_json, status, hit_count, last_hit_ms, created_ms, updated_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          scope,
          workspaceHash,
          stackTag,
          sourceType,
          category,
          title,
          guidance,
          JSON.stringify(inPathGlobs),
          JSON.stringify(inErrorSigs),
          JSON.stringify(inKeywords),
          JSON.stringify(inCodeAnchors),
          JSON.stringify(inEvidence),
          status,
          inHitCount,
          inLastHitMs,
          nowMs,
          nowMs
        );
        return {
          id: Number(res.lastInsertRowid),
          created: true,
          updated: false
        };
      }

      const mergedGlobs = mergeStringArraysUnique(safeParseJsonArray(existing.path_globs_json), inPathGlobs);
      const mergedErrors = mergeStringArraysUnique(safeParseJsonArray(existing.error_signatures_json), inErrorSigs);
      const mergedKeywords = mergeStringArraysUnique(safeParseJsonArray(existing.keywords_json), inKeywords);
      const mergedAnchors = mergeCodeAnchorsUnique(safeParseJsonArray(existing.code_anchors_json), inCodeAnchors);
      const prevEvidence = safeParseJsonObject(existing.source_evidence_json);
      const mergedEvidence = { ...prevEvidence, ...inEvidence };

      const nextGuidance = guidance ? guidance : String(existing.guidance || '');
      const nextStackTag = stackTag || String(existing.stack_tag || '');
      const nextSourceType = memory.sourceType || memory.source_type ? sourceType : String(existing.source_type || 'native');
      const nextCategory = memory.category ? category : String(existing.category || 'general');
      const nextStatus = hasExplicitStatus ? status : String(existing.status || 'active');
      const nextHitCount = hasHitCount
        ? Math.max(Number(existing.hit_count || 0), inHitCount)
        : Number(existing.hit_count || 0);
      const prevLastHit = existing.last_hit_ms !== null && existing.last_hit_ms !== undefined
        ? Number(existing.last_hit_ms)
        : null;
      const nextLastHit = hasLastHit
        ? (prevLastHit !== null ? Math.max(prevLastHit, inLastHitMs) : inLastHitMs)
        : prevLastHit;

      db.prepare(`
        UPDATE project_memories
        SET stack_tag = ?, source_type = ?, category = ?, guidance = ?,
            path_globs_json = ?, error_signatures_json = ?, keywords_json = ?,
            code_anchors_json = ?, source_evidence_json = ?, status = ?,
            hit_count = ?, last_hit_ms = ?, updated_ms = ?
        WHERE id = ?
      `).run(
        nextStackTag,
        nextSourceType,
        nextCategory,
        nextGuidance,
        JSON.stringify(mergedGlobs),
        JSON.stringify(mergedErrors),
        JSON.stringify(mergedKeywords),
        JSON.stringify(mergedAnchors),
        JSON.stringify(mergedEvidence),
        nextStatus,
        nextHitCount,
        nextLastHit,
        nowMs,
        existing.id
      );
      return {
        id: Number(existing.id),
        created: false,
        updated: true
      };
    });

    return { skipped: false, ...outcome };
  } catch {
    return { skipped: false, id: null, created: false, updated: false };
  }
}

/**
 * 查询项目记忆列表（只读 Fail-Open）
 */
export function listProjectMemories({
  dataDir,
  workspaceHash,
  scope,
  status,
  excludeArchived = false,
  stackTag,
  limit
} = {}) {
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return [];

    const clauses = [];
    const params = [];
    if (workspaceHash !== undefined && workspaceHash !== null) {
      clauses.push('workspace_hash = ?');
      params.push(String(workspaceHash).trim());
    }
    if (typeof scope === 'string' && scope.trim()) {
      clauses.push('scope = ?');
      params.push(scope.trim());
    }
    if (typeof status === 'string' && status.trim()) {
      clauses.push('status = ?');
      params.push(status.trim());
    } else if (excludeArchived === true) {
      clauses.push("status <> 'archived'");
    }
    if (typeof stackTag === 'string' && stackTag.trim()) {
      clauses.push('stack_tag = ?');
      params.push(stackTag.trim());
    }

    let sql = 'SELECT * FROM project_memories';
    if (clauses.length > 0) {
      sql += ` WHERE ${clauses.join(' AND ')}`;
    }
    sql += ' ORDER BY COALESCE(last_hit_ms, 0) DESC, updated_ms DESC, id DESC';

    const numLimit = Number(limit);
    if (Number.isFinite(numLimit) && numLimit > 0) {
      sql += ' LIMIT ?';
      params.push(Math.trunc(numLimit));
    }

    const rows = db.prepare(sql).all(...params);
    return rows.map(mapMemoryRow);
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

function computeDefaultProposalDedupeKey(workspaceHash, targetKind, title) {
  const normTitle = String(title || '').toLowerCase().replace(/\s+/g, ' ').trim();
  return createHash('sha256')
    .update(`${workspaceHash}|${targetKind}|${normTitle}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
}

/**
 * 创建演进收件箱提案（pending 态按 dedupe_key 去重并累加证据；达到 inboxSoftCap 拒收并记 inbox_full 事件）
 */
export function createInboxProposal(
  proposal,
  { dataDir, inboxSoftCap = 100, skipIfLocked = true, now = Date.now() } = {}
) {
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { skipped: true, rejected: false, reason: 'exclusive_lock' };
    }
    if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
      return { skipped: false, rejected: true, reason: 'invalid_proposal' };
    }

    const title = String(proposal.title ?? '').trim();
    const rawTargetKind = String(proposal.targetKind ?? proposal.target_kind ?? '').trim();
    const targetKind = VALID_INBOX_TARGETS.has(rawTargetKind) ? rawTargetKind : '';
    if (!title || !targetKind) {
      return { skipped: false, rejected: true, reason: 'invalid_proposal' };
    }

    const workspaceHash = String(proposal.workspaceHash ?? proposal.workspace_hash ?? '').trim();
    const rationale = String(proposal.rationale ?? '').trim();
    const dedupeKey = String(proposal.dedupeKey ?? proposal.dedupe_key ?? '').trim() ||
      computeDefaultProposalDedupeKey(workspaceHash, targetKind, title);
    const inEvidence = sanitizePlainObject(proposal.evidence);
    const rawDraft = proposal.draftPayload ?? proposal.draft_payload ?? {};
    const draftPayloadJson = typeof rawDraft === 'string'
      ? rawDraft
      : JSON.stringify(Array.isArray(rawDraft) ? rawDraft : sanitizePlainObject(rawDraft));
    const rawTax = proposal.estimatedTokenTax ?? proposal.estimated_token_tax;
    const estimatedTokenTax = rawTax !== undefined && rawTax !== null && Number.isFinite(Number(rawTax))
      ? Math.max(0, Math.trunc(Number(rawTax)))
      : null;
    const safeCap = Number.isFinite(Number(inboxSoftCap)) && Number(inboxSoftCap) > 0
      ? Math.trunc(Number(inboxSoftCap))
      : 100;
    const nowMs = normalizeNowMs(now);

    const outcome = runWriteTransaction(dataDir, (db) => {
      const existing = db.prepare(
        "SELECT * FROM evolution_inbox WHERE dedupe_key = ? AND status = 'pending'"
      ).get(dedupeKey);

      if (existing) {
        const mergedEvidence = mergeEvidenceObjects(
          safeParseJsonObject(existing.evidence_json),
          inEvidence
        );
        db.prepare('UPDATE evolution_inbox SET evidence_json = ? WHERE id = ?').run(
          JSON.stringify(mergedEvidence),
          existing.id
        );
        return {
          rejected: false,
          deduplicated: true,
          id: Number(existing.id),
          dedupeKey
        };
      }

      const countRow = db.prepare("SELECT COUNT(*) AS c FROM evolution_inbox WHERE status = 'pending'").get();
      const pendingCount = Number(countRow?.c || 0);
      if (pendingCount >= safeCap) {
        return {
          rejected: true,
          deduplicated: false,
          reason: 'inbox_full',
          pendingCount,
          inboxSoftCap: safeCap
        };
      }

      const res = db.prepare(`
        INSERT INTO evolution_inbox (
          created_ms, workspace_hash, target_kind, title, rationale,
          evidence_json, draft_payload_json, dedupe_key, estimated_token_tax, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
      `).run(
        nowMs,
        workspaceHash,
        targetKind,
        title,
        rationale,
        JSON.stringify(inEvidence),
        draftPayloadJson,
        dedupeKey,
        estimatedTokenTax
      );

      return {
        rejected: false,
        deduplicated: false,
        id: Number(res.lastInsertRowid),
        dedupeKey
      };
    });

    if (outcome.rejected && outcome.reason === 'inbox_full') {
      try {
        appendEvent(
          {
            ts: nowMs,
            event: 'Evolution',
            rule: 'inbox_full',
            action: 'reject',
            target: title.slice(0, 80),
            reason: `演进收件箱 pending 提案已达软上限（${outcome.pendingCount}/${outcome.inboxSoftCap}），拒收新提案`
          },
          { dataDir: resolveDataDirArg(dataDir) }
        );
      } catch {
        // 审计日志 Fail-Open
      }
    }

    return { skipped: false, ...outcome };
  } catch {
    return { skipped: false, rejected: false };
  }
}

/**
 * 查询演进收件箱提案列表（只读 Fail-Open）
 */
export function listInboxProposals({ dataDir, workspaceHash, status, targetKind, limit } = {}) {
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return [];

    const clauses = [];
    const params = [];
    if (workspaceHash !== undefined && workspaceHash !== null) {
      clauses.push('workspace_hash = ?');
      params.push(String(workspaceHash).trim());
    }
    if (typeof status === 'string' && status.trim()) {
      clauses.push('status = ?');
      params.push(status.trim());
    }
    if (typeof targetKind === 'string' && targetKind.trim()) {
      clauses.push('target_kind = ?');
      params.push(targetKind.trim());
    }

    let sql = 'SELECT * FROM evolution_inbox';
    if (clauses.length > 0) {
      sql += ` WHERE ${clauses.join(' AND ')}`;
    }
    sql += ' ORDER BY created_ms DESC, id DESC';

    const numLimit = Number(limit);
    if (Number.isFinite(numLimit) && numLimit > 0) {
      sql += ' LIMIT ?';
      params.push(Math.trunc(numLimit));
    }

    const rows = db.prepare(sql).all(...params);
    return rows.map(mapInboxRow);
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

// =============================================================================
// 6. 供 W3 / W4 / 摩擦采集器复用的基础状态更新与汇总辅助
// =============================================================================

/**
 * 批量累计项目记忆命中次数与最近命中时间
 */
export function recordMemoryHits(ids, { dataDir, now = Date.now(), skipIfLocked = true } = {}) {
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { skipped: true, reason: 'exclusive_lock', updated: 0 };
    }
    const cleanIds = [];
    const seen = new Set();
    if (Array.isArray(ids)) {
      for (const rawId of ids) {
        const id = Math.trunc(Number(rawId));
        if (Number.isInteger(id) && id > 0 && !seen.has(id)) {
          seen.add(id);
          cleanIds.push(id);
        }
      }
    }
    if (cleanIds.length === 0) {
      return { skipped: false, updated: 0 };
    }

    const nowMs = normalizeNowMs(now);
    const updated = runWriteTransaction(dataDir, (db) => {
      const stmt = db.prepare(`
        UPDATE project_memories
        SET hit_count = hit_count + 1,
            last_hit_ms = CASE
              WHEN last_hit_ms IS NULL OR last_hit_ms < ? THEN ?
              ELSE last_hit_ms
            END,
            updated_ms = ?
        WHERE id = ?
      `);
      let count = 0;
      for (const id of cleanIds) {
        const res = stmt.run(nowMs, nowMs, nowMs, id);
        count += Number(res?.changes || 0);
      }
      return count;
    });

    return { skipped: false, updated };
  } catch {
    return { skipped: false, updated: 0 };
  }
}

/**
 * 更新单条项目记忆状态（active | stale | archived）
 */
export function updateMemoryStatus(id, status, { dataDir, now = Date.now(), skipIfLocked = true } = {}) {
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { skipped: true, reason: 'exclusive_lock', updated: 0 };
    }
    const numId = Math.trunc(Number(id));
    const cleanStatus = String(status ?? '').trim();
    if (!Number.isInteger(numId) || numId <= 0 || !VALID_MEMORY_STATUSES.has(cleanStatus)) {
      return { skipped: false, updated: 0 };
    }

    const nowMs = normalizeNowMs(now);
    const updated = runWriteTransaction(dataDir, (db) => {
      const res = db.prepare('UPDATE project_memories SET status = ?, updated_ms = ? WHERE id = ?').run(
        cleanStatus,
        nowMs,
        numId
      );
      return Number(res?.changes || 0);
    });
    return { skipped: false, updated };
  } catch {
    return { skipped: false, updated: 0 };
  }
}

/**
 * 决策演进收件箱提案状态（approved | rejected | pending）
 */
export function decideInboxProposal(id, status, { dataDir, now = Date.now(), skipIfLocked = true } = {}) {
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { skipped: true, reason: 'exclusive_lock', updated: 0 };
    }
    const numId = Math.trunc(Number(id));
    const cleanStatus = String(status ?? '').trim();
    if (!Number.isInteger(numId) || numId <= 0 || !VALID_INBOX_STATUSES.has(cleanStatus)) {
      return { skipped: false, updated: 0 };
    }

    const nowMs = normalizeNowMs(now);
    const decidedMs = cleanStatus === 'pending' ? null : nowMs;
    const updated = runWriteTransaction(dataDir, (db) => {
      const res = db.prepare('UPDATE evolution_inbox SET status = ?, decided_ms = ? WHERE id = ?').run(
        cleanStatus,
        decidedMs,
        numId
      );
      return Number(res?.changes || 0);
    });
    return { skipped: false, updated };
  } catch {
    return { skipped: false, updated: 0 };
  }
}

/**
 * 消化未处理的 memory_hit 与 user_correction（#memory-stale）反馈信号，同步更新命中计数与过时状态
 */
export function consumeMemoryFeedbackSignals({
  dataDir,
  now = Date.now(),
  skipIfLocked = true,
  resolveStackTags = null
} = {}) {
  const empty = {
    skipped: false,
    processedHits: 0,
    hitUpdates: 0,
    processedCorrections: 0,
    staledMemories: 0,
    affectedWorkspaces: [],
    rebuiltWorkspaces: []
  };
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { ...empty, skipped: true, reason: 'exclusive_lock' };
    }
    if (!existsSync(getEvolutionDbPath(dataDir))) {
      return empty;
    }

    const nowMs = normalizeNowMs(now);
    const res = runWriteTransaction(dataDir, (db) => {
      const rows = db.prepare(`
        SELECT id, ts, workspace_hash, conversation_id, signal_type, target, payload_json
        FROM friction_signals
        WHERE processed = 0 AND signal_type IN ('memory_hit', 'user_correction')
        ORDER BY ts ASC, id ASC
        LIMIT 500
      `).all();

      if (rows.length === 0) {
        return {
          processedHits: 0,
          hitUpdates: 0,
          processedCorrections: 0,
          staledMemories: 0,
          affectedWorkspaces: [],
          hasSharedOrGlobalStale: false
        };
      }

      const stmtHitMem = db.prepare(`
        UPDATE project_memories
        SET hit_count = hit_count + 1,
            last_hit_ms = CASE
              WHEN last_hit_ms IS NULL OR last_hit_ms < ? THEN ?
              ELSE last_hit_ms
            END,
            updated_ms = ?
        WHERE id = ?
      `);
      const stmtMarkProcessed = db.prepare('UPDATE friction_signals SET processed = 1 WHERE id = ?');
      const stmtFindConvHits = db.prepare(`
        SELECT payload_json
        FROM friction_signals
        WHERE signal_type = 'memory_hit'
          AND conversation_id = ?
          AND ts >= ?
          AND ts <= ?
        ORDER BY ts DESC, id DESC
      `);
      const stmtGetMemMeta = db.prepare('SELECT id, scope, workspace_hash, status FROM project_memories WHERE id = ?');
      const stmtStaleMem = db.prepare(
        "UPDATE project_memories SET status = 'stale', updated_ms = ? WHERE id = ? AND status = 'active'"
      );

      let processedHits = 0;
      let hitUpdates = 0;
      let processedCorrections = 0;
      let staledMemories = 0;
      const affectedWorkspaces = new Set();
      let hasSharedOrGlobalStale = false;

      const extractIds = (payload) => {
        const rawIds = Array.isArray(payload?.ids)
          ? payload.ids
          : (Array.isArray(payload?.memoryIds) ? payload.memoryIds : []);
        const out = [];
        const seen = new Set();
        for (const item of rawIds) {
          const n = Math.trunc(Number(item));
          if (Number.isInteger(n) && n > 0 && !seen.has(n)) {
            seen.add(n);
            out.push(n);
          }
        }
        return out;
      };

      for (const row of rows) {
        const payload = safeParseJsonObject(row.payload_json);
        const signalType = String(row.signal_type || '');
        const sigTs = Number(row.ts) > 0 ? Number(row.ts) : nowMs;

        if (signalType === 'memory_hit') {
          const ids = extractIds(payload);
          for (const memId of ids) {
            const uRes = stmtHitMem.run(sigTs, sigTs, nowMs, memId);
            hitUpdates += Number(uRes?.changes || 0);
          }
          stmtMarkProcessed.run(row.id);
          processedHits += 1;
          continue;
        }

        if (signalType === 'user_correction') {
          const targetLower = String(row.target || '').toLowerCase();
          const tagLower = String(payload.tag || '').toLowerCase();
          const isStaleCorrection =
            targetLower.includes('#memory-stale') ||
            tagLower.includes('#memory-stale') ||
            payload.stale === true;

          if (isStaleCorrection) {
            let targetIds = extractIds(payload);
            const convId = String(row.conversation_id || '').trim();
            if (targetIds.length === 0 && convId) {
              const hitRows = stmtFindConvHits.all(convId, sigTs - SEVEN_DAYS_MS, sigTs);
              const collected = new Set();
              for (const hr of hitRows) {
                const hp = safeParseJsonObject(hr.payload_json);
                for (const mid of extractIds(hp)) {
                  collected.add(mid);
                }
              }
              targetIds = Array.from(collected);
            }

            for (const memId of targetIds) {
              const meta = stmtGetMemMeta.get(memId);
              if (!meta) continue;
              const sRes = stmtStaleMem.run(nowMs, memId);
              if (Number(sRes?.changes || 0) > 0) {
                staledMemories += 1;
                if (meta.scope === 'global' || meta.scope === 'stack') {
                  hasSharedOrGlobalStale = true;
                } else if (meta.workspace_hash) {
                  affectedWorkspaces.add(String(meta.workspace_hash));
                }
              }
            }
            if (row.workspace_hash && staledMemories > 0) {
              affectedWorkspaces.add(String(row.workspace_hash));
            }
          }
          stmtMarkProcessed.run(row.id);
          processedCorrections += 1;
        }
      }

      return {
        processedHits,
        hitUpdates,
        processedCorrections,
        staledMemories,
        affectedWorkspaces: Array.from(affectedWorkspaces),
        hasSharedOrGlobalStale
      };
    });

    // 若有记忆被标为 stale，同步刷新对应工作区已有索引立即停止召回
    const rebuiltWorkspaces = [];
    if (res.staledMemories > 0) {
      const toRebuild = new Set(res.affectedWorkspaces);
      if (res.hasSharedOrGlobalStale) {
        const projectsDir = join(resolveDataDirArg(dataDir), 'projects');
        if (existsSync(projectsDir)) {
          try {
            for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
              if (entry.isDirectory() && existsSync(join(projectsDir, entry.name, 'memory-index.json'))) {
                toRebuild.add(entry.name);
              }
            }
          } catch {
            // 忽略扫描异常
          }
        }
      }
      for (const wsHash of toRebuild) {
        if (!existsSync(getMemoryIndexPath(wsHash, dataDir))) continue;
        let stackTags = null;
        if (typeof resolveStackTags === 'function') {
          const resolved = resolveStackTags(wsHash);
          if (Array.isArray(resolved)) stackTags = resolved;
        }
        if (stackTags === null) {
          const prevIdx = readMemoryIndex(wsHash, { dataDir });
          stackTags = Array.isArray(prevIdx?.entries)
            ? [...new Set(prevIdx.entries.filter((e) => e.scope === 'stack' && e.stackTag).map((e) => e.stackTag))]
            : [];
        }
        rebuildMemoryIndex(wsHash, { dataDir, stackTags, now: nowMs });
        rebuiltWorkspaces.push(wsHash);
      }
    }

    return {
      skipped: false,
      processedHits: res.processedHits,
      hitUpdates: res.hitUpdates,
      processedCorrections: res.processedCorrections,
      staledMemories: res.staledMemories,
      affectedWorkspaces: res.affectedWorkspaces,
      rebuiltWorkspaces
    };
  } catch {
    return empty;
  }
}

const DETERMINISTIC_SIGNAL_TYPES = new Set([
  'cmd_fail_then_fix',
  'inject',
  'inject_outcome',
  'escape_hatch'
]);
const EVOLVE_SIGNAL_TYPE_SET = new Set(EVOLVE_SIGNAL_TYPES);

function createEmptySignalsBreakdown() {
  return {
    deterministicPending: 0,
    evolvePending: 0,
    byTypeUnprocessed: {
      cmd_fail: 0,
      cmd_fail_then_fix: 0,
      repeat_file_edit: 0,
      gate_intercept: 0,
      inject: 0,
      inject_outcome: 0,
      escape_hatch: 0,
      other: 0
    }
  };
}

/**
 * 获取 evolution.db 各表计数汇总（只读 Fail-Open）
 */
export function getEvolutionSummary({ dataDir, workspaceHash = '' } = {}) {
  const empty = {
    dbExists: false,
    signalsTotal: 0,
    signalsUnprocessed: 0,
    signalsBreakdown: createEmptySignalsBreakdown(),
    memoriesByStatus: { active: 0, stale: 0, archived: 0 },
    inboxByStatus: { pending: 0, approved: 0, rejected: 0 }
  };
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return empty;

    const wsFilter = String(workspaceHash ?? '').trim();
    const sigGroups = wsFilter
      ? db.prepare(`
          SELECT signal_type, processed, COUNT(*) AS c
          FROM friction_signals
          WHERE workspace_hash = ?
          GROUP BY signal_type, processed
        `).all(wsFilter)
      : db.prepare(`
          SELECT signal_type, processed, COUNT(*) AS c
          FROM friction_signals
          GROUP BY signal_type, processed
        `).all();

    let signalsTotal = 0;
    let signalsUnprocessed = 0;
    const signalsBreakdown = createEmptySignalsBreakdown();
    for (const r of sigGroups) {
      const cnt = Number(r.c || 0);
      const sigType = String(r.signal_type || '').trim();
      const processed = Number(r.processed || 0);
      signalsTotal += cnt;
      if (processed === 0) {
        signalsUnprocessed += cnt;
        if (DETERMINISTIC_SIGNAL_TYPES.has(sigType)) {
          signalsBreakdown.deterministicPending += cnt;
        } else if (EVOLVE_SIGNAL_TYPE_SET.has(sigType)) {
          signalsBreakdown.evolvePending += cnt;
        }
        if (Object.prototype.hasOwnProperty.call(signalsBreakdown.byTypeUnprocessed, sigType)) {
          signalsBreakdown.byTypeUnprocessed[sigType] += cnt;
        } else {
          signalsBreakdown.byTypeUnprocessed.other += cnt;
        }
      }
    }

    const memGroups = wsFilter
      ? db.prepare('SELECT status, COUNT(*) AS c FROM project_memories WHERE workspace_hash = ? GROUP BY status').all(wsFilter)
      : db.prepare('SELECT status, COUNT(*) AS c FROM project_memories GROUP BY status').all();
    const memoriesByStatus = { active: 0, stale: 0, archived: 0 };
    for (const r of memGroups) {
      const s = String(r.status || '');
      if (Object.prototype.hasOwnProperty.call(memoriesByStatus, s)) {
        memoriesByStatus[s] = Number(r.c || 0);
      }
    }

    const inboxGroups = wsFilter
      ? db.prepare('SELECT status, COUNT(*) AS c FROM evolution_inbox WHERE workspace_hash = ? GROUP BY status').all(wsFilter)
      : db.prepare('SELECT status, COUNT(*) AS c FROM evolution_inbox GROUP BY status').all();
    const inboxByStatus = { pending: 0, approved: 0, rejected: 0 };
    for (const r of inboxGroups) {
      const s = String(r.status || '');
      if (Object.prototype.hasOwnProperty.call(inboxByStatus, s)) {
        inboxByStatus[s] = Number(r.c || 0);
      }
    }

    return {
      dbExists: true,
      signalsTotal,
      signalsUnprocessed,
      signalsBreakdown,
      memoriesByStatus,
      inboxByStatus
    };
  } catch {
    return empty;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 按未处理 /evolve 原始摩擦线索数量降序统计各工作区（只读 Fail-Open）
 * 供面板在「全部观察工作区」模式下自动选择线索最多的目标工作区执行语义提炼
 */
export function rankWorkspacesByEvolvePending({ dataDir } = {}) {
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return [];

    const types = [...EVOLVE_SIGNAL_TYPES];
    const placeholders = types.map(() => '?').join(', ');
    const rows = db.prepare(`
      SELECT workspace_hash, COUNT(*) AS c, MAX(ts) AS last_ts
      FROM friction_signals
      WHERE processed = 0
        AND workspace_hash <> ''
        AND signal_type IN (${placeholders})
      GROUP BY workspace_hash
      ORDER BY c DESC, last_ts DESC
    `).all(...types);

    return rows.map((r) => ({
      workspaceHash: String(r.workspace_hash || '').trim(),
      evolvePending: Number(r.c || 0),
      lastTs: Number(r.last_ts || 0)
    })).filter((item) => item.workspaceHash && item.evolvePending > 0);
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 列出仍缺工作区归属（workspace_hash 为空）的会话 ID（按最近信号时间降序，只读 Fail-Open）
 */
export function listConversationsMissingWorkspace({ dataDir, limit = 20 } = {}) {
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return [];
    const safeLimit = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.min(200, Math.trunc(Number(limit))) : 20;
    const rows = db.prepare(`
      SELECT conversation_id AS cid, MAX(ts) AS last_ts
      FROM friction_signals
      WHERE workspace_hash = '' AND conversation_id <> ''
      GROUP BY conversation_id
      ORDER BY last_ts DESC
      LIMIT ?
    `).all(safeLimit);
    return rows.map((r) => String(r.cid || '').trim()).filter(Boolean);
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 为缺失工作区归属的会话信号批量回填 workspace_hash（仅更新原本为空的行，遇独占锁跳过，Fail-Open）
 * @param {Map<string,string>|Record<string,string>} mapping 会话 ID -> 工作区哈希
 */
export function backfillSignalWorkspaces(mapping, { dataDir, skipIfLocked = true, now = Date.now() } = {}) {
  try {
    const entries = mapping instanceof Map ? [...mapping.entries()] : Object.entries(mapping || {});
    const clean = entries
      .map(([cid, ws]) => [String(cid || '').trim(), String(ws || '').trim()])
      .filter(([cid, ws]) => cid && ws);
    if (clean.length === 0) return { skipped: false, updated: 0 };
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { skipped: true, updated: 0, reason: 'exclusive_lock' };
    }
    if (!existsSync(getEvolutionDbPath(dataDir))) return { skipped: false, updated: 0 };
    const updated = runWriteTransaction(dataDir, (db) => {
      const stmt = db.prepare("UPDATE friction_signals SET workspace_hash = ? WHERE workspace_hash = '' AND conversation_id = ?");
      let changed = 0;
      for (const [cid, ws] of clean) {
        changed += Number(stmt.run(ws, cid)?.changes || 0);
      }
      return changed;
    });
    return { skipped: false, updated };
  } catch {
    return { skipped: false, updated: 0 };
  }
}

/**
 * 获取 Sculta 3D 通道注入命中与编辑采纳聚合统计（只读 Fail-Open）
 * 同时兼容通道名 'sculta_3d' 与 'sculta3d'
 */
export function getScultaInjectStats({ dataDir } = {}) {
  const empty = {
    totalInjects: 0,
    editedCount: 0,
    noEditCount: 0,
    pendingCount: 0,
    adoptionRatePct: null,
    lastInjectAt: 0
  };
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (!db) return empty;

    const row = db.prepare(`
      SELECT
        SUM(CASE WHEN signal_type = 'inject' THEN 1 ELSE 0 END) AS total_injects,
        SUM(CASE WHEN signal_type = 'inject_outcome' AND fingerprint = 'edited' THEN 1 ELSE 0 END) AS edited_count,
        SUM(CASE WHEN signal_type = 'inject_outcome' AND fingerprint = 'no_edit' THEN 1 ELSE 0 END) AS no_edit_count,
        SUM(CASE WHEN signal_type = 'inject' AND processed = 0 THEN 1 ELSE 0 END) AS pending_count,
        MAX(CASE WHEN signal_type = 'inject' THEN ts ELSE NULL END) AS last_inject_at
      FROM friction_signals
      WHERE target IN ('sculta_3d', 'sculta3d')
    `).get();

    const totalInjects = Number(row?.total_injects || 0);
    const editedCount = Number(row?.edited_count || 0);
    const noEditCount = Number(row?.no_edit_count || 0);
    const pendingCount = Number(row?.pending_count || 0);
    const outcomeTotal = editedCount + noEditCount;
    const adoptionRatePct = outcomeTotal > 0
      ? Math.round((editedCount / outcomeTotal) * 1000) / 10
      : null;
    const rawLastTs = Number(row?.last_inject_at || 0);
    const lastInjectAt = Number.isFinite(rawLastTs) && rawLastTs > 0 ? Math.trunc(rawLastTs) : 0;

    return {
      totalInjects,
      editedCount,
      noEditCount,
      pendingCount,
      adoptionRatePct,
      lastInjectAt
    };
  } catch {
    return empty;
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

// =============================================================================
// 7. 容量裁剪（C4）与记忆索引构建/读取（C5）
// =============================================================================

/**
 * 容量与生命周期裁剪：
 * - friction_signals：仅删 processed = 1 的超期/超限旧行，未处理行（processed = 0）永不删除
 * - project_memories：每工作区 active 超 200 时按最旧 last_hit_ms/created_ms 置 archived，绝不硬删
 */
export function pruneEvolutionStore({
  dataDir,
  now = Date.now(),
  maxSignalDays = SIGNAL_RETENTION_DAYS,
  maxSignalsPerWorkspace = MAX_SIGNALS_PER_WORKSPACE,
  maxActiveMemoriesPerWorkspace = MAX_MEMORY_INDEX_ENTRIES,
  skipIfLocked = true
} = {}) {
  try {
    if (shouldSkipForExclusiveLock(dataDir, { skipIfLocked, now })) {
      return { skipped: true, reason: 'exclusive_lock', deletedSignals: 0, archivedMemories: 0, archivedWorkspaces: [] };
    }
    if (!existsSync(getEvolutionDbPath(dataDir))) {
      return { skipped: false, deletedSignals: 0, archivedMemories: 0, archivedWorkspaces: [] };
    }

    const nowMs = normalizeNowMs(now);
    const safeDays = Number.isFinite(Number(maxSignalDays)) && Number(maxSignalDays) > 0
      ? Number(maxSignalDays)
      : SIGNAL_RETENTION_DAYS;
    const safeMaxSignals = Number.isFinite(Number(maxSignalsPerWorkspace)) && Number(maxSignalsPerWorkspace) > 0
      ? Math.trunc(Number(maxSignalsPerWorkspace))
      : MAX_SIGNALS_PER_WORKSPACE;
    const safeMaxMemories = Number.isFinite(Number(maxActiveMemoriesPerWorkspace)) && Number(maxActiveMemoriesPerWorkspace) > 0
      ? Math.trunc(Number(maxActiveMemoriesPerWorkspace))
      : MAX_MEMORY_INDEX_ENTRIES;
    const cutoffTs = nowMs - safeDays * DAY_MS;

    const outcome = runWriteTransaction(dataDir, (db) => {
      let deletedSignals = 0;

      // 1) 删除超过保留天数且已归纳（processed = 1）的旧摩擦信号
      const ageDelRes = db.prepare(
        'DELETE FROM friction_signals WHERE processed = 1 AND ts < ?'
      ).run(cutoffTs);
      deletedSignals += Number(ageDelRes?.changes || 0);

      // 2) 按工作区控制信号总行数，超出部分仅从 processed = 1 中按最旧时间删除
      const overflowWorkspaces = db.prepare(`
        SELECT workspace_hash, COUNT(*) AS c
        FROM friction_signals
        GROUP BY workspace_hash
        HAVING c > ?
      `).all(safeMaxSignals);

      const stmtCapDel = db.prepare(`
        DELETE FROM friction_signals
        WHERE id IN (
          SELECT id FROM friction_signals
          WHERE workspace_hash = ? AND processed = 1
          ORDER BY ts ASC, id ASC
          LIMIT ?
        )
      `);
      for (const row of overflowWorkspaces) {
        const excess = Number(row.c || 0) - safeMaxSignals;
        if (excess <= 0) continue;
        const capDelRes = stmtCapDel.run(String(row.workspace_hash ?? ''), excess);
        deletedSignals += Number(capDelRes?.changes || 0);
      }

      // 3) 每工作区 active 记忆超出软上限时，按最旧 last_hit_ms / created_ms 归档（不硬删）
      let archivedMemories = 0;
      const overflowMemWorkspaces = db.prepare(`
        SELECT workspace_hash, COUNT(*) AS c
        FROM project_memories
        WHERE status = 'active'
        GROUP BY workspace_hash
        HAVING c > ?
      `).all(safeMaxMemories);

      const stmtArchiveOldest = db.prepare(`
        UPDATE project_memories
        SET status = 'archived', updated_ms = ?
        WHERE id IN (
          SELECT id FROM project_memories
          WHERE workspace_hash = ? AND status = 'active'
          ORDER BY COALESCE(last_hit_ms, 0) ASC, created_ms ASC, id ASC
          LIMIT ?
        )
      `);
      const archivedWorkspaces = [];
      for (const row of overflowMemWorkspaces) {
        const excess = Number(row.c || 0) - safeMaxMemories;
        if (excess <= 0) continue;
        const wsKey = String(row.workspace_hash ?? '');
        const archRes = stmtArchiveOldest.run(nowMs, wsKey, excess);
        const changed = Number(archRes?.changes || 0);
        if (changed > 0) {
          archivedMemories += changed;
          archivedWorkspaces.push(wsKey);
        }
      }

      return { deletedSignals, archivedMemories, archivedWorkspaces };
    });

    if (outcome.deletedSignals > 0) {
      let vacuumDb = null;
      try {
        vacuumDb = openEvolutionDb({ dataDir });
        vacuumDb.exec('PRAGMA incremental_vacuum(64);');
      } catch {
        // 增量页回收失败不影响裁剪主结果
      } finally {
        try { vacuumDb?.close(); } catch { /* noop */ }
      }
    }

    return {
      skipped: false,
      deletedSignals: outcome.deletedSignals,
      archivedMemories: outcome.archivedMemories,
      archivedWorkspaces: outcome.archivedWorkspaces
    };
  } catch {
    return { skipped: false, deletedSignals: 0, archivedMemories: 0, archivedWorkspaces: [] };
  }
}

/**
 * 重建指定工作区的轻量记忆索引（${PLUGIN_DATA}/projects/<workspaceHash>/memory-index.json）
 * - 合并：本工作区 active（private/shared）+ global + 命中 stackTags 的 stack 记忆
 * - 预算：<= 200 条、guidance <= 120 字、整体序列化 UTF-8 <= 96KB（原子落盘无 BOM）
 */
export function rebuildMemoryIndex(workspaceHash, { dataDir, stackTags = [], now = Date.now() } = {}) {
  const wsHash = String(workspaceHash ?? '').trim();
  const nowMs = normalizeNowMs(now);
  const tagSet = new Set(
    (Array.isArray(stackTags) ? stackTags : [])
      .map((t) => String(t ?? '').trim().toLowerCase())
      .filter(Boolean)
  );

  let rows = [];
  let db = null;
  try {
    db = openEvolutionDb({ dataDir, readOnly: true });
    if (db) {
      rows = db.prepare(`
        SELECT id, scope, workspace_hash, stack_tag, title, guidance,
               path_globs_json, error_signatures_json, keywords_json,
               last_hit_ms, updated_ms
        FROM project_memories
        WHERE status = 'active'
          AND (
            (? <> '' AND workspace_hash = ? AND scope IN ('project_private', 'project_shared'))
            OR scope = 'global'
            OR scope = 'stack'
          )
        ORDER BY COALESCE(last_hit_ms, 0) DESC, updated_ms DESC, id DESC
      `).all(wsHash, wsHash);
    }
  } catch {
    rows = [];
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }

  const filtered = [];
  for (const row of rows) {
    const scope = String(row.scope || '');
    if (scope === 'stack') {
      const tag = String(row.stack_tag || '').trim().toLowerCase();
      if (!tag || !tagSet.has(tag)) continue;
    }
    filtered.push({
      id: Number(row.id),
      scope,
      stackTag: String(row.stack_tag || ''),
      title: String(row.title || ''),
      guidance: safeTruncateChars(String(row.guidance || ''), MAX_INDEX_GUIDANCE_CHARS),
      pathGlobs: safeParseJsonArray(row.path_globs_json),
      errorHashes: safeParseJsonArray(row.error_signatures_json),
      keywords: safeParseJsonArray(row.keywords_json),
      lastHitMs: row.last_hit_ms !== null && row.last_hit_ms !== undefined ? Number(row.last_hit_ms) : 0,
      _updatedMs: Number(row.updated_ms || 0)
    });
  }

  filtered.sort((a, b) => (b.lastHitMs - a.lastHitMs) || (b._updatedMs - a._updatedMs) || (b.id - a.id));

  const allEntries = filtered.slice(0, MAX_MEMORY_INDEX_ENTRIES).map(({ _updatedMs, ...entry }) => entry);

  const payload = {
    schemaVersion: EVOLUTION_SCHEMA_VERSION,
    generatedMs: nowMs,
    workspaceHash: wsHash,
    entries: allEntries
  };

  let jsonText = JSON.stringify(payload);
  if (Buffer.byteLength(jsonText, 'utf8') > MAX_MEMORY_INDEX_BYTES && allEntries.length > 0) {
    // 按 96KB 字节预算对高优先级前缀执行精确二分查找，避免低优先级大条目连带误裁高优先级小条目
    let lo = 0;
    let hi = allEntries.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      const candidateText = JSON.stringify({ ...payload, entries: allEntries.slice(0, mid) });
      if (Buffer.byteLength(candidateText, 'utf8') <= MAX_MEMORY_INDEX_BYTES) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    payload.entries = allEntries.slice(0, lo);
    jsonText = JSON.stringify(payload);
  }

  const indexPath = getMemoryIndexPath(wsHash, dataDir);
  try {
    atomicWriteFileSync(indexPath, jsonText);
    try {
      const st = statSync(indexPath, { bigint: true });
      if (st.isFile() && st.size > 0n) {
        const stamp = `${st.mtimeNs}:${st.size}:${st.ino}`;
        setMemoryIndexCacheEntry(indexPath, { stamp, value: cloneMemoryIndex(payload) });
      }
    } catch {
      // 缓存写入失败忽略
    }
  } catch {
    // 索引落盘 Fail-Open
  }

  return payload;
}

/**
 * 读取指定工作区的记忆索引文件（缺失、带 UTF-8 BOM 或 JSON 非法一律 Fail-Open 返回 null）
 */
export function readMemoryIndex(workspaceHash, { dataDir } = {}) {
  const indexPath = getMemoryIndexPath(workspaceHash, dataDir);
  let st;
  try {
    st = statSync(indexPath, { bigint: true });
  } catch {
    memoryIndexCache.delete(indexPath);
    return null;
  }

  if (!st.isFile() || st.size <= 0n || st.size > BigInt(MAX_MEMORY_INDEX_BYTES * 2)) {
    memoryIndexCache.delete(indexPath);
    return null;
  }

  const stamp = `${st.mtimeNs}:${st.size}:${st.ino}`;
  const cached = memoryIndexCache.get(indexPath);
  if (cached && cached.stamp === stamp) {
    return cloneMemoryIndex(cached.value);
  }

  let buf;
  try {
    buf = readFileSyncWithRetry(indexPath, { encoding: null });
  } catch {
    return null;
  }
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MAX_MEMORY_INDEX_BYTES * 2) {
    setMemoryIndexCacheEntry(indexPath, { stamp, value: null });
    return null;
  }

  // 严格拒绝带 UTF-8 BOM 的索引文件
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    setMemoryIndexCacheEntry(indexPath, { stamp, value: null });
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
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

  const normalized = {
    schemaVersion: EVOLUTION_SCHEMA_VERSION,
    generatedMs: Number(parsed.generatedMs || 0),
    workspaceHash: String(parsed.workspaceHash || ''),
    entries: parsed.entries
      .filter((e) => e && typeof e === 'object' && !Array.isArray(e))
      .slice(0, MAX_MEMORY_INDEX_ENTRIES)
      .map((e) => ({
        id: Number(e.id || 0),
        scope: String(e.scope || ''),
        stackTag: String(e.stackTag || ''),
        title: String(e.title || ''),
        guidance: String(e.guidance || ''),
        pathGlobs: Array.isArray(e.pathGlobs) ? e.pathGlobs.map((g) => String(g)) : [],
        errorHashes: Array.isArray(e.errorHashes) ? e.errorHashes.map((h) => String(h)) : [],
        keywords: Array.isArray(e.keywords) ? e.keywords.map((k) => String(k)) : [],
        lastHitMs: Number(e.lastHitMs || 0)
      }))
  };

  setMemoryIndexCacheEntry(indexPath, { stamp, value: normalized });
  return cloneMemoryIndex(normalized);
}
