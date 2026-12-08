/**
 * 天工（TianGong）额度周期与价值校准视图组件
 * - 三层结构：当前周期消耗/剩余驾驶舱 -> 跨周期价值健康总览与 SVG 趋势图 -> 紧凑可展开周期明细表（含按需单周期轨迹图）
 * - 零第三方图表库，纯 DOM API + 原生 SVG，严格禁止动态 HTML 字符串注入与表情符号，遵循无障碍与隐私脱敏门禁
 */

import {
  buildQuotaBaselinesAndHealth,
  getQuotaPoolKey,
  getQuotaPoolLabel,
  getWindowName,
  isIdleQuotaCycle
} from '../core/quota-calibration.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';

export type QuotaPoolFilter = 'gemini' | '3p' | 'all';
export type QuotaRangeDays = 30 | 90 | 365 | 0;

export interface QuotaCheckpointPoint {
  atMs: number;
  fraction: number;
  observedCost?: number;
  observedTokens?: number;
  observedRequests?: number;
  unpricedRequests?: number;
}

export interface QuotaCycleItem {
  cycleKey?: string;
  id?: string;
  accountEmail?: string;
  poolKey?: 'gemini' | '3p';
  poolLabel?: string;
  bucketId?: string;
  group?: string;
  window?: string;
  active?: boolean;
  fraction?: number;
  remainingPct: number;
  usedPct?: number;
  cycleStartMs?: number | null;
  lastAt?: number;
  resetTimeMs: number;
  ageMinutes?: number | null;
  fresh?: boolean;
  checkpointCount?: number;
  hasRemoteGap?: boolean;
  remoteGapLocked?: boolean;
  hasByokOverlap?: boolean;
  byokExcludedRequests?: number;
  byokExcludedCostUsd?: number | null;
  observedCostUsd?: number | null;
  observedTokens?: number | null;
  observedRequests?: number | null;
  unpricedRequests?: number;
  estimateUsd?: number | null;
  usdPerPct?: number | null;
  remainingUsd?: number | null;
  estimateTokens?: number | null;
  remainingTokens?: number | null;
  confidence?: 'high' | 'medium' | 'low' | 'unknown';
  reboundCount?: number;
  activeMs?: number | null;
  burnBasis?: 'active' | 'checkpoint' | 'none';
  burnPctPerHour?: number | null;
  burnUsdPerHour?: number | null;
  estimatedHoursToDeplete?: number | null;
  isIdle?: boolean;
  baselineEstimateUsd?: number | null;
  baselineUsdPerPct?: number | null;
  deviationPct?: number | null;
  valueVerdict?: 'normal' | 'low' | 'high' | 'calibrating' | 'insufficient';
  effectiveRemainingUsd?: number | null;
  effectiveRemainingSource?: 'cycle' | 'baseline' | 'cycle_low' | 'none';
  checkpoints?: QuotaCheckpointPoint[];
}

export interface QuotaBaselineSummary {
  poolKey: 'gemini' | '3p';
  poolLabel: string;
  window: '5h' | 'weekly';
  totalCycles: number;
  nonIdleCycles: number;
  sampleCount: number;
  baselineEstimateUsd: number | null;
  baselineUsdPerPct: number | null;
  bandLowUsd: number | null;
  bandHighUsd: number | null;
  minEstimateUsd: number | null;
  maxEstimateUsd: number | null;
  medianEstimateUsd: number | null;
  recentMeanUsd: number | null;
  recentTrendPct: number | null;
  healthStatus: 'stable' | 'watch' | 'shrunk' | 'insufficient';
  healthLabel: string;
}

export interface QuotaUsageRhythm {
  available: boolean;
  dailyActiveHours: number | null;
  activeDays: number;
  observedDays: number;
  windowDays: number;
  updatedAt?: number;
}

export interface QuotaHistoryStorageStats {
  engine: 'sqlite' | 'json';
  hotRetentionDays: number;
  hotRows: number;
  hotSizeBytes?: number;
  archiveYears: number[];
  queriedArchiveYears: number[];
}

export interface QuotaByokStatus {
  active: boolean;
  detected: boolean;
  source?: string;
  updatedAt?: number;
}

export interface QuotaHistoryViewPayload {
  available: boolean;
  engine?: string;
  rangeDays?: number;
  hotRetentionDays?: number;
  accounts: string[];
  baselines?: Record<string, QuotaBaselineSummary>;
  usageRhythm?: Record<string, QuotaUsageRhythm>;
  byok?: QuotaByokStatus;
  cycles: QuotaCycleItem[];
  storageStats?: QuotaHistoryStorageStats;
}

export interface QuotaCycleDetailResponse {
  available: boolean;
  cycleKey: string;
  cycle: QuotaCycleItem | null;
  checkpoints: QuotaCheckpointPoint[];
}

export interface QuotaHistoryViewDeps {
  shadowRoot: ShadowRoot;
  formatShortDateTime: (ts: number) => string;
  formatCompactTokens: (tokens: number) => string;
  isAccountEmailHidden: () => boolean;
  buildMaskedAccountAliasMap: () => Map<string, string>;
  formatAccountLabel: (email: string, aliasMap?: Map<string, string>) => string;
  getActiveAccountEmail: () => string;
  onPayloadChange?: (payload: QuotaHistoryViewPayload | null) => void;
  fetchQuotaHistory?: (params: { rangeDays: QuotaRangeDays }) => Promise<QuotaHistoryViewPayload | null>;
  fetchCycleDetail?: (params: { cycleKey: string; resetTimeMs: number; lastAt: number }) => Promise<QuotaCycleDetailResponse | null>;
}

export interface QuotaHistoryViewController {
  setData: (payload: QuotaHistoryViewPayload | null, opts?: { fromLiveUpdate?: boolean }) => void;
  render: () => void;
  getRangeDays: () => QuotaRangeDays;
  dispose: () => void;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function svgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs?: Record<string, string | number>
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      node.setAttribute(k, String(v));
    }
  }
  return node;
}

function formatUsd(value: number | null | undefined, digits = 2): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '-';
  return `$${value.toFixed(digits)}`;
}

function formatUsdCompact(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '-';
  if (Math.abs(value) >= 100) return `$${Math.round(value)}`;
  if (Math.abs(value) >= 10) return `$${value.toFixed(1)}`;
  return `$${value.toFixed(2)}`;
}

function formatResetCountdown(resetTimeMs: number, now: number): string {
  if (!Number.isFinite(resetTimeMs) || resetTimeMs <= 0) return '重置时间未知';
  const diffMs = resetTimeMs - now;
  if (diffMs <= 0) return '即将重置';
  const totalMin = Math.ceil(diffMs / 60_000);
  if (totalMin < 60) return `距重置 ${totalMin}m`;
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) {
    return remMin > 0 ? `距重置 ${totalHours}h ${remMin}m` : `距重置 ${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `距重置 ${days}d ${remHours}h` : `距重置 ${days}d`;
}

function formatActiveHours(hours: number | null | undefined, { short = false } = {}): string {
  if (typeof hours !== 'number' || !Number.isFinite(hours) || hours <= 0) return '-';
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))}m`;
  if (short) {
    return hours < 10 ? `${hours.toFixed(1)}h` : `${Math.round(hours)}h`;
  }
  return hours < 10 ? `${hours.toFixed(1)} 活跃h` : `${Math.round(hours)} 活跃h`;
}

function formatDaysEta(days: number | null | undefined): string {
  if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0) return '-';
  if (days < 0.1) return '<0.1d';
  return `${days.toFixed(1)}d`;
}

function formatSignedPct(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '-';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(1)}%`;
}

function normalizeCycleForUi(raw: QuotaCycleItem, idx: number): QuotaCycleItem {
  const remainingPct = typeof raw.remainingPct === 'number' && Number.isFinite(raw.remainingPct)
    ? Math.max(0, Math.min(100, raw.remainingPct))
    : 100;
  const usedPct = typeof raw.usedPct === 'number' && Number.isFinite(raw.usedPct)
    ? Math.max(0, Math.min(100, raw.usedPct))
    : Number(Math.max(0, 100 - remainingPct).toFixed(2));
  const fraction = typeof raw.fraction === 'number' && Number.isFinite(raw.fraction)
    ? raw.fraction
    : remainingPct / 100;
  const poolKey = raw.poolKey === '3p'
    ? '3p'
    : (raw.poolKey === 'gemini' ? 'gemini' : getQuotaPoolKey(raw.bucketId || '', raw.id || '', raw.group || ''));
  const win = getWindowName(raw.window || '', raw.bucketId || '', raw.id || '');
  const cycleKey = typeof raw.cycleKey === 'string' && raw.cycleKey.trim()
    ? raw.cycleKey.trim()
    : `${raw.id || `cycle_${idx}`}@${Number(raw.resetTimeMs || raw.lastAt || idx)}`;
  const inferredIdle = typeof raw.isIdle === 'boolean'
    ? raw.isIdle
    : isIdleQuotaCycle({
      fraction,
      checkpointCount: raw.checkpointCount,
      observedRequests: raw.observedRequests,
      observedCostUsd: raw.observedCostUsd,
      checkpoints: raw.checkpoints
    });

  return {
    ...raw,
    cycleKey,
    poolKey,
    poolLabel: getQuotaPoolLabel(poolKey),
    window: win,
    fraction,
    remainingPct,
    usedPct,
    isIdle: inferredIdle
  };
}

function formatRangeHeading(rangeDays: QuotaRangeDays): string {
  if (rangeDays === 0) return '全量';
  if (rangeDays >= 365) return '近 1 年';
  return `近 ${rangeDays} 天`;
}

function getConfidenceText(conf: string | undefined): string {
  if (conf === 'high') return '置信高';
  if (conf === 'medium') return '置信中';
  if (conf === 'low') return '置信低';
  return '样本不足';
}

function getVerdictInfo(verdict: string | undefined): { label: string; cls: string } {
  if (verdict === 'low') return { label: '偏低', cls: 'qh-verdict-low' };
  if (verdict === 'high') return { label: '偏高', cls: 'qh-verdict-high' };
  if (verdict === 'normal') return { label: '正常', cls: 'qh-verdict-normal' };
  if (verdict === 'calibrating') return { label: '参考', cls: 'qh-verdict-cal' };
  return { label: '待积累', cls: 'qh-verdict-muted' };
}

function getHealthClass(status: string | undefined): string {
  if (status === 'stable') return 'is-stable';
  if (status === 'watch') return 'is-watch';
  if (status === 'shrunk') return 'is-shrunk';
  return 'is-insufficient';
}

export function createQuotaHistoryView(deps: QuotaHistoryViewDeps): QuotaHistoryViewController {
  const { shadowRoot } = deps;

  let currentPayload: QuotaHistoryViewPayload | null = null;
  let selectedPool: QuotaPoolFilter = 'gemini';
  let selectedRangeDays: QuotaRangeDays = 30;
  let selectedAccount = '';
  let selectedTrendWindow: '5h' | 'weekly' = 'weekly';
  let hideIdleCycles = true;
  let accountOptionMap = new Map<string, string>();
  let expandedCycleKeys = new Set<string>();
  let detailCache = new Map<string, QuotaCycleDetailResponse>();
  let detailLoadingKeys = new Set<string>();
  let detailRequestSeqByKey = new Map<string, number>();
  let rangeRequestSeq = 0;
  let hasUserSelectedRange = false;
  let isLoadingRange = false;
  let disposed = false;

  const cleanupFns: Array<() => void> = [];

  function on(target: EventTarget | null | undefined, type: string, handler: EventListenerOrEventListenerObject) {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, handler);
    cleanupFns.push(() => {
      if (typeof target.removeEventListener === 'function') {
        target.removeEventListener(type, handler);
      }
    });
  }

  function getEl<T extends HTMLElement = HTMLElement>(id: string): T | null {
    return shadowRoot.getElementById(id) as T | null;
  }

  function bindControls() {
    const acctSelect = getEl<HTMLSelectElement>('quota-history-account');
    const winSelect = getEl<HTMLSelectElement>('quota-history-window');
    const hideIdleEl = getEl<HTMLInputElement>('quota-history-hide-idle');
    const poolGroup = getEl('quota-history-pool-group');
    const rangeGroup = getEl('quota-history-range-group');

    on(acctSelect, 'change', () => {
      if (!acctSelect) return;
      const rawVal = acctSelect.value;
      selectedAccount = rawVal ? (accountOptionMap.get(rawVal) ?? rawVal) : '';
      render();
    });

    on(winSelect, 'change', () => {
      if (winSelect && (winSelect.value === '5h' || winSelect.value === 'weekly')) {
        selectedTrendWindow = winSelect.value;
      }
      render();
    });

    on(hideIdleEl, 'change', () => {
      hideIdleCycles = Boolean(hideIdleEl?.checked);
      render();
    });

    if (poolGroup) {
      poolGroup.querySelectorAll('button[data-pool]').forEach((btn) => {
        on(btn, 'click', () => {
          const nextPool = (btn as HTMLButtonElement).dataset?.pool || btn.getAttribute('data-pool');
          if (nextPool === 'gemini' || nextPool === '3p' || nextPool === 'all') {
            if (selectedPool !== nextPool) {
              selectedPool = nextPool;
              render();
            }
          }
        });
      });
    }

    if (rangeGroup) {
      rangeGroup.querySelectorAll('button[data-range]').forEach((btn) => {
        on(btn, 'click', () => {
          const raw = Number((btn as HTMLButtonElement).dataset?.range ?? btn.getAttribute('data-range'));
          if (raw !== 30 && raw !== 90 && raw !== 365 && raw !== 0) return;
          const nextRange = raw as QuotaRangeDays;
          if (nextRange === selectedRangeDays && !isLoadingRange) return;
          hasUserSelectedRange = true;
          selectedRangeDays = nextRange;
          void reloadForRange(nextRange);
        });
      });
    }
  }

  function refreshExpandedDetailsOnPayload(payload: QuotaHistoryViewPayload | null) {
    if (!payload || !Array.isArray(payload.cycles)) return;
    const toReload: QuotaCycleItem[] = [];
    for (let i = 0; i < payload.cycles.length; i++) {
      const normalized = normalizeCycleForUi(payload.cycles[i], i);
      const key = normalized.cycleKey || '';
      if (!key) continue;
      const cached = detailCache.get(key);
      const changedFromCache = Boolean(
        cached && (
          cached.cycle?.active === true ||
          Number(normalized.lastAt || 0) > Number(cached.cycle?.lastAt || 0) ||
          (typeof normalized.checkpointCount === 'number' && normalized.checkpointCount !== (cached.checkpoints?.length ?? 0))
        )
      );
      if (normalized.active || changedFromCache) {
        if (expandedCycleKeys.has(key)) {
          toReload.push(normalized);
        } else {
          detailCache.delete(key);
        }
      }
    }
    for (const item of toReload) {
      void ensureCycleDetailLoaded(item, { force: true });
    }
  }

  async function reloadForRange(rangeDays: QuotaRangeDays) {
    if (disposed) return;
    if (!deps.fetchQuotaHistory) {
      render();
      return;
    }
    const seq = ++rangeRequestSeq;
    isLoadingRange = true;
    render();
    try {
      const next = await deps.fetchQuotaHistory({ rangeDays });
      if (disposed || seq !== rangeRequestSeq) return;
      if (next && typeof next === 'object') {
        currentPayload = next;
        deps.onPayloadChange?.(currentPayload);
        refreshExpandedDetailsOnPayload(next);
      }
    } catch {
      // Fail-Open：保留当前已有视图与脱敏别名源
    } finally {
      if (!disposed && seq === rangeRequestSeq) {
        isLoadingRange = false;
        render();
      }
    }
  }

  async function ensureCycleDetailLoaded(item: QuotaCycleItem, opts: { force?: boolean } = {}) {
    const key = item.cycleKey || '';
    if (!key) return;
    if (!opts.force && (detailCache.has(key) || detailLoadingKeys.has(key))) return;
    if (Array.isArray(item.checkpoints) && item.checkpoints.length > 0) {
      detailCache.set(key, {
        available: true,
        cycleKey: key,
        cycle: item,
        checkpoints: item.checkpoints
      });
      return;
    }
    if (!deps.fetchCycleDetail) return;
    const seq = (detailRequestSeqByKey.get(key) || 0) + 1;
    detailRequestSeqByKey.set(key, seq);
    const hadCached = detailCache.has(key);
    detailLoadingKeys.add(key);
    if (!hadCached) render();
    try {
      const res = await deps.fetchCycleDetail({
        cycleKey: key,
        resetTimeMs: Number(item.resetTimeMs || 0),
        lastAt: Number(item.lastAt || 0)
      });
      if (disposed || detailRequestSeqByKey.get(key) !== seq) return;
      if (res && typeof res === 'object') {
        detailCache.set(key, res);
      }
    } catch {
      // Fail-Open：瞬态失败保留已有缓存轨迹不消失
    } finally {
      if (detailRequestSeqByKey.get(key) === seq) {
        detailLoadingKeys.delete(key);
        if (!disposed) render();
      }
    }
  }

  function resolveUsageRhythm(cycle: QuotaCycleItem | null, poolKey: 'gemini' | '3p'): QuotaUsageRhythm | null {
    const map = currentPayload?.usageRhythm;
    if (!map || typeof map !== 'object') return null;
    const acctFromCycle = String(cycle?.accountEmail || '').trim().toLowerCase();
    const acctFromFilter = selectedAccount && selectedAccount !== '__legacy__'
      ? selectedAccount.trim().toLowerCase()
      : '';
    const candidates = [
      acctFromCycle ? `${acctFromCycle}::${poolKey}` : '',
      acctFromFilter ? `${acctFromFilter}::${poolKey}` : '',
      `::${poolKey}`
    ].filter(Boolean);
    for (const k of candidates) {
      const entry = map[k];
      if (entry && entry.available && typeof entry.dailyActiveHours === 'number' && Number.isFinite(entry.dailyActiveHours) && entry.dailyActiveHours > 0) {
        return entry;
      }
    }
    return null;
  }

  function renderCockpitCard(
    cycle: QuotaCycleItem | null,
    baseline: QuotaBaselineSummary | null,
    poolKey: 'gemini' | '3p',
    win: '5h' | 'weekly',
    now: number
  ): HTMLElement {
    const card = el('article', 'qh-cockpit-card');
    const titleText = `${getQuotaPoolLabel(poolKey)} · ${win === 'weekly' ? '周限额' : '5h 窗口'}`;

    const head = el('div', 'qh-cockpit-head');
    const titleWrap = el('div', 'qh-cockpit-title-wrap');
    titleWrap.appendChild(el('h3', 'qh-cockpit-title', titleText));

    const badge = el('span', 'qh-tag');
    if (cycle) {
      badge.className = cycle.fresh ? 'qh-tag qh-tag-active' : 'qh-tag qh-tag-warn';
      badge.textContent = cycle.fresh ? '实时活跃' : '进行中';
    } else {
      badge.textContent = '暂无活跃采样';
    }
    titleWrap.appendChild(badge);
    if (poolKey === 'gemini' && currentPayload?.byok?.active) {
      const byokTag = el('span', 'qh-tag qh-tag-conf-high', 'BYOK 生效中');
      byokTag.title = '当前本地会话正在使用个人 Gemini API Key（BYOK）：自付调用已自动从订阅校准与活跃作息基线隔离，订阅低配额拦截已豁免';
      titleWrap.appendChild(byokTag);
    }
    head.appendChild(titleWrap);

    const countdown = el('span', 'qh-cockpit-countdown');
    if (cycle && cycle.resetTimeMs > 0) {
      countdown.textContent = formatResetCountdown(cycle.resetTimeMs, now);
      countdown.title = `重置时间：${deps.formatShortDateTime(cycle.resetTimeMs)}`;
    } else {
      countdown.textContent = '-';
    }
    head.appendChild(countdown);
    card.appendChild(head);

    if (!cycle) {
      const empty = el('p', 'qh-cockpit-empty', '当前池暂无活跃周期记录，待本机采样后自动展示消耗与剩余估算。');
      card.appendChild(empty);
      return card;
    }

    const usedPct = Number(cycle.usedPct ?? Math.max(0, 100 - cycle.remainingPct));
    const remPct = Number(cycle.remainingPct);
    const barTone = usedPct >= 85 ? 'is-danger' : (usedPct >= 60 ? 'is-warn' : 'is-normal');

    // 进度条区域
    const progressWrap = el('div', 'qh-progress-block');
    const progressLabels = el('div', 'qh-progress-labels');
    const usedSpan = el('span', 'qh-progress-used', `已用 ${usedPct.toFixed(1)}%`);
    const remSpan = el('strong', `qh-progress-rem ${barTone}`, `剩余 ${remPct.toFixed(1)}%`);
    progressLabels.append(usedSpan, remSpan);

    const track = el('div', 'qh-progress-track');
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-label', `${titleText}已用比例`);
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    track.setAttribute('aria-valuenow', String(Math.round(usedPct)));
    const fill = el('div', `qh-progress-fill ${barTone}`);
    fill.style.inlineSize = `${Math.max(0, Math.min(100, usedPct))}%`;
    track.appendChild(fill);
    progressWrap.append(progressLabels, track);
    card.appendChild(progressWrap);

    // 4 格核心指标
    const grid = el('div', 'qh-cockpit-metrics');

    // 1) 本周期可见消费
    const mSpend = el('div', 'qh-metric');
    mSpend.appendChild(el('span', 'qh-metric-label', '本周期可见消费'));
    mSpend.appendChild(el('strong', 'qh-metric-val', cycle.observedCostUsd !== null && cycle.observedCostUsd !== undefined ? formatUsd(cycle.observedCostUsd) : '$0.00'));
    const spendMeta: string[] = [];
    if (typeof cycle.observedRequests === 'number' && cycle.observedRequests > 0) spendMeta.push(`${cycle.observedRequests} 次`);
    if (typeof cycle.observedTokens === 'number' && cycle.observedTokens > 0) spendMeta.push(`${deps.formatCompactTokens(cycle.observedTokens)} tok`);
    mSpend.appendChild(el('span', 'qh-metric-sub', spendMeta.length > 0 ? spendMeta.join(' · ') : '暂无本地调用归因'));

    // 2) 剩余可用价值（浅样本自动使用历史基线估算并明确标注）
    const mRem = el('div', 'qh-metric');
    mRem.appendChild(el('span', 'qh-metric-label', '剩余可用估算'));
    const effRem = cycle.effectiveRemainingUsd ?? cycle.remainingUsd ?? null;
    mRem.appendChild(el('strong', 'qh-metric-val', effRem !== null ? `约 ${formatUsdCompact(effRem)}` : '样本积累中'));
    let remSubText = '等待更多有效采样';
    let remSubCls = 'qh-metric-sub';
    if (cycle.effectiveRemainingSource === 'baseline' && baseline?.baselineEstimateUsd) {
      remSubText = `按历史基线估算（满池 ${formatUsdCompact(baseline.baselineEstimateUsd)}）`;
      remSubCls = 'qh-metric-sub is-accent';
    } else if (cycle.effectiveRemainingSource === 'cycle' && cycle.estimateUsd) {
      remSubText = `按本周期校准（满池 ${formatUsdCompact(cycle.estimateUsd)}）`;
    } else if (cycle.effectiveRemainingSource === 'cycle_low' && cycle.estimateUsd) {
      remSubText = `浅样本初估（满池 ${formatUsdCompact(cycle.estimateUsd)}）`;
    }
    mRem.appendChild(el('span', remSubCls, remSubText));

    // 3) 每 1% 价值与偏差
    const mUnit = el('div', 'qh-metric');
    mUnit.appendChild(el('span', 'qh-metric-label', '每 1% 折算'));
    if (typeof cycle.usdPerPct === 'number' && Number.isFinite(cycle.usdPerPct)) {
      mUnit.appendChild(el('strong', 'qh-metric-val', `${formatUsd(cycle.usdPerPct)} / 1%`));
      const devPart = typeof cycle.deviationPct === 'number'
        ? ` · 较基线 ${formatSignedPct(cycle.deviationPct)}`
        : '';
      mUnit.appendChild(el('span', 'qh-metric-sub', `${getConfidenceText(cycle.confidence)}${devPart}`));
    } else if (baseline?.baselineUsdPerPct) {
      mUnit.appendChild(el('strong', 'qh-metric-val is-muted', `参考 ${formatUsd(baseline.baselineUsdPerPct)}`));
      mUnit.appendChild(el('span', 'qh-metric-sub', '本周期样本不足，参考历史基线'));
    } else {
      mUnit.appendChild(el('strong', 'qh-metric-val is-muted', '样本不足'));
      mUnit.appendChild(el('span', 'qh-metric-sub', '需消耗 >= 1% 且 >= 3 次请求'));
    }

    // 4) 燃尽速度与预计耗尽（按真实活跃时长统计，剔除休眠/离席空档；周限额结合近 14 天个人作息与客观日预算评估）
    const mBurn = el('div', 'qh-metric');
    mBurn.appendChild(el('span', 'qh-metric-label', '消耗速度'));
    const remHours = cycle.resetTimeMs > now ? (cycle.resetTimeMs - now) / 3600_000 : 0;
    const remDays = remHours / 24;
    const activeHoursLogged = typeof cycle.activeMs === 'number' && Number.isFinite(cycle.activeMs) && cycle.activeMs > 0
      ? cycle.activeMs / 3600_000
      : null;

    if (typeof cycle.burnPctPerHour === 'number' && Number.isFinite(cycle.burnPctPerHour) && cycle.burnPctPerHour > 0) {
      const rateCore = typeof cycle.burnUsdPerHour === 'number' && Number.isFinite(cycle.burnUsdPerHour) && cycle.burnUsdPerHour > 0
        ? `${cycle.burnPctPerHour.toFixed(1)}% · ${formatUsdCompact(cycle.burnUsdPerHour)} / 活跃h`
        : `${cycle.burnPctPerHour.toFixed(1)}% / 活跃h`;
      mBurn.appendChild(el('strong', 'qh-metric-val', rateCore));

      const etaActiveH = cycle.estimatedHoursToDeplete;
      let subText = '持续监测中';
      let willHit = false;
      const tipParts: string[] = [];

      if (activeHoursLogged !== null) {
        const basisHint = cycle.burnBasis === 'checkpoint'
          ? '按采样活跃段估算（已剔除超 60m 空档）'
          : '已剔除超 15m 离席/休眠时段';
        tipParts.push(`本周期累计活跃 ${formatActiveHours(activeHoursLogged, { short: true })}（${basisHint}）`);
      }

      if (win === '5h') {
        if (typeof etaActiveH === 'number' && Number.isFinite(etaActiveH) && etaActiveH > 0) {
          willHit = remHours > 0 && etaActiveH < remHours;
          if (willHit) {
            subText = `持续使用约 ${formatActiveHours(etaActiveH, { short: true })} 耗尽（早于重置）`;
          } else if (etaActiveH > 24) {
            subText = '持续使用 >24h · 本窗充裕';
          } else {
            subText = `持续使用可撑约 ${formatActiveHours(etaActiveH, { short: true })} · 本窗充裕`;
          }
          tipParts.push(`按当前活跃强度，剩余 ${remPct.toFixed(1)}% 可持续使用约 ${formatActiveHours(etaActiveH, { short: true })}`);
        }
      } else {
        const rhythm = resolveUsageRhythm(cycle, poolKey);
        const dailyH = rhythm?.dailyActiveHours ?? null;
        const obsDays = rhythm?.observedDays ?? 0;
        const dailyBudgetPct = remDays >= 1 ? remPct / remDays : null;
        const dailyBudgetUsd = remDays >= 1 && effRem !== null ? effRem / remDays : null;

        if (typeof etaActiveH === 'number' && Number.isFinite(etaActiveH) && etaActiveH > 0) {
          if (dailyH !== null && dailyH > 0) {
            const estDays = etaActiveH / dailyH;
            willHit = remDays > 0 && estDays < remDays;
            if (willHit) {
              subText = `可撑约 ${formatActiveHours(etaActiveH)} · 按近${obsDays}天(${dailyH}h/天)约 ${formatDaysEta(estDays)} 耗尽（早于重置）`;
            } else if (estDays <= 30) {
              subText = `可撑约 ${formatActiveHours(etaActiveH)} · 按近${obsDays}天(${dailyH}h/天)约 ${formatDaysEta(estDays)} · 充裕`;
            } else {
              subText = `可撑约 ${formatActiveHours(etaActiveH)} · 按近${obsDays}天(${dailyH}h/天)周期内充裕`;
            }
            tipParts.push(`近 ${obsDays} 个完整自然日均活跃 ${dailyH}h/天（其中活跃 ${rhythm?.activeDays ?? 0} 天）`);
          } else if (dailyBudgetPct !== null) {
            subText = `可撑约 ${formatActiveHours(etaActiveH)} · 剩日均可用 ${dailyBudgetPct.toFixed(1)}%/天`;
            tipParts.push('近 14 天完整日样本不足 3 天，暂不做跨日作息外推');
          } else {
            willHit = remHours > 0 && etaActiveH < remHours;
            subText = willHit
              ? `可撑约 ${formatActiveHours(etaActiveH)}（早于重置）`
              : `可撑约 ${formatActiveHours(etaActiveH)} · 距重置不足 1 天`;
          }
        }
        if (dailyBudgetPct !== null) {
          tipParts.push(
            `剩余日均可用预算 ${dailyBudgetPct.toFixed(1)}%/天${dailyBudgetUsd !== null ? `（约 ${formatUsdCompact(dailyBudgetUsd)}/天）` : ''}`
          );
        }
      }

      if (tipParts.length > 0) {
        mBurn.title = tipParts.join('；');
      }
      mBurn.appendChild(el('span', willHit ? 'qh-metric-sub is-warn' : 'qh-metric-sub', subText));
    } else {
      mBurn.appendChild(el('strong', 'qh-metric-val is-muted', usedPct < 0.5 ? '空闲中' : '统计中'));
      const waitSub = usedPct < 0.5
        ? '当前周期尚未产生显著消耗'
        : (activeHoursLogged !== null
          ? `已活跃 ${formatActiveHours(activeHoursLogged, { short: true })}，满 10m 后输出活跃速度`
          : '累计活跃满 10 分钟后输出消耗速度');
      mBurn.appendChild(el('span', 'qh-metric-sub', waitSub));
    }

    grid.append(mSpend, mRem, mUnit, mBurn);
    card.appendChild(grid);

    // 底部一句诊断条
    const diag = el('div', 'qh-cockpit-diag');
    const rebHint = (cycle.reboundCount ?? 0) > 0 ? `（已自动平滑 ${cycle.reboundCount} 次官方微回弹）` : '';
    const byokReq = Math.max(0, Number(cycle.byokExcludedRequests || 0));
    const byokCostPart = typeof cycle.byokExcludedCostUsd === 'number' && cycle.byokExcludedCostUsd > 0
      ? ` / 约 ${formatUsd(cycle.byokExcludedCostUsd)}`
      : '';
    const byokHint = (cycle.hasByokOverlap || byokReq > 0)
      ? (byokReq > 0
          ? `；已自动隔离 ${byokReq} 次个人 Gemini API Key（BYOK）自付调用${byokCostPart}`
          : '；本周期存在个人 Gemini API Key（BYOK）启用时段，已自动隔离校准')
      : '';
    if (cycle.hasRemoteGap) {
      diag.classList.add('is-warn');
      diag.textContent = `检测到跨端或未归因扣费缺口，已剔除缺口段按本机有效分段校准${rebHint}${byokHint}。`;
    } else if (cycle.effectiveRemainingSource === 'baseline' && usedPct < 3) {
      diag.classList.add('is-info');
      diag.textContent = `当前周期已用 ${usedPct.toFixed(1)}%（< 3% 浅样本），单价波动属正常量化误差，剩余价值已自动按历史加权基线估算${byokHint}。`;
    } else if (cycle.valueVerdict === 'low' && typeof cycle.deviationPct === 'number') {
      diag.classList.add('is-danger');
      diag.textContent = `本周期折算单价较历史基线偏低 ${Math.abs(cycle.deviationPct).toFixed(1)}%，可结合下方趋势图排查是否缩水或存在未归因消耗${rebHint}${byokHint}。`;
    } else if (cycle.valueVerdict === 'normal') {
      diag.classList.add('is-ok');
      diag.textContent = `额度单价处于历史基线合理区间内${rebHint}${byokHint}。`;
    } else {
      diag.textContent = `持续采样中，末次更新 ${cycle.lastAt ? deps.formatShortDateTime(cycle.lastAt) : '-'}${rebHint}${byokHint}。`;
    }
    card.appendChild(diag);

    return card;
  }

  function renderTrendSvg(
    container: HTMLElement,
    readoutEl: HTMLElement,
    points: QuotaCycleItem[],
    baseline: QuotaBaselineSummary | null,
    onSelectCycle: (cycleKey: string) => void
  ) {
    container.textContent = '';

    if (points.length === 0) {
      container.appendChild(el('div', 'qh-trend-empty', '当前筛选范围内暂无可绘制的有效校准周期（需至少消耗 >= 1% 且 >= 3 次请求）。'));
      return;
    }

    // 时间从左到右（旧 -> 新），最多绘制最近 60 个校准周期保证清晰度
    const chronological = points
      .slice()
      .sort((a, b) => Number(a.lastAt || 0) - Number(b.lastAt || 0))
      .slice(-60);

    const estValues = chronological.map((c) => Number(c.estimateUsd || 0)).filter((v) => v > 0);
    if (baseline?.bandHighUsd) estValues.push(baseline.bandHighUsd);
    if (baseline?.bandLowUsd) estValues.push(baseline.bandLowUsd);
    const rawMin = Math.min(...estValues);
    const rawMax = Math.max(...estValues);
    const pad = Math.max((rawMax - rawMin) * 0.18, rawMax * 0.12, 20);
    const yMin = Math.max(0, rawMin - pad);
    const yMax = rawMax + pad;
    const ySpan = Math.max(1, yMax - yMin);

    const W = 760;
    const H = 218;
    const padL = 56;
    const padR = 20;
    const padT = 30;
    const padB = 30;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const xOf = (idx: number) => {
      if (chronological.length <= 1) return padL + plotW / 2;
      return padL + (idx / (chronological.length - 1)) * plotW;
    };
    const yOf = (val: number) => padT + plotH - ((val - yMin) / ySpan) * plotH;

    const svg = svgEl('svg', {
      viewBox: `0 0 ${W} ${H}`,
      class: 'qh-trend-svg',
      role: 'img',
      'aria-label': '各周期满池等效价值与历史基线趋势图'
    });

    // 水平网格与 Y 轴刻度（4 档）
    for (let i = 0; i <= 3; i++) {
      const val = yMin + (ySpan * i) / 3;
      const y = yOf(val);
      svg.appendChild(svgEl('line', {
        x1: padL,
        y1: y.toFixed(1),
        x2: W - padR,
        y2: y.toFixed(1),
        class: 'qh-svg-grid'
      }));
      const lbl = svgEl('text', {
        x: padL - 8,
        y: (y + 3.5).toFixed(1),
        'text-anchor': 'end',
        class: 'qh-svg-axis-text'
      });
      lbl.textContent = formatUsdCompact(val);
      svg.appendChild(lbl);
    }

    // ±15% 合理健康带 + 加权基线虚线
    if (baseline?.baselineEstimateUsd && baseline.bandLowUsd && baseline.bandHighUsd) {
      const bandTop = Math.max(padT, yOf(baseline.bandHighUsd));
      const bandBottom = Math.min(padT + plotH, yOf(baseline.bandLowUsd));
      if (bandBottom > bandTop) {
        svg.appendChild(svgEl('rect', {
          x: padL,
          y: bandTop.toFixed(1),
          width: plotW,
          height: (bandBottom - bandTop).toFixed(1),
          class: 'qh-svg-band'
        }));
      }
      const baseY = yOf(baseline.baselineEstimateUsd);
      svg.appendChild(svgEl('line', {
        x1: padL,
        y1: baseY.toFixed(1),
        x2: W - padR,
        y2: baseY.toFixed(1),
        class: 'qh-svg-baseline'
      }));
      // 将基线图例独立置于绘图区上方留白栏（y <= 16），彻底避免与折线及圆点重叠
      svg.appendChild(svgEl('rect', {
        x: padL,
        y: '5',
        width: '18',
        height: '10',
        rx: '2',
        class: 'qh-svg-band'
      }));
      svg.appendChild(svgEl('line', {
        x1: padL,
        y1: '10',
        x2: padL + 18,
        y2: '10',
        class: 'qh-svg-baseline'
      }));
      const baseLbl = svgEl('text', {
        x: padL + 24,
        y: '14',
        'text-anchor': 'start',
        class: 'qh-svg-baseline-label'
      });
      baseLbl.textContent = `加权基线 ${formatUsdCompact(baseline.baselineEstimateUsd)} (±15% 合理带)`;
      svg.appendChild(baseLbl);
    }

    // 底部浅色柱：已用比例深度（帮助一眼识别深度样本 vs 浅样本）
    const barW = Math.max(4, Math.min(18, (plotW / Math.max(1, chronological.length)) * 0.45));
    const maxBarH = plotH * 0.28;
    for (let i = 0; i < chronological.length; i++) {
      const c = chronological[i];
      const used = Math.max(0, Math.min(100, Number(c.usedPct || 0)));
      const bh = Math.max(2, (used / 100) * maxBarH);
      svg.appendChild(svgEl('rect', {
        x: (xOf(i) - barW / 2).toFixed(1),
        y: (padT + plotH - bh).toFixed(1),
        width: barW.toFixed(1),
        height: bh.toFixed(1),
        rx: 2,
        class: 'qh-svg-depth-bar'
      }));
    }

    // 折线路径
    if (chronological.length >= 2) {
      const d = chronological
        .map((c, i) => `${i === 0 ? 'M' : 'L'}${xOf(i).toFixed(1)},${yOf(Number(c.estimateUsd || 0)).toFixed(1)}`)
        .join(' ');
      svg.appendChild(svgEl('path', {
        d,
        fill: 'none',
        class: 'qh-svg-line'
      }));
    }

    // X 轴日期刻度（最多 6 个均匀刻度）
    const tickCount = Math.min(6, chronological.length);
    const tickIdxs = new Set<number>();
    if (tickCount === 1) {
      tickIdxs.add(0);
    } else {
      for (let t = 0; t < tickCount; t++) {
        tickIdxs.add(Math.round((t * (chronological.length - 1)) / (tickCount - 1)));
      }
    }
    for (const idx of tickIdxs) {
      const c = chronological[idx];
      const ts = Number(c.cycleStartMs || c.lastAt || 0);
      const txt = svgEl('text', {
        x: xOf(idx).toFixed(1),
        y: H - 8,
        'text-anchor': idx === 0 ? 'start' : (idx === chronological.length - 1 ? 'end' : 'middle'),
        class: 'qh-svg-axis-text'
      });
      txt.textContent = ts > 0 ? deps.formatShortDateTime(ts).slice(0, 5) : `#${idx + 1}`;
      svg.appendChild(txt);
    }

    const defaultReadout = '悬停或点击点位查看周期详情并定位下方明细行；实心圆=高/中置信，空心圆=浅样本（<5%），三角=含跨端缺口，底部灰柱=周期已用深度。';
    readoutEl.textContent = defaultReadout;

    const showReadout = (c: QuotaCycleItem) => {
      const when = c.cycleStartMs ? deps.formatShortDateTime(c.cycleStartMs) : (c.lastAt ? deps.formatShortDateTime(c.lastAt) : '-');
      const devStr = typeof c.deviationPct === 'number' ? ` · 较基线 ${formatSignedPct(c.deviationPct)}` : '';
      const gapStr = c.hasRemoteGap ? ' · 含跨端缺口' : '';
      const actStr = c.active ? ' [当前]' : '';
      readoutEl.textContent = `${when}${actStr} · 满池 ${formatUsdCompact(c.estimateUsd)}（${formatUsd(c.usdPerPct)}/1%${devStr}）· 已用 ${Number(c.usedPct || 0).toFixed(1)}% · 消费 ${formatUsd(c.observedCostUsd)} · ${getConfidenceText(c.confidence)}${gapStr}`;
    };

    // 数据点标记
    for (let i = 0; i < chronological.length; i++) {
      const c = chronological[i];
      const cx = xOf(i);
      const cy = yOf(Number(c.estimateUsd || 0));
      const g = svgEl('g', {
        class: 'qh-svg-point',
        tabindex: '0',
        role: 'button',
        'aria-label': `查看周期 ${c.cycleStartMs ? deps.formatShortDateTime(c.cycleStartMs) : ''} 满池 ${formatUsdCompact(c.estimateUsd)}`
      });

      if (c.active) {
        g.appendChild(svgEl('circle', {
          cx: cx.toFixed(1),
          cy: cy.toFixed(1),
          r: 8.5,
          class: 'qh-svg-active-ring'
        }));
      }

      if (c.hasRemoteGap) {
        const pts = `${cx.toFixed(1)},${(cy - 5.5).toFixed(1)} ${(cx - 5).toFixed(1)},${(cy + 4.5).toFixed(1)} ${(cx + 5).toFixed(1)},${(cy + 4.5).toFixed(1)}`;
        g.appendChild(svgEl('polygon', {
          points: pts,
          class: 'qh-svg-dot-gap'
        }));
      } else {
        const isLow = c.confidence === 'low' || Number(c.usedPct || 0) < 5;
        const r = c.confidence === 'high' ? 5 : (isLow ? 4 : 4.5);
        const verdictCls = c.valueVerdict === 'low' ? ' is-low' : (c.valueVerdict === 'high' ? ' is-high' : '');
        g.appendChild(svgEl('circle', {
          cx: cx.toFixed(1),
          cy: cy.toFixed(1),
          r,
          class: `${isLow ? 'qh-svg-dot-hollow' : 'qh-svg-dot-solid'}${verdictCls}`
        }));
      }

      // 透明放大热区便于鼠标精准命中
      g.appendChild(svgEl('circle', {
        cx: cx.toFixed(1),
        cy: cy.toFixed(1),
        r: 12,
        fill: 'transparent'
      }));

      g.addEventListener('mouseenter', () => showReadout(c));
      g.addEventListener('focus', () => showReadout(c));
      g.addEventListener('click', () => {
        showReadout(c);
        if (c.cycleKey) onSelectCycle(c.cycleKey);
      });
      g.addEventListener('keydown', (ev: KeyboardEvent) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
          showReadout(c);
          if (c.cycleKey) onSelectCycle(c.cycleKey);
        }
      });

      svg.appendChild(g);
    }

    svg.addEventListener('mouseleave', () => {
      readoutEl.textContent = defaultReadout;
    });

    container.appendChild(svg);
  }

  function renderDetailTrajectorySvg(checkpoints: QuotaCheckpointPoint[]): HTMLElement {
    const valid = checkpoints.filter(
      (cp) => cp && Number.isFinite(Number(cp.atMs)) && Number.isFinite(Number(cp.fraction))
    );
    if (valid.length < 2) {
      return el('div', 'qh-detail-empty', '该周期仅 1 个采样点，暂无法绘制双曲线轨迹。');
    }

    const W = 680;
    const H = 150;
    const padL = 44;
    const padR = 50;
    const padT = 14;
    const padB = 26;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const minAt = valid[0].atMs;
    const maxAt = valid[valid.length - 1].atMs;
    const tSpan = Math.max(1, maxAt - minAt);
    const xOf = (atMs: number) => padL + ((atMs - minAt) / tSpan) * plotW;

    const fracs = valid.map((p) => Math.max(0, Math.min(1, Number(p.fraction))) * 100);
    const minPct = Math.max(0, Math.floor(Math.min(...fracs) / 5) * 5 - 5);
    const maxPct = Math.min(100, Math.ceil(Math.max(...fracs) / 5) * 5 + 2);
    const pctSpan = Math.max(5, maxPct - minPct);
    const yPct = (pct: number) => padT + plotH - ((pct - minPct) / pctSpan) * plotH;

    const costs = valid.map((p) => (Number.isFinite(Number(p.observedCost)) ? Math.max(0, Number(p.observedCost)) : 0));
    const maxCost = Math.max(...costs, 0);
    const hasCost = maxCost > 0;
    const yCost = (cost: number) => padT + plotH - (cost / Math.max(0.01, maxCost * 1.1)) * plotH;

    const svg = svgEl('svg', {
      viewBox: `0 0 ${W} ${H}`,
      class: 'qh-detail-svg',
      role: 'img',
      'aria-label': '单周期剩余余额与累计消费轨迹图'
    });

    // 水平参考线 + 左右 Y 轴标签
    for (let i = 0; i <= 2; i++) {
      const pctVal = minPct + (pctSpan * i) / 2;
      const y = yPct(pctVal);
      svg.appendChild(svgEl('line', {
        x1: padL,
        y1: y.toFixed(1),
        x2: W - padR,
        y2: y.toFixed(1),
        class: 'qh-svg-grid'
      }));
      const lTxt = svgEl('text', {
        x: padL - 6,
        y: (y + 3).toFixed(1),
        'text-anchor': 'end',
        class: 'qh-svg-axis-text'
      });
      lTxt.textContent = `${pctVal.toFixed(0)}%`;
      svg.appendChild(lTxt);

      if (hasCost) {
        const cVal = (maxCost * 1.1 * i) / 2;
        const rTxt = svgEl('text', {
          x: W - padR + 6,
          y: (y + 3).toFixed(1),
          'text-anchor': 'start',
          class: 'qh-svg-axis-text is-cost'
        });
        rTxt.textContent = formatUsdCompact(cVal);
        svg.appendChild(rTxt);
      }
    }

    // 累计消费曲线（绿色）
    if (hasCost) {
      const dCost = valid
        .map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(p.atMs).toFixed(1)},${yCost(costs[i]).toFixed(1)}`)
        .join(' ');
      svg.appendChild(svgEl('path', {
        d: dCost,
        fill: 'none',
        class: 'qh-svg-cost-line'
      }));
    }

    // 官方余额百分比曲线（主强调色）
    const dFrac = valid
      .map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(p.atMs).toFixed(1)},${yPct(fracs[i]).toFixed(1)}`)
      .join(' ');
    svg.appendChild(svgEl('path', {
      d: dFrac,
      fill: 'none',
      class: 'qh-svg-line'
    }));

    // 首尾时间标注
    const tStart = svgEl('text', { x: padL, y: H - 6, 'text-anchor': 'start', class: 'qh-svg-axis-text' });
    tStart.textContent = deps.formatShortDateTime(minAt);
    const tEnd = svgEl('text', { x: W - padR, y: H - 6, 'text-anchor': 'end', class: 'qh-svg-axis-text' });
    tEnd.textContent = deps.formatShortDateTime(maxAt);
    svg.append(tStart, tEnd);

    const wrap = el('div', 'qh-detail-chart-wrap');
    const legend = el('div', 'qh-detail-legend');
    const lg1 = el('span', 'qh-legend-item is-pct', '左轴：官方剩余余额 (%)');
    const lg2 = el('span', 'qh-legend-item is-cost', '右轴：本机累计消费 ($)');
    legend.append(lg1, lg2);
    wrap.append(legend, svg);
    return wrap;
  }

  function renderExpandedDetailContent(item: QuotaCycleItem): HTMLElement {
    const box = el('div', 'qh-detail-panel');
    const key = item.cycleKey || '';
    const loading = detailLoadingKeys.has(key);
    const detail = detailCache.get(key) || (Array.isArray(item.checkpoints) ? {
      available: true,
      cycleKey: key,
      cycle: item,
      checkpoints: item.checkpoints
    } : null);

    // 诊断元数据条
    const meta = el('div', 'qh-detail-meta');
    const pills: string[] = [
      `池：${item.poolLabel || getQuotaPoolLabel(item.poolKey || 'gemini')}`,
      `窗口：${item.window === 'weekly' ? '周限额' : '5h 窗口'}`,
      `有效变化点：${item.checkpointCount ?? detail?.checkpoints?.length ?? 0} 个`
    ];
    if ((item.reboundCount ?? 0) > 0) {
      pills.push(`平滑官方微回弹：${item.reboundCount} 次`);
    }
    if (typeof item.activeMs === 'number' && Number.isFinite(item.activeMs) && item.activeMs > 0) {
      pills.push(`累计活跃：${formatActiveHours(item.activeMs / 3600_000, { short: true })}`);
    }
    if (typeof item.burnPctPerHour === 'number' && Number.isFinite(item.burnPctPerHour)) {
      pills.push(`燃尽速度：${item.burnPctPerHour.toFixed(2)}%/活跃h`);
    }
    if (item.hasRemoteGap) {
      pills.push('缺口标记：含跨端/未归因扣费');
    }
    if ((item.unpricedRequests ?? 0) > 0) {
      pills.push(`未定价请求：${item.unpricedRequests} 次（已暂停美元外推）`);
    }
    for (const p of pills) {
      meta.appendChild(el('span', 'qh-tag', p));
    }
    box.appendChild(meta);

    if (loading && !detail) {
      box.appendChild(el('div', 'qh-detail-empty', '正在按需加载该周期采样轨迹明细…'));
      return box;
    }

    const cps = detail?.checkpoints || [];
    if (cps.length === 0) {
      box.appendChild(el('div', 'qh-detail-empty', '该周期暂无持久化的采样点轨迹明细。'));
      return box;
    }

    box.appendChild(renderDetailTrajectorySvg(cps));

    // 最近采样点精简列表（最多展示首点 + 末 10 点，避免超长刷屏）
    const sampleRows = cps.length <= 12 ? cps : [cps[0], ...cps.slice(-10)];
    const listWrap = el('div', 'qh-cp-list');
    const hdr = el('div', 'qh-cp-row is-head');
    hdr.append(
      el('span', '', '采样时间'),
      el('span', '', '官方余额'),
      el('span', '', '累计消费'),
      el('span', '', '累计请求 / Token')
    );
    listWrap.appendChild(hdr);
    for (let i = 0; i < sampleRows.length; i++) {
      const cp = sampleRows[i];
      const row = el('div', 'qh-cp-row');
      const timeLabel = cps.length > 12 && i === 0
        ? `${deps.formatShortDateTime(cp.atMs)}（首点）`
        : deps.formatShortDateTime(cp.atMs);
      const fracPct = `${(Math.max(0, Math.min(1, Number(cp.fraction))) * 100).toFixed(2)}%`;
      const costText = typeof cp.observedCost === 'number' && Number.isFinite(cp.observedCost)
        ? formatUsd(cp.observedCost)
        : '-';
      const reqTok = typeof cp.observedRequests === 'number'
        ? `${cp.observedRequests} 次 · ${deps.formatCompactTokens(Number(cp.observedTokens || 0))}`
        : '-';
      row.append(
        el('span', '', timeLabel),
        el('span', 'qh-num', fracPct),
        el('span', 'qh-num', costText),
        el('span', 'qh-num', reqTok)
      );
      listWrap.appendChild(row);
    }
    box.appendChild(listWrap);

    return box;
  }

  function render() {
    const tbody = getEl('quota-history-tbody');
    const summaryEl = getEl('quota-history-summary');
    const headingEl = getEl('quota-history-heading');
    const captionEl = getEl('quota-history-table-caption');
    const acctSelect = getEl<HTMLSelectElement>('quota-history-account');
    const winSelect = getEl<HTMLSelectElement>('quota-history-window');
    const hideIdleEl = getEl<HTMLInputElement>('quota-history-hide-idle');
    const hideIdleLabelEl = getEl('quota-history-hide-idle-label');
    const poolGroup = getEl('quota-history-pool-group');
    const rangeGroup = getEl('quota-history-range-group');
    const byokBanner = getEl('quota-byok-banner');
    const cockpitGrid = getEl('quota-cockpit-grid');
    const healthKpis = getEl('quota-health-kpis');
    const trendWindowToggle = getEl('quota-trend-window-toggle');
    const trendReadout = getEl('quota-trend-readout');
    const trendChart = getEl('quota-trend-chart');
    if (!tbody || !summaryEl || !acctSelect || !winSelect) return;

    const now = Date.now();
    const rawCycles = Array.isArray(currentPayload?.cycles) ? currentPayload!.cycles : [];
    const normalizedAll = rawCycles.map((c, idx) => normalizeCycleForUi(c, idx));
    const knownAccounts = Array.isArray(currentPayload?.accounts) ? currentPayload!.accounts : [];
    const hasLegacyCycles = normalizedAll.some((c) => !c.accountEmail);
    const hideEmail = deps.isAccountEmailHidden();
    const aliasMap = deps.buildMaskedAccountAliasMap();
    const activeAcctEmail = deps.getActiveAccountEmail();

    // 更新标题与范围按钮态
    const rangeTag = formatRangeHeading(selectedRangeDays);
    if (headingEl) {
      headingEl.textContent = `${rangeTag}额度周期与价值校准`;
    }
    if (captionEl) {
      captionEl.textContent = `${rangeTag}各账号与模型池 5h 与周限额周期无偏校准历史`;
    }
    if (rangeGroup) {
      rangeGroup.querySelectorAll('button[data-range]').forEach((btn) => {
        const b = btn as HTMLButtonElement;
        const active = Number(b.dataset.range) === selectedRangeDays;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
        b.disabled = isLoadingRange;
      });
    }

    // 同步账号下拉（隐私脱敏零明文）
    const nextValueMap = new Map<string, string>();
    acctSelect.textContent = '';
    const optAll = el('option', '', knownAccounts.length > 1 ? `全部账号（${knownAccounts.length}）` : '全部账号');
    optAll.value = '';
    acctSelect.appendChild(optAll);

    let selectedOptionValue = '';
    for (let i = 0; i < knownAccounts.length; i++) {
      const acct = knownAccounts[i];
      const normAcct = String(acct || '').trim().toLowerCase();
      const optVal = hideEmail ? `__acct_idx_${i}` : normAcct;
      nextValueMap.set(optVal, normAcct);
      const opt = el('option');
      opt.value = optVal;
      const isCurrent = Boolean(activeAcctEmail && normAcct === activeAcctEmail.toLowerCase());
      const labelText = hideEmail
        ? (aliasMap.get(normAcct) || `账号 ${i + 1}`)
        : deps.formatAccountLabel(acct, aliasMap);
      opt.textContent = isCurrent ? `${labelText}（当前）` : labelText;
      acctSelect.appendChild(opt);
      if (selectedAccount && selectedAccount === normAcct) {
        selectedOptionValue = optVal;
      }
    }
    if (hasLegacyCycles && knownAccounts.length > 0) {
      const optLegacy = el('option', '', '本机默认账号（历史无邮箱记录）');
      optLegacy.value = '__legacy__';
      acctSelect.appendChild(optLegacy);
      nextValueMap.set('__legacy__', '__legacy__');
      if (selectedAccount === '__legacy__') {
        selectedOptionValue = '__legacy__';
      }
    }
    accountOptionMap = nextValueMap;
    acctSelect.value = selectedOptionValue;
    if (!selectedOptionValue) {
      selectedAccount = '';
    }

    // 先按账号过滤，并在当前账号范围内动态计算跨周期基线（确保切账号/切时间跨度时基线实时对齐）
    const accountScopedRaw = normalizedAll.filter((item) => {
      const itemAcct = String(item.accountEmail || '').trim().toLowerCase();
      if (selectedAccount === '__legacy__') return !itemAcct;
      if (selectedAccount && itemAcct !== selectedAccount) return false;
      return true;
    });
    const { baselines: scopedBaselines, cycles: accountScoped } = buildQuotaBaselinesAndHealth(accountScopedRaw) as {
      baselines: Record<string, QuotaBaselineSummary>;
      cycles: QuotaCycleItem[];
    };

    // 同步池切换按钮及其计数
    const countGemini = accountScoped.filter((c) => c.poolKey === 'gemini' && (!hideIdleCycles || !c.isIdle)).length;
    const count3p = accountScoped.filter((c) => c.poolKey === '3p' && (!hideIdleCycles || !c.isIdle)).length;
    const countAll = accountScoped.filter((c) => !hideIdleCycles || !c.isIdle).length;
    if (poolGroup) {
      poolGroup.querySelectorAll('button[data-pool]').forEach((btn) => {
        const b = btn as HTMLButtonElement;
        const p = b.dataset.pool;
        const active = p === selectedPool;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', active ? 'true' : 'false');
        if (p === 'gemini') b.textContent = `Gemini (${countGemini})`;
        else if (p === '3p') b.textContent = `Claude / GPT (${count3p})`;
        else if (p === 'all') b.textContent = `全部池 (${countAll})`;
      });
    }

    const selectedWindow = winSelect.value;
    const poolScoped = accountScoped.filter((c) => selectedPool === 'all' || c.poolKey === selectedPool);
    const windowScoped = poolScoped.filter((c) => !selectedWindow || c.window === selectedWindow);
    const hiddenIdleCount = windowScoped.filter((c) => c.isIdle).length;

    if (hideIdleEl) {
      hideIdleEl.checked = hideIdleCycles;
    }
    if (hideIdleLabelEl) {
      hideIdleLabelEl.textContent = hiddenIdleCount > 0
        ? `隐藏 0% 空转（${hiddenIdleCount} 条）`
        : '隐藏 0% 空转';
    }

    const filtered = hideIdleCycles
      ? windowScoped.filter((c) => !c.isIdle)
      : windowScoped;

    // 顶部汇总文案（含存储引擎与冷库信息）
    const activeCount = filtered.filter((c) => c.active).length;
    const stats = currentPayload?.storageStats;
    const storeTag = stats?.engine === 'sqlite'
      ? (stats.archiveYears.length > 0
        ? ` · SQLite 热库 ${stats.hotRetentionDays} 天 + ${stats.archiveYears.length} 个年度冷库`
        : ` · SQLite 热库 ${stats.hotRetentionDays} 天`)
      : '';
    if (isLoadingRange) {
      summaryEl.textContent = `正在加载${rangeTag}周期记录…`;
    } else if (normalizedAll.length === 0) {
      summaryEl.textContent = '暂无周期记录';
    } else {
      const acctPart = knownAccounts.length > 0 ? ` · ${knownAccounts.length} 个账号` : '';
      summaryEl.textContent = `显示 ${filtered.length} / 共 ${normalizedAll.length} 个周期${acctPart} · ${activeCount} 个活跃${storeTag}`;
    }

    if (byokBanner) {
      if (currentPayload?.byok?.active) {
        byokBanner.hidden = false;
        byokBanner.textContent = '当前检测到个人 Gemini API Key（BYOK）生效中：该时段本地自付调用已自动从 5h / 周订阅额度校准与活跃作息基线中隔离，本地对话低配额自动收尾与禁新派已豁免（冷启动熔断、禁切 3P 池与 Stop 审改/实机门禁仍保持启用）。';
      } else {
        byokBanner.hidden = true;
        byokBanner.textContent = '';
      }
    }

    // ===================== 第一层：当前周期消耗与剩余驾驶舱 =====================
    if (cockpitGrid) {
      cockpitGrid.textContent = '';
      const activePools: Array<'gemini' | '3p'> = selectedPool === 'all'
        ? (accountScoped.some((c) => c.poolKey === '3p' && c.active) ? ['gemini', '3p'] : ['gemini'])
        : [selectedPool];
      const cockpitWins: Array<'5h' | 'weekly'> = selectedWindow === '5h'
        ? ['5h']
        : (selectedWindow === 'weekly' ? ['weekly'] : ['5h', 'weekly']);

      for (const pKey of activePools) {
        for (const w of cockpitWins) {
          const activeCycle = accountScoped.find((c) => c.active && c.poolKey === pKey && c.window === w) || null;
          const base = scopedBaselines[`${pKey}:${w}`] || null;
          cockpitGrid.appendChild(renderCockpitCard(activeCycle, base, pKey, w, now));
        }
      }
    }

    // ===================== 第二层：跨周期价值健康总览 + 趋势图 =====================
    const trendPool: 'gemini' | '3p' = selectedPool === '3p' ? '3p' : 'gemini';
    const effectiveTrendWin: '5h' | 'weekly' = selectedWindow === '5h'
      ? '5h'
      : (selectedWindow === 'weekly' ? 'weekly' : selectedTrendWindow);
    const activeBaseline = scopedBaselines[`${trendPool}:${effectiveTrendWin}`] || null;

    if (trendWindowToggle) {
      trendWindowToggle.textContent = '';
      const poolHint = selectedPool === 'all' ? `${getQuotaPoolLabel(trendPool)} ` : '';
      for (const w of ['weekly', '5h'] as const) {
        const b = el('button', 'qh-pill-btn', `${poolHint}${w === 'weekly' ? '周限额趋势' : '5h 趋势'}`);
        b.type = 'button';
        const isAct = effectiveTrendWin === w;
        b.classList.toggle('is-active', isAct);
        b.setAttribute('aria-pressed', isAct ? 'true' : 'false');
        b.disabled = selectedWindow === '5h' || selectedWindow === 'weekly';
        b.addEventListener('click', () => {
          selectedTrendWindow = w;
          render();
        });
        trendWindowToggle.appendChild(b);
      }
    }

    if (healthKpis) {
      healthKpis.textContent = '';

      // KPI 1: 健康度结论
      const k1 = el('div', `qh-kpi-card ${getHealthClass(activeBaseline?.healthStatus)}`);
      k1.appendChild(el('span', 'qh-kpi-label', '额度价值健康度'));
      k1.appendChild(el('strong', 'qh-kpi-val', activeBaseline?.healthLabel || '样本积累中'));
      k1.appendChild(el('span', 'qh-kpi-sub', activeBaseline && activeBaseline.sampleCount > 0
        ? `基于 ${activeBaseline.sampleCount} 个有效校准周期`
        : '至少需要 2 个有效校准周期'));

      // KPI 2: 历史加权基线
      const k2 = el('div', 'qh-kpi-card');
      k2.appendChild(el('span', 'qh-kpi-label', '加权满池基线'));
      k2.appendChild(el('strong', 'qh-kpi-val', activeBaseline?.baselineEstimateUsd
        ? formatUsdCompact(activeBaseline.baselineEstimateUsd)
        : '-'));
      k2.appendChild(el('span', 'qh-kpi-sub', activeBaseline?.baselineUsdPerPct
        ? `${formatUsd(activeBaseline.baselineUsdPerPct)} / 1% · 合理带 ${formatUsdCompact(activeBaseline.bandLowUsd)}–${formatUsdCompact(activeBaseline.bandHighUsd)}`
        : '尚无足够有效消费样本'));

      // KPI 3: 近 3 周期变化趋势
      const trendPct = activeBaseline?.recentTrendPct ?? null;
      const k3Tone = trendPct === null ? '' : (trendPct <= -20 ? 'is-shrunk' : (trendPct <= -12 ? 'is-watch' : 'is-stable'));
      const k3 = el('div', `qh-kpi-card ${k3Tone}`);
      k3.appendChild(el('span', 'qh-kpi-label', '近 3 周期 vs 基线'));
      k3.appendChild(el('strong', 'qh-kpi-val', trendPct !== null ? formatSignedPct(trendPct) : '待满 3 周期'));
      k3.appendChild(el('span', 'qh-kpi-sub', activeBaseline?.recentMeanUsd && trendPct !== null
        ? `近 3 周期加权均价 ${formatUsdCompact(activeBaseline.recentMeanUsd)}`
        : '满 3 个校准周期后检测缩水趋势'));

      // KPI 4: 历史波动区间
      const k4 = el('div', 'qh-kpi-card');
      k4.appendChild(el('span', 'qh-kpi-label', '历史满池波动区间'));
      k4.appendChild(el('strong', 'qh-kpi-val', activeBaseline?.minEstimateUsd && activeBaseline?.maxEstimateUsd
        ? `${formatUsdCompact(activeBaseline.minEstimateUsd)} – ${formatUsdCompact(activeBaseline.maxEstimateUsd)}`
        : '-'));
      k4.appendChild(el('span', 'qh-kpi-sub', activeBaseline?.medianEstimateUsd
        ? `中位数 ${formatUsdCompact(activeBaseline.medianEstimateUsd)}`
        : '统计最小 / 中位 / 最大满池估算'));

      healthKpis.append(k1, k2, k3, k4);
    }

    // 使用不透明行锚点索引映射（不把含明文邮箱的 cycleKey 写入 DOM data-* 属性，彻底满足零明文隐私脱敏）
    const rowAnchorMap = new Map<string, string>();
    for (let idx = 0; idx < filtered.length; idx++) {
      const k = filtered[idx].cycleKey || '';
      if (k) rowAnchorMap.set(k, `row-${idx}`);
    }

    if (trendChart && trendReadout) {
      const trendPoints = accountScoped.filter(
        (c) =>
          c.poolKey === trendPool &&
          c.window === effectiveTrendWin &&
          typeof c.estimateUsd === 'number' &&
          Number.isFinite(c.estimateUsd) &&
          c.estimateUsd > 0
      );
      renderTrendSvg(trendChart, trendReadout, trendPoints, activeBaseline, (cycleKey) => {
        expandedCycleKeys.add(cycleKey);
        const targetCycle = accountScoped.find((x) => x.cycleKey === cycleKey);
        if (targetCycle) {
          void ensureCycleDetailLoaded(targetCycle);
        }
        render();
        const anchor = rowAnchorMap.get(cycleKey);
        const rowEl = anchor ? shadowRoot.querySelector(`tr[data-cycle-row="${anchor}"]`) : null;
        if (rowEl && typeof (rowEl as HTMLElement).scrollIntoView === 'function') {
          (rowEl as HTMLElement).scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      });
    }

    // ===================== 第三层：紧凑可展开周期明细表 =====================
    tbody.textContent = '';
    if (filtered.length === 0) {
      const tr = el('tr', 'empty-row');
      const td = el('td');
      td.colSpan = 6;
      td.textContent = normalizedAll.length === 0
        ? '暂无额度周期采样记录（等待 Antigravity 采样或点击右上角刷新）'
        : (hiddenIdleCount > 0
          ? `当前筛选下无有效消耗周期（已隐藏 ${hiddenIdleCount} 条 0% 空转记录，可取消勾选上方开关查看）`
          : '当前筛选条件下无匹配周期记录');
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    for (let rowIdx = 0; rowIdx < filtered.length; rowIdx++) {
      const item = filtered[rowIdx];
      const cycleKey = item.cycleKey || '';
      const isExpanded = Boolean(cycleKey && expandedCycleKeys.has(cycleKey));
      const tr = el('tr', isExpanded ? 'qh-row is-expanded' : 'qh-row');
      if (cycleKey) {
        tr.setAttribute('data-cycle-row', `row-${rowIdx}`);
      }

      const toggleExpand = () => {
        if (!cycleKey) return;
        if (expandedCycleKeys.has(cycleKey)) {
          expandedCycleKeys.delete(cycleKey);
          render();
        } else {
          expandedCycleKeys.add(cycleKey);
          void ensureCycleDetailLoaded(item);
          render();
        }
      };

      // 第 1 列：账号 / 池与窗口 + 无障碍展开按钮
      const thAcctWin = el('th');
      thAcctWin.scope = 'row';
      const mainWin = el('div', 'qh-cell-main');

      const expandBtn = el('button', 'qh-expand-btn', isExpanded ? '收起' : '轨迹');
      expandBtn.type = 'button';
      expandBtn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
      expandBtn.setAttribute('aria-label', `${isExpanded ? '收起' : '展开'}${item.window === 'weekly' ? '周限额' : '5h 窗口'}采样轨迹`);
      expandBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        toggleExpand();
      });

      const poolBadge = el(
        'span',
        item.poolKey === '3p' ? 'qh-tag qh-tag-pool-3p' : 'qh-tag qh-tag-pool-gemini',
        item.poolKey === '3p' ? '3P' : 'Gemini'
      );
      const winLabel = el('span', '', item.window === 'weekly' ? '周限额' : '5h');
      const statusTag = el('span', item.active ? 'qh-tag qh-tag-active' : 'qh-tag', item.active ? (item.fresh ? '当前' : '进行中') : '归档');
      mainWin.append(expandBtn, poolBadge, winLabel, statusTag);

      const subAcct = el('div', 'qh-cell-sub', deps.formatAccountLabel(item.accountEmail || '', aliasMap));
      if (item.accountEmail) {
        subAcct.title = hideEmail ? '已按隐私设置隐藏账号邮箱' : item.accountEmail;
      }
      thAcctWin.append(mainWin, subAcct);

      // 第 2 列：周期时段
      const tdTime = el('td');
      const startText = item.cycleStartMs ? deps.formatShortDateTime(item.cycleStartMs) : '未知起点';
      const resetText = item.resetTimeMs > 0 ? deps.formatShortDateTime(item.resetTimeMs) : '-';
      tdTime.appendChild(el('div', 'qh-cell-main qh-num', `${startText} → ${resetText}`));
      tdTime.appendChild(el('div', 'qh-cell-sub', item.lastAt && item.lastAt > 0
        ? `末次采样 ${deps.formatShortDateTime(item.lastAt)}`
        : '暂无采样时间'));

      // 第 3 列：用量进度（内置迷你进度条）
      const tdPct = el('td');
      const usedPct = Number(item.usedPct ?? Math.max(0, 100 - item.remainingPct));
      tdPct.appendChild(el('div', 'qh-cell-main qh-num', `已用 ${usedPct.toFixed(1)}% · 剩 ${item.remainingPct.toFixed(1)}%`));
      const miniTrack = el('div', 'qh-mini-bar');
      const miniFill = el('div', `qh-mini-bar-fill ${usedPct >= 85 ? 'is-danger' : (usedPct >= 60 ? 'is-warn' : 'is-normal')}`);
      miniFill.style.inlineSize = `${Math.max(0, Math.min(100, usedPct))}%`;
      miniTrack.appendChild(miniFill);
      const cpCount = typeof item.checkpointCount === 'number' ? item.checkpointCount : 0;
      const rebNote = (item.reboundCount ?? 0) > 0 ? ` · 平滑 ${item.reboundCount} 次回弹` : '';
      tdPct.append(miniTrack, el('div', 'qh-cell-sub', `${cpCount > 0 ? `${cpCount} 个变化点` : '无变化点'}${rebNote}`));

      // 第 4 列：可见消费
      const tdCost = el('td');
      tdCost.appendChild(el('div', 'qh-cell-main qh-num', item.observedCostUsd !== null && item.observedCostUsd !== undefined ? formatUsd(item.observedCostUsd) : '-'));
      const costMeta: string[] = [];
      if (typeof item.observedRequests === 'number' && item.observedRequests > 0) {
        costMeta.push(`${item.observedRequests} 次`);
      }
      if (typeof item.observedTokens === 'number' && item.observedTokens > 0) {
        costMeta.push(`${deps.formatCompactTokens(item.observedTokens)} tok`);
      }
      tdCost.appendChild(el('div', 'qh-cell-sub', costMeta.length > 0 ? costMeta.join(' · ') : '暂无本地请求归因'));

      // 第 5 列：每 1% / 满池校准
      const tdRate = el('td');
      const rateMain = el('div', 'qh-cell-main qh-num');
      const hasCal = typeof item.usdPerPct === 'number' && Number.isFinite(item.usdPerPct) && item.confidence !== 'unknown';
      if (hasCal) {
        rateMain.appendChild(el('span', '', `${formatUsd(item.usdPerPct)} / 1%`));
        const confCls = item.confidence === 'high' ? 'qh-tag qh-tag-conf-high' : 'qh-tag qh-tag-conf';
        rateMain.appendChild(el('span', confCls, getConfidenceText(item.confidence)));
        tdRate.appendChild(rateMain);
        const subWrap = el('div', 'qh-cell-sub');
        subWrap.appendChild(el('span', '', `满池 ${formatUsdCompact(item.estimateUsd)}`));
        if (item.hasRemoteGap) {
          const gapTag = el('span', 'qh-tag qh-tag-gap', '跨端缺口');
          gapTag.title = '检测到跨设备或未归因扣费缺口，已剔除缺口段按本机有效分段校准';
          subWrap.appendChild(gapTag);
        }
        if (item.hasByokOverlap || (item.byokExcludedRequests ?? 0) > 0) {
          const exclReqs = Math.max(0, Number(item.byokExcludedRequests || 0));
          const exclCost = typeof item.byokExcludedCostUsd === 'number' && item.byokExcludedCostUsd > 0
            ? `（约 ${formatUsd(item.byokExcludedCostUsd)}）`
            : '';
          const byokTag = el('span', 'qh-tag qh-tag-conf', 'BYOK 隔离');
          byokTag.title = exclReqs > 0
            ? `已从本周期订阅校准中隔离 ${exclReqs} 次个人 Gemini API Key 自付调用${exclCost}`
            : '本周期包含个人 Gemini API Key（BYOK）启用时段，已自动隔离校准';
          subWrap.appendChild(byokTag);
        }
        tdRate.appendChild(subWrap);
      } else {
        rateMain.appendChild(el('span', '', '样本不足'));
        tdRate.appendChild(rateMain);
        if (item.hasRemoteGap || item.hasByokOverlap || (item.byokExcludedRequests ?? 0) > 0) {
          const gapSub = el('div', 'qh-cell-sub');
          if (item.hasRemoteGap) {
            gapSub.appendChild(el('span', 'qh-tag qh-tag-gap', '跨端缺口'));
          }
          if (item.hasByokOverlap || (item.byokExcludedRequests ?? 0) > 0) {
            const exclReqs = Math.max(0, Number(item.byokExcludedRequests || 0));
            const byokTag = el('span', 'qh-tag qh-tag-conf', 'BYOK 隔离');
            byokTag.title = exclReqs > 0
              ? `已从本周期订阅校准中隔离 ${exclReqs} 次个人 Gemini API Key 自付调用`
              : '本周期包含个人 Gemini API Key（BYOK）启用时段，已自动隔离校准';
            gapSub.appendChild(byokTag);
          }
          tdRate.appendChild(gapSub);
        }
      }

      // 第 6 列：较基线偏差 / 剩余估算
      const tdVerdict = el('td');
      const vMain = el('div', 'qh-cell-main qh-num');
      const verdictInfo = getVerdictInfo(item.valueVerdict);
      if (typeof item.deviationPct === 'number' && Number.isFinite(item.deviationPct)) {
        vMain.appendChild(el('span', '', formatSignedPct(item.deviationPct)));
        vMain.appendChild(el('span', `qh-tag ${verdictInfo.cls}`, verdictInfo.label));
      } else {
        vMain.appendChild(el('span', `qh-tag ${verdictInfo.cls}`, verdictInfo.label));
      }
      tdVerdict.appendChild(vMain);

      const effRem = item.effectiveRemainingUsd ?? item.remainingUsd ?? null;
      const vSub = el('div', 'qh-cell-sub');
      if (effRem !== null) {
        if (item.effectiveRemainingSource === 'baseline') {
          vSub.textContent = `${item.active ? '剩约' : '期末'} ${formatUsdCompact(effRem)}（基线估算）`;
        } else {
          vSub.textContent = `${item.active ? '剩约' : '期末'} ${formatUsdCompact(effRem)}`;
        }
      } else {
        vSub.textContent = '-';
      }
      tdVerdict.appendChild(vSub);

      tr.append(thAcctWin, tdTime, tdPct, tdCost, tdRate, tdVerdict);
      tbody.appendChild(tr);

      // 仅在展开态下插入详情行，折叠态保持 1 周期 = 1 <tr>
      if (isExpanded) {
        const detailTr = el('tr', 'qh-detail-row');
        const detailTd = el('td');
        detailTd.colSpan = 6;
        detailTd.appendChild(renderExpandedDetailContent(item));
        detailTr.appendChild(detailTd);
        tbody.appendChild(detailTr);
      }
    }
  }

  bindControls();

  return {
    setData(payload, opts = {}) {
      if (opts.fromLiveUpdate && selectedRangeDays !== 30) {
        // 用户正在浏览 90天/1年/全部（含首屏加载期间已主动切跨度）：按当前跨度静默重拉，绝不覆写 30 天切片
        void reloadForRange(selectedRangeDays);
        return;
      }
      rangeRequestSeq += 1;
      isLoadingRange = false;
      const isInitial = currentPayload === null && !hasUserSelectedRange;
      currentPayload = payload;
      deps.onPayloadChange?.(currentPayload);
      if (
        isInitial &&
        payload &&
        typeof payload.rangeDays === 'number' &&
        (payload.rangeDays === 0 || payload.rangeDays === 30 || payload.rangeDays === 90 || payload.rangeDays === 365)
      ) {
        selectedRangeDays = payload.rangeDays as QuotaRangeDays;
      }
      refreshExpandedDetailsOnPayload(payload);
      render();
    },
    render,
    getRangeDays: () => selectedRangeDays,
    dispose() {
      disposed = true;
      while (cleanupFns.length > 0) {
        const fn = cleanupFns.pop();
        try { fn?.(); } catch { /* noop */ }
      }
      detailCache.clear();
      detailLoadingKeys.clear();
      detailRequestSeqByKey.clear();
      expandedCycleKeys.clear();
    }
  };
}
