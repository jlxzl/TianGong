/**
 * CodeGraph 索引跨项目探测与按需引导文案（宿主中立，零第三方依赖，Fail-Open）
 *
 * 仅做 O(1) 的 .codegraph/codegraph.db 文件存在性检查，不启动任何外部进程：
 * - 工作区未初始化 .codegraph/ 时返回 null，零注入、零写盘；
 * - 命中时返回精确的绝对 projectPath，解决 Antigravity 全局 MCP 无默认项目的问题。
 */

import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_PARENT_HOPS = 2;
const SQLITE_HEADER_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');

function hasSqliteMagicHeader(dbPath) {
  let fd = null;
  try {
    fd = openSync(dbPath, 'r');
    const buf = Buffer.alloc(16);
    const n = readSync(fd, buf, 0, 16, 0);
    return n === 16 && buf.equals(SQLITE_HEADER_MAGIC);
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* 忽略关闭异常 */ }
    }
  }
}

function normalizeCandidateDir(raw) {
  let text = String(raw || '').trim().replace(/^['"]|['"]$/g, '');
  if (!text) return '';
  if (/^file:\/\//i.test(text)) {
    try {
      text = fileURLToPath(text);
    } catch {
      return '';
    }
  }
  try {
    return resolve(text);
  } catch {
    return '';
  }
}

function toPosixPath(p) {
  return String(p || '').replace(/\\/g, '/');
}

/**
 * 在候选工作区路径（及最多向上 2 层父目录）中探测是否存在有效的 .codegraph/codegraph.db
 *
 * @param {string[]} candidates 候选路径列表（如 workspacePaths、workspaceRoot、cwd）
 * @returns {{ found: true, projectPath: string, dbPath: string } | null}
 */
export function detectCodegraphWorkspace(candidates = []) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const visited = new Set();

  for (const raw of candidates) {
    let dir = normalizeCandidateDir(raw);
    if (!dir) continue;

    for (let hop = 0; hop <= MAX_PARENT_HOPS; hop += 1) {
      const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
      if (!visited.has(key)) {
        visited.add(key);
        try {
          const dbPath = join(dir, '.codegraph', 'codegraph.db');
          if (existsSync(dbPath)) {
            const st = statSync(dbPath);
            if (st.isFile() && st.size >= 16 && hasSqliteMagicHeader(dbPath)) {
              return {
                found: true,
                projectPath: toPosixPath(dir),
                dbPath: toPosixPath(dbPath)
              };
            }
          }
        } catch {
          // 单个路径探测失败严格 Fail-Open
        }
      }

      const parent = dirname(dir);
      if (!parent || parent === dir) break;
      dir = parent;
    }
  }

  return null;
}

/**
 * 构造极精简的 CodeGraph 按需引导锚点（含精确 projectPath 与与 read_file / agy-fast 的三段分工边界）
 */
export function formatCodegraphInjectMessage(projectPath, { isSwarmWorker = false, compacted = false } = {}) {
  const cleanPath = toPosixPath(projectPath).trim();
  if (!cleanPath) return '';

  const header = compacted
    ? `【天工压缩后锚点重注·CodeGraph】本工作区（${cleanPath}）存在 .codegraph/ 符号知识图谱（支持实时增量同步，无需手动 sync）。`
    : `【天工 CodeGraph 已索引】本工作区（${cleanPath}）存在 .codegraph/ 符号知识图谱（支持实时增量同步，无需手动 sync）。`;

  if (isSwarmWorker) {
    return [
      header,
      `- 跨文件调用链、符号定位或修改前影响面探索可直接经终端运行 \`codegraph explore "<符号或问题>"\`（返回源码视同已读，不重复 read_file）。`,
      '- 分工边界：已知 1–2 个具体文件/行段直用 `read_file`；字面文本/正则/配置/文档/glob/git 用 `agy-fast` CLI（单次跳过 #skip-codegraph）。'
    ].join('\n');
  }

  return [
    header,
    `- 跨文件调用链、符号定位与修改前影响面探索优先调用 \`codegraph_explore\`（若在 Lazy 列表直接 \`call_mcp_tool(ServerName="codegraph", ToolName="codegraph_explore", Arguments={"query":"...","projectPath":"${cleanPath}"})\`；返回源码视同已读，不重复 read_file）。`,
    '- 分工边界：已知 1–2 个具体文件/行段直用内置 `read_file`；纯字面文本/正则/配置/文档/glob/git 用 `batch_search`（单次跳过 #skip-codegraph）。'
  ].join('\n');
}
