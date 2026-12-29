---
name: kb-sync
description: 天工已建档项目手动增量同步技能（/kb-sync）：按本机私有 Git 水位线与工作区未提交变更检测顶层与二级业务模块漂移、构建清单变动、地图/规则/L2 文档/项目记忆四方路径死链与失效文档源，零漂移快速刷新自动区与缓存，有漂移仅出精确局部 diff 确认后推进水位线。不用于未建档项目首次建档（交由 kb-init），也不用于记忆全库瘦身与全局规则体检（交由 kb-audit）。
---

# 天工项目导航与文档手动增量同步（/kb-sync）

严格保持**手动触发**，开发改码过程中绝不自动修改项目文档。聚焦「代码结构、业务能力路由地图、L2 文档与项目记忆」四方一致性校验，同时捕捉“目录没变但核心业务已大改”的语义漂移。对纯地图局部补齐默认**直接增量更新并后置展示 diff**，仅在涉及删改用户手写 L2 文档、移除 L2 源或清理项目记忆时才事前请示确认。

以下 `<PLUGIN_ROOT>` 替换为当前天工插件根目录，`<WORKSPACE>` 替换为目标项目绝对路径。

## 1. 先算结构漂移、四方死链与业务语义复核线索（低开销）

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" sync --workspace "<WORKSPACE>" --refresh-auto --json
```
（若仓库维护了 `.tiangong/memory.json` 共享经验且刚做过编辑，可追加 `--sync-shared` 一并双向同步。）

该命令先刷新地图的 `<!-- tg:auto-start -->` 自动事实区（严格原样保留语义区）并重刷 L2 文档索引缓存，同时结合本机私有 `lastSyncedCommit` 与工作区未提交变更输出两类账单：
- **未建档前置检查**：若 `initialized === false`（既无项目地图也无水位线），立即停止并转为执行 `/kb-init` 完成建档（CLI 会自动阻断空推水位线）；
- **硬漂移（`drift.needsSemanticUpdate === true`）**：顶层目录增删（`addedTopDirs`/`removedTopDirs`）、二级业务模块增删（`addedModuleDirs`/`removedModuleDirs`）、构建清单变更（`changedManifests`）、四方路径死链（`brokenPathsByFile` / `brokenMemoryAnchors`）、失效 L2 文档源（`missingDocSources`）、残留占位符（`semanticPlaceholder`）或旧水位不可达（`watermarkUnreachable`）；
- **业务语义复核软线索（`drift.needsSemanticReview === true`）**：即使目录未增删且零死链，仍精准捕捉三类业务变动：
  1. `touchedAnchoredPaths`：地图语义区显式引用的核心锚点文件发生改动/重命名，或引用目录非测试源码变动 >= 3 文件；
  2. `changedModulesSummary` + `recentCommits`：单个业务模块非测试源码改动 >= 3 文件或新增 >= 2 文件（高热业务模块）；
  3. `staleDocsHints`：L2 现行文档本身未动，但其引用的核心源码发生实质变动（单边过期线索）。

## 2. 按三档实况分流处置并推进水位线

### 情况 A：零硬漂移且零软线索（`needsSemanticUpdate === false && needsSemanticReview === false`）

- 若工作树干净，直接推进水位线并简洁回报「无架构/业务漂移与死链，已刷新自动区与 L2 索引」；
- 若工作区仍有未提交业务改动，已刷新自动区与 L2 缓存，提醒待提交后再锁定 Git 水位线（或按需推进）。

### 情况 B：仅命中业务语义复核软线索，或仅需局部修订项目地图（不动手写 L2 文档与记忆）

**无需重读全仓，也无需停下让用户逐条审批**：
1. 仅围绕 `touchedAnchoredPaths`、高热 `changedModulesSummary` 与 `recentCommits` 精准核查相关模块的 `git diff --stat` / 关键入口改动（必要时用 `codegraph_explore` 核实新入口）；
2. 判断这批改动是否改变了业务能力路由（新增核心主题/入口、关键锚点改名拆分、职责边界迁移）或已实证红线：
   - **纯内部修 bug / 局部重构，不影响业务路由与红线**：直接推进水位线，明确汇报「已核查热点变动（列出涉及模块），导航路由无需调整」；
   - **确实需要调整业务能力路由**：直接对 `.tiangong/project-map.md` 做精准局部更新，重跑一次 `sync --refresh-auto --json` 核验零死链，再执行 `--advance-watermark` 锁定新水位线，并在回报中**直接贴出修改摘要与 diff 供用户事后扫一眼纠偏**。
3. 若同时命中 `staleDocsHints`（L2 现行文档疑似单边过期），不擅改用户手写 L2 文档，在汇报末尾列出受影响文档名与具体变动源码路径供用户决定是否同步修订。

### 情况 C：涉及删改用户手写 L2 文档/规则死链、移除 L2 文档源或清理断链记忆

严禁未经处理直接 `--advance-watermark` 掩盖硬漂移，也严禁擅自删改用户手写文档或记忆库：
- 地图自身的死链与模块增删可直接完成局部修正并展示 diff；
- 针对 `brokenPathsByFile` 中的其他文档/规则死链、`brokenMemoryAnchors` 断链记忆、`missingDocSources` 失效文档源，列出精确处置建议等待用户确认后再落盘，复验清零后执行：

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" sync --workspace "<WORKSPACE>" --advance-watermark --text
```
