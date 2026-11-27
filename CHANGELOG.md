# 更新日志（Changelog）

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
