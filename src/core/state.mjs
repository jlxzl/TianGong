/**
 * 天工（TianGong）运行时去重状态存储
 * 采用「按会话独立状态小文件」（${PLUGIN_DATA}/state/<scope>.json）+ 短文件锁内原子 RMW，
 * 避免跨会话与同会话多路并行钩子互相覆盖去重键或自定义子代理登记；保留损坏/缺失 Fail-Open 与 TTL 过期清理。
 */

import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  atomicWriteFileSync,
  readFileSyncWithRetry,
  withFileLockSync
} from './atomic-fs.mjs';
import { getPluginDataDir } from './settings.mjs';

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
  const raw = String(key || '').split('::')[0].trim();
  if (!raw) return 'global';
  const safe = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  if (safe === raw && safe.length > 0) return safe;
  const hash = createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return `${safe || 'scope'}_${hash}`;
}

function readScopeState(filePath, now, { throwOnIoError = false } = {}) {
  let raw;
  try {
    raw = readFileSyncWithRetry(filePath);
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
    const fresh = {};
    for (const [k, v] of Object.entries(keys)) {
      const ts = typeof v === 'number' ? v : Number(v?.ts || 0);
      if (ts > 0 && now - ts <= STATE_TTL_MS) {
        fresh[k] = typeof v === 'number' ? { ts: v } : v;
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
  if (!key) return false;
  const state = loadState({ dataDir, key, now });
  return Object.prototype.hasOwnProperty.call(state.keys, key);
}

export function getStateKey(key, { dataDir, now = Date.now() } = {}) {
  if (!key) return null;
  const state = loadState({ dataDir, key, now });
  return state.keys[key] ?? null;
}

/**
 * 在同作用域文件锁内原子读取并更新指定 key（彻底消除同会话并发 RMW 覆盖丢失）
 * updater 返回 null/undefined 时跳过写入
 */
export function updateStateKey(key, updater, { dataDir, now = Date.now() } = {}) {
  if (!key || typeof updater !== 'function') return false;
  try {
    const filePath = getStatePath(dataDir, key);
    let written = false;
    withFileLockSync(`${filePath}.lock`, () => {
      const state = readScopeState(filePath, now, { throwOnIoError: true });
      const prev = state.keys[key] ?? null;
      const nextMeta = updater(prev);
      if (nextMeta === null || nextMeta === undefined) return;
      state.keys[key] = { ...nextMeta, ts: now };

      const entries = Object.entries(state.keys);
      if (entries.length > MAX_KEYS_PER_SCOPE) {
        entries.sort((a, b) => (b[1]?.ts || 0) - (a[1]?.ts || 0));
        state.keys = Object.fromEntries(entries.slice(0, MAX_KEYS_PER_SCOPE));
      }

      atomicWriteFileSync(filePath, JSON.stringify(state, null, 2) + '\n');
      written = true;
    });
    if (written) pruneStaleStateFiles(getStateDir(dataDir), now);
    return written;
  } catch {
    return false;
  }
}

export function markStateKey(key, meta = {}, { dataDir, now = Date.now() } = {}) {
  return updateStateKey(key, () => meta, { dataDir, now });
}
