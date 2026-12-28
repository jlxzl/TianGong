---
name: kb
description: 天工知识资产统一体检、新旧项目建档与手动增量同步总控技能（支持 /kb audit | init | sync 及自然语言触发）：用于定期评估过时的全局与项目记忆（含外部导入记忆防复活退役与批量处置）、个人与项目规则、项目文档死链及 CodeGraph 实况，为新/旧项目建立 L1 分区宏观地图与 L2 项目文档节级索引，并基于本机私有 Git 水位线按需精准增量同步。
---

# 天工知识资产治理与项目导航总控（/kb）

严格遵循「先跑确定性 CLI 算硬账 → 对照真实代码语义核实 → 呈报用户确认 → 批量落盘」四步铁律。绝不靠记忆猜测现状，绝不未经用户确认擅自删改手写规则、历史文档或记忆库，绝不篡改磁盘上的原始外部导入文件。

## 子模式总览

| 模式 | 触发方式示例 | 核心职责 |
| :--- | :--- | :--- |
| **`audit`**（定期资产体检） | `/kb audit`、`评估过时的记忆和规则`、`整理项目文档和记忆` | 统一盘点全局（原生+外部记忆、个人规则/档案、宿主规则、技能库）与当前项目（项目规则、`.tiangong/*`、项目记忆、`docs/` 死链）+ CodeGraph 真实触发率，输出 6 桶硬筛与分组处置单，批复后批量落地。 |
| **`init`**（新旧项目建档） | `/kb init`、`给这个旧项目初始化索引和地图`、`新项目建档` | 扫描技术栈、目录、构建/测试命令、存量文档与 CodeGraph；生成共享 `.tiangong/project-map.md`（自动区+低漂移语义区）、挂接 L2 项目文档源至 `.tiangong/policy.json`、写本机私有初始水位线（支持 `--local-only` 纯私有模式零改仓库）。 |
| **`sync`**（手动增量同步） | `/kb sync`、`同步更新项目地图和文档索引` | 按本机私有 `lastSyncedCommit` 算 Git 结构漂移与全量路径死链；无结构漂移时 1 秒刷新自动区与 L2 缓存并推进水位线；有漂移时仅针对受影响语义段落/文档出局部 diff，确认后落盘。 |

以下 CLI 命令中的 `<PLUGIN_ROOT>` 替换为当前天工插件根目录，`<WORKSPACE>` 替换为目标项目绝对路径。

---

## 一、`audit`：定期知识资产评估与记忆清理

### 1. 先跑确定性体检账单（零猜测）

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" audit --workspace "<WORKSPACE>" --scope all --json
```

- 仅评估全局资产时改用 `--scope global`（省略 `--workspace`）；仅评估当前项目时改用 `--scope project`。
- 若用户同时要瘦身宿主全局常驻规则，可补充运行 `node "<PLUGIN_ROOT>/dist/personal-rules-audit-cli.mjs" --text`。

### 2. 聚焦 A–E 桶逐项核实（跳过 F 桶健康项）

CLI 已将全部活跃记忆（含天工原生、仓库共享与外部导入记忆）硬筛为 6 桶：
- **A 桶（硬异常）**：源已删外部记忆、`conflicted / not_holding / over_delivered`、高误送外部记忆；
- **B 桶（路径锚点失效）**：正文或路径触发器引用的仓库文件已不存在；
- **C 桶（长期僵尸）**：超期零送达或高频送达零使用；
- **D 桶（跨层重复）**：记忆之间、或记忆与项目 `AGENTS.md` / 个人规则高度重叠；
- **E 桶（到期/高龄待核验）**：超复核期、超 60 天未验的 `project`/`reference`、或从未核验过的外部导入记忆；
- **F 桶（健康活跃）**：直接放行，不浪费上下文重审。

对照当前真实代码、文档与配置核查 A–E 桶条目，同时检视账单中的项目死链文档、超长未索引大文档、个人规则膨胀项及 CodeGraph 实测触发率。

### 3. 三组呈报等用户批复

输出清晰分组清单（每条附 1 句真实依据），请用户确认：
1. **强烈建议直接退役/归档**：源已删外部项、确认过时的僵尸条、被新文档/规则完全替代的旧条（外部记忆走天工侧 `dismiss` 防同步复活且不改原文件；原生记忆走 `archive`）；
2. **建议修订 / 降档 / 转原生**：核心有效但细节过时、高频误送的 `T2` 降为 `T1`、或有长期价值的外部记忆 `convert` 为天工原生并重写；
3. **建议核验续期 / 需用户拍板**：确认仍有效可续期 60–90 天（`verify`），以及存在口径分歧需要用户裁决的条目。

### 4. 用户确认后批量落盘

待用户明确批复（如「全部按建议执行」或排除指定编号），将批准后的动作写成 UTF-8 无 BOM 的临时 JSON 文件：

```json
{
  "actions": [
    { "id": 60, "action": "downgrade", "toTier": "T1", "reason": "高频误送，降至 T1 按需取阅" },
    { "id": 90, "action": "dismiss", "reason": "送达 37 次零使用，天工侧退役静音" },
    { "id": 204, "action": "verify", "reviewDueDays": 90, "reason": "核心产品原则仍有效" },
    { "id": 95, "action": "convert", "toTier": "T1", "reason": "转为天工原生长期演进" }
  ]
}
```

先预览或直接执行批量落地（所有操作均写入可追溯修订账本，外部 `dismiss` 绝不改动原始外部文件且支持 `restore` 恢复）：

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" apply-memory-actions --file "<ACTIONS_JSON>" --text
```

---

## 二、`init`：新 / 旧项目统一建档

### 1. 先跑只读扫描预览（绝不直接写仓库）

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" init --workspace "<WORKSPACE>" --json
```

向用户汇报扫描结果：
- 项目形态（`new` 新项目极简起盘 vs `existing` 旧项目存量纳管，**绝不推倒或覆写旧项目任何现有文档**）；
- 拟写入地图路径（默认共享 `.tiangong/project-map.md`；不方便动团队仓库时加 `--local-only` 纯写本机私有目录）；
- 推荐挂入 L2 节级索引的现行文档源（自动排除了 `archive/`、`plans/`、`release/`、`node_modules/` 等）；
- 是否建议在 `AGENTS.md` 末尾补一行 `@[项目宏观地图](.tiangong/project-map.md)` 引用；
- CodeGraph（L3）状态：若语言栈适合且未建索引，说明可选执行 `codegraph init`（并将 `.codegraph/` 纳入忽略）。

### 2. 用户确认后落盘并填实低漂移语义区

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" init --workspace "<WORKSPACE>" --apply --text
```

- 按需附加 `--link-agents`（在已有 `AGENTS.md` 追加引用）或 `--local-only`（零改动仓库文件）。
- 落盘后读取刚生成的项目地图，仅填充 `<!-- tg:semantic-start -->` 与 `<!-- tg:semantic-end -->` 之间的**低漂移语义区**：
  - 只写项目一句话定位、核心模块职责边界、主数据流与架构禁区；
  - **严禁抄录具体函数名、行号或易变临时进度**（目录与命令由自动区维护，符号调用链交给 CodeGraph）。
- 填完语义区后补跑一次 `sync --advance-watermark` 锁定初始水位线。

---

## 三、`sync`：基于私有 Git 水位线的手动增量同步

### 1. 零开销算漂移与死链

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" sync --workspace "<WORKSPACE>" --refresh-auto --json
```

该命令先自动刷新地图的 `<!-- tg:auto-start -->` 机器自动区（绝不改动语义区）并重刷 L2 文档索引缓存，同时基于本机私有 `lastSyncedCommit` 输出精确漂移账单：
- 新增 / 移除的顶层模块目录；
- 变更的构建 / 测试清单（`package.json`、`*.csproj`、`test-tiers.json` 等）；
- 地图、项目规则与已挂载 L2 文档中的**失效路径死链**。

### 2. 分场景收尾

- **零语义漂移（`drift.needsSemanticUpdate === false`）**：无需改语义区，直接推进水位线并回报「无架构漂移与死链，已刷新自动区与 L2 索引」：
  ```bash
  node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" sync --workspace "<WORKSPACE>" --advance-watermark --text
  ```
- **存在语义漂移或死链**：仅针对漂移清单中受影响的地图语义段落、死链文档或受影响记忆提出**精确局部 diff**，待用户确认落盘后再执行 `--advance-watermark` 推进水位线。
- 整个流程严格保持**手动触发**，开发改码过程中绝不自动修改项目文档。
