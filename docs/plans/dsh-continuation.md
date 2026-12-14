# DSH 适配续跑记录

本文件记录本轮 DSH 适配到当前截止点的状态，供下一次会话接着做。事实以工作树与验收表为准；验收表见 [dsh-coverage.md](dsh-coverage.md)，宿主接口手册见 [dsh-host-api.md](dsh-host-api.md)，施工映射见 [dsh-port-map.md](dsh-port-map.md)。

## 一、当前主张：实现完成，验收仍有未实测项

D0 到 D4 的实现与测试已完成，56 个编号（含 F04 范围外）全部有实现与证据，全部验收脚本可复跑：全量测试 2419 条、交付复核 9/9、安装通道 8/8 + 版本门槛拒绝、跨端记忆 17/17、隐私性能 17/17、客户端物化与插槽断言、探针 13 个子系统装配。

> 第 24 轮收尾（含补修）后的最新实测：全量测试 2464 通过 0 失败、交付复核 9/9；上一轮剩余 4 条必须修、共享层盲审首轮 4 条 Major，以及复核指出的显式 tiangongHome 剩余透传 Major 均已清零（盲审复核最终 0 Critical / 0 Major / 0 Minor，见四之二十四、四之二十五）。

**仍不能按「完全通过」汇报的项**：Desktop profile 安装与热更新、双端同时运行的并发写入、真实模型跑通一轮语义提炼、Sculta 引擎缺失导致的几何校验与四视图导出未实测、C02 三 Tab 与快捷键属宿主原生不可替换、C04 矩形树图/DNA/差分与 C06 泳道/消息流/检视器未做。
## 二、已完成并能复跑的验证

全部在隔离环境执行：临时 `DSH_HOME`、`TIANGONG_DSH_DATA`、`TIANGONG_HOME`，自建无网络 Mock LLM 适配器；未触碰本机正式 profile、真实会话、真实插件目录。

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| 全仓单测 | `node scripts/test.mjs` | 2281 通过 0 失败（含新增 DSH 用例） |
| AG 构建 | `node scripts/build.mjs` | 11 个 dist 产物正常 |
| DSH 构建 | `node scripts/build-dsh.mjs` | `packages/dsh/dist/host.mjs` 1487 KB、`client.js` 8.2 KB |
| DSH 文件路径挂载探针 | `node scripts/dsh-probe.mjs --patch .tmp/dsh-d1/patch.template.yml --task "回归" --seed-memory` | exit 0；8 个子系统装配成功；首轮请求含记忆索引；技能目录含 9 个 DSH 技能 |
| DSH 包名挂载探针 | `node scripts/dsh-bundle-probe.mjs --task "包外安装探针"` | exit 0；解包到包外 `node_modules/@tiangong/dsh` 后同样装配成功 |
| Web 宿主隔离实测 | 隔离 `--profile web --patch ... --port 60211` | `__DSH_BOOT__` 的应用 bundle 含 `@tiangong/dsh/client.js`；`/tg/api` 在已认证会话下返回 status / insights.overview / log.recent / devservers.events |

## 三、代码落点

- 共享核心改造：`src/core/resident-memory-ids.mjs`（宿主无关常驻判定）、`src/core/host-facts.mjs` 与 `host-facts-antigravity.mjs`（宿主事实提供者，守卫不再静态依赖 AG 数据库）、`src/modules/quota-guard/memory-delivery-index.mjs`（送达索引层）、`src/operations/memory-tools.mjs` 与 `jsonschema-to-zod.mjs`（MCP 与 DSH 共用记忆工具契约）、`src/operations/dev-server-tools.mjs`（开发服务器工具契约）。
- DSH 适配层 `src/hosts/dsh/`：`index.mjs`（装配）、`runtime.mjs`/`host-context.mjs`（宿主上下文、日志、配置缓存）、`events.mjs`、`session-facts.mjs`、`memory-delivery.mjs`、`guard-payload.mjs`/`guards.mjs`/`transcript.mjs`、`dev-servers.mjs`、`insights.mjs`、`console-api.mjs`/`console-ops.mjs`、`skills.mjs`、`prompt.mjs`、`tools/{status,memory}.mjs`、`content/{skills,resident-rules}.mjs`、`client/index.js`。
- 分发包 `packages/dsh/`：`package.json`（`dsh.bundle.patch`、`dsh.client`、`./client` 导出、`engines.dsh`）、`cordis.patch.yml`、`locale/{zh,en}.json`、`docs/DETAIL.md`、`icon.svg`、`index.js`、`dist/`。
- 脚本：`scripts/build-dsh.mjs`、`scripts/dsh-probe.mjs`、`scripts/dsh-bundle-probe.mjs`。
- 测试：`test/dsh-host.test.mjs`、`dsh-memory-delivery.test.mjs`、`dsh-guards.test.mjs`、`dsh-dev-servers.test.mjs`、`dsh-insights.test.mjs`、`dsh-skills.test.mjs`、`dsh-bundle.test.mjs`、`operations-memory-tools.test.mjs`、`host-facts.test.mjs`、`dev-server-tools.test.mjs`。

## 四、第二轮新增（本次续跑完成）

- **D 组费用与缓存**：`src/hosts/dsh/usage-cost.mjs`（分段计价、未定价模型单列、币种分列、价格快照缺失或格式非法时 `priced:false` 并说明）与 `cache-diagnostics.mjs`（命中率、逐日突降、推断与事实分离），控制台新增 `insights.cost`、`insights.cache`。
- **D4 主动演进**：`evolution.mjs` / `evolution-gates.mjs`，确定性线索采集、同一时间窗幂等、收件箱 approve/reject（版本冲突不覆盖）、dryRun、`ctx.timer` 排程；余额不可知时自动消耗暂停、手动入口保留。修复了共享核心对 AG 数据库的静态依赖（`evolution-engine/scan/attribution/friction-collector` 改走 `host-facts`，新增 `src/core/ls-loopback.mjs`），`build-dsh` 门禁恢复通过。
- **宿主设置投影**：`host-settings.mjs` 把 5 个开关（总开关、即时记忆、记忆送达、自动提炼、开发服务器工具）注册进宿主设置服务，白名单以外不写入；宿主设置服务缺失时静默降级。
- **装配修复**：`evolution` 子系统的定时器改为 `ctx.inject(['timer'])` 懒注入，此前直接读 `ctx.timer` 会导致该子系统装配失败（隔离探针已复测为 10 个子系统全部装配成功）。
- **记忆台与语义提炼回合**：`memory-console.mjs` 复用 `memory-console-rpc` 的记忆台/技能/规则/导入方法并通过 `/tg/api` 实测；`evolution-semantic.mjs` 提供回合创建、执行器注入、导入与幂等（同一 runId 不重复建回合）。
- **语义提炼执行器**：`evolve-engine.mjs` 用 `agents.create` 建隔离会话（cwd 指向回合目录、不带历史、模型路由取默认模型服务），`whenIdle` 等待、超时取消、结束回收；协议分区改为只替换天工自己的 section（不再整体覆盖系统提示，避免模型丢失工具说明）。
- 全量测试：2326 通过 0 失败（新增 `test/memory-delivery-index-isolation.test.mjs` 门禁，断言索引层打包不含 AG 数据库且公共符号仍是同一份实现）。
- **DSH 设置投影**：`runtime.mjs` 的 `projectSettingsForDsh` 把 AG 专属能力（CDP 自动开启）置为关闭并标注固定 Gemini 模型绑定不适用，原对象不被修改。

## 四之二、第三轮新增（本轮续跑）

- **复审与硬约束**：`evolution-review.mjs` 提供整组复审（版本冲突整组零写入）、规则补丁审批与撤销（哈希不符拒绝、原件被改保留原件）、守卫选项（缺数据时 `supported:false`）；控制台新增 7 个 `evolution.*` 操作。
- **客户端组件**：`client/{api,memory-panel,cost-panel,evolution-panel}.js`，设置页挂「天工」（状态/用量/费用/缓存/演进/日志/开发服务器），会话面板挂「记忆」分栏；新增 `test/dsh-client-materialize.test.mjs` 用 vm 复刻宿主模块表语义，真正物化 `factory(require)` 并断言只请求 `react`。
- **构建修复（重要）**：`scripts/build-dsh.mjs` 的客户端外壳此前缺少 `module`/`exports` shim，物化时会抛 `module is not defined`；现已按宿主官方客户端包写法补齐，并在 `test/dsh-client-materialize.test.mjs` 里锁死。
- **客户端健壮性**：`apply` 在插槽服务或某个插槽不存在时只跳过该入口，不再整体抛错。
- 全量测试：2342 通过 0 失败。

## 四之三、第四轮新增（本轮续跑）

- **安装与升级通道（A05、G05）**：新增 `scripts/dsh-install-check.mjs`，在隔离 DSH_HOME 上走宿主自己的插件通道完成「安装 → 组合里出现 tiangong 行 → 起 web → `/tg/api` 返回 10 个子系统 → 卸载 → 行消失 → profile 清单清空」，7 项断言全通过。
- **分发包（A05）**：新增 `scripts/build-dsh-release.mjs`（`npm run build:dsh:release`），产出 `release/dsh/tiangong-dsh-<version>/` 与逐文件 SHA256 清单，并自检不含 `skills/flow-image` 与 AG 的 `rules/AGENTS.md`；AG 侧 `npm run build:release` 仍产出 30 个文件的 `tiangong-v0.25.5.bundle.gz`（含 flow-image，符合 I04）。
- **跨端记忆（I01 单侧 + 跨侧）**：`scripts/dsh-cross-host-check.mjs` 用两次真实 DSH 会话与 AG 的 `dispatchHookEvent` 验证双向保存与送达，17 项断言全通过。
- **隐私与性能（I03）**：`scripts/dsh-privacy-perf-check.mjs` 17 项全通过；顺带修掉两处真实缺陷——宿主日志漏脱敏 Bearer/JWT（改为先走统一凭据规则再走敏感字段规则）、DSH 侧送达索引不会自建（新增 `memory-index-sync.mjs`，缺失或刚写过记忆时按需重建）。apply 冷启动中位约 15 ms。
- **死代码清理**：删除无人调用的 `src/hosts/dsh/memory-delivery.mjs`，注入消息构造统一到 `context-message.mjs`。
- 全量测试：2352 通过 0 失败。

## 四之四、第五轮新增（本轮续跑）

- **安装与版本门槛（A05、G05）**：`scripts/dsh-install-check.mjs` 支持 `--package` 与 `--version-check`；从**分发包目录**安装同样 8/8 通过；把 `engines.dsh` 改成 `^9.0.0` 后宿主要在安装阶段直接拒绝（exit 1、`nothing was installed`、给出放行命令），实测符合。
- **提交门禁与按需注入（E02、E07）**：`test/dsh-guard-commit.test.mjs` 用临时 git 仓库验证「暂存 `sk-proj-` 与私钥块时拒绝提交、干净提交放行、`#skip-hygiene` 逃生口生效」，并验证 `/ui-craft` 触发 pre-step 按需注入（来源 system-prompt）。
- **检索与编队面板（C06、C07）**：`client/search-panel.js`（跨会话检索、分页游标、三态空态、一键清空）与 `client/fleet-panel.js`（祖先/当前/后代树、来源与委派深度、缺失字段明确标注、节点与深度截断）；会话面板现有「记忆」「检索」两个分栏。
- **测试断言口径修正**：`test/dsh-client-ui.test.mjs`、`test/dsh-client-materialize.test.mjs` 从「按注册数量/顺序」改为「按 name+id 查找」，强度不变（找不到即失败）。
- 全量测试：2359 通过 0 失败。

## 四之五、第六轮新增（本轮续跑）

- **兜底补记（B03）**：`memory-capture.mjs` 复用共享意图识别与提案构造；命中「记一下/记住/免得下次」且本轮没有 `memory_*` 写入时，在收尾阶段生成一次待审提案（同轮不重复、已有写入不生成、纯讨论不生成）。
- **策略清单与诊断导出（B10、G04）**：`policy-console.mjs` 输出全局/画像/仓库/本机四层策略与覆盖项、项目自检清单；`diagnostics.mjs` 输出有界、已脱敏的诊断包并自带 `assertNoSecrets` 自查；设置页新增「策略与清单」一节。
- 全量测试：2366 通过 0 失败；分发包重新生成并从包目录安装验证 8/8 + 版本门槛拒绝。

## 四之六、第七轮新增（本轮续跑）

- **角色配表（D06）**：`roles.mjs` 把主力/审查/视觉/实施/修复/监控/只读调研七个角色映射到宿主当前可用模型与预设；别名（auditor/L1/L2 等）可解析；无模型服务时全部标注降级但不阻塞，只有一个模型时全部角色仍可执行；控制台 `roles.list` / `roles.resolve`。
- **常驻规则逐节映射（E09）**：`content/rules-map.mjs` 给出 AG 九节规则的 DSH 处置（常驻 4 节、按需 3 节、整节排除 2 节——第三方池与 Google Flow），并有测试锁住「只有这两节被整节排除」；控制台 `rules.map`。
- **交付复核（I04）**：`scripts/dsh-delivery-check.mjs`（`npm run check:dsh`）9/9 通过：版本一致、DSH 包不含 flow-image 与 AG 规则、宿主产物无 Antigravity/Google 引用、客户端按模块表登记、AG 发布包 30 文件含 flow-image、分发包 10 文件、文档齐备、缓存声明存在、安装通道可复跑。
- 全量测试见下一轮开头复跑结果。

## 四之七、第八轮新增（本轮续跑）

- **文件与命令视图（C05 只读部分）**：`file-activity.mjs` 从会话事件抽取改动文件与执行命令，支持按时间/路径/状态排序与按路径/工具分组，命令 400 字符、错误 300 字符、单路径 200 条上限并标记截断；越界路径只标 `outsideWorkspace` 不展示内容；控制台 `files.activity`，设置页新增「文件与命令」一节。
- **恢复与旧数据（I02 部分）**：`test/dsh-recovery.test.mjs` 验证旧版配置可读、损坏索引自愈（新增 `corrupt` 重建分支）、陈旧锁可接管；损坏索引不再被当成「新鲜」复用。
- 交付复核 9/9、安装通道 8/8 + 版本门槛拒绝，分发包重新生成。

## 四之八、第九轮新增（本轮续跑）

- **记忆水位与归档（H02）**：`memory-maintenance.mjs` 复用共享 `runMemoryHealthAdjustment`，按 6 小时尝试、共享实现按日去重；开关与总开关/演进开关联动，timer 通过 `ctx.inject(['timer'])` 懒注入，卸载回收；控制台 `memory.maintenance.status/run`。
- 隔离探针日志确认排程生效；4 条用例覆盖同日去重、关闭不排程、回调触发与回收、控制台入口。

## 四之九、第十轮新增（本轮续跑）

- **账号余额与预算提醒（D02/D03）**：宿主 `deepseekAccount.getBalance` 是唯一可靠余额来源，`balance.mjs` 把它归一成「充值/赠送钱包」并在取不到时明确不可知（不按 0 算）；守卫 pre-step 仅在**配置了预算且余额可得**时，跌破阈值追加一条提醒，同币种一次、回升后重新武装；控制台 `balance.snapshot`。插件配置新增可选 `budget.cny` / `budget.usd`。
- 宿主服务清单实测确认 `agentTeams`（任务依赖）、`workspaceChanges`（文件差分）、`tokenMeter`（上下文压力）、`commands` 均可用，C02/C04/C06 的「宿主无接口」判断需按这些服务重新评估。

## 四之十、第十一轮新增（本轮续跑）

- **编队任务板（C06 部分）**：`fleet.mjs` 汇总活代理、`agentTeams` 任务（含依赖与负责人）、父子树与计数，服务缺失时如实降级；控制台 `fleet.snapshot`，设置页新增「编队任务板」。
- **上下文时间线（C04 部分）**：`context-timeline.mjs` 折叠每轮/每步用量、窗口与 `tokenMeter` 压力、压缩标记，缺失字段一律 null 不按 0 冒充，长历史 120 点截断；控制台 `context.timeline`，设置页新增「上下文时间线」。
- 客户端产物增至 102.2 KB；探针确认 `fleet-context-console` 子系统装配成功。

## 四之十一、第十二轮新增（本轮续跑）

- **会话输入区增量入口（C02 部分）**：新增 `client/composer-tools.js`，在 `conversation.input.right` 注册「记忆」按钮、`conversation.input.overlay` 注册内联记忆浮层（近期记忆 + 不可用原因）；宿主原生继续负责三 Tab、草稿、滚动与分屏焦点。
- 实测活插槽树确认可用的增量位置：`conversation.input.right/left/overlay/dock`、`conversation.chat.turnTail`、`conversation.chat.assistant-actions`、`shell.overlay`、`settings.section` 等；C02 的三 Tab 与快捷键仍属宿主原生，插件无替换接口。
- 客户端登记增至 5 处、产物 104.5 KB；客户端测试按 id 断言，全部通过。

## 四之十二、第十三轮新增（本轮续跑）

- **Sculta 3D 无引擎部分（E08）**：`sculta.mjs` 提供入口探测（本地可执行文件或 npx 兜底，都没有时明确不可用）、调用计划（子命令/导出格式/单位白名单、参数数组传递、脚本与输出越界拒绝）、`lint --json` 与 `inspect` 输出解析（结构不符如实降级）、误触发反例判定（有机角色、Three.js 场景交互、无建模触发词）；控制台 `sculta.status/plan/intent/parse`。
- 本机没有 Sculta 引擎，几何校验、四视图渲染与多格式导出仍未实测，已写入剩余项。

## 四之十三、第十四轮新增（本轮续跑）

- **语义提炼真实链路（H05 端到端）**：新增 `test/dsh-evolve-e2e.test.mjs`，用确定性执行器把「线索扫描 → 导出证据 → 登记 → 生成提示词 → 执行器只读 scan.json 写 proposals.json → 导入收件箱 → 收尾 → 同一回合二次回收幂等」完整跑一遍，并加了两道门禁：回合目录必须落在本测试临时目录内、二次回收必须 `replayed:true` 且不重复入箱。
- **本轮事故与处理**：调试阶段一次运行把回合写进了真实 `~/.tiangong/evolve-runs`（`tiangongHome` 未透传给回合导出，共享库回落真实根）。已只删除本次误建的空回合目录（`20261214-120000-b55505d0-…`，仅 scan.json 与 evidence.json），其余 6 个历史目录未触碰；测试已改为不传 `tiangongHome` 并用隔离根断言。

## 四之十四、第十五轮新增（本轮续跑）

- **跨端审批与修订传播（I01）**：新增 `scripts/dsh-cross-host-propagation.mjs`，覆盖保存、送达、审批、修订、停用、撤销的双向传播与「只装 DSH」主流程，46 项断言全通过。
- **版本矩阵（I02）**：新增 `test/dsh-version-matrix.test.mjs`，5 条用例覆盖同版、升级/回退、旧数据、损坏索引、并发重建与卸载后重装。
- **两个真实缺陷（已修）**：
  1. `openEvolutionDb` / 写事务 / `rebuildMemoryIndex` 不认显式 `tiangongHome`，在自定义共享库根下会读写**默认** `~/.tiangong`；已改为可选透传（不传时行为与旧版完全一致）。
  2. 安装布局变更后（入口从 `dsh/lib/bin.js` 变为 `dsh-desktop-host/lib/cli.js`，PATH 上出现 `dsh.cmd`），六个验收脚本仍写死旧路径；已新增 `scripts/dsh-runtime-paths.mjs` 统一发现（环境变量 → PATH 上的 `dsh.cmd` → 已知布局）。
- **事故与清理**：排查第 1 个缺陷时，两次调试把测试记忆写进了真实 `~/.tiangong`（id 197 / 198），已按标题与 id 双重核对逐条删除，未触碰其它记录。

## 四之十五、第十六轮新增（本轮续跑）

- **双端同时运行（I01 并发）**：新增 `scripts/dsh-concurrency-check.mjs`，3 个真实 DSH 会话并发写同一共享库、同时 AG 入口连续 12 轮读取，8 项断言全通过（退出码、库可打开、`integrity_check` ok、每条只写一次、编号无冲突、索引目录存在、隔离目录）。
- 顺带修正验收脚本的插件挂载路径（必须指向 `packages/dsh/index.js`，否则宿主按目录导入失败）。

## 四之十六、第十七轮新增（本轮续跑）

- **D5 验收报告**：新增 `docs/plans/dsh-acceptance-report.md`，汇总交付物、九条可复跑命令与实测数字、排除依据、未完成项、缓存影响与回退方式，并列出需要用户决定的两件事；已纳入交付复核文档清单。
- **Desktop profile 结论**：宿主明确拒绝命令行操作该 profile（`profile "desktop" is managed exclusively by the Electron application`），因此该项只能在桌面应用内手动验证，已如实记为未实测而非未实现。

## 四之十七、第十八轮新增（本轮续跑）

- **真实模型跑通一轮（H05）**：`scripts/dsh-real-evolve-prepare.mjs` 在隔离库准备回合并导出提示词，真实模型按协议产出 `proposals.json`，`scripts/dsh-real-evolve-complete.mjs` 导入成功（`accepted:1`），收件箱出现真实提案「汇报固定先结论后验证（memory_global）」。已向用户确认后执行，消耗 1 轮额度。
- **Desktop 手动清单（G05）**：新增 `docs/plans/dsh-desktop-checklist.md`（安装 → 验证 → 卸载 → 可选热更新），待用户在应用内执行并回传。
- 真实模型执行者的偏差已记录：本轮模型由主会话子代理扮演，生产路径仍是 `evolve-engine` 自建会话。

## 四之十八、第十九轮新增（本轮续跑）

- **修复用户实机反馈的浮层布局问题**：`composer-tools.js` 原先把记忆面板用 `position:absolute` 塞在输入区内，用户截图显示输入框内容被挤成一团。已改为宿主约定的做法——浮层 `createPortal` 到 `document.body`、按按钮位置自动上下翻转并夹在视口内、点外部或 Esc 关闭；`conversation.input.overlay` 插槽只留空占位。客户端产物因此合法请求宿主模块表里的 `react-dom`，相关门禁从「禁止出现 react-dom」改为「禁止内联 React 实现」。
- **C04/C06 视图补强**：上下文面板新增「JSON 树」「原文」视图（深度 6、单节点 40 项、原文 20 万字符上限），编队面板新增运行状态与消息流（字段缺失时明确说明）。
- 全量测试 2445 通过 0 失败；交付复核 9/9。

## 四之十九、第二十轮新增（本轮续跑）

- **插件详情页重写**（`packages/dsh/docs/DETAIL.md`）：按源码逐条补齐后加能力——兜底补记、记忆索引按需重建、主动演进与语义回合幂等、余额与预算、输入区工具栏、设置页各节、会话右侧分栏；新增「已知差异」一节，明确写出会话三 Tab 与快捷键属宿主原生、上下文浏览器与编队未做的视图、以及不发系统通知。
- 详情页是用户在插件页看到的第一个说明，本轮按 ui-craft 的「上下文显性化与信任校准」原则，把「已实现 / 宿主原生 / 未做」分栏写清，避免把宿主能力算作插件能力。

## 四之二十、第二十一轮新增（本轮续跑）

- **详情页与实现一致性门禁**：新增 `test/dsh-detail-config.test.mjs`，把详情页承诺的配置键（`workspace`、`budget.cny`、`budget.usd`）、`CONFIG_SCHEMA` 与实际生效对齐，并锁住「卸载/共享库/已知差异/Fail-Open/不做 Google」等关键承诺，防止文档跑在实现前面。
- **共享层复核与 AG 构建回归**：重跑 AG 构建（11 个 dist 产物）与发布包（30 文件，含 flow-image 与 AGENTS.md，不含任何 DSH 路径），共享层改动确认只是「抽出宿主无关层 + 可选 `tiangongHome` 透传」；跨端 17/17、46/46 与共享层单测 12 条全通过。
- **场景表核对**：56 个编号（A01–I04）无遗漏、无重复。

## 四之二十一、第二十二轮新增（本轮续跑）

- **Desktop 受管通道探测（G05）**：新增 `scripts/dsh-desktop-check.mjs`，复刻桌面应用自带的受管入口（`dsh-desktop-host/lib/cli.js` + `manageDesktopProfile: true`）。结论：受管 CLI 确实存在，但宿主要求 desktop profile 必须先在**真实应用里打开一次初始化**（`Open DeepSeek Harness Desktop once to initialize its profile`），之后才接受 `dsh plugin --profile desktop`。隔离目录里手工拼 manifest 不等价，脚本如实记 2/10 未通过，没有伪造。
- 因此 Desktop 一项的剩余动作固定在人工清单里：先用应用打开一次、完全退出，再按 `dsh-desktop-checklist.md` 执行。

## 四之二十二、第二十三轮新增（审查与暂停）

- 只读盲审 DSH 宿主实现返回 8 条必须修，本轮修了 4 条（memory-index-sync 重建结果以文件是否写出为准、evolve-engine 回收失败不再当成功、console-api 错误文案脱敏、runtime 日志按数据目录/共享库/工作区前缀遮挡）；全量测试 0 失败、交付复核 9/9、分发包重建。
- 剩余 4 条必须修的明细与共享层盲审未完成的情况见 .tiangong/execution-board.md；用户主动暂停，交接到新会话。

## 四之二十四、第二十四轮新增（2026-12-14 收尾）

- **上一轮剩余 4 条「必须修」已清零**（每条都有「失败要显示为失败/不可知」回归测试，共 4 条：dsh-evolution 3 + dsh-evolution-review 1）：
  1. `readLastRun` 改为三态读取（无记录 / 合法记录 / 读取失败）：损坏 JSON、库存在但打不开不再当「从未运行」；读取失败返回 `ok:false, ran:false, reason:'last_run_unreadable'`，手动与定时触发均跳过（拿锁后的复核同样拦截）。
  2. `getEvolutionSummary` 的空汇总与读失败分开：`readEvolutionSummaryState` 以库文件是否存在交叉核对 `dbExists`。`getEvolutionStatus` 读取失败时 `ok:false`、带 `readErrors`，`inbox/signals` 为 `known:false` 且计数为 `null`（不显示 0），`automatic.allowed:false` 并并入不可核实原因；`evolution.inbox` 读取失败抛 `EVOLUTION_SUMMARY_UNREADABLE`；演进面板显示不可知与原因（`evolution-panel.js`）。
  3. `acquireExclusiveLock` 只有 `reason:'exclusive_lock'` 才算正常被占用；锁实现故障（reason 非占用，如 error/EISDIR）返回 `ok:false, reason:'lock_failed'`，`legacy_fallback` 返回 `ok:false, reason:'db_not_ready'`。
  4. `evolution-review.mjs` 的守卫预览把 `readSession` 异常计入 `failed`/`partial` 并在 `reason` 说明；全部失败返回 `supported:false, code:'SESSION_READ_FAILED'`，部分失败 `supported:true, partial:true`。
- **共享层只读盲审（重派）**：首轮 4 条 Major 均经主会话核实并修复：
  - M1 `src/cli/blueprint-cli.mjs` 补 `import '../core/host-facts-antigravity.mjs'`（AG relay 水位不再恒空）；`test/host-facts.test.mjs` 新增子进程 provider 注册回归。
  - M2 送达宿主过滤改按 `ctx.hostId`：`loadDeliverableEntries` 缺省取 `ctx.hostId` 再回落常量，DSH `guardCtx` 传 `hostId:'dsh'`；`test/dsh-memory-delivery.test.mjs` 覆盖 hosts 为空/含 dsh/仅 antigravity 三例。
  - M3 `src/core/host-cache-state.mjs` 在 `hostRoot` 为空时返回 `{cold:false, reason:'read_failed'}`，不把未知当冷缓存；`test/dsh-guards.test.mjs` 加用例。为保持原有 `worker_threads` 用例反映真实 AG 进程（每个线程都要注册宿主事实提供者），`test/w3a-patch.test.mjs`、`test/w3a-fixpatch.test.mjs` 的 worker 补注册 `host-facts-antigravity.mjs`（此前因无 provider 的空 `hostRoot` 偶然判冷而通过）。
  - M4 显式 `tiangongHome` 透传（记忆工具链路）补齐：`evolution-store.mjs` 的 `listProjectMemories` / `searchMemories` / `getMemoryRevision` / `rebuildAllMemoryIndexes` / `listMemoryFileHistory` / `listMemoryEvents` / `recordMemoryEvents` / `recordWorkspaceMeta` / `readWorkspaceMeta` / `readWorkspaceMetaFile` / `getWorkspaceMetaPath` / `listRecordedWorkspaceMetas` 与 `rebuildMemoryIndex` 内部发布事务；`memory-service.mjs` 的所有读调用、4 处写事务、索引刷新、workspace meta、文件来历；`src/operations/memory-tools.mjs` 与 DSH `tools/memory.mjs` 把 `tiangongHome` 透传给五个记忆工具；`test/dsh-home-passthrough.test.mjs` 覆盖显式根下保存→读取→检索→修订→删除全链路、workspace.json、事件账本、修订文件来历及默认根零建库/零记忆目录。
- **盲审复核发现的剩余 Major 已在四之二十五清零**：显式 `tiangongHome` 的 DSH 其它入口（memory-console-rpc / evolution-engine 及 DSH console-ops、evolution、evolution-review 的调用）统一改为 dataDir→共享根登记解析，见下节。
- **建议修取舍**：已做低风险三项——`guards.mjs` 收集 `ctx.on` 返回的 disposer（卸载摘监听，测试）；`liveSessions` 失败按未知（`childrenFor` 返回 null，收尾 payload `fullyIdle:false` 并记 `guards/stop-sessions-unknown`，测试）；`balance.mjs` ready 但钱包缺失/为空返回 `balance_payload_invalid`，无匹配钱包或余额非有限返回 `balance_unknown` 而非 `above_budget`（测试）。未做：`evolution-semantic.mjs` 数据库异常被吞成 `run_not_found`/无进行中回合（牵连多处契约）；构建产物残留 `~/.gemini/antigravity` 回落与 Gemini 默认模型常量（需给共享层加宿主编译分支，中风险）；`evolution.mjs` 工作区扫描降级、`mining.ok===false` 仍 `ok:true`、tick 未跟踪与 `evolve-engine` dispose 等建议未动，记录为后续。
- **最终复跑（独立临时目录，未触真实 ~/.tiangong、~/.dsh、~/.gemini 数据）**：`node scripts/build-dsh.mjs`（host.mjs 2517.4 KB、client.js 121.4 KB）→ `node scripts/build-dsh-release.mjs`（10 文件）→ `node scripts/dsh-delivery-check.mjs`（9/9）→ `node scripts/test.mjs`（2462 通过 0 失败，约 98 s）；另 `node scripts/build.mjs`（11 个 dist）与 `node scripts/build-release.mjs`（30 文件）通过。


## 四之二十五、第二十四轮补修（显式 tiangongHome 剩余 Major 清零）

- **根因**：显式 `tiangongHome` 只透传在少数函数参数上，而共享入口（memory-console-rpc、evolution-engine 的 applyMemoryChangeDirect / applyInboxProposalDecision / runDeterministicMining 及内部 openEvolutionDb / getEvolutionDbPath / 锁检查、DSH evolution 等）只传 `dataDir`，由 `resolveTiangongHomeForData(dataDir)` 解析到默认根，自定义共享根时出现跨根读写分裂。
- **修复**：`src/core/tiangong-home.mjs` 新增 `registerTiangongHomeForData(dataDir, tiangongHome)`（空 home 注销）与 `DATA_DIR_HOME_OVERRIDES` 映射；`resolveTiangongHomeForData` 优先级为 显式参数 > 数据目录登记根 > 隔离开关嵌套目录 > 环境/默认（AG 无登记时与旧逻辑完全一致，Windows 键大小写归一）。`src/hosts/dsh/runtime.mjs` 的 `createRuntime` 在 `config.tiangongHome` 非空时登记 `host.dataDir→host.tiangongHome`，未配置或重载取消配置时显式注销。这样记忆台、审批、挖掘、锁、DB/记忆文件路径以及 DSH console-ops / evolution / evolution-review 等 dataDir-only 调用都命中同一显式根。
- **测试**：`test/dsh-home-passthrough.test.mjs` 新增 2 条——显式根绑定后只传 dataDir：`saveMemory` → `createMemoryConsole(runtime).dispatch(evolution.getMemoryDetail / editMemory / rollbackRevision / setMemoryPinned / deleteMemory)` 全部命中显式库；`insertFrictionSignals` → `runDeterministicMining` → `applyInboxProposalDecision` 在显式根产生提案与记忆；并断言默认根零建库、零记忆目录。全量测试 2464 通过 0 失败。
- **盲审复核**：shared-blind-review 只读复核新登记实现后回复「0 Critical / 0 Major / 0 Minor」，认可 memory-console-rpc、evolution-engine 与 DSH console/evolution 的 dataDir-only 路径均经登记命中显式根，无跨 runtime 串根或登记泄漏；回归 91 pass / 0 fail。
- **最终复跑**：`node scripts/build-dsh.mjs`（host.mjs 2518.5 KB、client.js 121.4 KB）→ `node scripts/build-dsh-release.mjs`（10 文件，host 2578895 bytes）→ `node scripts/dsh-delivery-check.mjs`（9/9）→ `node scripts/test.mjs`（2464 通过 0 失败 / 0 跳过，约 97–123 s）；另 `node scripts/build.mjs`（11 个 dist）与 `node scripts/build-release.mjs`（30 文件）通过。

## 五、必须接着做的项（按优先级）

1. **真实模型跑通一轮语义提炼**：执行器已接宿主 `agents.create`，但只用假宿主验证；需要在真实配置下完整跑一轮（导出回合 → 模型执行 → 导入收件箱）。
2. **Desktop profile 的安装与热更新**：当前只验了 web profile 的安装/卸载/版本门槛；Desktop 的空闲热更新、忙时推迟、更新说明与多窗口已读未测。
3. **双端同时运行**：AG 与 DSH 并发写同一共享库时的索引刷新、锁争用与冲突恢复未测；单侧的跨端记忆与隐私性能已有 17/17 证据。
4. **E08 真引擎**：本机无 Sculta 引擎，几何校验、四视图渲染与多格式导出未实测；入口探测、调用计划与输出解析已覆盖。
5. **C 组剩余视图**：C02 的三 Tab/快捷键/全屏浮层属宿主原生（插件无替换接口）；C04 的矩形树图、DNA、基准差分与原文/Markdown/JSON 树；C06 的泳道、消息流、检视器与断线补齐。
6. **审批/修订跨端传播**：跨端脚本只覆盖保存与送达，审批、修订、停送、撤销的跨端传播未纳入。

复跑顺序：`npm run build:dsh` → `npm run build:dsh:release` → `npm run check:dsh` → `node scripts/dsh-install-check.mjs --version-check --package release/dsh/tiangong-dsh-0.25.5` → `node scripts/dsh-cross-host-check.mjs` → `node scripts/dsh-privacy-perf-check.mjs` → `node scripts/test.mjs`。
## 六、下一条命令

```text
node scripts/build-dsh.mjs
node scripts/dsh-bundle-probe.mjs --task "包外安装探针"
node scripts/test.mjs
```

## 七、注意

- 所有探针脚本都会新建临时目录并打印路径；本机临时目录里可能残留 `tg-dsh-*` 与 `tg-bundle-*` 目录，可直接删除。
- 不要用 `npm run install:plugin` 覆盖本机正式 AG 插件；DSH 侧也不要改动真实 `~/.dsh` profile，一律走隔离 `DSH_HOME`。
