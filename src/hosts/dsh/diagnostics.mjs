/**
 * DSH 侧脱敏诊断包（G04）。
 *
 * 调用方拿到的是一个已经过统一脱敏管线处理的普通 JSON 对象，可直接 `JSON.stringify` 导出，
 * 也可以经 `serializeDiagnosticBundle` 转成 JSON / 纯文本。口径：
 *
 * - 只采集宿主自己的事实：宿主与版本、子系统装配结果、非敏感设置、策略摘要、
 *   最近日志尾部、插件数据目录文件清单与体积；
 * - 不读取会话正文、不读取 Antigravity 配置目录、不返回完整个人路径；
 * - 日志逐行先替换已知绝对路径前缀（工作区 / 插件数据 / 天工共享库 / 主目录），
 *   再过统一凭据规则与个人路径规则，避免依赖“当前用户名”识别路径；
 * - 整包再过 `redactCredentialsDeep` + `redactSensitiveObject`，最后用 `assertNoSecrets`
 *   自查；自查不通过时丢弃全部明细，只保留宿主外壳与失败计数，绝不把疑似内容导出。
 */

import { lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describeDshHostContext } from './host-context.mjs';
import { readHostSettings, readPolicySnapshot, resolvePolicyWorkspaceRoot } from './policy-console.mjs';
import {
  POSIX_USER_PATH_RE,
  WIN_USER_PATH_RE,
  findCredentials,
  redactCredentialText,
  redactCredentialsDeep,
  redactSensitiveObject,
  redactSensitiveText
} from '../../core/privacy-redact.mjs';

export const DIAGNOSTIC_SCHEMA_VERSION = 1;
export const DIAGNOSTIC_KIND = 'tiangong-dsh-diagnostics';

const DEFAULT_LOG_LINES = 50;
const MAX_LOG_LINES = 200;
const MAX_LOG_LINE_CHARS = 1200;
const MAX_LOG_FILE_BYTES = 4 * 1024 * 1024;
const MAX_DIR_ENTRIES = 300;
const MAX_DIR_DEPTH = 3;
const MAX_POLICY_VALUE_CHARS = 200;
const MAX_POLICY_ENTRIES = 120;

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function cleanString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function limitText(value, maxChars) {
  const text = typeof value === 'string' ? value : String(value === undefined || value === null ? '' : value);
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

/** 当前操作系统的登录用户名，只用于共享个人路径规则；取不到时为空，不猜测。 */
function currentUserName() {
  return cleanString(process.env.USERNAME) || cleanString(process.env.USER) || '';
}

function todayStamp(now = Date.now()) {
  const date = new Date(now);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * 已知绝对路径前缀表：标签 + 该路径的正反斜杠写法。
 * 日志与错误消息里出现这些前缀时整段替换成占位，保证任何平台都不暴露完整个人路径。
 */
function buildPathPrefixes(runtime, workspaceRoot, dataDir) {
  const raw = [
    ['<WORKSPACE>', workspaceRoot],
    ['<PLUGIN_DATA>', dataDir],
    ['<TIANGONG_HOME>', runtime && runtime.host ? runtime.host.tiangongHome : ''],
    ['<USER_HOME>', homedir()]
  ];
  const prefixes = [];
  for (const [label, value] of raw) {
    const path = cleanString(value);
    if (!path) continue;
    // 日志行是 JSON 文本：Windows 路径在文件里是双反斜杠，必须连转义写法一起替换，
    // 否则只能靠「当前用户名」规则兜底，换一台机器或换用户名就会漏。
    const variants = new Set([path, path.replace(/\\/g, '/'), path.replace(/\\/g, '\\\\')]);
    for (const variant of variants) {
      if (variant) prefixes.push({ prefix: variant, label });
    }
  }
  // 最长前缀优先，避免 <USER_HOME> 抢先替换插件数据目录的部分。
  prefixes.sort((left, right) => right.prefix.length - left.prefix.length);
  return prefixes;
}

function buildScrubContext(runtime, workspaceRoot, dataDir) {
  return {
    userName: currentUserName(),
    pathPrefixes: buildPathPrefixes(runtime, workspaceRoot, dataDir)
  };
}

/** 单段文本的统一脱敏：已知绝对路径前缀 → 统一凭据规则 → 个人路径规则。 */
function scrubText(value, context) {
  let text = typeof value === 'string' ? value : String(value === undefined || value === null ? '' : value);
  for (const item of context.pathPrefixes) {
    if (text.includes(item.prefix)) {
      text = text.split(item.prefix).join(item.label);
    }
  }
  text = redactCredentialText(text);
  return redactSensitiveText(text, { currentUserName: context.userName });
}

/** 读取今天日志的尾部；逐行脱敏后再截断，绝不把原文交给调用方。 */
function readLogTail(dataDir, requestedLines, context, now = Date.now()) {
  const stamp = todayStamp(now);
  const fileName = `dsh-host-${stamp}.jsonl`;
  const file = `logs/${fileName}`;
  const base = {
    included: requestedLines > 0,
    file,
    requestedLines,
    lines: [],
    totalLines: 0,
    truncated: false,
    reason: ''
  };
  if (requestedLines <= 0) {
    base.reason = '调用方关闭了日志尾部';
    return base;
  }
  if (!dataDir) {
    base.included = false;
    base.reason = '宿主数据目录不可用';
    return base;
  }

  const filePath = join(dataDir, 'logs', fileName);
  let text;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) throw new Error('not a regular file');
    if (stat.size > MAX_LOG_FILE_BYTES) {
      base.truncated = true;
    }
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    base.reason = cleanString(error && error.code) === 'ENOENT' ? '今天还没有日志' : '日志文件不可读';
    return base;
  }

  const allLines = text.split(/\r?\n/).filter((line) => line.trim());
  const tail = allLines.slice(-requestedLines);
  base.totalLines = allLines.length;
  base.truncated = base.truncated || allLines.length > tail.length;
  base.lines = tail.map((line) => limitText(scrubText(line, context), MAX_LOG_LINE_CHARS));
  if (base.lines.length === 0) base.reason = '日志文件为空';
  return base;
}

/**
 * 插件数据目录的文件清单：只给相对路径与体积，不跟随符号链接，深度与条数都有上界。
 */
function listDataDirectory(dataDir) {
  const result = {
    rootLabel: '插件数据目录',
    exists: false,
    entries: [],
    totalBytes: 0,
    truncated: false,
    depthLimit: MAX_DIR_DEPTH,
    reason: ''
  };
  if (!dataDir) {
    result.reason = '宿主数据目录不可用';
    return result;
  }
  try {
    if (!statSync(dataDir).isDirectory()) {
      result.reason = '宿主数据目录不是目录';
      return result;
    }
  } catch {
    result.reason = '宿主数据目录不存在';
    return result;
  }

  result.exists = true;
  const entries = result.entries;
  let totalBytes = 0;
  let truncated = false;

  const walk = (dir, prefix, depth) => {
    if (truncated) return;
    let dirents;
    try {
      dirents = readdirSync(dir, { withFileTypes: true });
    } catch {
      truncated = true;
      return;
    }
    dirents.sort((left, right) => left.name.localeCompare(right.name));
    for (const dirent of dirents) {
      if (entries.length >= MAX_DIR_ENTRIES) {
        truncated = true;
        return;
      }
      const absolute = join(dir, dirent.name);
      const relativePath = prefix ? `${prefix}/${dirent.name}` : dirent.name;
      let stat;
      try {
        stat = lstatSync(absolute);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (depth >= MAX_DIR_DEPTH) {
          truncated = true;
          continue;
        }
        walk(absolute, relativePath, depth + 1);
        continue;
      }
      if (!stat.isFile()) continue;
      entries.push({ path: relativePath, bytes: stat.size });
      totalBytes += stat.size;
    }
  };

  walk(dataDir, '', 1);
  result.totalBytes = totalBytes;
  result.truncated = truncated;
  return result;
}

function pickSettingsSummary(settings) {
  if (!isPlainObject(settings)) {
    return { supported: false, reason: '宿主设置不可用，未读取任何设置项' };
  }
  const source = settings;
  const quotaGuard = isPlainObject(source.modules && source.modules.quotaGuard) ? source.modules.quotaGuard : {};
  const projectPolicy = isPlainObject(source.modules && source.modules.projectPolicy) ? source.modules.projectPolicy : {};
  const pick = (node, keys) => {
    const out = {};
    for (const key of keys) {
      if (!isPlainObject(node)) continue;
      if (node[key] === undefined) continue;
      const value = node[key];
      out[key] = typeof value === 'string' ? limitText(value, MAX_POLICY_VALUE_CHARS) : value;
    }
    return out;
  };
  return {
    supported: true,
    schemaVersion: Number(source.schemaVersion) || 0,
    enabled: source.enabled !== false,
    autoUpdate: pick(source.autoUpdate, ['autoCheckOnStart', 'autoInstallOnIdle', 'checkIntervalHours']),
    projectPolicy: pick(projectPolicy, ['enabled', 'defaultProfile', 'allowRepoOverride']),
    gates: {
      dailyReview: pick(quotaGuard.dailyReview, ['enabled', 'commitGateEnabled', 'stopGateEnabled', 'minSubstantiveFiles', 'minChangedLines']),
      liveVerification: pick(quotaGuard.liveVerification, ['enabled', 'stopGateEnabled']),
      swarmWorkflow: pick(quotaGuard.swarmWorkflow, ['requireBlueprintGate', 'autoReviewLoopEnabled', 'stopGateRequireReview']),
      uiCraft: pick(quotaGuard.uiCraft, ['enabled', 'autoInjectEnabled']),
      sculta3d: pick(quotaGuard.sculta3d, ['enabled', 'autoInjectEnabled']),
      repoHygiene: pick(quotaGuard.repoHygiene, ['enabled', 'commitGateEnabled', 'reviewAttachEnabled']),
      safetyFence: pick(quotaGuard.safetyFence, ['enabled', 'maxForceAskPerTurn'])
    }
  };
}

/**
 * 策略快照摘要：只保留层可用性、计数与生效值，不包含工作区绝对路径与完整说明文本
 * （说明文本里可能带工作区路径，面板用原文，诊断包不用）。
 */
function pickPolicySummary(snapshot, context) {
  if (!snapshot || snapshot.supported !== true) {
    return {
      supported: false,
      reason: scrubText(snapshot && snapshot.reason ? snapshot.reason : '策略快照不可用', context)
    };
  }
  const sources = Array.isArray(snapshot.sources) ? snapshot.sources : [];
  const entries = Array.isArray(snapshot.entries) ? snapshot.entries.slice(0, MAX_POLICY_ENTRIES) : [];
  return {
    supported: true,
    workspaceLabel: cleanString(snapshot.workspaceLabel),
    workspaceHash: cleanString(snapshot.workspaceHash),
    profile: cleanString(snapshot.profile),
    profileSource: cleanString(snapshot.profileSource) || 'global',
    agentPreset: cleanString(snapshot.agentPreset) || 'unknown',
    policyEnabled: snapshot.policyEnabled === true || snapshot.policyEnabled === false ? snapshot.policyEnabled : null,
    allowRepoOverride: snapshot.allowRepoOverride === true || snapshot.allowRepoOverride === false ? snapshot.allowRepoOverride : null,
    stackTags: Array.isArray(snapshot.stackTags) ? snapshot.stackTags.slice(0, 16).map((tag) => scrubText(tag, context)) : [],
    hasRepoConfig: Boolean(snapshot.hasRepoConfig),
    hasPrivateOverlay: Boolean(snapshot.hasPrivateOverlay),
    layers: sources.map((source) => ({
      layer: cleanString(source.layer),
      configured: source.configured === true,
      path: scrubText(source.path, context),
      keys: isPlainObject(source.values) ? Object.keys(source.values).length : 0,
      overridden: Array.isArray(source.overridden) ? source.overridden.length : 0,
      tightenOnlyKeys: Array.isArray(source.tightenOnlyKeys) ? source.tightenOnlyKeys.slice(0, 16) : []
    })),
    counts: {
      entries: Array.isArray(snapshot.entries) ? snapshot.entries.length : 0,
      deniedKeys: Array.isArray(snapshot.deniedKeys) ? snapshot.deniedKeys.length : 0,
      relaxedKeys: Array.isArray(snapshot.relaxedKeys) ? snapshot.relaxedKeys.length : 0,
      ignoredKeys: Array.isArray(snapshot.ignoredKeys) ? snapshot.ignoredKeys.length : 0
    },
    effective: entries.map((entry) => ({
      key: cleanString(entry.key),
      source: cleanString(entry.source) || 'global',
      value: typeof entry.value === 'string'
        ? limitText(scrubText(entry.value, context), MAX_POLICY_VALUE_CHARS)
        : entry.value,
      tightenOnly: entry.tightenOnly === true
    })),
    lightModeSuggestion: {
      shouldSuggest: Boolean(snapshot.lightModeSuggestion && snapshot.lightModeSuggestion.shouldSuggest),
      reason: scrubText(snapshot.lightModeSuggestion && snapshot.lightModeSuggestion.reason ? snapshot.lightModeSuggestion.reason : '', context)
    }
  };
}

function pickHostSummary(runtime) {
  const fallback = describeDshHostContext(runtime && runtime.host ? runtime.host : {});
  let described = fallback;
  try {
    if (runtime && runtime.logger && typeof runtime.logger.describe === 'function') {
      const value = runtime.logger.describe();
      if (isPlainObject(value)) described = value;
    }
  } catch {
    described = fallback;
  }
  return {
    hostId: cleanString(described.hostId) || 'dsh',
    profile: cleanString(described.profile) || '',
    tiangongHome: cleanString(described.tiangongHome),
    pluginVersion: cleanString(described.pluginVersion) || '0.0.0',
    dshVersion: cleanString(described.dshVersion),
    node: cleanString(described.node) || process.version,
    platform: process.platform,
    arch: process.arch
  };
}

function pickSubsystems(runtime, context) {
  const unavailable = (reason) => ({ supported: false, ready: [], failed: [], reason });
  try {
    const snapshot = runtime && runtime.status && typeof runtime.status.snapshot === 'function'
      ? runtime.status.snapshot()
      : null;
    if (!snapshot) return unavailable('宿主没有提供子系统状态');
    const ready = Array.isArray(snapshot.ready) ? snapshot.ready.map((id) => cleanString(id)).filter(Boolean) : [];
    const failed = Array.isArray(snapshot.failed)
      ? snapshot.failed.map((item) => ({
        id: cleanString(item && item.id),
        message: limitText(scrubText(item && item.message ? item.message : '', context), 300)
      }))
      : [];
    return { supported: true, ready, failed, reason: '' };
  } catch {
    return unavailable('子系统状态读取失败');
  }
}

/** 归一化 includeLogTail：false 关闭，true / 缺省 50 行，数字按 0..200 收紧。 */
function normalizeLogLines(value) {
  if (value === false) return 0;
  if (value === true || value === undefined || value === null) return DEFAULT_LOG_LINES;
  const number = Math.trunc(Number(value));
  if (!Number.isFinite(number)) return DEFAULT_LOG_LINES;
  return Math.min(MAX_LOG_LINES, Math.max(0, number));
}

/**
 * 自查未通过时的安全外壳：不含日志、设置、策略明细与文件清单，也不含错误原文。
 */
function buildSelfCheckFallback(base, error) {
  const credentials = Array.isArray(error && error.credentials) ? error.credentials.length : 0;
  const personalPaths = Array.isArray(error && error.personalPaths) ? error.personalPaths.length : 0;
  return {
    schemaVersion: DIAGNOSTIC_SCHEMA_VERSION,
    kind: DIAGNOSTIC_KIND,
    generatedAt: Number(base.generatedAt) || Date.now(),
    generatedAtIso: String(base.generatedAtIso || new Date().toISOString()),
    host: isPlainObject(base.host) ? base.host : { hostId: 'dsh' },
    subsystems: { supported: false, ready: [], failed: [], reason: '诊断包自查未通过，已丢弃子系统明细' },
    policy: { supported: false, reason: '诊断包自查未通过，已丢弃策略明细' },
    logs: { included: false, file: '', requestedLines: 0, lines: [], totalLines: 0, truncated: false, reason: '诊断包自查未通过，已丢弃日志' },
    files: { rootLabel: '插件数据目录', exists: false, entries: [], totalBytes: 0, truncated: false, reason: '诊断包自查未通过，已丢弃文件清单' },
    selfCheck: { ok: false, credentials, personalPaths, checkedAt: Date.now() },
    notice: '诊断包自查未通过，已丢弃设置、策略、日志与文件清单内容。'
  };
}

/**
 * 生成脱敏诊断包。
 *
 * @param {object} runtime DSH 宿主运行时
 * @param {{ workspaceRoot?: string, includeLogTail?: boolean | number }} [options]
 */
export function createDiagnosticBundle(runtime, options = {}) {
  const generatedAt = Date.now();
  const dataDir = cleanString(runtime && runtime.host ? runtime.host.dataDir : '');
  const workspaceRoot = resolvePolicyWorkspaceRoot(runtime, options && options.workspaceRoot);
  const requestedLines = normalizeLogLines(options && options.includeLogTail);
  const context = buildScrubContext(runtime, workspaceRoot, dataDir);

  const host = pickHostSummary(runtime);
  const subsystems = pickSubsystems(runtime, context);
  // 宿主数据目录不可用时不读设置，避免共享默认目录回落到其它宿主。
  const settings = pickSettingsSummary(dataDir ? readHostSettings(runtime) : null);
  let policy;
  try {
    policy = pickPolicySummary(readPolicySnapshot(runtime, { workspaceRoot }), context);
  } catch (error) {
    policy = { supported: false, reason: limitText(scrubText(error && error.message ? error.message : '策略摘要读取失败', context), 200) };
  }
  const logs = readLogTail(dataDir, requestedLines, context, generatedAt);
  const files = listDataDirectory(dataDir);

  const raw = {
    schemaVersion: DIAGNOSTIC_SCHEMA_VERSION,
    kind: DIAGNOSTIC_KIND,
    generatedAt,
    generatedAtIso: new Date(generatedAt).toISOString(),
    host,
    subsystems,
    settings,
    policy,
    logs,
    files
  };

  let scrubbed;
  try {
    scrubbed = redactSensitiveObject(redactCredentialsDeep(raw).value, { currentUserName: context.userName });
  } catch {
    return buildSelfCheckFallback(raw, { code: 'REDACTION_FAILED' });
  }

  try {
    const checked = assertNoSecrets(scrubbed);
    return {
      ...scrubbed,
      selfCheck: {
        ok: true,
        credentials: checked.credentials,
        personalPaths: checked.personalPaths,
        checkedAt: Date.now()
      }
    };
  } catch (error) {
    try {
      if (runtime && runtime.logger && typeof runtime.logger.log === 'function') {
        runtime.logger.log('diagnostics/self-check-failed', {
          code: cleanString(error && error.code) || 'DIAGNOSTICS_NOT_CLEAN',
          credentials: Array.isArray(error && error.credentials) ? error.credentials.length : 0,
          personalPaths: Array.isArray(error && error.personalPaths) ? error.personalPaths.length : 0
        });
      }
    } catch {
      // 记录失败不影响返回安全外壳
    }
    return buildSelfCheckFallback(raw, error);
  }
}

function collectPersonalPathSpans(text) {
  const spans = [];
  for (const rule of [WIN_USER_PATH_RE, POSIX_USER_PATH_RE]) {
    try {
      const regex = new RegExp(rule.source, rule.flags);
      for (const match of String(text).matchAll(regex)) {
        spans.push({ start: match.index, end: match.index + match[0].length });
      }
    } catch {
      // 规则不可用时跳过该项，但凭据规则仍然生效
    }
  }
  return spans;
}

/**
 * 诊断包自查：用共享凭据规则扫描序列化文本，并检查共享个人路径规则是否仍有命中。
 * 命中时抛 `DIAGNOSTICS_NOT_CLEAN`，错误上只带规则编号、位置与计数，不带命中原文。
 *
 * @param {unknown} bundle 诊断包对象或已序列化文本
 * @returns {{ ok: true, credentials: 0, personalPaths: 0 }}
 */
export function assertNoSecrets(bundle) {
  const text = typeof bundle === 'string' ? bundle : safeStringify(bundle);
  const credentials = findCredentials(text);
  const personalPaths = collectPersonalPathSpans(text);
  if (credentials.length > 0 || personalPaths.length > 0) {
    const error = new Error(
      `诊断包自查未通过：疑似凭据 ${credentials.length} 处、个人绝对路径 ${personalPaths.length} 处`
    );
    error.code = 'DIAGNOSTICS_NOT_CLEAN';
    error.credentials = credentials.map((item) => ({ id: item.id, label: item.label, start: item.start, end: item.end }));
    error.personalPaths = personalPaths;
    throw error;
  }
  return { ok: true, credentials: 0, personalPaths: 0 };
}

function renderDiagnosticText(bundle) {
  const host = bundle && bundle.host ? bundle.host : {};
  const subsystems = bundle && bundle.subsystems ? bundle.subsystems : {};
  const policy = bundle && bundle.policy ? bundle.policy : {};
  const logs = bundle && bundle.logs ? bundle.logs : {};
  const files = bundle && bundle.files ? bundle.files : {};
  const selfCheck = bundle && bundle.selfCheck ? bundle.selfCheck : {};
  const lines = [];

  lines.push('天工 DSH 诊断包');
  lines.push(`生成时间：${bundle && bundle.generatedAtIso ? bundle.generatedAtIso : ''}`);
  lines.push(`宿主：${host.hostId || 'dsh'}（profile: ${host.profile || '未设置'}）`);
  lines.push(`版本：天工 ${host.pluginVersion || '不可知'}${host.dshVersion ? ` / DSH ${host.dshVersion}` : ''} / node ${host.node || ''}（${host.platform || ''} ${host.arch || ''}）`);
  if (bundle && bundle.notice) lines.push(`注意：${bundle.notice}`);

  lines.push('');
  lines.push(`已装配子系统：${(subsystems.ready || []).join('、') || '（无）'}`);
  const failed = Array.isArray(subsystems.failed) ? subsystems.failed : [];
  lines.push(`装配失败：${failed.length ? failed.map((item) => `${item.id}: ${item.message}`).join('；') : '（无）'}`);
  if (subsystems.supported === false) lines.push(`子系统状态：${subsystems.reason || '不可用'}`);

  lines.push('');
  if (policy.supported === true) {
    lines.push(`策略：画像 ${policy.profile || '不可知'}（来源 ${policy.profileSource || 'global'}），仓库层 ${policy.hasRepoConfig ? '已配置' : '未配置'}，本机层 ${policy.hasPrivateOverlay ? '已配置' : '未配置'}`);
    lines.push(`工作区：${policy.workspaceLabel || '未指定'}${policy.workspaceHash ? `（哈希 ${policy.workspaceHash}）` : ''}`);
    lines.push(`技术栈标签：${(policy.stackTags || []).join('、') || '（无）'}`);
    const layers = Array.isArray(policy.layers) ? policy.layers : [];
    for (const layer of layers) {
      lines.push(`  ${layer.layer}：${layer.configured ? '已配置' : '未配置'}，值 ${layer.keys} 个，被覆盖 ${layer.overridden} 个${layer.tightenOnlyKeys && layer.tightenOnlyKeys.length ? `，仅可收紧 ${layer.tightenOnlyKeys.join('、')}` : ''}`);
    }
  } else {
    lines.push(`策略：不可用（${policy.reason || '未说明原因'}）`);
  }

  lines.push('');
  if (logs.included && Array.isArray(logs.lines) && logs.lines.length > 0) {
    lines.push(`日志尾部（${logs.lines.length} 行，${logs.file}）：`);
    for (const line of logs.lines) lines.push(`  ${line}`);
  } else {
    lines.push(`日志尾部：无（${logs.reason || '未采集'}）`);
  }

  lines.push('');
  const entries = Array.isArray(files.entries) ? files.entries : [];
  lines.push(`文件清单（${entries.length} 个文件，共 ${Number(files.totalBytes) || 0} 字节）${files.truncated ? '，已截断' : ''}：`);
  for (const entry of entries) {
    lines.push(`  ${entry.path} ${entry.bytes} 字节`);
  }

  lines.push('');
  lines.push(`脱敏自查：${selfCheck.ok === true ? '通过' : '未通过'}（凭据 ${Number(selfCheck.credentials) || 0} 处，个人绝对路径 ${Number(selfCheck.personalPaths) || 0} 处）`);
  return lines.join('\n');
}

/**
 * 把同一份诊断包序列化成导出字符串。
 * @param {object} bundle createDiagnosticBundle 的返回值
 * @param {{ format?: 'json' | 'text' }} [options]
 */
export function serializeDiagnosticBundle(bundle, options = {}) {
  const format = options && options.format === 'text' ? 'text' : 'json';
  if (format === 'text') return renderDiagnosticText(bundle);
  return `${JSON.stringify(bundle, null, 2)}\n`;
}
