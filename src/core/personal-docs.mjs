/**
 * 天工（TianGong）个人规则与环境文档节级只读索引引擎（零第三方依赖、全链路 Fail-Open）
 *
 * 设计目标：
 * 1. 让用户把低频个人规则与重型环境档案（如个人 notes/*.md）从常驻全局规则里安全下沉，
 *    通过 Markdown 标题（## / ###）自动切分为带精确行号（Lstart-Lend）的只读节级索引；
 * 2. 支持默认免配置目录（<天工目录>/personal/）+ config.json 中登记的外部只读目录或单文件；
 * 3. 原生支持宿主/平台过滤（hosts）与敏感文档指针模式（pointer）：
 *    - content 模式：命中情境时按预算送精炼正文（脱敏）；
 *    - pointer / sensitive 模式：绝不暴露运维正文，仅投递节标题 + 主题提示 + 精确文件路径与行段；
 * 4. 不挤占开局 30 条记忆索引配额，通过 mtime 增量缓存保证热路径毫秒级响应。
 */

import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { atomicWriteFileSync, readFileSyncWithRetry } from './atomic-fs.mjs';
import { detectCredentialLabel, redactCredentialText } from './privacy-redact.mjs';
import { resolvePluginDataDir } from './friction-log.mjs';
import { readRuleFile, residentPathKey } from './rule-file.mjs';
import {
  getPersonalDocsDir,
  readPersonalDocsConfigForDelivery,
  readTiangongConfig,
  resolveTiangongHomeForData,
  unsafeMemoryPath,
  updateTiangongConfig
} from './tiangong-home.mjs';
import { getRepoTiangongPath, REPO_REL } from './repo-tiangong.mjs';
import { normalizeWorkspaceRoot, workspaceHash as computeWorkspaceHash } from './workspace-key.mjs';

export const PERSONAL_DOCS_INDEX_VERSION = 2;
export const PROJECT_DOCS_INDEX_VERSION = 1;
const MAX_SCAN_DEPTH = 4;
const MAX_PERSONAL_DOC_FILES = 80;
const MAX_PROJECT_DOC_FILES = 160;
const MAX_PERSONAL_DOC_BYTES = 256 * 1024;
const MAX_KEYWORDS_PER_SECTION = 12;
const MAX_PATHS_PER_SECTION = 8;
const MAX_COMMANDS_PER_SECTION = 6;
const MAX_SECTION_SNIPPET_CHARS = 180;
const MAX_SECTION_BODY_CHARS = 1800;
const MAX_SOURCES_CONFIG = 24;
export const DEFAULT_PROJECT_DOC_EXCLUDES = Object.freeze([
  'node_modules/**',
  '.git/**',
  '.codegraph/**',
  'dist/**',
  'build/**',
  'bin/**',
  'obj/**',
  'out/**',
  'release/**',
  'coverage/**',
  'vendor/**',
  '**/_template.md',
  '**/template.md'
]);

const IGNORED_FILENAMES = new Set(['readme.md', 'index.md', 'core-rules.md']);
const VALID_MODES = new Set(['auto', 'content', 'pointer']);
const HOST_ALIASES = Object.freeze({
  ag: 'antigravity',
  antigravity: 'antigravity',
  claude: 'claude',
  'claude-code': 'claude',
  claudecode: 'claude',
  codex: 'codex',
  dsh: 'dsh'
});
const OS_ALIASES = Object.freeze({
  win: 'windows',
  win32: 'windows',
  windows: 'windows',
  mac: 'macos',
  macos: 'macos',
  osx: 'macos',
  darwin: 'macos',
  linux: 'linux'
});
const HOST_TOKENS = new Set(Object.values(HOST_ALIASES));
const OS_TOKENS = new Set(Object.values(OS_ALIASES));

const SENSITIVE_DIR_SEGMENTS = new Set(['notes', 'env', 'environment', 'ops', 'servers', 'private', 'secrets', 'infra']);
const SENSITIVE_NAME_RE = /(?:^|[\s._-])(?:env|environment|server|servers|ops|infra|network|secret|secrets|credential|credentials|machine)(?:$|[\s._-])|本机环境|服务器|运维|网络|凭据|密钥/i;
const SENSITIVE_HEADER_RE = /(?:含.*(?:凭据|密钥|密码|内网)|不要外传|勿外传|private\s+key|access\s+key|ssh\s*[:：]|password\s*[:：])/i;

const GENERIC_KEYWORD_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'when', 'only', 'also', 'note', 'notes',
  'rule', 'rules', 'config', 'file', 'files', 'path', 'true', 'false', 'null', 'none', 'default',
  'todo', 'http', 'https', 'localhost', 'root', 'user', 'users', 'name', 'value', 'mode', 'type',
  '注意', '说明', '其他', '默认', '规则', '约定', '工具', '配置', '环境', '文件', '目录', '使用',
  '操作', '处理', '方式', '方案', '问题', '排查', '验证', '通用', '其他工具', '开发环境', '工作方式'
]);

const GENERIC_COMMAND_STOPWORDS = new Set([
  'cd', 'ls', 'dir', 'cat', 'echo', 'pwd', 'cls', 'clear', 'help', 'node', 'python', 'bash', 'pwsh', 'sh', 'cmd',
  'filename', 'connection', 'error', 'failed', 'cannot', 'could', 'unable', 'invalid', 'missing', 'unknown', 'permission', 'access'
]);

const NON_COMMAND_SECOND_WORDS = new Set([
  'too', 'is', 'are', 'was', 'were', 'not', 'no', 'the', 'a', 'an', 'for', 'and', 'or', 'with', 'from', 'to', 'in', 'of', 'on', 'by', 'at', 'as', 'be', 'has', 'have', 'error', 'failed', 'denied', 'found'
]);

function normalizeSlashes(p) {
  return String(p || '').replace(/\\/g, '/');
}

function safeTruncateChars(text, maxChars) {
  const s = String(text ?? '');
  const chars = Array.from(s);
  if (chars.length <= maxChars) return s;
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`;
}

function isNetworkOrDevicePath(p) {
  const s = String(p || '').trim();
  if (!s) return true;
  if (/^[\\/]{2}/.test(s)) return true;
  return process.platform !== 'win32' && /^\/(?:dev|proc|sys)(?:\/|$)/.test(s);
}

/**
 * 展开 ~ 为用户主目录并解析绝对路径；空或非法路径返回空串
 */
export function expandPersonalDocPath(rawPath, homeDir = homedir()) {
  const trimmed = String(rawPath || '').trim().replace(/^['"]|['"]$/g, '');
  if (!trimmed || isNetworkOrDevicePath(trimmed)) return '';
  let expanded = trimmed;
  if (trimmed === '~') expanded = homeDir;
  else if (/^~[\\/]/.test(trimmed)) expanded = join(homeDir, trimmed.slice(2));
  if (!isAbsolute(expanded)) return '';
  try {
    const abs = resolve(expanded);
    if (isNetworkOrDevicePath(abs) || unsafeMemoryPath(abs)) return '';
    return abs;
  } catch {
    return '';
  }
}

export function normalizeHostToken(raw) {
  const low = String(raw || '').trim().toLowerCase();
  if (!low) return '';
  return HOST_ALIASES[low] || OS_ALIASES[low] || '';
}

export function normalizeHostList(list) {
  const arr = Array.isArray(list)
    ? list
    : (typeof list === 'string' ? list.split(/[\s,;|]+/) : []);
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const norm = normalizeHostToken(item);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

export function resolveCurrentRuntimeHost(opts = {}) {
  const explicit = normalizeHostToken(opts.host || process.env.TIANGONG_HOST || '');
  return HOST_TOKENS.has(explicit) ? explicit : 'antigravity';
}

export function resolveCurrentPlatformToken(platform = process.platform) {
  return OS_ALIASES[String(platform || '').toLowerCase()] || 'linux';
}

/**
 * 宿主与操作系统过滤：
 * - hosts 为空：全放行；
 * - 若包含宿主标签（antigravity/claude/codex/dsh），须包含当前宿主；
 * - 若包含 OS 标签（windows/macos/linux），须包含当前平台。
 */
export function personalDocAllowsHost(entry, host = resolveCurrentRuntimeHost(), platform = process.platform) {
  const tokens = normalizeHostList(entry?.hosts);
  if (tokens.length === 0) return true;
  const hostReq = tokens.filter((t) => HOST_TOKENS.has(t));
  const osReq = tokens.filter((t) => OS_TOKENS.has(t));
  const curHost = normalizeHostToken(host) || 'antigravity';
  const curOs = resolveCurrentPlatformToken(platform);
  if (hostReq.length > 0 && !hostReq.includes(curHost)) return false;
  if (osReq.length > 0 && !osReq.includes(curOs)) return false;
  return true;
}

/**
 * 校验并规范化单条外部个人文档源配置
 */
export function normalizePersonalDocSource(raw, { homeDir = homedir() } = {}) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'source 必须为对象' };
  const rawPath = String(raw.path || '').trim();
  if (!rawPath) return { ok: false, error: '路径不能为空' };
  if (detectCredentialLabel(rawPath)) return { ok: false, error: '路径包含疑似凭据字面量，已拒绝' };
  const abs = expandPersonalDocPath(rawPath, homeDir);
  if (!abs) return { ok: false, error: '请输入有效的本地绝对路径（支持 ~/ 开头）' };
  const modeRaw = String(raw.mode || 'auto').trim().toLowerCase();
  const mode = VALID_MODES.has(modeRaw) ? modeRaw : 'auto';
  const label = safeTruncateChars(redactCredentialText(String(raw.label || '')).trim(), 48);
  return {
    ok: true,
    source: {
      path: rawPath,
      mode,
      hosts: normalizeHostList(raw.hosts),
      label,
      sensitive: raw.sensitive === true,
      enabled: raw.enabled !== false
    },
    resolvedPath: abs
  };
}

// =============================================================================
// 配置读写（存储于 ~/.tiangong/config.json 的 personalDocs 段）
// =============================================================================

function normalizeHomeOpts(opts = {}) {
  if (!opts || typeof opts !== 'object') return {};
  const explicit = opts.tiangongHome || opts.home || '';
  if (explicit && !opts.tiangongHome) return { ...opts, tiangongHome: explicit };
  return opts;
}

function resolvePersonalHomeOpts(opts = {}) {
  const tiangongHome = resolveTiangongHomeForData(normalizeHomeOpts(opts));
  return { tiangongHome };
}

export function getPersonalDocsConfig(opts = {}) {
  const res = readTiangongConfig(resolvePersonalHomeOpts(opts));
  if (!res.ok) {
    return { ok: false, code: res.code, message: res.message, config: { enabled: false, sources: [], auditReminderDismissedAt: 0 } };
  }
  const section = res.config?.personalDocs && typeof res.config.personalDocs === 'object' ? res.config.personalDocs : {};
  const sources = [];
  const seen = new Set();
  for (const item of Array.isArray(section.sources) ? section.sources : []) {
    const norm = normalizePersonalDocSource(item, opts);
    if (!norm.ok) continue;
    const key = residentPathKey(norm.resolvedPath);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    sources.push(norm.source);
  }
  return {
    ok: true,
    config: {
      enabled: section.enabled !== false,
      sources,
      auditReminderDismissedAt: Number(section.auditReminderDismissedAt) || 0
    }
  };
}

export function setPersonalDocsEnabled(enabled, opts = {}) {
  return updateTiangongConfig({
    personalDocs: { enabled: Boolean(enabled) }
  }, resolvePersonalHomeOpts(opts));
}

export function dismissPersonalAuditReminder(opts = {}) {
  return updateTiangongConfig({
    personalDocs: { auditReminderDismissedAt: Number(opts.now) || Date.now() }
  }, resolvePersonalHomeOpts(opts));
}

export function addPersonalDocSource(rawSource, opts = {}) {
  const checked = normalizePersonalDocSource(rawSource, opts);
  if (!checked.ok) return { ok: false, code: 'INVALID_SOURCE', message: checked.error };
  const current = getPersonalDocsConfig(opts);
  if (!current.ok) return current;
  const targetKey = residentPathKey(checked.resolvedPath);
  const next = [];
  let replaced = false;
  for (const item of current.config.sources) {
    const itemAbs = expandPersonalDocPath(item.path, opts.homeDir);
    if (itemAbs && residentPathKey(itemAbs) === targetKey) {
      next.push(checked.source);
      replaced = true;
    } else {
      next.push(item);
    }
  }
  if (!replaced) {
    if (next.length >= MAX_SOURCES_CONFIG) {
      return { ok: false, code: 'TOO_MANY_SOURCES', message: `最多支持登记 ${MAX_SOURCES_CONFIG} 个个人文档来源` };
    }
    next.push(checked.source);
  }
  const saved = updateTiangongConfig({ personalDocs: { sources: next } }, resolvePersonalHomeOpts(opts));
  if (!saved.ok) return saved;
  return { ok: true, replaced, source: checked.source, resolvedPath: checked.resolvedPath, sources: next };
}

export function removePersonalDocSource(rawPath, opts = {}) {
  const abs = expandPersonalDocPath(rawPath, opts.homeDir);
  const rawKey = residentPathKey(abs || rawPath);
  const current = getPersonalDocsConfig(opts);
  if (!current.ok) return current;
  const next = current.config.sources.filter((item) => {
    const itemAbs = expandPersonalDocPath(item.path, opts.homeDir);
    const k = residentPathKey(itemAbs || item.path);
    return k !== rawKey && item.path.trim() !== String(rawPath || '').trim();
  });
  const removed = next.length !== current.config.sources.length;
  if (!removed) return { ok: true, removed: false, sources: next };
  const saved = updateTiangongConfig({ personalDocs: { sources: next } }, resolvePersonalHomeOpts(opts));
  if (!saved.ok) return saved;
  return { ok: true, removed: true, sources: next };
}

// =============================================================================
// Markdown 节级解析与触发器提取（纯函数）
// =============================================================================

function parseKeyValueString(raw) {
  const out = {};
  const parts = String(raw || '').split(/[;\n]+/);
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    const colon = trimmed.indexOf(':');
    const sepIdx = eq > 0 && (colon < 0 || eq < colon) ? eq : colon;
    if (sepIdx <= 0) continue;
    const key = trimmed.slice(0, sepIdx).trim().toLowerCase();
    const val = trimmed.slice(sepIdx + 1).trim();
    if (!key) continue;
    out[key] = val;
  }
  return out;
}

function splitMetaList(val) {
  if (Array.isArray(val)) return val.map((x) => String(x || '').trim()).filter(Boolean);
  return String(val || '')
    .split(/[,，|]+/)
    .map((x) => x.trim().replace(/^['"]|['"]$/g, ''))
    .filter(Boolean);
}

function normalizeMetaRecord(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  if (raw.title) out.title = String(raw.title).trim();
  if (raw.mode && VALID_MODES.has(String(raw.mode).trim().toLowerCase())) {
    out.mode = String(raw.mode).trim().toLowerCase();
  }
  if (raw.sensitive !== undefined) {
    const v = String(raw.sensitive).trim().toLowerCase();
    out.sensitive = v === 'true' || v === '1' || v === 'yes';
  }
  if (raw.hosts !== undefined) out.hosts = normalizeHostList(splitMetaList(raw.hosts));
  if (raw.keywords !== undefined) out.keywords = splitMetaList(raw.keywords);
  if (raw.paths !== undefined) out.paths = splitMetaList(raw.paths);
  if (raw.commands !== undefined) out.commands = splitMetaList(raw.commands);
  if (raw.errors !== undefined || raw.errorcategories !== undefined) {
    out.errorCategories = splitMetaList(raw.errors ?? raw.errorcategories);
  }
  return out;
}

function parseLeadingFrontmatter(lines) {
  if (lines.length < 3 || lines[0].trim() !== '---') {
    return { meta: {}, startIdx: 0 };
  }
  let endIdx = -1;
  for (let i = 1; i < Math.min(lines.length, 40); i += 1) {
    if (lines[i].trim() === '---') {
      endIdx = i;
      break;
    }
  }
  if (endIdx < 0) return { meta: {}, startIdx: 0 };
  const raw = {};
  let currentListKey = '';
  for (let i = 1; i < endIdx; i += 1) {
    const line = lines[i];
    const listMatch = /^\s*-\s+(.+)$/.exec(line);
    if (listMatch && currentListKey) {
      if (!Array.isArray(raw[currentListKey])) raw[currentListKey] = [];
      raw[currentListKey].push(listMatch[1].trim().replace(/^['"]|['"]$/g, ''));
      continue;
    }
    const kv = /^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) {
      currentListKey = '';
      continue;
    }
    const k = kv[1].trim().toLowerCase();
    const v = kv[2].trim();
    if (!v) {
      raw[k] = [];
      currentListKey = k;
    } else if (v.startsWith('[') && v.endsWith(']')) {
      raw[k] = splitMetaList(v.slice(1, -1));
      currentListKey = '';
    } else {
      raw[k] = v.replace(/^['"]|['"]$/g, '');
      currentListKey = '';
    }
  }
  return { meta: normalizeMetaRecord(raw), startIdx: endIdx + 1 };
}

function extractTgCommentMeta(lines, startIdx, endIdx, { allowLeadingH1 = false } = {}) {
  const merged = {};
  const limit = Math.min(endIdx, startIdx + (allowLeadingH1 ? 10 : 6));
  for (let i = startIdx; i < limit; i += 1) {
    const line = String(lines[i] || '').trim();
    if (!line) continue;
    if (allowLeadingH1 && /^#\s+/.test(line)) continue;
    if (/^#{2,6}\s+/.test(line)) break;
    const m = /^<!--\s*tg(?:-meta)?\s*:\s*([\s\S]*?)\s*-->$/i.exec(line);
    if (!m) {
      if (!line.startsWith('<!--')) break;
      continue;
    }
    Object.assign(merged, normalizeMetaRecord(parseKeyValueString(m[1])));
  }
  return merged;
}

function isSensitiveFile(filePath, docTitle, textHead) {
  const norm = normalizeSlashes(filePath).toLowerCase();
  const segments = norm.split('/').filter(Boolean);
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (SENSITIVE_DIR_SEGMENTS.has(segments[i])) return true;
  }
  const base = basename(norm, extname(norm));
  if (SENSITIVE_NAME_RE.test(base) || SENSITIVE_NAME_RE.test(String(docTitle || ''))) return true;
  if (SENSITIVE_HEADER_RE.test(String(textHead || ''))) return true;
  return false;
}

function cleanHeadingText(raw) {
  return String(raw || '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[`*_~]+/g, '')
    .replace(/\s+#+\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isSafeTriggerToken(token) {
  const s = String(token || '').trim();
  if (!s || s.length > 80) return false;
  if (detectCredentialLabel(s)) return false;
  // 跳过明显 IP 地址、端口串或长哈希
  if (/^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(s)) return false;
  if (/^[0-9a-f]{16,}$/i.test(s)) return false;
  return true;
}

function extractHeadingKeywords(text) {
  const out = [];
  const cleaned = cleanHeadingText(text);
  // 英文/字母数字标识（保留连字符/点）
  for (const m of cleaned.matchAll(/[A-Za-z][A-Za-z0-9._+-]{2,30}/g)) {
    const tok = m[0].replace(/^[._+-]+|[._+-]+$/g, '');
    const low = tok.toLowerCase();
    if (tok.length >= 3 && !GENERIC_KEYWORD_STOPWORDS.has(low) && isSafeTriggerToken(tok)) {
      out.push(tok);
    }
  }
  // 中文短语（按标点与空格切分）
  for (const seg of cleaned.split(/[\s/\\|、，,。；;：:（）()【】[\]「」《》\-—·]+/)) {
    const s = seg.trim();
    if (!s || !/[\u4e00-\u9fff]/.test(s)) continue;
    const pureCjk = s.replace(/[^\u4e00-\u9fff]/g, '');
    if (pureCjk.length >= 2 && pureCjk.length <= 10 && !GENERIC_KEYWORD_STOPWORDS.has(pureCjk)) {
      out.push(pureCjk);
    }
  }
  return out;
}

function extractBodyBacktickTriggers(bodyText, { sensitive = false } = {}) {
  const keywords = [];
  const paths = [];
  const commands = [];
  if (sensitive) {
    // 敏感文档只从标题抽取触发词，不扫描正文反引号以防把内网路径/账户名吸进触发器
    return { keywords, paths, commands };
  }
  for (const m of String(bodyText || '').matchAll(/`([^`\r\n]{2,80})`/g)) {
    const raw = m[1].trim();
    if (!isSafeTriggerToken(raw)) continue;
    // 路径/扩展名模式
    if (/^\*\.[a-z0-9]{1,8}$/i.test(raw) || /^\.[a-z0-9]{1,8}$/i.test(raw)) {
      const glob = raw.startsWith('*') ? `**/${raw}` : `**/*${raw}`;
      paths.push(glob);
      continue;
    }
    if (/(?:^|\/)[A-Za-z0-9._*-]+\.[a-z0-9]{1,8}$/i.test(raw) && !raw.includes(' ')) {
      paths.push(raw.includes('/') ? raw : `**/${raw}`);
      continue;
    }
    // 常见两词命令模式：首词须为小写 CLI 可执行名，过滤首字母大写英文报错句（如 "Filename too long"）与英文虚词
    const cmdMatch = /^([a-z][a-z0-9_-]{1,20})\s+([a-z0-9:_-]{2,24})(?:\s|$)/.exec(raw);
    if (cmdMatch) {
      const bin = cmdMatch[1];
      const sub = cmdMatch[2];
      if (!GENERIC_COMMAND_STOPWORDS.has(bin) && !NON_COMMAND_SECOND_WORDS.has(sub) && !sub.startsWith('-')) {
        commands.push(`${bin} ${sub}`);
      }
      continue;
    }
    // 标识符关键词
    if (/^[A-Za-z_][A-Za-z0-9._-]{3,32}$/.test(raw) && !GENERIC_KEYWORD_STOPWORDS.has(raw.toLowerCase())) {
      keywords.push(raw);
    }
  }
  return { keywords, paths, commands };
}

function dedupeCap(list, limit, { lowerCaseKey = true } = {}) {
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const val = String(raw || '').trim();
    if (!val || !isSafeTriggerToken(val)) continue;
    const k = lowerCaseKey ? val.toLowerCase() : val;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(val);
    if (out.length >= limit) break;
  }
  return out;
}

function buildSafeBodyText(lines, startIdx, endIdx) {
  const kept = [];
  for (let i = startIdx; i < endIdx; i += 1) {
    const line = lines[i];
    if (/^\s*<!--\s*tg(?:-meta)?\s*:/i.test(line)) continue;
    kept.push(line);
  }
  const raw = kept.join('\n').trim();
  if (!raw) return '';
  return safeTruncateChars(redactCredentialText(raw), MAX_SECTION_BODY_CHARS);
}

function buildContentSnippet(bodyText) {
  const cleaned = String(bodyText || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  return safeTruncateChars(cleaned, MAX_SECTION_SNIPPET_CHARS);
}

function countMeaningfulLines(lines, startIdx, endIdx) {
  let count = 0;
  for (let i = startIdx; i < endIdx; i += 1) {
    const t = String(lines[i] || '').trim();
    if (!t || /^<!--[\s\S]*-->$/.test(t) || /^---+$/.test(t)) continue;
    count += 1;
  }
  return count;
}

function makeSectionId(filePath, sectionPath, startLine) {
  const h = createHash('sha256')
    .update(`${residentPathKey(filePath)}::${sectionPath}::${startLine}`)
    .digest('hex')
    .slice(0, 12);
  return `pdoc_${h}`;
}

/**
 * 将单个 Markdown 文件解析为节级索引条目数组（纯函数，无磁盘 I/O）
 */
export function parseMarkdownSections(rawText, fileInfo = {}) {
  const text = String(rawText ?? '').replace(/^\uFEFF/, '');
  if (!text.trim()) return [];
  const filePath = String(fileInfo.filePath || '');
  const lines = text.split(/\r\n?|\n/);
  const { meta: fmMeta, startIdx: bodyStart } = parseLeadingFrontmatter(lines);
  const topCommentMeta = extractTgCommentMeta(lines, bodyStart, Math.min(lines.length, bodyStart + 12), { allowLeadingH1: true });
  const docMeta = {
    ...fmMeta,
    ...topCommentMeta,
    hosts: topCommentMeta.hosts?.length ? topCommentMeta.hosts : (fmMeta.hosts || [])
  };

  let h1Title = '';
  const headings = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = bodyStart; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    if (inFence) continue;

    const hMatch = /^(#{1,3})\s+(.+)$/.exec(line);
    if (!hMatch) continue;
    const level = hMatch[1].length;
    const headingText = cleanHeadingText(hMatch[2]);
    if (!headingText) continue;
    if (level === 1) {
      if (!h1Title) h1Title = headingText;
      continue;
    }
    headings.push({ level, title: headingText, lineIdx: i });
  }

  const stem = filePath ? basename(filePath, extname(filePath)) : 'personal-doc';
  const docTitle = docMeta.title || h1Title || stem;
  const textHead = lines.slice(bodyStart, Math.min(lines.length, bodyStart + 30)).join('\n');
  const fileSensitive = Boolean(
    fileInfo.sensitive ||
    docMeta.sensitive ||
    isSensitiveFile(filePath, docTitle, textHead)
  );
  const fileMode = fileInfo.mode === 'pointer' || docMeta.mode === 'pointer' || fileSensitive
    ? 'pointer'
    : (fileInfo.mode === 'content' || docMeta.mode === 'content' ? 'content' : 'content');
  const inheritedHosts = normalizeHostList([
    ...(Array.isArray(fileInfo.hosts) ? fileInfo.hosts : []),
    ...(Array.isArray(docMeta.hosts) ? docMeta.hosts : [])
  ]);
  const sourceLabel = String(fileInfo.sourceLabel || docTitle || stem);

  const rawSections = [];
  if (headings.length === 0) {
    rawSections.push({
      title: docTitle,
      parentTitle: '',
      sectionPath: docTitle,
      startIdx: bodyStart,
      endIdx: lines.length,
      headingLineIdx: bodyStart,
      hasSubheadings: false
    });
  } else {
    let currentH2 = '';
    for (let idx = 0; idx < headings.length; idx += 1) {
      const h = headings[idx];
      const next = headings[idx + 1];
      const endIdx = next ? next.lineIdx : lines.length;
      if (h.level === 2) {
        currentH2 = h.title;
        const hasImmediateH3 = next && next.level === 3;
        const meaningful = countMeaningfulLines(lines, h.lineIdx + 1, endIdx);
        // 若二级标题下直接接三级标题且自身几乎无正文导语，跳过空壳二级节，让三级节直接承载完整路径
        if (hasImmediateH3 && meaningful <= 3) continue;
        rawSections.push({
          title: h.title,
          parentTitle: '',
          sectionPath: `${docTitle} / ${h.title}`,
          startIdx: h.lineIdx,
          endIdx,
          headingLineIdx: h.lineIdx
        });
      } else {
        const parent = currentH2 || '';
        rawSections.push({
          title: h.title,
          parentTitle: parent,
          sectionPath: parent ? `${docTitle} / ${parent} / ${h.title}` : `${docTitle} / ${h.title}`,
          startIdx: h.lineIdx,
          endIdx,
          headingLineIdx: h.lineIdx
        });
      }
    }
  }

  const entries = [];
  const inheritDocTriggers = rawSections.length === 1;
  for (const sec of rawSections) {
    const contentStart = sec.headingLineIdx === sec.startIdx && headings.length > 0 ? sec.startIdx + 1 : sec.startIdx;
    const meaningful = countMeaningfulLines(lines, contentStart, sec.endIdx);
    if (meaningful === 0) continue;

    const secMeta = extractTgCommentMeta(lines, contentStart, sec.endIdx);
    const pointerLocked = fileMode === 'pointer' || fileSensitive;
    const sensitive = Boolean(fileSensitive || secMeta.sensitive || pointerLocked || secMeta.mode === 'pointer');
    const mode = pointerLocked || secMeta.mode === 'pointer' || sensitive
      ? 'pointer'
      : (secMeta.mode === 'content' ? 'content' : fileMode);
    const hosts = secMeta.hosts?.length ? secMeta.hosts : inheritedHosts;
    const startLine = sec.startIdx + 1;
    let trimmedEndIdx = sec.endIdx;
    while (trimmedEndIdx > contentStart && !String(lines[trimmedEndIdx - 1] || '').trim()) {
      trimmedEndIdx -= 1;
    }
    const endLine = Math.max(startLine, trimmedEndIdx);

    const bodyForAnalysis = lines.slice(contentStart, sec.endIdx).join('\n');
    const headingKws = [
      ...extractHeadingKeywords(sec.title),
      ...extractHeadingKeywords(sec.parentTitle),
      ...(inheritDocTriggers ? extractHeadingKeywords(docTitle) : [])
    ];
    const auto = extractBodyBacktickTriggers(bodyForAnalysis, { sensitive: sensitive || mode === 'pointer' });
    const keywords = dedupeCap([
      ...(secMeta.keywords || []),
      ...(inheritDocTriggers ? (docMeta.keywords || []) : []),
      ...headingKws,
      ...auto.keywords
    ], MAX_KEYWORDS_PER_SECTION);
    const paths = dedupeCap([
      ...(secMeta.paths || []),
      ...(inheritDocTriggers ? (docMeta.paths || []) : []),
      ...auto.paths
    ], MAX_PATHS_PER_SECTION, { lowerCaseKey: false });
    const commands = dedupeCap([
      ...(secMeta.commands || []),
      ...(inheritDocTriggers ? (docMeta.commands || []) : []),
      ...auto.commands
    ], MAX_COMMANDS_PER_SECTION);
    const errorCategories = dedupeCap([
      ...(secMeta.errorCategories || []),
      ...(inheritDocTriggers ? (docMeta.errorCategories || []) : [])
    ], 6);

    const safeTitle = safeTruncateChars(redactCredentialText(sec.title), 80);
    const safeSectionPath = safeTruncateChars(redactCredentialText(sec.sectionPath), 140);
    const safeBody = mode === 'pointer' ? '' : buildSafeBodyText(lines, contentStart, sec.endIdx);
    const snippet = mode === 'pointer'
      ? safeTruncateChars(`${safeSectionPath}（L${startLine}-L${endLine}，按需定点读取）`, MAX_SECTION_SNIPPET_CHARS)
      : buildContentSnippet(safeBody);

    entries.push({
      id: makeSectionId(filePath, safeSectionPath, startLine),
      title: safeTitle,
      docTitle: safeTruncateChars(redactCredentialText(docTitle), 80),
      sectionPath: safeSectionPath,
      sourceLabel: safeTruncateChars(redactCredentialText(sourceLabel), 60),
      filePath,
      startLine,
      endLine,
      mode,
      sensitive,
      hosts,
      keywords,
      paths,
      commands,
      errorCategories,
      snippet,
      body: safeBody
    });
  }
  return entries;
}

// =============================================================================
// 磁盘发现与 mtime 增量缓存
// =============================================================================

function collectMarkdownFilesFromRoot(rootPath, sourceMeta, out, seen, depth = 0) {
  if (out.length >= MAX_PERSONAL_DOC_FILES || depth > MAX_SCAN_DEPTH) return;
  const st = lstatSync(rootPath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink()) return;
  if (st.isFile()) {
    if (extname(rootPath).toLowerCase() !== '.md') return;
    if (st.size <= 0 || st.size > MAX_PERSONAL_DOC_BYTES) return;
    const key = residentPathKey(rootPath);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({
      filePath: rootPath,
      key,
      mtimeMs: Math.round(st.mtimeMs),
      size: st.size,
      mode: sourceMeta.mode || 'auto',
      sensitive: Boolean(sourceMeta.sensitive),
      hosts: sourceMeta.hosts || [],
      sourceLabel: sourceMeta.label || ''
    });
    return;
  }
  if (!st.isDirectory()) return;
  let dirEntries;
  try {
    dirEntries = readdirSync(rootPath, { withFileTypes: true });
  } catch {
    return;
  }
  dirEntries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of dirEntries) {
    if (out.length >= MAX_PERSONAL_DOC_FILES) break;
    if (!ent.name || ent.name.startsWith('.')) continue;
    const child = join(rootPath, ent.name);
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) {
      collectMarkdownFilesFromRoot(child, sourceMeta, out, seen, depth + 1);
    } else if (ent.isFile()) {
      if (extname(ent.name).toLowerCase() !== '.md') continue;
      if (sourceMeta.isDefaultDir && IGNORED_FILENAMES.has(ent.name.toLowerCase())) continue;
      collectMarkdownFilesFromRoot(child, sourceMeta, out, seen, depth + 1);
    }
  }
}

export function discoverPersonalDocFiles(opts = {}) {
  const normOpts = normalizeHomeOpts(opts);
  const cfg = normOpts.configOverride || readPersonalDocsConfigForDelivery(normOpts);
  if (!cfg.enabled) return { enabled: false, defaultDir: getPersonalDocsDir(normOpts), files: [], configuredSources: [] };

  const defaultDir = getPersonalDocsDir(normOpts);
  const files = [];
  const seen = new Set();
  const homeDir = normOpts.homeDir || homedir();

  // 1. 默认免配置目录：<天工目录>/personal/
  collectMarkdownFilesFromRoot(defaultDir, {
    mode: 'auto',
    sensitive: false,
    hosts: [],
    label: '',
    isDefaultDir: true
  }, files, seen, 0);

  // 2. 用户在 config.json 登记的外部只读目录或单文件
  const configuredSources = [];
  for (const raw of Array.isArray(cfg.sources) ? cfg.sources : []) {
    const norm = normalizePersonalDocSource(raw, { homeDir });
    if (!norm.ok) continue;
    const exists = Boolean(lstatSync(norm.resolvedPath, { throwIfNoEntry: false }));
    configuredSources.push({ ...norm.source, resolvedPath: norm.resolvedPath, exists });
    if (!norm.source.enabled || !exists) continue;
    collectMarkdownFilesFromRoot(norm.resolvedPath, {
      mode: norm.source.mode,
      sensitive: norm.source.sensitive,
      hosts: norm.source.hosts,
      label: norm.source.label,
      isDefaultDir: false
    }, files, seen, 0);
  }

  return { enabled: true, defaultDir, files, configuredSources };
}

function getPersonalDocsCachePath(opts = {}) {
  const normOpts = normalizeHomeOpts(opts);
  const dataDir = resolvePluginDataDir({ dataDir: normOpts.dataDir });
  const homeKey = createHash('sha256')
    .update(residentPathKey(resolveTiangongHomeForData(normOpts)))
    .digest('hex')
    .slice(0, 10);
  return join(dataDir, `personal-docs-index-${homeKey}.json`);
}

function fileCacheSignature(f) {
  return `${f.mtimeMs}:${f.size}:${f.mode}:${f.sensitive ? 1 : 0}:${(f.hosts || []).join(',')}:${f.sourceLabel || ''}`;
}

const MEM_INDEX_CACHE_TTL_MS = 3000;
const MEM_INDEX_CACHE = new Map();

function readPersonalDocsCache(cachePath) {
  try {
    const raw = readFileSyncWithRetry(cachePath, { maxRetries: 0 });
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.version !== PERSONAL_DOCS_INDEX_VERSION || !parsed.files || typeof parsed.files !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 加载个人规则与环境文档节级索引（自动按 mtime 增量缓存 + 短周期进程内缓存，全链路 Fail-Open）
 */
export function loadPersonalDocsIndex(opts = {}) {
  try {
    const normOpts = normalizeHomeOpts(opts);
    const overBudget = typeof normOpts.overBudget === 'function' ? normOpts.overBudget : null;
    if (overBudget && overBudget()) {
      return {
        enabled: false,
        defaultDir: '',
        configuredSources: [],
        files: [],
        entries: [],
        fromCache: true,
        stats: { fileCount: 0, sectionCount: 0, pointerCount: 0, contentCount: 0 }
      };
    }

    const discovered = discoverPersonalDocFiles(normOpts);
    if (!discovered.enabled) {
      return {
        enabled: false,
        defaultDir: discovered.defaultDir,
        configuredSources: [],
        files: [],
        entries: [],
        fromCache: true,
        stats: { fileCount: 0, sectionCount: 0, pointerCount: 0, contentCount: 0 }
      };
    }

    const cachePath = normOpts.noCache ? '' : getPersonalDocsCachePath(normOpts);
    const filesSig = discovered.files.map((f) => `${f.key}=${fileCacheSignature(f)}`).join('|');
    const memKey = `${residentPathKey(discovered.defaultDir)}::${filesSig}`;
    const nowMs = Date.now();
    const memHit = !normOpts.noCache && MEM_INDEX_CACHE.get(memKey);
    let allEntries;
    let dirty = false;

    if (memHit && (nowMs - memHit.ts) < MEM_INDEX_CACHE_TTL_MS) {
      allEntries = memHit.entries;
    } else {
      const cached = cachePath ? readPersonalDocsCache(cachePath) : null;
      const nextCacheFiles = {};
      allEntries = [];
      dirty = !cached;

      if (cached && Object.keys(cached.files).length !== discovered.files.length) {
        dirty = true;
      }

      for (const f of discovered.files) {
        if (overBudget && overBudget()) break;
        const sig = fileCacheSignature(f);
        const hit = cached?.files?.[f.key];
        if (hit && hit.sig === sig && Array.isArray(hit.entries)) {
          nextCacheFiles[f.key] = hit;
          allEntries.push(...hit.entries);
          continue;
        }
        dirty = true;
        const read = readRuleFile(f.filePath, MAX_PERSONAL_DOC_BYTES);
        if (!read.exists || read.text === null) continue;
        const sections = parseMarkdownSections(read.text, f);
        nextCacheFiles[f.key] = { sig, filePath: f.filePath, entries: sections };
        allEntries.push(...sections);
      }

      const budgetExceeded = Boolean(overBudget && overBudget());
      if (!budgetExceeded && !normOpts.noCache) {
        if (MEM_INDEX_CACHE.size > 32) MEM_INDEX_CACHE.clear();
        MEM_INDEX_CACHE.set(memKey, { ts: nowMs, entries: allEntries });
      }
      if (dirty && !budgetExceeded && !normOpts.noWrite && cachePath && discovered.files.length > 0) {
        try {
          atomicWriteFileSync(cachePath, JSON.stringify({
            version: PERSONAL_DOCS_INDEX_VERSION,
            builtAtMs: nowMs,
            files: nextCacheFiles
          }));
        } catch {
          // 缓存写入失败不影响内存返回
        }
      }
    }

    const host = opts.host ? resolveCurrentRuntimeHost(opts) : '';
    const platform = opts.platform || process.platform;
    const filtered = host ? allEntries.filter((e) => personalDocAllowsHost(e, host, platform)) : allEntries;
    let pointerCount = 0;
    let contentCount = 0;
    for (const e of filtered) {
      if (e.mode === 'pointer') pointerCount += 1;
      else contentCount += 1;
    }

    return {
      enabled: true,
      defaultDir: discovered.defaultDir,
      configuredSources: discovered.configuredSources,
      files: discovered.files,
      entries: filtered,
      fromCache: !dirty,
      stats: {
        fileCount: discovered.files.length,
        sectionCount: filtered.length,
        pointerCount,
        contentCount
      }
    };
  } catch {
    return {
      enabled: false,
      defaultDir: '',
      configuredSources: [],
      files: [],
      entries: [],
      fromCache: false,
      stats: { fileCount: 0, sectionCount: 0, pointerCount: 0, contentCount: 0 }
    };
  }
}

// =============================================================================
// 检索、情境匹配与渲染（复用 memory-delivery & memory_search）
// =============================================================================

function escapeRegex(s) {
  return String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globToRegExp(glob) {
  const norm = normalizeSlashes(glob).replace(/^\.\//, '');
  let rx = '^';
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i];
    if (ch === '*' && norm[i + 1] === '*') {
      if (norm[i + 2] === '/') {
        rx += '(?:.*/)?';
        i += 2;
      } else {
        rx += '.*';
        i += 1;
      }
    } else if (ch === '*') {
      rx += '[^/]*';
    } else if (ch === '?') {
      rx += '[^/]';
    } else {
      rx += escapeRegex(ch);
    }
  }
  return new RegExp(`${rx}$`, 'i');
}

function matchesGlobPath(filePath, glob) {
  const norm = normalizeSlashes(filePath).replace(/^\.\//, '');
  if (!norm || !glob) return false;
  try {
    const rx = globToRegExp(glob);
    if (rx.test(norm)) return true;
    // 兼容仅传相对文件名或尾段路径
    const base = basename(norm);
    if (rx.test(base)) return true;
    return false;
  } catch {
    return false;
  }
}

function tokenizeQuery(query) {
  const raw = String(query || '').trim().toLowerCase();
  if (!raw) return [];
  const parts = raw.split(/[\s,，、;；:：/\\|()（）[\]【】]+/).filter(Boolean);
  const out = [];
  for (const part of parts) {
    if (part.length >= 2) {
      out.push(part);
      // 拆解中英混排紧连词，如 "codegraph触发率" -> "codegraph" + "触发率"
      const subMatches = part.match(/[a-z0-9_.-]{2,}|[\u4e00-\u9fff]{2,}/g);
      if (subMatches && subMatches.length > 1) {
        for (const sub of subMatches) out.push(sub);
      }
    }
  }
  if (out.length === 0 && raw.length >= 1) return [raw];
  return Array.from(new Set(out)).slice(0, 10);
}

function scoreDocEntryForQuery(e, qLow, tokens) {
  const titleLow = String(e.title || '').toLowerCase();
  const pathLow = String(e.sectionPath || '').toLowerCase();
  const relLow = String(e.relPath || '').toLowerCase();
  const kwLows = (Array.isArray(e.keywords) ? e.keywords : []).map((k) => String(k || '').toLowerCase());
  const bodyLow = e.mode === 'pointer' ? '' : String(e.body || '').toLowerCase();
  let score = 0;

  if (titleLow.includes(qLow)) score += 60;
  else if (pathLow.includes(qLow)) score += 45;
  else if (relLow && relLow.includes(qLow)) score += 30;
  if (kwLows.some((k) => k === qLow || k.includes(qLow) || (qLow.length >= 4 && qLow.includes(k) && k.length >= 3))) {
    score += 35;
  }
  if (bodyLow && bodyLow.includes(qLow)) score += 20;

  if (tokens.length > 1) {
    let matched = 0;
    let titleMatched = 0;
    for (const tok of tokens) {
      const inTitle = titleLow.includes(tok) || pathLow.includes(tok) || (relLow && relLow.includes(tok));
      const inKw = kwLows.some((k) => k.includes(tok));
      const inBody = Boolean(bodyLow && bodyLow.includes(tok));
      if (inTitle || inKw || inBody) {
        matched += 1;
        if (inTitle) titleMatched += 1;
      }
    }
    if (matched === tokens.length) {
      score += 38 + matched * 6 + titleMatched * 8;
    } else if (matched >= 2) {
      score += matched * 12 + titleMatched * 6;
    } else if (matched === 1 && titleMatched === 1 && score === 0) {
      score += 14;
    }
  }
  return score;
}

/**
 * 面向 memory_search 的个人规则与环境文档节级融合检索
 */
export function searchPersonalDocs(query, opts = {}) {
  const q = String(query || '').trim();
  if (!q) return [];
  const limit = Math.max(1, Math.min(10, Math.trunc(Number(opts.limit) || 5)));
  const index = loadPersonalDocsIndex({
    ...opts,
    host: opts.host || resolveCurrentRuntimeHost(opts)
  });
  if (!index.enabled || index.entries.length === 0) return [];

  const qLow = q.toLowerCase();
  const tokens = tokenizeQuery(q);
  const scored = [];

  for (const e of index.entries) {
    const score = scoreDocEntryForQuery(e, qLow, tokens);
    if (score > 0) scored.push({ entry: e, score });
  }

  scored.sort((a, b) => (b.score - a.score) || a.entry.sectionPath.localeCompare(b.entry.sectionPath));
  return scored.slice(0, limit).map(({ entry }) => ({
    id: entry.id,
    title: entry.title,
    sectionPath: entry.sectionPath,
    filePath: entry.filePath,
    startLine: entry.startLine,
    endLine: entry.endLine,
    mode: entry.mode,
    sensitive: entry.sensitive,
    snippet: entry.snippet,
    sourceLabel: entry.sourceLabel
  }));
}

function scoreKeywordHitForPersonal(entry, userLow) {
  if (!userLow) return 0;
  // 1. 直接命中节标题（中文 >= 2 字或英文 >= 4 字）
  const titleLow = entry.title.toLowerCase();
  if (titleLow.length >= 2 && (/[\u4e00-\u9fff]/.test(titleLow) || titleLow.length >= 4) && userLow.includes(titleLow)) {
    return 35;
  }
  // 2. 命中显式/自动关键词
  const kws = Array.isArray(entry.keywords) ? entry.keywords : [];
  let hits = 0;
  let strongHit = false;
  for (const kw of kws) {
    const rawKw = String(kw || '').trim();
    const low = rawKw.toLowerCase();
    if (!low) continue;
    if (/^[a-z0-9._-]+$/i.test(low)) {
      if (low.length < 3) continue;
      const rx = new RegExp(`(?<![a-z0-9_])${escapeRegex(low)}(?![a-z0-9_])`, 'i');
      if (rx.test(userLow)) {
        hits += 1;
        const isAcronym = rawKw.length >= 3 && /^[A-Z0-9._-]+$/.test(rawKw);
        if (low.length >= 4 || isAcronym) strongHit = true;
      }
    } else if (low.length >= 2 && userLow.includes(low)) {
      hits += 1;
      if (low.length >= 3) strongHit = true;
    }
  }
  if (hits >= 2) return 20 + hits * 6;
  if (hits === 1 && strongHit) return 16;
  return 0;
}

function matchCommandForPersonal(entry, commandText) {
  const cmd = String(commandText || '').trim().toLowerCase();
  if (!cmd) return '';
  for (const pat of Array.isArray(entry.commands) ? entry.commands : []) {
    const norm = String(pat || '').trim().toLowerCase();
    if (!norm) continue;
    const words = norm.split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;
    const rxText = words.map((w) => (w === '*' ? '\\S+' : escapeRegex(w))).join('\\s+');
    const rx = new RegExp(`(?:^|[;&|\\s])${rxText}(?:$|[;&|\\s])`, 'i');
    if (rx.test(cmd)) return pat;
  }
  return '';
}

/**
 * 为情境投递匹配个人规则与环境文档节（供 memory-delivery.mjs 调用）
 */
export function matchPersonalDocsForContext(entries, {
  invocationNum = 0,
  userText = '',
  toolPaths = [],
  command = '',
  errorCategories = [],
  residentPaths = null,
  alreadyRemindedIds = null,
  maxResults = 2
} = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const userLow = String(userText || '').toLowerCase();
  const errSet = new Set(Array.isArray(errorCategories) ? errorCategories : []);
  const scored = [];

  for (const entry of entries) {
    if (!entry || !entry.id) continue;
    if (alreadyRemindedIds?.has(entry.id)) continue;
    if (residentPaths && residentPaths.has(residentPathKey(entry.filePath))) continue;

    let score = 0;
    let trigger = null;

    if (command) {
      const hitCmd = matchCommandForPersonal(entry, command);
      if (hitCmd) {
        score += 80;
        trigger = { kind: 'command', value: hitCmd };
      }
    }

    if (errSet.size > 0 && Array.isArray(entry.errorCategories)) {
      const hitErr = entry.errorCategories.find((c) => errSet.has(c));
      if (hitErr) {
        score += 90;
        trigger = trigger || { kind: 'error_category', value: hitErr };
      }
    }

    if (invocationNum >= 1 && Array.isArray(toolPaths) && toolPaths.length > 0 && Array.isArray(entry.paths) && entry.paths.length > 0) {
      for (const tp of toolPaths) {
        const hitGlob = entry.paths.find((g) => matchesGlobPath(tp, g));
        if (hitGlob) {
          score += 55;
          trigger = trigger || { kind: 'path', value: hitGlob };
          break;
        }
      }
    }

    if (invocationNum === 0 && userLow) {
      const kwScore = scoreKeywordHitForPersonal(entry, userLow);
      if (kwScore > 0) {
        score += kwScore;
        trigger = trigger || { kind: 'keyword', value: entry.title };
      }
    }

    if (score > 0) scored.push({ entry, score, trigger });
  }

  scored.sort((a, b) => (b.score - a.score) || a.entry.sectionPath.localeCompare(b.entry.sectionPath));
  return scored.slice(0, Math.max(1, maxResults));
}

/**
 * 渲染单条个人规则/环境文档情境提醒（pointer 模式绝不泄露正文）
 */
export function renderPersonalDocReminderBlock(entry, trigger = null, maxChars = 1200) {
  const location = `${normalizeSlashes(entry.filePath)}#L${entry.startLine}-L${entry.endLine}`;
  const reason = trigger?.kind === 'command'
    ? `命令命中「${trigger.value}」`
    : trigger?.kind === 'path'
      ? `路径命中「${trigger.value}」`
      : trigger?.kind === 'error_category'
        ? `报错命中「${trigger.value}」`
        : '主题命中';

  if (entry.mode === 'pointer' || entry.sensitive) {
    return [
      `[个人环境/参考指针] ${entry.sectionPath}（${reason}）`,
      `位置：${location}`,
      '说明：该节标记为按需指针/敏感环境档案，仅在确需该节具体参数或操作细节时按上述行段定点读取，切勿整篇通读或外传。'
    ].join('\n');
  }

  const body = safeTruncateChars(redactCredentialText(entry.body || entry.snippet || ''), maxChars);
  return [
    `[个人规则] ${entry.sectionPath}（${reason}，来源：${location}）`,
    body
  ].join('\n');
}

function formatShortSectionLabel(entry) {
  const raw = String(entry?.title || entry?.docTitle || '').trim();
  // 去掉括号中的日期、实测、初始化等冗长附注，保持目录紧凑高信噪比
  const stripped = raw
    .replace(/[（(][^（）()]{0,40}(?:20\d{2}|实测|初始化|过渡|备用)[^（）()]*[)）]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  let label = stripped || raw;
  // 若节标题过于泛化（如“环境现状”），结合父节前缀提高可辨识度
  if (/^(?:环境现状|概述|简介|说明|配置|备份|监控)$/.test(label)) {
    const segs = String(entry?.sectionPath || '').split(' / ').map((s) => s.trim()).filter(Boolean);
    const parent = segs.length >= 2 ? segs[segs.length - 2].split(/\s+/)[0] : '';
    if (parent && !label.includes(parent)) label = `${parent} ${label}`;
  }
  return safeTruncateChars(label, 22);
}

function renderGroupedLabelLine(prefix, items, maxLabels, maxChars) {
  const shown = [];
  const seen = new Set();
  let usedChars = prefix.length;
  for (const item of items) {
    const lbl = formatShortSectionLabel(item);
    const key = lbl.toLowerCase();
    if (!lbl || seen.has(key)) continue;
    seen.add(key);
    const sep = shown.length > 0 ? ' / ' : '';
    if (shown.length >= maxLabels || (usedChars + sep.length + lbl.length) > maxChars) {
      return `${prefix}${shown.join(' / ')} 等（共 ${items.length} 节）`;
    }
    shown.push(lbl);
    usedChars += sep.length + lbl.length;
  }
  return `${prefix}${shown.join(' / ')}`;
}

/**
 * 开局紧凑分组全量节名目录（不挤占开局 30 条记忆配额；总长硬上限约 350 token，兼顾语义联想与零正文开销）
 */
export function renderPersonalDocsSummaryLine(entries, { residentPaths = null, maxSections = 40, maxGroupChars = 340 } = {}) {
  const visible = (Array.isArray(entries) ? entries : []).filter(
    (e) => e && !(residentPaths && residentPaths.has(residentPathKey(e.filePath)))
  );
  if (visible.length === 0) return '';
  const contentItems = visible.filter((e) => e.mode !== 'pointer' && !e.sensitive);
  const pointerItems = visible.filter((e) => e.mode === 'pointer' || e.sensitive);

  const lines = [
    `【天工个人规则与环境索引】已挂载 ${visible.length} 节（相关情境自动送达；换说法或主动查阅时用 memory_search 定位后按行段 read_file）：`
  ];
  const halfBudget = Math.max(8, Math.floor(maxSections / 2));
  const contentLimit = pointerItems.length === 0 ? maxSections : Math.max(halfBudget, maxSections - Math.min(pointerItems.length, halfBudget));
  const pointerLimit = contentItems.length === 0 ? maxSections : Math.max(halfBudget, maxSections - Math.min(contentItems.length, contentLimit));

  if (contentItems.length > 0) {
    lines.push(renderGroupedLabelLine(`- 情景规则（${contentItems.length} 节，命中直出正文）：`, contentItems, contentLimit, maxGroupChars));
  }
  if (pointerItems.length > 0) {
    lines.push(renderGroupedLabelLine(`- 环境档案（${pointerItems.length} 节，敏感指针按需定点读）：`, pointerItems, pointerLimit, maxGroupChars));
  }
  return lines.join('\n');
}

// =============================================================================
// 项目级 L2 文档节级只读索引（共享 .tiangong/policy.json + 私有 state/projects/<wsHash>/project-docs.json）
// =============================================================================

function safeProjectRealpath(p) {
  try {
    if (typeof realpathSync.native === 'function') return realpathSync.native(p);
  } catch {
    // 回退标准 realpath
  }
  try {
    return realpathSync(p);
  } catch {
    return '';
  }
}

function isInsideProjectRoot(rootReal, targetReal) {
  if (!rootReal || !targetReal) return false;
  const rel = relative(rootReal, targetReal);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function resolveProjectRootAndHash(workspaceRoot) {
  const raw = String(workspaceRoot || '').trim();
  if (!raw) return null;
  try {
    const normRoot = normalizeWorkspaceRoot(raw, { collapseWorktree: true, requireExists: true });
    if (!normRoot) return null;
    const realRoot = safeProjectRealpath(normRoot);
    if (!realRoot) return null;
    return { normRoot, realRoot, wsHash: computeWorkspaceHash(normRoot) };
  } catch {
    return null;
  }
}

function getProjectStateDir(wsHash, opts = {}) {
  const normOpts = normalizeHomeOpts(opts);
  const home = resolveTiangongHomeForData(normOpts);
  return join(home, 'state', 'projects', wsHash);
}

export function getPrivateProjectDocsConfigPath(workspaceRoot, opts = {}) {
  const ctx = resolveProjectRootAndHash(workspaceRoot);
  if (!ctx) return '';
  return join(getProjectStateDir(ctx.wsHash, opts), 'project-docs.json');
}

export function getProjectDocsCachePath(workspaceRoot, opts = {}) {
  const ctx = resolveProjectRootAndHash(workspaceRoot);
  if (!ctx) return '';
  return join(getProjectStateDir(ctx.wsHash, opts), 'project-docs-index.json');
}

export function normalizeProjectDocSource(raw, workspaceRoot) {
  const ctx = resolveProjectRootAndHash(workspaceRoot);
  if (!ctx) return { ok: false, reason: 'INVALID_WORKSPACE' };
  const input = typeof raw === 'string' ? { path: raw } : (raw && typeof raw === 'object' ? raw : null);
  if (!input) return { ok: false, reason: 'INVALID_SOURCE' };
  const rawRel = normalizeSlashes(String(input.path || '').trim()).replace(/^\.\//, '').replace(/\/+$/, '');
  if (!rawRel || rawRel === '.' || isAbsolute(rawRel) || rawRel.split('/').includes('..') || unsafeMemoryPath(rawRel)) {
    return { ok: false, reason: 'INVALID_PATH' };
  }
  const abs = resolve(ctx.normRoot, rawRel);
  const st = lstatSync(abs, { throwIfNoEntry: false });
  if (st && st.isSymbolicLink()) return { ok: false, reason: 'SYMLINK_FORBIDDEN' };
  if (st) {
    const targetReal = safeProjectRealpath(abs);
    if (!isInsideProjectRoot(ctx.realRoot, targetReal)) return { ok: false, reason: 'OUTSIDE_WORKSPACE' };
  } else {
    const relCheck = relative(ctx.normRoot, abs);
    if (!relCheck || relCheck.startsWith('..') || isAbsolute(relCheck)) return { ok: false, reason: 'OUTSIDE_WORKSPACE' };
  }
  const mode = VALID_MODES.has(String(input.mode || '').toLowerCase()) ? String(input.mode).toLowerCase() : 'auto';
  const exclude = Array.isArray(input.exclude)
    ? input.exclude.map((x) => normalizeSlashes(String(x || '').trim())).filter(Boolean).slice(0, 24)
    : [];
  const label = safeTruncateChars(String(input.label || '').trim(), 60);
  const hosts = normalizeHostList(input.hosts);
  const enabled = input.enabled !== false;
  const sensitive = Boolean(input.sensitive);
  return {
    ok: true,
    resolvedPath: abs,
    exists: Boolean(st),
    source: { path: rawRel, mode, sensitive, hosts, label, exclude, enabled }
  };
}

function readSharedProjectDocsConfig(normRoot) {
  try {
    const policyPath = getRepoTiangongPath(normRoot, 'policy');
    if (!policyPath) return { enabled: true, sources: [] };
    const st = lstatSync(policyPath, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 128 * 1024) {
      return { enabled: true, sources: [] };
    }
    const raw = readFileSyncWithRetry(policyPath, { maxRetries: 0 });
    if (!raw) return { enabled: true, sources: [] };
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    const section = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.projectDocs && typeof parsed.projectDocs === 'object'
      ? parsed.projectDocs
      : null;
    if (!section) return { enabled: true, sources: [] };
    return {
      enabled: section.enabled !== false,
      sources: Array.isArray(section.sources) ? section.sources.slice(0, MAX_SOURCES_CONFIG) : []
    };
  } catch {
    return { enabled: true, sources: [] };
  }
}

function readPrivateProjectDocsConfigByHash(wsHash, opts = {}) {
  try {
    if (!wsHash) return { enabled: true, sources: [] };
    const cfgPath = join(getProjectStateDir(wsHash, opts), 'project-docs.json');
    const st = lstatSync(cfgPath, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 128 * 1024) {
      return { enabled: true, sources: [] };
    }
    const raw = readFileSyncWithRetry(cfgPath, { maxRetries: 0 });
    if (!raw) return { enabled: true, sources: [] };
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { enabled: true, sources: [] };
    return {
      enabled: parsed.enabled !== false,
      sources: Array.isArray(parsed.sources) ? parsed.sources.slice(0, MAX_SOURCES_CONFIG) : []
    };
  } catch {
    return { enabled: true, sources: [] };
  }
}

export function readPrivateProjectDocsConfig(workspaceRoot, opts = {}) {
  try {
    const cfgPath = getPrivateProjectDocsConfigPath(workspaceRoot, opts);
    if (!cfgPath) return { enabled: true, sources: [] };
    const st = lstatSync(cfgPath, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.isSymbolicLink() || st.size <= 0 || st.size > 128 * 1024) {
      return { enabled: true, sources: [] };
    }
    const raw = readFileSyncWithRetry(cfgPath, { maxRetries: 0 });
    if (!raw) return { enabled: true, sources: [] };
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { enabled: true, sources: [] };
    return {
      enabled: parsed.enabled !== false,
      sources: Array.isArray(parsed.sources) ? parsed.sources.slice(0, MAX_SOURCES_CONFIG) : []
    };
  } catch {
    return { enabled: true, sources: [] };
  }
}

export function writePrivateProjectDocsConfig(workspaceRoot, config, opts = {}) {
  const cfgPath = getPrivateProjectDocsConfigPath(workspaceRoot, opts);
  if (!cfgPath) return { ok: false, code: 'INVALID_WORKSPACE', message: '无效的工作区路径' };
  const payload = {
    version: 1,
    enabled: config?.enabled !== false,
    sources: Array.isArray(config?.sources) ? config.sources.slice(0, MAX_SOURCES_CONFIG) : []
  };
  atomicWriteFileSync(cfgPath, `${JSON.stringify(payload, null, 2)}\n`);
  return { ok: true, path: cfgPath, config: payload };
}

function collectProjectMarkdownFiles(rootPath, ctx, sourceMeta, out, seen, depth = 0, overBudget = null) {
  if (out.length >= MAX_PROJECT_DOC_FILES || depth > MAX_SCAN_DEPTH + 2) return;
  if (overBudget && overBudget()) return;
  const st = lstatSync(rootPath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink()) return;
  const realTarget = safeProjectRealpath(rootPath);
  if (!isInsideProjectRoot(ctx.realRoot, realTarget)) return;
  const relPath = normalizeSlashes(relative(ctx.realRoot, realTarget));
  if (relPath) {
    const excludes = [...DEFAULT_PROJECT_DOC_EXCLUDES, ...(sourceMeta.exclude || [])];
    if (excludes.some((g) => matchesGlobPath(relPath, g))) return;
  }

  if (st.isFile()) {
    if (extname(rootPath).toLowerCase() !== '.md') return;
    if (st.size <= 0 || st.size > MAX_PERSONAL_DOC_BYTES) return;
    const key = residentPathKey(rootPath);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({
      filePath: rootPath,
      relPath: relPath || basename(rootPath),
      key,
      mtimeMs: Math.round(st.mtimeMs),
      size: st.size,
      mode: sourceMeta.mode || 'auto',
      sensitive: Boolean(sourceMeta.sensitive),
      hosts: sourceMeta.hosts || [],
      sourceLabel: sourceMeta.label || ''
    });
    return;
  }
  if (!st.isDirectory()) return;
  let dirEntries;
  try {
    dirEntries = readdirSync(rootPath, { withFileTypes: true });
  } catch {
    return;
  }
  dirEntries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of dirEntries) {
    if (out.length >= MAX_PROJECT_DOC_FILES || (overBudget && overBudget())) break;
    if (!ent.name || ent.name.startsWith('.')) continue;
    if (ent.isSymbolicLink()) continue;
    const child = join(rootPath, ent.name);
    if (ent.isDirectory()) {
      collectProjectMarkdownFiles(child, ctx, sourceMeta, out, seen, depth + 1, overBudget);
    } else if (ent.isFile() && extname(ent.name).toLowerCase() === '.md') {
      collectProjectMarkdownFiles(child, ctx, sourceMeta, out, seen, depth + 1, overBudget);
    }
  }
}

const MEM_PROJECT_DISCOVER_CACHE = new Map();

export function discoverProjectDocFiles(workspaceRoot, opts = {}) {
  const overBudget = typeof opts.overBudget === 'function' ? opts.overBudget : null;
  if (overBudget && overBudget()) {
    return { enabled: false, workspaceRoot: '', wsHash: '', files: [], configuredSources: [], budgetAborted: true };
  }
  const rawRoot = String(workspaceRoot || '').trim();
  if (!rawRoot) return { enabled: false, workspaceRoot: '', wsHash: '', files: [], configuredSources: [] };

  // 零 realpathSync 快路径：未挂载共享/私有项目文档源的工作区 O(1) 立即返回，严守 Hook 热路径零冗余路径解析约束
  const preWsHash = typeof opts.wsHash === 'string' && /^[a-f0-9]{16}$/.test(opts.wsHash) ? opts.wsHash : '';
  const fastRoot = resolve(rawRoot);
  const sharedFast = opts.sharedConfigOverride || readSharedProjectDocsConfig(fastRoot);
  const privFast = opts.privateConfigOverride || (preWsHash ? readPrivateProjectDocsConfigByHash(preWsHash, opts) : null);
  if (privFast !== null) {
    const enabledFast = sharedFast.enabled !== false && privFast.enabled !== false;
    if (!enabledFast) return { enabled: false, workspaceRoot: fastRoot, wsHash: preWsHash, files: [], configuredSources: [] };
    if ((!sharedFast.sources || sharedFast.sources.length === 0) && (!privFast.sources || privFast.sources.length === 0)) {
      return { enabled: true, workspaceRoot: fastRoot, wsHash: preWsHash, files: [], configuredSources: [] };
    }
  }

  const ctx = resolveProjectRootAndHash(rawRoot);
  if (!ctx) return { enabled: false, workspaceRoot: '', wsHash: '', files: [], configuredSources: [] };
  const shared = opts.sharedConfigOverride || (fastRoot === ctx.normRoot ? sharedFast : readSharedProjectDocsConfig(ctx.normRoot));
  const priv = opts.privateConfigOverride || (privFast !== null && preWsHash === ctx.wsHash ? privFast : readPrivateProjectDocsConfigByHash(ctx.wsHash, opts));
  const enabled = shared.enabled !== false && priv.enabled !== false;
  if (!enabled) return { enabled: false, workspaceRoot: ctx.normRoot, wsHash: ctx.wsHash, files: [], configuredSources: [] };

  const rawSources = [
    ...(Array.isArray(shared.sources) ? shared.sources.map((s) => ({ raw: s, origin: 'shared' })) : []),
    ...(Array.isArray(priv.sources) ? priv.sources.map((s) => ({ raw: s, origin: 'private' })) : [])
  ];
  if (rawSources.length === 0) {
    return { enabled: true, workspaceRoot: ctx.normRoot, wsHash: ctx.wsHash, files: [], configuredSources: [] };
  }

  // Hook 热路径短 TTL 目录发现快照缓存，避免每次 PreInvocation 重复全树 lstat + realpath
  const canUseDiscoverCache = !opts.noCache && !opts.sharedConfigOverride && !opts.privateConfigOverride && Boolean(overBudget);
  const discoverKey = `${ctx.wsHash}::${JSON.stringify(rawSources)}`;
  const nowMs = Date.now();
  if (canUseDiscoverCache) {
    const hit = MEM_PROJECT_DISCOVER_CACHE.get(discoverKey);
    if (hit && (nowMs - hit.ts) < MEM_INDEX_CACHE_TTL_MS) {
      return hit.value;
    }
  }

  const configuredSources = [];
  const seenSources = new Set();
  const files = [];
  const seenFiles = new Set();

  for (const item of rawSources) {
    if (overBudget && overBudget()) break;
    const norm = normalizeProjectDocSource(item.raw, ctx.normRoot);
    if (!norm.ok) continue;
    const srcKey = norm.source.path.toLowerCase();
    if (seenSources.has(srcKey)) continue;
    seenSources.add(srcKey);
    configuredSources.push({ ...norm.source, origin: item.origin, resolvedPath: norm.resolvedPath, exists: norm.exists });
    if (!norm.source.enabled || !norm.exists) continue;
    collectProjectMarkdownFiles(norm.resolvedPath, ctx, norm.source, files, seenFiles, 0, overBudget);
  }

  const budgetAborted = Boolean(overBudget && overBudget());
  const result = { enabled: true, workspaceRoot: ctx.normRoot, wsHash: ctx.wsHash, files, configuredSources, budgetAborted };
  if (canUseDiscoverCache && !budgetAborted) {
    if (MEM_PROJECT_DISCOVER_CACHE.size > 32) MEM_PROJECT_DISCOVER_CACHE.clear();
    MEM_PROJECT_DISCOVER_CACHE.set(discoverKey, { ts: nowMs, value: result });
  }
  return result;
}

const MEM_PROJECT_INDEX_CACHE = new Map();

function readProjectDocsCache(cachePath) {
  try {
    const raw = readFileSyncWithRetry(cachePath, { maxRetries: 0 });
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.version !== PROJECT_DOCS_INDEX_VERSION || !parsed.files || typeof parsed.files !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * 加载项目级 L2 文档节级只读索引（按 mtime + size 增量缓存，文档改动自动保鲜；无挂载源时零写盘）
 */
export function loadProjectDocsIndex(workspaceRoot, opts = {}) {
  try {
    const normOpts = normalizeHomeOpts(opts);
    const overBudget = typeof normOpts.overBudget === 'function' ? normOpts.overBudget : null;
    if (overBudget && overBudget()) {
      return {
        enabled: false, workspaceRoot: '', wsHash: '', configuredSources: [], files: [], entries: [],
        fromCache: true, stats: { fileCount: 0, sectionCount: 0, pointerCount: 0, contentCount: 0 }
      };
    }
    const discovered = discoverProjectDocFiles(workspaceRoot, normOpts);
    if (!discovered.enabled || discovered.files.length === 0) {
      return {
        enabled: discovered.enabled,
        workspaceRoot: discovered.workspaceRoot,
        wsHash: discovered.wsHash,
        configuredSources: discovered.configuredSources,
        files: [],
        entries: [],
        fromCache: true,
        stats: { fileCount: 0, sectionCount: 0, pointerCount: 0, contentCount: 0 }
      };
    }

    const cachePath = normOpts.noCache ? '' : getProjectDocsCachePath(discovered.workspaceRoot, normOpts);
    const filesSig = discovered.files.map((f) => `${f.key}=${fileCacheSignature(f)}`).join('|');
    const memKey = `${discovered.wsHash}::${filesSig}`;
    const nowMs = Date.now();
    const memHit = !normOpts.noCache && MEM_PROJECT_INDEX_CACHE.get(memKey);
    let allEntries;
    let dirty = false;

    if (memHit && (nowMs - memHit.ts) < MEM_INDEX_CACHE_TTL_MS) {
      allEntries = memHit.entries;
    } else {
      const cached = cachePath ? readProjectDocsCache(cachePath) : null;
      const nextCacheFiles = {};
      allEntries = [];
      dirty = !cached || Object.keys(cached.files).length !== discovered.files.length;

      for (const f of discovered.files) {
        if (overBudget && overBudget()) break;
        const sig = fileCacheSignature(f);
        const hit = cached?.files?.[f.key];
        if (hit && hit.sig === sig && Array.isArray(hit.entries)) {
          nextCacheFiles[f.key] = hit;
          allEntries.push(...hit.entries);
          continue;
        }
        dirty = true;
        const read = readRuleFile(f.filePath, MAX_PERSONAL_DOC_BYTES);
        if (!read.exists || read.text === null) continue;
        const sections = parseMarkdownSections(read.text, f).map((sec) => ({
          ...sec,
          id: `projdoc:${sec.id.replace(/^pdoc:/, '')}`,
          relPath: f.relPath,
          docScope: 'project'
        }));
        nextCacheFiles[f.key] = { sig, filePath: f.filePath, relPath: f.relPath, entries: sections };
        allEntries.push(...sections);
      }

      const budgetExceeded = Boolean(overBudget && overBudget());
      if (!budgetExceeded && !normOpts.noCache) {
        if (MEM_PROJECT_INDEX_CACHE.size > 32) MEM_PROJECT_INDEX_CACHE.clear();
        MEM_PROJECT_INDEX_CACHE.set(memKey, { ts: nowMs, entries: allEntries });
      }
      if (dirty && !budgetExceeded && !normOpts.noWrite && cachePath && discovered.files.length > 0) {
        try {
          atomicWriteFileSync(cachePath, JSON.stringify({
            version: PROJECT_DOCS_INDEX_VERSION,
            builtAtMs: nowMs,
            files: nextCacheFiles
          }));
        } catch {
          // 缓存写入失败不影响内存返回
        }
      }
    }

    const host = opts.host ? resolveCurrentRuntimeHost(opts) : '';
    const platform = opts.platform || process.platform;
    const filtered = host ? allEntries.filter((e) => personalDocAllowsHost(e, host, platform)) : allEntries;
    let pointerCount = 0;
    let contentCount = 0;
    for (const e of filtered) {
      if (e.mode === 'pointer' || e.sensitive) pointerCount += 1;
      else contentCount += 1;
    }

    return {
      enabled: true,
      workspaceRoot: discovered.workspaceRoot,
      wsHash: discovered.wsHash,
      configuredSources: discovered.configuredSources,
      files: discovered.files,
      entries: filtered,
      fromCache: !dirty,
      stats: {
        fileCount: discovered.files.length,
        sectionCount: filtered.length,
        pointerCount,
        contentCount
      }
    };
  } catch {
    return {
      enabled: false, workspaceRoot: '', wsHash: '', configuredSources: [], files: [], entries: [],
      fromCache: false, stats: { fileCount: 0, sectionCount: 0, pointerCount: 0, contentCount: 0 }
    };
  }
}

/**
 * 面向 memory_search 的项目级 L2 文档多词加权检索
 */
export function searchProjectDocs(query, workspaceRoot, opts = {}) {
  const q = String(query || '').trim();
  if (!q || !workspaceRoot) return [];
  const limit = Math.max(1, Math.min(10, Math.trunc(Number(opts.limit) || 5)));
  const index = loadProjectDocsIndex(workspaceRoot, {
    ...opts,
    host: opts.host || resolveCurrentRuntimeHost(opts)
  });
  if (!index.enabled || index.entries.length === 0) return [];

  const qLow = q.toLowerCase();
  const tokens = tokenizeQuery(q);
  const scored = [];
  for (const e of index.entries) {
    const score = scoreDocEntryForQuery(e, qLow, tokens);
    if (score > 0) scored.push({ entry: e, score });
  }
  scored.sort((a, b) => (b.score - a.score) || String(a.entry.relPath || '').localeCompare(String(b.entry.relPath || '')) || a.entry.startLine - b.entry.startLine);
  return scored.slice(0, limit).map(({ entry }) => ({
    id: entry.id,
    title: entry.title,
    sectionPath: entry.sectionPath,
    relPath: entry.relPath || '',
    filePath: entry.filePath,
    startLine: entry.startLine,
    endLine: entry.endLine,
    mode: entry.mode,
    sensitive: entry.sensitive,
    snippet: entry.snippet,
    sourceLabel: entry.sourceLabel
  }));
}

/**
 * 渲染单条项目 L2 文档情境提醒（pointer 模式绝不暴露正文）
 */
export function renderProjectDocReminderBlock(entry, trigger = null, maxChars = 1200) {
  const locPath = entry.relPath || normalizeSlashes(entry.filePath);
  const location = `${locPath}#L${entry.startLine}-L${entry.endLine}`;
  const reason = trigger?.kind === 'command'
    ? `命令命中「${trigger.value}」`
    : trigger?.kind === 'path'
      ? `路径命中「${trigger.value}」`
      : trigger?.kind === 'error_category'
        ? `报错命中「${trigger.value}」`
        : '主题命中';

  if (entry.mode === 'pointer' || entry.sensitive) {
    return [
      `[项目文档指针] ${entry.sectionPath}（${reason}）`,
      `位置：${location}`,
      '说明：该节为项目按需参考指针，仅在确需该节具体规则或参数时按上述行段定点 read_file。'
    ].join('\n');
  }

  const body = safeTruncateChars(redactCredentialText(entry.body || entry.snippet || ''), maxChars);
  return [
    `[项目文档] ${entry.sectionPath}（${reason}，来源：${location}）`,
    body
  ].join('\n');
}

/**
 * 开局紧凑项目文档目录：
 * - <= 40 节：直接展示紧凑节名目录；
 * - > 40 节：自动上卷为「篇级摘要目录」（每篇 1 行，列前若干节名），适配 300–500+ 节大项目而不爆开局上下文
 */
export function renderProjectDocsSummaryLine(entries, {
  residentPaths = null,
  maxFlatSections = 40,
  maxDocs = 24,
  maxChars = 900
} = {}) {
  const visible = (Array.isArray(entries) ? entries : []).filter(
    (e) => e && !(residentPaths && residentPaths.has(residentPathKey(e.filePath)))
  );
  if (visible.length === 0) return '';

  const byDoc = new Map();
  for (const e of visible) {
    const key = e.relPath || normalizeSlashes(e.filePath);
    if (!byDoc.has(key)) byDoc.set(key, []);
    byDoc.get(key).push(e);
  }

  if (visible.length <= maxFlatSections) {
    const contentItems = visible.filter((e) => e.mode !== 'pointer' && !e.sensitive);
    const pointerItems = visible.filter((e) => e.mode === 'pointer' || e.sensitive);
    const lines = [
      `【天工项目文档索引】已挂载 ${byDoc.size} 篇 / ${visible.length} 节（按硬盘变更自动保鲜；用 memory_search 定位后按行段 read_file）：`
    ];
    if (contentItems.length > 0) {
      lines.push(renderGroupedLabelLine(`- 项目文档（${contentItems.length} 节）：`, contentItems, maxFlatSections, Math.floor(maxChars * 0.6)));
    }
    if (pointerItems.length > 0) {
      lines.push(renderGroupedLabelLine(`- 参考指针（${pointerItems.length} 节，按需定点读）：`, pointerItems, maxFlatSections, Math.floor(maxChars * 0.4)));
    }
    return lines.join('\n');
  }

  // 超阈值自动按篇级折叠
  const header = `【天工项目文档索引】已挂载 ${byDoc.size} 篇 / ${visible.length} 节（超 ${maxFlatSections} 节自动按篇折叠；用 memory_search 多词定位精确行段）：`;
  const lines = [header];
  let usedChars = header.length;
  let renderedDocs = 0;
  const docEntries = Array.from(byDoc.entries()).sort((a, b) => a[0].localeCompare(b[0]));

  for (const [docRel, secs] of docEntries) {
    const sampleLabels = [];
    const seenLbl = new Set();
    for (const s of secs) {
      const lbl = formatShortSectionLabel(s);
      const k = lbl.toLowerCase();
      if (!lbl || seenLbl.has(k)) continue;
      seenLbl.add(k);
      sampleLabels.push(lbl);
      if (sampleLabels.length >= 4) break;
    }
    const suffix = secs.length > sampleLabels.length ? '…' : '';
    const line = `- ${docRel}（${secs.length} 节：${sampleLabels.join(' / ')}${suffix}）`;
    if (renderedDocs >= maxDocs || (usedChars + line.length + 1) > maxChars) {
      lines.push(`- ……其余 ${docEntries.length - renderedDocs} 篇文档请直接通过 memory_search 检索定位`);
      break;
    }
    lines.push(line);
    usedChars += line.length + 1;
    renderedDocs += 1;
  }

  return lines.join('\n');
}

const MAX_PROJECT_MAP_ANCHOR_BYTES = 32 * 1024;
const PROJECT_MAP_SEMANTIC_START_MARK = '<!-- tg:semantic-start -->';
const PROJECT_MAP_SEMANTIC_END_MARK = '<!-- tg:semantic-end -->';

const CAPABILITY_SECTION_HEADING_RE = /^###\s*(?:业务能力路由|业务路由|业务主线|核心能力路由|Capability\s+Map)/i;

function extractProjectMapSummary(rawText) {
  const src = String(rawText || '').replace(/^\uFEFF/, '');
  if (!src.trim()) return { summary: '', hasUnfilledPlaceholder: false, capabilityTopics: [] };
  const sIdx = src.indexOf(PROJECT_MAP_SEMANTIC_START_MARK);
  const eIdx = src.indexOf(PROJECT_MAP_SEMANTIC_END_MARK);
  const body = (sIdx >= 0 && eIdx > sIdx)
    ? src.slice(sIdx + PROJECT_MAP_SEMANTIC_START_MARK.length, eIdx)
    : src;
  const hasUnfilledPlaceholder = /（待补充/.test(body);
  let summary = '';
  const capabilityTopics = [];
  let inCapabilitySection = false;
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('<!--')) continue;
    if (trimmed.startsWith('#')) {
      inCapabilitySection = CAPABILITY_SECTION_HEADING_RE.test(trimmed);
      continue;
    }
    if (trimmed.startsWith('|')) continue;
    if (/（待补充/.test(trimmed)) continue;
    if (inCapabilitySection) {
      const topicMatch = trimmed.match(/^[-*+]\s+\*\*([^*]{2,28})\*\*/);
      if (topicMatch) {
        const cleanTopic = topicMatch[1]
          .replace(/^\d+[.、)\]]\s*/, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 18);
        if (cleanTopic.length >= 2 && !capabilityTopics.includes(cleanTopic)) {
          capabilityTopics.push(cleanTopic);
        }
      }
    }
    if (!summary) {
      const cleaned = trimmed
        .replace(/^[-*+]\s+/, '')
        .replace(/^\*\*[^*]{1,24}\*\*\s*[：:]\s*/, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleaned.length >= 6) {
        summary = cleaned;
      }
    }
  }
  return { summary, hasUnfilledPlaceholder, capabilityTopics };
}

/**
 * 轻量只读加载当前工作区 L1 项目宏观地图锚点（零 SQLite、零 Git 子进程、全链路 Fail-Open）
 * 同时支持共享地图（.tiangong/project-map.md）与本机私有地图（~/.tiangong/state/projects/<wsHash>/project-map.md）
 */
export function loadProjectMapAnchor(workspaceRoot, opts = {}) {
  try {
    const rawRoot = String(workspaceRoot || '').trim();
    if (!rawRoot) return null;
    const normRoot = normalizeWorkspaceRoot(rawRoot, { collapseWorktree: true, requireExists: true });
    if (!normRoot) return null;
    const realRoot = safeProjectRealpath(normRoot);
    if (!realRoot) return null;
    const wsHash = String(opts.wsHash || '').trim() || computeWorkspaceHash(normRoot);
    const stateDir = getProjectStateDir(wsHash, opts);

    let hasLocalOnlyFlag = false;
    let localOnlyHint = false;
    let lastSyncedCommit = '';
    const wmPath = join(stateDir, 'project-sync.json');
    const wmRaw = readFileSyncWithRetry(wmPath, { maxRetries: 0 });
    if (wmRaw) {
      try {
        const wm = JSON.parse(wmRaw.replace(/^\uFEFF/, ''));
        if (wm && typeof wm === 'object') {
          if (typeof wm.localOnly === 'boolean') {
            hasLocalOnlyFlag = true;
            localOnlyHint = wm.localOnly;
          }
          lastSyncedCommit = typeof wm.lastSyncedCommit === 'string' ? wm.lastSyncedCommit.trim() : '';
        }
      } catch { /* ignore */ }
    }

    const sharedPath = getRepoTiangongPath(normRoot, 'projectMap');
    const privatePath = join(stateDir, 'project-map.md');
    const rawLogicalSharedPath = resolve(rawRoot, REPO_REL.projectMap);
    // 若 project-sync.json 已明确声明 localOnly，则仅查对应作用域，避免新模式尚未填实时静默回退旧模式并错配 lastSyncedCommit
    const candidates = hasLocalOnlyFlag
      ? (localOnlyHint
        ? [{ origin: 'private', path: privatePath, displayPath: normalizeSlashes(privatePath) }]
        : [{ origin: 'shared', path: sharedPath, displayPath: REPO_REL.projectMap }])
      : [
        { origin: 'shared', path: sharedPath, displayPath: REPO_REL.projectMap },
        { origin: 'private', path: privatePath, displayPath: normalizeSlashes(privatePath) }
      ];

    for (const cand of candidates) {
      if (!cand.path) continue;
      const st = lstatSync(cand.path, { throwIfNoEntry: false });
      if (!st || !st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size <= 0 || st.size > MAX_PROJECT_MAP_ANCHOR_BYTES) continue;
      const realCand = safeProjectRealpath(cand.path);
      if (!realCand) continue;
      if (cand.origin === 'shared' && !isInsideProjectRoot(realRoot, realCand)) continue;
      if (cand.origin === 'private' && unsafeMemoryPath(realCand)) continue;
      // 复用与 L2 同等级的 readRuleFile（含 O_NOFOLLOW、fstat 一致性与严格 UTF-8 解码）
      const read = readRuleFile(realCand, MAX_PROJECT_MAP_ANCHOR_BYTES);
      if (!read.exists || read.text === null) continue;
      const rawText = read.text;
      const { summary, hasUnfilledPlaceholder, capabilityTopics } = extractProjectMapSummary(rawText);
      // 尚未填实语义区的纯空壳地图不送达，避免污染开局上下文
      if (hasUnfilledPlaceholder && !summary) continue;
      const rawSummary = summary ? redactCredentialText(summary) : '';
      const safeSummary = rawSummary.length > 110
        ? `${rawSummary.slice(0, 109).replace(/[，、；：,\s]+$/, '')}…`
        : rawSummary;
      const safeTopics = (capabilityTopics || [])
        .map((t) => redactCredentialText(t).trim().slice(0, 18))
        .filter((t) => t.length >= 2)
        .slice(0, 20);
      const matchPaths = [realCand];
      if (cand.origin === 'shared' && rawLogicalSharedPath && rawLogicalSharedPath !== realCand) {
        matchPaths.push(rawLogicalSharedPath);
      }
      return {
        filePath: realCand,
        matchPaths,
        displayPath: cand.displayPath,
        origin: cand.origin,
        summary: safeSummary,
        capabilityTopics: safeTopics,
        lastSyncedCommit: lastSyncedCommit.slice(0, 8),
        semanticPending: hasUnfilledPlaceholder
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * 渲染开局 L1 项目地图极薄索引行（1 行按需 read_file 指针；已常驻进 AGENTS.md 时自动去重跳过）
 */
export function renderProjectMapAnchorLine(anchor, { residentPaths = null } = {}) {
  if (!anchor || !anchor.filePath) return '';
  if (residentPaths) {
    const checkList = Array.isArray(anchor.matchPaths) && anchor.matchPaths.length > 0
      ? anchor.matchPaths
      : [anchor.filePath];
    if (checkList.some((p) => p && residentPaths.has(residentPathKey(p)))) return '';
  }
  const originTag = anchor.origin === 'private' ? '（本机私有）' : '';
  const commitTag = anchor.lastSyncedCommit ? `，基线 ${anchor.lastSyncedCommit}` : '';
  const allTopics = (Array.isArray(anchor.capabilityTopics) ? anchor.capabilityTopics : [])
    .map((t) => String(t || '').trim())
    .filter(Boolean);
  const topics = [];
  let topicsLen = 0;
  for (const clean of allTopics) {
    const nextLen = topicsLen + (topics.length > 0 ? 1 : 0) + clean.length;
    if (nextLen > 120 && topics.length > 0) break;
    topics.push(clean);
    topicsLen = nextLen;
  }
  const moreSuffix = allTopics.length > topics.length ? ` 等${allTopics.length}项` : '';
  const routeLabel = topics.length > 0
    ? `业务路由（${topics.join('/')}${moreSuffix}）按需 read_file`
    : '架构骨架与模块边界按需 read_file';
  if (anchor.summary) {
    return `【天工项目地图 L1】${anchor.summary}｜${routeLabel}：${anchor.displayPath}${originTag}${commitTag}`;
  }
  return `【天工项目地图 L1】已建档（${routeLabel}：${anchor.displayPath}${originTag}${commitTag}）`;
}
