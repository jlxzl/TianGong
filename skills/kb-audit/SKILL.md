---
name: kb-audit
description: 天工知识资产瘦身、记忆与文档体检清理技能（/kb-audit）：支持当前项目聚焦精简与跨项目全库大扫除，输出按项目分布表、同主题碎片合并簇、记忆 6 桶硬筛（含外部导入防复活退役）、规则/文档死链与 CodeGraph 触发实况，批复后批量落盘。不用于首次项目建档（交由 kb-init）、既有项目手动水位增量同步（交由 kb-sync）、单条记忆即时纠正，或仅瘦身全局个人规则。
---

# 天工知识资产体检与记忆瘦身（/kb-audit）

严格遵循「先定作用域并跑确定性 CLI 算硬账 → 对照真实代码与内容语义核实 → 按实质减量目标分组呈报 → 用户批复后事务落盘」四步铁律。绝不靠记忆猜测现状，绝不未经用户确认擅自删改手写规则、历史文档或记忆库，绝不篡改磁盘上的原始外部导入文件。

## 1. 先区分作用域（拒绝两边不靠）

以下 `<PLUGIN_ROOT>` 替换为当前天工插件根目录，`<WORKSPACE>` 替换为当前项目绝对路径：

- **场景 A：整理当前项目的记忆与文档（默认聚焦，不卷入无关老项目）**
  ```bash
  node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" audit --workspace "<WORKSPACE>" --scope project --json
  ```
- **场景 B：跨项目记忆库大扫除（盘点全库全部项目的原生 + 外部导入 + 全局记忆）**
  ```bash
  node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" audit --workspace "<WORKSPACE>" --scope all --json
  ```
  需逐条深度核查全库标题、正文与合并簇时，可附 `--export-active "<SCRATCH_DIR>"` 按项目脱敏分片导出，直接派并行只读 `research` 子代理对照各自源码核实（**派工 brief 须注明档位升序：`T0` 最低/按需检索 `< T1` 开局索引 `< T2` 情境自动送达 `< T3/T4` 硬档**，避免子代理方向判反）。
- **场景 C：仅核查全局记忆、宿主常驻规则与技能库**
  ```bash
  node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" audit --scope global --json
  ```
- 若用户同时要瘦身宿主全局常驻规则，可补充运行 `node "<PLUGIN_ROOT>/dist/personal-rules-audit-cli.mjs" --text`。

## 2. 面向实质减量核实（严禁「批量 verify 消红灯」形式主义）

**反偏移红线**：体检目标是为知识资产真正瘦身提纯、减少冗余噪声，而不是为了把待处理数字清零就对大批旧记忆一律盖章 `verify` 续期！

检视确定性账单时必须聚焦四块硬指标（跳过 F 桶健康项）：
1. **演进收件箱全部待审提案（`inbox.items` 与 `inbox.otherProjects`，全作用域必查）**：无论运行 `--scope project` 还是 `--scope all`，只要 `inbox.totalPending > 0`，必须逐条核实收件箱内所有待审提案（含其他工作区共见项）的来源（兜底草稿 / 语义提炼 / 门禁校准 / 人工变更）、原话或正文摘要、预检态（`ready`/`revalidated`/`stale`/`superseded`）与是否含占位符，绝不可跳过或只审已入库记忆不管收件箱；
2. **按项目记忆分布（`memories.byProject`，全库模式必看）**：先看每个项目的原生/外部/已退役条数占比，优先向用户呈报「哪些历史项目已停更或告一段落，可直接按项目整批退役静音/归档」；
3. **同主题碎片簇与结构噪音（`memories.topicClusters` 与 `memories.hygieneHints`）**：
   - 对同项目前缀簇与关联簇（`splitFrom`、`[[wiki-link]]` 互引、共享具体 `pathGlobs`），检查能否**合并为 1 条精炼核心记忆**或**沉淀回项目文档章节后再清理旧碎片**；标注 `prefix_only_multi_subdomain` 的大前缀（如多子域共用项目名）须按子域拆核，严禁硬揉成大杂烩；
   - 同步审阅 `hygieneHints`（英文 slug 标题、T1/T2 空触发器、非法非相对 path 触发器、失效 `[[wiki-link]]` 双链、泛词触发器）做一并提纯；
4. **A–E 桶硬筛 + 文档/规则/CodeGraph 实况**：
   - **A 桶（硬异常）**：源已删外部记忆、`conflicted / not_holding / over_delivered`、降档后仍高误送外部记忆；
   - **B 桶（路径锚点失效）**：正文或路径触发器引用的仓库文件已不存在（`--scope all` 下跨项目各自按真实根目录核验）；
   - **C 桶（长期僵尸）**：超期零送达或可归因被动送达高频零使用（已排除跨宿主无归因渠道、有效核验期及最近修订后的新观测窗）；
   - **D 桶（跨层重复）**：记忆之间、或记忆与项目规则/个人文档高度重叠；
   - **E 桶（到期/高龄待核验）**：超复核期、超 60 天未验或从未核验过的外部导入记忆；
   - 同步检视项目现行死链文档、未索引大文档、天工技能库静态健康（高危错误与中低警告）与 CodeGraph 实测触发率。

## 3. 分组呈报等用户批复

输出清晰、可直接决策的处置单（每项附 1 句真实代码/账本依据）：
1. **演进收件箱待审提案（必含全量 pending）**：明确区分为「建议采纳（`approve_proposal`）」「建议忽略驳回（`reject_proposal`，如一次性噪音兜底草稿、已过期/被替代提案）」「需改写后采纳或去面板确认（含占位符草稿或 `rule_patch` / `tier_change` 硬档提案）」，逐条给出建议与理由；
2. **整项目退役 / 直接清理（最大减量，区分 `forget` 与 `archive`）**：
   - 已停更项目或废弃的外部导入记忆：走天工侧 `dismiss`（保留防复活墓碑、不删磁盘原文件、不进索引、面板默认隐藏）；
   - **原生记忆合并后废弃的旧碎片、确认永不复用的一次性废条、已移出 `.tiangong/memory.json` 的共享条目**：优先走 `forget` 直接删主表行（修订历史仍保留完整快照可随时撤销，保持主表与面板清爽）；
   - **可能回看的历史决策或需防 `/evolve` 反复挖回的淘汰教训**：走 `archive` 归档留痕；
3. **碎片合并 / 沉淀文档 / 修订降档**：`topicClusters` 中建议合并或写入项目文档的碎片簇、过时细节与标题/触发器修订、高频误送的 `T2` 降为 `T1`/`T0`、长期高价值外部记忆 `convert` 转为天工原生并规范中文标题；
4. **保留续期 / 待拍板**：仅对确认仍在活跃维护且确有价值的条目建议 `verify` 续期 60–90 天，以及存在口径分歧需用户拍板的条目。

## 4. 批复后批量事务落盘（零提案铁律）

**零提案落盘铁律**：用户已在 `/kb-audit` 审阅并批复后的全部记忆处置与收件箱裁决（包括**全局记忆的正文/触发器修订 `update`**、**已从 `.tiangong/memory.json` 移除的共享记录清理 `forget`**，以及**演进收件箱提案的采纳 `approve_proposal` 与驳回忽略 `reject_proposal`**），必须全部写入临时 JSON 文件经 `apply-memory-actions` 直接事务落盘（全程复用官方审批引擎与可追溯可撤销账本）。**严禁在 `/kb-audit` 落盘阶段回退调用 MCP `memory_update` / `memory_forget`**（二者面向日常未确认会话，会对全局与仓库共享记忆二次生成演进收件箱提案）。硬档 `T3`/`T4` 记忆及 `rule_patch` / `tier_change` 提案绑定活跃守卫或常驻规则，不可经无确认凭据通道直接改写，须提示用户在面板降级或确认后再调整（若用户确认放弃，可直接 `reject_proposal` 驳回）。

待用户明确批复（如指定退役项目、合并簇、采纳/忽略收件箱提案或批准清单），将批准动作写成 UTF-8 无 BOM 临时 JSON 文件（支持 `dismiss` / `restore` / `downgrade` / `archive` / `verify` / `convert` / `update` / `forget` / `approve_proposal` / `reject_proposal`）：

```json
{
  "actions": [
    { "id": 141, "action": "reject_proposal", "reason": "一次性生图兜底草稿，无跨会话复用价值" },
    { "id": 150, "action": "approve_proposal", "reason": "经核实有效，直接采纳落盘" },
    { "id": 65, "action": "dismiss", "reason": "外部源文件已删除，天工侧退役静音" },
    { "id": 50, "action": "downgrade", "toTier": "T1", "reason": "高频误送，降至 T1 按需取阅" },
    { "id": 185, "action": "archive", "reason": "长期零使用，归档清理" },
    { "id": 26, "action": "update", "toTier": "T1", "body": "修订后的精炼正文", "triggers": { "errorCategories": ["module_not_found"] }, "reason": "移除宽泛触发词并精炼正文" },
    { "id": 28, "action": "forget", "reason": "已沉淀入仓库文档并从 .tiangong/memory.json 移除" },
    { "id": 204, "action": "verify", "reviewDueDays": 90, "reason": "确认仍活跃有效" }
  ]
}
```

**落盘契约速查**：
- 档位升序：`T0`（最低/按需检索）`< T1`（开局索引）`< T2`（情境自动送达）`< T3/T4`（硬档禁直改）；
- 外部转原生 `convert` **保持原 ID 不变**，可在同份 `actions` JSON 紧跟同 ID 的 `update` 一步完成「转原生 + 中文规范标题 + 正文与触发器精修」；
- `triggers.paths` 仅接受工作区内相对路径（禁 `/` 开头、`~`、盘符或 `..`），清理旧外部记忆的非法 path 须显式传 `paths: [...]` 或 `paths: []`；
- 仓库共享经验 `project_shared`（`.tiangong/memory.json`）不走 `apply-memory-actions` 的 `update`，须直接编辑仓库 `.tiangong/memory.json` 后在落盘命令附加 `--sync-shared` 完成双向同步。

先预览或直接事务落盘（全程复用官方审批引擎与可追溯修订账本且绝不产生多余提案；外部 `dismiss` 绝不改动原始外部文件且支持 `restore` 恢复；清理仓库共享记忆前须先从 `.tiangong/memory.json` 移除对应条目，再附 `--workspace "<WORKSPACE>"` 执行 `forget` 或 `--sync-shared` 同步清理库记录；含占位符的兜底草稿若确有长期价值，须先精炼写入正式记忆再 `reject_proposal` 关闭旧草稿）：

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" apply-memory-actions --workspace "<WORKSPACE>" --file "<ACTIONS_JSON>" --text
```
（若同步编辑了当前仓库 `.tiangong/memory.json`，追加 `--sync-shared` 一步完成双向同步。）

落盘完成后重跑对应范围的 `audit --text`，向用户汇报**真实活跃记忆条数变化**与**演进收件箱待审条数变化**（而不仅是告警数变化）。
