# 更新日志（Changelog）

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
