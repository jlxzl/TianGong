---
name: swarm-playbook
description: >-
  天工（TianGong）依赖驱动工程编排手册（次级按需协议）：涵盖 v3 工程蓝图（.tiangong/swarm-blueprint.json，默认 subagent 编排与 final_only 聚合终审）、
  主规划者零业务代码写锁、确定性蓝图 CLI（dist/blueprint-cli.mjs）、局部快照与跨阶段受控返修（grant-repair）、
  分层实机 E2E（verify.flows/report.flows）、Swarm 原生对齐（plan.json/monitor）及停旧启新自动换脑。
disable-slash-command: true
---

# 天工依赖驱动工程编排手册

本手册为 `rules/AGENTS.md` 的次级按需细则，仅在进入多人可写工程编排前主动读取（审查方法论与证据门槛统一见 `skills/review/SKILL.md`，不在此重复）。

## 一、确定性 CLI 定位与统一退出码

按优先级定位插件内置 CLI（Windows 传路径统一用正斜杠）：
1. `%PLUGIN_ROOT%/dist/blueprint-cli.mjs`；
2. `~/.gemini/config/plugins/tiangong/dist/blueprint-cli.mjs`。

下文简称 `<BLUEPRINT_CLI>`。支持 `--text` / `--compact` 输出防刷屏紧凑视图与 `tg-done` 状态行；退出码：`0` 成功、`1` 错误/体检失败、`2` 用法错误、`3` 带告警完成（越界或建议换脑）、`4` 需人工决策门禁（禁原样盲目重试）。

## 二、核心角色边界与依赖驱动蓝图（v3 验收协议，沿用 v2 调度）

### 1. 两类核心角色
- **主规划者（Coordinator）**：负责目标理解、只读摸底、蓝图拆解、契约与资源调度、冲突裁决、机检验收与合流交付。进入多人工程编排（`orchestration` 激活）后受**主规划者代码写锁**硬约束，**严禁直接修改任何工作区业务代码、测试、脚本或修补补丁，亦严禁调用 `run_workflow` 绕过切片原子预占与写锁**（即使仅剩 1 处缺陷、暂停或自动换脑后仍保持锁定，直到 `close` 收口；仅允许维护 `.tiangong/` 计划文件与 `plan.json`）。
- **工程师（Engineer）**：按能力档位（L1 / L2 / 独立复核）承接契约冻结、业务实施、受控缺陷修复、独立代码复核或专项视觉审查；`Research / Browser / Monitor` 按需调用，不作固定编制。

### 2. v3 工程蓝图结构（`.tiangong/swarm-blueprint.json`）
- **阶段组织交付，依赖决定开工**：保留 `phases` / `waves` 作为交付里程碑与汇报分组，但调度器按全图显式依赖求值，**允许不同阶段、不同波次的独立切片同时并行**，不等无关慢线。
- **关键切片字段**：
  - `kind`：`freeze`（契约/基线冻结切片；涉前端改版时同步锁定项目设计真相源 `.tiangong/design-system.md` / `DESIGN.md` 与 `skills/ui-craft/SKILL.md` 场景 Preset；涉测试分层或重型仓库时同步锁定项目测试契约 `docs/test-tiers.json` 与 `skills/test-craft/SKILL.md` 档位命令）| `implementation`（默认）| `integration`（合流/集成）| `verification`（专项验证）；
  - `tier`：未指定时用 `auto`，初始化按结构风险与本项目已验收记录解析为 L1/L2，按批准结果和实时角色配表显式传模型；用户指定 L1/L2 则保留，绝不把 `auto` 当作模型名。
  - `owner`：Swarm / Hybrid 编排下须满足 AG 宿主成员名约束（1–24 字符 ASCII 字母/数字/连字符/下划线，以字母或数字开头，推荐全小写——含大写字母体检告警；禁止 `coordinator` / `coordinator-*` / `all` / 系统与审查保留名），初始化、修订与授修均前置强校验；
  - `writeScopes`：互斥可写范围（同阶段内每个文件由唯一切片独占，公共装配/解决方案/配置文件严禁同时划入 Wave 0 与后续切片；跨阶段演进同一文件时后切片须显式声明 `landed:<前阶段>`；单切片写范围展开建议控制在 4–8 个文件，超过 12 个现有文件会触发胖切片拆分告警）；
  - `inputs`：显式只读输入（与在途写范围构成读写互斥，纳入局部快照关联集）；
  - `producesContracts`：本切片 `accepted` 后冻结产出的契约 ID（全局唯一生产方）；
  - `dependsOn`：上游切片 ID（等价 `accepted:<sliceId>`）；
  - `requires`：显式条件令牌数组，支持 `contract:<id>`、`accepted:<sliceId>`、`landed:<phaseId>`；无依赖时显式声明 `requires: []`、`dependsOn: []`（禁止隐式依赖或手工清依赖抢跑）；
  - `resources` 与 `verifyResources`：`resources` 仅声明**编码期也必须独占**的外部资源（如 `test-db:main`、`port:3000`），全量满足才一次性预占；仅在构建/测试期互斥的资源（如 `dotnet:*`、`pnpm:*`、`build:dist`）应声明在 **`verifyResources`**，不锁死互斥切片并行编码，在构测期须由主规划交回后串行执行 `verifyCmd`（或配顶层 `verification` 声明后台验证资源冲突隔离），不在途并发构建；
  - `verifyCmd`：指定当前片可执行的真实验证入口，不能是 Git 查询、打印、空成功或仅列用例；高危业务/权限/状态机切片不应仅用 `dotnet build` / `tsc --noEmit` 等纯编译命令，应配套不变量单测或集成测试矩阵（纯编译 `verifyCmd` 在体检时会输出告警）。主规划在本片快照后执行；输出截断时亲自读完本步骤 `output.txt`，按完整输出核对退出码、失败和跳过。
  - `reviewGate`（可选布尔）：在 `reviewScope: "final_only"` 下标记当前切片是否需要切片级独立契约审查（`kind: "freeze"` 默认 `true`，普通 `implementation` 默认 `false`）。
  - 阶段 `review` 收敛配置：顶层 `reviewScope` 新建工程默认 **`"final_only"`**（底座 `freeze` / `reviewGate: true` 切片做 1 次轻量契约审查 + 普通业务切片保留写归属/越界核查与主规划 `verifyCmd` 机检直通 + 中间阶段免全量审仅跑 1 次 T1 回归 + 最终交付阶段聚合全工程全部阶段变更与作者做分片正交总审，且允许在最终总审期通过 `grant-repair --slice <前序切片>` 定向返修而不推倒无关下游；确需每期独立上线的工程再显式设为 `"per_phase"`，存量旧蓝图兼容按 `"per_phase"` 解释）。最终总审推荐 `strategy: "orthogonal"`（首轮并行派 2–3 名正交视角审查员一次扫清缺陷，最低核验 2 人覆盖）、`requireCleanFinalAudit: true` 配合 **`finalAuditScope: "phase_only"`** 及两级返修熔断配置（`maxRepairRounds: 3` 软熔断 / `hardRepairRounds: 5` 硬熔断）。
- **顶层字段**：多人实施声明 `version: 3`、`kind: engineering`、`reviewScope: final_only | per_phase`（默认 `final_only`）、`orchestration: subagent | swarm | hybrid`（新建 v3 默认 `subagent`，显式 `/swarm` 或延续旧蓝图用 `swarm`；无公告板协同需求优先 `subagent`，走 `invoke_subagent` / `send_message` / `manage_subagents`，免 `monitor`/`plan.json`）、`routingReason` 与 `acceptanceVersion: 1`。纯只读调研声明 `kind: research`，不使用 v3 工程验收协议。
- 计划同时登记 `charterFiles` 与 `readingPlan`，例如 `[{"file":"总纲.md","required":true},{"file":"设计.md","targets":["P2","S3"],"section":"§4"}]`。用户指定的全文、仓库与宿主规范始终优先，主规划只查断点、依赖和验收，局部实现交成员按需读。
- 原始 `acceptanceCriteria` 不删减。每个锚点至少对应一个 `requirements` 项，例如 `{"id":"R1","criterionIndex":0,"source":"规范 §1","phaseId":"P1","sliceId":"S1","scope":"local","kind":"test","environment":"isolated","command":"node verify.mjs","reportPath":"reports/result.json","cases":[{"id":"T1","assertions":["readback"]}]}`。单列生产授权，不能挪用本地结果。
- 阶段审查快照建立后，主规划按批准原文核对本阶段所有切片的 `verifyCmd`、`land.regressionCmd` 与当前范围 `requirements[].command`。除预检明确可复用的回执，均在阶段快照后执行；完全相同的命令只跑一次。不能用全仓检查替代指定文件检查，也不能改写路径后覆盖同一份报告。
- 验收命令显式指定工作区根目录的绝对 `Cwd`。原生 `run_command` 无该参数时用 `fast_run_checks`，设 `cwd` 为绝对根目录、`outputMode` 为 `full`，每项用唯一 `name` 和批准的 `command`；有依赖或共享写入时分批顺序执行。保留逐项命令和完整输出，整批成功不代替单项证据。
- 项目报告为 UTF-8 JSON，须包含 version:1、scope、kind、environment、startedAt/completedAt（毫秒）、cases（id、status、assertions 列表，断言含 id 和 status）。可选的 `summary` 只放报告顶层，`detail` 只放单条断言内；均须脱敏，不代替实际结果。每个报告入口独占一行输出 `TG-ACCEPTANCE-V1 <报告原始字节 SHA256>`。以 `check-acceptance --phase <ID> --scope local` 核实；按缺口补跑，缺报告、缺样本、跳过及过期均不能写通过。不能由模型编造报告。需要签认时请用户单独发送“验收签认 要求编号 候选摘要 报告摘要”。

### 3. 确定性命令流
- **初始化与体检**（写 JSON 到临时文件后导入；工程蓝图自动登记活跃工程表并自带无人值守换脑能力）：
  ```powershell
  node "<BLUEPRINT_CLI>" init --workspace "<项目根>" --conversation "<根会话ID>" --file "<临时蓝图JSON>"
  ```
  - 体检全绿且无歧义/环境缺口直接置 `ready` 自动开干；有 `envCheck.gaps`、未确认降级或架构分叉自动锁在 `needs_confirmation`，经用户确认后执行 `approve` 解锁。
- **旧版 v1/v2 安全迁移**（仅在无在途切片的安全点执行，先落盘可恢复备份，不自动把无证据的旧 `completed` 升格为 `accepted`）：
  ```powershell
  node "<BLUEPRINT_CLI>" migrate --dry-run --workspace "<项目根>" --conversation "<根会话ID>" --file "<映射JSON>"
  ```
  - 映射文件提供派工模式与原始锚点的验收要求；先核对差异，去掉 `--dry-run` 才会备份并迁移。确认后 `approve`，旧结论缺证只作待核实。
- **全图调度查看与派工**：
  ```powershell
  node "<BLUEPRINT_CLI>" status --workspace "<项目根>" --compact
  ```
  - 看全图 `schedule.ready`，按互斥筛选后的 `schedule.batch` 跨阶段派工。接管、冻结、失败、验收、资源释放后按最新事实补位，不等慢线；`swarm.name` / `invoke_subagent.Role` 精确匹配切片 `owner`，不在工具参数另传 `writeScopes`。
  - `status` 的 `schedule.policy` 给出新增名额和原因，`schedule.reading` 区分全文与本轮优先索引，待办切片按 `schedule.review` 指定范围新派独立复核。读写范围和冲突仍以蓝图为准；不要把吞吐预估当成授权。
  - `schedule.recovery` 列出身份冲突、派工失败、成员异常和长期受阻的核查动作。只有同一请求的创建回执和直属身份都核实才自动补确认。原成员仍在途时保留写权，先推进其他独立项。
  - 预占即记录 `attempt` 与 `resources`；**切勿在派工前手动执行 `advance --slice <ID> --status in_progress`**（v2/v3 编排切片一律直接调用 `swarm.add` / `invoke_subagent` 由前置钩子原子预占）；拒绝或超时**绝不自动重派或释放**，先核实宿主成员与工作树再用 `confirm --attempt <ID> --status <confirmed|unconfirmed_timeout|aborted|retired>` 对账（仅历史遗留无 `attempt` 且宿主零成员的孤儿在途切片支持 `confirm --slice <ID> --status aborted` 安全回退）。
  - 首次规划就检查全部剩余阶段。`deferred` 是同批暂缓，`blocked` 是未解锁，`suggestions` 只供评估。按独立输入、互斥写点、验收和合流责任判断是否有收益，绝不为凑满并发清空依赖。`slice_split` 的 `revision` 是草案，先补齐 `needs`，核实验证参数真正覆盖该子集；`phase_wall` 只提示复查阶段依赖。
  - 确需拆分或调整正式依赖/未开工切片范围时（暂停态下同样允许先预演修订未开工切片范围与依赖），用 `revise --dry-run --file <修订文件>`，输入 `{"base":"当前批准指纹","reason":"原因","changes":[{"sliceId":"S2","requires":["contract:api"],"writeScopes":["src/b/**"],"inputs":["src/a/**"]}]}`。展示差异，用户在当前根单独输入“批准调度修订 完整摘要”后才可去掉 `--dry-run` 应用。仍须满足所有未变前置。拆分时在变更项填 `split`（id、title、owner、inputs、writeScopes、requires、dependsOn、verifyCmd），只移交原写点子集，原片负责合流。
  - 最终按 `schedule.report` 区分已交回、已验收、阶段终审、验证与落地；有缺口时核对 `check-acceptance` 的原始结果与处置。不以效率指标或提交推断成功。
  - 旧图若仅查询状态，先用 `status --compact` 查全图缺项。交回全部写权、释放资源并 `pause` 后，以 `{"base":"当前批准指纹","reason":"替换无效机检","changes":[{"sliceId":"S1","verifyCmd":"npm test"}]}` 同批列全尚未验收的无效命令，使用各片真实可运行的验证入口。只预演 `revise --dry-run --file <修订文件>`，展示差异与签名；当前持棒根用户单独输入“批准调度修订 完整摘要”后按原文件应用，仍保持暂停。`resume` 后已交回目标重新执行 `in_review` 取新快照再派审，不重派实施，不替用户批准。
- **验证预算与复用**（测试层级与模型档位无关）：
  - 规划前先查项目 `docs/test-tiers.json`（若有）并用 `blueprint-cli test-plan --paths <拟改路径> --compact` 核对存量慢测和混合套件。遵循 `skills/test-craft/SKILL.md`：实施与返修工程师日常及切片 `verifyCmd` 只跑 T0（<=30 秒定向单测），阶段合流 `land.regressionCmd` 按本阶段受影响域仅跑 1 次 T1（未改后端的阶段禁挂后端全量），大数据/压测/迁移/全栈等 T2 专项分开；同阶段若复用同一测试集必须保持命令字面完全一致，中途收紧测试策略须暂停修订并立即在公告板广播在途成员覆盖旧指令。禁止用抽测、卫生检查或空成功代替业务验收。
  - 纯本地、可复现的隔离测试才可在新蓝图顶层申请 `verification`，示例 `[{"command":"npm test","level":"L2","isolated":true,"expectedTests":42,"reads":["src/**","test/**","package.json"],"resources":["build:dist"],"environmentFiles":["package-lock.json"]}]`。用实际预期数，列全依赖和环境文件（`verificationStamp` 按 `reads` 局部快照计算，无关领域改动不误废已过回执）。先展示并等用户批准。依赖外部服务、环境不可核实或覆盖不同，不申请复用。重叠的业务断言应由同一批准入口输出完整测试统计和业务报告，不拆成多个重复跑全套的包装命令。
  - 执行时显式给出工作区根绝对 `Cwd` 或批量工具的 `cwd`。先 `check-acceptance --slice <编号>` 或 `check-acceptance --phase <编号>`，核实 `reusedFrom` / `reused`，不借自检。`status` 的 `schedule.tests` 为计时观察；静默先查 `manage_task`，无终态不重复启动。独占资源或读写交叉时只做只读复核、规划，不能在同一工作树并发构建。用 `test-report --file <相对报告>` 查跳过、取消和慢项；它不能签发验收。
- **切片流转与局部快照**：
  - 上游契约和只读输入核版本，不是下游写入责任。临时脚本不提供业务写入证明；使用原生编辑工具记录写入。仓外辅助脚本须路径明确、同成员创建执行并清理，不能借临时目录越界。
  - 交回后查 `status` 与 `check-acceptance --slice <S1> --compact`。支持两类机器核验增量复用（均直溯原始审查员完整读回回执，绝不盲信缓存）：① 已验收后单步续修（`accepted_baseline`）；② **未验收态返修分片账本（`in_review_ledger`）**——上轮已完整 `PASS 0/0/0` 且本轮 0 文件改动、未受高扇出共享文件（接口/上下文/公共 helper/清单）联动波及的分片自动进入 `reusable` 免重审，新独立成员仅读回 `required` 并对照输出中的「变更锚点（diff 行段）」聚焦审查。上下文/契约/锁变动时自动回退 `full`。
  - **结构性写归属硬阻塞前置拦截（退出码 `4` / `STRUCTURAL_BLOCKER`）**：若 `check-acceptance` 或 `grant-repair` 报归属不明文件或未授权成员写入，严禁先空转多轮审改，必须立即停手回报用户；若用户核实认可，须由用户在当前根会话单独输入 `确认写入归属 <切片ID> <签名>`，随后执行 `node "<BLUEPRINT_CLI>" acknowledge-writes --workspace "<项目根>" --slice "<S1>"` 留痕登记（未授权写入者永久保留在作者名单中禁止自证），或由用户决定废弃重建。
  - 工程师完工交回写权并采集局部快照（写范围 ∪ `inputs` ∪ 依赖契约 ∪ 仓锁，无关切片并发改动不误失效）：
    ```powershell
    node "<BLUEPRINT_CLI>" advance --workspace "<项目根>" --slice "<S1>" --status in_review
    ```
  - 每次交回先只读预检，暂停时也可查。缺项返回非零是待补证，不是要求重派作者。传给新审查员本次完整摘要、`required` 文件和依赖；`deleted` 项须读删除补丁。预检不签发凭据，`handed_back` 不再重复 `confirm`。重写代码必须先授修并重新交回。
    ```powershell
    node "<BLUEPRINT_CLI>" check-acceptance --workspace "<项目根>" --slice "<S1>" --compact
    ```
  - `read_file` 返回 `Partial read` 时，保持同一文件和原行区间，按宿主给出的 `ByteOffset` 续读至该区间末尾，再读下一段。删除补丁被截断时，由原审查员在签发前读完该命令步骤的 `output.txt`，不要只读预览或把文件拷到工作区。提交后按冻结基线复核原 `HEAD` 删除补丁，先在原快照预检，不因当前差异为空而回退提交或重派审查。预检 `review.initialVerified=true` 表示已核实独立复核；若仅缺终审，直接新派 `final-N` 完整终审，不重复派初审。
  - 删除、移动使用 `Remove-Item -LiteralPath "绝对文件路径"`、`Move-Item -LiteralPath "源文件" -Destination "目标文件"`，或在明确的工作目录下用 `git rm -- 文件`、`git mv -- 源文件 目标文件`。不得混入其他命令、动态路径或通配符，移动两端都须在授权范围内。由主规划单独执行验收命令，不能用审查员的编译回执代替。
  - 独立复核清零且主规划者在当前局部快照上跑通 `verifyCmd` 后验收放行（若生产契约同步冻结，若产出新版本自动按依赖图精准失效受影响下游）：
    ```powershell
    node "<BLUEPRINT_CLI>" advance --workspace "<项目根>" --slice "<S1>" --status accepted --summary "<验证摘要>"
    ```
- **受控审改转修权（`grant-repair`）、两级返修熔断与替补接管（`reassign`）**：
  - 独立审查发现客观缺陷，需交由原工程师或另一名工程师定向修复时，先收回原写权并通过 `grant-repair` 授予限定在本切片 `writeScopes` 的修复权（自动触发受影响下游失效、并永久登记不可自证名单；目标成员名同样受 24 字符约束；可用 `--repair-kind build` 区分纯编译修复与默认 `review` 审查返修）：
    ```powershell
    node "<BLUEPRINT_CLI>" grant-repair --workspace "<项目根>" --slice "<S1>" --member "<工程师名>" --model "<模型ID>" --reason "<客观缺陷与file:line>" [--repair-kind review|build]
    ```
  - **两级返修熔断闸**：
    - **L1 软熔断（默认审查返修第 3 轮）**：返回退出码 `4`（`REPAIR_CIRCUIT_BREAKER`），须回设计层冻结不变量并显式追加 `--design-reviewed "<至少 8 字架构/不变量收敛说明>"` 方可继续授修；
    - **L2 硬熔断（默认审查返修第 5 轮或含编译累计达 8 轮，不可模型自解）**：返回退出码 `4`（`REPAIR_HARD_STOP`），拒绝 `--design-reviewed` 绕过。必须立即停手向用户汇报收敛决策包（区分 `[INTRODUCED]` 与 `[PRE-EXISTING]` 剩余项），仅在当前根会话收到用户单独输入 `批准续修 <切片ID> <1-5> <签名>` 或 `收敛放行 <切片ID> <签名>`（切入仅拦 Critical/越权/崩溃/数据损坏口径）后方可继续。
  - **`final_only` 跨阶段定向返修**：最终聚合终审阶段（`review=in_progress` 且已冻结终审检查点）发现前序阶段非契约、非 `freeze` 切片缺陷时，可直接对该前序切片执行 `grant-repair --slice <前序切片>`：自动享受最终阶段的独立终审返修预算（+3 轮），不推倒前序阶段及无关下游，并在最终阶段 `verify`/`land` 时精准补验受波及切片的回归与验收要求（未波及项复用原有效回执）。
  - 原成员确认退役失联时使用 `reassign --slice <S1> --owner <新成员> --reason <理由>`。
- **显式外部资源锁与精准失效**：`resource --action <acquire|release> --resource <键> --holder <ID>`、`invalidate --slice <ID> | --contract <ID> --reason <理由>`。
- **阶段收口与全工程闭环**：
  - `reviewScope: "final_only"` 的**中间阶段**：初始化时 `review` 已默认置为 `skipped`，该阶段全部切片 `accepted` 后直接推进 `advance --phase <P1> --stage verify --status completed`（仅跑本阶段受影响域 T1 回归）与 `land` 落地；
  - `final_only` 的**最终交付阶段**（或 `per_phase` 各阶段）：全部切片 `accepted` 后先执行 `advance --phase <Pn> --stage review --status in_progress` 冻结终审检查点并完成全工程聚合分片正交终审，再依次推进 `review` / `verify` / `land` 为 `completed`（合流前跑 `check-scope` 核验越界），全工程结束后执行 `close`。

## 三、工作区双模式与编排工具对齐（`subagent` vs `swarm`）

- **`orchestration: "subagent"`（新建工程默认）**：通过 `invoke_subagent(TypeName="self", Role="<slice.owner>")` 派发互斥实施切片、通过 `invoke_subagent(TypeName="self"|"research", Role="final-1", Prompt="[readonly]\nTG-TASK ...")` 派发独立只读审查员、通过 `send_message` 回报与续派热缓存空闲子代理、通过 `manage_subagents(Action="list"|"kill")` 盘点与清理；无公告板、`monitor` 与 `plan.json` 开销。
- **`workspace: "inherit"`（Windows 默认优先）**：同在途切片写范围互斥、不并发 `build`/`test`/装依赖、工程师只落盘不动 Git 暂存区、共享契约由前置 `freeze` 切片先冻结。
- **`workspace: "share"`（按需隔离）**：仅在确需并发构建/压测或高风险隔离试验时启用；各自工作分支提交或暂存，未合并确认前禁止 `kill`。
- **AG 原生 `monitor` 与 `plan.json` 对齐（仅 `swarm` / `hybrid`）**：
  - `monitor` 仅在多路并行实施波次按需单派（`[readonly]` + 锁定轻量模型）；工程收口时在公告板发 `[done] <summary>` 使其自然休眠，**除非用户明确要求，不要主动 `kill` `monitor` / `narrator`**（与 AG `native_swarm/SKILL.md` 一致）。
  - 仅在增派、改派或目标变化时增量更新 `<appData>/brain/<conversation-id>/.system_generated/swarm/plan.json`，按 1–6 条成果主线归组、累加保留已退役成员，不写入 `monitor` / `narrator`。
  - **防误唤醒约束**：仅确需唤醒主规划者时才在公告板消息开头带 `@` 前缀点名，非点名语境正文改称「主规划者」或无 `@` 的「Coordinator」。

## 四、独立审改、不自证放行与视觉验收

审查方法论、高信噪比 4 项证据门槛、既有代码耦合检查、前端静态扫描与自检清单统一以 `skills/review/SKILL.md` 为唯一规范源，编排层额外执行以下硬约束：

- **禁止自证放行**：凡实际写过该切片代码或经 `grant-repair` 获得过修复授权的成员，均不得签发该切片的最终复核通过；修复完成后必须交回写权（`in_review`）并由**全新独立工程师**在当前局部快照上复核。
- **只修客观缺陷、归属分级、审查出方案与两级熔断**：新复核成员接收原始需求、工程规范、验收标准、变更锚点（diff 行段）、当前完整相关差异与必要上下游契约，不默认继承上一轮主观判断；严格执行 `skills/review/SKILL.md` 的 `[INTRODUCED]` vs `[PRE-EXISTING]` 归属分级与复审收敛漏斗（存量非关键隐患与风格一致化登记技术债、不阻断本片）。高危/大切片首轮优先 `strategy: "orthogonal"` 并行拉起 2–3 名正交视角专家，待本轮全部回报后**汇总一次性授修**（同类 Minor 同轮批量清零）。严格落实「审查出方案、修复只落地」：`Critical / Major` 缺陷须给出唯一拍板的修复规格（精确位置、根因路径、唯一方案、不可破坏不变量、可机检回归点），严禁开放式方向表述；定向修复工程师遵守缺决策退回规则（发现缺决策直接退回，不擅自拍板）、最小外科手术补丁、逐项回填 `fixed / escalated`。实机或测试失败也须附精确现象、报错原文与期望标准并下发同款决策完备修复规格；审改质量不设硬轮次上限以带病放行，直达 `0 Critical / 0 Major / 0 Minor`，同时返修受两级熔断管控（L1 软熔断默认 3 轮须 `--design-reviewed`；L2 硬熔断默认审查 5 轮/总 8 轮不可自解，须停手交由用户根会话显式拍板 `批准续修` 或 `收敛放行`）；返修复审同步做扩展复审与反证检查。
- **Swarm 公告板可见性诚实标注**：AG 原生蜂群所有成员共享公告板，新成员默认从队尾启动减少被动锚定，但仍具备读取历史板面的能力；系统审计自动检测 `read_board` 历史读取并统一标注为 `new_member_independent_review`，不对外宣称物理零可见。
- **独立复核协议、高上下文退役与干净 L1 终审保留**：只读独立审查员单派（`reviewer-N` / `final-N` / `recheck-N` / `visual-N`，首行 `[readonly]`，第二行写 `TG-TASK review S1` 或 `TG-TASK final P3`（职责 review/final/visual/verify，目标用实际阶段或切片编号），终审回报另写独占行 `TG-FINAL`，按 `codeReviewer`/`visualReviewer` 档位）；用 `read_file` 分段读全必读文件，删除项在工程根逐文件执行 `git diff --no-ext-diff --no-textconv --no-renames HEAD -- 相对路径`，不要执行其他命令、编译或测试。完整核对后在公告板（`post_message`）或 `subagent` 模式发往当前根会话的 `send_message` 首行写 `TG-REVIEW <完整摘要> PASS 0/0/0` 或 `TG-REVIEW <完整摘要> FAIL`（次行起写明核实依据，视觉审查写 `TG-VISUAL <完整摘要> PASS`）。主规划可用 `git diff --stat` 估算范围，不代替独立读回。切片或阶段要求终审（默认 `slice_and_phase` 下 `>35` 文件、`>500 行` 或返修 ≥2 轮；`finalAuditScope: "phase_only"` 下切片级仅显式 `requireFinalAudit: true` 触发，阶段合流仍按 `requireCleanFinalAudit` / `>500 行` / `>35` 文件 / 返修 ≥2 轮强制全量 L1 终审）时，初审清零后另建 `final-N` 全量终审。单次返修提示词与变更上下文应保持紧凑（如控制在 3,500 字内精要锚点），进入预计超 10 分钟的干净 L1 终审或浏览器实机复拍前，上下文已超 `150K` tokens 的待命修复工程师应先退役再按需轻装重派，避免冷启动重读浪费。
- **先代码后视觉 + 分层 E2E 实机业务流验收（禁以只读巡检冒充完整实测）**：
  - 涉及 Web 表单写入、状态流转或多角色权限的最终阶段，须在 `verify.flows` 声明结构化业务流清单（`[{ id, role, kind: "read" | "mutation" | "negative", steps, persistCheck, note }]`），并与本地验收要求的 `cases[].id` 对齐；对应验收报告必须输出顶层 `report.flows: [{ id, role, kind, status, persistVerified }]`（`mutation` 且 `persistCheck: true` 通过时必须 `persistVerified: true`，缺项由 `blueprint-acceptance` 拦截；纯 CLI/类库/纯只读查询项目按真实入口验收或用 `note: "N/A ..."` 显式豁免）。
  - **双轨必验**：① 视觉与基础巡检（`375px` / `1024px` / `1440px` 多断点布局、零控制台报错、无意外 4xx/5xx，独立视觉审查员仅看截图与控制台输出 6 维可复测结论）；② 真实业务流 E2E（真实写入/状态流转 + **刷新或重登持久化回显**、按改动角色**清态重登**验证菜单/按钮显隐与后端越权拦截、核心反向防呆用例、空表主动种入带前缀示范数据走通全链路）。
  - **环境边界铁律**：本地开发/隔离测试机（`localhost` / `127.0.0.1` / 隔离库）**默认允许且要求真实写入**，测试数据统一打可识别前缀（如 `UAT-E2E-*`）并测后自动清理恢复，**严禁在本地测试机验收提示词中加「全程只读 / 禁止点击提交」的自我阉割指令**；生产/共享正式环境严格禁写仅做只读探活，并披露写链路已在本地测试机验证。`browser` 聚焦真实 UI 交互与显隐，大批量权限组合矩阵与并发锁由真实运行服务的 HTTP E2E 脚本补齐。

## 五、暂停恢复与停旧启新自动换脑

- **暂停与恢复**：临时暂停执行 `blueprint-cli pause`（同时挂起 Sidecar 自动换脑，不解除主规划者代码写锁，不以超时自动退役成员；暂停期间钩子自动阻断 `monitor` 发 `[stall]` 与调用 `schedule` 续定定时器），恢复执行 `blueprint-cli resume`（或新会话 `blueprint-cli claim`）+ `status` 核对在途租约与差异再续跑。
- **停旧启新自动换脑（`yield` / `claim`）**：工程蓝图天生无人值守，以 `.tiangong/swarm-blueprint.json` 为唯一真相源。当全图无 `in_progress` 切片、无在途可写委托/业务成员、无蓝图写范围外未知脏改动且触达换脑红线（默认 `300K` / `final_only` 终审前自然交棒 `240K` / `per_phase` 末阶段 `380K` / `1` 次压缩 / `35` 业务成员）时，当前主调度执行 `node "<BLUEPRINT_CLI>" yield --workspace "<项目根>"` 释放租约将状态置为 `awaiting_fresh_session` 并**直接结束本轮回复**；天工 Sidecar 核验旧会话彻底 `idle` 且无在途子代理后，自动拉起全新干净会话注入固定冷启动引导词并写入新租约续跑。触及低配额、旧会话意外崩溃/关闭或连续 `2` 轮无新增客观验收成果（`hard_stopped`）时一律停机等人介入，绝不盲目自动拉起；人工新开窗口接管可直接执行 `node "<BLUEPRINT_CLI>" claim --workspace "<项目根>"`。
