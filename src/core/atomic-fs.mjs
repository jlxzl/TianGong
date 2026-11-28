/**
 * 跨平台原子文件读写与轻量文件锁工具
 * - Windows EPERM/EBUSY/EACCES 短退避重试
 * - 读重试区分 ENOENT 与瞬态锁冲突，避免上层 RMW 用空对象覆盖磁盘原文件
 * - 基于 openSync('wx') 的轻量排他文件锁，防止 Swarm 多路并发覆写丢失
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

export function sleepSyncMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, Math.round(ms));
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // 极短回退等待
    }
  }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

/**
 * 带 Windows 瞬态锁重试的同步读文件
 * - 文件不存在（ENOENT）返回 null
 * - 遭遇 EPERM/EBUSY/EACCES 时短退避重试，仍失败则抛出异常（交由调用方决定 Fail-Open 或中止写回）
 */
export function readFileSyncWithRetry(targetPath, { encoding = 'utf8', maxRetries = 5 } = {}) {
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return encoding ? readFileSync(targetPath, encoding) : readFileSync(targetPath);
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      if (attempt < maxRetries && RETRYABLE_CODES.has(err?.code)) {
        sleepSyncMs(10 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
  return null;
}

/**
 * 带 Windows 瞬态锁重试的同步追加写入
 */
export function appendFileSyncWithRetry(targetPath, content, { maxRetries = 6 } = {}) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const isBinary = Buffer.isBuffer(content) || content instanceof Uint8Array;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      if (isBinary) {
        appendFileSync(targetPath, content);
      } else {
        appendFileSync(targetPath, content, 'utf8');
      }
      return;
    } catch (err) {
      if (attempt < maxRetries && RETRYABLE_CODES.has(err?.code)) {
        sleepSyncMs(10 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

/**
 * 轻量排他文件锁（保护跨进程短临界区 Read-Modify-Write）
 */
export function withFileLockSync(lockPath, fn, { timeoutMs = 1500, staleMs = 15000 } = {}) {
  mkdirSync(dirname(lockPath), { recursive: true });
  const nonce = `${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const deadline = Date.now() + timeoutMs;
  let acquired = false;

  while (true) {
    try {
      const fd = openSync(lockPath, 'wx');
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, nonce, at: Date.now() }), 'utf8');
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (err?.code === 'EEXIST') {
        try {
          const raw = readFileSync(lockPath, 'utf8');
          const parsed = raw ? JSON.parse(raw) : null;
          const at = Number(parsed?.at || 0);
          const pid = Number(parsed?.pid || 0);
          const isStale = (at > 0 && Date.now() - at > staleMs) || (pid > 0 && !isPidAlive(pid));
          if (isStale) {
            try { unlinkSync(lockPath); } catch { /* noop */ }
            continue;
          }
        } catch {
          // 锁文件可能正在写入中或已释放，短暂等待后重试
        }
        if (Date.now() >= deadline) {
          throw new Error(`获取文件锁超时：${lockPath}`);
        }
        sleepSyncMs(8 + (randomBytes(1)[0] % 10));
        continue;
      }
      if (RETRYABLE_CODES.has(err?.code) && Date.now() < deadline) {
        sleepSyncMs(10);
        continue;
      }
      throw err;
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        if (existsSync(lockPath)) {
          const raw = readFileSync(lockPath, 'utf8');
          const parsed = raw ? JSON.parse(raw) : null;
          if (!parsed || parsed.nonce === nonce) {
            unlinkSync(lockPath);
          }
        }
      } catch {
        // 清理锁失败忽略
      }
    }
  }
}

/**
 * 以 UTF-8（无 BOM）或原始二进制原子写入文件，避免并发读写截断与 Windows rename 锁冲突
 */
export function atomicWriteFileSync(targetPath, content, { maxRetries = 6 } = {}) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`;
  const tmpPath = `${targetPath}.${suffix}.tmp`;
  const isBinary = Buffer.isBuffer(content) || content instanceof Uint8Array;

  try {
    if (isBinary) {
      writeFileSync(tmpPath, content);
    } else {
      writeFileSync(tmpPath, content, 'utf8');
    }
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        renameSync(tmpPath, targetPath);
        return;
      } catch (err) {
        if (attempt < maxRetries && RETRYABLE_CODES.has(err?.code)) {
          sleepSyncMs(12 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* 清理失败忽略 */ }
    throw err;
  }
}
