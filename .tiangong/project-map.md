# TianGong 项目宏观地图

<!-- tg:auto-start -->
## 自动事实区（由天工确定性脚本实时生成，勿手工维护易变清单）

- **项目**：TianGong（Node.js）
- **CodeGraph（L3）**：已索引（`.codegraph/codegraph.db`）

### 顶层目录拓扑

| 目录 | 主要类型 |
| :--- | :--- |
| `.tiangong/` | .json, .md |
| `assets/` | .svg |
| `docs/` | .md, .json |
| `rules/` | .md |
| `scripts/` | .mjs, .ps1, .md |
| `sidecars/` | .mjs, .json |
| `skills/` | .md |
| `src/` | .mjs, .ts, .js |
| `test/` | .mjs |

### 常用命令（从构建与测试清单直接解析）

- **build**：`npm run build`
- **build:targets**：`npm run build:targets`
- **build:release**：`npm run build:release`
- **test**：`npm run test`
- **test:first**：`npm run test:first`
- **test:quick**：`npm run test:quick`
- **test:related**：`npm run test:related`
- **test:profile**：`npm run test:profile`
- **test:t2**：`npm run test:t2`
- **install:plugin**：`npm run install:plugin`
- **tier:t2**：`npm run build && npm test`
- **tier:t3**：`node dist/hygiene-audit-cli.mjs --git-diff --workspace . --text`

### 规则与文档入口（L1/L2）

- `AGENTS.md`（规则/说明）
- `README.md`（规则/说明）
- `docs`（L2 节级索引，仓库共享）

<!-- tg:auto-end -->

<!-- tg:semantic-start -->
## 架构语义区

### 项目定位与主链路
- **天工（TianGong）**是面向 Antigravity 主宿主（并向 Claude / Codex 桌面端提供轻量适配）的 AI 工程协作与守护插件，涵盖记忆演进、额度缓存观测、质量安全门禁、编队协同与开发服务器托管。

### 业务能力路由
- **记忆演进与送达**：Hook 投递 `src/modules/quota-guard/memory-delivery.mjs`（情境/行为匹配送达） -> 领域服务 `src/core/memory-service.mjs`（读写对账与冲突治理） -> 路由审批 `src/core/memory-routing.mjs`（分级流转） -> 演进挖掘 `src/core/evolution-engine.mjs`（摩擦信号提炼） -> 持久化 `src/core/evolution-store.mjs`（SQLite 演进库）。
- **配额缓存与目录**：额度采样 `src/core/quota-sampler.mjs`（周期采样） -> 配额存储 `src/core/quota-store.mjs`（历史与状态存取） -> 缓存监控 `src/core/cache-monitor.mjs`（冷启动与命中评估） -> 前缀指纹 `src/core/prefix-fingerprint.mjs`（缓存抖动定位） -> 模型目录 `src/core/model-catalog-cache.mjs`（网关与模型快照）。
- **防中断与安全围栏**：Hook 总调度 `src/hooks/dispatch.mjs`（脱敏与容错分发） -> 调度前门禁 `src/modules/quota-guard/pre-invocation.mjs`（冷启动/低配额/派工守卫） -> 命令守卫 `src/modules/quota-guard/command-guard.mjs`（命令规则拦截与放行票据） -> 危险围栏 `src/modules/quota-guard/safety-fence.mjs`（破坏性操作拦截） -> 收尾兜底 `src/modules/quota-guard/stop.mjs`（停工核查）；L2 `docs/cross-host-hook-contracts.md`。
- **知识建档与体检**：CLI 入口 `src/cli/context-ops-cli.mjs`（建档/同步/体检调度） -> 建档同步 `src/core/project-context-ops.mjs`（地图生成、漂移检测与水位推进） -> 共享同步 `src/core/repo-memory-sync.mjs`（仓库记忆分片导入导出） -> 资产体检 `src/core/asset-audit.mjs`（6 桶硬筛、死链与 L1/L3 使用实况） -> 索引加载 `src/core/personal-docs.mjs`（L1/L2 与个人规则按需送达）。
- **会话洞察与编队**：三 Tab 覆层 `src/sidecar/session-tabs.js`（对话/上下文/编队入口） -> 增量账本 `src/core/context-ledger.mjs`（跨会话上下文与洞察总览） -> 编队聚合 `src/core/fleet-view.mjs`（多代理家族视图） -> 单会话剖析 `src/core/session-detail.mjs`（时间线与步骤解析） -> 计划守卫 `src/modules/quota-guard/swarm-plan-drift.mjs`（Swarm 计划漂移校验）。
- **开发服务器托管**：双源配置 `src/modules/dev-servers/config.mjs`（仓库/私有配置合并） -> 框架探测 `src/modules/dev-servers/detector.mjs`（脚本与端口识别） -> 进程守护 `src/modules/dev-servers/supervisor.mjs`（启停与进程树清理） -> 端口顺延 `src/modules/dev-servers/ports.mjs`（冲突探活） -> 环形日志 `src/modules/dev-servers/log-buffer.mjs`（内存缓冲）。
- **质量与工艺门禁**：增量审查 `src/modules/quota-guard/daily-review-guard.mjs`（阈值盲审拦截） -> 实机验证 `src/modules/quota-guard/live-verification-guard.mjs`（主链路验真门禁） -> 测试护栏 `src/modules/quota-guard/test-craft-guard.mjs`（分层建测约束） -> 仓库卫生 `src/core/repo-hygiene-audit.mjs`（凭据/路径/编码审计） -> 前端审计 `src/core/ui-static-audit.mjs`（静态交互检查）；L2 `docs/review-checklist.md`、`docs/test-tiers.json`、`docs/dev-and-release-guide.md`。
- **侧栏控台与注入**：常驻主入口 `src/sidecar/main.mjs`（后台调度与状态协调） -> 本地控制服务 `src/sidecar/control-server.mjs`（HTTP/RPC 接口） -> CDP 双向桥 `src/sidecar/cdp-bridge.mjs`（宿主页面注入通信） -> 概览注入 `src/sidecar/overview-client.js`（右侧开发服务与共享桥） -> 侧栏挂载 `src/sidecar/sidebar-panel.js`（驱动 `src/ui/app.ts` 主面板）。
- **跨宿主轻量适配**：Claude 入口 `src/adapters/claude-desktop/hook-entry.mjs`（钩子协议适配） -> Codex 入口 `src/adapters/codex-desktop/hook-entry.mjs`（事件适配） -> 共享引擎 `src/portable/engine.mjs`（跨宿主规则执行） -> 按需唤醒 `src/portable/on-demand-core.mjs`（低开销触发） -> 文件账本 `src/portable/ledger.mjs`（轻量会话状态）；L2 `docs/cross-host-hook-contracts.md`、`docs/dsh-adaptation/`。
- **热更新与发版打包**：静默热更新 `src/core/updater.mjs`（版本拉取与空闲覆写） -> 分发白名单 `src/core/release-package.mjs`（部署清单与校验） -> 主构建 `scripts/build.mjs`（esbuild 零依赖打包） -> 多宿主构建 `scripts/build-targets.mjs`（跨端产物合成） -> 发版打包 `scripts/build-release.mjs`（发布压缩包生成）；L2 `docs/dev-and-release-guide.md`。
- **对标仓库追踪**：CLI 入口 `src/cli/repo-watch-cli.mjs`（命令行调度） -> 技能规程 `skills/repo-watch/SKILL.md`（手动研判引导） -> 增量检查 `src/modules/repo-watch/checker.mjs`（远端提交拉取） -> 清单存储 `src/modules/repo-watch/store.mjs`（追踪台账与节点持久化）。
- **MCP与运维工具**：MCP 服务端 `src/mcp/server.mjs`（记忆与开发服工具暴露及后台兜底） -> 演进运维 `src/cli/evolution-cli.mjs`（记忆与摩擦库运维） -> 选测诊断 `src/cli/verification-cli.mjs`（分层选测与报告） -> 卫生审计 `src/cli/hygiene-audit-cli.mjs`（提交前静态检查） -> 仓库契约 `src/core/repo-tiangong.mjs`（共享策略与目录约定）。

### 规则未覆盖的工程边界与已实证红线
- **辅助与分发支撑目录**：`assets/`（品牌图标）、`docs/`（L2 开发发版细则/审查/跨宿主契约/DSH 蓝图/测试分层）、`rules/`（分发常驻规则 `AGENTS.md` 与跨宿主核心 `portable-core.md`）、`sidecars/native-bridge/`（Sidecar 启动清单与重启壳）、`.github/`（发布工作流）、`.agents/`（项目级发版与脱敏约定）。
- **已实证跨层依赖边界**：`src/portable/` 与 `src/adapters/` 已核实对 `src/sidecar/`、`src/ui/`、`src/hooks/` 零反向依赖，其中 `src/adapters/` 仅经 `src/portable/engine.mjs` 接入，`src/portable/` 单向复用 `src/core/` 与 `src/modules/quota-guard/`；`src/core/` 不依赖 `src/ui/`、`src/adapters/`、`src/hooks/`、`src/portable/`、`src/mcp/`、`src/cli/`，仅存在少量对 `src/sidecar/paths.mjs`（宿主用户数据目录解析）与 `src/modules/` 辅助函数的历史引用，改动时须留意双向影响。
- **短命钩子与长驻后台分离**：短命 Hook 进程只做轻读写与只读快照消费（`src/modules/quota-guard/` 零直连演进 SQLite 与采样器），长耗时采样、演进库写盘、后台调度与界面推送主归口 `src/sidecar/main.mjs`（后台更新、迁移与低频额度采样由 `src/mcp/server.mjs` 兜底）；Hook 注入、参数改写与 MCP 输出统一经过凭据脱敏并容错降级。
<!-- tg:semantic-end -->
