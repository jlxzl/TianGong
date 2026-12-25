/**
 * 日常非 Swarm 代码审查的确定性宿主证据核验模块（零第三方依赖）
 *
 * 职责边界：
 * - 仅服务于日常审查门禁（daily-review-guard -> unverifiedReviewFiles），绝不放松 Swarm 工程终审原有 100% 整文件契约；
 * - 严格采信宿主真实回执与工作区确定性 git diff / 磁盘原文，绝不采信模型自述；
 * - 在真实 git 工作区内校验全部改动 hunk（含纯删除锚点行）100% 覆盖；新建/未跟踪文件与非 git 环境退回整文件 1..total 覆盖；
 * - 支持 Partial read 完整送达行（及多页 ByteOffset 连续合并）、fast_batch_search(type="git") 防截断逐 hunk 校验、以及带行数不变量的审后增量复核。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { unwrapJsonString } from './insights-contract.mjs';

const PARTIAL_READ_RE = /^Partial read \(lines (\d+)-(\d+) of (\d+)\)\. Showing bytes (\d+)-(\d+) of (\d+) in this line range(?:\.|, truncated at the \d+-byte limit\. To read the rest of this line range, call this tool again with the same StartLine and EndLine and ByteOffset=(\d+)\.)\r?\n/;
const SHELL_META_RE = /[\r\n;|&<>`$]/;
const SAFE_DIFF_BOOL_FLAGS = new Set([
  '--no-ext-diff',
  '--no-textconv',
  '--no-renames',
  '--no-color',
  '--minimal',
  '--patience',
  '--histogram',
  '--patch',
  '-p'
]);
const GIT_TIMEOUT_MS = 5000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;
const GIT_BATCH_PATHS = 50;
const MAX_DISK_FILE_BYTES = 16 * 1024 * 1024;
const MAX_REPO_ROOT_CACHE = 256;
const REPO_ROOT_CACHE_TTL_MS = 30_000;

const normKey = (p) => (process.platform === 'win32' ? String(p || '').toLowerCase() : String(p || ''));
const repoRootCache = new Map(); // cacheKey -> { root, at }

export function absPathKey(rawPath, fallbackRoot = '') {
  const s = String(rawPath || '').trim().replace(/^['"]|['"]$/g, '');
  if (!s) return '';
  try {
    const abs = isAbsolute(s) || /^[A-Za-z]:[\\/]/.test(s)
      ? resolve(s)
      : resolve(fallbackRoot || '.', s);
    return normKey(abs.replace(/\\/g, '/'));
  } catch {
    return normKey(s.replace(/\\/g, '/'));
  }
}

/**
 * 查找任意文件路径所属的实际 Git 仓库根目录（带 30s TTL 轻量目录缓存，支持跨仓核验；非 Git 目录返回空字符串）
 */
export function resolveGitRepoRoot(rawPath) {
  const s = String(rawPath || '').trim().replace(/^['"]|['"]$/g, '');
  if (!s) return '';
  let probeDir = '';
  try {
    const abs = resolve(s);
    if (existsSync(abs)) {
      probeDir = statSync(abs).isDirectory() ? abs : dirname(abs);
    } else {
      let cur = dirname(abs);
      for (let i = 0; i < 16; i += 1) {
        if (existsSync(cur)) {
          probeDir = cur;
          break;
        }
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    }
  } catch {
    return '';
  }
  if (!probeDir) return '';

  const cacheKey = normKey(probeDir.replace(/\\/g, '/'));
  const now = Date.now();
  const cached = repoRootCache.get(cacheKey);
  if (cached && now - cached.at < REPO_ROOT_CACHE_TTL_MS) return cached.root;

  const res = runGitSafe(probeDir, ['rev-parse', '--show-toplevel']);
  const root = res.ok && res.stdout.trim() ? resolve(res.stdout.trim()) : '';
  if (repoRootCache.size >= MAX_REPO_ROOT_CACHE) {
    repoRootCache.clear();
  }
  repoRootCache.set(cacheKey, { root, at: now });
  return root;
}

function splitLinesLf(text) {
  return String(text || '').replace(/\r\n/g, '\n').split('\n');
}

// 与宿主 read_file 的总行数口径严格一致：剥离文件末尾单个换行符，防止 1 行偏差破坏行数不变量
function splitFileLines(text) {
  const s = String(text || '').replace(/\r\n/g, '\n');
  if (!s) return [];
  return s.replace(/\n$/, '').split('\n');
}

function countFileLines(text) {
  return splitFileLines(text).length;
}

/**
 * 合并闭区间列表 [start, end]（相邻行 e+1 === nextStart 自动并拢）
 */
export function mergeLineRanges(ranges) {
  if (!Array.isArray(ranges) || ranges.length === 0) return [];
  const valid = [];
  for (const r of ranges) {
    if (!Array.isArray(r) || r.length < 2) continue;
    const s = Number(r[0]);
    const e = Number(r[1]);
    if (Number.isInteger(s) && Number.isInteger(e) && s >= 1 && e >= s) {
      valid.push([s, e]);
    }
  }
  if (!valid.length) return [];
  valid.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [valid[0].slice()];
  for (let i = 1; i < valid.length; i += 1) {
    const [s, e] = valid[i];
    const last = merged[merged.length - 1];
    if (s <= last[1] + 1) {
      if (e > last[1]) last[1] = e;
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}

/**
 * 判断 requiredRanges 中的每一行是否均已被 coveredRanges 覆盖，返回未覆盖的子区间列表
 */
export function findUncoveredRanges(requiredRanges, coveredRanges) {
  const req = mergeLineRanges(requiredRanges);
  if (!req.length) return [];
  const cov = mergeLineRanges(coveredRanges);
  if (!cov.length) return req;

  const missing = [];
  let ci = 0;
  for (const [rs, re] of req) {
    let cur = rs;
    while (ci < cov.length && cov[ci][1] < cur) ci += 1;
    let scan = ci;
    while (scan < cov.length && cov[scan][0] <= re) {
      const [cs, ce] = cov[scan];
      if (cs > cur) {
        missing.push([cur, Math.min(re, cs - 1)]);
      }
      if (ce >= re) {
        cur = re + 1;
        break;
      }
      cur = Math.max(cur, ce + 1);
      scan += 1;
    }
    if (cur <= re) {
      missing.push([cur, re]);
    }
  }
  return missing;
}

/**
 * 从 read_file 的 Partial read 宿主回执中精确提取完整送达的行号区间，绝不把截断半行或未送达行算作已读。
 */
export function parsePartialReadDeliveredRange(rawBody, args = {}) {
  if (typeof rawBody !== 'string' || !rawBody) return null;
  const m = PARTIAL_READ_RE.exec(rawBody);
  if (!m) return null;

  const first = Number(m[1]);
  const last = Number(m[2]);
  const total = Number(m[3]);
  const byteStart = Number(m[4]);
  const byteEnd = Number(m[5]);
  const byteTotal = Number(m[6]);
  const nextOffset = m[7] !== undefined ? Number(m[7]) : null;

  if (
    !Number.isInteger(first) || !Number.isInteger(last) || !Number.isInteger(total) ||
    first < 1 || last < first || last > total ||
    !Number.isInteger(byteStart) || !Number.isInteger(byteEnd) || !Number.isInteger(byteTotal) ||
    byteStart < 0 || byteEnd <= byteStart || byteEnd > byteTotal
  ) {
    return null;
  }
  if (nextOffset !== null && nextOffset !== byteEnd) return null;
  if (Number(args?.StartLine ?? 1) !== first) return null;
  if (args?.EndLine != null && Math.min(Number(args.EndLine), total) !== last) return null;
  if (Number(args?.ByteOffset ?? 0) !== byteStart) return null;

  const payload = rawBody.slice(m[0].length);
  if (!payload) return null;

  const rawLines = payload.split(/\r?\n/);
  const endsWithNewline = /\n$/.test(payload);
  if (endsWithNewline) {
    rawLines.pop();
  } else if (byteEnd < byteTotal) {
    // 非行块末尾且末尾无换行：最后一行被字节截断，必须丢弃
    rawLines.pop();
  }
  if (byteStart > 0 && rawLines.length > 0) {
    // 续页起点可能落在行号或正文中间：丢弃首行防半行误判
    rawLines.shift();
  }

  let startLine = 0;
  let endLine = 0;
  for (const line of rawLines) {
    const lm = /^(\d+): /.exec(line);
    if (!lm) break;
    const num = Number(lm[1]);
    if (!Number.isInteger(num) || num < first || num > last) break;
    if (startLine === 0) {
      startLine = num;
      endLine = num;
    } else if (num === endLine + 1) {
      endLine = num;
    } else {
      break;
    }
  }

  return {
    first,
    last,
    total,
    byteStart,
    byteEnd,
    byteTotal,
    deliveredRange: startLine > 0 ? [startLine, endLine] : null
  };
}

/**
 * 合并同一文件的 Partial read 分页：
 * - 单页完整送达行进入 ranges；
 * - 若同一 (first, last, total, byteTotal) 块经 ByteOffset 从 0 连续覆盖至 byteTotal，整块 [first, last] 全部生效。
 */
export function resolvePartialReadCoverage(partialRecords) {
  const ranges = [];
  let totalLines = 0;
  const blocks = new Map();

  for (const rec of partialRecords || []) {
    if (!rec) continue;
    if (!totalLines && rec.total > 0) totalLines = rec.total;
    else if (totalLines && rec.total > 0 && rec.total !== totalLines) {
      // 文件在同次审查窗口内总行数发生变化，只保留最新总行数对应的记录
      totalLines = rec.total;
      ranges.length = 0;
      blocks.clear();
    }
    if (rec.deliveredRange) ranges.push(rec.deliveredRange);
    const key = `${rec.first}:${rec.last}:${rec.total}:${rec.byteTotal}`;
    if (!blocks.has(key)) blocks.set(key, { first: rec.first, last: rec.last, byteTotal: rec.byteTotal, spans: [] });
    blocks.get(key).spans.push([rec.byteStart, rec.byteEnd]);
  }

  for (const block of blocks.values()) {
    const sorted = block.spans.sort((a, b) => a[0] - b[0]);
    let through = 0;
    for (const [bs, be] of sorted) {
      if (bs > through) break;
      if (be > through) through = be;
    }
    if (through === block.byteTotal) {
      ranges.push([block.first, block.last]);
    }
  }

  return { ranges: mergeLineRanges(ranges), totalLines };
}

function tokenizeSimpleArgs(text) {
  const tokens = [];
  const src = String(text || '').trim();
  let i = 0;
  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i])) i += 1;
    if (i >= src.length) break;
    const quote = src[i] === '"' || src[i] === "'" ? src[i] : '';
    if (quote) {
      i += 1;
      const start = i;
      while (i < src.length && src[i] !== quote) i += 1;
      if (i >= src.length) return null; // 未闭合引号拒绝
      tokens.push(src.slice(start, i));
      i += 1;
    } else {
      const start = i;
      while (i < src.length && !/\s/.test(src[i])) i += 1;
      tokens.push(src.slice(start, i));
    }
  }
  return tokens;
}

/**
 * 严格白名单校验 git diff 子命令参数（去除前导 `git` / `-C <dir>` 后从 `diff` 开始）：
 * - 仅允许不改写路径前缀、不反转增删、不按关键字/行段过滤的只读工作树 diff 选项；
 * - 拒绝 --cached/--staged/-S/-G/-R/-L/--no-index/--relative/--dst-prefix 等一切非白名单选项；
 * - `--` 前至多允许 0 个 ref 或单个 `HEAD`，防用历史 commit diff 冒充当前工作树修改。
 */
export function isSafeWorkingTreeDiffPattern(pattern) {
  const text = String(pattern || '').trim();
  if (!text || SHELL_META_RE.test(text)) return false;
  const tokens = tokenizeSimpleArgs(text);
  if (!tokens || tokens[0] !== 'diff') return false;

  const refs = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === '--') break;
    if (tok.startsWith('-')) {
      if (SAFE_DIFF_BOOL_FLAGS.has(tok)) continue;
      if (tok === '-U' || tok === '--unified') {
        const next = tokens[i + 1];
        if (!next || !/^\d+$/.test(next)) return false;
        i += 1;
        continue;
      }
      if (/^(?:-U\d+|--unified=\d+)$/.test(tok)) continue;
      // 非白名单选项一律拒绝
      return false;
    }
    refs.push(tok);
  }
  if (refs.length === 0) return true;
  if (refs.length === 1 && refs[0] === 'HEAD') return true;
  return false;
}

/**
 * 严格白名单校验针对当前已提交 HEAD 的 `git show <HEAD|headSha> -- <path>` 查询模式：
 * - 仅用于工作区已干净（改动已随 HEAD 提交）的补证场景，绝不采信任意历史提交或未提交脏树；
 * - 拒绝 --stat/--name-only/-S/-G/-L/-R/--no-patch 等一切过滤/截断选项。
 */
export function isSafeCommittedHeadShowPattern(pattern, expectedHeadSha) {
  const text = String(pattern || '').trim();
  const fullSha = String(expectedHeadSha || '').trim().toLowerCase();
  if (!text || !/^[a-f0-9]{7,64}$/.test(fullSha) || SHELL_META_RE.test(text)) return false;
  const tokens = tokenizeSimpleArgs(text);
  if (!tokens || tokens[0] !== 'show') return false;

  const refs = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === '--') break;
    if (tok.startsWith('-')) {
      if (SAFE_DIFF_BOOL_FLAGS.has(tok)) continue;
      if (tok === '-U' || tok === '--unified') {
        const next = tokens[i + 1];
        if (!next || !/^\d+$/.test(next)) return false;
        i += 1;
        continue;
      }
      if (/^(?:-U\d+|--unified=\d+)$/.test(tok)) continue;
      if (tok === '--format=' || tok === '--pretty=' || /^--(?:format|pretty)=(?:oneline|short|medium|full|fuller|raw|email)?$/i.test(tok)) {
        continue;
      }
      return false;
    }
    refs.push(tok);
  }
  if (refs.length === 0) return true;
  if (refs.length !== 1) return false;
  const ref = refs[0];
  if (ref === 'HEAD') return true;
  const lowerRef = ref.toLowerCase();
  return /^[a-f0-9]{7,64}$/.test(lowerRef) && fullSha.startsWith(lowerRef);
}

/**
 * 校验 run_command 中的 `git show <HEAD|headSha> -- <path>` 命令是否严格作用于目标 repoRoot 的当前 HEAD。
 */
export function validateCommittedHeadShowCommand(commandText, cwd, repoRoot, expectedHeadSha, { requireExplicitRoot = false } = {}) {
  if (!repoRoot || !expectedHeadSha || typeof commandText !== 'string') return false;
  const text = commandText.trim();
  if (!text || SHELL_META_RE.test(text)) return false;
  const tokens = tokenizeSimpleArgs(text);
  if (!tokens || tokens.length < 2 || tokens[0] !== 'git') return false;

  const absRoot = resolve(repoRoot);
  let effectiveDir = absRoot;
  let explicitRootBound = false;
  if (cwd) {
    try {
      const absCwd = resolve(absRoot, cwd);
      if (relative(absRoot, absCwd)) return false;
      effectiveDir = absCwd;
      explicitRootBound = true;
    } catch {
      return false;
    }
  }

  let idx = 1;
  let sawDashC = false;
  while (idx < tokens.length && tokens[idx] === '-C') {
    if (sawDashC) return false;
    sawDashC = true;
    const dirArg = tokens[idx + 1];
    if (!dirArg) return false;
    try {
      const targetDir = resolve(effectiveDir, dirArg);
      if (relative(absRoot, targetDir)) return false;
      explicitRootBound = true;
    } catch {
      return false;
    }
    idx += 2;
  }
  if (requireExplicitRoot && !explicitRootBound) return false;

  if (tokens[idx] !== 'show') return false;
  const showPattern = tokens
    .slice(idx)
    .map((t) => (/\s/.test(t) ? `"${t}"` : t))
    .join(' ');
  return isSafeCommittedHeadShowPattern(showPattern, expectedHeadSha);
}

/**
 * 校验 run_command 中的 git diff 命令是否严格作用于当前 workspaceRoot（禁止经 cwd 或 -C 指向跨仓或子目录伪造 diff）。
 */
export function validateWorkingTreeGitDiffCommand(commandText, cwd, workspaceRoot, { requireExplicitRoot = false } = {}) {
  if (!workspaceRoot || typeof commandText !== 'string') return false;
  const text = commandText.trim();
  if (!text || SHELL_META_RE.test(text)) return false;
  const tokens = tokenizeSimpleArgs(text);
  if (!tokens || tokens.length < 2 || tokens[0] !== 'git') return false;

  const absRoot = resolve(workspaceRoot);
  let effectiveDir = absRoot;
  let explicitRootBound = false;
  if (cwd) {
    try {
      const absCwd = resolve(absRoot, cwd);
      if (relative(absRoot, absCwd)) return false;
      effectiveDir = absCwd;
      explicitRootBound = true;
    } catch {
      return false;
    }
  }

  let idx = 1;
  let sawDashC = false;
  while (idx < tokens.length && tokens[idx] === '-C') {
    if (sawDashC) return false;
    sawDashC = true;
    const dirArg = tokens[idx + 1];
    if (!dirArg) return false;
    try {
      const targetDir = resolve(effectiveDir, dirArg);
      if (relative(absRoot, targetDir)) return false;
      explicitRootBound = true;
    } catch {
      return false;
    }
    idx += 2;
  }
  if (requireExplicitRoot && !explicitRootBound) return false;

  if (tokens[idx] !== 'diff') return false;
  const diffPattern = tokens
    .slice(idx)
    .map((t) => (/\s/.test(t) ? `"${t}"` : t))
    .join(' ');
  return isSafeWorkingTreeDiffPattern(diffPattern);
}

/**
 * 解析标准 Unified Diff 文本，严格逐 hunk 核对正文中实际呈现的 old/new 行数是否完整（防截断伪造）。
 * 返回：
 * - hunksByFile: Map<normKey, [start, end][]>（仅收录完整送达的新侧行区间）
 * - deletedFiles: Set<normKey>（仅收录 +++ /dev/null 且全部删除行完整呈现的文件）
 */
export function parseUnifiedDiffHunks(diffText, workspaceRoot, localFn) {
  const hunksByFile = new Map();
  const deletedFiles = new Set();
  if (typeof diffText !== 'string' || !diffText) return { hunksByFile, deletedFiles };

  const lines = diffText.split(/\r?\n/);
  let currentFile = '';
  let currentIsDeleted = false;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 检测文件补丁头：--- a/... 或 --- /dev/null 紧跟 +++ b/... 或 +++ /dev/null
    const mOld = /^--- (?:a\/(.+)|(\/dev\/null))$/.exec(line);
    if (mOld && i + 1 < lines.length) {
      const mNew = /^\+\+\+ (?:b\/(.+)|(\/dev\/null))$/.exec(lines[i + 1]);
      if (mNew) {
        const oldPath = mOld[1] ? mOld[1].replace(/\t.*$/, '').trimEnd() : '';
        const newPath = mNew[1] ? mNew[1].replace(/\t.*$/, '').trimEnd() : '';
        currentIsDeleted = Boolean(mNew[2]);
        const target = currentIsDeleted ? oldPath : newPath;
        const rel = target && workspaceRoot && localFn ? localFn(workspaceRoot, target) : target;
        currentFile = rel ? normKey(rel) : '';
        i += 2;
        continue;
      }
    }

    const mHunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (mHunk && currentFile) {
      const oldCount = mHunk[2] === undefined ? 1 : Number(mHunk[2]);
      const newStart = Number(mHunk[3]);
      const newCount = mHunk[4] === undefined ? 1 : Number(mHunk[4]);

      let oldSeen = 0;
      let newSeen = 0;
      i += 1;
      while (i < lines.length && (oldSeen < oldCount || newSeen < newCount)) {
        const hl = lines[i];
        if (hl.startsWith(' ')) {
          oldSeen += 1;
          newSeen += 1;
          i += 1;
        } else if (hl.startsWith('+')) {
          newSeen += 1;
          i += 1;
        } else if (hl.startsWith('-')) {
          oldSeen += 1;
          i += 1;
        } else if (hl.startsWith('\\ No newline at end of file')) {
          i += 1;
        } else {
          // 遇到截断提示或下一节头，当前 hunk 不完整，立即中止计数
          break;
        }
      }

      if (oldSeen === oldCount && newSeen === newCount) {
        if (currentIsDeleted) {
          if (newCount === 0 && oldCount > 0) deletedFiles.add(currentFile);
        } else {
          const span = newCount === 0
            ? [Math.max(1, newStart), Math.max(1, newStart + 1)]
            : [Math.max(1, newStart), Math.max(1, newStart + newCount - 1)];
          if (!hunksByFile.has(currentFile)) hunksByFile.set(currentFile, []);
          hunksByFile.get(currentFile).push(span);
        }
      }
      continue;
    }

    if (line.startsWith('diff --git ') || line.startsWith('## Query ') || line.startsWith('... [truncated')) {
      currentFile = '';
      currentIsDeleted = false;
    }
    i += 1;
  }

  for (const [k, list] of hunksByFile) {
    hunksByFile.set(k, mergeLineRanges(list));
  }
  return { hunksByFile, deletedFiles };
}

/**
 * 从 mcp_agy-fast_fast_batch_search 回执中提取受校验的 git diff 证据。
 * 仅采信 args.queries[idx-1] 确为合法工作树 git diff 查询的分节，且逐 hunk 核对完整性。
 */
export function extractBatchSearchDiffEvidence(args, body, workspaceRoot, localFn, { requireExplicitRoot = false } = {}) {
  const empty = { hunksByFile: new Map(), deletedFiles: new Set() };
  if (!workspaceRoot || typeof body !== 'string' || !body) return empty;

  const queries = unwrapJsonString(args?.queries);
  if (!Array.isArray(queries) || queries.length === 0) return empty;

  const absRoot = resolve(workspaceRoot);
  const rawCwd = String(unwrapJsonString(args?.cwd ?? '') || '').trim();
  let explicitCwdMatch = false;
  if (rawCwd) {
    try {
      const absCwd = resolve(absRoot, rawCwd);
      // 严禁指向跨仓或子目录（防止嵌套 git 仓库或 diff.relative 错位归算）
      if (relative(absRoot, absCwd)) return empty;
      explicitCwdMatch = true;
    } catch {
      return empty;
    }
  }

  const sectionHeaders = [...body.matchAll(/^## Query (\d+) \[([^\]]+)\] ([^\r\n]+)$/gm)];
  if (!sectionHeaders.length) return empty;

  const hunksByFile = new Map();
  const deletedFiles = new Set();
  const seenQueryNums = new Set();

  for (let idx = 0; idx < sectionHeaders.length; idx += 1) {
    const match = sectionHeaders[idx];
    const queryNum = Number(match[1]);
    const kind = String(match[2] || '').trim().toLowerCase();
    const headerPattern = String(match[3] || '').trim();
    if (kind !== 'git' || !Number.isInteger(queryNum) || queryNum < 1 || queryNum > queries.length) continue;
    if (seenQueryNums.has(queryNum)) continue;
    seenQueryNums.add(queryNum);

    const spec = queries[queryNum - 1];
    if (!spec || typeof spec !== 'object') continue;
    const specType = String(unwrapJsonString(spec.type ?? '') || '').trim().toLowerCase();
    const specPattern = String(unwrapJsonString(spec.pattern ?? '') || '').trim();
    const specPath = String(unwrapJsonString(spec.path ?? '') || '').trim();
    if (specType !== 'git' || !specPattern) continue;
    // 校验单条查询的 path：agy-fast 会把 path 作为 git -C 目标，必须严格等于当前工作区根
    let explicitPathMatch = false;
    if (specPath) {
      try {
        const absSpecPath = resolve(absRoot, specPath);
        if (relative(absRoot, absSpecPath)) continue;
        explicitPathMatch = true;
      } catch {
        continue;
      }
      if (headerPattern !== specPattern && !headerPattern.startsWith(`${specPattern} (`)) continue;
    } else if (headerPattern !== specPattern) {
      continue;
    }
    if (requireExplicitRoot && !explicitCwdMatch && !explicitPathMatch) continue;
    if (!isSafeWorkingTreeDiffPattern(specPattern)) continue;

    const startOffset = match.index + match[0].length;
    const endOffset = idx + 1 < sectionHeaders.length ? sectionHeaders[idx + 1].index : body.length;
    let sectionBody = body.slice(startOffset, endOffset);
    // 截断标记之后的内容直接裁去，避免残尾误解析
    const truncIdx = sectionBody.search(/\r?\n\.\.\. \[truncated\b|\r?\nFull output saved:/);
    if (truncIdx >= 0) {
      sectionBody = sectionBody.slice(0, truncIdx);
    }

    const parsed = parseUnifiedDiffHunks(sectionBody, workspaceRoot, localFn);
    for (const [k, ranges] of parsed.hunksByFile) {
      if (!hunksByFile.has(k)) hunksByFile.set(k, []);
      hunksByFile.get(k).push(...ranges);
    }
    for (const del of parsed.deletedFiles) {
      deletedFiles.add(del);
    }
  }

  for (const [k, list] of hunksByFile) {
    hunksByFile.set(k, mergeLineRanges(list));
  }
  return { hunksByFile, deletedFiles };
}

/**
 * 从 fast_batch_search(type="git") 回执中提取针对当前 HEAD 提交的 `show <HEAD|headSha>` hunk 证据。
 * 仅在目标文件工作区已干净（已提交）时由调用方按 expectedHeadSha 启用，绝不替代脏树 diff。
 */
export function extractBatchSearchHeadShowEvidence(args, body, repoRoot, localFn, expectedHeadSha, { requireExplicitRoot = false } = {}) {
  const empty = { hunksByFile: new Map(), deletedFiles: new Set() };
  if (!repoRoot || !expectedHeadSha || typeof body !== 'string' || !body) return empty;

  const queries = unwrapJsonString(args?.queries);
  if (!Array.isArray(queries) || queries.length === 0) return empty;

  const absRoot = resolve(repoRoot);
  const rawCwd = String(unwrapJsonString(args?.cwd ?? '') || '').trim();
  let explicitCwdMatch = false;
  if (rawCwd) {
    try {
      const absCwd = resolve(absRoot, rawCwd);
      if (relative(absRoot, absCwd)) return empty;
      explicitCwdMatch = true;
    } catch {
      return empty;
    }
  }

  const sectionHeaders = [...body.matchAll(/^## Query (\d+) \[([^\]]+)\] ([^\r\n]+)$/gm)];
  if (!sectionHeaders.length) return empty;

  const hunksByFile = new Map();
  const deletedFiles = new Set();
  const seenQueryNums = new Set();

  for (let idx = 0; idx < sectionHeaders.length; idx += 1) {
    const match = sectionHeaders[idx];
    const queryNum = Number(match[1]);
    const kind = String(match[2] || '').trim().toLowerCase();
    const headerPattern = String(match[3] || '').trim();
    if (kind !== 'git' || !Number.isInteger(queryNum) || queryNum < 1 || queryNum > queries.length) continue;
    if (seenQueryNums.has(queryNum)) continue;
    seenQueryNums.add(queryNum);

    const spec = queries[queryNum - 1];
    if (!spec || typeof spec !== 'object') continue;
    const specType = String(unwrapJsonString(spec.type ?? '') || '').trim().toLowerCase();
    const specPattern = String(unwrapJsonString(spec.pattern ?? '') || '').trim();
    const specPath = String(unwrapJsonString(spec.path ?? '') || '').trim();
    if (specType !== 'git' || !specPattern) continue;
    let explicitPathMatch = false;
    if (specPath) {
      try {
        const absSpecPath = resolve(absRoot, specPath);
        if (relative(absRoot, absSpecPath)) continue;
        explicitPathMatch = true;
      } catch {
        continue;
      }
      if (headerPattern !== specPattern && !headerPattern.startsWith(`${specPattern} (`)) continue;
    } else if (headerPattern !== specPattern) {
      continue;
    }
    if (requireExplicitRoot && !explicitCwdMatch && !explicitPathMatch) continue;
    if (!isSafeCommittedHeadShowPattern(specPattern, expectedHeadSha)) continue;

    const startOffset = match.index + match[0].length;
    const endOffset = idx + 1 < sectionHeaders.length ? sectionHeaders[idx + 1].index : body.length;
    let sectionBody = body.slice(startOffset, endOffset);
    const truncIdx = sectionBody.search(/\r?\n\.\.\. \[truncated\b|\r?\nFull output saved:/);
    if (truncIdx >= 0) {
      sectionBody = sectionBody.slice(0, truncIdx);
    }

    const parsed = parseUnifiedDiffHunks(sectionBody, repoRoot, localFn);
    for (const [k, ranges] of parsed.hunksByFile) {
      if (!hunksByFile.has(k)) hunksByFile.set(k, []);
      hunksByFile.get(k).push(...ranges);
    }
    for (const del of parsed.deletedFiles) {
      deletedFiles.add(del);
    }
  }

  for (const [k, list] of hunksByFile) {
    hunksByFile.set(k, mergeLineRanges(list));
  }
  return { hunksByFile, deletedFiles };
}

function runGitSafe(workspaceRoot, gitArgs) {
  try {
    return {
      ok: true,
      stdout: execFileSync('git', ['-C', workspaceRoot, '-c', 'core.quotepath=false', '-c', 'diff.noprefix=false', ...gitArgs], {
        encoding: 'utf8',
        maxBuffer: GIT_MAX_BUFFER,
        timeout: GIT_TIMEOUT_MS,
        stdio: ['ignore', 'pipe', 'ignore']
      })
    };
  } catch {
    return { ok: false, stdout: '' };
  }
}

function readDiskFileSafe(workspaceRoot, relPath) {
  try {
    const abs = (isAbsolute(relPath) || /^[A-Za-z]:[\\/]/.test(relPath))
      ? resolve(relPath)
      : (workspaceRoot ? join(workspaceRoot, relPath) : '');
    if (!abs || !existsSync(abs)) return null;
    const st = statSync(abs);
    if (!st.isFile() || st.size > MAX_DISK_FILE_BYTES) return null;
    return readFileSync(abs, 'utf8');
  } catch {
    return null;
  }
}

/**
 * 定向批量查询工作区 git status 与 git diff --unified=0 HEAD，绝不全局扫描 -uall。
 * 当文件工作区已干净（例如本轮刚提交）且存在可锚定 editSpans 或本轮新建 HEAD 提交时，
 * 优先精准还原真实变更行段（hunks），不再无脑退回通读数千行整文件。
 * 返回 Map<normKey, { mode: 'hunks'|'full_file'|'deleted', hunks?: [number, number][], diskTotalLines?: number, cleanCommitted?: boolean, headSha?: string }>
 */
export function inspectWorkspaceDiffTargets(workspaceRoot, relPaths, localFn, options = {}) {
  const targets = new Map();
  if (!workspaceRoot || !Array.isArray(relPaths) || relPaths.length === 0) {
    return { isGitRepo: false, targets, headSha: '' };
  }

  const writesByKey = options?.writesByKey instanceof Map ? options.writesByKey : null;
  const turnStartedAt = Number(options?.turnStartedAt || 0);

  const tryAnchorFromEditSpans = (k, diskText) => {
    if (!writesByKey || typeof diskText !== 'string') return null;
    const fw = writesByKey.get(k);
    if (!Array.isArray(fw) || fw.length === 0) return null;
    const located = locatePostReviewEditSpans(diskText, fw);
    if (!located.ok || !located.requiredRanges.length) return null;
    return located.requiredRanges;
  };

  const headCheck = runGitSafe(workspaceRoot, ['rev-parse', '--verify', 'HEAD']);
  if (!headCheck.ok) {
    for (const p of relPaths) {
      const k = normKey(p);
      const diskText = readDiskFileSafe(workspaceRoot, p);
      const diskTotalLines = diskText !== null ? countFileLines(diskText) : 0;
      const anchored = tryAnchorFromEditSpans(k, diskText);
      if (anchored && diskTotalLines > 0) {
        targets.set(k, { mode: 'hunks', path: p, hunks: anchored, diskTotalLines, fromEditSpans: true });
      } else {
        targets.set(k, { mode: 'full_file', path: p, diskTotalLines });
      }
    }
    return { isGitRepo: false, targets, headSha: '' };
  }

  const headSha = headCheck.stdout.trim();
  const uniquePaths = [];
  const seen = new Set();
  for (const p of relPaths) {
    const k = normKey(p);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    uniquePaths.push(p);
  }

  // 分批定向 status（禁止全局 -uall），精确区分未跟踪/新增/删除/已跟踪修改；任一查询异常必须 Fail-Closed
  const untrackedOrAdded = new Set();
  const deletedSet = new Set();
  const hunksByFile = new Map();
  const gitFailedKeys = new Set();

  for (let offset = 0; offset < uniquePaths.length; offset += GIT_BATCH_PATHS) {
    const chunk = uniquePaths.slice(offset, offset + GIT_BATCH_PATHS);

    const statusRes = runGitSafe(workspaceRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...chunk]);
    if (!statusRes.ok) {
      for (const p of chunk) gitFailedKeys.add(normKey(p));
      continue;
    }
    if (statusRes.stdout) {
      const records = statusRes.stdout.split('\0');
      for (let r = 0; r < records.length; r += 1) {
        const rec = records[r];
        if (rec.length < 4) continue;
        const xy = rec.slice(0, 2);
        const rawP = rec.slice(3);
        const rel = localFn ? localFn(workspaceRoot, rawP) : rawP;
        const k = normKey(rel);
        if (!k) continue;
        if (xy === '??' || xy[0] === 'A') {
          untrackedOrAdded.add(k);
        }
        if (xy[0] === 'D' || xy[1] === 'D') {
          deletedSet.add(k);
        }
        // 重命名/复制记录在 -z 下会紧跟一条旧路径，跳过它
        if (xy[0] === 'R' || xy[0] === 'C') r += 1;
      }
    }

    const diffRes = runGitSafe(workspaceRoot, [
      'diff', '--unified=0', '--no-ext-diff', '--no-textconv', '--no-renames', 'HEAD', '--', ...chunk
    ]);
    if (!diffRes.ok) {
      for (const p of chunk) gitFailedKeys.add(normKey(p));
      continue;
    }
    if (diffRes.stdout) {
      const parsed = parseUnifiedDiffHunks(diffRes.stdout, workspaceRoot, localFn);
      for (const [k, ranges] of parsed.hunksByFile) {
        if (!hunksByFile.has(k)) hunksByFile.set(k, []);
        hunksByFile.get(k).push(...ranges);
      }
      for (const del of parsed.deletedFiles) {
        deletedSet.add(del);
      }
    }
  }

  // 对工作区已干净（无 git diff HEAD）但本轮确有写入的已跟踪文件，仅在有明确 turnStartedAt 时惰性探测本轮提交范围
  const cleanCandidates = [];
  for (const p of uniquePaths) {
    const k = normKey(p);
    if (gitFailedKeys.has(k) || untrackedOrAdded.has(k) || deletedSet.has(k)) continue;
    const rawHunks = hunksByFile.get(k);
    if (!rawHunks || rawHunks.length === 0) {
      cleanCandidates.push(p);
    }
  }

  let turnCommittedHunks = null;
  let singleTurnCommitHeadSha = '';
  let turnCommitsExceeded = false;
  const MAX_TURN_COMMITS = 100;
  if (cleanCandidates.length > 0 && headSha && turnStartedAt > 0) {
    // 沿 --first-parent 主干扫描最多 101 条；全扫定位最老窗内提交以抵御局部时钟偏移；触达 101 条上限则标记超限并按 Fail-Closed 退化为 full_file
    const logRes = runGitSafe(workspaceRoot, ['log', '--first-parent', '--format=%H\t%ct', '-n', String(MAX_TURN_COMMITS + 1), 'HEAD']);
    if (logRes.ok && logRes.stdout.trim()) {
      const cutoffMs = turnStartedAt - 10_000;
      const parsedCommits = [];
      let lastInWindowIdx = -1;
      for (const line of logRes.stdout.trim().split(/\r?\n/)) {
        const [sha, secStr] = line.split('\t');
        const sec = Number(secStr);
        if (!sha || !Number.isFinite(sec)) continue;
        parsedCommits.push(sha.trim());
        if (sec * 1000 >= cutoffMs) {
          lastInWindowIdx = parsedCommits.length - 1;
        }
      }
      if (lastInWindowIdx >= MAX_TURN_COMMITS) {
        turnCommitsExceeded = true;
      } else if (lastInWindowIdx >= 0) {
        const turnCommits = parsedCommits.slice(0, lastInWindowIdx + 1);
        const oldestSha = turnCommits[turnCommits.length - 1];
        const parentRes = runGitSafe(workspaceRoot, ['rev-parse', '--verify', `${oldestSha}^`]);
        if (parentRes.ok && parentRes.stdout.trim()) {
          const baseSha = parentRes.stdout.trim();
          turnCommittedHunks = new Map();
          if (turnCommits.length === 1) {
            singleTurnCommitHeadSha = headSha;
          }
          for (let offset = 0; offset < cleanCandidates.length; offset += GIT_BATCH_PATHS) {
            const chunk = cleanCandidates.slice(offset, offset + GIT_BATCH_PATHS);
            const rangeDiffRes = runGitSafe(workspaceRoot, [
              'diff', '--unified=0', '--no-ext-diff', '--no-textconv', '--no-renames', baseSha, 'HEAD', '--', ...chunk
            ]);
            if (!rangeDiffRes.ok) {
              for (const p of chunk) gitFailedKeys.add(normKey(p));
              continue;
            }
            if (rangeDiffRes.stdout) {
              const parsed = parseUnifiedDiffHunks(rangeDiffRes.stdout, workspaceRoot, localFn);
              for (const [k, ranges] of parsed.hunksByFile) {
                if (!turnCommittedHunks.has(k)) turnCommittedHunks.set(k, []);
                turnCommittedHunks.get(k).push(...ranges);
              }
            }
          }
        }
      }
    }
  }

  for (const p of uniquePaths) {
    const k = normKey(p);
    const abs = join(workspaceRoot, p);
    const onDisk = existsSync(abs);

    if (gitFailedKeys.has(k)) {
      const diskText = onDisk ? readDiskFileSafe(workspaceRoot, p) : null;
      const diskTotalLines = diskText !== null ? countFileLines(diskText) : 0;
      targets.set(k, { mode: 'full_file', path: p, isNewFile: false, diskTotalLines });
      continue;
    }

    if (!onDisk && deletedSet.has(k)) {
      targets.set(k, { mode: 'deleted', path: p });
      continue;
    }

    const diskText = onDisk ? readDiskFileSafe(workspaceRoot, p) : null;
    const diskTotalLines = diskText !== null ? countFileLines(diskText) : 0;

    if (untrackedOrAdded.has(k)) {
      targets.set(k, { mode: 'full_file', path: p, isNewFile: true, diskTotalLines });
      continue;
    }

    const rawHunks = mergeLineRanges(hunksByFile.get(k) || []);
    if (rawHunks.length > 0 && diskTotalLines > 0) {
      const clamped = rawHunks.map(([s, e]) => [
        Math.max(1, Math.min(diskTotalLines, s)),
        Math.max(1, Math.min(diskTotalLines, e))
      ]);
      targets.set(k, { mode: 'hunks', path: p, hunks: mergeLineRanges(clamped), diskTotalLines });
      continue;
    }

    // 工作区已干净（例如本轮改动刚被 commit）：若提交数触达上限直接 Fail-Closed 退化为 full_file；否则合并 baseSha..HEAD 与 editSpans 并集防止同文件混改漏行
    if (!turnCommitsExceeded && diskTotalLines > 0) {
      const committedRaw = turnCommittedHunks ? mergeLineRanges(turnCommittedHunks.get(k) || []) : [];
      const clampedCommitted = committedRaw.map(([s, e]) => [
        Math.max(1, Math.min(diskTotalLines, s)),
        Math.max(1, Math.min(diskTotalLines, e))
      ]);
      const anchored = tryAnchorFromEditSpans(k, diskText) || [];
      if (clampedCommitted.length > 0 || anchored.length > 0) {
        targets.set(k, {
          mode: 'hunks',
          path: p,
          hunks: mergeLineRanges([...clampedCommitted, ...anchored]),
          diskTotalLines,
          cleanCommitted: true,
          ...(clampedCommitted.length > 0 ? { fromHeadCommit: true } : { fromEditSpans: true }),
          ...(singleTurnCommitHeadSha ? { headSha: singleTurnCommitHeadSha } : {})
        });
        continue;
      }
    }

    // 既无工作区 diff 又无法精准锚定（例如全文件 write_file 覆写、跨根提交或已删改不透明块），退回整文件覆盖
    targets.set(k, { mode: 'full_file', path: p, isNewFile: false, diskTotalLines });
  }

  return { isGitRepo: true, targets, headSha };
}

/**
 * 对不在任何 Git 仓库中的外部文件（如全局 plugins.json）生成精准覆盖目标：
 * 有可锚定 editSpans 时按精确改动行段校验，新建或整文件覆盖时按整文件校验。
 */
export function inspectExternalFileTarget(absPath, fileWrites = []) {
  try {
    if (!absPath || !existsSync(absPath)) {
      return { mode: 'full_file', path: absPath, diskTotalLines: 0 };
    }
    const st = statSync(absPath);
    if (!st.isFile() || st.size > MAX_DISK_FILE_BYTES) {
      return { mode: 'full_file', path: absPath, diskTotalLines: 0 };
    }
    const diskText = readFileSync(absPath, 'utf8');
    const diskTotalLines = countFileLines(diskText);
    if (Array.isArray(fileWrites) && fileWrites.length > 0) {
      const located = locatePostReviewEditSpans(diskText, fileWrites);
      if (located.ok && located.requiredRanges.length > 0 && diskTotalLines > 0) {
        return { mode: 'hunks', path: absPath, hunks: located.requiredRanges, diskTotalLines, fromEditSpans: true };
      }
    }
    return { mode: 'full_file', path: absPath, isNewFile: false, diskTotalLines };
  } catch {
    return { mode: 'full_file', path: absPath, diskTotalLines: 0 };
  }
}

const BATCH_SEARCH_SPILL_FOOTER_RE = /(?:\r?\n\.\.\.\s*\[truncated\b[^\r\n]*\])?\r?\n\.\.\.\s*\[Full output saved:\s*(.+?)(?:\s*\(\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|bytes)\))?(?:\s*;\s*inspect with[^\r\n]*)?\]\s*$/i;
const SHOWING_LINES_HEADER_RE = /^Showing lines (\d+)-(\d+) of (\d+)\r?\n/;

/**
 * 从 agy-fast fast_batch_search 截断回执尾部提取官方声明的 spill 落盘文件路径与内联完整前缀行。
 * 严格锚定回执末尾的 `... [Full output saved: ...]` 尾注，拒绝正文中任意出现的文本行；内联前缀保守丢弃截断末行。
 */
export function extractBatchSearchSpillInfo(body) {
  if (typeof body !== 'string' || !body) return null;
  const m = BATCH_SEARCH_SPILL_FOOTER_RE.exec(body);
  if (!m || !m[1]) return null;
  const rawPath = m[1].trim().replace(/^['"]|['"]$/g, '');
  if (!rawPath || (!isAbsolute(rawPath) && !/^[A-Za-z]:[\\/]/.test(rawPath))) return null;

  const inlineRaw = m.index > 0 ? body.slice(0, m.index) : '';
  const inlineLines = [];
  if (inlineRaw) {
    const split = inlineRaw.replace(/\r\n/g, '\n').split('\n');
    // 截断前的最后一行可能被按字节截断，保守丢弃末行，仅保留 1..(K-1) 确定完整的内联前缀行
    const safeCount = split.length > 1 ? split.length - 1 : 0;
    for (let i = 0; i < safeCount; i += 1) {
      inlineLines.push(split[i]);
    }
  }
  return {
    path: rawPath,
    pathKey: absPathKey(rawPath),
    inlineLines
  };
}

/**
 * 从审查员读取指定 spill 文件的 read_file 宿主回执中提取确定完整送达的行数据：
 * - 常规 `Showing lines S-E of T`：直接映射 1-based 行号到正文行；
 * - 字节分片 `Partial read`：支持带行号前缀的单页直取，以及同分块多页 `ByteOffset` 连续拼装后还原行文本。
 */
export function extractReadFileDeliveredSpillChunk(rawBody, args = {}) {
  if (typeof rawBody !== 'string' || !rawBody) return null;
  const showMatch = SHOWING_LINES_HEADER_RE.exec(rawBody);
  if (showMatch) {
    const first = Number(showMatch[1]);
    const last = Number(showMatch[2]);
    const total = Number(showMatch[3]);
    if (
      !Number.isInteger(first) || !Number.isInteger(last) || !Number.isInteger(total) ||
      first < 1 || last < first || last > total
    ) {
      return null;
    }
    const payload = rawBody.slice(showMatch[0].length).replace(/\r\n/g, '\n');
    const rawLines = payload.split('\n');
    const expected = last - first + 1;
    if (rawLines.length > expected && rawLines[rawLines.length - 1] === '') {
      rawLines.pop();
    }
    if (rawLines.length < expected - 1) return null;
    const count = Math.min(rawLines.length, expected);
    const lines = new Map();
    for (let i = 0; i < count; i += 1) {
      lines.set(first + i, rawLines[i]);
    }
    return { kind: 'lines', first, last, total, lines };
  }

  const partialMatch = PARTIAL_READ_RE.exec(rawBody);
  if (partialMatch) {
    const first = Number(partialMatch[1]);
    const last = Number(partialMatch[2]);
    const total = Number(partialMatch[3]);
    const byteStart = Number(partialMatch[4]);
    const byteEnd = Number(partialMatch[5]);
    const byteTotal = Number(partialMatch[6]);
    const nextOffset = partialMatch[7] !== undefined ? Number(partialMatch[7]) : null;
    if (
      !Number.isInteger(first) || !Number.isInteger(last) || !Number.isInteger(total) ||
      first < 1 || last < first || last > total ||
      !Number.isInteger(byteStart) || !Number.isInteger(byteEnd) || !Number.isInteger(byteTotal) ||
      byteStart < 0 || byteEnd <= byteStart || byteEnd > byteTotal
    ) {
      return null;
    }
    if (nextOffset !== null && nextOffset !== byteEnd) return null;
    if (Number(args?.StartLine ?? 1) !== first) return null;
    if (args?.EndLine != null && Math.min(Number(args.EndLine), total) !== last) return null;
    if (Number(args?.ByteOffset ?? 0) !== byteStart) return null;

    const payload = rawBody.slice(partialMatch[0].length);
    if (!payload) return null;
    const lines = new Map();
    const rawLines = payload.replace(/\r\n/g, '\n').split('\n');
    const endsWithNewline = /\n$/.test(payload);
    if (endsWithNewline) {
      rawLines.pop();
    } else if (byteEnd < byteTotal) {
      rawLines.pop();
    }
    if (byteStart > 0 && rawLines.length > 0) {
      rawLines.shift();
    }
    let sawNumbered = false;
    for (const line of rawLines) {
      const lm = /^(\d+): (.*)$/.exec(line);
      if (!lm) break;
      const num = Number(lm[1]);
      if (!Number.isInteger(num) || num < first || num > last) break;
      sawNumbered = true;
      lines.set(num, lm[2]);
    }
    if (!sawNumbered && byteStart === 0) {
      for (let i = 0; i < rawLines.length && first + i <= last; i += 1) {
        lines.set(first + i, rawLines[i]);
      }
    }
    return {
      kind: 'partial',
      first,
      last,
      total,
      byteStart,
      byteEnd,
      byteTotal,
      payload,
      lines
    };
  }

  return null;
}

/**
 * 将同一 fast_batch_search 调用的内联完整前缀与审查员后续对对应 spill 文件实际 read_file 读回的片段
 * 按行号有序还原为连续文本；任何未读空洞处插入截断哨兵，防止跨空洞伪造 hunk 或错挂文件头。
 */
export function reconstructSpillReadText(inlineLines, spillChunks) {
  const lineMap = new Map();
  if (Array.isArray(inlineLines)) {
    for (let i = 0; i < inlineLines.length; i += 1) {
      lineMap.set(i + 1, inlineLines[i]);
    }
  }

  const partialBlocks = new Map();
  for (const chunk of spillChunks || []) {
    if (!chunk) continue;
    if (chunk.lines instanceof Map) {
      for (const [ln, text] of chunk.lines) {
        lineMap.set(ln, text);
      }
    }
    if (chunk.kind === 'partial') {
      const key = `${chunk.first}:${chunk.last}:${chunk.total}:${chunk.byteTotal}`;
      if (!partialBlocks.has(key)) {
        partialBlocks.set(key, { first: chunk.first, last: chunk.last, byteTotal: chunk.byteTotal, parts: [] });
      }
      partialBlocks.get(key).parts.push({ byteStart: chunk.byteStart, byteEnd: chunk.byteEnd, payload: chunk.payload });
    }
  }

  // 若同一 Partial read 块经 ByteOffset 从 0 连续读至 byteTotal，按字节无缝拼回该块全部行
  for (const block of partialBlocks.values()) {
    const sorted = block.parts.slice().sort((a, b) => a.byteStart - b.byteStart || b.byteEnd - a.byteEnd);
    let through = 0;
    const buffers = [];
    for (const part of sorted) {
      if (part.byteStart > through) break;
      if (part.byteEnd <= through) continue;
      const partBuf = Buffer.from(String(part.payload || ''), 'utf8');
      const skipBytes = through - part.byteStart;
      if (skipBytes > partBuf.length) break;
      const takeLen = Math.min(partBuf.length - skipBytes, part.byteEnd - through);
      if (takeLen <= 0) break;
      buffers.push(partBuf.subarray(skipBytes, skipBytes + takeLen));
      through += takeLen;
    }
    if (through === block.byteTotal && buffers.length > 0) {
      const fullText = Buffer.concat(buffers).toString('utf8').replace(/\r\n/g, '\n');
      const rawLines = fullText.split('\n');
      const expected = block.last - block.first + 1;
      if (rawLines.length > expected && rawLines[rawLines.length - 1] === '') rawLines.pop();
      const count = Math.min(rawLines.length, expected);
      for (let i = 0; i < count; i += 1) {
        const lineNum = block.first + i;
        const m = /^(\d+): (.*)$/.exec(rawLines[i]);
        lineMap.set(lineNum, m && Number(m[1]) === lineNum ? m[2] : rawLines[i]);
      }
    }
  }

  if (lineMap.size === 0) return '';
  const sortedNums = [...lineMap.keys()].sort((a, b) => a - b);
  const out = [];
  if (sortedNums[0] > 1) {
    out.push('... [truncated: unread gap]');
  }
  for (let i = 0; i < sortedNums.length; i += 1) {
    if (i > 0 && sortedNums[i] > sortedNums[i - 1] + 1) {
      out.push('... [truncated: unread gap]');
    }
    out.push(lineMap.get(sortedNums[i]));
  }
  return out.join('\n');
}

/**
 * 将审后编辑动作（Target/Replacement）精确定位到当前磁盘文件行号，并计算净行数变化 delta。
 * 支持同一文件审后多次连续重叠编辑（按逆序重放还原至审前基线，同时产出 finalToOldLine 精确行映射）。
 * 只要存在新建覆盖、不透明编辑或任意编辑无法逆序定位，返回 { ok: false }（Fail-Closed）。
 */
export function locatePostReviewEditSpans(diskText, postWrites) {
  if (typeof diskText !== 'string' || !Array.isArray(postWrites) || postWrites.length === 0) {
    return { ok: false, requiredRanges: [], anchoredEdits: [], totalDelta: 0 };
  }

  const fileLines = splitFileLines(diskText);
  const diskEndsWithNewline = /\r?\n$/.test(diskText);
  const currentTotal = fileLines.length;
  const flatSpans = [];
  for (const w of postWrites) {
    if (!w || w.isCreate || w.opaque || !Array.isArray(w.editSpans) || w.editSpans.length === 0) {
      return { ok: false, requiredRanges: [], anchoredEdits: [], totalDelta: 0 };
    }
    for (const span of w.editSpans) {
      flatSpans.push(span);
    }
  }
  if (flatSpans.length === 0) {
    return { ok: false, requiredRanges: [], anchoredEdits: [], totalDelta: 0 };
  }

  // 每条记录保留当前工作行文本与对应的最终磁盘 1-based 行号（被逆序还原出的旧行记 null）
  let work = fileLines.map((text, idx) => ({ text, finalLine: idx + 1 }));
  const dirtyFinalLines = new Set();
  const anchoredEdits = [];
  let totalDelta = 0;
  let allUniquelyAnchored = true;

  const findBlockMatches = (arr, linesToMatch) => {
    const out = [];
    if (!linesToMatch.length) return out;
    for (let i = 0; i <= arr.length - linesToMatch.length; i += 1) {
      let matched = true;
      for (let j = 0; j < linesToMatch.length; j += 1) {
        if (arr[i + j].text !== linesToMatch[j]) {
          matched = false;
          break;
        }
      }
      if (matched) out.push(i);
    }
    return out;
  };

  const markDirtyRange = (startIdx, endIdx) => {
    for (let k = startIdx; k < endIdx; k += 1) {
      const fl = work[k]?.finalLine;
      if (Number.isInteger(fl) && fl >= 1) dirtyFinalLines.add(fl);
    }
  };

  for (let sIdx = flatSpans.length - 1; sIdx >= 0; sIdx -= 1) {
    const span = flatSpans[sIdx];
    let normTarget = String(span.target || '').replace(/\r\n/g, '\n');
    let normRepl = String(span.replacement || '').replace(/\r\n/g, '\n');
    // 兼容 edit_file 带尾换行符的场景：双边同带尾换行直接剥离；或单边 replacement 带尾换行且文件自身以换行结尾时，仅允许在文件末尾匹配时剥离
    const bothTrailingNl = normTarget.endsWith('\n') && normRepl.endsWith('\n');
    if (bothTrailingNl) {
      normTarget = normTarget.slice(0, -1);
      normRepl = normRepl.slice(0, -1);
    }
    let aLines = splitLinesLf(normTarget);
    let bLines = splitLinesLf(normRepl);

    if (bLines.length === 0 || (bLines.length === 1 && bLines[0] === '' && normRepl === '')) {
      // 纯删空块无法靠 replacement 锚定
      return { ok: false, requiredRanges: [], anchoredEdits: [], totalDelta: 0 };
    }

    let rawIndices = findBlockMatches(work, bLines);
    if (rawIndices.length === 0 && !bothTrailingNl && diskEndsWithNewline && normRepl.endsWith('\n')) {
      const trimmedRepl = normRepl.slice(0, -1);
      const trimmedBLines = splitLinesLf(trimmedRepl);
      const trimmedTarget = normTarget.endsWith('\n') ? normTarget.slice(0, -1) : normTarget;
      const eofIdx = work.length - trimmedBLines.length;
      const eofMatches = findBlockMatches(work, trimmedBLines).filter((pos) => pos === eofIdx);
      if (eofMatches.length === 1) {
        aLines = splitLinesLf(trimmedTarget);
        bLines = trimmedBLines;
        rawIndices = eofMatches;
      }
    }

    if (rawIndices.length === 0) {
      return { ok: false, requiredRanges: [], anchoredEdits: [], totalDelta: 0 };
    }

    const delta = bLines.length - aLines.length;
    totalDelta += delta;

    let prefix = 0;
    const minLen = Math.min(aLines.length, bLines.length);
    while (prefix < minLen && aLines[prefix] === bLines[prefix]) prefix += 1;
    let suffix = 0;
    const maxSuf = minLen - prefix;
    while (
      suffix < maxSuf &&
      aLines[aLines.length - 1 - suffix] === bLines[bLines.length - 1 - suffix]
    ) {
      suffix += 1;
    }
    const coreLen = bLines.length - prefix - suffix;

    for (const pos of rawIndices) {
      if (coreLen > 0) {
        markDirtyRange(pos + prefix, pos + prefix + coreLen);
      } else {
        // 纯删行（夹在上下文 prefix/suffix 之间）：锚定紧邻的 1–2 个可见最终行
        const anchorIdx = Math.min(work.length - 1, pos + prefix);
        if (anchorIdx >= 0) {
          const fl1 = work[anchorIdx]?.finalLine;
          if (Number.isInteger(fl1) && fl1 >= 1) {
            dirtyFinalLines.add(fl1);
            if (fl1 + 1 <= currentTotal) dirtyFinalLines.add(fl1 + 1);
          }
        }
      }
    }

    if (rawIndices.length > 1) {
      allUniquelyAnchored = false;
      // 多处重复匹配时，若前面还有待逆序还原的更早编辑，无法唯一回退文本（Fail-Closed）
      if (sIdx > 0) {
        return { ok: false, requiredRanges: [], anchoredEdits: [], totalDelta: 0 };
      }
      continue;
    }

    const pos = rawIndices[0];
    const startFl = coreLen > 0
      ? work[pos + prefix]?.finalLine
      : work[Math.min(work.length - 1, pos + prefix)]?.finalLine;
    const endFl = coreLen > 0
      ? work[pos + prefix + coreLen - 1]?.finalLine
      : (Number.isInteger(startFl) ? Math.min(currentTotal, startFl + 1) : null);
    if (Number.isInteger(startFl) && Number.isInteger(endFl) && startFl <= endFl) {
      anchoredEdits.push({ start: startFl, end: endFl, delta });
    }

    // 逆序还原 work[pos .. pos+bLines.length) -> aLines，保留未变前后缀的 finalLine 映射
    const restored = new Array(aLines.length);
    for (let k = 0; k < aLines.length; k += 1) {
      let mappedFinal = null;
      if (k < prefix) {
        mappedFinal = work[pos + k]?.finalLine ?? null;
      } else if (k >= aLines.length - suffix) {
        const tailOffset = aLines.length - k;
        mappedFinal = work[pos + bLines.length - tailOffset]?.finalLine ?? null;
      }
      restored[k] = { text: aLines[k], finalLine: mappedFinal };
    }
    work.splice(pos, bLines.length, ...restored);
  }

  const requiredRanges = mergeLineRanges([...dirtyFinalLines].map((ln) => [ln, ln]));
  let finalToOldLine = null;
  if (allUniquelyAnchored) {
    finalToOldLine = new Map();
    for (let i = 0; i < work.length; i += 1) {
      const fl = work[i].finalLine;
      if (Number.isInteger(fl) && fl >= 1 && !dirtyFinalLines.has(fl)) {
        finalToOldLine.set(fl, i + 1);
      }
    }
  }

  return {
    ok: true,
    allUniquelyAnchored,
    currentTotal,
    requiredRanges,
    anchoredEdits: anchoredEdits.sort((a, b) => a.start - b.start),
    totalDelta,
    finalToOldLine
  };
}

function rangesOverlap(a, b) {
  return a[0] <= b[1] && b[0] <= a[1];
}

/**
 * 校验单个文件在多轮审查（支持审后二次定向复核）下的覆盖情况。
 * 返回：{ verified: boolean, missingRanges?: [number, number][], mode: string }
 */
export function verifyFileReviewCoverage({
  workspaceRoot,
  relPath,
  matchKey = '',
  fileWrites,
  exemptPostWrites = [],
  targetInfo,
  reviewRecords
}) {
  const mode = targetInfo?.mode || 'full_file';
  if (!Array.isArray(fileWrites) || fileWrites.length === 0 || !Array.isArray(reviewRecords) || reviewRecords.length === 0) {
    return { verified: false, missingRanges: targetInfo?.hunks, mode };
  }

  const key = matchKey || normKey(relPath);
  const lastWrite = fileWrites[fileWrites.length - 1];

  // 合并所有晚于该文件最后一次写入的合法审查证据
  const postLastReviews = reviewRecords.filter((r) => r.turnIndex > lastWrite.turnIndex);
  if (postLastReviews.length === 0) {
    return { verified: false, missingRanges: targetInfo?.hunks, mode };
  }

  const mergedFull = postLastReviews.some((r) => r.fullFiles.has(key));
  const mergedDeleted = postLastReviews.some((r) => r.deletedFiles.has(key));
  const mergedRanges = mergeLineRanges(postLastReviews.flatMap((r) => r.lineRangesByFile.get(key) || []));

  if (mode === 'deleted') {
    return { verified: mergedDeleted, mode };
  }

  if (mergedFull) {
    return { verified: true, mode };
  }

  // 若处于 targeted_fix_after_review（末轮已审文件定向小修豁免），剥离审后小修行段并核验全部审前改动已被原审查覆盖
  if (Array.isArray(exemptPostWrites) && exemptPostWrites.length > 0) {
    const exemptCheck = verifyWithExemptTargetedFix({
      workspaceRoot,
      relPath,
      key,
      exemptPostWrites,
      targetInfo,
      postLastReviews,
      postLastRanges: mergedRanges
    });
    if (exemptCheck.verified) return { verified: true, mode };
    if (exemptCheck.missingRanges?.length) {
      return { verified: false, missingRanges: exemptCheck.missingRanges, mode };
    }
  }

  if (mode === 'hunks' && Array.isArray(targetInfo?.hunks) && targetInfo.hunks.length > 0) {
    const missingByLatest = findUncoveredRanges(targetInfo.hunks, mergedRanges);
    if (missingByLatest.length === 0) {
      return { verified: true, mode };
    }
    // 尝试审后增量复核：检查是否存在早于最后写入、晚于首批写入的旧审查覆盖了未改旧 hunk
    const inc = tryIncrementalVerification({
      workspaceRoot,
      relPath,
      key,
      fileWrites,
      targetInfo,
      reviewRecords,
      postLastRanges: mergedRanges
    });
    if (inc.verified) return { verified: true, mode };
    return { verified: false, missingRanges: inc.missingRanges || missingByLatest, mode };
  }

  // mode === 'full_file'（未跟踪新建文件或无 git diff）
  const diskTotal = targetInfo?.diskTotalLines || 0;
  if (diskTotal > 0 && findUncoveredRanges([[1, diskTotal]], mergedRanges).length === 0) {
    return { verified: true, mode };
  }

  if (targetInfo?.isNewFile && diskTotal > 0) {
    const inc = tryIncrementalVerification({
      workspaceRoot,
      relPath,
      key,
      fileWrites,
      targetInfo,
      reviewRecords,
      postLastRanges: mergedRanges
    });
    if (inc.verified) return { verified: true, mode };
    return { verified: false, missingRanges: inc.missingRanges, mode };
  }

  return { verified: false, mode };
}

function mapFinalSpanToOldRange(part, located, oldTotal) {
  if (located.finalToOldLine instanceof Map) {
    const oldStart = located.finalToOldLine.get(part[0]);
    const oldEnd = located.finalToOldLine.get(part[1]);
    if (
      !Number.isInteger(oldStart) || !Number.isInteger(oldEnd) ||
      oldStart < 1 || oldEnd > oldTotal ||
      (oldEnd - oldStart) !== (part[1] - part[0])
    ) {
      return null;
    }
    return [oldStart, oldEnd];
  }
  let deltaAbove = 0;
  for (const ed of located.anchoredEdits) {
    if (ed.end < part[0]) deltaAbove += ed.delta;
  }
  const oldStart = part[0] - deltaAbove;
  const oldEnd = part[1] - deltaAbove;
  if (oldStart < 1 || oldEnd > oldTotal) return null;
  return [oldStart, oldEnd];
}

/**
 * 针对 targeted_fix_after_review：末轮审后定向小修（< minChangedLines 且无新文件）对应的行段免再审，
 * 但仍严格按行数不变量核验全部审前改动已被原审查员 100% 覆盖。
 */
function verifyWithExemptTargetedFix({
  workspaceRoot,
  relPath,
  key,
  exemptPostWrites,
  targetInfo,
  postLastReviews,
  postLastRanges
}) {
  const diskText = (workspaceRoot || isAbsolute(relPath) || /^[A-Za-z]:[\\/]/.test(relPath))
    ? readDiskFileSafe(workspaceRoot || '', relPath)
    : null;
  if (diskText === null) return { verified: false };

  const located = locatePostReviewEditSpans(diskText, exemptPostWrites);
  if (!located.ok) return { verified: false };

  const totals = [...new Set(postLastReviews.map((r) => r.totalLinesByFile.get(key)).filter((n) => Number.isInteger(n) && n > 0))];
  if (totals.length !== 1) return { verified: false };
  const oldTotal = totals[0];
  if (oldTotal + located.totalDelta !== located.currentTotal) return { verified: false };

  // 原审查员曾完整通读审前整文件（涵盖新建文件与大文件全读）
  if (findUncoveredRanges([[1, oldTotal]], postLastRanges).length === 0) {
    return { verified: true };
  }

  // 已跟踪大文件：排除被审后小修覆盖的 hunk，其余审前旧 hunk 反推旧行号后必须全部被原审查覆盖
  if (targetInfo?.mode === 'hunks' && Array.isArray(targetInfo.hunks) && located.allUniquelyAnchored) {
    const uncovered = [];
    for (const hunk of targetInfo.hunks) {
      const nonExemptParts = findUncoveredRanges([hunk], located.requiredRanges);
      if (nonExemptParts.length === 0) continue;
      for (const part of nonExemptParts) {
        const mapped = mapFinalSpanToOldRange(part, located, oldTotal);
        if (!mapped || findUncoveredRanges([mapped], postLastRanges).length > 0) {
          uncovered.push(part);
        }
      }
    }
    if (uncovered.length === 0) return { verified: true };
    return { verified: false, missingRanges: mergeLineRanges(uncovered) };
  }

  return { verified: false };
}

function tryIncrementalVerification({
  workspaceRoot,
  relPath,
  key,
  fileWrites,
  targetInfo,
  reviewRecords,
  postLastRanges
}) {
  // 寻找最近的“夹在审前写入与审后写入之间”的历史审查分界点
  const lastWrite = fileWrites[fileWrites.length - 1];
  const priorReviews = reviewRecords.filter((r) => r.turnIndex < lastWrite.turnIndex);
  if (priorReviews.length === 0) return { verified: false };

  const diskText = (workspaceRoot || isAbsolute(relPath) || /^[A-Za-z]:[\\/]/.test(relPath))
    ? readDiskFileSafe(workspaceRoot || '', relPath)
    : null;
  if (diskText === null) return { verified: false };

  // 从最近的先序审查向早序尝试，任一较新切点未成立时不提前中断，继续回溯更早的全量审查切点
  const uniquePriorTurns = [...new Set(priorReviews.map((r) => r.turnIndex))].sort((a, b) => b - a);
  let bestMissing = null;
  for (const splitTurn of uniquePriorTurns) {
    // 严格把同回合（turnIndex === splitTurn）写入归入 postWrites，禁止并行同回合写入被静默丢弃
    const preWrites = fileWrites.filter((w) => w.turnIndex < splitTurn);
    const postWrites = fileWrites.filter((w) => w.turnIndex >= splitTurn);
    if (preWrites.length === 0 || postWrites.length === 0) continue;

    // 仅合并严格夹在 preWrites 之后与 postWrites 之间、确定观察到同一静止审前版本的先序审查（禁止同回合跨版本拼凑）
    const lastPreWriteTurn = preWrites[preWrites.length - 1].turnIndex;
    const firstPostWriteTurn = postWrites[0].turnIndex;
    const r1List = priorReviews.filter((r) => r.turnIndex > lastPreWriteTurn && r.turnIndex < firstPostWriteTurn);
    if (r1List.length === 0) continue;
    const r1Full = r1List.some((r) => r.fullFiles.has(key));
    const r1Ranges = mergeLineRanges(r1List.flatMap((r) => r.lineRangesByFile.get(key) || []));
    const r1Totals = [...new Set(r1List.map((r) => r.totalLinesByFile.get(key)).filter((n) => Number.isInteger(n) && n > 0))];
    if (r1Totals.length !== 1) continue;
    const oldTotal = r1Totals[0];

    const located = locatePostReviewEditSpans(diskText, postWrites);
    if (!located.ok) continue;

    // 严格数学不变量：oldTotal + sum(deltas) === currentTotal
    if (oldTotal + located.totalDelta !== located.currentTotal) continue;

    // 审后所有改动区间必须 100% 被 R2（晚于最后写入的审查员）覆盖
    const postMissing = findUncoveredRanges(located.requiredRanges, postLastRanges);
    if (postMissing.length > 0) {
      if (!bestMissing) bestMissing = postMissing;
      continue;
    }

    // 情况 1：R1 曾完整读完旧版整文件（1..oldTotal）-> 新建文件和大文件均可直接成立
    if (r1Full || findUncoveredRanges([[1, oldTotal]], r1Ranges).length === 0) {
      return { verified: true };
    }

    // 情况 2：已跟踪修改文件，R1 未全文件通读但覆盖了全部未被 R2 重读且未再改动的旧 hunk 子段（须全部审后编辑唯一锚定才能反推旧行号）
    if (targetInfo?.mode === 'hunks' && Array.isArray(targetInfo.hunks) && located.allUniquelyAnchored) {
      const uncovered = [];
      for (const hunk of targetInfo.hunks) {
        const notInR2 = findUncoveredRanges([hunk], postLastRanges);
        if (notInR2.length === 0) continue;
        for (const part of notInR2) {
          // 防御不变量：审后编辑区间已由 postMissing === 0 保证被 R2 覆尽，若仍重叠则拒绝借 R1
          if (located.requiredRanges.some((r) => rangesOverlap(part, r))) {
            uncovered.push(part);
            continue;
          }
          // 反推至 R1 时刻的精确旧行号（支持审后多次重叠编辑后的精确行映射）
          const mapped = mapFinalSpanToOldRange(part, located, oldTotal);
          if (!mapped || findUncoveredRanges([mapped], r1Ranges).length > 0) {
            uncovered.push(part);
          }
        }
      }
      if (uncovered.length === 0) return { verified: true };
      if (!bestMissing) bestMissing = mergeLineRanges(uncovered);
    }
  }

  return bestMissing ? { verified: false, missingRanges: bestMissing } : { verified: false };
}

function coalesceDisplayRanges(ranges, { maxGap = 30, maxSpan = 180 } = {}) {
  if (!Array.isArray(ranges) || ranges.length <= 1) return ranges || [];
  const out = [ranges[0].slice()];
  for (let i = 1; i < ranges.length; i += 1) {
    const [s, e] = ranges[i];
    const last = out[out.length - 1];
    if (s - last[1] <= maxGap && e - last[0] + 1 <= maxSpan) {
      if (e > last[1]) last[1] = e;
    } else {
      out.push([s, e]);
    }
  }
  return out;
}

/**
 * 格式化单个文件的缺口提示标签，如 `Foo.cs (L120-135, L480)`。
 * 缺口较多时先将相邻（间隔 <= 30 行、单段 <= 180 行）的零碎行段并拢为无损补读区间；
 * 即使仍超 8 段也保留首尾行段（绝不隐藏文件末尾漏审行号导致二次盲猜拦截）。
 */
export function formatUncoveredGapLabel(path, missingRanges) {
  const ranges = mergeLineRanges(missingRanges || []);
  if (!ranges.length) return path;
  const fmt = ([s, e]) => (s === e ? `L${s}` : `L${s}-${e}`);
  if (ranges.length <= 6) {
    return `${path} (${ranges.map(fmt).join(', ')})`;
  }
  const coalesced = coalesceDisplayRanges(ranges);
  if (coalesced.length <= 8) {
    return `${path} (${coalesced.map(fmt).join(', ')})`;
  }
  const head = coalesced.slice(0, 5).map(fmt).join(', ');
  const tail = coalesced.slice(-2).map(fmt).join(', ');
  return `${path} (${head}, ..., ${tail} 共 ${coalesced.length} 段)`;
}
