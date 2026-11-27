/**
 * 天工（TianGong）运行时去重状态存储
 * 采用「按会话独立状态小文件」（${PLUGIN_DATA}/state/<scope>.json）+ 原子写入，
 * 彻底避免多路 Swarm 并行钩子互相覆盖去重键；同时保留损坏/缺失 Fail-Open 与 TTL 过期清理。
 */

import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { atomicWriteFileSync } from './atomic-fs.mjs';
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

function readScopeState(filePath, now) {
  if (!existsSync(filePath)) return { keys: {} };
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw);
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

export function markStateKey(key, meta = {}, { dataDir, now = Date.now() } = {}) {
  if (!key) return false;
  try {
    const filePath = getStatePath(dataDir, key);
    const state = readScopeState(filePath, now);
    state.keys[key] = { ...meta, ts: now };

    const entries = Object.entries(state.keys);
    if (entries.length > MAX_KEYS_PER_SCOPE) {
      entries.sort((a, b) => (b[1]?.ts || 0) - (a[1]?.ts || 0));
      state.keys = Object.fromEntries(entries.slice(0, MAX_KEYS_PER_SCOPE));
    }

    atomicWriteFileSync(filePath, JSON.stringify(state, null, 2) + '\n');
    pruneStaleStateFiles(getStateDir(dataDir), now);
    return true;
  } catch {
    return false;
  }
}
