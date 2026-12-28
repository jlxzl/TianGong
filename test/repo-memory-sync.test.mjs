/**
 * 天工（TianGong）仓库共享经验同步（.tiangong/memory.json）与 Windows 路径零碰撞单元测试
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  acquireExclusiveLock,
  listProjectMemories,
  openEvolutionDb,
  readMemoryIndex,
  releaseExclusiveLock
} from '../src/core/evolution-store.mjs';
import { rollbackMemoryRevision } from '../src/core/memory-service.mjs';
import {
  MAX_REPO_MEMORY_FILE_BYTES,
  computeRepoMemoryContentHash,
  getRepoMemorySyncStatePath,
  syncRepoSharedMemories
} from '../src/core/repo-memory-sync.mjs';
import { normalizeWorkspaceRoot, workspaceHash } from '../src/core/workspace-key.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'tg-bridge-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

test.after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =============================================================================
// 1. Windows 路径零碰撞（阻断清单 #3）：15+ 独立目录零碰撞 + 多变体 100% 折叠
// =============================================================================

test('Windows 路径零碰撞：15+ 独立工作区 hash 零碰撞，大小写/斜杠/尾斜杠/worktree/symlink 100% 折叠', () => {
  const root = makeTempDir('tg-ws-collision-');

  // 构造 16 个不同特征的独立目录（含大小写命名、点号、下划线、连字符、中文与空格）
  const dirNames = [
    'alpha-service',
    'beta-service',
    'project.dotted',
    'project_underscore',
    'multi-hyphen-workspace-name',
    'nested/group-a/service-1',
    'nested/group-a/service-2',
    'nested/group-b/service-1',
    '中文项目甲',
    '空格 工作区',
    '中文 与 空格-v2',
    '混合.目录_测试',
    'CaseMixedRepo',
    'another-repo-01',
    'another-repo-02',
    'git-main-repo'
  ];

  const createdDirs = dirNames.map((rel) => {
    const abs = join(root, rel);
    mkdirSync(abs, { recursive: true });
    return abs;
  });

  // 校验 16 个独立工作区 hash 均为 16 位 hex 且零碰撞
  const hashes = createdDirs.map((dir) => workspaceHash(dir));
  for (const h of hashes) {
    assert.match(h, /^[0-9a-f]{16}$/);
  }
  assert.equal(new Set(hashes).size, createdDirs.length, '16 个独立目录必须产生 16 个不同 hash，零碰撞');

  // 在 git-main-repo 初始化真实 Git 仓库并建立 worktree 与目录联接/符号链接
  const mainRepo = createdDirs[createdDirs.length - 1];
  writeFileSync(join(mainRepo, 'README.md'), '# Main Repo\n', 'utf8');
  runGit(mainRepo, ['init']);
  runGit(mainRepo, ['config', 'user.email', 'test@example.invalid']);
  runGit(mainRepo, ['config', 'user.name', 'Test User']);
  runGit(mainRepo, ['add', 'README.md']);
  runGit(mainRepo, ['commit', '-m', 'init']);

  const wt1 = join(root, 'wt-feature-1');
  const wt2 = join(root, 'wt 中文 分支');
  runGit(mainRepo, ['worktree', 'add', '-b', 'feat-1', wt1]);
  runGit(mainRepo, ['worktree', 'add', '-b', 'feat-2', wt2]);

  const linkRepo = join(root, 'junction-to-main');
  symlinkSync(resolve(mainRepo), linkRepo, process.platform === 'win32' ? 'junction' : 'dir');

  const expectedMainNorm = normalizeWorkspaceRoot(mainRepo);
  const expectedMainHash = workspaceHash(mainRepo);

  const variants = [
    mainRepo,
    mainRepo.replace(/\\/g, '/') + '/',
    mainRepo.replace(/\\/g, '/') + '///',
    wt1,
    wt1.replace(/\\/g, '/') + '/',
    wt2,
    join(mainRepo, '.git', 'worktrees', 'wt-feature-1'),
    linkRepo,
    linkRepo.replace(/\\/g, '/') + '/'
  ];

  if (process.platform === 'win32') {
    const upperDrive = mainRepo[0].toUpperCase() + mainRepo.slice(1);
    const upperAll = mainRepo.toUpperCase();
    const lowerAll = mainRepo.toLowerCase();
    variants.push(mainRepo.replace(/\//g, '\\') + '\\', upperDrive, upperAll, lowerAll);
  }

  for (const v of variants) {
    assert.equal(normalizeWorkspaceRoot(v), expectedMainNorm, `变体路径应规范化为主仓根：${v}`);
    assert.equal(workspaceHash(v), expectedMainHash, `变体路径应折叠为同一 hash：${v}`);
  }

  // 非 worktree 的独立子目录不可误折叠到 mainRepo
  const independentChinese = join(root, '中文项目甲');
  assert.notEqual(workspaceHash(independentChinese), expectedMainHash);
  // 清理 worktree 引用以便 tempDir 顺利删除
  runGit(mainRepo, ['worktree', 'remove', '--force', wt1]);
  runGit(mainRepo, ['worktree', 'remove', '--force', wt2]);
});

// =============================================================================
// 2. 仓库共享经验增量同步（BOM 拒绝、未变零写库、锁不推进状态、原文件零改写）
// =============================================================================

test('syncRepoSharedMemories: 仓库共享经验同步、审查清单与 CLAUDE.md 不同步、BOM 与超限拒绝、增量跳过与独占锁保护', async () => {
  const base = makeTempDir('tg-sync-full-');
  const dataDir = join(base, 'plugin-data');
  const ws = join(base, 'demo-workspace');
  mkdirSync(join(ws, 'docs'), { recursive: true });
  mkdirSync(join(ws, '.tiangong'), { recursive: true });

  // 项目 CLAUDE.md 与审查清单：规则不是记忆，不同步
  const claudeMdFile = join(ws, 'CLAUDE.md');
  writeFileSync(claudeMdFile, '# 仓库级约定\n\n所有配置文件保持 UTF-8 无 BOM。\n', 'utf8');
  const tgChecklist = join(ws, '.tiangong', 'review-checklist.md');
  writeFileSync(tgChecklist, '- **清单条目三**：检查 `.tiangong/policy.json` 白名单。\n', 'utf8');

  const mirrorFile = join(ws, '.tiangong', 'memory.json');
  writeFileSync(mirrorFile, JSON.stringify({
    version: 1,
    entries: [{
      category: 'cmd_pattern',
      title: '共享镜像规则',
      guidance: '运行单测请使用 node --test',
      why: '仓库统一用内置测试运行器',
      howToApply: '运行或新增单测时',
      memoryType: 'lesson',
      pathGlobs: ['test/**'],
      keywords: ['node --test']
    }]
  }), 'utf8');

  const tracked = [claudeMdFile, tgChecklist, mirrorFile].map((p) => ({ path: p, mtimeMs: statSync(p).mtimeMs, bytes: readFileSync(p) }));

  // 1) 首次全量同步
  const upserts = [];
  let rebuildCalls = 0;
  const r1 = await syncRepoSharedMemories(ws, {
    dataDir,
    stackTags: ['nodejs'],
    now: 1700000000000,
    upsertMemory: (mem) => {
      upserts.push(mem);
      return { skipped: false };
    },
    rebuildIndex: (wsHashArg, opts) => {
      rebuildCalls += 1;
      assert.equal(wsHashArg, workspaceHash(ws));
      assert.deepEqual(opts.stackTags, ['nodejs']);
    }
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.scannedFiles, 1, '只扫描 .tiangong/memory.json');
  assert.equal(r1.upsertedCount, 1);
  assert.equal(rebuildCalls, 1);
  assert.equal(upserts[0].title, '共享镜像规则');
  assert.equal(upserts[0].scope, 'project_shared');
  assert.equal(upserts[0].sourceType, 'native');
  assert.equal(upserts[0].why, '仓库统一用内置测试运行器');
  assert.equal(upserts.some((m) => m.title === '仓库级约定' || m.title.startsWith('清单条目')), false);

  const statePath = getRepoMemorySyncStatePath(r1.workspaceHash, dataDir);
  const stateBuf = readFileSync(statePath);
  assert.equal(stateBuf[0] === 0xef && stateBuf[1] === 0xbb && stateBuf[2] === 0xbf, false, '同步状态禁止带 BOM');
  for (const snap of tracked) {
    assert.equal(statSync(snap.path).mtimeMs, snap.mtimeMs, `原文件 mtime 不得变化：${snap.path}`);
    assert.deepEqual(readFileSync(snap.path), snap.bytes);
  }

  // 2) 未变：零写库、零重建
  const upserts2 = [];
  const r2 = await syncRepoSharedMemories(ws, {
    dataDir,
    upsertMemory: (mem) => { upserts2.push(mem); return { skipped: false }; },
    rebuildIndex: () => { throw new Error('未变时不应重建'); }
  });
  assert.equal(r2.upsertedCount, 0);
  assert.equal(upserts2.length, 0);

  // 3) 只改 mtime、内容哈希不变：仍不写库
  const futureDate = new Date(Date.now() + 60_000);
  utimesSync(mirrorFile, futureDate, futureDate);
  const rTouch = await syncRepoSharedMemories(ws, {
    dataDir,
    upsertMemory: () => { throw new Error('内容未变不应写库'); }
  });
  assert.equal(rTouch.upsertedCount, 0);

  // 4) 修改后遇 CLI 独占锁：不推进状态
  writeFileSync(mirrorFile, JSON.stringify({ version: 1, entries: [{ title: '共享镜像规则', guidance: '改用 npm test 跑全量' }] }), 'utf8');
  const stateBeforeLock = readFileSync(statePath, 'utf8');
  const rLocked = await syncRepoSharedMemories(ws, {
    dataDir,
    upsertMemory: () => ({ skipped: true, reason: 'exclusive_lock' }),
    rebuildIndex: () => { throw new Error('锁跳过时不应重建索引'); }
  });
  assert.equal(rLocked.skippedLocked, true);
  assert.equal(readFileSync(statePath, 'utf8'), stateBeforeLock, '遇独占锁时不得推进同步状态');

  // 5) 锁释放后重试
  const upsertsUnlock = [];
  const rUnlocked = await syncRepoSharedMemories(ws, {
    dataDir,
    upsertMemory: (mem) => { upsertsUnlock.push(mem); return { skipped: false }; },
    rebuildIndex: () => {}
  });
  assert.equal(rUnlocked.upsertedCount, 1);
  assert.ok(upsertsUnlock[0].guidance.includes('npm test'));

  // 6) 索引重建失败：不推进状态
  writeFileSync(mirrorFile, JSON.stringify({ version: 1, entries: [{ title: '共享镜像规则', guidance: '第三版正文' }] }), 'utf8');
  const stateBeforeRebuildErr = readFileSync(statePath, 'utf8');
  const rRebuildErr = await syncRepoSharedMemories(ws, {
    dataDir,
    upsertMemory: () => ({ skipped: false }),
    rebuildIndex: () => { throw new Error('simulated rebuild error'); }
  });
  assert.ok(rRebuildErr.errors.some((e) => e.includes('重建记忆索引失败')));
  assert.equal(readFileSync(statePath, 'utf8'), stateBeforeRebuildErr);

  // 7) BOM、超限、损坏 JSON 与非法 version 整文件忽略
  writeFileSync(mirrorFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ version: 1, entries: [{ title: 'BOM', guidance: 'x' }] }))]));
  const rBom = await syncRepoSharedMemories(ws, { dataDir, upsertMemory: () => { throw new Error('BOM 文件不应写库'); } });
  assert.ok(rBom.errors.some((e) => e.includes('bom_rejected')));

  writeFileSync(mirrorFile, JSON.stringify({ version: 1, entries: [{ title: 'big', guidance: 'A'.repeat(MAX_REPO_MEMORY_FILE_BYTES) }] }), 'utf8');
  const rBig = await syncRepoSharedMemories(ws, { dataDir, upsertMemory: () => { throw new Error('超限文件不应写库'); } });
  assert.ok(rBig.errors.some((e) => e.includes('256KB')));

  writeFileSync(mirrorFile, '{not-valid-json', 'utf8');
  const rBadJson = await syncRepoSharedMemories(ws, { dataDir, upsertMemory: () => { throw new Error('损坏文件不应写库'); } });
  assert.ok(rBadJson.errors.some((e) => e.includes('invalid_json')));

  writeFileSync(mirrorFile, JSON.stringify({ version: 99, entries: [{ title: 'x', guidance: 'y' }] }), 'utf8');
  const rBadVer = await syncRepoSharedMemories(ws, { dataDir, upsertMemory: () => { throw new Error('非法 version 不应写库'); } });
  assert.ok(rBadVer.errors.some((e) => e.includes('invalid_schema')));

  // 幂等内容哈希：空白归一化一致，作用域不同即变化
  assert.equal(
    computeRepoMemoryContentHash('project_shared', '标题  A', '第一行\n  第二行 '),
    computeRepoMemoryContentHash('project_shared', '标题 A', '第一行 第二行')
  );
  assert.notEqual(
    computeRepoMemoryContentHash('project_private', '标题 A', '内容'),
    computeRepoMemoryContentHash('project_shared', '标题 A', '内容')
  );
});

test('syncRepoSharedMemories 与 evolution-store 默认联动及真实独占锁避让', async () => {
  const base = makeTempDir('tg-sync-store-');
  const dataDir = join(base, 'plugin-data');
  const ws = join(base, 'real-store-ws');
  mkdirSync(join(ws, '.tiangong'), { recursive: true });
  writeFileSync(
    join(ws, '.tiangong', 'memory.json'),
    JSON.stringify({ version: 1, entries: [{ title: '真实共享经验', guidance: '检查 evolution.db 单写者约束。', category: 'lesson' }] }),
    'utf8'
  );

  const lock = acquireExclusiveLock({ dataDir, pid: process.pid });
  assert.equal(lock.acquired, true);
  const lockedRes = await syncRepoSharedMemories(ws, { dataDir });
  assert.equal(lockedRes.skippedLocked, true);
  assert.equal(existsSync(getRepoMemorySyncStatePath(lockedRes.workspaceHash, dataDir)), false);
  releaseExclusiveLock(lock);

  const okRes = await syncRepoSharedMemories(ws, { dataDir });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.upsertedCount, 1);
  const stored = listProjectMemories({ dataDir, workspaceHash: okRes.workspaceHash });
  assert.equal(stored.length, 1);
  assert.equal(stored[0].scope, 'project_shared');
  const idx = readMemoryIndex(okRes.workspaceHash, { dataDir });
  assert.equal(idx.entries.length, 1);
});

test('syncRepoSharedMemories 双向同步：替换被删旧触发器、归档被移除条目及重加后重新激活', async () => {
  const base = makeTempDir('tg-sync-bidir-');
  const dataDir = join(base, 'plugin-data');
  const ws = join(base, 'bidir-ws');
  mkdirSync(join(ws, '.tiangong'), { recursive: true });
  const memFile = join(ws, '.tiangong', 'memory.json');

  // 1) 初始两条共享经验，其中一条带旧路径触发器
  writeFileSync(memFile, JSON.stringify({
    version: 1,
    entries: [
      {
        title: '条目甲',
        guidance: '初始正文甲',
        category: 'testing',
        triggers: [
          { kind: 'path', value: 'test/old-removed.test.mjs' },
          { kind: 'keyword', value: 'old_kw' },
          { kind: 'keyword', value: 'keep_kw' }
        ]
      },
      {
        title: '条目乙',
        guidance: '将被移除的条目乙',
        category: 'lesson',
        triggers: [{ kind: 'keyword', value: 'drop_me' }]
      }
    ]
  }), 'utf8');

  const r1 = await syncRepoSharedMemories(ws, { dataDir, now: 1700000100000 });
  assert.equal(r1.ok, true);
  assert.equal(r1.upsertedCount, 2);
  assert.equal(r1.removedCount, 0);

  // 2) 编辑条目甲去掉旧 path 与 old_kw，同时从文件删除条目乙
  writeFileSync(memFile, JSON.stringify({
    version: 1,
    entries: [
      {
        title: '条目甲',
        guidance: '更新后正文甲',
        category: 'testing',
        triggers: [{ kind: 'keyword', value: 'keep_kw' }]
      }
    ]
  }), 'utf8');

  const r2 = await syncRepoSharedMemories(ws, { dataDir, now: 1700000200000 });
  assert.equal(r2.ok, true);
  assert.equal(r2.upsertedCount, 1);
  assert.equal(r2.removedCount, 1);

  const allAfterRemove = listProjectMemories({ dataDir, workspaceHash: r1.workspaceHash });
  const rowA = allAfterRemove.find((m) => m.title === '条目甲');
  const rowB = allAfterRemove.find((m) => m.title === '条目乙');
  assert.equal(rowA.status, 'active');
  assert.deepEqual(
    rowA.triggers.map((t) => `${t.kind}:${t.value}`),
    ['keyword:keep_kw'],
    '旧 path 与关键词触发器须随 .tiangong/memory.json 同步全量替换清理'
  );
  assert.equal(rowB.status, 'archived', '从 .tiangong/memory.json 移除的条目须自动归档');
  assert.equal(rowB.triggers.length, 0, '归档的共享条目须清空残留触发器');

  // 修订快照 after_json.triggers 须与库状态一致（[]），确保面板可正常撤销该归档
  const dbCheck = openEvolutionDb({ dataDir, readOnly: true });
  let archRev;
  try {
    archRev = dbCheck.prepare('SELECT id, after_json FROM memory_revisions WHERE memory_id = ? AND action = ? ORDER BY id DESC LIMIT 1')
      .get(rowB.id, 'archive');
  } finally {
    dbCheck.close();
  }
  assert.ok(archRev);
  assert.deepEqual(JSON.parse(archRev.after_json).triggers, [], '归档修订快照 after_json.triggers 须为 []');
  const rb = rollbackMemoryRevision(archRev.id, { dataDir, reason: '验证归档快照可回滚' });
  assert.equal(rb.ok, true, `归档共享条目应可撤销，实际返回：${JSON.stringify(rb)}`);
  assert.equal(listProjectMemories({ dataDir, ids: [rowB.id] })[0].status, 'active');

  const idxAfterRemove = readMemoryIndex(r1.workspaceHash, { dataDir });
  assert.equal(idxAfterRemove.entries.length, 2, '撤销归档后索引应恢复两条');

  // 3) 清空 entries: [] 首次重建索引失败时不得推进水位；重试时即使 removedCount=0 仍须补跑索引重建
  writeFileSync(memFile, JSON.stringify({ version: 1, entries: [] }), 'utf8');
  let failOnce = true;
  let retryRebuilds = 0;
  const r3Fail = await syncRepoSharedMemories(ws, {
    dataDir,
    now: 1700000300000,
    rebuildIndex: () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('simulated rebuild error on empty entries');
      }
    }
  });
  assert.equal(r3Fail.removedCount, 2);
  assert.ok(r3Fail.errors.some((e) => e.includes('重建记忆索引失败')));

  const r3Retry = await syncRepoSharedMemories(ws, {
    dataDir,
    now: 1700000305000,
    rebuildIndex: (wsHashArg, opts) => {
      retryRebuilds += 1;
      // 使用真实索引重建同步刷新
      return import('../src/core/evolution-store.mjs').then((m) => m.rebuildMemoryIndex(wsHashArg, opts));
    }
  });
  assert.equal(r3Retry.ok, true);
  assert.equal(r3Retry.removedCount, 0);
  assert.equal(retryRebuilds, 1, '重建失败后重试必须补跑一次 rebuildIndex');
  assert.equal(readMemoryIndex(r1.workspaceHash, { dataDir }).entries.length, 0);

  writeFileSync(memFile, JSON.stringify({
    version: 1,
    entries: [{ title: '条目乙', guidance: '重新启用条目乙', category: 'lesson' }]
  }), 'utf8');
  const r4 = await syncRepoSharedMemories(ws, { dataDir, now: 1700000400000 });
  assert.equal(r4.ok, true);
  assert.equal(r4.upsertedCount, 1);
  const reactivatedB = listProjectMemories({ dataDir, workspaceHash: r1.workspaceHash }).find((m) => m.title === '条目乙');
  assert.equal(reactivatedB.status, 'active');
  assert.equal(reactivatedB.health, 'observing');
});
