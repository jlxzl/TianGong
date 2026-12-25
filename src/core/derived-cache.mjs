// 可丢弃的派生数据仅存放在插件私有目录，写入失败不影响本轮统计。
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { atomicWriteFileSync, readFileSyncWithRetry } from './atomic-fs.mjs';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function stamp(path) {
  try {
    const stat = lstatSync(path, { bigint: true });
    return `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`;
  } catch {
    try {
      const stat = lstatSync(path);
      return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    } catch { return ''; }
  }
}
export function readDerived(path) {
  try {
    const s = lstatSync(path);
    if (!s.isFile() || s.size > 32 * 1024 * 1024) return null;
    const { version, data, checksum } = JSON.parse(readFileSyncWithRetry(path));
    return version === 1 && checksum === digest(data) ? data : null;
  } catch { return null; }
}
export function writeDerived(path, data) {
  try {
    const text = JSON.stringify({ version: 1, data, checksum: digest(data) });
    if (Buffer.byteLength(text) <= 32 * 1024 * 1024) atomicWriteFileSync(path, text);
  } catch (err) { process.stderr.write(`[天工] 派生统计缓存写入失败 ${err.code || 'IO'}\n`); }
}
