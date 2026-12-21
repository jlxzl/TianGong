/**
 * 天工（TianGong）主动演进存储与报错指纹 TDD 契约测试
 * 冻结 src/core/error-fingerprint.mjs 与 src/core/evolution-store.mjs 全部公开导出签名与并发/幂等/锁/裁剪/索引不变量
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  ERROR_SIGNAL_RE,
  MAX_NORMALIZED_ERROR_CHARS,
  computeErrorFingerprint,
  extractErrorFocusText,
  normalizeErrorText
} from '../src/core/error-fingerprint.mjs';
import {
  EVOLUTION_DB_SCHEMA_VERSION,
  EVOLUTION_SCHEMA_VERSION,
  MAX_INDEX_GUIDANCE_CHARS,
  MAX_MEMORY_INDEX_BYTES,
  MAX_MEMORY_INDEX_ENTRIES
} from '../src/core/evolution-contract.mjs';
import {
  appendPendingSignal,
  computeSignalUid,
  getPendingSignalsPath
} from '../src/core/friction-log.mjs';
import { isPidAlive } from '../src/core/atomic-fs.mjs';
import { readEvents } from '../src/core/events.mjs';
import {
  acquireExclusiveLock,
  consumeMemoryFeedbackSignals,
  createInboxProposal,
  decideInboxProposal,
  getEvolutionDbPath,
  getEvolutionSummary,
  getExclusiveLockPath,
  getMemoryIndexPath,
  getPendingOffsetPath,
  getWorkspaceMetaPath,
  insertFrictionSignals,
  isExclusiveLockActive,
  listInboxProposals,
  listProjectMemories,
  listRecordedWorkspaceMetas,
  mergePendingSignalsFile,
  openEvolutionDb,
  pruneEvolutionStore,
  rankWorkspacesByEvolvePending,
  readMemoryIndex,
  readWorkspaceMeta,
  rebuildMemoryIndex,
  recordMemoryHits,
  recordWorkspaceMeta,
  releaseExclusiveLock,
  updateMemoryStatus,
  upsertProjectMemory,
  withExclusiveLock
} from '../src/core/evolution-store.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EVOLUTION_STORE_URL = pathToFileURL(
  join(REPO_ROOT, 'src', 'core', 'evolution-store.mjs')
).href;
const ATOMIC_FS_URL = pathToFileURL(
  join(REPO_ROOT, 'src', 'core', 'atomic-fs.mjs')
).href;

const tempDirs = [];

function makeTempDataDir(prefix = 'tg-evo-store-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function getDeadPid() {
  const child = spawnSync(process.execPath, ['-e', 'process.exit(0)'], {
    stdio: 'ignore',
    timeout: 5000
  });
  assert.ok(Number.isInteger(child.pid) && child.pid > 0, '应获取到真实子进程 PID');
  assert.equal(isPidAlive(child.pid), false, '已退出子进程 PID 不应仍为存活态');
  return child.pid;
}

function runNodeWorkerScript(script, env = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      resolvePromise({ code, stdout, stderr });
    });
  });
}

test.after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================
// 1. error-fingerprint 归一化与指纹契约
// =============================================================================

test('error-fingerprint: ANSI、控制字符、大小写、Windows/POSIX 路径、hex、UUID、时间与行号归一化', () => {
  // CSI / OSC 转义序列、控制字符、大小写、多空白合并
  const ansiInput =
    '\x1b[31mERROR\x1b[0m:\r\n\t\x1b]8;;https://example.com\x07Link\x1b]8;;\x07\u0007   Failed   Build  ';
  assert.equal(normalizeErrorText(ansiInput), 'error: link failed build');

  // Windows 与 POSIX 绝对路径（含 file:///）替换为 <path>，且不误伤 HTTP URL 与 CMD 开关
  assert.equal(
    normalizeErrorText('ENOENT open C:\\Users\\Alice\\repo\\src\\app.ts failed'),
    'enoent open <path> failed'
  );
  assert.equal(
    normalizeErrorText('at run (D:/work/project/index.mjs:42:13)'),
    'at run (<path>:<n>:<n>)'
  );
  assert.equal(
    normalizeErrorText('Error at /usr/local/lib/node_modules/pkg/index.js:18:4'),
    'error at <path>:<n>:<n>'
  );
  assert.equal(
    normalizeErrorText('Read /home/dev/.config/app.json and /tmp/run-1/out.log'),
    'read <path> and <path>'
  );
  assert.equal(
    normalizeErrorText('Import file:///D:/repo/a.mjs and file:///home/dev/b.mjs failed'),
    'import <path> and <path> failed'
  );
  assert.equal(
    normalizeErrorText('Fetch https://api.example.com/v1/users/profile failed'),
    'fetch https://api.example.com/v1/users/profile failed'
  );
  assert.equal(
    normalizeErrorText('GET http://127.0.0.1:8080/health/live error'),
    'get http://127.0.0.1:8080/health/live error'
  );
  assert.equal(
    normalizeErrorText('cmd rd /s /q D:\\temp\\dir failed'),
    'cmd rd /s /q <path> failed'
  );

  // 0x 十六进制、UUID 与 >=8 位十六进制串；不误伤普通英文单词
  assert.equal(
    normalizeErrorText('Segfault at 0x00007FFF5FBFF8C0'),
    'segfault at <hex>'
  );
  assert.equal(
    normalizeErrorText('Request 550E8400-E29B-41D4-A716-446655440000 failed'),
    'request <id> failed'
  );
  assert.equal(
    normalizeErrorText('Commit a1b2c3d4e5f6 hash=deadbeef sha:9f86d081 req_abcdef12'),
    'commit <id> hash=<id> sha:<id> req_<id>'
  );
  assert.equal(
    normalizeErrorText('Exception affected deferred exceeded feedback database callback'),
    'exception affected deferred exceeded feedback database callback'
  );

  // ISO-8601 时间戳、10/13 位 epoch 与 line 行号（epoch 不应被 >=8 位 hex 误抢为 <id>）
  assert.equal(
    normalizeErrorText('[2026-12-10T14:00:00.123Z] ts=1733819200 ms=1733819200123 at line 42'),
    '[<time>] ts=<time> ms=<time> at line <n>'
  );
  assert.equal(
    normalizeErrorText('2026-12-10 14:00:00+08:00 inline 42 line 99'),
    '<time> inline 42 line <n>'
  );
});

test('error-fingerprint: 400 字截断幂等、同类报错指纹一致、空输入 Fail-Open 与 ERROR_SIGNAL_RE', () => {
  const errA =
    '\x1b[31mError\x1b[0m [2026-12-10T10:00:00.001Z] req 550e8400-e29b-41d4-a716-446655440000 at C:\\Users\\Alice\\a.mjs:10:2 line 10 addr 0x1a2b';
  const errB =
    'error [2026-12-11T22:30:45.999Z] req 11111111-2222-3333-4444-555555555555 at /home/bob/b.mjs:99:8 line 99 addr 0x9f00';
  assert.equal(normalizeErrorText(errA), normalizeErrorText(errB));

  const fpA = computeErrorFingerprint(errA);
  const fpB = computeErrorFingerprint(errB);
  assert.equal(fpA, fpB);
  assert.match(fpA, /^[0-9a-f]{16}$/);

  // 400 字截断且再次归一化保持幂等
  const longText = `Error: ${'module-build-failure '.repeat(40)} at C:\\proj\\src\\main.ts:12:3`;
  const normOnce = normalizeErrorText(longText);
  assert.ok(normOnce.length > 0 && normOnce.length <= MAX_NORMALIZED_ERROR_CHARS);
  assert.equal(normalizeErrorText(normOnce), normOnce);
  assert.equal(computeErrorFingerprint(normOnce), computeErrorFingerprint(longText));

  // 空文本与异常对象 Fail-Open
  assert.equal(normalizeErrorText(''), '');
  assert.equal(normalizeErrorText('   \r\n\t  '), '');
  assert.equal(normalizeErrorText(null), '');
  assert.equal(normalizeErrorText(undefined), '');
  assert.equal(
    normalizeErrorText({
      toString() {
        throw new Error('boom');
      }
    }),
    ''
  );
  assert.equal(computeErrorFingerprint(''), '');
  assert.equal(computeErrorFingerprint('   \n\t '), '');

  // ERROR_SIGNAL_RE 覆盖正反例
  for (const hit of [
    'TypeError: cannot read property',
    'NullReferenceException',
    '编译失败',
    'Build FAILED',
    'errno 2',
    'Exit code 1',
    'Exit code 127',
    'non-zero status'
  ]) {
    assert.equal(ERROR_SIGNAL_RE.test(hit), true, `应命中错误信号：${hit}`);
  }
  for (const miss of ['Exit code 0', 'All 42 tests passed', '编译成功']) {
    assert.equal(ERROR_SIGNAL_RE.test(miss), false, `不应误报错误信号：${miss}`);
  }
});

test('error-fingerprint: 多行测试/构建日志剥离噪声并聚焦真实报错，归一化随机毫秒耗时且防碰撞', () => {
  // 1) node --test 两次运行前序通过用例与随机毫秒不同，但真正失败用例相同 -> 指纹必须一致
  const testRunA = [
    'Command exited with code 1. Command output:',
    '\u2714 settings-panel: 校验 A (88.6902ms)',
    '\u2714 settings-panel: 校验 B (14.2211ms)',
    '\u2716 settings-panel: 演进收件箱筛选 (41.05ms)',
    '\u2139 tests 3',
    '\u2139 pass 2',
    '\u2139 fail 1',
    '\u2139 duration_ms 144.23',
    '\u2139 failing tests:',
    'test at test/settings-panel.test.mjs:102:1',
    '\u2716 settings-panel: 演进收件箱筛选 (41.05ms)',
    '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
    '  1 !== 2'
  ].join('\n');

  const testRunB = [
    'Command exited with code 1. Command output:',
    '\u2714 settings-panel: 校验 A (12.11ms)',
    '\u2714 settings-panel: 其他用例 (999.9ms)',
    '\u2714 settings-panel: 校验 B (3.44ms)',
    '\u2716 settings-panel: 演进收件箱筛选 (95.8821ms)',
    '\u2139 tests 4',
    '\u2139 pass 3',
    '\u2139 fail 1',
    '\u2139 duration_ms 1120.5',
    '\u2139 failing tests:',
    'test at test/settings-panel.test.mjs:158:5',
    '\u2716 settings-panel: 演进收件箱筛选 (95.8821ms)',
    '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
    '  1 !== 2'
  ].join('\n');

  const focusA = extractErrorFocusText(testRunA);
  assert.ok(!focusA.includes('\u2714'), '聚焦文本不应包含前序通过用例');
  assert.ok(focusA.includes('AssertionError'), '聚焦文本必须包含真实失败断言');
  const normA = normalizeErrorText(testRunA);
  const normB = normalizeErrorText(testRunB);
  assert.equal(normA, normB, '仅前序通过用例/行号/耗时变化时归一化文本应一致');
  assert.equal(normalizeErrorText(normA), normA, '多行聚焦归一化结果必须幂等');
  assert.equal(computeErrorFingerprint(testRunA), computeErrorFingerprint(testRunB));

  // 2) npm run build && node --test 开头同为 npm notice，不同真实报错绝不得碰撞同一指纹
  const buildFailA = [
    'Command exited with code 1. Command output:',
    'npm notice run tiangong@0.22.0 build',
    'npm notice run node scripts/build.mjs',
    '> tiangong@0.22.0 build',
    '> node scripts/build.mjs',
    'TypeError: Cannot read properties of undefined (reading "summary")',
    '    at runQuickTask (D:/repo/src/ui/evolution-view.ts:1690:12)'
  ].join('\n');

  const buildFailB = [
    'Command exited with code 1. Command output:',
    'npm notice run tiangong@0.22.0 build',
    'npm notice run node scripts/build.mjs',
    '> tiangong@0.22.0 build',
    '> node scripts/build.mjs',
    'SyntaxError: The requested module does not provide an export named "foo"',
    '    at D:/repo/src/core/evolution-store.mjs:42:1'
  ].join('\n');

  assert.notEqual(
    computeErrorFingerprint(buildFailA),
    computeErrorFingerprint(buildFailB),
    '共同 npm notice 前缀下不同根因报错不得碰撞同一指纹'
  );
  assert.ok(!normalizeErrorText(buildFailA).startsWith('npm notice'), '应剥离前导 npm notice');
});

// =============================================================================
// 2. 路径契约、DDL / WAL / PRAGMA、双连接并发 BEGIN IMMEDIATE 与 uid 幂等
// =============================================================================

test('evolution-store: 路径辅助函数、DDL 核心表与索引、PRAGMA 顺序与只读模式', () => {
  const dataDir = makeTempDataDir('tg-evo-ddl-');
  // 测试隔离下每个显式插件数据目录带一个嵌套天工目录；evolution.db 位于天工目录 db/ 下
  const tgHome = join(dataDir, '.tiangong-home');

  assert.equal(getEvolutionDbPath(dataDir), join(tgHome, 'db', 'evolution.db'));
  assert.equal(getExclusiveLockPath(dataDir), join(tgHome, 'db', 'evolution.db.exclusive'));
  assert.equal(getPendingOffsetPath(dataDir), join(dataDir, 'pending-signals.offset.json'));
  assert.equal(
    getMemoryIndexPath('ws-abc123', dataDir),
    join(dataDir, 'projects', 'ws-abc123', 'memory-index.json')
  );

  // 未建库时只读打开返回 null
  assert.equal(openEvolutionDb({ dataDir, readOnly: true }), null);

  // 校验生产默认路径（无测试免刷盘覆写时 synchronous 必须为 NORMAL）与双保险门控
  const prevSync = process.env.TIANGONG_TEST_SQLITE_SYNC;
  const prevPerDir = process.env.TIANGONG_HOME_PER_DATA_DIR;
  delete process.env.TIANGONG_TEST_SQLITE_SYNC;
  let db;
  try {
    db = openEvolutionDb({ dataDir });
  } finally {
    if (prevSync === undefined) delete process.env.TIANGONG_TEST_SQLITE_SYNC;
    else process.env.TIANGONG_TEST_SQLITE_SYNC = prevSync;
  }
  try {
    assert.ok(db, '可写模式应成功打开并初始化 evolution.db');

    const journalMode = String(db.prepare('PRAGMA journal_mode').get()?.journal_mode || '').toLowerCase();
    const busyTimeout = Number(db.prepare('PRAGMA busy_timeout').get()?.timeout ?? db.prepare('PRAGMA busy_timeout').get()?.busy_timeout);
    const autoVacuum = Number(db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum);
    const synchronous = Number(db.prepare('PRAGMA synchronous').get()?.synchronous);
    const tempStore = Number(db.prepare('PRAGMA temp_store').get()?.temp_store);
    const cacheSize = Number(db.prepare('PRAGMA cache_size').get()?.cache_size);

    assert.equal(journalMode, 'wal', 'journal_mode 必须为 WAL');
    assert.equal(busyTimeout, 3000, 'busy_timeout 必须为 3000');
    assert.equal(autoVacuum, 2, '新建库 auto_vacuum 必须为 INCREMENTAL (2)');
    assert.equal(synchronous, 1, '生产默认 synchronous 必须为 NORMAL (1)');
    assert.equal(tempStore, 2, 'temp_store 必须为 MEMORY (2)');
    assert.equal(cacheSize, -4000, 'cache_size 必须为 -4000');

    // 双保险校验：仅设 TIANGONG_TEST_SQLITE_SYNC=OFF 但无隔离标志时必须回落 NORMAL；双标志齐备才启用 OFF
    let probeDb = null;
    try {
      process.env.TIANGONG_TEST_SQLITE_SYNC = 'OFF';
      delete process.env.TIANGONG_HOME_PER_DATA_DIR;
      probeDb = openEvolutionDb({ dataDir });
      assert.equal(Number(probeDb.prepare('PRAGMA synchronous').get()?.synchronous), 1, '缺隔离标志时不得降级 synchronous');
      probeDb.close();
      probeDb = null;
      process.env.TIANGONG_HOME_PER_DATA_DIR = '1';
      process.env.TIANGONG_TEST_SQLITE_SYNC = 'off';
      probeDb = openEvolutionDb({ dataDir });
      assert.equal(Number(probeDb.prepare('PRAGMA synchronous').get()?.synchronous), 1, '小写或非法 sync 值必须回落 NORMAL');
      probeDb.close();
      probeDb = null;
      process.env.TIANGONG_TEST_SQLITE_SYNC = 'OFF';
      probeDb = openEvolutionDb({ dataDir });
      assert.equal(Number(probeDb.prepare('PRAGMA synchronous').get()?.synchronous), 0, '测试隔离双标志齐备时应启用 OFF');
    } finally {
      try { probeDb?.close(); } catch { /* noop */ }
      if (prevSync === undefined) delete process.env.TIANGONG_TEST_SQLITE_SYNC;
      else process.env.TIANGONG_TEST_SQLITE_SYNC = prevSync;
      if (prevPerDir === undefined) delete process.env.TIANGONG_HOME_PER_DATA_DIR;
      else process.env.TIANGONG_HOME_PER_DATA_DIR = prevPerDir;
    }

    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => String(r.name))
    );
    for (const expectedTable of [
      'schema_meta',
      'friction_signals',
      'project_memories',
      'evolution_inbox',
      'memory_triggers',
      'memory_events',
      'memory_revisions',
      'evolve_runs',
      'evolve_decisions'
    ]) {
      assert.ok(tables.has(expectedTable), `缺少核心表：${expectedTable}`);
    }

    const indexes = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all()
        .map((r) => String(r.name))
    );
    for (const expectedIndex of [
      'idx_fs_ws_ts',
      'idx_fs_fp',
      'idx_fs_conv',
      'uq_mem',
      'idx_mem_ws',
      'idx_mem_stack',
      'uq_inbox_pending',
      'idx_inbox_ws',
      'uq_trigger',
      'idx_trigger_kind',
      'idx_mev_mem',
      'idx_mrev_mem'
    ]) {
      assert.ok(indexes.has(expectedIndex), `缺少核心索引：${expectedIndex}`);
    }

    const versionRow = db
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get();
    assert.equal(String(versionRow?.value), String(EVOLUTION_DB_SCHEMA_VERSION));
  } finally {
    db.close();
  }

  // 已建库后只读模式可读但禁止写入
  const roDb = openEvolutionDb({ dataDir, readOnly: true });
  try {
    assert.ok(roDb, '已建库目录应允许只读打开');
    const row = roDb
      .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
      .get();
    assert.equal(String(row?.value), String(EVOLUTION_DB_SCHEMA_VERSION));
    assert.throws(() => {
      roDb.exec("INSERT INTO schema_meta (key, value) VALUES ('ro_test', '1')");
    }, '只读连接应禁止写入');
  } finally {
    roDb.close();
  }
});

test('evolution-store: 双连接跨进程并发 BEGIN IMMEDIATE 不死锁且重复 uid 幂等 INSERT OR IGNORE', async () => {
  const dataDir = makeTempDataDir('tg-evo-conc-');
  const baseTs = Date.parse('2026-12-10T08:00:00Z');

  // 单进程重复 uid 幂等验证
  const dupUid = computeSignalUid({
    ts: baseTs,
    conversationId: 'conv-dup',
    signalType: 'cmd_fail',
    target: 'npm test',
    fingerprint: 'aaaaaaaaaaaaaaaa'
  });
  const firstBatch = insertFrictionSignals(
    [
      {
        uid: dupUid,
        ts: baseTs,
        workspaceHash: 'ws-conc',
        conversationId: 'conv-dup',
        signalType: 'cmd_fail',
        target: 'npm test',
        fingerprint: 'aaaaaaaaaaaaaaaa',
        payload: { attempt: 1 }
      },
      {
        uid: dupUid,
        ts: baseTs,
        workspaceHash: 'ws-conc',
        conversationId: 'conv-dup',
        signalType: 'cmd_fail',
        target: 'npm test',
        fingerprint: 'aaaaaaaaaaaaaaaa',
        payload: { attempt: 2 }
      }
    ],
    { dataDir }
  );
  assert.equal(firstBatch.skipped, false);
  assert.equal(firstBatch.inserted, 1, '同批次重复 uid 应按 INSERT OR IGNORE 去重');

  const secondBatch = insertFrictionSignals(
    [
      {
        uid: dupUid,
        ts: baseTs,
        workspaceHash: 'ws-conc',
        conversationId: 'conv-dup',
        signalType: 'cmd_fail',
        target: 'npm test',
        fingerprint: 'aaaaaaaaaaaaaaaa',
        payload: { attempt: 3 }
      }
    ],
    { dataDir }
  );
  assert.equal(secondBatch.skipped, false);
  assert.equal(secondBatch.inserted, 0, '跨批次重复 uid 应幂等跳过');

  // 双连接跨进程真并发 BEGIN IMMEDIATE 写压测：每进程 25 轮，每轮含 1 条独立 uid + 1 条双进程共享 uid
  const rounds = 25;
  const buildWorkerCode = (workerId) => `
    import { insertFrictionSignals, openEvolutionDb } from ${JSON.stringify(EVOLUTION_STORE_URL)};
    const dataDir = process.env.TG_TEST_DATA_DIR;
    const baseTs = ${baseTs};
    const rounds = ${rounds};
    const workerId = ${JSON.stringify(workerId)};
    const readerDb = openEvolutionDb({ dataDir, readOnly: true });
    try {
      for (let i = 0; i < rounds; i++) {
        const res = insertFrictionSignals([
          {
            uid: \`worker-\${workerId}-row-\${i}\`,
            ts: baseTs + i * 1000,
            workspaceHash: 'ws-conc',
            conversationId: \`conv-\${workerId}\`,
            signalType: 'cmd_fail',
            target: 'dotnet build',
            fingerprint: \`fp-\${workerId}-\${i}\`,
            payload: { workerId, i }
          },
          {
            uid: \`shared-row-\${i}\`,
            ts: baseTs + i * 1000,
            workspaceHash: 'ws-conc',
            conversationId: 'conv-shared',
            signalType: 'cmd_fail',
            target: 'dotnet build',
            fingerprint: \`fp-shared-\${i}\`,
            payload: { workerId, i }
          }
        ], { dataDir });
        if (res.skipped) {
          throw new Error('意外跳过并发写入');
        }
        // 在 WAL 并发写入间隙同时执行只读查询，验证读写互不阻塞
        readerDb.prepare('SELECT COUNT(*) AS c FROM friction_signals').get();
      }
    } finally {
      readerDb?.close();
    }
  `;

  const [resA, resB] = await Promise.all([
    runNodeWorkerScript(buildWorkerCode('A'), { TG_TEST_DATA_DIR: dataDir }),
    runNodeWorkerScript(buildWorkerCode('B'), { TG_TEST_DATA_DIR: dataDir })
  ]);

  assert.equal(resA.code, 0, `并发写入子进程 A 不应失败或死锁：${resA.stderr}`);
  assert.equal(resB.code, 0, `并发写入子进程 B 不应失败或死锁：${resB.stderr}`);

  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const countRow = db.prepare('SELECT COUNT(*) AS c FROM friction_signals').get();
    // 1 条前置去重行 + 25 条 A 独立行 + 25 条 B 独立行 + 25 条 AB 共享去重行 = 76
    assert.equal(Number(countRow.c), 1 + rounds * 3, '并发去重落库总行数应精确匹配');
  } finally {
    db.close();
  }
});

// =============================================================================
// 3. pending-signals.jsonl 增量 offset、半行保护、轮转归零与超阈值截断
// =============================================================================

test('mergePendingSignalsFile: 增量 offset 消费、半行不提前消费、轮转归零、分块与超阈值截断为 0', () => {
  const dataDir = makeTempDataDir('tg-evo-merge-');
  const jsonlPath = getPendingSignalsPath(dataDir);
  const offsetPath = getPendingOffsetPath(dataDir);
  const baseTs = Date.parse('2026-12-10T09:00:00Z');

  // 初始文件不存在时安全返回空操作
  const emptyRes = mergePendingSignalsFile({ dataDir });
  assert.equal(emptyRes.skipped, false);
  assert.equal(emptyRes.inserted, 0);

  // 阶段 A：追加 2 条完整信号并增量归并
  appendPendingSignal(
    {
      uid: 'sig-a1',
      ts: baseTs,
      workspaceHash: 'ws-m',
      conversationId: 'c1',
      signalType: 'cmd_fail',
      target: 'npm test',
      fingerprint: '1111111111111111',
      payload: { code: 1 }
    },
    { dataDir }
  );
  appendPendingSignal(
    {
      uid: 'sig-a2',
      ts: baseTs + 1000,
      workspaceHash: 'ws-m',
      conversationId: 'c1',
      signalType: 'inject',
      target: 'ui_craft',
      fingerprint: '',
      payload: { channel: 'ui_craft' }
    },
    { dataDir }
  );

  const sizeAfterA = statSync(jsonlPath).size;
  const mergeA = mergePendingSignalsFile({ dataDir });
  assert.equal(mergeA.skipped, false);
  assert.equal(mergeA.inserted, 2);
  assert.equal(mergeA.truncated, false);
  assert.equal(mergeA.offset, sizeAfterA);
  assert.equal(JSON.parse(readFileSync(offsetPath, 'utf8')).offset, sizeAfterA);

  // 幂等重跑无新增
  const mergeA2 = mergePendingSignalsFile({ dataDir });
  assert.equal(mergeA2.inserted, 0);
  assert.equal(mergeA2.offset, sizeAfterA);

  // 阶段 B：追加 1 条坏 JSON 行 + 1 条完整行 + 1 段未换行半行残片
  const badLine = '{broken-json-line\n';
  const goodLine =
    JSON.stringify({
      uid: 'sig-b1',
      ts: baseTs + 2000,
      workspaceHash: 'ws-m',
      conversationId: 'c1',
      signalType: 'user_correction',
      target: '#memory-stale',
      fingerprint: '',
      payload: {}
    }) + '\n';
  const partialHead = '{"uid":"sig-partial","ts":' + String(baseTs + 3000) + ',"workspaceHash":"ws-m","signalType":"cmd_fail"';
  const partialTail = ',"conversationId":"c1","target":"vite build","fingerprint":"2222222222222222","payload":{}}\n';

  const currentBuf = readFileSync(jsonlPath);
  const expectedOffsetBeforePartial =
    currentBuf.length + Buffer.byteLength(badLine + goodLine, 'utf8');
  writeFileSync(jsonlPath, Buffer.concat([currentBuf, Buffer.from(badLine + goodLine + partialHead, 'utf8')]));

  const mergeB1 = mergePendingSignalsFile({ dataDir });
  assert.equal(mergeB1.skipped, false);
  assert.equal(mergeB1.inserted, 1, '坏行应 Fail-Open 跳过，完整行应入库，半行不得提前消费');
  assert.equal(mergeB1.offset, expectedOffsetBeforePartial, 'offset 必须停在最后一个完整换行处');
  assert.equal(JSON.parse(readFileSync(offsetPath, 'utf8')).offset, expectedOffsetBeforePartial);

  // 补齐半行后，下一轮完整消费
  writeFileSync(jsonlPath, Buffer.concat([readFileSync(jsonlPath), Buffer.from(partialTail, 'utf8')]));
  const sizeAfterPartialComplete = statSync(jsonlPath).size;
  const mergeB2 = mergePendingSignalsFile({ dataDir });
  assert.equal(mergeB2.inserted, 1, '补全后的半行应在下一轮被消费入库');
  assert.equal(mergeB2.offset, sizeAfterPartialComplete);

  // 阶段 C：文件轮转缩小（size < offset）时 offset 自动归零并从头消费
  const rotatedLine =
    JSON.stringify({
      uid: 'sig-rotated',
      ts: baseTs + 4000,
      workspaceHash: 'ws-m',
      conversationId: 'c2',
      signalType: 'escape_hatch',
      target: '#allow-danger',
      fingerprint: '',
      payload: {}
    }) + '\n';
  assert.ok(Buffer.byteLength(rotatedLine, 'utf8') < sizeAfterPartialComplete);
  writeFileSync(jsonlPath, rotatedLine, 'utf8');

  const mergeC = mergePendingSignalsFile({ dataDir });
  assert.equal(mergeC.inserted, 1, '文件缩小视为轮转后应归零重读并入库新信号');
  assert.equal(mergeC.offset, Buffer.byteLength(rotatedLine, 'utf8'));

  // 阶段 D：分块 maxBytes 尚未到尾时不截断，消费到尾且超 truncateThresholdBytes 时截断为 0
  writeFileSync(jsonlPath, '', 'utf8');
  const lines = [];
  for (let i = 0; i < 6; i++) {
    lines.push(
      JSON.stringify({
        uid: `sig-trunc-${i}`,
        ts: baseTs + 10000 + i * 1000,
        workspaceHash: 'ws-m',
        conversationId: 'c3',
        signalType: 'cmd_fail',
        target: `command-step-${i}-${'x'.repeat(80)}`,
        fingerprint: `333333333333333${i}`,
        payload: { idx: i }
      }) + '\n'
    );
  }
  const bigContent = lines.join('');
  const bigBytes = Buffer.byteLength(bigContent, 'utf8');
  assert.ok(bigBytes > 600, '测试队列文件应超过阈值');
  writeFileSync(jsonlPath, bigContent, 'utf8');

  // 首次单块读取上限 350 字节：未读到末尾，不得截断
  const chunk1 = mergePendingSignalsFile({
    dataDir,
    maxBytes: 350,
    truncateThresholdBytes: 500
  });
  assert.equal(chunk1.skipped, false);
  assert.ok(chunk1.inserted >= 1 && chunk1.inserted < 6);
  assert.equal(chunk1.truncated, false, '未消费到文件末尾前严禁截断');
  assert.equal(statSync(jsonlPath).size, bigBytes);

  // 持续消费至末尾，触发超阈值截断为 0 且 offset 归零
  let totalChunkInserted = chunk1.inserted;
  let lastRes = chunk1;
  for (let guard = 0; guard < 10 && !lastRes.truncated; guard++) {
    lastRes = mergePendingSignalsFile({
      dataDir,
      maxBytes: 350,
      truncateThresholdBytes: 500
    });
    totalChunkInserted += lastRes.inserted;
  }
  assert.equal(totalChunkInserted, 6, '分块消费应完整入库全部 6 条信号');
  assert.equal(lastRes.truncated, true, '超阈值且消费到末尾应触发截断');
  assert.equal(lastRes.offset, 0, '截断后 offset 应归零');
  assert.equal(statSync(jsonlPath).size, 0, 'pending-signals.jsonl 应已被截断为 0 字节');
  assert.equal(JSON.parse(readFileSync(offsetPath, 'utf8')).offset, 0);

  // 最终库内核验：sig-a1, sig-a2, sig-b1, sig-partial, sig-rotated + 6 条 trunc = 11 条
  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const uids = new Set(
      db
        .prepare('SELECT uid FROM friction_signals')
        .all()
        .map((r) => String(r.uid))
    );
    assert.equal(uids.size, 11);
    for (const u of ['sig-a1', 'sig-a2', 'sig-b1', 'sig-partial', 'sig-rotated', 'sig-trunc-5']) {
      assert.ok(uids.has(u), `缺少归并入库信号：${u}`);
    }
  } finally {
    db.close();
  }
});

// =============================================================================
// 4. evolution.db.exclusive CLI 独占锁、Sidecar 跳过写与陈旧锁清理重试
// =============================================================================

test('exclusiveLock: wx 原子互斥、Sidecar 遇活跃锁跳过写、CLI 显式直写与 withExclusiveLock 异常释放', () => {
  const dataDir = makeTempDataDir('tg-evo-lock-');
  const lockPath = getExclusiveLockPath(dataDir);
  const now = Date.parse('2026-12-10T10:00:00Z');

  // 初始无锁
  const initState = isExclusiveLockActive({ dataDir, now });
  assert.equal(initState.active, false);
  assert.equal(initState.stale, false);

  // 获取独占锁
  const handle = acquireExclusiveLock({ dataDir, pid: process.pid, now });
  assert.equal(handle.acquired, true);
  assert.equal(existsSync(lockPath), true);
  const diskLock = JSON.parse(readFileSync(lockPath, 'utf8'));
  assert.equal(diskLock.pid, process.pid);
  assert.equal(diskLock.ts, now);

  // 活跃锁状态检测与互斥拒入
  const activeState = isExclusiveLockActive({ dataDir, now: now + 30_000 });
  assert.equal(activeState.active, true);
  assert.equal(activeState.stale, false);
  assert.equal(activeState.holder?.pid, process.pid);

  const secondAcquire = acquireExclusiveLock({ dataDir, pid: process.pid, now: now + 30_000 });
  assert.equal(secondAcquire.acquired, false, '活跃独占锁存在时二次获取必须失败');

  // 活跃锁期间：Sidecar 默认 skipIfLocked=true 的全部写入口必须跳过
  appendPendingSignal(
    {
      uid: 'sig-locked-pending',
      ts: now,
      workspaceHash: 'ws-lock',
      conversationId: 'c-lock',
      signalType: 'cmd_fail',
      target: 'npm run build',
      fingerprint: '4444444444444444'
    },
    { dataDir }
  );

  const r1 = insertFrictionSignals(
    [{ uid: 'sig-locked-1', ts: now, workspaceHash: 'ws-lock', signalType: 'cmd_fail' }],
    { dataDir, now }
  );
  assert.equal(r1.skipped, true);
  assert.equal(r1.reason, 'exclusive_lock');

  const r2 = mergePendingSignalsFile({ dataDir, now: now + 1000 });
  assert.equal(r2.skipped, true);
  assert.equal(r2.reason, 'exclusive_lock');
  assert.equal(existsSync(getPendingOffsetPath(dataDir)), false, '跳过归并时不得推进 offset');

  const r3 = upsertProjectMemory(
    {
      workspaceHash: 'ws-lock',
      scope: 'project_private',
      sourceType: 'native',
      category: 'cmd_pattern',
      title: 'locked-mem',
      guidance: 'should skip'
    },
    { dataDir, now }
  );
  assert.equal(r3.skipped, true);
  assert.equal(r3.reason, 'exclusive_lock');

  const r4 = createInboxProposal(
    {
      workspaceHash: 'ws-lock',
      targetKind: 'memory_private',
      title: 'locked-prop',
      rationale: 'should skip',
      draftPayload: { title: 'x' }
    },
    { dataDir, now }
  );
  assert.equal(r4.skipped, true);
  assert.equal(r4.reason, 'exclusive_lock');

  const r5 = pruneEvolutionStore({ dataDir, now });
  assert.equal(r5.skipped, true);
  assert.equal(r5.reason, 'exclusive_lock');

  // CLI 持锁直写通道：显式传 skipIfLocked: false 允许写入
  const cliWrite = insertFrictionSignals(
    [{ uid: 'sig-cli-direct', ts: now, workspaceHash: 'ws-lock', signalType: 'cmd_fail' }],
    { dataDir, skipIfLocked: false, now }
  );
  assert.equal(cliWrite.skipped, false);
  assert.equal(cliWrite.inserted, 1);

  // withExclusiveLock 在锁被占用时拒绝执行回调并抛错
  let ranWhileLocked = false;
  assert.throws(() => {
    withExclusiveLock(
      () => {
        ranWhileLocked = true;
      },
      { dataDir, pid: process.pid, now: now + 1000 }
    );
  });
  assert.equal(ranWhileLocked, false);

  // 释放锁（且重复释放幂等）
  releaseExclusiveLock(handle);
  assert.equal(existsSync(lockPath), false);
  assert.doesNotThrow(() => releaseExclusiveLock(handle));

  // withExclusiveLock 正常执行与异常后必释放锁
  let sawLockInside = false;
  const ret = withExclusiveLock(
    () => {
      sawLockInside = existsSync(lockPath);
      return 'cli-ok';
    },
    { dataDir, pid: process.pid, now }
  );
  assert.equal(ret, 'cli-ok');
  assert.equal(sawLockInside, true);
  assert.equal(existsSync(lockPath), false);

  assert.throws(
    () => {
      withExclusiveLock(
        () => {
          assert.equal(existsSync(lockPath), true);
          throw new Error('simulated-cli-crash');
        },
        { dataDir, pid: process.pid, now }
      );
    },
    /simulated-cli-crash/
  );
  assert.equal(existsSync(lockPath), false, '回调抛异常后 finally 必须删除独占锁');
});

test('exclusiveLock: 已退出 PID 锁与超 10 分钟陈旧锁自动识别、清理并重试获取', () => {
  const dataDir = makeTempDataDir('tg-evo-stale-lock-');
  const lockPath = getExclusiveLockPath(dataDir);
  const now = Date.parse('2026-12-10T11:00:00Z');
  mkdirSync(dirname(lockPath), { recursive: true });

  // 场景 1：已退出子进程 PID
  const deadPid = getDeadPid();
  writeFileSync(lockPath, JSON.stringify({ pid: deadPid, ts: now }), 'utf8');

  const deadCheck = isExclusiveLockActive({ dataDir, now });
  assert.equal(deadCheck.active, false);
  assert.equal(deadCheck.stale, true, '已退出 PID 锁应判为陈旧锁');

  const acquiredAfterDead = acquireExclusiveLock({ dataDir, pid: process.pid, now });
  assert.equal(acquiredAfterDead.acquired, true, '遇已退出 PID 陈旧锁应自动清理并重试获取成功');
  assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, process.pid);
  releaseExclusiveLock(acquiredAfterDead);

  // 场景 2：即使 PID 存活但 mtime 超过 10 分钟（11 分钟前）
  const staleTs = now - 11 * 60 * 1000;
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, ts: staleTs }), 'utf8');
  const oldDate = new Date(staleTs);
  utimesSync(lockPath, oldDate, oldDate);

  const agedCheck = isExclusiveLockActive({ dataDir, now });
  assert.equal(agedCheck.active, false);
  assert.equal(agedCheck.stale, true, 'mtime 超过 10 分钟的锁应判为陈旧锁');

  const acquiredAfterAged = acquireExclusiveLock({ dataDir, pid: process.pid, now });
  assert.equal(acquiredAfterAged.acquired, true, '遇超 10 分钟陈旧锁应自动清理并重试获取成功');
  assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).ts, now);
  releaseExclusiveLock(acquiredAfterAged);
});

// =============================================================================
// 5. 记忆 upsert、收件箱去重与软上限拒收、容量裁剪（信号与记忆归档）
// =============================================================================

test('project_memories & evolution_inbox: upsert 数组并集、pending 去重合并证据与 inboxSoftCap 拒收', () => {
  const dataDir = makeTempDataDir('tg-evo-mem-inbox-');
  const now = Date.parse('2026-12-10T12:00:00Z');

  // 记忆按 (workspace_hash, scope, title) 幂等 upsert 且数组字段取并集
  const m1 = upsertProjectMemory(
    {
      workspaceHash: 'ws-u',
      scope: 'project_private',
      sourceType: 'native',
      category: 'cmd_pattern',
      title: 'Windows 路径斜杠约定',
      guidance: '旧版建议文本',
      pathGlobs: ['src/core/**'],
      errorSignatures: ['aaaaaaaaaaaaaaaa'],
      keywords: ['windows', 'path']
    },
    { dataDir, now }
  );
  assert.equal(m1.skipped, false);

  const m2 = upsertProjectMemory(
    {
      workspaceHash: 'ws-u',
      scope: 'project_private',
      sourceType: 'native',
      category: 'cmd_pattern',
      title: 'Windows 路径斜杠约定',
      guidance: '新版建议文本：统一使用正斜杠',
      pathGlobs: ['src/core/**', 'scripts/**'],
      errorSignatures: ['bbbbbbbbbbbbbbbb'],
      keywords: ['path', 'slash']
    },
    { dataDir, now: now + 5000 }
  );
  assert.equal(m2.skipped, false);

  const memories = listProjectMemories({ dataDir, workspaceHash: 'ws-u', scope: 'project_private' });
  assert.equal(memories.length, 1, '同 (workspace_hash, scope, title) 应幂等更新而非新增行');
  assert.equal(memories[0].guidance, '新版建议文本：统一使用正斜杠');
  assert.deepEqual([...memories[0].pathGlobs].sort(), ['scripts/**', 'src/core/**']);
  assert.deepEqual([...memories[0].errorSignatures].sort(), ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb']);
  assert.deepEqual([...memories[0].keywords].sort(), ['path', 'slash', 'windows']);

  // 收件箱 pending 去重合并证据计数 + 达到 inboxSoftCap 拒收
  const p1 = createInboxProposal(
    {
      workspaceHash: 'ws-u',
      targetKind: 'memory_private',
      title: '避免并发写锁冲突',
      rationale: '近 7 天命中 3 次',
      dedupeKey: 'dedupe-key-1',
      evidence: { count: 2, sessions: ['conv-1'], commands: ['npm test'] },
      draftPayload: { title: '避免并发写锁冲突', guidance: '用 BEGIN IMMEDIATE' },
      estimatedTokenTax: 0
    },
    { dataDir, inboxSoftCap: 2, now }
  );
  assert.equal(p1.skipped, false);
  assert.equal(p1.rejected, false);

  // 同 dedupeKey 再次提交（pending 态去重，不新增行、累加 evidence 计数）
  const p1Dup = createInboxProposal(
    {
      workspaceHash: 'ws-u',
      targetKind: 'memory_private',
      title: '避免并发写锁冲突',
      rationale: '再次出现',
      dedupeKey: 'dedupe-key-1',
      evidence: { count: 3, sessions: ['conv-2'], commands: ['npm test'] },
      draftPayload: { title: '避免并发写锁冲突', guidance: '用 BEGIN IMMEDIATE' },
      estimatedTokenTax: 0
    },
    { dataDir, inboxSoftCap: 2, now: now + 1000 }
  );
  assert.equal(p1Dup.skipped, false);
  assert.equal(p1Dup.rejected, false);
  assert.equal(p1Dup.deduplicated, true);

  const pendingAfterDup = listInboxProposals({ dataDir, workspaceHash: 'ws-u', status: 'pending' });
  assert.equal(pendingAfterDup.length, 1);
  assert.equal(pendingAfterDup[0].evidence.count, 5, 'pending 态去重应累加 evidence 计数');
  assert.deepEqual([...(pendingAfterDup[0].evidence.sessions || [])].sort(), ['conv-1', 'conv-2']);

  // 插入第 2 条达到 inboxSoftCap=2
  const p2 = createInboxProposal(
    {
      workspaceHash: 'ws-u',
      targetKind: 'tiangong_calibration',
      title: '收紧 UI Craft 信号阈值',
      rationale: '连续 5 次未编辑',
      dedupeKey: 'dedupe-key-2',
      evidence: { count: 5 },
      draftPayload: { settingPath: 'uiCraft.autoInjectEnabled', suggestedValue: false }
    },
    { dataDir, inboxSoftCap: 2, now: now + 2000 }
  );
  assert.equal(p2.rejected, false);

  // 第 3 条新 dedupeKey 超出 inboxSoftCap 必须拒收
  const p3 = createInboxProposal(
    {
      workspaceHash: 'ws-u',
      targetKind: 'stale_cleanup',
      title: '归档 60 天未命中记忆',
      rationale: '长期未命中',
      dedupeKey: 'dedupe-key-3',
      evidence: { count: 1 },
      draftPayload: { memoryIds: [1] }
    },
    { dataDir, inboxSoftCap: 2, now: now + 3000 }
  );
  assert.equal(p3.rejected, true);
  assert.equal(p3.reason, 'inbox_full');

  const allPending = listInboxProposals({ dataDir, status: 'pending' });
  assert.equal(allPending.length, 2, '达到 inboxSoftCap 后不得新增 pending 提案');
});

test('pruneEvolutionStore: 保留待审线索，容量只限制索引，超过 200 条也不绕过置顶与审批', () => {
  const dataDir = makeTempDataDir('tg-evo-prune-');
  const now = Date.parse('2026-12-10T12:00:00Z');
  const dayMs = 24 * 3600 * 1000;

  // 准备摩擦信号：超 90 天已处理/未处理 + 近 10 天已处理/未处理
  const signals = [
    { uid: 'old-proc', ts: now - 120 * dayMs, workspaceHash: 'ws-p', signalType: 'cmd_fail' },
    { uid: 'old-unproc', ts: now - 120 * dayMs, workspaceHash: 'ws-p', signalType: 'cmd_fail' },
    { uid: 'recent-unproc-1', ts: now - 5 * dayMs, workspaceHash: 'ws-p', signalType: 'cmd_fail' },
    { uid: 'recent-unproc-2', ts: now - 4 * dayMs, workspaceHash: 'ws-p', signalType: 'cmd_fail' }
  ];
  for (let i = 0; i < 5; i++) {
    signals.push({
      uid: `recent-proc-${i}`,
      ts: now - (10 - i) * dayMs,
      workspaceHash: 'ws-p',
      signalType: 'cmd_fail'
    });
  }
  insertFrictionSignals(signals, { dataDir });

  // 保留 205 条 active 记忆。索引的 200 条限制不改变原件及治理方式。
  const db = openEvolutionDb({ dataDir });
  try {
    db.exec('BEGIN IMMEDIATE;');
    db.prepare(
      "UPDATE friction_signals SET processed = 1 WHERE uid IN ('old-proc', 'recent-proc-0', 'recent-proc-1', 'recent-proc-2', 'recent-proc-3', 'recent-proc-4')"
    ).run();

    const insertMem = db.prepare(`
      INSERT INTO project_memories (
        scope, workspace_hash, stack_tag, source_type, category, title, guidance,
        code_anchors_json, source_evidence_json, status, hit_count, last_hit_ms, created_ms, updated_ms
      ) VALUES (?, ?, '', 'native', 'cmd_pattern', ?, ?, '[]', '{}', 'active', ?, ?, ?, ?)
    `);

    // 5 条最旧（未命中且最早创建）
    for (let i = 0; i < 5; i++) {
      insertMem.run(
        'project_private',
        'ws-cap',
        `oldest-mem-${i}`,
        `oldest guidance ${i}`,
        0,
        null,
        now - (100 - i) * dayMs,
        now - (100 - i) * dayMs
      );
    }
    // 200 条有近期命中的活跃记忆
    for (let i = 0; i < 200; i++) {
      const hitAt = now - (200 - i) * 60_000;
      insertMem.run(
        'project_private',
        'ws-cap',
        `active-mem-${i}`,
        `active guidance ${i}`,
        1,
        hitAt,
        now - 20 * dayMs + i * 1000,
        hitAt
      );
    }
    db.exec("UPDATE project_memories SET pinned = 1 WHERE title = 'oldest-mem-0'");
    db.exec("UPDATE project_memories SET governance = 'auto' WHERE title = 'oldest-mem-1'");
    db.exec('COMMIT;');
  } finally {
    db.close();
  }

  // 执行裁剪：maxSignalDays=90, maxSignalsPerWorkspace=5
  const pruneRes = pruneEvolutionStore({
    dataDir,
    now,
    maxSignalDays: 90,
    maxSignalsPerWorkspace: 5
  });
  assert.equal(pruneRes.skipped, false);
  assert.equal(pruneRes.deletedSignals, 4, '应删 1 条超 90 天已处理 + 3 条超限最旧已处理');
  assert.equal(pruneRes.archivedMemories, 0);
  const index = rebuildMemoryIndex('ws-cap', { dataDir, now });
  assert.equal(index.entries[0].title, 'oldest-mem-0');
  assert.ok(index.entries.length <= 200);
  assert.ok(Buffer.byteLength(JSON.stringify(index)) <= 96 * 1024);

  // 验证未处理行一条未删，已处理行仅保留最新 2 条（3 未处理 + 2 已处理 = 5）
  const checkDb = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const remainUids = new Set(
      checkDb
        .prepare("SELECT uid FROM friction_signals WHERE workspace_hash = 'ws-p'")
        .all()
        .map((r) => String(r.uid))
    );
    assert.equal(remainUids.size, 5);
    assert.ok(remainUids.has('old-unproc'), '超 90 天未处理行永不可删');
    assert.ok(remainUids.has('recent-unproc-1'), '未处理行永不可删');
    assert.ok(remainUids.has('recent-unproc-2'), '未处理行永不可删');
    assert.ok(remainUids.has('recent-proc-3'), '最新已处理行应保留');
    assert.ok(remainUids.has('recent-proc-4'), '最新已处理行应保留');
    assert.equal(remainUids.has('old-proc'), false);

    // 活跃条目都在，未被送达的也可以正常检索
    const activeRows = checkDb
      .prepare("SELECT title FROM project_memories WHERE workspace_hash = 'ws-cap' AND status = 'active'")
      .all();
    const archivedRows = checkDb
      .prepare("SELECT title FROM project_memories WHERE workspace_hash = 'ws-cap' AND status = 'archived'")
      .all();
    const totalMemCount = Number(
      checkDb
        .prepare("SELECT COUNT(*) AS c FROM project_memories WHERE workspace_hash = 'ws-cap'")
        .get().c
    );

    assert.equal(totalMemCount, 205);
    assert.equal(activeRows.length, 205);
    assert.equal(archivedRows.length, 0);
    assert.equal(checkDb.prepare("SELECT governance FROM project_memories WHERE title = 'oldest-mem-1'").get().governance, 'auto');
    assert.deepEqual(activeRows.map(r => r.title).filter(t => t.startsWith('oldest-')).sort(), [
      'oldest-mem-0',
      'oldest-mem-1',
      'oldest-mem-2',
      'oldest-mem-3',
      'oldest-mem-4'
    ]);
  } finally {
    checkDb.close();
  }
});

// =============================================================================
// 6. rebuildMemoryIndex 与 readMemoryIndex（作用域过滤、120 字与 <=96KB/<=200 条预算）
// =============================================================================

test('rebuildMemoryIndex & readMemoryIndex: 作用域合并、排除非 active 与未命中 stackTag、120 字与 <=96KB 截断', () => {
  const dataDir = makeTempDataDir('tg-evo-index-');
  const now = Date.parse('2026-12-10T13:00:00Z');
  const longGuidance = '排障经验说明：' + '请检查并发写锁与编码规范细节。'.repeat(25);
  assert.ok(longGuidance.length > 300);

  // 1) 本工作区 active（private + shared）
  upsertProjectMemory(
    {
      workspaceHash: 'ws-target',
      scope: 'project_private',
      sourceType: 'native',
      category: 'cmd_pattern',
      title: '目标工作区私有记忆',
      guidance: longGuidance,
      pathGlobs: ['src/core/**'],
      errorSignatures: ['1234567890abcdef'],
      keywords: ['sqlite', 'wal'],
      lastHitMs: now - 1000
    },
    { dataDir, now }
  );
  upsertProjectMemory(
    {
      workspaceHash: 'ws-target',
      scope: 'project_shared',
      sourceType: 'native',
      category: 'review_rule',
      title: '目标工作区共享记忆',
      guidance: '禁止使用 innerHTML',
      pathGlobs: ['src/ui/**'],
      keywords: ['innerhtml'],
      lastHitMs: now - 2000
    },
    { dataDir, now }
  );
  // 2) 全局 active 记忆
  upsertProjectMemory(
    {
      workspaceHash: '',
      scope: 'global',
      sourceType: 'native',
      category: 'env_rule',
      title: '全局编码约定',
      guidance: 'JSON 文件禁止带 UTF-8 BOM',
      keywords: ['bom', 'json'],
      lastHitMs: now - 3000
    },
    { dataDir, now }
  );
  // 3) 命中 stackTag 与未命中 stackTag 的 stack 记忆
  upsertProjectMemory(
    {
      workspaceHash: '',
      scope: 'stack',
      stackTag: 'dotnet',
      sourceType: 'native',
      category: 'cmd_pattern',
      title: 'Dotnet 构建避坑',
      guidance: '使用 dotnet build --no-restore 加速验证',
      keywords: ['dotnet', 'msbuild'],
      lastHitMs: now - 4000
    },
    { dataDir, now }
  );
  upsertProjectMemory(
    {
      workspaceHash: '',
      scope: 'stack',
      stackTag: 'unity',
      sourceType: 'native',
      category: 'cmd_pattern',
      title: 'Unity 专属记忆（未命中应排除）',
      guidance: '不应进入 dotnet 工作区索引',
      keywords: ['unity']
    },
    { dataDir, now }
  );
  // 4) 其他工作区私有记忆（应排除）
  upsertProjectMemory(
    {
      workspaceHash: 'ws-other',
      scope: 'project_private',
      sourceType: 'native',
      category: 'cmd_pattern',
      title: '其他工作区记忆（应排除）',
      guidance: '绝不可串味到 ws-target'
    },
    { dataDir, now }
  );
  // 5) 本工作区 stale 与 archived 记忆（应排除）
  upsertProjectMemory(
    {
      workspaceHash: 'ws-target',
      scope: 'project_private',
      sourceType: 'native',
      category: 'cmd_pattern',
      title: '过期记忆（stale 应排除）',
      guidance: '旧逻辑已删除',
      status: 'stale'
    },
    { dataDir, now }
  );
  upsertProjectMemory(
    {
      workspaceHash: 'ws-target',
      scope: 'project_private',
      sourceType: 'native',
      category: 'cmd_pattern',
      title: '归档记忆（archived 应排除）',
      guidance: '已归档',
      status: 'archived'
    },
    { dataDir, now }
  );

  // 构建索引
  rebuildMemoryIndex('ws-target', {
    dataDir,
    stackTags: ['dotnet', 'opcua'],
    now
  });

  const indexPath = getMemoryIndexPath('ws-target', dataDir);
  assert.equal(existsSync(indexPath), true);

  // 检查原子落盘（UTF-8 无 BOM、无残留 .tmp 文件）
  const rawBuf = readFileSync(indexPath);
  assert.equal(
    rawBuf.length >= 3 && rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf,
    false,
    'memory-index.json 不得带 UTF-8 BOM'
  );
  const siblingFiles = readdirSync(dirname(indexPath));
  assert.equal(
    siblingFiles.some((name) => name.endsWith('.tmp')),
    false,
    '原子重命名后不应残留临时文件'
  );

  const index = readMemoryIndex('ws-target', { dataDir });
  assert.ok(index);
  assert.equal(index.schemaVersion, EVOLUTION_SCHEMA_VERSION);
  assert.equal(index.workspaceHash, 'ws-target');
  assert.ok(Number(index.generatedMs) > 0);

  const titles = index.entries.map((e) => e.title);
  assert.deepEqual(titles, [
    '目标工作区私有记忆',
    '目标工作区共享记忆',
    '全局编码约定',
    'Dotnet 构建避坑'
  ]);

  // 索引 guidance 截断 <= 120 字，且 DB 内全文保持不变
  const privateEntry = index.entries[0];
  assert.ok(privateEntry.guidance.length <= MAX_INDEX_GUIDANCE_CHARS);
  assert.deepEqual(privateEntry.pathGlobs, ['src/core/**']);
  assert.deepEqual(privateEntry.errorHashes, ['1234567890abcdef']);
  assert.deepEqual(privateEntry.keywords, ['sqlite', 'wal']);

  const dbPrivate = listProjectMemories({
    dataDir,
    workspaceHash: 'ws-target',
    scope: 'project_private',
    status: 'active'
  });
  assert.equal(dbPrivate[0].guidance, longGuidance, '索引截断不得篡改库内完整 guidance');

  // 预算压测：插入 220 条重载荷记忆，断言输出同时满足 <= 200 条与 <= 96KB，且保留高优先级条目
  const db = openEvolutionDb({ dataDir });
  try {
    db.exec('BEGIN IMMEDIATE;');
    const stmt = db.prepare(`
      INSERT INTO project_memories (
        scope, workspace_hash, stack_tag, source_type, category, title, guidance,
        code_anchors_json, source_evidence_json, status, hit_count, last_hit_ms, created_ms, updated_ms
      ) VALUES ('project_private', 'ws-budget', '', 'native', 'cmd_pattern', ?, ?, '[]', '{}', 'active', ?, ?, ?, ?)
    `);
    const trigStmt = db.prepare(
      'INSERT INTO memory_triggers (memory_id, kind, value, evidence_json, created_ms) VALUES (?, ?, ?, ?, ?)'
    );
    const bigGlobs = Array.from({ length: 10 }, (_, j) => `packages/module-${j}/src/components/**/*.tsx`);
    const bigErrors = Array.from({ length: 10 }, (_, j) => `abcdef01234567${String(j).padStart(2, '0')}`);
    const bigKeywords = Array.from({ length: 10 }, (_, j) => `keyword-budget-entry-${j}`);
    const heavyGuidance = '核心排障指引内容：' + '这是一段用于测试九十六千字节索引预算上限的中文文本。'.repeat(6);

    for (let i = 0; i < 220; i++) {
      const hitMs = now - (220 - i) * 1000;
      const res = stmt.run(
        `budget-memory-item-${String(i).padStart(3, '0')}`,
        heavyGuidance,
        i + 1,
        hitMs,
        now - 10_000 + i,
        hitMs
      );
      const memId = Number(res.lastInsertRowid);
      for (const g of bigGlobs) trigStmt.run(memId, 'path', g, '{}', now);
      for (const e of bigErrors) trigStmt.run(memId, 'fingerprint', e, '{}', now);
      for (const k of bigKeywords) trigStmt.run(memId, 'keyword', k, '{}', now);
    }
    db.exec('COMMIT;');
  } finally {
    db.close();
  }

  rebuildMemoryIndex('ws-budget', { dataDir, now });
  const budgetPath = getMemoryIndexPath('ws-budget', dataDir);
  const budgetBytes = statSync(budgetPath).size;
  const budgetIndex = readMemoryIndex('ws-budget', { dataDir });

  assert.ok(budgetIndex);
  assert.ok(budgetIndex.entries.length > 0);
  assert.ok(
    budgetIndex.entries.length <= MAX_MEMORY_INDEX_ENTRIES,
    `条目数 ${budgetIndex.entries.length} 不得超过 ${MAX_MEMORY_INDEX_ENTRIES}`
  );
  assert.ok(
    budgetBytes <= MAX_MEMORY_INDEX_BYTES,
    `序列化字节 ${budgetBytes} 不得超过 ${MAX_MEMORY_INDEX_BYTES}`
  );
  assert.equal(
    budgetIndex.entries[0].title,
    'budget-memory-item-219',
    '超预算截断应按 lastHitMs/updatedMs 降序优先保留最高频/最新命中条目'
  );

  // readMemoryIndex Fail-Open：缺失、损坏 JSON 与 BOM 文件均返回 null
  assert.equal(readMemoryIndex('ws-nonexistent', { dataDir }), null);

  const corruptPath = getMemoryIndexPath('ws-corrupt', dataDir);
  mkdirSync(dirname(corruptPath), { recursive: true });
  writeFileSync(corruptPath, '{bad json', 'utf8');
  assert.equal(readMemoryIndex('ws-corrupt', { dataDir }), null);

  const bomPath = getMemoryIndexPath('ws-bom', dataDir);
  mkdirSync(dirname(bomPath), { recursive: true });
  writeFileSync(
    bomPath,
    Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify({ schemaVersion: 1, generatedMs: now, workspaceHash: 'ws-bom', entries: [] }), 'utf8')
    ])
  );
  assert.equal(readMemoryIndex('ws-bom', { dataDir }), null, '带 UTF-8 BOM 的索引文件应被拒绝');
});

// =============================================================================
// 7. 扩展写辅助、独占锁跳过事件节流与汇总统计边界校验
// =============================================================================

test('evolution-store: recordMemoryHits、updateMemoryStatus、decideInboxProposal、getEvolutionSummary 与事件节流', async () => {
  const dataDir = makeTempDataDir('tg-evo-extra-');
  const now = Date.parse('2026-12-10T14:00:00Z');

  // 未建库时汇总全为 0 且 dbExists=false
  const emptySum = getEvolutionSummary({ dataDir });
  assert.equal(emptySum.dbExists, false);
  assert.equal(emptySum.signalsTotal, 0);

  const memRes = upsertProjectMemory(
    {
      workspaceHash: 'ws-ex',
      scope: 'project_private',
      sourceType: 'native',
      category: 'cmd_pattern',
      title: '辅助接口记忆',
      guidance: 'test guidance'
    },
    { dataDir, now }
  );
  assert.ok(memRes.id > 0);

  // 累计命中两次（含同批去重与时间单调）
  const h1 = recordMemoryHits([memRes.id, memRes.id], { dataDir, now: now + 1000 });
  assert.equal(h1.skipped, false);
  assert.equal(h1.updated, 1);

  const h2 = recordMemoryHits([memRes.id], { dataDir, now: now + 5000 });
  assert.equal(h2.updated, 1);

  const afterHits = listProjectMemories({ dataDir, workspaceHash: 'ws-ex' });
  assert.equal(afterHits[0].hitCount, 2);
  assert.equal(afterHits[0].lastHitMs, now + 5000);

  // 状态流转与非法状态拒绝
  assert.equal(updateMemoryStatus(memRes.id, 'invalid_status', { dataDir }).updated, 0);
  assert.equal(updateMemoryStatus(memRes.id, 'stale', { dataDir, now: now + 6000 }).updated, 1);
  assert.equal(listProjectMemories({ dataDir, workspaceHash: 'ws-ex' })[0].status, 'stale');

  // 收件箱提案审批与 inbox_full 事件验证
  const prop1 = createInboxProposal(
    {
      workspaceHash: 'ws-ex',
      targetKind: 'memory_private',
      title: '提案 1',
      rationale: 'r1',
      dedupeKey: 'k-ex-1',
      draftPayload: { a: 1 }
    },
    { dataDir, inboxSoftCap: 1, now }
  );
  assert.equal(prop1.rejected, false);

  const propFull = createInboxProposal(
    {
      workspaceHash: 'ws-ex',
      targetKind: 'memory_private',
      title: '提案 2',
      rationale: 'r2',
      dedupeKey: 'k-ex-2',
      draftPayload: { a: 2 }
    },
    { dataDir, inboxSoftCap: 1, now: now + 1000 }
  );
  assert.equal(propFull.rejected, true);
  assert.equal(propFull.reason, 'inbox_full');

  const decRes = decideInboxProposal(prop1.id, 'approved', { dataDir, now: now + 2000 });
  assert.equal(decRes.updated, 1);
  const approvedList = listInboxProposals({ dataDir, workspaceHash: 'ws-ex', status: 'approved' });
  assert.equal(approvedList.length, 1);
  assert.equal(approvedList[0].decidedMs, now + 2000);

  // 汇总校验（含 signalsBreakdown 分类与 workspaceHash 过滤）
  insertFrictionSignals(
    [
      { uid: 'ex-sig-1', ts: now, workspaceHash: 'ws-ex', signalType: 'cmd_fail' },
      { uid: 'ex-sig-2', ts: now + 100, workspaceHash: 'ws-ex', signalType: 'cmd_fail_then_fix' },
      { uid: 'ex-sig-3', ts: now + 200, workspaceHash: 'ws-ex', signalType: 'repeat_file_edit' },
      { uid: 'ex-sig-4', ts: now + 300, workspaceHash: 'ws-ex', signalType: 'inject' },
      { uid: 'ex-sig-5', ts: now + 400, workspaceHash: 'ws-other', signalType: 'gate_intercept' },
      { uid: 'ex-sig-6', ts: now + 500, workspaceHash: 'ws-ex', signalType: 'inject', processed: 1 }
    ],
    { dataDir }
  );
  const sum = getEvolutionSummary({ dataDir });
  assert.equal(sum.dbExists, true);
  assert.equal(sum.signalsTotal, 6);
  assert.equal(sum.signalsUnprocessed, 5);
  assert.equal(sum.signalsBreakdown.deterministicPending, 1);
  assert.equal(sum.signalsBreakdown.evolvePending, 3);
  assert.equal(sum.signalsBreakdown.byTypeUnprocessed.cmd_fail, 1);
  assert.equal(sum.signalsBreakdown.byTypeUnprocessed.cmd_fail_then_fix, 1);
  assert.equal(sum.signalsBreakdown.byTypeUnprocessed.repeat_file_edit, 1);
  assert.equal(sum.signalsBreakdown.byTypeUnprocessed.inject, 1);
  assert.equal(sum.signalsBreakdown.byTypeUnprocessed.gate_intercept, 1);
  assert.equal(sum.memoriesByStatus.stale, 1);
  assert.equal(sum.inboxByStatus.approved, 1);

  const wsSum = getEvolutionSummary({ dataDir, workspaceHash: 'ws-ex' });
  assert.equal(wsSum.signalsTotal, 5);
  assert.equal(wsSum.signalsUnprocessed, 4);
  assert.equal(wsSum.signalsBreakdown.deterministicPending, 1);
  assert.equal(wsSum.signalsBreakdown.evolvePending, 2);

  const ranked = rankWorkspacesByEvolvePending({ dataDir });
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].workspaceHash, 'ws-ex');
  assert.equal(ranked[0].evolvePending, 2);
  assert.equal(ranked[1].workspaceHash, 'ws-other');
  assert.equal(ranked[1].evolvePending, 1);

  // 独占锁期间 1 小时内仅记录 1 条 evolution_exclusive_lock_skip 节流事件 + 异步 withExclusiveLock 释放
  await withExclusiveLock(async () => {
    const sk1 = recordMemoryHits([memRes.id], { dataDir, now: now + 3000 });
    const sk2 = decideInboxProposal(prop1.id, 'rejected', { dataDir, now: now + 4000 });
    assert.equal(sk1.skipped, true);
    assert.equal(sk2.skipped, true);
  }, { dataDir, now: now + 2500 });
  assert.equal(isExclusiveLockActive({ dataDir, now: now + 5000 }).active, false);

  const skipEvents = readEvents({ dataDir, rule: 'evolution_exclusive_lock_skip' });
  assert.equal(skipEvents.length, 1, '同一小时内多次跳过写库仅应记录 1 条节流事件');
  const fullEvents = readEvents({ dataDir, rule: 'inbox_full' });
  assert.equal(fullEvents.length, 1, '达到软上限拒收应记录 inbox_full 审计事件');
});

// =============================================================================
// 8. 审查回归：M1 锁保护截断防 TOCTOU、M3 跨仓 stackTags 保持、m2 归档返回
// =============================================================================

test('mergePendingSignalsFile (M1): 超阈值期间锁内 Hook 追加新行时放弃截断，下轮归并零丢失', async () => {
  const dataDir = makeTempDataDir('tg-evo-m1-toctou-');
  const jsonlPath = getPendingSignalsPath(dataDir);
  const offsetPath = getPendingOffsetPath(dataDir);
  const baseTs = Date.parse('2026-12-10T15:00:00Z');

  // 预先初始化 DB，确保归并首轮不受建库耗时干扰
  const warmupDb = openEvolutionDb({ dataDir });
  warmupDb.close();

  for (let i = 0; i < 6; i++) {
    const r = appendPendingSignal(
      {
        uid: `sig-m1-init-${i}`,
        ts: baseTs + i * 1000,
        workspaceHash: 'ws-m1',
        conversationId: 'conv-m1',
        signalType: 'cmd_fail',
        target: `command-step-${i}-${'y'.repeat(80)}`,
        fingerprint: `555555555555555${i}`,
        payload: { idx: i }
      },
      { dataDir }
    );
    assert.equal(r.ok, true);
  }

  const initialSize = statSync(jsonlPath).size;
  assert.ok(initialSize > 500, '初始队列文件应超过测试阈值 500B');

  const concurrentLine =
    JSON.stringify({
      uid: 'sig-m1-concurrent-hook',
      ts: baseTs + 90_000,
      workspaceHash: 'ws-m1',
      conversationId: 'conv-m1',
      signalType: 'cmd_fail',
      target: 'hook-appended-during-merge',
      fingerprint: '6666666666666666',
      payload: { race: true }
    }) + '\n';
  const concurrentBytes = Buffer.byteLength(concurrentLine, 'utf8');

  const childScript = `
    import { existsSync, readFileSync } from 'node:fs';
    import { appendFileSyncWithRetry, sleepSyncMs, withFileLockSync } from ${JSON.stringify(ATOMIC_FS_URL)};
    const jsonlPath = ${JSON.stringify(jsonlPath)};
    const offsetPath = ${JSON.stringify(offsetPath)};
    const initialSize = ${initialSize};
    const concurrentLine = ${JSON.stringify(concurrentLine)};
    withFileLockSync(jsonlPath + '.lock', () => {
      process.stdout.write('LOCKED\\n');
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        if (existsSync(offsetPath)) {
          try {
            const doc = JSON.parse(readFileSync(offsetPath, 'utf8'));
            if (doc.offset === initialSize) break;
          } catch {}
        }
        sleepSyncMs(5);
      }
      // 延迟 40ms 模拟真实 Hook 并发窗口：若无文件锁保护，主进程已将文件误截断
      sleepSyncMs(40);
      appendFileSyncWithRetry(jsonlPath, concurrentLine);
    }, { timeoutMs: 5000, staleMs: 10000 });
  `;

  const childResPromise = new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', childScript], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    let signaled = false;
    let mergeResult = null;
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
      if (!signaled && stdout.includes('LOCKED')) {
        signaled = true;
        mergeResult = mergePendingSignalsFile({
          dataDir,
          truncateThresholdBytes: 500
        });
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      resolvePromise({ code, stdout, stderr, mergeResult });
    });
  });

  const childOutcome = await childResPromise;
  assert.equal(childOutcome.code, 0, `锁竞争子进程应正常退出：${childOutcome.stderr}`);
  assert.ok(childOutcome.mergeResult);
  assert.equal(childOutcome.mergeResult.skipped, false);
  assert.equal(childOutcome.mergeResult.inserted, 6);
  assert.equal(
    childOutcome.mergeResult.truncated,
    false,
    '锁内检测到 Hook 追加新字节（latestSize > expectedOffset）时必须放弃截断'
  );
  assert.equal(childOutcome.mergeResult.offset, initialSize);
  assert.equal(statSync(jsonlPath).size, initialSize + concurrentBytes);

  // 下轮归并应完整消费该并发新行，并随后安全截断归零
  const mergeNext = mergePendingSignalsFile({
    dataDir,
    truncateThresholdBytes: 500
  });
  assert.equal(mergeNext.skipped, false);
  assert.equal(mergeNext.inserted, 1, '并发追加的新信号必须在下轮完整入库零丢失');
  assert.equal(mergeNext.truncated, true);
  assert.equal(mergeNext.offset, 0);
  assert.equal(statSync(jsonlPath).size, 0);

  const db = openEvolutionDb({ dataDir, readOnly: true });
  try {
    const row = db
      .prepare("SELECT uid, target FROM friction_signals WHERE uid = 'sig-m1-concurrent-hook'")
      .get();
    assert.equal(row?.uid, 'sig-m1-concurrent-hook');
    assert.equal(row?.target, 'hook-appended-during-merge');
  } finally {
    db.close();
  }
});

test('consumeMemoryFeedbackSignals (M3) & pruneEvolutionStore (m2): 跨仓标旧保留 stackTags，旧容量参数不触发归档', () => {
  const dataDir = makeTempDataDir('tg-evo-m3-m2-');
  const now = Date.parse('2026-12-10T16:00:00Z');

  // M1: dotnet stack 记忆；M2: global 共享记忆
  const m1 = upsertProjectMemory(
    {
      workspaceHash: '',
      scope: 'stack',
      stackTag: 'dotnet',
      sourceType: 'native',
      category: 'build_rule',
      title: 'Dotnet 规避文件锁',
      guidance: '使用 --no-restore'
    },
    { dataDir, now }
  );
  const m2 = upsertProjectMemory(
    {
      workspaceHash: '',
      scope: 'global',
      sourceType: 'native',
      category: 'style',
      title: '过时全局约定',
      guidance: '旧规则待淘汰'
    },
    { dataDir, now }
  );
  assert.ok(m1.id > 0 && m2.id > 0);

  // wsA 配 stackTags: ['dotnet']，wsB 触发 global 记忆 M2 标旧
  rebuildMemoryIndex('ws-a', { dataDir, stackTags: ['dotnet'], now });
  rebuildMemoryIndex('ws-b', { dataDir, stackTags: [], now });
  assert.equal(readMemoryIndex('ws-a', { dataDir })?.entries.length, 2);

  insertFrictionSignals(
    [
      {
        uid: 'm3-hit-b',
        ts: now + 1000,
        workspaceHash: 'ws-b',
        conversationId: 'conv-ws-b',
        signalType: 'memory_hit',
        payload: { ids: [m2.id] }
      },
      {
        uid: 'm3-stale-b',
        ts: now + 2000,
        workspaceHash: 'ws-b',
        conversationId: 'conv-ws-b',
        signalType: 'user_correction',
        target: '#memory-stale',
        payload: { tag: '#memory-stale' }
      }
    ],
    { dataDir, now }
  );

  const fb = consumeMemoryFeedbackSignals({
    dataDir,
    now: now + 3000,
    resolveStackTags: (wsHash) => (wsHash === 'ws-a' ? ['dotnet'] : [])
  });
  assert.equal(fb.staledMemories, 1);
  assert.ok(fb.rebuiltWorkspaces.includes('ws-a'));
  assert.ok(fb.rebuiltWorkspaces.includes('ws-b'));

  const idxA = readMemoryIndex('ws-a', { dataDir });
  assert.ok(idxA);
  assert.equal(idxA.entries.some((e) => e.id === m2.id), false, 'ws-a 索引必须移除已标旧全局记忆');
  assert.equal(idxA.entries.some((e) => e.id === m1.id && e.scope === 'stack' && e.stackTag === 'dotnet'), true, 'ws-a 索引必须保留原有 dotnet stack 记忆');

  // 不传 resolveStackTags 时默认从既有 memory-index.json 提取 stackTags（独立调用同样保留他仓 stack 记忆）
  const m3 = upsertProjectMemory(
    {
      workspaceHash: '',
      scope: 'global',
      sourceType: 'native',
      category: 'style',
      title: '过时全局约定二',
      guidance: '另一条待标旧全局记忆'
    },
    { dataDir, now: now + 3500 }
  );
  rebuildMemoryIndex('ws-a', { dataDir, stackTags: ['dotnet'], now: now + 3600 });
  rebuildMemoryIndex('ws-b', { dataDir, stackTags: [], now: now + 3600 });
  insertFrictionSignals(
    [
      {
        uid: 'm3-hit-b-default',
        ts: now + 4000,
        workspaceHash: 'ws-b',
        conversationId: 'conv-ws-b-2',
        signalType: 'memory_hit',
        payload: { ids: [m3.id] }
      },
      {
        uid: 'm3-stale-b-default',
        ts: now + 5000,
        workspaceHash: 'ws-b',
        conversationId: 'conv-ws-b-2',
        signalType: 'user_correction',
        target: '#memory-stale',
        payload: { tag: '#memory-stale' }
      }
    ],
    { dataDir, now: now + 5000 }
  );
  const fbDefault = consumeMemoryFeedbackSignals({ dataDir, now: now + 6000 });
  assert.equal(fbDefault.staledMemories, 1);
  const idxADefault = readMemoryIndex('ws-a', { dataDir });
  assert.equal(idxADefault.entries.some((e) => e.id === m3.id), false);
  assert.equal(idxADefault.entries.some((e) => e.id === m1.id && e.scope === 'stack' && e.stackTag === 'dotnet'), true);

  // 兼容旧调用方传入小容量
  for (let i = 0; i < 3; i++) {
    upsertProjectMemory(
      {
        workspaceHash: 'ws-prune',
        scope: 'project_private',
        sourceType: 'native',
        category: 'cmd_pattern',
        title: `prune-mem-${i}`,
        guidance: `g-${i}`
      },
      { dataDir, now: now + 10_000 + i * 100 }
    );
  }
  const pruneRes = pruneEvolutionStore({
    dataDir,
    now: now + 20_000,
    maxActiveMemoriesPerWorkspace: 2
  });
  assert.equal(pruneRes.skipped, false);
  assert.equal(pruneRes.archivedMemories, 0);
  assert.deepEqual(pruneRes.archivedWorkspaces, []);
  assert.equal(listProjectMemories({ dataDir, workspaceHash: 'ws-prune', status: 'active' }).length, 3);
});

test('rebuildMemoryIndex (Minor-1): 80 条高优小记忆 + 20 条低优大记忆 (>120KB) 精确二分保留全部高优条目', () => {
  const dataDir = makeTempDataDir('tg-evo-minor1-');
  const now = Date.parse('2026-12-10T17:00:00Z');
  const wsHash = 'ws-minor1-prefix';

  const db = openEvolutionDb({ dataDir });
  try {
    db.exec('BEGIN IMMEDIATE;');
    const stmt = db.prepare(`
      INSERT INTO project_memories (
        scope, workspace_hash, stack_tag, source_type, category, title, guidance,
        code_anchors_json, source_evidence_json, status, hit_count, last_hit_ms, created_ms, updated_ms
      ) VALUES ('project_private', ?, '', 'native', 'cmd_pattern', ?, ?, '[]', '{}', 'active', ?, ?, ?, ?)
    `);
    const trigStmt = db.prepare(
      'INSERT INTO memory_triggers (memory_id, kind, value, evidence_json, created_ms) VALUES (?, ?, ?, ?, ?)'
    );
    const insertWithTriggers = (title, guidance, globs, errors, keywords, hits, hitMs) => {
      const res = stmt.run(wsHash, title, guidance, hits, hitMs, hitMs, hitMs);
      const memId = Number(res.lastInsertRowid);
      for (const g of globs) trigStmt.run(memId, 'path', g, '{}', now);
      for (const e of errors) trigStmt.run(memId, 'fingerprint', e, '{}', now);
      for (const k of keywords) trigStmt.run(memId, 'keyword', k, '{}', now);
    };

    // 80 条高优先级小记忆（last_hit_ms 较新）
    for (let i = 0; i < 80; i++) {
      const hitMs = now - i * 100;
      insertWithTriggers(`high-small-${String(i).padStart(2, '0')}`, `g-${i}`, ['src/a.mjs'], [], ['k1'], 10, hitMs);
    }

    // 20 条低优先级大记忆（last_hit_ms 较旧，每条约 6.5KB，总输入 > 120KB）
    const bigGlobs = Array.from({ length: 20 }, (_, j) => `packages/deep-service-${j}/` + 'segment-'.repeat(30) + '*.ts');
    const bigErrors = Array.from({ length: 10 }, (_, j) => `err-${j}-${'f'.repeat(48)}`);
    const bigKeywords = Array.from({ length: 10 }, (_, j) => `kw-${j}-${'k'.repeat(48)}`);
    for (let i = 0; i < 20; i++) {
      const hitMs = now - 100_000 - i * 100;
      insertWithTriggers(`low-large-${String(i).padStart(2, '0')}`, '低优先级大条目正文摘要', bigGlobs, bigErrors, bigKeywords, 1, hitMs);
    }
    db.exec('COMMIT;');
  } finally {
    db.close();
  }

  const rebuilt = rebuildMemoryIndex(wsHash, { dataDir, now });
  const indexPath = getMemoryIndexPath(wsHash, dataDir);
  const indexRaw = readFileSync(indexPath);

  assert.ok(rebuilt.entries.length >= 80, `应至少保留全部 80 条高优小记忆，实际保留 ${rebuilt.entries.length}`);
  assert.ok(
    Buffer.byteLength(indexRaw) <= MAX_MEMORY_INDEX_BYTES,
    `索引文件字节 ${Buffer.byteLength(indexRaw)} 不得超过 ${MAX_MEMORY_INDEX_BYTES}`
  );
  for (let i = 0; i < 80; i++) {
    assert.equal(rebuilt.entries[i].title, `high-small-${String(i).padStart(2, '0')}`);
  }
});

test('evolution-store: workspace-meta 持久化映射（拒绝 BOM）与 listProjectMemories excludeArchived 过滤', () => {
  const dataDir = makeTempDataDir('tg-evo-meta-');
  const now = Date.parse('2026-12-11T09:00:00Z');

  assert.equal(
    recordWorkspaceMeta('ws-alpha-hash', {
      workspaceRoot: '/work/project-alpha',
      dataDir,
      now: now - 1000
    }),
    true
  );
  assert.equal(
    recordWorkspaceMeta('ws-beta-hash', {
      workspaceRoot: '/work/project-beta',
      name: 'BetaCustom',
      dataDir,
      now
    }),
    true
  );

  const metaAlpha = readWorkspaceMeta('ws-alpha-hash', { dataDir });
  assert.equal(metaAlpha?.name, 'project-alpha');
  assert.equal(metaAlpha?.workspaceRoot, '/work/project-alpha');

  // 含 UTF-8 BOM 的 meta 文件须严格拒绝
  const bomMetaPath = getWorkspaceMetaPath('ws-bom-hash', dataDir);
  mkdirSync(dirname(bomMetaPath), { recursive: true });
  writeFileSync(
    bomMetaPath,
    Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify({ workspaceHash: 'ws-bom-hash', workspaceRoot: '/work/bom', name: 'BomProj' }), 'utf8')
    ])
  );
  assert.equal(readWorkspaceMeta('ws-bom-hash', { dataDir }), null);

  const listed = listRecordedWorkspaceMetas({ dataDir });
  assert.deepEqual(
    listed.map((m) => [m.workspaceHash, m.name]),
    [
      ['ws-beta-hash', 'BetaCustom'],
      ['ws-alpha-hash', 'project-alpha']
    ]
  );

  upsertProjectMemory(
    { workspaceHash: 'ws-alpha-hash', scope: 'project_private', title: 'mem-active', guidance: 'g1', status: 'active' },
    { dataDir, now }
  );
  upsertProjectMemory(
    { workspaceHash: 'ws-alpha-hash', scope: 'project_private', title: 'mem-stale', guidance: 'g2', status: 'stale' },
    { dataDir, now }
  );
  upsertProjectMemory(
    { workspaceHash: 'ws-alpha-hash', scope: 'project_private', title: 'mem-archived', guidance: 'g3', status: 'archived' },
    { dataDir, now }
  );

  const nonArchived = listProjectMemories({ dataDir, excludeArchived: true });
  assert.deepEqual(nonArchived.map((m) => m.title).sort(), ['mem-active', 'mem-stale']);

  // 显式指定 status='archived' 时覆盖 excludeArchived
  const onlyArchived = listProjectMemories({ dataDir, status: 'archived', excludeArchived: true });
  assert.deepEqual(onlyArchived.map((m) => m.title), ['mem-archived']);

  // 相对路径必须被拒绝，严禁污染 observedWorkspaces
  assert.equal(recordWorkspaceMeta('ws-rel-hash', { workspaceRoot: '.', dataDir, now }), false);
  assert.equal(readWorkspaceMeta('ws-rel-hash', { dataDir }), null);

  // 同进程写入缓存命中前提下，若磁盘文件被外部破坏为带 BOM，再次 recordWorkspaceMeta 须自动覆写自愈
  const alphaPath = getWorkspaceMetaPath('ws-alpha-hash', dataDir);
  writeFileSync(alphaPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{corrupted', 'utf8')]));
  assert.equal(readWorkspaceMeta('ws-alpha-hash', { dataDir }), null);
  assert.equal(
    recordWorkspaceMeta('ws-alpha-hash', { workspaceRoot: '/work/project-alpha', dataDir, now: now + 5000 }),
    true
  );
  assert.equal(readWorkspaceMeta('ws-alpha-hash', { dataDir })?.name, 'project-alpha');
});
