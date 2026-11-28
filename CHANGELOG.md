# 更新日志（Changelog）

## v0.4.1（2026-11-28）

### 界面优化
- **顶部标题栏展示当前版本号**：在设置面板顶部「天工 TianGong」标题右侧新增实时同步的版本胶囊（首帧由构建注入，热更新与刷新时自动联动更新），无需滚动到底部即可直观确认当前运行版本。

## v0.4.0（2026-11-28）

### 稳定性与核心机制修复
- **消除子会话冷启动死锁与工作流越权写交接板**：`PreInvocation` 冷启动熔断闸仅作用于顶层主会话，避免主会话 `#force`/`#allow-3p` 切模型或低配额收口唤醒大上下文 worker 时死锁；会话树判定识别无 `parent_conversation_id` 但 `agent_name` 非空的 `run_workflow` 子智能体为子会话，低配额时走轻量刹车不再抢写 `.claude/execution-board.md`。
- **修复 `Stop` 审改门禁误伤与多阶段失效**：补充 `fullyIdle === false` 避让、排除非顶层子会话、存在运行中非 monitor worker 时不打断且不提前消费去重键，并按最新实施批次锚定去重键与审查判定，支持多阶段 Swarm 连续兜底。
- **修复高并发持久化覆写丢失**：引入跨进程短排他文件锁与 Windows 读重试机制，`events.jsonl` 改为锁内单行追加并按体积滚动裁剪，`state/<scope>.json`、`recordCustomSubagentType` 与 `settings.json` 改为锁内原子读改写，区分 `ENOENT` 与瞬态 IO 锁冲突防止覆盖重置。
- **放宽热更新演进安全路径白名单并修正重启反馈**：解包路径校验改为安全目录前缀与扩展名白名单，支持未来同大版本新增技能与资源文件平滑热更；写入顺序调整为 `plugin.json` 最后落盘，先释放更新锁再执行重启，无 `ANTIGRAVITY_CSRF_TOKEN` 时如实提示手动刷新 MCP 而不再假报自动重启；修复 `readUpdateState` 在非法版本号下 `null >= 0` 的隐式强转缺陷。

### 规则精度、数据库与界面体验优化
- **补齐 `swarm.model` 与多代理低配额边界**：支持 worker 切自身模型与 Coordinator 切二级 helper，堵死 `monitor` 省略 `name` 逃逸锁定；统一 `PreInvocation` 与 `PreToolUse` 的多代理 5% 阈值口径，低配额 5% 线拦截单会话 `run_workflow` 与批量 `swarm.add`；嵌套多层自定义子代理逐层动态识别。
- **修正模型归一化与时间戳回退**：`normalizeModelId` 保留非 effort 括号标识（如 `Orchestrator (Argon)`），扩展 3P 检测覆盖 `opus`/`sonnet`/`haiku`/`o1`/`o3`/`o4`/`anthropic`/`openai`；`inferRoleModelByName` 优先匹配 `^fix` 前缀避免 `fix-visual` 错配；`readLatestGeneration` 在末条无 `stepIndices` 时向前追溯最近有效调用时间；`hasEscapeHatch` 忽略代码块/反引号引用；`getConversationHierarchy` 改为单次建树消除全表循环扫描，空闲检测豁免超过 24 小时未更新的僵尸会话。
- **修复设置面板交互与异常态反馈**：所有 MCP 工具调用统一校验 `isError`，失败不再误报成功；取消数字输入框 `step="5"`/`step="10"` 限制并忽略 `stepMismatch`，解决合法阈值失焦被静默回滚；补齐事件日志 `failed`/`rolled-back` 筛选、`<dialog>` 重入防护与统一构建版本号注入。
- **完善安装指引与发布门禁**：`README.md` 明确 ZIP 内 `tiangong-v*/` 子目录展开覆盖步骤；`hooks.json` 锚定 `PreToolUse` 工具匹配正则；`install:plugin` 兼容 `pwsh` 与 Windows PowerShell 5.1；`extract-release-notes.mjs` 修复预发布版本误匹配并在 CI 中启用 `--strict` 强制校验；修复 `hooks.test.mjs` 补传 `PLUGIN_DATA` 避免测试污染本机生产日志。

## v0.3.0（2026-11-28）

### 新增与增强
- **低配额门禁覆盖全链路多代理体系**：`hooks.json` 扩展 `PreToolUse` 匹配 `swarm|invoke_subagent|run_workflow`，低配额只收不发/强收尾区间统一拦截新增 Swarm worker、内置/自定义子代理与 `run_workflow` 批量工作流（逃生口 `#continue`）。
- **主会话唯一汇总 + 子会话轻量刹车分层收尾**：新增 `getConversationHierarchy` 多层会话树回溯，精准区分顶层主会话、Swarm worker/helper 与内置/自定义子代理；顶层主会话负责统一分发收口通知、汇总写入 `.claude/execution-board.md` 并输出可复制新会话提示词；所有非顶层子会话仅触发轻量刹车（按写权限/只读沙箱区分行为）并回报父级，严禁抢写交接板或越权输出开场白。
- **自定义子代理与 Swarm 精准解耦**：在 `PreToolUse(invoke_subagent)` 自动登记自定义子代理类型名，彻底避免 `define_subagent` 自定义子代理被误判触发 Swarm 未审查 `Stop` 门禁。
- **收尾固定附标准新会话提醒**：更新 `rules/AGENTS.md`、`skills/handoff/SKILL.md` 及低配额强收尾注入模板，纳入 `manage_subagents` 与 `manage_task` 盘点，并在收尾可复制提示词末尾明确建议复制提示词开新会话而非回旧会话做上下文压缩，说明热缓存失效重读费用与精度原因。
- **审计面板规则文案补全**：为新增子代理/工作流低配额拦截与子会话刹车规则补充中文展示标签。

## v0.2.0（2026-11-28）

### 新增功能
- **后台静默自动更新**：默认开启「启动时自动检查更新」（每 6 小时检查一次 GitHub Releases）与「空闲时自动热更新」（检测到全部会话空闲时，自动下载并校验 `SHA256` 后原子覆盖同大版本，自动调用 `RefreshMcpServers` 刷新 MCP 无需重启客户端）。
- **免限流降级与失败回滚**：当 `api.github.com` 遇到 403/429 限流时自动降级走 `github.com/releases/latest` 302 跳转并校验 `.sha256`；安装覆盖过程支持逐文件 `SHA256` 与白名单路径校验，任一文件写入失败自动逆序回滚，绝不触碰用户配置与日志目录。
- **「关于」设置卡片**：在天工设置面板底部新增三行式「关于」区块，展示版本号、GitHub 仓库入口、一键检查/立即热更新状态胶囊及两项自动更新开关。
- **GitHub Actions 自动发包流水线**：推送 `v*.*.*` 标签后自动校验版本一致性、执行构建与全量单元测试，并发布含 `.bundle.gz`、`.sha256` 与 `.zip` 的 GitHub Release。

### 规则与默认配置
- **Swarm 审改分工收紧**：在 `rules/AGENTS.md` 落地「审查出方案、修复只落地」的 5 项决策完备修复规格、严禁开放式方向表述，以及 Fixer 缺决策/签名冲突强制退回规则。
- **默认推荐模型调整**：更新「一键恢复默认」角色模型为 `L1/代码审查员/视觉审查员 = gemini-4-neon-xhigh`、`L2/Fixer = gemini-4-hydrogen-xhigh`、`monitor = gemini-4-hydrogen-low`。

## v0.1.0（2026-11-28）

### 初始版本
- 搭建天工（TianGong）多模块插件底座、极简浑天仪轨 SVG 图标与跨目录防劫持统一钩子调度器（全路径 Fail-Open）。
- 实现额度守卫全部 9 条规则、`SessionStart` 动态角色表注入与 `Stop` 三重防死循环门禁，支持 `#allow-3p` / `#force` / `#continue` / `#skip-review` 四个逃生口。
- 实现中文 MCP App 设置与拦截日志面板（`global` + `aux_pane` 双入口、`visibility: ["app"]` 工具隔离、严格 CSP 单文件打包）。
- 内置 `rules/AGENTS.md` 常驻编排协议与 `/handoff` 安全收工技能。
