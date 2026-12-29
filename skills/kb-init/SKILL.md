---
name: kb-init
description: 天工新旧项目知识建档技能（/kb-init）：扫描技术栈、构建测试命令、.gitignore 冲突、存量文档死链与既有项目记忆，预览确认后生成分区宏观地图（.tiangong/project-map.md）、挂接 L2 项目文档索引（支持 --local-only 纯本机零改仓），填实低漂移语义区后锁定初始水位线。不用于记忆瘦身与规则体检（交由 kb-audit），也不用于已建档项目的日常增量漂移同步（交由 kb-sync）。
---

# 天工新 / 旧项目统一建档（/kb-init）

严格遵循「**无冲突默认直通交付、事后可纠偏；业务能力路由源码实证、拒绝宽泛目录翻译**」原则：先跑确定性扫描判别是否安全直通，安全时一口气落盘骨架 → 分域源码实证提取业务能力路由 → 清零占位符并锁定干净水位线 → 交付成品路由表供用户扫一眼即可（有异议顺口纠正，无需事中连环审批）。绝不推倒或覆写旧项目任何现有手写文档，绝不在地图里复述已有常驻规则、记忆或审查清单，绝不把未经源码验证的“常识推断”写成架构红线。

以下 `<PLUGIN_ROOT>` 替换为当前天工插件根目录，`<WORKSPACE>` 替换为目标项目绝对路径。

## 1. 先跑只读扫描判别直通边界

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" init --workspace "<WORKSPACE>" --json
```

读取扫描结果并按以下分流策略决策，**不把无风险默认选项抛给用户做选择题**：
- **存放模式自动决策**：若 `plan.ignoredByGit` 非空（原仓 `.gitignore` 已禁止 `.tiangong/` 入库），自动采用 `--local-only` 纯本机私有模式（零改动仓库且 L1/L2 同样生效），无需停下询问；否则默认共享模式；
- **L1 生效通道与存量规则去重**：L1 地图已由天工开局自动投递 1 行极薄按需索引（并自动带上业务路由主题词），**默认不使用 `--link-agents`**（避免双倍复读与打穿 Prompt Cache）。若 `plan.existingRuleOverlap.hasSubstantialRules` 为真，必须先读取现有 `AGENTS.md` / `CLAUDE.md`，保持原文件不动，地图只补业务路由与规则未覆盖缺口（原规则 >= 8 KB 时可在收尾附一句可选瘦身提示，未经明确批准不动原文件）；
- **已建档项目重跑分流**：若 `plan.alreadyInitialized === true`（地图已存在且语义区已填实、无占位符），默认只刷新自动区并提示日常增量维护优先走 `/kb-sync`；仅当用户明确要求全量复审业务路由或重构地图时，再按第 3 步派子代理重挖；
- **仅真冲突才中途暂停询问**：当 `plan.autoApplySafe === false`（例如 `plan.brokenCandidateDocs` 非空，候选现行文档含死链需决定先修或排除；或用户显式要求 `--link-agents` 改规则）时，先列出死链/冲突请用户拍板；**当 `plan.autoApplySafe === true` 时，直接继续执行第 2–4 步，不在预览后空等确认**。

## 2. 落盘骨架与 L2 文档挂载

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" init --workspace "<WORKSPACE>" --apply --text
```

- 当 `plan.recommendedMode === "local_only"`（或用户要求纯本机）时附加 `--local-only`；
- CLI 会先写入 L2 文档源配置，再以最新快照回刷地图自动事实区（确保刚挂载的 L2 入口立即落盘），不改动任何已有项目文档。

## 3. 分域源码实证并填实「业务能力路由」语义区（硬验收）

先读取刚生成的地图与现有 `AGENTS.md` / `CLAUDE.md`（若存在），再按 `plan.capabilityDiscovery.strategy` 获取真实源码依据：
- **中大型仓库（`strategy === "subagent_domain_dive"`）**：按 `plan.capabilityDiscovery.moduleClusters` 派 1–2 个轻量只读 `research` 子代理下钻核心业务模块目录（优先看业务入口、服务/状态机、存储/Schema 与前后端接线），仅回传带真实路径的业务能力路由表与跨层依赖实证，隔离大上下文；
- **轻型或已有清晰文档仓库（`strategy === "direct_inspect"`）**：通过 CodeGraph（`codegraph_explore`）或定向读取关键入口与跨层 import 核实真实链路；
- **源码实证铁律**：写进地图的每个核心文件路径、数据流与依赖红线必须经过真实代码检索验证；严禁把“看似合理的分层常识”未经核查直接写成架构禁区。

仅填充 `<!-- tg:semantic-start -->` 与 `<!-- tg:semantic-end -->` 之间的低漂移语义区（老项目控制在 40–75 行以内，严禁残留任何「待补充」占位符）：
1. **项目定位与主链路**：首条用 1–2 句话讲清核心业务定位（将作为开局 L1 1 行极薄索引摘要）；
2. **`### 业务能力路由`**（核心价值，供新会话 1 跳直达业务代码）：优先按**用户会提的业务场景/能力流**归纳 **6–10 条**（复杂仓库不超过 12 条，每条主题词尽量 4–8 字确保开局 L1 极薄行完整展示不折叠），拒绝 `Controllers/Services`、`UI桥接/独立CLI` 这类纯技术分层标签；每条格式固定为 `- **业务主题名**：入口/界面 \`路径\`（一句话角色） -> 核心逻辑 \`路径\`（一句话角色） -> 存储/外部边界 \`路径\`（一句话角色）[；L2 \`docs/...\`]`，每条只列 **3–5 个锚点核心文件**（不铺成全文件字典），让天工自动提取加粗主题名直达开局 L1 提示行；
3. **规则未覆盖的工程边界与已实证红线**：仅补足 `AGENTS.md` 未展开的关键目录边界及经源码实证的跨模块/并发/数据红线；**严禁复述 `AGENTS.md` / `CLAUDE.md`、已有项目记忆或已挂载 L2 审查清单**，严禁抄录具体函数名、行号或 `.gitignore` 忽略目录。

## 4. 锁定初始水位线并交付成品供事后纠偏

```bash
node "<PLUGIN_ROOT>/dist/context-ops-cli.mjs" sync --workspace "<WORKSPACE>" --advance-watermark --text
```

核验 `sync` 返回零死链、零误报后（若有需豁免的文档示例路径可配置 `.tiangong/policy.json` 的 `deadLinkIgnore` 复验），一次性汇报成品结果：
- 地图路径、存放模式、L1 开局投递形态、L2 已索引篇数与节数、初始水位线及 CodeGraph（L3）状态；
- **直接展示刚沉淀的「业务能力路由」核心条目概览**，明确告知用户“无需确认、可直接开干；若某条业务归类或锚点不准随时让我顺手纠偏”；若原仓 L2 现行文档为 0，顺带提示后续做到核心业务线时可渐进沉淀短文档挂 L2；若 `plan.existingRuleOverlap.suggestOptionalSlimming === true`（存量规则 `>= 8 KB`），顺带附一份可下沉至 L2 文档的拟拆分章节建议（明确标注可选、严禁未经批准直接改原文件），用户一句确认即可衔接完成规则瘦身与地图回挂。
