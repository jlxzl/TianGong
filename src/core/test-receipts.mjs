/**
 * 天工（TianGong）跨项目工作区测试回执账本与增量四态判定引擎
 * - 零第三方依赖、零 node:sqlite 依赖，全链路存储 Fail-Open、复用判定 Fail-Closed
 * - 面向所有语言与仓库（.NET / Node / TypeScript / Python / Go / Rust 等），不依赖 Swarm 蓝图
 * - 数据持久化于插件 dataDir/test-receipts/<workspaceHash>.json，不污染业务仓库
 *
 * 四态判定口径（相对最近一次同范围有效全量/T1 通过回执）：
 * - A (exact)：当前工作树与通过回执字节级完全一致（含仅执行 git commit 未改代码）-> 零重跑直接复用
 * - B (metadata_only)：仅文档/CHANGELOG 与纯版本号元数据变更（结构校验依赖/脚本/业务零改动）-> 仅构建 + 快速冒烟 + 产物校验
 * - C (narrow_delta)：仅少量非核心隔离文件变动（默认 <=3）-> 建议改跑受影响增量测试替代全量
 * - D (invalidated)：实质核心/依赖/配置/大面积变更，或回执过期/不存在 -> 放行正常重跑
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { basename, extname, isAbsolute, join, resolve } from 'node:path';
import { atomicWriteFileSync, withFileLockSync } from './atomic-fs.mjs';
import { captureBlueprintSnapshot } from './blueprint-snapshot.mjs';
import { matchGlob, normalizeSlashes } from './path-glob.mjs';
import { requirePlainPath } from './plain-path.mjs';
import { redactCredentialText } from './privacy-redact.mjs';
import { parseTestReport } from './test-results.mjs';
import { assertManagedFile } from './tiangong-home.mjs';
import { workspaceHash } from './workspace-key.mjs';

export const DEFAULT_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_LOCAL_DELTA_FILES = 3;
export const MAX_PENDING_RUNS = 12;
export const MAX_SEALED_RECEIPTS = 16;
const PENDING_STALE_MS = 60 * 60 * 1000;
const RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CONTENT_HASH_FILES = 200;
const MAX_SINGLE_FILE_BYTES = 256 * 1024;
const MAX_CROSS_COMMIT_DIFF_FILES = 80;
const MAX_CANDIDATE_FILES = 100;
const GIT_DIFF_TIMEOUT_MS = 2000;

const DOC_EXT_RE = /\.(?:md|mdx|rst|adoc)$/i;
const DOC_BASENAME_RE = /^(?:changelog|readme|license|licence|notice|authors|contributing|code_of_conduct|security)(?:\.[a-z0-9]+)?$|^\.(?:gitignore|gitattributes|editorconfig|dockerignore|npmignore)$/i;
const JSON_MANIFEST_RE = /^(?:package|plugin|manifest|jsr|composer)\.json$/i;
const XML_MANIFEST_RE = /(?:\.csproj|\.fsproj|\.vbproj|\.props)$/i;
const TOML_MANIFEST_RE = /^(?:pyproject|cargo)\.toml$/i;
const SEMVER_LITERAL_RE = /^\d+\.\d+(?:\.\d+){0,2}(?:[-+][0-9A-Za-z.-]+)?$/;
const VERSION_CONST_SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?|cs|py)$/i;
const VERSION_CONST_LINE_RE = /^(\s*(?:export\s+)?(?:(?:public|internal|private|protected)\s+)?(?:static\s+)?(?:const|let|var|readonly(?:\s+string)?)\s+(?:DEFAULT_)?(?:FALLBACK|APP|PACKAGE|PLUGIN|RELEASE|CLI|PRODUCT)_VERSION\s*(?::\s*string\s*)?=\s*['"])\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?(['"];?\s*)$/;
const XML_VERSION_TAG_RE = /<((?:Package|Assembly|File|Informational)?Version)>(\d+\.\d+(?:\.\d+){0,2}(?:[-+][0-9A-Za-z.-]+)?)<\/\1>/g;
const TOML_VERSION_LINE_RE = /^(\s*version\s*=\s*["'])\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?(["']\s*)$/gm;

const GLOBAL_OR_SHARED_PATH_RE = /(?:^|\/)(?:package(?:-lock)?\.json|(?:pnpm-lock|pnpm-workspace)\.yaml|yarn\.lock|bun\.lockb?|cargo\.lock|poetry\.lock|uv\.lock|composer\.lock|packages\.lock\.json|go\.mod|go\.sum|gemfile(?:\.lock)?|setup\.(?:py|cfg)|requirements[^/]*\.txt|constraints[^/]*\.txt|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|pom\.xml|global\.json|nuget\.config|directory\.[^/]+\.(?:props|targets)|[^/]+\.(?:slnx?|csproj|fsproj|vbproj|props|targets|runsettings)|(?:tsconfig|jsconfig|appsettings)(?:\.[^/]*)?\.json|[^/]+\.config\.[^/]+|dockerfile|makefile|justfile|cmakelists\.txt|scripts\/(?:test[^/]*|build[^/]*|release[^/]*)\.[^/]+|test\/helpers\/isolate-tiangong-home\.mjs|\.github\/.*|rules\/.*|skills\/[^/]+\/SKILL\.md|(?:tests?|__fixtures__)\/fixtures\/.*)$/i;

const NON_REUSABLE_LIVE_RE = /\b(?:playwright|cypress|puppeteer|selenium|webdriver|wdio|k6|locust|artillery|newman|hurl|real[-_]?stack|live[-_]?e2e|smoke[-_]?live|acceptance)\b|Category\s*=\s*RealStack|\be2e\b/i;
const BUILD_STAGE_RE = /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build(?::\S+)?|dotnet\s+build|cargo\s+build|go\s+build|tsc\b|vite\s+build)\b/i;

function sha256Text(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function normalizeCommandSpaces(cmd) {
  return String(cmd || '').trim().replace(/\s+/g, ' ');
}

function splitCommandStages(command) {
  const text = String(command || '');
  const stages = [];
  let cur = '';
  let quote = '';
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote === '"') {
      cur += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    const next = text[i + 1];
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (cur.trim()) stages.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      if (cur.trim()) stages.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) stages.push(cur.trim());
  return stages;
}

function stripLeadingEnvAndDir(stage) {
  let s = normalizeCommandSpaces(stage);
  for (let i = 0; i < 6; i += 1) {
    const prev = s;
    s = s.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)+/, '');
    s = s.replace(/^\$env:[A-Za-z_][A-Za-z0-9_]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s;]+)\s*/i, '');
    s = s.replace(/^(?:cross-env|env)\s+(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)+/i, '');
    if (s === prev) break;
  }
  return s.trim();
}

function isNonReusableLiveCommand(cmd, key = '') {
  // 排除显式过滤掉实时/E2E 专项的参数（如 Category!=RealStack、--testPathIgnorePatterns=e2e、--exclude e2e）
  const strippedExcludes = String(cmd || '')
    .replace(/Category\s*!=\s*[^"'\s&|;),]+/gi, '')
    .replace(/--(?:testPathIgnorePatterns|exclude|ignore)(?:=|\s+)(?:"[^"]*"|'[^']*'|[^\s]+)/gi, '');
  const combined = `${key} ${strippedExcludes}`;
  return NON_REUSABLE_LIVE_RE.test(combined);
}

function hasUnquotedSinglePipe(stage) {
  let quote = '';
  let escaped = false;
  for (let i = 0; i < stage.length; i += 1) {
    const ch = stage[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && quote === '"') { escaped = true; continue; }
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '|') {
      if (stage[i + 1] === '|') { i += 1; continue; }
      return true;
    }
  }
  return false;
}

function hasFilterExclusion(cmd) {
  return /(?:^|\s)(?:--filter|--testcasefilter|--test-shard|--test-skip-pattern|--test-name-pattern|--shard|--exclude|--ignore|--deselect|--testPathIgnorePatterns|--lib|--bins|--doc|-short|-k|-m|-t|-run)(?:=|\s|$)/i.test(cmd);
}

function isFullSuiteKey(key, cmd) {
  const k = String(key || '').toLowerCase();
  if (k === 'fullsuite' || k === 'full' || k === 'all' || k === 'regression') return true;
  const clean = stripLeadingEnvAndDir(cmd);
  return /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test$/i.test(clean);
}

function matchContractStage(cleanStage, testTiersConfig) {
  const tiers = testTiersConfig?.tiers;
  if (!tiers || typeof tiers !== 'object') return null;

  const matchesLiteralOrChain = (configuredCmd) => {
    const normCfg = normalizeCommandSpaces(configuredCmd);
    if (!normCfg) return false;
    const cfgStages = splitCommandStages(normCfg).map(stripLeadingEnvAndDir).filter(Boolean);
    if (cleanStage === stripLeadingEnvAndDir(normCfg)) return true;
    return cfgStages.some((st) => st && !BUILD_STAGE_RE.test(st) && st === cleanStage);
  };

  for (const entry of tiers.t3?.entryPoints || []) {
    if (matchesLiteralOrChain(entry)) {
      return { isTest: true, tier: 't3', scope: 'live', reusable: false, label: 't3' };
    }
  }

  const matchedT2Keys = [];
  let firstFullSpec = null;
  let firstT2Spec = null;
  for (const [key, spec] of Object.entries(tiers.t2 || {})) {
    if (!spec?.command) continue;
    if (matchesLiteralOrChain(spec.command)) {
      matchedT2Keys.push(key);
      if (isFullSuiteKey(key, spec.command)) {
        firstFullSpec ??= { key, spec };
      } else {
        firstT2Spec ??= { key, spec };
      }
    }
  }
  if (matchedT2Keys.length > 0) {
    const chosen = firstFullSpec || firstT2Spec;
    const full = Boolean(firstFullSpec);
    const reusable = chosen.spec.reusable !== false && !isNonReusableLiveCommand(cleanStage, chosen.key);
    return {
      isTest: true,
      tier: full ? 'full' : 't2',
      scope: full ? 'full' : chosen.key,
      scopes: matchedT2Keys,
      reusable,
      label: chosen.key
    };
  }

  for (const dom of tiers.t1?.domains || []) {
    if (dom?.command && matchesLiteralOrChain(dom.command)) {
      return {
        isTest: true,
        tier: 't1',
        scope: dom.id || 't1',
        reusable: !isNonReusableLiveCommand(cleanStage, dom.id),
        label: dom.id || 't1'
      };
    }
  }
  if (tiers.t1?.command && matchesLiteralOrChain(tiers.t1.command)) {
    return {
      isTest: true,
      tier: 't1',
      scope: 't1',
      reusable: !isNonReusableLiveCommand(cleanStage),
      label: 't1'
    };
  }

  for (const dom of tiers.t0?.domains || []) {
    if (dom?.command && matchesLiteralOrChain(dom.command)) {
      return {
        isTest: true,
        tier: 't0',
        scope: dom.id || 't0',
        reusable: !isNonReusableLiveCommand(cleanStage, dom.id),
        label: dom.id || 't0'
      };
    }
  }
  if (tiers.t0?.command && matchesLiteralOrChain(tiers.t0.command)) {
    return {
      isTest: true,
      tier: 't0',
      scope: 't0',
      reusable: !isNonReusableLiveCommand(cleanStage),
      label: 't0'
    };
  }
  if (tiers.t0?.filterTemplate) {
    const prefix = stripLeadingEnvAndDir(tiers.t0.filterTemplate.split('{')[0] || '');
    if (prefix.length >= 8 && cleanStage.startsWith(prefix)) {
      return {
        isTest: true,
        tier: 't0',
        scope: 't0-filter',
        reusable: !isNonReusableLiveCommand(cleanStage),
        label: 't0'
      };
    }
  }
  return null;
}

function classifyGenericTestStage(cleanStage) {
  if (!cleanStage || BUILD_STAGE_RE.test(cleanStage)) return null;

  // 忽略非测试的查文件/搜索/打印命令
  if (/^(?:git|gh|ls|dir|cat|type|echo|rg|grep|find|select-string|get-content|node\s+-e)\b/i.test(cleanStage)) {
    return null;
  }

  // 1) npm / pnpm / yarn / bun test*
  const pkgTest = /^(?:npm|pnpm|yarn|bun)\s+((?:(?:--dir|--prefix|-C|--filter)\s+(?:"[^"]*"|'[^']*'|[^\s]+)\s+)*)(?:run\s+)?(test(?::[A-Za-z0-9_.-]+)?)(?:\s+(.*))?$/i.exec(cleanStage);
  if (pkgTest) {
    const scopeFlags = (pkgTest[1] || '').trim();
    const scriptName = pkgTest[2].toLowerCase();
    const rest = (pkgTest[3] || '').trim();
    if (isNonReusableLiveCommand(cleanStage, scriptName)) {
      return { isTest: true, tier: 't3', scope: 'live', reusable: false, label: scriptName };
    }
    if (scriptName === 'test') {
      const hasNarrowArg = hasFilterExclusion(rest) || /(?:^|\s)(?:--list|test\/|tests\/|__tests__\/|[^\s]+\.(?:test|spec)\.[cm]?[jt]sx?)/i.test(rest);
      if (/(?:^|\s)--list\b/i.test(rest)) return null;
      if (hasNarrowArg) {
        return { isTest: true, tier: 't0', scope: 'targeted', reusable: true, label: 'targeted' };
      }
      if (scopeFlags) {
        return { isTest: true, tier: 't1', scope: normalizeCommandSpaces(cleanStage), reusable: true, label: 'scoped-test' };
      }
      return { isTest: true, tier: 'full', scope: 'full', reusable: true, label: 'full' };
    }
    if (/^test:(?:t2|bench|benchmark|stress|migration|replay|large|load|perf)$/i.test(scriptName)) {
      return { isTest: true, tier: 't2', scope: scriptName, reusable: true, label: scriptName };
    }
    if (/^test:(?:full|all|ci|regression)$/i.test(scriptName)) {
      return { isTest: true, tier: 'full', scope: 'full', reusable: true, label: scriptName };
    }
    if (/^test:(?:first|quick|related|unit|fast|smoke)$/i.test(scriptName)) {
      if (/(?:^|\s)--list\b/i.test(rest)) return null;
      return { isTest: true, tier: 't0', scope: scriptName, reusable: true, label: scriptName };
    }
    if (/^test:/.test(scriptName)) {
      return { isTest: true, tier: 't1', scope: scriptName, reusable: true, label: scriptName };
    }
  }

  // 2) dotnet test
  if (/^dotnet\s+test\b/i.test(cleanStage)) {
    if (isNonReusableLiveCommand(cleanStage)) {
      return { isTest: true, tier: 't3', scope: 'live', reusable: false, label: 'dotnet-live' };
    }
    if (/Category\s*=\s*(?:Benchmark|Migration|MigrationDrill|LargeData|Stress|Slow|Heavy)/i.test(cleanStage)) {
      return { isTest: true, tier: 't2', scope: 'dotnet-t2', reusable: true, label: 'dotnet-t2' };
    }
    const filtered = /(?:--filter|--testcasefilter)\b/i.test(cleanStage);
    const hasNarrowClass = /FullyQualifiedName~|Name~|ClassName=/i.test(cleanStage);
    const targetsSln = /\.(?:sln|slnx)(?:["'\s]|$)/i.test(cleanStage);
    const targetsCsproj = /\.csproj(?:["'\s]|$)/i.test(cleanStage);
    if (!filtered && (targetsSln || !targetsCsproj)) {
      return { isTest: true, tier: 'full', scope: 'full', reusable: true, label: 'dotnet-full' };
    }
    if (hasNarrowClass) {
      return { isTest: true, tier: 't0', scope: 'dotnet-filtered', reusable: true, label: 'dotnet-t0' };
    }
    return { isTest: true, tier: 't1', scope: 'dotnet-t1', reusable: true, label: 'dotnet-t1' };
  }

  // 3) node --test
  if (/^node\s+(?:[^\s]+\s+)*--test\b/i.test(cleanStage)) {
    if (isNonReusableLiveCommand(cleanStage)) {
      return { isTest: true, tier: 't3', scope: 'live', reusable: false, label: 'node-live' };
    }
    const afterTest = cleanStage.replace(/^node\s+(?:[^\s]+\s+)*--test\b/i, '').trim();
    const hasSpecificFile = hasFilterExclusion(cleanStage) || /(?:^|\s)[^\s-][^\s]*\.(?:test|spec)\.[cm]?[jt]s\b/i.test(afterTest);
    return {
      isTest: true,
      tier: hasSpecificFile ? 't0' : 'full',
      scope: hasSpecificFile ? 'node-targeted' : 'full',
      reusable: true,
      label: hasSpecificFile ? 'node-t0' : 'node-full'
    };
  }

  // 4) pytest
  if (/^(?:(?:python3?|py)\s+-m\s+)?pytest\b/i.test(cleanStage)) {
    if (isNonReusableLiveCommand(cleanStage)) {
      return { isTest: true, tier: 't3', scope: 'live', reusable: false, label: 'pytest-live' };
    }
    const rest = cleanStage.replace(/^(?:(?:python3?|py)\s+-m\s+)?pytest\b/i, '').trim();
    const narrowed = hasFilterExclusion(cleanStage) || /(?:^|\s)[^\s-][^\s]*\.py(?:::\S+)?/i.test(rest);
    return {
      isTest: true,
      tier: narrowed ? 't0' : 'full',
      scope: narrowed ? 'pytest-targeted' : 'full',
      reusable: true,
      label: narrowed ? 'pytest-t0' : 'pytest-full'
    };
  }

  // 5) vitest / jest
  if (/^(?:(?:npx|pnpm\s+exec|pnpm|yarn|bunx)\s+)?(?:vitest\s+run|jest)\b/i.test(cleanStage)) {
    if (isNonReusableLiveCommand(cleanStage)) {
      return { isTest: true, tier: 't3', scope: 'live', reusable: false, label: 'js-live' };
    }
    const rest = cleanStage.replace(/^(?:(?:npx|pnpm\s+exec|pnpm|yarn|bunx)\s+)?(?:vitest\s+run|jest)\b/i, '').trim();
    const narrowed = hasFilterExclusion(cleanStage) || /(?:^|\s)[^\s-][^\s]*\.(?:test|spec)\.[cm]?[jt]sx?/i.test(rest);
    return {
      isTest: true,
      tier: narrowed ? 't0' : 'full',
      scope: narrowed ? 'js-targeted' : 'full',
      reusable: true,
      label: narrowed ? 'js-t0' : 'js-full'
    };
  }

  // 6) go test
  if (/^go\s+test\b/i.test(cleanStage)) {
    if (isNonReusableLiveCommand(cleanStage)) {
      return { isTest: true, tier: 't3', scope: 'live', reusable: false, label: 'go-live' };
    }
    const isAll = /(?:^|\s)\.\/\.\.\.(?:\s|$)/.test(cleanStage) && !hasFilterExclusion(cleanStage);
    return {
      isTest: true,
      tier: isAll ? 'full' : 't0',
      scope: isAll ? 'full' : 'go-targeted',
      reusable: true,
      label: isAll ? 'go-full' : 'go-t0'
    };
  }

  // 7) cargo test
  if (/^cargo\s+test\b/i.test(cleanStage)) {
    if (isNonReusableLiveCommand(cleanStage)) {
      return { isTest: true, tier: 't3', scope: 'live', reusable: false, label: 'cargo-live' };
    }
    const rest = cleanStage.replace(/^cargo\s+test\b/i, '').trim();
    const narrowed = hasFilterExclusion(cleanStage) || /(?:^|\s)(?:-p\b|--package\b|--test\b|[^\s-][^\s]*)/i.test(rest.replace(/--(?:release|all-targets|workspace|nocapture|quiet|verbose)\b/gi, '').trim());
    return {
      isTest: true,
      tier: narrowed ? 't0' : 'full',
      scope: narrowed ? 'cargo-targeted' : 'full',
      reusable: true,
      label: narrowed ? 'cargo-t0' : 'cargo-full'
    };
  }

  return null;
}

const TIER_WEIGHT = { t0: 1, t1: 2, t2: 3, full: 4, t3: 5 };

/**
 * 识别 shell 命令是否包含测试执行，并返回层级、复用资格与标准化命令。
 */
export function classifyTestCommand(command, testTiersConfig = null) {
  const raw = String(command || '').trim();
  if (!raw) return { isTest: false, tier: '', scope: '', reusable: false, stageCommand: '', normalizedCommand: '', chainedWithBuild: false, label: '' };

  const stages = splitCommandStages(raw);
  let chainedWithBuild = false;
  let best = null;

  for (const stage of stages) {
    const clean = stripLeadingEnvAndDir(stage);
    if (!clean) continue;
    if (BUILD_STAGE_RE.test(clean)) {
      chainedWithBuild = true;
      continue;
    }
    const hit = matchContractStage(clean, testTiersConfig) || classifyGenericTestStage(clean);
    if (!hit) continue;
    // 带单竖线管道的测试命令可能吞掉非零退出码或滤除 FAIL 行，严格降为不可复用（Fail-Closed）
    const piped = hasUnquotedSinglePipe(clean);
    const effectiveReusable = piped ? false : hit.reusable;
    if (!best || (TIER_WEIGHT[hit.tier] || 0) >= (TIER_WEIGHT[best.tier] || 0)) {
      best = {
        ...hit,
        reusable: effectiveReusable,
        stageCommand: clean,
        normalizedCommand: normalizeCommandSpaces(clean),
        hasFilterExclusion: hasFilterExclusion(clean)
      };
    }
  }

  if (!best) {
    return { isTest: false, tier: '', scope: '', reusable: false, stageCommand: '', normalizedCommand: '', chainedWithBuild, label: '' };
  }
  return { ...best, chainedWithBuild };
}

function canonicalizeJson(value) {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      out[k] = canonicalizeJson(value[k]);
    }
    return out;
  }
  return value;
}

export function isPureDocPath(relPath) {
  const norm = normalizeSlashes(String(relPath || '').trim());
  if (!norm) return false;
  if (GLOBAL_OR_SHARED_PATH_RE.test(norm)) return false;
  const base = basename(norm);
  return DOC_EXT_RE.test(norm) || DOC_BASENAME_RE.test(base);
}

/**
 * 剥离结构化版本号字面量后生成规范化内容哈希（用于严格判定是否「仅改版本号」）。
 * 任何非版本号字段变动、非纯版本号表达式或语法损坏都会产生不同哈希或返回 kind='none'（Fail-Closed）。
 */
export function normalizeVersionStrippedContent(relPath, text) {
  const norm = normalizeSlashes(String(relPath || '').trim());
  if (!norm || typeof text !== 'string') return { kind: 'none', strippedHash: '' };
  const base = basename(norm);

  if (JSON_MANIFEST_RE.test(base)) {
    try {
      const parsed = JSON.parse(text);
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        Array.isArray(parsed) ||
        typeof parsed.version !== 'string' ||
        !SEMVER_LITERAL_RE.test(parsed.version.trim())
      ) {
        return { kind: 'none', strippedHash: '' };
      }
      const cloned = { ...parsed, version: '__TG_VERSION__' };
      return { kind: 'manifest', strippedHash: sha256Text(JSON.stringify(canonicalizeJson(cloned))) };
    } catch {
      return { kind: 'none', strippedHash: '' };
    }
  }

  if (XML_MANIFEST_RE.test(base)) {
    let matched = false;
    const stripped = text.replace(XML_VERSION_TAG_RE, (_, tag) => {
      matched = true;
      return `<${tag}>__TG_VERSION__</${tag}>`;
    });
    if (!matched) return { kind: 'none', strippedHash: '' };
    return { kind: 'manifest', strippedHash: sha256Text(stripped.replace(/\r\n/g, '\n')) };
  }

  if (TOML_MANIFEST_RE.test(base)) {
    let matched = false;
    const stripped = text.replace(/\r\n/g, '\n').replace(TOML_VERSION_LINE_RE, (_, pre, suf) => {
      matched = true;
      return `${pre}__TG_VERSION__${suf}`;
    });
    if (!matched) return { kind: 'none', strippedHash: '' };
    return { kind: 'manifest', strippedHash: sha256Text(stripped) };
  }

  if (VERSION_CONST_SOURCE_EXT_RE.test(extname(base))) {
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    let matched = false;
    const out = lines.map((line) => {
      const next = line.replace(VERSION_CONST_LINE_RE, (_, pre, suf) => {
        matched = true;
        return `${pre}__TG_VERSION__${suf}`;
      });
      return next;
    });
    if (!matched) return { kind: 'none', strippedHash: '' };
    return { kind: 'version-const', strippedHash: sha256Text(out.join('\n')) };
  }

  return { kind: 'none', strippedHash: '' };
}

function readPlainFileLimited(absPath, maxBytes = MAX_SINGLE_FILE_BYTES) {
  if (!existsSync(absPath)) return { exists: false, buf: null, tooLarge: false, error: false };
  try {
    const st = requirePlainPath(absPath);
    if (!st.isFile()) return { exists: true, buf: null, tooLarge: false, error: true };
    if (st.size > maxBytes) return { exists: true, buf: null, tooLarge: true, error: false };
    return { exists: true, buf: readFileSync(absPath), tooLarge: false, error: false };
  } catch {
    return { exists: true, buf: null, tooLarge: false, error: true };
  }
}

function cleanGitEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!/^GIT_/i.test(k)) env[k] = v;
  }
  return env;
}

function readGitBlob(workspaceRoot, rev, relPath) {
  try {
    const buf = execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', workspaceRoot, 'show', `${rev}:${relPath}`], {
      timeout: GIT_DIFF_TIMEOUT_MS,
      maxBuffer: MAX_SINGLE_FILE_BYTES + 64 * 1024,
      env: cleanGitEnv(),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { exists: true, buf, error: false };
  } catch (err) {
    const stderr = Buffer.isBuffer(err?.stderr) ? err.stderr.toString('utf8') : String(err?.stderr || '');
    // 仅明确属于「该提交中不存在此路径」才视为不存在；ENOBUFS/超时/其他异常一律返回 error: true 以 Fail-Closed
    if (err?.status === 128 && /(?:does not exist|exists on disk, but not in|not in|path .+ not found)/i.test(stderr)) {
      return { exists: false, buf: null, error: false };
    }
    return { exists: true, buf: null, error: true };
  }
}

function gitWorkingDirtySet(workspaceRoot) {
  try {
    const out = execFileSync('git', [
      '--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', workspaceRoot,
      'status', '--porcelain=v2', '-z', '--untracked-files=all'
    ], {
      timeout: GIT_DIFF_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
      env: cleanGitEnv(),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const dirty = new Set();
    const parts = out.split('\0');
    for (let i = 0; i < parts.length; i += 1) {
      const entry = parts[i];
      if (!entry) continue;
      if (entry.startsWith('1 ')) {
        const file = entry.split(' ').slice(8).join(' ');
        if (file) dirty.add(normalizeSlashes(file));
      } else if (entry.startsWith('2 ')) {
        const file = entry.split(' ').slice(9).join(' ');
        if (file) dirty.add(normalizeSlashes(file));
        const origFile = parts[i + 1];
        if (origFile) dirty.add(normalizeSlashes(origFile));
        i += 1;
      } else if (entry.startsWith('u ')) {
        const file = entry.split(' ').slice(10).join(' ');
        if (file) dirty.add(normalizeSlashes(file));
      } else if (entry.startsWith('? ')) {
        const file = entry.slice(2);
        if (file) dirty.add(normalizeSlashes(file));
      }
    }
    return { ok: true, dirty };
  } catch {
    return { ok: false, dirty: new Set() };
  }
}

function gitDiffMetaBetween(workspaceRoot, fromHead, toHead) {
  try {
    const out = execFileSync('git', [
      '--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', workspaceRoot,
      'diff', '--raw', '-z', '--no-renames', '--no-ext-diff', '--no-textconv',
      fromHead, toHead
    ], {
      timeout: GIT_DIFF_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      encoding: 'utf8',
      env: cleanGitEnv(),
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const tokens = out.split('\0');
    const files = [];
    const modeChanged = new Set();
    const blobChanged = new Set();
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const meta = tokens[i];
      const file = normalizeSlashes(String(tokens[i + 1] || '').trim());
      if (!meta || !file) continue;
      files.push(file);
      const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) /.exec(meta);
      if (m) {
        if (m[1] !== '000000' && m[2] !== '000000' && m[1] !== m[2]) {
          modeChanged.add(file);
        }
        if (m[3] !== m[4]) {
          blobChanged.add(file);
        }
      }
    }
    return { ok: true, files, modeChanged, blobChanged };
  } catch {
    return { ok: false, files: [], modeChanged: new Set(), blobChanged: new Set() };
  }
}

/**
 * 采集用于测试回执封存的工作区快照（含脏文件字节哈希与剥离版本号后的语义哈希）。
 */
export function captureTestReceiptSnapshot(workspaceRoot) {
  const root = String(workspaceRoot || '').trim();
  if (!root || !isAbsolute(root)) return { ok: false, reason: '无效的工作区绝对路径' };
  const snap = captureBlueprintSnapshot(root);
  if (!snap.ok) return { ok: false, reason: snap.reason || '无法采集工作树快照' };

  const deletedSet = new Set(snap.deletedFiles || []);
  const contentHashes = {};
  const strippedHashes = {};
  let contentHashesComplete = true;

  if ((snap.files || []).length > MAX_CONTENT_HASH_FILES) {
    contentHashesComplete = false;
  } else {
    for (const rel of snap.files || []) {
      if (deletedSet.has(rel)) {
        contentHashes[rel] = null;
        continue;
      }
      const read = readPlainFileLimited(join(root, rel));
      if (!read.exists || read.tooLarge || !read.buf) {
        contentHashesComplete = false;
        continue;
      }
      contentHashes[rel] = sha256Buffer(read.buf);
      if (!isPureDocPath(rel)) {
        const stripped = normalizeVersionStrippedContent(rel, read.buf.toString('utf8'));
        if (stripped.kind !== 'none') {
          strippedHashes[rel] = stripped;
        }
      }
    }
  }

  return {
    ok: true,
    head: snap.head,
    digest: snap.digest,
    files: [...(snap.files || [])],
    deletedFiles: [...(snap.deletedFiles || [])],
    versions: { ...(snap.versions || {}) },
    contentHashes,
    strippedHashes,
    contentHashesComplete
  };
}

function isGlobalOrCoreChange(relPath, testTiersConfig) {
  const norm = normalizeSlashes(relPath);
  if (GLOBAL_OR_SHARED_PATH_RE.test(norm)) return true;
  const base = basename(norm);
  if (JSON_MANIFEST_RE.test(base) || XML_MANIFEST_RE.test(base) || TOML_MANIFEST_RE.test(base)) return true;
  // 若项目契约声明了非 fullSuite 的 T2 专项路径（如迁移/回放/大数据），命中也视为需重测的专项变动
  const t2Map = testTiersConfig?.tiers?.t2 || {};
  for (const [key, spec] of Object.entries(t2Map)) {
    if (isFullSuiteKey(key, spec?.command || '')) continue;
    if (Array.isArray(spec?.paths) && spec.paths.some((g) => matchGlob(g, norm))) {
      return true;
    }
  }
  return false;
}

/**
 * 对比当前工作树与历史已通过测试回执，输出确定性四态判定（A/B/C/D）。
 */
export function evaluateReceiptDelta(workspaceRoot, receipt, options = {}) {
  const now = options.now ?? Date.now();
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : DEFAULT_RECEIPT_TTL_MS;
  const maxLocalDeltaFiles = Number.isSafeInteger(options.maxLocalDeltaFiles) && options.maxLocalDeltaFiles >= 0
    ? options.maxLocalDeltaFiles
    : DEFAULT_MAX_LOCAL_DELTA_FILES;
  const testTiersConfig = options.testTiersConfig || null;

  const failD = (reason, extra = {}) => ({
    ok: true,
    state: 'D',
    reason,
    receipt,
    ageMs: receipt?.sealedAt ? Math.max(0, now - receipt.sealedAt) : null,
    changedPaths: [],
    docs: [],
    versionMeta: [],
    localCode: [],
    globalOrShared: [],
    currentDigest: '',
    ...extra
  });

  if (!receipt || !receipt.snapshot || receipt.reusable === false) {
    return failD('无可用通过回执');
  }
  const tests = receipt.tests;
  if (!tests || tests.ok !== true || !(tests.total > 0) || tests.failed > 0 || tests.skipped > 0 || tests.cancelled > 0 || tests.pending > 0) {
    return failD('历史回执未达到零失败零跳过标准');
  }
  const ageMs = Math.max(0, now - Number(receipt.sealedAt || 0));
  if (ageMs > ttlMs) {
    return failD(`上次通过回执已超过有效期（${Math.round(ageMs / 60000)} 分钟）`, { ageMs });
  }

  const root = resolve(String(workspaceRoot || ''));
  const current = options.currentSnapshot || captureBlueprintSnapshot(root);
  if (!current?.ok) {
    return failD('无法取得当前稳定工作树快照，按保守策略重跑');
  }

  const snap = receipt.snapshot;
  const receiptVersions = snap.versions || {};
  const receiptDeleted = new Set(snap.deletedFiles || []);
  const currentVersions = current.versions || {};
  const currentDeleted = new Set(current.deletedFiles || []);

  const changedPaths = [];
  const beforeTexts = new Map();
  const afterTexts = new Map();
  const deletedOrAdded = new Set();
  const modeChangedSet = new Set();

  if (current.head === snap.head) {
    const receiptDirtySet = new Set(snap.files || []);
    const union = new Set([
      ...Object.keys(receiptVersions),
      ...Object.keys(currentVersions),
      ...receiptDeleted,
      ...currentDeleted
    ]);
    for (const p of union) {
      const sameVer = receiptVersions[p] === currentVersions[p];
      const sameDel = receiptDeleted.has(p) === currentDeleted.has(p);
      if (sameVer && sameDel) continue;
      changedPaths.push(p);
      const existsNow = !currentDeleted.has(p) && existsSync(join(root, p));
      let existedBefore = false;
      if (receiptDeleted.has(p)) {
        existedBefore = false;
      } else if (receiptDirtySet.has(p)) {
        existedBefore = Object.hasOwn(snap.contentHashes || {}, p) ? snap.contentHashes[p] !== null : true;
      } else if (snap.head && snap.head !== '(initial)') {
        const blob = readGitBlob(root, snap.head, p);
        if (blob.error) {
          return failD(`变更文件 ${p} 无法安全读取基线对象，按保守策略重跑`, { currentDigest: current.digest });
        }
        if (blob.exists && blob.buf) {
          existedBefore = true;
          beforeTexts.set(p, blob.buf.toString('utf8'));
        }
      }
      if (!existedBefore || !existsNow) {
        deletedOrAdded.add(p);
      }
    }
  } else {
    if (snap.head === '(initial)' || current.head === '(initial)') {
      return failD('仓库从初始态转为已提交态，按保守策略重跑全量', { currentDigest: current.digest });
    }
    if (snap.contentHashesComplete === false) {
      return failD('跨提交改动规模超出增量核对上限，需重跑全量', { currentDigest: current.digest });
    }
    const diffRes = gitDiffMetaBetween(root, snap.head, current.head);
    const dirtyNowRes = gitWorkingDirtySet(root);
    if (!diffRes.ok || !dirtyNowRes.ok || diffRes.files.length > MAX_CROSS_COMMIT_DIFF_FILES) {
      return failD('跨提交差异过大或无法核实提交历史，需重跑全量', { currentDigest: current.digest });
    }
    for (const mf of diffRes.modeChanged) modeChangedSet.add(mf);
    const candidates = new Set([
      ...diffRes.files,
      ...(snap.files || []),
      ...receiptDeleted,
      ...dirtyNowRes.dirty,
      ...currentDeleted
    ]);
    if (candidates.size > MAX_CANDIDATE_FILES) {
      return failD('跨提交涉及候选文件过多，需重跑全量', { currentDigest: current.digest });
    }
    const receiptDirtySet = new Set([...(snap.files || []), ...receiptDeleted]);
    for (const p of candidates) {
      let beforeHash = null;
      const wasDirtyAtReceipt = receiptDirtySet.has(p);
      if (wasDirtyAtReceipt) {
        beforeHash = Object.hasOwn(snap.contentHashes || {}, p) ? snap.contentHashes[p] : undefined;
        if (beforeHash === undefined) {
          return failD('历史回执缺少文件字节指纹，按保守策略重跑', { currentDigest: current.digest });
        }
      } else {
        const blob = readGitBlob(root, snap.head, p);
        if (blob.error) {
          return failD(`跨提交文件 ${p} 超过安全核对上限或读取异常，按保守策略重跑`, { currentDigest: current.digest });
        }
        if (blob.exists && blob.buf) {
          beforeHash = sha256Buffer(blob.buf);
          beforeTexts.set(p, blob.buf.toString('utf8'));
        } else {
          beforeHash = null;
        }
      }

      let afterHash = null;
      const isDirtyNow = dirtyNowRes.dirty.has(p) || currentDeleted.has(p);
      if (!wasDirtyAtReceipt && !isDirtyNow) {
        // 两端均相对各自 HEAD 干净时直接对比 Git blob，彻底避免 Windows core.autocrlf 检出 CRLF 产生假差异
        const curBlob = readGitBlob(root, current.head, p);
        if (curBlob.error) {
          return failD(`跨提交文件 ${p} 超过安全核对上限或读取异常，按保守策略重跑`, { currentDigest: current.digest });
        }
        if (curBlob.exists && curBlob.buf) {
          afterHash = sha256Buffer(curBlob.buf);
          afterTexts.set(p, curBlob.buf.toString('utf8'));
        } else {
          afterHash = null;
        }
      } else {
        const disk = readPlainFileLimited(join(root, p));
        if (disk.tooLarge || disk.error) {
          return failD(`变更文件 ${p} 不可安全核对或超过体积上限，按保守策略重跑`, { currentDigest: current.digest });
        }
        if (disk.exists && disk.buf) {
          afterHash = sha256Buffer(disk.buf);
          afterTexts.set(p, disk.buf.toString('utf8'));
        } else {
          afterHash = null;
        }
      }

      const committedBlobChanged = !wasDirtyAtReceipt && !isDirtyNow && diffRes.blobChanged.has(p);
      if (beforeHash !== afterHash || modeChangedSet.has(p) || committedBlobChanged) {
        changedPaths.push(p);
        if (beforeHash === null || afterHash === null) {
          deletedOrAdded.add(p);
        }
      }
    }
  }

  changedPaths.sort();
  if (changedPaths.length === 0) {
    return {
      ok: true,
      state: 'A',
      reason: '当前工作树与上次通过回执完全一致，零代码改动',
      receipt,
      ageMs,
      changedPaths: [],
      docs: [],
      versionMeta: [],
      localCode: [],
      globalOrShared: [],
      currentDigest: current.digest
    };
  }

  const docs = [];
  const versionMeta = [];
  const localCode = [];
  const globalOrShared = [];

  const customMetadataGlobs = Array.isArray(testTiersConfig?.release?.metadataFiles)
    ? testTiersConfig.release.metadataFiles
    : [];

  const stripCustomMetadataVersion = (rawText) => {
    const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
    let matched = false;
    const out = lines.map((line) => {
      const mKey = /^(\s*(?:version|release|app_version|pkg_version)\s*(?:[:=]|\s+)\s*["']?v?)\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?(["']?\s*)$/i.exec(line);
      if (mKey) {
        matched = true;
        return `${mKey[1]}__TG_VERSION__${mKey[2]}`;
      }
      const mBare = /^(\s*v?)\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?(\s*)$/.exec(line);
      if (mBare) {
        matched = true;
        return `${mBare[1]}__TG_VERSION__${mBare[2]}`;
      }
      return line;
    });
    return matched ? { kind: 'custom-version', strippedHash: sha256Text(out.join('\n')) } : { kind: 'none', strippedHash: '' };
  };

  for (const p of changedPaths) {
    if (modeChangedSet.has(p)) {
      globalOrShared.push(p);
      continue;
    }

    // 先检查纯版本号结构化剥离（仅允许未增删且非全局依赖改动）
    if (!deletedOrAdded.has(p)) {
      let beforeStripped = snap.strippedHashes?.[p] || null;
      if (!beforeStripped) {
        let bText = beforeTexts.get(p);
        if (bText === undefined) {
          const wasDirtyAtReceipt = (snap.files || []).includes(p);
          if (!wasDirtyAtReceipt && snap.head && snap.head !== '(initial)') {
            const blob = readGitBlob(root, snap.head, p);
            if (blob.error) {
              globalOrShared.push(p);
              continue;
            }
            if (blob.exists && blob.buf) bText = blob.buf.toString('utf8');
          }
        }
        if (typeof bText === 'string') {
          beforeStripped = normalizeVersionStrippedContent(p, bText);
          if (beforeStripped.kind === 'none' && !isGlobalOrCoreChange(p, testTiersConfig) && customMetadataGlobs.some((g) => matchGlob(g, p))) {
            // 契约声明的自定义元数据文件仅允许独立版本行/version 键改动，绝不对整文件做全局替换
            beforeStripped = stripCustomMetadataVersion(bText);
          }
        }
      }

      let aText = afterTexts.get(p);
      let diskErr = false;
      if (aText === undefined) {
        const disk = readPlainFileLimited(join(root, p));
        if (disk.tooLarge || disk.error) diskErr = true;
        else if (disk.exists && disk.buf) aText = disk.buf.toString('utf8');
      }
      if (diskErr) {
        globalOrShared.push(p);
        continue;
      }

      let afterStripped = typeof aText === 'string'
        ? normalizeVersionStrippedContent(p, aText)
        : { kind: 'none', strippedHash: '' };
      if (afterStripped.kind === 'none' && typeof aText === 'string' && beforeStripped?.kind === 'custom-version') {
        afterStripped = stripCustomMetadataVersion(aText);
      }

      if (
        beforeStripped &&
        beforeStripped.kind !== 'none' &&
        beforeStripped.kind === afterStripped.kind &&
        beforeStripped.strippedHash &&
        beforeStripped.strippedHash === afterStripped.strippedHash
      ) {
        versionMeta.push(p);
        continue;
      }
    }

    // 核心/依赖/规则/构建文件优先于纯文档判定（防 requirements.txt / CMakeLists.txt / rules/AGENTS.md 漏判为文档）
    if (isGlobalOrCoreChange(p, testTiersConfig)) {
      globalOrShared.push(p);
      continue;
    }

    if (isPureDocPath(p)) {
      docs.push(p);
      continue;
    }

    if (deletedOrAdded.has(p)) {
      globalOrShared.push(p);
    } else {
      localCode.push(p);
    }
  }

  if (globalOrShared.length === 0 && localCode.length === 0) {
    return {
      ok: true,
      state: 'B',
      reason: '自上次全量通过后仅改动文档与版本号元数据，依赖、脚本与业务逻辑零变动',
      receipt,
      ageMs,
      changedPaths,
      docs,
      versionMeta,
      localCode,
      globalOrShared,
      currentDigest: current.digest
    };
  }

  if (globalOrShared.length === 0 && localCode.length > 0 && localCode.length <= maxLocalDeltaFiles) {
    return {
      ok: true,
      state: 'C',
      reason: `自上次全量通过后仅改动 ${localCode.length} 个非核心文件`,
      receipt,
      ageMs,
      changedPaths,
      docs,
      versionMeta,
      localCode,
      globalOrShared,
      currentDigest: current.digest
    };
  }

  return failD(
    globalOrShared.length > 0
      ? `触及核心/依赖/配置或增删文件（${globalOrShared.slice(0, 3).join('、')}）`
      : `非核心代码变动达 ${localCode.length} 个文件（超过增量阈值 ${maxLocalDeltaFiles}）`,
    {
      ageMs,
      changedPaths,
      docs,
      versionMeta,
      localCode,
      globalOrShared,
      currentDigest: current.digest
    }
  );
}

export function getTestReceiptsDir(dataDir) {
  return join(dataDir, 'test-receipts');
}

export function getTestReceiptsPath(workspaceRoot, dataDir) {
  if (!workspaceRoot || !dataDir) return '';
  try {
    const wsHash = workspaceHash(workspaceRoot, { requireExists: false });
    if (!wsHash) return '';
    return join(getTestReceiptsDir(dataDir), `${wsHash}.json`);
  } catch {
    return '';
  }
}

function emptyLedger(wsHash = '') {
  return { version: 1, workspaceHash: wsHash, pendingRuns: [], receipts: [] };
}

export function readWorkspaceTestLedger(workspaceRoot, dataDir) {
  const filePath = getTestReceiptsPath(workspaceRoot, dataDir);
  if (!filePath || !existsSync(filePath)) return emptyLedger();
  try {
    assertManagedFile(dataDir, filePath);
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0 || st.size > 1024 * 1024) return emptyLedger();
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1) return emptyLedger();
    return {
      version: 1,
      workspaceHash: String(parsed.workspaceHash || ''),
      pendingRuns: Array.isArray(parsed.pendingRuns) ? parsed.pendingRuns : [],
      receipts: Array.isArray(parsed.receipts) ? parsed.receipts : []
    };
  } catch {
    return emptyLedger();
  }
}

function getPendingFlagPath(workspaceRoot, dataDir) {
  const base = getTestReceiptsPath(workspaceRoot, dataDir);
  return base ? base.replace(/\.json$/, '.pending') : '';
}

function syncPendingFlagFile(workspaceRoot, dataDir, pendingRuns) {
  const flagPath = getPendingFlagPath(workspaceRoot, dataDir);
  if (!flagPath) return;
  try {
    assertManagedFile(dataDir, flagPath);
    if (Array.isArray(pendingRuns) && pendingRuns.length > 0) {
      const convIds = [...new Set(pendingRuns.map((p) => String(p?.conversationId || '')).filter(Boolean))];
      atomicWriteFileSync(flagPath, JSON.stringify({ convIds }) + '\n');
    } else if (existsSync(flagPath)) {
      unlinkSync(flagPath);
    }
  } catch {
    // Fail-Open：标志文件同步失败不影响主账本
  }
}

export function hasPendingTestRunsFast(workspaceRoot, dataDir, conversationId = '') {
  const flagPath = getPendingFlagPath(workspaceRoot, dataDir);
  if (flagPath && existsSync(flagPath)) {
    try {
      assertManagedFile(dataDir, flagPath);
      const parsed = JSON.parse(readFileSync(flagPath, 'utf8'));
      const convIds = Array.isArray(parsed?.convIds) ? parsed.convIds : [];
      if (!convIds.length) return false;
      return !conversationId || convIds.includes(conversationId);
    } catch {
      // 标志文件损坏时回退读取主账本
    }
  } else if (flagPath) {
    return false;
  }
  const ledger = readWorkspaceTestLedger(workspaceRoot, dataDir);
  if (!ledger.pendingRuns.length) return false;
  if (!conversationId) return true;
  return ledger.pendingRuns.some((r) => r?.conversationId === conversationId);
}

/**
 * 零快照快速窥探最近一条全量通过回执的元信息（仅读 JSON，不调用 Git/文件哈希）。
 */
export function peekLatestFullReceiptMeta(workspaceRoot, dataDir) {
  if (!workspaceRoot || !dataDir) return null;
  const ledger = readWorkspaceTestLedger(workspaceRoot, dataDir);
  const fulls = ledger.receipts
    .filter((r) => r?.reusable !== false && r.tier === 'full' && !r.hasFilterExclusion)
    .sort((a, b) => Number(b.sealedAt || 0) - Number(a.sealedAt || 0));
  if (!fulls.length) return null;
  const top = fulls[0];
  return {
    id: top.id,
    sealedAt: Number(top.sealedAt || 0),
    command: top.command,
    tests: top.tests
  };
}

function updateWorkspaceTestLedger(workspaceRoot, dataDir, mutator, now = Date.now()) {
  const filePath = getTestReceiptsPath(workspaceRoot, dataDir);
  if (!filePath) return null;
  try {
    const dir = getTestReceiptsDir(dataDir);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    assertManagedFile(dataDir, filePath);
    assertManagedFile(dataDir, filePath + '.lock');
    return withFileLockSync(filePath + '.lock', () => {
      const wsHash = workspaceHash(workspaceRoot, { requireExists: false });
      const current = readWorkspaceTestLedger(workspaceRoot, dataDir);
      current.workspaceHash = wsHash;
      // 顺手清理过期在途项与过老回执
      current.pendingRuns = current.pendingRuns
        .filter((p) => p && Number.isFinite(p.startedAt) && now - p.startedAt <= PENDING_STALE_MS)
        .slice(-MAX_PENDING_RUNS);
      current.receipts = current.receipts
        .filter((r) => r && Number.isFinite(r.sealedAt) && now - r.sealedAt <= RECEIPT_RETENTION_MS)
        .slice(-MAX_SEALED_RECEIPTS);
      const next = mutator(current);
      if (!next) return current;
      next.pendingRuns = (next.pendingRuns || []).slice(-MAX_PENDING_RUNS);
      next.receipts = (next.receipts || []).slice(-MAX_SEALED_RECEIPTS);
      atomicWriteFileSync(filePath, JSON.stringify(next, null, 2) + '\n');
      syncPendingFlagFile(workspaceRoot, dataDir, next.pendingRuns);
      return next;
    }, { timeoutMs: 250 });
  } catch {
    return null;
  }
}

/**
 * 在测试命令获准放行时登记在途测试记录（记录开始时的完整快照指纹）。
 */
export function recordPendingTestRun(workspaceRoot, dataDir, runInfo, options = {}) {
  const now = options.now ?? Date.now();
  if (!workspaceRoot || !dataDir || !runInfo?.command) return null;
  const rawCmd = String(runInfo.command || '').trim();
  // 含凭据命令绝不落盘
  if (!rawCmd || redactCredentialText(rawCmd) !== rawCmd) return null;
  if (runInfo.reusable === false) return null;

  const snapshot = options.snapshot || captureTestReceiptSnapshot(workspaceRoot);
  if (!snapshot?.ok) return null;

  const entry = {
    id: String(runInfo.callId || '').trim() || `run-${randomBytes(6).toString('hex')}`,
    callId: String(runInfo.callId || '').trim(),
    conversationId: String(runInfo.conversationId || ''),
    toolName: String(runInfo.toolName || 'run_command'),
    command: rawCmd.slice(0, 1000),
    normalizedCommand: normalizeCommandSpaces(runInfo.normalizedCommand || rawCmd).slice(0, 1000),
    cwd: String(runInfo.cwd || ''),
    tier: String(runInfo.tier || 'full'),
    scope: String(runInfo.scope || 'full'),
    hasFilterExclusion: Boolean(runInfo.hasFilterExclusion),
    reusable: true,
    startedAt: now,
    snapshot
  };

  updateWorkspaceTestLedger(workspaceRoot, dataDir, (ledger) => {
    // 同一 callId 幂等覆写
    const filtered = entry.callId
      ? ledger.pendingRuns.filter((p) => p.callId !== entry.callId)
      : ledger.pendingRuns;
    return { ...ledger, pendingRuns: [...filtered, entry] };
  }, now);

  return entry;
}

/**
 * 封存一条已完成并通过的测试回执（由钩子层核验完输出与快照一致性后调用）。
 */
export function sealTestReceipt(workspaceRoot, dataDir, pendingId, outcome, options = {}) {
  const now = options.now ?? Date.now();
  if (!workspaceRoot || !dataDir || !pendingId) return { sealed: false, reason: '参数不完整' };

  const currentSnap = options.currentSnapshot || captureBlueprintSnapshot(workspaceRoot);
  if (!currentSnap?.ok) return { sealed: false, reason: '无法复核当前工作树快照' };

  const report = outcome?.report || (typeof outcome?.outputText === 'string' ? parseTestReport(outcome.outputText) : null);
  const passedOk = Boolean(
    outcome?.exitCode === 0 &&
    !outcome?.skipped &&
    report?.recognized &&
    report?.ok &&
    report.total > 0 &&
    report.failed === 0 &&
    report.skipped === 0 &&
    report.cancelled === 0 &&
    report.pending === 0
  );

  let sealedReceipt = null;
  let failureReason = '';

  updateWorkspaceTestLedger(workspaceRoot, dataDir, (ledger) => {
    const idx = ledger.pendingRuns.findIndex((p) => p.id === pendingId || (p.callId && p.callId === pendingId));
    if (idx < 0) {
      failureReason = '未找到匹配的在途测试记录';
      return null;
    }
    const pending = ledger.pendingRuns[idx];
    const remaining = ledger.pendingRuns.filter((_, i) => i !== idx);

    if (!passedOk) {
      failureReason = '测试未达到零失败零跳过通过标准';
      return { ...ledger, pendingRuns: remaining };
    }
    // Fail-Closed：测试运行期间若工作树被修改，严禁封存该回执
    if (currentSnap.digest !== pending.snapshot?.digest || currentSnap.head !== pending.snapshot?.head) {
      failureReason = '测试执行期间工作树发生变化，拒绝封存回执';
      return { ...ledger, pendingRuns: remaining };
    }

    sealedReceipt = {
      id: `rcpt-${randomBytes(6).toString('hex')}`,
      conversationId: pending.conversationId,
      command: pending.command,
      normalizedCommand: pending.normalizedCommand,
      tier: pending.tier,
      scope: pending.scope,
      hasFilterExclusion: Boolean(pending.hasFilterExclusion),
      reusable: true,
      startedAt: pending.startedAt,
      sealedAt: now,
      durationMs: Math.max(0, Number(outcome.completedAt || now) - pending.startedAt),
      tests: {
        total: report.total,
        passed: report.passed,
        failed: report.failed,
        skipped: report.skipped,
        cancelled: report.cancelled,
        pending: report.pending,
        ok: true
      },
      snapshot: pending.snapshot
    };

    // 保留最新同命令回执，去重旧的同命令记录
    const deduped = ledger.receipts.filter((r) => !(r.normalizedCommand === sealedReceipt.normalizedCommand && r.tier === sealedReceipt.tier));
    return {
      ...ledger,
      pendingRuns: remaining,
      receipts: [...deduped, sealedReceipt]
    };
  }, now);

  return sealedReceipt
    ? { sealed: true, receipt: sealedReceipt, reason: '' }
    : { sealed: false, receipt: null, reason: failureReason || '封存失败' };
}

/**
 * 丢弃已失败/中止/超时的在途测试记录。
 */
export function dropPendingTestRuns(workspaceRoot, dataDir, pendingIds = [], options = {}) {
  const ids = new Set((Array.isArray(pendingIds) ? pendingIds : []).filter(Boolean));
  if (!ids.size || !workspaceRoot || !dataDir) return;
  const now = options.now ?? Date.now();
  updateWorkspaceTestLedger(workspaceRoot, dataDir, (ledger) => {
    const next = ledger.pendingRuns.filter((p) => !ids.has(p.id) && !ids.has(p.callId));
    if (next.length === ledger.pendingRuns.length) return null;
    return { ...ledger, pendingRuns: next };
  }, now);
}

function receiptCoversTarget(receipt, targetClass) {
  if (!receipt || receipt.reusable === false) return false;
  if (!targetClass || !targetClass.isTest || targetClass.reusable === false) return false;
  if (receipt.normalizedCommand && targetClass.normalizedCommand && receipt.normalizedCommand === targetClass.normalizedCommand) {
    return true;
  }
  if (targetClass.tier === 'full') {
    return receipt.tier === 'full' && !receipt.hasFilterExclusion;
  }
  if (targetClass.tier === 't1') {
    if (receipt.tier === 'full' && !receipt.hasFilterExclusion) return true;
    return receipt.tier === 't1' && receipt.scope === targetClass.scope;
  }
  // T2 专项只认完全相同的命令或同一专项键，不臆断其他命令已覆盖
  if (targetClass.tier === 't2') {
    return receipt.tier === 't2' && receipt.scope === targetClass.scope;
  }
  return false;
}

/**
 * 为即将运行的测试命令查找最新可覆盖的通过回执并执行四态增量判定。
 */
export function findBestReceiptVerdict(workspaceRoot, targetClass, options = {}) {
  const { dataDir, now = Date.now(), ttlMs = DEFAULT_RECEIPT_TTL_MS, maxLocalDeltaFiles = DEFAULT_MAX_LOCAL_DELTA_FILES, testTiersConfig = null } = options;
  if (!workspaceRoot || !dataDir || !targetClass?.isTest || targetClass.reusable === false) return null;
  const ledger = readWorkspaceTestLedger(workspaceRoot, dataDir);
  if (!ledger.receipts.length) return null;

  const eligible = ledger.receipts
    .filter((r) => receiptCoversTarget(r, targetClass))
    .sort((a, b) => Number(b.sealedAt || 0) - Number(a.sealedAt || 0));
  if (!eligible.length) return null;

  const currentSnapshot = options.currentSnapshot || captureBlueprintSnapshot(workspaceRoot);
  if (!currentSnapshot?.ok) return null;

  return evaluateReceiptDelta(workspaceRoot, eligible[0], {
    now,
    ttlMs,
    maxLocalDeltaFiles,
    testTiersConfig,
    currentSnapshot
  });
}

/**
 * 查找当前工作区最近一次全量通过回执的状态（用于 PreInvocation 摘要与 test-plan 建议）。
 */
export function inspectLatestFullReceipt(workspaceRoot, options = {}) {
  const { dataDir, now = Date.now(), ttlMs = DEFAULT_RECEIPT_TTL_MS, maxLocalDeltaFiles = DEFAULT_MAX_LOCAL_DELTA_FILES, testTiersConfig = null } = options;
  if (!workspaceRoot || !dataDir) return null;
  const ledger = readWorkspaceTestLedger(workspaceRoot, dataDir);
  const fulls = ledger.receipts
    .filter((r) => r?.reusable !== false && r.tier === 'full' && !r.hasFilterExclusion)
    .sort((a, b) => Number(b.sealedAt || 0) - Number(a.sealedAt || 0));
  if (!fulls.length) return null;

  return evaluateReceiptDelta(workspaceRoot, fulls[0], {
    now,
    ttlMs,
    maxLocalDeltaFiles,
    testTiersConfig,
    currentSnapshot: options.currentSnapshot
  });
}
