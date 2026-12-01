/**
 * 天工（TianGong）单会话按需明细解析与安全文件预览器（零第三方依赖、全链路 Fail-Open）
 * - readSessionDetail：按需解析单会话 SQLite + transcript.jsonl，产出 Meta / Stats / Composition / Timeline / Events / Steps / FileActivity / CommandActivity，内置有界 LRU 缓存
 * - readSessionStepDetail：按 stepIndex 定位并在 includeFull 时流式逐行扫描 transcript_full.jsonl 还原截断字段
 * - previewSessionFile：严格校验工作区与会话附件边界（realpathSync 防符号链接逃逸与目录穿越）的安全只读文件预览
 */

import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync
} from 'node:fs';
import { homedir } from 'node:os';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep
} from 'node:path';
import {
  getAntigravityRoot,
  readConversationGenerations,
  readConversationSteps,
  readConversationSummaries,
  statSqliteWatermark
} from './antigravity-db.mjs';
import {
  CACHE_DROP_LABELS,
  CONTEXT_CATEGORY_META,
  INSIGHTS_EVENT_LABELS,
  INSIGHTS_SCHEMA_VERSION,
  MAX_PREVIEW_FILE_BYTES,
  MAX_PREVIEW_IMAGE_BYTES,
  estimateTextTokens,
  extractCommandProgram,
  parseWorkspaceUri
} from './insights-contract.mjs';
import {
  estimateColdStartCostUsd,
  estimateUsageCostUsd,
  formatModelLabel,
  normalizeModelId
} from './models.mjs';
import {
  classifyCacheDrop,
  estimateLocalPrefixBreakdown,
  findPrefixChangeBetween
} from './prefix-fingerprint.mjs';
import { getPluginDataDir } from './settings.mjs';

const MAX_SESSION_LRU_ENTRIES = 16;
const JSONL_CHUNK_BYTES = 64 * 1024;
const MAX_JSONL_LINE_BYTES = 8 * 1024 * 1024;
const MAX_STEP_DETAIL_CHARS = 256 * 1024;
const PREVIEW_TEXT_LIMIT = 180;
const SUMMARY_LINE_LIMIT = 96;
const MEDIA_FALLBACK_TOKENS = 1200;
const DEFAULT_MIN_DROP_CTX_TOKENS = 50000;
const DEFAULT_UNEXPECTED_DROP_IDLE_MIN = 15;
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const EXPECTED_DROP_CAUSES = new Set([
  'first_switch',
  'idle_ttl',
  'server_restart',
  'compaction',
  'settings_change'
]);

const DB_STEP_TYPE_MAP = new Map([
  [14, 'USER_INPUT'],
  [15, 'PLANNER_RESPONSE'],
  [17, 'ERROR_MESSAGE'],
  [23, 'CHECKPOINT'],
  [101, 'SYSTEM_MESSAGE'],
  [132, 'GENERIC']
]);

const DB_STATUS_MAP = new Map([
  [1, 'PENDING'],
  [2, 'RUNNING'],
  [3, 'DONE'],
  [4, 'ERROR'],
  [5, 'CANCELLED']
]);

const IMAGE_MIME_BY_EXT = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.svg', 'image/svg+xml']
]);

const KNOWN_BINARY_EXTS = new Set([
  '.exe', '.dll', '.so', '.dylib', '.bin', '.pdb', '.obj', '.o', '.a', '.lib',
  '.db', '.sqlite', '.sqlite3', '.wal', '.shm',
  '.zip', '.gz', '.tar', '.7z', '.rar', '.pdf', '.woff', '.woff2', '.ttf', '.eot',
  '.mp3', '.mp4', '.wav', '.avi', '.mov', '.ico'
]);

const CODE_LANG_BY_EXT = new Map([
  ['.ts', 'ts'],
  ['.tsx', 'tsx'],
  ['.mts', 'ts'],
  ['.cts', 'ts'],
  ['.js', 'js'],
  ['.jsx', 'jsx'],
  ['.mjs', 'mjs'],
  ['.cjs', 'cjs'],
  ['.json', 'json'],
  ['.jsonc', 'json'],
  ['.jsonl', 'json'],
  ['.css', 'css'],
  ['.scss', 'scss'],
  ['.less', 'less'],
  ['.html', 'html'],
  ['.htm', 'html'],
  ['.xml', 'xml'],
  ['.py', 'py'],
  ['.cs', 'cs'],
  ['.ps1', 'ps1'],
  ['.psm1', 'ps1'],
  ['.yaml', 'yaml'],
  ['.yml', 'yaml'],
  ['.sh', 'sh'],
  ['.bash', 'sh'],
  ['.zsh', 'sh'],
  ['.sql', 'sql'],
  ['.toml', 'toml'],
  ['.ini', 'ini'],
  ['.rs', 'rs'],
  ['.go', 'go'],
  ['.java', 'java'],
  ['.c', 'c'],
  ['.h', 'c'],
  ['.cpp', 'cpp'],
  ['.hpp', 'cpp']
]);

const MARKDOWN_EXTS = new Set(['.md', '.mdx', '.markdown']);

const SESSION_LRU_CACHE = new Map();

function isSafeConversationId(conversationId) {
  if (typeof conversationId !== 'string') return false;
  const trimmed = conversationId.trim();
  if (!trimmed || trimmed.length > 200) return false;
  if (CONTROL_CHAR_REGEX.test(trimmed)) return false;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..')) return false;
  return true;
}

function safeStat(targetPath) {
  try {
    return statSync(targetPath);
  } catch {
    return null;
  }
}

function toSafeNonNegInt(val) {
  if (val === null || val === undefined || typeof val === 'boolean') return 0;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

function parseIsoTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? ms : null;
}

function truncateInlineText(raw, maxLen = PREVIEW_TEXT_LIMIT) {
  if (typeof raw !== 'string') return '';
  const compact = raw.replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(0, maxLen - 3))}...`;
}

function truncateBudgetText(raw, maxChars) {
  if (typeof raw !== 'string') return { text: '', wasTruncated: false };
  if (maxChars <= 0) return { text: '', wasTruncated: raw.length > 0 };
  if (raw.length <= maxChars) return { text: raw, wasTruncated: false };
  return { text: raw.slice(0, maxChars), wasTruncated: true };
}

function parseMaybeJsonValue(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (!trimmed) return val;
  if (
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return val;
    }
  }
  return val;
}

function parseMaybeArray(val) {
  const parsed = parseMaybeJsonValue(val);
  return Array.isArray(parsed) ? parsed : [];
}

function serializeToolArgs(args) {
  if (args === undefined || args === null) return '';
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

function hasTruncatedMarker(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (Array.isArray(entry.truncated_fields) && entry.truncated_fields.length > 0) {
    return true;
  }
  const fields = [entry.content, entry.thinking];
  for (const text of fields) {
    if (typeof text === 'string' && text.includes('<truncated')) return true;
  }
  if (Array.isArray(entry.tool_calls)) {
    for (const tc of entry.tool_calls) {
      const tcRawArgs = tc?.args ?? tc?.arguments ?? tc?.input;
      if (tcRawArgs !== undefined) {
        const s = typeof tcRawArgs === 'string' ? tcRawArgs : '';
        if (s.includes('<truncated')) return true;
      }
    }
  }
  return false;
}

/**
 * 以固定 64KB 分块缓冲流式逐行扫描 JSONL 文件，绝不一次性 readFileSync 整读大文件
 * 若 onEntry 返回 false，立即提前终止扫描
 */
function scanJsonlLines(filePath, onEntry, { maxLineBytes = MAX_JSONL_LINE_BYTES } = {}) {
  if (!filePath || !existsSync(filePath)) return;
  let fd = null;
  try {
    fd = openSync(filePath, 'r');
    const st = fstatSync(fd);
    if (!st.size) return;

    const readBuf = Buffer.allocUnsafe(JSONL_CHUNK_BYTES);
    let pendingChunks = [];
    let pendingBytes = 0;
    let droppingOversizedLine = false;
    let offset = 0;
    let stopRequested = false;

    const flushLineBuffer = (lineBuf) => {
      const text = lineBuf.toString('utf8').trim();
      if (!text) return true;
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        return true;
      }
      if (!parsed || typeof parsed !== 'object') return true;
      return onEntry(parsed) !== false;
    };

    while (!stopRequested) {
      const bytesRead = readSync(fd, readBuf, 0, JSONL_CHUNK_BYTES, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;

      let sliceStart = 0;
      for (let i = 0; i < bytesRead; i++) {
        if (readBuf[i] === 0x0a) {
          const part = readBuf.subarray(sliceStart, i);
          sliceStart = i + 1;
          if (droppingOversizedLine) {
            droppingOversizedLine = false;
            pendingChunks = [];
            pendingBytes = 0;
            continue;
          }
          let lineBuf;
          if (pendingChunks.length === 0) {
            lineBuf = part;
          } else {
            pendingChunks.push(Buffer.from(part));
            lineBuf = Buffer.concat(pendingChunks);
            pendingChunks = [];
            pendingBytes = 0;
          }
          if (!flushLineBuffer(lineBuf)) {
            stopRequested = true;
            break;
          }
        }
      }

      if (!stopRequested && sliceStart < bytesRead) {
        const tail = readBuf.subarray(sliceStart, bytesRead);
        if (!droppingOversizedLine) {
          if (pendingBytes + tail.length > maxLineBytes) {
            droppingOversizedLine = true;
            pendingChunks = [];
            pendingBytes = 0;
          } else {
            pendingChunks.push(Buffer.from(tail));
            pendingBytes += tail.length;
          }
        }
      }
    }

    if (!stopRequested && !droppingOversizedLine && pendingChunks.length > 0) {
      flushLineBuffer(Buffer.concat(pendingChunks));
    }
  } catch {
    // Fail-Open：文件损坏或瞬态锁冲突时保留已扫描部分
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

function isRemoteWorkspaceUri(rawUri) {
  if (typeof rawUri !== 'string') return false;
  return /^(?:vscode-remote|ssh):\/\//i.test(rawUri.trim());
}

function selectPreferredWorkspace(summary) {
  const uris = Array.isArray(summary?.workspaceUris) ? summary.workspaceUris : [];
  let firstLocal = null;
  let firstAny = null;
  for (const uri of uris) {
    const parsed = parseWorkspaceUri(uri);
    if (!parsed.path && !parsed.name) continue;
    if (!firstAny) firstAny = parsed;
    if (!isRemoteWorkspaceUri(uri)) {
      firstLocal = parsed;
      break;
    }
  }
  const chosen = firstLocal || (summary?.workspaces?.[0] || firstAny) || { name: '', path: '' };
  return {
    name: chosen.name || '',
    path: chosen.path || '',
    localPath: firstLocal ? firstLocal.path : ''
  };
}

function normalizeDbStepType(rawType) {
  if (typeof rawType === 'number' && DB_STEP_TYPE_MAP.has(rawType)) {
    return DB_STEP_TYPE_MAP.get(rawType);
  }
  const text = String(rawType || '').trim();
  if (!text) return 'UNKNOWN';
  if (/^\d+$/.test(text)) {
    const num = Number(text);
    if (DB_STEP_TYPE_MAP.has(num)) return DB_STEP_TYPE_MAP.get(num);
  }
  return text.replace(/^CORTEX_STEP_TYPE_/i, '').toUpperCase();
}

function normalizeDbStatus(rawStatus) {
  if (typeof rawStatus === 'number' && DB_STATUS_MAP.has(rawStatus)) {
    return DB_STATUS_MAP.get(rawStatus);
  }
  const text = String(rawStatus || '').trim();
  if (!text) return 'UNKNOWN';
  if (/^\d+$/.test(text)) {
    const num = Number(text);
    if (DB_STATUS_MAP.has(num)) return DB_STATUS_MAP.get(num);
  }
  return text.replace(/^CORTEX_STEP_STATUS_/i, '').toUpperCase();
}

function mapStepRole(stepType) {
  switch (stepType) {
    case 'USER_INPUT':
      return 'user';
    case 'PLANNER_RESPONSE':
      return 'assistant';
    case 'GENERIC':
      return 'tool';
    case 'CHECKPOINT':
    case 'COMPACTION':
    case 'SUMMARY':
      return 'checkpoint';
    default:
      return 'system';
  }
}

function mapStepCategory(stepType, info = {}) {
  switch (stepType) {
    case 'USER_INPUT':
      return info.hasMedia && !info.hasText ? 'media' : 'user';
    case 'SYSTEM_MESSAGE':
      return info.hasSkillLoad ? 'skills' : 'system';
    case 'CHECKPOINT':
    case 'COMPACTION':
    case 'SUMMARY':
      return 'system';
    case 'PLANNER_RESPONSE':
      if (info.thinkingTokens > 0 && !info.answerTokens && !info.hasToolCalls) return 'thinking';
      if (info.hasToolCalls && !info.answerTokens) return 'tools';
      return 'answer';
    case 'GENERIC':
      return 'tools';
    default:
      return 'system';
  }
}

function countLines(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  return text.split(/\r?\n/).length;
}

/**
 * 估算单段替换操作的新增与删除行数（基于行级 LCS，超长文本回落线性差值防止 O(N*M) 退化）
 */
function estimateLineDiff(targetText, replacementText) {
  const oldStr = typeof targetText === 'string' ? targetText : '';
  const newStr = typeof replacementText === 'string' ? replacementText : '';
  if (!oldStr && !newStr) return { added: 0, removed: 0 };
  if (!oldStr) return { added: countLines(newStr), removed: 0 };
  if (!newStr) return { added: 0, removed: countLines(oldStr) };

  const oldLines = oldStr.split(/\r?\n/);
  const newLines = newStr.split(/\r?\n/);
  const m = oldLines.length;
  const n = newLines.length;

  if (m * n > 250000) {
    const commonApprox = Math.min(m, n);
    return {
      added: Math.max(0, n - commonApprox),
      removed: Math.max(0, m - commonApprox)
    };
  }

  let prev = new Uint32Array(n + 1);
  let curr = new Uint32Array(n + 1);
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (oldLines[i - 1] === newLines[j - 1]) {
        curr[j] = prev[j - 1] + 1;
      } else {
        curr[j] = prev[j] >= curr[j - 1] ? prev[j] : curr[j - 1];
      }
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    curr.fill(0);
  }
  const lcs = prev[n];
  return {
    added: Math.max(0, n - lcs),
    removed: Math.max(0, m - lcs)
  };
}

function extractSkillNameFromPath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const normalized = rawPath.replace(/\\/g, '/').trim();
  const match = normalized.match(/(?:^|\/)skills\/([^/]+)\/SKILL\.md$/i);
  if (match) return match[1];
  if (/(?:^|\/)SKILL\.md$/i.test(normalized)) {
    const parts = normalized.split('/').filter(Boolean);
    return parts.length >= 2 ? parts[parts.length - 2] : 'SKILL.md';
  }
  return '';
}

function extractSkillLoadsFromText(text) {
  if (typeof text !== 'string' || !text) return [];
  const found = new Set();
  const xmlRegex = /<SKILL[^>]*\bname=["']([^"']+)["']/gi;
  let m;
  while ((m = xmlRegex.exec(text)) !== null) {
    if (m[1]) found.add(m[1].trim());
  }
  const headingRegex = /(?:^|\n)Loaded skill:\s*([A-Za-z0-9_.\-\u4e00-\u9fff]+)/gi;
  while ((m = headingRegex.exec(text)) !== null) {
    if (m[1]) found.add(m[1].trim());
  }
  return [...found];
}

function resolveToolFilePath(rawPath, cwd, localWorkspacePath) {
  if (typeof rawPath !== 'string') return '';
  const cleaned = rawPath.trim();
  if (!cleaned) return '';
  if (isRemoteWorkspaceUri(cleaned)) return cleaned;
  if (/^file:\/\//i.test(cleaned)) {
    return parseWorkspaceUri(cleaned).path || cleaned;
  }
  if (isAbsolute(cleaned) || /^[A-Za-z]:[\\/]/.test(cleaned)) {
    return cleaned.replace(/\\/g, '/');
  }
  const base = (cwd && typeof cwd === 'string' && cwd.trim()) || localWorkspacePath || '';
  if (!base) return cleaned.replace(/\\/g, '/');
  return resolve(base, cleaned).replace(/\\/g, '/');
}

function formatDisplayPath(rawPath, localWorkspacePath, appRootDir, conversationId) {
  const normalized = String(rawPath || '').replace(/\\/g, '/').trim();
  if (!normalized) return '';
  if (localWorkspacePath) {
    const wsNorm = localWorkspacePath.replace(/\\/g, '/').replace(/\/+$/, '');
    const cmpPath = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    const cmpWs = process.platform === 'win32' ? wsNorm.toLowerCase() : wsNorm;
    if (cmpPath === cmpWs) return '.';
    if (cmpPath.startsWith(`${cmpWs}/`)) {
      return normalized.slice(wsNorm.length + 1);
    }
  }
  if (appRootDir && conversationId) {
    const brainNorm = join(appRootDir, 'brain', conversationId).replace(/\\/g, '/').replace(/\/+$/, '');
    const cmpPath = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    const cmpBrain = process.platform === 'win32' ? brainNorm.toLowerCase() : brainNorm;
    if (cmpPath.startsWith(`${cmpBrain}/`)) {
      return normalized.slice(brainNorm.length + 1);
    }
  }
  const home = homedir().replace(/\\/g, '/').replace(/\/+$/, '');
  if (home) {
    const cmpPath = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
    const cmpHome = process.platform === 'win32' ? home.toLowerCase() : home;
    if (cmpPath.startsWith(`${cmpHome}/`)) {
      return `~/${normalized.slice(home.length + 1)}`;
    }
  }
  return normalized;
}

function canonicalFileKey(rawPath) {
  const normalized = String(rawPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function stripLineRangeSuffix(rawSpec) {
  if (typeof rawSpec !== 'string') return '';
  const trimmed = rawSpec.trim();
  const match = trimmed.match(/^(.*):(\d+)(?:-(\d+))?$/);
  return match ? match[1] : trimmed;
}

function extractProgramName(commandLine) {
  return extractCommandProgram(commandLine) || 'unknown';
}

function parseMediaEntries(entry, localWorkspacePath, appRootDir, conversationId) {
  const rawList = [];
  if (Array.isArray(entry?.media)) rawList.push(...entry.media);
  if (Array.isArray(entry?.attachments)) rawList.push(...entry.attachments);
  if (Array.isArray(entry?.images)) rawList.push(...entry.images);

  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rawPath = String(item.uri || item.path || item.filePath || '').trim();
    if (!rawPath) continue;
    const resolved = /^file:\/\//i.test(rawPath)
      ? (parseWorkspaceUri(rawPath).path || rawPath)
      : rawPath;
    const key = canonicalFileKey(resolved);
    if (seen.has(key)) continue;
    seen.add(key);

    const ext = extname(resolved).toLowerCase();
    const mimeType = String(item.mime_type || item.mimeType || IMAGE_MIME_BY_EXT.get(ext) || 'application/octet-stream');
    const st = safeStat(resolved);
    const bytes = st && st.isFile() ? st.size : toSafeNonNegInt(item.bytes);
    const previewable = isPathPreviewCandidate(resolved, {
      conversationId,
      localWorkspacePath,
      appRootDir,
      bytes,
      isImage: IMAGE_MIME_BY_EXT.has(ext) || mimeType.startsWith('image/')
    });

    out.push({
      name: basename(resolved) || resolved,
      mimeType,
      path: resolved.replace(/\\/g, '/'),
      bytes,
      previewable
    });
  }
  return out;
}

function isPathInsideDirectory(rootDir, targetPath) {
  if (!rootDir || !targetPath) return false;
  const normRoot = resolve(rootDir);
  const normTarget = resolve(targetPath);
  const cmpRoot = process.platform === 'win32' ? normRoot.toLowerCase() : normRoot;
  const cmpTarget = process.platform === 'win32' ? normTarget.toLowerCase() : normTarget;
  const rel = relative(cmpRoot, cmpTarget);
  if (!rel) return true;
  return (
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith('../') &&
    !rel.startsWith('..\\') &&
    !isAbsolute(rel)
  );
}

function isPathPreviewCandidate(rawPath, { conversationId, localWorkspacePath, appRootDir, bytes = 0, isImage = false } = {}) {
  if (!rawPath || isRemoteWorkspaceUri(rawPath)) return false;
  const ext = extname(rawPath).toLowerCase();
  if (!isImage && KNOWN_BINARY_EXTS.has(ext) && !IMAGE_MIME_BY_EXT.has(ext)) return false;
  if (isImage && bytes > MAX_PREVIEW_IMAGE_BYTES) return false;
  if (!isImage && bytes > MAX_PREVIEW_FILE_BYTES) return false;

  const candidate = resolve(rawPath);
  const roots = [];
  if (localWorkspacePath && existsSync(localWorkspacePath)) {
    try { roots.push(realpathSync(localWorkspacePath)); } catch { /* noop */ }
  }
  if (appRootDir && conversationId) {
    const brainDir = join(appRootDir, 'brain', conversationId);
    if (existsSync(brainDir)) {
      try { roots.push(realpathSync(brainDir)); } catch { /* noop */ }
    }
  }
  if (roots.length === 0) return false;

  const st = safeStat(candidate);
  if (!st || !st.isFile()) return false;
  try {
    const realTarget = realpathSync(candidate);
    return roots.some((root) => isPathInsideDirectory(root, realTarget));
  } catch {
    return false;
  }
}

function unwrapQuotedJsonString(val) {
  if (typeof val !== 'string') return val;
  const t = val.trim();
  if (t.startsWith('"') && t.endsWith('"')) {
    try {
      const decoded = JSON.parse(t);
      if (typeof decoded === 'string') return decoded;
    } catch {
      return val;
    }
  }
  return val;
}

function unwrapToolArgsObject(raw) {
  const first = unwrapQuotedJsonString(raw);
  const parsed = parseMaybeJsonValue(first);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out = {};
  for (const [k, v] of Object.entries(parsed)) {
    out[k] = unwrapQuotedJsonString(v);
  }
  return out;
}

function extractToolEffects(tc, { localWorkspacePath }) {
  const name = String(tc?.name || '').trim();
  const args = unwrapToolArgsObject(tc?.args ?? tc?.arguments ?? tc?.input);
  const cwd = typeof args.cwd === 'string' && args.cwd.trim()
    ? args.cwd.trim()
    : (typeof args.Cwd === 'string' ? args.Cwd.trim() : localWorkspacePath);

  const fileOps = [];
  const commandOps = [];
  const skillLoads = [];
  let subagentSpawn = null;

  if (name === 'read_file') {
    const p = resolveToolFilePath(args.Path || args.path || args.filePath, cwd, localWorkspacePath);
    if (p) {
      const isImg = IMAGE_MIME_BY_EXT.has(extname(p).toLowerCase());
      fileOps.push({ path: p, reads: 1, images: isImg ? 1 : 0 });
      const sk = extractSkillNameFromPath(p);
      if (sk) skillLoads.push({ skillName: sk, path: p });
    }
  } else if (name === 'write_file') {
    const p = resolveToolFilePath(args.Path || args.path || args.filePath, cwd, localWorkspacePath);
    if (p) {
      const content = typeof args.Content === 'string'
        ? args.Content
        : (typeof args.content === 'string' ? args.content : '');
      fileOps.push({ path: p, writes: 1, linesAdded: countLines(content) });
    }
  } else if (name === 'edit_file') {
    const p = resolveToolFilePath(args.Path || args.path || args.filePath, cwd, localWorkspacePath);
    if (p) {
      const diff = estimateLineDiff(args.Target ?? args.target, args.Replacement ?? args.replacement);
      fileOps.push({ path: p, edits: 1, linesAdded: diff.added, linesRemoved: diff.removed });
    }
  } else if (name === 'mcp_agy-fast_fast_apply_edits' || name === 'fast_apply_edits') {
    const edits = parseMaybeArray(args.edits);
    for (const item of edits) {
      if (!item || typeof item !== 'object') continue;
      const p = resolveToolFilePath(item.path, cwd, localWorkspacePath);
      if (!p) continue;
      const hunks = Array.isArray(item.hunks) ? item.hunks : [];
      let added = 0;
      let removed = 0;
      for (const h of hunks) {
        if (!h || typeof h !== 'object') continue;
        const diff = estimateLineDiff(h.target, h.replacement);
        added += diff.added;
        removed += diff.removed;
      }
      fileOps.push({ path: p, edits: 1, linesAdded: added, linesRemoved: removed });
    }
  } else if (name === 'mcp_agy-fast_fast_read_slices' || name === 'fast_read_slices') {
    const ranges = parseMaybeArray(args.lineRanges);
    for (const r of ranges) {
      const spec = typeof r === 'string' ? r : (typeof r?.path === 'string' ? r.path : '');
      const rawFile = stripLineRangeSuffix(spec);
      const p = resolveToolFilePath(rawFile, cwd, localWorkspacePath);
      if (p) {
        fileOps.push({ path: p, reads: 1 });
        const sk = extractSkillNameFromPath(p);
        if (sk) skillLoads.push({ skillName: sk, path: p });
      }
    }
  } else if (name === 'mcp_agy-fast_fast_quick_outline' || name === 'fast_quick_outline') {
    const paths = parseMaybeArray(args.paths);
    for (const rawP of paths) {
      if (typeof rawP !== 'string') continue;
      const p = resolveToolFilePath(rawP, cwd, localWorkspacePath);
      if (p) fileOps.push({ path: p, reads: 1 });
    }
  } else if (name === 'mcp_agy-fast_fast_batch_search' || name === 'fast_batch_search') {
    const queries = parseMaybeArray(args.queries);
    for (const q of queries) {
      if (!q || typeof q !== 'object') continue;
      const qPaths = Array.isArray(q.paths)
        ? q.paths
        : (typeof q.paths === 'string' ? [q.paths] : []);
      if (qPaths.length > 0) {
        for (const qp of qPaths) {
          const p = resolveToolFilePath(qp, cwd, localWorkspacePath);
          if (p) fileOps.push({ path: p, searches: 1 });
        }
      } else if (cwd) {
        const p = resolveToolFilePath('.', cwd, localWorkspacePath);
        if (p) fileOps.push({ path: p, searches: 1 });
      }
    }
  } else if (name === 'grep_search' || name === 'find_by_name' || name === 'list_dir') {
    const target = args.SearchPath || args.SearchDirectory || args.DirectoryPath || cwd;
    const p = resolveToolFilePath(target, cwd, localWorkspacePath);
    if (p) fileOps.push({ path: p, searches: 1 });
  } else if (name === 'run_command' || name === 'execute_command') {
    const cmdLine = String(args.CommandLine || args.command || args.Command || '').trim();
    if (cmdLine) {
      commandOps.push({
        program: extractProgramName(cmdLine),
        command: cmdLine,
        cwd: String(cwd || '')
      });
    }
  } else if (name === 'mcp_agy-fast_fast_run_checks' || name === 'fast_run_checks') {
    const cmds = parseMaybeArray(args.commands);
    for (const c of cmds) {
      const cmdStr = typeof c === 'string'
        ? c.trim()
        : String(c?.command || c?.name || '').trim();
      if (cmdStr) {
        commandOps.push({
          program: extractProgramName(cmdStr),
          command: cmdStr,
          cwd: String(cwd || '')
        });
      }
    }
  }

  if (name === 'invoke_subagent') {
    subagentSpawn = {
      tool: 'invoke_subagent',
      target: String(args.TypeName || args.Role || 'subagent'),
      model: String(args.Model || '')
    };
  } else if (name === 'swarm' && String(args.action || '').toLowerCase() === 'add') {
    subagentSpawn = {
      tool: 'swarm',
      target: String(args.name || 'worker'),
      model: String(args.model || '')
    };
  } else if (name === 'run_workflow') {
    subagentSpawn = {
      tool: 'run_workflow',
      target: String(args.Description || args.ScriptPath || 'workflow'),
      model: ''
    };
  }

  return { name, fileOps, commandOps, skillLoads, subagentSpawn };
}

function summarizeGenericOutput(content) {
  if (typeof content !== 'string' || !content) {
    return { exitCode: null, isRunningCmd: false, isServerRestart: false, isCompaction: false, isSettingsChange: false, genericTsStartMs: null, genericTsEndMs: null };
  }
  const exitMatch = content.match(/Command exited with code\s+(-?\d+)/i);
  const exitCode = exitMatch ? Number.parseInt(exitMatch[1], 10) : null;
  const isRunningCmd = /command still running|running in background|started in background/i.test(content);
  const isServerRestart = /server restart|stopped due to server restart/i.test(content);
  const isCompaction = /\/compact\b|resuming from a compaction|context compacted|conversation summary/i.test(content);
  const isSettingsChange = /<USER_SETTINGS_CHANGE>/i.test(content);

  let genericTsStartMs = null;
  let genericTsEndMs = null;
  const createdMatch = content.match(/Created At:\s*([^\r\n]+)/);
  const completedMatch = content.match(/Completed At:\s*([^\r\n]+)/);
  if (createdMatch) genericTsStartMs = parseIsoTimestampMs(createdMatch[1]);
  if (completedMatch) genericTsEndMs = parseIsoTimestampMs(completedMatch[1]);

  return {
    exitCode: Number.isInteger(exitCode) ? exitCode : null,
    isRunningCmd,
    isServerRestart,
    isCompaction,
    isSettingsChange,
    genericTsStartMs,
    genericTsEndMs
  };
}

/**
 * 流式扫描 transcript.jsonl 提取轻量步骤索引，绝不在内存中滞留大文本正文
 */
function readTranscriptLightweight(transcriptPath, { localWorkspacePath, appRootDir, conversationId }) {
  const entries = [];
  const byStepIndex = new Map();
  let seqFallback = 0;

  scanJsonlLines(transcriptPath, (raw) => {
    const stepIndex = Number.isInteger(raw.step_index) ? raw.step_index : seqFallback;
    seqFallback = Math.max(seqFallback + 1, stepIndex + 1);

    const type = String(raw.type || 'UNKNOWN').trim().toUpperCase();
    const status = String(raw.status || 'UNKNOWN').trim().toUpperCase();
    const tsMs = parseIsoTimestampMs(raw.created_at);
    const model = String(raw.model || '').trim();
    const contentStr = typeof raw.content === 'string' ? raw.content : '';
    const thinkingStr = typeof raw.thinking === 'string' ? raw.thinking : '';

    const contentEstTokens = estimateTextTokens(contentStr);
    const thinkingEstTokens = estimateTextTokens(thinkingStr);
    const media = parseMediaEntries(raw, localWorkspacePath, appRootDir, conversationId);

    const isPlanner = type === 'PLANNER_RESPONSE';
    const isCheckpoint = type === 'CHECKPOINT' || type === 'COMPACTION' || type === 'SUMMARY';
    const genericSig = type === 'GENERIC'
      ? summarizeGenericOutput(contentStr)
      : {
          exitCode: null,
          isRunningCmd: false,
          isServerRestart: !isPlanner && /server restart|stopped due to server restart/i.test(contentStr),
          isCompaction: isCheckpoint || (!isPlanner && /\/compact\b|resuming from a compaction|context compacted|conversation summary/i.test(contentStr)),
          isSettingsChange: !isPlanner && /<USER_SETTINGS_CHANGE>/i.test(contentStr),
          genericTsStartMs: null,
          genericTsEndMs: null
        };

    const skillLoads = [];
    if (type === 'USER_INPUT' || type === 'SYSTEM_MESSAGE') {
      for (const sName of extractSkillLoadsFromText(contentStr)) {
        skillLoads.push({ skillName: sName, path: '' });
      }
    }

    const toolCallsLight = [];
    let toolCallsEstTokens = 0;
    if (Array.isArray(raw.tool_calls)) {
      for (const tc of raw.tool_calls) {
        if (!tc || typeof tc !== 'object') continue;
        const effects = extractToolEffects(tc, { localWorkspacePath });
        for (const sk of effects.skillLoads) skillLoads.push(sk);
        const argsStr = serializeToolArgs(tc.args ?? tc.arguments ?? tc.input);
        toolCallsEstTokens += estimateTextTokens(effects.name) + estimateTextTokens(argsStr);
        toolCallsLight.push(effects);
      }
    }

    const preview = truncateInlineText(contentStr || thinkingStr, PREVIEW_TEXT_LIMIT);
    const summaryLine = truncateInlineText(contentStr || thinkingStr, SUMMARY_LINE_LIMIT);
    const hasError = Boolean(
      raw.error ||
      status === 'ERROR' ||
      status === 'FAILED' ||
      type === 'ERROR_MESSAGE'
    );

    const record = {
      stepIndex,
      type,
      status,
      tsMs,
      model,
      inputTokens: toSafeNonNegInt(raw.input_tokens),
      cacheReadTokens: toSafeNonNegInt(raw.cache_read_tokens),
      outputTokens: toSafeNonNegInt(raw.output_tokens),
      contentEstTokens,
      thinkingEstTokens,
      toolCallsEstTokens,
      hasText: contentStr.trim().length > 0,
      hasThinking: thinkingStr.trim().length > 0,
      preview,
      summaryLine,
      media,
      toolCalls: toolCallsLight,
      skillLoads,
      isCompaction: genericSig.isCompaction,
      isServerRestart: genericSig.isServerRestart,
      isSettingsChange: genericSig.isSettingsChange,
      exitCode: genericSig.exitCode,
      isRunningCmd: genericSig.isRunningCmd,
      genericDurationMs: (genericSig.genericTsStartMs !== null && genericSig.genericTsEndMs !== null)
        ? Math.max(0, genericSig.genericTsEndMs - genericSig.genericTsStartMs)
        : null,
      hasError,
      hasTruncatedContent: hasTruncatedMarker(raw)
    };

    entries.push(record);
    byStepIndex.set(stepIndex, record);
  });

  return { entries, byStepIndex };
}

function buildSynthesizedGenerations(transcriptEntries) {
  const gens = [];
  let gIdx = 0;
  for (const tr of transcriptEntries) {
    if (tr.type !== 'PLANNER_RESPONSE') continue;
    const totalIn = tr.inputTokens + tr.cacheReadTokens;
    const thinkingTok = Math.min(tr.outputTokens || tr.thinkingEstTokens, tr.thinkingEstTokens);
    const answerTok = tr.outputTokens > 0
      ? Math.max(0, tr.outputTokens - thinkingTok)
      : tr.contentEstTokens;
    gens.push({
      idx: gIdx++,
      modelName: tr.model,
      normalizedModel: normalizeModelId(tr.model),
      modelEnum: null,
      stepIndices: [tr.stepIndex],
      inputTokens: tr.inputTokens,
      outputTokens: tr.outputTokens,
      cacheReadTokens: tr.cacheReadTokens,
      thinkingTokens: thinkingTok,
      answerTokens: answerTok,
      providerInputTokens: totalIn > 0 ? totalIn : null,
      contextUsedTokens: totalIn,
      contextMaxTokens: 0,
      ctxTokens: totalIn,
      ttftMs: null,
      streamingMs: null,
      retries: 0,
      contextCategories: []
    });
  }
  return gens;
}

function buildStepTitle(stepType, toolNames, hasMedia, skillLoads) {
  if (stepType === 'USER_INPUT') {
    return hasMedia ? '用户消息（含图片附件）' : '用户消息';
  }
  if (stepType === 'SYSTEM_MESSAGE') {
    if (skillLoads.length > 0) {
      return `技能注入：${skillLoads.map((s) => s.skillName).join(', ')}`;
    }
    return '系统注入';
  }
  if (stepType === 'PLANNER_RESPONSE') {
    if (toolNames.length > 0) {
      const head = toolNames.slice(0, 3).join(', ');
      return toolNames.length > 3 ? `模型回复与工具调用 (${head} 等 ${toolNames.length} 项)` : `模型回复与工具调用 (${head})`;
    }
    return '模型回复';
  }
  if (stepType === 'GENERIC') {
    return toolNames.length > 0 ? `工具返回：${toolNames[0]}` : '工具输出';
  }
  if (stepType === 'CHECKPOINT' || stepType === 'COMPACTION' || stepType === 'SUMMARY') {
    return '上下文压缩检查点';
  }
  if (stepType === 'ERROR_MESSAGE') {
    return '错误消息';
  }
  return stepType || '步骤';
}

function formatCompactCount(num) {
  const n = Number(num) || 0;
  if (Math.abs(n) >= 1000) {
    return `${(n / 1000).toFixed(1)}k`;
  }
  return String(Math.round(n));
}

function safeEstimateLocalPrefix({ appDataDir, localWorkspacePath }) {
  try {
    const res = estimateLocalPrefixBreakdown({
      appDataDir,
      workspaceRoot: localWorkspacePath || undefined
    });
    if (res && typeof res === 'object') {
      return {
        totalTokens: toSafeNonNegInt(res.totalTokens),
        totalBytes: toSafeNonNegInt(res.totalBytes),
        byKind: res.byKind && typeof res.byKind === 'object' ? res.byKind : {},
        files: Array.isArray(res.files) ? res.files : []
      };
    }
  } catch {
    // Fail-Open：指纹模块尚未就绪或扫描失败时降级为 0
  }
  return { totalTokens: 0, totalBytes: 0, byKind: {}, files: [] };
}

function safeFindPrefixChanges(startMs, endMs, { dataDir, workspaceRoot }) {
  try {
    const items = findPrefixChangeBetween(startMs, endMs, {
      dataDir,
      workspaceRoot: workspaceRoot || undefined
    });
    return Array.isArray(items) ? items : [];
  } catch {
    return [];
  }
}

function safeClassifyCacheDrop(params) {
  try {
    const res = classifyCacheDrop(params);
    if (res && typeof res === 'object' && res.cause) {
      return res;
    }
  } catch {
    // Fail-Open：回落本地兜底归因
  }

  const prevCtx = toSafeNonNegInt(params.prevGen?.ctxTokens || params.prevGen?.providerInputTokens);
  const currCtx = toSafeNonNegInt(params.currGen?.ctxTokens || params.currGen?.providerInputTokens);
  const uncached = Math.max(0, currCtx - toSafeNonNegInt(params.currGen?.cacheReadTokens));
  const waste = estimateColdStartCostUsd(uncached, params.currGen?.modelName || params.currGen?.normalizedModel);
  let cause = 'upstream_eviction';
  let confidence = 'low';
  if (!params.prevGen) {
    cause = 'first_switch';
    confidence = 'high';
  } else if (params.transcriptSignals?.serverRestart) {
    cause = 'server_restart';
    confidence = 'high';
  } else if (params.transcriptSignals?.compaction) {
    cause = 'compaction';
    confidence = 'high';
  } else if (params.transcriptSignals?.settingsChange) {
    cause = 'settings_change';
    confidence = 'high';
  } else if (Array.isArray(params.prefixChanges) && params.prefixChanges.length > 0) {
    const kind = params.prefixChanges[0].kind;
    cause = kind === 'rule'
      ? 'prefix_rule_changed'
      : (kind === 'skill' ? 'prefix_skill_changed' : (kind === 'plugin' ? 'prefix_plugin_changed' : 'prefix_mcp_changed'));
    confidence = 'high';
  } else if ((params.idleMinutes ?? 0) >= (params.unexpectedDropMaxIdleMinutes ?? DEFAULT_UNEXPECTED_DROP_IDLE_MIN)) {
    cause = 'idle_ttl';
    confidence = 'high';
  } else if (params.transcriptSignals?.hasNewImage) {
    cause = 'image_attachment';
    confidence = 'medium';
  }
  return {
    cause,
    label: CACHE_DROP_LABELS[cause] || cause,
    confidence,
    detail: CACHE_DROP_LABELS[cause] || '缓存失效重建',
    changedFiles: Array.isArray(params.prefixChanges) ? params.prefixChanges : [],
    prevCtxTokens: prevCtx,
    currCtxTokens: currCtx,
    estimatedWasteUsd: waste.extraWasteUsd
  };
}

function buildEmptySessionResponse(available = { hasDb: false, hasTranscript: false, hasFullTranscript: false }) {
  return {
    schemaVersion: INSIGHTS_SCHEMA_VERSION,
    found: false,
    meta: null,
    stats: null,
    composition: null,
    timeline: [],
    events: [],
    steps: [],
    fileActivity: [],
    commandActivity: {
      totalCommands: 0,
      errorCount: 0,
      programs: [],
      executions: []
    },
    available
  };
}

function makeCacheStamp(paths) {
  const parts = [];
  for (const p of paths) {
    const st = safeStat(p);
    parts.push(st ? `${Math.trunc(st.mtimeMs)}:${st.size}` : '0:0');
  }
  return parts.join('|');
}

function getLruEntry(cacheKey, stamp) {
  const hit = SESSION_LRU_CACHE.get(cacheKey);
  if (!hit || hit.stamp !== stamp) return null;
  SESSION_LRU_CACHE.delete(cacheKey);
  SESSION_LRU_CACHE.set(cacheKey, hit);
  return hit.value;
}

function setLruEntry(cacheKey, stamp, value) {
  if (SESSION_LRU_CACHE.has(cacheKey)) {
    SESSION_LRU_CACHE.delete(cacheKey);
  } else if (SESSION_LRU_CACHE.size >= MAX_SESSION_LRU_ENTRIES) {
    const oldestKey = SESSION_LRU_CACHE.keys().next().value;
    if (oldestKey !== undefined) {
      SESSION_LRU_CACHE.delete(oldestKey);
    }
  }
  SESSION_LRU_CACHE.set(cacheKey, { stamp, value });
}

function accumulateStepCategories(runningCat, st, deltaCat = null) {
  const tr = st?.tr;
  if (!tr) return;

  if (st.stepType === 'CHECKPOINT' || st.stepType === 'COMPACTION' || st.stepType === 'SUMMARY') {
    // 压缩检查点后，动态历史重置为检查点摘要
    runningCat.user = 0;
    runningCat.system = tr.contentEstTokens;
    runningCat.skills = 0;
    runningCat.thinking = 0;
    runningCat.answer = 0;
    runningCat.tools = 0;
    runningCat.media = 0;
    if (deltaCat) deltaCat.system += tr.contentEstTokens;
    return;
  }

  if (st.stepType === 'USER_INPUT') {
    const mTok = tr.media.length * MEDIA_FALLBACK_TOKENS;
    runningCat.user += tr.contentEstTokens;
    runningCat.media += mTok;
    if (deltaCat) {
      deltaCat.user += tr.contentEstTokens;
      deltaCat.media += mTok;
    }
    return;
  }

  if (st.stepType === 'SYSTEM_MESSAGE') {
    const key = tr.skillLoads.length > 0 ? 'skills' : 'system';
    runningCat[key] += tr.contentEstTokens;
    if (deltaCat) deltaCat[key] += tr.contentEstTokens;
    return;
  }

  if (st.stepType === 'GENERIC') {
    runningCat.tools += tr.contentEstTokens;
    if (deltaCat) deltaCat.tools += tr.contentEstTokens;
    return;
  }

  if (st.stepType === 'PLANNER_RESPONSE') {
    const thTok = tr.thinkingEstTokens;
    const ansTok = tr.contentEstTokens;
    const tcTok = tr.toolCallsEstTokens;
    runningCat.thinking += thTok;
    runningCat.answer += ansTok;
    runningCat.tools += tcTok;
    if (deltaCat) {
      deltaCat.thinking += thTok;
      deltaCat.answer += ansTok;
      deltaCat.tools += tcTok;
    }
    return;
  }

  runningCat.system += tr.contentEstTokens;
  if (deltaCat) deltaCat.system += tr.contentEstTokens;
}

function normalizeCategorySnapshot(catSums, totalCtxTokens, localPrefixTotalTokens) {
  const scaled = { ...catSums };
  const rawSum = Object.values(scaled).reduce((a, b) => a + b, 0);
  if (totalCtxTokens > 0 && rawSum > totalCtxTokens && rawSum > 0) {
    const ratio = totalCtxTokens / rawSum;
    for (const k of Object.keys(scaled)) {
      scaled[k] = Math.floor(scaled[k] * ratio);
    }
  }
  const finalHistorySum = Object.values(scaled).reduce((a, b) => a + b, 0);
  const staticPrefixTotalTokens = totalCtxTokens > 0
    ? Math.max(0, totalCtxTokens - finalHistorySum)
    : 0;
  const localPrefixTokens = Math.min(staticPrefixTotalTokens, toSafeNonNegInt(localPrefixTotalTokens));
  const hostPrefixTokens = Math.max(0, staticPrefixTotalTokens - localPrefixTokens);

  return {
    scaled,
    staticPrefixTotalTokens,
    localPrefixTokens,
    hostPrefixTokens,
    byCategory: {
      prefixLocal: localPrefixTokens,
      prefixHost: hostPrefixTokens,
      user: scaled.user,
      system: scaled.system,
      skills: scaled.skills,
      thinking: scaled.thinking,
      answer: scaled.answer,
      tools: scaled.tools,
      media: scaled.media
    }
  };
}

function collectSignalsBetweenSteps(mergedSteps, afterStepIdx, upToStepIdx) {
  const signals = {
    serverRestart: false,
    compaction: false,
    settingsChange: false,
    hasNewImage: false
  };
  const lo = Number.isInteger(afterStepIdx) ? afterStepIdx : -1;
  const hi = Number.isInteger(upToStepIdx) ? upToStepIdx : Number.MAX_SAFE_INTEGER;
  for (const st of mergedSteps) {
    if (st.stepIndex <= lo || st.stepIndex > hi) continue;
    const tr = st.tr;
    if (!tr) continue;
    if (tr.isServerRestart) signals.serverRestart = true;
    if (tr.isCompaction) signals.compaction = true;
    if (tr.isSettingsChange) signals.settingsChange = true;
    if (st.stepType !== 'PLANNER_RESPONSE' && tr.media.length > 0) signals.hasNewImage = true;
  }
  return signals;
}

function buildTurnTimelinePoints(genTimelinePoints, unattachedEvents) {
  const turnGroups = new Map();
  for (const pt of genTimelinePoints) {
    if (!turnGroups.has(pt.turnIndex)) turnGroups.set(pt.turnIndex, []);
    turnGroups.get(pt.turnIndex).push(pt);
  }
  const timeline = [];
  let prevTurnCtx = 0;
  let idxCounter = 0;

  for (const [turnIdx, pts] of turnGroups.entries()) {
    const first = pts[0];
    const last = pts[pts.length - 1];
    const sumIn = pts.reduce((acc, p) => acc + p.inputTokens, 0);
    const sumCache = pts.reduce((acc, p) => acc + p.cacheReadTokens, 0);
    const sumOut = pts.reduce((acc, p) => acc + p.outputTokens, 0);
    const sumThink = pts.reduce((acc, p) => acc + p.thinkingTokens, 0);
    const sumAns = pts.reduce((acc, p) => acc + p.answerTokens, 0);
    const sumCost = Number(pts.reduce((acc, p) => acc + p.estimatedCostUsd, 0).toFixed(6));
    const sumRetries = pts.reduce((acc, p) => acc + p.retries, 0);
    const ttftVals = pts.map((p) => p.ttftMs).filter((v) => typeof v === 'number');
    const streamVals = pts.map((p) => p.streamingMs).filter((v) => typeof v === 'number');

    const mergedDeltaCat = {};
    for (const p of pts) {
      for (const [ck, cv] of Object.entries(p.deltaByCategory || {})) {
        mergedDeltaCat[ck] = (mergedDeltaCat[ck] || 0) + (cv || 0);
      }
    }
    const mergedStepIndices = [...new Set(pts.flatMap((p) => p.stepIndices))].sort((a, b) => a - b);
    const mergedEvents = pts.flatMap((p) => p.events);
    const turnInTotal = sumIn + sumCache;
    const turnHitPct = turnInTotal > 0
      ? Number(Math.min(100, Math.max(0, (sumCache / turnInTotal) * 100)).toFixed(1))
      : null;
    const turnDeltaCtx = last.totalCtxTokens - prevTurnCtx;
    prevTurnCtx = last.totalCtxTokens;

    timeline.push({
      index: idxCounter++,
      turnIndex: turnIdx,
      generationIdx: last.generationIdx,
      stepIndex: first.stepIndex,
      stepIndices: mergedStepIndices,
      tsMs: last.tsMs,
      model: last.model,
      modelLabel: last.modelLabel,
      totalCtxTokens: last.totalCtxTokens,
      deltaCtxTokens: turnDeltaCtx,
      inputTokens: sumIn,
      cacheReadTokens: sumCache,
      outputTokens: sumOut,
      thinkingTokens: sumThink,
      answerTokens: sumAns,
      cacheHitRatePct: turnHitPct,
      estimatedCostUsd: sumCost,
      ttftMs: ttftVals.length > 0 ? Math.round(ttftVals.reduce((a, b) => a + b, 0) / ttftVals.length) : null,
      streamingMs: streamVals.length > 0 ? Math.round(streamVals.reduce((a, b) => a + b, 0)) : null,
      retries: sumRetries,
      byCategory: last.byCategory,
      deltaByCategory: mergedDeltaCat,
      summaryLines: [
        first.summaryLines[0],
        `In: ${formatCompactCount(last.totalCtxTokens)} (cache ${turnHitPct ?? 0}%, ${turnDeltaCtx >= 0 ? '+' : ''}${formatCompactCount(turnDeltaCtx)})`,
        last.summaryLines[2]
      ],
      events: mergedEvents
    });
  }
  if (unattachedEvents.length > 0 && timeline.length > 0) {
    timeline[0].events = [...unattachedEvents, ...timeline[0].events];
  }
  return timeline;
}

/**
 * 读取并解析单会话完整明细（含 Stats / Composition / Timeline / Events / Steps / FileActivity / CommandActivity）
 */
export function readSessionDetail(
  conversationId,
  { dataDir, appDataDir, granularity = 'turn', forceRefresh = false, now = Date.now() } = {}
) {
  const safeGranularity = granularity === 'step' ? 'step' : 'turn';
  if (!isSafeConversationId(conversationId)) {
    return buildEmptySessionResponse();
  }

  const appRootDir = getAntigravityRoot(appDataDir);
  const dbPath = join(appRootDir, 'conversations', `${conversationId}.db`);
  const transcriptPath = join(appRootDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  const fullTranscriptPath = join(appRootDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
  const summariesPath = join(appRootDir, 'conversation_summaries.db');
  const prefixFpPath = join(getPluginDataDir(dataDir), 'prefix-fingerprints.json');

  const hasDb = existsSync(dbPath);
  const hasTranscript = existsSync(transcriptPath);
  const hasFullTranscript = existsSync(fullTranscriptPath);
  const available = { hasDb, hasTranscript, hasFullTranscript };

  if (!hasDb && !hasTranscript) {
    return buildEmptySessionResponse(available);
  }

  const cacheKey = `${appRootDir}::${dataDir || ''}::${conversationId}::${safeGranularity}`;
  const cacheStamp = `${makeCacheStamp([dbPath, `${dbPath}-wal`, transcriptPath, summariesPath, `${summariesPath}-wal`, prefixFpPath])}|${hasFullTranscript ? 1 : 0}`;
  if (!forceRefresh) {
    const cached = getLruEntry(cacheKey, cacheStamp);
    if (cached) return cached;
  }

  try {
    const summaries = readConversationSummaries({ appDataDir });
    const summary = summaries.find((s) => s.conversationId === conversationId) || null;
    const childCount = summaries.filter((s) => s.parentConversationId === conversationId).length;
    const wsInfo = selectPreferredWorkspace(summary);

    const dbSteps = hasDb ? readConversationSteps(conversationId, { appDataDir, includePayload: false }) : [];
    let generations = hasDb ? readConversationGenerations(conversationId, { appDataDir }) : [];

    const transcript = hasTranscript
      ? readTranscriptLightweight(transcriptPath, {
          localWorkspacePath: wsInfo.localPath,
          appRootDir,
          conversationId
        })
      : { entries: [], byStepIndex: new Map() };

    if (generations.length === 0 && transcript.entries.length > 0) {
      generations = buildSynthesizedGenerations(transcript.entries);
    }

    // 合并 DB steps 与 transcript steps 为有序时间步清单
    const dbStepMap = new Map(dbSteps.map((s) => [s.idx, s]));
    const stepIndicesSet = new Set([
      ...dbSteps.map((s) => s.idx),
      ...transcript.entries.map((t) => t.stepIndex)
    ]);
    const sortedStepIndices = [...stepIndicesSet].sort((a, b) => a - b);

    // 映射 generation -> stepIndices，并关联相邻 GENERIC 工具返回到对应 tool_call
    const stepToGenIdx = new Map();
    for (const g of generations) {
      for (const sIdx of g.stepIndices || []) {
        stepToGenIdx.set(sIdx, g.idx);
      }
    }

    // 预处理：将 PLANNER_RESPONSE 的工具名关联到后续 GENERIC 步骤，并构造活动记录
    const genericLinkedTool = new Map();
    const genericLinkedCmdInfo = new Map();
    const fileActivityMap = new Map();
    const commandExecutions = [];
    const stepEvents = [];

    const recordFileActivity = (op, stepIndex, tsMs) => {
      const key = canonicalFileKey(op.path);
      if (!key) return;
      let item = fileActivityMap.get(key);
      if (!item) {
        const displayPath = formatDisplayPath(op.path, wsInfo.localPath, appRootDir, conversationId);
        item = {
          path: op.path.replace(/\\/g, '/'),
          displayPath,
          name: basename(op.path) || op.path,
          reads: 0,
          writes: 0,
          edits: 0,
          searches: 0,
          images: 0,
          totalOps: 0,
          linesAdded: 0,
          linesRemoved: 0,
          lastStepIndex: stepIndex,
          lastTsMs: tsMs,
          previewable: false
        };
        fileActivityMap.set(key, item);
      }
      item.reads += op.reads || 0;
      item.writes += op.writes || 0;
      item.edits += op.edits || 0;
      item.searches += op.searches || 0;
      item.images += op.images || 0;
      item.linesAdded += op.linesAdded || 0;
      item.linesRemoved += op.linesRemoved || 0;
      item.totalOps = item.reads + item.writes + item.edits + item.searches + item.images;
      if (stepIndex >= item.lastStepIndex) {
        item.lastStepIndex = stepIndex;
        if (tsMs !== null) item.lastTsMs = tsMs;
      }
    };

    // 预构造基础步骤对象以便计算轮次与工具配对
    const mergedSteps = [];
    let currentTurn = 0;
    let sawUserInput = false;
    let sawPlannerAfterUserOrSys = false;

    for (const sIdx of sortedStepIndices) {
      const dbStep = dbStepMap.get(sIdx) || null;
      const tr = transcript.byStepIndex.get(sIdx) || null;
      const stepType = tr?.type || normalizeDbStepType(dbStep?.stepType);
      const status = tr?.status && tr.status !== 'UNKNOWN'
        ? tr.status
        : normalizeDbStatus(dbStep?.status);
      const tsMs = dbStep?.timestampMs ?? tr?.tsMs ?? null;
      const durationMs = typeof dbStep?.timings?.durationMs === 'number'
        ? dbStep.timings.durationMs
        : (typeof tr?.genericDurationMs === 'number' ? tr.genericDurationMs : null);

      if (stepType === 'USER_INPUT') {
        sawUserInput = true;
        currentTurn += 1;
        sawPlannerAfterUserOrSys = false;
      } else if (!sawUserInput && stepType === 'SYSTEM_MESSAGE' && sawPlannerAfterUserOrSys) {
        currentTurn += 1;
        sawPlannerAfterUserOrSys = false;
      }
      if (stepType === 'PLANNER_RESPONSE') {
        sawPlannerAfterUserOrSys = true;
      }
      const turnIndex = currentTurn > 0 ? currentTurn : (stepType === 'PLANNER_RESPONSE' || stepType === 'USER_INPUT' ? 1 : 0);
      if (turnIndex > currentTurn) currentTurn = turnIndex;

      mergedSteps.push({
        stepIndex: sIdx,
        turnIndex,
        generationIdx: stepToGenIdx.has(sIdx) ? stepToGenIdx.get(sIdx) : null,
        stepType,
        status,
        tsMs,
        durationMs,
        dbStep,
        tr
      });
    }

    // 将工具调用与后续 GENERIC 步骤配对，抽取文件活动、命令执行与技能/子代理事件
    let activePlannerGenIdx = null;
    for (let i = 0; i < mergedSteps.length; i++) {
      const st = mergedSteps[i];
      if (st.stepType === 'PLANNER_RESPONSE') {
        activePlannerGenIdx = st.generationIdx;
        const tCalls = st.tr?.toolCalls || [];
        // 向后收集紧随的 GENERIC 输出
        const genericQueue = [];
        for (let j = i + 1; j < mergedSteps.length && genericQueue.length < tCalls.length; j++) {
          const nxt = mergedSteps[j];
          if (nxt.stepType === 'PLANNER_RESPONSE' || nxt.stepType === 'USER_INPUT') break;
          if (nxt.stepType === 'GENERIC') {
            if (nxt.generationIdx === null && activePlannerGenIdx !== null) {
              nxt.generationIdx = activePlannerGenIdx;
            }
            genericQueue.push(nxt);
          }
        }

        for (let k = 0; k < tCalls.length; k++) {
          const tc = tCalls[k];
          const matchedGeneric = genericQueue[k] || null;
          if (matchedGeneric) {
            genericLinkedTool.set(matchedGeneric.stepIndex, tc.name);
          }

          for (const fop of tc.fileOps) {
            recordFileActivity(fop, st.stepIndex, st.tsMs);
          }

          if (tc.commandOps.length > 0) {
            const genTr = matchedGeneric?.tr || null;
            const exitCode = genTr ? genTr.exitCode : null;
            let cmdStatus = 'unknown';
            if (exitCode === 0) {
              cmdStatus = 'ok';
            } else if ((typeof exitCode === 'number' && exitCode !== 0) || matchedGeneric?.dbStep?.hasError || genTr?.hasError || matchedGeneric?.status === 'ERROR') {
              cmdStatus = 'error';
            } else if (matchedGeneric?.status === 'RUNNING' || genTr?.isRunningCmd) {
              cmdStatus = 'running';
            } else if (matchedGeneric?.status === 'DONE') {
              cmdStatus = 'ok';
            }

            const cmdDuration = typeof matchedGeneric?.durationMs === 'number'
              ? matchedGeneric.durationMs
              : null;

            for (const cop of tc.commandOps) {
              const execItem = {
                stepIndex: matchedGeneric ? matchedGeneric.stepIndex : st.stepIndex,
                tsMs: matchedGeneric?.tsMs ?? st.tsMs ?? null,
                program: cop.program,
                command: cop.command,
                cwd: cop.cwd,
                durationMs: cmdDuration,
                exitCode,
                status: cmdStatus
              };
              commandExecutions.push(execItem);
              if (matchedGeneric) {
                genericLinkedCmdInfo.set(matchedGeneric.stepIndex, cop.program);
              }
            }
          }

          if (tc.subagentSpawn) {
            stepEvents.push({
              id: `subagent-${st.stepIndex}-${stepEvents.length}`,
              type: 'subagent_spawn',
              label: INSIGHTS_EVENT_LABELS.subagent_spawn,
              tsMs: st.tsMs || now,
              stepIndex: st.stepIndex,
              generationIdx: st.generationIdx,
              turnIndex: st.turnIndex,
              severity: 'info',
              summary: `派生子代理 ${tc.subagentSpawn.target}${tc.subagentSpawn.model ? ` (${tc.subagentSpawn.model})` : ''}`,
              meta: {
                tool: tc.subagentSpawn.tool,
                target: tc.subagentSpawn.target,
                model: tc.subagentSpawn.model || null
              }
            });
          }
        }
      }

      // 技能加载事件
      if (st.tr?.skillLoads?.length > 0) {
        for (const sk of st.tr.skillLoads) {
          stepEvents.push({
            id: `skill-${st.stepIndex}-${sk.skillName}`,
            type: 'skill_load',
            label: INSIGHTS_EVENT_LABELS.skill_load,
            tsMs: st.tsMs || now,
            stepIndex: st.stepIndex,
            generationIdx: st.generationIdx,
            turnIndex: st.turnIndex,
            severity: 'info',
            summary: `加载技能 ${sk.skillName}`,
            meta: {
              skillName: sk.skillName,
              path: sk.path || null
            }
          });
        }
      }

      // 压缩检查点事件
      if (st.tr?.isCompaction || st.stepType === 'CHECKPOINT' || st.stepType === 'COMPACTION' || st.stepType === 'SUMMARY') {
        stepEvents.push({
          id: `compaction-${st.stepIndex}`,
          type: 'compaction',
          label: INSIGHTS_EVENT_LABELS.compaction,
          tsMs: st.tsMs || now,
          stepIndex: st.stepIndex,
          generationIdx: st.generationIdx,
          turnIndex: st.turnIndex,
          severity: 'warn',
          summary: st.tr?.summaryLine || '触发上下文压缩或检查点恢复'
        });
      }

      // 会话设置变更事件
      if (st.tr?.isSettingsChange) {
        stepEvents.push({
          id: `settings-${st.stepIndex}`,
          type: 'settings_change',
          label: INSIGHTS_EVENT_LABELS.settings_change,
          tsMs: st.tsMs || now,
          stepIndex: st.stepIndex,
          generationIdx: st.generationIdx,
          turnIndex: st.turnIndex,
          severity: 'info',
          summary: '会话运行设置或模型挡位发生变更'
        });
      }

      // 用户图片附件同时计入 FileActivity
      if (st.tr?.media?.length > 0) {
        for (const m of st.tr.media) {
          recordFileActivity({ path: m.path, images: 1 }, st.stepIndex, st.tsMs);
        }
      }
    }

    // 若无 USER_INPUT 且有多个 generation 且没有 transcript，为 DB-only 场景合理补齐 turnIndex
    const hasExplicitUserInputs = mergedSteps.some((s) => s.stepType === 'USER_INPUT');
    const stepByIdx = new Map(mergedSteps.map((s) => [s.stepIndex, s]));

    // 补全文件活动 previewable 标记
    const fileActivity = [...fileActivityMap.values()].map((item) => ({
      ...item,
      previewable: isPathPreviewCandidate(item.path, {
        conversationId,
        localWorkspacePath: wsInfo.localPath,
        appRootDir,
        bytes: safeStat(item.path)?.size || 0,
        isImage: IMAGE_MIME_BY_EXT.has(extname(item.path).toLowerCase())
      })
    }));
    fileActivity.sort((a, b) => (b.lastStepIndex - a.lastStepIndex) || (b.totalOps - a.totalOps));

    // 汇总命令活动
    const programMap = new Map();
    let commandErrorCount = 0;
    for (const exec of commandExecutions) {
      if (exec.status === 'error') commandErrorCount += 1;
      let prog = programMap.get(exec.program);
      if (!prog) {
        prog = {
          program: exec.program,
          count: 0,
          errorCount: 0,
          totalDurationMs: 0
        };
        programMap.set(exec.program, prog);
      }
      prog.count += 1;
      if (exec.status === 'error') prog.errorCount += 1;
      if (typeof exec.durationMs === 'number') {
        prog.totalDurationMs += exec.durationMs;
      }
    }
    const programs = [...programMap.values()]
      .map((p) => ({ ...p, totalDurationMs: Math.round(p.totalDurationMs) }))
      .sort((a, b) => (b.count - a.count) || (b.totalDurationMs - a.totalDurationMs));

    // 统计模型切换、掉缓存归因及生成时间线步点
    const genTimelinePoints = [];
    const genEvents = [];
    const modelsSeen = new Map();
    let prevAnyModelKey = '';
    let prevAnyModelLabel = '';
    let prevAnyTsMs = null;
    let prevStepCursorIdx = 0;
    let prevGenTotalCtx = 0;
    let prevGenTurnIdx = 0;

    let totalUncachedInput = 0;
    let totalCacheRead = 0;
    let totalOutput = 0;
    let totalThinking = 0;
    let totalAnswer = 0;
    let costInputUsd = 0;
    let costCacheUsd = 0;
    let costOutputUsd = 0;
    let costTotalUsd = 0;
    let unexpectedDrops = 0;
    let unexpectedWasteUsd = 0;

    let modelDurationMs = 0;
    let ttftSum = 0;
    let ttftCount = 0;
    let streamingSum = 0;
    let streamingCount = 0;

    const runningCat = {
      user: 0,
      system: 0,
      skills: 0,
      thinking: 0,
      answer: 0,
      tools: 0,
      media: 0
    };

    const localPrefix = safeEstimateLocalPrefix({
      appDataDir,
      localWorkspacePath: wsInfo.localPath
    });

    for (let gPos = 0; gPos < generations.length; gPos++) {
      const gen = generations[gPos];
      const stepIndices = Array.isArray(gen.stepIndices) ? gen.stepIndices : [];
      const endStepIdx = stepIndices.length > 0 ? Math.max(...stepIndices) : null;
      const plannerStepFromGen = stepIndices.find((sIdx) => stepByIdx.get(sIdx)?.stepType === 'PLANNER_RESPONSE');
      const primaryStepIdx = plannerStepFromGen !== undefined
        ? plannerStepFromGen
        : (stepIndices.length > 0 ? Math.min(...stepIndices) : null);

      let genTsMs = null;
      for (const sIdx of stepIndices) {
        const st = stepByIdx.get(sIdx);
        if (st?.tsMs) genTsMs = Math.max(genTsMs || 0, st.tsMs);
      }
      if (!genTsMs && primaryStepIdx !== null) {
        genTsMs = stepByIdx.get(primaryStepIdx)?.tsMs ?? null;
      }
      if (!genTsMs) {
        genTsMs = prevAnyTsMs || statSqliteWatermark(dbPath)?.mtimeMs || now;
      }

      const modelKey = gen.normalizedModel || normalizeModelId(gen.modelName) || String(gen.modelName || 'unknown').toLowerCase();
      const modelLabel = formatModelLabel(gen.modelName || modelKey) || gen.modelName || modelKey || '未知模型';

      // 计算此 generation 对应的轮次号
      let genTurnIndex = 1;
      if (primaryStepIdx !== null && stepByIdx.has(primaryStepIdx)) {
        const mappedTurn = stepByIdx.get(primaryStepIdx).turnIndex;
        if (mappedTurn > 0) {
          genTurnIndex = mappedTurn;
        } else if (!hasExplicitUserInputs && !hasTranscript) {
          genTurnIndex = gPos + 1;
        } else {
          genTurnIndex = Math.max(1, prevGenTurnIdx || 1);
        }
      } else if (!hasExplicitUserInputs && !hasTranscript) {
        genTurnIndex = gPos + 1;
      } else {
        genTurnIndex = Math.max(1, prevGenTurnIdx || 1);
      }
      prevGenTurnIdx = genTurnIndex;

      // 累加 token 与成本
      totalUncachedInput += toSafeNonNegInt(gen.inputTokens);
      totalCacheRead += toSafeNonNegInt(gen.cacheReadTokens);
      totalOutput += toSafeNonNegInt(gen.outputTokens);
      totalThinking += toSafeNonNegInt(gen.thinkingTokens);
      totalAnswer += toSafeNonNegInt(gen.answerTokens);

      const genCost = estimateUsageCostUsd({
        inputTokens: gen.inputTokens,
        cacheReadTokens: gen.cacheReadTokens,
        outputTokens: gen.outputTokens,
        model: gen.modelName || modelKey
      });
      costInputUsd += genCost.inputUsd;
      costCacheUsd += genCost.cacheUsd;
      costOutputUsd += genCost.outputUsd;
      costTotalUsd += genCost.totalUsd;

      // 累加模型耗时
      if (typeof gen.ttftMs === 'number' && Number.isFinite(gen.ttftMs)) {
        ttftSum += gen.ttftMs;
        ttftCount += 1;
      }
      if (typeof gen.streamingMs === 'number' && Number.isFinite(gen.streamingMs)) {
        streamingSum += gen.streamingMs;
        streamingCount += 1;
      }
      if (typeof gen.ttftMs === 'number' || typeof gen.streamingMs === 'number') {
        modelDurationMs += (typeof gen.ttftMs === 'number' ? gen.ttftMs : 0) +
          (typeof gen.streamingMs === 'number' ? gen.streamingMs : 0);
      } else if (primaryStepIdx !== null) {
        const pStep = stepByIdx.get(primaryStepIdx);
        if (typeof pStep?.durationMs === 'number') {
          modelDurationMs += pStep.durationMs;
        }
      }

      // 检测模型切换事件
      if (prevAnyModelKey && modelKey && modelKey !== prevAnyModelKey) {
        genEvents.push({
          id: `model-switch-${gen.idx}`,
          type: 'model_switch',
          label: INSIGHTS_EVENT_LABELS.model_switch,
          tsMs: genTsMs,
          stepIndex: primaryStepIdx,
          generationIdx: gen.idx,
          turnIndex: genTurnIndex,
          severity: 'info',
          summary: `切换模型：${prevAnyModelLabel} -> ${modelLabel}`,
          meta: {
            fromModel: prevAnyModelKey,
            toModel: modelKey
          }
        });
      }

      // 计算与上一次请求之间新并入上下文的各类别增量（区间 [prevStepCursorIdx, primaryStepIdx)）
      const spanLimitIdx = primaryStepIdx !== null ? primaryStepIdx : Number.MAX_SAFE_INTEGER;
      const deltaCat = {
        user: 0,
        system: 0,
        skills: 0,
        thinking: 0,
        answer: 0,
        tools: 0,
        media: 0
      };
      const spanSignals = {
        serverRestart: false,
        compaction: false,
        settingsChange: false,
        hasNewImage: false
      };
      let spanUserSummary = '';
      let spanPlannerTools = [];
      let spanPlannerPreview = '';

      if (primaryStepIdx !== null && stepByIdx.has(primaryStepIdx)) {
        const plannerTr = stepByIdx.get(primaryStepIdx).tr;
        if (plannerTr) {
          spanPlannerTools = plannerTr.toolCalls.map((tc) => tc.name).filter(Boolean);
          spanPlannerPreview = plannerTr.summaryLine;
        }
      }

      for (const st of mergedSteps) {
        if (st.stepIndex < prevStepCursorIdx || st.stepIndex >= spanLimitIdx) continue;
        const tr = st.tr;
        if (!tr) continue;
        if (tr.isServerRestart) spanSignals.serverRestart = true;
        if (tr.isCompaction) spanSignals.compaction = true;
        if (tr.isSettingsChange) spanSignals.settingsChange = true;
        if (st.stepType !== 'PLANNER_RESPONSE' && tr.media.length > 0) spanSignals.hasNewImage = true;
        if (st.stepType === 'USER_INPUT' && !spanUserSummary && tr.summaryLine) {
          spanUserSummary = tr.summaryLine;
        }
        accumulateStepCategories(runningCat, st, deltaCat);
      }

      if (primaryStepIdx !== null) {
        prevStepCursorIdx = Math.max(prevStepCursorIdx, primaryStepIdx);
      }

      const totalCtxTokens = gen.providerInputTokens !== null
        ? gen.providerInputTokens
        : (gen.contextUsedTokens || (gen.inputTokens + gen.cacheReadTokens));
      const deltaCtxTokens = gPos === 0 ? totalCtxTokens : (totalCtxTokens - prevGenTotalCtx);
      prevGenTotalCtx = totalCtxTokens;

      // 计算掉缓存检测与文件级归因
      const isConversationFirstCall = gPos === 0 && modelsSeen.size === 0;
      const prevModelState = modelsSeen.get(modelKey) || null;
      const hitRatePct = totalCtxTokens > 0
        ? Number(Math.min(100, Math.max(0, (gen.cacheReadTokens / totalCtxTokens) * 100)).toFixed(1))
        : null;

      if (!isConversationFirstCall && totalCtxTokens >= DEFAULT_MIN_DROP_CTX_TOKENS) {
        const isFullDrop = gen.cacheReadTokens === 0;
        const isSharpDrop = Boolean(
          prevModelState &&
          prevModelState.lastCtxTokens >= DEFAULT_MIN_DROP_CTX_TOKENS &&
          gen.cacheReadTokens < prevModelState.lastCtxTokens * 0.7 &&
          (gen.cacheReadTokens / totalCtxTokens) < 0.25
        );

        if (isFullDrop || isSharpDrop) {
          if (!prevModelState) {
            const attr = safeClassifyCacheDrop({
              prevGen: null,
              currGen: gen,
              prevTsMs: prevAnyTsMs,
              currTsMs: genTsMs,
              minDropCtxTokens: DEFAULT_MIN_DROP_CTX_TOKENS
            });
            genEvents.push({
              id: `cache-drop-${gen.idx}`,
              type: 'cache_drop',
              label: INSIGHTS_EVENT_LABELS.cache_drop,
              tsMs: genTsMs,
              stepIndex: primaryStepIdx,
              generationIdx: gen.idx,
              turnIndex: genTurnIndex,
              severity: 'info',
              summary: attr.detail || `${modelLabel} ${attr.label}`,
              cause: attr.cause,
              attribution: attr
            });
          } else {
            const idleMinutes = prevModelState.lastRequestMs
              ? Math.max(0, (genTsMs - prevModelState.lastRequestMs) / 60000)
              : Infinity;
            const modelSpanSignals = prevModelState.lastStepIdx !== null && prevModelState.lastStepIdx !== prevStepCursorIdx
              ? collectSignalsBetweenSteps(mergedSteps, prevModelState.lastStepIdx, endStepIdx ?? primaryStepIdx)
              : spanSignals;
            const prefixChanges = safeFindPrefixChanges(
              prevModelState.lastRequestMs || genTsMs - 60000,
              genTsMs,
              { dataDir, workspaceRoot: wsInfo.localPath || summary?.workspaceUris?.[0] || '' }
            );
            const attr = safeClassifyCacheDrop({
              prevGen: prevModelState.lastGen,
              currGen: gen,
              prevTsMs: prevModelState.lastRequestMs,
              currTsMs: genTsMs,
              idleMinutes,
              transcriptSignals: modelSpanSignals,
              prefixChanges,
              minDropCtxTokens: DEFAULT_MIN_DROP_CTX_TOKENS,
              unexpectedDropMaxIdleMinutes: DEFAULT_UNEXPECTED_DROP_IDLE_MIN
            });
            const isExpected = EXPECTED_DROP_CAUSES.has(attr.cause);
            if (!isExpected) {
              unexpectedDrops += 1;
              unexpectedWasteUsd = Number((unexpectedWasteUsd + (Number(attr.estimatedWasteUsd) || 0)).toFixed(4));
            }
            genEvents.push({
              id: `cache-drop-${gen.idx}`,
              type: 'cache_drop',
              label: INSIGHTS_EVENT_LABELS.cache_drop,
              tsMs: genTsMs,
              stepIndex: primaryStepIdx,
              generationIdx: gen.idx,
              turnIndex: genTurnIndex,
              severity: isExpected ? 'warn' : 'danger',
              summary: attr.detail || `${attr.label}（命中率 ${hitRatePct ?? 0}%）`,
              cause: attr.cause,
              attribution: attr
            });
          }
        }
      }

      // 构建当前步点的类别分布
      const { byCategory } = normalizeCategorySnapshot(runningCat, totalCtxTokens, localPrefix.totalTokens);

      const userSummaryText = spanUserSummary || (gPos === 0 ? '系统初始化或首轮上下文' : '继续工具执行与推理');
      const responseSummaryText = spanPlannerTools.length > 0
        ? `工具 ${spanPlannerTools.slice(0, 3).join(', ')}`
        : (spanPlannerPreview || `输出 ${formatCompactCount(gen.outputTokens)} tok`);
      const summaryLines = [
        `User: ${truncateInlineText(userSummaryText, SUMMARY_LINE_LIMIT)}`,
        `In: ${formatCompactCount(totalCtxTokens)} (cache ${hitRatePct ?? 0}%, ${deltaCtxTokens >= 0 ? '+' : ''}${formatCompactCount(deltaCtxTokens)})`,
        `Response: ${truncateInlineText(responseSummaryText, SUMMARY_LINE_LIMIT)}`
      ];

      genTimelinePoints.push({
        index: gPos,
        turnIndex: genTurnIndex,
        generationIdx: gen.idx,
        stepIndex: primaryStepIdx,
        stepIndices: [...stepIndices],
        tsMs: genTsMs,
        model: modelKey,
        modelLabel,
        totalCtxTokens,
        deltaCtxTokens,
        inputTokens: toSafeNonNegInt(gen.inputTokens),
        cacheReadTokens: toSafeNonNegInt(gen.cacheReadTokens),
        outputTokens: toSafeNonNegInt(gen.outputTokens),
        thinkingTokens: toSafeNonNegInt(gen.thinkingTokens),
        answerTokens: toSafeNonNegInt(gen.answerTokens),
        cacheHitRatePct: hitRatePct,
        estimatedCostUsd: genCost.totalUsd,
        ttftMs: typeof gen.ttftMs === 'number' ? gen.ttftMs : null,
        streamingMs: typeof gen.streamingMs === 'number' ? gen.streamingMs : null,
        retries: toSafeNonNegInt(gen.retries),
        byCategory,
        deltaByCategory: deltaCat,
        summaryLines,
        events: []
      });

      // 末尾剩余步骤统一在循环外并入最终 composition 估算
      prevAnyModelKey = modelKey;
      prevAnyModelLabel = modelLabel;
      prevAnyTsMs = genTsMs;
      modelsSeen.set(modelKey, {
        lastGen: gen,
        lastRequestMs: genTsMs,
        lastCtxTokens: totalCtxTokens,
        lastStepIdx: endStepIdx ?? primaryStepIdx
      });
    }

    // 处理最后一代起（>= prevStepCursorIdx）尚未纳入历史估算的步骤
    for (const st of mergedSteps) {
      if (st.stepIndex < prevStepCursorIdx) continue;
      accumulateStepCategories(runningCat, st, null);
    }

    // 合并所有事件并排序，然后挂接到对应的 step timeline point
    const allEvents = [...genEvents, ...stepEvents].sort((a, b) => {
      if (a.tsMs !== b.tsMs) return a.tsMs - b.tsMs;
      return (a.stepIndex ?? -1) - (b.stepIndex ?? -1);
    });

    const eventsByGenIdx = new Map();
    const unattachedEvents = [];
    for (const ev of allEvents) {
      let targetGen = ev.generationIdx;
      if (targetGen === null && ev.stepIndex !== null && stepToGenIdx.has(ev.stepIndex)) {
        targetGen = stepToGenIdx.get(ev.stepIndex);
      }
      if (targetGen !== null) {
        if (!eventsByGenIdx.has(targetGen)) eventsByGenIdx.set(targetGen, []);
        eventsByGenIdx.get(targetGen).push(ev);
      } else {
        unattachedEvents.push(ev);
      }
    }
    for (const pt of genTimelinePoints) {
      pt.events = eventsByGenIdx.get(pt.generationIdx) || [];
    }

    // 根据粒度生成最终 timeline
    let timeline;
    if (safeGranularity === 'step') {
      timeline = genTimelinePoints;
      if (unattachedEvents.length > 0 && timeline.length > 0) {
        timeline[0].events = [...unattachedEvents, ...timeline[0].events];
      }
    } else {
      timeline = buildTurnTimelinePoints(genTimelinePoints, unattachedEvents);
    }

    // 构造 ContextBrowserStepSummary 列表
    const stepsSummary = mergedSteps.map((st) => {
      const tr = st.tr;
      const toolNames = st.stepType === 'PLANNER_RESPONSE'
        ? (tr?.toolCalls || []).map((tc) => tc.name).filter(Boolean)
        : (genericLinkedTool.has(st.stepIndex) ? [genericLinkedTool.get(st.stepIndex)] : []);
      const mediaCount = tr?.media?.length || 0;
      const hasMedia = mediaCount > 0;
      const skillLoads = tr?.skillLoads || [];
      const gen = st.generationIdx !== null ? generations.find((g) => g.idx === st.generationIdx) : null;

      const thinkingTok = st.stepType === 'PLANNER_RESPONSE'
        ? (gen?.thinkingTokens || tr?.thinkingEstTokens || 0)
        : 0;
      const answerTok = st.stepType === 'PLANNER_RESPONSE'
        ? (gen?.answerTokens || tr?.contentEstTokens || 0)
        : 0;
      const estTokens = tr
        ? (tr.contentEstTokens + tr.thinkingEstTokens + tr.toolCallsEstTokens + mediaCount * MEDIA_FALLBACK_TOKENS)
        : (st.stepType === 'PLANNER_RESPONSE' && gen ? toSafeNonNegInt(gen.outputTokens) : 0);

      const category = mapStepCategory(st.stepType, {
        hasMedia,
        hasText: Boolean(tr?.hasText),
        hasSkillLoad: skillLoads.length > 0,
        thinkingTokens: thinkingTok,
        answerTokens: answerTok,
        hasToolCalls: toolNames.length > 0
      });

      const title = buildStepTitle(st.stepType, toolNames, hasMedia, skillLoads);
      const preview = tr?.preview || (
        genericLinkedCmdInfo.has(st.stepIndex)
          ? `命令：${genericLinkedCmdInfo.get(st.stepIndex)}`
          : title
      );
      const isCheckpointStep = st.stepType === 'CHECKPOINT' || st.stepType === 'COMPACTION' || st.stepType === 'SUMMARY';
      const deltaTokens = isCheckpointStep ? -Math.max(0, estTokens) : estTokens;

      const item = {
        stepIndex: st.stepIndex,
        turnIndex: st.turnIndex,
        generationIdx: st.generationIdx,
        stepType: st.stepType,
        category,
        status: st.status,
        tsMs: st.tsMs,
        durationMs: st.durationMs,
        role: mapStepRole(st.stepType),
        title,
        preview,
        estimatedTokens: estTokens,
        deltaTokens,
        thinkingTokens: thinkingTok,
        answerTokens: answerTok,
        hasMedia,
        mediaCount,
        hasError: Boolean(st.dbStep?.hasError || tr?.hasError || st.status === 'ERROR'),
        hasTruncatedContent: Boolean(tr?.hasTruncatedContent),
        hasFullDetail: Boolean(tr && (!tr.hasTruncatedContent || hasFullTranscript))
      };
      if (toolNames.length > 0) {
        item.toolName = toolNames[0];
        item.toolNames = toolNames;
      }
      return item;
    });

    // 汇总耗时（严格先判 typeof durationMs === 'number'）
    let toolDurationMs = 0;
    let totalStepDurationMs = 0;
    for (const st of mergedSteps) {
      if (typeof st.durationMs === 'number' && Number.isFinite(st.durationMs)) {
        totalStepDurationMs += st.durationMs;
        if (st.stepType === 'GENERIC') {
          toolDurationMs += st.durationMs;
        }
      }
    }
    const totalDurationMs = Math.round(Math.max(totalStepDurationMs, modelDurationMs + toolDurationMs));

    // 计算 Meta
    const firstTs = mergedSteps.find((s) => s.tsMs !== null)?.tsMs ?? (genTimelinePoints[0]?.tsMs ?? null);
    const lastStepTs = [...mergedSteps].reverse().find((s) => s.tsMs !== null)?.tsMs ?? null;
    const lastGenTs = genTimelinePoints.length > 0 ? genTimelinePoints[genTimelinePoints.length - 1].tsMs : null;
    const lastActiveMs = Math.max(lastStepTs || 0, lastGenTs || 0, summary?.lastModifiedMs || 0) || null;

    const latestGen = [...generations].reverse().find((g) => (g.providerInputTokens ?? 0) > 0 || (g.contextUsedTokens ?? 0) > 0) ||
      generations[generations.length - 1] || null;
    const latestModel = latestGen?.normalizedModel || normalizeModelId(latestGen?.modelName || '') || latestGen?.modelName || '';
    const latestModelLabel = formatModelLabel(latestGen?.modelName || latestModel) || latestGen?.modelName || latestModel || '';

    const meta = {
      conversationId,
      title: summary?.title || mergedSteps.find((s) => s.stepType === 'USER_INPUT')?.tr?.summaryLine || conversationId,
      workspaceName: wsInfo.name,
      workspacePath: wsInfo.path,
      workspaceUris: summary?.workspaceUris || [],
      model: latestModel,
      modelLabel: latestModelLabel,
      status: summary?.status || (mergedSteps[mergedSteps.length - 1]?.status || 'IDLE'),
      isRunning: Boolean(summary?.isRunning),
      isChild: Boolean(summary && (summary.parentConversationId || summary.agentName)),
      agentName: summary?.agentName || '',
      parentConversationId: summary?.parentConversationId || '',
      createdAtMs: firstTs,
      lastActiveMs,
      childCount
    };

    // 计算 Stats
    const totalInputTokens = totalUncachedInput + totalCacheRead;
    const turnsFromSteps = mergedSteps.reduce((maxT, s) => Math.max(maxT, s.turnIndex), 0);
    const turnsCount = Math.max(
      turnsFromSteps,
      (!hasExplicitUserInputs && !hasTranscript) ? generations.length : (generations.length > 0 || mergedSteps.length > 0 ? 1 : 0)
    );
    const stats = {
      turnsCount,
      generationsCount: generations.length,
      stepsCount: mergedSteps.length || summary?.stepCount || 0,
      estimatedCostUsd: Number(costTotalUsd.toFixed(6)),
      costBreakdown: {
        inputUsd: Number(costInputUsd.toFixed(6)),
        cacheUsd: Number(costCacheUsd.toFixed(6)),
        outputUsd: Number(costOutputUsd.toFixed(6)),
        totalUsd: Number(costTotalUsd.toFixed(6))
      },
      totalInputTokens,
      uncachedInputTokens: totalUncachedInput,
      cacheReadTokens: totalCacheRead,
      outputTokens: totalOutput,
      thinkingTokens: totalThinking,
      answerTokens: totalAnswer,
      cacheHitRatePct: totalInputTokens > 0
        ? Number(Math.min(100, Math.max(0, (totalCacheRead / totalInputTokens) * 100)).toFixed(1))
        : null,
      unexpectedDrops,
      unexpectedWasteUsd,
      totalDurationMs,
      modelDurationMs: Math.round(modelDurationMs),
      toolDurationMs: Math.round(toolDurationMs),
      avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : null,
      avgStreamingMs: streamingCount > 0 ? Math.round(streamingSum / streamingCount) : null
    };

    // 计算 Composition（服务端权威总量 + 静态前缀拆本机规则与宿主底座）
    let contextMaxTokens = 0;
    for (let i = generations.length - 1; i >= 0; i--) {
      if (generations[i].contextMaxTokens > 0) {
        contextMaxTokens = generations[i].contextMaxTokens;
        break;
      }
    }
    const authoritativeRaw = latestGen
      ? (latestGen.providerInputTokens !== null && latestGen.providerInputTokens > 0
          ? latestGen.providerInputTokens
          : toSafeNonNegInt(latestGen.contextUsedTokens))
      : 0;

    // 复制并按需缩放历史估算，确保历史分布之和不超过权威总量
    const rawHistorySum = Object.values(runningCat).reduce((a, b) => a + b, 0);
    const authoritativeUsedTokens = authoritativeRaw > 0 ? authoritativeRaw : rawHistorySum;
    const {
      scaled: scaledHistory,
      staticPrefixTotalTokens,
      localPrefixTokens,
      hostPrefixTokens
    } = normalizeCategorySnapshot(runningCat, authoritativeUsedTokens, localPrefix.totalTokens);
    const effectiveStaticPrefixTotal = authoritativeRaw > 0 ? staticPrefixTotalTokens : 0;
    const effectiveLocalPrefix = authoritativeRaw > 0 ? localPrefixTokens : 0;
    const effectiveHostPrefix = authoritativeRaw > 0 ? hostPrefixTokens : 0;
    const freeTokens = contextMaxTokens > 0 ? Math.max(0, contextMaxTokens - authoritativeUsedTokens) : 0;
    const shareDenom = contextMaxTokens > 0
      ? Math.max(contextMaxTokens, authoritativeUsedTokens)
      : Math.max(1, authoritativeUsedTokens);

    const localKindChildren = [];
    const kindLabels = {
      rule: '规则文件',
      skill: '技能目录摘要',
      plugin: '插件配置清单',
      mcp: 'MCP 服务配置'
    };
    const rawTotalLocalPrefix = toSafeNonNegInt(localPrefix.totalTokens);
    if (effectiveLocalPrefix > 0 && rawTotalLocalPrefix > 0) {
      if (effectiveLocalPrefix < rawTotalLocalPrefix) {
        const scaledItems = [];
        let assigned = 0;
        let maxIdx = -1;
        let maxTok = -1;
        for (const [kKind, label] of Object.entries(kindLabels)) {
          const kTok = toSafeNonNegInt(localPrefix.byKind?.[kKind]?.tokens);
          if (kTok <= 0) continue;
          const scaled = Math.floor((kTok / rawTotalLocalPrefix) * effectiveLocalPrefix);
          assigned += scaled;
          scaledItems.push({ label, tokens: scaled, rawTokens: kTok });
          if (kTok > maxTok) {
            maxTok = kTok;
            maxIdx = scaledItems.length - 1;
          }
        }
        const remainder = effectiveLocalPrefix - assigned;
        if (remainder > 0 && maxIdx >= 0) {
          scaledItems[maxIdx].tokens += remainder;
        }
        for (const item of scaledItems) {
          if (item.tokens > 0) {
            localKindChildren.push({ label: item.label, tokens: item.tokens });
          }
        }
      } else {
        for (const [kKind, label] of Object.entries(kindLabels)) {
          const kTok = toSafeNonNegInt(localPrefix.byKind?.[kKind]?.tokens);
          if (kTok > 0) {
            localKindChildren.push({ label, tokens: kTok });
          }
        }
      }
    }

    const tokenBySegmentKey = {
      prefixLocal: effectiveLocalPrefix,
      prefixHost: effectiveHostPrefix,
      user: scaledHistory.user,
      system: scaledHistory.system,
      skills: scaledHistory.skills,
      thinking: scaledHistory.thinking,
      answer: scaledHistory.answer,
      tools: scaledHistory.tools,
      media: scaledHistory.media,
      free: freeTokens
    };

    const segments = CONTEXT_CATEGORY_META.map((catMeta) => {
      const tokens = toSafeNonNegInt(tokenBySegmentKey[catMeta.key]);
      const seg = {
        key: catMeta.key,
        label: catMeta.label,
        tone: catMeta.tone,
        tokens,
        sharePct: shareDenom > 0 ? Number(((tokens / shareDenom) * 100).toFixed(1)) : 0,
        estimated: catMeta.key !== 'free'
      };
      if (catMeta.key === 'prefixLocal') {
        seg.detail = '本机规则、技能目录与插件/MCP 静态前缀（磁盘估算）';
        if (localKindChildren.length > 0) seg.children = localKindChildren;
      } else if (catMeta.key === 'prefixHost') {
        seg.detail = '宿主内置底座（服务端权威总量减去历史与本机前缀后的余量，不估算不可见原文）';
      }
      return seg;
    });

    let nativeBreakdown = [];
    for (let i = generations.length - 1; i >= 0; i--) {
      if (Array.isArray(generations[i].contextCategories) && generations[i].contextCategories.length > 0) {
        nativeBreakdown = generations[i].contextCategories;
        break;
      }
    }

    const composition = {
      authoritativeUsedTokens,
      contextMaxTokens,
      fillPct: contextMaxTokens > 0
        ? Number(Math.min(100, Math.max(0, (authoritativeUsedTokens / contextMaxTokens) * 100)).toFixed(1))
        : null,
      staticPrefixTotalTokens: effectiveStaticPrefixTotal,
      localPrefixTokens: effectiveLocalPrefix,
      hostPrefixTokens: effectiveHostPrefix,
      segments,
      localPrefixFiles: localPrefix.files,
      nativeBreakdown
    };

    const response = {
      schemaVersion: INSIGHTS_SCHEMA_VERSION,
      found: true,
      meta,
      stats,
      composition,
      timeline,
      events: allEvents,
      steps: stepsSummary,
      fileActivity,
      commandActivity: {
        totalCommands: commandExecutions.length,
        errorCount: commandErrorCount,
        programs,
        executions: commandExecutions
      },
      available
    };

    setLruEntry(cacheKey, cacheStamp, response);
    return response;
  } catch {
    return buildEmptySessionResponse(available);
  }
}

function buildEmptyStepDetailResponse(conversationId, stepIndex) {
  return {
    schemaVersion: INSIGHTS_SCHEMA_VERSION,
    found: false,
    conversationId: String(conversationId || ''),
    stepIndex: Number.isInteger(stepIndex) ? stepIndex : -1,
    stepType: 'UNKNOWN',
    category: 'system',
    role: 'system',
    status: 'UNKNOWN',
    tsMs: null,
    durationMs: null,
    model: '',
    text: '',
    thinking: '',
    toolCalls: [],
    toolOutput: '',
    media: [],
    truncated: false,
    source: 'sqlite_only',
    tokens: {
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      answerTokens: 0,
      estimatedTokens: 0
    }
  };
}

/**
 * 扫描单个 JSONL 文件中指定 step_index 集合（找到后立即停止，绝不整读大文件）
 */
function scanTargetStepsInJsonl(filePath, targetStepIndex, { maxRelatedGenerics = 0 } = {}) {
  let targetEntry = null;
  const relatedGenerics = [];
  let collectingRelated = false;
  let seqFallback = 0;

  scanJsonlLines(filePath, (entry) => {
    const idx = Number.isInteger(entry.step_index) ? entry.step_index : seqFallback;
    seqFallback = Math.max(seqFallback + 1, idx + 1);

    if (idx === targetStepIndex) {
      targetEntry = entry;
      const typeUpper = String(entry.type || '').toUpperCase();
      const tcCount = Array.isArray(entry.tool_calls) ? entry.tool_calls.length : 0;
      if (typeUpper === 'PLANNER_RESPONSE' && (tcCount > 0 || maxRelatedGenerics > 0)) {
        collectingRelated = true;
        return true;
      }
      return false;
    }

    if (collectingRelated && idx > targetStepIndex) {
      const typeUpper = String(entry.type || '').toUpperCase();
      if (typeUpper === 'PLANNER_RESPONSE' || typeUpper === 'USER_INPUT') {
        return false;
      }
      if (typeUpper === 'GENERIC') {
        relatedGenerics.push(entry);
        const limit = maxRelatedGenerics || (Array.isArray(targetEntry?.tool_calls) ? targetEntry.tool_calls.length : 0);
        if (relatedGenerics.length >= limit) {
          return false;
        }
      }
    }
    return true;
  });

  return { targetEntry, relatedGenerics };
}

/**
 * 按需展开单步明细，必要时流式扫描 transcript_full.jsonl 还原被截断的字段
 */
export function readSessionStepDetail(
  conversationId,
  stepIndex,
  { appDataDir, includeFull = false } = {}
) {
  if (!isSafeConversationId(conversationId) || !Number.isInteger(stepIndex) || stepIndex < 0) {
    return buildEmptyStepDetailResponse(conversationId, stepIndex);
  }

  try {
    const appRootDir = getAntigravityRoot(appDataDir);
    const dbPath = join(appRootDir, 'conversations', `${conversationId}.db`);
    const transcriptPath = join(appRootDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
    const fullTranscriptPath = join(appRootDir, 'brain', conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');

    const summaries = readConversationSummaries({ appDataDir });
    const summary = summaries.find((s) => s.conversationId === conversationId) || null;
    const wsInfo = selectPreferredWorkspace(summary);

    const dbSteps = existsSync(dbPath)
      ? readConversationSteps(conversationId, { appDataDir, includePayload: false })
      : [];
    const dbStep = dbSteps.find((s) => s.idx === stepIndex) || null;
    const generations = existsSync(dbPath)
      ? readConversationGenerations(conversationId, { appDataDir })
      : [];
    const matchedGen = generations.find((g) => Array.isArray(g.stepIndices) && g.stepIndices.includes(stepIndex)) || null;

    let source = 'sqlite_only';
    let targetEntry = null;
    let relatedGenerics = [];

    if (existsSync(transcriptPath)) {
      const scanned = scanTargetStepsInJsonl(transcriptPath, stepIndex);
      targetEntry = scanned.targetEntry;
      relatedGenerics = scanned.relatedGenerics;
      if (targetEntry) {
        source = 'transcript';
      }
    }

    const needsFullRestore = Boolean(
      includeFull &&
      existsSync(fullTranscriptPath) &&
      (
        !targetEntry ||
        hasTruncatedMarker(targetEntry) ||
        relatedGenerics.some((g) => hasTruncatedMarker(g))
      )
    );

    if (needsFullRestore) {
      const tcLen = Array.isArray(targetEntry?.tool_calls) ? targetEntry.tool_calls.length : 0;
      const fullScanned = scanTargetStepsInJsonl(fullTranscriptPath, stepIndex, {
        maxRelatedGenerics: tcLen
      });
      if (fullScanned.targetEntry) {
        targetEntry = fullScanned.targetEntry;
        relatedGenerics = fullScanned.relatedGenerics;
        source = 'transcript_full';
      }
    }

    if (!targetEntry && !dbStep) {
      return buildEmptyStepDetailResponse(conversationId, stepIndex);
    }

    const stepType = targetEntry?.type
      ? String(targetEntry.type).toUpperCase()
      : normalizeDbStepType(dbStep?.stepType);
    const status = targetEntry?.status
      ? String(targetEntry.status).toUpperCase()
      : normalizeDbStatus(dbStep?.status);
    const tsMs = dbStep?.timestampMs ?? parseIsoTimestampMs(targetEntry?.created_at);
    const durationMs = typeof dbStep?.timings?.durationMs === 'number' ? dbStep.timings.durationMs : null;
    const model = String(targetEntry?.model || matchedGen?.modelName || '').trim();

    let remainingBudget = MAX_STEP_DETAIL_CHARS;
    let overBudget = false;
    const takeBudget = (raw) => {
      const { text: sliced, wasTruncated } = truncateBudgetText(String(raw || ''), remainingBudget);
      remainingBudget = Math.max(0, remainingBudget - sliced.length);
      if (wasTruncated) overBudget = true;
      return sliced;
    };

    const rawText = targetEntry
      ? (stepType === 'GENERIC' ? '' : String(targetEntry.content || ''))
      : '';
    const rawThinking = targetEntry ? String(targetEntry.thinking || '') : '';
    const rawToolOutput = targetEntry && stepType === 'GENERIC'
      ? String(targetEntry.content || '')
      : '';

    const text = takeBudget(rawText);
    const thinking = takeBudget(rawThinking);

    const toolCalls = [];
    const rawToolCalls = Array.isArray(targetEntry?.tool_calls) ? targetEntry.tool_calls : [];
    const outputSnippets = [];
    for (let i = 0; i < rawToolCalls.length; i++) {
      const tc = rawToolCalls[i];
      if (!tc || typeof tc !== 'object') continue;
      const matchedGeneric = relatedGenerics[i] || null;
      const tcRawArgs = tc.args ?? tc.arguments ?? tc.input;
      const argsText = takeBudget(serializeToolArgs(tcRawArgs));
      const rawRes = matchedGeneric ? String(matchedGeneric.content || '') : '';
      const resultText = matchedGeneric ? takeBudget(rawRes) : undefined;
      if (resultText) outputSnippets.push(resultText);
      const isErr = Boolean(
        matchedGeneric?.error ||
        String(matchedGeneric?.status || '').toUpperCase() === 'ERROR'
      );
      const tcTruncated = (matchedGeneric && hasTruncatedMarker(matchedGeneric)) ||
        (typeof tcRawArgs === 'string' && tcRawArgs.includes('<truncated'));

      const item = {
        name: String(tc.name || 'tool'),
        argsText
      };
      if (tc.id !== undefined) item.id = String(tc.id);
      if (resultText !== undefined) item.resultText = resultText;
      if (isErr) item.isError = true;
      if (tcTruncated) item.truncated = true;
      toolCalls.push(item);
    }

    const toolOutput = rawToolOutput
      ? takeBudget(rawToolOutput)
      : outputSnippets.join('\n---\n');

    const media = targetEntry
      ? parseMediaEntries(targetEntry, wsInfo.localPath, appRootDir, conversationId)
      : [];

    const hasSkillLoad = Boolean(
      targetEntry && (
        extractSkillLoadsFromText(rawText).length > 0 ||
        rawToolCalls.some((tc) => {
          if (tc?.name !== 'read_file') return false;
          const a = unwrapToolArgsObject(tc?.args ?? tc?.arguments ?? tc?.input);
          return Boolean(extractSkillNameFromPath(a.Path || a.path));
        })
      )
    );

    const thinkingTokens = (matchedGen && matchedGen.thinkingTokens > 0)
      ? matchedGen.thinkingTokens
      : estimateTextTokens(rawThinking);
    const answerTokens = (matchedGen && matchedGen.answerTokens > 0)
      ? matchedGen.answerTokens
      : estimateTextTokens(rawText);
    const category = mapStepCategory(stepType, {
      hasMedia: media.length > 0,
      hasText: rawText.trim().length > 0,
      hasSkillLoad,
      thinkingTokens,
      answerTokens,
      hasToolCalls: toolCalls.length > 0
    });

    const inputTokens = matchedGen?.inputTokens ?? toSafeNonNegInt(targetEntry?.input_tokens);
    const cacheReadTokens = matchedGen?.cacheReadTokens ?? toSafeNonNegInt(targetEntry?.cache_read_tokens);
    const outputTokens = matchedGen?.outputTokens ?? toSafeNonNegInt(targetEntry?.output_tokens);
    const estimatedTokens =
      estimateTextTokens(rawText) +
      estimateTextTokens(rawThinking) +
      estimateTextTokens(toolCalls.map((c) => `${c.name}\n${c.argsText}`).join('\n')) +
      estimateTextTokens(rawToolOutput || outputSnippets.join('\n')) +
      media.length * MEDIA_FALLBACK_TOKENS;

    const entryStillTruncated = Boolean(
      overBudget ||
      hasTruncatedMarker(targetEntry) ||
      relatedGenerics.some((g) => hasTruncatedMarker(g))
    );

    return {
      schemaVersion: INSIGHTS_SCHEMA_VERSION,
      found: true,
      conversationId,
      stepIndex,
      stepType,
      category,
      role: mapStepRole(stepType),
      status,
      tsMs,
      durationMs,
      model,
      text,
      thinking,
      toolCalls,
      toolOutput,
      media,
      truncated: entryStillTruncated,
      source,
      tokens: {
        inputTokens,
        cacheReadTokens,
        outputTokens,
        thinkingTokens,
        answerTokens,
        estimatedTokens
      }
    };
  } catch {
    return buildEmptyStepDetailResponse(conversationId, stepIndex);
  }
}

function makePreviewError(code, error, rawPath = '') {
  const cleaned = String(rawPath || '').replace(/\\/g, '/');
  return {
    schemaVersion: INSIGHTS_SCHEMA_VERSION,
    ok: false,
    error,
    code,
    path: cleaned,
    displayPath: cleaned,
    name: basename(cleaned) || cleaned,
    kind: 'text',
    language: 'text',
    mimeType: 'application/octet-stream',
    bytes: 0,
    truncated: false
  };
}

/**
 * 向上回溯最近存在祖先并执行 realpathSync，用于阻断不存在子路径借由父级符号链接逃逸
 */
function resolveRealPathWithAncestor(candidatePath) {
  const missing = [];
  let current = resolve(candidatePath);
  while (true) {
    let lst;
    try {
      lst = lstatSync(current);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        const parent = dirname(current);
        if (parent === current) return null;
        missing.unshift(basename(current));
        current = parent;
        continue;
      }
      return null;
    }

    try {
      const realBase = realpathSync(current);
      if (lst.isSymbolicLink() || missing.length === 0) {
        return missing.length > 0 ? join(realBase, ...missing) : realBase;
      }
      return join(realBase, ...missing);
    } catch {
      return null;
    }
  }
}

function resolveExistingRealDir(rawDir) {
  if (typeof rawDir !== 'string' || !rawDir.trim()) return null;
  const trimmed = rawDir.trim();
  if (isRemoteWorkspaceUri(trimmed)) return null;
  const decoded = /^file:\/\//i.test(trimmed) ? parseWorkspaceUri(trimmed).path : trimmed;
  if (!decoded || CONTROL_CHAR_REGEX.test(decoded)) return null;
  const st = safeStat(decoded);
  if (!st || !st.isDirectory()) return null;
  try {
    return {
      dir: realpathSync(decoded),
      rawDir: resolve(decoded)
    };
  } catch {
    return null;
  }
}

function pushUniqueRoot(roots, seen, kind, resolvedObj) {
  if (!resolvedObj || !resolvedObj.dir) return;
  const rawPart = resolvedObj.rawDir || resolvedObj.dir;
  const key = process.platform === 'win32'
    ? `${kind}:${resolvedObj.dir.toLowerCase()}:${rawPart.toLowerCase()}`
    : `${kind}:${resolvedObj.dir}:${rawPart}`;
  if (!seen.has(key)) {
    seen.add(key);
    roots.push({ kind, dir: resolvedObj.dir, rawDir: rawPart });
  }
}

function collectAllowedLocalRoots({
  conversationId,
  workspaceRoot,
  appDataDir,
  allowUnboundWorkspaceRoot = true
}) {
  const roots = [];
  const seen = new Set();

  const summaries = readConversationSummaries({ appDataDir });
  const summaryById = new Map();
  for (const s of summaries) {
    if (s?.conversationId) summaryById.set(s.conversationId, s);
  }
  const summary = summaryById.get(conversationId) || null;
  const summaryFound = Boolean(summary);

  let candidateUris = Array.isArray(summary?.workspaceUris)
    ? summary.workspaceUris.filter((u) => typeof u === 'string' && u.trim())
    : [];
  if (summary && candidateUris.length === 0) {
    const visitedIds = new Set([conversationId]);
    let cursorId = String(summary.parentConversationId || '').trim();
    for (let hop = 0; hop < 8 && cursorId && !visitedIds.has(cursorId); hop++) {
      visitedIds.add(cursorId);
      const ancestor = summaryById.get(cursorId);
      if (!ancestor) break;
      const ancestorUris = Array.isArray(ancestor.workspaceUris)
        ? ancestor.workspaceUris.filter((u) => typeof u === 'string' && u.trim())
        : [];
      if (ancestorUris.length > 0) {
        candidateUris = ancestorUris;
        break;
      }
      cursorId = String(ancestor.parentConversationId || '').trim();
    }
  }

  const summaryLocalRoots = [];
  for (const uri of candidateUris) {
    const resolvedDir = resolveExistingRealDir(uri);
    if (resolvedDir) summaryLocalRoots.push(resolvedDir);
  }

  const hasExplicitWs = typeof workspaceRoot === 'string' && workspaceRoot.trim().length > 0;
  if (summaryFound || !allowUnboundWorkspaceRoot) {
    if (hasExplicitWs) {
      if (!isRemoteWorkspaceUri(workspaceRoot)) {
        const explicit = resolveExistingRealDir(workspaceRoot);
        if (explicit && summaryLocalRoots.some((sr) => isPathInsideDirectory(sr.dir, explicit.dir))) {
          pushUniqueRoot(roots, seen, 'workspace', explicit);
        }
      }
      // 未命中 summaryLocalRoots 时不添加任何 workspace root，也不回退其他工作区
    } else {
      for (const sr of summaryLocalRoots) {
        pushUniqueRoot(roots, seen, 'workspace', sr);
      }
    }
  } else if (hasExplicitWs) {
    const explicit = resolveExistingRealDir(workspaceRoot);
    if (explicit) {
      pushUniqueRoot(roots, seen, 'workspace', explicit);
    }
  }

  const explicitWorkspaceRejected = hasExplicitWs && !roots.some((r) => r.kind === 'workspace');

  const appRootDir = getAntigravityRoot(appDataDir);
  const brainDir = join(appRootDir, 'brain', conversationId);
  const resolvedBrain = resolveExistingRealDir(brainDir);
  if (resolvedBrain) {
    pushUniqueRoot(roots, seen, 'brain', resolvedBrain);
  }

  return { roots, appRootDir, explicitWorkspaceRejected };
}

/**
 * 安全只读预览工作区代码/Markdown 或会话图片附件（严格隔离目录穿越、远端路径与符号链接逃逸）
 */
export function previewSessionFile({
  conversationId,
  filePath,
  workspaceRoot,
  appDataDir,
  allowUnboundWorkspaceRoot = true
} = {}) {
  if (!isSafeConversationId(conversationId)) {
    return makePreviewError('INVALID_PATH', '会话标识无效。', filePath);
  }
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return makePreviewError('INVALID_PATH', '文件路径不能为空。');
  }
  if (CONTROL_CHAR_REGEX.test(filePath)) {
    return makePreviewError('INVALID_PATH', '文件路径包含非法控制字符或空字节。', filePath);
  }

  let normalizedInput = filePath.trim();
  if (/^(?:vscode-remote|ssh|https?|ftp):\/\//i.test(normalizedInput)) {
    return makePreviewError('INVALID_PATH', '仅支持预览本机文件，不支持远端或网络地址。', normalizedInput);
  }
  if (/^file:\/\//i.test(normalizedInput)) {
    normalizedInput = parseWorkspaceUri(normalizedInput).path;
    if (!normalizedInput) {
      return makePreviewError('INVALID_PATH', '无法解析本地 file:// 文件路径。', filePath);
    }
  }
  if (/^[A-Za-z]:(?![\\/])/.test(normalizedInput)) {
    return makePreviewError('INVALID_PATH', '不支持盘符相对路径，请传入完整绝对路径或工作区相对路径。', normalizedInput);
  }

  const { roots, appRootDir, explicitWorkspaceRejected } = collectAllowedLocalRoots({
    conversationId,
    workspaceRoot,
    appDataDir,
    allowUnboundWorkspaceRoot
  });

  if (roots.length === 0) {
    return makePreviewError('OUT_OF_BOUNDS', '当前会话无合法本机工作区或附件目录边界。', normalizedInput);
  }

  const isAbsInput = isAbsolute(normalizedInput) || /^[A-Za-z]:[\\/]/.test(normalizedInput);
  let matchedCandidate = '';
  let matchedRoot = null;

  if (isAbsInput) {
    const absCandidate = resolve(normalizedInput);
    const lexicalRoot = roots.find(
      (r) => isPathInsideDirectory(r.dir, absCandidate) || isPathInsideDirectory(r.rawDir, absCandidate)
    );
    if (!lexicalRoot) {
      return makePreviewError('OUT_OF_BOUNDS', '文件路径超出工作区及会话附件白名单边界。', absCandidate);
    }
    matchedCandidate = absCandidate;
    matchedRoot = lexicalRoot;
  } else {
    if (explicitWorkspaceRejected) {
      return makePreviewError('OUT_OF_BOUNDS', '工作区路径不在当前会话允许的本地边界内。', normalizedInput);
    }
    // 相对路径优先在工作区根内尝试，未命中时再试会话附件目录（若词法阶段即穿越出当前根则立即拒绝）
    const wsRoots = roots.filter((r) => r.kind === 'workspace');
    const brainRoots = roots.filter((r) => r.kind === 'brain');
    const orderedRoots = [...wsRoots, ...brainRoots];

    for (const r of orderedRoots) {
      const relCandidate = resolve(r.dir, normalizedInput);
      if (!isPathInsideDirectory(r.dir, relCandidate)) {
        return makePreviewError('OUT_OF_BOUNDS', '相对路径存在越界目录穿越。', normalizedInput);
      }
      if (!matchedCandidate) {
        matchedCandidate = relCandidate;
        matchedRoot = r;
      }
      if (existsSync(relCandidate)) {
        matchedCandidate = relCandidate;
        matchedRoot = r;
        break;
      }
    }
  }

  if (!matchedCandidate || !matchedRoot) {
    return makePreviewError('OUT_OF_BOUNDS', '文件路径不在允许的根目录范围内。', normalizedInput);
  }

  const realTarget = resolveRealPathWithAncestor(matchedCandidate);
  if (!realTarget || !roots.some((r) => isPathInsideDirectory(r.dir, realTarget))) {
    return makePreviewError('OUT_OF_BOUNDS', '目标真实路径通过符号链接逃逸出安全边界。', matchedCandidate);
  }

  let st;
  try {
    st = statSync(realTarget);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return makePreviewError('NOT_FOUND', '目标文件不存在。', matchedCandidate);
    }
    return makePreviewError('NOT_FOUND', '目标文件无法访问。', matchedCandidate);
  }

  if (!st.isFile()) {
    return makePreviewError('INVALID_PATH', '预览目标必须是普通文件而非目录。', matchedCandidate);
  }

  const wsRootPath = matchedRoot.kind === 'workspace'
    ? matchedRoot.dir
    : (roots.find((r) => r.kind === 'workspace')?.dir || '');
  const displayPath = formatDisplayPath(realTarget, wsRootPath, appRootDir, conversationId);
  const fileName = basename(realTarget) || realTarget;
  const ext = extname(realTarget).toLowerCase();
  const cleanRealPath = realTarget.replace(/\\/g, '/');

  // 图片分支
  if (IMAGE_MIME_BY_EXT.has(ext)) {
    const mimeType = IMAGE_MIME_BY_EXT.get(ext);
    if (st.size > MAX_PREVIEW_IMAGE_BYTES) {
      return {
        schemaVersion: INSIGHTS_SCHEMA_VERSION,
        ok: false,
        error: `图片大小超出 ${Math.round(MAX_PREVIEW_IMAGE_BYTES / (1024 * 1024))}MB 上限。`,
        code: 'TOO_LARGE',
        path: cleanRealPath,
        displayPath,
        name: fileName,
        kind: 'image',
        language: ext.slice(1),
        mimeType,
        bytes: st.size,
        truncated: false
      };
    }

    try {
      const buf = readFileSync(realTarget);
      return {
        schemaVersion: INSIGHTS_SCHEMA_VERSION,
        ok: true,
        path: cleanRealPath,
        displayPath,
        name: fileName,
        kind: 'image',
        language: ext.slice(1),
        mimeType,
        bytes: buf.length,
        truncated: false,
        dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`
      };
    } catch {
      return makePreviewError('NOT_FOUND', '读取图片文件失败。', realTarget);
    }
  }

  // 非图片二进制扩展名阻断
  if (KNOWN_BINARY_EXTS.has(ext)) {
    return {
      schemaVersion: INSIGHTS_SCHEMA_VERSION,
      ok: false,
      error: '暂不支持预览二进制文件。',
      code: 'BINARY_UNSUPPORTED',
      path: cleanRealPath,
      displayPath,
      name: fileName,
      kind: 'text',
      language: 'binary',
      mimeType: 'application/octet-stream',
      bytes: st.size,
      truncated: false
    };
  }

  if (st.size > MAX_PREVIEW_FILE_BYTES) {
    return {
      schemaVersion: INSIGHTS_SCHEMA_VERSION,
      ok: false,
      error: `文件体积超出 ${Math.round(MAX_PREVIEW_FILE_BYTES / 1024)}KB 预览上限。`,
      code: 'TOO_LARGE',
      path: cleanRealPath,
      displayPath,
      name: fileName,
      kind: MARKDOWN_EXTS.has(ext) ? 'markdown' : (CODE_LANG_BY_EXT.has(ext) ? 'code' : 'text'),
      language: MARKDOWN_EXTS.has(ext) ? 'md' : (CODE_LANG_BY_EXT.get(ext) || 'text'),
      mimeType: 'text/plain; charset=utf-8',
      bytes: st.size,
      truncated: false
    };
  }

  let buf;
  try {
    buf = readFileSync(realTarget);
  } catch {
    return makePreviewError('NOT_FOUND', '读取文件失败。', realTarget);
  }

  if (buf.includes(0)) {
    return {
      schemaVersion: INSIGHTS_SCHEMA_VERSION,
      ok: false,
      error: '检测到二进制空字节，不支持文本预览。',
      code: 'BINARY_UNSUPPORTED',
      path: cleanRealPath,
      displayPath,
      name: fileName,
      kind: 'text',
      language: 'binary',
      mimeType: 'application/octet-stream',
      bytes: buf.length,
      truncated: false
    };
  }

  const content = buf.toString('utf8');
  const isMarkdown = MARKDOWN_EXTS.has(ext);
  const codeLang = CODE_LANG_BY_EXT.get(ext);
  const kind = isMarkdown ? 'markdown' : (codeLang ? 'code' : 'text');
  const language = isMarkdown ? 'md' : (codeLang || 'text');
  const mimeType = isMarkdown ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8';
  const lineCount = content ? content.split(/\r?\n/).length : 0;

  return {
    schemaVersion: INSIGHTS_SCHEMA_VERSION,
    ok: true,
    path: cleanRealPath,
    displayPath,
    name: fileName,
    kind,
    language,
    mimeType,
    bytes: buf.length,
    truncated: false,
    content,
    lineCount
  };
}
