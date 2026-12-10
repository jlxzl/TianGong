/**
 * 天工（TianGong）上下文洞察模块共享契约与纯工具底座（零第三方依赖）
 *
 * 本文件冻结 Wave 1 四个后端模块导出签名及 5 个 `insights.*` RPC 请求/响应契约，
 * 与 `src/ui/insights-types.ts` 保持一一对应，严禁私自破坏字段名或枚举值。
 *
 * ============================================================================
 * 一、Wave 1 后端模块导出签名契约（均位于 `src/core/`，零第三方依赖、全链路 Fail-Open）
 * ============================================================================
 *
 * 1. `src/core/prefix-fingerprint.mjs`（缓存重建文件级归因指纹引擎）
 *    - `getPrefixFingerprintPath(dataDir?) => string`
 *    - `scanPrefixFingerprintsOnce({ dataDir?, appDataDir?, workspaceRoots?, now? }) => { ok, changed, newChanges, snapshot, breakdown }`
 *    - `estimateLocalPrefixBreakdown({ appDataDir?, workspaceRoot? }) => LocalPrefixBreakdown`
 *    - `findPrefixChangeBetween(startMs, endMs, { dataDir?, workspaceRoot? }?) => PrefixChangeItem[]`
 *    - `classifyCacheDrop({ prevGen, currGen, prevTsMs, currTsMs, idleMinutes?, transcriptSignals?, prefixChanges?, minDropCtxTokens? }) => CacheDropAttribution`
 *
 * 2. `src/core/context-ledger.mjs`（跨会话增量账本）
 *    - `getContextLedgerPath(dataDir?) => string`
 *    - `scanContextLedgerOnce({ dataDir?, appDataDir?, now?, maxScanFiles?, activeWindowMs? }) => { ok, scannedFiles, newRecords, changed, updatedAt }`
 *    - `queryInsightsOverview(params?, { dataDir?, appDataDir?, now? }?) => InsightsOverviewResponse`
 *    - `startContextLedgerMonitor({ dataDir?, appDataDir?, intervalMs?, initialDelayMs?, onUpdate? }) => { stop: () => void, triggerNow: () => void }`
 *
 * 3. `src/core/session-detail.mjs`（单会话按需明细解析器）
 *    - `readSessionDetail(conversationId, { dataDir?, appDataDir?, granularity?, forceRefresh?, now? }?) => InsightsSessionResponse`
 *    - `readSessionStepDetail(conversationId, stepIndex, { appDataDir?, includeFull? }?) => InsightsStepDetailResponse`
 *    - `previewSessionFile({ conversationId, filePath, workspaceRoot?, appDataDir? }) => InsightsPreviewFileResponse`
 *
 * 4. `src/core/fleet-view.mjs`（多 Agent 家族聚合器）
 *    - `readSessionFleet(conversationId, { dataDir?, appDataDir?, forceRefresh?, now? }?) => InsightsFleetResponse`
 *
 * ============================================================================
 * 二、`insights.*` RPC 请求与响应契约（经由 Sidecar CDP Bridge 路由）
 * ============================================================================
 *
 * 1. `insights.overview`
 *    - Request:  { range?: '1d'|'7d'|'30d', date?: 'YYYY-MM-DD', workspace?: string, query?: string, sort?: 'recent'|'tokens'|'context'|'drops'|'cost', page?: number, pageSize?: number, forceRefresh?: boolean }
 *    - Response: { schemaVersion, updatedAt, range, selectedDate, selectedWorkspace, query, sort, kpi, dailySeries, heatmapDays, topSkills, topTools, topCommands, models, composition, workspaces, sessions, totalSessions, page, pageSize }
 *
 * 2. `insights.session`
 *    - Request:  { conversationId: string, granularity?: 'step'|'turn', forceRefresh?: boolean }
 *    - Response: { schemaVersion, found, meta, stats, composition, timeline, events, steps, fileActivity, commandActivity, available: { hasDb, hasTranscript, hasFullTranscript } }
 *
 * 3. `insights.stepDetail`
 *    - Request:  { conversationId: string, stepIndex: number, includeFull?: boolean }
 *    - Response: { schemaVersion, found, conversationId, stepIndex, stepType, category, role, status, tsMs, durationMs, model, text, thinking, toolCalls, toolOutput, media, truncated, source, tokens }
 *
 * 4. `insights.fleet`
 *    - Request:  { conversationId: string, forceRefresh?: boolean }
 *    - Response: { schemaVersion, found, anchorConversationId, rootConversationId, hasSwarmPlan, swarmPlanPath, summary, members, edges, tasks, swimlanes, messages }
 *
 * 5. `insights.previewFile`
 *    - Request:  { conversationId: string, filePath: string, workspaceRoot?: string }
 *    - Response: { schemaVersion, ok, error?, code?, path, displayPath, name, kind, language, mimeType, bytes, truncated, content?, dataUrl?, lineCount? }
 */

export const INSIGHTS_SCHEMA_VERSION = 1;
export const PREFIX_FINGERPRINT_VERSION = 1;
export const CONTEXT_LEDGER_VERSION = 1;

export const INSIGHTS_RPC_METHODS = Object.freeze({
  overview: 'insights.overview',
  session: 'insights.session',
  stepDetail: 'insights.stepDetail',
  fleet: 'insights.fleet',
  previewFile: 'insights.previewFile',
  sessionDelta: 'insights.sessionDelta',
  sessionHistory: 'insights.sessionHistory',
  sessionOverviewCard: 'insights.sessionOverviewCard',
  searchSessions: 'insights.searchSessions',
  searchStatus: 'insights.searchStatus'
});

export const SESSION_SEARCH_SOURCES = Object.freeze(['antigravity', 'claude']);
export const SESSION_SEARCH_ROLES = Object.freeze(['user', 'assistant', 'command', 'error']);
export const SESSION_SEARCH_QUERY_MIN_CHARS = 1;
export const SESSION_SEARCH_QUERY_MAX_CHARS = 200;
export const SESSION_SEARCH_DEFAULT_LIMIT = 30;
export const SESSION_SEARCH_MAX_LIMIT = 100;

export const INSIGHTS_RANGES = Object.freeze(['cycle', 'prev_cycle', '1d', '7d', '30d']);
export const INSIGHTS_SORTS = Object.freeze(['recent', 'tokens', 'context', 'drops', 'cost']);
export const INSIGHTS_COVERAGE_MODES = Object.freeze(['all', 'active', 'archived']);
export const OVERVIEW_PICK_FIELDS = Object.freeze(['skill', 'tool', 'command', 'model', 'category']);
export const TIMELINE_OVERLAY_METRICS = Object.freeze(['none', 'duration', 'tps', 'cache']);
export const DELTA_BASE_MODES = Object.freeze(['step', 'turn']);
export const TOOL_SORT_MODES = Object.freeze(['size', 'count', 'name']);
export const FILE_SORT_MODES = Object.freeze(['count', 'lines', 'latest', 'path', 'name']);
export const CONTEXT_PLACEMENT_MODES = Object.freeze(['all', 'tab', 'sidebar', 'hide']);
export const ACCOUNT_EMAIL_PRIVACY_MODES = Object.freeze(['auto', 'mask', 'show']);
export const NUMBER_FORMAT_MODES = Object.freeze(['en', 'zh']);
export const AUTO_OVERVIEW_STEPS_OPTIONS = Object.freeze([0, 100, 200, 300]);
export const SESSION_HISTORY_PARTS = Object.freeze(['steps', 'events', 'files', 'commands']);

export const MAX_PREVIEW_FILE_BYTES = 512 * 1024;
export const MAX_PREVIEW_IMAGE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_IMAGE_FALLBACK_TOKENS = 1200;

export const CACHE_DROP_CAUSES = Object.freeze([
  'prefix_rule_changed',
  'prefix_skill_changed',
  'prefix_plugin_changed',
  'prefix_mcp_changed',
  'settings_change',
  'compaction',
  'idle_ttl',
  'server_restart',
  'image_attachment',
  'upstream_eviction',
  'first_switch',
  'fork_cold_start'
]);

/**
 * 统一权威集合：已明确归因/可解释的缓存重建诱因（不计入“异常掉缓存”）
 * 仅排除本机全部可解释因素后的 `upstream_eviction` 属于异常掉缓存。
 */
export const EXPECTED_CACHE_DROP_CAUSES = Object.freeze([
  'first_switch',
  'fork_cold_start',
  'server_restart',
  'compaction',
  'settings_change',
  'idle_ttl',
  'prefix_rule_changed',
  'prefix_skill_changed',
  'prefix_plugin_changed',
  'prefix_mcp_changed',
  'image_attachment'
]);

const EXPECTED_DROP_CAUSE_SET = new Set(EXPECTED_CACHE_DROP_CAUSES);

export function isExpectedCacheDropCause(cause) {
  return typeof cause === 'string' && EXPECTED_DROP_CAUSE_SET.has(cause);
}

export const CACHE_DROP_LABELS = Object.freeze({
  prefix_rule_changed: '规则文件变更',
  prefix_skill_changed: '技能清单变更',
  prefix_plugin_changed: '插件启停变更',
  prefix_mcp_changed: 'MCP 配置变更',
  settings_change: '会话设置变更',
  compaction: '上下文压缩',
  idle_ttl: '闲置超缓存 TTL',
  server_restart: '服务端重启',
  image_attachment: '新增图片附件',
  upstream_eviction: '上游驱逐或重试',
  first_switch: '首次切模型冷启动',
  fork_cold_start: '会话分叉冷启动'
});

export const CONTEXT_CATEGORY_META = Object.freeze([
  Object.freeze({ key: 'prefixLocal', label: '本机规则与插件前缀', tone: 'indigo' }),
  Object.freeze({ key: 'prefixHost', label: '宿主内置底座', tone: 'slate' }),
  Object.freeze({ key: 'user', label: '用户消息', tone: 'blue' }),
  Object.freeze({ key: 'system', label: '系统注入', tone: 'amber' }),
  Object.freeze({ key: 'skills', label: '技能注入', tone: 'violet' }),
  Object.freeze({ key: 'thinking', label: '思考推理', tone: 'purple' }),
  Object.freeze({ key: 'answer', label: '助手回答', tone: 'emerald' }),
  Object.freeze({ key: 'tools', label: '工具调用与返回', tone: 'cyan' }),
  Object.freeze({ key: 'media', label: '图片附件', tone: 'rose' }),
  Object.freeze({ key: 'free', label: '剩余窗口', tone: 'muted' })
]);

export const INSIGHTS_EVENT_TYPES = Object.freeze([
  'cache_drop',
  'compaction',
  'model_switch',
  'skill_load',
  'subagent_spawn',
  'prefix_change',
  'settings_change',
  'fork_branch'
]);

export const INSIGHTS_EVENT_LABELS = Object.freeze({
  cache_drop: '缓存重建',
  compaction: '上下文压缩',
  model_switch: '模型切换',
  skill_load: '技能加载',
  subagent_spawn: '子代理派生',
  prefix_change: '前缀配置变更',
  settings_change: '会话设置变更',
  fork_branch: '会话分叉起点'
});

const RANGE_SET = new Set(INSIGHTS_RANGES);
const SORT_SET = new Set(INSIGHTS_SORTS);

// 覆盖中日韩统一表意文字、扩展 A、标点、假名、谚文及全角字符
const CJK_CHAR_REGEX = /[\u3000-\u303F\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/g;

function safeDecodeUriComponent(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function normalizeDecodedPath(rawPath) {
  let normalized = String(rawPath || '').replace(/\\/g, '/');
  // 归一化 /d:/foo 为 D:/foo
  const leadingSlashDrive = normalized.match(/^\/([A-Za-z]):(\/.*|$)/);
  if (leadingSlashDrive) {
    normalized = `${leadingSlashDrive[1].toUpperCase()}:${leadingSlashDrive[2] || '/'}`;
  } else {
    const plainDrive = normalized.match(/^([A-Za-z]):(\/.*|$)/);
    if (plainDrive) {
      normalized = `${plainDrive[1].toUpperCase()}:${plainDrive[2] || '/'}`;
    }
  }

  // 合并非 UNC 起始位置的重复斜杠
  if (normalized.startsWith('//')) {
    normalized = '//' + normalized.slice(2).replace(/\/{2,}/g, '/');
  } else {
    normalized = normalized.replace(/\/{2,}/g, '/');
  }

  // 去掉末尾多余斜杠（保留根路径 "/" 与盘符根 "C:/"）
  if (normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, '');
  }
  return normalized;
}

function extractPathBasename(normalizedPath) {
  if (!normalizedPath) return '';
  if (normalizedPath === '/') return '/';
  const driveRoot = normalizedPath.match(/^([A-Za-z]:)\/?$/);
  if (driveRoot) return driveRoot[1];
  const segments = normalizedPath.split('/').filter(Boolean);
  return segments.length > 0 ? segments[segments.length - 1] : normalizedPath;
}

/**
 * 估算文本 Token 数（CJK 字符 * 1.15 + 其余字符 / 3.8，向上取整）
 */
export function estimateTextTokens(text) {
  if (text === null || text === undefined) return 0;
  const s = typeof text === 'string' ? text : String(text);
  if (!s) return 0;
  const matches = s.match(CJK_CHAR_REGEX);
  const cjkCount = matches ? matches.length : 0;
  const otherCount = Math.max(0, s.length - cjkCount);
  return Math.ceil(cjkCount * 1.15 + otherCount / 3.8);
}

/**
 * 将 file:///、vscode-remote:// 或本地路径归一化为 { name, path }
 */
export function parseWorkspaceUri(uri) {
  if (typeof uri !== 'string') return { name: '', path: '' };
  const trimmed = uri.trim();
  if (!trimmed) return { name: '', path: '' };

  if (/^file:\/\//i.test(trimmed)) {
    let rest = trimmed.replace(/^file:\/\//i, '');
    if (/^localhost\//i.test(rest)) {
      rest = rest.slice('localhost'.length);
    }
    let decoded;
    if (rest.startsWith('/')) {
      decoded = safeDecodeUriComponent(rest);
    } else {
      // UNC 共享路径（file://server/share/dir）
      decoded = '//' + safeDecodeUriComponent(rest);
    }
    const normalized = normalizeDecodedPath(decoded);
    return {
      name: extractPathBasename(normalized),
      path: normalized
    };
  }

  if (/^vscode-remote:\/\//i.test(trimmed)) {
    const rest = trimmed.replace(/^vscode-remote:\/\//i, '');
    const slashIdx = rest.indexOf('/');
    if (slashIdx < 0) {
      const authority = safeDecodeUriComponent(rest);
      return { name: authority, path: '' };
    }
    const remotePath = safeDecodeUriComponent(rest.slice(slashIdx));
    const normalized = normalizeDecodedPath(remotePath);
    return {
      name: extractPathBasename(normalized),
      path: normalized
    };
  }

  const normalized = normalizeDecodedPath(trimmed);
  return {
    name: extractPathBasename(normalized),
    path: normalized
  };
}

/**
 * 校验并归一化洞察时间范围（cycle / prev_cycle / 1d / 7d / 30d），非法值回退默认值
 */
export function sanitizeInsightsRange(v, fallback = 'cycle') {
  const safeFallback = RANGE_SET.has(fallback) ? fallback : 'cycle';
  if (typeof v !== 'string') return safeFallback;
  const key = v.trim().toLowerCase();
  return RANGE_SET.has(key) ? key : safeFallback;
}

/**
 * 校验并归一化洞察会话排序键（recent / tokens / context / drops / cost），非法值回退默认值
 */
export function sanitizeInsightsSort(v, fallback = 'recent') {
  const safeFallback = SORT_SET.has(fallback) ? fallback : 'recent';
  if (typeof v !== 'string') return safeFallback;
  const key = v.trim().toLowerCase();
  return SORT_SET.has(key) ? key : safeFallback;
}

/**
 * 严格整数范围钳位（拒绝 null / undefined / boolean / 空串 / 对象 / 数组 / Symbol / NaN）
 */
export function clampInt(v, fallback, min, max) {
  if (
    v === null ||
    v === undefined ||
    typeof v === 'boolean' ||
    typeof v === 'symbol' ||
    typeof v === 'object' ||
    (typeof v === 'string' && v.trim() === '')
  ) {
    return fallback;
  }
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

/**
 * 将毫秒时间戳格式化为本地时区 YYYY-MM-DD 日期桶键；非法时间戳返回空串
 */
export function formatLocalDateKey(tsMs) {
  let ms;
  if (tsMs instanceof Date) {
    ms = tsMs.getTime();
  } else if (typeof tsMs === 'number') {
    ms = tsMs;
  } else if (typeof tsMs === 'string' && tsMs.trim() !== '') {
    ms = Number(tsMs);
  } else {
    return '';
  }
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const yyyy = String(d.getFullYear()).padStart(4, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

const SHELL_COMMAND_WRAPPERS = new Set([
  'env',
  'sudo',
  'doas',
  'command',
  'exec',
  'time',
  'nohup',
  'nice',
  'stdbuf',
  'timeout'
]);
const WRAPPER_VALUE_FLAGS = new Set(['-u', '-g', '-C', '-S', '-n', '-s', '-k', '-f', '-o', '-i', '-e']);

/**
 * 解包被 JSON 字符串化或双层引号包裹的标量/对象字符串
 */
export function unwrapJsonString(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (!trimmed) return '';
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}'))
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return val;
    }
  }
  return val;
}

function normalizeProgramName(token) {
  if (!token || typeof token !== 'string') return '';
  let clean = token.trim().replace(/^['"]|['"]$/g, '');
  if (!clean) return '';
  const sepIdx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  if (sepIdx >= 0) clean = clean.slice(sepIdx + 1);
  clean = clean.replace(/\.(?:exe|cmd|bat|ps1|sh)$/i, '');
  clean = clean.replace(/[;,]+$/, '').trim().toLowerCase();
  if (!clean || /^[;|&<>()]+$/.test(clean)) return '';
  return clean;
}

function stripLeadingControlSegments(cmd) {
  let rest = cmd.trimStart();
  for (let i = 0; i < 8; i++) {
    // 剥离 PowerShell 调用前缀 &
    if (rest.startsWith('&') && !rest.startsWith('&&')) {
      rest = rest.slice(1).trimStart();
      continue;
    }
    // 剥离 PowerShell 变量赋值 $env:KEY=...; 或 $var=...;
    const pwshAssign = /^\$(?:env:)?[A-Za-z_][A-Za-z0-9_]*(?::[A-Za-z0-9_]+)?\s*=\s*(?:"[^"]*"|'[^']*'|[^\s;]+)\s*;\s*/i.exec(rest);
    if (pwshAssign) {
      rest = rest.slice(pwshAssign[0].length).trimStart();
      continue;
    }
    // 剥离前导 cd / Set-Location 目录切换段（后接 && 或 ;）
    const cdMatch = /^(?:cd|Set-Location|sl)\s+(?:-Path\s+|-LiteralPath\s+|-[PL]\s+)?(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/i.exec(rest);
    if (cdMatch) {
      rest = rest.slice(cdMatch[0].length).trimStart();
      continue;
    }
    // 剥离 Unix 风格前导环境变量 FOO=bar BAZ="x y"
    const envAssign = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)\s+/.exec(rest);
    if (envAssign) {
      rest = rest.slice(envAssign[0].length).trimStart();
      continue;
    }
    break;
  }
  return rest;
}

function readNextCommandToken(text) {
  const trimmed = text.trimStart();
  if (!trimmed) return null;
  const first = trimmed[0];
  if (first === '"' || first === "'") {
    const closeIdx = trimmed.indexOf(first, 1);
    if (closeIdx > 0) {
      return {
        token: trimmed.slice(1, closeIdx),
        rest: trimmed.slice(closeIdx + 1)
      };
    }
  }
  // 兼容 Windows 未加引号的含空格可执行路径（如 C:\Program Files\nodejs\node.exe）
  const winExeMatch = /^([A-Za-z]:[\\/][^;|&]*?\.(?:exe|cmd|bat|ps1))(?=\s|[;|&]|$)/i.exec(trimmed);
  if (winExeMatch) {
    return {
      token: winExeMatch[1],
      rest: trimmed.slice(winExeMatch[0].length)
    };
  }
  const match = /^([^\s;|&]+)/.exec(trimmed);
  if (!match) return null;
  return {
    token: match[1],
    rest: trimmed.slice(match[0].length)
  };
}

/**
 * 从命令行文本中提取规范化命令程序名（剥离环境变量、cd 前缀、包装器与路径前缀）
 */
export function extractCommandProgram(rawCommand) {
  const unwrapped = unwrapJsonString(rawCommand);
  if (typeof unwrapped !== 'string') return '';
  let rest = stripLeadingControlSegments(unwrapped);
  if (!rest) return '';

  for (let guard = 0; guard < 12; guard++) {
    rest = stripLeadingControlSegments(rest);
    const parsed = readNextCommandToken(rest);
    if (!parsed) return '';
    const prog = normalizeProgramName(parsed.token);
    if (!prog) return '';

    if (SHELL_COMMAND_WRAPPERS.has(prog)) {
      let inner = parsed.rest.trimStart();
      // 跳过包装器自身参数及环境变量
      for (let argGuard = 0; argGuard < 10; argGuard++) {
        inner = stripLeadingControlSegments(inner);
        const flagToken = readNextCommandToken(inner);
        if (!flagToken) break;
        if (flagToken.token === '--') {
          inner = flagToken.rest.trimStart();
          continue;
        }
        if (flagToken.token.startsWith('-')) {
          inner = flagToken.rest.trimStart();
          if (!flagToken.token.includes('=') && WRAPPER_VALUE_FLAGS.has(flagToken.token)) {
            const valToken = readNextCommandToken(inner);
            if (valToken) inner = valToken.rest.trimStart();
          }
          continue;
        }
        if (prog === 'timeout' && /^\d+[smhd]?$/i.test(flagToken.token)) {
          inner = flagToken.rest.trimStart();
          continue;
        }
        break;
      }
      if (inner) {
        rest = inner;
        continue;
      }
    }
    return prog;
  }
  return '';
}

const CONV_CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;
const CONV_FORBIDDEN_CHARS_REGEX = /[<>:"/\\|?*]/;
const CONV_WIN_RESERVED_REGEX = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/**
 * 校验会话标识安全性（拦截控制字符、首尾空白、路径穿越、Windows 非法字符/尾部点空格及保留设备名）
 */
export function isSafeConversationId(conversationId) {
  if (typeof conversationId !== 'string') return false;
  if (CONV_CONTROL_CHAR_REGEX.test(conversationId)) return false;
  const trimmed = conversationId.trim();
  if (!trimmed || trimmed !== conversationId || trimmed.length > 160) return false;
  if (trimmed === '.' || trimmed === '..' || trimmed.includes('..')) return false;
  if (CONV_FORBIDDEN_CHARS_REGEX.test(trimmed)) return false;
  if (/[ .]$/.test(trimmed)) return false;
  if (CONV_WIN_RESERVED_REGEX.test(trimmed)) return false;
  return true;
}

const COVERAGE_SET = new Set(INSIGHTS_COVERAGE_MODES);
const PICK_FIELD_SET = new Set(OVERVIEW_PICK_FIELDS);
const DATE_KEY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 校验 YYYY-MM-DD 日期键，非法返回空串
 */
export function sanitizeDateKey(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!DATE_KEY_REGEX.test(trimmed)) return '';
  const [y, m, d] = trimmed.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return '';
  return trimmed;
}

/**
 * 校验并归一化会话覆盖模式（all / active / archived）
 */
export function sanitizeInsightsCoverage(v, fallback = 'all') {
  const safeFallback = COVERAGE_SET.has(fallback) ? fallback : 'all';
  if (typeof v !== 'string') return safeFallback;
  const key = v.trim().toLowerCase();
  return COVERAGE_SET.has(key) ? key : safeFallback;
}

/**
 * 校验并归一化 Overview 精确反查 pick（skill / tool / command / model / category）
 */
export function sanitizeOverviewPick(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const field = typeof raw.field === 'string' ? raw.field.trim().toLowerCase() : '';
  const value = typeof raw.value === 'string' ? raw.value.trim() : '';
  if (!PICK_FIELD_SET.has(field) || !value) return null;
  return { field, value };
}

/**
 * 从二进制头部字节解析 PNG / JPEG / GIF / WEBP 像素尺寸（零外部依赖、纯字节读取）
 */
export function parseImageDimensionsFromBuffer(buf) {
  if (!buf || typeof buf.length !== 'number' || buf.length < 12) return null;
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const len = u8.length;

  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR 宽高位于偏移 16..23 (大端)
  if (
    len >= 24 &&
    u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47 &&
    u8[4] === 0x0d && u8[5] === 0x0a && u8[6] === 0x1a && u8[7] === 0x0a
  ) {
    const width = ((u8[16] << 24) | (u8[17] << 16) | (u8[18] << 8) | u8[19]) >>> 0;
    const height = ((u8[20] << 24) | (u8[21] << 16) | (u8[22] << 8) | u8[23]) >>> 0;
    return width > 0 && height > 0 ? { width, height, format: 'png' } : null;
  }

  // GIF: GIF87a / GIF89a, 宽高位于偏移 6..9 (小端)
  if (len >= 10 && u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x38) {
    const width = u8[6] | (u8[7] << 8);
    const height = u8[8] | (u8[9] << 8);
    return width > 0 && height > 0 ? { width, height, format: 'gif' } : null;
  }

  // WEBP: RIFF....WEBP
  if (
    len >= 30 &&
    u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46 &&
    u8[8] === 0x57 && u8[9] === 0x45 && u8[10] === 0x42 && u8[11] === 0x50
  ) {
    const chunk = String.fromCharCode(u8[12], u8[13], u8[14], u8[15]);
    if (chunk === 'VP8X' && len >= 30) {
      const width = 1 + (u8[24] | (u8[25] << 8) | (u8[26] << 16));
      const height = 1 + (u8[27] | (u8[28] << 8) | (u8[29] << 16));
      return width > 0 && height > 0 ? { width, height, format: 'webp' } : null;
    }
    if (chunk === 'VP8 ' && len >= 30 && u8[23] === 0x9d && u8[24] === 0x01 && u8[25] === 0x2a) {
      const width = (u8[26] | (u8[27] << 8)) & 0x3fff;
      const height = (u8[28] | (u8[29] << 8)) & 0x3fff;
      return width > 0 && height > 0 ? { width, height, format: 'webp' } : null;
    }
    if (chunk === 'VP8L' && len >= 25 && u8[20] === 0x2f) {
      const b0 = u8[21];
      const b1 = u8[22];
      const b2 = u8[23];
      const b3 = u8[24];
      const width = 1 + (b0 | ((b1 & 0x3f) << 8));
      const height = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
      return width > 0 && height > 0 ? { width, height, format: 'webp' } : null;
    }
  }

  // JPEG: FF D8，扫描 SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF11 / SOF13..SOF15
  if (len >= 4 && u8[0] === 0xff && u8[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < len) {
      if (u8[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      while (offset < len && u8[offset] === 0xff) offset += 1;
      if (offset >= len) break;
      const marker = u8[offset];
      offset += 1;
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > len) break;
      const segLen = (u8[offset] << 8) | u8[offset + 1];
      if (segLen < 2 || offset + segLen > len) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7 && offset + 7 <= len) {
        const height = (u8[offset + 3] << 8) | u8[offset + 4];
        const width = (u8[offset + 5] << 8) | u8[offset + 6];
        return width > 0 && height > 0 ? { width, height, format: 'jpeg' } : null;
      }
      offset += segLen;
    }
  }

  return null;
}

/**
 * 按视觉网格像素尺寸估算图片 Token 占用（参考现代多模态 768px/258-token 瓦片与 patch 缩放规则；缺省宽高回退 1200）
 */
export function estimateImageTokensByDimensions(width, height, fallback = DEFAULT_IMAGE_FALLBACK_TOKENS) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return fallback;
  }
  if (w <= 384 && h <= 384) return 258;
  const maxEdge = Math.max(w, h);
  let scaledW = w;
  let scaledH = h;
  if (maxEdge > 3072) {
    const scale = 3072 / maxEdge;
    scaledW = Math.max(1, Math.round(w * scale));
    scaledH = Math.max(1, Math.round(h * scale));
  }
  const tilesX = Math.max(1, Math.ceil(scaledW / 768));
  const tilesY = Math.max(1, Math.ceil(scaledH / 768));
  return Math.min(4128, Math.max(258, tilesX * tilesY * 258));
}

/**
 * 推导工具来源标签（内置工具 / MCP:<server> / 插件:<plugin>）
 */
export function resolveToolSourceLabel(toolName, { mcpServers = null, pluginMcpMap = null } = {}) {
  const raw = typeof toolName === 'string' ? toolName.trim() : '';
  if (!raw) return '内置';
  const lower = raw.toLowerCase();

  if (lower.startsWith('mcp__')) {
    const rest = raw.slice(5);
    const sep = rest.indexOf('__');
    const server = sep > 0 ? rest.slice(0, sep) : rest;
    const pluginName = pluginMcpMap && typeof pluginMcpMap.get === 'function' ? pluginMcpMap.get(server) : '';
    return pluginName ? `插件:${pluginName} (MCP:${server})` : `MCP:${server}`;
  }
  if (lower.startsWith('mcp_')) {
    const rest = raw.slice(4);
    if (mcpServers && typeof mcpServers[Symbol.iterator] === 'function') {
      const sorted = [...mcpServers].filter(Boolean).sort((a, b) => b.length - a.length);
      for (const srv of sorted) {
        const prefix = `${srv}_`;
        if (rest.toLowerCase().startsWith(prefix.toLowerCase())) {
          const pluginName = pluginMcpMap && typeof pluginMcpMap.get === 'function' ? pluginMcpMap.get(srv) : '';
          return pluginName ? `插件:${pluginName} (MCP:${srv})` : `MCP:${srv}`;
        }
      }
    }
    const idx = rest.indexOf('_');
    const server = idx > 0 ? rest.slice(0, idx) : rest;
    const pluginName = pluginMcpMap && typeof pluginMcpMap.get === 'function' ? pluginMcpMap.get(server) : '';
    return pluginName ? `插件:${pluginName} (MCP:${server})` : `MCP:${server}`;
  }

  if (lower === 'call_mcp_tool' || lower === 'list_resources' || lower === 'read_resource') {
    return '内置 (MCP 桥接)';
  }
  return '内置';
}
