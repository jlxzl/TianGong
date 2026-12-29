---
name: kb-init
description: 天工新旧项目知识建档技能（/kb-init）：扫描技术栈、构建测试命令、.gitignore 冲突、存量文档死链与既有项目记忆，预览确认后生成分区宏观地图（.tiangong/project-map.md）、挂接 L2 项目文档索引（支持 --local-only 纯本机零改仓），填实低漂移语义区后锁定初始水位线。不用于记忆瘦身与规则体检（交由 kb-audit），也不用于已建档项目的日常增量漂移同步（交由 kb-sync）。
---

# 天工新 / 旧项目统一建档（/kb-init）

严格遵循「先只读扫描体检预览 → 确认共享/私有策略、存量规则去重口径与 L2 文档清单 → 落盘骨架 → 填实精简低漂移语义区（清零待补充占位符）→ 锁定干净基线水位线」五步铁律。绝不推倒或覆写旧项目任何现有手写文档，绝不在地图里复述已有常驻规则、记忆或审查清单，绝不留下满屏「待补充」的空壳地图草草收工。

以下 `<PLUGIN_ROOT>` 替换为当前天工插件根目录，`<WORKSPACE>` 替换为目标项目绝对路径。

## 1. 先跑只读建档预览（零改仓库）

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" init --workspace "<WORKSPACE>" --json
```

向用户清晰呈报 6 项真实扫描结果并请确认：
1. **项目形态**：`new`（新项目极简起盘）或 `existing`（旧项目存量纳管，原文档一字不覆写）；
2. **存放模式与 `.gitignore` 纪律**：共享模式写入 `.tiangong/project-map.md` + `.tiangong/policy.json`；**若预览检出 `plan.ignoredByGit` 非空**（说明原仓 `.gitignore` 已禁止 `.tiangong/` 入库），**默认推荐直接改用 `--local-only` 纯本机私有模式（零改动仓库且 L1/L2 同样生效）**，不主动诱导撕开团队 `.gitignore`；
3. **L1 生效通道与存量规则去重**：L1 地图已由天工开局自动投递 1 行极薄按需索引（共享与 `--local-only` 均生效），**默认不再推荐 `--link-agents` 把整篇地图内联进 `AGENTS.md`**（避免双倍复读与刷新打穿缓存）。若 `plan.existingRuleOverlap.hasSubstantialRules` 为真，必须先读取现有 `AGENTS.md` / `CLAUDE.md`，明确默认走**轻薄导航模式**（不动原文件，地图只补架构缺口，严禁复述已有规则）；当存量规则 >= 8 KB 时可顺带提供**可选瘦身迁移建议**，须经用户明确批准才动原规则文件；
4. **候选 L2 文档源与死链预检**：展示推荐挂入的目录、自动排除的历史归档与空白模板（`_template.md`）、命中的现行文档样本，以及 `plan.brokenCandidateDocs`（**含死链的旧现行文档不得盲目挂进 L2**，请用户决定先修死链还是加入 `exclude`）；
5. **本项目存量活跃记忆**：汇报 `plan.existingProjectMemoriesCount`，后续撰写语义区时只做对齐核查、**严禁把已有项目记忆或 L2 审查清单复述进地图**；
6. **CodeGraph（L3）状态**：若代码规模适合且尚未建索引，说明可选执行 `codegraph init`（并将 `.codegraph/` 加入忽略）。

## 2. 用户确认后落盘骨架

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" init --workspace "<WORKSPACE>" --apply --text
```

- 按用户选择附加 `--local-only`（仅当用户明确要求内联进规则且无冲突时才附加 `--link-agents`）；
- CLI 会先写入 L2 文档源配置，再以最新快照回刷地图自动事实区（确保刚挂载的 L2 入口立即落盘），不改动其他已有项目文档。

## 3. 填实精简低漂移语义区（硬验收，禁复读、禁留占位符）

读取刚生成的项目地图与现有 `AGENTS.md` / `CLAUDE.md`（若存在），仅填充 `<!-- tg:semantic-start -->` 与 `<!-- tg:semantic-end -->` 之间的**低漂移语义区**（老项目严格控制在 40–60 行以内）：
- 只写四类低漂移高价值结论：项目一句话定位（首条将作为开局 L1 极薄索引摘要）、核心数据流与入口、仅补足已有规则未覆盖的核心模块职责边界、极简架构红线；
- **严禁复述 `AGENTS.md` / `CLAUDE.md` 已有段落、已有项目记忆或已挂载 L2 审查清单**；严禁纳入被 `.gitignore` 忽略的本机私密目录；严禁抄录具体函数名、行号、易变临时进度或照抄自动区命令；
- 必须确保地图中**不再残留任何「待补充」占位符**。

## 4. 锁定正式初始水位线并验收干净基线

语义区填实后，执行一次同步锁定正式水位线（消除 `semanticPending`）：

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" sync --workspace "<WORKSPACE>" --advance-watermark --text
```

核验 `sync` 返回干净基线（零死链、零误报；若存在需豁免的文档示例路径可在 `.tiangong/policy.json` 配置 `deadLinkIgnore` 后复验），最后回报最终建档结果：地图路径、L1 运行期生效通道、L2 已索引篇数与节数、语义区去重摘要及初始水位线状态。
