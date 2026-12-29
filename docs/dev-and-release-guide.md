# 天工（TianGong）开发、测试与发版细则

本文件承接仓库根目录 `AGENTS.md` 下沉的细则与操作手册，作为 L2 项目文档按需检索；日常每轮必用的核心红线保留在 `AGENTS.md`，目录与业务代码路由见 `.tiangong/project-map.md`。

## 发版与版本号定级评估

每次准备发版前，先审视自上个标签以来的全部改动（`git log <上个tag>..HEAD`），综合当前版本累计演进与本次改动体量，评估应升级**修订号（Patch）**、**次版本号（Minor）**还是**主版本号（Major）**，严禁习惯性无脑递增次版本号：

- **修订号 Patch（`x.y.Z`）——日常默认首选**：适用于 Bug 修复、界面/状态机稳定性修正、规则或文案微调、边界加固、测试补齐与局部性能优化；只要未引入全新独立功能模块且无破坏性变更，一律优先升 Patch。
- **次版本号 Minor（`x.Y.0`）**：仅当引入完整的新增功能模块、重要新能力或面向用户的显著新特性（且保持向后兼容）时递增 Minor，并将 Patch 归零。
- **主版本号 Major（`X.0.0`）**：同步评估整体功能是否达到架构稳定里程碑，或本次改动是否包含不兼容的重大演进（如配置结构、协议或目录布局破坏性变更）。天工空闲静默热更新支持跨主版本号升级并在完成后自动弹出更新说明；若存在需人工介入的破坏性迁移步骤，应在 `CHANGELOG.md` 醒目写明并在发版汇报中同步说明。
- **自主评定并直接发版**：收到发版指令后，按上述三档口径自主评定版本号并直接更新 `package.json`、`plugin.json`、`CHANGELOG.md` 及代码中的回退版本常量（`FALLBACK_VERSION` / `DEFAULT_FALLBACK_VERSION` / `APP_VERSION`），完成构建、测试、提交与打标推送，无需发版前停下等待确认版本号；发版结果中说明所选版本号与判定依据即可。其余发版说明粒度、GitHub Release 正文抽取与脱敏硬约束见 `.agents/rules/release-conventions.md`。

## 开发与本地部署边界细则

- **源码与运行目录隔离**：本仓库是插件源码目录，Antigravity 实际加载的是本机插件运行目录（`~/.gemini/config/plugins/tiangong`）。仅在仓库内修改代码并运行 `npm run build` / `npm test` 不会影响本机其他活跃会话的 Prompt Cache。
- **缓存敏感分发项判定口径**：插件分发内容中，会直接进入 Antigravity System Prompt、导致现存热缓存老会话在下一轮重算前缀缓存的改动包括三类——`rules/AGENTS.md` 任意变动、`skills/*/SKILL.md` 的 frontmatter（`name` / `description`）变动或技能增删、`mcp_config.json` 或 MCP 对外工具清单变动；其余纯代码/UI/Hook/Sidecar/文档改动（如 `dist/hook-dispatch.mjs`、`dist/sidecar.mjs`、`sidecars/*`、仅改 `SKILL.md` 正文、`README.md`、`plugin.json`）不影响现存会话缓存。
- **设计优先级**：正式更新已有空闲热更新守卫避开活跃会话，不得为追求「零缓存敏感改动」而将需要最高约束权重且抗上下文压缩的核心长期行为协议降级塞入 `SessionStart`（核心长期协议应直写 `rules/AGENTS.md`，动态模型、开关态与运行时状态留在 `SessionStart`）。
- **本机更新与测试覆盖纪律**：所有面向本机的非测试性质更新统一走正式发版（GitHub Release）与天工正常更新渠道（空闲自动热更新或面板点击更新）；`npm run install:plugin` 仅限明确测试性质验证且经确认时使用，只要本地运行目录与工作区之间在上述三类缓存敏感项上存在差异，禁止执行测试性覆盖安装。
- **分发清单同步**：新增面向分发的文件时，须同步检查 `src/core/release-package.mjs`（`DEPLOY_FILES` 与路径白名单）、`scripts/install.ps1` 与 `scripts/install.sh`；仓库根目录 `AGENTS.md` 与 `docs/` 不参与插件打包分发。

## 分层测试、验收与实机验证

测试分层机器契约维护于 `docs/test-tiers.json`，所有测试入口均自动预载隔离底座 `test/helpers/isolate-tiangong-home.mjs`：

- **构建与打包**：`npm run build` 经 `esbuild` 输出自包含 `dist/*.mjs`（分发包零 `node_modules` 运行依赖）；跨宿主产物构建用 `npm run build:targets`；发版打包用 `npm run build:release`。
- **日常首轮（T0）**：`npm run test:first`，可追加 `-- src/core/number-format.mjs` 等变更路径。优先直接关联，按本机历史估算，含选测、构建和启动目标 30 秒；首轮不是验收，需按待补清单继续关联或全量。可用 `npm run test:profile` 查看最近耗时、趋势和慢项（运行记录存放在被忽略的 `.test-profile/`，不纳入分发）。
- **快速回归与关联验证（T1）**：
  - `npm run test:quick` 覆盖记忆、钩子、MCP 和界面等核心路径。
  - `npm run test:related` 默认读取相对 `HEAD` 的工作区变动和未跟踪文件，也可传路径覆盖（如 `npm run test:related -- src/core/number-format.mjs` 或单个单测 `npm run test:related -- test/policy-drift.test.mjs`），加 `--list` 可只预览不构不测。
  - 关联验证沿本地导入关系反查并补充产物和界面映射；无改动时跑快速回归；常规改动默认剥离离线回放与历史迁移等 T2 专项（直接改动对应脚本/迁移模块时照常命中），遇到全局配置变动、删除、无法解析或无映射文件时回退全量；动态加载可能无法完整推断。快速、关联与专项验证均会刷新 AG 产物。
- **专项验证（T2）**：`npm run test:t2` 集中执行离线回放与 v0.22.3 历史迁移回归专项。
- **阶段验收与发版全量**：实质代码、构建脚本或依赖变更须先 `npm run build` 再 `npm test`（全量纳入全部 `test/*.test.mjs` 及单独运行的全新环境计时批，Windows 默认采用低抖动并发甜点，可通过 `TIANGONG_TEST_WORKERS` 覆写）。若同快照下近期已通过全量 `npm test`（零代码改动），或仅修改 `CHANGELOG.md`、`package.json`、`plugin.json` 及代码回退版本常量等纯发版版本号元数据（依赖与业务零变动），发版时可直接复用该全量回执，仅补跑 `npm run build && npm run build:targets && npm run test:quick && npm run build:release` 及受影响版本一致性校验（如 `test/policy-drift.test.mjs`）。
- **实机入口验证（T3）**：修改实质业务代码、Hook、CLI 或 UI 适配并完成构建与单测后，开发阶段不执行 `npm run install:plugin` 覆盖本机运行目录，亦不得只停留在单测或临时次级脚手架；收尾前须直接调用仓库对应编译产物入口（如 `dist/hook-dispatch.mjs`、`dist/context-ops-cli.mjs`、`dist/verification-cli.mjs`、`dist/hygiene-audit-cli.mjs`），传入独立临时 `PLUGIN_DATA` 目录（需核对真实状态时只读访问本地数据目录）走通完整主链路后再清理临时目录；仅改文档或确无本机可运行入口时按降级验证规范披露风险。
