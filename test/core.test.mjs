import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import { spawn } from 'node:child_process';
import {
  classifyLightweightModel,
  composeModelId,
  estimateColdStartCostUsd,
  estimateLightweightRouteSavedUsd,
  getModelPricing,
  isDifferentNormalizedModel,
  isSameNormalizedModel,
  isThirdPartyModel,
  isValidCatalogModelId,
  normalizeModelId
} from '../src/core/models.mjs';
import {
  DEFAULT_SETTINGS,
  loadSettings,
  resetSettings,
  sanitizeSettings,
  saveSettings
} from '../src/core/settings.mjs';
import {
  getRuntimeDir,
  listLiveRuntimeRecords,
  pruneStaleRuntimeRecords,
  requestSidecar,
  stopSidecarInstances
} from '../src/core/sidecar-client.mjs';
import { appendEvent, clearEvents, MAX_EVENTS, readEvents } from '../src/core/events.mjs';
import {
  getRoutingStatsPath,
  readRoutingStats,
  recordLightweightRoute,
  resetRoutingStats,
  sanitizeRoutingStats
} from '../src/core/routing-stats.mjs';
import { getStateKey, getStatePath, hasStateKey, markStateKey } from '../src/core/state.mjs';
import {
  getConversationHierarchy,
  getSwarmChildren,
  MONITOR_NAME_REGEX,
  readLatestGeneration,
  readQuotaSamples,
  resolveSwarmTargetConversationId,
  resolveSwarmTargetMember
} from '../src/core/antigravity-db.mjs';
import { buildGenMetadataBlob, buildStepMetadataBlob } from './helpers/protobuf-fixture.mjs';

test('models: 归一化、-tiered- 处理、3P 判定与思考强度校验', () => {
  assert.equal(normalizeModelId('Gemini 4 Neon (XHigh)'), 'gemini-4-neon-xhigh');
  assert.equal(normalizeModelId('gemini-4-neon-xhigh'), 'gemini-4-neon-xhigh');
  assert.equal(normalizeModelId('Gemini 4 Neon (Extra High)'), 'gemini-4-neon-xhigh');
  assert.equal(normalizeModelId('gemini-4-hydrogen-tiered-high'), 'gemini-4-hydrogen-high');
  assert.equal(normalizeModelId('Gemini 4 Hydrogen (High)'), 'gemini-4-hydrogen-high');
  assert.equal(normalizeModelId('Gemini 3.8 Flash (High)'), 'gemini-3.8-flash-high');
  assert.equal(normalizeModelId('gemini-3-8-flash-low'), 'gemini-3.8-flash-low');
  assert.equal(normalizeModelId('Claude Opus 5.5 (High)'), 'claude-opus-5-5-high');
  assert.equal(normalizeModelId('gemini-4-neon-extrahigh'), 'gemini-4-neon-xhigh');
  assert.equal(normalizeModelId('gemini-4-neon-max'), 'gemini-4-neon-xhigh');
  assert.equal(normalizeModelId('gemini-4-hydrogen-minimal'), 'gemini-4-hydrogen-low');
  assert.equal(normalizeModelId('gemini-4-hydrogen-min'), 'gemini-4-hydrogen-low');
  assert.equal(normalizeModelId('auto'), '');
  assert.equal(normalizeModelId('inherit'), '');

  assert.equal(isSameNormalizedModel('Gemini 4 Hydrogen (High)', 'gemini-4-hydrogen-tiered-high'), true);
  assert.equal(isDifferentNormalizedModel('Gemini 4 Neon (XHigh)', 'gemini-4-hydrogen-tiered-high'), true);
  assert.equal(isDifferentNormalizedModel('Gemini 4 Neon (XHigh)', 'auto'), false);

  assert.equal(normalizeModelId('Orchestrator (Argon)'), 'orchestrator-argon');
  assert.equal(getModelPricing('Orchestrator (Argon)').input, 4.0);
  assert.equal(isDifferentNormalizedModel('Orchestrator (Argon)', 'Orchestrator (Carbon)'), true);

  assert.equal(isThirdPartyModel('claude-opus-5-5-high'), true);
  assert.equal(isThirdPartyModel('GPT-5.2 (High)'), true);
  assert.equal(isThirdPartyModel('3p-fallback'), true);
  assert.equal(isThirdPartyModel('Opus 5.5 (High)'), true);
  assert.equal(isThirdPartyModel('o3-high'), true);
  assert.equal(isThirdPartyModel('o4-mini'), true);
  assert.equal(isThirdPartyModel('gemini-4-neon-xhigh'), false);
  assert.equal(isThirdPartyModel('gemini-4-argon-high'), false);
  assert.equal(isThirdPartyModel('Orchestrator (Argon)'), false);

  assert.equal(isValidCatalogModelId('gemini-4-neon-xhigh'), true);
  assert.equal(isValidCatalogModelId('gemini-4-carbon-high'), true);
  assert.equal(isValidCatalogModelId('gemini-3.8-flash-high'), false, '已下线模型 gemini-3.8-flash 不应再存在于现役目录');
  assert.equal(isValidCatalogModelId('gemini-4-argon-high'), false, '已下线模型 gemini-4-argon 不应再存在于现役目录');
  assert.equal(isValidCatalogModelId('gemini-3.8-flash-xhigh'), false);
  assert.equal(composeModelId('gemini-3.8-flash', 'xhigh'), '');
  assert.equal(composeModelId('gemini-4-carbon', 'xhigh'), 'gemini-4-carbon-high');
  assert.equal(getModelPricing('gemini-3.8-flash-high').input, 0.5);
  assert.equal(getModelPricing('gemini-4-argon-high').input, 4.0);
  assert.equal(getModelPricing('flash').input, 0.5);

  const cost = estimateColdStartCostUsd(200000, 'Gemini 4 Neon (XHigh)');
  assert.equal(cost.uncachedUsd, 0.6);
  assert.equal(cost.cachedUsd, 0.03);
  assert.equal(cost.extraWasteUsd, 0.57);

  // 轻量角色分流分类与相对 Neon 节省额估算
  assert.equal(classifyLightweightModel('gemini-4-hydrogen-xhigh'), 'hydrogen');
  assert.equal(classifyLightweightModel('Gemini 4 Hydrogen (Low)'), 'hydrogen');
  assert.equal(classifyLightweightModel('gemini-3.8-flash-high'), 'flash');
  assert.equal(classifyLightweightModel('flash'), 'flash');
  assert.equal(classifyLightweightModel('flash_lite'), 'flash');
  assert.equal(classifyLightweightModel('flash-lite'), 'flash');
  assert.equal(classifyLightweightModel('gemini-4-neon-xhigh'), null);
  assert.equal(classifyLightweightModel('claude-sonnet-5-5-high'), null);
  assert.equal(classifyLightweightModel('pro'), null);
  assert.equal(classifyLightweightModel('inherit'), null);
  assert.equal(classifyLightweightModel('auto'), null);
  assert.equal(classifyLightweightModel(''), null);

  const savedHydrogen = estimateLightweightRouteSavedUsd('hydrogen', { source: 'swarm_add' });
  const savedFlash = estimateLightweightRouteSavedUsd('flash', { source: 'swarm_add' });
  const savedSubagent = estimateLightweightRouteSavedUsd('flash', { source: 'invoke_subagent' });
  const savedMonitor = estimateLightweightRouteSavedUsd('hydrogen', { source: 'swarm_add', isMonitor: true });
  const savedBatch3 = estimateLightweightRouteSavedUsd('hydrogen', { source: 'swarm_add', count: 3 });
  assert.ok(savedHydrogen > 0 && savedFlash > savedHydrogen);
  assert.ok(savedSubagent > 0 && savedMonitor > 0 && savedMonitor < savedHydrogen);
  assert.equal(savedBatch3, Number((savedHydrogen * 3).toFixed(4)));
  assert.equal(estimateLightweightRouteSavedUsd('neon'), 0);
  assert.equal(estimateLightweightRouteSavedUsd('hydrogen', { count: 0 }), 0);
  assert.equal(estimateLightweightRouteSavedUsd('hydrogen', { count: -2 }), 0);
  assert.equal(estimateLightweightRouteSavedUsd('hydrogen', { count: NaN }), 0);
  assert.equal(estimateLightweightRouteSavedUsd('hydrogen', { count: Infinity }), 0);
  assert.equal(estimateLightweightRouteSavedUsd('hydrogen', { count: false }), 0);
  assert.equal(estimateLightweightRouteSavedUsd('hydrogen', { count: null }), 0);
  assert.equal(estimateLightweightRouteSavedUsd('hydrogen', { count: [3] }), 0);
  assert.equal(estimateLightweightRouteSavedUsd('hydrogen', { count: Symbol('bad') }), 0);
});

test('settings: 深度合并、边界消毒、坏 JSON 回退与无 BOM 原子保存', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-settings-'));
  try {
    // 缺失文件返回默认值，并核对全部 6 个默认角色推荐模型
    const init = loadSettings({ dataDir: dir });
    assert.deepEqual(init, DEFAULT_SETTINGS);
    assert.deepEqual(init.modules.quotaGuard.modelRouting.roles, {
      l1Core: 'gemini-4-neon-xhigh',
      codeReviewer: 'gemini-4-neon-xhigh',
      visualReviewer: 'gemini-4-neon-xhigh',
      l2Worker: 'gemini-4-hydrogen-xhigh',
      fixer: 'gemini-4-hydrogen-xhigh',
      monitor: 'gemini-4-hydrogen-low'
    });

    // 增量 patch 不丢失兄弟键
    const saved = saveSettings({
      modules: {
        quotaGuard: {
          quota: { swarm5hSoftFreezePct: 7 },
          modelRouting: { roles: { monitor: 'gemini-4-hydrogen-medium' } }
        }
      }
    }, { dataDir: dir });
    assert.equal(saved.modules.quotaGuard.quota.swarm5hSoftFreezePct, 7);
    assert.equal(saved.modules.quotaGuard.quota.swarm5hHardWindDownPct, 3);
    assert.equal(saved.modules.quotaGuard.modelRouting.roles.monitor, 'gemini-4-hydrogen-medium');
    assert.equal(saved.modules.quotaGuard.modelRouting.roles.l1Core, 'gemini-4-neon-xhigh');

    // 验证写入的 settings.json 无 BOM
    const rawBuf = readFileSync(join(dir, 'settings.json'));
    assert.notDeepEqual([...rawBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);

    // 越界、非法值与已下线历史模型消毒（自动回落至该角色合法默认）
    const sanitized = sanitizeSettings({
      modules: {
        quotaGuard: {
          quota: { swarm5hSoftFreezePct: 1, swarm5hHardWindDownPct: 4, freshnessMinutes: -5 },
          cacheProtection: { largeCtxSwitchAction: 'invalid_action', coldStartMinCtxTokens: 500 },
          modelRouting: {
            researchSubagentModel: 'bad_val',
            roles: {
              monitor: 'claude-opus-5-5-high',
              codeReviewer: 'gemini-3.8-flash-low',
              l1Core: 'gemini-4-argon-high'
            }
          }
        }
      }
    });
    assert.equal(sanitized.modules.quotaGuard.quota.swarm5hSoftFreezePct, 4);
    assert.equal(sanitized.modules.quotaGuard.quota.freshnessMinutes, 1);
    assert.equal(sanitized.modules.quotaGuard.cacheProtection.largeCtxSwitchAction, 'deny');
    assert.equal(sanitized.modules.quotaGuard.cacheProtection.coldStartMinCtxTokens, 10000);
    assert.equal(sanitized.modules.quotaGuard.modelRouting.researchSubagentModel, 'flash');
    assert.equal(sanitized.modules.quotaGuard.modelRouting.roles.monitor, 'gemini-4-hydrogen-low');
    assert.equal(sanitized.modules.quotaGuard.modelRouting.roles.codeReviewer, 'gemini-4-neon-xhigh');
    assert.equal(sanitized.modules.quotaGuard.modelRouting.roles.l1Core, 'gemini-4-neon-xhigh');

    // 空串 / null / boolean 绝不能被 Number() 静默转成 0，原型污染键被忽略
    const emptyNumSanitized = sanitizeSettings(JSON.parse('{"__proto__":{"polluted":true},"modules":{"quotaGuard":{"quota":{"singleSession5hWindDownPct":"","weeklyWindDownPct":null,"freshnessMinutes":false},"cacheProtection":{"coldStartMinCtxTokens":""}}}}'));
    assert.equal(({}).polluted, undefined);
    assert.equal(emptyNumSanitized.modules.quotaGuard.quota.singleSession5hWindDownPct, 3);
    assert.equal(emptyNumSanitized.modules.quotaGuard.quota.weeklyWindDownPct, 2);
    assert.equal(emptyNumSanitized.modules.quotaGuard.quota.freshnessMinutes, 10);
    assert.equal(emptyNumSanitized.modules.quotaGuard.cacheProtection.coldStartMinCtxTokens, 150000);

    // 验证 weeklySoftFreezePct 默认值、1..30 整数消毒与旧版 maxReviewRounds 自动清洗
    assert.equal(init.modules.quotaGuard.quota.weeklySoftFreezePct, 2);
    assert.equal('maxReviewRounds' in init.modules.quotaGuard.swarmWorkflow, false);

    const weeklyAndLegacy = sanitizeSettings({
      modules: {
        quotaGuard: {
          quota: { weeklySoftFreezePct: 0 },
          swarmWorkflow: { maxReviewRounds: 5, escalationRetryLimit: 3 }
        }
      }
    });
    assert.equal(weeklyAndLegacy.modules.quotaGuard.quota.weeklySoftFreezePct, 1);
    assert.equal('maxReviewRounds' in weeklyAndLegacy.modules.quotaGuard.swarmWorkflow, false);
    assert.equal(weeklyAndLegacy.modules.quotaGuard.swarmWorkflow.escalationRetryLimit, 3);

    assert.equal(
      sanitizeSettings({ modules: { quotaGuard: { quota: { weeklySoftFreezePct: 45 } } } }).modules.quotaGuard.quota.weeklySoftFreezePct,
      30
    );
    assert.equal(
      sanitizeSettings({ modules: { quotaGuard: { quota: { weeklySoftFreezePct: 4.6 } } } }).modules.quotaGuard.quota.weeklySoftFreezePct,
      5
    );
    assert.equal(
      sanitizeSettings({ modules: { quotaGuard: { quota: { weeklySoftFreezePct: '' } } } }).modules.quotaGuard.quota.weeklySoftFreezePct,
      2
    );

    // 坏 JSON Fail-Open 回退默认值
    writeFileSync(join(dir, 'settings.json'), '{not-valid-json', 'utf8');
    assert.deepEqual(loadSettings({ dataDir: dir }), DEFAULT_SETTINGS);

    // 恢复默认
    const reset = resetSettings({ dataDir: dir });
    assert.deepEqual(reset, DEFAULT_SETTINGS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('events & state: 滚动裁剪 200 条、坏行跳过、去重与 TTL 清理', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-events-'));
  try {
    for (let i = 0; i < MAX_EVENTS + 25; i++) {
      appendEvent({
        ts: 1000 + i,
        event: i % 2 === 0 ? 'PreToolUse' : 'PreInvocation',
        rule: 'test_rule',
        action: i % 2 === 0 ? 'deny' : 'terminate',
        reason: `msg-${i}`,
        estimatedSavedUsd: 0.5
      }, { dataDir: dir });
    }
    const all = readEvents({ dataDir: dir });
    assert.equal(all.length, MAX_EVENTS);
    assert.equal(all[0].reason, `msg-${MAX_EVENTS + 24}`);

    const onlyDeny = readEvents({ dataDir: dir, action: 'deny' });
    assert.ok(onlyDeny.every((e) => e.action === 'deny'));

    // 写入损坏行不崩溃
    writeFileSync(join(dir, 'events.jsonl'), '{"ts":10,"event":"Stop"}\nBROKEN_LINE\n', 'utf8');
    assert.equal(readEvents({ dataDir: dir }).length, 1);

    clearEvents({ dataDir: dir });
    assert.equal(readEvents({ dataDir: dir }).length, 0);

    // State 按会话隔离状态文件：多会话并发写入互不覆盖 + 过期清理 + 坏文件 Fail-Open
    const now = 1_700_000_000_000;
    markStateKey('conv-a::cycle::hard', { mode: 'hard' }, { dataDir: dir, now });
    markStateKey('conv-b::cycle::soft', { mode: 'soft' }, { dataDir: dir, now });
    assert.notEqual(getStatePath(dir, 'conv-a::cycle::hard'), getStatePath(dir, 'conv-b::cycle::soft'));
    assert.equal(hasStateKey('conv-a::cycle::hard', { dataDir: dir, now: now + 1000 }), true);
    assert.equal(hasStateKey('conv-b::cycle::soft', { dataDir: dir, now: now + 1000 }), true);
    assert.equal(getStateKey('conv-a::cycle::hard', { dataDir: dir, now: now + 1000 }).mode, 'hard');
    // 超过 7 天过期
    assert.equal(hasStateKey('conv-a::cycle::hard', { dataDir: dir, now: now + 8 * 86400 * 1000 }), false);

    // 坏 state JSON Fail-Open
    writeFileSync(getStatePath(dir, 'conv-a::cycle::hard'), '<<<bad>>>', 'utf8');
    assert.equal(hasStateKey('conv-a::cycle::hard', { dataDir: dir, now }), false);
    assert.equal(hasStateKey('conv-b::cycle::soft', { dataDir: dir, now }), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('antigravity-db: SQLite + Protobuf 读取、排除内置子代理与配额新鲜度 Fail-Open', () => {
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-agy-'));
  try {
    mkdirSync(join(appRoot, 'conversations'), { recursive: true });
    mkdirSync(join(appRoot, 'plugin_data', 'tiangong'), { recursive: true });

    // 构建 conversation_summaries.db
    const sumDb = new DatabaseSync(join(appRoot, 'conversation_summaries.db'));
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id text PRIMARY KEY,
        agent_name text NOT NULL DEFAULT '',
        parent_conversation_id text NOT NULL DEFAULT '',
        killed numeric NOT NULL DEFAULT 0,
        status text NOT NULL DEFAULT '',
        last_modified_time datetime NOT NULL DEFAULT ''
      );
    `);
    const ins = sumDb.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)');
    ins.run('child-research', 'research', 'parent-1', 0, 'IDLE', '2026-11-27 10:00:00');
    ins.run('child-browser', 'browser', 'parent-1', 0, 'IDLE', '2026-11-27 10:01:00');
    ins.run('child-monitor', 'monitor', 'parent-1', 0, 'IDLE', '2026-11-27 10:02:00');
    ins.run('child-worker', 's4-tasks', 'parent-1', 0, 'IDLE', '2026-11-27 10:03:00');
    ins.run('child-rev', 'code-reviewer', 'parent-1', 1, 'IDLE', '2026-11-27 10:04:00');
    ins.run('child-helper', 's4-helper', 'child-worker', 0, 'CASCADE_RUN_STATUS_RUNNING', '2026-11-27 10:05:00');
    ins.run('child-self-run', 'self', 'parent-1', 0, 'CASCADE_RUN_STATUS_RUNNING', '2026-11-27 10:06:00');
    ins.run('child-custom', 'db-migrator', 'parent-1', 0, 'CASCADE_RUN_STATUS_RUNNING', '2026-11-27 10:07:00');
    sumDb.close();

    const customSet = new Set(['db-migrator']);
    const children = getSwarmChildren('parent-1', { appDataDir: appRoot, customSubagentNames: customSet });
    // research / browser / self / 已登记的 db-migrator 均被排除，只保留 3 个真正 Swarm 成员
    assert.equal(children.allWorkers.length, 3);
    assert.equal(children.activeWorkers.length, 2);
    assert.equal(children.hasNonMonitorWorker, true);
    assert.equal(children.hasReviewWorker, true);

    // 验证多层会话树识别：root -> worker -> helper 与子代理身份区分
    const rootTree = getConversationHierarchy('parent-1', { appDataDir: appRoot, customSubagentNames: customSet });
    assert.equal(rootTree.self.kind, 'root');
    assert.equal(rootTree.self.isChild, false);
    assert.equal(rootTree.activeSwarmWorkers.length, 3); // monitor + s4-tasks + s4-helper（二级 helper）
    assert.equal(rootTree.activeSubagents.length, 2); // self(RUNNING) + db-migrator(RUNNING)，不含 IDLE 的 research/browser

    const helperTree = getConversationHierarchy('child-helper', { appDataDir: appRoot, customSubagentNames: customSet });
    assert.equal(helperTree.self.isChild, true);
    assert.equal(helperTree.self.kind, 'swarm_worker');
    assert.equal(helperTree.self.rootConversationId, 'parent-1');
    assert.equal(helperTree.treeHasActiveSwarm, true);

    const customSubTree = getConversationHierarchy('child-custom', { appDataDir: appRoot, customSubagentNames: customSet });
    assert.equal(customSubTree.self.kind, 'subagent');
    assert.equal(customSubTree.self.isReadOnlyOrSandboxed, false);

    const researchTree = getConversationHierarchy('child-research', { appDataDir: appRoot, customSubagentNames: customSet });
    assert.equal(researchTree.self.kind, 'subagent');
    assert.equal(researchTree.self.isReadOnlyOrSandboxed, true);
    assert.equal(resolveSwarmTargetConversationId('parent-1', 's4-tasks', { appDataDir: appRoot }), 'child-worker');
    assert.equal(resolveSwarmTargetConversationId('parent-1', 'coordinator', { appDataDir: appRoot }), 'parent-1');
    // 已 killed 的旧同名 worker 不得被误查（Fail-Open 返回 null）
    assert.equal(resolveSwarmTargetConversationId('parent-1', 'code-reviewer', { appDataDir: appRoot }), null);

    // monitor 名称正则兼容 monitor / monitor-1 / monitor_1 / swarm_monitor
    assert.equal(MONITOR_NAME_REGEX.test('monitor'), true);
    assert.equal(MONITOR_NAME_REGEX.test('monitor_1'), true);
    assert.equal(MONITOR_NAME_REGEX.test('swarm-monitor'), true);
    assert.equal(MONITOR_NAME_REGEX.test('monitoring-tool'), false);

    // 构建 conversations/parent-1.db
    const now = 1_795_795_000_000;
    const convDb = new DatabaseSync(join(appRoot, 'conversations', 'parent-1.db'));
    convDb.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
    convDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      1,
      buildGenMetadataBlob({
        modelName: 'Gemini 4 Neon (XHigh)',
        inputTokens: 12000,
        cacheReadTokens: 168000,
        outputTokens: 500,
        stepIndex: 9
      })
    );
    convDb.prepare('INSERT INTO steps VALUES (?, ?)').run(9, buildStepMetadataBlob(now - 90 * 60000));
    convDb.close();

    const gen = readLatestGeneration('parent-1', { appDataDir: appRoot });
    assert.equal(gen.normalizedModel, 'gemini-4-neon-xhigh');
    assert.equal(gen.ctxTokens, 180000);
    assert.equal(Math.round((now - gen.lastRequestMs) / 60000), 90);

    // 配额样本测试（新鲜 vs 过期 vs 损坏）
    const quotaPath = join(appRoot, 'plugin_data', 'tiangong', 'quota-samples.json');
    writeFileSync(quotaPath, JSON.stringify([
      {
        id: 'user::gemini-5h',
        active: true,
        lastAt: now - 3 * 60000,
        resetTimeMs: now + 3600000,
        checkpoints: [{ atMs: now - 3 * 60000, fraction: 0.045 }]
      },
      {
        id: 'user::gemini-weekly',
        active: true,
        lastAt: now - 25 * 60000,
        resetTimeMs: now + 86400000,
        checkpoints: [{ atMs: now - 25 * 60000, fraction: 0.015 }]
      }
    ]), 'utf8');

    const q = readQuotaSamples({ appDataDir: appRoot, freshnessMinutes: 10, now });
    assert.equal(q.available, true);
    assert.equal(q.fiveHour.remainingPct, 4.5);
    assert.equal(q.fiveHour.fresh, true);
    assert.equal(q.weekly.remainingPct, 1.5);
    assert.equal(q.weekly.fresh, false);

    // fraction: null / "" 必须被拒绝而非转为 0%，且已过 resetTimeMs 的旧窗口必须判定为过期
    writeFileSync(quotaPath, JSON.stringify([
      {
        id: 'user::gemini-5h',
        active: true,
        lastAt: now - 60000,
        resetTimeMs: now - 1000,
        checkpoints: [{ atMs: now - 60000, fraction: 0.01 }]
      },
      {
        id: 'user::gemini-weekly',
        active: true,
        lastAt: now - 60000,
        resetTimeMs: now + 3600000,
        checkpoints: [{ atMs: now - 60000, fraction: null }]
      }
    ]), 'utf8');
    const qEdge = readQuotaSamples({ appDataDir: appRoot, freshnessMinutes: 10, now });
    assert.equal(qEdge.fiveHour.fresh, false, '窗口已重置（now >= resetTimeMs）必须视为过期');
    assert.equal(qEdge.weekly, null, 'fraction: null 不得被转成 0%');

    // 损坏 SQLite 与坏配额 JSON Fail-Open
    writeFileSync(join(appRoot, 'conversations', 'corrupt.db'), 'not-a-sqlite-db');
    assert.equal(readLatestGeneration('corrupt', { appDataDir: appRoot }), null);

    writeFileSync(quotaPath, '{broken-json', 'utf8');
    assert.equal(readQuotaSamples({ appDataDir: appRoot, now }).available, false);

    // 验证 C4（run_workflow 子智能体无父 ID 但 agent_name 非空 -> 判为 subagent）与 M6（嵌套自定义子代理识别）
    const sumDb2 = new DatabaseSync(join(appRoot, 'conversation_summaries.db'));
    sumDb2.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)').run(
      'wf-agent-1', 'self', '', 0, 'CASCADE_RUN_STATUS_RUNNING', '2026-11-27 10:10:00'
    );
    sumDb2.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)').run(
      'real-root-1', '', '', 0, 'CASCADE_RUN_STATUS_RUNNING', '2026-11-27 10:10:00'
    );
    sumDb2.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)').run(
      'nested-custom-1', 'nested-analyzer', 'child-self-run', 0, 'CASCADE_RUN_STATUS_IDLE', '2026-11-27 10:11:00'
    );
    sumDb2.close();

    const wfTree = getConversationHierarchy('wf-agent-1', { appDataDir: appRoot });
    assert.equal(wfTree.self.isChild, true, 'run_workflow 子智能体应识别为非顶层子会话');
    assert.equal(wfTree.self.kind, 'subagent');

    const realRootTree = getConversationHierarchy('real-root-1', { appDataDir: appRoot });
    assert.equal(realRootTree.self.isChild, false);
    assert.equal(realRootTree.self.kind, 'root');

    const nestedResolved = getConversationHierarchy('parent-1', {
      appDataDir: appRoot,
      resolveCustomSubagentNames: (ids) => {
        const s = new Set();
        if (ids.includes('parent-1')) s.add('db-migrator');
        if (ids.includes('child-self-run')) s.add('nested-analyzer');
        return s;
      }
    });
    assert.equal(
      nestedResolved.activeSwarmWorkers.some((w) => w.agentName === 'nested-analyzer'),
      false,
      '由子代理登记的嵌套自定义子代理绝不应被主会话误判为活跃 Swarm worker'
    );

    // 验证 M9：末条 gen_metadata 无 stepIndices（中止/报错）时，向前取上一条有效 gen 的时间戳，不被最新 USER_INPUT 覆盖
    const convDb2 = new DatabaseSync(join(appRoot, 'conversations', 'parent-no-step.db'));
    convDb2.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
    convDb2.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      1,
      buildGenMetadataBlob({ modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 10000, cacheReadTokens: 160000, stepIndex: 5 })
    );
    // 末条 gen 无 stepIndices（使用裸 chat 编码不含 field 2）
    const noStepChat = buildGenMetadataBlob({ modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 10000, cacheReadTokens: 160000, stepIndex: 0 });
    // 删掉末尾两个字节（field 2 varint: 0x10 0x00）模拟真实空 stepIndices
    convDb2.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(2, noStepChat.subarray(0, noStepChat.length - 2));
    convDb2.prepare('INSERT INTO steps VALUES (?, ?)').run(5, buildStepMetadataBlob(now - 90 * 60000));
    convDb2.prepare('INSERT INTO steps VALUES (?, ?)').run(6, buildStepMetadataBlob(now - 1000)); // 刚入库的 USER_INPUT
    convDb2.close();

    const genNoStep = readLatestGeneration('parent-no-step', { appDataDir: appRoot });
    assert.equal(Math.round((now - genNoStep.lastRequestMs) / 60000), 90, '应向前追溯到上次有效模型调用时间，而非最新 USER_INPUT');
  } finally {
    rmSync(appRoot, { recursive: true, force: true });
  }
});

test('并发持久化压测：6 路子进程并发写 events.jsonl 与同会话 customSubagents 零丢失', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-race-'));
  try {
    const startAt = Date.now() + 250;
    const workers = Array.from({ length: 6 }, (_, w) => new Promise((resolveDone, rejectDone) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', `
        import { appendEvent } from './src/core/events.mjs';
        import { recordCustomSubagentType } from './src/modules/quota-guard/helpers.mjs';
        while (Date.now() < ${startAt}) {}
        for (let i = 0; i < 15; i++) {
          appendEvent({ event: 'PreToolUse', rule: 'race', action: 'deny', target: 'w${w}-' + i }, { dataDir: ${JSON.stringify(dir)} });
          recordCustomSubagentType('same-conv', 'ct-${w}-' + i, { dataDir: ${JSON.stringify(dir)} });
        }
      `], { stdio: 'ignore' });
      child.on('error', rejectDone);
      child.on('close', (code) => (code === 0 ? resolveDone() : rejectDone(new Error(`worker exit ${code}`))));
    }));
    await Promise.all(workers);

    const events = readEvents({ dataDir: dir });
    assert.equal(events.length, 90, '6 路并发 90 条事件必须零丢失');
    const rec = getStateKey('same-conv::customSubagents', { dataDir: dir });
    assert.equal(rec?.types?.length, 50, '同会话并发登记自定义子代理应精确保留上限 50 条不丢写');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('routing-stats: 原子累计、坏 JSON Fail-Open、重置与 6 路并发零丢失', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-rstats-'));
  try {
    const empty = readRoutingStats({ dataDir: dir });
    assert.equal(empty.lightweightRoutes, 0);
    assert.equal(empty.estimatedSavedUsd, 0);

    recordLightweightRoute({ family: 'hydrogen', tool: 'swarmAdd', count: 2, estimatedSavedUsd: 0.27, now: 1000 }, { dataDir: dir });
    recordLightweightRoute({ family: 'flash', tool: 'invokeSubagent', count: 1, estimatedSavedUsd: 0.1105, now: 2000 }, { dataDir: dir });
    // 非法家族、工具与非法 count（0 / 负数 / NaN / Infinity / boolean / null / 数组 / 对象 / Symbol）均严格拒绝且不抛错不污染计数
    assert.equal(recordLightweightRoute({ family: 'neon', tool: 'swarmAdd', count: 1, estimatedSavedUsd: 1 }, { dataDir: dir }), null);
    for (const badCount of [0, -3, NaN, Infinity, false, null, '', [3], { valueOf: () => 2 }, Symbol('bad')]) {
      assert.equal(
        recordLightweightRoute({ family: 'hydrogen', tool: 'swarmAdd', count: badCount, estimatedSavedUsd: 0.5 }, { dataDir: dir }),
        null,
        `非法 count (${String(badCount)}) 必须被安全拒绝`
      );
    }

    const afterBasic = readRoutingStats({ dataDir: dir });
    assert.equal(afterBasic.lightweightRoutes, 3);
    assert.equal(afterBasic.byFamily.hydrogen, 2);
    assert.equal(afterBasic.byFamily.flash, 1);
    assert.equal(afterBasic.byTool.swarmAdd, 2);
    assert.equal(afterBasic.byTool.invokeSubagent, 1);
    assert.equal(afterBasic.estimatedSavedUsd, 0.3805);

    // 消毒拒绝 boolean、单元素数组与非对象强转
    const badSanitized = sanitizeRoutingStats({
      lightweightRoutes: [5],
      byFamily: { hydrogen: [2], flash: true },
      byTool: [],
      estimatedSavedUsd: [1.5],
      updatedAt: true
    });
    assert.equal(badSanitized.lightweightRoutes, 0);
    assert.equal(badSanitized.byFamily.hydrogen, 0);
    assert.equal(badSanitized.byFamily.flash, 0);
    assert.equal(badSanitized.byTool.swarmAdd, 0);
    assert.equal(badSanitized.estimatedSavedUsd, 0);
    assert.equal(badSanitized.updatedAt, 0);

    // 无 BOM 验证
    const rawBuf = readFileSync(getRoutingStatsPath(dir));
    assert.notDeepEqual([...rawBuf.subarray(0, 3)], [0xef, 0xbb, 0xbf]);

    // 在非零状态下真实验证 resetRoutingStats 返回值与磁盘清零（防假阳性）
    const resetRes = resetRoutingStats({ dataDir: dir });
    assert.ok(resetRes !== null);
    assert.equal(resetRes.lightweightRoutes, 0);
    assert.equal(resetRes.estimatedSavedUsd, 0);
    const parsedAfterReset = JSON.parse(readFileSync(getRoutingStatsPath(dir), 'utf8'));
    assert.equal(parsedAfterReset.lightweightRoutes, 0);
    assert.equal(readRoutingStats({ dataDir: dir }).lightweightRoutes, 0);

    // 坏 JSON Fail-Open
    writeFileSync(getRoutingStatsPath(dir), '{broken', 'utf8');
    assert.equal(readRoutingStats({ dataDir: dir }).lightweightRoutes, 0);

    // 6 路子进程并发写入压测（每路 10 次 = 60 次零丢计数）
    const startAt = Date.now() + 200;
    const workers = Array.from({ length: 6 }, (_, w) => new Promise((resolveDone, rejectDone) => {
      const fam = w % 2 === 0 ? 'hydrogen' : 'flash';
      const tool = w % 2 === 0 ? 'swarmAdd' : 'invokeSubagent';
      const child = spawn(process.execPath, ['--input-type=module', '-e', `
        import { recordLightweightRoute } from './src/core/routing-stats.mjs';
        while (Date.now() < ${startAt}) {}
        for (let i = 0; i < 10; i++) {
          recordLightweightRoute({ family: ${JSON.stringify(fam)}, tool: ${JSON.stringify(tool)}, count: 1, estimatedSavedUsd: 0.1 }, { dataDir: ${JSON.stringify(dir)} });
        }
      `], { stdio: 'ignore' });
      child.on('error', rejectDone);
      child.on('close', (code) => (code === 0 ? resolveDone() : rejectDone(new Error(`worker exit ${code}`))));
    }));
    await Promise.all(workers);

    const raced = readRoutingStats({ dataDir: dir });
    assert.equal(raced.lightweightRoutes, 60);
    assert.equal(raced.byFamily.hydrogen, 30);
    assert.equal(raced.byFamily.flash, 30);
    assert.equal(raced.byTool.swarmAdd, 30);
    assert.equal(raced.byTool.invokeSubagent, 30);
    assert.equal(raced.estimatedSavedUsd, 6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings: devServers 默认值补齐与数值边界消毒', () => {
  assert.equal(DEFAULT_SETTINGS.schemaVersion, 1);
  assert.deepEqual(DEFAULT_SETTINGS.modules.devServers, {
    enabled: true,
    overviewPanelEnabled: true,
    agentToolsEnabled: true,
    autoEnableCdp: true,
    autoDetectEnabled: true,
    stopOnHostExit: true,
    maxLogLines: 1000,
    readyTimeoutSec: 30,
    showOtherWorkspaces: true
  });

  const sanitized = sanitizeSettings({
    modules: {
      devServers: {
        enabled: false,
        maxLogLines: 999999,
        readyTimeoutSec: 1,
        autoEnableCdp: 'invalid'
      }
    }
  });
  assert.equal(sanitized.modules.devServers.enabled, false);
  assert.equal(sanitized.modules.devServers.maxLogLines, 5000);
  assert.equal(sanitized.modules.devServers.readyTimeoutSec, 5);
  assert.equal(sanitized.modules.devServers.autoEnableCdp, true);
  assert.equal(sanitized.modules.devServers.overviewPanelEnabled, true);
  assert.equal(sanitized.modules.devServers.agentToolsEnabled, true);
  assert.equal(sanitized.modules.devServers.autoDetectEnabled, true);
  assert.equal(sanitized.modules.devServers.stopOnHostExit, true);
  assert.equal(sanitized.modules.devServers.showOtherWorkspaces, true);

  // 下界、上界、四舍五入取整与非法输入回退默认
  const edge = sanitizeSettings({
    modules: {
      devServers: {
        maxLogLines: 50,
        readyTimeoutSec: 999,
        showOtherWorkspaces: false
      }
    }
  });
  assert.equal(edge.modules.devServers.maxLogLines, 100);
  assert.equal(edge.modules.devServers.readyTimeoutSec, 120);
  assert.equal(edge.modules.devServers.showOtherWorkspaces, false);

  const roundedAndBad = sanitizeSettings({
    modules: {
      devServers: {
        maxLogLines: 1234.6,
        readyTimeoutSec: ''
      }
    }
  });
  assert.equal(roundedAndBad.modules.devServers.maxLogLines, 1235);
  assert.equal(roundedAndBad.modules.devServers.readyTimeoutSec, 30);

  const nullBranch = sanitizeSettings({ modules: { devServers: null } });
  assert.deepEqual(nullBranch.modules.devServers, DEFAULT_SETTINGS.modules.devServers);
});

test('sidecar-client: 过期 PID 自动清理、损坏 JSON 容错、记录校验与离线态 Fail-Open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-sc-client-'));
  try {
    const rtDir = getRuntimeDir(dir);
    assert.equal(rtDir, join(dir, 'runtime'));
    mkdirSync(rtDir, { recursive: true });

    // 1. 写入过期记录、当前进程记录、损坏 JSON 与各类非法结构记录
    writeFileSync(
      join(rtDir, '999999-dead.json'),
      JSON.stringify({ id: 'tiangong-bridge', pid: 999999, version: '0.5.0', port: 45123, token: 'a'.repeat(48), startedAt: 100 }),
      'utf8'
    );
    writeFileSync(
      join(rtDir, '888888-self.json'),
      JSON.stringify({ id: 'tiangong-bridge', pid: 888888, version: '0.5.0', port: 45124, token: 'b'.repeat(48), startedAt: 200 }),
      'utf8'
    );
    writeFileSync(join(rtDir, 'corrupt.json'), '{broken-json', 'utf8');
    writeFileSync(
      join(rtDir, 'bad-token.json'),
      JSON.stringify({ id: 'tiangong-bridge', pid: 777777, version: '0.5.0', port: 45125, token: 'TOO_SHORT', startedAt: 300 }),
      'utf8'
    );
    writeFileSync(
      join(rtDir, 'bad-port.json'),
      JSON.stringify({ id: 'tiangong-bridge', pid: 777778, version: '0.5.0', port: 70000, token: 'c'.repeat(48), startedAt: 301 }),
      'utf8'
    );
    writeFileSync(
      join(rtDir, 'wrong-id.json'),
      JSON.stringify({ id: 'other-sidecar', pid: 777779, version: '0.5.0', port: 45126, token: 'd'.repeat(48), startedAt: 302 }),
      'utf8'
    );

    // pruneStaleRuntimeRecords 跳过 currentPid 与损坏 JSON，仅删除死 PID 记录
    const removed = pruneStaleRuntimeRecords(rtDir, {
      currentPid: 888888,
      isAlive: (pid) => pid >= 777777 && pid <= 777779
    });
    assert.equal(removed.length, 1);
    assert.ok(removed[0].endsWith('999999-dead.json'));

    // 非法记录不会被 listLiveRuntimeRecords 采纳
    assert.equal(listLiveRuntimeRecords(dir, { isAlive: (pid) => pid >= 777777 && pid <= 777779 }).length, 0);

    // 全部离线时返回 SIDECAR_UNAVAILABLE
    const emptyDir = mkdtempSync(join(tmpdir(), 'tg-sc-empty-'));
    try {
      const res = await requestSidecar('/health', { dataDir: emptyDir });
      assert.equal(res.ok, false);
      assert.equal(res.status, 0);
      assert.equal(res.code, 'SIDECAR_UNAVAILABLE');
      assert.equal(res.error, '天工 Sidecar 尚未运行，请重启 Antigravity 以激活服务器管理底座。');
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sidecar-client: 多实例按 startedAt 降序回退、Bearer 鉴权头与 stopSidecarInstances onlyIfIdle 语义', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-sc-multi-'));
  try {
    const rtDir = getRuntimeDir(dir);
    mkdirSync(rtDir, { recursive: true });
    const olderToken = 'a'.repeat(48);
    const newerToken = 'f'.repeat(48);
    const busyToken = 'e'.repeat(48);

    writeFileSync(
      join(rtDir, '1001-old.json'),
      JSON.stringify({ id: 'tiangong-bridge', pid: 1001, version: '0.5.0', port: 45101, token: olderToken, startedAt: 1000 }),
      'utf8'
    );
    writeFileSync(
      join(rtDir, '1002-new.json'),
      JSON.stringify({ id: 'tiangong-bridge', pid: 1002, version: '0.5.0', port: 45102, token: newerToken, startedAt: 2000 }),
      'utf8'
    );

    const live = listLiveRuntimeRecords(dir, { isAlive: () => true });
    assert.equal(live.length, 2);
    assert.equal(live[0].pid, 1002);
    assert.equal(live[1].pid, 1001);
    assert.ok(live[0].file.endsWith('1002-new.json'));

    // 新实例连接拒绝 -> 自动回退至旧实例并携带对应 Bearer Token 与 JSON Body
    const attempts = [];
    const fallbackRes = await requestSidecar('/servers/list', {
      method: 'POST',
      body: { workspaceRoot: '/demo/app' },
      dataDir: dir,
      isAlive: () => true,
      fetcher: async (url, init) => {
        attempts.push({ url, method: init.method, auth: init.headers.Authorization, body: init.body, hasSignal: Boolean(init.signal) });
        if (url.includes(':45102')) {
          const err = new Error('connect ECONNREFUSED 127.0.0.1:45102');
          err.code = 'ECONNREFUSED';
          throw err;
        }
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({ servers: ['web'] });
          }
        };
      }
    });
    assert.equal(fallbackRes.ok, true);
    assert.equal(fallbackRes.status, 200);
    assert.deepEqual(fallbackRes.data, { servers: ['web'] });
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].url, 'http://127.0.0.1:45102/servers/list');
    assert.equal(attempts[0].auth, `Bearer ${newerToken}`);
    assert.equal(attempts[0].hasSignal, true);
    assert.equal(attempts[1].url, 'http://127.0.0.1:45101/servers/list');
    assert.equal(attempts[1].auth, `Bearer ${olderToken}`);
    assert.deepEqual(JSON.parse(attempts[1].body), { workspaceRoot: '/demo/app' });

    // HTTP 非 2xx 响应直接透传状态、code 与 error
    const errRes = await requestSidecar('/health', {
      dataDir: dir,
      isAlive: () => true,
      fetcher: async () => ({
        ok: false,
        status: 401,
        async text() {
          return JSON.stringify({ code: 'UNAUTHORIZED', error: '令牌无效' });
        }
      })
    });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.status, 401);
    assert.equal(errRes.code, 'UNAUTHORIZED');
    assert.equal(errRes.error, '令牌无效');

    // 全部不可达返回 SIDECAR_UNAVAILABLE
    const allDeadRes = await requestSidecar('/health', {
      dataDir: dir,
      isAlive: () => true,
      fetcher: async () => {
        throw new Error('ECONNREFUSED');
      }
    });
    assert.equal(allDeadRes.ok, false);
    assert.equal(allDeadRes.status, 0);
    assert.equal(allDeadRes.code, 'SIDECAR_UNAVAILABLE');

    // stopSidecarInstances: onlyIfIdle=true 区分 stopped / skippedBusy，并对离线实例 Fail-Open
    writeFileSync(
      join(rtDir, '1003-busy.json'),
      JSON.stringify({ id: 'tiangong-bridge', pid: 1003, version: '0.5.0', port: 45103, token: busyToken, startedAt: 3000 }),
      'utf8'
    );
    const stopCalls = [];
    const stopRes = await stopSidecarInstances(dir, {
      onlyIfIdle: true,
      isAlive: () => true,
      fetcher: async (url, init) => {
        stopCalls.push({ url, method: init.method, auth: init.headers.Authorization });
        if (url.includes(':45103')) {
          return {
            ok: true,
            status: 200,
            async text() {
              return JSON.stringify({ ok: true, skipped: 'busy', runningCount: 2 });
            }
          };
        }
        if (url.includes(':45102')) {
          return {
            ok: true,
            status: 200,
            async text() {
              return JSON.stringify({ ok: true });
            }
          };
        }
        throw new Error('ECONNREFUSED');
      }
    });
    assert.deepEqual(stopRes, { stopped: 1, skippedBusy: 1 });
    assert.equal(stopCalls.length, 3);
    assert.ok(stopCalls.every((c) => c.method === 'POST' && c.url.endsWith('/runtime/stop?onlyIfIdle=1')));
    assert.equal(stopCalls[0].auth, `Bearer ${busyToken}`);

    // onlyIfIdle=false 时不附加查询参数
    const forceUrls = [];
    await stopSidecarInstances(dir, {
      onlyIfIdle: false,
      isAlive: () => true,
      fetcher: async (url) => {
        forceUrls.push(url);
        return { ok: true, status: 200, async text() { return '{"ok":true}'; } };
      }
    });
    assert.ok(forceUrls.every((u) => u.endsWith('/runtime/stop')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('monitor 清理与会话树口径: settings 不含 autoMonitorEnabled 且孤立 monitor 不计入活跃多代理', () => {
  const sanitized = sanitizeSettings({
    modules: {
      quotaGuard: {
        swarmWorkflow: {
          autoMonitorEnabled: false,
          autoReviewLoopEnabled: true
        }
      }
    }
  });
  assert.equal('autoMonitorEnabled' in sanitized.modules.quotaGuard.swarmWorkflow, false);

  const root = mkdtempSync(join(tmpdir(), 'tg-monitor-tree-'));
  try {
    const dbPath = join(root, 'conversation_summaries.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        agent_name TEXT,
        parent_conversation_id TEXT,
        killed INTEGER DEFAULT 0,
        status TEXT
      )
    `);
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run('c-root', '', '', 0, 'CASCADE_RUN_STATUS_RUNNING');
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run('c-impl', 'l2-worker', 'c-root', 1, 'CASCADE_RUN_STATUS_IDLE');
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)').run('c-mon', 'monitor', 'c-root', 0, 'CASCADE_RUN_STATUS_IDLE');
    db.close();

    const rootHierarchy = getConversationHierarchy('c-root', { appDataDir: root });
    assert.equal(rootHierarchy.self.isMonitor, false);
    assert.equal(rootHierarchy.activeSwarmWorkers.length, 1);
    assert.equal(rootHierarchy.activeSwarmWorkers[0].agentName, 'monitor');
    assert.deepEqual(rootHierarchy.activeNonMonitorSwarmWorkers, []);
    assert.equal(rootHierarchy.hasActiveMultiAgent, false);
    assert.equal(rootHierarchy.treeHasActiveSwarm, false);

    const monHierarchy = getConversationHierarchy('c-mon', { appDataDir: root });
    assert.equal(monHierarchy.self.isMonitor, true);
    assert.equal(monHierarchy.hasActiveMultiAgent, false);
    assert.equal(monHierarchy.treeHasActiveSwarm, false);

    const target = resolveSwarmTargetMember('c-root', 'monitor', { appDataDir: root });
    assert.equal(target?.conversationId, 'c-mon');

    for (const valid of ['monitor', 'monitor_1', 'monitor-2', 'swarm-monitor', 'swarm_monitor']) {
      assert.equal(MONITOR_NAME_REGEX.test(valid), true, `expected ${valid} to match MONITOR_NAME_REGEX`);
    }
    for (const invalid of ['monitoring-tool', 'monitor-cleanup', 'monitor-reviewer']) {
      assert.equal(MONITOR_NAME_REGEX.test(invalid), false, `expected ${invalid} not to match MONITOR_NAME_REGEX`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
