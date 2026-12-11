---
name: evolve
description: 对最近高摩擦会话做证据提炼，生成待审批演进提案并写入演进收件箱，不直接修改任何文件。
---

# 主动演进提炼协议（/evolve）

本技能用于从近期高摩擦会话中提炼可复用的避坑经验、仓库卫生规则、自检条目或技能草案，并统一送入天工「演进收件箱」等待用户审批。

## 硬约束

- **严禁直接改写任何文件**：本流程只允许只读检索，由主会话将提案数组写入系统临时 JSON 文件后导入 `evolution.db`，严禁直接修改 `rules/`、`skills/` 或目标仓库中的任何源码、配置与文档。
- **只读子代理隔离提炼**：严禁将原始会话日志整库灌入主会话上下文，必须通过只读子代理按 `scan` 锚点定向抽查，且子代理仅返回纯 JSON 数组文本、不执行任何文件写入。

## 固定四步流程

1. **扫描摩擦锚点（只读数据库）**

   调用天工 CLI（`<PLUGIN_ROOT>` 优先使用当前插件目录，兜底 `~/.gemini/config/plugins/tiangong`）获取近 7 天会话计数、聚合摩擦信号与锚点状态：

   ```powershell
   node "<PLUGIN_ROOT>/dist/evolution-cli.mjs" scan --workspace "<项目根路径>" --since-days 7 --json
   ```

   若 `signals` 为空且 `staleAnchorCount === 0`，直接向用户说明近期无高摩擦候选与异常锚点并结束，不硬凑提案。

2. **派出只读子代理定向提炼**

   调用 `invoke_subagent`（`TypeName: "research"`, `Model: "flash"`，遇复杂根因可用 `inherit`），仅传入 `scan` 输出的高频信号指纹（及 `staleAnchors`）、目标项目根路径及提案 Schema 约束，令其按锚点定向抽查相关 transcript 片段或项目代码：
   - 剔除一次性网络抖动、环境故障与低置信猜测；
   - 仅对反复出现的命令避坑、代码规范、审查漏网模式或重复多步流程提炼提案；
   - **仅返回纯 JSON 数组给主会话**：只读子代理仅向主会话返回符合下方提案 Schema 约束的纯 JSON 数组（结构化文本），不执行任何文件写入。

3. **主会话写临时文件并导入演进收件箱（独占锁保护）**

   由主会话将子代理返回的提案 JSON 数组以 UTF-8 无 BOM 写入系统临时目录（Windows 为 `$LOCALAPPDATA/Temp/evolve-proposals.json`，macOS/Linux 为 `/tmp/evolve-proposals.json`），再执行导入命令校验并幂等写入 `evolution.db`：

   ```powershell
   node "<PLUGIN_ROOT>/dist/evolution-cli.mjs" import-proposals --workspace "<项目根路径>" --file "<临时JSON路径>" --json
   ```

   - 退出码 `0`：全部接受或去重累加；
   - 退出码 `2`：部分接受，检查输出中的 `rejected` 原因后按需修正被拒条目；
   - 退出码 `1`：致命错误或全量被拒，向用户报告失败原因。

4. **引导用户审批**

   导入成功后，简要列出本次新增/累加的提案标题、推荐落地范围与简短理由，并提示用户在天工面板 **「演进与记忆 -> 收件箱」** 人工审批（默认按推荐范围采纳、按需改选其他记忆范围或驳回）。

## 提案 JSON Schema 约束

根节点为 JSON 数组，每条提案必须符合以下字段约束：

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

- `memory_private` / `memory_shared` / `memory_stack` / `memory_global`：`{ category, title, guidance (<=800字), pathGlobs[] (<=10), errorSignatures[] (<=10), keywords[] (<=10), stackTag?, scopeReason? (<=200字) }`；其中 `memory_stack` 必须包含非空 `stackTag`。
- `hygiene_rule`：`{ pattern (<=256字且可编译正则), message (<=200字), files[] (<=10且仅安全相对路径), severity: "warn" | "block" }`。
- `checklist_item`：`{ heading, item }`（均非空，审批后写入项目审查自检清单）。
- `skill_draft`：`{ name (仅 [a-z0-9_-] 1..64字), content (<=64KB) }`（审批后仅落盘到插件私有草案目录，不改仓库）。
- `tiangong_calibration`：`{ settingPath, currentValue, suggestedValue, reason }`。
