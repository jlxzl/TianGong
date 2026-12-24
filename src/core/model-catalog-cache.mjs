/**
 * 天工（TianGong）动态模型目录本地缓存与提取模块（零第三方依赖）
 * - 持久化路径：${PLUGIN_DATA}/model-catalog-cache.json（UTF-8 无 BOM，原子写入）
 * - 严禁导入 settings.mjs 或 models.mjs，彻底规避 settings -> models -> model-catalog-cache 循环依赖
 * - 全链路 Fail-Open：文件缺失、超 64KB、含 UTF-8 BOM、JSON 非法或结构异常一律返回 null
 */

import { statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { detectCredentialLabel, redactCredentialText } from './privacy-redact.mjs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry } from './atomic-fs.mjs';

import { readModelAccount } from './model-account.mjs';

export const MODEL_CATALOG_CACHE_SCHEMA_VERSION = 1;
export const MAX_CATALOG_CACHE_BYTES = 65536;
export const MAX_CATALOG_MODELS = 64;
export const VALID_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh']);

const VALID_EFFORT_SET = new Set(VALID_EFFORTS);
const VALID_BASE_ID_RE = /^[a-z0-9][a-z0-9.-]{2,63}$/;
const EFFORT_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh)$/;
const LABEL_EFFORT_PAREN_RE = /\s*\((?:low|medium|high|xhigh)\)\s*$/i;
const DEFAULT_THIRD_PARTY_RE = /claude|gpt|\b3p\b|\b(?:opus|sonnet|haiku|o[134](?:-[a-z0-9]+)?|anthropic|openai)\b/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_TRAVERSE_DEPTH = 12;
const MAX_LABEL_LENGTH = 128;
const MAX_MEMORY_CACHE_ENTRIES = 256;

// 按规范化文件路径缓存 { stamp: `${mtimeMs}:${size}`, value }，不同 dataDir 互不干扰
const memoryCache = new Map();

// 只用于按名称聚合的统计副本。先看宿主原名，命中后用独立摘要保持分组，
// 避免统一占位把不同模型的用量合并。执行、计费与真实模型选择不使用此键。
const knownCleanKeys = new Set();
export function safeInsightKey(value) {
  if (typeof value !== 'string' || !value) return '';
  if (knownCleanKeys.has(value)) return value;
  if (FORBIDDEN_KEYS.has(value) || detectCredentialLabel(value)) {
    return 'redacted-' + createHash('sha256').update(value).digest('hex').slice(0, 24);
  }
  if (value.length <= 128 && knownCleanKeys.size < 256) knownCleanKeys.add(value);
  return value;
}

export function insightModelKey(gen) {
  const raw = gen.modelName || 'unknown';
  const safe = safeInsightKey(raw);
  return safe !== raw ? safe : (gen.normalizedModel || raw.trim().toLowerCase() || 'unknown');
}

function setMemoryCacheEntry(filePath, entry) {
  if (!memoryCache.has(filePath) && memoryCache.size >= MAX_MEMORY_CACHE_ENTRIES) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey !== undefined) memoryCache.delete(oldestKey);
  }
  memoryCache.set(filePath, entry);
}

/**
 * 解析天工插件数据目录（独立实现，避免引入 settings.mjs 造成循环依赖）
 */
export function resolvePluginDataDir(opts = {}) {
  if (typeof opts === 'string' && opts.trim()) {
    return opts.trim();
  }
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  if (typeof safeOpts.dataDir === 'string' && safeOpts.dataDir.trim()) {
    return safeOpts.dataDir.trim();
  }
  if (typeof safeOpts.appDataDir === 'string' && safeOpts.appDataDir.trim()) {
    return join(safeOpts.appDataDir.trim(), 'plugin_data', 'tiangong');
  }
  if (typeof process.env.PLUGIN_DATA === 'string' && process.env.PLUGIN_DATA.trim()) {
    return process.env.PLUGIN_DATA.trim();
  }
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'tiangong');
}

/**
 * 获取动态模型目录缓存文件路径：${PLUGIN_DATA}/model-catalog-cache.json
 */
export function getModelCatalogCachePath(opts = {}) {
  const dir = resolvePluginDataDir(opts);
  const account = /^[a-f0-9]{24}$/.test(opts?.accountKey) || opts?.accountKey === '' ? opts.accountKey : readModelAccount(dir);
  return join(dir, account ? `model-catalog-cache-${account}.json` : 'model-catalog-cache.json');
}

/**
 * 重置进程内模型目录缓存（供单测与状态刷新使用）
 */
export function resetModelCatalogCacheMemory() {
  memoryCache.clear();
}

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function cloneCacheRecord(record) {
  if (!record || typeof record !== 'object') return null;
  return {
    schemaVersion: MODEL_CATALOG_CACHE_SCHEMA_VERSION,
    fetchedAt: record.fetchedAt,
    source: record.source,
    models: record.models.map((m) => ({
      id: m.id,
      label: m.label,
      efforts: [...m.efforts]
    }))
  };
}

function buildBuiltinEffortsMap(builtinCatalog) {
  const map = new Map();
  if (!Array.isArray(builtinCatalog)) return map;
  for (const item of builtinCatalog) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim().toLowerCase() : '';
    if (!id || FORBIDDEN_KEYS.has(id)) continue;
    const efforts = normalizeEffortsArray(item.efforts);
    if (efforts.length > 0) {
      map.set(id, efforts);
    }
  }
  return map;
}

function normalizeEffortsArray(raw) {
  if (!Array.isArray(raw)) return [];
  const found = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const norm = item.trim().toLowerCase();
    if (VALID_EFFORT_SET.has(norm)) {
      found.add(norm);
    }
  }
  return VALID_EFFORTS.filter((e) => found.has(e));
}

function parseBaseIdAndSuffixEffort(rawId) {
  if (typeof rawId !== 'string' || detectCredentialLabel(rawId)) return null;
  const clean = rawId.trim().toLowerCase();
  if (!clean) return null;
  const match = EFFORT_SUFFIX_RE.exec(clean);
  const baseId = match ? match[1] : clean;
  const suffixEffort = match ? match[2] : '';
  if (!baseId || FORBIDDEN_KEYS.has(baseId)) return null;
  if (!VALID_BASE_ID_RE.test(baseId) || !baseId.startsWith('gemini')) {
    return null;
  }
  return { rawId: clean, baseId, suffixEffort };
}

function cleanBaseLabel(rawLabel) {
  if (typeof rawLabel !== 'string') return '';
  const safe = redactCredentialText(rawLabel).trim();
  const text = safe.replace(LABEL_EFFORT_PAREN_RE, '').trim() || safe;
  return text.length > MAX_LABEL_LENGTH ? text.slice(0, MAX_LABEL_LENGTH).trim() : text;
}

function checkThirdParty(value, isThirdPartyFn) {
  if (typeof value !== 'string' || !value.trim()) return false;
  if (typeof isThirdPartyFn === 'function') {
    return Boolean(isThirdPartyFn(value));
  }
  return DEFAULT_THIRD_PARTY_RE.test(value.trim());
}

function isExplicitlyUnavailable(node) {
  if (!isPlainObject(node)) return false;
  if (
    node.disabled === true ||
    node.isDisabled === true ||
    node.enabled === false ||
    node.locked === true ||
    node.isLocked === true ||
    node.available === false ||
    node.isAvailable === false
  ) {
    return true;
  }
  const qi = isPlainObject(node.quotaInfo) ? node.quotaInfo : null;
  if (
    qi &&
    (qi.disabled === true ||
      qi.isDisabled === true ||
      qi.locked === true ||
      qi.isLocked === true ||
      qi.available === false ||
      qi.isAvailable === false)
  ) {
    return true;
  }
  return false;
}

function extractNodeRawId(node) {
  const candidates = [];
  if (typeof node.modelId === 'string' && node.modelId.trim()) candidates.push(node.modelId.trim());
  if (typeof node.id === 'string' && node.id.trim()) candidates.push(node.id.trim());
  if (isPlainObject(node.modelOrAlias) && typeof node.modelOrAlias.model === 'string' && node.modelOrAlias.model.trim()) {
    candidates.push(node.modelOrAlias.model.trim());
  }
  if (typeof node.name === 'string' && node.name.trim()) candidates.push(node.name.trim());
  if (candidates.length === 0) return '';
  // 优先选用符合 Gemini 模型标识格式的字段（兼容 id 为 UUID 而 modelOrAlias.model 为真实模型 ID 的结构）
  for (const cand of candidates) {
    if (parseBaseIdAndSuffixEffort(cand)) return cand;
  }
  return candidates[0];
}

function extractNodeRawLabel(node) {
  for (const key of ['displayName', 'label', 'title']) {
    if (typeof node[key] === 'string' && node[key].trim()) {
      return node[key].trim();
    }
  }
  return '';
}

function extractEffortsFromNode(node) {
  const found = new Set();
  for (const key of ['efforts', 'thinkingLevels', 'supportedEfforts']) {
    if (!Array.isArray(node[key])) continue;
    for (const item of normalizeEffortsArray(node[key])) {
      found.add(item);
    }
  }
  return found;
}

function finalizeMergedCatalogMap(byId, builtinCatalog) {
  const builtinEffortsMap = buildBuiltinEffortsMap(builtinCatalog);
  const out = [];
  for (const entry of byId.values()) {
    let efforts;
    if (entry.efforts.size > 0) {
      efforts = VALID_EFFORTS.filter((e) => entry.efforts.has(e));
    } else if (builtinEffortsMap.has(entry.id)) {
      efforts = [...builtinEffortsMap.get(entry.id)];
    } else {
      efforts = [...VALID_EFFORTS];
    }
    out.push({
      id: entry.id,
      label: entry.label,
      efforts
    });
  }
  out.sort((a, b) => (a.id < b.id ? -1 : (a.id > b.id ? 1 : 0)));
  return out.slice(0, MAX_CATALOG_MODELS);
}

function collectNodeIntoCatalogMap(node, byId, isThirdPartyFn) {
  const rawId = extractNodeRawId(node);
  const rawLabel = extractNodeRawLabel(node);
  if (!rawId || !rawLabel) return;
  if (checkThirdParty(rawId, isThirdPartyFn) || checkThirdParty(rawLabel, isThirdPartyFn)) {
    return;
  }
  const parsed = parseBaseIdAndSuffixEffort(rawId);
  if (!parsed || checkThirdParty(parsed.baseId, isThirdPartyFn)) {
    return;
  }
  const baseLabel = cleanBaseLabel(rawLabel);
  if (!baseLabel) return;

  let entry = byId.get(parsed.baseId);
  if (!entry) {
    entry = {
      id: parsed.baseId,
      label: baseLabel,
      efforts: new Set()
    };
    byId.set(parsed.baseId, entry);
  }
  if (parsed.suffixEffort) {
    entry.efforts.add(parsed.suffixEffort);
  }
  for (const eff of extractEffortsFromNode(node)) {
    entry.efforts.add(eff);
  }
}

function normalizeModelList(models, { isThirdPartyFn, builtinCatalog = [] } = {}) {
  if (!Array.isArray(models) || models.length === 0) return [];
  const byId = new Map();
  for (const item of models) {
    if (!isPlainObject(item)) continue;
    if (isExplicitlyUnavailable(item)) continue;
    collectNodeIntoCatalogMap(item, byId, isThirdPartyFn);
  }
  return finalizeMergedCatalogMap(byId, builtinCatalog);
}

function areCatalogModelsEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (left.id !== right.id || left.label !== right.label) return false;
    if (left.efforts.length !== right.efforts.length) return false;
    for (let j = 0; j < left.efforts.length; j += 1) {
      if (left.efforts[j] !== right.efforts[j]) return false;
    }
  }
  return true;
}

/**
 * 读取动态模型目录缓存（带 mtimeMs:size 进程内缓存，异常一律 Fail-Open 返回 null）
 */
export function readModelCatalogCache(opts = {}) {
  const filePath = resolve(getModelCatalogCachePath(opts));
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    memoryCache.delete(filePath);
    return null;
  }

  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_CATALOG_CACHE_BYTES) {
    memoryCache.delete(filePath);
    return null;
  }

  const stamp = `${stat.mtimeMs}:${stat.size}`;
  const cached = memoryCache.get(filePath);
  if (cached && cached.stamp === stamp) {
    return cloneCacheRecord(cached.value);
  }

  let buf;
  try {
    buf = readFileSyncWithRetry(filePath, { encoding: null });
  } catch {
    return null;
  }
  if (!buf || buf.length === 0 || buf.length > MAX_CATALOG_CACHE_BYTES) {
    setMemoryCacheEntry(filePath, { stamp, value: null });
    return null;
  }

  // 显式拒绝 UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    setMemoryCacheEntry(filePath, { stamp, value: null });
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    setMemoryCacheEntry(filePath, { stamp, value: null });
    return null;
  }

  if (!isPlainObject(parsed) || parsed.schemaVersion !== MODEL_CATALOG_CACHE_SCHEMA_VERSION || !Array.isArray(parsed.models)) {
    setMemoryCacheEntry(filePath, { stamp, value: null });
    return null;
  }

  const fetchedAtNum = Number(parsed.fetchedAt);
  const fetchedAt = Number.isFinite(fetchedAtNum) && fetchedAtNum >= 0 ? Math.trunc(fetchedAtNum) : 0;
  const source = typeof parsed.source === 'string' && parsed.source.trim() ? redactCredentialText(parsed.source).trim() : 'ls';
  const normalizedModels = normalizeModelList(parsed.models);

  const record = {
    schemaVersion: MODEL_CATALOG_CACHE_SCHEMA_VERSION,
    fetchedAt,
    source,
    models: normalizedModels
  };
  setMemoryCacheEntry(filePath, { stamp, value: record });
  return cloneCacheRecord(record);
}

/**
 * 从 Language Server / Redux 任意 JSON 响应体中递归提取合规 Gemini 模型目录
 */
export function extractModelCatalogFromJson(rawBody, { isThirdPartyFn, builtinCatalog = [] } = {}) {
  if (!rawBody || typeof rawBody !== 'object') return [];

  const byId = new Map();
  const seen = new Set();

  const visit = (node, depth) => {
    if (!node || typeof node !== 'object') return;
    if (depth > MAX_TRAVERSE_DEPTH) return;
    if (seen.has(node)) return;
    seen.add(node);

    if (Array.isArray(node)) {
      for (const item of node) {
        if (item && typeof item === 'object') {
          visit(item, depth + 1);
        }
      }
      return;
    }

    if (isExplicitlyUnavailable(node)) return;
    collectNodeIntoCatalogMap(node, byId, isThirdPartyFn);

    for (const [key, val] of Object.entries(node)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (val && typeof val === 'object') {
        visit(val, depth + 1);
      }
    }
  };

  visit(rawBody, 0);
  return finalizeMergedCatalogMap(byId, builtinCatalog);
}

/**
 * 校验并按需原子更新模型目录缓存（忽略 fetchedAt 仅在 models 或 source 变化时写盘）
 */
export function maybeUpdateModelCatalog(
  models,
  {
    dataDir,
    appDataDir,
    accountKey = readModelAccount(resolvePluginDataDir({ dataDir, appDataDir })),
    source = 'ls',
    now = Date.now(),
    builtinCatalog = [],
    isThirdPartyFn
  } = {}
) {
  const normalized = normalizeModelList(models, { isThirdPartyFn, builtinCatalog });
  if (normalized.length === 0) {
    return { updated: false, count: 0 };
  }

  const safeSource = typeof source === 'string' && source.trim() ? redactCredentialText(source).trim() : 'ls';
  const existing = readModelCatalogCache({ dataDir, appDataDir, accountKey });
  if (existing && existing.source === safeSource && areCatalogModelsEqual(existing.models, normalized)) {
    return { updated: false, count: normalized.length };
  }

  const safeNow = Number.isFinite(Number(now)) && Number(now) >= 0 ? Math.trunc(Number(now)) : Date.now();
  let boundedModels = normalized;
  let record = {
    schemaVersion: MODEL_CATALOG_CACHE_SCHEMA_VERSION,
    fetchedAt: safeNow,
    source: safeSource,
    models: boundedModels
  };
  let jsonText = JSON.stringify(record, null, 2) + '\n';
  while (Buffer.byteLength(jsonText, 'utf8') > MAX_CATALOG_CACHE_BYTES && boundedModels.length > 0) {
    boundedModels = boundedModels.slice(0, boundedModels.length - 1);
    record = {
      schemaVersion: MODEL_CATALOG_CACHE_SCHEMA_VERSION,
      fetchedAt: safeNow,
      source: safeSource,
      models: boundedModels
    };
    jsonText = JSON.stringify(record, null, 2) + '\n';
  }
  if (boundedModels.length === 0 || Buffer.byteLength(jsonText, 'utf8') > MAX_CATALOG_CACHE_BYTES) {
    return { updated: false, count: 0 };
  }

  const filePath = resolve(getModelCatalogCachePath({ dataDir, appDataDir, accountKey }));
  try {
    atomicWriteFileSync(filePath, jsonText);
    const stat = statSync(filePath);
    if (stat.isFile() && stat.size > 0 && stat.size <= MAX_CATALOG_CACHE_BYTES) {
      setMemoryCacheEntry(filePath, {
        stamp: `${stat.mtimeMs}:${stat.size}`,
        value: cloneCacheRecord(record)
      });
    }
    return { updated: true, count: boundedModels.length };
  } catch {
    return { updated: false, count: 0 };
  }
}
