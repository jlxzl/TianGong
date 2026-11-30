# 天工（TianGong）

面向 Antigravity 2.0 的可扩展多模块个人效率与守护插件底座，内置 **额度守卫与 Swarm 编排增强（Quota Guard）**、**本地开发服务器管理（Dev Servers）** 与 **Google Flow 独立配额生图编排（`flow-image`）** 核心能力。

## 核心能力

### 额度守卫与 Swarm 编排增强

- **3P 池严防与安全收尾**：默认彻底禁止 Swarm 自主切往 Claude / GPT 第三方池（逃生口 `#allow-3p`），触线自动转入安全收尾硬顺序。
- **冷启动熔断与防二次清缓存**：首轮调用拦截高上下文缓存失效（逃生口 `#force`）；拦截重启滞后导致的同模型重复切换与大上下文原地切模型。
- **全链路低配额自动收尾**：由天工内置独立采集 Antigravity 5h 窗口与周限额实时采样（零外部插件依赖），区分单会话（5h ≤ 3%）与多代理会话（Swarm / 子代理 / 工作流在 5h 窗口 ≤ 5% 或周限额 ≤ 2% 软冻结只收不发，5h ≤ 3% 或周限额 ≤ 2% 强收尾，阈值均可在面板微调），逃生口 `#continue`；由顶层主会话统一分发收口与汇总，子会话仅轻量刹车回报，末尾生成可直接复制的新会话提示词。
- **角色模型可配化、硬锁定与合规正反馈**：`SessionStart` 动态同步 UI 最新模型配置表；`PreToolUse` 强制锁定 `monitor` 看门狗模型（默认 `gemini-4-hydrogen-low`）与 `research` 只读子代理降档（默认 `flash`），放行轻量模型时在独立存储累计分流次数与估算相对节省额（不污染拦截明细）。
- **Swarm 零缺陷审改闭环与 `/handoff`**：内置常驻编排协议（Wave 0 共享文件冻结、`inherit` / `share` 双工作区模式指引、不限轮数清零退出与大波次干净 L1 终审、「审查出方案、修复只落地」决策完备规格及 Fixer 退回规则）、未审查 `Stop` 防偷懒门禁（逃生口 `#skip-review`）及 `/handoff` 一键安全收工技能。

### 本地开发服务器管理

- **会话概览面板原生「服务器」区块**：在 Antigravity 会话右侧概览面板末尾挂载原生风格可折叠「服务器」区块，随当前会话工作区自动切换列表，支持一键启停、重启、端口预览（默认浏览器打开与一键复制 URL）、就地与宽浮窗实时日志查看（按错误/关键词过滤与复制）、可视化增删改表单，以及跨工作区运行中服务提示。
- **双源配置与多生态自动探测**：原生读写项目共享配置 `.claude/launch.json`（完整兼容扩展字段），同时支持不污染 Git 仓库的本机私密配置覆盖；自动探测 Node/前端、.NET、Python 与 Docker Compose 候选服务并支持一键导入。
- **人机协同 MCP 工具**：提供 5 个 Agent 协同工具（`dev_server_list`、`dev_server_configure`、`dev_server_start`、`dev_server_stop`、`dev_server_logs`），与概览面板、设置面板共享同一份 Sidecar 托管进程树、自动顺延端口策略与实时日志，并支持在设置面板独立开关。
- **设置面板「服务器管理」页签与 CDP 自助启用**：在天工设置面板提供 Sidecar 与 CDP 挂载状态诊断、跨工作区运行中服务兜底管理表，以及未开启调试端口时的启动快捷方式一键修补/还原、一键带调试端口重启与手动启动命令复制；与 `agy-powertools` 使用完全独立命名空间并内置防撞车让权协调，可和平共存。

### Google Flow 独立配额生图与编辑

- **纯原生零外挂路由**：不引入第三方 Flow MCP 或外挂 Playwright/CDP 脚本，通过按需加载技能 `flow-image` 与常驻简短路由约定，将默认图片生成、编辑与 2K/4K 放大路由至 `https://flow.google.com/` 独立订阅配额，避免消耗 Antigravity 主配额。
- **未登录自动暂停与单标签页复用**：由固定 `Model: "flash"` 的 `browser` 子代理串行执行；首次使用或遇到 `accounts.google.com` 受保护认证域拦截、登录过期或人机验证时立即暂停，引导用户在内置浏览器窗格手动登录后通过 `send_message` 无缝续跑（独立持久化 Cookie，登录一次跨会话生效），任务结束后保持子代理 `idle` 便于连续改图。
- **沙箱垫图、自动归档与零缓存损耗预览**：参考图严格经 `browser_sandbox/uploads/` 单层裸文件名中转；成图经宿主 `BROWSER_HOST_FACTS` 核验后自动归档至项目指定路径，同时复制预览副本至会话产物目录供前端直显（多图可生成侧栏轮播预览），主会话全程不读取生成大图，保护 Prompt Cache。

### 面板与自动更新

- **左侧栏原生中文面板**：通过本地 Sidecar 挂载在 Antigravity 左侧栏「自定义」下方，完全不经过公网沙箱与 MCP 转发、打开零延迟；编辑即持久化至 `${PLUGIN_DATA}/settings.json`，并在「拦截日志」顶部呈现轻量角色分流、拦截/熔断与估算累计节省统计条。
- **后台静默自动更新**：默认开启「启动时自动检查更新」与「空闲时自动热更新」；配合 GitHub Releases 校验 `SHA256` 签名包，在全部会话空闲时自动原子覆盖同大版本（失败自动回滚，绝不触碰用户配置与日志；若存在运行中的开发服务则保留现有 Sidecar 进程不中断调试）。

## 安装与使用

> 环境要求：已安装 Antigravity 2.0，本机已安装 Node.js `>= 22.13`。
>
> **从 `v0.4.x` 升级提示**：首次升级至包含「本地开发服务器管理」与 Sidecar 底座的新版本时，请使用下方任一方式执行一次覆盖安装并重启 Antigravity 以激活 Sidecar；激活后，后续同大版本均支持包含 Sidecar 在内的后台静默热更新。

### 方式一：发给 Agent 自动安装（推荐）

将下面这段话直接发给 Antigravity 对话框即可自动完成安装（免编译、保留其他插件与现有配置）：

```text
请帮我安装 Antigravity 插件「天工（TianGong）」：https://github.com/jlxzl/TianGong/releases/latest
从最新 Release 下载 tiangong-v*.zip，将压缩包内 tiangong-v*/ 子目录中的全部文件（确保 plugin.json、hooks.json、dist/、sidecars/ 等直接位于目标根目录，不要多套一层版本号文件夹）覆盖到 ~/.gemini/config/plugins/tiangong/ 目录（保留其他插件和已有配置），完成后刷新插件列表并告知安装结果。
```

### 方式二：下载 Release ZIP 免编译安装

1. 前往 [Releases 最新版本](https://github.com/jlxzl/TianGong/releases/latest) 下载 `tiangong-v*.zip`（已内置预构建产物，无需 `npm install` 或编译）；
2. 解压压缩包后，将包内 `tiangong-v*/` 子目录中的全部文件覆盖至 Antigravity 插件目录（确保 `plugin.json` 直接位于 `tiangong/` 根目录，不要保留多余的版本号嵌套目录）：
   - Windows：`%USERPROFILE%\.gemini\config\plugins\tiangong\`
   - macOS / Linux：`~/.gemini/config/plugins/tiangong/`
3. 刷新或重启 Antigravity，侧栏出现「天工」图标即可使用（后续同大版本支持空闲静默自动热更新）。

### 方式三：从源码安装

```powershell
npm install
npm run build
npm run install:plugin
```

安装完成后重启或刷新 Antigravity 插件列表，即可在左侧栏「自定义」下方打开「天工」面板，并在会话概览面板使用「服务器」区块。

### 常用方式

- **设置与审计面板**：点击左侧栏「自定义」下方的「天工」入口，可在「额度守卫」「服务器管理」「拦截日志」页签中按需调整各角色推荐模型、低配额阈值、服务器管理与 CDP 选项、自动更新开关并查看拦截记录（即使关闭全局总开关或概览区块，左侧栏「天工」入口仍保持常驻）。
- **本地开发服务器管理**：在会话右侧概览面板「服务器」区块可直接探测导入、启停、重启本地服务与查看实时日志；也可在对话中让 Agent 协同启停并读取服务日志。未开启调试端口时，天工会在启动后自动修补启动快捷方式并引导重启生效。
- **Google Flow 独立配额生图**：直接提出生图/改图需求、画幅比例、参考图与归档路径（或触发 `flow-image` 技能），即可自动走 Flow 独立配额出图并归档落盘；如需快速草图或使用内置生图，在对话中明确说明即可回退内置 `image-generator`。
- **一键安全收工**：输入 `/handoff` 停止新派工、核对工作区落盘并生成下轮冷启动交接开场白。
- **临时放行逃生口**：在当轮消息中附带 `#allow-3p`（允许切 3P 池）、`#force`（跳过冷启动熔断）、`#continue`（低配额继续执行）或 `#skip-review`（跳过未审查拦截）可单次放行。

## 开源协议与免责声明

Copyright (C) 2026 jlxzl

本项目基于 [GNU General Public License v3.0 (GPL-3.0)](LICENSE) 协议开源免费提供，个人与日常工作均可自由下载使用。任何基于本项目的修改、二次开发或重新打包分发，均须遵循 GPL-3.0 协议公开完整源代码并保留版权与许可声明，禁止闭源套壳。

**免责声明**：本软件按「现状（AS IS）」提供，不附带任何明示或暗示的担保（包括但不限于适销性、特定用途适用性及不侵权保证）。因使用、修改或分发本软件引发的任何直接或间接损失，版权所有者不承担任何责任。
