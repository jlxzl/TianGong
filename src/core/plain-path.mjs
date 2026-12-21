/**
 * 天工（TianGong）纯文件系统普通路径核验（零数据库依赖）
 * - 从叶子到祖先逐级核对，拒绝符号链接与多硬链接，避免安全围栏等轻量模块被重型依赖污染
 */

import { lstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/** 从叶子到祖先逐级核对，拒绝链接与硬链接，SQLite 打开前连同伴随文件核对。 */
export function requirePlainPath(path, { directory = false, optional = false } = {}) {
  const target = resolve(path);
  const chain = [];
  for (let p = target; dirname(p) !== p; p = dirname(p)) chain.push(p);
  for (const p of chain.reverse()) {
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (optional && !st) return undefined;
    const dir = p !== target || directory;
    if (!st || st.isSymbolicLink() || (dir ? !st.isDirectory() : !st.isFile() || st.nlink !== 1)) {
      throw new Error('文件或目录不可安全访问');
    }
    if (p === target) return st;
  }
  throw new Error('不处理文件系统根目录');
}
