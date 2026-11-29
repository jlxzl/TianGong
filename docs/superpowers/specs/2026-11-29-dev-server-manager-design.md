# 天工（TianGong）会话概览面板 · 本地开发服务器管理 设计规格

- **文档版本**：1.0
- **目标发布版本**：`v0.5.0`（引入 `sidecars/` 与 `devServers` 模块）
- **运行环境基线**：Antigravity 2.0（Windows 10/11 主支持，兼顾 WSL2 / macOS / Linux），Node.js `>= 22.13`
- **参考范式**：
  - 原生界面挂载与 CDP 自动开启机制：参考 `agy-powertools` 的 Sidecar + `DevToolsActivePort` + 静态纯 Node 重启器方案，但**零代码/零数据依赖** `agy-powertools`，且**不抓取**宿主前端混淆符号表；
  - 人机协同服务器生命周期与配置格式：对标 Claude Code Desktop 的 `.claude/launch.json` 与 Preview / Dev Server 协同模式。

> **架构演进注记（2026-11-29）**：为彻底消除 Antigravity 加载 MCP App 远端公网沙箱 `*.scf.usercontent.goog` 时的 15 秒冷启动白屏，主设置面板已从 MCP App 整体迁移至 Sidecar 左侧栏原生注入（锚定 `a[href="/customizations"]` 下方，优先通过宿主 `createFileRoute` 注册 `/tiangong` 原生路由、无路由能力时自动降级为纯 DOM 覆层，UI 封装于 `ShadowRoot` 并通过静态 AST 零 `innerHTML` 构建）。对应偏差如下：
> 1. 整体移除 `open_tiangong`、10 个 `tg_*` App 私有工具、`@modelcontextprotocol/ext-apps` 依赖与 `dist/app.html`，MCP Server 仅保留 5 个 `dev_server_*` 模型协同工具与后台静默更新轮询；原面板读写/日志/更新/服务器控制与 CDP 运维能力全部由 Sidecar `cdp-bridge.mjs` 的 `panel.*` RPC 直接提供；
> 2. CDP 桥接与左侧栏「天工」入口常驻，与全局总开关及 `overviewPanelEnabled` 解耦（开关仅控制右侧概览区服务器卡片挂载与钩子行为）；
> 3. 首次安装默认立即触发 CDP 修补与重启引导（`DEFAULT_INSTALL_GRACE_MS = 0`），不额外增加 Sidecar `AUX_PANE` 兜底页（`has_web_ui: false`）。

---

## 1. 目标与非目标

### 1.1 核心目标
1. **会话概览面板原生级体验**：在 Antigravity 会话右侧 `[data-testid="overview-panel"]` 内挂载原生视觉风格的可折叠「服务器」区块，随当前会话工作区自动切换列表，支持一键启停、重启、端口预览、实时日志查看与内嵌配置表单。
2. **人机双向协同（单一事实源）**：人类在概览面板/设置面板的操作，与 Agent 在对话中调用天工 `dev_server_*` MCP 工具，全部指向 Sidecar 内同一份服务注册表与托管进程树，彻底解决 Agent 另起野进程占端口、界面不可见且难回收的问题。
3. **Claude 配置原生互通与零配置探测**：原生读写 `<workspace>/.claude/launch.json`，同时支持不污染 Git 仓库的本机私密配置，以及针对 Node/前端、.NET、Python、Docker Compose 项目的自动探测与一键导入。
4. **独立自足的 CDP 检测与启用**：已启用 CDP 时零干扰直接复用；未启用时自动修补启动入口，并参照 `agy-powertools` 提供跨平台防杀软误报的重启生效引导（含与 `agy-powertools` 的防撞车让权协调）。
5. **无 CDP 时的完整兜底**：即便当前实例尚未开启调试端口，Sidecar 服务托管与天工 MCP App 设置面板（「服务器管理」新模块页签）仍可完整使用。

### 1.2 明确非目标
- 不托管 SSH 远端主机上的开发服务器（检测到 SSH 远端窗口时在概览面板明确提示仅支持本机工作区）；
- 不内嵌完整浏览器引擎或重造 Playwright/DevTools 自动化工具（预览点击调用系统默认浏览器，旁附复制 URL 按钮；页面视觉巡检继续由 Antigravity 原生 `browser` 子代理完成）；
- 不复制 `agy-powertools` 抓取 `/main.js` 混淆变量名注入客户端路由的重型框架；
- 不新增第三方运行时 npm 依赖（Sidecar 与核心后端模块严守 Node.js 内置模块，仅 MCP Server 继续复用既有 `@modelcontextprotocol/*` 与 `zod`）。

---

## 2. 全局约束（实施阶段不可破坏）

1. **编码与风格**：源码、注释、日志、文档统一使用简体中文、UTF-8 无 BOM、严禁使用 emoji；`scripts/install.ps1` 保持 UTF-8 带 BOM（已有门禁测试校验）；全部 `.json` 配置文件无 BOM。
2. **仓库脱敏**：代码、注释、测试、文档与提交记录严禁出现任何个人隐私信息或本机绝对路径。
3. **零外部运行时依赖**：Sidecar（`dist/sidecar.mjs`）、重启器（`dist/relaunch-worker.mjs`）、注入脚本与 `src/modules/dev-servers/*` 仅使用 `node:*` 标准库，经 `esbuild` 打包为独立产物。
4. **安全底线**：
   - 严禁对用户/配置文件中的命令使用 `shell: true` 拼接执行；一律以 `executable + args[]` 方式启动（仅 Windows 下的 `.cmd/.bat` 可执行文件采用受控参数转义与校验后通过 `cmd.exe /d /s /c` 调起，拒绝含换行、控制字符或未转义管道/命令分隔符的参数注入）；
   - `cwd` 必须经 `realpath` / 路径边界校验，严格限制在对应 `workspaceRoot` 目录内（含等于根目录）；
   - Agent MCP 工具严禁接受任意临时 shell 命令执行，启动/停止/重启只能按已配置的服务 `name` 执行；
   - 本地环回控制接口严格绑定 `127.0.0.1` + 每进程随机 48 位十六进制 Bearer Token（使用 `crypto.timingSafeEqual` 常量时间比对），Token 缺失或空白一律 fail-closed 返回 `401`。
5. **与 `agy-powertools` 共存隔离**：
   - 独立 CDP 绑定名：`__tiangongHost`；
   - 独立全局命名空间：`globalThis.__tiangongNative`、`globalThis.__tiangongReceive`、`globalThis.__tiangongBootPending`；
   - 独立 DOM 挂载属性：`data-tiangong-root="dev-servers"`、`data-testid="tg-dev-servers-panel"`；
   - 独立样式前缀：`.tg-srv-*`；
   - 独立 `localStorage` 键前缀：`tiangong:ov:`。
6. **既有天工门禁零回归**：`quotaGuard` 全链路钩子、`open_tiangong` 双入口（`global` + `aux_pane`）、单文件自包含 CSP（零外链、零内联 `onclick`）、`plugin.json` 顶层键白名单、`rules/AGENTS.md` 无 frontmatter 且无硬编码模型 ID 均必须持续通过。

---

## 3. 系统总体架构与数据流

```mermaid
flowchart LR
  subgraph Renderer["Antigravity Electron 渲染进程"]
    CTX["上下文探针\nURL /c/:id + Redux store\n工作区 URI / SSH 检测"]
    OV["概览面板注入组件\n[data-testid=overview-panel]\n挂载 data-tiangong-root=dev-servers"]
  end

  subgraph Sidecar["天工 Native Bridge Sidecar (sidecars/native-bridge)"]
    CDP["CDP 桥接器\n轮询 DevToolsActivePort\nWebSocket + __tiangongHost"]
    LAUNCH["CDP 开启与重启器\n快捷方式预扫修补\n静态 relaunch-worker + 防撞车"]
    CFG["配置解析与探测器\n.claude/launch.json\n本机私密配置 + Auto-Detect"]
    SUP["Server Supervisor\n进程树托管 / autoPort\n端口与 URL 提取 / 日志缓冲"]
    CTRL["本地环回控制 API\n127.0.0.1:随机端口 + Bearer Token\n写入 plugin_data/runtime/*.json"]
  end

  subgraph MCP["天工 MCP Server (dist/mcp-server.mjs)"]
    AGENT["5 个模型可见工具\ndev_server_list / configure\nstart / stop / logs"]
    APPAPI["App 私有工具 (visibility: app)\ntg_dev_servers_*"]
    UI["天工设置面板 (dist/app.html)\n新增「服务器管理」模块页签"]
  end

  CTX --> OV
  OV <-->|"Runtime.addBinding + evaluate"| CDP
  CDP --> CFG
  CDP --> SUP
  CDP -.->|"连续缺失端口"| LAUNCH
  CFG --> SUP
  SUP --> CTRL
  CDP --> CTRL
  LAUNCH --> CTRL
  CTRL <-->|"HTTP 127.0.0.1 + Bearer Token"| AGENT
  CTRL <-->|"HTTP 127.0.0.1 + Bearer Token"| APPAPI
  APPAPI <--> UI
```

### 3.1 进程拓扑与生命周期分工
- **`sidecars/native-bridge/sidecar.json`**（`restart_policy: "always"`，`has_web_ui: false`）：
  - Antigravity 启动即拉起，作为天工常驻原生增强底座；
  - 唯一持有托管开发服务器子进程树、实时日志环形缓冲区、CDP WebSocket 连接池与本地环回控制面；
  - 刷新天工 MCP Server 或切换/关闭对话**绝不影响**正在运行的开发服务器；
  - 启动时在 `${PLUGIN_DATA}/runtime/<pid>-<uuid>.json`（权限 `0600`）登记监听端口、随机 Token、版本与 PID，并自动清理已失效 PID 的残留记录。
- **`dist/mcp-server.mjs`**：
  - 保持轻量化无状态客户端角色，不直接 `spawn` 开发服务器；
  - 收到 Agent 的 `dev_server_*` 工具调用或设置面板的 `tg_dev_servers_*` 调用时，读取 `${PLUGIN_DATA}/runtime/` 中存活的 Sidecar 控制面记录转发请求；
  - 若 Sidecar 暂未启动（例如刚覆盖安装尚未重启客户端），返回结构化明确提示（告知需重启客户端以拉起天工 Sidecar），绝不静默卡死或崩溃。
- **热更新与 Sidecar 协同**：
  - `src/core/release-package.mjs` 扩展 `ALLOWED_SUBDIRS` 加入 `'sidecars'`，`ALLOWED_SUBDIR_EXTS` 加入 `'.cmd'`；
  - `runUpdateInstall` 完成落盘后，若检测到 Sidecar 运行中且**当前无运行中的开发服务器**，可经本地控制面调用 `POST /runtime/stop` 让 Antigravity 的 `restart_policy: "always"` 自动拉起新版本 Sidecar；若当前存在运行中的开发服务器，则**跳过重启 Sidecar** 并在更新状态中提示「停止运行中的开发服务或重启客户端后生效」，绝不误杀用户正在调试的服务。

---

## 4. 模块详细规格

### 4.1 设置模型扩展（`src/core/settings.mjs`）

在 `DEFAULT_SETTINGS.modules` 中新增 `devServers` 分支（保持 `SCHEMA_VERSION = 1` 向下兼容，通过现有 `deepMergeObjects` + `sanitizeSettings` 平滑补齐）：

```js
devServers: {
  enabled: true,                 // 服务器管理模块总开关
  overviewPanelEnabled: true,    // 是否向会话右侧概览面板注入「服务器」区块
  agentToolsEnabled: true,       // 是否允许 Agent 调用 dev_server_* MCP 工具
  autoEnableCdp: true,           // 未检测到调试端口时自动修补启动快捷方式并按策略引导重启
  autoDetectEnabled: true,       // 工作区无配置时自动探测候选服务
  stopOnHostExit: true,          // Antigravity/Sidecar 退出时自动清理全部由天工拉起的服务
  maxLogLines: 1000,             // 单服务内存日志环形缓冲上限（范围 100..5000，整数）
  readyTimeoutSec: 30,           // dev_server_start 等待就绪默认超时秒数（范围 5..120，整数）
  showOtherWorkspaces: true      // 概览面板底部是否显示可折叠的「其他工作区运行中服务」
}
```

配置持久化依然走 `${PLUGIN_DATA}/settings.json`。Sidecar 监听该文件 `mtimeMs`（轮询 2 秒或控制面收到通知立即重载），修改开关后 2 秒内实时生效：
- 关闭 `enabled` 或 `overviewPanelEnabled` → 立即卸载已注入的概览面板节点并释放监听器（不强制杀掉已启动的服务，除非用户手动停止）；
- 关闭 `agentToolsEnabled` → MCP 工具调用立即返回友好拒绝说明（`AGENT_TOOLS_DISABLED`）。

---

### 4.2 配置解析、双源存储与智能探测（`src/modules/dev-servers/config.mjs` & `detector.mjs`）

#### 4.2.1 标准化配置数据结构（完全兼容 `.claude/launch.json`）

`.claude/launch.json` 文件格式：
```json
{
  "version": "0.0.1",
  "configurations": [
    {
      "name": "web",
      "runtimeExecutable": "pnpm",
      "runtimeArgs": ["run", "dev"],
      "cwd": "apps/web",
      "port": 5173,
      "autoPort": true,
      "env": {
        "BROWSER": "none"
      },
      "url": ""
    }
  ]
}
```

字段语义与校验规范：
| 字段 | 类型 | 必填 | 说明与校验规则 |
| :--- | :--- | :--- | :--- |
| `name` | `string` | 是 | 工作区内唯一名称，去首尾空白，`1..64` 字符，不含控制字符 |
| `runtimeExecutable` | `string` | 与 `url` 二选一 | 启动程序名或路径（如 `npm`、`pnpm`、`yarn`、`bun`、`node`、`dotnet`、`python`、`docker`、`uvicorn`）；不含换行/空字节 |
| `runtimeArgs` | `string[]` | 否 | 默认 `[]`；最多 64 项，每项不含 `\r` / `\n` / `\0` |
| `cwd` | `string` | 否 | 相对 `workspaceRoot` 的子路径或工作区内绝对路径；为空时默认 `workspaceRoot`；解析后必须位于 `workspaceRoot` 内部（防 `..` 与符号链接越界） |
| `port` | `number \| null` | 否 | 期望端口 `1..65535`，省略则依赖日志自动识别 |
| `autoPort` | `boolean` | 否 | 默认 `true`；端口被占用时是否自动顺延空闲端口 |
| `env` | `Record<string, string>` | 否 | 附加环境变量键值表（键匹配 `/^[A-Za-z_][A-Za-z0-9_]*$/`，值转为字符串，单值上限 4096 字符） |
| `url` | `string` | 否 | 若填写（仅允许 `http:` / `https:` 且主机为环回/本机），且未填 `runtimeExecutable`，视为「外部附着模式」（不启进程，仅探测可达性与打开预览）；若与 `runtimeExecutable` 同时存在，作为优先预览地址模板 |
| `autoVerify` | `boolean` | 否 | 透传保留字段（兼容 Claude Desktop `.claude/launch.json`，回写时不丢失未知兼容字段） |

#### 4.2.2 双源合并与回写规则
1. **项目共享源**：`<workspaceRoot>/.claude/launch.json`（标记 `source: "launch.json"`）。
2. **本机私密源**：`${PLUGIN_DATA}/servers/<sha256(normalizedWorkspaceRoot).slice(0, 16)>.json`（结构与 `launch.json` 一致，另含 `workspaceRoot` 元字段，标记 `source: "private"`）。
3. **合并规则**：
   - 先读项目共享源，再叠加本机私密源；
   - 若两边存在同名 `name`，私密源覆盖共享源并标注 `overridesShared: true`；
   - 回写 `.claude/launch.json` 时保留文件内原有 `version` 与每条配置中天工未修改的扩展字段（如 `autoVerify`），使用 `atomicWriteFileSync` 写入 UTF-8 无 BOM（2 空格缩进）。
   - `workspaceRoot` 归一化规则：Windows 下统一驱动器盘符小写 + 去尾分隔符后计算哈希，确保 `D:\Repo` 与 `d:/Repo/` 映射到同一工作区桶。

#### 4.2.3 自动探测规则（`detector.mjs`）
仅扫描工作区根目录及最多 1 层常见子目录（`apps/*`、`packages/*`、`src/*`、`frontend`、`backend`、`web`、`client`、`server`，跳过 `node_modules`、`.git`、`dist`、`bin`、`obj`、`.claude`、`.tmp`，单次扫描上限 40 个候选目录，纯只读，总耗时控制在 `< 50ms`）：

1. **Node / 前端项目（`package.json`）**：
   - 根据锁文件自动识别包管理器：`pnpm-lock.yaml` → `pnpm`、`bun.lockb`/`bun.lock` → `bun`、`yarn.lock` → `yarn`、否则 `npm`；
   - 识别 `scripts` 中的 `dev`、`start`、`serve`、`preview`（按优先级排序）；
   - 推断默认端口（Vite `5173`、Next/CRA `3000`、Nuxt `3000`、Astro `4321`、Angular `4200`、Webpack `8080`、或从脚本参数 `--port N` / `-p N` 提取）。
2. **.NET 项目（`*.csproj` + `Properties/launchSettings.json`）**：
   - 解析 `Properties/launchSettings.json` 中 `commandName === "Project"` 的首个或各有效 profile；
   - 提取 `applicationUrl`（优先取 `http://localhost:<port>`，记录端口号），生成 `runtimeExecutable: "dotnet"`、`runtimeArgs: ["run", "--launch-profile", "<profile>"]`（若含热重载偏好可由用户编辑切换 `watch`）；
   - 若无 `launchSettings.json` 但存在 `Microsoft.NET.Sdk.Web` 的 `.csproj`，生成 `dotnet run` 候选。
3. **Python 项目（`pyproject.toml` / `requirements.txt` / `manage.py`）**：
   - 含 `manage.py` → `python manage.py runserver`（端口 `8000`）；
   - 依赖含 `fastapi` + `uvicorn` 且存在 `main.py` / `app/main.py` → `uvicorn <module>:app --reload`（端口 `8000`）；
   - 依赖含 `flask` → `flask run`（端口 `5000`）。
4. **Docker Compose（`docker-compose.yml` / `compose.yml`）**：
   - 存在时提供一个可选候选：`docker compose up`（标注 `port: null`，`autoPort: false`）。

探测结果标记 `detected: true`，不会自动写入磁盘；用户点击「导入并保存」或直接点「启动」时可一键落盘或临时导入。

---

### 4.3 进程守护、端口策略与日志引擎（`src/modules/dev-servers/supervisor.mjs` & `log-buffer.mjs` & `ports.mjs`）

#### 4.3.1 实例键与状态机
- **唯一实例键**：`instanceKey = `${workspaceKey}::${config.name}``。
- **状态枚举**：`stopped` | `starting` | `running` | `stopping` | `crashed` | `attached`（外部 URL 附着模式）。
- **单实例运行时快照（`ServerRuntimeState`）**：
  ```ts
  interface ServerRuntimeState {
    instanceKey: string;
    workspaceRoot: string;
    workspaceName: string;
    name: string;
    source: 'launch.json' | 'private';
    status: 'stopped' | 'starting' | 'running' | 'stopping' | 'crashed' | 'attached';
    pid: number | null;
    configuredPort: number | null;
    actualPort: number | null;
    url: string;               // 可直接打开的预览 URL（如 http://localhost:5173）
    startedAt: number | null;
    stoppedAt: number | null;
    exitCode: number | null;
    exitSignal: string | null;
    error: string;             // 端口冲突 / 启动失败 / 异常退出摘要
    logSeq: number;            // 单调递增日志序号，供前端/Agent 增量拉取
    stderrCount: number;       // 本次启动周期内 stderr 行数（用于红点提示）
    config: ServerConfig;
  }
  ```

#### 4.3.2 端口可用性、冲突处理与 `autoPort`
1. **端口探测**：通过 `net.createServer()` 分别试绑 `127.0.0.1` 与 `::1`（若系统支持 IPv6）判定端口空闲，避免只测 `127.0.0.1` 漏掉 Vite/Kestrel 监听 `[::1]` 的情况。
2. **启动前端口决策**：
   - 若配置了 `port`：
     - 端口空闲 → 直接使用 `actualPort = port`；
     - 端口已被占用且 `autoPort === true` → 从 `port + 1` 向上最多探测 50 个端口找到首个空闲端口 `actualPort`，并做两项注入：
       1. 环境变量注入 `PORT = String(actualPort)`；
       2. 若 `runtimeArgs` 中显式包含 `--port <old>` / `--port=<old>` / `-p <old>` / `--urls http://localhost:<old>`，同步替换为新端口（不改磁盘原配置）。
     - 端口已被占用且 `autoPort === false` → 拒绝启动，状态保持 `stopped`，返回结构化错误 `PORT_IN_USE`（附带占用端口及可选本机占用进程 PID 提示，UI 提供「直接打开预览」按钮以附着访问）。
3. **就绪判定（Ready Detection）**：
   - 满足以下任一条件即由 `starting` 切入 `running`：
     - 从 `stdout` / `stderr` 正则捕获到本机监听 URL：匹配 `https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d{2,5})(/[^\s'"<>]*)?`（自动将 `0.0.0.0` / `[::]` 归一化为 `localhost` 供浏览器打开）；
     - 或者目标端口 `actualPort` TCP 连接探活成功（每 250ms 探测一次，超时 200ms）。
   - 若在 `readyTimeoutSec` 内未探测到监听端口但进程仍在存活（如非 Web 后台 worker 服务），状态切为 `running`（`url: ""`，提示「进程运行中，未检测到 HTTP 端口」），绝不误杀。
   - 若进程在 `starting` 或 `running` 阶段非人为停止退出：
     - `exitCode === 0` → 状态置为 `stopped`；
     - `exitCode !== 0` 或被异常信号终止 → 状态置为 `crashed`，截取最后一条非空 `stderr`（或 `stdout`）填入 `error`。

#### 4.3.3 安全跨平台启动与进程树清理
- **Windows 启动兼容**：
  - `.cmd` / `.bat` 或无扩展名但 PATH 解析命中 `.cmd`/`.bat` 的工具（典型如 `npm`、`pnpm`、`yarn`、`npx`）：使用 `resolveExecutable()` 定位真实文件；若为 `.cmd/.bat`，校验可执行路径与参数无换行/空字符，采用严格的 `cmd.exe` 参数转义规则通过 `spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', escapedLine], { shell: false, windowsVerbatimArguments: true, windowsHide: true, cwd, env })` 启动；
  - 其他原生二进制（`node.exe`、`dotnet.exe`、`python.exe`、`docker.exe` 等）：直接 `spawn(executable, args, { shell: false, windowsHide: true, cwd, env })`。
- **POSIX 启动**：`spawn(executable, args, { shell: false, detached: true, cwd, env })`（`detached: true` 创建独立进程组 PGID，便于整组终止）。
- **彻底终止进程树（防僵尸端口）**：
  - **Windows**：先向子进程尝试温和停止（`taskkill /PID <pid> /T`），等待最多 3000ms；若进程仍存活，执行 `taskkill /PID <pid> /T /F` 强制回收整棵进程树；
  - **POSIX**：先 `process.kill(-pid, 'SIGTERM')`，等待最多 3000ms；仍存活则 `process.kill(-pid, 'SIGKILL')`；
  - 每次 `stop` 结束前再复检 `actualPort` 释放，并带并发操作互斥锁（同一 `instanceKey` 串行化 `start / stop / restart`，防止连点造成双进程竞争）。

#### 4.3.4 日志环形缓冲区（`log-buffer.mjs`）
- 按 `maxLogLines`（默认 `1000`）维护单调递增 `seq` 的环形数组，每条记录结构：
  `{ seq: number, ts: number, stream: 'stdout' | 'stderr' | 'system', text: string }`；
- 行切分兼容 `\r\n` / `\n` / 进度条 `\r` 覆盖，单行上限 4096 字符（超长截断并标 `…[truncated]`，防内存膨胀）；
- 提供 ANSI 转义序列清洗函数（供 Agent 读纯文本日志）与轻量安全 HTML/样式片段转换（供前端日志视图着色，严禁 `innerHTML` 直接拼原始输出）；
- 查询接口支持 `{ sinceSeq, tail, stream: 'all' | 'stdout' | 'stderr', grep }`。

---

### 4.4 CDP 桥接、自动开启与 Powertools 防撞车（`src/sidecar/cdp-bridge.mjs`、`cdp-launcher.mjs`、`relaunch-worker.mjs`）

#### 4.4.1 被动优先的 CDP 连接链路
1. **端口文件发现**：兼容环境变量 `ANTIGRAVITY_CDP_PORT_FILE`、`AGY_BROWSER_ACTIVE_PORT_FILE`、`ANTIGRAVITY_USER_DATA_DIR`，默认路径：
   - Windows：`%APPDATA%\Antigravity\DevToolsActivePort`
   - macOS：`~/Library/Application Support/Antigravity/DevToolsActivePort`
   - Linux：`${XDG_CONFIG_HOME:-~/.config}/Antigravity/DevToolsActivePort`
   - WSL2：解析宿主机 `%APPDATA%\Antigravity\DevToolsActivePort` 并支持 NAT/Mirrored 跨主机桥接（参考 Powertools `wsl.mjs` 思路）。
2. **连接与保活**：
   - 每 3.5 秒轮询一次：读取端口 → `GET http://127.0.0.1:<port>/json/list` → 过滤 Antigravity Hub 窗口（`type === 'page'` 且 `https://127.0.0.1|localhost|[::1]` 且匹配标题/路由特征，再用轻量 `Runtime.evaluate` 确认 `Antigravity/` 或 `createFileRoute`）；
   - 对每个匹配的 Hub 页面建立 WebSocket CDP 连接：
     - `Runtime.enable` + `Runtime.addBinding({ name: '__tiangongHost' })`；
     - `Page.enable` + `Page.addScriptToEvaluateOnNewDocument({ source })` + 立即 `Runtime.evaluate({ expression: source })`；
   - **只要端口连接成功**：标记 `everConnectedDebugPort = true`，记录就绪状态，**完全不碰快捷方式、不弹窗、不重启**。
3. **服务端主动推送（事件驱动 + 低开销）**：
   - 当某服务状态变化或产生新日志（按 150ms 节流合并批次）时，Sidecar 通过 `Runtime.evaluate` 调用 `globalThis.__tiangongReceive?.({ type: 'event', ... })` 主动推送给已连接的 Hub 窗口，避免前端高频轮询。

#### 4.4.2 未启用 CDP 时的自动开启与重启策略（对齐 Powertools）
仅当 `settings.modules.devServers.autoEnableCdp === true`、非 SSH 远端环境、且连续 `missingPortPolls >= 2`（约 7 秒宽限期防刚启动误判）仍无法连接调试端口时触发：

1. **防撞车协调（与 `agy-powertools` 和平共存）**：
   - 检查 `~/.gemini/antigravity/plugin_data/agy-powertools/relaunch-state.json`（只读，不存在则跳过）：若 Powertools 在最近 120 秒内已记录 `lastPromptAt` / `lastRelaunchAt` / `lastAutoRelaunchAt`，或同一 `ANTIGRAVITY_LS_ADDRESS` 已被 Powertools 弹窗处理，则天工**让权跳过弹窗与自动重启**，仅在设置面板展示状态；
   - 同时检查天工自身的 `${PLUGIN_DATA}/cdp-launcher-state.json`：保证同一 `ANTIGRAVITY_LS_ADDRESS` 会话至多提示/尝试 1 次，且满足冷却期（弹窗冷却 24h、自动重启冷却 120s、连续自动重启上限 2 次熔断、24h 杀软拦截熔断）。
2. **持久化修补启动入口（一次生效，后续冷启动自动带 CDP）**：
   - **Windows**：纯 Node 零分配字节预扫桌面 / 开始菜单 / 任务栏固定目录 `.lnk` 文件；仅对指向 `Antigravity.exe` 且缺少 `--remote-debugging-port` 的快捷方式调用单次 PowerShell COM（`WScript.Shell`）追加 `--remote-debugging-port=0`（严格保留原有参数）；
   - **Linux**：修补 `~/.local/share/applications/antigravity.desktop`（必要时从 `/usr/share/applications/` 复制到用户目录），仅向 `Exec=` 行注入 `--remote-debugging-port=0`；
   - **记录与一键还原**：全部修补记录写入 `${PLUGIN_DATA}/cdp-launcher-state.json`，天工设置页提供「还原启动快捷方式」按钮。
3. **当前窗口即时激活引导**：
   - **Windows / WSL2**：不强杀用户正在使用的客户端；弹出一次性非阻塞确认框（同会话去重 + 冷却 + 刚安装 5 分钟宽限期），提示「天工需要启用调试端口以在概览面板显示服务器管理，是否现在重启 Antigravity？（当前对话记录会自动保留）」，用户点确定后触发重启；若点取消或未弹窗，用户随时可在天工设置页点击「一键带调试端口重启」或复制手动启动命令；
   - **macOS**：过滤 `Antigravity Helper.app` 与 `Contents/Frameworks` 定位主 `.app`，支持冷启动自动带 `--args --remote-debugging-port=0` 重启（带连续 2 次熔断与 120s 冷却，可在设置页关闭）；
   - **Windows 静态纯 Node 重启器（抗杀软误报 + Job Object 逃逸）**：
     - 随包下发静态文件 `sidecars/native-bridge/relaunch-antigravity.cmd` 与 `dist/relaunch-worker.mjs`（绝不动态生成 `.ps1` / `.lnk` / `-EncodedCommand`）；
     - 写入有时效校验（60 秒 TTL + 随机 nonce + 目标可执行名白名单）的 `${PLUGIN_DATA}/relaunch-job.json`；
     - 通过 `explorer.exe <relaunch-antigravity.cmd>` 脱离 Antigravity 的 Windows Job Object（防止主进程关闭时连带杀死重启器），非标准目录回退 `ELECTRON_RUN_AS_NODE=1` detached spawn；
     - 重启器立即写入 ACK 文件（Sidecar 2.5 秒内收不到 ACK 则判定被拦截并熔断，在设置面板提示手动命令），温和关闭旧 `Antigravity.exe` 进程树并拉起带 `--remote-debugging-port=0` 的新实例。

---

### 4.5 会话概览面板原生注入 UI（`src/sidecar/overview-client.js`）

#### 4.5.1 零混淆依赖的上下文识别与 DOM 挂载
- **不依赖任何 `/main.js` 混淆变量名**：
  1. **会话 ID**：解析 `location.pathname` 的 `/^\/c\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})/`，监听 `popstate`、`history.pushState/replaceState` 钩子与轻量 `MutationObserver`；
  2. **工作区 URI 解析（双源兜底）**：
     - 主通道：从页面根节点读取 `__reactFiber$`，沿 Fiber 链找到带 `store.getState` 的 Redux Provider（标准 Redux 公开方法名，非混淆名），读取 `store.getState()?.trajectorySummaries?.summaries?.[conversationId]` 的 `trajectoryMetadata.workspaces[0].workspaceFolderAbsoluteUri`（依次兜底 `gitRootAbsoluteUri` / `absoluteUri` / `cwdUri`）；
     - 兜底通道：将 `conversationId` 传给 Sidecar，必要时由 Sidecar 补查本地只读数据库或缓存映射；
  3. **SSH 远端窗口识别**：检测 `globalThis.sshRemote?.kind === 'ssh'` 或 `document.title` 含 `(SSH: ...)` / `[SSH: ...]`，命中时渲染只读提示态，禁止本机执行远端路径命令。
- **DOM 挂载与清理**：
  - 监听 `[data-testid="overview-panel"]` 出现与切换，在其内部挂载 `<section data-tiangong-root="dev-servers" data-testid="tg-dev-servers-panel" class="tg-srv-sec">`（若同时存在 `agy-powertools` 的 `[data-agy-powertools-root="overview-quota"]`，自然顺序排在概览区块流末尾，绝不覆盖或挪动 Powertools 节点）；
  - 使用纯原生 DOM API 构建元素（不耦合宿主 React 版本，零 React Fiber 报错风险），并严格以 `textContent` 插入所有动态文本防止 XSS；
  - 注入独立 `<style data-tiangong-style="dev-servers">`，全部颜色与圆角绑定 Antigravity 宿主 CSS 变量（`--foreground`、`--muted-foreground`、`--secondary`、`--border`、`--background`、`--primary`、`--warning`、`--error`、`--success`、`--font-mono`），自动无缝适配浅色/深色主题与自定义字重；
  - 暴露 `globalThis.__tiangongNative.dispose()`：断开所有观察者、还原 history 包装、移除挂载节点与样式标签、清理待决 RPC Promise，确保热重载或关闭开关零残留。

#### 4.5.2 概览面板视觉结构与交互细节
1. **可折叠标题栏**（视觉与 Powertools 概览区块对齐）：
   - 左侧标题「服务器」+ 状态徽标（运行中时显示 `运行数/总数` 并着主题强调色；存在崩溃服务时着错误色；无服务时显示 `0`）+ 右侧折叠箭头；
   - 折叠状态持久化在 `localStorage['tiangong:ov:servers-open']`（默认展开）。
2. **顶部快捷工具条（展开后可见）**：
   - `全部启动` / `全部停止`（按当前状态动态启用）、`+ 添加`、`探测`（当有未导入候选时显示角标数字）、`打开配置`（调用系统关联编辑器打开 `.claude/launch.json`）。
3. **当前工作区服务列表**：
   - 每行紧凑排布：`[状态呼吸灯] 服务名 [来源微标] [:端口 ↗] [复制URL] [启/停] [重启] [日志] [编辑]`；
   - 状态灯配色：`running` / `attached` 绿点、`starting` / `stopping` 琥珀脉冲、`crashed` 红点、`stopped` 灰点；
   - 存在 `error` 时行下方显示单行截断错误提示（悬停看全文），并突出「日志」按钮；
   - 空态（无配置且已探测到候选）：直接列出探测到的候选服务卡片，支持「一键导入并启动」或「仅导入」。
4. **内嵌实时日志抽屉 + 宽浮窗切换**：
   - 点击某服务「日志」图标，在其下方就地展开紧凑日志区（`max-height: 220px`，等宽字体、自动吸附底部）；
   - 工具条：`全部 / 仅错误` 筛选、关键词过滤输入、`放大浮窗`（在页面右下/居中弹出可拖拽或固定大视口日志抽屉，方便看长堆栈）、`清空`、`复制日志`（一键复制纯文本供粘贴排错）。
5. **可视化增删改表单（抽屉/浮层）**：
   - 字段：名称、运行方式（命令启动 / 外部 URL 附着）、可执行文件、参数（空格/逐行解析）、工作目录（相对工作区）、端口、`autoPort` 开关、环境变量（`KEY=VALUE` 多行）、保存目标（`.claude/launch.json` 共享 / 本机私密配置）；
   - 提交后校验并落盘，支持删除配置项（若运行中先自动停止再删除）。
6. **其他工作区运行中服务（底部可折叠次级区）**：
   - 受 `showOtherWorkspaces` 控制，仅当存在其他工作区正在运行的服务时显示；展示 `[工作区名] 服务名 :端口 [打开] [停止]`，彻底解决跨项目切换后忘关旧服务占端口的问题。

---

### 4.6 Agent MCP 协同工具与规则引导（`src/mcp/server.mjs` & `rules/AGENTS.md`）

#### 4.6.1 新增 5 个模型可见工具（对标 Claude Code Preview / Dev Server）
为控制每轮上下文工具定义成本，精简收敛为 5 个高内聚原子工具，且均受 `settings.modules.devServers.agentToolsEnabled` 实时门控：

| 工具名 | 核心入参（Zod 严格校验） | 返回结构（`structuredContent` + 简明中文文本摘要） |
| :--- | :--- | :--- |
| `dev_server_list` | `{ workspaceRoot: string, includeDetected?: boolean }` | `{ workspaceRoot, sidecarReady, servers: ServerRuntimeState[], detected: DetectedServer[], otherRunning: ServerRuntimeState[] }` |
| `dev_server_configure` | `{ workspaceRoot: string, action?: 'upsert' \| 'delete', target?: 'launch.json' \| 'private', config?: ServerConfigInput, name?: string }` | `{ saved, targetPath, source, config, servers }`（仅校验并落盘配置，不自动启动） |
| `dev_server_start` | `{ workspaceRoot: string, name: string, restart?: boolean, waitForReady?: boolean, timeoutSec?: number }` | `{ server: ServerRuntimeState, ready: boolean, url: string, recentLogs: LogLine[] }`（已运行且 `restart !== true` 时幂等返回当前实例；`waitForReady` 默认 `true`） |
| `dev_server_stop` | `{ workspaceRoot: string, name?: string, all?: boolean }` | `{ stopped: string[], servers: ServerRuntimeState[] }` |
| `dev_server_logs` | `{ workspaceRoot: string, name: string, tail?: number (1..500, 默认 80), sinceSeq?: number, stream?: 'all' \| 'stdout' \| 'stderr', grep?: string }` | `{ name, status, actualPort, url, nextSeq, totalBuffered, lines: LogLine[] }` |

#### 4.6.2 新增 3 个 App 私有工具（`visibility: ['app']`，仅供天工设置面板调用）
- `tg_dev_servers_status`：读取 Sidecar 进程健康度、CDP 挂载窗口数、快捷方式状态、以及跨工作区全部运行中服务总览；
- `tg_dev_servers_action`：供设置面板兜底操作服务（`start / stop / restart / stopAll / logs / openUrl`）；
- `tg_dev_servers_cdp_action`：供设置面板触发 CDP 运维操作（`patchLaunchers / restoreLaunchers / relaunchWithCdp / getManualCommand`）。

同时扩展 `open_tiangong` 的 `tab` 入参枚举为 `z.enum(['quota-guard', 'dev-servers', 'events']).optional()`。

#### 4.6.3 `rules/AGENTS.md` 协同引导补充
在 `rules/AGENTS.md` 末尾新增简短一节（无 YAML frontmatter，无硬编码模型 ID）：
- 需要启动、重启本地开发服务器或查看本地服务运行日志以验证代码改动时，优先使用天工 `dev_server_list` / `dev_server_configure` / `dev_server_start` / `dev_server_logs` / `dev_server_stop` 工具，而非直接通过后台终端命令另起无托管进程；
- 若项目尚未存在 `.claude/launch.json`，可先调用 `dev_server_list(includeDetected: true)` 查看自动探测候选或与用户确认后通过 `dev_server_configure` 写入配置，再调用 `dev_server_start`，确保启停状态与实时日志同步展示在会话概览面板。

---

### 4.7 天工 MCP App 设置面板扩展（`src/ui/index.html`、`app.ts`、`styles.css`）

激活 [`src/ui/index.html`](../../../src/ui/index.html#L19-L22) 顶栏预留的 `.module-nav` 与页签栏：
- **页签扩展**：`额度守卫` | `服务器管理`（带当前运行数徽标） | `拦截日志`；
- **「服务器管理」页签内容**（复用现有卡片栅格与原生 switch 风格，严格遵守单文件自包含 CSP）：
  1. **模块横幅**：启用本模块总开关；
  2. **卡片 1 · 概览面板与 CDP 连接状态**：
     - 展示 Sidecar 状态（运行中 / 未启动 + PID/版本）、CDP 挂载状态（已连接 N 个窗口 / 未检测到调试端口）；
     - 未连接 CDP 时给出清晰操作条：「修补启动快捷方式」、「立即带调试端口重启」、「复制手动启动命令」、「还原快捷方式」；
     - 开关：概览面板挂载开关、未启用 CDP 自动修补/引导开关、概览显示其他工作区服务开关。
  3. **卡片 2 · 运行与 Agent 协同策略**：
     - 开关：允许 Agent 调用 `dev_server_*` 联动工具、自动探测项目候选服务、客户端退出时自动清理托管服务；
     - 数值配置：单服务日志缓冲行数（`100..5000`）、启动等待就绪超时秒数（`5..120`）。
  4. **卡片 3 · 跨工作区运行中服务总览（兜底管理表）**：
     - 列出所有工作区下正在运行或崩溃的服务，支持直接查看日志、打开预览、重启、停止或全部停止（即使未开启 CDP 也能完整操作）。

---

## 5. 打包、安装与热更新演进方案

1. **构建产物（`scripts/build.mjs`）**：
   - 新增打包目标 `dist/sidecar.mjs`（入口 `src/sidecar/main.mjs`，`platform: 'node'`, `format: 'esm'`, `target: 'node22'`, `external: ['node:*']`，注入 `__TIANGONG_VERSION__` 与内联预构建的 `overview-client` 字符串或打包同源模块）；
   - 新增打包目标 `dist/relaunch-worker.mjs`（入口 `src/sidecar/relaunch-worker.mjs`，零外部依赖纯 Node 静态脚本）；
   - 新增无 BOM 校验清单项：`sidecars/native-bridge/sidecar.json`。
2. **Sidecar 声明目录**：
   - `sidecars/native-bridge/sidecar.json`：`command: "node"`, `args: ["main.mjs"]`, `restart_policy: "always"`, `has_web_ui: false`, `env: { "NODE_USE_ENV_PROXY": "0" }`；
   - `sidecars/native-bridge/main.mjs`：极简薄入口 `import '../../dist/sidecar.mjs';`；
   - `sidecars/native-bridge/relaunch-antigravity.cmd`：静态纯批处理桥接脚本，仅调用 `node.exe`（依次兜底 `agy-node` / `ELECTRON_RUN_AS_NODE=1 Antigravity.exe`）运行 `../../dist/relaunch-worker.mjs`。
3. **发布白名单与安装脚本**：
   - `src/core/release-package.mjs`：
     - `ALLOWED_SUBDIRS` 新增 `'sidecars'`；
     - `ALLOWED_SUBDIR_EXTS` 新增 `'.cmd'`；
     - `DEPLOY_FILES` 与 `REQUIRED_CORE_FILES` 纳入 `sidecars/native-bridge/sidecar.json`、`sidecars/native-bridge/main.mjs`、`sidecars/native-bridge/relaunch-antigravity.cmd`、`dist/sidecar.mjs`、`dist/relaunch-worker.mjs`；
   - `scripts/install.ps1`（保持 UTF-8 带 BOM）：同步创建 `sidecars\native-bridge` 目录并复制上述全部产物；安装完成后若检测到旧 Sidecar 正在运行且无活跃开发服务，友好通知停止旧 Sidecar 以便重新拉起；
   - **老版本升级提示**：因 `v0.4.1` 热更新白名单尚未包含 `sidecars`，`v0.5.0` 的 `CHANGELOG.md` 与安装说明须写明从 `v0.4.x` 升至 `v0.5.0` 需执行一次覆盖安装（或 ZIP 解压覆盖），自 `v0.5.0` 起全面支持包含 Sidecar 在内的静默热更新。

---

## 6. 验收标准总览

| 验收维度 | 客观机检 / 实机标准 |
| :--- | :--- |
| 单元测试全绿 | `npm run build && npm test` 零失败；覆盖配置解析与越界拦截、4 类项目自动探测、进程树启停/重启、`autoPort` 顺延与冲突检测、日志 URL 提取与环形截断、本地环回控制面鉴权 fail-closed、CDP 快捷方式预扫与防撞车判断、MCP 全部工具（含 `agentToolsEnabled` 开关门控）、新打包白名单与回滚 |
| 仓库合规门禁 | `.ps1` 带 UTF-8 BOM、全部 JSON 无 BOM、`dist/app.html` 零外链/零内联事件、`plugin.json` 键白名单与版本一致、`rules/AGENTS.md` 无 frontmatter 无硬编码模型、全仓库无本机路径或隐私信息 |
| 本地实机验收 | 运行 `npm run install:plugin` 部署至本地插件目录并重启/刷新 Antigravity：<br>1. 已装 `agy-powertools` 场景下零弹窗、零快捷方式改写、概览面板与 Powertools 的「任务进度 / 当前额度」和平共存；<br>2. 切换不同工作区会话，概览面板自动切换对应服务列表，支持探测导入、启停、重启、自动识别端口打开浏览器、就地/浮窗看日志；<br>3. 对话中由 Agent 调 `dev_server_start` 启动服务后，概览面板实时点亮绿灯与端口，人类点击停止后 Agent 调 `dev_server_list` 立即同步为 `stopped`；<br>4. 停止服务与关闭客户端后，Windows 端口占用进程数为 0（无僵尸子进程残留） |
