/**
 * 天工（TianGong）v0.22.0 跨端跨会话 FTS5 全文检索（search-fts.db）单测
 *
 * 覆盖全部 11 项强制正向与反向用例：
 * ① 文件截断后 offset_bytes 归零重建且无旧残行 + 0x0a 换行边界
 * ② 重复索引同一行与追加新行不产生重复 doc
 * ③ sk- / ghp_ / AIza / PEM / conversation:// 脱敏为 [secret]、base64 替换为 [binary] 且个人路径保留
 * ④ 损坏库重命名 search-fts.db.corrupt-<ts> 后清理 -wal/-shm 并重建
 * ⑤ <3 字与模拟无 FTS5 降级走参数化 LIKE ESCAPE '\'（含 %_'"\ 注入样本）
 * ⑥ 查询空串与超 200 字报错拒收（code: 'INVALID_PARAMS'）
 * ⑦ 未开 claudeEnabled 不扫 Claude 且查询 Claude 结果为空
 * ⑧ 180 天与超体量裁剪 + incremental_vacuum + FTS optimize + 每日限流
 * ⑨ 跳过 Claude subagents/ 与仅 is_error===true 报错提取 + AG 非报错排除
 * ⑩ 关闭索引开关后零写入 + 失败隔离 search_index_error（每文件每天最多 1 条）
 * ⑪ 并发读与分批写入不报 SQLITE_BUSY
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readEvents } from '../src/core/events.mjs';
import {
  SEARCH_FTS_SCHEMA_VERSION,
  ensureSearchFtsDb,
  getSearchFtsDbPath,
  getSearchIndexStatus,
  indexSessionsBatch,
  probeFts5Support,
  pruneSearchFtsDb,
  searchSessions,
  startSessionSearchIndexer
} from '../src/core/session-search-fts.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'tg-fts-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeIsolatedEnv() {
  const root = makeTempDir();
  return {
    root,
    dataDir: join(root, 'plugin-data'),
    appDataDir: join(root, 'ag-appdata'),
    claudeProjectsDir: join(root, 'claude-projects')
  };
}

function writeAgTranscript(appDataDir, convId, lines) {
  const filePath = join(appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(dirname(filePath), { recursive: true });
  const content = lines.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('\n') + '\n';
  writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function writeClaudeJsonl(claudeProjectsDir, projectName, relFileName, lines) {
  const filePath = join(claudeProjectsDir, projectName, relFileName);
  mkdirSync(dirname(filePath), { recursive: true });
  const content = lines.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join('\n') + '\n';
  writeFileSync(filePath, content, 'utf8');
  return filePath;
}

test.after(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略 Windows 瞬态清理锁
    }
  }
});

test('1. 探测 FTS5、建库 Pragma/DDL 与只读状态查询不新建库文件', () => {
  const env = makeIsolatedEnv();
  const expectedPath = join(env.dataDir, 'db', 'search-fts.db');
  assert.equal(getSearchFtsDbPath({ dataDir: env.dataDir }), expectedPath);
  assert.equal(
    getSearchFtsDbPath({ appDataDir: env.appDataDir }),
    join(env.appDataDir, 'plugin_data', 'tiangong', 'db', 'search-fts.db')
  );
  assert.equal(SEARCH_FTS_SCHEMA_VERSION, 1);

  const probeOk = probeFts5Support();
  assert.equal(probeOk.available, true);
  const probeNo = probeFts5Support({ simulateNoFts: true });
  assert.equal(probeNo.available, false);
  assert.match(String(probeNo.error || ''), /FTS5/);

  // 库尚未创建时，查询状态与搜索绝不可建库
  const statusBefore = getSearchIndexStatus({ dataDir: env.dataDir });
  assert.equal(statusBefore.totalDocs, 0);
  assert.equal(statusBefore.totalFiles, 0);
  assert.equal(statusBefore.dbBytes, 0);
  assert.equal(existsSync(expectedPath), false);

  const searchBefore = searchSessions({ query: 'anything' }, { dataDir: env.dataDir });
  assert.equal(searchBefore.total, 0);
  assert.equal(existsSync(expectedPath), false);

  const initRes = ensureSearchFtsDb({ dataDir: env.dataDir });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.ftsAvailable, true);
  assert.equal(initRes.rebuiltFromCorruption, false);
  assert.equal(initRes.schemaVersion, 1);
  assert.equal(existsSync(expectedPath), true);

  // 校验 Pragma 与 DDL 完整性
  const db = new DatabaseSync(expectedPath, { readOnly: true });
  try {
    const autoVac = db.prepare('PRAGMA auto_vacuum').get();
    assert.equal(autoVac.auto_vacuum, 2); // INCREMENTAL
    const jMode = db.prepare('PRAGMA journal_mode').get();
    assert.equal(String(jMode.journal_mode).toLowerCase(), 'wal');
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'index', 'trigger')").all().map((r) => r.name)
    );
    for (const req of ['schema_meta', 'search_files', 'search_docs', 'uq_doc', 'idx_doc_ws', 'idx_doc_time', 'docs_fts', 'docs_ai', 'docs_ad', 'docs_au']) {
      assert.equal(tables.has(req), true, `缺少对象: ${req}`);
    }
  } finally {
    db.close();
  }

  // 模拟无 FTS5 环境建库
  const noFtsEnv = makeIsolatedEnv();
  const noFtsInit = ensureSearchFtsDb({ dataDir: noFtsEnv.dataDir, simulateNoFts: true });
  assert.equal(noFtsInit.ok, true);
  assert.equal(noFtsInit.ftsAvailable, false);
  const noFtsStatus = getSearchIndexStatus({ dataDir: noFtsEnv.dataDir, simulateNoFts: true });
  assert.equal(noFtsStatus.ftsAvailable, false);
});

test('2. 反向用例①：文件截断后 offset_bytes 归零重建且无旧残行，及 0x0a 半行边界控制', async () => {
  const env = makeIsolatedEnv();
  const convId = 'conv-truncate-1';
  const tp = join(env.appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(dirname(tp), { recursive: true });

  const line1 = JSON.stringify({ type: 'USER_INPUT', content: 'old_alpha_keyword first turn', ts: 1000 }) + '\n';
  const line2 = JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'old_beta_keyword reply', ts: 2000 }) + '\n';
  const halfTail = '{"type":"USER_INPUT","content":"half_incomplete_line'; // 无结尾 \n
  writeFileSync(tp, line1 + line2 + halfTail, 'utf8');

  const expectedOffset = Buffer.byteLength(line1 + line2, 'utf8');
  const r1 = await indexSessionsBatch({ dataDir: env.dataDir, appDataDir: env.appDataDir });
  assert.equal(r1.ok, true);
  assert.equal(r1.indexedDocs, 2);

  // 验证 offset_bytes 仅推进至最后一个完整 \n 边界
  const dbPath = getSearchFtsDbPath({ dataDir: env.dataDir });
  const dbCheck = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const fileRow = dbCheck.prepare('SELECT offset_bytes FROM search_files WHERE source = ?').get('antigravity');
    assert.equal(fileRow.offset_bytes, expectedOffset);
  } finally {
    dbCheck.close();
  }
  assert.equal(searchSessions({ query: 'old_alpha_keyword' }, { dataDir: env.dataDir }).total, 1);
  assert.equal(searchSessions({ query: 'half_incomplete' }, { dataDir: env.dataDir }).total, 0);

  // 截断重建为更短文件（size < offset_bytes）
  const newLine = JSON.stringify({ type: 'USER_INPUT', content: 'rebuilt_gamma_keyword clean', ts: 3000 }) + '\n';
  writeFileSync(tp, newLine, 'utf8');
  assert.ok(statSync(tp).size < expectedOffset);

  const r2 = await indexSessionsBatch({ dataDir: env.dataDir, appDataDir: env.appDataDir });
  assert.equal(r2.ok, true);
  assert.equal(r2.scannedFiles, 1);

  assert.equal(searchSessions({ query: 'old_alpha_keyword' }, { dataDir: env.dataDir }).total, 0);
  assert.equal(searchSessions({ query: 'old_beta_keyword' }, { dataDir: env.dataDir }).total, 0);
  const gammaRes = searchSessions({ query: 'rebuilt_gamma_keyword' }, { dataDir: env.dataDir });
  assert.equal(gammaRes.total, 1);

  const dbAfter = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const fileRow = dbAfter.prepare('SELECT offset_bytes FROM search_files WHERE source = ?').get('antigravity');
    assert.equal(fileRow.offset_bytes, Buffer.byteLength(newLine, 'utf8'));
    const cnt = dbAfter.prepare('SELECT COUNT(*) AS c FROM search_docs').get();
    assert.equal(cnt.c, 1);
  } finally {
    dbAfter.close();
  }

  // 截断为空文件（0 字节）应清除全部旧记录
  writeFileSync(tp, '', 'utf8');
  await indexSessionsBatch({ dataDir: env.dataDir, appDataDir: env.appDataDir });
  assert.equal(searchSessions({ query: 'rebuilt_gamma_keyword' }, { dataDir: env.dataDir }).total, 0);
  assert.equal(getSearchIndexStatus({ dataDir: env.dataDir }).totalDocs, 0);
});

test('3. 反向用例②：重复索引同一行与追加新行不产生重复 doc（含续轮与新轮）', async () => {
  const env = makeIsolatedEnv();
  const convId = 'conv-idempotent-1';
  const tp = writeAgTranscript(env.appDataDir, convId, [
    { type: 'USER_INPUT', content: 'turn_one_user_prompt', ts: 1000 },
    { type: 'PLANNER_RESPONSE', content: 'turn_one_assistant_part1', ts: 2000 }
  ]);

  const r1 = await indexSessionsBatch({ dataDir: env.dataDir, appDataDir: env.appDataDir });
  assert.equal(r1.indexedDocs, 2);

  // 无变更再次运行：零扫描、零重复
  const r2 = await indexSessionsBatch({ dataDir: env.dataDir, appDataDir: env.appDataDir });
  assert.equal(r2.scannedFiles, 0);
  assert.equal(getSearchIndexStatus({ dataDir: env.dataDir }).totalDocs, 2);

  // 模拟将 offset_bytes 回拨为 0 重跑同一行：ON CONFLICT DO UPDATE 幂等，doc 总数与 FTS 仍为 2
  const dbPath = getSearchFtsDbPath({ dataDir: env.dataDir });
  const dbMut = new DatabaseSync(dbPath);
  try {
    dbMut.exec('UPDATE search_files SET offset_bytes = 0, size = 0');
  } finally {
    dbMut.close();
  }
  await indexSessionsBatch({ dataDir: env.dataDir, appDataDir: env.appDataDir });
  assert.equal(getSearchIndexStatus({ dataDir: env.dataDir }).totalDocs, 2);
  assert.equal(searchSessions({ query: 'turn_one_user_prompt' }, { dataDir: env.dataDir }).total, 1);

  // 追加同轮续行与第 2 轮新问答：保留原 doc 且各自获得独立 (turn_index, part)
  const existingContent = readFileSync(tp, 'utf8');
  const appended = [
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'turn_one_assistant_part2', ts: 2500 }),
    JSON.stringify({ type: 'USER_INPUT', content: 'turn_two_user_prompt', ts: 3000 })
  ].join('\n') + '\n';
  writeFileSync(tp, existingContent + appended, 'utf8');

  const r3 = await indexSessionsBatch({ dataDir: env.dataDir, appDataDir: env.appDataDir });
  assert.equal(r3.indexedDocs, 2);
  assert.equal(getSearchIndexStatus({ dataDir: env.dataDir }).totalDocs, 4);

  const part1Hit = searchSessions({ query: 'turn_one_assistant_part1' }, { dataDir: env.dataDir });
  const part2Hit = searchSessions({ query: 'turn_one_assistant_part2' }, { dataDir: env.dataDir });
  const turn2Hit = searchSessions({ query: 'turn_two_user_prompt' }, { dataDir: env.dataDir });
  assert.equal(part1Hit.items[0].turnIndex, 1);
  assert.equal(part2Hit.items[0].turnIndex, 1);
  assert.equal(turn2Hit.items[0].turnIndex, 2);

  // turn_index = 0 增量追加回归：首批仅有 PLANNER_RESPONSE（无 USER_INPUT），追加同轮 PLANNER_RESPONSE 不覆写首条
  const zeroTurnEnv = makeIsolatedEnv();
  const zeroTp = writeAgTranscript(zeroTurnEnv.appDataDir, 'conv-zero-turn', [
    { type: 'PLANNER_RESPONSE', content: 'zero_turn_initial_planner_doc', ts: 4000 }
  ]);
  const z1 = await indexSessionsBatch({ dataDir: zeroTurnEnv.dataDir, appDataDir: zeroTurnEnv.appDataDir });
  assert.equal(z1.indexedDocs, 1);

  const zContent = readFileSync(zeroTp, 'utf8');
  writeFileSync(
    zeroTp,
    zContent + JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'zero_turn_appended_planner_doc', ts: 4500 }) + '\n',
    'utf8'
  );
  const z2 = await indexSessionsBatch({ dataDir: zeroTurnEnv.dataDir, appDataDir: zeroTurnEnv.appDataDir });
  assert.equal(z2.indexedDocs, 1);
  assert.equal(getSearchIndexStatus({ dataDir: zeroTurnEnv.dataDir }).totalDocs, 2);
  assert.equal(searchSessions({ query: 'zero_turn_initial_planner_doc' }, { dataDir: zeroTurnEnv.dataDir }).total, 1);
  assert.equal(searchSessions({ query: 'zero_turn_appended_planner_doc' }, { dataDir: zeroTurnEnv.dataDir }).total, 1);

  const zeroDb = new DatabaseSync(getSearchFtsDbPath({ dataDir: zeroTurnEnv.dataDir }), { readOnly: true });
  try {
    const rows = zeroDb.prepare('SELECT turn_index, part FROM search_docs ORDER BY part ASC').all();
    assert.deepEqual(
      rows.map((r) => ({ turnIndex: r.turn_index, part: r.part })),
      [
        { turnIndex: 0, part: 0 },
        { turnIndex: 0, part: 1 }
      ]
    );
  } finally {
    zeroDb.close();
  }
});

test('4. 反向用例③：凭据与 conversation:// 脱敏为 [secret]、base64 替换为 [binary]、个人路径保留及 UTF-8 安全截断', async () => {
  const env = makeIsolatedEnv();
  const fakeSk = ['sk', '-', 'AbCdEf1234567890AbCdEf123456'].join('');
  const fakeSkProj = ['sk', '-proj-', 'AbCdEf123456_7890AbCdEf-1234567890'].join('');
  const fakeGh = ['ghp', '_', 'AbCdEf1234567890AbCdEf12'].join('');
  const fakeAiza = ['AIza', 'SyAbCdEf1234567890AbCdEf1234567890123'].join('');
  const fakeConv = ['conversation', '://', '12345678-1234-5678-90ab-cdef12345678'].join('');
  const fakePem = ['-----BEGIN ', 'PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASCA\n-----END ', 'PRIVATE KEY-----'].join('');
  const fakeBase64 = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo'.repeat(10) + '==';
  const personalWinPath = 'C:\\Users\\alice_dev\\repo\\src\\secret-checker.mjs';
  const personalPosixPath = '/Users/bob_dev/workspace/app.ts';
  const suppChar = String.fromCodePoint(0x20000); // 4 字节增补平面字符

  const over8KB = `USER_MSG ${fakeSk} ${fakeSkProj} ${fakeConv} ${personalWinPath} ${suppChar.repeat(2500)}`;
  const chunk7KB = `ASSISTANT_CHUNK_${suppChar.repeat(1750)}`;
  const over4KBCmd = `node check.mjs ${fakeGh} --flag=${'a'.repeat(4500)}`;
  const over4KBErr = `${'noise_line\n'.repeat(600)}FATAL_ERR ${fakeAiza} ${fakePem}`;
  const manyPaths = Array.from({ length: 70 }, (_, i) => `${personalPosixPath.replace('app.ts', `mod-${i}/file.ts`)}`);

  writeAgTranscript(env.appDataDir, 'conv-redact-1', [
    { type: 'SYSTEM_MESSAGE', content: 'INTERNAL_SYSTEM_DO_NOT_INDEX', ts: 1000 },
    { type: 'USER_INPUT', content: over8KB, ts: 2000 },
    { type: 'PLANNER_RESPONSE', thinking: 'HIDDEN_THINKING_DO_NOT_INDEX', content: `${chunk7KB} data:image/png;base64,AAAA ${fakeBase64}`, ts: 3000 },
    { type: 'PLANNER_RESPONSE', content: chunk7KB, ts: 3100 },
    { type: 'PLANNER_RESPONSE', content: chunk7KB, ts: 3200 },
    { type: 'PLANNER_RESPONSE', content: chunk7KB, ts: 3300 },
    {
      type: 'PLANNER_RESPONSE',
      content: chunk7KB,
      tool_calls: [{ name: 'run_command', args: { CommandLine: over4KBCmd, paths: manyPaths } }],
      ts: 3400
    },
    { type: 'GENERIC', error: 'fail', content: over4KBErr, ts: 3500 }
  ]);

  const res = await indexSessionsBatch({ dataDir: env.dataDir, appDataDir: env.appDataDir });
  assert.equal(res.ok, true);

  const dbPath = getSearchFtsDbPath({ dataDir: env.dataDir });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const docs = db.prepare('SELECT * FROM search_docs ORDER BY id ASC').all();
    assert.ok(docs.length >= 5);

    let turnBodyBytes = 0;
    for (const d of docs) {
      const combined = `${d.title}\n${d.body}\n${d.cmd_or_err}\n${d.file_paths}`;
      assert.equal(combined.includes(fakeSk), false);
      assert.equal(combined.includes(fakeSkProj), false);
      assert.equal(combined.includes(fakeGh), false);
      assert.equal(combined.includes(fakeAiza), false);
      assert.equal(combined.includes(fakeConv), false);
      assert.equal(combined.includes('MIIBVQIBADAN'), false);
      assert.equal(combined.includes('QUJDREVGR0hJ'), false);
      assert.equal(combined.includes('INTERNAL_SYSTEM_DO_NOT_INDEX'), false);
      assert.equal(combined.includes('HIDDEN_THINKING_DO_NOT_INDEX'), false);

      assert.ok(Buffer.byteLength(d.body, 'utf8') <= 8 * 1024);
      assert.ok(Buffer.byteLength(d.cmd_or_err, 'utf8') <= 4 * 1024);
      assert.ok(Buffer.byteLength(d.file_paths, 'utf8') <= 2 * 1024);
      assert.equal(d.body.isWellFormed(), true);
      assert.equal(d.cmd_or_err.isWellFormed(), true);
      assert.equal(d.file_paths.isWellFormed(), true);

      if (d.turn_index === 1) {
        turnBodyBytes += Buffer.byteLength(d.body, 'utf8');
      }
    }
    assert.ok(turnBodyBytes <= 32 * 1024);

    const userDoc = docs.find((d) => d.role === 'user');
    assert.ok(userDoc.body.includes('USER_MSG [secret] [secret] [secret]'));
    assert.ok(userDoc.body.includes('alice_dev'));
    assert.equal(userDoc.body.endsWith('…'), true);

    const assistantDoc = docs.find((d) => d.role === 'assistant');
    assert.ok(assistantDoc.body.includes('[binary]'));

    const cmdDoc = docs.find((d) => d.role === 'command');
    assert.ok(cmdDoc.cmd_or_err.includes('[secret]'));
    assert.equal(cmdDoc.cmd_or_err.endsWith('…'), true);
    assert.equal(cmdDoc.file_paths.endsWith('…'), true);
    assert.ok(cmdDoc.file_paths.includes('/Users/bob_dev/workspace/'));

    const errDoc = docs.find((d) => d.role === 'error');
    assert.ok(errDoc.cmd_or_err.includes('[secret]'));
    assert.ok(errDoc.cmd_or_err.startsWith('…'));
  } finally {
    db.close();
  }

  // 确认保留的个人路径（正文与 file_paths）可被检索与返回
  const pathHit = searchSessions({ query: 'alice_dev' }, { dataDir: env.dataDir });
  assert.equal(pathHit.total, 1);
  assert.ok(pathHit.items[0].body.includes('alice_dev'));
  const cmdWithPathHit = searchSessions({ query: 'check.mjs', onlyCommands: true }, { dataDir: env.dataDir });
  assert.equal(cmdWithPathHit.total, 1);
  assert.ok(cmdWithPathHit.items[0].filePaths.some((p) => p.includes('/Users/bob_dev/workspace/')));
});

test('5. 反向用例④：损坏库重命名 search-fts.db.corrupt-<ts> 并清理 -wal/-shm 后重建', async () => {
  const env = makeIsolatedEnv();
  const dbPath = getSearchFtsDbPath({ dataDir: env.dataDir });
  mkdirSync(dirname(dbPath), { recursive: true });

  const garbage = 'CORRUPT_HEADER_NOT_SQLITE_DATABASE';
  writeFileSync(dbPath, garbage, 'utf8');
  writeFileSync(`${dbPath}-wal`, 'stale-wal-bytes', 'utf8');
  writeFileSync(`${dbPath}-shm`, 'stale-shm-bytes', 'utf8');

  const fixedTs = 1770000012345;
  const ensureRes = ensureSearchFtsDb({ dataDir: env.dataDir, now: fixedTs });
  assert.equal(ensureRes.ok, true);
  assert.equal(ensureRes.rebuiltFromCorruption, true);
  assert.equal(existsSync(`${dbPath}.corrupt-${fixedTs}`), true);
  assert.equal(readFileSync(`${dbPath}.corrupt-${fixedTs}`, 'utf8'), garbage);
  assert.equal(existsSync(`${dbPath}-wal`), false);
  assert.equal(existsSync(`${dbPath}-shm`), false);

  // 再次写入损坏文件并通过 indexSessionsBatch 触发自愈并索引新文件
  writeAgTranscript(env.appDataDir, 'conv-after-corrupt', [
    { type: 'USER_INPUT', content: 'after_corruption_rebuild_ok', ts: 5000 }
  ]);
  const dbCorrupt = new DatabaseSync(dbPath);
  dbCorrupt.close();
  writeFileSync(dbPath, Buffer.from([0x00, 0x01, 0x02, 0xff, 0xee]));

  const batchRes = await indexSessionsBatch({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: fixedTs + 100
  });
  assert.equal(batchRes.ok, true);
  assert.equal(batchRes.rebuiltFromCorruption, true);
  assert.equal(existsSync(`${dbPath}.corrupt-${fixedTs + 100}`), true);
  assert.equal(searchSessions({ query: 'after_corruption_rebuild_ok' }, { dataDir: env.dataDir }).total, 1);
});

test('6. 反向用例⑤：<3 字与模拟无 FTS5 降级走参数化 LIKE ESCAPE 并防 %_\'"\\ 注入', async () => {
  const env = makeIsolatedEnv();
  const longPhrase = 'decoy_percent_underscore_text without literal punctuation extra_long_keyword_tail_segment';
  assert.ok(longPhrase.length >= 75);
  const suppPair = String.fromCodePoint(0x20000, 0x20001);
  const lines = [
    { type: 'USER_INPUT', content: 'short_token db query check', ts: 1000 },
    { type: 'PLANNER_RESPONSE', content: 'literal_special_hit %_\'"\\ marker', ts: 2000 },
    { type: 'PLANNER_RESPONSE', content: longPhrase, ts: 3000 },
    { type: 'PLANNER_RESPONSE', content: `supp_plane_pair ${suppPair} hit`, ts: 3500 }
  ];
  // 追加 220 条含 "xy" 的历史消息验证 LIKE 候选窗上限 200
  for (let i = 0; i < 220; i += 1) {
    lines.push({ type: 'USER_INPUT', content: `window_item_${i} xy_payload`, ts: 4000 + i });
  }
  writeAgTranscript(env.appDataDir, 'conv-like-1', lines);

  // 带标题与命令的会话用于校验 title / cmd_or_err snippet 回退与 highlight 纯文本偏移
  writeClaudeJsonl(env.claudeProjectsDir, 'proj-like', 'sess-like.jsonl', [
    { type: 'custom-title', customTitle: '标题专属命中TitleOnlyToken' },
    {
      type: 'assistant',
      timestamp: '2026-06-01T00:00:00Z',
      message: {
        content: [
          { type: 'text', text: '普通正文文本没有该词' },
          { type: 'tool_use', name: 'Bash', input: { command: 'npm run CmdOnlyToken --flag' } }
        ]
      }
    }
  ]);

  await indexSessionsBatch({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    claudeProjectsDir: env.claudeProjectsDir,
    indexClaudeHistory: true
  });

  // 1) <3 字符在 FTS 可用时仍走 LIKE 降级，且生成 \u0001/\u0002 摘要与精确 highlight 偏移
  const twoCharRes = searchSessions({ query: 'db' }, { dataDir: env.dataDir, claudeEnabled: true });
  assert.equal(twoCharRes.ftsAvailable, true);
  assert.equal(twoCharRes.degradedLike, true);
  assert.equal(twoCharRes.total, 1);
  const snip2 = twoCharRes.items[0].snippet;
  assert.ok(snip2.includes('\u0001') && snip2.includes('\u0002'));
  const plain2 = snip2.replace(/[\u0001\u0002]/g, '');
  const [s2, e2] = twoCharRes.items[0].highlight[0];
  assert.equal(plain2.slice(s2, e2).toLowerCase(), 'db');

  // 2) 模拟无 FTS5 环境走 LIKE ESCAPE '\'，含 %_'"\ 注入样本仅精确命中含字面量的那行
  const injQuery = "%_'\"\\";
  const injRes = searchSessions({ query: injQuery }, { dataDir: env.dataDir, simulateNoFts: true });
  assert.equal(injRes.ftsAvailable, false);
  assert.equal(injRes.degradedLike, true);
  assert.equal(injRes.total, 1);
  assert.ok(injRes.items[0].body.includes('literal_special_hit'));

  // 3) LIKE 候选窗不超过 200 行
  const winRes = searchSessions({ query: 'xy' }, { dataDir: env.dataDir });
  assert.equal(winRes.degradedLike, true);
  assert.equal(winRes.total, 200);

  // 4) FTS5 下 title、cmd_or_err 与超长关键词（>66 字符）摘要及 highlight 偏移校验
  const titleHit = searchSessions({ query: 'TitleOnlyToken' }, { dataDir: env.dataDir, claudeEnabled: true });
  assert.equal(titleHit.degradedLike, false);
  assert.ok(titleHit.items.length >= 1);
  const tPlain = titleHit.items[0].snippet.replace(/[\u0001\u0002]/g, '');
  const [ts0, te0] = titleHit.items[0].highlight[0];
  assert.equal(tPlain.slice(ts0, te0), 'TitleOnlyToken');

  const cmdHit = searchSessions({ query: 'CmdOnlyToken', onlyCommands: true }, { dataDir: env.dataDir, claudeEnabled: true });
  assert.equal(cmdHit.total, 1);
  const cPlain = cmdHit.items[0].snippet.replace(/[\u0001\u0002]/g, '');
  const [cs0, ce0] = cmdHit.items[0].highlight[0];
  assert.equal(cPlain.slice(cs0, ce0), 'CmdOnlyToken');

  const longHit = searchSessions({ query: longPhrase }, { dataDir: env.dataDir });
  assert.equal(longHit.total, 1);
  const lPlain = longHit.items[0].snippet.replace(/[\u0001\u0002]/g, '');
  const [ls0, le0] = longHit.items[0].highlight[0];
  assert.equal(lPlain.slice(ls0, le0), longPhrase);

  // 5) 2 个增补平面（UTF-16 代理对，length === 4 但码点数为 2）字符查询应走 LIKE 降级并精确命中
  const suppHit = searchSessions({ query: suppPair }, { dataDir: env.dataDir });
  assert.equal(suppHit.ftsAvailable, true);
  assert.equal(suppHit.degradedLike, true);
  assert.equal(suppHit.total, 1);
  const sPlain = suppHit.items[0].snippet.replace(/[\u0001\u0002]/g, '');
  const [sps0, spe0] = suppHit.items[0].highlight[0];
  assert.equal(sPlain.slice(sps0, spe0), suppPair);
});

test('7. 反向用例⑥：空串、空白与超 200 字查询报错拒收（INVALID_PARAMS）', () => {
  const env = makeIsolatedEnv();
  for (const bad of ['', '   ', '\t\n', 'a'.repeat(201), null, 123]) {
    assert.throws(
      () => searchSessions({ query: bad }, { dataDir: env.dataDir }),
      (err) => err && err.code === 'INVALID_PARAMS'
    );
  }
  // 合法边界 1 字与 200 字正常放行
  const ok1 = searchSessions({ query: ' a ' }, { dataDir: env.dataDir });
  assert.equal(ok1.total, 0);
  const ok200 = searchSessions({ query: 'x'.repeat(200) }, { dataDir: env.dataDir });
  assert.equal(ok200.total, 0);
});

test('8. 反向用例⑦与⑨：未开 Claude 门控、跳过 subagents/、仅 is_error===true 报错、工作区筛选与 sourcePath', async () => {
  const env = makeIsolatedEnv();
  const wsDir = join(env.root, 'demo-workspace');
  mkdirSync(wsDir, { recursive: true });

  // 含非法 conversationId 目录应被跳过
  writeAgTranscript(env.appDataDir, '..bad-conv', [
    { type: 'USER_INPUT', content: 'TRAVERSAL_SHOULD_NOT_INDEX', ts: 1000 }
  ]);
  writeAgTranscript(env.appDataDir, 'ag-conv-1', [
    { type: 'USER_INPUT', content: 'ag_workspace_query_hit', ts: 1000 },
    {
      type: 'PLANNER_RESPONSE',
      content: 'running command in ws',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run build', cwd: wsDir } }],
      ts: 2000
    },
    { type: 'GENERIC', content: 'Showing lines 1-20 of 50\nconst error = "skip read dump";', ts: 2100 },
    { type: 'GENERIC', content: 'Command exited with code 0\nconst failed = false; skip_exit_zero', ts: 2200 },
    { type: 'GENERIC', error: 'build failed', content: 'ag_explicit_error_tail', ts: 2300 }
  ]);

  const claudeMainPath = writeClaudeJsonl(env.claudeProjectsDir, 'proj-demo', 'sess-main.jsonl', [
    { type: 'custom-title', customTitle: 'Claude 主会话标题', cwd: wsDir, timestamp: '2026-06-02T10:00:00Z' },
    { type: 'user', isMeta: true, message: { content: 'CLAUDE_META_SKIP' }, timestamp: '2026-06-02T10:00:01Z' },
    {
      type: 'user',
      cwd: wsDir,
      timestamp: '2026-06-02T10:00:02Z',
      message: {
        content: [
          { type: 'text', text: 'claude_main_user_question' },
          { type: 'tool_result', is_error: false, content: 'Error: claude_non_error_skip' },
          { type: 'tool_result', is_error: true, content: 'Error: claude_explicit_is_error_hit' }
        ]
      }
    },
    {
      type: 'assistant',
      timestamp: '2026-06-02T10:00:03Z',
      message: {
        content: [
          { type: 'thinking', thinking: 'CLAUDE_THINKING_SKIP' },
          { type: 'image', source: { data: 'ignored' } },
          { type: 'text', text: 'claude_assistant_reply' },
          { type: 'tool_use', name: 'Bash', input: { command: 'node test.mjs', file_path: join(wsDir, 'a.mjs') } }
        ]
      }
    }
  ]);

  // 子代理目录应始终被跳过
  writeClaudeJsonl(env.claudeProjectsDir, 'proj-demo', join('sess-main', 'subagents', 'agent-sub.jsonl'), [
    { type: 'user', cwd: wsDir, message: { content: 'SUBAGENT_SECRET_SKIP_MARKER' } }
  ]);

  // 未开启 indexClaudeHistory 时不扫描 Claude
  const agOnly = await indexSessionsBatch({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    claudeProjectsDir: env.claudeProjectsDir,
    indexClaudeHistory: false
  });
  assert.equal(agOnly.ok, true);
  assert.equal(getSearchIndexStatus({ dataDir: env.dataDir }).claudeFiles, 0);
  assert.equal(
    searchSessions({ query: 'claude_main_user_question', sources: ['claude'] }, { dataDir: env.dataDir, claudeEnabled: false }).total,
    0
  );

  // 开启 indexClaudeHistory 后扫描 Claude 主会话并跳过 subagents/
  const withClaude = await indexSessionsBatch({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    claudeProjectsDir: env.claudeProjectsDir,
    indexClaudeHistory: true
  });
  assert.equal(withClaude.ok, true);
  assert.equal(getSearchIndexStatus({ dataDir: env.dataDir, claudeEnabled: true }).claudeFiles, 1);

  assert.equal(searchSessions({ query: 'TRAVERSAL_SHOULD_NOT_INDEX' }, { dataDir: env.dataDir, claudeEnabled: true }).total, 0);
  assert.equal(searchSessions({ query: 'SUBAGENT_SECRET_SKIP_MARKER' }, { dataDir: env.dataDir, claudeEnabled: true }).total, 0);
  assert.equal(searchSessions({ query: 'claude_non_error_skip' }, { dataDir: env.dataDir, claudeEnabled: true }).total, 0);
  assert.equal(searchSessions({ query: 'CLAUDE_META_SKIP' }, { dataDir: env.dataDir, claudeEnabled: true }).total, 0);
  assert.equal(searchSessions({ query: 'CLAUDE_THINKING_SKIP' }, { dataDir: env.dataDir, claudeEnabled: true }).total, 0);
  assert.equal(searchSessions({ query: 'skip read dump' }, { dataDir: env.dataDir, claudeEnabled: true }).total, 0);
  assert.equal(searchSessions({ query: 'skip_exit_zero' }, { dataDir: env.dataDir, claudeEnabled: true }).total, 0);

  // 即使已索引 Claude，查询未传 claudeEnabled=true 时仍恒为空
  assert.equal(
    searchSessions({ query: 'claude_main_user_question' }, { dataDir: env.dataDir, claudeEnabled: false }).total,
    0
  );

  // 开启 claudeEnabled=true 命中且返回 sourcePath / workspaceRoot / onlyErrors / onlyCommands / 时间筛选
  const clHit = searchSessions(
    { query: 'claude_main_user_question', workspaceRoot: wsDir },
    { dataDir: env.dataDir, claudeEnabled: true }
  );
  assert.equal(clHit.total, 1);
  assert.equal(clHit.items[0].source, 'claude');
  assert.equal(clHit.items[0].sourcePath, claudeMainPath);

  const clErrHit = searchSessions(
    { query: 'claude_explicit_is_error_hit', onlyErrors: true },
    { dataDir: env.dataDir, claudeEnabled: true }
  );
  assert.equal(clErrHit.total, 1);
  assert.equal(clErrHit.items[0].role, 'error');

  const agErrHit = searchSessions(
    { query: 'ag_explicit_error_tail', onlyErrors: true },
    { dataDir: env.dataDir, claudeEnabled: true }
  );
  assert.equal(agErrHit.total, 1);

  const cmdOnly = searchSessions(
    { query: 'build', onlyCommands: true, workspaceRoot: wsDir },
    { dataDir: env.dataDir, claudeEnabled: true }
  );
  assert.equal(cmdOnly.total, 1);
  assert.equal(cmdOnly.items[0].role, 'command');

  // 时间范围筛选
  const agTsHit = searchSessions(
    { query: 'ag_workspace_query_hit', fromMs: 500, toMs: 1500 },
    { dataDir: env.dataDir }
  );
  assert.equal(agTsHit.total, 1);
  assert.equal(
    searchSessions({ query: 'ag_workspace_query_hit', fromMs: 1500 }, { dataDir: env.dataDir }).total,
    0
  );

  // 分页参数（limit/offset/hasMore）与 Claude 无 cwd 编码目录名反推工作区
  const wsNoCwd = join(env.root, 'encoded-ws');
  mkdirSync(wsNoCwd, { recursive: true });
  const encodedWsName = /^[A-Za-z]:[\\/]/.test(wsNoCwd)
    ? `${wsNoCwd[0]}--${wsNoCwd.slice(3).replace(/[^A-Za-z0-9]/g, '-')}`
    : wsNoCwd.replace(/[^A-Za-z0-9]/g, '-');
  writeClaudeJsonl(env.claudeProjectsDir, encodedWsName, 'sess-encoded-nocwd.jsonl', [
    { type: 'user', message: { content: 'encoded_dir_workspace_match' }, timestamp: '2026-06-03T10:00:00Z' }
  ]);
  await indexSessionsBatch({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    claudeProjectsDir: env.claudeProjectsDir,
    indexClaudeHistory: true
  });
  const encodedHit = searchSessions(
    { query: 'encoded_dir_workspace_match', workspaceRoot: wsNoCwd },
    { dataDir: env.dataDir, claudeEnabled: true }
  );
  assert.equal(encodedHit.total, 1);

  const page1 = searchSessions(
    { query: 'claude', sources: ['claude'], limit: 1, offset: 0 },
    { dataDir: env.dataDir, claudeEnabled: true }
  );
  assert.equal(page1.items.length, 1);
  assert.equal(page1.hasMore, page1.total > 1);
  if (page1.total > 1) {
    const page2 = searchSessions(
      { query: 'claude', sources: ['claude'], limit: 1, offset: 1 },
      { dataDir: env.dataDir, claudeEnabled: true }
    );
    assert.equal(page2.items.length, 1);
    assert.notEqual(page2.items[0].id, page1.items[0].id);
  }
});

test('9. 反向用例⑧：180 天与超体量裁剪、incremental_vacuum、FTS optimize 及每日限流', async () => {
  const env = makeIsolatedEnv();
  const baseNow = Date.UTC(2026, 6, 1, 12, 0, 0);
  const oldTs = baseNow - 200 * 86400000;
  const midTsBase = baseNow - 30 * 86400000;

  // 写入 1 份超期旧会话 + 120 条约 3KB 的近期文档，使体积显著超过 240KB
  writeAgTranscript(env.appDataDir, 'conv-expired', [
    { type: 'USER_INPUT', content: 'expired_ancient_payload_marker', ts: oldTs }
  ]);

  const recentLines = [];
  for (let i = 0; i < 120; i += 1) {
    recentLines.push({
      type: 'USER_INPUT',
      content: `prune_recent_doc_${String(i).padStart(3, '0')}_` + 'word_seg '.repeat(320),
      ts: midTsBase + i * 1000
    });
  }
  writeAgTranscript(env.appDataDir, 'conv-overflow', recentLines);

  await indexSessionsBatch({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: baseNow });
  const beforeBytes = getSearchIndexStatus({ dataDir: env.dataDir }).dbBytes;
  assert.ok(beforeBytes > 240 * 1024, `预期索引大于 240KB，实际 ${beforeBytes}`);

  const pruneRes = pruneSearchFtsDb({
    dataDir: env.dataDir,
    retentionDays: 180,
    maxBytes: 240 * 1024,
    targetBytes: 160 * 1024,
    now: baseNow
  });
  assert.equal(pruneRes.ok, true);
  assert.equal(pruneRes.skipped, false);
  assert.equal(pruneRes.deletedExpired, 1);
  assert.ok(pruneRes.deletedOverflow > 0);
  assert.equal(pruneRes.reclaimedPages, true);
  assert.equal(pruneRes.optimized, true);
  assert.ok(pruneRes.dbBytes <= 160 * 1024, `裁剪后应 <= 160KB，实际 ${pruneRes.dbBytes}`);
  assert.equal(searchSessions({ query: 'expired_ancient_payload_marker' }, { dataDir: env.dataDir }).total, 0);

  // 最旧的近期文档应被裁剪，最新的近期文档应保留且可被 FTS5 optimize 后搜出
  assert.equal(searchSessions({ query: 'prune_recent_doc_000' }, { dataDir: env.dataDir }).total, 0);
  assert.equal(searchSessions({ query: 'prune_recent_doc_119' }, { dataDir: env.dataDir }).total, 1);

  // 当日再次调用自动节流跳过
  const throttled = pruneSearchFtsDb({
    dataDir: env.dataDir,
    maxBytes: 1024,
    targetBytes: 1024,
    now: baseNow + 3600_000
  });
  assert.equal(throttled.skipped, true);
  assert.equal(throttled.reason, 'daily_throttled');

  // force=true 可绕过节流立即执行
  const forced = pruneSearchFtsDb({
    dataDir: env.dataDir,
    force: true,
    now: baseNow + 3600_000
  });
  assert.equal(forced.skipped, false);
});

test('10. 反向用例⑩：开关关闭零写入、失败隔离（每日每文件最多 1 条 search_index_error）与冷启动追赶调度', async () => {
  const env = makeIsolatedEnv();
  const dbPath = getSearchFtsDbPath({ dataDir: env.dataDir });

  writeAgTranscript(env.appDataDir, 'conv-toggle-1', [
    { type: 'USER_INPUT', content: 'toggle_should_not_write_when_disabled', ts: 1000 }
  ]);

  // 1) insights.search.enabled = false 时零写入且不建库
  let searchEnabled = false;
  const disabledIndexer = startSessionSearchIndexer({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    getSettings: () => ({ modules: { insights: { enabled: true, search: { enabled: searchEnabled } } } }),
    initialDelayMs: 60000
  });
  try {
    const skipRes = await disabledIndexer.triggerNow();
    assert.equal(skipRes.skipped, true);
    assert.equal(existsSync(dbPath), false);
  } finally {
    await disabledIndexer.stop();
  }

  // 2) 失败隔离：损坏 JSONL 文件报错跳过但不影响同批合法文件，且每文件每自然日最多 1 条审计事件
  const badPath = writeAgTranscript(env.appDataDir, 'conv-bad-json', [
    'not valid json at all',
    'still broken'
  ]);
  writeAgTranscript(env.appDataDir, 'conv-good-after-bad', [
    { type: 'USER_INPUT', content: 'healthy_file_after_error_ok', ts: 2000 }
  ]);

  const seenCallbacks = [];
  const day1 = Date.UTC(2026, 7, 10, 9, 0, 0);
  const errBatch1 = await indexSessionsBatch({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    now: day1,
    onError: (info) => seenCallbacks.push(info)
  });
  assert.equal(errBatch1.ok, true);
  assert.equal(errBatch1.errors.length, 1);
  assert.equal(seenCallbacks.length, 1);
  assert.equal(searchSessions({ query: 'healthy_file_after_error_ok' }, { dataDir: env.dataDir }).total, 1);

  // 同日再跑：不重复新增 search_index_error
  await indexSessionsBatch({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: day1 + 60_000 });
  const day1Audits = readEvents({ dataDir: env.dataDir, rule: 'search_index_error' }).filter((e) => e.target === badPath);
  assert.equal(day1Audits.length, 1);

  // 次日再跑：允许记录第 2 条
  await indexSessionsBatch({ dataDir: env.dataDir, appDataDir: env.appDataDir, now: day1 + 86400000 });
  const day2Audits = readEvents({ dataDir: env.dataDir, rule: 'search_index_error' }).filter((e) => e.target === badPath);
  assert.equal(day2Audits.length, 2);

  // 3) 冷启动追赶：maxFiles=1 + catchupDelayMs=15 自动连续追平多个文件
  const catchupEnv = makeIsolatedEnv();
  const recentBaseTs = Date.now();
  for (let i = 0; i < 3; i += 1) {
    writeAgTranscript(catchupEnv.appDataDir, `conv-catchup-${i}`, [
      { type: 'USER_INPUT', content: `catchup_batch_item_${i}`, ts: recentBaseTs + i }
    ]);
  }
  const updates = [];
  const catchupIndexer = startSessionSearchIndexer({
    dataDir: catchupEnv.dataDir,
    appDataDir: catchupEnv.appDataDir,
    getSettings: () => ({ modules: { insights: { enabled: true, search: { enabled: true } } } }),
    initialDelayMs: 0,
    catchupDelayMs: 15,
    intervalMs: 60000,
    maxFiles: 1,
    onUpdate: (r) => updates.push(r)
  });

  try {
    const deadline = Date.now() + 5000;
    while (updates.length < 3 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(updates.length >= 3, `期望至少完成 3 轮追赶，实际 ${updates.length}`);
    assert.equal(updates[0].hasMoreWork, true);
    assert.equal(updates[2].hasMoreWork, false);
    assert.equal(getSearchIndexStatus({ dataDir: catchupEnv.dataDir }).totalDocs, 3);
  } finally {
    await catchupIndexer.stop();
  }

  // 停止后再调用 triggerNow 应直接跳过，且关掉开关后不再产生新写入
  const stoppedRes = await catchupIndexer.triggerNow();
  assert.equal(stoppedRes.skipped, true);
  assert.equal(stoppedRes.reason, 'stopped');

  writeAgTranscript(catchupEnv.appDataDir, 'conv-after-disable', [
    { type: 'USER_INPUT', content: 'should_not_appear_when_search_off', ts: 9000 }
  ]);
  const offIndexer = startSessionSearchIndexer({
    dataDir: catchupEnv.dataDir,
    appDataDir: catchupEnv.appDataDir,
    getSettings: () => ({ modules: { insights: { enabled: true, search: { enabled: false } } } }),
    initialDelayMs: 60000
  });
  try {
    await offIndexer.triggerNow();
    assert.equal(
      searchSessions({ query: 'should_not_appear_when_search_off' }, { dataDir: catchupEnv.dataDir }).total,
      0
    );
  } finally {
    await offIndexer.stop();
  }

  // insights.enabled === false 同样零写入
  const insightsOffIndexer = startSessionSearchIndexer({
    dataDir: catchupEnv.dataDir,
    appDataDir: catchupEnv.appDataDir,
    getSettings: () => ({ modules: { insights: { enabled: false, search: { enabled: true } } } }),
    initialDelayMs: 60000
  });
  try {
    const resOff = await insightsOffIndexer.triggerNow();
    assert.equal(resOff.skipped, true);
    assert.equal(
      searchSessions({ query: 'should_not_appear_when_search_off' }, { dataDir: catchupEnv.dataDir }).total,
      0
    );
  } finally {
    await insightsOffIndexer.stop();
  }

  // maxReadBytes 单文件分段预算拆分（首片命中字节预算 -> hasMoreWork=true，次片追平）
  const byteSplitEnv = makeIsolatedEnv();
  const splitLines = [];
  for (let i = 0; i < 6; i += 1) {
    splitLines.push({ type: 'USER_INPUT', content: `split_byte_budget_row_${i}_` + 'z_'.repeat(35), ts: recentBaseTs + i });
  }
  writeAgTranscript(byteSplitEnv.appDataDir, 'conv-byte-split', splitLines);
  const split1 = await indexSessionsBatch({
    dataDir: byteSplitEnv.dataDir,
    appDataDir: byteSplitEnv.appDataDir,
    maxReadBytes: 220
  });
  assert.equal(split1.ok, true);
  assert.equal(split1.hasMoreWork, true);
  assert.ok(split1.indexedDocs >= 1 && split1.indexedDocs < 6);
  const split2 = await indexSessionsBatch({
    dataDir: byteSplitEnv.dataDir,
    appDataDir: byteSplitEnv.appDataDir,
    maxReadBytes: 64 * 1024
  });
  assert.equal(split2.ok, true);
  assert.equal(split2.hasMoreWork, false);
  assert.equal(getSearchIndexStatus({ dataDir: byteSplitEnv.dataDir }).totalDocs, 6);
});

test('11. 反向用例⑪：并发读与分批写入不报 SQLITE_BUSY', async () => {
  const env = makeIsolatedEnv();
  for (let i = 0; i < 15; i += 1) {
    writeAgTranscript(env.appDataDir, `conv-conc-${i}`, [
      { type: 'USER_INPUT', content: `concurrent_keyword_alpha item_${i}`, ts: 10000 + i },
      { type: 'PLANNER_RESPONSE', content: `concurrent_response_beta item_${i}`, ts: 10100 + i }
    ]);
  }

  ensureSearchFtsDb({ dataDir: env.dataDir });

  // 两轮分批写入期间并发高频查询与状态读取
  let keepReading = true;
  let readLoops = 0;
  const readerTask = (async () => {
    while (keepReading) {
      readLoops += 1;
      const res = searchSessions({ query: 'concurrent_keyword_alpha' }, { dataDir: env.dataDir, isIndexing: true });
      assert.equal(typeof res.total, 'number');
      const st = getSearchIndexStatus({ dataDir: env.dataDir, indexing: true });
      assert.equal(typeof st.totalDocs, 'number');
      await new Promise((r) => setImmediate(r));
    }
  })();

  try {
    const b1 = await indexSessionsBatch({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      maxFiles: 8
    });
    assert.equal(b1.ok, true);
    assert.equal(b1.hasMoreWork, true);
    assert.equal(b1.errors.length, 0);

    const b2 = await indexSessionsBatch({
      dataDir: env.dataDir,
      appDataDir: env.appDataDir,
      maxFiles: 10
    });
    assert.equal(b2.ok, true);
    assert.equal(b2.hasMoreWork, false);
    assert.equal(b2.errors.length, 0);
  } finally {
    keepReading = false;
    await readerTask;
  }

  assert.ok(readLoops > 0);
  const finalHit = searchSessions({ query: 'concurrent_keyword_alpha' }, { dataDir: env.dataDir });
  assert.equal(finalHit.total, 15);
  assert.equal(getSearchIndexStatus({ dataDir: env.dataDir }).totalDocs, 30);
});

test('12. 反向用例⑫：stop() 协同中止并等待在途批完成，且停机后不再写库', async () => {
  const stopEnv = makeIsolatedEnv();
  for (let i = 0; i < 12; i += 1) {
    writeAgTranscript(stopEnv.appDataDir, `conv-stop-${i}`, [
      { type: 'USER_INPUT', content: `stop_race_item_${i}`, ts: 20000 + i }
    ]);
  }
  const stopIndexer = startSessionSearchIndexer({
    dataDir: stopEnv.dataDir,
    appDataDir: stopEnv.appDataDir,
    getSettings: () => ({ modules: { insights: { enabled: true, search: { enabled: true } } } }),
    initialDelayMs: 0,
    intervalMs: 60_000,
    maxFiles: 40
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(stopIndexer.isIndexing(), true);
  await stopIndexer.stop();
  assert.equal(stopIndexer.isIndexing(), false);
  const docsAtStop = getSearchIndexStatus({ dataDir: stopEnv.dataDir }).totalDocs;
  assert.ok(docsAtStop >= 1 && docsAtStop < 12, `期望停机协同中止在途批，实际入库 ${docsAtStop}`);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(getSearchIndexStatus({ dataDir: stopEnv.dataDir }).totalDocs, docsAtStop);
});

test('13. 反向用例⑬：在途批运行期间将 enabled 翻为 false，提前退出且不执行日裁剪', async () => {
  const disableEnv = makeIsolatedEnv();
  for (let i = 0; i < 10; i += 1) {
    writeAgTranscript(disableEnv.appDataDir, `conv-disable-${i}`, [
      { type: 'USER_INPUT', content: `mid_disable_item_${i}`, ts: 30000 + i }
    ]);
  }
  let midEnabled = true;
  const midDisableIndexer = startSessionSearchIndexer({
    dataDir: disableEnv.dataDir,
    appDataDir: disableEnv.appDataDir,
    getSettings: () => ({ modules: { insights: { enabled: true, search: { enabled: midEnabled } } } }),
    initialDelayMs: 0,
    intervalMs: 60_000,
    maxFiles: 40
  });
  try {
    await new Promise((r) => setImmediate(r));
    assert.equal(midDisableIndexer.isIndexing(), true);
    midEnabled = false;
    const deadline = Date.now() + 2000;
    while (midDisableIndexer.isIndexing() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(midDisableIndexer.isIndexing(), false);
    const st = getSearchIndexStatus({ dataDir: disableEnv.dataDir });
    assert.ok(st.totalDocs >= 1 && st.totalDocs < 10, `期望关闭开关后提前退出，实际入库 ${st.totalDocs}`);
    assert.equal(st.lastPruneMs, 0);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(getSearchIndexStatus({ dataDir: disableEnv.dataDir }).totalDocs, st.totalDocs);
  } finally {
    await midDisableIndexer.stop();
  }
});

test('14. 反向用例⑭：在途批运行期间热开启 indexClaudeHistory 后 triggerNow() 在 500ms 内自动补跑', async () => {
  const hotEnv = makeIsolatedEnv();
  const recentTs = Date.now() - 60_000;
  for (let i = 0; i < 6; i += 1) {
    writeAgTranscript(hotEnv.appDataDir, `conv-hot-${i}`, [
      { type: 'USER_INPUT', content: `hot_toggle_ag_${i}`, ts: recentTs + i }
    ]);
  }
  writeClaudeJsonl(hotEnv.claudeProjectsDir, 'proj-hot', 'sess-hot.jsonl', [
    { type: 'user', message: { content: 'hot_toggle_claude_marker' }, timestamp: new Date(recentTs + 1000).toISOString() }
  ]);
  let claudeOn = false;
  const hotIndexer = startSessionSearchIndexer({
    dataDir: hotEnv.dataDir,
    appDataDir: hotEnv.appDataDir,
    claudeProjectsDir: hotEnv.claudeProjectsDir,
    getSettings: () => ({
      modules: { insights: { enabled: true, search: { enabled: true, indexClaudeHistory: claudeOn } } }
    }),
    initialDelayMs: 0,
    intervalMs: 300_000,
    maxFiles: 40
  });
  try {
    await new Promise((r) => setImmediate(r));
    assert.equal(hotIndexer.isIndexing(), true);
    claudeOn = true;
    const startedAt = Date.now();
    await hotIndexer.triggerNow();
    const deadline = startedAt + 500;
    let st = getSearchIndexStatus({ dataDir: hotEnv.dataDir, claudeEnabled: true });
    while ((st.claudeFiles < 1 || hotIndexer.isIndexing()) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
      st = getSearchIndexStatus({ dataDir: hotEnv.dataDir, claudeEnabled: true });
    }
    assert.equal(st.agFiles, 6);
    assert.equal(st.claudeFiles, 1);
    assert.equal(st.totalDocs, 7);
    assert.equal(
      searchSessions({ query: 'hot_toggle_claude_marker' }, { dataDir: hotEnv.dataDir, claudeEnabled: true }).total,
      1
    );
  } finally {
    await hotIndexer.stop();
  }
});

test('15. 反向用例⑮：剥离索引内字面 \\u0001/\\u0002 控制符，防止 FTS5 跨字段误选与虚假高亮', async () => {
  const env = makeIsolatedEnv();
  const recentTs = Date.now() - 60_000;
  writeClaudeJsonl(env.claudeProjectsDir, 'proj-ctrl', 'sess-ctrl.jsonl', [
    { type: 'custom-title', customTitle: '标题命中TargetTitleToken' },
    {
      type: 'assistant',
      timestamp: new Date(recentTs).toISOString(),
      message: {
        content: [
          { type: 'text', text: 'bash PS1 \u0001[32mgreen\u0002 output without keyword' }
        ]
      }
    }
  ]);
  writeAgTranscript(env.appDataDir, 'conv-ctrl-same-field', [
    {
      type: 'USER_INPUT',
      content: 'prefix \u0001[31mred\u0002 middle SameFieldMarker \u0001tail\u0002',
      ts: recentTs + 1000
    }
  ]);

  const batchRes = await indexSessionsBatch({
    dataDir: env.dataDir,
    appDataDir: env.appDataDir,
    claudeProjectsDir: env.claudeProjectsDir,
    indexClaudeHistory: true
  });
  assert.equal(batchRes.ok, true);

  // 1) 正文含字面 \u0001...\u0002（Bash PS1 控制符）且 title 含关键词：准确命中 title，不被正文误导
  const titleHit = searchSessions({ query: 'TargetTitleToken' }, { dataDir: env.dataDir, claudeEnabled: true });
  assert.equal(titleHit.ftsAvailable, true);
  assert.equal(titleHit.degradedLike, false);
  assert.equal(titleHit.total, 1);
  assert.equal(titleHit.items[0].body.includes('\u0001'), false);
  assert.equal(titleHit.items[0].body.includes('\u0002'), false);
  assert.equal(titleHit.items[0].snippet.includes('[32mgreen'), false);
  assert.equal(titleHit.items[0].highlight.length, 1);
  const titlePlain = titleHit.items[0].snippet.replace(/[\u0001\u0002]/g, '');
  assert.ok(titlePlain.includes('标题命中TargetTitleToken'));
  assert.equal(titlePlain.includes('bash PS1'), false);
  const [ts0, te0] = titleHit.items[0].highlight[0];
  assert.equal(titlePlain.slice(ts0, te0), 'TargetTitleToken');

  // 2) 同字段含字面 \u0001...\u0002 查关键词：不产出额外虚假高亮区间（FTS5 与降级路径均成立）
  for (const simulateNoFts of [false, true]) {
    const sameHit = searchSessions(
      { query: 'SameFieldMarker' },
      { dataDir: env.dataDir, simulateNoFts }
    );
    assert.equal(sameHit.total, 1);
    assert.equal(sameHit.items[0].body.includes('\u0001'), false);
    assert.equal(sameHit.items[0].body.includes('\u0002'), false);
    assert.equal(sameHit.items[0].highlight.length, 1);
    const samePlain = sameHit.items[0].snippet.replace(/[\u0001\u0002]/g, '');
    const [ss0, se0] = sameHit.items[0].highlight[0];
    assert.equal(samePlain.slice(ss0, se0), 'SameFieldMarker');
  }
});
