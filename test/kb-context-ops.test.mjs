import './helpers/isolate-tiangong-home.mjs';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadProjectDocsIndex,
  loadProjectMapAnchor,
  normalizeProjectDocSource,
  renderProjectDocReminderBlock,
  renderProjectDocsSummaryLine,
  renderProjectMapAnchorLine,
  searchProjectDocs,
  writePrivateProjectDocsConfig
} from '../src/core/personal-docs.mjs';
import {
  applyBatchMemoryActions,
  archiveNativeMemory,
  convertExternalMemory,
  dismissExternalMemory,
  downgradeMemoryTier,
  forgetMemory,
  forgetMemoryDirect,
  restoreExternalMemory,
  saveMemory,
  searchMemoryEntries,
  updateMemory,
  updateMemoryDirect,
  verifyMemoryEntry
} from '../src/core/memory-service.mjs';
import {
  applyExternalImportOps,
  createInboxProposal,
  getEvolutionSummary,
  insertMemoryEventInTx,
  listInboxProposals,
  listProjectMemories,
  openEvolutionDb,
  rebuildMemoryIndex,
  recordWorkspaceMeta,
  searchMemories,
  upsertProjectMemory,
  withEvolutionWriteTransaction
} from '../src/core/evolution-store.mjs';
import { readScanMemories, triggersAt } from '../src/core/evolution-attribution.mjs';
import { inspectDeliveredConversation } from '../src/core/memory-attribution-operations.mjs';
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
  formatProjectOpsText,
  getPrivateProjectMapPath,
  inspectProjectStructure,
  mergeProjectMapContent,
  runProjectInit,
  runProjectSync
} from '../src/core/project-context-ops.mjs';
import {
  auditEvolutionInbox,
  auditMemoriesSixBuckets,
  collectCodegraphUsageStats,
  exportActiveMemoriesByProject,
  formatUnifiedAssetAuditText,
  runUnifiedAssetAudit
} from '../src/core/asset-audit.mjs';
import { getRepoMemorySyncStatePath, syncRepoSharedMemoriesSync } from '../src/core/repo-memory-sync.mjs';
import { auditSkillPaths } from '../src/core/skill-static-audit.mjs';
import { applyContextOpsBatchActions, runContextOpsCli } from '../src/cli/context-ops-cli.mjs';
import { residentPathKey } from '../src/core/rule-file.mjs';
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

      // 自然语言与 /kb-audit|init|sync（含旧 /kb audit|init|sync 兼容）显式唤醒
      assert.deepEqual(detectKbIntent('/kb-audit'), { mode: 'audit', explicit: true });
      assert.deepEqual(detectKbIntent('/kb-init'), { mode: 'init', explicit: true });
      assert.deepEqual(detectKbIntent('/kb-sync'), { mode: 'sync', explicit: true });
      assert.deepEqual(detectKbIntent('/kb init'), { mode: 'init', explicit: true });
      assert.deepEqual(detectKbIntent('/kb sync'), { mode: 'sync', explicit: true });
      assert.equal(detectKbIntent('把 /kb 拆成三个技能'), null, '普通讨论中出现裸 /kb 不得误唤醒');
      assert.equal(detectKbIntent('看下 /kb foo 参数'), null, '未知子命令不得误唤醒');
      assert.deepEqual(detectKbIntent('帮我评估一下过时的记忆和项目文档'), { mode: 'audit', explicit: false });
      assert.deepEqual(detectKbIntent('给这个老项目初始化索引和项目地图'), { mode: 'init', explicit: false });
      assert.deepEqual(detectKbIntent('同步更新一下项目地图和文档索引'), { mode: 'sync', explicit: false });
      assert.equal(detectKbIntent('不要同步更新项目地图'), null);
      assert.equal(detectPersonalRulesTidyIntent('帮我整理瘦身个人规则'), true);

      const portableHit = evaluatePortableKbAwakening({
        host: 'codex',
        cwd: env.repoDir,
        prompt: '/kb-sync',
        guardSettings: { enabled: true },
        runtimePaths: {
          contextOpsCliPath: '/opt/tiangong/dist/context-ops-cli.mjs',
          kbSkillPaths: { sync: '/opt/codex/skills/tiangong-kb-sync/SKILL.md' }
        }
      });
      assert.equal(portableHit?.mode, 'sync');
      assert.equal(portableHit?.text.includes('/kb-sync'), true);
      assert.equal(portableHit?.text.includes('tiangong-kb-sync/SKILL.md'), true, 'Codex 端须引用 tiangong-kb-* 路径');
      assert.equal(portableHit?.text.includes('/opt/tiangong/dist/context-ops-cli.mjs'), true, '便携端须注入真实 CLI 路径而非占位符');
      assert.equal(evaluatePortableKbAwakening({ cwd: env.repoDir, prompt: '/kb sync', guardSettings: { enabled: true } })?.mode, 'sync');
      assert.equal(evaluatePortableKbAwakening({ cwd: env.repoDir, prompt: '旧 /kb 已废弃', guardSettings: { enabled: true } }), null);
      assert.equal(evaluatePortableKbAwakening({ cwd: env.repoDir, prompt: '/kb-sync #skip-kb', guardSettings: { enabled: true } }), null);

      const agInject = evaluateOnDemandConfigInject({
        conversationId: 'conv-kb-wake-1',
        invocationNum: 0,
        initialNumSteps: 1,
        workspaceRoot: env.repoDir,
        lastUserInput: '/kb-audit'
      }, {
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir,
        settings: DEFAULT_SETTINGS
      });
      const wakeText = (agInject?.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
      assert.equal(wakeText.includes('天工知识资产与项目导航唤醒（/kb-audit）'), true);
      assert.equal(wakeText.includes('skills/kb-audit/SKILL.md'), true);
      assert.equal(wakeText.includes('--scope project'), true);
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

      // 模拟 health 为 outdated / over_delivered 时，verify 与 downgrade 必须真实落盘重置 health（不被 applyMemoryPatchInTx 静默丢弃）
      withEvolutionWriteTransaction((db) => {
        db.prepare("UPDATE project_memories SET health = 'outdated' WHERE id = ?").run(saved.id);
      }, { dataDir: env.dataDir });
      const vr = verifyMemoryEntry({ id: saved.id, reviewDueDays: 60, reason: '核验' }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(vr.ok, true, `原生记忆 verify 不应失败: ${vr.message}`);
      assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [saved.id] })[0].health, 'effective', 'verify 应将 outdated 重置为 effective');

      withEvolutionWriteTransaction((db) => {
        db.prepare("UPDATE project_memories SET health = 'over_delivered' WHERE id = ?").run(saved.id);
      }, { dataDir: env.dataDir });
      const dg = downgradeMemoryTier({ id: saved.id, toTier: 'T1', reason: '降档' }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(dg.ok, true, `原生记忆 downgrade 不应失败: ${dg.message}`);
      assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [saved.id] })[0].tier, 'T1');
      assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [saved.id] })[0].health, 'observing', 'downgrade 应将 over_delivered 重置为 observing');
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

  it('回归防线：技能体检字段映射准确上报 errors/warnings 与 actionableCount', () => {
    const env = makeTempEnv();
    try {
      const skillsRoot = join(env.tiangongHome, 'skills');
      mkdirSync(join(skillsRoot, 'ok-skill'), { recursive: true });
      mkdirSync(join(skillsRoot, 'warn-skill'), { recursive: true });
      mkdirSync(join(skillsRoot, 'broken-skill'), { recursive: true });

      // 1. 合规技能（含反向排除边界）
      writeFileSync(join(skillsRoot, 'ok-skill', 'SKILL.md'), [
        '---',
        'name: ok-skill',
        'description: 用于演示合规技能静态体检；不要用于其他无关任务。',
        '---',
        '# 合规技能',
        '',
        '明确边界与步骤。'
      ].join('\n'));

      // 2. 缺反向排除边界的技能（产生 medium 警告）
      writeFileSync(join(skillsRoot, 'warn-skill', 'SKILL.md'), [
        '---',
        'name: warn-skill',
        'description: 协助日常构建检查与日志分析。',
        '---',
        '# 警告技能',
        '',
        '按需执行构建校验。'
      ].join('\n'));

      const warnAudit = runUnifiedAssetAudit({
        scope: 'global',
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir
      });
      assert.equal(warnAudit.ok, true);
      assert.equal(warnAudit.globalAssets.skillsSummary.scanned, 2);
      assert.equal(warnAudit.globalAssets.skillsSummary.errors, 0);
      assert.equal(warnAudit.globalAssets.skillsSummary.warnings >= 1, true);
      assert.equal(warnAudit.globalAssets.skillsSummary.medium >= 1, true);

      // 3. 加入带 UTF-8 BOM 的损坏技能（触发 high 错误），应计入 errors 与 actionableCount
      writeFileSync(
        join(skillsRoot, 'broken-skill', 'SKILL.md'),
        Buffer.concat([
          Buffer.from([0xEF, 0xBB, 0xBF]),
          Buffer.from('---\nname: broken-skill\ndescription: 带 BOM 的异常技能，不要用于日常任务。\n---\n# 异常技能\n', 'utf8')
        ])
      );
      const errAudit = runUnifiedAssetAudit({
        scope: 'global',
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir
      });
      assert.equal(errAudit.globalAssets.skillsSummary.scanned, 3);
      assert.equal(errAudit.globalAssets.skillsSummary.errors >= 1, true);
      assert.equal(errAudit.globalAssets.skillsSummary.high >= 1, true);
      assert.equal(errAudit.status, 'needs_attention');
      assert.equal(errAudit.actionableCount >= errAudit.globalAssets.skillsSummary.errors, true);
    } finally {
      env.cleanup();
    }
  });

  it('回归防线：外部记忆审计口径校准（排除跨宿主 dsh_* 假僵尸、校准 memory_get、降档后水位与核验有效期）', () => {
    const env = makeTempEnv();
    try {
      const wsHash = workspaceHash(env.repoDir);
      const nowMs = Date.now();
      const baseTs = nowMs - 10 * 86_400_000;

      const ins = applyExternalImportOps([
        {
          op: 'upsert',
          key: 'p/dsh-only.md',
          reason: '导入 DSH 推送记忆',
          record: {
            title: 'dsh-only-ext',
            body: '仅跨宿主 DSH 渠道推送过的有效记忆。',
            memoryType: 'project',
            tier: 'T2',
            externalRef: join(env.root, 'dsh-only.md'),
            contentHash: 'h-dsh',
            workspaceHash: wsHash,
            projectKey: 'p',
            fileName: 'dsh-only.md',
            displayPath: 'p/memory/dsh-only.md'
          }
        },
        {
          op: 'upsert',
          key: 'p/get-used.md',
          reason: '导入已通过 memory_get 读取的记忆',
          record: {
            title: 'get-used-ext',
            body: '被主动 memory_get 关联会话读取过的记忆。',
            memoryType: 'project',
            tier: 'T2',
            externalRef: join(env.root, 'get-used.md'),
            contentHash: 'h-get',
            workspaceHash: wsHash,
            projectKey: 'p',
            fileName: 'get-used.md',
            displayPath: 'p/memory/get-used.md'
          }
        },
        {
          op: 'upsert',
          key: 'p/bad-get-only.md',
          reason: '导入仅含冲突/空会话/坏JSON memory_get 的记忆',
          record: {
            title: 'bad-get-only-ext',
            body: '只有冲突、空会话或损坏 JSON 的 memory_get，不应计为有效使用。',
            memoryType: 'project',
            externalRef: join(env.root, 'bad-get-only.md'),
            contentHash: 'h-bad-get',
            workspaceHash: wsHash,
            projectKey: 'p',
            fileName: 'bad-get-only.md',
            displayPath: 'p/memory/bad-get-only.md'
          }
        },
        {
          op: 'upsert',
          key: 'p/high-mis.md',
          reason: '导入高误送记忆',
          record: {
            title: 'high-mis-ext',
            body: '高频误送待降档的外部记忆。',
            memoryType: 'project',
            keywords: ['misdelivery-kw'],
            externalRef: join(env.root, 'high-mis.md'),
            contentHash: 'h-mis',
            workspaceHash: wsHash,
            projectKey: 'p',
            fileName: 'high-mis.md',
            displayPath: 'p/memory/high-mis.md'
          }
        }
      ], { dataDir: env.dataDir, importer: 'claude', now: baseTs });
      assert.equal(ins.skipped, false);
      const [idDsh, idGet, idBadGet, idMis] = ins.results.map((r) => r.id);

      withEvolutionWriteTransaction((db) => {
        // 1. idDsh: 15 次 dsh_* 不可归因送达 + 0 使用
        for (let i = 0; i < 15; i += 1) {
          insertMemoryEventInTx(db, {
            memoryId: idDsh,
            eventType: 'delivered',
            channel: i % 2 === 0 ? 'dsh_session_start' : 'dsh_keyword',
            conversationId: `dsh-conv-${i}`,
            workspaceHash: wsHash
          }, { now: baseTs + 1000 + i * 1000 });
        }
        // 2. idGet: 12 次 session_start + 1 次已关联会话的 memory_get + 1 次配对 used(channel='memory_get')（验证不翻倍）
        for (let i = 0; i < 12; i += 1) {
          insertMemoryEventInTx(db, {
            memoryId: idGet,
            eventType: 'delivered',
            channel: 'session_start',
            conversationId: `ag-conv-${i}`,
            workspaceHash: wsHash
          }, { now: baseTs + 2000 + i * 1000 });
        }
        insertMemoryEventInTx(db, {
          memoryId: idGet,
          eventType: 'delivered',
          channel: 'memory_get',
          conversationId: 'ag-conv-1',
          workspaceHash: wsHash,
          detail: { receiptConflict: false }
        }, { now: baseTs + 30_000 });
        insertMemoryEventInTx(db, {
          memoryId: idGet,
          eventType: 'used',
          channel: 'memory_get',
          conversationId: 'ag-conv-1',
          workspaceHash: wsHash
        }, { now: baseTs + 30_500 });

        // 2b. idBadGet 反例：12 次 session_start + 冲突 memory_get + 空会话 memory_get + 损坏 detail_json（必须保持 used=0 且入 C 桶、不得抛 malformed JSON）
        for (let i = 0; i < 12; i += 1) {
          insertMemoryEventInTx(db, {
            memoryId: idBadGet,
            eventType: 'delivered',
            channel: 'session_start',
            conversationId: `bad-conv-${i}`,
            workspaceHash: wsHash
          }, { now: baseTs + 2500 + i * 1000 });
        }
        insertMemoryEventInTx(db, {
          memoryId: idBadGet,
          eventType: 'delivered',
          channel: 'memory_get',
          conversationId: 'bad-conv-1',
          workspaceHash: wsHash,
          detail: { receiptConflict: true }
        }, { now: baseTs + 31_000 });
        insertMemoryEventInTx(db, {
          memoryId: idBadGet,
          eventType: 'delivered',
          channel: 'memory_get',
          conversationId: '',
          workspaceHash: wsHash
        }, { now: baseTs + 32_000 });
        db.prepare(`
          INSERT INTO memory_events (memory_id, ts, event_type, conversation_id, parent_conversation_id, is_subsession, channel, workspace_hash, detail_json)
          VALUES (?, ?, 'delivered', 'bad-conv-3', '', 0, 'memory_get', ?, '{bad-json')
        `).run(idBadGet, baseTs + 33_000, wsHash);

        // 3. idMis: 10 次 context_reminder 送达 + 4 次 misdelivered
        for (let i = 0; i < 10; i += 1) {
          insertMemoryEventInTx(db, {
            memoryId: idMis,
            eventType: 'delivered',
            channel: 'context_reminder',
            conversationId: `mis-conv-${i}`,
            workspaceHash: wsHash
          }, { now: baseTs + 40_000 + i * 1000 });
        }
        for (let i = 0; i < 4; i += 1) {
          insertMemoryEventInTx(db, {
            memoryId: idMis,
            eventType: 'misdelivered',
            channel: 'context_reminder',
            conversationId: `mis-conv-${i}`,
            workspaceHash: wsHash,
            detail: { deliveredMs: baseTs + 40_000 + i * 1000 }
          }, { now: baseTs + 60_000 + i * 1000 });
        }
      }, { dataDir: env.dataDir, now: baseTs + 80_000 });

      const first = auditMemoriesSixBuckets({
        workspaceRoot: env.repoDir,
        scope: 'all',
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir,
        now: nowMs
      });

      // idDsh 不应误入 C 桶（应因从未核验进入 E 桶）
      assert.equal(first.totalInspected, 4, '存在损坏 detail_json 也不得静默清空 6 桶结果');
      assert.equal(first.buckets.C_zombie.some((x) => x.id === idDsh), false, '跨宿主 dsh_* 渠道送达不得误判为 C 桶僵尸');
      const dshInE = first.buckets.E_staleReview.find((x) => x.id === idDsh);
      assert.ok(dshInE, '未核验的 DSH 外部记忆应进入 E 桶待核验');
      assert.equal(dshInE.stats.unattributableDelivered, 15);
      assert.equal(dshInE.stats.attributableDelivered, 0);

      // idGet 有效使用校准后直通 F 桶（F_healthyCount === 1）
      assert.equal(first.buckets.C_zombie.some((x) => x.id === idGet), false, '已有确认 memory_get 的记忆不得误判为 C 桶僵尸');
      assert.equal(first.buckets.E_staleReview.some((x) => x.id === idGet), false, '已有有效使用的记忆不入 E 桶');
      assert.equal(first.counts.F_healthy, 1, '仅有 idGet 应直通 F 桶');

      // idBadGet 反例：冲突/空会话/损坏 JSON 的 memory_get 全部忽略，used === 0 且精准落入 C_zombie
      const badGetInC = first.buckets.C_zombie.find((x) => x.id === idBadGet);
      assert.ok(badGetInC, '仅有冲突/空会话/损坏 JSON memory_get 的记忆须落入 C 桶');
      assert.equal(badGetInC.stats.used, 0);

      // idMis 初始为 T2 命中 A 桶并建议降档，摘要计数一致为 1
      assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [idMis] })[0].tier, 'T2');
      assert.equal(first.externalSummary.highMisdelivery, 1);
      const misInA = first.buckets.A_anomaly.find((x) => x.id === idMis);
      assert.ok(misInA && misInA.suggestedAction === 'downgrade');

      // 执行核验与降档后复检；并模拟降档前送达的 3 个在途旧会话在降档后结单写入 misdelivered
      const verifyNow = nowMs + 1000;
      assert.equal(verifyMemoryEntry({ id: idDsh, reviewDueDays: 90, reason: '核验' }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome, now: verifyNow }).ok, true);
      assert.equal(downgradeMemoryTier({ id: idMis, toTier: 'T1', reason: '降档消噪' }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome, now: verifyNow }).ok, true);
      assert.equal(verifyMemoryEntry({ id: idMis, reviewDueDays: 90, reason: '降档后核验' }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome, now: verifyNow + 500 }).ok, true);
      withEvolutionWriteTransaction((db) => {
        // 降档后仅 1 次新送达，但 3 个降档前（baseTs+45_000）送达的在途旧会话于降档后结单
        insertMemoryEventInTx(db, {
          memoryId: idMis,
          eventType: 'delivered',
          channel: 'session_start',
          conversationId: 'post-adj-normal-1',
          workspaceHash: wsHash
        }, { now: verifyNow + 1000 });
        for (let i = 0; i < 3; i += 1) {
          insertMemoryEventInTx(db, {
            memoryId: idMis,
            eventType: 'misdelivered',
            channel: 'context_reminder',
            conversationId: `inflight-old-${i}`,
            workspaceHash: wsHash,
            detail: { deliveredMs: baseTs + 45_000 + i * 100 }
          }, { now: verifyNow + 1200 + i * 100 });
        }
      }, { dataDir: env.dataDir, now: verifyNow + 1800 });

      const second = auditMemoriesSixBuckets({
        workspaceRoot: env.repoDir,
        scope: 'all',
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir,
        now: verifyNow + 2000
      });
      assert.equal(second.buckets.A_anomaly.some((x) => x.id === idMis), false, '降档前送达的在途旧会话结单不得把刚降档的记忆打回 A 桶');
      assert.equal(second.buckets.C_zombie.some((x) => x.id === idMis), false, '核验后未新增 >=10 次零使用送达不误入 C 桶');
      assert.equal(second.buckets.E_staleReview.some((x) => x.id === idDsh), false, '核验后 idDsh 应直通 F 桶');
      assert.equal(second.externalSummary.highMisdelivery, 0);

      // 若降档后新送达仍继续发生 >=3 次高误送，须重新拦截进 A 桶并升级建议为 dismiss
      withEvolutionWriteTransaction((db) => {
        for (let i = 0; i < 4; i += 1) {
          const delTs = verifyNow + 5000 + i * 1000;
          insertMemoryEventInTx(db, {
            memoryId: idMis,
            eventType: 'delivered',
            channel: 'context_reminder',
            conversationId: `post-mis-${i}`,
            workspaceHash: wsHash
          }, { now: delTs });
          insertMemoryEventInTx(db, {
            memoryId: idMis,
            eventType: 'misdelivered',
            channel: 'context_reminder',
            conversationId: `post-mis-${i}`,
            workspaceHash: wsHash,
            detail: { deliveredMs: delTs }
          }, { now: verifyNow + 10_000 + i * 1000 });
        }
      }, { dataDir: env.dataDir, now: verifyNow + 20_000 });

      const third = auditMemoriesSixBuckets({
        workspaceRoot: env.repoDir,
        scope: 'all',
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir,
        now: verifyNow + 25_000
      });
      const misAgain = third.buckets.A_anomaly.find((x) => x.id === idMis);
      assert.ok(misAgain && misAgain.suggestedAction === 'dismiss', '降档后继续高频误送应重新入 A 桶并建议 dismiss');
    } finally {
      env.cleanup();
    }
  });

  it('回归防线：外部有效记忆归因保留安全 externalRef 路径，read_file 读取外源可归因为 memory_file', () => {
    const env = makeTempEnv();
    try {
      const wsHash = workspaceHash(env.repoDir);
      const claudeDir = join(env.homeDir, '.claude');
      const memDir = join(claudeDir, 'projects', 'demo-proj', 'memory');
      mkdirSync(memDir, { recursive: true });
      const extFile = join(memDir, 'deploy-guide.md');
      writeFileSync(extFile, '---\nname: deploy-guide\ntype: project\n---\n部署前先校验镜像。\n');

      // 启用 claude 外部导入开关（落盘到 dataDir 绑定的隔离 tiangongHome）
      assert.equal(setExternalSourceEnabled('claude', true, {
        dataDir: env.dataDir,
        homeDir: env.homeDir,
        claudeConfigDir: claudeDir
      }).ok, true);

      const nowMs = Date.now();
      const createdMs = nowMs - 3600_000;
      const ins = applyExternalImportOps([{
        op: 'upsert',
        key: 'demo-proj/deploy-guide.md',
        reason: '导入',
        record: {
          title: 'deploy-guide',
          body: '部署前先校验镜像。',
          memoryType: 'project',
          tier: 'T1',
          externalRef: extFile,
          contentHash: 'h-deploy',
          workspaceHash: wsHash,
          projectKey: 'demo-proj',
          fileName: 'deploy-guide.md',
          displayPath: 'demo-proj/memory/deploy-guide.md'
        }
      }], { dataDir: env.dataDir, importer: 'claude', now: createdMs });
      const extId = ins.results[0].id;

      // readScanMemories 应为 active 外部记忆保留安全 externalRef 作为 filePath
      const db = openEvolutionDb({ dataDir: env.dataDir, readOnly: true });
      let scanMem;
      try {
        const mems = readScanMemories(db, { dataDir: env.dataDir, wsHash, nowMs });
        scanMem = mems.get(extId);
      } finally {
        db.close();
      }
      assert.ok(scanMem, '启用外部源后应纳入归因');
      assert.equal(scanMem.filePath, extFile);

      // 构造隔离转录：会话送达后调用 read_file 读取外部源文件（Windows 盘符小写差异亦须命中）
      const agRoot = join(env.root, 'ag-root');
      const cid = 'conv-ext-file-read-1';
      const logDir = join(agRoot, 'brain', cid, '.system_generated', 'logs');
      mkdirSync(logDir, { recursive: true });
      const deliveryTs = createdMs + 60_000;
      const readCallTs = deliveryTs + 5000;
      const readDoneTs = deliveryTs + 6000;
      const closeTs = deliveryTs + 10_000;
      const readPathInput = process.platform === 'win32'
        ? extFile.replace(/\\/g, '/').replace(/^([A-Z]):/, (_, d) => `${d.toLowerCase()}:`)
        : extFile;
      writeFileSync(join(logDir, 'transcript.jsonl'), [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          ts: readCallTs,
          status: 'DONE',
          tool_calls: [{ id: 'tc-read-ext', name: 'read_file', arguments: JSON.stringify({ Path: readPathInput }) }]
        }),
        JSON.stringify({
          type: 'GENERIC',
          ts: readDoneTs,
          status: 'DONE',
          tool_call_id: 'tc-read-ext',
          content: 'Showing lines 1-5 of 5\n部署前先校验镜像。'
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          ts: closeTs,
          status: 'DONE',
          content: '已按部署文档完成镜像校验并结束。'
        })
      ].join('\n'));

      const facts = inspectDeliveredConversation({
        root: agRoot,
        cid,
        scope: { workspaceRoot: env.repoDir, workspaceHash: wsHash, pending: false },
        summary: { status: 'CASCADE_RUN_STATUS_IDLE', isRunning: false, killed: false, lastModifiedMs: closeTs },
        participants: [{ id: extId, first: { ts: deliveryTs, channel: 'session_start' }, memory: scanMem, reminders: [] }],
        nowMs: closeTs + 20 * 60_000
      });
      assert.ok(facts, '应解析出转录归因结果');
      const extUses = facts.uses.get(extId) || [];
      assert.equal(extUses.some((u) => u.relation === 'memory_file'), true, 'read_file 读取外部记忆源文件应归因为 memory_file');

      // 历史回放边界 1：paused/dismissed 停用窗口内不可归因，恢复后恢复可用
      const pauseTs = closeTs + 30_000;
      const resumeTs = closeTs + 60_000;
      const dismissTs = closeTs + 90_000;
      const restoreTs = closeTs + 120_000;
      const convertTs = closeTs + 150_000;
      applyExternalImportOps([{ op: 'state', ids: [extId], state: 'paused', reason: 'test_pause' }], { dataDir: env.dataDir, importer: 'claude', now: pauseTs });
      applyExternalImportOps([{ op: 'state', ids: [extId], state: 'active', reason: 'test_resume' }], { dataDir: env.dataDir, importer: 'claude', now: resumeTs });
      assert.equal(dismissExternalMemory({ id: extId, reason: '临时停用' }, { dataDir: env.dataDir, now: dismissTs }).ok, true);
      assert.equal(restoreExternalMemory({ id: extId, reason: '恢复启用' }, { dataDir: env.dataDir, now: restoreTs }).ok, true);

      // 历史回放边界 2：convert 转为原生后，历史外部窗口仍保留原 externalRef，不混入新原生路径
      const convRes = convertExternalMemory({ id: extId, workspaceRoot: env.repoDir }, { dataDir: env.dataDir, now: convertTs });
      assert.equal(convRes.ok, true);
      const nativeFile = convRes.filePath;
      assert.ok(nativeFile && nativeFile !== extFile);

      const db2 = openEvolutionDb({ dataDir: env.dataDir, readOnly: true });
      let convertedMem;
      try {
        convertedMem = readScanMemories(db2, { dataDir: env.dataDir, wsHash, nowMs: convertTs + 5000 }).get(extId);
      } finally {
        db2.close();
      }
      assert.ok(convertedMem);
      assert.equal(triggersAt(convertedMem, deliveryTs).filePath, extFile, 'convert 前历史窗口须保留原外部路径');
      assert.equal(triggersAt(convertedMem, pauseTs + 5000).unavailable, true, 'paused 停用窗口须判 unavailable');
      assert.equal(triggersAt(convertedMem, resumeTs + 5000).unavailable, undefined, '恢复 active 窗口应重新可用');
      assert.equal(triggersAt(convertedMem, dismissTs + 5000).unavailable, true, 'dismiss 停用窗口须判 unavailable');
      assert.equal(triggersAt(convertedMem, restoreTs + 5000).filePath, extFile, 'restore 后 convert 前仍应为原外部路径');
      assert.equal(triggersAt(convertedMem, convertTs + 1000).filePath, nativeFile, 'convert 后窗口应切至新原生路径');
    } finally {
      env.cleanup();
    }
  });

  it('回归防线：三技能去偏移闭环（audit 正交作用域/byProject/topicClusters、init gitignore 与死链预检、sync 二级模块/未提交/记忆死链/未建档拒推）', () => {
    const env = makeTempEnv();
    try {
      const otherRepo = join(env.root, 'other-repo');
      mkdirSync(otherRepo, { recursive: true });
      mkdirSync(join(env.repoDir, 'src', 'core'), { recursive: true });
      mkdirSync(join(env.repoDir, 'docs'), { recursive: true });
      writeFileSync(join(env.repoDir, 'src', 'core', 'main.mjs'), 'export const ok = 1;\n');
      writeFileSync(join(env.repoDir, 'AGENTS.md'), '# Repo\n');
      writeFileSync(join(env.repoDir, '.gitignore'), '.tiangong/*\n');
      writeFileSync(join(env.repoDir, 'docs', 'stale-guide.md'), '# 旧指南\n\n参考 `src/core/removed-helper.mjs`。\n');
      initGitRepo(env.repoDir);
      gitCommitAll(env.repoDir, 'init repo with gitignore and broken doc');

      // 1. 造两项目记忆 + 3 条同前缀碎片簇验证 audit 作用域正交、byProject 与 topicClusters
      const curMem = saveMemory({
        scope: 'project',
        type: 'lesson',
        title: '当前项目有效记忆',
        body: '入口位于 `src/core/main.mjs`。',
        why: '验证当前项目作用域',
        howToApply: '改动 core 时',
        workspaceRoot: env.repoDir
      }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      const otherNative = saveMemory({
        scope: 'project',
        type: 'lesson',
        title: '其他项目原生记忆不应被 all 漏检',
        body: '属于另一个仓库的原生项目记忆。',
        why: '验证全库扫描不漏其他项目原生记忆',
        howToApply: '在其他仓库开发时',
        workspaceRoot: otherRepo
      }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      const otherWsHash = workspaceHash(otherRepo);
      const fragIns = applyExternalImportOps([
        { op: 'upsert', key: 'o/export-1.md', reason: '导入', record: { title: 'problem-export-gridlines', body: '网格线规则', memoryType: 'project', externalRef: join(env.root, 'e1.md'), contentHash: 'e1', workspaceHash: otherWsHash, projectKey: 'o', fileName: 'e1.md', displayPath: 'o/e1.md' } },
        { op: 'upsert', key: 'o/export-2.md', reason: '导入', record: { title: 'problem-export-freeze', body: '冻结表头规则', memoryType: 'project', externalRef: join(env.root, 'e2.md'), contentHash: 'e2', workspaceHash: otherWsHash, projectKey: 'o', fileName: 'e2.md', displayPath: 'o/e2.md' } },
        { op: 'upsert', key: 'o/export-3.md', reason: '导入', record: { title: 'problem-export-borders', body: '合并边框规则', memoryType: 'project', externalRef: join(env.root, 'e3.md'), contentHash: 'e3', workspaceHash: otherWsHash, projectKey: 'o', fileName: 'e3.md', displayPath: 'o/e3.md' } }
      ], { dataDir: env.dataDir, importer: 'claude' });
      assert.equal(curMem.ok && otherNative.ok && !fragIns.skipped, true);

      // CLI 带 --workspace 且不传 --scope 默认聚焦 project，不卷入其他项目
      const cliDefaultProj = runContextOpsCli([
        'audit', '--workspace', env.repoDir,
        '--data-dir', env.dataDir, '--home', env.tiangongHome, '--json'
      ]);
      const projReport = JSON.parse(cliDefaultProj.stdout);
      assert.equal(projReport.scope, 'project');
      assert.equal(projReport.memories.totalInspected, 1, '带 --workspace 默认仅聚焦当前项目记忆');

      // 显式 --scope all 真正覆盖全库（含 otherRepo 原生记忆 + 3 条外部碎片），输出 byProject 与 topicClusters
      const allAudit = auditMemoriesSixBuckets({
        workspaceRoot: env.repoDir,
        scope: 'all',
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir
      });
      assert.equal(allAudit.totalInspected, 5, '--scope all 必须纳入其他项目原生记忆与外部记忆');
      assert.equal(allAudit.byProject.length, 2);
      const otherProjRow = allAudit.byProject.find((p) => p.workspaceHash === otherWsHash);
      assert.ok(otherProjRow && otherProjRow.nativeActive === 1 && otherProjRow.externalActive === 3);
      const cluster = allAudit.topicClusters.find((c) => c.clusterKey === 'problem-export');
      assert.ok(cluster && cluster.count === 3, '同前缀 >=3 条外部碎片应自动聚成可合并簇');

      // --scope global 仅扫全局，不混入项目外部记忆
      const globalAudit = auditMemoriesSixBuckets({
        scope: 'global',
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir
      });
      assert.equal(globalAudit.totalInspected, 0, '无全局记忆时 --scope global 不应混入跨项目外部记忆');

      // audit --scope project 传入不存在工作区须返回错误而非静默 healthy；越界 path 触发器不越界探测或误报死链
      const invalidAuditCli = runContextOpsCli([
        'audit', '--workspace', join(env.root, 'does-not-exist-ws'), '--scope', 'project',
        '--data-dir', env.dataDir, '--home', env.tiangongHome, '--json'
      ]);
      assert.notEqual(invalidAuditCli.exitCode, 0, '无效 --workspace 须返回非 0 退出码');
      assert.equal(JSON.parse(invalidAuditCli.stdout).ok, false);

      const outsideTriggerMem = saveMemory({
        scope: 'project',
        type: 'lesson',
        title: '越界路径触发器安全防护测试',
        body: '正常描述，不含死链正文。',
        why: '验证 B 桶 path 触发器不越界探测工作区外文件',
        howToApply: '核对边界时',
        workspaceRoot: env.repoDir
      }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(outsideTriggerMem.ok, true);
      withEvolutionWriteTransaction((db) => {
        db.prepare("INSERT INTO memory_triggers (memory_id, kind, value, evidence_json, created_ms) VALUES (?, 'path', '../../outside-missing-file.mjs', '{}', ?)").run(outsideTriggerMem.id, Date.now());
      }, { dataDir: env.dataDir });
      const safePathAudit = auditMemoriesSixBuckets({
        workspaceRoot: env.repoDir,
        scope: 'project',
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir
      });
      assert.equal(safePathAudit.buckets.B_brokenAnchor.some((x) => x.id === outsideTriggerMem.id), false, '越界 path 触发器不应越界探测并误报死链');

      // 2. init 预览检出 .gitignore 忽略冲突、候选文档死链、存量项目记忆数
      const initPreview = runProjectInit(env.repoDir, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(initPreview.ok, true);
      assert.equal(initPreview.plan.ignoredByGit.includes('.tiangong/project-map.md'), true);
      assert.equal(initPreview.plan.recommendLocalOnly, true);
      assert.equal(initPreview.plan.suggestAgentsLink, false, '地图被 gitignore 忽略时不应建议写入 AGENTS.md 引用');
      assert.equal(initPreview.plan.existingProjectMemoriesCount, 2);
      assert.equal(initPreview.plan.brokenCandidateDocs.some((d) => d.file === 'docs/stale-guide.md' && d.brokenPaths.includes('src/core/removed-helper.mjs')), true);

      // 3. 未建档直接 sync --advance-watermark 必须阻断空推水位
      const uninitSync = runProjectSync(env.repoDir, { advanceWatermark: true, dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(uninitSync.initialized, false);
      assert.equal(uninitSync.actions.watermarkAdvanced, false);
      assert.equal(uninitSync.actions.watermarkBlockedReason, 'not_initialized');

      // 4. --local-only 建档并填实语义区后锁定水位 -> 测二级模块目录漂移 + 未提交首行前导空格保真 + 项目记忆断链 + 失效 L2 源
      const applied = runProjectInit(env.repoDir, { apply: true, localOnly: true, dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(applied.ok, true);
      const privMap = join(env.tiangongHome, 'state', 'projects', workspaceHash(env.repoDir), 'project-map.md');
      const mapRaw = readFileSync(privMap, 'utf8');
      writeFileSync(privMap, mapRaw.replace(
        new RegExp(`${PROJECT_MAP_SEMANTIC_START}[\\s\\S]*?${PROJECT_MAP_SEMANTIC_END}`),
        `${PROJECT_MAP_SEMANTIC_START}\n## 架构语义区\n- 核心入口稳定。\n${PROJECT_MAP_SEMANTIC_END}`
      ));
      runProjectSync(env.repoDir, { advanceWatermark: true, localOnly: true, dataDir: env.dataDir, tiangongHome: env.tiangongHome });

      // 优先修改已跟踪首文件 AGENTS.md（确保 porcelain 首行以空格开头 " M AGENTS.md"），并新增二级模块、删 main.mjs、新增未提交文档
      writeFileSync(join(env.repoDir, 'AGENTS.md'), '# Repo updated\n');
      mkdirSync(join(env.repoDir, 'src', 'billing'), { recursive: true });
      writeFileSync(join(env.repoDir, 'src', 'billing', 'ledger.mjs'), 'export const b = 1;\n');
      writeFileSync(join(env.repoDir, 'docs', 'uncommitted.md'), '# 未提交文档\n');
      rmSync(join(env.repoDir, 'src', 'core', 'main.mjs'));
      writePrivateProjectDocsConfig(env.repoDir, {
        enabled: true,
        sources: [{ path: 'docs', mode: 'auto' }, { path: 'docs/deleted-dir', mode: 'auto' }]
      }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });

      const driftSync = runProjectSync(env.repoDir, { localOnly: true, dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(driftSync.drift.addedModuleDirs.includes('src/billing'), true, '二级业务模块目录新增须触发漂移');
      assert.equal(driftSync.drift.uncommittedChanges.some((u) => u.path === 'AGENTS.md' && u.status === 'M'), true, 'porcelain 首行前导空格不得截断 AGENTS.md 首字符');
      assert.equal(driftSync.drift.uncommittedChanges.some((u) => u.path === 'src/core/main.mjs' && u.status === 'D'), true, 'porcelain 前导空格删除行须完整保留路径');
      assert.equal(driftSync.drift.uncommittedChanges.some((u) => u.path === 'docs/uncommitted.md'), true, '工作区未提交变更须被感知');
      assert.equal(driftSync.drift.brokenMemoryAnchors.some((m) => m.id === curMem.id && m.brokenPaths.includes('src/core/main.mjs')), true, '项目活跃记忆路径断链须被 sync 检出');
      assert.equal(driftSync.drift.missingDocSources.some((s) => s.path === 'docs/deleted-dir'), true, '失效 L2 文档源须被 sync 检出');
      assert.equal(driftSync.drift.needsSemanticUpdate, true);

      // 5. 旧水位缺少 moduleDirs 字段时兼容平滑降级，不误报全部存量模块为新增
      const wmPath = join(env.tiangongHome, 'state', 'projects', workspaceHash(env.repoDir), 'project-sync.json');
      const oldWm = JSON.parse(readFileSync(wmPath, 'utf8'));
      delete oldWm.moduleDirs;
      writeFileSync(wmPath, JSON.stringify(oldWm, null, 2));
      const legacySync = runProjectSync(env.repoDir, { localOnly: true, dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.deepEqual(legacySync.drift.addedModuleDirs, [], '旧水位缺 moduleDirs 时不应误报存量模块新增');
    } finally {
      env.cleanup();
    }
  });

  it('apply-memory-actions 直接落盘全局修订与共享清理不产生收件箱提案，且硬档 T3 提前阻断死提案', () => {
    const env = makeTempEnv();
    try {
      const ctx = { dataDir: env.dataDir, tiangongHome: env.tiangongHome, homeDir: env.homeDir };
      const countPendingInbox = () => {
        const db = openEvolutionDb({ dataDir: env.dataDir, readOnly: true });
        if (!db) return 0;
        try {
          return Number(db.prepare("SELECT COUNT(*) AS cnt FROM evolution_inbox WHERE status = 'pending'").get().cnt || 0);
        } finally {
          db.close();
        }
      };

      // 1. 准备全局软档异常记忆（not_holding）+ 全局硬档 T3 异常记忆 + 仓库共享记忆
      const globalSoft = upsertProjectMemory({
        scope: 'global',
        sourceType: 'native',
        memoryType: 'lesson',
        tier: 'T2',
        health: 'not_holding',
        title: '全局软档异常规范',
        guidance: '旧版冗长正文，含过宽触发器。',
        why: '测试零提案直接修订',
        howToApply: '执行命令前',
        triggers: [
          { kind: 'error_category', value: 'test_failure' },
          { kind: 'error_category', value: 'module_not_found' }
        ]
      }, { dataDir: env.dataDir });
      const globalHard = upsertProjectMemory({
        scope: 'global',
        sourceType: 'native',
        memoryType: 'lesson',
        tier: 'T3',
        health: 'not_holding',
        title: '全局硬档 T3 规范',
        guidance: '绑定硬守卫不可直接覆盖正文。',
        why: '硬档安全保护',
        howToApply: '运行命令前'
      }, { dataDir: env.dataDir });

      mkdirSync(join(env.repoDir, '.tiangong'), { recursive: true });
      const sharedFile = join(env.repoDir, '.tiangong', 'memory.json');
      writeFileSync(sharedFile, JSON.stringify({
        version: 1,
        entries: [
          { title: '待迁移共享经验', guidance: '后续将沉淀进 AGENTS.md', category: 'lesson' },
          { title: '保留共享经验', guidance: '继续留在 memory.json', category: 'lesson' }
        ]
      }, null, 2));
      const wsHash = workspaceHash(env.repoDir);
      const sharedMem = upsertProjectMemory({
        scope: 'project_shared',
        workspaceHash: wsHash,
        sourceType: 'native',
        memoryType: 'lesson',
        tier: 'T2',
        title: '待迁移共享经验',
        guidance: '后续将沉淀进 AGENTS.md'
      }, { dataDir: env.dataDir });

      // 2. 体检账单对硬档 T3 显式标注 isHardTier 与 review_hard_tier
      const preAudit = auditMemoriesSixBuckets({
        workspaceRoot: env.repoDir,
        scope: 'all',
        ...ctx
      });
      const hardItem = preAudit.buckets.A_anomaly.find((x) => x.id === globalHard.id);
      assert.equal(Boolean(hardItem), true);
      assert.equal(hardItem.isHardTier, true);
      assert.equal(hardItem.suggestedAction, 'review_hard_tier');

      // 3. 硬档 T3 在日常 MCP 与批处理通道均提前返回 CONFLICT，绝不制造死提案
      assert.equal(updateMemory({ id: globalHard.id, body: '强行改写', reason: '测试硬档拦截' }, ctx).code, 'CONFLICT');
      assert.equal(forgetMemory({ id: globalHard.id, reason: '测试硬档删除拦截' }, ctx).code, 'CONFLICT');
      assert.equal(updateMemoryDirect({ id: globalHard.id, body: '强行改写', reason: '测试硬档拦截' }, ctx).code, 'CONFLICT');
      assert.equal(forgetMemoryDirect({ id: globalHard.id, reason: '测试硬档删除拦截' }, ctx).code, 'CONFLICT');
      assert.equal(countPendingInbox(), 0, '硬档拦截后收件箱不得产生死提案');

      // dryRun 同样提前拦下硬档 T3 update/forget
      const dryHard = applyBatchMemoryActions([
        { id: globalHard.id, action: 'update', body: '改写', reason: '预览拦截' }
      ], { ...ctx, dryRun: true });
      assert.equal(dryHard.ok, false);
      assert.equal(dryHard.results[0].code, 'CONFLICT');

      // 4. 仓库共享经验仍在 .tiangong/memory.json 中时，forget 拒绝防止同步复活
      const stillInFile = forgetMemoryDirect({
        id: sharedMem.id,
        workspaceRoot: env.repoDir,
        reason: '未先删文件直接清库'
      }, ctx);
      assert.equal(stillInFile.ok, false);
      assert.equal(stillInFile.code, 'SHARED_STILL_IN_FILE');
      assert.equal(countPendingInbox(), 0);

      // 从 .tiangong/memory.json 移除目标条目后再通过 CLI apply-memory-actions 一次性执行全局 update + 降档 + 共享 forget
      writeFileSync(sharedFile, JSON.stringify({
        version: 1,
        entries: [{ title: '保留共享经验', guidance: '继续留在 memory.json', category: 'lesson' }]
      }, null, 2));

      const actFile = join(env.root, 'kb-direct-actions.json');
      writeFileSync(actFile, JSON.stringify({
        actions: [
          {
            id: globalSoft.id,
            action: 'update',
            toTier: 'T1',
            body: '精炼后的全局正文。',
            triggers: { errorCategories: ['module_not_found'] },
            reason: '移除过宽 test_failure 并精炼正文'
          },
          {
            id: sharedMem.id,
            action: 'forget',
            reason: '已沉淀进 AGENTS.md 并从 .tiangong/memory.json 移除'
          }
        ]
      }));

      const cliRes = runContextOpsCli([
        'apply-memory-actions',
        '--workspace', env.repoDir,
        '--file', actFile,
        '--data-dir', env.dataDir,
        '--home', env.tiangongHome,
        '--json'
      ]);
      assert.equal(cliRes.exitCode, 0);
      const parsedCli = JSON.parse(cliRes.stdout);
      assert.equal(parsedCli.ok, true);
      assert.equal(parsedCli.succeeded, 2);

      // 核心断言：零提案产生！
      assert.equal(countPendingInbox(), 0, 'kb-audit 批复通道落盘全局修订与共享清理绝不能产生收件箱提案');

      // 核验全局软档已直接生效：正文更新、触发器替换、健康状态复位 observing、档位降至 T1
      const updatedGlobal = listProjectMemories({ dataDir: env.dataDir, ids: [globalSoft.id] })[0];
      assert.equal(updatedGlobal.guidance, '精炼后的全局正文。');
      assert.equal(updatedGlobal.tier, 'T1');
      assert.equal(updatedGlobal.health, 'observing', '批复修订后异常健康态须自动复位为 observing');
      assert.deepEqual(
        updatedGlobal.triggers.filter((t) => t.kind === 'error_category').map((t) => t.value),
        ['module_not_found']
      );

      // 核验仓库共享经验已直接清理
      assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [sharedMem.id] }).length, 0);

      // 5. 非假阳性自检：日常 MCP updateMemory 对软档全局记忆仍走提案箱，countPendingInbox 能真测出 +1
      const probeGlobal = upsertProjectMemory({
        scope: 'global',
        sourceType: 'native',
        memoryType: 'lesson',
        tier: 'T1',
        title: '日常提案探针记忆',
        guidance: '旧版正文',
        why: '验证收件箱计数探针',
        howToApply: '测试'
      }, { dataDir: env.dataDir });
      const probeProp = updateMemory({ id: probeGlobal.id, body: '经日常 MCP 提交的修订', reason: '验证日常通道仍走提案' }, ctx);
      assert.equal(probeProp.ok, true);
      assert.equal(probeProp.governance, 'inbox');
      assert.equal(countPendingInbox(), 1, 'countPendingInbox 必须真正读取到 env.dataDir 库中新增的待批提案');

      // 6. 跨仓库 --workspace 错配与坏共享文件/无工作区均 Fail-Closed，严禁绕过 SHARED_STILL_IN_FILE
      const repoB = join(env.root, 'repo-b');
      mkdirSync(join(repoB, '.tiangong'), { recursive: true });
      const repoBSharedFile = join(repoB, '.tiangong', 'memory.json');
      writeFileSync(repoBSharedFile, JSON.stringify({
        version: 1,
        entries: [{ title: 'RepoB 现役共享经验', guidance: '仍在 RepoB 文件中', category: 'lesson' }]
      }, null, 2));
      const wsHashB = workspaceHash(repoB);
      recordWorkspaceMeta(wsHashB, { workspaceRoot: repoB, dataDir: env.dataDir });
      const sharedB = upsertProjectMemory({
        scope: 'project_shared',
        workspaceHash: wsHashB,
        sourceType: 'native',
        memoryType: 'lesson',
        tier: 'T2',
        title: 'RepoB 现役共享经验',
        guidance: '仍在 RepoB 文件中'
      }, { dataDir: env.dataDir });

      // 传入 RepoA 作为 ctx.workspaceRoot 时必须回退核查 RepoB，不可因 RepoA 文件无此条目而放行
      const crossRepoForget = forgetMemoryDirect({
        id: sharedB.id,
        reason: '跨仓误传 RepoA'
      }, { ...ctx, workspaceRoot: env.repoDir });
      assert.equal(crossRepoForget.ok, false);
      assert.equal(crossRepoForget.code, 'SHARED_STILL_IN_FILE');

      // 显式在单条 action 传错 workspaceRoot 返回 WORKSPACE_MISMATCH
      const explicitMismatch = forgetMemoryDirect({
        id: sharedB.id,
        workspaceRoot: env.repoDir,
        reason: '显式传错工作区'
      }, ctx);
      assert.equal(explicitMismatch.ok, false);
      assert.equal(explicitMismatch.code, 'WORKSPACE_MISMATCH');

      // RepoB 的 .tiangong/memory.json 损坏（带 BOM）时必须 Fail-Closed 拒删
      writeFileSync(repoBSharedFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"version":1,"entries":[]}')]));
      const badFileForget = forgetMemoryDirect({ id: sharedB.id, reason: '坏文件测试' }, ctx);
      assert.equal(badFileForget.ok, false);
      assert.equal(badFileForget.code, 'SHARED_FILE_INVALID');

      // 无法定位所属工作区根时必须 Fail-Closed 拒删
      const orphanShared = upsertProjectMemory({
        scope: 'project_shared',
        workspaceHash: 'deadbeef12345678',
        sourceType: 'native',
        memoryType: 'lesson',
        tier: 'T1',
        title: '无工作区元数据共享经验',
        guidance: '测试无根拒删'
      }, { dataDir: env.dataDir });
      const noRootForget = forgetMemoryDirect({ id: orphanShared.id, reason: '无工作区测试' }, ctx);
      assert.equal(noRootForget.ok, false);
      assert.equal(noRootForget.code, 'WORKSPACE_UNRESOLVED');

      // 7. 已归档记忆（status='archived' 但旧 health='not_holding'）不得被 updateMemoryDirect 误复位 health
      const archivedNotHolding = upsertProjectMemory({
        scope: 'project_private',
        workspaceHash: wsHash,
        sourceType: 'native',
        memoryType: 'lesson',
        tier: 'T0',
        status: 'archived',
        health: 'not_holding',
        title: '历史已归档带旧健康态记忆',
        guidance: '旧正文',
        why: '测试归档不误复位',
        howToApply: '测试'
      }, { dataDir: env.dataDir });
      const updArch = updateMemoryDirect({ id: archivedNotHolding.id, body: '修订归档正文', reason: '测归档边界' }, ctx);
      assert.equal(updArch.ok, true);
      assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [archivedNotHolding.id] })[0].health, 'not_holding');
    } finally {
      env.cleanup();
    }
  });

  it('演进收件箱纳入 /kb-audit 盘点与批复直落盘闭环（全作用域透出、兜底/硬档/跨仓保护与混合批处理）', () => {
    const env = makeTempEnv();
    try {
      const wsHash = workspaceHash(env.repoDir);
      recordWorkspaceMeta(wsHash, { workspaceRoot: env.repoDir, dataDir: env.dataDir });
      const otherRepo = join(env.root, 'other-daily-repo');
      mkdirSync(otherRepo, { recursive: true });
      const otherHash = workspaceHash(otherRepo);
      recordWorkspaceMeta(otherHash, { workspaceRoot: otherRepo, dataDir: env.dataDir });

      // 准备一条待降档的活跃记忆（验证记忆 + 收件箱提案可在同一批 actions 中混合处理）
      const activeMem = saveMemory({
        scope: 'project',
        type: 'lesson',
        title: '混合批处理记忆条目',
        body: '用于验证同一批 actions 同时处理记忆降档与收件箱提案裁决。',
        why: '覆盖混合批处理路径',
        howToApply: '测试时',
        triggers: { keywords: ['混合批处理词'] },
        workspaceRoot: env.repoDir
      }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(activeMem.ok, true);

      // 1. 当前项目可正常采纳的语义提案（memory_private）
      const readyProp = createInboxProposal({
        workspaceHash: wsHash,
        targetKind: 'memory_private',
        title: '测试命令须显式传隔离目录',
        rationale: '经核实具备跨会话复用价值',
        evidence: { source: 'manual_note', quotes: ['隔离数据目录'] },
        draftPayload: {
          title: '测试命令须显式传隔离目录',
          guidance: '运行测试脚本时必须传入独立临时目录，避免污染本机配置。',
          category: 'lesson',
          memoryType: 'lesson',
          why: '防止单测污染真实用户数据',
          howToApply: '执行测试命令前检查是否已传入独立 dataDir',
          keywords: ['隔离目录']
        },
        dedupeKey: 'test:ready-private-1'
      }, { dataDir: env.dataDir });
      assert.ok(readyProp.id > 0);

      // 2. 其他工作区的兜底噪音草稿（模拟 #141/#142 correction_fallback 含占位符）
      const fallbackProp = createInboxProposal({
        workspaceHash: otherHash,
        targetKind: 'memory_private',
        title: '用户纠正：界面退化',
        rationale: '用户在会话中纠正了做法（界面退化），请补全后批准',
        evidence: {
          source: 'correction_fallback',
          category: 'ui_regression',
          quotes: ['这版太丑了。']
        },
        draftPayload: {
          title: '用户纠正：界面退化',
          guidance: '用户原话：这版太丑了。',
          category: 'feedback',
          memoryType: 'feedback',
          why: '用户纠正（界面退化）',
          howToApply: '待补充：在什么情况下按纠正后的做法执行'
        },
        dedupeKey: `correction:${otherHash}:ui_regression`
      }, { dataDir: env.dataDir });
      assert.ok(fallbackProp.id > 0);

      // 3. 全局 rule_patch 提案（须面板确认批准，但可直接 reject_proposal）
      const rulePatchProp = createInboxProposal({
        workspaceHash: '',
        targetKind: 'rule_patch',
        title: '常驻规则补丁测试提案',
        rationale: '测试无 approvalHash 拦截',
        evidence: { source: 'memory_health' },
        draftPayload: { target: 'global', text: '测试常驻规则补丁正文。' },
        dedupeKey: 'test:rule-patch-1'
      }, { dataDir: env.dataDir });
      assert.ok(rulePatchProp.id > 0);

      // 4. 指向硬档 T3 记忆的 memory_update 提案（须先在面板降级，不可直批）
      const hardMem = upsertProjectMemory({
        scope: 'global',
        sourceType: 'native',
        memoryType: 'lesson',
        tier: 'T3',
        title: '硬档命令守卫记忆',
        guidance: '受保护硬档正文',
        why: '测试硬档拦截',
        howToApply: '测试'
      }, { dataDir: env.dataDir });
      const hardUpdateProp = createInboxProposal({
        workspaceHash: '',
        targetKind: 'memory_update',
        title: '修订硬档记忆测试提案',
        rationale: '测试硬档 memory_update 拦截',
        evidence: { source: 'manual_memory_change' },
        draftPayload: {
          memoryId: hardMem.id,
          action: 'update',
          patch: { guidance: '试图绕过硬档的正文' },
          reason: '测试'
        },
        dedupeKey: `test:hard-update-${hardMem.id}`
      }, { dataDir: env.dataDir });
      assert.ok(hardUpdateProp.id > 0);

      // 体检验证 A：--scope project 必须覆盖当前项目 + 全局进 items，并显式列出其他工作区提案进 otherProjects
      const projAudit = runUnifiedAssetAudit({
        workspaceRoot: env.repoDir,
        scope: 'project',
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir
      });
      assert.equal(projAudit.ok, true);
      assert.equal(projAudit.status, 'needs_attention');
      assert.equal(projAudit.inbox.totalPending, 4);
      assert.equal(projAudit.inbox.inScopeCount, 3, '当前项目 1 条 + 全局 2 条应纳入 inScope');
      assert.equal(projAudit.inbox.otherProjectsCount, 1, '其他工作区兜底草稿应透出到 otherProjects');
      assert.equal(projAudit.inbox.otherProjects[0].id, fallbackProp.id);
      assert.equal(projAudit.inbox.otherProjects[0].needsRewrite, true);
      assert.equal(projAudit.inbox.otherProjects[0].suggestedAction, 'reject_or_rewrite');
      assert.equal(projAudit.inbox.otherProjects[0].summary.includes('这版太丑了'), true);
      const rpItem = projAudit.inbox.items.find((x) => x.id === rulePatchProp.id);
      assert.equal(rpItem?.panelApprovalRequired, true);
      assert.equal(rpItem?.suggestedAction, 'review_in_panel_or_reject');
      const huItem = projAudit.inbox.items.find((x) => x.id === hardUpdateProp.id);
      assert.equal(huItem?.panelApprovalRequired, true);

      // CLI --text 必须同时展示当前范围与其他工作区待审提案，绝不隐匿
      const cliProjText = runContextOpsCli([
        'audit', '--workspace', env.repoDir, '--scope', 'project', '--text',
        '--data-dir', env.dataDir, '--home', env.tiangongHome
      ]);
      assert.equal(cliProjText.stdout.includes('演进收件箱待审提案'), true);
      assert.equal(cliProjText.stdout.includes(`提案 #${readyProp.id}`), true);
      assert.equal(cliProjText.stdout.includes('其他工作区待审提案'), true);
      assert.equal(cliProjText.stdout.includes(`提案 #${fallbackProp.id}`), true);

      // 体检验证 B：--scope all 将全部 4 条待审提案纳入 items
      const allInbox = auditEvolutionInbox({
        workspaceRoot: env.repoDir,
        scope: 'all',
        dataDir: env.dataDir
      });
      assert.equal(allInbox.totalPending, 4);
      assert.equal(allInbox.inScopeCount, 4);
      assert.equal(allInbox.otherProjectsCount, 0);

      // 保护防线验证（dryRun 与直接执行）：兜底占位符、rule_patch 无凭据、硬档 memory_update、显式跨工作区错绑、退役来源、非法覆写与缺工作区均拦截
      const obsoleteProp = createInboxProposal({
        workspaceHash: wsHash,
        targetKind: 'memory_private',
        title: '旧版蓝图工程经验测试提案',
        rationale: '测试 dryRun 与实跑一致拦截 OBSOLETE_SOURCE',
        evidence: { source: 'engineering_experience' },
        draftPayload: {
          title: '旧版蓝图工程经验测试提案',
          guidance: '旧版蓝图内容',
          category: 'lesson',
          memoryType: 'lesson',
          why: '测试',
          howToApply: '测试'
        },
        dedupeKey: 'test:obsolete-eng-1'
      }, { dataDir: env.dataDir });
      const orphanSharedProp = createInboxProposal({
        workspaceHash: 'deadbeef12345678',
        targetKind: 'memory_shared',
        title: '无工作区映射共享提案',
        rationale: '测试 dryRun 拦截 MISSING_WORKSPACE_ROOT',
        evidence: { source: 'manual_note' },
        draftPayload: {
          title: '无工作区映射共享提案',
          guidance: '共享经验正文',
          category: 'lesson',
          memoryType: 'lesson',
          why: '测试',
          howToApply: '测试'
        },
        dedupeKey: 'test:orphan-shared-1'
      }, { dataDir: env.dataDir });
      assert.ok(obsoleteProp.id > 0 && orphanSharedProp.id > 0);

      const guardChecks = applyContextOpsBatchActions([
        { id: fallbackProp.id, action: 'approve_proposal' },
        { id: rulePatchProp.id, action: 'approve_proposal' },
        { id: hardUpdateProp.id, action: 'approve_proposal' },
        { id: readyProp.id, action: 'approve_proposal', workspaceRoot: otherRepo },
        { id: obsoleteProp.id, action: 'approve_proposal' },
        { id: readyProp.id, action: 'approve_proposal', targetKind: 'invalid_kind' },
        { id: orphanSharedProp.id, action: 'approve_proposal' }
      ], {
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        workspaceRoot: env.repoDir,
        dryRun: true
      });
      assert.equal(guardChecks.ok, false);
      assert.equal(guardChecks.failed, 7);
      assert.equal(guardChecks.results[0].code, 'FALLBACK_NEEDS_REWRITE');
      assert.equal(guardChecks.results[1].code, 'PANEL_APPROVAL_REQUIRED');
      assert.equal(guardChecks.results[2].code, 'CONFLICT');
      assert.equal(guardChecks.results[3].code, 'WORKSPACE_MISMATCH');
      assert.equal(guardChecks.results[4].code, 'OBSOLETE_SOURCE');
      assert.equal(guardChecks.results[5].code, 'INVALID_TARGET_OVERRIDE');
      assert.equal(guardChecks.results[6].code, 'MISSING_WORKSPACE_ROOT');

      // 混合批复执行（记忆降档 + 采纳有效提案 + 驳回噪音兜底草稿/rule_patch/硬档/退役/无根旧提案）通过 CLI 落盘
      const actionsFile = join(env.root, 'inbox-actions.json');
      writeFileSync(actionsFile, JSON.stringify({
        actions: [
          { id: activeMem.id, action: 'downgrade', toTier: 'T1', reason: '混合批处理降档' },
          { id: readyProp.id, action: 'approve_proposal', reason: '核实有效直接采纳' },
          { id: fallbackProp.id, action: 'reject_proposal', reason: '一次性生图噪音草稿，忽略' },
          { id: rulePatchProp.id, action: 'reject_proposal', reason: '放弃该补丁提案' },
          { id: hardUpdateProp.id, action: 'reject_proposal', reason: '放弃硬档更新提案' },
          { id: obsoleteProp.id, action: 'reject_proposal', reason: '放弃已退役来源提案' },
          { id: orphanSharedProp.id, action: 'reject_proposal', reason: '放弃无工作区共享提案' }
        ]
      }, null, 2));
      const cliApply = runContextOpsCli([
        'apply-memory-actions',
        '--workspace', env.repoDir,
        '--file', actionsFile,
        '--text',
        '--data-dir', env.dataDir,
        '--home', env.tiangongHome
      ]);
      assert.equal(cliApply.exitCode, 0, `混合批处理应成功: ${cliApply.stdout}\n${cliApply.stderr}`);
      assert.equal(cliApply.stdout.includes('总计 7｜成功 7｜失败 0'), true);
      assert.equal(cliApply.stdout.includes(`提案 #${readyProp.id} [approve_proposal] 成功`), true);
      assert.equal(cliApply.stdout.includes(`提案 #${fallbackProp.id} [reject_proposal] 成功`), true);

      // 验证数据库真实落盘状态：记忆降为 T1、readyProp 已生成活跃记忆、其余均已 rejected、收件箱 pending 归零
      assert.equal(listProjectMemories({ dataDir: env.dataDir, ids: [activeMem.id] })[0].tier, 'T1');
      assert.equal(listInboxProposals({ dataDir: env.dataDir, proposalId: readyProp.id })[0].status, 'approved');
      assert.equal(listInboxProposals({ dataDir: env.dataDir, proposalId: fallbackProp.id })[0].status, 'rejected');
      const newlyApproved = listProjectMemories({ dataDir: env.dataDir, workspaceHash: wsHash })
        .find((m) => m.title === '测试命令须显式传隔离目录');
      assert.ok(newlyApproved && newlyApproved.status === 'active', '采纳的提案必须真实落地为活跃记忆');

      // 重复处理已落盘提案须返回 PROPOSAL_CHANGED，不可覆盖或静默成功
      const dupRes = applyContextOpsBatchActions([
        { id: fallbackProp.id, action: 'reject_proposal' },
        { id: readyProp.id, action: 'approve_proposal' }
      ], { dataDir: env.dataDir, workspaceRoot: env.repoDir });
      assert.equal(dupRes.failed, 2);
      assert.equal(dupRes.results[0].code, 'PROPOSAL_CHANGED');
      assert.equal(dupRes.results[1].code, 'PROPOSAL_CHANGED');

      // 重跑 audit 验真收件箱清零
      const afterAudit = runUnifiedAssetAudit({
        workspaceRoot: env.repoDir,
        scope: 'all',
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir
      });
      assert.equal(afterAudit.inbox.totalPending, 0);
      assert.equal(afterAudit.inbox.inScopeCount, 0);
      assert.equal(afterAudit.inbox.otherProjectsCount, 0);

      // 自然语言唤醒收件箱正反例：命中天工/演进收件箱，不误触外部邮箱
      assert.deepEqual(detectKbIntent('审查一下天工当前的收件箱'), { mode: 'audit', explicit: false });
      assert.deepEqual(detectKbIntent('帮我清理演进收件箱和记忆'), { mode: 'audit', explicit: false });
      assert.equal(detectKbIntent('帮我清理 Gmail 收件箱'), null, '外部邮件收件箱不得误唤醒 /kb-audit');
      assert.equal(
        evaluatePortableKbAwakening({ cwd: env.repoDir, prompt: '清理演进收件箱', guardSettings: { enabled: true } })?.mode,
        'audit'
      );
      assert.equal(
        evaluatePortableKbAwakening({ cwd: env.repoDir, prompt: '审查一下天工当前的收件箱', guardSettings: { enabled: true } })?.mode,
        'audit'
      );
      assert.equal(
        evaluatePortableKbAwakening({ cwd: env.repoDir, prompt: '不要整理记忆', guardSettings: { enabled: true } }),
        null
      );
      assert.equal(
        evaluatePortableKbAwakening({ cwd: env.repoDir, prompt: '先不审查演进收件箱', guardSettings: { enabled: true } }),
        null
      );
      assert.equal(
        evaluatePortableKbAwakening({ cwd: env.repoDir, prompt: '清理 Gmail 收件箱', guardSettings: { enabled: true } }),
        null
      );
    } finally {
      env.cleanup();
    }
  });

  it('仓库存在 SECURITY.md / docs/DESIGN.md 等原则文档时 inspectProjectStructure 与 audit 正常解析不报 relative 类型错', () => {
    const env = makeTempEnv();
    try {
      initGitRepo(env.repoDir);
      mkdirSync(join(env.repoDir, 'docs'), { recursive: true });
      writeFileSync(join(env.repoDir, 'SECURITY.md'), '# Security Policy\n', 'utf8');
      writeFileSync(join(env.repoDir, 'docs', 'DESIGN.md'), '# Design Principles\n', 'utf8');
      writeFileSync(join(env.repoDir, 'README.md'), '# Demo\n', 'utf8');
      gitCommitAll(env.repoDir, 'init with principle docs');

      const structure = inspectProjectStructure(env.repoDir, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(structure.ok, true);
      assert.deepEqual(
        structure.principleDocs.map((p) => ({ kind: p.kind, rel: p.rel })).sort((a, b) => a.kind.localeCompare(b.kind)),
        [
          { kind: 'design', rel: 'docs/DESIGN.md' },
          { kind: 'security', rel: 'SECURITY.md' }
        ]
      );

      const initApplied = runProjectInit(env.repoDir, {
        apply: true,
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(initApplied.ok, true);
      const mapText = readFileSync(join(env.repoDir, '.tiangong', 'project-map.md'), 'utf8');
      assert.equal(mapText.includes('`SECURITY.md`（security 原则文档）'), true);
      assert.equal(mapText.includes('`docs/DESIGN.md`（design 原则文档）'), true);

      const syncRes = runProjectSync(env.repoDir, {
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(syncRes.ok, true);

      const auditCli = runContextOpsCli([
        'audit',
        '--workspace', env.repoDir,
        '--scope', 'project',
        '--text',
        '--data-dir', env.dataDir,
        '--home', env.tiangongHome
      ]);
      assert.equal(auditCli.exitCode, 0, `audit 不应因原则文档报 relative 类型错: ${auditCli.stdout}\n${auditCli.stderr}`);
      assert.equal(auditCli.stdout.includes('【天工统一资产体检账单】'), true);
    } finally {
      env.cleanup();
    }
  });

  it('回归防线：跨项目 B 桶全覆盖、Monorepo/release-notes 死链防误报、C 桶修订重置、结构噪音与关联聚类、导出与共享同步及静音墓碑清爽化', () => {
    const env = makeTempEnv();
    try {
      // 仓库 A（主工作区，含 Monorepo 子工程路径与历史 release-notes）
      const repoA = env.repoDir;
      initGitRepo(repoA);
      mkdirSync(join(repoA, 'src-tauri', 'src', 'services'), { recursive: true });
      mkdirSync(join(repoA, 'tools', 'demo-app', 'backend'), { recursive: true });
      mkdirSync(join(repoA, 'docs', 'release-notes'), { recursive: true });
      mkdirSync(join(repoA, 'docs', 'guides'), { recursive: true });
      mkdirSync(join(repoA, '.tiangong'), { recursive: true });
      writeFileSync(join(repoA, 'src-tauri', 'src', 'services', 'agy.rs'), '// ok\n', 'utf8');
      writeFileSync(join(repoA, 'tools', 'demo-app', 'backend', 'Server.cs'), '// ok\n', 'utf8');
      writeFileSync(join(repoA, 'docs', 'release-notes', 'v1.0.0.md'), '已删旧测试 `tests/obsolete.rs`\n', 'utf8');
      writeFileSync(
        join(repoA, 'docs', 'guides', 'arch.md'),
        '子工程路径 `services/agy.rs` 与 `backend/Server.cs` 均真实存在；泛词 `config/` 不应误报。\n',
        'utf8'
      );
      writeFileSync(
        join(repoA, 'docs', 'guides', 'broken.md'),
        '这条才是真死链 `src/nonexistent/missing.mjs`。\n',
        'utf8'
      );
      writeFileSync(join(repoA, '.tiangong', 'memory.json'), JSON.stringify({
        version: 1,
        entries: [
          {
            category: 'convention',
            title: '共享经验 A',
            guidance: '共享经验 A 正文',
            keywords: ['shared-a'],
            triggers: [{ kind: 'keyword', value: 'shared-a' }]
          }
        ]
      }, null, 2), 'utf8');
      gitCommitAll(repoA, 'init repo A');

      // 仓库 B（跨项目工作区，含 1 条路径失效记忆）
      const repoB = join(env.root, 'repo-b');
      mkdirSync(join(repoB, 'src'), { recursive: true });
      writeFileSync(join(repoB, 'src', 'ok.mjs'), 'export const x = 1;\n', 'utf8');
      const wsHashA = workspaceHash(repoA);
      const wsHashB = workspaceHash(repoB);
      recordWorkspaceMeta(wsHashA, { workspaceRoot: repoA, name: 'repo-a', dataDir: env.dataDir });
      recordWorkspaceMeta(wsHashB, { workspaceRoot: repoB, name: 'repo-b', dataDir: env.dataDir });

      const nowMs = Date.now();
      // 1) 仓库 B 的 B 桶失效记忆：在 --workspace repoA --scope all 时也必须被检出
      const brokenInB = upsertProjectMemory({
        workspaceHash: wsHashB,
        scope: 'project_private',
        sourceType: 'native',
        memoryType: 'project',
        title: 'broken-in-b',
        guidance: '引用已删文件 `src/deleted-file.mjs` 与死链 [[missing-target]]',
        tier: 'T2',
        triggers: [
          { kind: 'path', value: '~/.claude/abs-invalid.md' },
          { kind: 'keyword', value: 'main' }
        ]
      }, { dataDir: env.dataDir, now: nowMs - 5 * 86_400_000 });

      // 2) 仓库 A 的 C 桶修订重置验证：12 次历史送达 0 使用，但之后有 updated 事件 -> 不应误入 C 桶
      const updatedMem = upsertProjectMemory({
        workspaceHash: wsHashA,
        scope: 'project_private',
        sourceType: 'native',
        memoryType: 'lesson',
        title: '刚修订过的高频经验',
        guidance: '关联 [[关联兄弟记忆]]',
        tier: 'T2',
        triggers: [{ kind: 'keyword', value: 'updated-kw' }]
      }, { dataDir: env.dataDir, now: nowMs - 10 * 86_400_000 });

      const siblingMem = upsertProjectMemory({
        workspaceHash: wsHashA,
        scope: 'project_private',
        sourceType: 'native',
        memoryType: 'lesson',
        title: '关联兄弟记忆',
        guidance: '与刚修订过的高频经验配套使用',
        tier: 'T1',
        triggers: []
      }, { dataDir: env.dataDir, now: nowMs - 10 * 86_400_000 });

      withEvolutionWriteTransaction((db) => {
        for (let i = 0; i < 12; i += 1) {
          insertMemoryEventInTx(db, {
            memoryId: updatedMem.id,
            eventType: 'delivered',
            channel: 'context_reminder',
            conversationId: `conv-${i}`,
            workspaceHash: wsHashA
          }, { now: nowMs - (20 - i) * 3600_000 });
        }
        insertMemoryEventInTx(db, {
          memoryId: updatedMem.id,
          eventType: 'updated',
          channel: 'kb_audit',
          workspaceHash: wsHashA
        }, { now: nowMs - 1000 });
      }, { dataDir: env.dataDir });

      // 3) 静音外部墓碑：不应计入 getEvolutionSummary().memoriesByStatus.active
      const extImport = applyExternalImportOps([{
        op: 'upsert',
        key: 'repo-b/old-external-tombstone.md',
        reason: '导入外部墓碑测试',
        record: {
          title: 'old-external-tombstone',
          body: '旧外部记忆',
          memoryType: 'project',
          externalRef: join(env.root, 'ext-old.md'),
          contentHash: 'ext-old-hash',
          workspaceHash: wsHashB,
          projectKey: 'repo-b',
          fileName: 'old-external-tombstone.md',
          displayPath: 'repo-b/memory/old-external-tombstone.md'
        }
      }], { dataDir: env.dataDir, importer: 'claude' });
      const dismissedExtId = extImport.results[0].id;
      assert.equal(dismissExternalMemory({ id: dismissedExtId, reason: '静音墓碑' }, { dataDir: env.dataDir, tiangongHome: env.tiangongHome }).ok, true);

      const summary = getEvolutionSummary({ dataDir: env.dataDir });
      assert.equal(summary.memoriesByStatus.dismissed, 1, '静音外部墓碑应单列至 dismissed');
      assert.equal(summary.memoriesByStatus.active, 3, '静音外部墓碑不得计入 active 计数');

      // 4) 全库 audit + 导出分片 + 文档死链防误报
      const exportDir = join(env.root, 'exported-active');
      const auditCli = runContextOpsCli([
        'audit',
        '--workspace', repoA,
        '--scope', 'all',
        '--export-active', exportDir,
        '--json',
        '--data-dir', env.dataDir,
        '--home', env.tiangongHome
      ]);
      const auditJson = JSON.parse(auditCli.stdout);
      assert.equal(auditJson.ok, true);
      // 跨项目 B 桶命中 repoB 的 brokenInB
      assert.equal(
        auditJson.memories.buckets.B_brokenAnchor.some((x) => x.id === brokenInB.id),
        true,
        '--scope all 必须按各自所属项目目录检出跨项目 B 桶路径失效'
      );
      // 修订重置后 updatedMem 不误入 C 桶
      assert.equal(
        auditJson.memories.buckets.C_zombie.some((x) => x.id === updatedMem.id),
        false,
        '存在 updated 修订事件后应重置 C 桶送达观测窗'
      );
      // 文档死链防误报：arch.md 与 release-notes 不计现行死链，仅 broken.md 计入
      assert.equal(auditJson.projectAssets.docsSummary.brokenDocsCount, 1);
      assert.equal(auditJson.projectAssets.brokenDocs[0].rel, 'docs/guides/broken.md');
      assert.equal(auditJson.projectAssets.docsSummary.brokenArchiveDocsCount, 1);
      // 结构噪音提示覆盖 slug_title / invalid_path_trigger / broad_keyword_trigger / dead_wiki_link / empty_triggers
      const hintB = auditJson.memories.hygieneHints.find((h) => h.id === brokenInB.id);
      assert.ok(hintB, '应检出 brokenInB 的结构噪音提示');
      const hintKindsB = new Set(hintB.issues.map((i) => i.kind));
      assert.equal(hintKindsB.has('slug_title'), true);
      assert.equal(hintKindsB.has('invalid_path_trigger'), true);
      assert.equal(hintKindsB.has('broad_keyword_trigger'), true);
      assert.equal(hintKindsB.has('dead_wiki_link'), true);
      const hintSibling = auditJson.memories.hygieneHints.find((h) => h.id === siblingMem.id);
      assert.ok(hintSibling && hintSibling.issues.some((i) => i.kind === 'empty_triggers'));
      // 关联聚类命中 updatedMem + siblingMem（wiki-link 互引）
      assert.equal(
        auditJson.memories.topicClusters.some((c) => c.clusterKind === 'relation' && c.memoryIds.includes(updatedMem.id) && c.memoryIds.includes(siblingMem.id)),
        true,
        '应基于 [[wiki-link]] 互引聚出关联簇'
      );
      // 文本渲染清爽化：静音墓碑提示清晰
      const renderedText = formatUnifiedAssetAuditText(auditJson);
      assert.equal(renderedText.includes('当前生效 0 条（防复活忽略墓碑 1 条，不进索引、零消耗）'), true);
      assert.equal(renderedText.includes('结构噪音提示'), true);
      // 导出分片验证
      assert.equal(auditJson.activeExport.ok, true);
      assert.equal(auditJson.activeExport.totalActive, 3);
      assert.equal(existsSync(join(exportDir, 'index.json')), true);

      // 5) --sync-shared 与 sync --text 具体原因直出
      const syncSharedCli = runContextOpsCli([
        'apply-memory-actions',
        '--workspace', repoA,
        '--sync-shared',
        '--text',
        '--data-dir', env.dataDir,
        '--home', env.tiangongHome
      ]);
      assert.equal(syncSharedCli.exitCode, 0, syncSharedCli.stderr);
      assert.equal(syncSharedCli.stdout.includes('更新 1 条'), true);
      const sharedRows = listProjectMemories({ dataDir: env.dataDir, workspaceHash: wsHashA, scope: 'project_shared' });
      assert.equal(sharedRows.length, 1);
      assert.equal(sharedRows[0].title, '共享经验 A');

      const initRes = runProjectInit(repoA, { apply: true, dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(initRes.ok, true);
      const syncRes = runProjectSync(repoA, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(syncRes.drift.semanticUpdateReasons.includes('地图语义区仍含「待补充」占位符'), true);
      assert.equal(formatProjectOpsText('sync', syncRes).includes('原因：'), true);

      // 6) 技能静态体检：正文声明“用户手动调用本技能时执行…不走本流程”豁免 skill-missing-boundary，
      //    但正向“支持自动与手动调用”不得误豁免
      const skillDir = join(env.root, 'skills', 'manual-flow');
      const posSkillDir = join(env.root, 'skills', 'positive-manual');
      mkdirSync(skillDir, { recursive: true });
      mkdirSync(posSkillDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        '---\nname: manual-flow\ndescription: 按计划划分并行任务并调度验收。\n---\n\n# 手动流程\n\n用户手动调用本技能时执行。单点小改不走本流程。\n',
        'utf8'
      );
      writeFileSync(
        join(posSkillDir, 'SKILL.md'),
        '---\nname: positive-manual\ndescription: 支持自动与手动调用的数据同步助手。\n---\n\n# 同步助手\n\n支持自动与手动调用，执行同步步骤。\n',
        'utf8'
      );
      const skRes = auditSkillPaths([join(env.root, 'skills')]);
      assert.equal(
        skRes.findings.some((f) => f.ruleId === 'skill-missing-boundary' && String(f.file || '').includes('manual-flow')),
        false,
        '显式声明仅手动调用边界应豁免 skill-missing-boundary'
      );
      assert.equal(
        skRes.findings.some((f) => f.ruleId === 'skill-missing-boundary' && String(f.file || '').includes('positive-manual')),
        true,
        '仅正向提及“手动调用”而无排除边界时不得误豁免'
      );

      // 7) 审查收敛边界回归：空白 --export-active 拒绝且不污染工作区；通配符路径触发器不误合并关联簇；
      //    sync --sync-shared 坏 JSON 透传非 0 退出码；syncRepoSharedMemoriesSync verifyIndex 缺/抛错 listMemories 早退且跳过 externalRef
      assert.equal(exportActiveMemoriesByProject({ outDir: '   ', auditReport: auditJson, dataDir: env.dataDir }).ok, false);
      const badExportCli = runContextOpsCli([
        'audit', '--workspace', repoA, '--export-active', '   ',
        '--data-dir', env.dataDir, '--home', env.tiangongHome, '--text'
      ]);
      assert.equal(badExportCli.exitCode, 2, '空白 --export-active 必须返回 USAGE(2)');
      assert.equal(existsSync(join(process.cwd(), 'groups')), false, '空白 --export-active 绝不得写入当前工作目录');
      const emptyInlineExport = runContextOpsCli([
        'audit', '--workspace', repoA, '--export-active=',
        '--data-dir', env.dataDir, '--home', env.tiangongHome, '--text'
      ]);
      assert.equal(emptyInlineExport.exitCode, 2, '空值 --export-active= 必须返回 USAGE(2)');

      // 通配符 pathTrigger 不应把毫无关联的两条记忆硬合并进同一 relation 簇
      const wildA = upsertProjectMemory({
        workspaceHash: wsHashB, scope: 'project_private', sourceType: 'native', memoryType: 'lesson',
        title: '通配符隔离甲', guidance: '模块甲独立约束', tier: 'T1',
        triggers: [{ kind: 'path', value: 'src/**/*.mjs' }]
      }, { dataDir: env.dataDir, now: nowMs });
      const wildB = upsertProjectMemory({
        workspaceHash: wsHashB, scope: 'project_private', sourceType: 'native', memoryType: 'lesson',
        title: '通配符隔离乙', guidance: '模块乙独立约束', tier: 'T1',
        triggers: [{ kind: 'path', value: 'src/**/*.mjs' }]
      }, { dataDir: env.dataDir, now: nowMs });
      const wildAudit = auditMemoriesSixBuckets({ scope: 'all', dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(
        wildAudit.topicClusters.some((c) => c.clusterKind === 'relation' && c.memoryIds.includes(wildA.id) && c.memoryIds.includes(wildB.id)),
        false,
        '共享通配符路径触发器 src/**/*.mjs 不应误聚为同主题关联簇'
      );

      // sync --sync-shared 遇损坏 .tiangong/memory.json 必须返回非 0 退出码并标记 ok=false
      writeFileSync(join(repoA, '.tiangong', 'memory.json'), '{ broken json', 'utf8');
      const badSyncCli = runContextOpsCli([
        'sync', '--workspace', repoA, '--sync-shared',
        '--data-dir', env.dataDir, '--home', env.tiangongHome, '--text'
      ]);
      assert.notEqual(badSyncCli.exitCode, 0, 'sync --sync-shared 失败时不得返回退出码 0');
      assert.equal(badSyncCli.stdout.includes('ok=false'), true, 'sync --sync-shared 失败时 tg-done 须为 ok=false');

      // syncRepoSharedMemoriesSync verifyIndex 分支：listMemories 缺失/异常须早退不重写；存在 externalRef 行须跳过
      const validMemJson = JSON.stringify({ version: 1, entries: [{ title: '共享经验 A', guidance: '仓库共享规则内容', category: 'lesson' }] });
      writeFileSync(join(repoA, '.tiangong', 'memory.json'), validMemJson, 'utf8');
      const statePath = getRepoMemorySyncStatePath(wsHashA, env.dataDir);
      mkdirSync(join(env.dataDir, 'projects', wsHashA), { recursive: true });
      writeFileSync(statePath, JSON.stringify({ mtimeMs: 1, size: 1, hash: 'legacy-hash', verifyIndex: true }), 'utf8');
      let upsertCalls = 0;
      const errVerifyRes = syncRepoSharedMemoriesSync(repoA, {
        dataDir: env.dataDir,
        listMemories: () => { throw new Error('db busy'); },
        upsertMemory: () => { upsertCalls += 1; return { ok: true, id: 1 }; }
      });
      assert.equal(errVerifyRes.errors.some((e) => e.includes('读取已有仓库共享经验失败')), true);
      assert.equal(upsertCalls, 0, 'verifyIndex 读取已有列表失败时不得降级全量重写');

      let seenUpserts = 0;
      const extSkipRes = syncRepoSharedMemoriesSync(repoA, {
        dataDir: env.dataDir,
        listMemories: () => [{ id: 99, title: '共享经验 A', guidance: '仓库共享规则内容', category: 'lesson', status: 'active', externalRef: '/ext/a.md', contentHash: 'any' }],
        upsertMemory: () => { seenUpserts += 1; return { ok: true, id: 100 }; },
        archiveMissing: () => ({ archived: 0 }),
        rebuildIndex: () => {}
      });
      assert.equal(extSkipRes.errors.length, 0);
      assert.equal(seenUpserts, 1, 'verifyIndex 核对须跳过带 externalRef 的外部行');
    } finally {
      env.cleanup();
    }
  });

  it('v2.2.5 精准建档与导航防线：.gitignore 隔离、子工程栈与二级模块、L2 回刷、模板排除与 README 示例路径免误报', () => {
    const env = makeTempEnv();
    try {
      initGitRepo(env.repoDir);
      writeFileSync(join(env.repoDir, '.gitignore'), [
        '.agents/',
        'references/',
        'local-raw/',
        'data-dev/',
        'CLAUDE.md'
      ].join('\n') + '\n', 'utf8');

      // 被忽略的脏目录与私密文件（绝不可计入 topDirs / 源码统计 / 共享地图）
      mkdirSync(join(env.repoDir, '.agents'), { recursive: true });
      writeFileSync(join(env.repoDir, '.agents', 'AGENTS.md'), '@[项目规则](../CLAUDE.md)\n', 'utf8');
      writeFileSync(join(env.repoDir, 'CLAUDE.md'), '# Private Rules\n' + '规则说明\n'.repeat(600), 'utf8');
      mkdirSync(join(env.repoDir, 'references', 'ext-repo'), { recursive: true });
      writeFileSync(join(env.repoDir, 'references', 'ext-repo', 'index.ts'), 'export const x = 1;\n', 'utf8');
      mkdirSync(join(env.repoDir, 'local-raw'), { recursive: true });
      writeFileSync(join(env.repoDir, 'local-raw', 'dump.json'), '{"secret":true}\n', 'utf8');
      mkdirSync(join(env.repoDir, 'data-dev'), { recursive: true });
      mkdirSync(join(env.repoDir, 'packages', 'empty-shell'), { recursive: true });

      // 真实未忽略内容：Monorepo 子工程（tools/ + libs/）、assets/.svg、docs 与 _template.md、docs/test-tiers.json
      mkdirSync(join(env.repoDir, 'assets'), { recursive: true });
      writeFileSync(join(env.repoDir, 'assets', 'logo.svg'), '<svg></svg>\n', 'utf8');
      mkdirSync(join(env.repoDir, 'libs', 'Bozhon.Auth'), { recursive: true });
      writeFileSync(join(env.repoDir, 'libs', 'Bozhon.Auth', 'Bozhon.Auth.csproj'), '<Project Sdk="Microsoft.NET.Sdk"></Project>\n', 'utf8');
      writeFileSync(join(env.repoDir, 'libs', 'Bozhon.Auth', 'Engine.cs'), 'public class Engine {}\n', 'utf8');
      mkdirSync(join(env.repoDir, 'tools', 'aftersales-dt'), { recursive: true });
      writeFileSync(join(env.repoDir, 'tools', 'aftersales-dt', 'package.json'), JSON.stringify({
        name: 'aftersales-dt',
        dependencies: { vue: '^3.5.0' },
        devDependencies: { typescript: '^5.6.0', vite: '^6.0.0' },
        scripts: { build: 'vite build', test: 'vitest run' }
      }, null, 2), 'utf8');
      writeFileSync(join(env.repoDir, 'tools', 'aftersales-dt', 'main.ts'), 'export const app = 1;\n', 'utf8');
      mkdirSync(join(env.repoDir, 'docs', 'items'), { recursive: true });
      writeFileSync(join(env.repoDir, 'docs', 'guide.md'), '# 使用指南\n\n## 总览\n核心见 `libs/Bozhon.Auth/Engine.cs`。\n', 'utf8');
      writeFileSync(join(env.repoDir, 'docs', 'items', '_template.md'), '# 空白模板\n\n## 占位\n待填写。\n', 'utf8');
      writeFileSync(join(env.repoDir, 'docs', 'test-tiers.json'), JSON.stringify({
        version: 1,
        tiers: {
          t0: { command: 'dotnet test libs/Bozhon.Auth/Bozhon.Auth.csproj' },
          t1: { command: 'npm --prefix tools/aftersales-dt run test' }
        }
      }, null, 2), 'utf8');
      // README 含面向用户的示例配置反引号（不应误报死链），但不含损坏的 Markdown 相对链接
      mkdirSync(join(env.repoDir, 'services', 'My App'), { recursive: true });
      writeFileSync(join(env.repoDir, 'services', 'My App', 'My App.sln'), 'Microsoft Visual Studio Solution File\n', 'utf8');
      mkdirSync(join(env.repoDir, 'api', 'gateway'), { recursive: true });
      writeFileSync(join(env.repoDir, 'api', 'gateway', 'go.mod'), 'module example.com/gw\n', 'utf8');
      writeFileSync(join(env.repoDir, 'docs', 'test-tiers.json'), JSON.stringify({
        version: 1,
        tiers: {
          t0: { command: 'dotnet test libs/Bozhon.Auth/Bozhon.Auth.csproj' },
          t1: { command: 'npm --prefix tools/aftersales-dt run test' },
          t2: {
            fullSuite: { note: '仅说明不含 command 时不得短路后续专项' },
            replay: { command: 'npm run test:t2' }
          }
        }
      }, null, 2), 'utf8');
      writeFileSync(join(env.repoDir, 'docs', 'items', '_template.md'), '# 空白模板\n\n## 占位\n示例坏路径 `src/does-not-exist/demo.mjs`。\n', 'utf8');
      writeFileSync(join(env.repoDir, 'README.md'), [
        '# Demo Mono',
        '用户可在自己项目放置 `.tiangong/hygiene.json`、`.agents/AGENTS.md` 或 `docs/DESIGN.md`。',
        '现行指南见 [指南](docs/guide.md)。'
      ].join('\n') + '\n', 'utf8');
      gitCommitAll(env.repoDir, 'init monorepo with gitignore and template');

      const preview = runProjectInit(env.repoDir, {
        apply: false,
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(preview.ok, true);
      const topNames = preview.snapshot.topDirs.map((d) => d.name);
      assert.equal(topNames.includes('.agents'), false, '.gitignore 忽略的 .agents 不得进入 topDirs');
      assert.equal(topNames.includes('references'), false, '.gitignore 忽略的 references 不得进入 topDirs');
      assert.equal(topNames.includes('local-raw'), false, '.gitignore 忽略的 local-raw 不得进入 topDirs');
      assert.equal(topNames.includes('data-dev'), false, '被忽略且为空的 data-dev 不得进入 topDirs');
      assert.equal(topNames.includes('packages'), false, '空壳目录 packages 不得进入 topDirs');
      assert.equal(topNames.includes('assets'), true, '含 .svg 的 assets 目录应正常识别');
      assert.equal(preview.snapshot.stacks.includes('.NET / C#'), true, '应从 libs 子工程识别 .NET / C#');
      assert.equal(preview.snapshot.stacks.includes('Vue'), true, '应从 tools 子工程识别 Vue');
      assert.equal(preview.snapshot.stacks.includes('TypeScript'), true, '应从 tools 子工程识别 TypeScript');
      assert.equal(preview.snapshot.stacks.includes('Go'), true, '应从 api 子工程识别 Go');
      assert.equal(preview.snapshot.moduleDirs.includes('libs/Bozhon.Auth'), true, '二级模块应覆盖 libs/*');
      assert.equal(preview.snapshot.moduleDirs.includes('tools/aftersales-dt'), true, '二级模块应覆盖 tools/*');
      assert.equal(preview.snapshot.commands.some((c) => c.label === 'tier:t0'), true, '应解析 tiers.t0 分层测试命令');
      assert.equal(preview.snapshot.commands.some((c) => c.label === 'tier:t2' && c.cmd === 'npm run test:t2'), true, 't2.fullSuite 无 command 时应回退同级专项');
      assert.equal(
        preview.snapshot.commands.some((c) => c.cmd === 'dotnet build "services/My App/My App.sln"'),
        true,
        '.NET 子工程应优先选 .sln 并对含空格路径加双引号'
      );
      assert.equal(
        preview.snapshot.commands.some((c) => c.cmd === 'go test -C api/gateway ./...'),
        true,
        '子工程 go.mod 应补充缺省 go test 命令'
      );
      assert.equal(preview.plan.suggestAgentsLink, false, 'L1 已改走 SessionStart 送达，默认不再推荐 --link-agents');
      assert.equal(preview.plan.existingRuleOverlap.hasSubstantialRules, true, '应探测到存量规则文件重叠');
      assert.equal(
        preview.snapshot.projectDocs.recommendedSources[0].sampleFiles.some((f) => f.endsWith('_template.md')),
        false,
        '空白模板 _template.md 不应进入 L2 候选样本'
      );

      // 落盘后：地图自动区应立即回刷刚挂载的 L2 入口，且不含被忽略的 CLAUDE.md 与易变文件数/KB
      const applied = runProjectInit(env.repoDir, {
        apply: true,
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(applied.ok, true);
      const mapPath = join(env.repoDir, '.tiangong', 'project-map.md');
      const mapText = readFileSync(mapPath, 'utf8');
      assert.equal(mapText.includes('`docs`（L2 节级索引，仓库共享）'), true, 'init --apply 写完 policy 后应回刷新 L2 入口');
      assert.equal(mapText.includes('`CLAUDE.md`'), false, '共享地图不应暴露被 .gitignore 忽略的本机规则文件');
      assert.equal(mapText.includes('源码规模'), false, '自动区不应写易变文件总数防刷新抖动');
      assert.equal(mapText.includes('| 文件数 |'), false, '自动区目录表不应写易变文件数列');
      assert.equal(applied.appliedDetails.l2IndexedFiles, 1, 'L2 应仅索引 guide.md 并自动排除 _template.md');
      const appliedText = formatProjectOpsText('init', applied);
      assert.equal(appliedText.includes('建议在 AGENTS.md 末尾添加引用'), false, '落盘输出不应再自相矛盾提示加 AGENTS.md 引用');

      // 填实语义区后 sync 应达到干净基线（README 反引号示例路径不误报）；且 asset-audit 同步跳过 _template.md
      writeFileSync(mapPath, mapText.replace(
        new RegExp(`${PROJECT_MAP_SEMANTIC_START}[\\s\\S]*?${PROJECT_MAP_SEMANTIC_END}`),
        `${PROJECT_MAP_SEMANTIC_START}\n## 架构语义区\n\n### 项目定位与核心数据流\n- **项目定位**：双端多子工程示范仓库，统一承载权限类库与售后工具。\n${PROJECT_MAP_SEMANTIC_END}`
      ), 'utf8');
      const syncClean = runProjectSync(env.repoDir, {
        advanceWatermark: true,
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(syncClean.ok, true);
      assert.equal(syncClean.drift.brokenPathsByFile.length, 0, 'README 反引号示例路径不应误报死链');
      assert.equal(syncClean.drift.needsSemanticUpdate, false, '建档填实后应一次达到干净基线');

      const auditAfter = runUnifiedAssetAudit({
        workspaceRoot: env.repoDir,
        scope: 'project',
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(auditAfter.ok, true);
      assert.equal(auditAfter.projectAssets.docsSummary.brokenDocsCount, 0, 'asset-audit 应与 L2 口径一致跳过 _template.md');

      // 未暂存删除已提交模块目录后，提交前跑 sync 须立即检出 removedModuleDirs
      rmSync(join(env.repoDir, 'tools', 'aftersales-dt'), { recursive: true, force: true });
      const syncUnstagedDelete = runProjectSync(env.repoDir, {
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(
        syncUnstagedDelete.drift.removedModuleDirs.includes('tools/aftersales-dt'),
        true,
        '未 stage 删除的子模块在提交前跑 sync 须立即检出 removedModuleDirs'
      );

      // README 中的真实 Markdown 断链仍应检出；配置 policy.deadLinkIgnore 后可显式豁免
      writeFileSync(join(env.repoDir, 'README.md'), '坏链接见 [缺失](docs/deleted-doc.md)。\n', 'utf8');
      const syncBroken = runProjectSync(env.repoDir, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(
        syncBroken.drift.brokenPathsByFile.some((b) => b.file === 'README.md' && b.brokenPaths.includes('docs/deleted-doc.md')),
        true,
        'README 显式 Markdown 断链必须仍能检出'
      );
      const policyObj = JSON.parse(readFileSync(join(env.repoDir, '.tiangong', 'policy.json'), 'utf8'));
      policyObj.deadLinkIgnore = ['docs/deleted-doc.md'];
      writeFileSync(join(env.repoDir, '.tiangong', 'policy.json'), JSON.stringify(policyObj, null, 2), 'utf8');
      assert.deepEqual(findBrokenRepoPaths(env.repoDir, '引用 `docs/deleted-doc.md`'), [], 'deadLinkIgnore 应精准豁免显式声明路径');
    } finally {
      env.cleanup();
    }
  });

  it('v2.2.5 L1 地图开局极薄送达：共享与 --local-only 均自动生效、模式切换不错配、子会话/老会话跳过、真实 AGENTS.md 端到端去重与硬链接拒绝', () => {
    const env = makeTempEnv();
    try {
      initGitRepo(env.repoDir);
      mkdirSync(join(env.repoDir, 'src'), { recursive: true });
      writeFileSync(join(env.repoDir, 'src', 'index.mjs'), 'export const ok = true;\n', 'utf8');
      gitCommitAll(env.repoDir, 'init minimal repo');

      // 1. --local-only 建档：未填语义区（全是待补充）时开局不送达空壳
      const privInit = runProjectInit(env.repoDir, {
        apply: true,
        localOnly: true,
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(privInit.ok, true);
      assert.equal(loadProjectMapAnchor(env.repoDir, { dataDir: env.dataDir, tiangongHome: env.tiangongHome }), null, '纯占位空壳地图不应送达');

      // 2. 填实私有地图语义区后，即使 0 条记忆、0 篇 L2 文档，开局依然自动送达 1 行 L1 私有地图锚点
      const privMapPath = join(env.tiangongHome, 'state', 'projects', workspaceHash(env.repoDir), 'project-map.md');
      const privRaw = readFileSync(privMapPath, 'utf8');
      writeFileSync(privMapPath, privRaw.replace(
        new RegExp(`${PROJECT_MAP_SEMANTIC_START}[\\s\\S]*?${PROJECT_MAP_SEMANTIC_END}`),
        `${PROJECT_MAP_SEMANTIC_START}\n## 架构语义区\n\n### 项目定位与核心数据流\n- **项目定位**：纯本机私有模式验证仓库，核心入口在 src。\n${PROJECT_MAP_SEMANTIC_END}`
      ), 'utf8');

      const startPriv = evaluateMemoryDeliveryPreInvocation({
        conversationId: 'conv-l1-priv-1',
        invocationNum: 0,
        initialNumSteps: 1,
        workspaceRoot: env.repoDir,
        lastUserInput: '帮我看看这个项目结构'
      }, {
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir,
        appDataDir: join(env.root, 'ag-app'),
        settings: DEFAULT_SETTINGS
      });
      const privInjected = (startPriv.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
      assert.equal(privInjected.includes('【天工项目地图 L1】'), true, '--local-only 私有地图应经 SessionStart 自动送达');
      assert.equal(privInjected.includes('纯本机私有模式验证仓库'), true);
      assert.equal(privInjected.includes('本机私有'), true);

      // 子会话与已运行老会话均不注入 L1 地图锚点
      const startSub = evaluateMemoryDeliveryPreInvocation({
        conversationId: 'conv-l1-sub-1',
        rootConversationId: 'conv-l1-priv-1',
        invocationNum: 0,
        initialNumSteps: 1,
        workspaceRoot: env.repoDir,
        lastUserInput: '只读调研'
      }, {
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir,
        appDataDir: join(env.root, 'ag-app'),
        settings: DEFAULT_SETTINGS
      });
      assert.equal((startSub.injectSteps || []).length, 0, '子会话不应注入 L1 项目地图');

      const startOld = evaluateMemoryDeliveryPreInvocation({
        conversationId: 'conv-l1-old-1',
        invocationNum: 0,
        initialNumSteps: 12,
        workspaceRoot: env.repoDir,
        lastUserInput: '老会话继续'
      }, {
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir,
        appDataDir: join(env.root, 'ag-app'),
        settings: DEFAULT_SETTINGS
      });
      assert.equal((startOld.injectSteps || []).length, 0, '已运行多步的老会话不应注入 L1 项目地图');

      // 3. 切换共享模式但在新共享地图填实前，不得静默回退旧私有地图并错配基线
      const sharedInit = runProjectInit(env.repoDir, {
        apply: true,
        localOnly: false,
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(sharedInit.ok, true);
      assert.equal(
        loadProjectMapAnchor(env.repoDir, { dataDir: env.dataDir, tiangongHome: env.tiangongHome }),
        null,
        '切换为共享模式后，共享地图未填实前不得回退私有旧地图'
      );

      // 填实共享地图后正常送达
      const sharedMapPath = join(env.repoDir, '.tiangong', 'project-map.md');
      const sharedRaw = readFileSync(sharedMapPath, 'utf8');
      writeFileSync(sharedMapPath, sharedRaw.replace(
        new RegExp(`${PROJECT_MAP_SEMANTIC_START}[\\s\\S]*?${PROJECT_MAP_SEMANTIC_END}`),
        `${PROJECT_MAP_SEMANTIC_START}\n## 架构语义区\n\n### 项目定位与核心数据流\n- **项目定位**：共享地图示范仓库，零复读常驻。\n${PROJECT_MAP_SEMANTIC_END}`
      ), 'utf8');

      const startShared = evaluateMemoryDeliveryPreInvocation({
        conversationId: 'conv-l1-shared-1',
        invocationNum: 0,
        initialNumSteps: 1,
        workspaceRoot: env.repoDir,
        lastUserInput: '查看架构'
      }, {
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir,
        appDataDir: join(env.root, 'ag-app'),
        settings: DEFAULT_SETTINGS
      });
      const sharedInjected = (startShared.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
      assert.equal(sharedInjected.includes('【天工项目地图 L1】共享地图示范仓库'), true);
      assert.equal(sharedInjected.includes('.tiangong/project-map.md'), true);

      // 端到端常驻去重：真实在 AGENTS.md 挂载 @[项目宏观地图](.tiangong/project-map.md) 后，evaluateMemoryDeliveryPreInvocation 自动跳过不重复注入
      writeFileSync(join(env.repoDir, 'AGENTS.md'), '# Demo Rules\n\n@[项目宏观地图](.tiangong/project-map.md)\n', 'utf8');
      const startDedup = evaluateMemoryDeliveryPreInvocation({
        conversationId: 'conv-l1-dedup-e2e',
        invocationNum: 0,
        initialNumSteps: 1,
        workspaceRoot: env.repoDir,
        lastUserInput: '查看架构'
      }, {
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir,
        appDataDir: join(env.root, 'ag-app'),
        settings: DEFAULT_SETTINGS
      });
      const dedupInjected = (startDedup.injectSteps || []).map((s) => s.systemMessage?.systemMessage || '').join('\n');
      assert.equal(dedupInjected.includes('【天工项目地图 L1】'), false, 'AGENTS.md 已通过 @[...] 常驻展开地图时，开局不得重复注入 L1 锚点');

      const anchor = loadProjectMapAnchor(env.repoDir, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.ok(anchor && anchor.origin === 'shared');
      assert.equal(renderProjectMapAnchorLine(anchor, { residentPaths: new Set([residentPathKey(anchor.filePath)]) }), '');

      // 硬链接安全拒绝：将 project-map.md 替换为外部敏感文件硬链接后，loadProjectMapAnchor 必须拒绝读取
      const outsideSecret = join(env.root, 'outside-secret.md');
      writeFileSync(outsideSecret, `${PROJECT_MAP_SEMANTIC_START}\n- 外部敏感正文内容\n${PROJECT_MAP_SEMANTIC_END}\n`, 'utf8');
      rmSync(sharedMapPath, { force: true });
      let linked = false;
      try { linkSync(outsideSecret, sharedMapPath); linked = true; } catch { /* 部分文件系统不支持硬链接时跳过 */ }
      if (linked) {
        assert.equal(
          loadProjectMapAnchor(env.repoDir, { dataDir: env.dataDir, tiangongHome: env.tiangongHome }),
          null,
          'nlink > 1 的硬链接地图文件必须被拒绝'
        );
      }
    } finally {
      env.cleanup();
    }
  });

  it('业务能力路由建档直通判别、L1 主题词透出与 sync 软语义漂移（锚点/高热模块/L2 单边过期）闭环', () => {
    const env = makeTempEnv();
    try {
      // 准备包含多业务模块（含 .NET 风格带点目录名）、L2 文档与单测目录的 Git 仓库
      initGitRepo(env.repoDir);
      mkdirSync(join(env.repoDir, 'src', 'voice'), { recursive: true });
      mkdirSync(join(env.repoDir, 'src', 'billing'), { recursive: true });
      mkdirSync(join(env.repoDir, 'src', 'App.Wcs.Core'), { recursive: true });
      mkdirSync(join(env.repoDir, 'docs'), { recursive: true });
      mkdirSync(join(env.repoDir, 'test'), { recursive: true });
      writeFileSync(join(env.repoDir, 'package.json'), JSON.stringify({ name: 'voice-app', scripts: { test: 'node --test' } }), 'utf8');
      writeFileSync(join(env.repoDir, 'src', 'voice', 'bar.mjs'), 'export const bar = 1;\n', 'utf8');
      writeFileSync(join(env.repoDir, 'src', 'voice', 'vad.mjs'), 'export const vad = 1;\n', 'utf8');
      writeFileSync(join(env.repoDir, 'src', 'voice', 'gateway.mjs'), 'export const gw = 1;\n', 'utf8');
      writeFileSync(join(env.repoDir, 'src', 'billing', 'ledger.mjs'), 'export const ledger = 1;\n', 'utf8');
      writeFileSync(join(env.repoDir, 'src', 'billing', 'invoice.mjs'), 'export const inv = 1;\n', 'utf8');
      writeFileSync(join(env.repoDir, 'src', 'billing', 'refund.mjs'), 'export const ref = 1;\n', 'utf8');
      writeFileSync(join(env.repoDir, 'src', 'App.Wcs.Core', 'Task.cs'), 'class Task {}\n', 'utf8');
      writeFileSync(join(env.repoDir, 'src', 'App.Wcs.Core', 'Crane.cs'), 'class Crane {}\n', 'utf8');
      writeFileSync(join(env.repoDir, 'src', 'App.Wcs.Core', 'Bin.cs'), 'class Bin {}\n', 'utf8');
      writeFileSync(join(env.repoDir, 'test', 'voice.test.mjs'), 'export const t = 1;\n', 'utf8');
      writeFileSync(
        join(env.repoDir, 'docs', 'voice-guide.md'),
        '# 语音设计指南\n\n语音网关位于 `src/voice/gateway.mjs`，设备调度核心见 `src/App.Wcs.Core/`。\n',
        'utf8'
      );
      gitCommitAll(env.repoDir, 'init voice app');

      // 1. init 预览：无死链时 autoApplySafe 为 true，默认模板包含「业务能力路由」且空壳不被 L1 投递
      const preview = runProjectInit(env.repoDir, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(preview.ok, true);
      assert.equal(preview.plan.autoApplySafe, true);
      assert.equal(preview.plan.recommendedMode, 'shared');
      assert.deepEqual(preview.plan.confirmReasons, []);
      assert.equal(preview.plan.capabilityDiscovery.strategy, 'direct_inspect');
      assert.equal(preview.plan.capabilityDiscovery.candidateModules.includes('src/voice'), true);

      const applied = runProjectInit(env.repoDir, { apply: true, dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(applied.ok, true);
      const mapPath = join(env.repoDir, '.tiangong', 'project-map.md');
      const skeleton = readFileSync(mapPath, 'utf8');
      assert.equal(skeleton.includes('### 业务能力路由'), true);
      assert.equal(
        loadProjectMapAnchor(env.repoDir, { dataDir: env.dataDir, tiangongHome: env.tiangongHome }),
        null,
        '新版业务能力路由模板未填实前不得送达开局 L1'
      );

      // 2. 填实「业务能力路由」语义区并锁定基线，验证 L1 开局 1 行索引自动透出业务主题词
      writeFileSync(mapPath, skeleton.replace(
        new RegExp(`${PROJECT_MAP_SEMANTIC_START}[\\s\\S]*?${PROJECT_MAP_SEMANTIC_END}`),
        [
          PROJECT_MAP_SEMANTIC_START,
          '## 架构语义区',
          '',
          '### 项目定位与主链路',
          '- **VoiceApp** 是语音交互与计费示范应用。',
          '',
          '### 业务能力路由',
          '- **语音体验**：交互 `src/voice/bar.mjs` -> 端点检测 `src/voice/vad.mjs` -> 网关 `src/voice/gateway.mjs`；L2 `docs/voice-guide.md`。',
          '- **计费结算**：账本 `src/billing/ledger.mjs` -> 开票 `src/billing/invoice.mjs`。',
          '- **设备调度**：核心目录 `src/App.Wcs.Core/`。',
          '',
          '### 规则未覆盖的工程边界与已实证红线',
          '- 语音链路与计费链路按目录物理隔离。',
          PROJECT_MAP_SEMANTIC_END
        ].join('\n')
      ), 'utf8');

      // 先提交地图与 policy，再推进水位线建立干净基线
      execFileSync('git', ['add', '.'], { cwd: env.repoDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'add map'], { cwd: env.repoDir, stdio: 'ignore' });
      const baseSync = runProjectSync(env.repoDir, {
        refreshAuto: true,
        advanceWatermark: true,
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(baseSync.ok, true);
      assert.equal(baseSync.drift.needsSemanticUpdate, false);
      assert.equal(baseSync.drift.needsSemanticReview, false);

      const anchor = loadProjectMapAnchor(env.repoDir, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.ok(anchor);
      assert.deepEqual(anchor.capabilityTopics, ['语音体验', '计费结算', '设备调度']);
      const anchorLine = renderProjectMapAnchorLine(anchor);
      assert.equal(anchorLine.includes('业务路由（语音体验/计费结算/设备调度）按需 read_file'), true);

      // 3. 仅改纯单测文件（不改业务源码、不触及锚点）不应误触发高热业务模块或锚点触达
      writeFileSync(join(env.repoDir, 'test', 'voice.test.mjs'), 'export const t = 2;\n', 'utf8');
      writeFileSync(join(env.repoDir, 'test', 'voice2.test.mjs'), 'export const t2 = 1;\n', 'utf8');
      writeFileSync(join(env.repoDir, 'test', 'voice3.test.mjs'), 'export const t3 = 1;\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: env.repoDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'add unit tests only'], { cwd: env.repoDir, stdio: 'ignore' });
      const testOnlySync = runProjectSync(env.repoDir, {
        refreshAuto: false,
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(testOnlySync.drift.needsSemanticUpdate, false);
      assert.equal(testOnlySync.drift.needsSemanticReview, false, '纯单测目录变更不得误触发业务语义复核线索');

      // 4. 在原目录内大改业务源码：修改地图与 L2 锚点 src/voice/gateway.mjs + 批量改 src/billing 3 个非测试文件 + .NET 带点目录 src/App.Wcs.Core/ 3 个 .cs 文件
      writeFileSync(join(env.repoDir, 'src', 'voice', 'gateway.mjs'), 'export const gw = 2;\n', 'utf8');
      writeFileSync(join(env.repoDir, 'src', 'billing', 'ledger.mjs'), 'export const ledger = 2;\n', 'utf8');
      writeFileSync(join(env.repoDir, 'src', 'billing', 'invoice.mjs'), 'export const inv = 2;\n', 'utf8');
      writeFileSync(join(env.repoDir, 'src', 'billing', 'refund.mjs'), 'export const ref = 2;\n', 'utf8');
      writeFileSync(join(env.repoDir, 'src', 'App.Wcs.Core', 'Task.cs'), 'class Task { int v = 2; }\n', 'utf8');
      writeFileSync(join(env.repoDir, 'src', 'App.Wcs.Core', 'Crane.cs'), 'class Crane { int v = 2; }\n', 'utf8');
      writeFileSync(join(env.repoDir, 'src', 'App.Wcs.Core', 'Bin.cs'), 'class Bin { int v = 2; }\n', 'utf8');
      execFileSync('git', ['add', '.'], { cwd: env.repoDir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', 'refactor voice gateway, billing and wcs core'], { cwd: env.repoDir, stdio: 'ignore' });

      const softSync = runProjectSync(env.repoDir, {
        refreshAuto: true,
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(softSync.drift.needsSemanticUpdate, false, '原目录内无增删与死链时硬漂移仍为 false');
      assert.equal(softSync.drift.needsSemanticReview, true, '锚点改动+高热模块+L2单边过期应触发软语义复核线索');
      assert.equal(
        softSync.drift.touchedAnchoredPaths.some((t) => t.path === 'src/voice/gateway.mjs'),
        true,
        '应命中地图语义区锚点 src/voice/gateway.mjs'
      );
      assert.equal(
        softSync.drift.touchedAnchoredPaths.some((t) => t.path === 'src/App.Wcs.Core' && t.kind === 'dir' && t.changedCount === 3),
        true,
        '带点 .NET 目录名 src/App.Wcs.Core/ 不得误判为文件扩展名，应命中目录锚点'
      );
      assert.equal(
        softSync.drift.touchedAnchoredPaths.some((t) => t.path === 'src'),
        false,
        '不得把自动事实区的顶层目录表误当成语义区锚点'
      );
      const billingMod = softSync.drift.changedModulesSummary.find((m) => m.module === 'src/billing');
      assert.ok(billingMod && billingMod.changedFiles === 3, '应聚合 src/billing 3 个非测试源码变动');
      assert.equal(
        softSync.drift.staleDocsHints.some(
          (s) => s.doc === 'docs/voice-guide.md'
            && s.touchedPaths.includes('src/voice/gateway.mjs')
            && s.touchedPaths.includes('src/App.Wcs.Core')
        ),
        true,
        'docs/voice-guide.md 未同步更新时应报文件与带点目录双重单边过期线索'
      );
      assert.equal(
        softSync.drift.recentCommits.some((c) => c.subject.includes('refactor voice gateway')),
        true,
        '应携带区间最近提交摘要'
      );
      const formattedText = formatProjectOpsText('sync', softSync);
      assert.equal(formattedText.includes('业务语义复核线索'), true);
      assert.equal(formattedText.includes('语义锚点触达'), true);
      assert.equal(formattedText.includes('高热业务模块'), true);
      assert.equal(formattedText.includes('L2 单边过期线索'), true);

      // 5. 同步更新 L2 文档后，单边过期提示消失
      writeFileSync(
        join(env.repoDir, 'docs', 'voice-guide.md'),
        '# 语音设计指南\n\n语音网关位于 `src/voice/gateway.mjs`（已更新至 v2）。\n',
        'utf8'
      );
      const afterDocUpdate = runProjectSync(env.repoDir, {
        refreshAuto: false,
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(
        afterDocUpdate.drift.staleDocsHints.some((s) => s.doc === 'docs/voice-guide.md'),
        false,
        'L2 文档已同步更新后不应再提示单边过期'
      );

      // 6. .gitignore 忽略 .tiangong/（未入库）且无死链时，autoApplySafe 仍为 true 且 recommendedMode 为 local_only
      execFileSync('git', ['rm', '-r', '--cached', '.tiangong'], { cwd: env.repoDir, stdio: 'ignore', windowsHide: true });
      writeFileSync(join(env.repoDir, '.gitignore'), '.tiangong/\n', 'utf8');
      const ignoredPreview = runProjectInit(env.repoDir, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(ignoredPreview.plan.recommendLocalOnly, true);
      assert.equal(ignoredPreview.plan.recommendedMode, 'local_only');
      assert.equal(ignoredPreview.plan.autoApplySafe, true, '被 .gitignore 忽略时可自动切 --local-only 安全直通');

      // 7. 候选现行文档含死链时，autoApplySafe 必须降为 false 并给出确认理由；模块数 >= 6 时切换 subagent_domain_dive
      writeFileSync(join(env.repoDir, 'docs', 'broken-doc.md'), '# 断链文档\n\n参见 `src/missing/not-exist.mjs`。\n', 'utf8');
      for (const name of ['auth', 'orders', 'notify', 'search']) {
        mkdirSync(join(env.repoDir, 'src', name), { recursive: true });
        writeFileSync(join(env.repoDir, 'src', name, 'index.mjs'), 'export const ok = 1;\n', 'utf8');
      }
      const brokenPreview = runProjectInit(env.repoDir, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(brokenPreview.plan.autoApplySafe, false, '候选文档存在死链时必须暂停确认');
      assert.equal(brokenPreview.plan.confirmReasons.includes('candidate_docs_broken_links'), true);
      assert.equal(brokenPreview.plan.capabilityDiscovery.strategy, 'subagent_domain_dive');
    } finally {
      env.cleanup();
    }
  });

  it('v2.2.7 收口回归：/kb 唤醒同轮不刷屏与迟到 transcript 升级、已建档重跑分流、L1 120 字符主题词不截断及项目地图翻阅率实况', () => {
    const env = makeTempEnv();
    try {
      // 1. /kb-init 唤醒：同轮 initialNumSteps 递增 + 首步迟到 transcript 不重复注入，新一轮相同命令正常再唤醒
      const appDataDir = join(env.root, 'app-data');
      const convId = 'conv-kb-dedup-1';
      const txDir = join(appDataDir, 'brain', convId, '.system_generated', 'logs');
      const txPath = join(txDir, 'transcript.jsonl');
      const baseCtx = {
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir,
        appDataDir,
        settings: DEFAULT_SETTINGS,
        now: 1767000000000
      };

      const step1 = evaluateOnDemandConfigInject({
        conversationId: convId,
        invocationNum: 0,
        initialNumSteps: 1,
        workspaceRoot: env.repoDir,
        lastUserInput: '/kb-init'
      }, baseCtx);
      assert.equal(
        (step1?.injectSteps || []).some((s) => (s.systemMessage?.systemMessage || '').includes('天工知识资产与项目导航唤醒（/kb-init）')),
        true,
        '首步应正常唤醒 /kb-init'
      );

      // 无 transcript 时同轮第 2 步（initialNumSteps 递增）不得重复注入
      const step2NoTx = evaluateOnDemandConfigInject({
        conversationId: convId,
        invocationNum: 1,
        initialNumSteps: 5,
        workspaceRoot: env.repoDir,
        lastUserInput: '/kb-init'
      }, baseCtx);
      assert.equal(
        (step2NoTx?.injectSteps || []).some((s) => (s.systemMessage?.systemMessage || '').includes('天工知识资产与项目导航唤醒（/kb-init）')),
        false,
        '同轮工具步骤推进时不得因 initialNumSteps 变化重复刷屏'
      );

      // 首步 USER_INPUT 迟到落盘（step_index=0 <= 首步 initialNumSteps=1）时应静默升级锚点，不重复注入
      mkdirSync(txDir, { recursive: true });
      writeFileSync(txPath, [
        JSON.stringify({ type: 'USER_INPUT', step_index: 0, created_at: '2026-12-29T10:00:00Z', content: '/kb-init' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', step_index: 1, tool_calls: [{ name: 'read_file', arguments: '{}' }] })
      ].join('\n') + '\n', 'utf8');
      const step3LateTx = evaluateOnDemandConfigInject({
        conversationId: convId,
        invocationNum: 2,
        initialNumSteps: 6,
        workspaceRoot: env.repoDir,
        lastUserInput: '/kb-init'
      }, baseCtx);
      assert.equal(
        (step3LateTx?.injectSteps || []).some((s) => (s.systemMessage?.systemMessage || '').includes('天工知识资产与项目导航唤醒（/kb-init）')),
        false,
        '首步 USER_INPUT 迟到落盘应就地升级锚点而非重复注入'
      );

      // 同轮继续推进第 4 步仍不重复
      const step4SameTurn = evaluateOnDemandConfigInject({
        conversationId: convId,
        invocationNum: 3,
        initialNumSteps: 9,
        workspaceRoot: env.repoDir,
        lastUserInput: '/kb-init'
      }, baseCtx);
      assert.equal(
        (step4SameTurn?.injectSteps || []).some((s) => (s.systemMessage?.systemMessage || '').includes('天工知识资产与项目导航唤醒（/kb-init）')),
        false
      );

      // 新一轮用户再次发送相同的 /kb-init（新 USER_INPUT step_index=10）应重新唤醒 1 次，且该新轮第 2 步不重复
      writeFileSync(txPath, [
        JSON.stringify({ type: 'USER_INPUT', step_index: 0, created_at: '2026-12-29T10:00:00Z', content: '/kb-init' }),
        JSON.stringify({ type: 'USER_INPUT', step_index: 10, created_at: '2026-12-29T10:05:00Z', content: '/kb-init' })
      ].join('\n') + '\n', 'utf8');
      const nextTurn1 = evaluateOnDemandConfigInject({
        conversationId: convId,
        invocationNum: 4,
        initialNumSteps: 11,
        workspaceRoot: env.repoDir,
        lastUserInput: '/kb-init'
      }, baseCtx);
      assert.equal(
        (nextTurn1?.injectSteps || []).some((s) => (s.systemMessage?.systemMessage || '').includes('天工知识资产与项目导航唤醒（/kb-init）')),
        true,
        '新一轮再次输入 /kb-init 应正常重新唤醒'
      );
      const nextTurn2 = evaluateOnDemandConfigInject({
        conversationId: convId,
        invocationNum: 5,
        initialNumSteps: 15,
        workspaceRoot: env.repoDir,
        lastUserInput: '/kb-init'
      }, baseCtx);
      assert.equal(
        (nextTurn2?.injectSteps || []).some((s) => (s.systemMessage?.systemMessage || '').includes('天工知识资产与项目导航唤醒（/kb-init）')),
        false,
        '新一轮后续步骤仍应去重'
      );

      // 2. 已建档重跑 /kb-init 分流（alreadyInitialized + recommendedAction: prefer_kb_sync）
      initGitRepo(env.repoDir);
      mkdirSync(join(env.repoDir, 'src', 'core'), { recursive: true });
      writeFileSync(join(env.repoDir, 'src', 'core', 'app.mjs'), 'export const ok = 1;\n', 'utf8');
      gitCommitAll(env.repoDir, 'init core');

      const firstPreview = runProjectInit(env.repoDir, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(firstPreview.plan.alreadyInitialized, false);
      assert.equal(firstPreview.plan.capabilityDiscovery.recommendedAction, firstPreview.plan.capabilityDiscovery.strategy);

      runProjectInit(env.repoDir, { apply: true, dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      const mapPath = join(env.repoDir, '.tiangong', 'project-map.md');
      const rawMap = readFileSync(mapPath, 'utf8');
      writeFileSync(mapPath, rawMap.replace(
        new RegExp(`${PROJECT_MAP_SEMANTIC_START}[\\s\\S]*?${PROJECT_MAP_SEMANTIC_END}`),
        [
          PROJECT_MAP_SEMANTIC_START,
          '## 架构语义区',
          '',
          '### 项目定位与主链路',
          '- **DemoRepo** 是回归验证示例仓库。',
          '',
          '### 业务能力路由',
          '- **核心运行**：主入口 `src/core/app.mjs`（运行主链路）。',
          PROJECT_MAP_SEMANTIC_END
        ].join('\n')
      ), 'utf8');

      const reinitPreview = runProjectInit(env.repoDir, { dataDir: env.dataDir, tiangongHome: env.tiangongHome });
      assert.equal(reinitPreview.plan.alreadyInitialized, true, '语义区已填实后重跑 init 应标记 alreadyInitialized');
      assert.equal(reinitPreview.plan.capabilityDiscovery.recommendedAction, 'prefer_kb_sync');
      assert.equal(formatProjectOpsText('init', reinitPreview).includes('优先使用 /kb-sync'), true);

      // 2b. --local-only 已建档私有仓库：重跑默认 init（不传 --local-only）亦须精准识别已建档并引导 /kb-sync
      const privEnv = makeTempEnv();
      try {
        initGitRepo(privEnv.repoDir);
        mkdirSync(join(privEnv.repoDir, 'src', 'core'), { recursive: true });
        writeFileSync(join(privEnv.repoDir, '.gitignore'), '.tiangong/\n', 'utf8');
        writeFileSync(join(privEnv.repoDir, 'src', 'core', 'app.mjs'), 'export const ok = 1;\n', 'utf8');
        gitCommitAll(privEnv.repoDir, 'init private ignored repo');

        const privApply = runProjectInit(privEnv.repoDir, {
          apply: true,
          localOnly: true,
          dataDir: privEnv.dataDir,
          tiangongHome: privEnv.tiangongHome
        });
        assert.equal(privApply.ok, true);
        const privMapPath = getPrivateProjectMapPath(privEnv.repoDir, {
          dataDir: privEnv.dataDir,
          tiangongHome: privEnv.tiangongHome
        });
        const privRaw = readFileSync(privMapPath, 'utf8');
        writeFileSync(privMapPath, privRaw.replace(
          new RegExp(`${PROJECT_MAP_SEMANTIC_START}[\\s\\S]*?${PROJECT_MAP_SEMANTIC_END}`),
          [
            PROJECT_MAP_SEMANTIC_START,
            '## 架构语义区',
            '',
            '### 项目定位与主链路',
            '- **PrivRepo** 是纯本机私有建档示例仓库。',
            '',
            '### 业务能力路由',
            '- **核心运行**：主入口 `src/core/app.mjs`（运行主链路）。',
            PROJECT_MAP_SEMANTIC_END
          ].join('\n')
        ), 'utf8');

        const privReinit = runProjectInit(privEnv.repoDir, { dataDir: privEnv.dataDir, tiangongHome: privEnv.tiangongHome });
        assert.equal(privReinit.plan.localOnly, true, '已建私有地图未显式传参时应沿用私有作用域');
        assert.equal(privReinit.plan.alreadyInitialized, true, '私有已建档项目重跑 init 须识别 alreadyInitialized');
        assert.equal(privReinit.plan.capabilityDiscovery.recommendedAction, 'prefer_kb_sync');
        assert.equal(privReinit.plan.mapTarget, 'private:project-map.md');

        const privCli = runContextOpsCli([
          'init', '--workspace', privEnv.repoDir,
          '--data-dir', privEnv.dataDir, '--home', privEnv.tiangongHome, '--json'
        ]);
        assert.equal(privCli.exitCode, 0);
        const privCliJson = JSON.parse(privCli.stdout);
        assert.equal(privCliJson.plan.alreadyInitialized, true, 'CLI 默认预览不传 --local-only 也应识别私有已建档');
        assert.equal(privCliJson.plan.capabilityDiscovery.recommendedAction, 'prefer_kb_sync');
      } finally {
        privEnv.cleanup();
      }

      // 3. L1 主题词放宽至 120 字符：12 条简洁业务主题（97 字符）完整透出不折断，超 120 字符才折叠
      const twelveTopics = [
        '记忆演进与送达', '配额缓存与目录', '防中断与安全围栏', '知识建档与体检',
        '会话洞察与编队', '开发服务器托管', '质量与工艺门禁', '侧栏控台与注入',
        '跨宿主轻量适配', '热更新与发版打包', '对标仓库追踪', 'MCP与运维工具'
      ];
      const line12 = renderProjectMapAnchorLine({
        filePath: mapPath,
        displayPath: '.tiangong/project-map.md',
        origin: 'shared',
        summary: 'DemoRepo 摘要',
        capabilityTopics: twelveTopics,
        lastSyncedCommit: 'abc12345'
      });
      assert.equal(line12.includes('MCP与运维工具'), true, '97 字符内 12 条主题词应完整呈现不截断');
      assert.equal(line12.includes('等12项'), false);

      const lineLong = renderProjectMapAnchorLine({
        filePath: mapPath,
        displayPath: '.tiangong/project-map.md',
        origin: 'shared',
        summary: 'DemoRepo 摘要',
        capabilityTopics: [...twelveTopics, '扩展能力甲', '扩展能力乙', '扩展能力丙', '扩展能力丁'],
        lastSyncedCommit: 'abc12345'
      });
      assert.equal(lineLong.includes('等16项'), true, '超过 120 字符预算时仍应折叠并标总项数');

      // 4. 项目地图（L1）翻阅率观测搭便车（共享路径 + Windows 反斜杠 + 私有路径 + 防跨项目误计）
      const brainDir = join(env.root, 'brain-map-stats');
      const wsPosix = env.repoDir.replace(/\\/g, '/');
      const wsWin = env.repoDir.replace(/\//g, '\\');
      const wsHash = workspaceHash(env.repoDir);
      const mkTx = (id, lines) => {
        const dir = join(brainDir, id, '.system_generated', 'logs');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'transcript.jsonl'), lines.join('\n') + '\n', 'utf8');
      };
      // m1: 注入 L1 + Windows 反斜杠读取共享地图
      mkTx('m1', [
        JSON.stringify({ type: 'SYSTEM_MESSAGE', content: `【天工项目地图 L1】DemoRepo（${wsPosix}）${'x'.repeat(1300)}` }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            { name: 'read_file', arguments: JSON.stringify({ Path: `${wsWin}\\.tiangong\\project-map.md` }) },
            { name: 'read_file', arguments: JSON.stringify({ Path: `${wsWin}\\src\\core\\app.mjs` }) }
          ]
        })
      ]);
      // m2: 注入 L1 + 未读取地图
      mkTx('m2', [
        JSON.stringify({ type: 'SYSTEM_MESSAGE', content: `【天工项目地图 L1】DemoRepo（${wsPosix}）${'x'.repeat(1300)}` }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            { name: 'read_file', arguments: JSON.stringify({ Path: `${wsPosix}/src/core/app.mjs` }) },
            { name: 'mcp_agy-fast_fast_batch_search', arguments: '{}' }
          ]
        })
      ]);
      // m3: 注入 L1 + 读取私有地图路径
      mkTx('m3', [
        JSON.stringify({ type: 'SYSTEM_MESSAGE', content: `【天工项目地图 L1】DemoRepo（${wsPosix}）${'x'.repeat(1300)}` }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            { name: 'read_file', arguments: JSON.stringify({ Path: `C:/Users/example/.tiangong/projects/${wsHash}/project-map.md` }) },
            { name: 'read_file', arguments: JSON.stringify({ Path: `${wsPosix}/src/core/app.mjs` }) }
          ]
        })
      ]);
      // m4: 注入 L1 + 读取其他项目的 project-map.md（不得误计为本仓库翻阅）
      mkTx('m4', [
        JSON.stringify({ type: 'SYSTEM_MESSAGE', content: `【天工项目地图 L1】DemoRepo（${wsPosix}）${'x'.repeat(1300)}` }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            { name: 'read_file', arguments: JSON.stringify({ Path: 'd:/other-repo/.tiangong/project-map.md' }) },
            { name: 'mcp_agy-fast_fast_read_slices', arguments: JSON.stringify({ cwd: 'd:/other-repo', lineRanges: ['.tiangong/project-map.md:1-30'] }) },
            { name: 'read_file', arguments: JSON.stringify({ Path: `${wsPosix}/src/core/app.mjs` }) }
          ]
        })
      ]);
      // m5: 未收到 SYSTEM_MESSAGE 注入，仅工具输出中读取了源码字面量「【天工项目地图 L1】」（不得虚高 injected 分母）
      mkTx('m5', [
        JSON.stringify({ type: 'USER_INPUT', content: `帮我查看 ${wsPosix} 的源码` }),
        JSON.stringify({ type: 'GENERIC', content: `const marker = '【天工项目地图 L1】'; ${'x'.repeat(1300)}` }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            { name: 'read_file', arguments: JSON.stringify({ Path: `${wsPosix}/src/core/app.mjs` }) },
            { name: 'mcp_agy-fast_fast_batch_search', arguments: '{}' }
          ]
        })
      ]);

      const stats = collectCodegraphUsageStats(env.repoDir, { dataDir: env.dataDir, brainDir });
      assert.equal(stats.projectMap.main.total, 5);
      assert.equal(stats.projectMap.main.injected, 4, '工具返回中的源码字面量不得误计为 L1 注入样本');
      assert.equal(stats.projectMap.main.readMap, 2, '仅命中本仓库共享与私有地图，不误计其他项目绝对路径或异仓 cwd 相对路径');
      assert.equal(stats.projectMap.main.readAfterInject, 2);
      assert.equal(stats.projectMap.main.readRate, 50);
      assert.equal(stats.projectMap.main.readCalls, 2);

      const auditReport = runUnifiedAssetAudit({
        workspaceRoot: env.repoDir,
        scope: 'project',
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome,
        homeDir: env.homeDir,
        brainDir
      });
      const auditText = formatUnifiedAssetAuditText(auditReport);
      assert.equal(auditText.includes('项目地图（L1）主会话翻阅率：50%'), true);
    } finally {
      env.cleanup();
    }
  });

  it('回归防线：runProjectInit 写入/合并共享 .tiangong/policy.json 时自动补 version: 1 且不覆写既有非空版本', () => {
    const env = makeTempEnv();
    try {
      mkdirSync(join(env.repoDir, 'docs'), { recursive: true });
      writeFileSync(join(env.repoDir, 'docs', 'guide.md'), '# 开发指南\n\n## 架构\n说明正文。\n');

      // 1. 存量缺 version 且含 deadLinkIgnore 的文件合并后自动补 version: 1 并保留原键
      mkdirSync(join(env.repoDir, '.tiangong'), { recursive: true });
      const policyPath = join(env.repoDir, '.tiangong', 'policy.json');
      writeFileSync(policyPath, JSON.stringify({ deadLinkIgnore: ['wwwroot/admin'] }, null, 2));

      const res = runProjectInit(env.repoDir, {
        apply: true,
        docSources: [{ path: 'docs', mode: 'auto' }],
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(res.ok, true);
      const parsed = JSON.parse(readFileSync(policyPath, 'utf8'));
      assert.equal(parsed.version, 1, '合并存量无 version 文件后必须自动补齐 version: 1');
      assert.deepEqual(parsed.deadLinkIgnore, ['wwwroot/admin'], '必须保留存量 deadLinkIgnore 字段');
      assert.equal(parsed.projectDocs?.enabled, true);
      assert.equal(parsed.projectDocs?.sources?.some((s) => s.path === 'docs'), true);

      // 2. 存量已有 version: 2 时合并不得擅自改写原版本号
      writeFileSync(policyPath, JSON.stringify({ version: 2, deadLinkIgnore: ['keep'] }, null, 2));
      const res2 = runProjectInit(env.repoDir, {
        apply: true,
        docSources: [{ path: 'docs', mode: 'auto' }],
        dataDir: env.dataDir,
        tiangongHome: env.tiangongHome
      });
      assert.equal(res2.ok, true);
      const parsed2 = JSON.parse(readFileSync(policyPath, 'utf8'));
      assert.equal(parsed2.version, 2, '存量显式 version 不得被覆写');
    } finally {
      env.cleanup();
    }
  });
});
