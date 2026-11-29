/**
 * 开发服务器双源配置管理（.claude/launch.json 与本机私密配置）
 * 仅依赖 Node.js 内置模块与天工核心原子文件/设置模块
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  atomicWriteFileSync,
  readFileSyncWithRetry,
  withFileLockSync
} from '../../core/atomic-fs.mjs';
import { getPluginDataDir } from '../../core/settings.mjs';

const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const UNSAFE_ARG_REGEX = /[\r\n\0]/;
const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const MAX_RUNTIME_ARGS = 64;
const MAX_ENV_VALUE_LENGTH = 4096;

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * 归一化工作区根目录路径，校验其存在且为目录
 */
export function normalizeWorkspaceRoot(workspaceRoot) {
  if (typeof workspaceRoot !== 'string' || !workspaceRoot.trim()) {
    throw new Error('工作区根目录不能为空。');
  }
  const trimmed = workspaceRoot.trim();
  if (trimmed.includes('\0')) {
    throw new Error('工作区根目录包含非法空字节。');
  }

  let resolved = resolve(trimmed);
  if (process.platform === 'win32') {
    resolved = resolved.replace(/\//g, '\\');
    if (/^[A-Za-z]:/.test(resolved)) {
      resolved = resolved[0].toLowerCase() + resolved.slice(1);
    }
    if (/^[a-z]:\\+$/i.test(resolved)) {
      resolved = `${resolved[0].toLowerCase()}:\\`;
    } else if (!/^\\\\[^\\]+\\[^\\]+\\?$/.test(resolved)) {
      resolved = resolved.replace(/\\+$/, '');
    }
  } else if (resolved.length > 1) {
    resolved = resolved.replace(/\/+$/, '');
  }

  let st;
  try {
    st = statSync(resolved);
  } catch {
    throw new Error(`工作区根目录不存在或无法访问：${resolved}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`工作区根目录不是有效目录：${resolved}`);
  }
  return resolved;
}

/**
 * 计算工作区唯一 16 位十六进制哈希键
 */
export function workspaceHash(workspaceRoot) {
  const normalized = normalizeWorkspaceRoot(workspaceRoot);
  return createHash('sha256').update(normalized.toLowerCase(), 'utf8').digest('hex').slice(0, 16);
}

/**
 * 解析目标路径的真实路径；若末段尚不存在，则对最近存在的父目录做 realpathSync 后拼接剩余段
 */
function realpathWithNearestAncestor(targetPath) {
  const missingSegments = [];
  let current = resolve(targetPath);

  while (true) {
    let lst;
    try {
      lst = lstatSync(current);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        const parent = dirname(current);
        if (parent === current) {
          throw new Error(`工作目录所在根路径不存在：${targetPath}`);
        }
        missingSegments.unshift(basename(current));
        current = parent;
        continue;
      }
      throw err;
    }

    if (lst.isSymbolicLink()) {
      // 符号链接（含悬空链接）必须解析真实目标，防止借由不存在子段绕过校验
      const realLink = realpathSync(current);
      return missingSegments.length > 0 ? join(realLink, ...missingSegments) : realLink;
    }

    const realBase = realpathSync(current);
    return missingSegments.length > 0 ? join(realBase, ...missingSegments) : realBase;
  }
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

  const normalized = {
    name,
    ...(runtimeExecutable ? { runtimeExecutable } : {}),
    runtimeArgs,
    ...(cwd ? { cwd } : {}),
    port,
    autoPort,
    env,
    ...(url ? { url } : {}),
    ...(autoVerify !== undefined ? { autoVerify } : {})
  };
  return normalized;
}

function getWorkspaceConfigPaths(workspaceRoot, dataDir) {
  const normalizedRoot = normalizeWorkspaceRoot(workspaceRoot);
  const workspaceKey = workspaceHash(normalizedRoot);
  const launchJsonPath = join(normalizedRoot, '.claude', 'launch.json');
  const privatePath = join(getPluginDataDir(dataDir), 'servers', `${workspaceKey}.json`);
  return { normalizedRoot, workspaceKey, launchJsonPath, privatePath };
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
  const { normalizedRoot, workspaceKey, launchJsonPath, privatePath } = getWorkspaceConfigPaths(
    workspaceRoot,
    options?.dataDir
  );

  const sharedDoc = readConfigDoc(launchJsonPath);
  const privateDoc = readConfigDoc(privatePath);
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

  return {
    workspaceRoot: normalizedRoot,
    workspaceKey,
    launchJsonPath,
    privatePath,
    configs: merged
  };
}

function mergeConfigForDisk(existingRaw, validated) {
  const base = isPlainObject(existingRaw) ? { ...existingRaw } : {};
  if (!validated.runtimeExecutable) delete base.runtimeExecutable;
  if (!validated.cwd) delete base.cwd;
  if (!validated.url) delete base.url;
  return Object.assign(base, validated);
}

/**
 * 新增或更新单条开发服务器配置（原子锁写，无损保留原有 version 与兼容扩展字段）
 */
export function upsertServerConfig(workspaceRoot, configInput, options = {}) {
  const { normalizedRoot, launchJsonPath, privatePath } = getWorkspaceConfigPaths(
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
    const existingDoc = readConfigDoc(targetPath, { throwOnError: true });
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
    configs: reloaded.configs
  };
}

function deleteFromConfigFile(targetPath, trimmedName) {
  if (!existsSync(targetPath)) {
    return false;
  }
  return withFileLockSync(`${targetPath}.lock`, () => {
    const existingDoc = readConfigDoc(targetPath, { throwOnError: true });
    if (!existingDoc || !Array.isArray(existingDoc.configurations)) {
      return false;
    }
    const filtered = existingDoc.configurations.filter(
      (item) => !(isPlainObject(item) && typeof item.name === 'string' && item.name.trim() === trimmedName)
    );
    if (filtered.length === existingDoc.configurations.length) {
      return false;
    }
    const nextDoc = { ...existingDoc, configurations: filtered };
    atomicWriteFileSync(targetPath, JSON.stringify(nextDoc, null, 2) + '\n');
    return true;
  });
}

/**
 * 按来源删除指定名称的开发服务器配置
 */
export function deleteServerConfig(workspaceRoot, name, options = {}) {
  const { normalizedRoot, launchJsonPath, privatePath } = getWorkspaceConfigPaths(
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

  if (target === 'private') {
    deleted = deleteFromConfigFile(privatePath, trimmedName);
    source = deleted ? 'private' : 'none';
  } else if (target === 'launch.json') {
    deleted = deleteFromConfigFile(launchJsonPath, trimmedName);
    source = deleted ? 'launch.json' : 'none';
  } else {
    if (deleteFromConfigFile(privatePath, trimmedName)) {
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
    configs: reloaded.configs
  };
}
