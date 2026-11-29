# 天工（TianGong）会话概览面板 · 本地开发服务器管理 实施计划

> **给执行代理的说明**：请按任务顺序或按下方波次（文件所有权严格互斥）推进实现。若在多代理或 `/swarm` 会话中执行，严格遵循「Wave 0 冻结契约 → Wave 1 / Wave 2 并行实施 → 独立审改闭环 → Wave 3 构建打包与实机验收」。每个任务均带精确接口签名、失败测试样例与机检命令，执行前须通读对应设计规格文档。

**Goal:** 为天工（TianGong）插件新增独立 Sidecar 底座（`sidecars/native-bridge/`）与「本地开发服务器管理」模块，在 Antigravity 会话右侧概览面板挂载原生风格可折叠服务器区块、支持完整 CDP 自动检测/开启（兼容且零依赖 `agy-powertools`）、原生互通 `.claude/launch.json`、并在天工设置面板与 Agent MCP 工具间共享同一套托管进程树与实时日志。

**Architecture:** 新增常驻 Sidecar 进程集中托管开发服务器进程树、双栈端口/URL 探测、日志环形缓冲、CDP 桥接与本地环回控制 API（`127.0.0.1` + Bearer Token）。渲染进程侧仅通过稳定锚点 `[data-testid="overview-panel"]` + 原生 DOM + 宿主 CSS 变量渲染（零混淆符号依赖）；天工 MCP Server 仅作为无状态控制客户端暴露 5 个模型可见工具（`dev_server_*`）与 3 个设置面板私有工具（`tg_dev_servers_*`）。

**Tech Stack:** Node.js `>= 22.13`（`node:http`, `node:net`, `node:child_process`, `node:crypto`, `node:fs`, `node:test`, `WebSocket`）、TypeScript（`src/ui/app.ts`）、`esbuild`、`@modelcontextprotocol/sdk`、`@modelcontextprotocol/ext-apps`、`zod`。

**Spec:** [docs/superpowers/specs/2026-11-29-dev-server-manager-design.md](../specs/2026-11-29-dev-server-manager-design.md)

## Global Constraints

1. **编码与风格**：所有 `.mjs/.js/.ts/.css/.html/.md/.json` 均为 UTF-8 无 BOM；`scripts/install.ps1` 保持 UTF-8 带 BOM；注释、日志、界面文案、文档一律简体中文、不用 emoji。
2. **仓库脱敏**：源码、注释、测试、文档与提交信息严禁出现任何个人隐私信息或本机绝对路径。
3. **零新增第三方运行时依赖**：`src/modules/dev-servers/*`、`src/sidecar/*`、`src/core/sidecar-client.mjs` 仅可使用 `node:*` 内置模块，不修改 `package.json` 的 `dependencies`。
4. **命令与路径安全**：严禁对用户/配置命令使用 `shell: true`；`cwd` 必须经 `realpath` / 边界校验严格位于 `workspaceRoot` 内；Agent 工具禁止执行未配置命令；本地环回控制面强制绑定 `127.0.0.1` 且 Bearer Token 使用 `crypto.timingSafeEqual` fail-closed 鉴权。
5. **与 `agy-powertools` 命名空间隔离**：CDP 绑定名 `__tiangongHost`、全局对象 `__tiangongNative` / `__tiangongReceive` / `__tiangongBootPending`、DOM 属性 `data-tiangong-root="dev-servers"`、CSS 前缀 `.tg-srv-*`、`localStorage` 键前缀 `tiangong:ov:`。
6. **既有天工门禁零回归**：`npm run build && npm test` 全绿；`dist/app.html` 严格零外链脚本/样式与零内联 `onclick`；`plugin.json` 仅含白名单顶层键；`rules/AGENTS.md` 无 frontmatter 且无硬编码模型 ID。

---

## 文件地图与并行波次规划

| 波次 | 任务 | 独占修改/新增文件（波次内零重叠） | 推荐角色 |
| :--- | :--- | :--- | :--- |
| Wave 0（冻结契约） | Task 1 | `src/core/settings.mjs`, `src/core/sidecar-client.mjs`, `src/core/release-package.mjs`, `test/core.test.mjs`, `test/updater.test.mjs` | L1 / Coordinator |
| Wave 1（并行切片 A） | Task 2 | `src/modules/dev-servers/config.mjs`, `src/modules/dev-servers/detector.mjs`, `test/dev-servers-config.test.mjs` | L2 |
| Wave 1（并行切片 B） | Task 3 | `src/modules/dev-servers/log-buffer.mjs`, `src/modules/dev-servers/ports.mjs`, `src/modules/dev-servers/supervisor.mjs`, `test/dev-servers-supervisor.test.mjs` | L2 |
| Wave 1（并行切片 C） | Task 4 | `src/sidecar/paths.mjs`, `src/sidecar/cdp-launcher.mjs`, `src/sidecar/relaunch-worker.mjs`, `sidecars/native-bridge/relaunch-antigravity.cmd`, `test/cdp-launcher.test.mjs` | L2 |
| Wave 2（并行切片 A） | Task 5 | `src/sidecar/control-server.mjs`, `src/sidecar/cdp-bridge.mjs`, `src/sidecar/overview-client.js`, `src/sidecar/main.mjs`, `sidecars/native-bridge/sidecar.json`, `sidecars/native-bridge/main.mjs`, `test/sidecar-bridge.test.mjs` | L1 / L2 |
| Wave 2（并行切片 B） | Task 6 | `src/mcp/server.mjs`, `src/core/updater.mjs`, `rules/AGENTS.md`, `test/mcp-and-bundle.test.mjs` | L2 |
| Wave 2（并行切片 C） | Task 7 | `src/ui/index.html`, `src/ui/app.ts`, `src/ui/styles.css` | L2 |
| Wave 3（集成收尾） | Task 8 | `scripts/build.mjs`, `scripts/install.ps1`, `package.json`, `plugin.json`, `README.md`, `CHANGELOG.md` | L1 / Coordinator |

> 注意：Task 6 修改 `test/mcp-and-bundle.test.mjs` 涉及 `dist/mcp-server.mjs` 与 `dist/app.html`，因此 Task 6 在单切片测试时可直接单测 `createTianGongMcpServer`，全量 `dist/` 回归与打包测试在 Wave 2 合流并执行 Task 8 更新 `scripts/build.mjs` 后统一跑绿。

---

## Wave 0：前置共享契约与底座冻结

### Task 1: 冻结 `devServers` 配置 Schema、Sidecar 控制客户端与发布白名单

**Files:**
- Modify: `src/core/settings.mjs:17-73`, `src/core/settings.mjs:133-219`
- Create: `src/core/sidecar-client.mjs`
- Modify: `src/core/release-package.mjs:19-69`
- Modify: `test/core.test.mjs`, `test/updater.test.mjs`

**Interfaces:**
- Consumes: `src/core/atomic-fs.mjs`（`atomicWriteFileSync`, `isPidAlive`, `readFileSyncWithRetry`）
- Produces:
  - `src/core/settings.mjs`: `DEFAULT_SETTINGS.modules.devServers` 与 `sanitizeSettings(raw)` 的完整边界消毒（`maxLogLines: 100..5000`, `readyTimeoutSec: 5..120`，全部布尔项默认 `true`）。
  - `src/core/sidecar-client.mjs`:
    - `getRuntimeDir(dataDir?: string): string`（返回 `${PLUGIN_DATA}/runtime`）
    - `pruneStaleRuntimeRecords(runtimeDir: string, options?: { currentPid?: number, isAlive?: (pid: number) => boolean }): string[]`
    - `listLiveRuntimeRecords(dataDir?: string, options?: { isAlive?: (pid: number) => boolean }): Array<{ id: 'tiangong-bridge', pid: number, version: string, port: number, token: string, startedAt: number, file: string }>`
    - `requestSidecar(path: string, options?: { method?: string, body?: unknown, dataDir?: string, timeoutMs?: number, fetcher?: typeof fetch }): Promise<{ ok: boolean, status: number, data?: any, error?: string, code?: string }>`（Sidecar 未运行时返回 `{ ok: false, status: 0, code: 'SIDECAR_UNAVAILABLE', error: '天工 Sidecar 尚未运行，请重启 Antigravity 以激活服务器管理底座。' }`）
    - `stopSidecarInstances(dataDir?: string, options?: { onlyIfIdle?: boolean, fetcher?: typeof fetch }): Promise<{ stopped: number, skippedBusy: number }>`
  - `src/core/release-package.mjs`:
    - `ALLOWED_SUBDIRS` 包含 `'sidecars'`，`ALLOWED_SUBDIR_EXTS` 包含 `'.cmd'`；
    - `DEPLOY_FILES` 与 `REQUIRED_CORE_FILES` 扩展清单在 `scripts/build.mjs` 补齐新产物前先通过 `isSafePackagePath` 放行，Task 8 再正式把 5 个新文件加入 `DEPLOY_FILES` / `REQUIRED_CORE_FILES`（确保 Task 1 提交时现有 `npm test` 100% 保持绿灯！）。

- [ ] **Step 1: 编写失败测试**

在 `test/core.test.mjs` 追加 `devServers` 配置消毒与 `sidecar-client` 单元测试；在 `test/updater.test.mjs` 追加 `isSafePackagePath('sidecars/native-bridge/sidecar.json')` 与 `.cmd` 白名单测试：

```js
// test/core.test.mjs 追加片段
import { pruneStaleRuntimeRecords, listLiveRuntimeRecords, requestSidecar } from '../src/core/sidecar-client.mjs';

test('settings: devServers 默认值补齐与数值边界消毒', () => {
  const sanitized = sanitizeSettings({
    modules: {
      devServers: {
        enabled: false,
        maxLogLines: 999999,
        readyTimeoutSec: 1,
        autoEnableCdp: 'invalid'
      }
    }
  });
  assert.equal(sanitized.modules.devServers.enabled, false);
  assert.equal(sanitized.modules.devServers.maxLogLines, 5000);
  assert.equal(sanitized.modules.devServers.readyTimeoutSec, 5);
  assert.equal(sanitized.modules.devServers.autoEnableCdp, true);
  assert.equal(sanitized.modules.devServers.overviewPanelEnabled, true);
  assert.equal(sanitized.modules.devServers.agentToolsEnabled, true);
  assert.equal(sanitized.modules.devServers.stopOnHostExit, true);
});

test('sidecar-client: 过期 PID 自动清理与离线态 Fail-Open 返回 SIDECAR_UNAVAILABLE', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-sc-client-'));
  try {
    const rtDir = join(dir, 'runtime');
    mkdirSync(rtDir, { recursive: true });
    writeFileSync(
      join(rtDir, '999999-dead.json'),
      JSON.stringify({ id: 'tiangong-bridge', pid: 999999, version: '0.5.0', port: 45123, token: 'a'.repeat(48), startedAt: 1 }),
      'utf8'
    );
    const removed = pruneStaleRuntimeRecords(rtDir, { isAlive: () => false });
    assert.equal(removed.length, 1);
    assert.equal(listLiveRuntimeRecords(dir, { isAlive: () => false }).length, 0);
    const res = await requestSidecar('/health', { dataDir: dir });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'SIDECAR_UNAVAILABLE');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
```

```js
// test/updater.test.mjs 追加断言
assert.equal(isSafePackagePath('sidecars/native-bridge/sidecar.json'), true);
assert.equal(isSafePackagePath('sidecars/native-bridge/main.mjs'), true);
assert.equal(isSafePackagePath('sidecars/native-bridge/relaunch-antigravity.cmd'), true);
assert.equal(isSafePackagePath('sidecars/native-bridge/evil.exe'), false);
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/core.test.mjs test/updater.test.mjs`
Expected: FAIL（`sidecar-client.mjs` 不存在、`devServers` 字段缺失、`sidecars/` 路径被拒绝）。

- [ ] **Step 3: 实现最小完备代码**

1. 在 `src/core/settings.mjs` 的 `DEFAULT_SETTINGS.modules` 加入规格第 4.1 节定义的 `devServers` 默认对象，并在 `sanitizeSettings` 中对 `modules.devServers` 执行布尔校验与 `clampNumber`（`maxLogLines: 100..5000, integer=true`、`readyTimeoutSec: 5..120, integer=true`）。
2. 新建 `src/core/sidecar-client.mjs`：
   - 仅接受合法记录：`id === 'tiangong-bridge'`、`Number.isInteger(port) && port >= 1 && port <= 65535`、`/^[a-f0-9]{48}$/.test(token)`；
   - 按 `startedAt` 降序遍历存活记录，发 `http://127.0.0.1:${port}${path}`（附 `Authorization: Bearer ${token}` 与 `AbortSignal.timeout(timeoutMs)`）；遇 `ECONNREFUSED` 自动尝试下一条，全部不可达返回 `SIDECAR_UNAVAILABLE`；
   - `stopSidecarInstances` 支持 `onlyIfIdle: true`（调用 `POST /runtime/stop?onlyIfIdle=1`，若返回 `{ skipped: 'busy' }` 则计入 `skippedBusy` 且不强杀）。
3. 在 `src/core/release-package.mjs` 的 `ALLOWED_SUBDIRS` 加入 `'sidecars'`，`ALLOWED_SUBDIR_EXTS` 加入 `'.cmd'`。

- [ ] **Step 4: 运行测试确认通过**

Run: `npm test`
Expected: PASS（既有全部测试 + 新增测试全绿）。

- [ ] **Step 5: 提交基线**

```powershell
git add src/core/settings.mjs src/core/sidecar-client.mjs src/core/release-package.mjs test/core.test.mjs test/updater.test.mjs
git commit -m "冻结 devServers 配置契约、Sidecar 控制客户端与发布路径白名单"
```

---

## Wave 1：后端核心与 CDP 开启底座（3 路文件互斥，可并行）

### Task 2: 服务配置双源读写与多生态项目自动探测

**Files:**
- Create: `src/modules/dev-servers/config.mjs`
- Create: `src/modules/dev-servers/detector.mjs`
- Create: `test/dev-servers-config.test.mjs`

**Interfaces:**
- Consumes: `src/core/atomic-fs.mjs`（`atomicWriteFileSync`, `readFileSyncWithRetry`, `withFileLockSync`）、`src/core/settings.mjs`（`getPluginDataDir`）
- Produces:
  - `src/modules/dev-servers/config.mjs`:
    - `normalizeWorkspaceRoot(workspaceRoot: string): string`（校验存在且为目录、Windows 盘符归一化、去尾分隔符）
    - `workspaceHash(workspaceRoot: string): string`（`sha256(normalizeWorkspaceRoot(root).toLowerCase()).slice(0, 16)`）
    - `validateServerConfig(input: unknown, workspaceRoot: string): ServerConfig`（严格校验 `name`、`runtimeExecutable`/`url`、`runtimeArgs`、`cwd` 边界不越出 `workspaceRoot`、`port`、`autoPort`、`env`）
    - `loadWorkspaceServerConfigs(workspaceRoot: string, options?: { dataDir?: string }): { workspaceRoot: string, workspaceKey: string, launchJsonPath: string, privatePath: string, configs: Array<ServerConfig & { source: 'launch.json' | 'private', overridesShared?: boolean }> }`
    - `upsertServerConfig(workspaceRoot: string, configInput: unknown, options?: { target?: 'launch.json' | 'private', dataDir?: string }): { targetPath: string, source: 'launch.json' | 'private', config: ServerConfig, configs: Array<...> }`（回写 `.claude/launch.json` 时无损保留原 `version` 与 `autoVerify` 等兼容扩展字段）
    - `deleteServerConfig(workspaceRoot: string, name: string, options?: { target?: 'launch.json' | 'private' | 'auto', dataDir?: string }): { deleted: boolean, source: string, configs: Array<...> }`
  - `src/modules/dev-servers/detector.mjs`:
    - `detectWorkspaceServers(workspaceRoot: string, options?: { existingNames?: Set<string> }): Array<ServerConfig & { detected: true, framework: string, reason: string }>`

- [ ] **Step 1: 编写失败测试（`test/dev-servers-config.test.mjs`）**

覆盖以下关键用例（使用临时目录 `mkdtempSync` 隔离，零真实工作区依赖）：
1. `.claude/launch.json` 解析、保留扩展字段 `autoVerify: true` 与未改动条目回写无损；
2. 本机私密配置叠加与同名覆盖（`overridesShared: true`），以及 `deleteServerConfig` 按来源精确删除；
3. 安全边界拒绝：`cwd: '../../outside'` 越界抛错、符号链接逃逸抛错、`runtimeArgs` 含 `\n` 抛错、`url: 'file:///etc/passwd'` 非 http/https 协议抛错、`env` 非法键名抛错；
4. `detectWorkspaceServers` 对 4 类模拟项目自动探测：
   - 含 `pnpm-lock.yaml` + `package.json`（`vite` 脚本）→ 探测出 `pnpm run dev`，端口 `5173`；
   - 含 `App.csproj` + `Properties/launchSettings.json`（`http://localhost:5088`）→ 探测出 `dotnet run --launch-profile ...`，端口 `5088`；
   - 含 `manage.py` → 探测出 `python manage.py runserver`，端口 `8000`；
   - 含 `docker-compose.yml` → 探测出 `docker compose up`。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/dev-servers-config.test.mjs`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `config.mjs` 与 `detector.mjs`**

关键实现要点：
- `resolveSafeCwd(workspaceRoot, rawCwd)`：先对 `workspaceRoot` 做 `realpathSync`，再 `resolve(realRoot, rawCwd || '.')`；若目标存在也做 `realpathSync`，校验 `relative(realRoot, realTarget)` 不以 `..` 开头且 `!isAbsolute(rel)`；
- `upsertServerConfig` 全程包在 `withFileLockSync(`${targetPath}.lock`, ...)` 内，使用 `atomicWriteFileSync` 写入 UTF-8 无 BOM JSON（2 空格缩进 + 末尾换行）；
- `detector.mjs` 跳过 `node_modules` / `.git` / `dist` / `bin` / `obj` / `.claude` / `.tmp`，最多扫 40 个子目录，任何单文件读取失败静默跳过（Fail-Open），去重已存在的配置名。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/dev-servers-config.test.mjs`
Expected: PASS（全用例通过）。

- [ ] **Step 5: 提交**

```powershell
git add src/modules/dev-servers/config.mjs src/modules/dev-servers/detector.mjs test/dev-servers-config.test.mjs
git commit -m "新增开发服务器双源配置管理与多生态项目自动探测"
```

---

### Task 3: 日志环形缓冲、双栈端口探测与安全进程树守护引擎

**Files:**
- Create: `src/modules/dev-servers/log-buffer.mjs`
- Create: `src/modules/dev-servers/ports.mjs`
- Create: `src/modules/dev-servers/supervisor.mjs`
- Create: `test/dev-servers-supervisor.test.mjs`

**Interfaces:**
- Consumes: `src/modules/dev-servers/config.mjs`（`loadWorkspaceServerConfigs`, `normalizeWorkspaceRoot`, `workspaceHash`）
- Produces:
  - `src/modules/dev-servers/log-buffer.mjs`:
    - `stripAnsi(text: string): string`
    - `extractLocalUrl(line: string): { url: string, port: number } | null`（匹配 `http(s)://localhost|127.0.0.1|0.0.0.0|[::1]|[::]:port`，将 `0.0.0.0` / `[::]` 归一化为 `localhost`）
    - `createLogBuffer(maxLines?: number): { push(stream, chunkText), query({ sinceSeq, tail, stream, grep }), clear(), stats(): { nextSeq, totalBuffered, stderrCount, lastErrorLine } }`
  - `src/modules/dev-servers/ports.mjs`:
    - `isPortFree(port: number): Promise<boolean>`（双栈试绑 `127.0.0.1` + 可选 `::1`）
    - `findFreePort(startPort: number, maxAttempts?: number): Promise<number | null>`
    - `isPortListening(port: number, timeoutMs?: number): Promise<boolean>`（TCP 探活 `127.0.0.1` / `::1`）
    - `rewritePortInArgs(args: string[], oldPort: number, newPort: number): string[]`（支持 `--port N`、`--port=N`、`-p N`、`--urls http://localhost:N`）
    - `buildSafeSpawnSpec(executable: string, args: string[], options?: { platform?: string, env?: NodeJS.ProcessEnv, cwd?: string }): { command: string, args: string[], options: object }`（禁止 `shell: true`；Windows `.cmd/.bat` 走受控转义 + `cmd.exe /d /s /c` + `windowsVerbatimArguments: true`）
    - `killProcessTree(pid: number, options?: { platform?: string, graceMs?: number }): Promise<void>`（Windows `taskkill /PID /T` → 超时 `/F`；POSIX `-pid SIGTERM` → `SIGKILL`）
  - `src/modules/dev-servers/supervisor.mjs`:
    - `createServerSupervisor(options?: { dataDir?: string, getSettings?: () => object, onEvent?: (evt: object) => void })`:
      - `listWorkspace(workspaceRoot: string, options?: { includeDetected?: boolean }): Promise<{ workspaceRoot, workspaceKey, servers, detected, otherRunning }>`
      - `listAllRunning(): ServerRuntimeState[]`
      - `startServer(workspaceRoot: string, name: string, options?: { restart?: boolean, waitForReady?: boolean, timeoutSec?: number }): Promise<{ server, ready, url, recentLogs }>`
      - `stopServer(workspaceRoot: string, name: string): Promise<{ stopped: boolean, server }>`
      - `stopWorkspaceAll(workspaceRoot: string): Promise<{ stopped: string[], servers }>`
      - `stopAll(): Promise<{ stopped: string[] }>`
      - `getLogs(workspaceRoot: string, name: string, query?: { sinceSeq?, tail?, stream?, grep? }): { name, status, actualPort, url, nextSeq, totalBuffered, lines }`
      - `clearLogs(workspaceRoot: string, name: string): { cleared: boolean }`
      - `hasRunningServers(): boolean`

- [ ] **Step 1: 编写失败测试（`test/dev-servers-supervisor.test.mjs`）**

使用 `process.execPath` 跑临时 Node 迷你 HTTP 脚本作为真实受控子进程，覆盖：
1. `log-buffer`: ANSI 清理、`\r\n` 拆分、超过 `maxLines` 环形淘汰、单行 >4096 截断、`sinceSeq` 增量查询、`grep` 与 `stream` 过滤、`extractLocalUrl` 对 `0.0.0.0:5173` / `[::1]:8080` / Kestrel `Now listening on: http://localhost:5000` 归一化；
2. `ports`: `isPortFree` 占坑返回 `false`、`findFreePort` 自动顺延、`rewritePortInArgs` 参数端口替换、`buildSafeSpawnSpec` 拒绝含换行/空字节参数且始终 `shell: false`；
3. `supervisor` 真实进程 E2E：
   - 启动监听随机空闲端口的迷你 HTTP 服务 → `status === 'running'`、`ready === true`、`url === 'http://localhost:<port>'`；
   - 幂等二次 `startServer` 不重复拉起新 PID；`restart: true` 切换为新 PID；
   - `autoPort: true` 在目标端口被占时自动顺延新端口并成功启动；`autoPort: false` 在目标端口被占时返回 `PORT_IN_USE` 而不覆盖占用者；
   - 启动立即 `process.exit(1)` 的故障脚本 → `status === 'crashed'`、`exitCode === 1`、`error` 捕获末行 `stderr`；
   - `stopServer` 终止派生子进程树后端口释放、进程 `isPidAlive === false`；
   - 外部附着模式（仅配置 `url`、无 `runtimeExecutable`）不启进程，探测可达后置 `status === 'attached'`。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/dev-servers-supervisor.test.mjs`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `log-buffer.mjs`、`ports.mjs`、`supervisor.mjs`**

关键并发与边界细节（必须落实）：
- 同一 `instanceKey` 维护串行操作链（`Map<string, Promise>`），防止用户连点重启或 Agent+人类同时启停造成竞态双进程；
- `onEvent` 按 `instanceKey` 对高频日志批次做 150ms 节流合并（状态变更立即发送不节流）；
- Windows 下 `resolveExecutable` 自动按 `PATHEXT` 解析 `npm` → `npm.cmd`、`pnpm` → `pnpm.cmd`，对 `.cmd/.bat` 参数校验禁止 `\r|\n|\0` 并按 `cmd.exe` 元字符安全转义；
- `stopAll()` 并行回收全部托管实例，确保进程退出时不残留僵尸端口。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/dev-servers-supervisor.test.mjs`
Expected: PASS（全部真实子进程生命周期测试通过，且测试 `finally` 确保零孤儿进程残留）。

- [ ] **Step 5: 提交**

```powershell
git add src/modules/dev-servers/log-buffer.mjs src/modules/dev-servers/ports.mjs src/modules/dev-servers/supervisor.mjs test/dev-servers-supervisor.test.mjs
git commit -m "实现开发服务器日志缓冲、双栈端口探测与跨平台进程树守护引擎"
```

---

### Task 4: CDP 端口发现、跨平台快捷方式修补、静态重启器与 Powertools 防撞车

**Files:**
- Create: `src/sidecar/paths.mjs`
- Create: `src/sidecar/cdp-launcher.mjs`
- Create: `src/sidecar/relaunch-worker.mjs`
- Create: `sidecars/native-bridge/relaunch-antigravity.cmd`
- Create: `test/cdp-launcher.test.mjs`

**Interfaces:**
- Consumes: `src/core/atomic-fs.mjs`（`atomicWriteFileSync`, `readFileSyncWithRetry`）
- Produces:
  - `src/sidecar/paths.mjs`:
    - `isWslEnvironment({ platform, env }): boolean`
    - `isRemoteSshEnvironment({ platform, env, wsl }): boolean`
    - `antigravityUserDataDir({ platform, env, home, wsl }): string`
    - `devToolsPortFile(options?): string`
    - `powertoolsRelaunchStatePath({ home }): string`
  - `src/sidecar/cdp-launcher.mjs`:
    - `inspectWindowsShortcutBytes(filePath: string): { isAntigravity: boolean, hasDebugFlag: boolean, hasDefaultDebugFlag: boolean }`（纯 Node 零分配字节扫描，兼容 ASCII 与奇偶偏移 UTF-16LE，规避 Node 24 二进制转码坑）
    - `shouldYieldToPowertools({ home, env, now }): { yield: boolean, reason: string }`（只读 `agy-powertools/relaunch-state.json`：不存在直接不让权；同 `ANTIGRAVITY_LS_ADDRESS` 或 120s 内已活动则让权）
    - `configureLaunchers(options?): { updated: string[], patchedCount: number }`（仅对缺失 `--remote-debugging-port` 的快捷方式/desktop 文件补参 `--remote-debugging-port=0`，记录至 `${PLUGIN_DATA}/cdp-launcher-state.json`）
    - `restoreLaunchers(options?): { restored: string[] }`
    - `manualLaunchCommand(options?): string`
    - `scheduleRelaunchWithDebugPort(options?): { scheduled: boolean, target: string, jobPath?: string, ackPath?: string, nonce?: string, launchMethod?: string }`（Windows 标准目录优先 `explorer.exe <relaunch-antigravity.cmd>` 脱离 Job Object，否则回退 `ELECTRON_RUN_AS_NODE=1` detached spawn；写入 60s TTL + 随机 nonce 的 `relaunch-job.json`）
    - `verifyRelaunchStarted(scheduled, { dataDir, timeoutMs }): Promise<{ ok: boolean, blocked?: boolean, reason?: string }>`（等待 ACK 文件，超时 2.5s 自动写 24h 拦截熔断标记）
    - `maybeActivateCdpOnMissingPort(options?): Promise<{ action: 'yielded' | 'cooldown' | 'prompted' | 'auto-relaunched' | 'patched-only' | 'skipped', reason: string, patched: string[] }>`（汇总：防撞车检查 → 自动修补启动入口 → Windows/WSL2 一次性系统确认弹窗，macOS 连续 2 次熔断冷启动自动重启）
    - `recordDebugPortReady({ dataDir }): void`（重置连续自动重启计数与拦截标记）
  - `src/sidecar/relaunch-worker.mjs`:
    - `validateRelaunchJob(job, options?): { ok: boolean, reason?: string }`（白名单校验目标可执行文件名 `Antigravity.exe` / `Antigravity.app` / `antigravity`、60 秒时效、参数白名单仅允许 `--remote-debugging-port=0` 与 `--wsl-distro=...`、防路径穿越）
    - `runRelaunchJob(jobPath): Promise<void>`（立写 ACK → 温和关闭旧 Antigravity 进程并等待退出 → detached + `stdio: 'ignore'` 拉起新实例 → 清理临时 job 文件）

- [ ] **Step 1: 编写失败测试（`test/cdp-launcher.test.mjs`）**

全程使用内存桩与临时目录（严禁在测试中真实修改本机快捷方式或重启 Antigravity！）：
1. `inspectWindowsShortcutBytes`：构造含 ASCII / UTF-16LE `Antigravity.exe` 字节的临时 `.lnk` 假文件，分别验证无参数 / 已有 `--remote-debugging-port=9222` / 已有 `--remote-debugging-port=0` 的识别结果；
2. `shouldYieldToPowertools`：模拟 Powertools 30 秒前刚弹窗 → 返回 `yield: true`；模拟不存在文件或 10 分钟前记录 → 返回 `yield: false`；
3. Linux `.desktop` 修补与 `restoreLaunchers` 往返无损还原；
4. `validateRelaunchJob`：拒绝过期 job（>60s）、拒绝非 Antigravity 目标（如 `cmd.exe`）、拒绝非法注入参数（如 `--user-data-dir=...; calc`）；
5. `maybeActivateCdpOnMissingPort`：使用 mock `promptFn` / `relaunchFn` 验证同会话只提示一次、macOS 连续 2 次触发熔断、`recordDebugPortReady` 后清零熔断计数。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/cdp-launcher.test.mjs`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `paths.mjs`、`cdp-launcher.mjs`、`relaunch-worker.mjs` 与 `relaunch-antigravity.cmd`**

关键安全要点：
- `sidecars/native-bridge/relaunch-antigravity.cmd` 为纯静态批处理文件，仅依次尝试 `node.exe`、`%APPDATA%\Antigravity\bin\agy-node.exe`、`%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe`（`ELECTRON_RUN_AS_NODE=1`）执行 `%~dp0..\..\dist\relaunch-worker.mjs`；
- Windows 快捷方式修补仅当 `inspectWindowsShortcutBytes` 预检确认 `isAntigravity && !hasDebugFlag` 时才调用一次 PowerShell COM，零多余子进程；
- macOS 路径解析过滤 `Antigravity Helper.app` 与 `Contents/Frameworks`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/cdp-launcher.test.mjs`
Expected: PASS（全用例通过）。

- [ ] **Step 5: 提交**

```powershell
git add src/sidecar/paths.mjs src/sidecar/cdp-launcher.mjs src/sidecar/relaunch-worker.mjs sidecars/native-bridge/relaunch-antigravity.cmd test/cdp-launcher.test.mjs
git commit -m "实现跨平台 CDP 检测启用器、静态重启器与 Powertools 防撞车协调"
```

---

## Wave 2：Sidecar 桥接、概览注入 UI、MCP 工具与设置面板（3 路文件互斥，可并行）

### Task 5: Sidecar 主入口、环回控制 API、CDP 桥接与概览面板零耦合 UI

**Files:**
- Create: `src/sidecar/control-server.mjs`
- Create: `src/sidecar/cdp-bridge.mjs`
- Create: `src/sidecar/overview-client.js`
- Create: `src/sidecar/main.mjs`
- Create: `sidecars/native-bridge/sidecar.json`
- Create: `sidecars/native-bridge/main.mjs`
- Create: `test/sidecar-bridge.test.mjs`

**Interfaces:**
- Consumes:
  - `src/core/settings.mjs`（`loadSettings`, `getPluginDataDir`）
  - `src/core/sidecar-client.mjs`（`getRuntimeDir`, `pruneStaleRuntimeRecords`）
  - `src/modules/dev-servers/config.mjs`（`upsertServerConfig`, `deleteServerConfig`）
  - `src/modules/dev-servers/supervisor.mjs`（`createServerSupervisor`）
  - `src/sidecar/cdp-launcher.mjs`（`configureLaunchers`, `restoreLaunchers`, `manualLaunchCommand`, `scheduleRelaunchWithDebugPort`, `verifyRelaunchStarted`, `maybeActivateCdpOnMissingPort`, `recordDebugPortReady`）
- Produces:
  - **环回控制 HTTP API（`src/sidecar/control-server.mjs`，绑定 `127.0.0.1:0`，全部路由校验 Bearer Token + `timingSafeEqual`，Token 缺失一律 `401`）**：
    - `GET /health` → `{ id: 'tiangong-bridge', version, pid, cdp: { connected, attachedWindows, everConnected, lastError, portFile }, runningCount, settingsEnabled }`
    - `POST /runtime/stop`（支持 `?onlyIfIdle=1`；有运行服务且 `onlyIfIdle=1` 时返回 `200 { ok: true, skipped: 'busy', runningCount }`；否则优雅退出）
    - `POST /servers/list` `{ workspaceRoot, includeDetected }`
    - `POST /servers/all` `{}` → `{ running: ServerRuntimeState[] }`
    - `POST /servers/configure` `{ workspaceRoot, action: 'upsert'|'delete', target, config, name }`
    - `POST /servers/start` `{ workspaceRoot, name, restart, waitForReady, timeoutSec }`
    - `POST /servers/stop` `{ workspaceRoot, name, all }`
    - `POST /servers/logs` `{ workspaceRoot, name, sinceSeq, tail, stream, grep }`
    - `POST /servers/clear-logs` `{ workspaceRoot, name }`
    - `POST /servers/open-url` `{ url }`（仅放行 `http:` / `https:` 且主机为 `localhost` / `127.0.0.1` / `[::1]`，调系统默认浏览器打开）
    - `POST /servers/open-config` `{ workspaceRoot, source }`（调用系统关联应用打开 `.claude/launch.json` 或私密配置文件）
    - `POST /cdp/action` `{ action: 'patchLaunchers' | 'restoreLaunchers' | 'relaunchWithCdp' | 'getManualCommand' }`
    - `POST /settings/reload` `{}`（配置变更后立即同步 CDP 挂载开关）
  - **CDP 双向 RPC 协议（`Runtime.addBinding('__tiangongHost')` → `globalThis.__tiangongReceive`）**：
    - 请求格式：`{ id: string, method: string, params?: object }`
    - 支持方法：`servers.list`、`servers.configure`、`servers.start`、`servers.stop`、`servers.stopAll`、`servers.logs`、`servers.clearLogs`、`servers.openUrl`、`servers.openConfig`、`servers.ping`
    - 主动推送事件：`{ type: 'event', event: 'server-state' | 'server-logs' | 'settings-changed', payload }`
  - `sidecars/native-bridge/sidecar.json`（无 BOM JSON）：
    ```json
    {
      "command": "node",
      "args": ["main.mjs"],
      "env": {
        "NODE_USE_ENV_PROXY": "0"
      },
      "restart_policy": "always",
      "display_name": "天工原生桥接",
      "description": "天工会话概览服务器管理与本地开发服务器守护进程",
      "has_web_ui": false,
      "agent_permissions": {
        "allows_user_interactions": false
      }
    }
    ```

- [ ] **Step 1: 编写失败测试（`test/sidecar-bridge.test.mjs`）**

1. `control-server` 鉴权测试：无 `Authorization` / 错误 Token / 空 Token 一律返回 `401`；合法 Bearer Token 请求 `/health` 返回 `200`；`POST /servers/open-url` 拒绝 `file:///...` 和 `javascript:...` 返回 `400`；`POST /runtime/stop?onlyIfIdle=1` 在存在模拟运行服务时返回 `skipped: 'busy'`；
2. `cdp-bridge` 模拟 CDP 服务器测试：用本地临时 HTTP+WebSocket 桩模拟 `/json/list` 与 CDP 通道，验证自动发现 Hub 页面、下发 `Runtime.addBinding('__tiangongHost')`、注入脚本包含 `data-tiangong-root` 且**不含任何 `agy-powertools` 符号或 `/main.js` 抓取逻辑**、收到前端 binding 消息后路由到 `supervisor` 并回写 `__tiangongReceive`；
3. `overview-client.js` 语法与隔离门禁测试：验证纯原生 DOM 构建、零 `innerHTML` 动态拼接漏洞、全部 CSS 类名均以 `.tg-srv-` 开头、`dispose()` 完整清理挂载节点与样式标签。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/sidecar-bridge.test.mjs`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `control-server.mjs`、`cdp-bridge.mjs`、`overview-client.js`、`main.mjs` 与 `sidecars/native-bridge/*`**

`overview-client.js` 关键实现细节（确保原生质感与稳定性）：
- 版本守卫：`if (globalThis.__tiangongNative?.version === VERSION && globalThis.__tiangongNative?.active) return;`；升级重注入时先调用旧版 `dispose()`；
- 监听 `[data-testid="overview-panel"]` 出现与切换，挂载 `<section data-tiangong-root="dev-servers" data-testid="tg-dev-servers-panel" class="tg-srv-sec">` 到面板末尾（绝不移动或触碰 `[data-agy-powertools-root]` 节点）；
- 上下文解析：从 `location.pathname` 提取 `/c/<id>`；沿页面根元素 `__reactFiber$` 找 `store.getState().trajectorySummaries.summaries[id]` 提取 `workspaceFolderAbsoluteUri`（去 `file:///` 并 `decodeURIComponent` 转为本机路径，Windows 去掉 `/C:/` 前导斜杠）；检测 `sshRemote?.kind === 'ssh'` 或标题 `(SSH: ...)` 时显示只读提示态；
- 完整交互组件（全用 `document.createElement` + `textContent`）：
  - 可折叠标题栏（记忆 `localStorage['tiangong:ov:servers-open']`）+ 运行计数徽标；
  - 顶部工具条（全部启停 / `+ 添加` / 探测角标 / 打开配置）；
  - 服务行（状态呼吸灯 / 服务名 / 来源标签 / `:端口 ↗` 系统浏览器打开 + 复制 URL / 启停 / 重启 / 日志 / 编辑）；
  - 就地展开紧凑日志区（`max-height: 220px`）+ 一键弹出宽浮窗日志查看器（支持 `全部/仅错误`、关键词过滤、清空、一键复制纯文本）；
  - 内置表单浮层（新增/编辑/删除服务，支持选择保存至 `.claude/launch.json` 或本机私密配置）；
  - 底部可折叠「其他工作区运行中服务」区块。
- `main.mjs` 退出钩子：捕获 `SIGINT` / `SIGTERM`，若 `settings.modules.devServers.stopOnHostExit !== false` 则先 `await supervisor.stopAll()`，再释放 CDP 与控制面并删除 `runtime/<pid>-<uuid>.json`。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/sidecar-bridge.test.mjs`
Expected: PASS（全部桥接与控制面测试通过）。

- [ ] **Step 5: 提交**

```powershell
git add src/sidecar/control-server.mjs src/sidecar/cdp-bridge.mjs src/sidecar/overview-client.js src/sidecar/main.mjs sidecars/native-bridge/sidecar.json sidecars/native-bridge/main.mjs test/sidecar-bridge.test.mjs
git commit -m "实现天工 Native Bridge Sidecar、CDP 概览面板注入与本地控制面"
```

---

### Task 6: MCP Server 扩展（5 个 Agent 工具 + 3 个 App 工具）、热更新联动与规则引导

**Files:**
- Modify: `src/mcp/server.mjs:141-449`
- Modify: `src/core/updater.mjs:590-660`
- Modify: `rules/AGENTS.md`
- Modify: `test/mcp-and-bundle.test.mjs`

**Interfaces:**
- Consumes: `src/core/sidecar-client.mjs`（`requestSidecar`, `stopSidecarInstances`）、`src/core/settings.mjs`（`loadSettings`）
- Produces:
  - **模型可见工具（共 6 个：`open_tiangong` + 5 个 `dev_server_*`）**：
    1. `open_tiangong`: `tab: z.enum(['quota-guard', 'dev-servers', 'events']).optional()`
    2. `dev_server_list`: `{ workspaceRoot: z.string().min(1), includeDetected: z.boolean().optional() }`
    3. `dev_server_configure`: `{ workspaceRoot: z.string().min(1), action: z.enum(['upsert', 'delete']).optional(), target: z.enum(['launch.json', 'private']).optional(), name: z.string().optional(), config: z.object({...}).optional() }`
    4. `dev_server_start`: `{ workspaceRoot: z.string().min(1), name: z.string().min(1), restart: z.boolean().optional(), waitForReady: z.boolean().optional(), timeoutSec: z.number().int().min(5).max(120).optional() }`
    5. `dev_server_stop`: `{ workspaceRoot: z.string().min(1), name: z.string().optional(), all: z.boolean().optional() }`
    6. `dev_server_logs`: `{ workspaceRoot: z.string().min(1), name: z.string().min(1), tail: z.number().int().min(1).max(500).optional(), sinceSeq: z.number().int().min(0).optional(), stream: z.enum(['all', 'stdout', 'stderr']).optional(), grep: z.string().optional() }`
  - **App 私有工具（全部严格 `visibility: ['app']`，原 7 个 + 新增 3 个 = 10 个）**：
    - `tg_dev_servers_status`
    - `tg_dev_servers_action`
    - `tg_dev_servers_cdp_action`
  - **门控语义**：任一 `dev_server_*` 被 Agent 调用时，先读取 `loadSettings({ dataDir })`：若 `!settings.enabled || !settings.modules.devServers.enabled || !settings.modules.devServers.agentToolsEnabled`，返回 `{ isError: true, content: [{ type: 'text', text: '天工服务器管理 Agent 协同工具当前未开启，请在天工设置面板中启用。' }], structuredContent: { code: 'AGENT_TOOLS_DISABLED' } }`；且 `tg_save_settings` 保存后异步通知 Sidecar `POST /settings/reload`（Fail-Open 忽略离线）。
  - **热更新联动（`src/core/updater.mjs`）**：`runUpdateInstall` 原子覆盖完成后，调用 `stopSidecarInstances(dataDir, { onlyIfIdle: true })`（Fail-Open）：无运行中开发服务时自动触发 Antigravity 拉起新版 Sidecar；有运行中服务时不中断服务，仅在日志理由中标注。

- [ ] **Step 1: 更新并扩充测试（`test/mcp-and-bundle.test.mjs`）**

调整工具列表断言并新增覆盖用例：
1. 模型可见工具严格为 6 个：`open_tiangong`、`dev_server_list`、`dev_server_configure`、`dev_server_start`、`dev_server_stop`、`dev_server_logs`；
2. App 私有工具严格为 10 个，全部包含 `_meta.ui.visibility = ['app']`，其中含 `tg_dev_servers_status` / `tg_dev_servers_action` / `tg_dev_servers_cdp_action`；
3. 当 `agentToolsEnabled: false` 时调用 `dev_server_start` 返回 `isError: true` 且 `code === 'AGENT_TOOLS_DISABLED'`；
4. 启动临时 mock Sidecar 控制面（挂在 `dataDir/runtime/`），验证 `dev_server_list` / `dev_server_start` / `dev_server_logs` / `tg_dev_servers_status` 全链路转发与响应结构正确；
5. 合规门禁新增校验 `sidecars/native-bridge/sidecar.json` 无 UTF-8 BOM 且 JSON 合法，且 `rules/AGENTS.md` 仍无 frontmatter、无硬编码模型 ID、包含 `dev_server_start` 协同引导。

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run build && node --test test/mcp-and-bundle.test.mjs`
Expected: FAIL（新增工具未注册、规则引导未写入）。

- [ ] **Step 3: 修改 `src/mcp/server.mjs`、`src/core/updater.mjs` 与 `rules/AGENTS.md`**

- 在 `src/mcp/server.mjs` 注册上述 5 个模型工具 + 3 个 App 私有工具（支持注入 `sidecarRequestFn` 便于单元测试），并在 `tg_save_settings` / `tg_reset_settings` 后异步 `void sidecarRequestFn('/settings/reload', { method: 'POST', dataDir }).catch(() => {})`；
- 在 `src/core/updater.mjs` 落盘后执行 `await stopSidecarInstances(dataDir, { onlyIfIdle: true }).catch(() => ({ stopped: 0, skippedBusy: 0 }))`；
- 在 `rules/AGENTS.md` 末尾新增「## 5. 本地开发服务器协同约定」（5 行以内精炼自然语言，严禁写死模型 ID 或加 frontmatter）。

- [ ] **Step 4: 构建并运行测试确认通过**

Run: `npm run build && node --test test/mcp-and-bundle.test.mjs test/updater.test.mjs`
Expected: PASS（全绿）。

- [ ] **Step 5: 提交**

```powershell
git add src/mcp/server.mjs src/core/updater.mjs rules/AGENTS.md test/mcp-and-bundle.test.mjs
git commit -m "新增开发服务器 Agent MCP 协同工具、App 控制接口与热更新 Sidecar 联动"
```

---

### Task 7: 天工设置面板新增「服务器管理」模块页签

**Files:**
- Modify: `src/ui/index.html`
- Modify: `src/ui/app.ts`
- Modify: `src/ui/styles.css`

**Interfaces:**
- Consumes:
  - `tg_get_state` / `tg_save_settings`（读取与保存 `settings.modules.devServers`）
  - `tg_dev_servers_status` / `tg_dev_servers_action` / `tg_dev_servers_cdp_action`（由 Task 6 提供）
- Produces:
  - 顶栏 `.module-nav` 激活双模块快捷切换（`额度守卫` | `服务器管理`）与主 `tablist` 三页签（`额度守卫` | `服务器管理 <运行数徽标>` | `拦截日志`）；
  - 「服务器管理」页签含 3 张卡片：
    1. 概览面板与 CDP 连接状态（展示 Sidecar 在线态、已挂载窗口数、快捷方式修补/还原/一键重启/复制命令按钮 + 3 项开关）；
    2. 运行与 Agent 协同策略（3 项开关 + `maxLogLines` 与 `readyTimeoutSec` 数值输入，使用 `step="1"` 遵循既有无 `stepMismatch` 门禁）；
    3. 跨工作区运行中服务兜底管理表（查看日志浮层、打开预览、重启、停止、全部停止）。

- [ ] **Step 1: 审阅现有 `index.html` / `app.ts` / `styles.css` 约束并编写改动**

严格遵守既有测试门禁与现代 Web 规范：
- 零外链 `<script src>` / `<link href="http...">`；
- 零内联 `onclick=` 事件属性，全部用 `addEventListener` 绑定；
- 数值输入框严禁使用 `step="5"` / `step="10"`，统一 `step="1"`；
- 所有动态文本用 `textContent` 插入，防 XSS；
- 保留 `v__TIANGONG_VERSION__` 占位符与 `res?.isError` 检查逻辑；
- 切到「服务器管理」页签时自动拉一次 `tg_dev_servers_status` 并以 4 秒间隔轻量刷新（离开页签自动停止定时器）。

- [ ] **Step 2: 实施 `src/ui/index.html`、`src/ui/app.ts`、`src/ui/styles.css` 更新**

按上述界面结构逐块补齐 HTML 语义结构（复用 `role="tabpanel"`、`fieldset.card`、`input[type="checkbox"][switch]`、原生 `<dialog>` 确认框）、TS 状态绑定与自适应容器查询样式。

- [ ] **Step 3: 构建并校验单文件 HTML 与全部门禁测试**

Run: `npm run build && node --test test/mcp-and-bundle.test.mjs`
Expected: PASS（`dist/app.html` 体积 `< 1 MB`，零外链、零内联事件、版本号同步、全部断言通过）。

- [ ] **Step 4: 提交**

```powershell
git add src/ui/index.html src/ui/app.ts src/ui/styles.css
git commit -m "在天工设置面板新增服务器管理模块页签与 CDP 诊断兜底入口"
```

---

## Wave 3：构建部署闭环、发布清单与实机验收

### Task 8: 构建脚本、安装脚本、发布打包白名单与文档同步

**Files:**
- Modify: `scripts/build.mjs`
- Modify: `scripts/install.ps1`（注意保持 UTF-8 带 BOM！）
- Modify: `src/core/release-package.mjs:19-69`（将 5 个新产物正式纳入 `DEPLOY_FILES` 与 `REQUIRED_CORE_FILES`）
- Modify: `package.json`, `plugin.json`, `README.md`, `CHANGELOG.md`（若决定直接推进 `v0.5.0`；若暂未发版可先保持代码产物同步，发版前再升版本号）

**Interfaces:**
- Consumes: Task 1–7 全部源码产物
- Produces:
  - `dist/sidecar.mjs`（esbuild 打包 `src/sidecar/main.mjs`，内联注入 `__TIANGONG_VERSION__` 与 `overview-client.js` 源码字符串，零运行期读源码路径依赖）
  - `dist/relaunch-worker.mjs`（esbuild 打包 `src/sidecar/relaunch-worker.mjs`，纯 Node 静态独立脚本）
  - 完整 `npm run build:release` 产物包（含 `sidecars/native-bridge/*` 与 `dist/sidecar.mjs`、`dist/relaunch-worker.mjs`）

- [ ] **Step 1: 更新 `scripts/build.mjs`**

在现有 3 个打包步骤基础上追加：
1. 读取 `src/sidecar/overview-client.js` 源码并通过 esbuild `define`（如 `__TIANGONG_OVERVIEW_CLIENT_SOURCE__: JSON.stringify(overviewClientText)`）或内联压缩产物注入 `dist/sidecar.mjs`；
2. 打包 `src/sidecar/main.mjs` → `dist/sidecar.mjs`（`platform: 'node'`, `format: 'esm'`, `target: 'node22'`, `external: ['node:*']`）；
3. 打包 `src/sidecar/relaunch-worker.mjs` → `dist/relaunch-worker.mjs`（`platform: 'node'`, `format: 'esm'`, `target: 'node22'`, `external: ['node:*']`）；
4. 扩展无 BOM JSON 校验列表加入 `sidecars/native-bridge/sidecar.json`。

- [ ] **Step 2: 更新 `src/core/release-package.mjs` 与 `scripts/install.ps1`**

- `DEPLOY_FILES` 与 `REQUIRED_CORE_FILES` 正式补齐：
  - `dist/sidecar.mjs`
  - `dist/relaunch-worker.mjs`
  - `sidecars/native-bridge/sidecar.json`
  - `sidecars/native-bridge/main.mjs`
  - `sidecars/native-bridge/relaunch-antigravity.cmd`
- `scripts/install.ps1`（严格保存为 **UTF-8 带 BOM**）：
  - 新建 `$TargetDir\sidecars\native-bridge`；
  - 复制上述 5 个新增文件；
  - 部署完成后，保持现有 `RefreshMcpServers` 逻辑，同时尝试对旧 Sidecar 发一次 `/runtime/stop?onlyIfIdle=1` 通知（忽略离线），并输出提示。
- 同步更新 `test/updater.test.mjs` 中的合成包 helper `makeSyntheticBundle`，补齐这 5 个必要核心文件以验证整包校验与回滚闭环。

- [ ] **Step 3: 执行全量构建、测试与发包干跑**

Run: `npm run build && npm test && npm run build:release`
Expected:
- `dist/hook-dispatch.mjs`、`dist/mcp-server.mjs`、`dist/app.html`、`dist/sidecar.mjs`、`dist/relaunch-worker.mjs` 全部生成；
- 全部单元测试 0 失败；
- `release/tiangong-v*.bundle.gz`、`.sha256`、`.zip` 生成成功且文件列表完整包含 `sidecars/native-bridge/*`。

- [ ] **Step 4: 同步用户文档与脱敏检查**

- 更新 `README.md`（仅面向最终用户介绍新增的「会话概览服务器管理」功能、`.claude/launch.json` 互通与 Agent 联动能力，不写 CI/发版流程）；
- 发版前按项目发版约定同步 `package.json`、`plugin.json` 与 `CHANGELOG.md`（`## v0.5.0`，说明 `v0.4.x` 首次升级需覆盖安装一次以启用 Sidecar）；
- 执行脱敏扫描确认提交与文档无个人隐私或本机绝对路径。

- [ ] **Step 5: 本地部署与实机验收清单（发版前必做）**

Run: `npm run install:plugin`（随后重启一次 Antigravity 拉起新 Sidecar）

逐项核对以下 6 条实机验收基线：
1. **双插件和平共存**：在已装 `agy-powertools` 的客户端里，天工零弹窗、零修改快捷方式，概览面板内「服务器」区块与 Powertools 的「任务进度 / 当前额度」同屏显示且浅色/深色主题一致；
2. **CDP 未开启自动启用验证**（在未带调试端口的测试实例中验证）：连续缺失端口后自动补齐快捷方式参数，弹出一次性确认框或通过设置页一键重启生效；
3. **跨工作区自动切换与探测**：切换到含 `package.json` 或 `.NET` 的项目会话，概览面板自动列出候选服务，点击一键导入生成合法 `.claude/launch.json`；
4. **人机双向闭环**：在对话中让 Agent 调用 `dev_server_start`，概览面板实时切绿灯并显示监听端口；点击端口在默认浏览器正常打开；人类在概览面板点「停止」后，Agent 调用 `dev_server_list` 立即返回 `stopped`；
5. **实时日志与崩溃态**：展开概览内嵌日志与宽浮窗日志均正常刷新、过滤、复制；启动故意报错的服务准确进入 `crashed` 并显示末行错误；
6. **端口与进程树彻底回收**：停止 `npm run dev` / `dotnet run` 服务以及关闭 Antigravity 客户端后，对应端口无残留监听进程。

- [ ] **Step 6: 最终提交**

```powershell
git add scripts/build.mjs scripts/install.ps1 src/core/release-package.mjs test/updater.test.mjs README.md
git commit -m "完成 Native Bridge Sidecar 构建打包、安装部署与文档同步"
```
