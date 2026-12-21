import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { CREDENTIAL_RULES, SECRET_PATTERNS } from '../src/core/privacy-redact.mjs';
import { ensureSearchFtsDb } from '../src/core/session-search-fts.mjs';
import { redactSearchCacheEntry } from '../src/core/search-cache-maintenance.mjs';

// 全部命令、凭据和会话均为合成夹具。
const sample = 'DeMo' + 'Only22SpoT98';
const command = '示例 redis-cli -a ' + sample + ' ping safehold';
const masked = '示例 redis-cli -a [secret] ping safehold';
const sha = value => createHash('sha256').update(value).digest('hex');

function withDb(path, fn) {
  const db = new DatabaseSync(path);
  try { return fn(db); } finally { db.close(); }
}

function fixture(t, value = command) {
  const root = mkdtempSync(join(tmpdir(), 'tg-search-maintenance-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const dataDir = join(root, 'data');
  const { dbPath, ftsAvailable } = ensureSearchFtsDb({ dataDir });
  assert.ok(ftsAvailable);
  withDb(dbPath, db => {
    db.prepare('INSERT INTO search_files(source,path,updated_ms) VALUES (?,?,?)').run('ag', 'unchanged.jsonl', 42);
    const add = db.prepare('INSERT INTO search_docs(source,conversation_id,turn_index,title,body,cmd_or_err,indexed_ms) VALUES (?,?,?,?,?,?,?)');
    add.run('ag', 'fixture', 1, 'demo', 'redis-cli -a OtherField66 ping', value, 17);
    add.run('ag', 'fixture', 2, 'control', 'unchanged', 'redis-cli -a KeepOtherRow77 ping', 23);
  });
  return { root, dbPath, args: { dataDir, id: 1, expectedSha256: sha(value) } };
}

function matches(db, term) {
  return db.prepare('SELECT count(*) AS n FROM docs_fts WHERE docs_fts MATCH ?').get(term).n;
}

function snapshot(path) {
  return withDb(path, db => ['search_docs', 'search_files', 'schema_meta', 'sqlite_sequence'].map(
    table => db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all()
  ));
}

function refused(args, reason, changed = 0) {
  assert.deepEqual(redactSearchCacheEntry(args), { ok: false, verified: false, changed, reason });
}

function assertOriginal(path) {
  withDb(path, db => {
    assert.equal(db.prepare('SELECT cmd_or_err FROM search_docs WHERE id=1').get().cmd_or_err, command);
    assert.equal(matches(db, sample), 1);
  });
}

test('定向清洗只替换指定命令的匹配片段，重建真实索引并清掉旧字节，其他字段和文件原样保留', t => {
  const { args, dbPath } = fixture(t, command + '\r\n' + command);
  const pending = join(args.dataDir, 'pending-signals.jsonl');
  writeFileSync(pending, command);
  const expected = snapshot(dbPath);
  expected[0][0].cmd_or_err = masked + '\r\n' + masked;
  assert.ok(readFileSync(dbPath).includes(sample));
  assert.deepEqual(redactSearchCacheEntry(args), { ok: true, changed: 1, verified: true });
  assert.deepEqual(snapshot(dbPath), expected);
  assert.deepEqual(readdirSync(args.dataDir).sort(), ['db', 'pending-signals.jsonl']);
  assert.equal(readFileSync(pending, 'utf8'), command);
  withDb(dbPath, db => {
    assert.equal(matches(db, sample), 0);
    assert.equal(matches(db, 'safehold'), 1);
    assert.equal(matches(db, 'KeepOtherRow77'), 1);
    assert.equal(matches(db, 'OtherField66'), 1);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    db.exec("INSERT INTO docs_fts(docs_fts, rank) VALUES ('integrity-check', 1)");
  });
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    if (existsSync(dbPath + suffix)) assert.equal(readFileSync(dbPath + suffix).includes(sample), false);
  }
});

test('缺少明确目录、行号、完整摘要或目标变化时拒绝，不回退环境目录、不创建库', t => {
  const { args, dbPath, root } = fixture(t);
  for (const patch of [
    { dataDir: undefined }, { dataDir: ' ' }, { dataDir: '.' }, { id: 0 }, { id: true },
    { id: '1' }, { id: 1.2 }, { id: 2 ** 53 }, { expectedSha256: undefined }, { expectedSha256: '0'.repeat(63) }
  ]) refused({ ...args, ...patch }, 'invalid_args');
  const absent = join(root, 'absent');
  refused({ ...args, dataDir: absent }, 'unsafe_path');
  assert.equal(existsSync(absent), false);
  for (const patch of [{ id: 2 }, { id: 3 }, { expectedSha256: sha('outdated') }]) {
    refused({ ...args, ...patch }, 'target_mismatch');
  }
  assertOriginal(dbPath);
});

test('无命中、控制符规范化或索引规则额外修改其他片段时拒绝', t => {
  const convUri = 'conversation' + '://01234567';
  for (const value of ['safehold', '\u202e' + command, `${command} ${convUri}`]) {
    const { args, dbPath } = fixture(t, value);
    const before = snapshot(dbPath);
    refused(args, 'unsafe_redaction');
    assert.deepEqual(snapshot(dbPath), before);
  }
});

test('命令列含零字节、损坏 UTF-8 或 BLOB 时拒绝有损解码', t => {
  for (const bytes of [Buffer.from(command + '\0end'), Buffer.concat([Buffer.from(command), Buffer.of(0xff)]), Buffer.from(command)]) {
    const { args, dbPath } = fixture(t);
    withDb(dbPath, db => db.prepare(bytes.length === Buffer.byteLength(command)
      ? 'UPDATE search_docs SET cmd_or_err=? WHERE id=1'
      : 'UPDATE search_docs SET cmd_or_err=CAST(? AS TEXT) WHERE id=1').run(bytes));
    refused({ ...args, expectedSha256: sha(bytes) }, 'unsafe_redaction');
    withDb(dbPath, db => assert.deepEqual(
      Buffer.from(db.prepare('SELECT CAST(cmd_or_err AS BLOB) AS v FROM search_docs WHERE id=1').get().v), bytes));
  }
});

test('识别失败不把整段占位当成成功，不回显异常', t => {
  const { args, dbPath } = fixture(t);
  const rule = CREDENTIAL_RULES.find(r => r.id === 'secret_assignment');
  t.mock.method(rule, 'find', () => { throw new Error(command); });
  refused(args, 'unsafe_redaction');
  assertOriginal(dbPath);
});

test('整格为令牌时，区分索引规则出错的整段占位和正常命中', t => {
  const token = 'ghp_' + 'Ab3Cd4Ef'.repeat(5);
  const { args, dbPath } = fixture(t, token);
  SECRET_PATTERNS.push({ get re() { throw new Error('测试规则错误'); } });
  try { refused(args, 'unsafe_redaction'); } finally { SECRET_PATTERNS.pop(); }
  assert.equal(snapshot(dbPath)[0][0].cmd_or_err, token);
  assert.deepEqual(redactSearchCacheEntry(args), { ok: true, changed: 1, verified: true });
  assert.equal(snapshot(dbPath)[0][0].cmd_or_err, '[secret]');
});

test('有 WAL 读占用或写事务时在改动前拒绝，占用解除后可成功', t => {
  const { args, dbPath } = fixture(t);
  withDb(dbPath, db => {
    for (const sql of ['BEGIN; SELECT * FROM search_docs', 'BEGIN IMMEDIATE']) {
      db.exec(sql);
      refused(args, 'busy');
      assertOriginal(dbPath);
      db.exec('ROLLBACK');
    }
  });
  assert.deepEqual(redactSearchCacheEntry(args), { ok: true, changed: 1, verified: true });
});

test('目录联接、主库或任一旁路日志硬链接均拒绝，不触及链接目标', t => {
  const { root, args, dbPath } = fixture(t);
  const via = join(root, 'via');
  symlinkSync(args.dataDir, via, 'junction');
  refused({ ...args, dataDir: via }, 'unsafe_path');
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const other = join(root, 'other' + suffix);
    writeFileSync(other, 'untouched');
    linkSync(other, dbPath + suffix);
    refused(args, 'unsafe_path');
    assert.equal(readFileSync(other, 'utf8'), 'untouched');
    rmSync(dbPath + suffix);
  }
  linkSync(dbPath, join(root, 'linked.db'));
  refused(args, 'unsafe_path');
  assertOriginal(dbPath);
});

test('不接管来历不明的回滚日志或非空 WAL', t => {
  for (const suffix of ['-journal', '-wal']) {
    const { args, dbPath } = fixture(t);
    writeFileSync(dbPath + suffix, 'untouched');
    refused(args, suffix === '-wal' ? 'busy' : 'unsafe_path');
    assert.equal(readFileSync(dbPath + suffix, 'utf8'), 'untouched');
  }
});

test('额外表、同名替换的触发器、伪造 FTS、未知版本和非 WAL 模式不执行清洗', t => {
  for (const sql of [
    'CREATE TABLE another_table(v TEXT)',
    'DROP TRIGGER docs_au; CREATE TRIGGER docs_au AFTER UPDATE ON search_docs BEGIN DELETE FROM search_files; END',
    'DROP TABLE docs_fts; CREATE TABLE docs_fts (docs_fts TEXT,rank INTEGER)',
    "UPDATE schema_meta SET value='9' WHERE key='schema_version'",
    'PRAGMA journal_mode=DELETE'
  ]) {
    const { args, dbPath } = fixture(t);
    withDb(dbPath, db => db.exec(sql));
    const before = snapshot(dbPath);
    refused(args, 'unsupported_schema');
    assert.deepEqual(snapshot(dbPath), before);
  }
});

test('不为未启用 FTS 的搜索库新建索引或改写命令', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-search-no-fts-'));
  t.after(() => rmSync(dataDir, { force: true, recursive: true }));
  const { dbPath } = ensureSearchFtsDb({ dataDir, simulateNoFts: true });
  withDb(dbPath, db => db.prepare('INSERT INTO search_docs(source,conversation_id,turn_index,cmd_or_err,indexed_ms) VALUES (?,?,?,?,?)')
    .run('ag', 'demo', 1, command, 1));
  const before = sha(readFileSync(dbPath));
  refused({ dataDir, id: 1, expectedSha256: sha(command) }, 'unsupported_schema');
  assert.equal(sha(readFileSync(dbPath)), before);
});

test('更新后索引完整性核对或提交失败时正文和实际索引一并回滚', t => {
  for (const stage of [/integrity-check/i, /^COMMIT/i]) {
    const { args, dbPath } = fixture(t);
    const original = DatabaseSync.prototype.exec;
    const mock = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
      if (stage.test(sql)) throw new Error(command);
      return original.call(this, sql);
    });
    try { refused(args, 'transaction_failed'); } finally { mock.mock.restore(); }
    assertOriginal(dbPath);
    assert.equal(readPending(dbPath), undefined);
  }
});

test('提交后整理失败不可报成功，须核对新摘要并在零改写时重建失步的索引', t => {
  const { args, dbPath } = fixture(t);
  const original = DatabaseSync.prototype.exec;
  const mock = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (/^VACUUM/i.test(sql)) throw new Error(command);
    return original.call(this, sql);
  });
  try { refused(args, 'cleanup_failed', 1); } finally { mock.mock.restore(); }
  assert.equal(readPending(dbPath), pendingValue);
  refused(args, 'target_mismatch');
  withDb(dbPath, db => {
    // 只在合成库中制造内容表干净、倒排索引仍包含旧命令的情形。
    db.prepare('INSERT INTO docs_fts(rowid,title,body,cmd_or_err) VALUES (?,?,?,?)').run(1, 'demo', '', command);
    assert.equal(matches(db, sample), 1);
  });
  const retry = { ...args, expectedSha256: sha(masked) };
  assert.deepEqual(redactSearchCacheEntry(retry), { ok: true, changed: 0, verified: true });
  withDb(dbPath, db => assert.equal(matches(db, sample), 0));
  assert.equal(readFileSync(dbPath).includes(sample), false);
});

test('检查点返回非零 busy 时不报完成，也不将已提交的改动报成零', t => {
  const { args } = fixture(t);
  const original = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (/wal_checkpoint/i.test(sql)) return { get: () => ({ busy: 1 }) };
    return original.call(this, sql);
  });
  refused(args, 'cleanup_failed', 1);
});

const pendingKey = 'host_redaction_pending_v1';
const pendingValue = JSON.stringify({ kind: 'search', id: 1 });

function readPending(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare('SELECT value FROM schema_meta WHERE key=?').get(pendingKey)?.value;
  } finally { db.close(); }
}

// 子进程完成真实 SQLite 提交，随后直接退出，不经过 finally 或正常关闭连接时的自动检查点。
function interruptAfterCommit({ args, dbPath }, setupSql, stage = 'commit') {
  const moduleUrl = new URL('../src/core/search-cache-maintenance.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    import { redactSearchCacheEntry } from ${JSON.stringify(moduleUrl)};
    const { args, dbPath, setupSql, stage } = JSON.parse(process.argv[1]);
    if (setupSql) {
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;' + setupSql + '; COMMIT');
      process.exit(72);
    }
    const exec = DatabaseSync.prototype.exec;
    let committed = false;
    DatabaseSync.prototype.exec = function (sql) {
      if (committed && stage === 'checkpoint' && /^BEGIN EXCLUSIVE/i.test(sql)) process.exit(72);
      const result = exec.call(this, sql);
      if (/^COMMIT/i.test(sql)) committed = true;
      if ((stage === 'commit' && committed) || (stage === 'vacuum' && /^VACUUM/i.test(sql))) process.exit(72);
      return result;
    };
    redactSearchCacheEntry(args);
  `, JSON.stringify({ args, dbPath, setupSql, stage })], { timeout: 15000, windowsHide: true });
  assert.equal(child.status, 72);
  assert.equal(readFileSync(dbPath + '-wal').length > 0, stage !== 'checkpoint');
}

function fileDigests(path) {
  return ['', '-wal'].map(suffix => existsSync(path + suffix) && sha(readFileSync(path + suffix)));
}

test('跨进程提交后中断，读占用与错误目标或旧摘要不能写回 WAL', t => {
  const f = fixture(t);
  const { args, dbPath } = f;
  const other = snapshot(dbPath)[0][1].cmd_or_err;
  interruptAfterCommit(f);
  assert.ok(readFileSync(dbPath).includes(sample));
  const before = fileDigests(dbPath);
  const retry = { ...args, expectedSha256: sha(masked) };
  refused(args, 'target_mismatch');
  refused({ ...args, id: 2, expectedSha256: sha(other) }, 'busy');
  assert.deepEqual(fileDigests(dbPath), before);
  assert.equal(readPending(dbPath), pendingValue);
  const reader = new DatabaseSync(dbPath, { readOnly: true });
  try {
    reader.exec('BEGIN; SELECT * FROM search_docs');
    refused(retry, 'busy');
    assert.deepEqual(fileDigests(dbPath), before);
  } finally { reader.close(); }
  assert.equal(readPending(dbPath), pendingValue);
});

test('跨进程提交后中断，直接用命令当前摘要恢复，清除旧字节并保持范围', t => {
  const f = fixture(t);
  const { args, dbPath } = f;
  const expected = snapshot(dbPath);
  expected[0][0].cmd_or_err = masked;
  interruptAfterCommit(f);
  assert.ok(readFileSync(dbPath).includes(sample));
  const retry = { ...args, expectedSha256: sha(masked) };
  assert.deepEqual(redactSearchCacheEntry(retry), { ok: true, changed: 0, verified: true });
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    if (existsSync(dbPath + suffix)) assert.equal(readFileSync(dbPath + suffix).includes(sample), false);
  }
  assert.deepEqual(snapshot(dbPath), expected);
  withDb(dbPath, db => {
    assert.equal(matches(db, sample), 0);
    assert.equal(matches(db, 'safehold'), 1);
    assert.equal(matches(db, 'KeepOtherRow77'), 1);
    assert.equal(matches(db, 'OtherField66'), 1);
    db.exec("INSERT INTO docs_fts(docs_fts, rank) VALUES ('integrity-check', 1)");
  });
});

test('真实 VACUUM 完成后及首次截断后中断，重开均能识别待整理状态并重试', t => {
  for (const stage of ['vacuum', 'checkpoint']) {
    const f = fixture(t);
    interruptAfterCommit(f, undefined, stage);
    assert.equal(readPending(f.dbPath), pendingValue);
    refused(f.args, 'target_mismatch');
    const retry = { ...f.args, expectedSha256: sha(masked) };
    assert.deepEqual(redactSearchCacheEntry(retry), { ok: true, changed: 0, verified: true });
    assert.equal(readPending(f.dbPath), undefined);
    assert.equal(readFileSync(f.dbPath).includes(sample), false);
  }
});

test('定向提交中断后全量命令必须拒绝接管，定向恢复后独立复扫才可确认干净', t => {
  const f = fixture(t);
  const { dataDir } = f.args;
  // 本例只留一个命中，确保看到的失败来自待整理状态。
  withDb(f.dbPath, db => db.exec("UPDATE search_docs SET body='body'; UPDATE search_docs SET cmd_or_err='keep' WHERE id=2"));
  interruptAfterCommit(f);
  const before = fileDigests(f.dbPath);
  const cli = fileURLToPath(new URL('../src/cli/evolution-cli.mjs', import.meta.url));
  const run = (name, code, ...extra) => {
    const child = spawnSync(process.execPath, [cli, name, '--data-dir', dataDir, '--json', ...extra], {
      env: { ...process.env, PLUGIN_DATA: dataDir, TIANGONG_HOME: join(f.root, 'home') },
      encoding: 'utf8', windowsHide: true, timeout: 20000
    });
    assert.equal(child.status, code);
    for (const value of [sample, sha(masked), f.args.expectedSha256]) {
      assert.equal((child.stdout + child.stderr).includes(value), false);
    }
    return JSON.parse(child.stdout);
  };
  for (const name of ['scan-secrets', 'redact-secrets']) {
    const result = run(name, 1);
    const verification = result.verification ?? result;
    assert.equal(verification.ok, false);
    assert.equal(verification.clean, false);
    assert.equal(verification.total, 0);
    assert.equal(result.hostDatabases.files[0].reason, 'search_cleanup_pending');
    assert.deepEqual(fileDigests(f.dbPath), before);
    assert.equal(readPending(f.dbPath), pendingValue);
  }
  const retry = run('redact-search-cache', 0, '--id', '1', '--expected-sha256', sha(masked));
  assert.deepEqual(retry, { ok: true, changed: 0, verified: true });
  assert.equal(readFileSync(f.dbPath).includes(sample), false);
  const after = run('scan-secrets', 0);
  assert.equal(after.clean, true);
  assert.equal(after.total, 0);
});

test('有真实提交的 WAL 缺标记、标记无效、属于全量或其他目标时绝不接管', t => {
  for (const state of [null, 'unknown', '{"kind":"full"}', '{"kind":"search","id":2}']) {
    const f = fixture(t, masked);
    const insert = state ? `INSERT INTO schema_meta VALUES ('${pendingKey}','${state}')` : '';
    interruptAfterCommit(f, 'UPDATE search_files SET updated_ms=99;' + insert);
    const before = fileDigests(f.dbPath);
    refused(f.args, 'busy');
    assert.deepEqual(fileDigests(f.dbPath), before);
  }
});

test('标记在合法前缀后还有零字节和未知值时不能接管 WAL', t => {
  const f = fixture(t, masked);
  interruptAfterCommit(f, `INSERT INTO schema_meta VALUES ('${pendingKey}','${pendingValue}' || char(0) || 'tail')`);
  const before = fileDigests(f.dbPath);
  refused(f.args, 'busy');
  assert.deepEqual(fileDigests(f.dbPath), before);
});

test('同一标记下布局不符或命令又被改写，不能接管非空 WAL', t => {
  for (const [value, extra, reason] of [
    [masked, 'CREATE TABLE unexpected(x)', 'unsupported_schema'],
    [command, '', 'unsafe_redaction']
  ]) {
    const f = fixture(t, value);
    interruptAfterCommit(f, `INSERT INTO schema_meta VALUES ('${pendingKey}','${pendingValue}');${extra}`);
    const before = fileDigests(f.dbPath);
    refused(f.args, reason);
    assert.deepEqual(fileDigests(f.dbPath), before);
  }
});

test('主库已含待整理标记，也不能删除来历不明的 WAL', t => {
  const { dbPath, args } = fixture(t, masked);
  withDb(dbPath, db => db.prepare('INSERT INTO schema_meta VALUES (?,?)').run(pendingKey, pendingValue));
  writeFileSync(dbPath + '-wal', 'invalid-wal');
  const before = fileDigests(dbPath);
  refused(args, 'busy');
  assert.deepEqual(fileDigests(dbPath), before);
});

test('完整标记后还带截断帧时拒绝接管，保留 WAL 原件', t => {
  const f = fixture(t, masked);
  interruptAfterCommit(f, `INSERT INTO schema_meta VALUES ('${pendingKey}','${pendingValue}')`);
  appendFileSync(f.dbPath + '-wal', Buffer.alloc(24));
  const before = fileDigests(f.dbPath);
  refused(f.args, 'busy');
  assert.deepEqual(fileDigests(f.dbPath), before);
});

test('无 WAL 时也不能覆盖全量或无关文档的待整理标记', t => {
  for (const state of ['unknown', '{"kind":"full"}', '{"kind":"search","id":2}']) {
    const { args, dbPath } = fixture(t);
    withDb(dbPath, db => db.prepare('INSERT INTO schema_meta VALUES (?,?)').run(pendingKey, state));
    const before = sha(readFileSync(dbPath));
    refused(args, 'busy');
    assert.equal(sha(readFileSync(dbPath)), before);
    assert.equal(readPending(dbPath), state);
  }
});

test('首次或最终截断失败均保留标记，重开后以新摘要重试才能成功', t => {
  for (const failAt of [1, 2]) {
    const { args, dbPath } = fixture(t);
    let checkpoints = 0;
    const prepare = DatabaseSync.prototype.prepare;
    const mock = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
      if (/wal_checkpoint\(TRUNCATE\)/i.test(sql) && ++checkpoints === failAt) return { get: () => ({ busy: 1 }) };
      return prepare.call(this, sql);
    });
    try { refused(args, 'cleanup_failed', 1); } finally { mock.mock.restore(); }
    assert.equal(checkpoints, failAt);
    assert.equal(readPending(dbPath), pendingValue);
    refused(args, 'target_mismatch');
    assert.deepEqual(redactSearchCacheEntry({ ...args, expectedSha256: sha(masked) }), {
      ok: true, changed: 0, verified: true
    });
    assert.equal(readPending(dbPath), undefined);
  }
});

test('检查点没有报忙但未核实全部截断时，不清除待整理标记', t => {
  const { args, dbPath } = fixture(t);
  const prepare = DatabaseSync.prototype.prepare;
  let first = true;
  const mock = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    const stmt = prepare.call(this, sql);
    if (!first || !/wal_checkpoint\(TRUNCATE\)/i.test(sql)) return stmt;
    first = false;
    return { get: () => ({ ...stmt.get(), log: 1 }) };
  });
  try { refused(args, 'cleanup_failed', 1); } finally { mock.mock.restore(); }
  assert.equal(readPending(dbPath), pendingValue);
});
