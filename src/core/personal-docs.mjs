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
import { lstatSync, readdirSync } from 'node:fs';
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

export const PERSONAL_DOCS_INDEX_VERSION = 2;
const MAX_SCAN_DEPTH = 4;
const MAX_PERSONAL_DOC_FILES = 80;
const MAX_PERSONAL_DOC_BYTES = 256 * 1024;
const MAX_KEYWORDS_PER_SECTION = 12;
const MAX_PATHS_PER_SECTION = 8;
const MAX_COMMANDS_PER_SECTION = 6;
const MAX_SECTION_SNIPPET_CHARS = 180;
const MAX_SECTION_BODY_CHARS = 1800;
const MAX_SOURCES_CONFIG = 24;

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
  const tokens = raw.split(/[\s,，;；/\\|]+/).filter((t) => t.length >= 2);
  if (tokens.length === 0 && raw.length >= 1) return [raw];
  return Array.from(new Set(tokens)).slice(0, 8);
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
    const titleLow = e.title.toLowerCase();
    const pathLow = e.sectionPath.toLowerCase();
    const kwLows = e.keywords.map((k) => k.toLowerCase());
    const bodyLow = e.mode === 'pointer' ? '' : e.body.toLowerCase();
    let score = 0;

    if (titleLow.includes(qLow)) score += 60;
    else if (pathLow.includes(qLow)) score += 45;
    if (kwLows.some((k) => k === qLow || k.includes(qLow) || (qLow.length >= 4 && qLow.includes(k) && k.length >= 3))) {
      score += 35;
    }
    if (bodyLow && bodyLow.includes(qLow)) score += 20;

    if (tokens.length > 1) {
      let matched = 0;
      for (const tok of tokens) {
        if (pathLow.includes(tok) || kwLows.some((k) => k.includes(tok)) || (bodyLow && bodyLow.includes(tok))) {
          matched += 1;
        }
      }
      if (matched === tokens.length) score += 30 + matched * 5;
      else if (matched >= 2) score += matched * 10;
    }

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
