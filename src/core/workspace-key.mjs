/**
 * 天工（TianGong）工作区路径归一化、Git Worktree 主仓折叠与哈希键生成模块
 * 零第三方运行时依赖，供 Dev Servers、项目策略、记忆桥接与演进系统共用
 */

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix, resolve } from 'node:path';

const MAX_DOT_GIT_FILE_BYTES = 64 * 1024;
const MAX_COMMONDIR_FILE_BYTES = 4 * 1024;

/**
 * 在 Windows 上优先使用 native realpath 以还原磁盘真实大小写，异常时回落至标准 realpathSync
 */
function safeRealpath(targetPath) {
  if (typeof realpathSync.native === 'function') {
    try {
      return realpathSync.native(targetPath);
    } catch {
      // 某些虚拟卷或网络路径不支持 native realpath，回退标准实现
    }
  }
  return realpathSync(targetPath);
}

/**
 * 将路径字符串格式化为统一斜杠与 Windows 盘符小写的规范形态
 */
function formatCanonicalPath(rawPath) {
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
  if (/^\/\/[^/]+\/[^/]+\/?$/.test(formatted)) {
    return formatted.replace(/\/+$/, '');
  }
  return formatted.replace(/\/+$/, '');
}

/**
 * 解析目标路径的真实路径；若末段尚不存在，则对最近存在的父目录做 realpath 后拼接剩余段
 */
export function realpathWithNearestAncestor(targetPath) {
  const missingSegments = [];
  let current = resolve(targetPath);

  while (true) {
    let lst;
    try {
      lst = lstatSync(current);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        const parent = dirname(current);
        if (parent === current) {
          throw new Error(`工作目录所在根路径不存在：${targetPath}`);
        }
        missingSegments.unshift(basename(current));
        current = parent;
        continue;
      }
      throw err;
    }

    if (lst.isSymbolicLink()) {
      // 符号链接（含悬空链接）必须解析真实目标，防止借由不存在子段绕过校验
      const realLink = safeRealpath(current);
      return missingSegments.length > 0 ? join(realLink, ...missingSegments) : realLink;
    }

    const realBase = safeRealpath(current);
    return missingSegments.length > 0 ? join(realBase, ...missingSegments) : realBase;
  }
}

/**
 * 尝试通过 worktree 对应的 gitdir 内的 commondir 或标准 /.git/worktrees/<name> 结构还原主仓库根目录
 */
function resolveMainRootFromWorktreeGitDir(gitDirAbs) {
  let realGitDir = gitDirAbs;
  try {
    realGitDir = realpathWithNearestAncestor(gitDirAbs);
  } catch {
    realGitDir = gitDirAbs;
  }
  const canonicalGitDir = formatCanonicalPath(realGitDir);

  // 仅处理 worktrees/<name> 目录，严禁误将 .git/modules/<submodule> 折叠到父仓库
  if (!/(?:^|\/)worktrees\/[^/]+$/i.test(canonicalGitDir)) {
    return '';
  }

  // 1. 优先读取 Git 官方 commondir 文件
  try {
    const commonDirFile = join(realGitDir, 'commondir');
    const st = statSync(commonDirFile);
    if (st.isFile() && st.size > 0 && st.size <= MAX_COMMONDIR_FILE_BYTES) {
      const commonRel = readFileSync(commonDirFile, 'utf8').replace(/^\uFEFF/, '').trim();
      if (commonRel) {
        const commonAbs = resolve(realGitDir, commonRel);
        const commonReal = realpathWithNearestAncestor(commonAbs);
        if (basename(commonReal).toLowerCase() === '.git') {
          const candidateRoot = dirname(commonReal);
          const rootStat = statSync(candidateRoot);
          if (rootStat.isDirectory()) {
            return formatCanonicalPath(realpathWithNearestAncestor(candidateRoot));
          }
        }
      }
    }
  } catch {
    // commondir 读取失败则回退到路径模式解析
  }

  // 2. 回退解析标准 <mainRoot>/.git/worktrees/<name> 结构
  const stdMatch = /^(.*?)\/\.git\/worktrees\/[^/]+$/i.exec(canonicalGitDir);
  if (stdMatch && stdMatch[1]) {
    const candidateRoot = stdMatch[1];
    try {
      const rootStat = statSync(candidateRoot);
      if (rootStat.isDirectory()) {
        return formatCanonicalPath(realpathWithNearestAncestor(candidateRoot));
      }
    } catch {
      return formatCanonicalPath(candidateRoot);
    }
  }

  return '';
}

/**
 * 解析 Git Worktree 对应的主仓库根目录；非 worktree 或异常时 Fail-Open 返回原路径
 */
export function resolveGitMainWorktreeRoot(normalizedPath) {
  if (typeof normalizedPath !== 'string' || !normalizedPath.trim()) {
    return normalizedPath;
  }

  try {
    const canonical = formatCanonicalPath(normalizedPath.trim());

    // 情形 1：路径本身命中 /.git/worktrees/<name>（或其内部子目录）
    const directWtMatch = /^(.*?)\/\.git\/worktrees\/([^/]+)(?:\/.*)?$/i.exec(canonical);
    if (directWtMatch && directWtMatch[1]) {
      const wtGitDir = `${directWtMatch[1]}/.git/worktrees/${directWtMatch[2]}`;
      const fromGitDir = resolveMainRootFromWorktreeGitDir(wtGitDir);
      if (fromGitDir) return fromGitDir;
      try {
        const rootStat = statSync(directWtMatch[1]);
        if (rootStat.isDirectory()) {
          return formatCanonicalPath(realpathWithNearestAncestor(directWtMatch[1]));
        }
      } catch {
        // 目标路径不存在时仍按字面主仓路径回退
      }
      return formatCanonicalPath(directWtMatch[1]);
    }

    // 情形 2：工作区目录下存在 .git 文件且 gitdir 指向 worktrees/<name>
    const dotGitPath = join(canonical, '.git');
    let dotGitStat;
    try {
      dotGitStat = statSync(dotGitPath);
    } catch {
      return normalizedPath;
    }
    if (!dotGitStat.isFile() || dotGitStat.size <= 0 || dotGitStat.size > MAX_DOT_GIT_FILE_BYTES) {
      return normalizedPath;
    }

    const content = readFileSync(dotGitPath, 'utf8').replace(/^\uFEFF/, '');
    const gitDirMatch = /^\s*gitdir\s*:\s*(.+)$/im.exec(content);
    if (!gitDirMatch || !gitDirMatch[1]) {
      return normalizedPath;
    }

    const rawGitDir = gitDirMatch[1].trim();
    if (!rawGitDir) return normalizedPath;

    const absGitDir = resolve(canonical, rawGitDir);
    const resolvedMain = resolveMainRootFromWorktreeGitDir(absGitDir);
    return resolvedMain || normalizedPath;
  } catch {
    return normalizedPath;
  }
}

/**
 * 归一化工作区根目录路径：realpath -> 正斜杠 -> Windows 盘符小写 -> 去尾斜杠 -> 可选 worktree 折叠
 */
export function normalizeWorkspaceRoot(workspaceRoot, { collapseWorktree = true, requireExists = true } = {}) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
    throw new Error('工作区根目录不能为空。');
  }
  const trimmed = workspaceRoot.trim();
  if (trimmed.includes('\0')) {
    throw new Error('工作区根目录包含非法空字节。');
  }

  // 在 POSIX 平台处理仅需纯路径归一化的 Windows 盘符路径（requireExists: false），避免 path.resolve 误拼当前 POSIX 工作目录
  if (process.platform !== 'win32' && !requireExists && /^[A-Za-z]:[\\/]/.test(trimmed)) {
    const slashNorm = trimmed.replace(/\\/g, '/');
    const drive = slashNorm[0].toLowerCase();
    const rawRest = slashNorm.slice(2);
    const normRest = posix.normalize(rawRest.startsWith('/') ? rawRest : `/${rawRest}`);
    const formattedWin = formatCanonicalPath(`${drive}:${normRest}`);
    return collapseWorktree ? resolveGitMainWorktreeRoot(formattedWin) : formattedWin;
  }

  const absPath = resolve(trimmed);

  if (requireExists) {
    let st;
    try {
      st = statSync(absPath);
    } catch {
      throw new Error(`工作区根目录不存在或无法访问：${absPath}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`工作区根目录不是有效目录：${absPath}`);
    }
  }

  let realPath = absPath;
  try {
    realPath = realpathWithNearestAncestor(absPath);
  } catch (err) {
    if (requireExists) throw err;
    realPath = absPath;
  }

  const formatted = formatCanonicalPath(realPath);
  return collapseWorktree ? resolveGitMainWorktreeRoot(formatted) : formatted;
}

/**
 * 计算工作区唯一 16 位十六进制哈希键（Windows 盘符路径或 Windows 平台统一小写后摘要，确保大小写零碰撞）
 */
export function workspaceHash(workspaceRoot, opts) {
  const normalized = normalizeWorkspaceRoot(workspaceRoot, opts);
  const hashInput = (/^[a-z]:\//i.test(normalized) || process.platform === 'win32')
    ? normalized.toLowerCase()
    : normalized;
  return createHash('sha256').update(hashInput, 'utf8').digest('hex').slice(0, 16);
}

function normalizeSlashesAndDotSegments(rawPath) {
  const s = String(rawPath || '').trim().replace(/\\/g, '/').toLowerCase();
  if (!s) return '';
  const drive = /^([a-z]:)(\/.*|$)/.exec(s);
  if (drive) {
    const rest = drive[2] ? posix.normalize(drive[2]) : '';
    return `${drive[1]}${rest}`.replace(/\/+$/, '');
  }
  return posix.normalize(s).replace(/\/+$/, '');
}

/**
 * 判断路径是否位于系统临时目录或代理会话草稿目录（生产态不应登记为业务观察工作区）
 */
export function isEphemeralWorkspacePath(rawPath) {
  let trimmed = String(rawPath || '').trim();
  if (!trimmed) return false;
  // Windows 扩展长度本地盘符前缀（\\?\C:\... 或 \\.\C:\...）剥离后按本地路径判定；
  // 真正 UNC 网络路径（\\server\share、//tmp/project-a、\/tmp/a、/\tmp\a、\\?\UNC\...）绝不折叠为 POSIX /tmp
  if (/^\\\\[?.]\\[a-z]:[\\/]/i.test(trimmed)) {
    trimmed = trimmed.slice(4);
  } else if (/^[\\/]{2}/.test(trimmed)) {
    return false;
  }
  const norm = normalizeSlashesAndDotSegments(trimmed);
  if (!norm) return false;
  if (
    /(?:^|\/)\.gemini\/antigravity\/brain(?:\/|$)/.test(norm) ||
    /(?:^|\/)\.system_generated(?:\/|$)/.test(norm) ||
    /(?:^|\/)appdata\/local\/temp(?:\/|$)/.test(norm) ||
    /^(?:\/private)?\/tmp(?:\/|$)/.test(norm) ||
    /^(?:\/private)?\/var\/folders(?:\/|$)/.test(norm)
  ) {
    return true;
  }
  try {
    const osTmp = normalizeSlashesAndDotSegments(tmpdir());
    // 防止被污染的 TMP/TEMP 指向根目录（如 "/" 或 "c:"）而吞掉整盘工作区
    const tmpSegments = osTmp.split('/').filter(Boolean);
    const safeOsTmp = Boolean(osTmp) && osTmp !== '/' && !/^[a-z]:$/.test(osTmp) && tmpSegments.length >= 2;
    if (safeOsTmp && (norm === osTmp || norm.startsWith(osTmp + '/'))) {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}
