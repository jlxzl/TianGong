/**
 * 天工（TianGong）确定性仓库卫生与防泄露静态扫描引擎
 * - 零第三方运行时依赖，全链路 Fail-Open
 * - 覆盖明文凭据、会话 URI、Unicode Bidi 伪装、JSON BOM、SKILL frontmatter、本机个人绝对路径、
 *   PowerShell 中文缺 BOM、规则体积上限、Markdown 死链及项目级 .tiangong/hygiene.json 定制规则
 */

import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, opendirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { normalizePositiveInt } from './cli-contract.mjs';
import { auditDisplayText, displayFinding } from './audit-display.mjs';
import { ensureRepoTiangongMigrated, getRepoTiangongPath } from './repo-tiangong.mjs';
import { loadTestTiers } from './test-tiers.mjs';
import {
  TEST_CASE_SPLIT_RE,
  TEST_CONSTRUCTION_RULES,
  TEST_SPECIAL_RULES,
  isTestFile
} from './test-rules.mjs';
import {
  matchGlob,
  matchPathGlob,
  matchSegmentWildcard,
  normalizeGlobSegments,
  normalizeSlashes
} from './path-glob.mjs';
import {
  MAX_HYGIENE_RULE_FILES,
  MAX_HYGIENE_RULE_MESSAGE_CHARS,
  MAX_HYGIENE_RULE_PATTERN_CHARS
} from './evolution-contract.mjs';
import {
  ADJACENT_PREFIX_PLACEHOLDER_RE,
  ADJACENT_SUFFIX_PLACEHOLDER_RE,
  BIDI_CONTROL_RE,
  CONVERSATION_FIXTURE_LINE_RE,
  CONVERSATION_REGEX_LITERAL_RE,
  CONVERSATION_URI_RE,
  POSIX_USER_PATH_RE,
  SECRET_PATTERNS,
  SECRET_PLACEHOLDER_RE,
  WIN_USER_PATH_RE,
  isPlaceholderUsername,
  maskSecretToken
} from './privacy-redact.mjs';

export const HYGIENE_SEVERITIES = Object.freeze({
  BLOCK: 'block',
  WARN: 'warn'
});

const MAX_SCAN_FILE_BYTES = 1024 * 1024;
const DEFAULT_MAX_RULE_WARN_BYTES = 16384;
const DEFAULT_MAX_RULE_BLOCK_BYTES = 24576;
const DEFAULT_MAX_FORMAT_ITEMS = 8;
const GIT_EXEC_TIMEOUT_MS = 5000;
const GIT_EXEC_MAX_BUFFER = 8 * 1024 * 1024;

const BUILTIN_IGNORED_SEGMENTS = new Set(['.git', 'node_modules', 'dist', 'release']);
const BUILTIN_IGNORED_BASENAMES = new Set(['package-lock.json']);

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.tiff', '.avif',
  '.pdf', '.zip', '.gz', '.tar', '.tgz', '.7z', '.rar', '.bz2', '.xz',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.wav', '.ogg', '.webm', '.avi', '.mov',
  '.exe', '.dll', '.so', '.dylib', '.bin', '.node', '.wasm', '.o', '.a', '.lib',
  '.db', '.sqlite', '.sqlite3', '.pyc', '.pyo', '.class', '.jar', '.war', '.psd'
]);

const VALID_PERSONAL_PATH_POLICIES = new Set(['remote_only', 'always', 'warn_only']);

const NON_ASCII_RE = /[^\x00-\x7F]/;
const EMOJI_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;

const RULE_BASENAMES = new Set(['AGENTS.MD', 'CLAUDE.MD', 'GEMINI.MD']);
const RULE_SUBDIR_RE = /^(?:\.agents\/rules|\.claude\/rules|rules)\/.+\.md$/i;
const SKILL_DIR_MD_RE = /^skills\/.+\.md$/i;
const DOCS_DIR_MD_RE = /^docs\/.+\.md$/i;

const BACKTICK_SPAN_RE = /`([^`\r\n]+)`/g;
const EXPLICIT_REPO_PATH_RE = /^(?:\.\/)?(?:src|scripts|skills|docs|rules|sidecars|test)\/[^\s]+$/;
const HAS_FILE_EXT_RE = /\.[a-zA-Z0-9_-]{1,10}$/;

const RETIRED_MODEL_ID_RE = /(?<![A-Za-z0-9_.-])(?:claude-(?:instant|2(?:\.[01])?|3(?:[-.][57])?-(?:sonnet|opus|haiku)(?:-[0-9]{8})?|opus-4-(?:(?:0|1|5)(?:-[0-9]{8})?|[0-9]{8})|sonnet-4-(?:(?:0|5)(?:-[0-9]{8})?|[0-9]{8}))|gemini-(?:1\.0|1\.5|2\.0)-(?:pro|flash)(?:-[a-z0-9.-]+)?|gpt-(?:3\.5-turbo|4-turbo|4-0314|4-0613)(?:-[a-z0-9.-]+)?)(?![A-Za-z0-9_.-])/gi;
const STALE_MODEL_EXEMPT_LINE_RE = /(?:退役|弃用|已移除|旧版|迁移|禁止使用|不要使用|替代|deprecated|retired|obsolete|removed|legacy|migration|do\s+not\s+use|replace\s+with|new\s+RegExp)/i;

function hasUtf8Bom(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
}

function isBinaryBuffer(buf, ext) {
  if (BINARY_EXTS.has(ext)) return true;
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function formatBidiSnippet(line) {
  const escaped = String(line || '').replace(
    BIDI_CONTROL_RE,
    (ch) => `[U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}]`
  );
  return auditDisplayText(escaped, { singleLine: true, maxChars: 120 });
}

function makeSnippet(text) {
  return auditDisplayText(text, { singleLine: true, maxChars: 120 });
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

const MAX_IGNORE_RULES = 200;
const MAX_IGNORE_PATTERN_LEN = 512;
const MAX_CUSTOM_RULES = 50;
const MAX_CUSTOM_RULE_HITS_PER_FILE = 20;

function isSafeRelativeRulePattern(rawPath) {
  if (typeof rawPath !== 'string') return false;
  const rawTrim = rawPath.trim();
  if (!rawTrim || rawTrim.length > MAX_IGNORE_PATTERN_LEN) return false;
  const norm = normalizeSlashes(rawTrim);
  if (!norm) return false;
  if (rawTrim.startsWith('/') || rawTrim.startsWith('\\') || isAbsolute(rawTrim) || isAbsolute(norm) || /^[A-Za-z]:/.test(norm)) {
    return false;
  }
  if (/(?:^|\/)\.\.(?:\/|$)/.test(norm)) return false;
  return true;
}

function sanitizeCustomRuleFiles(rawFiles) {
  if (rawFiles === undefined || rawFiles === null) {
    return { valid: true, files: [] };
  }
  if (!Array.isArray(rawFiles)) {
    return { valid: false, files: [] };
  }
  if (rawFiles.length === 0) {
    return { valid: true, files: [] };
  }
  const files = [];
  const seen = new Set();
  for (const rawItem of rawFiles) {
    if (files.length >= MAX_HYGIENE_RULE_FILES) break;
    if (!isSafeRelativeRulePattern(rawItem)) continue;
    const norm = normalizeSlashes(rawItem).replace(/\/+$/, '');
    if (!norm) continue;
    const key = norm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    files.push(norm);
  }
  // 声明了非空 files 但全部非法/越界时，拒绝整条规则，严禁退化为全仓通配
  if (files.length === 0) {
    return { valid: false, files: [] };
  }
  return { valid: true, files };
}

function normalizeCustomRules(rawRules, { compileRegex = false } = {}) {
  if (!Array.isArray(rawRules)) return [];
  const out = [];
  for (const item of rawRules) {
    if (out.length >= MAX_CUSTOM_RULES) break;
    if (!isPlainObject(item)) continue;
    if (typeof item.pattern !== 'string') continue;
    const pattern = item.pattern.trim();
    if (!pattern || pattern.length > MAX_HYGIENE_RULE_PATTERN_CHARS) continue;

    let regex;
    try {
      regex = new RegExp(pattern);
    } catch {
      continue;
    }

    const fileCheck = sanitizeCustomRuleFiles(item.files);
    if (!fileCheck.valid) continue;

    const rawMessage = typeof item.message === 'string' ? item.message.trim() : '';
    const message = (auditDisplayText(rawMessage) || `命中自定义卫生规则：${auditDisplayText(pattern).slice(0, 60)}`).slice(0, MAX_HYGIENE_RULE_MESSAGE_CHARS);
    const sevRaw = String(item.severity || '').trim().toLowerCase();
    const severity = sevRaw === HYGIENE_SEVERITIES.BLOCK
      ? HYGIENE_SEVERITIES.BLOCK
      : HYGIENE_SEVERITIES.WARN;

    if (compileRegex) {
      out.push({ pattern, regex, message, files: fileCheck.files, severity });
    } else {
      out.push({ pattern, message, files: fileCheck.files, severity });
    }
  }
  return out;
}

function isInsideDir(rootDir, targetAbs) {
  const rel = relative(rootDir, targetAbs).replace(/\\/g, '/');
  return rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}

function isPathInsideWorkspace(workspaceRoot, absPath) {
  if (!isInsideDir(workspaceRoot, absPath)) return false;
  try {
    return isInsideDir(realpathSync(workspaceRoot), realpathSync(absPath));
  } catch {
    return false;
  }
}

function classifyWorkspacePath(workspaceRoot, absPath) {
  if (workspaceRoot && !isInsideDir(workspaceRoot, absPath)) return 'outside';
  if (!existsSync(absPath)) return 'missing';
  if (workspaceRoot && !isPathInsideWorkspace(workspaceRoot, absPath)) return 'outside';
  return 'ok';
}

function compileIgnoreMatcher(ignorePaths) {
  const rawList = Array.isArray(ignorePaths) ? ignorePaths : [];
  const rules = [];
  for (const item of rawList) {
    if (rules.length >= MAX_IGNORE_RULES) break;
    if (typeof item !== 'string') continue;
    const norm = normalizeSlashes(item);
    if (!norm || norm.length > MAX_IGNORE_PATTERN_LEN) continue;
    const clean = norm.replace(/\/+$/, '');
    if (!clean) continue;
    if (norm.includes('*') || norm.includes('?')) {
      const hasSlash = norm.includes('/');
      if (hasSlash) {
        const patSegs = normalizeGlobSegments(clean);
        if (patSegs.length > 0) rules.push({ hasSlash: true, patSegs });
      } else {
        const pat = clean === '**' ? '*' : clean.replace(/\*{2,}/g, '*').toLowerCase();
        rules.push({ hasSlash: false, pat });
      }
    } else {
      rules.push({ exact: clean, prefix: `${clean}/` });
    }
  }
  return (relPath) => {
    const norm = normalizeSlashes(relPath);
    if (!norm) return true;
    const parts = norm.split('/').filter(Boolean);
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (BUILTIN_IGNORED_SEGMENTS.has(parts[i])) return true;
    }
    if (parts.length > 0 && BUILTIN_IGNORED_SEGMENTS.has(parts[0])) return true;
    const base = parts[parts.length - 1] || '';
    if (BUILTIN_IGNORED_BASENAMES.has(base)) return true;

    const lowerNorm = norm.toLowerCase();
    const lowerBase = base.toLowerCase();
    const lowerParts = parts.map((p) => p.toLowerCase());
    for (const rule of rules) {
      if (rule.patSegs || rule.pat !== undefined) {
        if (rule.hasSlash ? matchPathGlob(rule.patSegs, lowerParts) : matchSegmentWildcard(rule.pat, lowerBase)) {
          return true;
        }
      } else {
        const lowerExact = rule.exact.toLowerCase();
        const lowerPrefix = rule.prefix.toLowerCase();
        if (lowerNorm === lowerExact || lowerNorm.startsWith(lowerPrefix) || lowerBase === lowerExact) {
          return true;
        }
      }
    }
    return false;
  };
}

/**
 * 探测目标工作区是否已配置 git remote（失败 Fail-Open 返回 false）
 * @param {string} workspaceRoot
 * @returns {boolean}
 */
export function hasGitRemote(workspaceRoot) {
  try {
    if (!workspaceRoot || typeof workspaceRoot !== 'string') return false;
    const absRoot = resolve(workspaceRoot);
    if (!existsSync(absRoot)) return false;
    const out = execFileSync('git', ['-C', absRoot, 'remote'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: GIT_EXEC_TIMEOUT_MS
    });
    return Boolean(String(out || '').trim());
  } catch {
    return false;
  }
}

function parsePorcelainLine(line) {
  if (!line || line.length < 4) return '';
  const status = line.slice(0, 2);
  // 跳过已删除或双端删除条目
  if (status === 'D ' || status === ' D' || status === 'DD') return '';
  let body = line.slice(3).trim();
  const arrowIdx = body.lastIndexOf(' -> ');
  if (arrowIdx >= 0) {
    body = body.slice(arrowIdx + 4).trim();
  }
  return body.replace(/^"(.*)"$/, '$1');
}

// 只调用只读 Git 子命令；不执行用户给出的命令、不创建临时索引或写入对象库。
function readGit(cwd, args, input) {
  return execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], {
    input, stdio: ['pipe', 'pipe', 'ignore'], timeout: GIT_EXEC_TIMEOUT_MS,
    maxBuffer: GIT_EXEC_MAX_BUFFER, windowsHide: true
  });
}

function selectionPaths({ repoPath, paths = [], pathFile, nul }) {
  if (!pathFile) return paths;
  // 标准输入与外部动态文件在工具执行前不可见，不能将未知限定条件当成全仓。
  if (pathFile === '-') return null;
  const file = resolve(repoPath, pathFile);
  const st = lstatSync(file);
  if (!st.isFile() || st.size > MAX_SCAN_FILE_BYTES) return null;
  const entries = readFileSync(file, 'utf8').split(nul ? '\0' : /\r?\n/).filter(Boolean);
  if (!nul) {
    for (const [i, item] of entries.entries()) {
      if (item.startsWith('"')) entries[i] = JSON.parse(item);
    }
  }
  return entries.length ? entries : null;
}

// --raw 配合 -z 同时取得阶段 0 的对象编号与原始路径。禁用重命名配对，直接扫描目标端。
function stagedObjects(cwd, flags = [], paths = []) {
  const rows = readGit(cwd, [...flags, 'diff', '--cached', '--raw', '--no-abbrev', '--no-renames',
    '--no-ext-diff', '--no-relative', '-z', '--', ...paths]).toString().split('\0');
  const objects = new Map();
  for (let i = 0; i + 1 < rows.length; i += 2) {
    const [, mode, , oid] = rows[i].split(' ');
    if (/^100[0-7]{3}$/.test(mode) && /^[a-f0-9]+$/.test(oid) && !/^0+$/.test(oid)) objects.set(rows[i + 1], oid);
  }
  return objects;
}

/** 从暂存快照出发，只用命令选中的工作区改动覆盖它。普通路径提交排除其余暂存项。 */
export function collectGitCommitFiles(target, roots = new Map()) {
  const rootFor = cwd => {
    if (!roots.has(cwd)) {
      let root = '';
      try { root = resolve(readGit(cwd, ['rev-parse', '--show-toplevel']).toString().trimEnd()); } catch { /* 非仓库 */ }
      roots.set(cwd, root);
    }
    return roots.get(cwd);
  };
  const workspaceRoot = rootFor(target.repoPath);
  const empty = { workspaceRoot, files: [], stagedBlobs: new Map(), usedStaged: true };
  if (!workspaceRoot) return empty;
  try {
    const paths = selectionPaths(target);
    if (!paths) return empty;
    const only = paths.length > 0 && !target.include;
    const stagedBlobs = stagedObjects(target.repoPath, target.pathFlags, only ? paths : []);
    const worktree = new Set();
    const adds = (target.adds || []).filter(add => rootFor(add.repoPath) === workspaceRoot);
    const names = (cwd, args) => readGit(cwd, args).toString().split('\0').filter(Boolean);
    const others = (cwd, flags, specs, force) => names(cwd, [...flags, 'ls-files', '--others',
      '--full-name', '-z', ...(force ? [] : ['--exclude-standard']), '--', ...specs]);
    const diffArgs = ['diff', '--name-only', '--no-relative', '--no-renames', '--no-ext-diff', '-z'];
    // -a 和 -u 只取已跟踪改动。暂存后又修改的文件，以这次是否会重新收录为准。
    const overlay = (cwd, flags, specs) => {
      const changed = names(cwd, [...flags, ...diffArgs, '--', ...specs]);
      let againstHead;
      if (changed.some(path => stagedBlobs.has(path))) {
        try { againstHead = new Set(names(cwd, [...flags, ...diffArgs, 'HEAD', '--', ...specs])); }
        catch { /* 无首个提交时没有 HEAD */ }
      }
      for (const path of changed) {
        stagedBlobs.delete(path);
        if (!againstHead || againstHead.has(path)) worktree.add(path);
      }
    };
    let selectedNew;
    for (const add of adds) {
      const specs = selectionPaths(add);
      if (!specs) continue;
      const cwd = specs.length ? add.repoPath : workspaceRoot;
      if (!only && !target.all) overlay(cwd, add.pathFlags, specs);
      if (add.update) continue;
      const added = others(cwd, add.pathFlags, specs, add.force);
      if (only && added.length) selectedNew ??= new Set(others(target.repoPath, target.pathFlags, paths, true));
      for (const path of added) if (!only || selectedNew.has(path)) worktree.add(path);
    }
    if (target.all || paths.length) overlay(target.repoPath, target.pathFlags, paths);
    return { workspaceRoot, files: [...stagedBlobs.keys(), ...worktree], stagedBlobs, usedStaged: !worktree.size };
  } catch { return empty; }
}

// 先取大小再按批读 blob，避免每个文件都启动 Git，且大文件不会挤掉同批的小文件。
function stagedReader(root, objects) {
  const sizes = new Map();
  const ids = [...new Set(objects.values())];
  if (ids.length) {
    const info = readGit(root, ['cat-file', '--batch-check'], ids.join('\n') + '\n');
    for (const row of info.toString().split('\n')) {
      const [id, type, size] = row.split(' ');
      if (type === 'blob' && Number(size) <= MAX_SCAN_FILE_BYTES) sizes.set(id, Number(size));
    }
  }
  const batches = new Map();
  let batch = [], bytes = 0;
  for (const [id, size] of sizes) {
    if (bytes + size + 128 > GIT_EXEC_MAX_BUFFER) { batch = []; bytes = 0; }
    batch.push(id);
    batches.set(id, batch);
    bytes += size + 128;
  }
  const cache = new Map();
  return id => {
    if (!batches.has(id)) return null;
    if (!cache.has(id)) {
      cache.clear();
      const group = batches.get(id);
      const data = readGit(root, ['cat-file', '--batch'], group.join('\n') + '\n');
      let pos = 0;
      for (const key of group) {
        const end = data.indexOf(10, pos);
        if (end < 0 || data.toString('ascii', pos, end) !== `${key} blob ${sizes.get(key)}`) break;
        pos = end + 1 + sizes.get(key);
        cache.set(key, data.subarray(end + 1, pos));
        pos++;
      }
    }
    return cache.get(id);
  };
}

/**
 * 采集 git 工作区待检文件列表（防中文路径转义，全链路 Fail-Open）
 * @param {string} workspaceRoot
 * @param {{ stagedOnly?: boolean }} [opts]
 * @returns {{ files: string[], usedStaged: boolean, workspaceRoot?: string, stagedBlobs?: Map<string,string> }}
 */
export function collectGitChangedFiles(workspaceRoot, { stagedOnly = false } = {}) {
  const usedStaged = Boolean(stagedOnly);
  const files = [];
  const seen = new Set();

  const pushFile = (raw) => {
    const clean = String(raw || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    files.push(clean);
  };

  try {
    if (!workspaceRoot || typeof workspaceRoot !== 'string') {
      return { files, usedStaged };
    }
    const absRoot = resolve(workspaceRoot);
    if (!existsSync(absRoot)) {
      return { files, usedStaged };
    }

    if (usedStaged) {
      return collectGitCommitFiles({ repoPath: absRoot });
    }

    let headDiffOk = false;
    try {
      const diffOut = execFileSync(
        'git',
        ['-c', 'core.quotepath=false', '-C', absRoot, 'diff', '--name-only', '--diff-filter=ACMR', 'HEAD'],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: GIT_EXEC_TIMEOUT_MS,
          maxBuffer: GIT_EXEC_MAX_BUFFER
        }
      );
      headDiffOk = true;
      for (const line of diffOut.split(/\r?\n/)) {
        pushFile(line);
      }
    } catch {
      headDiffOk = false;
    }

    if (!headDiffOk) {
      try {
        const stOut = execFileSync(
          'git',
          ['-c', 'core.quotepath=false', '-C', absRoot, 'status', '--porcelain', '-uall'],
          {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: GIT_EXEC_TIMEOUT_MS,
            maxBuffer: GIT_EXEC_MAX_BUFFER
          }
        );
        for (const line of stOut.split(/\r?\n/)) {
          pushFile(parsePorcelainLine(line));
        }
      } catch {
        // Fail-Open
      }
    }

    try {
      const untrackedOut = execFileSync(
        'git',
        ['-c', 'core.quotepath=false', '-C', absRoot, 'ls-files', '--others', '--exclude-standard'],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: GIT_EXEC_TIMEOUT_MS,
          maxBuffer: GIT_EXEC_MAX_BUFFER
        }
      );
      for (const line of untrackedOut.split(/\r?\n/)) {
        pushFile(line);
      }
    } catch {
      // Fail-Open
    }
  } catch {
    // Fail-Open
  }

  return { files, usedStaged };
}

/**
 * 读取工作区可选项目级卫生配置 .tiangong/hygiene.json（不存在或损坏 Fail-Open 返回 null）
 * @param {string} workspaceRoot
 */
export function loadProjectHygieneConfig(workspaceRoot) {
  try {
    if (!workspaceRoot || typeof workspaceRoot !== 'string') return null;
    const absRoot = resolve(workspaceRoot);
    ensureRepoTiangongMigrated(absRoot);
    const cfgPath = getRepoTiangongPath(absRoot, 'hygiene');
    if (!existsSync(cfgPath)) return null;
    if (!isPathInsideWorkspace(absRoot, cfgPath)) return null;
    const st = statSync(cfgPath);
    if (!st.isFile() || st.size > MAX_SCAN_FILE_BYTES) return null;
    const rawText = readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(rawText);
    if (!isPlainObject(parsed)) return null;

    const ignorePaths = Array.isArray(parsed.ignorePaths)
      ? parsed.ignorePaths
          .filter((s) => typeof s === 'string')
          .map((s) => normalizeSlashes(s))
          .filter(Boolean)
      : [];

    const maxWarnRaw = Number(parsed.maxRuleWarnBytes);
    const maxBlockRaw = Number(parsed.maxRuleBlockBytes);
    const maxRuleWarnBytes = Number.isFinite(maxWarnRaw) && maxWarnRaw > 0 ? Math.floor(maxWarnRaw) : null;
    const maxRuleBlockBytes = Number.isFinite(maxBlockRaw) && maxBlockRaw > 0 ? Math.floor(maxBlockRaw) : null;

    const policyRaw = String(parsed.blockPersonalPaths || '').trim();
    const blockPersonalPaths = VALID_PERSONAL_PATH_POLICIES.has(policyRaw) ? policyRaw : '';

    const syncTokens = [];
    if (Array.isArray(parsed.syncTokens)) {
      for (const grp of parsed.syncTokens) {
        if (!isPlainObject(grp)) continue;
        const files = Array.isArray(grp.files)
          ? grp.files
              .filter((f) => typeof f === 'string')
              .filter((f) => {
                const rawTrim = f.trim();
                const norm = normalizeSlashes(rawTrim);
                if (!norm) return false;
                if (isAbsolute(rawTrim) || isAbsolute(norm) || /^[A-Za-z]:/.test(norm)) return false;
                if (/(?:^|\/)\.\.(?:\/|$)/.test(norm)) return false;
                return true;
              })
              .map((f) => normalizeSlashes(f))
          : [];
        const tokens = Array.isArray(grp.tokens)
          ? grp.tokens.filter((t) => typeof t === 'string' && t.length > 0)
          : [];
        if (files.length === 0 || tokens.length === 0) continue;
        const sevRaw = String(grp.severity || '').trim().toLowerCase();
        syncTokens.push({
          name: String(grp.name || '').trim() || `group-${syncTokens.length + 1}`,
          files,
          tokens,
          severity: sevRaw === HYGIENE_SEVERITIES.BLOCK ? HYGIENE_SEVERITIES.BLOCK : HYGIENE_SEVERITIES.WARN
        });
      }
    }

    const customRules = normalizeCustomRules(parsed.customRules, { compileRegex: false });

    return {
      ignorePaths,
      noEmoji: parsed.noEmoji === true,
      hardBlockRuleSize: parsed.hardBlockRuleSize === true,
      maxRuleWarnBytes,
      maxRuleBlockBytes,
      blockPersonalPaths,
      syncTokens,
      customRules
    };
  } catch {
    return null;
  }
}

function isWorkspaceInsidePersonalConfigDir(workspaceRoot) {
  if (!workspaceRoot) return false;
  const norm = resolve(workspaceRoot).replace(/\\/g, '/').toLowerCase();
  return /(?:^|\/)\.(?:claude|gemini|codex|cursor)(?:\/|$)/.test(norm);
}

function isTestOrFixtureFile(relFile) {
  const norm = normalizeSlashes(relFile).toLowerCase();
  if (!norm) return false;
  if (/(?:^|\/)(?:test|tests|__tests__|fixtures)\//.test(norm)) return true;
  if (/(?:^|\/)[^/]+\.test\.[^/]+$/.test(norm)) return true;
  return false;
}

function isRuleFilePath(relFile) {
  const norm = normalizeSlashes(relFile);
  if (!norm) return false;
  const base = basename(norm).toUpperCase();
  if (RULE_BASENAMES.has(base)) return true;
  return RULE_SUBDIR_RE.test(norm);
}

function isSkillFilePath(relFile) {
  const norm = normalizeSlashes(relFile);
  if (!norm) return false;
  if (basename(norm).toUpperCase() === 'SKILL.MD') return true;
  return SKILL_DIR_MD_RE.test(norm);
}

function isDocsMdFilePath(relFile) {
  return DOCS_DIR_MD_RE.test(normalizeSlashes(relFile));
}

function stripYamlInlineComment(val) {
  const s = String(val || '');
  let quote = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(s[i - 1]))) {
      return s.slice(0, i).trim();
    }
  }
  return s.trim();
}

function unwrapYamlScalar(raw) {
  const trimmed = stripYamlInlineComment(raw);
  if (!trimmed || trimmed === 'null' || trimmed === '~') return '';
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function checkSkillFrontmatter(text, relFile, findings) {
  const lines = String(text || '').split(/\r?\n/);
  const firstLine = (lines[0] || '').replace(/^\uFEFF/, '').trim();
  if (firstLine !== '---') {
    findings.push({
      severity: HYGIENE_SEVERITIES.BLOCK,
      code: 'skill_frontmatter_invalid',
      file: relFile,
      line: 1,
      message: 'SKILL.md 缺少起始 YAML frontmatter 分隔符 "---"',
      snippet: makeSnippet(lines[0] || '(empty)')
    });
    return;
  }

  let closeIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) {
    findings.push({
      severity: HYGIENE_SEVERITIES.BLOCK,
      code: 'skill_frontmatter_invalid',
      file: relFile,
      line: 1,
      message: 'SKILL.md 的 YAML frontmatter 未闭合（缺少结束 "---"）',
      snippet: '---'
    });
    return;
  }

  const fields = new Map();
  let activeMultilineKey = '';
  for (let i = 1; i < closeIdx; i += 1) {
    const rawLine = lines[i];
    if (/^\s*$/.test(rawLine) || /^\s*#/.test(rawLine)) continue;

    if (activeMultilineKey && /^\s+/.test(rawLine)) {
      const part = rawLine.trim();
      if (part) {
        const cur = fields.get(activeMultilineKey);
        cur.value = cur.value ? `${cur.value} ${part}` : part;
      }
      continue;
    }

    activeMultilineKey = '';
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(rawLine);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const rest = m[2].trim();
    if (/^[|>][+-]?$/.test(rest) || rest === '') {
      fields.set(key, { value: '', line: i + 1 });
      activeMultilineKey = key;
    } else {
      fields.set(key, { value: unwrapYamlScalar(rest), line: i + 1 });
    }
  }

  const missing = [];
  let reportLine = 1;
  for (const requiredKey of ['name', 'description']) {
    const rec = fields.get(requiredKey);
    if (!rec || !rec.value) {
      missing.push(requiredKey);
      if (rec?.line && reportLine === 1) reportLine = rec.line;
    }
  }

  if (missing.length > 0) {
    findings.push({
      severity: HYGIENE_SEVERITIES.BLOCK,
      code: 'skill_frontmatter_invalid',
      file: relFile,
      line: reportLine,
      message: `SKILL.md frontmatter 缺少非空必需字段：${missing.join('、')}`,
      snippet: missing.map((k) => `${k}:`).join(', ')
    });
  }
}

/**
 * 剥离 Markdown fenced code block（保留行数与 1-based 行号对齐）
 */
function stripMarkdownFencedLines(lines) {
  const out = [];
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!fenceChar) {
      const openMatch = /^\s*(`{3,}|~{3,})/.exec(line);
      if (openMatch) {
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        out.push('');
        continue;
      }
      out.push(line);
    } else {
      const closeMatch = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        fenceChar = '';
        fenceLen = 0;
      }
      out.push('');
    }
  }

  return out;
}

function maskInlineCodeSpans(line) {
  return String(line || '').replace(/`[^`\r\n]*`/g, (m) => ' '.repeat(m.length));
}

function parseMarkdownLinkTarget(rawTarget) {
  let target = String(rawTarget || '').trim();
  if (!target) return '';
  if (target.startsWith('<')) {
    const endAngle = target.indexOf('>');
    if (endAngle > 0) {
      target = target.slice(1, endAngle).trim();
    }
  } else {
    target = target.split(/\s+/)[0].trim();
  }
  return target;
}

function shouldSkipMarkdownTarget(target) {
  if (!target) return true;
  if (target.startsWith('#') || target.startsWith('/')) return true;
  if (/^(?:[a-z][a-z0-9+.-]*:)/i.test(target)) return true;
  if (/[<>{}*?]|(?:\$\{)/.test(target)) return true;
  return false;
}

/**
 * 线性 O(N) 扫描单行 Markdown 链接 [text](target)，避免正则回溯引发 ReDoS
 * @param {string} line
 * @returns {Array<{ rawMatch: string, rawTarget: string }>}
 */
function scanMarkdownLinks(line) {
  const matches = [];
  let pos = 0;
  let floor = 0;
  let closeIdx = -1;
  while (pos < line.length) {
    const mid = line.indexOf('](', pos);
    if (mid === -1) break;
    if (closeIdx < mid + 2) {
      closeIdx = line.indexOf(')', mid + 2);
      if (closeIdx === -1) break; // 本行后续无 ')'，剩余 '](' 均无法闭合
    }
    let openIdx = -1;
    for (let k = mid - 1; k >= floor; k -= 1) {
      const ch = line[k];
      if (ch === ']') break;
      if (ch === '[') {
        openIdx = k;
        break;
      }
    }
    if (openIdx !== -1 && closeIdx > mid + 2) {
      matches.push({
        rawMatch: line.slice(openIdx, closeIdx + 1),
        rawTarget: line.slice(mid + 2, closeIdx)
      });
      pos = closeIdx + 1;
      floor = closeIdx + 1;
    } else {
      pos = mid + 2;
      floor = mid + 2;
    }
  }
  return matches;
}

function checkMarkdownLinksAndRefs(lines, relFile, absFilePath, workspaceRoot, { isRuleOrSkill, isDocsMd }, findings) {
  const nonFencedLines = stripMarkdownFencedLines(lines);
  const baseDir = dirname(absFilePath);

  for (let idx = 0; idx < nonFencedLines.length; idx += 1) {
    const rawLine = nonFencedLines[idx];
    if (!rawLine) continue;
    const lineNo = idx + 1;

    // 1. 相对链接 [text](target)（剥离行内反引号防语法示例误报）
    const linkScanLine = maskInlineCodeSpans(rawLine);
    for (const linkMatch of scanMarkdownLinks(linkScanLine)) {
      const target = parseMarkdownLinkTarget(linkMatch.rawTarget);
      if (shouldSkipMarkdownTarget(target)) continue;
      const cleanPart = target.split('#')[0].split('?')[0].trim();
      if (!cleanPart) continue;

      let decoded = cleanPart;
      try {
        decoded = decodeURIComponent(cleanPart);
      } catch {
        // 保留原始字符串
      }

      const resolvedTarget = resolve(baseDir, decoded);
      const pathStatus = classifyWorkspacePath(workspaceRoot, resolvedTarget);
      if (pathStatus !== 'ok') {
        findings.push({
          severity: HYGIENE_SEVERITIES.WARN,
          code: 'broken_markdown_link',
          file: relFile,
          line: lineNo,
          message: pathStatus === 'outside'
            ? `Markdown 相对链接越出工作区边界：${cleanPart}`
            : `Markdown 相对链接目标不存在：${cleanPart}`,
          snippet: makeSnippet(linkMatch.rawMatch)
        });
      }
    }

    // 2. 规则/技能文件反引号中的显式项目内路径校验
    if (isRuleOrSkill && workspaceRoot) {
      BACKTICK_SPAN_RE.lastIndex = 0;
      let spanMatch;
      while ((spanMatch = BACKTICK_SPAN_RE.exec(rawLine)) !== null) {
        const inner = String(spanMatch[1] || '').trim();
        if (!inner || !EXPLICIT_REPO_PATH_RE.test(inner)) continue;
        if (/[<>{}*?$]/.test(inner)) continue;

        const cleanPath = normalizeSlashes(
          inner.split('#')[0].replace(/:\d+(?:-\d+)?$/, '')
        );
        if (!cleanPath || !HAS_FILE_EXT_RE.test(cleanPath)) continue;

        const targetAbs = resolve(workspaceRoot, cleanPath);
        const pathStatus = classifyWorkspacePath(workspaceRoot, targetAbs);
        if (pathStatus !== 'ok') {
          findings.push({
            severity: HYGIENE_SEVERITIES.WARN,
            code: 'broken_markdown_link',
            file: relFile,
            line: lineNo,
            message: pathStatus === 'outside'
              ? `规则/技能引用了越出工作区边界的路径：${cleanPath}`
              : `规则/技能引用了不存在的项目路径：${cleanPath}`,
            snippet: makeSnippet(spanMatch[0])
          });
        }
      }
    }
  }
  void isDocsMd;
}

function checkRuleOrSkillStaleModels(lines, relFile, findings) {
  const nonFencedLines = stripMarkdownFencedLines(lines);
  for (let idx = 0; idx < nonFencedLines.length; idx += 1) {
    const rawLine = nonFencedLines[idx];
    if (!rawLine || STALE_MODEL_EXEMPT_LINE_RE.test(rawLine)) continue;
    const lineNo = idx + 1;
    RETIRED_MODEL_ID_RE.lastIndex = 0;
    const seenOnLine = new Set();
    let match;
    while ((match = RETIRED_MODEL_ID_RE.exec(rawLine)) !== null) {
      const modelId = match[0];
      const key = modelId.toLowerCase();
      if (seenOnLine.has(key)) continue;
      seenOnLine.add(key);
      findings.push({
        severity: HYGIENE_SEVERITIES.WARN,
        code: 'stale_model_id',
        file: relFile,
        line: lineNo,
        message: `规则/技能中出现疑似已退役模型标识 ${modelId}，建议核实是否过期或改为动态配置引用`,
        snippet: makeSnippet(modelId)
      });
    }
  }
}

function checkLineRules({
  lines,
  relFile,
  personalPathSeverity,
  exemptPersonalPath,
  currentUserName,
  noEmoji,
  findings
}) {
  const lowerCurrentUser = String(currentUserName || '').trim().toLowerCase();

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (!line) continue;
    const lineNo = idx + 1;

    // (a) secret_token
    for (const spec of SECRET_PATTERNS) {
      spec.re.lastIndex = 0;
      let m;
      while ((m = spec.re.exec(line)) !== null) {
        const token = m[0];
        const before = line.slice(Math.max(0, m.index - 20), m.index);
        const after = line.slice(m.index + token.length, m.index + token.length + 20);
        const isPlaceholder = spec.allowLinePlaceholder
          ? /(?:\b(?:EXAMPLE|DUMMY|FAKE|PLACEHOLDER|XXXX)\b|00000000)/i.test(line)
          : (SECRET_PLACEHOLDER_RE.test(token) ||
             ADJACENT_PREFIX_PLACEHOLDER_RE.test(before) ||
             ADJACENT_SUFFIX_PLACEHOLDER_RE.test(after));
        if (isPlaceholder) {
          continue;
        }
        findings.push({
          severity: HYGIENE_SEVERITIES.BLOCK,
          code: 'secret_token',
          file: relFile,
          line: lineNo,
          message: `检测到高置信明文凭据（${spec.label}），提交前必须移除并轮换密钥`,
          snippet: makeSnippet(maskSecretToken(token))
        });
      }
    }

    // (b) conversation_uri
    if (!CONVERSATION_REGEX_LITERAL_RE.test(line) && !CONVERSATION_FIXTURE_LINE_RE.test(line)) {
      CONVERSATION_URI_RE.lastIndex = 0;
      let cm;
      while ((cm = CONVERSATION_URI_RE.exec(line)) !== null) {
        const uri = cm[0];
        const idPart = uri.slice('conversation://'.length);
        if (/^([0-9a-f-])\1+$/i.test(idPart)) continue;
        findings.push({
          severity: HYGIENE_SEVERITIES.BLOCK,
          code: 'conversation_uri',
          file: relFile,
          line: lineNo,
          message: '检测到本机 conversation:// 会话内部链接，禁止提交进仓库',
          snippet: makeSnippet(uri)
        });
      }
    }

    // (c) bidi_control_char
    BIDI_CONTROL_RE.lastIndex = 0;
    if (BIDI_CONTROL_RE.test(line)) {
      findings.push({
        severity: HYGIENE_SEVERITIES.BLOCK,
        code: 'bidi_control_char',
        file: relFile,
        line: lineNo,
        message: '检测到 Unicode Bidi 双向控制伪装字符，请清理隐藏控制符',
        snippet: formatBidiSnippet(line)
      });
    }

    // (f) personal_abs_path
    if (!exemptPersonalPath) {
      const pushPersonalPathFinding = (fullMatch, userName) => {
        if (isPlaceholderUsername(userName)) return;
        const isCurrentUser = Boolean(lowerCurrentUser && userName.toLowerCase() === lowerCurrentUser);
        findings.push({
          severity: personalPathSeverity,
          code: 'personal_abs_path',
          file: relFile,
          line: lineNo,
          message: `检测到本机个人绝对路径${isCurrentUser ? '（命中当前用户）' : ''}，请改用相对路径或环境变量/占位符`,
          snippet: makeSnippet(fullMatch)
        });
      };

      WIN_USER_PATH_RE.lastIndex = 0;
      let wm;
      while ((wm = WIN_USER_PATH_RE.exec(line)) !== null) {
        pushPersonalPathFinding(wm[1], wm[2]);
      }

      POSIX_USER_PATH_RE.lastIndex = 0;
      let pm;
      while ((pm = POSIX_USER_PATH_RE.exec(line)) !== null) {
        const slashPos = pm.index + pm[1].length;
        const prefixBeforeSlash = line.slice(0, slashPos);
        if (/(?:^|[\s"'`(=,:;\[\]{}<>|]|file:\/\/\/?)[A-Za-z]:$/i.test(prefixBeforeSlash)) {
          continue;
        }
        pushPersonalPathFinding(pm[2], pm[3]);
      }
    }

    // (j) noEmoji
    if (noEmoji && EMOJI_PICTOGRAPHIC_RE.test(line)) {
      findings.push({
        severity: HYGIENE_SEVERITIES.WARN,
        code: 'emoji_disallowed',
        file: relFile,
        line: lineNo,
        message: '项目已启用 noEmoji 规范，检测到 Emoji 图形字符，请替换为纯文本说明',
        snippet: makeSnippet(line)
      });
    }
  }
}

function checkCustomRules({ lines, relFile, customRules, findings }) {
  if (!Array.isArray(customRules) || customRules.length === 0) return;

  for (const rule of customRules) {
    if (Array.isArray(rule.files) && rule.files.length > 0) {
      const matchedFile = rule.files.some((glob) => matchGlob(glob, relFile));
      if (!matchedFile) continue;
    }

    let fileHits = 0;
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx];
      if (!line) continue;
      let hit = false;
      try {
        hit = rule.regex.test(line);
      } catch {
        break;
      }
      if (!hit) continue;
      findings.push({
        severity: rule.severity,
        code: 'custom_rule',
        file: relFile,
        line: idx + 1,
        message: rule.message,
        snippet: makeSnippet(line)
      });
      fileHits += 1;
      if (fileHits >= MAX_CUSTOM_RULE_HITS_PER_FILE) break;
    }
  }
}

function checkSyncTokens({
  syncTokens,
  readCandidate,
  selected,
  isIgnored,
  findings
}) {
  if (!Array.isArray(syncTokens) || syncTokens.length === 0) return;

  for (const group of syncTokens) {
    const groupSeverity = group.severity === HYGIENE_SEVERITIES.BLOCK
      ? HYGIENE_SEVERITIES.BLOCK
      : HYGIENE_SEVERITIES.WARN;
    const seenGroupFiles = new Set();

    for (const rawFile of group.files) {
      if (typeof rawFile !== 'string') continue;
      const relFile = normalizeSlashes(rawFile);
      if (!relFile || seenGroupFiles.has(relFile.toLowerCase())) continue;
      seenGroupFiles.add(relFile.toLowerCase());
      if (isIgnored(relFile)) continue;

      if (selected && !selected.has(relFile)) continue;
      try {
        const buf = readCandidate(relFile);
        if (!buf) continue;
        if (isBinaryBuffer(buf, extname(relFile).toLowerCase())) continue;
        const text = buf.toString('utf8').replace(/^\uFEFF/, '');
        const missingTokens = group.tokens.filter((tok) => !text.includes(tok));
        if (missingTokens.length > 0) {
          findings.push({
            severity: groupSeverity,
            code: 'sync_token_missing',
            file: relFile,
            line: 1,
            message: `syncTokens 组「${group.name}」校验未通过：缺少必需标识 ${missingTokens.join('、')}`,
            snippet: makeSnippet(missingTokens.join(', '))
          });
        }
      } catch {
        // Fail-Open
      }
    }
  }
}

const TEST_CODE_EXTS = new Set(['.cs', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);
const TEST_FIXTURE_PATH_RE = /(?:^|\/)(?:fixtures?|__fixtures__|testdata|samples)\//i;
const TEST_SPECIALTY_PATH_RE = /(?:^|[/._-])(?:benchmark|benchmarks|perf|load|stress|migration|migrations|realstack|slow|e2e)(?:[/._-]|$)|(?:Benchmark|Perf|Load|Stress|Migration|RealStack|Slow|E2E)(?:Tests?|Specs?)\./;
const TEST_SPECIALTY_TAG_RE = /(?:\[\s*Trait\s*\(\s*"Category"\s*,\s*"(?:Benchmark|Slow|LargeData|Perf|Performance|RealStack|Migration|MigrationDrill)"|@(?:benchmark|slow|perf|heavy)\b|\[\s*(?:Category|TestCategory)\s*\(\s*"(?:Benchmark|Slow|LargeData|Perf|RealStack|Migration)")/i;
const CS_GLOBAL_SERIAL_LINE_RE = /^\s*\[\s*assembly:\s*(?:CollectionBehavior\s*\([^)]*DisableTestParallelization\s*=\s*true|DoNotParallelize\b)/i;
const JS_GLOBAL_SERIAL_LINE_RE = /(?:^|[\s{,])fileParallelism\s*:\s*false\b/;
const CS_SKIP_LINE_RE = /^\s*\[\s*(?:Fact|Theory|Test|TestCase|TestMethod)\s*\([^)]*\bSkip\s*=\s*"/i;
const JS_SKIP_LINE_RE = /^\s*(?:(?:test|it|describe)\.skip\s*\(|(?:test|it)\s*\([^,\n]+,\s*\{\s*skip\s*:\s*true\b)/;
const ISOLATED_SCHEMA_CALL_RE = /\bisolatedSchema\s*:\s*true\b|\bCREATE\s+SCHEMA\b/gi;
const BENCHMARK_PROJECT_PATH_RE = /(?:^|\/)[^/]*Benchmark[^/]*\//i;
const TEST_CONFIG_FILE_RE = /(?:^|\/)(?:vitest|jest)\.config\.[cm]?[jt]s$/i;

function isTestCodeCommentLine(trimmed) {
  return trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('#');
}

function isNoiseFixtureOrRegexLine(trimmed) {
  return /\bnew\s+RegExp\b/.test(trimmed) || /^\/.+\/[gimsuy]*[,;]?$/.test(trimmed) || /^['"`].*['"`][,;\]]*$/.test(trimmed);
}

function stripTestCommentsAndFixtureLines(sourceText) {
  return String(sourceText || '')
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed && !isTestCodeCommentLine(trimmed) && !isNoiseFixtureOrRegexLine(trimmed);
    })
    .join('\n');
}

function matchesAnyGlob(relFile, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  return patterns.some((p) => matchGlob(p, relFile));
}

function checkTestConstructionRules({ textNoBom, lines, relFile, ext, testTiersConfig, findings }) {
  if (!TEST_CODE_EXTS.has(ext) || TEST_FIXTURE_PATH_RE.test(relFile)) return;
  const construction = testTiersConfig?.construction || {};
  const harness = testTiersConfig?.harness || {};

  // (1) test_global_serial_lock：扫描所有 .cs 与测试配置文件（含 AssemblyInfo / Orderer 等无 [Fact] 文件）
  const checkGlobalSerial = ext === '.cs' || TEST_CONFIG_FILE_RE.test(relFile);
  if (
    checkGlobalSerial &&
    !BENCHMARK_PROJECT_PATH_RE.test(relFile) &&
    !matchesAnyGlob(relFile, construction.exemptGlobalSerialPaths)
  ) {
    const lineRe = ext === '.cs' ? CS_GLOBAL_SERIAL_LINE_RE : JS_GLOBAL_SERIAL_LINE_RE;
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed || isTestCodeCommentLine(trimmed)) continue;
      if (lineRe.test(lines[i])) {
        findings.push({
          severity: HYGIENE_SEVERITIES.BLOCK,
          code: 'test_global_serial_lock',
          file: relFile,
          line: i + 1,
          message: '禁止在主测试集添加全局禁并行开关（会锁死全量单线程）；请移入独立 Benchmark 工程或仅对单个测试类标记串行集合',
          snippet: makeSnippet(lines[i])
        });
        break;
      }
    }
  }

  // 其余 4 项仅作用于实际测试文件
  if (!isTestFile(relFile, textNoBom)) return;

  const nonCommentText = lines
    .filter((line) => {
      const trimmed = line.trim();
      return trimmed && !isTestCodeCommentLine(trimmed);
    })
    .join('\n');
  const isSpecialtyFile = TEST_SPECIALTY_PATH_RE.test(relFile) || TEST_SPECIALTY_TAG_RE.test(nonCommentText);

  // (2) test_heavy_untagged：未标专项标签的常规测试文件混入万级大数据导入或外部 Python/openpyxl 压测
  if (!isSpecialtyFile && !matchesAnyGlob(relFile, construction.exemptLargeDataPaths)) {
    const largeDataRe = TEST_SPECIAL_RULES['large-data'];
    let heavyLine = 0;
    let heavySnippet = '';
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed || isTestCodeCommentLine(trimmed) || isNoiseFixtureOrRegexLine(trimmed)) continue;
      if (largeDataRe.test(lines[i]) || (ext === '.cs' && /\bopenpyxl\b/i.test(lines[i]))) {
        heavyLine = i + 1;
        heavySnippet = lines[i];
        break;
      }
    }
    if (heavyLine > 0) {
      findings.push({
        severity: HYGIENE_SEVERITIES.WARN,
        code: 'test_heavy_untagged',
        file: relFile,
        line: heavyLine,
        message: '常规测试文件疑似混入大批量数据导入或重型压测且未标注专项标签，请打标归入 T2 专项或拆出独立文件',
        snippet: makeSnippet(heavySnippet)
      });
    }
  }

  // (3) test_mixed_fast_slow：同测试文件同时混写纯快例与大数据/压测重例（与 heavy 保持同一去注释/去夹具口径）
  if (!isSpecialtyFile && !matchesAnyGlob(relFile, construction.exemptMixedPaths)) {
    const cleanedForMix = stripTestCommentsAndFixtureLines(textNoBom);
    const parts = cleanedForMix.split(TEST_CASE_SPLIT_RE).slice(1);
    if (parts.length >= 2) {
      let hasHeavy = false;
      let hasLight = false;
      for (const part of parts) {
        if (TEST_SPECIAL_RULES['large-data'].test(part) || (ext === '.cs' && /\bopenpyxl\b/i.test(part))) {
          hasHeavy = true;
        } else if (!Object.values(TEST_CONSTRUCTION_RULES).some((re) => re.test(part))) {
          hasLight = true;
        }
        if (hasHeavy && hasLight) break;
      }
      if (hasHeavy && hasLight) {
        findings.push({
          severity: HYGIENE_SEVERITIES.WARN,
          code: 'test_mixed_fast_slow',
          file: relFile,
          line: 1,
          message: '同一测试文件混写轻快用例与大批量/重型用例，易拖慢日常 T0/T1 回归，建议拆分为独立文件或为重例打专项标签',
          snippet: `${parts.length} cases mixed`
        });
      }
    }
  }

  // (4) test_excessive_isolated_schema：单文件高频绕过复用池暴力建删 Schema
  const exemptIso = matchesAnyGlob(relFile, construction.exemptIsolatedSchemaPaths) ||
    matchesAnyGlob(relFile, harness.isolatedAllowPatterns);
  if (!exemptIso) {
    const maxIso = Number.isSafeInteger(construction.maxIsolatedSchemaPerFile) && construction.maxIsolatedSchemaPerFile > 0
      ? construction.maxIsolatedSchemaPerFile
      : 5;
    let isoCount = 0;
    let firstIsoLine = 0;
    let firstIsoSnippet = '';
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed || isTestCodeCommentLine(trimmed)) continue;
      if (/\bnew\s+RegExp\b/.test(trimmed) || /^['"`].*['"`][,;\]]*$/.test(trimmed)) continue;
      const matches = lines[i].match(ISOLATED_SCHEMA_CALL_RE);
      if (matches && matches.length > 0) {
        isoCount += matches.length;
        if (!firstIsoLine) {
          firstIsoLine = i + 1;
          firstIsoSnippet = lines[i];
        }
      }
    }
    if (isoCount > maxIso) {
      const poolHint = harness.sharedPool ? `请优先复用项目共享底座 ${harness.sharedPool}` : '请优先复用共享隔离底座（如 SlotPool / 零新文件重置）';
      findings.push({
        severity: HYGIENE_SEVERITIES.WARN,
        code: 'test_excessive_isolated_schema',
        file: relFile,
        line: firstIsoLine,
        message: `单测试文件出现 ${isoCount} 处独立建删 Schema（阈值 > ${maxIso}），易触发磁盘与迁移瓶颈；${poolHint}，仅迁移升/降级用例保留独立隔离`,
        snippet: makeSnippet(firstIsoSnippet)
      });
    }
  }

  // (5) test_unconditional_skip：无条件 Skip 会触发验收零跳过红线
  if (!matchesAnyGlob(relFile, construction.exemptSkipPaths)) {
    const skipRe = ext === '.cs' ? CS_SKIP_LINE_RE : JS_SKIP_LINE_RE;
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed || isTestCodeCommentLine(trimmed)) continue;
      if (skipRe.test(lines[i])) {
        findings.push({
          severity: HYGIENE_SEVERITIES.WARN,
          code: 'test_unconditional_skip',
          file: relFile,
          line: i + 1,
          message: '测试包含无条件跳过（Skip），会产生 Skipped > 0 并触发验收零跳过红线；请改用运行器过滤（--filter）或 T2 专项分层隔离',
          snippet: makeSnippet(lines[i])
        });
        break;
      }
    }
  }
}

/**
 * 对指定文件列表执行确定性仓库卫生扫描（全链路 Fail-Open）
 * @param {string[]} files
 * @param {{
 *   workspaceRoot?: string,
 *   settings?: object,
 *   stagedBlobs?: Map<string,string>,
 *   projectConfig?: object | null,
 *   hasRemote?: boolean,
 *   currentUserName?: string
 * }} [opts]
 */
export function auditWorkspaceHygiene(files, opts = {}) {
  const workspaceRoot = typeof opts?.workspaceRoot === 'string' && opts.workspaceRoot.trim()
    ? resolve(opts.workspaceRoot.trim())
    : '';
  const hasRemote = typeof opts?.hasRemote === 'boolean'
    ? opts.hasRemote
    : (workspaceRoot ? hasGitRemote(workspaceRoot) : false);

  const projectConfig = opts?.projectConfig !== undefined
    ? (isPlainObject(opts.projectConfig) ? opts.projectConfig : null)
    : (workspaceRoot ? loadProjectHygieneConfig(workspaceRoot) : null);

  const projectConfigLoaded = Boolean(projectConfig);
  const rhSettings = isPlainObject(opts?.settings?.modules?.quotaGuard?.repoHygiene)
    ? opts.settings.modules.quotaGuard.repoHygiene
    : (isPlainObject(opts?.settings?.repoHygiene)
        ? opts.settings.repoHygiene
        : (isPlainObject(opts?.settings) ? opts.settings : {}));

  const policyCandidate = String(
    projectConfig?.blockPersonalPaths || rhSettings?.blockPersonalPaths || 'remote_only'
  ).trim();
  const blockPolicy = VALID_PERSONAL_PATH_POLICIES.has(policyCandidate) ? policyCandidate : 'remote_only';
  const personalPathSeverity = blockPolicy === 'always'
    ? HYGIENE_SEVERITIES.BLOCK
    : (blockPolicy === 'warn_only'
        ? HYGIENE_SEVERITIES.WARN
        : (hasRemote ? HYGIENE_SEVERITIES.BLOCK : HYGIENE_SEVERITIES.WARN));

  const maxRuleWarnBytes = normalizePositiveInt(
    projectConfig?.maxRuleWarnBytes ?? rhSettings?.maxRuleWarnBytes,
    DEFAULT_MAX_RULE_WARN_BYTES
  );
  const maxRuleBlockBytes = Math.max(
    maxRuleWarnBytes,
    normalizePositiveInt(
      projectConfig?.maxRuleBlockBytes ?? rhSettings?.maxRuleBlockBytes,
      DEFAULT_MAX_RULE_BLOCK_BYTES
    )
  );
  const hardBlockRuleSize = projectConfig?.hardBlockRuleSize === true;
  const noEmoji = projectConfig?.noEmoji === true;
  const currentUserName = typeof opts?.currentUserName === 'string'
    ? opts.currentUserName
    : (process.env.USERNAME || process.env.USER || '');

  const isIgnored = compileIgnoreMatcher(projectConfig?.ignorePaths);
  const compiledCustomRules = normalizeCustomRules(projectConfig?.customRules, { compileRegex: true });
  const wsInPersonalConfigDir = isWorkspaceInsidePersonalConfigDir(workspaceRoot);
  const testTiersLoaded = workspaceRoot ? loadTestTiers(workspaceRoot) : { valid: false, config: null };
  const testTiersConfig = testTiersLoaded.valid ? testTiersLoaded.config : null;

  const scannedFiles = [];
  const findings = [];
  const seenAbs = new Set();

  if (!Array.isArray(files) || files.length === 0) {
    return {
      scannedFiles,
      findings,
      blockCount: 0,
      warnCount: 0,
      hasRemote,
      projectConfigLoaded
    };
  }

  const baseRoot = workspaceRoot || process.cwd();
  const staged = opts.stagedBlobs;
  let readBlob;
  const readCandidate = (relFile, explicitPath) => {
    const abs = explicitPath || resolve(baseRoot, relFile);
    // 暂存对象与工作区文件可能内容不同，甚至已从磁盘删除。读不到对象时禁止换版本。
    if (staged?.has(relFile)) {
      readBlob ??= stagedReader(baseRoot, staged);
      return readBlob(staged.get(relFile));
    }
    if ((workspaceRoot || !explicitPath) && !isPathInsideWorkspace(baseRoot, abs)) return null;
    const st = staged ? lstatSync(abs) : statSync(abs);
    if (!st.isFile() || st.size > MAX_SCAN_FILE_BYTES) return null;
    return readFileSync(abs);
  };

  for (const rawFile of files) {
    const cleanInput = staged ? String(rawFile || '') : String(rawFile || '').trim();
    if (!cleanInput) continue;

    let absPath;
    try {
      absPath = resolve(baseRoot, cleanInput);
    } catch {
      continue;
    }

    const dedupKey = process.platform === 'win32' ? absPath.toLowerCase() : absPath;
    if (seenAbs.has(dedupKey)) continue;
    seenAbs.add(dedupKey);

    if (workspaceRoot && !isInsideDir(baseRoot, absPath)) continue;
    const relFile = workspaceRoot ? relative(baseRoot, absPath).split(sep).join('/') : normalizeSlashes(cleanInput);
    if (isIgnored(relFile)) continue;

    try {
      const ext = extname(relFile).toLowerCase();
      const buf = readCandidate(relFile, absPath);
      if (!buf) continue;
      if (isBinaryBuffer(buf, ext)) continue;

      scannedFiles.push(relFile);

      const bomPresent = hasUtf8Bom(buf);
      const rawText = buf.toString('utf8');
      const textNoBom = bomPresent ? rawText.slice(1) : rawText;
      const lines = textNoBom.split(/\r?\n/);

      // testOnly 模式（如 --all-tests 存量测试体检）：仅运行测试构造反模式 5 项体检，不混入非测试规范告警
      if (opts?.testOnly === true) {
        checkTestConstructionRules({
          textNoBom,
          lines,
          relFile,
          ext,
          testTiersConfig,
          findings
        });
        continue;
      }

      // (d) json_utf8_bom
      if (ext === '.json' && bomPresent) {
        findings.push({
          severity: HYGIENE_SEVERITIES.BLOCK,
          code: 'json_utf8_bom',
          file: relFile,
          line: 1,
          message: '.json 文件包含 UTF-8 BOM 头（EF BB BF），易导致配置解析失败，请改为 UTF-8 无 BOM',
          snippet: 'EF BB BF'
        });
      }

      // (g) ps1_missing_bom
      if (ext === '.ps1' && !bomPresent && NON_ASCII_RE.test(textNoBom)) {
        findings.push({
          severity: HYGIENE_SEVERITIES.WARN,
          code: 'ps1_missing_bom',
          file: relFile,
          line: 1,
          message: '含非 ASCII 字符的 .ps1 脚本缺少 UTF-8 BOM（EF BB BF），PowerShell 5.1 下易发生中文乱码或语法错乱',
          snippet: 'missing EF BB BF'
        });
      }

      // (e) skill_frontmatter_invalid
      if (basename(relFile).toUpperCase() === 'SKILL.MD') {
        checkSkillFrontmatter(textNoBom, relFile, findings);
      }

      // (h) rule_size_exceeded
      const isRuleFile = isRuleFilePath(relFile);
      if (isRuleFile) {
        const byteCount = buf.length;
        if (byteCount > maxRuleBlockBytes) {
          findings.push({
            severity: hardBlockRuleSize ? HYGIENE_SEVERITIES.BLOCK : HYGIENE_SEVERITIES.WARN,
            code: 'rule_size_exceeded',
            file: relFile,
            line: 1,
            message: `规则文件体积达 ${byteCount} 字节，超出上限阈值 ${maxRuleBlockBytes} 字节，请精简拆出按需文档`,
            snippet: `${byteCount} bytes (> ${maxRuleBlockBytes})`
          });
        } else if (byteCount > maxRuleWarnBytes) {
          findings.push({
            severity: HYGIENE_SEVERITIES.WARN,
            code: 'rule_size_exceeded',
            file: relFile,
            line: 1,
            message: `规则文件体积达 ${byteCount} 字节，已超过预警阈值 ${maxRuleWarnBytes} 字节（上限 ${maxRuleBlockBytes} 字节）`,
            snippet: `${byteCount} bytes (> ${maxRuleWarnBytes})`
          });
        }
      }

      // (i) broken_markdown_link & (k) stale_model_id（规则/技能配置腐化确定性线索）
      const isSkillFile = isSkillFilePath(relFile);
      const isDocsMd = isDocsMdFilePath(relFile);
      const isRuleOrSkill = isRuleFile || isSkillFile;
      if (ext === '.md' && (isRuleOrSkill || isDocsMd)) {
        checkMarkdownLinksAndRefs(lines, relFile, absPath, baseRoot, { isRuleOrSkill, isDocsMd }, findings);
      }
      if (ext === '.md' && isRuleOrSkill) {
        checkRuleOrSkillStaleModels(lines, relFile, findings);
      }

      // (a)(b)(c)(f)(j-noEmoji) 逐行扫描
      const exemptPersonalPath = wsInPersonalConfigDir || isTestOrFixtureFile(relFile);
      checkLineRules({
        lines,
        relFile,
        personalPathSeverity,
        exemptPersonalPath,
        currentUserName,
        noEmoji,
        findings
      });

      // (l) .tiangong/hygiene.json customRules 自定义规则扫描
      if (compiledCustomRules.length > 0) {
        checkCustomRules({
          lines,
          relFile,
          customRules: compiledCustomRules,
          findings
        });
      }

      // (m) 增量测试构造反模式静态体检（复用 verification-plan 单源判定与项目 test-tiers.json 豁免）
      checkTestConstructionRules({
        textNoBom,
        lines,
        relFile,
        ext,
        testTiersConfig,
        findings
      });
    } catch {
      // Fail-Open：单文件读取异常跳过
    }
  }

  // (j) syncTokens（仅在存在有效被检文件且非 testOnly 模式时执行分组同步校验）
  if (opts?.testOnly !== true && scannedFiles.length > 0 && Array.isArray(projectConfig?.syncTokens) && projectConfig.syncTokens.length > 0) {
    checkSyncTokens({
      syncTokens: projectConfig.syncTokens,
      readCandidate,
      selected: staged ? new Set(scannedFiles) : null,
      isIgnored,
      findings
    });
  }

  findings.sort((a, b) => {
    const rankA = a.severity === HYGIENE_SEVERITIES.BLOCK ? 0 : 1;
    const rankB = b.severity === HYGIENE_SEVERITIES.BLOCK ? 0 : 1;
    if (rankA !== rankB) return rankA - rankB;
    const fileCmp = String(a.file || '').localeCompare(String(b.file || ''));
    if (fileCmp !== 0) return fileCmp;
    if (a.line !== b.line) return a.line - b.line;
    return String(a.code || '').localeCompare(String(b.code || ''));
  });

  let blockCount = 0;
  let warnCount = 0;
  for (const item of findings) {
    if (item.severity === HYGIENE_SEVERITIES.BLOCK) blockCount += 1;
    else warnCount += 1;
  }

  return {
    scannedFiles: scannedFiles.map((file) => auditDisplayText(file)),
    findings: findings.map(displayFinding),
    blockCount,
    warnCount,
    hasRemote,
    projectConfigLoaded
  };
}

/**
 * 格式化仓库卫生扫描清单（block 置顶免截断，warn 随预算跟后）
 * @param {{ findings?: Array<object> }} report
 * @param {{ maxItems?: number, includeWarnings?: boolean }} [opts]
 * @returns {string}
 */
export function formatHygieneFindings(report, { maxItems = DEFAULT_MAX_FORMAT_ITEMS, includeWarnings = true } = {}) {
  const items = Array.isArray(report?.findings) ? report.findings : [];
  if (items.length === 0) return '';

  const blockItems = [];
  const warnItems = [];
  for (const item of items) {
    if (item?.severity === HYGIENE_SEVERITIES.BLOCK) blockItems.push(item);
    else if (includeWarnings) warnItems.push(item);
  }

  const considered = includeWarnings ? [...blockItems, ...warnItems] : blockItems;
  if (considered.length === 0) return '';

  const budget = normalizePositiveInt(maxItems, DEFAULT_MAX_FORMAT_ITEMS);
  let shown;
  let blockOverflow = false;
  if (blockItems.length > budget) {
    shown = blockItems;
    blockOverflow = true;
  } else {
    const remain = budget - blockItems.length;
    shown = [...blockItems, ...warnItems.slice(0, remain)];
  }

  const lines = shown.map((f) => {
    const sev = auditDisplayText(f?.severity || 'warn', { singleLine: true });
    const file = auditDisplayText(f?.file || '', { singleLine: true });
    const lineNo = Number.isFinite(f?.line) && f.line > 0 ? f.line : 1;
    const code = auditDisplayText(f?.code || '', { singleLine: true });
    const msg = auditDisplayText(f?.message || '', { singleLine: true });
    const snippet = auditDisplayText(f?.snippet || '', { singleLine: true, maxChars: 60 });
    return `- [${sev}] ${file}:${lineNo} (${code}) ${msg}${snippet ? ` [${snippet}]` : ''}`;
  });

  const omitted = considered.length - shown.length;
  if (omitted > 0) {
    lines.push(
      blockOverflow
        ? `... 其余 ${omitted} 条仓库卫生线索已省略（已免截断保底全部 ${blockItems.length} 条阻塞项）`
        : `... 其余 ${omitted} 条仓库卫生线索已省略（共 ${considered.length} 条）`
    );
  }

  return lines.join('\n');
}

const ALL_TESTS_SKIP_DIR_RE = /^(?:node_modules|bin|obj|dist|out|coverage|vendor|TestResults|artifacts|release|references|target|__pycache__|secrets?|credentials?|keys?|certificates?)$/i;
const ALL_TESTS_FILE_CANDIDATE_RE = /(?:[._-](?:test|spec|bench|e2e)|^(?:test|spec))\.[cm]?[jt]sx?$|Tests?\.cs$|Specs?\.cs$|Benchmarks?\.cs$|Orderer\.cs$|AssemblyInfo\.cs$|Collection[^/]*\.cs$|^(?:vitest|jest)\.config\.[cm]?[jt]s$/i;
const CS_TEST_DIR_RE = /(?:^|\/)(?:tests?|__tests__|specs?|benchmarks?|[^/]+\.(?:tests?|specs?|benchmarks?))\//i;

/**
 * 枚举工作区内全部测试文件与测试配置（供 --all-tests 在干净工作区做存量测试构造体检）。
 * 全链路 Fail-Open、经 realpathSync 校验工作区包含性、跳过符号链接与产物/敏感目录，返回 { files, truncated }。
 */
export function collectWorkspaceTestFiles(workspaceRoot, { maxFiles = 5000 } = {}) {
  const root = typeof workspaceRoot === 'string' && workspaceRoot.trim() ? resolve(workspaceRoot.trim()) : '';
  if (!root || !existsSync(root)) return { files: [], truncated: false };
  let rootReal;
  try {
    rootReal = realpathSync(root);
  } catch {
    return { files: [], truncated: false };
  }
  const projectConfig = loadProjectHygieneConfig(root);
  const isIgnored = compileIgnoreMatcher(projectConfig?.ignorePaths);
  const results = [];
  let visitedEntries = 0;
  let truncated = false;
  const maxEntries = 50000;

  function walk(relDir, depth) {
    if (depth > 20 || results.length >= maxFiles || visitedEntries >= maxEntries) {
      truncated = true;
      return;
    }
    const absDir = relDir ? join(root, relDir) : root;
    try {
      const realDir = realpathSync(absDir);
      if (realDir !== rootReal && !isInsideDir(rootReal, realDir)) return;
    } catch {
      return;
    }
    let dir;
    try {
      dir = opendirSync(absDir);
    } catch {
      return;
    }
    try {
      for (let entry; (entry = dir.readSync());) {
        visitedEntries += 1;
        if (visitedEntries > maxEntries || results.length >= maxFiles) {
          truncated = true;
          break;
        }
        const name = entry.name;
        if (!name || entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (name.startsWith('.') || ALL_TESTS_SKIP_DIR_RE.test(name)) continue;
          const nextRel = relDir ? `${relDir}/${name}` : name;
          if (isIgnored(nextRel)) continue;
          walk(nextRel, depth + 1);
          continue;
        }
        if (!entry.isFile()) continue;
        const relFile = relDir ? `${relDir}/${name}` : name;
        if (isIgnored(relFile)) continue;
        const ext = extname(name).toLowerCase();
        if (!TEST_CODE_EXTS.has(ext)) continue;
        const isCandidate =
          ALL_TESTS_FILE_CANDIDATE_RE.test(name) ||
          (ext === '.cs' && CS_TEST_DIR_RE.test(relFile)) ||
          (ext !== '.cs' && /(?:^|\/)(?:tests?|__tests__|specs?|benchmarks?)\//i.test(relFile));
        if (isCandidate) results.push(relFile);
      }
    } finally {
      try { dir.closeSync(); } catch { /* noop */ }
    }
  }

  walk('', 0);
  results.sort();
  return { files: results, truncated };
}
