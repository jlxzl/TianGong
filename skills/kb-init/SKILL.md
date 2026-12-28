---
name: kb-init
description: 天工新旧项目知识建档技能（/kb-init）：扫描技术栈、构建测试命令、.gitignore 冲突、存量文档死链与既有项目记忆，预览确认后生成分区宏观地图（.tiangong/project-map.md）、挂接 L2 项目文档索引（支持 --local-only 纯本机零改仓），填实低漂移语义区后锁定初始水位线。不用于记忆瘦身与规则体检（交由 kb-audit），也不用于已建档项目的日常增量漂移同步（交由 kb-sync）。
---

# 天工新 / 旧项目统一建档（/kb-init）

严格遵循「先只读扫描体检预览 → 确认共享/私有策略与排除死链文档 → 落盘骨架 → 填实低漂移语义区（清零待补充占位符）→ 锁定正式水位线」五步铁律。绝不推倒或覆写旧项目任何现有手写文档，绝不留下满屏「待补充」的空壳地图草草收工。

以下 `<PLUGIN_ROOT>` 替换为当前天工插件根目录，`<WORKSPACE>` 替换为目标项目绝对路径。

## 1. 先跑只读建档预览（零改仓库）

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" init --workspace "<WORKSPACE>" --json
```

向用户清晰呈报 6 项真实扫描结果并请确认：
1. **项目形态**：`new`（新项目极简起盘）或 `existing`（旧项目存量纳管，原文档一字不覆写）；
2. **存放模式与 `.gitignore` 风险**：默认共享 `.tiangong/project-map.md` + `.tiangong/policy.json`；**若预览检出 `plan.ignoredByGit` 非空**（说明 `.tiangong/` 被 `.gitignore` 忽略），必须明确提示「要么先在 `.gitignore` 放行共享文件，要么直接改用 `--local-only` 纯本机私有模式（零改动仓库）」；
3. **候选 L2 文档源与死链预检**：展示推荐挂入的目录、自动排除的历史归档子目录、命中的现行文档样本，以及 `plan.brokenCandidateDocs`（**含死链的旧现行文档不得盲目挂进 L2**，请用户决定先修死链还是加入 `exclude`）；
4. **本项目存量活跃记忆**：汇报 `plan.existingProjectMemoriesCount`，后续撰写语义区时需参考已有核心项目记忆，避免地图与记忆内容割裂或重复；
5. **`AGENTS.md` 引用**：仅在共享模式且未被 `.gitignore` 忽略时，询问是否附加 `--link-agents` 在 `AGENTS.md` 末尾补一行 `@[项目宏观地图](.tiangong/project-map.md)`；
6. **CodeGraph（L3）状态**：若代码规模适合且尚未建索引，说明可选执行 `codegraph init`（并将 `.codegraph/` 加入忽略）。

## 2. 用户确认后落盘骨架

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" init --workspace "<WORKSPACE>" --apply --text
```

- 按用户选择附加 `--link-agents` 或 `--local-only`；
- 仅修改共享/私有地图的机器自动区及文档源配置，不改动任何其他已有项目文档。

## 3. 填实低漂移语义区（硬验收，禁留占位符）

读取刚生成的项目地图，仅填充 `<!-- tg:semantic-start -->` 与 `<!-- tg:semantic-end -->` 之间的**低漂移语义区**：
- 只写四类低漂移高价值结论：项目一句话定位、核心数据流与入口、各核心模块职责边界、架构红线与高频禁区（同步核对当前项目已有核心记忆防两张皮）；
- **严禁抄录具体函数名、行号、易变临时进度或照抄自动区已列出的目录与命令**（目录与命令由自动区维护，符号调用链交给 CodeGraph）；
- 必须确保地图中**不再残留任何「待补充」占位符**。

## 4. 锁定正式初始水位线

语义区填实后，执行一次同步锁定正式水位线（消除 `semanticPending`）：

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" sync --workspace "<WORKSPACE>" --advance-watermark --text
```

回报最终建档结果：地图路径、L2 已索引篇数与节数、语义区覆盖摘要及初始水位线状态。
