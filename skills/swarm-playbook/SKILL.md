---
name: swarm-playbook
description: >-
  天工（TianGong）Swarm 全链路施工手册（次级按需协议）：涵盖 5 段式全链路施工蓝图（Freeze / Build / Review / Verify / Land）、
  确定性蓝图 CLI（dist/blueprint-cli.mjs）体检与推进、Wave 0 冻结、inherit/share 双工作区纪律、物理隔离清零审改 LOOP、
  大波次干净 L1 终审与 Fixer 缓存经济学、实机与视觉验收、以及多 Phase 自动接力换棒细则。仅在 /swarm 会话按需读取。
disable-slash-command: true
---

# 天工 Swarm 全链路施工手册

本手册为天工常驻规则 `rules/AGENTS.md` 的次级按需细则，仅在 `/swarm` 会话（及上下文压缩后召回）生效，避免普通单会话白背 Swarm 细节。

## 一、定位确定性 CLI

按以下优先级定位插件内置 CLI（Windows 命令行传路径一律使用正斜杠）：
1. `%PLUGIN_ROOT%/dist/blueprint-cli.mjs` 与 `%PLUGIN_ROOT%/dist/relay-cli.mjs`；
2. `~/.gemini/config/plugins/tiangong/dist/blueprint-cli.mjs` 与 `relay-cli.mjs`。

下文分别以 `<BLUEPRINT_CLI>` 与 `<RELAY_CLI>` 代指。

## 二、5 段式全链路施工蓝图（`.claude/swarm-blueprint.json`）

进入 `/swarm` 后，在调用 `swarm(action: "add")` 派发业务 worker 之前，须完成只读摸底（可用 `invoke_subagent(TypeName: "research", Model: "flash")`）与本机实机环境预核查，落盘全链路蓝图并通过确定性代码体检：

### 1. 蓝图双模式
- **工程改动类（默认 `kind: "engineering"`）**：每个大阶段（Phase）必须完整规划 5 个阶段门：
  1. `freeze`（Wave 0 共享冻结）：需先落盘/提交基线的共享接口、类型、配置键与同波被多模块直接 `import` 的共享文件（`sharedFiles` / `contracts`）；**凡涉及前端页面、组件或样式改版，须在 Wave 0 同步锁定 `.claude/design-system.md`（或明确声明复用既有设计 Token）与 `skills/ui-craft/SKILL.md` 场景 Preset 契约**；
  2. `build`（并行实施波次）：按文件所有权严格互斥拆分 `waves -> slices`，每切片写明 `id`、`title`、`owner`、`tier`（`L1`/`L2`）、`workspaceMode`（`inherit`/`share`/`branch`）、`writeScopes`、`dependsOn` 与可机检的 `verifyCmd`；
  3. `review`（物理隔离审改 LOOP）：复用 `skills/review/SKILL.md` 的正交对抗专家分工、既有代码耦合必查、前端客观必查锚点与 `dist/ui-audit-cli.mjs` 静态扫描交叉核验、高信噪比证据门槛与项目自检清单（`docs/review-checklist.md` / `.claude/review-checklist.md`），写明审查策略（`single` 或跨异构端 `dual`）、必查不变量 `invariants` 与是否预计触发干净 L1 终审 `requireCleanFinalAudit`；
  4. `verify`（实机流程与视觉验证）：写明验证模式（`live` / `degraded` / `not_applicable`）、真实入口 `entryPoints`、贴近真实数据的核心链路 `scenarios`（须覆盖**完整并存宿主环境**与至少 2 个反向对抗边界用例，不得只靠隔离小样代替）、是否需要独立视觉审查 `visualCheck`；若本机确定缺某外部依赖，在 `envCheck.gaps` 与 `degradedReason` 中提前写实；
  5. `land`（阶段收口与接力）：写明全量回归命令 `regressionCmd` 与基线提交策略 `commitStrategy`。
- **纯只读/调研类（`kind: "research"`）**：仅需声明调研目标、各只读切片分工与汇总口径，自动豁免 Wave 0 / 审改 LOOP / 实机验证门禁。
- **可选顶层字段 `acceptanceCriteria`（原始需求锚点）**：建议将用户明确提出的核心硬性验收要求原样冻结为字符串数组 `acceptanceCriteria`（向后兼容旧蓝图）；`blueprint-cli` 会将其纳入蓝图指纹校验、在 `.claude/execution-board.md` 自动渲染「原始验收锚点（不可漂移）」清单，并在多阶段自动联动 `/relay` 时透传至 `.claude/relay-state.json` 与下一棒开场白，防止多波次实施或接力换棒后目标漂移、漏做或改偏。

### 2. 蓝图命令流
- **初始化并体检**（写 JSON 到临时文件后导入，自动同步渲染 `.claude/execution-board.md`；当 `phases.length >= 2` 时自动生成并绑定 `.claude/relay-state.json`）：
  ```powershell
  node "<BLUEPRINT_CLI>" init --workspace "<项目根>" --file "<蓝图JSON路径>"
  ```
- **自动开干 vs 停下确认**：
  - 确定性体检（`writeScopes` 路径包含/重叠检查、DAG 环与悬空依赖检查、5 段完整性检查）全绿，且无需求歧义、重大架构分叉与实机环境缺口时，`init` 直接将蓝图置为 `ready` 态，主协调者简短公布蓝图摘要后**不停顿直接进入 Wave 0 并按图派工**；
  - 若 `envCheck.gaps` 非空、`verify.mode === "degraded"` 且未获用户同意、或存在未拍板的需求/架构分叉，`init` 自动将蓝图置为 `needs_confirmation` 并锁定 `swarm.add`，须先向用户精准确认缺口或方案后执行：
    ```powershell
    node "<BLUEPRINT_CLI>" approve --workspace "<项目根>"
    ```
- **推进阶段门与检查实际越界**：
  - 每完成一段（`freeze` / `build` / `review` / `verify` / `land`），立即执行 `advance` 推进状态并同步交接板：
    ```powershell
    node "<BLUEPRINT_CLI>" advance --workspace "<项目根>" --phase "<P1>" --stage "<freeze|build|review|verify|land>" --status completed --summary "<一句话证据>"
    ```
  - 波次合流前校验实际改动是否越出声明 `writeScopes`：
    ```powershell
    node "<BLUEPRINT_CLI>" check-scope --workspace "<项目根>" --phase "<P1>"
    ```
  - 全部 Phase 收官后运行 `close` 闭环并同步关闭关联接力链：
    ```powershell
    node "<BLUEPRINT_CLI>" close --workspace "<项目根>"
    ```
  - **统一退出码与紧凑模式**：各子命令均支持 `--text` / `--compact` 输出置顶免截断告警与单行 `tg-done` 机器状态尾行（默认 JSON 亦附带 `exitCode` / `outcome`）；退出码统一为 `0`（成功）、`1`（错误或体检失败）、`2`（参数用法错误）、`3`（带告警完成，如越界改动或建议换棒）、`4`（需人工拍板或安全门阻断，**严禁原样盲目重试**）。

## 三、Wave 0、工作区双模式与蜂巢图纪律

- **Wave 0 共享冻结与切片体积控制**：先由 Coordinator（或前置 L1 攻坚切片）在 Wave 0 冻结跨模块接口契约、配置键、共享底座以及同波次中会被其他模块直接 `import` 或引用的全部共享文件并落盘基线（涉及前端 UI 时一并冻结 `.claude/design-system.md` 令牌与 `ui-craft` 场景 Preset 契约，避免并行前端切片色板、圆角与密度各自漂移），严禁把被同波其他 worker 依赖的共享文件留在并行波次边写边等（防单向等待假死或接口漂移）；契约冻结后再按文件所有权互斥分波次派出 **2 – 4 路 L2 实施 worker**（单名 worker 作用域不宜超过约 5 个大文件或预计净增 >1,500 行，超出时继续拆分切片避免撞上 512K 压缩线）；仅当某难点模块与其他模块完全无接口依赖时，才同波并行 1 名 L1 攻坚 worker。
- **工作区双模式选型（`inherit` 优先 vs `share` 按需）**：
  - **`workspace: "inherit"`（Windows 与依赖 `node_modules` 等本地构建依赖的仓库默认优先）**：复用主工作区与依赖目录，避免反复重装依赖与 Windows 锁文件冲突；严格遵守四条纪律：① 同波各 worker 的**文件所有权严格互斥**；② **严禁并发执行 `build` / `test` / 依赖安装**（由主协调者在波次合流后统一构建与跑测）；③ worker **只落盘改动、严禁触碰 Git 暂存区或擅自提交**，由主协调者统一验收提交；④ 被多模块直接 `import` 的共享文件须前置进 Wave 0 冻结。
  - **`workspace: "share"`（按需启用）**：仅在确需**多路并发构建/压测**或**高风险隔离试验**时启用独立工作副本；各 worker 在各自工作分支提交或暂存，合流前核对分支与 `git status` 再并入主工作区，未合流前严禁 `kill` 删除工作区。
- **看门狗与蜂巢图边界**：
  - 看门狗 `monitor` 仅在**多路并行实施波次**期间按需启用并锁定配置表轻量模型；进入仅剩 `browser` 子代理实机验证、单线收尾、大阶段闭环或 `/handoff` 结项前须**提前将 `monitor` `kill` 退役**（避免 `monitor` 感知不到子代理或后台命令而高频误报停滞唤醒主协调者，也避免跨阶段滚动膨胀）；
  - 更新 `<appData>/brain/<conversation-id>/.system_generated/swarm/plan.json` 时须**累加保留**前序波次已退役 worker 的 `tasks` 与 `threads`，按 1–6 个大阶段归组（勿按细卡无限新建分组），且**勿将 `monitor` / `narrator` 写入 `plan.json`**（蜂巢图原生排除系统角色，写入会产生 `0/0` 空蜂房）。
- **防误唤醒约束**：Swarm 成员在公告板发言、写汇报或交接说明时，仅在确实需要点名唤醒主协调者时才允许在消息开头使用带 `@` 前缀点名；在任何非点名唤醒语境下（含协调者写给 worker 的 brief 纪律说明、提醒不要唤醒或叙述职责归属时），**严禁在正文拼出带 `@` 前缀的 coordinator 字面量**，统一改称「主协调者」或无 `@` 前缀的「Coordinator」，防止模板复述与平台误解析造成无效计费。

## 四、物理隔离的审改 LOOP（不限轮数、清零退出）

每波实施合流并跑通构建/单测后，立即将实施 worker `kill` 退役，再进入审改闭环。审查方法论、高信噪比证据门槛、项目自检清单装载与审后 Compound 沉淀规则以 `skills/review/SKILL.md` 为统一规范源（严禁双源漂移）：

- **物理隔离、正交对抗与拆路阈值**：严禁由编写代码的同一 worker 自审；默认派出 **1 名只读综合代码审查员（Reviewer）** + **1 名修复员（Fixer）**，大波次或触及并发/跨脚本 UI/Hook/热更新等高危改动时，可按 `skills/review/SKILL.md` 的正交维度（状态机与并发、与未改既有文件的耦合边界、规格与测试反证）补充独立只读审查视角并强制核对 `docs/review-checklist.md` / `.claude/review-checklist.md`；当单波改动超过 **35 – 40 个文件** **或 净增改动超过 3,500 – 4,000 行且跨异构端**时，拆分为前后端/异构 2 名独立代码审查员，前端审查员只读后端对外 DTO/Controller 契约文件，两者零互问。
- **审查出方案、修复只落地（决策完备规格）**：
  - 代码审查员（L1）对每条 `Critical / Major` 必须写清 5 项：① 精确位置（文件路径、符号名与行号）；② 根因与触发路径；③ **唯一拍板的修复规格**（定死涉及文件、签名/字段/返回值/错误码/边界处理；并发锁粒度、状态机、资源释放等易歧义逻辑直接给 3 – 15 行关键代码骨架或精确伪代码，但不贴整文件原文）；④ 不可破坏的既有契约/不变量；⑤ 可机检的回归验证点（输入 → 期望输出或验证命令）。`Minor` 可简写但同样须写死具体改法；
  - **严禁开放式方向表述**：禁止写「建议考虑… / 可选 A 或 B / 做好空值或并发处理 / 优化一下」等未定稿表述；存在多方案时由 L1 审查员直接拍板唯一方案；
  - **Fixer（L2）缺决策退回规则**：Fixer 严格按规格落地；若发现某条审查意见缺少关键决策或与实际代码签名冲突，**严禁自行拍板硬改**，须立即退回 Reviewer / Coordinator 补齐唯一方案后再改；
  - **Fixer 外科手术补丁纪律**：Fixer 仅做最小定点修改，严禁借修复局部缺陷擅自重写未要求改动的整段或整文件；若实际修复需要跨文件重构或超出唯一修复规格范围，须立即标记 `escalated` 退回 Reviewer / Coordinator 裁决；
  - **Fixer 逐项回填映射**：Fixer 回报必须按审查项编号逐条回填 `fixed / escalated` 映射并附验证结果，禁止静默跳过或漏项不表态。
- **清零退出与防死循环双守卫**：审改闭环**不设硬轮次上限，最后一次审查必须为 `0 Critical / 0 Major / 0 Minor` 才允许放行**；同时强制执行双守卫：① **同根因不收敛升级 L1**：同一问题或根因连续达到配置升级上限（默认 2 轮，以天工按需注入的实时配置表为准）仍未收敛时，立刻熔断升级由 L1（Coordinator 或改派 L1 Fixer）接手根治，治完继续送审直至清零；② **R2+ 客观缺陷准入与禁主观翻案**：R2 及后续复审接收任何确定性客观缺陷（含 R1 遗漏的新 `Critical / Major` 以及确定性 `Minor`，如边界遗漏、资源泄漏、假阳性测试等），**禁止以纯主观命名或个人风格偏好反复翻案**。
- **两层复审深度（热缓存扩展复审 + 大波次干净 L1 终审）**：
  - **R2..Rn 热缓存扩展复审与测试反证**：同一大阶段内 `R1 → 修复 → R2..Rn` 复用同一对热缓存 `Reviewer ⇄ Fixer` 连续打乒乓，严禁常规复审重开冷启动或为单个 Minor 另开新 worker；R2+ **严禁只对照 R1 清单逐条打勾**，必须对被改文件的完整相关模块与上下游调用/契约边界做扩展复审，并对新增或相关回归测试做**反证检查**（确认撤回修复后测试必然失败，防范假阳性测试）；
  - **大波次干净 L1 终审、防上下文膨胀与 Fixer 缓存经济学**：对净增改动 **>500 行** 或 **经历 ≥2 轮修复** 的波次，在热缓存审查清零后须将旧热缓存 `Reviewer` 退役，新开 1 名**全新零偏见的干净 L1 终审员**对着最终完整 `git diff <上阶段基线>..HEAD` 做从零视角全量终审；所有审查员（含干净终审员）须优先用 `git diff --stat` 与按文件分片 `git diff -- <file>` 定点读变更块及直接上下游，严禁对未改动大文件反复整文件 `read_file` 撑爆 500K 上下文。因上游缓存闲置超约 10 分钟即高频失效，进入预计耗时 >10 分钟的干净 L1 终审或浏览器实机复拍前，若热缓存 `Fixer` 上下文已超约 `150K` tokens 应先 `kill` 退役；终审确有新缺陷时再新开轻装 `Fixer` 按唯一规格定向修复（避免 200K+ 冷启动 20 倍重读），直至最终全量审查一次性报 `0 Critical / 0 Major / 0 Minor` 才放行；小波次（净增 ≤500 行且仅经历 1 轮修复）由热缓存 R2 直接全量复看目标文件即可。
- **先代码后视觉、零对话解耦与多断点 6 维标尺验收**：涉及前端、3D 或 UI 实机验收时，须在代码审查清零后再启动实机拍图与独立视觉审查员；视觉审查员严格保持**只看多断点截图与控制台报错**的职责边界，不读大段源码，与代码审查员零对话。实机拍图须按目标端覆盖代表性断点（移动窄屏 `375px`、平板小窗 `1024px`、桌面宽屏 `1440px`），对照 **6 维感知与四态标尺**逐项核验：① **图底对比度**（前景文字/控件与画布背景清晰分离、无弱对比）；② **凸显与视觉层级**（主操作与焦点一眼跳出、无同质卡片套壳或 AI 模板味装饰）；③ **非纯色编码**（状态与告警兼备图标/文字辅助意符）；④ **光学对齐与数字防抖**（图标基线光学居中、数值列等宽稳定、同心圆角协调）；⑤ **空/错/加载四态与零结果救援**（加载无闪屏跳变、错误有原因与重试、零匹配筛选有明确一键清除救援入口）；⑥ **容器溢出与文本截断**（各断点零横向滚动条、长文本不遮挡或撑爆按钮与表格）。每条发现必须输出**精确断点与区域、精确现象、报错原文与期望标准**（含可复测的整改标准，严禁泛泛说“调好看点”）；明显样式或报错由当前热缓存 Fixer 直接修复并复拍确认，根因不明的复杂渲染或交互缺陷先由 Coordinator（L1）定位并输出同款决策完备修复规格后再交 Fixer 执行。

## 五、生命周期、退役与自动换棒接力

- **热缓存跑完当前任务**：单个任务执行期间充分利用热缓存一口气跑完，严禁因为上下文变长而中途拦腰 `kill + add` 换新。
- **大阶段闭环即退役，绝不跨阶段保活**：单个大阶段审改（含大波次干净 L1 终审）与实机验证清零并打基线 commit 后，将该阶段的全部 `Reviewer`、`Fixer` 与 `monitor` 一并 `kill` 退役；**严禁向旧审查员定时发心跳试图跨阶段保活**。下一大阶段新开干净审查员，只审 `git diff <上阶段基线>..HEAD`。
- **多阶段自动接力护航**：当蓝图存在 ≥2 个大 Phase 时，蓝图初始化已自动联动 `.claude/relay-state.json`；每完成一个大阶段的 `land` 后运行 `advance --stage land --status completed`，系统会自动评估换棒水位（默认 `300K` / 末项 `380K` / `1` 次被动压缩 / `35` 业务 worker）。一旦触达红线，严禁在老会话继续 `swarm.add` 开启下一 Phase（`PreToolUse` 会自动拦截），立即执行 `node "<RELAY_CLI>" handoff --workspace "<项目根>"` 拉起全新干净会话无缝续跑。
