/**
 * 天工（TianGong）缓存重建文件级归因指纹引擎（零第三方依赖、全链路 Fail-Open）
 *
 * 职责：
 * 1. 扫描本机三类前缀配置源（全局 configRoot、已启用插件、工作区规则与用户技能）
 *    - 仅提取 SKILL.md YAML frontmatter（name/description），正文编辑不触发前缀指纹变动
 *    - 单文件读取上限 512KB（宿主用户级规则与接入端一致为 1MB），仅解析允许接入的规则链接，展示路径统一脱敏
 * 2. 将指纹快照与最近 7 天（上限 500 条）变更时间线原子持久化至 ${PLUGIN_DATA}/prefix-fingerprints.json
 *    - 首次冷扫描建立基线，不误报全量 added 变更
 * 3. 提供时间窗口变更检索（支持按 workspaceRoot 隔离无关工作区）与 11 类缓存重建精确归因
 */

import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import {
  atomicWriteFileSync,
  readFileSyncWithRetry,
  withFileLockSync
} from './atomic-fs.mjs';
import { hostConversationSummaries } from './host-facts.mjs';
import {
  CACHE_DROP_CAUSES,
  CACHE_DROP_LABELS,
  PREFIX_FINGERPRINT_VERSION,
  estimateTextTokens,
  formatLocalDateKey,
  parseWorkspaceUri
} from './insights-contract.mjs';
import { estimateColdStartCostUsd } from './models.mjs';
import { getPluginDataDir } from './settings.mjs';
import { findCredentials, redactCredentialText } from './privacy-redact.mjs';
import { AGENTS_RULE_REL, MAX_PROJECT_RULE_BYTES, projectRuleTarget, readRuleFile, resolveRuleFileTarget } from './rule-file.mjs';
import { decodeTextFile } from './text-file-encoding.mjs';

export const MAX_PREFIX_FILE_BYTES = 512 * 1024;
const DAY_MS = 24 * 3600 * 1000;
const RETENTION_7D_MS = 7 * DAY_MS;
const MAX_STORED_CHANGES = 500;
const MAX_STORED_SNAPSHOTS = 60;
const SNAPSHOT_INTERVAL_MS = 6 * 3600 * 1000;
const CHANGE_WINDOW_PADDING_MS = 5000;
const DEFAULT_MIN_DROP_CTX_TOKENS = 50000;
export const DEFAULT_MAX_IDLE_MINUTES = 10;
const VALID_KINDS = new Set(['rule', 'skill', 'plugin', 'mcp']);
const VALID_CAUSE_SET = new Set(CACHE_DROP_CAUSES);
const IS_WIN32 = process.platform === 'win32';

const KIND_TO_CAUSE = Object.freeze({
  rule: 'prefix_rule_changed',
  skill: 'prefix_skill_changed',
  plugin: 'prefix_plugin_changed',
  mcp: 'prefix_mcp_changed'
});

/**
 * 返回前缀指纹账本路径：${PLUGIN_DATA}/prefix-fingerprints.json
 */
export function getPrefixFingerprintPath(dataDir) {
  return join(getPluginDataDir(dataDir), 'prefix-fingerprints.json');
}

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

// 只用于前缀快照、变更归属与比较。真实读取仍用原路径。只替换命中段，
// 既保留工作区层次，又避免同一目录的两份敏感文件互相覆盖。
function fingerprintPath(path) {
  const spans = findCredentials(path);
  if (!spans.length) return path;
  let out = '';
  let start = 0;
  for (const span of spans) {
    const part = path.slice(span.start, span.end);
    out += path.slice(start, span.start) + '[已脱敏-' + sha256Hex(IS_WIN32 ? part.toLowerCase() : part).slice(0, 24) + ']';
    start = span.end;
  }
  return out + path.slice(start);
}

function toNonNegInt(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function normalizeLocalPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  let normalized = resolve(rawPath.trim()).replace(/\\/g, '/');
  const drive = normalized.match(/^([A-Za-z]):(\/.*|$)/);
  if (drive) {
    normalized = `${drive[1].toUpperCase()}:${drive[2] || '/'}`;
  }
  if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return normalized;
}

function isRemoteUri(raw) {
  return typeof raw === 'string' && /^(?:vscode-remote|ssh):\/\//i.test(raw.trim());
}

function resolveLocalWorkspacePath(rawWorkspace) {
  if (typeof rawWorkspace !== 'string') return '';
  const trimmed = rawWorkspace.trim();
  if (!trimmed || isRemoteUri(trimmed)) return '';
  const parsed = /^file:\/\//i.test(trimmed) ? parseWorkspaceUri(trimmed).path : trimmed;
  if (!parsed) return '';
  return normalizeLocalPath(parsed);
}

function isPathInsideRoot(filePath, rootPath) {
  if (!filePath || !rootPath) return false;
  const f = IS_WIN32 ? filePath.toLowerCase() : filePath;
  const r = IS_WIN32 ? rootPath.toLowerCase() : rootPath;
  if (f === r) return true;
  const prefix = r.endsWith('/') ? r : `${r}/`;
  return f.startsWith(prefix);
}

function resolveScanRoots({ appDataDir, configRoot } = {}) {
  const hasCustomAppData = typeof appDataDir === 'string' && appDataDir.trim().length > 0;
  const hasCustomConfig = typeof configRoot === 'string' && configRoot.trim().length > 0;

  let resolvedConfigRoot;
  if (hasCustomConfig) {
    resolvedConfigRoot = resolve(configRoot.trim());
  } else if (hasCustomAppData) {
    // 传入独立 appDataDir 时取其同级 config 目录，杜绝污染或读取宿主机真实目录
    resolvedConfigRoot = join(dirname(resolve(appDataDir.trim())), 'config');
  } else {
    resolvedConfigRoot = join(homedir(), '.gemini', 'config');
  }

  return {
    configRoot: resolvedConfigRoot,
    includeUserAgentsSkills: !hasCustomAppData && !hasCustomConfig
  };
}

/**
 * 宿主（AG）用户级配置目录：显式 configRoot > 独立 appDataDir 的同级 config 目录 > ~/.gemini/config
 * 其下 AGENTS.md 为用户级规则、skills/ 为用户级技能目录
 */
export function resolveHostConfigRoot({ appDataDir, configRoot } = {}) {
  return resolveScanRoots({ appDataDir, configRoot }).configRoot;
}

/**
 * 安全读取单个常规文件（跳过符号链接/非常规文件/无权限，单文件上限 512KB）
 */
function safeReadBoundedFile(filePath) {
  let lst;
  try {
    lst = lstatSync(filePath);
  } catch {
    return null;
  }
  if (lst.isSymbolicLink() || !lst.isFile()) return null;

  let fd = null;
  try {
    fd = openSync(filePath, 'r');
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const targetLen = Math.min(st.size, MAX_PREFIX_FILE_BYTES);
    const buf = Buffer.allocUnsafe(targetLen);
    let offset = 0;
    while (offset < targetLen) {
      const n = readSync(fd, buf, offset, targetLen - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const slice = offset === targetLen ? buf : buf.subarray(0, offset);
    return {
      buffer: slice,
      mtimeMs: Number.isFinite(st.mtimeMs) ? Math.round(st.mtimeMs) : 0
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* noop */ }
    }
  }
}

// 只有允许接入的两类规则可沿文件链接读取。登记和展开仍以宿主看到的逻辑路径为准，
// 不把链接终点（可能在其他用户目录）写进快照，也不把相对引用改成相对链接终点。
function readConnectedRule(filePath, opts, workspace = '') {
  try {
    const target = workspace ? null : resolveRuleFileTarget(filePath, opts);
    if (target?.blocked) return null;
    const actual = workspace ? projectRuleTarget(workspace, opts) : target.path;
    if (!actual) return null;
    const file = readRuleFile(actual, workspace ? MAX_PROJECT_RULE_BYTES : undefined);
    if (!file.exists || file.text === null) return null;
    return { text: file.text, buffer: file.buf, mtimeMs: file.mtimeMs };
  } catch {
    return null;
  }
}

function safeParseJsonBuffer(buf) {
  if (!buf || buf.length === 0) return null;
  try {
    const text = buf.toString('utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 仅提取 SKILL.md 顶部 YAML frontmatter 中的 name 与 description 摘要，
 * 确保仅修改技能正文不会改变 frontmatter 指纹与目录 token 估算
 */
function extractSkillFrontmatterSummary(rawText) {
  const clean = String(rawText || '').replace(/^\uFEFF/, '');
  const match = clean.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---(?=[ \t]*(?:\r?\n|$))/);
  if (!match) return '';

  const fmBody = match[1];
  const lines = fmBody.split(/\r?\n/);
  let name = '';
  let description = '';

  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([A-Za-z0-9_-]+)[ \t]*:[ \t]*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    if (key !== 'name' && key !== 'description') continue;

    let val = kv[2].trim();
    if (/^[>|][+-]?$/.test(val)) {
      const style = val[0];
      const blockLines = [];
      let baseIndent = -1;
      for (let j = i + 1; j < lines.length; j++) {
        const nextLine = lines[j];
        if (!nextLine.trim()) {
          blockLines.push('');
          i = j;
          continue;
        }
        const indentMatch = nextLine.match(/^([ \t]+)(.*)$/);
        if (!indentMatch) break;
        const indentLen = indentMatch[1].length;
        if (baseIndent < 0) baseIndent = indentLen;
        if (indentLen < baseIndent) break;
        blockLines.push(nextLine.slice(baseIndent));
        i = j;
      }
      val = style === '>'
        ? blockLines.map((s) => s.trim()).filter(Boolean).join(' ')
        : blockLines.join('\n').trim();
    } else {
      const isQuoted =
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2);
      if (!isQuoted) {
        const cont = val ? [val] : [];
        for (let j = i + 1; j < lines.length; j++) {
          const nextLine = lines[j];
          if (!nextLine.trim()) break;
          if (!/^[ \t]+\S/.test(nextLine)) break;
          cont.push(nextLine.trim());
          i = j;
        }
        val = cont.join(' ').trim();
      }
      if (
        (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
        (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
      ) {
        val = val.slice(1, -1);
      }
    }

    if (key === 'name') name = val.trim();
    if (key === 'description') description = val.trim();
  }

  if (name || description) {
    const parts = [];
    if (name) parts.push(`name: ${name}`);
    if (description) parts.push(`description: ${description}`);
    return parts.join('\n');
  }
  return fmBody.trim();
}

function buildPrefixFileRecord(absPath, displayPath, kind, readRes, { skillFrontmatterOnly = false } = {}) {
  const normPath = normalizeLocalPath(absPath);
  if (!normPath || !readRes) return null;

  if (skillFrontmatterOnly) {
    const summary = extractSkillFrontmatterSummary(readRes.buffer.toString('utf8'));
    const summaryBuf = Buffer.from(summary, 'utf8');
    return {
      path: normPath,
      displayPath,
      kind,
      bytes: summaryBuf.length,
      estimatedTokens: estimateTextTokens(summary),
      mtimeMs: readRes.mtimeMs,
      sha256: sha256Hex(summaryBuf)
    };
  }

  const text = readRes.text ?? readRes.buffer.toString('utf8').replace(/^\uFEFF/, '');
  return {
    path: normPath,
    displayPath,
    kind,
    bytes: readRes.buffer.length,
    estimatedTokens: estimateTextTokens(text),
    mtimeMs: readRes.mtimeMs,
    sha256: sha256Hex(readRes.buffer)
  };
}

function safeListDirEntries(dirPath) {
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return [];
    return readdirSync(dirPath, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function isPluginEnabled(pluginDirName, configPlugins, disabledPluginsSet, pluginMeta) {
  if (configPlugins && typeof configPlugins === 'object' && !Array.isArray(configPlugins)) {
    const entry = configPlugins[pluginDirName];
    if (entry && typeof entry === 'object' && typeof entry.enabled === 'boolean') {
      return entry.enabled;
    }
    if (typeof entry === 'boolean') {
      return entry;
    }
  }
  if (disabledPluginsSet && disabledPluginsSet.has(pluginDirName)) {
    return false;
  }
  if (pluginMeta && typeof pluginMeta === 'object') {
    if (pluginMeta.disabled === true || pluginMeta.enabled === false) return false;
  }
  return true;
}

function collectMarkdownRulesFromDir(dirPath, displayPrefix, pushRecord) {
  for (const entry of safeListDirEntries(dirPath)) {
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    if (!/\.md$/i.test(entry.name)) continue;
    const fullPath = join(dirPath, entry.name);
    const readRes = safeReadBoundedFile(fullPath);
    if (readRes) {
      pushRecord(fullPath, `${displayPrefix}/${entry.name}`, 'rule', readRes);
    }
  }
}

function collectSkillsFromDir(skillsDir, displayPrefix, pushRecord) {
  for (const entry of safeListDirEntries(skillsDir)) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const skillMdPath = join(skillsDir, entry.name, 'SKILL.md');
    const readRes = safeReadBoundedFile(skillMdPath);
    if (readRes) {
      pushRecord(
        skillMdPath,
        `${displayPrefix}/${entry.name}/SKILL.md`,
        'skill',
        readRes,
        { skillFrontmatterOnly: true }
      );
    }
  }
}

const PLUGIN_MANIFEST_REL_PATHS = Object.freeze([
  'plugin.json',
  '.antigravity-plugin/plugin.json',
  '.gemini-plugin/plugin.json'
]);

/**
 * 兼容旧版与 Agent Plugins 1.1.0 插件清单位置（plugin.json / .antigravity-plugin/plugin.json / .gemini-plugin/plugin.json）
 */
function resolvePluginManifest(pluginDir, displayPrefix) {
  for (const rel of PLUGIN_MANIFEST_REL_PATHS) {
    const absPath = join(pluginDir, rel);
    const readRes = safeReadBoundedFile(absPath);
    if (readRes) {
      return {
        path: absPath,
        displayPath: `${displayPrefix}/${rel}`,
        readRes,
        meta: safeParseJsonBuffer(readRes.buffer)
      };
    }
  }
  return null;
}

function collectWorkspacePluginsFromDir(pluginsDir, displayPrefix, pushRecord) {
  for (const entry of safeListDirEntries(pluginsDir)) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const pluginName = entry.name;
    const pluginDir = join(pluginsDir, pluginName);
    const pluginDisplayRoot = `${displayPrefix}/${pluginName}`;
    const manifest = resolvePluginManifest(pluginDir, pluginDisplayRoot);
    let pluginMeta = null;
    if (manifest) {
      pushRecord(manifest.path, manifest.displayPath, 'plugin', manifest.readRes);
      pluginMeta = manifest.meta;
    }
    if (!isPluginEnabled(pluginName, null, null, pluginMeta)) {
      continue;
    }
    collectMarkdownRulesFromDir(join(pluginDir, 'rules'), `${pluginDisplayRoot}/rules`, pushRecord);
    collectSkillsFromDir(join(pluginDir, 'skills'), `${pluginDisplayRoot}/skills`, pushRecord);
    const pluginMcpPath = join(pluginDir, 'mcp_config.json');
    const pluginMcpRes = safeReadBoundedFile(pluginMcpPath);
    if (pluginMcpRes) {
      pushRecord(pluginMcpPath, `${pluginDisplayRoot}/mcp_config.json`, 'mcp', pluginMcpRes);
    }
  }
}

function collectWorkspacePrefixFiles(wsRoot, pushRecord, opts, rulesOnly = false) {
  const normWs = resolveLocalWorkspacePath(wsRoot);
  if (!normWs) return;
  try {
    const st = lstatSync(normWs);
    if (st.isSymbolicLink() || !st.isDirectory()) return;
  } catch {
    return;
  }

  for (const rootDoc of ['AGENTS.md', 'GEMINI.md']) {
    const docPath = join(normWs, rootDoc);
    const readRes = safeReadBoundedFile(docPath);
    if (readRes) {
      pushRecord(docPath, `<workspace>/${rootDoc}`, 'rule', readRes);
    }
  }

  collectMarkdownRulesFromDir(join(normWs, 'rules'), '<workspace>/rules', pushRecord);
  try {
    const agents = lstatSync(join(normWs, '.agents'), { throwIfNoEntry: false });
    if (!agents?.isDirectory() || agents.isSymbolicLink()) return;
  } catch {
    return;
  }
  const projectPath = join(normWs, AGENTS_RULE_REL);
  const projectRule = readConnectedRule(projectPath, opts, normWs);
  if (projectRule) pushRecord(projectPath, '<workspace>/.agents/AGENTS.md', 'rule', projectRule);

  collectMarkdownRulesFromDir(join(normWs, '.agents', 'rules'), '<workspace>/.agents/rules', pushRecord);
  if (rulesOnly) return;
  collectSkillsFromDir(join(normWs, '.agents', 'skills'), '<workspace>/.agents/skills', pushRecord);
  collectWorkspacePluginsFromDir(join(normWs, '.agents', 'plugins'), '<workspace>/.agents/plugins', pushRecord);
}

function readPluginConfigState(resolvedConfigRoot, pushRecord = null) {
  let configPlugins = null;
  let disabledPluginsSet = null;
  const configJsonPath = join(resolvedConfigRoot, 'config.json');
  const configJsonRes = safeReadBoundedFile(configJsonPath);
  if (configJsonRes) {
    if (typeof pushRecord === 'function') {
      pushRecord(configJsonPath, '~/.gemini/config/config.json', 'plugin', configJsonRes);
    }
    const parsedConfig = safeParseJsonBuffer(configJsonRes.buffer);
    if (parsedConfig) {
      if (parsedConfig.plugins && typeof parsedConfig.plugins === 'object') {
        configPlugins = parsedConfig.plugins;
      }
      if (Array.isArray(parsedConfig.disabledPlugins)) {
        disabledPluginsSet = new Set(parsedConfig.disabledPlugins.map((s) => String(s || '').trim()).filter(Boolean));
      }
    }
  }
  return { configPlugins, disabledPluginsSet };
}

function buildBreakdownFromFiles(fileRecords) {
  const byKind = {
    rule: { tokens: 0, bytes: 0, count: 0 },
    skill: { tokens: 0, bytes: 0, count: 0 },
    plugin: { tokens: 0, bytes: 0, count: 0 },
    mcp: { tokens: 0, bytes: 0, count: 0 }
  };

  let totalTokens = 0;
  let totalBytes = 0;
  const files = [];
  for (const rec of fileRecords || []) {
    if (!rec) continue;
    const bucket = byKind[rec.kind];
    if (bucket) {
      bucket.tokens += rec.estimatedTokens;
      bucket.bytes += rec.bytes;
      bucket.count += 1;
    }
    totalTokens += rec.estimatedTokens;
    totalBytes += rec.bytes;
    files.push({ ...rec });
  }

  return {
    totalTokens,
    totalBytes,
    byKind,
    files
  };
}

function extractMcpServerNamesFromFile(mcpPath) {
  const res = safeReadBoundedFile(mcpPath);
  if (!res) return [];
  const parsed = safeParseJsonBuffer(res.buffer);
  if (!parsed?.mcpServers || typeof parsed.mcpServers !== 'object' || Array.isArray(parsed.mcpServers)) {
    return [];
  }
  return Object.keys(parsed.mcpServers)
    .map((k) => String(k || '').trim())
    .filter(Boolean);
}

/**
 * 只读扫描全局 configRoot/mcp_config.json 与已启用插件的 mcp_config.json，
 * 返回已注册 MCP server 列表与 server -> plugin 归属映射（全链路 Fail-Open）
 */
export function discoverLocalToolSources({ appDataDir, configRoot, workspaceRoot } = {}) {
  const mcpServersSet = new Set();
  const pluginMcpMap = new Map();
  try {
    const { configRoot: resolvedConfigRoot } = resolveScanRoots({ appDataDir, configRoot });
    const { configPlugins, disabledPluginsSet } = readPluginConfigState(resolvedConfigRoot);

    for (const srvName of extractMcpServerNamesFromFile(join(resolvedConfigRoot, 'mcp_config.json'))) {
      mcpServersSet.add(srvName);
    }

    const scanPluginsRoot = (pluginsRoot, useGlobalConfigState) => {
      for (const entry of safeListDirEntries(pluginsRoot)) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        const pluginDirName = entry.name;
        const pluginDir = join(pluginsRoot, pluginDirName);
        const manifest = resolvePluginManifest(pluginDir, pluginDirName);
        const pluginMeta = manifest ? manifest.meta : null;
        if (!isPluginEnabled(
          pluginDirName,
          useGlobalConfigState ? configPlugins : null,
          useGlobalConfigState ? disabledPluginsSet : null,
          pluginMeta
        )) {
          continue;
        }
        const pluginName = (typeof pluginMeta?.name === 'string' && pluginMeta.name.trim())
          ? pluginMeta.name.trim()
          : pluginDirName;
        for (const srvName of extractMcpServerNamesFromFile(join(pluginDir, 'mcp_config.json'))) {
          mcpServersSet.add(srvName);
          if (!pluginMcpMap.has(srvName)) {
            pluginMcpMap.set(srvName, pluginName);
          }
        }
      }
    };

    scanPluginsRoot(join(resolvedConfigRoot, 'plugins'), true);

    const normWs = resolveLocalWorkspacePath(workspaceRoot);
    if (normWs) {
      scanPluginsRoot(join(normWs, '.agents', 'plugins'), false);
    }

    return {
      mcpServers: Array.from(mcpServersSet).sort(),
      pluginMcpMap
    };
  } catch {
    return {
      mcpServers: [],
      pluginMcpMap: new Map()
    };
  }
}

/**
 * 列出宿主会常驻进系统提示的规则文件（只读、Fail-Open），供记忆送达判断「已常驻」：
 * AG 用户级规则、已启用插件的 rules/*.md（含天工常驻规则）、工作区 AGENTS.md / GEMINI.md / .agents/AGENTS.md /
 * .agents/rules/*.md / rules/*.md。返回 { configRoot, files: [{ path, text }] }，引用展开由调用方完成
 */
export function listResidentRuleSources(opts = {}) {
  const { appDataDir, configRoot, workspaceRoots = [] } = opts;
  const files = [];
  const seen = new Set();
  let resolvedRoot = '';
  try {
    const { configRoot: root } = resolveScanRoots({ appDataDir, configRoot });
    resolvedRoot = root;
    const pushRule = (absPath, _display, kind, readRes) => {
      if (kind !== 'rule' || !readRes) return;
      const key = IS_WIN32 ? resolve(absPath).toLowerCase() : resolve(absPath);
      if (seen.has(key)) return;
      const text = readRes.text ?? decodeTextFile(readRes.buffer).text;
      if (typeof text !== 'string') return;
      seen.add(key);
      files.push({ path: resolve(absPath), text });
    };
    const globalAgentsPath = join(root, 'AGENTS.md');
    pushRule(globalAgentsPath, '', 'rule', readConnectedRule(globalAgentsPath, opts));
    const { configPlugins, disabledPluginsSet } = readPluginConfigState(root);
    const pluginsRoot = join(root, 'plugins');
    for (const entry of safeListDirEntries(pluginsRoot)) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
      const pluginDir = join(pluginsRoot, entry.name);
      const manifest = resolvePluginManifest(pluginDir, entry.name);
      if (!isPluginEnabled(entry.name, configPlugins, disabledPluginsSet, manifest ? manifest.meta : null)) continue;
      collectMarkdownRulesFromDir(join(pluginDir, 'rules'), '', pushRule);
    }
    for (const rawWs of Array.isArray(workspaceRoots) ? workspaceRoots : []) {
      const normWs = resolveLocalWorkspacePath(rawWs);
      if (!normWs) continue;
      collectWorkspacePrefixFiles(normWs, pushRule, opts, true);
    }
  } catch {
    // Fail-Open：读不到规则时按「没有常驻内容」处理
  }
  return { configRoot: resolvedRoot, files };
}

function scanPrefixFilesInternal(opts = {}) {
  const { appDataDir, configRoot, workspaceRoots = [] } = opts;
  const { configRoot: resolvedConfigRoot, includeUserAgentsSkills } = resolveScanRoots({
    appDataDir,
    configRoot
  });

  const seenPaths = new Set();
  const files = [];

  const pushRecord = (absPath, displayPath, kind, readRes, opts) => {
    const rec = buildPrefixFileRecord(absPath, displayPath, kind, readRes, opts);
    if (!rec) return;
    rec.path = fingerprintPath(rec.path);
    rec.displayPath = redactCredentialText(rec.displayPath);
    const dedupKey = IS_WIN32 ? rec.path.toLowerCase() : rec.path;
    if (seenPaths.has(dedupKey)) return;
    seenPaths.add(dedupKey);
    files.push(rec);
  };

  // 1. 全局配置与插件启停解析
  const { configPlugins, disabledPluginsSet } = readPluginConfigState(resolvedConfigRoot, pushRecord);

  // 2. 全局 AGENTS.md 与全局 mcp_config.json / skills
  const globalAgentsPath = join(resolvedConfigRoot, 'AGENTS.md');
  const globalAgentsRes = readConnectedRule(globalAgentsPath, opts);
  if (globalAgentsRes) {
    pushRecord(globalAgentsPath, '~/.gemini/config/AGENTS.md', 'rule', globalAgentsRes);
  }

  const globalMcpPath = join(resolvedConfigRoot, 'mcp_config.json');
  const globalMcpRes = safeReadBoundedFile(globalMcpPath);
  if (globalMcpRes) {
    pushRecord(globalMcpPath, '~/.gemini/config/mcp_config.json', 'mcp', globalMcpRes);
  }

  collectSkillsFromDir(join(resolvedConfigRoot, 'skills'), '~/.gemini/config/skills', pushRecord);

  // 3. 插件目录：清单（plugin.json / .antigravity-plugin/plugin.json / .gemini-plugin/plugin.json）始终计入 plugin 维度；rules / skills / mcp_config.json 仅计入已启用插件
  const pluginsRoot = join(resolvedConfigRoot, 'plugins');
  for (const entry of safeListDirEntries(pluginsRoot)) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const pluginName = entry.name;
    const pluginDir = join(pluginsRoot, pluginName);
    const pluginDisplayRoot = `~/.gemini/config/plugins/${pluginName}`;
    const manifest = resolvePluginManifest(pluginDir, pluginDisplayRoot);
    let pluginMeta = null;
    if (manifest) {
      pushRecord(
        manifest.path,
        manifest.displayPath,
        'plugin',
        manifest.readRes
      );
      pluginMeta = manifest.meta;
    }

    if (!isPluginEnabled(pluginName, configPlugins, disabledPluginsSet, pluginMeta)) {
      continue;
    }

    collectMarkdownRulesFromDir(
      join(pluginDir, 'rules'),
      `${pluginDisplayRoot}/rules`,
      pushRecord
    );
    collectSkillsFromDir(
      join(pluginDir, 'skills'),
      `${pluginDisplayRoot}/skills`,
      pushRecord
    );
    const pluginMcpPath = join(pluginDir, 'mcp_config.json');
    const pluginMcpRes = safeReadBoundedFile(pluginMcpPath);
    if (pluginMcpRes) {
      pushRecord(
        pluginMcpPath,
        `${pluginDisplayRoot}/mcp_config.json`,
        'mcp',
        pluginMcpRes
      );
    }
  }

  // 4. 宿主机用户级 ~/.agents/skills/*/SKILL.md（仅在未传自定义 appDataDir / configRoot 时扫描）
  if (includeUserAgentsSkills) {
    collectSkillsFromDir(join(homedir(), '.agents', 'skills'), '~/.agents/skills', pushRecord);
  }

  // 5. 工作区前缀文件（AGENTS.md / GEMINI.md / .agents/rules/*.md / rules/*.md）
  const normalizedWorkspaces = [];
  const seenWs = new Set();
  for (const rawWs of workspaceRoots) {
    const normWs = resolveLocalWorkspacePath(rawWs);
    if (!normWs) continue;
    const wsKey = IS_WIN32 ? normWs.toLowerCase() : normWs;
    if (seenWs.has(wsKey)) continue;
    seenWs.add(wsKey);
    normalizedWorkspaces.push(fingerprintPath(normWs));
    collectWorkspacePrefixFiles(normWs, pushRecord, opts);
  }

  return {
    breakdown: buildBreakdownFromFiles(files),
    scannedWorkspaces: normalizedWorkspaces
  };
}

/**
 * 估算本机规则、技能目录、插件与 MCP 前缀构成及逐文件指纹
 */
export function estimateLocalPrefixBreakdown(opts = {}) {
  try {
    const { workspaceRoot } = opts;
    const roots = typeof workspaceRoot === 'string' && workspaceRoot.trim()
      ? [workspaceRoot]
      : [];
    return scanPrefixFilesInternal({ ...opts, workspaceRoots: roots }).breakdown;
  } catch {
    return {
      totalTokens: 0,
      totalBytes: 0,
      byKind: {
        rule: { tokens: 0, bytes: 0, count: 0 },
        skill: { tokens: 0, bytes: 0, count: 0 },
        plugin: { tokens: 0, bytes: 0, count: 0 },
        mcp: { tokens: 0, bytes: 0, count: 0 }
      },
      files: []
    };
  }
}

const HOOK_EVENT_NAMES = new Set([
  'SessionStart',
  'PreToolUse',
  'PostToolUse',
  'PreInvocation',
  'PostInvocation',
  'Stop',
  'SubagentStop',
  'Notification',
  'UserPromptSubmit'
]);
const PLUGIN_RULE_WARN_BYTES = 16384;
const PLUGIN_RULE_OVER_BYTES = 24576;
const GLOBAL_RULE_TOKEN_BUDGET = 20000;

function matcherTargetsReadFile(rawMatcher) {
  if (rawMatcher === undefined || rawMatcher === null) return true; // 省略 matcher 表示通配所有工具
  if (typeof rawMatcher !== 'string') return false;
  const trimmed = rawMatcher.trim();
  if (!trimmed) return true;
  if (trimmed === '*' || trimmed === '.*' || trimmed === '^.*$') return true;
  return /(?:read_file|view_file|read_multiple_files|read_files)/i.test(trimmed);
}

/**
 * 静态只读解析插件 hooks.json（兼容 { "<plugin>": { PreToolUse: [...] } } 与扁平 { PreToolUse: [...] } 两种格式）
 */
function inspectPluginHooksMetadata(pluginDir) {
  const empty = {
    configured: false,
    events: [],
    hookCount: 0,
    hasSessionStart: false,
    interceptsReadFile: false
  };
  const readRes = safeReadBoundedFile(join(pluginDir, 'hooks.json'));
  if (!readRes) return empty;
  const parsed = safeParseJsonBuffer(readRes.buffer);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;

  const eventSet = new Set();
  let hookCount = 0;
  let hasSessionStart = false;
  let interceptsReadFile = false;

  const inspectGroup = (groupObj) => {
    if (!groupObj || typeof groupObj !== 'object' || Array.isArray(groupObj)) return;
    if (groupObj.enabled === false) return;
    for (const [evName, entries] of Object.entries(groupObj)) {
      if (!HOOK_EVENT_NAMES.has(evName) || !Array.isArray(entries) || entries.length === 0) continue;
      let activeEntries = 0;
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        const innerHooks = Array.isArray(entry.hooks) ? entry.hooks : (entry.command || entry.type ? [entry] : []);
        if (innerHooks.length === 0) continue;
        activeEntries += innerHooks.length;
        if (evName === 'PreToolUse' && matcherTargetsReadFile(entry.matcher)) {
          interceptsReadFile = true;
        }
      }
      if (activeEntries > 0) {
        eventSet.add(evName);
        hookCount += activeEntries;
        if (evName === 'SessionStart') hasSessionStart = true;
      }
    }
  };

  // 先检测顶层是否直接挂钩事件；否则扫描各插件分组对象
  const hasTopLevelEvents = Object.keys(parsed).some((k) => HOOK_EVENT_NAMES.has(k));
  if (hasTopLevelEvents) {
    inspectGroup(parsed);
  } else {
    for (const val of Object.values(parsed)) {
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        inspectGroup(val);
      }
    }
  }

  return {
    configured: true,
    events: Array.from(eventSet).sort(),
    hookCount,
    hasSessionStart,
    interceptsReadFile
  };
}

/**
 * 按已启用插件维度聚合本机静态「上下文税」与潜在冲突体检报告（纯只读、零外部执行、Fail-Open）
 */
export function buildPluginContextTaxReport(opts = {}) {
  const { appDataDir, configRoot, workspaceRoot } = opts;
  const emptyReport = {
    generatedAt: Date.now(),
    plugins: [],
    globalPrefix: {
      rulesBytes: 0,
      rulesTokens: 0,
      skillsCount: 0,
      skillsTokens: 0
    },
    summary: {
      totalEnabledPlugins: 0,
      totalRulesBytes: 0,
      totalRulesTokens: 0,
      totalSkillsCount: 0,
      totalSkillsTokens: 0,
      totalStaticTokens: 0,
      ruleBudgetTokens: GLOBAL_RULE_TOKEN_BUDGET,
      ruleBudgetPct: 0,
      sessionStartCount: 0,
      conflictCount: 0
    },
    conflicts: []
  };

  try {
    const { configRoot: resolvedConfigRoot, includeUserAgentsSkills } = resolveScanRoots({
      appDataDir,
      configRoot
    });
    const { configPlugins, disabledPluginsSet } = readPluginConfigState(resolvedConfigRoot);

    // 1. 全局常驻规则与用户技能索引基线
    const globalRecords = [];
    const pushGlobal = (absPath, displayPath, kind, readRes, opts) => {
      const rec = buildPrefixFileRecord(absPath, displayPath, kind, readRes, opts);
      if (rec) globalRecords.push(rec);
    };
    const globalAgentsPath = join(resolvedConfigRoot, 'AGENTS.md');
    const globalAgentsRes = readConnectedRule(globalAgentsPath, opts);
    if (globalAgentsRes) {
      pushGlobal(globalAgentsPath, '~/.gemini/config/AGENTS.md', 'rule', globalAgentsRes);
    }
    collectSkillsFromDir(join(resolvedConfigRoot, 'skills'), '~/.gemini/config/skills', pushGlobal);
    if (includeUserAgentsSkills) {
      collectSkillsFromDir(join(homedir(), '.agents', 'skills'), '~/.agents/skills', pushGlobal);
    }

    const globalBreakdown = buildBreakdownFromFiles(globalRecords);
    const globalPrefix = {
      rulesBytes: globalBreakdown.byKind.rule.bytes,
      rulesTokens: globalBreakdown.byKind.rule.tokens,
      skillsCount: globalBreakdown.byKind.skill.count,
      skillsTokens: globalBreakdown.byKind.skill.tokens
    };

    // 2. 逐插件聚合静态前缀税与 Hook 特征
    const plugins = [];
    const seenPluginKeys = new Set();

    const MAX_PLUGINS_PER_ROOT = 64;
    const scanRoot = (pluginsRoot, scope, useGlobalConfigState, displayBase) => {
      let scannedInRoot = 0;
      for (const entry of safeListDirEntries(pluginsRoot)) {
        if (scannedInRoot >= MAX_PLUGINS_PER_ROOT) break;
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        scannedInRoot += 1;
        const dirName = entry.name;
        const pluginDir = join(pluginsRoot, dirName);
        const displayRoot = `${displayBase}/${dirName}`;
        const manifest = resolvePluginManifest(pluginDir, displayRoot);
        const pluginMeta = manifest ? manifest.meta : null;

        if (!isPluginEnabled(
          dirName,
          useGlobalConfigState ? configPlugins : null,
          useGlobalConfigState ? disabledPluginsSet : null,
          pluginMeta
        )) {
          continue;
        }

        const pluginName = (typeof pluginMeta?.name === 'string' && pluginMeta.name.trim())
          ? pluginMeta.name.trim()
          : dirName;
        const dedupKey = `${scope}:${pluginName.toLowerCase()}`;
        if (seenPluginKeys.has(dedupKey)) continue;
        seenPluginKeys.add(dedupKey);

        const pluginFiles = [];
        const pushPluginFile = (absPath, displayPath, kind, readRes, opts) => {
          const rec = buildPrefixFileRecord(absPath, displayPath, kind, readRes, opts);
          if (rec) pluginFiles.push(rec);
        };

        collectMarkdownRulesFromDir(join(pluginDir, 'rules'), `${displayRoot}/rules`, pushPluginFile);
        collectSkillsFromDir(join(pluginDir, 'skills'), `${displayRoot}/skills`, pushPluginFile);

        const bd = buildBreakdownFromFiles(pluginFiles);
        const ruleFiles = bd.files.filter((f) => f.kind === 'rule');
        let maxRuleFileBytes = 0;
        for (const rf of ruleFiles) {
          if (rf.bytes > maxRuleFileBytes) maxRuleFileBytes = rf.bytes;
        }
        const ruleSizeStatus = maxRuleFileBytes > PLUGIN_RULE_OVER_BYTES
          ? 'over'
          : (maxRuleFileBytes > PLUGIN_RULE_WARN_BYTES ? 'warn' : 'ok');

        const mcpServers = extractMcpServerNamesFromFile(join(pluginDir, 'mcp_config.json'));
        const hooks = inspectPluginHooksMetadata(pluginDir);

        const rulesTokens = bd.byKind.rule.tokens;
        const skillsTokens = bd.byKind.skill.tokens;

        plugins.push({
          id: dirName,
          name: pluginName,
          version: typeof pluginMeta?.version === 'string' ? pluginMeta.version.trim() : '',
          scope,
          rulesCount: bd.byKind.rule.count,
          rulesBytes: bd.byKind.rule.bytes,
          maxRuleFileBytes,
          rulesTokens,
          ruleSizeStatus,
          skillsCount: bd.byKind.skill.count,
          skillsTokens,
          mcpServers,
          mcpCount: mcpServers.length,
          hooks,
          totalStaticTokens: rulesTokens + skillsTokens
        });
      }
    };

    scanRoot(join(resolvedConfigRoot, 'plugins'), 'global', true, '~/.gemini/config/plugins');
    const normWs = resolveLocalWorkspacePath(workspaceRoot);
    if (normWs) {
      scanRoot(join(normWs, '.agents', 'plugins'), 'workspace', false, '<workspace>/.agents/plugins');
    }

    plugins.sort((a, b) => (b.totalStaticTokens - a.totalStaticTokens) || a.name.localeCompare(b.name));

    // 3. 汇总统计与确定性冲突/风险检测
    let totalRulesBytes = globalPrefix.rulesBytes;
    let totalRulesTokens = globalPrefix.rulesTokens;
    let totalSkillsCount = globalPrefix.skillsCount;
    let totalSkillsTokens = globalPrefix.skillsTokens;
    let sessionStartCount = 0;
    const sessionStartPlugins = [];
    const readFileHookPlugins = [];
    const heavyPlugins = [];
    let hasAgyFast = false;

    for (const p of plugins) {
      totalRulesBytes += p.rulesBytes;
      totalRulesTokens += p.rulesTokens;
      totalSkillsCount += p.skillsCount;
      totalSkillsTokens += p.skillsTokens;
      if (p.hooks.hasSessionStart) {
        sessionStartCount += 1;
        sessionStartPlugins.push(p.name);
      }
      if (p.hooks.interceptsReadFile) {
        readFileHookPlugins.push(p.name);
      }
      if (/agy-fast/i.test(p.name) || /agy-fast/i.test(p.id)) {
        hasAgyFast = true;
      }
      if (p.rulesBytes > 0 || p.mcpCount > 0 || p.hooks.hookCount > 0) {
        heavyPlugins.push(p.name);
      }
    }

    const conflicts = [];

    const overRulePlugins = plugins.filter((p) => p.ruleSizeStatus === 'over');
    if (overRulePlugins.length > 0) {
      conflicts.push({
        severity: 'warn',
        code: 'rule_file_over_24kb',
        title: '存在超过 24 KB 单文件截断线的常驻规则',
        detail: `${overRulePlugins.map((p) => `${p.name} (${(p.maxRuleFileBytes / 1024).toFixed(1)} KB)`).join('、')} 超出 24 KB 警戒线，超出部分易被宿主截断或抬高每轮前缀税。`,
        plugins: overRulePlugins.map((p) => p.name)
      });
    }

    const warnRulePlugins = plugins.filter((p) => p.ruleSizeStatus === 'warn');
    if (warnRulePlugins.length > 0) {
      conflicts.push({
        severity: 'info',
        code: 'rule_file_near_24kb',
        title: '部分插件常驻规则接近 24 KB 上限',
        detail: `${warnRulePlugins.map((p) => `${p.name} (${(p.maxRuleFileBytes / 1024).toFixed(1)} KB)`).join('、')} 已超过 16 KB，建议留意后续规则膨胀。`,
        plugins: warnRulePlugins.map((p) => p.name)
      });
    }

    const ruleBudgetPct = Number(((totalRulesTokens / GLOBAL_RULE_TOKEN_BUDGET) * 100).toFixed(1));
    if (totalRulesTokens >= 15000) {
      conflicts.push({
        severity: 'warn',
        code: 'global_rule_budget_high',
        title: '全局常驻规则接近 20K Tokens 预算上限',
        detail: `全局规则与已启用插件常驻规则合计约 ${totalRulesTokens} tokens（占 20K 预算约 ${ruleBudgetPct}%），建议关闭当前阶段用不到的重型插件。`,
        plugins: plugins.filter((p) => p.rulesTokens > 0).map((p) => p.name)
      });
    }

    const externalReadFileHookPlugins = readFileHookPlugins.filter((n) => !/agy-fast/i.test(n));
    if (hasAgyFast && externalReadFileHookPlugins.length > 0) {
      conflicts.push({
        severity: 'warn',
        code: 'read_file_hook_conflict',
        title: '检测到 read_file 同步拦截钩子与 agy-fast 共存',
        detail: `${externalReadFileHookPlugins.join('、')} 的 PreToolUse 钩子覆盖了 read_file，可能与 agy-fast 推崇的 46 KB 原生快读路线冲突；建议调高截断阈值或仅按需启用其一。`,
        plugins: ['agy-fast', ...externalReadFileHookPlugins]
      });
    }

    if (sessionStartPlugins.length >= 2) {
      conflicts.push({
        severity: 'info',
        code: 'multi_session_start',
        title: '多个插件同时挂载了 SessionStart 钩子',
        detail: `${sessionStartPlugins.join('、')} 会在每次新开会话时串行拉起启动钩子并注入静态上下文，可能拉长首轮启动延迟。`,
        plugins: sessionStartPlugins
      });
    }

    if (heavyPlugins.length >= 4) {
      conflicts.push({
        severity: 'info',
        code: 'many_active_plugins',
        title: '常驻重型插件数量偏多（建议控制在 3 个以内）',
        detail: `当前有 ${heavyPlugins.length} 个插件同时挂载常驻规则、MCP 或钩子（${heavyPlugins.join('、')}）；场景型插件建议仅在对应项目开启，并避免在长对话中途开关以防击穿 Prompt Cache。`,
        plugins: heavyPlugins
      });
    }

    return {
      generatedAt: Date.now(),
      plugins,
      globalPrefix,
      summary: {
        totalEnabledPlugins: plugins.length,
        totalRulesBytes,
        totalRulesTokens,
        totalSkillsCount,
        totalSkillsTokens,
        totalStaticTokens: totalRulesTokens + totalSkillsTokens,
        ruleBudgetTokens: GLOBAL_RULE_TOKEN_BUDGET,
        ruleBudgetPct,
        sessionStartCount,
        conflictCount: conflicts.length
      },
      conflicts
    };
  } catch {
    return emptyReport;
  }
}

// 摘要只接受扫描器生成的十六进制内容，旧缓存字段不能当作可信的展示文本。
function storedDigest(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value) ? value : '';
}

function sanitizeStoredFileRecord(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const path = typeof raw.path === 'string' ? raw.path.trim() : '';
  const displayPath = typeof raw.displayPath === 'string' ? raw.displayPath.trim() : '';
  const kind = VALID_KINDS.has(raw.kind) ? raw.kind : '';
  const sha256 = storedDigest(raw.sha256);
  if (!path || !displayPath || !kind) return null;
  return {
    path: fingerprintPath(path),
    displayPath: redactCredentialText(displayPath),
    kind,
    bytes: toNonNegInt(raw.bytes),
    estimatedTokens: toNonNegInt(raw.estimatedTokens),
    mtimeMs: toNonNegInt(raw.mtimeMs),
    sha256
  };
}

function sanitizeStoredChangeItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const path = typeof raw.path === 'string' ? raw.path.trim() : '';
  const displayPath = typeof raw.displayPath === 'string' ? raw.displayPath.trim() : '';
  const kind = VALID_KINDS.has(raw.kind) ? raw.kind : '';
  const changeType = raw.changeType === 'added' || raw.changeType === 'modified' || raw.changeType === 'removed'
    ? raw.changeType
    : '';
  const detectedAtMs = Number(raw.detectedAtMs);
  if (!path || !displayPath || !kind || !changeType || !Number.isFinite(detectedAtMs) || detectedAtMs <= 0) {
    return null;
  }
  const deltaBytes = Number(raw.deltaBytes);
  const deltaTokens = Number(raw.deltaTokens);
  return {
    path: fingerprintPath(path),
    displayPath: redactCredentialText(displayPath),
    kind,
    changeType,
    prevSha256: storedDigest(raw.prevSha256),
    nextSha256: storedDigest(raw.nextSha256),
    deltaBytes: Number.isFinite(deltaBytes) ? Math.trunc(deltaBytes) : 0,
    deltaTokens: Number.isFinite(deltaTokens) ? Math.trunc(deltaTokens) : 0,
    detectedAtMs: Math.floor(detectedAtMs)
  };
}

function pruneChangesTimeline(changes, nowTs) {
  const cutoff7d = nowTs - RETENTION_7D_MS;
  const kept = [];
  for (const item of changes) {
    const clean = sanitizeStoredChangeItem(item);
    if (!clean) continue;
    if (clean.detectedAtMs < cutoff7d) continue;
    kept.push(clean);
  }
  kept.sort((a, b) => a.detectedAtMs - b.detectedAtMs);
  if (kept.length > MAX_STORED_CHANGES) {
    return kept.slice(-MAX_STORED_CHANGES);
  }
  return kept;
}

function sanitizeStoredSnapshot(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const tsMs = Number(raw.tsMs);
  if (!Number.isFinite(tsMs) || tsMs <= 0) return null;
  const rawFiles = Array.isArray(raw.files) ? raw.files : [];
  const files = [];
  for (const item of rawFiles) {
    const clean = sanitizeStoredFileRecord(item);
    if (clean) files.push(clean);
  }
  const breakdown = buildBreakdownFromFiles(files);
  return {
    tsMs: Math.floor(tsMs),
    totalTokens: breakdown.totalTokens,
    totalBytes: breakdown.totalBytes,
    byKind: breakdown.byKind,
    files: breakdown.files
  };
}

function pruneSnapshotsTimeline(snapshots, nowTs) {
  const cutoff7d = nowTs - RETENTION_7D_MS;
  const kept = [];
  for (const item of snapshots) {
    const clean = sanitizeStoredSnapshot(item);
    if (!clean) continue;
    if (clean.tsMs < cutoff7d) continue;
    kept.push(clean);
  }
  kept.sort((a, b) => a.tsMs - b.tsMs);
  if (kept.length > MAX_STORED_SNAPSHOTS) {
    return kept.slice(-MAX_STORED_SNAPSHOTS);
  }
  return kept;
}

function createEmptyPrefixState() {
  return {
    version: PREFIX_FINGERPRINT_VERSION,
    updatedAt: 0,
    initialized: false,
    files: {},
    changes: [],
    snapshots: []
  };
}

function readRawPrefixState(filePath, nowTs, { throwOnIoError = false, skipPrune = false } = {}) {
  let raw;
  try {
    raw = readFileSyncWithRetry(filePath);
  } catch (err) {
    if (throwOnIoError) throw err;
    return createEmptyPrefixState();
  }
  if (raw === null) {
    return createEmptyPrefixState();
  }

  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('invalid');
    }
    const cleanFiles = {};
    if (parsed.files && typeof parsed.files === 'object' && !Array.isArray(parsed.files)) {
      for (const item of Object.values(parsed.files)) {
        const clean = sanitizeStoredFileRecord(item);
        if (clean) cleanFiles[clean.path] = clean;
      }
    }
    const rawChanges = Array.isArray(parsed.changes) ? parsed.changes : [];
    const rawSnapshots = Array.isArray(parsed.snapshots) ? parsed.snapshots : [];
    // 只有历史记录受污染时也要在本轮重写，不能等到下一次规则变更。
    const invalid = value => value !== undefined && value !== '' && !storedDigest(value);
    const dirtyDigests = rawChanges.some(c => invalid(c?.prevSha256) || invalid(c?.nextSha256)) ||
      rawSnapshots.some(s => Array.isArray(s?.files) && s.files.some(f => invalid(f?.sha256))) ||
      (parsed.files && typeof parsed.files === 'object' && Object.values(parsed.files).some(f => invalid(f?.sha256)));
    let cleanChanges;
    let cleanSnapshots;
    if (skipPrune) {
      cleanChanges = [];
      for (const item of rawChanges) {
        const clean = sanitizeStoredChangeItem(item);
        if (clean) cleanChanges.push(clean);
      }
      cleanChanges.sort((a, b) => a.detectedAtMs - b.detectedAtMs);

      cleanSnapshots = [];
      for (const item of rawSnapshots) {
        const clean = sanitizeStoredSnapshot(item);
        if (clean) cleanSnapshots.push(clean);
      }
      cleanSnapshots.sort((a, b) => a.tsMs - b.tsMs);
    } else {
      cleanChanges = pruneChangesTimeline(rawChanges, nowTs);
      cleanSnapshots = pruneSnapshotsTimeline(rawSnapshots, nowTs);
    }
    const initialized =
      parsed.initialized === true ||
      Object.keys(cleanFiles).length > 0 ||
      cleanChanges.length > 0 ||
      cleanSnapshots.length > 0;
    return {
      version: PREFIX_FINGERPRINT_VERSION,
      updatedAt: toNonNegInt(parsed.updatedAt),
      dirtyDigests,
      initialized,
      files: cleanFiles,
      changes: cleanChanges,
      snapshots: cleanSnapshots
    };
  } catch {
    return createEmptyPrefixState();
  }
}

function resolveAutoWorkspaceRoots(appDataDir) {
  try {
    const summaries = hostConversationSummaries({ appDataDir, limit: 30 });
    const roots = [];
    const seen = new Set();
    for (const item of summaries) {
      const uris = Array.isArray(item?.workspaceUris) ? item.workspaceUris : [];
      for (const uri of uris) {
        const norm = resolveLocalWorkspacePath(uri);
        if (!norm) continue;
        const key = IS_WIN32 ? norm.toLowerCase() : norm;
        if (seen.has(key)) continue;
        if (!existsSync(norm)) continue;
        seen.add(key);
        roots.push(norm);
        if (roots.length >= 15) return roots;
      }
    }
    return roots;
  } catch {
    return [];
  }
}

function isWorkspaceRecord(rec) {
  return typeof rec?.displayPath === 'string' && rec.displayPath.startsWith('<workspace>/');
}

function isPathCoveredByWorkspaces(filePath, scannedWorkspaces) {
  const normFile = normalizeLocalPath(filePath);
  for (const ws of scannedWorkspaces) {
    if (isPathInsideRoot(normFile, ws)) return true;
  }
  return false;
}

/**
 * 扫描并比对本机前缀指纹快照，增量记录 added/modified/removed 变更（首次冷扫仅建基线不误报）
 */
export function scanPrefixFingerprintsOnce({
  dataDir,
  tiangongHome,
  appDataDir,
  configRoot,
  workspaceRoots,
  workspaceRoot,
  now = Date.now()
} = {}) {
  const nowTs = Number.isFinite(Number(now)) && Number(now) > 0 ? Math.floor(Number(now)) : Date.now();
  const filePath = getPrefixFingerprintPath(dataDir);

  let effectiveWorkspaceRoots;
  if (Array.isArray(workspaceRoots)) {
    effectiveWorkspaceRoots = workspaceRoots;
  } else if (typeof workspaceRoot === 'string' && workspaceRoot.trim()) {
    effectiveWorkspaceRoots = [workspaceRoot];
  } else {
    effectiveWorkspaceRoots = resolveAutoWorkspaceRoots(appDataDir);
  }

  let scanResult;
  try {
    scanResult = scanPrefixFilesInternal({
      dataDir,
      tiangongHome,
      appDataDir,
      configRoot,
      workspaceRoots: effectiveWorkspaceRoots
    });
  } catch {
    const emptyBreakdown = estimateLocalPrefixBreakdown({ appDataDir, configRoot, dataDir, tiangongHome });
    return {
      ok: false,
      changed: false,
      newChanges: [],
      snapshot: createEmptyPrefixState(),
      breakdown: emptyBreakdown
    };
  }

  const { breakdown, scannedWorkspaces } = scanResult;

  try {
    return withFileLockSync(`${filePath}.lock`, () => {
      const prevState = readRawPrefixState(filePath, nowTs, { throwOnIoError: true });
      const prevMap = new Map();
      for (const rec of Object.values(prevState.files)) {
        const key = IS_WIN32 ? rec.path.toLowerCase() : rec.path;
        prevMap.set(key, rec);
      }

      const curMap = new Map();
      for (const rec of breakdown.files) {
        const key = IS_WIN32 ? rec.path.toLowerCase() : rec.path;
        curMap.set(key, rec);
      }

      const newChanges = [];
      const nextFiles = {};
      const isColdBaseline = !prevState.initialized;

      // 1. 当前扫描范围内的文件：检测 added / modified
      for (const [key, curRec] of curMap.entries()) {
        nextFiles[curRec.path] = curRec;
        if (isColdBaseline) continue;

        const prevRec = prevMap.get(key);
        if (!prevRec) {
          newChanges.push({
            path: curRec.path,
            displayPath: curRec.displayPath,
            kind: curRec.kind,
            changeType: 'added',
            prevSha256: '',
            nextSha256: curRec.sha256,
            deltaBytes: curRec.bytes,
            deltaTokens: curRec.estimatedTokens,
            detectedAtMs: nowTs
          });
        } else if (prevRec.sha256 !== curRec.sha256) {
          newChanges.push({
            path: curRec.path,
            displayPath: curRec.displayPath,
            kind: curRec.kind,
            changeType: 'modified',
            prevSha256: prevRec.sha256,
            nextSha256: curRec.sha256,
            deltaBytes: curRec.bytes - prevRec.bytes,
            deltaTokens: curRec.estimatedTokens - prevRec.estimatedTokens,
            detectedAtMs: nowTs
          });
        }
      }

      // 2. 既有快照中缺失的文件：在本次扫描域内则记录 removed；若属于未纳入本次扫描的其他工作区则保留原快照
      for (const [key, prevRec] of prevMap.entries()) {
        if (curMap.has(key)) continue;
        if (isWorkspaceRecord(prevRec) && !isPathCoveredByWorkspaces(prevRec.path, scannedWorkspaces)) {
          nextFiles[prevRec.path] = prevRec;
          continue;
        }
        if (isColdBaseline) continue;
        newChanges.push({
          path: prevRec.path,
          displayPath: prevRec.displayPath,
          kind: prevRec.kind,
          changeType: 'removed',
          prevSha256: prevRec.sha256,
          nextSha256: '',
          deltaBytes: -prevRec.bytes,
          deltaTokens: -prevRec.estimatedTokens,
          detectedAtMs: nowTs
        });
      }

      const combinedChanges = pruneChangesTimeline([...prevState.changes, ...newChanges], nowTs);
      const changed = newChanges.length > 0;

      const prevSnapshots = prevState.snapshots || [];
      const lastSnapshot = prevSnapshots.length > 0 ? prevSnapshots[prevSnapshots.length - 1] : null;
      const shouldAppendSnapshot =
        isColdBaseline ||
        changed ||
        !lastSnapshot ||
        (nowTs - lastSnapshot.tsMs >= SNAPSHOT_INTERVAL_MS);

      let candidateSnapshots = prevSnapshots;
      if (shouldAppendSnapshot) {
        const snapFiles = Object.values(nextFiles).sort((a, b) => a.path.localeCompare(b.path));
        const snapBreakdown = buildBreakdownFromFiles(snapFiles);
        const nextSnap = {
          tsMs: nowTs,
          totalTokens: snapBreakdown.totalTokens,
          totalBytes: snapBreakdown.totalBytes,
          byKind: snapBreakdown.byKind,
          files: snapBreakdown.files
        };
        candidateSnapshots = prevSnapshots.filter((s) => s.tsMs !== nowTs);
        candidateSnapshots.push(nextSnap);
      }
      const nextSnapshots = pruneSnapshotsTimeline(candidateSnapshots, nowTs);

      const diskNeedsWrite =
        isColdBaseline ||
        prevState.dirtyDigests ||
        changed ||
        shouldAppendSnapshot ||
        combinedChanges.length !== prevState.changes.length ||
        nextSnapshots.length !== prevSnapshots.length ||
        Object.keys(nextFiles).length !== Object.keys(prevState.files).length ||
        !existsSync(filePath);

      const nextState = {
        version: PREFIX_FINGERPRINT_VERSION,
        updatedAt: (isColdBaseline || changed) ? nowTs : (prevState.updatedAt || nowTs),
        initialized: true,
        files: nextFiles,
        changes: combinedChanges,
        snapshots: nextSnapshots
      };

      if (diskNeedsWrite) {
        atomicWriteFileSync(filePath, JSON.stringify(nextState, null, 2) + '\n');
      }

      return {
        ok: true,
        changed,
        newChanges,
        snapshot: nextState,
        breakdown
      };
    });
  } catch {
    return {
      ok: false,
      changed: false,
      newChanges: [],
      snapshot: createEmptyPrefixState(),
      breakdown
    };
  }
}

/**
 * 按目标时间戳回溯最接近的 <= targetTsMs 的历史前缀快照（按 workspaceRoot 过滤无关工作区并重算 byKind/totalTokens）；
 * 无命中时自动回退当前本机扫描结果并标注 source: 'current'（全链路 Fail-Open）
 */
export function findHistoricalPrefixBreakdown(
  targetTsMs,
  { dataDir, appDataDir, configRoot, workspaceRoot, tiangongHome } = {}
) {
  try {
    const targetNum = Number(targetTsMs);
    if (Number.isFinite(targetNum) && targetNum > 0) {
      const filePath = getPrefixFingerprintPath(dataDir);
      const state = readRawPrefixState(filePath, 0, { skipPrune: true });
      let matchedSnap = null;
      for (let i = state.snapshots.length - 1; i >= 0; i--) {
        if (state.snapshots[i].tsMs <= targetNum) {
          matchedSnap = state.snapshots[i];
          break;
        }
      }
      if (matchedSnap) {
        const hasWorkspaceFilter = typeof workspaceRoot === 'string' && workspaceRoot.trim().length > 0;
        const filterIsRemote = hasWorkspaceFilter && isRemoteUri(workspaceRoot);
        const filterWsNorm = hasWorkspaceFilter && !filterIsRemote
          ? fingerprintPath(resolveLocalWorkspacePath(workspaceRoot))
          : '';

        const filteredFiles = [];
        for (const item of matchedSnap.files) {
          if (isWorkspaceRecord(item)) {
            if (!hasWorkspaceFilter || filterIsRemote || !filterWsNorm) continue;
            if (!isPathInsideRoot(normalizeLocalPath(item.path), filterWsNorm)) continue;
          }
          filteredFiles.push(item);
        }
        return {
          breakdown: buildBreakdownFromFiles(filteredFiles),
          source: 'historical'
        };
      }
    }
  } catch {
    // Fail-Open：历史快照检索失败时回退实时估算
  }

  return {
    breakdown: estimateLocalPrefixBreakdown({ dataDir, appDataDir, configRoot, workspaceRoot, tiangongHome }),
    source: 'current'
  };
}

/**
 * 查询 [startMs - 5000, endMs + 5000] 时间窗口内发生的前缀变更（支持按 workspaceRoot 过滤无关工作区）
 */
export function findPrefixChangeBetween(startMs, endMs, { dataDir, workspaceRoot } = {}) {
  try {
    const startNum = Number(startMs);
    const endNum = Number(endMs);
    const hasStart = Number.isFinite(startNum) && startNum > 0;
    const hasEnd = Number.isFinite(endNum) && endNum > 0;
    if (!hasStart && !hasEnd) return [];

    const a = hasStart ? startNum : endNum;
    const b = hasEnd ? endNum : startNum;
    const lo = Math.min(a, b) - CHANGE_WINDOW_PADDING_MS;
    const hi = Math.max(a, b) + CHANGE_WINDOW_PADDING_MS;

    const filePath = getPrefixFingerprintPath(dataDir);
    const state = readRawPrefixState(filePath, 0, { skipPrune: true });
    if (!state.changes.length) return [];

    const hasWorkspaceFilter = typeof workspaceRoot === 'string' && workspaceRoot.trim().length > 0;
    const filterIsRemote = hasWorkspaceFilter && isRemoteUri(workspaceRoot);
    const filterWsNorm = hasWorkspaceFilter && !filterIsRemote
      ? fingerprintPath(resolveLocalWorkspacePath(workspaceRoot))
      : '';

    const matched = [];
    for (const item of state.changes) {
      if (item.detectedAtMs < lo || item.detectedAtMs > hi) continue;
      if (hasWorkspaceFilter && isWorkspaceRecord(item)) {
        if (filterIsRemote || !filterWsNorm) continue;
        if (!isPathInsideRoot(normalizeLocalPath(item.path), filterWsNorm)) continue;
      }
      matched.push(item);
    }

    matched.sort((x, y) => x.detectedAtMs - y.detectedAtMs);
    return matched;
  } catch {
    return [];
  }
}

function toNonNegIntOrNull(raw) {
  if (
    raw === null ||
    raw === undefined ||
    typeof raw === 'boolean' ||
    typeof raw === 'symbol' ||
    typeof raw === 'object' ||
    (typeof raw === 'string' && raw.trim() === '')
  ) {
    return null;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

function extractGenCtxTokens(gen) {
  if (!gen || typeof gen !== 'object') return 0;
  for (const key of ['providerInputTokens', 'ctxTokens', 'lastCtxTokens', 'totalInputTokens']) {
    const v = toNonNegIntOrNull(gen[key]);
    if (v !== null) return v;
  }
  const used = toNonNegIntOrNull(gen.contextUsedTokens);
  if (used !== null && used > 0) return used;
  return toNonNegInt(gen.inputTokens) + toNonNegInt(gen.cacheReadTokens);
}

function selectPrimaryPrefixChangeKind(changes) {
  if (!Array.isArray(changes) || changes.length === 0) return 'rule';

  const hasPluginChange = changes.some((c) => c?.kind === 'plugin');
  const hasPluginSubChange = changes.some(
    (c) => typeof c?.displayPath === 'string' && (
      c.displayPath.startsWith('~/.gemini/config/plugins/') ||
      c.displayPath.startsWith('<workspace>/.agents/plugins/')
    )
  );
  if (hasPluginChange && hasPluginSubChange) {
    return 'plugin';
  }

  // 若同时出现多种类型变更，优先取 token 变化量绝对值最大的类别；相同则保留最早/首个有效类别
  let bestKind = VALID_KINDS.has(changes[0]?.kind) ? changes[0].kind : 'rule';
  let bestImpact = -1;
  const impactByKind = new Map();
  for (const item of changes) {
    if (!VALID_KINDS.has(item?.kind)) continue;
    const prev = impactByKind.get(item.kind) || 0;
    impactByKind.set(item.kind, prev + Math.abs(Number(item.deltaTokens) || 0));
  }
  for (const [kind, impact] of impactByKind.entries()) {
    if (impact > bestImpact) {
      bestImpact = impact;
      bestKind = kind;
    }
  }
  return bestKind;
}

function buildAttributionResult({
  cause,
  confidence,
  detail,
  changedFiles = [],
  prevCtxTokens = 0,
  currCtxTokens = 0,
  estimatedWasteUsd = 0
}) {
  const safeCause = VALID_CAUSE_SET.has(cause) ? cause : 'upstream_eviction';
  return {
    cause: safeCause,
    label: CACHE_DROP_LABELS[safeCause] || safeCause,
    confidence,
    detail,
    changedFiles,
    prevCtxTokens,
    currCtxTokens,
    estimatedWasteUsd
  };
}

/**
 * 综合会话生成指标、transcript 信号与时间窗口前缀文件变更，归因缓存重建诱因
 */
export function classifyCacheDrop({
  prevGen,
  currGen,
  prevTsMs,
  currTsMs,
  idleMinutes,
  transcriptSignals,
  prefixChanges,
  minDropCtxTokens = DEFAULT_MIN_DROP_CTX_TOKENS,
  unexpectedDropMaxIdleMinutes = DEFAULT_MAX_IDLE_MINUTES
} = {}) {
  const prevCtxTokens = extractGenCtxTokens(prevGen);
  const currCtxTokens = extractGenCtxTokens(currGen);
  const currCacheRead = toNonNegInt(currGen?.cacheReadTokens);
  const uncachedTokens = Math.max(0, currCtxTokens - currCacheRead);
  const modelRaw =
    currGen?.modelName ||
    currGen?.normalizedModel ||
    currGen?.model ||
    prevGen?.modelName ||
    prevGen?.normalizedModel ||
    prevGen?.model ||
    '';
  const currDateKey = formatLocalDateKey(currTsMs);
  const estimatedWasteUsd = estimateColdStartCostUsd(uncachedTokens, modelRaw, { date: currDateKey }).extraWasteUsd;

  const cleanChanges = Array.isArray(prefixChanges)
    ? prefixChanges.map((item) => sanitizeStoredChangeItem(item)).filter(Boolean)
    : [];

  let computedIdle = null;
  if (typeof idleMinutes === 'number' && !Number.isNaN(idleMinutes)) {
    computedIdle = idleMinutes;
  } else {
    const pTs = Number(prevTsMs);
    const cTs = Number(currTsMs);
    if (Number.isFinite(pTs) && pTs > 0 && Number.isFinite(cTs) && cTs >= pTs) {
      computedIdle = (cTs - pTs) / 60000;
    }
  }

  const maxIdle = Number.isFinite(Number(unexpectedDropMaxIdleMinutes)) && Number(unexpectedDropMaxIdleMinutes) > 0
    ? Number(unexpectedDropMaxIdleMinutes)
    : DEFAULT_MAX_IDLE_MINUTES;
  const ctxThreshold = Number.isFinite(Number(minDropCtxTokens)) && Number(minDropCtxTokens) >= 0
    ? Number(minDropCtxTokens)
    : DEFAULT_MIN_DROP_CTX_TOKENS;

  // 1. 会话分叉后的首次冷启动（服务端必为新分支重建 KV 前缀）
  if (transcriptSignals?.forkColdStart) {
    return buildAttributionResult({
      cause: 'fork_cold_start',
      confidence: 'high',
      detail: '会话分叉后的首次调用，服务端需为新分支重建 Prompt Cache 前缀',
      changedFiles: cleanChanges,
      prevCtxTokens,
      currCtxTokens,
      estimatedWasteUsd
    });
  }

  // 2. 首次切模型冷启动
  if (!prevGen) {
    return buildAttributionResult({
      cause: 'first_switch',
      confidence: 'high',
      detail: '该模型在本会话首次调用，需从零构建 Prompt Cache 前缀',
      changedFiles: cleanChanges,
      prevCtxTokens,
      currCtxTokens,
      estimatedWasteUsd
    });
  }

  // 2. 服务端重启
  if (transcriptSignals?.serverRestart) {
    return buildAttributionResult({
      cause: 'server_restart',
      confidence: 'high',
      detail: '会话日志记录期间发生服务端重启，原有服务端 KV 缓存已释放',
      changedFiles: cleanChanges,
      prevCtxTokens,
      currCtxTokens,
      estimatedWasteUsd
    });
  }

  // 3. 上下文压缩
  if (transcriptSignals?.compaction) {
    return buildAttributionResult({
      cause: 'compaction',
      confidence: 'high',
      detail: '会话执行了上下文压缩（CHECKPOINT/COMPACTION），历史前缀序列已重排',
      changedFiles: cleanChanges,
      prevCtxTokens,
      currCtxTokens,
      estimatedWasteUsd
    });
  }

  // 4. 会话设置变更
  if (transcriptSignals?.settingsChange) {
    return buildAttributionResult({
      cause: 'settings_change',
      confidence: 'high',
      detail: '会话运行期间检测到用户设置变更（USER_SETTINGS_CHANGE），系统提示词前缀已变化',
      changedFiles: cleanChanges,
      prevCtxTokens,
      currCtxTokens,
      estimatedWasteUsd
    });
  }

  // 5. 本地规则 / 技能 / 插件 / MCP 配置文件变更
  if (cleanChanges.length > 0) {
    const primaryKind = selectPrimaryPrefixChangeKind(cleanChanges);
    const cause = KIND_TO_CAUSE[primaryKind] || 'prefix_rule_changed';
    const displayNames = [];
    const seenNames = new Set();
    for (const item of cleanChanges) {
      if (!seenNames.has(item.displayPath)) {
        seenNames.add(item.displayPath);
        displayNames.push(item.displayPath);
      }
    }
    const shown = displayNames.slice(0, 5);
    const suffix = displayNames.length > 5 ? ` 等 ${displayNames.length} 个文件` : '';
    return buildAttributionResult({
      cause,
      confidence: 'high',
      detail: `检测到本地前缀文件变更：${shown.join('、')}${suffix}`,
      changedFiles: cleanChanges,
      prevCtxTokens,
      currCtxTokens,
      estimatedWasteUsd
    });
  }

  // 6. 长间隔闲置超缓存 TTL
  if (computedIdle !== null && computedIdle >= maxIdle) {
    const idleText = Number.isFinite(computedIdle) ? `${computedIdle.toFixed(1)} 分钟` : '未知长间隔';
    return buildAttributionResult({
      cause: 'idle_ttl',
      confidence: 'high',
      detail: `同模型请求间隔 ${idleText}（达到 ${maxIdle} 分钟阈值），服务端热缓存已过期淘汰`,
      changedFiles: [],
      prevCtxTokens,
      currCtxTokens,
      estimatedWasteUsd
    });
  }

  // 7. 新增图片附件导致上下文或序列化前缀重排
  if (transcriptSignals?.hasNewImage && currCtxTokens >= ctxThreshold) {
    return buildAttributionResult({
      cause: 'image_attachment',
      confidence: 'medium',
      detail: '本轮新增多模态图片附件，可能触发上下文序列化重排或缓存失效',
      changedFiles: [],
      prevCtxTokens,
      currCtxTokens,
      estimatedWasteUsd
    });
  }

  // 8. 排除上述全部本机因素 -> 上游服务端驱逐或重试
  const confidence = (computedIdle !== null && Number.isFinite(computedIdle) && computedIdle <= 5 && currCtxTokens >= ctxThreshold)
    ? 'medium'
    : 'low';
  const idleDesc = computedIdle !== null && Number.isFinite(computedIdle)
    ? `请求间隔仅 ${computedIdle.toFixed(1)} 分钟且无`
    : '未检测到';
  return buildAttributionResult({
    cause: 'upstream_eviction',
    confidence,
    detail: `${idleDesc}重启、压缩或本地前缀文件改动，推测为上游服务节点缓存驱逐或路由重算`,
    changedFiles: [],
    prevCtxTokens,
    currCtxTokens,
    estimatedWasteUsd
  });
}
