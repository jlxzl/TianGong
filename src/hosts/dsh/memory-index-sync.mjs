/**
 * 记忆送达索引的按需重建。
 *
 * 送达索引（projects/<工作区哈希>/memory-index.json）是宿主侧的派生缓存：
 * Antigravity 由后台维护器周期重建；DSH 没有那个后台进程，所以在「索引缺失」
 * 或「本进程刚写过记忆」时按需重建一次，保证只装 DSH 的用户也能拿到索引。
 *
 * 重建本身是共享实现（evolution-store.rebuildMemoryIndex），这里只做触发与去重。
 */

import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { rebuildMemoryIndex } from '../../core/evolution-store.mjs';
import { getMemoryIndexPathForHook, readMemoryIndexForHook } from '../../modules/quota-guard/memory-delivery-index.mjs';

const dirty = new Set();
const lastBuilt = new Map();
const MIN_REBUILD_INTERVAL_MS = 2000;

function indexPath(dataDir, workspaceHash) {
  try {
    return getMemoryIndexPathForHook(workspaceHash, { dataDir });
  } catch {
    return '';
  }
}

/** 标记某个工作区的索引已过期（记忆写入/修订/删除后调用）。 */
export function markMemoryIndexDirty(workspaceHash) {
  const clean = String(workspaceHash || '').trim();
  if (clean) dirty.add(clean);
}

/** 测试与卸载用：清空进程内标记。 */
export function resetMemoryIndexSync() {
  dirty.clear();
  lastBuilt.clear();
}

/**
 * 保证索引可用：缺失或刚被标记过期时重建一次。
 * @returns {{ rebuilt: boolean, path: string, reason: string }}
 */
export function ensureMemoryIndex(runtime, workspaceHash, options = {}) {
  const clean = String(workspaceHash || '').trim();
  if (!clean) return { rebuilt: false, path: '', reason: 'no_workspace' };
  const dataDir = runtime.host.dataDir;
  const target = indexPath(dataDir, clean);
  if (!target) return { rebuilt: false, path: '', reason: 'no_index_path' };
  const now = Number(options.now) || Date.now();
  const isDirty = dirty.has(clean);
  const exists = existsSync(target);
  let corrupt = false;
  if (exists && !isDirty) {
    // 索引存在不等于可用：截断、非 JSON 或版本不符时按损坏处理并重建一次。
    try {
      corrupt = readMemoryIndexForHook(clean, { dataDir }) === null;
    } catch {
      corrupt = true;
    }
    if (!corrupt) return { rebuilt: false, path: target, reason: 'fresh' };
  }
  const last = lastBuilt.get(clean) || 0;
  if (now - last < MIN_REBUILD_INTERVAL_MS) return { rebuilt: false, path: target, reason: 'throttled' };
  try {
    // 必须带上宿主的共享库根：只给 dataDir 时共享实现会回落到环境变量解析的默认根，
    // 在独立数据目录或自定义 TIANGONG_HOME 下会读到另一份库。
    rebuildMemoryIndex(clean, {
      dataDir,
      ...(runtime.host && runtime.host.tiangongHome ? { tiangongHome: runtime.host.tiangongHome } : {}),
      now
    });
    let fresh = false;
    try {
      fresh = statSync(target).size > 0;
    } catch {
      fresh = false;
    }
    if (!fresh) {
      // 共享实现在落盘失败时会吞错返回；这里以「文件是否真的写出」为准。
      // 未写出时不更新节流时间、不清除脏标记，下一次 pre-step 还会再试。
      runtime.logger.log('memory/index-rebuild-failed', {
        workspaceHash: clean,
        reason: 'no_index_file_written'
      });
      return { rebuilt: false, path: target, reason: 'failed' };
    }
    lastBuilt.set(clean, now);
    dirty.delete(clean);
    const reason = isDirty ? 'dirty' : corrupt ? 'corrupt' : 'missing';
    runtime.logger.log('memory/index-rebuilt', { workspaceHash: clean, exists: fresh, reason });
    return { rebuilt: true, path: target, reason };
  } catch (error) {
    runtime.logger.log('memory/index-rebuild-failed', {
      workspaceHash: clean,
      error: String(error && error.message ? error.message : error)
    });
    return { rebuilt: false, path: target, reason: 'failed' };
  }
}
