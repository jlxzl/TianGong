# 天工 DSH 功能与接口验收表

对应[整体实施方案](dsh-adaptation-plan.md)。天工 v0.25.5（`81da455`）起始基线。准备阶段只盘点源码，所有动态结果待验。每个编号可拆成子项，不能以其中一个正例代替整行。

**使用方式**  开工先补基线后的变化。每完成一项，更新状态并在末尾按编号记录入口、证据和缺口。接口名用来定位原行为，DSH 可采用等价实现。若一组只有个别能力不适用，拆出最小子项，不删原行。凡只剩菜单、配置或日志而操作未生效的，仍记待做。

**范围口径**  基线保留 56 个场景编号。F04 整项依赖 Google Flow，列为范围外，其余 55 个场景验收通用部分。拆出的 AG 或 Google 专属字段见第 3.2 节，无需实现、替代、实机验证或计入通过数。AG 本身仍按原有行为回归。

## 1. 行为验收

### D1 共享核心与宿主适配

| 编号 | 能力 | 最低验证场景 | 状态 |
| --- | --- | --- | --- |
| A01 | 插件生命周期 | 无 AG、无 Claude、无 Google 账号及密钥，隔离 Google 服务后从包启动。天工没有 Google 登录提示、专用后台请求或缺失警报。连续启停、重载、关闭再开均只出现一个入口和一份任务，插件缺少可选服务时有诊断。 | 进行中 |
| A02 | 事件与操作 | 对同一批合成事实走 AG 和 DSH 入口。核对首轮、每步、执行前后、收尾、压缩、恢复、取消和消息顺序。超时不阻塞宿主，拒绝结果不被覆盖。 | 进行中 |
| A03 | 隔离与身份 | 分别验证同名项目、嵌套目录、worktree、无项目、同号会话、分叉和多 profile。已确认的同项目经验联通，执行目录、证据、计费不串。 | 进行中 |
| A04 | 数据协议 | 旧版本夹具迁移、重启、并发、写入中断和回退可恢复。模拟一个宿主关闭期间另一个修改全局及项目记忆，旧索引不能把删除内容送回。 | 进行中 |
| A05 | 独立分发 | 从干净检出分别构建两个宿主包。安装一端不要求另一端，不扫描另一端私有数据库或改写其配置。安装、运行、卸载均核对目录差异。 | 进行中 |

### D2 项目、记忆、规则与技能

| 编号 | 能力 | 最低验证场景 | 状态 |
| --- | --- | --- | --- |
| B01 | 知识归属 | 用户目录、仓库级共享经验与本机项目记忆按既有路由保存。项目历史可追到来源、决策、理由和适用条件。换宿主后能读取项目执行板及已确认知识。 | 进行中 |
| B02 | 模型操作 | 逐一实调五个记忆工具，测五类记忆、当前项目即时保存、跨项目与共享提案、查重、短词检索、修订、取全文、删除及拒收敏感内容。 | 进行中 |
| B03 | 兜底补记 | 明确嘱咐和纠正漏记时，只生成一次可核对的待审提案。已记、纯讨论、重试、子会话继承不重复。 | 进行中 |
| B04 | 首轮与情境送达 | 核对优先级、字符与条数预算、主会话和子任务的精简索引、路径、关键词、命令、报错、行为触发、重复抑制和常驻去重。压缩后该恢复的恢复。 | 进行中 |
| B05 | 记忆台 | 工作区、类型、最近变化、健康、来源及全文筛选。查看条件、来源、送达时间线与修订，编辑、同步原件、丢弃外部改动、置顶、调档、标重、撤销和删除。 | 进行中 |
| B06 | 审批收件箱 | 展示证据、原件及差异。普通提案批量处理，规则、命令等按原限制逐条批准。并发修改或缺少版本依据时保留原件，可驳回，不得误覆盖。 | 进行中 |
| B07 | 迁移与导入 | 升级、归位、备份、修复、仓库确认、原 Git 忽略状态。外部来源默认静默，测开启、项目关联、同步、断源、关闭、去重、转为天工记忆和项目规则建议。 | 进行中 |
| B08 | 技能库 | 按宿主启停、预览差异、采纳、生成、更新、冲突保护和撤销。检查 9 个 DSH 随包技能及个人技能的正文、资源、脚本和同名覆盖。核对生成的规则和技能不依赖 AG 目录、Gemini 固定模型或 Flow。个人技能原件保留。 | 进行中 |
| B09 | 规则接入 | 核对全局、项目、宿主专属规则的可见性、接入、取消待处理、冷缓存应用与断开。核对经授权管理的片段和手写部分字节不变。 | 进行中 |
| B10 | 策略与清单 | 展示生效来源。全局、画像、仓库、本机四层优先级，重工程和轻量模式、轻量建议、技术栈标签、仓库只可收紧的限制、清单路径覆盖与展示。 | 进行中 |

### D3a 用量洞察、会话与编队

| 编号 | 能力 | 最低验证场景 | 状态 |
| --- | --- | --- | --- |
| C01 | 全局总览 | 日期快捷项、自定义区间、单日联动、活动和归档、项目筛选、会话卡片与跳转。核对日用量费用双柱、八周热力、组成与模型、技能、工具、命令的反查。 | 进行中 |
| C02 | 会话入口 | 对话、上下文、编队、侧栏摘要、回复直达、工具栏、可改快捷键和浮层。切换不丢草稿、滚动、流式回答或分屏焦点，远程工作区不冒用本机路径。 | 进行中 |
| C03 | 明细和时间线 | 统计卡、上下文占用和余量、压缩点、输出预留、可见用量、等待与执行时长、吞吐。步与轮、总量与增量、时间线及里程碑有已知值对照。 | 进行中 |
| C04 | 上下文浏览器 | 检查历史快照、基准差分、分类折叠、DNA、矩形树图、原文、Markdown、JSON 树、高亮查询。缺失部分标示来源，长历史游标回溯与体积保护。 | 进行中 |
| C05 | 文件和命令 | 文件活动各排序与逐次详情、命令异常、语法高亮、按需输出及授权预览。长内容截断明确，越界、失效链接或非授权文件不展示。 | 进行中 |
| C06 | 编队 | 祖先、当前、父子、任务依赖、写入冲突、五段进度与偏差、泳道、消息流、运行状态、检视器与文件预览。测长会话、分叉和大量子任务，断线补齐不重复。 | 进行中 |
| C07 | 全文检索 | DSH 当前和历史会话索引、来源与工作区、日期、报错和命令筛选、中文英文高亮、分页、跳转、短词回退、Claude 可选只读预览。关注脱敏、重建、保留期与容量裁剪。 | 进行中 |

### D3b 模型、费用、余额与缓存

| 编号 | 能力 | 最低验证场景 | 状态 |
| --- | --- | --- | --- |
| D01 | 模型与费用 | 用 DSH 已配置提供方验证目录刷新、模型别名、调价、缓存价格、离线快照和未定价。断开 Google 服务仍能运行。验证导出与界面一致，账单与估算分列。 | 进行中 |
| D02 | 账号与计费 | 验证切号、切回、计费方式隔离、隐私和历史明细。按可用数据展示费用趋势、时间范围汇总、余额和预算。有真实周期才展示重置与校准。验证历史归档和恢复。 | 进行中 |
| D03 | 余额提醒与收尾 | 仅按可靠余额和用户阈值或明确预算触发提醒、限制新派工和收尾。验证主会话、子任务、自动化与交接。数据未知或过期时不误报、不强制拦截正常对话。自动提炼另按 H04 核实条件。 | 进行中 |
| D04 | 缓存诊断 | 核对缓存读写口径、突降、冷启动、重启、切模型、闲置、分叉、压缩及规则、技能、工具前缀变化。分开事实和推断，估算浪费与节省不计入真实消费。 | 进行中 |
| D05 | 冷启动及通知 | 大上下文切换、同模型重复切换、闲置、自动化豁免、按设置提醒或阻止。验证标题角标、已授权通知、冷却、已读和多窗口去重。 | 进行中 |
| D06 | 角色配表 | 主力、审查、视觉、实施、修复、监控、只读调研等角色按 DSH 可用模型和权限映射，只有一个可用模型也能执行。检查显式选择、切换保护、采纳统计、按需注入、无匹配模型时说明。 | 进行中 |

### D3c 工作流、质量与守卫

| 编号 | 能力 | 最低验证场景 | 状态 |
| --- | --- | --- | --- |
| E01 | 守卫总线 | 覆盖执行、文件操作、子任务、批量及嵌套工具。复用既有操作风险分类、确认、审计和限次放行。宿主拒绝始终优先。静默一小时到期恢复，安全与额度保护始终保留。 | 进行中 |
| E02 | 仓库卫生 | 提交前检查、项目自定义规则、编码与路径、敏感数据、规则体积、文档死链、技能描述、过时模型、插件上下文占用与冲突。验证命令行与面板提示一致。 | 进行中 |
| E03 | 审查 | 手动、设计盲审、日常与多代理审改。提交与最终收尾都验阈值、实质文件、证据清单、独立审查、防重复、豁免与统计。探索性子任务不能充当审查。 | 进行中 |
| E04 | 实机验证 | 改业务代码后区分未运行、静态或单测、替代验证和真实入口。收尾前提示和风险披露有上限，覆盖子任务写入、低额和自动化。 | 进行中 |
| E05 | 蓝图与执行板 | 冻结、实施、审改、实机验证、收口五阶段。验证 DSH 普通子代理及 Agent Teams 共享任务板两条路径，不依赖 AG 原生 swarm。核实前置体检、需确认、依赖环、写域冲突、计划漂移、角色分工、任务启动、失败升级及完工校验。 | 进行中 |
| E06 | 暂停和接力 | 建立检查点、恢复、交接、换会话、跨阶段续跑与停止清理。按 DSH 真实窗口评估阈值，确认新任务已接棒再结束旧任务。创建结果不明时防止双开。 | 进行中 |
| E07 | UI Craft | 前端意图与文件变化触发、设计系统复用、静态审计、日常和分工审查联动，纯问答无注入。检查独立开关和一次性跳过。 | 进行中 |
| E08 | Sculta 3D | 建模意图与文件触发、工具发现和缺失提示、语法核实、几何校验、四视图和多格式导出。验证误触发反例、命中与采纳统计及人工校准提案。 | 进行中 |
| E09 | 按需协议 | 通用常驻规则逐节对应 DSH 行为，跳过 AG 和 Google 专属约定。A 至 E 通道、非默认设置提示、跳过指令、人工确认、压缩后重入和统计各有正反例。无需唤醒时不增加静态提示负担。 | 进行中 |

### D3d 开发服务器

| 编号 | 能力 | 最低验证场景 | 状态 |
| --- | --- | --- | --- |
| F01 | 配置与发现 | 会话面板和全局控制台联动。共享配置、旧来源只读、本机覆写、框架探测、导入编辑、服务组与依赖。工具开关独立于人工管理。 | 进行中 |
| F02 | 进程管理 | 逐一实调五个服务工具。检查单项和组、临时环境、启动、停止、重启、顺延、就绪探针、退避、环形日志、清空、打开地址和配置、宿主退出与进程树。 | 进行中 |
| F03 | 占用与共存 | 显示端口占用并确认，临执行前复核进程身份，禁止误停。用测试服务验证两端或多窗口竞启、控制端重载、附着、服务归属及退出顺序。 | 进行中 |
| F04 | Google Flow | 排除生图、编辑、放大、登录、浏览器操作与专属产物流程。无需开发替代方案。通用文件及图片预览仍按 C05、C06 验收。 | 范围外 |

### D3e 面板、运维与分发

| 编号 | 能力 | 最低验证场景 | 状态 |
| --- | --- | --- | --- |
| G01 | 界面与设置 | 主入口及各业务视图、设置分组搜索、数字格式、主题、隐私、配置导入导出、校验和恢复默认。核对所有适用设置的实际效果、关闭路径、多窗口同步与重启持久化。 | 进行中 |
| G02 | 守护与能力 | 查看生效规则、技能、配表、审计明细、过滤、清空、统计、静默、能力冲突和上下文占用。全局关闭后仍能重新进入管理页。 | 进行中 |
| G03 | 后台服务 | 七项后台职责按 DSH 可用来源适配，分别能看状态、上次结果、错误、启停条件、手动触发及重试。诊断 DSH 插件连接、能力、版本和依赖，不提供 AG 调试端口修复或 Google 账号引导。 | 进行中 |
| G04 | 导出和维护 | 用量、费用与可用周期 CSV/JSON、脱敏诊断、近期提炼失败、备份恢复、存量扫描、定向清理、日志中断续作、索引复核。清理只在可恢复的隔离副本测试。 | 进行中 |
| G05 | 安装与更新 | 桌面与 Web 分开验插件包安装、版本检查、空闲更新、忙时推迟、失败恢复、更新说明、多窗口已读、禁用和卸载。受管理器限制的步骤需有等效操作与明确缺口，不能覆盖共享数据。 | 进行中 |

### D4 证据、记忆治理与提炼

| 编号 | 能力 | 最低验证场景 | 状态 |
| --- | --- | --- | --- |
| H01 | 证据账本 | 采集执行失败、纠正、送达、取用、复发、漏送与误送。区分展示和实际采纳，排除提炼自身、父链继承和重试重复，保留可追溯依据。 | 进行中 |
| H02 | 健康调整 | 核实每日水位、触发条件补充和收窄、软档 T0 至 T2、待核实、置顶、闲置降档与归档、审批保护、撤销及重新激活。自动调整不能擅改正文。 | 进行中 |
| H03 | 硬约束 | T3 命令守卫与 T4 常驻规则逐项审批。验证近七天匹配预览、过宽拒收、警告和严格、一次放行有效期与目录、冷缓存应用、待办取消、补丁冲突和撤销。 | 进行中 |
| H04 | 调度与隔离 | 项目、全局、复审与手动触发。验证空闲、账号、可靠余额或用户预算、上限、任务认领、项目滚动 24 小时、周或新证据、自动关闭与手动保留。没有可靠依据时暂停自动消耗，保留手动入口。并发及重启不重复扣费。 | 进行中 |
| H05 | 真实提炼 | 在专用工作区核实模型、规则和导出范围。检查创建、绑定、运行、报告、提交、收件箱和后续收尾，重放结果不明、迟到、格式错误、触发器丢失、中断与恢复。 | 进行中 |
| H06 | 复审与看板 | 检查采纳、合并、剔除理由、定点改判、拆分、改写、跨范围、校准、守不住和漏送。整组批准及撤销验证原件版本，冲突不半写，普通源码仍审查。 | 进行中 |

### D5 集成回归与交付

| 编号 | 能力 | 最低验证场景 | 状态 |
| --- | --- | --- | --- |
| I01 | 端到端 | 用同一合成项目完成 AG → DSH → AG 和反向保存、送达、审批、修订、停送与撤销。两个宿主独立及同时运行分别验。未安装另一宿主也能新建项目并完成主流程。 | 进行中 |
| I02 | 版本矩阵 | 同版、升级一端、回退一端、旧数据、损坏索引、并发迁移、异常退出、卸载后重装。核查文件、数据库、锁、后台任务、用户原件与可恢复性。 | 进行中 |
| I03 | 性能与隐私 | 对比禁用与启用插件、冷与热路径的首轮、工具、页面和后台代价。记录样本量、延迟分位、内存与索引增长，复核长历史、脱敏、跨工作区和消息隔离。 | 进行中 |
| I04 | 交付复核 | 逐项核对源码清单、AG 构建回归、DSH 包实测、文档、安装升级卸载、已知差异、缓存影响及恢复条件。核实 DSH 包无天工自带 Flow 技能、路由、入口和强制 Google 依赖。AG 包保留原有能力。每个未通过项保留编号。 | 进行中 |

## 2. 源码入口对照

下列清单按基线源码提取，同一能力可能有多种入口，不合计为功能数。使用时按原文件和历史提交核对。每一行都需记录 DSH 对应入口与例外，组内字段要逐个确认。除静态清单外，界面事件、订阅、推送、快捷键、授权与后台状态也按第 1 节验证。

### 2.1 分发技能（基线 10 项，DSH 交付 9 项）

按 `skills/*/SKILL.md` 目录盘点，对纳入 DSH 的技能同时测试自动与显式调用、附带资源、命令名冲突和 DSH 工具说明。另逐节核对 `rules/AGENTS.md`，特别是记忆、余额提醒、审查、实机验证与派工协议。

| 行为编号 | 基线入口 | DSH 实现与核对结果 |
| --- | --- | --- |
| H04、H05、H06 | `evolve` | 待核对 |
| F04 | `flow-image` | 范围外，仅保留在 AG 包 |
| D03、E06 | `handoff`、`pause`、`resume`、`relay` | 待核对 |
| E03 | `review` | 待核对 |
| E08 | `sculta-3d` | 待核对 |
| E05、E06 | `swarm-playbook` | 待核对，采用 DSH 子代理与 Agent Teams |
| E07 | `ui-craft` | 待核对 |

### 2.2 模型工具（10 项）

按 `src/mcp/server.mjs` 的注册名盘点。检查参数、缺省值、结果、权限、错误、开关与重复注册。`mcp_config.json` 中的急加载工具须核实在 DSH 首轮可用。

| 行为编号 | 基线入口 | DSH 实现与核对结果 |
| --- | --- | --- |
| B02、B03、B04 | `memory_save`、`memory_update`、`memory_forget`、`memory_get`、`memory_search` | 待核对 |
| F01、F02、F03 | `dev_server_list`、`dev_server_configure`、`dev_server_start`、`dev_server_stop`、`dev_server_logs` | 待核对 |

### 2.3 守卫模块（16 个文件）

按 `src/modules/quota-guard/*.mjs` 文件名盘点。将 `hooks.json` 与 `src/hooks/dispatch.mjs` 的 `PreInvocation`、`PreToolUse`、`Stop` 映射到实际请求、执行和收尾时点。

| 行为编号 | 基线入口 | DSH 实现与核对结果 |
| --- | --- | --- |
| E05 | `blueprint-guard`、`swarm-plan-drift` | 待核对 |
| H03 | `command-guard` | 待核对 |
| E03 | `daily-review-guard` | 待核对 |
| E01、E09 | `escape-hatch` | 待核对 |
| A02、E01 | `helpers`、`index`、`pre-invocation`、`pre-tool-use`、`stop` | 待核对 |
| E04 | `live-verification-guard` | 待核对 |
| B04 | `memory-delivery` | 待核对 |
| E07、E08、E09 | `on-demand-inject` | 待核对 |
| E06 | `relay-guard` | 待核对 |
| E02 | `repo-hygiene-guard` | 待核对 |
| E01 | `safety-fence` | 待核对 |

### 2.4 CLI（5 个入口及 43 个具名子命令）

按 `src/cli/*-cli.mjs` 及具名命令分支盘点。点号后为子命令，实际以空格分隔。核对帮助、参数、JSON、退出码及相对资源定位。两项审计工具还要按各自帮助核对选项。

| 行为编号 | 基线入口 | DSH 实现与核对结果 |
| --- | --- | --- |
| E05 | `blueprint-cli.init`、`blueprint-cli.validate`、`blueprint-cli.approve`、`blueprint-cli.advance`、`blueprint-cli.check-scope`、`blueprint-cli.status`、`blueprint-cli.render-board`、`blueprint-cli.close`、`blueprint-cli` | 待核对 |
| E06 | `relay-cli.init`、`relay-cli.status`、`relay-cli.complete-stage`、`relay-cli.handoff`、`relay-cli.stop`、`relay-cli.clear`、`relay-cli` | 待核对 |
| E02 | `hygiene-audit-cli` | 待核对 |
| E07 | `ui-audit-cli` | 待核对 |
| B05、H01、H05、H06 | `evolution-cli`、`evolution-cli.scan`、`evolution-cli.evidence`、`evolution-cli.mark-reviewed`、`evolution-cli.review-memories`、`evolution-cli.report`、`evolution-cli.import-proposals`、`evolution-cli.list`、`evolution-cli.status` | 待核对 |
| B07、G04 | `evolution-cli.migrate`、`evolution-cli.relocate`、`evolution-cli.migration-status`、`evolution-cli.scan-secrets`、`evolution-cli.redact-search-cache`、`evolution-cli.redact-secrets`、`evolution-cli.reconcile` | 待核对 |
| B07 | `evolution-cli.import-status`、`evolution-cli.import-enable`、`evolution-cli.import-disable`、`evolution-cli.import-sync`、`evolution-cli.import-link`、`evolution-cli.convert-external`、`evolution-cli.mark-duplicate` | 待核对 |
| B08 | `evolution-cli.skills-status`、`evolution-cli.skills-host`、`evolution-cli.skills-sync`、`evolution-cli.skills-adopt` | 待核对 |
| B09 | `evolution-cli.rules-status`、`evolution-cli.rules-connect`、`evolution-cli.rules-disconnect` | 待核对 |

### 2.5 配置（115 个叶子字段）

按 `src/core/settings.mjs` 的 `DEFAULT_SETTINGS` 叶子盘点，数组按一个字段计算。含配置版本和内部字段，不等于界面开关数。对适用字段先核对默认值、校验、依赖和重置，再验证实际生效。`autoEnableCdp` 等原字段只对应 AG 机制，DSH 的连接健康与恢复另验。

| 行为编号 | 基线入口 | DSH 实现与核对结果 |
| --- | --- | --- |
| A01、G01 | `schemaVersion`、`enabled`、`modules.quotaGuard.enabled` | 待核对 |
| G05 | `autoUpdate.autoCheckOnStart`、`autoUpdate.autoInstallOnIdle`、`autoUpdate.checkIntervalHours`、`autoUpdate.repository` | 待核对 |
| D02、D03、D06 | `modules.quotaGuard.quota.enabled`、`modules.quotaGuard.quota.freshnessMinutes`、`modules.quotaGuard.quota.singleSession5hWindDownPct`、`modules.quotaGuard.quota.swarm5hSoftFreezePct`、`modules.quotaGuard.quota.swarm5hHardWindDownPct`、`modules.quotaGuard.quota.weeklySoftFreezePct`、`modules.quotaGuard.quota.weeklyWindDownPct`、`modules.quotaGuard.quota.blockThirdPartyPool` | 按 D02、D03 核实通用开关与时效。固定 5h、周阈值及 AG 池规则范围外 |
| D04、D05 | `modules.quotaGuard.cacheProtection.coldStartBreakerEnabled`、`modules.quotaGuard.cacheProtection.coldStartMinCtxTokens`、`modules.quotaGuard.cacheProtection.coldStartIdleMinutes`、`modules.quotaGuard.cacheProtection.coldStartModelSwitchAction`、`modules.quotaGuard.cacheProtection.coldStartIdleAction`、`modules.quotaGuard.cacheProtection.exemptAutomationColdStart`、`modules.quotaGuard.cacheProtection.blockDuplicateSameModelSwitch`、`modules.quotaGuard.cacheProtection.blockLargeCtxModelSwitch`、`modules.quotaGuard.cacheProtection.largeCtxSwitchThresholdTokens`、`modules.quotaGuard.cacheProtection.largeCtxSwitchAction` | 待核对 |
| D06 | `modules.quotaGuard.modelRouting.requireExplicitSwarmModel`、`modules.quotaGuard.modelRouting.autoFillModelByRoleName`、`modules.quotaGuard.modelRouting.enforceMonitorModel`、`modules.quotaGuard.modelRouting.enforceResearchSubagentFlash`、`modules.quotaGuard.modelRouting.researchSubagentModel`、`modules.quotaGuard.modelRouting.readOnlySubagentTypes`、`modules.quotaGuard.modelRouting.roles.l1Core`、`modules.quotaGuard.modelRouting.roles.codeReviewer`、`modules.quotaGuard.modelRouting.roles.visualReviewer`、`modules.quotaGuard.modelRouting.roles.l2Worker`、`modules.quotaGuard.modelRouting.roles.fixer`、`modules.quotaGuard.modelRouting.roles.monitor` | 映射 DSH 角色和可用模型，Flash 强制绑定及固定 Gemini 默认值范围外 |
| E03、E05 | `modules.quotaGuard.swarmWorkflow.requireBlueprintGate`、`modules.quotaGuard.swarmWorkflow.autoReviewLoopEnabled`、`modules.quotaGuard.swarmWorkflow.stopGateRequireReview`、`modules.quotaGuard.swarmWorkflow.escalationRetryLimit`、`modules.quotaGuard.swarmWorkflow.planDriftReminderEnabled`、`modules.quotaGuard.swarmWorkflow.planDriftMinMissingWorkers` | 待核对 |
| E04 | `modules.quotaGuard.liveVerification.enabled`、`modules.quotaGuard.liveVerification.stopGateEnabled` | 待核对 |
| E03 | `modules.quotaGuard.dailyReview.enabled`、`modules.quotaGuard.dailyReview.commitGateEnabled`、`modules.quotaGuard.dailyReview.stopGateEnabled`、`modules.quotaGuard.dailyReview.minSubstantiveFiles`、`modules.quotaGuard.dailyReview.minChangedLines`、`modules.quotaGuard.dailyReview.maxInterceptsPerBatch` | 待核对 |
| E07 | `modules.quotaGuard.uiCraft.enabled`、`modules.quotaGuard.uiCraft.autoInjectEnabled`、`modules.quotaGuard.uiCraft.staticAuditEnabled` | 待核对 |
| E08 | `modules.quotaGuard.sculta3d.enabled`、`modules.quotaGuard.sculta3d.autoInjectEnabled` | 待核对 |
| E02 | `modules.quotaGuard.repoHygiene.enabled`、`modules.quotaGuard.repoHygiene.commitGateEnabled`、`modules.quotaGuard.repoHygiene.reviewAttachEnabled`、`modules.quotaGuard.repoHygiene.blockPersonalPaths`、`modules.quotaGuard.repoHygiene.maxRuleWarnBytes`、`modules.quotaGuard.repoHygiene.maxRuleBlockBytes`、`modules.quotaGuard.repoHygiene.maxInterceptsPerBatch` | 待核对 |
| E06 | `modules.quotaGuard.sessionRelay.enabled`、`modules.quotaGuard.sessionRelay.ctxThresholdTokens`、`modules.quotaGuard.sessionRelay.finalItemMaxCtxTokens`、`modules.quotaGuard.sessionRelay.maxCompactions`、`modules.quotaGuard.sessionRelay.maxWorkers`、`modules.quotaGuard.sessionRelay.maxHops`、`modules.quotaGuard.sessionRelay.confirmRunningTimeoutSec` | 待核对 |
| B02、B04、H01、H04 | `modules.quotaGuard.evolution.enabled`、`modules.quotaGuard.evolution.autoEvolveEnabled`、`modules.quotaGuard.evolution.frictionCollectionEnabled`、`modules.quotaGuard.evolution.instantMemoryEnabled`、`modules.quotaGuard.evolution.memoryRecallEnabled`、`modules.quotaGuard.evolution.memoryRecallMaxChars`、`modules.quotaGuard.evolution.memoryRecallMaxPerTurn`、`modules.quotaGuard.evolution.miningIntervalHours`、`modules.quotaGuard.evolution.inboxSoftCap` | 待核对 |
| E01 | `modules.quotaGuard.safetyFence.enabled`、`modules.quotaGuard.safetyFence.maxForceAskPerTurn` | 待核对 |
| B10 | `modules.projectPolicy.enabled`、`modules.projectPolicy.defaultProfile`、`modules.projectPolicy.allowRepoOverride` | 待核对 |
| F01、F02、F03、G03 | `modules.devServers.enabled`、`modules.devServers.overviewPanelEnabled`、`modules.devServers.agentToolsEnabled`、`modules.devServers.autoEnableCdp`、`modules.devServers.autoDetectEnabled`、`modules.devServers.stopOnHostExit`、`modules.devServers.maxLogLines`、`modules.devServers.readyTimeoutSec`、`modules.devServers.showOtherWorkspaces` | 待核对 |
| C01、C02、C03、C04、C05、C06、G01 | `modules.insights.enabled`、`modules.insights.sessionTabsEnabled`、`modules.insights.resetTabOnConversationChange`、`modules.insights.fleetTabVisibility`、`modules.insights.defaultOverviewRange`、`modules.insights.defaultTimelineGranularity`、`modules.insights.defaultTimelineMode`、`modules.insights.contextPlacement`、`modules.insights.overviewAutoSteps`、`modules.insights.defaultDeltaBase`、`modules.insights.defaultToolSort`、`modules.insights.defaultFileSort`、`modules.insights.contextJumpEnabled`、`modules.insights.contextModalShortcut`、`modules.insights.numberFormat` | 待核对 |
| D02 | `modules.insights.accountEmailPrivacy` | 待核对 |
| D05 | `modules.insights.reminders.titleBadgeEnabled`、`modules.insights.reminders.systemNotificationEnabled`、`modules.insights.reminders.cacheIdleLeadMinutes`、`modules.insights.reminders.cooldownSec` | 待核对 |
| C07 | `modules.insights.search.enabled`、`modules.insights.search.indexClaudeHistory` | 待核对 |

### 2.6 面板与会话操作（108 个 RPC）

按 `src/sidecar/cdp-bridge.mjs`、`src/sidecar/memory-console-rpc.mjs` 与 `src/core/insights-contract.mjs` 的命名操作盘点。包含只适用于 AG 的内部传输动作，记录替代职责。检查所有子动作、调用权限、刷新、错误和取消。

| 行为编号 | 基线入口 | DSH 实现与核对结果 |
| --- | --- | --- |
| F01、F02、F03 | `servers.ping`、`servers.list`、`servers.configure`、`servers.start`、`servers.stop`、`servers.startGroup`、`servers.stopGroup`、`servers.saveGroups`、`servers.findPortOwner`、`servers.killPortOwner`、`servers.stopAll`、`servers.logs`、`servers.clearLogs`、`servers.openUrl`、`servers.openConfig` | 待核对 |
| G01 | `panel.getState`、`panel.saveSettings`、`panel.resetSettings`、`panel.openExternalUrl`、`panel.importSettings` | 待核对 |
| D02 | `panel.getQuotaHistory`、`panel.getQuotaCycleDetail`、`panel.reportHostByokState` | 核对可用历史与计费来源，AG 专属自付状态上报范围外 |
| G02 | `panel.getEvents`、`panel.clearEvents`、`panel.getCapabilities` | 待核对 |
| G05 | `panel.checkUpdate`、`panel.getReleaseNotes`、`panel.ackUpdateNotes`、`panel.applyUpdate` | 待核对 |
| F01、F02、G03 | `panel.devServersStatus`、`panel.devServersAction`、`panel.devServersCdpAction` | 待核对 |
| G03 | `panel.getRuntimeHealth`、`panel.runServiceTask` | 待核对 |
| D01、D06 | `panel.refreshModelCatalog` | 待核对 |
| G04 | `panel.exportDiagnostics` | 待核对 |
| D05 | `panel.ackReminder` | 待核对 |
| B05、B06 | `evolution.getSummary`、`evolution.previewReminders`、`evolution.listInbox`、`evolution.proposeChange`、`evolution.previewChange`、`evolution.decideProposal` | 待核对 |
| H02、H06 | `evolution.listCalibrations`、`evolution.undoCalibration` | 待核对 |
| H03 | `evolution.getGuardOptions`、`evolution.listRulePatches`、`evolution.undoRulePatch`、`evolution.cancelRulePatch`、`evolution.applyRulePatchNow` | 待核对 |
| B05、H02 | `evolution.listMemories`、`evolution.upsertMemory`、`evolution.updateMemoryStatus`、`evolution.syncMemoriesNow`、`evolution.getConsoleState`、`evolution.resyncMemoryFiles`、`evolution.discardMemoryFileEdit`、`evolution.getMemoryDetail`、`evolution.editMemory`、`evolution.deleteMemory`、`evolution.setMemoryPinned`、`evolution.setMemoryTier`、`evolution.rollbackRevision` | 待核对 |
| H01、H04、H05、H06 | `evolution.runMiningNow`、`evolution.listReports`、`evolution.getReport`、`evolution.getDashboard`、`evolution.reviewMemories`、`evolution.runSemanticEvolveNow`、`evolution.reconsider` | 待核对 |
| B07 | `evolution.convertExternalMemory`、`evolution.markExternalDuplicate` | 待核对 |
| B10 | `policy.getEffective`、`policy.setProfile`、`policy.dismissLightModeSuggestion` | 待核对 |
| E01 | `silent.getState`、`silent.enable`、`silent.clear` | 待核对 |
| B07 | `external.getStatus`、`external.setEnabled`、`external.linkProject`、`external.dismissHint`、`external.syncNow`、`external.listProjectRuleHints`、`external.addProjectRuleReference` | 待核对 |
| B08 | `skills.getStatus`、`skills.setHostEnabled`、`skills.generateNow`、`skills.adopt`、`skills.preview` | 待核对 |
| B09 | `rules.getStatus`、`rules.connect`、`rules.disconnect`、`rules.cancelPending` | 待核对 |
| B07 | `migration.getStatus`、`migration.acknowledgeRepo` | 待核对 |
| B10、E03 | `review.getChecklist` | 待核对 |
| C01 | `insights.overview` | 待核对 |
| C02、C03、C04 | `insights.session`、`insights.stepDetail`、`insights.sessionDelta`、`insights.sessionHistory`、`insights.sessionOverviewCard` | 待核对 |
| C05、C06 | `insights.fleet`、`insights.previewFile` | 待核对 |
| C07 | `insights.searchSessions`、`insights.searchStatus` | 待核对 |

### 2.7 服务控制（16 个请求路径）

按 `src/sidecar/control-server.mjs` 的路径分支盘点。核对每个路径承载的职责，原端口及 AG CDP 操作无需搬入 DSH。

| 行为编号 | 基线入口 | DSH 实现与核对结果 |
| --- | --- | --- |
| A01、A02、G01、G03 | `/rpc`、`/runtime/stop`、`/cdp/action`、`/settings/reload` | 待核对 |
| F01、F02、F03 | `/servers/list`、`/servers/all`、`/servers/configure`、`/servers/start`、`/servers/stop`、`/servers/groups`、`/servers/find-port-owner`、`/servers/kill-port-owner`、`/servers/logs`、`/servers/clear-logs`、`/servers/open-url`、`/servers/open-config` | 待核对 |

### 2.8 后台职责（7 项）

按 `src/sidecar/cdp-bridge.mjs` 的 `panel.runServiceTask` 分支核对，均需通过 G03 的状态与操作验证。

| 行为编号 | 基线任务 | DSH 实现与核对结果 |
| --- | --- | --- |
| D02、D03 | `quotaSampler` | 按 DSH 来源核对余额或预算，无来源时标明不可用，不启动 AG 采样器 |
| D04、D05 | `cacheMonitor` | 待核对 |
| C01、C03、D04 | `contextLedger` | 待核对 |
| D01 | `pricingSync` | 仅同步适用的费率，Google 专用来源范围外 |
| G05 | `autoUpdate` | 待核对 |
| H01、H02、H04 | `evolutionMaintainer` | 待核对 |
| D05 | `reminderEngine` | 待核对 |

### 2.9 常驻协议与跨模块回归

下表把不对应单个设置或 RPC 的行为落实到源文件和现有测试。测试名相对于 `test/`。这些用例提供既有行为的基线，DSH 仍需补充适配器、跨进程和真实宿主验收。

| 行为编号 | 基线文件或入口 | 需要补验的内容 |
| --- | --- | --- |
| A03、B01 | `src/core/workspace-key.mjs`、`tiangong-home.test.mjs`、`repo-tiangong.test.mjs` | 同项目跨端键一致，实际写入仍指向当前 worktree，同名不同路径隔离 |
| A04、I02 | `evolution-store.test.mjs`、`legacy-db-relocation.test.mjs`、`migration-boundaries.test.mjs` | 旧库和原件快照，交叉启动、文件锁竞争、中途退出、旧版本回读及恢复 |
| A05、I04 | `scripts/build.mjs`、`src/core/release-package.mjs`、`mcp-and-bundle.test.mjs` | 产物使用独立根目录，解包后单独加载、升级和卸载，检查宿主文件清单与缓存差异 |
| I01 | `repo-memory-sync.test.mjs`、`memory-delivery.test.mjs`、`memory-delivery-ledger.test.mjs` | 在两个不同运行目录和同一测试天工目录中双向操作，验证第二端能感知修订、撤销、删除及来源停用 |
| I03 | `diagnostic-export.test.mjs`、`secret-insights-sinks.test.mjs`、`secret-memory-sinks.test.mjs` | 合成敏感标记经过两端输入、索引、缓存、报错、提炼、诊断和备份后逐处检查，记录冷热路径开销 |
| E03、E05、E06、D06 | `rules/AGENTS.md` 开头及第 1 至 3 节，`blueprint.test.mjs`、`relay.test.mjs` | 分工判据、反假完工、重试升级、角色生命周期、授权与换棒边界在 DSH 上有效 |
| D03、D06、F01、F02、F04 | `rules/AGENTS.md` 第 4 至 6 节，`hooks.test.mjs`、`dev-servers-supervisor.test.mjs` | 第 4 节保留角色选择与按余额或预算收尾，第 5 节验服务托管，第 6 节 Flow 路由范围外 |
| E01、E04、B02、B04、H01 | `rules/AGENTS.md` 第 7 至 9 节，`safety-fence.test.mjs`、`memory-delivery-guards.test.mjs` | 实机验证、静默边界、即时记忆、证据和工具名逐项与真实调用一致 |

## 3. 验收与续跑记录

以下表格留给实施与验收人员。初始状态尚未开始 D0，不能把本清单自身的核对记为适配通过。

### 3.1 D0 实测及基线增补

| 行为、版本和环境 | 候选接口与实际观察 | 证据或复现命令 | 实施路径与差异 |
| --- | --- | --- | --- |
| DSH 0.3.0-rc.1（Desktop 打包版）/ 插件加载与卸载 | 方案撰写时为 0.2.3-alpha.4，实测已升到 0.3.0-rc.1，下列均为该版本实测。`cordis.patch.yml` 的 `- insert:` 行生效；`dsh --profile <name> --patch <yaml>` 可叠加探针或本地包入口（`name` 支持绝对路径，相对路径锚定在渲染后的补丁文件旁）；插件 `apply` 与 `ctx.effect` 卸载函数按序执行，卸载后无残留监听。 | `node scripts/dsh-probe.mjs --patch .tmp/dsh-d1/patch.template.yml --task "运行天工适配探针"`（隔离 DSH_HOME、TIANGONG_DSH_DATA、TIANGONG_HOME，真实 profile 未触碰） | 交付形态定为 `packages/dsh` 独立 bundle（`dsh.bundle.patch` + `engines.dsh`）；探针用 `--patch` 注入，正式安装走插件页或 plugin_manager。 |
| DSH 0.3.0-rc.1 / 事件时序 | 一次会话的实测顺序：`agent/created` → `agent/status(running)` → `turn/start` → `agent/pre-step`(waterfall) → `step/start` → `system/message` → `user/message` → `assistant/message` → `tool/call` → `tools/pre-execute` → 工具执行 → `tools/post-execute` → `tools/result` → `tool/result` → `step/end` → `agent/turn-stopping`(serial) → `turn/end` → `agent/status(idle)`。`session/event` 为提交后逐条事件流，含 `request/header`、`request/context`。 | 同上，探针日志 `probe.jsonl` | AG 的 PreInvocation 映射到 `agent/pre-step`，PreToolUse 映射到 `tools/pre-execute`（外加 `ctx.tools.guard` 做单调拒绝），Stop 映射到 `agent/turn-stopping`。 |
| DSH 0.3.0-rc.1 / 收尾继续 | 在 `agent/turn-stopping` 中调用 `agent.steer(UserMessage)` 会让同一轮继续一个 step（实测 step 3 复跑）；`turn-stopping` 以数据决定收尾，不靠监听器顺序。 | 同上 | 审查、实机验证、接力等「收尾前要求继续一次」一律用 `steer`，不用 `followup`（后者另起一轮）。 |
| DSH 0.3.0-rc.1 / 上下文注入 | `agent.inject(UserMessage)` 在 `turn/start` 时注入，进入同一轮 step 1 的 pre-step 批量（候选消息 1 → 2）；`agent/inbox/inserted` 与 `agent/inbox/claimed` 可观测。 | 同上 | 记忆索引与项目经验常驻用 `systemPrompt.section`，按需情境提醒用 `agent.inject`。 |
| DSH 0.3.0-rc.1 / 提示词 | `ctx.systemPrompt.section({ name, order, text })` 注册成功，order 9500 落在 `mcp-resource-servers` 之后、`deployment:persona-suffix` 之前；`ctx.systemPrompt.context({ name, order, text })` 出现在上下文列表末尾。`SECTION_ORDERS` 键值可直接引用（如 `DELIVERABLE_FILE_REFERENCES: 9000`、`STRUCTURED_OUTPUT: 9900`）。 | 同上 | 天工常驻协议用 section（order 9700）；动态事实（工作区、记忆索引摘要）用 context 或 section 的函数文本。 |
| DSH 0.3.0-rc.1 / 工具注册 | `ctx.tools.register({ name, description, parameters(JSON Schema), output.schema, output.render, execute })` 生效，模型可直接调用并拿到 render 文本；`apply` 阶段调用 `ctx.tools.getAll()` 会抛 `ToolRegistryUnavailableError`（注册表尚未加载）。 | 同上 | 10 个模型工具改为宿主原生 ToolDefinition；需要读注册表的诊断代码延迟到首次调用。 |
| DSH 0.3.0-rc.1 / 会话事实与用量 | `session/event` 覆盖 `turn/start`、`step/start`、`user/message`、`system/message`、`assistant/message`（含 `usage.inputTokens/outputTokens/cacheReadTokens/cacheWriteTokens`）、`tool/call`、`tool/result`、`request/header`、`request/context`、`step/end`、`turn/end`；`session/title` 等由宿主插件追加。 | 同上 | C 组（洞察）与 D 组（用量/缓存）改从这里取数，不再解析 AG 数据库与会话表。 |
| DSH 0.3.0-rc.1 / 无 Google 依赖独立运行 | 隔离 DSH_HOME、无任何凭据、无网络（使用自建 Mock LLM 适配器）时，完整跑通多步对话、工具调用与收尾；天工未发起 Google 专用请求、未弹登录、未报缺失服务。 | 同上（Mock 适配器见 `.tmp/dsh-d0/mock-llm.mjs`） | A01 独立运行基线成立；后续 D5 用同一隔离方式复跑。 |

### 3.2 最小排除项与未完成项

| 行为编号与最小子项 | 状态 | 专属依赖依据或实际阻塞 | DSH 保留部分及验收依据 | 后续条件 |
| --- | --- | --- | --- | --- |
| A05、G05 的安装形态差异 | 已知差异 | DSH 的客户端声明（`dsh.client`、`./client`）只在按包名挂载时被识别；直接以文件路径 `--patch` 挂载时宿主只加载宿主半侧 | 宿主侧功能（工具、提示词、守卫、开发服务器、控制台接口）两种挂载方式都可用；脚本 `scripts/dsh-bundle-probe.mjs` 用包名挂载验证客户端 bundle 已进入应用 bundle | 正式安装一律按包名（插件页或 plugin_manager） |
| E03 的 monitor 锁定、E05 的角色补填、D06 的只读子代理降档 | 降级实现 | 这三项在 AG 通过改写工具参数（`overwrite`）实现；DSH 的 `tools/pre-execute` 只能返回 allow/deny/ask，没有参数改写通道 | 遇到需要改写的判定，DSH 侧返回 deny 并在理由里给出具体要求，模型按提示重新提交；判定本身与阈值保持不变 | 若宿主未来提供参数改写通道再升级为等价改写 |
| D01、D02 的费用与余额 | 部分实现 | DSH 没有提供跨提供方的官方价格接口，余额只有在账号体系支持时才可取 | 用量按供应商语义分列（输入、缓存读、缓存写、输出）；有本地价格快照时计价，未知模型列为未定价不按 0 计；余额不可知时显示「不可用」并暂停自动消耗 | 接入价格快照或账号余额接口后再补 |
| F04、B08、E09 的 Flow 技能和路由 | 范围外 | `skills/flow-image/SKILL.md` 要求 Google Flow 登录、服务额度与 AG 浏览器，`rules/AGENTS.md` 第 6 节指定该路由 | C05、C06 保留普通预览。I04 核对分发隔离 | 无需登录或补测 Flow |
| D01、G03 的 Google 定价来源 | 范围外 | `src/core/pricing-store.mjs` 的 Google AI Studio、Vertex 专用同步 | D01 验证 DSH 可用来源与离线费率 | 不要求接入 Google |
| D02、D03、G03、H04 的固定配额及账号探测 | 范围外 | `src/core/quota-sampler.mjs`、`src/core/host-byok.mjs`、`src/core/evolution-scheduler-gates.mjs` 依赖 AG 账号状态和 Gemini 配额 | 核对 DSH 用量、费用、可用余额提醒和预算控制，缺少数据不推算固定窗口 | 不要求 AG 账号或快照 |
| D06、E05、H05 的 AG 指令、模型池与固定模型 | 范围外 | `rules/AGENTS.md` 第 1 至 4 节、`skills/evolve/SKILL.md` 的宿主专属约定 | 在 DSH 以可用模型验证 Teams、分工、审查和提炼 | 不要求 Gemini 或 Flash |

### 3.3 验收记录

| 阶段与行为编号 | 冻结提交或差异范围 | 验证环境与命令 | 预期及实测、失败数、跳过数 | 缺口与复验结论 |
| --- | --- | --- | --- | --- |
| D0（A01、A02 基线） | 工作树未提交（D0 探针与 `src/hosts/dsh` 骨架） | 隔离 DSH 0.3.0-rc.1：`node scripts/dsh-probe.mjs --patch .tmp/dsh-d1/patch.template.yml --task "运行天工适配探针"` | 预期加载探针与 `packages/dsh`、跑完多步会话；实测 exit 0，`tiangong_status` 被模型调用并返回宿主信息，子系统 events/prompt/tools 全部装配成功，失败 0、跳过 0 | 客户端插槽、设置页、安装/升级/卸载通道尚未实测，D0 结论仅覆盖宿主事件与工具链 |
| D0 事件时序（A02、E01、E03、E06 前置） | 同上 | 同上，探针日志 `probe.jsonl` 共 63 条 | 预期核对全链顺序；实测 `agent/created → pre-step → tools/* → turn-stopping → turn/end` 完整，`steer` 在收尾时成功续跑一个 step | 压缩、取消、fork、恢复、并行工具尚未纳入本批探针，列入 D0 后续批次 |
| D1 独立包与生命周期（A01、A05） | `packages/dsh` + `src/hosts/dsh/**` + `scripts/build-dsh.mjs` | `node scripts/build-dsh.mjs`；`node scripts/dsh-probe.mjs --patch .tmp/dsh-d1/patch.template.yml --task "验证记忆与技能装配"`；`node scripts/dsh-bundle-probe.mjs --task "包外安装探针"` | 预期该包在无 AG、无凭据、无网络的隔离 DSH_HOME 中加载；实测 8 个子系统（console/dev-server-tools/events/guards/memory-tools/prompt/skills/tools）全部装配成功，`tiangong_status` 返回宿主与子系统状态；解包到包外 `node_modules/@tiangong/dsh` 用包名挂载同样通过 | 安装/升级/卸载通道、desktop profile 启动、双端共存尚未实测 |
| D3e 客户端界面（C02、G01 前置） | `src/hosts/dsh/client/index.js` + `packages/dsh` 的 `dsh.client` 与 `./client` 导出 + `scripts/dsh-bundle-probe.mjs` | 隔离 web profile（`--profile web --patch`，端口 60211）实测：`__DSH_BOOT__` 的应用 bundle 包含 `@tiangong/dsh/client.js`，浏览器端按模块表格式登记 factory；`/tg/api` 在已认证会话下返回 `status`、`insights.overview`、`log.recent`、`devservers.events` | 预期客户端能在宿主模块表中登记并被加载；实测 combo 路由含天工客户端、控制台接口鉴权与返回正确 | 浏览器内渲染与设置页可见性未做像素级验证（无浏览器控制）；以文件路径挂载时宿主不识别客户端声明，需按包名安装，已记为已知差异 |
| D3e 客户端界面组件（C02、D02、D04、G01、G02、H06 前置） | `src/hosts/dsh/client/{api,memory-panel,cost-panel,evolution-panel,index}.js` | `test/dsh-client-ui.test.mjs` 7 条 + `test/dsh-client-materialize.test.mjs` 2 条：按宿主模块表物化 factory 取出四个组件、apply 只在插槽存在时注册、插槽缺失不抛错、产物无危险 DOM/emoji/第二份 React；设置页挂「天工」（状态/用量/费用/缓存/演进/日志/开发服务器），会话面板挂「记忆」分栏（近期记忆、置顶、T0–T2 调档、删除，仓库共享记忆二次确认） | 预期组件能真正被宿主物化；实测用 vm 复刻宿主 `__ModuleLoader__.load` 语义后 `factory(require)` 正常导出 `apply/inject/name` 与四个组件，且只请求 `react` | 浏览器内实际渲染、插槽可见性与交互未做像素级验证；记忆分栏无法在浏览器侧复算当前工作区哈希，默认列全部工作区并提供筛选 |
| D2 记忆工具与送达（B02、B04） | `src/operations/memory-tools.mjs`（共享层）+ `src/hosts/dsh/tools/memory.mjs` + `src/hosts/dsh/memory-delivery.mjs` + `memory-delivery-index.mjs` | 探针首轮请求实测：第一条 user 消息为「【天工记忆索引】…」并含合成索引条目；`test/operations-memory-tools.test.mjs` 11 条；`test/dsh-memory-delivery.test.mjs` 4 条 | 预期开局索引与新会话只送一次；实测送达文本进入首轮请求、重复调用返回 null、有轮次会话不注入 | 五类记忆、跨项目提案、修订/删除、审批台、压缩后恢复尚未逐项实测；子代理精简版未在 DSH 触发 |
| D2 技能注册（B08） | `src/hosts/dsh/skills.mjs` + `src/hosts/dsh/content/skills.mjs` | 探针实测技能目录消息包含 9 个技能名（evolve/handoff/pause/resume/relay/review/sculta-3d/swarm-playbook/ui-craft）；`test/dsh-skills.test.mjs` 6 条 | 预期 9 个技能可由模型发现；实测目录齐全、正文不含 AG/Google 专有词 | 技能正文资源、同名覆盖、个人技能、采纳/撤销界面未验；`flow-image` 按范围外剔除 |
| D3b 费用与缓存（D01、D02、D04） | `src/hosts/dsh/usage-cost.mjs` + `cache-diagnostics.mjs` + 控制台 `insights.cost` / `insights.cache` | `test/dsh-cost.test.mjs` 13 条：分段计价、缓存读不重复计入输入、未定价模型单列、币种混用分列、快照非法/缺失降级、缓存命中与逐日突降 | 预期未知数据不当 0；实测快照缺失与格式非法都返回 `priced:false` 并给出原因，未定价模型进入 `unpricedModels`，缓存推断字段与事���分离 | 真实价格快照与账号余额未接入；界面展示未做 |
| D4 主动演进（H01、H04、H05 部分） | `src/hosts/dsh/evolution.mjs` + `evolution-gates.mjs` + 控制台 `evolution.status/run/inbox/decide` | `test/dsh-evolution.test.mjs` 9 条：确定性线索采集、同一时间窗幂等、收件箱 approve/reject 与版本冲突不覆盖、dryRun 不占窗口、排程开关与 dispose、余额不可知时暂停自动消耗 | 预期余额不可知时��动暂停、手动保留；实测符合，且 `evolution` 子系统在隔离探针中装配成功 | 语义提炼回合（模型执行）、注入回采、整组复审/看板未实现；认领用 CLI 独占写锁而非 scheduler 租约 |
| D4 语义提炼回合（H05） | `src/hosts/dsh/evolution-semantic.mjs` + `evolve-engine.mjs` + 控制台 `evolution.semantic.status/start/complete` | `test/dsh-evolution-semantic.test.mjs` 7 条与 `test/dsh-evolve-engine.test.mjs` 8 条：导出回合后注入执行器写 proposals.json 再导入 accepted、同 runId 二次 complete `replayed:true`、执行器抛错 `result_unknown` 且不重复建回合、格式错误 `format_invalid` 保留回合、dryRun 不执行；执行器用宿主 `agents.create` 建隔离会话（cwd=回合目录、无历史、模型路由取默认模型服务、协议只替换天工分区、完成后回收），超时取消与模型报错分别返回 `timeout`/`agent_failed` | 预期「结果不明不得重复创建」；实测同一 runId 不会新建回合，导入幂等；隔离探针日志显示 `evolution/engine {"installed":true,"executorKind":"session"}` | 没有真实模型跑通一轮（只验证了注入与假宿主）；`global`/`review`/`reconsider` 三类回合与手动放弃入口未实现；规则文件与 AG 共用 |
| D4 语义提炼真实链路（H05 端到端） | `test/dsh-evolve-e2e.test.mjs`（线索扫描 → 导出证据 → 登记 → 提示词 → 执行器写提案 → 导入 → 收尾 → 幂等回收） | `node --test --import ./test/helpers/isolate-tiangong-home.mjs test/dsh-evolve-e2e.test.mjs` | 预期一轮完整链路在隔离库里跑通并落进收件箱、二次回收幂等；实测 1 条用例通过：三条合成线索聚成一个主题、回合目录建在我临时天工库内、采纳数大于 0、收件箱出现该提案、同一回合二次回收返回 `replayed:true` 且不重复入箱 | 执行器仍是确定性响应而非真实模型；真实模型下的输出质量与超时行为需人工抽查；本轮发现并已记录「`tiangongHome` 未透传给回合导出」的共享接口差异 |
| D2 记忆台与演进台（B05、B06、B07、B08、B09） | `src/hosts/dsh/memory-console.mjs`（复用 `src/sidecar/memory-console-rpc.mjs`）+ 控制台 `memory.console.handle` | `test/dsh-memory-console.test.mjs` 2 条；隔离 web 宿主实测 `memory.console.handle` 返回 `evolution.getConsoleState`、`skills.getStatus`、`rules.getStatus`，方法白名单拒绝 `fs.list` | 预期记忆台/技能库/规则接入/导入接口与 AG 同一份实现；实测经 `/tg/api` 调用成功 | 阅读类「演进台」方法（收件箱、报告、规则补丁）仍走 DSH 自有 `evolution.*` 操作，未与 AG 面板方法名一一对齐 |
| D4 复审与硬约束（H03、H06） | `src/hosts/dsh/evolution-review.mjs` + 控制台 `evolution.reviewMemories/listRulePatches/applyRulePatchNow/undoRulePatch/cancelRulePatch/getGuardOptions/reconsider` | `test/dsh-evolution-review.test.mjs` 7 条：整组通过、单条版本冲突整组零写入、三类合并目标拒绝、补丁审批哈希不符拒绝、撤销遇手改原件保留原件、守卫选项缺数据时 `supported:false`、控制台 7 操作注册与卸载 | 预期冲突不半写、普通源码仍审查；实测预检阶段冲突整组不写，预检通过后逐条提交并在失败时标 `BATCH_ABORTED`（不声称原子） | 定点改判缺回合类型入口、近七天误拦统计依赖 AG 模块而改为 `supported:false`、剔除理由无持久列、无审批预览入口 |
| D3e 宿主设置（G01 部分） | `src/hosts/dsh/host-settings.mjs` | 探针日志出现 `settings/host-registered`（namespace `tiangong`）；`test/dsh-host-settings.test.mjs` 3 条 | 预期把少量开关投影到宿主设置服务；实测宿主设置服务存在时注册成功，缺失时静默降级，白名单以外的键与非法类型不写入 | 宿主设置页的卡片渲染与生效效果未做像素级验证 |
| D5 端到端（I01 部分，单宿主） | 最终包 `packages/dsh` 解包到包外目录后按包名挂载 | 隔离 `--profile web --patch`（端口 60212，独立 DSH_HOME）：`/tg/api` 依次返回 `status`（10 个子系统就绪）、`insights.cost`（无快照时 `priced:false` 并说明）、`insights.cache`、`evolution.status`（`automatic.allowed:false`，原因「余额不可知，自动消耗已暂停」）、`evolution.inbox`；`__DSH_BOOT__` 应用 bundle 含 `@tiangong/dsh/client.js` | 预期包外安装后宿主与客户端两侧都可用；实测全部符合，且天工未发起任何 Google 专用请求 | 双端（AG↔DSH）同时运行、双向修订送达、版本矩阵、性能与隐私测量未做 |
| D1/D3a 用量洞察基础（C01、C03、C07 前置） | `src/hosts/dsh/insights.mjs` + `src/hosts/dsh/console-ops.mjs` + `src/hosts/dsh/console-api.mjs` | `test/dsh-insights.test.mjs` 5 条（折叠/汇总/采集/鉴权/不支持分支） | 预期只从 `ctx.sessionQuery` 取数与聚合；实测按日/项目/模型汇总、窗口过滤、单会话失败跳过、控制台 403/405/404/200 分支均符合 | DSH 客户端面板尚未接入；费用与余额、缓存诊断、全文检索 UI 未做 |
| D5 端到端跨侧（I01 单侧 + 跨侧记忆，A03、B01 前置） | 工作树未提交：`scripts/dsh-cross-host-check.mjs`、`test/helpers/dsh-igroup-logic.mjs`、`test/dsh-igroup.test.mjs` | 隔离 DSH 0.3.0-rc.1：临时 DSH_HOME、DSH 与 AG 各自独立的插件数据目录、临时共享 TIANGONG_HOME、Mock 模型、无网络；`node scripts/dsh-cross-host-check.mjs`；纯逻辑回归 `node --test --import ./test/helpers/isolate-tiangong-home.mjs test/dsh-igroup.test.mjs` | 预期 DSH 会话（宿主真实通道，Mock 模型调用 `memory_save`）写入的项目经验能经 AG 的 `dispatchHookEvent('PreInvocation')` 送达，AG 侧 `saveMemory` 写入的条目能再被下一次 DSH 会话首轮读到；实测 exit 0，断言 17 项全部通过，两次真实会话分别约 1.9 s 与 1.8 s，`evolution.db` 与记忆原件在两端共用同一临时天工目录、送达索引各落各的数据目录 | 双端同时运行未测；DSH 侧已补 `memory-index-sync.mjs`（索引缺失或本进程刚写过记忆时按需重建一次），跨端可见不再依赖 AG 后台维护器；审批、修订、停送与撤销未纳入本脚本；同一进程内调 AG 入口不完全等于 AG 宿主进程真实运行 |
| D5 隐私与性能（I03） | 工作树未提交：`scripts/dsh-privacy-perf-check.mjs`、`test/helpers/dsh-igroup-logic.mjs`、`test/dsh-igroup.test.mjs` | `node scripts/dsh-privacy-perf-check.mjs`；隔离 DSH_HOME 与临时 TIANGONG_HOME，被测 `packages/dsh/dist/host.mjs` 为当次 `node scripts/build-dsh.mjs` 产物 | 预期密钥（`sk-proj-…`）、Bearer/JWT、个人路径在 DSH 工具结果、宿主日志、控制台 `log.recent` 与 `memory.console.handle` 四处都不回显原文且出现脱敏痕迹；实测 exit 0，断言 17 项全部通过（日志脱敏改为先走统一凭据规则再走敏感字段与个人路径规则，Bearer/JWT 已不再落盘）；性能 5 次新进程样本：apply 冷启动中位约 15 ms（13–16）、模块导入中位约 37 ms、host.mjs 2.30 MB（gzip 0.61 MB）、client.js 45.0 KB（gzip 14.3 KB） | 真实账号、生产体积、禁用与启用插件时页面和后台的首轮代价未测；性能只覆盖 apply 冷启动与同进程第二次装配，本机开发机数据不代表生产；记忆正文里的个人绝对路径按设计保留（本地原件，对外诊断导出另走脱敏） |
| A05/G05 安装、分发与版本门槛 | `scripts/dsh-install-check.mjs`（支持 `--package <目录>` 与 `--version-check`）、`scripts/build-dsh-release.mjs` | 隔离 DSH_HOME：`node scripts/dsh-install-check.mjs --version-check --package release/dsh/tiangong-dsh-0.25.5` | 预期从分发包目录装到宿主、卸载干净、且不兼容版本被拒；实测 8/8 通过：安装后组合出现 `@tiangong/dsh` 行、web 起服后 `/tg/api` 返回 10 个子系统、卸载后行消失且 profile 清单只剩两个官方 bundle；把 `engines.dsh` 改成 `^9.0.0` 后宿主在安装阶段直接拒绝（exit 1，提示 incompatible 与放行命令，`nothing was installed`） | Desktop profile 的安装与热更新未测；版本矩阵只覆盖当前 0.3.0-rc.1 与一个伪造的不兼容范围 |
| E02/E07 提交门禁与按需注入 | `src/hosts/dsh/guards.mjs`（复用 `pre-tool-use` 与 `on-demand-inject`）、`test/dsh-guard-commit.test.mjs` | `node --test --import ./test/helpers/isolate-tiangong-home.mjs test/dsh-guard-commit.test.mjs` | 预期暂存凭据时拒绝提交、干净提交放行、逃生口生效、`/ui-craft` 触发按需注入；实测 2 条用例全通过（含 `sk-proj-` 与私钥块被拒、`#skip-hygiene` 放行、注入消息来源为 system-prompt） | 仓库卫生只覆盖提交路径；近七天误拦统计与规则补丁预览仍依赖 AG 数据源，DSH 侧标注为不可用 |
| B03 兜底补记 | `src/hosts/dsh/memory-capture.mjs` + `guards.mjs` 的 `session/event` 与 `agent/turn-stopping` 接线 | `node --test --import ./test/helpers/isolate-tiangong-home.mjs test/dsh-memory-capture.test.mjs` | 预期明确嘱咐但本轮没写记忆时只生成一次待审提案；实测 1 条用例通过：命中意图生成 1 条、同一轮重复收尾不重复、已有 `memory_save` 不生成、纯讨论不生成 | 纠正类（correction）与跨项目合并未接；提案理由无持久列；DSH 侧不在每轮跑完整摩擦采集 |
| B10/G04 策略清单与诊断导出 | `src/hosts/dsh/policy-console.mjs`、`diagnostics.mjs`、`client/policy-panel.js`，控制台 `policy.snapshot` / `policy.checklist` / `diagnostics.bundle` | `node --test --import ./test/helpers/isolate-tiangong-home.mjs test/dsh-policy-diagnostics.test.mjs test/dsh-client-ui.test.mjs` | 预期四层策略来源与生效值、清单条目、脱敏诊断包；实测 13 条用例全通过（含诊断包断言不含合成密钥/Bearer/个人路径、`assertNoSecrets` 注入假密钥能报错、客户端构建含 `PolicyPanel`） | 策略写入口（切换画像、忽略轻量建议）未做；诊断包只含有界日志与文件清单，未含用量/费用导出与备份恢复；`host.dshVersion` 与 `agentPreset` 当前为空/unknown |
| D06/E09 角色配表与规则映射 | `src/hosts/dsh/roles.mjs`、`content/rules-map.mjs`，控制台 `roles.list` / `roles.resolve` / `rules.map` | `node --test --import ./test/helpers/isolate-tiangong-home.mjs test/dsh-roles-rules.test.mjs test/dsh-roles-console.test.mjs` | 预期七个角色按 DSH 可用模型映射、单模型也能全角色执行、AG 九节规则逐节处置；实测 6 条用例全通过：别名解析、无模型时全部降级不阻塞、单模型全部可用、九节全覆盖且只有第 4/6 节整节排除 | 角色仍靠「当前会话可用模型」而非按角色选模型（DSH 未提供按角色路由）；采纳统计与切换保护未做；规则映射表是文档级依据，未逐条做提示词回归 |
| I04 交付复核 | `scripts/dsh-delivery-check.mjs`（`npm run check:dsh`） | `node scripts/dsh-delivery-check.mjs` | 预期逐项核对源码清单、AG 构建回归、DSH 包实测、文档、安装通道、缓存影响与已知差异；实测 9/9 通过：版本一致、DSH 包无 flow-image/AG 规则、宿主产物无 Antigravity/Google 引用、客户端按模块表登记、AG 发布包 30 文件含 flow-image、DSH 分发包 10 文件、文档齐备、缓存声明存在、安装通道可复跑 | 未覆盖：Desktop profile 与热更新通道、双端同时运行、版本矩阵（只有 0.3.0-rc.1 与一个伪造不兼容范围）、性能与隐私已在 I03 单列 |
| I02 恢复与旧数据 | `test/dsh-recovery.test.mjs`；`src/hosts/dsh/memory-index-sync.mjs`（损坏索引自愈） | `node --test --import ./test/helpers/isolate-tiangong-home.mjs test/dsh-recovery.test.mjs` | 预期旧配置可读、损坏索引自愈、异常退出的锁可接管；实测 3 条用例通过：旧版 settings 缺字段补默认、未知字段不回写；截断/非 JSON/版本不符的索引被判无效并在下次需要时以 `corrupt` 重建；60 秒前的陈旧锁在 5 秒内被接管 | 未覆盖：升级一端/回退一端的版本矩阵、并发迁移、桌面端热更新、卸载后重装（安装通道另有 8/8 用例） |
| I01 跨端审批与修订传播 | `scripts/dsh-cross-host-propagation.mjs` + `test/helpers/dsh-igroup-parity.mjs` | `node scripts/dsh-cross-host-propagation.mjs` | 预期保存、送达、审批、修订、停用、撤销在两端之间传播，并覆盖「只装 DSH」的主流程；实测 46 项断言全部通过：DSH 写入 → AG 送达、修订后旧内容消失、停用后不可见、撤销后重新可见、AG 侧审批 DSH 提案、DSH `memory_forget` 后 AG 不再送达、单宿主环境写入与送达 | 双端同时运行未测；AG 侧送达判定前需按其维护器口径重建自己的索引（脚本已模拟），生产里依赖 AG 后台维护器 |
| I01 双端同时运行（并发） | `scripts/dsh-concurrency-check.mjs` | `node scripts/dsh-concurrency-check.mjs`（连跑两次稳定） | 预期多个 DSH 会话并发写入、同时 AG 入口持续读取时，不丢写、不重复、库不被写坏；实测 8 项断言全通过：3 个真实 DSH 会话并发退出码 0、AG 入口 12 轮读取无报错、并发后库可打开、`PRAGMA integrity_check` 为 ok、三条记忆各出现一次、编号无冲突、送达索引目录存在、所有目录都在临时根内 | 并发规模只到 3 个会话 × 12 轮读取；未做跨机器、跨进程长时间压力与磁盘写满等异常场景 |
| D5 验收报告与 Desktop profile 结论 | `docs/plans/dsh-acceptance-report.md`、`scripts/dsh-delivery-check.mjs`（新增报告入清单） | `node scripts/dsh-delivery-check.mjs` | 预期报告汇总可复跑证据与未完成项；实测交付复核 9/9（报告已纳入文档清单）。Desktop profile 实测结论：宿主直接拒绝 CLI 操作该 profile（`error: profile "desktop" is managed exclusively by the Electron application`），只能由桌面应用管理 | Desktop profile 的安装与热更新只能在真实应用中手动验证，本轮按「不读写真实 profile」的约束未执行；真实模型语义提炼需用户同意额度消耗 |
| D4 真实模型语义提炼（H05 真实模型） | `scripts/dsh-real-evolve-prepare.mjs` + `scripts/dsh-real-evolve-complete.mjs` | 两段式：`node scripts/dsh-real-evolve-prepare.mjs` → 真实模型按 `prompt.md` 写 `proposals.json` → `node scripts/dsh-real-evolve-complete.mjs --root <临时根>` | 预期真实模型产出能被插件导入收件箱；实测通过：真实模型读完 `scan.json`/`evidence.json` 后写出 1 条采纳提案（主题 `user_feedback:instruction`，三个独立会话证据），`completeSemanticRound` 返回 `imported`、`accepted:1`，收件箱出现「汇报固定先结论后验证（memory_global）」 | 模型由主会话子代理扮演（主会话有真实模型），不是插件自建的隔离会话；生产环境仍走 `evolve-engine` 的 `agents.create`。协议核对发现两处偏差已记录：共享提示词仍要求 AG 的 `mark-reviewed` CLI（scan 的 `review.command` 为空）、AG 子代理/模型映射已由 DSH 说明豁免 |
| G05 Desktop 手动清单 | `docs/plans/dsh-desktop-checklist.md` | 按清单在桌面应用内执行三步（安装、验证、卸载） | 预期清单覆盖安装、设置页与工具栏可见性、卸载清理与可选热更新；实测结论：宿主拒绝 CLI 操作 desktop profile（`profile "desktop" is managed exclusively by the Electron application`），只能由应用自身管理，清单已按此写 | 需要用户在应用内执行并回传结果；本轮未在真实 desktop profile 上操作，以避免读写真实 profile |
| G05 Desktop 受管通道探测 | `scripts/dsh-desktop-check.mjs` | `node scripts/dsh-desktop-check.mjs` | 预期复刻桌面应用自带的受管入口（`dsh-desktop-host/lib/cli.js`，带 `manageDesktopProfile: true`）完成安装/验证/卸载；实测 2/10：受管 CLI 在 asar 清单中确认存在、插件包目录就位，但宿主在隔离 DSH_HOME 下直接拒绝——原话 `Open DeepSeek Harness Desktop once to initialize its profile, then fully quit it before running dsh plugin --profile desktop` | 结论：desktop profile 必须先由**真实桌面应用**打开一次初始化，之后其受管 CLI 才能操作；这条无法在不触碰真实 `~/.dsh` 的前提下自动化，脚本如实记为未完成，不做伪造通过。人工步骤见 `dsh-desktop-checklist.md` |
| I02 版本矩阵 | `test/dsh-version-matrix.test.mjs` | `node --test --import ./test/helpers/isolate-tiangong-home.mjs test/dsh-version-matrix.test.mjs` | 预期同版、升级一端、回退一端、旧数据、损坏索引、并发迁移、异常退出、卸载后重装；实测 5 条用例通过：同版两次装配结果一致、旧配置补默认且旧字段保留、回滚版本仍可读旧数据、损坏索引以 `corrupt` 自愈且损坏库返回不可用、双运行时并发重建无重复、插件包移除后可重装 | 真实跨版本升级（不同插件产物）与并发迁移的多进程压力未测；数据库损坏时只验证「不抛错并判不可用」，未做自动修复 |
| H02 记忆水位与归档 | `src/hosts/dsh/memory-maintenance.mjs`（复用 `core/memory-health.mjs` 的 `runMemoryHealthAdjustment`），控制台 `memory.maintenance.status` / `memory.maintenance.run` | `node --test --import ./test/helpers/isolate-tiangong-home.mjs test/dsh-memory-maintenance.test.mjs`；隔离探针日志 `memory/maintenance-scheduled {"intervalMs":21600000}` | 预期水位调整与闲置归档按日执行、重复调用去重、总开关关闭不运行、排程可注册与回收；实测 4 条用例通过（同日重复返回 `daily_limit` 且 `ran:false`、关闭时不排程、卸载回收定时器） | 只接共享的健康调整；触发条件补充、T0–T2 软档自动调整与审批保护的端到端未逐项验证；面板未提供维护入口（控制台可调） |
| D02/D03 账号余额与预算提醒 | `src/hosts/dsh/balance.mjs`（宿主 `deepseekAccount.getBalance`）+ 守卫总线 pre-step 追加提醒 + 控制台 `balance.snapshot` | `node --test --import ./test/helpers/isolate-tiangong-home.mjs test/dsh-balance.test.mjs` | 预期余额归一化（充值/赠送分列）、未登录/无服务/查询失败分别给出原因、低于预算阈值提醒一次且回升后重新武装、无预算或余额不可知时不提醒；实测 4 条用例全通过 | 切号与计费方式隔离未验（宿主账号服务未在隔离环境登录）；余额只在配置预算时查询；提醒按会话进程内去重，重启后会再提醒一次 |
| C06 编队任务板（部分） | `src/hosts/dsh/fleet.mjs`（宿主 `agents` / `agentTeams` / `agentPresets`）+ `client/fleet-board.js`，控制台 `fleet.snapshot` | `node --test --import ./test/helpers/isolate-tiangong-home.mjs test/dsh-fleet.test.mjs`；隔离探针装配 `fleet-context-console` | 预期列出活代理、任务依赖、父子树与汇总；实测用例全通过（正常收集、服务缺失降级、任务去重、树形父子、汇总计数、面板可构建） | 任务板依赖 Team 任务板服务，未启用时 `supported:false`；泳道、消息流、检视器与断线补齐未做 |
| C02 会话入口增量（工具栏与浮层） | `src/hosts/dsh/client/composer-tools.js`（`conversation.input.right` + `conversation.input.overlay`） | `node --test --import ./test/helpers/isolate-tiangong-home.mjs test/dsh-client-ui.test.mjs test/dsh-client-search-fleet.test.mjs test/dsh-client-materialize.test.mjs` | 预期在会话输入区提供紧凑入口且不干扰宿主原生三 Tab/草稿/滚动；实测客户端按 id 注册五处（设置分区、记忆分栏、检索分栏、工具栏按钮 `tiangong-memory-toggle`、浮层 `tiangong-memory-overlay`），插槽缺失时只跳过不抛错 | 宿主原生负责三 Tab、草稿保持、分屏焦点与快捷键；插件没有替换这些原生行为的接口，可改快捷键与全屏浮层未做；浮层为内联面板（宿主提示固定浮层需 portal，未使用） |
| C02 浮层布局修复（用户实机反馈） | `src/hosts/dsh/client/composer-tools.js` | 构建后检查：`createPortal` 在产物中、无内联 React 实现；客户端 36 条测试通过 | 预期浮层不再挤占输入框布局；实测改为遵守宿主约定「固定浮层必须 portal 到 document.body」，浮层按锚点自动上下翻转并夹在视口内，工具栏只留一个按钮；原实现把面板用绝对定位塞在输入区内，已由用户截图确认会把输入框内容挤成一团 | 仍未做浏览器像素级验收；`conversation.input.overlay` 现在返回空占位（真正内容由 portal 渲染），如需在该插槽内渲染其他内容需要另做 |
| C04/C06 视图补强 | `client/context-panel.js`（列表 / JSON 树 / 原文三视图）、`client/fleet-board.js`（运行状态与消息流） | `node --test --import ./test/helpers/isolate-tiangong-home.mjs test/dsh-context-views.test.mjs test/dsh-fleet-views.test.mjs` | 预期补上上下文浏览器与编队的剩余视图；实测 20 条用例通过：三视图切换不重复请求、JSON 树深度上限 6/单节点 40 项并标注截断、原文 20 万字符上限、运行状态含 unknown 语义、消息流字段缺失时明确「宿主未提供」 | 矩形树图、DNA、基准差分仍未做；消息流当前必然走「宿主未提供」分支（`fleet.mjs` 不产出活动时间字段）；仍无浏览器像素级验收 |
| I04 插件详情页 | `packages/dsh/docs/DETAIL.md`（随包分发，宿主插件页直接渲染） | `node scripts/dsh-delivery-check.mjs`（详情页在分发包清单内） | 预期详情页覆盖能力、界面、安装与卸载、数据位置、配置、边界与已知差异；实测已补齐演进/余额/兜底补记等后加能力，并新增「已知差异」一节明说会话三 Tab 属宿主原生、上下文与编队未做的视图、无系统通知 | 详情页是文档而非程序，无法自动断言内容正确性；本轮按能力清单逐条比对源码后重写 |
| I04 共享层复核与 AG 构建回归 | `src/core/**`、`src/modules/quota-guard/**`、`src/operations/**` 的改动；`scripts/build.mjs`、`scripts/build-release.mjs`、`scripts/dsh-delivery-check.mjs` | `node scripts/build.mjs` → `node scripts/build-release.mjs` → `node scripts/dsh-delivery-check.mjs`；跨端脚本 17/17 与 46/46；共享层单测 12 条 | 预期共享层改动不破坏 AG 侧；实测 AG 构建通过（11 个 dist 产物）、AG 发布包 `tiangong-v0.25.5.bundle.gz` 30 文件且含 flow-image 与 AGENTS.md、不含任何 `packages/dsh` 路径；共享层 25 个文件改动为「抽出宿主无关层 + 可选 `tiangongHome` 透传」，无 `process.exit`/同步删除/动态求值等高风险写法；跨端与包外安装探针全通过 | 未逐行人工通读全部 25 个共享文件的 diff；交付前应做一次只读盲审（AG 侧行为零回归由 2451 条全量测试与跨端测试兜底） |
| E08 Sculta 3D（无引擎部分） | `src/hosts/dsh/sculta.mjs` + 控制台 `sculta.status/plan/intent/parse` | `node --test --import ./test/helpers/isolate-tiangong-home.mjs test/dsh-sculta.test.mjs` | 预期入口探测、调用计划白名单、越界拒绝、输出解析与误触发反例；实测 5 条用例通过：无本地可执行文件且 npx 未确认时明确不可用、子命令/导出格式/单位白名单、参数以数组传递不允许拼接、脚本与输出越界拒绝、lint/inspect 结构不符降级、有机角色与 Three.js 场景交互不进 3D | 本机无 Sculta 引擎：真正的几何校验、四视图渲染与多格式导出未实测；调用计划只生成命令不代跑；命中与采纳统计、人工校准提案未接 |
| C04 上下文时间线（部分） | `src/hosts/dsh/context-timeline.mjs`（宿主 `tokenMeter` + 会话事件）+ `client/context-panel.js`，控制台 `context.timeline` | `node --test --import ./test/helpers/isolate-tiangong-home.mjs test/dsh-context-timeline.test.mjs` | 预期按轮/步汇总用量点、窗口与压力、压缩标记、缺失字段如实标注、长历史截断；实测 11 条用例通过（折叠、缺失字段、120 点截断、压力四类降级、压缩事件与未识别类型、汇总、读不到会话） | 矩形树图、基准差分、DNA、原文/Markdown/JSON 树视图未做；压缩事件字段以宿主实际事件为准，未识别类型只记录不编造 |
| D3a 检索与编队界面（C07、C06 界面部分） | `src/hosts/dsh/client/{search-panel,fleet-panel,index}.js`（新增两个组件并在 `index.js` 注册） | `node --test --import ./test/helpers/isolate-tiangong-home.mjs test/dsh-client-search-fleet.test.mjs test/dsh-client-ui.test.mjs test/dsh-client-materialize.test.mjs test/dsh-bundle.test.mjs`（16 条，客户端测试的注册断言已从按数量/顺序改为按 id 查找）；`node scripts/build-dsh.mjs`；`node scripts/test.mjs` | 预期会话面板挂「检索」分栏（query/limit 检索、nextCursor 翻页、`supported:false` 显示宿主原因、未检索/筛选无匹配/全部无数据三态与一键清空、点击只展开详情不跳转），设置页「天工」内追加「编队视图」一节（`insights.lineage` 的祖先/当前/后代树、来源与深度、父链完整性、节点上限 120 截断提示）；实测产物含两个组件、只 require react、`apply` 注册 `settings.section` 的 `tiangong` 与 `conversation.session.panel.section` 的 `tiangong-memory`、`tiangong-search`，`supported:false` 分支渲染宿主原因且不抛错，全量测试失败 0、跳过 0 | 未在浏览器内做像素级验证；宿主检索命中不含会话标题（以编号展示并写明）；编队视图未接入任务依赖、写入冲突、运行进度、泳道、消息流、检视器与文件预览；宿主没有插件内会话跳转接口，检索条目只展开详情摘要 |
| D3a 文件与命令（C05 只读部分） | 工作树未提交：`src/hosts/dsh/file-activity.mjs`、`client/files-panel.js`、`client/index.js`、`console-ops.mjs` 的 `registerFileConsoleOps`、`index.mjs` 的 `files-console` 子系统一行、`test/dsh-file-activity.test.mjs` | `node --test --import ./test/helpers/isolate-tiangong-home.mjs test/dsh-file-activity.test.mjs test/dsh-client-ui.test.mjs`；`node scripts/build-dsh.mjs`；`node scripts/test.mjs` | 预期只从会话事件抽取编辑与命令、按 callId 配对成败与耗时、三种排序与三种分组、命令 400 字符/错误 300 字符/单路径 200 条截断并回 `truncated` 与原因、越界路径只标 `outsideWorkspace` 不隐藏、控制台 `files.activity` 校验参数、客户端产物含 `FilesPanel`；实测 16 条用例全通过（9 条新增 + 7 条客户端门禁），构建成功（host.mjs 2448.8 KB、client.js 81.7 KB），全量 2384 条测试 2384 通过 0 失败 0 跳过；同日两次并行排程曾在无关的 `dev-servers-topo`、`sidecar-bridge` 时序用例上抖动，单文件复跑 11/11、20/20 通过，记为机器负载抖动 | 未做浏览器像素级验证；文件内容预览、语法高亮、授权预览与按需全文读取未接（宿主没有受控读取接口，面板不读盘、只保留路径与命令）；`files.activity` 只覆盖单会话，跨会话文件/命令总览未做；`kind` 只区分编辑与命令，补丁里的新增/删除/移动不单列；`tool/result` 没有 `callId` 时按工具名或最早未配对调用回配，需在真实宿主上复核 |

### 3.4 下次继续

- 已完成：D0 全批；D1 独立包与生命周期；D2 十个工具、记忆送达与按需重建、9 个技能、常驻协议、记忆台/技能库/规则接入；D3 费用与缓存、开发服务器托管、设置页与会话面板（记忆/检索）、编队视图；D4 确定性提炼、语义回合与宿主会话执行器、整组复审、规则补丁；E 组守卫三时点（含提交门禁与按需注入）；A05/G05 安装/卸载/版本门槛；I01 单侧跨端记忆与 I03 隐私性能。
- 关键证据命令：`node scripts/build-dsh.mjs`、`node scripts/build-dsh-release.mjs`、`node scripts/dsh-install-check.mjs --version-check --package release/dsh/tiangong-dsh-0.25.5`（8/8 + 版本门槛拒绝）、`node scripts/dsh-cross-host-check.mjs`（17/17）、`node scripts/dsh-privacy-perf-check.mjs`（17/17）、`node scripts/dsh-bundle-probe.mjs`、`node scripts/test.mjs`（2359 通过 0 失败）。
- 未提交文件：见 `docs/plans/dsh-continuation.md` 第三节；构建产物 `packages/dsh/dist` 与 `release/` 均在 .gitignore 内。
- 下一步命令：`node scripts/build-dsh.mjs && node scripts/build-dsh-release.mjs && node scripts/dsh-install-check.mjs --version-check --package release/dsh/tiangong-dsh-0.25.5 && node scripts/test.mjs`。
- 阻塞：无。剩余缺口（不满足整体通过条件）：Desktop profile 安装与热更新、双端同时运行的并发写入与冲突恢复、C 组三 Tab 其余视图与浏览器内像素级验证、D02/D03 账号余额与预算提醒、B03 每轮兜底补记、B10 策略清单、E08/E09 报告与独立分发细则、H02、真实模型语义提炼一轮、I02 版本矩阵、I04 交付复核。
