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
- **记忆演进与送达**：领域服务 `src/core/memory-service.mjs`（读写对账） -> 路由审批 `src/core/memory-routing.mjs` -> SQLite 索引 `src/core/evolution-store.mjs` -> 演进挖掘 `src/core/evolution-engine.mjs` -> Hook 投递 `src/modules/quota-guard/memory-delivery.mjs`。
- **配额缓存与目录**：额度采样 `src/core/quota-sampler.mjs` -> 配额存取 `src/core/quota-store.mjs` -> 缓存监控 `src/core/cache-monitor.mjs` -> 前缀指纹 `src/core/prefix-fingerprint.mjs` -> 模型目录 `src/core/model-catalog-cache.mjs`。
- **防中断与安全围栏**：Hook 总调度 `src/hooks/dispatch.mjs` -> 冷启动/低配额门禁 `src/modules/quota-guard/pre-invocation.mjs` -> 危险操作拦截 `src/modules/quota-guard/safety-fence.mjs` -> 命令守卫 `src/core/command-guard.mjs` -> 收尾兜底 `src/modules/quota-guard/stop.mjs`；L2 `docs/cross-host-hook-contracts.md`。
- **知识建档与同步**：建档与水位同步 `src/core/project-context-ops.mjs` -> 仓库契约 `src/core/repo-tiangong.mjs` -> 共享记忆同步 `src/core/repo-memory-sync.mjs` -> 资产体检 `src/core/asset-audit.mjs` -> L1/L2 加载 `src/core/personal-docs.mjs`。
- **编队洞察与工作流**：多代理家族聚合 `src/core/fleet-view.mjs` -> 单会话剖析 `src/core/session-detail.mjs` -> 大日志折叠 `src/core/session-fold-worker.mjs` -> 计划漂移 `src/modules/quota-guard/swarm-plan-drift.mjs` -> 工作流守卫 `src/modules/quota-guard/workflow-guard.mjs`。
- **开发服务器托管**：进程树守护 `src/modules/dev-servers/supervisor.mjs` -> 框架探测 `src/modules/dev-servers/detector.mjs` -> 双源配置 `src/modules/dev-servers/config.mjs` -> 端口顺延 `src/modules/dev-servers/ports.mjs` -> 环形日志 `src/modules/dev-servers/log-buffer.mjs`。
- **质量与工艺门禁**：增量审查 `src/modules/quota-guard/daily-review-guard.mjs` -> 实机验证 `src/modules/quota-guard/live-verification-guard.mjs` -> 测试护栏 `src/modules/quota-guard/test-craft-guard.mjs` -> 仓库卫生 `src/core/repo-hygiene-audit.mjs` -> 前端静态审计 `src/core/ui-static-audit.mjs`；L2 `docs/review-checklist.md`、`docs/test-tiers.json`。
- **Sidecar与UI桥接**：常驻主入口 `src/sidecar/main.mjs` -> 本地控制 API `src/sidecar/control-server.mjs` -> CDP 双向桥 `src/sidecar/cdp-bridge.mjs` -> 会话概览注入 `src/sidecar/overview-client.js` -> 侧栏挂载 `src/sidecar/sidebar-panel.js`（驱动 `src/ui/app.ts`）。
- **跨宿主轻量适配**：共享事件引擎 `src/portable/engine.mjs` -> 文件账本 `src/portable/ledger.mjs` -> 按需唤醒 `src/portable/on-demand-core.mjs` -> Claude 入口 `src/adapters/claude-desktop/hook-entry.mjs` -> Codex 入口 `src/adapters/codex-desktop/hook-entry.mjs`；L2 `docs/cross-host-hook-contracts.md`、`docs/dsh-adaptation/`。
- **热更新与发版打包**：静默热更新 `src/core/updater.mjs` -> 分发白名单 `src/core/release-package.mjs` -> 主构建 `scripts/build.mjs` -> 多宿主构建 `scripts/build-targets.mjs` -> 发版打包 `scripts/build-release.mjs`。
- **对标仓库追踪**：增量拉取 `src/modules/repo-watch/checker.mjs` -> 清单存储 `src/modules/repo-watch/store.mjs` -> CLI `src/cli/repo-watch-cli.mjs` -> 技能 `skills/repo-watch/SKILL.md`。
- **MCP与独立CLI**：MCP 服务端 `src/mcp/server.mjs` -> 知识运维 `src/cli/context-ops-cli.mjs` -> 演进运维 `src/cli/evolution-cli.mjs` -> 技能/UI/卫生审计 `src/cli/skill-audit-cli.mjs`、`src/cli/ui-audit-cli.mjs`、`src/cli/hygiene-audit-cli.mjs`。

### 规则未覆盖的工程边界与已实证红线
- **未在 `AGENTS.md` 展开的目录**：`assets/`（品牌图标）、`docs/`（L2 审查/跨宿主契约/DSH 蓝图/测试分层）、`rules/portable-core.md`（跨宿主核心规则）、`sidecars/native-bridge/`（Sidecar 启动清单与重启壳）、`src/cli/`、`src/portable/`、`src/adapters/`、`src/modules/repo-watch/`。
- **已实证跨层依赖边界**：`src/portable/` 与 `src/adapters/` 已核实对 `src/sidecar/`、`src/ui/`、`src/hooks/` 零反向依赖，仅单向复用 `src/core/` 与 `src/modules/quota-guard/`；`src/core/` 不依赖 `src/ui/`、`src/adapters/`、`src/hooks/`、`src/portable/`，但存在少量对 `src/sidecar/paths.mjs`（宿主用户数据目录解析）与 `src/modules/` 辅助函数的历史引用，改动时须留意双向影响。
- **短命钩子与长驻后台分离**：短命 Hook 进程只做轻读写与只读快照消费，长耗时采样、演进库写盘、后台调度与界面推送统一归口 `src/sidecar/main.mjs`；Hook 注入、参数改写与 MCP 输出统一经过凭据脱敏并容错降级。
<!-- tg:semantic-end -->
