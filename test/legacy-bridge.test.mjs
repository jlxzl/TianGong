/**
 * 天工（TianGong）C8 跨端记忆桥接与 Windows 路径零碰撞单元测试
 */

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
import { computeErrorFingerprint } from '../src/core/error-fingerprint.mjs';
import {
  MAX_FULL_GUIDANCE_CHARS,
  MAX_MEMORY_ERROR_SIGNATURES,
  MAX_MEMORY_GLOBS
} from '../src/core/evolution-contract.mjs';
import {
  acquireExclusiveLock,
  listProjectMemories,
  readMemoryIndex,
  releaseExclusiveLock
} from '../src/core/evolution-store.mjs';
import {
  MAX_BRIDGE_FILE_BYTES,
  MAX_BRIDGE_KEYWORDS,
  computeBridgeContentHash,
  getBridgeStatePath,
  parseChecklistMarkdown,
  parseLegacyMemoryMarkdown,
  resolveClaudeProjectDirsForWorkspace,
  syncLegacyMemoriesForWorkspace
} from '../src/core/legacy-memory-bridge.mjs';
import { normalizeWorkspaceRoot, workspaceHash } from '../src/core/workspace-key.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'tg-bridge-test-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * 将路径编码为 Claude Code projects 目录名规则（非字母数字字符转连字符）
 */
function encodeClaudeDirName(absPath) {
  return String(absPath).replace(/[^A-Za-z0-9]/g, '-');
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
// 2. Claude 项目目录解析（jsonl cwd 优先 + 受控目录名解码 + 不猜不存在路径）
// =============================================================================

test('resolveClaudeProjectDirsForWorkspace: jsonl cwd 优先匹配（含多行头/大文件）、受控解码与防猜测', () => {
  const base = makeTempDir('tg-claude-resolve-');
  const claudeProjects = join(base, 'claude-projects');
  mkdirSync(claudeProjects, { recursive: true });

  const targetWs = join(base, 'repos', 'my-hyphen.app');
  const chineseWs = join(base, 'repos', '中文 目录');
  const otherWs = join(base, 'repos', 'other-workspace');
  mkdirSync(targetWs, { recursive: true });
  mkdirSync(chineseWs, { recursive: true });
  mkdirSync(otherWs, { recursive: true });

  // 1) 目录名故意不对应，但 *.jsonl 首行（或前几行）带匹配 cwd，且文件后部模拟超大日志
  const dirByJsonl = join(claudeProjects, 'legacy-arbitrary-name');
  mkdirSync(dirByJsonl, { recursive: true });
  const padding = 'x'.repeat(20000);
  const cwdVariant = process.platform === 'win32'
    ? targetWs.replace(/\//g, '\\') + '\\'
    : targetWs + '///';
  const jsonlLines = [
    JSON.stringify({ type: 'queue-operation', operation: 'enqueue', sessionId: 's1' }),
    JSON.stringify({ type: 'user', cwd: cwdVariant, sessionId: 's1' }),
    JSON.stringify({ type: 'assistant', payload: padding })
  ].join('\n');
  writeFileSync(join(dirByJsonl, 'session-1.jsonl'), jsonlLines, 'utf8');

  // 2) 目录名看似匹配 targetWs，但 *.jsonl 内明确记录的是 otherWs -> 绝不能回退猜测
  const dirMismatchJsonl = join(claudeProjects, encodeClaudeDirName(targetWs) + '-shadow');
  mkdirSync(dirMismatchJsonl, { recursive: true });
  writeFileSync(
    join(dirMismatchJsonl, 'session-other.jsonl'),
    JSON.stringify({ type: 'user', cwd: otherWs }) + '\n',
    'utf8'
  );

  // 3) 无 *.jsonl：标准编码（含点号/连字符），真实存在且 realpath 一致 -> 接受
  const dirByDecode = join(claudeProjects, encodeClaudeDirName(targetWs));
  mkdirSync(dirByDecode, { recursive: true });

  // 4) 无 *.jsonl：符号链接/联接编码目录 -> 解码后经 realpath 折叠到 targetWs -> 接受
  const aliasLink = join(base, 'repos', 'alias-link');
  symlinkSync(resolve(targetWs), aliasLink, process.platform === 'win32' ? 'junction' : 'dir');
  const dirByLinkDecode = join(claudeProjects, encodeClaudeDirName(aliasLink));
  mkdirSync(dirByLinkDecode, { recursive: true });

  // 5) 无 *.jsonl：中文与空格目录编码
  const dirChineseDecode = join(claudeProjects, encodeClaudeDirName(chineseWs));
  mkdirSync(dirChineseDecode, { recursive: true });

  // 6) 无 *.jsonl 且磁盘不存在的路径（含大量连字符防止指数爆炸回溯）-> 安全跳过
  const dirMissing = join(claudeProjects, encodeClaudeDirName(join(base, 'repos', 'missing-dir')));
  mkdirSync(dirMissing, { recursive: true });
  const dirAdversarial = join(claudeProjects, 'd--' + 'a-'.repeat(40) + 'nonexistent');
  mkdirSync(dirAdversarial, { recursive: true });

  const t0 = Date.now();
  const matchedTarget = resolveClaudeProjectDirsForWorkspace(targetWs, {
    claudeProjectsDir: claudeProjects
  });
  const elapsedMs = Date.now() - t0;

  assert.ok(elapsedMs < 2000, `受控解码耗时 ${elapsedMs}ms 应极快且绝无指数回溯`);
  assert.deepEqual(
    matchedTarget.map((p) => normalizeWorkspaceRoot(p, { collapseWorktree: false })),
    [
      normalizeWorkspaceRoot(dirByLinkDecode, { collapseWorktree: false }),
      normalizeWorkspaceRoot(dirByDecode, { collapseWorktree: false }),
      normalizeWorkspaceRoot(dirByJsonl, { collapseWorktree: false })
    ].sort()
  );
  assert.equal(matchedTarget.includes(dirMismatchJsonl), false);
  assert.equal(matchedTarget.includes(dirMissing), false);
  assert.equal(matchedTarget.includes(dirAdversarial), false);

  const matchedChinese = resolveClaudeProjectDirsForWorkspace(chineseWs, {
    claudeProjectsDir: claudeProjects
  });
  assert.equal(matchedChinese.length, 1);
  assert.equal(
    normalizeWorkspaceRoot(matchedChinese[0], { collapseWorktree: false }),
    normalizeWorkspaceRoot(dirChineseDecode, { collapseWorktree: false })
  );

  // 不存在的 claudeProjectsDir 应 Fail-Open 返回空数组
  assert.deepEqual(
    resolveClaudeProjectDirsForWorkspace(targetWs, {
      claudeProjectsDir: join(base, 'not-exist-claude-dir')
    }),
    []
  );
});

// =============================================================================
// 3. Markdown / CLAUDE.md / review-checklist / tiangong-memory.json 解析与提取
// =============================================================================

test('parseLegacyMemoryMarkdown & parseChecklistMarkdown: frontmatter/截断/关键词/路径/错误指纹解析', () => {
  const longBody = '请严格遵守原子写与锁协议，避免多进程写冲突。'.repeat(40);
  const rawMd = [
    '---',
    'name: "SQLite 并发写锁约定"',
    'description: 使用 BEGIN IMMEDIATE 与 3s busy_timeout',
    'type: feedback',
    '---',
    '',
    '## 细节说明',
    '',
    longBody,
    '',
    '核心模块位于 `src/core/evolution-store.mjs`、`src/core/atomic-fs.mjs`、`scripts/build.mjs`、`.claude/tiangong.json`、`docs/review-checklist.md`、`src/modules/**`、`package.json`、`test/evolution-store.test.mjs`、`src/core/friction-log.mjs`、`src/core/workspace-key.mjs`、`src/extra/ignored-11th.mjs`。',
    '',
    '高频关键词：`BEGIN IMMEDIATE`、`BEGIN IMMEDIATE`、`BEGIN IMMEDIATE`、`atomicWriteFileSync`、`atomicWriteFileSync`、`busy_timeout`、`WAL`、`Fail-Open`、`node:sqlite`、`EPERM`、`EBUSY`、`tenth_keyword`、`a`、`this_snippet_is_definitely_longer_than_forty_eight_characters_so_skip`。',
    '',
    '```text',
    'Error: SQLITE_BUSY database is locked at D:\\work\\repo\\src\\db.mjs:42:7',
    'Exit code 1 when running dotnet build',
    'All tests passed',
    '```'
  ].join('\n');

  const parsed = parseLegacyMemoryMarkdown(rawMd, { filePath: '/tmp/feedback_sqlite.md' });
  assert.equal(parsed.title, 'SQLite 并发写锁约定');
  assert.equal(parsed.category, 'feedback');
  assert.ok(parsed.guidance.startsWith('使用 BEGIN IMMEDIATE 与 3s busy_timeout\n'));
  assert.ok(parsed.guidance.length <= MAX_FULL_GUIDANCE_CHARS, 'guidance 必须截断 <= 800 字');

  // 关键词去纯路径/过短/超48字，按词频前 8
  assert.equal(parsed.keywords.length, MAX_BRIDGE_KEYWORDS);
  assert.equal(parsed.keywords[0], 'BEGIN IMMEDIATE');
  assert.equal(parsed.keywords[1], 'atomicWriteFileSync');
  assert.equal(parsed.keywords.includes('a'), false);
  assert.equal(
    parsed.keywords.some((k) => k.includes('evolution-store.mjs') || k.length > 48),
    false
  );

  // pathGlobs 上限 10（第 11 个被截断）
  assert.equal(parsed.pathGlobs.length, MAX_MEMORY_GLOBS);
  assert.equal(parsed.pathGlobs.includes('src/extra/ignored-11th.mjs'), false);
  assert.ok(parsed.pathGlobs.includes('src/core/evolution-store.mjs'));
  assert.ok(parsed.pathGlobs.includes('package.json'));

  // errorSignatures 仅命中 ERROR_SIGNAL_RE 的行并计算指纹
  const expectedFp1 = computeErrorFingerprint('Error: SQLITE_BUSY database is locked at D:\\work\\repo\\src\\db.mjs:42:7');
  const expectedFp2 = computeErrorFingerprint('Exit code 1 when running dotnet build');
  assert.deepEqual(parsed.errorSignatures, [expectedFp1, expectedFp2]);
  assert.ok(parsed.errorSignatures.length <= MAX_MEMORY_ERROR_SIGNATURES);

  // 无 frontmatter 的 CLAUDE.md 回退首个标题与文件名
  const noFm = parseLegacyMemoryMarkdown('# 项目约定\n\n统一使用 `atomicWriteFileSync` 落盘。', {
    filePath: '/repo/CLAUDE.md',
    fallbackTitle: 'CLAUDE'
  });
  assert.equal(noFm.title, '项目约定');
  assert.equal(noFm.category, '项目约定');
  assert.equal(noFm.guidance, '统一使用 `atomicWriteFileSync` 落盘。');

  // 空/仅有标题无正文返回空 guidance
  const emptyMd = parseLegacyMemoryMarkdown('# 仅标题无正文\n', { filePath: '/repo/empty.md' });
  assert.equal(emptyMd.guidance, '');

  // 嵌套 metadata.type 与代理对安全截断（使用 CJK 扩展 B 字符验证不劈开 UTF-16 代理对）
  const astralChar = '\u{20000}';
  const astralBody = '规则正文：' + '甲'.repeat(794) + astralChar + '结尾';
  const nestedMetaMd = [
    '---',
    'name: 嵌套元数据与代理对测试',
    'metadata:',
    '  type: project',
    '---',
    '',
    astralBody
  ].join('\n');
  const parsedNested = parseLegacyMemoryMarkdown(nestedMetaMd, { filePath: '/repo/nested.md' });
  assert.equal(parsedNested.category, 'project');
  assert.ok(parsedNested.guidance.length <= MAX_FULL_GUIDANCE_CHARS);
  const lastCode = parsedNested.guidance.charCodeAt(parsedNested.guidance.length - 1);
  assert.equal(lastCode >= 0xd800 && lastCode <= 0xdbff, false, '800 字截断不可留下孤立高代理码元');

  // checklist 按列表项拆分，合并缩进子项且忽略围栏代码块内的连字符
  const checklistText = [
    '# 审查清单',
    '',
    '- **严禁使用 innerHTML**：`src/ui/*` 与 `src/sidecar/*` 严禁写入 `innerHTML`。',
    '- **多脚本焦点冲突**：修改 `<dialog>` 须检查三端脚本：',
    '  - 捕获期 `Escape` 让权顶层弹窗',
    '  - 关闭弹窗后归还焦点至触发按钮',
    '',
    '```diff',
    '- deleted line should not become checklist rule',
    '```'
  ].join('\n');

  const checklistItems = parseChecklistMarkdown(checklistText, { filePath: 'docs/review-checklist.md' });
  assert.equal(checklistItems.length, 2);
  assert.equal(checklistItems[0].category, 'review_rule');
  assert.equal(checklistItems[0].title, '严禁使用 innerHTML');
  assert.ok(checklistItems[0].pathGlobs.includes('src/ui/*'));
  assert.ok(checklistItems[0].keywords.includes('innerHTML'));
  assert.equal(checklistItems[1].title, '多脚本焦点冲突');
  assert.ok(checklistItems[1].guidance.includes('捕获期 `Escape` 让权顶层弹窗'));
  assert.ok(checklistItems[1].guidance.includes('关闭弹窗后归还焦点至触发按钮'));

  // 幂等内容哈希：空白归一化一致，改 scope 或 title 即变化
  assert.equal(
    computeBridgeContentHash('project_private', '标题  A', '第一行\n  第二行 '),
    computeBridgeContentHash('project_private', '标题 A', '第一行 第二行')
  );
  assert.notEqual(
    computeBridgeContentHash('project_private', '标题 A', '内容'),
    computeBridgeContentHash('project_shared', '标题 A', '内容')
  );
});

// =============================================================================
// 4. 全链路增量同步（5 类源、BOM 拒绝、未变零写库、锁回退、原文件零改写）
// =============================================================================

test('syncLegacyMemoriesForWorkspace: 5 类数据源全量同步、BOM 拒绝、增量跳过与独占锁保护', async () => {
  const base = makeTempDir('tg-sync-full-');
  const dataDir = join(base, 'plugin-data');
  const claudeProjects = join(base, 'claude-projects');
  const ws = join(base, 'demo-workspace');

  mkdirSync(join(ws, 'docs'), { recursive: true });
  mkdirSync(join(ws, '.claude'), { recursive: true });

  // 准备匹配的 Claude 项目目录及 memory/*.md（含 MEMORY.md 索引文件）
  const claudeProjectDir = join(claudeProjects, encodeClaudeDirName(ws));
  const memDir = join(claudeProjectDir, 'memory');
  mkdirSync(memDir, { recursive: true });
  writeFileSync(join(claudeProjectDir, 's1.jsonl'), JSON.stringify({ cwd: ws }) + '\n', 'utf8');

  const memFile = join(memDir, 'feedback_build.md');
  const memIndexFile = join(memDir, 'MEMORY.md');
  writeFileSync(
    memFile,
    '---\nname: 构建缓存规范\ndescription: 先改完再一次性构建\ntype: feedback\n---\n\n使用 `npm run build` 前先完成全轮编辑。\n',
    'utf8'
  );
  writeFileSync(memIndexFile, '# Memory Index\n- [构建缓存规范](feedback_build.md)\n', 'utf8');

  // 准备项目根 CLAUDE.md
  const claudeMdFile = join(ws, 'CLAUDE.md');
  writeFileSync(claudeMdFile, '# 仓库级约定\n\n所有配置文件保持 UTF-8 无 BOM。\n', 'utf8');

  // 准备两处 review-checklist.md
  const docsChecklist = join(ws, 'docs', 'review-checklist.md');
  const claudeChecklist = join(ws, '.claude', 'review-checklist.md');
  writeFileSync(docsChecklist, '- **清单条目一**：禁止遗留临时测试文件。\n- **清单条目二**：验证 `atomicWriteFileSync`。\n', 'utf8');
  writeFileSync(claudeChecklist, '- **清单条目三**：检查 `.claude/tiangong.json` 白名单。\n', 'utf8');

  // 准备合法 .claude/tiangong-memory.json
  const mirrorFile = join(ws, '.claude', 'tiangong-memory.json');
  writeFileSync(
    mirrorFile,
    JSON.stringify({
      version: 1,
      entries: [
        {
          category: 'cmd_pattern',
          title: '共享镜像规则',
          guidance: '运行单测请使用 node --test',
          pathGlobs: ['test/**'],
          keywords: ['node --test']
        }
      ]
    }),
    'utf8'
  );

  // 记录全部外部原文件的 mtime 与字节内容快照，确认同步全程只读零改写
  const trackedOriginals = [memFile, memIndexFile, claudeMdFile, docsChecklist, claudeChecklist, mirrorFile];
  const beforeSnapshots = trackedOriginals.map((p) => ({
    path: p,
    mtimeMs: statSync(p).mtimeMs,
    bytes: readFileSync(p)
  }));

  const upserts = [];
  let rebuildCalls = 0;

  // 1) 首次全量同步
  const r1 = await syncLegacyMemoriesForWorkspace(ws, {
    dataDir,
    claudeProjectsDir: claudeProjects,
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
  assert.equal(r1.workspaceHash, workspaceHash(ws));
  assert.equal(r1.scannedFiles, 5, '应扫描 mem/CLAUDE/2份checklist/mirror 共 5 个文件（排除 MEMORY.md）');
  assert.equal(r1.changedFiles, 5);
  assert.equal(r1.upsertedCount, 6, '1 private + 1 CLAUDE + 3 checklist + 1 mirror = 6 条记忆');
  assert.equal(r1.skippedLocked, false);
  assert.equal(rebuildCalls, 1);

  const byTitle = new Map(upserts.map((m) => [m.title, m]));
  assert.equal(byTitle.get('构建缓存规范').scope, 'project_private');
  assert.equal(byTitle.get('构建缓存规范').sourceType, 'claude_bridge');
  assert.equal(byTitle.get('仓库级约定').scope, 'project_shared');
  assert.equal(byTitle.get('仓库级约定').sourceType, 'claude_bridge');
  assert.equal(byTitle.get('清单条目一').category, 'review_rule');
  assert.equal(byTitle.get('清单条目一').sourceType, 'checklist_bridge');
  assert.equal(byTitle.get('清单条目三').sourceType, 'checklist_bridge');
  assert.equal(byTitle.get('共享镜像规则').scope, 'project_shared');
  assert.equal(byTitle.get('共享镜像规则').sourceType, 'native');

  const statePath = getBridgeStatePath(r1.workspaceHash, dataDir);
  assert.equal(existsSync(statePath), true);
  const stateBuf = readFileSync(statePath);
  assert.equal(
    stateBuf.length >= 3 && stateBuf[0] === 0xef && stateBuf[1] === 0xbb && stateBuf[2] === 0xbf,
    false,
    'bridge-state.json 禁止带 UTF-8 BOM'
  );

  // 验证原文件 mtime 与内容绝对零改写
  for (const snap of beforeSnapshots) {
    assert.equal(statSync(snap.path).mtimeMs, snap.mtimeMs, `原文件 mtime 不得变化：${snap.path}`);
    assert.deepEqual(readFileSync(snap.path), snap.bytes, `原文件内容不得变化：${snap.path}`);
  }

  // 2) 二次未变同步：零写库、零重建索引
  const upserts2 = [];
  let rebuildCalls2 = 0;
  const r2 = await syncLegacyMemoriesForWorkspace(ws, {
    dataDir,
    claudeProjectsDir: claudeProjects,
    upsertMemory: (mem) => {
      upserts2.push(mem);
      return { skipped: false };
    },
    rebuildIndex: () => {
      rebuildCalls2 += 1;
    }
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.scannedFiles, 5);
  assert.equal(r2.changedFiles, 0);
  assert.equal(r2.upsertedCount, 0);
  assert.equal(upserts2.length, 0);
  assert.equal(rebuildCalls2, 0);

  // 3) 仅更新文件 mtimeMs 但内容 hash 不变 -> 依然跳过写库
  const futureDate = new Date(Date.now() + 60_000);
  utimesSync(claudeMdFile, futureDate, futureDate);
  const upsertsTouch = [];
  const rTouch = await syncLegacyMemoriesForWorkspace(ws, {
    dataDir,
    claudeProjectsDir: claudeProjects,
    upsertMemory: (mem) => {
      upsertsTouch.push(mem);
      return { skipped: false };
    }
  });
  assert.equal(rTouch.changedFiles, 0);
  assert.equal(rTouch.upsertedCount, 0);
  assert.equal(upsertsTouch.length, 0);

  // 4) 修改 1 个源文件，先模拟遇到 CLI 独占锁（skipped: true）-> 绝不可推进 bridge-state.json
  writeFileSync(
    memFile,
    '---\nname: 构建缓存规范\ndescription: 更新后的构建提示\ntype: feedback\n---\n\n请先做静态校验后再运行 `npm run build`。\n',
    'utf8'
  );
  const stateBeforeLock = readFileSync(statePath, 'utf8');
  const rLocked = await syncLegacyMemoriesForWorkspace(ws, {
    dataDir,
    claudeProjectsDir: claudeProjects,
    skipIfLocked: true,
    upsertMemory: () => ({ skipped: true, reason: 'exclusive_lock' }),
    rebuildIndex: () => {
      throw new Error('锁跳过时不应重建索引');
    }
  });
  assert.equal(rLocked.skippedLocked, true);
  assert.equal(rLocked.upsertedCount, 0);
  assert.equal(readFileSync(statePath, 'utf8'), stateBeforeLock, '遇独占锁时不得推进 bridge-state');

  // 5) 锁释放后重试 -> 仅增量同步这 1 个变化文件
  const upsertsUnlock = [];
  let rebuildUnlock = 0;
  const rUnlocked = await syncLegacyMemoriesForWorkspace(ws, {
    dataDir,
    claudeProjectsDir: claudeProjects,
    upsertMemory: (mem) => {
      upsertsUnlock.push(mem);
      return { skipped: false };
    },
    rebuildIndex: () => {
      rebuildUnlock += 1;
    }
  });
  assert.equal(rUnlocked.skippedLocked, false);
  assert.equal(rUnlocked.changedFiles, 1);
  assert.equal(rUnlocked.upsertedCount, 1);
  assert.equal(upsertsUnlock[0].title, '构建缓存规范');
  assert.ok(upsertsUnlock[0].guidance.includes('更新后的构建提示'));
  assert.equal(rebuildUnlock, 1);

  // 6) .claude/tiangong-memory.json 含 UTF-8 BOM 与超 256KB 文件必须整文件忽略
  writeFileSync(
    mirrorFile,
    Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from(JSON.stringify({ version: 1, entries: [{ title: 'BOM污染条目', guidance: '不应入库' }] }), 'utf8')
    ])
  );
  const upsertsBom = [];
  const rBom = await syncLegacyMemoriesForWorkspace(ws, {
    dataDir,
    claudeProjectsDir: claudeProjects,
    upsertMemory: (mem) => {
      upsertsBom.push(mem);
      return { skipped: false };
    }
  });
  assert.equal(rBom.upsertedCount, 0);
  assert.equal(upsertsBom.length, 0);
  assert.ok(rBom.errors.some((e) => e.includes('bom_rejected')));

  const oversizedMd = join(memDir, 'oversized.md');
  writeFileSync(oversizedMd, '# Big\n\n' + 'A'.repeat(MAX_BRIDGE_FILE_BYTES + 128), 'utf8');
  const upsertsOversize = [];
  const rOversize = await syncLegacyMemoriesForWorkspace(ws, {
    dataDir,
    claudeProjectsDir: claudeProjects,
    upsertMemory: (mem) => {
      upsertsOversize.push(mem);
      return { skipped: false };
    }
  });
  assert.equal(upsertsOversize.length, 0);
  assert.ok(rOversize.errors.some((e) => e.includes('256KB')));

  // 7) 损坏 JSON 与非法 version 的 tiangong-memory.json 必须 Fail-Open 忽略
  writeFileSync(mirrorFile, '{not-valid-json', 'utf8');
  const rBadJson = await syncLegacyMemoriesForWorkspace(ws, {
    dataDir,
    claudeProjectsDir: claudeProjects,
    upsertMemory: () => {
      throw new Error('损坏镜像文件不应触发写入');
    }
  });
  assert.equal(rBadJson.upsertedCount, 0);
  assert.ok(rBadJson.errors.some((e) => e.includes('invalid_json')));

  writeFileSync(mirrorFile, JSON.stringify({ version: 99, entries: [{ title: 'x', guidance: 'y' }] }), 'utf8');
  const rBadVer = await syncLegacyMemoriesForWorkspace(ws, {
    dataDir,
    claudeProjectsDir: claudeProjects,
    upsertMemory: () => {
      throw new Error('非法 schema version 不应触发写入');
    }
  });
  assert.equal(rBadVer.upsertedCount, 0);
  assert.ok(rBadVer.errors.some((e) => e.includes('invalid_schema')));
});

test('syncLegacyMemoriesForWorkspace 与 evolution-store 默认动态联动及真实独占锁避让', async () => {
  const base = makeTempDir('tg-sync-store-');
  const dataDir = join(base, 'plugin-data');
  const claudeProjects = join(base, 'claude-projects');
  const ws = join(base, 'real-store-ws');
  mkdirSync(join(ws, 'docs'), { recursive: true });

  const claudeProjectDir = join(claudeProjects, encodeClaudeDirName(ws));
  mkdirSync(join(claudeProjectDir, 'memory'), { recursive: true });
  writeFileSync(join(claudeProjectDir, 's1.jsonl'), JSON.stringify({ cwd: ws }) + '\n', 'utf8');
  writeFileSync(
    join(claudeProjectDir, 'memory', 'proj_rule.md'),
    '---\nname: 真实落库桥接测试\ndescription: 验证默认动态导入 evolution-store 落库与重建索引\ntype: project\n---\n\n使用 `atomicWriteFileSync` 写回 `src/core/legacy-memory-bridge.mjs`。\n',
    'utf8'
  );
  writeFileSync(
    join(ws, 'docs', 'review-checklist.md'),
    '- **真实清单规则**：检查 `evolution.db` 单写者约束。\n',
    'utf8'
  );

  const lock = acquireExclusiveLock({ dataDir, pid: process.pid });
  assert.equal(lock.acquired, true);

  const lockedRes = await syncLegacyMemoriesForWorkspace(ws, {
    dataDir,
    claudeProjectsDir: claudeProjects
  });
  assert.equal(lockedRes.skippedLocked, true);
  assert.equal(lockedRes.upsertedCount, 0);
  assert.equal(existsSync(getBridgeStatePath(lockedRes.workspaceHash, dataDir)), false);

  releaseExclusiveLock(lock);

  const okRes = await syncLegacyMemoriesForWorkspace(ws, {
    dataDir,
    claudeProjectsDir: claudeProjects
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.skippedLocked, false);
  assert.equal(okRes.upsertedCount, 2);

  const stored = listProjectMemories({ dataDir, workspaceHash: okRes.workspaceHash });
  assert.equal(stored.length, 2);
  const idx = readMemoryIndex(okRes.workspaceHash, { dataDir });
  assert.ok(idx);
  assert.equal(idx.entries.length, 2);
});

test('syncLegacyMemoriesForWorkspace (Major-1): 多文件部分遇锁、删旧+新增遇锁及索引重建抛错均不推进 bridge-state.json', async () => {
  const base = makeTempDir('tg-sync-major1-');
  const dataDir = join(base, 'plugin-data');
  const claudeProjects = join(base, 'claude-projects');
  const ws = join(base, 'ws-partial-lock');
  mkdirSync(join(ws, 'docs'), { recursive: true });
  mkdirSync(join(ws, '.claude'), { recursive: true });

  const claudeMd = join(ws, 'CLAUDE.md');
  const docsChecklist = join(ws, 'docs', 'review-checklist.md');
  writeFileSync(claudeMd, '# 仓库约定\n\n保持文件 UTF-8 无 BOM。\n', 'utf8');
  writeFileSync(docsChecklist, '- **条文一**：禁止跳过锁状态推进。\n', 'utf8');

  const wsHash = workspaceHash(ws);
  const statePath = getBridgeStatePath(wsHash, dataDir);

  // 1) 第 1 个源文件 upsertMemory 成功，第 2 个返回 exclusive_lock 跳过 -> 整轮不得落盘 bridge-state.json
  let callIndex = 0;
  let rebuildCalls = 0;
  const rPartialLock = await syncLegacyMemoriesForWorkspace(ws, {
    dataDir,
    claudeProjectsDir: claudeProjects,
    upsertMemory: () => {
      callIndex += 1;
      if (callIndex === 1) return { skipped: false };
      return { skipped: true, reason: 'exclusive_lock' };
    },
    rebuildIndex: () => {
      rebuildCalls += 1;
    }
  });
  assert.equal(rPartialLock.skippedLocked, true);
  assert.equal(rPartialLock.upsertedCount, 1);
  assert.equal(rebuildCalls, 0);
  assert.equal(existsSync(statePath), false, '部分成功但遇锁中止时不得创建 bridge-state.json');

  // 锁释放后重跑 -> 两文件全部入库、索引重建 1 次且 bridge-state.json 完整落盘
  const upsertedUnlocked = [];
  let rebuildUnlocked = 0;
  const rUnlocked = await syncLegacyMemoriesForWorkspace(ws, {
    dataDir,
    claudeProjectsDir: claudeProjects,
    upsertMemory: (mem) => {
      upsertedUnlocked.push(mem);
      return { skipped: false };
    },
    rebuildIndex: () => {
      rebuildUnlocked += 1;
    }
  });
  assert.equal(rUnlocked.skippedLocked, false);
  assert.equal(rUnlocked.upsertedCount, 2);
  assert.equal(rebuildUnlocked, 1);
  assert.equal(existsSync(statePath), true);
  const stateAfterUnlock = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.equal(Object.keys(stateAfterUnlock).length, 2);

  // 2) 删除旧源文件 + 新增源文件遇锁 -> 不改写 bridge-state.json
  const stateBeforeDelLock = readFileSync(statePath, 'utf8');
  rmSync(docsChecklist, { force: true });
  const claudeChecklist = join(ws, '.claude', 'review-checklist.md');
  writeFileSync(claudeChecklist, '- **新增条文**：测试删旧加新遇锁。\n', 'utf8');

  let rebuildOnDelLock = 0;
  const rDelLock = await syncLegacyMemoriesForWorkspace(ws, {
    dataDir,
    claudeProjectsDir: claudeProjects,
    upsertMemory: () => ({ skipped: true, reason: 'exclusive_lock' }),
    rebuildIndex: () => {
      rebuildOnDelLock += 1;
    }
  });
  assert.equal(rDelLock.skippedLocked, true);
  assert.equal(rebuildOnDelLock, 0);
  assert.equal(readFileSync(statePath, 'utf8'), stateBeforeDelLock, '删旧加新遇锁时不得改写 bridge-state.json');

  // 3) 无锁但 rebuildIndex 抛错 -> 仍不推进 bridge-state.json
  const rRebuildErr = await syncLegacyMemoriesForWorkspace(ws, {
    dataDir,
    claudeProjectsDir: claudeProjects,
    upsertMemory: () => ({ skipped: false }),
    rebuildIndex: () => {
      throw new Error('simulated rebuild error');
    }
  });
  assert.equal(rRebuildErr.skippedLocked, false);
  assert.equal(rRebuildErr.upsertedCount, 1);
  assert.ok(rRebuildErr.errors.some((e) => e.includes('重建记忆索引失败')));
  assert.equal(readFileSync(statePath, 'utf8'), stateBeforeDelLock, '索引重建抛错时不得推进 bridge-state.json');

  // 4) 恢复正常重建索引后重跑 -> 成功推进 state 并清理已删旧源
  let rebuildFinal = 0;
  const rFinal = await syncLegacyMemoriesForWorkspace(ws, {
    dataDir,
    claudeProjectsDir: claudeProjects,
    upsertMemory: () => ({ skipped: false }),
    rebuildIndex: () => {
      rebuildFinal += 1;
    }
  });
  assert.equal(rFinal.skippedLocked, false);
  assert.equal(rFinal.upsertedCount, 1);
  assert.equal(rebuildFinal, 1);
  const finalState = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.equal(Object.keys(finalState).length, 2);
});
