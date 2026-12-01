# 天工（TianGong）上下文洞察、会话三 Tab 与极简图标设计方案

日期：2026-12-01  
目标版本：拟定 `v0.8.0`（Minor：引入全新独立核心模块，向后兼容、同 Major 支持空闲静默热更新）

## 1. 背景与核心目标

结合 `references/dsh-context`（上下文洞察、单会话剖析、多 Agent 编队体验）与 `references/agy-powertools`（Antigravity CDP 前端锚点、Redux 实时状态订阅与停靠侧栏实践），在天工（TianGong）中以原生轻量架构落地等效的**全链路上下文洞察、缓存重建文件级归因、会话级三 Tab 视图、Fleet 多 Agent 编队与极简线框视觉统一**。

### 硬约束（全链路必须满足）
- **零缓存重建、零每轮 Token 增量**：严禁改动 `rules/AGENTS.md`、`skills/*/SKILL.md` frontmatter、`mcp_config.json` 及 MCP 对外工具清单；全部能力运行在 Sidecar 后端进程与前端 CDP 注入 UI 中，不向模型 System Prompt 注入任何字符。
- **零第三方运行时依赖与全链路 Fail-Open**：`src/core/`、`src/modules/`、`src/sidecar/` 仅使用 Node.js 内置模块；宿主 DOM 锚点失效、SQLite 锁冲突或日志缺失时必须静默降级，绝不阻断宿主聊天或引发白屏。
- **前端注入安全与编码门禁**：`overview-client.js`、`sidebar-panel.js` 及新增前端模块严格禁止 `innerHTML` / `outerHTML` / `insertAdjacentHTML`，禁止 emoji，源码 UTF-8 无 BOM，禁止抓取 `/main.js` 或引用外部插件符号；样式封装在 Shadow DOM 或独立命名空间前缀（`.tg-srv-*` / `.tg-nav-*` / `.tg-ctx-*`）内。
- **测试隔离与脱敏**：单测全部传入独立临时 `dataDir` / `appDataDir`，严禁污染用户生产目录；代码、文档与测试严禁包含个人隐私或本机绝对路径。

---

## 2. 已核实的 Antigravity 本机数据源与技术边界

### 2.1 可直接读取的本地数据源（已实测确认）

| 数据源 | 路径 / 获取方式 | 实测可用关键字段 |
| :--- | :--- | :--- |
| **单会话 SQLite** | `~/.gemini/antigravity/conversations/<id>.db` | `gen_metadata`（Protobuf：`chat[4]` usage 含 `inputTokens[2]`、`outputTokens[3]`、`cacheReadTokens[5]`、`thinkingTokens[9]`、`answerTokens[10]`；`chat[9][10]` 含 `contextUsedTokens[1]`、`contextMaxTokens[4]` 及 `breakdown[3]`；`chat[11]/[12]/[14]` 含 TTFT、流式耗时与重试次数；`chat[21]/[19]` 模型名、`chat[3]` 模型枚举；`gen[2]` 对应 `stepIndices`）；`steps` 表含 `step_type`、`status`、`metadata` 起止时间戳（`created[1]`/`viewable[6]`/`finished[7]`/`completed[8]`） |
| **全局会话索引与父子树** | `~/.gemini/antigravity/conversation_summaries.db` | `conversation_summaries` 表含 `conversation_id`、`title`、`step_count`、`last_modified_time`、`workspace_uris`、`status`、`agent_name`、`parent_conversation_id`、`nesting_depth`、`not_fully_idle`、`killed`；另有 `conversation_parents` 表 |
| **会话明文事件日志** | `~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl` 与 `transcript_full.jsonl` | 明文 JSONL：`USER_INPUT`（含 `content`、`media` 图片附件元数据）、`SYSTEM_MESSAGE`（Hook/后台通知/压缩/`<USER_SETTINGS_CHANGE>`）、`PLANNER_RESPONSE`（`model`、`input_tokens`、`cache_read_tokens`、`output_tokens`、`thinking`、`tool_calls` 完整名与入参）、`GENERIC`（工具结果文本与起止时间） |
| **Swarm 任务板** | `~/.gemini/antigravity/brain/<id>/.system_generated/swarm/plan.json`（主路径，兼容 `swarm/plan.json`，按需） | Swarm 协调者维护的任务分组、成员归属与进度状态 |
| **磁盘静态前缀指纹源** | `~/.gemini/config/AGENTS.md`、已启用插件 `rules/AGENTS.md`、`config.json`、`mcp_config.json`、`skills/*/SKILL.md` frontmatter、工作区 `AGENTS.md` / `GEMINI.md` / `.agents/rules/*.md` | 文件 mtime + SHA256 指纹与字节数，用于精确追溯“哪份规则/插件/配置变更触发了上下文重建”及估算用户侧前缀体积 |
| **CDP 前端实时状态** | Electron 页面 React Fiber → Redux Store（`store.subscribe`） | 毫秒级订阅 `trajectorySummaries.summaries`，实时感知运行中会话、子代理状态、步骤进展与未读变动，消除纯磁盘轮询延迟 |

### 2.2 明确的物理边界（诚实标注、不造假数）
- **闭源 `language_server` 后端内存不可见**：无法读取官方内置 System Prompt 原文及后端发往模型前的内存截断字节。天工以服务端真实 `providerInputTokens` 为权威总量，减去对话历史各部分估算值得到「静态前缀总量」，再通过磁盘规则/技能/MCP 体积拆出「本机规则与插件前缀」，余量标注为「宿主内置底座」。
- **Shell 脚本内部隐式文件改动不拦截**：显式文件工具（`read_file`/`edit_file`/`write_file`/`apply_edits`/`batch_search` 等）精确统计操作与增删行数；`run_command` 内任意脚本间接读写的文件不纳入静态行数统计。
- **非 Swarm 子代理无强制依赖图**：仅写入 `plan.json` 的 `/swarm` 展示任务分组；普通 `invoke_subagent` / `run_workflow` 展示父子拓扑与 `send_message` 协作时间线。

---

## 3. 视觉与入口架构

### 3.1 天工本体图标换新（极简单色线框风）
- 替换 `assets/logo.svg` 为**极简几何线框「浑天仪 / 天工」图形**，彻底移除原彩蓝渐变、橙黄填充与多杂点，统一 `1.5px` 等粗圆角描边，对齐 Antigravity 原生 Lucide 图标美学：
  - 外置 `assets/logo.svg`（`128x128`、保留约 10% 安全边距、透明背景）：内置 `@media (prefers-color-scheme: dark)` 浅深色双适配单色描边，供插件列表卡片 `<img>` 渲染时在双主题均清晰高对比；
  - 内联渲染位置（左侧栏入口 `16x16`、会话 Tab / 标题栏、主面板标题）：编译期注入并统一使用 `stroke="currentColor"`，自动跟随宿主主题文本色与 hover 透明度。

### 3.2 左侧栏唯一入口 + 会话级三 Tab（对齐 DSH 分工）

| 入口层级 | 位置与挂载方式 | 承接职责 |
| :--- | :--- | :--- |
| **全局唯一入口** | 左侧栏既有「天工」项（`/tiangong` 原生路由 + 覆层降级，不新增第二个侧栏图标） | 顶层页签统一承载：**上下文洞察（跨会话总览）**、**拦截与缓存日志**、**设置与状态**（含开发服务器 Sidecar 与更新卡片） |
| **会话级三 Tab** | 会话主栏顶部标题栏（定位 `[data-testid="titlebar-more-actions"]` 同行或紧贴顶栏下方的极简原生分段胶囊 Tab：`对话 \| 上下文 \| 编队`） | **单会话深度视图**：不离开聊天、一键切看当前会话的「上下文」仪表板或「编队」家族视图 |

#### 会话三 Tab 零冲突切换机制
- 选 **`对话`** 时展示 Antigravity 原生聊天，不做任何改动；
- 选 **`上下文`** 或 **`编队`** 时，**严禁卸载、移动或修改 React 管理的聊天节点**，仅在 `[data-testid="overview-panel-host"]` 内的聊天主内容区叠加一层独立的 Shadow DOM 绝对定位覆层（通过 `display: flex / none` 切换）；切回 `对话` 时，流式回复不断流、输入框草稿与滚动条位置 100% 保留；
- **右侧 Overview 面板保持独立可用**；切换会话路由（`/c/<A>` → `/c/<B>`）时默认重置回 `对话` Tab（或提供用户偏好开关）；
- **Tab 轻状态角标**：`上下文` 旁显示当前水位/缓存命中率极简提示（发生异常掉缓存时亮克制小点）；`编队` 旁显示实时家族成员数（如 `编队 4`，设置中可选“无子代理时隐藏”或“始终显示”）；
- **Fail-Open 降级**：若宿主改版导致顶栏锚点未命中，自动在右侧 Overview 面板顶部提供轻量快捷入口，不报错不错位。

---

## 4. 核心功能模块与数据流设计

### 4.1 后端引擎（`src/core/`，运行于 Sidecar，零第三方依赖）

1. **`src/core/prefix-fingerprint.mjs`（缓存重建文件级归因指纹引擎）**
   - 维护本机三类缓存敏感源（全局/插件/工作区规则文件、已发现 `SKILL.md` frontmatter、`config.json` 插件启停与 `mcp_config.json`）的轻量指纹时间线（落盘至 `${PLUGIN_DATA}/prefix-fingerprints.json`，保留最近 7 天变更记录，受体积上限裁剪）；
   - 提供 `findPrefixChangeBetween(startMs, endMs, workspaceRoot)`：当某会话在同模型短间隔发生缓存骤降/掉 0 时，精确匹配窗口内发生变动的具体文件（如 `AGENTS.md`、`rules/AGENTS.md`、插件开关或 MCP 配置）并产出中文归因标签；
   - 联动识别全量重建诱因：规则/技能/插件/MCP 变更、`<USER_SETTINGS_CHANGE>`（模型/思考强度/Plan Mode）、压缩（`/compact` / `CHECKPOINT`）、闲置超 TTL、服务端重启、长会话新增 `media` 图片、以及排除全部本机因素后的「上游报错重试 / 服务端缓存驱逐」。

2. **`src/core/context-ledger.mjs`（跨会话增量账本，扩展并复用 `cache-monitor.mjs`）**
   - 沿用 `cache-monitor.mjs` 的增量水位扫描机制（按 DB `mtimeMs` + `lastIdx` 增量解码，零全量重扫），持久化精简聚合账本至 `${PLUGIN_DATA}/context-ledger.json`（保留 400 天按日桶、最近 300 条会话精简头摘要，不缓存大文本明细）；
   - 按日/按会话汇总：计费输入/缓存命中/思考/回答 Token、预估费用（复用 `models.mjs` 定价表）、缓存命中率、异常掉 0 次数与估算浪费、轮次/步骤数、活跃时长（基于 `steps.metadata` 起止时间）、以及从 `transcript.jsonl` 增量提取的技能加载计数、工具调用分布与命令程序分布；
   - 导出给「上下文洞察」总览页的预聚合查询接口：支持 `1d / 7d / 30d` 与单日筛选、工作区分组、搜索与按最近活跃/Token/上下文水位/掉缓存排序。

3. **`src/core/session-detail.mjs`（单会话按需明细解析器）**
   - **仅在用户打开「上下文」或「编队」Tab 时按需读取**指定会话的 `conversations/<id>.db` + `transcript.jsonl`（展开完整正文时按字节偏移/行段按需读取 `transcript_full.jsonl`，内置有界 LRU 缓存防内存膨胀）；
   - 产出完整单会话模型：
     - **Stats 三卡**：轮次/步骤/估算成本、Token 构成拆分（含精确 `thinkingTokens` / `answerTokens`）、模型耗时 vs 工具耗时分布；
     - **当前上下文构成条**：服务端权威总量 + 静态前缀（拆本机规则/插件磁盘体积 vs 宿主底座）、用户消息、系统注入、思考、回答、工具调用与返回、图片附件；
     - **逐请求/逐轮时间线**：支持 Step/Turn 粒度、Total/Delta 模式与总览缩放，附事件旗标（压缩、模型切换、缓存掉 0 精确归因、技能加载、子代理派生）与 3 行步骤摘要；
     - **上下文浏览器**：按类别折叠展开任意历史步骤的消息、思考、工具调用参数与输出（Raw/Markdown 切换）、图片附件卡片、与上一轮的 +/- diff 徽标、DNA 倒排平铺视图；
     - **文件活动 & 命令执行**：按文件汇总 Read/Write/Edit/Search/Image 次数及增删行数估算；按程序汇总命令执行次数、耗时与退出状态；提供安全只读文件预览接口（限定工作区内及会话 `.user_uploaded/` 附件，防目录穿越，单文件体积上限保护，供前端停靠/浮层直接渲染代码/Markdown/图片）。

4. **`src/core/fleet-view.mjs`（多 Agent 家族聚合器）**
   - 读取 `conversation_summaries.db` 构建以目标会话为锚点的完整家族树（祖先、当前节点、全部后代 Swarm worker / 内置与自定义子代理 / `run_workflow` 子智能体）；
   - 合并每个成员的实时上下文水位、模型、缓存命中率、预估费用、Swarm `plan.json` 任务归属，以及从家族成员 `transcript.jsonl` 提取的 `invoke_subagent` / `swarm` / `send_message` 跨 Agent 通信时间线。

### 4.2 Bridge RPC 与实时通道（`src/sidecar/cdp-bridge.mjs` + `src/sidecar/control-server.mjs`）
- 新增 `insights.*` RPC 命名空间（全部走现有 `__tiangongHost` / `__tiangongReceive` 双向通道与 Bearer 鉴权）：
  - `insights.overview`（跨会话总览：时间范围、单日筛选、工作区、搜索、排序、分页）
  - `insights.session`（单会话统计、构成、时间线、事件、文件活动、命令执行）
  - `insights.stepDetail`（上下文浏览器按需展开某一步的完整消息/工具返回，按需读 `transcript_full.jsonl`）
  - `insights.fleet`（指定会话的 Agent 家族拓扑、任务与跨 Agent 消息流）
  - `insights.previewFile`（安全只读预览工作区代码/Markdown/会话图片，严格校验路径边界与大小上限）
- **CDP Redux 实时联动**：前端注入轻模块订阅宿主 Redux Store（节流防抖，仅在活跃会话状态/步数/子代理集合变更时触发轻量更新），实时驱动会话三 Tab 角标与「编队」视图卡片运行态，无须等待磁盘轮询。

### 4.3 前端 UI 组织（`src/sidecar/` + `src/ui/`）
- **模块化拆分（保持单文件可控体积、零 `innerHTML`）**：
  - `src/sidecar/session-tabs.js`：会话顶部 `对话 | 上下文 | 编队` 三 Tab 挂载、Redux 实时订阅、覆层显隐切换与右侧停靠/浮层预览容器（支持并排看子 Agent 日志/上下文与代码/Markdown/图片文件预览）；
  - `src/ui/insights-overview.ts`：左侧栏 `/tiangong` 的「上下文洞察」全局总览页签（KPI 栏、7 天柱图、8 周热力图、技能/工具/命令排行、组成环形图、会话卡片与宿主 Router 一键跳转 `/c/<id>`）；
  - `src/ui/session-context-view.ts`：单会话「上下文」Tab 渲染组件（统计三卡、构成堆叠条、Total/Delta 时间线、缓存重建归因提示、上下文浏览器、文件活动、命令执行）；
  - `src/ui/session-fleet-view.ts`：单会话「编队」Tab 渲染组件（家族拓扑卡片、实时运行脉冲、跨 Agent 泳道时间线、Swarm 任务与消息事件检查、并排子 Agent 预览抽屉）；
  - `scripts/build.mjs`：将新增前端模块编译打包进自包含 `dist/sidecar.mjs`，继续保持零运行依赖。

---

## 5. 分期施工计划与验收标准

每期均可独立构建、全测通过并保持可运行状态（若采用 `/swarm` 实施，须按 Wave 0 冻结契约 → 文件所有权互斥分波次推进 → 独立审改清零退出）：

- **Wave 0（契约冻结与图标焕新）**：
  - 冻结 `insights.*` RPC 请求/响应数据结构与共享类型常量；
  - 替换极简线框 `assets/logo.svg` 与 `scripts/build.mjs` 内联 SVG 注入逻辑，确认双主题清晰度与合规测试通过；
  - 顺带将 `.gitignore` 中已新增的 `references/` 一并纳入基线提交。
- **Wave 1（后端数据引擎 + 全量单测）**：
  - 实现 `prefix-fingerprint.mjs`、`context-ledger.mjs`、`session-detail.mjs`、`fleet-view.mjs` 并接入 `cdp-bridge.mjs` 与 `main.mjs` 定时增量刷新；
  - 补全独立临时目录单测（含 Protobuf thinking/answer 字段解码、缓存掉 0 文件级归因、路径穿越拦截、`transcript_full.jsonl` 按需读取、Swarm 家族树）。
- **Wave 2（会话三 Tab + 单会话上下文视图 + CDP 实时订阅与停靠预览）**：
  - 实现 `session-tabs.js`（三 Tab 挂载、零破坏覆层切换、Redux Store 订阅、停靠抽屉预览文件与子 Agent）与 `session-context-view.ts`；
  - 在 Mock DOM 沙箱单测中验证：切换 Tab 不移除原生聊天节点、切会话自动复位、无顶栏锚点自动 Fail-Open 降级、零 `innerHTML`/emoji/非法类名。
- **Wave 3（跨会话全局洞察总览 + Fleet 编队视图 + 全量验收）**：
  - 实现 `insights-overview.ts`（整合进左侧栏唯一 `/tiangong` 面板作为默认/首个洞察页签）与 `session-fleet-view.ts`；
  - 全量跑通 `npm run build`、`npm test`、`npm run build:release` 与脱敏门禁，确认三类缓存敏感项零改动后按 `v0.8.0`（Minor）正式发版并由天工正常热更新渠道升级验收。
