import './helpers/isolate-tiangong-home.mjs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadProjectDocsIndex,
  normalizeProjectDocSource,
  renderProjectDocReminderBlock,
  renderProjectDocsSummaryLine,
  searchProjectDocs,
  writePrivateProjectDocsConfig
} from '../src/core/personal-docs.mjs';
import {
  applyBatchMemoryActions,
  archiveNativeMemory,
  dismissExternalMemory,
  downgradeMemoryTier,
  restoreExternalMemory,
  saveMemory,
  searchMemoryEntries,
  verifyMemoryEntry
} from '../src/core/memory-service.mjs';
import {
  applyExternalImportOps,
  listProjectMemories,
  openEvolutionDb,
  rebuildMemoryIndex,
  searchMemories
} from '../src/core/evolution-store.mjs';
import { setExternalSourceEnabled, syncExternalSource } from '../src/core/external-sources.mjs';
import { formatMemorySearchResult } from '../src/mcp/server.mjs';
import {
  applyMemoryDeliveryPreToolUse,
  evaluateMemoryDeliveryPreInvocation
} from '../src/modules/quota-guard/memory-delivery.mjs';
import {
  detectKbIntent,
  detectPersonalRulesTidyIntent,
  evaluateOnDemandConfigInject
} from '../src/modules/quota-guard/on-demand-inject.mjs';
import { evaluatePortableKbAwakening } from '../src/portable/on-demand-core.mjs';
import { DEFAULT_SETTINGS } from '../src/core/settings.mjs';
import {
  PROJECT_MAP_AUTO_END,
  PROJECT_MAP_AUTO_START,
  PROJECT_MAP_SEMANTIC_END,
  PROJECT_MAP_SEMANTIC_START,
  findBrokenRepoPaths,
  mergeProjectMapContent,
  runProjectInit,
  runProjectSync
} from '../src/core/project-context-ops.mjs';
import {
  auditMemoriesSixBuckets,
  collectCodegraphUsageStats,
  runUnifiedAssetAudit
} from '../src/core/asset-audit.mjs';
import { runContextOpsCli } from '../src/cli/context-ops-cli.mjs';
import { workspaceHash } from '../src/core/workspace-key.mjs';

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'tg-kb-ops-'));
  const dataDir = join(root, 'plugin-data');
  const tiangongHome = join(root, 'tiangong-home');
  const homeDir = join(root, 'user-home');
  const repoDir = join(root, 'demo-repo');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(tiangongHome, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  const cleanup = () => {
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  };
  return { root, dataDir, tiangongHome, homeDir, repoDir, cleanup };
}

function initGitRepo(repoDir) {
  const opts = { cwd: repoDir, stdio: 'ignore', windowsHide: true };
  execFileSync('git', ['init'], opts);
  execFileSync('git', ['config', 'user.email', 'test@example.com'], opts);
  execFileSync('git', ['config', 'user.name', 'Test User'], opts);
}

function gitCommitAll(repoDir, msg) {
  const opts = { cwd: repoDir, stdio: 'ignore', windowsHide: true };
  execFileSync('git', ['add', '-A'], opts);
  execFileSync('git', ['commit', '-m', msg], opts);
}

describe('项目级 L2 文档节级索引、超限折叠与三合一多词检索', () => {
  it('共享 policy.json + 私有配置合并加载、拦截越界路径、mtime 自动刷新与 >40 节按篇折叠', () => {
    const env = makeTempEnv();
    try {
      mkdirSync(join(env.repoDir, '.tiangong'), { recursive: true });
      mkdirSync(join(env.repoDir, 'docs', 'arch'), { recursive: true });
      mkdirSync(join(env.repoDir, 'docs', 'archive'), { recursive: true });
      mkdirSync(join(env.repoDir, 'notes'), { recursive: true });

      writeFileSync(join(env.repoDir, '.tiangong', 'policy.json'), JSON.stringify({
        projectDocs: {
          enabled: true,
          sources: [
            { path: 'docs', mode: 'auto', exclude: ['docs/archive/**'] },
            { path: '../outside-escape', mode: 'content' }
          ]
        }
      }, null, 2));

      const archDoc = join(env.repoDir, 'docs', 'arch', 'order-fsm.md');
      writeFileSync(archDoc, [
        '# 订单状态机规范',
        '',
        '## 锁表与幂等约束',
        '<!-- tg: keywords=锁表,幂等,OrderFsm -->',
        '更新订单状态前必须按主键升序加锁，防止并发死锁。',
        '',
        '## 异常重试边界',
        '仅网络瞬断允许幂等重试，业务校验失败直接终止。'
      ].join('\n'));
      writeFileSync(join(env.repoDir, 'docs', 'archive', 'legacy.md'), '# 历史归档\n\n## 旧草稿\n不应被索引。');
      writeFileSync(join(env.repoDir, 'notes', 'ops-local.md'), '# 运维参数\n\n## 部署拓扑\n本地私有挂载文档。');

      // 越界路径校验拦截
      assert.equal(normalizeProjectDocSource('../outside', env.repoDir).ok, false);
      assert.equal(normalizeProjectDocSource('/abs/path.md', env.repoDir).ok, false);

      // 追加私有源（pointer 模式）
      writePrivateProjectDocsConfig(env.repoDir, {
        enabled: true,
        sources: [{ path: 'notes', mode: 'pointer' }]
      }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });

      const idx1 = loadProjectDocsIndex(env.repoDir, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(idx1.enabled, true);
      assert.equal(idx1.stats.fileCount, 2);
      assert.equal(idx1.entries.some((e) => e.relPath.includes('archive')), false, '排除目录不应进 L2 索引');
      assert.equal(idx1.entries.some((e) => e.id.startsWith('projdoc:') && e.title === '锁表与幂等约束'), true);
      assert.equal(idx1.entries.find((e) => e.relPath === 'notes/ops-local.md')?.mode, 'pointer');

      // 命中缓存
      const idxCached = loadProjectDocsIndex(env.repoDir, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(idxCached.fromCache, true);

      // 修改硬盘文档与 mtime，自动增量保鲜
      writeFileSync(archDoc, [
        '# 订单状态机规范',
        '',
        '## 锁表与幂等约束',
        '更新订单状态前必须按主键升序加锁。',
        '',
        '## 事务补偿新规则',
        '跨仓调拨失败触发异步补偿事务。'
      ].join('\n'));
      const future = new Date(Date.now() + 5000);
      utimesSync(archDoc, future, future);

      const idx2 = loadProjectDocsIndex(env.repoDir, { dataDir: env.dataDir, tiangongHome: env.tiangongHome, noCache: false });
      assert.equal(idx2.entries.some((e) => e.title === '事务补偿新规则'), true, '硬盘修改后 L2 应自动刷新');

      // 多词分词检索（换语序）
      const hits = searchProjectDocs('异步补偿 调拨', env.repoDir, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(hits.length > 0, true);
      assert.equal(hits[0].title, '事务补偿新规则');

      // 构造 >40 节（5 篇 × 10 节 = 50 节）验证自动按篇折叠
      const bigEntries = [];
      for (let d = 1; d <= 5; d += 1) {
        for (let s = 1; s <= 10; s += 1) {
          bigEntries.push({
            id: `projdoc:${d}-${s}`,
            title: `核心章节${s}`,
            sectionPath: `文档${d} / 核心章节${s}`,
            relPath: `docs/module-${d}.md`,
            filePath: join(env.repoDir, 'docs', `module-${d}.md`),
            mode: 'content',
            sensitive: false
          });
        }
      }
      const folded = renderProjectDocsSummaryLine(bigEntries, { maxFlatSections: 40 });
      assert.equal(folded.includes('自动按篇折叠'), true);
      assert.equal(folded.includes('docs/module-1.md（10 节：'), true);

      // pointer 提醒块不暴露正文
      const ptrEntry = idx1.entries.find((e) => e.mode === 'pointer');
      const ptrBlock = renderProjectDocReminderBlock(ptrEntry, { kind: 'keyword', value: '部署拓扑' });
      assert.equal(ptrBlock.includes('[项目文档指针]'), true);
      assert.equal(ptrBlock.includes('本地私有挂载文档'), false);
    } finally {
      env.cleanup();
    }
  });

  it('memory_search 支持多词分词加权并一口通查记忆、个人文档与项目文档，且开局补注挂载项目目录', () => {
    const env = makeTempEnv();
    try {
      mkdirSync(join(env.repoDir, '.tiangong'), { recursive: true });
      mkdirSync(join(env.repoDir, 'docs'), { recursive: true });
      writeFileSync(join(env.repoDir, '.tiangong', 'policy.json'), JSON.stringify({
        projectDocs: { enabled: true, sources: [{ path: 'docs', mode: 'content' }] }
      }));
      writeFileSync(join(env.repoDir, 'docs', 'gateway.md'), [
        '# 网关协议',
        '',
        '## 心跳超时断连策略',
        '<!-- tg: keywords=心跳超时,OPCUA -->',
        'PLC 通道心跳超时超过 15 秒自动触发重连。'
      ].join('\n'));

      const saved = saveMemory({
        scope: 'project',
        type: 'lesson',
        title: '外部同步防复活屏蔽机制',
        body: '将废弃的外部导入记忆设为退役静音后，再次同步源文件时不得重新激活。',
        why: '防止清理过的旧记忆反复复活占位',
        howToApply: '执行定期资产体检清理外部记忆时',
        workspaceRoot: env.repoDir
      }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(saved.ok, true);

      // 换语序多词检索：原短语不存在，靠多词分词命中
      const memRes = searchMemories({
        dataDir: env.dataDir,
        query: '防复活 退役静音',
        workspaceHash: workspaceHash(env.repoDir)
      });
      assert.equal(memRes.items.length >= 1, true);
      assert.equal(memRes.items[0].title, '外部同步防复活屏蔽机制');

      // memory_search 三合一检索
      const unified = searchMemoryEntries({
        query: '心跳超时 PLC',
        workspaceRoot: env.repoDir
      }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome, homeDir: env.homeDir });
      assert.equal(unified.ok, true);
      assert.equal(unified.projectDocs.length >= 1, true);
      const formatted = formatMemorySearchResult(unified, '心跳超时 PLC');
      assert.equal(formatted.includes('【项目文档索引】'), true);
      assert.equal(formatted.includes('docs/gateway.md#L3-'), true);

      // 开局补注包含项目文档索引
      const startOut = evaluateMemoryDeliveryPreInvocation({
        conversationId: 'conv-kb-start-1',
        invocationNum: 0,
        initialNumSteps: 1,
        workspaceRoot: env.repoDir,
        lastUserInput: '查看网关协议设计'
      }, {
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir,
        appDataDir: join(env.root, 'ag-app'),
        settings: DEFAULT_SETTINGS
      });
      const injected = (startOut.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
      assert.equal(injected.includes('【天工项目文档索引】'), true);
      assert.equal(injected.includes('心跳超时断连策略'), true);
    } finally {
      env.cleanup();
    }
  });
});

describe('外部导入记忆防复活退役与批量处置闭环', () => {
  it('dismiss 退役静音立即退出检索/索引且外部同步不复活，支持 restore/verify/downgrade/batch', () => {
    const env = makeTempEnv();
    try {
      const wsHash = workspaceHash(env.repoDir);
      // 模拟 Claude 外部记忆目录与源文件
      const claudeDir = join(env.homeDir, '.claude');
      const projectKey = 'demo-claude-proj';
      const memDir = join(claudeDir, 'projects', projectKey, 'memory');
      mkdirSync(memDir, { recursive: true });
      const extFile = join(memDir, 'old-rule.md');
      writeFileSync(extFile, [
        '---',
        'name: 旧部署提醒',
        'description: 历史部署约定',
        'type: project',
        '---',
        '早期测试机手动拷贝构建产物。'
      ].join('\n'));

      const enableRes = setExternalSourceEnabled('claude', true, {
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir,
        claudeConfigDir: claudeDir
      });
      assert.equal(enableRes.ok, true);

      // 插入一条对应外部记忆记录（模拟已导入为 active T2）
      const extInsert = applyExternalImportOps([{
        op: 'upsert',
        key: `${projectKey}/old-rule.md`,
        reason: '导入外部记忆',
        record: {
          title: '旧部署提醒',
          body: '早期测试机手动拷贝构建产物。',
          description: '历史部署约定',
          memoryType: 'project',
          tier: 'T2',
          externalRef: extFile,
          contentHash: 'hash-v1',
          workspaceHash: wsHash,
          projectKey,
          fileName: 'old-rule.md',
          displayPath: `${projectKey}/memory/old-rule.md`
        }
      }], { dataDir: env.dataDir, importer: 'claude' });
      assert.equal(extInsert.skipped, false);
      const extId = extInsert.results[0].id;
      assert.ok(extId > 0);
      rebuildMemoryIndex(wsHash, { dataDir: env.dataDir });

      // 初始可检索
      assert.equal(searchMemories({ dataDir: env.dataDir, query: '手动拷贝构建产物', workspaceHash: wsHash }).items.length, 1);

      // 降档 T2 -> T1
      const dg = downgradeMemoryTier({ id: extId, toTier: 'T1', reason: '减少误送' }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(dg.ok, true);
      assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [extId] })[0].tier, 'T1');

      // 核验续期
      const vr = verifyMemoryEntry({ id: extId, reviewDueDays: 90, reason: '人工核验' }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(vr.ok, true);
      assert.ok(listProjectMemories({ dataDir: env.dataDir, ids: [extId] })[0].reviewDueMs > Date.now());

      // 天工侧退役静音（dismiss）
      const dm = dismissExternalMemory({ id: extId, reason: '已过时退役' }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(dm.ok, true);
      assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [extId] })[0].externalState, 'dismissed');
      assert.equal(searchMemories({ dataDir: env.dataDir, query: '手动拷贝构建产物', workspaceHash: wsHash }).items.length, 0, 'dismiss 后应退出检索');
      assert.equal(existsSync(extFile), true, '绝不删除磁盘原始外部文件');

      // 即使修改外部源文件再同步，也严禁复活！
      writeFileSync(extFile, [
        '---',
        'name: 旧部署提醒',
        'description: 源文件被改动',
        'type: project',
        '---',
        '外部原文件改了内容也不应复活已退役条目。'
      ].join('\n'));
      syncExternalSource('claude', {
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir,
        claudeConfigDir: claudeDir
      });
      // 同时验证底层 upsert 事务守卫
      applyExternalImportOps([{
        op: 'upsert',
        key: `${projectKey}/old-rule.md`,
        reason: '尝试覆写',
        record: {
          title: '旧部署提醒',
          body: '尝试强行覆写',
          memoryType: 'project',
          externalRef: extFile,
          contentHash: 'hash-v2',
          workspaceHash: wsHash,
          projectKey,
          fileName: 'old-rule.md',
          displayPath: `${projectKey}/memory/old-rule.md`
        }
      }], { dataDir: env.dataDir, importer: 'claude' });
      assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [extId] })[0].externalState, 'dismissed', '外部同步后绝不允许复活');

      // 批量恢复 + 原生归档
      const nativeSaved = saveMemory({
        scope: 'project',
        type: 'project',
        title: '待归档旧约定',
        body: '引用了已删除模块 src/legacy/old.mjs。',
        why: '历史方案',
        howToApply: '老模块维护时',
        workspaceRoot: env.repoDir
      }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      const batch = applyBatchMemoryActions([
        { id: extId, action: 'restore', reason: '测试恢复' },
        { id: nativeSaved.id, action: 'archive', reason: '已过时归档' }
      ], { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(batch.ok, true);
      assert.equal(batch.succeeded, 2);
      assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [extId] })[0].externalState, 'active');
      assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [nativeSaved.id] })[0].status, 'archived');
    } finally {
      env.cleanup();
    }
  });
});

describe('新/旧项目建档（init）、Git 水位线增量同步（sync）与统一资产体检（audit）', () => {
  it('旧项目共享建档、--local-only 私有模式、自动区刷新保留语义区及 Git 漂移/死链检测全闭环', () => {
    const env = makeTempEnv();
    try {
      initGitRepo(env.repoDir);
      mkdirSync(join(env.repoDir, 'src', 'core'), { recursive: true });
      mkdirSync(join(env.repoDir, 'docs', 'archive'), { recursive: true });
      writeFileSync(join(env.repoDir, 'package.json'), JSON.stringify({
        name: 'demo-repo',
        scripts: { build: 'node build.mjs', test: 'node --test' }
      }, null, 2));
      writeFileSync(join(env.repoDir, 'src', 'core', 'engine.mjs'), 'export const run = () => 1;\n');
      writeFileSync(join(env.repoDir, 'AGENTS.md'), '# Demo Rules\n\n保持清晰边界。\n');
      writeFileSync(join(env.repoDir, 'docs', 'architecture.md'), '# 架构说明\n\n## 引擎入口\n核心位于 `src/core/engine.mjs`。\n');
      writeFileSync(join(env.repoDir, 'docs', 'archive', 'old-plan.md'), '# 旧计划\n\n## 历史草稿\n不再使用。\n');
      gitCommitAll(env.repoDir, 'init demo repo');

      // 1. 纯私有模式预览与落盘不污染仓库工作树
      const privRes = runProjectInit(env.repoDir, {
        apply: true,
        localOnly: true,
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(privRes.ok, true);
      assert.equal(existsSync(join(env.repoDir, '.tiangong', 'project-map.md')), false, '--local-only 绝不改仓库');

      // 2. 共享建档（含 --link-agents）
      const sharedRes = runProjectInit(env.repoDir, {
        apply: true,
        localOnly: false,
        linkAgents: true,
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(sharedRes.ok, true);
      const mapPath = join(env.repoDir, '.tiangong', 'project-map.md');
      assert.equal(existsSync(mapPath), true);
      assert.equal(readFileSync(join(env.repoDir, 'AGENTS.md'), 'utf8').includes('.tiangong/project-map.md'), true);
      const policy = JSON.parse(readFileSync(join(env.repoDir, '.tiangong', 'policy.json'), 'utf8'));
      assert.equal(policy.projectDocs.sources[0].path, 'docs');
      assert.equal(policy.projectDocs.sources[0].exclude.includes('docs/archive/**'), true);

      // 填充低漂移语义区并推进水位线
      const mapRaw = readFileSync(mapPath, 'utf8');
      const filledMap = mapRaw.replace(
        new RegExp(`${PROJECT_MAP_SEMANTIC_START}[\\s\\S]*?${PROJECT_MAP_SEMANTIC_END}`),
        `${PROJECT_MAP_SEMANTIC_START}\n## 架构语义区\n\n- Demo 核心负责引擎调度。\n${PROJECT_MAP_SEMANTIC_END}`
      );
      writeFileSync(mapPath, filledMap);
      gitCommitAll(env.repoDir, 'add project map and semantic section');

      const sync0 = runProjectSync(env.repoDir, {
        refreshAuto: true,
        advanceWatermark: true,
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(sync0.drift.needsSemanticUpdate, false);

      // 3. 仅改业务函数内部实现提交 -> 零架构漂移、零死链、语义区一字不动
      writeFileSync(join(env.repoDir, 'src', 'core', 'engine.mjs'), 'export const run = () => 2;\n');
      gitCommitAll(env.repoDir, 'tweak engine internal logic');
      const sync1 = runProjectSync(env.repoDir, {
        refreshAuto: true,
        advanceWatermark: true,
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(sync1.commitsSinceSync, 1);
      assert.equal(sync1.drift.needsSemanticUpdate, false);
      assert.equal(readFileSync(mapPath, 'utf8').includes('Demo 核心负责引擎调度。'), true, '刷新自动区不得破坏语义区');

      // 4. 新增顶层目录 + 删除文档引用的源码文件 -> 精准检出结构漂移与死链
      mkdirSync(join(env.repoDir, 'plugins'), { recursive: true });
      writeFileSync(join(env.repoDir, 'plugins', 'ext.mjs'), 'export const x = 1;\n');
      rmSync(join(env.repoDir, 'src', 'core', 'engine.mjs'));
      gitCommitAll(env.repoDir, 'add plugins and remove old engine');

      const sync2 = runProjectSync(env.repoDir, {
        refreshAuto: false,
        advanceWatermark: false,
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(sync2.drift.needsSemanticUpdate, true);
      assert.equal(sync2.drift.addedTopDirs.includes('plugins'), true);
      assert.equal(sync2.drift.brokenPathsByFile.some((b) => b.file === 'docs/architecture.md' && b.brokenPaths.includes('src/core/engine.mjs')), true);
      assert.deepEqual(findBrokenRepoPaths(env.repoDir, '参考 `src/core/engine.mjs` 与 `docs/architecture.md`'), ['src/core/engine.mjs']);
    } finally {
      env.cleanup();
    }
  });

  it('audit 6 桶硬筛、CodeGraph 触发率统计、CLI 子命令与 /kb 自然语言按需唤醒全部跑通', () => {
    const env = makeTempEnv();
    try {
      mkdirSync(join(env.repoDir, 'src'), { recursive: true });
      writeFileSync(join(env.repoDir, 'src', 'alive.mjs'), 'export const a = 1;\n');

      // 造 2 条项目记忆：一条引用死链（B 桶），一条健康（F 桶）
      const mBroken = saveMemory({
        scope: 'project',
        type: 'lesson',
        title: '旧文件路径注意事项',
        body: '修改 `src/deleted-module.mjs` 时必须先备份。',
        why: '测试路径锚点失效',
        howToApply: '改动旧模块时',
        workspaceRoot: env.repoDir
      }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      const mHealthy = saveMemory({
        scope: 'project',
        type: 'lesson',
        title: '当前模块有效规则',
        body: '修改 `src/alive.mjs` 后执行单测。',
        why: '测试健康直通',
        howToApply: '改动 alive 时',
        workspaceRoot: env.repoDir
      }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(mBroken.ok && mHealthy.ok, true);

      // 隔离模拟 CodeGraph 数据库与 2 份会话 transcript（1 份主会话调用了 codegraph_explore，1 份未调）
      mkdirSync(join(env.repoDir, '.codegraph'), { recursive: true });
      writeFileSync(join(env.repoDir, '.codegraph', 'codegraph.db'), Buffer.concat([Buffer.from('SQLite format 3\0'), Buffer.alloc(64)]));
      const brainDir = join(env.root, 'brain');
      const conv1 = join(brainDir, 'c1', '.system_generated', 'logs');
      const conv2 = join(brainDir, 'c2', '.system_generated', 'logs');
      mkdirSync(conv1, { recursive: true });
      mkdirSync(conv2, { recursive: true });
      const wsPosix = env.repoDir.replace(/\\/g, '/');
      writeFileSync(join(conv1, 'transcript.jsonl'), [
        JSON.stringify({ type: 'SYSTEM_MESSAGE', content: `【天工 CodeGraph 已索引】本工作区（${wsPosix}）存在 .codegraph/ ${'x'.repeat(1300)}` }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'mcp_codegraph_codegraph_explore', arguments: '{}' }, { name: 'mcp_agy-fast_fast_batch_search', arguments: '{}' }] })
      ].join('\n'));
      writeFileSync(join(conv2, 'transcript.jsonl'), [
        JSON.stringify({ type: 'SYSTEM_MESSAGE', content: `【天工 CodeGraph 已索引】本工作区（${wsPosix}）存在 .codegraph/ ${'x'.repeat(1300)}` }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'mcp_agy-fast_fast_batch_search', arguments: '{}' }, { name: 'read_file', arguments: '{}' }] })
      ].join('\n'));

      const cgStats = collectCodegraphUsageStats(env.repoDir, { dataDir: env.dataDir, brainDir });
      assert.equal(cgStats.indexed, true);
      assert.equal(cgStats.main.total, 2);
      assert.equal(cgStats.main.usedCg, 1);
      assert.equal(cgStats.main.triggerRate, 50);

      // 统一体检 + CLI audit
      const auditRes = runUnifiedAssetAudit({
        workspaceRoot: env.repoDir,
        scope: 'all',
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir,
        brainDir
      });
      assert.equal(auditRes.ok, true);
      assert.equal(auditRes.memories.counts.B_brokenAnchor >= 1, true);
      assert.equal(auditRes.memories.buckets.B_brokenAnchor.some((x) => x.id === mBroken.id), true);

      const cliAudit = runContextOpsCli([
        'audit', '--workspace', env.repoDir, '--scope', 'project',
        '--data-dir', env.dataDir, '--home', env.tiangongHome, '--brain-dir', brainDir, '--text'
      ]);
      assert.equal(cliAudit.stdout.includes('天工统一资产体检账单'), true);
      assert.equal(cliAudit.stdout.includes('CodeGraph（L3）真实触发实况'), true);

      // CLI apply-memory-actions 批量执行
      const actFile = join(env.root, 'actions.json');
      writeFileSync(actFile, JSON.stringify({ actions: [{ id: mBroken.id, action: 'archive', reason: '死链记忆归档' }] }));
      const cliApply = runContextOpsCli([
        'apply-memory-actions', '--file', actFile,
        '--data-dir', env.dataDir, '--home', env.tiangongHome, '--json'
      ]);
      assert.equal(cliApply.exitCode, 0);
      assert.equal(JSON.parse(cliApply.stdout).succeeded, 1);

      // 自然语言与 /kb 显式唤醒（且不与原个人规则瘦身冲突）
      assert.deepEqual(detectKbIntent('/kb init'), { mode: 'init', explicit: true });
      assert.deepEqual(detectKbIntent('/kb sync'), { mode: 'sync', explicit: true });
      assert.deepEqual(detectKbIntent('帮我评估一下过时的记忆和项目文档'), { mode: 'audit', explicit: false });
      assert.deepEqual(detectKbIntent('给这个老项目初始化索引和项目地图'), { mode: 'init', explicit: false });
      assert.deepEqual(detectKbIntent('同步更新一下项目地图和文档索引'), { mode: 'sync', explicit: false });
      assert.equal(detectKbIntent('不要同步更新项目地图'), null);
      assert.equal(detectPersonalRulesTidyIntent('帮我整理瘦身个人规则'), true);

      const portableHit = evaluatePortableKbAwakening({ cwd: env.repoDir, prompt: '/kb sync', guardSettings: { enabled: true } });
      assert.equal(portableHit?.mode, 'sync');
      assert.equal(evaluatePortableKbAwakening({ cwd: env.repoDir, prompt: '/kb sync #skip-kb', guardSettings: { enabled: true } }), null);

      const agInject = evaluateOnDemandConfigInject({
        conversationId: 'conv-kb-wake-1',
        invocationNum: 0,
        initialNumSteps: 1,
        workspaceRoot: env.repoDir,
        lastUserInput: '/kb audit'
      }, {
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir,
        settings: DEFAULT_SETTINGS
      });
      const wakeText = (agInject?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
      assert.equal(wakeText.includes('天工知识资产与项目导航唤醒（/kb audit）'), true);
    } finally {
      env.cleanup();
    }
  });

  it('回归防线：存量原生记忆核验/降档/归档、op=state 防复活、坏 policy 防半写、中文路径与不可达水位、命令触发与 CLI --help', () => {
    const env = makeTempEnv();
    try {
      const wsHash = workspaceHash(env.repoDir);
      // 1. 已有磁盘文件的原生记忆执行 verifyMemoryEntry / downgradeMemoryTier / archiveNativeMemory 不抛 CONFLICT 且彻底清磁盘文件
      const saved = saveMemory({
        scope: 'project',
        type: 'lesson',
        title: '原生记忆核验降档归档测试',
        body: '用于验证 guardMemoryEditInTx 传参后不抛 CONFLICT。',
        why: '覆盖盲审 Critical 与 High 缺陷',
        howToApply: '执行测试时',
        triggers: { keywords: ['原生测试词'] },
        workspaceRoot: env.repoDir
      }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(saved.ok, true);
      const beforeFile = listProjectMemories({ dataDir: env.dataDir, ids: [saved.id] })[0].filePath;
      assert.ok(beforeFile && existsSync(beforeFile));

      const vr = verifyMemoryEntry({ id: saved.id, reviewDueDays: 60, reason: '核验' }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(vr.ok, true, `原生记忆 verify 不应失败: ${vr.message}`);
      const dg = downgradeMemoryTier({ id: saved.id, toTier: 'T1', reason: '降档' }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(dg.ok, true, `原生记忆 downgrade 不应失败: ${dg.message}`);
      assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [saved.id] })[0].tier, 'T1');
      const ar = archiveNativeMemory({ id: saved.id, reason: '归档' }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(ar.ok, true);
      assert.equal(existsSync(beforeFile), false, '归档后应清理隔离 tiangongHome 内的原记忆文件');

      // 2. applyExternalImportOps 的 op=state 严禁覆写 dismissed
      const extIns = applyExternalImportOps([{
        op: 'upsert',
        key: 'p/a.md',
        reason: '导入',
        record: {
          title: '外部竞态测试',
          body: '内容测试',
          memoryType: 'project',
          externalRef: join(env.root, 'ext-a.md'),
          contentHash: 'h1',
          workspaceHash: wsHash,
          projectKey: 'p',
          fileName: 'a.md',
          displayPath: 'p/memory/a.md'
        }
      }], { dataDir: env.dataDir, importer: 'claude' });
      const extId = extIns.results[0].id;
      assert.equal(dismissExternalMemory({ id: extId, reason: '静音' }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome }).ok, true);
      applyExternalImportOps([
        { op: 'state', ids: [extId], state: 'active', reason: 'concurrent_source_available' },
        { op: 'state', ids: [extId], state: 'paused', reason: 'concurrent_pause' }
      ], { dataDir: env.dataDir, importer: 'claude' });
      assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [extId] })[0].externalState, 'dismissed');

      // 3. 损坏 .tiangong/policy.json 阻断 init 不产生半写 project-map.md
      mkdirSync(join(env.repoDir, '.tiangong'), { recursive: true });
      mkdirSync(join(env.repoDir, 'docs'), { recursive: true });
      writeFileSync(join(env.repoDir, 'docs', 'spec.md'), '# 规范\n\n## 章节\n正文。\n');
      writeFileSync(join(env.repoDir, '.tiangong', 'policy.json'), '{ broken json');
      const badInit = runProjectInit(env.repoDir, { apply: true, dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(badInit.ok, false);
      assert.equal(badInit.code, 'INVALID_POLICY');
      assert.equal(existsSync(join(env.repoDir, '.tiangong', 'project-map.md')), false, '损坏 policy 不应留下半写地图');

      // 4. 修复 policy.json + 测试项目 L2 文档 commands 触发全链路（PreToolUse -> PreInvocation）
      writeFileSync(join(env.repoDir, '.tiangong', 'policy.json'), JSON.stringify({
        projectDocs: { enabled: true, sources: [{ path: 'docs', mode: 'content' }] }
      }));
      writeFileSync(join(env.repoDir, 'docs', 'cmd-rule.md'), [
        '# 构建命令规范',
        '',
        '## 发布前打包注意',
        '<!-- tg: commands=npm run custom-release -->',
        '执行自定义发布命令前必须先清理旧产物。'
      ].join('\n'));
      const convId = 'conv-proj-cmd-1';
      applyMemoryDeliveryPreToolUse({
        conversationId: convId,
        workspaceRoot: env.repoDir,
        toolCall: { name: 'run_command', args: { CommandLine: 'npm run custom-release' } }
      }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome, homeDir: env.homeDir, settings: DEFAULT_SETTINGS });
      const nextTurn = evaluateMemoryDeliveryPreInvocation({
        conversationId: convId,
        invocationNum: 1,
        workspaceRoot: env.repoDir,
        lastUserInput: '继续'
      }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome, homeDir: env.homeDir, settings: DEFAULT_SETTINGS }, { budgetMs: 500 });
      const cmdInjected = (nextTurn.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
      assert.equal(cmdInjected.includes('[项目文档]'), true);
      assert.equal(cmdInjected.includes('执行自定义发布命令前必须先清理旧产物'), true);

      // 5. 中文名文档变更 + 不可达水位线检测 + 花括号与过程文件死链豁免
      initGitRepo(env.repoDir);
      gitCommitAll(env.repoDir, 'initial');
      runProjectInit(env.repoDir, { apply: true, dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      writeFileSync(join(env.repoDir, 'docs', '中文设计规范.md'), '# 中文文档\n\n## 内容\n测试中文路径。\n');
      gitCommitAll(env.repoDir, 'add chinese doc');
      const syncZh = runProjectSync(env.repoDir, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(syncZh.drift.changedDocs.some((p) => p.includes('中文设计规范.md')), true);
      assert.deepEqual(findBrokenRepoPaths(env.repoDir, '忽略 `src/adapters/{a,b}` 与 `.tiangong/task-board.md`'), []);

      // 6. CLI --help 退出 0 + 意图否定与复合句边界
      const helpRes = runContextOpsCli(['--help']);
      assert.equal(helpRes.exitCode, 0);
      assert.equal(helpRes.stdout.includes('context-ops-cli.mjs'), true);
      assert.deepEqual(detectKbIntent('帮我体检一下记忆，先不要清理'), { mode: 'audit', explicit: false });
      assert.equal(detectKbIntent('不要盘点项目文档'), null);
    } finally {
      env.cleanup();
    }
  });
});
