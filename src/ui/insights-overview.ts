/**
 * 天工（TianGong）跨会话全局「上下文洞察」总览视图组件
 * - 挂载于左侧栏 `/tiangong` 原生主面板首个默认页签 `panel-insights`
 * - 调用 `insights.overview` RPC，包含 seq 竞态丢弃防护与全链路 Fail-Open
 * - 严格安全门禁：仅通过标准 DOM API 与 textContent 构建全部界面，零 emoji、UTF-8 无 BOM
 */

import type {
  CacheDropCause,
  CompositionSlice,
  ContextCategoryKey,
  ContextCategoryTone,
  DailyLedgerBucket,
  HeatmapDayCell,
  InsightsCoverage,
  InsightsHostCaller,
  InsightsOverviewKpi,
  InsightsOverviewResponse,
  InsightsRange,
  InsightsSort,
  ModelUsageBreakdown,
  OverviewBackfillProgress,
  OverviewPickField,
  OverviewPickFilter,
  OverviewPricingSummary,
  OverviewSessionCard,
  RankedUsageItem,
  WorkspaceGroupSummary
} from './insights-types';
import {
  formatExactInt,
  formatTokens,
  formatTokensCompact
} from '../core/number-format.mjs';

export interface InsightsOverviewSnapshotEntry {
  data: InsightsOverviewResponse;
  savedAt: number;
  stale?: boolean;
}

export interface InsightsOverviewSnapshotStore {
  get: (key: string) => InsightsOverviewSnapshotEntry | null | undefined;
  set: (key: string, entry: InsightsOverviewSnapshotEntry) => void;
  markAllStale?: () => void;
  clear?: () => void;
}

export interface InsightsOverviewViewOptions {
  callHost: InsightsHostCaller;
  defaultRange?: InsightsRange;
  snapshotStore?: InsightsOverviewSnapshotStore;
  onNavigateConversation?: (conversationId: string) => void;
  onOpenSettings?: () => void;
}

export interface InsightsOverviewViewHandle {
  refresh: (opts?: { forceRefresh?: boolean }) => Promise<void>;
  setDefaultRange: (range: InsightsRange) => void;
  rerender: () => void;
  unmount: () => void;
}

type HeatmapMetric = 'tokens' | 'sessions';

const SVG_NS = 'http://www.w3.org/2000/svg';
const DEFAULT_PAGE_SIZE = 12;
const DATE_KEY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const MAX_CUSTOM_DATE_DAYS = 400;
const DEFAULT_CUSTOM_DATE_HINT = '选择起止日期后点击应用（闭区间，最多 400 天）';
const RANK_MAX_VISIBLE = 24;

const RANGE_OPTIONS: ReadonlyArray<{ value: InsightsRange; label: string }> = [
  { value: 'cycle', label: '当前周期' },
  { value: 'prev_cycle', label: '上一周期' },
  { value: '1d', label: '今天' },
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' }
];

const COVERAGE_OPTIONS: ReadonlyArray<{ value: InsightsCoverage; label: string; title: string }> = [
  { value: 'all', label: '全部', title: '显示全部会话（含活跃与已归档）' },
  { value: 'active', label: '活跃', title: '仅显示活跃会话' },
  { value: 'archived', label: '已归档', title: '仅显示已归档会话' }
];

const HEATMAP_METRIC_OPTIONS: ReadonlyArray<{ value: HeatmapMetric; label: string; title: string }> = [
  { value: 'tokens', label: 'Token', title: '按每日计费 Token 总量着色' },
  { value: 'sessions', label: '会话数', title: '按每日活跃会话数着色' }
];

const PICK_FIELD_LABELS: Record<OverviewPickField, string> = {
  skill: '技能',
  tool: '工具',
  command: '命令',
  model: '模型',
  category: '组成'
};

const CATEGORY_LABELS: Record<ContextCategoryKey, string> = {
  prefixLocal: '本机规则与插件前缀',
  prefixHost: '宿主内置底座',
  user: '用户消息',
  system: '系统指令',
  skills: '技能定义',
  thinking: '思考推理',
  answer: '助手回答',
  tools: '工具调用与返回',
  media: '图片媒体',
  free: '空闲余量'
};

const SORT_OPTIONS: ReadonlyArray<{ value: InsightsSort; label: string }> = [
  { value: 'recent', label: '最近活跃' },
  { value: 'tokens', label: '总 Token' },
  { value: 'context', label: '上下文水位' },
  { value: 'drops', label: '掉缓存次数' },
  { value: 'cost', label: '预估费用' }
];

const CACHE_DROP_LABELS: Record<CacheDropCause, string> = {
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
  first_switch: '首次切模型冷启动'
};

type IconName =
  | 'refresh'
  | 'settings'
  | 'search'
  | 'close'
  | 'alert'
  | 'chevronRight'
  | 'chevronLeft'
  | 'calendar'
  | 'chart'
  | 'heatmap'
  | 'donut'
  | 'cpu'
  | 'folder'
  | 'book'
  | 'wrench'
  | 'terminal'
  | 'layers';

const ICON_SHAPES: Record<IconName, Array<{ tag: string; attrs: Record<string, string> }>> = {
  refresh: [
    { tag: 'path', attrs: { d: 'M13.5 3.5v3.5h-3.5' } },
    { tag: 'path', attrs: { d: 'M2.5 12.5v-3.5h3.5' } },
    { tag: 'path', attrs: { d: 'M3.2 6a5.5 5.5 0 0 1 9.3-1.8l1 1.3' } },
    { tag: 'path', attrs: { d: 'M12.8 10a5.5 5.5 0 0 1-9.3 1.8l-1-1.3' } }
  ],
  settings: [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '2.2' } },
    { tag: 'path', attrs: { d: 'M8 2.2v1.3M8 12.5v1.3M2.2 8h1.3M12.5 8h1.3M3.9 3.9l.9.9M11.2 11.2l.9.9M12.1 3.9l-.9.9M4.8 11.2l-.9.9' } }
  ],
  search: [
    { tag: 'circle', attrs: { cx: '7', cy: '7', r: '4.5' } },
    { tag: 'line', attrs: { x1: '10.5', y1: '10.5', x2: '14', y2: '14' } }
  ],
  close: [
    { tag: 'line', attrs: { x1: '4', y1: '4', x2: '12', y2: '12' } },
    { tag: 'line', attrs: { x1: '12', y1: '4', x2: '4', y2: '12' } }
  ],
  alert: [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '6' } },
    { tag: 'line', attrs: { x1: '8', y1: '5', x2: '8', y2: '8.5' } },
    { tag: 'line', attrs: { x1: '8', y1: '11', x2: '8.01', y2: '11' } }
  ],
  chevronRight: [
    { tag: 'polyline', attrs: { points: '6 4 10 8 6 12' } }
  ],
  chevronLeft: [
    { tag: 'polyline', attrs: { points: '10 4 6 8 10 12' } }
  ],
  calendar: [
    { tag: 'rect', attrs: { x: '2.5', y: '3.5', width: '11', height: '10', rx: '1.8' } },
    { tag: 'line', attrs: { x1: '5.5', y1: '2', x2: '5.5', y2: '4.5' } },
    { tag: 'line', attrs: { x1: '10.5', y1: '2', x2: '10.5', y2: '4.5' } },
    { tag: 'line', attrs: { x1: '2.5', y1: '6.8', x2: '13.5', y2: '6.8' } }
  ],
  chart: [
    { tag: 'line', attrs: { x1: '3', y1: '13', x2: '13', y2: '13' } },
    { tag: 'rect', attrs: { x: '4', y: '8', width: '2', height: '5', rx: '0.5' } },
    { tag: 'rect', attrs: { x: '7.5', y: '5', width: '2', height: '8', rx: '0.5' } },
    { tag: 'rect', attrs: { x: '11', y: '3', width: '2', height: '10', rx: '0.5' } }
  ],
  heatmap: [
    { tag: 'rect', attrs: { x: '2.5', y: '2.5', width: '3', height: '3', rx: '0.6' } },
    { tag: 'rect', attrs: { x: '6.5', y: '2.5', width: '3', height: '3', rx: '0.6' } },
    { tag: 'rect', attrs: { x: '10.5', y: '2.5', width: '3', height: '3', rx: '0.6' } },
    { tag: 'rect', attrs: { x: '2.5', y: '6.5', width: '3', height: '3', rx: '0.6' } },
    { tag: 'rect', attrs: { x: '6.5', y: '6.5', width: '3', height: '3', rx: '0.6' } },
    { tag: 'rect', attrs: { x: '10.5', y: '6.5', width: '3', height: '3', rx: '0.6' } },
    { tag: 'rect', attrs: { x: '2.5', y: '10.5', width: '3', height: '3', rx: '0.6' } },
    { tag: 'rect', attrs: { x: '6.5', y: '10.5', width: '3', height: '3', rx: '0.6' } },
    { tag: 'rect', attrs: { x: '10.5', y: '10.5', width: '3', height: '3', rx: '0.6' } }
  ],
  donut: [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '5.5' } },
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '2.5' } }
  ],
  cpu: [
    { tag: 'rect', attrs: { x: '4.5', y: '4.5', width: '7', height: '7', rx: '1.2' } },
    { tag: 'path', attrs: { d: 'M6.5 2v2.5M9.5 2v2.5M6.5 11.5V14M9.5 11.5V14M2 6.5h2.5M2 9.5h2.5M11.5 6.5H14M11.5 9.5H14' } }
  ],
  folder: [
    { tag: 'path', attrs: { d: 'M2.5 4.5a1.2 1.2 0 0 1 1.2-1.2h3l1.3 1.5h4.3a1.2 1.2 0 0 1 1.2 1.2v5.8a1.2 1.2 0 0 1-1.2 1.2H3.7a1.2 1.2 0 0 1-1.2-1.2Z' } }
  ],
  book: [
    { tag: 'path', attrs: { d: 'M3 3.2h4.2a1.8 1.8 0 0 1 1.8 1.8v8a1.4 1.4 0 0 0-1.4-1.4H3Z' } },
    { tag: 'path', attrs: { d: 'M13 3.2H8.8A1.8 1.8 0 0 0 7 5v8a1.4 1.4 0 0 1 1.4-1.4H13Z' } }
  ],
  wrench: [
    { tag: 'path', attrs: { d: 'M10.2 3.2a3.2 3.2 0 0 0-3.8 4.4l-3.4 3.4a1.2 1.2 0 1 0 1.7 1.7l3.4-3.4a3.2 3.2 0 0 0 4.4-3.8l-1.8 1.8-1.5-1.5 1.8-1.8Z' } }
  ],
  terminal: [
    { tag: 'rect', attrs: { x: '2.2', y: '3', width: '11.6', height: '10', rx: '1.6' } },
    { tag: 'polyline', attrs: { points: '4.8 6.5 7 8.4 4.8 10.3' } },
    { tag: 'line', attrs: { x1: '8.4', y1: '10.3', x2: '11.2', y2: '10.3' } }
  ],
  layers: [
    { tag: 'polygon', attrs: { points: '8 2.5 13.5 5.5 8 8.5 2.5 5.5 8 2.5' } },
    { tag: 'polyline', attrs: { points: '2.5 8.5 8 11.5 13.5 8.5' } },
    { tag: 'polyline', attrs: { points: '2.5 11.2 8 14 13.5 11.2' } }
  ]
};

function hashItemAccentColor(seed: string): string {
  const s = String(seed || '');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const hue = Math.abs(h) % 360;
  return `hsl(${hue} 62% 50%)`;
}

function parseUtcDayOfWeek(dateKey: string): number {
  if (!isValidDateKey(dateKey)) return 0;
  const [y, m, d] = dateKey.split('-').map((x) => Number.parseInt(x, 10));
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

function formatCompactMonth(dateKey: string): string {
  if (!isValidDateKey(dateKey)) return '';
  const m = Number.parseInt(dateKey.slice(5, 7), 10);
  return Number.isFinite(m) ? `${m}月` : '';
}

function getOwnerDoc(node: Node): Document {
  return (node && node.ownerDocument) || document;
}

function clearElement(el: HTMLElement): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

function createEl<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const el = doc.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

function createSvgNode(doc: Document, tag: string): Element {
  return typeof doc.createElementNS === 'function'
    ? doc.createElementNS(SVG_NS, tag)
    : doc.createElement(tag);
}

function createIconSpan(doc: Document, name: IconName): HTMLSpanElement {
  const wrap = createEl(doc, 'span', 'tg-ov-icon');
  wrap.setAttribute('aria-hidden', 'true');
  const svg = createSvgNode(doc, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');

  for (const shape of ICON_SHAPES[name] || []) {
    const child = createSvgNode(doc, shape.tag);
    for (const [k, v] of Object.entries(shape.attrs)) {
      child.setAttribute(k, v);
    }
    svg.appendChild(child);
  }
  wrap.appendChild(svg);
  return wrap;
}

function toSafeNum(val: unknown, fallback = 0): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function fmtPct(val: unknown): string {
  return typeof val === 'number' && Number.isFinite(val) ? `${val.toFixed(1)}%` : '--';
}

function sanitizeRange(raw: unknown): InsightsRange {
  if (raw === 'cycle' || raw === 'prev_cycle' || raw === '1d' || raw === '7d' || raw === '30d') {
    return raw;
  }
  return 'cycle';
}

function isValidDateKey(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!DATE_KEY_REGEX.test(trimmed)) return false;
  const [y, m, d] = trimmed.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

function calcInclusiveDateSpanDays(startKey: string, endKey: string): number {
  const [sy, sm, sd] = startKey.split('-').map(Number);
  const [ey, em, ed] = endKey.split('-').map(Number);
  const startUtc = Date.UTC(sy, sm - 1, sd);
  const endUtc = Date.UTC(ey, em - 1, ed);
  return Math.floor((endUtc - startUtc) / 86_400_000) + 1;
}

function truncateByCodePoints(text: string, maxChars: number): string {
  if (!text || maxChars <= 0) return '';
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, maxChars).join('')}...`;
}

function allocateDonutArcLengths(
  tokensList: number[],
  circumference: number,
  minVisibleLen: number
): number[] {
  const lengths = tokensList.map(() => 0);
  if (!Number.isFinite(circumference) || circumference <= 0) return lengths;
  const safeTokens = tokensList.map((t) => Math.max(0, toSafeNum(t, 0)));
  const positiveIndices: number[] = [];
  let total = 0;
  for (let i = 0; i < safeTokens.length; i++) {
    if (safeTokens[i] > 0) {
      positiveIndices.push(i);
      total += safeTokens[i];
    }
  }
  if (positiveIndices.length === 0 || total <= 0) return lengths;

  for (const idx of positiveIndices) {
    lengths[idx] = (safeTokens[idx] / total) * circumference;
  }

  if (minVisibleLen > 0 && circumference >= positiveIndices.length * minVisibleLen) {
    let deficit = 0;
    let excessTotal = 0;
    const largeIndices: number[] = [];
    for (const idx of positiveIndices) {
      if (lengths[idx] < minVisibleLen) {
        deficit += minVisibleLen - lengths[idx];
        lengths[idx] = minVisibleLen;
      } else if (lengths[idx] > minVisibleLen) {
        excessTotal += lengths[idx] - minVisibleLen;
        largeIndices.push(idx);
      }
    }
    if (deficit > 0 && excessTotal > 0) {
      for (const idx of largeIndices) {
        const excess = lengths[idx] - minVisibleLen;
        lengths[idx] = Math.max(minVisibleLen, lengths[idx] - deficit * (excess / excessTotal));
      }
    }
  }

  let sumPrev = 0;
  const lastIdx = positiveIndices[positiveIndices.length - 1];
  for (let k = 0; k < positiveIndices.length - 1; k++) {
    sumPrev += lengths[positiveIndices[k]];
  }
  lengths[lastIdx] = Math.max(0, circumference - sumPrev);
  return lengths;
}

function computeHeatmapLevels(
  cells: HeatmapDayCell[],
  metric: HeatmapMetric
): Array<0 | 1 | 2 | 3 | 4> {
  const levels: Array<0 | 1 | 2 | 3 | 4> = new Array(cells.length).fill(0);
  const rawVals = cells.map((cell) => {
    if (metric === 'sessions') return Math.max(0, toSafeNum(cell.sessionsCount, 0));
    const tok = Math.max(0, toSafeNum(cell.totalTokens, 0));
    return tok > 0 ? tok : Math.max(0, toSafeNum(cell.calls, 0));
  });
  const nonZero = rawVals.filter((v) => v > 0).sort((a, b) => a - b);
  if (nonZero.length === 0) {
    return levels;
  }

  const quantile = (sorted: number[], p: number): number => {
    if (sorted.length === 1) return sorted[0];
    const idx = (sorted.length - 1) * p;
    const lo = Math.floor(idx);
    const hi = Math.ceil(idx);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
  };

  const minVal = nonZero[0];
  const maxVal = nonZero[nonZero.length - 1];
  const q25 = quantile(nonZero, 0.25);
  const q50 = quantile(nonZero, 0.5);
  const q75 = quantile(nonZero, 0.75);

  for (let i = 0; i < cells.length; i++) {
    const val = rawVals[i];
    let level: 0 | 1 | 2 | 3 | 4 = 0;
    if (val > 0) {
      if (minVal === maxVal) level = 4;
      else if (val >= maxVal && q75 >= maxVal) level = 4;
      else if (val <= q25) level = 1;
      else if (val <= q50) level = 2;
      else if (val <= q75) level = 3;
      else level = 4;
    }
    levels[i] = level;
  }
  return levels;
}

function formatUsdCompact(raw: unknown): string {
  const n = Math.max(0, toSafeNum(raw, 0));
  if (n === 0) return '$0';
  if (n < 1) return `$${n.toFixed(2)}`;
  if (n < 100) return `$${n.toFixed(1)}`;
  return `$${Math.round(n)}`;
}

function formatUsd(raw: unknown): string {
  const n = Math.max(0, toSafeNum(raw, 0));
  if (n === 0) return '$0.00';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  if (n < 1) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}

function formatDuration(rawMs: unknown): string {
  if (rawMs === null || rawMs === undefined) return '--';
  const ms = Number(rawMs);
  if (!Number.isFinite(ms) || ms < 0) return '--';
  if (ms === 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const totalSec = Math.round(sec);
  const min = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (min < 60) return `${min}m ${remSec}s`;
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return `${hr}h ${remMin}m`;
}

function formatShortTime(tsMs: unknown): string {
  const ms = Number(tsMs);
  if (!Number.isFinite(ms) || ms <= 0) return '--';
  try {
    const d = new Date(ms);
    const pad = (x: number) => String(x).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return '--';
  }
}

function formatDateTimeShort(tsMs: unknown): string {
  const ms = Number(tsMs);
  if (!Number.isFinite(ms) || ms <= 0) return '--';
  try {
    const d = new Date(ms);
    const pad = (x: number) => String(x).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch {
    return '--';
  }
}

function formatShortDateLabel(dateKey: string): string {
  if (!dateKey || dateKey.length < 10) return dateKey || '';
  return dateKey.slice(5);
}

function toneClass(tone: ContextCategoryTone | undefined): string {
  return `tg-ov-tone-${tone || 'slate'}`;
}

function getDropLabel(cause: CacheDropCause | null | undefined): string {
  if (!cause) return '';
  return CACHE_DROP_LABELS[cause] || cause;
}

function formatDayDetail(
  day: {
    date: string;
    totalTokens: number;
    estimatedCostUsd: number;
    sessionsCount: number;
    calls: number;
    cacheReadTokens?: number;
    unexpectedDrops?: number;
  },
  metric: HeatmapMetric = 'tokens'
): string {
  const parts =
    metric === 'sessions'
      ? [
          day.date,
          `${formatExactInt(day.sessionsCount)} 会话`,
          `${formatExactInt(day.calls)} 次调用`,
          `计费 ${formatTokens(day.totalTokens)}`
        ]
      : [
          day.date,
          `计费 ${formatTokens(day.totalTokens)}`,
          `${formatExactInt(day.sessionsCount)} 会话`,
          `${formatExactInt(day.calls)} 次调用`
        ];
  if (typeof day.cacheReadTokens === 'number') {
    parts.push(`缓存命中 ${formatTokens(day.cacheReadTokens)}`);
  }
  parts.push(`费用 ${formatUsd(day.estimatedCostUsd)}`);
  if (typeof day.unexpectedDrops === 'number' && day.unexpectedDrops > 0) {
    parts.push(`掉缓存 ${day.unexpectedDrops} 次`);
  }
  return parts.join(' · ');
}

function buildEmptyOverview(range: InsightsRange, sort: InsightsSort): InsightsOverviewResponse {
  return {
    schemaVersion: 1,
    updatedAt: 0,
    range,
    selectedDate: '',
    startDate: '',
    endDate: '',
    coverage: 'all',
    pick: null,
    selectedWorkspace: '',
    query: '',
    sort,
    kpi: {
      sessionsCount: 0,
      turnsCount: 0,
      stepsCount: 0,
      totalInputTokens: 0,
      uncachedInputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      answerTokens: 0,
      totalTokens: 0,
      cacheHitRatePct: null,
      estimatedCostUsd: 0,
      unexpectedDrops: 0,
      unexpectedWasteUsd: 0,
      activeDurationMs: 0
    },
    dailySeries: [],
    heatmapDays: [],
    topSkills: [],
    topTools: [],
    topCommands: [],
    models: [],
    composition: [],
    workspaces: [],
    sessions: [],
    totalSessions: 0,
    page: 1,
    pageSize: DEFAULT_PAGE_SIZE
  };
}

export function mountInsightsOverview(
  container: HTMLElement,
  options: InsightsOverviewViewOptions
): InsightsOverviewViewHandle {
  const doc = getOwnerDoc(container);
  let disposed = false;

  let defaultRange: InsightsRange = sanitizeRange(options.defaultRange);
  let currentRange: InsightsRange = defaultRange;
  let selectedDate = '';
  let startDate = '';
  let endDate = '';
  let customDateOpen = false;
  let coverage: InsightsCoverage = 'all';
  let pick: OverviewPickFilter | null = null;
  let heatmapMetric: HeatmapMetric = 'tokens';
  let selectedWorkspace = '';
  let query = '';
  let sort: InsightsSort = 'recent';
  let page = 1;
  const pageSize = DEFAULT_PAGE_SIZE;

  let requestSeq = 0;
  let isLoading = false;
  let isRefreshing = false;
  let lastError = '';
  let overviewData: InsightsOverviewResponse | null = null;
  let lastRenderedDigest = '';
  let hasRenderedErrorBanner = false;
  let searchTimer: ReturnType<typeof setTimeout> | null = null;

  function buildCurrentRequestParams(): Record<string, unknown> {
    return {
      range: currentRange,
      date: selectedDate || undefined,
      startDate: !selectedDate && startDate ? startDate : undefined,
      endDate: !selectedDate && endDate ? endDate : undefined,
      coverage,
      pick: pick ? { field: pick.field, value: pick.value } : undefined,
      workspace: selectedWorkspace || undefined,
      query: query || undefined,
      sort,
      page,
      pageSize
    };
  }

  function buildSnapshotKey(params: Record<string, unknown>): string {
    return JSON.stringify([
      params.range || 'cycle',
      params.date || '',
      params.startDate || '',
      params.endDate || '',
      params.coverage || 'all',
      params.pick && typeof params.pick === 'object'
        ? `${(params.pick as OverviewPickFilter).field}:${(params.pick as OverviewPickFilter).value}`
        : '',
      params.workspace || '',
      params.query || '',
      params.sort || 'recent',
      Number(params.page) || 1,
      Number(params.pageSize) || DEFAULT_PAGE_SIZE
    ]);
  }

  function computeOverviewRenderDigest(data: InsightsOverviewResponse | null): string {
    if (!data) return '';
    try {
      const normalizedCycle = data.quotaCycle
        ? {
            ...data.quotaCycle,
            endMs: data.quotaCycle.mode === 'cycle' && typeof data.quotaCycle.endMs === 'number'
              ? Math.floor(data.quotaCycle.endMs / 60000)
              : data.quotaCycle.endMs
          }
        : null;
      return JSON.stringify({
        updatedAt: data.updatedAt,
        range: data.range,
        selectedDate: data.selectedDate,
        startDate: data.startDate,
        endDate: data.endDate,
        coverage: data.coverage,
        pick: data.pick,
        selectedWorkspace: data.selectedWorkspace,
        query: data.query,
        sort: data.sort,
        page: data.page,
        pageSize: data.pageSize,
        totalSessions: data.totalSessions,
        quotaCycle: normalizedCycle,
        kpi: data.kpi,
        dailySeries: data.dailySeries,
        heatmapDays: data.heatmapDays,
        topSkills: data.topSkills,
        topTools: data.topTools,
        topCommands: data.topCommands,
        models: data.models,
        composition: data.composition,
        workspaces: data.workspaces,
        sessions: data.sessions,
        backfill: data.backfill,
        pricingSummary: data.pricingSummary
      });
    } catch {
      return '';
    }
  }

  clearElement(container);

  const root = createEl(doc, 'div', 'tg-ov-root');
  root.setAttribute('data-tg-overview', 'root');
  container.appendChild(root);

  // 极简单行页头（对齐 dsh-context .lc-ov-pagehead，筛选器下沉至会话区）
  const toolbar = createEl(doc, 'section', 'tg-ov-toolbar tg-ov-pagehead');
  toolbar.setAttribute('aria-label', '上下文洞察页头控制栏');

  const toolbarTop = createEl(doc, 'div', 'tg-ov-toolbar-top');
  const titleWrap = createEl(doc, 'div', 'tg-ov-title-wrap');
  const titleEl = createEl(doc, 'h2', 'tg-ov-title', '上下文洞察');
  const statusEl = createEl(doc, 'span', 'tg-ov-updated', '正在准备统计…');
  titleWrap.appendChild(titleEl);
  titleWrap.appendChild(statusEl);

  const selectedDateChip = createEl(doc, 'div', 'tg-ov-date-chip');
  selectedDateChip.setAttribute('data-role', 'selected-date-chip');
  selectedDateChip.hidden = true;
  const selectedDateLabel = createEl(doc, 'span', 'tg-ov-date-chip-text');
  const clearDateBtn = createEl(doc, 'button', 'tg-ov-chip-clear') as HTMLButtonElement;
  clearDateBtn.type = 'button';
  clearDateBtn.setAttribute('data-action', 'clear-date');
  clearDateBtn.setAttribute('aria-label', '清除单日筛选');
  clearDateBtn.title = '清除单日筛选';
  clearDateBtn.appendChild(createIconSpan(doc, 'close'));
  selectedDateChip.appendChild(selectedDateLabel);
  selectedDateChip.appendChild(clearDateBtn);
  titleWrap.appendChild(selectedDateChip);

  const actionsWrap = createEl(doc, 'div', 'tg-ov-toolbar-actions');
  const rangeSeg = createEl(doc, 'div', 'tg-ov-seg');
  rangeSeg.setAttribute('role', 'group');
  rangeSeg.setAttribute('aria-label', '统计时间范围');
  const rangeBtnMap = new Map<InsightsRange, HTMLButtonElement>();

  // 自定义起止日期浮层开关与输入框（右侧锚定浮层，不推挤主布局）
  const customDateAnchor = createEl(doc, 'div', 'tg-ov-date-anchor');
  const customDateToggleBtn = createEl(doc, 'button', 'tg-ov-btn tg-ov-btn-sm tg-ov-btn-ghost tg-ov-dp-trigger') as HTMLButtonElement;
  customDateToggleBtn.type = 'button';
  customDateToggleBtn.setAttribute('data-action', 'toggle-custom-date');
  customDateToggleBtn.setAttribute('aria-expanded', 'false');
  customDateToggleBtn.setAttribute('aria-pressed', 'false');
  customDateToggleBtn.appendChild(createIconSpan(doc, 'calendar'));
  const customDateToggleText = createEl(doc, 'span', undefined, '自定义日期');
  customDateToggleBtn.appendChild(customDateToggleText);

  const customDateBar = createEl(doc, 'div', 'tg-ov-custom-date-bar');
  customDateBar.setAttribute('data-role', 'custom-date-bar');
  customDateBar.hidden = true;

  const customDateFields = createEl(doc, 'div', 'tg-ov-custom-date-fields');
  customDateFields.appendChild(createEl(doc, 'span', 'tg-ov-custom-date-label', '起止日期'));

  const startDateInput = createEl(doc, 'input', 'tg-ov-input tg-ov-date-input') as HTMLInputElement;
  startDateInput.type = 'date';
  startDateInput.setAttribute('data-role', 'custom-start-date');
  startDateInput.setAttribute('aria-label', '开始日期');

  const dateSepEl = createEl(doc, 'span', 'tg-ov-custom-date-sep', '至');

  const endDateInput = createEl(doc, 'input', 'tg-ov-input tg-ov-date-input') as HTMLInputElement;
  endDateInput.type = 'date';
  endDateInput.setAttribute('data-role', 'custom-end-date');
  endDateInput.setAttribute('aria-label', '结束日期');

  const applyCustomDateBtn = createEl(doc, 'button', 'tg-ov-btn tg-ov-btn-sm is-active', '应用') as HTMLButtonElement;
  applyCustomDateBtn.type = 'button';
  applyCustomDateBtn.setAttribute('data-action', 'apply-custom-date');

  const clearCustomDateBtn = createEl(doc, 'button', 'tg-ov-btn tg-ov-btn-sm tg-ov-btn-ghost', '清除') as HTMLButtonElement;
  clearCustomDateBtn.type = 'button';
  clearCustomDateBtn.setAttribute('data-action', 'clear-custom-date');

  const customDateHint = createEl(doc, 'span', 'tg-ov-custom-date-hint', DEFAULT_CUSTOM_DATE_HINT);
  customDateHint.setAttribute('data-role', 'custom-date-hint');

  function setCustomDateHint(msg: string, isErr = false): void {
    customDateHint.textContent = msg;
    customDateHint.classList.toggle('is-error', isErr);
  }

  function applyCustomDateRange(): void {
    if (disposed) return;
    const rawStart = String(startDateInput.value || '').trim();
    const rawEnd = String(endDateInput.value || '').trim();
    if (!isValidDateKey(rawStart) || !isValidDateKey(rawEnd)) {
      setCustomDateHint('请填写有效的开始与结束日期（YYYY-MM-DD）', true);
      return;
    }
    if (rawStart > rawEnd) {
      setCustomDateHint('开始日期不能晚于结束日期', true);
      return;
    }
    if (calcInclusiveDateSpanDays(rawStart, rawEnd) > MAX_CUSTOM_DATE_DAYS) {
      setCustomDateHint('自定义日期范围最多支持 400 天（闭区间），请缩小起止跨度', true);
      return;
    }
    startDate = rawStart;
    endDate = rawEnd;
    selectedDate = '';
    setCustomDateHint(DEFAULT_CUSTOM_DATE_HINT, false);
    page = 1;
    syncToolbarControls();
    void fetchOverview({ forceRefresh: false });
  }

  function clearCustomDateRange(shouldClose = true): void {
    if (disposed) return;
    const hadCustom = Boolean(startDate || endDate);
    startDate = '';
    endDate = '';
    startDateInput.value = '';
    endDateInput.value = '';
    setCustomDateHint(DEFAULT_CUSTOM_DATE_HINT, false);
    if (shouldClose) customDateOpen = false;
    syncToolbarControls();
    if (hadCustom) {
      page = 1;
      void fetchOverview({ forceRefresh: false });
    }
  }

  customDateToggleBtn.addEventListener('click', () => {
    if (disposed) return;
    customDateOpen = !customDateOpen;
    if (customDateOpen) {
      if (!startDateInput.value && startDate) startDateInput.value = startDate;
      if (!endDateInput.value && endDate) endDateInput.value = endDate;
      setCustomDateHint(DEFAULT_CUSTOM_DATE_HINT, false);
    }
    syncToolbarControls();
  });

  applyCustomDateBtn.addEventListener('click', applyCustomDateRange);
  clearCustomDateBtn.addEventListener('click', () => clearCustomDateRange(true));

  for (const inputEl of [startDateInput, endDateInput]) {
    inputEl.addEventListener('input', () => {
      if (customDateHint.classList.contains('is-error')) {
        setCustomDateHint(DEFAULT_CUSTOM_DATE_HINT, false);
      }
    });
    inputEl.addEventListener('keydown', (ev: KeyboardEvent) => {
      if (disposed || ev.key !== 'Enter') return;
      ev.preventDefault();
      applyCustomDateRange();
    });
  }

  customDateFields.appendChild(startDateInput);
  customDateFields.appendChild(dateSepEl);
  customDateFields.appendChild(endDateInput);
  customDateFields.appendChild(applyCustomDateBtn);
  customDateFields.appendChild(clearCustomDateBtn);
  customDateBar.appendChild(customDateFields);
  customDateBar.appendChild(customDateHint);

  for (const item of RANGE_OPTIONS) {
    const btn = createEl(doc, 'button', 'tg-ov-seg-btn', item.label) as HTMLButtonElement;
    btn.type = 'button';
    btn.setAttribute('data-range', item.value);
    btn.addEventListener('click', () => {
      if (disposed) return;
      const hadCustom = Boolean(startDate || endDate);
      const hadSingleDate = Boolean(selectedDate);
      if (currentRange === item.value && !hadCustom && !hadSingleDate) {
        if (customDateOpen) {
          customDateOpen = false;
          setCustomDateHint(DEFAULT_CUSTOM_DATE_HINT, false);
          syncToolbarControls();
        }
        return;
      }
      currentRange = item.value;
      selectedDate = '';
      startDate = '';
      endDate = '';
      startDateInput.value = '';
      endDateInput.value = '';
      customDateOpen = false;
      setCustomDateHint(DEFAULT_CUSTOM_DATE_HINT, false);
      page = 1;
      syncToolbarControls();
      void fetchOverview({ forceRefresh: false });
    });
    rangeBtnMap.set(item.value, btn);
    rangeSeg.appendChild(btn);
  }

  const forceRefreshBtn = createEl(doc, 'button', 'tg-ov-btn tg-ov-btn-sm') as HTMLButtonElement;
  forceRefreshBtn.type = 'button';
  forceRefreshBtn.setAttribute('data-action', 'force-refresh');
  forceRefreshBtn.appendChild(createIconSpan(doc, 'refresh'));
  forceRefreshBtn.appendChild(createEl(doc, 'span', undefined, '强制刷新'));
  forceRefreshBtn.addEventListener('click', () => {
    if (disposed) return;
    void fetchOverview({ forceRefresh: true });
  });

  const openSettingsBtn = createEl(doc, 'button', 'tg-ov-btn tg-ov-btn-sm tg-ov-btn-ghost') as HTMLButtonElement;
  openSettingsBtn.type = 'button';
  openSettingsBtn.setAttribute('data-action', 'open-settings');
  openSettingsBtn.appendChild(createIconSpan(doc, 'settings'));
  openSettingsBtn.appendChild(createEl(doc, 'span', undefined, '偏好设置'));
  openSettingsBtn.addEventListener('click', () => {
    if (disposed) return;
    options.onOpenSettings?.();
  });

  customDateAnchor.appendChild(customDateToggleBtn);
  customDateAnchor.appendChild(customDateBar);

  actionsWrap.appendChild(openSettingsBtn);
  actionsWrap.appendChild(forceRefreshBtn);
  actionsWrap.appendChild(rangeSeg);
  actionsWrap.appendChild(customDateAnchor);

  toolbarTop.appendChild(titleWrap);
  toolbarTop.appendChild(actionsWrap);

  const toolbarFilters = createEl(doc, 'div', 'tg-ov-toolbar-filters');

  const wsSelect = createEl(doc, 'select', 'tg-ov-select') as HTMLSelectElement;
  wsSelect.setAttribute('data-role', 'workspace-select');
  wsSelect.setAttribute('aria-label', '工作区筛选');
  wsSelect.addEventListener('change', () => {
    if (disposed) return;
    selectedWorkspace = String(wsSelect.value || '');
    page = 1;
    void fetchOverview({ forceRefresh: false });
  });

  const searchWrap = createEl(doc, 'div', 'tg-ov-search-wrap');
  searchWrap.appendChild(createIconSpan(doc, 'search'));
  const searchInput = createEl(doc, 'input', 'tg-ov-input') as HTMLInputElement;
  searchInput.type = 'search';
  searchInput.setAttribute('data-role', 'search-input');
  searchInput.setAttribute('aria-label', '搜索会话、技能、工具或命令');
  searchInput.placeholder = '搜索标题、工作区、模型、技能、工具、命令…';

  const clearQueryBtn = createEl(doc, 'button', 'tg-ov-search-clear') as HTMLButtonElement;
  clearQueryBtn.type = 'button';
  clearQueryBtn.setAttribute('data-action', 'clear-query');
  clearQueryBtn.setAttribute('aria-label', '清空搜索词');
  clearQueryBtn.hidden = true;
  clearQueryBtn.appendChild(createIconSpan(doc, 'close'));

  searchInput.addEventListener('input', () => {
    if (disposed) return;
    clearQueryBtn.hidden = !String(searchInput.value || '').trim();
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    searchTimer = setTimeout(() => {
      searchTimer = null;
      if (disposed) return;
      const nextQuery = String(searchInput.value || '').trim();
      if (nextQuery === query) return;
      query = nextQuery;
      page = 1;
      void fetchOverview({ forceRefresh: false });
    }, 250);
  });

  searchInput.addEventListener('keydown', (ev: KeyboardEvent) => {
    if (disposed || ev.key !== 'Enter') return;
    ev.preventDefault();
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    query = String(searchInput.value || '').trim();
    page = 1;
    syncToolbarControls();
    void fetchOverview({ forceRefresh: false });
  });

  clearQueryBtn.addEventListener('click', () => {
    if (disposed) return;
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    query = '';
    searchInput.value = '';
    page = 1;
    syncToolbarControls();
    void fetchOverview({ forceRefresh: false });
  });

  searchWrap.appendChild(searchInput);
  searchWrap.appendChild(clearQueryBtn);

  const sortSelect = createEl(doc, 'select', 'tg-ov-select tg-ov-sort-select') as HTMLSelectElement;
  sortSelect.setAttribute('data-role', 'sort-select');
  sortSelect.setAttribute('aria-label', '会话排序');
  for (const s of SORT_OPTIONS) {
    const opt = createEl(doc, 'option', undefined, s.label) as HTMLOptionElement;
    opt.value = s.value;
    sortSelect.appendChild(opt);
  }
  sortSelect.value = sort;
  sortSelect.addEventListener('change', () => {
    if (disposed) return;
    const val = String(sortSelect.value || 'recent') as InsightsSort;
    sort = SORT_OPTIONS.some((x) => x.value === val) ? val : 'recent';
    page = 1;
    void fetchOverview({ forceRefresh: false });
  });

  // 会话覆盖范围切换胶囊（全部 / 活跃 / 已归档）
  const coverageSeg = createEl(doc, 'div', 'tg-ov-seg tg-ov-coverage-seg');
  coverageSeg.setAttribute('role', 'group');
  coverageSeg.setAttribute('data-role', 'coverage-seg');
  coverageSeg.setAttribute('aria-label', '会话归档覆盖范围');
  const coverageBtnMap = new Map<InsightsCoverage, HTMLButtonElement>();
  for (const item of COVERAGE_OPTIONS) {
    const btn = createEl(doc, 'button', 'tg-ov-seg-btn', item.label) as HTMLButtonElement;
    btn.type = 'button';
    btn.setAttribute('data-coverage', item.value);
    btn.title = item.title;
    btn.addEventListener('click', () => {
      if (disposed || coverage === item.value) return;
      coverage = item.value;
      page = 1;
      syncToolbarControls();
      void fetchOverview({ forceRefresh: false });
    });
    coverageBtnMap.set(item.value, btn);
    coverageSeg.appendChild(btn);
  }

  // 生效的精确筛选 pick 与自定义日期范围胶囊栏
  const activeChipsBar = createEl(doc, 'div', 'tg-ov-active-chips');
  activeChipsBar.setAttribute('data-role', 'active-filters-bar');
  activeChipsBar.hidden = true;

  const customDateChip = createEl(doc, 'div', 'tg-ov-date-chip tg-ov-filter-chip');
  customDateChip.setAttribute('data-role', 'custom-date-chip');
  customDateChip.hidden = true;
  const customDateChipLabel = createEl(doc, 'span', 'tg-ov-date-chip-text');
  const clearCustomDateChipBtn = createEl(doc, 'button', 'tg-ov-chip-clear') as HTMLButtonElement;
  clearCustomDateChipBtn.type = 'button';
  clearCustomDateChipBtn.setAttribute('data-action', 'clear-custom-date-chip');
  clearCustomDateChipBtn.setAttribute('aria-label', '清除自定义日期范围');
  clearCustomDateChipBtn.title = '清除自定义日期范围';
  clearCustomDateChipBtn.appendChild(createIconSpan(doc, 'close'));
  clearCustomDateChipBtn.addEventListener('click', () => clearCustomDateRange(true));
  customDateChip.appendChild(customDateChipLabel);
  customDateChip.appendChild(clearCustomDateChipBtn);

  const pickChip = createEl(doc, 'div', 'tg-ov-pick-chip tg-ov-filter-chip');
  pickChip.setAttribute('data-role', 'pick-chip');
  pickChip.hidden = true;
  const pickChipLabel = createEl(doc, 'span', 'tg-ov-pick-chip-text');
  pickChipLabel.setAttribute('data-role', 'pick-chip-text');
  const clearPickBtn = createEl(doc, 'button', 'tg-ov-chip-clear') as HTMLButtonElement;
  clearPickBtn.type = 'button';
  clearPickBtn.setAttribute('data-action', 'clear-pick');
  clearPickBtn.setAttribute('aria-label', '清除精确筛选');
  clearPickBtn.title = '清除精确筛选';
  clearPickBtn.appendChild(createIconSpan(doc, 'close'));
  clearPickBtn.addEventListener('click', () => {
    if (disposed || !pick) return;
    pick = null;
    page = 1;
    syncToolbarControls();
    void fetchOverview({ forceRefresh: false });
  });
  pickChip.appendChild(pickChipLabel);
  pickChip.appendChild(clearPickBtn);

  const cycleChip = createEl(doc, 'div', 'tg-ov-date-chip tg-ov-cycle-chip');
  cycleChip.setAttribute('data-role', 'quota-cycle-chip');
  cycleChip.hidden = true;
  const cycleChipLabel = createEl(doc, 'span', 'tg-ov-date-chip-text');
  cycleChip.appendChild(cycleChipLabel);

  activeChipsBar.appendChild(cycleChip);
  activeChipsBar.appendChild(customDateChip);
  activeChipsBar.appendChild(pickChip);

  clearDateBtn.addEventListener('click', () => {
    if (disposed || !selectedDate) return;
    selectedDate = '';
    page = 1;
    syncToolbarControls();
    void fetchOverview({ forceRefresh: false });
  });

  toolbarFilters.appendChild(wsSelect);
  toolbarFilters.appendChild(searchWrap);
  toolbarFilters.appendChild(coverageSeg);
  toolbarFilters.appendChild(sortSelect);

  toolbar.appendChild(toolbarTop);
  toolbar.appendChild(activeChipsBar);
  root.appendChild(toolbar);

  const bodyWrap = createEl(doc, 'div', 'tg-ov-body');
  root.appendChild(bodyWrap);

  // 持久会话列表容器（无外层厚框包裹，筛选控件持久挂载确保输入不丢焦点）
  const sessionsShell = createEl(doc, 'section', 'tg-ov-sessions-section');
  sessionsShell.setAttribute('aria-label', '会话卡片列表');

  const sessionsHead = createEl(doc, 'div', 'tg-ov-list-head');
  const sessionsTitleWrap = createEl(doc, 'div', 'tg-ov-list-title-wrap');
  const sessionsHeading = createEl(doc, 'h3', 'tg-ov-list-title');
  sessionsHeading.appendChild(createIconSpan(doc, 'layers'));
  sessionsHeading.appendChild(createEl(doc, 'span', undefined, '会话列表'));
  const sessionsCountPill = createEl(doc, 'span', 'tg-ov-pill-count', '共 0 个会话');
  sessionsTitleWrap.appendChild(sessionsHeading);
  sessionsTitleWrap.appendChild(sessionsCountPill);
  sessionsHead.appendChild(sessionsTitleWrap);
  sessionsHead.appendChild(toolbarFilters);

  const sessionsBodyWrap = createEl(doc, 'div', 'tg-ov-sessions-body');
  sessionsShell.appendChild(sessionsHead);
  sessionsShell.appendChild(sessionsBodyWrap);
  root.appendChild(sessionsShell);

  function resolvePickValueLabel(currentPick: OverviewPickFilter): string {
    if (currentPick.field === 'category') {
      const fromData = overviewData?.composition?.find((s) => s.key === currentPick.value)?.label;
      return fromData || CATEGORY_LABELS[currentPick.value as ContextCategoryKey] || currentPick.value;
    }
    if (currentPick.field === 'model') {
      const fromData = overviewData?.models?.find((m) => m.model === currentPick.value)?.label;
      return fromData || currentPick.value;
    }
    return currentPick.value;
  }

  function isPickActive(field: OverviewPickField, value: string): boolean {
    if (!pick || pick.field !== field) return false;
    return pick.value === value || pick.value.toLowerCase() === value.toLowerCase();
  }

  function syncToolbarControls(): void {
    const hasCustomRange = Boolean(startDate && endDate);

    for (const [key, btn] of rangeBtnMap.entries()) {
      const active = !hasCustomRange && !selectedDate && key === currentRange;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }

    customDateToggleBtn.classList.toggle('is-active', customDateOpen || hasCustomRange);
    customDateToggleBtn.setAttribute('aria-expanded', String(customDateOpen));
    customDateToggleBtn.setAttribute('aria-pressed', String(hasCustomRange));
    customDateToggleText.textContent = hasCustomRange ? `${startDate} -> ${endDate}` : '自定义日期';
    customDateBar.hidden = !customDateOpen;

    for (const [covKey, btn] of coverageBtnMap.entries()) {
      const active = covKey === coverage;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
    }

    if (selectedDate) {
      selectedDateLabel.textContent = `日期：${selectedDate}`;
      selectedDateChip.hidden = false;
    } else {
      selectedDateChip.hidden = true;
    }

    if (hasCustomRange) {
      customDateChipLabel.textContent = `日期范围：${startDate} 至 ${endDate}`;
      customDateChip.hidden = false;
    } else {
      customDateChip.hidden = true;
    }

    if (pick) {
      const fieldLabel = PICK_FIELD_LABELS[pick.field] || pick.field;
      const valueLabel = resolvePickValueLabel(pick);
      pickChipLabel.textContent = `精确筛选 · ${fieldLabel}: ${valueLabel}`;
      pickChip.setAttribute('data-pick-field', pick.field);
      pickChip.setAttribute('data-pick-value', pick.value);
      pickChip.title = `${fieldLabel}: ${pick.value}`;
      pickChip.hidden = false;
    } else {
      pickChip.removeAttribute('data-pick-field');
      pickChip.removeAttribute('data-pick-value');
      pickChip.hidden = true;
    }

    const qc = overviewData?.quotaCycle || null;
    const showCycleChip = !hasCustomRange && !selectedDate && (currentRange === 'cycle' || currentRange === 'prev_cycle') && Boolean(qc && qc.mode === currentRange);
    if (showCycleChip && qc) {
      if (qc.available && qc.startMs > 0) {
        const prefix = qc.mode === 'prev_cycle'
          ? (qc.inferred ? '推算上一周限额' : '上一周限额')
          : (qc.inferred ? '推算当前周限额' : '当前周限额');
        const endDisplayMs = qc.mode === 'prev_cycle'
          ? (qc.endMs > qc.startMs ? qc.endMs : qc.resetTimeMs)
          : (qc.resetTimeMs > qc.startMs ? qc.resetTimeMs : qc.endMs);
        const pctParts: string[] = [];
        if (typeof qc.usedPct === 'number' && Number.isFinite(qc.usedPct)) {
          pctParts.push(`已用 ${qc.usedPct.toFixed(1)}%`);
        }
        if (typeof qc.remainingPct === 'number' && Number.isFinite(qc.remainingPct)) {
          pctParts.push(`剩 ${qc.remainingPct.toFixed(1)}%`);
        }
        const suffix = pctParts.length > 0 ? ` · ${pctParts.join(' / ')}` : '';
        cycleChipLabel.textContent = `${prefix} · ${formatDateTimeShort(qc.startMs)} → ${formatDateTimeShort(endDisplayMs)}${suffix}`;
        cycleChip.classList.remove('is-warn');
      } else {
        cycleChipLabel.textContent = '暂未采到周限额周期，已自动回退展示近 7 天';
        cycleChip.classList.add('is-warn');
      }
      cycleChip.hidden = false;
    } else {
      cycleChip.hidden = true;
    }

    activeChipsBar.hidden = !showCycleChip && !hasCustomRange && !pick;

    if (wsSelect.value !== selectedWorkspace) {
      wsSelect.value = selectedWorkspace;
    }
    if (searchInput.value !== query && searchTimer === null) {
      searchInput.value = query;
    }
    clearQueryBtn.hidden = !String(searchInput.value || query).trim();
    sortSelect.value = sort;

    forceRefreshBtn.disabled = isLoading || isRefreshing;
    forceRefreshBtn.classList.toggle('is-spinning', isLoading || isRefreshing);
    const backfillRefreshBtn = bodyWrap.querySelector<HTMLButtonElement>('[data-action="refresh-backfill"]');
    if (backfillRefreshBtn) {
      backfillRefreshBtn.disabled = isLoading || isRefreshing;
    }

    if (isLoading && !overviewData) {
      statusEl.textContent = '正在扫描并聚合会话账本…';
    } else if (isRefreshing) {
      statusEl.textContent = '正在刷新洞察数据…';
    } else if (overviewData?.updatedAt) {
      statusEl.textContent = `账本更新于 ${formatShortTime(overviewData.updatedAt)}`;
    } else {
      statusEl.textContent = '就绪';
    }
  }

  function syncWorkspaceSelect(workspaces: WorkspaceGroupSummary[]): void {
    clearElement(wsSelect);
    const allOpt = createEl(
      doc,
      'option',
      undefined,
      workspaces.length > 0 ? `全部工作区 (${workspaces.length})` : '全部工作区'
    ) as HTMLOptionElement;
    allOpt.value = '';
    wsSelect.appendChild(allOpt);

    let matchedSelected = false;
    for (const ws of workspaces) {
      const val = ws.path || ws.name;
      if (!val) continue;
      if (val === selectedWorkspace || ws.name === selectedWorkspace) {
        matchedSelected = true;
        if (ws.name === selectedWorkspace && val !== selectedWorkspace) {
          selectedWorkspace = val;
        }
      }
      const opt = createEl(
        doc,
        'option',
        undefined,
        `${ws.name || val} (${formatExactInt(ws.sessionsCount)})`
      ) as HTMLOptionElement;
      opt.value = val;
      wsSelect.appendChild(opt);
    }

    if (selectedWorkspace && !matchedSelected) {
      const customOpt = createEl(doc, 'option', undefined, selectedWorkspace) as HTMLOptionElement;
      customOpt.value = selectedWorkspace;
      wsSelect.appendChild(customOpt);
    }
    wsSelect.value = selectedWorkspace;
  }

  function toggleDateFilter(dateKey: string): void {
    if (disposed || !dateKey) return;
    selectedDate = selectedDate === dateKey ? '' : dateKey;
    if (selectedDate && (startDate || endDate)) {
      startDate = '';
      endDate = '';
      startDateInput.value = '';
      endDateInput.value = '';
      customDateOpen = false;
      setCustomDateHint(DEFAULT_CUSTOM_DATE_HINT, false);
    }
    page = 1;
    syncToolbarControls();
    void fetchOverview({ forceRefresh: false });
  }

  function togglePickFilter(field: OverviewPickField, rawValue: string): void {
    if (disposed) return;
    const clean = String(rawValue || '').trim();
    if (!clean) return;
    if (isPickActive(field, clean)) {
      pick = null;
    } else {
      pick = { field, value: clean };
    }
    page = 1;
    syncToolbarControls();
    void fetchOverview({ forceRefresh: false });
  }

  function resetAllFilters(): void {
    if (disposed) return;
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    selectedDate = '';
    startDate = '';
    endDate = '';
    customDateOpen = false;
    startDateInput.value = '';
    endDateInput.value = '';
    setCustomDateHint(DEFAULT_CUSTOM_DATE_HINT, false);
    coverage = 'all';
    pick = null;
    selectedWorkspace = '';
    query = '';
    searchInput.value = '';
    page = 1;
    syncToolbarControls();
    void fetchOverview({ forceRefresh: false });
  }

  function renderBackfillBanner(backfill: OverviewBackfillProgress | undefined): HTMLElement | null {
    if (!backfill || backfill.ready) return null;
    const total = Math.max(0, Math.round(toSafeNum(backfill.totalFiles, 0)));
    const rawScanned = Math.max(0, Math.round(toSafeNum(backfill.scannedFiles, 0)));
    const scanned = total > 0 ? Math.min(rawScanned, total) : rawScanned;
    const rawPct = typeof backfill.percent === 'number' && Number.isFinite(backfill.percent)
      ? backfill.percent
      : (total > 0 ? (scanned / total) * 100 : 0);
    const pct = Math.min(100, Math.max(0, Math.round(rawPct)));

    const banner = createEl(doc, 'div', 'tg-ov-backfill-banner');
    banner.setAttribute('data-role', 'backfill-banner');
    banner.setAttribute('role', 'status');

    const info = createEl(doc, 'div', 'tg-ov-backfill-info');
    info.appendChild(
      createEl(
        doc,
        'span',
        'tg-ov-backfill-text',
        `已索引 ${formatExactInt(scanned)} / ${formatExactInt(total)} 个会话 (${pct}%)`
      )
    );
    const track = createEl(doc, 'div', 'tg-ov-backfill-track');
    track.setAttribute('role', 'progressbar');
    track.setAttribute('aria-valuemin', '0');
    track.setAttribute('aria-valuemax', '100');
    track.setAttribute('aria-valuenow', String(pct));
    const fill = createEl(doc, 'div', 'tg-ov-backfill-fill');
    fill.style.width = `${pct}%`;
    track.appendChild(fill);
    info.appendChild(track);

    const refreshBtn = createEl(doc, 'button', 'tg-ov-btn tg-ov-btn-sm', '刷新索引') as HTMLButtonElement;
    refreshBtn.type = 'button';
    refreshBtn.setAttribute('data-action', 'refresh-backfill');
    refreshBtn.disabled = isLoading || isRefreshing;
    refreshBtn.addEventListener('click', () => {
      if (disposed) return;
      void fetchOverview({ forceRefresh: true });
    });

    banner.appendChild(info);
    banner.appendChild(refreshBtn);
    return banner;
  }

  function makeCardHead(icon: IconName, titleText: string, rightNode?: HTMLElement | null): HTMLElement {
    const head = createEl(doc, 'div', 'tg-ov-card-head');
    const title = createEl(doc, 'h3', 'tg-ov-card-title');
    title.appendChild(createIconSpan(doc, icon));
    title.appendChild(createEl(doc, 'span', undefined, titleText));
    head.appendChild(title);
    if (rightNode) head.appendChild(rightNode);
    return head;
  }

  function renderKpiSection(
    kpi: InsightsOverviewKpi,
    pricingSummary?: OverviewPricingSummary
  ): HTMLElement {
    const panel = createEl(doc, 'section', 'tg-ov-card tg-ov-kpi-panel');
    panel.setAttribute('aria-label', '上下文洞察关键指标');

    const grid = createEl(doc, 'div', 'tg-ov-kpi-grid');

    const addKpiCard = (
      key: string,
      label: string,
      value: string,
      sub: string,
      tone?: 'warn' | 'danger' | 'ok' | 'accent',
      extraBadge?: HTMLElement | null,
      tooltip?: string
    ) => {
      const card = createEl(doc, 'div', 'tg-ov-kpi-card');
      card.setAttribute('data-kpi', key);
      if (tone) card.classList.add(`is-${tone}`);
      if (tooltip) card.title = tooltip;
      card.appendChild(createEl(doc, 'span', 'tg-ov-kpi-label', label));
      card.appendChild(createEl(doc, 'strong', 'tg-ov-kpi-value', value));
      card.appendChild(createEl(doc, 'span', 'tg-ov-kpi-sub', sub));
      if (extraBadge) card.appendChild(extraBadge);
      grid.appendChild(card);
    };

    addKpiCard(
      'sessions',
      '活跃会话',
      formatExactInt(kpi.sessionsCount),
      `${formatExactInt(kpi.turnsCount)} 轮 · ${formatExactInt(kpi.stepsCount)} 步`
    );

    addKpiCard(
      'tokens',
      '计费 Token',
      formatTokens(kpi.totalTokens),
      `未命中 ${formatTokensCompact(kpi.uncachedInputTokens)} · 缓存 ${formatTokensCompact(kpi.cacheReadTokens)}`,
      'accent',
      null,
      `未命中 ${formatTokens(kpi.uncachedInputTokens)} · 缓存 ${formatTokens(kpi.cacheReadTokens)} · 思考 ${formatTokens(kpi.thinkingTokens)} · 回答 ${formatTokens(kpi.answerTokens)}`
    );

    let costExtraBadge: HTMLElement | null = null;
    const unpricedTotal = toSafeNum(pricingSummary?.unpricedCalls, 0);
    if (unpricedTotal > 0) {
      costExtraBadge = createEl(
        doc,
        'span',
        'tg-ov-kpi-badge is-warn',
        `含 ${formatExactInt(unpricedTotal)} 次未定价调用`
      );
      costExtraBadge.setAttribute('data-role', 'unpriced-summary-badge');
      const unpricedModels = Array.isArray(pricingSummary?.unpricedModels)
        ? pricingSummary.unpricedModels.filter(Boolean)
        : [];
      costExtraBadge.title = unpricedModels.length > 0
        ? `以下模型暂无官方费率（未计入费用）：${unpricedModels.join('、')}`
        : '部分模型调用暂无官方费率，未计入估算费用';
    }

    addKpiCard(
      'cost',
      '估算成本',
      formatUsd(kpi.estimatedCostUsd),
      `输入 ${formatTokensCompact(kpi.totalInputTokens)} · 输出 ${formatTokensCompact(kpi.outputTokens)}`,
      undefined,
      costExtraBadge,
      `输入 ${formatTokens(kpi.totalInputTokens)} · 输出 ${formatTokens(kpi.outputTokens)}`
    );

    const hitText = fmtPct(kpi.cacheHitRatePct);
    const hasDrops = kpi.unexpectedDrops > 0;
    const cacheTone = hasDrops
      ? 'danger'
      : (typeof kpi.cacheHitRatePct === 'number' && Number.isFinite(kpi.cacheHitRatePct)
          ? (kpi.cacheHitRatePct < 70 ? 'warn' : 'ok')
          : undefined);
    addKpiCard(
      'cache',
      '缓存命中',
      hitText,
      hasDrops ? `掉缓存 ${formatExactInt(kpi.unexpectedDrops)} 次` : '缓存状态稳定',
      cacheTone
    );

    addKpiCard(
      'drops',
      '异常掉缓存',
      `${formatExactInt(kpi.unexpectedDrops)} 次`,
      hasDrops
        ? `浪费 ${formatUsd(kpi.unexpectedWasteUsd)}`
        : '零异常重建',
      hasDrops ? 'warn' : 'ok'
    );

    addKpiCard(
      'duration',
      '活跃时长',
      formatDuration(kpi.activeDurationMs),
      kpi.unexpectedWasteUsd > 0 && kpi.estimatedCostUsd > 0
        ? `异常占比 ${((kpi.unexpectedWasteUsd / kpi.estimatedCostUsd) * 100).toFixed(1)}%`
        : '模型累计耗时'
    );

    panel.appendChild(grid);
    return panel;
  }

  function renderDailySeriesCard(dailySeries: DailyLedgerBucket[]): HTMLElement {
    const card = createEl(doc, 'section', 'tg-ov-card tg-ov-daily-card');
    card.setAttribute('aria-label', '每日用量与费用柱状图');

    const activeQc = overviewData?.quotaCycle || null;
    const titleText = dailySeries.length === 1
      ? (activeQc?.available && !selectedDate && !startDate && !endDate
          ? (activeQc.mode === 'prev_cycle' ? '上一周期用量与费用' : '本周期用量与费用')
          : '单日用量与费用')
      : (!selectedDate && startDate && endDate
          ? `自定义区间用量与费用（${dailySeries.length} 天）`
          : (!selectedDate && activeQc?.available
              ? `${activeQc.mode === 'prev_cycle' ? '上一周期' : '本周期'}用量与费用（${dailySeries.length} 天）`
              : `近 ${dailySeries.length} 天用量与费用`));

    const legend = createEl(doc, 'div', 'tg-ov-chart-legend');
    const legToken = createEl(doc, 'span', 'tg-ov-legend-item');
    legToken.appendChild(createEl(doc, 'span', 'tg-ov-legend-dot is-token'));
    legToken.appendChild(createEl(doc, 'span', undefined, 'Token'));
    const legCost = createEl(doc, 'span', 'tg-ov-legend-item');
    legCost.appendChild(createEl(doc, 'span', 'tg-ov-legend-dot is-cost'));
    legCost.appendChild(createEl(doc, 'span', undefined, '费用'));
    legend.appendChild(legToken);
    legend.appendChild(legCost);
    card.appendChild(makeCardHead('chart', titleText, legend));

    const activeDay = selectedDate ? dailySeries.find((b) => b.date === selectedDate) : null;
    const detailBar = createEl(
      doc,
      'div',
      'tg-ov-chart-detail',
      activeDay ? `已选：${formatDayDetail(activeDay, 'tokens')}` : '悬停柱条查看明细，点击按日筛选'
    );
    detailBar.setAttribute('data-role', 'daily-detail-readout');

    if (dailySeries.length === 0) {
      card.appendChild(createEl(doc, 'div', 'tg-ov-empty', '当前时间范围暂无日聚合数据'));
      card.appendChild(detailBar);
      return card;
    }

    let maxTokens = 0;
    let maxCost = 0;
    for (const b of dailySeries) {
      if (b.totalTokens > maxTokens) maxTokens = b.totalTokens;
      if (b.estimatedCostUsd > maxCost) maxCost = b.estimatedCostUsd;
    }

    const plotFrame = createEl(doc, 'div', 'tg-ov-bar-frame');

    const leftAxis = createEl(doc, 'div', 'tg-ov-y-axis is-left');
    leftAxis.setAttribute('aria-hidden', 'true');
    leftAxis.appendChild(createEl(doc, 'span', 'tg-ov-y-tick', maxTokens > 0 ? formatTokensCompact(maxTokens) : '0'));
    leftAxis.appendChild(createEl(doc, 'span', 'tg-ov-y-tick', maxTokens > 0 ? formatTokensCompact(maxTokens / 2) : ''));
    leftAxis.appendChild(createEl(doc, 'span', 'tg-ov-y-tick', '0'));

    const chart = createEl(doc, 'div', 'tg-ov-bar-chart');
    if (dailySeries.length > 14) {
      chart.classList.add('is-dense');
    }

    // 柱数 <= 5 时常显紧凑顶标；6 柱及以上仅在悬停/聚焦/选中时浮现，彻底杜绝相邻数值遮挡重叠
    const showRestingBarVal = dailySeries.length <= 5;
    for (let i = 0; i < dailySeries.length; i++) {
      const bucket = dailySeries[i];
      const detailText = formatDayDetail(bucket, 'tokens');
      const colBtn = createEl(doc, 'button', 'tg-ov-bar-col') as HTMLButtonElement;
      colBtn.type = 'button';
      colBtn.setAttribute('data-date', bucket.date);
      colBtn.setAttribute('aria-label', detailText);
      colBtn.title = detailText;
      const isSelected = selectedDate === bucket.date;
      colBtn.classList.toggle('is-selected', isSelected);
      colBtn.setAttribute('aria-pressed', String(isSelected));

      if (dailySeries.length <= 14) {
        const valEl = createEl(
          doc,
          'span',
          showRestingBarVal ? 'tg-ov-bar-val' : 'tg-ov-bar-val is-hover-only',
          bucket.totalTokens > 0 ? formatTokensCompact(bucket.totalTokens) : ''
        );
        colBtn.appendChild(valEl);
      }

      const pair = createEl(doc, 'span', 'tg-ov-bar-pair');
      const tokenTrack = createEl(doc, 'span', 'tg-ov-bar-track');
      const tokenFill = createEl(doc, 'span', 'tg-ov-bar-fill is-token');
      const tokPct = maxTokens > 0 && bucket.totalTokens > 0
        ? Math.max(4, Math.round((bucket.totalTokens / maxTokens) * 100))
        : 0;
      tokenFill.style.height = `${tokPct}%`;
      tokenTrack.appendChild(tokenFill);

      const costTrack = createEl(doc, 'span', 'tg-ov-bar-track');
      const costFill = createEl(doc, 'span', 'tg-ov-bar-fill is-cost');
      const costPct = maxCost > 0 && bucket.estimatedCostUsd > 0
        ? Math.max(4, Math.round((bucket.estimatedCostUsd / maxCost) * 100))
        : 0;
      costFill.style.height = `${costPct}%`;
      costTrack.appendChild(costFill);

      pair.appendChild(tokenTrack);
      pair.appendChild(costTrack);
      colBtn.appendChild(pair);

      const showLabel = dailySeries.length <= 10 || i === 0 || i === dailySeries.length - 1 || i % 5 === 0;
      const lbl = createEl(
        doc,
        'span',
        showLabel ? 'tg-ov-bar-label' : 'tg-ov-bar-label is-hidden-dense',
        formatShortDateLabel(bucket.date)
      );
      colBtn.appendChild(lbl);

      const showDetail = () => {
        detailBar.textContent = detailText;
      };
      colBtn.addEventListener('mouseenter', showDetail);
      colBtn.addEventListener('focus', showDetail);
      colBtn.addEventListener('click', () => toggleDateFilter(bucket.date));

      chart.appendChild(colBtn);
    }

    const rightAxis = createEl(doc, 'div', 'tg-ov-y-axis is-right');
    rightAxis.setAttribute('aria-hidden', 'true');
    rightAxis.appendChild(createEl(doc, 'span', 'tg-ov-y-tick', maxCost > 0 ? formatUsdCompact(maxCost) : '$0'));
    rightAxis.appendChild(createEl(doc, 'span', 'tg-ov-y-tick', maxCost > 0 ? formatUsdCompact(maxCost / 2) : ''));
    rightAxis.appendChild(createEl(doc, 'span', 'tg-ov-y-tick', '$0'));

    plotFrame.appendChild(leftAxis);
    plotFrame.appendChild(chart);
    plotFrame.appendChild(rightAxis);
    card.appendChild(plotFrame);
    card.appendChild(detailBar);
    return card;
  }

  function renderHeatmapCard(heatmapDays: HeatmapDayCell[]): HTMLElement {
    const card = createEl(doc, 'section', 'tg-ov-card tg-ov-heatmap-card');
    card.setAttribute('aria-label', '近 8 周活动热力图');
    card.setAttribute('data-heat-metric', heatmapMetric);

    const metricSeg = createEl(doc, 'div', 'tg-ov-seg tg-ov-seg-sm');
    metricSeg.setAttribute('role', 'group');
    metricSeg.setAttribute('data-role', 'heatmap-metric-seg');
    metricSeg.setAttribute('aria-label', '热力图着色维度');
    for (const opt of HEATMAP_METRIC_OPTIONS) {
      const mBtn = createEl(doc, 'button', 'tg-ov-seg-btn', opt.label) as HTMLButtonElement;
      mBtn.type = 'button';
      mBtn.setAttribute('data-heat-metric', opt.value);
      mBtn.title = opt.title;
      const active = heatmapMetric === opt.value;
      mBtn.classList.toggle('is-active', active);
      mBtn.setAttribute('aria-pressed', String(active));
      mBtn.addEventListener('click', () => {
        if (disposed || heatmapMetric === opt.value) return;
        heatmapMetric = opt.value;
        renderBody();
      });
      metricSeg.appendChild(mBtn);
    }
    card.appendChild(makeCardHead('heatmap', '近 8 周活跃', metricSeg));

    const activeCell = selectedDate ? heatmapDays.find((c) => c.date === selectedDate) : null;
    const defaultHint = heatmapMetric === 'sessions'
      ? '悬停查看会话数，点击筛选单日'
      : '悬停查看当日用量，点击筛选单日';
    const readout = createEl(
      doc,
      'div',
      'tg-ov-chart-detail',
      activeCell ? `已选：${formatDayDetail(activeCell, heatmapMetric)}` : defaultHint
    );
    readout.setAttribute('data-role', 'heatmap-detail-readout');

    if (heatmapDays.length === 0) {
      card.appendChild(createEl(doc, 'div', 'tg-ov-empty', '暂无 8 周活跃记录'));
      card.appendChild(readout);
      return card;
    }

    const levels = computeHeatmapLevels(heatmapDays, heatmapMetric);
    const firstDow = parseUtcDayOfWeek(heatmapDays[0]?.date || '');
    const totalSlots = firstDow + heatmapDays.length;
    const weekCols = Math.max(1, Math.ceil(totalSlots / 7));

    const calWrap = createEl(doc, 'div', 'tg-ov-heat-cal');

    // 顶部跨月月份标签行
    const monthRow = createEl(doc, 'div', 'tg-ov-heat-months');
    monthRow.style.gridTemplateColumns = `22px repeat(${weekCols}, 16px)`;
    monthRow.appendChild(createEl(doc, 'span', 'tg-ov-heat-month-pad'));
    let prevMonth = '';
    for (let w = 0; w < weekCols; w++) {
      const firstCellIdx = Math.max(0, w * 7 - firstDow);
      const sampleDate = heatmapDays[firstCellIdx]?.date || '';
      const monthKey = sampleDate.slice(0, 7);
      const label = monthKey && monthKey !== prevMonth ? formatCompactMonth(sampleDate) : '';
      if (monthKey) prevMonth = monthKey;
      monthRow.appendChild(createEl(doc, 'span', 'tg-ov-heat-month', label));
    }
    calWrap.appendChild(monthRow);

    // 主体：左周几标 + 右方形日历网格
    const calBody = createEl(doc, 'div', 'tg-ov-heat-body');
    const dowCol = createEl(doc, 'div', 'tg-ov-heat-dows');
    dowCol.setAttribute('aria-hidden', 'true');
    const dowLabels = ['', '一', '', '三', '', '五', ''];
    for (const dl of dowLabels) {
      dowCol.appendChild(createEl(doc, 'span', 'tg-ov-heat-dow', dl));
    }
    calBody.appendChild(dowCol);

    const grid = createEl(doc, 'div', 'tg-ov-heat-grid');
    grid.setAttribute('role', 'grid');
    grid.setAttribute('aria-label', '56 天活跃日历');
    grid.style.gridTemplateColumns = `repeat(${weekCols}, 16px)`;

    for (let p = 0; p < firstDow; p++) {
      const pad = createEl(doc, 'span', 'tg-ov-heat-pad');
      pad.setAttribute('aria-hidden', 'true');
      grid.appendChild(pad);
    }

    for (let i = 0; i < heatmapDays.length; i++) {
      const cell = heatmapDays[i];
      const lv = levels[i] ?? 0;
      const cellDetail = formatDayDetail(cell, heatmapMetric);
      const cellBtn = createEl(
        doc,
        'button',
        `tg-ov-heat-cell tg-ov-heat-lv-${lv}`
      ) as HTMLButtonElement;
      cellBtn.type = 'button';
      cellBtn.setAttribute('data-date', cell.date);
      cellBtn.setAttribute('data-level', String(lv));
      cellBtn.setAttribute('data-metric', heatmapMetric);
      cellBtn.setAttribute('aria-label', cellDetail);
      cellBtn.title = cellDetail;

      const isSelected = selectedDate === cell.date;
      cellBtn.classList.toggle('is-selected', isSelected);
      cellBtn.setAttribute('aria-pressed', String(isSelected));

      const showCell = () => {
        readout.textContent = cellDetail;
      };
      cellBtn.addEventListener('mouseenter', showCell);
      cellBtn.addEventListener('focus', showCell);
      cellBtn.addEventListener('click', () => toggleDateFilter(cell.date));

      grid.appendChild(cellBtn);
    }

    calBody.appendChild(grid);
    calWrap.appendChild(calBody);
    card.appendChild(calWrap);

    // 底部读数 + 右下角少..多图例（对齐 dsh-context）
    const footer = createEl(doc, 'div', 'tg-ov-heat-foot');
    footer.appendChild(readout);
    const scale = createEl(doc, 'div', 'tg-ov-heat-scale');
    scale.appendChild(createEl(doc, 'span', 'tg-ov-heat-scale-txt', '少'));
    for (const lv of [0, 1, 2, 3, 4]) {
      scale.appendChild(createEl(doc, 'span', `tg-ov-heat-dot tg-ov-heat-lv-${lv}`));
    }
    scale.appendChild(createEl(doc, 'span', 'tg-ov-heat-scale-txt', '多'));
    footer.appendChild(scale);
    card.appendChild(footer);

    return card;
  }

  function renderProjectsTile(workspaces: WorkspaceGroupSummary[]): HTMLElement {
    const card = createEl(doc, 'section', 'tg-ov-card tg-ov-rank-card tg-ov-tile');
    card.setAttribute('data-rank-card', 'project');

    const countPill = createEl(doc, 'span', 'tg-ov-pill-count', `${workspaces.length} 项`);
    card.appendChild(makeCardHead('folder', '项目分布', countPill));

    if (workspaces.length === 0) {
      card.appendChild(createEl(doc, 'div', 'tg-ov-empty', '当前时间范围暂无项目记录'));
      return card;
    }

    const totalSessions = workspaces.reduce((sum, w) => sum + Math.max(0, toSafeNum(w.sessionsCount, 0)), 0);
    const maxTokens = workspaces.reduce((m, w) => Math.max(m, toSafeNum(w.totalTokens, 0)), 0);
    const maxSess = workspaces.reduce((m, w) => Math.max(m, toSafeNum(w.sessionsCount, 0)), 0);
    const list = createEl(doc, 'div', 'tg-ov-rank-list');
    const visible = workspaces.slice(0, RANK_MAX_VISIBLE);

    for (let i = 0; i < visible.length; i++) {
      const ws = visible[i];
      const wsKey = ws.path || ws.name;
      if (!wsKey) continue;
      const active =
        selectedWorkspace.toLowerCase() === wsKey.toLowerCase() ||
        selectedWorkspace.toLowerCase() === (ws.name || '').toLowerCase();
      const color = hashItemAccentColor(ws.name || wsKey);

      const btn = createEl(doc, 'button', 'tg-ov-rank-item') as HTMLButtonElement;
      btn.type = 'button';
      btn.setAttribute('data-rank-kind', 'project');
      btn.setAttribute('data-rank-name', ws.name || wsKey);
      btn.setAttribute('data-workspace', wsKey);
      btn.setAttribute('aria-pressed', String(active));
      btn.classList.toggle('is-active', active);
      btn.title = `${ws.path || ws.name} · ${formatExactInt(ws.sessionsCount)} 会话 · ${formatTokens(ws.totalTokens)} Token · ${formatUsd(ws.estimatedCostUsd)}`;

      const rowTop = createEl(doc, 'span', 'tg-ov-rank-top');
      const nameWrap = createEl(doc, 'span', 'tg-ov-rank-name-wrap');
      const dot = createEl(doc, 'span', 'tg-ov-rank-dot');
      dot.style.backgroundColor = color;
      nameWrap.appendChild(dot);
      nameWrap.appendChild(createEl(doc, 'span', 'tg-ov-rank-name', ws.name || wsKey));

      const sharePct = totalSessions > 0 ? (ws.sessionsCount / totalSessions) * 100 : 0;
      const statWrap = createEl(
        doc,
        'span',
        'tg-ov-rank-stat',
        `${formatExactInt(ws.sessionsCount)} 会话 · ${formatTokens(ws.totalTokens)}`
      );

      rowTop.appendChild(nameWrap);
      rowTop.appendChild(statWrap);
      btn.appendChild(rowTop);

      const barTrack = createEl(doc, 'span', 'tg-ov-rank-bar-track');
      const barFill = createEl(doc, 'span', 'tg-ov-rank-bar-fill');
      const ratio = maxTokens > 0
        ? (ws.totalTokens / maxTokens) * 100
        : (maxSess > 0 ? (ws.sessionsCount / maxSess) * 100 : sharePct);
      barFill.style.width = `${ratio > 0 ? Math.min(100, Math.max(4, ratio)) : 0}%`;
      barFill.style.backgroundColor = color;
      barTrack.appendChild(barFill);
      btn.appendChild(barTrack);

      btn.addEventListener('click', () => {
        if (disposed) return;
        selectedWorkspace = active ? '' : wsKey;
        page = 1;
        syncToolbarControls();
        void fetchOverview({ forceRefresh: false });
      });
      list.appendChild(btn);
    }

    if (workspaces.length > visible.length) {
      list.appendChild(
        createEl(doc, 'div', 'tg-ov-rank-more', `其余 ${formatExactInt(workspaces.length - visible.length)} 项`)
      );
    }

    card.appendChild(list);
    return card;
  }

  function renderRankCard(
    title: string,
    kind: 'skill' | 'tool' | 'command',
    items: RankedUsageItem[],
    emptyText: string
  ): HTMLElement {
    const card = createEl(doc, 'section', 'tg-ov-card tg-ov-rank-card tg-ov-tile');
    card.setAttribute('data-rank-card', kind);

    const iconName: IconName = kind === 'skill' ? 'book' : (kind === 'tool' ? 'wrench' : 'terminal');
    const countPill = createEl(doc, 'span', 'tg-ov-pill-count', `${items.length} 项`);
    card.appendChild(makeCardHead(iconName, title, countPill));

    if (items.length === 0) {
      card.appendChild(createEl(doc, 'div', 'tg-ov-empty', emptyText));
      return card;
    }

    const maxCount = items.reduce((m, it) => Math.max(m, toSafeNum(it.count, 0)), 0);
    const list = createEl(doc, 'div', 'tg-ov-rank-list');
    const visible = items.slice(0, RANK_MAX_VISIBLE);

    for (let i = 0; i < visible.length; i++) {
      const item = visible[i];
      const isSelected = isPickActive(kind, item.name);
      const color = hashItemAccentColor(`${kind}:${item.name}`);

      const btn = createEl(doc, 'button', 'tg-ov-rank-item') as HTMLButtonElement;
      btn.type = 'button';
      btn.setAttribute('data-rank-kind', kind);
      btn.setAttribute('data-rank-name', item.name);
      btn.setAttribute('data-pick-field', kind);
      btn.setAttribute('data-pick-value', item.name);
      btn.setAttribute('aria-pressed', String(isSelected));
      btn.classList.toggle('is-active', isSelected);
      btn.title = `${item.name}：${formatExactInt(item.count)} 次（占比 ${toSafeNum(item.sharePct, 0).toFixed(1)}%）${item.extra ? ` · ${item.extra}` : ''}，点击精确筛选关联会话`;

      const rowTop = createEl(doc, 'span', 'tg-ov-rank-top');
      const nameWrap = createEl(doc, 'span', 'tg-ov-rank-name-wrap');
      const dot = createEl(doc, 'span', 'tg-ov-rank-dot');
      dot.style.backgroundColor = color;
      nameWrap.appendChild(dot);
      nameWrap.appendChild(createEl(doc, 'span', 'tg-ov-rank-name', item.name));

      const statWrap = createEl(doc, 'span', 'tg-ov-rank-stat');
      statWrap.textContent = `x${formatExactInt(item.count)}`;
      rowTop.appendChild(nameWrap);
      rowTop.appendChild(statWrap);
      btn.appendChild(rowTop);

      const barTrack = createEl(doc, 'span', 'tg-ov-rank-bar-track');
      const barFill = createEl(doc, 'span', 'tg-ov-rank-bar-fill');
      const ratio = maxCount > 0 ? (item.count / maxCount) * 100 : toSafeNum(item.sharePct, 0);
      barFill.style.width = `${ratio > 0 ? Math.min(100, Math.max(4, ratio)) : 0}%`;
      barFill.style.backgroundColor = color;
      barTrack.appendChild(barFill);
      btn.appendChild(barTrack);

      btn.addEventListener('click', () => togglePickFilter(kind, item.name));
      list.appendChild(btn);
    }

    if (items.length > visible.length) {
      list.appendChild(
        createEl(doc, 'div', 'tg-ov-rank-more', `其余 ${formatExactInt(items.length - visible.length)} 项`)
      );
    }

    card.appendChild(list);
    return card;
  }

  function renderCompositionCard(composition: CompositionSlice[]): HTMLElement {
    const card = createEl(doc, 'section', 'tg-ov-card tg-ov-composition-card');
    card.setAttribute('aria-label', '上下文计费组成环形图');

    const safeTokensList = composition.map((s) => Math.max(0, toSafeNum(s.tokens, 0)));
    const totalCompTokens = safeTokensList.reduce((sum, tok) => sum + tok, 0);
    card.appendChild(makeCardHead('donut', '上下文计费组成', createEl(doc, 'span', 'tg-ov-pill-count', formatTokens(totalCompTokens))));

    if (totalCompTokens <= 0) {
      card.appendChild(createEl(doc, 'div', 'tg-ov-empty', '当前范围暂无上下文分类占比采样'));
      return card;
    }

    const layout = createEl(doc, 'div', 'tg-ov-donut-layout');

    const donutBox = createEl(doc, 'div', 'tg-ov-donut-box');
    const svg = createSvgNode(doc, 'svg');
    svg.setAttribute('class', 'tg-ov-donut-svg');
    svg.setAttribute('viewBox', '0 0 160 160');
    svg.setAttribute('role', 'group');
    svg.setAttribute('aria-label', '上下文计费组成占比，点击切片精确筛选');

    const radius = 56;
    const circumference = 2 * Math.PI * radius;
    const arcLengths = allocateDonutArcLengths(safeTokensList, circumference, 1.2);

    const track = createSvgNode(doc, 'circle');
    track.setAttribute('class', 'tg-ov-donut-track');
    track.setAttribute('cx', '80');
    track.setAttribute('cy', '80');
    track.setAttribute('r', String(radius));
    svg.appendChild(track);

    const hasCategoryPick = pick?.field === 'category';
    let cumulativeOffset = 0;
    for (let i = 0; i < composition.length; i++) {
      const slice = composition[i];
      const safeTokens = safeTokensList[i];
      const segLen = arcLengths[i] || 0;
      if (safeTokens <= 0 || segLen <= 0) continue;
      const pct = typeof slice.sharePct === 'number' && Number.isFinite(slice.sharePct)
        ? slice.sharePct
        : (safeTokens / totalCompTokens) * 100;
      const isSelected = isPickActive('category', slice.key);
      const arc = createSvgNode(doc, 'circle');
      const arcClasses = ['tg-ov-donut-arc', toneClass(slice.tone)];
      if (isSelected) arcClasses.push('is-selected');
      else if (hasCategoryPick) arcClasses.push('is-dimmed');
      arc.setAttribute('class', arcClasses.join(' '));
      arc.setAttribute('cx', '80');
      arc.setAttribute('cy', '80');
      arc.setAttribute('r', String(radius));
      arc.setAttribute('stroke-dasharray', `${segLen.toFixed(2)} ${circumference.toFixed(2)}`);
      arc.setAttribute('stroke-dashoffset', `${(-cumulativeOffset).toFixed(2)}`);
      arc.setAttribute('transform', 'rotate(-90 80 80)');
      arc.setAttribute('data-slice', slice.key);
      arc.setAttribute('data-pick-field', 'category');
      arc.setAttribute('data-pick-value', slice.key);
      arc.setAttribute('role', 'button');
      arc.setAttribute('tabindex', '0');
      arc.setAttribute('aria-pressed', String(isSelected));
      const arcLabel = `${slice.label}：${formatTokens(safeTokens)} (${pct.toFixed(1)}%)，点击精确筛选`;
      arc.setAttribute('aria-label', arcLabel);
      const arcTitle = createSvgNode(doc, 'title');
      arcTitle.textContent = arcLabel;
      arc.appendChild(arcTitle);
      arc.addEventListener('click', () => togglePickFilter('category', slice.key));
      arc.addEventListener('keydown', (ev: Event) => {
        const kev = ev as KeyboardEvent;
        if (kev.repeat) return;
        if (kev.key === 'Enter' || kev.key === ' ') {
          kev.preventDefault();
          togglePickFilter('category', slice.key);
        }
      });
      svg.appendChild(arc);
      cumulativeOffset += segLen;
    }

    const center = createEl(doc, 'div', 'tg-ov-donut-center');
    center.appendChild(createEl(doc, 'strong', 'tg-ov-donut-total', formatTokens(totalCompTokens)));
    center.appendChild(createEl(doc, 'span', 'tg-ov-donut-sub', '总计费'));

    donutBox.appendChild(svg);
    donutBox.appendChild(center);
    layout.appendChild(donutBox);

    // 对齐 dsh-context：多列紧凑图例网格，默认仅展示非 0 项
    const legend = createEl(doc, 'div', 'tg-ov-donut-legend');
    for (let i = 0; i < composition.length; i++) {
      const slice = composition[i];
      const safeTokens = safeTokensList[i];
      if (safeTokens <= 0) continue;
      const pct = typeof slice.sharePct === 'number' && Number.isFinite(slice.sharePct)
        ? slice.sharePct
        : (safeTokens / totalCompTokens) * 100;
      const isSelected = isPickActive('category', slice.key);
      const row = createEl(doc, 'button', 'tg-ov-donut-row') as HTMLButtonElement;
      row.type = 'button';
      row.setAttribute('data-slice', slice.key);
      row.setAttribute('data-pick-field', 'category');
      row.setAttribute('data-pick-value', slice.key);
      row.setAttribute('aria-pressed', String(isSelected));
      row.classList.toggle('is-active', isSelected);
      row.title = `${slice.label}：${formatTokens(safeTokens)} (${pct.toFixed(1)}%)，点击精确筛选关联会话`;

      const topLine = createEl(doc, 'span', 'tg-ov-donut-row-top');
      const left = createEl(doc, 'span', 'tg-ov-donut-key');
      left.appendChild(createEl(doc, 'span', `tg-ov-tone-dot ${toneClass(slice.tone)}`));
      left.appendChild(createEl(doc, 'span', 'tg-ov-donut-label', slice.label));
      topLine.appendChild(left);
      topLine.appendChild(createEl(doc, 'span', 'tg-ov-donut-pct', `${pct.toFixed(1)}%`));

      row.appendChild(topLine);
      row.appendChild(createEl(doc, 'span', 'tg-ov-donut-val', formatTokens(safeTokens)));
      row.addEventListener('click', () => togglePickFilter('category', slice.key));
      legend.appendChild(row);
    }

    layout.appendChild(legend);
    card.appendChild(layout);
    return card;
  }

  function renderModelsCard(models: ModelUsageBreakdown[]): HTMLElement {
    const card = createEl(doc, 'section', 'tg-ov-card tg-ov-models-card');
    card.setAttribute('aria-label', '模型调用分布');

    card.appendChild(makeCardHead('cpu', '模型调用分布', createEl(doc, 'span', 'tg-ov-pill-count', `${models.length} 个模型`)));

    if (models.length === 0) {
      card.appendChild(createEl(doc, 'div', 'tg-ov-empty', '当前时间范围暂无模型调用记录'));
      return card;
    }

    let maxCost = 0;
    let maxCalls = 0;
    for (const m of models) {
      if (m.estimatedCostUsd > maxCost) maxCost = m.estimatedCostUsd;
      if (m.calls > maxCalls) maxCalls = m.calls;
    }

    const list = createEl(doc, 'div', 'tg-ov-model-list');
    for (const m of models) {
      const isSelected = isPickActive('model', m.model);
      const color = hashItemAccentColor(`model:${m.model}`);
      const row = createEl(doc, 'button', 'tg-ov-model-row') as HTMLButtonElement;
      row.type = 'button';
      row.setAttribute('data-model', m.model);
      row.setAttribute('data-pick-field', 'model');
      row.setAttribute('data-pick-value', m.model);
      row.setAttribute('aria-pressed', String(isSelected));
      row.classList.toggle('is-active', isSelected);
      row.title = `按模型 ${m.label || m.model} 精确筛选关联会话（再次点击取消）`;

      const top = createEl(doc, 'span', 'tg-ov-model-top');
      const nameBox = createEl(doc, 'span', 'tg-ov-rank-name-wrap');
      const dot = createEl(doc, 'span', 'tg-ov-rank-dot');
      dot.style.backgroundColor = color;
      nameBox.appendChild(dot);
      nameBox.appendChild(createEl(doc, 'strong', 'tg-ov-model-name', m.label || m.model));
      top.appendChild(nameBox);

      const hitStr = fmtPct(m.cacheHitRatePct);
      const rightStat = createEl(doc, 'span', 'tg-ov-model-right');
      rightStat.appendChild(createEl(doc, 'span', 'tg-ov-model-meta', `${formatExactInt(m.calls)} 次 · 命中 ${hitStr}`));
      rightStat.appendChild(createEl(doc, 'span', 'tg-ov-model-cost', formatUsd(m.estimatedCostUsd)));
      top.appendChild(rightStat);
      row.appendChild(top);

      const barTrack = createEl(doc, 'span', 'tg-ov-model-bar-track');
      const barFill = createEl(doc, 'span', 'tg-ov-model-bar-fill');
      const ratio = maxCost > 0
        ? (m.estimatedCostUsd / maxCost) * 100
        : (maxCalls > 0 ? (m.calls / maxCalls) * 100 : 0);
      barFill.style.width = `${ratio > 0 ? Math.max(4, Math.round(ratio)) : 0}%`;
      barFill.style.backgroundColor = color;
      barTrack.appendChild(barFill);
      row.appendChild(barTrack);

      row.addEventListener('click', () => togglePickFilter('model', m.model));
      list.appendChild(row);
    }

    card.appendChild(list);
    return card;
  }

  function renderMiniCompositionDonut(
    slices: CompositionSlice[] | undefined,
    fillPctNum: number | null,
    latestCtxTokens: number
  ): HTMLElement {
    const wrap = createEl(doc, 'span', 'tg-ov-mini-donut-wrap');
    const safeSlices = Array.isArray(slices) ? slices : [];
    const safeTokensList = safeSlices.map((s) => Math.max(0, toSafeNum(s.tokens, 0)));
    const total = safeTokensList.reduce((sum, tok) => sum + tok, 0);

    const svg = createSvgNode(doc, 'svg');
    svg.setAttribute('class', total > 0 ? 'tg-ov-mini-donut' : 'tg-ov-mini-donut is-empty');
    svg.setAttribute('viewBox', '0 0 32 32');
    svg.setAttribute('width', '52');
    svg.setAttribute('height', '52');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('data-role', 'mini-composition');
    svg.setAttribute('data-state', total > 0 ? 'ready' : 'empty');

    const radius = 11;
    const circumference = 2 * Math.PI * radius;

    const track = createSvgNode(doc, 'circle');
    track.setAttribute('class', 'tg-ov-mini-donut-track');
    track.setAttribute('cx', '16');
    track.setAttribute('cy', '16');
    track.setAttribute('r', String(radius));
    svg.appendChild(track);

    if (total > 0) {
      let offset = 0;
      const topSummary: string[] = [];
      const sortedNonZero = safeSlices
        .map((s, idx) => ({ slice: s, tokens: safeTokensList[idx] }))
        .filter((item) => item.tokens > 0)
        .sort((a, b) => b.tokens - a.tokens);
      for (const item of sortedNonZero.slice(0, 3)) {
        const s = item.slice;
        const pct = typeof s.sharePct === 'number' && Number.isFinite(s.sharePct)
          ? s.sharePct
          : (item.tokens / total) * 100;
        topSummary.push(`${s.label} ${pct.toFixed(0)}%`);
      }

      const arcLengths = allocateDonutArcLengths(safeTokensList, circumference, 0.6);
      for (let i = 0; i < safeSlices.length; i++) {
        const slice = safeSlices[i];
        const tokens = safeTokensList[i];
        const segLen = arcLengths[i] || 0;
        if (tokens <= 0 || segLen <= 0) continue;
        const arc = createSvgNode(doc, 'circle');
        arc.setAttribute('class', `tg-ov-mini-donut-arc ${toneClass(slice.tone)}`);
        arc.setAttribute('cx', '16');
        arc.setAttribute('cy', '16');
        arc.setAttribute('r', String(radius));
        arc.setAttribute('stroke-dasharray', `${segLen.toFixed(2)} ${circumference.toFixed(2)}`);
        arc.setAttribute('stroke-dashoffset', `${(-offset).toFixed(2)}`);
        arc.setAttribute('transform', 'rotate(-90 16 16)');
        arc.setAttribute('data-slice', slice.key);
        svg.appendChild(arc);
        offset += segLen;
      }
      wrap.title = `上下文组成（${formatTokens(total)}）：${topSummary.join(' · ')}`;
    } else {
      wrap.title = '暂无上下文组成采样';
    }

    const centerText = createEl(
      doc,
      'span',
      'tg-ov-mini-donut-center',
      fillPctNum !== null ? `${Math.round(fillPctNum)}%` : formatTokens(latestCtxTokens)
    );

    wrap.appendChild(svg);
    wrap.appendChild(centerText);
    return wrap;
  }

  function renderSessionCard(cardData: OverviewSessionCard): HTMLButtonElement {
    const cardBtn = createEl(doc, 'button', 'tg-ov-session-card') as HTMLButtonElement;
    cardBtn.type = 'button';
    cardBtn.setAttribute('data-conversation-id', cardData.conversationId);
    if (cardData.archived === true) {
      cardBtn.classList.add('is-archived');
    }
    cardBtn.title = `点击打开会话：${cardData.title || cardData.conversationId}`;

    const fillPctNum = cardData.contextFillPct !== null && Number.isFinite(cardData.contextFillPct)
      ? Math.min(100, Math.max(0, cardData.contextFillPct))
      : null;

    // 第 1 段：标题（最多 2 行）+ 右侧时间
    const head = createEl(doc, 'span', 'tg-ov-session-head');
    const titleWrapEl = createEl(doc, 'span', 'tg-ov-session-title-wrap');
    if (cardData.isRunning) {
      const dot = createEl(doc, 'span', 'tg-ov-live-dot');
      dot.setAttribute('aria-label', '运行中');
      titleWrapEl.appendChild(dot);
    }
    titleWrapEl.appendChild(
      createEl(doc, 'span', 'tg-ov-session-title', cardData.title || cardData.conversationId)
    );
    head.appendChild(titleWrapEl);
    head.appendChild(createEl(doc, 'span', 'tg-ov-session-time', formatDateTimeShort(cardData.lastActiveMs)));
    cardBtn.appendChild(head);

    // 第 2 段：工作区 / 模型轻量面包屑 + 必要状态微标（大幅降噪）
    const metaLine = createEl(doc, 'span', 'tg-ov-session-crumb');
    metaLine.appendChild(
      createEl(
        doc,
        'span',
        'tg-ov-crumb-text',
        `${cardData.workspaceName || '未绑定'} · ${cardData.modelLabel || cardData.model || '未知模型'}`
      )
    );

    const statusTags = createEl(doc, 'span', 'tg-ov-session-tags');
    if (cardData.archived === true) {
      const archivedBadge = createEl(doc, 'span', 'tg-ov-badge is-muted', '已归档');
      archivedBadge.setAttribute('data-role', 'archived-badge');
      archivedBadge.title = '该会话已归档';
      statusTags.appendChild(archivedBadge);
    }
    if (cardData.isChild) {
      const childTagLabel = cardData.isWorkflowAgent
        ? (cardData.workflowRole ? `工作流 · ${cardData.workflowRole}` : '工作流')
        : (cardData.agentName || '子代理');
      statusTags.appendChild(createEl(doc, 'span', 'tg-ov-badge is-primary', childTagLabel));
    }
    const childCount = Math.max(0, Math.round(toSafeNum(cardData.childCount, 0)));
    if (childCount > 0) {
      statusTags.appendChild(createEl(doc, 'span', 'tg-ov-badge is-primary', `+${formatExactInt(childCount)} 子`));
    }
    if (typeof cardData.unpricedCalls === 'number' && cardData.unpricedCalls > 0) {
      const unpricedBadge = createEl(doc, 'span', 'tg-ov-badge is-warn', '含未定价');
      unpricedBadge.setAttribute('data-role', 'unpriced-badge');
      unpricedBadge.title = `含 ${formatExactInt(cardData.unpricedCalls)} 次未定价模型调用`;
      statusTags.appendChild(unpricedBadge);
    }
    if (cardData.unexpectedDrops > 0) {
      const dropCause = getDropLabel(cardData.lastDropCause);
      const dropEl = createEl(doc, 'span', 'tg-ov-badge is-danger', `掉 ${formatExactInt(cardData.unexpectedDrops)}`);
      dropEl.title = dropCause ? `异常掉缓存 ${cardData.unexpectedDrops} 次 · ${dropCause}` : `异常掉缓存 ${cardData.unexpectedDrops} 次`;
      statusTags.appendChild(dropEl);
    }
    if (statusTags.children.length > 0) {
      metaLine.appendChild(statusTags);
    }
    cardBtn.appendChild(metaLine);

    // 第 3 段：左 52px 居中数字 Donut + 右 3 行紧凑 KV（对齐 dsh-context OverviewCard）
    const bodyRow = createEl(doc, 'span', 'tg-ov-session-body');
    bodyRow.appendChild(renderMiniCompositionDonut(cardData.miniComposition, fillPctNum, cardData.latestCtxTokens));

    const kvCol = createEl(doc, 'span', 'tg-ov-session-kvs');
    const billedTotal = toSafeNum(cardData.totalInputTokens, 0) + toSafeNum(cardData.outputTokens, 0);
    const maxCtxStr = cardData.contextMaxTokens > 0 ? formatTokens(cardData.contextMaxTokens) : '--';

    const kv1 = createEl(doc, 'span', 'tg-ov-kv-row');
    kv1.appendChild(createEl(doc, 'span', 'tg-ov-kv-k', '轮步 / 水位'));
    kv1.appendChild(
      createEl(
        doc,
        'span',
        'tg-ov-kv-v',
        `${formatExactInt(cardData.turnsCount)} 轮 · ${formatTokens(cardData.latestCtxTokens)}/${maxCtxStr}`
      )
    );
    kvCol.appendChild(kv1);

    const kv2 = createEl(doc, 'span', 'tg-ov-kv-row');
    kv2.appendChild(createEl(doc, 'span', 'tg-ov-kv-k', '用量 / 命中'));
    kv2.appendChild(
      createEl(doc, 'span', 'tg-ov-kv-v', `${formatTokens(billedTotal)} · ${fmtPct(cardData.cacheHitRatePct)}`)
    );
    kvCol.appendChild(kv2);

    const hasTeamTok =
      typeof cardData.teamTokens === 'number' &&
      Number.isFinite(cardData.teamTokens) &&
      cardData.teamTokens >= 0;
    const hasTeamCost =
      typeof cardData.teamCostUsd === 'number' &&
      Number.isFinite(cardData.teamCostUsd) &&
      cardData.teamCostUsd >= 0;
    const showTeam =
      (hasTeamTok || hasTeamCost) &&
      (childCount > 0 || (hasTeamTok && cardData.teamTokens! > 0) || (hasTeamCost && cardData.teamCostUsd! > 0));

    const kv3 = createEl(doc, 'span', 'tg-ov-kv-row');
    kv3.appendChild(createEl(doc, 'span', 'tg-ov-kv-k', showTeam ? '家族合计' : '估算费用'));
    if (showTeam) {
      const teamTokStr = hasTeamTok ? formatTokens(cardData.teamTokens) : '--';
      const teamCostStr = hasTeamCost ? formatUsd(cardData.teamCostUsd) : '--';
      const famSpan = createEl(
        doc,
        'span',
        'tg-ov-kv-v tg-ov-kv-family',
        `家族 ${teamTokStr} tok · ${teamCostStr}`
      );
      famSpan.setAttribute('data-role', 'family-totals');
      famSpan.title = `当前会话 ${formatUsd(cardData.estimatedCostUsd)}，全家族合计 ${teamTokStr} tok · ${teamCostStr}`;
      kv3.appendChild(famSpan);
    } else {
      kv3.appendChild(createEl(doc, 'span', 'tg-ov-kv-v', formatUsd(cardData.estimatedCostUsd)));
    }
    kvCol.appendChild(kv3);

    bodyRow.appendChild(kvCol);
    cardBtn.appendChild(bodyRow);

    // 第 4 段：可选最后一条用户消息（单行省略）
    const lastMsg = typeof cardData.lastUserMessage === 'string'
      ? cardData.lastUserMessage.replace(/\s+/g, ' ').trim()
      : '';
    if (lastMsg) {
      const msgEl = createEl(doc, 'span', 'tg-ov-session-msg', truncateByCodePoints(lastMsg, 240));
      msgEl.setAttribute('data-role', 'last-user-message');
      msgEl.title = truncateByCodePoints(lastMsg, 500);
      cardBtn.appendChild(msgEl);
    }

    cardBtn.addEventListener('click', () => {
      if (disposed) return;
      options.onNavigateConversation?.(cardData.conversationId);
    });

    return cardBtn;
  }

  function renderSessionsSectionContent(data: InsightsOverviewResponse): void {
    clearElement(sessionsBodyWrap);
    sessionsCountPill.textContent = `共 ${formatExactInt(data.totalSessions)} 个会话`;

    // 紧凑工作区快捷胶囊条
    const wsPills = createEl(doc, 'div', 'tg-ov-ws-pills');
    wsPills.setAttribute('role', 'group');
    wsPills.setAttribute('aria-label', '工作区分组筛选');

    const allPill = createEl(doc, 'button', 'tg-ov-ws-pill', '全部') as HTMLButtonElement;
    allPill.type = 'button';
    allPill.setAttribute('data-workspace', '');
    allPill.classList.toggle('is-active', !selectedWorkspace);
    allPill.setAttribute('aria-pressed', String(!selectedWorkspace));
    allPill.addEventListener('click', () => {
      if (disposed || !selectedWorkspace) return;
      selectedWorkspace = '';
      page = 1;
      syncToolbarControls();
      void fetchOverview({ forceRefresh: false });
    });
    wsPills.appendChild(allPill);

    for (const ws of data.workspaces) {
      const wsKey = ws.path || ws.name;
      if (!wsKey) continue;
      const active = selectedWorkspace.toLowerCase() === wsKey.toLowerCase() ||
        selectedWorkspace.toLowerCase() === ws.name.toLowerCase();
      const pill = createEl(
        doc,
        'button',
        'tg-ov-ws-pill',
        `${ws.name || wsKey} (${formatExactInt(ws.sessionsCount)})`
      ) as HTMLButtonElement;
      pill.type = 'button';
      pill.setAttribute('data-workspace', wsKey);
      pill.classList.toggle('is-active', active);
      pill.setAttribute('aria-pressed', String(active));
      pill.title = `${ws.path || ws.name} · ${formatTokens(ws.totalTokens)} Token · ${formatUsd(ws.estimatedCostUsd)}`;
      pill.addEventListener('click', () => {
        if (disposed) return;
        selectedWorkspace = active ? '' : wsKey;
        page = 1;
        syncToolbarControls();
        void fetchOverview({ forceRefresh: false });
      });
      wsPills.appendChild(pill);
    }
    sessionsBodyWrap.appendChild(wsPills);

    // 会话卡片网格
    const hasActiveFilters = Boolean(
      selectedDate || startDate || endDate || selectedWorkspace || query || pick || coverage !== 'all'
    );
    if (data.sessions.length === 0) {
      const emptyBox = createEl(doc, 'div', 'tg-ov-empty-box');
      emptyBox.appendChild(
        createEl(
          doc,
          'p',
          'tg-ov-empty-text',
          hasActiveFilters
            ? '当前筛选条件下暂无匹配的会话记录'
            : '所选时间范围内暂无本地会话记录'
        )
      );
      if (hasActiveFilters) {
        const resetBtn = createEl(doc, 'button', 'tg-ov-btn tg-ov-btn-sm', '清除筛选条件') as HTMLButtonElement;
        resetBtn.type = 'button';
        resetBtn.setAttribute('data-action', 'reset-filters');
        resetBtn.addEventListener('click', resetAllFilters);
        emptyBox.appendChild(resetBtn);
      }
      sessionsBodyWrap.appendChild(emptyBox);
    } else {
      const grid = createEl(doc, 'div', 'tg-ov-session-grid');
      for (const cardData of data.sessions) {
        grid.appendChild(renderSessionCard(cardData));
      }
      sessionsBodyWrap.appendChild(grid);
    }

    // 居中极简分页（保留 data-page-action 与页码按钮）
    const totalPages = Math.max(1, Math.ceil(data.totalSessions / Math.max(1, data.pageSize || pageSize)));
    const curPage = Math.min(totalPages, Math.max(1, data.page || page));
    if (data.totalSessions > 0) {
      const pager = createEl(doc, 'div', 'tg-ov-pagination');
      pager.setAttribute('aria-label', '会话分页');

      const pageControls = createEl(doc, 'div', 'tg-ov-page-controls');
      const goToPage = (nextPage: number) => {
        if (disposed || nextPage < 1 || nextPage > totalPages || nextPage === curPage) return;
        page = nextPage;
        void fetchOverview({ forceRefresh: false });
      };

      const prevBtn = createEl(doc, 'button', 'tg-ov-btn tg-ov-btn-sm tg-ov-btn-ghost') as HTMLButtonElement;
      prevBtn.type = 'button';
      prevBtn.setAttribute('data-page-action', 'prev');
      prevBtn.setAttribute('aria-label', '上一页');
      prevBtn.appendChild(createIconSpan(doc, 'chevronLeft'));
      prevBtn.disabled = curPage <= 1;
      prevBtn.addEventListener('click', () => goToPage(curPage - 1));
      pageControls.appendChild(prevBtn);

      const pageLabel = createEl(doc, 'span', 'tg-ov-page-info', `${curPage} / ${totalPages}`);
      pageControls.appendChild(pageLabel);

      const nextBtn = createEl(doc, 'button', 'tg-ov-btn tg-ov-btn-sm tg-ov-btn-ghost') as HTMLButtonElement;
      nextBtn.type = 'button';
      nextBtn.setAttribute('data-page-action', 'next');
      nextBtn.setAttribute('aria-label', '下一页');
      nextBtn.appendChild(createIconSpan(doc, 'chevronRight'));
      nextBtn.disabled = curPage >= totalPages;
      nextBtn.addEventListener('click', () => goToPage(curPage + 1));
      pageControls.appendChild(nextBtn);

      pager.appendChild(pageControls);
      sessionsBodyWrap.appendChild(pager);
    }
  }

  function renderBody(): void {
    if (disposed) return;
    clearElement(bodyWrap);
    hasRenderedErrorBanner = Boolean(lastError);

    if (lastError) {
      const errBanner = createEl(doc, 'div', 'tg-ov-error-banner');
      errBanner.setAttribute('role', 'alert');
      const errLeft = createEl(doc, 'div', 'tg-ov-error-left');
      errLeft.appendChild(createIconSpan(doc, 'alert'));
      errLeft.appendChild(createEl(doc, 'span', undefined, `加载洞察总览失败：${lastError}`));
      const retryBtn = createEl(doc, 'button', 'tg-ov-btn tg-ov-btn-sm', '重试') as HTMLButtonElement;
      retryBtn.type = 'button';
      retryBtn.setAttribute('data-action', 'retry-overview');
      retryBtn.addEventListener('click', () => {
        void fetchOverview({ forceRefresh: false });
      });
      errBanner.appendChild(errLeft);
      errBanner.appendChild(retryBtn);
      bodyWrap.appendChild(errBanner);
    }

    if (!overviewData && isLoading) {
      const loadingCard = createEl(doc, 'div', 'tg-ov-card tg-ov-loading-card');
      loadingCard.appendChild(createEl(doc, 'span', 'tg-ov-loading-text', '正在读取跨会话上下文账本与统计信息…'));
      bodyWrap.appendChild(loadingCard);
      sessionsShell.hidden = true;
      return;
    }

    sessionsShell.hidden = false;
    const data = overviewData || buildEmptyOverview(currentRange, sort);
    syncWorkspaceSelect(data.workspaces || []);

    // 0. 历史账本增量扫描进度条（仅当未就绪时展示）
    const backfillBanner = renderBackfillBanner(data.backfill);
    if (backfillBanner) {
      bodyWrap.appendChild(backfillBanner);
    }

    // 1. 首屏三联行：[6 KPI 矩阵 | 每日双轴柱图 | 8 周方形热力图]（对齐 dsh-context .lc-ov-first）
    const firstRow = createEl(doc, 'div', 'tg-ov-first-row');
    firstRow.appendChild(
      renderKpiSection(data.kpi || buildEmptyOverview(currentRange, sort).kpi, data.pricingSummary)
    );
    firstRow.appendChild(renderDailySeriesCard(data.dailySeries || []));
    firstRow.appendChild(renderHeatmapCard(data.heatmapDays || []));
    bodyWrap.appendChild(firstRow);

    // 2. 双栏分析行：[96px 组成环图 + 多列图例 | 紧凑模型调用分布]（对齐 dsh-context .lc-ov-stats）
    const analyticsGrid = createEl(doc, 'div', 'tg-ov-analytics-grid');
    analyticsGrid.appendChild(renderCompositionCard(data.composition || []));
    analyticsGrid.appendChild(renderModelsCard(data.models || []));
    bodyWrap.appendChild(analyticsGrid);

    // 3. 四列定高 272px 排行瓷砖：[项目 | 技能 | 工具 | 命令]（对齐 dsh-context .lc-ov-tiles）
    const rankGrid = createEl(doc, 'div', 'tg-ov-rank-grid');
    rankGrid.appendChild(renderProjectsTile(data.workspaces || []));
    rankGrid.appendChild(
      renderRankCard('技能加载', 'skill', data.topSkills || [], '暂无技能加载记录')
    );
    rankGrid.appendChild(
      renderRankCard('工具调用', 'tool', data.topTools || [], '暂无工具调用记录')
    );
    rankGrid.appendChild(
      renderRankCard('命令执行', 'command', data.topCommands || [], '暂无命令执行记录')
    );
    bodyWrap.appendChild(rankGrid);

    // 4. 会话区内容渲染（持久筛选头不重建，保持搜索框焦点）
    renderSessionsSectionContent(data);
    lastRenderedDigest = overviewData ? computeOverviewRenderDigest(overviewData) : '';
  }

  async function fetchOverview(opts: { forceRefresh?: boolean } = {}): Promise<void> {
    if (disposed) return;
    const seq = ++requestSeq;
    const reqParams = buildCurrentRequestParams();
    const snapshotKey = buildSnapshotKey(reqParams);
    const isInitial = !overviewData;
    isLoading = isInitial;
    isRefreshing = !isInitial;
    lastError = '';
    syncToolbarControls();
    if (isInitial) {
      renderBody();
    }

    try {
      const res = (await options.callHost('insights.overview', {
        ...reqParams,
        forceRefresh: Boolean(opts.forceRefresh)
      })) as InsightsOverviewResponse | undefined;

      if (disposed || seq !== requestSeq) return;
      if (!res || typeof res !== 'object') {
        throw new Error('服务端未返回有效洞察数据');
      }

      const nextDigest = computeOverviewRenderDigest(res);
      const canSkipDomRebuild = Boolean(
        overviewData &&
        !hasRenderedErrorBanner &&
        nextDigest &&
        nextDigest === lastRenderedDigest
      );

      overviewData = res;
      if (options.snapshotStore) {
        try {
          options.snapshotStore.set(snapshotKey, { data: res, savedAt: Date.now(), stale: false });
        } catch {
          // Fail-Open：忽略快照写入异常
        }
      }
      if (
        !selectedDate &&
        startDate &&
        endDate &&
        isValidDateKey(res.startDate) &&
        isValidDateKey(res.endDate)
      ) {
        startDate = res.startDate.trim();
        endDate = res.endDate.trim();
        if (!customDateHint.classList.contains('is-error')) {
          startDateInput.value = startDate;
          endDateInput.value = endDate;
        }
      }
      if (typeof res.page === 'number' && res.page >= 1) {
        page = res.page;
      }
      isLoading = false;
      isRefreshing = false;
      lastError = '';
      syncToolbarControls();
      if (!canSkipDomRebuild) {
        renderBody();
      }
    } catch (err: any) {
      if (disposed || seq !== requestSeq) return;
      isLoading = false;
      isRefreshing = false;
      lastError = String(err?.message || '请求异常');
      syncToolbarControls();
      renderBody();
    }
  }

  // SWR 秒开：重开面板时如命中同参数快照，首帧直接同步渲染并后台静默校对，彻底消除白屏转圈
  if (options.snapshotStore) {
    try {
      const initialKey = buildSnapshotKey(buildCurrentRequestParams());
      const cachedEntry = options.snapshotStore.get(initialKey);
      if (cachedEntry?.data && typeof cachedEntry.data === 'object' && cachedEntry.data.kpi) {
        overviewData = cachedEntry.data;
      }
    } catch {
      // Fail-Open：忽略快照读取异常
    }
  }

  syncToolbarControls();
  renderBody();
  void fetchOverview({ forceRefresh: false });

  return {
    refresh: (opts?: { forceRefresh?: boolean }) => fetchOverview(opts),
    setDefaultRange(range: InsightsRange) {
      if (disposed) return;
      const next = sanitizeRange(range);
      defaultRange = next;
      if (currentRange !== next) {
        currentRange = next;
        if (!startDate && !endDate && !selectedDate) {
          page = 1;
          syncToolbarControls();
          void fetchOverview({ forceRefresh: false });
        }
      }
    },
    rerender() {
      if (disposed) return;
      syncToolbarControls();
      renderBody();
    },
    unmount() {
      if (disposed) return;
      disposed = true;
      requestSeq += 1;
      hasRenderedErrorBanner = false;
      lastRenderedDigest = '';
      if (searchTimer !== null) {
        clearTimeout(searchTimer);
        searchTimer = null;
      }
      clearElement(container);
    }
  };
}
