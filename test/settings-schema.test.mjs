import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_SETTINGS,
  SCHEMA_VERSION,
  loadSettings,
  sanitizeSettings,
  saveSettings
} from '../src/core/settings.mjs';
import {
  EVOLUTION_DB_SCHEMA_VERSION,
  EVOLUTION_SCHEMA_VERSION,
  INBOX_STATUSES,
  INBOX_TARGET_KINDS,
  MAX_FULL_GUIDANCE_CHARS,
  MAX_INDEX_GUIDANCE_CHARS,
  MAX_MEMORY_INDEX_BYTES,
  MAX_MEMORY_INDEX_ENTRIES,
  MAX_REPO_POLICY_BYTES,
  MAX_SIGNAL_LINE_BYTES,
  MAX_STACK_TAGS,
  MAX_STACK_TAG_LEN,
  MEMORY_SCOPES,
  MEMORY_SOURCE_TYPES,
  MEMORY_HEALTH_STATES,
  MEMORY_STATUSES,
  MEMORY_TIERS,
  MEMORY_TRIGGER_KINDS,
  MEMORY_TYPES,
  POLICY_HARD_DENIED_KEYS,
  POLICY_HARD_DENIED_PREFIXES,
  PROJECT_PROFILES,
  REPO_POLICY_ALLOWED_KEYS,
  REPO_POLICY_TIGHTEN_MIN_KEYS,
  SIGNAL_TYPES
} from '../src/core/evolution-contract.mjs';
import {
  normalizeWorkspaceRoot,
  realpathWithNearestAncestor,
  resolveGitMainWorktreeRoot,
  workspaceHash
} from '../src/core/workspace-key.mjs';
import {
  matchGlob,
  matchPathGlob,
  matchSegmentWildcard,
  normalizeGlobSegments,
  normalizeSlashes
} from '../src/core/path-glob.mjs';
import {
  BIDI_CONTROL_RE,
  PLACEHOLDER_USERNAMES,
  SECRET_PATTERNS,
  isPlaceholderUsername,
  maskSecretToken,
  redactSensitiveObject,
  redactSensitiveText
} from '../src/core/privacy-redact.mjs';
import {
  appendPendingSignal,
  computeSignalUid,
  getPendingSignalsPath,
  resolvePluginDataDir
} from '../src/core/friction-log.mjs';
import {
  computeLegacyWorkspaceHash,
  deleteServerConfig,
  loadWorkspaceServerConfigs,
  upsertServerConfig
} from '../src/modules/dev-servers/config.mjs';
import {
  maybeUpdateModelCatalog,
  resetModelCatalogCacheMemory
} from '../src/core/model-catalog-cache.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs = [];

function makeTempDir(prefix = 'tg-w0-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('settings v5: 默认值完整冻结且 v4 -> v5 平滑补齐新字段', () => {
  assert.equal(SCHEMA_VERSION, 8);
  assert.equal(DEFAULT_SETTINGS.schemaVersion, 8);

  const cp = DEFAULT_SETTINGS.modules.quotaGuard.cacheProtection;
  assert.equal(cp.coldStartModelSwitchAction, 'terminate');
  assert.equal(cp.coldStartIdleAction, 'warn');

  assert.deepEqual(DEFAULT_SETTINGS.modules.quotaGuard.evolution, {
    enabled: true,
    autoEvolveEnabled: true,
    frictionCollectionEnabled: true,
    instantMemoryEnabled: true,
    memoryRecallEnabled: true,
    memoryRecallMaxChars: 1200,
    memoryRecallMaxPerTurn: 2,
    miningIntervalHours: 6,
    inboxSoftCap: 100
  });

  assert.deepEqual(DEFAULT_SETTINGS.modules.quotaGuard.safetyFence, {
    enabled: true,
    maxForceAskPerTurn: 1
  });

  assert.deepEqual(DEFAULT_SETTINGS.modules.projectPolicy, {
    enabled: true,
    defaultProfile: 'heavy_engineering',
    allowRepoOverride: true
  });

  assert.deepEqual(DEFAULT_SETTINGS.modules.insights.reminders, {
    titleBadgeEnabled: true,
    systemNotificationEnabled: false,
    cacheIdleLeadMinutes: 8,
    cooldownSec: 60
  });

  // 模拟 v4 持久化配置，验证迁移到 v5 保留既有自定义项并自动补齐新字段默认
  const dir = makeTempDir('tg-settings-v4-');
  const v4Doc = {
    schemaVersion: 4,
    enabled: true,
    modules: {
      quotaGuard: {
        cacheProtection: {
          coldStartIdleMinutes: 45,
          largeCtxSwitchAction: 'force_ask'
        }
      },
      insights: {
        defaultOverviewRange: '7d',
        numberFormat: 'zh'
      }
    }
  };
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(v4Doc, null, 2) + '\n', 'utf8');

  const loaded = loadSettings({ dataDir: dir });
  assert.equal(loaded.schemaVersion, 8);
  assert.equal(loaded.modules.quotaGuard.cacheProtection.coldStartIdleMinutes, 45);
  assert.equal(loaded.modules.quotaGuard.cacheProtection.largeCtxSwitchAction, 'force_ask');
  assert.equal(loaded.modules.quotaGuard.cacheProtection.coldStartModelSwitchAction, 'terminate');
  assert.equal(loaded.modules.quotaGuard.cacheProtection.coldStartIdleAction, 'warn');
  assert.equal(loaded.modules.quotaGuard.evolution.memoryRecallMaxChars, 1200);
  assert.equal(loaded.modules.quotaGuard.safetyFence.maxForceAskPerTurn, 1);
  assert.equal(loaded.modules.projectPolicy.defaultProfile, 'heavy_engineering');
  assert.equal(loaded.modules.insights.defaultOverviewRange, '7d');
  assert.equal(loaded.modules.insights.reminders.cacheIdleLeadMinutes, 8);

  // 增量 patch 保存新字段并复读
  const saved = saveSettings({
    modules: {
      quotaGuard: {
        cacheProtection: { coldStartModelSwitchAction: 'warn', coldStartIdleAction: 'off' },
        evolution: { memoryRecallMaxChars: 420, miningIntervalHours: 12 },
        safetyFence: { maxForceAskPerTurn: 2 }
      },
      projectPolicy: { defaultProfile: 'light_mode', allowRepoOverride: false },
      insights: { reminders: { systemNotificationEnabled: true, cooldownSec: 120 } }
    }
  }, { dataDir: dir });

  assert.equal(saved.schemaVersion, 8);
  assert.equal(saved.modules.quotaGuard.cacheProtection.coldStartModelSwitchAction, 'warn');
  assert.equal(saved.modules.quotaGuard.cacheProtection.coldStartIdleAction, 'off');
  assert.equal(saved.modules.quotaGuard.evolution.memoryRecallMaxChars, 420);
  assert.equal(saved.modules.quotaGuard.evolution.miningIntervalHours, 12);
  assert.equal(saved.modules.quotaGuard.safetyFence.maxForceAskPerTurn, 2);
  assert.equal(saved.modules.projectPolicy.defaultProfile, 'light_mode');
  assert.equal(saved.modules.projectPolicy.allowRepoOverride, false);
  assert.equal(saved.modules.insights.reminders.systemNotificationEnabled, true);
  assert.equal(saved.modules.insights.reminders.cooldownSec, 120);
});

test('settings v5: 非法枚举回退默认、越界数值钳位、非数字回退与原型污染免疫', () => {
  // 非法枚举、下界钳位与非法布尔
  const low = sanitizeSettings({
    modules: {
      quotaGuard: {
        cacheProtection: {
          coldStartModelSwitchAction: 'off', // 不在 ['terminate', 'warn'] 白名单
          coldStartIdleAction: 'silent_drop'
        },
        evolution: {
          enabled: 'yes',
          frictionCollectionEnabled: 1,
          memoryRecallEnabled: null,
          memoryRecallMaxChars: 10,
          memoryRecallMaxPerTurn: 0,
          miningIntervalHours: -3,
          inboxSoftCap: 5
        },
        safetyFence: {
          enabled: 'false',
          maxForceAskPerTurn: -1
        }
      },
      projectPolicy: {
        enabled: 0,
        defaultProfile: 'unknown_profile',
        allowRepoOverride: 'no'
      },
      insights: {
        reminders: {
          titleBadgeEnabled: 'invalid',
          systemNotificationEnabled: 1,
          cacheIdleLeadMinutes: 1,
          cooldownSec: 3
        }
      }
    }
  });

  assert.equal(low.modules.quotaGuard.cacheProtection.coldStartModelSwitchAction, 'terminate');
  assert.equal(low.modules.quotaGuard.cacheProtection.coldStartIdleAction, 'warn');
  assert.equal(low.modules.quotaGuard.evolution.enabled, true);
  assert.equal(low.modules.quotaGuard.evolution.frictionCollectionEnabled, true);
  assert.equal(low.modules.quotaGuard.evolution.memoryRecallEnabled, true);
  assert.equal(low.modules.quotaGuard.evolution.memoryRecallMaxChars, 200);
  assert.equal(low.modules.quotaGuard.evolution.memoryRecallMaxPerTurn, 1);
  assert.equal(low.modules.quotaGuard.evolution.miningIntervalHours, 1);
  assert.equal(low.modules.quotaGuard.evolution.inboxSoftCap, 20);
  assert.equal(low.modules.quotaGuard.safetyFence.enabled, true);
  assert.equal(low.modules.quotaGuard.safetyFence.maxForceAskPerTurn, 0);
  assert.equal(low.modules.projectPolicy.enabled, true);
  assert.equal(low.modules.projectPolicy.defaultProfile, 'heavy_engineering');
  assert.equal(low.modules.projectPolicy.allowRepoOverride, true);
  assert.equal(low.modules.insights.reminders.titleBadgeEnabled, true);
  assert.equal(low.modules.insights.reminders.systemNotificationEnabled, false);
  assert.equal(low.modules.insights.reminders.cacheIdleLeadMinutes, 2);
  assert.equal(low.modules.insights.reminders.cooldownSec, 10);

  // 上界钳位与小数取整
  const high = sanitizeSettings({
    modules: {
      quotaGuard: {
        evolution: {
          memoryRecallMaxChars: 9999,
          memoryRecallMaxPerTurn: 10,
          miningIntervalHours: 72,
          inboxSoftCap: 1000
        },
        safetyFence: { maxForceAskPerTurn: 9 }
      },
      insights: {
        reminders: {
          cacheIdleLeadMinutes: 99,
          cooldownSec: 9999
        }
      }
    }
  });

  assert.equal(high.modules.quotaGuard.evolution.memoryRecallMaxChars, 3000);
  assert.equal(high.modules.quotaGuard.evolution.memoryRecallMaxPerTurn, 3);
  assert.equal(high.modules.quotaGuard.evolution.miningIntervalHours, 24);
  assert.equal(high.modules.quotaGuard.evolution.inboxSoftCap, 500);
  assert.equal(high.modules.quotaGuard.safetyFence.maxForceAskPerTurn, 3);
  assert.equal(high.modules.insights.reminders.cacheIdleLeadMinutes, 30);
  assert.equal(high.modules.insights.reminders.cooldownSec, 600);

  // 空串 / null / boolean / NaN / Infinity 绝不转成 0 或 NaN
  const weirdNums = sanitizeSettings({
    modules: {
      quotaGuard: {
        evolution: {
          memoryRecallMaxChars: '',
          memoryRecallMaxPerTurn: null,
          miningIntervalHours: false,
          inboxSoftCap: Number.NaN
        },
        safetyFence: { maxForceAskPerTurn: true }
      },
      insights: {
        reminders: {
          cacheIdleLeadMinutes: '   ',
          cooldownSec: Number.POSITIVE_INFINITY
        }
      }
    }
  });

  assert.equal(weirdNums.modules.quotaGuard.evolution.memoryRecallMaxChars, 1200);
  assert.equal(weirdNums.modules.quotaGuard.evolution.memoryRecallMaxPerTurn, 2);
  assert.equal(weirdNums.modules.quotaGuard.evolution.miningIntervalHours, 6);
  assert.equal(weirdNums.modules.quotaGuard.evolution.inboxSoftCap, 100);
  assert.equal(weirdNums.modules.quotaGuard.safetyFence.maxForceAskPerTurn, 1);
  assert.equal(weirdNums.modules.insights.reminders.cacheIdleLeadMinutes, 8);
  assert.equal(weirdNums.modules.insights.reminders.cooldownSec, 60);

  // 原型污染免疫（__proto__ / constructor / prototype 在顶层与嵌套模块均被彻底忽略）
  const hostileJson = JSON.parse(
    '{"__proto__":{"tgPollutedTop":true},"constructor":{"prototype":{"tgPollutedCtor":true}},"prototype":{"tgPollutedProto":true},' +
    '"modules":{"__proto__":{"tgPollutedMod":true},"projectPolicy":{"__proto__":{"tgPollutedPP":true},"defaultProfile":"light_mode"},' +
    '"quotaGuard":{"evolution":{"constructor":{"prototype":{"tgPollutedEv":true}},"inboxSoftCap":250}},' +
    '"insights":{"reminders":{"prototype":{"tgPollutedRem":true},"cooldownSec":90}}}}'
  );
  const safe = sanitizeSettings(hostileJson);
  assert.equal(({}).tgPollutedTop, undefined);
  assert.equal(({}).tgPollutedCtor, undefined);
  assert.equal(({}).tgPollutedProto, undefined);
  assert.equal(({}).tgPollutedMod, undefined);
  assert.equal(({}).tgPollutedPP, undefined);
  assert.equal(({}).tgPollutedEv, undefined);
  assert.equal(({}).tgPollutedRem, undefined);
  assert.equal(Object.hasOwn(safe, 'prototype'), false);
  assert.equal(safe.modules.projectPolicy.defaultProfile, 'light_mode');
  assert.equal(safe.modules.quotaGuard.evolution.inboxSoftCap, 250);
  assert.equal(safe.modules.insights.reminders.cooldownSec, 90);
});

test('settings v6: 默认值、v5 -> v6 平滑迁移 insights.search、非法布尔回退与持久化保持', () => {
  assert.equal(SCHEMA_VERSION, 8);
  assert.equal(DEFAULT_SETTINGS.schemaVersion, 8);
  assert.deepEqual(DEFAULT_SETTINGS.modules.insights.search, {
    enabled: true,
    indexClaudeHistory: false
  });

  // 1. 模拟旧 v5 持久化配置（不含 insights.search），验证加载后自动补齐默认值并升至 v6，且保留既有自定义项
  const dir = makeTempDir('tg-settings-v5-');
  const v5Doc = {
    schemaVersion: 5,
    enabled: true,
    modules: {
      insights: {
        defaultOverviewRange: '30d',
        reminders: {
          titleBadgeEnabled: false,
          cooldownSec: 90
        }
      }
    }
  };
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(v5Doc, null, 2) + '\n', 'utf8');

  const loaded = loadSettings({ dataDir: dir });
  assert.equal(loaded.schemaVersion, 8);
  assert.equal(loaded.modules.insights.defaultOverviewRange, '30d');
  assert.equal(loaded.modules.insights.reminders.titleBadgeEnabled, false);
  assert.equal(loaded.modules.insights.reminders.cooldownSec, 90);
  assert.deepEqual(loaded.modules.insights.search, {
    enabled: true,
    indexClaudeHistory: false
  });

  // 2. 非布尔非法值（字符串/数字/null 及整个 search 分支非对象）安全回退默认，单字段越界不影响合法兄弟字段
  for (const invalidSearch of [
    { enabled: 'false', indexClaudeHistory: 'true' },
    { enabled: 0, indexClaudeHistory: 1 },
    { enabled: null, indexClaudeHistory: null },
    null,
    'invalid'
  ]) {
    const sanitized = sanitizeSettings({
      modules: {
        insights: {
          search: invalidSearch
        }
      }
    });
    assert.equal(sanitized.schemaVersion, 8);
    assert.deepEqual(sanitized.modules.insights.search, {
      enabled: true,
      indexClaudeHistory: false
    });
  }

  assert.deepEqual(
    sanitizeSettings({ modules: { insights: { search: { enabled: 'yes', indexClaudeHistory: true } } } }).modules.insights.search,
    { enabled: true, indexClaudeHistory: true }
  );
  assert.deepEqual(
    sanitizeSettings({ modules: { insights: { search: { enabled: false, indexClaudeHistory: 1 } } } }).modules.insights.search,
    { enabled: false, indexClaudeHistory: false }
  );

  // 3. 显式配置 { enabled: false, indexClaudeHistory: true } 持久化与重新读取保持不变
  const saved = saveSettings({
    modules: {
      insights: {
        search: {
          enabled: false,
          indexClaudeHistory: true
        }
      }
    }
  }, { dataDir: dir });
  assert.equal(saved.schemaVersion, 8);
  assert.equal(saved.modules.insights.defaultOverviewRange, '30d');
  assert.deepEqual(saved.modules.insights.search, {
    enabled: false,
    indexClaudeHistory: true
  });

  const reloaded = loadSettings({ dataDir: dir });
  assert.equal(reloaded.schemaVersion, 8);
  assert.equal(reloaded.modules.insights.defaultOverviewRange, '30d');
  assert.deepEqual(reloaded.modules.insights.search, {
    enabled: false,
    indexClaudeHistory: true
  });
});

test('settings v7: 仍停留在旧默认 350 的 memoryRecallMaxChars 平滑迁移到 1200，显式改过的值保留', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tg-settings-v7-'));
  try {
    const v6Doc = (chars) => ({
      schemaVersion: 6,
      enabled: true,
      modules: { quotaGuard: { enabled: true, evolution: { memoryRecallMaxChars: chars } } }
    });
    writeFileSync(join(dir, 'settings.json'), JSON.stringify(v6Doc(350)), 'utf8');
    assert.equal(loadSettings({ dataDir: dir }).modules.quotaGuard.evolution.memoryRecallMaxChars, 1200);
    writeFileSync(join(dir, 'settings.json'), JSON.stringify(v6Doc(420)), 'utf8');
    assert.equal(loadSettings({ dataDir: dir }).modules.quotaGuard.evolution.memoryRecallMaxChars, 420);
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ ...v6Doc(350), schemaVersion: 7 }), 'utf8');
    assert.equal(loadSettings({ dataDir: dir }).modules.quotaGuard.evolution.memoryRecallMaxChars, 350, 'v7 里显式设为 350 不再迁移');

    // v7 -> v8 平滑迁移：旧版 swarmWorkflow 与 sessionCycle 静默剥离，不报错且保留其余自定义配置
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({
      schemaVersion: 7,
      enabled: true,
      modules: {
        quotaGuard: {
          enabled: true,
          swarmWorkflow: { requireBlueprintGate: true, escalationRetryLimit: 3 },
          sessionCycle: { enabled: true, ctxThresholdTokens: 300000 },
          dailyReview: { minSubstantiveFiles: 5 }
        }
      }
    }), 'utf8');
    const migratedV8 = loadSettings({ dataDir: dir });
    assert.equal(migratedV8.schemaVersion, 8);
    assert.equal('swarmWorkflow' in migratedV8.modules.quotaGuard, false);
    assert.equal('sessionCycle' in migratedV8.modules.quotaGuard, false);
    assert.equal(migratedV8.modules.quotaGuard.dailyReview.minSubstantiveFiles, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('evolution-contract: 冻结契约常量完备且不可变', () => {
  assert.equal(EVOLUTION_SCHEMA_VERSION, 1);
  assert.equal(EVOLUTION_DB_SCHEMA_VERSION, 3);
  assert.equal(Object.isFrozen(SIGNAL_TYPES), true);
  assert.deepEqual(SIGNAL_TYPES, [
    'cmd_fail', 'cmd_fail_then_fix', 'repeat_file_edit', 'gate_intercept', 'escape_hatch',
    'inject', 'inject_outcome', 'memory_hit', 'user_correction', 'memory_intent', 'user_feedback',
    'degrade_event', 'memory_delivery'
  ]);
  assert.deepEqual(MEMORY_SCOPES, ['project_private', 'project_shared', 'stack', 'global']);
  assert.deepEqual(MEMORY_SOURCE_TYPES, ['native', 'external']);
  assert.deepEqual(MEMORY_STATUSES, ['active', 'stale', 'archived']);
  assert.deepEqual(MEMORY_TYPES, ['user', 'feedback', 'project', 'reference', 'lesson']);
  assert.deepEqual(MEMORY_TIERS, ['T0', 'T1', 'T2', 'T3', 'T4']);
  assert.deepEqual(MEMORY_TRIGGER_KINDS, ['error_category', 'fingerprint', 'command', 'path', 'keyword', 'behavior']);
  assert.equal(Object.isFrozen(MEMORY_HEALTH_STATES), true);
  assert.deepEqual(INBOX_TARGET_KINDS, [
    'memory_private', 'memory_shared', 'memory_stack', 'memory_global', 'memory_update',
    'tier_change', 'rule_patch', 'hygiene_rule', 'checklist_item', 'skill_draft',
    'tiangong_calibration', 'stale_cleanup'
  ]);
  assert.deepEqual(INBOX_STATUSES, ['pending', 'approved', 'rejected']);
  assert.deepEqual(PROJECT_PROFILES, ['heavy_engineering', 'light_mode']);
  assert.equal(REPO_POLICY_ALLOWED_KEYS.length, 9);
  assert.deepEqual(REPO_POLICY_TIGHTEN_MIN_KEYS, [
    'dailyReview.minSubstantiveFiles',
    'dailyReview.minChangedLines'
  ]);
  assert.ok(POLICY_HARD_DENIED_KEYS.includes('blockThirdPartyPool'));
  assert.ok(POLICY_HARD_DENIED_KEYS.includes('repoHygiene.commitGateEnabled'));
  assert.deepEqual(POLICY_HARD_DENIED_PREFIXES, [
    'cacheProtection.',
    'safetyFence.',
    'evolution.',
    'autoUpdate.'
  ]);
  assert.equal(MAX_SIGNAL_LINE_BYTES, 4096);
  assert.equal(MAX_MEMORY_INDEX_ENTRIES, 200);
  assert.equal(MAX_MEMORY_INDEX_BYTES, 98304);
  assert.equal(MAX_INDEX_GUIDANCE_CHARS, 120);
  assert.equal(MAX_FULL_GUIDANCE_CHARS, 800);
  assert.equal(MAX_STACK_TAGS, 8);
  assert.equal(MAX_STACK_TAG_LEN, 32);
  assert.equal(MAX_REPO_POLICY_BYTES, 65536);
});

test('workspace-key: 大小写/正反斜杠/尾斜杠/中文空格路径/真实 git worktree 折叠与 submodule 防误折', () => {
  const base = makeTempDir('tg-ws-key-');
  const mainRepo = join(base, '主仓库 Demo Project');
  const wtRepo = join(base, '分支 Worktree 中文');
  const submodDir = join(base, 'submod-repo');
  mkdirSync(mainRepo, { recursive: true });
  mkdirSync(submodDir, { recursive: true });

  // 初始化真实 git 仓库与 worktree
  execFileSync('git', ['-C', mainRepo, 'init'], { stdio: 'ignore' });
  execFileSync('git', ['-C', mainRepo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', mainRepo, 'config', 'user.name', 'Tester'], { stdio: 'ignore' });
  writeFileSync(join(mainRepo, 'README.md'), '# demo\n', 'utf8');
  execFileSync('git', ['-C', mainRepo, 'add', 'README.md'], { stdio: 'ignore' });
  execFileSync('git', ['-C', mainRepo, 'commit', '-m', 'init'], { stdio: 'ignore' });
  execFileSync('git', ['-C', mainRepo, 'worktree', 'add', '-b', 'feat-wt', wtRepo], { stdio: 'ignore' });

  const mainNorm = normalizeWorkspaceRoot(mainRepo);
  const mainHash = workspaceHash(mainRepo);
  const expectedHashInput = (/^[a-z]:\//i.test(mainNorm) || process.platform === 'win32')
    ? mainNorm.toLowerCase()
    : mainNorm;
  assert.equal(mainNorm.includes('\\'), false);
  assert.equal(mainNorm.endsWith('/'), false);
  assert.match(mainHash, /^[a-f0-9]{16}$/);
  assert.equal(
    mainHash,
    createHash('sha256').update(expectedHashInput, 'utf8').digest('hex').slice(0, 16)
  );

  // requireExists: false 时，尚不存在目录的大小写/斜杠变体在 Windows 下亦折叠为同一 hash
  const missingUpper = ['D:', 'Foo', 'Bar'].join('\\');
  const missingLower = ['d:', 'foo', 'bar'].join('\\');
  const missingSlash = 'D:/Foo/Bar/';
  assert.equal(
    workspaceHash(missingUpper, { requireExists: false }),
    workspaceHash(missingLower, { requireExists: false })
  );
  assert.equal(
    workspaceHash(missingUpper, { requireExists: false }),
    workspaceHash(missingSlash, { requireExists: false })
  );

  // 正反斜杠与尾斜杠一致
  const slashTrail = mainRepo.replace(/\\/g, '/') + '///';
  assert.equal(normalizeWorkspaceRoot(slashTrail), mainNorm);
  assert.equal(workspaceHash(slashTrail), mainHash);

  // Windows 盘符与目录大小写折叠为完全一致的路径与 hash
  if (process.platform === 'win32' && /^[a-z]:/i.test(mainRepo)) {
    const upperDrive = mainRepo[0].toUpperCase() + mainRepo.slice(1) + '\\';
    const lowerAll = mainRepo.toLowerCase();
    assert.equal(normalizeWorkspaceRoot(upperDrive), mainNorm);
    assert.equal(normalizeWorkspaceRoot(lowerAll), mainNorm);
    assert.equal(workspaceHash(upperDrive), mainHash);
    assert.equal(workspaceHash(lowerAll), mainHash);
  }

  // 真实 git worktree 默认折叠到主仓库根
  assert.equal(normalizeWorkspaceRoot(wtRepo), mainNorm);
  assert.equal(workspaceHash(wtRepo), mainHash);

  // collapseWorktree: false 保留 worktree 自身规范路径
  const wtOwn = normalizeWorkspaceRoot(wtRepo, { collapseWorktree: false });
  assert.notEqual(wtOwn, mainNorm);
  assert.notEqual(workspaceHash(wtRepo, { collapseWorktree: false }), mainHash);

  // 路径本身位于 /.git/worktrees/<name> 时直接回溯到主仓库根
  const wtEntries = readdirSync(join(mainRepo, '.git', 'worktrees'));
  assert.ok(wtEntries.length >= 1, 'git worktree 应在 .git/worktrees 下创建元数据目录');
  const wtGitDir = join(mainRepo, '.git', 'worktrees', wtEntries[0]);
  assert.equal(resolveGitMainWorktreeRoot(wtGitDir), mainNorm);
  assert.equal(normalizeWorkspaceRoot(wtGitDir), mainNorm);

  // submodule（.git 文件指向 .git/modules/sub）绝不能误折叠到父仓库
  const fakeModulesDir = join(mainRepo, '.git', 'modules', 'submod');
  mkdirSync(fakeModulesDir, { recursive: true });
  writeFileSync(join(submodDir, '.git'), `gitdir: ${fakeModulesDir}\n`, 'utf8');
  const subNorm = normalizeWorkspaceRoot(submodDir);
  assert.notEqual(subNorm, mainNorm);

  // realpathWithNearestAncestor 支持尚不存在的嵌套子路径与符号链接
  const missingNested = join(mainRepo, 'not-yet', 'deep', 'dir');
  const resolvedMissing = realpathWithNearestAncestor(missingNested);
  assert.equal(resolvedMissing, join(realpathSync.native ? realpathSync.native(mainRepo) : realpathSync(mainRepo), 'not-yet', 'deep', 'dir'));

  const linkDir = join(base, 'sym-to-main');
  symlinkSync(mainRepo, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(normalizeWorkspaceRoot(linkDir), mainNorm);
  assert.equal(workspaceHash(linkDir), mainHash);

  // 非法输入校验与 Fail-Open
  assert.throws(() => normalizeWorkspaceRoot(''), /不能为空/);
  assert.throws(() => normalizeWorkspaceRoot('bad\0path'), /空字节/);
  assert.throws(() => normalizeWorkspaceRoot(join(base, 'no-such-dir')), /不存在/);
  assert.throws(() => normalizeWorkspaceRoot(join(mainRepo, 'README.md')), /不是有效目录/);
  assert.equal(resolveGitMainWorktreeRoot(''), '');
  assert.equal(resolveGitMainWorktreeRoot(null), null);
});

test('path-glob: 路径分隔归一化、单段通配、跨目录 ** 与 matchGlob 边界行为', () => {
  assert.equal(normalizeSlashes('  .\\src\\core\\settings.mjs  '), 'src/core/settings.mjs');
  assert.equal(normalizeSlashes('./a/b/c.js'), 'a/b/c.js');

  assert.equal(matchSegmentWildcard('*.mjs', 'settings.mjs'), true);
  assert.equal(matchSegmentWildcard('test-?.js', 'test-1.js'), true);
  assert.equal(matchSegmentWildcard('test-?.js', 'test-12.js'), false);

  assert.deepEqual(normalizeGlobSegments('src/**/**/core/***/*.MJS'), ['src', '**', 'core', '*', '*.mjs']);
  assert.equal(matchPathGlob(['src', '**', '*.mjs'], ['src', 'settings.mjs']), true);
  assert.equal(matchPathGlob(['src', '**', '*.mjs'], ['src', 'core', 'sub', 'settings.mjs']), true);
  assert.equal(matchPathGlob(['src', '**', '*.mjs'], ['test', 'settings.mjs']), false);

  // matchGlob 兼容字符串、无斜杠文件名模式与预拆分数组
  assert.equal(matchGlob('src/**/*.mjs', 'src\\core\\settings.mjs'), true);
  assert.equal(matchGlob('src/**/*.mjs', './src/hooks/dispatch.mjs'), true);
  assert.equal(matchGlob('src/**/*.mjs', 'src/ui/app.ts'), false);
  assert.equal(matchGlob('*.json', 'config/settings.JSON'), true);
  assert.equal(matchGlob('**', 'any/deep/file.txt'), true);
  assert.equal(matchGlob(normalizeGlobSegments('src/core/**'), 'src/core/workspace-key.mjs'), true);
  assert.equal(matchGlob('', 'src/core/settings.mjs'), false);
  assert.equal(matchGlob('src/**', ''), false);
  assert.equal(matchGlob(null, 'src/a.js'), false);

  // 极端重复星号不发生指数回溯（防 ReDoS）
  const evilPat = 'a/**/**/**/**/**/b/**/**/**/c/*.js';
  const evilPath = 'a/1/2/3/4/5/6/7/8/9/10/b/1/2/3/4/5/c/file.ts';
  const t0 = Date.now();
  assert.equal(matchGlob(evilPat, evilPath), false);
  assert.ok(Date.now() - t0 < 200);
});

test('privacy-redact: 凭据/私钥/会话 URI/Bidi/个人路径脱敏、占位符豁免与对象循环引用安全', () => {
  assert.ok(PLACEHOLDER_USERNAMES.has('alice'));
  assert.ok(Array.isArray(SECRET_PATTERNS) && SECRET_PATTERNS.length >= 5);
  assert.equal(isPlaceholderUsername('alice'), true);
  assert.equal(isPlaceholderUsername('<user>'), true);
  assert.equal(isPlaceholderUsername('${USER}'), true);
  assert.equal(isPlaceholderUsername('real_engineer_99'), false);

  // 动态拼接凭据与会话 URI，确保测试源码本身不触发仓库静态扫描
  const realGh = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'].join('_');
  const realPat = ['github_pat', '11ABCDEFG_012345678901234567890123456789'].join('_');
  const realAiza = ['AIza', 'SyDaB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV'].join('');
  const realSk = ['sk', 'AbCdEfGhIjKlMnOpQrStUvWxYz123456'].join('-');
  const exGh = ['ghp', 'EXAMPLE12345678901234567890'].join('_');
  const fakeSk = ['sk', 'FAKE000000000000000000000000'].join('-');
  const realPem = [
    ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join(''),
    'MIIEowIBAAKCAQEAtokenbodyline1',
    ['-----END ', 'RSA PRIVATE KEY-----'].join('')
  ].join('\n');
  const placeholderPem = ['-----BEGIN ', 'PRIVATE KEY----- PLACEHOLDER'].join('');

  const realConv = 'conversation://' + 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
  const zeroConv = 'conversation://' + '00000000-0000-0000-0000-000000000000';
  const winRealPath = ['C:', 'Users', 'jdoe_real', 'AppData', 'Local', 'cfg.json'].join('\\');
  const winPlaceholderPath = ['C:', 'Users', 'alice', 'demo', 'file.txt'].join('\\');
  const posixRealPath = ['/home', 'jdoe_real', 'work', 'app.js'].join('/');
  const posixPlaceholderPath = ['/Users', 'bob', 'work', 'app.js'].join('/');
  const driveCurrentUserPath = ['D:', 'jdoe_real', 'TianGong', 'src'].join('\\');

  const inputText = [
    `gh=${realGh} pat=${realPat}`,
    `aiza=${realAiza} sk=${realSk}`,
    `ex=${exGh} fake=${fakeSk}`,
    realPem,
    placeholderPem,
    `conv=${realConv} zero=${zeroConv}`,
    `win=${winRealPath} winEx=${winPlaceholderPath}`,
    `posix=${posixRealPath} posixEx=${posixPlaceholderPath}`,
    `drive=${driveCurrentUserPath}`,
    `bidi=abc\u202Edef\u2066ghi`
  ].join('\n');

  const redacted = redactSensitiveText(inputText, { currentUserName: 'jdoe_real' });

  // 真实凭据被脱敏
  assert.equal(redacted.includes(realGh), false);
  assert.equal(redacted.includes(maskSecretToken(realGh)), true);
  assert.equal(redacted.includes(realPat), false);
  assert.equal(redacted.includes(realAiza), false);
  assert.equal(redacted.includes(realSk), false);
  assert.equal(redacted.includes('MIIEowIBAAKCAQEAtokenbodyline1'), false);
  assert.equal(redacted.includes('<REDACTED_PRIVATE_KEY>'), true);

  // 占位符凭据保留
  assert.equal(redacted.includes(exGh), true);
  assert.equal(redacted.includes(fakeSk), true);
  assert.equal(redacted.includes(placeholderPem), true);

  // 真实 conversation URI 脱敏，全零占位符保留
  assert.equal(redacted.includes(realConv), false);
  assert.equal(redacted.includes('conversation://<redacted>'), true);
  assert.equal(redacted.includes(zeroConv), true);

  // 个人路径脱敏，占位符路径保留
  assert.equal(redacted.includes('jdoe_real'), false);
  assert.equal(redacted.includes('<USER_HOME>/AppData/Local/cfg.json'), true);
  assert.equal(redacted.includes('<USER_HOME>/work/app.js'), true);
  assert.equal(redacted.includes('<USER_HOME>/TianGong/src'), true);
  assert.equal(redacted.includes(winPlaceholderPath), true);
  assert.equal(redacted.includes(posixPlaceholderPath), true);

  // Bidi 控制字符清除
  BIDI_CONTROL_RE.lastIndex = 0;
  assert.equal(BIDI_CONTROL_RE.test(redacted), false);
  assert.equal(redacted.includes('bidi=abcdefghi'), true);

  // redactSensitiveObject：深度克隆、不修改入参、循环引用安全、共享 DAG 正常克隆、深度上限 12
  const sharedLeaf = { token: realGh };
  const cyclic = {
    path: winRealPath,
    left: sharedLeaf,
    right: sharedLeaf,
    list: [realConv, 42, true, null]
  };
  cyclic.self = cyclic;

  const cloned = redactSensitiveObject(cyclic, { currentUserName: 'jdoe_real' });
  assert.notEqual(cloned, cyclic);
  assert.equal(cyclic.path, winRealPath, '原对象不得被就地修改');
  assert.equal(sharedLeaf.token, realGh, '原嵌套对象不得被就地修改');
  assert.equal(cloned.path, '<USER_HOME>/AppData/Local/cfg.json');
  assert.equal(cloned.left.token, maskSecretToken(realGh));
  assert.equal(cloned.right.token, maskSecretToken(realGh), '非循环共享对象须正常脱敏');
  assert.equal(cloned.self, '[Circular]');
  assert.equal(cloned.list[0], 'conversation://<redacted>');
  assert.equal(cloned.list[1], 42);

  // 超过深度 12 截断为 [MaxDepth]
  let deep = { secret: realSk };
  for (let i = 0; i < 15; i += 1) {
    deep = { child: deep };
  }
  const deepCloned = redactSensitiveObject(deep);
  let cursor = deepCloned;
  for (let i = 0; i < 12; i += 1) {
    cursor = cursor.child;
  }
  assert.equal(cursor, '[MaxDepth]');
});

test('friction-log: 路径解析、幂等 uid、正常写入、>4KB 合法 JSON 安全裁剪与静态零 SQLite 断言', () => {
  // 1. 静态断言源码绝不引入 node:sqlite 或 settings.mjs
  const srcText = readFileSync(join(REPO_ROOT, 'src', 'core', 'friction-log.mjs'), 'utf8');
  assert.equal(/node:sqlite/.test(srcText), false, 'friction-log.mjs 严禁 import node:sqlite');
  assert.equal(/settings\.mjs/.test(srcText), false, 'friction-log.mjs 严禁 import settings.mjs');

  // 2. 路径解析与 uid 幂等性
  const dir = makeTempDir('tg-friction-');
  assert.equal(resolvePluginDataDir({ dataDir: dir }), dir);
  assert.equal(getPendingSignalsPath(dir), join(dir, 'pending-signals.jsonl'));

  const uidA = computeSignalUid({
    ts: 1700000000000,
    conversationId: 'conv-1',
    signalType: 'cmd_fail',
    target: 'npm test',
    fingerprint: 'abcd1234'
  });
  const uidB = computeSignalUid({
    ts: 1700000000000,
    conversationId: 'conv-1',
    type: 'cmd_fail',
    target: 'npm test',
    fingerprint: 'abcd1234'
  });
  assert.equal(uidA, uidB);
  assert.match(uidA, /^[a-f0-9]{24}$/);

  // 3. 正常写入与 extra 字段归并到 payload
  const res1 = appendPendingSignal({
    type: 'inject',
    ts: 1700000001000,
    workspaceHash: '0123456789abcdef',
    conversationId: 'conv-1',
    channel: 'ui_craft',
    signal: 'command'
  }, { dataDir: dir });
  assert.equal(res1.ok, true);
  assert.equal(res1.truncated, false);
  assert.ok(res1.bytes <= MAX_SIGNAL_LINE_BYTES);

  // 4. 超大 payload + 超大 target（含多字节中文与 CJK 扩展区代理对字符）安全裁剪为合法 JSON 且 <= 4096 字节
  const bigChinese = '中文报错日志详情'.repeat(800);
  const surrogateChunk = '\uD840\uDC00'.repeat(600);
  const resBigPayload = appendPendingSignal({
    signalType: 'cmd_fail',
    ts: 1700000002000,
    workspaceHash: '0123456789abcdef',
    conversationId: 'conv-2',
    target: 'npm run build ' + '子模块路径/'.repeat(500),
    fingerprint: 'fp1234567890abcd',
    payload: {
      stderr: bigChinese + surrogateChunk,
      nested: { count: 99n }
    }
  }, { dataDir: dir });
  assert.equal(resBigPayload.ok, true);
  assert.equal(resBigPayload.truncated, true);
  assert.ok(resBigPayload.bytes <= MAX_SIGNAL_LINE_BYTES);

  // 循环引用 payload 也能 Fail-Open 安全写入
  const cyclicPayload = { tag: 'loop' };
  cyclicPayload.self = cyclicPayload;
  const resCyclic = appendPendingSignal({
    type: 'memory_hit',
    ts: 1700000003000,
    conversationId: 'conv-3',
    payload: cyclicPayload
  }, { dataDir: dir });
  assert.equal(resCyclic.ok, true);

  // 逐行校验全部写入均为 <= 4096 UTF-8 字节的合法 JSON
  const rawLines = readFileSync(getPendingSignalsPath(dir), 'utf8').trim().split('\n');
  assert.equal(rawLines.length, 3);
  for (const line of rawLines) {
    assert.ok(Buffer.byteLength(`${line}\n`, 'utf8') <= MAX_SIGNAL_LINE_BYTES);
    assert.doesNotThrow(() => JSON.parse(line));
  }
  const parsed0 = JSON.parse(rawLines[0]);
  assert.equal(parsed0.signalType, 'inject');
  assert.equal(parsed0.payload.channel, 'ui_craft');
  assert.equal(parsed0.payload.signal, 'command');

  const parsed1 = JSON.parse(rawLines[1]);
  assert.equal(parsed1.truncated, true);
  assert.equal(parsed1.signalType, 'cmd_fail');

  const parsed2 = JSON.parse(rawLines[2]);
  assert.equal(parsed2.payload.self, '[Circular]');

  // 5. 非法输入与写入异常 Fail-Open 不抛错
  assert.equal(appendPendingSignal(null, { dataDir: dir }).ok, false);
  assert.equal(appendPendingSignal({}, { dataDir: dir }).ok, false);
  const fileAsDir = join(dir, 'not-a-dir');
  writeFileSync(fileAsDir, 'x', 'utf8');
  assert.equal(appendPendingSignal({ type: 'cmd_fail' }, { dataDir: fileAsDir }).ok, false);

  // 6. 自定义超长 signal.uid (>64 字节) 幂等映射且严格满足 4096 字节单行上限
  const uidDir = makeTempDir('tg-friction-uid-');
  const oversizedUid = 'u'.repeat(5000);
  const resLongUid1 = appendPendingSignal({
    uid: oversizedUid,
    type: 'cmd_fail',
    target: 't'.repeat(2000)
  }, { dataDir: uidDir });
  const resLongUid2 = appendPendingSignal({
    uid: oversizedUid,
    type: 'cmd_fail',
    target: 't'.repeat(2000)
  }, { dataDir: uidDir });
  assert.equal(resLongUid1.ok, true);
  assert.equal(resLongUid2.ok, true);
  assert.equal(resLongUid1.uid, resLongUid2.uid);
  assert.match(resLongUid1.uid, /^[a-f0-9]{24}$/);
  assert.ok(resLongUid1.bytes <= MAX_SIGNAL_LINE_BYTES);

  const uidLines = readFileSync(getPendingSignalsPath(uidDir), 'utf8').trim().split('\n');
  assert.equal(uidLines.length, 2);
  for (const line of uidLines) {
    assert.ok(Buffer.byteLength(`${line}\n`, 'utf8') <= MAX_SIGNAL_LINE_BYTES);
    const parsed = JSON.parse(line);
    assert.equal(parsed.uid, resLongUid1.uid);
  }
});

test('dev-servers/config: 兼容旧版 Windows 反斜杠私密配置 hash 的回退读取、upsert 迁移与 delete 防复活', () => {
  const base = makeTempDir('tg-legacy-srv-');
  const ws = join(base, 'LegacyRepo');
  const dataDir = join(base, 'plugin-data');
  const serversDir = join(dataDir, 'servers');
  mkdirSync(ws, { recursive: true });
  mkdirSync(serversDir, { recursive: true });

  const normRoot = normalizeWorkspaceRoot(ws);
  const newKey = workspaceHash(normRoot);
  const winBackslashLower = normRoot.replace(/\//g, '\\').toLowerCase();
  const legacyKey = createHash('sha256').update(winBackslashLower, 'utf8').digest('hex').slice(0, 16);

  if (process.platform === 'win32' || /^[a-z]:\//i.test(normRoot)) {
    assert.notEqual(legacyKey, newKey, 'Windows 路径新旧 hash 应不同以触发兼容迁移路径');
    const legacyPath = join(serversDir, `${legacyKey}.json`);
    const newPath = join(serversDir, `${newKey}.json`);

    // 1. 仅存在旧版 servers/<legacyHash>.json 时，loadWorkspaceServerConfigs 自动回退读取
    writeFileSync(
      legacyPath,
      JSON.stringify({
        version: '0.0.1',
        workspaceRoot: winBackslashLower,
        configurations: [
          { name: 'legacy-api', runtimeExecutable: 'node', runtimeArgs: ['api.mjs'], port: 4100 },
          { name: 'legacy-web', runtimeExecutable: 'node', runtimeArgs: ['web.mjs'], port: 4200 }
        ]
      }, null, 2) + '\n',
      'utf8'
    );

    const loaded = loadWorkspaceServerConfigs(ws, { dataDir });
    assert.equal(loaded.configs.length, 2);
    assert.equal(loaded.configs[0].name, 'legacy-api');
    assert.equal(loaded.configs[0].source, 'private');
    assert.equal(existsSync(newPath), false, '纯读取不应产生磁盘副作用');

    // 2. upsertServerConfig 以旧文件为基线写入新 privatePath，保留既有兄弟私密服务不丢失
    const upserted = upsertServerConfig(
      ws,
      { name: 'new-worker', runtimeExecutable: 'node', runtimeArgs: ['worker.mjs'] },
      { target: 'private', dataDir }
    );
    assert.equal(existsSync(newPath), true);
    assert.deepEqual(
      upserted.configs.map((c) => c.name).sort(),
      ['legacy-api', 'legacy-web', 'new-worker']
    );
    const migratedDoc = JSON.parse(readFileSync(newPath, 'utf8'));
    assert.equal(migratedDoc.workspaceRoot, normRoot);
    assert.equal(migratedDoc.configurations.length, 3);

    // 3. 新独立数据目录：仅存在旧文件时执行 deleteServerConfig，以旧基线过滤后写入新文件，避免旧项复活
    const delDataDir = join(base, 'plugin-data-del');
    const delServersDir = join(delDataDir, 'servers');
    mkdirSync(delServersDir, { recursive: true });
    const delLegacyPath = join(delServersDir, `${legacyKey}.json`);
    const delNewPath = join(delServersDir, `${newKey}.json`);
    writeFileSync(
      delLegacyPath,
      JSON.stringify({
        version: '0.0.1',
        workspaceRoot: winBackslashLower,
        configurations: [
          { name: 'only-one', runtimeExecutable: 'node', runtimeArgs: ['one.mjs'], port: 4300 }
        ]
      }, null, 2) + '\n',
      'utf8'
    );

    const delRes = deleteServerConfig(ws, 'only-one', { target: 'private', dataDir: delDataDir });
    assert.equal(delRes.deleted, true);
    assert.equal(delRes.source, 'private');
    assert.equal(delRes.configs.length, 0);
    assert.equal(existsSync(delNewPath), true);
    // 二次读取不得回退到 legacyPath 导致已删服务复活
    const afterDelReload = loadWorkspaceServerConfigs(ws, { dataDir: delDataDir });
    assert.equal(afterDelReload.configs.length, 0);
  } else {
    // 非 Windows 宿主下含大写目录（如 /Users/*）的旧版全小写路径 hash 兼容回退/迁移/防复活
    const posixLower = normRoot.toLowerCase();
    if (posixLower !== normRoot) {
      const posixLegacyKey = computeLegacyWorkspaceHash(normRoot);
      assert.equal(posixLegacyKey, createHash('sha256').update(posixLower, 'utf8').digest('hex').slice(0, 16));
      assert.notEqual(posixLegacyKey, newKey);

      const posixLegacyPath = join(serversDir, `${posixLegacyKey}.json`);
      const posixNewPath = join(serversDir, `${newKey}.json`);
      writeFileSync(
        posixLegacyPath,
        JSON.stringify({
          version: '0.0.1',
          workspaceRoot: posixLower,
          configurations: [
            { name: 'posix-legacy-api', runtimeExecutable: 'node', runtimeArgs: ['api.mjs'], port: 4100 }
          ]
        }, null, 2) + '\n',
        'utf8'
      );
      const loadedPosix = loadWorkspaceServerConfigs(ws, { dataDir });
      assert.equal(loadedPosix.configs.length, 1);
      assert.equal(loadedPosix.configs[0].name, 'posix-legacy-api');
      assert.equal(existsSync(posixNewPath), false);

      const upPosix = upsertServerConfig(
        ws,
        { name: 'posix-new', runtimeExecutable: 'node', runtimeArgs: ['new.mjs'] },
        { target: 'private', dataDir }
      );
      assert.equal(existsSync(posixNewPath), true);
      assert.deepEqual(upPosix.configs.map((c) => c.name).sort(), ['posix-legacy-api', 'posix-new']);

      const delDataDir = join(base, 'plugin-data-posix-del');
      const delServersDir = join(delDataDir, 'servers');
      mkdirSync(delServersDir, { recursive: true });
      writeFileSync(
        join(delServersDir, `${posixLegacyKey}.json`),
        JSON.stringify({
          version: '0.0.1',
          workspaceRoot: posixLower,
          configurations: [{ name: 'only-one', runtimeExecutable: 'node', runtimeArgs: ['one.mjs'] }]
        }, null, 2) + '\n',
        'utf8'
      );
      const delRes = deleteServerConfig(ws, 'only-one', { target: 'private', dataDir: delDataDir });
      assert.equal(delRes.deleted, true);
      assert.equal(existsSync(join(delServersDir, `${posixNewPath.split(/[/\\]/).pop()}`)), true);
      assert.equal(loadWorkspaceServerConfigs(ws, { dataDir: delDataDir }).configs.length, 0);
    }
  }
});

test('R1 回归(M3/M4/M5): 自定义 dataDir 动态模型校验透传、POSIX 大小写旧 hash 计算与 PEM 多段隔离脱敏', () => {
  // M3: 未设置 PLUGIN_DATA 时，saveSettings/loadSettings/sanitizeSettings 向 isValidCatalogModelId 透传 dataDir
  const dir = makeTempDir('tg-m3-dir1-');
  const dir2 = makeTempDir('tg-m3-dir2-');
  const prevPluginData = process.env.PLUGIN_DATA;
  delete process.env.PLUGIN_DATA;
  resetModelCatalogCacheMemory();
  try {
    maybeUpdateModelCatalog(
      [{ id: 'gemini-9-custom', label: 'Gemini 9 Custom', efforts: ['high', 'xhigh'] }],
      { dataDir: dir, source: 'ls', now: 1700000000000 }
    );
    const saved = saveSettings({
      modules: {
        quotaGuard: {
          modelRouting: {
            roles: { l1Core: 'gemini-9-custom-xhigh' }
          }
        }
      }
    }, { dataDir: dir });
    assert.equal(saved.modules.quotaGuard.modelRouting.roles.l1Core, 'gemini-9-custom-xhigh');

    const loaded = loadSettings({ dataDir: dir });
    assert.equal(loaded.modules.quotaGuard.modelRouting.roles.l1Core, 'gemini-9-custom-xhigh');

    const fallbackSanitized = sanitizeSettings({
      modules: {
        quotaGuard: {
          modelRouting: {
            roles: { l1Core: 'gemini-9-custom-xhigh' }
          }
        }
      }
    }, { dataDir: dir2 });
    assert.equal(
      fallbackSanitized.modules.quotaGuard.modelRouting.roles.l1Core,
      DEFAULT_SETTINGS.modules.quotaGuard.modelRouting.roles.l1Core
    );
  } finally {
    if (prevPluginData === undefined) {
      delete process.env.PLUGIN_DATA;
    } else {
      process.env.PLUGIN_DATA = prevPluginData;
    }
    resetModelCatalogCacheMemory();
  }

  // M4: 非 Windows 含大写 POSIX 路径（如 /Users/Alice/Repo）的旧全小写 hash 计算
  const origPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  try {
    const posixUpper = '/Users/Alice/MyRepo';
    const expectedLegacy = createHash('sha256').update(posixUpper.toLowerCase(), 'utf8').digest('hex').slice(0, 16);
    const expectedNew = createHash('sha256').update(posixUpper, 'utf8').digest('hex').slice(0, 16);
    assert.equal(computeLegacyWorkspaceHash(posixUpper), expectedLegacy);
    assert.notEqual(computeLegacyWorkspaceHash(posixUpper), expectedNew);
    assert.equal(computeLegacyWorkspaceHash('/users/alice/myrepo'), '');
  } finally {
    if (origPlatformDescriptor) {
      Object.defineProperty(process, 'platform', origPlatformDescriptor);
    }
  }

  // M5: 前文出现无闭合占位私钥头时，后续真实多行 PEM 私钥体不得明文泄露
  const placeholderHead = ['-----BEGIN ', 'PRIVATE KEY----- PLACEHOLDER'].join('');
  const rsaBegin = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('');
  const rsaEnd = ['-----END ', 'RSA PRIVATE KEY-----'].join('');
  const bodySecret = 'MIIEowIBAAKCAQEA' + 'real_secret_key_body_123456';
  const multiPemInput = [
    `event1: ${placeholderHead}`,
    `event2: ${rsaBegin}`,
    bodySecret,
    rsaEnd
  ].join('\n');
  const redactedMulti = redactSensitiveText(multiPemInput);
  assert.equal(redactedMulti.includes(placeholderHead), true);
  assert.equal(redactedMulti.includes(bodySecret), false);
  assert.equal(redactedMulti.includes('<REDACTED_PRIVATE_KEY>'), true);
});
