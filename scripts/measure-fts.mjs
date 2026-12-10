/**
 * 天工（TianGong）v0.22.0 W0 实测门禁与 FTS5 基准验证脚本（仅开发期使用，不参与分发）
 * - 支持 --self-test（确定性单元与反向门禁测试，不扫描真实语料）
 * - 支持 --simulate-no-fts（验证无 FTS5 环境返回明确中文错误并以非零退出码退出）
 * - 支持 --report（全量只读扫描本机 Antigravity + Claude 语料，采集体积、首建耗时与 P50/P95 延迟）
 * 零第三方运行时依赖，严格只读访问历史语料，临时 SQLite 库建于 os.tmpdir() 并在 finally 中清理。
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { cpus, homedir, tmpdir, totalmem } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';

export const MAX_MESSAGE_BYTES = 8 * 1024;
export const MAX_TURN_BYTES = 32 * 1024;
export const MAX_CMD_OR_ERR_BYTES = 4 * 1024;
export const MAX_FILE_PATHS_BYTES = 2 * 1024;

export const BUDGET_FILES_PER_ROUND = 20;
export const BUDGET_BYTES_PER_ROUND = 64 * 1024 * 1024;
export const BUDGET_CPU_MS_PER_ROUND = 750;
export const BUDGET_INTERVAL_MINUTES = 5;

export const ACCEPT_MAX_INDEX_BYTES = 500 * 1024 * 1024;
export const ACCEPT_MAX_P95_MS = 500;
export const ACCEPT_MAX_BUILD_MS = 30 * 60 * 1000;

const READ_CHUNK_BYTES = 256 * 1024;
const MAX_JSONL_LINE_BYTES = 16 * 1024 * 1024;
const DEFAULT_LIMIT = 30;
const MIN_QUERIES_PER_LEN = 30;
const QUERIES_PER_LEN = 36;

const ERROR_SIGNAL_RE = /(error|exception|失败|failed|errno|exit code [1-9]|non-zero)/i;
const EXIT_ZERO_RE = /Command exited with code 0\b/i;
const FILE_READ_DUMP_RE = /^Showing lines \d+-\d+ of \d+/m;
const AG_WANT_TYPE_RE = /"type"\s*:\s*"(?:USER_INPUT|PLANNER_RESPONSE|GENERIC|ERROR_MESSAGE)"/;
const CLAUDE_WANT_TYPE_RE = /"type"\s*:\s*"(?:user|assistant|custom-title)"/;

const BIDI_AND_NUL_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\u0000]/g;
const PEM_BLOCK_RE = /-----BEGIN ((?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY)-----(?:(?!-----BEGIN )[\s\S])*?-----END \1-----/g;
const PEM_HEADER_RE = /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED )?PRIVATE KEY-----/g;
const GH_TOKEN_RE = /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{20,}(?![A-Za-z0-9_])/g;
const GH_PAT_RE = /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{30,}(?![A-Za-z0-9_])/g;
const GOOGLE_KEY_RE = /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35,}(?![A-Za-z0-9_-])/g;
const SK_KEY_RE = /(?<![A-Za-z0-9_-])sk-(?:proj-|svcacct-)?[A-Za-z0-9]{24,}(?![A-Za-z0-9_-])/g;
const SK_ANT_KEY_RE = /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/g;
const CONVERSATION_URI_RE = /conversation:\/\/[0-9a-f-]{8,}/gi;
const DATA_URI_BASE64_RE = /data:[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;[^;\s,]+)*;base64,[A-Za-z0-9+/=_-]+/gi;
const LONG_BASE64_RE = /(?<![A-Za-z0-9+/=])[A-Za-z0-9+/]{256,}={0,2}(?![A-Za-z0-9+/=])/g;

const COMMON_DEV_QUERIES = Object.freeze({
  3: [
    'npm', 'git', 'sql', 'tsx', 'mjs', 'api', 'rpc', 'wal', 'fts',
    'mcp', 'css', 'err', 'src', 'log', 'run', 'bug', 'dom', 'cmd',
    '数据库', '索引器', '工作区', '子代理', '控制台', '上下文', '版本号', '热更新', '检查点',
    '默认值', '服务端', '客户端', '时间戳', '初始化', '白名单', '命令行', '构建中', '配置项'
  ],
  6: [
    'sqlite', 'import', 'export', 'return', 'window', 'config', 'status', 'search', 'stream',
    'schema', 'pragma', 'helper', 'server', 'client', 'module', 'script', 'buffer', 'offset',
    '全文检索测试', '单元测试通过', '配置文件读取', '事务提交成功', '参数校验失败', '数据库初始化',
    '工作区路径名', '上下文缓存掉', '服务端启动中', '增量扫描完成', '索引构建完成', '错误处理逻辑',
    '环境变量配置', '只读连接模式', '触发器已创建', '性能基准测试', '脱敏规则校验', '进程树守护中'
  ],
  12: [
    'DatabaseSync', 'journal_mode', 'busy_timeout', 'package.json', 'node_modules', 'console.log(',
    'PLANNER_RESP', 'createServer', 'readFileSync', 'addEventList', 'localStorage', 'document.get',
    'querySelecto', 'process.exit', 'JSON.parse(t', 'writeFileSyn', 'child_proces', 'ErrorMessage',
    '天工全文检索性能基准测试', '跨会话全文检索索引构建中', '单次查询延迟百分位统计中',
    '触发器自动同步更新索引表', '按字节长度安全截断不拆分', '只读扫描历史会话记录文件',
    '增量更新字节偏移位置记录', '构建与单元测试全部通过了', '参数化查询防止注入风险点',
    '脱敏替换敏感凭据与私钥块', '控制面板界面状态同步更新', '工作区目录规范化处理逻辑',
    '临时测试库执行完毕后清理', '本地开发服务器进程守护中', '缓存重建原因诊断分析报告',
    '单轮汇总上限控制测试文本', '命令行参数解析与校验逻辑', '静态卫生检查零违规通过了'
  ]
});

function createStatsBucket() {
  return {
    truncation: {
      message: 0,
      turn: 0,
      cmdOrErr: 0,
      filePaths: 0
    },
    redactions: {
      secrets: 0,
      binary: 0
    },
    counts: {
      agFiles: 0,
      claudeFiles: 0,
      claudeTopFiles: 0,
      claudeSubagentFiles: 0,
      rawBytes: 0,
      agRawBytes: 0,
      claudeRawBytes: 0,
      docsTotal: 0,
      docsBySource: { antigravity: 0, claude: 0 },
      docsByClaudeTier: { main: 0, subagent: 0 },
      docsByRole: { user: 0, assistant: 0, command: 0, error: 0 },
      payloadBytesBySource: { antigravity: 0, claude: 0 },
      payloadBytesByClaudeTier: { main: 0, subagent: 0 },
      payloadBytesByRole: { user: 0, assistant: 0, command: 0, error: 0 }
    }
  };
}

/**
 * 删除临时 SQLite 库及其 WAL/SHM 伴生文件
 */
export function cleanupTempDbFiles(dbPath) {
  if (!dbPath) return;
  for (const target of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      if (existsSync(target)) {
        rmSync(target, { force: true });
      }
    } catch {
      // 忽略清理瞬态锁错误
    }
  }
}

/**
 * 在临时目录下创建唯一文件路径，确保调用方在 finally 中删除
 */
function makeTempDbPath(prefix, baseDir = tmpdir()) {
  mkdirSync(baseDir, { recursive: true });
  const suffix = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  return join(baseDir, `${prefix}-${suffix}.db`);
}

/**
 * 过滤二进制、长 base64 块及敏感凭据，统一替换为 [binary] 与 [secret]
 */
export function sanitizeIndexText(raw, stats = null) {
  if (typeof raw !== 'string' || !raw) return '';
  let text = raw.replace(BIDI_AND_NUL_RE, '');

  const replaceSecret = (re) => {
    text = text.replace(re, () => {
      if (stats) stats.redactions.secrets += 1;
      return '[secret]';
    });
  };
  replaceSecret(PEM_BLOCK_RE);
  replaceSecret(PEM_HEADER_RE);
  replaceSecret(GH_TOKEN_RE);
  replaceSecret(GH_PAT_RE);
  replaceSecret(GOOGLE_KEY_RE);
  replaceSecret(SK_KEY_RE);
  replaceSecret(SK_ANT_KEY_RE);
  replaceSecret(CONVERSATION_URI_RE);

  const replaceBinary = (re) => {
    text = text.replace(re, () => {
      if (stats) stats.redactions.binary += 1;
      return '[binary]';
    });
  };
  replaceBinary(DATA_URI_BASE64_RE);
  replaceBinary(LONG_BASE64_RE);

  return text.trim();
}

function isHighSurrogate(code) {
  return code >= 0xD800 && code <= 0xDBFF;
}

function isLowSurrogate(code) {
  return code >= 0xDC00 && code <= 0xDFFF;
}

/**
 * 按 UTF-8 字节上限从头部安全截断，绝不劈开 UTF-16 代理对，超长附省略号
 */
export function truncateUtf8Head(rawText, maxBytes) {
  const text = typeof rawText === 'string' ? rawText : String(rawText ?? '');
  if (!text) return { text: '', truncated: false };
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false };
  }
  const ellipsisBytes = 3; // '…' 的 UTF-8 长度为 3 字节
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
 * 按 UTF-8 字节上限从尾部安全截断（用于保留报错日志尾部），绝不劈开代理对，超长前置省略号
 */
export function truncateUtf8Tail(rawText, maxBytes) {
  const text = typeof rawText === 'string' ? rawText : String(rawText ?? '');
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
 * 探测当前 Node 内置 SQLite 是否支持 FTS5 trigram 中文子串检索
 */
export function probeFts5Trigram({ simulateNoFts = false, tempDir = tmpdir() } = {}) {
  const probeDbPath = makeTempDbPath('tiangong-fts-probe', tempDir);
  let db = null;
  try {
    if (simulateNoFts) {
      throw new Error('模拟无 FTS5 环境：no such module: fts5');
    }
    db = new DatabaseSync(probeDbPath);
    db.exec('PRAGMA busy_timeout = 3000;');
    db.exec("CREATE VIRTUAL TABLE t USING fts5(x, tokenize='trigram');");
    const insertStmt = db.prepare('INSERT INTO t(x) VALUES (?)');
    insertStmt.run('天工跨会话全文检索性能基准探测样本');
    insertStmt.run('TianGong cross session trigram search probe');

    const zhRows = db.prepare('SELECT x FROM t WHERE t MATCH ?').all('"天工跨"');
    const enRows = db.prepare('SELECT x FROM t WHERE t MATCH ?').all('"tri"');
    if (zhRows.length < 1 || enRows.length < 1) {
      return {
        ftsAvailable: false,
        error: 'FTS5 trigram 探测未返回预期的中英文 3 字符子串命中结果'
      };
    }
    return { ftsAvailable: true, error: '' };
  } catch (err) {
    return {
      ftsAvailable: false,
      error: `当前环境不支持 FTS5 trigram 子串索引：${err?.message || String(err)}`
    };
  } finally {
    try { db?.close(); } catch { /* noop */ }
    cleanupTempDbFiles(probeDbPath);
  }
}

/**
 * 按 §2.1-§2.2 规范打开并初始化 search-fts 测试库
 */
export function openSearchFtsDb(dbPath, { ftsAvailable = true } = {}) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const isNew = !existsSync(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    // 严格复用 quota-store.mjs 的 Pragma 顺序：先设 busy_timeout，再设新建库 auto_vacuum 与 WAL 参数
    db.exec('PRAGMA busy_timeout = 3000;');
    if (isNew) {
      db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    }
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA temp_store = MEMORY;');
    db.exec('PRAGMA cache_size = -4000;');
    db.exec('PRAGMA wal_autocheckpoint = 200;');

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

    if (ftsAvailable) {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
          title, body, cmd_or_err,
          content='search_docs', content_rowid='id',
          tokenize='trigram'
        );

        CREATE TRIGGER IF NOT EXISTS docs_ai AFTER INSERT ON search_docs BEGIN
          INSERT INTO docs_fts(rowid, title, body, cmd_or_err) VALUES (new.id, new.title, new.body, new.cmd_or_err);
        END;
        CREATE TRIGGER IF NOT EXISTS docs_ad AFTER DELETE ON search_docs BEGIN
          INSERT INTO docs_fts(docs_fts, rowid, title, body, cmd_or_err) VALUES ('delete', old.id, old.title, old.body, old.cmd_or_err);
        END;
        CREATE TRIGGER IF NOT EXISTS docs_au AFTER UPDATE ON search_docs BEGIN
          INSERT INTO docs_fts(docs_fts, rowid, title, body, cmd_or_err) VALUES ('delete', old.id, old.title, old.body, old.cmd_or_err);
          INSERT INTO docs_fts(rowid, title, body, cmd_or_err) VALUES (new.id, new.title, new.body, new.cmd_or_err);
        END;
      `);
    }

    const metaStmt = db.prepare('INSERT OR REPLACE INTO schema_meta (key, value) VALUES (?, ?)');
    metaStmt.run('schema_version', '1');
    metaStmt.run('fts_available', ftsAvailable ? '1' : '0');
    metaStmt.run('last_index_ms', String(Date.now()));
    metaStmt.run('last_prune_ms', '0');

    return db;
  } catch (err) {
    try { db.close(); } catch { /* noop */ }
    throw err;
  }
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

function normalizeWorkspacePath(rawCwd) {
  const s = typeof rawCwd === 'string' ? rawCwd.trim().replace(/\\/g, '/').replace(/\/+$/, '') : '';
  if (!s) return { path: '', hash: '' };
  const norm = /^[A-Za-z]:/.test(s) ? s[0].toLowerCase() + s.slice(1) : s;
  const hash = createHash('sha256').update(norm.toLowerCase(), 'utf8').digest('hex').slice(0, 16);
  return { path: norm, hash };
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
 * 会话级文档构建器：统一执行敏感信息脱敏、二进制剔除、四项截断上限与 turn_index/part 分配
 */
export function createTurnDocAccumulator({
  source,
  conversationId,
  workspacePath = '',
  workspaceHash = '',
  title = '',
  indexedMs = Date.now(),
  stats = createStatsBucket()
}) {
  let turnIndex = 0;
  let part = 0;
  let turnBodyUsedBytes = 0;
  let turnBodyTruncated = false;
  let pendingPaths = [];
  let seenPathsInTurn = new Set();
  let wsPath = workspacePath;
  let wsHash = workspaceHash;
  let sessionTitle = sanitizeIndexText(title, stats).slice(0, 200);
  const docs = [];

  const updateWorkspace = (rawCwd) => {
    if (wsPath) return;
    const norm = normalizeWorkspacePath(rawCwd);
    if (norm.path) {
      wsPath = norm.path;
      wsHash = norm.hash;
    }
  };

  const setTitle = (rawTitle) => {
    const clean = sanitizeIndexText(rawTitle, stats);
    if (clean) sessionTitle = clean.slice(0, 200);
  };

  const addFilePaths = (paths) => {
    if (!Array.isArray(paths) || paths.length === 0) return;
    for (const rawPath of paths) {
      const clean = sanitizeIndexText(String(rawPath || '').replace(/\\/g, '/'), stats);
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
    const res = truncateUtf8Head(joined, MAX_FILE_PATHS_BYTES);
    if (res.truncated) stats.truncation.filePaths += 1;
    return res.text;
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
    turnBodyTruncated = false;
    pendingPaths = [];
    seenPathsInTurn = new Set();
  };

  const addMessage = (role, rawText, ts = 0, extraPaths = []) => {
    const clean = sanitizeIndexText(rawText, stats);
    if (!clean && extraPaths.length === 0 && pendingPaths.length === 0) return;
    if (!clean) {
      addFilePaths(extraPaths);
      return;
    }

    const msgRes = truncateUtf8Head(clean, MAX_MESSAGE_BYTES);
    if (msgRes.truncated) {
      stats.truncation.message += 1;
    }

    let finalBody = msgRes.text;
    const remaining = MAX_TURN_BYTES - turnBodyUsedBytes;
    if (remaining <= 3) {
      if (!turnBodyTruncated) {
        stats.truncation.turn += 1;
        turnBodyTruncated = true;
      }
      addFilePaths(extraPaths);
      return;
    }

    const msgBytes = Buffer.byteLength(finalBody, 'utf8');
    if (msgBytes > remaining) {
      const turnRes = truncateUtf8Head(finalBody, remaining);
      finalBody = turnRes.text;
      if (!turnBodyTruncated) {
        stats.truncation.turn += 1;
        turnBodyTruncated = true;
      }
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
    const clean = sanitizeIndexText(rawText, stats);
    if (!clean) {
      addFilePaths(extraPaths);
      return;
    }
    const res = isTail
      ? truncateUtf8Tail(clean, MAX_CMD_OR_ERR_BYTES)
      : truncateUtf8Head(clean, MAX_CMD_OR_ERR_BYTES);
    if (res.truncated) {
      stats.truncation.cmdOrErr += 1;
    }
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
      cmd_or_err: res.text,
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
    return docs;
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

/**
 * 从 Antigravity transcript.jsonl 条目流中提取结构化检索文档
 */
export function extractDocsFromAntigravityEntries(
  entries,
  { conversationId, fallbackTs = 0, indexedMs = Date.now(), stats = createStatsBucket() }
) {
  const acc = createTurnDocAccumulator({
    source: 'antigravity',
    conversationId,
    indexedMs,
    stats
  });
  let lastTs = fallbackTs;

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const typeUpper = String(entry.type || '').trim().toUpperCase();
    const ts = parseEntryTsMs(entry, lastTs || fallbackTs);
    if (ts > 0) lastTs = ts;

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
      // 跳过 entry.thinking，仅索引助手正文 content、tool_calls 命令与文件路径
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

/**
 * 从 Claude JSONL 条目流中提取结构化检索文档
 */
export function extractDocsFromClaudeEntries(
  entries,
  { conversationId, fallbackTs = 0, indexedMs = Date.now(), stats = createStatsBucket(), explicitErrorsOnly = true }
) {
  const acc = createTurnDocAccumulator({
    source: 'claude',
    conversationId,
    indexedMs,
    stats
  });
  let lastTs = fallbackTs;

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const recType = entry.type;
    if (recType === 'custom-title') {
      if (typeof entry.customTitle === 'string' && entry.customTitle.trim()) {
        acc.setTitle(entry.customTitle);
      }
      continue;
    }
    if (recType !== 'user' && recType !== 'assistant') {
      continue;
    }

    if (typeof entry.cwd === 'string' && entry.cwd.trim()) {
      acc.updateWorkspace(entry.cwd);
    }

    const ts = parseEntryTsMs(entry, lastTs || fallbackTs);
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
        } else if (block.type === 'tool_result') {
          let trText = '';
          if (typeof block.content === 'string') {
            trText = block.content;
          } else if (Array.isArray(block.content)) {
            trText = block.content
              .filter((sub) => sub && sub.type === 'text' && typeof sub.text === 'string')
              .map((sub) => sub.text)
              .join('\n');
          }
          const isMatchedErr = explicitErrorsOnly
            ? block.is_error === true
            : (block.is_error === true || ERROR_SIGNAL_RE.test(trText));
          if (trText.trim() && isMatchedErr) {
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
 * 固定分块流式只读扫描 JSONL 文件，绝不一次性整读大文件，支持前缀类型预过滤跳过非正文巨型行
 */
function streamJsonlEntries(filePath, wantLineRe) {
  const entries = [];
  let fd = null;
  try {
    fd = openSync(filePath, 'r');
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) {
      return { entries, size: 0, mtimeMs: Math.floor(st.mtimeMs || 0) };
    }

    const readBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let pendingChunks = [];
    let pendingBytes = 0;
    let droppingOversized = false;
    let offset = 0;

    const handleLineBuf = (lineBuf) => {
      if (lineBuf.length === 0) return;
      const lineStr = lineBuf.toString('utf8').trim();
      if (!lineStr) return;
      if (wantLineRe && !wantLineRe.test(lineStr)) return;
      try {
        const parsed = JSON.parse(lineStr);
        if (parsed && typeof parsed === 'object') {
          entries.push(parsed);
        }
      } catch {
        // Fail-Open：单行 JSON 损坏跳过
      }
    };

    while (true) {
      const bytesRead = readSync(fd, readBuf, 0, READ_CHUNK_BYTES, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;

      let sliceStart = 0;
      for (let i = 0; i < bytesRead; i += 1) {
        if (readBuf[i] === 0x0a) {
          const part = readBuf.subarray(sliceStart, i);
          sliceStart = i + 1;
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
    }

    if (!droppingOversized && pendingChunks.length > 0) {
      handleLineBuf(Buffer.concat(pendingChunks));
    }

    return { entries, size: st.size, mtimeMs: Math.floor(st.mtimeMs || 0) };
  } catch {
    return { entries: [], size: 0, mtimeMs: 0 };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

/**
 * 从指定根目录扫描 Antigravity 与 Claude 历史语料（纯只读），并标注 Claude 子代理文件
 */
export function discoverCorpusFilesFromDirs({ agBrainDir, claudeProjectsDir }) {
  const files = [];

  if (agBrainDir && existsSync(agBrainDir)) {
    const dirEntries = readdirSync(agBrainDir, { withFileTypes: true })
      .filter((ent) => ent.isDirectory())
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of dirEntries) {
      const tp = join(agBrainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
      if (existsSync(tp)) {
        try {
          const st = statSync(tp);
          if (st.isFile()) {
            files.push({
              source: 'antigravity',
              path: tp,
              conversationId: ent.name,
              size: st.size,
              mtimeMs: Math.floor(st.mtimeMs || 0),
              isSubagent: false
            });
          }
        } catch {
          // 跳过不可访问文件
        }
      }
    }
  }

  const walkClaude = (dir) => {
    let ents;
    try {
      ents = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const ent of ents) {
      const fullPath = join(dir, ent.name);
      if (ent.isDirectory()) {
        walkClaude(fullPath);
      } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
        try {
          const st = statSync(fullPath);
          if (st.isFile()) {
            const rel = relative(claudeProjectsDir, fullPath).replace(/\\/g, '/').replace(/\.jsonl$/i, '');
            const isSubagent = /(?:^|\/)subagents(?:\/|$)/i.test(rel);
            files.push({
              source: 'claude',
              path: fullPath,
              conversationId: rel || basename(fullPath, '.jsonl'),
              size: st.size,
              mtimeMs: Math.floor(st.mtimeMs || 0),
              isSubagent
            });
          }
        } catch {
          // 跳过不可访问文件
        }
      }
    }
  };
  if (claudeProjectsDir && existsSync(claudeProjectsDir)) {
    walkClaude(claudeProjectsDir);
  }

  return files;
}

export const VALID_SOURCE_SCOPES = new Set(['no-subagents', 'all', 'antigravity', 'claude', 'claude-main']);

/**
 * 按数据源范围过滤语料文件（默认 no-subagents 跳过 Claude subagents/ 目录）
 */
export function filterCorpusFilesByScope(allFiles, sourceScope = 'no-subagents') {
  if (!VALID_SOURCE_SCOPES.has(sourceScope)) {
    throw new Error(`无效的数据源范围 "${String(sourceScope)}"，合法值：${[...VALID_SOURCE_SCOPES].join(' | ')}`);
  }
  return allFiles.filter((f) => {
    if (sourceScope === 'antigravity') return f.source === 'antigravity';
    if (sourceScope === 'claude-main') return f.source === 'claude' && !f.isSubagent;
    if (sourceScope === 'no-subagents') return f.source === 'antigravity' || !f.isSubagent;
    if (sourceScope === 'claude') return f.source === 'claude';
    return true;
  });
}

/**
 * 发现本机只读 Antigravity 与 Claude 历史语料路径清单
 */
function discoverLocalCorpusFiles() {
  const home = homedir();
  return discoverCorpusFilesFromDirs({
    agBrainDir: join(home, '.gemini', 'antigravity', 'brain'),
    claudeProjectsDir: join(home, '.claude', 'projects')
  });
}

/**
 * 采集脱敏后的机器配置信息（不含任何个人路径、序列号或用户名）
 */
function collectSanitizedMachineSpec() {
  const cpuList = cpus();
  const cpuModel = (cpuList[0]?.model || 'Unknown CPU').replace(/\s+/g, ' ').trim();
  const cpuCores = cpuList.length || 0;
  const memGb = Number((totalmem() / (1024 ** 3)).toFixed(1));

  let diskType = 'Unknown';
  if (process.platform === 'win32') {
    try {
      const raw = execFileSync(
        'powershell',
        ['-NoProfile', '-Command', 'Get-PhysicalDisk | Select-Object MediaType,BusType | ConvertTo-Json -Compress'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }
      ).trim();
      if (raw) {
        const parsed = JSON.parse(raw);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        const labels = new Set();
        for (const d of list) {
          const bus = String(d?.BusType || '').trim();
          const media = String(d?.MediaType || '').trim();
          if (bus && media && bus !== 'Unspecified' && media !== 'Unspecified') {
            labels.add(`${bus} ${media}`);
          } else if (media && media !== 'Unspecified') {
            labels.add(media);
          } else if (bus) {
            labels.add(bus);
          }
        }
        if (labels.size > 0) diskType = [...labels].join(' / ');
      }
    } catch {
      diskType = 'SSD/HDD (未知)';
    }
  } else if (process.platform === 'darwin') {
    diskType = 'APFS SSD';
  } else {
    diskType = 'Linux Block Storage';
  }

  return {
    platform: `${process.platform}/${process.arch}`,
    nodeVersion: process.version,
    cpuModel,
    cpuCores,
    memGb,
    diskType
  };
}

function getFileSizeSafe(filePath) {
  try {
    return statSync(filePath).size;
  } catch {
    return 0;
  }
}

function computePercentile(sortedNums, p) {
  if (!sortedNums.length) return 0;
  const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.ceil((p / 100) * sortedNums.length) - 1));
  return sortedNums[idx];
}

function isCleanSearchTerm(term, expectedLen) {
  if (!term || term.length !== expectedLen) return false;
  if (/[\x00-\x1f\x7f"'`\\]/.test(term)) return false;
  if (/\s/.test(term)) return false;
  if (term.includes('[secret]') || term.includes('[binary]')) return false;
  for (let i = 0; i < term.length; i += 1) {
    const code = term.charCodeAt(i);
    if (isHighSurrogate(code) || isLowSurrogate(code)) return false;
  }
  return true;
}

/**
 * 从临时库内抽取真实存在的 3/6/12 字符中英文命中词，并与常见开发词组合，不外泄原词
 */
function buildBenchmarkQuerySets(db) {
  const sampleRows = db.prepare(`
    SELECT body, cmd_or_err
    FROM search_docs
    WHERE length(body) >= 12 OR length(cmd_or_err) >= 12
    ORDER BY id DESC
    LIMIT 600
  `).all();

  const poolByLen = {
    3: { ascii: new Set(), cjk: new Set() },
    6: { ascii: new Set(), cjk: new Set() },
    12: { ascii: new Set(), cjk: new Set() }
  };

  for (const row of sampleRows) {
    const text = `${row.body || ''} ${row.cmd_or_err || ''}`;
    const asciiTokens = text.match(/[A-Za-z0-9_.-]{3,32}/g) || [];
    for (const tok of asciiTokens) {
      for (const len of [3, 6, 12]) {
        if (poolByLen[len].ascii.size >= 16) continue;
        if (tok.length >= len) {
          const sub = tok.slice(0, len);
          if (isCleanSearchTerm(sub, len) && sub !== 'secret' && sub !== 'binary') {
            poolByLen[len].ascii.add(sub);
          }
        }
      }
    }

    const cjkRuns = text.match(/[\u4E00-\u9FFF]{3,24}/g) || [];
    for (const run of cjkRuns) {
      for (const len of [3, 6, 12]) {
        if (poolByLen[len].cjk.size >= 16) continue;
        if (run.length >= len) {
          const sub = run.slice(0, len);
          if (isCleanSearchTerm(sub, len)) {
            poolByLen[len].cjk.add(sub);
          }
        }
      }
    }
  }

  const sets = {};
  for (const len of [3, 6, 12]) {
    const selected = [];
    const seen = new Set();
    const pushTerm = (t) => {
      if (selected.length >= QUERIES_PER_LEN) return;
      if (!isCleanSearchTerm(t, len) || seen.has(t)) return;
      seen.add(t);
      selected.push(t);
    };

    for (const t of [...poolByLen[len].ascii].slice(0, 9)) pushTerm(t);
    for (const t of [...poolByLen[len].cjk].slice(0, 9)) pushTerm(t);
    for (const t of COMMON_DEV_QUERIES[len]) pushTerm(t);
    for (const t of poolByLen[len].ascii) pushTerm(t);
    for (const t of poolByLen[len].cjk) pushTerm(t);

    if (selected.length < MIN_QUERIES_PER_LEN) {
      throw new Error(`基准查询词数量不足（长度 ${len} 仅 ${selected.length} 条，要求 >= ${MIN_QUERIES_PER_LEN}）`);
    }
    sets[len] = selected;
  }
  return sets;
}

/**
 * 确定性自我验证模式：验证 FTS5 中英文查询、无 FTS5 失败分支及四项截断上限与代理对边界
 */
export function runSelfTest({ tempDir = tmpdir() } = {}) {
  const results = [];

  // 1. 探测真实 FTS5 trigram 中英文子串查询
  const ftsOk = probeFts5Trigram({ simulateNoFts: false, tempDir });
  if (!ftsOk.ftsAvailable) {
    throw new Error(`自测失败：当前环境 FTS5 trigram 探测未通过：${ftsOk.error}`);
  }
  results.push('FTS5 trigram 中英文子串检索探测 PASS');

  // 2. 反向用例 1：模拟无 FTS5 环境返回明确失败
  const ftsFail = probeFts5Trigram({ simulateNoFts: true, tempDir });
  if (ftsFail.ftsAvailable !== false || !ftsFail.error) {
    throw new Error('自测失败：模拟无 FTS5 环境未能返回 ftsAvailable=false 与明确错误信息');
  }
  results.push('反向用例 1（模拟无 FTS5 返回明确失败）PASS');

  // 3. 反向用例 2：构造超出 8KB / 32KB / 4KB / 2KB 的合成样本，验证每项截断合规且计数精确匹配预期
  const suppChar = String.fromCodePoint(0x20000); // 4 字节 UTF-8 增补平面汉字，用于校验不劈开代理对
  const stats = createStatsBucket();
  const fakeSk = ['sk', '-', 'AbCdEf1234567890AbCdEf123456'].join('');
  const fakeGh = ['ghp', '_', 'AbCdEf1234567890AbCdEf12'].join('');
  const fakeAiza = ['AIza', 'SyAbCdEf1234567890AbCdEf1234567890123'].join('');
  const fakeConv = ['conversation://', '12345678-1234-5678-90ab-cdef12345678'].join('');
  const fakePem = ['-----BEGIN ', 'PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0\n-----END ', 'PRIVATE KEY-----'].join('');
  const fakeBase64 = 'A'.repeat(280);

  const over8KB = `单条消息超长样本 ${fakeSk} ${fakeConv} ${suppChar.repeat(2600)}`;
  const chunk7KB = `单轮分片文本_${suppChar.repeat(1750)}`;
  const over4KBCmd = `node scripts/run.mjs ${fakeGh} --arg=${'x'.repeat(4500)}`;
  const over4KBErr = `build log prefix\n${'line\n'.repeat(1000)}Error: synthetic failure at tail ${fakePem}`;
  const manyPaths = Array.from({ length: 80 }, (_, idx) => `/workspace/project/src/module-${idx}/component-file.mjs`);

  const agEntries = [
    { type: 'SYSTEM_MESSAGE', content: 'SHOULD_BE_SKIPPED_SYSTEM', created_at: '2026-01-01T00:00:00Z' },
    { type: 'USER_INPUT', content: over8KB, created_at: '2026-01-01T00:00:01Z' }, // 触发 message = 1
    // 5 条各约 7KB 的助手消息处于同一轮内：前 4 条 ~28KB，第 5 条触发 32KB 单轮汇总截断（turn = 1）
    { type: 'PLANNER_RESPONSE', thinking: 'SHOULD_SKIP_THINKING', content: chunk7KB, created_at: '2026-01-01T00:00:02Z' },
    { type: 'PLANNER_RESPONSE', content: chunk7KB, created_at: '2026-01-01T00:00:03Z' },
    { type: 'PLANNER_RESPONSE', content: chunk7KB, created_at: '2026-01-01T00:00:04Z' },
    { type: 'PLANNER_RESPONSE', content: chunk7KB, created_at: '2026-01-01T00:00:05Z' },
    {
      type: 'PLANNER_RESPONSE',
      content: chunk7KB,
      tool_calls: [{ name: 'run_command', args: { CommandLine: over4KBCmd, paths: manyPaths } }],
      created_at: '2026-01-01T00:00:06Z'
    },
    { type: 'GENERIC', content: 'Showing lines 1-20 of 100\nconst err = new Error("ignore");', created_at: '2026-01-01T00:00:07Z' },
    { type: 'GENERIC', content: 'Command exited with code 0\nconst failed = false; EXIT_ZERO_SHOULD_SKIP', created_at: '2026-01-01T00:00:07Z' },
    { type: 'GENERIC', error: 'fail', content: over4KBErr, created_at: '2026-01-01T00:00:08Z' }
  ];

  const agDocs = extractDocsFromAntigravityEntries(agEntries, {
    conversationId: 'self-test-ag',
    stats
  });

  // 另测 Claude 提取分支：跳过 isMeta / thinking / image / api-request / 非显式报错 tool_result，提取 custom-title / text / tool_use / 显式报错
  const clEntries = [
    { type: 'api-request-blob', payload: fakeBase64 },
    { type: 'custom-title', customTitle: '合成会话标题', sessionId: 'self-test-cl' },
    { type: 'user', isMeta: true, message: { content: 'META_SHOULD_SKIP' } },
    { type: 'user', message: { content: [{ type: 'text', text: `请排查 ${fakeBase64} 和 ${fakeAiza} 中的问题` }] } },
    {
      type: 'assistant',
      message: {
        content: [
          { type: 'thinking', thinking: 'SECRET_THINKING_SKIP' },
          { type: 'image', source: { data: fakeBase64 } },
          { type: 'text', text: '正在执行检查。' },
          { type: 'tool_use', name: 'Bash', input: { command: 'npm test', file_path: 'src/index.mjs' } }
        ]
      }
    },
    {
      type: 'user',
      message: {
        content: [
          { type: 'tool_result', is_error: false, content: 'const err = new Error("CLAUDE_NON_ERROR_TOOL_RESULT_SKIP");' },
          { type: 'tool_result', is_error: true, content: 'Error: synthetic claude tool failure' }
        ]
      }
    }
  ];
  const clDocs = extractDocsFromClaudeEntries(clEntries, {
    conversationId: 'self-test-cl',
    stats,
    explicitErrorsOnly: true
  });
  if (!clDocs.some((d) => d.role === 'error' && d.cmd_or_err.includes('synthetic claude tool failure'))) {
    throw new Error('自测失败：explicitErrorsOnly 模式未保留 is_error===true 的 Claude tool_result 报错');
  }
  const clHeuristicDocs = extractDocsFromClaudeEntries(clEntries, {
    conversationId: 'self-test-cl-heuristic',
    explicitErrorsOnly: false
  });
  if (!clHeuristicDocs.some((d) => d.cmd_or_err.includes('CLAUDE_NON_ERROR_TOOL_RESULT_SKIP'))) {
    throw new Error('自测失败：--heuristic-errors 对照分支未保留正则命中的非显式 tool_result');
  }

  const allDocs = [...agDocs, ...clDocs];
  const turnBodyBytesMap = new Map();
  for (const d of allDocs) {
    if (d.body.includes('SHOULD_BE_SKIPPED_SYSTEM') || d.body.includes('SHOULD_SKIP_THINKING') ||
        d.body.includes('META_SHOULD_SKIP') || d.body.includes('SECRET_THINKING_SKIP')) {
      throw new Error('自测失败：未跳过 SYSTEM_MESSAGE / thinking / isMeta 噪声');
    }
    if (d.cmd_or_err.includes('ignore') || d.cmd_or_err.includes('EXIT_ZERO_SHOULD_SKIP') ||
        d.cmd_or_err.includes('CLAUDE_NON_ERROR_TOOL_RESULT_SKIP')) {
      throw new Error('自测失败：误索引了 read_file / exit code 0 / 非显式报错 tool_result 输出');
    }
    if (d.body.includes(fakeSk) || d.body.includes(fakeConv) || d.cmd_or_err.includes(fakeGh) || d.cmd_or_err.includes('MIIBVQ')) {
      throw new Error('自测失败：存在未脱敏的敏感凭据或 conversation://');
    }
    if (Buffer.byteLength(d.body, 'utf8') > MAX_MESSAGE_BYTES) {
      throw new Error(`自测失败：单条消息超出 8KB（实际 ${Buffer.byteLength(d.body, 'utf8')} B）`);
    }
    if (Buffer.byteLength(d.cmd_or_err, 'utf8') > MAX_CMD_OR_ERR_BYTES) {
      throw new Error(`自测失败：cmd_or_err 超出 4KB（实际 ${Buffer.byteLength(d.cmd_or_err, 'utf8')} B）`);
    }
    if (Buffer.byteLength(d.file_paths, 'utf8') > MAX_FILE_PATHS_BYTES) {
      throw new Error(`自测失败：file_paths 超出 2KB（实际 ${Buffer.byteLength(d.file_paths, 'utf8')} B）`);
    }
    // 检查 UTF-16 代理对完整性（不得出现孤立代理码元）
    for (const field of [d.body, d.cmd_or_err, d.file_paths]) {
      if (!field.isWellFormed()) {
        throw new Error('自测失败：截断后出现不完整 UTF-16 孤立代理对');
      }
    }
    const tKey = `${d.source}:${d.conversation_id}:${d.turn_index}`;
    turnBodyBytesMap.set(tKey, (turnBodyBytesMap.get(tKey) || 0) + Buffer.byteLength(d.body, 'utf8'));
  }

  for (const [k, bytes] of turnBodyBytesMap.entries()) {
    if (bytes > MAX_TURN_BYTES) {
      throw new Error(`自测失败：单轮汇总超出 32KB（${k}: ${bytes} B）`);
    }
  }

  // 验证所有截断项均带省略号且计数器精确匹配预期（message=1, turn=1, cmdOrErr=2, filePaths=1）
  const agUserDoc = agDocs.find((d) => d.role === 'user');
  const agCmdDoc = agDocs.find((d) => d.role === 'command');
  const agErrDoc = agDocs.find((d) => d.role === 'error');
  const agTurnTruncDoc = agDocs.filter((d) => d.role === 'assistant').slice(-1)[0];
  if (!agUserDoc?.body.endsWith('…') || !agTurnTruncDoc?.body.endsWith('…') ||
      !agCmdDoc?.cmd_or_err.endsWith('…') || !agErrDoc?.cmd_or_err.includes('…') ||
      !agCmdDoc?.file_paths.endsWith('…')) {
    throw new Error('自测失败：截断后的超长字段缺少省略号标记');
  }

  const expectedCounts = { message: 1, turn: 1, cmdOrErr: 2, filePaths: 1 };
  for (const [k, exp] of Object.entries(expectedCounts)) {
    if (stats.truncation[k] !== exp) {
      throw new Error(`自测失败：截断计数器 ${k} 预期 ${exp}，实际 ${stats.truncation[k]}`);
    }
  }
  results.push(`反向用例 2（8KB/32KB/4KB/2KB 截断与代理对安全，计数 ${JSON.stringify(stats.truncation)}）PASS`);

  // 4. 临时库建表、触发器写入、全文检索与清理验证
  const testDbPath = makeTempDbPath('tiangong-selftest', tempDir);
  let db = null;
  try {
    db = openSearchFtsDb(testDbPath, { ftsAvailable: true });
    const ins = db.prepare(`
      INSERT INTO search_docs (
        source, conversation_id, turn_index, part, ts,
        workspace_hash, workspace_path, role, title, body, cmd_or_err, file_paths, indexed_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    db.exec('BEGIN IMMEDIATE;');
    for (const d of allDocs) {
      ins.run(
        d.source, d.conversation_id, d.turn_index, d.part, d.ts,
        d.workspace_hash, d.workspace_path, d.role, d.title, d.body, d.cmd_or_err, d.file_paths, d.indexed_ms
      );
    }
    db.exec('COMMIT;');

    if (!agUserDoc?.body.includes('[secret]') || !agCmdDoc?.cmd_or_err.includes('[secret]') ||
      !agErrDoc?.cmd_or_err.includes('[secret]') || !clDocs.some((d) => d.body.includes('[secret]'))) {
    throw new Error('自测失败：脱敏替换占位符 [secret] 未写入预期文档');
  }
  const hitRows = db.prepare(`
      SELECT d.source, d.role, snippet(docs_fts, 1, char(1), char(2), '…', 12) AS snip
      FROM docs_fts
      JOIN search_docs d ON d.id = docs_fts.rowid
      WHERE docs_fts MATCH ?
      LIMIT 30
    `).all('"合成会"');
    if (hitRows.length < 1 || !allDocs.some((d) => d.body.includes('[binary]'))) {
      throw new Error('自测失败：临时库触发器检索或 [binary] 替换验证未通过');
    }
    results.push(`临时库 Schema/触发器/检索验证（写入 ${allDocs.length} 条文档）PASS`);
  } finally {
    try { db?.close(); } catch { /* noop */ }
    cleanupTempDbFiles(testDbPath);
  }

  // 5. 验证默认 no-subagents 口径跳过 Claude subagents/ 目录，而 all 保留对照
  const fakeClaudeDir = join(tempDir, `tiangong-selftest-claude-${Date.now()}-${process.pid}`);
  try {
    const mainJsonl = join(fakeClaudeDir, 'proj-demo', 'sess-main.jsonl');
    const subJsonl = join(fakeClaudeDir, 'proj-demo', 'sess-main', 'subagents', 'agent-sub.jsonl');
    mkdirSync(dirname(subJsonl), { recursive: true });
    writeFileSync(mainJsonl, '{"type":"user","message":{"content":"hi"}}\n', 'utf8');
    writeFileSync(subJsonl, '{"type":"user","message":{"content":"sub"}}\n', 'utf8');

    const discovered = discoverCorpusFilesFromDirs({ agBrainDir: '', claudeProjectsDir: fakeClaudeDir });
    const noSub = filterCorpusFilesByScope(discovered, 'no-subagents');
    const withSub = filterCorpusFilesByScope(discovered, 'all');
    if (discovered.length !== 2 || noSub.length !== 1 || withSub.length !== 2 ||
        noSub[0].isSubagent !== false || !noSub[0].conversationId.endsWith('sess-main')) {
      throw new Error('自测失败：默认 no-subagents 过滤未能精确跳过 subagents/ 目录');
    }
    let invalidScopeThrew = false;
    try {
      filterCorpusFilesByScope(discovered, 'invalid-scope');
    } catch (err) {
      invalidScopeThrew = err instanceof Error && err.message.includes('无效的数据源范围');
    }
    if (!invalidScopeThrew) {
      throw new Error('自测失败：filterCorpusFilesByScope 未对非法 sourceScope 抛出异常');
    }
    results.push('收紧口径校验（跳过 subagents/ 目录、非法 sourceScope 拦截与仅 is_error===true 报错）PASS');
  } finally {
    rmSync(fakeClaudeDir, { recursive: true, force: true });
  }

  return { ok: true, results, truncation: stats.truncation };
}

function queryDbStatBreakdown(db) {
  let searchDocsBytes = 0;
  let ftsIndexBytes = 0;
  let secondaryIndexBytes = 0;
  let otherBytes = 0;
  try {
    const rows = db.prepare('SELECT name, sum(pgsize) AS bytes FROM dbstat GROUP BY name').all();
    for (const r of rows) {
      const name = String(r.name || '');
      const bytes = Number(r.bytes || 0);
      if (name === 'search_docs') {
        searchDocsBytes += bytes;
      } else if (name.startsWith('docs_fts')) {
        ftsIndexBytes += bytes;
      } else if (name === 'uq_doc' || name.startsWith('idx_doc_')) {
        secondaryIndexBytes += bytes;
      } else {
        otherBytes += bytes;
      }
    }
  } catch {
    // 忽略不支持 dbstat 的旧环境
  }
  return {
    searchDocsMB: Number((searchDocsBytes / 1048576).toFixed(2)),
    ftsIndexMB: Number((ftsIndexBytes / 1048576).toFixed(2)),
    secondaryIndexMB: Number((secondaryIndexBytes / 1048576).toFixed(2)),
    otherMB: Number((otherBytes / 1048576).toFixed(2))
  };
}

/**
 * 全量本机真实语料基准测试模式
 */
export function runReport({ tempDir = tmpdir(), sourceScope = 'no-subagents', explicitErrorsOnly = true } = {}) {
  const ftsProbe = probeFts5Trigram({ simulateNoFts: false, tempDir });
  if (!ftsProbe.ftsAvailable) {
    throw new Error(ftsProbe.error);
  }

  const machine = collectSanitizedMachineSpec();
  const allCorpusFiles = discoverLocalCorpusFiles();
  const corpusFiles = filterCorpusFilesByScope(allCorpusFiles, sourceScope);
  const stats = createStatsBucket();
  for (const f of corpusFiles) {
    if (f.source === 'antigravity') {
      stats.counts.agFiles += 1;
      stats.counts.agRawBytes += f.size;
    } else {
      stats.counts.claudeFiles += 1;
      stats.counts.claudeRawBytes += f.size;
      if (f.isSubagent) stats.counts.claudeSubagentFiles += 1;
      else stats.counts.claudeTopFiles += 1;
    }
    stats.counts.rawBytes += f.size;
  }

  const dbPath = makeTempDbPath('tiangong-fts-bench', tempDir);
  let db = null;
  try {
    db = openSearchFtsDb(dbPath, { ftsAvailable: true });

    const upsertFileStmt = db.prepare(`
      INSERT OR REPLACE INTO search_files (source, path, size, mtime_ms, offset_bytes, updated_ms)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insertDocStmt = db.prepare(`
      INSERT OR REPLACE INTO search_docs (
        source, conversation_id, turn_index, part, ts,
        workspace_hash, workspace_path, role, title, body, cmd_or_err, file_paths, indexed_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const buildStartMs = performance.now();
    let batchFiles = [];
    let batchRawBytes = 0;
    let walPeakBytes = 0;
    let totalSlicesByBudget = 0;
    let sliceFiles = 0;
    let sliceBytes = 0;
    let sliceElapsedMs = 0;

    const flushBatch = () => {
      if (batchFiles.length === 0) return;
      const batchT0 = performance.now();
      const nowMs = Date.now();
      db.exec('BEGIN IMMEDIATE;');
      try {
        for (const item of batchFiles) {
          upsertFileStmt.run(
            item.file.source,
            item.file.conversationId,
            item.size,
            item.mtimeMs,
            item.size,
            nowMs
          );
          for (const d of item.docs) {
            insertDocStmt.run(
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
            const docPayloadBytes =
              Buffer.byteLength(d.title || '', 'utf8') +
              Buffer.byteLength(d.body || '', 'utf8') +
              Buffer.byteLength(d.cmd_or_err || '', 'utf8') +
              Buffer.byteLength(d.file_paths || '', 'utf8');
            stats.counts.docsTotal += 1;
            stats.counts.docsBySource[d.source] += 1;
            stats.counts.payloadBytesBySource[d.source] += docPayloadBytes;
            if (d.source === 'claude') {
              const tierKey = item.file.isSubagent ? 'subagent' : 'main';
              stats.counts.docsByClaudeTier[tierKey] += 1;
              stats.counts.payloadBytesByClaudeTier[tierKey] += docPayloadBytes;
            }
            if (d.role in stats.counts.docsByRole) {
              stats.counts.docsByRole[d.role] += 1;
              stats.counts.payloadBytesByRole[d.role] += docPayloadBytes;
            }
          }
        }
        db.exec('COMMIT;');
      } catch (err) {
        try { db.exec('ROLLBACK;'); } catch { /* noop */ }
        throw err;
      }

      const curWal = getFileSizeSafe(`${dbPath}-wal`);
      if (curWal > walPeakBytes) walPeakBytes = curWal;
      const batchDt = performance.now() - batchT0;

      // 累加 §2.4 20文件 / 64MB / 750ms 切片数
      sliceElapsedMs += itemScanAndCommitMs + batchDt;
      if (sliceFiles >= BUDGET_FILES_PER_ROUND || sliceBytes >= BUDGET_BYTES_PER_ROUND || sliceElapsedMs >= BUDGET_CPU_MS_PER_ROUND) {
        totalSlicesByBudget += Math.max(1, Math.ceil(sliceElapsedMs / BUDGET_CPU_MS_PER_ROUND));
        sliceFiles = 0;
        sliceBytes = 0;
        sliceElapsedMs = 0;
      }
      batchFiles = [];
      batchRawBytes = 0;
      itemScanAndCommitMs = 0;
    };

    let itemScanAndCommitMs = 0;
    const indexedMs = Date.now();

    for (const f of corpusFiles) {
      const fileT0 = performance.now();
      const wantRe = f.source === 'antigravity' ? AG_WANT_TYPE_RE : CLAUDE_WANT_TYPE_RE;
      const { entries, size, mtimeMs } = streamJsonlEntries(f.path, wantRe);
      const docs = f.source === 'antigravity'
        ? extractDocsFromAntigravityEntries(entries, {
            conversationId: f.conversationId,
            fallbackTs: mtimeMs,
            indexedMs,
            stats
          })
        : extractDocsFromClaudeEntries(entries, {
            conversationId: f.conversationId,
            fallbackTs: mtimeMs,
            indexedMs,
            stats,
            explicitErrorsOnly
          });
      const fileDt = performance.now() - fileT0;

      batchFiles.push({ file: f, size, mtimeMs, docs });
      batchRawBytes += size;
      sliceFiles += 1;
      sliceBytes += size;
      itemScanAndCommitMs += fileDt;

      if (batchFiles.length >= BUDGET_FILES_PER_ROUND || batchRawBytes >= BUDGET_BYTES_PER_ROUND) {
        flushBatch();
      }
    }
    flushBatch();
    if (sliceFiles > 0) {
      totalSlicesByBudget += Math.max(1, Math.ceil(sliceElapsedMs / BUDGET_CPU_MS_PER_ROUND));
    }

    const buildElapsedMs = performance.now() - buildStartMs;
    const hotDbBytes = getFileSizeSafe(dbPath);
    const hotWalBytes = getFileSizeSafe(`${dbPath}-wal`);
    walPeakBytes = Math.max(walPeakBytes, hotWalBytes);

    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const postCheckpointDbBytes = getFileSizeSafe(dbPath);
    const postCheckpointWalBytes = getFileSizeSafe(`${dbPath}-wal`);
    const dbstatBreakdown = queryDbStatBreakdown(db);

    const totalSessions = corpusFiles.length || 1;
    const avgPerSessionBytes = postCheckpointDbBytes / totalSessions;
    const hotPeakTotalBytes = hotDbBytes + walPeakBytes;

    // 构造 3 / 6 / 12 字符查询集合并测量延迟
    const querySets = buildBenchmarkQuerySets(db);
    const searchStmt = db.prepare(`
      SELECT d.id, d.source, d.conversation_id, d.turn_index, d.ts, d.role,
             snippet(docs_fts, 1, char(1), char(2), '…', 12) AS snip
      FROM docs_fts
      JOIN search_docs d ON d.id = docs_fts.rowid
      WHERE docs_fts MATCH ?
      LIMIT ${DEFAULT_LIMIT}
    `);

    // 预热 1 次 SQLite 语句编译与页缓存
    searchStmt.all('"npm"');

    const latencyReport = {};
    let maxP95Ms = 0;
    for (const len of [3, 6, 12]) {
      const latencies = [];
      let hitQueries = 0;
      let totalRowsReturned = 0;
      for (const term of querySets[len]) {
        const ftsExpr = `"${term.replace(/"/g, '""')}"`;
        const t0 = performance.now();
        const rows = searchStmt.all(ftsExpr);
        const dt = performance.now() - t0;
        latencies.push(dt);
        if (rows.length > 0) {
          hitQueries += 1;
          totalRowsReturned += rows.length;
        }
      }
      latencies.sort((a, b) => a - b);
      const p50 = computePercentile(latencies, 50);
      const p95 = computePercentile(latencies, 95);
      if (p95 > maxP95Ms) maxP95Ms = p95;
      latencyReport[len] = {
        count: latencies.length,
        hitQueries,
        totalRowsReturned,
        p50Ms: Number(p50.toFixed(2)),
        p95Ms: Number(p95.toFixed(2)),
        maxMs: Number((latencies[latencies.length - 1] || 0).toFixed(2))
      };
    }

    // §2.4 连续后台分片补齐估算（片间 setImmediate 约 0.5ms 调度开销）vs 严格 5 分钟定时器轮次估算
    const continuousBudgetBuildMs = buildElapsedMs + totalSlicesByBudget * 0.5;
    const fiveMinTimerBuildMs = totalSlicesByBudget * BUDGET_INTERVAL_MINUTES * 60 * 1000;

    const passIndexSize = hotPeakTotalBytes <= ACCEPT_MAX_INDEX_BYTES && postCheckpointDbBytes <= ACCEPT_MAX_INDEX_BYTES;
    const passLatency = maxP95Ms <= ACCEPT_MAX_P95_MS;
    const passContinuousBuild = continuousBudgetBuildMs <= ACCEPT_MAX_BUILD_MS;
    const overallPass = passIndexSize && passLatency && passContinuousBuild;

    return {
      ok: true,
      sourceScope,
      explicitErrorsOnly,
      verdict: overallPass ? 'PASS' : 'FAIL',
      checks: {
        indexSize: passIndexSize ? 'PASS' : 'FAIL',
        queryLatencyP95: passLatency ? 'PASS' : 'FAIL',
        continuousBuildTime: passContinuousBuild ? 'PASS' : 'FAIL',
        strictFiveMinTimerBuildMs: fiveMinTimerBuildMs
      },
      machine,
      corpus: {
        agFiles: stats.counts.agFiles,
        claudeFiles: stats.counts.claudeFiles,
        claudeTopFiles: stats.counts.claudeTopFiles,
        claudeSubagentFiles: stats.counts.claudeSubagentFiles,
        totalFiles: corpusFiles.length,
        agRawMB: Number((stats.counts.agRawBytes / 1048576).toFixed(2)),
        claudeRawMB: Number((stats.counts.claudeRawBytes / 1048576).toFixed(2)),
        totalRawMB: Number((stats.counts.rawBytes / 1048576).toFixed(2))
      },
      index: {
        docsTotal: stats.counts.docsTotal,
        docsBySource: stats.counts.docsBySource,
        docsByClaudeTier: stats.counts.docsByClaudeTier,
        docsByRole: stats.counts.docsByRole,
        payloadMBBySource: {
          antigravity: Number((stats.counts.payloadBytesBySource.antigravity / 1048576).toFixed(2)),
          claude: Number((stats.counts.payloadBytesBySource.claude / 1048576).toFixed(2))
        },
        payloadMBByClaudeTier: {
          main: Number((stats.counts.payloadBytesByClaudeTier.main / 1048576).toFixed(2)),
          subagent: Number((stats.counts.payloadBytesByClaudeTier.subagent / 1048576).toFixed(2))
        },
        payloadMBByRole: {
          user: Number((stats.counts.payloadBytesByRole.user / 1048576).toFixed(2)),
          assistant: Number((stats.counts.payloadBytesByRole.assistant / 1048576).toFixed(2)),
          command: Number((stats.counts.payloadBytesByRole.command / 1048576).toFixed(2)),
          error: Number((stats.counts.payloadBytesByRole.error / 1048576).toFixed(2))
        },
        dbstatMB: dbstatBreakdown,
        truncation: stats.truncation,
        redactions: stats.redactions,
        hotDbMB: Number((hotDbBytes / 1048576).toFixed(2)),
        walPeakMB: Number((walPeakBytes / 1048576).toFixed(2)),
        hotPlusWalPeakMB: Number((hotPeakTotalBytes / 1048576).toFixed(2)),
        postCheckpointDbMB: Number((postCheckpointDbBytes / 1048576).toFixed(2)),
        postCheckpointWalMB: Number((postCheckpointWalBytes / 1048576).toFixed(2)),
        avgPerSessionKB: Number((avgPerSessionBytes / 1024).toFixed(2))
      },
      timing: {
        directBuildMs: Number(buildElapsedMs.toFixed(1)),
        directBuildSec: Number((buildElapsedMs / 1000).toFixed(2)),
        budgetSlices20f64m750ms: totalSlicesByBudget,
        continuousYieldBuildSec: Number((continuousBudgetBuildMs / 1000).toFixed(2)),
        strictFiveMinCronMinutes: Number((fiveMinTimerBuildMs / 60000).toFixed(1))
      },
      latency: latencyReport
    };
  } finally {
    try { db?.close(); } catch { /* noop */ }
    cleanupTempDbFiles(dbPath);
  }
}

function formatReportText(report) {
  const m = report.machine;
  const c = report.corpus;
  const idx = report.index;
  const t = report.timing;
  const l = report.latency;

  return [
    `=== 天工 v0.22.0 W0 FTS5 基准实测报告（scope=${report.sourceScope}${report.explicitErrorsOnly ? ', explicitErrorsOnly' : ''}）===`,
    `结论：${report.verdict}（体积 ${report.checks.indexSize} / 查询P95 ${report.checks.queryLatencyP95} / 连续分片首建 ${report.checks.continuousBuildTime}）`,
    `机器：${m.cpuModel}（${m.cpuCores} 核）/ ${m.memGb} GB / ${m.diskType}（${m.platform}, Node ${m.nodeVersion}）`,
    `语料：Antigravity ${c.agFiles} 份（${c.agRawMB} MB） + Claude ${c.claudeFiles} 份（主会话 ${c.claudeTopFiles} + 子代理 ${c.claudeSubagentFiles}，共 ${c.claudeRawMB} MB），合计 ${c.totalFiles} 份 / ${c.totalRawMB} MB`,
    `文档：共 ${idx.docsTotal} 条（AG ${idx.docsBySource.antigravity} 条/${idx.payloadMBBySource.antigravity} MB；Claude ${idx.docsBySource.claude} 条/${idx.payloadMBBySource.claude} MB [主会话 ${idx.docsByClaudeTier.main} 条/${idx.payloadMBByClaudeTier.main} MB，子代理 ${idx.docsByClaudeTier.subagent} 条/${idx.payloadMBByClaudeTier.subagent} MB]）`,
    `角色载荷：user=${idx.docsByRole.user}(${idx.payloadMBByRole.user} MB), assistant=${idx.docsByRole.assistant}(${idx.payloadMBByRole.assistant} MB), command=${idx.docsByRole.command}(${idx.payloadMBByRole.command} MB), error=${idx.docsByRole.error}(${idx.payloadMBByRole.error} MB)`,
    `截断与脱敏：message=${idx.truncation.message}, turn=${idx.truncation.turn}, cmdOrErr=${idx.truncation.cmdOrErr}, filePaths=${idx.truncation.filePaths} | secrets=${idx.redactions.secrets}, binary=${idx.redactions.binary}`,
    `索引体积：热库 ${idx.hotDbMB} MB / WAL 峰值 ${idx.walPeakMB} MB / 热库+WAL峰值 ${idx.hotPlusWalPeakMB} MB / checkpoint 后 ${idx.postCheckpointDbMB} MB / 单会话均值 ${idx.avgPerSessionKB} KB（dbstat: 主表 ${idx.dbstatMB.searchDocsMB} MB + FTS5 ${idx.dbstatMB.ftsIndexMB} MB + 二级索引 ${idx.dbstatMB.secondaryIndexMB} MB）`,
    `首建耗时：直测全量首建 ${t.directBuildSec} s；按 §2.4（20文件/64MB/750ms）共 ${t.budgetSlices20f64m750ms} 轮切片 → 连续片间 setImmediate 补齐估算 ${t.continuousYieldBuildSec} s（若按每 5 分钟仅 1 轮定时器调度则需约 ${t.strictFiveMinCronMinutes} 分钟）`,
    `查询延迟（每组 ${l[3].count} 次，含真实命中与常见开发词，LIMIT 30）：`,
    `  - 3 字符：P50=${l[3].p50Ms} ms, P95=${l[3].p95Ms} ms, Max=${l[3].maxMs} ms（命中 ${l[3].hitQueries}/${l[3].count}）`,
    `  - 6 字符：P50=${l[6].p50Ms} ms, P95=${l[6].p95Ms} ms, Max=${l[6].maxMs} ms（命中 ${l[6].hitQueries}/${l[6].count}）`,
    `  - 12 字符：P50=${l[12].p50Ms} ms, P95=${l[12].p95Ms} ms, Max=${l[12].maxMs} ms（命中 ${l[12].hitQueries}/${l[12].count}）`
  ].join('\n');
}

function main() {
  const args = new Set(process.argv.slice(2));

  if (args.has('--simulate-no-fts')) {
    const res = probeFts5Trigram({ simulateNoFts: true });
    console.error(res.error);
    process.exitCode = 1;
    return;
  }

  if (args.has('--self-test')) {
    const out = runSelfTest();
    for (const line of out.results) {
      console.log(line);
    }
    console.log('ALL SELF-TESTS PASSED');
    return;
  }

  if (args.has('--report')) {
    const scopeArg = process.argv.find((a) => a.startsWith('--source='))?.slice('--source='.length) ?? 'no-subagents';
    if (!VALID_SOURCE_SCOPES.has(scopeArg)) {
      console.error(`参数错误：无效的 --source 值 "${scopeArg}"，合法值：${[...VALID_SOURCE_SCOPES].join(' | ')}`);
      process.exitCode = 2;
      return;
    }
    const explicitErrorsOnly = !args.has('--heuristic-errors');
    const report = runReport({ sourceScope: scopeArg, explicitErrorsOnly });
    if (args.has('--json')) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatReportText(report));
    }
    if (report.verdict !== 'PASS') {
      process.exitCode = 1;
    }
    return;
  }

  console.error('用法：node scripts/measure-fts.mjs [--self-test | --simulate-no-fts | --report [--source=no-subagents|all|antigravity|claude|claude-main] [--heuristic-errors] [--json]]');
  process.exitCode = 2;
}

const isMain = Boolean(process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename));
if (isMain) {
  try {
    main();
  } catch (err) {
    console.error(`执行失败：${err?.message || String(err)}`);
    process.exitCode = 1;
  }
}
