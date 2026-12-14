/**
 * DSH 侧项目策略快照与项目自检清单读取（B10）。
 *
 * 设计口径：
 * - 四层合并完全交给共享实现 `resolveEffectivePolicy`，本模块只整理展示所需的分层视图，
 *   不自造优先级、不在 DSH 侧重算「仓库层只允许收紧」这类规则；
 * - 「仓库层仅可收紧的整数键」直接读 `REPO_POLICY_TIGHTEN_MIN_KEYS`，仓库层被拒绝放宽的键
 *   由共享实现的 `relaxedKeys` 给出；
 * - 画像（preset）用共享 `PROFILE_DIFFS` 的差异表展示；DSH 宿主的会话级 agentPreset 没有暴露给
 *   插件时记为 `unknown`，不拿 DSH profile（desktop / web）冒充；
 * - 不读取任何 Antigravity 配置目录：设置来自宿主数据目录，仓库层来自工作区 .tiangong，
 *   本机层来自 `${dataDir}/projects/<hash>/`；
 * - 全部只读：合并时显式关闭事件写入，避免一次面板刷新就在共享事件流里留下策略事件。
 */

import { readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import { DEFAULT_SETTINGS, loadSettings } from '../../core/settings.mjs';
import {
  PROFILE_DIFFS,
  evaluateLightModeSuggestion,
  getPrivatePolicyPath,
  getRepoPolicyPath,
  resolveEffectivePolicy
} from '../../core/project-policy.mjs';
import { REPO_POLICY_ALLOWED_KEYS, REPO_POLICY_TIGHTEN_MIN_KEYS, PROJECT_PROFILES } from '../../core/evolution-contract.mjs';
import { resolveReviewChecklistPath } from '../../core/repo-tiangong.mjs';
import { decodeTextFile, describeEncoding } from '../../core/text-file-encoding.mjs';

/** 自检清单读取上限，与 AG 侧面板共用同一预算（256 KB）。 */
const MAX_CHECKLIST_BYTES = 256 * 1024;
const MAX_CHECKLIST_SECTIONS = 100;
const MAX_CHECKLIST_ITEMS = 300;
const MAX_CHECKLIST_ITEM_CHARS = 240;
const MAX_POLICY_ENTRIES = 200;

const VALID_SOURCES = new Set(['global', 'profile', 'repo', 'private']);
const VALID_PROFILES = new Set(PROJECT_PROFILES);
const TIGHTEN_ONLY_KEYS = new Set(REPO_POLICY_TIGHTEN_MIN_KEYS);

/**
 * 面板展示用的策略键清单。
 *
 * 共享核心没有导出 AG 侧那份 `POLICY_PRIORITY_KEYS`（它只存在于 sidecar 的界面代码里），
 * 这里按 B10 需要展示的四层键单独列一份；凡是仓库白名单或画像差异表里出现的键都会再并进来，
 * 不会因为这份清单漏掉共享实现真实生效的键。
 */
const POLICY_DISPLAY_KEYS = Object.freeze([
  'modules.projectPolicy.enabled',
  'modules.projectPolicy.defaultProfile',
  'modules.projectPolicy.allowRepoOverride',
  'dailyReview.enabled',
  'dailyReview.commitGateEnabled',
  'dailyReview.stopGateEnabled',
  'dailyReview.minSubstantiveFiles',
  'dailyReview.minChangedLines',
  'liveVerification.enabled',
  'liveVerification.stopGateEnabled',
  'swarmWorkflow.requireBlueprintGate',
  'swarmWorkflow.autoReviewLoopEnabled',
  'swarmWorkflow.stopGateRequireReview',
  'uiCraft.enabled',
  'uiCraft.autoInjectEnabled',
  'sculta3d.enabled',
  'sculta3d.autoInjectEnabled',
  'repoHygiene.enabled',
  'repoHygiene.commitGateEnabled',
  'repoHygiene.reviewAttachEnabled',
  'safetyFence.enabled',
  'safetyFence.maxForceAskPerTurn',
  'quota.blockThirdPartyPool',
  'evolution.enabled',
  'evolution.memoryRecallEnabled'
]);

/** 中文标签只影响展示，键名与取值都来自共享设置。 */
const POLICY_KEY_LABELS = Object.freeze({
  'modules.projectPolicy.enabled': '启用四层项目策略引擎',
  'modules.projectPolicy.defaultProfile': '默认项目画像',
  'modules.projectPolicy.allowRepoOverride': '允许仓库共享配置覆盖白名单',
  'dailyReview.enabled': '启用日常代码审查护卫',
  'dailyReview.commitGateEnabled': '提交前审查硬闸',
  'dailyReview.stopGateEnabled': 'Stop 最终审查门禁',
  'dailyReview.minSubstantiveFiles': '日常审查实质文件数阈值',
  'dailyReview.minChangedLines': '日常审查改动行数阈值',
  'liveVerification.enabled': '启用实机流程验证护卫',
  'liveVerification.stopGateEnabled': 'Stop 实机验证门禁',
  'swarmWorkflow.requireBlueprintGate': 'Swarm 施工蓝图门禁',
  'swarmWorkflow.autoReviewLoopEnabled': 'Swarm 独立审改闭环',
  'swarmWorkflow.stopGateRequireReview': 'Stop 未审查兜底门禁',
  'uiCraft.enabled': '启用前端交互工艺护卫',
  'uiCraft.autoInjectEnabled': 'UI Craft 双信号自动唤醒',
  'sculta3d.enabled': '启用 3D 建模自触发',
  'sculta3d.autoInjectEnabled': '3D 建模双信号自动唤醒',
  'repoHygiene.enabled': '启用通用仓库卫生审计',
  'repoHygiene.commitGateEnabled': '提交前拦截高置信卫生硬伤',
  'repoHygiene.reviewAttachEnabled': '日常审查附带仓库卫生线索',
  'safetyFence.enabled': '启用事中安全围栏',
  'safetyFence.maxForceAskPerTurn': '单轮最多强制确认次数',
  'quota.blockThirdPartyPool': '禁止 Swarm 切往第三方池',
  'evolution.enabled': '启用主动演进与跨端记忆',
  'evolution.memoryRecallEnabled': '启用记忆送达'
});

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function cleanString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

/**
 * 策略短键到设置路径：策略键要么是 modules.* 全路径，要么省略 `modules.quotaGuard.` 前缀。
 * 返回 null 表示键形状不认识，调用方应跳过而不是猜一个层级。
 */
function settingPathForPolicyKey(rawKey) {
  const key = cleanString(rawKey);
  if (!key) return null;
  if (key === 'enabled') return ['enabled'];
  const parts = key.split('.').filter(Boolean);
  if (parts.length === 0) return null;
  if (parts[0] === 'modules') return parts;
  if (parts[0] === 'quota') return ['modules', 'quotaGuard', ...parts];
  return ['modules', 'quotaGuard', ...parts];
}

/**
 * 按策略短键读取设置值。
 * @returns {{ known: boolean, value: unknown }} known 为 false 表示该键在给定设置树里不存在。
 */
function readSettingValue(settings, rawKey) {
  const path = settingPathForPolicyKey(rawKey);
  if (!path) return { known: false, value: undefined };
  let cursor = settings;
  for (const part of path) {
    if (!isPlainObject(cursor) || !Object.prototype.hasOwnProperty.call(cursor, part)) {
      return { known: false, value: undefined };
    }
    cursor = cursor[part];
  }
  return { known: true, value: cursor };
}

/** 策略键的值只会有布尔、数字、字符串，用严格相等即可；其余类型按 JSON 比较。 */
function sameValue(left, right) {
  if (left === right) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false;
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

/**
 * 把绝对路径转成相对基目录的展示路径；不在基目录内时返回空串，
 * 保证面板与诊断文本里不出现完整个人路径。
 */
function displayRelativePath(baseDir, targetPath) {
  const base = cleanString(baseDir);
  const target = cleanString(targetPath);
  if (!base || !target) return '';
  try {
    const rel = relative(resolve(base), resolve(target)).replace(/\\/g, '/');
    if (!rel || rel === '.' || rel === '..' || isAbsolute(rel) || rel.startsWith('../')) return '';
    return rel;
  } catch {
    return '';
  }
}

function resolveExplicitWorkspace(workspaceRoot) {
  return typeof workspaceRoot === 'string' ? workspaceRoot.trim() : '';
}

/**
 * 解析本次策略读取使用的工作区：显式参数优先，其次宿主运行时登记的工作区。
 * DSH 的会话工作区由宿主注入到 runtime.workspaceRoot()，不读 process.cwd()。
 */
export function resolvePolicyWorkspaceRoot(runtime, workspaceRoot) {
  const explicit = resolveExplicitWorkspace(workspaceRoot);
  if (explicit) return explicit;
  try {
    if (runtime && typeof runtime.workspaceRoot === 'function') {
      return cleanString(runtime.workspaceRoot());
    }
  } catch {
    // 宿主服务缺失时按无工作区处理
  }
  return '';
}

/**
 * 读取四层合并使用的宿主设置。
 * - 优先用运行时缓存过的设置（与面板、守卫看到的是同一份）；
 * - 宿主数据目录不可用时退回内置默认值，绝不落到 Antigravity 默认目录。
 */
export function readHostSettings(runtime) {
  try {
    if (runtime && typeof runtime.settings === 'function') {
      const settings = runtime.settings();
      if (isPlainObject(settings)) return settings;
    }
  } catch {
    // 读取失败继续走默认值
  }
  const dataDir = cleanString(runtime && runtime.host ? runtime.host.dataDir : '');
  if (dataDir) {
    try {
      return loadSettings({ dataDir });
    } catch {
      // 配置损坏时使用内置默认值
    }
  }
  return structuredClone(DEFAULT_SETTINGS);
}

/**
 * DSH 宿主的会话级 agentPreset：宿主目前没有把会话信息传给控制台操作。
 * 只有运行时显式提供时才采信，否则写 unknown，不拿 DSH profile 冒充。
 */
function readAgentPreset(runtime, options) {
  const candidates = [
    options && options.agentPreset,
    runtime && runtime.agentPreset,
    runtime && runtime.host ? runtime.host.agentPreset : ''
  ];
  for (const candidate of candidates) {
    const name = cleanString(candidate);
    if (name) return { name, source: 'host' };
  }
  return { name: 'unknown', source: 'unknown' };
}

/** 采集需要展示的策略键：展示清单 + 仓库白名单 + 画像差异 + 各层实际出现的键。 */
function collectCandidateKeys(policy, profileName) {
  const seen = new Set();
  const keys = [];
  const add = (rawKey) => {
    const key = cleanString(rawKey);
    if (!key || seen.has(key)) return;
    if (!readSettingValue(DEFAULT_SETTINGS, key).known) return;
    seen.add(key);
    keys.push(key);
  };
  for (const key of POLICY_DISPLAY_KEYS) add(key);
  for (const key of REPO_POLICY_ALLOWED_KEYS) add(key);
  const profileDiff = PROFILE_DIFFS[profileName];
  if (profileDiff) for (const key of Object.keys(profileDiff)) add(key);
  const repoOverrides = policy && policy.repoConfig ? policy.repoConfig.overrides : null;
  if (isPlainObject(repoOverrides)) for (const key of Object.keys(repoOverrides)) add(key);
  const privateOverrides = policy && policy.privateOverlay ? policy.privateOverlay.overrides : null;
  if (isPlainObject(privateOverrides)) for (const key of Object.keys(privateOverrides)) add(key);
  const sources = policy && isPlainObject(policy.sources) ? policy.sources : {};
  for (const [key, source] of Object.entries(sources)) {
    if (source !== 'global') add(key);
  }
  return keys.slice(0, MAX_POLICY_ENTRIES);
}

/** 从若干键构造 { 键: 值 }；只保留默认设置树里存在的键。 */
function pickKnownValues(keys, getter) {
  const values = {};
  for (const key of keys) {
    if (!readSettingValue(DEFAULT_SETTINGS, key).known) continue;
    values[key] = getter(key);
  }
  return values;
}

/** 被更高优先级层覆盖的键：本层给的值与最终生效值不同。 */
function collectOverridden(values, effective) {
  const overridden = [];
  for (const [key, value] of Object.entries(values)) {
    if (!Object.prototype.hasOwnProperty.call(effective, key)) continue;
    if (!sameValue(effective[key], value)) overridden.push(key);
  }
  return overridden;
}

function buildNotes(context) {
  const notes = [];
  const {
    workspaceRoot,
    workspaceHash,
    policyEnabled,
    allowRepoOverride,
    profileName,
    profileSource,
    hasRepoConfig,
    hasPrivateOverlay,
    stackTags,
    agentPreset,
    relaxedKeys,
    deniedKeys,
    ignoredKeys,
    lightModeSuggestion
  } = context;

  notes.push(`工作区：${workspaceRoot || '（未指定）'}${workspaceHash ? `（哈希 ${workspaceHash}）` : ''}`);
  if (!workspaceRoot) {
    notes.push('没有可用工作区：仓库层与本机层不参与合并，只展示全局与画像层。');
  }
  if (!policyEnabled) {
    notes.push('全局关闭了项目策略总开关（modules.projectPolicy.enabled=false）：画像、仓库层与本机层均未生效。');
  }
  if (allowRepoOverride === false) {
    notes.push('全局设置了 modules.projectPolicy.allowRepoOverride=false：仓库共享层被忽略。');
  }
  notes.push(`生效画像为 ${profileName}，画像来源：${profileSource === 'repo' ? '仓库层' : profileSource === 'private' ? '本机层' : '全局默认值'}。`);
  if (hasRepoConfig) {
    notes.push(`仓库层来自 .tiangong/policy.json；技术栈标签：${stackTags.length ? stackTags.join('、') : '（未声明）'}。`);
  } else {
    notes.push('工作区没有 .tiangong/policy.json：仓库层为空，仓库只能收紧的键不参与合并。');
  }
  if (hasPrivateOverlay) {
    notes.push('本机层来自本机私有 policy.json（<插件数据目录>/projects/<项目哈希>/policy.json）。');
  } else {
    notes.push('本机层未配置：本机私有 policy.json 不存在，本机层没有值。');
  }
  notes.push(`仓库层只允许把 ${REPO_POLICY_TIGHTEN_MIN_KEYS.join('、')} 按最小值方向收紧；仓库给出更小的值会被拒绝并保留全局值。`);
  if (relaxedKeys.length > 0) notes.push(`仓库层尝试放宽已被拒绝：${relaxedKeys.join('、')}。`);
  if (deniedKeys.length > 0) notes.push(`尝试覆盖硬拒绝键已被忽略：${deniedKeys.join('、')}。`);
  if (ignoredKeys.length > 0) notes.push(`不在仓库白名单内已被忽略：${ignoredKeys.join('、')}。`);
  if (lightModeSuggestion && lightModeSuggestion.shouldSuggest) {
    notes.push(`轻量模式建议：${lightModeSuggestion.reason}`);
  }
  if (agentPreset.source === 'unknown') {
    notes.push('DSH 宿主没有把会话级 agentPreset 暴露给控制台操作，画像名记为 unknown；生效项目画像看 profile 字段。');
  }
  return notes;
}

function projectPolicyFlags(baseSettings) {
  if (!isPlainObject(baseSettings)) {
    return { policyEnabled: null, allowRepoOverride: null };
  }
  const projectPolicy = baseSettings && baseSettings.modules ? baseSettings.modules.projectPolicy : null;
  return {
    policyEnabled: !(isPlainObject(projectPolicy) && projectPolicy.enabled === false),
    allowRepoOverride: !(isPlainObject(projectPolicy) && projectPolicy.allowRepoOverride === false)
  };
}

/** 策略解析失败或宿主数据目录不可用时的安全外壳：只说明原因，不伪造任何层。 */
function buildUnsupportedSnapshot(context) {
  const flags = projectPolicyFlags(context.baseSettings);
  const reason = context.reason;
  return {
    supported: false,
    reason,
    generatedAt: context.generatedAt,
    workspaceRoot: context.workspaceRoot,
    workspaceLabel: context.workspaceRoot ? basename(context.workspaceRoot) : '',
    workspaceHash: '',
    profile: '',
    profileSource: 'global',
    agentPreset: context.agentPreset.name,
    agentPresetSource: context.agentPreset.source,
    policyEnabled: flags.policyEnabled,
    allowRepoOverride: flags.allowRepoOverride,
    stackTags: [],
    hasRepoConfig: false,
    hasPrivateOverlay: false,
    sources: [],
    effective: {},
    entries: [],
    tightenOnlyKeys: [...REPO_POLICY_TIGHTEN_MIN_KEYS],
    deniedKeys: [],
    relaxedKeys: [],
    ignoredKeys: [],
    lightModeSuggestion: { shouldSuggest: false, reason: '' },
    notes: [reason]
  };
}

/**
 * 读取工作区策略快照：四层来源、每层生效值与覆盖关系、最终生效值。
 *
 * @param {object} runtime DSH 宿主运行时
 * @param {{ workspaceRoot?: string, agentPreset?: string }} [options]
 *   workspaceRoot 缺省时用 runtime.workspaceRoot()；agentPreset 只在宿主已拿到会话信息时传入。
 */
export function readPolicySnapshot(runtime, options = {}) {
  const workspaceRoot = resolvePolicyWorkspaceRoot(runtime, options && options.workspaceRoot);
  const agentPreset = readAgentPreset(runtime, options);
  const dataDir = cleanString(runtime && runtime.host ? runtime.host.dataDir : '');
  const generatedAt = Date.now();
  // 宿主数据目录不可用时不读设置：共享 getPluginDataDir 在空目录参数下会回落到其它宿主的默认目录。
  if (!dataDir) {
    return buildUnsupportedSnapshot({
      reason: '宿主数据目录不可用：为避免读取其它宿主的默认插件数据目录，本次不读取四层策略。',
      generatedAt,
      workspaceRoot,
      agentPreset,
      baseSettings: null
    });
  }
  const baseSettings = readHostSettings(runtime);

  let policy;
  try {
    policy = resolveEffectivePolicy(baseSettings, workspaceRoot, { dataDir, now: generatedAt, emitEvents: false });
  } catch (error) {
    return buildUnsupportedSnapshot({
      reason: `策略解析失败：${limitText(error && error.message ? error.message : error, 200)}`,
      generatedAt,
      workspaceRoot,
      agentPreset,
      baseSettings
    });
  }

  const profileName = VALID_PROFILES.has(policy.profile) ? policy.profile : 'heavy_engineering';
  const entries = [];
  for (const key of collectCandidateKeys(policy, profileName)) {
    const defaultValue = readSettingValue(DEFAULT_SETTINGS, key);
    const effectiveValue = readSettingValue(policy.settings, key);
    const source = policy.sources && VALID_SOURCES.has(policy.sources[key]) ? policy.sources[key] : 'global';
    entries.push({
      key,
      label: POLICY_KEY_LABELS[key] || key,
      value: effectiveValue.known ? effectiveValue.value : defaultValue.value,
      defaultValue: defaultValue.value,
      source,
      tightenOnly: TIGHTEN_ONLY_KEYS.has(key)
    });
  }
  const effective = Object.fromEntries(entries.map((entry) => [entry.key, entry.value]));
  const entryKeys = entries.map((entry) => entry.key);

  const globalValues = pickKnownValues(entryKeys, (key) => {
    const found = readSettingValue(baseSettings, key);
    return found.known ? found.value : readSettingValue(DEFAULT_SETTINGS, key).value;
  });
  const profileDiff = PROFILE_DIFFS[profileName] || {};
  const profileValues = pickKnownValues(Object.keys(profileDiff), (key) => profileDiff[key]);
  const repoOverrides = policy.repoConfig && isPlainObject(policy.repoConfig.overrides)
    ? policy.repoConfig.overrides
    : {};
  const repoValues = pickKnownValues(Object.keys(repoOverrides), (key) => repoOverrides[key]);
  const privateOverrides = policy.privateOverlay && isPlainObject(policy.privateOverlay.overrides)
    ? policy.privateOverlay.overrides
    : {};
  const privateValues = pickKnownValues(Object.keys(privateOverrides), (key) => privateOverrides[key]);

  const hasRepoConfig = Boolean(policy.hasRepoConfig);
  const hasPrivateOverlay = Boolean(policy.hasPrivateOverlay);
  const repoPath = workspaceRoot ? displayRelativePath(workspaceRoot, getRepoPolicyPath(workspaceRoot)) || '.tiangong/policy.json' : '.tiangong/policy.json';
  const privatePath = workspaceRoot && dataDir
    ? displayRelativePath(dataDir, getPrivatePolicyPath(workspaceRoot, { dataDir })) || 'projects/<workspaceHash>/policy.json'
    : 'projects/<workspaceHash>/policy.json';

  const sources = [
    {
      layer: 'global',
      label: '全局',
      path: dataDir ? 'settings.json' : '（内置默认值，宿主数据目录不可用）',
      configured: true,
      values: globalValues,
      overridden: collectOverridden(globalValues, effective)
    },
    {
      layer: 'profile',
      label: '画像（preset）',
      path: `内置画像差异表（${profileName}）`,
      configured: true,
      values: profileValues,
      overridden: collectOverridden(profileValues, effective)
    },
    {
      layer: 'repo',
      label: '仓库',
      path: repoPath,
      configured: hasRepoConfig,
      values: repoValues,
      overridden: collectOverridden(repoValues, effective),
      tightenOnlyKeys: Object.keys(repoValues).filter((key) => TIGHTEN_ONLY_KEYS.has(key)).sort()
    },
    {
      layer: 'private',
      label: '本机',
      path: privatePath,
      configured: hasPrivateOverlay,
      values: privateValues,
      overridden: collectOverridden(privateValues, effective)
    }
  ];

  const allowRepoOverride = !(baseSettings.modules && baseSettings.modules.projectPolicy && baseSettings.modules.projectPolicy.allowRepoOverride === false);
  const policyEnabled = !(baseSettings.modules && baseSettings.modules.projectPolicy && baseSettings.modules.projectPolicy.enabled === false);

  let profileSource = 'global';
  if (hasRepoConfig && policy.repoConfig && policy.repoConfig.profile && allowRepoOverride) {
    profileSource = 'repo';
  } else if (hasPrivateOverlay && policy.privateOverlay && policy.privateOverlay.profile) {
    profileSource = 'private';
  }

  const stackTags = Array.isArray(policy.stackTags) ? policy.stackTags : [];
  const deniedKeys = Array.isArray(policy.deniedKeys) ? policy.deniedKeys : [];
  const relaxedKeys = Array.isArray(policy.relaxedKeys) ? policy.relaxedKeys : [];
  const ignoredKeys = Array.isArray(policy.ignoredKeys) ? policy.ignoredKeys : [];
  const lightModeSuggestion = workspaceRoot
    ? evaluateLightModeSuggestion(workspaceRoot, { dataDir })
    : { shouldSuggest: false, reason: '' };

  const notes = buildNotes({
    workspaceRoot,
    workspaceHash: policy.workspaceHash || '',
    policyEnabled,
    allowRepoOverride,
    profileName,
    profileSource,
    hasRepoConfig,
    hasPrivateOverlay,
    stackTags,
    agentPreset,
    relaxedKeys,
    deniedKeys,
    ignoredKeys,
    lightModeSuggestion
  });

  return {
    supported: true,
    generatedAt,
    workspaceRoot,
    workspaceLabel: workspaceRoot ? basename(workspaceRoot) : '',
    workspaceHash: policy.workspaceHash || '',
    profile: profileName,
    profileSource,
    agentPreset: agentPreset.name,
    agentPresetSource: agentPreset.source,
    policyEnabled,
    allowRepoOverride,
    stackTags,
    hasRepoConfig,
    hasPrivateOverlay,
    sources,
    effective,
    entries,
    tightenOnlyKeys: [...REPO_POLICY_TIGHTEN_MIN_KEYS],
    deniedKeys,
    relaxedKeys,
    ignoredKeys,
    lightModeSuggestion,
    notes
  };
}

function limitText(value, maxChars) {
  const text = typeof value === 'string' ? value : String(value === undefined || value === null ? '' : value);
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

/** 去掉 Markdown 的行内强调与反引号，只保留条目文字；不解释链接与图片。 */
function cleanChecklistItemText(rawText) {
  let text = String(rawText || '');
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  text = text.replace(/\*\*|__|`/g, '');
  text = text.replace(/\s+/g, ' ').trim();
  return limitText(text, MAX_CHECKLIST_ITEM_CHARS);
}

/**
 * 解析 Markdown 自检清单：按标题分组，列表项作为条目，识别任务列表勾选状态。
 * 返回 { sections, items, itemCount, truncated }，不含文件原始正文。
 */
function parseChecklistMarkdown(text) {
  const sections = [];
  const items = [];
  let current = { title: '（未分组）', level: 0, items: [] };
  let truncated = false;
  const lines = String(text || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (heading) {
      if (sections.length >= MAX_CHECKLIST_SECTIONS) {
        truncated = true;
        break;
      }
      current = { title: cleanChecklistItemText(heading[2]) || '（无标题）', level: heading[1].length, items: [] };
      sections.push(current);
      continue;
    }
    const item = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line);
    if (!item) continue;
    if (items.length >= MAX_CHECKLIST_ITEMS) {
      truncated = true;
      break;
    }
    let body = item[1];
    let checked = null;
    const task = /^\[([ xX])\]\s*(.*)$/.exec(body);
    if (task) {
      checked = task[1].toLowerCase() === 'x';
      body = task[2];
    }
    const entry = {
      text: cleanChecklistItemText(body) || '（空条目）',
      checked,
      section: current.title
    };
    current.items.push(entry);
    items.push(entry);
  }
  const nonEmptySections = sections.filter((section) => section.items.length > 0);
  return {
    sections: nonEmptySections.length > 0 ? nonEmptySections : (items.length > 0 ? [{ title: '（未分组）', level: 0, items }] : []),
    items,
    itemCount: items.length,
    truncated
  };
}

/**
 * 读取项目自检清单摘要。
 * 路径解析复用共享 `resolveReviewChecklistPath`：
 * policy.json 的 reviewChecklist 覆盖 > .tiangong/review-checklist.md > docs/review-checklist.md。
 */
export function readChecklist(runtime, options = {}) {
  const workspaceRoot = resolvePolicyWorkspaceRoot(runtime, options && options.workspaceRoot);
  if (!workspaceRoot) {
    return {
      supported: true,
      workspaceRoot: '',
      exists: false,
      rel: '',
      source: '',
      sections: [],
      items: [],
      itemCount: 0,
      truncated: false,
      reason: '没有可用工作区，无法定位项目自检清单。'
    };
  }

  let resolved;
  try {
    resolved = resolveReviewChecklistPath(workspaceRoot);
  } catch {
    resolved = { path: '', rel: '', exists: false, source: '' };
  }
  let planned = resolved && resolved.rel ? resolved : { rel: '.tiangong/review-checklist.md' };
  if (!resolved || !resolved.rel) {
    try {
      planned = resolveReviewChecklistPath(workspaceRoot, { forWrite: true });
    } catch {
      planned = { rel: '.tiangong/review-checklist.md' };
    }
  }
  if (!resolved || !resolved.path || !resolved.exists) {
    return {
      supported: true,
      workspaceRoot,
      exists: false,
      rel: planned && planned.rel ? planned.rel : '.tiangong/review-checklist.md',
      source: '',
      sections: [],
      items: [],
      itemCount: 0,
      truncated: false,
      reason: '项目没有自检清单；审查前建议新建 .tiangong/review-checklist.md。'
    };
  }

  let truncated = false;
  let buf;
  try {
    const stat = statSync(resolved.path);
    if (!stat.isFile()) throw new Error('not a regular file');
    if (stat.size > MAX_CHECKLIST_BYTES) {
      truncated = true;
      buf = readFileSync(resolved.path).subarray(0, MAX_CHECKLIST_BYTES);
    } else {
      buf = readFileSync(resolved.path);
    }
  } catch (error) {
    return {
      supported: true,
      workspaceRoot,
      exists: true,
      rel: resolved.rel,
      source: resolved.source,
      encoding: '',
      sections: [],
      items: [],
      itemCount: 0,
      truncated: false,
      readFailed: true,
      reason: `读取项目自检清单失败（${cleanString(error && error.code) || '读取出错'}）。`
    };
  }

  const decoded = decodeTextFile(buf);
  if (!decoded || !decoded.ok) {
    return {
      supported: true,
      workspaceRoot,
      exists: true,
      rel: resolved.rel,
      source: resolved.source,
      encoding: '',
      sections: [],
      items: [],
      itemCount: 0,
      truncated,
      readFailed: true,
      reason: `项目自检清单的编码无法识别：${decoded ? describeEncoding(decoded) : '未知编码'}。`
    };
  }

  const parsed = parseChecklistMarkdown(decoded.text);
  return {
    supported: true,
    workspaceRoot,
    exists: true,
    rel: resolved.rel,
    source: resolved.source,
    encoding: decoded.encoding,
    sections: parsed.sections,
    items: parsed.items,
    itemCount: parsed.itemCount,
    truncated: truncated || parsed.truncated,
    reason: ''
  };
}
