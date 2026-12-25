/**
 * 天工（TianGong）活跃工程蓝图全局登记表（<dataDir>/state/active-blueprints.json）
 *
 * 职责边界：
 * - 蓝图 init / claim / yield / pause / resume 时原子登记或更新工程摘要
 * - 蓝图 close（completed / abandoned）时自动摘除
 * - 供 Sidecar Supervisor 以 O(活跃工程数) 精准巡检等待换脑的工程，绝不全盘扫盘
 */

import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry, withFileLockSync } from './atomic-fs.mjs';
import { getPluginDataDir } from './settings.mjs';
import { assertManagedFile } from './tiangong-home.mjs';
import { workspaceHash } from './workspace-key.mjs';

const REGISTRY_VERSION = 1;
const MAX_REGISTRY_ENTRIES = 64;

export function getActiveBlueprintsRegistryPath({ dataDir } = {}) {
  return join(getPluginDataDir(dataDir), 'state', 'active-blueprints.json');
}

function normalizeWorkspaceKey(workspaceRoot) {
  const abs = resolve(String(workspaceRoot || '').trim());
  const norm = abs.replace(/\\/g, '/').replace(/\/+$/, '');
  return workspaceHash(norm, { requireExists: false }) || norm.toLowerCase();
}

function readRegistryUnlocked(registryPath, dataRoot) {
  if (!existsSync(registryPath)) {
    return { ok: true, doc: { version: REGISTRY_VERSION, entries: {} } };
  }
  try {
    assertManagedFile(dataRoot, registryPath);
    const raw = readFileSyncWithRetry(registryPath);
    if (raw === null || raw === undefined) {
      return { ok: false, doc: { version: REGISTRY_VERSION, entries: {} } };
    }
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, '') || 'null');
    if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object' && !Array.isArray(parsed.entries)) {
      return { ok: true, doc: { version: REGISTRY_VERSION, entries: parsed.entries } };
    }
  } catch {
    // 损坏或暂不可读时标记 ok:false，调用方不得覆写清空其他活跃工程记录
  }
  return { ok: false, doc: { version: REGISTRY_VERSION, entries: {} } };
}

function writeRegistryUnlocked(registryPath, dataRoot, doc) {
  mkdirSync(dirname(registryPath), { recursive: true });
  assertManagedFile(dataRoot, registryPath);
  const keys = Object.keys(doc.entries);
  if (keys.length > MAX_REGISTRY_ENTRIES) {
    keys
      .sort((a, b) => Number(doc.entries[a]?.updatedAt || 0) - Number(doc.entries[b]?.updatedAt || 0))
      .slice(0, keys.length - MAX_REGISTRY_ENTRIES)
      .forEach((k) => { delete doc.entries[k]; });
  }
  atomicWriteFileSync(registryPath, JSON.stringify({ version: REGISTRY_VERSION, entries: doc.entries }, null, 2) + '\n');
}

function withRegistryLock({ dataDir } = {}, fn) {
  const dataRoot = getPluginDataDir(dataDir);
  const registryPath = getActiveBlueprintsRegistryPath({ dataDir });
  mkdirSync(dirname(registryPath), { recursive: true });
  const lockPath = `${registryPath}.lock`;
  assertManagedFile(dataRoot, lockPath);
  return withFileLockSync(lockPath, () => fn(registryPath, dataRoot), { timeoutMs: 2500, staleMs: 15000 });
}

/**
 * 登记或更新一个活跃工程蓝图摘要
 */
export function registerActiveBlueprint({
  workspaceRoot,
  blueprintPath,
  blueprintId = '',
  title = '',
  projectId = '',
  model = '',
  activeConversationId = '',
  cycleState = 'running',
  paused = false,
  now = Date.now()
} = {}, { dataDir } = {}) {
  const absRoot = String(workspaceRoot || '').trim() ? resolve(String(workspaceRoot).trim()) : '';
  const absBpPath = String(blueprintPath || '').trim() ? resolve(String(blueprintPath).trim()) : '';
  if (!absRoot || !absBpPath) return null;

  const key = normalizeWorkspaceKey(absRoot);
  try {
    return withRegistryLock({ dataDir }, (registryPath, dataRoot) => {
      const readRes = readRegistryUnlocked(registryPath, dataRoot);
      if (!readRes.ok) return null;
      const doc = readRes.doc;
      const prev = doc.entries[key] || {};
      const entry = {
        key,
        workspaceRoot: absRoot,
        blueprintPath: absBpPath,
        blueprintId: String(blueprintId || prev.blueprintId || '').trim(),
        title: String(title || prev.title || '').trim(),
        projectId: String(projectId || prev.projectId || '').trim(),
        model: String(model || prev.model || '').trim(),
        activeConversationId: String(activeConversationId ?? '').trim(),
        cycleState: String(cycleState || 'running').trim(),
        paused: Boolean(paused),
        updatedAt: Number(now) || Date.now()
      };
      doc.entries[key] = entry;
      writeRegistryUnlocked(registryPath, dataRoot, doc);
      return entry;
    });
  } catch {
    return null;
  }
}

/**
 * 工程结束或放弃时从活跃登记表中摘除
 */
export function unregisterActiveBlueprint(workspaceRoot, { dataDir } = {}) {
  const absRoot = String(workspaceRoot || '').trim() ? resolve(String(workspaceRoot).trim()) : '';
  if (!absRoot) return false;
  const key = normalizeWorkspaceKey(absRoot);
  try {
    return withRegistryLock({ dataDir }, (registryPath, dataRoot) => {
      if (!existsSync(registryPath)) return false;
      const readRes = readRegistryUnlocked(registryPath, dataRoot);
      if (!readRes.ok) return false;
      const doc = readRes.doc;
      if (!Object.hasOwn(doc.entries, key)) return false;
      delete doc.entries[key];
      writeRegistryUnlocked(registryPath, dataRoot, doc);
      return true;
    });
  } catch {
    return false;
  }
}

/**
 * 读取所有已登记活跃工程列表（按最近更新时间倒序）
 */
export function listActiveBlueprints({ dataDir } = {}) {
  const dataRoot = getPluginDataDir(dataDir);
  const registryPath = getActiveBlueprintsRegistryPath({ dataDir });
  const { doc } = readRegistryUnlocked(registryPath, dataRoot);
  return Object.values(doc.entries)
    .filter((item) => item && typeof item === 'object' && item.workspaceRoot && item.blueprintPath)
    .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
}

export function getActiveBlueprintRecord(workspaceRoot, { dataDir } = {}) {
  const absRoot = String(workspaceRoot || '').trim() ? resolve(String(workspaceRoot).trim()) : '';
  if (!absRoot) return null;
  const key = normalizeWorkspaceKey(absRoot);
  const dataRoot = getPluginDataDir(dataDir);
  const registryPath = getActiveBlueprintsRegistryPath({ dataDir });
  const { doc } = readRegistryUnlocked(registryPath, dataRoot);
  return Object.hasOwn(doc.entries, key) ? doc.entries[key] : null;
}
