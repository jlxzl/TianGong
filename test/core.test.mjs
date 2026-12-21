import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

import { spawn } from 'node:child_process';
import {
  classifyLightweightModel,
  composeModelId,
  estimateColdStartCostUsd,
  estimateLightweightRouteSavedUsd,
  estimateUsageCostUsd,
  formatHostSubagentModelArg,
  getModelPricing,
  isDifferentNormalizedModel,
  isOrchestratorModelId,
  isSameNormalizedModel,
  isThirdPartyModel,
  isValidCatalogModelId,
  isValidSubagentTargetModel,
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
  detectHostHideAccountEmail,
  isHostPrivacyFlagKey,
  parseHostPrivacyBool
} from '../src/core/host-privacy.mjs';
import {
  CACHE_DROP_CAUSES,
  CACHE_DROP_LABELS,
  clampInt,
  CONTEXT_CATEGORY_META,
  CONTEXT_LEDGER_VERSION,
  estimateImageTokensByDimensions,
  estimateTextTokens,
  EXPECTED_CACHE_DROP_CAUSES,
  formatLocalDateKey,
  INSIGHTS_EVENT_LABELS,
  INSIGHTS_EVENT_TYPES,
  INSIGHTS_RANGES,
  INSIGHTS_RPC_METHODS,
  INSIGHTS_SCHEMA_VERSION,
  INSIGHTS_SORTS,
  isExpectedCacheDropCause,
  MAX_PREVIEW_FILE_BYTES,
  MAX_PREVIEW_IMAGE_BYTES,
  extractCommandProgram,
  isSafeConversationId,
  parseImageDimensionsFromBuffer,
  parseWorkspaceUri,
  PREFIX_FINGERPRINT_VERSION,
  resolveToolSourceLabel,
  sanitizeDateKey,
  sanitizeInsightsCoverage,
  sanitizeInsightsRange,
  sanitizeInsightsSort,
  sanitizeOverviewPick
} from '../src/core/insights-contract.mjs';
import { durationMs } from '../src/core/protobuf.mjs';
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
  decodeGenerationMetadata,
  decodeStepTimings,
  getConversationHierarchy,
  getSwarmChildren,
  isSwarmSystemRoleName,
  MONITOR_NAME_REGEX,
  NARRATOR_NAME_REGEX,
  readConversationChildCounts,
  readConversationFamilySummaries,
  readConversationGenerations,
  readConversationSteps,
  readConversationSummaries,
  readLatestGeneration,
  readQuotaSamples,
  resolveSwarmTargetConversationId,
  resolveSwarmTargetMember,
  statSqliteWatermark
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

  // 轻量角色分流分类与相对 Neon 节省额估算（含 Helium）
  assert.equal(classifyLightweightModel('gemini-4-hydrogen-xhigh'), 'hydrogen');
  assert.equal(classifyLightweightModel('Gemini 4 Hydrogen (Low)'), 'hydrogen');
  assert.equal(classifyLightweightModel('Gemini Hydrogen (High)'), 'hydrogen');
  assert.equal(classifyLightweightModel('gemini-helium-high'), 'helium');
  assert.equal(classifyLightweightModel('Gemini Helium (XHigh)'), 'helium');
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

  // 无版本号短名归一、子代理目标校验（拒绝抽象档位/3P/Orchestrator）与宿主枚举串格式化
  assert.equal(normalizeModelId('Gemini Neon (High)'), 'gemini-4-neon-high');
  assert.equal(normalizeModelId('Gemini Hydrogen (Low)'), 'gemini-4-hydrogen-low');
  assert.equal(normalizeModelId('Gemini Carbon (Medium)'), 'gemini-4-carbon-medium');
  assert.equal(normalizeModelId('Gemini Helium (High)'), 'gemini-helium-high');
  assert.equal(normalizeModelId('Gemini 4 Helium (XHigh)'), 'gemini-helium-xhigh');
  assert.equal(normalizeModelId('openrouter/gemini-carbon'), 'openrouter/gemini-carbon');
  assert.equal(isOrchestratorModelId('gemini-pro-orchestrator-neon-high'), true);
  assert.equal(isOrchestratorModelId('gemini-helium-high'), false);
  assert.equal(isValidSubagentTargetModel('gemini-helium-high'), true);
  assert.equal(isValidSubagentTargetModel('Gemini Helium (XHigh)'), true);
  assert.equal(isValidSubagentTargetModel('gemini-4-neon-high'), true);
  assert.equal(isValidSubagentTargetModel('flash'), false);
  assert.equal(isValidSubagentTargetModel('pro'), false);
  assert.equal(isValidSubagentTargetModel('inherit'), false);
  assert.equal(isValidSubagentTargetModel('claude-opus-5-5-high'), false);
  assert.equal(isValidSubagentTargetModel('gemini-pro-orchestrator-high'), false);
  assert.equal(formatHostSubagentModelArg('gemini-helium-high'), 'Gemini Helium (High)');
  assert.equal(formatHostSubagentModelArg('gemini-helium-xhigh'), 'Gemini Helium (XHigh)');
  assert.equal(formatHostSubagentModelArg('gemini-4-neon-high'), 'Gemini Neon (High)');
  assert.equal(formatHostSubagentModelArg('gemini-4-hydrogen-low'), 'Gemini Hydrogen (Low)');
  assert.equal(formatHostSubagentModelArg('gemini-4-carbon-medium'), 'Gemini Carbon (Medium)');

  // 动态目录缓存带非强度括号（如 Preview）仍须正确拼接思考强度，已带强度括号不重复拼接
  const dynCatDir = mkdtempSync(join(tmpdir(), 'tg-host-arg-cat-'));
  try {
    writeFileSync(join(dynCatDir, 'model-catalog-cache.json'), JSON.stringify({
      schemaVersion: 1,
      fetchedAt: Date.now(),
      source: 'ls',
      models: [
        { id: 'gemini-4-neon', label: 'Gemini 4 Neon (Preview)', efforts: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'gemini-helium', label: 'Gemini Helium (High)', efforts: ['low', 'medium', 'high', 'xhigh'] }
      ]
    }), 'utf8');
    assert.equal(formatHostSubagentModelArg('gemini-4-neon-high', { dataDir: dynCatDir }), 'Gemini 4 Neon (Preview) (High)');
    assert.equal(formatHostSubagentModelArg('gemini-helium-high', { dataDir: dynCatDir }), 'Gemini Helium (High)');
  } finally {
    rmSync(dynCatDir, { recursive: true, force: true });
  }

  const savedHelium = estimateLightweightRouteSavedUsd('helium', { source: 'invoke_subagent' });
  const savedHydrogen = estimateLightweightRouteSavedUsd('hydrogen', { source: 'swarm_add' });
  const savedFlash = estimateLightweightRouteSavedUsd('flash', { source: 'swarm_add' });
  const savedSubagent = estimateLightweightRouteSavedUsd('flash', { source: 'invoke_subagent' });
  const savedMonitor = estimateLightweightRouteSavedUsd('hydrogen', { source: 'swarm_add', isMonitor: true });
  const savedBatch3 = estimateLightweightRouteSavedUsd('hydrogen', { source: 'swarm_add', count: 3 });
  assert.ok(savedHelium > 0);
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
    // 缺失文件返回默认值，并核对全部 7 个默认角色推荐模型
    const init = loadSettings({ dataDir: dir });
    assert.deepEqual(init, DEFAULT_SETTINGS);
    assert.deepEqual(init.modules.quotaGuard.modelRouting.roles, {
      l1Core: 'gemini-4-neon-xhigh',
      codeReviewer: 'gemini-4-neon-xhigh',
      lightReviewer: 'gemini-helium-xhigh',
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
    assert.equal(sanitized.modules.quotaGuard.modelRouting.researchSubagentModel, 'gemini-helium-high');
    assert.equal(sanitized.modules.quotaGuard.modelRouting.overrideSubagentFlash, true);
    // 旧配置中遗留的抽象档位 flash/pro/inherit 自动迁移至默认具名模型，3P 与 Orchestrator 同样拒绝并回落
    for (const legacyOrBad of ['flash', 'flash_lite', 'pro', 'inherit', 'claude-sonnet-5-5-high', 'gemini-pro-orchestrator-high']) {
      const s = sanitizeSettings({ modules: { quotaGuard: { modelRouting: { researchSubagentModel: legacyOrBad } } } });
      assert.equal(s.modules.quotaGuard.modelRouting.researchSubagentModel, 'gemini-helium-high');
    }
    const validSubModel = sanitizeSettings({
      modules: { quotaGuard: { modelRouting: { researchSubagentModel: 'Gemini Helium (XHigh)', overrideSubagentFlash: false } } }
    });
    assert.equal(validSubModel.modules.quotaGuard.modelRouting.researchSubagentModel, 'gemini-helium-xhigh');
    assert.equal(validSubModel.modules.quotaGuard.modelRouting.overrideSubagentFlash, false);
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

    // 验证 weeklySoftFreezePct 默认值、1..30 整数消毒、planDrift 配置消毒与旧版 maxReviewRounds 自动清洗
    assert.equal(init.modules.quotaGuard.quota.weeklySoftFreezePct, 2);
    assert.equal('maxReviewRounds' in init.modules.quotaGuard.swarmWorkflow, false);
    assert.equal(init.modules.quotaGuard.swarmWorkflow.planDriftReminderEnabled, true);
    assert.equal(init.modules.quotaGuard.swarmWorkflow.planDriftMinMissingWorkers, 2);

    const weeklyAndLegacy = sanitizeSettings({
      modules: {
        quotaGuard: {
          quota: { weeklySoftFreezePct: 0 },
          swarmWorkflow: {
            maxReviewRounds: 5,
            escalationRetryLimit: 3,
            planDriftReminderEnabled: false,
            planDriftMinMissingWorkers: 0
          }
        }
      }
    });
    assert.equal(weeklyAndLegacy.modules.quotaGuard.quota.weeklySoftFreezePct, 1);
    assert.equal('maxReviewRounds' in weeklyAndLegacy.modules.quotaGuard.swarmWorkflow, false);
    assert.equal(weeklyAndLegacy.modules.quotaGuard.swarmWorkflow.escalationRetryLimit, 3);
    assert.equal(weeklyAndLegacy.modules.quotaGuard.swarmWorkflow.planDriftReminderEnabled, false);
    assert.equal(weeklyAndLegacy.modules.quotaGuard.swarmWorkflow.planDriftMinMissingWorkers, 1);
    assert.equal(
      sanitizeSettings({ modules: { quotaGuard: { swarmWorkflow: { planDriftMinMissingWorkers: 99 } } } })
        .modules.quotaGuard.swarmWorkflow.planDriftMinMissingWorkers,
      20
    );
    assert.equal(
      sanitizeSettings({ modules: { quotaGuard: { swarmWorkflow: { planDriftMinMissingWorkers: '' } } } })
        .modules.quotaGuard.swarmWorkflow.planDriftMinMissingWorkers,
      2
    );

    // 验证 swarmWorkflow 与 sessionRelay 质量优先默认值及上下界/联动消毒
    assert.equal(init.modules.quotaGuard.swarmWorkflow.requireBlueprintGate, true);
    assert.equal(init.modules.quotaGuard.sessionRelay.enabled, true);
    assert.equal(init.modules.quotaGuard.sessionRelay.ctxThresholdTokens, 300000);
    assert.equal(init.modules.quotaGuard.sessionRelay.finalItemMaxCtxTokens, 380000);
    assert.equal(init.modules.quotaGuard.sessionRelay.maxCompactions, 1);
    assert.equal(init.modules.quotaGuard.sessionRelay.maxWorkers, 35);
    assert.equal(init.modules.quotaGuard.sessionRelay.maxHops, 10);
    assert.equal(init.modules.quotaGuard.sessionRelay.confirmRunningTimeoutSec, 15);

    const relaySanitized = sanitizeSettings({
      modules: {
        quotaGuard: {
          sessionRelay: {
            enabled: false,
            ctxThresholdTokens: 320000,
            finalItemMaxCtxTokens: 200000,
            maxCompactions: 99,
            maxWorkers: -5,
            maxHops: 0,
            confirmRunningTimeoutSec: 1
          }
        }
      }
    });
    assert.equal(relaySanitized.modules.quotaGuard.sessionRelay.enabled, false);
    assert.equal(relaySanitized.modules.quotaGuard.sessionRelay.ctxThresholdTokens, 320000);
    assert.equal(relaySanitized.modules.quotaGuard.sessionRelay.finalItemMaxCtxTokens, 320000);
    assert.equal(relaySanitized.modules.quotaGuard.sessionRelay.maxCompactions, 5);
    assert.equal(relaySanitized.modules.quotaGuard.sessionRelay.maxWorkers, 0);
    assert.equal(relaySanitized.modules.quotaGuard.sessionRelay.maxHops, 1);
    assert.equal(relaySanitized.modules.quotaGuard.sessionRelay.confirmRunningTimeoutSec, 3);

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
    recordLightweightRoute({ family: 'helium', tool: 'invokeSubagent', count: 2, estimatedSavedUsd: 0.15, now: 1500 }, { dataDir: dir });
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
    assert.equal(afterBasic.lightweightRoutes, 5);
    assert.equal(afterBasic.byFamily.hydrogen, 2);
    assert.equal(afterBasic.byFamily.helium, 2);
    assert.equal(afterBasic.byFamily.flash, 1);
    assert.equal(afterBasic.byTool.swarmAdd, 2);
    assert.equal(afterBasic.byTool.invokeSubagent, 3);
    assert.equal(afterBasic.estimatedSavedUsd, 0.5305);

    // 消毒拒绝 boolean、单元素数组与非对象强转（兼容缺 helium 字段的旧档）
    const badSanitized = sanitizeRoutingStats({
      lightweightRoutes: [5],
      byFamily: { hydrogen: [2], helium: 'x', flash: true },
      byTool: [],
      estimatedSavedUsd: [1.5],
      updatedAt: true
    });
    assert.equal(badSanitized.lightweightRoutes, 0);
    assert.equal(badSanitized.byFamily.hydrogen, 0);
    assert.equal(badSanitized.byFamily.helium, 0);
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
    // 只校验并发下不丢更新：机器负载过高导致的取锁超时（函数返回 null）由子进程重试，重试耗尽才以退出码 3 报错
    const startAt = Date.now() + 200;
    const workers = Array.from({ length: 6 }, (_, w) => new Promise((resolveDone, rejectDone) => {
      const fam = w % 2 === 0 ? 'hydrogen' : 'flash';
      const tool = w % 2 === 0 ? 'swarmAdd' : 'invokeSubagent';
      const child = spawn(process.execPath, ['--input-type=module', '-e', `
        import { recordLightweightRoute } from './src/core/routing-stats.mjs';
        while (Date.now() < ${startAt}) {}
        for (let i = 0; i < 10; i++) {
          let res = null;
          for (let attempt = 0; attempt < 40 && res === null; attempt++) {
            res = recordLightweightRoute({ family: ${JSON.stringify(fam)}, tool: ${JSON.stringify(tool)}, count: 1, estimatedSavedUsd: 0.1 }, { dataDir: ${JSON.stringify(dir)} });
          }
          if (res === null) process.exit(3);
        }
      `], { stdio: 'ignore' });
      child.on('error', rejectDone);
      child.on('close', (code) => (code === 0 ? resolveDone() : rejectDone(new Error(`worker exit ${code}${code === 3 ? '（取锁重试耗尽）' : ''}`))));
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
  assert.equal(DEFAULT_SETTINGS.schemaVersion, 7);
  assert.deepEqual(DEFAULT_SETTINGS.modules.quotaGuard.dailyReview, {
    enabled: true,
    commitGateEnabled: true,
    stopGateEnabled: true,
    minSubstantiveFiles: 3,
    minChangedLines: 60,
    maxInterceptsPerBatch: 2
  });
  const sanitizedDr = sanitizeSettings({
    modules: {
      quotaGuard: {
        dailyReview: {
          enabled: false,
          commitGateEnabled: 'invalid',
          minSubstantiveFiles: 0,
          minChangedLines: 99999,
          maxInterceptsPerBatch: 99
        }
      }
    }
  });
  assert.equal(sanitizedDr.modules.quotaGuard.dailyReview.enabled, false);
  assert.equal(sanitizedDr.modules.quotaGuard.dailyReview.commitGateEnabled, true);
  assert.equal(sanitizedDr.modules.quotaGuard.dailyReview.stopGateEnabled, true);
  assert.equal(sanitizedDr.modules.quotaGuard.dailyReview.minSubstantiveFiles, 1);
  assert.equal(sanitizedDr.modules.quotaGuard.dailyReview.minChangedLines, 5000);
  assert.equal(sanitizedDr.modules.quotaGuard.dailyReview.maxInterceptsPerBatch, 5);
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

test('insights-contract: 常量冻结、文本 Token 估算、工作区 URI 归一化与纯工具函数', () => {
  assert.equal(INSIGHTS_SCHEMA_VERSION, 1);
  assert.equal(PREFIX_FINGERPRINT_VERSION, 1);
  assert.equal(CONTEXT_LEDGER_VERSION, 1);
  assert.equal(MAX_PREVIEW_FILE_BYTES, 512 * 1024);
  assert.equal(MAX_PREVIEW_IMAGE_BYTES, 4 * 1024 * 1024);
  assert.deepEqual(INSIGHTS_RANGES, ['cycle', 'prev_cycle', '1d', '7d', '30d']);
  assert.deepEqual(INSIGHTS_SORTS, ['recent', 'tokens', 'context', 'drops', 'cost']);
  assert.deepEqual(INSIGHTS_RPC_METHODS, {
    overview: 'insights.overview',
    session: 'insights.session',
    stepDetail: 'insights.stepDetail',
    fleet: 'insights.fleet',
    previewFile: 'insights.previewFile',
    sessionDelta: 'insights.sessionDelta',
    sessionHistory: 'insights.sessionHistory',
    sessionOverviewCard: 'insights.sessionOverviewCard',
    searchSessions: 'insights.searchSessions',
    searchStatus: 'insights.searchStatus'
  });

  // 预期/已归因缓存重建诱因 vs 未明异常
  assert.equal(EXPECTED_CACHE_DROP_CAUSES.length, 11);
  assert.equal(isExpectedCacheDropCause('prefix_rule_changed'), true);
  assert.equal(isExpectedCacheDropCause('image_attachment'), true);
  assert.equal(isExpectedCacheDropCause('fork_cold_start'), true);
  assert.equal(isExpectedCacheDropCause('upstream_eviction'), false);

  // 新增日期/覆盖/pick/图片尺寸与工具来源纯函数校验
  assert.equal(sanitizeDateKey('2026-12-01'), '2026-12-01');
  assert.equal(sanitizeDateKey('2026-02-31'), '');
  assert.equal(sanitizeInsightsCoverage('ACTIVE'), 'active');
  assert.equal(sanitizeInsightsCoverage('bad', 'all'), 'all');
  assert.deepEqual(sanitizeOverviewPick({ field: 'Tool', value: 'read_file' }), { field: 'tool', value: 'read_file' });
  assert.equal(sanitizeOverviewPick({ field: 'unknown', value: 'x' }), null);

  const pngHeader = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngHeader, 0);
  pngHeader.writeUInt32BE(1536, 16);
  pngHeader.writeUInt32BE(768, 20);
  assert.deepEqual(parseImageDimensionsFromBuffer(pngHeader), { width: 1536, height: 768, format: 'png' });
  assert.equal(estimateImageTokensByDimensions(300, 200), 258);
  assert.equal(estimateImageTokensByDimensions(1536, 768), 516);
  assert.equal(estimateImageTokensByDimensions(0, 0), 1200);
  assert.equal(resolveToolSourceLabel('read_file'), '内置');
  assert.equal(resolveToolSourceLabel('mcp_agy-fast_fast_batch_search', { mcpServers: ['agy-fast_fast'] }), 'MCP:agy-fast_fast');

  // 全部 12 类缓存掉 0 诱因均有非空中文标签
  assert.equal(CACHE_DROP_CAUSES.length, 12);
  for (const cause of CACHE_DROP_CAUSES) {
    assert.equal(typeof CACHE_DROP_LABELS[cause], 'string');
    assert.ok(CACHE_DROP_LABELS[cause].length > 0, `缺少缓存重建标签：${cause}`);
  }

  // 全部 10 类上下文构成元数据顺序与键名一致
  assert.deepEqual(
    CONTEXT_CATEGORY_META.map((c) => c.key),
    ['prefixLocal', 'prefixHost', 'user', 'system', 'skills', 'thinking', 'answer', 'tools', 'media', 'free']
  );
  assert.ok(CONTEXT_CATEGORY_META.every((c) => Boolean(c.label && c.tone)));

  // 全部 8 类洞察事件类型均有标签
  assert.deepEqual(INSIGHTS_EVENT_TYPES, [
    'cache_drop',
    'compaction',
    'model_switch',
    'skill_load',
    'subagent_spawn',
    'prefix_change',
    'settings_change',
    'fork_branch'
  ]);
  for (const evType of INSIGHTS_EVENT_TYPES) {
    assert.ok(typeof INSIGHTS_EVENT_LABELS[evType] === 'string' && INSIGHTS_EVENT_LABELS[evType].length > 0);
  }

  // estimateTextTokens: CJK * 1.15 + other / 3.8 向上取整
  assert.equal(estimateTextTokens(''), 0);
  assert.equal(estimateTextTokens(null), 0);
  assert.equal(estimateTextTokens(undefined), 0);
  assert.equal(estimateTextTokens('hello'), Math.ceil(5 / 3.8));
  assert.equal(estimateTextTokens('天工'), Math.ceil(2 * 1.15));
  assert.equal(estimateTextTokens('天工 demo'), Math.ceil(2 * 1.15 + 5 / 3.8));

  // parseWorkspaceUri: file:///、file://localhost/、vscode-remote:// 与普通本地路径
  assert.deepEqual(parseWorkspaceUri('file:///d%3A/demo/my-app'), { name: 'my-app', path: 'D:/demo/my-app' });
  assert.deepEqual(parseWorkspaceUri('file:///D:/demo/my%20app/'), { name: 'my app', path: 'D:/demo/my app' });
  assert.deepEqual(parseWorkspaceUri('file://localhost/c%3A/work/proj'), { name: 'proj', path: 'C:/work/proj' });
  assert.deepEqual(parseWorkspaceUri('file:///Users/dev/project'), { name: 'project', path: '/Users/dev/project' });
  assert.deepEqual(parseWorkspaceUri('vscode-remote://wsl%2Bubuntu/home/dev/repo/'), { name: 'repo', path: '/home/dev/repo' });
  assert.deepEqual(parseWorkspaceUri('vscode-remote://ssh-remote%2Bprod/srv/web'), { name: 'web', path: '/srv/web' });
  assert.deepEqual(parseWorkspaceUri('D:\\work\\sample\\'), { name: 'sample', path: 'D:/work/sample' });
  assert.deepEqual(parseWorkspaceUri('file:///'), { name: '/', path: '/' });
  assert.deepEqual(parseWorkspaceUri(''), { name: '', path: '' });
  assert.deepEqual(parseWorkspaceUri(null), { name: '', path: '' });

  // sanitizeInsightsRange / sanitizeInsightsSort / clampInt
  assert.equal(sanitizeInsightsRange('cycle'), 'cycle');
  assert.equal(sanitizeInsightsRange(' PREV_CYCLE '), 'prev_cycle');
  assert.equal(sanitizeInsightsRange('1d'), '1d');
  assert.equal(sanitizeInsightsRange(' 30D '), '30d');
  assert.equal(sanitizeInsightsRange('90d'), 'cycle');
  assert.equal(sanitizeInsightsRange(null, '1d'), '1d');

  assert.equal(sanitizeInsightsSort('cost'), 'cost');
  assert.equal(sanitizeInsightsSort(' DROPS '), 'drops');
  assert.equal(sanitizeInsightsSort('invalid'), 'recent');
  assert.equal(sanitizeInsightsSort(undefined, 'tokens'), 'tokens');

  assert.equal(clampInt(42, 10, 1, 100), 42);
  assert.equal(clampInt(12.6, 10, 1, 100), 13);
  assert.equal(clampInt(-5, 10, 1, 100), 1);
  assert.equal(clampInt(999, 10, 1, 100), 100);
  for (const bad of [null, undefined, false, true, '', '   ', NaN, Infinity, [5], {}, Symbol('x')]) {
    assert.equal(clampInt(bad, 10, 1, 100), 10);
  }

  // formatLocalDateKey: 按本地时区输出 YYYY-MM-DD（验证凌晨跨 UTC 日界不漂移）
  const localMidnight = new Date(2026, 11, 1, 0, 15, 0).getTime();
  assert.equal(formatLocalDateKey(localMidnight), '2026-12-01');
  assert.equal(formatLocalDateKey(new Date(2026, 0, 5, 23, 59, 0)), '2026-01-05');
  assert.equal(formatLocalDateKey(NaN), '');
  assert.equal(formatLocalDateKey(null), '');
  assert.equal(formatLocalDateKey(''), '');
});

test('models: estimateUsageCostUsd 费用拆分精度与边界安全', () => {
  const neon = estimateUsageCostUsd({
    inputTokens: 100_000,
    cacheReadTokens: 200_000,
    outputTokens: 10_000,
    model: 'Gemini 4 Neon (XHigh)'
  });
  assert.deepEqual(neon, {
    inputUsd: 0.3,
    cacheUsd: 0.03,
    outputUsd: 0.15,
    totalUsd: 0.48
  });

  const hydrogen = estimateUsageCostUsd({
    inputTokens: 1_000,
    cacheReadTokens: 10_000,
    outputTokens: 500,
    model: 'gemini-4-hydrogen-high'
  });
  assert.deepEqual(hydrogen, {
    inputUsd: 0.0015,
    cacheUsd: 0.00075,
    outputUsd: 0.00375,
    totalUsd: 0.006
  });

  const flash = estimateUsageCostUsd({
    inputTokens: 200_000,
    cacheReadTokens: 0,
    outputTokens: 100_000,
    model: 'gemini-3.8-flash-high'
  });
  assert.deepEqual(flash, {
    inputUsd: 0.1,
    cacheUsd: 0,
    outputUsd: 0.3,
    totalUsd: 0.4
  });

  // 零值与非法输入安全回退 0
  assert.deepEqual(estimateUsageCostUsd(), { inputUsd: 0, cacheUsd: 0, outputUsd: 0, totalUsd: 0 });
  assert.deepEqual(
    estimateUsageCostUsd({ inputTokens: -100, cacheReadTokens: '', outputTokens: null, model: '' }),
    { inputUsd: 0, cacheUsd: 0, outputUsd: 0, totalUsd: 0 }
  );
});

test('settings: modules.insights 默认配置、白名单消毒与增量保存', () => {
  assert.deepEqual(DEFAULT_SETTINGS.modules.insights, {
    enabled: true,
    sessionTabsEnabled: true,
    resetTabOnConversationChange: true,
    fleetTabVisibility: 'always',
    defaultOverviewRange: 'cycle',
    defaultTimelineGranularity: 'turn',
    defaultTimelineMode: 'total',
    contextPlacement: 'all',
    overviewAutoSteps: 200,
    defaultDeltaBase: 'turn',
    defaultToolSort: 'size',
    defaultFileSort: 'count',
    contextJumpEnabled: true,
    contextModalShortcut: 'Ctrl+Alt+K',
    accountEmailPrivacy: 'auto',
    numberFormat: 'en',
    reminders: {
      titleBadgeEnabled: true,
      systemNotificationEnabled: false,
      cacheIdleLeadMinutes: 8,
      cooldownSec: 60
    },
    search: {
      enabled: true,
      indexClaudeHistory: false
    }
  });

  const valid = sanitizeSettings({
    modules: {
      quotaGuard: {
        cacheProtection: {
          exemptAutomationColdStart: false
        }
      },
      insights: {
        enabled: false,
        sessionTabsEnabled: false,
        resetTabOnConversationChange: false,
        fleetTabVisibility: 'when-children',
        defaultOverviewRange: '30d',
        defaultTimelineGranularity: 'step',
        defaultTimelineMode: 'delta',
        contextPlacement: 'sidebar',
        overviewAutoSteps: 100,
        defaultDeltaBase: 'step',
        defaultToolSort: 'count',
        defaultFileSort: 'lines',
        contextJumpEnabled: false,
        contextModalShortcut: 'Alt+Shift+C',
        accountEmailPrivacy: 'mask',
        numberFormat: 'zh'
      }
    }
  });
  assert.equal(valid.modules.quotaGuard.cacheProtection.exemptAutomationColdStart, false);
  assert.deepEqual(valid.modules.insights, {
    enabled: false,
    sessionTabsEnabled: false,
    resetTabOnConversationChange: false,
    fleetTabVisibility: 'when-children',
    defaultOverviewRange: '30d',
    defaultTimelineGranularity: 'step',
    defaultTimelineMode: 'delta',
    contextPlacement: 'sidebar',
    overviewAutoSteps: 100,
    defaultDeltaBase: 'step',
    defaultToolSort: 'count',
    defaultFileSort: 'lines',
    contextJumpEnabled: false,
    contextModalShortcut: 'Alt+Shift+C',
    accountEmailPrivacy: 'mask',
    numberFormat: 'zh',
    reminders: {
      titleBadgeEnabled: true,
      systemNotificationEnabled: false,
      cacheIdleLeadMinutes: 8,
      cooldownSec: 60
    },
    search: {
      enabled: true,
      indexClaudeHistory: false
    }
  });

  const hiddenFleet = sanitizeSettings({
    modules: { insights: { fleetTabVisibility: 'hidden', defaultOverviewRange: '1d', contextModalShortcut: 'ctrl+alt+p', accountEmailPrivacy: 'show', numberFormat: 'zh' } }
  });
  assert.equal(hiddenFleet.modules.insights.fleetTabVisibility, 'hidden');
  assert.equal(hiddenFleet.modules.insights.defaultOverviewRange, '1d');
  assert.equal(hiddenFleet.modules.insights.contextModalShortcut, 'Ctrl+Alt+P');
  assert.equal(hiddenFleet.modules.insights.accountEmailPrivacy, 'show');
  assert.equal(hiddenFleet.modules.insights.numberFormat, 'zh');

  // 非法值与类型错误自动回退默认值（含重复修饰键 Ctrl+Ctrl+K 与未知隐私枚举）
  const bad = sanitizeSettings({
    modules: {
      insights: {
        enabled: 'yes',
        sessionTabsEnabled: 1,
        resetTabOnConversationChange: null,
        fleetTabVisibility: 'never',
        defaultOverviewRange: '90d',
        defaultTimelineGranularity: 'epoch',
        defaultTimelineMode: 'cumulative',
        contextModalShortcut: 'Ctrl+Ctrl+K',
        accountEmailPrivacy: 'secret',
        numberFormat: 'jp'
      }
    }
  });
  assert.deepEqual(bad.modules.insights, DEFAULT_SETTINGS.modules.insights);
  assert.equal(
    sanitizeSettings({ modules: { insights: { contextModalShortcut: 'ctrl+CTRL+k' } } }).modules.insights.contextModalShortcut,
    'Ctrl+Alt+K'
  );
  // 老用户已保存的 Ctrl+Shift+K 配置必须保持不变
  assert.equal(
    sanitizeSettings({ modules: { insights: { contextModalShortcut: 'Ctrl+Shift+K' } } }).modules.insights.contextModalShortcut,
    'Ctrl+Shift+K'
  );
  assert.deepEqual(sanitizeSettings({ modules: { insights: null } }).modules.insights, DEFAULT_SETTINGS.modules.insights);

  const dir = mkdtempSync(join(tmpdir(), 'tg-insights-settings-'));
  try {
    const saved = saveSettings({
      modules: { insights: { defaultOverviewRange: '30d', defaultTimelineMode: 'delta' } }
    }, { dataDir: dir });
    assert.equal(saved.modules.insights.defaultOverviewRange, '30d');
    assert.equal(saved.modules.insights.defaultTimelineMode, 'delta');
    assert.equal(saved.modules.insights.fleetTabVisibility, 'always');

    // v1 旧配置迁移：曾携带旧默认值 7d 的 v1 文件自动升至 v2 并迁移为 cycle；显式 30d/1d 保持不变
    const legacyDir = mkdtempSync(join(tmpdir(), 'tg-insights-v1-mig-'));
    try {
      const legacyPath = join(legacyDir, 'settings.json');
      writeFileSync(legacyPath, JSON.stringify({
        schemaVersion: 1,
        modules: { insights: { defaultOverviewRange: '7d', defaultTimelineGranularity: 'step' } }
      }, null, 2));
      const migrated = loadSettings({ dataDir: legacyDir });
      assert.equal(migrated.schemaVersion, 7);
      assert.equal(migrated.modules.insights.defaultOverviewRange, 'cycle');
      assert.equal(migrated.modules.insights.defaultTimelineGranularity, 'step');

      // 升级到 v6 后用户再次手动选回 7d，保存并重新读取须严格保留 7d
      const explicit7d = saveSettings({
        modules: { insights: { defaultOverviewRange: '7d' } }
      }, { dataDir: legacyDir });
      assert.equal(explicit7d.schemaVersion, 7);
      assert.equal(explicit7d.modules.insights.defaultOverviewRange, '7d');
      const reloaded = loadSettings({ dataDir: legacyDir });
      assert.equal(reloaded.modules.insights.defaultOverviewRange, '7d');

      // v1 中显式选过的 30d 不应被覆盖
      writeFileSync(legacyPath, JSON.stringify({
        schemaVersion: 1,
        modules: { insights: { defaultOverviewRange: '30d' } }
      }, null, 2));
      const kept30d = loadSettings({ dataDir: legacyDir });
      assert.equal(kept30d.schemaVersion, 7);
      assert.equal(kept30d.modules.insights.defaultOverviewRange, '30d');

      // v2 旧默认值（200K / 280K / 20 worker）升至 v3 时平滑迁移至 300K / 380K / 35 worker；自定义值保持不动
      writeFileSync(legacyPath, JSON.stringify({
        schemaVersion: 2,
        modules: {
          quotaGuard: {
            sessionRelay: {
              ctxThresholdTokens: 200000,
              finalItemMaxCtxTokens: 280000,
              maxWorkers: 20
            }
          }
        }
      }, null, 2));
      const migV3 = loadSettings({ dataDir: legacyDir });
      assert.equal(migV3.schemaVersion, 7);
      assert.equal(migV3.modules.quotaGuard.sessionRelay.ctxThresholdTokens, 300000);
      assert.equal(migV3.modules.quotaGuard.sessionRelay.finalItemMaxCtxTokens, 380000);
      assert.equal(migV3.modules.quotaGuard.sessionRelay.maxWorkers, 35);

      // v2 中用户手动改过的非默认阈值（如 240K / 310K / 15）严禁覆盖
      writeFileSync(legacyPath, JSON.stringify({
        schemaVersion: 2,
        modules: {
          quotaGuard: {
            sessionRelay: {
              ctxThresholdTokens: 240000,
              finalItemMaxCtxTokens: 310000,
              maxWorkers: 15
            }
          }
        }
      }, null, 2));
      const keptCustomRelay = loadSettings({ dataDir: legacyDir });
      assert.equal(keptCustomRelay.modules.quotaGuard.sessionRelay.ctxThresholdTokens, 240000);
      assert.equal(keptCustomRelay.modules.quotaGuard.sessionRelay.finalItemMaxCtxTokens, 310000);
      assert.equal(keptCustomRelay.modules.quotaGuard.sessionRelay.maxWorkers, 15);

      // v3 保存后再显式调回 200K / 280K / 20 时须严格保留，不再二次迁移
      const backTo200 = saveSettings({
        modules: {
          quotaGuard: {
            sessionRelay: {
              ctxThresholdTokens: 200000,
              finalItemMaxCtxTokens: 280000,
              maxWorkers: 20
            }
          }
        }
      }, { dataDir: legacyDir });
      assert.equal(backTo200.schemaVersion, 7);
      assert.equal(backTo200.modules.quotaGuard.sessionRelay.ctxThresholdTokens, 200000);
      assert.equal(backTo200.modules.quotaGuard.sessionRelay.finalItemMaxCtxTokens, 280000);
      assert.equal(backTo200.modules.quotaGuard.sessionRelay.maxWorkers, 20);
    } finally {
      rmSync(legacyDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host-privacy: 精确探测宿主 Hide name and email 开关、排除无关布尔项并 Fail-Open', () => {
  assert.equal(isHostPrivacyFlagKey('hideNameAndEmail'), true);
  assert.equal(isHostPrivacyFlagKey('hide_account_info'), true);
  assert.equal(isHostPrivacyFlagKey('screenReaderMode'), false);
  assert.equal(isHostPrivacyFlagKey('contextUsageIndicatorEnabled'), false);
  assert.equal(parseHostPrivacyBool(true), true);
  assert.equal(parseHostPrivacyBool('false'), false);
  assert.equal(parseHostPrivacyBool('{"enabled":true}'), true);

  const dir = mkdtempSync(join(tmpdir(), 'tg-host-privacy-'));
  try {
    const cfgPath = join(dir, 'config.json');
    const storagePath = join(dir, 'app_storage.json');

    // 缺失文件 Fail-Open
    assert.deepEqual(
      detectHostHideAccountEmail({ configJsonPath: cfgPath, appStoragePath: storagePath }),
      { detected: false, hidden: false, source: '' }
    );

    // 仅含无关布尔值时不得误判
    writeFileSync(cfgPath, JSON.stringify({
      userSettings: { screenReaderMode: true, contextUsageIndicatorEnabled: true }
    }), 'utf8');
    assert.deepEqual(
      detectHostHideAccountEmail({ configJsonPath: cfgPath, appStoragePath: storagePath }),
      { detected: false, hidden: false, source: '' }
    );

    // app_storage.json 开启隐藏
    writeFileSync(storagePath, JSON.stringify({ hideNameAndEmail: true }), 'utf8');
    assert.deepEqual(
      detectHostHideAccountEmail({ configJsonPath: cfgPath, appStoragePath: storagePath }),
      { detected: true, hidden: true, source: 'app_storage.json' }
    );

    // config.json 显式设为 false 时优先尊重 config.json
    writeFileSync(cfgPath, JSON.stringify({
      userSettings: { hideNameAndEmail: false }
    }), 'utf8');
    assert.deepEqual(
      detectHostHideAccountEmail({ configJsonPath: cfgPath, appStoragePath: storagePath }),
      { detected: true, hidden: false, source: 'config.json' }
    );

    // config.json 设为 true
    writeFileSync(cfgPath, JSON.stringify({
      userSettings: { hideNameAndEmail: true }
    }), 'utf8');
    assert.deepEqual(
      detectHostHideAccountEmail({ configJsonPath: cfgPath, appStoragePath: storagePath }),
      { detected: true, hidden: true, source: 'config.json' }
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('antigravity-db & protobuf: thinking/answer/context/ttft/streaming 解码与新只读查询 API', () => {
  // durationMs 边界校验
  assert.equal(durationMs(null), null);
  assert.equal(durationMs(Buffer.alloc(0)), null);
  assert.equal(durationMs(Buffer.from([0x08, 0x02])), 2000);
  assert.equal(durationMs(Buffer.from([0x08, 0x01, 0x10, 0x80, 0xc2, 0xd7, 0x2f])), 1100);

  // decodeGenerationMetadata 完整字段解码（含 thinking[9]、answer[10]、contextCategories[3]、ttft[11]、streaming[12]、retries[14]、modelEnum[3]）
  const fullBlob = buildGenMetadataBlob({
    modelName: 'Gemini 4 Neon (XHigh)',
    modelEnum: 42,
    inputTokens: 15000,
    outputTokens: 3200,
    cacheReadTokens: 120000,
    thinkingTokens: 2100,
    answerTokens: 1100,
    contextUsedTokens: 138000,
    contextMaxTokens: 1000000,
    contextCategories: [
      {
        label: 'System Prompt',
        tokens: 24000,
        children: [
          { label: 'Rules', tokens: 8000 },
          { label: 'Tools Schema', tokens: 16000 }
        ]
      },
      {
        label: 'Conversation',
        tokens: 114000,
        children: []
      }
    ],
    ttftMs: 1450,
    streamingMs: 6320,
    retries: 2,
    stepIndices: [3, 4]
  });
  const decoded = decodeGenerationMetadata(fullBlob);
  assert.equal(decoded.modelName, 'Gemini 4 Neon (XHigh)');
  assert.equal(decoded.normalizedModel, 'gemini-4-neon-xhigh');
  assert.equal(decoded.modelEnum, 42);
  assert.equal(decoded.inputTokens, 15000);
  assert.equal(decoded.outputTokens, 3200);
  assert.equal(decoded.cacheReadTokens, 120000);
  assert.equal(decoded.thinkingTokens, 2100);
  assert.equal(decoded.answerTokens, 1100);
  assert.equal(decoded.providerInputTokens, 135000);
  assert.equal(decoded.contextUsedTokens, 138000);
  assert.equal(decoded.contextMaxTokens, 1000000);
  assert.equal(decoded.ctxTokens, 135000);
  assert.equal(decoded.ttftMs, 1450);
  assert.equal(decoded.streamingMs, 6320);
  assert.equal(decoded.retries, 2);
  assert.deepEqual(decoded.stepIndices, [3, 4]);
  assert.deepEqual(decoded.contextCategories, [
    {
      label: 'System Prompt',
      tokens: 24000,
      children: [
        { label: 'Rules', tokens: 8000 },
        { label: 'Tools Schema', tokens: 16000 }
      ]
    },
    {
      label: 'Conversation',
      tokens: 114000,
      children: []
    }
  ]);

  // 最小旧夹具保持完全向后兼容
  const minimalDecoded = decodeGenerationMetadata(buildGenMetadataBlob({
    modelName: 'Gemini 4 Hydrogen (Low)',
    inputTokens: 500,
    cacheReadTokens: 1000,
    outputTokens: 200,
    stepIndex: 1
  }));
  assert.equal(minimalDecoded.thinkingTokens, 0);
  assert.equal(minimalDecoded.answerTokens, 0);
  assert.equal(minimalDecoded.ttftMs, null);
  assert.equal(minimalDecoded.streamingMs, null);
  assert.equal(minimalDecoded.retries, 0);
  assert.equal(minimalDecoded.modelEnum, null);
  assert.deepEqual(minimalDecoded.contextCategories, []);

  // decodeStepTimings 全量四时间戳、仅 created 与损坏输入 Fail-Open
  const baseTs = 1_795_800_000_000;
  const fullTimings = decodeStepTimings(buildStepMetadataBlob({
    createdMs: baseTs,
    viewableMs: baseTs + 400,
    finishedMs: baseTs + 2200,
    completedMs: baseTs + 2500
  }));
  assert.equal(fullTimings.createdMs, baseTs);
  assert.equal(fullTimings.viewableMs, baseTs + 400);
  assert.equal(fullTimings.finishedMs, baseTs + 2200);
  assert.equal(fullTimings.completedMs, baseTs + 2500);
  assert.equal(fullTimings.startMs, baseTs);
  assert.equal(fullTimings.endMs, baseTs + 2500);
  assert.equal(fullTimings.durationMs, 2500);

  const createdOnly = decodeStepTimings(buildStepMetadataBlob(baseTs));
  assert.equal(createdOnly.createdMs, baseTs);
  assert.equal(createdOnly.startMs, baseTs);
  assert.equal(createdOnly.endMs, null);
  assert.equal(createdOnly.durationMs, null);

  assert.equal(decodeStepTimings(Buffer.from([0xff, 0xff])).durationMs, null);
  assert.equal(decodeStepTimings(null).startMs, null);

  // readConversationSummaries / readConversationGenerations / readConversationSteps 完整端到端只读测试
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-agy-ext-'));
  try {
    mkdirSync(join(appRoot, 'conversations'), { recursive: true });

    const sumDb = new DatabaseSync(join(appRoot, 'conversation_summaries.db'));
    sumDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        step_count INTEGER,
        last_modified_time TEXT,
        workspace_uris TEXT,
        status TEXT,
        source TEXT,
        project_id TEXT,
        agent_name TEXT,
        parent_conversation_id TEXT,
        nesting_depth INTEGER,
        not_fully_idle INTEGER,
        killed INTEGER,
        last_user_input_time TEXT,
        last_user_input_step_index INTEGER,
        group_id TEXT
      );
    `);
    const insSum = sumDb.prepare(`
      INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insSum.run(
      'conv-1', '测试会话 A', '首条消息', 12, '2026-12-01 10:00:00+00:00',
      '["file:///d%3A/demo/alpha"]', 'CASCADE_RUN_STATUS_RUNNING', 'hub', 'proj-1',
      '', '', 0, 1, 0, '2026-12-01 09:59:00+00:00', 10, 'grp-1'
    );
    insSum.run(
      'conv-2', '子代理 B', '子任务', 4, '2026-12-01 10:05:00+00:00',
      'vscode-remote://wsl%2Bubuntu/home/dev/beta', 'CASCADE_RUN_STATUS_IDLE', 'swarm', 'proj-1',
      'worker-1', 'conv-1', 1, 0, 0, '', null, 'grp-1'
    );
    sumDb.close();

    const allSummaries = readConversationSummaries({ appDataDir: appRoot });
    assert.equal(allSummaries.length, 2);
    // 按 last_modified_time DESC 排序，conv-2 在前
    assert.equal(allSummaries[0].conversationId, 'conv-2');
    assert.equal(allSummaries[0].agentName, 'worker-1');
    assert.equal(allSummaries[0].parentConversationId, 'conv-1');
    assert.equal(allSummaries[0].nestingDepth, 1);
    assert.equal(allSummaries[0].isRunning, false);
    assert.deepEqual(allSummaries[0].workspaces, [{ name: 'beta', path: '/home/dev/beta' }]);

    assert.equal(allSummaries[1].conversationId, 'conv-1');
    assert.equal(allSummaries[1].title, '测试会话 A');
    assert.equal(allSummaries[1].stepCount, 12);
    assert.equal(allSummaries[1].isRunning, true);
    assert.equal(allSummaries[1].lastUserInputStepIndex, 10);
    assert.deepEqual(allSummaries[1].workspaces, [{ name: 'alpha', path: 'D:/demo/alpha' }]);

    const limited = readConversationSummaries({ appDataDir: appRoot, limit: 1 });
    assert.equal(limited.length, 1);
    assert.equal(limited[0].conversationId, 'conv-2');

    // 单会话 gen_metadata + steps 只读查询
    const convDb = new DatabaseSync(join(appRoot, 'conversations', 'conv-1.db'));
    convDb.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type TEXT,
        status TEXT,
        has_subtrajectory INTEGER,
        metadata BLOB,
        error_details BLOB,
        step_payload BLOB,
        step_format TEXT
      );
    `);
    convDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      1,
      buildGenMetadataBlob({
        modelName: 'Gemini 4 Neon (XHigh)',
        inputTokens: 10000,
        cacheReadTokens: 0,
        outputTokens: 800,
        thinkingTokens: 500,
        answerTokens: 300,
        ttftMs: 900,
        streamingMs: 2100,
        stepIndex: 1
      })
    );
    // 夹杂一条损坏记录验证单行跳过不崩溃
    convDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(2, Buffer.from([0xff, 0xff, 0xff]));
    convDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      3,
      buildGenMetadataBlob({
        modelName: 'Gemini 4 Neon (XHigh)',
        inputTokens: 2000,
        cacheReadTokens: 11000,
        outputTokens: 600,
        thinkingTokens: 350,
        answerTokens: 250,
        stepIndex: 3
      })
    );

    const insStep = convDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    insStep.run(
      0, 'CORTEX_STEP_TYPE_USER_INPUT', 'CORTEX_STEP_STATUS_DONE', 0,
      buildStepMetadataBlob({ createdMs: baseTs, completedMs: baseTs + 50 }),
      null, Buffer.from('user-payload'), 'json'
    );
    insStep.run(
      1, 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', 'CORTEX_STEP_STATUS_DONE', 1,
      buildStepMetadataBlob({ createdMs: baseTs + 100, finishedMs: baseTs + 3100 }),
      Buffer.from('warn'), Buffer.from('planner-payload'), 'proto'
    );
    convDb.close();

    const gens = readConversationGenerations('conv-1', { appDataDir: appRoot });
    assert.equal(gens.length, 2);
    assert.equal(gens[0].idx, 1);
    assert.equal(gens[0].thinkingTokens, 500);
    assert.equal(gens[0].ttftMs, 900);
    assert.equal(gens[1].idx, 3);
    assert.equal(gens[1].answerTokens, 250);

    const gensAfter = readConversationGenerations('conv-1', { appDataDir: appRoot, afterIdx: 1 });
    assert.equal(gensAfter.length, 1);
    assert.equal(gensAfter[0].idx, 3);

    const stepsNoPayload = readConversationSteps('conv-1', { appDataDir: appRoot });
    assert.equal(stepsNoPayload.length, 2);
    assert.equal(stepsNoPayload[0].idx, 0);
    assert.equal(stepsNoPayload[0].stepType, 'CORTEX_STEP_TYPE_USER_INPUT');
    assert.equal(stepsNoPayload[0].timings.durationMs, 50);
    assert.equal(stepsNoPayload[0].hasError, false);
    assert.equal('stepPayload' in stepsNoPayload[0], false);
    assert.equal(stepsNoPayload[1].hasSubtrajectory, true);
    assert.equal(stepsNoPayload[1].hasError, true);
    assert.equal(stepsNoPayload[1].timings.durationMs, 3000);

    const stepsWithPayload = readConversationSteps('conv-1', { appDataDir: appRoot, includePayload: true });
    assert.equal(Buffer.from(stepsWithPayload[0].stepPayload).toString('utf8'), 'user-payload');
    assert.equal(Buffer.from(stepsWithPayload[1].stepPayload).toString('utf8'), 'planner-payload');

    // 不存在的会话与损坏库 Fail-Open 返回空数组
    assert.deepEqual(readConversationGenerations('missing-conv', { appDataDir: appRoot }), []);
    assert.deepEqual(readConversationSteps('missing-conv', { appDataDir: appRoot }), []);
    assert.deepEqual(readConversationSummaries({ appDataDir: join(appRoot, 'missing-dir') }), []);
  } finally {
    rmSync(appRoot, { recursive: true, force: true });
  }
});

test('antigravity-db & insights-contract R1 回归: WAL 水位、损坏 DB 句柄释放、路径穿越/负 token 钳位与 extractCommandProgram', () => {
  const appRoot = mkdtempSync(join(tmpdir(), 'tg-r1-core-'));
  try {
    mkdirSync(join(appRoot, 'conversations'), { recursive: true });

    // [M10] 损坏 DB 不泄漏文件句柄（Windows 下可立即 rmSync 删除）
    const corruptPath = join(appRoot, 'conversations', 'corrupt.db');
    writeFileSync(corruptPath, 'not a valid sqlite file payload', 'utf8');
    assert.deepEqual(readConversationGenerations('corrupt', { appDataDir: appRoot }), []);
    assert.deepEqual(readConversationSteps('corrupt', { appDataDir: appRoot }), []);
    assert.equal(readLatestGeneration('corrupt', { appDataDir: appRoot }), null);
    rmSync(corruptPath);

    // [m3] 路径穿越与非法会话标识校验（含终审 Critical-1 "."/尾部点空格/保留设备名/控制字符）
    assert.equal(isSafeConversationId('conv-1'), true);
    assert.equal(isSafeConversationId('87505700-35c3-47bd-9905-21350aae6f81'), true);
    assert.equal(isSafeConversationId('v1.2_session'), true);
    for (const badId of [
      '../secret', 'sub/conv', 'sub\\conv', 'bad\x00id', '   ', null,
      '.', '..', '. ', ' . ', 'conv.', 'conv ', ' conv', 'con', 'CON.txt', 'a:b', 'a*b', 'x'.repeat(161)
    ]) {
      assert.equal(isSafeConversationId(badId), false, `expected invalid id: ${String(badId)}`);
      assert.deepEqual(readConversationGenerations(badId, { appDataDir: appRoot }), []);
      assert.deepEqual(readConversationSteps(badId, { appDataDir: appRoot }), []);
      assert.equal(readLatestGeneration(badId, { appDataDir: appRoot }), null);
    }

    // [m3] decodeGenerationMetadata 对负值/非法 wireType 的 5 个基础 token 字段非负钳位
    // 构造非法 varint（如 0xffffffffffffffff -> 负有符号解读或超大值）及 wireType=2 长度定界字节塞进 usage[2]/[3]/[5]
    const makeVarint = (num) => {
      let v = BigInt.asUintN(64, BigInt(num));
      const out = [];
      while (v >= 0x80n) {
        out.push(Number((v & 0x7fn) | 0x80n));
        v >>= 7n;
      }
      out.push(Number(v));
      return Buffer.from(out);
    };
    const makeTagField = (fieldNum, wireType, payload) => {
      const tag = makeVarint((fieldNum << 3) | wireType);
      if (wireType === 0) return Buffer.concat([tag, makeVarint(payload)]);
      return Buffer.concat([tag, makeVarint(payload.length), payload]);
    };
    const weirdUsage = Buffer.concat([
      makeTagField(2, 2, Buffer.from('bad')),
      makeTagField(3, 2, Buffer.from('bad')),
      makeTagField(5, 2, Buffer.from('bad'))
    ]);
    const weirdContext = Buffer.concat([
      makeTagField(1, 2, Buffer.from('bad')),
      makeTagField(4, 2, Buffer.from('bad'))
    ]);
    const weirdStart = makeTagField(10, 2, weirdContext);
    const weirdChat = Buffer.concat([
      makeTagField(4, 2, weirdUsage),
      makeTagField(9, 2, weirdStart),
      makeTagField(21, 2, Buffer.from('Gemini 4 Neon (XHigh)'))
    ]);
    const weirdGen = makeTagField(1, 2, weirdChat);
    const clamped = decodeGenerationMetadata(weirdGen);
    assert.equal(clamped.inputTokens, 0);
    assert.equal(clamped.outputTokens, 0);
    assert.equal(clamped.cacheReadTokens, 0);
    assert.equal(clamped.contextUsedTokens, 0);
    assert.equal(clamped.contextMaxTokens, 0);
    assert.equal(clamped.providerInputTokens, 0);

    // 补充 wireType=0 负 varint (-100n) 夹具，确认 5 个基础 token 字段均非负钳位为 0
    const negUsage = Buffer.concat([
      makeTagField(2, 0, -100n),
      makeTagField(3, 0, -100n),
      makeTagField(5, 0, -100n)
    ]);
    const negContext = Buffer.concat([
      makeTagField(1, 0, -100n),
      makeTagField(4, 0, -100n)
    ]);
    const negStart = makeTagField(10, 2, negContext);
    const negChat = Buffer.concat([
      makeTagField(4, 2, negUsage),
      makeTagField(9, 2, negStart),
      makeTagField(21, 2, Buffer.from('Gemini 4 Neon (XHigh)'))
    ]);
    const negGen = makeTagField(1, 2, negChat);
    const negDecoded = decodeGenerationMetadata(negGen);
    assert.equal(negDecoded.inputTokens, 0);
    assert.equal(negDecoded.outputTokens, 0);
    assert.equal(negDecoded.cacheReadTokens, 0);
    assert.equal(negDecoded.contextUsedTokens, 0);
    assert.equal(negDecoded.contextMaxTokens, 0);
    assert.equal(negDecoded.providerInputTokens, 0);

    // [M1] statSqliteWatermark & readLatestGeneration WAL 组合水位
    const walDbPath = join(appRoot, 'conversations', 'conv-wal.db');
    const walDb = new DatabaseSync(walDbPath);
    walDb.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
    walDb.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      0,
      buildGenMetadataBlob({ modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 1000, cacheReadTokens: 0, outputTokens: 100 })
    );
    walDb.close();

    const oldTimeSec = (Date.now() - 120_000) / 1000;
    utimesSync(walDbPath, oldTimeSec, oldTimeSec);
    const wm1 = statSqliteWatermark(walDbPath);
    assert.ok(wm1);

    // 只读打开 WAL 库即使产生 0 字节 -wal 占位文件，也不得污染水位 mtimeMs/fingerprint
    assert.equal(readConversationGenerations('conv-wal', { appDataDir: appRoot }).length, 1);
    const wmAfterRo = statSqliteWatermark(walDbPath);
    assert.deepEqual(wmAfterRo, wm1);

    const liveWalConn = new DatabaseSync(walDbPath);
    liveWalConn.exec('PRAGMA wal_autocheckpoint=0;');
    liveWalConn.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(
      1,
      buildGenMetadataBlob({ modelName: 'Gemini 4 Neon (XHigh)', inputTokens: 2500, cacheReadTokens: 1000, outputTokens: 200 })
    );
    const wm2 = statSqliteWatermark(walDbPath);
    assert.ok(wm2.walSize > 0);
    assert.notEqual(wm2.fingerprint, wm1.fingerprint);
    assert.ok(wm2.mtimeMs >= wm1.mtimeMs);
    const latest = readLatestGeneration('conv-wal', { appDataDir: appRoot });
    assert.equal(latest.generationIdx, 1);
    assert.equal(latest.lastRequestMs, wm2.mtimeMs);
    liveWalConn.close();

    // [m4] extractCommandProgram 统一命令程序提取口径
    assert.equal(extractCommandProgram('"& \\"C:\\\\Program Files\\\\nodejs\\\\node.exe\\" -v"'), 'node');
    assert.equal(extractCommandProgram("$env:NODE_ENV='test'; Set-Location D:/app; & 'C:\\Tools\\dotnet.exe' test"), 'dotnet');
    assert.equal(extractCommandProgram('sudo -u root timeout 30s env FOO=1 /usr/bin/python3 script.py'), 'python3');
    assert.equal(extractCommandProgram('cd /repo && C:\\Program Files\\Git\\cmd\\git.exe status'), 'git');
    assert.equal(extractCommandProgram('   '), '');
  } finally {
    rmSync(appRoot, { recursive: true, force: true });
  }
});

test('antigravity-db R1 回归: narrator 识别、summaries 分块与混排/负时区 sinceModifiedMs、childCounts、familySummaries 及 conversation_parents 缺列容错', () => {
  // 1) NARRATOR_NAME_REGEX 与 isSwarmSystemRoleName 正反边界
  assert.equal(NARRATOR_NAME_REGEX.test('narrator'), true);
  assert.equal(NARRATOR_NAME_REGEX.test('narrator-1'), true);
  assert.equal(NARRATOR_NAME_REGEX.test('swarm_narrator_2'), true);
  assert.equal(NARRATOR_NAME_REGEX.test('NARRATOR3'), true);
  assert.equal(NARRATOR_NAME_REGEX.test('narration'), false);
  assert.equal(NARRATOR_NAME_REGEX.test('narrator-helper'), false);

  assert.equal(isSwarmSystemRoleName('monitor'), true);
  assert.equal(isSwarmSystemRoleName('swarm-monitor-1'), true);
  assert.equal(isSwarmSystemRoleName('narrator'), true);
  assert.equal(isSwarmSystemRoleName('swarm_narrator-2'), true);
  assert.equal(isSwarmSystemRoleName('worker-1'), false);
  assert.equal(isSwarmSystemRoleName(''), false);
  assert.equal(isSwarmSystemRoleName(null), false);

  // 2) readConversationSummaries({ conversationIds })（空数组、去重、>400 分块）与 sinceModifiedMs（负时区偏移、数值+文本混排、降序+limit）
  const appMixed = mkdtempSync(join(tmpdir(), 'tg-r1-mixed-'));
  try {
    const db = new DatabaseSync(join(appMixed, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT DEFAULT '',
        agent_name TEXT DEFAULT '',
        parent_conversation_id TEXT DEFAULT '',
        killed INTEGER DEFAULT 0,
        status TEXT DEFAULT '',
        last_modified_time ANY
      );
      CREATE TABLE conversation_parents (
        conversation_id TEXT PRIMARY KEY,
        parent_id TEXT
      );
    `);
    const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)');
    db.exec('BEGIN');
    // 插入 450 条常规记录用于验证 >400 分块查询
    for (let i = 0; i < 450; i++) {
      const id = `bulk-${String(i).padStart(3, '0')}`;
      ins.run(id, `bulk ${i}`, '', '', 0, 'IDLE', '2026-11-20 00:00:00+00:00');
    }
    // 窗口基准：2026-12-01T00:30:00Z
    const sinceMs = Date.parse('2026-12-01T00:30:00Z');
    // 负时区文本（本地日期是 11-30 20:00-05:00，实际 UTC 是 12-01T01:00:00Z，晚于 sinceMs）
    ins.run('tz-neg', '负时区较新', '', '', 0, 'IDLE', '2026-11-30 20:00:00-05:00');
    // 数值毫秒（12-01T02:00:00Z，最新）
    const newestNumMs = Date.parse('2026-12-01T02:00:00Z');
    ins.run('num-newest', '数值最新', '', '', 0, 'IDLE', newestNumMs);
    // 数值毫秒（早于 sinceMs，应被过滤）
    ins.run('num-old', '数值旧记录', '', '', 0, 'IDLE', Date.parse('2026-11-30T12:00:00Z'));
    // UTC 文本（12-01T01:30:00Z，第二新）
    ins.run('txt-mid', '文本第二新', '', '', 0, 'IDLE', '2026-12-01 01:30:00+00:00');
    // 仅在 conversation_parents 补齐父 ID 的行
    ins.run('rel-only-child', '关联表补父', 'worker-rel', '', 0, 'IDLE', '2026-12-01 00:10:00+00:00');
    db.prepare('INSERT INTO conversation_parents VALUES (?, ?)').run('rel-only-child', 'bulk-000');
    db.exec('COMMIT');
    db.close();

    // 空数组直接返回 []
    assert.deepEqual(readConversationSummaries({ appDataDir: appMixed, conversationIds: [] }), []);

    // >400 分块 + 去重（450 个唯一 ID + 重复项）
    const manyIds = Array.from({ length: 450 }, (_, i) => `bulk-${String(i).padStart(3, '0')}`);
    manyIds.push('bulk-000', 'bulk-449', '  ', '');
    const bulkRes = readConversationSummaries({ appDataDir: appMixed, conversationIds: manyIds });
    assert.equal(bulkRes.length, 450, '>400 分块与去重应精确返回 450 条');

    // conversation_parents 自动补齐 parentConversationId
    const relRes = readConversationSummaries({ appDataDir: appMixed, conversationIds: ['rel-only-child'] });
    assert.equal(relRes.length, 1);
    assert.equal(relRes[0].parentConversationId, 'bulk-000');

    // sinceModifiedMs 混合类型（数值 + 文本）+ 负时区偏移 + 真实时间戳降序 + limit 截断
    const sinceAll = readConversationSummaries({ appDataDir: appMixed, sinceModifiedMs: sinceMs });
    assert.deepEqual(
      sinceAll.map((r) => r.conversationId),
      ['num-newest', 'txt-mid', 'tz-neg'],
      '混排与负时区偏移必须按真实 epoch 降序返回全部 3 条命中项且不漏数值/负时区行'
    );
    assert.equal(sinceAll[0].lastModifiedMs, newestNumMs, '数值型 last_modified_time 的 lastModifiedMs 必须保留精确毫秒');

    const sinceTop2 = readConversationSummaries({ appDataDir: appMixed, sinceModifiedMs: sinceMs, limit: 2 });
    assert.deepEqual(sinceTop2.map((r) => r.conversationId), ['num-newest', 'txt-mid'], 'limit 必须在精排后截断');
  } finally {
    rmSync(appMixed, { recursive: true, force: true });
  }

  // 3) readConversationChildCounts、readConversationFamilySummaries 与 getSwarmChildren 双表合并/去重/排序
  const appFamily = mkdtempSync(join(tmpdir(), 'tg-r1-family-'));
  try {
    const db = new DatabaseSync(join(appFamily, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT DEFAULT '',
        agent_name TEXT DEFAULT '',
        parent_conversation_id TEXT DEFAULT '',
        killed INTEGER DEFAULT 0,
        status TEXT DEFAULT '',
        last_modified_time TEXT DEFAULT ''
      );
      CREATE TABLE conversation_parents (
        conversation_id TEXT PRIMARY KEY,
        parent_id TEXT
      );
    `);
    const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?)');
    const insRel = db.prepare('INSERT INTO conversation_parents VALUES (?, ?)');
    ins.run('fam-root', '根会话', '', '', 0, 'IDLE', '2026-12-01 10:00:00Z');
    // w-direct 仅在 parent_conversation_id 中
    ins.run('fam-w1', 'worker1', 'worker-1', 'fam-root', 0, 'IDLE', '2026-12-01 10:01:00Z');
    // w-both 同时出现在两张表，不得重复计数
    ins.run('fam-w2', 'worker2', 'worker-2', 'fam-root', 0, 'IDLE', '2026-12-01 10:02:00Z');
    insRel.run('fam-w2', 'fam-root');
    // w-rel 仅在 conversation_parents 中且时间最新（验证 getSwarmChildren 合并后按 modifiedMs 降序）
    ins.run('fam-rev', 'reviewer', 'code-reviewer', '', 0, 'IDLE', '2026-12-01 10:05:00Z');
    insRel.run('fam-rev', 'fam-root');
    // 二级后代仅在 conversation_parents 中
    ins.run('fam-helper', 'helper', 'sub-helper', '', 0, 'IDLE', '2026-12-01 10:04:00Z');
    insRel.run('fam-helper', 'fam-w1');
    // 无关会话（不得出现在 fam-root 家族中）
    ins.run('unrelated-1', '无关会话', '', '', 0, 'IDLE', '2026-12-01 10:09:00Z');
    db.close();

    // readConversationChildCounts 去重统计
    const counts = readConversationChildCounts(['fam-root', 'fam-w1', 'unrelated-1'], { appDataDir: appFamily });
    assert.equal(counts.get('fam-root'), 3, 'fam-root 下 direct+both+rel 去重后应为 3');
    assert.equal(counts.get('fam-w1'), 1);
    assert.equal(counts.get('unrelated-1'), undefined);
    assert.equal(readConversationChildCounts([], { appDataDir: appFamily }).size, 0);

    // readConversationFamilySummaries 从二级后代锚定仍可向上回溯至 fam-root 并收集整棵家族树，排除无关会话
    const family = readConversationFamilySummaries('fam-helper', { appDataDir: appFamily });
    const familyIds = new Set(family.map((f) => f.conversationId));
    assert.deepEqual(
      [...familyIds].sort(),
      ['fam-helper', 'fam-rev', 'fam-root', 'fam-w1', 'fam-w2']
    );
    assert.equal(familyIds.has('unrelated-1'), false);
    assert.equal(family.find((f) => f.conversationId === 'fam-rev')?.parentConversationId, 'fam-root');
    assert.equal(family.find((f) => f.conversationId === 'fam-helper')?.parentConversationId, 'fam-w1');

    // getSwarmChildren 合并 conversation_parents 且按 modifiedMs 降序，最新 review 压过旧 impl
    const swarmKids = getSwarmChildren('fam-root', { appDataDir: appFamily });
    assert.equal(swarmKids.allWorkers.length, 3);
    assert.equal(swarmKids.allWorkers[0].conversationId, 'fam-rev');
    assert.equal(swarmKids.hasReviewWorker, true);
    assert.equal(swarmKids.hasReviewForLatestBatch, true);
  } finally {
    rmSync(appFamily, { recursive: true, force: true });
  }

  // 4) 缺列容错 A：conversation_summaries 缺少 parent_conversation_id 与 last_modified_time，仅靠 conversation_parents 关联
  const appNoParentCol = mkdtempSync(join(tmpdir(), 'tg-r1-noparent-'));
  try {
    const db = new DatabaseSync(join(appNoParentCol, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        agent_name TEXT DEFAULT '',
        killed INTEGER DEFAULT 0,
        status TEXT DEFAULT ''
      );
      CREATE TABLE conversation_parents (
        conversation_id TEXT PRIMARY KEY,
        parent_id TEXT
      );
    `);
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('np-root', '', 0, 'IDLE');
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)').run('np-w1', 'worker-a', 0, 'CASCADE_RUN_STATUS_RUNNING');
    db.prepare('INSERT INTO conversation_parents VALUES (?, ?)').run('np-w1', 'np-root');
    db.close();

    // 带 conversationIds + sinceModifiedMs 且缺 last_modified_time 列时不崩溃不误滤
    const npSummaries = readConversationSummaries({
      appDataDir: appNoParentCol,
      conversationIds: ['np-root', 'np-w1'],
      sinceModifiedMs: Date.now()
    });
    assert.equal(npSummaries.length, 2);
    assert.equal(npSummaries.find((s) => s.conversationId === 'np-w1')?.parentConversationId, 'np-root');

    const npHier = getConversationHierarchy('np-root', { appDataDir: appNoParentCol });
    assert.equal(npHier.activeSwarmWorkers.length, 1);
    assert.equal(npHier.activeSwarmWorkers[0].conversationId, 'np-w1');

    const npSwarm = getSwarmChildren('np-root', { appDataDir: appNoParentCol });
    assert.equal(npSwarm.allWorkers.length, 1);
    assert.equal(npSwarm.allWorkers[0].conversationId, 'np-w1');

    const npCounts = readConversationChildCounts(['np-root'], { appDataDir: appNoParentCol });
    assert.equal(npCounts.get('np-root'), 1);

    const npFamily = readConversationFamilySummaries('np-w1', { appDataDir: appNoParentCol });
    assert.deepEqual(npFamily.map((f) => f.conversationId).sort(), ['np-root', 'np-w1']);
  } finally {
    rmSync(appNoParentCol, { recursive: true, force: true });
  }

  // 5) 缺列容错 B：conversation_parents 存在但缺失 conversation_id 列（仅含 parent_id），全接口不得崩溃
  const appBadParents = mkdtempSync(join(tmpdir(), 'tg-r1-badparents-'));
  try {
    const db = new DatabaseSync(join(appBadParents, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        agent_name TEXT DEFAULT '',
        parent_conversation_id TEXT DEFAULT '',
        killed INTEGER DEFAULT 0,
        status TEXT DEFAULT '',
        last_modified_time TEXT DEFAULT ''
      );
      CREATE TABLE conversation_parents (
        parent_id TEXT
      );
    `);
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)').run('bp-root', '', '', 0, 'IDLE', '2026-12-01T10:00:00Z');
    db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)').run('bp-w1', 'worker-b', 'bp-root', 0, 'IDLE', '2026-12-01T10:01:00Z');
    db.prepare('INSERT INTO conversation_parents VALUES (?)').run('bp-root');
    db.close();

    assert.equal(readConversationSummaries({ appDataDir: appBadParents }).length, 2);
    assert.equal(getConversationHierarchy('bp-root', { appDataDir: appBadParents }).allSwarmWorkers.length, 1);
    assert.equal(getSwarmChildren('bp-root', { appDataDir: appBadParents }).allWorkers.length, 1);
    assert.equal(readConversationChildCounts(['bp-root'], { appDataDir: appBadParents }).get('bp-root'), 1);
    assert.equal(readConversationFamilySummaries('bp-w1', { appDataDir: appBadParents }).length, 2);
  } finally {
    rmSync(appBadParents, { recursive: true, force: true });
  }

  // 6) R2 Major-2：显式 TEXT affinity 列插入整数毫秒（SQLite 自动转存为 '1796...' 文本）与 ISO 文本混排不得被字典序漏行
  const appTextAffinity = mkdtempSync(join(tmpdir(), 'tg-r2-text-affinity-'));
  try {
    const db = new DatabaseSync(join(appTextAffinity, 'conversation_summaries.db'));
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT DEFAULT '',
        last_modified_time TEXT
      );
    `);
    const sinceMs = Date.parse('2026-12-01T00:30:00Z');
    const newestNumMs = Date.parse('2026-12-01T02:00:00Z');
    const oldNumMs = Date.parse('2026-11-30T12:00:00Z');
    const ins = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?)');
    ins.run('num-in-text-newest', '文本列整数最新', newestNumMs);
    ins.run('txt-mid', 'ISO 文本次新', '2026-12-01 01:30:00+00:00');
    ins.run('num-in-text-old', '文本列整数旧值', oldNumMs);
    // 核实 SQLite 确实将整数以 text 类型存储
    const storedType = db.prepare("SELECT typeof(last_modified_time) AS t FROM conversation_summaries WHERE conversation_id = 'num-in-text-newest'").get()?.t;
    assert.equal(storedType, 'text');
    db.close();

    const textAffRes = readConversationSummaries({ appDataDir: appTextAffinity, sinceModifiedMs: sinceMs });
    assert.deepEqual(
      textAffRes.map((r) => r.conversationId),
      ['num-in-text-newest', 'txt-mid'],
      'TEXT affinity 列中的数字文本毫秒不得被 ISO 文本下界漏掉'
    );
    assert.equal(textAffRes[0].lastModifiedMs, newestNumMs);
  } finally {
    rmSync(appTextAffinity, { recursive: true, force: true });
  }
});

test('settings 终审回归: Minor-2 overviewAutoSteps 严禁将 null/空串/false/[] 强转为 0', () => {
  for (const badVal of [null, '', '  ', false, [], 150]) {
    const res = sanitizeSettings({
      modules: {
        insights: {
          overviewAutoSteps: badVal
        }
      }
    });
    assert.equal(
      res.modules.insights.overviewAutoSteps,
      200,
      `overviewAutoSteps=${JSON.stringify(badVal)} 应回退 200`
    );
  }

  for (const validVal of [0, 300]) {
    const res = sanitizeSettings({
      modules: {
        insights: {
          overviewAutoSteps: validVal
        }
      }
    });
    assert.equal(res.modules.insights.overviewAutoSteps, validVal);
  }
});
