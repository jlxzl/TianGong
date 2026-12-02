/**
 * 天工（TianGong）原生面板前端逻辑
 * - 挂载于 Antigravity 宿主页面 ShadowRoot 内部，彻底脱离公网沙箱、零延迟打开
 * - 经由 __tiangongNative.callHost 与本地 Sidecar 单跳通信，编辑即原子持久化
 * - 严格安全门禁：零动态 HTML 字符串注入、全部 DOM 经由 AST/createElement 与 textContent 构建
 */

import type { InsightsRange } from './insights-types';
import { mountInsightsOverview, type InsightsOverviewViewHandle } from './insights-overview';

export type AstNode =
  | string
  | [string, Record<string, string> | null, AstNode[]?];

export interface MountTianGongPanelOptions {
  callHost: (method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<any>;
  templateAst: AstNode[];
  stylesCss: string;
  version?: string;
  initialTab?: string;
  initialTheme?: 'light' | 'dark';
  onUpdateStateChange?: (updateState: any) => void;
  onNavigateConversation?: (conversationId: string) => void;
}

export interface MountedTianGongPanel {
  unmount: () => void;
  setTheme: (theme: 'light' | 'dark') => void;
  selectTab: (tabId: string) => void;
  refresh: () => Promise<void>;
  updateQuota: (quota: QuotaSnapshot | null) => void;
  updateCacheStats: (stats: CacheStatsSnapshot | null) => void;
  notifyInsightsUpdated: () => void;
  hasOpenDialog: () => boolean;
}

interface ModelCatalogItem {
  id: string;
  label: string;
  efforts: string[];
}

interface QuotaBucket {
  id?: string;
  accountEmail?: string;
  bucketId?: string;
  window?: string;
  active?: boolean;
  remainingPct: number;
  usedPct?: number;
  cycleStartMs?: number | null;
  lastAt?: number;
  resetTimeMs: number;
  ageMinutes: number | null;
  fresh: boolean;
  checkpointCount?: number;
  hasRemoteGap?: boolean;
  observedCostUsd?: number | null;
  observedTokens?: number | null;
  observedRequests?: number | null;
  estimateUsd?: number | null;
  usdPerPct?: number | null;
  remainingUsd?: number | null;
  estimateTokens?: number | null;
  remainingTokens?: number | null;
  confidence?: 'medium' | 'low' | 'unknown';
}

interface QuotaHistoryPayload {
  available: boolean;
  accounts: string[];
  cycles: QuotaBucket[];
}

interface PricingInfo {
  status: 'live' | 'snapshot';
  checkedAt: string;
  rateCount: number;
}

interface QuotaSnapshot {
  available: boolean;
  accountEmail?: string;
  fiveHour: QuotaBucket | null;
  weekly: QuotaBucket | null;
  history?: QuotaHistoryPayload | null;
}

interface EventRecord {
  id: string;
  ts: number;
  iso: string;
  event: string;
  rule: string;
  action: string;
  conversationId: string;
  target: string;
  reason: string;
  estimatedSavedUsd: number;
}

interface RoutingStats {
  version: number;
  lightweightRoutes: number;
  byFamily: {
    hydrogen: number;
    flash: number;
  };
  byTool: {
    swarmAdd: number;
    invokeSubagent: number;
  };
  estimatedSavedUsd: number;
  updatedAt: number;
}

interface CacheSummary {
  calls: number;
  totalInputTokens: number;
  cacheReadTokens: number;
  hitRatePct: number | null;
  unexpectedDrops: number;
  unexpectedWasteUsd: number;
  idleOrRestartDrops: number;
  firstSwitchColdStarts: number;
}

interface CacheStatsSnapshot {
  version: number;
  updatedAt: number;
  summary24h: CacheSummary;
  summary7d: CacheSummary;
}

interface ServerRuntimeState {
  instanceKey: string;
  workspaceRoot: string;
  workspaceName: string;
  name: string;
  source: string;
  status: 'stopped' | 'starting' | 'running' | 'stopping' | 'crashed' | 'attached';
  pid: number | null;
  configuredPort: number | null;
  actualPort: number | null;
  url: string;
  startedAt: number | null;
  stoppedAt: number | null;
  exitCode: number | null;
  exitSignal: string | null;
  error: string;
  logSeq: number;
  stderrCount: number;
}

interface DevServersHealth {
  id: string;
  version: string;
  pid: number;
  cdp: {
    connected: boolean;
    attachedWindows: number;
    everConnected: boolean;
    lastError: string;
    portFile: string;
  };
  launcher: {
    patchedLaunchers: unknown;
    blockedUntil: number | null;
    autoRelaunchAttempts: number;
    lastPromptAt: number | null;
    lastRelaunchAt: number | null;
    lastReadyAt: number | null;
  };
  runningCount: number;
  settingsEnabled: boolean;
}

interface DevServersStatusPayload {
  sidecarReady: boolean;
  sidecarError: string;
  health: DevServersHealth | null;
  running: ServerRuntimeState[];
  manualCommand: string;
}

interface ServerLogLine {
  seq: number;
  ts: number;
  stream: string;
  text: string;
}

interface RoleDef {
  key: 'l1Core' | 'codeReviewer' | 'visualReviewer' | 'l2Worker' | 'fixer' | 'monitor';
  title: string;
  hint: string;
}

const ROLE_DEFS: RoleDef[] = [
  { key: 'l1Core', title: 'L1 攻坚', hint: '复杂架构/无契约难点' },
  { key: 'codeReviewer', title: '代码审查员', hint: '只读综合代码审查' },
  { key: 'visualReviewer', title: '视觉审查员', hint: '截图与控制台审查' },
  { key: 'l2Worker', title: 'L2 实施', hint: '契约冻结后的并行切片' },
  { key: 'fixer', title: '修复员（Fixer）', hint: '审改闭环热缓存修复' },
  { key: 'monitor', title: '看门狗（monitor）', hint: '定时巡检防死锁（硬锁定）' }
];

declare const __TIANGONG_VERSION__: string | undefined;
const APP_VERSION = typeof __TIANGONG_VERSION__ !== 'undefined' ? __TIANGONG_VERSION__ : '0.8.3';

const RULE_LABELS: Record<string, string> = {
  block_3p_model_switch: '禁切 3P 池',
  block_3p_swarm_add: '禁建 3P Worker',
  block_duplicate_same_model_switch: '防同模型二次清缓存',
  block_large_ctx_model_switch: '禁大上下文原地切模型',
  quota_swarm_block_add: 'Swarm 低配额禁新派工',
  quota_subagent_block_invoke: '子代理低配额禁新派',
  quota_workflow_block_run: '工作流低配额禁启动',
  enforce_monitor_model: '锁定 monitor 模型',
  autofill_swarm_model: '按角色名补填模型',
  require_explicit_swarm_model: '强制显式声明模型',
  enforce_research_subagent_model: '只读子代理自动降档',
  cold_start_breaker: '首轮冷启动熔断',
  quota_hard_wind_down: '主会话低配额强收尾',
  quota_swarm_soft_freeze: '多代理低配额只收不发',
  quota_child_brake: '子会话低配额紧急刹车',
  quota_child_soft_brake: '子会话低配额预警刹车',
  stop_require_review_loop: '未审查防偷懒门禁',
  cache_unexpected_drop: '同模型缓存突发掉 0',
  auto_update: '后台自动更新'
};

const ACTION_LABELS: Record<string, string> = {
  deny: '拦截',
  force_ask: '确认',
  overwrite: '改写',
  terminate: '熔断',
  inject: '提示',
  continue: '续跑',
  anomaly: '异常',
  updated: '已热更新',
  failed: '失败',
  'rolled-back': '已回滚'
};

const SVG_NS = 'http://www.w3.org/2000/svg';
const TOOL_TO_RPC: Record<string, string> = {
  tg_get_state: 'panel.getState',
  tg_save_settings: 'panel.saveSettings',
  tg_reset_settings: 'panel.resetSettings',
  tg_get_events: 'panel.getEvents',
  tg_clear_events: 'panel.clearEvents',
  tg_check_update: 'panel.checkUpdate',
  tg_apply_update: 'panel.applyUpdate',
  tg_dev_servers_status: 'panel.devServersStatus',
  tg_dev_servers_action: 'panel.devServersAction',
  tg_dev_servers_cdp_action: 'panel.devServersCdpAction'
};

function appendAstNode(parent: Node, node: AstNode, doc: Document, inSvg = false): void {
  if (typeof node === 'string') {
    parent.appendChild(doc.createTextNode(node));
    return;
  }
  if (!Array.isArray(node) || typeof node[0] !== 'string') return;
  const tag = node[0];
  const attrs = node[1];
  const children = node[2];
  const nextSvg = inSvg || tag.toLowerCase() === 'svg';
  const el = nextSvg
    ? doc.createElementNS(SVG_NS, tag)
    : doc.createElement(tag);
  if (attrs && typeof attrs === 'object') {
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) {
        el.setAttribute(k, String(v));
      }
    }
  }
  if (Array.isArray(children)) {
    for (const child of children) {
      appendAstNode(el, child, doc, nextSvg);
    }
  }
  parent.appendChild(el);
}

function isNumericInputValid(el: HTMLInputElement): boolean {
  const raw = el.value.trim();
  if (raw === '') return false;
  if (el.validity.badInput || el.validity.rangeUnderflow || el.validity.rangeOverflow) return false;
  return Number.isFinite(Number(raw));
}

export function mountTianGongPanel(
  hostEl: HTMLElement,
  options: MountTianGongPanelOptions
): MountedTianGongPanel {
  const panelVersion = options.version || APP_VERSION;
  const shadowRoot = hostEl.shadowRoot || hostEl.attachShadow({ mode: 'open' });
  while (shadowRoot.firstChild) {
    shadowRoot.removeChild(shadowRoot.firstChild);
  }

  const styleEl = document.createElement('style');
  styleEl.textContent = options.stylesCss || '';
  shadowRoot.appendChild(styleEl);

  const surface = document.createElement('div');
  surface.className = 'tg-panel-surface';
  for (const node of options.templateAst || []) {
    appendAstNode(surface, node, document, false);
  }
  shadowRoot.appendChild(surface);

  // 检测原生 HTML <input type="checkbox" switch> 支持情况，不支持时启用无障碍自定义样式与 role="switch"
  const supportsNativeSwitch = typeof HTMLInputElement !== 'undefined' && 'switch' in HTMLInputElement.prototype;
  if (!supportsNativeSwitch) {
    surface.classList.add('no-native-switch');
    shadowRoot.querySelectorAll('input[type="checkbox"][switch]').forEach((el) => {
      el.setAttribute('role', 'switch');
    });
  }

  let disposed = false;

  async function callAppTool(name: string, args: Record<string, unknown> = {}) {
    const method = TOOL_TO_RPC[name];
    if (!method) {
      throw new Error(`未知面板调用：${name}`);
    }
    let timeoutMs: number | undefined;
    if (name === 'tg_check_update' || name === 'tg_apply_update') {
      timeoutMs = 60_000;
    } else if (name === 'tg_dev_servers_cdp_action') {
      timeoutMs = 20_000;
    } else if (name === 'tg_dev_servers_action' && (args.action === 'start' || args.action === 'restart')) {
      timeoutMs = 60_000;
    }
    const structuredContent = await options.callHost(method, args, timeoutMs);
    return { structuredContent };
  }

let currentSettings: any = null;
let currentCatalog: {
  models: ModelCatalogItem[];
  effortLabels: Record<string, string>;
  researchSubagentModels: Array<{ id: string; label: string }>;
} = {
  models: [],
  effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
  researchSubagentModels: [
    { id: 'flash_lite', label: 'flash_lite' },
    { id: 'flash', label: 'flash' },
    { id: 'pro', label: 'pro' },
    { id: 'inherit', label: 'inherit' }
  ]
};
let currentEvents: EventRecord[] = [];
let currentRoutingStats: RoutingStats = {
  version: 1,
  lightweightRoutes: 0,
  byFamily: { hydrogen: 0, flash: 0 },
  byTool: { swarmAdd: 0, invokeSubagent: 0 },
  estimatedSavedUsd: 0,
  updatedAt: 0
};
let currentCacheStats: CacheStatsSnapshot | null = null;
let currentQuotaHistory: QuotaHistoryPayload | null = null;
let currentPricingInfo: PricingInfo | null = null;
let activeQuotaAccountEmail = '';
let eventsRefreshSeq = 0;
let currentUpdateState: any = null;
let currentRepositoryUrl = 'https://github.com/jlxzl/TianGong';
let isUpdatingNow = false;
let saveTimer: number | null = null;
let pendingSaveChain: Promise<void> = Promise.resolve();
let stateEpoch = 0;
let isRendering = false;

const VALID_TABS = new Set(['insights', 'quota-guard', 'dev-servers', 'events']);
let isAppConnected = false;
let currentActiveTab = 'insights';
let insightsView: InsightsOverviewViewHandle | null = null;
let lastSyncedOverviewRange: InsightsRange | null = null;
let insightsPendingRefresh = false;
let devServersPollTimer: number | null = null;
let devServersPollInFlight = false;
let devServersStatusSeq = 0;
let lastDevServersStatus: DevServersStatusPayload | null = null;
let activeLogsTarget: { workspaceRoot: string; name: string } | null = null;
let currentLogLines: ServerLogLine[] = [];
let logsGrepTimer: number | null = null;
let logsRequestSeq = 0;
const busyServerKeys = new Set<string>();
let isStoppingAllServers = false;

function isSafeLoopbackUrl(raw: string): boolean {
  if (typeof raw !== 'string' || !raw || /[\x00-\x1f\x7f\s]/.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

function $(id: string): HTMLElement {
  return shadowRoot.getElementById(id)!;
}

function setStatus(text: string, isError = false) {
  if (disposed) return;
  const el = $('save-status');
  el.textContent = text;
  el.classList.toggle('is-error', isError);
}

function applyTheme(theme: 'light' | 'dark') {
  const normalized = theme === 'dark' ? 'dark' : 'light';
  hostEl.dataset.theme = normalized;
  surface.dataset.theme = normalized;
}

function splitModelId(fullId: string): { baseId: string; effort: string } {
  const m = String(fullId || '').match(/^(.*)-(low|medium|high|xhigh)$/);
  if (m) return { baseId: m[1], effort: m[2] };
  return { baseId: fullId || 'gemini-4-hydrogen', effort: 'high' };
}

function formatAccountLabel(email: string): string {
  const clean = String(email || '').trim();
  if (!clean) return '本机默认账号';
  if (clean.length <= 28) return clean;
  const at = clean.indexOf('@');
  if (at > 12) {
    return `${clean.slice(0, 10)}...${clean.slice(at)}`;
  }
  return `${clean.slice(0, 25)}...`;
}

function formatShortDateTime(ts: number): string {
  if (!ts || !Number.isFinite(ts)) return '-';
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function formatCompactTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1e9) return `${(tokens / 1e9).toFixed(2)}B`;
  if (tokens >= 1e6) return `${(tokens / 1e6).toFixed(1)}M`;
  if (tokens >= 1e3) return `${(tokens / 1e3).toFixed(1)}K`;
  return String(Math.round(tokens));
}

function renderPricingStatus() {
  const pill = shadowRoot.getElementById('quota-pricing-status');
  if (!pill) return;
  const info = currentPricingInfo;
  if (!info) {
    pill.className = 'quota-pricing-pill';
    pill.textContent = '官方定价：内置快照';
    pill.title = '默认使用内置官方快照定价，Sidecar 在线时每 24 小时自动同步最新费率';
    return;
  }
  const isLive = info.status === 'live';
  pill.className = isLive ? 'quota-pricing-pill is-live' : 'quota-pricing-pill';
  const parsedMs = info.checkedAt ? Date.parse(info.checkedAt) : NaN;
  const timeTag = Number.isFinite(parsedMs) ? formatShortDateTime(parsedMs) : (info.checkedAt || '-');
  if (isLive) {
    pill.textContent = `官方定价：实时同步（${timeTag}）`;
    pill.title = `已从 Google 官方文档同步 ${info.rateCount} 项模型费率（24h 本地缓存，校验时间：${info.checkedAt}）`;
  } else {
    pill.textContent = `官方定价：内置快照（${info.checkedAt || '-'}）`;
    pill.title = `当前使用内置 ${info.rateCount} 项官方快照费率，Sidecar 在线时自动尝试 24h 静默同步`;
  }
}

function renderQuotaHistory() {
  const tbody = shadowRoot.getElementById('quota-history-tbody');
  const summaryEl = shadowRoot.getElementById('quota-history-summary');
  const acctSelect = shadowRoot.getElementById('quota-history-account') as HTMLSelectElement | null;
  const winSelect = shadowRoot.getElementById('quota-history-window') as HTMLSelectElement | null;
  if (!tbody || !summaryEl || !acctSelect || !winSelect) return;

  const history = currentQuotaHistory;
  const allCycles = Array.isArray(history?.cycles) ? history.cycles : [];
  const knownAccounts = Array.isArray(history?.accounts) ? history.accounts : [];
  const hasLegacyCycles = allCycles.some((c) => !c.accountEmail);

  const prevAccountVal = acctSelect.value;
  acctSelect.textContent = '';
  const optAll = document.createElement('option');
  optAll.value = '';
  optAll.textContent = knownAccounts.length > 1 ? `全部账号（${knownAccounts.length}）` : '全部账号';
  acctSelect.appendChild(optAll);

  for (const acct of knownAccounts) {
    const opt = document.createElement('option');
    opt.value = acct.toLowerCase();
    const isCurrent = Boolean(activeQuotaAccountEmail && acct.toLowerCase() === activeQuotaAccountEmail.toLowerCase());
    opt.textContent = isCurrent ? `${formatAccountLabel(acct)}（当前）` : formatAccountLabel(acct);
    acctSelect.appendChild(opt);
  }
  if (hasLegacyCycles && knownAccounts.length > 0) {
    const optLegacy = document.createElement('option');
    optLegacy.value = '__legacy__';
    optLegacy.textContent = '本机默认账号（历史无邮箱记录）';
    acctSelect.appendChild(optLegacy);
  }
  const hasPrevOption = Array.from(acctSelect.options).some((o) => o.value === prevAccountVal);
  acctSelect.value = hasPrevOption ? prevAccountVal : '';

  const selectedAccount = acctSelect.value;
  const selectedWindow = winSelect.value;

  const filtered = allCycles.filter((item) => {
    const itemAcct = String(item.accountEmail || '').trim().toLowerCase();
    if (selectedAccount === '__legacy__') {
      if (itemAcct) return false;
    } else if (selectedAccount && itemAcct !== selectedAccount) {
      return false;
    }
    if (selectedWindow && item.window !== selectedWindow) return false;
    return true;
  });

  const activeCount = filtered.filter((c) => c.active).length;
  if (allCycles.length === 0) {
    summaryEl.textContent = '暂无周期记录';
  } else if (filtered.length === allCycles.length) {
    const acctPart = knownAccounts.length > 0 ? ` · ${knownAccounts.length} 个账号` : '';
    summaryEl.textContent = `共 ${allCycles.length} 个周期${acctPart} · ${activeCount} 个当前活跃`;
  } else {
    summaryEl.textContent = `当前筛选 ${filtered.length} / 共 ${allCycles.length} 个周期 · ${activeCount} 个活跃`;
  }

  tbody.textContent = '';
  if (filtered.length === 0) {
    const tr = document.createElement('tr');
    tr.className = 'empty-row';
    const td = document.createElement('td');
    td.colSpan = 6;
    td.textContent = allCycles.length === 0
      ? '暂无 14 天额度周期采样记录（等待 Antigravity 采样或点击右上角刷新）'
      : '当前筛选条件下无匹配周期记录';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  for (const item of filtered) {
    const tr = document.createElement('tr');

    // 第 1 列：账号 / 窗口
    const thAcctWin = document.createElement('th');
    thAcctWin.scope = 'row';
    const mainWin = document.createElement('div');
    mainWin.className = 'qh-cell-main';
    const winLabel = document.createElement('span');
    winLabel.textContent = item.window === 'weekly' ? '周限额' : '5h 窗口';
    const statusTag = document.createElement('span');
    statusTag.className = item.active ? 'qh-tag qh-tag-active' : 'qh-tag';
    statusTag.textContent = item.active ? (item.fresh ? '当前周期' : '进行中') : '已归档';
    mainWin.append(winLabel, statusTag);
    const subAcct = document.createElement('div');
    subAcct.className = 'qh-cell-sub';
    subAcct.textContent = formatAccountLabel(item.accountEmail || '');
    if (item.accountEmail) {
      subAcct.title = item.accountEmail;
    }
    thAcctWin.append(mainWin, subAcct);

    // 第 2 列：周期时间
    const tdTime = document.createElement('td');
    const timeMain = document.createElement('div');
    timeMain.className = 'qh-cell-main';
    const startText = item.cycleStartMs ? formatShortDateTime(item.cycleStartMs) : '未知起点';
    const resetText = item.resetTimeMs > 0 ? formatShortDateTime(item.resetTimeMs) : '-';
    timeMain.textContent = `${startText} → ${resetText}`;
    const timeSub = document.createElement('div');
    timeSub.className = 'qh-cell-sub';
    timeSub.textContent = item.lastAt && item.lastAt > 0
      ? `末次采样 ${formatShortDateTime(item.lastAt)}`
      : '暂无采样时间';
    tdTime.append(timeMain, timeSub);

    // 第 3 列：余额 / 已用
    const tdPct = document.createElement('td');
    const pctMain = document.createElement('div');
    pctMain.className = 'qh-cell-main';
    const usedPct = typeof item.usedPct === 'number' && Number.isFinite(item.usedPct)
      ? item.usedPct
      : Math.max(0, 100 - item.remainingPct);
    pctMain.textContent = `剩余 ${item.remainingPct.toFixed(1)}% · 已用 ${usedPct.toFixed(1)}%`;
    const pctSub = document.createElement('div');
    pctSub.className = 'qh-cell-sub';
    const cpCount = typeof item.checkpointCount === 'number' ? item.checkpointCount : 0;
    pctSub.textContent = cpCount > 0 ? `${cpCount} 个有效变化点` : '无变化点';
    tdPct.append(pctMain, pctSub);

    // 第 4 列：可见消费
    const tdCost = document.createElement('td');
    const costMain = document.createElement('div');
    costMain.className = 'qh-cell-main';
    costMain.textContent = typeof item.observedCostUsd === 'number' && Number.isFinite(item.observedCostUsd)
      ? `$${item.observedCostUsd.toFixed(2)}`
      : '-';
    const costSub = document.createElement('div');
    costSub.className = 'qh-cell-sub';
    const costMeta: string[] = [];
    if (typeof item.observedRequests === 'number' && item.observedRequests > 0) {
      costMeta.push(`${item.observedRequests} 次调用`);
    }
    if (typeof item.observedTokens === 'number' && item.observedTokens > 0) {
      costMeta.push(`${formatCompactTokens(item.observedTokens)} tok`);
    }
    costSub.textContent = costMeta.length > 0 ? costMeta.join(' · ') : '暂无本地请求归因';
    tdCost.append(costMain, costSub);

    // 第 5 列：每 1% 折算
    const tdRate = document.createElement('td');
    const rateMain = document.createElement('div');
    rateMain.className = 'qh-cell-main';
    const hasCal = typeof item.usdPerPct === 'number' && Number.isFinite(item.usdPerPct) && item.confidence !== 'unknown';
    if (hasCal) {
      const rateVal = document.createElement('span');
      rateVal.textContent = `$${item.usdPerPct!.toFixed(2)} / 1%`;
      const confTag = document.createElement('span');
      confTag.className = 'qh-tag qh-tag-conf';
      confTag.textContent = item.confidence === 'medium' ? '置信度中' : '置信度低';
      rateMain.append(rateVal, confTag);
    } else {
      const noCal = document.createElement('span');
      noCal.textContent = '样本不足';
      rateMain.appendChild(noCal);
    }
    tdRate.appendChild(rateMain);
    if (item.hasRemoteGap) {
      const gapSub = document.createElement('div');
      gapSub.className = 'qh-cell-sub';
      const gapTag = document.createElement('span');
      gapTag.className = 'qh-tag qh-tag-gap';
      gapTag.textContent = '含跨端扣费缺口';
      gapTag.title = '检测到跨设备或未归因扣费缺口，已自动剔除缺口段按本机有效分段校准';
      gapSub.appendChild(gapTag);
      tdRate.appendChild(gapSub);
    }

    // 第 6 列：满池 / 剩余估算
    const tdEst = document.createElement('td');
    const estMain = document.createElement('div');
    estMain.className = 'qh-cell-main';
    if (hasCal && typeof item.estimateUsd === 'number' && Number.isFinite(item.estimateUsd)) {
      estMain.textContent = `满池 $${item.estimateUsd.toFixed(0)}`;
      const estSub = document.createElement('div');
      estSub.className = 'qh-cell-sub';
      if (typeof item.remainingUsd === 'number' && Number.isFinite(item.remainingUsd)) {
        estSub.textContent = item.active
          ? `剩余约 $${item.remainingUsd.toFixed(0)}`
          : `期末剩余 $${item.remainingUsd.toFixed(0)}`;
      } else {
        estSub.textContent = '-';
      }
      tdEst.append(estMain, estSub);
    } else {
      estMain.textContent = '-';
      tdEst.appendChild(estMain);
    }

    tr.append(thAcctWin, tdTime, tdPct, tdCost, tdRate, tdEst);
    tbody.appendChild(tr);
  }
}

function renderQuota(quota: QuotaSnapshot | null) {
  const container = $('quota-badges');
  container.textContent = '';

  activeQuotaAccountEmail = typeof quota?.accountEmail === 'string' ? quota.accountEmail.trim() : '';
  if (quota?.history && typeof quota.history === 'object') {
    currentQuotaHistory = quota.history;
    renderQuotaHistory();
  }

  if (!quota || !quota.available) {
    const chip = document.createElement('span');
    chip.className = 'quota-chip quota-muted';
    chip.textContent = 'Gemini 额度：暂未采到实时余额（点击刷新重试）';
    container.appendChild(chip);
    return;
  }

  if (activeQuotaAccountEmail) {
    const acctChip = document.createElement('span');
    acctChip.className = 'quota-chip quota-account';
    acctChip.textContent = `账号：${formatAccountLabel(activeQuotaAccountEmail)}`;
    acctChip.title = `当前检测账号：${activeQuotaAccountEmail}\n多账号切换时自动按时间轴隔离本地消费归属，避免串号`;
    container.appendChild(acctChip);
  }

  const addBucketChip = (label: string, bucket: QuotaBucket | null, warnAt: number, dangerAt: number) => {
    const chip = document.createElement('span');
    if (!bucket) {
      chip.className = 'quota-chip quota-muted';
      chip.textContent = `${label}：无采样`;
      container.appendChild(chip);
      return;
    }
    let tone = 'quota-ok';
    if (!bucket.fresh) tone = 'quota-muted';
    else if (bucket.remainingPct <= dangerAt) tone = 'quota-danger';
    else if (bucket.remainingPct <= warnAt) tone = 'quota-warn';
    chip.className = `quota-chip ${tone}`;
    const freshText = bucket.fresh
      ? `（${bucket.ageMinutes ?? 0}分钟前）`
      : `（已过期 · ${bucket.ageMinutes ?? '?'}分钟前）`;
    const hasCal = typeof bucket.usdPerPct === 'number' && Number.isFinite(bucket.usdPerPct) && bucket.confidence !== 'unknown';
    const calInline = hasCal ? ` · 约 $${bucket.usdPerPct!.toFixed(2)}/1%` : '';
    chip.textContent = `${label} 剩余 ${bucket.remainingPct.toFixed(1)}%${calInline} ${freshText}`;

    const tipParts: string[] = [];
    if (bucket.resetTimeMs > 0) {
      const resetStr = new Date(bucket.resetTimeMs).toLocaleString('zh-CN', { hour12: false });
      tipParts.push(`重置时间：${resetStr}`);
    }
    if (typeof bucket.observedCostUsd === 'number' && Number.isFinite(bucket.observedCostUsd)) {
      const reqStr = typeof bucket.observedRequests === 'number' ? ` / ${bucket.observedRequests} 次调用` : '';
      tipParts.push(`本周期可见消费：$${bucket.observedCostUsd.toFixed(2)}${reqStr}`);
    }
    if (hasCal) {
      const confLabel = bucket.confidence === 'medium' ? '中' : '低';
      const estStr = typeof bucket.estimateUsd === 'number' ? ` · 满池估算 $${bucket.estimateUsd.toFixed(0)}` : '';
      const remStr = typeof bucket.remainingUsd === 'number' ? ` · 剩余约 $${bucket.remainingUsd.toFixed(0)}` : '';
      tipParts.push(`分段校准：每 1% 约 $${bucket.usdPerPct!.toFixed(2)}${estStr}${remStr}（置信度：${confLabel}）`);
    }
    if (typeof bucket.checkpointCount === 'number' && bucket.checkpointCount > 0) {
      tipParts.push(`本周期已记录 ${bucket.checkpointCount} 个有效变化点`);
    }
    if (bucket.hasRemoteGap) {
      tipParts.push('检测到跨设备或未归因扣费缺口，已自动按本机有效分段校准');
    }
    if (tipParts.length > 0) {
      chip.title = tipParts.join('\n');
    }
    container.appendChild(chip);
  };

  const q = currentSettings?.modules?.quotaGuard?.quota;
  addBucketChip(
    '5h 窗口',
    quota.fiveHour,
    Math.max(q?.swarm5hSoftFreezePct ?? 5, q?.singleSession5hWindDownPct ?? 3),
    q?.singleSession5hWindDownPct ?? 3
  );
  addBucketChip(
    '周限额',
    quota.weekly,
    Math.max(q?.weeklySoftFreezePct ?? 2, q?.weeklyWindDownPct ?? 2),
    q?.weeklyWindDownPct ?? 2
  );
}

function populateEffortOptions(effortSelect: HTMLSelectElement, baseId: string, selectedEffort: string) {
  const model = currentCatalog.models.find((m) => m.id === baseId) || currentCatalog.models[0];
  const efforts = model?.efforts || ['low', 'medium', 'high'];
  effortSelect.textContent = '';
  for (const eff of efforts) {
    const opt = document.createElement('option');
    opt.value = eff;
    opt.textContent = currentCatalog.effortLabels[eff] || eff;
    effortSelect.appendChild(opt);
  }
  const nextEffort = efforts.includes(selectedEffort)
    ? selectedEffort
    : (efforts.includes('high') ? 'high' : efforts[efforts.length - 1]);
  effortSelect.value = nextEffort;
}

function renderRolesList(roles: Record<string, string>) {
  const list = $('roles-list');
  list.textContent = '';

  for (const def of ROLE_DEFS) {
    const item = document.createElement('div');
    item.className = 'role-item';

    const header = document.createElement('div');
    header.className = 'role-header';
    const title = document.createElement('span');
    title.className = 'role-title';
    title.textContent = def.title;
    const code = document.createElement('span');
    code.className = 'role-code';
    code.textContent = def.hint;
    header.append(title, code);

    const selects = document.createElement('div');
    selects.className = 'role-selects';

    const modelId = `role-model-${def.key}`;
    const effortId = `role-effort-${def.key}`;
    const { baseId, effort } = splitModelId(roles[def.key] || '');

    const modelWrap = document.createElement('div');
    modelWrap.className = 'field-col';
    const modelLabel = document.createElement('label');
    modelLabel.htmlFor = modelId;
    modelLabel.textContent = '模型';
    const modelSelect = document.createElement('select');
    modelSelect.id = modelId;
    modelSelect.name = `roles.${def.key}.model`;
    for (const m of currentCatalog.models) {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.label;
      modelSelect.appendChild(opt);
    }
    if (currentCatalog.models.some((m) => m.id === baseId)) {
      modelSelect.value = baseId;
    }
    modelWrap.append(modelLabel, modelSelect);

    const effortWrap = document.createElement('div');
    effortWrap.className = 'field-col';
    const effortLabel = document.createElement('label');
    effortLabel.htmlFor = effortId;
    effortLabel.textContent = '思考强度';
    const effortSelect = document.createElement('select');
    effortSelect.id = effortId;
    effortSelect.name = `roles.${def.key}.effort`;
    populateEffortOptions(effortSelect, modelSelect.value, effort);
    effortWrap.append(effortLabel, effortSelect);

    modelSelect.addEventListener('change', (ev) => {
      ev.stopPropagation();
      populateEffortOptions(effortSelect, modelSelect.value, effortSelect.value);
      scheduleSave(0);
    });
    effortSelect.addEventListener('change', (ev) => {
      ev.stopPropagation();
      scheduleSave(0);
    });

    selects.append(modelWrap, effortWrap);
    item.append(header, selects);
    list.appendChild(item);
  }
}

function sanitizeOverviewRange(raw: unknown): InsightsRange {
  return raw === '1d' || raw === '30d' ? raw : '7d';
}

function openInsightsSettingsSection() {
  selectTab('quota-guard');
  const fsEl = shadowRoot.getElementById('fs-insights');
  if (fsEl && typeof fsEl.scrollIntoView === 'function') {
    try {
      fsEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch {
      fsEl.scrollIntoView();
    }
  }
}

function ensureInsightsMounted() {
  if (disposed || insightsView) return;
  const mountEl = shadowRoot.getElementById('insights-overview-mount');
  if (!mountEl) return;
  insightsView = mountInsightsOverview(mountEl, {
    callHost: options.callHost,
    defaultRange: lastSyncedOverviewRange || '7d',
    onNavigateConversation: options.onNavigateConversation,
    onOpenSettings: openInsightsSettingsSection
  });
}

function syncInsightsRangeFromSettings(settings: any) {
  const nextRange = sanitizeOverviewRange(settings?.modules?.insights?.defaultOverviewRange);
  const prevRange = lastSyncedOverviewRange;
  lastSyncedOverviewRange = nextRange;
  if (insightsView && prevRange !== nextRange && !(prevRange === null && nextRange === '7d')) {
    insightsView.setDefaultRange(nextRange);
  }
}

function renderSettings(settings: any) {
  if (!settings) return;
  isRendering = true;
  try {
    currentSettings = settings;
    const qg = settings.modules.quotaGuard;

    ($('global-enabled') as HTMLInputElement).checked = Boolean(settings.enabled);
    ($('qg-enabled') as HTMLInputElement).checked = Boolean(qg.enabled);

    // 视觉上反馈模块启用态（不禁用交互以便随时切换）
    $('settings-form').classList.toggle('is-disabled-area', !settings.enabled || !qg.enabled);

    ($('quota-enabled') as HTMLInputElement).checked = Boolean(qg.quota.enabled);
    ($('block-3p') as HTMLInputElement).checked = Boolean(qg.quota.blockThirdPartyPool);
    ($('single-5h-pct') as HTMLInputElement).value = String(qg.quota.singleSession5hWindDownPct);
    ($('swarm-5h-soft-pct') as HTMLInputElement).value = String(qg.quota.swarm5hSoftFreezePct);
    ($('swarm-5h-hard-pct') as HTMLInputElement).value = String(qg.quota.swarm5hHardWindDownPct);
    ($('weekly-soft-pct') as HTMLInputElement).value = String(qg.quota.weeklySoftFreezePct ?? 2);
    ($('weekly-pct') as HTMLInputElement).value = String(qg.quota.weeklyWindDownPct);
    ($('freshness-min') as HTMLInputElement).value = String(qg.quota.freshnessMinutes);

    ($('cold-breaker') as HTMLInputElement).checked = Boolean(qg.cacheProtection.coldStartBreakerEnabled);
    ($('cold-ctx-k') as HTMLInputElement).value = String(Math.round(qg.cacheProtection.coldStartMinCtxTokens / 1000));
    ($('cold-idle-min') as HTMLInputElement).value = String(qg.cacheProtection.coldStartIdleMinutes);
    ($('block-dup-switch') as HTMLInputElement).checked = Boolean(qg.cacheProtection.blockDuplicateSameModelSwitch);
    ($('block-large-switch') as HTMLInputElement).checked = Boolean(qg.cacheProtection.blockLargeCtxModelSwitch);
    ($('large-ctx-k') as HTMLInputElement).value = String(Math.round(qg.cacheProtection.largeCtxSwitchThresholdTokens / 1000));
    ($('large-ctx-action') as HTMLSelectElement).value = qg.cacheProtection.largeCtxSwitchAction;

    renderRolesList(qg.modelRouting.roles);

    ($('req-explicit-model') as HTMLInputElement).checked = Boolean(qg.modelRouting.requireExplicitSwarmModel);
    ($('autofill-role-model') as HTMLInputElement).checked = Boolean(qg.modelRouting.autoFillModelByRoleName);
    ($('enforce-monitor') as HTMLInputElement).checked = Boolean(qg.modelRouting.enforceMonitorModel);
    ($('enforce-research') as HTMLInputElement).checked = Boolean(qg.modelRouting.enforceResearchSubagentFlash);

    const researchSel = $('research-model') as HTMLSelectElement;
    researchSel.textContent = '';
    for (const optItem of currentCatalog.researchSubagentModels) {
      const opt = document.createElement('option');
      opt.value = optItem.id;
      opt.textContent = optItem.label;
      researchSel.appendChild(opt);
    }
    researchSel.value = qg.modelRouting.researchSubagentModel;

    ($('auto-review-loop') as HTMLInputElement).checked = Boolean(qg.swarmWorkflow.autoReviewLoopEnabled);
    ($('stop-gate') as HTMLInputElement).checked = Boolean(qg.swarmWorkflow.stopGateRequireReview);
    ($('escalation-limit') as HTMLInputElement).value = String(qg.swarmWorkflow.escalationRetryLimit);

    const au = settings.autoUpdate || {};
    ($('auto-check-start') as HTMLInputElement).checked = au.autoCheckOnStart !== false;
    ($('auto-install-idle') as HTMLInputElement).checked = au.autoInstallOnIdle !== false;
    const hours = Number(au.checkIntervalHours || 6);
    $('auto-check-hint').textContent = `默认开启。每 ${hours} 小时检查一次 GitHub 新版本。`;

    const ds = settings.modules?.devServers || {};
    const dsEnabled = ds.enabled !== false;
    ($('ds-enabled') as HTMLInputElement).checked = dsEnabled;
    $('dev-servers-form').classList.toggle('is-disabled-area', !settings.enabled || !dsEnabled);
    ($('ds-overview-enabled') as HTMLInputElement).checked = ds.overviewPanelEnabled !== false;
    ($('ds-auto-cdp') as HTMLInputElement).checked = ds.autoEnableCdp !== false;
    ($('ds-show-other-ws') as HTMLInputElement).checked = ds.showOtherWorkspaces !== false;
    ($('ds-agent-tools') as HTMLInputElement).checked = ds.agentToolsEnabled !== false;
    ($('ds-auto-detect') as HTMLInputElement).checked = ds.autoDetectEnabled !== false;
    ($('ds-stop-on-exit') as HTMLInputElement).checked = ds.stopOnHostExit !== false;
    ($('ds-max-log-lines') as HTMLInputElement).value = String(ds.maxLogLines ?? 1000);
    ($('ds-ready-timeout-sec') as HTMLInputElement).value = String(ds.readyTimeoutSec ?? 30);

    const ins = settings.modules?.insights || {};
    ($('insights-enabled') as HTMLInputElement).checked = ins.enabled !== false;
    ($('insights-session-tabs') as HTMLInputElement).checked = ins.sessionTabsEnabled !== false;
    ($('insights-reset-tab') as HTMLInputElement).checked = ins.resetTabOnConversationChange !== false;
    ($('insights-fleet-visibility') as HTMLSelectElement).value =
      ins.fleetTabVisibility === 'when-children' || ins.fleetTabVisibility === 'hidden'
        ? ins.fleetTabVisibility
        : 'always';
    ($('insights-default-range') as HTMLSelectElement).value = sanitizeOverviewRange(ins.defaultOverviewRange);
    ($('insights-timeline-granularity') as HTMLSelectElement).value =
      ins.defaultTimelineGranularity === 'step' ? 'step' : 'turn';
    ($('insights-timeline-mode') as HTMLSelectElement).value =
      ins.defaultTimelineMode === 'delta' ? 'delta' : 'total';
    syncInsightsRangeFromSettings(settings);
  } finally {
    isRendering = false;
  }
}

function renderUpdateState(updateState: any, fallbackVersion = '') {
  currentUpdateState = updateState || null;
  if (typeof options.onUpdateStateChange === 'function') {
    try {
      options.onUpdateStateChange(currentUpdateState);
    } catch {
      // 忽略外部状态回调异常
    }
  }
  const ver = updateState?.currentVersion || fallbackVersion || panelVersion;
  const verLabel = ver.startsWith('v') ? ver : `v${ver}`;
  $('about-version').textContent = verLabel;
  const headerVer = shadowRoot.getElementById('header-version');
  if (headerVer) headerVer.textContent = verLabel;

  const btn = $('btn-update-action') as HTMLButtonElement;
  btn.classList.remove('is-current', 'is-available', 'is-error');
  btn.disabled = isUpdatingNow;

  if (isUpdatingNow) {
    btn.textContent = '正在处理…';
    btn.title = '正在与 GitHub Releases 通信或校验安装包';
    return;
  }

  const st = updateState?.status || 'idle';
  if (st === 'available' && updateState?.canInstall) {
    btn.textContent = `↓ 发现 v${updateState.latestVersion} · 立即热更新`;
    btn.classList.add('is-available');
    btn.title = '点击下载并校验 SHA256 后自动热更新';
  } else if (st === 'available') {
    btn.textContent = `发现 v${updateState.latestVersion}（前往查看）`;
    btn.classList.add('is-available');
    btn.title = '该版本未附带自动更新校验包，可前往 GitHub Release 查看';
  } else if (st === 'current' || st === 'completed') {
    btn.textContent = '✓ 已是最新';
    btn.classList.add('is-current');
    const checkedLabel = updateState?.lastCheckedAt
      ? `上次检查：${formatTime(updateState.lastCheckedAt)}（点击重新检查）`
      : '点击立即重新检查更新';
    const noticeSuffix = st === 'completed' && updateState?.sidecarNotice
      ? `；${updateState.sidecarNotice}`
      : '';
    btn.title = `${checkedLabel}${noticeSuffix}`;
  } else if (st === 'no-release') {
    btn.textContent = '✓ 已是最新';
    btn.classList.add('is-current');
    btn.title = 'GitHub 暂无更高版本 Release（点击重新检查）';
  } else if (st === 'rate-limited') {
    btn.textContent = '检查受限 · 稍后重试';
    btn.classList.add('is-error');
    btn.title = 'GitHub API 暂时限流，稍后点击重试';
  } else if (st === 'failed' || st === 'rolled-back') {
    btn.textContent = '检查/更新失败 · 重试';
    btn.classList.add('is-error');
    btn.title = updateState?.error || '点击重试检查更新';
  } else {
    btn.textContent = '检查更新';
    btn.title = '点击立即检查 GitHub 新版本';
  }
}

function syncNumericFieldsFromSettings(settings: any, forceAll = false) {
  const qg = settings?.modules?.quotaGuard;
  const ds = settings?.modules?.devServers;
  const pairs: Array<[string, number]> = [];
  if (qg) {
    pairs.push(
      ['single-5h-pct', qg.quota.singleSession5hWindDownPct],
      ['swarm-5h-soft-pct', qg.quota.swarm5hSoftFreezePct],
      ['swarm-5h-hard-pct', qg.quota.swarm5hHardWindDownPct],
      ['weekly-soft-pct', qg.quota.weeklySoftFreezePct ?? 2],
      ['weekly-pct', qg.quota.weeklyWindDownPct],
      ['freshness-min', qg.quota.freshnessMinutes],
      ['cold-ctx-k', Math.round(qg.cacheProtection.coldStartMinCtxTokens / 1000)],
      ['cold-idle-min', qg.cacheProtection.coldStartIdleMinutes],
      ['large-ctx-k', Math.round(qg.cacheProtection.largeCtxSwitchThresholdTokens / 1000)],
      ['escalation-limit', qg.swarmWorkflow.escalationRetryLimit]
    );
  }
  if (ds) {
    pairs.push(
      ['ds-max-log-lines', ds.maxLogLines ?? 1000],
      ['ds-ready-timeout-sec', ds.readyTimeoutSec ?? 30]
    );
  }
  for (const [id, expected] of pairs) {
    const el = shadowRoot.getElementById(id) as HTMLInputElement | null;
    if (!el) continue;
    if (forceAll || shadowRoot.activeElement !== el) {
      const text = String(expected);
      if (el.value !== text) el.value = text;
    }
  }
}

function collectPatchFromForm() {
  const curQg = currentSettings?.modules?.quotaGuard;
  const curDs = currentSettings?.modules?.devServers;
  const num = (id: string, fallback: number) => {
    const el = $(id) as HTMLInputElement;
    const raw = el.value.trim();
    if (raw === '') return fallback;
    const val = Number(raw);
    return Number.isFinite(val) ? val : fallback;
  };
  const checked = (id: string) => ($(id) as HTMLInputElement).checked;
  const val = (id: string) => ($(id) as HTMLSelectElement).value;

  const roles: Record<string, string> = {};
  for (const def of ROLE_DEFS) {
    const m = (shadowRoot.getElementById(`role-model-${def.key}`) as HTMLSelectElement | null)?.value;
    const e = (shadowRoot.getElementById(`role-effort-${def.key}`) as HTMLSelectElement | null)?.value;
    if (m && e) roles[def.key] = `${m}-${e}`;
  }

  return {
    enabled: checked('global-enabled'),
    autoUpdate: {
      autoCheckOnStart: checked('auto-check-start'),
      autoInstallOnIdle: checked('auto-install-idle')
    },
    modules: {
      quotaGuard: {
        enabled: checked('qg-enabled'),
        quota: {
          enabled: checked('quota-enabled'),
          blockThirdPartyPool: checked('block-3p'),
          singleSession5hWindDownPct: num('single-5h-pct', curQg?.quota?.singleSession5hWindDownPct ?? 3),
          swarm5hSoftFreezePct: num('swarm-5h-soft-pct', curQg?.quota?.swarm5hSoftFreezePct ?? 5),
          swarm5hHardWindDownPct: num('swarm-5h-hard-pct', curQg?.quota?.swarm5hHardWindDownPct ?? 3),
          weeklySoftFreezePct: num('weekly-soft-pct', curQg?.quota?.weeklySoftFreezePct ?? 2),
          weeklyWindDownPct: num('weekly-pct', curQg?.quota?.weeklyWindDownPct ?? 2),
          freshnessMinutes: num('freshness-min', curQg?.quota?.freshnessMinutes ?? 10)
        },
        cacheProtection: {
          coldStartBreakerEnabled: checked('cold-breaker'),
          coldStartMinCtxTokens: Math.round(
            num('cold-ctx-k', Math.round((curQg?.cacheProtection?.coldStartMinCtxTokens ?? 150000) / 1000)) * 1000
          ),
          coldStartIdleMinutes: num('cold-idle-min', curQg?.cacheProtection?.coldStartIdleMinutes ?? 60),
          blockDuplicateSameModelSwitch: checked('block-dup-switch'),
          blockLargeCtxModelSwitch: checked('block-large-switch'),
          largeCtxSwitchThresholdTokens: Math.round(
            num('large-ctx-k', Math.round((curQg?.cacheProtection?.largeCtxSwitchThresholdTokens ?? 150000) / 1000)) * 1000
          ),
          largeCtxSwitchAction: val('large-ctx-action')
        },
        modelRouting: {
          requireExplicitSwarmModel: checked('req-explicit-model'),
          autoFillModelByRoleName: checked('autofill-role-model'),
          enforceMonitorModel: checked('enforce-monitor'),
          enforceResearchSubagentFlash: checked('enforce-research'),
          researchSubagentModel: val('research-model'),
          roles
        },
        swarmWorkflow: {
          autoReviewLoopEnabled: checked('auto-review-loop'),
          stopGateRequireReview: checked('stop-gate'),
          escalationRetryLimit: num('escalation-limit', curQg?.swarmWorkflow?.escalationRetryLimit ?? 2)
        }
      },
      devServers: {
        enabled: checked('ds-enabled'),
        overviewPanelEnabled: checked('ds-overview-enabled'),
        agentToolsEnabled: checked('ds-agent-tools'),
        autoEnableCdp: checked('ds-auto-cdp'),
        autoDetectEnabled: checked('ds-auto-detect'),
        stopOnHostExit: checked('ds-stop-on-exit'),
        maxLogLines: num('ds-max-log-lines', curDs?.maxLogLines ?? 1000),
        readyTimeoutSec: num('ds-ready-timeout-sec', curDs?.readyTimeoutSec ?? 30),
        showOtherWorkspaces: checked('ds-show-other-ws')
      },
      insights: {
        enabled: checked('insights-enabled'),
        sessionTabsEnabled: checked('insights-session-tabs'),
        resetTabOnConversationChange: checked('insights-reset-tab'),
        fleetTabVisibility: val('insights-fleet-visibility'),
        defaultOverviewRange: val('insights-default-range'),
        defaultTimelineGranularity: val('insights-timeline-granularity'),
        defaultTimelineMode: val('insights-timeline-mode')
      }
    }
  };
}

function cancelPendingSaveTimer() {
  if (saveTimer !== null) {
    window.clearTimeout(saveTimer);
    saveTimer = null;
  }
}

function scheduleSave(delayMs = 250, forceSyncAfterSave = false) {
  if (disposed || isRendering || !currentSettings) return;
  cancelPendingSaveTimer();
  const capturedEpoch = stateEpoch;
  setStatus('正在保存…');
  saveTimer = window.setTimeout(() => {
    saveTimer = null;
    if (disposed || capturedEpoch !== stateEpoch) return;
    const patch = collectPatchFromForm();
    pendingSaveChain = pendingSaveChain.then(async () => {
      if (disposed || capturedEpoch !== stateEpoch) return;
      try {
        const res = await callAppTool('tg_save_settings', { patch });
        if (disposed || capturedEpoch !== stateEpoch) return;
        const sc = res?.structuredContent as any;
        if (!sc?.settings) {
          throw new Error('服务端未返回已保存的配置');
        }
        currentSettings = sc.settings;
        $('settings-form').classList.toggle(
          'is-disabled-area',
          !sc.settings.enabled || !sc.settings.modules.quotaGuard.enabled
        );
        $('dev-servers-form').classList.toggle(
          'is-disabled-area',
          !sc.settings.enabled || sc.settings.modules?.devServers?.enabled === false
        );
        syncNumericFieldsFromSettings(sc.settings, forceSyncAfterSave);
        syncInsightsRangeFromSettings(sc.settings);
        if (sc.quota) renderQuota(sc.quota);
        if (sc.updateState) renderUpdateState(sc.updateState);
        const timeText = new Date().toLocaleTimeString('zh-CN', { hour12: false });
        setStatus(`已保存 ${timeText}`);
      } catch (err: any) {
        if (!disposed && capturedEpoch === stateEpoch) {
          setStatus(`保存失败：${err?.message || '请重试'}`, true);
        }
      }
    });
  }, delayMs);
}

function formatTime(ts: number): string {
  if (!ts) return '-';
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}:${ss}`;
}

function renderCacheStatsTile() {
  const tile = shadowRoot.getElementById('stat-cache-tile');
  const valueEl = shadowRoot.getElementById('stat-cache-hit-rate');
  const metaEl = shadowRoot.getElementById('stat-cache-breakdown');
  if (!tile || !valueEl || !metaEl) return;

  const s24 = currentCacheStats?.summary24h;
  const s7d = currentCacheStats?.summary7d;
  const calls24 = Number(s24?.calls) || 0;
  const hit24 = typeof s24?.hitRatePct === 'number' ? s24.hitRatePct : null;
  const hit7d = typeof s7d?.hitRatePct === 'number' ? s7d.hitRatePct : null;
  const drops24 = Number(s24?.unexpectedDrops) || 0;
  const waste24 = Number(s24?.unexpectedWasteUsd) || 0;

  if (calls24 === 0 || hit24 === null) {
    valueEl.textContent = '-';
    metaEl.textContent = hit7d !== null ? `24h 暂无调用 · 7d ${hit7d.toFixed(1)}%` : '24h 暂无采样 · 7d -';
    tile.classList.remove('stat-tile-warn');
    return;
  }

  valueEl.textContent = `${hit24.toFixed(1)}%`;
  const dropText = drops24 > 0 ? `掉0 ${drops24}次 ($${waste24.toFixed(2)})` : '掉0 0次';
  const sevenDayText = hit7d !== null ? `7d ${hit7d.toFixed(1)}%` : '7d -';
  metaEl.textContent = `${dropText} · ${sevenDayText}`;
  tile.classList.toggle('stat-tile-warn', drops24 > 0 || hit24 < 70);
}

function renderEventStats() {
  const routes = Number(currentRoutingStats?.lightweightRoutes) || 0;
  const hydrogenCount = Number(currentRoutingStats?.byFamily?.hydrogen) || 0;
  const flashCount = Number(currentRoutingStats?.byFamily?.flash) || 0;
  const routeSavedUsd = Number(currentRoutingStats?.estimatedSavedUsd) || 0;

  let blockedCount = 0;
  let overwriteCount = 0;
  let noticeCount = 0;
  let guardSavedUsd = 0;
  for (const item of currentEvents) {
    if (item.action === 'deny' || item.action === 'terminate' || item.action === 'force_ask') {
      blockedCount += 1;
    } else if (item.action === 'overwrite') {
      overwriteCount += 1;
    } else if (item.action === 'inject' || item.action === 'continue') {
      noticeCount += 1;
    }
    if (item.action !== 'anomaly') {
      guardSavedUsd += Number(item.estimatedSavedUsd) || 0;
    }
  }

  const totalSavedUsd = routeSavedUsd + guardSavedUsd;
  $('stat-lightweight-count').textContent = `${routes} 次`;
  $('stat-lightweight-breakdown').textContent = `Hydrogen ${hydrogenCount} / Flash ${flashCount}`;
  $('stat-blocked-count').textContent = `${blockedCount} 次`;
  $('stat-blocked-breakdown').textContent = `改写 ${overwriteCount} / 提醒 ${noticeCount}`;
  $('stat-total-saved').textContent = `$${totalSavedUsd.toFixed(2)}`;
  $('stat-saved-breakdown').textContent = `轻量分流 $${routeSavedUsd.toFixed(2)} + 缓存防护 $${guardSavedUsd.toFixed(2)}`;
  renderCacheStatsTile();
}

async function refreshEventsQuietly() {
  if (disposed || !isAppConnected) return;
  const reqSeq = ++eventsRefreshSeq;
  try {
    const res = await callAppTool('tg_get_events', { limit: 200 });
    if (disposed || reqSeq !== eventsRefreshSeq) return;
    const sc = res?.structuredContent as any;
    if (Array.isArray(sc?.events)) {
      currentEvents = sc.events;
    }
    if (sc?.routingStats && typeof sc.routingStats === 'object') {
      currentRoutingStats = sc.routingStats;
    }
    if (sc?.cacheStats && typeof sc.cacheStats === 'object') {
      currentCacheStats = sc.cacheStats;
    }
    renderEvents();
  } catch {
    // 切换页签静默刷新失败不打断用户浏览
  }
}

function renderEvents() {
  renderEventStats();

  const eventFilter = ($('filter-event') as HTMLSelectElement).value;
  const actionFilter = ($('filter-action') as HTMLSelectElement).value;

  const filtered = currentEvents.filter((item) => {
    if (eventFilter && item.event !== eventFilter) return false;
    if (actionFilter && item.action !== actionFilter) return false;
    return true;
  });

  $('events-count-badge').textContent = String(currentEvents.length);
  const savedSum = filtered.reduce(
    (acc, item) => acc + (item.action !== 'anomaly' ? (Number(item.estimatedSavedUsd) || 0) : 0),
    0
  );
  $('events-summary').textContent = `当前筛选 ${filtered.length} 条 | 缓存防护节省 $${savedSum.toFixed(2)}`;

  const tbody = $('events-tbody');
  tbody.textContent = '';

  if (filtered.length === 0) {
    const tr = document.createElement('tr');
    tr.className = 'empty-row';
    const td = document.createElement('td');
    td.colSpan = 6;
    td.textContent = currentEvents.length === 0 ? '暂无拦截或守护记录' : '当前筛选条件下无匹配记录';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  for (const item of filtered) {
    const tr = document.createElement('tr');

    const thTime = document.createElement('th');
    thTime.scope = 'row';
    thTime.textContent = formatTime(item.ts);

    const tdEvent = document.createElement('td');
    tdEvent.textContent = item.event;

    const tdRule = document.createElement('td');
    const tag = document.createElement('span');
    tag.className = `action-tag act-${item.action}`;
    tag.textContent = ACTION_LABELS[item.action] || item.action;
    const ruleText = document.createTextNode(RULE_LABELS[item.rule] || item.rule);
    tdRule.append(tag, ruleText);

    const tdTarget = document.createElement('td');
    const shortConv = item.conversationId ? item.conversationId.slice(0, 8) : '';
    tdTarget.textContent = item.target
      ? (shortConv ? `${item.target} (${shortConv})` : item.target)
      : (shortConv || '-');

    const tdReason = document.createElement('td');
    tdReason.textContent = item.reason || '-';

    const tdSaved = document.createElement('td');
    tdSaved.textContent = item.action !== 'anomaly' && item.estimatedSavedUsd > 0
      ? `$${item.estimatedSavedUsd.toFixed(2)}`
      : '-';

    tr.append(thTime, tdEvent, tdRule, tdTarget, tdReason, tdSaved);
    tbody.appendChild(tr);
  }
}

function hydrateState(sc: any, opts: { expectedEventsSeq?: number } = {}) {
  if (!sc) return;
  if (typeof sc.repositoryUrl === 'string' && sc.repositoryUrl) {
    currentRepositoryUrl = sc.repositoryUrl;
  }
  if (sc.catalog) currentCatalog = sc.catalog;
  if (sc.settings) renderSettings(sc.settings);
  if (sc.quota !== undefined) renderQuota(sc.quota);
  if (sc.pricingInfo && typeof sc.pricingInfo === 'object') {
    currentPricingInfo = sc.pricingInfo;
    renderPricingStatus();
  }
  if (sc.quotaHistory && typeof sc.quotaHistory === 'object') {
    currentQuotaHistory = sc.quotaHistory;
    renderQuotaHistory();
  }
  if (sc.updateState || sc.version) {
    renderUpdateState(sc.updateState, sc.version);
  }
  const hasEventsPayload = Array.isArray(sc.events) ||
    Boolean(sc.routingStats && typeof sc.routingStats === 'object') ||
    Boolean(sc.cacheStats && typeof sc.cacheStats === 'object');
  if (hasEventsPayload) {
    const canApplyEvents = opts.expectedEventsSeq !== undefined
      ? opts.expectedEventsSeq === eventsRefreshSeq
      : true;
    if (canApplyEvents) {
      if (opts.expectedEventsSeq === undefined) {
        eventsRefreshSeq += 1;
      }
      if (sc.routingStats && typeof sc.routingStats === 'object') {
        currentRoutingStats = sc.routingStats;
      }
      if (sc.cacheStats && typeof sc.cacheStats === 'object') {
        currentCacheStats = sc.cacheStats;
      }
      if (Array.isArray(sc.events)) {
        currentEvents = sc.events;
      }
      renderEvents();
    }
  }
  if (typeof sc.initialTab === 'string' && VALID_TABS.has(sc.initialTab)) {
    selectTab(sc.initialTab, { skipEventsRefresh: hasEventsPayload });
  }
}

async function refreshAll({ forceQuota = false, refreshInsights = false } = {}) {
  if (disposed) return;
  cancelPendingSaveTimer();
  setStatus('正在刷新…');
  const next = pendingSaveChain.then(async () => {
    if (disposed) return;
    const capturedEventsSeq = ++eventsRefreshSeq;
    let stateError: any = null;
    try {
      const res = await callAppTool('tg_get_state', forceQuota ? { refreshQuota: true } : {});
      if (disposed) return;
      hydrateState(res?.structuredContent, { expectedEventsSeq: capturedEventsSeq });
    } catch (err: any) {
      stateError = err;
    }
    if (disposed) return;
    try {
      if (!stateError && currentActiveTab === 'dev-servers' && isAppConnected) {
        await refreshDevServersStatus({ silent: true });
      } else if (currentActiveTab === 'insights' && isAppConnected) {
        ensureInsightsMounted();
        if (insightsView && (forceQuota || refreshInsights)) {
          insightsPendingRefresh = false;
          await insightsView.refresh({ forceRefresh: Boolean(forceQuota) });
        }
      }
      if (!disposed) {
        if (stateError) {
          setStatus(`刷新失败：${stateError?.message || '连接异常'}`, true);
        } else {
          setStatus('已同步最新状态');
        }
      }
    } catch (err: any) {
      if (!disposed) setStatus(`刷新失败：${err?.message || '连接异常'}`, true);
    }
  });
  pendingSaveChain = next;
  await next;
}

// 页签切换（同步 aria-selected、focusgroupstart、hidden="until-found" 与 beforematch）
const tabButtons = [
  { id: 'insights', btn: $('tab-insights'), panel: $('panel-insights') },
  { id: 'quota-guard', btn: $('tab-quota-guard'), panel: $('panel-quota-guard') },
  { id: 'dev-servers', btn: $('tab-dev-servers'), panel: $('panel-dev-servers') },
  { id: 'events', btn: $('tab-events'), panel: $('panel-events') }
];

function stopDevServersPolling() {
  if (devServersPollTimer !== null) {
    window.clearInterval(devServersPollTimer);
    devServersPollTimer = null;
  }
}

function startDevServersPolling() {
  stopDevServersPolling();
  if (currentActiveTab !== 'dev-servers' || document.hidden || !isAppConnected) return;
  devServersPollTimer = window.setInterval(() => {
    if (currentActiveTab !== 'dev-servers' || document.hidden || !isAppConnected) {
      stopDevServersPolling();
      return;
    }
    void refreshDevServersStatus({ silent: true });
  }, 4000);
}

function syncModuleNavState(targetId: string) {
  const navInsights = $('nav-insights');
  const navQuota = $('nav-quota-guard');
  const navServers = $('nav-dev-servers');
  const isInsights = targetId === 'insights';
  const isQuota = targetId === 'quota-guard';
  const isServers = targetId === 'dev-servers';
  navInsights.classList.toggle('is-active', isInsights);
  navQuota.classList.toggle('is-active', isQuota);
  navServers.classList.toggle('is-active', isServers);
  if (isInsights) navInsights.setAttribute('aria-current', 'page');
  else navInsights.removeAttribute('aria-current');
  if (isQuota) navQuota.setAttribute('aria-current', 'page');
  else navQuota.removeAttribute('aria-current');
  if (isServers) navServers.setAttribute('aria-current', 'page');
  else navServers.removeAttribute('aria-current');
}

function selectTab(targetId: string, tabOpts: { skipEventsRefresh?: boolean } = {}) {
  if (!VALID_TABS.has(targetId)) return;
  const wasDevServers = currentActiveTab === 'dev-servers';
  currentActiveTab = targetId;

  for (const t of tabButtons) {
    const active = t.id === targetId;
    t.btn.setAttribute('aria-selected', String(active));
    t.btn.toggleAttribute('focusgroupstart', active);
    if (active) {
      t.panel.removeAttribute('hidden');
      t.btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } else {
      t.panel.setAttribute('hidden', 'until-found');
    }
  }
  syncModuleNavState(targetId);

  if (targetId === 'dev-servers') {
    if (isAppConnected) {
      if (!wasDevServers) {
        void refreshDevServersStatus({ silent: true });
      }
      startDevServersPolling();
    }
  } else {
    stopDevServersPolling();
    if (targetId === 'insights') {
      ensureInsightsMounted();
      if (insightsPendingRefresh && insightsView && isAppConnected) {
        insightsPendingRefresh = false;
        void insightsView.refresh({ forceRefresh: false });
      }
    } else if (targetId === 'events' && isAppConnected && !tabOpts.skipEventsRefresh) {
      void refreshEventsQuietly();
    }
  }
}

for (let i = 0; i < tabButtons.length; i++) {
  const item = tabButtons[i];
  item.btn.addEventListener('click', () => selectTab(item.id));
  item.btn.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      let nextIdx = i;
      if (e.key === 'ArrowRight') nextIdx = (i + 1) % tabButtons.length;
      else if (e.key === 'ArrowLeft') nextIdx = (i - 1 + tabButtons.length) % tabButtons.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = tabButtons.length - 1;
      selectTab(tabButtons[nextIdx].id);
      tabButtons[nextIdx].btn.focus();
    }
  });
  item.panel.addEventListener('beforematch', () => selectTab(item.id));
}

$('nav-insights').addEventListener('click', () => selectTab('insights'));
$('nav-quota-guard').addEventListener('click', () => selectTab('quota-guard'));
$('nav-dev-servers').addEventListener('click', () => selectTab('dev-servers'));

const onVisibilityChange = () => {
  if (disposed) return;
  if (document.hidden) {
    stopDevServersPolling();
  } else if (currentActiveTab === 'dev-servers' && isAppConnected) {
    void refreshDevServersStatus({ silent: true });
    startDevServersPolling();
  }
};

const onPageHide = () => {
  stopDevServersPolling();
  if (logsGrepTimer !== null) {
    window.clearTimeout(logsGrepTimer);
    logsGrepTimer = null;
  }
};

document.addEventListener('visibilitychange', onVisibilityChange);
window.addEventListener('pagehide', onPageHide);

// 原生 <dialog> 确认弹窗（带重入防护与 close 事件兜底）
function confirmAction(title: string, message: string): Promise<boolean> {
  const dlg = $('confirm-dialog') as HTMLDialogElement;
  if (dlg.open) dlg.close();
  $('confirm-title').textContent = title;
  $('confirm-message').textContent = message;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val: boolean) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (dlg.open) dlg.close();
      resolve(val);
    };
    const onCancel = () => finish(false);
    const onOk = () => finish(true);
    const onClose = () => finish(false);
    const cleanup = () => {
      $('confirm-cancel').removeEventListener('click', onCancel);
      $('confirm-ok').removeEventListener('click', onOk);
      dlg.removeEventListener('cancel', onClose);
      dlg.removeEventListener('close', onClose);
    };
    $('confirm-cancel').addEventListener('click', onCancel);
    $('confirm-ok').addEventListener('click', onOk);
    dlg.addEventListener('cancel', onClose);
    dlg.addEventListener('close', onClose);
    dlg.showModal();
  });
}

function bindSettingsFormEvents(formEl: HTMLElement) {
  formEl.addEventListener('change', (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target instanceof HTMLInputElement && target.type === 'number') {
      if (!isNumericInputValid(target)) {
        syncNumericFieldsFromSettings(currentSettings, true);
        return;
      }
      scheduleSave(0, true);
    } else {
      scheduleSave(0);
    }
  });
  formEl.addEventListener('input', (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (target instanceof HTMLInputElement && target.type === 'number') {
      // 退格清空或越界非法输入态暂不自动落盘（忽略 stepMismatch，允许任意合法自定义整数/小数）
      if (!isNumericInputValid(target)) return;
      scheduleSave(450, false);
    }
  });
  formEl.addEventListener('focusout', (e) => {
    const target = e.target as HTMLElement | null;
    if (target instanceof HTMLInputElement && target.type === 'number') {
      if (!isNumericInputValid(target)) {
        syncNumericFieldsFromSettings(currentSettings, true);
      }
    }
  });
}

// 绑定表单与工具栏事件
$('global-enabled').addEventListener('change', () => scheduleSave(0));
$('qg-enabled').addEventListener('change', () => scheduleSave(0));
$('ds-enabled').addEventListener('change', () => scheduleSave(0));
bindSettingsFormEvents($('settings-form'));
bindSettingsFormEvents($('dev-servers-form'));

const SERVER_STATUS_META: Record<string, { label: string; tone: string }> = {
  running: { label: '运行中', tone: 'is-ok' },
  attached: { label: '外部附着', tone: 'is-ok' },
  starting: { label: '启动中', tone: 'is-warn' },
  stopping: { label: '停止中', tone: 'is-warn' },
  crashed: { label: '已崩溃', tone: 'is-danger' },
  stopped: { label: '已停止', tone: 'is-muted' }
};

const ACTIVE_SERVER_STATUSES = new Set(['running', 'starting', 'stopping', 'attached']);

function formatLogTime(ts: number): string {
  if (!ts) return '--:--:--';
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mi}:${ss}`;
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 沙盒 iframe 可能限制 Clipboard API，回退选区复制
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', 'true');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    area.style.pointerEvents = 'none';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

function getPatchedLauncherCount(launcher: DevServersHealth['launcher'] | undefined): number {
  if (!launcher) return 0;
  if (Array.isArray(launcher.patchedLaunchers)) return launcher.patchedLaunchers.length;
  const n = Number(launcher.patchedLaunchers);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function renderDevServersTableRows(list: ServerRuntimeState[], sidecarReady: boolean, errorText = '') {
  const tbody = $('dev-servers-tbody');
  tbody.textContent = '';

  if (errorText) {
    const tr = document.createElement('tr');
    tr.className = 'empty-row';
    const td = document.createElement('td');
    td.colSpan = 6;
    td.textContent = errorText;
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  if (!sidecarReady) {
    const tr = document.createElement('tr');
    tr.className = 'empty-row';
    const td = document.createElement('td');
    td.colSpan = 6;
    td.textContent = 'Sidecar 尚未就绪，暂无托管中的开发服务器';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  if (list.length === 0) {
    const tr = document.createElement('tr');
    tr.className = 'empty-row';
    const td = document.createElement('td');
    td.colSpan = 6;
    td.textContent = '当前所有工作区均无运行中或异常退出的开发服务器';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  for (const item of list) {
    const tr = document.createElement('tr');

    const thWs = document.createElement('th');
    thWs.scope = 'row';
    thWs.textContent = item.workspaceName || item.workspaceRoot || '-';
    if (item.workspaceRoot) thWs.title = item.workspaceRoot;

    const tdName = document.createElement('td');
    const nameWrap = document.createElement('span');
    nameWrap.className = 'srv-name-wrap';
    const nameEl = document.createElement('span');
    nameEl.className = 'srv-name';
    nameEl.textContent = item.name || '-';
    const sourceEl = document.createElement('span');
    sourceEl.className = 'srv-source-tag';
    sourceEl.textContent = item.source === 'private' ? '私密' : 'launch.json';
    nameWrap.append(nameEl, sourceEl);
    tdName.appendChild(nameWrap);

    const tdStatus = document.createElement('td');
    const meta = SERVER_STATUS_META[item.status] || { label: item.status || '未知', tone: 'is-muted' };
    const badge = document.createElement('span');
    badge.className = `srv-status-badge ${meta.tone}`;
    const dot = document.createElement('span');
    dot.className = 'srv-dot';
    dot.setAttribute('aria-hidden', 'true');
    const statusText = document.createTextNode(meta.label);
    badge.append(dot, statusText);
    tdStatus.appendChild(badge);

    const tdPort = document.createElement('td');
    tdPort.className = 'srv-port-cell';
    if (item.actualPort) {
      tdPort.textContent = `:${item.actualPort}`;
    } else if (item.configuredPort) {
      tdPort.textContent = `:${item.configuredPort} (配置)`;
    } else {
      tdPort.textContent = '-';
    }
    if (item.url) tdPort.title = item.url;

    const tdSummary = document.createElement('td');
    tdSummary.className = 'srv-error-cell';
    if (item.error) {
      tdSummary.classList.add('is-error');
      tdSummary.textContent = item.error;
      tdSummary.title = item.error;
    } else if (item.pid) {
      tdSummary.textContent = `PID ${item.pid}`;
    } else {
      tdSummary.textContent = '-';
    }

    const tdActions = document.createElement('td');
    const actionsWrap = document.createElement('div');
    actionsWrap.className = 'srv-row-actions';

    const btnOpen = document.createElement('button');
    btnOpen.type = 'button';
    btnOpen.className = 'btn btn-sm';
    btnOpen.textContent = '打开预览';
    btnOpen.disabled = !item.url;
    if (!item.url) btnOpen.title = '暂无可用的本机预览地址';
    btnOpen.addEventListener('click', () => {
      void runDevServerRowAction('openUrl', item, btnOpen);
    });

    const btnLogs = document.createElement('button');
    btnLogs.type = 'button';
    btnLogs.className = 'btn btn-sm';
    btnLogs.textContent = '查看日志';
    btnLogs.addEventListener('click', () => {
      openServerLogsDialog(item);
    });

    const rowBusy = isStoppingAllServers || busyServerKeys.has(item.instanceKey);

    const btnRestart = document.createElement('button');
    btnRestart.type = 'button';
    btnRestart.className = 'btn btn-sm';
    btnRestart.textContent = '重启';
    btnRestart.disabled = rowBusy;
    btnRestart.addEventListener('click', () => {
      void runDevServerRowAction('restart', item, btnRestart);
    });

    const btnStop = document.createElement('button');
    btnStop.type = 'button';
    btnStop.className = 'btn btn-sm btn-danger';
    btnStop.textContent = '停止';
    btnStop.disabled = rowBusy || item.status === 'stopped' || item.status === 'crashed' || item.status === 'stopping';
    btnStop.addEventListener('click', () => {
      void runDevServerRowAction('stop', item, btnStop);
    });

    actionsWrap.append(btnOpen, btnLogs, btnRestart, btnStop);
    tdActions.appendChild(actionsWrap);

    tr.append(thWs, tdName, tdStatus, tdPort, tdSummary, tdActions);
    tbody.appendChild(tr);
  }
}

function renderDevServersStatus(st: DevServersStatusPayload) {
  const sidecarBadge = $('ds-sidecar-badge');
  const cdpBadge = $('ds-cdp-badge');
  const noteEl = $('ds-cdp-note');
  const list = Array.isArray(st.running) ? st.running : [];
  const activeCount = list.filter((item) => ACTIVE_SERVER_STATUSES.has(item.status)).length;
  const badgeCount = typeof st.health?.runningCount === 'number' ? st.health.runningCount : activeCount;

  $('servers-count-badge').textContent = String(badgeCount);

  if (st.sidecarReady && st.health) {
    sidecarBadge.className = 'status-pill is-ok';
    sidecarBadge.textContent = `运行中 · PID ${st.health.pid} · v${st.health.version}`;
  } else {
    sidecarBadge.className = 'status-pill is-warn';
    sidecarBadge.textContent = '未启动';
  }

  const cdp = st.health?.cdp;
  const launcher = st.health?.launcher;
  const patchedCount = getPatchedLauncherCount(launcher);

  if (!st.sidecarReady || !st.health) {
    cdpBadge.className = 'status-pill is-muted';
    cdpBadge.textContent = '未检测到调试端口';
    noteEl.textContent = st.sidecarError || '天工 Sidecar 尚未运行，请重启 Antigravity 以激活服务器管理底座。';
  } else if (cdp?.connected) {
    const winCount = Number(cdp.attachedWindows || 0);
    cdpBadge.className = 'status-pill is-ok';
    cdpBadge.textContent = `已连接 ${winCount} 个窗口`;
    noteEl.textContent = `已挂载至会话概览面板（已修补启动入口 ${patchedCount} 处）。`;
  } else {
    cdpBadge.className = 'status-pill is-warn';
    cdpBadge.textContent = '未检测到调试端口';
    if (launcher?.blockedUntil && launcher.blockedUntil > Date.now()) {
      noteEl.textContent = `自动重启已被安全策略暂时拦截（至 ${formatTime(launcher.blockedUntil)}），请复制下方手动启动命令执行。`;
    } else if (cdp?.lastError) {
      noteEl.textContent = `未检测到调试端口：${cdp.lastError}`;
    } else if (patchedCount > 0) {
      noteEl.textContent = `已修补 ${patchedCount} 处启动快捷方式，重启 Antigravity 后自动生效。`;
    } else {
      noteEl.textContent = '未检测到调试端口；可点击上方按钮修补并重启，或直接使用下方跨工作区兜底管理表。';
    }
  }

  if (st.manualCommand) {
    ($('ds-manual-cmd-input') as HTMLInputElement).value = st.manualCommand;
    if (launcher?.blockedUntil && launcher.blockedUntil > Date.now()) {
      $('ds-manual-cmd-wrap').removeAttribute('hidden');
    }
  }

  $('ds-running-summary').textContent = st.sidecarReady
    ? `共 ${list.length} 项 · ${activeCount} 项活跃`
    : 'Sidecar 未就绪';
  ($('btn-ds-stop-all') as HTMLButtonElement).disabled = isStoppingAllServers || !st.sidecarReady || activeCount === 0;
  renderDevServersTableRows(list, Boolean(st.sidecarReady));
}

async function refreshDevServersStatus(options: { silent?: boolean } = {}) {
  if (disposed || !isAppConnected) return;
  if (options.silent && devServersPollInFlight) return;

  const reqSeq = ++devServersStatusSeq;
  devServersPollInFlight = true;
  if (!options.silent) setStatus('正在刷新服务器状态…');

  try {
    const res = await callAppTool('tg_dev_servers_status', {});
    if (disposed || reqSeq !== devServersStatusSeq) return;
    const sc = res?.structuredContent as DevServersStatusPayload | undefined;
    if (!sc) throw new Error('服务端未返回服务器状态');
    lastDevServersStatus = sc;
    renderDevServersStatus(sc);
    if (!options.silent) setStatus('已刷新服务器状态');
  } catch (err: any) {
    if (disposed || reqSeq !== devServersStatusSeq) return;
    const msg = err?.message || '状态获取失败';
    $('ds-sidecar-badge').className = 'status-pill is-danger';
    $('ds-sidecar-badge').textContent = '状态异常';
    $('ds-cdp-badge').className = 'status-pill is-muted';
    $('ds-cdp-badge').textContent = '未知';
    $('ds-cdp-note').textContent = `读取 Sidecar 状态失败：${msg}`;
    $('ds-running-summary').textContent = '读取失败';
    ($('btn-ds-stop-all') as HTMLButtonElement).disabled = true;
    renderDevServersTableRows([], false, `读取服务列表失败：${msg}`);
    if (!options.silent) setStatus(`刷新服务器状态失败：${msg}`, true);
  } finally {
    if (reqSeq === devServersStatusSeq) {
      devServersPollInFlight = false;
    }
  }
}

async function runDevServerRowAction(
  action: 'restart' | 'stop' | 'openUrl',
  item: ServerRuntimeState,
  triggerBtn: HTMLButtonElement
) {
  const prevDisabled = triggerBtn.disabled;
  triggerBtn.disabled = true;
  if (action !== 'openUrl') {
    busyServerKeys.add(item.instanceKey);
    if (lastDevServersStatus) {
      renderDevServersStatus(lastDevServersStatus);
    }
  }
  try {
    if (action === 'openUrl') {
      if (!isSafeLoopbackUrl(item.url)) {
        throw new Error('预览地址仅允许本机环回地址');
      }
      await callAppTool('tg_dev_servers_action', { action: 'openUrl', url: item.url });
      if (disposed) return;
      setStatus(`已在浏览器打开 ${item.url}`);
      return;
    }

    const actionLabel = action === 'restart' ? '重启' : '停止';
    setStatus(`正在${actionLabel} ${item.name}…`);
    await callAppTool('tg_dev_servers_action', {
      action,
      workspaceRoot: item.workspaceRoot,
      name: item.name
    });
    if (disposed) return;
    setStatus(`已${actionLabel} ${item.name}`);
    await refreshDevServersStatus({ silent: true });
  } catch (err: any) {
    if (disposed) return;
    setStatus(`操作失败：${err?.message || '请重试'}`, true);
  } finally {
    if (action !== 'openUrl') {
      busyServerKeys.delete(item.instanceKey);
    }
    if (disposed) return;
    if (action !== 'openUrl') {
      if (lastDevServersStatus) {
        renderDevServersStatus(lastDevServersStatus);
      } else {
        triggerBtn.disabled = prevDisabled;
      }
    } else {
      triggerBtn.disabled = prevDisabled;
    }
  }
}

async function runCdpAction(
  action: 'patchLaunchers' | 'restoreLaunchers' | 'relaunchWithCdp' | 'getManualCommand',
  triggerBtn: HTMLButtonElement
) {
  triggerBtn.disabled = true;
  try {
    if (action === 'relaunchWithCdp') {
      const ok = await confirmAction(
        '立即带调试端口重启',
        '将使用调试端口参数重启 Antigravity（当前对话记录会自动保留，托管中的开发服务将在退出前回收）。确定立即重启吗？'
      );
      if (disposed || !ok) return;
      setStatus('正在调度带调试端口重启…');
    } else if (action === 'patchLaunchers') {
      setStatus('正在扫描并修补启动快捷方式…');
    } else if (action === 'restoreLaunchers') {
      setStatus('正在还原启动快捷方式…');
    }

    const res = await callAppTool('tg_dev_servers_cdp_action', { action });
    if (disposed) return;
    const sc = (res?.structuredContent || {}) as any;

    if (action === 'getManualCommand') {
      const cmd = String(sc.command || lastDevServersStatus?.manualCommand || '').trim();
      if (!cmd) {
        throw new Error(sc.error || '未能生成手动启动命令');
      }
      const wrap = $('ds-manual-cmd-wrap');
      const input = $('ds-manual-cmd-input') as HTMLInputElement;
      input.value = cmd;
      wrap.removeAttribute('hidden');
      const copied = await copyTextToClipboard(cmd);
      if (disposed) return;
      if (copied) {
        setStatus('已复制手动启动命令到剪贴板');
      } else {
        input.focus();
        input.select();
        setStatus('当前环境限制自动剪贴板写入，请在下方输入框手动复制命令');
      }
      return;
    }

    if (action === 'relaunchWithCdp') {
      const verifiedFailed = sc.verified === false || Boolean(sc.verified && typeof sc.verified === 'object' && sc.verified.ok === false);
      if (!sc.scheduled || verifiedFailed) {
        const manualCmd = String(sc.manualCommand || lastDevServersStatus?.manualCommand || '').trim();
        if (manualCmd) {
          ($('ds-manual-cmd-input') as HTMLInputElement).value = manualCmd;
          $('ds-manual-cmd-wrap').removeAttribute('hidden');
        }
        setStatus(
          sc.error || '重启器未能在预期时间内响应（可能被安全软件拦截），请改用手动启动命令',
          true
        );
      } else {
        setStatus('已调度带调试端口重启，Antigravity 即将重新启动…');
      }
    } else {
      if (sc.ok === false) {
        throw new Error(sc.error || 'CDP 操作未成功');
      }

      if (action === 'patchLaunchers') {
        const count = Number.isFinite(Number(sc.patchedCount))
          ? Number(sc.patchedCount)
          : (Array.isArray(sc.updated) ? sc.updated.length : 0);
        setStatus(
          count > 0
            ? `已修补 ${count} 处启动入口，重启 Antigravity 后生效`
            : '未发现需要新增调试参数的启动入口'
        );
      } else if (action === 'restoreLaunchers') {
        const count = Array.isArray(sc.restored) ? sc.restored.length : (Number(sc.restored) || 0);
        setStatus(count > 0 ? `已还原 ${count} 处启动入口` : '没有需要还原的修补记录');
      }
    }

    await refreshDevServersStatus({ silent: true });
    if (disposed) return;
  } catch (err: any) {
    if (disposed) return;
    if (action === 'getManualCommand' && lastDevServersStatus?.manualCommand) {
      const cmd = lastDevServersStatus.manualCommand;
      $('ds-manual-cmd-wrap').removeAttribute('hidden');
      const input = $('ds-manual-cmd-input') as HTMLInputElement;
      input.value = cmd;
      const copied = await copyTextToClipboard(cmd);
      if (disposed) return;
      setStatus(copied ? '已复制手动启动命令到剪贴板' : '请在下方输入框手动复制启动命令');
      return;
    }
    setStatus(`操作失败：${err?.message || '请重试'}`, true);
  } finally {
    if (disposed) return;
    triggerBtn.disabled = false;
  }
}

function renderLogsViewer(lines: ServerLogLine[]) {
  const viewer = $('logs-viewer');
  viewer.textContent = '';
  if (lines.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'log-empty';
    empty.textContent = '暂无匹配的日志输出';
    viewer.appendChild(empty);
    return;
  }
  const frag = document.createDocumentFragment();
  for (const line of lines) {
    const row = document.createElement('div');
    const streamClass = line.stream === 'stderr' ? 'is-stderr' : (line.stream === 'system' ? 'is-system' : '');
    row.className = streamClass ? `log-line ${streamClass}` : 'log-line';

    const tsEl = document.createElement('span');
    tsEl.className = 'log-ts';
    tsEl.textContent = formatLogTime(line.ts);

    const streamEl = document.createElement('span');
    streamEl.className = 'log-stream';
    streamEl.textContent = line.stream === 'stderr' ? 'ERR' : (line.stream === 'system' ? 'SYS' : 'OUT');

    const textEl = document.createElement('span');
    textEl.className = 'log-text';
    textEl.textContent = line.text || '';

    row.append(tsEl, streamEl, textEl);
    frag.appendChild(row);
  }
  viewer.appendChild(frag);
  viewer.scrollTop = viewer.scrollHeight;
}

async function loadServerLogs() {
  if (disposed || !activeLogsTarget) return;
  const reqId = ++logsRequestSeq;
  const stream = ($('logs-stream-filter') as HTMLSelectElement).value || 'all';
  const grep = ($('logs-grep-input') as HTMLInputElement).value.trim();
  const statusEl = $('logs-status-msg');
  statusEl.classList.remove('is-error');
  statusEl.textContent = '正在读取日志…';

  try {
    const res = await callAppTool('tg_dev_servers_action', {
      action: 'logs',
      workspaceRoot: activeLogsTarget.workspaceRoot,
      name: activeLogsTarget.name,
      tail: 300,
      stream,
      ...(grep ? { grep } : {})
    });
    if (disposed || reqId !== logsRequestSeq || !activeLogsTarget) return;
    const sc = (res?.structuredContent || {}) as any;
    const lines = Array.isArray(sc.lines) ? (sc.lines as ServerLogLine[]) : [];
    currentLogLines = lines;
    const statusLabel = SERVER_STATUS_META[sc.status]?.label || sc.status || '-';
    const portLabel = sc.actualPort ? `:${sc.actualPort}` : '';
    const total = Number(sc.totalBuffered ?? lines.length);
    $('logs-dialog-meta').textContent = `${statusLabel}${portLabel ? ` · ${portLabel}` : ''} · 缓冲 ${total} 行 / 显示 ${lines.length} 行`;
    statusEl.textContent = `最近更新 ${formatLogTime(Date.now())}`;
    renderLogsViewer(lines);
  } catch (err: any) {
    if (disposed || reqId !== logsRequestSeq) return;
    statusEl.classList.add('is-error');
    statusEl.textContent = `读取日志失败：${err?.message || '请重试'}`;
  }
}

function openServerLogsDialog(item: ServerRuntimeState) {
  const dlg = $('server-logs-dialog') as HTMLDialogElement;
  activeLogsTarget = { workspaceRoot: item.workspaceRoot, name: item.name };
  currentLogLines = [];
  ($('logs-stream-filter') as HTMLSelectElement).value = 'all';
  ($('logs-grep-input') as HTMLInputElement).value = '';
  $('logs-dialog-title').textContent = `服务日志 · ${item.name}`;
  $('logs-dialog-meta').textContent = item.workspaceName || item.workspaceRoot || '';
  $('logs-status-msg').textContent = '';
  $('logs-viewer').textContent = '';
  if (!dlg.open) {
    dlg.showModal();
  }
  void loadServerLogs();
}

function closeServerLogsDialog() {
  if (logsGrepTimer !== null) {
    window.clearTimeout(logsGrepTimer);
    logsGrepTimer = null;
  }
  activeLogsTarget = null;
  currentLogLines = [];
  const dlg = $('server-logs-dialog') as HTMLDialogElement;
  if (dlg.open) dlg.close();
}

$('btn-cdp-patch').addEventListener('click', () => {
  void runCdpAction('patchLaunchers', $('btn-cdp-patch') as HTMLButtonElement);
});
$('btn-cdp-relaunch').addEventListener('click', () => {
  void runCdpAction('relaunchWithCdp', $('btn-cdp-relaunch') as HTMLButtonElement);
});
$('btn-cdp-copy-cmd').addEventListener('click', () => {
  void runCdpAction('getManualCommand', $('btn-cdp-copy-cmd') as HTMLButtonElement);
});
$('btn-cdp-restore').addEventListener('click', () => {
  void runCdpAction('restoreLaunchers', $('btn-cdp-restore') as HTMLButtonElement);
});

$('btn-ds-refresh').addEventListener('click', () => {
  void refreshDevServersStatus({ silent: false });
});
$('btn-ds-stop-all').addEventListener('click', async () => {
  const ok = await confirmAction('停止全部托管服务', '确定停止所有工作区中由天工启动或托管的开发服务器吗？');
  if (disposed || !ok) return;
  const btn = $('btn-ds-stop-all') as HTMLButtonElement;
  isStoppingAllServers = true;
  btn.disabled = true;
  if (lastDevServersStatus) {
    renderDevServersStatus(lastDevServersStatus);
  }
  setStatus('正在停止全部开发服务器…');
  try {
    await callAppTool('tg_dev_servers_action', { action: 'stopAll' });
    if (disposed) return;
    setStatus('已停止全部托管开发服务器');
  } catch (err: any) {
    if (disposed) return;
    setStatus(`全部停止失败：${err?.message || '请重试'}`, true);
  } finally {
    isStoppingAllServers = false;
    if (disposed) return;
    if (lastDevServersStatus) {
      renderDevServersStatus(lastDevServersStatus);
    }
    await refreshDevServersStatus({ silent: true });
  }
});

$('logs-stream-filter').addEventListener('change', () => {
  void loadServerLogs();
});
$('logs-grep-input').addEventListener('input', () => {
  if (logsGrepTimer !== null) window.clearTimeout(logsGrepTimer);
  logsGrepTimer = window.setTimeout(() => {
    logsGrepTimer = null;
    void loadServerLogs();
  }, 250);
});
$('logs-grep-input').addEventListener('keydown', (e: KeyboardEvent) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (logsGrepTimer !== null) {
      window.clearTimeout(logsGrepTimer);
      logsGrepTimer = null;
    }
    void loadServerLogs();
  }
});
$('btn-logs-refresh').addEventListener('click', () => {
  void loadServerLogs();
});
$('btn-logs-copy').addEventListener('click', async () => {
  const statusEl = $('logs-status-msg');
  statusEl.classList.remove('is-error');
  if (currentLogLines.length === 0) {
    statusEl.textContent = '当前没有可复制的日志内容';
    return;
  }
  const plain = currentLogLines
    .map((line) => `${formatLogTime(line.ts)} [${line.stream}] ${line.text}`)
    .join('\n');
  const copied = await copyTextToClipboard(plain);
  if (copied) {
    statusEl.textContent = `已复制 ${currentLogLines.length} 行纯文本日志`;
  } else {
    statusEl.classList.add('is-error');
    statusEl.textContent = '当前环境限制剪贴板写入，请在日志区手动选中复制';
  }
});
$('btn-logs-close').addEventListener('click', closeServerLogsDialog);
$('logs-close-top').addEventListener('click', closeServerLogsDialog);
$('server-logs-dialog').addEventListener('close', () => {
  if (logsGrepTimer !== null) {
    window.clearTimeout(logsGrepTimer);
    logsGrepTimer = null;
  }
  activeLogsTarget = null;
  currentLogLines = [];
});

$('filter-event').addEventListener('change', renderEvents);
$('filter-action').addEventListener('change', renderEvents);
$('quota-history-account').addEventListener('change', renderQuotaHistory);
$('quota-history-window').addEventListener('change', renderQuotaHistory);
$('btn-refresh').addEventListener('click', () => { void refreshAll({ forceQuota: true }); });

$('btn-reset-defaults').addEventListener('click', async () => {
  const ok = await confirmAction('恢复默认配置', '确定将天工全部额度守卫、上下文洞察与服务器管理配置恢复为推荐默认值吗？');
  if (disposed || !ok) return;
  // 取消未触发防抖并递增代次，串联至保存队列末尾彻底消除竞态覆盖
  cancelPendingSaveTimer();
  stateEpoch += 1;
  const resetEpoch = stateEpoch;
  setStatus('正在恢复默认…');
  pendingSaveChain = pendingSaveChain.then(async () => {
    if (disposed || resetEpoch !== stateEpoch) return;
    try {
      const res = await callAppTool('tg_reset_settings', {});
      if (disposed || resetEpoch !== stateEpoch) return;
      const sc = res?.structuredContent as any;
      if (!sc?.settings) throw new Error('服务端未返回重置后的配置');
      renderSettings(sc.settings);
      if (sc.quota) renderQuota(sc.quota);
      if (sc.updateState) renderUpdateState(sc.updateState);
      setStatus('已恢复默认配置');
      if (currentActiveTab === 'dev-servers') {
        void refreshDevServersStatus({ silent: true });
      }
    } catch (err: any) {
      if (!disposed && resetEpoch === stateEpoch) {
        setStatus(`恢复失败：${err?.message || '请重试'}`, true);
      }
    }
  });
});

$('btn-clear-events').addEventListener('click', async () => {
  const ok = await confirmAction('清空拦截日志', '确定清空全部历史拦截与守护记录吗？此操作仅清除拦截明细，保留轻量分流与缓存命中累计统计，且不可撤销。');
  if (disposed || !ok) return;
  const clearSeq = ++eventsRefreshSeq;
  try {
    const res = await callAppTool('tg_clear_events', {});
    if (disposed || clearSeq !== eventsRefreshSeq) return;
    const sc = res?.structuredContent as any;
    if (sc?.cleared !== true) {
      throw new Error('日志清空未成功');
    }
    currentEvents = Array.isArray(sc.events) ? sc.events : [];
    if (sc?.routingStats && typeof sc.routingStats === 'object') {
      currentRoutingStats = sc.routingStats;
    }
    if (sc?.cacheStats && typeof sc.cacheStats === 'object') {
      currentCacheStats = sc.cacheStats;
    }
    renderEvents();
    setStatus('已清空拦截日志');
  } catch (err: any) {
    if (!disposed && clearSeq === eventsRefreshSeq) {
      setStatus(`清空失败：${err?.message || '请重试'}`, true);
    }
  }
});

$('btn-open-repo').addEventListener('click', async () => {
  try {
    await options.callHost('panel.openExternalUrl', { url: currentRepositoryUrl });
    return;
  } catch {
    // 忽略打开失败并降级提示
  }
  setStatus(`仓库地址：${currentRepositoryUrl}`);
});

$('btn-update-action').addEventListener('click', async () => {
  if (isUpdatingNow) return;
  if (currentUpdateState?.status === 'available' && !currentUpdateState?.canInstall && currentUpdateState?.releaseUrl) {
    try {
      await options.callHost('panel.openExternalUrl', { url: currentUpdateState.releaseUrl });
      return;
    } catch { /* fallback to recheck */ }
    if (disposed) return;
  }
  const isReadyToInstall = currentUpdateState?.status === 'available' && currentUpdateState?.canInstall;

  if (isReadyToInstall) {
    const targetVer = currentUpdateState.latestVersion;
    const ok = await confirmAction(
      `立即热更新至 v${targetVer}`,
      `将从 GitHub Release 下载 v${targetVer} 安装包，完成 SHA256 完整性校验后覆盖插件目录（已保存的设置与日志不受影响；Hook 与 Sidecar 将自动重载生效）。`
    );
    if (disposed || !ok) return;

    isUpdatingNow = true;
    renderUpdateState(currentUpdateState);
    setStatus(`正在校验并热更新至 v${targetVer}…`);
    try {
      const res = await callAppTool('tg_apply_update', {});
      if (disposed) return;
      const sc = res?.structuredContent as any;
      isUpdatingNow = false;
      if (sc?.updateState) renderUpdateState(sc.updateState, sc.toVersion);
      if (sc?.updated) {
        const noticeSuffix = sc.updateState?.sidecarNotice ? `；${sc.updateState.sidecarNotice}` : '';
        if (sc.restarted || sc.restartScheduled) {
          setStatus(`已热更新至 v${sc.toVersion}，服务正在自动刷新${noticeSuffix}`);
        } else {
          setStatus(`已热更新至 v${sc.toVersion}（Hook 与面板已自动重载）${noticeSuffix}`);
        }
      } else {
        setStatus(sc?.error || '当前已是最新版本', Boolean(sc?.error));
      }
    } catch (err: any) {
      if (disposed) return;
      isUpdatingNow = false;
      renderUpdateState(currentUpdateState);
      setStatus(`热更新失败：${err?.message || '请稍后重试'}`, true);
    }
    return;
  }

  isUpdatingNow = true;
  renderUpdateState(currentUpdateState);
  setStatus('正在检查 GitHub 新版本…');
  try {
    const res = await callAppTool('tg_check_update', {});
    if (disposed) return;
    const sc = res?.structuredContent as any;
    isUpdatingNow = false;
    if (sc?.updateState) renderUpdateState(sc.updateState);
    const st = sc?.updateState?.status;
    if (st === 'available') {
      setStatus(`发现新版本 v${sc.updateState.latestVersion}`);
    } else if (st === 'current' || st === 'no-release') {
      setStatus('当前已是最新版本');
    } else if (st === 'rate-limited') {
      setStatus('GitHub API 暂时限流，请稍后再试', true);
    } else if (sc?.updateState?.error) {
      setStatus(`检查失败：${sc.updateState.error}`, true);
    } else {
      setStatus('检查完成');
    }
  } catch (err: any) {
    if (disposed) return;
    isUpdatingNow = false;
    renderUpdateState(currentUpdateState);
    setStatus(`检查失败：${err?.message || '请稍后重试'}`, true);
  }
});

if (options.initialTheme) {
  applyTheme(options.initialTheme);
}
if (typeof options.initialTab === 'string' && VALID_TABS.has(options.initialTab)) {
  selectTab(options.initialTab, { skipEventsRefresh: true });
} else {
  selectTab('insights', { skipEventsRefresh: true });
}

async function boot() {
  try {
    isAppConnected = true;
    await refreshAll();
    if (disposed) return;
    if (currentActiveTab === 'dev-servers') {
      if (!lastDevServersStatus) {
        void refreshDevServersStatus({ silent: true });
      }
      startDevServersPolling();
    }
  } catch (err: any) {
    if (!disposed) {
      setStatus(`初始化连接失败：${err?.message || '未知错误'}`, true);
    }
  }
}

void boot();

function notifyInsightsUpdated() {
  if (disposed) return;
  if (currentActiveTab === 'insights' && isAppConnected) {
    ensureInsightsMounted();
    if (insightsView) {
      void insightsView.refresh({ forceRefresh: false });
    }
  } else {
    insightsPendingRefresh = true;
  }
}

function unmount() {
  if (disposed) return;
  if (saveTimer !== null && currentSettings) {
    window.clearTimeout(saveTimer);
    saveTimer = null;
    try {
      const pendingPatch = collectPatchFromForm();
      void options.callHost('panel.saveSettings', { patch: pendingPatch }).catch(() => {});
    } catch {
      // 卸载时兜底 flush 失败忽略
    }
  }
  disposed = true;
  isAppConnected = false;
  stopDevServersPolling();
  if (insightsView) {
    try {
      insightsView.unmount();
    } catch {
      // 忽略洞察视图卸载异常
    }
    insightsView = null;
  }
  if (logsGrepTimer !== null) {
    window.clearTimeout(logsGrepTimer);
    logsGrepTimer = null;
  }
  document.removeEventListener('visibilitychange', onVisibilityChange);
  window.removeEventListener('pagehide', onPageHide);
  const confirmDlg = shadowRoot.getElementById('confirm-dialog') as HTMLDialogElement | null;
  if (confirmDlg?.open) confirmDlg.close();
  const logsDlg = shadowRoot.getElementById('server-logs-dialog') as HTMLDialogElement | null;
  if (logsDlg?.open) logsDlg.close();
  while (shadowRoot.firstChild) {
    shadowRoot.removeChild(shadowRoot.firstChild);
  }
}

function hasOpenDialog(): boolean {
  const confirmDlg = shadowRoot.getElementById('confirm-dialog') as HTMLDialogElement | null;
  const logsDlg = shadowRoot.getElementById('server-logs-dialog') as HTMLDialogElement | null;
  return Boolean(confirmDlg?.open || logsDlg?.open);
}

return {
  unmount,
  setTheme: applyTheme,
  selectTab: (tabId: string) => selectTab(tabId),
  refresh: () => refreshAll({ refreshInsights: true }),
  updateQuota: (quota: QuotaSnapshot | null) => {
    if (!disposed) renderQuota(quota);
  },
  updateCacheStats: (stats: CacheStatsSnapshot | null) => {
    if (!disposed) {
      currentCacheStats = stats;
      renderCacheStatsTile();
    }
  },
  notifyInsightsUpdated,
  hasOpenDialog
};
}
