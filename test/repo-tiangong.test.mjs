/**
 * 天工（TianGong）v0.23 仓库级 .tiangong/ 目录与 .claude/ 迁移单元测试
 * - 覆盖：一次性移动、Git 忽略状态保持、冲突与重复处理、过程状态文件路径改写、读取方迁移后可用、
 *   审查清单路径解析、开发服务器外部来源 .claude/launch.json 只读与覆盖顺序
 * - 全部使用独立临时目录与临时 Git 仓库
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { readMigrationStatus } from '../src/core/migration-status.mjs';
import { loadRepoPolicyConfig } from '../src/core/project-policy.mjs';
import {
  EXTERNAL_LAUNCH_REL,
  REPO_PROCESS_FILE_REL_PATHS,
  REPO_REL,
  ensureRepoTiangongMigrated,
  isRepoProcessFile,
  migrateRepoTiangongFiles,
  resolveDesignSystemPath,
  resolveNearestVerifySkillPaths,
  resolveRepoPrincipleDocPaths,
  resolveReviewChecklistPath
} from '../src/core/repo-tiangong.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';
import {
  deleteServerConfig,
  loadWorkspaceServerConfigs,
  upsertServerConfig
} from '../src/modules/dev-servers/config.mjs';

const tempDirs = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function initRepo(root) {
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-q']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'user.name', 'test']);
}

test('仓库迁移：.claude/ 下天工文件移到 .tiangong/，被忽略的保持忽略、入库的留给用户提交，蓝图状态路径改写，空 .claude 删除', () => {
  const home = makeTempDir('tg-repo-home-');
  const root = join(makeTempDir('tg-repo-mig-'), 'repo');
  initRepo(root);
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.gitignore'), '.claude/execution-board.md\n.claude/swarm-blueprint.json\n', 'utf8');
  writeFileSync(join(root, '.claude', 'tiangong.json'), JSON.stringify({ version: 1, profile: 'light_mode' }), 'utf8');
  writeFileSync(join(root, '.claude', 'execution-board.md'), '# 执行板\n', 'utf8');
  writeFileSync(join(root, '.claude', 'swarm-blueprint.json'), JSON.stringify({
    version: 3,
    boardFile: '.claude/execution-board.md',
    charterFiles: ['docs/plan.md', '.claude/review-checklist.md']
  }), 'utf8');
  git(root, ['add', '.gitignore', '.claude/tiangong.json']);
  git(root, ['commit', '-q', '-m', 'init']);

  const res = migrateRepoTiangongFiles(root, { tiangongHome: home, now: 1700000000000 });
  assert.equal(res.ok, true);
  assert.equal(res.state, 'migrated');
  assert.deepEqual(res.moved.map((m) => m.to).sort(), [REPO_REL.board, REPO_REL.policy, REPO_REL.blueprint].sort());
  assert.equal(res.moved.find((m) => m.to === REPO_REL.policy).gitTracked, true);
  assert.equal(existsSync(join(root, '.claude')), false, '空的 .claude 目录应删除');
  assert.equal(existsSync(join(root, '.tiangong', 'policy.json')), true);

  const bp = JSON.parse(readFileSync(join(root, '.tiangong', 'swarm-blueprint.json'), 'utf8'));
  assert.equal(bp.boardFile, '.tiangong/execution-board.md');
  assert.deepEqual(bp.charterFiles, ['docs/plan.md', '.tiangong/review-checklist.md']);

  // 原本被忽略的过程文件继续被忽略；原本入库的策略文件显示为待提交的移动
  const status = git(root, ['status', '--porcelain', '-uall']);
  assert.match(status, /\.claude\/tiangong\.json/);
  assert.match(status, /\.tiangong\/policy\.json/);
  assert.doesNotMatch(status, /execution-board|swarm-blueprint/);
  const exclude = readFileSync(join(root, '.git', 'info', 'exclude'), 'utf8');
  assert.match(exclude, /\/\.tiangong\/execution-board\.md/);

  const recorded = readMigrationStatus(home).repos[workspaceHash(root)];
  assert.equal(recorded.state, 'migrated');
  assert.equal(recorded.needsCommit, true);
  assert.equal(recorded.workspaceRoot.length > 0, true);

  assert.equal(migrateRepoTiangongFiles(root, { tiangongHome: home }).state, 'nothing', '二次迁移幂等');
});

test('仓库迁移：目标已存在时内容相同删旧、内容不同记冲突保留两份、外部 .claude/launch.json 不移动', () => {
  const home = makeTempDir('tg-repo-conf-home-');
  const root = makeTempDir('tg-repo-conf-');
  mkdirSync(join(root, '.claude'), { recursive: true });
  mkdirSync(join(root, '.tiangong'), { recursive: true });
  writeFileSync(join(root, '.claude', 'hygiene.json'), '{"customRules":[]}', 'utf8');
  writeFileSync(join(root, '.tiangong', 'hygiene.json'), '{"customRules":[]}', 'utf8');
  writeFileSync(join(root, '.claude', 'design-system.md'), '# 旧设计系统\n', 'utf8');
  writeFileSync(join(root, '.tiangong', 'design-system.md'), '# 新设计系统\n', 'utf8');
  writeFileSync(join(root, '.claude', 'launch.json'), '{"version":"0.0.1","configurations":[]}', 'utf8');

  const res = migrateRepoTiangongFiles(root, { tiangongHome: home });
  assert.equal(res.state, 'partial');
  assert.deepEqual(res.deduplicated.map((d) => d.to), [REPO_REL.hygiene]);
  assert.deepEqual(res.conflicts.map((c) => c.to), [REPO_REL.designSystem]);
  assert.equal(existsSync(join(root, '.claude', 'hygiene.json')), false);
  assert.equal(readFileSync(join(root, '.claude', 'design-system.md'), 'utf8'), '# 旧设计系统\n', '冲突时旧文件保留');
  assert.equal(readFileSync(join(root, '.tiangong', 'design-system.md'), 'utf8'), '# 新设计系统\n');
  assert.equal(existsSync(join(root, '.claude', 'launch.json')), true, '外部来源 launch.json 不移动');
  assert.equal(resolveDesignSystemPath(root), join(root, '.tiangong', 'design-system.md'));
});

test('读取方在迁移后可用：仓库策略首次读取即迁入 .tiangong/policy.json；无 .claude 目录时零迁移', () => {
  const root = makeTempDir('tg-repo-reader-');
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', 'tiangong.json'), JSON.stringify({ version: 1, profile: 'light_mode', stackTags: ['dotnet'] }), 'utf8');
  const cfg = loadRepoPolicyConfig(root, { emitEvents: false });
  assert.equal(cfg.profile, 'light_mode');
  assert.deepEqual(cfg.stackTags, ['dotnet']);
  assert.equal(existsSync(join(root, '.tiangong', 'policy.json')), true);

  const plain = makeTempDir('tg-repo-plain-');
  assert.equal(ensureRepoTiangongMigrated(plain).state, 'nothing');
  assert.equal(existsSync(join(plain, '.tiangong')), false, '没有天工文件时不得创建 .tiangong');
});

test('审查清单路径：policy.json 指定 > .tiangong/review-checklist.md > 已有 docs/review-checklist.md；新建默认写到 .tiangong', () => {
  const root = makeTempDir('tg-repo-chk-');
  assert.equal(resolveReviewChecklistPath(root).path, '');
  assert.equal(resolveReviewChecklistPath(root, { forWrite: true }).rel, REPO_REL.reviewChecklist);
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'review-checklist.md'), '- 条目\n', 'utf8');
  assert.equal(resolveReviewChecklistPath(root).rel, 'docs/review-checklist.md');
  mkdirSync(join(root, '.tiangong'), { recursive: true });
  writeFileSync(join(root, '.tiangong', 'review-checklist.md'), '- 条目\n', 'utf8');
  assert.equal(resolveReviewChecklistPath(root).rel, REPO_REL.reviewChecklist);
  writeFileSync(join(root, '.tiangong', 'policy.json'), JSON.stringify({ version: 1, reviewChecklist: 'docs/quality/checklist.md' }), 'utf8');
  const configured = resolveReviewChecklistPath(root);
  assert.equal(configured.source, 'policy');
  assert.equal(configured.rel, 'docs/quality/checklist.md');
  assert.equal(configured.exists, false);
  writeFileSync(join(root, '.tiangong', 'policy.json'), JSON.stringify({ version: 1, reviewChecklist: '../outside.md' }), 'utf8');
  assert.equal(resolveReviewChecklistPath(root).source, 'tiangong', '越界路径必须忽略');

  assert.equal(isRepoProcessFile('.tiangong/execution-board.md'), true);
  assert.equal(isRepoProcessFile('.tiangong/task-board.md'), true);
  assert.equal(isRepoProcessFile('.claude/execution-board.md'), false);
  assert.equal(REPO_PROCESS_FILE_REL_PATHS.length, 4);
});

test('开发服务器配置：新写入 .tiangong/launch.json；.claude/launch.json 作为外部来源只读，同名按私密 > 天工 > 外部覆盖', () => {
  const dataDir = makeTempDir('tg-launch-data-');
  const root = makeTempDir('tg-launch-ws-');
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, EXTERNAL_LAUNCH_REL), JSON.stringify({
    version: '0.0.1',
    configurations: [
      { name: 'web', runtimeExecutable: 'npm', runtimeArgs: ['run', 'dev'], port: 5173 },
      { name: 'docs', runtimeExecutable: 'npm', runtimeArgs: ['run', 'docs'], port: 4000 }
    ],
    groups: { all: ['web', 'docs'] }
  }), 'utf8');

  let loaded = loadWorkspaceServerConfigs(root, { dataDir });
  const norm = (p) => String(p).replace(/\\/g, '/').toLowerCase();
  assert.equal(norm(loaded.launchJsonPath), norm(join(root, '.tiangong', 'launch.json')));
  assert.equal(loaded.configs.find((c) => c.name === 'web').source, 'external');
  assert.deepEqual(loaded.groupSources.all, { source: 'external' });

  const saved = upsertServerConfig(root, { name: 'web', runtimeExecutable: 'npm', runtimeArgs: ['run', 'dev'], port: 5174 }, { dataDir, target: 'launch.json' });
  assert.equal(norm(saved.targetPath), norm(join(root, '.tiangong', 'launch.json')));
  loaded = loadWorkspaceServerConfigs(root, { dataDir });
  const web = loaded.configs.find((c) => c.name === 'web');
  assert.equal(web.source, 'launch.json');
  assert.equal(web.port, 5174);
  assert.equal(JSON.parse(readFileSync(join(root, EXTERNAL_LAUNCH_REL), 'utf8')).configurations[0].port, 5173, '外部来源文件不得被改写');

  const del = deleteServerConfig(root, 'docs', { dataDir });
  assert.equal(del.deleted, false);
  assert.equal(del.readOnly, true);
  assert.equal(del.source, 'external');
});

test('仓库设计系统、原则与威胁模型文档及嵌套 verify/SKILL.md 探测：优先级与越界防护', () => {
  const root = makeTempDir('tg-repo-principles-');
  const norm = (p) => String(p).replace(/\\/g, '/').toLowerCase();

  assert.equal(resolveDesignSystemPath(root), '');
  assert.deepEqual(resolveRepoPrincipleDocPaths(root), []);
  assert.deepEqual(resolveNearestVerifySkillPaths(root, ['src/a.mjs']), []);

  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'docs', 'DESIGN.md'), '# 设计原则\n', 'utf8');
  writeFileSync(join(root, 'docs', 'PRODUCT.md'), '# 产品原则\n', 'utf8');
  writeFileSync(join(root, 'docs', 'SECURITY.md'), '# 威胁模型\n', 'utf8');

  assert.equal(norm(resolveDesignSystemPath(root)), norm(join(root, 'docs', 'DESIGN.md')));
  assert.deepEqual(
    resolveRepoPrincipleDocPaths(root).map((d) => `${d.kind}:${d.rel}`),
    ['product:docs/PRODUCT.md', 'design:docs/DESIGN.md', 'security:docs/SECURITY.md']
  );

  // 根目录 DESIGN.md 优先于 docs/DESIGN.md；.tiangong/ 优先于 docs/
  writeFileSync(join(root, 'DESIGN.md'), '# 根设计系统\n', 'utf8');
  mkdirSync(join(root, '.tiangong'), { recursive: true });
  writeFileSync(join(root, '.tiangong', 'SECURITY.md'), '# 私有威胁模型\n', 'utf8');
  assert.equal(norm(resolveDesignSystemPath(root)), norm(join(root, 'DESIGN.md')));
  assert.deepEqual(
    resolveRepoPrincipleDocPaths(root).map((d) => `${d.kind}:${d.rel}`),
    ['product:docs/PRODUCT.md', 'design:DESIGN.md', 'security:.tiangong/SECURITY.md']
  );

  // 嵌套子目录 verify/SKILL.md 优先于仓库根；同目录 .tiangong > .agents > .claude > skills
  mkdirSync(join(root, 'apps', 'cli', 'src'), { recursive: true });
  mkdirSync(join(root, 'apps', 'cli', '.claude', 'skills', 'verify'), { recursive: true });
  mkdirSync(join(root, '.tiangong', 'skills', 'verify'), { recursive: true });
  mkdirSync(join(root, '.claude', 'skills', 'verify'), { recursive: true });
  writeFileSync(join(root, 'apps', 'cli', '.claude', 'skills', 'verify', 'SKILL.md'), '# cli verify\n', 'utf8');
  writeFileSync(join(root, '.tiangong', 'skills', 'verify', 'SKILL.md'), '# root tiangong verify\n', 'utf8');
  writeFileSync(join(root, '.claude', 'skills', 'verify', 'SKILL.md'), '# root claude verify\n', 'utf8');

  const verifyFound = resolveNearestVerifySkillPaths(root, ['apps/cli/src/main.ts', '../outside/secret.ts']);
  assert.deepEqual(
    verifyFound.map((x) => x.rel),
    ['apps/cli/.claude/skills/verify/SKILL.md', '.tiangong/skills/verify/SKILL.md'],
    '应优先返回改动子目录的 verify/SKILL.md，同级去重按优先级取其一，且忽略仓外路径'
  );

  // 多包改动按 BFS 逐层上溯：两个受改子包均应排在共享父目录与仓库根之前，不被首个文件的根路径挤出上限
  const multiRoot = makeTempDir('tg-repo-bfs-');
  for (const rel of [
    'packages/a/skills/verify/SKILL.md',
    'packages/b/skills/verify/SKILL.md',
    'packages/skills/verify/SKILL.md',
    'skills/verify/SKILL.md'
  ]) {
    mkdirSync(join(multiRoot, rel, '..'), { recursive: true });
    writeFileSync(join(multiRoot, rel), '# verify\n', 'utf8');
  }
  const bfsFound = resolveNearestVerifySkillPaths(multiRoot, ['packages/a/src/x.ts', 'packages/b/src/y.ts']);
  assert.deepEqual(
    bfsFound.map((x) => x.rel),
    [
      'packages/a/skills/verify/SKILL.md',
      'packages/b/skills/verify/SKILL.md',
      'packages/skills/verify/SKILL.md'
    ],
    'BFS 应优先返回 packages/a 与 packages/b 两个近端验证技能，而不是被 root 挤占'
  );

  // 同名目录 docs/DESIGN.md/ 不是普通文件，必须被拒绝
  const dirOnlyRoot = makeTempDir('tg-repo-dir-design-');
  mkdirSync(join(dirOnlyRoot, 'docs', 'DESIGN.md'), { recursive: true });
  assert.equal(resolveDesignSystemPath(dirOnlyRoot), '');
});
