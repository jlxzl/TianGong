/**
 * 天工（TianGong）项目上下文建档（init）与基于私有 Git 水位线的手动增量同步引擎（sync）
 * - 零第三方运行时依赖，全链路 Fail-Open
 * - 共享与私有分离：
 *   - 共享层（默认入仓）：.tiangong/project-map.md（自动事实区 + 低漂移语义区）、.tiangong/policy.json（projectDocs.sources）
 *   - 私有层（~/.tiangong/state/projects/<wsHash>/）：project-sync.json（Git 水位线与结构指纹）、project-docs-index.json（L2 缓存）、--local-only 私有地图与文档源
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry } from './atomic-fs.mjs';
import { detectCodegraphWorkspace } from './codegraph-detect.mjs';
import { openEvolutionDb } from './evolution-store.mjs';
import { resolvePluginDataDir } from './friction-log.mjs';
import {
  DEFAULT_PROJECT_DOC_EXCLUDES,
  discoverProjectDocFiles,
  loadProjectDocsIndex,
  readPrivateProjectDocsConfig,
  writePrivateProjectDocsConfig
} from './personal-docs.mjs';
import { matchGlob } from './path-glob.mjs';
import { redactCredentialText } from './privacy-redact.mjs';
import { getRepoTiangongPath, REPO_PROCESS_FILE_REL_PATHS, REPO_REL, resolveRepoPrincipleDocPaths } from './repo-tiangong.mjs';
import { resolveTiangongHomeForData } from './tiangong-home.mjs';
import { normalizeWorkspaceRoot, workspaceHash as computeWorkspaceHash } from './workspace-key.mjs';

export const PROJECT_MAP_AUTO_START = '<!-- tg:auto-start -->';
export const PROJECT_MAP_AUTO_END = '<!-- tg:auto-end -->';
export const PROJECT_MAP_SEMANTIC_START = '<!-- tg:semantic-start -->';
export const PROJECT_MAP_SEMANTIC_END = '<!-- tg:semantic-end -->';
export const PROJECT_SYNC_SCHEMA_VERSION = 1;

const GIT_TIMEOUT_MS = 5000;
const IGNORED_TOP_DIRS = new Set([
  '.git', '.svn', '.hg', '.vs', '.vscode', '.idea', '.codegraph',
  'node_modules', 'dist', 'build', 'bin', 'obj', 'out', 'target',
  'coverage', 'release', 'releases', 'vendor', '__pycache__', '.venv', 'venv',
  '.next', '.nuxt', '.cache', '.turbo', 'tmp', 'temp'
]);
const ARCHIVE_DOC_SEGMENTS = new Set([
  'archive', 'archives', 'archived', 'old', 'legacy', 'deprecated',
  'plans', 'superpowers', 'draft', 'drafts', 'tmp', 'temp', 'scratch', 'history', 'backup', 'backups',
  'release-notes', 'release_notes', 'changelogs'
]);
const CODEGRAPH_FRIENDLY_EXTS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.cs', '.py', '.go', '.rs', '.java', '.kt', '.cpp', '.cc', '.h', '.hpp', '.vue', '.svelte'
]);
const ASSET_EXTS = new Set([
  '.svg', '.png', '.jpg', '.jpeg', '.webp', '.ico'
]);
const SOURCE_EXTS = new Set([
  ...CODEGRAPH_FRIENDLY_EXTS, '.sql', '.ps1', '.sh', '.html', '.css', '.scss', '.gd', '.lua', '.rb', '.php'
]);
export const TEMPLATE_DOC_BASENAMES = Object.freeze(new Set(['_template.md', 'template.md']));
const MANIFEST_FILENAMES = [
  'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'Makefile',
  'docs/test-tiers.json', '.tiangong/test-tiers.json', '.tiangong/policy.json'
];
const MAX_GIT_LISTED_FILES = 40000;
const SUBPROJECT_MANIFEST_CONTAINERS = new Set([
  'src', 'tools', 'libs', 'apps', 'packages', 'services', 'backend', 'frontend', 'server', 'client', 'api', 'src-tauri'
]);
const PLACEHOLDER_PATH_RE = /^(?:path\/to\/|your\/|example\/|foo\/|bar\/|xxx\/|<|\$\{|~\/|https?:)/i;
const REPO_PATH_PREFIX_RE = /^(?:\.tiangong|\.agents|src|lib|app|apps|packages|pkg|cmd|internal|server|client|web|frontend|backend|api|core|modules|services|scripts|docs|doc|test|tests|spec|config|configs|tools|assets|public|wwwroot|rules|skills|sidecars)\//i;

function normalizeSlashes(p) {
  return String(p || '').replace(/\\/g, '/');
}

function sha256Short(text) {
  return createHash('sha256').update(String(text || '')).digest('hex').slice(0, 16);
}

function resolveWorkspaceCtx(workspaceRoot) {
  const raw = String(workspaceRoot || '').trim();
  if (!raw) return null;
  try {
    const normRoot = normalizeWorkspaceRoot(raw, { collapseWorktree: true, requireExists: true });
    if (!normRoot) return null;
    const realRoot = typeof realpathSync.native === 'function' ? realpathSync.native(normRoot) : realpathSync(normRoot);
    return {
      normRoot,
      realRoot,
      wsHash: computeWorkspaceHash(normRoot),
      name: basename(normRoot) || 'project'
    };
  } catch {
    return null;
  }
}

function getProjectPrivateDir(wsHash, opts = {}) {
  const home = resolveTiangongHomeForData({
    dataDir: opts.dataDir,
    tiangongHome: opts.tiangongHome || opts.home,
    homeDir: opts.homeDir
  });
  return join(home, 'state', 'projects', wsHash);
}

export function getProjectSyncWatermarkPath(workspaceRoot, opts = {}) {
  const ctx = resolveWorkspaceCtx(workspaceRoot);
  if (!ctx) return '';
  return join(getProjectPrivateDir(ctx.wsHash, opts), 'project-sync.json');
}

export function getPrivateProjectMapPath(workspaceRoot, opts = {}) {
  const ctx = resolveWorkspaceCtx(workspaceRoot);
  if (!ctx) return '';
  return join(getProjectPrivateDir(ctx.wsHash, opts), 'project-map.md');
}

function runGitSafe(cwd, args, { trim = true } = {}) {
  try {
    const out = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true
    });
    const raw = String(out || '');
    return { ok: true, stdout: trim ? raw.trim() : raw.replace(/(?:\r?\n)+$/, '') };
  } catch {
    return { ok: false, stdout: '' };
  }
}

function unquoteGitPath(raw) {
  const s = String(raw || '').trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\([\\"tnr])/g, (_, ch) => {
      if (ch === 't') return '\t';
      if (ch === 'n') return '\n';
      if (ch === 'r') return '\r';
      return ch;
    });
  }
  return s;
}

function isInsideRoot(rootReal, absPath) {
  const rel = relative(rootReal, absPath);
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

/**
 * 从 Markdown / 记忆文本中提取明确指向仓库相对路径的引用（避开 URL、占位符与通配符）
 * 当 markdownLinksOnly=true 时仅校验显式 Markdown 相对链接 [text](path)，避免把 README 用户示例反引号误报成死链
 */
export function extractRepoReferencedPaths(text, { markdownLinksOnly = false, preserveDirSlash = false } = {}) {
  const src = String(text || '');
  if (!src) return [];
  const found = new Set();
  // 去掉围栏代码块，避免示例命令/代码片段造成死链误报
  const stripped = src.replace(/```[\s\S]*?```/g, ' ');

  const pushCandidate = (raw) => {
    let cleaned = String(raw || '').trim()
      .replace(/^['"`(<[]+|['"`>)\],。；;，:：]+$/g, '')
      .replace(/#L\d+(?:-L?\d+)?$/i, '')
      .replace(/:\d+(?::\d+)?$/, '')
      .replace(/^\.\//, '');
    cleaned = normalizeSlashes(cleaned);
    if (!cleaned || cleaned.length < 4 || cleaned.length > 180) return;
    if (cleaned.includes('*') || cleaned.includes('?') || cleaned.includes('<') || cleaned.includes('>') || cleaned.includes('{') || cleaned.includes('}') || cleaned.includes('${')) return;
    if (cleaned.includes('..') || isAbsolute(cleaned) || PLACEHOLDER_PATH_RE.test(cleaned)) return;
    if (!cleaned.includes('/')) return;
    // 必须具备明确仓库目录前缀且以常见扩展名或目录斜杠结尾
    if (!REPO_PATH_PREFIX_RE.test(cleaned)) return;
    const isExplicitDir = cleaned.endsWith('/');
    const trimmedDir = cleaned.replace(/\/+$/, '');
    if (!trimmedDir) return;
    const base = basename(trimmedDir);
    const hasExt = /\.[a-z0-9]{1,8}$/i.test(base);
    if (!hasExt && !isExplicitDir) return;
    // 单段泛型目录名（如 `config/`、`skills/`）在自然说明中常作概念提及而非根路径，仅保留多级目录或隐藏配置目录
    if (!hasExt && !trimmedDir.includes('/') && !trimmedDir.startsWith('.')) return;
    found.add(preserveDirSlash && isExplicitDir ? `${trimmedDir}/` : trimmedDir);
  };

  if (!markdownLinksOnly) {
    for (const m of stripped.matchAll(/`([^`\r\n]{4,180})`/g)) {
      const inner = m[1].trim();
      if (inner.includes(' ')) continue;
      pushCandidate(inner);
    }
  }
  for (const m of stripped.matchAll(/\[[^\]]{1,80}\]\(([^)\s]{4,180})\)/g)) {
    const link = m[1].trim();
    if (/^(?:https?|mailto|file):/i.test(link) || link.startsWith('#')) continue;
    pushCandidate(link);
  }
  return Array.from(found).sort();
}

const PROCESS_FILE_EXEMPT_SET = new Set(REPO_PROCESS_FILE_REL_PATHS.map((p) => normalizeSlashes(p).toLowerCase()));
const SUBPROJECT_SCAN_CONTAINERS = ['tools', 'packages', 'apps', 'services', 'projects'];
const SUBPROJECT_NESTED_ROOTS = ['src', 'backend', 'frontend', 'server', 'client'];
const MAX_SUBPROJECT_ROOTS = 24;

function discoverSubprojectRoots(normRoot) {
  const roots = [];
  const seen = new Set();
  const pushRoot = (absDir) => {
    if (roots.length >= MAX_SUBPROJECT_ROOTS) return;
    const key = process.platform === 'win32' ? absDir.toLowerCase() : absDir;
    if (seen.has(key)) return;
    try {
      const st = lstatSync(absDir, { throwIfNoEntry: false });
      if (st && st.isDirectory() && !st.isSymbolicLink() && isInsideRoot(normRoot, absDir)) {
        seen.add(key);
        roots.push(absDir);
      }
    } catch { /* ignore */ }
  };

  for (const rel of ['src-tauri/src', 'src-tauri', 'backend', 'frontend']) {
    pushRoot(join(normRoot, rel));
  }
  for (const container of SUBPROJECT_SCAN_CONTAINERS) {
    if (roots.length >= MAX_SUBPROJECT_ROOTS) break;
    const containerAbs = join(normRoot, container);
    if (!existsSync(containerAbs)) continue;
    let ents = [];
    try { ents = readdirSync(containerAbs, { withFileTypes: true }); } catch { continue; }
    for (const ent of ents) {
      if (roots.length >= MAX_SUBPROJECT_ROOTS) break;
      if (!ent.isDirectory() || ent.isSymbolicLink() || ent.name.startsWith('.')) continue;
      if (IGNORED_TOP_DIRS.has(ent.name.toLowerCase())) continue;
      const subAbs = join(containerAbs, ent.name);
      pushRoot(subAbs);
      for (const nested of SUBPROJECT_NESTED_ROOTS) {
        pushRoot(join(subAbs, nested));
      }
    }
  }
  return roots;
}

export function readPolicyDeadLinkIgnore(normRoot) {
  try {
    const policyPath = getRepoTiangongPath(normRoot, 'policy');
    if (!policyPath || !existsSync(policyPath)) return [];
    const raw = readFileSync(policyPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.deadLinkIgnore)) return [];
    return parsed.deadLinkIgnore
      .map((item) => normalizeSlashes(String(item || '').trim()))
      .filter((item) => item && item.length <= 180)
      .slice(0, 64);
  } catch {
    return [];
  }
}

function isIgnoredDeadLinkPath(rel, ignorePatterns) {
  if (!Array.isArray(ignorePatterns) || ignorePatterns.length === 0) return false;
  const low = normalizeSlashes(rel).toLowerCase();
  for (const pat of ignorePatterns) {
    const normPat = normalizeSlashes(pat);
    if (!normPat) continue;
    const lowPat = normPat.toLowerCase().replace(/\/+$/, '');
    if (low === lowPat || low.startsWith(`${lowPat}/`)) return true;
    if (matchGlob(normPat, rel)) return true;
  }
  return false;
}

/**
 * 检查文本里引用的仓库路径中哪些在硬盘上已不存在（自动豁免运行态过程文件与 policy.deadLinkIgnore，兼容 Monorepo/子工程相对路径）
 */
export function findBrokenRepoPaths(workspaceRoot, text, opts = {}) {
  const ctx = resolveWorkspaceCtx(workspaceRoot);
  if (!ctx) return [];
  const refs = extractRepoReferencedPaths(text, {
    markdownLinksOnly: Boolean(opts.markdownLinksOnly)
  });
  const ignorePatterns = Array.isArray(opts.ignorePatterns)
    ? opts.ignorePatterns
    : readPolicyDeadLinkIgnore(ctx.normRoot);
  const broken = [];
  let subRoots = null;
  for (const rel of refs) {
    if (PROCESS_FILE_EXEMPT_SET.has(rel.toLowerCase())) continue;
    if (isIgnoredDeadLinkPath(rel, ignorePatterns)) continue;
    const abs = resolve(ctx.normRoot, rel);
    if (!isInsideRoot(ctx.normRoot, abs)) continue;
    if (existsSync(abs)) continue;
    if (subRoots === null) subRoots = discoverSubprojectRoots(ctx.normRoot);
    let foundInSub = false;
    for (const subRoot of subRoots) {
      const subAbs = resolve(subRoot, rel);
      if (isInsideRoot(ctx.normRoot, subAbs) && existsSync(subAbs)) {
        foundInSub = true;
        break;
      }
    }
    if (!foundInSub) broken.push(rel);
  }
  return broken;
}

function isCountableProjectExt(ext) {
  return SOURCE_EXTS.has(ext) || ASSET_EXTS.has(ext) || ext === '.md' || ext === '.json' || ext === '.yaml' || ext === '.yml';
}

function collectGitVisibleFiles(normRoot) {
  const wtRes = runGitSafe(normRoot, ['rev-parse', '--is-inside-work-tree']);
  if (!wtRes.ok || wtRes.stdout !== 'true') return { ok: false, files: [], truncated: false };
  const lsRes = runGitSafe(normRoot, ['-c', 'core.quotepath=false', 'ls-files', '--cached', '--others', '--exclude-standard'], { trim: false });
  if (!lsRes.ok) return { ok: false, files: [], truncated: false };

  // 排除工作区已删除但尚未 git rm/stage 的文件，确保提交前 /kb-init 与 /kb-sync 能立即反映真实目录删除
  const delRes = runGitSafe(normRoot, ['-c', 'core.quotepath=false', 'ls-files', '--deleted'], { trim: false });
  const deletedSet = new Set();
  if (delRes.ok && delRes.stdout) {
    for (const line of delRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      deletedSet.add(normalizeSlashes(unquoteGitPath(line)));
    }
  }

  const files = [];
  let truncated = false;
  if (lsRes.stdout) {
    for (const line of lsRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const rel = normalizeSlashes(unquoteGitPath(line));
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) continue;
      if (deletedSet.has(rel)) continue;
      if (files.length >= MAX_GIT_LISTED_FILES) {
        truncated = true;
        break;
      }
      files.push(rel);
    }
  }
  return { ok: true, files, truncated };
}

function countDirSourceStats(dirPath, maxDepth = 4, depth = 0, stats = { files: 0, codegraphFiles: 0, exts: {} }) {
  if (depth > maxDepth || stats.files >= 4000) return stats;
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return stats;
  }
  for (const ent of entries) {
    if (stats.files >= 4000) break;
    if (!ent.name || ent.name.startsWith('.')) continue;
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) {
      if (IGNORED_TOP_DIRS.has(ent.name.toLowerCase())) continue;
      countDirSourceStats(join(dirPath, ent.name), maxDepth, depth + 1, stats);
    } else if (ent.isFile()) {
      const ext = extname(ent.name).toLowerCase();
      if (!isCountableProjectExt(ext)) continue;
      stats.files += 1;
      if (CODEGRAPH_FRIENDLY_EXTS.has(ext)) stats.codegraphFiles += 1;
      if (ext) stats.exts[ext] = (stats.exts[ext] || 0) + 1;
    }
  }
  return stats;
}

function quoteCmdArg(value) {
  const s = String(value || '');
  if (!s) return '""';
  if (/[\s"'`$&|;<>()[\]{}*?!]/.test(s)) {
    return `"${s.replace(/(["\\])/g, '\\$1')}"`;
  }
  return s;
}

function extractTierCommandsFromJson(parsed) {
  const out = [];
  const tierRoot = (parsed?.tiers && typeof parsed.tiers === 'object' && !Array.isArray(parsed.tiers))
    ? parsed.tiers
    : parsed;
  if (!tierRoot || typeof tierRoot !== 'object') return out;
  const pickCmd = (obj) => {
    if (!obj || typeof obj !== 'object') return '';
    if (typeof obj.command === 'string' && obj.command.trim()) return obj.command.trim();
    if (typeof obj.cmd === 'string' && obj.cmd.trim()) return obj.cmd.trim();
    return '';
  };
  for (const tier of ['t0', 't1', 't2', 't3']) {
    const entry = tierRoot[tier];
    if (!entry) continue;
    const directCmd = typeof entry === 'string' ? entry.trim() : pickCmd(entry);
    if (directCmd) {
      out.push({ label: `tier:${tier}`, cmd: directCmd });
      continue;
    }
    if (typeof entry === 'object' && !Array.isArray(entry)) {
      if (Array.isArray(entry.entryPoints) && typeof entry.entryPoints[0] === 'string' && entry.entryPoints[0].trim()) {
        out.push({ label: `tier:${tier}`, cmd: entry.entryPoints[0].trim() });
        continue;
      }
      // 兼容 t2.fullSuite.command 等嵌套专项对象：仅当 fullSuite 含有效命令时优先，否则继续遍历同级项
      let subCmd = pickCmd(entry.fullSuite);
      if (!subCmd) {
        for (const v of Object.values(entry)) {
          subCmd = pickCmd(v);
          if (subCmd) break;
        }
      }
      if (subCmd) out.push({ label: `tier:${tier}`, cmd: subCmd });
    }
  }
  return out;
}

function discoverSubprojectManifests(normRoot, gitVisible) {
  const found = [];
  const seen = new Set();
  const isManifestBase = (base) => {
    const low = base.toLowerCase();
    return low === 'package.json'
      || low === 'pyproject.toml'
      || low === 'cargo.toml'
      || low === 'go.mod'
      || low.endsWith('.sln')
      || low.endsWith('.csproj');
  };
  const pushRel = (rel) => {
    if (found.length >= 16) return;
    const norm = normalizeSlashes(rel);
    const key = norm.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push(norm);
  };

  if (gitVisible?.ok) {
    for (const rel of gitVisible.files) {
      if (found.length >= 16) break;
      const parts = rel.split('/');
      if (parts.length < 2 || parts.length > 4) continue;
      if (!SUBPROJECT_MANIFEST_CONTAINERS.has(parts[0].toLowerCase())) continue;
      if (parts.slice(0, -1).some((seg) => IGNORED_TOP_DIRS.has(seg.toLowerCase()) || seg.startsWith('.'))) continue;
      if (isManifestBase(parts[parts.length - 1])) pushRel(rel);
    }
    return found;
  }

  const scanShallow = (relDir, depth) => {
    if (depth > 2 || found.length >= 16) return;
    const absDir = join(normRoot, relDir);
    let ents;
    try { ents = readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    ents.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      if (found.length >= 16) break;
      if (ent.isSymbolicLink() || ent.name.startsWith('.')) continue;
      const rel = `${relDir}/${ent.name}`;
      if (ent.isFile() && isManifestBase(ent.name)) {
        pushRel(rel);
      } else if (ent.isDirectory() && !IGNORED_TOP_DIRS.has(ent.name.toLowerCase())) {
        scanShallow(rel, depth + 1);
      }
    }
  };
  for (const container of SUBPROJECT_MANIFEST_CONTAINERS) {
    const abs = join(normRoot, container);
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (st && st.isDirectory() && !st.isSymbolicLink()) scanShallow(container, 0);
  }
  return found;
}

function parseProjectCommandsAndStack(normRoot, gitVisible = { ok: false, files: [] }) {
  const stacks = new Set();
  const rootCommands = [];
  const tierCommands = [];
  const subCommands = [];
  const manifestHashes = {};

  const recordManifest = (rel, content) => {
    manifestHashes[rel] = sha256Short(content);
  };

  const inspectPackageJson = (pkgRel, raw, { isRoot = true } = {}) => {
    try {
      const pkg = JSON.parse(raw.replace(/^\uFEFF/, ''));
      stacks.add('Node.js');
      const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const subDir = pkgRel.includes('/') ? pkgRel.slice(0, pkgRel.lastIndexOf('/')) : '';
      if (deps.typescript || existsSync(join(normRoot, subDir, 'tsconfig.json'))) stacks.add('TypeScript');
      if (deps.vue) stacks.add('Vue');
      if (deps.react) stacks.add('React');
      if (deps.vite) stacks.add('Vite');
      if (deps.svelte) stacks.add('Svelte');
      if (pkg.scripts && typeof pkg.scripts === 'object') {
        if (isRoot) {
          const preferred = ['dev', 'start', 'build', 'build:targets', 'build:release', 'test', 'test:first', 'test:quick', 'test:related', 'lint', 'typecheck'];
          const seen = new Set();
          for (const k of preferred) {
            if (rootCommands.length >= 10) break;
            if (typeof pkg.scripts[k] === 'string' && pkg.scripts[k].trim()) {
              rootCommands.push({ label: k, cmd: `npm run ${k}` });
              seen.add(k);
            }
          }
          for (const [k, v] of Object.entries(pkg.scripts)) {
            if (rootCommands.length >= 10) break;
            if (seen.has(k) || typeof v !== 'string' || !v.trim()) continue;
            rootCommands.push({ label: k, cmd: `npm run ${k}` });
          }
        } else if (subDir) {
          for (const k of ['build', 'test', 'dev']) {
            if (subCommands.length >= 6) break;
            if (typeof pkg.scripts[k] === 'string' && pkg.scripts[k].trim()) {
              subCommands.push({ label: `${k} (${subDir})`, cmd: `npm --prefix ${quoteCmdArg(subDir)} run ${k}` });
            }
          }
        }
      }
    } catch { /* ignore */ }
  };

  // 1. 根目录 package.json
  const pkgPath = join(normRoot, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const raw = readFileSync(pkgPath, 'utf8');
      recordManifest('package.json', raw);
      inspectPackageJson('package.json', raw, { isRoot: true });
    } catch { /* ignore */ }
  }

  // 2. 根目录 .NET (*.sln / *.csproj)
  try {
    const rootEnts = readdirSync(normRoot, { withFileTypes: true });
    const sln = rootEnts.find((e) => e.isFile() && /\.sln$/i.test(e.name));
    const csproj = rootEnts.find((e) => e.isFile() && /\.csproj$/i.test(e.name));
    if (sln || csproj) {
      stacks.add('.NET / C#');
      const target = sln ? sln.name : csproj.name;
      try { recordManifest(target, readFileSync(join(normRoot, target), 'utf8')); } catch { /* ignore */ }
      rootCommands.push({ label: 'build', cmd: `dotnet build ${target}` });
      rootCommands.push({ label: 'test', cmd: `dotnet test ${target}` });
    }
  } catch { /* ignore */ }

  // 3. 根目录 Python / Rust / Go
  const pyPath = join(normRoot, 'pyproject.toml');
  if (existsSync(pyPath)) {
    stacks.add('Python');
    try { recordManifest('pyproject.toml', readFileSync(pyPath, 'utf8')); } catch { /* ignore */ }
    rootCommands.push({ label: 'test', cmd: 'pytest' });
  } else if (existsSync(join(normRoot, 'requirements.txt'))) {
    stacks.add('Python');
  }
  if (existsSync(join(normRoot, 'Cargo.toml'))) {
    stacks.add('Rust');
    try { recordManifest('Cargo.toml', readFileSync(join(normRoot, 'Cargo.toml'), 'utf8')); } catch { /* ignore */ }
    rootCommands.push({ label: 'build', cmd: 'cargo build' }, { label: 'test', cmd: 'cargo test' });
  }
  if (existsSync(join(normRoot, 'go.mod'))) {
    stacks.add('Go');
    try { recordManifest('go.mod', readFileSync(join(normRoot, 'go.mod'), 'utf8')); } catch { /* ignore */ }
    rootCommands.push({ label: 'test', cmd: 'go test ./...' });
  }

  // 4. 分层测试契约（docs/test-tiers.json | .tiangong/test-tiers.json）
  for (const rel of ['docs/test-tiers.json', '.tiangong/test-tiers.json']) {
    const abs = join(normRoot, rel);
    if (!existsSync(abs)) continue;
    try {
      const raw = readFileSync(abs, 'utf8');
      recordManifest(rel, raw);
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
      for (const item of extractTierCommandsFromJson(parsed)) {
        if (!tierCommands.some((c) => c.cmd === item.cmd)) tierCommands.push(item);
      }
    } catch { /* ignore */ }
  }

  // 5. Monorepo / 1–2 层子工程清单探测（聚合技术栈、补充子清单指纹与缺省命令）
  const subManifests = discoverSubprojectManifests(normRoot, gitVisible);
  let recordedSubManifests = 0;
  let firstDotnetSln = '';
  let firstDotnetCsproj = '';
  let addedGoSubCmd = false;
  for (const rel of subManifests) {
    const abs = join(normRoot, rel);
    let raw = '';
    try {
      const st = statSync(abs);
      if (!st.isFile() || st.size > 256 * 1024) continue;
      raw = readFileSync(abs, 'utf8');
    } catch { continue; }
    if (recordedSubManifests < 8) {
      recordManifest(rel, raw);
      recordedSubManifests += 1;
    }
    const lowBase = basename(rel).toLowerCase();
    if (lowBase === 'package.json') {
      inspectPackageJson(rel, raw, { isRoot: false });
    } else if (lowBase.endsWith('.sln') || lowBase.endsWith('.csproj')) {
      stacks.add('.NET / C#');
      if (lowBase.endsWith('.sln') && !firstDotnetSln) firstDotnetSln = rel;
      if (lowBase.endsWith('.csproj') && !firstDotnetCsproj) firstDotnetCsproj = rel;
    } else if (lowBase === 'pyproject.toml') {
      stacks.add('Python');
      if (rootCommands.length === 0 && subCommands.length < 6) {
        const subDir = rel.slice(0, rel.lastIndexOf('/'));
        subCommands.push({ label: `test (${subDir})`, cmd: `pytest ${quoteCmdArg(subDir)}` });
      }
    } else if (lowBase === 'cargo.toml') {
      stacks.add('Rust');
      if (rootCommands.length === 0 && subCommands.length < 6) {
        subCommands.push({ label: 'test (Rust)', cmd: `cargo test --manifest-path ${quoteCmdArg(rel)}` });
      }
    } else if (lowBase === 'go.mod') {
      stacks.add('Go');
      if (!addedGoSubCmd && rootCommands.length === 0 && subCommands.length < 6) {
        const subDir = rel.slice(0, rel.lastIndexOf('/'));
        subCommands.push({ label: `test (${subDir})`, cmd: `go test -C ${quoteCmdArg(subDir)} ./...` });
        addedGoSubCmd = true;
      }
    }
  }
  // .NET 子清单优先选 .sln，再 fallback .csproj
  const preferredDotnetTarget = firstDotnetSln || firstDotnetCsproj;
  if (preferredDotnetTarget && rootCommands.length === 0) {
    const quoted = quoteCmdArg(preferredDotnetTarget);
    subCommands.unshift(
      { label: 'build (.NET)', cmd: `dotnet build ${quoted}` },
      { label: 'test (.NET)', cmd: `dotnet test ${quoted}` }
    );
  }

  // 其余根目录清单指纹
  for (const rel of MANIFEST_FILENAMES) {
    if (manifestHashes[rel]) continue;
    const abs = join(normRoot, rel);
    if (!existsSync(abs)) continue;
    try {
      const st = statSync(abs);
      if (st.isFile() && st.size <= 256 * 1024) recordManifest(rel, readFileSync(abs, 'utf8'));
    } catch { /* ignore */ }
  }

  // 合并顺序：根目录核心命令 -> 分层测试契约 -> 子工程命令（当根命令为空时补全），去重且控总量
  const mergedCommands = [];
  const pushUniqueCmd = (item) => {
    if (mergedCommands.length >= 16) return;
    if (mergedCommands.some((c) => c.cmd === item.cmd)) return;
    mergedCommands.push(item);
  };
  for (const c of rootCommands) pushUniqueCmd(c);
  for (const c of tierCommands) pushUniqueCmd(c);
  if (rootCommands.length === 0) {
    for (const c of subCommands) pushUniqueCmd(c);
  }

  return { stacks: Array.from(stacks), commands: mergedCommands, manifestHashes };
}

const MODULE_CONTAINER_DIRS = new Set([
  'src', 'packages', 'apps', 'skills', 'modules', 'services', 'lib', 'libs', 'tools', 'agents', 'internal', 'cmd', 'components', 'plugins', 'sidecars'
]);
const NESTED_MODULE_GROUPS = new Set(['modules', 'adapters', 'services', 'features', 'domains', 'plugins']);

function collectModuleDirs(normRoot, gitVisible = { ok: false, files: [] }) {
  if (gitVisible?.ok) {
    const foundSet = new Set();
    for (const rel of gitVisible.files) {
      const parts = rel.split('/');
      if (parts.length < 3) continue;
      const top = parts[0];
      const second = parts[1];
      if (!MODULE_CONTAINER_DIRS.has(top.toLowerCase())) continue;
      if (second.startsWith('.') || IGNORED_TOP_DIRS.has(second.toLowerCase())) continue;
      foundSet.add(`${top}/${second}`);
      if (parts.length >= 4 && NESTED_MODULE_GROUPS.has(second.toLowerCase())) {
        const third = parts[2];
        if (!third.startsWith('.') && !IGNORED_TOP_DIRS.has(third.toLowerCase())) {
          foundSet.add(`${top}/${second}/${third}`);
        }
      }
      if (foundSet.size >= 120) break;
    }
    return Array.from(foundSet).sort((a, b) => a.localeCompare(b));
  }

  const found = [];
  const pushChildren = (relBase, recurseNested) => {
    const absBase = join(normRoot, relBase);
    let ents;
    try { ents = readdirSync(absBase, { withFileTypes: true }); } catch { return; }
    ents.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      if (found.length >= 120) break;
      if (!ent.isDirectory() || ent.isSymbolicLink() || ent.name.startsWith('.')) continue;
      if (IGNORED_TOP_DIRS.has(ent.name.toLowerCase())) continue;
      const rel = `${relBase}/${ent.name}`;
      found.push(rel);
      if (recurseNested && NESTED_MODULE_GROUPS.has(ent.name.toLowerCase())) {
        pushChildren(rel, false);
      }
    }
  };
  let rootEnts;
  try { rootEnts = readdirSync(normRoot, { withFileTypes: true }); } catch { return []; }
  rootEnts.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of rootEnts) {
    if (found.length >= 120) break;
    if (!ent.isDirectory() || ent.isSymbolicLink() || ent.name.startsWith('.')) continue;
    if (!MODULE_CONTAINER_DIRS.has(ent.name.toLowerCase())) continue;
    pushChildren(ent.name, true);
  }
  return found;
}

function collectProjectMemoryStatsAndBrokenAnchors(wsCtx, opts = {}, { checkBroken = false } = {}) {
  let activeCount = 0;
  const brokenAnchors = [];
  let db = null;
  try {
    db = openEvolutionDb({ dataDir: resolvePluginDataDir({ dataDir: opts.dataDir }), readOnly: true });
    if (!db) return { activeCount, brokenAnchors };
    const rows = db.prepare(`
      SELECT id, title, guidance, description, why, how_to_apply
      FROM project_memories
      WHERE workspace_hash = ? AND status <> 'archived'
        AND (source_type <> 'external' OR external_state <> 'dismissed')
      ORDER BY id ASC
    `).all(wsCtx.wsHash);
    activeCount = rows.length;
    if (!checkBroken || rows.length === 0) return { activeCount, brokenAnchors };

    const ids = rows.map((r) => Number(r.id));
    const pathTriggers = new Map();
    const trRows = db.prepare(`
      SELECT memory_id, value FROM memory_triggers
      WHERE kind = 'path' AND memory_id IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify(ids));
    for (const tr of trRows) {
      const mid = Number(tr.memory_id);
      if (!pathTriggers.has(mid)) pathTriggers.set(mid, []);
      pathTriggers.get(mid).push(String(tr.value || ''));
    }

    const deadLinkIgnore = readPolicyDeadLinkIgnore(wsCtx.normRoot);
    for (const r of rows) {
      const text = `${r.title || ''}\n${r.description || ''}\n${r.guidance || ''}\n${r.why || ''}\n${r.how_to_apply || ''}`;
      const broken = findBrokenRepoPaths(wsCtx.normRoot, text, { ignorePatterns: deadLinkIgnore });
      for (const pt of pathTriggers.get(Number(r.id)) || []) {
        if (!pt.includes('*') && !pt.includes('?') && pt.includes('/')) {
          const abs = resolve(wsCtx.normRoot, pt);
          if (isInsideRoot(wsCtx.normRoot, abs) && !existsSync(abs) && !broken.includes(pt)) broken.push(pt);
        }
      }
      if (broken.length > 0) {
        brokenAnchors.push({
          id: Number(r.id),
          title: redactCredentialText(String(r.title || '')),
          brokenPaths: broken.slice(0, 6)
        });
      }
    }
  } catch { /* Fail-Open */ } finally {
    try { db?.close(); } catch { /* noop */ }
  }
  return { activeCount, brokenAnchors };
}

function collectCandidateMdFiles(dirPath, rootDir, out, depth = 0) {
  if (depth > 3 || out.length >= 40) return;
  let ents;
  try { ents = readdirSync(dirPath, { withFileTypes: true }); } catch { return; }
  ents.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of ents) {
    if (out.length >= 40) break;
    if (ent.isSymbolicLink() || ent.name.startsWith('.')) continue;
    const abs = join(dirPath, ent.name);
    if (ent.isDirectory()) {
      if (ARCHIVE_DOC_SEGMENTS.has(ent.name.toLowerCase())) continue;
      collectCandidateMdFiles(abs, rootDir, out, depth + 1);
    } else if (ent.isFile() && extname(ent.name).toLowerCase() === '.md') {
      if (TEMPLATE_DOC_BASENAMES.has(ent.name.toLowerCase())) continue;
      out.push({ abs, rel: normalizeSlashes(relative(rootDir, abs)) });
    }
  }
}

function discoverCandidateDocDirectories(normRoot) {
  const candidates = [];
  const docRoots = ['docs', 'doc', 'architecture', 'design'];
  for (const rootName of docRoots) {
    const abs = join(normRoot, rootName);
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (!st || !st.isDirectory() || st.isSymbolicLink()) continue;
    const exclude = [];
    const subEnts = readdirSync(abs, { withFileTypes: true });
    for (const ent of subEnts) {
      if (ent.isSymbolicLink() || ent.name.startsWith('.')) continue;
      if (ent.isDirectory() && ARCHIVE_DOC_SEGMENTS.has(ent.name.toLowerCase())) {
        exclude.push(`${rootName}/${ent.name}/**`);
      }
    }
    const activeFiles = [];
    collectCandidateMdFiles(abs, normRoot, activeFiles, 0);
    if (activeFiles.length > 0) {
      const brokenSampleDocs = [];
      const deadLinkIgnore = readPolicyDeadLinkIgnore(normRoot);
      for (const f of activeFiles.slice(0, 25)) {
        try {
          const fSt = statSync(f.abs);
          if (!fSt.isFile() || fSt.size > 256 * 1024) continue;
          const broken = findBrokenRepoPaths(normRoot, readFileSync(f.abs, 'utf8'), { ignorePatterns: deadLinkIgnore });
          if (broken.length > 0) brokenSampleDocs.push({ file: f.rel, brokenPaths: broken.slice(0, 5) });
        } catch { /* ignore */ }
      }
      candidates.push({
        path: rootName,
        mode: 'auto',
        exclude,
        activeMdCount: activeFiles.length,
        sampleFiles: activeFiles.slice(0, 15).map((f) => f.rel),
        brokenSampleDocs
      });
    }
  }
  return candidates;
}

/**
 * 确定性扫描仓库客观事实骨架（零 Token，只读；在 Git 仓库内严格尊重 .gitignore）
 */
export function inspectProjectStructure(workspaceRoot, opts = {}) {
  const ctx = resolveWorkspaceCtx(workspaceRoot);
  if (!ctx) return { ok: false, code: 'INVALID_WORKSPACE', message: '工作区目录不存在或无法访问' };

  const gitVisible = collectGitVisibleFiles(ctx.normRoot);
  const topDirs = [];
  let totalSourceFiles = 0;
  let totalCodegraphFiles = 0;

  if (gitVisible.ok) {
    const topStatsMap = new Map();
    for (const rel of gitVisible.files) {
      const parts = rel.split('/');
      const ext = extname(rel).toLowerCase();
      if (parts.length === 1) {
        if (SOURCE_EXTS.has(ext) || ASSET_EXTS.has(ext)) totalSourceFiles += 1;
        if (CODEGRAPH_FRIENDLY_EXTS.has(ext)) totalCodegraphFiles += 1;
        continue;
      }
      const top = parts[0];
      if (!top) continue;
      if (top.startsWith('.') && top !== '.tiangong' && top !== '.agents') continue;
      if (parts.slice(0, -1).some((seg) => IGNORED_TOP_DIRS.has(seg.toLowerCase()))) continue;
      if (!isCountableProjectExt(ext)) continue;
      if (!topStatsMap.has(top)) {
        topStatsMap.set(top, { name: top, files: 0, codegraphFiles: 0, exts: {} });
      }
      const st = topStatsMap.get(top);
      st.files += 1;
      if (CODEGRAPH_FRIENDLY_EXTS.has(ext)) st.codegraphFiles += 1;
      if (ext) st.exts[ext] = (st.exts[ext] || 0) + 1;
      totalSourceFiles += 1;
      if (CODEGRAPH_FRIENDLY_EXTS.has(ext)) totalCodegraphFiles += 1;
    }
    for (const st of Array.from(topStatsMap.values()).sort((a, b) => a.name.localeCompare(b.name))) {
      if (st.files <= 0) continue;
      const topExts = Object.entries(st.exts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([ext]) => ext);
      topDirs.push({
        name: st.name,
        files: st.files,
        codegraphFiles: st.codegraphFiles,
        topExts
      });
    }
  } else {
    const rootEntries = readdirSync(ctx.normRoot, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of rootEntries) {
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) {
        if (ent.name.startsWith('.') && ent.name !== '.tiangong' && ent.name !== '.agents') continue;
        if (IGNORED_TOP_DIRS.has(ent.name.toLowerCase())) continue;
        const stats = countDirSourceStats(join(ctx.normRoot, ent.name), 4);
        if (stats.files <= 0) continue;
        const topExts = Object.entries(stats.exts)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3)
          .map(([ext]) => ext);
        topDirs.push({
          name: ent.name,
          files: stats.files,
          codegraphFiles: stats.codegraphFiles,
          topExts
        });
        totalSourceFiles += stats.files;
        totalCodegraphFiles += stats.codegraphFiles;
      } else if (ent.isFile()) {
        const ext = extname(ent.name).toLowerCase();
        if (SOURCE_EXTS.has(ext) || ASSET_EXTS.has(ext)) totalSourceFiles += 1;
        if (CODEGRAPH_FRIENDLY_EXTS.has(ext)) totalCodegraphFiles += 1;
      }
    }
  }

  const { stacks, commands, manifestHashes } = parseProjectCommandsAndStack(ctx.normRoot, gitVisible);

  // 规则与原则文档探测（标注是否被 .gitignore 忽略，避免将本机私密规则带入共享地图）
  const ruleFiles = [];
  for (const rel of ['AGENTS.md', 'CLAUDE.md', 'README.md', '.agents/AGENTS.md']) {
    const abs = join(ctx.normRoot, rel);
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (st && st.isFile() && !st.isSymbolicLink()) {
      let gitIgnored = false;
      if (gitVisible.ok) {
        const ig = runGitSafe(ctx.normRoot, ['check-ignore', rel]);
        gitIgnored = Boolean(ig.ok && ig.stdout);
      }
      ruleFiles.push({ rel, bytes: st.size, gitIgnored });
    }
  }
  const existingRuleFiles = ruleFiles.filter((r) => r.rel !== 'README.md');
  const existingRuleBytes = existingRuleFiles.reduce((sum, r) => sum + (Number(r.bytes) || 0), 0);
  const existingRuleOverlap = {
    files: existingRuleFiles.map((r) => ({ rel: r.rel, bytes: r.bytes, gitIgnored: Boolean(r.gitIgnored) })),
    totalBytes: existingRuleBytes,
    hasSubstantialRules: existingRuleBytes >= 4096,
    suggestThinMode: existingRuleBytes >= 4096,
    suggestOptionalSlimming: existingRuleBytes >= 8192
  };
  const principles = resolveRepoPrincipleDocPaths(ctx.normRoot);
  const principleDocs = (Array.isArray(principles) ? principles : [])
    .filter((item) => Boolean(item && (item.rel || item.path)))
    .map((item) => ({
      kind: String(item.kind || '').trim() || 'principle',
      rel: normalizeSlashes(item.rel || relative(ctx.normRoot, item.path))
    }));

  // L2 文档挂载现状与候选推荐
  const currentDocs = discoverProjectDocFiles(ctx.normRoot, opts);
  const candidateDocSources = discoverCandidateDocDirectories(ctx.normRoot);

  // CodeGraph 探测
  const cg = detectCodegraphWorkspace([ctx.normRoot]);
  let codegraph = {
    indexed: false,
    recommended: totalCodegraphFiles >= 12,
    dbPath: '',
    sizeBytes: 0,
    mtimeMs: 0
  };
  if (cg) {
    try {
      const st = statSync(cg.dbPath);
      codegraph = {
        indexed: true,
        recommended: true,
        dbPath: normalizeSlashes(relative(ctx.normRoot, cg.dbPath) || '.codegraph/codegraph.db'),
        sizeBytes: st.size,
        mtimeMs: Math.round(st.mtimeMs)
      };
    } catch {
      codegraph.indexed = true;
    }
  }

  // Git 现状（含 .gitignore 对 .tiangong 共享文件的忽略检测）
  const headRes = runGitSafe(ctx.normRoot, ['rev-parse', 'HEAD']);
  const branchRes = runGitSafe(ctx.normRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const commitCountRes = runGitSafe(ctx.normRoot, ['rev-list', '--count', 'HEAD']);
  const gitCommitCount = commitCountRes.ok ? Math.trunc(Number(commitCountRes.stdout) || 0) : 0;
  const isGitRepo = headRes.ok && Boolean(headRes.stdout);
  const ignoredPaths = [];
  if (gitVisible.ok) {
    for (const rel of [REPO_REL.projectMap, REPO_REL.policy]) {
      const igRes = runGitSafe(ctx.normRoot, ['check-ignore', rel]);
      if (igRes.ok && igRes.stdout) ignoredPaths.push(rel);
    }
  }

  const moduleDirs = collectModuleDirs(ctx.normRoot, gitVisible);
  const memStats = collectProjectMemoryStatsAndBrokenAnchors(ctx, opts, { checkBroken: false });

  const sharedMapPath = getRepoTiangongPath(ctx.normRoot, 'projectMap');
  const privateMapPath = getPrivateProjectMapPath(ctx.normRoot, opts);
  const isNewProject = totalSourceFiles <= 5 && gitCommitCount <= 2 && candidateDocSources.length === 0;

  return {
    ok: true,
    workspaceRoot: ctx.normRoot,
    wsHash: ctx.wsHash,
    name: ctx.name,
    projectKind: isNewProject ? 'new' : 'existing',
    stacks,
    topDirs,
    moduleDirs,
    existingProjectMemoriesCount: memStats.activeCount,
    existingRuleOverlap,
    totalSourceFiles,
    totalCodegraphFiles,
    commands,
    manifestHashes,
    ruleFiles,
    principleDocs,
    projectDocs: {
      configuredSources: currentDocs.configuredSources.map((s) => ({
        path: s.path,
        origin: s.origin,
        mode: s.mode,
        exists: s.exists,
        exclude: s.exclude || []
      })),
      indexedFileCount: currentDocs.files.length,
      recommendedSources: candidateDocSources
    },
    codegraph,
    mapFiles: {
      sharedRel: REPO_REL.projectMap,
      sharedExists: Boolean(sharedMapPath && existsSync(sharedMapPath)),
      privateExists: Boolean(privateMapPath && existsSync(privateMapPath))
    },
    git: {
      isRepo: isGitRepo,
      isWorkTree: gitVisible.ok,
      fileListTruncated: Boolean(gitVisible.truncated),
      head: headRes.stdout || '',
      branch: branchRes.stdout || '',
      commitCount: gitCommitCount,
      ignoredPaths
    }
  };
}

/**
 * 渲染 .tiangong/project-map.md 的机器自动事实区（确定性脚本随时可覆盖刷新，不写易变文件数与字节体积防抖动）
 */
export function renderProjectMapAutoBlock(snapshot, { localOnly = false } = {}) {
  const lines = [
    PROJECT_MAP_AUTO_START,
    '## 自动事实区（由天工确定性脚本实时生成，勿手工维护易变清单）',
    '',
    `- **项目**：${snapshot.name}${snapshot.stacks.length ? `（${snapshot.stacks.join(' / ')}）` : ''}`,
    `- **CodeGraph（L3）**：${snapshot.codegraph.indexed
      ? `已索引（\`${snapshot.codegraph.dbPath}\`）`
      : (snapshot.codegraph.recommended ? '未索引（建议按需执行 `codegraph init` 建立符号调用图）' : '未索引（当前项目偏轻/文档向，可按需开启）')}`
  ];

  if (snapshot.topDirs.length > 0) {
    lines.push('', '### 顶层目录拓扑', '', '| 目录 | 主要类型 |', '| :--- | :--- |');
    for (const d of snapshot.topDirs.slice(0, 24)) {
      lines.push(`| \`${d.name}/\` | ${d.topExts.join(', ') || '-'} |`);
    }
  }

  if (snapshot.commands.length > 0) {
    lines.push('', '### 常用命令（从构建与测试清单直接解析）', '');
    for (const c of snapshot.commands) {
      lines.push(`- **${c.label}**：\`${c.cmd}\``);
    }
  }

  const navItems = [];
  for (const r of snapshot.ruleFiles) {
    // 共享地图不暴露被 .gitignore 明确忽略的本机规则文件
    if (!localOnly && r.gitIgnored) continue;
    navItems.push(`\`${r.rel}\`（规则/说明）`);
  }
  for (const p of snapshot.principleDocs) navItems.push(`\`${p.rel}\`（${p.kind} 原则文档）`);
  for (const s of snapshot.projectDocs.configuredSources) {
    if (!localOnly && s.origin === 'private') continue;
    navItems.push(`\`${s.path}\`（L2 节级索引，${s.origin === 'private' ? '本机私有' : '仓库共享'}）`);
  }
  if (navItems.length > 0) {
    lines.push('', '### 规则与文档入口（L1/L2）', '');
    for (const item of navItems) lines.push(`- ${item}`);
  }

  lines.push('', PROJECT_MAP_AUTO_END);
  return lines.join('\n');
}

const TEST_OR_NON_RUNTIME_PATH_RE = /(?:^|\/)(?:test|tests|__tests__|spec|specs|docs|doc|assets|public|wwwroot|release|releases|dist|build|coverage|\.tiangong|\.agents|\.github)(?:\/|$)/i;
const TEST_FILENAME_RE = /\.(?:test|spec)\.[^./]+$/i;
const HOT_MODULE_MIN_CHANGED_FILES = 3;
const HOT_MODULE_MIN_ADDED_FILES = 2;
const DIR_ANCHOR_MIN_CHANGED_FILES = 3;
const MAX_TOUCHED_ANCHORS = 20;
const MAX_CHANGED_MODULES = 12;
const MAX_STALE_DOCS = 10;
const MAX_RECENT_COMMITS = 12;

function toPathCompareKey(rel) {
  const norm = normalizeSlashes(rel).replace(/\/+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function isNonTestSubstantiveSourceFile(relPath) {
  const norm = normalizeSlashes(relPath).replace(/^\/+/, '');
  if (!norm) return false;
  if (TEST_OR_NON_RUNTIME_PATH_RE.test(norm)) return false;
  if (TEST_FILENAME_RE.test(basename(norm))) return false;
  return SOURCE_EXTS.has(extname(norm).toLowerCase());
}

function extractSemanticBody(mapText) {
  const raw = String(mapText || '').replace(/^\uFEFF/, '');
  if (!raw.trim()) return '';
  const sIdx = raw.indexOf(PROJECT_MAP_SEMANTIC_START);
  const eIdx = raw.indexOf(PROJECT_MAP_SEMANTIC_END);
  if (sIdx >= 0 && eIdx > sIdx) {
    return raw.slice(sIdx + PROJECT_MAP_SEMANTIC_START.length, eIdx);
  }
  return raw;
}

function buildCapabilityDiscoveryHints(snapshot) {
  const nonTestModules = (snapshot.moduleDirs || []).filter((m) => !TEST_OR_NON_RUNTIME_PATH_RE.test(`${m}/`));
  const clusterMap = new Map();
  for (const mod of nonTestModules) {
    const parts = mod.split('/');
    const container = parts.length >= 3 ? `${parts[0]}/${parts[1]}` : parts[0];
    if (!clusterMap.has(container)) clusterMap.set(container, []);
    clusterMap.get(container).push(mod);
  }
  const moduleClusters = Array.from(clusterMap.entries())
    .map(([container, modules]) => ({ container, modules: modules.slice(0, 16) }))
    .slice(0, 12);
  const strategy = (snapshot.totalSourceFiles >= 80 || nonTestModules.length >= 6)
    ? 'subagent_domain_dive'
    : 'direct_inspect';
  return {
    strategy,
    nonTestModuleCount: nonTestModules.length,
    moduleClusters,
    candidateModules: nonTestModules.slice(0, 32)
  };
}

function collectRecentCommitsSummary(workspaceRoot, lastSyncedCommit, currentCommit, gitDiffUsed) {
  if (!gitDiffUsed || !lastSyncedCommit || !currentCommit || lastSyncedCommit === currentCommit) return [];
  const logRes = runGitSafe(workspaceRoot, [
    'log',
    '--format=%h\t%s',
    '-n',
    String(MAX_RECENT_COMMITS),
    `${lastSyncedCommit}..HEAD`
  ]);
  if (!logRes.ok || !logRes.stdout) return [];
  const commits = [];
  for (const line of logRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const tabIdx = line.indexOf('\t');
    const hash = (tabIdx > 0 ? line.slice(0, tabIdx) : line).trim().slice(0, 12);
    const subject = tabIdx > 0
      ? redactCredentialText(line.slice(tabIdx + 1).trim()).replace(/\s+/g, ' ').slice(0, 120)
      : '';
    if (hash && subject) commits.push({ hash, subject });
  }
  return commits;
}

function collectSyncSemanticReviewSignals(snapshot, {
  mapText = '',
  l2Files = [],
  gitChanges = { added: [], modified: [], deleted: [], renamed: [] },
  uncommittedChanges = [],
  changedDocs = [],
  lastSyncedCommit = '',
  gitDiffUsed = false
} = {}) {
  const allChangedMap = new Map();
  const addedFileKeys = new Set();
  const pushChanged = (rawPath, { isAdded = false } = {}) => {
    const norm = normalizeSlashes(rawPath).replace(/^\/+/, '').replace(/\/+$/, '');
    if (!norm) return;
    const key = toPathCompareKey(norm);
    if (!allChangedMap.has(key)) allChangedMap.set(key, norm);
    if (isAdded) addedFileKeys.add(key);
  };

  for (const p of gitChanges.added || []) pushChanged(p, { isAdded: true });
  for (const p of gitChanges.modified || []) pushChanged(p);
  for (const p of gitChanges.deleted || []) pushChanged(p);
  for (const r of gitChanges.renamed || []) {
    if (r?.from) pushChanged(r.from);
    if (r?.to) pushChanged(r.to, { isAdded: true });
  }
  for (const u of uncommittedChanges || []) {
    if (!u?.path) continue;
    const st = String(u.status || '');
    pushChanged(u.path, { isAdded: st.includes('?') || st.includes('A') });
  }

  const allChangedList = Array.from(allChangedMap.values());
  const nonTestChangedFiles = allChangedList.filter((p) => isNonTestSubstantiveSourceFile(p));
  const nonTestChangedKeys = nonTestChangedFiles.map((p) => ({ rel: p, key: toPathCompareKey(p) }));

  const isDirectoryAnchor = (rawRef, cleanRef) => {
    if (String(rawRef || '').endsWith('/')) return true;
    try {
      const abs = join(snapshot.workspaceRoot, cleanRef);
      const st = lstatSync(abs, { throwIfNoEntry: false });
      return Boolean(st && st.isDirectory() && !st.isSymbolicLink());
    } catch {
      return false;
    }
  };

  const matchAnchorPath = (refPath) => {
    const rawRef = normalizeSlashes(refPath).replace(/^\/+/, '');
    const cleanRef = rawRef.replace(/\/+$/, '');
    if (!cleanRef) return null;
    const refKey = toPathCompareKey(cleanRef);
    const treatAsDir = isDirectoryAnchor(rawRef, cleanRef);
    if (!treatAsDir) {
      if (allChangedMap.has(refKey)) {
        return { path: cleanRef, kind: 'file', changedCount: 1 };
      }
      return null;
    }
    const prefix = `${refKey}/`;
    let count = 0;
    for (const item of nonTestChangedKeys) {
      if (item.key.startsWith(prefix)) count += 1;
    }
    if (count >= DIR_ANCHOR_MIN_CHANGED_FILES) {
      return { path: cleanRef, kind: 'dir', changedCount: count };
    }
    return null;
  };

  // 1. 地图语义区锚点触达检测（仅扫语义区，避开自动事实区顶层目录表）
  const touchedAnchoredPaths = [];
  const seenAnchorKeys = new Set();
  const semanticBody = extractSemanticBody(mapText);
  if (semanticBody) {
    for (const ref of extractRepoReferencedPaths(semanticBody, { preserveDirSlash: true })) {
      const hit = matchAnchorPath(ref);
      if (!hit) continue;
      const key = toPathCompareKey(hit.path);
      if (seenAnchorKeys.has(key)) continue;
      seenAnchorKeys.add(key);
      touchedAnchoredPaths.push({ ...hit, source: 'project_map' });
      if (touchedAnchoredPaths.length >= MAX_TOUCHED_ANCHORS) break;
    }
  }

  // 2. 按最具体业务模块聚合非测试源码变动热度
  const sortedModulePrefixes = (snapshot.moduleDirs || [])
    .filter((m) => !TEST_OR_NON_RUNTIME_PATH_RE.test(`${m}/`))
    .map((m) => ({ mod: m, prefix: `${toPathCompareKey(m)}/` }))
    .sort((a, b) => b.prefix.length - a.prefix.length || a.mod.localeCompare(b.mod));

  const moduleAgg = new Map();
  for (const item of nonTestChangedKeys) {
    let bucket = '';
    for (const mp of sortedModulePrefixes) {
      if (item.key.startsWith(mp.prefix)) {
        bucket = mp.mod;
        break;
      }
    }
    if (!bucket) {
      const firstSeg = item.rel.split('/')[0];
      bucket = firstSeg && item.rel.includes('/') ? firstSeg : '(root)';
    }
    if (!moduleAgg.has(bucket)) {
      moduleAgg.set(bucket, { module: bucket, changedFiles: 0, addedFiles: [], sampleFiles: [] });
    }
    const rec = moduleAgg.get(bucket);
    rec.changedFiles += 1;
    if (addedFileKeys.has(item.key) && rec.addedFiles.length < 6) rec.addedFiles.push(item.rel);
    if (rec.sampleFiles.length < 6) rec.sampleFiles.push(item.rel);
  }
  const changedModulesSummary = Array.from(moduleAgg.values())
    .sort((a, b) => b.changedFiles - a.changedFiles || a.module.localeCompare(b.module))
    .slice(0, MAX_CHANGED_MODULES);
  const hotModules = changedModulesSummary.filter(
    (m) => m.changedFiles >= HOT_MODULE_MIN_CHANGED_FILES || m.addedFiles.length >= HOT_MODULE_MIN_ADDED_FILES
  );

  // 3. L2 现行文档单边漂移提示（文档未动，但其引用的源码文件或模块发生实质变动）
  const changedDocKeys = new Set((changedDocs || []).map((p) => toPathCompareKey(p)));
  const staleDocsHints = [];
  for (const f of (l2Files || []).slice(0, 80)) {
    if (staleDocsHints.length >= MAX_STALE_DOCS) break;
    if (!f?.relPath || !f?.filePath || changedDocKeys.has(toPathCompareKey(f.relPath))) continue;
    if (!existsSync(f.filePath)) continue;
    try {
      const st = statSync(f.filePath);
      if (!st.isFile() || st.size > 256 * 1024) continue;
      const refs = extractRepoReferencedPaths(readFileSync(f.filePath, 'utf8'), { preserveDirSlash: true });
      const hits = [];
      const seenDocHitKeys = new Set();
      for (const ref of refs) {
        const cleanRef = normalizeSlashes(ref).replace(/^\/+/, '').replace(/\/+$/, '');
        if (!cleanRef) continue;
        const treatAsDir = isDirectoryAnchor(ref, cleanRef);
        if (!treatAsDir && !isNonTestSubstantiveSourceFile(cleanRef)) continue;
        const hit = matchAnchorPath(ref);
        if (hit) {
          const hitKey = toPathCompareKey(hit.path);
          if (!seenDocHitKeys.has(hitKey)) {
            seenDocHitKeys.add(hitKey);
            hits.push(hit.path);
          }
        }
        if (hits.length >= 6) break;
      }
      if (hits.length > 0) {
        staleDocsHints.push({ doc: f.relPath, touchedPaths: hits });
      }
    } catch { /* ignore */ }
  }

  // 4. 最近提交摘要（脱敏后提供给复核阶段快速判别业务变化）
  const recentCommits = collectRecentCommitsSummary(
    snapshot.workspaceRoot,
    lastSyncedCommit,
    snapshot.git?.head || '',
    gitDiffUsed
  );

  const semanticReviewHints = [];
  if (touchedAnchoredPaths.length > 0) {
    semanticReviewHints.push(`地图语义锚点已变动 ${touchedAnchoredPaths.length} 处`);
  }
  if (hotModules.length > 0) {
    const topStr = hotModules.slice(0, 3).map((m) => `${m.module}:${m.changedFiles}文件`).join('、');
    semanticReviewHints.push(`高热业务模块非测试源码变动 ${hotModules.length} 个（${topStr}）`);
  }
  if (staleDocsHints.length > 0) {
    semanticReviewHints.push(`L2 文档疑似单边过期 ${staleDocsHints.length} 篇`);
  }

  return {
    touchedAnchoredPaths,
    changedModulesSummary,
    staleDocsHints,
    recentCommits,
    semanticReviewHints,
    needsSemanticReview: semanticReviewHints.length > 0
  };
}

function renderDefaultSemanticBlock(snapshot) {
  const discovery = buildCapabilityDiscoveryHints(snapshot);
  const moduleHint = discovery.candidateModules.length > 0
    ? `候选业务模块：${discovery.candidateModules.slice(0, 6).join('、')}`
    : '按真实业务域归纳 3–5 个核心锚点文件与职责';
  return [
    PROJECT_MAP_SEMANTIC_START,
    '## 架构语义区（仅写低漂移业务路由与已实证约束；严禁抄录具体函数名、行号或临时进度）',
    '',
    '### 项目定位与主链路',
    `- （待补充：用 1–2 句话说明 ${snapshot.name} 的核心业务定位；首条将作为开局 L1 极薄索引摘要）`,
    '',
    '### 业务能力路由',
    `- **（待补充核心业务主题，${moduleHint}）**：（待补充：入口/界面 \`路径\`（职责） -> 核心逻辑 \`路径\`（职责） -> 存储/外部边界 \`路径\`（职责）；关联 L2 文档）`,
    '',
    '### 规则未覆盖的工程边界与已实证红线',
    '- （待补充：仅补足已有规则未覆盖的关键目录边界与经源码核实的跨模块/数据/并发硬约束，无源码证据的推断不写）',
    PROJECT_MAP_SEMANTIC_END
  ].join('\n');
}

/**
 * 合并刷新项目地图：只更新自动事实区，严格原样保留语义区与其他手写段落
 */
export function mergeProjectMapContent(existingText, autoBlock, snapshot) {
  const raw = String(existingText || '').replace(/^\uFEFF/, '');
  if (!raw.trim()) {
    return [
      `# ${snapshot.name} 项目宏观地图`,
      '',
      autoBlock,
      '',
      renderDefaultSemanticBlock(snapshot),
      ''
    ].join('\n');
  }
  const startIdx = raw.indexOf(PROJECT_MAP_AUTO_START);
  const endIdx = raw.indexOf(PROJECT_MAP_AUTO_END);
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = raw.slice(0, startIdx);
    const after = raw.slice(endIdx + PROJECT_MAP_AUTO_END.length);
    return `${before}${autoBlock}${after}`;
  }
  // 已有无锚点手写内容：把自动区插入标题下方或顶部，原文 100% 保留
  return `${autoBlock}\n\n${raw.trimStart()}`;
}

export function hasUnfilledSemanticPlaceholder(mapText) {
  return /（待补充/.test(String(mapText || ''));
}

export function readProjectSyncWatermark(workspaceRoot, opts = {}) {
  try {
    const wmPath = getProjectSyncWatermarkPath(workspaceRoot, opts);
    if (!wmPath || !existsSync(wmPath)) return null;
    const raw = readFileSyncWithRetry(wmPath, { maxRetries: 0 });
    if (!raw) return null;
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function writeProjectSyncWatermark(workspaceRoot, snapshot, opts = {}) {
  const wmPath = getProjectSyncWatermarkPath(workspaceRoot, opts);
  if (!wmPath) return { ok: false, code: 'INVALID_WORKSPACE' };
  const mapPath = opts.localOnly
    ? getPrivateProjectMapPath(workspaceRoot, opts)
    : getRepoTiangongPath(snapshot.workspaceRoot, 'projectMap');
  const mapText = mapPath && existsSync(mapPath) ? readFileSync(mapPath, 'utf8') : '';
  const payload = {
    version: PROJECT_SYNC_SCHEMA_VERSION,
    workspaceHash: snapshot.wsHash,
    lastSyncedCommit: snapshot.git?.head || '',
    syncedAtMs: Number(opts.now || Date.now()),
    localOnly: Boolean(opts.localOnly),
    semanticPending: hasUnfilledSemanticPlaceholder(mapText),
    topDirs: snapshot.topDirs.map((d) => d.name),
    moduleDirs: Array.isArray(snapshot.moduleDirs) ? snapshot.moduleDirs : [],
    manifestHashes: snapshot.manifestHashes || {},
    referencedPaths: extractRepoReferencedPaths(mapText)
  };
  atomicWriteFileSync(wmPath, `${JSON.stringify(payload, null, 2)}\n`);
  return { ok: true, path: wmPath, watermark: payload };
}

function readValidatedSharedPolicyObject(normRoot) {
  const policyPath = getRepoTiangongPath(normRoot, 'policy');
  if (!existsSync(policyPath)) return { ok: true, policyPath, obj: {} };
  try {
    const raw = readFileSync(policyPath, 'utf8');
    if (raw.charCodeAt(0) === 0xfeff) {
      return { ok: false, code: 'BOM_UNSUPPORTED', message: '.tiangong/policy.json 含有 BOM，请先转为 UTF-8 无 BOM' };
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, code: 'INVALID_POLICY', message: '.tiangong/policy.json 不是有效 JSON 对象' };
    }
    return { ok: true, policyPath, obj: parsed };
  } catch (err) {
    return { ok: false, code: 'INVALID_POLICY', message: `.tiangong/policy.json 解析失败：${String(err?.message || err)}` };
  }
}

function mergeSharedPolicyProjectDocs(normRoot, sourcesToAdd) {
  const validated = readValidatedSharedPolicyObject(normRoot);
  if (!validated.ok) return validated;
  const { policyPath, obj } = validated;
  const existingSection = obj.projectDocs && typeof obj.projectDocs === 'object' && !Array.isArray(obj.projectDocs)
    ? obj.projectDocs
    : {};
  const existingSources = Array.isArray(existingSection.sources) ? existingSection.sources : [];
  const seen = new Set(existingSources.map((s) => normalizeSlashes(typeof s === 'string' ? s : s?.path || '').toLowerCase()).filter(Boolean));
  const merged = [...existingSources];
  let addedCount = 0;
  for (const s of sourcesToAdd) {
    const key = normalizeSlashes(s.path).toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push({
      path: s.path,
      mode: s.mode || 'auto',
      ...(Array.isArray(s.exclude) && s.exclude.length > 0 ? { exclude: s.exclude } : {})
    });
    addedCount += 1;
  }
  const nextObj = {
    ...(obj.version === undefined ? { version: 1 } : {}),
    ...obj,
    projectDocs: {
      ...existingSection,
      enabled: existingSection.enabled !== false,
      sources: merged
    }
  };
  atomicWriteFileSync(policyPath, `${JSON.stringify(nextObj, null, 2)}\n`);
  return { ok: true, path: policyPath, addedCount, totalSources: merged.length };
}

function ensureAgentsMapLink(normRoot) {
  const rootAgents = join(normRoot, 'AGENTS.md');
  const dotAgents = join(normRoot, '.agents', 'AGENTS.md');
  let agentsPath = '';
  let linkTarget = REPO_REL.projectMap;
  if (existsSync(rootAgents)) {
    agentsPath = rootAgents;
  } else if (existsSync(dotAgents)) {
    agentsPath = dotAgents;
    linkTarget = `../${REPO_REL.projectMap}`;
  } else {
    return { updated: false, reason: 'no_agents_md' };
  }
  const raw = readFileSync(agentsPath, 'utf8');
  if (raw.includes(REPO_REL.projectMap)) return { updated: false, reason: 'already_linked' };
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const suffix = `${raw.endsWith('\n') ? '' : eol}${eol}@[项目宏观地图](${linkTarget})${eol}`;
  atomicWriteFileSync(agentsPath, `${raw}${suffix}`);
  return { updated: true, path: agentsPath };
}

/**
 * 新 / 旧项目统一建档（init）：默认预览，传入 apply: true 时写入 L2 配置、回刷新快照后的地图与私有初始水位线
 */
export function runProjectInit(workspaceRoot, opts = {}) {
  const snapshot = inspectProjectStructure(workspaceRoot, opts);
  if (!snapshot.ok) return snapshot;

  const apply = Boolean(opts.apply);
  const watermark = readProjectSyncWatermark(snapshot.workspaceRoot, opts);
  const sharedMapPath = getRepoTiangongPath(snapshot.workspaceRoot, 'projectMap');
  const privateMapPath = getPrivateProjectMapPath(snapshot.workspaceRoot, opts);
  const sharedMapExists = Boolean(sharedMapPath && existsSync(sharedMapPath));
  const privateMapExists = Boolean(privateMapPath && existsSync(privateMapPath));
  // 未显式指定 localOnly 时，若仅存在私有地图（例如已按 --local-only 建档）则在预览及已锁定私有水位/忽略仓下沿用私有作用域
  const autoPrivateExisting = opts.localOnly === undefined
    && !sharedMapExists
    && privateMapExists
    && (Boolean(watermark?.localOnly) || (snapshot.git?.ignoredPaths || []).length > 0 || !apply);
  const localOnly = opts.localOnly !== undefined ? Boolean(opts.localOnly) : autoPrivateExisting;
  const linkAgents = Boolean(opts.linkAgents);
  const targetMapPath = localOnly ? privateMapPath : sharedMapPath;
  const existingMap = targetMapPath && existsSync(targetMapPath) ? readFileSync(targetMapPath, 'utf8') : '';
  const previewAutoBlock = renderProjectMapAutoBlock(snapshot, { localOnly });
  const previewMapContent = mergeProjectMapContent(existingMap, previewAutoBlock, snapshot);

  // 尚未在当前落盘作用域（共享或私有）挂载但扫描发现的高价值现行文档源
  const targetOrigin = localOnly ? 'private' : 'shared';
  const configuredKeys = new Set(
    snapshot.projectDocs.configuredSources
      .filter((s) => s.origin === targetOrigin)
      .map((s) => s.path.toLowerCase())
  );
  const newSourcesToMount = snapshot.projectDocs.recommendedSources
    .filter((s) => !configuredKeys.has(s.path.toLowerCase()))
    .map(({ path: p, mode, exclude }) => ({ path: p, mode, exclude }));

  const ignoredByGit = localOnly ? [] : (snapshot.git?.ignoredPaths || []);
  const brokenCandidateDocs = snapshot.projectDocs.recommendedSources
    .flatMap((s) => s.brokenSampleDocs || [])
    .slice(0, 15);
  const recommendedMode = (!localOnly && ignoredByGit.length > 0)
    ? 'local_only'
    : (localOnly ? 'local_only' : 'shared');
  const confirmReasons = [];
  if (brokenCandidateDocs.length > 0) confirmReasons.push('candidate_docs_broken_links');
  if (linkAgents) confirmReasons.push('explicit_agents_link');
  const semanticNeedsFill = hasUnfilledSemanticPlaceholder(previewMapContent);
  const alreadyInitialized = Boolean(existingMap && !semanticNeedsFill);
  const baseDiscovery = buildCapabilityDiscoveryHints(snapshot);
  const capabilityDiscovery = {
    ...baseDiscovery,
    recommendedAction: alreadyInitialized ? 'prefer_kb_sync' : baseDiscovery.strategy
  };

  const plan = {
    projectKind: snapshot.projectKind,
    localOnly,
    recommendedMode,
    autoApplySafe: confirmReasons.length === 0,
    confirmReasons,
    l1DeliveryMode: 'session_start_anchor',
    mapTarget: localOnly ? 'private:project-map.md' : REPO_REL.projectMap,
    mapAction: existingMap ? 'refresh_auto_preserve_semantic' : 'create_map',
    alreadyInitialized,
    semanticNeedsFill,
    capabilityDiscovery,
    newDocSourcesToMount: newSourcesToMount,
    brokenCandidateDocs,
    existingProjectMemoriesCount: snapshot.existingProjectMemoriesCount || 0,
    existingRuleOverlap: snapshot.existingRuleOverlap,
    ignoredByGit,
    recommendLocalOnly: !localOnly && ignoredByGit.length > 0,
    // L1 地图已由天工 SessionStart 自动按需索引送达，默认不再推荐用 @[...] 硬展开进 AGENTS.md（防复读与缓存抖动）
    suggestAgentsLink: false,
    suggestCodegraphInit: !snapshot.codegraph.indexed && snapshot.codegraph.recommended
  };

  if (!apply) {
    return { ok: true, applied: false, snapshot, plan };
  }

  // 共享模式写入前先校验 .tiangong/policy.json 合法性，防止先写地图后解析报错产生半写状态
  if (!localOnly && newSourcesToMount.length > 0) {
    const precheck = readValidatedSharedPolicyObject(snapshot.workspaceRoot);
    if (!precheck.ok) return precheck;
  }

  let docsConfigResult = { ok: true, addedCount: 0 };
  if (newSourcesToMount.length > 0) {
    if (localOnly) {
      const prev = readPrivateProjectDocsConfig(snapshot.workspaceRoot, opts);
      const seen = new Set((prev.sources || []).map((s) => normalizeSlashes(typeof s === 'string' ? s : s?.path || '').toLowerCase()));
      const merged = [...(prev.sources || [])];
      let addedCount = 0;
      for (const s of newSourcesToMount) {
        if (seen.has(s.path.toLowerCase())) continue;
        merged.push(s);
        addedCount += 1;
      }
      const w = writePrivateProjectDocsConfig(snapshot.workspaceRoot, { enabled: true, sources: merged }, opts);
      docsConfigResult = { ok: w.ok, addedCount, totalSources: merged.length };
    } else {
      docsConfigResult = mergeSharedPolicyProjectDocs(snapshot.workspaceRoot, newSourcesToMount);
    }
    if (!docsConfigResult.ok) return docsConfigResult;
  }

  // 先落盘 L2 配置后再刷新快照渲染自动区并写入地图，最后再按需追加 AGENTS.md 链接，避免写地图失败留下半写规则链接
  const refreshedSnapshot = inspectProjectStructure(snapshot.workspaceRoot, opts);
  const finalSnapshot = refreshedSnapshot.ok ? refreshedSnapshot : snapshot;
  const finalAutoBlock = renderProjectMapAutoBlock(finalSnapshot, { localOnly });
  const finalMapContent = mergeProjectMapContent(existingMap, finalAutoBlock, finalSnapshot);
  atomicWriteFileSync(targetMapPath, finalMapContent);

  const agentsLinkResult = (!localOnly && linkAgents)
    ? ensureAgentsMapLink(snapshot.workspaceRoot)
    : { updated: false, reason: linkAgents ? 'local_only' : 'not_requested' };

  const wmRes = writeProjectSyncWatermark(snapshot.workspaceRoot, finalSnapshot, {
    ...opts,
    localOnly
  });
  const l2Index = loadProjectDocsIndex(snapshot.workspaceRoot, { ...opts, noCache: true });

  return {
    ok: true,
    applied: true,
    snapshot: finalSnapshot,
    plan: {
      ...plan,
      semanticNeedsFill: hasUnfilledSemanticPlaceholder(finalMapContent)
    },
    appliedDetails: {
      mapWritten: true,
      localOnly,
      docsConfig: docsConfigResult,
      agentsLink: agentsLinkResult,
      watermarkSaved: wmRes.ok,
      l2IndexedFiles: l2Index.stats?.fileCount || 0,
      l2IndexedSections: l2Index.stats?.sectionCount || 0
    }
  };
}

/**
 * 基于私有 Git 水位线计算结构漂移、路径死链并按需刷新自动区与 L2 索引（sync）
 */
export function runProjectSync(workspaceRoot, opts = {}) {
  const snapshot = inspectProjectStructure(workspaceRoot, opts);
  if (!snapshot.ok) return snapshot;

  const watermark = readProjectSyncWatermark(snapshot.workspaceRoot, opts);
  const localOnly = opts.localOnly !== undefined ? Boolean(opts.localOnly) : Boolean(watermark?.localOnly);
  const mapPath = localOnly
    ? getPrivateProjectMapPath(snapshot.workspaceRoot, opts)
    : getRepoTiangongPath(snapshot.workspaceRoot, 'projectMap');
  const mapExists = Boolean(mapPath && existsSync(mapPath));
  const mapText = mapExists ? readFileSync(mapPath, 'utf8') : '';

  // 1. Git 提交增量漂移（关闭 quotepath 防止中文路径被转义加引号；检测 rebase/force-push 导致的水位不可达）
  let commitsSinceSync = 0;
  let gitChanges = { added: [], modified: [], deleted: [], renamed: [] };
  let gitDiffUsed = false;
  let watermarkUnreachable = false;
  if (snapshot.git.isRepo && watermark?.lastSyncedCommit && watermark.lastSyncedCommit !== snapshot.git.head) {
    const verifyRes = runGitSafe(snapshot.workspaceRoot, ['rev-parse', '--verify', `${watermark.lastSyncedCommit}^{commit}`]);
    if (!verifyRes.ok) {
      watermarkUnreachable = true;
    } else {
      const cntRes = runGitSafe(snapshot.workspaceRoot, ['rev-list', '--count', `${watermark.lastSyncedCommit}..HEAD`]);
      if (cntRes.ok) commitsSinceSync = Math.trunc(Number(cntRes.stdout) || 0);
      const diffRes = runGitSafe(snapshot.workspaceRoot, ['-c', 'core.quotepath=false', 'diff', '--name-status', `${watermark.lastSyncedCommit}..HEAD`]);
      if (!diffRes.ok) {
        watermarkUnreachable = true;
      } else {
        gitDiffUsed = true;
        if (diffRes.stdout) {
          for (const line of diffRes.stdout.split(/\r?\n/)) {
            if (!line.trim()) continue;
            const parts = line.split('\t');
            const status = parts[0] || '';
            const p1 = normalizeSlashes(parts[1] || '');
            const p2 = normalizeSlashes(parts[2] || '');
            if (status.startsWith('R')) gitChanges.renamed.push({ from: p1, to: p2 });
            else if (status.startsWith('A')) gitChanges.added.push(p1);
            else if (status.startsWith('D')) gitChanges.deleted.push(p1);
            else if (status.startsWith('M')) gitChanges.modified.push(p1);
          }
        }
      }
    }
  }

  // 1b. 工作区未提交变更探测（保留前导状态空格、不传 -uall 防大仓阻塞，支持提交前即跑 /kb-sync 同步）
  const uncommittedChanges = [];
  if (snapshot.git.isRepo) {
    const stRes = runGitSafe(snapshot.workspaceRoot, ['-c', 'core.quotepath=false', 'status', '--porcelain'], { trim: false });
    if (stRes.ok && stRes.stdout) {
      for (const line of stRes.stdout.split(/\r?\n/)) {
        if (!line || line.length < 4) continue;
        const rawCode = line.slice(0, 2);
        const code = rawCode.trim();
        let filePart = line.slice(3).trim();
        if ((rawCode.includes('R') || rawCode.includes('C')) && filePart.includes(' -> ')) {
          filePart = filePart.split(' -> ').pop().trim();
        }
        filePart = normalizeSlashes(unquoteGitPath(filePart));
        if (filePart) uncommittedChanges.push({ status: code, path: filePart });
      }
    }
  }

  // 2. 顶层目录、二级业务模块目录与构建清单指纹对比（超大仓文件列表截断时不误判未出现目录为已移除）
  const fileListTruncated = Boolean(snapshot.git?.fileListTruncated);
  const prevDirs = new Set(Array.isArray(watermark?.topDirs) ? watermark.topDirs : []);
  const curDirs = new Set(snapshot.topDirs.map((d) => d.name));
  const addedTopDirs = watermark ? snapshot.topDirs.map((d) => d.name).filter((d) => !prevDirs.has(d)) : [];
  const removedTopDirs = (watermark && !fileListTruncated) ? Array.from(prevDirs).filter((d) => !curDirs.has(d)) : [];

  const hasPrevModuleDirs = Array.isArray(watermark?.moduleDirs);
  const prevModDirs = new Set(hasPrevModuleDirs ? watermark.moduleDirs : []);
  const curModDirs = new Set(snapshot.moduleDirs || []);
  const addedModuleDirs = hasPrevModuleDirs ? (snapshot.moduleDirs || []).filter((d) => !prevModDirs.has(d)) : [];
  const removedModuleDirs = (hasPrevModuleDirs && !fileListTruncated) ? Array.from(prevModDirs).filter((d) => !curModDirs.has(d)) : [];

  const prevManifests = watermark?.manifestHashes || {};
  const curManifests = snapshot.manifestHashes || {};
  const changedManifests = [];
  for (const key of new Set([...Object.keys(prevManifests), ...Object.keys(curManifests)])) {
    if (watermark && prevManifests[key] !== curManifests[key]) changedManifests.push(key);
  }

  // 3. 四方路径死链核查（项目地图 + 顶层规则文件 + 已挂载 L2 文档 + 当前项目活跃记忆）与失效 L2 源
  const deadLinkIgnore = readPolicyDeadLinkIgnore(snapshot.workspaceRoot);
  const brokenPathsByFile = [];
  const checkFileBroken = (rel, abs, { markdownLinksOnly = false } = {}) => {
    if (!existsSync(abs)) return;
    try {
      const st = statSync(abs);
      if (!st.isFile() || st.size > 256 * 1024) return;
      const broken = findBrokenRepoPaths(snapshot.workspaceRoot, readFileSync(abs, 'utf8'), {
        markdownLinksOnly,
        ignorePatterns: deadLinkIgnore
      });
      if (broken.length > 0) brokenPathsByFile.push({ file: rel, brokenPaths: broken });
    } catch { /* ignore */ }
  };
  if (mapExists) checkFileBroken(localOnly ? 'private:project-map.md' : REPO_REL.projectMap, mapPath);
  for (const r of snapshot.ruleFiles) {
    // README.md 面向外部使用者，常含目标项目示例路径反引号，仅校验显式 Markdown 相对链接避免误报
    checkFileBroken(r.rel, join(snapshot.workspaceRoot, r.rel), {
      markdownLinksOnly: r.rel.toLowerCase() === 'readme.md'
    });
  }
  const l2Before = discoverProjectDocFiles(snapshot.workspaceRoot, opts);
  for (const f of l2Before.files.slice(0, 80)) {
    checkFileBroken(f.relPath, f.filePath);
  }
  const missingDocSources = snapshot.projectDocs.configuredSources
    .filter((s) => !s.exists)
    .map((s) => ({ path: s.path, origin: s.origin }));
  const wsCtxForMem = resolveWorkspaceCtx(snapshot.workspaceRoot);
  const brokenMemoryAnchors = wsCtxForMem
    ? collectProjectMemoryStatsAndBrokenAnchors(wsCtxForMem, opts, { checkBroken: true }).brokenAnchors
    : [];

  // 4. 变更文档汇总（合并已提交与未提交 .md 变更）
  const changedDocs = [
    ...gitChanges.added,
    ...gitChanges.modified,
    ...gitChanges.deleted,
    ...gitChanges.renamed.map((r) => r.to),
    ...uncommittedChanges.map((u) => u.path)
  ].filter((p) => /\.md$/i.test(p));

  const semanticPlaceholder = mapExists && hasUnfilledSemanticPlaceholder(mapText);
  const semanticUpdateReasons = [];
  if (!mapExists) semanticUpdateReasons.push('尚未建档（缺少项目地图）');
  if (semanticPlaceholder) semanticUpdateReasons.push('地图语义区仍含「待补充」占位符');
  if (watermarkUnreachable) semanticUpdateReasons.push('旧 Git 水位提交已不可达');
  if (addedTopDirs.length > 0 || removedTopDirs.length > 0) {
    semanticUpdateReasons.push(`顶层目录变动（+${addedTopDirs.length}/-${removedTopDirs.length}）`);
  }
  if (addedModuleDirs.length > 0 || removedModuleDirs.length > 0) {
    semanticUpdateReasons.push(`业务模块目录变动（+${addedModuleDirs.length}/-${removedModuleDirs.length}）`);
  }
  if (changedManifests.length > 0) semanticUpdateReasons.push(`构建清单变动 ${changedManifests.length} 处`);
  if (brokenPathsByFile.length > 0) semanticUpdateReasons.push(`文档路径死链 ${brokenPathsByFile.length} 处`);
  if (brokenMemoryAnchors.length > 0) semanticUpdateReasons.push(`项目记忆路径死链 ${brokenMemoryAnchors.length} 条`);
  if (missingDocSources.length > 0) semanticUpdateReasons.push(`失效 L2 文档源 ${missingDocSources.length} 个`);
  const needsSemanticUpdate = semanticUpdateReasons.length > 0;

  // 4b. 业务语义复核软线索（不改变硬漂移 needsSemanticUpdate，精准捕捉原目录内的大改、锚点变动与 L2 单边过期）
  const reviewSignals = collectSyncSemanticReviewSignals(snapshot, {
    mapText,
    l2Files: l2Before.files || [],
    gitChanges,
    uncommittedChanges,
    changedDocs,
    lastSyncedCommit: watermark?.lastSyncedCommit || '',
    gitDiffUsed
  });

  // 5. 按需刷新自动事实区与 L2 缓存（未建档时拒绝空推进水位线）
  let autoRefreshed = false;
  if (opts.refreshAuto && mapExists) {
    const autoBlock = renderProjectMapAutoBlock(snapshot, { localOnly });
    const updated = mergeProjectMapContent(mapText, autoBlock, snapshot);
    if (updated !== mapText) {
      atomicWriteFileSync(mapPath, updated);
      autoRefreshed = true;
    }
  }
  const l2Index = loadProjectDocsIndex(snapshot.workspaceRoot, { ...opts, noCache: Boolean(opts.refreshAuto) });

  const initialized = Boolean(watermark || mapExists);
  let watermarkAdvanced = false;
  let watermarkBlockedReason = '';
  if (opts.advanceWatermark) {
    if (!initialized) {
      watermarkBlockedReason = 'not_initialized';
    } else {
      const wmRes = writeProjectSyncWatermark(snapshot.workspaceRoot, snapshot, { ...opts, localOnly });
      watermarkAdvanced = wmRes.ok;
    }
  }

  return {
    ok: true,
    workspaceRoot: snapshot.workspaceRoot,
    wsHash: snapshot.wsHash,
    localOnly,
    initialized,
    mapExists,
    lastSyncedCommit: watermark?.lastSyncedCommit || '',
    currentCommit: snapshot.git.head || '',
    commitsSinceSync,
    gitDiffUsed,
    drift: {
      watermarkUnreachable,
      fileListTruncated,
      addedTopDirs,
      removedTopDirs,
      addedModuleDirs,
      removedModuleDirs,
      changedManifests,
      changedDocs: Array.from(new Set(changedDocs)).slice(0, 40),
      uncommittedChanges: uncommittedChanges.slice(0, 40),
      deletedFilesCount: gitChanges.deleted.length,
      renamedFilesCount: gitChanges.renamed.length,
      brokenPathsByFile,
      brokenMemoryAnchors: brokenMemoryAnchors.slice(0, 20),
      missingDocSources,
      semanticPlaceholder,
      semanticUpdateReasons,
      needsSemanticUpdate,
      touchedAnchoredPaths: reviewSignals.touchedAnchoredPaths,
      changedModulesSummary: reviewSignals.changedModulesSummary,
      staleDocsHints: reviewSignals.staleDocsHints,
      recentCommits: reviewSignals.recentCommits,
      semanticReviewHints: reviewSignals.semanticReviewHints,
      needsSemanticReview: reviewSignals.needsSemanticReview
    },
    l2Docs: {
      fileCount: l2Index.stats?.fileCount || 0,
      sectionCount: l2Index.stats?.sectionCount || 0,
      fromCache: Boolean(l2Index.fromCache)
    },
    codegraph: snapshot.codegraph,
    actions: {
      autoRefreshed,
      watermarkAdvanced,
      ...(watermarkBlockedReason ? { watermarkBlockedReason } : {})
    }
  };
}

/**
 * 格式化 init / sync 结果为可读中文摘要
 */
export function formatProjectOpsText(mode, res) {
  if (!res?.ok) return `执行失败：${res?.message || res?.code || '未知错误'}`;
  if (mode === 'init') {
    const lines = [
      `【天工项目建档（${res.applied ? '已落盘' : '预览'}）】${res.snapshot.name}（${res.plan.projectKind === 'new' ? '新项目' : '旧项目接管'}）`,
      `- 存放模式：${res.plan.localOnly ? '纯本机私有（--local-only，零改动仓库）' : '共享与私有分离（地图与文档源入仓，水位线与缓存放本机）'}`,
      `- 项目地图：${res.plan.mapTarget}（${res.plan.mapAction === 'create_map' ? '新建' : '刷新自动区并保留语义区'}）`,
      `- L1 生效通道：天工 SessionStart 自动投递极薄索引（零改 AGENTS.md、零缓存抖动，共享与 --local-only 均生效）`,
      `- 推荐挂入 L2 文档源：${res.plan.newDocSourcesToMount.length > 0 ? res.plan.newDocSourcesToMount.map((s) => `${s.path}${s.exclude?.length ? `(排除 ${s.exclude.length} 归档目录)` : ''}`).join(', ') : '无新增（已全部挂载或暂无 docs）'}`,
      `- 本项目存量活跃记忆：${res.plan.existingProjectMemoriesCount || 0} 条（填写语义区时严禁复述已有记忆）`,
      `- 业务域实证建议：${res.plan.alreadyInitialized
        ? `本项目已完成建档（语义区已填实），日常增量更新请优先使用 /kb-sync；仅当明确需要全量重审业务路由时再${res.plan.capabilityDiscovery?.strategy === 'subagent_domain_dive' ? `按模块域派 1–2 个只读 research 子代理下钻（命中 ${res.plan.capabilityDiscovery.nonTestModuleCount} 个业务模块）` : '直接核实关键入口与 CodeGraph'}`
        : (res.plan.capabilityDiscovery?.strategy === 'subagent_domain_dive' ? `建议按模块域派 1–2 个只读 research 子代理下钻摸底（命中 ${res.plan.capabilityDiscovery.nonTestModuleCount} 个业务模块）` : '直接核实关键入口与 CodeGraph')}`,
      `- 默认直通状态：${res.plan.autoApplySafe ? `可直接免确认落盘（推荐模式：${res.plan.recommendedMode === 'local_only' ? '--local-only' : '共享模式'}）` : `存在需确认项（${res.plan.confirmReasons.join(', ')}）`}`,
      `- CodeGraph（L3）：${res.snapshot.codegraph.indexed ? '已索引' : (res.plan.suggestCodegraphInit ? '未索引，建议按需执行 codegraph init' : '无需强制建立')}`
    ];
    if (res.plan.existingRuleOverlap?.hasSubstantialRules) {
      const ruleList = res.plan.existingRuleOverlap.files
        .map((r) => `${r.rel} (${(r.bytes / 1024).toFixed(1)} KB)`)
        .join('、');
      lines.push(`- 存量规则重叠提醒：已存在 ${ruleList}；默认走轻薄导航模式（地图不复述原规则）${res.plan.existingRuleOverlap.suggestOptionalSlimming ? '，可选由用户批复拆分瘦身' : ''}`);
    }
    if (res.plan.ignoredByGit?.length > 0) {
      lines.push(`- 提示：${res.plan.ignoredByGit.join(', ')} 当前被 .gitignore 忽略；建议直接使用 --local-only 纯本机私有模式（尊重原仓忽略纪律且 L1/L2 同样生效）`);
    }
    if (res.plan.brokenCandidateDocs?.length > 0) {
      lines.push(`- 候选现行文档含死链（${res.plan.brokenCandidateDocs.length} 篇，挂 L2 前建议先修复或排除）：`);
      for (const bd of res.plan.brokenCandidateDocs.slice(0, 6)) {
        lines.push(`  • ${bd.file}：${bd.brokenPaths.join(', ')}`);
      }
    }
    if (!res.applied && res.plan.suggestAgentsLink) {
      lines.push(`- 可选在 AGENTS.md 末尾添加引用：@[项目宏观地图](${REPO_REL.projectMap})`);
    }
    if (res.applied && res.appliedDetails) {
      if (res.appliedDetails.agentsLink?.updated) {
        lines.push(`- AGENTS 引用：已按显式参数挂载至 ${normalizeSlashes(res.appliedDetails.agentsLink.path || 'AGENTS.md')}`);
      }
      lines.push(`- L2 已索引：${res.appliedDetails.l2IndexedFiles} 篇 / ${res.appliedDetails.l2IndexedSections} 节；私有水位线：${res.appliedDetails.watermarkSaved ? '已写入' : '未写入'}`);
      if (res.plan.semanticNeedsFill) {
        lines.push('- 待办：语义区仍含「待补充」占位符，请填实精简低漂移语义区后再运行 sync --advance-watermark 锁定正式水位线');
      }
    }
    return lines.join('\n');
  }

  const d = res.drift;
  const reasonSummary = Array.isArray(d.semanticUpdateReasons) && d.semanticUpdateReasons.length > 0
    ? `（原因：${d.semanticUpdateReasons.join('、')}）`
    : '';
  const reviewHintSummary = Array.isArray(d.semanticReviewHints) && d.semanticReviewHints.length > 0
    ? `（${d.semanticReviewHints.join('、')}）`
    : '';
  const lines = [
    `【天工项目增量同步】${res.workspaceRoot}`,
    `- 状态：${res.initialized ? '已建档' : '未建档（请先运行 /kb-init）'}｜水位线：${res.lastSyncedCommit ? res.lastSyncedCommit.slice(0, 8) : '（无）'} -> ${res.currentCommit ? res.currentCommit.slice(0, 8) : '（非 Git）'}（间隔 ${res.commitsSinceSync} 次提交，工作区未提交 ${d.uncommittedChanges?.length || 0} 项）`,
    `- 结构漂移：顶层目录 +${d.addedTopDirs.length}/-${d.removedTopDirs.length}、二级模块 +${d.addedModuleDirs?.length || 0}/-${d.removedModuleDirs?.length || 0}、清单变动 ${d.changedManifests.length}、文档死链 ${d.brokenPathsByFile.length} 处、记忆死链 ${d.brokenMemoryAnchors?.length || 0} 条、失效 L2 源 ${d.missingDocSources?.length || 0} 个`,
    `- 语义修订需求：${d.needsSemanticUpdate ? `需要局部核对${reasonSummary}` : (d.needsSemanticReview ? `无硬结构漂移，但命中业务语义复核线索${reviewHintSummary}` : '零架构漂移与零死链，仅刷新自动区与水位线即可')}`,
    `- L2 文档索引：${res.l2Docs.fileCount} 篇 / ${res.l2Docs.sectionCount} 节；自动区已刷新：${res.actions.autoRefreshed ? '是' : '否'}；水位线已推进：${res.actions.watermarkAdvanced ? '是' : (res.actions.watermarkBlockedReason === 'not_initialized' ? '否（未建档已阻断）' : '否')}`
  ];
  if (d.fileListTruncated) lines.push(`  • 注意：仓库可见文件超过 ${MAX_GIT_LISTED_FILES} 上限已截断，已跳过目录移除判定以防误报`);
  if (d.addedTopDirs.length) lines.push(`  • 新增顶层目录：${d.addedTopDirs.join(', ')}`);
  if (d.removedTopDirs.length) lines.push(`  • 移除顶层目录：${d.removedTopDirs.join(', ')}`);
  if (d.addedModuleDirs?.length) lines.push(`  • 新增业务模块目录：${d.addedModuleDirs.slice(0, 12).join(', ')}`);
  if (d.removedModuleDirs?.length) lines.push(`  • 移除业务模块目录：${d.removedModuleDirs.slice(0, 12).join(', ')}`);
  if (d.changedManifests.length) lines.push(`  • 变更构建清单：${d.changedManifests.join(', ')}`);
  if (d.missingDocSources?.length) lines.push(`  • 失效 L2 文档源：${d.missingDocSources.map((s) => `${s.path}(${s.origin})`).join(', ')}`);
  for (const item of d.brokenPathsByFile.slice(0, 10)) {
    lines.push(`  • 文档死链 [${item.file}]：${item.brokenPaths.slice(0, 6).join(', ')}`);
  }
  for (const mem of (d.brokenMemoryAnchors || []).slice(0, 10)) {
    lines.push(`  • 记忆死链 [#${mem.id} ${mem.title}]：${mem.brokenPaths.join(', ')}`);
  }
  if (d.touchedAnchoredPaths?.length) {
    lines.push(`  • 语义锚点触达：${d.touchedAnchoredPaths.slice(0, 8).map((t) => `${t.path}${t.kind === 'dir' ? `(${t.changedCount}文件)` : ''}`).join(', ')}`);
  }
  const hotMods = (d.changedModulesSummary || []).filter((m) => m.changedFiles >= HOT_MODULE_MIN_CHANGED_FILES || m.addedFiles.length >= HOT_MODULE_MIN_ADDED_FILES);
  if (hotMods.length) {
    lines.push(`  • 高热业务模块：${hotMods.slice(0, 6).map((m) => `${m.module}(改${m.changedFiles}${m.addedFiles.length ? `/新${m.addedFiles.length}` : ''})`).join(', ')}`);
  }
  for (const stale of (d.staleDocsHints || []).slice(0, 6)) {
    lines.push(`  • L2 单边过期线索 [${stale.doc}]：关联源码变动 ${stale.touchedPaths.slice(0, 4).join(', ')}`);
  }
  if (d.recentCommits?.length && (d.needsSemanticUpdate || d.needsSemanticReview)) {
    lines.push(`  • 区间提交摘要（近 ${Math.min(d.recentCommits.length, 6)} 条）：${d.recentCommits.slice(0, 6).map((c) => `${c.hash} ${c.subject}`).join('；')}`);
  }
  return lines.join('\n');
}
