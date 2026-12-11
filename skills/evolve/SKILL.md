---
name: evolve
description: 对最近高摩擦会话做证据提炼，生成待审批演进提案并写入演进收件箱，不直接修改任何文件。
---

# 主动演进提炼协议（/evolve）

本技能用于从近期高摩擦会话中提炼可复用的避坑经验、仓库卫生规则、自检条目或技能草案，并统一送入天工「演进收件箱」等待用户审批。

## 硬约束

- **严禁直接改写任何文件**：本流程只允许只读检索，由主会话将提案写入系统临时 JSON 文件后导入 `evolution.db`，严禁直接修改 `rules/`、`skills/` 或目标仓库中的任何源码、配置与文档。
- **只读子代理隔离核实**：严禁将原始会话日志整库灌入主会话上下文；子代理只依据 `scan` 给出的主题聚类与 `evidence` 命令定点取证，仅返回 JSON 文本、不执行任何文件写入。
- **不重建取证环境**：`scan` 已给出命令、报错样本、涉及会话、已修复示例与已覆盖清单；主会话与子代理都不要自行查询数据库、阅读天工源码，也不要用内联 `node -e` / `python -c` 编写临时脚本。

## 固定五步流程

`<PLUGIN_ROOT>` 优先使用当前插件目录，兜底 `~/.gemini/config/plugins/tiangong`。

1. **扫描主题聚类（只读）**

   ```powershell
   node "<PLUGIN_ROOT>/dist/evolution-cli.mjs" scan --workspace "<项目根路径>" --since-days 7 --json
   ```

   输出要点：
   - `clusters`：按「涉及会话数 > 出现次数 > 最近时间」排序的主题聚类。同一根因的不同报错指纹已按报错类别归并（如 `cmd_fail:pwsh_parser_error`），每个聚类附 `samples`（命令与报错摘要）、`conversations`（涉及多个会话时列出）、命令类聚类的 `fingerprints`（报错指纹）及可能存在的 `fixes`（失败后成功的命令对照）。
   - `hints`：各报错类别的判断提示（如开发迭代中的测试失败默认不沉淀）。
   - `coverage`：已待审或已采纳的提案与生效记忆标题，命中即视为已覆盖。
   - `totals`：本轮呈现、噪声与窗口外过期线索的数量；`truncatedClusters > 0` 表示还有主题留待下一轮。
   - `review.command`：本轮结束后标记已审阅线索的完整命令；`evidenceCommand`：定点取证命令模板。

   若 `review` 为 `null`（尚未建库、无任何线索），直接向用户说明近期无摩擦线索并结束。若 `clusters` 为空且 `staleAnchorCount === 0`，跳到第 4 步执行 `review.command`（消费噪声与过期线索）后如实汇报并结束。

2. **按主题分组派出只读子代理并行核实**

   - 聚类不超过 8 个时派 1 个子代理；更多时按主题拆成 2 至 3 组（如「Shell/脚本类命令失败」「测试与构建」「反复编辑与门禁拦截」）并行派出，每个聚类只归入一组。
   - 调用 `invoke_subagent`（`TypeName: "research"`, `Model: "flash"`，遇复杂根因可用 `inherit`），说明里原样附上：该组聚类的 JSON 行、`hints`、`coverage` 标题清单、目标项目根路径、`evidenceCommand`（把 `<聚类键>` 换成具体 `key`）与下方提案 Schema。
   - 子代理纪律：
     - 每个聚类先看 `samples` / `fixes`，证据不足时执行 `evidence` 命令查看失败前后的步骤，必要时再定点读取项目代码；
     - 剔除一次性网络抖动、环境故障、开发迭代中的正常测试失败与低置信猜测；与 `coverage` 重复的主题不再提炼；
     - 多个聚类属同一根因时合并为一条提案；所有达标主题全部提炼，不设条数上限，也不硬凑；
     - **仅返回如下 JSON 对象文本**：

       ```json
       {
         "proposals": [ { "targetKind": "memory_global", "title": "...", "rationale": "...", "evidence": {}, "draftPayload": {} } ],
         "decisions": [ { "cluster": "<聚类 key>", "verdict": "accepted | merged | rejected", "reason": "一句话理由" } ]
       }
       ```

       `decisions` 必须覆盖分配到的每一个聚类。

3. **主会话合并并导入演进收件箱（独占锁保护）**

   由主会话将子代理返回的提案合并去重（标题相近的同主题提案只保留证据最充分的一条），以 UTF-8 无 BOM 写入系统临时目录（Windows 为 `$LOCALAPPDATA/Temp/evolve-proposals.json`，macOS/Linux 为 `/tmp/evolve-proposals.json`；根节点可为数组或 `{ "proposals": [...] }`），再执行：

   ```powershell
   node "<PLUGIN_ROOT>/dist/evolution-cli.mjs" import-proposals --workspace "<项目根路径>" --file "<临时JSON路径>" --json
   ```

   - 退出码 `0`：全部接受或去重累加；
   - 退出码 `2`：部分接受，检查输出中的 `rejected` 原因后按需修正被拒条目重新导入；
   - 退出码 `1`：致命错误或全量被拒，修正后重试；仍失败时向用户报告原因，**不要执行第 4 步**，以便下次重新审阅同一批线索。

   没有任何达标提案时跳过导入，直接进入第 4 步。

4. **标记本轮已审阅线索**

   原样执行 `scan` 输出的 `review.command`（不要修改参数）。它会把本轮实际呈现过的主题线索、噪声线索与窗口外过期线索标记为已审阅（审阅期间新入库或被截断未呈现的线索保留到下一轮），面板「待 /evolve」计数随之下降，下次提炼只看新线索，一键提炼也会轮转到其他工作区。

5. **汇报并引导审批**

   简要列出新增/累加的提案标题、推荐落地范围与理由，附聚类处置统计（采纳 / 合并 / 剔除数量，以及剔除的主要原因），并提示用户在天工面板 **「演进与记忆 -> 收件箱」** 人工审批（默认按推荐范围采纳、按需改选其他记忆范围或驳回）。

## 提案 JSON Schema 约束

每条提案必须符合以下字段约束：

```json
{
  "targetKind": "memory_private",
  "title": "不超过 120 字的精炼标题",
  "rationale": "不超过 400 字的归因与证据说明",
  "evidence": {
    "sessions": ["conv-example"],
    "commands": ["npm test"],
    "files": ["src/example.mjs"]
  },
  "draftPayload": {}
}
```

### 记忆类提案推荐落地范围选择基准

提炼记忆类提案时，必须按实际适用边界选定最准确的 `targetKind`，并在 `draftPayload.scopeReason`（可选，不超过 200 字）中用一句话说明推荐该范围的理由，方便用户直接拍板：

- `memory_private`（项目私有，仅本机当前仓库生效、不改 Git）：仅适用于当前仓库且偏个人习惯、本机环境或尚未形成团队规范的经验。
- `memory_shared`（仓库共享，写入 `.claude/tiangong-memory.json` 随 Git 共享）：仅适用于当前仓库、但所有协作者都会踩坑的构建/单测/脚本/架构约束。
- `memory_stack`（技术栈记忆，跨仓库对同技术栈生效、不改 Git）：与特定语言/框架强绑定且可跨项目复用的避坑经验，必须提供非空 `stackTag`（如 `dotnet`、`typescript`、`powershell`）。
- `memory_global`（全局记忆，跨所有仓库按需召回、不改 Git）：不限于单一项目或单一技术栈的通用本机工具链、Shell 或工作流避坑经验。

各 `targetKind` 的 `draftPayload` 校验要求：

- `memory_private` / `memory_shared` / `memory_stack` / `memory_global`：`{ category, title, guidance (<=800字), pathGlobs[] (<=10), errorSignatures[] (<=10), keywords[] (<=10), stackTag?, scopeReason? (<=200字) }`；其中 `memory_stack` 必须包含非空 `stackTag`。`errorSignatures` 只能填写聚类 `fingerprints` 中的 16 位十六进制报错指纹（召回时按指纹精确匹配，填写报错文本片段无法命中），报错关键词放入 `keywords`。
- `hygiene_rule`：`{ pattern (<=256字且可编译正则), message (<=200字), files[] (<=10且仅安全相对路径), severity: "warn" | "block" }`。
- `checklist_item`：`{ heading, item }`（均非空，审批后写入项目审查自检清单）。
- `skill_draft`：`{ name (仅 [a-z0-9_-] 1..64字), content (<=64KB) }`（审批后仅落盘到插件私有草案目录，不改仓库）。
- `tiangong_calibration`：`{ settingPath, currentValue, suggestedValue, reason }`。
