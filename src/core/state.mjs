/**
 * 天工（TianGong）运行时去重状态存储
 * 采用「按会话独立状态小文件」（${PLUGIN_DATA}/state/<scope>.json）+ 短文件锁内原子 RMW，
 * 避免跨会话与同会话多路并行钩子互相覆盖去重键或自定义子代理登记；保留损坏/缺失 Fail-Open 与 TTL 过期清理。
 */

import { existsSync, lstatSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  atomicWriteFileSync,
  readFileSyncWithRetry,
  withFileLockSync
} from './atomic-fs.mjs';
import { getPluginDataDir } from './settings.mjs';
import { safeSignalIdentifier } from './friction-log.mjs';
import { findContextualTriggerCredentials, redactCredentialsDeep } from './privacy-redact.mjs';

const STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_KEYS_PER_SCOPE = 128;
const MAX_STATE_FILES = 300;

export function getStateDir(dataDir) {
  return join(getPluginDataDir(dataDir), 'state');
}

export function getStatePath(dataDir, key = '') {
  const scope = extractScope(key);
  return join(getStateDir(dataDir), `${scope}.json`);
}

function extractScope(key) {
  const raw = safeSignalIdentifier(String(key || '').split('::')[0].trim());
  if (!raw) return 'global';
  const safe = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  if (safe === raw && safe.length > 0) return safe;
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return `${safe || 'scope'}_${hash}`;
}

// 常见送达状态只有时间戳、数字编号和会话名。逐项验证这个窄结构，含待送正文或陌生字段则走完整检查。
const DELIVERY_ID_FIELDS = new Set(['startIds', 'residentIds', 'reminded', 'behaviorReminded']);
function isPlainDeliveryState(meta) {
  for (const [key, value] of Object.entries(meta)) {
    if ((key === 'ts' || key === 'startAt') && Number.isFinite(value)) continue;
    if (key === 'root' && typeof value === 'string' && safeSignalIdentifier(value) === value) continue;
    if (key === 'pending' && Array.isArray(value) && !value.length) continue;
    if (DELIVERY_ID_FIELDS.has(key) && Array.isArray(value) &&
        value.every((id) => typeof id === 'string' && /^\d{1,16}$/.test(id))) continue;
    return false;
  }
  return true;
}

// 会话绑定是后续读写的目标，不能把占位路径写进绑定。命中时清除绑定，下次按工作区重新发现。
function safeMeta(key, meta) {
  if (String(key).endsWith('::memoryDelivery')) {
    if (isPlainDeliveryState(meta)) return meta;
    if (Array.isArray(meta.pending)) {
      // 旧的单个 trigger 与正文分开存储。只看单字段可能遗漏依赖命令语境的短参数。
      const pending = meta.pending.filter((p) => {
        const value = p?.trigger?.value;
        return !value || !findContextualTriggerCredentials({ body: p.text }, [value])[0].length;
      });
      meta = { ...meta, pending };
    }
  }
  const clean = redactCredentialsDeep(meta);
  if (clean.count && /::blueprintBinding$/.test(key)) return { ts: meta.ts, cleared: true };
  return clean.value;
}

// 所有调用者都由 getStatePath 生成固定两层路径，检查 state 目录与叶文件即可。
// 锁外检查后仍须在锁内复核，杜绝状态目录链接、文件链接和硬链接。
function inspectStatePath(filePath) {
  const parent = lstatSync(dirname(filePath), { throwIfNoEntry: false });
  if (!parent) return 'missing';
  if (!parent.isDirectory() || parent.isSymbolicLink()) return null;
  const file = lstatSync(filePath, { throwIfNoEntry: false });
  if (!file) return 'missing';
  return file.isFile() && !file.isSymbolicLink() && file.nlink <= 1 ? 'file' : null;
}

function readSnapshotBytes(filePath) {
  const kind = inspectStatePath(filePath);
  if (!kind) throw new Error('会话状态路径不安全');
  // 新会话常无文件。缺失的快照也要在锁内复查，期间新建了状态文件就放弃提交。
  return kind === 'missing' ? null : readFileSyncWithRetry(filePath, { encoding: null, maxRetries: 0 });
}

function readScopeState(filePath, now, { throwOnIoError = false, overBudget, onlyKey, rawKey, snapshot } = {}) {
  let raw;
  try {
    if (snapshot) {
      snapshot.bytes = readSnapshotBytes(filePath);
      raw = snapshot.bytes?.toString('utf8') ?? null;
    } else {
      if (!inspectStatePath(filePath)) throw new Error('会话状态路径不安全');
      raw = readFileSyncWithRetry(filePath);
    }
  } catch (err) {
    if (throwOnIoError) throw err;
    return { keys: {} };
  }
  if (raw === null) return { keys: {} };

  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    const keys = parsed && typeof parsed.keys === 'object' && !Array.isArray(parsed.keys)
      ? parsed.keys
      : {};
    const fresh = Object.create(null);
    for (const [k, v] of Object.entries(keys)) {
      if (onlyKey && k !== onlyKey && k !== rawKey) continue;
      const ts = typeof v === 'number' ? v : Number(v?.ts || 0);
      if (ts > 0 && now - ts <= STATE_TTL_MS) {
        if (overBudget?.()) return null;
        const id = onlyKey || safeSignalIdentifier(k);
        fresh[id] = typeof v === 'number' ? { ts: v } : safeMeta(k, v);
      }
    }
    return { keys: fresh };
  } catch {
    // 坏 JSON Fail-Open 回退空对象
    return { keys: {} };
  }
}

function pruneStaleStateFiles(stateDir, now) {
  try {
    if (!existsSync(stateDir)) return;
    const files = readdirSync(stateDir).filter((f) => f.endsWith('.json'));
    if (files.length <= MAX_STATE_FILES) return;
    const stats = [];
    for (const name of files) {
      const full = join(stateDir, name);
      try {
        const st = statSync(full);
        if (now - st.mtimeMs > STATE_TTL_MS) {
          unlinkSync(full);
        } else {
          stats.push({ full, mtimeMs: st.mtimeMs });
        }
      } catch { /* ignore */ }
    }
    if (stats.length > MAX_STATE_FILES) {
      stats.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const item of stats.slice(0, stats.length - MAX_STATE_FILES)) {
        try { unlinkSync(item.full); } catch { /* ignore */ }
      }
    }
  } catch {
    // 清理失败不影响主流程
  }
}

export function loadState({ dataDir, key = '', now = Date.now() } = {}) {
  return readScopeState(getStatePath(dataDir, key), now);
}

export function hasStateKey(key, { dataDir, now = Date.now() } = {}) {
  return getStateKey(key, { dataDir, now }) !== null;
}

export function getStateKey(key, { dataDir, now = Date.now() } = {}) {
  if (!key) return null;
  const onlyKey = safeSignalIdentifier(key);
  const state = readScopeState(getStatePath(dataDir, key), now, { onlyKey, rawKey: key });
  return Object.hasOwn(state.keys, onlyKey) ? state.keys[onlyKey] : null;
}

/**
 * 在同作用域文件锁内原子读取并更新指定 key（彻底消除同会话并发 RMW 覆盖丢失）
 * updater 返回 null/undefined 时跳过写入。
 * 限时送达传入 overBudget 时，updater 须为纯计算。预算内完成状态净化、计算及序列化，
 * 提交时取不等待的锁，逐字节复核原文件；如有并发变化，放弃本次送达。
 */
export function updateStateKey(key, updater, { dataDir, now = Date.now(), overBudget } = {}) {
  if (!key || typeof updater !== 'function') return false;
  try {
    const filePath = getStatePath(dataDir, key);
    // 限时提交由 prepare 在锁外读快照前检查路径，锁内仍复核路径和原字节。
    // 常规更新在锁内才读文件，取锁前须另外检查一次目录。
    if (overBudget ? overBudget() : !inspectStatePath(filePath)) return false;
    const id = safeSignalIdentifier(key);
    const prepare = (snapshot) => {
      const state = readScopeState(filePath, now, { throwOnIoError: true, overBudget, snapshot });
      if (!state || overBudget?.()) return;
      const prev = Object.hasOwn(state.keys, id) ? state.keys[id] : null;
      const nextMeta = updater(prev);
      if (nextMeta === null || nextMeta === undefined) return;
      state.keys[id] = safeMeta(key, { ...nextMeta, ts: now });

      const entries = Object.entries(state.keys);
      if (entries.length > MAX_KEYS_PER_SCOPE) {
        entries.sort((a, b) => (b[1]?.ts || 0) - (a[1]?.ts || 0));
        state.keys = Object.fromEntries(entries.slice(0, MAX_KEYS_PER_SCOPE));
      }

      return JSON.stringify(state, null, 2) + '\n';
    };

    const snapshot = overBudget ? {} : null;
    const prepared = snapshot && prepare(snapshot);
    if (snapshot && (!prepared || overBudget())) return false;
    const written = withFileLockSync(`${filePath}.lock`, () => {
      if (snapshot) {
        const current = readSnapshotBytes(filePath);
        if (current === null ? snapshot.bytes !== null : !snapshot.bytes?.equals(current)) return false;
      }
      const content = prepared || prepare();
      if (!content || overBudget?.()) return false;
      atomicWriteFileSync(filePath, content);
      return true;
    }, snapshot ? { timeoutMs: 0 } : {});
    if (written) pruneStaleStateFiles(getStateDir(dataDir), now);
    return written;
  } catch {
    return false;
  }
}

export function markStateKey(key, meta = {}, { dataDir, now = Date.now() } = {}) {
  return updateStateKey(key, () => meta, { dataDir, now });
}
