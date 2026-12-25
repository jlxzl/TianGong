# 工程验收协议 v1（蓝图 v3）

## 什么算完成

绑定工程按文件快照、真实成员和命令回执验收。切片通过不表示完成跨片终审，提交不表示阶段落地，交接不表示验收通过。业务状态、验收缺口和生产授权分开汇报。普通单会话与只读调研不需要创建工程。

## 切片交回与补证

工程师由 `swarm add` 创建时，核对直属关系、宿主创建回执、成员描述、派工尝试、确认身份及时间窗，不拿花名代替会话身份；`invoke_subagent`（新建 v3 工程默认 `orchestration: "subagent"`）按对应的创建回执、`subagentDescriptor.role` 与 `send_message` 回执核验。自动换脑后仍按原派工根核实。交回后不重复确认，不用虚假返修重开写权。

- 新建 v3 工程默认 `reviewScope: "final_only"`：仅 `kind: "freeze"` 或显式 `reviewGate: true` 的切片执行切片级独立契约审查，其余业务切片保留写归属/越界核查与主规划 `verifyCmd` 机检直通；中间阶段 `review` 为 `skipped`（仅跑本阶段受影响域 T1 回归），最终交付阶段聚合全工程变更与作者执行分片正交总审，且允许在最终总审期通过 `grant-repair --slice <前序切片>` 定向返修并仅重验受波及切片关联的回归与要求（确需每期独立上线时显式声明 `reviewScope: "per_phase"`）。

- 删除和移动只接受完整成功、路径确定的文件操作，并同 Git 快照对照。支持 `Remove-Item -LiteralPath`、`Move-Item -LiteralPath … -Destination …`、`git rm --` 和 `git mv --`，一次一组源/目标文件。用绝对路径或显式指定工作目录。移动两端都要在授权范围内。脚本、通配符、命令失败、截断、原文件仍在或目标缺失均不能作为归属证明。
- `check-acceptance --slice <编号>` 只读重放当前切片，支持暂停状态。`review.digest` 是本次快照，`required`、`deleted`、`dependencies`、`requireFinal` 在 `review` 下。`issues` 列出缺项，`missingWrites`、`missingReview`、`missingFinal` 标出缺证文件。缺证返回非零；快照变化先重新交回。预检通过不改变蓝图，正式验收重新核验。
- 独立成员用 `read_file` 读全文件。删除文件在工程根逐个执行 `git diff --no-ext-diff --no-textconv --no-renames HEAD -- 相对路径` 获取完整补丁。任务查询只认 `manage_task` 的 `status`。审查员不运行构建、测试、脚本或其他命令。主规划在当前快照上核实 `verifyCmd`。仅允许按下述已批准的隔离约定复用完整回执。
- `read_file` 的 `Partial read` 回执按同一成员、文件、行区间与 UTF-8 字节偏移核实，续读使用宿主提示的 `ByteOffset`，不能把字符数当字节数。行区间和字节必须连续、内容与当前文件一致。删除差异被宿主截断时，签发前由同一审查员完整读取该步骤的 `output.txt`，可分段。仅在原命令成功、预览与步骤原件一致、读回完整且与仓库删除差异相符时计入审查。复核上述 `HEAD` 补丁时，以快照绑定的冻结提交为基线，不随暂存或提交移动；同名文件重新出现、基线无效或补丁不符均不采信。未指定 `HEAD` 的差异仍只对照索引。审查员的补丁读回不能代替主规划机检。
- 原快照可直接重跑预检，历史回执按同一标准重核。`review.initialVerified=true` 表示已核实独立复核，若只缺终审则不重派初审。缺件或内容不一致时按提示核对文件、字节区间或命令步骤，不采信晚于签发的补读。
- 如果旧通过结论因工具越界或无读回而不被采信，原快照不变时由之后新建的独立成员重新完整审查；同版明确失败不能靠换人覆盖。要求终审时，在初审清零后另建 `final-N` 完整核对。补证后再执行 `advance --slice <编号> --status accepted`。

## 契约、辅助文件与机检修订

- 只将本片写范围的实际变更归给本片，阶段内合流按阶段写范围核验。其他切片生产的契约和只读输入参与指纹、版本与依赖检查，不计入本片写入和重复必读清单。上游仍须有有效的独立验收凭据；变更、失效或凭据缺失不能沿用。
- 仓外临时文件没有全局豁免。仅识别系统临时目录下直接创建、原成员成功运行且完成清理的受限 Python 辅助脚本（目录只读扫描，或逐项处理固定文件清单）。可能写入的目标仍须在授权范围和实际变更内，每个目标还需独立编辑或移动回执。动态目标、普通仓外文件和缺少清理记录的脚本不能获得豁免。天工不运行成员脚本。
## 分级验证与同候选复用

日常执行 `node <入口> test-plan --compact`，默认读取稳定 Git 差异。拟改路径可用 `--paths` 传逗号列表或 JSON 数组。可加 `--file` 指定工作区内的文件用时 JSON 数组（如 `[{"file":"test/orders.test.js","durationMs":842}]`）或天工开发测试成功画像；只影响排序与分级，首轮预留 5 秒启动与构建。静态分析支持 Node 本地依赖和 .NET 项目引用、命名空间等线索，不加载项目代码。无映射、删除、共享配置等按完整回归处理；`incomplete` 表示扫描不全，须以项目原生入口枚举。L0 静态检查目标 5 秒，L1 日常首轮含启动构建目标 30 秒，L2 模块集成目标 120 秒，L3 合流回归目标 300 秒，L4 完整回归目标 600 秒，L5 大数据、性能、迁移、灾备按专项预算。目标不是强制中止线。`firstRound` 是候选，`requiredLater` 是剩余受影响项，L4 包含专项，不重复累加。新增纯逻辑测试不依赖数据库或真实服务，混合套件按重测试处理，拆分须在所属项目完成。

`test-report --file <相对路径>` 只查工作区内不超过 8 MiB 的普通文件（TRX、JUnit XML、Node JSON/逐行事件、控制台统计），报告失败、无终态、未运行、跳过等不计完整通过。`status` 中 `schedule.tests` 从本工程宿主回执重建同命令次数、最近耗时及后台任务；超过 120 秒无新日志先查进度，不等于判死。命令开始与结束之间包含环境准备，不能从耗时推断数据库初始化或 CPU 各占多少。读取报告、命令退出码、工程师自检均不能代替正式验收。

新 v3 工程可选顶层字段，指定与切片 `verifyCmd` 完全相同的入口，须由用户核实后批准。例如：

```json
{"verification":[{"command":"npm test","level":"L2","isolated":true,"expectedTests":42,"reads":["src/**","test/**","package.json"],"resources":["build:dist"],"environmentFiles":["package-lock.json"]}]}
```

- 仅声明无外部可变状态、同一命令固定覆盖、可重复的 L1–L4 本地测试。明确绝对根目录 `Cwd`，输出可核验的完整测试统计，实跑数与 `expectedTests` 一致。`reads` 列全依赖，`resources` 声明互斥资源；`environmentFiles` 列出额外的非敏感普通文件（总上限 4 MiB），不得填写连接串或密钥。无法固定工具链、外部数据库、忽略目录依赖或测试选择时不申请复用。未声明的入口仍须按原候选时序执行。
- 后台有占用时，调度仅推荐互不冲突的写入或只读工作。验收按相同批准定义、工程、工作树完整 Git 摘要、环境摘要、命令与计数重放已验收切片的原始主规划回执。未取证的前棒、缺失原件、更新的失败/在途尝试或覆盖不足都不得复用。环境或工作树变化导致候选失效时重建检查点；不以旧摘要放行。该保守策略可能因无关改动要求重跑。
- 先用 `check-acceptance` 预检，返回 `reusedFrom`（切片）或 `reused`（阶段）再免重跑。不推断不同命令的包含关系。若本地隔离业务报告与回归共用同一批准入口，必须同时输出完整测试统计及报告摘要；所有业务断言、签认、独立审查仍单独核验。生产、交互、恢复验收不复用。不得把一个内部又启动全套的包装脚本当成相同命令。

## 阶段验证与批量回执

阶段审查快照建立后，由主规划核对该阶段所有切片的 `verifyCmd`、`land.regressionCmd` 和当前范围内的 `requirements[].command`。除了预检确认可复用的回执，其余都要在快照后执行。按批准原文去重，不替换路径、引号或参数；全仓差异检查不能替代逐片指定文件检查。阶段验证缺证时，按提示中的切片编号、阶段回归、缺失原因和原命令补跑，再执行 `check-acceptance --phase <编号> --scope local`。

业务验收需要明确的工作区绝对根目录。若原生 `run_command` 不支持 `Cwd`，使用 `fast_run_checks`，例如：

```json
{"cwd":"D:/example/repo","outputMode":"full","commands":[{"name":"readback","command":"node verify.mjs"}]}
```

每项名称唯一，子项 `cwd` 优先于批次目录。只并行互不依赖、无资源冲突的命令。文本回执保留逐项 `[PASS]` 标题、`$ 命令原文` 和完整输出；结构化回执提供对应命令、成功状态、零退出码和子项输出。每份报告的摘要只从对应命令的输出提取，整批成功、缺项、跳过、截断或同项多重标记都不能替代报告。报告变化后按批准原文重新执行，不能用另一条命令覆盖报告后沿用旧摘要。

## 待审切片核对

- 主规划在快照后执行真实验证。输出过长时由原主规划读完该步骤的 `output.txt`，核对本机原件、预览和完整读回。仍检查退出码、跳过、目录、时序、最新尝试及业务报告，不能用截断预览或旧成功覆盖失败。
- Git 状态和差异查询（包括 `git -C`）、空成功、只列用例等不算机检。旧图已经验收的切片保留原始凭据，不替代阶段回归。未验收切片的查询命令须修订，不能直接放行。

在当前持租约根会话执行 `status --compact` 查需要修订的切片。全部交回、无在途任务和资源锁时暂停，单独用 `revise --dry-run --file <修订文件>` 预演；示例如下，替换为工程中已存在且可执行的验证入口，不混入依赖或写范围调整。

```json
{"base":"当前批准指纹","reason":"把查询替换为模块验证","changes":[{"sliceId":"S1","verifyCmd":"npm test"}]}
```

变更只适用于未开工、已交回待审且尚未进入阶段验收的无效机检。将全部差异和摘要展示给用户。在当前根会话单独输入“批准调度修订 完整摘要”后，按同一文件去掉 `--dry-run` 应用。工程仍暂停；`resume` 后对已交回的目标重新执行 `advance --slice <编号> --status in_review` 建立新快照，再执行独立复核、终审及机检。不要重新派实施成员或手改蓝图。

## 原始验收要求

`acceptanceCriteria` 保留原始锚点，`acceptanceVersion: 1` 和 `requirements` 一并进入批准指纹。每个零基锚点至少一项；多份证据拆成多个编号，不能只填总通过数。一份报告可由多个要求按用例索引共用。`dependsOn` 可选，引用同阶段同范围要求编号；跨阶段依赖仍走依赖图。没有额外文字锚点时仍执行切片机检、独立审查、阶段回归与终审门槛。不要为了省事删掉已有验收要求。

以下为已有 P1/S1 工程的顶层字段示例，不是完整蓝图：

```json
{
  "version": 3,
  "kind": "engineering",
  "orchestration": "subagent",
  "reviewScope": "final_only",
  "acceptanceVersion": 1,
  "acceptanceCriteria": ["读取业务对象与写入内容一致"],
  "requirements": [{
    "id":"R1", "criterionIndex":0, "source":"验收规范 §1", "phaseId":"P1", "sliceId":"S1",
    "scope":"local", "kind":"test", "command":"node verify.mjs", "environment":"isolated",
    "reportPath":"reports/readback.json", "cases":[{"id":"T1", "assertions":["readback"]}], "requiresSignoff":false
  }]
}
```

## 隔离演示

在独立临时工作区将以下脚本保存为 `verify.mjs`，将 `reports/` 加入该隔离工程的忽略清单，避免报告本身改变候选。阶段审查检查点建立后，主规划按上文「阶段验证与批量回执」显式指定工作区绝对根目录，执行 `node verify.mjs`。脚本只验证一份临时对象读回，不代表完整备份恢复。

```js
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const startedAt = Date.now();
mkdirSync('reports', { recursive: true });
const expected = { id: 'order-7', count: 2 };
writeFileSync('reports/object.json', JSON.stringify(expected));
const actual = JSON.parse(readFileSync('reports/object.json', 'utf8'));
const status = actual.id === expected.id && actual.count === expected.count ? 'passed' : 'failed';
const bytes = Buffer.from(JSON.stringify({ version: 1, scope: 'local', kind: 'test', environment: 'isolated', startedAt, completedAt: Date.now(), cases: [{ id: 'T1', status, assertions: [{ id: 'readback', status }] }] }));
writeFileSync('reports/readback.json', bytes);
console.log('TG-ACCEPTANCE-V1 ' + createHash('sha256').update(bytes).digest('hex'));
if (status !== 'passed') process.exitCode = 1;
```

阶段 `verify`、`land` 以及最终交付都核对本地范围。在项目工作区运行以下命令可单独查询；`<入口>` 指插件目录的 `dist/blueprint-cli.mjs`。返回阶段候选摘要、逐项缺口及可用的报告摘要。查询不会启动项目测试，不会推进阶段。

```powershell
node "<入口>" check-acceptance --phase P1 --scope local
```

## 采信边界

- 项目测试负责业务语义，天工核对批准入口、宿主命令、候选窗口、工作区、环境、时序、原始字节 SHA-256、用例和断言。报告必须由可信的项目验证程序产生；哈希只能证明内容一致，不能判断程序是否诚实。最近一次失败、缺回执或跳过不能借旧成功放行。
- 报告用 UTF-8 JSON，单份不超过 1 MiB，每次合计 16 MiB，路径为工作区内普通相对文件，禁链接。摘要在命令输出中独占一行，只出现一次。起止为 Unix 毫秒，须在宿主回执区间内（结束秒被截断时允许该秒内误差）。原始日志、凭据、截图、真实客户信息不进入蓝图和发布包。
- 仅在报告顶层可附说明性 `summary`，仅在 `cases[].assertions[]` 内可附说明性 `detail`，例如统计对象、路由映射、数组或简短文字。上述附加说明与整份报告一起参与字节摘要、大小、重复键、数值精度和凭据检查，但不作为通过、授权或签认依据，也不写入蓝图。用例本身只允许 `id`、`status`、`disposition`、`assertions`。
- 顶层 `flows` 属于**正式门禁裁决字段**（参与通过/失败判定，不是说明性附加字段）：若所属阶段声明了非 `N/A` 的 `stages.verify.flows`（每项含 `id`、`role`、`kind: "read" | "mutation" | "negative"`、`steps`、`persistCheck`、`note`），则对应本地验收报告必须包含 `flows: [{ id, role, kind, status, persistVerified }]` 覆盖全部匹配用例的业务流，其 `status` 与 `cases[].status` 共同取最差结果决定验收状态，且 `kind === "mutation"` 并声明 `persistCheck: true` 通过时必须 `persistVerified === true`（未传 `persistCheck` 时亦严禁显式为 `false`）。预检会指出结构错误的位置和原因，不回显报告值；未改原件可直接复查，改动原件须按批准命令重新生成回执。
- 原始状态 `passed/failed/skipped/missing_sample/blocked/not_run/not_applicable`。用例可带 `disposition: "missing_sample"` 或 `"blocked"`，不可覆盖原始失败。结果中 `rawStatus/status/disposition/evidence` 分别表示原始结论、核验结论、处置、报告引用及用例索引。缺样本、未核实、待签认均不可标通过。
- `kind: interaction` 报告另含 `interaction: {role,entry,action,request}` 标识；视觉复核仍独立进行。`kind: recovery` 报告另含 `recovery: {sourceId,targetId,backupId,watermark}`，源目标必须不同，要求内断言须覆盖 `restore/readback/reconcile/switch/failback`。单表重放和预检不能代替完整恢复。
- `requiresSignoff: true` 时，用户在当前工程根会话中单独发送 `验收签认 R1 <候选摘要> <报告摘要>`。摘要均为完整小写 SHA-256；签认须晚于对应命令，必须是独立的宿主用户输入，模型转述、引文和项目报告不算。该机制确认的是宿主用户意愿，不是企业实名电子签章。
- `scope: production` 要求与报告同填脱敏 `target`；用 `--scope production` 单独核对。仅在另外获准执行的前提下，用户在根会话单独发送 `生产验收授权 <要求编号> <候选摘要> <目标标识> <窗口开始ISO时间> <窗口结束ISO时间>`，时间包含时区。授权须先于执行且覆盖执行区间。天工只核对验收记录，不代替生产审批，不触发生产命令。本地通过不代表生产授权。

## 接班、主动调度与受控拆分

工程的 `charterFiles` 是资料目录。可在初始化时补充 `readingPlan`，一起进入批准指纹：

```json
{"charterFiles":["总纲.md","设计.md"],"readingPlan":[{"file":"总纲.md","required":true},{"file":"设计.md","targets":["P2","S3"],"section":"§4"}]}
```

全文项不设章节或目标，按需项引用已有阶段或切片。宿主规范、项目规则与用户指定全文始终优先。首屏由审批版本、工作集、待修待审和阶段证据生成；只列重点，原始验收锚点不裁。主规划按当前目标核实断点、接口和证据，未变部分可复用，索引不全或版本变化回查原文。开局同范围重复读取或达到预防水位时可收到一次提示，不拦截正常分页。必读无法容纳时明确报告冲突，不循环空交接。

`status` 的 `schedule.ready` 仅表示逐个就绪；`batch` 是按依赖优先级、写写/读写、负责人和独占资源筛出的同批编号，最多推荐六路，不代表授权或保证全局最优。`deferred` 给出同批暂缓原因；`blocked` 列真实前置和解锁条件。主会话按新事实补位，宿主仍在实际派工时原子核实。`suggestions` 包括仅受阶段落地约束的准备工作（`phase_wall`）和单片内部可独立验证的写点子集（`slice_split`）。后者优先寻找验收命令明确引用的部分写点，再核对输入或契约与路径的对应关系；仅凭路径不能证明独立性。`revision` 仅为修订草案，`needs` 标明待补的批准指纹或验证命令，不自动改图。

修订示例：B 原写点含下列模板和其他合流文件，设计输入已独立确认。用当前 `approvalHash` 替换 base，在工程根执行 `revise --dry-run --file <修订文件>`。仅预演不写入。展示全部差异，用户在当前工程根会话单独发送“批准调度修订 完整摘要”后，使用同一份文件去掉 `--dry-run`。过期、异根、改动后的摘要均不可复用。

```json
{"base":"当前批准指纹","reason":"模板只依赖已冻结的设计输入","changes":[{"sliceId":"B","split":{"id":"Prep","owner":"worker-prep","title":"部署准备","inputs":["spec/deploy.md"],"writeScopes":["deploy/template.yml"],"requires":[],"dependsOn":[],"verifyCmd":"node check-template.mjs"}}]}
```

变更项可用 `requires`、`dependsOn` 显式替换目标依赖，未声明的切片依赖不变。阶段级 landed 若从目标移除，原约束转到其他非冻结切片；阶段已有施工记录时不能下沉。拆分不扩写权，保留独占资源，原片自动等待新片并负责合流；不更改验收要求。修订理由、目标与前后指纹随蓝图移交。

`schedule.report` 为当前蓝图记录的证据摘要，执行板、面板和主会话复用同一判定。已交回包含待复核，不是验收通过；交付前须重验当前候选。生产授权仍单列。`schedule.metrics` 与面板只读工程采样：首派上下文、明确用户纠偏按本轮计；无进展轮数比较已退场换脑时的客观工作集；可并行等待按连续观察到同组可并派任务的短采样区间计一次，不乘并发数，暂停、长间隔和不可派任务不计；重复审查按同一候选新增的审查人集合计。缺证显示暂无数据，不作为通过条件或成本承诺。

## 自适应调度、恢复和工程经验

- **自动定档**：新 v3 工程的切片省略 `tier` 或填 `auto` 时，初始化在批准前确定实际 L1/L2，写入档位、原因及批准指纹。生产或恢复验收、共享契约冻结、多前置合流、跨范围共享操作等优先 L1。常规片默认 L2；同类历史至少 5 个已验收样本、覆盖 2 个工程，且 L2 有至少 3 片、来自 2 个工程、返修占比至少一半时可升 L1；已有足够 L1 样本而返修不更低时不据此升级。显式档位、既有批准、独立审查和实际派工时的模型校验不被历史覆盖。这里的升档规则不是付费模型对照实验的结论。
- **动态并发**：`status` 的 `schedule.policy` 给出可补名额、原因、上下文预算与本批档位。默认每批最多建议 6 路；5 小时或周窗口距冻结线剩余不超过 10、5、2 个百分点时分别收紧到 4、2、1 路，到线服从原额度保护。只使用新鲜额度，个人密钥不套用订阅限额。距换脑线剩余不超过 25% 或 10% 时分别收至 3 或 1 路。到达预防水位后若恰有一路在途且同阶段仅剩一个就绪片，在额度和自动换脑门禁允许时只给该片留一个补位，不开其他阶段。最近三次有效交回中位耗时比前三次至少翻倍且增加至少一分钟、或过半（含一半）就绪任务有充足的高返修历史，最多 3 路。取最紧限制并扣除在途，收紧时派工在锁内复算，超量整批不预占；原只读审查与授权返修仍按各自门禁。相同依赖优先级可参考已确认耗时，先开长线。
- **上下文**：常规、受限、紧张、到达水位四档的可选索引最多为 8/4/2/1 条，合计最多 960/480/240/160 个字符，宿主与用户必读不受限。`schedule.reading` 返回必读、优先索引和暂缓数量。非必读源码先读 160 或 80 行是建议，不拦截 `read_file`，不篡改工具回执。主规划按缺口展开，成员收到本片与本阶段相关的章节定位，不能仅凭截断内容完成审查。
- **增量复核**：`status` 的 `schedule.review.items` 给出 `required`、`dependencies`、`reusable` 和复用依据。仅从已完整验收的原候选向第一次局部返修复用，检查作者隔离、旧独立成员实际读回、文件内容、输入、契约、环境和上下游快照。新成员必须按当前版本独立复核，双审仍需双审；原证明不完整、删除文件、依赖变化、二次返修、大波次或终审均回到完整路径。合流、实机与生产门槛不变。
- **异常恢复**：仅在已绑定当前根、非暂停及非交接状态自动核实。匹配请求号、姓名、唯一直属会话、项目和代际后，在锁内核对租约，每轮最多补一次 `confirmed`；不释放占用、不重派。连续三次同参失败、明确宿主报错、成员退役或重名冲突、相同外部阻塞持续观察 15 分钟会给出恢复动作；单纯静默或后台等待不是卡死。缺证时保留原状，独立任务继续。`status` 和面板只读，不代替自动核实。
- **反馈**：工程验收、失效、返修、放弃等事件刷新本工作区的结构化记录，按工程与切片去重，最多保留 90 天内最近 256 条。仅本地验收凭据和实际模型记录参与质量归因，未确认的耗时不补值。物理工作树隔离，验收工作区排除，旧安装缺排除名单时先等待离线采集。尊重学习开关，长期建议须经项目私有待审箱复核；不把路径、原始命令、对话或成员姓名带入学习记录。`schedule.experience` 提供达到样本门槛的摘要，实际收益仍需真实工程观测。

## 旧工程与自动换脑

先在原根会话执行 `migrate --dry-run` 查看差异。映射文件提供 `orchestration` 与 `requirements`，对应旧图原始锚点；旧验收命令如只有 `git status`，通过 `sliceCommands`（按切片编号）或 `regressionCommands`（按阶段编号）提供替换命令，变更后须重验，不能另填实施进度。使用 `migrate --dry-run --file <映射文件>` 复核，再去掉 `--dry-run` 执行，确认后 `approve`。旧图备份存放在本机插件数据目录的 `blueprint-backups/`，无需提交。历史已结束工程仅可预演；未知格式、错根或存在在途写入时不得覆盖原文件。无法还原原始作者、候选或回执的历史项保留为待核实，不凭手填状态放行。

有工程蓝图即默认支持自动换脑（停旧再启新）。全图无在途可写切片、无活跃业务 worker 且无蓝图写范围外脏改动时，原会话执行 `blueprint-cli.mjs yield` 释放租约并置蓝图为 `awaiting_fresh_session`；原会话彻底空闲后，Sidecar Supervisor 核验无残留业务子会话并通过 `HostSessionDriver` 拉起全新干净会话、原子写入新租约。低配额暂停与宿主崩溃不自动拉起，人工新会话可通过 `blueprint-cli.mjs claim` 接管。已释放租约的旧会话不能再次派工或修改交接成果；阶段终审尚未结束时留在蓝图由新会话接续，不要提前登记落地。
