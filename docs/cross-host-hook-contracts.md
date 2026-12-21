# 天工跨宿主桌面端钩子实测契约（Phase 0）

本文件记录 2026-12-20 在 Windows 本机对 **Claude 桌面端内置引擎** 与 **OpenAI Codex 桌面端内置引擎** 执行隔离回声探针后的实测契约，作为 `src/portable/` 与 `src/adapters/{claude-desktop,codex-desktop}/` 的唯一协议依据。

---

## 1. OpenAI Codex 桌面端（实测档位 A 全通）

- **实测版本**：`OpenAI.Codex 26.1215.5372.0`（内置 `codex-cli 0.179.0-alpha.5.1`）
- **特性开关状态**：`features.hooks` 为 `stable = true`（默认开启，无需手改 `config.toml`）；`features.plugins` 为 `stable = true`；`features.plugin_hooks` 已移除（`removed = false`），命令型钩子统一由 `~/.codex/hooks.json` 或 `<repo>/.codex/hooks.json` 承载。
- **钩子配置格式**：顶层 `{"hooks": { "<Event>": [ { "matcher"?: ".*", "hooks": [ { "type": "command", "command": "...", "timeout": 10 } ] } ] }}`。

### 实测事件与载荷（5/5 全量实机通过）

| 事件 | 实测 `stdin` 字段 | 实测输出与引擎行为 |
| :--- | :--- | :--- |
| `SessionStart` | `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `model`, `permission_mode`, `source` | `stdout` 输出 `{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"..."}}` 实测进入模型上下文 |
| `UserPromptSubmit` | `session_id`, `turn_id`, `transcript_path`, `cwd`, `hook_event_name`, `model`, `permission_mode`, `prompt` | `stdout` 输出 `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}` 实测进入模型上下文 |
| `PreToolUse` | `session_id`, `turn_id`, `transcript_path`, `cwd`, `hook_event_name`, `model`, `permission_mode`, `tool_name`, `tool_input`, `tool_use_id` | 拦截：`stderr` 写拒绝理由 + 退出码 `2`；实测 `codex_core::tools::router` 硬拦截命令执行并回传理由给模型 |
| `PostToolUse` | 同 `PreToolUse` + `tool_response` | 实测携带完整 `tool_response`（含 `apply_patch` 的 `Success. Updated the following files:` 列表） |
| `Stop` | `session_id`, `turn_id`, `transcript_path`, `cwd`, `hook_event_name`, `model`, `permission_mode`, `stop_hook_active`, `last_assistant_message` | 首次拦截：`stdout` 输出 `{"decision":"block","reason":"..."}`（退出码 `0`）；引擎自动续跑一轮，二次进入 `Stop` 时 `stop_hook_active` 精确变为 `true` |

### 实测工具名映射（Codex 桌面端）

- **Shell 执行**：`tool_name === "Bash"`，`tool_input.command` 为命令字符串。
- **文件修改**：`tool_name === "apply_patch"`，`tool_input.command` 为 `*** Begin Patch` 格式补丁，`tool_response` 包含 `Updated the following files:\nA|M|D <path>`。
- **子代理与浏览**：引擎内置工具含 `spawn_agent` / `wait_agent` / `send_message` / `list_agents`（并内置 `review-agent` 技能）及 `@browser` 内置浏览器插件。

---

## 2. Claude 桌面端（内置 Claude Code 2.1.353）

- **实测版本**：`2.1.353 (Claude Code)`（桌面端内置二进制）
- **插件清单校验**：`claude plugin validate <pluginDir>` 原生通过标准 `.claude-plugin/plugin.json` + `hooks/hooks.json` 结构。
- **双店生效机制**：桌面端同时加载 Code 店（`~/.claude/plugins`）与 Cowork 店（应用内订阅的自建插件市场）；调试期直装本地插件，稳定后可一键同步进自建插件市场统一分发。

### 实测与标准事件载荷

| 事件 | `stdin` 关键字段 | 标准输出协议 |
| :--- | :--- | :--- |
| `SessionStart` | `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `source`（实测验证） | `{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"..."}}` |
| `UserPromptSubmit` | `session_id`, `transcript_path`, `cwd`, `prompt_id`, `permission_mode`, `hook_event_name`, `prompt`（实测验证） | `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"..."}}` |
| `PreToolUse` | `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `tool_name`, `tool_input`, `tool_use_id` | 拦截：`stderr` 输出原因 + 退出码 `2`；放行：退出码 `0` |
| `PostToolUse` | 同 `PreToolUse` + `tool_response` | 轻量记账；必要时返回 `{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"..."}}` |
| `Stop` | `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `stop_hook_active`, `last_assistant_message` | 拦截：`{"decision":"block","reason":"..."}`（`stop_hook_active === true` 时必须直接放行防死循环） |

### 工具名映射（Claude 桌面端）

- **Shell 执行**：`Bash`（`tool_input.command`）
- **文件修改**：`Edit`、`Write`、`MultiEdit`、`NotebookEdit`（`tool_input.file_path` / `filePath` / `path`）
- **只读审查子代理**：`Agent` / `Task`（校验 `subagent_type` 命中 `tiangong-reviewer` / `Explore` / `code-reviewer` 或只读审查任务）
- **浏览器实测**：`mcp__playwright__*` / `mcp__plugin_playwright_*` 或真实 HTTP / CLI 入口命令

---

## 3. 架构结论

Claude 桌面端与 Codex 桌面端的 5 类钩子输入输出协议高度同构，均可无损接入同一套跨宿主引擎 `src/portable/engine.mjs`，且两端均支持 `PostToolUse` 轻量会话轨迹记账 + `git diff` 兜底，无需任何私有 SQLite 或常驻 Sidecar。
