/**
 * 轻量磁盘任务看板读取与压缩后重注模块（纯 Markdown，零锁、零哈希、零 CLI 依赖）
 * - 默认路径：<工作区>/.tiangong/task-board.md（压缩恢复时兼容读取 .tiangong/execution-board.md）
 * - 全链路 Fail-Open：文件缺失、越界链接、超体积或编码异常时静默返回 null
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { redactCredentialText } from './privacy-redact.mjs';
import { REPO_REL } from './repo-tiangong.mjs';
import { assertManagedFile } from './tiangong-home.mjs';

const MAX_TASK_BOARD_BYTES = 64 * 1024;
const DEFAULT_EXCERPT_MAX_CHARS = 1800;
const MAX_UNCHECKED_SAMPLES = 6;
const CHECKBOX_RE = /^\s*(?:[-*+]|\d+\.)\s+\[([ xX])\]\s+(.+)$/;

/**
 * 解析 Markdown 任务清单中的已完成与待办条目（自动忽略围栏代码块内的示例）
 */
export function parseTaskBoardCheckboxes(markdown) {
  const lines = String(markdown || '').split(/\r?\n/);
  let inFence = false;
  let doneCount = 0;
  let uncheckedCount = 0;
  const uncheckedSamples = [];

  for (const rawLine of lines) {
    if (/^\s*(?:```|~~~)/.test(rawLine)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = CHECKBOX_RE.exec(rawLine);
    if (!match) continue;
    const checked = match[1].toLowerCase() === 'x';
    if (checked) {
      doneCount += 1;
    } else {
      uncheckedCount += 1;
      if (uncheckedSamples.length < MAX_UNCHECKED_SAMPLES) {
        uncheckedSamples.push(match[2].trim().slice(0, 120));
      }
    }
  }

  return {
    totalItems: doneCount + uncheckedCount,
    doneCount,
    uncheckedCount,
    uncheckedSamples
  };
}

function buildCompactExcerpt(markdown, maxChars = DEFAULT_EXCERPT_MAX_CHARS) {
  const clean = redactCredentialText(String(markdown || '').replace(/^\uFEFF/, '')).trim();
  if (!clean) return { excerpt: '', truncated: false };
  if (clean.length <= maxChars) {
    return { excerpt: clean, truncated: false };
  }
  const headBudget = Math.floor(maxChars * 0.65);
  const tailBudget = Math.max(200, maxChars - headBudget - 40);
  const head = clean.slice(0, headBudget).trimEnd();
  const tail = clean.slice(-tailBudget).trimStart();
  return {
    excerpt: `${head}\n\n...（看板较长已截断，完整内容请 read_file 原文件）...\n\n${tail}`,
    truncated: true
  };
}

/**
 * 读取工作区的轻量任务看板（优先 .tiangong/task-board.md；允许回退读取 .tiangong/execution-board.md）
 */
export function readWorkspaceTaskBoard(workspaceRoot, {
  includeExecutionFallback = true,
  maxChars = DEFAULT_EXCERPT_MAX_CHARS
} = {}) {
  const rootStr = String(workspaceRoot || '').trim();
  if (!rootStr) return null;

  let root;
  try {
    root = resolve(rootStr);
  } catch {
    return null;
  }

  const candidates = [{ relPath: REPO_REL.taskBoard, isTaskBoard: true }];
  if (includeExecutionFallback) {
    candidates.push({ relPath: REPO_REL.board, isTaskBoard: false });
  }

  for (const item of candidates) {
    const absPath = join(root, item.relPath);
    if (!existsSync(absPath)) continue;
    try {
      const stat = assertManagedFile(root, absPath);
      if (!stat || stat.size <= 0 || stat.size > MAX_TASK_BOARD_BYTES) continue;
      const raw = readFileSync(absPath, 'utf8');
      const trimmed = raw.replace(/^\uFEFF/, '').trim();
      if (!trimmed) continue;
      const boxes = parseTaskBoardCheckboxes(trimmed);
      const { excerpt, truncated } = buildCompactExcerpt(trimmed, maxChars);
      const contentHash = createHash('sha256').update(trimmed, 'utf8').digest('hex').slice(0, 16);
      return {
        exists: true,
        isTaskBoard: item.isTaskBoard,
        relPath: item.relPath,
        absPath: absPath.replace(/\\/g, '/'),
        mtimeMs: Math.floor(Number(stat.mtimeMs || 0)),
        contentHash,
        ...boxes,
        excerpt,
        truncated
      };
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * 构造上下文压缩后的轻量任务看板重注消息（严格控制 <= 2.2KB）
 */
export function formatTaskBoardCompactionMessage(board, compactionCount = 1) {
  if (!board?.excerpt) return '';
  const progress = board.totalItems > 0
    ? `（进度 ${board.doneCount}/${board.totalItems}，剩余未勾选 ${board.uncheckedCount} 项）`
    : '';
  return [
    `【天工压缩后锚点重注·任务看板】检测到本会话已触发第 ${compactionCount} 次原生上下文压缩，已从 ${board.relPath} 恢复任务进度与验收锚点${progress}：`,
    board.excerpt,
    '- 续跑提示：请直接按看板中未勾选 `- [ ]` 项继续推进，完成一项同步勾选 `- [x]`；无需重新全仓盘点或切换新会话。'
  ].join('\n');
}
