/**
 * 天工（TianGong）参考对标仓库追踪存储与隐私安全防线
 * - 零第三方运行时依赖，宿主中立
 * - 项目级默认随项目走：<workspaceRoot>/.tiangong/repo-watch.json（克隆即用）
 * - 全局级落在天工目录：~/.tiangong/repo-watch.json（尊重 TIANGONG_HOME）
 * - 写盘前强制校验：严禁明文凭据、个人绝对路径、私密内网 IP、真实会话 URI 与 Bidi 控制字符
 * - 可选 --local：仅追加 .tiangong/repo-watch.json 至 <项目>/.git/info/exclude，不污染 .gitignore
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry } from '../../core/atomic-fs.mjs';
import { parseCheckedJson, requireCredentialFree } from '../../core/checked-json.mjs';
import {
  BIDI_CONTROL_RE,
  CONVERSATION_URI_RE,
  POSIX_USER_PATH_RE,
  WIN_USER_PATH_RE,
  isPlaceholderUsername
} from '../../core/privacy-redact.mjs';

export const REPO_WATCH_SCHEMA_VERSION = 1;
export const PROJECT_REPO_WATCH_REL = '.tiangong/repo-watch.json';
export const VALID_REPO_KINDS = Object.freeze(['project', 'plugin', 'skill', 'framework', 'tool']);

const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ID_RE = /^[a-z0-9][a-z0-9_.-]{0,63}$/i;
const SHA40_RE = /^[0-9a-f]{40}$/i;
const UNICODE_HIDDEN_RE = /[\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]|\uDB40[\uDC00-\uDC7F]/g;
const PRIVATE_NET_URL_RE = /https?:\/\/(?:localhost|0\.0\.0\.0|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|\[(?:::1|fe[89ab][0-9a-f]:[^\]]+|f[cd][0-9a-f]{2}:[^\]]+)\]|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:local|internal))(?::\d+)?(?:[/?#\s)\]}>'"`,;，。！？、]|$)/i;

export function resolveTiangongHomeDir(opts = {}) {
  if (opts.tiangongHome && String(opts.tiangongHome).trim()) {
    return resolve(String(opts.tiangongHome).trim());
  }
  const envHome = String(process.env.TIANGONG_HOME || '').trim();
  if (envHome) return resolve(envHome);
  return join(homedir(), '.tiangong');
}

export function getProjectWatchPath(workspaceRoot) {
  return join(resolve(workspaceRoot || process.cwd()), '.tiangong', 'repo-watch.json');
}

export function getGlobalWatchPath(opts = {}) {
  return join(resolveTiangongHomeDir(opts), 'repo-watch.json');
}

export function normalizeRepoSlug(raw) {
  let s = String(raw || '').trim();
  s = s.replace(/^https?:\/\/(?:www\.)?github\.com\//i, '');
  s = s.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  const parts = s.split('/').filter(Boolean);
  if (parts.length >= 2) {
    s = `${parts[0]}/${parts[1]}`;
  }
  return s;
}

export function defaultIdForRepo(repoSlug) {
  const parts = String(repoSlug || '').split('/');
  const tail = (parts[1] || parts[0] || 'repo').toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '');
  return tail || 'repo';
}

function assertStringPrivacySafe(value, fieldLabel) {
  const s = String(value ?? '');
  if (!s) return;

  BIDI_CONTROL_RE.lastIndex = 0;
  UNICODE_HIDDEN_RE.lastIndex = 0;
  if (BIDI_CONTROL_RE.test(s) || UNICODE_HIDDEN_RE.test(s)) {
    throw new Error(`字段 ${fieldLabel} 包含隐藏 Bidi 或零宽格式控制字符，已拒绝写入`);
  }

  CONVERSATION_URI_RE.lastIndex = 0;
  if (CONVERSATION_URI_RE.test(s)) {
    throw new Error(`字段 ${fieldLabel} 包含私有 conversation:// 会话链接，已拒绝写入`);
  }

  if (PRIVATE_NET_URL_RE.test(s)) {
    throw new Error(`字段 ${fieldLabel} 包含私密内网或本机服务 URL，已拒绝写入共享清单`);
  }

  WIN_USER_PATH_RE.lastIndex = 0;
  let m;
  while ((m = WIN_USER_PATH_RE.exec(s)) !== null) {
    if (!isPlaceholderUsername(m[2])) {
      throw new Error(`字段 ${fieldLabel} 包含本机 Windows 个人绝对路径，已拒绝写入`);
    }
  }

  POSIX_USER_PATH_RE.lastIndex = 0;
  while ((m = POSIX_USER_PATH_RE.exec(s)) !== null) {
    if (!isPlaceholderUsername(m[3])) {
      throw new Error(`字段 ${fieldLabel} 包含本机 POSIX 个人绝对路径，已拒绝写入`);
    }
  }
}

function normalizePathList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const clean = String(item || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!clean || seen.has(clean)) continue;
    if (clean.includes('..') || /^[A-Za-z]:/.test(clean)) {
      throw new Error(`追踪/排除路径不合法（须为仓库内相对路径）：${clean}`);
    }
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function normalizeTextList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const clean = String(item || '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * 校验并规范化单条对标仓库记录（含严格隐私与安全门禁）
 */
export function validateAndNormalizeRepoEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('参考仓库条目必须是对象');
  }
  requireCredentialFree(raw);

  const repo = normalizeRepoSlug(raw.repo);
  const repoParts = repo.split('/');
  if (
    !REPO_SLUG_RE.test(repo) ||
    repoParts.length !== 2 ||
    repoParts.some((seg) => seg === '.' || seg === '..' || seg.includes('..'))
  ) {
    throw new Error(`仓库标识无效（期望 owner/repo 格式且禁路径穿越）：${String(raw.repo || '')}`);
  }

  const id = String(raw.id || defaultIdForRepo(repo)).trim();
  if (!ID_RE.test(id)) {
    throw new Error(`对标条目 id 无效（仅允许字母/数字/._-，1-64 字符）：${id}`);
  }

  const branch = String(raw.branch || 'main').trim();
  if (!branch || /\s/.test(branch)) {
    throw new Error(`分支名无效：${branch}`);
  }

  const kind = String(raw.kind || 'project').trim().toLowerCase();
  if (!VALID_REPO_KINDS.includes(kind)) {
    throw new Error(`kind 无效（可选 ${VALID_REPO_KINDS.join(' / ')}）：${kind}`);
  }

  const baseSha = String(raw.base_sha || '').trim().toLowerCase();
  if (baseSha && !SHA40_RE.test(baseSha)) {
    throw new Error(`base_sha 须为 40 位十六进制 SHA：${baseSha}`);
  }

  const entry = {
    id,
    repo,
    branch,
    kind,
    base_sha: baseSha,
    base_date: String(raw.base_date || '').trim(),
    last_checked_at: String(raw.last_checked_at || '').trim(),
    tracked_paths: normalizePathList(raw.tracked_paths),
    exclude_paths: normalizePathList(raw.exclude_paths),
    watch_focus: String(raw.watch_focus || '').trim(),
    adopted: normalizeTextList(raw.adopted),
    origin_note: String(raw.origin_note || '').trim()
  };

  assertStringPrivacySafe(entry.branch, `${id}.branch`);
  assertStringPrivacySafe(entry.base_date, `${id}.base_date`);
  assertStringPrivacySafe(entry.last_checked_at, `${id}.last_checked_at`);
  assertStringPrivacySafe(entry.watch_focus, `${id}.watch_focus`);
  assertStringPrivacySafe(entry.origin_note, `${id}.origin_note`);
  for (const a of entry.adopted) assertStringPrivacySafe(a, `${id}.adopted`);
  for (const p of entry.tracked_paths) assertStringPrivacySafe(p, `${id}.tracked_paths`);
  for (const p of entry.exclude_paths) assertStringPrivacySafe(p, `${id}.exclude_paths`);

  return entry;
}

export function readWatchManifestFile(filePath, { scope = 'project' } = {}) {
  const raw = readFileSyncWithRetry(filePath, { encoding: 'utf8' });
  if (raw === null) {
    return { exists: false, filePath, scope, schemaVersion: REPO_WATCH_SCHEMA_VERSION, repos: [] };
  }
  const clean = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw;
  const parsed = parseCheckedJson(clean);
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.repos)) {
    throw new Error(`清单格式无效（缺少 repos 数组）：${filePath}`);
  }
  const repos = parsed.repos.map((item) => ({
    ...validateAndNormalizeRepoEntry(item),
    scope,
    sourceManifest: filePath,
    readOnly: false
  }));
  return {
    exists: true,
    filePath,
    scope,
    schemaVersion: Number(parsed.schemaVersion) || REPO_WATCH_SCHEMA_VERSION,
    repos
  };
}

export function writeWatchManifestFile(filePath, repos) {
  const normalized = repos.map((item) => validateAndNormalizeRepoEntry(item));
  const payload = {
    schemaVersion: REPO_WATCH_SCHEMA_VERSION,
    repos: normalized
  };
  requireCredentialFree(payload);
  const jsonText = JSON.stringify(payload, null, 2) + '\n';
  mkdirSync(dirname(filePath), { recursive: true });
  atomicWriteFileSync(filePath, jsonText);
  return { filePath, count: normalized.length };
}

/**
 * 兼容只读读取市场仓 scripts/upstream-sources.json 或外部 repo-watch.json
 */
export function loadExternalManifestReadOnly(manifestPath) {
  const abs = resolve(manifestPath);
  const raw = readFileSyncWithRetry(abs, { encoding: 'utf8' });
  if (raw === null) {
    throw new Error(`清单文件不存在：${abs}`);
  }
  const clean = raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw;
  const parsed = parseCheckedJson(clean);

  // 格式 1：原生 repo-watch.json
  if (Array.isArray(parsed?.repos)) {
    return parsed.repos.map((item) => ({
      ...validateAndNormalizeRepoEntry(item),
      scope: 'external',
      sourceManifest: abs,
      readOnly: true
    }));
  }

  // 格式 2：市场仓 upstream-sources.json（plugins.<plugin>.skills.<skill>.sources[]）
  if (parsed?.plugins && typeof parsed.plugins === 'object') {
    const items = [];
    const manifestLabel = basename(dirname(dirname(abs))) || 'market';
    for (const [pluginName, pCfg] of Object.entries(parsed.plugins)) {
      const skills = pCfg?.skills;
      if (!skills || typeof skills !== 'object') continue;
      for (const [skillName, sCfg] of Object.entries(skills)) {
        const sources = Array.isArray(sCfg?.sources) ? sCfg.sources : [];
        sources.forEach((src, idx) => {
          const suffix = sources.length > 1 ? `-${idx + 1}` : '';
          const id = `${pluginName}.${skillName}${suffix}`.replace(/[^a-z0-9_.-]+/gi, '-');
          items.push({
            ...validateAndNormalizeRepoEntry({
              id,
              repo: src.repo,
              branch: src.branch || 'main',
              kind: 'skill',
              base_sha: src.base_sha || '',
              base_date: src.base_date || '',
              tracked_paths: Array.isArray(src.tracked_paths) ? src.tracked_paths : [],
              exclude_paths: Array.isArray(src.exclude_paths) ? src.exclude_paths : [],
              watch_focus: String(src.notes || `${manifestLabel}/${pluginName}/${skillName}`),
              origin_note: `只读挂接自 upstream-sources.json (${pluginName}/${skillName})`
            }),
            scope: 'external-upstream',
            sourceManifest: abs,
            readOnly: true
          });
        });
      }
    }
    return items;
  }

  throw new Error(`无法识别的外部清单格式（期望 repos 数组或 plugins 对象）：${abs}`);
}

/**
 * 按作用域加载待检查条目（project / global / all + 可选外部 --manifest）
 */
export function loadWatchEntries({
  scope = 'all',
  workspaceRoot = process.cwd(),
  tiangongHome,
  extraManifests = []
} = {}) {
  const entries = [];
  const normScope = String(scope || 'all').toLowerCase();

  if (normScope === 'project' || normScope === 'all') {
    const pPath = getProjectWatchPath(workspaceRoot);
    const loaded = readWatchManifestFile(pPath, { scope: 'project' });
    entries.push(...loaded.repos);
  }

  if (normScope === 'global' || normScope === 'all') {
    const gPath = getGlobalWatchPath({ tiangongHome });
    const loaded = readWatchManifestFile(gPath, { scope: 'global' });
    entries.push(...loaded.repos);
  }

  for (const mPath of extraManifests) {
    if (!mPath || !String(mPath).trim()) continue;
    entries.push(...loadExternalManifestReadOnly(String(mPath).trim()));
  }

  return entries;
}

function isPlausibleGitDir(dirPath) {
  try {
    const st = lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    return existsSync(join(dirPath, 'HEAD')) || existsSync(join(dirPath, 'info')) || existsSync(join(dirPath, 'objects'));
  } catch {
    return false;
  }
}

/**
 * 向上查找 Git 真实 common gitdir（兼容普通仓库与 worktree 的 .git 文件 + commondir），
 * 仅对校验合法的非符号链接 Git 目录写入 info/exclude
 */
export function ensureGitLocalExclude(workspaceRoot, relEntry = PROJECT_REPO_WATCH_REL) {
  let cur = resolve(workspaceRoot || process.cwd());
  let gitDir = '';
  for (let depth = 0; depth < 12; depth += 1) {
    const dotGit = join(cur, '.git');
    if (existsSync(dotGit)) {
      const st = lstatSync(dotGit);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        gitDir = dotGit;
      } else if (st.isFile() && !st.isSymbolicLink()) {
        const line = readFileSync(dotGit, 'utf8').trim();
        const m = line.match(/^gitdir:\s*(.+)$/i);
        if (m) {
          const candidate = resolve(cur, m[1].trim());
          if (!isPlausibleGitDir(candidate)) {
            return { applied: false, reason: 'invalid_gitdir', excludePath: '' };
          }
          // worktree 下 Git 实际读取 <commondir>/info/exclude
          const commonDirFile = join(candidate, 'commondir');
          if (existsSync(commonDirFile)) {
            const commonRel = readFileSync(commonDirFile, 'utf8').trim();
            const commonAbs = resolve(candidate, commonRel);
            if (!isPlausibleGitDir(commonAbs)) {
              return { applied: false, reason: 'invalid_commondir', excludePath: '' };
            }
            gitDir = commonAbs;
          } else {
            gitDir = candidate;
          }
        }
      }
      break;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  if (!gitDir || !isPlausibleGitDir(gitDir)) {
    return { applied: false, reason: 'not_git_repo', excludePath: '' };
  }

  const infoDir = join(gitDir, 'info');
  if (existsSync(infoDir) && lstatSync(infoDir).isSymbolicLink()) {
    return { applied: false, reason: 'unsafe_info_dir', excludePath: '' };
  }
  const excludePath = join(infoDir, 'exclude');
  if (existsSync(excludePath) && lstatSync(excludePath).isSymbolicLink()) {
    return { applied: false, reason: 'unsafe_exclude_file', excludePath: '' };
  }

  mkdirSync(infoDir, { recursive: true });
  const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
  const cleanRel = relEntry.replace(/\\/g, '/').replace(/^\/+/, '');
  const lines = existing.split(/\r?\n/).map((l) => l.trim());
  if (lines.includes(cleanRel)) {
    return { applied: true, alreadyPresent: true, excludePath };
  }

  const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
  atomicWriteFileSync(excludePath, `${existing}${prefix}${cleanRel}\n`);
  return { applied: true, alreadyPresent: false, excludePath };
}
