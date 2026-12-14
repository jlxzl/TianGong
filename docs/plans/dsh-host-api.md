# 天工（TianGong）适配 DeepSeek Harness：宿主 API 手册

> 目标版本：DSH **0.3.0-rc.1**（Desktop 打包版）。本文件只记录在本机安装产物里读到或实测过的 API；凡未读到实现的条目都在文中标「未核实」，不靠推测填充。
> 路径约定：`PKG/` = `<DSH 安装目录>\resources\app.asar\dsh\node_modules\@deepseek-ai\`，正文中的依据路径一律相对 `PKG/`（如 `dsh-agent/src/runtime-types.ts:351`）。行号是本次核实时该文件的行号。

## 0 核实手段（下次升级后重查同一套）

- `read` 工具能直接读 asar 内文件（绝对路径）；`glob`/`grep` 不能。列目录、按关键字搜源码时，用 `pwsh` 起 `ELECTRON_RUN_AS_NODE=1` 的 `<DSH 安装目录>\DeepSeek Harness.exe` 执行内联 node 脚本（`[System.Diagnostics.ProcessStartInfo]` + `ArgumentList` + 重定向 stdout/stderr，UTF-8），普通 `node` 读不到 asar。
- `cordis_inspect` 是运行时权威：`host/Service/listService`（不带参数＝全部服务与方法签名）、`host/Event/listEvents`（不带参数＝全部事件含模式与监听签名）、`host/Config/listConfigs`（扫描插件 Config 与 `packageDir`）、`host/Runtime/getVersion`、`client/Slots/listSubTree`、`client/Theme/listTokens`；先查它，再用文档/源码交叉核对。文档入口：`dsh/docs/subsystems/README.zh.md`、`dsh/docs/agent-lifecycle.zh.md`、`dsh/docs/cordis-api/events.zh.md`（四种分发模式）、`dsh/docs/upgrade-guide/README.md`。

## 1 插件包与分发生命周期

### 1.1 `package.json` 的 `dsh` 段（`dsh-package-manifest/src/types.ts:32-100`）

一个包可同时担任 `bundle` / `profile` / `client` 多个角色。

- `dsh.bundle`：`patch: string | string[]`（按序应用）、`platforms?: string[]`（缺省不限）、`listedByDefault?: boolean`（缺省 true）。
- `dsh.profile`：`bundles?: string[]`，有序组合包层。
- `dsh.client`：`platform`、`inject?`、`immediately?`、`external?`（详见 §8.1）；`dsh.manifestVersion?: 1` 是 manifest 格式版本，与包版本、Session 格式无关。
- `engines.dsh`：SemVer range，**有它就是唯一判据**；没有则回落到每个 `@deepseek-ai/dsh*` peerDependency 的 range（`dsh-agent-preset/skills/dsh-doc/references/dsh-version.md:11-13`）。预发布后缀必须原样写：`^0.3.0` 会拒绝 rc，要写 `^0.3.0-rc.1`（同文 `:5-11`）。

### 1.2 最小 bundle 清单（骨架照抄 `dsh-agent-preset/skills/dsh-doc/templates/decoration/package.json`）

```json
{ "name": "@local/tiangong-dsh", "version": "1.0.0", "private": true, "type": "module",
  "exports": { ".": "./index.js", "./locale/*.json": "./locale/*.json", "./icon": "./icon.svg" },
  "files": ["index.js", "cordis.patch.yml", "locale/*.json", "docs", "icon.svg"],
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } },
  "engines": { "dsh": "^0.3.0-rc.1" } }
```

- icon：顶层 `icon`（优先，相对 manifest 目录）或 `./icon` export；SVG/PNG/JPEG/WebP，≤256 KiB，realpath 后必须在包内，绝对路径/URL/外链符号链接被拒（`dsh-app-boot/src/package-meta.ts`）。locale：`locale/<lang>.json`，一语言一文件，文件名即语言 id；内容形如 `{"meta":{"title":…,"description":…,"detail":"docs/DETAIL.md"}}`（实例 `dsh-timeline/locale/zh.json`）。
- detail/preview：`meta.detail` 相对包根、用 `/`、必须在包内、`.md`；正文恰好一行图片；`docs/DETAIL.md` + `docs/preview.svg`（中文 `DETAIL.zh.md`/`preview.zh.svg`，预览 `width="640" height="300" viewBox="0 0 640 300"`）；上限 detail 1 MiB、单图 5 MiB（`dsh-agent-preset/skills/dsh-doc/references/plugin-details.md:9-27`）。
- 本地目录安装是链接，`files` 不过滤；发布安装才按 `files` 裁剪（`references/host-plugin.md:38`）。

### 1.3 `cordis.patch.yml`（实现 `cordis-plugin-include/src/patch.ts:5-178`）

顶层数组，每项 `{id?, insert?, name?, config?, group?, disabled?, inject?, intercept?, isolate?}`：

- `insert: [row,…]` 追加到根列表；同时给 `id` 且该 id 是 `group: true` 的行，则追加进它的 `config`；目标非 group → warn 后跳过。有 `id` 无 `insert`：按字段覆盖目标行；`config` **整体替换、不深合并**；`name` 真值时只断言不重命名，不匹配 warn 跳过。
- 无 `id` 的非 insert patch、或目标行不存在：warn 后跳过。
- 禁用一行＝覆盖 `disabled: true`；条件化用 `!!js`（本版源码里 `$if` 命中 0 次，只有 `!!js`）。
- 组与包含：`group: true` + `name: cordis:group` 让 `config` 成为可插入的子条目列表；`cordis:include` 从 `config.path` 读 YAML/JSON 条目列表。

本机实例（`dsh-experimental-session-search/cordis.patch.yml`）：

```yaml
- insert:
    - id: optional-session-search
      name: cordis:group
      group: true
      isolate:
        sessionQuery: true
      config:
        - id: optional-session-query-sqlite
          name: '@deepseek-ai/dsh-session-query-sqlite'
          config: { path: ':memory:', openAt: first-search }
        - id: optional-tool-session-query
          name: '@deepseek-ai/dsh-tool-session-query'
```

patch 的生效层是 profile 的 `cordis.patch.yml`；插件代码**不要**自己读写该文件，用 §9.4 的 config editor。0.2.3-alpha.2 起，bundle 行加载它自己 `dependencies` 里那份包，profile 里另装的同名副本不再顶替——要替换就把该行 `disabled`，再插入一条指路径的新行（`dsh/docs/upgrade-guide/v0.2.3-alpha.2/bundle-row-package-selection/guide.zh.md`）。

### 1.4 卸载与 HMR

- Cordis 管的注册自动撤销（`ctx.on`、`ctx.plugin`、服务注册、`ctx.tools.register`）；其余资源放 `ctx.effect(() => { …; return dispose })`。disposer 逆序启动但多个异步 disposer **并发**，顺序敏感就合并进同一个（`dsh/docs/cordis-tutorial/02-lifecycle-and-effects.zh.md:5,86-94`）。
- **没有 `ctx.on('dispose')`**：本版 `cordis/src/events.ts:391-427` 的 `Events` 只有 `internal/*`，fiber 拆除派发 `internal/plugin`（`cordis/src/fiber.ts:149-167`）。观察拆除用 effect disposer。
- HMR：`dsh-hmr` 默认 `root: []`（只监听配置），改源码要在 profile patch 打开 `root: ["."]`；重载＝先卸载（effect 全回卷）再加载；条目按 `id` 比较，无 `id` 的条目每次读取换新 id，任何编辑都是「删＋增」重挂；替换失败**不回滚**，旧插件已停、新版报 `failed`、之后每次重组再试（`dsh-hmr/README.zh.md:27-49`、`dsh/docs/cordis-tutorial/06-composition-and-hmr.zh.md:25,59`）。
- 客户端 HMR（`dsh-client-hmr`）：`baseline`/`graph`/`rebuilt` 帧同步插件图与重建产物，`pollIntervalMs` 默认 500；重建是全新 fiber 与组件（React 状态丢失、数据层保留），失败不回滚；**Electron 安装不走这条流**（`dsh-client-hmr/README.zh.md:12,117-119`）。兼容性检查只在 DSH 组合行执行（启动、profile 重组、preset 挂载），`ctx.loader.create()` 直接导入的行不经检查。

### 1.5 Desktop 与 Web profile 的差异

- profile 目录 `$DSH_HOME/profiles/<name>/`，含 `package.json`（`dsh.profile.bundles`）、`cordis.patch.yml`（用户 patch 层）、`pnpm-workspace.yaml`（`nodeLinker: hoisted`）（`dsh-app-boot/src/profile.ts:40-43,203-246`）。本次核实的目录为 `$DSH_HOME/profiles/{acp,desktop,headless,web}`。
- 叠层顺序：`dsh.profile.bundles` 顺序 → profile 的 `cordis.patch.yml` → home patch → `--patch` overlay（`dsh/docs/architecture.zh.md:25`）。官方模板只有 `acp/web/headless/sdk/sdk-preset/sdk-minimal`，**desktop 无模板**、由 Desktop 自己初始化（`dsh-official-bundles/src/bundles.ts:10-29`、`dsh/docs/architecture.zh.md:51`）。
- 仅桌面端挂载的行都在 `dsh-web-app/cordis.patch.yml`，用 `!!js "ctx.get('profileContext')?.name !== 'desktop'"` 关掉：`desktop-product-telemetry`(`:41-43`)、`product-analytics`(`:53-55`)、`workspace-dependencies`(`:355-360`)、`ui-sidebar-browser`(`:373-375`)。`dsh-desktop-host` 只做一件事：插入/启用 `remote-config` 行。

## 2 宿主事件目录与时序

### 2.1 四种分发模式（`dsh/docs/cordis-api/events.zh.md`、`dsh/docs/cordis-primer.zh.md#dispatch-modes`）

| 模式 | 语义 | 监听器写法 |
|---|---|---|
| `emit` | 同步跑完全部监听器，忽略返回值；同步异常聚成 `AggregateError` | `ctx.on(name, (...args) => void)` |
| `serial` | 顺序 `await`，遇第一个「提前终止值」（非 null/false/undefined）停止 | 无 `next()`；返回决策值 |
| `bail` | 顺序同步，首个返回值的监听器获胜 | 无 `next()` |
| `waterfall` | 最后一个参数是 `next`；调 `next()` 继续，不调即否决，返回值向外冒泡 | `ctx.on(name, async (payload, next) => …)` |

### 2.2 天工最相关的事件（签名逐条核对过源码）

| 事件 | 模式 | 签名（`payload` 展开） | 依据 |
|---|---|---|---|
| `agent/created` | serial | `{agent, source: 'startup'\|'resume'\|'clear'\|'compact', signal?}` | `dsh-agent/src/runtime-types.ts:291` |
| `agent/pre-step` | waterfall | `{agent, messages, turn, step, signal, modelSelection}`，`next(): Promise<PreStepDecision>` | `dsh-agent/src/runtime-types.ts:351` |
| `agent/turn-stopping` | serial | `{agent, turn, signal}`，返回 `void` | `dsh-agent/src/runtime-types.ts:418` |
| `agent/status` | emit | `{agent, status: 'idle'\|'running'}` | `dsh-agent/src/runtime-types.ts:310` |
| `agent/inbox/inserted`\|`claimed`\|`discarded` | emit | `{agent, message}` / `{agent, message, turn}` / `{agent, message}` | `dsh-agent/src/runtime-types.ts:318,329,337` |
| `agent/assistant-stream` | emit | `{agent, frame}`（start/chunk/end，进程内瞬态） | `dsh-agent/src/runtime-types.ts:400` |
| `agent/request-error` | waterfall | `{agent, turn, step, provider, failure, retryPolicy, signal}` → `{kind:'retry'}\|undefined` | `dsh-agent/src/runtime-types.ts:390` |
| `tools/pre-execute` | waterfall | `(exec: ToolExecution, next) => PreToolDecision` | `dsh-tools/src/events.ts:18` |
| `tools/execute` | waterfall | `(exec: ToolDispatchExecution, next) => ToolExecutionResult` | `dsh-tools/src/events.ts:29` |
| `tools/post-execute` | waterfall | `(exec, result, next) => PostToolDecision` | `dsh-tools/src/events.ts:41` |
| `tools/result` | emit | `(exec, result)`，只观察 | `dsh-tools/src/events.ts:49` |
| `tools/change` | emit | `()`，注册表变更（不区分 scope） | `dsh-tools/src/events.ts:64` |
| `session/event` | emit | `(session: Session, event: SessionEvent)`，提交后 fire-and-forget | `dsh-session/src/index.ts:75` |
| `session/created`\|`session/disposed` | emit | `(session)`；另有 `session/flush`(parallel) 可等待的持久化检查点 | `dsh-session/src/index.ts:52,61,83` |
| `system-prompt/assemble` | waterfall | `(assembly: PromptPresentation, context: AssembleContext, next)` | `dsh-system-prompt/src/index.ts:250` |
| `system-prompt/change` | emit | `()` | `dsh-system-prompt/src/index.ts:269` |
| `subagent/start` / `subagent/end` | emit | `(info)`（字段未展开，见附录 A） | `cordis_inspect:host/Event` |
| `workflow/start` `workflow/phase` `workflow/log` `workflow/agent-start` `workflow/agent-end` `workflow/end` | emit | `(info, …)`；`workflow/end` 带 `result` | `cordis_inspect:host/Event` |
| `schedule/changed` / `skills/change` | emit | `()` 无参，客户端据此重取 | `cordis_inspect:host/Event` |
| `approval/request` | waterfall | `(req: ApprovalRequestEvent, next) => ApprovalOutcome` | `dsh/docs/subsystems/approval.zh.md:86` |
| `user-questions/request` | waterfall | `(request: AskUserQuestionRequestEvent, next) => AskUserQuestionAnswer` | `cordis_inspect:host/Event` |
| `webserver/authorize` | bail | `(request, policy) => WebAdmission\|undefined` | `cordis_inspect:host/Event` |
| `webserver/request` / `webserver/upgrade` | waterfall | `(request, response\|socket, …, next)` | `cordis_inspect:host/Event` |
| `webserver/entry-url` / `webserver/index-inject` | emit | 收集入口 URL / 索引注入表 | `cordis_inspect:host/Event` |

带 `this: Scoped<Agent|ToolsService|Session>` 的事件做作用域过滤：在 `agent.ctx` 上注册就只收到该 agent 的事件（`dsh-agent/src/runtime-types.ts:288` 等注释、`dsh/docs/subsystems/scope.zh.md`）。

**三个易错点（均已核实）**：① `agent/request` 标注 `@deprecated` 且当前安装的实时事件目录里已没有它，不要用（`dsh-agent/src/runtime-types.ts:363`）；② 没有 `agent/inject` 事件——`inject` 是 Agent 的方法；③ `agent/inbox/spliced` 是**会话日志事件**不是 Cordis 事件，要经 `session/event` 拿。

### 2.3 触发时序（`dsh/docs/agent-lifecycle.zh.md`、`dsh/docs/architecture.zh.md` turn-flow）

```
turn/start → 领取输入 → system-prompt/assemble → agent/pre-step（waterfall）→ step/start → prepareCall
→ system/message, user/message, request/header → llm/stream → assistant/message | assistant/attempt
→ tool/call → tools/pre-execute → 单调守卫 → tools/execute → 工具体 → tools/post-execute → tools/result
→ step/end → 下一 step 或 → agent/turn-stopping（终检点）→ turn/end → agent/status idle
```

`agent/created` 在 Session 入库并完成 `session/created`、agent setup 之后（`dsh/docs/architecture.zh.md:114`）。`agent/pre-step` 在 `step/start` **之前**；`agent/turn-stopping` 在 `step/end` 之后、`turn/end` 之前。

### 2.4 天工最可能用到的三段可照抄代码

```ts
// 1) 拦截/改写进入步骤的消息；否决必须返回对象
ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
  if (await tiangongBlocks(agent, messages, signal)) return { kind: 'reject' }
  const decision = await next()
  if (decision.kind === 'reject') return decision
  return { ...decision, messages: tiangongRewrite(decision.messages) }
})
// PreStepDecision = { kind:'reject' } | { kind:'enter', messages, startsRequestSeries?: true }（runtime-types.ts:139）

// 2) 让本轮再走一步：没有返回值可改，控制靠数据
ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
  if (signal.aborted) return
  if (needsAnotherStep(agent, turn)) agent.steer(makeUserMessage('…'))
}) // 依据：dsh-agent/src/runtime-types.ts:401-418 的注释（无现成范例）

// 3) 向提示词追加一段（order 用 §6 表里的值）
ctx.on('system-prompt/assemble', async (assembly, context, next) => {
  const out = await next()
  if (!context.agent) return out
  const text = tiangongSectionText(context.agent)
  if (text) out.sections.push({ name: 'tiangong:policy', order: 9500, text })
  return out
})
```

## 3 Agent 接口与消息构造

### 3.1 成员与方法（`dsh-agent/src/runtime-types.ts:190-272`）

| 成员 | 说明 |
|---|---|
| `readonly options: AgentOptions` | `{provider?, model?, reasoningEffort?, maxTokens?}`，路由回退与输出上限 |
| `readonly session: Session` | 该 agent 驱动的活会话，日志是持久真源 |
| `readonly model: Model` | `current(): ModelSelection \| undefined`、`select(selection)`（写下次请求的选择） |
| `readonly inbox: Inbox` | `nextTurn`/`nextStep` 只读数组；`append/prepend/replace/remove/splice/clear` |
| `readonly status: 'idle' \| 'running'` | 与 `agent/status` 同步 |
| `readonly ctx: Context` | agent 作用域上下文：贡献是 agent 局部的，dispose 时回滚，之后拒绝注册 |
| `cancel(cause, options?)` | `cause` 为 `AgentCancelCause`；`{keepInbox:true}` 保留队列；无活动时是 no-op |
| `whenIdle(): Promise<void>` | 整个 agent 活动静止后 resolve（含替换工作），不标识单条消息结算 |
| `runMaintenance<T>(task: (signal) => Promise<T>)` | 真空闲期跑一次非轮次维护；有轮次/别的维护占用时同步抛错 |
| `send(message, target: 'nextTurn'\|'nextStep', wakeup: boolean)` | 底层投递 |
| `followup(message)` | 排一个独立轮次并唤醒 driver |
| `steer(message)` | 中途引导：最靠近的一步边界被消费；空闲会开一轮 |
| `inject(message)` | 只给下一个 pre-step 供上下文，**不唤醒** driver；空闲时一直挂着 |

`PreStepDecision`（`dsh-agent/src/runtime-types.ts:139`）：`{kind:'reject'}` 或 `{kind:'enter', messages, startsRequestSeries?: true}`。首步被拒/被清空会关掉一个不含步骤的轮次，被领取的消息就此终结、不会改发 `user/message`。

### 3.2 消息构造：可以自己造，但只能走工厂（`dsh-llm/src/message.ts`）

- `createUserMessage(input)`（`dsh-llm/src/message.ts:271`）：`input = { content: ContentBlock[], source: MessageSource }`，`id`/`role` 由工厂补（`randomUUID()` + 深冻结，`:246`）。最小可用：`{ content: [{ type: 'text', text: '…' }], source: { kind: 'user' } }`。
- 同类工厂：`createDeveloperMessage`（增量工具增删）、`createSystemMessage(text)`（`''` 记作「无系统提示」）、`createAssistantMessage`、`createMessage`、`freezeMessage`（`dsh-llm/src/message.ts:237-310`）。
- `MessageSourceMap` 是**可合并扩展**的：插件在自己模块里 `declare module '@deepseek-ai/dsh-llm' { interface MessageSourceMap { 'tiangong': { kind:'tiangong' } & ContextFormed } }`，随后即可带 `source: { kind:'tiangong', form:'notice', summary:'…' }`。`ContextFormed` 支持 `'instructions'|'catalog'|'snapshot'(sections)|'notice'(summary)|'relay'|'recall'`，`notice.summary` 上限 120 字符（`CONTEXT_SUMMARY_MAX_CHARS`，`dsh-llm/src/message.ts:111-158`）。
- 官方范例（模型切换通知）：`dsh-agent/src/model-selection.ts:124-148` 声明自己的 `kind` 再用 `createUserMessage` 造通知，天工照这个写。注入上下文优先用 `inject()`；要模型「一定看到且可回放」就用带 `form` 的 user 消息。`source.kind` 决定 UI 呈现与回放归类，别用 `'user'` 冒充插件来源。

## 4 Session 与历史读取

### 4.1 SessionEventMap（会话日志）关键成员

`session/event` 给出 `SessionEvent = { type, seq, time, data, ignorable?, surfaceOp?, sourceEventSeqs? }`（`dsh-session/src/index.ts:75`、`dsh-session/src/types.ts`）。全部已知类型见 `dsh-session/src/known-event-types.ts:22-88`，按用途分组：

- 轮次/步骤：`turn/start`、`turn/end`、`step/start`、`step/end`
- 消息（surface 事件）：`system/message`、`developer/message`、`user/message`、`assistant/message`、`tool/call`、`tool/result`
- 请求：`request/header`、`request/context`、`llm/retry`、`llm/retry-started`
- 压缩：`compaction/start`、`compaction/summary`、`compaction/prune`、`compaction/end`
- 交互/策略：`approval/asked`、`approval/decided`、`approval/policy`、`permission/preset`、`plan/mode`、`sandbox/mode`、`model/selection`
- 子代理/团队：`subagent/descriptor`、`subagent/catalog`、`team/*`
- 天工相关：`job/registered`、`job/settled`、`schedule/change`、`working-directory/change`、`session/title`、`todo/write`、`hook/invoked`、`hook/result`；扩展挂钩：`agent/inbox/spliced`（`dsh-agent`）、`action-cards/decision`、`deliverables/presented`

surface 事件必须带 `surfaceOp`（`append` 或 `{op:'replace', startSeq, endSeq}`），派生历史只认 surface（`dsh-session/src/session.ts:133-179`）。未知类型的日志会被读路径拒绝，除非事件带 `ignorable`。

### 4.2 服务签名（`cordis_inspect` 实测，与源码一致）

| 服务 | 关键方法 |
|---|---|
| `ctx.sessions`（活会话） | `get(id)`、`list()`、`enter/announce/flush`、`registerMessageProjection`（`dsh-session/src/store.ts`、`dsh-session/src/session.ts`） |
| `ctx.sessionData` | `create(header\|id, meta?, opts?)`、`open(id, opts)`（读写两态）、`register/getState/getStates`（`dsh-session-data/src/data.ts:385-594`） |
| `ctx.sessionQuery` | `listSessions`、`readSession(id): SessionLogSnapshot`、`listEvents(id)`、`readSurface(id)`、`observeSession(id, opts)`、`searchSessions(req)`、`searchEvents(req)`、`filterSessions/filterEvents`、`traceSession(id): SessionLineageTrace`、`traceEvent`、`readEvent`、`readTitle/readTitleSnapshots`（`dsh-session-query/src/types.ts`、`cordis_inspect:host/Service/sessionQuery`） |
| `ctx.sessionProjections` | `register(definition)`、`getProjections(subject, keys?)`、`onChanged/onEventChanged`、`summaryKeys()`（`cordis_inspect:host/Service/sessionProjections`）；底层 `ctx.sessionPersistence` 有 `create/open/stat/list/flush`，通常不直连 |

`Session`（活对象）只读接口：`readEvents(fromSeq?, toSeqExclusive?)`、`deriveMessages()`、`toolHistory()`、`requestHeader()`、`requestContext()`、`header`、`seq`、`inheritedEventCount`（`dsh-session/src/session.ts:31-232`）。`eventAt`/`snapshotEvents`/`ownEvents` 已标 `@deprecated`，新代码用 `readEvents`。

### 4.3 分页、跨会话检索与增量解析

- 分页是**游标式**：`SessionSearchPage<T> = { items, nextCursor? }`；`SessionSearchRequest = { query, sessionFilters?, eventFilters?, limit?, cursor? }`（`dsh-session-query/src/types.ts:248-293`）。把 `nextCursor` 原样回传即翻页。
- 跨会话搜索由 `dsh-session-query-sqlite` 提供 FTS 后端，`ctx.sessionQuery.searchSessions/searchEvents` 是唯一入口（`dsh-tool-session-query/README.zh.md:28-31`）。
- 面向模型的包装是 **opt-in** 的 `dsh-tool-session-query`（bundle `dsh-experimental-session-search`），五个只读工具：`session_search`、`session_event_search`、`session_trace`、`session_event_trace`、`session_event_read`；跨会话授权＝目标会话 `cwd` 与调用方**字符串严格相等**，无 `cwd` 只能查自己（`dsh-tool-session-query/README.zh.md:12,47-53`）。它不给模型游标/偏移，命中上限 100（`maxSearchResults`），超时 30s（`searchTimeoutMs`）。
- 增量解析：`ReadonlySessionData.readEvents(from, toExclusive)` 取半开区间快照，`seq`＝下一条事件的序号，`persistedEventCount` 是存储里已读到的条数；每轮只读 `[lastSeq, data.seq)` 就是增量（`dsh-session-data/src/data.ts:160-177,170`）。派生量请注册 `ctx.sessionProjections.register(...)` 让它自己推进，别每次全量重扫。
- fork/父子链：`SessionHeader`（`dsh-session/src/types.ts:97-147`）里 `parentSession?`、`isSeeded`、`origin?: 'subagent'|'side'|'rewind'`、`delegationDepth?`；`traceSession(id)` 返回 `{target, ancestors, descendants, complete|unresolvedParentId}`（`dsh-session-query/src/types.ts:89-118`）；`traceEvent` 给替换链与引用关系（`:128-142`）；`ReadonlySessionData.fork(childId, {at, meta})` 造子会话（`dsh-session-data/src/data.ts:229`）。

## 5 工具

### 5.1 `ToolDefinition` 全字段（`dsh-tools/src/contracts.ts:19-173`）

| 字段 | 必填 | 要点 |
|---|---|---|
| `name` / `description` / `parameters` | 是 | 继承 `ToolSchema`（`dsh-llm/src/types.ts:517`）：`deferLoading?: true`、`parameters: Record<string, unknown>`＝**原始 JSON Schema 对象** |
| `output.schema` | 是 | 成功返回值必须通过的 JSON Schema |
| `output.render(args, value)` | 是 | 纯函数，把校验后的值渲染成 `ContentBlock[]` 给模型 |
| `output.presentationMeta?(args, value)` | 否 | 纯函数，落到 `tool/result` 的 `meta`，供 UI 独立窄化 |
| `execute(args, exec)` | 是 | 返回 canonical JSON 值；必须观察/转发 `exec.signal` |
| `projectContent?` / `finalizeContent?(exec, result)` | 否 | 前者在 post-execute 策略**之前**装入内容；后者是最后一次仅内容变换，必须总函数、不抛 |
| `timeoutMs?: number` | 否 | 协作式超时预算，由 `dsh-tool-call-timeout-policy` 在 `tools/execute` 外层执行；**绝不发给模型** |
| `guidance?: {section?, order, text, retirement?}` | 否 | 常驻提示词引导。官方明确「新工具不要加 guidance，写进 description」（`contracts.ts:28-54`） |
| `host?: 'bound'\|'explicit'\|'independent'` | 否 | 省略＝只在本机跑，跨机调用报 `HOST_UNSUPPORTED` |
| `origin?` / `resolveHost?` | 否 | 由宿主注册表派生时使用，插件一般不用 |
| `isConcurrencySafe?(args)` | 否 | 只有返回 `true` 才允许与兄弟调用并行；抛错/非 true＝独占 |
| `presentCall?(args)` / `presentResult?(args, result)` | 否 | 纯函数，UI 待定/完成卡片；回放会调用，禁止副作用与抛错 |

`exec`（`ToolRunContext`，`contracts.ts:350-367`）额外提供 `deferContext(userMessage)`（把上下文挂在本次结果后）与 `concludeTurn()`（本条成功结果终结本轮）。结果侧 `ToolExecutionSuccess` 有 `value/content/meta/additionalContexts/concludesTurn`（`contracts.ts:446-470`）。

### 5.2 注册写法：只有自研 DSL，没有 zod 适配层

`ctx.tools.register(tool: ToolDefinition): () => void`（`cordis_inspect:host/Service/tools`）。注意插件 `apply` 阶段注册表还没加载，此时 `ctx.tools.getAll()` 会抛 `ToolRegistryUnavailableError`（前序实测），要读全量工具就等 `agent/created` 之后在 `agent.ctx` 上做。两条路都行：

1. **`defineTool`**（`dsh-tools/src/schema.ts:559`）——官方 DSL，参数用「属性表 + 每属性 `required: true`」，自动编译成 JSON Schema 并做强校验：
```ts
import { defineTool } from '@deepseek-ai/dsh-tools'
const tool = defineTool({
  name: 'tg_status',
  description: '读取天工侧车当前状态。',
  parameters: { project: { type: 'string', description: '项目名', required: true } },
  output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
  async execute(args, exec) { return await tiangongStatus(args.project, exec.signal) },
})
```
`ParameterSchemaSpec` 支持的节点就是 `string|number|integer|boolean|null|array|object|json|oneOf` 九种（`dsh-tools/src/schema.ts:24-107`），`object` 必须显式 `additionalProperties`。**zod 没有直接适配层**：`dsh-tools` 只导出 `defineTool`/`valueSchemaSpecToJsonSchema`/`validateArgs`（`z.core.ToJSONSchema` 属 typert 的 RPC schema，不用于工具参数）。
2. **手写 JSON Schema**：直接 `[tool].parameters = { type:'object', properties:{…}, required:[…] }` 并实现 `execute/output`，`ctx.tools.register` 不过问 shape。

### 5.3 审批与拒绝语义

- 前置决策 `PreToolDecision`：`{kind:'allow'}`、`{kind:'deny', reason, info?}`、`{kind:'cancel'}`、`{kind:'ask', reason?, displayReason?}`（`dsh-tools/src/contracts.ts:481-485`）。`ask` 只有在审批服务返回 `allowed-once` 时才执行，否则拒绝；**没有审批服务时 `ask` 自动变成拒绝**（`dsh-tools/src/events.ts:8-18`）。
- 单调守卫 `ctx.tools.guard(guard)` 在 pre-execute 全部监听器之后、工具体之前运行，只能否决不能放行，因此监听器顺序无法把拒绝翻回允许（`contracts.ts:509-524`）。
- 审批服务：`ApprovalOutcome = 'allowed-once'|'rejected'|'cancelled'|'unavailable'`，调用方对后三者一律拒绝；会话策略 `'ask'|'never'`，`never` 在任何应答者之前确定返回 `rejected`；`ctx.approval.request(req)` 要求会话处于**未结束的轮次**，并把 `approval/asked`+`approval/decided` 写进日志（`dsh/docs/subsystems/approval.zh.md:21-46,86-88`）。
- 后置决策 `PostToolDecision`：`{kind:'accept', content?|value?, additionalContexts?}` 或 `{kind:'block', feedback, info?, additionalContexts?}`（`contracts.ts:492-495`）。`block` 把纠正性反馈变成错误结果。
- 失败统一走 `ToolErrorInfo {name, code, reason?}`；取消码是 `ABORTED`/`ABORTED_BEFORE_DISPATCH`（`contracts.ts:370-380`）。

## 6 提示词

### 6.1 order 常量表（`dsh-system-prompt/src/index.ts:192-246`）

`SECTION_ORDERS`（节名 → 数值）：`HARNESS_IDENTITY -1000`、`DEPLOYMENT_PERSONA_PREFIX 0`、`PLAN_POLICY 500`、`TEAM_POLICY 600`、`PTC_ONLY 800`、`FILE_REFERENCE 900`、`TOOL_BASH 1000`、`TOOL_PWSH 1010`、`TOOL_READ 1100`、`TOOL_WRITE 1200`、`TOOL_EDIT 1300`、`TOOL_APPLY_PATCH 1350`、`TOOL_GLOB 1400`、`TOOL_GREP 1500`、`TOOL_JOBS 1600`、`TOOL_PTY 1700`、`TOOL_PTY_PANEL 1710`、`TOOL_WEB_SEARCH 2000`、`TOOL_WEB_FETCH 2100`、`TOOL_LSP 2200`、`TOOL_SESSION_QUERY 2300`、`TOOL_GOAL 2400`、`TOOL_SCHEDULE 2500`、`TOOL_WORKFLOW 2600`、`TOOL_RALPH 2700`、`TOOL_SUBAGENT 2800`、`TOOL_REPORT 2900`、`TOOL_COMPUTER_USE 3000`、`MCP_SERVERS 3100`、`TOOLS_SDK 5000`、`DELIVERABLE_FILE_REFERENCES 9000`、`STRUCTURED_OUTPUT 9900`、`HARNESS_SOURCE 10000`、`WEB_SURFACE 10100`、`DEPLOYMENT_PERSONA_SUFFIX 10200`。

`CONTEXT_ORDERS`：`WORKING_DIRECTORY 100`、`SANDBOX_POLICY 110`、`APPROVAL_POLICY 115`、`SUBAGENT_DELEGATION 120`、`HARNESS_SOURCE 200`、`WEB_SURFACE 210`、`PLUGIN_CLIS 220`。

注册时若不想硬编码数值，可 `ctx.systemPrompt.getSectionOrder('TOOL_GOAL')` / `getContextOrder('WORKING_DIRECTORY')`（`:576-586`）。天工自定义段建议落在 `9500`（`DELIVERABLE_FILE_REFERENCES` 与 `STRUCTURED_OUTPUT` 之间）或 `10050`（`HARNESS_SOURCE` 之后），并且**不要**去挤 `STRUCTURED_OUTPUT` 附近——那一段由结构化输出插件独占。

### 6.2 section 与 context 的字段与生命周期（`dsh-system-prompt/src/index.ts:52-121`、`dsh/docs/subsystems/system-prompt.zh.md`）

- `section({name, order, text, interpolate?, complete?, replacement?, retirement?})`：`text` 可为 `(AssembleContext) => string`，`{{variable}}` 会插值（`interpolate:false` 关闭）。同名来源由**最近作用域**取胜，同作用域内最后注册取胜；dispose 后揭示下一个活定义。
- `complete: true`：把该段当作**完整系统提示词**，组装仍跑完 waterfall 以便解析工具/变量，然后把这一段恢复成唯一段落。**两个生效的 complete 段会让组装失败**；注册了 complete 的作用域里，`system-prompt/assemble` 监听器无法增补或替换提示词（`dsh-system-prompt/src/index.ts:232`、`dsh/docs/subsystems/system-prompt.zh.md:48`）。
- `replacement`：文本变化时插到新文本前的裁剪通知；`retirement`：没有可见注册后发给曾接收过该段的会话的退役通知（省略则自动生成一句）。三者都通过 `SystemUpdate`（`system/message` 写入）落到会话。
- `context({name, order, text, interpolate?, required?})`：动态运行时上下文，实现为**持久的 user-role 快照**，order 升序拼接；`required:true` 在可选运行时上下文被抑制时仍保留，同名重复注册直接抛错。`variable(name, provider)` 用 `[a-z][a-z0-9_]*` 命名、作用域内遮蔽全局；`tools(provider)` 注册工具 schema provider，返回保留名 `TOOL_ORDER_REST`（`'<unlisted-tools>'`）会让组装失败。
- `agent.ctx` 上注册＝agent 局部：贡献随该 agent 的 scope 回滚，且之后拒绝注册（`dsh-agent/src/runtime-types.ts:202-203`）。天工若要「只对某个会话加规则」，就在 `agent/created` 拿 `agent.ctx` 注册；要全局就在插件 `apply` 里注册。

### 6.3 压缩/恢复时的重建

压缩写入 `compaction/start|summary|prune|end` 四个仅日志事件，摘要本身以带 `surfaceOp: {op:'replace'}` 的 user 消息落地，替换被遮蔽的节点（`dsh/docs/subsystems/compaction.zh.md:11-19`）。系统消息不在压缩时重建：`PromptAssembly.systemUpdates(retry)` 拿「捕获的段」与会话已提交文本比对，压缩后的下一次模型尝试提交一次**完整重置**（清空后续系统节点、用整份提示词替换头节点）作为后续比较的基线；`retry=true` 时只返回压缩要求的重建（`dsh-system-prompt/src/index.ts:180-190`、`dsh/docs/subsystems/system-prompt.zh.md:48`、`dsh/docs/agent-lifecycle.zh.md:86-88`）。所以天工的段只要注册仍在，压缩后会自动重新进提示词，不需要自己写恢复逻辑。

## 7 技能

### 7.1 `ctx.skills`（`dsh/docs/subsystems/skills.zh.md:282-338`，与 `cordis_inspect` 一致）

| 方法 | 语义 |
|---|---|
| `registerProvider(create: (control: SkillProviderControl) => SkillProvider): () => void` | 在 `apply()` 内同步注册；提供方按调用方 scope 分层（preset 挂载落该层，宿主插件落全局层）；fiber dispose 自动注销并清缓存 |
| `register(skill: SkillRegistration): () => void` | 注册 runtime 技能；同层同名先到先得，后来者拿到 no-op disposer |
| `list(options?): Promise<SkillSummary[]>` / `snapshot(options?): Promise<{skills, complete}>` / `get(name, options?): Promise<SkillDefinition \| undefined>` | 选项 `{cwd, host, scope, signal}`；`get` 每次回调胜出提供方重读正文，不缓存 |

`SkillSummary` 必填 `name/description/invocation/source/provider`，可选 `path/whenToUse/resourceBase`；`invocation` 省略默认 `{modelInvocable:true,userInvocable:true}`（`dsh-skill/src/index.ts:28,468-472`）。校验只有三条：name 匹配 kebab、description 非空、invocation 合法（`dsh-skill/src/index.ts:766-770`）。

### 7.2 程序化注册（最小可照抄）

```ts
export const name = 'tiangong-skill'
export const inject = ['skills']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.skills.register({
    name: 'tiangong-build',
    description: '一句话路由描述，模型只在目录里看到这个。',
    content: '完整 Markdown 正文…',
    resourceBase: { kind: 'directory', path: 'C:/abs/assets' }, // 可选
  }), 'tiangong-skill')
}
```
带 `resourceBase` 的官方范例见 `dsh-skill-badge/src/index.ts:17-60`。变更通知是 `skills/change`（无参 emit），消费方自行重查（`dsh/docs/subsystems/skills.zh.md:366-385`）。

### 7.3 文件系统提供方（`dsh-skill-filesystem`）

- `customSkillDirs`（默认 `[]`）：每项经 `node:path.resolve()` 后生效，即**相对宿主进程 cwd**，不是会话 cwd；rank 300，位于项目根之后、用户根之前（`dsh-skill-filesystem/src/index.ts:21,202`）。生效根优先级：`100 <projectRoot>/.dsh/skills`、`200 <projectRoot>/.agents/skills`、`300 customSkillDirs`、`400 <dshHome>/skills`、`500 <agentsHome>/skills`、`600 bundled`；项目根＝最近含 `.git` 的祖先，否则 cwd（`dsh/docs/subsystems/skills.zh.md:64-77`）。
- 扫描**只列根的直属子项**：目录→`<dir>/SKILL.md`；平铺 `.md` 文件→该文件；`**/SKILL.md` 不递归（`dsh-skill-filesystem/src/discover.ts:219-240`）。
- `SKILL.md` frontmatter 只认：`name`（必填 kebab）、`description`（必填）、`whenToUse?`、`metadata?`、`disable-model-invocation`、`user-invocable`（严格布尔，接受 `true/false|yes/no|on/off|1/0`）。旧键 `disableModelInvocation`/`modelInvocable`/`userInvocable` 命中即抛错并丢弃整个 skill。**没有 `allowed-tools`**（`dsh-skill-filesystem/src/index.ts:984-1022,1120-1136`）。
- 资源目录：提供方只给基底，不枚举资源；工具结果渲染 `Base directory for this skill: <path>`，由模型自己按需读 `references/`、`scripts/`、`assets/`（`dsh-tool-skill/README.zh.md:200-205`）。

### 7.4 可见性与“/skill”

- 目录由 `dsh-tool-skill` 在 `agent/pre-step` 生成一条持久的 user-role `<available_skills>` 消息，只含 `name` 与截断后的 `description`（上限 `catalogDescriptionMaxLength`，默认 500）（`dsh-tool-skill/src/index.ts:68-79`、`dsh-tool-skill/README.zh.md:115`）。
- 配置两项：`catalogDescriptionMaxLength`、`excludedSkills`（确切名称数组，非 kebab 直接抛 `RangeError`）。`excludedSkills` 同时过滤目录、`skill` 工具按名加载、用户 `/name` 调用三处（`dsh-tool-skill/src/index.ts:176,222,258`）。
- **没有 `/skill` 斜杠命令**（`ctx.commands` 注册表里没有任何 skill 条目，`dsh/docs/subsystems/commands.zh.md` 全文无此段）。用户显式入口是 `/name` 手势：pre-step 扫描已认领的用户消息，发现指名工作区可调用 skill 的 token，就把同一份 `<skill_content>` 作为 user 角色指令上下文注入（`dsh-tool-skill/README.zh.md:49,90,251`）。两个开关配合：`disable-model-invocation` 只留用户入口，`user-invocable: false` 只留模型入口。

## 8 客户端插件与界面

### 8.1 `dsh.client` 清单（`dsh-client-modules/src/client/manifest.ts:238-258`）

`dsh.client` **只有四个字段**：`platform`（必填，文档口径 `web`）、`inject`（须先于本行到达的包名）、`external`（基座之外的精确模块请求）、`immediately`（第一阶段预取）。**没有 `client.js` 路径字段**——入口唯一来源是 `exports["./client"]`，接受字符串或 `{default: string}`（`dsh-client-modules/src/index.ts:221-231`）。

```json
{ "exports": { ".": "./lib/index.js", "./client": "./lib/client.js" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" },
           "client": { "platform": "web", "immediately": true,
                       "inject": ["@deepseek-ai/dsh-client-ui-conversation"] } } }
```
（对照本机实例：`dsh-experimental-client-ui-stats/package.json:16-39`。）

- 必须先构建；缺产物会让该行激活失败并提示构建（`dsh-client-modules/README.zh.md:67`）。
- 脚本是 lazy-CJS：只登记 `id` 与 `factory(require)`，副作用留到 materialize；React 直接 `require('react')`，由模块表提供，**不要自带第二份**（`dsh-agent-preset/skills/dsh-doc/references/ui-plugin.md:7-11`）。
- 不强制单文件：同包分片 `require.async('./client.<name>.js')` + `deps` 受支持（`dsh-client-modules/README.zh.md:43`），但产出该格式的 tsdown 预设在 `packages/client/tsdown.client.ts`，**不随包发布**，仓库外要自己复刻（`dsh/docs/cookbook/adding-a-settings-card.zh.md:60`）；客户端半边只挂在「说明符恰为裸包名」的 Loader 行上，子路径行没有半侧。

### 8.2 注册组件（`dsh-client-ui-slots/src/client/index.ts:869-893,1187-1216`）

`ctx.slots.inject(key, callback)` + `ctx.slots.register(options, Component): () => void`；options 公共字段 `name`、`label`、`children`、`store`、`locale`、`inject`、`registrant`，再按 kind 加 `id`+`order`(list) / `key`(keyed) / `select`(chain) / `id`+`key?`+`order`(hoc)；`priority` 是同一 cell 的**遮蔽等级**（升序、默认 0、最小者渲染），`order` 是**渲染顺序**，两者别混（`dsh-client-ui-slots/src/client/index.ts:808-852`）。

```js
return { inject: ['slots'], apply(ctx) {
  ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock', id: 'tiangong', order: 5,
  }, DockComponent))
} }
```
- 向未声明的 slot 注册直接抛错；同一 cell 同一 `priority`（默认 0）二次注册抛错；`list` 缺 `id`、`keyed` 缺 `key`、`chain` 缺 `select` 均抛错。
- 组件从声明推导 props、**永不接收 `ctx`**；实测 `conversation.composer.bar` 的标准 props 含 `useTheme/useResource/useProjection/useRemoteAccess/useSessions/useWorkspaceAccess/usePanelInfo/useMediaQuery/useMobile/useSessionStatus/sessionId/useSession/useConversation/useInput/inputActions`（`dsh/docs/subsystems/slots.zh.md:134-174`）。带 `replaceRisk: shadows-shipped-ui` 的格（`single`、已占用的 `keyed`）是替换点，增量扩展用新 list id 或未占用 key。

### 8.3 天工要用的 Slots（`cordis_inspect{platform:'client',provider:'Slots',method:'listSubTree'}` 实测 + `dsh/docs/subsystems/slots.zh.md:196-288`）

| 区域 | 代表 slot | kind / scope |
|---|---|---|
| 左栏 | `sidebar.footer.action`、`sidebar.session.row.trailing`、`sidebar.workspaces.session.row.action` | list / root |
| 会话头 | `conversation.session.header.actions`、`.utilities`、`.views.actions` | list / session |
| 消息区 | `conversation.chat.turnTail`、`.assistant-actions`、`.user-actions`、`.markdown.fence`、`.node` | list / hoc(key=围栏语言) / keyed |
| 工具卡 | `tool.call.toolview`（key=工具 wire 名，**自定义工具也可占**） | keyed / session |
| 输入区 | `conversation.composer.bar`(single) 下的 `conversation.input.left`、`.right`、`.overlay`、`conversation.composer.dock` | list / session |
| 右栏 | `sidebar.right.pane.tab`、`sidebar.right.pane.tab.title`（key=Tab 类型 id） | keyed / session |
| 会话面板 | `conversation.chat.aside`(single) → `conversation.session.panel.section`(list) → `environment.row`(list)、`section.actions`(keyed)、`activity.item.{status,details,content,actions}`(keyed)；设置页另用 `settings.section`、`settings.section.icon`（list / root，见 §8.6） | session |

右栏和会话面板是**两棵不同的树**，别混用。右栏是 Tab 注册制：`ctx.sidebarRightTabs.register({id, kind, patterns?, priority?, canOpen?, title, keepMounted?, guide?})` + keyed slot；`priority` 取 `extension`（缺省最高）/`builtin`/`fallback`；打开用 `ctx.sidebarRight.openTab(kind, options?)`，正文经框架注入的 `useTabInfo()` 取 `{sidebar:{expanded,fullscreen}, panel:{id,isFloating}, tab:{id,visible,navigation,actions}}`（`dsh/docs/subsystems/sidebar-right.zh.md:36-112`）。

### 8.4 宿主数据怎么送到客户端（按可行性排序）

| 路径 | 可行性 | 写法 |
|---|---|---|
| `wire.view`（Session 投影） | 可行，限会话内派生状态 | Host：`ctx.sessionProjections.register({key, stateSchema, stateVersion, init, apply, wire:{viewSchema, view}})`；Client：`useProjection('<key>')`（`dsh-session-projection/README.zh.md:36-58`） |
| `webServer` 路由 + 同源 `fetch` | 可行，最通用 | Host：`ctx.webServer.register({kind:'exact', path:'/tg/api', resource})`（返回 disposer，重复 `(kind,path)` 抛错，`auth` 默认 `required`）；Client：`fetch('/tg/api')`（`dsh/docs/subsystems/web-server.zh.md:11-53,120,438`） |
| `@Remote` / `ctx.remote.<ns>` | **仓库外基本不可行** | 需要 typert 生成器产出 `lib/typert.remote-client.*` 再由 `dsh-api-remotes` 装配，Client 不会在运行时发现 Host 的 Remote 定义（`dsh/docs/api-gateway.zh.md:112-136`）；另有 `ctx.resources`+`useResource`（`dsh-resource://<protocol>/…` 地址，`open()` 产出 `RemoteResult` 帧）可用（`dsh/docs/subsystems/client-resources.zh.md:24-55`） |

### 8.5 主题 token（`cordis_inspect{platform:'client',provider:'Theme',method:'listTokens'}` 实测）

`listTokens` 当前返回 14 项，全部 `valueType: "CSS color"`、`requiresLightAndDark: true`：`--dsw-alias-bg-base`、`--dsw-alias-bg-layer-1`、`--dsw-alias-bg-layer-2`、`--dsw-alias-bg-overlay`、`--dsw-alias-border-l1`、`--dsw-alias-border-l2`、`--dsw-alias-brand-primary`、`--dsw-alias-label-primary`、`--dsw-alias-label-secondary`、`--dsw-alias-state-{error,idle,success,warn}-primary`、`--dsw-specific-sidebar-fill`。

- 命名约定：`--dsw-alias-*` 语义别名（浅/深成对）、`--dsw-specific-*` 组件专用、`--dsh-*` 尺度与字号（`dsh-client-ui-theme/README.zh.md:68-92`）。
- CSS 里直接 `background: var(--dsw-alias-bg-layer-1)`，不要自己管理主题状态；需要分支时 `useTheme(selector)`（先 inject `theme`），明暗只判 `snapshot.active.colorScheme`。注意 `listTokens` ≠ 全部 `--dsw-*`：文档还用 `--dsw-alias-card-fill`、`--dsw-alias-menu-group-header-fill`、`--dsw-alias-toast-bg` 等不在返回里的 token。

### 8.6 设置页插槽

`settings.section`（list / root）由 `settings.section.view` Factory 渲染，同一 `id` 同时出现在设置面板与插件页；owner props 只有 `{close()}`，`label` 是随语言重读的 thunk（`dsh-client-ui-settings/src/client/contract/slots.ts:23-27,67-88,172-183`）。

```js
ctx.slots.inject('settings.section', () => ctx.slots.register({
  name: 'settings.section', id: 'tiangong', order: 60, label: () => t('nav'),
}, TiangongSettings))
```
导航图标用 `settings.section.icon`，`id` 必须与 section 相同，组件收 `{size, active}`。现有 `id/order` 实测：`account -10`、`general 0`、`models 10`、`agent-presets 20`。自定义「常规」分组要声明合并 `settings.general.group.<id>.item` 到 `SlotMap`（内置六个分组 key 见 `contract/slots.ts:105-132`）。读写设置用 `ctx.configForms.get(entryId)` + `set/unset/mutate`（`dsh-client-ui-settings/README.zh.md:32-36`）或 Remote `settings.describe/update/replace/mutate`。

## 9 配置持久化与设置页

### 9.1 Config schema（schemastery）

```ts
export interface Config { retries: Volatile<number> }
export const Config = z.object({ retries: z.number().step(1).min(0).default(3).volatile() })
export function apply(ctx: Context, config: Config): void { /* 读：config.retries.get() */ }
```
需要「改完即时生效、不重启插件」的字段标 `.volatile()`，读取用 `.get()`，类型侧写 `Volatile<T>`；可监听 `loader/volatile-update` 做响应（`dsh/docs/cookbook/adding-a-settings-card.zh.md:9-30`）。

### 9.2 `ctx.settings` 不是注册表

`SettingsForms` 只有 `configure(presentation, owner?)`、`prepareDocument()`、`describe(options?)`、`update(ns, patch, rev?)`、`replace(ns, section, rev?)`、`mutate(ns, ops, rev?)`（`dsh/docs/subsystems/settings.zh.md:52-98`）。**没有 `register`**：表单由活动 profile 行的 volatile Config 自动投影，一行 id 一张表单，无需注册。

### 9.3 加一张设置卡片＝注册客户端 slot

真正做法是 §8.6 的 `settings.section` 注册（官方实例 `dsh-client-remote-connection/src/client/index.ts:153-161`）；卡片里读写配置走 `ctx.configForms.get(entryId)` + `set/unset/mutate`。

### 9.4 写配置必须过 config editor

```js
const entry = ctx.fiber.entry
const editor = ctx.get('configEditor')
await editor.edit(entry, current => ({ ...current, field: value }))
```
写回的是**当前 profile 的** `cordis.patch.yml`；不要自己读写该文件，也不要从包目录向上找它。普通字段改完会重启该插件重建状态，`.volatile()` 字段原地更新。机密走 `ctx.credentials.modifyRecord()`，不要放配置（`dsh-agent-preset/skills/dsh-doc/references/configuration.md:3-12`）。

### 9.5 自己的数据落盘

`ctx.storage` 是后端注册表兼表单挂载点（`mount(form, facility)` / `form(form)`）；`dsh-storage-json` 的 `root` 必填，base 把它设为 `dshHomePath('storages')`（`dsh-base/cordis.patch.yml:196-199`），即 `$DSH_HOME/storages`。

## 10 后台任务与调度

### 10.1 `ctx.timer`（`cordis-plugin-timer/src/index.ts:4-146`）

```ts
ctx.timer.timeout(cb, delay): () => void      // 也有 timeout(delay): Promise<void>
ctx.timer.interval(cb, delay): () => void     // 也有 interval(delay) 异步迭代器
ctx.timer.throttle(cb, delay, noTrailing?): ((...a) => void) & { dispose(): void }
ctx.timer.debounce(cb, delay): ((...a) => void) & { dispose(): void }
```
`setTimeout`/`setInterval` 只是 `@deprecated` 别名。全部经 `ctx.effect` 建立，**fiber 卸载自动 clear**；promise 形态在 dispose 时 reject `Context has been disposed`。前提是 timer 插件已挂载。

### 10.2 `ctx.jobs`（`dsh-jobs`，`cordis_inspect:host/Service/jobs`）

`start(spec): JobId`、`list(caller?)`、`get(id, caller?)`、`read(id, caller?)`（消耗游标）、`readAt(id, from, caller?)`、`kill(id, caller?, reason?)`、`wait(id, timeoutMs, caller?, signal?)`、`remove(id, caller?)`、`attachController(name)`。`JobSpec = {kind, label, owner?, toolCall?, outputLimitBytes?, output?, run(job): JobHooks}`；`JobHandle = {id, append(text, {channel?, gapBefore?}), updateProgress(line)}`；`JobHooks = {cancel(reason?), done: Promise<JobOutcome>}`；`JobView.status ∈ running|stopping|completed|killed|failed`（`dsh/docs/subsystems/jobs.zh.md:88-171,283-321`）。**没有 controller 时 `start` 直接抛 `JOB_CONTROLLER_UNAVAILABLE`**，controller 由 `dsh-tool-jobs` 用 `attachController('tool-jobs')` 附加（`dsh-jobs-local/src/index.ts:217-224`、`dsh-tool-jobs/src/index.ts:314`）；模型面工具是 `job_output`/`job_list`/`job_kill`。

### 10.3 `ctx.schedule`（`dsh-schedule`，`cordis_inspect:host/Service/schedule`）

`create(request, actorSessionId?, signal?)`、`list(request?)`、`catalog()`、`view({id})`、`history({id, limit, before?})`、`edit(request, actorSessionId?, signal?)`、`deleteInactive()`、`run({id}, signal?)`、`deliveryLimits()`，以及 source 摄入 `submit(id, candidate)`。`timing` 判别联合：`after`/`at`/`every`(≥60s)/`daily`/`weekly`/`cron{expression,time_zone}`/`rrule`（`dsh-schedule/src/types.ts:335-342`）。rrule 恰好两行：`DTSTART`（`...Z` 或 IANA `TZID`，拒绝浮动时间）＋`RRULE`；`COUNT` 1..1000 且不能与 `UNTIL` 共存，拒绝 `SECONDLY`（`dsh/docs/subsystems/schedule.zh.md:74-80`）。持久化：`<DSH_HOME>/storages/schedule.json`（JSON 后端）或 SQLite `u_schedule_tasks`（`dsh-schedule/README.zh.md:82`）。事件 `schedule/changed`（无参）+ waterfall `schedule/resolve-agent(sessionId, next)`（`dsh/docs/subsystems/schedule.zh.md:302-329`）。同任务最小投递间隔 60 秒。

### 10.4 卸载清理的统一写法

```ts
ctx.effect(() => () => { void disposeAll() }, 'tiangong teardown')            // 同步清理
ctx.effect(async () => { const h = await ready(); return async () => { await h.close() } }, 'tiangong init')
ctx.effect(() => ctx.skills.register(skill), 'tiangong skill')                // 注册即返回 disposer
```
范例：`dsh-jobs-local/src/index.ts:203`、`dsh-skill-filesystem/src/index.ts:163-169`、`dsh-schedule/src/index.ts:299-320`（composite effect）。跨 fiber 的清理要挂到确切 owner 的 scope：`owner.ctx.effect(() => async () => disposeOwned(owner), 'jobs.ownerCleanup()')`（`dsh-jobs-local/src/index.ts:664-668`）。timer 自身已自动清理。

## 11 命令注册

`ctx.commands.register(definition): () => void`，返回精确的反注册 disposer（`dsh/docs/subsystems/commands.zh.md:137-143`）。

- definition：`name`（小写、**不带**前导 `/`）、`description`、`definitionId?`、`input?: {hint, attachments?}`、`recordInput?`（默认 true，令 `command/run` 记 rawInput）、`handler(invocation)`；invocation 为 `{commandId, agent, rawInput, attachments, signal}`，`rawInput` 是命令名之后的原样文本。
- 返回 `{kind:'success', text?, sourceEventSeq?}` 或 `{kind:'error', text}`，由派发的 UI 直接渲染——**不是工具结果、不进模型历史**（`commands.zh.md:61-93`）。
- 服务方法：`list(agent)`、`find(agent, name)`、`execute(agent, line, attachments, signal)`；`command/run` 先写、`command/done` 结算后写；注册/注销合并成 `commands/change`（`commands.zh.md:143-219`）。
- UI 链路：输入框解析 `/name` → `dsh-client-ui-commands` 调 `ctx.remote.commands.execute(sessionId, line, attachments)`（`dsh-client-ui-commands/src/client/service.ts:405,425`）→ 落到 `CommandRuntime.execute`。
- 判断标准：不需要模型轮次的用户命令就注册在 `ctx.commands`（`dsh/docs/architecture.zh.md:161`）。

## 12 版本与兼容（`dsh/docs/upgrade-guide/README.md`）

该文件是**按“升级前版本”分节**的（`v<T>` 节＝从 vT 升到下一个版本要改的东西）。0.2.3 之后的节只有 `v0.3.0-alpha.1`（`:7-11`），所以 0.3.0-rc.1 的插件可见破坏性变更就是一条：**`@deepseek-ai/dsh-client-ui-rewind` 整包移除**，连同 `ctx.rewind` 服务、`rewind` Remote 和“撤回已发送消息”控件。天工若曾计划做消息撤回，得改用别的手段（例如 `SessionSurface` 的替换事件自行渲染）。

0.2.3 各 alpha 里对插件作者影响最大的（`:13-108`）：

| 版本 | 变更 |
|---|---|
| 0.2.3-alpha.4 | Agent 创建改为 `ctx.agents`（`dsh-agent-loop` 不再暴露工厂与 launcher 身份）；`dsh-agent-loop` 的声明式 `config.agents` 移除；`sessionActivities` → **`sessionPanelActivities`**（注册方法与条目类型都变）；Session 状态注册移入 `ctx.sessionData`；投影单元 `apply` 抛错不再让读失败而是标记 stopped（`ProjectionSnapshot` 新增 `meta`/`error`）；`sessionProjectionCache.cachedPredecessorTitle` 被 `ctx.sessionProjections.getProjectionsFromCache(header, keys, {acceptLowerFormatVersion:true})` 取代；`Current working directory` 一行移到 `dsh-working-directory-context`；exec-env → **exec-host** 改名 |
| 0.2.3-alpha.3 | `ctx.emit()` 现在跑完全部监听器并把同步错误合成 `AggregateError`；活跃 dispatch 中在轮次前被注销的监听器不再执行；`conversation.session.panel.indicator` 插槽移除；chat 节点 renderer 改由节点槽位提供 `usePresentation`；`ToolExecutionInput.parent` 变成对象（取 `parent.token`）；`ctx.sessions` 改由 `dsh-session-store` 提供 |
| 0.2.3-alpha.2 | 客户端包改动态插件（`<pkg>/client` 推荐、`immediately: true`）；**React 19**；每个 Slot 组件新增必需 `useTheme` 标准 prop；手写 Slot props 需补 responsive/document 钩子；工具执行器变根注册表；`apply_patch` 默认跟随 `edit`；`dsh-tool-office` → `dsh-tool-document`；SQLite 会话存储改每事件一行 |
| 0.2.3-alpha.1 | Node.js 需 24.22.3+ 或 26.13.1+ |

注意两点：① `engines.dsh` 必须写 `^0.3.0-rc.1`（预发布后缀敏感），否则装载返回 `incompatible-version` 并带上 `runtimeVersion` 与未满足的 `requirements`；② 目录里**没有 `v0.3.0-rc.1` 节**，0.3.0-rc.1 相对 0.3.0-alpha.1 的变更未单列——所以 rc.1 之后要按 `v0.3.0-alpha.1` 那一节理解。核对方式：升级后先读 `dsh/docs/upgrade-guide/README.md` 顶部最新节，再用 `cordis_inspect:host/Runtime/getVersion` 确认版本号。

## 附录 A 未核实清单（写到这里就是因为没读到实现）

- `SubagentRunInfo` / `SubagentRunEndInfo` / `WorkflowRunInfo` 的字段未展开：只核实了 `subagent/start|end`、`workflow/*` 的事件名、模式与参数位次。`ctx.webServer.register` 的 `WebRoute` 具体字段（`kind`/`path`/`handler`/`resource`/`auth`）只从文档与签名推断，未读类型声明全文。
- `dsh-skill` 的 `collectCacheMaxEntries` 上限语义未读实现。
- Desktop 下页面自建 `fetch()` 调 Host 路由的凭据与来源细节未核实（`dsh/docs/subsystems/web-server.zh.md:118` 只说 Desktop 用私有 IPC 交付凭据）；`conversation.session.panel.activity.item.*` 的 key 取值域也未核实（catalog 未给 `keyDomain`）。
- `host-authentication-desktop` 的确切挂载点在 Desktop 应用侧，`apps/desktop` 源码不在 asar 内。
- `dsh.client.external` 能请求 `packages/api/` 行的运行时值、但不能跨功能插件行（`dsh/docs/subsystems/web-client.zh.md:113`）——只读文档，未实测。本机 `@deepseek-ai/dsh-tool-skill`、`@deepseek-ai/dsh-skill-filesystem` 在 `cordis_inspect` 里是 `inactive`，其 Config 投影 schema 未取到，§7 的 schema 以源码为准。
- `agent/request` 虽仍存在于源码类型中，当前安装的实时事件目录里已无此事件；能否在旧版挂载未验证，建议直接不用。
