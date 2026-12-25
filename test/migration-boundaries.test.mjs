/**
 * 天工（TianGong）迁移与归位边界回归测试
 * - 仓库文件迁移：遗留冲突时不再每次重跑迁移、迁移记录合并累积并保留「已读」；中途某个文件失败时已移走的原被忽略文件立即写入排除
 * - 仓库文件迁移（W1 验收第 2 轮）：.claude 或 .tiangong 是指向仓库外的目录联接时整体跳过、不越界移动；.git/info/exclude 写不进时
 *   记为待补写并在下一轮补上；用户手工处理冲突后迁移记录随之更新；因出错跳过的文件 10 分钟后重试
 * - evolution.db：标记在而新库缺失时重新迁移（不悄悄改用空库）；新库不是迁移得到的库时不归位；改名后标记写入失败时归位补写标记；
 *   迁移失败退回旧库时不在原地升级旧库、不执行产品迁移
 * - 未证实项核查：迁移中途崩溃的临时副本被清理；归位前合并旧库 WAL；迁移后旧版进程写进旧库的线索并入新库；归位后旧版进程
 *   重建的旧库里线索之外的行记 diverged
 * - 全部为合成数据，使用独立临时目录（目录联接在 Windows 上不需要管理员权限）
 */

import './helpers/isolate-tiangong-home.mjs';
process.env.TIANGONG_TEST_SQLITE_SYNC = 'NORMAL';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { relocateTiangongData } from '../src/core/data-relocation.mjs';
import {
  getHomeEvolutionDbPath,
  getLegacyEvolutionDbPath,
  getLegacyMigrationMarkerPath,
  migrateLegacyEvolutionDb,
  readLegacyMigrationMarker,
  resetEvolutionDbLocationCache,
  resolveEvolutionDbLocation
} from '../src/core/evolution-db-location.mjs';
import { listProjectMemories, openEvolutionDb } from '../src/core/evolution-store.mjs';
import { acknowledgeRepoMigration, getMigrationStatusPath, readMigrationStatus } from '../src/core/migration-status.mjs';
import { runProductMigration } from '../src/core/product-migration.mjs';
import { addProjectClaudeMdReference } from '../src/core/project-rule-hints.mjs';
import {
  ensureRepoTiangongMigrated,
  migrateRepoTiangongFiles,
  reconcileRepoMigrationRecords,
  resetRepoMigrationCheckCache
} from '../src/core/repo-tiangong.mjs';
import { resolveTiangongHomeForData } from '../src/core/tiangong-home.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import { spyFsPaths } from './helpers/fs-spy.mjs';

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
const simulated = (code) => Object.assign(new Error(`${code}: simulated`), { code });

function seedLegacyDb(dataDir, { memories = 3, signals = 2, inbox = 1 } = {}) {
  const p = getLegacyEvolutionDbPath({ dataDir });
  mkdirSync(join(p, '..'), { recursive: true });
  const db = new DatabaseSync(p);
  db.exec(`
    CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE friction_signals (id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT NOT NULL UNIQUE, ts INTEGER NOT NULL,
      workspace_hash TEXT NOT NULL DEFAULT '', conversation_id TEXT NOT NULL DEFAULT '', signal_type TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '', fingerprint TEXT NOT NULL DEFAULT '', payload_json TEXT NOT NULL DEFAULT '{}', processed INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE project_memories (id INTEGER PRIMARY KEY AUTOINCREMENT, scope TEXT NOT NULL, workspace_hash TEXT NOT NULL DEFAULT '',
      stack_tag TEXT NOT NULL DEFAULT '', source_type TEXT NOT NULL, category TEXT NOT NULL, title TEXT NOT NULL, guidance TEXT NOT NULL,
      path_globs_json TEXT NOT NULL DEFAULT '[]', error_signatures_json TEXT NOT NULL DEFAULT '[]', keywords_json TEXT NOT NULL DEFAULT '[]',
      code_anchors_json TEXT NOT NULL DEFAULT '[]', source_evidence_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'active',
      hit_count INTEGER NOT NULL DEFAULT 0, last_hit_ms INTEGER, created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL);
    CREATE UNIQUE INDEX uq_mem ON project_memories(workspace_hash, scope, title);
    CREATE TABLE evolution_inbox (id INTEGER PRIMARY KEY AUTOINCREMENT, created_ms INTEGER NOT NULL, workspace_hash TEXT NOT NULL DEFAULT '',
      target_kind TEXT NOT NULL, title TEXT NOT NULL, rationale TEXT NOT NULL, evidence_json TEXT NOT NULL DEFAULT '{}',
      draft_payload_json TEXT NOT NULL, dedupe_key TEXT NOT NULL, estimated_token_tax INTEGER, status TEXT NOT NULL DEFAULT 'pending', decided_ms INTEGER);
    INSERT INTO schema_meta (key, value) VALUES ('schema_version', '1');
  `);
  const insMem = db.prepare(`INSERT INTO project_memories (scope, workspace_hash, source_type, category, title, guidance, keywords_json, created_ms, updated_ms)
    VALUES ('global', '', 'native', 'lesson', ?, ?, '["kw"]', 1700000000000, 1700000000000)`);
  for (let i = 1; i <= memories; i += 1) insMem.run(`经验 ${i}`, `第 ${i} 条经验正文`);
  const insSig = db.prepare("INSERT INTO friction_signals (uid, ts, signal_type, target) VALUES (?, ?, 'cmd_fail', 'npm test')");
  for (let i = 1; i <= signals; i += 1) insSig.run(`legacy-${i}`, i);
  for (let i = 1; i <= inbox; i += 1) {
    db.prepare("INSERT INTO evolution_inbox (created_ms, target_kind, title, rationale, draft_payload_json, dedupe_key) VALUES (1, 'memory_global', ?, '理由', '{}', ?)").run(`提案 ${i}`, `k${i}`);
  }
  db.close();
  return p;
}

function countRows(dbPath, table) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c);
  } finally {
    db.close();
  }
}

// =============================================================================
// 仓库文件迁移
// =============================================================================

test('仓库迁移遗留冲突时：检查戳没变就不再重跑迁移；重跑时迁移记录合并累积，没有新变化保留「已读」', () => {
  const base = makeTempDir('tg-mig-conflict-');
  const root = join(base, 'repo');
  mkdirSync(join(root, '.claude'), { recursive: true });
  mkdirSync(join(root, '.tiangong'), { recursive: true });
  git(root, ['init', '-q']);
  writeFileSync(join(root, '.claude', 'design-system.md'), '# old\n', 'utf8');
  writeFileSync(join(root, '.tiangong', 'design-system.md'), '# new\n', 'utf8');
  writeFileSync(join(root, '.claude', 'execution-board.md'), '# board\n', 'utf8');
  const hash = workspaceHash(root);
  const home = resolveTiangongHomeForData(join(base, 'pd'));

  const first = ensureRepoTiangongMigrated(root, { tiangongHome: home });
  assert.equal(first.state, 'partial');
  assert.equal(first.moved.length, 1, '没有冲突的执行板移走');
  acknowledgeRepoMigration(hash, home, { now: 123 });
  const statusAfterAck = readMigrationStatus(home).repos[hash];
  assert.equal(statusAfterAck.acknowledgedAt, 123);

  // 新的钩子进程：进程内缓存为空，按天工目录里的检查戳判断，不再重跑迁移
  resetRepoMigrationCheckCache();
  const again = ensureRepoTiangongMigrated(root, { tiangongHome: home });
  assert.equal(again.state, 'nothing');
  assert.equal(again.unchanged, true, '检查戳没变，不重跑迁移');
  assert.deepEqual(readMigrationStatus(home).repos[hash], statusAfterAck, '迁移记录与「已读」原样保留');

  // 强制重跑一次（候选只剩冲突）：首次的已移动记录不被冲掉，没有新变化保留「已读」
  migrateRepoTiangongFiles(root, { tiangongHome: home });
  const merged = readMigrationStatus(home).repos[hash];
  assert.deepEqual(merged.moved.map((m) => m.to), ['.tiangong/execution-board.md']);
  assert.equal(merged.acknowledgedAt, 123);

  // 用户处理了冲突（删掉旧文件）：检查时把已解决的冲突从迁移记录移除，状态改为 migrated，已移动与「已读」保留
  rmSync(join(root, '.claude', 'design-system.md'));
  resetRepoMigrationCheckCache();
  const resolved = ensureRepoTiangongMigrated(root, { tiangongHome: home });
  assert.equal(resolved.ok, true);
  const record = readMigrationStatus(home).repos[hash];
  assert.deepEqual(record.conflicts, [], '已解决的冲突从记录移除，面板不再提示');
  assert.equal(record.state, 'migrated');
  assert.deepEqual(record.moved.map((m) => m.to), ['.tiangong/execution-board.md'], '首次的已移动记录保留');
  assert.equal(record.acknowledgedAt, 123, '只是遗留项减少，不清掉「已读」');
  assert.equal(readFileSync(join(root, '.tiangong', 'design-system.md'), 'utf8'), '# new\n', '仓库里保留的那份不动');
});

test('仓库迁移中途某个文件改名失败：记为跳过并继续，已移走的原被忽略文件立即写入排除；重试补齐剩余文件', () => {
  const base = makeTempDir('tg-mig-partial-');
  const root = join(base, 'repo');
  mkdirSync(join(root, '.claude'), { recursive: true });
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 't@example.invalid']);
  git(root, ['config', 'user.name', 't']);
  writeFileSync(join(root, '.gitignore'), '.claude/swarm-blueprint.json\n.claude/execution-board.md\n', 'utf8');
  writeFileSync(join(root, '.claude', 'swarm-blueprint.json'), '{"version":1}\n', 'utf8');
  writeFileSync(join(root, '.claude', 'execution-board.md'), '# board\n', 'utf8');
  git(root, ['add', '.gitignore']);
  git(root, ['commit', '-q', '-m', 'init']);
  const home = resolveTiangongHomeForData(join(base, 'pd'));

  const spy = spyFsPaths([join(root, '.claude', 'execution-board.md')], { throwFor: (fn) => (fn === 'renameSync' ? simulated('EBUSY') : null) });
  let first;
  try {
    first = migrateRepoTiangongFiles(root, { tiangongHome: home });
  } finally {
    spy.restore();
  }
  assert.equal(first.ok, true);
  assert.equal(first.state, 'partial');
  assert.deepEqual(first.moved.map((m) => m.to), ['.tiangong/swarm-blueprint.json']);
  assert.equal(first.skipped[0].reason, 'error');
  const porcelain = git(root, ['status', '--porcelain', '-uall']);
  assert.equal(porcelain.includes('.tiangong/swarm-blueprint.json'), false, '已移走的原被忽略文件保持忽略');

  const retry = migrateRepoTiangongFiles(root, { tiangongHome: home });
  assert.deepEqual(retry.moved.map((m) => m.to), ['.tiangong/execution-board.md']);
  assert.equal(git(root, ['status', '--porcelain', '-uall']).trim(), '', '两个文件都保持忽略');
  const status = readMigrationStatus(home).repos[workspaceHash(root)];
  assert.deepEqual(status.moved.map((m) => m.to).sort(), ['.tiangong/execution-board.md', '.tiangong/swarm-blueprint.json']);
});

// =============================================================================
// 仓库文件迁移：越界、排除待补写、遗留项复核（W1 验收第 2 轮）
// =============================================================================

function initCommittedRepo(root, gitignore) {
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 't@example.invalid']);
  git(root, ['config', 'user.name', 't']);
  if (gitignore) {
    writeFileSync(join(root, '.gitignore'), gitignore, 'utf8');
    git(root, ['add', '.gitignore']);
    git(root, ['commit', '-q', '-m', 'init']);
  }
}

test('W1R2-10 仓库 .claude 是指向仓库外目录的目录联接：整体跳过，仓库外文件不移动不删除、不建 .tiangong，记录跳过原因；换成普通目录后照常迁移', () => {
  const base = makeTempDir('tg-mig-claudelink-');
  const shared = join(base, 'shared-claude');
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, 'tiangong.json'), '{"stackTags":["shared"]}\n', 'utf8');
  writeFileSync(join(shared, 'execution-board.md'), '# 共享执行板\n', 'utf8');
  const root = join(base, 'repo');
  initCommittedRepo(root);
  symlinkSync(shared, join(root, '.claude'), 'junction');
  const home = join(base, 'home');
  const hash = workspaceHash(root);
  const sharedListing = () => readdirSync(shared).sort();

  const first = ensureRepoTiangongMigrated(root, { tiangongHome: home });
  assert.equal(first.state, 'skipped');
  assert.deepEqual(first.moved, []);
  assert.deepEqual(first.skipped.map((s) => [s.from, s.reason]), [['.claude', 'claude_dir_link']]);
  assert.deepEqual(sharedListing(), ['execution-board.md', 'tiangong.json'], '仓库外共享目录里的文件原样保留');
  assert.equal(readFileSync(join(shared, 'tiangong.json'), 'utf8'), '{"stackTags":["shared"]}\n');
  assert.equal(existsSync(join(root, '.tiangong')), false, '不在仓库里建 .tiangong，也不在共享目录建迁移锁');
  assert.equal(lstatSync(join(root, '.claude')).isSymbolicLink(), true, '链接本身不动');
  const rec = readMigrationStatus(home).repos[hash];
  assert.equal(rec.state, 'skipped');
  assert.deepEqual(rec.skipped.map((s) => s.reason), ['claude_dir_link'], '跳过原因记入迁移记录供面板提示');
  assert.deepEqual(rec.moved, []);

  // 新的钩子进程：检查戳没变，不重跑、不重写记录
  const statusPath = getMigrationStatusPath(home);
  const mtime = statSync(statusPath).mtimeMs;
  resetRepoMigrationCheckCache();
  assert.equal(ensureRepoTiangongMigrated(root, { tiangongHome: home }).state, 'nothing');
  assert.equal(statSync(statusPath).mtimeMs, mtime);

  // 直接调用迁移同样整体跳过
  assert.equal(migrateRepoTiangongFiles(root, { tiangongHome: home }).state, 'skipped');
  assert.deepEqual(sharedListing(), ['execution-board.md', 'tiangong.json']);

  // 用户把链接换成仓库里的普通目录：照常迁移，跳过项随之移除
  rmSync(join(root, '.claude'));
  mkdirSync(join(root, '.claude'));
  writeFileSync(join(root, '.claude', 'execution-board.md'), '# 本仓库执行板\n', 'utf8');
  resetRepoMigrationCheckCache();
  const after = ensureRepoTiangongMigrated(root, { tiangongHome: home });
  assert.equal(after.state, 'migrated');
  assert.equal(readFileSync(join(root, '.tiangong', 'execution-board.md'), 'utf8'), '# 本仓库执行板\n');
  const rec2 = readMigrationStatus(home).repos[hash];
  assert.equal(rec2.state, 'migrated');
  assert.deepEqual(rec2.skipped, []);
  assert.deepEqual(sharedListing(), ['execution-board.md', 'tiangong.json'], '共享目录始终未动');
});

test('W1R2-10 仓库 .tiangong 是指向仓库外目录的目录联接：整体跳过，不把仓库里的天工文件移出仓库', () => {
  const base = makeTempDir('tg-mig-tglink-');
  const outside = join(base, 'outside-tiangong');
  mkdirSync(outside, { recursive: true });
  const root = join(base, 'repo');
  initCommittedRepo(root);
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', 'execution-board.md'), '# 执行板\n', 'utf8');
  symlinkSync(outside, join(root, '.tiangong'), 'junction');
  const home = join(base, 'home');

  const res = ensureRepoTiangongMigrated(root, { tiangongHome: home });
  assert.equal(res.state, 'skipped');
  assert.deepEqual(res.skipped.map((s) => [s.from, s.reason]), [['.tiangong', 'tiangong_dir_link']]);
  assert.equal(readFileSync(join(root, '.claude', 'execution-board.md'), 'utf8'), '# 执行板\n', '仓库里的文件留在原处');
  assert.deepEqual(readdirSync(outside), [], '仓库外目录里没有多出文件，也没有迁移锁');
  assert.equal(readMigrationStatus(home).repos[workspaceHash(root)].skipped[0].reason, 'tiangong_dir_link');
});

test('W1R2-10 .claude 里的天工文件本身是链接（目录联接）：跳过且不动链接与链接目标，其余文件照常迁移', () => {
  const base = makeTempDir('tg-mig-filelink-');
  const outsideDir = join(base, 'outside-policy');
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(join(outsideDir, 'keep.txt'), 'x', 'utf8');
  const root = join(base, 'repo');
  initCommittedRepo(root);
  mkdirSync(join(root, '.claude'), { recursive: true });
  symlinkSync(outsideDir, join(root, '.claude', 'tiangong.json'), 'junction');
  writeFileSync(join(root, '.claude', 'execution-board.md'), '# 执行板\n', 'utf8');
  const home = join(base, 'home');

  const res = migrateRepoTiangongFiles(root, { tiangongHome: home });
  assert.equal(res.state, 'partial');
  assert.deepEqual(res.moved.map((m) => m.to), ['.tiangong/execution-board.md']);
  assert.deepEqual(res.skipped.map((s) => [s.from, s.reason]), [['.claude/tiangong.json', 'symlink']]);
  assert.equal(lstatSync(join(root, '.claude', 'tiangong.json')).isSymbolicLink(), true, '链接留在原处');
  assert.deepEqual(readdirSync(outsideDir), ['keep.txt'], '链接目标不动');
  assert.equal(existsSync(join(root, '.tiangong', 'policy.json')), false);
});

test('W1R2-28 .git/info/exclude 写不进：迁移记录如实标出该文件当前没有被忽略；下一轮（.claude 已移空删掉）补写后恢复忽略并更新记录', () => {
  const base = makeTempDir('tg-mig-exclude-');
  const root = join(base, 'repo');
  initCommittedRepo(root, '.claude/execution-board.md\n');
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', 'execution-board.md'), '# board\n', 'utf8');
  const home = join(base, 'home');
  const hash = workspaceHash(root);
  const exclude = join(root, '.git', 'info', 'exclude');

  const spy = spyFsPaths([exclude], { throwFor: (fn) => (/^(appendFileSync|writeFileSync|openSync)$/.test(fn) ? simulated('EBUSY') : null) });
  let first;
  try {
    first = ensureRepoTiangongMigrated(root, { tiangongHome: home });
  } finally {
    spy.restore();
  }
  assert.deepEqual(first.moved, [], '无法排除时不再让原件进入未跟踪清单');
  assert.equal(readFileSync(join(root, '.claude', 'execution-board.md'), 'utf8'), '# board\n');
  assert.equal(git(root, ['status', '--porcelain', '-uall']).trim(), '');
  assert.deepEqual(first.excluded, []);
  assert.deepEqual(first.excludePending, ['.tiangong/execution-board.md'], '写不进的排除记为待补写');
  assert.equal(first.state, 'partial');
  // 还原旧版本在排除写入前就已移动的现场，保留既有断点恢复覆盖。
  renameSync(join(root, '.claude', 'execution-board.md'), join(root, '.tiangong', 'execution-board.md'));
  rmSync(join(root, '.claude'), { recursive: true });
  assert.match(git(root, ['status', '--porcelain', '-uall']), /\?\? \.tiangong\/execution-board\.md/, '此时该文件确实没有被忽略');
  const rec = readMigrationStatus(home).repos[hash];
  assert.equal(rec.state, 'partial');
  assert.deepEqual(rec.excludePending, ['.tiangong/execution-board.md'], '记录如实标出当前没有被忽略的文件');
  assert.deepEqual(rec.excluded, []);
  assert.equal(rec.needsCommit, false, '原被忽略的文件不该提交');
  assert.equal(existsSync(join(root, '.claude')), false, '.claude 已移空删掉');

  // 新的钩子进程：.claude 已不存在，照样补写排除
  resetRepoMigrationCheckCache();
  assert.equal(ensureRepoTiangongMigrated(root, { tiangongHome: home }).state, 'nothing');
  assert.equal(git(root, ['status', '--porcelain', '-uall']).trim(), '', '补写后恢复忽略');
  const rec2 = readMigrationStatus(home).repos[hash];
  assert.equal(rec2.state, 'migrated');
  assert.equal(rec2.excludePending, undefined);
  assert.deepEqual(rec2.excluded, ['/.tiangong/execution-board.md']);
  assert.equal(existsSync(join(home, 'state', 'repo-migrate-checks.json')), false, '没有待补项后检查状态文件删掉');
});

test('W1R2-28 没再打开该仓库时，面板读取迁移状态前同样补写待补的排除；项目 CLAUDE.md 引用文件写不进排除时如实返回', () => {
  const base = makeTempDir('tg-mig-exclude-panel-');
  const root = join(base, 'repo');
  initCommittedRepo(root, '.claude/swarm-blueprint.json\n');
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', 'swarm-blueprint.json'), '{"boardFile":".claude/execution-board.md"}\n', 'utf8');
  const home = join(base, 'home');
  const exclude = join(root, '.git', 'info', 'exclude');
  const throwFor = (fn) => (/^(appendFileSync|writeFileSync|openSync)$/.test(fn) ? simulated('EPERM') : null);
  let spy = spyFsPaths([exclude], { throwFor });
  try {
    assert.deepEqual(migrateRepoTiangongFiles(root, { tiangongHome: home }).excludePending, ['.tiangong/swarm-blueprint.json']);
  } finally {
    spy.restore();
  }
  assert.equal(reconcileRepoMigrationRecords(home).changed > 0, true);
  assert.equal(readMigrationStatus(home).repos[workspaceHash(root)].excludePending, undefined);
  assert.equal(ensureRepoTiangongMigrated(root, { tiangongHome: home }).moved.length, 1);
  assert.equal(git(root, ['status', '--porcelain', '-uall']).trim(), '');
  const rec = readMigrationStatus(home).repos[workspaceHash(root)];
  assert.equal(rec.state, 'migrated');
  assert.equal(rec.excludePending, undefined);

  // 同类落点：面板「加引用」写的 .agents/AGENTS.md 写不进排除时不当作已忽略
  writeFileSync(join(root, 'CLAUDE.md'), '# 项目约定\n', 'utf8');
  spy = spyFsPaths([exclude], { throwFor });
  let added;
  try {
    added = addProjectClaudeMdReference(root, { appDataDir: join(base, 'antigravity') });
  } finally {
    spy.restore();
  }
  assert.equal(added.ok, true);
  assert.equal(added.excludeFailed, true);
  assert.match(added.excludeMessage, /当前没有被 Git 忽略/);
  assert.match(git(root, ['status', '--porcelain', '-uall']), /\.agents\/AGENTS\.md/);
});

test('W1R2-29 用户删掉整个 .claude 或处理冲突后没再打开仓库：检查与面板读取状态时都把已解决的冲突从记录移除，状态改为 migrated', () => {
  const base = makeTempDir('tg-mig-resolved-');
  const home = join(base, 'home');
  const makeConflictRepo = (name) => {
    const root = join(base, name);
    initCommittedRepo(root);
    mkdirSync(join(root, '.claude'), { recursive: true });
    mkdirSync(join(root, '.tiangong'), { recursive: true });
    writeFileSync(join(root, '.claude', 'design-system.md'), '# old\n', 'utf8');
    writeFileSync(join(root, '.tiangong', 'design-system.md'), '# new\n', 'utf8');
    assert.equal(ensureRepoTiangongMigrated(root, { tiangongHome: home }).state, 'partial');
    return { root, hash: workspaceHash(root) };
  };
  const a = makeConflictRepo('repo-a');
  const b = makeConflictRepo('repo-b');

  // A：用户删掉整个 .claude 目录，下一个钩子进程检查时更新记录
  rmSync(join(a.root, '.claude'), { recursive: true, force: true });
  resetRepoMigrationCheckCache();
  ensureRepoTiangongMigrated(a.root, { tiangongHome: home });
  const recA = readMigrationStatus(home).repos[a.hash];
  assert.deepEqual(recA.conflicts, []);
  assert.equal(recA.state, 'migrated');

  // B：删掉冲突旧文件后没再打开仓库，面板读取迁移状态前复核
  rmSync(join(b.root, '.claude', 'design-system.md'));
  assert.equal(readMigrationStatus(home).repos[b.hash].conflicts.length, 1);
  reconcileRepoMigrationRecords(home);
  const recB = readMigrationStatus(home).repos[b.hash];
  assert.deepEqual(recB.conflicts, []);
  assert.equal(recB.state, 'migrated');
  assert.equal(readFileSync(join(b.root, '.tiangong', 'design-system.md'), 'utf8'), '# new\n');
});

test('仓库迁移因出错（被占用）跳过的文件：检查戳没变时 10 分钟后重试补齐；用户删掉该文件则从记录移除', () => {
  const base = makeTempDir('tg-mig-retry-');
  const home = join(base, 'home');
  const t0 = Date.parse('2026-12-13T08:00:00Z');
  const makeBusyRepo = (name, files) => {
    const root = join(base, name);
    initCommittedRepo(root);
    mkdirSync(join(root, '.claude'), { recursive: true });
    for (const f of files) writeFileSync(join(root, '.claude', f), `# ${f}\n`, 'utf8');
    const spy = spyFsPaths(files.map((f) => join(root, '.claude', f)), { throwFor: (fn) => (fn === 'renameSync' ? simulated('EBUSY') : null) });
    try {
      const first = ensureRepoTiangongMigrated(root, { tiangongHome: home, now: t0 });
      assert.deepEqual(first.skipped.map((s) => s.reason), files.map(() => 'error'));
    } finally {
      spy.restore();
    }
    return { root, hash: workspaceHash(root) };
  };

  // 文件没变（检查戳不变）：不到 10 分钟不重跑，到点重试补齐
  const a = makeBusyRepo('repo-a', ['execution-board.md', 'pause-checkpoint.md']);
  resetRepoMigrationCheckCache();
  assert.equal(ensureRepoTiangongMigrated(a.root, { tiangongHome: home, now: t0 + 60_000 }).unchanged, true, '不到重试时间不重跑');
  assert.equal(existsSync(join(a.root, '.claude', 'execution-board.md')), true);
  resetRepoMigrationCheckCache();
  const later = ensureRepoTiangongMigrated(a.root, { tiangongHome: home, now: t0 + 11 * 60_000 });
  assert.deepEqual((later.moved || []).map((m) => m.to).sort(), ['.tiangong/execution-board.md', '.tiangong/pause-checkpoint.md'], '到点重试补齐');
  const recA = readMigrationStatus(home).repos[a.hash];
  assert.deepEqual(recA.skipped, []);
  assert.equal(recA.state, 'migrated');

  // 用户删掉了出错跳过的文件：从记录移除
  const b = makeBusyRepo('repo-b', ['execution-board.md']);
  rmSync(join(b.root, '.claude', 'execution-board.md'));
  resetRepoMigrationCheckCache();
  ensureRepoTiangongMigrated(b.root, { tiangongHome: home, now: t0 + 60_000 });
  const recB = readMigrationStatus(home).repos[b.hash];
  assert.deepEqual(recB.skipped, []);
  assert.equal(recB.state, 'migrated');
});

// =============================================================================
// evolution.db 迁移、归位与回退
// =============================================================================

test('迁移标记在而天工目录里没有新库、旧库还在：重新迁移并记下原因，不悄悄改用空库；新库不是迁移得到的库时不归位', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-mig-fresh-'), 'plugin-data');
  const legacy = seedLegacyDb(dataDir, { memories: 4 });
  assert.equal(migrateLegacyEvolutionDb({ dataDir }).state, 'migrated');
  const homeDb = getHomeEvolutionDbPath({ dataDir });
  assert.ok(readLegacyMigrationMarker({ dataDir }).sequences, '标记记下迁移时的自增序号');
  for (const s of ['', '-wal', '-shm']) rmSync(`${homeDb}${s}`, { force: true });

  const loc = resolveEvolutionDbLocation({ dataDir });
  assert.equal(loc.state, 'remigrated');
  assert.equal(countRows(homeDb, 'project_memories'), 4, '新库从旧库重新迁出，数据不丢');
  const status = readMigrationStatus(resolveTiangongHomeForData(dataDir)).evolutionDb;
  assert.equal(status.status, 'remigrated');
  assert.equal(status.reason, 'home_db_missing');

  // 天工目录换了位置：原因记为 home_changed
  resetEvolutionDbLocationCache();
  const otherHome = join(makeTempDir('tg-mig-otherhome-'), 'home');
  const moved = resolveEvolutionDbLocation({ dataDir, tiangongHome: otherHome });
  assert.equal(moved.state, 'remigrated');
  assert.equal(readLegacyMigrationMarker({ dataDir }).remigrateReason, 'home_changed');

  // 新库被换成一个新建的空库：序号小于迁移时的序号，旧库不移入备份
  resetEvolutionDbLocationCache();
  for (const s of ['', '-wal', '-shm']) rmSync(`${homeDb}${s}`, { force: true });
  migrateLegacyEvolutionDb({ dataDir });
  const replaced = new DatabaseSync(homeDb);
  replaced.exec("DELETE FROM project_memories; DELETE FROM sqlite_sequence; UPDATE sqlite_sequence SET seq = 0;");
  replaced.close();
  const reloc = relocateTiangongData({ dataDir });
  assert.equal(reloc.report.evolutionDb.state, 'unverified');
  assert.equal(reloc.report.evolutionDb.reason, 'home_db_not_migrated_copy');
  assert.ok(existsSync(legacy), '唯一含数据的旧库留在原地');
});

test('改名就位后迁移标记写入失败：数据归位按新库记下的迁移来源补写标记，再把旧库移入备份', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-mig-marker-'), 'plugin-data');
  seedLegacyDb(dataDir);
  const spy = spyFsPaths([join(dataDir, 'db')], { throwFor: (fn, p) => (fn === 'writeFileSync' && p.includes('migrated.json') ? simulated('EPERM') : null) });
  let res;
  try {
    res = migrateLegacyEvolutionDb({ dataDir });
  } finally {
    spy.restore();
  }
  assert.equal(res.state, 'migrated');
  assert.equal(res.markerMissing, true);
  assert.equal(existsSync(getLegacyMigrationMarkerPath({ dataDir })), false);

  const reloc = relocateTiangongData({ dataDir });
  assert.equal(reloc.report.evolutionDb.state, 'moved', JSON.stringify(reloc.report.evolutionDb));
  const marker = readLegacyMigrationMarker({ dataDir });
  assert.equal(marker.repaired, true, '标记由归位补写');
  assert.ok(marker.backedUpTo);
});

test('迁移失败退回旧库时：不在原地把旧库升级到新库结构，不退役记忆、不执行产品迁移；新库就位后再执行', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-mig-fallback-'), 'plugin-data');
  const legacy = seedLegacyDb(dataDir, { memories: 5 });
  const homeDir = join(getHomeEvolutionDbPath({ dataDir }), '..');
  mkdirSync(homeDir, { recursive: true });
  const spy = spyFsPaths([homeDir], { throwFor: (fn, p) => (fn === 'renameSync' && p.includes('.migrating-') ? simulated('EPERM') : null) });
  let loc;
  try {
    loc = resolveEvolutionDbLocation({ dataDir });
  } finally {
    spy.restore();
  }
  assert.equal(loc.state, 'legacy_fallback');
  const mig = runProductMigration({ dataDir });
  assert.equal(mig.ok, false);
  assert.equal(mig.state, 'deferred');
  assert.throws(() => openEvolutionDb({ dataDir }), (err) => err.code === 'EVOLUTION_DB_DEFERRED');
  assert.deepEqual(listProjectMemories({ dataDir }), []);
  const check = new DatabaseSync(legacy, { readOnly: true });
  assert.equal(String(check.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").get().value), '1', '旧库结构不变');
  assert.ok(check.prepare('PRAGMA table_info(project_memories)').all().some((c) => c.name === 'keywords_json'), '旧库的触发器列还在');
  assert.equal(Number(check.prepare('SELECT COUNT(*) AS c FROM project_memories').get().c), 5);
  check.close();
  assert.equal(existsSync(getHomeEvolutionDbPath({ dataDir })), false);

  resetEvolutionDbLocationCache();
  const after = runProductMigration({ dataDir });
  assert.equal(after.state, 'migrated');
  assert.equal(listProjectMemories({ dataDir }).length, 5);
});

test('未证实项核查：迁移中途崩溃留下的临时副本被清理；归位前合并旧库 WAL；迁移后旧版进程写进旧库的线索并入新库；归位后旧版进程重建的旧库里线索之外的任何行都按新增处理，记 diverged 不归位', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-mig-residue-'), 'plugin-data');
  const legacy = seedLegacyDb(dataDir, { signals: 2 });
  const homeDb = getHomeEvolutionDbPath({ dataDir });
  mkdirSync(join(homeDb, '..'), { recursive: true });
  const stale = `${homeDb}.migrating-99999-deadbeef`;
  writeFileSync(stale, 'stale copy', 'utf8');
  // 同名普通文件不能当作崩溃副本。另用真实、一致的 SQLite 快照和未完成的回滚日志覆盖恢复路径。
  const snapshot = `${homeDb}.migrating-99999-fade0001`;
  const source = new DatabaseSync(legacy, { readOnly: true });
  try {
    source.exec(`VACUUM INTO '${snapshot.replace(/'/g, "''")}'`);
  } finally {
    source.close();
  }
  writeFileSync(`${snapshot}-journal`, '');
  assert.equal(migrateLegacyEvolutionDb({ dataDir }).state, 'migrated');
  assert.equal(existsSync(snapshot), false, '迁移锁内清理与本次快照一致的临时副本');
  assert.equal(existsSync(`${snapshot}-journal`), false);
  assert.equal(readFileSync(stale, 'utf8'), 'stale copy');

  // 迁移后旧版进程（如没停的旧 Sidecar）以 WAL 模式又写了两条线索后退出，-wal 没有合并进主库
  const writer = [
    "const { DatabaseSync } = require('node:sqlite');",
    'const db = new DatabaseSync(process.argv[1]);',
    "db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');",
    "db.exec(\"INSERT INTO friction_signals (uid, ts, signal_type, target) VALUES ('after-1', 10, 'cmd_fail', 'x'), ('after-2', 11, 'cmd_fail', 'y');\");",
    'process.exit(0);'
  ].join('\n');
  execFileSync(process.execPath, ['-e', writer, legacy], { stdio: 'ignore' });
  assert.ok(existsSync(`${legacy}-wal`), '旧库留有未合并的 WAL');
  const reloc = relocateTiangongData({ dataDir });
  assert.equal(reloc.report.evolutionDb.state, 'moved', JSON.stringify(reloc.report.evolutionDb));
  assert.equal(countRows(homeDb, 'friction_signals'), 4, '旧库迁移后的线索并入新库');
  const backupDb = join(reloc.report.evolutionDb.backupDir, 'evolution.db');
  assert.equal(countRows(backupDb, 'friction_signals'), 4, '备份是合并 WAL 后的完整副本');
  assert.deepEqual(readdirSync(join(legacy, '..')).filter((n) => n.startsWith('evolution.db')), ['evolution.db.migrated.json'], '插件数据目录只剩迁移标记');

  // 归位后旧版进程又写：旧库被新建出来（没有迁移时写下的身份记号，序号从 1 开始，不能拿迁移时的序号比较）。
  // 线索照常并入新库；线索之外的表有任何行都按迁移后新增处理，记 diverged、旧库留在原地等人工处理
  const recreated = seedLegacyDb(dataDir, { memories: 0, signals: 1 });
  const db = new DatabaseSync(recreated);
  db.exec("UPDATE friction_signals SET uid = 'recreated-1';");
  db.close();
  const again = relocateTiangongData({ dataDir, now: Date.now() + 60_000 });
  assert.equal(again.report.evolutionDb.state, 'diverged', JSON.stringify(again.report.evolutionDb));
  assert.equal(again.report.evolutionDb.reason, 'legacy_recreated');
  assert.deepEqual(again.report.evolutionDb.tables, ['evolution_inbox']);
  assert.deepEqual(again.report.evolutionDb.rows, { evolution_inbox: 1 });
  assert.equal(countRows(homeDb, 'friction_signals'), 5, '重建旧库里的线索照样并入新库');
  assert.ok(existsSync(recreated), '重建旧库里的提案没有并入新库，旧库留在原地');
  assert.equal(readMigrationStatus(resolveTiangongHomeForData(dataDir)).relocation.evolutionDb.state, 'diverged');

  // 人工处理（移走这个库）之后，旧版进程又重建了一个只写了线索的库：线索并入后移入备份
  for (const s of ['', '-wal', '-shm', '-journal']) rmSync(`${recreated}${s}`, { force: true });
  const signalsOnly = seedLegacyDb(dataDir, { memories: 0, signals: 1, inbox: 0 });
  const d1 = new DatabaseSync(signalsOnly);
  d1.exec("UPDATE friction_signals SET uid = 'recreated-2';");
  d1.close();
  const third = relocateTiangongData({ dataDir, now: Date.now() + 120_000 });
  assert.equal(third.report.evolutionDb.state, 'moved', JSON.stringify(third.report.evolutionDb));
  assert.equal(countRows(homeDb, 'friction_signals'), 6);
  assert.equal(existsSync(signalsOnly), false);
});

test('未证实项核查：归位时主库已移走而 -wal 移不走也删不掉，下一轮只删这个残留，不拆到另一个时间戳的备份目录', () => {
  resetEvolutionDbLocationCache();
  const dataDir = join(makeTempDir('tg-mig-walleft-'), 'plugin-data');
  const legacy = seedLegacyDb(dataDir);
  assert.equal(migrateLegacyEvolutionDb({ dataDir }).state, 'migrated');
  writeFileSync(`${legacy}-wal`, '');
  const spy = spyFsPaths([`${legacy}-wal`], { throwFor: (fn) => (/^(renameSync|copyFileSync|unlinkSync)$/.test(fn) ? simulated('EBUSY') : null) });
  let first;
  try {
    first = relocateTiangongData({ dataDir, now: Date.parse('2026-12-12T08:00:00Z') });
  } finally {
    spy.restore();
  }
  assert.equal(first.report.evolutionDb.state, 'moved', JSON.stringify(first.report.evolutionDb));
  assert.equal(existsSync(legacy), false, '主库已移入备份');
  assert.ok(existsSync(`${legacy}-wal`), '-wal 移不走也删不掉，留在原地');
  const backupsRoot = join(resolveTiangongHomeForData(dataDir), 'backups');
  const stampsBefore = readdirSync(backupsRoot).sort();
  assert.equal(stampsBefore.length, 1);

  const second = relocateTiangongData({ dataDir, now: Date.parse('2026-12-12T09:00:00Z') });
  assert.equal(second.report.evolutionDb.state, 'nothing', JSON.stringify(second.report.evolutionDb));
  assert.equal(existsSync(`${legacy}-wal`), false, '下一轮删掉残留');
  assert.deepEqual(readdirSync(backupsRoot).sort(), stampsBefore, '没有拆出第二个备份目录');
  assert.equal(countRows(join(first.report.evolutionDb.backupDir, 'evolution.db'), 'project_memories'), 3, '备份里的主库完整');
});
