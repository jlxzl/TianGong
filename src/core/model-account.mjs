// 只记宿主本轮明确返回的账号摘要，不从历史消费或最近会话猜测。
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { assertManagedFile, readManagedRecord } from './tiangong-home.mjs';
import { withFileLockSync } from './atomic-fs.mjs';

export const sourceDigest = input => createHash('sha256').update(JSON.stringify(input)).digest('hex').slice(0, 24);
const recordPath = dir => join(dir, 'model-account.json');

const validKey = key => typeof key === 'string' && /^[a-f0-9]{24}$/.test(key) ? key : '';
const firstKey = value => validKey(value?.firstKey) || validKey(value?.key);

export function readModelIdentity(dir) {
  try {
    const value = readManagedRecord(dir, recordPath(dir), { maxBytes: 512 }).value;
    return { account: validKey(value?.key), firstAccount: firstKey(value) };
  } catch { return { account: '', firstAccount: '' }; }
}

export function readModelAccount(dir) {
  return readModelIdentity(dir).account;
}

// 账号和目录共用采样起点与锁。异步回退完成时必须仍是同一次观察。
export function observeModelAccount(dir, email, now, startedNs = process.hrtime.bigint()) {
  if (!Number.isFinite(now)) return;
  const key = email ? sourceDigest(['antigravity', email.trim().toLowerCase()]) : '';
  const path = recordPath(dir);
  try {
    assertManagedFile(dir, path + '.lock');
    return withFileLockSync(path + '.lock', () => {
      const record = readManagedRecord(dir, path, { maxBytes: 512 });
      const last = record.value;
      if ((!key && last?.key) || last?.at > now || (last?.at === now && BigInt(last.startedNs || 0) > startedNs)) return;
      // 两次采样之间未必读取设置，旧档的归属不能被第二个账号抢走。
      const stamp = { key, firstKey: firstKey(last) || key, at: now, startedNs: String(startedNs) };
      record.write(stamp);
      return stamp;
    });
  } catch { /* 不因账号快照暂时不可写而阻断配额采样 */ }
}

export function withCurrentObservation(dir, stamp, write) {
  if (!stamp) return;
  const path = recordPath(dir);
  assertManagedFile(dir, path + '.lock');
  return withFileLockSync(path + '.lock', () => {
    const live = readManagedRecord(dir, path, { maxBytes: 512 }).value;
    if (live?.key === stamp.key && live.at === stamp.at && live.startedNs === stamp.startedNs) return write();
  });
}
