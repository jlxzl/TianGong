/**
 * 开发服务器双源配置管理（.claude/launch.json 与本机私密配置）
 * 仅依赖 Node.js 内置模块与天工核心原子文件/设置模块
 */

import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  atomicWriteFileSync,
  readFileSyncWithRetry,
  withFileLockSync
} from '../../core/atomic-fs.mjs';
import { getPluginDataDir } from '../../core/settings.mjs';
import {
  normalizeWorkspaceRoot,
  realpathWithNearestAncestor,
  workspaceHash
} from '../../core/workspace-key.mjs';

export { normalizeWorkspaceRoot, workspaceHash };

const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const UNSAFE_ARG_REGEX = /[\r\n\0]/;
const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const GROUP_NAME_REGEX = /^[A-Za-z0-9_.-]{1,32}$/;
const MAX_RUNTIME_ARGS = 64;
const MAX_ENV_VALUE_LENGTH = 4096;
const MAX_DEPENDS_ON = 16;
const MAX_GROUP_MEMBERS = 32;
const MAX_READY_PATTERN_LENGTH = 256;

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * 校验并解析安全工作目录，严防 .. 目录穿越与符号链接逃逸出 workspaceRoot
 */
export function resolveSafeCwd(workspaceRoot, rawCwd = '.') {
  normalizeWorkspaceRoot(workspaceRoot);
  const realRoot = realpathSync(resolve(workspaceRoot.trim()));

  let candidateInput = '.';
  if (rawCwd !== undefined && rawCwd !== null) {
    if (typeof rawCwd !== 'string') {
      throw new Error('工作目录 cwd 必须是字符串。');
    }
    if (UNSAFE_ARG_REGEX.test(rawCwd)) {
      throw new Error('工作目录 cwd 包含非法换行或空字节。');
    }
    candidateInput = rawCwd.trim() || '.';
  }

  const candidate = resolve(realRoot, candidateInput);
  const realTarget = realpathWithNearestAncestor(candidate);
  const rel = relative(realRoot, realTarget);

  if (
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith('../') ||
    rel.startsWith('..\\') ||
    isAbsolute(rel)
  ) {
    throw new Error(`工作目录 cwd 超出工作区边界：${rawCwd}`);
  }
  return realTarget;
}

function validatePort(rawPort) {
  if (rawPort === undefined || rawPort === null || rawPort === '') {
    return null;
  }
  let parsed;
  if (typeof rawPort === 'number') {
    parsed = rawPort;
  } else if (typeof rawPort === 'string' && /^\d+$/.test(rawPort.trim())) {
    parsed = Number(rawPort.trim());
  } else {
    throw new Error('端口号 port 必须为 1..65535 之间的整数或 null。');
  }
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error('端口号 port 必须为 1..65535 之间的整数。');
  }
  return parsed;
}

function validateUrl(rawUrl) {
  if (rawUrl === undefined || rawUrl === null) {
    return '';
  }
  if (typeof rawUrl !== 'string') {
    throw new Error('预览地址 url 必须是字符串。');
  }
  if (UNSAFE_ARG_REGEX.test(rawUrl)) {
    throw new Error('预览地址 url 包含非法换行或空字节。');
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`预览地址 url 格式无效：${trimmed}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`预览地址 url 仅允许 http 或 https 协议：${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('预览地址 url 不允许包含用户名或密码凭据。');
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(host)) {
    throw new Error(`预览地址 url 仅允许本机环回主机（localhost / 127.0.0.1 / [::1]）：${host}`);
  }
  return trimmed;
}

function validateEnv(rawEnv) {
  if (rawEnv === undefined || rawEnv === null) {
    return {};
  }
  if (!isPlainObject(rawEnv)) {
    throw new Error('环境变量 env 必须为键值对象。');
  }
  const out = {};
  for (const [key, value] of Object.entries(rawEnv)) {
    if (FORBIDDEN_KEYS.has(key) || !ENV_KEY_REGEX.test(key)) {
      throw new Error(`环境变量名不合法：${key}`);
    }
    if (value === null || value === undefined || typeof value === 'object' || typeof value === 'symbol') {
      throw new Error(`环境变量 ${key} 的值必须为标量。`);
    }
    const strVal = String(value);
    if (strVal.includes('\0')) {
      throw new Error(`环境变量 ${key} 的值包含非法空字节。`);
    }
    if (strVal.length > MAX_ENV_VALUE_LENGTH) {
      throw new Error(`环境变量 ${key} 的值长度超过 ${MAX_ENV_VALUE_LENGTH} 字符上限。`);
    }
    out[key] = strVal;
  }
  return out;
}

function validateDependsOn(rawDependsOn, selfName) {
  if (rawDependsOn === undefined || rawDependsOn === null) {
    return undefined;
  }
  if (!Array.isArray(rawDependsOn)) {
    throw new Error('依赖列表 dependsOn 必须为字符串数组。');
  }
  if (rawDependsOn.length > MAX_DEPENDS_ON) {
    throw new Error(`依赖列表 dependsOn 最多允许 ${MAX_DEPENDS_ON} 项。`);
  }
  const seen = new Set();
  const list = [];
  for (let i = 0; i < rawDependsOn.length; i++) {
    const item = rawDependsOn[i];
    if (typeof item !== 'string') {
      throw new Error(`依赖项 dependsOn[${i}] 必须是字符串。`);
    }
    if (CONTROL_CHAR_REGEX.test(item)) {
      throw new Error(`依赖项 dependsOn[${i}] 不能包含控制字符。`);
    }
    const dep = item.trim();
    if (dep.length < 1 || dep.length > 64) {
      throw new Error(`依赖项 dependsOn[${i}] 长度必须为 1..64 个字符。`);
    }
    if (dep === selfName) {
      throw new Error(`服务 ${selfName} 的 dependsOn 不能引用自身。`);
    }
    if (!seen.has(dep)) {
      seen.add(dep);
      list.push(dep);
    }
  }
  return list;
}

function validateOptionalTimeoutSec(rawTimeoutSec, label) {
  if (rawTimeoutSec === undefined || rawTimeoutSec === null) {
    return undefined;
  }
  if (typeof rawTimeoutSec !== 'number' || !Number.isInteger(rawTimeoutSec) || rawTimeoutSec < 1 || rawTimeoutSec > 120) {
    throw new Error(`${label} 必须为 1..120 之间的整数。`);
  }
  return rawTimeoutSec;
}

function validateReadyCheck(rawReadyCheck) {
  if (rawReadyCheck === undefined || rawReadyCheck === null) {
    return undefined;
  }
  if (!isPlainObject(rawReadyCheck)) {
    throw new Error('就绪探针 readyCheck 必须为对象。');
  }
  const type = rawReadyCheck.type;
  const timeoutSec = validateOptionalTimeoutSec(rawReadyCheck.timeoutSec, 'readyCheck.timeoutSec');

  if (type === 'http') {
    if (typeof rawReadyCheck.path !== 'string') {
      throw new Error('HTTP 就绪探针 path 必须是字符串。');
    }
    if (CONTROL_CHAR_REGEX.test(rawReadyCheck.path)) {
      throw new Error('HTTP 就绪探针 path 不能包含控制字符。');
    }
    const path = rawReadyCheck.path.trim();
    if (!path.startsWith('/') || path.length < 1 || path.length > MAX_READY_PATTERN_LENGTH) {
      throw new Error(`HTTP 就绪探针 path 必须以 / 开头且不超过 ${MAX_READY_PATTERN_LENGTH} 字符。`);
    }

    let expectStatus = [200, 299];
    if (rawReadyCheck.expectStatus !== undefined && rawReadyCheck.expectStatus !== null) {
      if (!Array.isArray(rawReadyCheck.expectStatus) || rawReadyCheck.expectStatus.length !== 2) {
        throw new Error('HTTP 就绪探针 expectStatus 必须为两元整数数组 [min, max]。');
      }
      const [minCode, maxCode] = rawReadyCheck.expectStatus;
      if (
        typeof minCode !== 'number' ||
        typeof maxCode !== 'number' ||
        !Number.isInteger(minCode) ||
        !Number.isInteger(maxCode) ||
        minCode < 100 ||
        maxCode > 599 ||
        minCode > maxCode
      ) {
        throw new Error('HTTP 就绪探针 expectStatus 必须为递增的合法 HTTP 状态码区间 [100..599]。');
      }
      expectStatus = [minCode, maxCode];
    }

    return {
      type: 'http',
      path,
      expectStatus,
      ...(timeoutSec !== undefined ? { timeoutSec } : {})
    };
  }

  if (type === 'logRegex') {
    if (typeof rawReadyCheck.pattern !== 'string') {
      throw new Error('日志正则就绪探针 pattern 必须是字符串。');
    }
    if (rawReadyCheck.pattern.includes('\0') || /[\r\n]/.test(rawReadyCheck.pattern)) {
      throw new Error('日志正则就绪探针 pattern 不能包含换行或空字节。');
    }
    if (rawReadyCheck.pattern.trim().length < 1 || rawReadyCheck.pattern.length > MAX_READY_PATTERN_LENGTH) {
      throw new Error(`日志正则就绪探针 pattern 必须非空且不超过 ${MAX_READY_PATTERN_LENGTH} 字符。`);
    }
    try {
      new RegExp(rawReadyCheck.pattern);
    } catch (err) {
      throw new Error(`日志正则就绪探针 pattern 编译失败：${err.message}`);
    }
    return {
      type: 'logRegex',
      pattern: rawReadyCheck.pattern,
      ...(timeoutSec !== undefined ? { timeoutSec } : {})
    };
  }

  throw new Error('就绪探针 readyCheck.type 仅支持 http 或 logRegex。');
}

function validateAutoRestart(rawAutoRestart) {
  if (rawAutoRestart === undefined || rawAutoRestart === null) {
    return undefined;
  }
  if (!isPlainObject(rawAutoRestart)) {
    throw new Error('自动重启配置 autoRestart 必须为对象。');
  }
  if (typeof rawAutoRestart.enabled !== 'boolean') {
    throw new Error('自动重启开关 autoRestart.enabled 必须为布尔值。');
  }

  let maxRetries = 3;
  if (rawAutoRestart.maxRetries !== undefined && rawAutoRestart.maxRetries !== null) {
    const val = rawAutoRestart.maxRetries;
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > 10) {
      throw new Error('自动重启次数 autoRestart.maxRetries 必须为 0..10 之间的整数。');
    }
    maxRetries = val;
  }

  let backoffMs = 1000;
  if (rawAutoRestart.backoffMs !== undefined && rawAutoRestart.backoffMs !== null) {
    const val = rawAutoRestart.backoffMs;
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 100 || val > 60000) {
      throw new Error('自动重启初始退避 autoRestart.backoffMs 必须为 100..60000 之间的整数。');
    }
    backoffMs = val;
  }

  let maxBackoffMs = 30000;
  if (rawAutoRestart.maxBackoffMs !== undefined && rawAutoRestart.maxBackoffMs !== null) {
    const val = rawAutoRestart.maxBackoffMs;
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 500 || val > 300000) {
      throw new Error('自动重启最大退避 autoRestart.maxBackoffMs 必须为 500..300000 之间的整数。');
    }
    maxBackoffMs = val;
  }

  if (maxBackoffMs < backoffMs) {
    throw new Error('自动重启最大退避 autoRestart.maxBackoffMs 不得小于 backoffMs。');
  }

  return {
    enabled: rawAutoRestart.enabled,
    maxRetries,
    backoffMs,
    maxBackoffMs
  };
}

function validateGroupMembers(rawMembers, groupName) {
  if (!Array.isArray(rawMembers)) {
    throw new Error(`服务组 "${groupName}" 的成员列表必须为字符串数组。`);
  }
  if (rawMembers.length < 1 || rawMembers.length > MAX_GROUP_MEMBERS) {
    throw new Error(`服务组 "${groupName}" 的成员数量必须为 1..${MAX_GROUP_MEMBERS} 项。`);
  }
  const seen = new Set();
  const members = [];
  for (let i = 0; i < rawMembers.length; i++) {
    const item = rawMembers[i];
    if (typeof item !== 'string') {
      throw new Error(`服务组 "${groupName}" 的成员[${i}] 必须是字符串。`);
    }
    if (CONTROL_CHAR_REGEX.test(item)) {
      throw new Error(`服务组 "${groupName}" 的成员[${i}] 不能包含控制字符。`);
    }
    const trimmed = item.trim();
    if (trimmed.length < 1 || trimmed.length > 64) {
      throw new Error(`服务组 "${groupName}" 的成员[${i}] 长度必须为 1..64 个字符。`);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      members.push(trimmed);
    }
  }
  return members;
}

function validateServerGroups(rawGroups) {
  if (!isPlainObject(rawGroups)) {
    throw new Error('服务组配置 groups 必须为对象。');
  }
  const out = {};
  for (const [groupName, rawMembers] of Object.entries(rawGroups)) {
    if (FORBIDDEN_KEYS.has(groupName) || !GROUP_NAME_REGEX.test(groupName)) {
      throw new Error(`服务组名称 "${groupName}" 不合法（仅允许 1..32 位字母、数字、_、.、-）。`);
    }
    out[groupName] = validateGroupMembers(rawMembers, groupName);
  }
  return out;
}

function extractValidGroups(doc) {
  if (!doc || !isPlainObject(doc.groups)) return {};
  const out = {};
  for (const [groupName, rawMembers] of Object.entries(doc.groups)) {
    if (FORBIDDEN_KEYS.has(groupName) || !GROUP_NAME_REGEX.test(groupName)) {
      continue;
    }
    try {
      out[groupName] = validateGroupMembers(rawMembers, groupName);
    } catch {
      // 容错跳过单条无效服务组，保证其余服务组可用
    }
  }
  return out;
}

/**
 * 校验并标准化单条开发服务器配置
 */
export function validateServerConfig(input, workspaceRoot) {
  if (!isPlainObject(input)) {
    throw new Error('服务器配置项必须为对象。');
  }
  const normalizedRoot = normalizeWorkspaceRoot(workspaceRoot);

  if (typeof input.name !== 'string') {
    throw new Error('服务名称 name 必须是字符串。');
  }
  const name = input.name.trim();
  if (name.length < 1 || name.length > 64) {
    throw new Error('服务名称 name 长度必须为 1..64 个字符。');
  }
  if (CONTROL_CHAR_REGEX.test(name)) {
    throw new Error('服务名称 name 不能包含控制字符。');
  }

  let runtimeExecutable = '';
  if (input.runtimeExecutable !== undefined && input.runtimeExecutable !== null) {
    if (typeof input.runtimeExecutable !== 'string') {
      throw new Error('启动程序 runtimeExecutable 必须是字符串。');
    }
    if (UNSAFE_ARG_REGEX.test(input.runtimeExecutable)) {
      throw new Error('启动程序 runtimeExecutable 不能包含换行或空字节。');
    }
    runtimeExecutable = input.runtimeExecutable.trim();
  }

  const url = validateUrl(input.url);
  if (!runtimeExecutable && !url) {
    throw new Error('启动程序 runtimeExecutable 与预览地址 url 至少填写一项。');
  }

  let runtimeArgs = [];
  if (input.runtimeArgs !== undefined && input.runtimeArgs !== null) {
    if (!Array.isArray(input.runtimeArgs)) {
      throw new Error('启动参数 runtimeArgs 必须为字符串数组。');
    }
    if (input.runtimeArgs.length > MAX_RUNTIME_ARGS) {
      throw new Error(`启动参数 runtimeArgs 最多允许 ${MAX_RUNTIME_ARGS} 项。`);
    }
    runtimeArgs = input.runtimeArgs.map((arg, index) => {
      if (arg === null || arg === undefined || typeof arg === 'object' || typeof arg === 'symbol') {
        throw new Error(`启动参数 runtimeArgs[${index}] 必须为标量。`);
      }
      const str = String(arg);
      if (UNSAFE_ARG_REGEX.test(str)) {
        throw new Error(`启动参数 runtimeArgs[${index}] 包含非法换行或空字节。`);
      }
      return str;
    });
  }

  let cwd = '';
  if (input.cwd !== undefined && input.cwd !== null) {
    if (typeof input.cwd !== 'string') {
      throw new Error('工作目录 cwd 必须是字符串。');
    }
    if (UNSAFE_ARG_REGEX.test(input.cwd)) {
      throw new Error('工作目录 cwd 包含非法换行或空字节。');
    }
    const trimmedCwd = input.cwd.trim();
    if (trimmedCwd) {
      resolveSafeCwd(normalizedRoot, trimmedCwd);
      cwd = trimmedCwd;
    }
  }

  const port = validatePort(input.port);

  let autoPort = true;
  if (input.autoPort !== undefined && input.autoPort !== null) {
    if (typeof input.autoPort !== 'boolean') {
      throw new Error('自动顺延端口 autoPort 必须为布尔值。');
    }
    autoPort = input.autoPort;
  }

  const env = validateEnv(input.env);

  let autoVerify;
  if (input.autoVerify !== undefined) {
    if (typeof input.autoVerify !== 'boolean') {
      throw new Error('扩展字段 autoVerify 必须为布尔值。');
    }
    autoVerify = input.autoVerify;
  }

  const dependsOn = validateDependsOn(input.dependsOn, name);
  const readyCheck = validateReadyCheck(input.readyCheck);
  const autoRestart = validateAutoRestart(input.autoRestart);

  const normalized = {
    name,
    ...(runtimeExecutable ? { runtimeExecutable } : {}),
    runtimeArgs,
    ...(cwd ? { cwd } : {}),
    port,
    autoPort,
    env,
    ...(url ? { url } : {}),
    ...(autoVerify !== undefined ? { autoVerify } : {}),
    ...(dependsOn !== undefined ? { dependsOn } : {}),
    ...(readyCheck !== undefined ? { readyCheck } : {}),
    ...(autoRestart !== undefined ? { autoRestart } : {})
  };
  return normalized;
}

/**
 * 计算旧版工作区哈希（兼容升级前 Windows 反斜杠小写路径及 macOS/Linux 全小写路径的 servers/<legacyHash>.json 私密配置）
 */
export function computeLegacyWorkspaceHash(normalizedRoot) {
  if (typeof normalizedRoot !== 'string' || !normalizedRoot) return '';
  if (process.platform === 'win32' || /^[a-z]:\//i.test(normalizedRoot)) {
    let winPath = normalizedRoot.replace(/\//g, '\\');
    if (/^[A-Za-z]:/.test(winPath)) {
      winPath = winPath[0].toLowerCase() + winPath.slice(1);
    }
    if (/^[a-z]:\\+$/i.test(winPath)) {
      winPath = `${winPath[0].toLowerCase()}:\\`;
    } else if (!/^\\\\[^\\]+\\[^\\]+\\?$/.test(winPath)) {
      winPath = winPath.replace(/\\+$/, '');
    }
    return createHash('sha256').update(winPath.toLowerCase(), 'utf8').digest('hex').slice(0, 16);
  }
  const lower = normalizedRoot.toLowerCase();
  if (lower === normalizedRoot) return '';
  return createHash('sha256').update(lower, 'utf8').digest('hex').slice(0, 16);
}

function getWorkspaceConfigPaths(workspaceRoot, dataDir) {
  const normalizedRoot = normalizeWorkspaceRoot(workspaceRoot);
  const workspaceKey = workspaceHash(normalizedRoot);
  const serversDir = join(getPluginDataDir(dataDir), 'servers');
  const launchJsonPath = join(normalizedRoot, '.claude', 'launch.json');
  const privatePath = join(serversDir, `${workspaceKey}.json`);
  const legacyKey = computeLegacyWorkspaceHash(normalizedRoot);
  const legacyPrivatePath = (legacyKey && legacyKey !== workspaceKey)
    ? join(serversDir, `${legacyKey}.json`)
    : '';
  return { normalizedRoot, workspaceKey, launchJsonPath, privatePath, legacyPrivatePath };
}

function readConfigDoc(filePath, { throwOnError = false } = {}) {
  let text;
  try {
    text = readFileSyncWithRetry(filePath);
  } catch (err) {
    if (throwOnError) throw err;
    return null;
  }
  if (text === null) return null;
  try {
    const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
    if (!isPlainObject(parsed)) {
      if (throwOnError) {
        throw new Error(`配置文件根节点必须为 JSON 对象：${filePath}`);
      }
      return null;
    }
    return parsed;
  } catch (err) {
    if (throwOnError) {
      throw new Error(`配置文件 JSON 解析失败：${filePath}（${err.message}）`);
    }
    return null;
  }
}

function extractValidConfigs(doc, workspaceRoot, source) {
  if (!doc || !Array.isArray(doc.configurations)) return [];
  const list = [];
  for (const rawEntry of doc.configurations) {
    try {
      const validated = validateServerConfig(rawEntry, workspaceRoot);
      list.push({ ...validated, source });
    } catch {
      // 容错跳过单条损坏或不合法的条目，保证其余服务可用
    }
  }
  return list;
}

/**
 * 读取并合并工作区双源服务器配置（.claude/launch.json 与本机私密配置）
 */
export function loadWorkspaceServerConfigs(workspaceRoot, options = {}) {
  const { normalizedRoot, workspaceKey, launchJsonPath, privatePath, legacyPrivatePath } = getWorkspaceConfigPaths(
    workspaceRoot,
    options?.dataDir
  );

  const sharedDoc = readConfigDoc(launchJsonPath);
  const effectivePrivatePath = (
    !existsSync(privatePath) &&
    legacyPrivatePath &&
    legacyPrivatePath !== privatePath &&
    existsSync(legacyPrivatePath)
  )
    ? legacyPrivatePath
    : privatePath;
  const privateDoc = readConfigDoc(effectivePrivatePath);
  const sharedConfigs = extractValidConfigs(sharedDoc, normalizedRoot, 'launch.json');
  const privateConfigs = extractValidConfigs(privateDoc, normalizedRoot, 'private');

  const merged = [];
  const indexByName = new Map();

  for (const item of sharedConfigs) {
    if (indexByName.has(item.name)) {
      merged[indexByName.get(item.name)] = item;
    } else {
      indexByName.set(item.name, merged.length);
      merged.push(item);
    }
  }

  for (const item of privateConfigs) {
    if (indexByName.has(item.name)) {
      const idx = indexByName.get(item.name);
      const existing = merged[idx];
      merged[idx] = existing.source === 'launch.json'
        ? { ...item, overridesShared: true }
        : item;
    } else {
      indexByName.set(item.name, merged.length);
      merged.push(item);
    }
  }

  const sharedGroups = extractValidGroups(sharedDoc);
  const privateGroups = extractValidGroups(privateDoc);
  const groups = {};
  const groupSources = {};

  for (const [groupName, members] of Object.entries(sharedGroups)) {
    groups[groupName] = members;
    groupSources[groupName] = { source: 'launch.json' };
  }
  for (const [groupName, members] of Object.entries(privateGroups)) {
    const overridesShared = Object.prototype.hasOwnProperty.call(groups, groupName);
    groups[groupName] = members;
    groupSources[groupName] = overridesShared
      ? { source: 'private', overridesShared: true }
      : { source: 'private' };
  }

  return {
    workspaceRoot: normalizedRoot,
    workspaceKey,
    launchJsonPath,
    privatePath,
    configs: merged,
    groups,
    groupSources
  };
}

function mergeConfigForDisk(existingRaw, validated) {
  const base = isPlainObject(existingRaw) ? { ...existingRaw } : {};
  if (!validated.runtimeExecutable) delete base.runtimeExecutable;
  if (!validated.cwd) delete base.cwd;
  if (!validated.url) delete base.url;
  if (validated.dependsOn === undefined) delete base.dependsOn;
  if (validated.readyCheck === undefined) delete base.readyCheck;
  if (validated.autoRestart === undefined) delete base.autoRestart;
  return Object.assign(base, validated);
}

/**
 * 新增或更新单条开发服务器配置（原子锁写，无损保留原有 version 与兼容扩展字段）
 */
export function upsertServerConfig(workspaceRoot, configInput, options = {}) {
  const { normalizedRoot, launchJsonPath, privatePath, legacyPrivatePath } = getWorkspaceConfigPaths(
    workspaceRoot,
    options?.dataDir
  );
  const target = options?.target ?? 'launch.json';
  if (target !== 'launch.json' && target !== 'private') {
    throw new Error(`不支持的配置写入目标：${String(target)}`);
  }

  const validated = validateServerConfig(configInput, normalizedRoot);
  const targetPath = target === 'launch.json' ? launchJsonPath : privatePath;

  withFileLockSync(`${targetPath}.lock`, () => {
    const readSourcePath = (
      target === 'private' &&
      !existsSync(targetPath) &&
      legacyPrivatePath &&
      legacyPrivatePath !== targetPath &&
      existsSync(legacyPrivatePath)
    )
      ? legacyPrivatePath
      : targetPath;
    const existingDoc = readConfigDoc(readSourcePath, { throwOnError: true });
    const nextDoc = existingDoc ? { ...existingDoc } : { version: '0.0.1', configurations: [] };
    if (typeof nextDoc.version !== 'string' || !nextDoc.version) {
      nextDoc.version = '0.0.1';
    }
    if (target === 'private') {
      nextDoc.workspaceRoot = normalizedRoot;
    }

    const existingList = Array.isArray(nextDoc.configurations) ? [...nextDoc.configurations] : [];
    const matchIndex = existingList.findIndex(
      (item) => isPlainObject(item) && typeof item.name === 'string' && item.name.trim() === validated.name
    );

    if (matchIndex >= 0) {
      existingList[matchIndex] = mergeConfigForDisk(existingList[matchIndex], validated);
    } else {
      existingList.push(validated);
    }

    nextDoc.configurations = existingList;
    atomicWriteFileSync(targetPath, JSON.stringify(nextDoc, null, 2) + '\n');
  });

  const reloaded = loadWorkspaceServerConfigs(normalizedRoot, { dataDir: options?.dataDir });
  return {
    targetPath,
    source: target,
    config: validated,
    configs: reloaded.configs,
    groups: reloaded.groups,
    groupSources: reloaded.groupSources
  };
}

/**
 * 保存开发服务器组定义到指定配置源（原子锁写，保留已有 configurations 与其他根字段）
 */
export function saveServerGroups(workspaceRoot, target, groups, options = {}) {
  const effectiveTarget = target ?? 'launch.json';
  if (effectiveTarget !== 'launch.json' && effectiveTarget !== 'private') {
    throw new Error(`不支持的配置写入目标：${String(effectiveTarget)}`);
  }

  const { normalizedRoot, launchJsonPath, privatePath, legacyPrivatePath } = getWorkspaceConfigPaths(
    workspaceRoot,
    options?.dataDir
  );
  const validatedGroups = validateServerGroups(groups);
  const targetPath = effectiveTarget === 'launch.json' ? launchJsonPath : privatePath;

  withFileLockSync(`${targetPath}.lock`, () => {
    const readSourcePath = (
      effectiveTarget === 'private' &&
      !existsSync(targetPath) &&
      legacyPrivatePath &&
      legacyPrivatePath !== targetPath &&
      existsSync(legacyPrivatePath)
    )
      ? legacyPrivatePath
      : targetPath;
    const existingDoc = readConfigDoc(readSourcePath, { throwOnError: true });
    const nextDoc = existingDoc ? { ...existingDoc } : { version: '0.0.1', configurations: [] };
    if (typeof nextDoc.version !== 'string' || !nextDoc.version) {
      nextDoc.version = '0.0.1';
    }
    if (effectiveTarget === 'private') {
      nextDoc.workspaceRoot = normalizedRoot;
    }
    if (!Array.isArray(nextDoc.configurations)) {
      nextDoc.configurations = [];
    }
    nextDoc.groups = validatedGroups;
    atomicWriteFileSync(targetPath, JSON.stringify(nextDoc, null, 2) + '\n');
  });

  const reloaded = loadWorkspaceServerConfigs(normalizedRoot, { dataDir: options?.dataDir });
  return {
    targetPath,
    source: effectiveTarget,
    targetGroups: validatedGroups,
    groups: reloaded.groups,
    groupSources: reloaded.groupSources,
    configs: reloaded.configs
  };
}

function deleteFromConfigFile(targetPath, trimmedName, { legacyReadPath = '', normalizedRoot = '' } = {}) {
  const hasPrimary = existsSync(targetPath);
  const useLegacyBaseline = Boolean(
    !hasPrimary &&
    legacyReadPath &&
    legacyReadPath !== targetPath &&
    existsSync(legacyReadPath)
  );
  if (!hasPrimary && !useLegacyBaseline) {
    return false;
  }
  return withFileLockSync(`${targetPath}.lock`, () => {
    const readSourcePath = (!existsSync(targetPath) && useLegacyBaseline) ? legacyReadPath : targetPath;
    const existingDoc = readConfigDoc(readSourcePath, { throwOnError: true });
    if (!existingDoc || !Array.isArray(existingDoc.configurations)) {
      return false;
    }
    const filtered = existingDoc.configurations.filter(
      (item) => !(isPlainObject(item) && typeof item.name === 'string' && item.name.trim() === trimmedName)
    );
    if (filtered.length === existingDoc.configurations.length) {
      return false;
    }
    const nextDoc = {
      ...existingDoc,
      ...(useLegacyBaseline && normalizedRoot ? { workspaceRoot: normalizedRoot } : {}),
      configurations: filtered
    };
    atomicWriteFileSync(targetPath, JSON.stringify(nextDoc, null, 2) + '\n');
    return true;
  });
}

/**
 * 按来源删除指定名称的开发服务器配置
 */
export function deleteServerConfig(workspaceRoot, name, options = {}) {
  const { normalizedRoot, launchJsonPath, privatePath, legacyPrivatePath } = getWorkspaceConfigPaths(
    workspaceRoot,
    options?.dataDir
  );
  if (typeof name !== 'string' || !name.trim()) {
    throw new Error('待删除的服务名称不能为空。');
  }
  const trimmedName = name.trim();
  const target = options?.target ?? 'auto';
  if (target !== 'launch.json' && target !== 'private' && target !== 'auto') {
    throw new Error(`不支持的配置删除目标：${String(target)}`);
  }

  let deleted = false;
  let source = 'none';
  const legacyOpts = { legacyReadPath: legacyPrivatePath, normalizedRoot };

  if (target === 'private') {
    deleted = deleteFromConfigFile(privatePath, trimmedName, legacyOpts);
    source = deleted ? 'private' : 'none';
  } else if (target === 'launch.json') {
    deleted = deleteFromConfigFile(launchJsonPath, trimmedName);
    source = deleted ? 'launch.json' : 'none';
  } else {
    if (deleteFromConfigFile(privatePath, trimmedName, legacyOpts)) {
      deleted = true;
      source = 'private';
    } else if (deleteFromConfigFile(launchJsonPath, trimmedName)) {
      deleted = true;
      source = 'launch.json';
    }
  }

  const reloaded = loadWorkspaceServerConfigs(normalizedRoot, { dataDir: options?.dataDir });
  return {
    deleted,
    source,
    configs: reloaded.configs,
    groups: reloaded.groups,
    groupSources: reloaded.groupSources
  };
}
