/**
 * 天工跨宿主轻量质量与工艺版配置加载器（Claude 桌面端 / Codex 桌面端共用）
 * - 零第三方运行时依赖，零 Sidecar，全链路 Fail-Open
 * - 默认配置文件：~/.tiangong/guard-settings.json（不存在时使用与 AG 一致的开箱默认值）
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const DEFAULT_GUARD_SETTINGS = Object.freeze({
  enabled: true,
  safetyFence: Object.freeze({
    enabled: true,
    maxForceAskPerTurn: 0
  }),
  repoHygiene: Object.freeze({
    enabled: true,
    commitGateEnabled: true,
    maxInterceptsPerBatch: 1
  }),
  dailyReview: Object.freeze({
    enabled: true,
    commitGateEnabled: true,
    stopGateEnabled: true,
    minFiles: 3,
    minLines: 60,
    maxInterceptsPerBatch: 1
  }),
  liveVerification: Object.freeze({
    enabled: true,
    stopGateEnabled: true
  }),
  uiCraft: Object.freeze({
    enabled: true
  }),
  codegraph: Object.freeze({
    enabled: true
  })
});

function isPlainObject(v) {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function mergeSection(defaults, override) {
  const src = isPlainObject(override) ? override : {};
  return { ...defaults, ...src };
}

export function resolveTiangongHomeDir(options = {}) {
  const explicit = String(options.tiangongHome || process.env.TIANGONG_HOME || '').trim();
  if (explicit) return resolve(explicit);
  return join(homedir(), '.tiangong');
}

export function resolveGuardDataDir(options = {}) {
  const explicit = String(options.dataDir || process.env.TIANGONG_GUARD_DATA_DIR || '').trim();
  if (explicit) return resolve(explicit);
  return join(resolveTiangongHomeDir(options), 'guard-data');
}

export function resolveGuardSettingsPath(options = {}) {
  const explicit = String(options.settingsPath || process.env.TIANGONG_GUARD_SETTINGS_PATH || '').trim();
  if (explicit) return resolve(explicit);
  if (options.tiangongHome) return join(resolve(options.tiangongHome), 'guard-settings.json');
  if (options.dataDir) return join(resolve(options.dataDir), 'guard-settings.json');
  return join(resolveTiangongHomeDir(options), 'guard-settings.json');
}

export function loadGuardSettings(options = {}) {
  if (isPlainObject(options.settings)) {
    return normalizeGuardSettings(options.settings);
  }
  const filePath = resolveGuardSettingsPath(options);
  try {
    if (!existsSync(filePath)) return normalizeGuardSettings({});
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = raw.trim() ? JSON.parse(raw) : {};
    return normalizeGuardSettings(parsed);
  } catch {
    return normalizeGuardSettings({});
  }
}

export function normalizeGuardSettings(raw) {
  const src = isPlainObject(raw) ? raw : {};
  const sf = mergeSection(DEFAULT_GUARD_SETTINGS.safetyFence, src.safetyFence);
  const rh = mergeSection(DEFAULT_GUARD_SETTINGS.repoHygiene, src.repoHygiene);
  const dr = mergeSection(DEFAULT_GUARD_SETTINGS.dailyReview, src.dailyReview);
  const lv = mergeSection(DEFAULT_GUARD_SETTINGS.liveVerification, src.liveVerification);
  const uc = mergeSection(DEFAULT_GUARD_SETTINGS.uiCraft, src.uiCraft);
  const cg = mergeSection(DEFAULT_GUARD_SETTINGS.codegraph, src.codegraph);

  return {
    enabled: src.enabled !== false,
    safetyFence: {
      enabled: sf.enabled !== false,
      maxForceAskPerTurn: clampInt(sf.maxForceAskPerTurn, 0, 5, DEFAULT_GUARD_SETTINGS.safetyFence.maxForceAskPerTurn)
    },
    repoHygiene: {
      enabled: rh.enabled !== false,
      commitGateEnabled: rh.commitGateEnabled !== false,
      maxInterceptsPerBatch: clampInt(rh.maxInterceptsPerBatch, 1, 5, DEFAULT_GUARD_SETTINGS.repoHygiene.maxInterceptsPerBatch)
    },
    dailyReview: {
      enabled: dr.enabled !== false,
      commitGateEnabled: dr.commitGateEnabled !== false,
      stopGateEnabled: dr.stopGateEnabled !== false,
      minFiles: clampInt(dr.minFiles, 1, 50, DEFAULT_GUARD_SETTINGS.dailyReview.minFiles),
      minLines: clampInt(dr.minLines, 10, 5000, DEFAULT_GUARD_SETTINGS.dailyReview.minLines),
      maxInterceptsPerBatch: clampInt(dr.maxInterceptsPerBatch, 1, 5, DEFAULT_GUARD_SETTINGS.dailyReview.maxInterceptsPerBatch)
    },
    liveVerification: {
      enabled: lv.enabled !== false,
      stopGateEnabled: lv.stopGateEnabled !== false
    },
    uiCraft: {
      enabled: uc.enabled !== false
    },
    codegraph: {
      enabled: cg.enabled !== false
    }
  };
}

/**
 * 将跨宿主轻量配置投影为既有核心模块（safety-fence / repo-hygiene-audit）兼容的 settings 结构
 */
export function toCompatCoreSettings(guardSettings) {
  const gs = normalizeGuardSettings(guardSettings);
  return {
    enabled: gs.enabled,
    modules: {
      quotaGuard: {
        enabled: gs.enabled,
        safetyFence: {
          enabled: gs.safetyFence.enabled,
          maxForceAskPerTurn: gs.safetyFence.maxForceAskPerTurn
        },
        repoHygiene: {
          enabled: gs.repoHygiene.enabled,
          commitGateEnabled: gs.repoHygiene.commitGateEnabled,
          maxInterceptsPerBatch: gs.repoHygiene.maxInterceptsPerBatch
        }
      }
    }
  };
}
