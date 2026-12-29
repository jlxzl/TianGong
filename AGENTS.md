# 天工（TianGong）项目开发指南

本文件仅用于本源码仓库日常开发与发版；分发给最终用户的全局常驻规则位于 `rules/AGENTS.md`，修改时注意区分。目录拓扑与业务代码路由见 `.tiangong/project-map.md`，发版定级与测试细则按需查阅 `docs/dev-and-release-guide.md`。

## 开发、缓存与部署红线

- **源码与本机运行目录隔离**：本仓库为源码目录，Antigravity 实际加载 `~/.gemini/config/plugins/tiangong`。正式更新一律走发版与天工正常更新渠道；`npm run install:plugin` 仅限经确认的测试验证且不得覆盖任何缓存敏感项差异，严禁开发改完顺手覆盖。
- **缓存敏感分发项与必报义务**：三类改动会影响现存活跃会话的 Prompt Cache——`rules/AGENTS.md` 任意变动、`skills/*/SKILL.md` 的 frontmatter（`name` / `description`）变动或技能增删、`mcp_config.json` 或 MCP 对外工具清单变动；其余纯代码/UI/Hook/Sidecar/文档改动不影响缓存。**每次优化或功能实现完成后，汇报中必须明确说明是否触及上述缓存敏感项及是否影响现存会话缓存**。
- **勿因担忧缓存降级设计**：需要最高约束权重且抗压缩的核心长期行为协议应直写 `rules/AGENTS.md`，不得降级塞入 `SessionStart`（仅动态模型、开关态与运行态留 `SessionStart`）。
- **分发清单同步**：新增面向分发的文件时同步检查 `src/core/release-package.mjs`（`DEPLOY_FILES` 与路径白名单）、`scripts/install.ps1` 及 `scripts/install.sh`；本文件与 `docs/` 不参与分发。

## 构建、验证与发版入口

- **构建与打包**：`npm run build`（`esbuild` 输出零第三方运行时依赖的 `dist/*.mjs`）；多宿主构建 `npm run build:targets`；发版打包 `npm run build:release`。
- **分层测试（契约见 `docs/test-tiers.json`）**：日常首轮 `npm run test:first`（目标 30s）；快速回归 `npm run test:quick`；变更关联 `npm run test:related`（支持 `--list` 预览或指定路径）；T2 专项 `npm run test:t2`；阶段验收与发版全量 `npm run build && npm test`（同快照已过全量且仅改纯发版元数据时可复用回执，细则见 `docs/dev-and-release-guide.md`）。
- **实机入口验证**：改动实质代码、Hook、CLI 或 UI 适配后，开发期不覆盖本机运行目录；收尾前直调仓库对应 `dist/*.mjs` 入口，配独立临时 `PLUGIN_DATA`（核对真实状态时只读访问本地数据目录）走通主链路再清理。
- **发版原则**：收到发版指令后按 `docs/dev-and-release-guide.md` 自主评定 Patch（日常首选）/ Minor / Major 并直接完成版本同步（`package.json`、`plugin.json`、`CHANGELOG.md` 与源码回退版本常量）、构测、提交与打标推送，同时遵守 `.agents/rules/release-conventions.md`。

## 代码实现红线

- `src/core/`、`src/modules/`、`src/sidecar/` 保持零第三方运行时依赖（仅使用 Node.js 内置模块），全链路遵循 Fail-Open，不阻断宿主正常运行。
- `src/sidecar/overview-client.js`、`src/sidecar/sidebar-panel.js` 与 `src/sidecar/session-tabs.js` 严格禁止 `innerHTML` / `outerHTML` / `insertAdjacentHTML`，禁止 emoji，源码为 UTF-8 无 BOM；`overview-client.js` 样式类名统一以 `.tg-srv-` 开头。
- 单元测试必须复用 `test/helpers/isolate-tiangong-home.mjs` 并传入独立临时 `dataDir` / `PLUGIN_DATA`，严禁读写或污染本机真实插件数据目录。
