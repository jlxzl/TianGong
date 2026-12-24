/**
 * 天工（TianGong）存量凭据扫描与清洗的总入口（方案 §10；evolution-cli scan-secrets / redact-secrets）
 * - 扫描范围：evolution.db（逐表逐文本列，另按字节扫描库文件与 -wal 的空闲页残留）、天工记忆目录、天工目录 backups/
 *   （旧库备份与备份的技能、草案等文本）、天工目录 evolve-runs/（「天工演进」本轮导出的 scan / evidence 与提炼会话写回的
 *   proposals.json）、插件数据目录里的宿主缓存（待归并线索队列、采集状态、送达索引、拦截事件日志 events.jsonl、
 *   Hook 会话状态 state/*.json）
 * - 扫描严格只读：不迁移旧库、不升级库结构、不写任何文件；只报位置、条数与类别，不回显凭据原文
 * - 清洗：先归并并截断待归并队列，再清洗数据库（secure_delete + VACUUM）、记忆文件、宿主缓存、备份与本轮目录，最后按清洗后的内容
 *   重建目录索引 MEMORY.md 与送达索引；事件日志与会话状态在各自写入方使用的文件锁内改写，不与钩子并发写互相覆盖
 * - 零第三方依赖、全链路 Fail-Open
 */

import { readdirSync, lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { readCleanupState } from './host-cleanup-state.mjs';
import { hostWalNeedsCleanup } from './backup-integrity.mjs';
import { getHomeEvolutionDbPath, getLegacyEvolutionDbPath, getLegacyMigrationMarkerPath, LEGACY_DB_CLAIM_NAME, MIGRATING_DB_NAME } from './evolution-db-location.mjs';
import { redactCredentials } from './privacy-redact.mjs';
import { LEGACY_REPO_FILE_MOVES, REPO_FILE_NAMES } from './repo-tiangong.mjs';
import { EVOLVE_RUNS_DIRNAME } from './evolution-contract.mjs';
import {
  listProjectMemories,
  mergePendingSignalsFile,
  rebuildAllMemoryIndexes,
  redactEvolutionSecrets,
  scanEvolutionSecrets
} from './evolution-store.mjs';
import { getPendingSignalsPath, resolvePluginDataDir } from './friction-log.mjs';
import { LEGACY_DB_STAGING_DIRNAME } from './legacy-db-guard.mjs';
import { redactMemoryFileSecrets, regenerateMemoryDirIndex, scanMemoryFileSecrets } from './memory-service.mjs';
import {
  checkDatabasePaths, redactDatabaseFile, redactDirectorySecrets, redactTextFile, requirePlainPath, scanDatabaseFamily, scanDatabaseSecrets,
  scanDirectorySecrets, scanTextFile, walkFiles
} from './secret-scan.mjs';
import { getTiangongBackupsDir, resolveTiangongHomeForData } from './tiangong-home.mjs';

const MAX_STATE_FILES_SCANNED = 2000;
const CACHE_NAMES = [
  'friction-collector-state.json', 'events.jsonl', 'context-ledger.json', 'cache-stats.json', 'update-state.json',
  'prefix-fingerprints.json', 'model-catalog-cache.json', 'pricing-cache.json', 'byok-state.json', 'quota-samples.json', 'account-timeline.json'
];

function reportPath(path) {
  return redactCredentials(path).text;
}

/** 只枚举明确归天工管理的目录，工作区由调用方显式提供，不依据索引里的任意路径访问仓库。 */
export function listHostCacheEntries(dataDir, {
  workspaceRoot = '', maxStateFiles = MAX_STATE_FILES_SCANNED, onFailure = () => {}
} = {}) {
  const root = resolvePluginDataDir(dataDir);
  const home = resolveTiangongHomeForData(dataDir);
  const entries = [];
  const file = (path, readOnly = false) => {
    try {
      if (!requirePlainPath(path, { optional: true })) return;
      if (reportPath(path) !== path) return onFailure(path, 'sensitive_path');
      entries.push({ file: path, lockPath: readOnly ? '' : path + '.lock', readOnly });
    } catch {
      onFailure(path, 'unsafe_or_unreadable');
    }
  };
  const each = (dir, fn) => {
    try {
      if (!requirePlainPath(dir, { directory: true, optional: true })) return;
      for (const name of readdirSync(dir)) if (fn(join(dir, name), name) === false) break;
    } catch {
      onFailure(dir, 'read_failed');
    }
  };
  file(getPendingSignalsPath(dataDir));
  file(getLegacyMigrationMarkerPath(dataDir), true);
  for (const name of CACHE_NAMES) file(join(root, name));
  each(root, (path, name) => {
    if (/^model-catalog-cache-[a-f0-9]{24}\.json$/.test(name)) file(path);
  });
  file(join(root, 'model-account.json'), true);
  file(join(root, 'settings.json'), true);
  file(join(home, 'config.json'), true);
  each(join(root, 'projects'), (p) => {
    if (!requirePlainPath(p, { directory: true })) return;
    file(join(p, 'memory-index.json'));
    file(join(p, 'external-delivery.json'), true);
    file(join(p, 'external-delivery.json.paused'), true);
    for (const name of ['policy.json', 'workspace-meta.json', 'bridge-state.json', 'repo-memory-sync.json']) file(join(p, name), true);
  });
  let n = 0;
  each(join(root, 'state'), (p, name) => {
    if (!name.endsWith('.json')) return;
    if (++n > maxStateFiles) {
      onFailure(p, 'state_limit');
      return false;
    }
    file(p);
  });
  const tree = (dir, readOnly, accept = () => true) => {
    for (const p of walkFiles(dir, { onFailure })) if (accept(p)) file(p, readOnly);
  };
  tree(join(root, 'diagnostics'), false, (p) => /\.jsonl?$/i.test(p));
  tree(join(root, 'servers'), true);
  tree(join(root, 'evolution-drafts'), true);
  tree(join(root, 'evolve-review'), true);
  tree(join(home, 'skills'), true);
  tree(join(home, 'state'), true, (p) => /\.jsonl?$/i.test(p));
  if (workspaceRoot) {
    for (const name of Object.values(REPO_FILE_NAMES)) file(join(workspaceRoot, '.tiangong', name), true);
    for (const { legacy } of LEGACY_REPO_FILE_MOVES) file(join(workspaceRoot, '.claude', legacy), true);
    file(join(workspaceRoot, '.claude', 'launch.json'), true);
  }
  return entries;
}

export function listHostCacheFiles(dataDir) {
  return listHostCacheEntries(dataDir).map((e) => e.file);
}

function getEvolveRunsDir(dataDir) {
  return join(resolveTiangongHomeForData(dataDir), EVOLVE_RUNS_DIRNAME);
}

function maintainHostCaches(opts, write) {
  const out = { ok: true, total: 0, files: write ? 0 : [], redacted: 0, failed: 0, failures: [] };
  const onFailure = (file, reason) => {
    out.ok = false;
    out.failed++;
    if (out.failures.length < 200) out.failures.push({ file: reportPath(file), reason });
  };
  for (const { file, lockPath, readOnly } of listHostCacheEntries(opts.dataDir, { ...opts, onFailure })) {
    if (write && !readOnly) {
      const res = redactTextFile(file, { lockPath });
      if (res.changed) {
        out.files++;
        out.redacted += res.count;
      } else if (res.error) onFailure(file, res.reason);
      continue;
    }
    const res = scanTextFile(file);
    if (!res.ok) onFailure(file, res.reason);
    if (!res.count) continue;
    out.total += res.count;
    if (write) onFailure(file, 'manual_review');
    else out.files.push({ file, count: res.count, labels: res.labels, readOnly });
  }
  return out;
}

function databaseCount(scan) {
  return scan.total || scan.residue?.count || 0;
}

function hostStamp(path) {
  const main = checkDatabasePaths(path);
  const wal = requirePlainPath(path + '-wal', { optional: true });
  if (requirePlainPath(path + '-journal', { optional: true })?.size) throw new Error('宿主日志待恢复');
  const stamp = file => {
    const st = lstatSync(file, { bigint: true });
    return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('/');
  };
  return { main, wal, version: stamp(path) + ':' + (wal?.size ? stamp(path + '-wal') : '') };
}

function inspectHost(path) {
  const family = hostStamp(path);
  const db = new DatabaseSync(pathToFileURL(path).href + '?mode=ro', { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF; BEGIN');
    const state = readCleanupState(db);
    const check = scanDatabaseFamily(path);
    let pending = state?.kind;
    if (!pending && check.ok && !databaseCount(check) && family.wal?.size &&
        hostWalNeedsCleanup(path, family, view => scanDatabaseSecrets(view, { maxFindings: 0, includeVirtual: false }))) {
      pending = 'history';
    }
    // 除了保护读视图还要检查主库和日志是否被并发检查点或写者改变。
    if (hostStamp(path).version !== family.version) throw new Error('宿主库已变化');
    return { check, pending };
  } finally { db.close(); }
}

/** 仅按既有文件检查宿主的会话检索与额度库，不初始化服务、不改变活动库日志模式。 */
function maintainHostDatabases(dataDir, write) {
  const out = { ok: true, total: 0, redacted: 0, files: [] };
  const dir = join(resolvePluginDataDir(dataDir), 'db');
  try {
    // 首次迁移崩溃留下的副本也可能是唯一的一份。这里与扫描旧库一样只读，
    // 不借存量清洗之名改写无法确认归属的库或孤立日志。
    const dbDir = dirname(getHomeEvolutionDbPath({ dataDir }));
    if (requirePlainPath(dbDir, { directory: true, optional: true })) {
      const copies = new Set(readdirSync(dbDir).map(name => name.replace(/-(?:wal|journal|shm)$/, ''))
        .filter(name => MIGRATING_DB_NAME.test(name)));
      for (const name of copies) {
        const result = scanDatabaseFamily(join(dbDir, name));
        const total = databaseCount(result);
        if (!result.ok || total) out.ok = false;
        out.total += total;
        out.files.push({ file: name, total, ok: result.ok && !total, reason: 'migration_copy_pending' });
      }
    }
    if (!requirePlainPath(dir, { directory: true, optional: true })) return out;
    const files = readdirSync(dir);
    // 认领件只由归位流程持锁处理。普通清洗不得改写、删日志或把中断现场报为干净。
    if (files.some(n => n.replace(/-(?:wal|journal|shm)$/, '') === LEGACY_DB_CLAIM_NAME)) {
      const check = scanDatabaseFamily(join(dir, LEGACY_DB_CLAIM_NAME));
      out.ok = false;
      out.total += databaseCount(check);
      out.files.push({ file: LEGACY_DB_CLAIM_NAME, total: databaseCount(check), ok: false, reason: 'relocation_pending' });
    }
    const names = new Set(files
      .filter((n) => /^(?:search-fts|quota(?:-archive-\d{4})?)\.db(?:-wal|-journal|-shm)?$/.test(n))
      .map((n) => n.replace(/-(?:wal|journal|shm)$/, '')));
    for (const name of names) {
      const path = join(dir, name);
      let status;
      try {
        status = inspectHost(path);
      } catch {
        out.ok = false;
        out.files.push({ file: name, ok: false, total: 0, reason: 'host_database_unverified' });
        continue;
      }
      const { check, pending } = status;
      const total = databaseCount(check);
      if (!total && !pending && check.ok) continue;
      const entry = { file: name, total, ok: check.ok, byTable: check.byTable, residue: check.residue };
      if (pending && (!write || pending === 'search')) {
        entry.ok = false;
        entry.reason = pending === 'search' ? 'search_cleanup_pending' : 'host_cleanup_pending';
      } else if (write && check.ok) {
        const res = redactDatabaseFile(path, { detached: false });
        entry.ok = res.ok;
        if (res.reason) entry.reason = res.reason;
        out.redacted += res.redacted;
      }
      if (!entry.ok) out.ok = false;
      out.total += total;
      out.files.push(entry);
    }
  } catch {
    out.ok = false;
    out.error = '宿主库未完整检查';
  }
  return out;
}

export function scanAllSecrets(opts = {}) {
  const { dataDir } = opts;
  const database = scanEvolutionSecrets({ dataDir, residue: true });
  const memoryFiles = scanMemoryFileSecrets({ dataDir });
  const backups = scanDirectorySecrets(getTiangongBackupsDir(resolveTiangongHomeForData(dataDir)));
  const evolveRuns = scanDirectorySecrets(getEvolveRunsDir(dataDir), { archiveDatabases: false });
  const hostCaches = maintainHostCaches(opts, false);
  const hostDatabases = maintainHostDatabases(dataDir, false);
  const sections = [memoryFiles, backups, evolveRuns, hostCaches, hostDatabases];
  const total = ((database.activeTotal ?? database.total) || database.residue?.count || 0) + (database.legacy ? databaseCount(database.legacy) : 0)
    + sections.reduce((sum, section) => sum + Number(section.total || 0), 0);
  const ok = database.ok && sections.every((s) => s.ok !== false && !s.error && !Number(s.failed));
  return { ok, clean: ok && total === 0, total, database, memoryFiles, backups, evolveRuns, hostCaches, hostDatabases };
}

function regenerateAllDirIndexes(dataDir) {
  try {
    regenerateMemoryDirIndex({ scope: 'global' }, { dataDir });
    const hashes = new Set(listProjectMemories({ dataDir, scope: 'project_private', sourceType: 'native' }).map((m) => m.workspaceHash));
    for (const wsHash of hashes) {
      if (wsHash) regenerateMemoryDirIndex({ scope: 'project_private', workspaceHash: wsHash }, { dataDir });
    }
  } catch {
    // 目录索引重写失败不影响清洗结论
  }
}

/** 清洗后独立复扫。校验未完成和确认有残留都禁止写入迁移完成标记。 */
export function redactAllSecrets(opts = {}) {
  const { dataDir, now = Date.now(), skipIfLocked = false } = opts;
  let usable = false;
  try {
    checkDatabasePaths(getHomeEvolutionDbPath({ dataDir }), { optional: true });
    checkDatabasePaths(getLegacyEvolutionDbPath({ dataDir }), { optional: true });
    usable = true;
  } catch { /* 缺主库的日志和链接留在原位，由复扫报告 */ }
  let pending = {};
  let database = { ok: false, redacted: 0, reason: 'database_unavailable' };
  let memoryFiles = { ok: false, files: 0, redacted: 0, failed: 0 };
  if (usable) {
    try {
      const queue = getPendingSignalsPath(dataDir);
      if (requirePlainPath(queue, { optional: true }) && scanTextFile(queue).ok) {
        pending = mergePendingSignalsFile({ dataDir, now, skipIfLocked, truncateThresholdBytes: 1 });
      }
    } catch {
      pending = { failed: true };
    }
    database = redactEvolutionSecrets({ dataDir, now, skipIfLocked });
    if (database.ok || Array.isArray(database.failed)) {
      memoryFiles = redactMemoryFileSecrets({ dataDir, now, skipIfLocked });
    }
    if (database.ok) {
      regenerateAllDirIndexes(dataDir);
      try { rebuildAllMemoryIndexes({ dataDir, now }); } catch { /* 重建失败可由维护循环重试，以下按实际磁盘复核 */ }
    }
  }
  const hostCaches = maintainHostCaches(opts, true);
  const hostDatabases = maintainHostDatabases(dataDir, true);
  const backups = redactDirectorySecrets(getTiangongBackupsDir(resolveTiangongHomeForData(dataDir)), {
    readOnlyDir: LEGACY_DB_STAGING_DIRNAME
  });
  const evolveRuns = redactDirectorySecrets(getEvolveRunsDir(dataDir), { archiveDatabases: false });
  const after = scanAllSecrets(opts);
  const sections = [database, memoryFiles, hostCaches, backups, evolveRuns, hostDatabases];
  const redacted = sections.reduce((sum, res) => sum + Number(res.redacted || 0), 0);
  return {
    ok: after.clean && !pending?.failed && sections.every((res) => res.ok !== false) && !(Number(memoryFiles.failed) > 0),
    redacted, database,
    memoryFiles: { files: memoryFiles.files, redacted: memoryFiles.redacted, failed: Number(memoryFiles.failed || 0),
      failures: memoryFiles.failures || [] },
    hostCaches, hostDatabases, backups, evolveRuns,
    // 命令口令可能仅剩在尚未整理的历史页中，逻辑复扫为零不能覆盖宿主库清洗失败。
    verification: { ok: after.ok && hostDatabases.ok, clean: after.clean && hostDatabases.ok, total: after.total,
      legacy: after.database.legacy ? databaseCount(after.database.legacy) : 0 },
    pending: { inserted: Number(pending?.inserted || 0), truncated: Boolean(pending?.truncated) }
  };
}
