/**
 * 天工（TianGong）配置存储与 Schema 校验模块
 * 持久化路径：${PLUGIN_DATA}/settings.json（UTF-8 无 BOM，原子写入，损坏自动 Fail-Open 回退默认）
 */

import { join } from 'node:path';
import { homedir } from 'node:os';
import { projectRouting, gatewaySelection, readModelSource, gatewayTiers } from './gateway-models.mjs';
import { cleanId } from './gateway-catalog.mjs';
import {
  readFileSyncWithRetry,
  withFileLockSync
} from './atomic-fs.mjs';
import { isValidCatalogModelId, isValidSubagentTargetModel, normalizeModelId } from './models.mjs';
import {
  ACCOUNT_EMAIL_PRIVACY_MODES,
  AUTO_OVERVIEW_STEPS_OPTIONS,
  CONTEXT_PLACEMENT_MODES,
  DELTA_BASE_MODES,
  FILE_SORT_MODES,
  INSIGHTS_RANGES,
  NUMBER_FORMAT_MODES,
  TOOL_SORT_MODES
} from './insights-contract.mjs';
import { PROJECT_PROFILES } from './evolution-contract.mjs';
import { requireCredentialFree } from './checked-json.mjs';
import { assertManagedFile, readManagedRecord, unsafeMemoryPath } from './tiangong-home.mjs';

export const SCHEMA_VERSION = 7;

export const DEFAULT_SETTINGS = Object.freeze({
  schemaVersion: SCHEMA_VERSION,
  enabled: true,
  autoUpdate: {
    autoCheckOnStart: true,
    autoInstallOnIdle: true,
    checkIntervalHours: 6,
    repository: 'jlxzl/TianGong'
  },
  modules: {
    quotaGuard: {
      enabled: true,
      quota: {
        enabled: true,
        freshnessMinutes: 10,
        singleSession5hWindDownPct: 3,
        swarm5hSoftFreezePct: 5,
        swarm5hHardWindDownPct: 3,
        weeklySoftFreezePct: 2,
        weeklyWindDownPct: 2,
        blockThirdPartyPool: true
      },
      cacheProtection: {
        coldStartBreakerEnabled: true,
        coldStartMinCtxTokens: 150000,
        coldStartIdleMinutes: 60,
        coldStartModelSwitchAction: 'terminate',
        coldStartIdleAction: 'warn',
        exemptAutomationColdStart: true,
        blockDuplicateSameModelSwitch: true,
        blockLargeCtxModelSwitch: true,
        largeCtxSwitchThresholdTokens: 150000,
        largeCtxSwitchAction: 'deny'
      },
      modelRouting: {
        requireExplicitSwarmModel: true,
        autoFillModelByRoleName: false,
        enforceMonitorModel: true,
        enforceResearchSubagentFlash: true,
        overrideSubagentFlash: true,
        researchSubagentModel: 'gemini-helium-high',
        workflowModel: '',
        readOnlySubagentTypes: ['research'],
        roles: {
          l1Core: 'gemini-4-neon-xhigh',
          codeReviewer: 'gemini-4-neon-xhigh',
          lightReviewer: 'gemini-helium-xhigh',
          visualReviewer: 'gemini-4-neon-xhigh',
          l2Worker: 'gemini-4-hydrogen-xhigh',
          fixer: 'gemini-4-hydrogen-xhigh',
          monitor: 'gemini-4-hydrogen-low'
        }
      },
      swarmWorkflow: {
        requireBlueprintGate: true,
        autoReviewLoopEnabled: true,
        stopGateRequireReview: true,
        escalationRetryLimit: 2,
        planDriftReminderEnabled: true,
        planDriftMinMissingWorkers: 2
      },
      liveVerification: {
        enabled: true,
        stopGateEnabled: true
      },
      dailyReview: {
        enabled: true,
        commitGateEnabled: true,
        stopGateEnabled: true,
        minSubstantiveFiles: 3,
        minChangedLines: 60,
        maxInterceptsPerBatch: 2
      },
      uiCraft: {
        enabled: true,
        autoInjectEnabled: true,
        staticAuditEnabled: true
      },
      sculta3d: {
        enabled: true,
        autoInjectEnabled: true
      },
      repoHygiene: {
        enabled: true,
        commitGateEnabled: true,
        reviewAttachEnabled: true,
        blockPersonalPaths: 'remote_only',
        maxRuleWarnBytes: 16384,
        maxRuleBlockBytes: 24576,
        maxInterceptsPerBatch: 1
      },
      sessionRelay: {
        enabled: true,
        ctxThresholdTokens: 300000,
        finalItemMaxCtxTokens: 380000,
        maxCompactions: 1,
        maxWorkers: 35,
        maxHops: 10,
        maxStagnantHops: 2,
        confirmRunningTimeoutSec: 15
      },
      evolution: {
        enabled: true,
        autoEvolveEnabled: true,
        frictionCollectionEnabled: true,
        instantMemoryEnabled: true,
        memoryRecallEnabled: true,
        memoryRecallMaxChars: 1200,
        memoryRecallMaxPerTurn: 2,
        miningIntervalHours: 6,
        inboxSoftCap: 100
      },
      safetyFence: {
        enabled: true,
        maxForceAskPerTurn: 1
      },
      testCraft: {
        enabled: true,
        injectGuidance: true,
        receiptReuseEnabled: true,
        receiptTtlHours: 24,
        maxLocalDeltaFiles: 3,
        dailyFullGuardEnabled: true
      }
    },
    projectPolicy: {
      enabled: true,
      defaultProfile: 'heavy_engineering',
      allowRepoOverride: true
    },
    devServers: {
      enabled: true,
      overviewPanelEnabled: true,
      agentToolsEnabled: true,
      autoEnableCdp: true,
      autoDetectEnabled: true,
      stopOnHostExit: true,
      maxLogLines: 1000,
      readyTimeoutSec: 30,
      showOtherWorkspaces: true
    },
    insights: {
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
      // 新装默认改用 Ctrl+Alt+K，避开 Antigravity v2.39+ 官方「搜索项目」快捷键 Ctrl+Shift+K（已持久化旧值仍完整保留）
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
    }
  }
});

const VALID_LARGE_CTX_ACTIONS = new Set(['deny', 'force_ask']);
const VALID_COLD_START_MODEL_SWITCH_ACTIONS = new Set(['terminate', 'warn']);
const VALID_COLD_START_IDLE_ACTIONS = new Set(['terminate', 'warn', 'off']);
const VALID_PROJECT_PROFILES = new Set(PROJECT_PROFILES);
const VALID_PERSONAL_PATH_POLICIES = new Set(['remote_only', 'always', 'warn_only']);
const VALID_FLEET_TAB_VISIBILITY = new Set(['always', 'when-children', 'hidden']);
const VALID_INSIGHTS_RANGES = new Set(INSIGHTS_RANGES);
const VALID_TIMELINE_GRANULARITIES = new Set(['step', 'turn']);
const VALID_TIMELINE_MODES = new Set(['total', 'delta']);
const VALID_CONTEXT_PLACEMENTS = new Set(CONTEXT_PLACEMENT_MODES);
const VALID_ACCOUNT_EMAIL_PRIVACY = new Set(ACCOUNT_EMAIL_PRIVACY_MODES);
const VALID_NUMBER_FORMATS = new Set(NUMBER_FORMAT_MODES);
const VALID_AUTO_OVERVIEW_STEPS = new Set(AUTO_OVERVIEW_STEPS_OPTIONS);
const VALID_DELTA_BASES = new Set(DELTA_BASE_MODES);
const VALID_TOOL_SORTS = new Set(TOOL_SORT_MODES);
const VALID_FILE_SORTS = new Set(FILE_SORT_MODES);
const MODAL_SHORTCUT_MOD_MAP = {
  ctrl: 'Ctrl',
  alt: 'Alt',
  shift: 'Shift',
  meta: 'Meta'
};
const REPO_SLUG_REGEX = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * 规范化并校验模态框快捷键（2~4 段，1~3 个不重复修饰键 + 单字母/数字主键）
 */
function sanitizeModalShortcut(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const parts = trimmed.split('+').map((p) => p.trim());
  if (parts.length < 2 || parts.length > 4) return fallback;
  const keyToken = parts[parts.length - 1];
  if (!/^[A-Za-z0-9]$/.test(keyToken)) return fallback;
  const seen = new Set();
  const mods = [];
  for (let i = 0; i < parts.length - 1; i += 1) {
    const canonical = MODAL_SHORTCUT_MOD_MAP[parts[i].toLowerCase()];
    if (!canonical) return fallback;
    seen.add(canonical);
    mods.push(canonical);
  }
  if (seen.size !== parts.length - 1) return fallback;
  return `${mods.join('+')}+${keyToken.toUpperCase()}`;
}

export function getPluginDataDir(overrideDir) {
  if (overrideDir && typeof overrideDir === 'string') return overrideDir;
  if (process.env.PLUGIN_DATA) return process.env.PLUGIN_DATA;
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'tiangong');
}

export function getSettingsPath(dataDir) {
  return join(getPluginDataDir(dataDir), 'settings.json');
}

export function cloneDefaults() {
  return structuredClone(DEFAULT_SETTINGS);
}

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

const FORBIDDEN_MERGE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function deepMergeObjects(base, patch) {
  if (!isPlainObject(patch)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (FORBIDDEN_MERGE_KEYS.has(k) || v === undefined) continue;
    if (isPlainObject(base[k]) && isPlainObject(v)) {
      out[k] = deepMergeObjects(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function clampNumber(val, fallback, min, max, integer = false) {
  if (val === null || val === undefined || typeof val === 'boolean') return fallback;
  if (typeof val === 'string' && val.trim() === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  return integer ? Math.round(clamped) : clamped;
}

function sanitizeAutoOverviewSteps(val, fallback) {
  if (
    val === null ||
    val === undefined ||
    typeof val === 'boolean' ||
    typeof val === 'object' ||
    typeof val === 'symbol'
  ) {
    return fallback;
  }
  if (typeof val === 'string' && val.trim() === '') return fallback;
  const n = Number(val);
  return VALID_AUTO_OVERVIEW_STEPS.has(n) ? n : fallback;
}

function toBool(val, fallback) {
  return typeof val === 'boolean' ? val : fallback;
}

function sanitizeRoleModel(val, fallback, catalogOpts) {
  const normalized = normalizeModelId(String(val || ''));
  return isValidCatalogModelId(normalized, catalogOpts) ? normalized : fallback;
}

function sanitizeSubagentTargetModel(val, fallback, catalogOpts) {
  const normalized = normalizeModelId(String(val || ''));
  return isValidSubagentTargetModel(normalized, catalogOpts) ? normalized : fallback;
}

function pickSelection({ roles, researchSubagentModel, workflowModel }) {
  return { roles, researchSubagentModel, workflowModel };
}

// 非当前账号不套用当前目录。只保留具体选择，切回该来源时再校验能力和绑定。
function routingProfiles(guard) {
  const profiles = {};
  const source = isPlainObject(guard.routingProfiles) ? { ...guard.routingProfiles } : {};
  if (guard.gatewayRouting && !source.gateway) source.gateway = guard.gatewayRouting;
  for (const [key, value] of Object.entries(source)) {
    if (!/^(?:native-unknown|gateway|(?:native|gateway)-[a-f0-9]{24})$/.test(key) || !isPlainObject(value)) continue;
    const clean = id => key === 'gateway' && gatewayTiers.includes(id) ? id : cleanId(id);
    const roles = {};
    for (const role of Object.keys(DEFAULT_SETTINGS.modules.quotaGuard.modelRouting.roles)) {
      if (value.roles?.[role] != null) roles[role] = clean(value.roles[role]);
    }
    const choice = profiles[key] = { roles };
    if (value.awaitingAccount === true) choice.awaitingAccount = true;
    for (const field of ['researchSubagentModel', 'workflowModel']) {
      if (value[field] != null) choice[field] = clean(value[field]);
    }
  }
  return profiles;
}

// 原始档案与运行投影分开：旧选择在首次读取时归属，备份自带档案时不认导出窗口的投影。
function bindLegacyRouting(guard, source) {
  if (!isPlainObject(guard)) return false;
  const mr = guard.modelRouting?.gateway && guard.nativeRouting ? guard.nativeRouting : guard.modelRouting;
  const native = isPlainObject(mr) && (mr.roles || mr.researchSubagentModel || mr.workflowModel);
  const claims = [['native-unknown', `native-${source.firstAccount || source.account}`]];
  if (source.anonymousId) claims.push([source.anonymousId, source.firstSourceId || source.sourceId]);
  const pending = source.account ? claims.filter(([id]) => guard.routingProfiles?.[id]?.awaitingAccount) : [];
  if (!native && !pending.length && !(source.tiers && (guard.gatewayRouting || guard.routingProfiles?.gateway))) return false;
  const profiles = routingProfiles(guard);
  // 启动先读设置，后收到账号。仅旧档可由同一来源的首个已识别账号接续一次。
  for (const [from, to] of pending) {
    if (!profiles[from]) continue;
    delete profiles[from].awaitingAccount;
    profiles[to] ??= profiles[from];
    delete profiles[from];
  }
  if (native) {
    const { roles, researchSubagentModel, workflowModel, gateway, ...shared } = mr;
    if (!gateway && !guard.routingProfiles) {
      const id = `native-${source.account || 'unknown'}`;
      const choice = deepMergeObjects(pickSelection(DEFAULT_SETTINGS.modules.quotaGuard.modelRouting), pickSelection(mr));
      if (JSON.stringify(choice) !== JSON.stringify(pickSelection(DEFAULT_SETTINGS.modules.quotaGuard.modelRouting))) {
        profiles[id] = source.account ? choice : { ...choice, awaitingAccount: true };
      }
    }
    guard.modelRouting = shared;
  }
  if (profiles.gateway && source.tiers) {
    profiles[source.sourceId] ??= gatewaySelection(profiles.gateway, source);
    if (!source.account) profiles[source.sourceId].awaitingAccount = true;
    delete profiles.gateway;
  }
  delete guard.nativeRouting;
  delete guard.gatewayRouting;
  guard.routingProfiles = routingProfiles({ routingProfiles: profiles });
  delete guard.routingSelection;
  return true;
}

/** 将输入与默认值合并，按当前目录校验运行时选择。 */
export function sanitizeSettings(raw, opts = {}) {
  const catalogOpts = (opts && typeof opts === 'object' && (opts.dataDir || opts.appDataDir))
    ? { dataDir: opts.dataDir, appDataDir: opts.appDataDir, accountKey: opts.source?.account }
    : undefined;
  const defaults = cloneDefaults();
  const merged = deepMergeObjects(defaults, isPlainObject(raw) ? raw : {});
  const dqg = defaults.modules.quotaGuard;
  const qg = isPlainObject(merged.modules?.quotaGuard) ? merged.modules.quotaGuard : dqg;
  const dds = defaults.modules.devServers;
  const ds = isPlainObject(merged.modules?.devServers) ? merged.modules.devServers : dds;
  const dpp = defaults.modules.projectPolicy;
  const pp = isPlainObject(merged.modules?.projectPolicy) ? merged.modules.projectPolicy : dpp;
  const dins = defaults.modules.insights;
  const ins = isPlainObject(merged.modules?.insights) ? merged.modules.insights : dins;
  const rem = isPlainObject(ins.reminders) ? ins.reminders : dins.reminders;
  const searchCfg = isPlainObject(ins.search) ? ins.search : dins.search;
  const au = isPlainObject(merged.autoUpdate) ? merged.autoUpdate : defaults.autoUpdate;
  const repoSlug = typeof au.repository === 'string' && REPO_SLUG_REGEX.test(au.repository.trim()) && !unsafeMemoryPath(au.repository)
    ? au.repository.trim()
    : defaults.autoUpdate.repository;

  const q = isPlainObject(qg.quota) ? qg.quota : dqg.quota;
  const cp = isPlainObject(qg.cacheProtection) ? qg.cacheProtection : dqg.cacheProtection;
  const projected = qg.modelRouting?.gateway === true;
  const profiles = routingProfiles(qg);
  const source = opts.source || (Object.keys(profiles).length ? readModelSource(opts) : null);
  const active = profiles[`native-${source?.account || 'unknown'}`];
  const mr = { ...dqg.modelRouting, ...(isPlainObject(qg.modelRouting) ? qg.modelRouting : {}) };
  if (projected) Object.assign(mr, pickSelection(dqg.modelRouting), qg.nativeRouting);
  if (active && (projected || !raw?.modules?.quotaGuard?.modelRouting?.roles)) Object.assign(mr, active);
  const roles = isPlainObject(mr.roles) ? mr.roles : dqg.modelRouting.roles;
  const sw = isPlainObject(qg.swarmWorkflow) ? qg.swarmWorkflow : dqg.swarmWorkflow;
  const lv = isPlainObject(qg.liveVerification) ? qg.liveVerification : dqg.liveVerification;
  const dr = isPlainObject(qg.dailyReview) ? qg.dailyReview : dqg.dailyReview;
  const uc = isPlainObject(qg.uiCraft) ? qg.uiCraft : dqg.uiCraft;
  const s3d = isPlainObject(qg.sculta3d) ? qg.sculta3d : dqg.sculta3d;
  const rh = isPlainObject(qg.repoHygiene) ? qg.repoHygiene : dqg.repoHygiene;
  const sr = isPlainObject(qg.sessionRelay) ? qg.sessionRelay : dqg.sessionRelay;
  const ev = isPlainObject(qg.evolution) ? qg.evolution : dqg.evolution;
  const sf = isPlainObject(qg.safetyFence) ? qg.safetyFence : dqg.safetyFence;
  const tc = isPlainObject(qg.testCraft) ? qg.testCraft : dqg.testCraft;

  const readOnlyTypes = Array.isArray(mr.readOnlySubagentTypes)
    ? [...new Set(mr.readOnlySubagentTypes.map((s) => String(s || '').trim()).filter((s) => s && !unsafeMemoryPath(s)))]
    : [...dqg.modelRouting.readOnlySubagentTypes];

  const swarm5hHard = clampNumber(q.swarm5hHardWindDownPct, dqg.quota.swarm5hHardWindDownPct, 0, 100);
  const swarm5hSoft = Math.max(
    swarm5hHard,
    clampNumber(q.swarm5hSoftFreezePct, dqg.quota.swarm5hSoftFreezePct, 0, 100)
  );
  const rawSchemaVersion = (
    isPlainObject(raw) &&
    typeof raw.schemaVersion === 'number' &&
    Number.isFinite(raw.schemaVersion)
  ) ? raw.schemaVersion : null;

  // v2 时代 sessionRelay 默认为 200K / 280K / 20 worker；升至 v3 时仅对仍停留在旧默认值的字段平滑迁移至 300K / 380K / 35 worker
  const migratedRelayCtxRaw = (
    rawSchemaVersion !== null &&
    rawSchemaVersion < 3 &&
    Number(sr.ctxThresholdTokens) === 200000
  )
    ? dqg.sessionRelay.ctxThresholdTokens
    : sr.ctxThresholdTokens;
  const migratedRelayFinalRaw = (
    rawSchemaVersion !== null &&
    rawSchemaVersion < 3 &&
    Number(sr.finalItemMaxCtxTokens) === 280000
  )
    ? dqg.sessionRelay.finalItemMaxCtxTokens
    : sr.finalItemMaxCtxTokens;
  const migratedRelayWorkersRaw = (
    rawSchemaVersion !== null &&
    rawSchemaVersion < 3 &&
    Number(sr.maxWorkers) === 20
  )
    ? dqg.sessionRelay.maxWorkers
    : sr.maxWorkers;

  // v6 时代 memoryRecallMaxChars 是召回短指引的总长度（默认 350）；v7 起改为情境提醒注入全文时的正文截断长度，仍停留在旧默认值的平滑迁移到新默认值
  const migratedRecallMaxCharsRaw = (
    rawSchemaVersion !== null &&
    rawSchemaVersion < 7 &&
    Number(ev.memoryRecallMaxChars) === 350
  )
    ? dqg.evolution.memoryRecallMaxChars
    : ev.memoryRecallMaxChars;

  const relayCtxThreshold = clampNumber(migratedRelayCtxRaw, dqg.sessionRelay.ctxThresholdTokens, 120000, 450000, true);
  const relayFinalCtx = Math.max(
    relayCtxThreshold,
    clampNumber(migratedRelayFinalRaw, dqg.sessionRelay.finalItemMaxCtxTokens, 150000, 450000, true)
  );
  // v1 时代 defaultOverviewRange 默认为 '7d'，历史保存过的旧配置文件会携带该旧默认值；升至 v2 时自动一次性迁移至 'cycle'
  const rawDefaultOverviewRange = (
    rawSchemaVersion !== null &&
    rawSchemaVersion < 2 &&
    ins.defaultOverviewRange === '7d'
  )
    ? dins.defaultOverviewRange
    : ins.defaultOverviewRange;

  return {
    schemaVersion: SCHEMA_VERSION,
    enabled: toBool(merged.enabled, defaults.enabled),
    autoUpdate: {
      autoCheckOnStart: toBool(au.autoCheckOnStart, defaults.autoUpdate.autoCheckOnStart),
      autoInstallOnIdle: toBool(au.autoInstallOnIdle, defaults.autoUpdate.autoInstallOnIdle),
      checkIntervalHours: clampNumber(au.checkIntervalHours, defaults.autoUpdate.checkIntervalHours, 1, 168, true),
      repository: repoSlug
    },
    modules: {
      quotaGuard: {
        enabled: toBool(qg.enabled, dqg.enabled),
        quota: {
          enabled: toBool(q.enabled, dqg.quota.enabled),
          freshnessMinutes: clampNumber(q.freshnessMinutes, dqg.quota.freshnessMinutes, 1, 1440, true),
          singleSession5hWindDownPct: clampNumber(q.singleSession5hWindDownPct, dqg.quota.singleSession5hWindDownPct, 0, 100),
          swarm5hSoftFreezePct: swarm5hSoft,
          swarm5hHardWindDownPct: swarm5hHard,
          weeklySoftFreezePct: clampNumber(q.weeklySoftFreezePct, dqg.quota.weeklySoftFreezePct, 1, 30, true),
          weeklyWindDownPct: clampNumber(q.weeklyWindDownPct, dqg.quota.weeklyWindDownPct, 0, 100),
          blockThirdPartyPool: toBool(q.blockThirdPartyPool, dqg.quota.blockThirdPartyPool)
        },
        cacheProtection: {
          coldStartBreakerEnabled: toBool(cp.coldStartBreakerEnabled, dqg.cacheProtection.coldStartBreakerEnabled),
          coldStartMinCtxTokens: clampNumber(cp.coldStartMinCtxTokens, dqg.cacheProtection.coldStartMinCtxTokens, 10000, 2000000, true),
          coldStartIdleMinutes: clampNumber(cp.coldStartIdleMinutes, dqg.cacheProtection.coldStartIdleMinutes, 1, 1440, true),
          coldStartModelSwitchAction: VALID_COLD_START_MODEL_SWITCH_ACTIONS.has(cp.coldStartModelSwitchAction)
            ? cp.coldStartModelSwitchAction
            : dqg.cacheProtection.coldStartModelSwitchAction,
          coldStartIdleAction: VALID_COLD_START_IDLE_ACTIONS.has(cp.coldStartIdleAction)
            ? cp.coldStartIdleAction
            : dqg.cacheProtection.coldStartIdleAction,
          exemptAutomationColdStart: toBool(cp.exemptAutomationColdStart, dqg.cacheProtection.exemptAutomationColdStart),
          blockDuplicateSameModelSwitch: toBool(cp.blockDuplicateSameModelSwitch, dqg.cacheProtection.blockDuplicateSameModelSwitch),
          blockLargeCtxModelSwitch: toBool(cp.blockLargeCtxModelSwitch, dqg.cacheProtection.blockLargeCtxModelSwitch),
          largeCtxSwitchThresholdTokens: clampNumber(cp.largeCtxSwitchThresholdTokens, dqg.cacheProtection.largeCtxSwitchThresholdTokens, 10000, 2000000, true),
          largeCtxSwitchAction: VALID_LARGE_CTX_ACTIONS.has(cp.largeCtxSwitchAction)
            ? cp.largeCtxSwitchAction
            : dqg.cacheProtection.largeCtxSwitchAction
        },
        ...(Object.keys(profiles).length ? { routingProfiles: profiles } : {}),
        modelRouting: {
          requireExplicitSwarmModel: toBool(mr.requireExplicitSwarmModel, dqg.modelRouting.requireExplicitSwarmModel),
          autoFillModelByRoleName: toBool(mr.autoFillModelByRoleName, dqg.modelRouting.autoFillModelByRoleName),
          enforceMonitorModel: toBool(mr.enforceMonitorModel, dqg.modelRouting.enforceMonitorModel),
          enforceResearchSubagentFlash: toBool(mr.enforceResearchSubagentFlash, dqg.modelRouting.enforceResearchSubagentFlash),
          overrideSubagentFlash: toBool(mr.overrideSubagentFlash, dqg.modelRouting.overrideSubagentFlash),
          researchSubagentModel: sanitizeSubagentTargetModel(
            mr.researchSubagentModel,
            dqg.modelRouting.researchSubagentModel,
            catalogOpts
          ),
          workflowModel: typeof mr.workflowModel === 'string' && mr.workflowModel.trim()
            ? sanitizeSubagentTargetModel(mr.workflowModel, '', catalogOpts)
            : '',
          readOnlySubagentTypes: readOnlyTypes.length > 0 ? readOnlyTypes : [...dqg.modelRouting.readOnlySubagentTypes],
          roles: {
            l1Core: sanitizeRoleModel(roles.l1Core, dqg.modelRouting.roles.l1Core, catalogOpts),
            codeReviewer: sanitizeRoleModel(roles.codeReviewer, dqg.modelRouting.roles.codeReviewer, catalogOpts),
            lightReviewer: sanitizeRoleModel(roles.lightReviewer, dqg.modelRouting.roles.lightReviewer, catalogOpts),
            visualReviewer: sanitizeRoleModel(roles.visualReviewer, dqg.modelRouting.roles.visualReviewer, catalogOpts),
            l2Worker: sanitizeRoleModel(roles.l2Worker, dqg.modelRouting.roles.l2Worker, catalogOpts),
            fixer: sanitizeRoleModel(roles.fixer, dqg.modelRouting.roles.fixer, catalogOpts),
            monitor: sanitizeRoleModel(roles.monitor, dqg.modelRouting.roles.monitor, catalogOpts)
          }
        },
        swarmWorkflow: {
          requireBlueprintGate: toBool(sw.requireBlueprintGate, dqg.swarmWorkflow.requireBlueprintGate),
          autoReviewLoopEnabled: toBool(sw.autoReviewLoopEnabled, dqg.swarmWorkflow.autoReviewLoopEnabled),
          stopGateRequireReview: toBool(sw.stopGateRequireReview, dqg.swarmWorkflow.stopGateRequireReview),
          escalationRetryLimit: clampNumber(sw.escalationRetryLimit, dqg.swarmWorkflow.escalationRetryLimit, 1, 10, true),
          planDriftReminderEnabled: toBool(sw.planDriftReminderEnabled, dqg.swarmWorkflow.planDriftReminderEnabled),
          planDriftMinMissingWorkers: clampNumber(sw.planDriftMinMissingWorkers, dqg.swarmWorkflow.planDriftMinMissingWorkers, 1, 20, true)
        },
        liveVerification: {
          enabled: toBool(lv.enabled, dqg.liveVerification.enabled),
          stopGateEnabled: toBool(lv.stopGateEnabled, dqg.liveVerification.stopGateEnabled)
        },
        dailyReview: {
          enabled: toBool(dr.enabled, dqg.dailyReview.enabled),
          commitGateEnabled: toBool(dr.commitGateEnabled, dqg.dailyReview.commitGateEnabled),
          stopGateEnabled: toBool(dr.stopGateEnabled, dqg.dailyReview.stopGateEnabled),
          minSubstantiveFiles: clampNumber(dr.minSubstantiveFiles, dqg.dailyReview.minSubstantiveFiles, 1, 50, true),
          minChangedLines: clampNumber(dr.minChangedLines, dqg.dailyReview.minChangedLines, 10, 5000, true),
          maxInterceptsPerBatch: clampNumber(dr.maxInterceptsPerBatch, dqg.dailyReview.maxInterceptsPerBatch, 1, 5, true)
        },
        uiCraft: {
          enabled: toBool(uc.enabled, dqg.uiCraft.enabled),
          autoInjectEnabled: toBool(uc.autoInjectEnabled, dqg.uiCraft.autoInjectEnabled),
          staticAuditEnabled: toBool(uc.staticAuditEnabled, dqg.uiCraft.staticAuditEnabled)
        },
        sculta3d: {
          enabled: toBool(s3d.enabled, dqg.sculta3d.enabled),
          autoInjectEnabled: toBool(s3d.autoInjectEnabled, dqg.sculta3d.autoInjectEnabled)
        },
        repoHygiene: (() => {
          const warnBytes = clampNumber(rh.maxRuleWarnBytes, dqg.repoHygiene.maxRuleWarnBytes, 4096, 65536, true);
          const blockBytes = Math.max(
            warnBytes,
            clampNumber(rh.maxRuleBlockBytes, dqg.repoHygiene.maxRuleBlockBytes, 4096, 131072, true)
          );
          return {
            enabled: toBool(rh.enabled, dqg.repoHygiene.enabled),
            commitGateEnabled: toBool(rh.commitGateEnabled, dqg.repoHygiene.commitGateEnabled),
            reviewAttachEnabled: toBool(rh.reviewAttachEnabled, dqg.repoHygiene.reviewAttachEnabled),
            blockPersonalPaths: VALID_PERSONAL_PATH_POLICIES.has(rh.blockPersonalPaths)
              ? rh.blockPersonalPaths
              : dqg.repoHygiene.blockPersonalPaths,
            maxRuleWarnBytes: warnBytes,
            maxRuleBlockBytes: blockBytes,
            maxInterceptsPerBatch: clampNumber(rh.maxInterceptsPerBatch, dqg.repoHygiene.maxInterceptsPerBatch, 1, 5, true)
          };
        })(),
        sessionRelay: {
          enabled: toBool(sr.enabled, dqg.sessionRelay.enabled),
          ctxThresholdTokens: relayCtxThreshold,
          finalItemMaxCtxTokens: relayFinalCtx,
          maxCompactions: clampNumber(sr.maxCompactions, dqg.sessionRelay.maxCompactions, 1, 5, true),
          maxWorkers: clampNumber(migratedRelayWorkersRaw, dqg.sessionRelay.maxWorkers, 0, 200, true),
          maxHops: clampNumber(sr.maxHops, dqg.sessionRelay.maxHops, 1, 50, true),
          maxStagnantHops: clampNumber(sr.maxStagnantHops, dqg.sessionRelay.maxStagnantHops, 1, 10, true),
          confirmRunningTimeoutSec: clampNumber(sr.confirmRunningTimeoutSec, dqg.sessionRelay.confirmRunningTimeoutSec, 3, 60, true)
        },
        evolution: {
          enabled: toBool(ev.enabled, dqg.evolution.enabled),
          autoEvolveEnabled: toBool(ev.autoEvolveEnabled, dqg.evolution.autoEvolveEnabled),
          frictionCollectionEnabled: toBool(ev.frictionCollectionEnabled, dqg.evolution.frictionCollectionEnabled),
          instantMemoryEnabled: toBool(ev.instantMemoryEnabled, dqg.evolution.instantMemoryEnabled),
          memoryRecallEnabled: toBool(ev.memoryRecallEnabled, dqg.evolution.memoryRecallEnabled),
          memoryRecallMaxChars: clampNumber(migratedRecallMaxCharsRaw, dqg.evolution.memoryRecallMaxChars, 200, 3000, true),
          memoryRecallMaxPerTurn: clampNumber(ev.memoryRecallMaxPerTurn, dqg.evolution.memoryRecallMaxPerTurn, 1, 3, true),
          miningIntervalHours: clampNumber(ev.miningIntervalHours, dqg.evolution.miningIntervalHours, 1, 24, true),
          inboxSoftCap: clampNumber(ev.inboxSoftCap, dqg.evolution.inboxSoftCap, 20, 500, true)
        },
        safetyFence: {
          enabled: toBool(sf.enabled, dqg.safetyFence.enabled),
          maxForceAskPerTurn: clampNumber(sf.maxForceAskPerTurn, dqg.safetyFence.maxForceAskPerTurn, 0, 3, true)
        },
        testCraft: {
          enabled: toBool(tc.enabled, dqg.testCraft.enabled),
          injectGuidance: toBool(tc.injectGuidance, dqg.testCraft.injectGuidance),
          receiptReuseEnabled: toBool(tc.receiptReuseEnabled, dqg.testCraft.receiptReuseEnabled),
          receiptTtlHours: clampNumber(tc.receiptTtlHours, dqg.testCraft.receiptTtlHours, 1, 168, true),
          maxLocalDeltaFiles: clampNumber(tc.maxLocalDeltaFiles, dqg.testCraft.maxLocalDeltaFiles, 0, 12, true),
          dailyFullGuardEnabled: toBool(tc.dailyFullGuardEnabled, dqg.testCraft.dailyFullGuardEnabled)
        }
      },
      projectPolicy: {
        enabled: toBool(pp.enabled, dpp.enabled),
        defaultProfile: VALID_PROJECT_PROFILES.has(pp.defaultProfile)
          ? pp.defaultProfile
          : dpp.defaultProfile,
        allowRepoOverride: toBool(pp.allowRepoOverride, dpp.allowRepoOverride)
      },
      devServers: {
        enabled: toBool(ds.enabled, dds.enabled),
        overviewPanelEnabled: toBool(ds.overviewPanelEnabled, dds.overviewPanelEnabled),
        agentToolsEnabled: toBool(ds.agentToolsEnabled, dds.agentToolsEnabled),
        autoEnableCdp: toBool(ds.autoEnableCdp, dds.autoEnableCdp),
        autoDetectEnabled: toBool(ds.autoDetectEnabled, dds.autoDetectEnabled),
        stopOnHostExit: toBool(ds.stopOnHostExit, dds.stopOnHostExit),
        maxLogLines: clampNumber(ds.maxLogLines, dds.maxLogLines, 100, 5000, true),
        readyTimeoutSec: clampNumber(ds.readyTimeoutSec, dds.readyTimeoutSec, 5, 120, true),
        showOtherWorkspaces: toBool(ds.showOtherWorkspaces, dds.showOtherWorkspaces)
      },
      insights: {
        enabled: toBool(ins.enabled, dins.enabled),
        sessionTabsEnabled: toBool(ins.sessionTabsEnabled, dins.sessionTabsEnabled),
        resetTabOnConversationChange: toBool(ins.resetTabOnConversationChange, dins.resetTabOnConversationChange),
        fleetTabVisibility: VALID_FLEET_TAB_VISIBILITY.has(ins.fleetTabVisibility)
          ? ins.fleetTabVisibility
          : dins.fleetTabVisibility,
        defaultOverviewRange: VALID_INSIGHTS_RANGES.has(rawDefaultOverviewRange)
          ? rawDefaultOverviewRange
          : dins.defaultOverviewRange,
        defaultTimelineGranularity: VALID_TIMELINE_GRANULARITIES.has(ins.defaultTimelineGranularity)
          ? ins.defaultTimelineGranularity
          : dins.defaultTimelineGranularity,
        defaultTimelineMode: VALID_TIMELINE_MODES.has(ins.defaultTimelineMode)
          ? ins.defaultTimelineMode
          : dins.defaultTimelineMode,
        contextPlacement: VALID_CONTEXT_PLACEMENTS.has(ins.contextPlacement)
          ? ins.contextPlacement
          : dins.contextPlacement,
        overviewAutoSteps: sanitizeAutoOverviewSteps(ins.overviewAutoSteps, dins.overviewAutoSteps),
        defaultDeltaBase: VALID_DELTA_BASES.has(ins.defaultDeltaBase)
          ? ins.defaultDeltaBase
          : dins.defaultDeltaBase,
        defaultToolSort: VALID_TOOL_SORTS.has(ins.defaultToolSort)
          ? ins.defaultToolSort
          : dins.defaultToolSort,
        defaultFileSort: VALID_FILE_SORTS.has(ins.defaultFileSort)
          ? ins.defaultFileSort
          : dins.defaultFileSort,
        contextJumpEnabled: toBool(ins.contextJumpEnabled, dins.contextJumpEnabled),
        contextModalShortcut: sanitizeModalShortcut(ins.contextModalShortcut, dins.contextModalShortcut),
        accountEmailPrivacy: VALID_ACCOUNT_EMAIL_PRIVACY.has(ins.accountEmailPrivacy)
          ? ins.accountEmailPrivacy
          : dins.accountEmailPrivacy,
        numberFormat: VALID_NUMBER_FORMATS.has(ins.numberFormat)
          ? ins.numberFormat
          : dins.numberFormat,
        reminders: {
          titleBadgeEnabled: toBool(rem.titleBadgeEnabled, dins.reminders.titleBadgeEnabled),
          systemNotificationEnabled: toBool(rem.systemNotificationEnabled, dins.reminders.systemNotificationEnabled),
          cacheIdleLeadMinutes: clampNumber(rem.cacheIdleLeadMinutes, dins.reminders.cacheIdleLeadMinutes, 2, 30, true),
          cooldownSec: clampNumber(rem.cooldownSec, dins.reminders.cooldownSec, 10, 600, true)
        },
        search: {
          enabled: toBool(searchCfg.enabled, dins.search.enabled),
          indexClaudeHistory: toBool(searchCfg.indexClaudeHistory, dins.search.indexClaudeHistory)
        }
      }
    }
  };
}

/**
 * 读取配置（不存在或 JSON 损坏时 Fail-Open 返回完整默认值；写路径可开启 throwOnIoError 避免瞬态锁重置配置）
 */
export function loadSettings(opts = {}) {
  const source = opts.source || readModelSource(opts);
  return projectRouting(loadStoredSettings({ ...opts, source }), source);
}

function loadStoredSettings({ dataDir, source, throwOnIoError = false } = {}) {
  const filePath = getSettingsPath(dataDir);
  let text;
  try {
    text = readFileSyncWithRetry(filePath);
  } catch (err) {
    if (throwOnIoError) throw err;
    return cloneDefaults();
  }
  if (text === null) return cloneDefaults();
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (bindLegacyRouting(parsed?.modules?.quotaGuard, source)) {
      // 锁内重读，不覆盖并发保存或校准修改；不可写时仍可读取原配置。
      try {
        const dir = getPluginDataDir(dataDir);
        assertManagedFile(dir, filePath + '.lock');
        return withFileLockSync(filePath + '.lock', () => {
          const record = readManagedRecord(dir, filePath);
          if (bindLegacyRouting(record.value?.modules?.quotaGuard, source)) record.write(record.value);
          return sanitizeSettings(record.value, { dataDir, source });
        });
      } catch (err) { if (throwOnIoError) throw err; }
    }
    return sanitizeSettings(parsed, { dataDir, source });
  } catch {
    return cloneDefaults();
  }
}

/**
 * 原子保存配置（锁内读改写，支持增量 patch 深度合并，避免并发读写或瞬态锁覆盖丢失配置）
 */
export function saveSettings(patchOrFull, { dataDir, replace = false, expectedCalibration, expectedSourceId } = {}) {
  const dir = getPluginDataDir(dataDir);
  const target = join(dir, 'settings.json');
  assertManagedFile(dir, target + '.lock');
  requireCredentialFree(patchOrFull);
  return withFileLockSync(`${target}.lock`, () => {
    const record = readManagedRecord(dir, target);
    const source = readModelSource({ dataDir: dir });
    const options = { dataDir: dir, source };
    if (expectedSourceId && expectedSourceId !== source.sourceId) throw new Error('模型来源已切换，请刷新模型目录后再保存');
    const raw = replace ? structuredClone(patchOrFull) : record.value;
    bindLegacyRouting(raw?.modules?.quotaGuard, source);
    const base = sanitizeSettings(raw, options);
    // 校准和面板用同一把锁。旧窗口的在途编辑不能覆盖刚审批或撤销的单项设置。
    if (!replace && expectedCalibration) {
      for (const group of ['uiCraft', 'sculta3d', 'dailyReview']) {
        const key = group === 'dailyReview' ? 'minSubstantiveFiles' : 'autoInjectEnabled';
        const expected = expectedCalibration[group]?.[key];
        const incoming = patchOrFull?.modules?.quotaGuard?.[group]?.[key];
        const actual = base.modules.quotaGuard[group][key];
        if (incoming !== undefined && expected !== undefined && expected !== actual && incoming !== actual) {
          throw new Error('校准设置已变化，请核对最新值后重试');
        }
      }
    }
    const patch = isPlainObject(patchOrFull) ? patchOrFull : {};
    const incoming = patch.modules?.quotaGuard?.modelRouting;
    const merged = replace ? raw : deepMergeObjects(base, patch);
    if (!replace && incoming?.gateway && !source.tiers) throw new Error('模型来源已切换，请刷新模型目录后再保存');
    if (!replace && source.tiers && incoming) {
      const { gateway, roles, researchSubagentModel, workflowModel, ...shared } = incoming;
      merged.modules.quotaGuard.modelRouting = { ...base.modules.quotaGuard.modelRouting, ...shared };
    }
    const next = sanitizeSettings(merged, options);
    const guard = next.modules.quotaGuard;
    const profiles = guard.routingProfiles ||= {};
    const { roles, researchSubagentModel, workflowModel, ...shared } = guard.modelRouting;
    const nativeId = `native-${source.account || 'unknown'}`;
    if (!replace && !source.tiers && incoming) {
      const before = base.modules.quotaGuard.modelRouting;
      const previous = profiles[nativeId];
      // 完整表单可能带回目录暂缺时的默认值，不得拿它覆盖未编辑的原始选择。
      const keep = (id, old, stored) => id === old ? stored ?? id : id;
      const selection = {
        roles: Object.fromEntries(Object.entries(roles).map(([key, id]) => [key, keep(id, before.roles[key], previous?.roles?.[key])])),
        researchSubagentModel: keep(researchSubagentModel, before.researchSubagentModel, previous?.researchSubagentModel),
        workflowModel: keep(workflowModel, before.workflowModel, previous?.workflowModel)
      };
      if (JSON.stringify(selection) === JSON.stringify(pickSelection(DEFAULT_SETTINGS.modules.quotaGuard.modelRouting))) delete profiles[nativeId];
      else profiles[nativeId] = previous?.awaitingAccount ? { ...selection, awaitingAccount: true } : selection;
    }
    if (source.tiers && !replace && (incoming?.gateway || patch.modules?.quotaGuard?.routingSelection || profiles.gateway)) {
      const previous = gatewaySelection(profiles[source.sourceId] ?? profiles.gateway, source);
      const edit = patch.modules?.quotaGuard?.routingSelection ?? incoming;
      const pending = profiles[source.sourceId]?.awaitingAccount || (!source.account && profiles.gateway);
      profiles[source.sourceId] = gatewaySelection(deepMergeObjects(previous, edit), source);
      if (pending) profiles[source.sourceId].awaitingAccount = true;
      delete profiles.gateway;
    }
    if (!Object.keys(profiles).length) delete guard.routingProfiles;
    guard.modelRouting = shared;
    record.write(next);
    return projectRouting(sanitizeSettings(next, options), source);
  });
}

/**
 * 一键恢复默认配置
 */
export function resetSettings({ dataDir, strict = false } = {}) {
  try {
    return saveSettings(cloneDefaults(), { dataDir, replace: true });
  } catch (error) {
    // JSON 语法损坏时读取已按默认值运行。保留原文件供人工修正，避免借重置覆盖用户原文。
    if (!strict && error instanceof SyntaxError) return cloneDefaults();
    throw error;
  }
}
