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
- **场景 C：仅核查全局记忆、宿主常驻规则与技能库**
  ```bash
  node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" audit --scope global --json
  ```
- 若用户同时要瘦身宿主全局常驻规则，可补充运行 `node "<PLUGIN_ROOT>/dist/personal-rules-audit-cli.mjs" --text`。

## 2. 面向实质减量核实（严禁「批量 verify 消红灯」形式主义）

**反偏移红线**：体检目标是为知识资产真正瘦身提纯、减少冗余噪声，而不是为了把待处理数字清零就对大批旧记忆一律盖章 `verify` 续期！

检视确定性账单时必须聚焦三块硬指标（跳过 F 桶健康项）：
1. **按项目记忆分布（`memories.byProject`，全库模式必看）**：先看每个项目的原生/外部/已退役条数占比，优先向用户呈报「哪些历史项目已停更或告一段落，可直接按项目整批退役静音/归档」；
2. **同主题碎片簇（`memories.topicClusters`）**：针对同项目 `>= 3` 条共享业务前缀的碎片记忆，检查能否**合并为 1 条精炼核心记忆**或**沉淀回项目文档章节后再清理旧碎片**；
3. **A–E 桶硬筛 + 文档/规则/CodeGraph 实况**：
   - **A 桶（硬异常）**：源已删外部记忆、`conflicted / not_holding / over_delivered`、降档后仍高误送外部记忆；
   - **B 桶（路径锚点失效）**：正文或路径触发器引用的仓库文件已不存在；
   - **C 桶（长期僵尸）**：超期零送达或可归因被动送达高频零使用（已排除跨宿主无归因渠道与有效核验期）；
   - **D 桶（跨层重复）**：记忆之间、或记忆与项目规则/个人文档高度重叠；
   - **E 桶（到期/高龄待核验）**：超复核期、超 60 天未验或从未核验过的外部导入记忆；
   - 同步检视项目现行死链文档、未索引大文档、天工技能库静态健康（高危错误与中低警告）与 CodeGraph 实测触发率。

## 3. 分组呈报等用户批复

输出清晰、可直接决策的处置单（每项附 1 句真实代码/账本依据）：
1. **整项目退役 / 直接归档（最大减量）**：已停更项目的整批外部记忆（走天工侧 `dismiss` 防同步复活且不删原文件）或原生记忆（走 `archive`）、源已删外部项、确认过时/已办结条目；
2. **碎片合并 / 沉淀文档 / 修订降档**：`topicClusters` 中建议合并或写入项目文档的碎片簇、过时细节修订、高频误送的 `T2` 降为 `T1`/`T0`、长期高价值外部记忆 `convert` 转为天工原生；
3. **保留续期 / 待拍板**：仅对确认仍在活跃维护且确有价值的条目建议 `verify` 续期 60–90 天，以及存在口径分歧需用户拍板的条目。

## 4. 批复后批量事务落盘（零提案铁律）

**零提案落盘铁律**：用户已在 `/kb-audit` 审阅并批复后的全部记忆处置（包括**全局记忆的正文/触发器修订 `update`**、以及**已从 `.tiangong/memory.json` 移除的共享记录清理 `forget`**），必须全部写入临时 JSON 文件经 `apply-memory-actions` 直接事务落盘（全程写入可追溯可撤销的 `memory_revisions` 账本）。**严禁在 `/kb-audit` 落盘阶段回退调用 MCP `memory_update` / `memory_forget`**（二者面向日常未确认会话，会对全局与仓库共享记忆二次生成演进收件箱提案）。硬档 `T3`/`T4` 记忆绑定活跃守卫或常驻规则，不可经 `update`/`forget` 直接覆写正文，须提示用户先在面板降级或撤销硬约束后再调整。

待用户明确批复（如指定退役项目、合并簇或批准清单），将批准动作写成 UTF-8 无 BOM 临时 JSON 文件（支持 `dismiss` / `restore` / `downgrade` / `archive` / `verify` / `convert` / `update` / `forget`）：

```json
{
  "actions": [
    { "id": 65, "action": "dismiss", "reason": "外部源文件已删除，天工侧退役静音" },
    { "id": 50, "action": "downgrade", "toTier": "T1", "reason": "高频误送，降至 T1 按需取阅" },
    { "id": 185, "action": "archive", "reason": "长期零使用，归档清理" },
    { "id": 26, "action": "update", "toTier": "T1", "body": "修订后的精炼正文", "triggers": { "errorCategories": ["module_not_found"] }, "reason": "移除宽泛触发词并精炼正文" },
    { "id": 28, "action": "forget", "reason": "已沉淀入仓库文档并从 .tiangong/memory.json 移除" },
    { "id": 204, "action": "verify", "reviewDueDays": 90, "reason": "确认仍活跃有效" }
  ]
}
```

先预览或直接事务落盘（全程写入可追溯修订账本且绝不产生提案；外部 `dismiss` 绝不改动原始外部文件且支持 `restore` 恢复；清理仓库共享记忆前须先从 `.tiangong/memory.json` 移除对应条目，再附 `--workspace "<WORKSPACE>"` 执行 `forget` 同步清理库记录）：

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" apply-memory-actions --workspace "<WORKSPACE>" --file "<ACTIONS_JSON>" --text
```

落盘完成后重跑对应范围的 `audit --text`，向用户汇报**真实活跃条数变化**（而不仅是告警数变化）。
