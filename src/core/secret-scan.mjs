/**
 * 天工（TianGong）凭据扫描与清洗的底层工具（方案 §10：存量清洗一次、扫描只报位置与类别）
 * - 数据库：逐表逐文本列扫描与清洗（JSON 文本按逐个字符串 + 键名语境判断，与入库脱敏同一口径）；扫描以只读连接进行，不迁移、不升级库结构
 * - 清洗只改写含凭据的单元格：含凭据的触发器整行删除（凭据片段不作为触发器；单独看不出、连同所属记忆的标题与正文才认得出的同样删除）；
 *   记忆标题脱敏后撞唯一键时加编号后缀
 * - 清洗连接开启 secure_delete，清洗后整理全文检索段并 VACUUM、截断 WAL，避免原文留在空闲页或日志里；备份等库文件一律整理，
 *   在用的库在改写了单元格、字节级扫描有命中或上次待整理时处理
 * - 字节级扫描：直接按字节扫描数据库文件（含 -wal），发现逻辑清洗后仍残留在空闲页里的原文
 * - 文件：文本文件（记忆、备份里的技能与草案、宿主侧缓存）按文本扫描与清洗；只报位置、条数与类别，不回显凭据原文
 * - 零第三方依赖、全链路 Fail-Open
 */

import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, fstatSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { countLegacyClaudeTriggers, invalidateLegacyClaudeTriggers } from './claude-trigger-migration.mjs';
import { inspectServerPayload } from '../modules/dev-servers/credentials.mjs';
import { decodeTextFile } from './text-file-encoding.mjs';
import { checkJsonSource } from './checked-json.mjs';
import { requirePlainPath } from './plain-path.mjs';
import { unsafeToBackupBytes } from './tiangong-home.mjs';
import { DatabaseSync } from 'node:sqlite';
import { atomicWriteFileSync, withFileLockSync } from './atomic-fs.mjs';
import { backupContents, inspectBackup, requireIntegrity, verifyHostWal } from './backup-integrity.mjs';
import { clearCleanupState, readCleanupState, setCleanupState } from './host-cleanup-state.mjs';
import {
  STRUCTURAL_CREDENTIAL_RULE_IDS,
  REDACTION_ERROR_ID,
  findContextualTriggerCredentials,
  findCredentials,
  redactCredentials,
  redactCredentialsDeep
} from './privacy-redact.mjs';

const BYTE_SCAN_CHUNK = 4 * 1024 * 1024;
const MAX_BYTE_SCAN_BYTES = 512 * 1024 * 1024;
const MAX_TEXT_FILE_BYTES = 32 * 1024 * 1024;
const MAX_WALK_FILES = 20000;
const MAX_WALK_DEPTH = 64;
const DB_FILE_RE = /\.(?:db|sqlite|sqlite3)(?:-wal|-journal)?$/i;
const DB_MAIN_FILE_RE = /\.(?:db|sqlite|sqlite3)$/i;
const FTS_TABLE = 'memories_fts';
const CONTEXT_TRIGGER_KINDS = Object.freeze({ command: 0, keyword: 1, path: 2 });

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function looksLikeJson(text) {
  const t = text.trimStart();
  return t.startsWith('{') || t.startsWith('[');
}

function changedLocation(before, after) {
  if (!before || typeof before !== 'object') return false;
  return ['filePath', 'file_path', 'externalRef', 'external_ref', 'workspaceRoot', 'workspace_root']
    .some((key) => Object.hasOwn(before, key) && typeof before[key] === 'string' && before[key] !== after?.[key]);
}

function inspectJson(text, { strict = false, write = false, preserveLayout = false } = {}) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return strict ? { text, failed: true, count: 0, labels: [] } : null;
  }
  try {
    const { duplicate, numbersSafe, serverArgs } = checkJsonSource(text, value);
    const res = serverArgs ? inspectServerPayload(value, { preserveArguments: write }) : redactCredentialsDeep(value);
    if (duplicate || res.failed || (write && res.count && (!numbersSafe || changedLocation(value, res.value)))) {
      return { text, failed: true, count: 0, labels: [] };
    }
    const output = write && res.count
      ? (preserveLayout ? serializeLikeOriginal(text, res.value) : JSON.stringify(res.value))
      : text;
    return { text: output, count: res.count, labels: res.labels || [] };
  } catch {
    return { text, failed: true, count: 0, labels: [] };
  }
}

export function countCellSecrets(raw, { strict = false } = {}) {
  const text = String(raw ?? '');
  if (strict || looksLikeJson(text)) {
    const res = inspectJson(text, { strict });
    if (res && !res.failed) return { count: res.count, labels: res.labels };
    if (res?.failed) {
      const found = findCredentials(text);
      return { failed: true, count: found.length, labels: [...new Set(found.map((f) => f.label))] };
    }
  }
  const found = findCredentials(text);
  return { count: found.length, labels: [...new Set(found.map((f) => f.label))], failed: found.some((f) => f.id === REDACTION_ERROR_ID) };
}

export function redactCell(raw, { strict = false, preserveLayout = false } = {}) {
  const text = String(raw ?? '');
  if (strict || looksLikeJson(text)) {
    const res = inspectJson(text, { strict, write: true, preserveLayout });
    if (res) return res;
  }
  const res = redactCredentials(text);
  if (res.failed) return { text, count: 0, failed: true };
  return { text: res.text, count: res.count };
}

/**
 * 列出库里的内容表：普通表（排除 sqlite_ 内部表与全文检索影子表）与虚拟表
 */
export function listContentTables(db) {
  const rows = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all();
  const virtual = rows.filter((r) => /^CREATE VIRTUAL TABLE/i.test(String(r.sql || ''))).map((r) => String(r.name));
  const tables = rows
    .map((r) => String(r.name))
    .filter((n) => !n.startsWith('sqlite_') && !virtual.includes(n) && !virtual.some((v) => n.startsWith(`${v}_`)));
  return { tables, virtual };
}

function tableHasColumn(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().some((r) => String(r.name) === column);
  } catch {
    return false;
  }
}

/**
 * 库里的触发器连同所属记忆的标题、正文合并识别（与记忆写入、MCP 拒收同一口径）：默认只返回单独看不含凭据、
 * 合并后才认得出的触发器行（单独就含凭据的由逐单元格扫描处理）；includeIndividual 为 true 时两类都返回。
 * memoryId 给定时只看这一条记忆。返回 [{ rowid, memoryId, count, labels, failed? }]（failed 表示识别出错：写入路径照样丢弃，
 * 清洗路径不删、报失败）
 */
export function findContextualTriggerRows(db, { memoryId = 0, includeIndividual = false } = {}) {
  const out = [];
  try {
    if (!tableHasColumn(db, 'memory_triggers', 'value') || !tableHasColumn(db, 'project_memories', 'guidance')) return out;
    const onlyId = Math.trunc(Number(memoryId) || 0);
    const rows = db.prepare(`
      SELECT t.rowid AS rid, t.memory_id AS mid, t.kind AS kind, t.value AS value, m.title AS title, m.guidance AS guidance
      FROM memory_triggers t JOIN project_memories m ON m.id = t.memory_id
      WHERE t.kind IN ('command', 'keyword', 'path')${onlyId > 0 ? ' AND t.memory_id = ?' : ''}
      ORDER BY t.memory_id ASC, t.rowid ASC
    `).all(...(onlyId > 0 ? [onlyId] : []));
    const byMemory = new Map();
    for (const r of rows) {
      const mid = Number(r.mid);
      if (!byMemory.has(mid)) byMemory.set(mid, { title: String(r.title || ''), body: String(r.guidance || ''), items: [] });
      byMemory.get(mid).items.push({ rowid: Number(r.rid), kind: String(r.kind), value: String(r.value ?? '') });
    }
    for (const [memoryId, mem] of byMemory) {
      const items = mem.items.slice().sort((a, b) => (CONTEXT_TRIGGER_KINDS[a.kind] - CONTEXT_TRIGGER_KINDS[b.kind]) || (a.rowid - b.rowid));
      const spans = findContextualTriggerCredentials({ title: mem.title, body: mem.body }, items.map((i) => i.value));
      items.forEach((item, k) => {
        if (spans[k].length === 0) return;
        if (!includeIndividual && findCredentials(item.value).length > 0) return;
        const hit = { rowid: item.rowid, memoryId, count: spans[k].length, labels: [...new Set(spans[k].map((s) => s.label))] };
        if (spans[k].some((s) => s.failed)) hit.failed = true;
        out.push(hit);
      });
    }
  } catch {
    out.incomplete = true;
  }
  return out;
}

/**
 * 在调用方的写事务内删除一条记忆里含凭据的触发器（单独就认得出的与连同标题、正文才认得出的都删；记忆写入、修订、
 * 恢复与库结构升级搬迁触发器后调用，与库内扫描清洗同一口径）。返回删除的行数
 */
export function dropContextualTriggerRows(db, { memoryId = 0 } = {}) {
  let dropped = 0;
  for (const hit of findContextualTriggerRows(db, { memoryId, includeIndividual: true })) {
    try {
      dropped += Number(db.prepare('DELETE FROM memory_triggers WHERE rowid = ?').run(hit.rowid)?.changes || 0);
    } catch {
      // 单行删除失败留给存量清洗处理
    }
  }
  return dropped;
}

/**
 * 只读扫描一个已打开的库：返回 { total, byTable: { 表.列: 条数 }, findings: [{ table, column, rowid, count, labels }] }
 * 单独扫描全文检索的活行，覆盖仅索引里遗留的凭据。
 */
export function scanDatabaseSecrets(db, { maxFindings = 200, includeVirtual = true } = {}) {
  const result = { ok: true, total: 0, byTable: {}, findings: [] };
  const { tables, virtual } = listContentTables(db);
  for (const table of includeVirtual ? [...tables, ...virtual] : tables) {
    try {
      const iter = db.prepare(`SELECT rowid AS __rid, * FROM ${quoteIdent(table)}`).iterate();
      for (const row of iter) {
        for (const [col, val] of Object.entries(row)) {
          if (col === '__rid' || typeof val !== 'string' || !val) continue;
          const res = countCellSecrets(val, { strict: col.endsWith('_json') && val.trim() !== '' });
          if (res.failed) result.ok = false;
          if (res.count <= 0) continue;
          const key = `${table}.${col}`;
          result.byTable[key] = (result.byTable[key] || 0) + res.count;
          result.total += res.count;
          if (result.findings.length < maxFindings) {
            result.findings.push({ table, column: col, rowid: Number(row.__rid), count: res.count, labels: res.labels });
          }
        }
      }
    } catch {
      result.ok = false;
    }
  }
  const triggers = findContextualTriggerRows(db);
  if (triggers.incomplete) result.ok = false;
  for (const hit of triggers) {
    if (hit.failed) result.ok = false;
    const key = 'memory_triggers.value';
    result.byTable[key] = (result.byTable[key] || 0) + hit.count;
    result.total += hit.count;
    if (result.findings.length < maxFindings) {
      result.findings.push({ table: 'memory_triggers', column: 'value', rowid: hit.rowid, count: hit.count, labels: hit.labels });
    }
  }
  try {
    const legacy = countLegacyClaudeTriggers(db);
    if (legacy > 0) {
      result.total += legacy;
      result.byTable['memory_triggers.legacy_claude'] = legacy;
    }
  } catch { result.ok = false; }
  if (!result.ok) result.error = '部分表或字段无法完整检查';
  return result;
}

/**
 * 在调用方的写事务内清洗一个已打开的库（不提交、不整理）：
 * - 含凭据的单元格改写为「[已脱敏:类别]」；JSON 文本展开后逐个字符串清洗
 * - memory_triggers 的触发器取值含凭据时整行删除（凭据片段不作为触发器，也避免改写后撞唯一键）
 * - project_memories 的标题脱敏后与同作用域标题撞唯一键时，加「（#编号）」后缀
 * - 识别出错的单元格与触发器不改写、不删除，记入 failed（不把库里的内容整段换成占位；ok 为 false，调用方不写完成标记、下次重试）
 * 默认单行失败记入 failed 继续处理其余行。宿主库遇写错误立即终止，防止 SQLite 已自动回滚后继续写入。
 * 返回 { redacted, byTable, droppedTriggers, renamedTitles, failed, touchedMemoryIds }
 */
export function redactDatabaseSecrets(db, { stopOnWriteError = false } = {}) {
  const out = { redacted: 0, byTable: {}, droppedTriggers: 0, renamedTitles: 0, failed: [], touchedMemoryIds: [] };
  const touched = new Set();
  const { tables, virtual } = listContentTables(db);
  for (const table of tables) {
    let rows = [];
    try {
      rows = db.prepare(`SELECT rowid AS __rid, * FROM ${quoteIdent(table)}`).all();
    } catch {
      out.failed.push({ table, error: '无法完整读取数据表' });
      continue;
    }
    for (const row of rows) {
      const sets = Object.create(null);
      const counts = Object.create(null);
      const failedCols = [];
      for (const [col, val] of Object.entries(row)) {
        if (col === '__rid' || typeof val !== 'string' || !val) continue;
        const res = redactCell(val, { strict: col.endsWith('_json') && val.trim() !== '' });
        if (res.failed || (res.count && ['file_path', 'external_ref', 'workspace_root'].includes(col))) {
          failedCols.push(col);
          continue;
        }
        if (res.count <= 0) continue;
        sets[col] = res.text;
        counts[col] = res.count;
      }
      if (failedCols.length > 0) {
        out.failed.push({ table, rowid: Number(row.__rid), error: `识别出错，未改写：${failedCols.join('、')}` });
      }
      const cols = Object.keys(sets);
      if (cols.length === 0) continue;
      const rowCount = cols.reduce((n, c) => n + counts[c], 0);
      const record = () => {
        for (const c of cols) out.byTable[`${table}.${c}`] = (out.byTable[`${table}.${c}`] || 0) + counts[c];
        out.redacted += rowCount;
      };
      try {
        if (table === 'memory_triggers' && sets.value !== undefined) {
          db.prepare('DELETE FROM memory_triggers WHERE rowid = ?').run(row.__rid);
          out.droppedTriggers += 1;
          if (row.memory_id !== undefined) touched.add(Number(row.memory_id));
          record();
          continue;
        }
        const update = (values) => db.prepare(
          `UPDATE ${quoteIdent(table)} SET ${cols.map((c) => `${quoteIdent(c)} = ?`).join(', ')} WHERE rowid = ?`
        ).run(...cols.map((c) => values[c]), row.__rid);
        try {
          update(sets);
        } catch (err) {
          if (table === 'project_memories' && sets.title !== undefined && /UNIQUE constraint failed/i.test(String(err?.message || ''))) {
            update({ ...sets, title: `${sets.title}（#${row.id ?? row.__rid}）` });
            out.renamedTitles += 1;
          } else {
            throw err;
          }
        }
        if (table === 'project_memories') touched.add(Number(row.id ?? row.__rid));
        if (table === 'memory_triggers' && row.memory_id !== undefined) touched.add(Number(row.memory_id));
        record();
      } catch (err) {
        if (stopOnWriteError) throw err;
        out.failed.push({ table, rowid: Number(row.__rid), error: '数据库记录更新失败' });
      }
    }
  }
  // 逐单元格清洗之后，再把连同标题、正文才认得出的凭据触发器整行删除（与写入时丢弃同一口径）；识别出错的不删、记失败
  const triggers = findContextualTriggerRows(db);
  if (triggers.incomplete) out.failed.push({ table: 'memory_triggers', error: '触发器读取失败' });
  for (const hit of triggers) {
    if (hit.failed) {
      out.failed.push({ table: 'memory_triggers', rowid: hit.rowid, error: '识别出错，未删除' });
      continue;
    }
    try {
      db.prepare('DELETE FROM memory_triggers WHERE rowid = ?').run(hit.rowid);
      out.droppedTriggers += 1;
      out.redacted += hit.count;
      out.byTable['memory_triggers.value'] = (out.byTable['memory_triggers.value'] || 0) + hit.count;
      touched.add(hit.memoryId);
    } catch (err) {
      if (stopOnWriteError) throw err;
      out.failed.push({ table: 'memory_triggers', rowid: hit.rowid, error: '数据库记录更新失败' });
    }
  }
  // VACUUM 无法移除仍属活行的旧索引。交由调用方从正文和触发器重建，孤立索引行一并移除。
  if (virtual.includes(FTS_TABLE)) {
    try {
      for (const row of db.prepare('SELECT rowid, title, body, extra FROM memories_fts').iterate()) {
        const cells = [row.title, row.body, row.extra].map((v) => countCellSecrets(v));
        const count = cells.reduce((n, c) => n + c.count, 0);
        if (cells.some((c) => c.failed) || (count && (!Number.isSafeInteger(row.rowid) || row.rowid <= 0))) {
          out.failed.push({ table: FTS_TABLE, rowid: row.rowid, error: '索引检查失败' });
        } else if (count && !touched.has(row.rowid)) {
          touched.add(row.rowid);
          out.redacted += count;
          out.byTable[FTS_TABLE] = (out.byTable[FTS_TABLE] || 0) + count;
        }
      }
    } catch {
      out.failed.push({ table: FTS_TABLE, error: '全文检索读取失败' });
    }
  }
  out.touchedMemoryIds = [...touched].filter((id) => Number.isInteger(id) && id > 0);
  return out;
}

function truncated(row) {
  return row?.busy === 0 && row.log === 0 && row.checkpointed === 0;
}

/**
 * 整理库文件：VACUUM 重建（去掉空闲页里的旧内容）后截断 WAL。返回 { vacuumed, checkpointed, error? }
 */
export function compactDatabase(db, { strictWal = false } = {}) {
  const out = { vacuumed: false, checkpointed: false };
  try {
    db.exec('VACUUM;');
    out.vacuumed = true;
  } catch (err) {
    out.error = '数据库读写或整理失败';
  }
  try {
    const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    out.checkpointed = strictWal ? truncated(row) : Number(row?.busy ?? 0) === 0;
  } catch {
    out.checkpointed = false;
  }
  return out;
}

/**
 * 整理全文检索表：合并段并丢弃已删除条目（检索索引里不再残留旧正文的词元）
 */
export function optimizeFtsTable(db, table = FTS_TABLE) {
  try {
    db.prepare(`INSERT INTO ${quoteIdent(table)}(${quoteIdent(table)}) VALUES('optimize')`).run();
    return true;
  } catch {
    return false;
  }
}

export { requirePlainPath };

export function checkDatabasePaths(dbPath, { optional = false } = {}) {
  const main = requirePlainPath(dbPath, { optional });
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const side = requirePlainPath(dbPath + suffix, { optional: true });
    if (!main && side) throw new Error('存在缺少主库的日志');
  }
  return main;
}

const FULL_CLEANUP = { kind: 'full' };
const CHECK_DOCS_FTS = "INSERT INTO docs_fts(docs_fts,rank) VALUES('integrity-check',1)";

function hostCleanupPlan(db) {
  const pending = readCleanupState(db);
  if (pending && pending.kind !== 'full') throw new Error('尚有其他范围的清洗待整理');
  const wal = db.prepare('PRAGMA journal_mode').get().journal_mode === 'wal';
  const mark = tableHasColumn(db, 'schema_meta', 'key');
  // 旧的非 WAL 检索库可在原模式下清洗。无处记录中断的 WAL 库不得开始写入。
  if (wal && !mark) throw new Error('宿主库无法记录待整理状态');
  return { wal, mark, pending: Boolean(pending) };
}

// 可写连接即使只回滚并关闭，也可能替其他命令把 WAL 写回主库。先只读核实范围和提交边界。
function inspectHostWal(path, main) {
  if (requirePlainPath(path + '-journal', { optional: true })?.size) throw new Error('宿主日志待恢复');
  const wal = requirePlainPath(path + '-wal', { optional: true });
  if (!wal?.size) return { wal };
  verifyHostWal(path, { main, wal });
  const db = new DatabaseSync(pathToFileURL(path).href + '?mode=ro', { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; BEGIN');
    const plan = hostCleanupPlan(db);
    if (!plan.wal) throw new Error('宿主日志模式不符');
    requireIntegrity(db);
    return { wal, pending: plan.pending };
  } finally { db.close(); }
}

function checkHostFiles(path, initial, beforeWrite) {
  const main = checkDatabasePaths(path);
  if (main.dev !== initial.dev || main.ino !== initial.ino) throw new Error('宿主库已变化');
  const wal = requirePlainPath(path + '-wal', { optional: true });
  if (beforeWrite) {
    const old = beforeWrite.wal;
    if (main.size !== initial.size || main.mtimeMs !== initial.mtimeMs ||
        (wal?.size ?? 0) !== (old?.size ?? 0) ||
        (old?.size && (old.dev !== wal.dev || old.ino !== wal.ino || old.mtimeMs !== wal.mtimeMs))) {
      throw new Error('宿主日志已变化');
    }
  }
  return wal;
}

function databaseBytesClear(path) {
  return ['', '-wal', '-journal'].every((suffix) => {
    if (suffix && !requirePlainPath(path + suffix, { optional: true })) return true;
    const bytes = scanFileBytes(path + suffix);
    return bytes.ok && bytes.count === 0;
  });
}

// 在同一连接的独占锁内核验整理和截断。零命中的重试也必须走完这段。
function finishHostCleanup(db, path, initial, wal, docsFts) {
  if (checkHostFiles(path, initial)?.size) throw new Error('宿主库尚未整理完成');
  requireIntegrity(db);
  if (docsFts) db.exec(CHECK_DOCS_FTS);
  const scan = scanDatabaseSecrets(db, { maxFindings: 0 });
  if (!scan.ok || scan.total || !databaseBytesClear(path)) throw new Error('宿主库整理后未通过复查');
  clearCleanupState(db, FULL_CLEANUP);
  try {
    if ((wal && !truncated(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get())) ||
        checkHostFiles(path, initial)?.size || readCleanupState(db)) throw new Error('宿主日志截断未完成');
  } catch (err) {
    // 最后一次截断失败时仍持有独占锁。尽力恢复标记，禁止普通复扫把失败当成成功。
    checkHostFiles(path, initial);
    db.exec('BEGIN EXCLUSIVE');
    setCleanupState(db, FULL_CLEANUP);
    db.exec('COMMIT');
    throw err;
  }
}

/**
 * 在 secure_delete 下逐单元格清洗，重建全文检索，整理检索段、VACUUM 并截断 WAL。
 * 备份副本改回单文件日志模式。宿主库（detached=false）保持原日志模式，占用时保留原件待重试。
 * beforeCommit 在写事务内同步核验本次清洗结果，抛错即回滚。整理失败时 ok 为 false。
 */
export function redactDatabaseFile(dbPath, { detached = true, beforeCommit, archive } = {}) {
  let db = null;
  let committed, compact;
  try {
    const initial = checkDatabasePaths(dbPath);
    archive?.verify();
    const prior = !detached && inspectHostWal(dbPath, initial);
    if (prior) checkHostFiles(dbPath, initial, prior);
    db = new DatabaseSync(detached ? dbPath : pathToFileURL(dbPath).href + '?mode=rw');
    // WAL 下单独 BEGIN EXCLUSIVE 仍允许读者持旧快照，提交后才发现无法截断就已来不及回滚。
    // 首次访问前设置连接级独占，持锁到 VACUUM 和检查点结束。
    const exclusive = archive || !detached;
    if (!archive) db.exec(detached ? 'PRAGMA busy_timeout = 3000;' : 'PRAGMA busy_timeout = 100;');
    if (exclusive && db.prepare('PRAGMA locking_mode=EXCLUSIVE').get()?.locking_mode !== 'exclusive') {
      throw new Error('无法独占数据库');
    }
    if (!detached) db.exec('PRAGMA synchronous=FULL; PRAGMA wal_autocheckpoint=0;');
    db.exec('PRAGMA secure_delete = ON;');
    db.exec(exclusive ? 'BEGIN EXCLUSIVE;' : 'BEGIN IMMEDIATE;');
    let res, expected, host, docsFts, allowTriggerGaps = false;
    try {
      if (!detached) {
        const wal = checkHostFiles(dbPath, initial, prior);
        host = hostCleanupPlan(db);
        if (wal?.size) {
          if (prior.pending !== host.pending || !host.wal) throw new Error('宿主日志已变化');
          verifyHostWal(dbPath, { main: initial, wal });
        }
        if (!host.wal) db.exec('PRAGMA journal_size_limit=0');
      }
      if (archive) {
        archive.verify(true);
        requireIntegrity(db);
        if (tableHasColumn(db, 'memory_triggers', 'memory_id')) {
          allowTriggerGaps = Boolean(db.prepare(
            'SELECT min(rowid)=1 AND max(rowid)=count(*) AS contiguous FROM memory_triggers'
          ).get().contiguous);
        }
      }
      res = redactDatabaseSecrets(db, { stopOnWriteError: !detached });
      // 备份和宿主库均不得部分提交。
      if (res.failed.length) {
        db.exec('ROLLBACK;');
        return {
          ok: false, redacted: 0, byTable: {}, droppedTriggers: 0, renamedTitles: 0,
          touchedMemoryIds: [], failed: res.failed, vacuumed: false
        };
      }
      const legacy = invalidateLegacyClaudeTriggers(db);
      res.redacted += legacy.droppedTriggers + legacy.cleanedSnapshots;
      res.droppedTriggers += legacy.droppedTriggers;
      res.touchedMemoryIds = [...new Set([...res.touchedMemoryIds, ...legacy.touchedMemoryIds])];
      const hasFts = Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE name = ?").get(FTS_TABLE));
      if (hasFts && res.redacted > 0 && tableHasColumn(db, 'project_memories', 'guidance')) {
        // 只替换受影响行。旧库未必有完整的附加字段，能从正文和触发器取回的都保留。
        const get = db.prepare('SELECT * FROM project_memories WHERE id = ?');
        const triggers = tableHasColumn(db, 'memory_triggers', 'kind')
          ? db.prepare("SELECT value FROM memory_triggers WHERE memory_id = ? AND kind <> 'fingerprint' ORDER BY rowid")
          : null;
        const put = db.prepare('INSERT INTO memories_fts(rowid, title, body, extra) VALUES (?, ?, ?, ?)');
        for (const id of res.touchedMemoryIds) {
          db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(id);
          const row = get.get(id);
          if (!row) continue;
          const extra = [row.description, row.why, row.how_to_apply, row.category, row.memory_type, row.stack_tag,
            ...(triggers?.all(id) || []).map((t) => t.value)].map((v) => String(v ?? '').trim()).filter(Boolean).join('\n');
          put.run(id, row.title || '', row.guidance || '', extra);
        }
      }
      // 会话检索库采用外部内容表。除触发器增量维护外，重建以清除旧检索段。
      docsFts = listContentTables(db).virtual.includes('docs_fts');
      if (docsFts) {
        db.exec("INSERT INTO docs_fts(docs_fts) VALUES('rebuild')");
        if (!detached) db.exec(CHECK_DOCS_FTS);
      }
      beforeCommit?.(db);
      if (exclusive) {
        const scan = scanDatabaseSecrets(db, { maxFindings: 0 });
        if (!scan.ok || scan.total) throw new Error('库内仍有未清洗的内容');
      }
      if (archive) {
        allowTriggerGaps &&= res.droppedTriggers > 0;
        expected = backupContents(db, listContentTables(db), allowTriggerGaps);
      }
      if (host?.mark) setCleanupState(db, FULL_CLEANUP);
      if (host) checkHostFiles(dbPath, initial);
      db.exec('COMMIT;');
      if (!detached) committed = res;
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch { /* noop */ }
      throw err;
    }
    optimizeFtsTable(db);
    compact = compactDatabase(db, { strictWal: host?.wal });
    if (host?.mark) {
      if (!compact.vacuumed || !compact.checkpointed) throw new Error('宿主库尚未整理完成');
      finishHostCleanup(db, dbPath, initial, host.wal, docsFts);
    }
    const singleFile = !detached || db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode === 'delete';
    if (archive) {
      requireIntegrity(db);
      if (backupContents(db, listContentTables(db), allowTriggerGaps) !== expected) throw new Error('整理后的备份内容不符');
    }
    db.close();
    db = null;
    const check = scanDatabaseFile(dbPath);
    const clear = databaseBytesClear(dbPath);
    return {
      ok: res.failed.length === 0 && compact.vacuumed && compact.checkpointed && singleFile && check.ok && check.total === 0 && clear,
      ...res,
      vacuumed: compact.vacuumed,
      ...(compact.error ? { error: `整理失败：${compact.error}` } : {})
    };
  } catch (err) {
    if (committed) return { ...committed, ok: false, vacuumed: Boolean(compact?.vacuumed),
      reason: 'cleanup_failed', error: '宿主库整理未完成，请稍后重试' };
    const busy = !detached && [5, 6].includes(err?.errcode & 0xff);
    return { ok: false, redacted: 0, byTable: {}, droppedTriggers: 0, renamedTitles: 0, failed: [],
      ...(busy ? { reason: 'database_busy', error: '宿主库占用中，请稍后重试' } : { error: '数据库读写或整理失败' }) };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/**
 * 只读扫描一个库文件（逻辑扫描）：打不开时返回 { ok: false }
 */
export function scanDatabaseFile(dbPath, { maxFindings = 200 } = {}) {
  let db = null;
  try {
    checkDatabasePaths(dbPath);
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 3000;');
    return scanDatabaseSecrets(db, { maxFindings });
  } catch (err) {
    return { ok: false, total: 0, byTable: {}, findings: [], error: '数据库读写或整理失败' };
  } finally {
    try { db?.close(); } catch { /* noop */ }
  }
}

/** 同时检查主库和日志。没有主库时，孤立日志保留并报告，不能触发 SQLite 建库。 */
export function scanDatabaseFamily(path, { maxFindings = 200, residue = true } = {}) {
  const out = { ok: true, dbExists: false, total: 0, byTable: {}, findings: [] };
  try {
    out.dbExists = Boolean(requirePlainPath(path, { optional: true }));
    if (out.dbExists) Object.assign(out, scanDatabaseFile(path, { maxFindings }));
    const labels = new Set();
    let count = 0;
    for (const suffix of ['', '-wal', '-journal', '-shm']) {
      const file = path + suffix;
      if (!requirePlainPath(file, { optional: true })) continue;
      if (!out.dbExists) Object.assign(out, { ok: false, error: '缺少主库，保留孤立日志等待恢复' });
      if (!residue || suffix === '-shm') continue;
      const bytes = scanFileBytes(file);
      if (!bytes.ok) Object.assign(out, { ok: false, error: '库文件或日志未能完整读取' });
      count += bytes.count;
      for (const label of bytes.labels) labels.add(label);
    }
    if (residue) out.residue = { count, labels: [...labels] };
  } catch {
    Object.assign(out, { ok: false, error: '无法检查数据库或日志文件' });
  }
  return out;
}

/**
 * 按字节扫描文件（数据库主文件与 -wal 等）：分块解码为文本后按特征明确的规则查找凭据，用于发现空闲页、日志里的原文残留。
 * 返回 { count, labels, bytes }
 */
export function scanFileBytes(filePath, { maxBytes = MAX_BYTE_SCAN_BYTES } = {}) {
  const out = { ok: true, count: 0, labels: [], bytes: 0 };
  let fd = null;
  try {
    const st = requirePlainPath(filePath);
    const total = Math.min(st.size, maxBytes);
    if (st.size > maxBytes) Object.assign(out, { ok: false, reason: 'byte_limit' });
    fd = openSync(filePath, 'r');
    if (fstatSync(fd).ino !== st.ino) throw new Error('文件已变化');
    const labels = new Set();
    const pending = [];
    let pendingBytes = 0;
    // 块大小只决定 I/O。SQLite 页内的零字节不会出现在 UTF-8 多字节序列、令牌、
    // 认证字段或有效 PEM 文本中。只在这里或文件结尾切分，不在未读完的字段里猜测边界。
    while (out.bytes < total) {
      const len = Math.min(BYTE_SCAN_CHUNK, total - out.bytes);
      const buf = Buffer.allocUnsafe(len);
      if (readSync(fd, buf, 0, len, out.bytes) !== len) throw new Error('文件读取不完整');
      out.bytes += len;
      const end = out.bytes === total ? len : buf.lastIndexOf(0) + 1;
      if (end > 0) {
        const part = buf.subarray(0, end);
        const text = (pending.length ? Buffer.concat([...pending, part]) : part).toString('utf8');
        pending.length = 0;
        pendingBytes = 0;
        for (const hit of findCredentials(text, { only: STRUCTURAL_CREDENTIAL_RULE_IDS })) {
          if (hit.id === REDACTION_ERROR_ID) throw new Error('无法完整识别');
          out.count += 1;
          labels.add(hit.label);
        }
      }
      if (end < len) {
        pendingBytes += len - end;
        if (pendingBytes > MAX_TEXT_FILE_BYTES) {
          out.ok = false;
          out.reason = 'unterminated_field_limit';
          break;
        }
        pending.push(buf.subarray(end));
      }
    }
    out.labels = [...labels];
    if (fstatSync(fd).size !== st.size) throw new Error('文件长度已变化');
  } catch {
    Object.assign(out, { ok: false, reason: 'read_failed' });
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
  return out;
}

/**
 * JSON 与 JSONL 文件按解析后的结构判断（逐个字符串 + 键名语境，与库内 JSON 单元格同一口径；转义引号里的口令也能识别），
 * 解析不了的只作辅助识别，报未完成且不重写。不再对能解析的 JSON 整段文本补扫：跨字段、跨条目拼出来的片段（前一条标题里的命令名 + 后一条的参数）
 * 在库里逐条看不到，补扫会让文件与库的结论不一致，清洗后重建缓存又写回
 */
function jsonKindOf(filePath) {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.json') return 'json';
  if (ext === '.jsonl') return 'jsonl';
  return '';
}

function countTextSecrets(text, jsonKind) {
  if (jsonKind === 'json') return countCellSecrets(text, { strict: true });
  if (jsonKind === 'jsonl') {
    let count = 0;
    let failed = false;
    const labels = new Set();
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const res = countCellSecrets(line, { strict: true });
      count += res.count;
      if (res.failed) failed = true;
      for (const l of res.labels) labels.add(l);
    }
    return { count, labels: [...labels], failed };
  }
  const found = findCredentials(text);
  return { count: found.length, labels: [...new Set(found.map((f) => f.label))], failed: found.some((f) => f.id === REDACTION_ERROR_ID) };
}

/** 保留缩进、换行风格与首尾空白。 */
function serializeLikeOriginal(original, value) {
  const indent = /^[[{]\r?\n([ \t]+)\S/.exec(original.trimStart())?.[1] || '';
  let text = JSON.stringify(value, null, indent);
  if (original.includes('\r\n')) text = text.replaceAll('\n', '\r\n');
  return original.slice(0, original.length - original.trimStart().length) + text + original.slice(original.trimEnd().length);
}

function redactTextContent(text, jsonKind) {
  if (jsonKind === 'jsonl') {
    let count = 0;
    const lines = text.split(/(\r?\n)/);
    for (let i = 0; i < lines.length; i += 2) {
      if (!lines[i].trim()) continue;
      const res = redactCell(lines[i], { strict: true, preserveLayout: true });
      if (res.failed) return { text, count: 0, failed: true };
      lines[i] = res.text;
      count += res.count;
    }
    return { text: count > 0 ? lines.join('') : text, count };
  }
  if (jsonKind === 'json') return redactCell(text, { strict: true, preserveLayout: true });
  return redactCredentials(text);
}

function readTextSource(filePath, maxBytes) {
  const st = requirePlainPath(filePath);
  if (st.size > maxBytes) return { error: 'text_limit' };
  const buf = readFileSync(filePath);
  if (buf.length !== st.size) return { error: 'changed' };
  const bom = buf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]));
  if (!buf.includes(0)) {
    try {
      const text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(buf.subarray(bom ? 3 : 0));
      if (!/[\u0001-\u0008\u000b\u000e-\u001f]/.test(text)) return { text, buf, bom, st, writable: true };
    } catch { /* 尝试识别其他编码，仅扫描 */ }
  }
  // 技能附带的二进制资源不能按普通文本回写。扩展名与二进制特征缺一不可。
  if (/\.(?:bin|png|jpe?g|gif|webp|ico|bmp|woff2?|ttf|otf|pdf|zip|gz|7z|wasm)$/i.test(filePath)
      && (buf.includes(0) || /[\u0001-\u0008\u000b\u000e-\u001f]/.test(buf.toString('latin1')))) {
    return { binary: true, buf, writable: false };
  }
  const decoded = decodeTextFile(buf);
  return decoded.ok && !decoded.text.includes('\0')
    ? { text: decoded.text, writable: false }
    : { text: buf.toString('utf8'), error: 'encoding' };
}

export function scanTextFile(filePath, { maxBytes = MAX_TEXT_FILE_BYTES } = {}) {
  try {
    const src = readTextSource(filePath, maxBytes);
    if (src.binary) {
      // 两种字节对齐都要覆盖，文件头不保证 UTF-16 字符串从偶数位置开始。
      const unsafe = unsafeToBackupBytes(src.buf);
      return unsafe
        ? { ok: false, binary: true, reason: 'binary_review', count: 1, labels: ['二进制附件含疑似凭据或无法完整检查'] }
        : { ok: true, binary: true, count: 0, labels: [] };
    }
    const res = src.text ? countTextSecrets(src.text, jsonKindOf(filePath)) : { count: 0, labels: [] };
    const reason = src.error || (res.failed && 'invalid_content');
    return reason ? { ...res, ok: false, reason } : { ...res, ok: true };
  } catch {
    return { ok: false, count: 0, labels: [], reason: 'read_failed' };
  }
}

/** 只回写无损 UTF-8。与写入方共用锁，替换前重新核对链接、文件身份与完整字节。 */
export function redactTextFile(filePath, { lockPath = '', maxBytes = MAX_TEXT_FILE_BYTES } = {}) {
  const failure = (reason) => ({ changed: false, count: 0, error: true, reason });
  const run = () => {
    const src = readTextSource(filePath, maxBytes);
    if (src.error) return failure(src.error);
    if (src.binary) return failure('binary_review');
    if (!src.text) return { changed: false, count: 0 };
    const kind = jsonKindOf(filePath);
    const res = redactTextContent(src.text, kind);
    if (res.failed) return failure('redaction_error');
    if (res.count <= 0) return { changed: false, count: 0 };
    if (!src.writable) return failure('encoding');
    const check = countTextSecrets(res.text, kind);
    if (check.failed || check.count) return failure('residue');
    const body = Buffer.from(res.text, 'utf8');
    atomicWriteFileSync(filePath, src.bom ? Buffer.concat([src.buf.subarray(0, 3), body]) : body, {
      beforeReplace() {
        const st = requirePlainPath(filePath);
        if (st.dev !== src.st.dev || st.ino !== src.st.ino || !readFileSync(filePath).equals(src.buf)) {
          throw new Error('文件已变化');
        }
      }
    });
    return { changed: true, count: res.count };
  };
  try {
    if (!lockPath) return run();
    requirePlainPath(filePath);
    return withFileLockSync(lockPath, run, { timeoutMs: 3000, staleMs: 30000 });
  } catch {
    return failure('io_error');
  }
}

/** 目录不存在视作空目录。其余未检查项明确回报，调用方不能把部分结果报为干净。 */
export function walkFiles(root, { maxFiles = MAX_WALK_FILES, maxDepth = MAX_WALK_DEPTH, onFailure = () => {} } = {}) {
  const out = [];
  const visit = (dir, depth) => {
    if (depth > maxDepth) return onFailure(dir, 'depth_limit');
    try {
      if (!requirePlainPath(dir, { directory: true, optional: depth === 0 })) return;
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        const file = join(dir, ent.name);
        if (out.length >= maxFiles) return onFailure(dir, 'file_limit');
        if (ent.isDirectory() && !ent.isSymbolicLink()) visit(file, depth + 1);
        else if (ent.isFile()) out.push(file);
        else onFailure(file, 'linked_or_special');
      }
    } catch {
      onFailure(dir, 'read_failed');
    }
  };
  visit(root, 0);
  return out;
}

function directoryInventory(root, options, result) {
  const display = (path) => redactCredentials(relative(root, path).replace(/\\/g, '/')).text || '.';
  const fail = (file, reason) => {
    result.ok = false;
    result.failed++;
    if (result.failures.length < 200) result.failures.push({ file: display(file), reason });
  };
  const files = walkFiles(root, { ...options, onFailure: fail }).filter(file => {
    if (display(file) === relative(root, file).replace(/\\/g, '/')) return true;
    fail(file, 'sensitive_path');
    return false;
  });
  return { files, fail, display };
}

/** 只接管扫描时已确认的普通文件，取 SQLite 独占锁后还要核对同一组文件。 */
function archiveIdentity(file, maxBytes = MAX_BYTE_SCAN_BYTES) {
  const parts = () => ({
    main: requirePlainPath(file),
    wal: requirePlainPath(file + '-wal', { optional: true }),
    journal: requirePlainPath(file + '-journal', { optional: true }),
    shm: requirePlainPath(file + '-shm', { optional: true })
  });
  const files = parts();
  if (Object.values(files).some(st => st && st.size > maxBytes)) throw new Error('备份超出扫描范围');
  const verify = (locked = false) => {
    for (const [kind, current] of Object.entries(parts())) {
      const old = files[kind];
      // 以 WAL 模式完整关闭的单文件库，SQLite 首次取写锁时会创建空 WAL。
      if (locked && kind === 'wal' && !old && current?.size === 0) continue;
      if (old?.dev !== current?.dev || old?.ino !== current?.ino || old?.size !== current?.size ||
          old?.mtimeMs !== current?.mtimeMs) throw new Error('备份已变化');
    }
  };
  return { files, verify };
}

/** 逻辑扫描与字节扫描分别报告不完整。孤立日志不能据此恢复或删除。 */
export function scanDirectorySecrets(root, options = {}) {
  const result = { ok: true, total: 0, files: [], failed: 0, failures: [] };
  const { files, fail, display } = directoryInventory(root, options, result);
  const pending = [];
  for (const file of files) {
    const db = DB_FILE_RE.test(file);
    if (/\.(?:db|sqlite|sqlite3)-shm$/i.test(file)) {
      if (!existsSync(file.slice(0, -4))) fail(file, 'orphan_shm');
      continue;
    }
    let count = 0;
    const labels = new Set();
    if (db) {
      if (DB_MAIN_FILE_RE.test(file)) {
        try {
          const archive = options.archiveDatabases === false ? null : archiveIdentity(file, options.maxBytes);
          const inspected = archive ? inspectBackup(file, archive.files, scanDatabaseSecrets) : { logical: scanDatabaseFile(file) };
          const logical = inspected.logical;
          if (logical) {
            if (!logical.ok) throw new Error('备份未能完整读取');
            for (const f of logical.findings) for (const l of f.labels) labels.add(l);
            count = logical.total;
          }
          archive?.verify();
          if (inspected.pending) pending.push(display(file));
          options.archives?.set(file, archive);
        } catch (err) {
          fail(file, err.code === 'ARCHIVE_LAYOUT_UNVERIFIED' ? 'database_layout_unverified' : 'database_error');
        }
      } else if (!existsSync(file.replace(/-(wal|journal)$/i, ''))) {
        fail(file, 'orphan_journal');
      }
    }
    const res = db ? scanFileBytes(file, options) : scanTextFile(file, options);
    if (!res.ok) {
      fail(file, res.reason);
      if (db) options.archives?.delete(file.replace(/-(wal|journal)$/i, ''));
    }
    for (const label of res.labels) labels.add(label);
    count = Math.max(count, res.count);
    if (count > 0) {
      result.total += count;
      result.files.push({ file: display(file), kind: db ? 'database' : res.binary ? 'binary' : 'text', count, labels: [...labels] });
    }
  }
  // 按备份家族计一项待整理的历史页，不把未知的历史内容冒充凭据命中，也不重复计算日志命中。
  const hits = new Set(result.files.map(item => item.file));
  for (const file of pending) {
    if (hits.has(file) || hits.has(file + '-wal')) continue;
    result.total++;
    result.files.push({ file, kind: 'database', count: 1, labels: ['离线备份历史页待整理'] });
  }
  result.clean = result.ok && result.total === 0;
  return result;
}

/** 清洗命中凭据或仍有历史页的副本，绝不直接修改 SQLite 日志，写回后独立复扫。 */
export function redactDirectorySecrets(root, options = {}) {
  const out = { ok: true, databases: [], textFiles: [], redacted: 0, failed: 0, failures: [] };
  const { files, fail, display } = directoryInventory(root, options, out);
  const archives = new Map();
  const before = scanDirectorySecrets(root, { ...options, archives });
  const hits = new Set(before.files.map((f) => f.file));
  for (const file of files) {
    const name = display(file);
    // 专属归位目录仍纳入前后两次扫描。普通清洗不能先于持锁的归位流程改动暂存库及其伴随文件。
    if (options.readOnlyDir && relative(root, file).split(/[\\/]/, 1)[0].toLowerCase() === options.readOnlyDir.toLowerCase()) {
      if (hits.has(name)) fail(file, 'relocation_pending');
      continue;
    }
    if (DB_MAIN_FILE_RE.test(file)) {
      if (![name, name + '-wal', name + '-journal'].some((n) => hits.has(n))) continue;
      if (!archives.has(file)) {
        fail(file, 'database_error');
        continue;
      }
      const res = redactDatabaseFile(file, { archive: archives.get(file) });
      out.databases.push({ file: name, redacted: res.redacted, ok: res.ok, vacuumed: Boolean(res.vacuumed) });
      out.redacted += Number(res.redacted || 0);
      if (!res.ok) fail(file, 'database_error');
    } else if (!DB_FILE_RE.test(file) && hits.has(name)) {
      const res = redactTextFile(file, options);
      if (res.changed) {
        out.textFiles.push({ file: name, count: res.count });
        out.redacted += res.count;
      } else if (res.error) {
        fail(file, res.reason);
      }
    }
  }
  const after = scanDirectorySecrets(root, options);
  if (!after.clean) {
    out.ok = false;
    out.failed += after.failed;
    out.failures.push(...after.failures.slice(0, Math.max(0, 200 - out.failures.length)));
    out.remaining = after.total;
  }
  return out;
}
