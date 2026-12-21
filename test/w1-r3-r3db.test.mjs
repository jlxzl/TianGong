/**
 * W1 第三轮 · 旧库归位与末次提交。文件钩子只安排时序和跨卷故障，旧版用独立进程实际提交。
 */
import './helpers/isolate-tiangong-home.mjs';
process.env.TIANGONG_TEST_SQLITE_SYNC = 'NORMAL';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { hasLegacyDataToRelocate, relocateTiangongData } from '../src/core/data-relocation.mjs';
import {
  ensureLegacyDbId, getHomeEvolutionDbPath, getLegacyEvolutionDbPath, getLegacyMigrationMarkerPath, migrateLegacyEvolutionDb
} from '../src/core/evolution-db-location.mjs';
import { getMigrationStatusPath, readMigrationStatus } from '../src/core/migration-status.mjs';
import { resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { legacy0223InsertSignals, runLegacy0223Writer } from './helpers/legacy-0223-db.mjs';

function fixture(t) {
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'tg-r3-relocate-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const opts = { dataDir };
  const home = resolveTiangongHomeForData(opts);
  const legacy = getLegacyEvolutionDbPath(opts);
  const claim = join(dirname(legacy), 'evolution.relocating.db');
  const staging = join(home, 'backups', '.relocating');
  const active = getHomeEvolutionDbPath(opts);
  const run = () => relocateTiangongData(opts);
  const status = () => readMigrationStatus(home).relocation;
  legacy0223InsertSignals(dataDir, [{ uid: 'seed', ts: 100 }]);
  assert.equal(migrateLegacyEvolutionDb(opts).state, 'migrated');
  const first = run();
  assert.equal(first.report.evolutionDb.state, 'moved');
  legacy0223InsertSignals(dataDir, [{ uid: 'rebuilt', ts: 110 }]);
  return { dataDir, home, legacy, claim, staging, active, run, status, first };
}

function lateWriter(dataDir) {
  runLegacy0223Writer(dataDir, 'inbox', { proposal: { title: '合成提案' } });
  runLegacy0223Writer(dataDir, 'memory', { memory: { title: '合成记忆' } });
  runLegacy0223Writer(dataDir, 'signals', { signals: [{ uid: 'late', ts: 120 }] });
}

function count(dbPath, table = 'friction_signals', where = "uid = 'late'") {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get().n;
  } finally {
    db.close();
  }
}

function checkDiverged(f, result) {
  assert.equal(result.done, false);
  const evo = result.report.evolutionDb;
  assert.equal(evo.state, 'diverged', JSON.stringify(evo));
  assert.equal(evo.reason, 'legacy_recreated');
  assert.deepEqual(evo.rows, { evolution_inbox: 1, project_memories: 1 });
  assert.equal(evo.legacyPath, f.legacy);
  assert.equal(count(f.legacy, 'project_memories', '1'), 1);
  assert.equal(count(f.legacy, 'evolution_inbox', '1'), 1);
  assert.equal(count(f.active), 1);
  assert.equal(f.status().status, 'pending');
  assert.equal(f.status().evolutionDb.state, 'diverged');
  assert.equal(f.run().report.evolutionDb.state, 'diverged');
  assert.equal(count(f.active), 1, '重试不重复并入');
}

// 对文件系统真实调用安排时序。钩子内部的异常单独留存，防止被产品 Fail-Open 吞掉。
function withFiles(f, hooks) {
  const saved = {};
  let failed;
  try {
    for (const [key, hook] of Object.entries(hooks)) {
      saved[key] = fs[key];
      fs[key] = (...args) => {
        try { return hook(saved[key], ...args); } catch (err) {
          if (!err.injected && err.code !== 'ENOENT') failed ??= err;
          throw err;
        }
      };
    }
    syncBuiltinESMExports();
    return f.run();
  } finally {
    Object.assign(fs, saved);
    syncBuiltinESMExports();
    if (failed) throw failed;
  }
}

const reject = (code) => { throw Object.assign(new Error('模拟文件系统故障'), { code, injected: true }); };

function cross(f, afterCopy, extra = {}) {
  let copies = 0;
  const result = withFiles(f, {
    renameSync(move, src, dest) {
      // 只拦插件数据盘 -> 天工目录盘。盘内认领、暂存就位和失败恢复仍走真实文件系统。
      if (dirname(src) === dirname(f.legacy) && dirname(dest) === f.staging) reject('EXDEV');
      return move(src, dest);
    },
    copyFileSync(copy, src, dest, ...args) {
      copy(src, dest, ...args);
      if (dirname(src) === dirname(f.legacy) && dirname(dest) === f.staging) {
        copies++;
        afterCopy(src, dest);
      }
    },
    ...extra
  });
  assert.equal(copies, 1, '确保实际复制，缺少跨盘路径的结果不能算通过');
  return result;
}

test('W1R3-12 同盘改名前旧版最后提交三类数据，复核认领库并恢复原处提示分歧', (t) => {
  const f = fixture(t);
  let writes = 0;
  const r = withFiles(f, {
    renameSync(move, src, dest) {
      if (src === f.legacy) {
        writes++;
        lateWriter(f.dataDir);
      }
      return move(src, dest);
    }
  });
  assert.equal(writes, 1);
  checkDiverged(f, r);
});

test('W1R3-12 同盘改名前仅追加线索，归位前补并末次提交', (t) => {
  const f = fixture(t);
  const r = withFiles(f, {
    renameSync(move, src, dest) {
      if (src === f.legacy) runLegacy0223Writer(f.dataDir, 'signals', { signals: [{ uid: 'late', ts: 120 }] });
      return move(src, dest);
    }
  });
  assert.equal(r.done, true);
  assert.equal(count(f.active), 1);
  assert.equal(count(join(r.report.evolutionDb.backupDir, 'evolution.db')), 1);
});

test('W1R3-01 跨盘复制后旧版同路径等长提交，保留原件并识别重建库', (t) => {
  const f = fixture(t);
  let sameSize = false;
  const result = cross(f, (src, copy) => {
    lateWriter(f.dataDir);
    sameSize = fs.statSync(src).size === fs.statSync(copy).size;
    assert.equal(count(f.legacy), 1);
  });
  assert.equal(sameSize, true);
  checkDiverged(f, result);
});

test('W1R3-01 跨盘复制后同长度改坏复制件，保留源库，恢复后仅发布通过校验的备份', (t) => {
  const f = fixture(t);
  const result = cross(f, (_, copy) => {
    const buf = fs.readFileSync(copy);
    const at = buf.indexOf('rebuilt');
    assert.ok(at > 0);
    buf[at] ^= 1;
    fs.writeFileSync(copy, buf);
  });
  assert.equal(result.done, false);
  assert.equal(fs.existsSync(f.legacy) || fs.existsSync(f.claim), true);
  const again = f.run();
  assert.equal(again.done, true);
  assert.equal(count(join(again.report.evolutionDb.backupDir, 'evolution.db'), 'friction_signals', "uid='rebuilt'"), 1);
});

test('W1R3-01 跨盘复制后认领库删不掉，重试不丢数据、不累积暂存副本', (t) => {
  const f = fixture(t);
  for (let round = 0; round < 2; round++) {
    const result = cross(f, (src) => assert.equal(src, f.claim), {
      unlinkSync(unlink, src) {
        if (src === f.claim) reject('EBUSY');
        return unlink(src);
      }
    });
    assert.equal(result.done, false);
    assert.equal(result.report.evolutionDb.state, 'busy');
    assert.equal(fs.existsSync(join(f.staging, 'evolution.db')), false);
    assert.equal(fs.existsSync(join(f.staging, 'evolution.db.copying')), false);
    assert.equal(count(f.claim, 'friction_signals', "uid='rebuilt'"), 1);
  }
  const done = f.run();
  assert.equal(done.done, true);
  assert.equal(fs.existsSync(f.claim), false);
  assert.equal(count(join(done.report.evolutionDb.backupDir, 'evolution.db'), 'friction_signals', "uid='rebuilt'"), 1);
});

test('W1R3-01 认领件与跨卷复制件同时占用，保留原始数据、清洗重复件且不发布多份备份', (t) => {
  const f = fixture(t);
  const token = 'ghp_' + 'R3dbtest'.repeat(5);
  legacy0223InsertSignals(f.dataDir, [{ uid: 'sensitive', ts: 130, target: 'npm publish --token ' + token }]);
  const locked = {
    unlinkSync(unlink, src) {
      if (src === f.claim || dirname(src) === f.staging) reject('EBUSY');
      return unlink(src);
    }
  };
  const first = cross(f, (src) => assert.equal(src, f.claim), locked);
  assert.equal(first.report.evolutionDb.state, 'busy');
  const second = withFiles(f, locked);
  assert.equal(second.report.evolutionDb.state, 'busy');
  assert.equal(fs.readFileSync(f.claim).includes(token), true);
  const names = fs.readdirSync(f.staging);
  assert.equal(names.length, 1);
  assert.equal(fs.readFileSync(join(f.staging, names[0])).includes(token), false);
  assert.equal(f.run().done, true);
  const dbs = fs.readdirSync(join(f.home, 'backups'), { recursive: true }).filter((name) => name.endsWith('evolution.db'));
  assert.equal(dbs.length, 2, '初始备份与重建库备份各一份');
});

test('W1R3-12 改名前独立进程提交后直接退出，保住未合并的 WAL 再重试', (t) => {
  const f = fixture(t);
  let bytes = 0;
  const res = withFiles(f, {
    renameSync(move, src, dest) {
      if (src === f.legacy) {
        execFileSync(process.execPath, ['-e', `
          const db=new (require('node:sqlite').DatabaseSync)(process.argv[1]);
          db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
          db.exec("INSERT INTO friction_signals (uid, ts, signal_type) VALUES ('late',120,'cmd_fail')");
          process.exit(0);
        `, src]);
        bytes = fs.statSync(src + '-wal').size;
      }
      return move(src, dest);
    }
  });
  assert.ok(bytes > 0);
  assert.equal(res.done, false, '检查后出现非空日志时先保留库族');
  assert.equal(fs.existsSync(f.legacy), true);
  assert.equal(fs.statSync(f.legacy + '-wal').size, bytes);
  assert.equal(f.run().done, true);
  assert.equal(count(f.active), 1);
});

test('W1R3-01 认领后中断仅剩本地认领库，重启识别并复核最后提交', (t) => {
  const f = fixture(t);
  lateWriter(f.dataDir);
  fs.renameSync(f.legacy, f.claim);
  assert.equal(hasLegacyDataToRelocate(f), true);
  checkDiverged(f, f.run());
});

test('W1R3-01 仅剩认领库日志也视为待处理，不删原件或创建空库', (t) => {
  const f = fixture(t);
  fs.renameSync(f.legacy, join(f.dataDir, 'kept.db'));
  fs.writeFileSync(f.claim + '-wal', '未并入日志');
  assert.equal(hasLegacyDataToRelocate(f), true);
  assert.equal(f.run().done, false);
  assert.equal(fs.readFileSync(f.claim + '-wal', 'utf8'), '未并入日志');
  assert.equal(fs.existsSync(f.claim), false);
});

test('W1R3-01 认领槽位被硬链接占用，不覆盖目标也不动旧库', (t) => {
  const f = fixture(t);
  const outside = join(f.dataDir, 'other-file');
  fs.writeFileSync(outside, '独立文件');
  fs.linkSync(outside, f.claim);
  assert.equal(f.run().done, false);
  assert.equal(fs.existsSync(f.legacy), true);
  assert.equal(fs.readFileSync(f.claim, 'utf8'), '独立文件');
  assert.equal(fs.readFileSync(outside, 'utf8'), '独立文件');
});

test('W1R3-01 本地认领失败绝不复制、删除仍可写的原路径', (t) => {
  const f = fixture(t);
  const result = withFiles(f, {
    renameSync(move, src, dest) {
      if (src === f.legacy) reject('EXDEV');
      return move(src, dest);
    },
    copyFileSync(copy, src, dest, ...args) {
      assert.notEqual(src, f.legacy);
      copy(src, dest, ...args);
    }
  });
  assert.equal(result.done, false);
  assert.equal(fs.existsSync(f.legacy), true);
});

test('W1R3-12 分歧库被认领时旧位置又被重建，绝不覆盖两边任一原件', (t) => {
  const f = fixture(t);
  const r = withFiles(f, {
    renameSync(move, src, dest) {
      if (src !== f.legacy) return move(src, dest);
      lateWriter(f.dataDir);
      move(src, dest);
      runLegacy0223Writer(f.dataDir, 'inbox', { proposal: { title: '第二批提案' } });
    }
  });
  assert.equal(r.done, false);
  assert.equal(r.report.evolutionDb.state, 'diverged');
  assert.equal(r.report.evolutionDb.legacyPath, f.claim);
  assert.equal(count(f.legacy, 'evolution_inbox', "title = '第二批提案'"), 1);
  assert.equal(count(f.claim, 'project_memories', '1'), 1);
  assert.equal(count(f.active), 1);
  fs.renameSync(f.claim, join(f.dataDir, 'manual.db'));
  const second = f.run();
  assert.equal(second.done, false);
  assert.equal(second.report.evolutionDb.legacyPath, f.legacy);
  assert.equal(count(f.legacy, 'evolution_inbox', "title = '第二批提案'"), 1);
});

test('W1R3-12 暂存后中断的唯一副本不能未经末次核验就进备份', (t) => {
  const f = fixture(t);
  lateWriter(f.dataDir);
  fs.mkdirSync(f.staging, { recursive: true });
  const staged = join(f.staging, 'evolution.db');
  fs.renameSync(f.legacy, staged);
  const r = f.run();
  assert.equal(r.done, false);
  assert.equal(r.report.evolutionDb.state, 'diverged');
  assert.equal(count(r.report.evolutionDb.legacyPath, 'project_memories', '1'), 1);
  assert.equal(count(f.active), 1);
});

test('W1R3-12 同一旧库身份的两份内容有分歧，核对暂存件并保留两边', (t) => {
  const f = fixture(t);
  assert.equal(ensureLegacyDbId(f.legacy).ok, true);
  fs.mkdirSync(f.staging, { recursive: true });
  const staged = join(f.staging, 'evolution.db');
  fs.copyFileSync(f.legacy, staged);
  const db = new DatabaseSync(staged);
  db.exec("INSERT INTO evolution_inbox (created_ms,target_kind,title,rationale,draft_payload_json,dedupe_key) VALUES (1,'memory_global','仅在暂存','说明','{}','unique')");
  db.close();
  const r = f.run();
  assert.equal(r.done, false);
  assert.equal(r.report.evolutionDb.state, 'diverged');
  assert.equal(count(staged, 'evolution_inbox', '1'), 1);
  assert.equal(count(f.legacy, 'evolution_inbox', '1'), 0);
});

test('W1R3-12 归还旧路径时中断，两条文件名指向同一份数据，续跑恢复分歧并保留原件', (t) => {
  const f = fixture(t);
  lateWriter(f.dataDir);
  fs.renameSync(f.legacy, f.claim);
  fs.linkSync(f.claim, f.legacy);
  checkDiverged(f, f.run());
  assert.equal(fs.existsSync(f.claim), false);
});

test('W1R3-12 迁移标记为 UTF-8 BOM 时保留身份与历史备份，损坏编码不覆盖、不归位', (t) => {
  const f = fixture(t);
  const marker = getLegacyMigrationMarkerPath(f);
  const original = fs.readFileSync(marker);
  const bad = Buffer.concat([Buffer.from([0xff, 0xfe]), original]);
  fs.writeFileSync(marker, bad);
  assert.equal(f.run().done, false);
  assert.deepEqual(fs.readFileSync(marker), bad);
  assert.equal(fs.existsSync(f.legacy), true);
  fs.writeFileSync(marker, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), original]));
  lateWriter(f.dataDir);
  checkDiverged(f, f.run());
  const after = JSON.parse(fs.readFileSync(marker, 'utf8').replace(/^\uFEFF/, ''));
  assert.equal(after.legacyDbId, JSON.parse(original).legacyDbId);
  assert.equal(after.backedUpTo, f.first.report.evolutionDb.backupDir);
});

test('W1R3-21 人工移走分歧库后收尾一次，保留既有备份记录并停止重写', (t) => {
  const f = fixture(t);
  lateWriter(f.dataDir);
  checkDiverged(f, f.run());
  fs.renameSync(f.legacy, join(f.dataDir, 'manually-archived.db'));
  assert.equal(f.run().done, true);
  const status = f.status();
  assert.equal(status.status, 'done');
  assert.equal(status.evolutionDb.state, 'nothing');
  assert.equal(status.evolutionDb.backupDir, f.first.report.evolutionDb.backupDir);
  assert.deepEqual(status.evolutionDb.files, f.first.report.evolutionDb.files);
  assert.equal(status.evolutionDb.rows, undefined);
  const file = getMigrationStatusPath(f.home);
  const before = fs.readFileSync(file);
  assert.equal(f.run().done, true);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('W1R3-21 解除分歧时状态暂时写不进，返回待重试，避免维护循环停止复查', (t) => {
  const f = fixture(t);
  lateWriter(f.dataDir);
  checkDiverged(f, f.run());
  fs.renameSync(f.legacy, join(f.dataDir, 'manually-archived.db'));
  const result = withFiles(f, {
    renameSync(move, src, dest) {
      if (dest === getMigrationStatusPath(f.home)) reject('EPERM');
      return move(src, dest);
    }
  });
  assert.equal(result.done, false);
  assert.equal(f.status().status, 'pending');
  assert.equal(f.run().done, true);
  assert.equal(f.status().status, 'done');
});
