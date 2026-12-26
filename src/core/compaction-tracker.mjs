/**
 * 会话上下文压缩次数增量统计器（零整文件爆内存，带偏移缓存，全链路 Fail-Open）
 */
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getAntigravityRoot } from './antigravity-db.mjs';
import { isSafeConversationId } from './insights-contract.mjs';
import { getStateKey, markStateKey } from './state.mjs';

const CHECKPOINT_LINE_RE = /"type"\s*:\s*"CHECKPOINT"/;

/**
 * 增量统计 transcript.jsonl 中的 CHECKPOINT（被动/主动压缩）次数
 */
export function countTranscriptCompactions(conversationId, { appDataDir, dataDir, now = Date.now() } = {}) {
  if (!isSafeConversationId(conversationId)) return 0;
  const transcriptPath = join(
    getAntigravityRoot(appDataDir),
    'brain',
    conversationId,
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  if (!existsSync(transcriptPath)) return 0;

  let st;
  try {
    st = statSync(transcriptPath);
  } catch {
    return 0;
  }
  const size = Number(st.size || 0);
  const mtimeMs = Math.floor(Number(st.mtimeMs || 0));
  if (size <= 0) return 0;

  const cacheKey = `${conversationId}::compactionCache`;
  const cached = getStateKey(cacheKey, { dataDir, now });
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs && Number.isFinite(Number(cached.count))) {
    return Number(cached.count) + Math.max(0, Number(cached.tailCount || 0));
  }

  let offset = 0;
  let count = 0;
  if (cached && Number(cached.offset) > 0 && Number(cached.offset) <= size) {
    offset = Number(cached.offset);
    count = Number(cached.count || 0);
  }

  let fd = -1;
  try {
    fd = openSync(transcriptPath, 'r');
    const chunkSize = 256 * 1024;
    const buf = Buffer.allocUnsafe(chunkSize);
    let pos = offset;
    let carryBuf = Buffer.alloc(0);
    let lastCommittedOffset = offset;

    while (pos < size) {
      const toRead = Math.min(chunkSize, size - pos);
      const bytesRead = readSync(fd, buf, 0, toRead, pos);
      if (bytesRead <= 0) break;
      const slice = Buffer.from(buf.subarray(0, bytesRead));
      const combined = carryBuf.length > 0 ? Buffer.concat([carryBuf, slice]) : slice;
      const lastNlByte = combined.lastIndexOf(0x0a);
      if (lastNlByte === -1) {
        carryBuf = combined;
      } else {
        const completeBlock = combined.subarray(0, lastNlByte).toString('utf8');
        const remainder = combined.subarray(lastNlByte + 1);
        const lines = completeBlock.split('\n');
        for (const line of lines) {
          if (line.includes('CHECKPOINT') && CHECKPOINT_LINE_RE.test(line)) {
            count += 1;
          }
        }
        carryBuf = Buffer.from(remainder);
        lastCommittedOffset = pos + bytesRead - remainder.length;
      }
      pos += bytesRead;
    }

    let tailCount = 0;
    const tailText = carryBuf.length > 0 ? carryBuf.toString('utf8') : '';
    if (tailText.trim().endsWith('}') && tailText.includes('CHECKPOINT') && CHECKPOINT_LINE_RE.test(tailText)) {
      tailCount = 1;
    }

    const totalCount = count + tailCount;
    if (cached || totalCount > 0 || size >= 65536) {
      markStateKey(cacheKey, {
        offset: lastCommittedOffset,
        count,
        tailCount,
        size,
        mtimeMs
      }, { dataDir, now });
    }

    return totalCount;
  } catch {
    return count;
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* 忽略关闭异常 */ }
    }
  }
}
