---
name: kb-sync
description: 天工已建档项目手动增量同步技能（/kb-sync）：按本机私有 Git 水位线与工作区未提交变更检测顶层与二级业务模块漂移、构建清单变动、地图/规则/L2 文档/项目记忆四方路径死链与失效文档源，零漂移快速刷新自动区与缓存，有漂移仅出精确局部 diff 确认后推进水位线。不用于未建档项目首次建档（交由 kb-init），也不用于记忆全库瘦身与全局规则体检（交由 kb-audit）。
---

# 天工项目导航与文档手动增量同步（/kb-sync）

严格保持**手动触发**，开发改码过程中绝不自动修改项目文档。聚焦「代码结构、宏观地图、L2 文档与项目记忆」四方一致性校验，绝不跳过未解决的漂移或死链盲目推进水位线。

以下 `<PLUGIN_ROOT>` 替换为当前天工插件根目录，`<WORKSPACE>` 替换为目标项目绝对路径。

## 1. 先算结构漂移与四方死链（低开销）

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" sync --workspace "<WORKSPACE>" --refresh-auto --json
```
（若仓库维护了 `.tiangong/memory.json` 共享经验且刚做过编辑，可追加 `--sync-shared` 一并双向同步。）

该命令先刷新地图的 `<!-- tg:auto-start -->` 机器自动事实区（严格原样保留语义区）并重刷 L2 文档索引缓存，同时结合本机私有 `lastSyncedCommit` 与工作区未提交变更输出精确漂移账单：
- **未建档前置检查**：若 `initialized === false`（既无项目地图也无水位线），立即停止并引导用户先运行 `/kb-init` 完成建档（CLI 会自动阻断空推水位线）；
- **结构漂移**：顶层目录增删（`addedTopDirs` / `removedTopDirs`）、**二级业务模块与技能目录增删**（`addedModuleDirs` / `removedModuleDirs`）、构建与测试清单变更（`changedManifests`）、以及工作区尚未提交的文档/清单变动（`uncommittedChanges`）；
- **四方路径死链与失效源**：项目地图、项目规则与已挂载 L2 文档中的失效路径（`brokenPathsByFile`）、**当前项目活跃记忆中的失效路径锚点**（`brokenMemoryAnchors`）、以及已不存在的 L2 文档源（`missingDocSources`）；
- **占位符与水位异常**：地图语义区是否仍含未填「待补充」占位符（`semanticPlaceholder`），以及是否因 rebase/force-push 导致旧水位不可达（`watermarkUnreachable`）。

## 2. 按漂移实况分场景收尾

### 情况 A：零语义漂移与零死链（`drift.needsSemanticUpdate === false`）

- 若工作区有未提交代码改动，提醒用户「已刷新自动区与 L2 缓存；建议待改动提交后再锁定 Git 水位线」，或按用户确认推进水位线；
- 若工作树干净，直接推进水位线并简洁回报「无架构漂移与死链，已刷新自动区与 L2 索引」：
  ```bash
  node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" sync --workspace "<WORKSPACE>" --advance-watermark --text
  ```

### 情况 B：存在架构漂移、死链、失效源或未填占位符（`drift.needsSemanticUpdate === true`）

严禁未经处理直接 `--advance-watermark` 掩盖漂移！必须逐项列出受影响面并给出**精确局部修改建议**等待用户确认：
1. **地图语义区局部 diff**：仅针对新增/移除的业务模块目录、变更的构建清单或未填占位符更新语义段落；
2. **文档死链局部 diff**：针对 `brokenPathsByFile` 中的失效路径给出精确替换或删除建议（历史归档目录不回改）；
3. **项目记忆断链处置**：针对 `brokenMemoryAnchors` 给出修订或归档建议（如需批量清理记忆可配合 `apply-memory-actions` 或 `/kb-audit`）；
4. **失效 L2 文档源清理**：针对 `missingDocSources` 清理 `.tiangong/policy.json` 或本机私有配置中的死源。

待用户确认并落盘上述局部修复后，重跑一次 `sync --refresh-auto --json` 核验 `needsSemanticUpdate === false`（且无死链残留），再执行 `--advance-watermark` 锁定新水位线：

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" sync --workspace "<WORKSPACE>" --advance-watermark --text
```
