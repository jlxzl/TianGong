/**
 * 天工（TianGong）仓库级目录 <仓库>/.tiangong/ 契约与一次性迁移（方案 §2.2）
 * - 仓库共享经验 memory.json、仓库策略 policy.json、卫生规则 hygiene.json、审查清单 review-checklist.md、
 *   设计系统 design-system.md、蓝图 / 执行板 / 暂停状态、开发服务器配置 launch.json
 * - 天工首次在仓库运行时把 .claude/ 下的天工文件移到 .tiangong/：改动留在工作区由用户提交；
 *   源文件原本被 Git 忽略的，目标路径写入 .git/info/exclude，保持原有入库与忽略状态；写不进时记为待补写，下一轮补上
 * - 不越出仓库：.claude 或 .tiangong 是链接（含 Windows 目录联接）、真实路径不在仓库内时整体跳过；逐个文件再核对真实路径
 * - 遗留的冲突、跳过项被用户手工处理后，迁移记录随之更新
 * - .claude/launch.json 属于外部工具的配置，不移动，作为外部来源继续读取
 * - 零第三方依赖，全链路 Fail-Open
 */

import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry, withFileLockSync } from './atomic-fs.mjs';
import { mergeRepoMigrationStatus, readMigrationStatus, reconcileRepoMigrationRecord } from './migration-status.mjs';
import { parseCheckedJson, requireCredentialFree } from './checked-json.mjs';
import { redactCredentialText } from './privacy-redact.mjs';
import { decodeTextFile, decodeUtf8Text, textEol } from './text-file-encoding.mjs';
import { assertManagedFile, readManagedRecord, resolveTiangongHome, unsafeMemoryPath } from './tiangong-home.mjs';
import { normalizeWorkspaceRoot, workspaceHash as computeWorkspaceHash } from './workspace-key.mjs';

export const REPO_TIANGONG_DIRNAME = '.tiangong';

export const REPO_FILE_NAMES = Object.freeze({
  memory: 'memory.json',
  policy: 'policy.json',
  hygiene: 'hygiene.json',
  reviewChecklist: 'review-checklist.md',
  designSystem: 'design-system.md',
  projectMap: 'project-map.md',
  testTiers: 'test-tiers.json',
  blueprint: 'swarm-blueprint.json',
  taskBoard: 'task-board.md',
  board: 'execution-board.md',
  pauseCheckpoint: 'pause-checkpoint.md',
  launch: 'launch.json'
});

/**
 * 仓库相对路径（正斜杠）：如 REPO_REL.board === '.tiangong/execution-board.md'
 */
export const REPO_REL = Object.freeze(Object.fromEntries(
  Object.entries(REPO_FILE_NAMES).map(([key, name]) => [key, `${REPO_TIANGONG_DIRNAME}/${name}`])
));

/**
 * 蓝图、执行板与暂停状态等过程文件（脏树判定与写入范围校验时忽略）
 */
export const REPO_PROCESS_FILE_REL_PATHS = Object.freeze([
  REPO_REL.blueprint,
  REPO_REL.taskBoard,
  REPO_REL.board,
  REPO_REL.pauseCheckpoint
]);

/**
 * 旧位置（.claude/ 下的文件名）到新位置键名的迁移表；launch.json 不在表内
 */
export const LEGACY_REPO_FILE_MOVES = Object.freeze([
  Object.freeze({ legacy: 'tiangong-memory.json', key: 'memory' }),
  Object.freeze({ legacy: 'tiangong.json', key: 'policy' }),
  Object.freeze({ legacy: 'hygiene.json', key: 'hygiene' }),
  Object.freeze({ legacy: 'review-checklist.md', key: 'reviewChecklist' }),
  Object.freeze({ legacy: 'design-system.md', key: 'designSystem' }),
  Object.freeze({ legacy: 'swarm-blueprint.json', key: 'blueprint' }),
  Object.freeze({ legacy: 'execution-board.md', key: 'board' }),
  Object.freeze({ legacy: 'pause-checkpoint.md', key: 'pauseCheckpoint' })
]);

const LEGACY_DIRNAME = '.claude';
/**
 * 外部来源：其他工具（如 Claude Desktop）的开发服务器配置，只读继续读取
 */
export const EXTERNAL_LAUNCH_REL = `${LEGACY_DIRNAME}/launch.json`;
const MIGRATE_LOCK_NAME = '.migrate.lock';
const DOCS_CHECKLIST_REL = 'docs/review-checklist.md';
const MAX_POLICY_PEEK_BYTES = 64 * 1024;
const GIT_TIMEOUT_MS = 4000;
// 进程内：已确认无需迁移的仓库（键为根路径，值为检查戳）
const checkedRepos = new Map();
const MAX_CHECKED_REPOS = 256;
const MAX_PENDING_EXCLUDE_REPOS = 256;
// 因出错（被占用、权限）跳过的文件：检查戳没变时也每隔这么久重试一次
const ERROR_SKIP_RETRY_MS = 10 * 60 * 1000;
// 排除文件位置未知（git 子进程失败）时补写排除的最短间隔
const EXCLUDE_GIT_RETRY_MS = 60 * 1000;
const DEFAULT_EXCLUDE_COMMENT = '天工：.claude/ 迁移到 .tiangong/ 后保持原有忽略状态';

export function getRepoTiangongDir(workspaceRoot) {
  const root = String(workspaceRoot || '').trim();
  if (!root) return '';
  return join(resolve(root), REPO_TIANGONG_DIRNAME);
}

/**
 * 仓库内天工文件的绝对路径：key 取 REPO_FILE_NAMES 的键
 */
export function getRepoTiangongPath(workspaceRoot, key) {
  const dir = getRepoTiangongDir(workspaceRoot);
  const name = REPO_FILE_NAMES[key];
  return dir && name ? join(dir, name) : '';
}

/**
 * 外部来源 .claude/launch.json 的绝对路径（只读）
 */
export function getExternalLaunchJsonPath(workspaceRoot) {
  const root = String(workspaceRoot || '').trim();
  return root ? join(resolve(root), LEGACY_DIRNAME, 'launch.json') : '';
}

function isInside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

function readJsonSafe(filePath, maxBytes = MAX_POLICY_PEEK_BYTES) {
  try {
    assertManagedFile(dirname(dirname(filePath)), filePath);
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) return null;
    const buf = readFileSync(filePath);
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return null;
    const parsed = parseCheckedJson(decodeUtf8Text(buf));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 解析仓库审查清单路径：policy.json 的 reviewChecklist（仓库内相对 .md 路径）> .tiangong/review-checklist.md >
 * docs/review-checklist.md（已存在才返回）。{ path, rel, exists, source }；writable 为 true 时缺省返回 .tiangong 下的新路径
 */
export function resolveReviewChecklistPath(workspaceRoot, { forWrite = false } = {}) {
  const root = String(workspaceRoot || '').trim();
  if (!root) return { path: '', rel: '', exists: false, source: '' };
  const absRoot = resolve(root);
  const policy = readJsonSafe(getRepoTiangongPath(absRoot, 'policy'));
  const configured = typeof policy?.reviewChecklist === 'string' ? policy.reviewChecklist.trim().replace(/\\/g, '/') : '';
  if (configured && /\.md$/i.test(configured) && !isAbsolute(configured) && !configured.split('/').includes('..')) {
    const abs = join(absRoot, configured);
    if (isInside(absRoot, abs)) {
      return { path: abs, rel: configured, exists: existsSync(abs), source: 'policy' };
    }
  }
  const own = getRepoTiangongPath(absRoot, 'reviewChecklist');
  if (existsSync(own)) return { path: own, rel: REPO_REL.reviewChecklist, exists: true, source: 'tiangong' };
  const docs = join(absRoot, 'docs', 'review-checklist.md');
  if (existsSync(docs)) return { path: docs, rel: DOCS_CHECKLIST_REL, exists: true, source: 'docs' };
  if (forWrite) return { path: own, rel: REPO_REL.reviewChecklist, exists: false, source: 'tiangong' };
  return { path: '', rel: '', exists: false, source: '' };
}

function resolveRealFileInside(rootReal, candidate) {
  try {
    if (!existsSync(candidate)) return '';
    const st = statSync(candidate);
    if (!st.isFile()) return '';
    const real = realpathSync(candidate);
    if (!isInside(rootReal, real)) return '';
    return real;
  } catch {
    return '';
  }
}

/**
 * 设计系统路径：.tiangong/design-system.md > 根目录 DESIGN.md > docs/DESIGN.md（已存在且在仓库内才返回）
 */
export function resolveDesignSystemPath(workspaceRoot) {
  const root = String(workspaceRoot || '').trim();
  if (!root) return '';
  let rootReal = '';
  try {
    rootReal = realpathSync(resolve(root));
  } catch {
    return '';
  }
  const absRoot = resolve(root);
  const candidates = [
    getRepoTiangongPath(absRoot, 'designSystem'),
    join(absRoot, 'DESIGN.md'),
    join(absRoot, 'docs', 'DESIGN.md')
  ];
  for (const candidate of candidates) {
    if (candidate && resolveRealFileInside(rootReal, candidate)) {
      return candidate;
    }
  }
  return '';
}

const PRINCIPLE_DOC_GROUPS = Object.freeze([
  Object.freeze({
    kind: 'product',
    candidates: Object.freeze([
      Object.freeze(['.tiangong', 'PRODUCT.md']),
      Object.freeze(['docs', 'PRODUCT.md']),
      Object.freeze(['PRODUCT.md'])
    ])
  }),
  Object.freeze({
    kind: 'design',
    candidates: Object.freeze([
      Object.freeze(['.tiangong', 'design-system.md']),
      Object.freeze(['DESIGN.md']),
      Object.freeze(['docs', 'DESIGN.md'])
    ])
  }),
  Object.freeze({
    kind: 'security',
    candidates: Object.freeze([
      Object.freeze(['.tiangong', 'SECURITY.md']),
      Object.freeze(['docs', 'SECURITY.md']),
      Object.freeze(['SECURITY.md'])
    ])
  })
]);

/**
 * 探测仓库内自然存在的产品原则、设计原则与安全威胁模型文档（按需给审查与设计使用，绝不常驻灌入）
 * 返回：Array<{ kind: 'product' | 'design' | 'security', path: string, rel: string }>
 */
export function resolveRepoPrincipleDocPaths(workspaceRoot) {
  const root = String(workspaceRoot || '').trim();
  if (!root) return [];
  const absRoot = resolve(root);
  let rootReal = '';
  try {
    rootReal = realpathSync(absRoot);
  } catch {
    return [];
  }
  const found = [];
  const seenReal = new Set();
  for (const group of PRINCIPLE_DOC_GROUPS) {
    for (const parts of group.candidates) {
      const candidate = join(absRoot, ...parts);
      const real = resolveRealFileInside(rootReal, candidate);
      if (!real) continue;
      const realKey = pathKeyOf(real);
      if (!seenReal.has(realKey)) {
        seenReal.add(realKey);
        found.push({
          kind: group.kind,
          path: candidate.replace(/\\/g, '/'),
          rel: parts.join('/')
        });
      }
      break;
    }
  }
  return found;
}

const VERIFY_SKILL_REL_CANDIDATES = Object.freeze([
  Object.freeze(['.tiangong', 'skills', 'verify', 'SKILL.md']),
  Object.freeze(['.agents', 'skills', 'verify', 'SKILL.md']),
  Object.freeze(['.claude', 'skills', 'verify', 'SKILL.md']),
  Object.freeze(['skills', 'verify', 'SKILL.md'])
]);
const MAX_VERIFY_SKILL_DEPTH = 8;
const MAX_VERIFY_SKILL_PATHS = 3;

/**
 * 沿改动文件所在目录向上回溯至仓库根，探测自然存在的项目级或子目录嵌套 verify/SKILL.md
 * 仅返回真实路径落在仓库根内的普通文件，最多返回 3 条（离改动文件最近的优先）。
 */
export function resolveNearestVerifySkillPaths(workspaceRoot, writtenFiles = []) {
  const root = String(workspaceRoot || '').trim();
  if (!root) return [];
  const absRoot = resolve(root);
  let rootReal = '';
  try {
    rootReal = realpathSync(absRoot);
  } catch {
    return [];
  }
  const rootKey = pathKeyOf(absRoot);
  const dirs = [];
  const seenDirs = new Set();
  const addDir = (dir) => {
    const key = pathKeyOf(dir);
    if (!key || seenDirs.has(key)) return;
    seenDirs.add(key);
    dirs.push(dir);
  };

  // 按层广度优先（BFS）从所有改动文件的父目录向上回溯，保证多包改动时近端目录全部排在共享祖先与仓库根之前
  let frontier = [];
  const seenFrontier = new Set();
  const files = Array.isArray(writtenFiles) ? writtenFiles.slice(0, 24) : [];
  for (const raw of files) {
    const text = String(raw || '').trim();
    if (!text) continue;
    const absFile = isAbsolute(text) || /^[A-Za-z]:[\\/]/.test(text)
      ? resolve(text)
      : resolve(absRoot, text);
    if (!isInside(absRoot, absFile)) continue;
    const parent = dirname(absFile);
    const parentKey = pathKeyOf(parent);
    if (!parentKey || parentKey === rootKey || !isInside(absRoot, parent)) continue;
    if (!seenFrontier.has(parentKey)) {
      seenFrontier.add(parentKey);
      frontier.push(parent);
    }
  }

  for (let hops = 0; hops < MAX_VERIFY_SKILL_DEPTH && frontier.length > 0; hops += 1) {
    const nextFrontier = [];
    for (const cur of frontier) {
      addDir(cur);
      const parent = dirname(cur);
      const parentKey = pathKeyOf(parent);
      if (!parent || parent === cur || parentKey === rootKey || !isInside(absRoot, parent)) continue;
      if (!seenFrontier.has(parentKey)) {
        seenFrontier.add(parentKey);
        nextFrontier.push(parent);
      }
    }
    frontier = nextFrontier;
  }
  addDir(absRoot);

  const found = [];
  const seenFiles = new Set();
  for (const dir of dirs) {
    if (found.length >= MAX_VERIFY_SKILL_PATHS) break;
    for (const parts of VERIFY_SKILL_REL_CANDIDATES) {
      const candidate = join(dir, ...parts);
      const real = resolveRealFileInside(rootReal, candidate);
      if (!real) continue;
      const realKey = pathKeyOf(real);
      if (!seenFiles.has(realKey)) {
        seenFiles.add(realKey);
        found.push({
          path: candidate.replace(/\\/g, '/'),
          rel: relative(absRoot, candidate).replace(/\\/g, '/')
        });
      }
      break;
    }
  }
  return found;
}

/**
 * 判断仓库内相对路径是否已被 Git 跟踪（不是 Git 仓库或出错时返回 false）
 */
export function isGitTracked(root, relPath) {
  try {
    git(root, ['ls-files', '--error-unmatch', '--', relPath]);
    return true;
  } catch {
    return false;
  }
}

function git(root, args, { input } = {}) {
  return execFileSync('git', ['-c', 'core.quotePath=false', '-C', root, ...args], {
    encoding: 'utf8',
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'],
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    ...(input === undefined ? {} : { input })
  });
}

function gitIgnoredPaths(root, relPaths) {
  if (relPaths.length === 0) return new Set();
  try {
    const out = git(root, ['check-ignore', '-z', '--stdin'], { input: relPaths.join('\0') + '\0' });
    return new Set(out.split('\0').filter(Boolean));
  } catch (err) {
    if (err.status === 1) return new Set();
    throw err;
  }
}

// Windows 能按别名打开同一文件，但 core.ignoreCase=false 时 Git 匹配的是磁盘实际拼写。
// 每一层只核对已有的普通路径，未创建的后缀仍使用将要写入的名称，不解析链接目标。
function worktreeSpellings(root, relPaths) {
  if (process.platform !== 'win32') return relPaths;
  const known = new Map();
  return relPaths.map(rel => {
    const parts = rel.split('/');
    let path = root;
    for (let i = 0; i < parts.length; i++) {
      path = join(path, parts[i]);
      if (!known.has(path)) {
        const st = lstatSync(path, { throwIfNoEntry: false });
        if (!st || st.isSymbolicLink()) break;
        const actual = basename(realpathSync.native(path));
        if (actual.toLowerCase() !== parts[i].toLowerCase()) throw new Error('无法核实 Git 路径的真实拼写');
        known.set(path, actual);
      }
      parts[i] = known.get(path);
    }
    return parts.join('/');
  });
}

function inspectGitPaths(root, relPaths) {
  if (!isInsideGitWorkTree(root)) {
    // 有仓库标记却无法调用 Git 时不能把所有文件都当作普通文件迁走。
    for (let dir = root; ; dir = dirname(dir)) {
      if (lstatSync(join(dir, '.git'), { throwIfNoEntry: false })) throw new Error('无法确认 Git 忽略状态，保留原件');
      if (dir === dirname(dir)) break;
    }
    return { isRepo: false, ignored: new Set(), tracked: new Set() };
  }
  // Windows 文件系统可用另一种大小写读到同一文件，Git 索引却保留原始拼写。
  // 先用字面路径取候选，再映射回本次操作的名字。已跟踪项不能被忽略规则重新分类。
  const spec = process.platform === 'win32' ? ':(icase,literal)' : ':(literal)';
  const indexed = git(root, ['ls-files', '-z', '--', ...relPaths.map(rel => spec + rel)]);
  const names = new Map();
  for (const name of indexed.split('\0').filter(Boolean)) {
    const key = pathKeyOf(name);
    if (names.has(key)) throw new Error('Git 索引存在同名或未合并项，保留原件');
    names.set(key, name);
  }
  const tracked = new Set(relPaths.filter(rel => names.has(pathKeyOf(rel))));
  const untracked = relPaths.filter(rel => !tracked.has(rel));
  const actual = worktreeSpellings(root, untracked);
  const ignoredOnDisk = gitIgnoredPaths(root, actual);
  const ignored = new Set(untracked.filter((_, i) => ignoredOnDisk.has(actual[i])));
  return { isRepo: true, ignored, tracked };
}

function isInsideGitWorkTree(root) {
  try {
    return git(root, ['rev-parse', '--is-inside-work-tree']).trim() === 'true';
  } catch {
    return false;
  }
}

/**
 * 把仓库相对路径追加到 .git/info/exclude（已存在的条目不重复写）。返回：
 * - { ok: true, added, present, excludePath }：added 为这次写进去的条目（带前导斜杠），present 为本来就在的条目
 * - { ok: true, notRepo: true, added: [] }：不是 Git 仓库（isRepo 为 true 时不做这项判断）
 * - { ok: false, code, error, excludePath }：写不进（被占用、权限、git 子进程失败），调用方据此记为待补写，不能当作已忽略
 * 追加前由 Git 解析排除文件与工作树前缀，追加后按实际忽略结果判断是否成功
 */
export function appendGitInfoExclude(root, relPaths, comment = DEFAULT_EXCLUDE_COMMENT, { excludePath: knownPath = '', isRepo = false } = {}) {
  const rels = [...new Set((Array.isArray(relPaths) ? relPaths : [])
    .map((r) => String(r || '').replace(/\\/g, '/').replace(/^\/+/, ''))
    .filter(Boolean))];
  if (rels.length === 0) return { ok: true, added: [], present: [], excludePath: String(knownPath || '') };
  if (/[\r\n\0]/.test(comment) || rels.some(rel => /[\r\n\0]/.test(rel) || rel.split('/').includes('..'))) {
    return { ok: false, added: [], present: [], excludePath: '', code: 'INVALID_PATH', error: 'Git 排除项无效' };
  }
  if ([root, comment, ...rels].some(unsafeMemoryPath)) {
    return { ok: false, added: [], present: [], excludePath: '', code: 'SECRET_DETECTED', error: '排除项包含疑似凭据，请手工处理' };
  }
  let excludePath = '';
  let prefix;
  try {
    // --git-path 给出的路径相对于当前工作目录，排除规则却相对于工作树根。
    // 两者都由 Git 决定，不能信任先前记录的路径。
    const lines = git(root, ['rev-parse', '--show-prefix', '--git-path', 'info/exclude']).split(/\r?\n/);
    if (lines.length !== 3 || lines[2] || !lines[1] || (lines[0] && !lines[0].endsWith('/'))) {
      throw new Error('无法确认 Git 子目录或排除文件位置');
    }
    prefix = lines[0];
    excludePath = resolve(root, lines[1]);
  } catch (err) {
    if (!isRepo && !isInsideGitWorkTree(root)) return { ok: true, notRepo: true, added: [], present: [], excludePath: '' };
    return { ok: false, added: [], present: [], excludePath: '', code: 'GIT_FAILED', error: redactCredentialText(err?.message || err).slice(0, 300) };
  }
  try {
    const infoDir = dirname(excludePath);
    if (!existsSync(dirname(infoDir))) {
      return { ok: false, added: [], present: [], excludePath, code: 'GIT_DIR_MISSING', error: 'Git 目录不存在' };
    }
    // 排除文件只能按 UTF-8 追加。读失败不能当作空文件，链接与硬链接也不能当作本仓库独占的普通文件。
    if (lstatSync(dirname(infoDir)).isSymbolicLink() || lstatSync(infoDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return { ok: false, added: [], present: [], excludePath, code: 'EXCLUDE_LINK', error: 'Git 排除目录是链接' };
    }
    mkdirSync(infoDir, { recursive: true });
    const st = lstatSync(excludePath, { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink > 1)) {
      return { ok: false, added: [], present: [], excludePath, code: 'EXCLUDE_LINK', error: 'Git 排除文件不是独立的普通文件' };
    }
    const buf = readFileSyncWithRetry(excludePath, { encoding: null });
    const existing = buf === null ? '' : decodeUtf8Text(buf);
    if (existing === null) {
      return { ok: false, added: [], present: [], excludePath, code: 'EXCLUDE_NOT_UTF8', error: 'Git 排除文件不是 UTF-8，请手工添加排除项' };
    }
    const lines = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
    const added = [];
    const present = [];
    const actual = worktreeSpellings(root, rels);
    for (const rel of actual) {
      const literal = (prefix + rel).replace(/[\\*?\[\]]/g, '\\$&');
      const entry = '/' + literal;
      if (lines.has(entry) || lines.has(literal)) {
        present.push(entry);
        continue;
      }
      added.push(entry);
    }
    if (added.length > 0) {
      const eol = textEol(existing) === '\r\n' ? '\r\n' : '\n';
      const newline = existing && !existing.endsWith(eol) ? eol : '';
      appendFileSync(excludePath, `${newline}# ${comment}${eol}${added.join(eol)}${eol}`, 'utf8');
    }
    const verified = worktreeSpellings(root, rels);
    const ignored = gitIgnoredPaths(root, verified);
    const pending = rels.filter((_, i) => !ignored.has(verified[i]));
    if (pending.length) {
      return { ok: false, code: 'EXCLUDE_INEFFECTIVE', error: 'Git 排除未生效，请检查反向规则或已跟踪的目标',
        excludePath, added: [], present: [], pending };
    }
    return { ok: true, added, present, excludePath };
  } catch (err) {
    return { ok: false, added: [], present: [], excludePath, code: String(err?.code || 'ERROR'), error: redactCredentialText(err?.message || err).slice(0, 300) };
  }
}

// 迁移只移动经过检查的原件。可严格解码的旧编码只移动原字节，不改写里面的引用。
function inspectLegacyFile(root, path) {
  assertManagedFile(root, path);
  const st = lstatSync(path);
  if (st.size > 4 * 1024 * 1024) throw new Error('原件超出检查大小上限');
  const bytes = readFileSync(path);
  const decoded = decodeTextFile(bytes);
  if (!decoded.ok || decoded.text.includes('\0')) throw new Error('编码无法确认');
  if (path.endsWith('.json')) parseCheckedJson(decoded.text);
  else requireCredentialFree(decoded.text);
  return bytes;
}

function legacyToNewRel(legacyRel) {
  const norm = String(legacyRel || '').replace(/\\/g, '/');
  for (const move of LEGACY_REPO_FILE_MOVES) {
    if (norm === `${LEGACY_DIRNAME}/${move.legacy}`) return REPO_REL[move.key];
  }
  return '';
}

/**
 * 迁移后改写过程状态文件里记录的旧相对路径（如蓝图的 boardFile / charterFiles 等字符串值）
 */
function rewriteMovedPathsInJson(filePath, original) {
  const text = decodeUtf8Text(original);
  if (text === null) return false;
  const doc = parseCheckedJson(text);
  if (!doc) return false;
  let changed = false;
  const walk = (node) => {
    if (typeof node === 'string') {
      const mapped = legacyToNewRel(node);
      if (mapped) {
        changed = true;
        return mapped;
      }
      return node;
    }
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const out = Object.create(null);
      for (const [k, v] of Object.entries(node)) out[k] = walk(v);
      return out;
    }
    return node;
  };
  const next = walk(doc);
  if (changed) {
    const check = () => {
      assertManagedFile(dirname(dirname(filePath)), filePath);
      if (!readFileSync(filePath).equals(original)) throw new Error('文件已变化');
    };
    const eol = textEol(text);
    const bom = original.subarray(0, 3).equals(Buffer.from('\uFEFF')) ? '\uFEFF' : '';
    const output = JSON.stringify(requireCredentialFree(next), null, 2).replaceAll('\n', eol);
    check();
    atomicWriteFileSync(filePath, bom + output + eol, { beforeReplace: check });
  }
  return changed;
}

function listLegacyCandidates(absRoot) {
  const legacyDir = join(absRoot, LEGACY_DIRNAME);
  const out = [];
  for (const move of LEGACY_REPO_FILE_MOVES) {
    const src = join(legacyDir, move.legacy);
    let st;
    try {
      st = lstatSync(src);
    } catch {
      continue;
    }
    out.push({ ...move, src, isFile: st.isFile(), isSymlink: st.isSymbolicLink() });
  }
  return out;
}

/**
 * 把仓库 .claude/ 下的天工文件移到 .tiangong/（幂等）：
 * 目标不存在 -> 移动；目标已存在且内容相同 -> 删除旧文件；内容不同 -> 保留两份并记为冲突；符号链接 -> 跳过；
 * .claude 或 .tiangong 是链接、真实路径不在仓库内 -> 整体跳过（不移动、不删除任何文件，也不建 .tiangong）；
 * 单个文件真实路径不在仓库内 -> 跳过。原被忽略的文件写不进 .git/info/exclude 时记为待补写（excludePending），由下一轮检查补写
 * 返回 { ok, state: nothing | migrated | partial | skipped, moved, deduplicated, conflicts, skipped, excluded, excludePending }
 */
export function migrateRepoTiangongFiles(workspaceRoot, { tiangongHome, now = Date.now(), recordStatus = true } = {}) {
  let absRoot;
  let wsHash = '';
  try {
    absRoot = normalizeWorkspaceRoot(workspaceRoot, { collapseWorktree: false, requireExists: true });
    wsHash = computeWorkspaceHash(absRoot, { requireExists: false });
  } catch (err) {
    return { ok: false, state: 'invalid_workspace', error: redactCredentialText(err?.message || err) };
  }
  const nowMs = Number(now) || Date.now();
  if (unsafeMemoryPath(absRoot) || unsafeMemoryPath(workspaceRoot)) {
    return { ok: false, state: 'invalid_workspace', error: '工作区路径含疑似凭据，已停止迁移' };
  }
  const candidates = listLegacyCandidates(absRoot);
  if (candidates.length === 0) return { ok: true, state: 'nothing', moved: [], deduplicated: [], conflicts: [], skipped: [], excluded: [], excludePending: [] };

  let result;
  const boundary = checkRepoDirBoundary(absRoot);
  if (boundary) {
    result = { ok: true, state: 'skipped', moved: [], deduplicated: [], conflicts: [], skipped: [boundary], excluded: [], excludePending: [] };
  } else {
    result = moveLegacyFilesLocked(absRoot);
  }

  if (recordStatus && result.state !== 'nothing') {
    // 与此前的记录合并：已移动记录累积、needsCommit 保留，没有新变化时保留「已读」且不重写
    mergeRepoMigrationStatus(wsHash, {
      workspaceRoot: absRoot,
      at: nowMs,
      state: result.state,
      moved: result.moved || [],
      deduplicated: result.deduplicated || [],
      conflicts: result.conflicts || [],
      skipped: result.skipped || [],
      excluded: result.excluded || [],
      excludePending: result.excludePending || [],
      ...(result.excludeError ? { excludeError: result.excludeError.code } : {}),
      excludeSettled: result.excludeSettled || [],
      needsCommit: Boolean(result.needsCommit),
      ...(result.error ? { error: result.error } : {})
    }, tiangongHome);
    if ((result.excludePending || []).length > 0) {
      // 写不进的排除记进天工目录的检查状态，下一轮检查（含 .claude 已经移空删掉之后）补写
      recordPendingExclude(tiangongHome, repoKey(resolve(String(workspaceRoot).trim())), {
        root: absRoot,
        hash: wsHash,
        paths: result.excludePending,
        excludePath: result.excludeError?.excludePath || '',
        code: result.excludeError?.code || '',
        now: nowMs
      });
    }
  }
  checkedRepos.delete(absRoot);
  checkedRepos.delete(resolve(String(workspaceRoot).trim()));
  const { excludeError, excludeSettled, ...publicResult } = result;
  return excludeError ? { ...publicResult, excludeError: excludeError.code || 'ERROR' } : publicResult;
}

/**
 * 在仓库 .tiangong/.migrate.lock 锁内逐个移动候选文件（调用方已核对 .claude 与 .tiangong 不越出仓库）
 */
function moveLegacyFilesLocked(absRoot) {
  const tgDir = getRepoTiangongDir(absRoot);
  try {
    assertManagedFile(absRoot, join(tgDir, MIGRATE_LOCK_NAME));
    mkdirSync(tgDir, { recursive: true });
  } catch (err) {
    return { ok: false, state: 'failed', error: redactCredentialText(err?.message || err), moved: [], conflicts: [] };
  }
  try {
    return withFileLockSync(join(tgDir, MIGRATE_LOCK_NAME), () => {
      // 锁内再核对一次越界（拿锁前后目录被换成链接的极端情况）
      const lateBoundary = checkRepoDirBoundary(absRoot);
      if (lateBoundary) {
        return { ok: true, state: 'skipped', moved: [], deduplicated: [], conflicts: [], skipped: [lateBoundary], excluded: [], excludePending: [] };
      }
      const fresh = listLegacyCandidates(absRoot);
      const moved = [];
      const deduplicated = [];
      const conflicts = [];
      const skipped = [];
      const prepared = [];
      const realRootKey = pathKeyOf(safeRealpath(absRoot) || absRoot);
      const gitInfo = inspectGitPaths(absRoot, fresh.flatMap((c) => [`${LEGACY_DIRNAME}/${c.legacy}`, REPO_REL[c.key]]));
      let needsCommit = false;
      let excluded = [];
      let excludePending = [];
      let excludeSettled = [];
      let excludeError = null;
      for (const c of fresh) {
        const legacyRel = `${LEGACY_DIRNAME}/${c.legacy}`;
        const targetRel = REPO_REL[c.key];
        const target = join(absRoot, targetRel);
        if (c.isSymlink || !c.isFile) {
          skipped.push({ from: legacyRel, to: targetRel, reason: c.isSymlink ? 'symlink' : 'not_file' });
          continue;
        }
        // 逐个文件核对真实路径在仓库内：仓库外的文件不移动、不删除
        const realSrc = safeRealpath(c.src);
        if (!realSrc) {
          skipped.push({ from: legacyRel, to: targetRel, reason: 'error', code: 'REALPATH_FAILED' });
          continue;
        }
        if (!pathKeyOf(realSrc).startsWith(`${realRootKey}/`)) {
          skipped.push({ from: legacyRel, to: targetRel, reason: 'outside_repo' });
          continue;
        }
        const wasIgnored = gitInfo.ignored.has(legacyRel);
        let original;
        try {
          original = inspectLegacyFile(absRoot, c.src);
        } catch (err) {
          const reason = err?.code === 'SECRET_DETECTED' ? 'secret_detected' : (err?.code ? 'error' : 'unverified');
          skipped.push({ from: legacyRel, to: targetRel, reason, code: err?.code || 'CHECK_FAILED' });
          continue;
        }
        // 单个文件失败（被占用、权限）记入跳过并继续处理其余文件，已移走的文件照样保持原有忽略状态
        try {
          const dest = lstatSync(target, { throwIfNoEntry: false });
          if (dest && (dest.isSymbolicLink() || dest.nlink > 1)) {
            skipped.push({ from: legacyRel, to: targetRel, reason: 'target_link' });
            continue;
          }
          if (dest && (!dest.isFile() || dest.size !== original.length || !readFileSync(target).equals(original))) {
            conflicts.push({ from: legacyRel, to: targetRel });
            continue;
          }
          // 已跟踪的源和可见的未跟踪源都不能静默消失。即使目标内容相同，也不能只留下源删除。
          if (!wasIgnored && gitInfo.ignored.has(targetRel)) {
            skipped.push({ from: legacyRel, to: targetRel, reason: 'target_ignored' });
            continue;
          }
          // 目标若已经可见，不能为了继承源文件的忽略规则而把用户已有的目标隐藏。
          if (wasIgnored && (dest || gitInfo.tracked.has(targetRel)) && !gitInfo.ignored.has(targetRel)) {
            skipped.push({ from: legacyRel, to: targetRel, reason: 'target_visible' });
            continue;
          }
          prepared.push({ c, legacyRel, targetRel, target, wasIgnored, original, duplicate: Boolean(dest) });
        } catch (err) {
          skipped.push({ from: legacyRel, to: targetRel, reason: 'error', code: String(err?.code || 'ERROR') });
        }
      }
      // 只为已核验、无冲突的原忽略文件追加精确排除。目标仍未忽略时保留原件，禁止先移走再补救。
      const toExclude = prepared.filter(p => p.wasIgnored).map(p => p.targetRel);
      if (toExclude.length > 0) {
        const ex = appendGitInfoExclude(absRoot, toExclude, DEFAULT_EXCLUDE_COMMENT, { isRepo: true });
        if (!ex.ok) {
          excludePending = ex.pending || toExclude;
          excludeError = { code: ex.code || 'ERROR', excludePath: ex.excludePath || '' };
        }
        excludeSettled = toExclude.filter(rel => !excludePending.includes(rel));
        excluded = excludeSettled.map(rel => '/' + rel);
      }
      for (const { c, legacyRel, targetRel, target, wasIgnored, original, duplicate } of prepared) {
        if (excludePending.includes(targetRel)) {
          skipped.push({ from: legacyRel, to: targetRel, reason: 'error', code: excludeError.code });
          continue;
        }
        const gitTracked = gitInfo.tracked.has(legacyRel);
        const visibleTarget = gitInfo.isRepo && !wasIgnored && !gitInfo.tracked.has(targetRel);
        try {
          assertManagedFile(absRoot, c.src);
          if (!readFileSync(c.src).equals(original)) throw new Error('迁移源文件已变化');
          assertManagedFile(absRoot, target);
          if (duplicate) {
            if (!readFileSync(target).equals(original)) throw new Error('迁移目标已变化');
            unlinkSync(c.src);
            deduplicated.push({ from: legacyRel, to: targetRel });
            if (gitTracked || visibleTarget) needsCommit = true;
            continue;
          }
          if (existsSync(target)) throw new Error('迁移目标已被占用');
          renameSync(c.src, target);
        } catch (err) {
          skipped.push({ from: legacyRel, to: targetRel, reason: 'error', code: String(err?.code || 'ERROR') });
          continue;
        }
        moved.push({ from: legacyRel, to: targetRel, gitTracked });
        if (gitTracked || visibleTarget) needsCommit = true;
        if (c.key === 'blueprint') {
          try {
            rewriteMovedPathsInJson(target, original);
          } catch {
            // 状态文件路径改写失败不影响迁移
          }
        }
      }
      try {
        const legacyDir = join(absRoot, LEGACY_DIRNAME);
        if (readdirSync(legacyDir).length === 0) rmdirSync(legacyDir);
      } catch {
        // 旧目录仍有其他文件时保留
      }
      return {
        ok: true,
        state: conflicts.length > 0 || skipped.length > 0 || excludePending.length > 0 ? 'partial' : 'migrated',
        needsCommit,
        moved,
        deduplicated,
        conflicts,
        skipped,
        excluded,
        excludePending,
        excludeSettled,
        excludeError,
        isGitRepo: gitInfo.isRepo
      };
    }, { timeoutMs: 3000, staleMs: 30000 });
  } catch (err) {
    return { ok: false, state: 'failed', error: redactCredentialText(err?.message || err), moved: [], conflicts: [] };
  }
}

/**
 * 仓库 .claude/ 的检查戳：目录修改时间 + 各候选文件的名称、修改时间与大小（冲突或跳过的文件被改动、删除时戳会变）
 */
function legacyCheckStamp(legacyDir, dirStat) {
  const parts = [`${dirStat.mtimeMs}:${dirStat.size}`];
  for (const m of LEGACY_REPO_FILE_MOVES) {
    let st = null;
    try {
      st = lstatSync(join(legacyDir, m.legacy));
    } catch {
      st = null;
    }
    if (st) parts.push(`${m.legacy}:${st.mtimeMs}:${st.size}`);
  }
  return { stamp: parts.join('|'), hasCandidate: parts.length > 1 };
}

function lstatKind(p) {
  try {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return 'link';
    return st.isDirectory() ? 'dir' : 'other';
  } catch {
    return 'none';
  }
}

/**
 * 轻量探测仓库 .claude：{ stamp, hasCandidate }。.claude 是链接时同样按链接后的候选文件计（迁移时整体跳过）；
 * 有候选时把 .claude 与 .tiangong 是不是链接记进戳，用户把链接换成普通目录后会重新检查
 */
function probeLegacyDir(absRoot) {
  const legacyDir = join(absRoot, LEGACY_DIRNAME);
  let st = null;
  try {
    st = lstatSync(legacyDir);
  } catch {
    st = null;
  }
  if (!st || !(st.isDirectory() || st.isSymbolicLink())) return { stamp: 'none', hasCandidate: false };
  const kind = st.isSymbolicLink() ? 'link' : 'dir';
  const { stamp, hasCandidate } = legacyCheckStamp(legacyDir, st);
  if (!hasCandidate) return { stamp: `${kind}|${stamp}`, hasCandidate };
  return { stamp: `${kind}|tg:${lstatKind(join(absRoot, REPO_TIANGONG_DIRNAME))}|${stamp}`, hasCandidate };
}

function safeRealpath(p) {
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p);
  } catch {
    try {
      return realpathSync(p);
    } catch {
      return '';
    }
  }
}

function pathKeyOf(p) {
  const norm = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

/**
 * 核对仓库里的 .claude 与 .tiangong 不越出仓库：是链接（含 Windows 目录联接）或真实路径不在仓库内时返回整体跳过项
 * { from, to, reason }（reason：claude_dir_link / claude_dir_outside_repo / tiangong_dir_link / tiangong_dir_outside_repo），
 * 都在仓库内时返回 null。只做 lstat 与 realpath，不读写文件
 */
export function checkRepoDirBoundary(absRoot) {
  const realRoot = safeRealpath(absRoot);
  const rootKey = pathKeyOf(realRoot || absRoot);
  const check = (dirName, prefix) => {
    const dir = join(absRoot, dirName);
    let st;
    try {
      st = lstatSync(dir);
    } catch {
      return '';
    }
    if (st.isSymbolicLink()) return `${prefix}_dir_link`;
    if (!st.isDirectory()) return '';
    const realDir = safeRealpath(dir);
    if (!realRoot || !realDir || pathKeyOf(realDir) !== `${rootKey}/${dirName}`) return `${prefix}_dir_outside_repo`;
    return '';
  };
  const claudeReason = check(LEGACY_DIRNAME, 'claude');
  if (claudeReason) return { from: LEGACY_DIRNAME, to: REPO_TIANGONG_DIRNAME, reason: claudeReason };
  const tgReason = check(REPO_TIANGONG_DIRNAME, 'tiangong');
  if (tgReason) return { from: REPO_TIANGONG_DIRNAME, to: REPO_TIANGONG_DIRNAME, reason: tgReason };
  return null;
}

const BOUNDARY_SKIP_REASONS = new Set(['claude_dir_link', 'claude_dir_outside_repo', 'tiangong_dir_link', 'tiangong_dir_outside_repo']);

function checkCachePath(tiangongHome) {
  return join(resolveTiangongHome(tiangongHome), 'state', 'repo-migrate-checks.json');
}

function repoKey(absRoot) {
  const norm = absRoot.replace(/\\/g, '/');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

function isPlainObjectValue(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 天工目录 state/repo-migrate-checks.json：仓库迁移的后续检查状态
 * - repos：留有冲突或跳过项的仓库的检查戳（戳没变不重跑迁移）
 * - retryAt：因出错跳过的文件下次重试的时间
 * - pendingExcludes：写不进 .git/info/exclude 的待补条目（{ root, hash, paths, excludePath, since, lastTryAt, code }）
 * 文件不存在时调用方一次 stat 就返回；三项都空时删掉文件
 */
function readFollowUps(tiangongHome) {
  try {
    const p = checkCachePath(tiangongHome);
    const st = statSync(p, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size > 512 * 1024) return null;
    return readManagedRecord(resolveTiangongHome(tiangongHome), p, { maxBytes: 512 * 1024 }).value;
  } catch {
    return null;
  }
}

function updateFollowUps(tiangongHome, mutate) {
  try {
    const p = checkCachePath(tiangongHome);
    const home = resolveTiangongHome(tiangongHome);
    assertManagedFile(home, p + '.lock');
    withFileLockSync(`${p}.lock`, () => {
      const record = readManagedRecord(home, p, { maxBytes: 512 * 1024 });
      const prev = record.value || {};
      const doc = {
        repos: isPlainObjectValue(prev.repos) ? prev.repos : {},
        retryAt: isPlainObjectValue(prev.retryAt) ? prev.retryAt : {},
        pendingExcludes: isPlainObjectValue(prev.pendingExcludes) ? prev.pendingExcludes : {}
      };
      const before = JSON.stringify(doc);
      mutate(doc);
      const cap = (map, max) => {
        const keys = Object.keys(map);
        if (keys.length > max) for (const k of keys.slice(0, keys.length - max)) delete map[k];
      };
      cap(doc.repos, MAX_CHECKED_REPOS);
      cap(doc.retryAt, MAX_CHECKED_REPOS);
      cap(doc.pendingExcludes, MAX_PENDING_EXCLUDE_REPOS);
      if (JSON.stringify(doc) === before && existsSync(p)) return;
      const empty = Object.keys(doc.repos).length === 0 && Object.keys(doc.retryAt).length === 0 && Object.keys(doc.pendingExcludes).length === 0;
      if (empty) {
        try {
          record.check();
          unlinkSync(p);
        } catch {
          // 删不掉时下次再删
        }
        return;
      }
      record.write(doc);
    }, { timeoutMs: 500, staleMs: 10000 });
  } catch {
    // 检查状态写不进时下次再检查一次，不影响结果
  }
}

function recordPendingExclude(tiangongHome, key, { root, hash, paths, excludePath, code, now }) {
  updateFollowUps(tiangongHome, (doc) => {
    const prev = isPlainObjectValue(doc.pendingExcludes[key]) ? doc.pendingExcludes[key] : null;
    const merged = [...new Set([...(Array.isArray(prev?.paths) ? prev.paths : []), ...paths].map((x) => String(x || '')).filter(Boolean))];
    doc.pendingExcludes[key] = {
      root,
      hash,
      paths: merged,
      excludePath: excludePath || String(prev?.excludePath || ''),
      since: Number(prev?.since || now),
      lastTryAt: now,
      code: code || ''
    };
  });
}

function isPendingRel(rel) {
  const norm = String(rel || '');
  return Object.values(REPO_REL).includes(norm);
}

function cachedExcludePath(root, savedPath) {
  const localPath = join(root, '.git', 'info', 'exclude');
  return savedPath && pathKeyOf(savedPath) === pathKeyOf(localPath) ? localPath : '';
}

/**
 * 补写一个仓库待补的排除条目：成功（含条目本来就在）后迁移记录里移到「已排除」、清掉待补；返回 { done }
 * 路径未知、有反向规则或 Git 核验失败时限频，已知排除文件的短暂写入错误允许立即重试
 */
function retryPendingExclude(tiangongHome, key, entry, nowMs, { allowGit = true } = {}) {
  let paths = (Array.isArray(entry?.paths) ? entry.paths : []).map((x) => String(x || '')).filter(isPendingRel);
  const root = String(entry?.root || '');
  const hash = String(entry?.hash || '');
  if (paths.length === 0 || !root) {
    // 没有可补的条目：清掉待补
    updateFollowUps(tiangongHome, (doc) => { delete doc.pendingExcludes[key]; });
    return { done: true };
  }
  // 仓库暂时不在（网络盘断开、移动盘拔出）：保留待补，回来后再补
  if (!existsSync(root)) return { done: false };
  const known = cachedExcludePath(root, entry?.excludePath);
  if (!known && !allowGit) return { done: false };
  if ((!known || entry.code === 'EXCLUDE_INEFFECTIVE') && nowMs - Number(entry?.lastTryAt || 0) < EXCLUDE_GIT_RETRY_MS) {
    return { done: false };
  }
  // 未移动的源文件可能已被跟踪，或用户在等待期间自行创建了目标。旧待办只能沿用
  // 仍然成立的排除意图，不能直接隐藏新文件。已移走的旧版记录仍按原约定补写。
  if (checkRepoDirBoundary(root)) return { done: false };
  const present = listLegacyCandidates(root).filter(c => paths.includes(REPO_REL[c.key]));
  if (present.length) {
    const rels = present.map(c => `${LEGACY_DIRNAME}/${c.legacy}`);
    const info = inspectGitPaths(root, rels.concat(paths));
    if (!info.isRepo) return { done: false };
    const recheck = present.flatMap((c, i) => {
      const target = REPO_REL[c.key];
      return !info.ignored.has(rels[i]) || info.tracked.has(target) || lstatSync(join(root, target), { throwIfNoEntry: false })
        ? [target] : [];
    });
    if (recheck.length) {
      paths = paths.filter(p => !recheck.includes(p));
      if (hash) reconcileRepoMigrationRecord(hash, { settledExcludes: recheck, now: nowMs }, tiangongHome);
      updateFollowUps(tiangongHome, doc => {
        const cur = doc.pendingExcludes[key];
        if (!isPlainObjectValue(cur)) return;
        cur.paths = cur.paths.filter(p => !recheck.includes(p));
        if (!cur.paths.length) delete doc.pendingExcludes[key];
        delete doc.repos[key];
        delete doc.retryAt[key];
      });
      if (!paths.length) return { done: true };
    }
  }
  const ex = appendGitInfoExclude(root, paths, DEFAULT_EXCLUDE_COMMENT, { excludePath: known, isRepo: true });
  if (!ex.ok) {
    // 位置未知时记下尝试时间限频。已知路径只在失败原因变化时更新提示。
    if (!known || ex.code !== entry.code || entry.code === 'EXCLUDE_INEFFECTIVE') {
      if (hash) reconcileRepoMigrationRecord(hash, { excludeError: ex.code, now: nowMs }, tiangongHome);
      updateFollowUps(tiangongHome, (doc) => {
        const cur = doc.pendingExcludes[key];
        if (!isPlainObjectValue(cur)) return;
        cur.lastTryAt = nowMs;
        cur.code = ex.code || '';
        if (ex.excludePath) cur.excludePath = ex.excludePath;
      });
    }
    return { done: false };
  }
  if (hash) {
    reconcileRepoMigrationRecord(hash, { settledExcludes: paths, addedExcludes: paths.map(p => '/' + p), now: nowMs }, tiangongHome);
  }
  updateFollowUps(tiangongHome, (doc) => {
    delete doc.pendingExcludes[key];
    // 上次为保护原件而跳过的源文件需立即重试，即使文件时间戳未变。
    delete doc.repos[key];
    delete doc.retryAt[key];
  });
  return { done: true };
}

function legacyEntryExists(root, rel) {
  const norm = String(rel || '').replace(/\\/g, '/');
  if (!norm || isAbsolute(norm) || norm.split('/').includes('..')) return false;
  try {
    lstatSync(join(root, norm));
    return true;
  } catch {
    return false;
  }
}

/**
 * 复核一个仓库迁移记录里的遗留项：冲突与跳过项的源文件已不存在（用户手工处理了），或整体跳过的越界原因已消除时，
 * 从记录里移除；没有遗留项时状态改为 migrated。只做 lstat / realpath，不读写仓库文件。返回 { changed }
 */
function reconcileRepoRecord(wsHash, root, tiangongHome, nowMs) {
  // 仓库暂时不在（网络盘断开等）时不复核，免得把仍在的冲突当成已解决
  if (!root || !existsSync(root)) return { changed: false };
  const rec = readMigrationStatus(tiangongHome).repos?.[wsHash];
  if (!isPlainObjectValue(rec)) return { changed: false };
  const conflicts = Array.isArray(rec.conflicts) ? rec.conflicts : [];
  const skipped = Array.isArray(rec.skipped) ? rec.skipped : [];
  if (conflicts.length === 0 && skipped.length === 0) return { changed: false };
  const boundary = skipped.some((s) => BOUNDARY_SKIP_REASONS.has(String(s?.reason || ''))) ? checkRepoDirBoundary(root) : null;
  const resolvedConflicts = conflicts.filter((c) => !legacyEntryExists(root, c?.from)).map((c) => String(c?.from));
  const resolvedSkipped = skipped.filter((s) => {
    const reason = String(s?.reason || '');
    if (BOUNDARY_SKIP_REASONS.has(reason)) return !boundary || boundary.reason !== reason;
    return !legacyEntryExists(root, s?.from);
  }).map((s) => String(s?.from));
  if (resolvedConflicts.length === 0 && resolvedSkipped.length === 0) return { changed: false };
  return reconcileRepoMigrationRecord(wsHash, { resolvedConflicts, resolvedSkipped, now: nowMs }, tiangongHome);
}

function repoIdentity(absRoot) {
  try {
    const norm = normalizeWorkspaceRoot(absRoot, { collapseWorktree: false, requireExists: false });
    return { root: norm, hash: computeWorkspaceHash(norm, { requireExists: false }) };
  } catch {
    return null;
  }
}

/**
 * 面板读取迁移状态前复核全部仓库记录（用户处理了冲突、跳过项但之后没再打开该仓库时，记录同样会更新）：
 * 移除已解决的冲突与跳过项；待补写的排除尝试补写一次（补写后经 Git 核验）。返回 { changed }
 */
export function reconcileRepoMigrationRecords(tiangongHome, { now = Date.now(), allowGit = false } = {}) {
  const nowMs = Number(now) || Date.now();
  let changed = 0;
  try {
    const follow = readFollowUps(tiangongHome);
    const pendingEntries = isPlainObjectValue(follow?.pendingExcludes) ? Object.entries(follow.pendingExcludes) : [];
    const coveredHashes = new Set();
    for (const [key, entry] of pendingEntries) {
      if (entry?.hash) coveredHashes.add(String(entry.hash));
      if (retryPendingExclude(tiangongHome, key, entry, nowMs, { allowGit }).done) changed += 1;
    }
    const repos = readMigrationStatus(tiangongHome).repos || {};
    for (const [hash, rec] of Object.entries(repos)) {
      if (!isPlainObjectValue(rec) || typeof rec.workspaceRoot !== 'string' || !rec.workspaceRoot) continue;
      // 记录里有待补排除、检查状态里却没有（写检查状态时中断）：按记录补一条再试
      const recPending = Array.isArray(rec.excludePending) ? rec.excludePending.map(String).filter(isPendingRel) : [];
      if (recPending.length > 0 && !coveredHashes.has(hash)) {
        const key = repoKey(resolve(rec.workspaceRoot));
        const entry = { root: rec.workspaceRoot, hash, paths: recPending, excludePath: '', since: nowMs, lastTryAt: 0, code: '' };
        updateFollowUps(tiangongHome, (doc) => { doc.pendingExcludes[key] = entry; });
        if (retryPendingExclude(tiangongHome, key, entry, nowMs, { allowGit }).done) changed += 1;
      }
      if (reconcileRepoRecord(hash, rec.workspaceRoot, tiangongHome, nowMs).changed) changed += 1;
    }
  } catch {
    // 复核失败不影响读取状态
  }
  return { changed };
}

function rememberChecked(absRoot, value) {
  if (!checkedRepos.has(absRoot) && checkedRepos.size >= MAX_CHECKED_REPOS) {
    const oldest = checkedRepos.keys().next().value;
    if (oldest !== undefined) checkedRepos.delete(oldest);
  }
  checkedRepos.set(absRoot, value);
}

/**
 * 读取前调用的轻量检查：仓库没有 .claude/ 目录或其中没有天工文件时只做几次 stat；
 * 有候选文件（含遗留的冲突、跳过项）时按「.claude 目录修改时间 + 候选文件」检查戳判断，戳没变就不再重跑迁移
 * （戳同时记在进程内与天工目录 state/repo-migrate-checks.json，钩子这类短命进程也不重复起 git 子进程、不重写迁移记录）；
 * 因出错跳过的文件每 10 分钟重试一次。另外处理遗留项：
 * - 写不进 .git/info/exclude 的待补条目每轮补写（.claude 已经移空删掉之后同样）
 * - 候选文件没了（用户手工处理了冲突、跳过项）时复核迁移记录，移除已解决的遗留项
 */
export function ensureRepoTiangongMigrated(workspaceRoot, opts = {}) {
  try {
    const root = String(workspaceRoot || '').trim();
    if (!root) return { ok: true, state: 'nothing' };
    if (unsafeMemoryPath(root)) return { ok: false, state: 'invalid_workspace', error: '工作区路径含疑似凭据，已停止迁移' };
    const absRoot = resolve(root);
    const probe = probeLegacyDir(absRoot);
    if (checkedRepos.get(absRoot) === probe.stamp) return { ok: true, state: 'nothing' };
    const nowMs = Number(opts.now) || Date.now();
    const key = repoKey(absRoot);
    const follow = readFollowUps(opts.tiangongHome);
    if (!follow && !probe.hasCandidate) {
      rememberChecked(absRoot, probe.stamp);
      return { ok: true, state: 'nothing' };
    }
    // 待补写的排除：每轮补写，补上之前不缓存检查结论
    const pending = isPlainObjectValue(follow?.pendingExcludes?.[key]) ? follow.pendingExcludes[key] : null;
    const pendingLeft = pending ? !retryPendingExclude(opts.tiangongHome, key, pending, nowMs).done : false;
    const persistedStamp = typeof follow?.repos?.[key] === 'string' ? follow.repos[key] : '';
    const retryAt = Number(follow?.retryAt?.[key] || 0);
    if (!probe.hasCandidate) {
      // 候选文件没了：此前留有冲突或跳过项时复核迁移记录（用户手工处理了遗留项）
      let reconciled = false;
      if (persistedStamp || retryAt) {
        const identity = repoIdentity(absRoot);
        if (identity) reconciled = reconcileRepoRecord(identity.hash, identity.root, opts.tiangongHome, nowMs).changed;
        updateFollowUps(opts.tiangongHome, (doc) => {
          delete doc.repos[key];
          delete doc.retryAt[key];
        });
      }
      if (!pendingLeft) rememberChecked(absRoot, probe.stamp);
      return { ok: true, state: 'nothing', ...(reconciled ? { reconciled: true } : {}) };
    }
    const retryDue = retryAt > 0 && nowMs >= retryAt;
    if (persistedStamp === probe.stamp && !retryDue && !(pending && !pendingLeft)) {
      if (!pendingLeft && !retryAt) rememberChecked(absRoot, probe.stamp);
      return { ok: true, state: 'nothing', unchanged: true };
    }
    const result = migrateRepoTiangongFiles(absRoot, { ...opts, now: nowMs });
    if (result.ok) {
      // 迁移后（含仍有冲突或跳过项的 partial）记下新的检查戳：内容没变就不再重跑；因出错跳过的文件 10 分钟后重试
      const after = probeLegacyDir(absRoot);
      const errorSkips = (result.skipped || []).some((s) => ['error', 'target_link', 'target_ignored', 'target_visible'].includes(s?.reason));
      updateFollowUps(opts.tiangongHome, (doc) => {
        if (after.hasCandidate) doc.repos[key] = after.stamp;
        else delete doc.repos[key];
        if (errorSkips) doc.retryAt[key] = nowMs + ERROR_SKIP_RETRY_MS;
        else delete doc.retryAt[key];
      });
      if (!errorSkips && (result.excludePending || []).length === 0 && !pendingLeft) rememberChecked(absRoot, after.stamp);
    }
    return result;
  } catch (err) {
    return { ok: false, state: 'failed', error: redactCredentialText(err?.message || err) };
  }
}

/**
 * 清空进程内的仓库迁移检查缓存（供单元测试模拟新的钩子进程）
 */
export function resetRepoMigrationCheckCache() {
  checkedRepos.clear();
}

/**
 * 判断仓库相对路径是否为天工过程文件（蓝图、执行板、接力、暂停状态）
 */
export function isRepoProcessFile(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  return REPO_PROCESS_FILE_REL_PATHS.includes(norm);
}

/**
 * 仓库路径分隔无关的比较（供测试与路径匹配复用）
 */
export function toRepoRel(workspaceRoot, absPath) {
  try {
    const rel = relative(resolve(workspaceRoot), resolve(absPath));
    return rel.split(sep).join('/');
  } catch {
    return '';
  }
}
