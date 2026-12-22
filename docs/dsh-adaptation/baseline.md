# DSH 适配调研基线

> 调研日期：2026-12-22
> 适用基线：TianGong main v1.10.1（d090eb2）；DeepSeek Harness 0.3.0-rc.4（desktop profile）
> 性质：可行性快照。DSH 仍是预发布版本，进入每项前要重新核实。

## 1. 调研范围与旧证据

- TianGong 侧按当前 main 工作区盘点。调研时工作区另有 98 项未提交改动（换脑／调度相关），盘点和骨架包含了这些改动所在的功能。
- DSH 侧查的是已安装 0.3.0-rc.4 的随包文档与包源码；没有使用运行中的 cordis_inspect，也没有改 profile。
- 旧的 DSH 适配提交 7f94053（TianGong 0.25.5 / DSH 0.3.0-rc.1）分支已删除，只能通过 `git show 7f94053:<path>` 读旧文档。旧证据不能作为本轮结论；其中的「55/56 场景有实现」是旧轮自评，严格口径为部分完成。

## 2. 十个一级功能板块

| # | 功能板块 | DSH 可行性粗判 | 关键边界 |
| --- | --- | --- | --- |
| 1 | 用量洞察与跨会话检索 | 可做 | 用 DSH sessionQuery／session/event 的数据重算；可自建索引与价格快照。没有 AG 的 5h／周额度。 |
| 2 | 会话剖析、三 Tab 与编队 | 可做，重写界面 | DSH 的 conversation.view 是 list，可新增视图 Tab；sidebar.panellist＋main 可加左侧面板；数据要改成 DSH 会话投影。不能沿用 AG 的 CDP／Redux 注入。 |
| 3 | 记忆与主动演进 | 可做 | 文件存储、tools、systemPrompt、skills、schedule、subagent 等都有公开扩展点；规则和校验逻辑可复用，接入层要重写。 |
| 4 | 配额守卫与会话安全护栏 | 部分可做 | 安全围栏、策略、静默 1h、审查门禁可迁；AG 配额窗口、账号／BYOK、AG 模型池不能原样。tools/pre-execute 不能改写参数。 |
| 5 | 质量门禁与领域工艺 | 可做 | 映射到 DSH 工具与事件钩子；工具名和事件映射要重写。Sculta 3D 真引擎属外部依赖，不是 DSH 接口问题。 |
| 6 | Swarm 工程蓝图与自动换脑 | 可做但最重 | 蓝图核心／CLI 可复用；宿主驱动要用 ctx.sessionController.create/prompt、会话事件、子代理 API 重写。Agent Teams 的 writeScopes 只是建议。 |
| 7 | 本地开发服务器与后台服务 | 可做 | subprocess、终端、文件系统和 UI 插槽都有公开扩展点；要改成 DSH 的界面与工具名。 |
| 8 | 天工控制台、设置与发布运维 | 部分可做 | 侧栏面板、设置、快捷键、导出可做。pluginManager.updateBundle 可显式更新，但没有 AG 式空闲静默热更新保证；没有通用系统通知 API。 |
| 9 | Google Flow 独立配额生图 | 不移植 | 依赖 Google 登录、Flow 独立配额和 AG 浏览器子代理；上一轮已列范围外。 |
| 10 | Claude／Codex 轻量适配层 | 不是 DSH 板块 | 属于其他宿主；portable 核心可复用，但需要另接 DSH。 |

骨架 0–8 是按入口与必要性重排的工作拆解，不等同于这十项原文。其中「会话剖析、三 Tab 与编队」拆到骨架 2「会话上下文」和骨架 6「编队与工程蓝图」；「控制台、设置」的骨架部分归 0，其余归 8。

## 3. DSH 0.3.0-rc.4 已核实的公开扩展面

- 宿主插件：bundle manifest 的 dsh.bundle.patch、apply(ctx, config)（可带 inject、Config）、ctx.effect／ctx.on。
- 事件：agent/pre-step、agent/created、agent/disposed、agent/turn-stopping、llm/stream、tools/pre-execute、tools/execute、tools/post-execute、tools/result、system-prompt/assemble、session/event、approval/request、user-questions/request、subagent/start、commands/change、skills/change、schedule/changed。session/event 里再按 event.type 区分 turn/*、step/*、tool/call 等持久事件。
- 工具：ctx.tools.register(defineTool(...))；可用 ctx.tools.restrict()／guard() 收紧，不能改参数。
- 提示词、技能与上下文：ctx.systemPrompt.section/context/variable、system-prompt/assemble、agent.inject()；ctx.skills.registerProvider() 或 DSH 的技能目录。
- UI 插槽：sidebar.panellist（左侧栏列表）＋同 id 的 main（主面板）、conversation.view（会话视图 tab，list）、conversation.session.panel.section（会话侧栏）、conversation.composer.dock／input.*（输入区）、settings.section（设置页）。还有 sidebar.panellist.trailing、session panel activity.* 等。
- 交互：ctx.commands.register(...) 注册斜杠命令；ctx.shortcuts 注册可改键的命令；客户端应用内 Toast 由 contextMenus.notify 提供。
- 后台与协作：ctx.schedule、ctx.jobs、ctx.subagents、可选的 ctx.agentTeams 与 Agent Teams 工具；ctx.sessionController.create(request)／prompt(request, signal)。
- 会话数据：ctx.sessionQuery、ctx.sessionProjections、session/event、Session.snapshotEvents／readEvents；TokenUsage 包含 inputTokens、outputTokens、cacheReadTokens、cacheWriteTokens、reasoningTokens；tokenMeter 用于上下文压力。tokenMeter 明确不是计费或门禁口径。
- 设置：Config schema、ctx.settings；设置页可用 settings.section、settings.general.group 等插槽；也可以让 Config 自动生成表单。

## 4. 硬边界

- **配额、价格与余额**：没有跨提供方的官方价格／配额 API。能读到 token 用量；ctx.deepseekAccount.getBalance() 仅在 DSH 账号服务可用且已登录时可用，是 DSH 平台钱包，不是 AG 的 5h／周额度。
- **工具参数**：tools/pre-execute 的决策只有 allow／deny／ask／cancel，不能改写调用参数。可以用 agent/pre-step 拒绝或替换入步消息，也可以用 tools/post-execute 给结果追加提示。
- **UI**：只能用宿主已经声明的插槽，不能像 AG 那样注入 DOM 或读其他插件 DOM。会话视图 tab 可以通过 conversation.view 新增，但完整的新视图还要实现对应的 view target／数据装配。
- **自定义 Session 事件**：不能往 Session 日志追加自定义事件类型；用 sessionProjections 或插件自己的存储。
- **Agent Teams 与多代理**：有持久 task board，但 writeScopes 只是建议，不是锁，也不会自动唤醒空闲 Agent；需要自己实现锁和调度。Host 插件可调用 sessionController.create/prompt，但是否满足自动换脑还要实测。
- **系统通知与更新**：未发现通用 OS 通知 API；pluginManager.updateBundle 可程序化更新受支持来源的插件；没有 AG 式的空闲自动热更新保证。Desktop 更新桥由外壳控制。
- **实验／profile 依赖**：experimental stats、跨会话搜索等不是每个 profile 都开启；要用当前安装组合实测。

## 5. 未核实

- 没有用运行中的 cordis_inspect 检查当前 desktop profile 的实时插槽清单。
- 没有在当前 DSH 0.3.0-rc.4 上重新跑安装、卸载、升级与真实工具链实测。
- 第三方独立 bundle 到 web Client 的 Typert 生成/装配路径需要逐项验证。
- 所有「可做」均是可行性判断，不等于已经实现或验收通过。

## 6. 每项开始前重核

- 记录 TianGong main 的 HEAD 与工作区状态；不要基于过期基线。
- 记录当前 DSH 版本（0.3.0-rc.4 是本次快照）。
- 重读本文件对应边界；DSH 预发布版本可能改接口。
- 把每项结论和证据写进 items/NN-<name>.md，再更新 progress.md。
