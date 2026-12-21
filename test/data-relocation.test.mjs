/**
 * 天工（TianGong）数据归位单元测试（W1 验收②）：旧 evolution.db 与 -wal / -shm 移入天工目录备份、插件数据目录只留迁移标记；
 * 旧技能草案迁进技能库；旧桥接水位转写；审阅票据归位；迁移后插件数据目录只剩宿主运行状态
 * 全部使用临时插件数据目录与临时天工目录，夹具为合成数据
 */

import './helpers/isolate-tiangong-home.mjs';
process.env.TIANGONG_TEST_SQLITE_SYNC = 'NORMAL';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spyFsPaths } from './helpers/fs-spy.mjs';
import { relocateTiangongData } from '../src/core/data-relocation.mjs';
import {
  getHomeEvolutionDbPath,
  getLegacyEvolutionDbPath,
  getLegacyMigrationMarkerPath,
  migrateLegacyEvolutionDb,
  resetEvolutionDbLocationCache
} from '../src/core/evolution-db-location.mjs';
import { listProjectMemories, openEvolutionDb } from '../src/core/evolution-store.mjs';
import { readMigrationStatus } from '../src/core/migration-status.mjs';
import { runProductMigration } from '../src/core/product-migration.mjs';
import { getRepoMemorySyncStatePath } from '../src/core/repo-memory-sync.mjs';
import { getSkillLibraryDir } from '../src/core/skill-library.mjs';
import { getReviewTicketDir } from '../src/core/evolution-scan.mjs';
import { getTiangongBackupsDir, resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function writeLegacyDb(dbPath) {
  mkdirSync(join(dbPath, '..'), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE project_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, workspace_hash TEXT NOT NULL DEFAULT '',
      stack_tag TEXT NOT NULL DEFAULT '', source_type TEXT NOT NULL, category TEXT NOT NULL, title TEXT NOT NULL,
      guidance TEXT NOT NULL, path_globs_json TEXT NOT NULL DEFAULT '[]', error_signatures_json TEXT NOT NULL DEFAULT '[]',
      keywords_json TEXT NOT NULL DEFAULT '[]', code_anchors_json TEXT NOT NULL DEFAULT '[]',
      source_evidence_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'active',
      hit_count INTEGER NOT NULL DEFAULT 0, last_hit_ms INTEGER, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX uq_mem ON project_memories(workspace_hash, scope, title);
    INSERT INTO schema_meta (key, value) VALUES ('schema_version', '1');
    INSERT INTO project_memories (scope, source_type, category, title, guidance, created_ms, updated_ms)
      VALUES ('global', 'native', 'lesson', '合成经验', '合成正文', 1700000000000, 1700000000000);
  `);
  db.close();
}

function listTree(root) {
  const out = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else out.push(relative(root, full).replace(/\\/g, '/'));
    }
  };
  if (existsSync(root)) walk(root);
  return out.sort();
}

test('旧 evolution.db 迁移已校验后连同 -wal / -shm 移入天工目录备份，插件数据目录只留迁移标记；新库照常可用', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-reloc-db-'), 'plugin-data');
  const legacy = getLegacyEvolutionDbPath({ dataDir });
  writeLegacyDb(legacy);

  // 未迁移：不动旧库
  const before = relocateTiangongData({ dataDir });
  assert.equal(before.report.evolutionDb.state, 'not_migrated');
  assert.equal(before.done, false);
  assert.ok(existsSync(legacy));

  assert.equal(migrateLegacyEvolutionDb({ dataDir }).state, 'migrated');
  writeFileSync(`${legacy}-wal`, '');
  writeFileSync(`${legacy}-shm`, 'shm');
  const res = relocateTiangongData({ dataDir, now: Date.parse('2026-12-12T08:00:00Z') });
  assert.equal(res.report.evolutionDb.state, 'moved', JSON.stringify(res.report));
  assert.deepEqual(res.report.evolutionDb.files.sort(), ['evolution.db', 'evolution.db-shm', 'evolution.db-wal']);
  const backupDir = res.report.evolutionDb.backupDir;
  assert.ok(backupDir.startsWith(getTiangongBackupsDir(resolveTiangongHomeForData(dataDir))));
  for (const f of ['evolution.db', 'evolution.db-wal', 'evolution.db-shm']) assert.ok(existsSync(join(backupDir, f)));
  assert.deepEqual(readdirSync(join(dataDir, 'db')), ['evolution.db.migrated.json'], '插件数据目录只留迁移标记');
  const marker = JSON.parse(readFileSync(getLegacyMigrationMarkerPath({ dataDir }), 'utf8'));
  assert.equal(marker.backedUpTo, backupDir);

  // 新库在天工目录照常可用
  assert.ok(existsSync(getHomeEvolutionDbPath({ dataDir })));
  assert.ok(listProjectMemories({ dataDir }).some((m) => m.title === '合成经验'));
  openEvolutionDb({ dataDir }).close();
  assert.equal(existsSync(legacy), false, '打开新库不会在旧位置重建旧库');
  assert.equal(readMigrationStatus(resolveTiangongHomeForData(dataDir)).relocation.evolutionDb.state, 'moved');
  assert.equal(relocateTiangongData({ dataDir }).report.evolutionDb.state, 'nothing', '幂等');
});

test('旧库被占用时本次跳过、记为待归位，下次重试成功', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-reloc-busy-'), 'plugin-data');
  const legacy = getLegacyEvolutionDbPath({ dataDir });
  writeLegacyDb(legacy);
  migrateLegacyEvolutionDb({ dataDir });
  const busy = () => Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
  const spy = spyFsPaths([legacy], { throwFor: (fn) => (fn === 'renameSync' ? busy() : null) });
  let res;
  try {
    res = relocateTiangongData({ dataDir });
  } finally {
    spy.restore();
  }
  assert.equal(res.report.evolutionDb.state, 'busy');
  assert.equal(res.done, false);
  assert.ok(existsSync(legacy));
  assert.equal(readMigrationStatus(resolveTiangongHomeForData(dataDir)).relocation.status, 'pending');
  const retry = relocateTiangongData({ dataDir });
  assert.equal(retry.report.evolutionDb.state, 'moved');
  assert.equal(retry.done, true);
  assert.equal(readMigrationStatus(resolveTiangongHomeForData(dataDir)).relocation.status, 'done');
});

test('旧技能草案迁进技能库、旧桥接水位转写为仓库共享经验同步水位、审阅票据移到天工目录', () => {
  const dataDir = join(makeTempDir('tg-reloc-misc-'), 'plugin-data');
  const drafts = join(dataDir, 'evolution-drafts');
  mkdirSync(drafts, { recursive: true });
  writeFileSync(join(drafts, 'global-weekly-report.md'), '---\nname: weekly-report\ndescription: 周报\n---\n步骤\n');
  const wsHash = '0123456789abcdef';
  mkdirSync(join(dataDir, 'projects', wsHash), { recursive: true });
  // 0.22.3 的桥接水位以仓库共享记忆镜像 .claude/tiangong-memory.json 的真实路径为键（正斜杠、盘符小写），另有 Claude 桥接与审查清单条目
  writeFileSync(join(dataDir, 'projects', wsHash, 'bridge-state.json'), JSON.stringify({
    'c:/Users/someone/Repo/.claude/tiangong-memory.json': { mtimeMs: 1, size: 2, hash: 'a'.repeat(64) },
    'c:/Users/someone/Repo/.claude/review-checklist.md': { mtimeMs: 5, size: 6, hash: 'ghi' },
    'c:/Users/someone/.claude/projects/c--Users-someone-Repo/memory/a.md': { mtimeMs: 3, size: 4, hash: 'def' }
  }));
  // 另一个工作区：POSIX 路径形式的键
  const wsHash2 = 'fedcba9876543210';
  mkdirSync(join(dataDir, 'projects', wsHash2), { recursive: true });
  writeFileSync(join(dataDir, 'projects', wsHash2, 'bridge-state.json'), JSON.stringify({
    '/home/someone/repo/.claude/tiangong-memory.json': { mtimeMs: 7.5, size: 8, hash: 'b'.repeat(64) }
  }));
  mkdirSync(join(dataDir, 'evolve-review'), { recursive: true });
  writeFileSync(join(dataDir, 'evolve-review', `${wsHash}-5-100.json`), JSON.stringify({
    schemaVersion: 1, workspaceHash: wsHash, untilId: 5, cutoffTs: 100, createdMs: 200,
    presentedIds: [1, 3], noiseIds: [], expiredIds: [], truncatedClusters: 0
  }));

  const res = relocateTiangongData({ dataDir });
  assert.equal(res.report.skillDrafts.migrated, 1);
  assert.ok(existsSync(join(getSkillLibraryDir({ dataDir }), 'weekly-report', 'SKILL.md')));
  assert.equal(existsSync(drafts), false);
  assert.ok(existsSync(join(res.report.skillDrafts.backup, 'global-weekly-report.md')));
  assert.equal(res.report.bridgeStates.converted, 2);
  assert.equal(res.report.bridgeStates.removed, 2);
  // 转写后的水位带「核对索引」标记：同步第一次见到它时只补库里缺的条目，不把已有条目重写一遍
  assert.deepEqual(JSON.parse(readFileSync(getRepoMemorySyncStatePath(wsHash, dataDir), 'utf8')), { mtimeMs: 1, size: 2, hash: 'a'.repeat(64), verifyIndex: true });
  assert.deepEqual(JSON.parse(readFileSync(getRepoMemorySyncStatePath(wsHash2, dataDir), 'utf8')), { mtimeMs: 7.5, size: 8, hash: 'b'.repeat(64), verifyIndex: true });
  assert.equal(existsSync(join(dataDir, 'projects', wsHash, 'bridge-state.json')), false);
  assert.equal(res.report.reviewTickets.moved, 1);
  assert.ok(existsSync(join(getReviewTicketDir(dataDir), `${wsHash}-5-100.json`)));
  assert.equal(existsSync(join(dataDir, 'evolve-review')), false);
  assert.equal(res.done, true);
});

test('验收②：产品迁移与数据归位后，插件数据目录只剩宿主运行状态，天工数据都在天工目录', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-reloc-all-'), 'plugin-data');
  writeLegacyDb(getLegacyEvolutionDbPath({ dataDir }));
  const wsHash = 'fedcba9876543210';
  mkdirSync(join(dataDir, 'projects', wsHash), { recursive: true });
  writeFileSync(join(dataDir, 'projects', wsHash, 'workspace-meta.json'), JSON.stringify({ workspaceHash: wsHash, workspaceRoot: join(dataDir, '..', 'ws'), name: 'ws' }));
  writeFileSync(join(dataDir, 'projects', wsHash, 'bridge-state.json'), '{}');
  mkdirSync(join(dataDir, 'evolution-drafts'), { recursive: true });
  writeFileSync(join(dataDir, 'evolution-drafts', 'global-a.md'), '# A\n\n正文\n');
  mkdirSync(join(dataDir, '..', 'ws'), { recursive: true });

  assert.equal(runProductMigration({ dataDir }).ok, true);
  assert.equal(relocateTiangongData({ dataDir }).done, true);
  const remaining = listTree(dataDir).filter((p) => !p.startsWith('.tiangong-home/'));
  // 允许留下的：迁移标记与宿主运行状态（事件日志、送达索引缓存等）
  const allowed = [/^db\/evolution\.db\.migrated\.json$/, /^events\.jsonl(\.lock)?$/, /^projects\/[^/]+\/memory-index\.json$/, /^projects\/_global\/memory-index\.json$/];
  const unexpected = remaining.filter((p) => !allowed.some((re) => re.test(p)));
  assert.deepEqual(unexpected, [], `插件数据目录残留天工数据：${unexpected.join(', ')}`);
});
