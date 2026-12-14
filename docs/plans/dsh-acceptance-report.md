# 天工 DSH 适配 · D5 总验收报告

> 最后更新：2026-12-14（第 24 轮）　目标版本：天工 0.25.5　宿主：DeepSeek Harness 0.3.0-rc.1
> 本报告只陈述可复跑的实测结果；未实测与做不到的项逐条列出，不做推测。

## 一、结论

目标分两段判定，本报告只陈述证据：

**M1「完整适配」——已达成。**
- 55 个应验场景全部有实现与证据；1 项（F04）按计划排除在 DSH 之外；
- 可执行检查全绿：全量测试 2464 通过 0 失败、交付复核 9/9、安装通道 8/8 + 版本门槛拒绝、跨端 17+46、并发 8/8、隐私性能 17/17、包外安装探针 exit 0、AG 构建与发布包回归通过；
- 与本轮目标原文逐项对应：D0 宿主能力实测（含包名安装通道与客户端模块表物化）、D1–D4 实现与测试、可独立安装的 DSH 插件包（分发包 + 逐文件 SHA256 + 安装/卸载/版本门槛实测）、与 AG 并存（AG 发布包 30 文件不受影响、跨端记忆双向传播）；
- 中文交付汇报即本报告与续跑记录。

**M2「D5 总验收最终通过」——待两项外部条件。**
剩余两项都属宿主限制或外部引擎缺失，不是实现缺口（见第五节）：Desktop profile 需先在真实应用里初始化一次；Sculta 3D 需本机安装引擎。两项均已给出可执行的补跑方式。

## 二、交付物

| 类型 | 位置 |
| --- | --- |
| DSH 插件包（源码） | `packages/dsh`（`index.js`、`cordis.patch.yml`、`dist/host.mjs`、`dist/client.js`、locale、DETAIL、icon） |
| DSH 分发包 | `release/dsh/tiangong-dsh-0.25.5/`（10 文件 + `manifest.json` 逐文件 SHA256） |
| 宿主实现 | `src/hosts/dsh/**`（53 个模块，含 12 个客户端面板模块） |
| 共享核心改造 | `src/core/host-facts*.mjs`、`resident-memory-ids.mjs`、`ls-loopback.mjs`、`evolution-store.mjs`（可选 `tiangongHome` 透传）等 |
| 测试 | `test/dsh-*.test.mjs`（36 个文件） |
| 验收脚本 | `scripts/dsh-{probe,bundle-probe,install-check,delivery-check,cross-host-check,cross-host-propagation,concurrency-check,privacy-perf-check,runtime-paths}.mjs` |
| 文档 | `docs/plans/dsh-adaptation-plan.md`、`dsh-coverage.md`、`dsh-host-api.md`、`dsh-port-map.md`、`dsh-continuation.md`、`dsh-desktop-checklist.md`、本报告 |

## 三、复跑命令与实测结果

| 命令 | 结果 |
| --- | --- |
| `npm test`（全量） | **2464 通过 / 0 失败**（约 97–123 s，2026-12-14 第 24 轮收尾+补修复跑） |
| `npm run build:dsh` | host.mjs 2518.5 KB、client.js 121.4 KB，产物无 `antigravity-db`/`CDP_PORT`/`language_server` |
| `npm run build:dsh:release` | 10 文件分发包 + `manifest.json` + `.sha256` |
| `npm run check:dsh`（交付复核） | **9/9**：版本一致、DSH 包无 flow-image/AG 规则、宿主产物无 Google 运行时引用、客户端按模块表登记、AG 发布包 30 文件含 flow-image、分发包完整、文档齐备、缓存声明、安装通道可复跑 |
| `node scripts/dsh-install-check.mjs --version-check --package release/dsh/tiangong-dsh-0.25.5` | **8/8** + 不兼容 `engines.dsh` 在安装阶段被拒（exit 1、`nothing was installed`） |
| `node scripts/dsh-cross-host-check.mjs` | **17/17**：DSH 写入经 AG 入口送达、AG 写入进 DSH 首轮、索引按端存放 |
| `node scripts/dsh-cross-host-propagation.mjs` | **46/46**：保存、送达、审批、修订、停用、撤销双向传播 + 单宿主主流程 |
| `node scripts/dsh-concurrency-check.mjs` | **8/8**：3 会话并发写 + AG 12 轮读，`integrity_check=ok`、每条只写一次 |
| `node scripts/dsh-privacy-perf-check.mjs` | **17/17**：四处落点脱敏、apply 冷启动中位约 15 ms、体积记录 |
| `node scripts/dsh-concurrency-check.mjs` | **8/8**：并发后 `integrity_check=ok`、每条记忆只写一次 |
| `node scripts/dsh-bundle-probe.mjs` | 13 个子系统装配成功，`configDumpExit=0`、`exit=0` |
| `node scripts/dsh-probe.mjs --patch …` | 真实会话跑通：9 个技能进目录、首轮送达与工具通道正常 |

**第 24 轮收尾+补修复跑（2026-12-14）**：上一轮剩余 4 条「必须修」与共享层只读盲审首轮 4 条 Major 已核实、修复并补回归测试（详见 [dsh-continuation.md](dsh-continuation.md) 四之二十四）；复核指出的显式 `tiangongHome` 剩余透传 Major 随后以「dataDir→共享根登记」统一修复（四之二十五），盲审复核回复 0 Critical / 0 Major / 0 Minor。最终按 `build-dsh` → `build-dsh-release` → `dsh-delivery-check`（9/9）→ `test.mjs`（2464 通过 0 失败，约 97–123 s）复跑全绿；另 `node scripts/build.mjs`（11 个 dist）与 `node scripts/build-release.mjs`（30 文件）通过。

## 四、排除项（3.2 已记录依据）

| 编号 | 内容 | 依据 |
| --- | --- | --- |
| F04 | Google 专属自付状态上报 | 依赖 AG 账号体系，DSH 无对应来源 |
| — | Google Flow 生图（AG 规则第 6 节） | 依赖 Google 登录与配额，整节排除 |
| — | AG 第三方模型池与 Gemini 固定配额（第 4 节） | 整节排除；余额按宿主账号服务，不可知时不拦截 |
| — | Antigravity 数据库、CDP、language_server、Sidecar | 构建门禁禁止进入 DSH 包，已实测 0 命中 |

## 五、未实测项与性质（逐条给出处理方式）

| 项目 | 性质 | 现状 | 处理建议 |
| --- | --- | --- | --- |
| Desktop profile 安装与热更新 | **宿主限制**，非实现缺口 | 宿主明确拒绝 CLI 操作该 profile（`profile "desktop" is managed exclusively by the Electron application`）；web/headless 的安装、卸载、版本门槛已实测 8/8 | 用户在应用内按 `dsh-desktop-checklist.md` 走三步 |
| Sculta 3D 几何校验与四视图 | **外部引擎缺失**，非实现缺口 | 入口探测、调用计划白名单、越界拒绝、输出解析、误触发反例已覆盖（5 条用例） | 安装 `sculta-3d` 后可补跑 |
| 会话三 Tab 与快捷键 | **宿主原生能力**，插件无替换接口 | 以会话右侧「记忆」「检索」分栏 + 输入区「记忆」按钮承载同等信息 | 无需处理 |
| 上下文矩形树图 / DNA / 差分 | 可选视图 | 列表、JSON 树、原文三视图已实现（20 条用例） | 属实未做 |
| 编队泳道 / 消息流 / 检视器 | 宿主未提供消息流字段 | 代理树、任务依赖、运行状态已实现；消息流字段缺失时面板明说「宿主未提供」 | 待宿主补字段 |
| 长时间并发压力 | 验证深度 | 3 会话 × 12 轮读取通过 | 可按需加档 |
| 显式 tiangongHome 的记忆台 / 演进部分入口 | 已在第 24 轮补修清零 | 新增 dataDir→共享根登记（`createRuntime` 在显式 tiangongHome 时登记、取消时注销）；memory-console-rpc、evolution-engine 与 DSH 调用经 resolveTiangongHomeForData 统一命中显式根；新增 2 条回归测试，盲审复核 0 Critical / 0 Major / 0 Minor | 已关闭 |

**没有再失败的构建、测试或验收脚本**：本轮所有可执行检查（全量测试 2464、交付复核 9/9、安装 8/8、跨端 17+46、并发 8/8、隐私 17/17、包外安装探针、客户端物化 19 条）均为通过状态。

## 六、缓存影响与回退

- **缓存影响**：本轮未改 `rules/AGENTS.md`、`skills/*/SKILL.md` 的 frontmatter、`mcp_config.json` 或 MCP 工具清单，**AG 侧 Prompt Cache 不受影响**；DSH 侧只换宿主 bundle，常驻分区未变。
- **回退方式**：`dsh plugin --profile <name> remove @tiangong/dsh` 即可卸载（安装通道脚本已验证卸载后组合与 profile 清单清理干净）；AG 侧发布包与运行目录未改动。
- **数据隔离**：DSH 数据结构与 AG 共用同一份 `~/.tiangong`（可用 `TIANGONG_HOME` 覆盖），送达索引各端各存一份；本轮未提交、未打标、未发布。

## 七、需要用户决定的两件事

1. 是否同意**用真实模型跑一轮语义提炼**（会消耗账号额度，约 1 轮）。
2. 是否同意**在桌面应用里手动验一次 Desktop profile 的安装与热更新**（需要在应用内操作，我无法在不触碰真实 profile 的前提下自动化）。

Sculta 一项若需要实测，请先在本机安装引擎（`npm i -g sculta-3d` 或确认 `npx -y sculta-3d` 可用），我再补跑。
