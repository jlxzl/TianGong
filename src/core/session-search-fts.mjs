/**
 * 天工（TianGong）跨端跨会话全文检索（search-fts.db）存储、增量索引、裁剪与查询引擎
 *
 * - 基于 Node 内置 node:sqlite（DatabaseSync），零第三方运行时依赖
 * - 物理隔离存储：${PLUGIN_DATA}/db/search-fts.db，与 quota.db / evolution.db 互不争锁
 * - 单写者原则：仅 Sidecar 后台索引器/RPC 写入，Hook 闭包严禁引用本模块
 * - 全链路 Fail-Open、UTF-8 无 BOM、连接均在 finally 中关闭
 */

import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { getAntigravityRoot, readConversationSummaries } from './antigravity-db.mjs';
import { appendEvent, readEvents } from './events.mjs';
import { resolvePluginDataDir } from './friction-log.mjs';
import {
  SESSION_SEARCH_DEFAULT_LIMIT,
  SESSION_SEARCH_MAX_LIMIT,
  SESSION_SEARCH_QUERY_MAX_CHARS,
  SESSION_SEARCH_QUERY_MIN_CHARS,
  SESSION_SEARCH_SOURCES,
  clampInt,
  formatLocalDateKey,
  isSafeConversationId,
  parseWorkspaceUri
} from './insights-contract.mjs';
import { redactIndexSecrets } from './privacy-redact.mjs';
import { normalizeWorkspaceRoot, workspaceHash } from './workspace-key.mjs';

export const SEARCH_FTS_SCHEMA_VERSION = 1;

export const MAX_MESSAGE_BYTES = 8 * 1024;
export const MAX_TURN_BYTES = 32 * 1024;
export const MAX_CMD_OR_ERR_BYTES = 4 * 1024;
export const MAX_FILE_PATHS_BYTES = 2 * 1024;

export const DEFAULT_MAX_FILES_PER_BATCH = 20;
export const DEFAULT_MAX_READ_BYTES_PER_BATCH = 64 * 1024 * 1024;
export const DEFAULT_CPU_BUDGET_MS = 750;

export const DEFAULT_RETENTION_DAYS = 180;
export const DEFAULT_PRUNE_MAX_BYTES = 300 * 1024 * 1024;
export const DEFAULT_PRUNE_TARGET_BYTES = 250 * 1024 * 1024;

const DAY_MS = 24 * 3600 * 1000;
const READ_CHUNK_BYTES = 256 * 1024;
const MAX_JSONL_LINE_BYTES = 16 * 1024 * 1024;
const LIKE_CANDIDATE_WINDOW = 200;
const SNIPPET_FALLBACK_MAX_CHARS = 140;
const SNIPPET_CONTEXT_BEFORE_CHARS = 40;

const JSONL_HEAD_PROBE_BYTES = 16 * 1024;
const JSONL_HEAD_MAX_BYTES = 64 * 1024;
const JSONL_MAX_HEAD_LINES = 32;
const MAX_DECODE_VISITS = 256;
const MAX_DECODE_DEPTH = 24;
const MAX_DECODE_DIR_ENTRIES = 1000;
const MAX_FALLBACK_SPLIT_PROBES = 64;

const AG_WANT_TYPE_RE = /"type"\s*:\s*"(?:USER_INPUT|PLANNER_RESPONSE|GENERIC|ERROR_MESSAGE)"/;
const CLAUDE_WANT_TYPE_RE = /"type"\s*:\s*"(?:user|assistant|custom-title|summary)"/;

const ERROR_SIGNAL_RE = /(error|exception|失败|failed|errno|exit code [1-9]|non-zero)/i;
const EXIT_ZERO_RE = /(?:Command exited with code 0\b|\bexit(?:ed with)? code[:\s]+0\b)/i;
const FILE_READ_DUMP_RE = /^Showing lines \d+-\d+ of \d+/m;

const DATA_URI_BASE64_RE = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[^;\s,]+)*;base64,[A-Za-z0-9+/=_-]+/gi;
const LONG_BASE64_RE = /(?<![A-Za-z0-9+/=])[A-Za-z0-9+/]{256,}={0,2}(?![A-Za-z0-9+/=])/g;

const SOURCE_SET = new Set(SESSION_SEARCH_SOURCES);
const MAX_AUDIT_ERROR_CACHE_ENTRIES = 2000;
const errorAuditDayByFile = new Map();

function normalizeNowMs(now) {
  const n = Number(now);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : Date.now();
}

function toWellFormedString(raw) {
  const s = typeof raw === 'string' ? raw : String(raw ?? '');
  return typeof s.toWellFormed === 'function' ? s.toWellFormed() : s;
}

function getFileSizeSafe(filePath) {
  try {
    return Math.max(0, Math.floor(statSync(filePath).size || 0));
  } catch {
    return 0;
  }
}

function removeWalShmFiles(dbPath) {
  for (const suffix of ['-wal', '-shm']) {
    const target = `${dbPath}${suffix}`;
    try {
      if (existsSync(target)) {
        rmSync(target, { force: true });
      }
    } catch {
      // 忽略伴生文件清理瞬态异常
    }
  }
}

function isSqliteCorruptionError(err) {
  if (!err) return false;
  const errcode = Number(err.errcode);
  if (Number.isInteger(errcode)) {
    const baseCode = errcode & 0xff;
    // SQLITE_CORRUPT (11) / SQLITE_NOTADB (26)
    if (baseCode === 11 || baseCode === 26) return true;
  }
  const msg = `${err.code || ''} ${err.errstr || ''} ${err.message || ''}`;
  return /SQLITE_CORRUPT|SQLITE_NOTADB|malformed|not a database|corrupt/i.test(msg);
}

function backupCorruptDbFiles(dbPath, nowMs) {
  const ts = normalizeNowMs(nowMs);
  let backupPath = `${dbPath}.corrupt-${ts}`;
  if (existsSync(backupPath)) {
    backupPath = `${dbPath}.corrupt-${ts}-${process.pid}-${Math.random().toString(36).slice(2, 6)}`;
  }
  if (existsSync(dbPath)) {
    renameSync(dbPath, backupPath);
  }
  removeWalShmFiles(dbPath);
  return backupPath;
}

/**
 * 获取全文检索数据库路径：${PLUGIN_DATA}/db/search-fts.db
 */
export function getSearchFtsDbPath({ dataDir, appDataDir } = {}) {
  return join(resolvePluginDataDir({ dataDir, appDataDir }), 'db', 'search-fts.db');
}

/**
 * 探测当前运行环境 node:sqlite 是否支持 FTS5 trigram 中英文子串检索
 */
export function probeFts5Support({ simulateNoFts = false } = {}) {
  if (simulateNoFts) {
    return {
      available: false,
      error: '当前环境不支持 FTS5 trigram 子串索引：模拟无 FTS5 环境（no such module: fts5）'
    };
  }

  let db = null;
  try {
    db = new DatabaseSync(':memory:');
    db.exec("CREATE VIRTUAL TABLE t USING fts5(x, tokenize='trigram');");
    const ins = db.prepare('INSERT INTO t(x) VALUES (?)');
    ins.run('天工跨会话全文检索性能探测样本');
    ins.run('TianGong cross session trigram probe');

    const zhRows = db.prepare('SELECT x FROM t WHERE t MATCH ?').all('"天工跨"');
    const enRows = db.prepare('SELECT x FROM t WHERE t MATCH ?').all('"tri"');
    if (zhRows.length < 1 || enRows.length < 1) {
      return {
        available: false,
        error: '当前环境不支持 FTS5 trigram 子串索引：中英文 3 字符探测未命中'
      };
    }
    return { available: true };
  } catch (err) {
    return {
      available: false,
      error: `当前环境不支持 FTS5 trigram 子串索引：${err?.message || String(err)}`
    };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

function applySearchDbPragmas(db, isNew) {
  // 严格沿用 quota-store.mjs Pragma 顺序：先 busy_timeout，再建库 auto_vacuum 与 WAL 参数
  db.exec('PRAGMA busy_timeout = 3000;');
  if (isNew) {
    db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
  }
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA temp_store = MEMORY;');
  db.exec('PRAGMA cache_size = -4000;');
  db.exec('PRAGMA wal_autocheckpoint = 200;');
}

function checkDocsFtsExists(db) {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'docs_fts'")
    .get();
  return Boolean(row && row.name === 'docs_fts');
}

function readMetaMap(db) {
  const map = new Map();
  try {
    const rows = db.prepare('SELECT key, value FROM schema_meta').all();
    for (const r of rows) {
      if (r && typeof r.key === 'string') {
        map.set(r.key, String(r.value ?? ''));
      }
    }
  } catch {
    // 忽略读取元信息失败
  }
  return map;
}

function initSearchFtsSchema(db, { ftsAvailable }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS search_files (
      source TEXT NOT NULL,
      path TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      mtime_ms INTEGER NOT NULL DEFAULT 0,
      offset_bytes INTEGER NOT NULL DEFAULT 0,
      updated_ms INTEGER NOT NULL,
      PRIMARY KEY (source, path)
    );

    CREATE TABLE IF NOT EXISTS search_docs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      turn_index INTEGER NOT NULL,
      part INTEGER NOT NULL DEFAULT 0,
      ts INTEGER NOT NULL DEFAULT 0,
      workspace_hash TEXT NOT NULL DEFAULT '',
      workspace_path TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      cmd_or_err TEXT NOT NULL DEFAULT '',
      file_paths TEXT NOT NULL DEFAULT '',
      indexed_ms INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_doc ON search_docs(source, conversation_id, turn_index, part);
    CREATE INDEX IF NOT EXISTS idx_doc_ws ON search_docs(workspace_hash, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_doc_time ON search_docs(ts DESC);
  `);

  const hadFtsBefore = checkDocsFtsExists(db);
  if (ftsAvailable) {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
        title, body, cmd_or_err,
        content='search_docs', content_rowid='id',
        tokenize='trigram'
      );

      CREATE TRIGGER IF NOT EXISTS docs_ai AFTER INSERT ON search_docs BEGIN
        INSERT INTO docs_fts(rowid, title, body, cmd_or_err)
        VALUES (new.id, new.title, new.body, new.cmd_or_err);
      END;
      CREATE TRIGGER IF NOT EXISTS docs_ad AFTER DELETE ON search_docs BEGIN
        INSERT INTO docs_fts(docs_fts, rowid, title, body, cmd_or_err)
        VALUES ('delete', old.id, old.title, old.body, old.cmd_or_err);
      END;
      CREATE TRIGGER IF NOT EXISTS docs_au AFTER UPDATE ON search_docs BEGIN
        INSERT INTO docs_fts(docs_fts, rowid, title, body, cmd_or_err)
        VALUES ('delete', old.id, old.title, old.body, old.cmd_or_err);
        INSERT INTO docs_fts(rowid, title, body, cmd_or_err)
        VALUES (new.id, new.title, new.body, new.cmd_or_err);
      END;
    `);
    if (!hadFtsBefore) {
      const hasRows = db.prepare('SELECT 1 AS hit FROM search_docs LIMIT 1').get();
      if (hasRows) {
        db.exec("INSERT INTO docs_fts(docs_fts) VALUES('rebuild');");
      }
    }
  }

  const upsertMeta = db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)');
  const insertMetaIgnore = db.prepare('INSERT OR IGNORE INTO schema_meta (key, value) VALUES (?, ?)');
  upsertMeta.run('schema_version', String(SEARCH_FTS_SCHEMA_VERSION));
  upsertMeta.run('fts_available', ftsAvailable ? '1' : '0');
  insertMetaIgnore.run('last_index_ms', '0');
  insertMetaIgnore.run('last_prune_ms', '0');
}

function openWritableSearchDbInternal(dbPath, { ftsAvailable }) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const isNew = !existsSync(dbPath) || getFileSizeSafe(dbPath) === 0;
  const db = new DatabaseSync(dbPath);
  try {
    applySearchDbPragmas(db, isNew);
    initSearchFtsSchema(db, { ftsAvailable });
    // 校验 schema_meta B-Tree 页可读，尽早暴露页头损坏
    db.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get();
    return db;
  } catch (err) {
    try { db.close(); } catch { /* noop */ }
    throw err;
  }
}

function openWritableSearchDbWithRecovery(dbPath, { ftsAvailable, nowMs }) {
  let rebuiltFromCorruption = false;
  let db = null;
  try {
    db = openWritableSearchDbInternal(dbPath, { ftsAvailable });
    return { db, rebuiltFromCorruption };
  } catch (err) {
    if (!isSqliteCorruptionError(err)) {
      throw err;
    }
    try { db?.close(); } catch { /* noop */ }
    backupCorruptDbFiles(dbPath, nowMs);
    rebuiltFromCorruption = true;
    db = openWritableSearchDbInternal(dbPath, { ftsAvailable });
    return { db, rebuiltFromCorruption };
  }
}

function openReadOnlySearchDb(dbPath) {
  if (!dbPath || !existsSync(dbPath)) return null;
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 3000; PRAGMA query_only = ON; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -2000;');
    return db;
  } catch {
    try { db?.close(); } catch { /* noop */ }
    // Windows WAL 未 checkpoint 场景兜底：常规打开后立即开启 query_only=ON
    try {
      db = new DatabaseSync(dbPath);
      db.exec('PRAGMA busy_timeout = 3000; PRAGMA query_only = ON; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -2000;');
      return db;
    } catch {
      try { db?.close(); } catch { /* noop */ }
      return null;
    }
  }
}

/**
 * 确保 search-fts.db 初始化就绪；支持损坏库自动重命名备份并重建空库
 */
export function ensureSearchFtsDb({ dataDir, appDataDir, simulateNoFts = false, now } = {}) {
  const nowMs = normalizeNowMs(now);
  const dbPath = getSearchFtsDbPath({ dataDir, appDataDir });
  const probe = probeFts5Support({ simulateNoFts });
  const ftsAvailable = Boolean(probe.available);

  let db = null;
  try {
    const opened = openWritableSearchDbWithRecovery(dbPath, { ftsAvailable, nowMs });
    db = opened.db;
    const meta = readMetaMap(db);
    return {
      ok: true,
      dbPath,
      ftsAvailable,
      ...(probe.error ? { error: probe.error } : {}),
      rebuiltFromCorruption: opened.rebuiltFromCorruption,
      schemaVersion: Number(meta.get('schema_version') || SEARCH_FTS_SCHEMA_VERSION),
      lastIndexMs: Number(meta.get('last_index_ms') || 0),
      lastPruneMs: Number(meta.get('last_prune_ms') || 0)
    };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * 按 UTF-8 字节上限从头部安全截断（不劈开代理对，超长附 '…'）
 */
function truncateUtf8Head(rawText, maxBytes) {
  const text = toWellFormedString(rawText);
  if (!text) return { text: '', truncated: false };
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false };
  }
  const ellipsisBytes = 3;
  if (maxBytes < ellipsisBytes) {
    return { text: '', truncated: true };
  }
  const budget = maxBytes - ellipsisBytes;
  let lo = 0;
  let hi = Math.min(text.length, budget);
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (lo > 0 && lo < text.length && isHighSurrogate(text.charCodeAt(lo - 1)) && isLowSurrogate(text.charCodeAt(lo))) {
    lo -= 1;
  }
  return { text: `${text.slice(0, lo)}…`, truncated: true };
}

/**
 * 按 UTF-8 字节上限从尾部安全截断（不劈开代理对，超长前置 '…'）
 */
function truncateUtf8Tail(rawText, maxBytes) {
  const text = toWellFormedString(rawText);
  if (!text) return { text: '', truncated: false };
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false };
  }
  const ellipsisBytes = 3;
  if (maxBytes < ellipsisBytes) {
    return { text: '', truncated: true };
  }
  const budget = maxBytes - ellipsisBytes;
  let lo = Math.max(0, text.length - budget);
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (Buffer.byteLength(text.slice(mid), 'utf8') <= budget) {
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  if (lo > 0 && lo < text.length && isHighSurrogate(text.charCodeAt(lo - 1)) && isLowSurrogate(text.charCodeAt(lo))) {
    lo += 1;
  }
  return { text: `…${text.slice(lo)}`, truncated: true };
}

/**
 * 过滤敏感凭据（复用 privacy-redact.mjs）及长二进制/base64 块，保留个人路径
 */
function sanitizeIndexText(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  // 先替换凭据与私钥块，避免长 PEM Base64 被长串正则先行截断
  let text = redactIndexSecrets(toWellFormedString(raw), '[secret]');
  text = text.replace(DATA_URI_BASE64_RE, '[binary]');
  text = text.replace(LONG_BASE64_RE, '[binary]');
  return text.trim();
}

function toComparisonKey(rawPath) {
  let formatted = String(rawPath || '').replace(/\\/g, '/');
  if (/^[A-Za-z]:/.test(formatted)) {
    formatted = formatted[0].toLowerCase() + formatted.slice(1);
  }
  if (!/^[a-z]:\/$/i.test(formatted) && formatted !== '/') {
    formatted = formatted.replace(/\/+$/, '');
  }
  if (/^[a-z]:\//i.test(formatted) || process.platform === 'win32') {
    return formatted.toLowerCase();
  }
  return formatted;
}

function normalizeWorkspaceInfo(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { path: '', hash: '' };
  }
  let candidate = rawPath.trim();
  if (/^(?:file|vscode-remote):\/\//i.test(candidate)) {
    candidate = parseWorkspaceUri(candidate).path || '';
  }
  if (!candidate) return { path: '', hash: '' };

  try {
    try {
      const st = statSync(resolve(candidate));
      if (!st.isDirectory()) return { path: '', hash: '' };
    } catch (statErr) {
      if (statErr?.code !== 'ENOENT') return { path: '', hash: '' };
    }
    const normPath = normalizeWorkspaceRoot(candidate, { collapseWorktree: true, requireExists: false });
    const hash = workspaceHash(normPath, { collapseWorktree: false, requireExists: false });
    return { path: normPath, hash };
  } catch {
    return { path: '', hash: '' };
  }
}

/**
 * 复用 legacy-memory-bridge 口径：从 Claude *.jsonl 文件头部提取首个有效 cwd
 */
function readCwdListFromJsonlFile(filePath) {
  const cwds = [];
  let fd = -1;
  try {
    fd = openSync(filePath, 'r');
    let chunkSize = JSONL_HEAD_PROBE_BYTES;
    let buf = Buffer.allocUnsafe(chunkSize);
    let bytesRead = readSync(fd, buf, 0, chunkSize, 0);
    if (bytesRead <= 0) return cwds;

    const extractFromSlice = (sliceText, hitBoundary) => {
      const cleaned = sliceText.charCodeAt(0) === 0xfeff ? sliceText.slice(1) : sliceText;
      const lines = cleaned.split(/\r?\n/);
      const maxIdx = hitBoundary && !cleaned.endsWith('\n')
        ? Math.max(0, lines.length - 1)
        : lines.length;
      const limit = Math.min(maxIdx, JSONL_MAX_HEAD_LINES);
      for (let i = 0; i < limit; i += 1) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const obj = JSON.parse(line);
          if (obj && typeof obj === 'object' && typeof obj.cwd === 'string' && obj.cwd.trim()) {
            cwds.push(obj.cwd.trim());
            return true;
          }
        } catch {
          // 单行损坏或非 JSON 跳过
        }
      }
      return false;
    };

    if (extractFromSlice(buf.toString('utf8', 0, bytesRead), bytesRead === chunkSize)) {
      return cwds;
    }

    if (bytesRead === chunkSize) {
      chunkSize = JSONL_HEAD_MAX_BYTES;
      buf = Buffer.allocUnsafe(chunkSize);
      bytesRead = readSync(fd, buf, 0, chunkSize, 0);
      if (bytesRead > 0) {
        extractFromSlice(buf.toString('utf8', 0, bytesRead), bytesRead === chunkSize);
      }
    }
    return cwds;
  } catch {
    return cwds;
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

function buildSegmentEncodeVariants(segmentName) {
  const variants = [];
  const seen = new Set();
  const pushVariant = (val) => {
    if (!val || seen.has(val)) return;
    seen.add(val);
    variants.push(val);
  };
  const standard = segmentName.replace(/[^A-Za-z0-9]/g, '-');
  const keepUnicode = segmentName.replace(/[^A-Za-z0-9\u0080-\uFFFF]/g, '-');
  pushVariant(standard);
  pushVariant(keepUnicode);
  pushVariant(standard.replace(/-+/g, '-'));
  pushVariant(keepUnicode.replace(/-+/g, '-'));
  return variants;
}

/**
 * 复用 legacy-memory-bridge 口径：受控反推解码 Claude 编码目录名并校验真实目录存在
 */
function decodeExistingDirsFromEncodedName(encodedDirName, caseInsensitive = process.platform === 'win32') {
  const name = String(encodedDirName || '');
  if (!name) return [];

  let startDir = '';
  let initialRemaining = '';
  const winMatch = /^([A-Za-z])--(.*)$/.exec(name);
  if (winMatch) {
    startDir = `${winMatch[1].toLowerCase()}:/`;
    initialRemaining = winMatch[2];
  } else if (name.startsWith('-')) {
    startDir = '/';
    initialRemaining = name.slice(1);
  } else {
    return [];
  }

  try {
    if (!statSync(startDir).isDirectory()) return [];
  } catch {
    return [];
  }

  const results = [];
  const seenPaths = new Set();
  const budget = { visits: 0, fallbackProbes: 0 };

  const recordCandidate = (candPath) => {
    try {
      if (!statSync(candPath).isDirectory()) return;
      const key = toComparisonKey(candPath);
      if (seenPaths.has(key)) return;
      seenPaths.add(key);
      results.push(candPath);
    } catch {
      // 不存在目录跳过
    }
  };

  const fallbackProbeSegments = (currentDir, remaining, depth) => {
    if (depth >= MAX_DECODE_DEPTH || budget.fallbackProbes >= MAX_FALLBACK_SPLIT_PROBES) return;
    const positions = [];
    for (let i = 0; i < remaining.length; i += 1) {
      if (remaining[i] === '-') positions.push(i);
    }
    budget.fallbackProbes += 1;
    recordCandidate(join(currentDir, remaining));

    for (const pos of positions) {
      if (budget.fallbackProbes >= MAX_FALLBACK_SPLIT_PROBES) break;
      const seg = remaining.slice(0, pos);
      const rest = remaining.slice(pos + 1);
      if (!seg || !rest) continue;
      const nextDir = join(currentDir, seg);
      budget.fallbackProbes += 1;
      try {
        if (statSync(nextDir).isDirectory()) {
          dfs(nextDir, rest, depth + 1);
        }
      } catch {
        // 不存在则剪枝
      }
    }
  };

  const dfs = (currentDir, remaining, depth) => {
    if (remaining === '') {
      recordCandidate(currentDir);
      return;
    }
    if (depth >= MAX_DECODE_DEPTH || budget.visits >= MAX_DECODE_VISITS) {
      return;
    }
    budget.visits += 1;

    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      fallbackProbeSegments(currentDir, remaining, depth);
      return;
    }
    if (entries.length > MAX_DECODE_DIR_ENTRIES) {
      fallbackProbeSegments(currentDir, remaining, depth);
      return;
    }

    const remCmp = caseInsensitive ? remaining.toLowerCase() : remaining;
    for (const entry of entries) {
      if (budget.visits >= MAX_DECODE_VISITS) break;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const variants = buildSegmentEncodeVariants(entry.name);
      for (const enc of variants) {
        const encCmp = caseInsensitive ? enc.toLowerCase() : enc;
        if (remCmp === encCmp) {
          recordCandidate(join(currentDir, entry.name));
          break;
        }
        if (remCmp.startsWith(`${encCmp}-`)) {
          dfs(join(currentDir, entry.name), remaining.slice(enc.length + 1), depth + 1);
          break;
        }
      }
    }
  };

  dfs(startDir, initialRemaining, 0);
  return results;
}

function resolveClaudeWorkspaceFromFile(filePath, encodedProjectName) {
  const cwds = readCwdListFromJsonlFile(filePath);
  for (const rawCwd of cwds) {
    const info = normalizeWorkspaceInfo(rawCwd);
    if (info.path) return info;
  }
  if (encodedProjectName) {
    const isWinEncoded = /^[A-Za-z]--/.test(encodedProjectName) || process.platform === 'win32';
    const candidates = decodeExistingDirsFromEncodedName(encodedProjectName, isWinEncoded);
    for (const cand of candidates) {
      try {
        const norm = normalizeWorkspaceRoot(cand, { collapseWorktree: true, requireExists: true });
        if (norm) {
          return {
            path: norm,
            hash: workspaceHash(norm, { collapseWorktree: false, requireExists: false })
          };
        }
      } catch {
        // 忽略无效候选目录
      }
    }
  }
  return { path: '', hash: '' };
}

function unwrapJsonMaybe(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return val;
  try {
    return JSON.parse(trimmed);
  } catch {
    return val;
  }
}

function unwrapString(val) {
  const v = unwrapJsonMaybe(val);
  return typeof v === 'string' ? v.trim() : '';
}

function parseEntryTsMs(entry, fallbackMs = 0) {
  if (typeof entry?.ts === 'number' && Number.isFinite(entry.ts) && entry.ts > 0) {
    return Math.trunc(entry.ts);
  }
  const rawDate = entry?.created_at ?? entry?.timestamp;
  if (typeof rawDate === 'string' && rawDate.trim()) {
    const parsed = Date.parse(rawDate.trim());
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed);
  }
  return fallbackMs;
}

function extractCommandsFromArgObj(rawArgs) {
  const args = unwrapJsonMaybe(rawArgs);
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
  const out = [];
  for (const key of ['CommandLine', 'commandLine', 'command', 'Command', 'cmd', 'script', 'verify']) {
    const s = unwrapString(args[key]);
    if (s) out.push(s);
  }
  const cmdsVal = unwrapJsonMaybe(args.commands);
  if (Array.isArray(cmdsVal)) {
    for (const item of cmdsVal) {
      if (typeof item === 'string' && item.trim()) {
        out.push(item.trim());
      } else if (item && typeof item === 'object') {
        const s = unwrapString(item.CommandLine ?? item.commandLine ?? item.command ?? item.cmd);
        if (s) out.push(s);
      }
    }
  }
  const nestedArgs = unwrapJsonMaybe(args.Arguments ?? args.arguments);
  if (nestedArgs && typeof nestedArgs === 'object' && !Array.isArray(nestedArgs)) {
    out.push(...extractCommandsFromArgObj(nestedArgs));
  }
  return out;
}

function extractPathsFromArgObj(rawArgs) {
  const args = unwrapJsonMaybe(rawArgs);
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [];
  const out = [];
  for (const key of ['TargetFile', 'Path', 'path', 'AbsolutePath', 'absolute_path', 'filePath', 'file_path', 'cwd', 'Cwd']) {
    const s = unwrapString(args[key]);
    if (s) out.push(s.replace(/\\/g, '/'));
  }
  const pathsVal = unwrapJsonMaybe(args.paths);
  if (Array.isArray(pathsVal)) {
    for (const item of pathsVal) {
      if (typeof item === 'string' && item.trim()) {
        out.push(item.trim().replace(/\\/g, '/'));
      } else if (item && typeof item === 'object') {
        const s = unwrapString(item.path ?? item.Path ?? item.filePath ?? item.file_path);
        if (s) out.push(s.replace(/\\/g, '/'));
      }
    }
  }
  const editsVal = unwrapJsonMaybe(args.edits);
  if (Array.isArray(editsVal)) {
    for (const item of editsVal) {
      if (item && typeof item === 'object') {
        const s = unwrapString(item.path ?? item.Path ?? item.filePath ?? item.file_path);
        if (s) out.push(s.replace(/\\/g, '/'));
      }
    }
  } else if (typeof args.edits === 'string') {
    const re = /"path"\s*:\s*"((?:\\.|[^"\\])+)"/g;
    let m;
    while ((m = re.exec(args.edits)) !== null) {
      try {
        const p = JSON.parse(`"${m[1]}"`);
        if (p) out.push(String(p).replace(/\\/g, '/'));
      } catch {
        // 忽略截断转义片段
      }
    }
  }
  const nestedArgs = unwrapJsonMaybe(args.Arguments ?? args.arguments);
  if (nestedArgs && typeof nestedArgs === 'object' && !Array.isArray(nestedArgs)) {
    out.push(...extractPathsFromArgObj(nestedArgs));
  }
  return out;
}

/**
 * 会话轮次文档累计器：支持增量接续已有 turnIndex/part，并严格执行四项 UTF-8 字节截断与脱敏
 */
function createTurnDocAccumulator({
  source,
  conversationId,
  workspacePath = '',
  workspaceHash: initialWsHash = '',
  title = '',
  indexedMs = Date.now(),
  initialTurnIndex = 0,
  initialPart = 0,
  initialTurnBodyUsedBytes = 0
}) {
  let turnIndex = Math.max(0, Math.trunc(Number(initialTurnIndex) || 0));
  let part = Math.max(0, Math.trunc(Number(initialPart) || 0));
  let turnBodyUsedBytes = Math.max(0, Math.trunc(Number(initialTurnBodyUsedBytes) || 0));
  let pendingPaths = [];
  const seenPathsInTurn = new Set();

  let wsPath = workspacePath || '';
  let wsHash = initialWsHash || '';
  let sessionTitle = sanitizeIndexText(title).slice(0, 200);
  let wsUpdated = false;
  let titleUpdated = false;

  const docs = [];

  const updateWorkspace = (rawCwd) => {
    if (wsPath) return;
    const info = normalizeWorkspaceInfo(rawCwd);
    if (info.path) {
      wsPath = info.path;
      wsHash = info.hash;
      wsUpdated = true;
    }
  };

  const setTitle = (rawTitle, { overwrite = true } = {}) => {
    const clean = sanitizeIndexText(rawTitle).slice(0, 200);
    if (!clean) return;
    if (!sessionTitle || (overwrite && clean !== sessionTitle)) {
      sessionTitle = clean;
      titleUpdated = true;
    }
  };

  const addFilePaths = (paths) => {
    if (!Array.isArray(paths) || paths.length === 0) return;
    for (const rawPath of paths) {
      const clean = sanitizeIndexText(String(rawPath || '').replace(/\\/g, '/'));
      if (!clean || seenPathsInTurn.has(clean)) continue;
      seenPathsInTurn.add(clean);
      pendingPaths.push(clean);
    }
  };

  const consumeFormattedPaths = (extraPaths = []) => {
    addFilePaths(extraPaths);
    if (pendingPaths.length === 0) return '';
    const joined = pendingPaths.join('\n');
    pendingPaths = [];
    return truncateUtf8Head(joined, MAX_FILE_PATHS_BYTES).text;
  };

  const flushPendingPathsIfNeeded = (fallbackTs) => {
    if (pendingPaths.length === 0) return;
    const filePathsStr = consumeFormattedPaths();
    if (!filePathsStr) return;
    docs.push({
      source,
      conversation_id: conversationId,
      turn_index: turnIndex,
      part: part++,
      ts: fallbackTs || 0,
      workspace_hash: wsHash,
      workspace_path: wsPath,
      role: 'assistant',
      title: sessionTitle,
      body: '',
      cmd_or_err: '',
      file_paths: filePathsStr,
      indexed_ms: indexedMs
    });
  };

  const startTurn = (prevTs = 0) => {
    flushPendingPathsIfNeeded(prevTs);
    turnIndex += 1;
    part = 0;
    turnBodyUsedBytes = 0;
    pendingPaths = [];
    seenPathsInTurn.clear();
  };

  const addMessage = (role, rawText, ts = 0, extraPaths = []) => {
    const clean = sanitizeIndexText(rawText);
    if (!clean && extraPaths.length === 0 && pendingPaths.length === 0) return;
    if (!clean) {
      addFilePaths(extraPaths);
      return;
    }

    let finalBody = truncateUtf8Head(clean, MAX_MESSAGE_BYTES).text;
    const remaining = MAX_TURN_BYTES - turnBodyUsedBytes;
    if (remaining <= 3) {
      addFilePaths(extraPaths);
      return;
    }

    const msgBytes = Buffer.byteLength(finalBody, 'utf8');
    if (msgBytes > remaining) {
      finalBody = truncateUtf8Head(finalBody, remaining).text;
    }
    if (!finalBody) {
      addFilePaths(extraPaths);
      return;
    }

    turnBodyUsedBytes += Buffer.byteLength(finalBody, 'utf8');
    const filePathsStr = consumeFormattedPaths(extraPaths);
    docs.push({
      source,
      conversation_id: conversationId,
      turn_index: turnIndex,
      part: part++,
      ts: ts || 0,
      workspace_hash: wsHash,
      workspace_path: wsPath,
      role,
      title: sessionTitle,
      body: finalBody,
      cmd_or_err: '',
      file_paths: filePathsStr,
      indexed_ms: indexedMs
    });
  };

  const addCmdOrErr = (role, rawText, ts = 0, extraPaths = [], { isTail = false } = {}) => {
    const clean = sanitizeIndexText(rawText);
    if (!clean) {
      addFilePaths(extraPaths);
      return;
    }
    const truncated = isTail
      ? truncateUtf8Tail(clean, MAX_CMD_OR_ERR_BYTES).text
      : truncateUtf8Head(clean, MAX_CMD_OR_ERR_BYTES).text;
    const filePathsStr = consumeFormattedPaths(extraPaths);
    docs.push({
      source,
      conversation_id: conversationId,
      turn_index: turnIndex,
      part: part++,
      ts: ts || 0,
      workspace_hash: wsHash,
      workspace_path: wsPath,
      role,
      title: sessionTitle,
      body: '',
      cmd_or_err: truncated,
      file_paths: filePathsStr,
      indexed_ms: indexedMs
    });
  };

  const finalize = (lastTs = 0) => {
    flushPendingPathsIfNeeded(lastTs);
    for (const d of docs) {
      if (wsPath && !d.workspace_path) {
        d.workspace_path = wsPath;
        d.workspace_hash = wsHash;
      }
      if (sessionTitle && !d.title) {
        d.title = sessionTitle;
      }
    }
    return {
      docs,
      wsPath,
      wsHash,
      sessionTitle,
      wsUpdated,
      titleUpdated
    };
  };

  return {
    updateWorkspace,
    setTitle,
    addFilePaths,
    startTurn,
    addMessage,
    addCmdOrErr,
    finalize
  };
}

function extractAntigravityDocs(entries, accOpts) {
  const acc = createTurnDocAccumulator(accOpts);
  let lastTs = accOpts.fallbackTs || 0;

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const typeUpper = String(entry.type || '').trim().toUpperCase();
    const ts = parseEntryTsMs(entry, lastTs || accOpts.fallbackTs || 0);
    if (ts > 0) lastTs = ts;

    if (typeof entry.cwd === 'string' && entry.cwd.trim()) {
      acc.updateWorkspace(entry.cwd);
    } else if (typeof entry.workspaceRoot === 'string' && entry.workspaceRoot.trim()) {
      acc.updateWorkspace(entry.workspaceRoot);
    } else if (typeof entry.workspace_uri === 'string' && entry.workspace_uri.trim()) {
      acc.updateWorkspace(entry.workspace_uri);
    }
    if (typeof entry.title === 'string' && entry.title.trim()) {
      acc.setTitle(entry.title, { overwrite: false });
    }

    if (typeUpper === 'SYSTEM_MESSAGE' || typeUpper === 'CHECKPOINT' || typeUpper === 'COMPACTION') {
      continue;
    }

    if (typeUpper === 'USER_INPUT') {
      acc.startTurn(lastTs);
      const userText = [entry.content, entry.user_input, entry.text]
        .filter((v) => typeof v === 'string' && v.trim())
        .join('\n');
      acc.addMessage('user', userText, ts);
      continue;
    }

    if (typeUpper === 'PLANNER_RESPONSE') {
      const commands = [];
      const paths = [];
      if (Array.isArray(entry.tool_calls)) {
        for (const tc of entry.tool_calls) {
          if (!tc || typeof tc !== 'object') continue;
          const rawArgs = tc.args ?? tc.arguments ?? tc.input;
          const parsedArgs = unwrapJsonMaybe(rawArgs);
          if (parsedArgs && typeof parsedArgs === 'object') {
            acc.updateWorkspace(parsedArgs.cwd ?? parsedArgs.Cwd);
          }
          commands.push(...extractCommandsFromArgObj(rawArgs));
          paths.push(...extractPathsFromArgObj(rawArgs));
        }
      }

      const contentText = typeof entry.content === 'string' ? entry.content : '';
      if (contentText.trim()) {
        acc.addMessage('assistant', contentText, ts, commands.length === 0 ? paths : []);
      } else if (commands.length === 0 && paths.length > 0) {
        acc.addFilePaths(paths);
      }

      for (let i = 0; i < commands.length; i += 1) {
        acc.addCmdOrErr('command', commands[i], ts, i === 0 ? paths : [], { isTail: false });
      }
      continue;
    }

    if (typeUpper === 'GENERIC') {
      const contentStr = typeof entry.content === 'string' ? entry.content : '';
      const statusUpper = String(entry.status || '').trim().toUpperCase();
      const errFieldStr = typeof entry.error === 'string'
        ? entry.error
        : (entry.error && typeof entry.error === 'object' ? (entry.error.message || JSON.stringify(entry.error)) : '');
      const hasExplicitError = Boolean(entry.error) || statusUpper === 'ERROR' || statusUpper === 'FAILED';
      const isNonErrorDump = !hasExplicitError && (FILE_READ_DUMP_RE.test(contentStr) || EXIT_ZERO_RE.test(contentStr));
      if (hasExplicitError || (!isNonErrorDump && ERROR_SIGNAL_RE.test(contentStr))) {
        const combined = [errFieldStr, contentStr].filter((v) => typeof v === 'string' && v.trim()).join('\n');
        if (combined) {
          acc.addCmdOrErr('error', combined, ts, [], { isTail: true });
        }
      }
      continue;
    }

    if (typeUpper === 'ERROR_MESSAGE') {
      const errFieldStr = typeof entry.error === 'string'
        ? entry.error
        : (entry.error && typeof entry.error === 'object' ? (entry.error.message || JSON.stringify(entry.error)) : '');
      const contentStr = typeof entry.content === 'string' ? entry.content : '';
      const combined = [errFieldStr, contentStr].filter((v) => typeof v === 'string' && v.trim()).join('\n');
      if (combined) {
        acc.addCmdOrErr('error', combined, ts, [], { isTail: true });
      }
    }
  }

  return acc.finalize(lastTs);
}

function extractClaudeDocs(entries, accOpts) {
  const acc = createTurnDocAccumulator(accOpts);
  let lastTs = accOpts.fallbackTs || 0;

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const recType = entry.type;
    if (recType === 'custom-title') {
      if (typeof entry.customTitle === 'string' && entry.customTitle.trim()) {
        acc.setTitle(entry.customTitle, { overwrite: true });
      }
      continue;
    }
    if (recType === 'summary') {
      if (typeof entry.summary === 'string' && entry.summary.trim()) {
        acc.setTitle(entry.summary, { overwrite: false });
      }
      continue;
    }
    if (recType !== 'user' && recType !== 'assistant') {
      continue;
    }

    if (typeof entry.cwd === 'string' && entry.cwd.trim()) {
      acc.updateWorkspace(entry.cwd);
    }

    const ts = parseEntryTsMs(entry, lastTs || accOpts.fallbackTs || 0);
    if (ts > 0) lastTs = ts;

    const rawContent = entry.message?.content ?? entry.content;

    if (recType === 'user') {
      if (entry.isMeta === true) continue;
      if (typeof rawContent === 'string') {
        if (rawContent.trim()) {
          acc.startTurn(lastTs);
          acc.addMessage('user', rawContent, ts);
        }
        continue;
      }
      if (!Array.isArray(rawContent)) continue;

      const textParts = [];
      const errorParts = [];
      for (const block of rawContent) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          textParts.push(block.text);
        } else if (block.type === 'tool_result' && block.is_error === true) {
          // 按 W0 收紧口径：Claude tool_result 仅索引 is_error === true 的显式报错
          let trText = '';
          if (typeof block.content === 'string') {
            trText = block.content;
          } else if (Array.isArray(block.content)) {
            trText = block.content
              .filter((sub) => sub && sub.type === 'text' && typeof sub.text === 'string')
              .map((sub) => sub.text)
              .join('\n');
          }
          if (trText.trim()) {
            errorParts.push(trText);
          }
        }
      }

      if (textParts.length > 0) {
        acc.startTurn(lastTs);
        acc.addMessage('user', textParts.join('\n'), ts);
      }
      for (const errText of errorParts) {
        acc.addCmdOrErr('error', errText, ts, [], { isTail: true });
      }
      continue;
    }

    if (recType === 'assistant') {
      if (typeof rawContent === 'string') {
        if (rawContent.trim()) {
          acc.addMessage('assistant', rawContent, ts);
        }
        continue;
      }
      if (!Array.isArray(rawContent)) continue;

      const textParts = [];
      const commands = [];
      const paths = [];
      for (const block of rawContent) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'thinking' || block.type === 'redacted_thinking' || block.type === 'image') {
          continue;
        }
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          textParts.push(block.text);
        } else if (block.type === 'tool_use') {
          const inp = block.input;
          if (inp && typeof inp === 'object') {
            commands.push(...extractCommandsFromArgObj(inp));
            paths.push(...extractPathsFromArgObj(inp));
          }
        }
      }

      if (textParts.length > 0) {
        acc.addMessage('assistant', textParts.join('\n'), ts, commands.length === 0 ? paths : []);
      } else if (commands.length === 0 && paths.length > 0) {
        acc.addFilePaths(paths);
      }

      for (let i = 0; i < commands.length; i += 1) {
        acc.addCmdOrErr('command', commands[i], ts, i === 0 ? paths : [], { isTail: false });
      }
    }
  }

  return acc.finalize(lastTs);
}

/**
 * 增量按块读取 JSONL，严格仅推进至最后一个完整 \n（0x0a）边界
 */
function readJsonlIncrementalEntries(filePath, { startOffset = 0, byteBudget = DEFAULT_MAX_READ_BYTES_PER_BATCH, wantLineRe }) {
  const entries = [];
  let fd = null;
  let totalReadBytes = 0;
  let lastCompleteLineOffset = startOffset;
  let hitByteLimit = false;

  try {
    fd = openSync(filePath, 'r');
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error('目标不是普通文件');
    }
    const fileSize = Math.max(0, Math.floor(st.size || 0));
    const mtimeMs = Math.floor(st.mtimeMs || 0);
    if (fileSize <= startOffset) {
      return {
        entries,
        size: fileSize,
        mtimeMs,
        readBytes: 0,
        nextOffset: startOffset,
        hitByteLimit: false
      };
    }

    const readBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let pendingChunks = [];
    let pendingBytes = 0;
    let droppingOversized = false;
    let cursor = startOffset;
    let completedLines = 0;
    let validJsonLines = 0;
    let badJsonLines = 0;

    const handleLineBuf = (lineBuf) => {
      completedLines += 1;
      if (lineBuf.length === 0) return;
      const lineStr = lineBuf.toString('utf8').replace(/^\uFEFF/, '').trim();
      if (!lineStr) return;
      if (wantLineRe && !wantLineRe.test(lineStr)) {
        if (lineStr.startsWith('{') && lineStr.endsWith('}')) {
          validJsonLines += 1;
          return;
        }
        try {
          const skipped = JSON.parse(lineStr);
          if (skipped && typeof skipped === 'object') {
            validJsonLines += 1;
          } else {
            badJsonLines += 1;
          }
        } catch {
          badJsonLines += 1;
        }
        return;
      }
      try {
        const parsed = JSON.parse(lineStr);
        if (parsed && typeof parsed === 'object') {
          entries.push(parsed);
          validJsonLines += 1;
        } else {
          badJsonLines += 1;
        }
      } catch {
        // 单行 JSON 损坏计入 badJsonLines；若整片存在有效行则 Fail-Open 跳过损坏行
        badJsonLines += 1;
      }
    };

    while (cursor < fileSize) {
      if (totalReadBytes >= byteBudget && completedLines > 0) {
        hitByteLimit = true;
        break;
      }
      const remainingFile = fileSize - cursor;
      const remainingBudget = byteBudget - totalReadBytes;
      // 若尚未读出任何完整换行且超出了单轮预算，允许补读到首个完整行以免饿死
      const toRead = remainingBudget > 0
        ? Math.min(READ_CHUNK_BYTES, remainingFile, remainingBudget)
        : Math.min(READ_CHUNK_BYTES, remainingFile);

      const bytesRead = readSync(fd, readBuf, 0, toRead, cursor);
      if (bytesRead <= 0) break;

      totalReadBytes += bytesRead;
      const chunkStartOffset = cursor;
      cursor += bytesRead;

      let sliceStart = 0;
      for (let i = 0; i < bytesRead; i += 1) {
        if (readBuf[i] === 0x0a) {
          const part = readBuf.subarray(sliceStart, i);
          sliceStart = i + 1;
          lastCompleteLineOffset = chunkStartOffset + i + 1;
          if (droppingOversized) {
            droppingOversized = false;
            pendingChunks = [];
            pendingBytes = 0;
            continue;
          }
          if (pendingBytes + part.length > MAX_JSONL_LINE_BYTES) {
            pendingChunks = [];
            pendingBytes = 0;
            continue;
          }
          if (pendingChunks.length === 0) {
            handleLineBuf(part);
          } else {
            pendingChunks.push(Buffer.from(part));
            handleLineBuf(Buffer.concat(pendingChunks));
            pendingChunks = [];
            pendingBytes = 0;
          }
        }
      }

      if (sliceStart < bytesRead) {
        const tail = readBuf.subarray(sliceStart, bytesRead);
        if (!droppingOversized) {
          if (pendingBytes + tail.length > MAX_JSONL_LINE_BYTES) {
            droppingOversized = true;
            pendingChunks = [];
            pendingBytes = 0;
          } else {
            pendingChunks.push(Buffer.from(tail));
            pendingBytes += tail.length;
          }
        }
      }

      if (totalReadBytes >= byteBudget && completedLines > 0 && cursor < fileSize) {
        hitByteLimit = true;
        break;
      }
    }

    if (validJsonLines === 0 && badJsonLines > 0) {
      throw new Error(`JSONL 解析失败：读取到的 ${badJsonLines} 行均非有效 JSON`);
    }

    return {
      entries,
      size: fileSize,
      mtimeMs,
      readBytes: totalReadBytes,
      nextOffset: lastCompleteLineOffset,
      hitByteLimit
    };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

function discoverIndexCandidateFiles({ appDataDir, claudeProjectsDir, indexClaudeHistory }) {
  const files = [];

  // 1. Antigravity: <antigravityRoot>/brain/<convId>/.system_generated/logs/transcript.jsonl
  if (appDataDir !== '') {
    const agRoot = getAntigravityRoot(appDataDir);
    const agBrainDir = join(agRoot, 'brain');
    if (existsSync(agBrainDir)) {
      let brainEnts = [];
      try {
        brainEnts = readdirSync(agBrainDir, { withFileTypes: true });
      } catch {
        brainEnts = [];
      }
      for (const ent of brainEnts) {
        if (!ent.isDirectory()) continue;
        if (!isSafeConversationId(ent.name)) continue;
        const tp = resolve(join(agBrainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl'));
        try {
          const lst = lstatSync(tp);
          if (lst.isSymbolicLink() || !lst.isFile()) continue;
          files.push({
            source: 'antigravity',
            path: tp,
            conversationId: ent.name,
            encodedProjectName: '',
            size: Math.max(0, Math.floor(lst.size || 0)),
            mtimeMs: Math.floor(lst.mtimeMs || 0)
          });
        } catch {
          // 无 transcript.jsonl 或不可访问时跳过
        }
      }
    }
  }

  // 2. Claude（仅显式开启 indexClaudeHistory === true 时扫描，且跳过 subagents/ 目录）
  if (indexClaudeHistory === true && claudeProjectsDir !== '') {
    const projectsRoot = (typeof claudeProjectsDir === 'string' && claudeProjectsDir.trim())
      ? resolve(claudeProjectsDir.trim())
      : join(homedir(), '.claude', 'projects');

    if (existsSync(projectsRoot)) {
      const walkClaude = (dir) => {
        let ents = [];
        try {
          ents = readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const ent of ents) {
          const fullPath = resolve(join(dir, ent.name));
          if (ent.isDirectory()) {
            if (ent.name.toLowerCase() === 'subagents') continue;
            walkClaude(fullPath);
          } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.jsonl')) {
            const rel = relative(projectsRoot, fullPath).replace(/\\/g, '/').replace(/\.jsonl$/i, '');
            if (!rel || /(?:^|\/)subagents(?:\/|$)/i.test(rel)) continue;
            try {
              const st = statSync(fullPath);
              if (!st.isFile()) continue;
              const encodedProjectName = rel.split('/')[0] || '';
              files.push({
                source: 'claude',
                path: fullPath,
                conversationId: rel || basename(fullPath, '.jsonl'),
                encodedProjectName,
                size: Math.max(0, Math.floor(st.size || 0)),
                mtimeMs: Math.floor(st.mtimeMs || 0)
              });
            } catch {
              // 不可访问文件跳过
            }
          }
        }
      };
      walkClaude(projectsRoot);
    }
  }

  // 按最新修改时间倒序排列，冷启动优先追赶近期会话
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
  return files;
}

function recordSearchIndexErrorAudit(file, errMsg, { dataDir, appDataDir, nowMs }) {
  try {
    const baseDir = resolvePluginDataDir({ dataDir, appDataDir });
    const dateKey = formatLocalDateKey(nowMs) || '1970-01-01';
    const cacheKey = `${baseDir}|${file.path}`;
    if (errorAuditDayByFile.get(cacheKey) === dateKey) {
      return;
    }

    // 重启后若当天已有同类错误事件则不重复刷日志
    const existing = readEvents({ dataDir: baseDir, rule: 'search_index_error', limit: 200 });
    const alreadyLoggedToday = existing.some(
      (ev) => ev?.target === file.path && formatLocalDateKey(ev?.ts) === dateKey
    );
    if (alreadyLoggedToday) {
      errorAuditDayByFile.set(cacheKey, dateKey);
      return;
    }

    if (errorAuditDayByFile.size >= MAX_AUDIT_ERROR_CACHE_ENTRIES) {
      const oldestKey = errorAuditDayByFile.keys().next().value;
      if (oldestKey !== undefined) errorAuditDayByFile.delete(oldestKey);
    }
    errorAuditDayByFile.set(cacheKey, dateKey);

    appendEvent(
      {
        ts: nowMs,
        event: 'Sidecar',
        rule: 'search_index_error',
        action: 'warn',
        conversationId: file.conversationId || '',
        target: file.path,
        reason: String(errMsg || '会话全文索引文件读取或解析异常').slice(0, 600)
      },
      { dataDir: baseDir }
    );
  } catch {
    // 审计落盘保持 Fail-Open
  }
}

/**
 * 增量分片索引 Antigravity 与可选 Claude 历史会话
 */
export async function indexSessionsBatch({
  dataDir,
  appDataDir,
  claudeProjectsDir,
  indexClaudeHistory = false,
  maxFiles = DEFAULT_MAX_FILES_PER_BATCH,
  maxReadBytes = DEFAULT_MAX_READ_BYTES_PER_BATCH,
  cpuBudgetMs = DEFAULT_CPU_BUDGET_MS,
  simulateNoFts = false,
  shouldStop = () => false,
  onError,
  now
} = {}) {
  const perfStart = performance.now();
  const nowMs = normalizeNowMs(now);
  const checkShouldStop = typeof shouldStop === 'function' ? shouldStop : () => false;
  const rawMaxFiles = Number(maxFiles);
  const effectiveMaxFiles = Number.isFinite(rawMaxFiles) && rawMaxFiles > 0
    ? Math.trunc(rawMaxFiles)
    : DEFAULT_MAX_FILES_PER_BATCH;
  const rawMaxReadBytes = Number(maxReadBytes);
  const effectiveMaxReadBytes = Number.isFinite(rawMaxReadBytes) && rawMaxReadBytes > 0
    ? Math.max(64, Math.trunc(rawMaxReadBytes))
    : DEFAULT_MAX_READ_BYTES_PER_BATCH;
  const rawCpuBudgetMs = Number(cpuBudgetMs);
  const effectiveCpuBudgetMs = Number.isFinite(rawCpuBudgetMs) && rawCpuBudgetMs > 0
    ? rawCpuBudgetMs
    : DEFAULT_CPU_BUDGET_MS;

  const dbPath = getSearchFtsDbPath({ dataDir, appDataDir });
  const probe = probeFts5Support({ simulateNoFts });
  const ftsAvailable = Boolean(probe.available);

  if (checkShouldStop()) {
    return {
      ok: true,
      ftsAvailable,
      scannedFiles: 0,
      readBytes: 0,
      indexedDocs: 0,
      hasMoreWork: false,
      errors: [],
      rebuiltFromCorruption: false,
      elapsedMs: Number((performance.now() - perfStart).toFixed(2)),
      lastIndexMs: 0
    };
  }

  let db = null;
  let rebuiltFromCorruption = false;
  let scannedFiles = 0;
  let readBytes = 0;
  let indexedDocs = 0;
  let hasMoreWork = false;
  const errors = [];

  try {
    const opened = openWritableSearchDbWithRecovery(dbPath, { ftsAvailable, nowMs });
    db = opened.db;
    rebuiltFromCorruption = opened.rebuiltFromCorruption;

    const existingFilesMap = new Map();
    const fileRows = db.prepare('SELECT source, path, size, mtime_ms, offset_bytes FROM search_files').all();
    for (const r of fileRows) {
      existingFilesMap.set(`${r.source}\0${r.path}`, {
        size: Number(r.size || 0),
        mtimeMs: Number(r.mtime_ms || 0),
        offsetBytes: Number(r.offset_bytes || 0)
      });
    }

    const candidates = discoverIndexCandidateFiles({
      appDataDir,
      claudeProjectsDir,
      indexClaudeHistory
    });

    const dirtyFiles = [];
    for (const file of candidates) {
      const prev = existingFilesMap.get(`${file.source}\0${file.path}`);
      if (!prev) {
        dirtyFiles.push({ file, prev: null, truncated: false });
        continue;
      }
      if (file.size < prev.offsetBytes) {
        dirtyFiles.push({ file, prev, truncated: true });
        continue;
      }
      if (file.size > prev.offsetBytes && (file.size !== prev.size || file.mtimeMs !== prev.mtimeMs)) {
        dirtyFiles.push({ file, prev, truncated: false });
      }
    }

    // 仅对本批最可能扫描到的 Antigravity 会话加载摘要元信息（标题与工作区）
    const agSummaryById = new Map();
    const agIdsToLookup = dirtyFiles
      .slice(0, effectiveMaxFiles)
      .filter((d) => d.file.source === 'antigravity')
      .map((d) => d.file.conversationId);
    if (agIdsToLookup.length > 0 && appDataDir !== '') {
      try {
        for (const s of readConversationSummaries({ appDataDir, conversationIds: agIdsToLookup })) {
          agSummaryById.set(s.conversationId, s);
        }
      } catch {
        // Fail-Open：缺少 conversation_summaries.db 时从 transcript 本身提取
      }
    }

    const getMaxTurnStmt = db.prepare(
      'SELECT MAX(turn_index) AS max_turn FROM search_docs WHERE source = ? AND conversation_id = ?'
    );
    const getTurnTailMetaStmt = db.prepare(`
      SELECT
        COALESCE(MAX(part), -1) AS max_part,
        COALESCE(SUM(LENGTH(CAST(body AS BLOB))), 0) AS used_bytes,
        MAX(workspace_path) AS ws_path,
        MAX(workspace_hash) AS ws_hash,
        MAX(title) AS title
      FROM search_docs
      WHERE source = ? AND conversation_id = ? AND turn_index = ?
    `);
    const getSessionMetaStmt = db.prepare(`
      SELECT MAX(workspace_path) AS ws_path, MAX(workspace_hash) AS ws_hash, MAX(title) AS title
      FROM search_docs
      WHERE source = ? AND conversation_id = ?
    `);
    const deleteConvDocsStmt = db.prepare(
      'DELETE FROM search_docs WHERE source = ? AND conversation_id = ?'
    );
    const upsertFileStmt = db.prepare(`
      INSERT INTO search_files (source, path, size, mtime_ms, offset_bytes, updated_ms)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, path) DO UPDATE SET
        size = excluded.size,
        mtime_ms = excluded.mtime_ms,
        offset_bytes = excluded.offset_bytes,
        updated_ms = excluded.updated_ms
    `);
    const upsertDocStmt = db.prepare(`
      INSERT INTO search_docs (
        source, conversation_id, turn_index, part, ts,
        workspace_hash, workspace_path, role, title, body, cmd_or_err, file_paths, indexed_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source, conversation_id, turn_index, part) DO UPDATE SET
        ts = excluded.ts,
        workspace_hash = excluded.workspace_hash,
        workspace_path = excluded.workspace_path,
        role = excluded.role,
        title = excluded.title,
        body = excluded.body,
        cmd_or_err = excluded.cmd_or_err,
        file_paths = excluded.file_paths,
        indexed_ms = excluded.indexed_ms
    `);
    const backfillWsStmt = db.prepare(`
      UPDATE search_docs
      SET workspace_path = ?, workspace_hash = ?
      WHERE source = ? AND conversation_id = ? AND workspace_path = ''
    `);
    const backfillTitleStmt = db.prepare(`
      UPDATE search_docs
      SET title = ?
      WHERE source = ? AND conversation_id = ? AND title != ?
    `);

    let stoppedEarly = false;
    for (let idx = 0; idx < dirtyFiles.length; idx += 1) {
      if (checkShouldStop()) {
        stoppedEarly = true;
        hasMoreWork = false;
        break;
      }
      if (scannedFiles >= effectiveMaxFiles) {
        hasMoreWork = true;
        break;
      }
      if (readBytes >= effectiveMaxReadBytes && scannedFiles > 0) {
        hasMoreWork = true;
        break;
      }
      if (scannedFiles > 0 && performance.now() - perfStart >= effectiveCpuBudgetMs) {
        hasMoreWork = true;
        break;
      }

      const item = dirtyFiles[idx];
      const { file, prev, truncated } = item;
      const startOffset = truncated ? 0 : (prev ? prev.offsetBytes : 0);
      const remainingByteBudget = Math.max(1, effectiveMaxReadBytes - readBytes);

      try {
        const wantLineRe = file.source === 'antigravity' ? AG_WANT_TYPE_RE : CLAUDE_WANT_TYPE_RE;
        const streamRes = readJsonlIncrementalEntries(file.path, {
          startOffset,
          byteBudget: remainingByteBudget,
          wantLineRe
        });

        scannedFiles += 1;
        readBytes += streamRes.readBytes;
        if (streamRes.hitByteLimit) {
          hasMoreWork = true;
        }

        // 查询接续的轮次状态（截断重建时从 0 起步）
        let initialTurnIndex = 0;
        let initialPart = 0;
        let initialTurnBodyUsedBytes = 0;
        let existingWsPath = '';
        let existingWsHash = '';
        let existingTitle = '';

        if (!truncated && startOffset > 0) {
          const maxRow = getMaxTurnStmt.get(file.source, file.conversationId);
          if (maxRow && maxRow.max_turn !== null && maxRow.max_turn !== undefined) {
            initialTurnIndex = Math.max(0, Number(maxRow.max_turn));
            const tailRow = getTurnTailMetaStmt.get(file.source, file.conversationId, initialTurnIndex);
            initialPart = Math.max(0, Number(tailRow?.max_part ?? -1) + 1);
            initialTurnBodyUsedBytes = Math.max(0, Number(tailRow?.used_bytes || 0));
            existingWsPath = String(tailRow?.ws_path || '');
            existingWsHash = String(tailRow?.ws_hash || '');
            existingTitle = String(tailRow?.title || '');
            if (!existingWsPath || !existingTitle) {
              const metaRow = getSessionMetaStmt.get(file.source, file.conversationId);
              if (!existingWsPath) {
                existingWsPath = String(metaRow?.ws_path || '');
                existingWsHash = String(metaRow?.ws_hash || '');
              }
              if (!existingTitle) {
                existingTitle = String(metaRow?.title || '');
              }
            }
          }
        }

        if (file.source === 'antigravity') {
          const summary = agSummaryById.get(file.conversationId);
          if (!existingWsPath && summary?.workspaces?.[0]?.path) {
            const wsInfo = normalizeWorkspaceInfo(summary.workspaces[0].path);
            existingWsPath = wsInfo.path;
            existingWsHash = wsInfo.hash;
          }
          if (!existingTitle && summary?.title) {
            existingTitle = summary.title;
          }
        }

        const accOpts = {
          source: file.source,
          conversationId: file.conversationId,
          workspacePath: existingWsPath,
          workspaceHash: existingWsHash,
          title: existingTitle,
          fallbackTs: streamRes.mtimeMs || nowMs,
          indexedMs: nowMs,
          initialTurnIndex,
          initialPart,
          initialTurnBodyUsedBytes
        };

        const extracted = file.source === 'antigravity'
          ? extractAntigravityDocs(streamRes.entries, accOpts)
          : extractClaudeDocs(streamRes.entries, accOpts);

        // Claude 会话若本批未遇到 cwd，回退读取文件头 cwd 或编码目录名反推
        let finalWsPath = extracted.wsPath;
        let finalWsHash = extracted.wsHash;
        let wsBackfillNeeded = extracted.wsUpdated;
        if (file.source === 'claude' && !finalWsPath) {
          const clWs = resolveClaudeWorkspaceFromFile(file.path, file.encodedProjectName);
          if (clWs.path) {
            finalWsPath = clWs.path;
            finalWsHash = clWs.hash;
            wsBackfillNeeded = true;
            for (const d of extracted.docs) {
              if (!d.workspace_path) {
                d.workspace_path = finalWsPath;
                d.workspace_hash = finalWsHash;
              }
            }
          }
        }

        // 短事务落库，绝不跨 I/O 或 setImmediate 持写锁
        db.exec('BEGIN IMMEDIATE;');
        try {
          if (truncated) {
            deleteConvDocsStmt.run(file.source, file.conversationId);
          }
          if (!truncated && startOffset > 0) {
            if (wsBackfillNeeded && finalWsPath) {
              backfillWsStmt.run(finalWsPath, finalWsHash, file.source, file.conversationId);
            }
            if (extracted.titleUpdated && extracted.sessionTitle) {
              backfillTitleStmt.run(
                extracted.sessionTitle,
                file.source,
                file.conversationId,
                extracted.sessionTitle
              );
            }
          }
          for (const d of extracted.docs) {
            upsertDocStmt.run(
              d.source,
              d.conversation_id,
              d.turn_index,
              d.part,
              d.ts,
              d.workspace_hash,
              d.workspace_path,
              d.role,
              d.title,
              d.body,
              d.cmd_or_err,
              d.file_paths,
              d.indexed_ms
            );
            indexedDocs += 1;
          }
          const recordedFileSize = streamRes.hitByteLimit ? streamRes.nextOffset : streamRes.size;
          upsertFileStmt.run(
            file.source,
            file.path,
            recordedFileSize,
            streamRes.mtimeMs,
            streamRes.nextOffset,
            nowMs
          );
          db.exec('COMMIT;');
        } catch (txErr) {
          try { db.exec('ROLLBACK;'); } catch { /* noop */ }
          throw txErr;
        }
      } catch (fileErr) {
        if (isSqliteCorruptionError(fileErr)) {
          throw fileErr;
        }
        const errMsg = fileErr?.message || String(fileErr);
        errors.push(`${file.path}: ${errMsg}`);
        recordSearchIndexErrorAudit(file, errMsg, { dataDir, appDataDir, nowMs });
        if (typeof onError === 'function') {
          try {
            onError({ source: file.source, path: file.path, error: fileErr });
          } catch {
            // 忽略用户回调异常
          }
        }
      }

      if (idx + 1 < dirtyFiles.length && !hasMoreWork) {
        // 片间让出事件循环，防止阻塞 Sidecar HTTP/WS 响应
        await new Promise((r) => setImmediate(r));
      }
    }

    const aborted = stoppedEarly || checkShouldStop();
    if (aborted) {
      hasMoreWork = false;
    } else {
      db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run('last_index_ms', String(nowMs));
    }
    const elapsedMs = Number((performance.now() - perfStart).toFixed(2));
    return {
      ok: true,
      ftsAvailable,
      scannedFiles,
      readBytes,
      indexedDocs,
      hasMoreWork,
      errors,
      rebuiltFromCorruption,
      elapsedMs,
      lastIndexMs: aborted ? 0 : nowMs
    };
  } catch (err) {
    if (isSqliteCorruptionError(err)) {
      try { db?.close(); } catch { /* noop */ }
      db = null;
      try {
        backupCorruptDbFiles(dbPath, nowMs);
        const rebuilt = openWritableSearchDbInternal(dbPath, { ftsAvailable });
        db = rebuilt;
        return {
          ok: true,
          ftsAvailable,
          scannedFiles,
          readBytes,
          indexedDocs: 0,
          hasMoreWork: dirtyFilesRemainingFallback(appDataDir, claudeProjectsDir, indexClaudeHistory),
          errors,
          rebuiltFromCorruption: true,
          elapsedMs: Number((performance.now() - perfStart).toFixed(2)),
          lastIndexMs: nowMs
        };
      } catch (rebuildErr) {
        errors.push(rebuildErr?.message || String(rebuildErr));
      }
    } else {
      errors.push(err?.message || String(err));
    }
    return {
      ok: false,
      ftsAvailable,
      scannedFiles,
      readBytes,
      indexedDocs,
      hasMoreWork: false,
      errors,
      rebuiltFromCorruption,
      elapsedMs: Number((performance.now() - perfStart).toFixed(2)),
      lastIndexMs: 0
    };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

function dirtyFilesRemainingFallback(appDataDir, claudeProjectsDir, indexClaudeHistory) {
  try {
    return discoverIndexCandidateFiles({ appDataDir, claudeProjectsDir, indexClaudeHistory }).length > 0;
  } catch {
    return false;
  }
}

/**
 * 裁剪过期与超体量索引记录并增量回收页空间（每日最多一次，支持 force 立即触发）
 */
export function pruneSearchFtsDb({
  dataDir,
  appDataDir,
  retentionDays = DEFAULT_RETENTION_DAYS,
  maxBytes = DEFAULT_PRUNE_MAX_BYTES,
  targetBytes = DEFAULT_PRUNE_TARGET_BYTES,
  force = false,
  now
} = {}) {
  const nowMs = normalizeNowMs(now);
  const dbPath = getSearchFtsDbPath({ dataDir, appDataDir });
  if (!existsSync(dbPath)) {
    return {
      ok: true,
      skipped: true,
      reason: 'no_db',
      deletedExpired: 0,
      deletedOverflow: 0,
      reclaimedPages: false,
      optimized: false,
      dbBytes: 0,
      lastPruneMs: 0
    };
  }

  const safeRetentionDays = Math.max(1, Number(retentionDays) || DEFAULT_RETENTION_DAYS);
  const safeMaxBytes = Math.max(4096, Math.trunc(Number(maxBytes) || DEFAULT_PRUNE_MAX_BYTES));
  const safeTargetBytes = Math.max(4096, Math.min(safeMaxBytes, Math.trunc(Number(targetBytes) || DEFAULT_PRUNE_TARGET_BYTES)));

  let db = null;
  try {
    const probe = probeFts5Support({ simulateNoFts: false });
    const opened = openWritableSearchDbWithRecovery(dbPath, { ftsAvailable: Boolean(probe.available), nowMs });
    db = opened.db;

    const meta = readMetaMap(db);
    const lastPruneMs = Number(meta.get('last_prune_ms') || 0);
    if (!force && lastPruneMs > 0 && nowMs - lastPruneMs < DAY_MS) {
      return {
        ok: true,
        skipped: true,
        reason: 'daily_throttled',
        deletedExpired: 0,
        deletedOverflow: 0,
        reclaimedPages: false,
        optimized: false,
        dbBytes: getFileSizeSafe(dbPath) + getFileSizeSafe(`${dbPath}-wal`),
        lastPruneMs
      };
    }

    const ftsExists = checkDocsFtsExists(db) && meta.get('fts_available') !== '0';
    const cutoffTs = nowMs - safeRetentionDays * DAY_MS;

    // 1. 删除超过保留期的文档（分批事务防长时间锁死并发读）
    let deletedExpired = 0;
    const delExpiredStmt = db.prepare(`
      DELETE FROM search_docs
      WHERE id IN (SELECT id FROM search_docs WHERE ts < ? LIMIT 1000)
    `);
    while (true) {
      db.exec('BEGIN IMMEDIATE;');
      let changes = 0;
      try {
        const res = delExpiredStmt.run(cutoffTs);
        changes = Number(res?.changes || 0);
        db.exec('COMMIT;');
      } catch (err) {
        try { db.exec('ROLLBACK;'); } catch { /* noop */ }
        throw err;
      }
      deletedExpired += changes;
      if (changes < 1000) break;
    }

    if (deletedExpired > 0) {
      if (ftsExists) {
        db.exec("INSERT INTO docs_fts(docs_fts) VALUES('optimize');");
      }
      db.exec('PRAGMA incremental_vacuum;');
    }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');

    // 2. 超体量裁剪：按 ts ASC, id ASC 分批删除，先压缩 FTS 段再回收空闲页并复核物理体积 <= targetBytes
    let deletedOverflow = 0;
    let optimized = false;
    let currentBytes = getFileSizeSafe(dbPath) + getFileSizeSafe(`${dbPath}-wal`);
    if (currentBytes > safeMaxBytes) {
      const totalRow = db.prepare('SELECT COUNT(*) AS cnt FROM search_docs').get();
      const totalDocs = Number(totalRow?.cnt || 0);
      const batchSize = Math.max(10, Math.min(2000, Math.ceil(totalDocs * 0.1) || 10));
      const delOldestStmt = db.prepare(`
        DELETE FROM search_docs
        WHERE id IN (SELECT id FROM search_docs ORDER BY ts ASC, id ASC LIMIT ?)
      `);

      while (currentBytes > safeTargetBytes) {
        db.exec('BEGIN IMMEDIATE;');
        let changes = 0;
        try {
          const res = delOldestStmt.run(batchSize);
          changes = Number(res?.changes || 0);
          db.exec('COMMIT;');
        } catch (err) {
          try { db.exec('ROLLBACK;'); } catch { /* noop */ }
          throw err;
        }
        if (changes <= 0) break;
        deletedOverflow += changes;
        if (ftsExists) {
          db.exec("INSERT INTO docs_fts(docs_fts) VALUES('optimize');");
          optimized = true;
        }
        db.exec('PRAGMA incremental_vacuum;');
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        currentBytes = getFileSizeSafe(dbPath) + getFileSizeSafe(`${dbPath}-wal`);
      }
    }

    // 3. 若有 FTS 表则确保执行一次 optimize，写入裁剪时间戳后再回收空闲页并截断 WAL
    if (ftsExists && !optimized) {
      db.exec("INSERT INTO docs_fts(docs_fts) VALUES('optimize');");
      optimized = true;
    }
    db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)').run('last_prune_ms', String(nowMs));
    db.exec('PRAGMA incremental_vacuum;');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');

    const finalBytes = getFileSizeSafe(dbPath) + getFileSizeSafe(`${dbPath}-wal`);

    return {
      ok: true,
      skipped: false,
      deletedExpired,
      deletedOverflow,
      reclaimedPages: deletedExpired > 0 || deletedOverflow > 0,
      optimized,
      dbBytes: finalBytes,
      lastPruneMs: nowMs
    };
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      error: err?.message || String(err),
      deletedExpired: 0,
      deletedOverflow: 0,
      reclaimedPages: false,
      optimized: false,
      dbBytes: getFileSizeSafe(dbPath) + getFileSizeSafe(`${dbPath}-wal`),
      lastPruneMs: 0
    };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 读取索引状态（只读且 Fail-Open：库未创建时绝不新建文件）
 */
export function getSearchIndexStatus({
  dataDir,
  appDataDir,
  enabled = true,
  claudeEnabled = false,
  indexing = false,
  simulateNoFts = false
} = {}) {
  const probe = probeFts5Support({ simulateNoFts });
  const dbPath = getSearchFtsDbPath({ dataDir, appDataDir });

  const baseStatus = {
    enabled: Boolean(enabled),
    ftsAvailable: Boolean(probe.available),
    claudeEnabled: Boolean(claudeEnabled),
    indexing: Boolean(indexing),
    totalDocs: 0,
    totalFiles: 0,
    agFiles: 0,
    claudeFiles: 0,
    lastIndexMs: 0,
    lastPruneMs: 0,
    dbBytes: 0,
    workspaces: []
  };

  if (!existsSync(dbPath)) {
    return baseStatus;
  }

  let db = null;
  try {
    db = openReadOnlySearchDb(dbPath);
    if (!db) {
      return {
        ...baseStatus,
        dbBytes: getFileSizeSafe(dbPath) + getFileSizeSafe(`${dbPath}-wal`)
      };
    }

    const meta = readMetaMap(db);
    const hasDocsFts = checkDocsFtsExists(db);
    const ftsAvail = Boolean(!simulateNoFts && probe.available && hasDocsFts && meta.get('fts_available') !== '0');

    const docsRow = db.prepare('SELECT COUNT(*) AS cnt FROM search_docs').get();
    const fileRows = db.prepare('SELECT source, COUNT(*) AS cnt FROM search_files GROUP BY source').all();
    let agFiles = 0;
    let claudeFiles = 0;
    for (const r of fileRows) {
      if (r.source === 'antigravity') agFiles = Number(r.cnt || 0);
      else if (r.source === 'claude') claudeFiles = Number(r.cnt || 0);
    }

    const wsRows = claudeEnabled
      ? db.prepare("SELECT DISTINCT workspace_path FROM search_docs WHERE workspace_path != '' ORDER BY workspace_path ASC LIMIT 500").all()
      : db.prepare("SELECT DISTINCT workspace_path FROM search_docs WHERE workspace_path != '' AND source = 'antigravity' ORDER BY workspace_path ASC LIMIT 500").all();

    return {
      enabled: Boolean(enabled),
      ftsAvailable: ftsAvail,
      claudeEnabled: Boolean(claudeEnabled),
      indexing: Boolean(indexing),
      totalDocs: Number(docsRow?.cnt || 0),
      totalFiles: agFiles + claudeFiles,
      agFiles,
      claudeFiles,
      lastIndexMs: Number(meta.get('last_index_ms') || 0),
      lastPruneMs: Number(meta.get('last_prune_ms') || 0),
      dbBytes: getFileSizeSafe(dbPath) + getFileSizeSafe(`${dbPath}-wal`),
      workspaces: wsRows.map((r) => String(r.workspace_path)).filter(Boolean)
    };
  } catch {
    return {
      ...baseStatus,
      dbBytes: getFileSizeSafe(dbPath) + getFileSizeSafe(`${dbPath}-wal`)
    };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

function makeInvalidParamsError(message) {
  const err = new Error(message);
  err.code = 'INVALID_PARAMS';
  return err;
}

function escapeSqlLikePattern(raw) {
  return String(raw || '').replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function escapeRegexChars(raw) {
  return String(raw || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractHighlightsFromMarkedSnippet(markedSnippet) {
  const s = String(markedSnippet || '');
  const highlight = [];
  let plainLen = 0;
  let openStart = -1;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '\u0001') {
      openStart = plainLen;
    } else if (ch === '\u0002') {
      if (openStart >= 0 && plainLen > openStart) {
        highlight.push([openStart, plainLen]);
      }
      openStart = -1;
    } else {
      plainLen += 1;
    }
  }
  return highlight;
}

function adjustSurrogateBoundaryLeft(text, idx) {
  if (idx <= 0 || idx >= text.length) return Math.max(0, Math.min(text.length, idx));
  if (isHighSurrogate(text.charCodeAt(idx - 1)) && isLowSurrogate(text.charCodeAt(idx))) {
    return idx - 1;
  }
  return idx;
}

function adjustSurrogateBoundaryRight(text, idx) {
  if (idx <= 0 || idx >= text.length) return Math.max(0, Math.min(text.length, idx));
  if (isHighSurrogate(text.charCodeAt(idx - 1)) && isLowSurrogate(text.charCodeAt(idx))) {
    return idx + 1;
  }
  return idx;
}

/**
 * 自行按字符偏移截取带 \u0001 / \u0002 标记的摘要并同步计算纯文本高亮区间
 */
function buildLocalSnippet(rawText, query) {
  const text = String(rawText || '');
  if (!text) return { snippet: '', highlight: [] };

  const re = new RegExp(escapeRegexChars(query), 'gi');
  const firstMatch = re.exec(text);
  if (!firstMatch) {
    const end = adjustSurrogateBoundaryLeft(text, Math.min(text.length, SNIPPET_FALLBACK_MAX_CHARS));
    const snippet = end < text.length ? `${text.slice(0, end)}…` : text.slice(0, end);
    return { snippet, highlight: [] };
  }

  const matchStart = firstMatch.index;
  const matchEnd = matchStart + firstMatch[0].length;
  const rawWinStart = Math.max(0, matchStart - SNIPPET_CONTEXT_BEFORE_CHARS);
  const winStart = adjustSurrogateBoundaryRight(text, rawWinStart);
  const rawWinEnd = Math.min(text.length, Math.max(matchEnd, winStart + SNIPPET_FALLBACK_MAX_CHARS));
  const winEnd = adjustSurrogateBoundaryLeft(text, rawWinEnd);

  const windowSlice = text.slice(winStart, winEnd);
  re.lastIndex = 0;
  let marked = '';
  let lastIdx = 0;
  let m;
  while ((m = re.exec(windowSlice)) !== null) {
    if (m.index > lastIdx) {
      marked += windowSlice.slice(lastIdx, m.index);
    }
    marked += `\u0001${m[0]}\u0002`;
    lastIdx = m.index + m[0].length;
    if (m[0].length === 0) break;
  }
  if (lastIdx < windowSlice.length) {
    marked += windowSlice.slice(lastIdx);
  }

  if (winStart > 0) marked = `…${marked}`;
  if (winEnd < text.length) marked = `${marked}…`;

  return {
    snippet: marked,
    highlight: extractHighlightsFromMarkedSnippet(marked)
  };
}

function splitFilePathsField(rawFilePaths) {
  if (typeof rawFilePaths !== 'string' || !rawFilePaths.trim()) return [];
  return rawFilePaths
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s && s !== '…');
}

function buildSourcePathResolver(db, sources) {
  const agMap = new Map();
  const claudeList = [];
  if (!db || !Array.isArray(sources) || sources.length === 0) {
    return () => '';
  }
  try {
    const placeholders = sources.map(() => '?').join(', ');
    const rows = db.prepare(`SELECT source, path FROM search_files WHERE source IN (${placeholders})`).all(...sources);
    for (const r of rows) {
      const p = String(r.path || '');
      const norm = p.replace(/\\/g, '/');
      if (r.source === 'antigravity') {
        const m = /\/brain\/([^/]+)\/\.system_generated\/logs\/transcript\.jsonl$/i.exec(norm);
        if (m && m[1]) {
          agMap.set(m[1], p);
        }
      } else if (r.source === 'claude') {
        claudeList.push({ norm, raw: p });
      }
    }
  } catch {
    return () => '';
  }

  return (source, conversationId) => {
    if (source === 'antigravity') {
      return agMap.get(conversationId) || '';
    }
    if (source === 'claude') {
      const suffix = `/${conversationId}.jsonl`;
      for (const item of claudeList) {
        if (item.norm.endsWith(suffix)) return item.raw;
      }
    }
    return '';
  };
}

/**
 * 跨会话检索查询（支持 FTS5 trigram 与 <3 字/无 FTS5 自动参数化 LIKE 降级）
 */
export function searchSessions(
  params = {},
  { dataDir, appDataDir, claudeEnabled = false, simulateNoFts = false, isIndexing = false } = {}
) {
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw makeInvalidParamsError('检索参数必须为对象。');
  }
  if (typeof params.query !== 'string') {
    throw makeInvalidParamsError('搜索关键词不能为空（需 1..200 个字符）。');
  }
  const query = params.query.trim();
  if (query.length < SESSION_SEARCH_QUERY_MIN_CHARS) {
    throw makeInvalidParamsError(`搜索关键词不能为空（至少 ${SESSION_SEARCH_QUERY_MIN_CHARS} 个字符）。`);
  }
  if (query.length > SESSION_SEARCH_QUERY_MAX_CHARS) {
    throw makeInvalidParamsError(`搜索关键词长度不能超过 ${SESSION_SEARCH_QUERY_MAX_CHARS} 个字符。`);
  }

  const allowedSources = claudeEnabled ? ['antigravity', 'claude'] : ['antigravity'];
  const allowedSet = new Set(allowedSources);
  let effectiveSources = allowedSources;
  if (Array.isArray(params.sources) && params.sources.length > 0) {
    effectiveSources = [...new Set(
      params.sources
        .map((s) => String(s || '').trim())
        .filter((s) => SOURCE_SET.has(s) && allowedSet.has(s))
    )];
  }

  const limit = clampInt(params.limit, SESSION_SEARCH_DEFAULT_LIMIT, 1, SESSION_SEARCH_MAX_LIMIT);
  const offset = clampInt(params.offset, 0, 0, 100000);

  const dbPath = getSearchFtsDbPath({ dataDir, appDataDir });
  const indexStatus = getSearchIndexStatus({
    dataDir,
    appDataDir,
    enabled: true,
    claudeEnabled,
    indexing: isIndexing,
    simulateNoFts
  });
  const ftsAvailable = Boolean(indexStatus.ftsAvailable);
  const useLikeDegraded = Array.from(query).length < 3 || !ftsAvailable;

  if (!existsSync(dbPath) || effectiveSources.length === 0) {
    return {
      total: 0,
      hasMore: false,
      ftsAvailable,
      degradedLike: useLikeDegraded,
      indexStatus,
      items: []
    };
  }

  let db = null;
  try {
    db = openReadOnlySearchDb(dbPath);
    if (!db) {
      return {
        total: 0,
        hasMore: false,
        ftsAvailable,
        degradedLike: useLikeDegraded,
        indexStatus,
        items: []
      };
    }

    const whereClauses = [];
    const filterBindings = [];

    const srcPlaceholders = effectiveSources.map(() => '?').join(', ');
    whereClauses.push(`d.source IN (${srcPlaceholders})`);
    filterBindings.push(...effectiveSources);

    if (typeof params.workspaceRoot === 'string' && params.workspaceRoot.trim()) {
      const wsInfo = normalizeWorkspaceInfo(params.workspaceRoot);
      if (!wsInfo.path && !wsInfo.hash) {
        return {
          total: 0,
          hasMore: false,
          ftsAvailable,
          degradedLike: useLikeDegraded,
          indexStatus,
          items: []
        };
      }
      whereClauses.push('(d.workspace_hash = ? OR LOWER(d.workspace_path) = LOWER(?))');
      filterBindings.push(wsInfo.hash, wsInfo.path);
    }

    const fromMs = Number(params.fromMs);
    if (params.fromMs !== undefined && params.fromMs !== null && Number.isFinite(fromMs) && fromMs > 0) {
      whereClauses.push('d.ts >= ?');
      filterBindings.push(Math.trunc(fromMs));
    }

    const toMs = Number(params.toMs);
    if (params.toMs !== undefined && params.toMs !== null && Number.isFinite(toMs) && toMs > 0) {
      whereClauses.push('d.ts <= ?');
      filterBindings.push(Math.trunc(toMs));
    }

    const roleFilters = [];
    if (params.onlyErrors === true) roleFilters.push('error');
    if (params.onlyCommands === true) roleFilters.push('command');
    if (roleFilters.length === 1) {
      whereClauses.push('d.role = ?');
      filterBindings.push(roleFilters[0]);
    } else if (roleFilters.length === 2) {
      whereClauses.push("d.role IN ('error', 'command')");
    }

    const resolveSourcePath = buildSourcePathResolver(db, effectiveSources);

    if (!useLikeDegraded) {
      const ftsExpr = `"${query.replace(/"/g, '""')}"`;
      const metaWhere = whereClauses.length > 0 ? `AND ${whereClauses.join(' AND ')}` : '';
      const countSql = `
        SELECT COUNT(*) AS total
        FROM docs_fts
        JOIN search_docs d ON d.id = docs_fts.rowid
        WHERE docs_fts MATCH ?
        ${metaWhere}
      `;
      const countRow = db.prepare(countSql).get(ftsExpr, ...filterBindings);
      const total = Number(countRow?.total || 0);
      if (total === 0) {
        return {
          total: 0,
          hasMore: false,
          ftsAvailable,
          degradedLike: false,
          indexStatus,
          items: []
        };
      }

      const dataSql = `
        SELECT
          d.id, d.source, d.conversation_id, d.turn_index, d.ts,
          d.workspace_path, d.role, d.title, d.body, d.cmd_or_err, d.file_paths,
          snippet(docs_fts, 0, char(1), char(2), '…', 64) AS snip_title,
          snippet(docs_fts, 1, char(1), char(2), '…', 64) AS snip_body,
          snippet(docs_fts, 2, char(1), char(2), '…', 64) AS snip_cmd
        FROM docs_fts
        JOIN search_docs d ON d.id = docs_fts.rowid
        WHERE docs_fts MATCH ?
        ${metaWhere}
        ORDER BY d.ts DESC, d.id DESC
        LIMIT ? OFFSET ?
      `;
      const rows = db.prepare(dataSql).all(ftsExpr, ...filterBindings, limit, offset);
      const items = rows.map((r) => {
        let snippet = '';
        let highlight = [];
        let matchedFieldText = '';
        if (typeof r.snip_body === 'string' && r.snip_body.includes('\u0001')) {
          snippet = r.snip_body;
          matchedFieldText = r.body || '';
          highlight = extractHighlightsFromMarkedSnippet(snippet);
        } else if (typeof r.snip_title === 'string' && r.snip_title.includes('\u0001')) {
          snippet = r.snip_title;
          matchedFieldText = r.title || '';
          highlight = extractHighlightsFromMarkedSnippet(snippet);
        } else if (typeof r.snip_cmd === 'string' && r.snip_cmd.includes('\u0001')) {
          snippet = r.snip_cmd;
          matchedFieldText = r.cmd_or_err || '';
          highlight = extractHighlightsFromMarkedSnippet(snippet);
        } else {
          const fallbackTarget = r.body || r.title || r.cmd_or_err || '';
          const built = buildLocalSnippet(fallbackTarget, query);
          snippet = built.snippet;
          highlight = built.highlight;
          matchedFieldText = fallbackTarget;
        }
        // trigram 分词下 SQLite snippet(..., 64) 上限约 66 字符；超长关键词被截断时按字符偏移重建完整高亮摘要
        if (highlight.length > 0 && matchedFieldText) {
          const plainText = snippet.replace(/[\u0001\u0002]/g, '');
          const matchedSpanLen = highlight.reduce((acc, [s, e]) => acc + Math.max(0, e - s), 0);
          if (matchedSpanLen < query.length && plainText.length > 0) {
            const built = buildLocalSnippet(matchedFieldText, query);
            if (built.highlight.length > 0) {
              snippet = built.snippet;
              highlight = built.highlight;
            }
          }
        }
        return {
          id: Number(r.id),
          source: r.source,
          conversationId: r.conversation_id,
          turnIndex: Number(r.turn_index || 0),
          ts: Number(r.ts || 0),
          workspacePath: r.workspace_path || '',
          role: r.role,
          title: r.title || '',
          snippet,
          highlight,
          body: r.body || '',
          cmdOrErr: r.cmd_or_err || '',
          filePaths: splitFilePathsField(r.file_paths),
          sourcePath: resolveSourcePath(r.source, r.conversation_id)
        };
      });

      return {
        total,
        hasMore: offset + items.length < total,
        ftsAvailable,
        degradedLike: false,
        indexStatus,
        items
      };
    }

    // 降级路径（query.length < 3 或无 FTS5）：参数化 LIKE '%' || ? || '%' ESCAPE '\'，最多 200 行候选窗
    const escapedLike = escapeSqlLikePattern(query);
    const metaWhere = whereClauses.length > 0 ? `${whereClauses.join(' AND ')} AND ` : '';
    const likeSql = `
      SELECT
        d.id, d.source, d.conversation_id, d.turn_index, d.ts,
        d.workspace_path, d.role, d.title, d.body, d.cmd_or_err, d.file_paths
      FROM search_docs d
      WHERE ${metaWhere}(
        d.body LIKE '%' || ? || '%' ESCAPE '\\'
        OR d.title LIKE '%' || ? || '%' ESCAPE '\\'
        OR d.cmd_or_err LIKE '%' || ? || '%' ESCAPE '\\'
      )
      ORDER BY d.ts DESC, d.id DESC
      LIMIT ${LIKE_CANDIDATE_WINDOW}
    `;
    const candidates = db.prepare(likeSql).all(...filterBindings, escapedLike, escapedLike, escapedLike);
    const total = candidates.length;
    const paged = candidates.slice(offset, offset + limit);

    const items = paged.map((r) => {
      const matchRe = new RegExp(escapeRegexChars(query), 'i');
      let targetText = '';
      if (r.body && matchRe.test(r.body)) targetText = r.body;
      else if (r.title && matchRe.test(r.title)) targetText = r.title;
      else if (r.cmd_or_err && matchRe.test(r.cmd_or_err)) targetText = r.cmd_or_err;
      else targetText = r.body || r.title || r.cmd_or_err || '';

      const { snippet, highlight } = buildLocalSnippet(targetText, query);
      return {
        id: Number(r.id),
        source: r.source,
        conversationId: r.conversation_id,
        turnIndex: Number(r.turn_index || 0),
        ts: Number(r.ts || 0),
        workspacePath: r.workspace_path || '',
        role: r.role,
        title: r.title || '',
        snippet,
        highlight,
        body: r.body || '',
        cmdOrErr: r.cmd_or_err || '',
        filePaths: splitFilePathsField(r.file_paths),
        sourcePath: resolveSourcePath(r.source, r.conversation_id)
      };
    });

    return {
      total,
      hasMore: offset + items.length < total,
      ftsAvailable,
      degradedLike: true,
      indexStatus,
      items
    };
  } catch (err) {
    if (err?.code === 'INVALID_PARAMS') throw err;
    return {
      total: 0,
      hasMore: false,
      ftsAvailable,
      degradedLike: useLikeDegraded,
      indexStatus,
      items: []
    };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 启动跨端全文检索后台增量索引调度器（延迟启动、冷启动连续追赶、追平后按周期巡检与日裁剪）
 */
export function startSessionSearchIndexer({
  dataDir,
  appDataDir,
  claudeProjectsDir,
  getSettings,
  initialDelayMs = 60000,
  intervalMs = 5 * 60 * 1000,
  catchupDelayMs = 1000,
  maxFiles = DEFAULT_MAX_FILES_PER_BATCH,
  maxReadBytes = DEFAULT_MAX_READ_BYTES_PER_BATCH,
  cpuBudgetMs = DEFAULT_CPU_BUDGET_MS,
  onUpdate
} = {}) {
  let stopped = false;
  let inFlight = null;
  let indexingActive = false;
  let rerunRequested = false;
  let timer = null;

  const safeIntervalMs = Math.max(10, Number.isFinite(Number(intervalMs)) ? Number(intervalMs) : 5 * 60 * 1000);
  const safeCatchupMs = Math.max(0, Number.isFinite(Number(catchupDelayMs)) ? Number(catchupDelayMs) : 1000);
  const safeInitialMs = Math.max(0, Number.isFinite(Number(initialDelayMs)) ? Number(initialDelayMs) : 60000);

  function clearScheduledTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function scheduleNext(delayMs) {
    if (stopped) return;
    clearScheduledTimer();
    timer = setTimeout(() => {
      timer = null;
      if (!stopped) {
        void runOnce();
      }
    }, Math.max(0, delayMs));
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
  }

  function readSearchPolicy() {
    if (typeof getSettings !== 'function') {
      return { enabled: true, indexClaudeHistory: false };
    }
    try {
      const s = getSettings();
      if (!s || typeof s !== 'object') {
        return { enabled: true, indexClaudeHistory: false };
      }
      if (s.enabled === false) {
        return { enabled: false, indexClaudeHistory: false };
      }
      const insightsCfg = s.modules?.insights ?? s.insights ?? {};
      if (insightsCfg.enabled === false) {
        return { enabled: false, indexClaudeHistory: false };
      }
      if (insightsCfg.search?.enabled === false) {
        return { enabled: false, indexClaudeHistory: false };
      }
      return {
        enabled: true,
        indexClaudeHistory: Boolean(insightsCfg.search?.indexClaudeHistory === true)
      };
    } catch {
      return { enabled: true, indexClaudeHistory: false };
    }
  }

  function runOnce() {
    if (stopped) {
      return Promise.resolve({ ok: false, skipped: true, reason: 'stopped', hasMoreWork: false });
    }
    if (inFlight) {
      return inFlight;
    }

    const policy = readSearchPolicy();
    if (!policy.enabled) {
      scheduleNext(safeIntervalMs);
      return Promise.resolve({
        ok: true,
        skipped: true,
        reason: 'disabled',
        indexedDocs: 0,
        scannedFiles: 0,
        hasMoreWork: false
      });
    }

    clearScheduledTimer();
    indexingActive = true;
    let nextDelay = safeIntervalMs;

    inFlight = Promise.resolve()
      .then(() =>
        indexSessionsBatch({
          dataDir,
          appDataDir,
          claudeProjectsDir,
          indexClaudeHistory: policy.indexClaudeHistory,
          maxFiles,
          maxReadBytes,
          cpuBudgetMs,
          shouldStop: () => stopped || !readSearchPolicy().enabled
        })
      )
      .then((res) => {
        if (!stopped && readSearchPolicy().enabled && res?.ok) {
          if (res.hasMoreWork) {
            nextDelay = safeCatchupMs;
          } else {
            nextDelay = safeIntervalMs;
            try {
              pruneSearchFtsDb({ dataDir, appDataDir });
            } catch {
              // 每日裁剪保持 Fail-Open
            }
          }
          if (typeof onUpdate === 'function') {
            try {
              onUpdate(res);
            } catch {
              // 忽略上层回调异常
            }
          }
        }
        return res;
      })
      .catch((err) => ({
        ok: false,
        ftsAvailable: false,
        scannedFiles: 0,
        readBytes: 0,
        indexedDocs: 0,
        hasMoreWork: false,
        errors: [err?.message || String(err)],
        rebuiltFromCorruption: false,
        elapsedMs: 0,
        lastIndexMs: 0
      }))
      .finally(() => {
        indexingActive = false;
        inFlight = null;
        if (!stopped) {
          if (rerunRequested) {
            rerunRequested = false;
            scheduleNext(0);
          } else {
            scheduleNext(nextDelay);
          }
        }
      });

    return inFlight;
  }

  function triggerNow() {
    if (stopped) {
      return Promise.resolve({ ok: false, skipped: true, reason: 'stopped', hasMoreWork: false });
    }
    clearScheduledTimer();
    if (inFlight) {
      rerunRequested = true;
      return inFlight;
    }
    return runOnce();
  }

  async function stop() {
    stopped = true;
    rerunRequested = false;
    clearScheduledTimer();
    if (inFlight) {
      try {
        await inFlight;
      } catch {
        // 忽略在途批次异常，保持停机 Fail-Open
      }
    }
  }

  function isIndexing() {
    return indexingActive;
  }

  if (safeInitialMs > 0) {
    scheduleNext(safeInitialMs);
  } else {
    void runOnce();
  }

  return {
    stop,
    triggerNow,
    isIndexing
  };
}
