/**
 * 天工（TianGong）项目级测试分层契约（test-tiers.json）多级探测与安全加载
 * - 探测优先级：.tiangong/policy.json 的 testTiers > .tiangong/test-tiers.json > docs/test-tiers.json
 * - 写入默认路径：docs/test-tiers.json（可随 Git 团队共享，不受 .tiangong/ 忽略与排除规则限制）
 * - 零第三方依赖，全链路 Fail-Open，强制 UTF-8 无 BOM 与凭据防泄露校验
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { parseCheckedJson, requireCredentialFree } from './checked-json.mjs';
import { matchGlob, normalizeSlashes } from './path-glob.mjs';
import { getRepoTiangongPath, REPO_REL } from './repo-tiangong.mjs';
import { requirePlainPath } from './plain-path.mjs';
import { decodeUtf8Text } from './text-file-encoding.mjs';

export const DOCS_TEST_TIERS_REL = 'docs/test-tiers.json';
const MAX_TEST_TIERS_BYTES = 64 * 1024;
const MAX_POLICY_PEEK_BYTES = 64 * 1024;
const DEFAULT_SLOW_CASE_MS = 10_000;
const DEFAULT_T1_MAX_MS = 180_000;
const DEFAULT_MAX_ISOLATED_SCHEMA_PER_FILE = 5;

function isInside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function readCheckedJsonObject(absRoot, filePath, maxBytes = MAX_TEST_TIERS_BYTES) {
  if (!existsSync(filePath)) return { found: false, ok: false, error: '', data: null };
  try {
    if (!isInside(absRoot, filePath)) return { found: true, ok: false, error: '契约路径越出工作区边界', data: null };
    requirePlainPath(filePath);
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > maxBytes) {
      return { found: true, ok: false, error: '契约文件为空或超出 64KB 体积上限', data: null };
    }
    const buf = readFileSync(filePath);
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      return { found: true, ok: false, error: 'test-tiers.json 不能包含 UTF-8 BOM', data: null };
    }
    const text = decodeUtf8Text(buf);
    const parsed = parseCheckedJson(text);
    if (!isPlainObject(parsed)) {
      return { found: true, ok: false, error: 'test-tiers.json 根节点必须为 JSON 对象', data: null };
    }
    requireCredentialFree(parsed, 'test-tiers.json');
    return { found: true, ok: true, error: '', data: parsed };
  } catch (err) {
    return { found: true, ok: false, error: String(err?.message || '契约文件无法解析'), data: null };
  }
}

function normalizeStringList(arr, max = 64) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    if (out.length >= max) break;
    if (typeof item !== 'string') continue;
    const norm = normalizeSlashes(item.trim());
    if (!norm || norm.length > 240 || norm.startsWith('/') || isAbsolute(norm) || /(?:^|\/)\.\.(?:\/|$)/.test(norm)) continue;
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

function normalizePositiveBudget(val, fallback) {
  return Number.isSafeInteger(val) && val > 0 ? val : fallback;
}

function normalizeCommand(val) {
  if (typeof val !== 'string') return '';
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 1000 || /[\x00-\x1f\x7f]/.test(trimmed)) return '';
  return trimmed;
}

function normalizeCommandList(arr, max = 16) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    if (out.length >= max) break;
    const cmd = normalizeCommand(item);
    if (!cmd || seen.has(cmd)) continue;
    seen.add(cmd);
    out.push(cmd);
  }
  return out;
}

function normalizeTierDomains(rawDomains, defaultBudgetMs) {
  if (!Array.isArray(rawDomains)) return [];
  const out = [];
  for (const item of rawDomains.slice(0, 32)) {
    if (!isPlainObject(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim().slice(0, 64) : '';
    const command = normalizeCommand(item.command);
    const paths = normalizeStringList(item.paths, 32);
    if (!id || !command || paths.length === 0) continue;
    out.push({
      id,
      paths,
      command,
      budgetMs: normalizePositiveBudget(item.budgetMs, defaultBudgetMs)
    });
  }
  return out;
}

function normalizeT2Map(rawT2) {
  if (!isPlainObject(rawT2)) return {};
  const out = {};
  for (const [key, spec] of Object.entries(rawT2).slice(0, 16)) {
    const cleanKey = String(key || '').trim().slice(0, 48);
    if (!cleanKey || !isPlainObject(spec)) continue;
    const command = normalizeCommand(spec.command);
    if (!command) continue;
    out[cleanKey] = {
      command,
      paths: normalizeStringList(spec.paths, 32),
      note: typeof spec.note === 'string' ? spec.note.trim().slice(0, 240) : '',
      ...(typeof spec.reusable === 'boolean' ? { reusable: spec.reusable } : {})
    };
  }
  return out;
}

/**
 * 解析项目级测试契约路径：
 * policy.json 的 testTiers（仓库内相对 .json 路径）> .tiangong/test-tiers.json > docs/test-tiers.json
 * forWrite 为 true 且均不存在时返回 docs/test-tiers.json。
 */
export function resolveTestTiersPath(workspaceRoot, { forWrite = false } = {}) {
  const root = String(workspaceRoot || '').trim();
  if (!root) return { path: '', rel: '', exists: false, source: '' };
  const absRoot = resolve(root);

  const policyRes = readCheckedJsonObject(absRoot, getRepoTiangongPath(absRoot, 'policy'), MAX_POLICY_PEEK_BYTES);
  const configured = policyRes.ok && typeof policyRes.data?.testTiers === 'string'
    ? normalizeSlashes(policyRes.data.testTiers.trim())
    : '';
  if (configured && /\.json$/i.test(configured) && !/[\x00-\x1f\x7f]/.test(configured) && !isAbsolute(configured) && !configured.split('/').includes('..')) {
    const abs = join(absRoot, configured);
    if (isInside(absRoot, abs)) {
      return { path: abs, rel: configured, exists: existsSync(abs), source: 'policy' };
    }
  }

  const own = getRepoTiangongPath(absRoot, 'testTiers');
  if (own && existsSync(own)) {
    return { path: own, rel: REPO_REL.testTiers, exists: true, source: 'tiangong' };
  }

  const docsPath = join(absRoot, 'docs', 'test-tiers.json');
  if (existsSync(docsPath)) {
    return { path: docsPath, rel: DOCS_TEST_TIERS_REL, exists: true, source: 'docs' };
  }

  if (forWrite) {
    return { path: docsPath, rel: DOCS_TEST_TIERS_REL, exists: false, source: 'docs' };
  }
  return { path: '', rel: '', exists: false, source: '' };
}

/**
 * 加载并校验项目级测试分层契约。缺省或解析失败时保持 Fail-Open。
 */
export function loadTestTiers(workspaceRoot) {
  const loc = resolveTestTiersPath(workspaceRoot, { forWrite: false });
  if (!loc.exists || !loc.path) {
    return { exists: false, path: '', rel: '', source: '', valid: false, error: '', config: null };
  }
  const absRoot = resolve(String(workspaceRoot));
  const read = readCheckedJsonObject(absRoot, loc.path, MAX_TEST_TIERS_BYTES);
  if (!read.ok) {
    return { exists: true, path: loc.path, rel: loc.rel, source: loc.source, valid: false, error: read.error, config: null };
  }

  const raw = read.data;
  const version = raw.version ?? 1;
  if (version !== 1) {
    return { exists: true, path: loc.path, rel: loc.rel, source: loc.source, valid: false, error: `不支持的 test-tiers.json 版本：${version}`, config: null };
  }

  const rawTiers = isPlainObject(raw.tiers) ? raw.tiers : {};
  const rawT0 = isPlainObject(rawTiers.t0) ? rawTiers.t0 : {};
  const rawT1 = isPlainObject(rawTiers.t1) ? rawTiers.t1 : {};
  const rawT3 = isPlainObject(rawTiers.t3) ? rawTiers.t3 : {};
  const rawHarness = isPlainObject(raw.harness) ? raw.harness : {};
  const rawConstruction = isPlainObject(raw.construction) ? raw.construction : {};
  const rawBudgets = isPlainObject(raw.budgets) ? raw.budgets : {};
  const rawRetirement = isPlainObject(raw.retirement) ? raw.retirement : {};
  const rawRelease = isPlainObject(raw.release) ? raw.release : {};

  const t1BudgetMs = normalizePositiveBudget(rawBudgets.t1MaxMs ?? rawT1.budgetMs, DEFAULT_T1_MAX_MS);
  const config = {
    version: 1,
    tiers: {
      t0: {
        command: normalizeCommand(rawT0.command),
        filterTemplate: normalizeCommand(rawT0.filterTemplate),
        budgetMs: normalizePositiveBudget(rawT0.budgetMs, 30_000),
        domains: normalizeTierDomains(rawT0.domains, 30_000)
      },
      t1: {
        command: normalizeCommand(rawT1.command),
        budgetMs: t1BudgetMs,
        domains: normalizeTierDomains(rawT1.domains, t1BudgetMs)
      },
      t2: normalizeT2Map(rawTiers.t2),
      t3: {
        entryPoints: normalizeCommandList(rawT3.entryPoints, 16),
        note: typeof rawT3.note === 'string' ? rawT3.note.trim().slice(0, 240) : ''
      }
    },
    harness: {
      sharedPool: typeof rawHarness.sharedPool === 'string' ? rawHarness.sharedPool.trim().slice(0, 120) : '',
      isolatedAllowPatterns: normalizeStringList(rawHarness.isolatedAllowPatterns, 32),
      notes: typeof rawHarness.notes === 'string' ? rawHarness.notes.trim().slice(0, 400) : ''
    },
    construction: {
      exemptGlobalSerialPaths: normalizeStringList(rawConstruction.exemptGlobalSerialPaths, 32),
      exemptLargeDataPaths: normalizeStringList(rawConstruction.exemptLargeDataPaths, 32),
      exemptMixedPaths: normalizeStringList(rawConstruction.exemptMixedPaths, 32),
      exemptSkipPaths: normalizeStringList(rawConstruction.exemptSkipPaths, 32),
      exemptIsolatedSchemaPaths: normalizeStringList(rawConstruction.exemptIsolatedSchemaPaths, 32),
      maxIsolatedSchemaPerFile: normalizePositiveBudget(rawConstruction.maxIsolatedSchemaPerFile, DEFAULT_MAX_ISOLATED_SCHEMA_PER_FILE)
    },
    budgets: {
      slowCaseMs: normalizePositiveBudget(rawBudgets.slowCaseMs, DEFAULT_SLOW_CASE_MS),
      t1MaxMs: t1BudgetMs
    },
    retirement: {
      archiveTag: typeof rawRetirement.archiveTag === 'string' ? rawRetirement.archiveTag.trim().slice(0, 120) : ''
    },
    release: {
      verifyCommand: normalizeCommand(rawRelease.verifyCommand),
      metadataFiles: normalizeStringList(rawRelease.metadataFiles, 32),
      maxLocalDeltaFiles: Number.isSafeInteger(rawRelease.maxLocalDeltaFiles) && rawRelease.maxLocalDeltaFiles >= 0
        ? rawRelease.maxLocalDeltaFiles
        : 3
    }
  };

  const hasAnyCommand = Boolean(
    config.tiers.t0.command ||
    config.tiers.t0.filterTemplate ||
    config.tiers.t0.domains.length ||
    config.tiers.t1.command ||
    config.tiers.t1.domains.length ||
    Object.keys(config.tiers.t2).length ||
    config.tiers.t3.entryPoints.length ||
    config.tiers.t3.note
  );
  if (!hasAnyCommand && !config.harness.sharedPool) {
    return { exists: true, path: loc.path, rel: loc.rel, source: loc.source, valid: false, error: 'test-tiers.json 至少需声明 tiers 命令或 harness 复用底座', config: null };
  }

  return { exists: true, path: loc.path, rel: loc.rel, source: loc.source, valid: true, error: '', config };
}

/**
 * 根据变更路径列表匹配项目契约中受影响的 T0/T1 域与 T2 专项。
 */
export function matchTestTiersForPaths(config, relPaths = []) {
  if (!config || !isPlainObject(config.tiers)) {
    return { t0Domains: [], t1Domains: [], t2Triggered: [] };
  }
  const normalized = (Array.isArray(relPaths) ? relPaths : [])
    .map((p) => normalizeSlashes(String(p || '').trim()))
    .filter(Boolean);

  const hitsAny = (globs) => {
    if (!normalized.length || !Array.isArray(globs) || !globs.length) return false;
    return normalized.some((file) => globs.some((g) => matchGlob(g, file)));
  };

  const t0Domains = (config.tiers.t0?.domains || []).filter((d) => hitsAny(d.paths));
  const t1Domains = (config.tiers.t1?.domains || []).filter((d) => hitsAny(d.paths));
  const t2Triggered = Object.entries(config.tiers.t2 || {})
    .filter(([, spec]) => hitsAny(spec.paths))
    .map(([name, spec]) => ({ name, command: spec.command, note: spec.note }));

  return { t0Domains, t1Domains, t2Triggered };
}
