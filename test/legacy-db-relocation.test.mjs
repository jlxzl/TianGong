/**
 * 天工（TianGong）旧库归位第 2 轮边界回归测试（W1 验收第 2 轮缺陷 W1R2-03、04、09、30、31、32）
 * - 备份与新库的凭据只剩在已删除行的空闲页里时同样整理，scan-secrets 清到 0
 * - 跨盘归位删源失败时删掉复制件、不累积未清洗的整库副本；中途退出留在暂存目录里的旧库下一轮收尾
 * - 旧库身份：归位后旧版进程重建的旧库里线索之外的行按迁移后新增处理（diverged 并提示），线索按水位并入，
 *   diverged 期间新库已清理的线索不再插回；Sidecar 归位完成后仍复查旧位置
 * - 改名后写标记失败、之后旧版进程又写旧库：按新库记下的迁移来源补写标记，不卡在 not_migrated
 * - 0.22.3 的桥接水位（.claude/tiangong-memory.json 的真实路径为键）转写后，仓库共享经验不整体重写、不刷新更新时间
 * - 旧版进程按 0.22.3 的建库方式与表结构在独立进程里模拟（helpers/legacy-0223-db.mjs）；全部为合成数据，使用独立临时目录
 */

import './helpers/isolate-tiangong-home.mjs';
process.env.TIANGONG_TEST_SQLITE_SYNC = 'NORMAL';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { LEGACY_DB_STAGING_DIRNAME, relocateTiangongData } from '../src/core/data-relocation.mjs';
import {
  getHomeEvolutionDbPath,
  migrateLegacyEvolutionDb,
  readLegacyMigrationMarker,
  resetEvolutionDbLocationCache
} from '../src/core/evolution-db-location.mjs';
import { listProjectMemories, openEvolutionDb } from '../src/core/evolution-store.mjs';
import { readMigrationStatus } from '../src/core/migration-status.mjs';
import { runProductMigration } from '../src/core/product-migration.mjs';
import { computeRepoMemoryContentHash, getRepoMemorySyncStatePath, syncRepoSharedMemories } from '../src/core/repo-memory-sync.mjs';
import { redactAllSecrets, scanAllSecrets } from '../src/core/secret-maintenance.mjs';
import { scanDirectorySecrets } from '../src/core/secret-scan.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { getTiangongBackupsDir, resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { startSidecar } from '../src/sidecar/main.mjs';
import { spyFsPaths } from './helpers/fs-spy.mjs';
import { getLegacy0223DbPath, legacy0223InsertSignals, openLegacy0223Db, runLegacy0223Writer } from './helpers/legacy-0223-db.mjs';

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

// 合成凭据样本（仅测试用，不对应任何真实账号）
const GH = 'ghp_' + 'L3g4C5y6R7e8S9i0D1u2E3f4R5e6E7p8A9g0';
const GH2 = 'ghp_' + 'N9e8W7d6B5r4E3s2I1d0U9e8F7r6E5e4P3g2';
const T0 = Date.parse('2026-12-13T02:00:00Z');

const simulated = (code) => Object.assign(new Error(`${code}: simulated`), { code });
const norm = (p) => resolve(p).replace(/\\/g, '/').toLowerCase();

function fileContains(p, needle) {
  return existsSync(p) && readFileSync(p).includes(Buffer.from(needle, 'utf8'));
}

function countRows(dbPath, table, where = '1 = 1', ...params) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${where}`).get(...params).c);
  } finally {
    db.close();
  }
}

function listFilesUnder(root) {
  const out = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else out.push(relative(root, p).replace(/\\/g, '/'));
    }
  };
  if (existsSync(root)) walk(root);
  return out.sort();
}

/**
 * 0.22.3 布局的旧库：若干记忆、提案与线索（序号都大于旧版进程重建库里的序号）
 */
function seedLegacyWithData(dataDir, { memories = 6, inbox = 3, signals = 10 } = {}) {
  const db = openLegacy0223Db(dataDir);
  try {
    for (let i = 1; i <= memories; i += 1) {
      db.prepare("INSERT INTO project_memories (scope, workspace_hash, source_type, category, title, guidance, created_ms, updated_ms) VALUES ('global', '', 'native', 'lesson', ?, ?, 1700000000000, 1700000000000)")
        .run(`经验 ${i}`, `第 ${i} 条经验正文`);
    }
    for (let i = 1; i <= inbox; i += 1) {
      db.prepare("INSERT INTO evolution_inbox (created_ms, target_kind, title, rationale, draft_payload_json, dedupe_key) VALUES (1, 'memory_global', ?, '理由', '{}', ?)")
        .run(`提案 ${i}`, `k-seed-${i}`);
    }
    for (let i = 1; i <= signals; i += 1) {
      db.prepare("INSERT INTO friction_signals (uid, ts, signal_type, target) VALUES (?, ?, 'cmd_fail', 'npm test')").run(`seed-${i}`, i);
    }
  } finally {
    db.close();
  }
  return getLegacy0223DbPath(dataDir);
}

// =============================================================================
// W1R2-03 只剩空闲页残留
// =============================================================================

test('W1R2-03 数据归位：旧库的凭据只剩在已删除行的空闲页里时，备份照样整理，字节里不留原文，scan-secrets 为 0', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-r2-residue-'), 'plugin-data');
  const legacy = getLegacy0223DbPath(dataDir);
  const db = openLegacy0223Db(dataDir);
  db.exec('PRAGMA secure_delete = OFF;');
  const ins = db.prepare("INSERT INTO friction_signals (uid, ts, signal_type, target, payload_json) VALUES (?, ?, 'cmd_fail', ?, ?)");
  for (let i = 0; i < 40; i += 1) {
    ins.run(`old-${i}`, i + 1, `npm publish --token ${GH}`, JSON.stringify({ command: `npm publish --token ${GH}`, errorSummary: 'x'.repeat(200) }));
  }
  for (let i = 0; i < 5; i += 1) ins.run(`keep-${i}`, 1000 + i, 'npm test', JSON.stringify({ command: 'npm test' }));
  // 0.22.3 按保留期清理线索（不开 secure_delete）：单元格里已没有凭据，原文只剩在空闲页里
  db.exec("DELETE FROM friction_signals WHERE uid LIKE 'old-%';");
  db.prepare("INSERT INTO project_memories (scope, source_type, category, title, guidance, created_ms, updated_ms) VALUES ('global', 'native', 'lesson', '构建前清缓存', '先删 dist 再构建', 1, 1)").run();
  db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  db.close();
  assert.ok(fileContains(legacy, GH), '前提：旧库的空闲页里留有令牌原文');

  assert.equal(migrateLegacyEvolutionDb({ dataDir }).state, 'migrated');
  const reloc = relocateTiangongData({ dataDir, now: T0 });
  const evo = reloc.report.evolutionDb;
  assert.equal(evo.state, 'moved', JSON.stringify(evo));
  assert.equal(evo.redaction.redacted, 0, '单元格里没有凭据');
  assert.equal(evo.redaction.vacuumed, true, '备份不论改写多少单元格都整理');
  assert.equal(evo.redaction.ok, true);
  const backupDb = join(evo.backupDir, 'evolution.db');
  for (const p of [backupDb, `${backupDb}-wal`, `${backupDb}-journal`]) {
    assert.equal(fileContains(p, GH), false, `备份字节里不得残留原文：${p}`);
  }
  assert.equal(countRows(backupDb, 'friction_signals'), 5, '备份保留全部数据');
  assert.equal(readLegacyMigrationMarker({ dataDir }).backupRedacted, true);
  const scan = scanAllSecrets({ dataDir });
  assert.equal(scan.backups.total, 0);
  assert.equal(scan.total, 0, JSON.stringify({ db: scan.database, backups: scan.backups }));
});

test('W1R2-03 redact-secrets：已有备份与新库的凭据只剩在空闲页里时同样整理，扫描清到 0', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-r2-residue2-'), 'plugin-data');
  seedLegacyWithData(dataDir, { memories: 1, inbox: 0, signals: 1 });
  assert.equal(runProductMigration({ dataDir, now: 1800000000000 }).state, 'migrated');

  // 新库：规则升级前写入、之后被清理掉的含令牌线索只剩在空闲页里
  const home = getHomeEvolutionDbPath({ dataDir });
  const d = new DatabaseSync(home);
  d.exec('PRAGMA secure_delete = OFF;');
  const ins = d.prepare("INSERT INTO friction_signals (uid, ts, signal_type, target, payload_json) VALUES (?, ?, 'cmd_fail', ?, ?)");
  for (let i = 0; i < 40; i += 1) {
    ins.run(`raw-${i}`, 5000 + i, `deploy --token ${GH2}`, JSON.stringify({ command: `deploy --token ${GH2}`, errorSummary: 'y'.repeat(200) }));
  }
  d.exec("DELETE FROM friction_signals WHERE uid LIKE 'raw-%';");
  d.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  d.close();
  assert.ok(fileContains(home, GH2) || fileContains(`${home}-wal`, GH2), '前提：新库字节里留有令牌原文');

  // 已有备份（旧版本归位留下的）：同样只剩空闲页残留
  const oldBackup = join(getTiangongBackupsDir(resolveTiangongHomeForData(dataDir)), '2026-01-01T00-00-00-000Z', 'plugin-data', 'db', 'evolution.db');
  mkdirSync(join(oldBackup, '..'), { recursive: true });
  const b = new DatabaseSync(oldBackup);
  b.exec('PRAGMA secure_delete = OFF; CREATE TABLE friction_signals (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL, target TEXT NOT NULL);');
  const insB = b.prepare('INSERT INTO friction_signals (uid, target) VALUES (?, ?)');
  for (let i = 0; i < 40; i += 1) insB.run(`b-${i}`, `npm publish --token ${GH} ${'z'.repeat(200)}`);
  insB.run('b-keep', 'npm test');
  b.exec("DELETE FROM friction_signals WHERE uid <> 'b-keep';");
  b.close();
  assert.ok(fileContains(oldBackup, GH), '前提：已有备份的空闲页里留有令牌原文');

  const before = scanAllSecrets({ dataDir });
  assert.ok(Number(before.database.residue?.count || 0) > 0, '新库的字节级残留计入扫描');
  assert.ok(before.backups.total > 0, '已有备份的字节级残留计入扫描');

  const res = redactAllSecrets({ dataDir });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.database.vacuumed, true, '新库只有字节级残留时同样整理');
  assert.equal(res.backups.databases.length, 1);
  assert.equal(res.backups.databases[0].vacuumed, true, '已有备份只有字节级残留时同样整理');
  for (const p of [home, `${home}-wal`]) assert.equal(fileContains(p, GH2), false, `新库字节里不得残留原文：${p}`);
  for (const p of [oldBackup, `${oldBackup}-wal`, `${oldBackup}-journal`]) assert.equal(fileContains(p, GH), false, `备份字节里不得残留原文：${p}`);
  assert.equal(countRows(oldBackup, 'friction_signals'), 1, '备份里的数据保留');
  const after = scanAllSecrets({ dataDir });
  assert.equal(after.total, 0, JSON.stringify({ db: after.database, backups: after.backups }));
});

// =============================================================================
// W1R2-04 跨盘归位与暂存
// =============================================================================

test('W1R2-04 跨盘归位时源文件删不掉：删掉复制件返回 busy，连续多轮不累积整库副本；复制件也删不掉时先清洗；占用解除后一次归位完成', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-r2-exdev-'), 'plugin-data');
  const legacy = getLegacy0223DbPath(dataDir);
  legacy0223InsertSignals(dataDir, [
    { uid: 'leak-1', ts: 1, target: `npm publish --token ${GH}` },
    { uid: 'ok-1', ts: 2, target: 'npm test' }
  ]);
  assert.equal(migrateLegacyEvolutionDb({ dataDir }).state, 'migrated');
  const backupsDir = getTiangongBackupsDir(resolveTiangongHomeForData(dataDir));
  const isLegacyMain = (p) => norm(p) === norm(legacy);
  const underBackups = (p) => norm(p).startsWith(`${norm(backupsDir)}/`);
  const rounds = (throwFor, count, offset) => {
    const spy = spyFsPaths([legacy, backupsDir], { throwFor });
    try {
      return Array.from({ length: count }, (_, i) => relocateTiangongData({ dataDir, now: T0 + (offset + i) * 600_000 }).report.evolutionDb);
    } finally {
      spy.restore();
    }
  };
  // 天工目录在另一块盘（改名报 EXDEV），旧版进程仍打开旧库（删除报 EBUSY）
  const crossDiskBusy = (fn, p) => {
    if (isLegacyMain(p) && fn === 'renameSync') return simulated('EXDEV');
    if (isLegacyMain(p) && fn === 'unlinkSync') return simulated('EBUSY');
    return null;
  };
  const first = rounds(crossDiskBusy, 3, 0);
  assert.deepEqual(first.map((r) => r.state), ['busy', 'busy', 'busy'], JSON.stringify(first));
  assert.deepEqual(listFilesUnder(backupsDir), [], '每轮都删掉复制件，备份目录里不留整库副本');
  assert.ok(existsSync(legacy), '旧库留在原地，下次重试');

  // 复制件本身也删不掉：留下的那一份已清洗，再来几轮也只有这一份
  const copyLocked = (fn, p) => crossDiskBusy(fn, p) || (underBackups(p) && /^(unlinkSync|rmSync)$/.test(fn) ? simulated('EBUSY') : null);
  const second = rounds(copyLocked, 3, 3);
  assert.deepEqual(second.map((r) => r.state), ['busy', 'busy', 'busy'], JSON.stringify(second));
  const leftovers = listFilesUnder(backupsDir).filter((f) => /evolution\.db$/.test(f));
  assert.ok(leftovers.length <= 1, `不累积整库副本：${leftovers.join(', ')}`);
  for (const f of leftovers) assert.equal(fileContains(join(backupsDir, f), GH), false, `留下的复制件已清洗：${f}`);
  assert.equal(scanDirectorySecrets(backupsDir).total, 0, '扫描备份目录为 0');

  // 占用解除：丢弃暂存的复制件，一次归位完成，备份只有一份且已清洗
  const done = relocateTiangongData({ dataDir, now: T0 + 10 * 600_000 });
  assert.equal(done.report.evolutionDb.state, 'moved', JSON.stringify(done.report.evolutionDb));
  assert.equal(existsSync(legacy), false);
  const finalDbs = listFilesUnder(backupsDir).filter((f) => /evolution\.db$/.test(f));
  assert.deepEqual(finalDbs, [relative(backupsDir, join(done.report.evolutionDb.backupDir, 'evolution.db')).replace(/\\/g, '/')]);
  assert.equal(existsSync(join(backupsDir, LEGACY_DB_STAGING_DIRNAME)), false, '暂存目录收拾干净');
  assert.equal(scanAllSecrets({ dataDir }).backups.total, 0);
});

test('W1R2-04 跨盘归位成功：复制、核对后删源，清洗整理后落入备份', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-r2-exdev-ok-'), 'plugin-data');
  const legacy = getLegacy0223DbPath(dataDir);
  legacy0223InsertSignals(dataDir, [{ uid: 'leak-1', ts: 1, target: `npm publish --token ${GH}` }]);
  assert.equal(migrateLegacyEvolutionDb({ dataDir }).state, 'migrated');
  // 仅对跨卷那一步注入 EXDEV。同目录内认领不能命中，否则根本没有执行跨卷复制。
  const backupsDir = getTiangongBackupsDir(resolveTiangongHomeForData(dataDir));
  let copies = 0;
  const spy = spyFsPaths([legacy], { observeAll(fn, [src, dest]) {
    if (!src || !dest || !norm(src).startsWith(norm(join(dataDir, 'db')) + '/') || !norm(dest).startsWith(norm(backupsDir) + '/')) return;
    if (fn === 'renameSync') throw simulated('EXDEV');
    if (fn === 'copyFileSync') copies++;
  } });
  let res;
  try {
    res = relocateTiangongData({ dataDir, now: T0 });
  } finally {
    spy.restore();
  }
  const evo = res.report.evolutionDb;
  assert.equal(copies, 1, '必须完成一次真实的跨卷复制');
  assert.equal(evo.state, 'moved', JSON.stringify(evo));
  assert.equal(existsSync(legacy), false);
  const backupDb = join(evo.backupDir, 'evolution.db');
  assert.equal(countRows(backupDb, 'friction_signals'), 1);
  assert.equal(fileContains(backupDb, GH), false);
  assert.equal(evo.redaction.vacuumed, true);
  assert.equal(existsSync(join(getTiangongBackupsDir(resolveTiangongHomeForData(dataDir)), LEGACY_DB_STAGING_DIRNAME)), false);
});

test('W1R2-04 中途退出：暂存目录里留着已删源、还没落入备份的旧库时，下一轮清洗后落入备份，不丢不重', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-r2-staged-'), 'plugin-data');
  const legacy = getLegacy0223DbPath(dataDir);
  legacy0223InsertSignals(dataDir, [{ uid: 's-1', ts: 1, target: `npm publish --token ${GH}` }]);
  assert.equal(migrateLegacyEvolutionDb({ dataDir }).state, 'migrated');
  // 上一轮：旧库已改名进暂存目录，之后进程退出
  const staging = join(getTiangongBackupsDir(resolveTiangongHomeForData(dataDir)), LEGACY_DB_STAGING_DIRNAME);
  mkdirSync(staging, { recursive: true });
  renameSync(legacy, join(staging, 'evolution.db'));

  const r = relocateTiangongData({ dataDir, now: T0 });
  assert.equal(r.report.evolutionDb.state, 'moved', JSON.stringify(r.report.evolutionDb));
  const backupDb = join(r.report.evolutionDb.backupDir, 'evolution.db');
  assert.equal(countRows(backupDb, 'friction_signals'), 1, '暂存件完整落入备份');
  assert.equal(fileContains(backupDb, GH), false, '落入前已清洗');
  assert.equal(existsSync(staging), false);
  assert.equal(readLegacyMigrationMarker({ dataDir }).backedUpTo, r.report.evolutionDb.backupDir);
  assert.equal(relocateTiangongData({ dataDir, now: T0 + 600_000 }).report.evolutionDb.state, 'nothing', '不重复落入');
});

test('W1R2-04 暂存目录被换成指向天工目录之外的链接：不跟随、不动链接目标里的文件，旧库留在原地', () => {
  resetEvolutionDbLocationCache();
  const base = makeTempDir('tg-r2-staging-link-');
  const dataDir = join(base, 'plugin-data');
  const legacy = getLegacy0223DbPath(dataDir);
  legacy0223InsertSignals(dataDir, [{ uid: 's-1', ts: 1, target: 'npm test' }]);
  assert.equal(migrateLegacyEvolutionDb({ dataDir }).state, 'migrated');
  const outside = join(base, 'outside');
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'evolution.db'), 'not ours', 'utf8');
  const backupsDir = getTiangongBackupsDir(resolveTiangongHomeForData(dataDir));
  mkdirSync(backupsDir, { recursive: true });
  symlinkSync(outside, join(backupsDir, LEGACY_DB_STAGING_DIRNAME), 'junction');

  const r = relocateTiangongData({ dataDir, now: T0 });
  assert.equal(r.report.evolutionDb.state, 'failed', JSON.stringify(r.report.evolutionDb));
  assert.equal(r.report.evolutionDb.error, 'staging_dir_not_plain');
  assert.equal(readFileSync(join(outside, 'evolution.db'), 'utf8'), 'not ours', '链接目标里的文件不动');
  assert.deepEqual(readdirSync(outside), ['evolution.db']);
  assert.ok(existsSync(legacy), '旧库留在原地');
});

// =============================================================================
// W1R2-09 / 31 旧库身份与线索并入水位
// =============================================================================

test('W1R2-09 归位后旧版进程重建旧库并写入提案与记忆：按迁移后新增处理，记 diverged、旧库留在原地；线索照常并入，已清理的不再插回', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-r2-recreated-'), 'plugin-data');
  const legacy = seedLegacyWithData(dataDir);
  assert.equal(migrateLegacyEvolutionDb({ dataDir }).state, 'migrated');
  const first = relocateTiangongData({ dataDir, now: T0 });
  assert.equal(first.report.evolutionDb.state, 'moved', JSON.stringify(first.report.evolutionDb));
  assert.equal(existsSync(legacy), false);
  const backupsDir = getTiangongBackupsDir(resolveTiangongHomeForData(dataDir));
  const backupsAfterFirst = listFilesUnder(backupsDir);

  // 旧版进程（更新时没停的旧 Sidecar）在独立进程里写：旧库被它按 0.22.3 的方式重建，序号从 1 开始，小于迁移时的序号
  runLegacy0223Writer(dataDir, 'inbox', { proposal: { title: '旧进程归位后新增的提案', dedupeKey: 'k-after-reloc' } });
  runLegacy0223Writer(dataDir, 'memory', { memory: { title: '旧进程归位后新增的记忆', guidance: '旧进程写入的经验', workspaceHash: 'w' } });
  runLegacy0223Writer(dataDir, 'signals', { signals: [{ uid: 'after-reloc-1', ts: 5 }] });
  assert.ok(existsSync(legacy));

  const second = relocateTiangongData({ dataDir, now: T0 + 600_000 });
  const evo = second.report.evolutionDb;
  assert.equal(evo.state, 'diverged', JSON.stringify(evo));
  assert.equal(evo.reason, 'legacy_recreated');
  assert.deepEqual(evo.tables, ['evolution_inbox', 'project_memories']);
  assert.deepEqual(evo.rows, { evolution_inbox: 1, project_memories: 1 });
  assert.equal(second.done, false);
  assert.ok(existsSync(legacy), '提案与记忆不在新库里：旧库留在原地，不移进备份');
  assert.deepEqual(listFilesUnder(backupsDir), backupsAfterFirst, '没有新的备份');
  const home = getHomeEvolutionDbPath({ dataDir });
  assert.equal(countRows(home, 'friction_signals', 'uid = ?', 'after-reloc-1'), 1, '线索照常并入');
  const status = readMigrationStatus(resolveTiangongHomeForData(dataDir)).relocation;
  assert.equal(status.status, 'pending');
  assert.equal(status.evolutionDb.state, 'diverged', '迁移状态记 diverged，面板据此提示');
  assert.deepEqual(status.evolutionDb.rows, { evolution_inbox: 1, project_memories: 1 });

  // diverged 期间：新库按保留期清理掉这条线索后，下一轮不再插回；旧版进程新写的线索照常并入
  const h = new DatabaseSync(home);
  h.prepare('DELETE FROM friction_signals WHERE uid = ?').run('after-reloc-1');
  h.close();
  runLegacy0223Writer(dataDir, 'signals', { signals: [{ uid: 'after-reloc-2', ts: 6 }] });
  const third = relocateTiangongData({ dataDir, now: T0 + 1_200_000 });
  assert.equal(third.report.evolutionDb.state, 'diverged');
  assert.equal(countRows(home, 'friction_signals', 'uid = ?', 'after-reloc-1'), 0, '已清理的线索不再插回');
  assert.equal(countRows(home, 'friction_signals', 'uid = ?', 'after-reloc-2'), 1);
});

test('W1R2-31 迁移后旧版进程又往旧库写了提案（diverged）：每轮只并入水位之后的线索，新库清理掉的线索不再被插回', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-r2-diverged-'), 'plugin-data');
  const legacy = seedLegacyWithData(dataDir, { memories: 1, inbox: 0, signals: 10 });
  assert.equal(migrateLegacyEvolutionDb({ dataDir }).state, 'migrated');
  runLegacy0223Writer(dataDir, 'inbox', { proposal: { title: '旧进程迁移后新增的提案', dedupeKey: 'k-after-mig' } });

  const r1 = relocateTiangongData({ dataDir, now: T0 });
  assert.equal(r1.report.evolutionDb.state, 'diverged', JSON.stringify(r1.report.evolutionDb));
  assert.equal(r1.report.evolutionDb.reason, 'written_after_migration');
  assert.deepEqual(r1.report.evolutionDb.tables, ['evolution_inbox']);
  assert.deepEqual(r1.report.evolutionDb.rows, { evolution_inbox: 1 });
  assert.ok(existsSync(legacy));

  // 新库按保留期清理掉 5 条迁移来的线索；旧版进程又写了 1 条
  const home = getHomeEvolutionDbPath({ dataDir });
  const h = new DatabaseSync(home);
  const victims = h.prepare('SELECT uid FROM friction_signals ORDER BY id LIMIT 5').all().map((row) => row.uid);
  h.prepare(`DELETE FROM friction_signals WHERE uid IN (${victims.map(() => '?').join(',')})`).run(...victims);
  h.close();
  runLegacy0223Writer(dataDir, 'signals', { signals: [{ uid: 'after-div-1', ts: 99 }] });

  const r2 = relocateTiangongData({ dataDir, now: T0 + 600_000 });
  assert.equal(r2.report.evolutionDb.state, 'diverged');
  assert.equal(r2.report.evolutionDb.mergedSignals, 1, '只并入水位之后的那一条');
  const r3 = relocateTiangongData({ dataDir, now: T0 + 1_200_000 });
  assert.equal(r3.report.evolutionDb.state, 'diverged');
  assert.equal(r3.report.evolutionDb.mergedSignals, 0);
  assert.equal(countRows(home, 'friction_signals', `uid IN (${victims.map(() => '?').join(',')})`, ...victims), 0, '新库已清理的线索不再插回');
  assert.equal(countRows(home, 'friction_signals', 'uid = ?', 'after-div-1'), 1);
  assert.equal(readLegacyMigrationMarker({ dataDir }).signalWatermark.id, 11, '并入水位记进标记');
});

// =============================================================================
// W1R2-30 标记缺失后旧版进程又写旧库
// =============================================================================

function migrateWithMarkerWriteFailure(dataDir) {
  const spy = spyFsPaths([join(dataDir, 'db')], { throwFor: (fn, p) => (/^(writeFileSync|renameSync)$/.test(fn) && p.includes('migrated.json') ? simulated('EPERM') : null) });
  try {
    return migrateLegacyEvolutionDb({ dataDir });
  } finally {
    spy.restore();
  }
}

test('W1R2-30 改名后写标记失败、之后旧版进程又往旧库写线索：按新库记下的迁移来源补写标记，线索并入后归位，不卡在 not_migrated', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-r2-marker-sig-'), 'plugin-data');
  const legacy = seedLegacyWithData(dataDir);
  const mig = migrateWithMarkerWriteFailure(dataDir);
  assert.equal(mig.state, 'migrated');
  assert.equal(mig.markerMissing, true);
  runLegacy0223Writer(dataDir, 'signals', { signals: [{ uid: 'after-marker-1', ts: 50 }] });

  const r = relocateTiangongData({ dataDir, now: T0 });
  assert.equal(r.report.evolutionDb.state, 'moved', JSON.stringify(r.report.evolutionDb));
  const marker = readLegacyMigrationMarker({ dataDir });
  assert.equal(marker.repaired, true);
  assert.ok(marker.legacyDbId, '补写的标记带旧库身份');
  assert.equal(countRows(getHomeEvolutionDbPath({ dataDir }), 'friction_signals', 'uid = ?', 'after-marker-1'), 1);
  assert.equal(existsSync(legacy), false);
  assert.equal(relocateTiangongData({ dataDir, now: T0 + 600_000 }).report.evolutionDb.state, 'nothing');
});

test('W1R2-30 改名后写标记失败、之后旧版进程又往旧库写提案：补写标记后记 diverged 提示，不卡在 not_migrated', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-r2-marker-inbox-'), 'plugin-data');
  const legacy = seedLegacyWithData(dataDir);
  assert.equal(migrateWithMarkerWriteFailure(dataDir).markerMissing, true);
  runLegacy0223Writer(dataDir, 'inbox', { proposal: { title: '标记缺失期间旧进程新增的提案', dedupeKey: 'k-marker' } });

  for (const offset of [0, 600_000]) {
    const r = relocateTiangongData({ dataDir, now: T0 + offset });
    assert.equal(r.report.evolutionDb.state, 'diverged', JSON.stringify(r.report.evolutionDb));
    assert.equal(r.report.evolutionDb.reason, 'written_after_migration');
    assert.deepEqual(r.report.evolutionDb.tables, ['evolution_inbox']);
  }
  assert.equal(readLegacyMigrationMarker({ dataDir }).repaired, true);
  assert.ok(existsSync(legacy));
  assert.equal(readMigrationStatus(resolveTiangongHomeForData(dataDir)).relocation.evolutionDb.state, 'diverged');
});

test('W1R2-30 新库不是从旧库迁出的（没有迁移来源记录）而旧位置出现旧版进程建的库：补写标记但不认定是同一个库，提案记 diverged、线索并入', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-r2-marker-fresh-'), 'plugin-data');
  // 全新安装：旧位置没有库，新库直接新建
  openEvolutionDb({ dataDir }).close();
  runLegacy0223Writer(dataDir, 'inbox', { proposal: { title: '旧进程写的提案', dedupeKey: 'k-fresh' } });
  runLegacy0223Writer(dataDir, 'signals', { signals: [{ uid: 'fresh-legacy-1', ts: 7 }] });

  const r = relocateTiangongData({ dataDir, now: T0 });
  assert.equal(r.report.evolutionDb.state, 'diverged', JSON.stringify(r.report.evolutionDb));
  assert.equal(r.report.evolutionDb.reason, 'legacy_recreated');
  assert.deepEqual(r.report.evolutionDb.tables, ['evolution_inbox']);
  assert.equal(countRows(getHomeEvolutionDbPath({ dataDir }), 'friction_signals', 'uid = ?', 'fresh-legacy-1'), 1);
  assert.equal(readLegacyMigrationMarker({ dataDir }).legacyDbId, '', '不认定是同一个库');
});

// =============================================================================
// W1R2-32 桥接水位转写
// =============================================================================

test('W1R2-32 0.22.3 的桥接水位（.claude/tiangong-memory.json 的真实路径为键）转写后，仓库共享经验不整体重写、不刷新更新时间，库里缺的条目补上', async () => {
  resetEvolutionDbLocationCache();
  const base = makeTempDir('tg-r2-bridge-');
  const dataDir = join(base, 'plugin-data');
  const repo = join(base, 'Repo');
  mkdirSync(join(repo, '.claude'), { recursive: true });
  const entries = [
    { title: '仓库坑：构建前先清缓存', guidance: '构建前先删除 obj 目录', category: 'build' },
    { title: '仓库坑：测试前先起数据库', guidance: '跑集成测试前先启动本地数据库容器', category: 'test' }
  ];
  const memFile = join(repo, '.claude', 'tiangong-memory.json');
  writeFileSync(memFile, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, 'utf8');
  const wsHash = workspaceHash(repo);
  // 0.22.3 的桥接把第一条写进了库；第二条不在库里（例如旧库被重置过）
  const db = openLegacy0223Db(dataDir);
  db.prepare("INSERT INTO project_memories (scope, workspace_hash, source_type, category, title, guidance, created_ms, updated_ms) VALUES ('project_shared', ?, 'native', ?, ?, ?, 1700000000000, 1700000000000)")
    .run(wsHash, entries[0].category, entries[0].title, entries[0].guidance);
  db.close();
  // 0.22.3 的桥接水位：键为镜像文件的真实路径（正斜杠、盘符小写），哈希为条目聚合哈希
  const st = statSync(memFile);
  const key = realpathSync.native(memFile).replace(/\\/g, '/').replace(/^[A-Za-z]:/, (d) => d.toLowerCase());
  const aggregate = createHash('sha256')
    .update(entries.map((e) => `${computeRepoMemoryContentHash('project_shared', e.title, e.guidance)}:${e.category}`).join('\n'), 'utf8')
    .digest('hex');
  mkdirSync(join(dataDir, 'projects', wsHash), { recursive: true });
  writeFileSync(join(dataDir, 'projects', wsHash, 'bridge-state.json'), JSON.stringify({
    [key]: { mtimeMs: st.mtimeMs, size: st.size, hash: aggregate },
    'c:/Users/someone/.claude/projects/c--Users-someone-Repo/memory/a.md': { mtimeMs: 1, size: 1, hash: 'x' }
  }, null, 2));

  assert.equal(runProductMigration({ dataDir, now: 1800000000000 }).state, 'migrated');
  const reloc = relocateTiangongData({ dataDir, now: 1800000100000 });
  assert.equal(reloc.report.bridgeStates.converted, 1, JSON.stringify(reloc.report.bridgeStates));
  const before = listProjectMemories({ dataDir, workspaceHash: wsHash, scope: 'project_shared' });
  assert.equal(before.length, 1);

  const res = await syncRepoSharedMemories(repo, { dataDir, now: 1800000200000 });
  assert.equal(res.upsertedCount, 1, '只补库里缺的那一条');
  const after = listProjectMemories({ dataDir, workspaceHash: wsHash, scope: 'project_shared' });
  const kept = after.find((m) => m.title === entries[0].title);
  assert.equal(kept.updatedMs, before[0].updatedMs, '已有条目不改写、不刷新更新时间');
  assert.ok(after.some((m) => m.title === entries[1].title), '库里缺的条目补上');
  assert.ok(existsSync(join(repo, '.tiangong', 'memory.json')), '仓库文件已迁到 .tiangong/');
  // 核对过一次后去掉标记；之后文件不变就不再读写
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(getRepoMemorySyncStatePath(wsHash, dataDir), 'utf8'))).sort(), ['hash', 'mtimeMs', 'size']);
  const again = await syncRepoSharedMemories(repo, { dataDir, now: 1800000300000 });
  assert.equal(again.upsertedCount, 0);
  assert.equal(listProjectMemories({ dataDir, workspaceHash: wsHash, scope: 'project_shared' }).find((m) => m.title === entries[0].title).updatedMs, before[0].updatedMs);
});

// =============================================================================
// Sidecar 归位完成后复查旧位置
// =============================================================================

test('W1R2-09 Sidecar 归位完成后旧版进程在旧位置重建旧库：10 分钟后的维护复查到并记 diverged 提示', async () => {
  resetEvolutionDbLocationCache();
  const root = makeTempDir('tg-r2-sidecar-');
  const dataDir = join(root, 'data');
  const appDataDir = join(root, 'antigravity');
  const missingPortFile = join(root, 'missing-DevToolsActivePort');
  const savedEnv = {};
  for (const k of ['ANTIGRAVITY_CDP_PORT_FILE', 'ANTIGRAVITY_LS_ADDRESS', 'ANTIGRAVITY_CSRF_TOKEN']) savedEnv[k] = process.env[k];
  process.env.ANTIGRAVITY_CDP_PORT_FILE = missingPortFile;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  mkdirSync(appDataDir, { recursive: true });
  // 不自动修补 CDP 调试端口（不弹重启确认框）
  saveSettings({ modules: { devServers: { autoEnableCdp: false } } }, { dataDir });
  seedLegacyWithData(dataDir, { memories: 2, inbox: 1, signals: 3 });
  let handle = null;
  try {
    handle = await startSidecar({
      dataDir,
      appDataDir,
      claudeConfigDir: join(root, 'no-claude-config'),
      workspaceRoots: [],
      registerSignals: false,
      exitProcess: false,
      settingsPollMs: 60_000,
      evolutionInitialDelayMs: 3_600_000,
      evolutionMergeIntervalMs: 3_600_000,
      evolutionCollectIntervalMs: 3_600_000,
      evolutionBridgeIntervalMs: 3_600_000,
      evolutionPruneIntervalMs: 3_600_000,
      disablePricingSync: true,
      disableQuotaSampler: true,
      disableCacheMonitor: true,
      disableContextLedger: true,
      disableReminderEngine: true,
      disableSessionSearch: true,
      cdpBridgeOptions: {
        portFile: missingPortFile,
        pollIntervalMs: 60_000,
        maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] })
      }
    });
    const home = resolveTiangongHomeForData(dataDir);
    const t0 = Date.now();
    await handle.runEvolutionMaintenanceOnce({ now: t0 });
    assert.equal(readMigrationStatus(home).relocation?.evolutionDb?.state, 'moved');
    assert.equal(existsSync(getLegacy0223DbPath(dataDir)), false);

    runLegacy0223Writer(dataDir, 'inbox', { proposal: { title: '旧进程在旧位置新写的提案', dedupeKey: 'k-sidecar' } });
    await handle.runEvolutionMaintenanceOnce({ now: t0 + 11 * 60_000 });
    const status = readMigrationStatus(home).relocation;
    assert.equal(status.status, 'pending');
    assert.equal(status.evolutionDb.state, 'diverged', JSON.stringify(status.evolutionDb));
    assert.equal(status.evolutionDb.reason, 'legacy_recreated');
    assert.ok(existsSync(getLegacy0223DbPath(dataDir)), '旧库留在原地等人工处理');
  } finally {
    if (handle) await handle.shutdown('test-done');
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
