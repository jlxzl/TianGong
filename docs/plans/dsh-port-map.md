# 天工 DSH 移植映射表

对应[整体实施方案](dsh-adaptation-plan.md)与[功能与接口验收表](dsh-coverage.md)。基线天工 v0.25.5（`81da455`），本轮只读盘点 `src/`（173 个文件）与 `test/`（实测 197 个 `*.test.mjs`，验收表写 202，差 5 个待核对）。

本文只写施工映射：每个验收编号落在哪个文件与函数、复用哪个真实导出、接哪个 DSH 事件、剔除哪些 AG/Google 字段、用什么命令验收。凡源码未读到、或 DSH 侧未实测的，标「未核实」。

标注约定：
- `src/core/**`、`src/modules/**`、`src/sidecar/**` 保持零第三方运行时依赖（只用 node 内置）；`package.json` 的 `@modelcontextprotocol/sdk` 与 `zod` 只允许出现在 `src/mcp/`（AG 专用入口）。
- 「复用」列的每个函数名都来自实际读到的 `export`；未读通全文的只在括号里标「签名未逐行核实」。
- DSH 侧接口以本机 0.2.3 实测为准：`ctx.tools.register(ToolDefinition)`、`ctx.systemPrompt.section/context`、`ctx.skills.register`、`ctx.on('agent/pre-step')`（waterfall）、`ctx.on('agent/turn-stopping')`（serial）、`ctx.on('tools/pre-execute')`（waterfall）、`agent.inject/steer/followup`、`session/event` 持久事件。

DSH 侧的 API 事实（事件签名与时序、`ToolDefinition` 全字段与参数 DSL、Session 读取、Slots、`ctx.timer`/`ctx.jobs`/`ctx.schedule`、技能注册与 `dsh-skill-filesystem`）统一以[宿主 API 手册](dsh-host-api.md)为准；本文只引用其节号，不重复抄写。

## 1. 总体架构建议

### 1.1 目录与职责

| 位置 | 职责 | 判据 |
| --- | --- | --- |
| `src/core/` | 纯逻辑：路径与哈希、配置、原子写与锁、状态与去重键、事件与审计、记忆路由与文件、演进库与索引、蓝图与接力状态机、策略解析、脱敏、洞察聚合、FTS | 宿主信息一律显式入参；不读 `~/.gemini/**`；不 import `src/hosts/**` |
| `src/modules/quota-guard/` | 门禁判定：安全围栏、命令守卫、蓝图/接力门禁、日常审查、实机验证、记忆送达、按需注入、额度阈值 | 只做「输入事实 → 决策对象」，不做 IO 副作用以外的宿主交互 |
| `src/modules/dev-servers/` | 开发服务器：配置双源、框架探测、端口、进程树、环形日志、supervisor | 现场记录服务归属，供双端共存与 `stopOnHostExit` |
| `src/hosts/antigravity/` | 现有 AG 入口收拢：`hooks.json` 命令封装、`src/mcp/server.mjs`、`src/sidecar/*`、`src/core/antigravity-db.mjs`、CDP 与启动器、升级与分发 | 新增代码默认不放这里，只做「把 AG 字段转换到边界」 |
| `src/hosts/dsh/` | DSH Host 半：插件入口、宿主上下文、事件规范化、工具注册、提示词注入、守卫总线、技能注册、历史读取、用量与缓存、提炼驱动、后台职责 | 唯一允许依赖 DSH 包的层 |
| `packages/dsh/` | 独立插件包：`package.json`（`dsh.bundle.patch`）+ `cordis.patch.yml` + `locale/zh-CN` + `icon.svg` + `docs/DETAIL.md` | 构建产物不引用 `src/hosts/antigravity` |
| `src/ui/` | 视图数据整形与纯渲染（现有 `*.ts`）：不碰宿主 DOM、不碰 `innerHTML` | 由两端客户端各自挂载 |
| `src/hosts/dsh/client.js` | DSH 客户端半：slot 注册、设置页、会话面板 | 只调 Host 暴露的接口，不读文件系统 |
| `test/` | 共享契约 + 各宿主适配器 + 双端一致性 + e2e 回放 | 新增 `dsh-*.test.mjs`，沿用 `node:test` |

`src/hosts/dsh/` 现状与待补（前者来自本轮工作树实测，后者是本表要求新增）：

```
已存在  index.mjs          apply(ctx, config)；导出 name='tiangong-dsh'、inject=['tools','systemPrompt']
已存在  runtime.mjs        createRuntime(config, {version})：logger/settings/host/status
已存在  host-context.mjs   createDshHostContext / resolveDshDataDir / resolveSharedTiangongHome
已存在  events.mjs         createEventHub / registerHostEvents（agent/created、agent/status、session/event、tools/result 轻量计数）
已存在  prompt.mjs         registerPromptSections（常驻 section 'tiangong:dsh-resident'，order 9700）
已存在  tools/status.mjs   tiangong_status（ToolDefinition 写法样板）
待补    session-facts.mjs  会话层级与最新 generation（替代 antigravity-db 的读取）
待补    tools/memory.mjs   5 个 memory_* 工具（见第 4 节）
待补    tools/dev-servers.mjs  5 个 dev_server_* 工具
待补    guards/bus.mjs     守卫总线与三个时点（见第 5 节）
待补    skills.mjs         9 个技能注册（见第 6 节）
已存在  usage-cost.mjs     TokenUsage → 费用（价格快照缺失时标注未定价，不按 0 计）
已存在  cache-diagnostics.mjs  缓存命中与逐日突降（事实与推断分离）
已存在  evolution.mjs / evolution-gates.mjs  DSH 主动演进采集、幂等执行、排程与门槛
已存在  host-settings.mjs  宿主设置服务投影（白名单开关）
待补    insights/          C 组视图数据（复用 src/ui 与 core 聚合）
待补    evolve-driver.mjs  提炼回合驱动（替代 agentapi / language_server）
待补    background.mjs     7 项后台职责与生命周期
```

构建与探针：`scripts/build-dsh.mjs`（`npm run build:dsh`）已存在，产出 `packages/dsh/dist/host.mjs`；`scripts/dsh-probe.mjs`、`test/dsh-host.test.mjs`、`packages/dsh`（`package.json`/`cordis.patch.yml`/`index.js`/`locale`/`docs/DETAIL.md`）已存在，后续按第 3 节补齐。

### 1.2 宿主上下文契约（`host-context.mjs`）

| 字段 | 来源 | 说明 |
| --- | --- | --- |
| `hostId: 'dsh'` | 常量 `DSH_HOST_ID` | 送达、技能、规则、索引代数共用 |
| `versions.{plugin,dsh,node}` | `__TIANGONG_VERSION__`、宿主版本查询、`process.version` | 能力判定与诊断 |
| `profile` | `DSH_PROFILE` 环境变量（未设置时为空） | 多 profile 不混算 |
| `dshHome` / `dataDir` | `DSH_HOME`（缺省 `~/.dsh`）→ `<dshHome>/tiangong/plugin-data/<profile 或 default>`；可被 `TIANGONG_DSH_DATA` 覆盖 | 仅放宿主侧状态 |
| `tiangongHome` | `resolveTiangongHome({tiangongHome})` | `~/.tiangong` 共享库 |
| `workspaceRoot` / `workspaceHash` | 待补：`Session.header.cwd` → `normalizeWorkspaceRoot` → `workspaceHash` | 执行目录与共享项目身份分开 |
| `agent: Agent` / `session: Session` | 待补：事件回调参数 | 身份与 `session/event` 读取 |

### 1.3 调用方向

`DSH 事件（session/event、agent/pre-step、tools/*、agent/turn-stopping）` → `hosts/dsh/*` 规范化成事实对象 → `src/modules/**` 判定 → `hosts/dsh/*` 执行（inject/steer/deny/写库） → 证据（`appendEvent`、`appendPendingSignal`、`recordMemoryEvents`）。

### 1.4 禁止事项

1. DSH 适配层不得 import `src/sidecar/main.mjs`、`cdp-bridge.mjs`、`cdp-launcher.mjs`、`control-server.mjs`；不得起 AG Sidecar、不得监听 AG 端口。
2. 不得读 `~/.gemini/antigravity/**`、不得调用 `language_server` / `agentapi`、不得探测 Google 账号与 Gemini 密钥（`host-byok.mjs`、`host-privacy.mjs` 只在 AG 层）。
3. `src/core` 与 `src/modules` 不得新增 `import 'zod'` / `@modelcontextprotocol/sdk`；`src/mcp/server.mjs` 的 zod 定义不进 DSH 包。
4. 不得把 AG 默认值带到 DSH：`DELIVERY_HOST_ID='antigravity'`、`gemini-4-*` 角色模型、固定 5h/周阈值、`autoEnableCdp` 均按第 2.2 节参数化。
5. 事件回调内禁止同步全量扫描、长外部命令与无界历史构建（对齐 ACC 第 D1.2 条）。
6. 不得替宿主批准：`tools/pre-execute` 只能收紧，不能放宽宿主已有的 deny/ask。

## 2. 复用清单

### 2.1 可直接复用（不改签名，仅注入路径参数）

| 模块 | 导出与签名 | 副作用 |
| --- | --- | --- |
| `src/core/workspace-key.mjs` | `normalizeWorkspaceRoot(root, {collapseWorktree, requireExists})`、`workspaceHash(root, opts) → 16 hex`、`resolveGitMainWorktreeRoot`、`realpathWithNearestAncestor` | 只读文件系统 |
| `src/core/atomic-fs.mjs` | `readFileSyncWithRetry`、`appendFileSyncWithRetry`、`withFileLockSync(lockPath, fn, {timeoutMs, staleMs})`、`atomicWriteFileSync`、`isPidAlive` | 写盘 + 锁 |
| `src/core/state.mjs` | `hasStateKey`、`getStateKey`、`updateStateKey(key, updater, {dataDir, now})`、`markStateKey`、`loadState`、`getStatePath` | 写 `state/*.json` |
| `src/core/events.mjs` | `appendEvent(evt, {dataDir})`、`readEvents({dataDir, limit})`、`clearEvents`、`MAX_EVENTS` | 写 `events.jsonl` |
| `src/core/privacy-redact.mjs` | `redactCredentialText`、`redactCredentialsDeep(v) → {value,count,failed}`、`findCredentials`、`detectCredentialLabel` | 纯函数 |
| `src/core/untrusted-fence.mjs` | `neutralizeUntrustedFenceTags`、`wrapUntrustedContent` | 纯函数 |
| `src/core/cli-contract.mjs` | `sanitizeTerminalText`、`estimateTokens`、`normalizePositiveInt`、`classifyDevServerLogAlert` | 纯函数 |
| `src/core/checked-json.mjs` | `parseCheckedJson`、`checkJsonSource`、`requireCredentialFree` | 纯函数，抛错 |
| `src/core/path-glob.mjs` | `matchPathGlob`、`normalizeSlashes` | 纯函数 |
| `src/core/number-format.mjs` | `formatTokens`、`formatTokensCompact`、`getNumberFormatMode`、`setNumberFormatMode` | 读设置 |
| `src/core/text-file-encoding.mjs` | `decodeTextFile`、`encodeText`、`SUPPORTED_TEXT_ENCODINGS` | 纯函数 |
| `src/core/error-fingerprint.mjs` | `computeErrorFingerprint`、`classifyErrorCategory`、`normalizeErrorText` | 纯函数 |
| `src/core/memory-routing.mjs` | `routeMemorySaveInput`、`validateMemorySaveInput`、`validateMemoryPatch`、`normalizeSaveScope`、`normalizeProposalTriggers` | 纯函数（返回 `{ok,...}`） |
| `src/core/memory-service.mjs` | `saveMemory(input, ctx)`、`updateMemory`、`forgetMemory`、`getMemories`、`searchMemoryEntries`、`findSimilarMemories`、`applyMemoryPatch`、`reconcileMemoryFiles(ctx)` | 写记忆文件与 `evolution.db`；`ctx={dataDir,tiangongHome,actor,source,now,conversationId}` |
| `src/core/memory-delivery-format.mjs` | `renderSessionStartIndex(entries,{maxLines,tokenTarget,...})`、`renderSubSessionIndex`、`renderReminderBlock(entry,full,{trigger,maxChars})`、`compareForSessionStart`、`memoryReviewHint`、`matchCommandPattern`、`isLikelyMutatingCommand`、`buildCommandDenyReason`、`buildBehaviorDenyReason`、`subagentCanRunCommands` | 纯函数（`hostAllows` 见 2.2） |
| `src/core/evolution-store.mjs` | `openEvolutionDb`、`withEvolutionWriteTransaction(fn,{dataDir,...})`、`readMemoryIndex(workspaceHash,{dataDir})`、`rebuildMemoryIndex(workspaceHash,{dataDir,stackTags,now,onPublished})`、`rebuildAllMemoryIndexes`、`listProjectMemories`、`getProjectMemoryById`、`listInboxProposals`、`createInboxProposal`、`decideInboxProposal`、`recordMemoryHits`、`updateMemoryStatus`、`searchMemories`、`listMemoryEvents`、`recordMemoryEvents`、`insertFrictionSignals`、`mergePendingSignalsFile`、`readWorkspaceMeta`、`recordWorkspaceMeta`、`pruneEvolutionStore`、`applyExternalImportOps`、`getMemoryIndexPath` | 写 `evolution.db`（`node:sqlite`）；`openEvolutionDb` 可抛 `EVOLUTION_DB_DEFERRED` |
| `src/core/evolution-db-location.mjs` | `resolveEvolutionDbLocation`、`migrateLegacyEvolutionDb`、`withEvolutionDbMigrationLock`、`resetEvolutionDbLocationCache` | 迁移旧库 |
| `src/core/product-migration.mjs` | `runProductMigration({dataDir})`、`getProductMigrationStatus` | 幂等 + 跨进程锁 |
| `src/core/data-relocation.mjs` | `relocateTiangongData`、`backupLegacyEvolutionDb`、`hasLegacyDataToRelocate` | 迁移 + 备份 |
| `src/core/migration-status.mjs` | `readMigrationStatus`、`updateMigrationStatus`、`acknowledgeRepoMigration` | 读写状态 |
| `src/core/backup-integrity.mjs` | `inspectBackup`、`backupContents`、`verifyHostWal`、`requireIntegrity` | 只读校验 |
| `src/core/project-policy.mjs` | `resolveEffectiveSettings(settings, wsRoot, {dataDir, now})`、`resolveEffectivePolicy`、`getEffectivePolicyMeta`、`evaluateLightModeSuggestion`、`loadRepoPolicyConfig`、`savePrivatePolicyOverlay` | 读 `.tiangong/policy.json` |
| `src/core/rule-file.mjs` / `rule-patch.mjs` | `readRuleFile`、`resolveRuleFileTarget`、`previewRulePatch`、`approveRulePatch`、`undoRulePatch`、`cancelPendingRulePatch`、`processPendingRulePatches`、`applyPendingRulePatchNow` | 写规则与备份 |
| `src/core/resident-rules.mjs` | `collectResidentCorpus`、`resolveRuleReference`、`findResidentMemoryIds` | 纯函数 |
| `src/core/memory-health.mjs` | `evaluateMemoryHealth`、`runMemoryHealthAdjustment`、`applyMemoryHealthProposal` | 写库 |
| `src/core/memory-review.mjs` / `memory-review-actions.mjs` | `reviewMemories`、`approveReviewInTx`、`undoReviewInTx` | 写库 |
| `src/core/evolution-calibration.mjs` | `validateSettingCalibration`、`approveSettingCalibration`、`undoSettingCalibration`、`listSettingCalibrations` | 写设置 |
| `src/core/blueprint.mjs` | `initBlueprint`、`validateBlueprint`、`approveBlueprint`、`advanceBlueprintStage`、`checkWriteScopesConflict`、`scopesOverlap`、`findBlueprintSliceConflictsForAdd`、`getIncompleteBlueprintGates`、`renderExecutionBoardMarkdown`、`syncExecutionBoardFile`、`closeBlueprint`、`checkBlueprintWorkspaceScope`、`bindBlueprintConversation`、`getBlueprintBinding`、`resolveBlueprintPath`、`resolveWorkspaceHintFromPayload`、`getActiveBlueprintPhase` | 写 `swarm-blueprint.json` 与 `execution-board.md` |
| `src/core/relay.mjs` | `initRelayState`、`readRelayState`、`writeRelayState`、`updateRelayState`、`bindRelayConversation`、`getRelayBinding`、`resolveRelayStatePath`、`markRelayStageCompleted`、`evaluateRelayReadiness`、`buildRelayPrompt`、`stopRelayChain`、`inspectSwarmBusinessWorkers`（`countTranscriptCompactions` 依赖 AG 转录，见 2.3） | 写 `relay-state.json` |
| `src/core/plan-file.mjs` | `readPlanJson`、`withPlanFileLock`、`requirePlanTarget` | 读写 plan 文件 |
| `src/core/repo-tiangong.mjs` | `getRepoTiangongDir`、`getRepoTiangongPath`、`resolveReviewChecklistPath`、`resolveDesignSystemPath`、`isGitTracked`、`ensureRepoTiangongMigrated`、`checkRepoDirBoundary` | 写 `.tiangong/` |
| `src/core/repo-memory-sync.mjs` | `syncRepoSharedMemories`、`parseRepoMemoryFile`、`computeRepoMemoryContentHash` | 写库与文件 |
| `src/core/repo-hygiene-audit.mjs` | `collectGitChangedFiles(root,{stagedOnly})`、`auditWorkspaceHygiene(files,{workspaceRoot,hasRemote})`、`formatHygieneFindings`、`loadProjectHygieneConfig` | 只读 git |
| `src/core/ui-static-audit.mjs` | `auditFrontendSource`、`auditFrontendFiles`、`formatUiAuditFindings`、`UI_AUDIT_RULES` | 纯函数 |
| `src/core/command-guard*.mjs` / `guard-calibration.mjs` | `normalizeGuardPatterns`、`learnGuardPatterns`、`matchGuardPatterns`、`guardCommandHash`、`narrowCommandGuard`、`publishGuardPermit`、`revokeGuardPermit`、`hasGuardPermit`、`verifyGuardReplay` | 读写 permit |
| `src/core/secret-scan.mjs` / `secret-maintenance.mjs` | `scanDirectorySecrets`、`redactDirectorySecrets`、`requirePlainPath`、`checkDatabasePaths`、`scanAllSecrets`、`redactAllSecrets` | 读写文件 |
| `src/core/daily-review-stats.mjs` / `routing-stats.mjs` | `recordDailyReviewOutcome`、`readDailyReviewStats`、`recordLightweightRoute` | 写统计 |
| `src/core/reminder-engine.mjs` | `createReminderEngine`、`evaluateCacheIdleReminders`、`MIN_REMINDER_CTX_TOKENS` | 定时器 |
| `src/modules/dev-servers/*` | `loadWorkspaceServerConfigs(root, opts)`、`validateServerConfig(input, root)`、`upsertServerConfig`、`saveServerGroups`、`deleteServerConfig`、`detectWorkspaceServers`、`createServerSupervisor({dataDir,getSettings,onEvent,logThrottleMs,graceMs})`、`resolveDependencyOrder`、`createLogBuffer`、`findFreePort`、`isPortListening`、`findPortOwner`、`killPortOwner`、`buildSafeSpawnSpec`、`killProcessTree`、`inspectServerPayload`、`assertSafeServerInput` | 起停子进程、写 launch.json |
| `src/cli/blueprint-cli.mjs` / `relay-cli.mjs` / `hygiene-audit-cli.mjs` / `ui-audit-cli.mjs` | `runBlueprintCli`、`runRelayCli`、`runHygieneAuditCli`、`runUiAuditCli` | 命令行入口，DSH 以子进程调用 |

### 2.2 需参数化宿主信息（列出真实调用点）

| 现有实现 | 耦合点 | 参数化做法 | DSH 取值 |
| --- | --- | --- | --- |
| `src/core/evolution-contract.mjs:332` `DELIVERY_HOST_ID = 'antigravity'` | `memory-delivery.mjs:26,459`、`command-guard.mjs:7,47,60`、`evolution-attribution.mjs:40`、`memory-tier-change.mjs:125,146,178`、`memory-delivery-format.mjs:99,244,267` | 保留 `DELIVERY_HOST_ID` 供 AG 编译期兼容，新增 `resolveDeliveryHostId(ctx.hostId)`；所有调用点改为传参 | `'dsh'` |
| `src/core/settings.mjs:238-242` `getPluginDataDir` 默认 `~/.gemini/antigravity/plugin_data/tiangong` | `quota-store.mjs:55`、`friction-log.mjs:50`、`model-catalog-cache.mjs:77`、`mcp/server.mjs:582`、`hooks/dispatch.mjs:93` | 默认值下沉到 `hosts/antigravity`；核心只接受显式 `dataDir` | 由 `hosts/dsh` 注入 |
| `src/core/settings.mjs` `modules.devServers.autoEnableCdp` | `settings.mjs:151,545`、`sidecar/cdp-bridge.mjs` | DSH 侧不读该键；诊断改为「插件连接与能力」 | 忽略 |
| `src/core/tiangong-home.mjs:262-274` `buildDefaultTiangongConfig` 只含 `hosts.antigravity/claude` | 技能库、规则、导入开关 | `hosts` 增加 `dsh` 键；`mergeConfigDefaults` 会让旧 `config.json` 自动补齐，AG 端需忽略未知宿主 | `hosts.dsh.enabled` |
| `src/core/skill-library.mjs:58` `SKILL_HOST_IDS=['antigravity','claude']`、`:722` `resolveSkillHostRoot` | `setSkillHostEnabled`、`probeSkillHost`、`syncSkillLibrary`、`getSkillLibraryStatus` | 增加 `dsh` 与宿主目录注入 `resolveHostRoot(hostId)` | DSH 技能根目录（`customSkillDirs` 或程序化注册，见第 6 节） |
| `src/core/resident-rule-link.mjs:89` `getHostUserRulesPath`（`resolveHostConfigRoot()+AGENTS.md`）、`:175` `host:'antigravity'` | `getResidentRuleStatus`、`requestResidentRuleChange`、`processPendingResidentRuleChange` | 宿主规则路径与宿主标识注入 | DSH 常驻由 `ctx.systemPrompt.section` 承载，文件路径作为「托管原件」保留 |
| `src/core/prefix-fingerprint.mjs:142` `resolveHostConfigRoot` 默认 `~/.gemini/config`，`:677-694,1009` 扫描 AG `AGENTS.md`/`mcp_config.json`/`skills`/`plugins` | `scanPrefixFingerprintsOnce`、`listResidentRuleSources`、`discoverLocalToolSources`、`buildPluginContextTaxReport` | 抽出 `describePrefixSources(ctx)` 回调清单 | DSH：会话系统提示分段、工具清单、技能清单 |
| `src/core/quota-sampler.mjs`（`DEFAULT_LS_ADDRESS='localhost:5387'`、`fetchQuotaBucketsFromLs`、`parseQuotaSummaryResponse`、`resolveSafeLsOrigin`） | `mcp/server.mjs:1124` 启动、`quota-store` 事务 | DSH 不启动；改为 `budgetSource` 接口（远端余额或用户预算） | 不适用时返回 `unavailable` |
| `src/core/host-byok.mjs`、`host-privacy.mjs` | 探测 Gemini 自付密钥与 AG 隐藏邮箱 | 只在 AG 层调用 | 剔除 |
| `src/core/model-catalog-cache.mjs` | `extractModelCatalogFromJson`（AG 返回体）、AG 缓存路径 | DSH 目录来自 `provider` 模型列表与 `request/header.header.config` | 重新实现 |
| `src/core/models.mjs` | `MODEL_CATALOG`（`gemini-4-*`）、`estimateColdStartCostUsd`、`classifyLightweightModel` | DSH 只复用纯计算：`estimateUsageCostUsd`、`normalizeModelId`、`formatModelLabel`、`resolveEffectiveRate`、`getEffectiveCatalog` | 目录由 provider 生成 |
| `src/core/pricing-store.mjs:55-56` `OFFICIAL_PRICING_SOURCE`/`PARTNER_PRICING_SOURCE`（Google） | `refreshPricingCache`、`startPricingSync` | DSH 只留「可配置费率来源」，Google 两条来源不启用 | 用户配置或离线快照 |
| `src/core/evolution-scheduler.mjs`（`MODEL='gemini-4-neon-xhigh'`、LEASE/CURSOR/DAILY 键、`runEvolutionSchedule({dataDir,appDataDir,quotaSamplesPath,launch,reviewMemories,clock})`） | `launch` 已可注入；模型与闸门需替换 | `launch` 注入 DSH 提炼驱动；模型来自配置 | 见 H04 |
| `src/core/evolution-scheduler-gates.mjs` `idleGate`（读 AG `conversation_summaries.db`）、`quotaGate`（要求 `poolKey==='gemini'`） | `automaticGate(ctx, settings, now)` | 两个闸门改为注入 `idleProbe()` / `budgetProbe()`；`schedulerWorkspace` 保持 | DSH：会话空闲 + 用户预算 |
| `src/core/updater.mjs` `hasRunningConversations`（AG 库）判活跃 | `runUpdateCheck`、`runUpdateInstall`、`startBackgroundUpdater` | 注入 `isHostBusy()` | DSH：`ctx.agents.list()` |
| `src/core/relay.mjs` `executeRelayHandoff`（`ANTIGRAVITY_*` 环境变量与 LS 建会话） | 接力换棒 | 保留状态机与 `buildRelayPrompt`，换棒执行改为注入回调 | `ctx.agents.create` |
| `src/core/evolution-engine.mjs` `resolvePluginRootForEvolve`（`:3124`）、`x-antigravity-csrf-token`（`:3182`）、`triggerSemanticEvolveSession` | H05 | 只保留提案校验与写回；启动提炼会话改注入 | `ctx.agents.create` |
| `src/core/evolve-agent-api.mjs`、`evolve-workspace.mjs`（`callLanguageServer`、`toAgFolderUri`、`ensureEvolveProject`） | H05 建会话与规则写入 | 整体不进 DSH 包 | 剔除 |
| `src/modules/quota-guard/*` 内 9 处 `<插件目录>` 解析（`blueprint-guard.mjs:69,76,83`、`relay-guard.mjs:72`、`repo-hygiene-guard.mjs:70,83`、`on-demand-inject.mjs:260,270,280`、`daily-review-guard.mjs:93,100`） | 引用 `dist/*-cli.mjs` 与 `skills/*/SKILL.md` | 抽出 `resolvePluginAsset(relPath)` 回调 | DSH：包内绝对路径 |

### 2.3 必须留在 AG 层（DSH 不得 import）

`src/core/antigravity-db.mjs`（`getAntigravityRoot` 硬编码 `~/.gemini/antigravity`，被 20+ 模块引用，含 `getConversationHierarchy`、`getSwarmChildren`、`readLatestGeneration`、`readQuotaSamples`、`resolveSwarmTargetMember`、`isAutomationHookPayload`）、`src/sidecar/*`（`cdp-bridge`、`cdp-launcher`、`control-server`、`main`、`memory-console-rpc`、`relaunch-worker`、`paths`、`hub-origin`）、`src/mcp/server.mjs`（MCP SDK + zod）、`src/hooks/dispatch.mjs` 的 `runCli` 入口、`src/core/claude-source.mjs` 的宿主探测部分。

其中的**纯命名与纯标记函数**应上移到新文件 `src/core/host-facts.mjs` 供 DSH 复用（函数体为纯正则/纯判定，已确认不含 IO）：`BUILTIN_SUBAGENT_NAMES`、`READ_ONLY_OR_SANDBOX_SUBAGENTS`、`MONITOR_NAME_REGEX`、`NARRATOR_NAME_REGEX`、`REVIEW_WORKER_NAME_REGEX`、`isSwarmWorkerName`、`isReviewWorkerName`、`isSwarmSystemRoleName`、`hasAutomationTag`、`isAutomationSourceString`。

## 3. 逐编号映射表

列说明：落点＝建议文件与函数；复用＝现有导出；接入点＝DSH 事件或服务；剔除＝AG/Google 专属字段；证据＝验收命令；缺口＝未完成条件（「未核实」表示尚未实测）。

### 3.1 D1 共享核心与宿主适配

| 编号 | 落点 | 复用 | 接入点 | 剔除 | 证据 | 缺口 |
| --- | --- | --- | --- | --- | --- | --- |
| A01 | `hosts/dsh/index.mjs::apply(ctx, config)`（`name/inject/apply` 已存在，子系统装配 + `ctx.effect` 回收）；`packages/dsh/package.json`（`dsh.bundle.patch`）+ `cordis.patch.yml`；`npm run build:dsh` | `ensureTiangongHome`、`loadSettings`、`runProductMigration`、`createRuntime` | 插件 apply / 卸载；`cordis_inspect Runtime.getVersion` | Google 登录提示、`startQuotaSampler` 自动启动、AG Sidecar 依赖 | `node --test test/fresh-env-e2e.test.mjs test/v021-e2e-isolation.test.mjs test/dsh-host.test.mjs`；新增 `test/dsh-plugin-lifecycle.test.mjs` | 重复启停只挂载一次的实测未做 |
| A02 | `hosts/dsh/events.mjs`（已有轻量计数）+ 待补 `session-facts.mjs`、`guards/bus.mjs` | `appendEvent`、`appendPendingSignal`、`recordMemoryEvents`、`hasStateKey`/`markStateKey` | `session/event`（turn/step/tool/call/result/request）、`agent/pre-step`、`tools/pre-execute`/`execute`/`post-execute`/`result` | `invocationNum`、`executionNum`、`continuationActive`、`terminationReason`、`fullyIdle` | `node --test test/hooks.test.mjs test/dsh-host.test.mjs`；新增 `test/dsh-events.test.mjs` | `agent/pre-step` 返回 `{kind:'reject'}` 后是否仍落 `step/end`、`turn/end` 未核实 |
| A03 | `hosts/dsh/host-context.mjs::createDshHostContext`（已存在）+ 待补 `session-facts.mjs` 的层级解析 | `normalizeWorkspaceRoot`、`workspaceHash`、`resolveProjectMemoryDir`、`findProjectMemoryDir` | `agent/created`（`SessionHeader.cwd/parentSession/origin/agentPreset`） | `conversationId` 字段名、AG 项目 ID | `node --test test/tiangong-home.test.mjs test/repo-tiangong.test.mjs test/dsh-host.test.mjs` | 同名项目/嵌套目录/worktree 三例未实测；`workspaceRoot` 尚未进入 `createDshHostContext` |
| A04 | 新增 `core/memory-index-generation.mjs`（共享代数 + 待刷新范围）+ `hosts/dsh/memory-index-guard.mjs`（读前校验代数）；复用 `evolution-db-location` 的迁移锁 | `migrateLegacyEvolutionDb`、`withEvolutionDbMigrationLock`、`openEvolutionDb`、`withEvolutionWriteTransaction`、`readMemoryIndex`、`rebuildMemoryIndex`、`inspectBackup`、`readMigrationStatus` | `agent/pre-step` 首步与所有记忆读取前 | AG 专属证据不得升档（`memory-tier-change` 的 `hosts` 判定） | `node --test test/evolution-store.test.mjs test/legacy-db-relocation.test.mjs test/migration-boundaries.test.mjs` | 代数机制为新增设计，无既有实现，需自测「旧索引不送回已删内容」 |
| A05 | `packages/dsh/`、新增 `scripts/build-dsh.mjs`、新 `DEPLOY_FILES_DSH`/`REQUIRED_CORE_FILES_DSH` | `release-package.mjs` 的 `collectReleaseBundle`、`encodeReleaseBundle`、`applyBundleToPluginDir`（复用模式，清单分开） | 插件包安装/卸载 | AG `plugin.json` 的 `$schema`、`hooks.json`、`mcp_config.json` | `node --test test/mcp-and-bundle.test.mjs`；新增 `test/dsh-bundle.test.mjs` | 与 AG 清单共用 `DEPLOY_FILES` 时必须按宿主分表，否则会互相打包 |

### 3.2 D2 项目、记忆、规则与技能

| 编号 | 落点 | 复用 | 接入点 | 剔除 | 证据 | 缺口 |
| --- | --- | --- | --- | --- | --- | --- |
| B01 | `hosts/dsh/workspace-context.mjs` + `core/memory-routing.mjs` | `routeMemorySaveInput`、`validateMemorySaveInput`、`saveMemory`、`getRepoTiangongPath`、`resolveProjectMemoryDir` | `agent/created` 取 `cwd`；工具入参 `workspaceRoot` | 记忆 `hosts:['antigravity']` 默认 | `node --test test/memory-model.test.mjs test/memory-intent-routing.test.mjs` | 换宿主读同一项目执行板与已确认知识未测 |
| B02 | `hosts/dsh/tools/memory-tools.mjs`；格式化抽到新 `core/memory-tool-format.mjs` | `saveMemory`/`updateMemory`/`forgetMemory`/`getMemories`/`searchMemoryEntries`；`formatMemorySaveResult`/`formatMemoryGetResult`/`formatMemorySearchResult`（现于 `src/mcp/server.mjs:376,398,420`，需移出） | `ctx.tools.register` ×5 | MCP `registerTool` 的 `content/structuredContent` 包装、`MEMORY_TOOLS_DISABLED_MESSAGE` 文案主体保留 | `node --test test/memory-console.test.mjs test/memory-revision-boundaries.test.mjs` | 五类记忆逐项实调未做 |
| B03 | `hosts/dsh/memory-fallback.mjs` | `detectMemoryIntent`、`classifyIntentWrites`、`buildIntentProposal`、`buildCorrectionProposal`、`memoryWriteReceipt`、`intentTurnKey`；`isMemoryWriteToolName` 需参数化工具名集合 | `agent/turn-stopping`（本轮无 `memory_*` 调用时只出一次） | AG 工具名白名单写死 | `node --test test/memory-intent-routing.test.mjs test/memory-delivery-guards.test.mjs` | 子会话继承不重复的去重键未定 |
| B04 | `hosts/dsh/prompt.mjs`（`ctx.systemPrompt.section`/`context`）+ `events/tool-facts.mjs` | `computeSessionStartDelivery`、`renderSessionStartIndex`、`renderSubSessionIndex`、`renderReminderBlock`、`selectSubSessionEntries`、`hostAllows`、`matchCommandPattern`、`isLikelyMutatingCommand`、`buildBehaviorDenyReason` | 首轮 `agent/pre-step`（turn 起点）与逐步 `systemPrompt.context` | `payload.invocationNum === 0` 判据；`isSubagent` 由 AG 层级推断 | `node --test test/memory-delivery.test.mjs test/memory-delivery-ledger.test.mjs` | 压缩后重入与常驻去重未实测 |
| B05 | `hosts/dsh/rpc/memory-console.mjs` | `createMemoryConsoleRpc`、`MEMORY_CONSOLE_RPC_METHODS`（`src/sidecar/memory-console-rpc.mjs`，需去 sidecar 依赖）、`listProjectMemories`、`getProjectMemoryById`、`listMemoryRevisions`、`rollbackMemoryRevision`、`updateMemoryStatus`、`discardMemoryFileEdit` | 客户端面板经插件 RPC（DSH 侧通道未核实） | CDP `panel.*` 传输 | `node --test test/memory-console.test.mjs` | 面板 RPC 通道在 DSH 的形态未核实 |
| B06 | `hosts/dsh/rpc/inbox.mjs` | `listInboxProposals`、`decideInboxProposal`、`applyInboxProposalDecision`、`recoverInboxFileApprovals`、`previewRulePatch`、`listRulePatches` | 面板 + `agent/pre-step` 提醒 | `evolution.previewChange` 的 AG 私有预览 | `node --test test/w3c-file-approval.test.mjs test/w3b-actions.test.mjs` | 并发修改保留原件未实测 |
| B07 | `hosts/dsh/migration.mjs` | `runProductMigration`、`relocateTiangongData`、`syncExternalSource`、`setExternalSourceEnabled`、`getExternalSourceStatus`、`linkExternalProject`、`convertExternalMemory`、`markMemoryDuplicate`、`ensureRepoTiangongMigrated`、`reconcileRepoMigrationRecord` | 插件启动后延迟任务（幂等锁） | `.claude/launch.json` 只读语义保留，不改写 | `node --test test/external-sources.test.mjs test/data-relocation.test.mjs` | 断源/去重/转天工记忆未逐项测 |
| B08 | `hosts/dsh/skills.mjs` + `core/skill-library.mjs` 增加 `dsh` 宿主 | `getSkillLibraryStatus`、`listLibrarySkills`、`syncSkillLibrary`、`previewSkillForHost`、`adoptHostSkill`、`setSkillHostEnabled`、`readSkillManifest`、`buildOverlayFromVersion`、`parseSkillDocument` | `ctx.skills.register`（程序化）或宿主技能目录 | `flow-image` 整项；`SKILL.md` 内 AG 路径 | `node --test test/skill-library.test.mjs` | 同名覆盖优先级与资源目录访问未实测 |
| B09 | `hosts/dsh/rules.mjs` + `core/resident-rule-link.mjs` | `getResidentRuleStatus`、`requestResidentRuleChange`、`processPendingResidentRuleChange`、`cancelPendingResidentRuleChange`、`readRuleFile`、`resolveRuleFileTarget`、`collectResidentCorpus`、`findResidentMemoryIds`、`processPendingRulePatches`、`applyPendingRulePatchNow` | `ctx.systemPrompt.section`（常驻）+ 冷缓存判定的注入 | `~/.gemini/config/AGENTS.md` 引用行 | `node --test test/resident-rule-encoding.test.mjs test/w3a-patch.test.mjs` | DSH 常驻位置与用户手写段字节不变需实测 |
| B10 | `hosts/dsh/policy.mjs` | `resolveEffectiveSettings`、`resolveEffectivePolicy`、`getEffectivePolicyMeta`、`evaluateLightModeSuggestion`、`loadRepoPolicyConfig`、`savePrivatePolicyOverlay`、`REPO_POLICY_ALLOWED_KEYS`、`REPO_POLICY_TIGHTEN_MIN_KEYS`、`resolveReviewChecklistPath` | 每次判定前解析（`resolveEffectiveGuardCtx`） | AG 画像默认 `heavy_engineering` 可保留，但模型名换 DSH | `node --test test/project-policy.test.mjs test/policy-drift.test.mjs` | 四层优先级在 DSH 的可见性未测 |

### 3.3 D3a 用量、会话与编队

| 编号 | 落点 | 复用 | 接入点 | 剔除 | 证据 | 缺口 |
| --- | --- | --- | --- | --- | --- | --- |
| C01 | `hosts/dsh/insights/overview.mjs` + `src/ui/insights-overview.ts` | `queryInsightsOverview`（`context-ledger`）、`formatTokens*`、`INSIGHTS_RANGES`、`formatLocalDateKey` | `session/event` 增量 + 本地聚合缓存 | AG 周期窗口与 `quota-sampler` 数据 | `node --test test/insights-overview.test.mjs` | 日用量费用双柱需 DSH 费率来源（D01） |
| C02 | `hosts/dsh/client.js` + `src/ui/*` | `insights-types.ts`、`number-format.mjs`、`session-tabs` 交互约定（不复用注入脚本） | 客户端 slot 与会话面板 | `sidebar-panel.js`、`overview-client.js` 注入方式 | `node --test test/session-tabs.test.mjs test/fleet-ui.test.mjs` | DSH 客户端 slot 具体键未核实 |
| C03 | `hosts/dsh/insights/session.mjs` | `readSessionDetail`、`readSessionStepDetail`、`readSessionDelta`、`readSessionHistory`、`readSessionOverviewCard`（拆出 AG 解析） | `session/event` 全量 + `assistant/message.usage` | AG `generation` 概念 → DSH step/turn | `node --test test/session-detail.test.mjs` | 压缩点与输出预留的 DSH 对应字段未核实 |
| C04 | `hosts/dsh/insights/context.mjs` | `readSessionHistory`、`CONTEXT_CATEGORY_META`、`estimateTextTokens`、`context-treemap.ts`、`context-timeline-viz.ts`、`context-rich-text.ts` | `session/event` | AG `contextCategories` 原生分解 | `node --test test/context-ledger.test.mjs test/context-treemap.test.mjs` | 分类折叠与 DNA 视图数据源未测 |
| C05 | `hosts/dsh/insights/files.mjs` | `previewSessionFile`、`MAX_PREVIEW_FILE_BYTES`、`parseImageDimensionsFromBuffer`、`estimateImageTokensByDimensions`、`sanitizeTerminalText` | `tool/call`+`tool/result` 配对 | AG `run_command` 参数键 `CommandLine` | `node --test test/session-detail.test.mjs test/session-context-view.test.mjs` | 越界/失效链接不展示的判定未测 |
| C06 | `hosts/dsh/insights/fleet.mjs` | `readSessionFleet`/`readSessionFleetAsync`（拆 AG 解析）+ `ctx.agents` 树 + Agent Teams 共享任务板 | `agent/created`、`session/event`、`subagent/start` 与 `subagent/end` | AG `swarm` 公告板、`plan.json` 成员格式 | `node --test test/fleet-view.test.mjs` | Teams 开关两条路径分别验，未做 |
| C07 | `hosts/dsh/insights/search.mjs` | `searchSessions`、`startSessionSearchIndexer`、`indexSessionsBatch`、`getSearchIndexStatus`、`pruneSearchFtsDb`、`probeFts5Support`、`ensureSearchFtsDb` | `session/event` 建索引；`DSH` 会话来源 adapter | AG `transcript.jsonl` 路径解析（`session-search-fts.mjs:1233`） | `node --test test/session-search-fts.test.mjs test/session-search.test.mjs` | 需新增 `source='dsh'` 的抽取器，未实现 |

### 3.4 D3b 模型、费用、余额与缓存

| 编号 | 落点 | 复用 | 接入点 | 剔除 | 证据 | 缺口 |
| --- | --- | --- | --- | --- | --- | --- |
| D01 | `hosts/dsh/usage-cost.mjs`（模型目录对齐见 `buildCostTableFromCatalog`） | `getEffectiveCatalog`、`resolveEffectiveRate`、`hasKnownModelPricing`、`getModelPricing`、`normalizeModelId`、`formatModelLabel`、`readPricingCache`、`hydrateRuntimePricing`、`estimateUsageCostUsd` | `request/header.header.config`（provider/model）、`assistant/message.usage` | Google AI Studio / Vertex 费率同步、`model-catalog-cache` 的 AG 解析 | `node --test test/pricing-and-multiaccount.test.mjs test/model-catalog-cache.test.mjs` | DSH 已配置 provider 的模型目录接口未核实 |
| D02 | `hosts/dsh/usage-cost.mjs` + 面板 | `number-format.mjs`、`queryQuotaHistoryFromStore`（AG 库，仅借结构）、`readQuotaCycleDetailFromStore` | `assistant/message.usage`（input/output/cacheRead/cacheWrite） | `host-byok`、`reportHostByokState`、Gemini 5h/周窗口 | 同上 + `node --test test/quota-calibration-and-store.test.mjs` | 账户身份不可靠时不混算的 DSH 依据未定 |
| D03 | `hosts/dsh/guards/budget.mjs`（pre-step 注入 + turn-stopping 收尾） | `buildHardWindDownMessage`、`buildAutomationWindDownMessage`、`buildChildBrakeMessage`、`hasActiveHardWindDown`、`hasActiveSoftFreeze`、`isConversationInWindDown`、`markStateKey` | `agent/pre-step`、`agent/turn-stopping` | `buildSwarmSoftFreezeMessage` 的 Gemini 文案、固定 5h/周阈值 | `node --test test/hooks.test.mjs test/memory-delivery-guards.test.mjs` | 「无可靠余额不误报」的 DSH 预算来源未实现 |
| D04 | `hosts/dsh/cache-diagnostics.mjs` | `scanCacheTelemetryOnce`、`readCacheStats`、`classifyCacheDrop`、`CACHE_DROP_CAUSES`、`EXPECTED_CACHE_DROP_CAUSES`、`estimateUsageCostUsd`、`evaluateHostCacheState`（去掉 AG 会话判活） | `assistant/message.usage.cacheReadTokens/cacheWriteTokens`、`request/header`（`reason: initial/resume/change/series`） | AG `not_fully_idle`、前缀指纹的 AG 目录清单 | `node --test test/cache-monitor.test.mjs test/prefix-fingerprint.test.mjs` | 缓存口径事实/推断分离在 DSH 需重写分类输入 |
| D05 | `hosts/dsh/cache-diagnostics.mjs` 冷启动闸 + `reminder-engine` | `evaluateCacheIdleReminders`、`createReminderEngine`、`resolveCacheExpiryMinutes`、`isSilentActive` | `agent/pre-step` 首步（大上下文切模型/闲置） | `autoEnableCdp`、`coldStartModelSwitchAction` 的 AG 文案 | `node --test test/cold-start-split.test.mjs test/reminder-engine.test.mjs` | 标题角标与系统通知的 DSH 通道未核实 |
| D06 | `hosts/dsh/roles.mjs` | `formatSwarmRoleTableText`、`formatRoleTableText`、`inferRoleMatchByName`、`classifyLightweightModel`、`recordLightweightRoute` | `agent/pre-step` 按需注入；派工工具参数 `agentOptions` | `gemini-4-*` 默认角色、`enforceResearchSubagentFlash`、`researchSubagentModel='flash'` | `node --test test/w2-r2-role.test.mjs test/routing-stats.test.mjs` | 角色→DSH provider/model 映射表未定 |

### 3.5 D3c 工作流、质量与守卫

| 编号 | 落点 | 复用 | 接入点 | 剔除 | 证据 | 缺口 |
| --- | --- | --- | --- | --- | --- | --- |
| E01 | `hosts/dsh/guards/bus.mjs`：把 `dispatchHookEvent` 重构为宿主无关 `dispatchGuards(event, facts, ctx)`，保留 `mergeHookResults` 合并语义 | `evaluateSafetyFence`、`hasEscapeHatch`、`isSilentActive`、`getSilentModeState`、`enableSilentMode`、`clearSilentMode`、`hasStateKey`、`appendEvent`、`matchGuardPatterns` | `tools/pre-execute`（返回 `{kind:'deny',reason}`/`{kind:'ask'}`）、`ctx.tools.guard` | `decision:'force_ask'`、`overwrite`（DSH 不支持改写参数） | `node --test test/hooks.test.mjs test/safety-fence.test.mjs` | 参数改写降级为 deny＋提示，是否影响 AG 规则 6/7 等价性未定 |
| E02 | `hosts/dsh/guards/hygiene.mjs` | `auditWorkspaceHygiene`、`collectGitChangedFiles`、`loadProjectHygieneConfig`、`formatHygieneFindings`、`runHygieneAuditCli` | `tools/pre-execute`（提交类命令） | AG 插件目录体积口径 | `node --test test/repo-hygiene-audit.test.mjs test/hygiene-custom-rules.test.mjs` | DSH shell 工具名与提交命令识别未核实 |
| E03 | `hosts/dsh/guards/review.mjs` | `evaluateDailyReviewCommitGate`、`evaluateDailyReviewStopGate`、`countChangedLines`、`analyzeCurrentTurnDailyReview`、`resolveReviewSkillPath`、`resolveProjectChecklistPaths`、`recordDailyReviewOutcome` | `tools/pre-execute`、`agent/turn-stopping`、子代理创建 | AG `swarm` worker 审查员命名判据（保留正则，来源换 DSH 子代理名） | `node --test test/daily-review-guard.test.mjs` | 独立审查是否真为独立子会话未测 |
| E04 | `hosts/dsh/guards/live-verify.mjs` | `evaluateLiveVerificationStopGate`、`analyzeCurrentTurnVerification`、`isSubstantiveCodePath`、`classifyShellCommand`、`getLiveVerificationMode`、`formatLiveVerificationOverrideText` | `agent/turn-stopping`、`tools/post-execute` | `readInvocationTranscriptTail`（AG 转录）→ 改读 `session/event` | `node --test test/live-verification-guard.test.mjs` | 未运行/仅单测/替代验证三档判定需 DSH 事件适配 |
| E05 | `hosts/dsh/guards/blueprint.mjs` + `src/cli/blueprint-cli.mjs` | `evaluateBlueprintPreToolSpawnGate`、`evaluateBlueprintStopGate`、`getIncompleteBlueprintGates`、`findBlueprintSliceConflictsForAdd`、`checkWriteScopesConflict`、`renderExecutionBoardMarkdown`、`syncExecutionBoardFile`、`advanceBlueprintStage` | `tools/pre-execute`（派工）、`agent/turn-stopping`；两条路径：`subagent` 与 Agent Teams 共享任务板 | AG 原生 `swarm` 指令与 `plan.json` 格式 | `node --test test/blueprint.test.mjs test/w2a-blueprint-scope.test.mjs` | Agent Teams 任务板字段映射未实现 |
| E06 | `hosts/dsh/guards/relay.mjs` + `src/cli/relay-cli.mjs` | `evaluateRelayPreInvocation`、`evaluateRelayStopGate`、`evaluateRelayPreToolSpawnGate`、`evaluateRelayReadiness`、`buildRelayPrompt`、`initRelayState`、`markRelayStageCompleted`、`enableSilentMode`/`clearSilentMode` | `agent/pre-step`、`agent/turn-stopping`；换棒注入 `ctx.agents.create` | `executeRelayHandoff` 的 LS 建会话与 `ANTIGRAVITY_*` 环境变量 | `node --test test/relay.test.mjs` | 换棒「创建结果不明不双开」需新证据键 |
| E07 | `hosts/dsh/skills.mjs` 按需注入 + `ui-craft` | `getUiCraftMode`、`formatUiCraftOverrideText`、`evaluateOnDemandConfigInject`、`hasFrontendUiIntent`、`isFrontendUiPath`、`auditFrontendSource`、`runUiAuditCli` | `agent/pre-step` 注入、`tools/post-execute` 归档证据 | 无（`<插件目录>` 解析需参数化） | `node --test test/ui-craft-signal-b.test.mjs test/ui-static-audit.test.mjs` | 纯问答不注入的反例未实测 |
| E08 | 同上 + `sculta-3d` | `getSculta3dMode`、`isSculta3dPath`、`hasSculta3dIntent`、`resolveSculta3dSkillPath`、`getScultaInjectStats` | `agent/pre-step`、`tools/post-execute` | 无 | `node --test test/sculta-calibration.test.mjs` | 工具发现与四视图导出依赖外部工具，未核实 |
| E09 | `hosts/dsh/prompt.mjs` | `formatCapabilitiesInjectPreview`、`getDailyReviewMode`、`getUiCraftMode`、`getSculta3dMode`、`getLiveVerificationMode`、`format*OverrideText` | `ctx.systemPrompt.section`（常驻）+ `agent/pre-step`（按需） | 第 6 节 Flow 路由 | `node --test test/hooks.test.mjs test/w2a-rules.test.mjs` | 常驻负载体积与压缩后重入未测 |

### 3.6 D3d 开发服务器

| 编号 | 落点 | 复用 | 接入点 | 剔除 | 证据 | 缺口 |
| --- | --- | --- | --- | --- | --- | --- |
| F01 | `hosts/dsh/dev-servers/config.mjs` + `rpc/dev-servers.mjs` | `loadWorkspaceServerConfigs`、`validateServerConfig`、`upsertServerConfig`、`saveServerGroups`、`deleteServerConfig`、`detectWorkspaceServers`、`ensureServerConfigFile` | 面板 RPC + `dev_server_*` 工具 | `requestSidecar('/servers/*')` HTTP 通道、`autoEnableCdp` | `node --test test/dev-servers-config.test.mjs` | 会话面板与全局控制台联动在 DSH 未实现 |
| F02 | `hosts/dsh/dev-servers/supervisor-instance.mjs` | `createServerSupervisor({dataDir,getSettings,onEvent})`、`resolveDependencyOrder`、`createLogBuffer`、`findFreePort`、`isPortListening`、`killProcessTree` | 工具 + 插件卸载（`stopOnHostExit`） | Sidecar 进程归属 | `node --test test/dev-servers-supervisor.test.mjs test/dev-servers-topo.test.mjs` | 宿主退出清进程树需实测 |
| F03 | `hosts/dsh/dev-servers/claim.mjs` + 新增 `core/service-claim.mjs` | `findPortOwner`、`killPortOwner`、`isPortFree`、`resolveExecutable`、`buildSafeSpawnSpec`、`withFileLockSync`、`isPidAlive` | 工具 + 后台巡检 | AG 端 CDP 端口修复 | `node --test test/dev-servers-supervisor.test.mjs`；新增 `test/service-claim.test.mjs` | 双端同时启停的所有者判定为新增设计 |
| F04 | — | — | — | 整项范围外（`skills/flow-image`、`rules/AGENTS.md` 第 6 节） | 仅核对 I04 的包内无 Flow 残留 | 无需开发替代 |

### 3.7 D3e 面板、运维与分发

| 编号 | 落点 | 复用 | 接入点 | 剔除 | 证据 | 缺口 |
| --- | --- | --- | --- | --- | --- | --- |
| G01 | `hosts/dsh/client.js` + `src/ui/*` | `sanitizeSettings`、`loadSettings`、`saveSettings`、`resetSettings`、`cloneDefaults`、`requireCredentialFree`、`number-format` | 设置页 + 插件配置（DSH Config schema） | 115 个 AG 叶子字段中 AG 专属项 | `node --test test/settings-schema.test.mjs test/settings-panel.test.mjs test/settings-import.test.mjs` | 多窗口同步与重启持久化未测 |
| G02 | `hosts/dsh/rpc/capabilities.mjs` | `buildCapabilitiesSnapshot`、`buildServicesSnapshot`、`readEvents`、`clearEvents`、`getResidentRuleStatus`、`getSkillLibraryStatus`、`formatRoleTableText` | 面板 | AG `panel.getCapabilities` 的 AG 专属项 | `node --test test/runtime-overview.test.mjs` | 全局关闭后仍可进管理页未测 |
| G03 | `hosts/dsh/background.mjs`（7 项） | `createReminderEngine`、`scanContextLedgerOnce`、`scanCacheTelemetryOnce`、`startBackgroundUpdater`（改注入忙闲）、`runEvolutionSchedule`、`startSessionSearchIndexer`、`startPricingSync`（仅适用费率） | 插件 apply/unload 生命周期 | `quotaSampler`、CDP 修复、Google 账号引导 | `node --test test/reminder-engine.test.mjs test/cache-monitor.test.mjs` | 7 项逐项状态与重试未实现 |
| G04 | `hosts/dsh/rpc/diagnostics.mjs` | `scanAllSecrets`、`redactAllSecrets`、`inspectBackup`、`backupContents`、`pruneEvolutionStore`、`reconcileMemoryFiles`、`pruneSearchFtsDb`、`scanEvolutionSecrets`、`redactEvolutionSecrets` | 面板 + CLI | AG 会话库清理分支 | `node --test test/diagnostic-export.test.mjs test/secret-insights-sinks.test.mjs` | 定向清理与索引复核未测 |
| G05 | `packages/dsh/` + `hosts/dsh/update.mjs` | `compareVersions`、`checkForRelease`、`readUpdateState`、`acknowledgeReleaseNotes`、`readRecentReleaseNotes`、`parseChangelogEntries` | `plugin_manager install_bundle`（用户动作）；后台检查走 `ctx.effect` | AG 静默热更 `applyBundleToPluginDir` | `node --test test/updater.test.mjs` | DSH 插件更新通道与多窗口已读未核实 |

### 3.8 D4 证据、治理与提炼

| 编号 | 落点 | 复用 | 接入点 | 剔除 | 证据 | 缺口 |
| --- | --- | --- | --- | --- | --- | --- |
| H01 | `hosts/dsh/evidence.mjs` | `recordMemoryEvents`、`listMemoryEvents`、`appendPendingSignal`、`collectEventsSignals`、`classifyEventRecord`、`extractTranscriptFrictionSignals`（喂 DSH 事件，不读 AG 转录）、`runMemoryAttribution`、`annotateRecurrences`、`readEvolveDeliveryConversationsInTx`/`excludeEvolveDeliveriesInTx` | `tools/post-execute`、`tools/result`、`session/event`、`agent/turn-stopping` | AG `transcript.jsonl` 读取；AG `conversationId` 去重键 | `node --test test/w2b-ledger.test.mjs test/friction-log.test.mjs` | 提炼自身排除与父链继承去重需新键 |
| H02 | `hosts/dsh/limits.mjs` | `evaluateMemoryHealth`、`runMemoryHealthAdjustment`、`applyMemoryHealthProposal`、`listSettingCalibrations`、`approveSettingCalibration`、`undoSettingCalibration`、`updateMemoryStatus` | 后台维护任务（`ctx.effect`） | 无 | `node --test test/w2b-health.test.mjs test/w3a-calibration.test.mjs` | 每日水位触发与归档窗口未测 |
| H03 | `hosts/dsh/limits.mjs` + rpc | `getGuardOptions`、`previewTierChange`、`approveTierChange`、`rollbackTierChange`、`previewRulePatch`、`approveRulePatch`、`undoRulePatch`、`cancelPendingRulePatch`、`publishGuardPermit`、`hasGuardPermit`、`verifyGuardReplay`、`normalizeGuardPatterns`、`matchGuardPatterns` | `tools/pre-execute`（T3 命令守卫）+ 面板审批 | AG 端已在 T3 记录中写入的 `hosts:['antigravity']` 不得直接升档 | `node --test test/w3a-hard.test.mjs test/w3a-guard-patterns.test.mjs` | 近七天匹配预览与「过宽拒收」未实现 |
| H04 | `hosts/dsh/evolve-driver.mjs` + `core/evolution-scheduler.mjs` | `runEvolutionSchedule({dataDir,appDataDir,quotaSamplesPath,launch,reviewMemories,clock})`、`schedulerSettings`、`schedulerWorkspace`、`automaticGate`（替换 `idleGate`/`quotaGate`）、`allowsAutomaticEvolution`、`startEvolutionRun`、`attachEvolutionRun`、`failEvolutionRun` | 后台任务 + `agent/created` | `poolKey==='gemini'` 闸门、Gemini 配额快照、固定 `gemini-4-neon-xhigh` 提炼模型 | `node --test test/w3b-schedule.test.mjs test/w3b-schedule-policy.test.mjs` | 双端只启动一次同一提炼需共享租约（现为 `evolution_schedule_lease`，跨端语义未验） |
| H05 | `hosts/dsh/evolve-driver.mjs` | `buildEvolveRoundPrompt`、`getEvolveRunsRoot`、`writeEvolveRules`、`startEvolutionRun`、`importEvolutionReport`、`markWorkspaceEvolveReviewed`、`prepareEvolutionSignal`、`collectClusterEvidence`、`orderSemanticEvolveCandidates` | `ctx.agents.create`（替代 `prepareEvolveAgentApi` 与 `callLanguageServer`） | `agentapi`、`language_server`、`toAgFolderUri`、AG 项目创建 | `node --test test/w3b-reports.test.mjs test/evolve-workspace.test.mjs` | 「结果不明先查原会话」在 DSH 的查询入口未定 |
| H06 | `hosts/dsh/rpc/evolution.mjs` | `reviewMemories`、`approveReviewInTx`、`undoReviewInTx`、`getEvolutionReport`、`getEvolutionDashboard`、`recordScheduleStatus`、`listEvolutionReports` | 面板 + 提炼回合 | 无 | `node --test test/w3b-review-evidence.test.mjs test/w3b-global.test.mjs` | 整组批准与冲突不半写需新事务测试 |

### 3.9 D5 集成回归与交付

| 编号 | 落点 | 复用 | 接入点 | 剔除 | 证据 | 缺口 |
| --- | --- | --- | --- | --- | --- | --- |
| I01 | `test/dsh-e2e.test.mjs`（新增）；跨端同步走 `repo-memory-sync` 与外部送达状态 | `syncRepoSharedMemories`、`externalReminderVersion`、`publishExternalDeliveryIds`、`revokeExternalDeliveryIds`、`readExternalDeliveryIds` | 两端交替启动同一合成项目 | 无 | `node --test test/repo-memory-sync.test.mjs test/memory-delivery.test.mjs` | 双端同时运行未测 |
| I02 | 版本矩阵用例 | `resolveEvolutionDbLocation`、`migrateLegacyEvolutionDb`、`readMigrationStatus`、`runProductMigration`、`inspectBackup`、`backupContents` | 启动与卸载 | 无 | `node --test test/legacy-db-relocation.test.mjs test/migration-boundaries.test.mjs test/host-cleanup-recovery.test.mjs` | 卸载重装与损坏索引未测 |
| I03 | 性能与隐私用例 | `privacy-redact`、`secret-scan`、`buildPluginContextTaxReport`、`inspectBackup` | 冷/热路径采样 | 无 | `node --test test/diagnostic-export.test.mjs test/secret-corpus.test.mjs test/w1-r7-speed.test.mjs` | DSH 侧首轮与页面代价无基线 |
| I04 | 交付复核清单 | `release-package` 分宿主清单、`readSkillManifest`、`readRecentReleaseNotes` | 构建与安装 | Flow 技能、Flow 路由、`mcp_config.json`、Google 依赖 | `npm run build`、`npm test`、新增 `npm run build:dsh` | 逐项签核表未建立 |

## 4. 十个模型工具迁移方案

### 4.1 从 `src/mcp/server.mjs` 抽出的边界

| 类别 | 内容 | 处理 |
| --- | --- | --- |
| 纯格式化（可直接复用） | `formatDevServerListSummary`（`:132`）、`formatDevServerLogsResult`（`:219`）、`formatDevServerLogsSummary`（`:327`）、`formatMemorySaveResult`（`:376`）、`formatMemoryGetResult`（`:398`）、`formatMemorySearchResult`（`:420`） | 移到 `core/tool-format.mjs`，签名不变 |
| 纯校验/脱敏 | `inspectServerPayload`、`assertSafeServerInput`、`redactCredentialsDeep`、`sanitizeTerminalText`、`estimateTokens`、`classifyDevServerLogAlert`、`wrapUntrustedContent`、`neutralizeUntrustedFenceTags` | 直接复用 |
| 依赖 MCP SDK | `TianGongMcpServer extends McpServer`（`:558`）、`registerTool`、`createToolError`、`StdioServerTransport`（`:1103`） | 只留 AG 层；DSH 侧不引入 |
| 依赖 zod | `z.strictObject`、`z.enum(MEMORY_TYPES)`、各 `inputSchema` | AG 层保留；DSH 侧用纯 JSON Schema（见 4.2） |
| 依赖 AG 传输 | `requestSidecar('/servers/list')` 等五个路径、`SIDECAR_UNAVAILABLE` 分支 | DSH 改为同进程 supervisor 调用 |
| 副作用启动 | `startBackgroundUpdater`、`runProductMigration`、`startQuotaSampler`（`:1110-1135`） | 漂移到 `hosts/*` 生命周期，不在工具层启动 |

### 4.2 DSH `ToolDefinition` 形态

字段全表见[宿主 API 手册](dsh-host-api.md) 5.1，注册写法见 5.2（宿主只有自研参数 DSL，不接 zod）。`src/hosts/dsh/tools/status.mjs` 的 `tiangong_status` 已是可照抄样板：`{name, description, parameters, output:{schema, render}, execute}`。

做法：
1. 新建 `src/core/tool-schemas.mjs`：手写 10 个工具的 `parameters`（零依赖，形态对齐宿主 DSL），与 AG 层 zod 定义**逐字段镜像**。
2. 新增 `test/tool-schema-parity.test.mjs`：对每个工具断言 zod 定义与 DSL 的必填项、枚举、边界一致，防止两端漂移。
3. `output.render` 直接调用 `core/tool-format.mjs` 的格式化函数返回 `[{type:'text', text}]`；`execute` 返回结构化对象（对应原 `structuredContent`）。
4. AG 侧保留 `src/mcp/server.mjs` 原样，仅把格式化函数改为从 `core/tool-format.mjs` 再导出（行为不变，回归 `test/mcp-and-bundle.test.mjs`）。
5. 新增工具放 `hosts/dsh/tools/memory.mjs` 与 `hosts/dsh/tools/dev-servers.mjs`，由 `index.mjs` 的子系统列表挂载；`tiangong_status` 保持不动，用于装后自检。

### 4.3 十个工具的参数与返回要点

| 工具 | 参数要点 | 返回要点（`output.schema`） | handler 落点 |
| --- | --- | --- | --- |
| `memory_save` | `type`（user/feedback/project/reference/lesson）、`title`（≤80）、`body`（≤4000）、`why?`（≤1000）、`howToApply?`（≤1000）、`scope?`（project/global/repo）、`workspaceRoot?`、`description?`（≤200）、`hosts?`（≤4，值改 `dsh`）、`triggers?{errorCategories,commands,paths,keywords,behaviors}`、`supersedes?` | `{ok, id?, proposalId?, governance:'auto' 或 'inbox', scope, action, filePath?, superseded?, similar?, warnings?}` | `saveMemory(args,{dataDir,hostId:'dsh',actor:'model',source:'memory_save'})` |
| `memory_update` | `id`、`reason`（≤300）、`title?`、`body?`、`why?`、`howToApply?`、`description?`、`type?`、`hosts?`、`triggers?` | `{ok, message, revisionId?, proposalId?}` | `updateMemory(...)` |
| `memory_forget` | `id`、`reason` | `{ok, message, proposalId?}` | `forgetMemory(...)` |
| `memory_get` | `ids[1..10]` | `{ok, items[{id,memoryType,title,body,why?,howToApply?,scope,hosts,status,filePath?}], missing[]}` | `getMemories(...)` |
| `memory_search` | `query`（≤200）、`workspaceRoot?`、`type?`、`limit[1..20]` | `{ok, items[{id,memoryType,title,snippet,scope,sourceType}], degradedLike?}` | `searchMemoryEntries(...)` |
| `dev_server_list` | `workspaceRoot`、`includeDetected?` | `{workspaceRoot, sidecarReady→runtimeReady, servers[], detected[], otherRunning[], groups{}, alertServersCount}` | `loadWorkspaceServerConfigs` + 本进程 supervisor 快照 |
| `dev_server_configure` | `workspaceRoot`、`action?`（upsert/delete）、`target?`（launch.json/private）、`name?`、`config?{name,runtimeExecutable,runtimeArgs,cwd,port,autoPort,env,url,autoVerify,dependsOn[],readyCheck{},autoRestart{}}` | `{ok, saved, source, targetPath, config, servers[]}` | `upsertServerConfig`/`deleteServerConfig` |
| `dev_server_start` | `workspaceRoot`、`name?` 与 `group?` 互斥、`restart?`、`waitForReady?`、`timeoutSec[5..120]?`、`env?` | 单项 `{ok, ready, server{status,pid,url}, url, recentLogs[]}`；组 `{ok, group, order[], started[], failed, remaining[], servers[]}` | `createServerSupervisor` |
| `dev_server_stop` | `workspaceRoot`、`name?`/`group?`/`all?` 三选一 | `{ok, stopped[], servers[]}` | supervisor |
| `dev_server_logs` | `workspaceRoot`、`name`、`tail[1..500]?`、`sinceSeq?`、`stream?`（all/stdout/stderr）、`grep?` | `{name, status, url, actualPort, nextSeq, totalBuffered, lines[], alertCount, omittedCount, budgetApplied}` | `createLogBuffer` + `formatDevServerLogsResult` |

门控与错误码保留：`AGENT_TOOLS_DISABLED`（改读 `settings.modules.devServers.agentToolsEnabled`）、`MEMORY_DISABLED`、`INVALID_PARAMS`、`SECRET_DETECTED`。DSH 侧用 `exec` 的失败语义（抛错 → `isError`）或 `guidance` 说明，不再自建 `structuredContent.code`（保留为 `output.schema` 字段 `code`）。

## 5. 守卫与 Hook 迁移方案

### 5.1 三个时点映射

| AG 时点 | DSH 接入 | 决策形态 | 关键差异 |
| --- | --- | --- | --- |
| `PreInvocation`（`pre-invocation.mjs::handlePreInvocation`） | `agent/pre-step`（waterfall；`payload.{agent,messages,turn,step,signal,modelSelection}`） | `{kind:'reject'}` 对应 `terminationBehavior:'terminate'`；`{kind:'enter',messages}` 可注入前置 `UserMessage`；需要「非侵入提示」时改走 `agent.inject()` 或 `ctx.systemPrompt.context` | AG 的 `injectSteps:[{systemMessage}]` 无直接对应；`invocationNum===0` 需换成 `turn` 起点判定 |
| `PreToolUse`（`pre-tool-use.mjs::handlePreToolUse`） | `tools/pre-execute`（waterfall；`exec: ToolExecution`）+ `ctx.tools.guard`（单调拒绝） | `{kind:'allow'}` / `{kind:'deny',reason}` / `{kind:'ask',reason}` / `{kind:'cancel'}` | **`overwrite` 无对应**：AG 规则 6（monitor 模型改写）、规则 7（按角色补填）、只读子代理降档三处改写必须降级为 `deny` + 提示正确值 |
| `Stop`（`stop.mjs::handleStop`） | `agent/turn-stopping`（serial） | 由监听器调用 `agent.steer(...)` 表示异议，机器重读收件箱 | AG 的 `decision:'continue'` 改为 steer；`payload.terminationReason==='NO_TOOL_CALL'` 需用 DSH 侧「本步无工具调用且无新 steering」判据（**未核实**等价字段） |

### 5.2 可直接复用的纯函数（无需宿主上下文）

`hasEscapeHatch`、`isSilentActive`、`getSilentModeState`、`formatSwarmRoleTableText`、`formatRoleTableText`、`formatLiveVerificationOverrideText`、`formatDailyReviewOverrideText`、`formatUiCraftOverrideText`、`formatSculta3dOverrideText`、`getDailyReviewMode`、`getUiCraftMode`、`getSculta3dMode`、`getLiveVerificationMode`、`buildThirdPartyWindDownReason`、`buildSwarmSoftFreezeMessage`、`buildAutomationWindDownMessage`、`buildHardWindDownMessage`、`buildChildBrakeMessage`、`shouldUseMultiAgentQuotaThresholds`、`inferRoleMatchByName`、`inferRoleModelByName`、`isFrontendUiPath`、`isSculta3dPath`、`isGitCommitCommand`、`isReviewWorkerName`（上移后）、`isSwarmSystemRoleName`（上移后）、`normalizeCommand`、`isBroadCommandPattern`、`matchCommandPattern`、`isQuestionMessage`、`isLikelyMutatingCommand`、`buildCommandDenyReason`、`buildBehaviorDenyReason`、`resolvePolicyWorkspaceRoot`、`NEW_SESSION_HANDOFF_REMINDER`。

### 5.3 需要宿主上下文参数的判定

`handlePreInvocation`、`handlePreToolUse`、`handleStop` 三入口现依赖下列事实，DSH 侧统一由 `hosts/dsh/session-facts.mjs` 提供：

| 事实 | AG 来源 | DSH 来源 |
| --- | --- | --- |
| `conversationId` | `payload.conversationId` | `agent.id` |
| `isChild` / `kind` / `isMonitor` / `isNarrator` / `isReadOnlyOrSandboxed` | `getConversationHierarchy` | `SessionHeader.origin/parentSession` + `delegationDepth` + 子代理类型 |
| `activeSubagents` / `activeNonMonitorSwarmWorkers` / `treeHasActiveSwarm` / `hasActiveMultiAgent` | `getConversationHierarchy`、`getSwarmChildren` | `ctx.agents.list()` + `subagent/start` 与 `subagent/end` |
| `hasReviewForLatestBatch` / `latestNonMonitorId` | `getSwarmChildren` | 子代理名与类型 + 任务板 |
| `latestGeneration{ctxTokens,modelName,normalizedModel,lastRequestMs,targetModelSeen,targetModelLastRequestMs}` | `readLatestGeneration` | `assistant/message.usage` + `request/header.header.config` |
| `quotaSnapshot{fiveHour,weekly,byok}` | `readQuotaSamples`、`readEffectiveByokState` | `budgetSource` 接口（预算或余额，缺数据返回 `{available:false}`） |
| `lastUserInput` | `payload.lastUserInput` | 最近 `user/message` 文本 |
| `isAutomation` | `isAutomationHookPayload`、`hierarchy.self.isAutomation` | `SessionHeader.agentPreset`/定时任务标记（未核实） |
| `workspaceRoot` / `workspacePaths` | payload | `SessionHeader.cwd` |

静默探测 `runWithSilentProbeDataDir` 依赖临时目录 + `loadState`/`readEvents`，可直接复用（纯文件操作），但需要 `getPluginDataDir` 已参数化。

### 5.4 迁移步骤

1. 把 `src/hooks/dispatch.mjs::dispatchHookEvent` 的合并逻辑（`mergeHookResults`、`defaultHookResult`）抽成 `core/guard-merge.mjs`，事件名改为 `pre-step` / `pre-tool` / `turn-stopping` 三枚举，合并语义按 DSH 决策对象重写。
2. `hosts/dsh/guards/bus.mjs` 注册三个监听器，并把 `ctx.tools.guard` 用于 `deny` 的兜底（`tools/pre-execute` 之后的单调拒绝，避免依赖注册顺序）。
3. 保住 Fail-Open：单模块异常只跳过该模块；`dispatchGuards` 整体异常返回 `allow`（对齐 `dispatchHookEvent` 现行为）。
4. 审计事件保留 `appendEvent` 的字段名（`event/rule/action/target/reason/estimatedSavedUsd`），`event` 值改 `PreStep/PreToolUse/TurnStopping`，并在 `test/hooks.test.mjs` 增补别名断言，避免 C01/G02 统计断裂。

## 6. 技能与规则迁移

### 6.1 九个技能（排除 `flow-image`）

交付方式二选一，建议程序化注册为主：
- 主：`ctx.skills.register(...)`（写法见[宿主 API 手册](dsh-host-api.md) 7.2）；正文由 `renderSkillForHost('dsh')` 从仓库 `skills/<name>/SKILL.md` 生成，资源基址指向包内目录（`ui-craft/references/lexicon.md` 需要可读目录）。
- 备：`dsh-skill-filesystem` 提供方（手册 7.3）扫描用户/项目技能目录；天工个人技能走这条路，随包技能走主路径，避免两处同名互相覆盖。

清单：`evolve`、`handoff`、`pause`、`resume`、`relay`、`review`、`sculta-3d`、`swarm-playbook`、`ui-craft`（+ `references/lexicon.md`）。

### 6.2 `SKILL.md` 需改写的 AG 专有引用（行号为基线）

| 文件:行 | 现状 | DSH 改写 |
| --- | --- | --- |
| `skills/evolve/SKILL.md:8` | 主会话用 `gemini-4-neon-xhigh` | 改为「以本会话可用主力模型」 |
| `skills/evolve/SKILL.md:21-27` | `node "<PLUGIN_ROOT>/dist/evolution-cli.mjs" …` 四条 | 改为包内 `dist/evolution-cli.mjs` 绝对路径变量，或改调面板/工具触发 |
| `skills/evolve/SKILL.md:35` | `invoke_subagent`、`TypeName:"research"`、`Model:"flash"` | 改为 DSH 子代理（`subagent`）+ 只读预算模型，不写死 `flash` |
| `skills/evolve/SKILL.md:36` | `TypeName:"self"`, `Model:"inherit"` | 改为「沿用父会话模型」 |
| `skills/evolve/SKILL.md:92` | 原样执行 `scan.json` 的 `review.command` | 保留，但命令需在 DSH 可执行路径下重生成 |
| `skills/handoff/SKILL.md:14,17-18,26-34` | `swarm(action:"add")`、`invoke_subagent`、`run_workflow`、`manage_subagents`、`manage_task` | 换 `subagent`、Agent Teams 任务板、DSH 后台任务管理入口 |
| `skills/pause/SKILL.md:14`、`skills/resume` 同类 | 同上工具名 | 同上 |
| `skills/relay/SKILL.md:4,21-22` | `dist/relay-cli.mjs` + `~/.gemini/config/plugins/tiangong` | 改为包内路径；`--mode swarm` 说明改 Teams/子代理 |
| `skills/relay/SKILL.md:16` | 「Antigravity v2.39+ 会话分叉」 | 与 DSH 会话分叉/子会话对比说明 |
| `skills/review/SKILL.md:27,42` | `invoke_subagent(TypeName:"research",Model:"flash")`、`Role` | 改为 DSH 子代理 + 只读审查指令 |
| `skills/review/SKILL.md:52,54,75,78` | `<PLUGIN_ROOT>` 兜底 `~/.gemini/config/plugins/tiangong`，`ui-audit-cli` / `hygiene-audit-cli` | 包内路径；命令示例改 DSH 侧 |
| `skills/review/SKILL.md:94` | 审查 `hooks.json` / `src/modules/quota-guard/` | 增加 DSH 守卫清单路径 |
| `skills/review/SKILL.md:95,109` | `read_file` 工具名 | 改 DSH 读文件工具名（未核实） |
| `skills/swarm-playbook/SKILL.md:5,17-18` | `dist/blueprint-cli.mjs`、`~/.gemini/...` | 包内路径 |
| `skills/swarm-playbook/SKILL.md:12` | 「常驻规则 `rules/AGENTS.md` 的次级细则」 | 改指 DSH 常驻 section 名 |
| `skills/swarm-playbook/SKILL.md:24,28,30,37,42,50,69,77,87,94` | `swarm(action:"add")`、`monitor`、`invoke_subagent`、`run_workflow`、`kill` 语义 | 改为 DSH 子代理生命周期 + Teams 任务板；`monitor` 改为只读观察子代理 |
| `skills/ui-craft/SKILL.md:132,134` | `ui-audit-cli` + `~/.gemini/config/plugins/tiangong` | 包内路径 |
| `skills/ui-craft/SKILL.md:153` | `read_file` 同目录 `lexicon.md` | 保留相对引用，前提 `resourceBase` 可用 |
| `skills/sculta-3d/SKILL.md`（全文 46 行） | 未检出 AG 专有引用 | 仅核对工具发现路径 |

个人技能原件不动：`skill-library` 的 `adoptHostSkill`/`installSkillFromDraft` 只写天工技能库与宿主生成目录，不覆盖用户原件。

### 6.3 `rules/AGENTS.md` 逐节落点

| 节 | 内容 | DSH 落点 | 常驻/按需 |
| --- | --- | --- | --- |
| 开头（模式分工边界） | 单模型到底、中大型改动阈值 `>=3` 文件或 `>=60` 行、`#skip-review` | `ctx.systemPrompt.section`（精简到 2-3 行）+ E03 门禁读同一阈值 | 常驻 |
| 第 1 节 | 五段蓝图、蓝图确认双轨、防误唤醒 | `agent/pre-step` 按需注入（`/swarm` 等价触发）+ `skills/swarm-playbook` | 按需 |
| 第 2 节 | L1/L2 判别、反假完工 | 常驻短段 + `review` 技能正文 | 常驻（短） |
| 第 3 节 | worker 生命周期、阶段换棒 | 常驻短段 + `relay` 技能 + E06 门禁 | 常驻（短） |
| 第 4 节 | 禁切 3P 池、低配额收尾顺序 | 3P 规则剔除（DSH 无 Gemini 池）；收尾顺序保留，由 `buildHardWindDownMessage` 等注入 | 按需注入 |
| 第 5 节 | 开发服务器协同 | 工具 `guidance`（`ctx.tools.register` 的 `guidance`）+ 常驻 1 行 | 常驻（1 行）+ 工具说明 |
| 第 6 节 | Google Flow 路由 | **整节剔除** | — |
| 第 7 节 | 实机验证与降级风险披露 | 常驻段 + E04 `agent/turn-stopping` 门禁 + 覆写声明注入 | 常驻 + 门禁 |
| 第 8 节 | 主动演进、事中围栏、静默 1h | 常驻短段 + `safety-fence` 与 `isSilentActive` | 常驻（短） |
| 第 9 节 | 即时记忆协议 | 主要由 `memory_*` 五个工具的 `guidance` 承担，常驻只留一句「记忆只经工具读写」 | 工具 guidance |

常驻落点已存在：`src/hosts/dsh/prompt.mjs` 注册 `tiangong:dsh-resident`（order 9700），当前正文 4 行。上表「常驻」项并入该 section，正文字数按现有 72 行规则压缩到不超过 45 行；其余移到按需注入，避免每步前缀膨胀（对齐 D04/D05 的缓存经济学）。`MAX_HOST_RULE_BYTES` 上限在 `rule-file.mjs`。

## 7. 数据与并发

| 主题 | 现有实现 | DSH 接入 |
| --- | --- | --- |
| 共享库 `~/.tiangong` | `tiangong-home.mjs`（`resolveTiangongHomeForData`、`ensureTiangongHome`、`assertManagedFile`、`readManagedRecord`、`isManagedHomePath`） | 直接复用；`dataDir` 与 `tiangongHome` 由 `host-context.mjs` 注入；`TIANGONG_HOME`/`TIANGONG_HOME_PER_DATA_DIR` 保留 |
| SQLite 演进库 | `evolution-store.openEvolutionDb`（`node:sqlite`）、`withEvolutionWriteTransaction`、`resolveEvolutionDbLocation`、`withEvolutionDbMigrationLock` | 直接复用；DSH 不另建库，避免双写 |
| 旧库迁移 | `migrateLegacyEvolutionDb`、`product-migration.runProductMigration`、`migration-status`、`backupLegacyEvolutionDb` | 启动后延迟执行一次，幂等 + 跨进程锁；两端共用同一标记 |
| memory-index 代数 | 现仅有 `readMemoryIndex`/`rebuildMemoryIndex`（按工作区文件，无共享代数） | **新增** `core/memory-index-generation.mjs`：全局/项目/技能/来源授权的代数计数 + 待刷新范围登记；写库事务内递增；读端发现代数变旧先停用再限时重建。旧端不发布代数时退化为「按 `updatedMs` 对账」，最低兼容版另定 |
| 双端认领与去重 | `evolution-scheduler` 的 `evolution_schedule_lease`/`cursor`/`daily:` 键、`evolution-store.acquireExclusiveLock`/`checkExclusiveLockSkip`、`state.mjs` 去重键 | 复用租约与日限；键值加宿主维度，避免两端各自计一次；提炼结果去重用 `dispatchCandidateKey` |
| 开发服务归属 | `dev-servers/supervisor.mjs` 现场记录 + `ports.killPortOwner` | **新增** `core/service-claim.mjs`：`{workspaceRoot, name, hostId, pid, startMs}` 写 `state/`，起停前后核对 `isPidAlive`；关闭一端不误停另一端在用服务 |
| 备份与恢复 | `backup-integrity.inspectBackup`/`backupContents`、`data-relocation`、`tiangong-home` 的 `backups/` | 直接复用；DSH 卸载前不删共享库，仅删本宿主 `dataDir` |
| 记忆文件与索引 | `memory-files.mjs`（`serializeMemoryFile`/`readMemoryFile`/`writeMemoryFile`/`renderMemoryIndex`）、`memory-file-guard.mjs`（备份与问题登记）、`repo-memory-sync.mjs` | 直接复用；`hosts` 字段写 `'dsh'`，AG 旧条目 `hosts:['antigravity']` 不送到 DSH |
| 外部来源 | `external-sources.mjs`（`syncExternalSource`/`probeExternalSource`/`setExternalSourceEnabled`）、`claude-source.mjs` | 直接复用；默认关闭、静默行为保持 |
| 状态与锁 | `atomic-fs.withFileLockSync`（`timeoutMs`/`staleMs`）、`state.mjs` 限时提交 | 直接复用；DSH 侧不得在 `session/event` 回调里做全量扫描 |

## 8. 施工顺序建议（10 个纵向切片）

| 切片 | 内容 | 独立验收 | 依赖 |
| --- | --- | --- | --- |
| S1 | `hosts/dsh` 骨架 + `packages/dsh` 包 + 生命周期 + `host-context`（本工作树已有 `index/runtime/host-context/events/prompt/tools/status`，待补 `workspaceRoot` 注入与 `session-facts`） | A01、A03 冒烟：装、启、停、卸 | 无 |
| S2 | 事件规范化 + 审计落盘（`session/event` → 事实） | A02：同一批合成事实跑通顺序与去重 | S1 |
| S3 | 记忆五工具（`memory_*`）+ `core/tool-format.mjs` 抽取 + `tool-schema-parity` | B02、B03：五类记忆与兜底各一例 | S2 |
| S4 | 记忆送达（首轮索引 + 情境提醒 + 子会话精简） | B04：预算、去重、压缩后重入 | S3 |
| S5 | 守卫总线 + 安全围栏 + 静默 + 三条时点 | A02、E01、E09：拒绝不被覆盖，超时不阻塞 | S2 |
| S6 | 规则常驻 section + 技能库 `dsh` 宿主 + 9 技能注册 | B08、B09、E09 | S5 |
| S7 | 开发服务器（配置 + supervisor + 5 工具 + 归属认领） | F01、F02、F03 | S3 |
| S8 | 用量与费用（`usage-cost.mjs` + 费率来源 + 预算闸门） | D01、D02、D03 | S2 |
| S9 | 缓存诊断与冷启动闸（`cache-diagnostics.mjs`） | D04、D05 | S8 |
| S10 | 蓝图 + 审查 + 实机验证 + 接力（E03/E04/E05/E06） | E03、E04、E05、E06 | S5、S6 |
| S11 | 洞察与会话视图（C01-C07，随客户端分批） | C01、C03、C07 优先 | S2 |
| S12 | 提炼全链路（H01-H06）+ 双端一致性 | H04、H05、H06、I01 | S4、S8、S10 |

顺序原则：S1-S3 必须连续完成（能装上、能读事件、能记一条记忆）；S5 早于 S10，避免门禁写在无事件可用的骨架上；S12 最后，因为它同时依赖记忆送达、预算闸门与守卫。

## 9. 风险与缺口清单

1. **参数改写不可用**：DSH `tools/pre-execute` 只能 allow/deny/ask/cancel，AG 的 `overwrite`（monitor 模型锁定、角色补填、只读子代理降档）必须降级为 deny + 提示，等价性需 E01/D06 单独说明并写入验收表 3.2。
2. **React 面板替代 `sidebar-panel.js`**：`src/sidecar/sidebar-panel.js`（1431 行）与 `overview-client.js`（3390 行）是 AG DOM 注入，DSH 必须改客户端 slot；`src/ui/*` 可复用数据整形，但挂载、导航、快捷键、通知全要重写。DSH 客户端 slot 的具体键与 API **未核实**。
3. **CDP 全链路不可复刻**：`cdp-bridge.mjs`（4072 行）、`cdp-launcher.mjs`、`relaunch-worker.mjs`、`hub-origin.mjs` 依赖 AG 调试端口与快捷方式修补；DSH 侧只保留「连接健康与能力诊断」（G03），不提供 AG 调试端口修复。
4. **Google 账号与配额**：`quota-sampler`（1981 行）、`host-byok`、`host-privacy`、`pricing-store` 的 Google 来源全部落在 AG 层；DSH 的 D01-D03 依赖「DSH 账户服务/已配置 provider/用户预算」三者中的可用者，缺数据必须显示不可用而不是 0。
5. **AG 原生 swarm 指令**：`rules/AGENTS.md` 第 1-3 节、`skills/swarm-playbook`、`swarm-plan-drift.mjs` 的 `plan.json` 语义需整体映射到 DSH 子代理与 Agent Teams 任务板；`inspectSwarmPlanDrift` 的输入是 AG `plan.json`，DSH 需新 adapter（未实现）。
6. **转录读取路径**：`session-search-fts.mjs:1233`、`friction-collector`、`live-verification-guard`、`relay.countTranscriptCompactions` 均读 AG `transcript.jsonl`；DSH 必须改为 `session/event` + `Session.snapshotEvents`，其中压缩点与「本步是否执行命令」的等价判据**未核实**。
7. **索引代数与双端活跃**：`memory-index.json` 现在是各端 `PLUGIN_DATA` 下的本地文件，无共享代数；A04 的「旧索引不送回已删内容」必须新写，且旧端不发布代数时需要明确最低兼容版本。
8. **静态值迁移**：`DELIVERY_HOST_ID`、`getPluginDataDir` 默认路径、`SKILL_HOST_IDS`、`hosts.antigravity` 默认开启、`MODEL='gemini-4-neon-xhigh'`（`evolution-scheduler.mjs`）、`researchSubagentModel='flash'`、`autoEnableCdp`、115 个设置叶子中的 AG 专属项——逐项参数化是 D1 的主要工作量，任一项漏改都会让 DSH 包带上 AG 语义。
9. **未核实项汇总**：`agent/pre-step` 拒绝后的 `step/end`、`turn/end` 序列；`agent/turn-stopping` 中 steer 的重入次数上限；DSH 技能目录配置键（`customSkillDirs`）；DSH 客户端 slot 与设置页 API；DSH 插件更新通道与多窗口已读；`tool-schema-parity` 所需的两端枚举一致性；`dev_server_*` 依赖的 DSH shell 工具名。
10. **测试基线缺口**：`test/` 实际 197 个文件（验收表记 202），需先补盘点；DSH 侧除 `test/dsh-host.test.mjs` 外的用例尚未编写，I04 的逐项签核表也尚未建立。
11. **两份文档的分工**：DSH 宿主 API 事实以 `docs/plans/dsh-host-api.md` 为唯一来源，本文只写天工侧映射；升级 DSH 后先按该手册第 0 节重核，再回头改本文的「接入点」列，避免两份文档给出不同的接口结论。
