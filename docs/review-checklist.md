# 天工（TianGong）仓库代码审查自检清单

本清单随仓库版本管理，由 `/review` 技能及日常/Swarm 审查专家自动装载核对。每条均来自真实线上/发布后审计暴露出的架构暗病；后续排查出新类型隐患后，须在修复同轮向本清单追加 1 条精炼防回归条目。

## 1. Sidecar 进程、事件循环与热更新时序

- **严禁在 Sidecar 主事件循环中同步执行耗时外部命令**：所有 `git status`、`git diff` 或可能扫描大目录的操作在 Sidecar RPC / 定时轮询中必须使用异步调用（如 `execFileAsync`）并配 TTL 缓存；`git status --porcelain` 禁止全局 `-uall`（易触发大仓库 `ENOBUFS` 与数秒卡顿），确需展开 `.claude/` 时仅对其做定向子探测；Git 状态查询异常时对脏树校验必须 Fail-Closed，绝不误报为空数组。
- **Sidecar 自重启与在途 RPC / 状态广播的竞态**：触发热更新自重启前，必须等待 `restartFn()` 落盘 `restarted` 并经 `onAfterRestart` 回调再退出，且留足 WebSocket RPC 响应刷出余量；即将自重启时跳过提前的 `update-state-changed` 推送，防止前端弹窗短暂闪现又重弹。
- **跨窗口更新并发锁与轮询去重**：`runUpdateCheck` 在存在活跃更新锁（`downloading` / `verifying` / `installing`）时不得覆盖状态，且必须在 `await` 网络请求返回及 `catch` 分支写盘前二次复查锁与最新状态以防范 TOCTOU 覆写；本地 RPC 写回 `update-state.json` 后须同步刷新 `main.mjs` 的文件指纹缓存，并在不自重启分支的延迟重启回调中补推 `needsManualRefresh` 状态；不兼容未来主版本 bundle 须记录退避版本，避免每 6 小时无限重下载。
- **异步聚合路径不漏写 LRU 缓存**：凡拆分为同步/异步双入口的视图聚合器（如 `readSessionFleetAsync`），在 `skipCacheWrite: true` 跳过内层写缓存后，外层必须在全部合法分支（含无蓝图/无附加元数据分支）统一回写 LRU 缓存，且局部子缓存键须纳入状态 `updatedAt` 防改后读脏。
- **大文件读取上限**：离线更新日志（`CHANGELOG.md`）读取须按头部前缀定长读取（如 256KB），绝不因整文件超过单次字节上限直接返回空字符串。
- **隔离测试 Sidecar 的 CDP 环境变量**：本机实机自测隔离 Sidecar 必须设置 `ANTIGRAVITY_CDP_PORT_FILE` 指向临时不存在路径，严禁误连宿主真实 Antigravity 窗口。

## 2. 客户端多脚本共存、键盘与焦点边界

- **多脚本捕获期键盘/焦点冲突**：凡新增或修改 `<dialog>` 弹窗、抽屉或快捷键监听，**必须同时核查全部三个宿主注入客户端脚本**（`src/sidecar/sidebar-panel.js`、`src/sidecar/session-tabs.js`、`src/sidecar/overview-client.js`）：
  - 顶层更新说明弹窗打开时，捕获期 `Escape` 与全局快捷键（如 `Ctrl+Alt+K`）必须让权给顶层 `<dialog>`；
  - 后台异步触发的自动弹窗（如更新说明 `whats-new`）在用户聚焦 `<input>`/`<textarea>`/`contenteditable` 输入期间必须延后弹出；失焦触发须通过 `setTimeout` 延后一个完整点击周期（严禁在 `blur` 同步栈直接 `showModal()`，否则同一次点击随后的 `click` 会触发遮罩轻触秒关），自动更新弹窗须设 `closedby="closerequest"`，且打开时焦点不得自动落在确认关闭按钮上防止误按 Enter/Space 永久吞掉提示；
  - 独立滚动容器须设 `overscroll-behavior: contain`，外部链接打开失败须给出明确错误反馈。
- **冷静技术与 5 级打扰梯度**：天工前端提示与门禁干预严格按轻重分级匹配对应载体，严禁越级弹窗强抢焦点打断用户主心流：
  - **L1 外围静默角标**（状态点、数字角标、版本提示点）-> **L2 行内提示**（局部状态标签、上下文显性化卡、`aria-live="polite"` 静默保存态）-> **L3 轻 Toast**（非阻塞短暂确认、`2–4s` 自动消退）-> **L4 横幅**（局部告警或降级横幅，带直接操作入口）-> **L5 阻断弹窗 / Hook 硬拦截**（仅限高危不可逆确认、无法绕过的约束或必读主版本更新弹窗）。
- **天工前端交互四基线（`src/ui/*` 与 `src/sidecar/*`）**：
  - **日志 `nearBottom` 滚动锚定**：实时日志刷新追加前必须判断用户当前是否处于贴底态（如 `scrollHeight - scrollTop - clientHeight <= threshold`）；仅贴底时才自动滚底，用户在上方翻阅历史日志时严禁强行顶回底部；
  - **`150ms` 防闪烁加载延迟**：异步拉取或切换视图时，加载态遮罩/骨架须延迟 `150ms`（`150–200ms`）再显示；请求完成、失败、取消或容器销毁时必须立即 `clearTimeout`，严禁迟到定时器覆写已就绪视图；
  - **Shadow DOM 弹窗 / 抽屉焦点归还**：侧栏 `<dialog>`（如日志弹窗、文档预览弹窗）及宿主注入浮层/预览抽屉打开前须记录原触发元素（穿透 `shadowRoot.activeElement` 并校验 `isConnected`），关闭或按 `Escape` 退出后将键盘焦点安全归还至原触发按钮；
  - **零结果一键清除筛选救援**：凡带关键字搜索或条件筛选的列表/表格（如守护事件表、会话列表、日志流、工具/文件清单），必须区分「全量无数据」与「筛选条件无匹配」，后者的空态须提供一键「清除筛选/重置条件」救援按钮直接恢复视图。
- **安全与打包门禁**：`src/sidecar/*` 与 `src/ui/*` 严禁 `innerHTML` / `outerHTML` / `insertAdjacentHTML`、严禁 emoji、`overview-client.js` 样式前缀统一 `.tg-srv-`；所有面向客户端内联的脚本须走 `scripts/build.mjs` 压缩与安全断言，留意 `dist/sidecar.mjs` 体积膨胀。
- **左侧栏新增表格与主题令牌同步**：凡在 `src/ui/index.html` 新增面板表格，必须同步登记至 `src/ui/styles.css` 的公共表格样式组、`@container (width < 600px)` 卡片堆叠组与 `--label-1..6`，首列单元格使用 `<th scope="row">`；状态色值一律复用既有宿主主题变量（`--success`、`--warning`、`--danger`、`--accent`），禁止引用未定义的 CSS 自定义属性。

## 3. Hook 门禁链、会话隔离与多工作区归属

- **空 `CONVERSATION_ID` 禁止通配匹配**：蓝图与 Stop 门禁绝不可用 `if (activeId && activeId !== convId)` 放任空 `activeId` 通配误拦同仓库无关单会话；CLI 未透传环境变量时须显式回落至状态内 `activeConversationId`，且 Hook 提示命令须显式附带 `--conversation`。
- **多工作区路径解析优先级**：`resolveBlueprintPath` 必须优先尊重当前会话已存在的绑定记录，再扫描 `workspacePaths`，防止误读列表首仓库的无关状态文件；工作区存在其他会话残留蓝图时必须要求重新初始化。
- **Hook 门禁链上下游豁免与防死锁**：
  - 修改任一门禁时，必须按完整顺序核对 `Stop`（Gate 0 换脑退场/蓝图 -> Gate 1 Swarm 审改 -> Gate 1.5 日常审查和 Gate 2 实机验证（分别核验、独立记账、合并提醒））与 `PreToolUse` 全链：确认 `research` 蓝图、已完成的 `review` 阶段（含 `close` 闭环为 `completed` 且全阶段 `review` 已 `completed/skipped` 的蓝图，未审强关不得豁免）、`final-auditor`/`audit` 终审员命名（且严禁误把 `audit-log-writer` 等含 `audit` 业务实施员放行）、活跃 Swarm、低配额保护区（防与禁新派子代理死锁）以及 `#skip-*` 逃生口不会互相打架；
  - **`PreToolUse -> git commit` 门禁顺序与防死锁**：提交命令须严格先执行 `repo-hygiene` 零耗时硬伤阻断（拦截凭据、`conversation://`、Bidi 隐藏字符、JSON BOM、`SKILL.md` 损坏与带 remote 仓库个人绝对路径；逃生口 `#skip-hygiene`，同批次防死锁上限 `maxInterceptsPerBatch` 默认 `1`，并豁免子会话与定时自动化），放行后再执行 `daily-review` 独立审查门禁（`maxInterceptsPerBatch` 默认 `2`，逃生口 `#skip-review`，同时并轨 `repo-hygiene` 警告线索与前端静态扫描线索）；
  - 自动换脑硬闸在多阶段工程蓝图当前 Phase 已进入半途实施（`freeze`/`build` 进行中且 `land` 未完成）且未撞被动压缩时，严禁把上一 Phase 的完成态误判为换脑边界导致半途误杀；
  - 批量派工（`swarm.add` 带 `tasks` / `n`）不得绕过 Wave 0、写范围冲突与角色校验。
- **演进数据三方读写隔离与并发回归**：Hook 进程写演进数据只允许追加 `pending-signals.jsonl`，严禁打开 `evolution.db`（Hook 仅只读 `memory-index.json`）；Sidecar 写 `evolution.db` 前须校验 `evolution.db.exclusive` 独占锁并让步跳过；新增 SQLite / 数据库模块必须附带并发写入与幂等单测。
- **新增 SQLite 模块声明单写者、预算与降级测试**：凡新增 SQLite 存储模块，必须明确声明单写者边界、分片/容量预算与自动裁剪策略，并为特性降级路径（如 FTS5 不可用降级）提供确定性自动化测试。

- **蓝图证据时间界、真机无 `tool_call_id` 转录与孤儿蓝图安全废弃**：
  - 宿主转录扫描优先读取完整转录 `transcript_full.jsonl` 再回退 `transcript.jsonl`（防精简版长 `brief` 触发 `truncated_fields: ["tool_calls"]`），并适配真机 Antigravity `tool_calls` 不含 `id`/`tool_call_id` 及整秒时间戳截断（无 `.SSS` 时按 `+999ms` 上界判断，保留带毫秒精确测试行为）；
  - `evaluateSliceEvidence` / `evaluateBlueprintEvidence` 检查未授权写入与作者越界写入均必须带 `snapshot.frozenAt`（兜底 `bp.createdAt`）时间下限过滤，防止同根废弃重建蓝图时被旧蓝图退役成员的历史写入污染，且越界报错必须输出脱敏后的具体越界路径；
  - `advance --status in_review` 在关闭 `reserved`/`unconfirmed_timeout` 租约前须先尝试从宿主回执自动核实补确认，歧义时阻断交回；跨会话 `close --abandoned` 仅在蓝图已 `paused`（或已释放租约/硬停）且无在途切片/租约/资源且原根家族无运行中成员时才放行，严禁放宽至活跃蓝图；
  - v2/v3 编排蓝图禁止手工 `advance --slice <ID> --status in_progress`（入口须拒绝防制造无 `attempt` 幽灵在途态），且 `confirm --slice <ID> --status aborted` 对历史孤儿在途切片的回退必须同时核验零非撤销可写租约、零实质交付证据、零独占资源锁及宿主数据库 Fail-Closed 零同名成员，回退后零施工阶段须同步恢复为 `pending`；
  - 蓝图同阶段任意两切片（含存在先后依赖与未认领 `freeze.sharedFiles`）一律静态禁止 `writeScopes` 重叠，跨阶段重叠须经 `landed:<前阶段>` 排序；已落地跨阶段演进校验须同时绑定 Git 索引分层版本与完整 `scopedContext`（缺省 Fail-Closed、契约消费路径禁止静默改动冻结契约文件）；局部快照仅纳入与本片目录祖先/子树相关的锁文件；级联失效保留 `in_review` 状态且不为未开工 `pending` 切片写空壳证据，重建 `in_review` 快照时强制刷新 `checkpoint.at`；看门狗暂停静默须严格绑定 `hierarchy.self.rootConversationId` 并在配额早退前注入。
- **`run_workflow` 代理溯源、模型接管与防碰撞边界**：Antigravity 工作流子代理在 `conversation_summaries.db` 中 `parent_conversation_id=""`、`nesting_depth=0`、`agent_name="self"`，溯源必须严格限定 `raw_summary.f17.f12.f1`（排除 `f17.f12.f2` 定时自动化）与父步骤 `step_type=132` 且工具名严格等于 `run_workflow` 的 `f140`（排除空工具名与 `manage_subagents`）；首轮缺行或骨架行由 `trajectory_metadata_blob` 回退防误判顶层主会话，未落盘步骤仅在明确运行态合成 `RUNNING` 防死锁接力；账本与缓存裁剪至少保护 75% 非工作流主会话、其余席位按最近活跃竞争（绝不用旧工作流挤出新主会话）；Python 脚本扫描与尾随逗号判断必须先等长掩码 `#` 注释防 3P/围栏/语法改写绕过；工作流后独立盲审按真实 `run_workflow` 步序定位 `spawnSeq` 防误废合法盲审；前端 `notifyLiveUpdate` 按全量成员 ID 拓扑指纹而非 `cardRefs.size` 判变，且持久化网络搜索框防打断中文 IME。
- **Swarm 成员名上限、构测资源解耦、收敛审改与看门狗休眠**：Swarm/Hybrid 下 `owner`、`grant-repair` 与 `reassign` 成员名一律前置校验 AG 24 字符上限及与 `antigravity-db`/`blueprint-guard` 同源的保留名（含 `coordinator-*`、`swarm-monitor`/`swarm-narrator`、`audit/recheck/verify`、`light-reviewer/l2-reviewer` 审查名）；构测期互斥资源（`verifyResources`）与编码期独占资源（`resources`）分离并纳入 `verificationConflict`（须配合主规划交回后串行 `verifyCmd` 或顶层 `verification` 隔离）；阶段级 `finalAuditScope: "phase_only"` 将干净 L1 终审统一收敛在阶段合流点执行一次（切片级仅保留单切片显式 `requireFinalAudit: true` 的切片终审，同时保留 `slice_and_phase` 默认全审与阶段合流完整干净 L1 终审及 `0/0/0` 放行线）；多轮直溯增量复核与未验收分片账本（`in_review_ledger`）须按 `count` 与 `requireCoreCoverage` 逐文件实时重放宿主回执并排查跨轮后续 `FAIL` 与高扇出共享文件变动（含回滚、短名/桶文件与清单联动）；审查双档分流（`lightReviewer`）须保证 L1/阶段审查 100% 经 `codeReviewer` 覆盖且 `final`/`verify` 零放宽；返修门禁区分 `review`/`build`（`build` 须具备真实构建失败回执且不可绕过审查软/硬熔断），软熔断 3 轮须 `--design-reviewed`、硬熔断 5 轮审查或总 8 轮须根会话用户显式口令解锁，历史写归属异常前置 `STRUCTURAL_BLOCKER` 拦截并仅按逐文件精确内容哈希签认（严禁全阶段提升未授权写入者），连续无进展自动换脑触发 `hard_stopped` 熔断（低配额与崩溃不自动拉起）；主规划写锁禁止直改 `.tiangong/swarm-blueprint.json`；`hooks.json` 必须覆盖 `post_message` 与 `schedule`，在 `paused`/`completed`/`abandoned`/退场换脑/新蓝图覆写态下阻断看门狗定时轮询空转。
- **Windows CRLF 锚点、gitignored 只读输入、只读 `git diff` 豁免、分片并集账本与原生 Swarm 看门狗守卫**：`gitReader` 屏蔽全局/系统配置时所有 `diff` 统计与锚点必须携带 `--ignore-cr-at-eol`，并结合 `ls-files` 与 `new file mode` 区分纯行尾变化、已暂存 0 字节新文件与未跟踪新文件；被 `.gitignore` 忽略的字面只读 `inputs`（如 `.tiangong/design-system.md`）仅对常规文件做双遍稳定性哈希纳入 `dependencies` 与 `review.context`（不改变 `scopedDigest`，跳过目录、符号链接及大小写变体 `RUNTIME`）；`computeReviewContext` 绑定不可变 `invariants` 绝不绑定动态进度摘要 `review.note`，回填历史缺失 `checkpointReviewContext` 须走带锁 `updateStateKey` 且严禁覆写已有非空上下文；只读审查员 `git diff` 豁免必须强制 `--no-ext-diff --no-textconv` 且逐路径限定于本片非删除目标文件，绝不替代 `read_file` 全文读回；多分片正交 `in_review_ledger` 并集复用在 `sliceNeedsFinal === true` 时禁用，验收端仍强校验跨分片独立人数 `>= count` 与 L1 100% 核心模型覆盖；阶段终审返修预算采用二维独立硬熔断（切片期审查 5 轮、阶段终审独立 3 轮、总计 8 轮 / 含构测 11 轮），须核验私密 `dataDir` 阶段终审检查点（保留不可变 `firstCheckpointAt` 兼容旧账本分类、分账记录 `phaseReviewUnlockSignatures` 防切片期续修顺延赠送给终审）且 `sanitizeRuntime` 保留 `att.repairStage` 与 `phaseReviewExtraRepairBudget`；因 Antigravity 原生 Swarm worker 不触发插件 Hook，看门狗暂停守卫须在主会话 `swarm.add` 绑定当前活跃根会话（`bp.activeConversationId === convId`）后写入 `brief`（读执行板前 30 行或蓝图前 200 行）。

- **v1.15+ 默认 `subagent` / `final_only` 跨阶段终审、分层 E2E 与换脑边界**：新建 v3 工程默认 `orchestration: "subagent"`（活跃 Swarm 或旧 v1/v2 兼容落 `swarm`，同根续接保留原值）与 `reviewScope: "final_only"`；`subagent` 模式下独立只读审查员（`self`/`research` 带 `[readonly]\nTG-TASK review|final|visual|verify`）必须经 `blueprint-guard` 锁定审查模型并用 `send_message` 回报（不被 `enforceResearchSubagentFlash` 误降档），`Stop` 门禁须同时避让 Swarm 与在途非只读 `subagent`，通道 A 向可写业务 `subagent` 注入角色边界、通道 G 豁免活跃蓝图主规划者；`final_only` 跨阶段 `grant-repair` 须经 `getEffectiveReviewPhaseForSlice` 挂靠最终阶段核验终审独立 +3 轮预算，验收端仅重验受波及切片关联的回归与要求，`computeBlueprintWorkset` 将已核实的阶段 `review`/`verify` 里程碑纳入 `progressFacts` 并在全片验收进终审前按 `preFinalGateCtxTokens`（默认 240K）引导干净脑交棒；声明 `verify.flows` 的本地验收报告须严格核验 `report.flows` 与 `mutation + persistCheck => persistVerified === true`，且 Sidecar 换脑事件 `blueprint-cycle-changed` 须同步刷新 `session-tabs` 编队视图。

## 4. Schema 演进、分发白名单与编码规范

- **新增分发文件同步四处与热更新防自锁**：凡新增或调整随插件分发的文件（`skills/`、`rules/`、`dist/` 等），必须同步核对 `scripts/build.mjs`（如属 `dist/*.mjs` 产物）、`src/core/release-package.mjs`（`DEPLOY_FILES`、`OBSOLETE_DEPLOY_FILES` 与路径白名单）、`scripts/install.ps1`（`$files` 与旧产物清理）、`scripts/install.sh`（`DEPLOY_FILES` 与旧产物清理）与防漂移单测（`test/policy-drift.test.mjs`）；`REQUIRED_CORE_FILES` 仅保留最小不可缺失宿主核心骨架（严禁把次级 CLI 或独立 worker 如 `dist/hygiene-audit-cli.mjs` 写入其中），且退役曾被存量版本强校验的产物时须提供轻量兼容桩、不可同步列入 `OBSOLETE_DEPLOY_FILES`，防止存量客户端热更新自锁。
- **Sidecar 外部换脑防双主与幂等硬约束**：`blueprint-supervisor` 仅响应 `awaiting_fresh_session`，严禁对低配额或崩溃自动拉起；旧会话及子会话空闲核验（`getSessionHealth` / `listActiveChildren` / `claim` / `close --abandoned`）对宿主 DB 缺失、锁忙或锚点行缺席必须严格 Fail-Closed，且 `claim`/`close` 须核验 `yieldedFromConversationId` 与在途 `cycle.spawning`；`cycle.spawning` 超期后严禁覆盖生成新 `nonce` 发起第二次 `CreateConversation`，只能按持久化 `uniqueTag` 只读回查或转 `blocked`；`ListConversations` 预检失败或命中多条会话绝不穿透创建；`countTranscriptCompactions` 缓存命中必须含无换行尾行 `tailCount`，`parsePorcelainDirtyPaths` 须保留 rename 源路径与目标路径双端，且 `git status` 仅对 `.tiangong/` 与命中写范围的未跟踪目录做定向 `-uall` 展开。
- **Windows 编码硬红线**：`scripts/install.ps1` 必须保留 UTF-8 带 BOM；所有 JSON、`.mjs`、`.ts`、`.js`、`.md` 必须 UTF-8 无 BOM；提交、文档与测试零本机绝对路径与隐私信息。
- **缓存敏感项准确披露**：凡触及 `rules/AGENTS.md`、`skills/*/SKILL.md` frontmatter 或 `mcp_config.json`/MCP 工具清单的改动，汇报与发版说明必须如实声明缓存影响，且禁止用 `npm run install:plugin` 直接覆盖本机运行目录。
