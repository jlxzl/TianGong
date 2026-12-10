/**
 * 天工（TianGong）跨端记忆桥接模块（C8）
 * - 只读扫描 ~/.claude/projects/<encoded>/memory/*.md、项目根 CLAUDE.md、
 *   docs/review-checklist.md、.claude/review-checklist.md 与 .claude/tiangong-memory.json
 * - 路径解析与哈希严格复用 workspace-key.mjs（realpath + Windows 盘符小写 + worktree 折叠）
 * - 增量同步状态落盘 ${PLUGIN_DATA}/projects/<workspaceHash>/bridge-state.json（原子写、无 BOM）
 * - 零第三方运行时依赖，全链路 Fail-Open，严格不改写任何外部原文件
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry } from './atomic-fs.mjs';
import { ERROR_SIGNAL_RE, computeErrorFingerprint } from './error-fingerprint.mjs';
import {
  MAX_FULL_GUIDANCE_CHARS,
  MAX_MEMORY_ERROR_SIGNATURES,
  MAX_MEMORY_GLOBS,
  MAX_MEMORY_KEYWORDS,
  MAX_MEMORY_TITLE_CHARS
} from './evolution-contract.mjs';
import { resolvePluginDataDir } from './friction-log.mjs';
import { normalizeWorkspaceRoot, workspaceHash } from './workspace-key.mjs';

export const MAX_BRIDGE_FILE_BYTES = 256 * 1024;
export const MAX_BRIDGE_KEYWORDS = 8;

const JSONL_HEAD_PROBE_BYTES = 16 * 1024;
const JSONL_HEAD_MAX_BYTES = 64 * 1024;
const JSONL_MAX_HEAD_LINES = 32;
const JSONL_MAX_FILES_PER_DIR = 5;

const MAX_DECODE_VISITS = 256;
const MAX_DECODE_DEPTH = 24;
const MAX_DECODE_DIR_ENTRIES = 1000;
const MAX_FALLBACK_SPLIT_PROBES = 64;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const COMMON_FILE_EXT_RE =
  /\.(?:mjs|cjs|js|jsx|ts|tsx|json|jsonc|jsonl|md|mdx|txt|yml|yaml|toml|ini|cfg|conf|xml|html|htm|css|scss|less|cs|csproj|sln|vb|fs|py|pyi|go|rs|java|kt|c|cc|cpp|h|hpp|sh|bash|zsh|ps1|psm1|bat|cmd|sql|db|sqlite|vue|svelte|astro|proto|graphql|gql|lock|env|log|csv|tsv|png|jpg|jpeg|svg|pdf|docx|xlsx|pptx)$/i;

/**
 * 去除 UTF-8 BOM 前缀（仅用于 Markdown 宽容读取；JSON 镜像文件遇到 BOM 须严格拒绝）
 */
function stripUtf8BomText(text) {
  if (typeof text !== 'string') return '';
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * 检测原始 Buffer 是否带 UTF-8 / UTF-16 BOM
 */
function hasBomPrefix(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 2) return false;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return true;
  if ((buf[0] === 0xfe && buf[1] === 0xff) || (buf[0] === 0xff && buf[1] === 0xfe)) return true;
  return false;
}

/**
 * 按字符上限安全截断（不劈开 UTF-16 代理对）
 */
function safeTruncateChars(text, maxChars) {
  const raw = String(text || '');
  if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
  if (raw.length <= maxChars) return raw;
  let end = maxChars;
  if (end > 0 && end < raw.length) {
    const prev = raw.charCodeAt(end - 1);
    const curr = raw.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff) {
      end -= 1;
    }
  }
  return raw.slice(0, end).trimEnd();
}

/**
 * 在 Windows 上优先使用 native realpath，失败时回落标准 realpathSync
 */
function safeRealpath(targetPath) {
  if (typeof realpathSync.native === 'function') {
    try {
      return realpathSync.native(targetPath);
    } catch {
      // 虚拟卷不支持 native realpath 时回退标准实现
    }
  }
  return realpathSync(targetPath);
}

/**
 * 将路径格式化为统一正斜杠与 Windows 盘符小写形式
 */
function toCanonicalSlashPath(rawPath) {
  let formatted = String(rawPath || '').replace(/\\/g, '/');
  if (/^[A-Za-z]:/.test(formatted)) {
    formatted = formatted[0].toLowerCase() + formatted.slice(1);
  }
  if (/^[a-z]:\/+$/.test(formatted)) {
    return `${formatted[0]}:/`;
  }
  if (formatted === '/' || /^\/+$/.test(formatted)) {
    return '/';
  }
  return formatted.replace(/\/+$/, '');
}

/**
 * 在 Windows 平台或盘符路径下执行大小写不敏感路径比对
 */
function toComparisonKey(canonicalPath) {
  const norm = toCanonicalSlashPath(canonicalPath);
  if (/^[a-z]:\//i.test(norm) || process.platform === 'win32') {
    return norm.toLowerCase();
  }
  return norm;
}

function sameNormalizedPath(normA, normB) {
  if (!normA || !normB) return false;
  return toComparisonKey(normA) === toComparisonKey(normB);
}

/**
 * 校验目标路径存在且为普通文件，同时其真实路径位于指定根目录内（防符号链接逃逸）
 */
function isRealFileInsideBase(baseDir, targetFile) {
  try {
    const lst = lstatSync(targetFile);
    if (!lst.isFile() && !lst.isSymbolicLink()) return false;
    const realBase = toComparisonKey(safeRealpath(baseDir));
    const realTarget = toComparisonKey(safeRealpath(targetFile));
    const st = statSync(realTarget);
    if (!st.isFile()) return false;
    if (realBase === '/' || /^[a-z]:\/$/i.test(realBase)) {
      return realTarget.startsWith(realBase);
    }
    return realTarget === realBase || realTarget.startsWith(`${realBase}/`);
  } catch {
    return false;
  }
}

/**
 * 安全解析工作区规范化路径：优先校验目录存在；不存在时仅在允许虚拟路径场景回退
 */
function safeNormalizeTargetWorkspace(workspaceRoot, { allowMissing = false } = {}) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) return '';
  try {
    return normalizeWorkspaceRoot(workspaceRoot, { collapseWorktree: true, requireExists: true });
  } catch (err) {
    if (!allowMissing) return '';
    try {
      // 若路径实际指向普通文件，仍拒绝视为有效工作区
      const st = statSync(resolve(workspaceRoot.trim()));
      if (!st.isDirectory()) return '';
    } catch (statErr) {
      if (statErr?.code !== 'ENOENT') return '';
    }
    try {
      return normalizeWorkspaceRoot(workspaceRoot, { collapseWorktree: true, requireExists: false });
    } catch {
      return '';
    }
  }
}

/**
 * 从 *.jsonl 文件头部定长读取前 N 行，提取首个有效 cwd 字段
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
      const cleaned = stripUtf8BomText(sliceText);
      const lines = cleaned.split(/\r?\n/);
      // 触及缓冲区末尾且末行未换行时舍弃半行，避免误判截断 JSON
      const maxIdx = hitBoundary && !cleaned.endsWith('\n')
        ? Math.max(0, lines.length - 1)
        : lines.length;
      const limit = Math.min(maxIdx, JSONL_MAX_HEAD_LINES);
      for (let i = 0; i < limit; i++) {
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

    // 真实 Claude Code 会话首行快照偶有超过 16KB 的情况，二次扩展至 64KB 封顶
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
      try {
        closeSync(fd);
      } catch {
        // 忽略关闭异常
      }
    }
  }
}

/**
 * 扫描 Claude 项目子目录下的 *.jsonl 头部以匹配 cwd；区分「已有显式 cwd 但不匹配」与「无有效 cwd」
 */
function inspectJsonlCwdMatch(projectSubDir, targetNorm) {
  let entries;
  try {
    entries = readdirSync(projectSubDir, { withFileTypes: true });
  } catch {
    return { hasExplicitCwd: false, matched: false };
  }

  const jsonlNames = entries
    .filter((e) => (e.isFile() || e.isSymbolicLink()) && e.name.toLowerCase().endsWith('.jsonl'))
    .map((e) => e.name)
    .sort();

  if (jsonlNames.length === 0) {
    return { hasExplicitCwd: false, matched: false };
  }

  let hasExplicitCwd = false;
  const maxFiles = Math.min(jsonlNames.length, JSONL_MAX_FILES_PER_DIR);
  for (let i = 0; i < maxFiles; i++) {
    const filePath = join(projectSubDir, jsonlNames[i]);
    const cwds = readCwdListFromJsonlFile(filePath);
    for (const rawCwd of cwds) {
      hasExplicitCwd = true;
      try {
        const cwdNorm = normalizeWorkspaceRoot(rawCwd, { collapseWorktree: true, requireExists: false });
        if (sameNormalizedPath(cwdNorm, targetNorm)) {
          return { hasExplicitCwd: true, matched: true };
        }
      } catch {
        // 忽略非法 cwd 值
      }
    }
  }

  return { hasExplicitCwd, matched: false };
}

/**
 * 生成目录段对应的 Claude 编码候选（标准全非字母数字转 -，兼顾保留非 ASCII 与折叠连续 - 的变体）
 */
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
 * 基于真实目录树受控反推解码 Claude 编码目录名（严禁指数级盲回溯）
 */
function decodeExistingDirsFromEncodedName(encodedDirName, caseInsensitive) {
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
    const rootStat = statSync(startDir);
    if (!rootStat.isDirectory()) return [];
  } catch {
    return [];
  }

  const results = [];
  const seenPaths = new Set();
  const budget = { visits: 0, fallbackProbes: 0 };

  const recordCandidate = (candPath) => {
    try {
      const st = statSync(candPath);
      if (!st.isDirectory()) return;
      const key = toComparisonKey(candPath);
      if (seenPaths.has(key)) return;
      seenPaths.add(key);
      results.push(candPath);
    } catch {
      // 路径不存在或不可读时跳过
    }
  };

  // 目录极大或无列出权限时，退化为带预算的连字符分段探针（按单段优先试探存在目录）
  const fallbackProbeSegments = (currentDir, remaining, depth) => {
    if (depth >= MAX_DECODE_DEPTH || budget.fallbackProbes >= MAX_FALLBACK_SPLIT_PROBES) return;
    const positions = [];
    for (let i = 0; i < remaining.length; i++) {
      if (remaining[i] === '-') positions.push(i);
    }
    // 先试完整剩余串作为末段，再按从左到右前几个连字符切分
    const wholePath = join(currentDir, remaining);
    budget.fallbackProbes += 1;
    recordCandidate(wholePath);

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

/**
 * 解析工作区对应的全部 Claude Code 项目目录（优先 *.jsonl cwd，无有效 cwd 时做受控目录名反推并校验真实存在）
 */
export function resolveClaudeProjectDirsForWorkspace(workspaceRoot, { claudeProjectsDir } = {}) {
  try {
    const targetNorm = safeNormalizeTargetWorkspace(workspaceRoot, { allowMissing: true });
    if (!targetNorm) return [];

    const projectsRoot =
      typeof claudeProjectsDir === 'string' && claudeProjectsDir.trim()
        ? resolve(claudeProjectsDir.trim())
        : join(homedir(), '.claude', 'projects');

    let rootStat;
    try {
      rootStat = statSync(projectsRoot);
    } catch {
      return [];
    }
    if (!rootStat.isDirectory()) return [];

    let entries;
    try {
      entries = readdirSync(projectsRoot, { withFileTypes: true });
    } catch {
      return [];
    }

    const matchedDirs = [];
    const seenMatched = new Set();
    const isWinTarget = /^[a-z]:\//i.test(targetNorm) || process.platform === 'win32';

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const subDir = join(projectsRoot, entry.name);
      try {
        if (!statSync(subDir).isDirectory()) continue;
      } catch {
        continue;
      }

      // 1. 优先读取 *.jsonl 头部提取 cwd 并比对规范化路径
      const jsonlRes = inspectJsonlCwdMatch(subDir, targetNorm);
      if (jsonlRes.matched) {
        const key = toComparisonKey(safeRealpath(subDir));
        if (!seenMatched.has(key)) {
          seenMatched.add(key);
          matchedDirs.push(subDir);
        }
        continue;
      }
      // 目录内已有明确且有效但属于其他项目的 cwd 时，绝不用目录名反推覆盖
      if (jsonlRes.hasExplicitCwd) {
        continue;
      }

      // 2. 无 *.jsonl 或无有效 cwd 时，按目录名受控反推并校验磁盘真实存在与 realpath 一致
      const candidates = decodeExistingDirsFromEncodedName(entry.name, isWinTarget);
      let decodedMatched = false;
      for (const cand of candidates) {
        try {
          const candNorm = normalizeWorkspaceRoot(cand, { collapseWorktree: true, requireExists: true });
          if (sameNormalizedPath(candNorm, targetNorm)) {
            decodedMatched = true;
            break;
          }
        } catch {
          // 不存在或无效目录跳过
        }
      }

      if (decodedMatched) {
        const key = toComparisonKey(safeRealpath(subDir));
        if (!seenMatched.has(key)) {
          seenMatched.add(key);
          matchedDirs.push(subDir);
        }
      }
    }

    matchedDirs.sort((a, b) => a.localeCompare(b));
    return matchedDirs;
  } catch {
    return [];
  }
}

/**
 * 去除 YAML 标量首尾引号并处理基础转义
 */
function unquoteYamlScalar(raw) {
  const trimmed = String(raw || '').trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if (first === '"' && last === '"') {
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
    }
    if (first === "'" && last === "'") {
      return trimmed.slice(1, -1).replace(/''/g, "'").trim();
    }
  }
  return trimmed;
}

/**
 * 解析 Markdown 顶部 YAML frontmatter（支持顶层标量、多行块标量与 metadata 子块）
 */
function parseFrontmatterAndBody(rawMarkdown) {
  const normalized = stripUtf8BomText(String(rawMarkdown || '')).replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const meta = { name: '', description: '', type: '' };

  if (lines.length < 3 || lines[0].trim() !== '---') {
    return { meta, body: normalized };
  }

  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === '---' || t === '...') {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) {
    return { meta, body: normalized };
  }

  const fmLines = lines.slice(1, endIdx);
  let nestedSection = '';
  let blockKey = '';
  let blockMode = '';
  let blockBuf = [];

  const flushBlock = () => {
    if (!blockKey) return;
    const joined = blockMode === '>'
      ? blockBuf.map((l) => l.trim()).filter(Boolean).join(' ')
      : blockBuf.join('\n').trim();
    if ((blockKey === 'name' || blockKey === 'description' || blockKey === 'type') && !meta[blockKey]) {
      meta[blockKey] = joined;
    }
    blockKey = '';
    blockMode = '';
    blockBuf = [];
  };

  for (let i = 0; i < fmLines.length; i++) {
    const line = fmLines[i];
    if (blockKey) {
      if (/^\s+\S/.test(line) || line.trim() === '') {
        blockBuf.push(line.replace(/^\s{2}/, ''));
        continue;
      }
      flushBlock();
    }

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = line.length - line.trimStart().length;
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;

    const key = trimmed.slice(0, colonIdx).trim();
    const rawVal = trimmed.slice(colonIdx + 1).trim();

    if (indent === 0) {
      nestedSection = '';
      if (!rawVal) {
        nestedSection = key;
        continue;
      }
      if (rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-') {
        blockKey = key;
        blockMode = rawVal[0];
        blockBuf = [];
        continue;
      }
      const val = unquoteYamlScalar(rawVal);
      if (key === 'name' || key === 'description' || key === 'type') {
        meta[key] = val;
      }
    } else if (nestedSection === 'metadata') {
      const val = unquoteYamlScalar(rawVal);
      if ((key === 'type' || key === 'name' || key === 'description') && !meta[key]) {
        meta[key] = val;
      }
    }
  }
  flushBlock();

  return {
    meta,
    body: lines.slice(endIdx + 1).join('\n')
  };
}

/**
 * 去除 Markdown 中的围栏代码块，仅保留正文行用于反引号词频与路径提取
 */
function stripFencedCodeBlocks(bodyText) {
  const lines = String(bodyText || '').split('\n');
  const out = [];
  let inFence = false;
  let fenceChar = '';
  for (const line of lines) {
    const fenceMatch = /^\s*(```+|~~~+)/.exec(line);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
        continue;
      }
      if (ch === fenceChar) {
        inFence = false;
        fenceChar = '';
        continue;
      }
    }
    if (!inFence) out.push(line);
  }
  return out.join('\n');
}

/**
 * 提取首个 Markdown 标题文本（跳过围栏代码块）
 */
function extractFirstHeading(bodyText) {
  const cleanBody = stripFencedCodeBlocks(bodyText);
  for (const line of cleanBody.split('\n')) {
    const m = /^\s*#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (m && m[1]) {
      return m[1].replace(/\*\*/g, '').trim();
    }
  }
  return '';
}

/**
 * 提取首个实质正文段落（跳过标题、空行、分隔线与 HTML 注释）
 */
function extractFirstSubstantiveParagraph(bodyText) {
  const lines = String(bodyText || '').split('\n');
  let inFence = false;
  let fenceChar = '';
  let inHtmlComment = false;
  const paraLines = [];
  const fallbackCodeLines = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (inHtmlComment) {
      if (trimmed.includes('-->')) inHtmlComment = false;
      continue;
    }
    if (trimmed.startsWith('<!--')) {
      if (!trimmed.includes('-->')) inHtmlComment = true;
      continue;
    }

    const fenceMatch = /^\s*(```+|~~~+)/.exec(rawLine);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      if (!inFence) {
        if (paraLines.length > 0) break;
        inFence = true;
        fenceChar = ch;
        continue;
      }
      if (ch === fenceChar) {
        inFence = false;
        fenceChar = '';
        continue;
      }
    }

    if (inFence) {
      if (trimmed && fallbackCodeLines.length < 16) {
        fallbackCodeLines.push(trimmed);
      }
      continue;
    }

    if (!trimmed) {
      if (paraLines.length > 0) break;
      continue;
    }

    if (/^#{1,6}\s+/.test(trimmed) || /^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      if (paraLines.length > 0) break;
      continue;
    }

    paraLines.push(trimmed);
  }

  if (paraLines.length > 0) {
    return paraLines.join('\n').trim();
  }
  return fallbackCodeLines.join('\n').trim();
}

/**
 * 判断反引号片段是否形如路径或文件 Glob（排除 URL、空白杂文与 JS 属性访问）
 */
function looksLikePathOrGlob(snippet) {
  const raw = String(snippet || '').trim();
  if (!raw || raw.length > 120) return false;
  if (/[\r\n\s<>|"'=;()]/.test(raw)) return false;
  if (/^(?:https?|file|conversation):\/\//i.test(raw)) return false;
  if (raw === 'process.env' || raw === 'import.meta.env') return false;

  // 含路径分隔符（排除单字符 / 或明显命令开关如 /s）
  if ((raw.includes('/') || raw.includes('\\')) && raw.length >= 2) {
    if (/^\/[a-z0-9]{1,3}$/i.test(raw)) return false;
    return true;
  }

  // 含通用文件名或常见扩展名（允许前导 *. 或目录通配符）
  if (COMMON_FILE_EXT_RE.test(raw) || raw === '.env') {
    return true;
  }

  return false;
}

/**
 * 判断反引号片段是否适合作为关键词（非纯路径、长度 2..48、非代码语句）
 */
function isValidKeywordSnippet(snippet) {
  const raw = String(snippet || '').trim();
  if (raw.length < 2 || raw.length > 48) return false;
  if (/[\r\n{};]/.test(raw) || raw.includes('=>') || raw.includes('&&') || raw.includes('||')) {
    return false;
  }
  if (/^(?:https?|file|conversation):\/\//i.test(raw)) return false;
  if (looksLikePathOrGlob(raw)) return false;
  return true;
}

/**
 * 从 Markdown 正文与描述中提取 pathGlobs（<=10）和词频前 8 的 keywords
 */
function extractBacktickArtifacts(text, maxKeywords = MAX_BRIDGE_KEYWORDS, maxGlobs = MAX_MEMORY_GLOBS) {
  const cleanText = stripFencedCodeBlocks(text);
  const globList = [];
  const globSeen = new Set();
  const kwStats = new Map(); // lower -> { count, label, firstOrder }
  let order = 0;

  const backtickRe = /`([^`\r\n]+)`/g;
  let match;
  while ((match = backtickRe.exec(cleanText)) !== null) {
    const snippet = match[1].trim();
    if (!snippet) continue;

    if (looksLikePathOrGlob(snippet)) {
      const normGlob = snippet.replace(/\\/g, '/').replace(/^\.\/+/, '');
      const key = normGlob.toLowerCase();
      if (normGlob && !globSeen.has(key) && globList.length < maxGlobs) {
        globSeen.add(key);
        globList.push(normGlob);
      }
      continue;
    }

    if (isValidKeywordSnippet(snippet)) {
      const lower = snippet.toLowerCase();
      const existing = kwStats.get(lower);
      if (existing) {
        existing.count += 1;
      } else {
        kwStats.set(lower, { count: 1, label: snippet, firstOrder: order++ });
      }
    }
  }

  const keywords = [...kwStats.values()]
    .sort((a, b) => (b.count - a.count) || (a.firstOrder - b.firstOrder))
    .slice(0, maxKeywords)
    .map((item) => item.label);

  return { pathGlobs: globList, keywords };
}

/**
 * 扫描命中 ERROR_SIGNAL_RE 的行并计算去重后的错误指纹（上限 10）
 */
function extractErrorSignatures(text, maxSignatures = MAX_MEMORY_ERROR_SIGNATURES) {
  const sigs = [];
  const seen = new Set();
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');

  for (const rawLine of lines) {
    let line = rawLine.trim();
    if (!line) continue;
    // 剥离单纯引用前缀或整行包裹反引号，保留原始错误文本以对齐运行期指纹
    line = line.replace(/^(?:>\s*)+/, '').trim();
    if (line.length >= 2 && line.startsWith('`') && line.endsWith('`') && !line.slice(1, -1).includes('`')) {
      line = line.slice(1, -1).trim();
    }
    if (!line || !ERROR_SIGNAL_RE.test(line)) continue;

    const fp = computeErrorFingerprint(line);
    if (fp && !seen.has(fp)) {
      seen.add(fp);
      sigs.push(fp);
      if (sigs.length >= maxSignatures) break;
    }
  }

  return sigs;
}

/**
 * 计算桥接记忆的幂等内容哈希：sha256(scope | title | 归一化 guidance)
 */
export function computeBridgeContentHash(scope, title, guidance) {
  const normScope = String(scope || '').trim();
  const normTitle = String(title || '').trim().replace(/\s+/g, ' ');
  const normGuidance = String(guidance || '').trim().replace(/\s+/g, ' ');
  return createHash('sha256')
    .update(`${normScope}|${normTitle}|${normGuidance}`, 'utf8')
    .digest('hex');
}

/**
 * 解析单篇 Markdown 记忆文件（Claude memory/*.md 或项目根 CLAUDE.md）
 */
export function parseLegacyMemoryMarkdown(content, { filePath = '', fallbackTitle = '' } = {}) {
  try {
    const raw = typeof content === 'string' ? content : String(content || '');
    const { meta, body } = parseFrontmatterAndBody(raw);
    const firstHeading = extractFirstHeading(body);
    const firstParagraph = extractFirstSubstantiveParagraph(body);

    const fileBaseName = filePath ? basename(filePath, extname(filePath)).trim() : '';
    const rawTitle = meta.name || firstHeading || String(fallbackTitle || '').trim() || fileBaseName || 'unnamed-memory';
    const title = safeTruncateChars(rawTitle.replace(/\s+/g, ' ').trim(), MAX_MEMORY_TITLE_CHARS);

    const rawCategory = meta.type || firstHeading || 'general';
    const category = safeTruncateChars(rawCategory.replace(/\s+/g, ' ').trim(), 64) || 'general';

    const desc = String(meta.description || '').trim();
    let rawGuidance = '';
    if (desc && firstParagraph) {
      rawGuidance = firstParagraph.includes(desc) ? firstParagraph : `${desc}\n${firstParagraph}`;
    } else {
      rawGuidance = desc || firstParagraph;
    }
    const guidance = safeTruncateChars(rawGuidance.trim(), MAX_FULL_GUIDANCE_CHARS);

    const artifactSource = desc ? `${desc}\n${body}` : body;
    const { pathGlobs, keywords } = extractBacktickArtifacts(
      artifactSource,
      MAX_BRIDGE_KEYWORDS,
      MAX_MEMORY_GLOBS
    );
    const errorSignatures = extractErrorSignatures(artifactSource, MAX_MEMORY_ERROR_SIGNATURES);

    return {
      title,
      category,
      description: desc,
      firstHeading,
      guidance,
      pathGlobs,
      keywords,
      errorSignatures
    };
  } catch {
    return {
      title: String(fallbackTitle || '').trim() || 'unnamed-memory',
      category: 'general',
      description: '',
      firstHeading: '',
      guidance: '',
      pathGlobs: [],
      keywords: [],
      errorSignatures: []
    };
  }
}

/**
 * 解析审查清单（docs/review-checklist.md / .claude/review-checklist.md），按列表项拆分为 review_rule 记忆
 */
export function parseChecklistMarkdown(content, { filePath = '' } = {}) {
  try {
    const normalized = stripUtf8BomText(String(content || '')).replace(/\r\n?/g, '\n');
    const lines = normalized.split('\n');
    const items = [];
    const seenTitles = new Set();

    let inFence = false;
    let fenceChar = '';
    let current = null;

    const flushCurrent = () => {
      if (!current) return;
      const bodyLines = current.lines.map((l) => l.trim()).filter(Boolean);
      const fullText = bodyLines.join('\n').trim();
      current = null;
      if (!fullText) return;

      // 剥离任务复选框前缀 [ ] / [x]
      const cleanedText = fullText.replace(/^\[[ xX]\]\s+/, '').trim();
      if (!cleanedText) return;

      let title = '';
      const boldLead = /^\*\*([^*]+)\*\*\s*(?:[:：]\s*)?([\s\S]*)$/.exec(cleanedText);
      if (boldLead && boldLead[1]) {
        title = boldLead[1].replace(/\s+/g, ' ').trim();
      } else {
        const firstLine = cleanedText.split('\n')[0].trim();
        const colonSplit = /^([^:：。；;]{4,80})[:：]/.exec(firstLine);
        title = (colonSplit ? colonSplit[1] : firstLine).replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
      }
      title = safeTruncateChars(title, MAX_MEMORY_TITLE_CHARS);
      if (!title) return;

      // 同一清单文件内极少数重复标题时追加序号防覆盖
      let uniqueTitle = title;
      if (seenTitles.has(uniqueTitle)) {
        let seq = 2;
        while (seenTitles.has(`${safeTruncateChars(title, MAX_MEMORY_TITLE_CHARS - 6)} (${seq})`)) {
          seq += 1;
        }
        uniqueTitle = `${safeTruncateChars(title, MAX_MEMORY_TITLE_CHARS - 6)} (${seq})`;
      }
      seenTitles.add(uniqueTitle);

      const plainGuidance = cleanedText.replace(/\*\*/g, '').trim();
      const guidance = safeTruncateChars(plainGuidance, MAX_FULL_GUIDANCE_CHARS);
      if (!guidance) return;

      const { pathGlobs, keywords } = extractBacktickArtifacts(
        cleanedText,
        MAX_BRIDGE_KEYWORDS,
        MAX_MEMORY_GLOBS
      );
      const errorSignatures = extractErrorSignatures(cleanedText, MAX_MEMORY_ERROR_SIGNATURES);

      items.push({
        category: 'review_rule',
        title: uniqueTitle,
        guidance,
        pathGlobs,
        keywords,
        errorSignatures,
        sourceFile: filePath ? basename(filePath) : 'review-checklist.md'
      });
    };

    for (const rawLine of lines) {
      const fenceMatch = /^\s*(```+|~~~+)/.exec(rawLine);
      if (fenceMatch) {
        const ch = fenceMatch[1][0];
        if (!inFence) {
          inFence = true;
          fenceChar = ch;
        } else if (ch === fenceChar) {
          inFence = false;
          fenceChar = '';
        }
        if (current) current.lines.push(rawLine.trim());
        continue;
      }

      if (inFence) {
        if (current) current.lines.push(rawLine);
        continue;
      }

      const trimmed = rawLine.trim();
      if (!trimmed || /^#{1,6}\s+/.test(trimmed) || /^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
        flushCurrent();
        continue;
      }

      const bulletMatch = /^(\s*)-\s+(.+)$/.exec(rawLine);
      if (bulletMatch) {
        const indent = bulletMatch[1].length;
        const text = bulletMatch[2].trim();
        if (!current || indent <= current.indent) {
          flushCurrent();
          current = { indent, lines: [text] };
        } else {
          // 缩进子项并入父级规则条目，保证复合清单规则语义完整
          current.lines.push(`- ${text}`);
        }
        continue;
      }

      if (current) {
        current.lines.push(trimmed);
      }
    }
    flushCurrent();

    return items;
  } catch {
    return [];
  }
}

/**
 * 安全消毒字符串数组字段（去重、裁剪长度与数量上限）
 */
function sanitizeStringList(list, maxItems, maxItemChars = 120, { normalizeSlash = false } = {}) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string') continue;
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
 * 解析并校验仓库共享记忆镜像 .claude/tiangong-memory.json（严格拒绝 BOM、非法 JSON 与超限文件）
 */
function parseTiangongMemoryMirror(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MAX_BRIDGE_FILE_BYTES) {
    return { ok: false, entries: [], reason: 'empty_or_oversize' };
  }
  if (hasBomPrefix(buf)) {
    return { ok: false, entries: [], reason: 'bom_rejected' };
  }

  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    return { ok: false, entries: [], reason: 'invalid_json' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, entries: [], reason: 'invalid_root' };
  }
  if (parsed.version !== 1 || !Array.isArray(parsed.entries)) {
    return { ok: false, entries: [], reason: 'invalid_schema' };
  }

  const entries = [];
  for (const raw of parsed.entries) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const title = safeTruncateChars(String(raw.title || '').replace(/\s+/g, ' ').trim(), MAX_MEMORY_TITLE_CHARS);
    const guidance = safeTruncateChars(String(raw.guidance || '').trim(), MAX_FULL_GUIDANCE_CHARS);
    if (!title || !guidance) continue;

    const category = safeTruncateChars(String(raw.category || 'general').trim(), 64) || 'general';
    const pathGlobs = sanitizeStringList(raw.pathGlobs, MAX_MEMORY_GLOBS, 120, { normalizeSlash: true });
    const errorSignatures = sanitizeStringList(raw.errorSignatures, MAX_MEMORY_ERROR_SIGNATURES, 64);
    const keywords = sanitizeStringList(raw.keywords, MAX_MEMORY_KEYWORDS, 64);
    const codeAnchors = Array.isArray(raw.codeAnchors)
      ? raw.codeAnchors
          .filter((a) => a && typeof a === 'object' && !Array.isArray(a) && typeof a.file === 'string')
          .slice(0, 10)
          .map((a) => ({
            file: safeTruncateChars(a.file.trim().replace(/\\/g, '/'), 200),
            line: Number.isInteger(Number(a.line)) && Number(a.line) > 0 ? Math.trunc(Number(a.line)) : 1,
            snippet: safeTruncateChars(String(a.snippet || '').trim(), 80)
          }))
      : [];

    entries.push({
      scope: 'project_shared',
      sourceType: 'native',
      category,
      title,
      guidance,
      pathGlobs,
      errorSignatures,
      keywords,
      codeAnchors
    });
  }

  return { ok: true, entries, reason: '' };
}

/**
 * 获取跨端桥接增量状态文件路径：${PLUGIN_DATA}/projects/${workspaceHash}/bridge-state.json
 */
export function getBridgeStatePath(wsHash, dataDir) {
  const safeHash = String(wsHash || '').trim();
  if (!safeHash) {
    throw new Error('workspaceHash 不能为空。');
  }
  const baseDir = resolvePluginDataDir(typeof dataDir === 'string' ? { dataDir } : dataDir);
  return join(baseDir, 'projects', safeHash, 'bridge-state.json');
}

/**
 * 安全读取 bridge-state.json（缺失、BOM 或损坏时 Fail-Open 返回空映射）
 */
function readBridgeStateFile(statePath) {
  const state = Object.create(null);
  try {
    const buf = readFileSyncWithRetry(statePath, { encoding: null });
    if (!buf || buf.length === 0 || hasBomPrefix(buf)) return state;
    const parsed = JSON.parse(buf.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return state;
    for (const [k, v] of Object.entries(parsed)) {
      if (FORBIDDEN_KEYS.has(k) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
      const mtimeMs = Number(v.mtimeMs);
      const size = Number(v.size);
      const hash = typeof v.hash === 'string' ? v.hash : '';
      if (Number.isFinite(mtimeMs) && Number.isFinite(size) && hash) {
        state[k] = { mtimeMs, size, hash };
      }
    }
    return state;
  } catch {
    return state;
  }
}

/**
 * 计算多条目文件（清单 / tiangong-memory.json）的聚合内容哈希
 */
function computeAggregateEntriesHash(items) {
  const parts = items.map((item) => {
    const coreHash = computeBridgeContentHash(item.scope, item.title, item.guidance);
    return `${coreHash}:${item.category || ''}`;
  });
  return createHash('sha256').update(parts.join('\n'), 'utf8').digest('hex');
}

/**
 * 收集目标工作区全部 5 类只读桥接源文件
 */
function collectBridgeSourceFiles(normRoot, { claudeProjectsDir } = {}) {
  const candidates = [];
  const seenFileKeys = new Set();

  const pushCandidate = (baseDir, filePath, meta) => {
    if (!isRealFileInsideBase(baseDir, filePath)) return;
    let realKey;
    try {
      realKey = toComparisonKey(safeRealpath(filePath));
    } catch {
      return;
    }
    if (seenFileKeys.has(realKey)) return;
    seenFileKeys.add(realKey);
    const stateKey = toCanonicalSlashPath(safeRealpath(filePath));
    candidates.push({ filePath, stateKey, ...meta });
  };

  // 1. 匹配到的 Claude 项目目录下 memory/*.md（排除 MEMORY.md 索引文件）
  const claudeDirs = resolveClaudeProjectDirsForWorkspace(normRoot, { claudeProjectsDir });
  for (const claudeDir of claudeDirs) {
    const memDir = join(claudeDir, 'memory');
    try {
      if (!statSync(memDir).isDirectory()) continue;
      const names = readdirSync(memDir)
        .filter((name) => name.toLowerCase().endsWith('.md') && name.toUpperCase() !== 'MEMORY.MD')
        .sort();
      for (const name of names) {
        pushCandidate(memDir, join(memDir, name), {
          kind: 'claude_md',
          scope: 'project_private',
          sourceType: 'claude_bridge',
          displayPath: `claude/memory/${name}`,
          fallbackTitle: basename(name, extname(name))
        });
      }
    } catch {
      // memory 目录不可读时 Fail-Open 跳过
    }
  }

  // 2. 项目根 CLAUDE.md
  pushCandidate(normRoot, join(normRoot, 'CLAUDE.md'), {
    kind: 'claude_md',
    scope: 'project_shared',
    sourceType: 'claude_bridge',
    displayPath: 'CLAUDE.md',
    fallbackTitle: 'CLAUDE'
  });

  // 3. docs/review-checklist.md 与 .claude/review-checklist.md
  pushCandidate(normRoot, join(normRoot, 'docs', 'review-checklist.md'), {
    kind: 'checklist',
    scope: 'project_shared',
    sourceType: 'checklist_bridge',
    displayPath: 'docs/review-checklist.md'
  });
  pushCandidate(normRoot, join(normRoot, '.claude', 'review-checklist.md'), {
    kind: 'checklist',
    scope: 'project_shared',
    sourceType: 'checklist_bridge',
    displayPath: '.claude/review-checklist.md'
  });

  // 4. .claude/tiangong-memory.json（共享记忆镜像）
  pushCandidate(normRoot, join(normRoot, '.claude', 'tiangong-memory.json'), {
    kind: 'tiangong_json',
    scope: 'project_shared',
    sourceType: 'native',
    displayPath: '.claude/tiangong-memory.json'
  });

  return candidates;
}

/**
 * 执行工作区跨端记忆增量桥接同步（只读解析外部源，通过 evolution-store 或注入回调落库并重建索引）
 */
export async function syncLegacyMemoriesForWorkspace(
  workspaceRoot,
  {
    dataDir,
    claudeProjectsDir,
    upsertMemory,
    rebuildIndex,
    stackTags = [],
    now = Date.now(),
    skipIfLocked = true
  } = {}
) {
  const result = {
    ok: true,
    workspaceHash: '',
    scannedFiles: 0,
    changedFiles: 0,
    upsertedCount: 0,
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

  let statePath = '';
  let prevState = Object.create(null);
  try {
    statePath = getBridgeStatePath(wsHash, dataDir);
    prevState = readBridgeStateFile(statePath);
  } catch (err) {
    result.errors.push(err?.message || '读取 bridge-state 失败');
  }

  const nextState = Object.create(null);
  let stateDirty = false;
  const sourceFiles = collectBridgeSourceFiles(normRoot, { claudeProjectsDir });
  const activeKeySet = new Set(sourceFiles.map((item) => item.stateKey));

  // 若旧状态中存在已被删的源文件，从状态表清理（不删数据库内既有记忆）
  for (const prevKey of Object.keys(prevState)) {
    if (!activeKeySet.has(prevKey)) {
      stateDirty = true;
    }
  }

  let resolvedUpsert = typeof upsertMemory === 'function' ? upsertMemory : null;
  let resolvedRebuild = typeof rebuildIndex === 'function' ? rebuildIndex : null;
  const hasCustomUpsert = typeof upsertMemory === 'function';

  const ensureStoreFns = async () => {
    if (resolvedUpsert && (hasCustomUpsert || resolvedRebuild)) return true;
    try {
      const store = await import('./evolution-store.mjs');
      if (!resolvedUpsert) resolvedUpsert = store.upsertProjectMemory;
      if (!resolvedRebuild && !hasCustomUpsert) resolvedRebuild = store.rebuildMemoryIndex;
      return typeof resolvedUpsert === 'function';
    } catch (err) {
      result.errors.push(`加载 evolution-store 失败：${err?.message || String(err)}`);
      return false;
    }
  };

  let abortedByLock = false;

  for (const src of sourceFiles) {
    const prevEntry = prevState[src.stateKey];
    let st;
    try {
      st = statSync(src.filePath);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;

    result.scannedFiles += 1;

    if (st.size <= 0 || st.size > MAX_BRIDGE_FILE_BYTES) {
      if (st.size > MAX_BRIDGE_FILE_BYTES) {
        result.errors.push(`${src.displayPath} 超过 256KB 上限，已忽略`);
      }
      if (prevEntry) nextState[src.stateKey] = prevEntry;
      continue;
    }

    // mtimeMs 与 size 未变时直接命中增量缓存，零磁盘正文读取与零写库
    if (prevEntry && prevEntry.mtimeMs === st.mtimeMs && prevEntry.size === st.size && prevEntry.hash) {
      nextState[src.stateKey] = prevEntry;
      continue;
    }

    if (abortedByLock) {
      if (prevEntry) nextState[src.stateKey] = prevEntry;
      continue;
    }

    let rawBuf;
    try {
      rawBuf = readFileSyncWithRetry(src.filePath, { encoding: null });
    } catch (err) {
      result.errors.push(`读取 ${src.displayPath} 失败：${err?.message || String(err)}`);
      if (prevEntry) nextState[src.stateKey] = prevEntry;
      continue;
    }
    if (!rawBuf || rawBuf.length === 0 || rawBuf.length > MAX_BRIDGE_FILE_BYTES) {
      if (prevEntry) nextState[src.stateKey] = prevEntry;
      continue;
    }

    let memories = [];
    let fileHash = '';

    if (src.kind === 'tiangong_json') {
      const parsedMirror = parseTiangongMemoryMirror(rawBuf);
      if (!parsedMirror.ok) {
        result.errors.push(`${src.displayPath} 解析被拒绝 (${parsedMirror.reason})`);
        if (prevEntry) nextState[src.stateKey] = prevEntry;
        continue;
      }
      memories = parsedMirror.entries.map((entry) => ({
        workspaceHash: wsHash,
        ...entry,
        sourceEvidence: {
          sourceFile: src.displayPath,
          bridge: 'tiangong_memory_json'
        }
      }));
      fileHash = computeAggregateEntriesHash(memories);
    } else if (src.kind === 'checklist') {
      const text = rawBuf.toString('utf8');
      const items = parseChecklistMarkdown(text, { filePath: src.filePath });
      if (items.length === 0) {
        if (prevEntry) nextState[src.stateKey] = prevEntry;
        continue;
      }
      memories = items.map((item) => ({
        workspaceHash: wsHash,
        scope: src.scope,
        sourceType: src.sourceType,
        category: item.category,
        title: item.title,
        guidance: item.guidance,
        pathGlobs: item.pathGlobs,
        errorSignatures: item.errorSignatures,
        keywords: item.keywords,
        codeAnchors: [],
        sourceEvidence: {
          sourceFile: src.displayPath,
          bridge: 'checklist_bridge'
        }
      }));
      fileHash = computeAggregateEntriesHash(memories);
    } else {
      const text = rawBuf.toString('utf8');
      const parsedMd = parseLegacyMemoryMarkdown(text, {
        filePath: src.filePath,
        fallbackTitle: src.fallbackTitle
      });
      if (!parsedMd.guidance) {
        if (prevEntry) nextState[src.stateKey] = prevEntry;
        continue;
      }
      memories = [
        {
          workspaceHash: wsHash,
          scope: src.scope,
          sourceType: src.sourceType,
          category: parsedMd.category,
          title: parsedMd.title,
          guidance: parsedMd.guidance,
          pathGlobs: parsedMd.pathGlobs,
          errorSignatures: parsedMd.errorSignatures,
          keywords: parsedMd.keywords,
          codeAnchors: [],
          sourceEvidence: {
            sourceFile: src.displayPath,
            bridge: 'claude_bridge'
          }
        }
      ];
      fileHash = computeBridgeContentHash(src.scope, parsedMd.title, parsedMd.guidance);
    }

    if (memories.length === 0) {
      if (prevEntry) nextState[src.stateKey] = prevEntry;
      continue;
    }

    // 文件时间戳或尺寸变化但内容幂等哈希未变时，仅刷新元数据缓存并跳过写库
    if (prevEntry && prevEntry.hash === fileHash) {
      nextState[src.stateKey] = { mtimeMs: st.mtimeMs, size: st.size, hash: fileHash };
      stateDirty = true;
      continue;
    }

    const storeReady = await ensureStoreFns();
    if (!storeReady) {
      if (prevEntry) nextState[src.stateKey] = prevEntry;
      continue;
    }

    let fileAllSucceeded = true;
    let fileUpserted = 0;

    for (const mem of memories) {
      try {
        const res = await resolvedUpsert(mem, { dataDir, skipIfLocked, now });
        if (res && res.skipped === true) {
          result.skippedLocked = true;
          abortedByLock = true;
          fileAllSucceeded = false;
          break;
        }
        if (
          res &&
          (res.ok === false || (res.id === null && res.created === false && res.updated === false))
        ) {
          fileAllSucceeded = false;
          result.errors.push(res.error || `写入记忆失败：${mem.title}`);
          continue;
        }
        fileUpserted += 1;
        result.upsertedCount += 1;
      } catch (err) {
        fileAllSucceeded = false;
        result.errors.push(`写入记忆异常 (${mem.title})：${err?.message || String(err)}`);
      }
    }

    if (fileUpserted > 0) {
      result.changedFiles += 1;
    }

    // 遇独占锁跳过或存在写失败时不推进状态，待下次重试
    if (fileAllSucceeded) {
      nextState[src.stateKey] = { mtimeMs: st.mtimeMs, size: st.size, hash: fileHash };
      stateDirty = true;
    } else if (prevEntry) {
      nextState[src.stateKey] = prevEntry;
    }
  }

  // 任一记忆成功写入且未因锁中止时重建记忆索引
  let rebuildFailed = false;
  if (result.upsertedCount > 0 && !result.skippedLocked && typeof resolvedRebuild === 'function') {
    try {
      await resolvedRebuild(wsHash, { dataDir, stackTags, now });
    } catch (err) {
      rebuildFailed = true;
      result.errors.push(`重建记忆索引失败：${err?.message || String(err)}`);
    }
  }

  if (stateDirty && statePath && !result.skippedLocked && !rebuildFailed) {
    try {
      const serialized = `${JSON.stringify(nextState, null, 2)}\n`;
      atomicWriteFileSync(statePath, serialized);
    } catch (err) {
      result.errors.push(`写入 bridge-state 失败：${err?.message || String(err)}`);
    }
  }

  return result;
}
