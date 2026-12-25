---
name: test-craft
description: >-
  天工（TianGong）跨项目测试治理、构造与分级使用唯一总控技能（三合一单源）：
  支持显式 /test-craft organize 或自然语言「整理/体检/提速本项目测试」手动治理存量慢测与分层；
  新增测试文件、为新模块建测或修缺陷补回归时自动触发 author 规范（零外部依赖优先、复用共享隔离底座、禁全局串行锁、禁压测混写与无条件跳过）；
  以及日常与多成员工程编排下的 T0/T1/T2 分级使用规范（run）。不替代只读代码审查与实机流程验证。
---

# 天工跨项目测试治理与构造协议（/test-craft）

本技能是天工面向所有语言与仓库（.NET / Node / TypeScript / Python / Unity 等）的**唯一测试规范源**，以「1 份项目测试契约 + 3 套正交子模式 + 确定性静态体检与选测诊断」覆盖从测试用例构造到使用的全生命周期。

## 1. 项目级测试真相源（`docs/test-tiers.json`）

任何项目开始测试整理、新增测试或规划验证前，先按多级顺序探测项目级测试契约（与仓库审查清单保持同源习惯）：

1. `.tiangong/policy.json` 中 `testTiers` 指定的仓库内相对 `.json` 路径；
2. `.tiangong/test-tiers.json`（本地或未忽略时）；
3. **`docs/test-tiers.json`**（推荐默认主路径：可随 Git 团队共享，不受 `.tiangong/` 忽略与排除规则限制）。

契约采用极简 JSON 结构（UTF-8 无 BOM，严禁包含凭据与本机绝对路径）：

```json
{
  "version": 1,
  "tiers": {
    "t0": {
      "command": "<秒级核心单测命令，如纯内存单测或独立类库测试>",
      "filterTemplate": "<受影响类的定向过滤命令模板，如 dotnet test ... --filter FullyQualifiedName~{ClassName}>",
      "budgetMs": 30000
    },
    "t1": {
      "command": "<常规合流集成回归命令，必须自带排除重型专项的过滤参数，保证 Skipped=0>",
      "budgetMs": 180000,
      "domains": [
        { "id": "backend", "paths": ["backend/**"], "command": "<后端常规回归命令>", "budgetMs": 180000 },
        { "id": "frontend", "paths": ["frontend/**"], "command": "<前端类型检查与单测命令>", "budgetMs": 60000 }
      ]
    },
    "t2": {
      "benchmark": { "command": "<大数据导入/性能/内存基准命令>", "paths": ["**/Import/**", "**/Export/**"] },
      "migration": { "command": "<历史跨版本迁移回滚演练命令>", "paths": ["**/Migrations/**"] },
      "realStack": { "command": "<全栈外部中间件验收命令>", "paths": [] }
    },
    "t3": {
      "entryPoints": ["<本地真实服务或端到端走查入口>"],
      "note": "T0/T1 绿灯不替代真实入口实机流程验证"
    }
  },
  "harness": {
    "sharedPool": "<本项目共享隔离底座名称，如 TestSchemaSlotPool>",
    "isolatedAllowPatterns": ["*Migration*.cs"],
    "notes": "普通业务与权限测试默认复用共享底座；仅升级/回滚/DDL 迁移用例允许独立建删库"
  },
  "construction": {
    "exemptGlobalSerialPaths": ["**/Benchmarks.Tests/**"],
    "exemptLargeDataPaths": [],
    "exemptMixedPaths": [],
    "exemptSkipPaths": [],
    "exemptIsolatedSchemaPaths": [],
    "maxIsolatedSchemaPerFile": 5
  },
  "budgets": {
    "slowCaseMs": 10000,
    "t1MaxMs": 180000
  },
  "retirement": {
    "archiveTag": "Category=MigrationDrill"
  },
  "release": {
    "verifyCommand": "<纯升版元数据/文档变动时的快速发版校验命令，如 build + 快速冒烟 + 打包校验>",
    "metadataFiles": [],
    "maxLocalDeltaFiles": 3
  }
}
```

## 2. 模式一：存量测试整理（`organize`，手动触发）

当用户输入 `/test-craft`、`/test-craft organize` 或「整理/体检/提速本项目测试」「测试太慢了帮我分层」时执行：

1. **只读全景盘点（不先改代码）**：
   - 统计测试文件数、用例总数、纯无外部依赖单测占比 vs 重型集成/端到端占比；
   - 运行天工选测与卫生扫描工具获取客观基线（将 `<PLUGIN_ROOT>` 替换为实际插件安装目录）：
     ```powershell
     node "<PLUGIN_ROOT>/dist/blueprint-cli.mjs" test-plan --workspace "<项目根>" --compact
     node "<PLUGIN_ROOT>/dist/hygiene-audit-cli.mjs" --all-tests --workspace "<项目根>" --text
     ```
     （增量改动复检时可换用 `--git-diff`；干净工作区存量全景盘点统一使用 `--all-tests`。）
   - 如有历史测试报告，补跑慢测诊断定位瓶颈：
     ```powershell
     node "<PLUGIN_ROOT>/dist/blueprint-cli.mjs" test-report --workspace "<项目根>" --file "<相对报告路径>" --compact
     ```
   - **双向瓶颈排查（既防过度串行，也防并发过载）**：
     - 排查 5 类结构性债务：① 主测试集全局禁并行开关（如 `DisableTestParallelization = true`、`fileParallelism: false`）；② 万级真库导入、外部子进程、延迟/内存 RSS 基准混入默认集合；③ 绕过共享复用底座的高频独立建删 Schema/容器；④ 同文件快慢混写；⑤ 已上线淘汰的一次性历史迁移/旧架构验收脚本长期滞留在默认回归中；
     - **单跑 vs 多并发对照采样**：对最慢的 3–5 个测试文件做一次单文件独跑与多并发跑耗时对比——若单跑仅数百毫秒、并发跑却膨胀十倍以上，说明瓶颈是高并发下的磁盘/SQLite/PG I/O 争抢或进程创建雪崩，须调低默认并发度至本机甜点并对重型文件设独立低并发池（必要时为测试态启用受控加速并保留核心持久化用例原精度）。
2. **输出分层瘦身方案等待拍板**：
   - 明确哪些测试进 `T0`（<30 秒）、哪些进 `T1`（1–3 分钟，通过运行器过滤保证 `Skipped=0`）、哪些剥离至 `T2`（按需/发版前）或随弃用模块整体删除；
   - 估算解锁并行、收敛并发甜点与瘦身底座后的耗时收益，确认后再实施。
3. **落地改造、固化契约并同步项目规则**：
   - 执行标签剥离、解除全局串行、改走共享复用底座并修复并发共享状态竞争；
   - 写入或更新项目 `docs/test-tiers.json`（多成员编排下由 `freeze` 切片冻结并登记至蓝图 `charterFiles` / `readingPlan`）；
   - **同步项目级规则文档**：将确认后的 `T0/T1/T2` 命令、日常/阶段/发版三档验收边界及「发版前同快照回执复用口径」写入宿主项目自己的 `AGENTS.md` / `CLAUDE.md`，避免后续会话遗忘分层入口继续机械跑全量；
   - 基于隔离测试环境实测改造前后耗时对照，确保核心安全与业务不变量覆盖零削弱。

## 3. 模式二：新增测试构造规范（`author`，自动触发）

每当新建测试文件、为新功能/新模块补测试、或修复缺陷补回归测试时，**动笔前自动遵守**：

1. **先读真相源再写**：先检查项目是否存在 `docs/test-tiers.json`（或 `.tiangong/test-tiers.json`）。存在则严格复用 `harness.sharedPool` 声明的共享底座、标签命名与过滤约定，严禁另起第二套平行测试工厂或顺手复制几十处独立建删库调用。
2. **五条构造红线（跨语言通用，同步由静态体检核查）**：
   - **禁全局串行锁死（硬阻断）**：严禁为了个别测内存/性能的用例，在主测试程序集添加全局禁并行开关（如 `[assembly: CollectionBehavior(DisableTestParallelization = true)]`、`[assembly: DoNotParallelize]`、`fileParallelism: false`）。确需独占进程的基准用例必须放入独立工程。
   - **纯逻辑先写无外部依赖单测**：权限裁决、状态机流转、规则计算、解析器与参数校验等纯逻辑，优先构造毫秒级内存单测；仅真正需要验证 SQL、事务锁、HTTP 管道、中间件串联的场景才进入数据库/宿主集成测试。
   - **禁绕过共享复用底座**：项目已有连接池/Schema 槽位池/事务回滚/零新文件重置底座时，新增集成测试默认复用；仅验证数据库 DDL 升级/回滚/建表本身的小量用例（单文件不超过契约阈值，默认 5 处）允许独立建删库，且须在注释中写明原因。
   - **禁大数据与压测混入常规测试**：涉及万级以上数据导入、外部脚本/进程、吞吐或冷热延迟/内存基线的用例，必须标注专项标签（如 `Category=Benchmark`）或拆入独立专项工程，归入 `T2`。
   - **禁快慢混写与无条件跳过**：严禁在同一测试文件内同时塞入纯逻辑快例与分钟级重例；严禁使用无条件 `[Fact(Skip = "...")]` / `test.skip(...)`（会产生 `Skipped > 0` 触发验收零跳过红线），环境差异必须通过运行器过滤（如 `--filter "Category!=RealStack"`）或独立层级隔离。
3. **反证校验与变更体检**：
   - 补回归测试时确认「撤回修复后该测试必败、合入修复后必过」，禁止只测正常路径的假阳性断言；
   - 写完测试后，用 T0 定向命令验证通过，并对本次变更测试文件运行静态卫生体检确认零新增构造硬伤。

## 4. 模式三：测试分级使用规范（`run`，日常与编排共用）

1. **四层跑道与角色边界**：

| 层级 | 目标耗时 | 适用场景与角色 | 禁用场景 |
| :--- | :--- | :--- | :--- |
| **T0 极速层** | **<= 30 秒** | 日常改码、单点修复、多成员编排中的实施与返修工程师、切片级 `verifyCmd` | 不作为大改合流或发版的唯一终态证明 |
| **T1 常规集成层** | **1–3 分钟** | 阶段合流 `land.regressionCmd`、分支合并关门（**同快照仅跑 1 次**） | 严禁工程师在编码/返修循环中反复自跑；未触及某域的阶段严禁挂载该域全量 |
| **T2 重型专项层** | 独立预算 | 仅改动导入导出引擎、数据库迁移脚本、性能关键路径或正式发版前按需运行 | 严禁写入默认日常回归或挂到多切片 `verifyCmd` |
| **T3 实机走查层** | 按场景 | 真实服务进程 / 真实 CLI / 浏览器分层 E2E（Web 表单与权限须覆及 `read`/`mutation + persistCheck`/`negative` 与多角色清态重登，本地测试数据打前缀测后清理） | 不可由 T0/T1 构测、内存替身或单管理员「全程只读」看布局替代 |

2. **去重与零跳过纪律**：
   - **运行器过滤优先**：所有 T0/T1 命令必须通过运行器过滤或工程选择排除无关专项，确保实际执行统计为 `Failed = 0, Skipped = 0`；
   - **同快照单次执行**：同一阶段内 `verifyCmd`、`verify.entryPoints`、`requirements[].command` 与 `land.regressionCmd` 若指向同一测试集，必须保持字面命令完全一致（或切片降级为 T0、阶段关门跑 1 次 T1），杜绝因字面差异无法复用回执而重复空跑；
   - **跨轮与发版前四态回执复用纪律（不降质量前提下消除重复全量）**：
     - 仅零失败、零跳过、测试期间工作树零改动的隔离本地测试可封存为工作区通过回执；真实外部栈/端到端实机验证永不复用；
     - **状态 A（零代码变动、完全同快照，含仅执行 `git commit`）**：实施期刚跑完并全绿后等待用户下达发布指令时，直接复用已有通过回执，0 次重跑全量；
     - **状态 B（仅文档/CHANGELOG 与 manifest/常量纯版本号升版）**：经结构化核对确认依赖、脚本与业务逻辑零变动后，免重跑全量，仅执行构建 + `release.verifyCommand`（快速冒烟与版本/产物一致性校验）；
     - **状态 C（距近期全量通过仅做少量非核心隔离文件微调）**：按相对上次全量回执的精准增量执行受影响域 T1 / 定向回归与快速冒烟，无需机械重跑整库全量；
     - **状态 D（触及依赖、锁文件、构建/测试底座、公共核心或大面积变动，或回执过期）**：回执自动失效，必须完整重跑阶段/全量测试；任何时候均可通过 `#force-test` 或 `#full-test` 强制重跑。
   - **策略变更即时同步**：多成员编排中途收紧测试纪律或修改命令口径时，须在暂停边界通过正式命令修订并立即通知在途成员覆盖旧指令，防止按旧要求继续空跑全量；
   - **历史测试退场**：一次性里程碑迁移或已被新架构替代的历史验收脚本，上线稳定后应降级打标归入 `T2`（按契约 `retirement.archiveTag`）或随弃用模块整体删除，保持日常 T1 长期轻快。
3. **与只读代码审查、实机验证的边界**：
   - 只读审查员严禁执行构建或测试命令，仅对照项目 `docs/test-tiers.json` 与本规范核查变更测试的构造反模式与反向边界覆盖；
   - T0/T1 全绿仅代表逻辑与集成回归通过，交付前仍须按天工实机流程验证规范从真实入口走通分层 E2E 主链路（工程蓝图声明 `verify.flows` 时同步核验报告 `report.flows` 与 `persistVerified: true`；缺真机依赖时按 4 项要求诚实降级披露）。
