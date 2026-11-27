# 天工（TianGong）

面向 Antigravity 2.0 的可扩展多模块个人效率与守护插件底座，首个核心模块为 **额度守卫与 Swarm 编排增强（Quota Guard）**。

## 核心能力

- **3P 池严防与安全收尾**：默认彻底禁止 Swarm 自主切往 Claude / GPT 第三方池（逃生口 `#allow-3p`），触线自动转入安全收尾硬顺序。
- **冷启动熔断与防二次清缓存**：首轮调用拦截高上下文缓存失效（逃生口 `#force`）；拦截重启滞后导致的同模型重复切换与大上下文原地切模型。
- **双档低配额自动收尾**：只读 `agy-powertools/quota-samples.json`，区分单会话（5h ≤ 3%）与活跃 Swarm（5h ≤ 5% 只收不发、≤ 3% 强收尾；周 ≤ 2% 强收尾），逃生口 `#continue`。
- **角色模型可配化与硬锁定**：`SessionStart` 动态同步 UI 最新模型配置表；`PreToolUse` 强制锁定 `monitor` 看门狗模型（默认 `gemini-4-hydrogen-low`）与 `research` 只读子代理降档（默认 `flash`）。
- **Swarm 默认审改闭环与 `/handoff`**：内置常驻编排协议（含「审查出方案、修复只落地」决策完备规格与 Fixer 退回规则）、未审查 `Stop` 防偷懒门禁（逃生口 `#skip-review`）及 `/handoff` 一键安全收工技能。
- **中文 MCP App 面板**：在左侧主栏（`global`）与右侧辅助栏（`aux_pane`）挂载「天工」设置与拦截日志面板，编辑即持久化至 `${PLUGIN_DATA}/settings.json`。
- **后台静默自动更新**：默认开启「启动时自动检查更新」与「空闲时自动热更新」；配合 GitHub Releases 校验 `SHA256` 签名包，在全部会话空闲时自动原子覆盖同大版本并热刷新 MCP 服务（失败自动回滚，绝不触碰用户配置与日志）。

## 安装与使用

### 从源码安装

```powershell
npm install
npm run build
npm run install:plugin
```

安装完成后重启或刷新 Antigravity 插件列表，即可在左侧主栏或右侧辅助栏打开「天工」面板。

### 常用方式

- **设置与审计面板**：点击侧栏「天工」图标，或直接对话「打开天工设置面板」，可按需调整各角色推荐模型、低配额阈值、自动更新开关并查看拦截记录。
- **一键安全收工**：输入 `/handoff` 停止新派工、核对工作区落盘并生成下轮冷启动交接开场白。
- **临时放行逃生口**：在当轮消息中附带 `#allow-3p`（允许切 3P 池）、`#force`（跳过冷启动熔断）、`#continue`（低配额继续执行）或 `#skip-review`（跳过未审查拦截）可单次放行。
