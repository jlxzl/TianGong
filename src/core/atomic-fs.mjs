/**
 * 跨平台原子文件写入工具（Windows EPERM/EBUSY 短退避重试 + 失败清理临时文件）
 */

import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // 极短回退等待
    }
  }
}

/**
 * 以 UTF-8（无 BOM）原子写入文件，避免并发读写截断与 Windows rename 锁冲突
 */
export function atomicWriteFileSync(targetPath, content, { maxRetries = 4 } = {}) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const suffix = `${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`;
  const tmpPath = `${targetPath}.${suffix}.tmp`;

  try {
    writeFileSync(tmpPath, content, 'utf8');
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
