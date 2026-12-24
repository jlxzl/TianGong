/**
 * 天工（TianGong）单会话「上下文」Tab 渲染组件
 * - 零第三方运行时依赖，仅使用标准 DOM API 与 textContent 构建全部界面
 * - 严格遵守安全与编码门禁：零动态 HTML 注入、零 emoji、UTF-8 无 BOM
 * - 调用 `insights.session` 与 `insights.stepDetail`，支持实时状态联动与文件预览回调
 */

import type {
  CacheDropAttribution,
  CommandExecutionItem,
  ContextBrowserStepSummary,
  ContextCategoryKey,
  ContextCategoryMeta,
  ContextCategoryTone,
  DeltaBaseMode,
  FileActivityItem,
  FileSortMode,
  InsightsEventType,
  InsightsHostCaller,
  InsightsSessionDeltaResponse,
  InsightsSessionHistoryResponse,
  InsightsSessionResponse,
  InsightsSettings,
  InsightsStepDetailResponse,
  LiveConversationSummary,
  PrefixSourceKind,
  PreviewDrawerRequest,
  SessionEventFlag,
  SessionGuardContextSnapshot,
  SessionHistoryPart,
  SessionTabBadgeState,
  SessionTabId,
  SessionTimelinePoint,
  SessionToolSummaryItem,
  TimelineGranularity,
  TimelineMode,
  TimelineOverlayMetric,
  ToolSortMode
} from './insights-types';
import { renderContextTreemap } from './context-treemap';
import { createRichTextViewer, renderHighlightedCode } from './context-rich-text';
import {
  computeReservedZone,
  renderMetricCurveOverlay,
  renderTimelineRibbon,
  renderTimingStrip
} from './context-timeline-viz';
import {
  formatCompactCount,
  formatExactInt,
  formatTokens,
  setNumberFormatMode
} from '../core/number-format.mjs';

export interface SessionContextViewOptions {
  callHost: InsightsHostCaller;
  conversationId: string;
  workspaceRoot?: string;
  initialGranularity?: TimelineGranularity;
  initialMode?: TimelineMode;
  overviewAutoSteps?: number;
  defaultDeltaBase?: DeltaBaseMode;
  defaultToolSort?: ToolSortMode;
  defaultFileSort?: FileSortMode;
  compactModal?: boolean;
  onOpenPreview?: (req: PreviewDrawerRequest) => void;
  onSwitchTab?: (tab: SessionTabId) => void;
  onBadgeUpdate?: (badge: Partial<SessionTabBadgeState>) => void;
}

export type ContextFocusSection = 'browser' | 'files' | 'commands' | 'events';

export interface SessionContextViewHandle {
  refresh: (opts?: { forceRefresh?: boolean }) => Promise<void>;
  setConversation: (conversationId: string, workspaceRoot?: string) => void;
  notifyLiveUpdate?: (live: LiveConversationSummary | null) => void;
  focusStep?: (stepIndex: number, section?: ContextFocusSection) => void;
  applySettings?: (settings: Partial<InsightsSettings>) => void;
  unmount: () => void;
}

type EventFilterKey = 'all' | InsightsEventType;
type BrowserViewMode = 'category' | 'dna' | 'treemap';
type TimelineViewMode = 'bars' | 'ribbon';
type AssistantFilterKey = 'all' | 'thinking' | 'tools' | 'answer';
type FileFilterKey = 'all' | 'read' | 'written' | 'searched' | 'images';
type CommandStatusFilterKey = 'all' | 'ok' | 'error' | 'slow' | 'background';
type CommandSortMode = 'latest' | 'slowest';

const SVG_NS = 'http://www.w3.org/2000/svg';

const CATEGORY_META_LIST: ReadonlyArray<ContextCategoryMeta> = [
  { key: 'prefixLocal', label: '本机规则与插件前缀', tone: 'indigo' },
  { key: 'prefixHost', label: '宿主内置底座', tone: 'slate' },
  { key: 'user', label: '用户消息', tone: 'blue' },
  { key: 'system', label: '系统注入', tone: 'amber' },
  { key: 'skills', label: '技能注入', tone: 'violet' },
  { key: 'thinking', label: '思考推理', tone: 'purple' },
  { key: 'answer', label: '助手回答', tone: 'emerald' },
  { key: 'tools', label: '工具调用与返回', tone: 'cyan' },
  { key: 'media', label: '图片附件', tone: 'rose' },
  { key: 'free', label: '剩余窗口', tone: 'muted' }
];

const STACKABLE_CATEGORY_KEYS: ReadonlyArray<ContextCategoryKey> = [
  'prefixLocal',
  'prefixHost',
  'user',
  'system',
  'skills',
  'thinking',
  'answer',
  'tools',
  'media'
];

const BROWSER_CATEGORY_KEYS: ReadonlyArray<ContextCategoryKey> = [
  'user',
  'system',
  'skills',
  'thinking',
  'answer',
  'tools',
  'media'
];

const CATEGORY_META_MAP: Record<ContextCategoryKey, ContextCategoryMeta> = {
  prefixLocal: CATEGORY_META_LIST[0],
  prefixHost: CATEGORY_META_LIST[1],
  user: CATEGORY_META_LIST[2],
  system: CATEGORY_META_LIST[3],
  skills: CATEGORY_META_LIST[4],
  thinking: CATEGORY_META_LIST[5],
  answer: CATEGORY_META_LIST[6],
  tools: CATEGORY_META_LIST[7],
  media: CATEGORY_META_LIST[8],
  free: CATEGORY_META_LIST[9]
};

const PREFIX_KIND_LABELS: Record<PrefixSourceKind, string> = {
  rule: '规则',
  skill: '技能',
  plugin: '插件',
  mcp: 'MCP'
};

const CHANGE_TYPE_LABELS: Record<'added' | 'modified' | 'removed', string> = {
  added: '新增',
  modified: '修改',
  removed: '移除'
};

const EVENT_FILTER_DEFS: ReadonlyArray<{ key: EventFilterKey; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'cache_drop', label: '缓存重建' },
  { key: 'compaction', label: '压缩' },
  { key: 'fork_branch', label: '会话分叉' },
  { key: 'model_switch', label: '模型切换' },
  { key: 'skill_load', label: '技能加载' },
  { key: 'subagent_spawn', label: '子代理' },
  { key: 'settings_change', label: '设置变更' },
  { key: 'prefix_change', label: '前缀变更' }
];

const GUARD_SIGNAL_LABELS: Record<string, string> = {
  command: '显式指令',
  intent: '意图识别',
  file_trail: '文件轨迹',
  swarm_blueprint: 'Swarm 蓝图',
  compaction: '压缩恢复'
};

function resolveGuardSignalLabel(channel: string, signal: string): string {
  if (channel === 'sculta_3d') {
    if (signal === 'command') return '/sculta-3d';
    if (signal === 'intent') return '3D 建模意图';
    if (signal === 'file_trail') return '.sculta 轨迹';
  } else if (channel === 'ui_craft') {
    if (signal === 'command') return '/ui-craft';
    if (signal === 'intent') return '前端意图';
    if (signal === 'file_trail') return '前端文件轨迹';
  }
  return GUARD_SIGNAL_LABELS[signal] || signal;
}

const GUARD_MODE_LABELS: Record<string, string> = {
  off: '已关闭',
  guidance_only: '仅规范引导',
  commit_only: '仅提交门禁',
  stop_only: '仅 Stop 门禁',
  audit_only: '仅静态扫描',
  inject_only: '仅自动唤醒',
  manual_only: '仅手动调用',
  default: '默认开启'
};

type SvgIconName =
  | 'refresh'
  | 'fleet'
  | 'chevronDown'
  | 'chevronRight'
  | 'close'
  | 'alert'
  | 'file'
  | 'image'
  | 'terminal'
  | 'zoomIn'
  | 'zoomOut'
  | 'copy'
  | 'search'
  | 'folder'
  | 'layers'
  | 'stats'
  | 'donut'
  | 'clock'
  | 'shield'
  | 'timeline'
  | 'browser'
  | 'events'
  | 'wrench';

const SVG_ICON_SHAPES: Record<SvgIconName, Array<{ tag: string; attrs: Record<string, string> }>> = {
  refresh: [
    { tag: 'path', attrs: { d: 'M13.5 3.5v3.5h-3.5' } },
    { tag: 'path', attrs: { d: 'M2.5 12.5v-3.5h3.5' } },
    { tag: 'path', attrs: { d: 'M3.2 6a5.5 5.5 0 0 1 9.3-1.8l1 1.3' } },
    { tag: 'path', attrs: { d: 'M12.8 10a5.5 5.5 0 0 1-9.3 1.8l-1-1.3' } }
  ],
  fleet: [
    { tag: 'circle', attrs: { cx: '8', cy: '3.5', r: '1.8' } },
    { tag: 'circle', attrs: { cx: '3.5', cy: '12', r: '1.8' } },
    { tag: 'circle', attrs: { cx: '12.5', cy: '12', r: '1.8' } },
    { tag: 'path', attrs: { d: 'M7 5L4.5 10.2' } },
    { tag: 'path', attrs: { d: 'M9 5l2.5 5.2' } }
  ],
  chevronDown: [
    { tag: 'polyline', attrs: { points: '4 6 8 10 12 6' } }
  ],
  chevronRight: [
    { tag: 'polyline', attrs: { points: '6 4 10 8 6 12' } }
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
  file: [
    { tag: 'path', attrs: { d: 'M4.5 2.5h4.5l3 3v8h-7.5z' } },
    { tag: 'polyline', attrs: { points: '9 2.5 9 5.5 12 5.5' } }
  ],
  image: [
    { tag: 'rect', attrs: { x: '2.5', y: '3', width: '11', height: '10', rx: '1.5' } },
    { tag: 'circle', attrs: { cx: '5.5', cy: '6.2', r: '1' } },
    { tag: 'polyline', attrs: { points: '3.5 11.5 6.5 8.5 9 10.5 10.8 9 13 11.5' } }
  ],
  terminal: [
    { tag: 'rect', attrs: { x: '2', y: '3', width: '12', height: '10', rx: '1.5' } },
    { tag: 'polyline', attrs: { points: '4.5 6.5 6.5 8 4.5 9.5' } },
    { tag: 'line', attrs: { x1: '8', y1: '9.5', x2: '11', y2: '9.5' } }
  ],
  zoomIn: [
    { tag: 'circle', attrs: { cx: '7', cy: '7', r: '4.5' } },
    { tag: 'line', attrs: { x1: '10.5', y1: '10.5', x2: '14', y2: '14' } },
    { tag: 'line', attrs: { x1: '7', y1: '5', x2: '7', y2: '9' } },
    { tag: 'line', attrs: { x1: '5', y1: '7', x2: '9', y2: '7' } }
  ],
  zoomOut: [
    { tag: 'circle', attrs: { cx: '7', cy: '7', r: '4.5' } },
    { tag: 'line', attrs: { x1: '10.5', y1: '10.5', x2: '14', y2: '14' } },
    { tag: 'line', attrs: { x1: '5', y1: '7', x2: '9', y2: '7' } }
  ],
  copy: [
    { tag: 'rect', attrs: { x: '5.5', y: '5.5', width: '8', height: '8', rx: '1.2' } },
    { tag: 'path', attrs: { d: 'M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2' } }
  ],
  search: [
    { tag: 'circle', attrs: { cx: '7', cy: '7', r: '4.5' } },
    { tag: 'line', attrs: { x1: '10.5', y1: '10.5', x2: '14', y2: '14' } }
  ],
  folder: [
    { tag: 'path', attrs: { d: 'M2.5 4a1.5 1.5 0 0 1 1.5-1.5h2.5l1.5 1.5h4.5a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5h-8.5a1.5 1.5 0 0 1-1.5-1.5z' } }
  ],
  layers: [
    { tag: 'polygon', attrs: { points: '8 2.5 13.5 5.5 8 8.5 2.5 5.5' } },
    { tag: 'polyline', attrs: { points: '2.5 8 8 11 13.5 8' } },
    { tag: 'polyline', attrs: { points: '2.5 10.5 8 13.5 13.5 10.5' } }
  ],
  stats: [
    { tag: 'rect', attrs: { x: '2.5', y: '2.5', width: '11', height: '11', rx: '1.8' } },
    { tag: 'line', attrs: { x1: '2.5', y1: '6.5', x2: '13.5', y2: '6.5' } },
    { tag: 'line', attrs: { x1: '8', y1: '6.5', x2: '8', y2: '13.5' } }
  ],
  donut: [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '5.5' } },
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '2.4' } }
  ],
  clock: [
    { tag: 'circle', attrs: { cx: '8', cy: '8', r: '5.6' } },
    { tag: 'polyline', attrs: { points: '8 4.8 8 8 10.4 9.6' } }
  ],
  shield: [
    { tag: 'path', attrs: { d: 'M8 2.3L13 4.2v3.6c0 2.9-2 5-5 5.9-3-.9-5-3-5-5.9V4.2Z' } }
  ],
  timeline: [
    { tag: 'line', attrs: { x1: '2.5', y1: '13', x2: '13.5', y2: '13' } },
    { tag: 'rect', attrs: { x: '3.5', y: '8', width: '2', height: '5', rx: '0.5' } },
    { tag: 'rect', attrs: { x: '7', y: '5', width: '2', height: '8', rx: '0.5' } },
    { tag: 'rect', attrs: { x: '10.5', y: '3', width: '2', height: '10', rx: '0.5' } }
  ],
  browser: [
    { tag: 'rect', attrs: { x: '2.5', y: '3', width: '11', height: '10', rx: '1.6' } },
    { tag: 'line', attrs: { x1: '2.5', y1: '6.2', x2: '13.5', y2: '6.2' } }
  ],
  events: [
    { tag: 'line', attrs: { x1: '4.5', y1: '4.5', x2: '13', y2: '4.5' } },
    { tag: 'line', attrs: { x1: '4.5', y1: '8', x2: '13', y2: '8' } },
    { tag: 'line', attrs: { x1: '4.5', y1: '11.5', x2: '13', y2: '11.5' } },
    { tag: 'circle', attrs: { cx: '2.6', cy: '4.5', r: '0.8' } },
    { tag: 'circle', attrs: { cx: '2.6', cy: '8', r: '0.8' } },
    { tag: 'circle', attrs: { cx: '2.6', cy: '11.5', r: '0.8' } }
  ],
  wrench: [
    { tag: 'path', attrs: { d: 'M10.2 3.2a3.2 3.2 0 0 0-3.8 4.4l-3.4 3.4a1.2 1.2 0 1 0 1.7 1.7l3.4-3.4a3.2 3.2 0 0 0 4.4-3.8l-1.8 1.8-1.5-1.5 1.8-1.8Z' } }
  ]
};

/* ============================================================================
 * 1. 纯工具与格式化函数
 * ============================================================================ */

function getOwnerDoc(node: Node): Document {
  return node.ownerDocument || document;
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

function createSvgEl(doc: Document, tag: string): Element {
  return typeof doc.createElementNS === 'function'
    ? doc.createElementNS(SVG_NS, tag)
    : doc.createElement(tag);
}

interface CompactDonutSlice {
  label: string;
  value: number;
  valueText: string;
  color: string;
}

function createCompactDonut(
  doc: Document,
  slices: readonly CompactDonutSlice[],
  centerMain: string,
  centerSub: string
): HTMLElement {
  const wrap = createEl(doc, 'div', 'tg-ctx-donut-wrap');
  const box = createEl(doc, 'div', 'tg-ctx-donut-box');
  const total = slices.reduce((sum, s) => sum + Math.max(0, s.value), 0);

  const svg = createSvgEl(doc, 'svg');
  svg.setAttribute('class', 'tg-ctx-donut-svg');
  svg.setAttribute('viewBox', '0 0 104 104');
  svg.setAttribute('aria-hidden', 'true');

  const r = 40;
  const c = 2 * Math.PI * r;
  const track = createSvgEl(doc, 'circle');
  track.setAttribute('class', 'tg-ctx-donut-track');
  track.setAttribute('cx', '52');
  track.setAttribute('cy', '52');
  track.setAttribute('r', String(r));
  svg.appendChild(track);

  if (total > 0) {
    let offset = 0;
    for (const s of slices) {
      const val = Math.max(0, s.value);
      if (val <= 0) continue;
      const segLen = Math.max(1.2, (val / total) * c);
      const arc = createSvgEl(doc, 'circle');
      arc.setAttribute('class', 'tg-ctx-donut-arc');
      arc.setAttribute('cx', '52');
      arc.setAttribute('cy', '52');
      arc.setAttribute('r', String(r));
      arc.setAttribute('stroke', s.color);
      arc.setAttribute('stroke-dasharray', `${segLen.toFixed(2)} ${c.toFixed(2)}`);
      arc.setAttribute('stroke-dashoffset', `${(-offset).toFixed(2)}`);
      arc.setAttribute('transform', 'rotate(-90 52 52)');
      svg.appendChild(arc);
      offset += segLen;
    }
  }

  const center = createEl(doc, 'div', 'tg-ctx-donut-center');
  center.appendChild(createEl(doc, 'strong', 'tg-ctx-donut-total', centerMain));
  center.appendChild(createEl(doc, 'span', 'tg-ctx-donut-sub', centerSub));
  box.appendChild(svg);
  box.appendChild(center);
  wrap.appendChild(box);

  const legend = createEl(doc, 'div', 'tg-ctx-donut-legend');
  for (const s of slices) {
    const val = Math.max(0, s.value);
    const pct = total > 0 ? ((val / total) * 100).toFixed(1) : '0.0';
    const item = createEl(doc, 'div', 'tg-ctx-donut-item');
    const top = createEl(doc, 'div', 'tg-ctx-donut-item-top');
    const key = createEl(doc, 'span', 'tg-ctx-donut-key');
    const dot = createEl(doc, 'span', 'tg-ctx-donut-dot');
    dot.style.backgroundColor = s.color;
    key.appendChild(dot);
    key.appendChild(createEl(doc, 'span', 'tg-ctx-donut-label', s.label));
    top.appendChild(key);
    top.appendChild(createEl(doc, 'span', 'tg-ctx-donut-pct', `${pct}%`));
    item.appendChild(top);
    item.appendChild(createEl(doc, 'span', 'tg-ctx-donut-val', s.valueText));
    legend.appendChild(item);
  }
  wrap.appendChild(legend);
  return wrap;
}

function createIconSpan(doc: Document, name: SvgIconName): HTMLSpanElement {
  const wrap = createEl(doc, 'span', 'tg-ctx-icon');
  wrap.setAttribute('aria-hidden', 'true');
  const svg = typeof doc.createElementNS === 'function'
    ? doc.createElementNS(SVG_NS, 'svg')
    : doc.createElement('svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');

  const shapes = SVG_ICON_SHAPES[name] || [];
  for (const s of shapes) {
    const child = typeof doc.createElementNS === 'function'
      ? doc.createElementNS(SVG_NS, s.tag)
      : doc.createElement(s.tag);
    for (const [k, v] of Object.entries(s.attrs)) {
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

function formatMilestoneDisplayLabel(
  pt: SessionTimelinePoint,
  ms: { kind: string; label: string }
): string {
  if (ms.kind === 'largest_growth' && typeof pt.deltaCtxTokens === 'number' && pt.deltaCtxTokens > 0) {
    return `净增长最多 (+${formatTokens(pt.deltaCtxTokens)})`;
  }
  return ms.label;
}

function formatSummaryLineDisplay(
  pt: SessionTimelinePoint,
  line: string,
  index: number
): string {
  if (index === 1 && line.startsWith('In:')) {
    const deltaSign = pt.deltaCtxTokens >= 0 ? '+' : '';
    return `In: ${formatCompactCount(pt.totalCtxTokens)} (cache ${pt.cacheHitRatePct ?? 0}%, ${deltaSign}${formatCompactCount(pt.deltaCtxTokens)})`;
  }
  return line;
}

function formatUsd(raw: unknown): string {
  const n = Math.max(0, toSafeNum(raw, 0));
  if (n === 0) return '$0.0000';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  if (n < 1) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}

function formatDuration(rawMs: unknown): string {
  if (rawMs === null || rawMs === undefined) return '--';
  const ms = Number(rawMs);
  if (!Number.isFinite(ms) || ms < 0) return '--';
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

function formatBytes(raw: unknown): string {
  const bytes = Math.max(0, toSafeNum(raw, 0));
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTime(tsMs: number | null | undefined): string {
  if (typeof tsMs !== 'number' || !Number.isFinite(tsMs) || tsMs <= 0) return '--';
  try {
    const d = new Date(tsMs);
    const pad = (x: number) => String(x).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return '--';
  }
}

function formatDateTime(tsMs: number | null | undefined): string {
  if (typeof tsMs !== 'number' || !Number.isFinite(tsMs) || tsMs <= 0) return '--';
  try {
    const d = new Date(tsMs);
    const pad = (x: number) => String(x).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return '--';
  }
}

function toneClass(tone: ContextCategoryTone | undefined): string {
  return `tg-ctx-tone-${tone || 'slate'}`;
}

function getCategoryMeta(key: string): ContextCategoryMeta {
  return CATEGORY_META_MAP[key as ContextCategoryKey] || CATEGORY_META_MAP.system;
}

function normalizeOverviewAutoSteps(val: unknown): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return 200;
  return val <= 0 ? 0 : Math.floor(val);
}

function normalizeDeltaBaseMode(val: unknown): DeltaBaseMode {
  return val === 'step' ? 'step' : 'turn';
}

function normalizeToolSortMode(val: unknown): ToolSortMode {
  return val === 'count' || val === 'name' ? val : 'size';
}

function normalizeFileSortMode(val: unknown): FileSortMode {
  return val === 'lines' || val === 'latest' || val === 'path' || val === 'name' ? val : 'count';
}

function getToolSourceClass(source: string): string {
  const s = String(source || '');
  if (s.startsWith('插件:')) return 'tg-ctx-tool-src-plugin';
  if (s.startsWith('MCP:')) return 'tg-ctx-tool-src-mcp';
  return 'tg-ctx-tool-src-builtin';
}

function renderMarkdownForViewer(doc: Document, sourceText: string): HTMLElement {
  const mdBox = createEl(doc, 'div', 'tg-ctx-md');
  renderSafeMarkdown(doc, mdBox, sourceText);
  return mdBox;
}

function safeScrollTarget(el: HTMLElement | null | undefined): void {
  if (!el || typeof el.scrollIntoView !== 'function') return;
  try {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  } catch {
    try {
      el.scrollIntoView();
    } catch {
      // 忽略受限容器异常
    }
  }
}

function copyTextSilently(text: string, btn?: HTMLButtonElement): void {
  const nav = typeof navigator !== 'undefined' ? navigator : null;
  if (!nav || !nav.clipboard || typeof nav.clipboard.writeText !== 'function') {
    return;
  }
  void nav.clipboard.writeText(text).then(() => {
    if (!btn) return;
    const prev = btn.textContent;
    btn.textContent = '已复制';
    setTimeout(() => {
      if (btn.isConnected !== false) {
        btn.textContent = prev || '复制';
      }
    }, 1200);
  }).catch(() => {});
}

/* ============================================================================
 * 2. 安全纯 DOM Markdown 块级渲染器（严禁任何 HTML 字符串注入）
 * ============================================================================ */

function isSafeLinkHref(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  return /^(?:https?:\/\/|mailto:)/i.test(trimmed);
}

function appendInlineMarkdown(doc: Document, parent: Node, line: string): void {
  const len = line.length;
  let pos = 0;
  let textBuf = '';

  const flushText = () => {
    if (textBuf) {
      parent.appendChild(doc.createTextNode(textBuf));
      textBuf = '';
    }
  };

  while (pos < len) {
    const ch = line[pos];

    // 行内代码 `...`
    if (ch === '`') {
      const endTick = line.indexOf('`', pos + 1);
      if (endTick > pos + 1) {
        flushText();
        const codeEl = doc.createElement('code');
        codeEl.textContent = line.slice(pos + 1, endTick);
        parent.appendChild(codeEl);
        pos = endTick + 1;
        continue;
      }
    }

    // 加粗 **...**
    if (ch === '*' && line[pos + 1] === '*') {
      const endBold = line.indexOf('**', pos + 2);
      if (endBold > pos + 2) {
        flushText();
        const strong = doc.createElement('strong');
        appendInlineMarkdown(doc, strong, line.slice(pos + 2, endBold));
        parent.appendChild(strong);
        pos = endBold + 2;
        continue;
      }
    }

    // 斜体 *...*
    if (ch === '*' && line[pos + 1] !== '*' && line[pos + 1] !== ' ') {
      const endEm = line.indexOf('*', pos + 1);
      if (endEm > pos + 1 && line[endEm - 1] !== ' ') {
        flushText();
        const em = doc.createElement('em');
        em.textContent = line.slice(pos + 1, endEm);
        parent.appendChild(em);
        pos = endEm + 1;
        continue;
      }
    }

    // 链接 [label](url)
    if (ch === '[') {
      const closeBracket = line.indexOf(']', pos + 1);
      if (closeBracket > pos + 1 && line[closeBracket + 1] === '(') {
        const closeParen = line.indexOf(')', closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          const label = line.slice(pos + 1, closeBracket);
          const url = line.slice(closeBracket + 2, closeParen).trim();
          flushText();
          if (isSafeLinkHref(url)) {
            const a = doc.createElement('a');
            a.setAttribute('href', url);
            a.setAttribute('target', '_blank');
            a.setAttribute('rel', 'noopener noreferrer');
            a.textContent = label;
            parent.appendChild(a);
          } else {
            parent.appendChild(doc.createTextNode(label));
          }
          pos = closeParen + 1;
          continue;
        }
      }
    }

    textBuf += ch;
    pos += 1;
  }

  flushText();
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparatorLine(line: string): boolean {
  const t = line.trim();
  if (!t.includes('-')) return false;
  return /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?$/.test(t);
}

function renderSafeMarkdown(doc: Document, container: HTMLElement, sourceText: string): void {
  clearElement(container);
  const normalized = String(sourceText || '').replace(/\r\n/g, '\n');
  if (!normalized.trim()) {
    container.appendChild(createEl(doc, 'p', 'tg-ctx-card-sub', '无正文内容'));
    return;
  }

  const lines = normalized.split('\n');
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // 围栏代码块
    const fenceMatch = trimmed.match(/^(```+|~~~+)(.*)$/);
    if (fenceMatch) {
      const fenceMarker = fenceMatch[1].slice(0, 3);
      const lang = fenceMatch[2].trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith(fenceMarker)) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const pre = doc.createElement('pre');
      const code = doc.createElement('code');
      if (lang) code.setAttribute('data-lang', lang);
      code.textContent = codeLines.join('\n');
      pre.appendChild(code);
      container.appendChild(pre);
      continue;
    }

    // 水平分割线
    if (/^(?:---+|===+|\*\*\*+)$/.test(trimmed)) {
      container.appendChild(doc.createElement('hr'));
      i += 1;
      continue;
    }

    // 标题 #..######
    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6;
      const hTag = (`h${level}`) as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
      const hEl = doc.createElement(hTag);
      appendInlineMarkdown(doc, hEl, headingMatch[2]);
      container.appendChild(hEl);
      i += 1;
      continue;
    }

    // 引用块
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      const bq = doc.createElement('blockquote');
      const p = doc.createElement('p');
      appendInlineMarkdown(doc, p, quoteLines.join(' '));
      bq.appendChild(p);
      container.appendChild(bq);
      continue;
    }

    // 表格
    if (line.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const headers = splitTableRow(line);
      const table = doc.createElement('table');
      const thead = doc.createElement('thead');
      const headTr = doc.createElement('tr');
      for (const h of headers) {
        const th = doc.createElement('th');
        appendInlineMarkdown(doc, th, h);
        headTr.appendChild(th);
      }
      thead.appendChild(headTr);
      table.appendChild(thead);

      const tbody = doc.createElement('tbody');
      i += 2;
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        const cells = splitTableRow(lines[i]);
        const tr = doc.createElement('tr');
        for (let c = 0; c < headers.length; c++) {
          const td = doc.createElement('td');
          appendInlineMarkdown(doc, td, cells[c] ?? '');
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
        i += 1;
      }
      table.appendChild(tbody);
      container.appendChild(table);
      continue;
    }

    // 无序列表
    if (/^\s*[-*+]\s+/.test(line)) {
      const ul = doc.createElement('ul');
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const li = doc.createElement('li');
        appendInlineMarkdown(doc, li, lines[i].replace(/^\s*[-*+]\s+/, ''));
        ul.appendChild(li);
        i += 1;
      }
      container.appendChild(ul);
      continue;
    }

    // 有序列表
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const ol = doc.createElement('ol');
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        const li = doc.createElement('li');
        appendInlineMarkdown(doc, li, lines[i].replace(/^\s*\d+[.)]\s+/, ''));
        ol.appendChild(li);
        i += 1;
      }
      container.appendChild(ol);
      continue;
    }

    // 普通段落
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lines[i];
      const curTrim = cur.trim();
      if (
        !curTrim ||
        /^(```+|~~~+)/.test(curTrim) ||
        /^#{1,6}\s+/.test(curTrim) ||
        curTrim.startsWith('>') ||
        /^(?:---+|===+|\*\*\*+)$/.test(curTrim) ||
        /^\s*[-*+]\s+/.test(cur) ||
        /^\s*\d+[.)]\s+/.test(cur) ||
        (cur.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(curTrim);
      i += 1;
    }
    const p = doc.createElement('p');
    appendInlineMarkdown(doc, p, paraLines.join(' '));
    container.appendChild(p);
  }
}

/* ============================================================================
 * 3. 主挂载工厂函数
 * ============================================================================ */

export function mountSessionContextView(
  container: HTMLElement,
  options: SessionContextViewOptions
): SessionContextViewHandle {
  const doc = getOwnerDoc(container);

  let unmounted = false;
  let currentConversationId = String(options.conversationId || '').trim();
  let currentWorkspaceRoot = String(options.workspaceRoot || '').trim();
  let currentGranularity: TimelineGranularity = options.initialGranularity === 'step' ? 'step' : 'turn';
  let currentMode: TimelineMode = options.initialMode === 'delta' ? 'delta' : 'total';
  let overviewAutoSteps = normalizeOverviewAutoSteps(options.overviewAutoSteps);
  let deltaBaseMode: DeltaBaseMode = normalizeDeltaBaseMode(options.defaultDeltaBase);
  let toolSortMode: ToolSortMode = normalizeToolSortMode(options.defaultToolSort);
  let fileSortMode: FileSortMode = normalizeFileSortMode(options.defaultFileSort);

  let requestSeq = 0;
  let conversationEpoch = 0;
  let historyEpoch = 0;
  let isLoading = false;
  let isRefreshing = false;
  let lastError = '';
  let sessionData: InsightsSessionResponse | null = null;
  let liveSummary: LiveConversationSummary | null = null;
  let liveRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let lastLiveRefreshAt = 0;
  let highlightTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingFocus: { stepIndex: number; section?: ContextFocusSection } | null = null;

  // 时间线交互状态
  let zoomFit = true;
  let zoomLevel = 1;
  let pinnedPointIndex: number | null = null;
  let timelineViewMode: TimelineViewMode = 'bars';
  let ribbonUserOverridden = false;
  let overlayMetric: TimelineOverlayMetric = 'none';
  let timelineRestoreFocusOnCol = false;
  let timelineRestoreFocusOnRibbon = false;

  // 事件筛选与高亮状态（归因文件明细默认折叠）
  let eventFilter: EventFilterKey = 'all';
  let highlightedEventStepIndex: number | null = null;
  let expandedEventAttributions = new Set<string>();

  // 上下文浏览器交互状态（对齐 dsh-context：7 大分类默认全部折叠）
  let browserMode: BrowserViewMode = 'category';
  let activeTreemapCategory: ContextCategoryKey | null = null;
  let assistantFilter: AssistantFilterKey = 'all';
  let browserSearchQuery = '';
  let browserVisibleLimit = 200;
  let collapsedCategories = new Set<ContextCategoryKey>(BROWSER_CATEGORY_KEYS);
  let expandedSteps = new Set<number>();
  let stepDetailsCache = new Map<string, InsightsStepDetailResponse>();
  let stepLoadingSet = new Set<number>();
  let stepFullLoadingSet = new Set<number>();
  let stepErrorMap = new Map<number, string>();
  let highlightedStepIndex: number | null = null;
  let stepRowElements = new Map<number, HTMLElement>();
  let browserHoverPreviewBar: HTMLElement | null = null;

  // 统计账本中工具参数详情默认折叠
  let toolDetailsExpanded = false;

  // 历史步快照与基准 Delta Diff 状态
  let snapshotSeq: number | null = null;
  let customBaseSeq: number | null = null;
  let deltaData: InsightsSessionDeltaResponse | null = null;
  let deltaLoading = false;
  let deltaError = '';
  let deltaReqSeq = 0;

  // 游标分页状态（对接 4MB 预算守卫）
  let loadingHistoryParts = new Set<SessionHistoryPart>();
  let historyErrorMap = new Map<SessionHistoryPart, string>();
  let historyExhaustedParts = new Set<SessionHistoryPart>();
  let historyNextBeforeMap = new Map<SessionHistoryPart, number | null>();
  let focusNoticeMap = new Map<ContextFocusSection, { stepIndex: number; inEarlierPage: boolean }>();

  // 构成条折叠状态（前缀说明、文件明细、宿主原生分布均默认折叠）
  let prefixExplainExpanded = false;
  let prefixFilesExpanded = false;
  let nativeBreakdownExpanded = false;

  // 文件活动交互状态
  let fileFilter: FileFilterKey = 'all';
  let fileSearchQuery = '';
  let expandedFilePaths = new Set<string>();
  let highlightedFilePath: string | null = null;
  let fileRowElements = new Map<string, HTMLElement>();

  // 命令执行交互状态
  let selectedProgram: string | null = null;
  let commandStatusFilter: CommandStatusFilterKey = 'all';
  let commandSortMode: CommandSortMode = 'latest';
  let commandSearchQuery = '';
  let expandedCommands = new Set<string>();
  let highlightedCommandKey: string | null = null;
  let commandRowElements = new Map<string, HTMLElement>();

  const isCompactModal = Boolean(options.compactModal);
  let mainHeightObserver: ResizeObserver | null = null;

  // 根 DOM 槽位（5 行 Bento 网格，严格对标 dsh-context）
  clearElement(container);
  const root = createEl(doc, 'div', `tg-ctx-root ${isCompactModal ? 'tg-ctx-is-modal' : ''}`.trim());
  root.setAttribute('data-tiangong-view', 'session-context');
  container.appendChild(root);

  const headerSlot = createEl(doc, 'div', 'tg-ctx-slot-header');
  const healthSlot = createEl(doc, 'div', 'tg-ctx-slot-health');
  const bodySlot = createEl(doc, 'div', 'tg-ctx-bento-body');

  let contentMounted = false;
  const warnSlot = createEl(doc, 'div');
  const guardSlot = createEl(doc, 'div', 'tg-ctx-slot-guard');
  guardSlot.hidden = true;
  const ledgerSlot = createEl(doc, 'div', 'tg-ctx-bento-col tg-ctx-bento-ledger');
  const tokensStatSlot = createEl(doc, 'div', 'tg-ctx-bento-col');
  const timingStatSlot = createEl(doc, 'div', 'tg-ctx-bento-col');
  const compositionSlot = createEl(doc, 'div');
  const timelineSlot = createEl(doc, 'div');
  const eventsSlot = createEl(doc, 'div', 'tg-ctx-bento-col');
  const browserSlot = createEl(doc, 'div', 'tg-ctx-bento-col tg-ctx-bento-browser');
  const filesSlot = createEl(doc, 'div', 'tg-ctx-bento-col');
  const commandsSlot = createEl(doc, 'div');

  const leftMainCol = createEl(doc, 'div', 'tg-ctx-bento-col tg-ctx-bento-main-left');
  leftMainCol.appendChild(compositionSlot);
  leftMainCol.appendChild(timelineSlot);

  root.appendChild(bodySlot);

  interface SearchFocusSnapshot {
    searchKey: string;
    selStart: number | null;
    selEnd: number | null;
  }

  function getActiveElement(): Element | null {
    try {
      const rootNode = typeof root.getRootNode === 'function'
        ? (root.getRootNode() as { activeElement?: Element | null } | null)
        : null;
      if (rootNode && 'activeElement' in rootNode && rootNode.activeElement !== undefined) {
        return rootNode.activeElement;
      }
    } catch {
      // 忽略受限环境异常
    }
    return (doc as unknown as { activeElement?: Element | null })?.activeElement ?? null;
  }

  function isNodeInside(parent: Node, target: Node | null): boolean {
    if (!target) return false;
    if (target === parent) return true;
    if (typeof (parent as HTMLElement).contains === 'function') {
      try {
        return (parent as HTMLElement).contains(target);
      } catch {
        // 忽略异常回退父链检查
      }
    }
    let cur: Node | null = target;
    while (cur) {
      if (cur === parent) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  function captureSlotSearchFocus(slot: HTMLElement): SearchFocusSnapshot | null {
    const active = getActiveElement() as HTMLInputElement | null;
    if (!active || !isNodeInside(slot, active as unknown as Node)) return null;
    const searchKey = typeof active.getAttribute === 'function' ? active.getAttribute('data-tg-search-key') : null;
    if (!searchKey) return null;
    return {
      searchKey,
      selStart: typeof active.selectionStart === 'number' ? active.selectionStart : null,
      selEnd: typeof active.selectionEnd === 'number' ? active.selectionEnd : null
    };
  }

  function restoreSlotSearchFocus(slot: HTMLElement, snap: SearchFocusSnapshot | null): void {
    if (!snap || typeof slot.querySelector !== 'function') return;
    const nextInput = (slot.querySelector(`input[data-tg-search-key="${snap.searchKey}"]`) ||
      slot.querySelector('input[type="search"]')) as HTMLInputElement | null;
    if (!nextInput || typeof nextInput.focus !== 'function') return;
    try {
      nextInput.focus();
      const len = nextInput.value.length;
      const start = snap.selStart !== null ? Math.max(0, Math.min(snap.selStart, len)) : len;
      const end = snap.selEnd !== null ? Math.max(start, Math.min(snap.selEnd, len)) : start;
      if (typeof nextInput.setSelectionRange === 'function') {
        nextInput.setSelectionRange(start, end);
      }
    } catch {
      // 忽略非文本选区环境异常
    }
  }

  function createSearchInput(
    slot: HTMLElement,
    placeholder: string,
    widthPx: number,
    value: string,
    onApply: (nextVal: string) => void,
    searchKey = 'default'
  ): HTMLInputElement {
    const input = createEl(doc, 'input', 'tg-ctx-input');
    input.setAttribute('type', 'search');
    input.type = 'search';
    input.setAttribute('data-tg-search-key', searchKey);
    input.setAttribute('placeholder', placeholder);
    input.placeholder = placeholder;
    input.value = value;
    input.style.width = `${widthPx}px`;
    let composing = false;
    const applyAndKeepFocus = () => {
      const selStart = typeof input.selectionStart === 'number' ? input.selectionStart : null;
      const selEnd = typeof input.selectionEnd === 'number' ? input.selectionEnd : null;
      onApply(input.value);
      const nextInput = typeof slot.querySelector === 'function'
        ? ((slot.querySelector(`input[data-tg-search-key="${searchKey}"]`) ||
            slot.querySelector('input[type="search"]')) as HTMLInputElement | null)
        : null;
      if (nextInput && typeof nextInput.focus === 'function') {
        nextInput.focus();
        const len = nextInput.value.length;
        const start = selStart !== null ? Math.max(0, Math.min(selStart, len)) : len;
        const end = selEnd !== null ? Math.max(start, Math.min(selEnd, len)) : start;
        try {
          if (typeof nextInput.setSelectionRange === 'function') {
            nextInput.setSelectionRange(start, end);
          }
        } catch {
          // 忽略非文本选区环境异常
        }
      }
    };
    input.addEventListener('compositionstart', () => {
      composing = true;
    });
    input.addEventListener('compositionend', () => {
      composing = false;
      applyAndKeepFocus();
    });
    input.addEventListener('input', () => {
      if (composing) return;
      applyAndKeepFocus();
    });
    return input;
  }

  function resetSessionViewState(): void {
    historyEpoch += 1;
    pinnedPointIndex = null;
    timelineViewMode = 'bars';
    ribbonUserOverridden = false;
    timelineRestoreFocusOnCol = false;
    timelineRestoreFocusOnRibbon = false;
    eventFilter = 'all';
    highlightedEventStepIndex = null;
    expandedEventAttributions.clear();
    activeTreemapCategory = null;
    assistantFilter = 'all';
    browserSearchQuery = '';
    browserVisibleLimit = 200;
    collapsedCategories = new Set<ContextCategoryKey>(BROWSER_CATEGORY_KEYS);
    toolDetailsExpanded = false;
    prefixExplainExpanded = false;
    prefixFilesExpanded = false;
    nativeBreakdownExpanded = false;
    expandedSteps = new Set<number>();
    stepDetailsCache = new Map<string, InsightsStepDetailResponse>();
    stepLoadingSet = new Set<number>();
    stepFullLoadingSet = new Set<number>();
    stepErrorMap = new Map<number, string>();
    highlightedStepIndex = null;
    stepRowElements = new Map<number, HTMLElement>();
    browserHoverPreviewBar = null;
    snapshotSeq = null;
    customBaseSeq = null;
    deltaData = null;
    deltaLoading = false;
    deltaError = '';
    deltaReqSeq += 1;
    loadingHistoryParts.clear();
    historyErrorMap = new Map<SessionHistoryPart, string>();
    historyExhaustedParts = new Set<SessionHistoryPart>();
    historyNextBeforeMap = new Map<SessionHistoryPart, number | null>();
    focusNoticeMap.clear();
    prefixFilesExpanded = false;
    nativeBreakdownExpanded = false;
    fileFilter = 'all';
    fileSearchQuery = '';
    expandedFilePaths = new Set<string>();
    highlightedFilePath = null;
    fileRowElements = new Map<string, HTMLElement>();
    selectedProgram = null;
    commandStatusFilter = 'all';
    commandSearchQuery = '';
    expandedCommands = new Set<string>();
    highlightedCommandKey = null;
    commandRowElements = new Map<string, HTMLElement>();
  }

  function getResolvedWorkspaceRoot(): string {
    if (currentWorkspaceRoot) return currentWorkspaceRoot;
    return sessionData?.meta?.workspacePath || '';
  }

  function emitBadgeUpdate(res: InsightsSessionResponse): void {
    if (typeof options.onBadgeUpdate !== 'function') return;
    options.onBadgeUpdate({
      conversationId: res.meta?.conversationId || currentConversationId,
      ctxFillPct: res.composition?.fillPct ?? null,
      cacheHitRatePct: res.stats?.cacheHitRatePct ?? null,
      hasUnexpectedDrop: (res.stats?.unexpectedDrops ?? 0) > 0
    });
  }

  /* --------------------------------------------------------------------------
   * 3.1 标题栏渲染
   * -------------------------------------------------------------------------- */
  function renderHeader(): void {
    clearElement(headerSlot);
    const meta = sessionData?.meta;
    const header = createEl(doc, 'section', 'tg-ctx-card tg-ctx-header');

    const titleHead = createEl(doc, 'div', 'tg-ctx-card-head');
    const titleLeft = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
    const isLiveRunning = Boolean(
      (liveSummary && liveSummary.conversationId === currentConversationId && liveSummary.isRunning) ||
      meta?.isRunning
    );
    if (isLiveRunning) {
      const dot = createEl(doc, 'span', 'tg-ctx-live-dot');
      dot.setAttribute('title', '会话运行中');
      titleLeft.appendChild(dot);
    } else {
      titleLeft.appendChild(createIconSpan(doc, 'layers'));
    }
    const titleText =
      (liveSummary && liveSummary.conversationId === currentConversationId && liveSummary.title) ||
      meta?.title ||
      currentConversationId ||
      '未选择会话';
    const titleEl = createEl(doc, 'h2', 'tg-ctx-title', titleText);
    titleEl.setAttribute('title', titleText);
    titleLeft.appendChild(titleEl);
    titleHead.appendChild(titleLeft);

    const actions = createEl(doc, 'div', 'tg-ctx-header-actions');
    const childCount = meta?.childCount ?? 0;
    const fleetBtn = createEl(
      doc,
      'button',
      `tg-ctx-btn tg-ctx-btn-sm ${childCount > 0 ? 'tg-ctx-btn-primary' : ''}`.trim()
    );
    fleetBtn.type = 'button';
    fleetBtn.appendChild(createIconSpan(doc, 'fleet'));
    fleetBtn.appendChild(doc.createTextNode(childCount > 0 ? `编队(${childCount})` : '编队'));
    fleetBtn.setAttribute('title', '切换到当前会话的多 Agent 编队视图');
    fleetBtn.addEventListener('click', () => {
      options.onSwitchTab?.('fleet');
    });
    actions.appendChild(fleetBtn);

    const refreshBtn = createEl(
      doc,
      'button',
      `tg-ctx-btn tg-ctx-btn-sm ${isRefreshing ? 'tg-ctx-spinning' : ''}`.trim()
    );
    refreshBtn.type = 'button';
    refreshBtn.disabled = isLoading || isRefreshing || !currentConversationId;
    refreshBtn.appendChild(createIconSpan(doc, 'refresh'));
    refreshBtn.appendChild(doc.createTextNode(isRefreshing ? '扫描中' : '刷新'));
    refreshBtn.setAttribute('title', '强制重新扫描会话数据库与本地日志');
    refreshBtn.addEventListener('click', () => {
      void refresh({ forceRefresh: true });
    });
    actions.appendChild(refreshBtn);
    titleHead.appendChild(actions);
    header.appendChild(titleHead);

    const infoList = createEl(doc, 'div', 'tg-ctx-side-kv-list');
    const addKv = (k: string, v: string, extraCls = '', titleVal = '') => {
      const row = createEl(doc, 'div', 'tg-ctx-side-kv');
      row.appendChild(createEl(doc, 'span', 'tg-ctx-side-k', k));
      const vEl = createEl(doc, 'span', `tg-ctx-side-v ${extraCls}`.trim(), v);
      if (titleVal) vEl.setAttribute('title', titleVal);
      row.appendChild(vEl);
      infoList.appendChild(row);
    };

    if (meta?.modelLabel || meta?.model) {
      addKv('模型', meta.modelLabel || meta.model, 'tg-ctx-mono', meta.model || meta.modelLabel);
    }
    const wsDisplay = meta?.workspacePath || currentWorkspaceRoot || '';
    if (wsDisplay) {
      const label = meta?.workspaceName ? `${meta.workspaceName} (${wsDisplay})` : wsDisplay;
      addKv('工作区', label, 'tg-ctx-ws-path', wsDisplay);
    }
    if (meta?.lastActiveMs) {
      addKv('活跃', formatDateTime(meta.lastActiveMs), 'tg-ctx-num');
    }
    if (sessionData?.stats) {
      addKv(
        '进度',
        `${formatExactInt(sessionData.stats.turnsCount)} 轮 · ${formatExactInt(sessionData.stats.stepsCount)} 步`,
        'tg-ctx-num'
      );
    }
    if (meta?.isChild) {
      if (meta.isWorkflowAgent) {
        addKv('角色', meta.workflowRole ? `工作流代理: ${meta.workflowRole}` : '工作流代理');
      } else {
        addKv('角色', meta.agentName ? `子代理: ${meta.agentName}` : '子代理会话');
      }
      if (meta.parentConversationId) {
        addKv('所属父会话', meta.parentConversationId.slice(0, 8), 'tg-ctx-mono', meta.parentConversationId);
      }
    }
    if (meta?.isForked) {
      const parentTag = meta.forkParentConversationId ? meta.forkParentConversationId.slice(0, 8) : '父会话';
      const inheritedSteps = sessionData?.stats?.inheritedStepsCount ?? (
        typeof meta.forkAtStepIndex === 'number' && meta.forkAtStepIndex >= 0 ? meta.forkAtStepIndex + 1 : 0
      );
      addKv(
        '分叉来源',
        `自 ${parentTag} 分叉（前 ${formatExactInt(inheritedSteps)} 步继承前缀不重复计费）`,
        'tg-ctx-mono',
        meta.forkParentConversationId || '会话分叉分支'
      );
    }
    if (sessionData && sessionData.found) {
      const av = sessionData.available;
      if (av && (!av.hasDb || !av.hasTranscript)) {
        const tags: string[] = [];
        if (!av.hasDb) tags.push('无会话库');
        if (!av.hasTranscript) tags.push('无对话日志');
        addKv('数据源', tags.join(' / '), 'tg-ctx-text-warn');
      }
    }
    header.appendChild(infoList);
    headerSlot.appendChild(header);
  }

  function renderHealthCard(): void {
    clearElement(healthSlot);
    if (!sessionData || !sessionData.stats) return;
    const stats = sessionData.stats;
    const events = sessionData.events || [];
    const dropEvents = events.filter((e) => e.type === 'cache_drop');
    const latestDrop = dropEvents.length > 0 ? dropEvents[dropEvents.length - 1] : null;

    const card = createEl(doc, 'section', 'tg-ctx-card tg-ctx-health-card');
    const head = createEl(doc, 'div', 'tg-ctx-card-head');
    const titleWrap = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
    titleWrap.appendChild(createIconSpan(doc, 'shield'));
    titleWrap.appendChild(createEl(doc, 'h3', 'tg-ctx-card-title', '缓存健康速览'));
    head.appendChild(titleWrap);

    const hitPct = stats.cacheHitRatePct;
    const hitClass = hitPct === null
      ? ''
      : (hitPct >= 75 ? 'is-ok' : (hitPct >= 35 ? 'is-warn' : 'is-danger'));
    head.appendChild(
      createEl(
        doc,
        'span',
        `tg-ctx-badge ${hitClass}`.trim(),
        hitPct !== null ? `${hitPct.toFixed(1)}%` : '--'
      )
    );
    card.appendChild(head);

    const body = createEl(doc, 'div', 'tg-ctx-health-body');
    if (stats.unexpectedDrops > 0) {
      body.appendChild(
        createEl(
          doc,
          'div',
          'tg-ctx-health-alert',
          `异常掉缓存 ${stats.unexpectedDrops} 次 · 约浪费 ${formatUsd(stats.unexpectedWasteUsd)}`
        )
      );
      if (latestDrop) {
        const causeText = latestDrop.attribution?.label || latestDrop.label || latestDrop.summary;
        const dropRow = createEl(doc, 'div', 'tg-ctx-health-row');
        dropRow.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', `最近归因：${causeText}`));
        if (latestDrop.stepIndex !== null) {
          const locBtn = createEl(doc, 'button', 'tg-ctx-link-btn', '定位');
          locBtn.type = 'button';
          locBtn.addEventListener('click', () => {
            highlightedEventStepIndex = latestDrop.stepIndex;
            renderEvents();
            safeScrollTarget(eventsSlot);
          });
          dropRow.appendChild(locBtn);
        }
        body.appendChild(dropRow);
      }
    } else {
      body.appendChild(
        createEl(doc, 'div', 'tg-ctx-health-ok', '缓存前缀稳定 · 异常掉缓存 0 次')
      );
    }

    const prefixTok = sessionData.composition?.staticPrefixTotalTokens ?? 0;
    const localTok = sessionData.composition?.localPrefixTokens ?? 0;
    if (prefixTok > 0) {
      body.appendChild(
        createEl(
          doc,
          'div',
          'tg-ctx-card-sub tg-ctx-num',
          `静态前缀 ${formatTokens(prefixTok)}（本机规则/技能 ${formatTokens(localTok)}）`
        )
      );
    }
    card.appendChild(body);
    healthSlot.appendChild(card);
  }

  function createInlineEmptyState(text: string, onReset?: () => void): HTMLElement {
    const box = createEl(doc, 'div', 'tg-ctx-inline-empty');
    box.appendChild(createEl(doc, 'span', 'tg-ctx-inline-empty-text', text));
    if (typeof onReset === 'function') {
      const btn = createEl(
        doc,
        'button',
        'tg-ctx-btn tg-ctx-btn-sm tg-ctx-btn-primary tg-ctx-empty-reset-btn',
        '清除筛选'
      );
      btn.type = 'button';
      btn.setAttribute('type', 'button');
      btn.setAttribute('data-action', 'clear-filter');
      btn.addEventListener('click', onReset);
      box.appendChild(btn);
    }
    return box;
  }

  function renderGuardContext(): void {
    clearElement(guardSlot);
    const gc: SessionGuardContextSnapshot | null | undefined = sessionData?.guardContext;
    if (!gc || !gc.hasAnyActiveSignal) {
      guardSlot.hidden = true;
      return;
    }
    guardSlot.hidden = false;

    const wd = gc.windDownState;
    const wdClass = wd?.active
      ? (wd.level === 'hard_wind_down' ? 'is-hard' : (wd.level === 'soft_freeze' ? 'is-soft' : ''))
      : '';
    const card = createEl(doc, 'section', `tg-ctx-card tg-ctx-guard-card ${wdClass}`.trim());
    card.setAttribute('data-tiangong-guard-card', 'true');

    const head = createEl(doc, 'div', 'tg-ctx-card-head');
    const titleWrap = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
    titleWrap.appendChild(createIconSpan(doc, 'shield'));
    titleWrap.appendChild(createEl(doc, 'h3', 'tg-ctx-card-title', '生效守卫与按需注入'));
    head.appendChild(titleWrap);

    const headRight = createEl(doc, 'div', 'tg-ctx-guard-head-right');
    if (wd?.active) {
      const badgeCls = wd.level === 'hard_wind_down' ? 'is-danger' : 'is-warn';
      const winParts: string[] = [];
      if (wd.trigger5h) winParts.push('5h');
      if (wd.triggerWeekly) winParts.push('周限额');
      const winSuffix = winParts.length > 0 ? ` (${winParts.join('+')})` : '';
      const resetSuffix = wd.resetTimeMs ? ` · 重置 ${formatTime(wd.resetTimeMs)}` : '';
      const wdBadge = createEl(
        doc,
        'span',
        `tg-ctx-badge ${badgeCls} tg-ctx-num tg-ctx-guard-winddown`,
        `${wd.label || (wd.level === 'hard_wind_down' ? '低配额强收尾' : '低配额只收不发')}${winSuffix}${resetSuffix}`
      );
      if (wd.resetTimeMs) {
        wdBadge.setAttribute('title', `预计重置时间：${formatDateTime(wd.resetTimeMs)}`);
      }
      headRight.appendChild(wdBadge);
    }

    if (gc.activeUiCraftPreset) {
      const presetBadge = createEl(
        doc,
        'span',
        'tg-ctx-badge is-primary tg-ctx-num',
        `UI Preset: ${gc.activeUiCraftPreset}`
      );
      presetBadge.setAttribute('title', `当前激活 UI Craft Preset：${gc.activeUiCraftPreset}`);
      headRight.appendChild(presetBadge);
    }

    if (gc.uiCraftMode && gc.uiCraftMode !== 'default') {
      headRight.appendChild(
        createEl(
          doc,
          'span',
          'tg-ctx-badge is-warn tg-ctx-num',
          `UI Craft: ${GUARD_MODE_LABELS[gc.uiCraftMode] || gc.uiCraftMode}`
        )
      );
    }

    if (gc.sculta3dMode && gc.sculta3dMode !== 'default') {
      headRight.appendChild(
        createEl(
          doc,
          'span',
          'tg-ctx-badge is-warn tg-ctx-num',
          `Sculta 3D: ${GUARD_MODE_LABELS[gc.sculta3dMode] || gc.sculta3dMode}`
        )
      );
    }

    if (headRight.childNodes.length > 0) {
      head.appendChild(headRight);
    }
    card.appendChild(head);

    const groups = createEl(doc, 'div', 'tg-ctx-guard-groups');
    const appendGroup = (label: string, chips: HTMLElement[]) => {
      if (chips.length === 0) return;
      const row = createEl(doc, 'div', 'tg-ctx-guard-group');
      row.appendChild(createEl(doc, 'span', 'tg-ctx-guard-group-label', label));
      const lane = createEl(doc, 'div', 'tg-ctx-guard-chips');
      for (const ch of chips) lane.appendChild(ch);
      row.appendChild(lane);
      groups.appendChild(row);
    };

    const injections = Array.isArray(gc.onDemandInjections) ? gc.onDemandInjections : [];
    if (injections.length > 0) {
      const injChips = injections.map((inj) => {
        const parts: string[] = [inj.label || inj.channel];
        if (inj.preset) parts.push(inj.preset);
        if (inj.signal) parts.push(resolveGuardSignalLabel(inj.channel, inj.signal));
        if (inj.mode && !inj.preset) parts.push(GUARD_MODE_LABELS[inj.mode] || inj.mode);
        if (typeof inj.compactionCount === 'number' && inj.compactionCount > 0) {
          parts.push(`压缩#${inj.compactionCount}`);
        }
        const chip = createEl(
          doc,
          'span',
          'tg-ctx-mini-chip tg-ctx-guard-chip is-primary tg-ctx-num',
          parts.join(' · ')
        );
        chip.setAttribute('data-guard-channel', inj.channel);
        const titleParts = [inj.detail];
        if (inj.injectedAtMs) titleParts.push(`注入时间：${formatDateTime(inj.injectedAtMs)}`);
        const titleText = titleParts.filter(Boolean).join(' · ');
        if (titleText) chip.setAttribute('title', titleText);
        return chip;
      });
      appendGroup('按需注入', injChips);
    }

    const overrides = Array.isArray(gc.nonDefaultOverrides) ? gc.nonDefaultOverrides : [];
    if (overrides.length > 0) {
      const ovChips = overrides.map((ov) => {
        const modeText = GUARD_MODE_LABELS[ov.mode] || ov.mode;
        const chip = createEl(
          doc,
          'span',
          'tg-ctx-mini-chip tg-ctx-guard-chip is-warn tg-ctx-num',
          `${ov.label}: ${modeText}`
        );
        chip.setAttribute('data-guard-override', ov.key);
        if (ov.detail) chip.setAttribute('title', ov.detail);
        return chip;
      });
      appendGroup('非默认覆写', ovChips);
    }

    const hatches = Array.isArray(gc.escapeHatches) ? gc.escapeHatches : [];
    if (hatches.length > 0) {
      const hatchChips = hatches.map((tag) => {
        const chip = createEl(
          doc,
          'span',
          'tg-ctx-mini-chip tg-ctx-guard-chip tg-ctx-mono is-escape',
          tag
        );
        chip.setAttribute('data-guard-escape', tag);
        chip.setAttribute('title', `本轮用户消息生效逃生口：${tag}`);
        return chip;
      });
      appendGroup('逃生口', hatchChips);
    }

    if (groups.childNodes.length > 0) {
      card.appendChild(groups);
    }
    guardSlot.appendChild(card);
  }

  /* --------------------------------------------------------------------------
   * 3.2 Row 1 账本卡（StatsContext） + Row 2 双 Donut（Token / 耗时）
   * -------------------------------------------------------------------------- */
  function sortToolSummaryItems(items: readonly SessionToolSummaryItem[]): SessionToolSummaryItem[] {
    const list = [...items];
    if (toolSortMode === 'count') {
      list.sort((a, b) => (b.count - a.count) || (b.estimatedTokens - a.estimatedTokens) || a.name.localeCompare(b.name));
    } else if (toolSortMode === 'name') {
      list.sort((a, b) => a.name.localeCompare(b.name) || (b.estimatedTokens - a.estimatedTokens));
    } else {
      list.sort((a, b) => (b.estimatedTokens - a.estimatedTokens) || (b.count - a.count) || a.name.localeCompare(b.name));
    }
    return list;
  }

  function renderStats(): void {
    clearElement(ledgerSlot);
    clearElement(tokensStatSlot);
    clearElement(timingStatSlot);
    if (!sessionData || !sessionData.stats) return;
    const stats = sessionData.stats;
    const meta = sessionData.meta;
    const events = sessionData.events || [];
    const files = sessionData.fileActivity || [];
    const cmdAct = sessionData.commandActivity;
    const toolSummary = Array.isArray(stats.toolSummary) ? stats.toolSummary : [];

    // ===== Row 1 左 75%：上下文统计账本卡（完全对齐 dsh-context StatsContext） =====
    const ledgerCard = createEl(doc, 'section', 'tg-ctx-card tg-ctx-ledger-card');
    const lHead = createEl(doc, 'div', 'tg-ctx-card-head');
    const lTitleWrap = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
    lTitleWrap.appendChild(createIconSpan(doc, 'stats'));
    lTitleWrap.appendChild(createEl(doc, 'h3', 'tg-ctx-card-title', '上下文统计'));
    lHead.appendChild(lTitleWrap);

    const unpricedCalls = Math.max(0, toSafeNum(stats.unpricedCalls, 0));
    const unpricedModels = Array.isArray(stats.unpricedModels) ? stats.unpricedModels.filter(Boolean) : [];
    const pricingNote = typeof stats.pricingNote === 'string' ? stats.pricingNote.trim() : '';
    if (unpricedCalls > 0 || unpricedModels.length > 0) {
      const modelHint = unpricedModels.length > 0 ? ` (${unpricedModels.slice(0, 2).join(', ')})` : '';
      const unpricedBadge = createEl(
        doc,
        'span',
        'tg-ctx-badge is-warn tg-ctx-unpriced-badge',
        `不含未定价模型 · ${unpricedCalls} 次`
      );
      unpricedBadge.setAttribute(
        'title',
        pricingNote || `共 ${unpricedCalls} 次调用缺少定价${modelHint}`
      );
      lHead.appendChild(unpricedBadge);
    }
    const inheritedGens = Math.max(0, toSafeNum(stats.inheritedGenerationsCount, 0));
    const inheritedSteps = Math.max(0, toSafeNum(stats.inheritedStepsCount, 0));
    const inheritedCost = toSafeNum(stats.inheritedCostUsd, 0);
    if (meta?.isForked && (inheritedGens > 0 || inheritedSteps > 0)) {
      const forkBadge = createEl(
        doc,
        'span',
        'tg-ctx-badge is-primary tg-ctx-fork-badge',
        '已剥离继承前缀'
      );
      forkBadge.setAttribute(
        'title',
        `继承自父会话前 ${formatExactInt(inheritedSteps)} 步 / ${formatExactInt(inheritedGens)} 次历史调用（原值 ${formatUsd(inheritedCost)}），不重复计费`
      );
      lHead.appendChild(forkBadge);
    }
    ledgerCard.appendChild(lHead);

    // 顶部 5 格浅灰统计瓷砖
    const numsGrid = createEl(doc, 'div', 'tg-ctx-ledger-nums');
    const addNumTile = (val: string, label: string, sub?: string, onClick?: () => void) => {
      const tag = onClick ? 'button' : 'div';
      const tile = createEl(doc, tag, `tg-ctx-ledger-num ${onClick ? 'is-clickable' : ''}`.trim());
      if (onClick) {
        (tile as HTMLButtonElement).type = 'button';
        tile.addEventListener('click', onClick);
      }
      tile.appendChild(createEl(doc, 'strong', 'tg-ctx-ledger-val', val));
      tile.appendChild(createEl(doc, 'span', 'tg-ctx-ledger-lbl', label));
      if (sub) tile.appendChild(createEl(doc, 'span', 'tg-ctx-ledger-sub', sub));
      numsGrid.appendChild(tile);
    };
    addNumTile(formatExactInt(stats.turnsCount), '轮次');
    addNumTile(formatExactInt(stats.stepsCount), '步骤', `${formatExactInt(stats.generationsCount)} 次请求`);
    addNumTile(formatUsd(stats.estimatedCostUsd), '估算成本', `输入 ${formatUsd(stats.costBreakdown?.inputUsd)} · 缓存 ${formatUsd(stats.costBreakdown?.cacheUsd)}`);
    addNumTile(
      `${formatExactInt(toolSummary.reduce((s, x) => s + toSafeNum(x.count, 0), 0))}`,
      '工具调用',
      `${toolSummary.length} 种工具`
    );
    const dropCount = stats.unexpectedDrops;
    addNumTile(
      `${formatExactInt(events.length)}`,
      '上下文事件',
      dropCount > 0 ? `掉缓存 ${dropCount} 次` : '点击定位事件',
      () => safeScrollTarget(eventsSlot)
    );
    ledgerCard.appendChild(numsGrid);

    if (meta?.isForked && (inheritedGens > 0 || inheritedSteps > 0)) {
      const forkNote = `分叉增量口径：上方费用与 Token 仅统计分叉后本分支调用；继承自父会话的 ${formatExactInt(inheritedSteps)} 步 / ${formatExactInt(inheritedGens)} 次历史调用（原值 ${formatUsd(inheritedCost)}）不重复计费。`;
      ledgerCard.appendChild(createEl(doc, 'div', 'tg-ctx-stat-pricing-note', forkNote));
    }
    if (pricingNote || unpricedModels.length > 0) {
      const noteText = pricingNote || `未定价模型：${unpricedModels.join(', ')}（以上费用不含未定价模型）`;
      ledgerCard.appendChild(createEl(doc, 'div', 'tg-ctx-stat-pricing-note', noteText));
    }

    // 下方 2 列紧凑账本区（文件 IO / 工具调用单行胶囊 / 命令执行单行胶囊 / 编队与成本）
    const ledgerGrid = createEl(doc, 'div', 'tg-ctx-ledger-grid');

    // 账本格 1：文件活动摘要
    const ioCell = createEl(doc, 'div', 'tg-ctx-ledger-cell');
    const ioHead = createEl(doc, 'div', 'tg-ctx-ledger-cell-head');
    ioHead.appendChild(createEl(doc, 'span', 'tg-ctx-ledger-cell-title', '文件活动'));
    const ioBtn = createEl(doc, 'button', 'tg-ctx-link-btn', `${files.length} 文件`);
    ioBtn.type = 'button';
    ioBtn.addEventListener('click', () => safeScrollTarget(filesSlot));
    ioHead.appendChild(ioBtn);
    ioCell.appendChild(ioHead);
    const totalReads = files.reduce((s, f) => s + f.reads, 0);
    const totalWrites = files.reduce((s, f) => s + f.writes + f.edits, 0);
    const totalSearches = files.reduce((s, f) => s + f.searches, 0);
    const totalImages = files.reduce((s, f) => s + f.images, 0);
    const ioLine = createEl(doc, 'div', 'tg-ctx-chip-lane');
    ioLine.appendChild(createEl(doc, 'span', 'tg-ctx-mini-chip', `读 ${totalReads}`));
    ioLine.appendChild(createEl(doc, 'span', 'tg-ctx-mini-chip', `改写 ${totalWrites}`));
    ioLine.appendChild(createEl(doc, 'span', 'tg-ctx-mini-chip', `搜索 ${totalSearches}`));
    if (totalImages > 0) ioLine.appendChild(createEl(doc, 'span', 'tg-ctx-mini-chip', `图片 ${totalImages}`));
    ioCell.appendChild(ioLine);
    ledgerGrid.appendChild(ioCell);

    // 账本格 2：工具调用（默认单行紧凑胶囊，参数键明细默认折叠）
    const toolCell = createEl(doc, 'div', 'tg-ctx-ledger-cell tg-ctx-tool-summary-card');
    const toolHead = createEl(doc, 'div', 'tg-ctx-ledger-cell-head');
    const totalToolCalls = toolSummary.reduce((sum, item) => sum + toSafeNum(item.count, 0), 0);
    toolHead.appendChild(
      createEl(doc, 'span', 'tg-ctx-ledger-cell-title', `工具调用 (${totalToolCalls})`)
    );
    const toolHeadCtrl = createEl(doc, 'div', 'tg-ctx-pill-group');
    if (toolSummary.length > 0) {
      const sortSeg = createEl(doc, 'div', 'tg-ctx-seg');
      sortSeg.setAttribute('role', 'group');
      sortSeg.setAttribute('aria-label', '工具摘要排序');
      const toolSortDefs: Array<{ mode: ToolSortMode; label: string }> = [
        { mode: 'size', label: 'Token' },
        { mode: 'count', label: '次数' },
        { mode: 'name', label: '名称' }
      ];
      for (const def of toolSortDefs) {
        const b = createEl(
          doc,
          'button',
          `tg-ctx-seg-btn ${toolSortMode === def.mode ? 'is-active' : ''}`.trim(),
          def.label
        );
        b.type = 'button';
        b.setAttribute('data-tool-sort', def.mode);
        b.setAttribute('aria-pressed', String(toolSortMode === def.mode));
        b.addEventListener('click', () => {
          if (toolSortMode === def.mode) return;
          toolSortMode = def.mode;
          renderStats();
        });
        sortSeg.appendChild(b);
      }
      toolHeadCtrl.appendChild(sortSeg);

      const toggleArgBtn = createEl(
        doc,
        'button',
        'tg-ctx-link-btn',
        toolDetailsExpanded ? '收起参数' : '参数'
      );
      toggleArgBtn.type = 'button';
      toggleArgBtn.setAttribute('aria-expanded', String(toolDetailsExpanded));
      toggleArgBtn.addEventListener('click', () => {
        toolDetailsExpanded = !toolDetailsExpanded;
        renderStats();
      });
      toolHeadCtrl.appendChild(toggleArgBtn);
    }
    toolHead.appendChild(toolHeadCtrl);
    toolCell.appendChild(toolHead);

    if (toolSummary.length === 0) {
      toolCell.appendChild(createEl(doc, 'div', 'tg-ctx-card-sub', '暂无工具调用'));
    } else {
      const sortedTools = sortToolSummaryItems(toolSummary);
      const chipLane = createEl(doc, 'div', `tg-ctx-chip-lane ${toolDetailsExpanded ? 'is-expanded' : ''}`.trim());
      for (const item of sortedTools) {
        const chip = createEl(doc, 'span', 'tg-ctx-mini-chip tg-ctx-tool-chip tg-ctx-tool-summary-item');
        const srcText = item.source || '内置';
        chip.setAttribute(
          'title',
          `${item.name} [${srcText}] · ${item.count} 次${item.errorCount > 0 ? ` (${item.errorCount} 错)` : ''} · ≈${formatTokens(item.estimatedTokens)} tok`
        );
        chip.appendChild(createEl(doc, 'strong', 'tg-ctx-mono tg-ctx-tool-summary-name', item.name));
        if (srcText !== '内置') {
          chip.appendChild(createEl(doc, 'span', `tg-ctx-tool-src ${getToolSourceClass(srcText)}`, srcText));
        }
        chip.appendChild(createEl(doc, 'span', 'tg-ctx-num', `x${item.count}`));
        if (item.errorCount > 0) {
          chip.appendChild(createEl(doc, 'span', 'tg-ctx-tool-err', `${item.errorCount} 错`));
        }
        if (toolDetailsExpanded && Array.isArray(item.sampleArgKeys) && item.sampleArgKeys.length > 0) {
          const keysSpan = createEl(doc, 'span', 'tg-ctx-tool-arg-keys');
          for (const ak of item.sampleArgKeys.slice(0, 6)) {
            keysSpan.appendChild(createEl(doc, 'span', 'tg-ctx-tool-arg-key tg-ctx-mono', ak));
          }
          chip.appendChild(keysSpan);
        }
        chipLane.appendChild(chip);
      }
      toolCell.appendChild(chipLane);
    }
    ledgerGrid.appendChild(toolCell);

    // 账本格 3：命令执行单行摘要
    const cmdCell = createEl(doc, 'div', 'tg-ctx-ledger-cell');
    const cmdHead = createEl(doc, 'div', 'tg-ctx-ledger-cell-head');
    cmdHead.appendChild(createEl(doc, 'span', 'tg-ctx-ledger-cell-title', '命令执行'));
    const cmdCount = cmdAct?.totalCommands ?? 0;
    const cmdBtn = createEl(doc, 'button', 'tg-ctx-link-btn', `${cmdCount} 次`);
    cmdBtn.type = 'button';
    cmdBtn.addEventListener('click', () => safeScrollTarget(commandsSlot));
    cmdHead.appendChild(cmdBtn);
    cmdCell.appendChild(cmdHead);
    if (!cmdAct || cmdAct.programs.length === 0) {
      cmdCell.appendChild(createEl(doc, 'div', 'tg-ctx-card-sub', '暂无命令记录'));
    } else {
      const cmdLane = createEl(doc, 'div', 'tg-ctx-chip-lane');
      for (const p of cmdAct.programs.slice(0, 5)) {
        const chip = createEl(doc, 'span', 'tg-ctx-mini-chip');
        chip.appendChild(createEl(doc, 'span', 'tg-ctx-mono', p.program));
        chip.appendChild(createEl(doc, 'span', 'tg-ctx-num', `x${p.count}`));
        if (p.errorCount > 0) chip.appendChild(createEl(doc, 'span', 'tg-ctx-tool-err', `${p.errorCount} 错`));
        cmdLane.appendChild(chip);
      }
      if (cmdAct.programs.length > 5) {
        cmdLane.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', `其余 ${cmdAct.programs.length - 5} 项`));
      }
      cmdCell.appendChild(cmdLane);
    }
    ledgerGrid.appendChild(cmdCell);

    // 账本格 4：编队与费用拆解
    const teamCell = createEl(doc, 'div', 'tg-ctx-ledger-cell');
    const teamHead = createEl(doc, 'div', 'tg-ctx-ledger-cell-head');
    teamHead.appendChild(createEl(doc, 'span', 'tg-ctx-ledger-cell-title', '编队与费用拆解'));
    const fleetLink = createEl(doc, 'button', 'tg-ctx-link-btn', '查看家族编队');
    fleetLink.type = 'button';
    fleetLink.addEventListener('click', () => options.onSwitchTab?.('fleet'));
    teamHead.appendChild(fleetLink);
    teamCell.appendChild(teamHead);
    const childCount = meta?.childCount ?? 0;
    const teamLane = createEl(doc, 'div', 'tg-ctx-chip-lane');
    teamLane.appendChild(
      createEl(
        doc,
        'span',
        'tg-ctx-mini-chip',
        childCount > 0 ? `子会话 ${childCount}` : (meta?.isWorkflowAgent ? '工作流代理' : (meta?.isChild ? '子代理成员' : '独立会话'))
      )
    );
    teamLane.appendChild(createEl(doc, 'span', 'tg-ctx-mini-chip tg-ctx-num', `Input ${formatUsd(stats.costBreakdown?.inputUsd)}`));
    teamLane.appendChild(createEl(doc, 'span', 'tg-ctx-mini-chip tg-ctx-num', `Cache ${formatUsd(stats.costBreakdown?.cacheUsd)}`));
    teamLane.appendChild(createEl(doc, 'span', 'tg-ctx-mini-chip tg-ctx-num', `Output ${formatUsd(stats.costBreakdown?.outputUsd)}`));
    teamCell.appendChild(teamLane);
    ledgerGrid.appendChild(teamCell);

    ledgerCard.appendChild(ledgerGrid);
    ledgerSlot.appendChild(ledgerCard);

    // ===== Row 2 左 50%：Token 统计卡（96px Donut + 多列紧凑图例） =====
    const tokCard = createEl(doc, 'article', 'tg-ctx-card tg-ctx-donut-card');
    const tokHead = createEl(doc, 'div', 'tg-ctx-card-head');
    const tokTitleWrap = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
    tokTitleWrap.appendChild(createIconSpan(doc, 'donut'));
    tokTitleWrap.appendChild(createEl(doc, 'h3', 'tg-ctx-card-title', 'Token 统计'));
    tokHead.appendChild(tokTitleWrap);

    const hitPct = stats.cacheHitRatePct;
    const hitClass = hitPct === null
      ? ''
      : (hitPct >= 75 ? 'is-ok' : (hitPct >= 35 ? 'is-warn' : 'is-danger'));
    const hitText = hitPct !== null ? `缓存命中 ${hitPct.toFixed(1)}%` : '无缓存数据';
    tokHead.appendChild(createEl(doc, 'span', `tg-ctx-badge ${hitClass}`.trim(), hitText));
    tokCard.appendChild(tokHead);

    const totalBilled = toSafeNum(stats.totalInputTokens, 0) + toSafeNum(stats.outputTokens, 0);
    const otherOutput = Math.max(0, toSafeNum(stats.outputTokens, 0) - toSafeNum(stats.thinkingTokens, 0) - toSafeNum(stats.answerTokens, 0));
    const tokSlices: CompactDonutSlice[] = [
      { label: '缓存命中读', value: stats.cacheReadTokens, valueText: formatTokens(stats.cacheReadTokens), color: 'var(--tg-tone-emerald)' },
      { label: '未命中输入', value: stats.uncachedInputTokens, valueText: formatTokens(stats.uncachedInputTokens), color: 'var(--tg-tone-blue)' },
      { label: '模型思考', value: stats.thinkingTokens, valueText: formatTokens(stats.thinkingTokens), color: 'var(--tg-tone-purple)' },
      { label: '模型回答', value: stats.answerTokens, valueText: formatTokens(stats.answerTokens), color: 'var(--tg-tone-cyan)' }
    ];
    if (otherOutput > 0) {
      tokSlices.push({ label: '其他输出', value: otherOutput, valueText: formatTokens(otherOutput), color: 'var(--tg-tone-amber)' });
    }
    tokCard.appendChild(createCompactDonut(doc, tokSlices, formatTokens(totalBilled), '总用量'));
    tokensStatSlot.appendChild(tokCard);

    // ===== Row 2 右 50%：耗时统计卡（96px Donut + 多列图例 + 底部 TimingStrip） =====
    const timeCard = createEl(doc, 'article', 'tg-ctx-card tg-ctx-donut-card');
    const timeHead = createEl(doc, 'div', 'tg-ctx-card-head');
    const timeTitleWrap = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
    timeTitleWrap.appendChild(createIconSpan(doc, 'clock'));
    timeTitleWrap.appendChild(createEl(doc, 'h3', 'tg-ctx-card-title', '耗时统计'));
    timeHead.appendChild(timeTitleWrap);

    const timeBadges = createEl(doc, 'div', 'tg-ctx-pill-group');
    if (typeof stats.avgTps === 'number' && Number.isFinite(stats.avgTps) && stats.avgTps > 0) {
      timeBadges.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-ok', `${stats.avgTps.toFixed(1)} tok/s`));
    }
    timeBadges.appendChild(
      createEl(doc, 'span', 'tg-ctx-card-sub tg-ctx-num', `TTFT ${formatDuration(stats.avgTtftMs)} · 流式 ${formatDuration(stats.avgStreamingMs)}`)
    );
    timeHead.appendChild(timeBadges);
    timeCard.appendChild(timeHead);

    const activeMs = typeof stats.activeDurationMs === 'number' && Number.isFinite(stats.activeDurationMs)
      ? Math.max(0, stats.activeDurationMs)
      : (stats.modelDurationMs + stats.toolDurationMs);
    const idleMs = typeof stats.idleWaitMs === 'number' && Number.isFinite(stats.idleWaitMs)
      ? Math.max(0, stats.idleWaitMs)
      : 0;
    const totalActiveIdle = activeMs + idleMs;
    const activeShareText = totalActiveIdle > 0 ? ` (${Math.round((activeMs / totalActiveIdle) * 100)}%)` : '';
    const timeSlices: CompactDonutSlice[] = [
      { label: '模型耗时', value: stats.modelDurationMs, valueText: formatDuration(stats.modelDurationMs), color: 'var(--tg-tone-indigo)' },
      { label: '工具耗时', value: stats.toolDurationMs, valueText: formatDuration(stats.toolDurationMs), color: 'var(--tg-tone-emerald)' }
    ];
    if (idleMs > 0) {
      timeSlices.push({ label: '空闲等待', value: idleMs, valueText: formatDuration(idleMs), color: 'var(--tg-tone-slate)' });
    }
    timeCard.appendChild(
      createCompactDonut(doc, timeSlices, formatDuration(stats.totalDurationMs), `活跃${activeShareText}`)
    );

    if (Array.isArray(stats.timingSpans) && stats.timingSpans.length > 0) {
      const stripWrap = createEl(doc, 'div', 'tg-ctx-stat-timing');
      stripWrap.appendChild(
        renderTimingStrip(doc, {
          spans: stats.timingSpans,
          totalDurationMs: stats.totalDurationMs,
          idleWaitMs: stats.idleWaitMs,
          activeDurationMs: stats.activeDurationMs,
          onSelectStep: (stepIndex) => jumpToStep(stepIndex)
        })
      );
      timeCard.appendChild(stripWrap);
    }
    timingStatSlot.appendChild(timeCard);

    renderHealthCard();
  }

  /* --------------------------------------------------------------------------
   * 3.3 当前上下文构成条渲染
   * -------------------------------------------------------------------------- */
  function renderComposition(): void {
    clearElement(compositionSlot);
    const comp = sessionData?.composition;
    if (!comp) return;

    const host = comp.hostUsedTokens || 0;
    const used = host || comp.authoritativeUsedTokens;
    const fillPct = comp.contextMaxTokens > 0 ? Math.min(100, 100 * used / comp.contextMaxTokens) : null;
    const reserved = host ? null : computeReservedZone(
      used,
      comp.contextMaxTokens,
      comp.compactThresholdTokens,
      comp.reservedOutputTokens
    );

    const card = createEl(doc, 'section', 'tg-ctx-card');
    const head = createEl(doc, 'div', 'tg-ctx-card-head');
    const titleWrap = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
    titleWrap.appendChild(createIconSpan(doc, 'layers'));
    titleWrap.appendChild(createEl(doc, 'h3', 'tg-ctx-card-title', '当前上下文'));
    head.appendChild(titleWrap);

    const headBadges = createEl(doc, 'div', 'tg-ctx-pill-group');
    if (reserved) {
      if (reserved.overThreshold) {
        const overBadge = createEl(doc, 'span', 'tg-ctx-badge is-danger tg-ctx-compact-badge', '已达压缩参考线（估算）');
        overBadge.setAttribute(
          'title',
          `压缩参考线（估算） ${formatExactInt(reserved.compactThresholdTokens)} tok · 预留输出估算 ${formatExactInt(reserved.reservedOutputTokens)} tok`
        );
        headBadges.appendChild(overBadge);
      } else {
        const warnHeadroom = reserved.compactThresholdTokens > 0 && reserved.headroomTokens < reserved.compactThresholdTokens * 0.18;
        const headroomBadge = createEl(
          doc,
          'span',
          `tg-ctx-badge ${warnHeadroom ? 'is-warn' : 'is-ok'} tg-ctx-compact-badge`,
          `距压缩参考线（估算） ${formatTokens(reserved.headroomTokens)} tok`
        );
        headBadges.appendChild(headroomBadge);
        headroomBadge.setAttribute(
          'title',
          `压缩参考线（估算） ${formatExactInt(reserved.compactThresholdTokens)} tok (${reserved.thresholdPct.toFixed(1)}%) · 输出预留估算 ${formatExactInt(reserved.reservedOutputTokens)} tok`
        );
      }
    }
    if (sessionData?.meta?.modelLabel || sessionData?.meta?.model) {
      headBadges.appendChild(
        createEl(doc, 'span', 'tg-ctx-card-sub tg-ctx-mono', sessionData.meta.modelLabel || sessionData.meta.model)
      );
    }
    head.appendChild(headBadges);
    card.appendChild(head);

    // 主数字行（对齐图 2：28.0k / 1.0M tokens   2.8% 上下文已用）
    const maxText = comp.contextMaxTokens > 0 ? formatTokens(comp.contextMaxTokens) : '未知上限';
    const bigRow = createEl(doc, 'div', 'tg-ctx-comp-bignum');
    const bigLeft = createEl(doc, 'div', 'tg-ctx-comp-big-left');
    bigLeft.appendChild(createEl(doc, 'strong', 'tg-ctx-comp-used', formatTokens(used)));
    bigLeft.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', `/ ${maxText} tokens`));
    bigRow.appendChild(bigLeft);
    const fillBadgeClass = fillPct === null ? '' : (fillPct >= 85 ? 'is-danger' : (fillPct >= 70 ? 'is-warn' : ''));
    const fillLabel = fillPct !== null ? `${fillPct.toFixed(1)}% ${host ? '宿主估算占比' : '上下文已用'}` : '占用率未知';
    bigRow.appendChild(createEl(doc, 'span', `tg-ctx-comp-pct ${fillBadgeClass}`.trim(), fillLabel));
    card.appendChild(bigRow);
    if (host) {
      const provider = comp.providerInputTokens != null ? `供应商输入 ${formatExactInt(comp.providerInputTokens)} tok，以下占比按输入分摊。` : '';
      const budget = comp.contextMaxTokens > 0 ? `宿主输入预算剩余 ${formatExactInt(Math.max(0, comp.contextMaxTokens - host))} tok，模型总窗口可能还含输出预留。` : '';
      card.appendChild(createEl(doc, 'div', 'tg-ctx-card-sub', `${budget}实际压缩时机由宿主决定。${provider}`));
    }

    // 堆叠条（支持双斜线预留区：headroom 琥珀斜线 + output 蓝斜线 + 2px 自动压缩线）
    const bar = createEl(doc, 'div', 'tg-ctx-comp-bar');
    const segments = host ? comp.segments.map(s => {
      const tokens = s.key === 'free' ? Math.max(0, comp.contextMaxTokens - host) : s.tokens;
      const sharePct = s.key === 'free' ? Math.max(0, 100 - (fillPct ?? 100)) : 100 * tokens / Math.max(1, comp.authoritativeUsedTokens);
      return { ...s, tokens, sharePct, label: s.key === 'free' ? '宿主预算余量' : s.label };
    }) : comp.segments;
    const visibleSegments = segments.filter((s) => s.tokens > 0);
    if (visibleSegments.length === 0) {
      const emptySeg = createEl(doc, 'div', 'tg-ctx-comp-seg tg-ctx-tone-muted');
      emptySeg.style.width = '100%';
      bar.appendChild(emptySeg);
    } else {
      for (const seg of visibleSegments) {
        const segEl = createEl(doc, 'div', `tg-ctx-comp-seg ${toneClass(seg.tone)}`);
        const scale = host && seg.key !== 'free' ? Math.min(100, fillPct ?? 100) / 100 : 1;
        const pct = host ? seg.sharePct * scale : Math.max(0.4, seg.sharePct);
        segEl.style.width = `${pct}%`;
        segEl.setAttribute(
          'title',
          `${seg.label}: ${formatExactInt(seg.tokens)} tok (${seg.sharePct.toFixed(1)}%)${seg.estimated ? ' [估算]' : ''}`
        );
        bar.appendChild(segEl);
      }
    }
    if (reserved && reserved.headroomPct > 0 && reserved.thresholdPct > 0) {
      const hrHatch = createEl(doc, 'div', 'tg-ctx-headroom-hatch');
      const usedPct = Math.min(100, Math.max(0, reserved.thresholdPct - reserved.headroomPct));
      hrHatch.style.left = `${usedPct}%`;
      hrHatch.style.width = `${Math.max(0, reserved.headroomPct)}%`;
      hrHatch.setAttribute('title', `距压缩参考线（估算）: ${formatExactInt(reserved.headroomTokens)} tok`);
      bar.appendChild(hrHatch);
    }
    if (reserved && reserved.outputReservePct > 0) {
      const hatch = createEl(doc, 'div', 'tg-ctx-reserved-hatch');
      hatch.style.width = `${reserved.outputReservePct}%`;
      hatch.setAttribute(
        'title',
        `输出预留估算区间 ${formatExactInt(reserved.reservedOutputTokens)} tok (${reserved.outputReservePct.toFixed(1)}%)`
      );
      bar.appendChild(hatch);
    }
    if (reserved && reserved.thresholdPct > 0 && reserved.thresholdPct <= 100) {
      const line = createEl(doc, 'div', `tg-ctx-compact-line ${reserved.overThreshold ? 'is-over' : ''}`.trim());
      line.style.left = `${Math.min(99.5, reserved.thresholdPct)}%`;
      line.setAttribute(
        'title',
        `压缩参考线（估算）: ${formatExactInt(reserved.compactThresholdTokens)} tok (${reserved.thresholdPct.toFixed(1)}%)`
      );
      bar.appendChild(line);
    }
    card.appendChild(bar);

    // 紧凑图例
    const legend = createEl(doc, 'div', 'tg-ctx-legend');
    for (const seg of segments) {
      if (host && seg.key === 'free') continue;
      if (seg.tokens <= 0 && seg.key !== 'free') continue;
      const item = createEl(doc, 'span', `tg-ctx-legend-item ${toneClass(seg.tone)}`);
      item.appendChild(createEl(doc, 'span', 'tg-ctx-legend-dot'));
      item.appendChild(doc.createTextNode(`${seg.label} `));
      item.appendChild(createEl(doc, 'strong', '', formatTokens(seg.tokens)));
      item.appendChild(doc.createTextNode(` ${seg.sharePct.toFixed(0)}%`));
      if (seg.detail) item.setAttribute('title', seg.detail);
      legend.appendChild(item);
    }
    if (reserved && reserved.reservedOutputTokens > 0) {
      const resItem = createEl(doc, 'span', 'tg-ctx-legend-item tg-ctx-legend-reserved');
      resItem.appendChild(createEl(doc, 'span', 'tg-ctx-legend-dot tg-ctx-legend-dot-hatch'));
      resItem.appendChild(doc.createTextNode('输出预留估算 '));
      resItem.appendChild(createEl(doc, 'strong', '', formatTokens(reserved.reservedOutputTokens)));
      legend.appendChild(resItem);
    }
    card.appendChild(legend);

    // 默认折叠：本机前缀 vs 宿主底座说明（收紧不占版面，保留历史快照标记）
    const prefixExplainWrap = createEl(doc, 'div', 'tg-ctx-details');
    const prefixExplainBtn = createEl(doc, 'button', 'tg-ctx-details-toggle');
    prefixExplainBtn.type = 'button';
    prefixExplainBtn.setAttribute('aria-expanded', String(prefixExplainExpanded));
    const peLeft = createEl(doc, 'span', 'tg-ctx-details-left');
    peLeft.appendChild(createIconSpan(doc, prefixExplainExpanded ? 'chevronDown' : 'chevronRight'));
    peLeft.appendChild(
      doc.createTextNode(
        `静态前缀拆分 · 本机 ${formatTokens(comp.localPrefixTokens)} / 宿主 ${formatTokens(comp.hostPrefixTokens)}`
      )
    );
    if (comp.prefixSnapshotSource === 'historical') {
      peLeft.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-ok', '历史快照'));
    } else if (comp.prefixSnapshotSource === 'current') {
      peLeft.appendChild(createEl(doc, 'span', 'tg-ctx-badge', '当前磁盘估算'));
    }
    prefixExplainBtn.appendChild(peLeft);
    prefixExplainBtn.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', prefixExplainExpanded ? '收起' : '说明'));
    prefixExplainBtn.addEventListener('click', () => {
      prefixExplainExpanded = !prefixExplainExpanded;
      renderComposition();
    });
    prefixExplainWrap.appendChild(prefixExplainBtn);

    if (prefixExplainExpanded) {
      const split = createEl(doc, 'div', 'tg-ctx-prefix-split');

      const localBox = createEl(doc, 'div', 'tg-ctx-prefix-box');
      const localHead = createEl(doc, 'div', 'tg-ctx-prefix-head');
      localHead.appendChild(createEl(doc, 'span', '', '本机规则与插件前缀 (prefixLocal)'));
      localHead.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-primary', `${formatTokens(comp.localPrefixTokens)} tok`));
      localBox.appendChild(localHead);
      const localChildren = comp.segments.find((s) => s.key === 'prefixLocal')?.children || [];
      const localSubText = localChildren.length > 0
        ? localChildren.map((c) => `${c.label} ${formatTokens(c.tokens)}`).join(' · ')
        : '基于磁盘规则、技能目录摘要、插件清单与 MCP 配置估算';
      localBox.appendChild(createEl(doc, 'div', 'tg-ctx-prefix-note', localSubText));
      split.appendChild(localBox);

      const hostBox = createEl(doc, 'div', 'tg-ctx-prefix-box');
      const hostHead = createEl(doc, 'div', 'tg-ctx-prefix-head');
      hostHead.appendChild(createEl(doc, 'span', '', '宿主内置底座 (prefixHost)'));
      hostHead.appendChild(createEl(doc, 'span', 'tg-ctx-badge', `${formatTokens(comp.hostPrefixTokens)} tok`));
      hostBox.appendChild(hostHead);
      hostBox.appendChild(
        createEl(
          doc,
          'div',
          'tg-ctx-prefix-note',
          `静态前缀合计 ${formatTokens(comp.staticPrefixTotalTokens)} tok；宿主底座为服务端权威总量扣除历史估算与本机前缀后的余量（不编造不可见原文）。`
        )
      );
      split.appendChild(hostBox);
      prefixExplainWrap.appendChild(split);
    }
    card.appendChild(prefixExplainWrap);

    // 可展开 1：localPrefixFiles 明细表（含预览按钮）
    const filesWrap = createEl(doc, 'div', 'tg-ctx-details');
    const filesBtn = createEl(doc, 'button', 'tg-ctx-details-toggle');
    filesBtn.type = 'button';
    filesBtn.setAttribute('aria-expanded', String(prefixFilesExpanded));
    const filesLeft = createEl(doc, 'span');
    filesLeft.style.display = 'inline-flex';
    filesLeft.style.alignItems = 'center';
    filesLeft.style.gap = '6px';
    filesLeft.appendChild(createIconSpan(doc, prefixFilesExpanded ? 'chevronDown' : 'chevronRight'));
    filesLeft.appendChild(doc.createTextNode(`本机前缀文件明细 (${comp.localPrefixFiles.length} 份)`));
    filesBtn.appendChild(filesLeft);
    filesBtn.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', prefixFilesExpanded ? '收起' : '展开'));
    filesBtn.addEventListener('click', () => {
      prefixFilesExpanded = !prefixFilesExpanded;
      renderComposition();
    });
    filesWrap.appendChild(filesBtn);

    if (prefixFilesExpanded) {
      const filesBody = createEl(doc, 'div', 'tg-ctx-details-body');
      if (comp.localPrefixFiles.length === 0) {
        filesBody.appendChild(createEl(doc, 'div', 'tg-ctx-card-sub', '当前未扫描到本机前缀文件'));
      } else {
        const scrollWrap = createEl(doc, 'div', 'tg-ctx-scroll-x');
        const table = createEl(doc, 'table', 'tg-ctx-mini-table');
        const thead = doc.createElement('thead');
        const hr = doc.createElement('tr');
        for (const h of ['类别', '脱敏路径', '估算 Token', '体积', '预览']) {
          hr.appendChild(createEl(doc, 'th', '', h));
        }
        thead.appendChild(hr);
        table.appendChild(thead);

        const tbody = doc.createElement('tbody');
        for (const f of comp.localPrefixFiles) {
          const tr = doc.createElement('tr');
          const compatFile = f as unknown as {
            label?: string;
            tokens?: number;
            chars?: number;
          };
          const displayPath = f.displayPath || compatFile.label || f.path || '';
          const estTokens = typeof f.estimatedTokens === 'number'
            ? f.estimatedTokens
            : toSafeNum(compatFile.tokens, 0);
          const bytesVal = typeof f.bytes === 'number'
            ? f.bytes
            : toSafeNum(compatFile.chars, 0);

          tr.appendChild(createEl(doc, 'td', '', PREFIX_KIND_LABELS[f.kind] || f.kind || '前缀'));
          tr.appendChild(createEl(doc, 'td', 'tg-ctx-mono', displayPath));
          tr.appendChild(createEl(doc, 'td', '', formatExactInt(estTokens)));
          tr.appendChild(createEl(doc, 'td', '', formatBytes(bytesVal)));

          const tdAct = doc.createElement('td');
          const previewBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm', '预览');
          previewBtn.type = 'button';
          previewBtn.disabled = !f.path;
          if (f.path) {
            previewBtn.addEventListener('click', () => {
              try {
                options.onOpenPreview?.({
                  kind: 'file',
                  title: displayPath || f.path,
                  conversationId: currentConversationId,
                  filePath: f.path,
                  workspaceRoot: getResolvedWorkspaceRoot()
                });
              } catch {
                // Fail-Open：预览回调异常不阻断主视图
              }
            });
          }
          tdAct.appendChild(previewBtn);
          tr.appendChild(tdAct);
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
        scrollWrap.appendChild(table);
        filesBody.appendChild(scrollWrap);
      }
      filesWrap.appendChild(filesBody);
    }
    card.appendChild(filesWrap);

    // 可展开 2：nativeBreakdown 诚实标注
    const nativeWrap = createEl(doc, 'div', 'tg-ctx-details');
    const nativeBtn = createEl(doc, 'button', 'tg-ctx-details-toggle');
    nativeBtn.type = 'button';
    nativeBtn.setAttribute('aria-expanded', String(nativeBreakdownExpanded));
    const nativeLeft = createEl(doc, 'span');
    nativeLeft.style.display = 'inline-flex';
    nativeLeft.style.alignItems = 'center';
    nativeLeft.style.gap = '6px';
    nativeLeft.appendChild(createIconSpan(doc, nativeBreakdownExpanded ? 'chevronDown' : 'chevronRight'));
    nativeLeft.appendChild(doc.createTextNode(`宿主原生上下文分类 (${comp.nativeBreakdown.length} 组)`));
    nativeBtn.appendChild(nativeLeft);
    nativeBtn.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', nativeBreakdownExpanded ? '收起' : '展开'));
    nativeBtn.addEventListener('click', () => {
      nativeBreakdownExpanded = !nativeBreakdownExpanded;
      renderComposition();
    });
    nativeWrap.appendChild(nativeBtn);

    if (nativeBreakdownExpanded) {
      const nativeBody = createEl(doc, 'div', 'tg-ctx-details-body');
      if (comp.nativeBreakdown.length === 0) {
        nativeBody.appendChild(
          createEl(
            doc,
            'div',
            'tg-ctx-card-sub',
            '当前会话底层 SQLite 未附带原生细分项，上方堆叠条已基于权威总量与历史步骤真实对齐。'
          )
        );
      } else {
        const scrollWrap = createEl(doc, 'div', 'tg-ctx-scroll-x');
        const table = createEl(doc, 'table', 'tg-ctx-mini-table');
        const thead = doc.createElement('thead');
        const hr = doc.createElement('tr');
        for (const h of ['分组', '细分项', 'Token']) {
          hr.appendChild(createEl(doc, 'th', '', h));
        }
        thead.appendChild(hr);
        table.appendChild(thead);

        const tbody = doc.createElement('tbody');
        for (const grp of comp.nativeBreakdown) {
          const gTr = doc.createElement('tr');
          gTr.appendChild(createEl(doc, 'td', '', grp.label));
          gTr.appendChild(createEl(doc, 'td', 'tg-ctx-card-sub', '分组总计'));
          gTr.appendChild(createEl(doc, 'td', '', formatExactInt(grp.tokens)));
          tbody.appendChild(gTr);
          for (const ch of grp.children || []) {
            const cTr = doc.createElement('tr');
            cTr.appendChild(createEl(doc, 'td', '', ''));
            cTr.appendChild(createEl(doc, 'td', 'tg-ctx-mono', ch.label));
            cTr.appendChild(createEl(doc, 'td', '', formatExactInt(ch.tokens)));
            tbody.appendChild(cTr);
          }
        }
        table.appendChild(tbody);
        scrollWrap.appendChild(table);
        nativeBody.appendChild(scrollWrap);
      }
      nativeWrap.appendChild(nativeBody);
    }
    card.appendChild(nativeWrap);

    compositionSlot.appendChild(card);
  }

  /* --------------------------------------------------------------------------
   * 3.4 逐请求/逐轮时间线渲染（丝带总览 + 双轴曲线 + 键盘步进 + 悬停预览 + 旗标）
   * -------------------------------------------------------------------------- */
  function resolveTimelineStepIndex(pt: SessionTimelinePoint): number | null {
    const steps = sessionData?.steps || [];
    const candidates = Array.isArray(pt.stepIndices) ? pt.stepIndices : [];
    const fallbackStep =
      typeof pt.stepIndex === 'number' && Number.isInteger(pt.stepIndex) && pt.stepIndex >= 0
        ? pt.stepIndex
        : (candidates.find((idx) => typeof idx === 'number' && Number.isInteger(idx) && idx >= 0) ?? null);
    if (steps.length === 0) return fallbackStep;
    const stepMap = new Map(steps.map((s) => [s.stepIndex, s]));
    if (pt.stepIndex !== null && stepMap.has(pt.stepIndex)) {
      return pt.stepIndex;
    }
    const preferred = candidates.find((idx) => {
      const s = stepMap.get(idx);
      return s && (s.stepType === 'PLANNER_RESPONSE' || s.stepType === 'USER_INPUT');
    });
    if (preferred !== undefined) return preferred;
    const anyMatch = candidates.find((idx) => stepMap.has(idx));
    return anyMatch !== undefined ? anyMatch : fallbackStep;
  }

  function updateBrowserHoverPreview(pt: SessionTimelinePoint | null): void {
    if (!browserHoverPreviewBar || unmounted) return;
    clearElement(browserHoverPreviewBar);
    if (!pt) {
      browserHoverPreviewBar.setAttribute('hidden', '');
      browserHoverPreviewBar.hidden = true;
      return;
    }

    const targetIdx = resolveTimelineStepIndex(pt);
    const matchedStep = targetIdx !== null
      ? (sessionData?.steps || []).find((s) => s.stepIndex === targetIdx) || null
      : null;

    const headSpan = createEl(
      doc,
      'span',
      'tg-ctx-badge is-primary',
      targetIdx !== null ? `实时预览 · T${pt.turnIndex} #${targetIdx}` : `实时预览 · T${pt.turnIndex}`
    );
    browserHoverPreviewBar.appendChild(headSpan);

    const deltaSign = pt.deltaCtxTokens >= 0 ? '+' : '';
    browserHoverPreviewBar.appendChild(
      createEl(
        doc,
        'span',
        'tg-ctx-card-sub tg-ctx-num',
        `上下文 ${formatExactInt(pt.totalCtxTokens)} (${deltaSign}${formatTokens(pt.deltaCtxTokens)})`
      )
    );

    const durVal = typeof pt.durationMs === 'number' && pt.durationMs >= 0
      ? pt.durationMs
      : ((pt.ttftMs ?? 0) + (pt.streamingMs ?? 0));
    if (durVal > 0) {
      browserHoverPreviewBar.appendChild(createEl(doc, 'span', 'tg-ctx-badge', `耗时 ${formatDuration(durVal)}`));
    }
    if (typeof pt.tps === 'number' && Number.isFinite(pt.tps) && pt.tps > 0) {
      browserHoverPreviewBar.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-ok', `${pt.tps.toFixed(1)} tok/s`));
    }

    const summaryText = matchedStep
      ? (matchedStep.preview || matchedStep.title || matchedStep.stepType)
      : (pt.summaryLines?.[0] || '');
    if (summaryText) {
      browserHoverPreviewBar.appendChild(createEl(doc, 'span', 'tg-ctx-hover-preview-text', summaryText));
    }

    browserHoverPreviewBar.removeAttribute('hidden');
    browserHoverPreviewBar.hidden = false;
  }

  function jumpToStep(stepIndex: number | null | undefined): void {
    if (typeof stepIndex !== 'number' || !Number.isInteger(stepIndex) || stepIndex < 0) {
      return;
    }
    const currentDelta = getActiveSnapshotDelta();
    const activeSteps = currentDelta
      ? (currentDelta.snapshotSteps || [])
      : (sessionData?.steps || []);
    let targetStep = activeSteps.find((s) => s.stepIndex === stepIndex);
    if (!targetStep && snapshotSeq !== null) {
      // 目标步骤不在当前历史快照中时，回退当前全会话定位
      const fullStep = (sessionData?.steps || []).find((s) => s.stepIndex === stepIndex);
      if (fullStep) {
        snapshotSeq = null;
        customBaseSeq = null;
        deltaData = null;
        deltaLoading = false;
        deltaError = '';
        deltaReqSeq += 1;
        targetStep = fullStep;
      }
    }
    if (!targetStep) {
      const inEarlierPage = Boolean(
        sessionData?.pagination?.stepsTruncated && !historyExhaustedParts.has('steps')
      );
      focusNoticeMap.set('browser', { stepIndex, inEarlierPage });
      renderBrowser();
      safeScrollTarget(browserSlot);
      return;
    }
    focusNoticeMap.delete('browser');

    if (browserMode === 'treemap') {
      browserMode = 'category';
    }

    const postDelta = getActiveSnapshotDelta();
    const allSteps = postDelta
      ? (postDelta.snapshotSteps || [])
      : (sessionData?.steps || []);
    // 放宽筛选并扩充可视上限，确保目标步骤在任何模式下都可见
    assistantFilter = 'all';
    browserSearchQuery = '';
    collapsedCategories.delete(targetStep.category);
    if (browserMode === 'dna') {
      const reversedPos = allSteps.filter((s) => s.stepIndex >= stepIndex).length;
      if (reversedPos > browserVisibleLimit) {
        browserVisibleLimit = reversedPos + 50;
      }
    } else {
      const catPos = allSteps.filter((s) => s.category === targetStep.category && s.stepIndex <= stepIndex).length;
      if (catPos > browserVisibleLimit) {
        browserVisibleLimit = catPos + 50;
      }
    }
    expandedSteps.add(stepIndex);
    highlightedStepIndex = stepIndex;

    if (highlightTimer) clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => {
      highlightedStepIndex = null;
      const existing = stepRowElements.get(stepIndex);
      if (existing) existing.classList.remove('is-highlighted');
    }, 2600);

    renderBrowser();
    void ensureStepDetailLoaded(stepIndex, false);
    safeScrollTarget(stepRowElements.get(stepIndex));
  }

  function renderTimeline(): void {
    clearElement(timelineSlot);
    const points = sessionData?.timeline || [];
    const comp = sessionData?.composition;
    const isRibbon = timelineViewMode === 'ribbon';
    let colToFocus: HTMLElement | null = null;
    let ribbonWrapToFocus: HTMLElement | null = null;

    const card = createEl(doc, 'section', 'tg-ctx-card');
    const head = createEl(doc, 'div', 'tg-ctx-card-head');
    const titleWrap = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
    titleWrap.appendChild(createIconSpan(doc, 'timeline'));
    titleWrap.appendChild(createEl(doc, 'h3', 'tg-ctx-card-title', '上下文时间线'));
    titleWrap.appendChild(
      createEl(
        doc,
        'span',
        'tg-ctx-card-sub',
        `${points.length} 个${currentGranularity === 'turn' ? '轮次' : '请求步'}节点`
      )
    );
    head.appendChild(titleWrap);

    const controls = createEl(doc, 'div', 'tg-ctx-tl-controls');

    // 粒度切换 Turn / Step
    const granSeg = createEl(doc, 'div', 'tg-ctx-seg');
    granSeg.setAttribute('role', 'group');
    granSeg.setAttribute('aria-label', '时间线粒度');
    const mkSegBtn = (label: string, active: boolean, onClick: () => void) => {
      const b = createEl(doc, 'button', `tg-ctx-seg-btn ${active ? 'is-active' : ''}`.trim(), label);
      b.type = 'button';
      b.setAttribute('aria-pressed', String(active));
      b.addEventListener('click', onClick);
      return b;
    };
    granSeg.appendChild(
      mkSegBtn('Turn', currentGranularity === 'turn', () => {
        if (currentGranularity === 'turn') return;
        currentGranularity = 'turn';
        pinnedPointIndex = null;
        void refresh({ forceRefresh: false });
      })
    );
    granSeg.appendChild(
      mkSegBtn('Step', currentGranularity === 'step', () => {
        if (currentGranularity === 'step') return;
        currentGranularity = 'step';
        pinnedPointIndex = null;
        void refresh({ forceRefresh: false });
      })
    );
    controls.appendChild(granSeg);

    // 丝带总览切换按钮
    const ribbonBtn = createEl(
      doc,
      'button',
      `tg-ctx-btn tg-ctx-btn-sm ${isRibbon ? 'tg-ctx-btn-primary' : ''}`.trim(),
      '丝带总览'
    );
    ribbonBtn.type = 'button';
    ribbonBtn.setAttribute('aria-pressed', String(isRibbon));
    ribbonBtn.setAttribute('title', '切换连续堆叠丝带总览或逐柱视图');
    ribbonBtn.addEventListener('click', () => {
      ribbonUserOverridden = true;
      timelineViewMode = isRibbon ? 'bars' : 'ribbon';
      renderTimeline();
    });
    controls.appendChild(ribbonBtn);

    // 双轴叠加指标胶囊：无 / 耗时 / TPS / 缓存%
    const overlaySeg = createEl(doc, 'div', 'tg-ctx-seg');
    overlaySeg.setAttribute('role', 'group');
    overlaySeg.setAttribute('aria-label', '双轴叠加指标');
    const overlayDefs: Array<{ key: TimelineOverlayMetric; label: string }> = [
      { key: 'none', label: '无' },
      { key: 'duration', label: '耗时' },
      { key: 'tps', label: 'TPS' },
      { key: 'cache', label: '缓存%' }
    ];
    for (const def of overlayDefs) {
      const b = mkSegBtn(def.label, overlayMetric === def.key, () => {
        if (overlayMetric === def.key) return;
        overlayMetric = def.key;
        renderTimeline();
      });
      b.setAttribute('data-overlay-metric', def.key);
      overlaySeg.appendChild(b);
    }
    controls.appendChild(overlaySeg);

    // 模式切换 Total / Delta
    const modeSeg = createEl(doc, 'div', 'tg-ctx-seg');
    modeSeg.setAttribute('role', 'group');
    modeSeg.setAttribute('aria-label', '时间线数值模式');
    const totalModeBtn = mkSegBtn('Total', currentMode === 'total', () => {
      if (currentMode === 'total') return;
      currentMode = 'total';
      renderTimeline();
    });
    const deltaModeBtn = mkSegBtn('Delta', currentMode === 'delta', () => {
      if (currentMode === 'delta') return;
      currentMode = 'delta';
      renderTimeline();
    });
    totalModeBtn.disabled = isRibbon;
    deltaModeBtn.disabled = isRibbon;
    modeSeg.appendChild(totalModeBtn);
    modeSeg.appendChild(deltaModeBtn);
    controls.appendChild(modeSeg);

    // 缩放控制：总览适应 / - / 1x / +
    const fitBtn = createEl(
      doc,
      'button',
      `tg-ctx-btn tg-ctx-btn-sm ${zoomFit ? 'tg-ctx-btn-primary' : ''}`.trim(),
      '总览适应'
    );
    fitBtn.type = 'button';
    fitBtn.disabled = isRibbon;
    fitBtn.setAttribute('aria-pressed', String(zoomFit));
    fitBtn.addEventListener('click', () => {
      zoomFit = true;
      zoomLevel = 1;
      renderTimeline();
    });
    controls.appendChild(fitBtn);

    const zoomOutBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm');
    zoomOutBtn.type = 'button';
    zoomOutBtn.disabled = isRibbon;
    zoomOutBtn.setAttribute('title', '缩小时间线');
    zoomOutBtn.appendChild(createIconSpan(doc, 'zoomOut'));
    zoomOutBtn.addEventListener('click', () => {
      zoomFit = false;
      zoomLevel = Math.max(1, Number((zoomLevel / 1.35).toFixed(2)));
      renderTimeline();
    });
    controls.appendChild(zoomOutBtn);

    const resetZoomBtn = createEl(
      doc,
      'button',
      `tg-ctx-btn tg-ctx-btn-sm ${!zoomFit && zoomLevel === 1 ? 'tg-ctx-btn-primary' : ''}`.trim(),
      zoomFit ? '1x' : `${zoomLevel.toFixed(1)}x`
    );
    resetZoomBtn.type = 'button';
    resetZoomBtn.disabled = isRibbon;
    resetZoomBtn.setAttribute('title', '复位到 1x 缩放');
    resetZoomBtn.addEventListener('click', () => {
      zoomFit = false;
      zoomLevel = 1;
      renderTimeline();
    });
    controls.appendChild(resetZoomBtn);

    const zoomInBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm');
    zoomInBtn.type = 'button';
    zoomInBtn.disabled = isRibbon;
    zoomInBtn.setAttribute('title', '放大时间线');
    zoomInBtn.appendChild(createIconSpan(doc, 'zoomIn'));
    zoomInBtn.addEventListener('click', () => {
      zoomFit = false;
      zoomLevel = Math.min(8, Number((zoomLevel * 1.35).toFixed(2)));
      renderTimeline();
    });
    controls.appendChild(zoomInBtn);

    head.appendChild(controls);
    card.appendChild(head);

    if (points.length === 0) {
      timelineRestoreFocusOnCol = false;
      timelineRestoreFocusOnRibbon = false;
      card.appendChild(createEl(doc, 'div', 'tg-ctx-inline-empty', '暂无时间线请求记录'));
      timelineSlot.appendChild(card);
      return;
    }

    if (isRibbon) {
      const ribbonHost = createEl(doc, 'div', 'tg-ctx-tl-ribbon-box');
      const ribbonEl = renderTimelineRibbon(doc, {
        points,
        contextMaxTokens: comp?.contextMaxTokens,
        compactThresholdTokens: comp?.hostUsedTokens ? 0 : comp?.compactThresholdTokens,
        selectedIndex: pinnedPointIndex,
        overlayMetric,
        onSelectPoint: (idx) => {
          const activeEl = getActiveElement();
          if (activeEl && isNodeInside(ribbonHost, activeEl as unknown as Node)) {
            timelineRestoreFocusOnRibbon = true;
          }
          pinnedPointIndex = pinnedPointIndex === idx ? null : idx;
          renderTimeline();
        },
        onHoverPoint: (idx) => {
          updateBrowserHoverPreview(idx !== null ? (points[idx] || null) : null);
        }
      });
      if (timelineRestoreFocusOnRibbon) {
        ribbonWrapToFocus = ribbonEl;
      }
      ribbonHost.appendChild(ribbonEl);
      card.appendChild(ribbonHost);
    } else {
      const viewport = createEl(doc, 'div', `tg-ctx-tl-viewport ${zoomFit ? 'is-fit' : ''}`.trim());
      viewport.setAttribute('tabindex', '0');
      viewport.setAttribute('aria-label', '时间线柱状图容器（方向键切换节点，Shift+滚轮横向平移，Ctrl+滚轮缩放）');

      const handleBarArrowKey = (ev: KeyboardEvent): boolean => {
        if (ev.ctrlKey || ev.metaKey || ev.altKey) return false;
        let nextIdx: number | null = null;
        if (ev.key === 'ArrowLeft') {
          nextIdx = pinnedPointIndex === null ? points.length - 1 : Math.max(0, pinnedPointIndex - 1);
        } else if (ev.key === 'ArrowRight') {
          nextIdx = pinnedPointIndex === null ? 0 : Math.min(points.length - 1, pinnedPointIndex + 1);
        } else if (ev.key === 'Home') {
          nextIdx = 0;
        } else if (ev.key === 'End') {
          nextIdx = points.length - 1;
        }
        if (nextIdx === null) return false;
        ev.preventDefault();
        pinnedPointIndex = nextIdx;
        timelineRestoreFocusOnCol = true;
        updateBrowserHoverPreview(points[nextIdx] || null);
        renderTimeline();
        return true;
      };

      viewport.addEventListener('keydown', (ev: KeyboardEvent) => {
        handleBarArrowKey(ev);
      });

      // 按住 Ctrl/Meta 滚轮缩放，按住 Shift 滚轮横向平移，不抢占普通垂直滚动
      viewport.addEventListener('wheel', (ev: WheelEvent) => {
        if (ev.ctrlKey || ev.metaKey) {
          ev.preventDefault();
          zoomFit = false;
          const factor = ev.deltaY < 0 ? 1.25 : 0.8;
          zoomLevel = Math.min(8, Math.max(1, Number((zoomLevel * factor).toFixed(2))));
          renderTimeline();
          return;
        }
        if (ev.shiftKey) {
          ev.preventDefault();
          const delta = Math.abs(ev.deltaY) >= Math.abs(ev.deltaX) ? ev.deltaY : ev.deltaX;
          if (typeof viewport.scrollLeft === 'number') {
            viewport.scrollLeft = Math.max(0, viewport.scrollLeft + delta);
          }
        }
      });

      const canvas = createEl(doc, 'div', 'tg-ctx-tl-canvas');
      if (!zoomFit) {
        const colPx = Math.max(14, Math.round(18 * zoomLevel));
        const minCanvasW = points.length * (colPx + 3);
        canvas.style.minWidth = `${minCanvasW}px`;
      }

      // 计算高度标尺
      let maxTotal = 1;
      let maxPosDelta = 1;
      let maxNegDelta = 0;
      for (const pt of points) {
        if (pt.totalCtxTokens > maxTotal) maxTotal = pt.totalCtxTokens;
        if (pt.deltaCtxTokens > maxPosDelta) maxPosDelta = pt.deltaCtxTokens;
        if (pt.deltaCtxTokens < 0) maxNegDelta = Math.max(maxNegDelta, Math.abs(pt.deltaCtxTokens));
      }
      const peakTotal = maxTotal;
      const scaleMaxTotal =
        currentMode === 'total' && comp?.contextMaxTokens && comp.contextMaxTokens > maxTotal
          // 保留合理可视化上限：如果窗口远大于实际占用，取 max(实际最大值*1.1, 实际最大值) 保证柱体不扁平
          ? Math.max(maxTotal, Math.round(maxTotal * 1.1))
          : maxTotal;

      const overlayRes = overlayMetric !== 'none'
        ? renderMetricCurveOverlay(doc, points, overlayMetric)
        : null;

      const axisRow = createEl(doc, 'div', 'tg-ctx-tl-axis-row');
      if (currentMode === 'total') {
        axisRow.appendChild(createEl(doc, 'span', '', `峰值 ${formatTokens(peakTotal)} tok`));
      } else {
        axisRow.appendChild(createEl(doc, 'span', '', `单步最大增长 +${formatTokens(maxPosDelta)}`));
      }

      const axisRightGroup = createEl(doc, 'div', 'tg-ctx-pill-group');
      if (overlayRes) {
        axisRightGroup.appendChild(
          createEl(doc, 'span', 'tg-ctx-badge is-primary tg-ctx-tl-right-axis', `右轴峰值 ${overlayRes.maxLabel}`)
        );
      }
      axisRightGroup.appendChild(
        createEl(
          doc,
          'span',
          '',
          currentMode === 'total'
            ? (comp?.contextMaxTokens ? `宿主输入预算 ${formatTokens(comp.contextMaxTokens)} tok` : '悬停查看读数 · 点击固定检查')
            : (maxNegDelta > 0 ? `最大压缩回收 -${formatTokens(maxNegDelta)}` : '零基线双向增量（无压缩回收）')
        )
      );
      axisRow.appendChild(axisRightGroup);
      canvas.appendChild(axisRow);

      const barsWrap = createEl(doc, 'div', `tg-ctx-tl-bars ${currentMode === 'delta' ? 'is-delta' : ''}`.trim());

      // Delta 模式计算 0 基线占比
      const deltaDenom = Math.max(1, maxPosDelta + maxNegDelta);
      const posTrackPct = maxNegDelta > 0 ? Math.max(25, Math.min(82, (maxPosDelta / deltaDenom) * 100)) : 96;
      const negTrackPct = 100 - posTrackPct;

      if (currentMode === 'delta') {
        const zeroLine = createEl(doc, 'div', 'tg-ctx-tl-zero-line');
        zeroLine.style.top = `calc(22px + ${(posTrackPct / 100)} * (100% - 28px))`;
        barsWrap.appendChild(zeroLine);
      }

      // 悬停读数浮层
      const tooltip = createEl(doc, 'div', 'tg-ctx-tl-tooltip');
      tooltip.setAttribute('hidden', '');

      const showTooltip = (pt: SessionTimelinePoint, colIdx: number) => {
        clearElement(tooltip);
        const headLine = currentGranularity === 'turn'
          ? `Turn ${pt.turnIndex} (${pt.modelLabel || pt.model})`
          : `T${pt.turnIndex} · Req #${pt.generationIdx} (${pt.modelLabel || pt.model})`;
        tooltip.appendChild(createEl(doc, 'div', 'tg-ctx-card-title', headLine));
        if (pt.isInherited) {
          tooltip.appendChild(createEl(doc, 'div', 'tg-ctx-badge', '继承前缀 · 父会话已计费（本分支不重复计费）'));
        }
        tooltip.appendChild(
          createEl(
            doc,
            'div',
            '',
            `上下文 ${formatExactInt(pt.totalCtxTokens)} · 增量 ${pt.deltaCtxTokens >= 0 ? '+' : ''}${formatExactInt(pt.deltaCtxTokens)}`
          )
        );
        const tpsPart = typeof pt.tps === 'number' && Number.isFinite(pt.tps) && pt.tps > 0
          ? ` · ${pt.tps.toFixed(1)} tok/s`
          : '';
        const durPart = typeof pt.durationMs === 'number' && Number.isFinite(pt.durationMs)
          ? ` · ${formatDuration(pt.durationMs)}`
          : '';
        tooltip.appendChild(
          createEl(
            doc,
            'div',
            '',
            `缓存读 ${formatTokens(pt.cacheReadTokens)} (${typeof pt.cacheHitRatePct === 'number' && Number.isFinite(pt.cacheHitRatePct) ? `${pt.cacheHitRatePct.toFixed(1)}%` : '--'}) · 输出 ${formatTokens(pt.outputTokens)} · ${formatUsd(pt.estimatedCostUsd)}${durPart}${tpsPart}`
          )
        );
        if (pt.events.length > 0) {
          const evText = pt.events.map((e) => e.label).slice(0, 3).join('、');
          tooltip.appendChild(createEl(doc, 'div', 'tg-ctx-badge is-warn', `事件: ${evText}`));
        }
        if (Array.isArray(pt.milestones) && pt.milestones.length > 0) {
          const msText = pt.milestones.map((m) => formatMilestoneDisplayLabel(pt, m)).slice(0, 3).join('、');
          tooltip.appendChild(createEl(doc, 'div', 'tg-ctx-badge is-primary', `里程碑: ${msText}`));
        }
        // 简单按列在左右半区调整浮层靠左或靠右，防止超出边缘
        const onRightHalf = colIdx > points.length * 0.55;
        tooltip.style.left = onRightHalf ? 'auto' : '8px';
        tooltip.style.right = onRightHalf ? '8px' : 'auto';
        tooltip.removeAttribute('hidden');
      };

      const hideTooltip = () => {
        tooltip.setAttribute('hidden', '');
      };

      const labelsRow = createEl(doc, 'div', 'tg-ctx-tl-labels');
      const labelStride = Math.max(1, Math.ceil(points.length / 16));

      points.forEach((pt, idx) => {
        const col = createEl(
          doc,
          'div',
          `tg-ctx-tl-col ${currentMode === 'delta' ? 'is-delta' : ''} ${pinnedPointIndex === idx ? 'is-selected' : ''} ${pt.isInherited ? 'is-inherited' : ''}`.trim()
        );
        col.setAttribute('data-index', String(idx));
        col.setAttribute('tabindex', '0');
        col.setAttribute('role', 'button');
        col.setAttribute(
          'aria-label',
          `Turn ${pt.turnIndex} 上下文 ${formatExactInt(pt.totalCtxTokens)} token`
        );
        if (timelineRestoreFocusOnCol && pinnedPointIndex === idx) {
          colToFocus = col;
        }

        // 柱顶事件与里程碑旗标
        const ptEvents = Array.isArray(pt.events) ? pt.events : [];
        const ptMilestones = Array.isArray(pt.milestones) ? pt.milestones : [];
        if (ptEvents.length > 0 || ptMilestones.length > 0) {
          const flags = createEl(doc, 'div', 'tg-ctx-tl-flags');
          for (const ev of ptEvents.slice(0, 2)) {
            const sevClass = ev.severity === 'danger'
              ? 'is-danger'
              : (ev.severity === 'warn' ? 'is-warn' : '');
            const dot = createEl(doc, 'span', `tg-ctx-tl-flag ${sevClass}`.trim());
            dot.setAttribute('title', `${ev.label}: ${ev.summary}`);
            flags.appendChild(dot);
          }
          for (const ms of ptMilestones.slice(0, 2)) {
            const sevClass = ms.severity === 'danger'
              ? 'is-danger'
              : (ms.severity === 'warn' ? 'is-warn' : 'is-milestone');
            const dot = createEl(doc, 'span', `tg-ctx-tl-flag ${sevClass}`.trim());
            dot.setAttribute('data-milestone-kind', ms.kind);
            dot.setAttribute('title', ms.label);
            flags.appendChild(dot);
          }
          col.appendChild(flags);
        }

        if (currentMode === 'total') {
          const heightPct = Math.max(2, Math.min(100, (pt.totalCtxTokens / scaleMaxTotal) * 100));
          const stack = createEl(doc, 'div', 'tg-ctx-tl-stack');
          stack.style.height = `${heightPct.toFixed(2)}%`;

          let catSum = 0;
          const catEntries: Array<{ key: ContextCategoryKey; val: number }> = [];
          for (const key of STACKABLE_CATEGORY_KEYS) {
            const val = toSafeNum(pt.byCategory?.[key], 0);
            if (val > 0) {
              catSum += val;
              catEntries.push({ key, val });
            }
          }

          if (catEntries.length === 0) {
            const fallbackSeg = createEl(doc, 'div', 'tg-ctx-tl-stack-seg tg-ctx-tone-blue');
            fallbackSeg.style.height = '100%';
            stack.appendChild(fallbackSeg);
          } else {
            const denom = Math.max(catSum, pt.totalCtxTokens, 1);
            for (const entry of catEntries) {
              const meta = getCategoryMeta(entry.key);
              const seg = createEl(doc, 'div', `tg-ctx-tl-stack-seg ${toneClass(meta.tone)}`);
              seg.style.height = `${((entry.val / denom) * 100).toFixed(2)}%`;
              stack.appendChild(seg);
            }
          }
          col.appendChild(stack);
        } else {
          // Delta 模式上下半区
          const posHalf = createEl(doc, 'div', 'tg-ctx-tl-delta-half-pos');
          posHalf.style.height = `${posTrackPct.toFixed(2)}%`;
          const negHalf = createEl(doc, 'div', 'tg-ctx-tl-delta-half-neg');
          negHalf.style.height = `${negTrackPct.toFixed(2)}%`;

          if (pt.deltaCtxTokens > 0) {
            const hPct = Math.max(4, Math.min(100, (pt.deltaCtxTokens / maxPosDelta) * 100));
            const stack = createEl(doc, 'div', 'tg-ctx-tl-stack');
            stack.style.height = `${hPct.toFixed(2)}%`;

            let dSum = 0;
            const dEntries: Array<{ key: ContextCategoryKey; val: number }> = [];
            for (const key of STACKABLE_CATEGORY_KEYS) {
              const val = toSafeNum(pt.deltaByCategory?.[key], 0);
              if (val > 0) {
                dSum += val;
                dEntries.push({ key, val });
              }
            }
            if (dEntries.length === 0) {
              const seg = createEl(doc, 'div', 'tg-ctx-tl-stack-seg tg-ctx-tone-blue');
              seg.style.height = '100%';
              stack.appendChild(seg);
            } else {
              for (const entry of dEntries) {
                const meta = getCategoryMeta(entry.key);
                const seg = createEl(doc, 'div', `tg-ctx-tl-stack-seg ${toneClass(meta.tone)}`);
                seg.style.height = `${((entry.val / Math.max(1, dSum)) * 100).toFixed(2)}%`;
                stack.appendChild(seg);
              }
            }
            posHalf.appendChild(stack);
          } else if (pt.deltaCtxTokens < 0 && maxNegDelta > 0) {
            const nPct = Math.max(6, Math.min(100, (Math.abs(pt.deltaCtxTokens) / maxNegDelta) * 100));
            const negBar = createEl(doc, 'div', 'tg-ctx-tl-delta-neg-bar');
            negBar.style.height = `${nPct.toFixed(2)}%`;
            negHalf.appendChild(negBar);
          }

          col.appendChild(posHalf);
          col.appendChild(negHalf);
        }

        col.addEventListener('mouseenter', () => {
          showTooltip(pt, idx);
          updateBrowserHoverPreview(pt);
        });
        col.addEventListener('mouseleave', () => {
          hideTooltip();
          updateBrowserHoverPreview(null);
        });
        col.addEventListener('focus', () => {
          showTooltip(pt, idx);
          updateBrowserHoverPreview(pt);
        });
        col.addEventListener('blur', () => {
          hideTooltip();
          updateBrowserHoverPreview(null);
        });
        col.addEventListener('click', () => {
          pinnedPointIndex = pinnedPointIndex === idx ? null : idx;
          renderTimeline();
        });
        col.addEventListener('keydown', (ev: KeyboardEvent) => {
          if (handleBarArrowKey(ev)) {
            ev.stopPropagation();
            return;
          }
          if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            ev.stopPropagation();
            pinnedPointIndex = pinnedPointIndex === idx ? null : idx;
            renderTimeline();
          }
        });

        barsWrap.appendChild(col);

        const lblText = idx % labelStride === 0 || idx === points.length - 1
          ? (currentGranularity === 'turn' ? `T${pt.turnIndex}` : `#${idx + 1}`)
          : '';
        labelsRow.appendChild(createEl(doc, 'span', 'tg-ctx-tl-lbl', lblText));
      });

      if (overlayRes) {
        overlayRes.svg.style.zIndex = '3';
        barsWrap.appendChild(overlayRes.svg);
      }

      canvas.appendChild(barsWrap);
      canvas.appendChild(labelsRow);
      viewport.appendChild(canvas);
      const viewportWrap = createEl(doc, 'div', 'tg-ctx-tl-wrap');
      viewportWrap.appendChild(viewport);
      viewportWrap.appendChild(tooltip);
      card.appendChild(viewportWrap);
    }

    // 常驻 3 行选中步摘要卡（对齐 dsh-context RequestDetail：默认展示最新步，高度稳定不跳动）
    const activeIdx = pinnedPointIndex !== null && points[pinnedPointIndex]
      ? pinnedPointIndex
      : (points.length > 0 ? points.length - 1 : -1);
    const isManuallyPinned = pinnedPointIndex !== null && Boolean(points[pinnedPointIndex]);
    if (activeIdx >= 0 && points[activeIdx]) {
      const pt = points[activeIdx];
      const targetJumpIdx = resolveTimelineStepIndex(pt);
      const pinned = createEl(doc, 'div', `tg-ctx-tl-pinned ${isManuallyPinned ? 'is-pinned' : ''}`.trim());
      const pHead = createEl(doc, 'div', 'tg-ctx-tl-brief-head');
      const pTitle = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
      const prefixTag = isManuallyPinned ? '固定检查' : '最新';
      pTitle.appendChild(
        createEl(
          doc,
          'span',
          'tg-ctx-tl-brief-title',
          currentGranularity === 'turn'
            ? `${prefixTag} · 第 ${pt.turnIndex} 轮`
            : `${prefixTag} · 第 ${pt.turnIndex} 轮 / Req #${pt.generationIdx}`
        )
      );
      pTitle.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub tg-ctx-mono', pt.modelLabel || pt.model));
      pTitle.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub tg-ctx-num', formatTime(pt.tsMs)));
      if (pt.isInherited) {
        pTitle.appendChild(createEl(doc, 'span', 'tg-ctx-badge', '继承前缀 · 不重复计费'));
      }
      pHead.appendChild(pTitle);

      const pActions = createEl(doc, 'div', 'tg-ctx-pill-group');
      if (targetJumpIdx !== null) {
        const snapBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm tg-ctx-btn-primary', '按此步还原快照');
        snapBtn.type = 'button';
        snapBtn.addEventListener('click', () => {
          void selectSnapshotStep(targetJumpIdx);
        });
        pActions.appendChild(snapBtn);
      }

      if (isManuallyPinned) {
        const closePinBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm tg-ctx-btn-ghost');
        closePinBtn.type = 'button';
        closePinBtn.appendChild(createIconSpan(doc, 'close'));
        closePinBtn.appendChild(doc.createTextNode('取消固定'));
        closePinBtn.addEventListener('click', () => {
          pinnedPointIndex = null;
          renderTimeline();
        });
        pActions.appendChild(closePinBtn);
      }
      pHead.appendChild(pActions);
      pinned.appendChild(pHead);

      // 紧凑单行指标流（替代原 8 格占屏大网格）
      const ptDur = typeof pt.durationMs === 'number' && Number.isFinite(pt.durationMs)
        ? pt.durationMs
        : ((typeof pt.ttftMs === 'number' || typeof pt.streamingMs === 'number')
            ? (toSafeNum(pt.ttftMs, 0) + toSafeNum(pt.streamingMs, 0))
            : null);
      const hitStr = typeof pt.cacheHitRatePct === 'number' && Number.isFinite(pt.cacheHitRatePct)
        ? `${pt.cacheHitRatePct.toFixed(1)}%`
        : '--';
      const tpsStr = typeof pt.tps === 'number' && Number.isFinite(pt.tps) && pt.tps > 0
        ? `${pt.tps.toFixed(1)} tok/s`
        : '--';

      const inlineMetrics = createEl(doc, 'div', 'tg-ctx-tl-inline-metrics');
      const mkInline = (k: string, v: string) => {
        const span = createEl(doc, 'span', 'tg-ctx-tl-im');
        span.appendChild(createEl(doc, 'span', 'tg-ctx-tl-im-k', k));
        span.appendChild(createEl(doc, 'strong', 'tg-ctx-tl-im-v', v));
        return span;
      };
      inlineMetrics.appendChild(mkInline('实际', formatTokens(pt.totalCtxTokens)));
      inlineMetrics.appendChild(mkInline('输出', `${formatTokens(pt.outputTokens)}(${formatTokens(pt.thinkingTokens)}/${formatTokens(pt.answerTokens)})`));
      inlineMetrics.appendChild(mkInline('缓存', hitStr));
      inlineMetrics.appendChild(mkInline('吞吐', tpsStr));
      inlineMetrics.appendChild(mkInline('耗时', formatDuration(ptDur)));
      inlineMetrics.appendChild(
        mkInline('费用', pt.isInherited ? `${formatUsd(pt.estimatedCostUsd)} (继承不重复计费)` : formatUsd(pt.estimatedCostUsd))
      );
      pinned.appendChild(inlineMetrics);

      if (Array.isArray(pt.milestones) && pt.milestones.length > 0) {
        const msWrap = createEl(doc, 'div', 'tg-ctx-tl-milestones');
        for (const ms of pt.milestones) {
          const sevCls = ms.severity === 'danger' ? 'is-danger' : (ms.severity === 'warn' ? 'is-warn' : 'is-primary');
          const badge = createEl(doc, 'span', `tg-ctx-badge ${sevCls}`.trim(), formatMilestoneDisplayLabel(pt, ms));
          badge.setAttribute('data-milestone-kind', ms.kind);
          msWrap.appendChild(badge);
        }
        pinned.appendChild(msWrap);
      }

      if (pt.summaryLines.length > 0) {
        const summaryBtn = createEl(doc, 'button', 'tg-ctx-tl-summary-lines');
        summaryBtn.type = 'button';
        summaryBtn.setAttribute('title', targetJumpIdx !== null ? `点击定位至上下文浏览器步骤 #${targetJumpIdx}` : '');
        const displayLines = pt.summaryLines.slice(0, 3);
        for (let slIdx = 0; slIdx < displayLines.length; slIdx++) {
          summaryBtn.appendChild(
            createEl(doc, 'span', 'tg-ctx-tl-summary-line', formatSummaryLineDisplay(pt, displayLines[slIdx], slIdx))
          );
        }
        if (targetJumpIdx !== null) {
          summaryBtn.addEventListener('click', () => jumpToStep(targetJumpIdx));
        }
        pinned.appendChild(summaryBtn);
      }

      if (pt.events.length > 0) {
        const evWrap = createEl(doc, 'div', 'tg-ctx-tl-events');
        for (const ev of pt.events) {
          const sevCls = ev.severity === 'danger' ? 'is-danger' : (ev.severity === 'warn' ? 'is-warn' : '');
          const evLine = createEl(doc, 'span', `tg-ctx-badge ${sevCls}`.trim(), `${ev.label}: ${ev.summary}`);
          evWrap.appendChild(evLine);
        }
        pinned.appendChild(evWrap);
      }

      card.appendChild(pinned);
    }

    timelineSlot.appendChild(card);

    if (timelineRestoreFocusOnCol) {
      timelineRestoreFocusOnCol = false;
      if (colToFocus && typeof colToFocus.focus === 'function') {
        try {
          colToFocus.focus();
        } catch {
          // 忽略聚焦异常
        }
      }
    }
    if (timelineRestoreFocusOnRibbon) {
      timelineRestoreFocusOnRibbon = false;
      if (ribbonWrapToFocus && typeof ribbonWrapToFocus.focus === 'function') {
        try {
          ribbonWrapToFocus.focus();
        } catch {
          // 忽略聚焦异常
        }
      }
    }
  }

  /* --------------------------------------------------------------------------
   * 3.5 游标分页共用辅助 + 缓存重建与上下文事件卡片渲染
   * -------------------------------------------------------------------------- */
  function minNonNegativeInt<T>(list: readonly T[], pick: (item: T) => unknown): number | null {
    let min: number | null = null;
    for (let i = 0; i < list.length; i++) {
      const val = pick(list[i]);
      if (typeof val === 'number' && Number.isInteger(val) && val >= 0) {
        if (min === null || val < min) min = val;
      }
    }
    return min;
  }

  function resolveHistoryBeforeCursor(part: SessionHistoryPart): number | null {
    if (historyNextBeforeMap.has(part)) {
      const cached = historyNextBeforeMap.get(part) ?? null;
      return typeof cached === 'number' && Number.isInteger(cached) && cached >= 0 ? cached : null;
    }
    if (part === 'steps') {
      const nextBefore = sessionData?.pagination?.stepsNextBefore;
      if (typeof nextBefore === 'number' && Number.isInteger(nextBefore) && nextBefore >= 0) {
        return nextBefore;
      }
      return minNonNegativeInt(sessionData?.steps || [], (s) => s?.stepIndex);
    }
    if (part === 'events') {
      return minNonNegativeInt(sessionData?.events || [], (e) => e?.stepIndex);
    }
    if (part === 'commands') {
      return minNonNegativeInt(sessionData?.commandActivity?.executions || [], (c) => c?.stepIndex);
    }
    return minNonNegativeInt(sessionData?.fileActivity || [], (f) => f?.lastStepIndex);
  }

  function mergeSessionHistoryItems(part: SessionHistoryPart, items: unknown[]): void {
    if (!sessionData) return;
    if (part === 'steps') {
      const existing = Array.isArray(sessionData.steps) ? sessionData.steps : [];
      const map = new Map<number, ContextBrowserStepSummary>();
      for (const it of items as ContextBrowserStepSummary[]) {
        if (it && typeof it.stepIndex === 'number' && Number.isInteger(it.stepIndex) && it.stepIndex >= 0) {
          map.set(it.stepIndex, it);
        }
      }
      for (const s of existing) {
        if (s && typeof s.stepIndex === 'number' && Number.isInteger(s.stepIndex) && s.stepIndex >= 0) {
          map.set(s.stepIndex, s);
        }
      }
      const merged = [...map.values()].sort((a, b) => a.stepIndex - b.stepIndex);
      const addedLen = merged.length - existing.length;
      sessionData.steps = merged;
      if (addedLen > 0) browserVisibleLimit += addedLen;
    } else if (part === 'events') {
      const existing = Array.isArray(sessionData.events) ? sessionData.events : [];
      const map = new Map<string, SessionEventFlag>();
      const evKey = (e: SessionEventFlag) => e.id || `${e.type}:${e.stepIndex ?? 'n'}:${e.tsMs}`;
      for (const it of items as SessionEventFlag[]) {
        if (it) map.set(evKey(it), it);
      }
      for (const e of existing) {
        map.set(evKey(e), e);
      }
      sessionData.events = [...map.values()].sort(
        (a, b) =>
          ((typeof a.stepIndex === 'number' ? a.stepIndex : -1) -
            (typeof b.stepIndex === 'number' ? b.stepIndex : -1)) ||
          ((a.tsMs ?? 0) - (b.tsMs ?? 0))
      );
    } else if (part === 'commands') {
      const existing = Array.isArray(sessionData.commandActivity?.executions)
        ? sessionData.commandActivity.executions
        : [];
      const map = new Map<string, CommandExecutionItem>();
      const cmdUniq = (c: CommandExecutionItem) => `${c.stepIndex}:${c.tsMs ?? 0}:${c.program}:${c.command}`;
      for (const it of items as CommandExecutionItem[]) {
        if (it) map.set(cmdUniq(it), it);
      }
      for (const c of existing) {
        map.set(cmdUniq(c), c);
      }
      if (sessionData.commandActivity) {
        sessionData.commandActivity.executions = [...map.values()].sort(
          (a, b) => (a.stepIndex - b.stepIndex) || ((a.tsMs ?? 0) - (b.tsMs ?? 0))
        );
      }
    } else if (part === 'files') {
      const existing = Array.isArray(sessionData.fileActivity) ? sessionData.fileActivity : [];
      const map = new Map<string, FileActivityItem>();
      for (const it of items as FileActivityItem[]) {
        if (it && it.path) map.set(it.path, it);
      }
      for (const f of existing) {
        map.set(f.path, f);
      }
      sessionData.fileActivity = [...map.values()].sort(
        (a, b) => (b.lastStepIndex - a.lastStepIndex) || (b.totalOps - a.totalOps)
      );
    }
  }

  function hasStepInSection(section: ContextFocusSection, stepIndex: number): boolean {
    if (!sessionData) return false;
    if (section === 'browser') {
      return (sessionData.steps || []).some((s) => s.stepIndex === stepIndex);
    }
    if (section === 'events') {
      return (sessionData.events || []).some((e) => e.stepIndex === stepIndex);
    }
    if (section === 'commands') {
      return (sessionData.commandActivity?.executions || []).some((c) => c.stepIndex === stepIndex);
    }
    return (sessionData.fileActivity || []).some(
      (f) =>
        f.lastStepIndex === stepIndex ||
        (Array.isArray(f.operations) && f.operations.some((op) => op.stepIndex === stepIndex))
    );
  }

  function rerenderSection(section: ContextFocusSection): void {
    if (section === 'browser') renderBrowser();
    else if (section === 'events') renderEvents();
    else if (section === 'commands') renderCommandActivity();
    else renderFileActivity();
  }

  function renderFocusNotice(section: ContextFocusSection, part: SessionHistoryPart | null): HTMLElement | null {
    const notice = focusNoticeMap.get(section);
    if (!notice) return null;

    const bar = createEl(doc, 'div', 'tg-ctx-focus-notice');
    bar.setAttribute('role', 'status');
    bar.setAttribute('data-focus-notice-section', section);
    bar.setAttribute('data-focus-notice-step', String(notice.stepIndex));

    const msgText = notice.inEarlierPage && part !== null
      ? `步骤 #${notice.stepIndex} 位于更早历史分页中，尚未加载`
      : `当前已加载记录中未找到步骤 #${notice.stepIndex}`;
    bar.appendChild(createEl(doc, 'span', 'tg-ctx-focus-notice-text', msgText));

    const actions = createEl(doc, 'div', 'tg-ctx-pill-group');
    if (notice.inEarlierPage && part !== null) {
      const loading = loadingHistoryParts.has(part);
      const loadBtn = createEl(
        doc,
        'button',
        'tg-ctx-btn tg-ctx-btn-sm tg-ctx-btn-primary',
        loading ? '加载更早历史中...' : '加载更早历史'
      );
      loadBtn.type = 'button';
      loadBtn.disabled = loading;
      loadBtn.setAttribute('data-focus-load-history', part);
      loadBtn.addEventListener('click', () => {
        void loadOlderHistory(part);
      });
      actions.appendChild(loadBtn);
    }
    const closeBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm tg-ctx-btn-ghost', '关闭');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '关闭提示');
    closeBtn.addEventListener('click', () => {
      focusNoticeMap.delete(section);
      rerenderSection(section);
    });
    actions.appendChild(closeBtn);
    bar.appendChild(actions);
    return bar;
  }

  async function loadOlderHistory(part: SessionHistoryPart): Promise<void> {
    if (!sessionData || !currentConversationId || loadingHistoryParts.has(part)) return;
    const epochAtCall = conversationEpoch;
    const histEpochAtCall = historyEpoch;
    const convAtCall = currentConversationId;
    const beforeStepIndex = resolveHistoryBeforeCursor(part);

    loadingHistoryParts.add(part);
    historyErrorMap.delete(part);
    const rerenderPart = () => {
      if (part === 'steps') renderBrowser();
      else if (part === 'events') renderEvents();
      else if (part === 'commands') renderCommandActivity();
      else renderFileActivity();
    };
    rerenderPart();

    let autoFocusedSection: ContextFocusSection | null = null;

    try {
      const res = await options.callHost('insights.sessionHistory', {
        conversationId: convAtCall,
        part,
        beforeStepIndex,
        limit: 200
      }) as InsightsSessionHistoryResponse;

      if (
        unmounted ||
        epochAtCall !== conversationEpoch ||
        histEpochAtCall !== historyEpoch ||
        convAtCall !== currentConversationId
      ) {
        return;
      }

      if (res && res.found && Array.isArray(res.items)) {
        mergeSessionHistoryItems(part, res.items);
        const rawNext = res.nextBeforeStepIndex;
        const validNextCursor =
          typeof rawNext === 'number' && Number.isInteger(rawNext) && rawNext >= 0 ? rawNext : null;
        const cursorAdvanced =
          validNextCursor !== null && (beforeStepIndex === null || validNextCursor < beforeStepIndex);
        const hasMoreValid = Boolean(res.hasMore) && res.items.length > 0 && cursorAdvanced;

        if (hasMoreValid) {
          historyNextBeforeMap.set(part, validNextCursor);
        } else {
          historyNextBeforeMap.set(part, null);
          historyExhaustedParts.add(part);
        }

        if (sessionData.pagination) {
          if (part === 'steps') {
            sessionData.pagination.stepsTotal = Math.max(sessionData.pagination.stepsTotal, res.total || 0);
            sessionData.pagination.stepsTruncated = hasMoreValid;
            sessionData.pagination.stepsNextBefore = hasMoreValid ? validNextCursor : null;
          } else if (part === 'events') {
            sessionData.pagination.eventsTotal = Math.max(sessionData.pagination.eventsTotal, res.total || 0);
            sessionData.pagination.eventsTruncated = hasMoreValid;
          } else if (part === 'commands') {
            sessionData.pagination.commandsTotal = Math.max(sessionData.pagination.commandsTotal, res.total || 0);
            sessionData.pagination.commandsTruncated = hasMoreValid;
          }
        }

        const targetSec: ContextFocusSection | null =
          part === 'steps' ? 'browser' : (part === 'events' ? 'events' : (part === 'commands' ? 'commands' : null));
        if (targetSec) {
          const pendingNotice = focusNoticeMap.get(targetSec);
          if (pendingNotice) {
            if (hasStepInSection(targetSec, pendingNotice.stepIndex)) {
              autoFocusedSection = targetSec;
            } else if (!hasMoreValid) {
              focusNoticeMap.set(targetSec, { stepIndex: pendingNotice.stepIndex, inEarlierPage: false });
            }
          }
        }
      } else {
        historyErrorMap.set(part, '未能加载更早历史记录');
      }
    } catch (err) {
      if (
        unmounted ||
        epochAtCall !== conversationEpoch ||
        histEpochAtCall !== historyEpoch ||
        convAtCall !== currentConversationId
      ) {
        return;
      }
      historyErrorMap.set(part, err instanceof Error ? err.message : '加载更早历史失败');
    } finally {
      if (
        epochAtCall === conversationEpoch &&
        histEpochAtCall === historyEpoch &&
        convAtCall === currentConversationId
      ) {
        loadingHistoryParts.delete(part);
        if (!unmounted) {
          if (autoFocusedSection) {
            const pendingNotice = focusNoticeMap.get(autoFocusedSection);
            if (pendingNotice) {
              executeFocusStep(pendingNotice.stepIndex, autoFocusedSection);
            } else {
              rerenderPart();
            }
          } else {
            rerenderPart();
          }
        }
      }
    }
  }

  function renderHistoryPaginationBar(
    part: SessionHistoryPart,
    shownCount: number,
    totalCount: number
  ): HTMLElement | null {
    const pag = sessionData?.pagination;
    if (!pag) return null;
    const isTruncated = part === 'steps'
      ? Boolean(pag.stepsTruncated)
      : (part === 'events' ? Boolean(pag.eventsTruncated) : (part === 'commands' ? Boolean(pag.commandsTruncated) : false));
    if (!isTruncated || historyExhaustedParts.has(part)) {
      return null;
    }

    const bar = createEl(doc, 'div', 'tg-ctx-history-bar');
    bar.setAttribute('data-history-part', part);
    const left = createEl(doc, 'div', 'tg-ctx-pill-group');
    const safeTotal = Math.max(shownCount, toSafeNum(totalCount, shownCount));
    left.appendChild(
      createEl(
        doc,
        'span',
        'tg-ctx-card-sub',
        `已显示最近 ${shownCount} / 共 ${safeTotal} 条（避免单次超限）`
      )
    );
    const errText = historyErrorMap.get(part);
    if (errText) {
      left.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-danger', errText));
    }
    bar.appendChild(left);

    const loading = loadingHistoryParts.has(part);
    const loadBtn = createEl(
      doc,
      'button',
      'tg-ctx-btn tg-ctx-btn-sm tg-ctx-btn-primary',
      loading ? '加载更早历史中...' : '加载更早历史'
    );
    loadBtn.type = 'button';
    loadBtn.disabled = loading;
    loadBtn.setAttribute('data-history-load', part);
    loadBtn.addEventListener('click', () => {
      void loadOlderHistory(part);
    });
    bar.appendChild(loadBtn);
    return bar;
  }

  function renderAttributionBlock(attr: CacheDropAttribution): HTMLElement {
    const box = createEl(doc, 'div', 'tg-ctx-attr-box');
    const top = createEl(doc, 'div', 'tg-ctx-event-head');
    const left = createEl(doc, 'div', 'tg-ctx-event-left');

    const confLabel = attr.confidence === 'high' ? '高置信' : (attr.confidence === 'medium' ? '中置信' : '低置信');
    left.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-primary', `归因: ${attr.label}`));
    left.appendChild(createEl(doc, 'span', 'tg-ctx-badge', confLabel));
    if (attr.estimatedWasteUsd > 0) {
      left.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-danger', `估算浪费 ${formatUsd(attr.estimatedWasteUsd)}`));
    }
    top.appendChild(left);

    if (attr.prevCtxTokens > 0 || attr.currCtxTokens > 0) {
      top.appendChild(
        createEl(
          doc,
          'span',
          'tg-ctx-card-sub tg-ctx-mono',
          `${formatTokens(attr.prevCtxTokens)} -> ${formatTokens(attr.currCtxTokens)}`
        )
      );
    }
    box.appendChild(top);

    if (attr.detail) {
      box.appendChild(createEl(doc, 'div', 'tg-ctx-card-sub', attr.detail));
    }

    if (attr.changedFiles && attr.changedFiles.length > 0) {
      const filesList = createEl(doc, 'div', 'tg-ctx-attr-files');
      for (const f of attr.changedFiles) {
        const row = createEl(doc, 'div', 'tg-ctx-attr-file');
        const fLeft = createEl(doc, 'span');
        fLeft.style.display = 'inline-flex';
        fLeft.style.alignItems = 'center';
        fLeft.style.gap = '6px';
        fLeft.appendChild(
          createEl(doc, 'span', 'tg-ctx-badge', CHANGE_TYPE_LABELS[f.changeType] || f.changeType)
        );
        fLeft.appendChild(createEl(doc, 'span', '', f.displayPath || f.path));
        row.appendChild(fLeft);

        const deltaSign = f.deltaTokens >= 0 ? '+' : '';
        row.appendChild(
          createEl(
            doc,
            'span',
            'tg-ctx-card-sub',
            `${deltaSign}${f.deltaTokens} tok (${f.deltaBytes >= 0 ? '+' : ''}${f.deltaBytes} B)`
          )
        );
        filesList.appendChild(row);
      }
      box.appendChild(filesList);
    }

    return box;
  }

  function renderEvents(): void {
    clearElement(eventsSlot);
    const events = sessionData?.events || [];

    const card = createEl(doc, 'section', 'tg-ctx-card tg-ctx-events-card');
    const head = createEl(doc, 'div', 'tg-ctx-card-head');
    const titleWrap = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
    titleWrap.appendChild(createIconSpan(doc, 'events'));
    titleWrap.appendChild(createEl(doc, 'h3', 'tg-ctx-card-title', '上下文事件'));
    const evTotal = sessionData?.pagination?.eventsTruncated
      ? Math.max(events.length, sessionData.pagination.eventsTotal)
      : events.length;
    titleWrap.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', `${evTotal} 条`));
    head.appendChild(titleWrap);

    const pills = createEl(doc, 'div', 'tg-ctx-pill-group');
    const countsByType = new Map<string, number>();
    for (const ev of events) {
      countsByType.set(ev.type, (countsByType.get(ev.type) || 0) + 1);
    }
    for (const def of EVENT_FILTER_DEFS) {
      const cnt = def.key === 'all' ? events.length : (countsByType.get(def.key) || 0);
      const pill = createEl(
        doc,
        'button',
        `tg-ctx-pill ${eventFilter === def.key ? 'is-active' : ''} ${cnt === 0 && def.key !== 'all' ? 'is-muted' : ''}`.trim(),
        `${def.label} ${cnt}`
      );
      pill.type = 'button';
      pill.addEventListener('click', () => {
        eventFilter = def.key;
        renderEvents();
      });
      pills.appendChild(pill);
    }
    head.appendChild(pills);
    card.appendChild(head);

    const eventsFocusNotice = renderFocusNotice('events', 'events');
    if (eventsFocusNotice) {
      card.appendChild(eventsFocusNotice);
    }

    const historyBar = renderHistoryPaginationBar(
      'events',
      events.length,
      sessionData?.pagination?.eventsTotal ?? events.length
    );
    if (historyBar) {
      card.appendChild(historyBar);
    }

    const filtered: SessionEventFlag[] = eventFilter === 'all'
      ? events
      : events.filter((e) => e.type === eventFilter);

    if (filtered.length === 0) {
      const isFiltered = events.length > 0 && eventFilter !== 'all';
      card.appendChild(
        createInlineEmptyState(
          events.length === 0 ? '本会话暂无缓存重建或上下文异常事件' : '当前筛选条件下无匹配事件',
          isFiltered
            ? () => {
                eventFilter = 'all';
                renderEvents();
              }
            : undefined
        )
      );
      eventsSlot.appendChild(card);
      return;
    }

    const list = createEl(doc, 'div', 'tg-ctx-events-list tg-ctx-fixed-scroll');
    for (let evIdx = 0; evIdx < filtered.length; evIdx++) {
      const ev = filtered[evIdx];
      const evKey = ev.id || `${ev.type}:${ev.stepIndex ?? 'n'}:${ev.tsMs}:${evIdx}`;
      const sevClass = ev.severity === 'danger' ? 'is-danger' : (ev.severity === 'warn' ? 'is-warn' : '');
      const isHighlightedEv = highlightedEventStepIndex !== null && ev.stepIndex === highlightedEventStepIndex;
      const item = createEl(
        doc,
        'article',
        `tg-ctx-event-item ${sevClass} ${isHighlightedEv ? 'is-highlighted' : ''}`.trim()
      );
      if (ev.stepIndex !== null) {
        item.setAttribute('data-step-index', String(ev.stepIndex));
      }

      const eHead = createEl(doc, 'div', 'tg-ctx-event-head');
      const eLeft = createEl(doc, 'div', 'tg-ctx-event-left');
      const typeBadgeCls = ev.severity === 'danger' ? 'is-danger' : (ev.severity === 'warn' ? 'is-warn' : 'is-primary');
      eLeft.appendChild(createEl(doc, 'span', `tg-ctx-badge ${typeBadgeCls}`, ev.label));
      const sumEl = createEl(doc, 'span', 'tg-ctx-event-summary', ev.summary);
      sumEl.setAttribute('title', ev.summary);
      eLeft.appendChild(sumEl);
      eHead.appendChild(eLeft);

      const eRight = createEl(doc, 'div', 'tg-ctx-event-right');
      if (ev.turnIndex !== null) {
        eRight.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub tg-ctx-num', `T${ev.turnIndex}`));
      }
      if (ev.generationIdx !== null) {
        eRight.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub tg-ctx-num', `#${ev.generationIdx}`));
      }
      eRight.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub tg-ctx-num', formatTime(ev.tsMs)));

      if (ev.attribution) {
        const attrOpen = expandedEventAttributions.has(evKey);
        const attrBtn = createEl(
          doc,
          'button',
          'tg-ctx-link-btn',
          attrOpen ? '收起归因' : '归因'
        );
        attrBtn.type = 'button';
        attrBtn.setAttribute('data-action', 'toggle-event-attr');
        attrBtn.setAttribute('aria-expanded', String(attrOpen));
        attrBtn.addEventListener('click', () => {
          if (expandedEventAttributions.has(evKey)) {
            expandedEventAttributions.delete(evKey);
          } else {
            expandedEventAttributions.add(evKey);
          }
          renderEvents();
        });
        eRight.appendChild(attrBtn);
      }

      if (ev.stepIndex !== null) {
        const jumpBtn = createEl(doc, 'button', 'tg-ctx-link-btn', `#${ev.stepIndex}`);
        jumpBtn.type = 'button';
        jumpBtn.setAttribute('title', `定位步骤 #${ev.stepIndex}`);
        jumpBtn.addEventListener('click', () => jumpToStep(ev.stepIndex));
        eRight.appendChild(jumpBtn);
      }
      eHead.appendChild(eRight);
      item.appendChild(eHead);

      if (ev.attribution && expandedEventAttributions.has(evKey)) {
        item.appendChild(renderAttributionBlock(ev.attribution));
      }

      list.appendChild(item);
    }
    card.appendChild(list);
    eventsSlot.appendChild(card);
  }

  /* --------------------------------------------------------------------------
   * 3.6 上下文浏览器渲染（分类 / DNA / Treemap + 历史快照 Diff + RichText + 分页）
   * -------------------------------------------------------------------------- */
  async function ensureStepDetailLoaded(stepIndex: number, includeFull: boolean): Promise<void> {
    const cacheKey = `${stepIndex}:${includeFull ? 1 : 0}`;
    if (stepDetailsCache.has(cacheKey)) {
      renderBrowser();
      if (expandedCommands.size > 0) renderCommandActivity();
      return;
    }

    const targetLoadingSet = includeFull ? stepFullLoadingSet : stepLoadingSet;
    if (targetLoadingSet.has(stepIndex)) return;
    const epochAtCall = conversationEpoch;
    const convAtCall = currentConversationId;
    targetLoadingSet.add(stepIndex);
    stepErrorMap.delete(stepIndex);
    renderBrowser();
    if (expandedCommands.size > 0) renderCommandActivity();

    try {
      const detail = await options.callHost('insights.stepDetail', {
        conversationId: convAtCall,
        stepIndex,
        includeFull
      }) as InsightsStepDetailResponse;

      if (unmounted || epochAtCall !== conversationEpoch || convAtCall !== currentConversationId) {
        return;
      }

      if (detail && detail.found) {
        stepDetailsCache.set(cacheKey, detail);
        if (includeFull) {
          stepDetailsCache.set(`${stepIndex}:1`, detail);
        }
      } else {
        stepErrorMap.set(stepIndex, '未能读取该步骤的详细正文');
      }
    } catch (err) {
      if (unmounted || epochAtCall !== conversationEpoch || convAtCall !== currentConversationId) {
        return;
      }
      stepErrorMap.set(stepIndex, err instanceof Error ? err.message : '加载步骤详情失败');
    } finally {
      if (epochAtCall === conversationEpoch && convAtCall === currentConversationId) {
        targetLoadingSet.delete(stepIndex);
      }
      if (!unmounted && epochAtCall === conversationEpoch && convAtCall === currentConversationId) {
        renderBrowser();
        if (expandedCommands.size > 0) renderCommandActivity();
      }
    }
  }

  function getCachedStepDetail(stepIndex: number): InsightsStepDetailResponse | null {
    return stepDetailsCache.get(`${stepIndex}:1`) || stepDetailsCache.get(`${stepIndex}:0`) || null;
  }

  async function loadSessionDelta(): Promise<void> {
    if (unmounted || snapshotSeq === null || !currentConversationId) return;
    const reqId = ++deltaReqSeq;
    const epochAtCall = conversationEpoch;
    const convAtCall = currentConversationId;
    const targetSeq = snapshotSeq;
    const targetBaseSeq = customBaseSeq;
    const targetBaseMode = deltaBaseMode;

    deltaLoading = true;
    deltaError = '';
    renderBrowser();

    try {
      const res = await options.callHost('insights.sessionDelta', {
        conversationId: convAtCall,
        seq: targetSeq,
        baseSeq: targetBaseSeq,
        baseMode: targetBaseMode
      }) as InsightsSessionDeltaResponse;

      if (
        unmounted ||
        epochAtCall !== conversationEpoch ||
        convAtCall !== currentConversationId ||
        reqId !== deltaReqSeq ||
        snapshotSeq !== targetSeq
      ) {
        return;
      }

      if (res && res.found) {
        deltaData = res;
        deltaError = '';
      } else {
        deltaData = null;
        deltaError = '未能还原该步骤的历史快照';
      }
    } catch (err) {
      if (
        unmounted ||
        epochAtCall !== conversationEpoch ||
        convAtCall !== currentConversationId ||
        reqId !== deltaReqSeq ||
        snapshotSeq !== targetSeq
      ) {
        return;
      }
      deltaData = null;
      deltaError = err instanceof Error ? err.message : '请求 insights.sessionDelta 失败';
    } finally {
      if (
        epochAtCall === conversationEpoch &&
        convAtCall === currentConversationId &&
        reqId === deltaReqSeq &&
        snapshotSeq === targetSeq
      ) {
        deltaLoading = false;
        if (!unmounted) renderBrowser();
      }
    }
  }

  function getActiveSnapshotDelta(): InsightsSessionDeltaResponse | null {
    return snapshotSeq !== null && deltaData?.found && (deltaData.seq === null || deltaData.seq === snapshotSeq)
      ? deltaData
      : null;
  }

  async function selectSnapshotStep(
    nextSeq: number | null,
    opts?: { baseSeq?: number | null; baseMode?: DeltaBaseMode }
  ): Promise<void> {
    if (nextSeq === null || !Number.isInteger(nextSeq) || nextSeq < 0) {
      snapshotSeq = null;
      customBaseSeq = null;
      deltaData = null;
      deltaLoading = false;
      deltaError = '';
      deltaReqSeq += 1;
      renderBrowser();
      return;
    }

    if (snapshotSeq !== nextSeq) {
      deltaData = null;
    }
    snapshotSeq = nextSeq;
    if (opts?.baseMode) {
      deltaBaseMode = normalizeDeltaBaseMode(opts.baseMode);
    }
    if (opts && Object.prototype.hasOwnProperty.call(opts, 'baseSeq')) {
      customBaseSeq = opts.baseSeq ?? null;
    } else if (customBaseSeq !== null && customBaseSeq >= nextSeq) {
      customBaseSeq = null;
    }
    safeScrollTarget(browserSlot);
    await loadSessionDelta();
  }

  function renderStepDetailBox(step: ContextBrowserStepSummary): HTMLElement {
    const box = createEl(doc, 'div', 'tg-ctx-step-detail');
    const detail = getCachedStepDetail(step.stepIndex);
    const errMsg = stepErrorMap.get(step.stepIndex);
    const loadingBase = stepLoadingSet.has(step.stepIndex);
    const loadingFull = stepFullLoadingSet.has(step.stepIndex);

    if (loadingBase && !detail) {
      box.appendChild(createEl(doc, 'div', 'tg-ctx-card-sub', '正在按需加载步骤全文与工具参数...'));
      return box;
    }

    if (errMsg && !detail) {
      const errWrap = createEl(doc, 'div', 'tg-ctx-detail-bar');
      errWrap.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-danger', errMsg));
      const retryBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm', '重试');
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', () => void ensureStepDetailLoaded(step.stepIndex, false));
      errWrap.appendChild(retryBtn);
      box.appendChild(errWrap);
      return box;
    }

    if (!detail) return box;

    // 顶部元信息与完整全文加载按钮
    const bar = createEl(doc, 'div', 'tg-ctx-detail-bar');
    const infoLeft = createEl(doc, 'div', 'tg-ctx-pill-group');
    const sourceLabel = detail.source === 'transcript_full'
      ? '完整全文 (transcript_full)'
      : (detail.source === 'transcript' ? '摘要日志 (transcript)' : '仅 SQLite 元数据');
    infoLeft.appendChild(
      createEl(doc, 'span', `tg-ctx-badge ${detail.source === 'transcript_full' ? 'is-ok' : ''}`.trim(), sourceLabel)
    );
    if (detail.model) {
      infoLeft.appendChild(createEl(doc, 'span', 'tg-ctx-badge tg-ctx-mono', detail.model));
    }
    if (detail.durationMs !== null) {
      infoLeft.appendChild(createEl(doc, 'span', 'tg-ctx-badge', `耗时 ${formatDuration(detail.durationMs)}`));
    }
    infoLeft.appendChild(
      createEl(
        doc,
        'span',
        'tg-ctx-card-sub',
        `输入 ${formatTokens(detail.tokens?.inputTokens)} · 缓存 ${formatTokens(detail.tokens?.cacheReadTokens)} · 思考 ${formatTokens(detail.tokens?.thinkingTokens)} · 回答 ${formatTokens(detail.tokens?.answerTokens)}`
      )
    );
    bar.appendChild(infoLeft);

    const actionsRight = createEl(doc, 'div', 'tg-ctx-pill-group');
    if ((detail.truncated || step.hasTruncatedContent) && detail.source !== 'transcript_full') {
      const fullBtn = createEl(
        doc,
        'button',
        'tg-ctx-btn tg-ctx-btn-sm tg-ctx-btn-primary',
        loadingFull ? '加载全文中...' : '加载完整全文'
      );
      fullBtn.type = 'button';
      fullBtn.disabled = loadingFull;
      fullBtn.addEventListener('click', () => void ensureStepDetailLoaded(step.stepIndex, true));
      actionsRight.appendChild(fullBtn);
    }
    bar.appendChild(actionsRight);
    box.appendChild(bar);

    if (errMsg) {
      const errWrap = createEl(doc, 'div', 'tg-ctx-detail-bar');
      errWrap.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-danger', errMsg));
      box.appendChild(errWrap);
    }

    // 思考内容（接入富文本查看器，支持 Raw / Markdown 与关键字查找）
    if (detail.thinking) {
      const sec = createEl(doc, 'div', 'tg-ctx-detail-section tg-ctx-thinking-section');
      sec.appendChild(
        createEl(
          doc,
          'div',
          'tg-ctx-detail-label',
          `思考推理 (${formatExactInt(detail.tokens?.thinkingTokens)} tok / ${detail.thinking.length} 字符)`
        )
      );
      sec.appendChild(
        createRichTextViewer(doc, {
          text: detail.thinking,
          defaultMode: 'raw',
          lang: 'plain',
          renderMarkdown: renderMarkdownForViewer
        })
      );
      box.appendChild(sec);
    }

    // 正文内容（接入富文本查看器，自动兼容 Markdown / JSON Tree / Raw 与关键字查找）
    if (detail.text) {
      const sec = createEl(doc, 'div', 'tg-ctx-detail-section');
      sec.appendChild(createEl(doc, 'div', 'tg-ctx-detail-label', '消息 / 回答正文'));
      sec.appendChild(
        createRichTextViewer(doc, {
          text: detail.text,
          renderMarkdown: renderMarkdownForViewer
        })
      );
      box.appendChild(sec);
    }

    const toolCalls = Array.isArray(detail.toolCalls) ? detail.toolCalls : [];
    const media = Array.isArray(detail.media) ? detail.media : [];

    // 工具调用列表（参数与返回分别接入 JSON Tree / 富文本查看器）
    if (toolCalls.length > 0) {
      const sec = createEl(doc, 'div', 'tg-ctx-detail-section');
      sec.appendChild(createEl(doc, 'div', 'tg-ctx-detail-label', `工具调用 (${toolCalls.length})`));
      for (const tc of toolCalls) {
        const tcCard = createEl(doc, 'div', 'tg-ctx-tool-card');
        const tcHead = createEl(doc, 'div', 'tg-ctx-detail-bar');
        const tcLeft = createEl(doc, 'div', 'tg-ctx-pill-group');
        tcLeft.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-primary tg-ctx-mono', tc.name));
        if (tc.isError) {
          tcLeft.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-danger', '执行失败'));
        } else if (tc.resultText !== undefined) {
          tcLeft.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-ok', '已完成'));
        }
        if (tc.truncated) {
          tcLeft.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-warn', '已截断'));
        }
        tcHead.appendChild(tcLeft);
        tcCard.appendChild(tcHead);

        if (tc.argsText) {
          tcCard.appendChild(
            createRichTextViewer(doc, {
              text: tc.argsText,
              lang: 'json',
              renderMarkdown: renderMarkdownForViewer
            })
          );
        }
        if (tc.resultText) {
          tcCard.appendChild(createEl(doc, 'div', 'tg-ctx-detail-label', '工具返回'));
          tcCard.appendChild(
            createRichTextViewer(doc, {
              text: tc.resultText,
              renderMarkdown: renderMarkdownForViewer
            })
          );
        }
        sec.appendChild(tcCard);
      }
      box.appendChild(sec);
    }

    // 独立工具输出
    if (detail.toolOutput && toolCalls.length === 0) {
      const sec = createEl(doc, 'div', 'tg-ctx-detail-section');
      sec.appendChild(createEl(doc, 'div', 'tg-ctx-detail-label', '工具输出'));
      sec.appendChild(
        createRichTextViewer(doc, {
          text: detail.toolOutput,
          renderMarkdown: renderMarkdownForViewer
        })
      );
      box.appendChild(sec);
    }

    // 图片附件卡片
    if (media.length > 0) {
      const sec = createEl(doc, 'div', 'tg-ctx-detail-section');
      sec.appendChild(createEl(doc, 'div', 'tg-ctx-detail-label', `图片附件 (${media.length})`));
      const grid = createEl(doc, 'div', 'tg-ctx-media-grid');
      for (const m of media) {
        const cardBtn = createEl(doc, 'button', 'tg-ctx-media-card');
        cardBtn.type = 'button';
        cardBtn.disabled = !m.previewable;
        cardBtn.appendChild(createIconSpan(doc, 'image'));
        const info = createEl(doc, 'span');
        info.style.display = 'flex';
        info.style.flexDirection = 'column';
        info.appendChild(createEl(doc, 'strong', '', m.name || '图片附件'));
        info.appendChild(
          createEl(
            doc,
            'span',
            'tg-ctx-card-sub',
            `${m.mimeType} · ${formatBytes(m.bytes)}${m.previewable ? ' · 点击预览' : ' · 超出可预览范围'}`
          )
        );
        cardBtn.appendChild(info);
        if (m.previewable) {
          cardBtn.addEventListener('click', () => {
            try {
              options.onOpenPreview?.({
                kind: 'file',
                title: m.name || '图片附件',
                conversationId: currentConversationId,
                filePath: m.path,
                workspaceRoot: getResolvedWorkspaceRoot()
              });
            } catch {
              // Fail-Open：预览回调异常不影响主视图
            }
          });
        }
        grid.appendChild(cardBtn);
      }
      sec.appendChild(grid);
      box.appendChild(sec);
    }

    if (!detail.thinking && !detail.text && toolCalls.length === 0 && !detail.toolOutput && media.length === 0) {
      box.appendChild(createEl(doc, 'div', 'tg-ctx-card-sub', '该步骤无附加文本正文（仅有数据库索引元信息）'));
    }

    return box;
  }

  function renderStepRow(
    step: ContextBrowserStepSummary,
    turnDiffMap: Map<number, number>,
    deltaTag?: 'added' | 'removed'
  ): HTMLElement {
    const meta = getCategoryMeta(step.category);
    const isExpanded = expandedSteps.has(step.stepIndex);
    const isHighlighted = highlightedStepIndex === step.stepIndex;
    const deltaCls = deltaTag === 'added'
      ? 'is-delta-added'
      : (deltaTag === 'removed' ? 'is-delta-removed' : '');

    const row = createEl(
      doc,
      'div',
      `tg-ctx-step-row ${toneClass(meta.tone)} ${isHighlighted ? 'is-highlighted' : ''} ${deltaCls}`.trim()
    );
    if (deltaTag !== 'removed') {
      stepRowElements.set(step.stepIndex, row);
    }

    const head = createEl(doc, 'button', 'tg-ctx-step-head');
    head.type = 'button';
    head.setAttribute('aria-expanded', String(isExpanded));

    const main = createEl(doc, 'div', 'tg-ctx-step-main');
    const titleLine = createEl(doc, 'div', 'tg-ctx-step-title-line');
    titleLine.appendChild(createIconSpan(doc, isExpanded ? 'chevronDown' : 'chevronRight'));
    titleLine.appendChild(createEl(doc, 'span', 'tg-ctx-step-idx', `#${step.stepIndex}`));
    if (step.isForkNotice) {
      titleLine.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-primary tg-ctx-fork-notice-tag', '分叉起点'));
    } else if (step.isInherited) {
      titleLine.appendChild(createEl(doc, 'span', 'tg-ctx-badge tg-ctx-inherited-tag', '继承前缀 · 不重复计费'));
    }
    if (deltaTag === 'added') {
      titleLine.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-ok tg-ctx-delta-tag-added', '[+新增]'));
    } else if (deltaTag === 'removed') {
      titleLine.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-danger tg-ctx-delta-tag-removed', '[-已移出]'));
    }
    titleLine.appendChild(createEl(doc, 'span', 'tg-ctx-step-title', step.title || step.stepType));
    if (step.preview) {
      titleLine.appendChild(createEl(doc, 'span', 'tg-ctx-step-preview', step.preview));
    }
    if (step.turnIndex > 0) {
      titleLine.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub tg-ctx-num', `T${step.turnIndex}`));
    }
    if (step.hasError) {
      titleLine.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-danger', '出错'));
    }
    if (step.hasMedia) {
      titleLine.appendChild(createEl(doc, 'span', 'tg-ctx-badge', `图${step.mediaCount}`));
    }
    if (step.hasTruncatedContent) {
      titleLine.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-warn', '全文'));
    }
    main.appendChild(titleLine);
    head.appendChild(main);

    const right = createEl(doc, 'div', 'tg-ctx-step-right');
    const turnDiff = turnDiffMap.get(step.turnIndex);
    if (step.deltaTokens !== 0) {
      const diffCls = step.deltaTokens < 0 ? 'is-neg' : 'is-pos';
      const diffSign = step.deltaTokens > 0 ? '+' : '';
      const diffBadge = createEl(doc, 'span', `tg-ctx-diff ${diffCls}`, `${diffSign}${formatTokens(step.deltaTokens)}`);
      const turnHint = turnDiff !== undefined
        ? `；所在轮次 T${step.turnIndex} 较上一轮 ${turnDiff >= 0 ? '+' : ''}${formatExactInt(turnDiff)} tok`
        : '';
      diffBadge.setAttribute('title', `本步变化 ${diffSign}${formatExactInt(step.deltaTokens)} tok${turnHint}`);
      right.appendChild(diffBadge);
    } else if (turnDiff !== undefined && turnDiff !== 0) {
      const tCls = turnDiff < 0 ? 'is-neg' : 'is-pos';
      const tSign = turnDiff > 0 ? '+' : '';
      const diffBadge = createEl(doc, 'span', `tg-ctx-diff ${tCls}`, `${tSign}${formatTokens(turnDiff)}`);
      diffBadge.setAttribute('title', `所在轮次 T${step.turnIndex} 较上一轮 ${tSign}${formatExactInt(turnDiff)} tok`);
      right.appendChild(diffBadge);
    }

    right.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', `${formatTokens(step.estimatedTokens)} tok`));
    head.appendChild(right);

    head.addEventListener('click', () => {
      if (expandedSteps.has(step.stepIndex)) {
        expandedSteps.delete(step.stepIndex);
        renderBrowser();
      } else {
        expandedSteps.add(step.stepIndex);
        void ensureStepDetailLoaded(step.stepIndex, false);
      }
    });

    row.appendChild(head);

    if (isExpanded) {
      row.appendChild(renderStepDetailBox(step));
    }
    return row;
  }

  function stepMatchesAssistantFilter(step: ContextBrowserStepSummary): boolean {
    if (assistantFilter === 'all') return true;
    if (assistantFilter === 'thinking') {
      return step.thinkingTokens > 0 || step.category === 'thinking';
    }
    if (assistantFilter === 'tools') {
      return Boolean(step.toolName) || (step.toolNames && step.toolNames.length > 0) || step.role === 'tool' || step.category === 'tools';
    }
    if (assistantFilter === 'answer') {
      return step.answerTokens > 0 || step.category === 'answer';
    }
    return true;
  }

  function stepMatchesSearch(step: ContextBrowserStepSummary, queryLower: string): boolean {
    if (!queryLower) return true;
    const hay = [
      `#${step.stepIndex}`,
      step.title,
      step.preview,
      step.stepType,
      step.toolName || '',
      ...(step.toolNames || [])
    ]
      .join(' ')
      .toLowerCase();
    return hay.includes(queryLower);
  }

  function renderBrowser(): void {
    const focusSnap = captureSlotSearchFocus(browserSlot);
    clearElement(browserSlot);
    stepRowElements = new Map<number, HTMLElement>();
    const rawSessionSteps = sessionData?.steps || [];
    const inSnapshotMode = snapshotSeq !== null;
    const activeDelta = inSnapshotMode ? getActiveSnapshotDelta() : null;
    const allSteps = activeDelta
      ? (activeDelta.snapshotSteps || [])
      : (inSnapshotMode ? [] : rawSessionSteps);
    const addedStepSet = new Set<number>(
      activeDelta
        ? (activeDelta.addedSteps || []).map((s) => s.stepIndex)
        : []
    );
    const removedSteps = activeDelta
      ? (activeDelta.removedSteps || [])
      : [];

    // 预计算每个轮次与上一轮的总估算 Token 差值，供步骤行展示 diff 参照
    const turnTotalMap = new Map<number, number>();
    for (const s of allSteps) {
      if (s.turnIndex > 0) {
        turnTotalMap.set(s.turnIndex, (turnTotalMap.get(s.turnIndex) || 0) + s.estimatedTokens);
      }
    }
    const sortedTurns = [...turnTotalMap.keys()].sort((a, b) => a - b);
    const turnDiffMap = new Map<number, number>();
    for (let i = 0; i < sortedTurns.length; i++) {
      const t = sortedTurns[i];
      const cur = turnTotalMap.get(t) || 0;
      const prev = i > 0 ? (turnTotalMap.get(sortedTurns[i - 1]) || 0) : 0;
      turnDiffMap.set(t, i === 0 ? cur : cur - prev);
    }

    const card = createEl(doc, 'section', 'tg-ctx-card tg-ctx-browser-card');
    const head = createEl(doc, 'div', 'tg-ctx-card-head');
    const titleWrap = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
    titleWrap.appendChild(createIconSpan(doc, 'browser'));
    titleWrap.appendChild(createEl(doc, 'h3', 'tg-ctx-card-title', '上下文浏览器'));
    const stepsTotalDisp = !inSnapshotMode && sessionData?.pagination?.stepsTruncated
      ? Math.max(rawSessionSteps.length, sessionData.pagination.stepsTotal)
      : allSteps.length;
    const stepSubText = inSnapshotMode
      ? `历史快照 #${snapshotSeq} · ${allSteps.length} 步`
      : `共 ${stepsTotalDisp} 步`;
    titleWrap.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', stepSubText));
    head.appendChild(titleWrap);

    const viewSeg = createEl(doc, 'div', 'tg-ctx-seg');
    viewSeg.setAttribute('role', 'group');
    viewSeg.setAttribute('aria-label', '浏览器视图模式');
    const mkModeBtn = (label: string, mode: BrowserViewMode) => {
      const b = createEl(doc, 'button', `tg-ctx-seg-btn ${browserMode === mode ? 'is-active' : ''}`.trim(), label);
      b.type = 'button';
      b.setAttribute('aria-pressed', String(browserMode === mode));
      b.addEventListener('click', () => {
        if (browserMode === mode) return;
        browserMode = mode;
        renderBrowser();
      });
      return b;
    };
    viewSeg.appendChild(mkModeBtn('分类视图', 'category'));
    viewSeg.appendChild(mkModeBtn('DNA 倒排平铺', 'dna'));
    viewSeg.appendChild(mkModeBtn('Treemap 树图', 'treemap'));
    head.appendChild(viewSeg);
    card.appendChild(head);

    const browserFocusNotice = renderFocusNotice('browser', 'steps');
    if (browserFocusNotice) {
      card.appendChild(browserFocusNotice);
    }

    // 悬停时间线节点时的轻量实时预览摘要条（独立占位节点，不重绘浏览器主体）
    browserHoverPreviewBar = createEl(doc, 'div', 'tg-ctx-hover-preview');
    browserHoverPreviewBar.setAttribute('role', 'status');
    browserHoverPreviewBar.setAttribute('aria-live', 'polite');
    browserHoverPreviewBar.setAttribute('hidden', '');
    browserHoverPreviewBar.hidden = true;
    card.appendChild(browserHoverPreviewBar);

    // 历史步快照与基准 Delta Diff 选择器（Step Picker）
    const snapshotBar = createEl(doc, 'div', 'tg-ctx-snapshot-bar');
    const snapLeft = createEl(doc, 'div', 'tg-ctx-pill-group');
    snapLeft.appendChild(createEl(doc, 'span', 'tg-ctx-detail-label', '快照模式'));

    const stepPicker = createEl(doc, 'select', 'tg-ctx-select');
    stepPicker.setAttribute('aria-label', '选择历史快照步骤');
    const curOpt = doc.createElement('option');
    curOpt.value = '';
    curOpt.textContent = '当前全会话';
    if (snapshotSeq === null) curOpt.selected = true;
    stepPicker.appendChild(curOpt);

    const hasSnapshotInList = snapshotSeq !== null && rawSessionSteps.some((s) => s.stepIndex === snapshotSeq);
    if (snapshotSeq !== null && !hasSnapshotInList) {
      const extraOpt = doc.createElement('option');
      extraOpt.value = String(snapshotSeq);
      extraOpt.textContent = `#${snapshotSeq} (历史快照)`;
      extraOpt.selected = true;
      stepPicker.appendChild(extraOpt);
    }
    for (const s of rawSessionSteps) {
      const opt = doc.createElement('option');
      opt.value = String(s.stepIndex);
      const labelTitle = (s.title || s.stepType).slice(0, 26);
      opt.textContent = `#${s.stepIndex} T${s.turnIndex} · ${labelTitle} (${formatTokens(s.estimatedTokens)})`;
      if (snapshotSeq === s.stepIndex) opt.selected = true;
      stepPicker.appendChild(opt);
    }
    stepPicker.value = snapshotSeq === null ? '' : String(snapshotSeq);
    stepPicker.addEventListener('change', () => {
      const val = stepPicker.value;
      if (!val) {
        void selectSnapshotStep(null);
      } else {
        const parsed = Number.parseInt(val, 10);
        if (Number.isInteger(parsed) && parsed >= 0) {
          void selectSnapshotStep(parsed);
        }
      }
    });
    snapLeft.appendChild(stepPicker);

    if (inSnapshotMode) {
      const resetSnapBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm tg-ctx-btn-ghost', '回到当前全会话');
      resetSnapBtn.type = 'button';
      resetSnapBtn.addEventListener('click', () => void selectSnapshotStep(null));
      snapLeft.appendChild(resetSnapBtn);
    }
    snapshotBar.appendChild(snapLeft);

    if (inSnapshotMode) {
      const snapRight = createEl(doc, 'div', 'tg-ctx-pill-group');
      const baseSeg = createEl(doc, 'div', 'tg-ctx-seg');
      baseSeg.setAttribute('role', 'group');
      baseSeg.setAttribute('aria-label', '快照对比基准模式');
      const mkBaseBtn = (label: string, mode: DeltaBaseMode) => {
        const active = customBaseSeq === null && deltaBaseMode === mode;
        const b = createEl(doc, 'button', `tg-ctx-seg-btn ${active ? 'is-active' : ''}`.trim(), label);
        b.type = 'button';
        b.setAttribute('data-delta-base', mode);
        b.setAttribute('aria-pressed', String(active));
        b.addEventListener('click', () => {
          deltaBaseMode = mode;
          customBaseSeq = null;
          void loadSessionDelta();
        });
        return b;
      };
      baseSeg.appendChild(mkBaseBtn('上一步 (step)', 'step'));
      baseSeg.appendChild(mkBaseBtn('本轮首步 (turn)', 'turn'));
      snapRight.appendChild(baseSeg);

      const basePicker = createEl(doc, 'select', 'tg-ctx-select');
      basePicker.setAttribute('aria-label', '自定义基准步骤');
      const autoOpt = doc.createElement('option');
      autoOpt.value = '';
      autoOpt.textContent = `自动基准 (${deltaBaseMode === 'step' ? 'step' : 'turn'})`;
      if (customBaseSeq === null) autoOpt.selected = true;
      basePicker.appendChild(autoOpt);

      for (const s of rawSessionSteps) {
        if (snapshotSeq !== null && s.stepIndex >= snapshotSeq) continue;
        const bOpt = doc.createElement('option');
        bOpt.value = String(s.stepIndex);
        bOpt.textContent = `基准 #${s.stepIndex} (T${s.turnIndex})`;
        if (customBaseSeq === s.stepIndex) bOpt.selected = true;
        basePicker.appendChild(bOpt);
      }
      basePicker.value = customBaseSeq === null ? '' : String(customBaseSeq);
      basePicker.addEventListener('change', () => {
        const v = basePicker.value;
        if (!v) {
          customBaseSeq = null;
        } else {
          const parsed = Number.parseInt(v, 10);
          customBaseSeq = Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
        }
        void loadSessionDelta();
      });
      snapRight.appendChild(basePicker);
      snapshotBar.appendChild(snapRight);
    }
    card.appendChild(snapshotBar);

    // Delta Diff 面板
    if (inSnapshotMode) {
      const deltaPanel = createEl(doc, 'div', 'tg-ctx-delta-panel');
      if (deltaLoading) {
        deltaPanel.appendChild(createEl(doc, 'div', 'tg-ctx-card-sub', `正在计算历史快照 #${snapshotSeq} 变化...`));
      } else if (deltaError) {
        const errBar = createEl(doc, 'div', 'tg-ctx-detail-bar');
        errBar.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-danger', deltaError));
        const retryBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm', '重试');
        retryBtn.type = 'button';
        retryBtn.addEventListener('click', () => void loadSessionDelta());
        errBar.appendChild(retryBtn);
        deltaPanel.appendChild(errBar);
      } else if (activeDelta) {
        const dSum = createEl(doc, 'div', 'tg-ctx-delta-summary');
        if (activeDelta.approximate) {
          const approxBadge = createEl(doc, 'span', 'tg-ctx-badge is-warn tg-ctx-delta-approx', '近似估算 (approximate)');
          approxBadge.setAttribute('title', '部分步骤日志被截断或缺乏完整 transcript，Token 构成采用近似还原');
          dSum.appendChild(approxBadge);
        }
        dSum.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-primary', `快照 #${activeDelta.seq ?? snapshotSeq}`));
        dSum.appendChild(
          createEl(
            doc,
            'span',
            'tg-ctx-badge',
            activeDelta.baseSeq !== null ? `基准 #${activeDelta.baseSeq}` : '基准: 会话起点'
          )
        );
        dSum.appendChild(
          createEl(doc, 'span', 'tg-ctx-card-sub tg-ctx-num', `总 Token ${formatExactInt(activeDelta.totalTokens)}`)
        );
        dSum.appendChild(
          createEl(doc, 'span', 'tg-ctx-card-sub tg-ctx-num', `基准 ${formatExactInt(activeDelta.baseTotalTokens)}`)
        );
        dSum.appendChild(createEl(doc, 'span', 'tg-ctx-diff is-pos', `+${formatTokens(activeDelta.tokenUp)}`));
        dSum.appendChild(createEl(doc, 'span', 'tg-ctx-diff is-neg', `-${formatTokens(activeDelta.tokenDown)}`));
        const netSign = activeDelta.netDeltaTokens >= 0 ? '+' : '';
        dSum.appendChild(
          createEl(
            doc,
            'span',
            `tg-ctx-badge ${activeDelta.netDeltaTokens > 0 ? 'is-primary' : (activeDelta.netDeltaTokens < 0 ? 'is-ok' : '')}`.trim(),
            `净变化 ${netSign}${formatTokens(activeDelta.netDeltaTokens)}`
          )
        );
        deltaPanel.appendChild(dSum);

        const visibleCatDiffs = (activeDelta.categoryDiffs || []).filter(
          (c) => c.tokens > 0 || c.baseTokens > 0 || c.deltaTokens !== 0 || c.addedCount > 0 || c.removedCount > 0
        );
        if (visibleCatDiffs.length > 0) {
          const catsBar = createEl(doc, 'div', 'tg-ctx-delta-cats');
          for (const cd of visibleCatDiffs) {
            const cMeta = getCategoryMeta(cd.key);
            const chip = createEl(doc, 'span', `tg-ctx-delta-cat-chip ${toneClass(cMeta.tone)}`);
            chip.appendChild(createEl(doc, 'span', 'tg-ctx-legend-dot'));
            const dSign = cd.deltaTokens >= 0 ? '+' : '';
            chip.appendChild(doc.createTextNode(`${cd.label} ${formatTokens(cd.tokens)} (${dSign}${formatTokens(cd.deltaTokens)})`));
            if (cd.addedCount > 0 || cd.removedCount > 0) {
              chip.appendChild(
                createEl(doc, 'span', 'tg-ctx-card-sub', ` +${cd.addedCount}/-${cd.removedCount}`)
              );
            }
            catsBar.appendChild(chip);
          }
          deltaPanel.appendChild(catsBar);
        }
      }
      card.appendChild(deltaPanel);
    }

    // 超长会话游标分页加载提示条（全会话模式）
    if (!inSnapshotMode) {
      const stepsPagBar = renderHistoryPaginationBar(
        'steps',
        rawSessionSteps.length,
        sessionData?.pagination?.stepsTotal ?? rawSessionSteps.length
      );
      if (stepsPagBar) {
        card.appendChild(stepsPagBar);
      }
    }

    // 筛选工具条
    const toolbar = createEl(doc, 'div', 'tg-ctx-browser-toolbar');
    const filterGroup = createEl(doc, 'div', 'tg-ctx-pill-group');
    const assistantDefs: Array<{ key: AssistantFilterKey; label: string }> = [
      { key: 'all', label: '全部' },
      { key: 'thinking', label: 'Thinking' },
      { key: 'tools', label: 'Tools' },
      { key: 'answer', label: 'Answer' }
    ];
    for (const def of assistantDefs) {
      const p = createEl(
        doc,
        'button',
        `tg-ctx-pill ${assistantFilter === def.key ? 'is-active' : ''}`.trim(),
        def.label
      );
      p.type = 'button';
      p.addEventListener('click', () => {
        assistantFilter = def.key;
        renderBrowser();
      });
      filterGroup.appendChild(p);
    }
    toolbar.appendChild(filterGroup);

    const rightControls = createEl(doc, 'div', 'tg-ctx-pill-group');
    if (browserMode === 'category') {
      const expandAllBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm tg-ctx-btn-ghost', '全部展开');
      expandAllBtn.type = 'button';
      expandAllBtn.addEventListener('click', () => {
        collapsedCategories.clear();
        renderBrowser();
      });
      const collapseAllBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm tg-ctx-btn-ghost', '全部折叠');
      collapseAllBtn.type = 'button';
      collapseAllBtn.addEventListener('click', () => {
        for (const k of BROWSER_CATEGORY_KEYS) collapsedCategories.add(k);
        renderBrowser();
      });
      rightControls.appendChild(expandAllBtn);
      rightControls.appendChild(collapseAllBtn);
    }

    const searchInput = createSearchInput(
      browserSlot,
      '搜索步骤、工具名或正文摘要...',
      210,
      browserSearchQuery,
      (val) => {
        browserSearchQuery = val;
        renderBrowser();
      },
      'browser'
    );
    rightControls.appendChild(searchInput);
    toolbar.appendChild(rightControls);
    card.appendChild(toolbar);

    const queryLower = browserSearchQuery.trim().toLowerCase();
    const filteredSteps = allSteps.filter(
      (s) => stepMatchesAssistantFilter(s) && stepMatchesSearch(s, queryLower)
    );
    const filteredRemovedSteps = removedSteps.filter(
      (s) => stepMatchesAssistantFilter(s) && stepMatchesSearch(s, queryLower)
    );

    if (inSnapshotMode && deltaLoading && filteredSteps.length === 0) {
      browserSlot.appendChild(card);
      restoreSlotSearchFocus(browserSlot, focusSnap);
      return;
    }

    if (filteredSteps.length === 0 && filteredRemovedSteps.length === 0) {
      const hasRawSteps = allSteps.length > 0 || removedSteps.length > 0;
      const isFiltered = hasRawSteps && (assistantFilter !== 'all' || Boolean(queryLower));
      card.appendChild(
        createInlineEmptyState(
          !hasRawSteps ? '该会话尚无步骤记录' : '当前筛选或搜索无匹配步骤',
          isFiltered
            ? () => {
                assistantFilter = 'all';
                browserSearchQuery = '';
                searchInput.value = '';
                renderBrowser();
              }
            : undefined
        )
      );
      browserSlot.appendChild(card);
      restoreSlotSearchFocus(browserSlot, focusSnap);
      return;
    }

    const brScroll = createEl(doc, 'div', 'tg-ctx-br-scroll');

    if (browserMode === 'treemap') {
      const treemapHost = createEl(doc, 'div', 'tg-ctx-treemap-host');
      const includeStaticPrefix = !inSnapshotMode && !queryLower && assistantFilter === 'all';
      treemapHost.appendChild(
        renderContextTreemap(doc, {
          steps: filteredSteps,
          prefixLocalTokens: includeStaticPrefix ? sessionData?.composition?.localPrefixTokens : 0,
          prefixHostTokens: includeStaticPrefix ? sessionData?.composition?.hostPrefixTokens : 0,
          activeCategory: activeTreemapCategory,
          onPickCategory: (cat) => {
            activeTreemapCategory = cat;
            browserMode = 'category';
            if (BROWSER_CATEGORY_KEYS.includes(cat)) {
              collapsedCategories.delete(cat);
              renderBrowser();
            } else {
              if (cat === 'prefixLocal') {
                prefixFilesExpanded = true;
                renderComposition();
              }
              renderBrowser();
              safeScrollTarget(compositionSlot);
            }
          },
          onPickStep: (stepIndex, cat) => {
            activeTreemapCategory = cat;
            browserMode = 'category';
            jumpToStep(stepIndex);
          }
        })
      );
      brScroll.appendChild(treemapHost);
    } else if (browserMode === 'dna') {
      const dnaList = createEl(doc, 'div', 'tg-ctx-dna-list');
      const reversed = [...filteredSteps].sort((a, b) => b.stepIndex - a.stepIndex);
      const visibleDna = reversed.slice(0, browserVisibleLimit);
      for (const st of visibleDna) {
        const tag = addedStepSet.has(st.stepIndex) ? 'added' : undefined;
        dnaList.appendChild(renderStepRow(st, turnDiffMap, tag));
      }
      brScroll.appendChild(dnaList);
      if (reversed.length > visibleDna.length) {
        const moreBar = createEl(doc, 'div', 'tg-ctx-detail-bar');
        moreBar.appendChild(
          createEl(doc, 'span', 'tg-ctx-card-sub', `已显示最新 ${visibleDna.length} / ${reversed.length} 步`)
        );
        const moreActions = createEl(doc, 'div', 'tg-ctx-pill-group');
        const moreBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm', '显示更多 (+200)');
        moreBtn.type = 'button';
        moreBtn.addEventListener('click', () => {
          browserVisibleLimit += 200;
          renderBrowser();
        });
        const allBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm tg-ctx-btn-ghost', '显示全部');
        allBtn.type = 'button';
        allBtn.addEventListener('click', () => {
          browserVisibleLimit = reversed.length;
          renderBrowser();
        });
        moreActions.appendChild(moreBtn);
        moreActions.appendChild(allBtn);
        moreBar.appendChild(moreActions);
        brScroll.appendChild(moreBar);
      }
    } else {
      const groupsWrap = createEl(doc, 'div', 'tg-ctx-browser-groups');
      const byCategory = new Map<ContextCategoryKey, ContextBrowserStepSummary[]>();
      let grandTotalEst = 0;
      for (const st of filteredSteps) {
        const key = BROWSER_CATEGORY_KEYS.includes(st.category) ? st.category : 'system';
        let list = byCategory.get(key);
        if (!list) {
          list = [];
          byCategory.set(key, list);
        }
        list.push(st);
        grandTotalEst += Math.max(0, st.estimatedTokens);
      }

      const forceExpand = Boolean(queryLower || assistantFilter !== 'all' || inSnapshotMode);
      for (const catKey of BROWSER_CATEGORY_KEYS) {
        const catSteps = byCategory.get(catKey);
        if (!catSteps || catSteps.length === 0) continue;

        const meta = getCategoryMeta(catKey);
        const isCollapsed = !forceExpand && collapsedCategories.has(catKey);
        const totalEst = catSteps.reduce((acc, s) => acc + s.estimatedTokens, 0);
        const sharePct = grandTotalEst > 0 ? Math.round((totalEst / grandTotalEst) * 100) : 0;

        const group = createEl(doc, 'div', `tg-ctx-cat-group ${toneClass(meta.tone)}`);
        const gHead = createEl(doc, 'button', 'tg-ctx-cat-head');
        gHead.type = 'button';
        gHead.setAttribute('data-cat-key', catKey);
        gHead.setAttribute('aria-expanded', String(!isCollapsed));

        const gLeft = createEl(doc, 'span', 'tg-ctx-cat-head-left');
        gLeft.appendChild(createIconSpan(doc, isCollapsed ? 'chevronRight' : 'chevronDown'));
        gLeft.appendChild(createEl(doc, 'span', 'tg-ctx-cat-swatch'));
        gLeft.appendChild(createEl(doc, 'span', 'tg-ctx-cat-name', meta.label));
        gLeft.appendChild(createEl(doc, 'span', 'tg-ctx-cat-count', `${catSteps.length} 项`));
        gHead.appendChild(gLeft);

        const gRight = createEl(doc, 'span', 'tg-ctx-cat-head-right');
        gRight.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub tg-ctx-num', `≈${formatTokens(totalEst)}`));
        gRight.appendChild(createEl(doc, 'span', 'tg-ctx-cat-pct', `${sharePct}%`));
        gHead.appendChild(gRight);
        gHead.addEventListener('click', () => {
          if (collapsedCategories.has(catKey)) {
            collapsedCategories.delete(catKey);
          } else {
            collapsedCategories.add(catKey);
          }
          renderBrowser();
        });
        group.appendChild(gHead);

        if (!isCollapsed) {
          const gBody = createEl(doc, 'div', 'tg-ctx-cat-body');
          const visibleCat = catSteps.slice(0, browserVisibleLimit);
          for (const st of visibleCat) {
            const tag = addedStepSet.has(st.stepIndex) ? 'added' : undefined;
            gBody.appendChild(renderStepRow(st, turnDiffMap, tag));
          }
          if (catSteps.length > visibleCat.length) {
            const catMore = createEl(doc, 'div', 'tg-ctx-detail-bar');
            catMore.style.padding = '6px 8px';
            catMore.appendChild(
              createEl(doc, 'span', 'tg-ctx-card-sub', `已显示 ${visibleCat.length} / ${catSteps.length} 步`)
            );
            const catMoreBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm', '加载更多 (+200)');
            catMoreBtn.type = 'button';
            catMoreBtn.addEventListener('click', () => {
              browserVisibleLimit += 200;
              renderBrowser();
            });
            catMore.appendChild(catMoreBtn);
            gBody.appendChild(catMore);
          }
          group.appendChild(gBody);
        }
        groupsWrap.appendChild(group);
      }
      brScroll.appendChild(groupsWrap);
    }

    // 历史快照较基准已移出步骤明细区
    if (inSnapshotMode && filteredRemovedSteps.length > 0) {
      const removedBox = createEl(doc, 'div', 'tg-ctx-delta-removed-box');
      const rHead = createEl(doc, 'div', 'tg-ctx-detail-bar');
      rHead.appendChild(
        createEl(
          doc,
          'span',
          'tg-ctx-detail-label',
          `较基准已移出步骤 (${filteredRemovedSteps.length} 步)`
        )
      );
      removedBox.appendChild(rHead);
      const rList = createEl(doc, 'div', 'tg-ctx-dna-list');
      for (const rs of filteredRemovedSteps) {
        rList.appendChild(renderStepRow(rs, turnDiffMap, 'removed'));
      }
      removedBox.appendChild(rList);
      brScroll.appendChild(removedBox);
    }

    card.appendChild(brScroll);

    browserSlot.appendChild(card);
    restoreSlotSearchFocus(browserSlot, focusSnap);
  }

  /* --------------------------------------------------------------------------
   * 3.7 文件活动渲染（5 种排序 + 点击原地展开逐次操作明细）
   * -------------------------------------------------------------------------- */
  function fileMatchesFilter(item: FileActivityItem): boolean {
    if (fileFilter === 'all') return true;
    if (fileFilter === 'read') return item.reads > 0;
    if (fileFilter === 'written') return item.writes > 0 || item.edits > 0;
    if (fileFilter === 'searched') return item.searches > 0;
    if (fileFilter === 'images') return item.images > 0;
    return true;
  }

  function sortFileActivityItems(items: readonly FileActivityItem[]): FileActivityItem[] {
    const list = [...items];
    if (fileSortMode === 'lines') {
      list.sort(
        (a, b) =>
          ((b.linesAdded + b.linesRemoved) - (a.linesAdded + a.linesRemoved)) ||
          (b.totalOps - a.totalOps) ||
          (b.lastStepIndex - a.lastStepIndex)
      );
    } else if (fileSortMode === 'latest') {
      list.sort(
        (a, b) =>
          (b.lastStepIndex - a.lastStepIndex) ||
          ((b.lastTsMs ?? 0) - (a.lastTsMs ?? 0)) ||
          (b.totalOps - a.totalOps)
      );
    } else if (fileSortMode === 'path') {
      list.sort((a, b) => (a.displayPath || a.path).localeCompare(b.displayPath || b.path));
    } else if (fileSortMode === 'name') {
      list.sort(
        (a, b) =>
          (a.name || a.displayPath).localeCompare(b.name || b.displayPath) ||
          (a.displayPath || a.path).localeCompare(b.displayPath || b.path)
      );
    } else {
      list.sort((a, b) => (b.totalOps - a.totalOps) || (b.lastStepIndex - a.lastStepIndex));
    }
    return list;
  }

  const FILE_OP_CODE_MAP: Record<string, { code: string; label: string }> = {
    read: { code: 'R', label: '读取' },
    write: { code: 'W', label: '写入' },
    edit: { code: 'E', label: '编辑' },
    search: { code: 'S', label: '搜索' },
    image: { code: 'Img', label: '图片' }
  };

  function renderFileActivity(): void {
    const focusSnap = captureSlotSearchFocus(filesSlot);
    clearElement(filesSlot);
    fileRowElements = new Map<string, HTMLElement>();
    const allFiles = sessionData?.fileActivity || [];

    const card = createEl(doc, 'section', 'tg-ctx-card tg-ctx-files-card');
    const head = createEl(doc, 'div', 'tg-ctx-card-head');
    const titleWrap = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
    titleWrap.appendChild(createIconSpan(doc, 'file'));
    titleWrap.appendChild(createEl(doc, 'h3', 'tg-ctx-card-title', '文件活动'));
    titleWrap.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', `${allFiles.length} 个文件`));
    head.appendChild(titleWrap);

    let totalAdd = 0;
    let totalDel = 0;
    let totalR = 0;
    let totalW = 0;
    let totalE = 0;
    let totalS = 0;
    let totalImg = 0;
    for (const f of allFiles) {
      totalAdd += f.linesAdded;
      totalDel += f.linesRemoved;
      totalR += f.reads;
      totalW += f.writes;
      totalE += f.edits;
      totalS += f.searches;
      totalImg += f.images;
    }

    const summary = createEl(doc, 'div', 'tg-ctx-file-summary');
    summary.appendChild(createEl(doc, 'span', 'tg-ctx-lines-add', `+${formatExactInt(totalAdd)}`));
    summary.appendChild(createEl(doc, 'span', 'tg-ctx-lines-del', `-${formatExactInt(totalDel)}`));
    summary.appendChild(
      createEl(
        doc,
        'span',
        'tg-ctx-card-sub',
        `Read ${totalR} · Write ${totalW} · Edit ${totalE} · Search ${totalS} · Image ${totalImg}`
      )
    );
    head.appendChild(summary);
    card.appendChild(head);

    const filesFocusNotice = renderFocusNotice('files', null);
    if (filesFocusNotice) {
      card.appendChild(filesFocusNotice);
    }

    const toolbar = createEl(doc, 'div', 'tg-ctx-browser-toolbar');
    const pills = createEl(doc, 'div', 'tg-ctx-pill-group');
    const filterDefs: Array<{ key: FileFilterKey; label: string }> = [
      { key: 'all', label: '全部' },
      { key: 'read', label: 'Read' },
      { key: 'written', label: 'Written' },
      { key: 'searched', label: 'Searched' },
      { key: 'images', label: 'Images' }
    ];
    for (const def of filterDefs) {
      const p = createEl(
        doc,
        'button',
        `tg-ctx-pill ${fileFilter === def.key ? 'is-active' : ''}`.trim(),
        def.label
      );
      p.type = 'button';
      p.addEventListener('click', () => {
        fileFilter = def.key;
        renderFileActivity();
      });
      pills.appendChild(p);
    }
    toolbar.appendChild(pills);

    const rightControls = createEl(doc, 'div', 'tg-ctx-pill-group');
    const sortSeg = createEl(doc, 'div', 'tg-ctx-seg');
    sortSeg.setAttribute('role', 'group');
    sortSeg.setAttribute('aria-label', '文件活动排序');
    const fileSortDefs: Array<{ mode: FileSortMode; label: string }> = [
      { mode: 'count', label: '操作数' },
      { mode: 'lines', label: '行数' },
      { mode: 'latest', label: '最近' },
      { mode: 'path', label: '路径' },
      { mode: 'name', label: '文件名' }
    ];
    for (const def of fileSortDefs) {
      const b = createEl(
        doc,
        'button',
        `tg-ctx-seg-btn ${fileSortMode === def.mode ? 'is-active' : ''}`.trim(),
        def.label
      );
      b.type = 'button';
      b.setAttribute('data-file-sort', def.mode);
      b.setAttribute('aria-pressed', String(fileSortMode === def.mode));
      b.addEventListener('click', () => {
        if (fileSortMode === def.mode) return;
        fileSortMode = def.mode;
        renderFileActivity();
      });
      sortSeg.appendChild(b);
    }
    rightControls.appendChild(sortSeg);

    const searchInput = createSearchInput(
      filesSlot,
      '按路径筛选文件...',
      200,
      fileSearchQuery,
      (val) => {
        fileSearchQuery = val;
        renderFileActivity();
      },
      'files'
    );
    rightControls.appendChild(searchInput);
    toolbar.appendChild(rightControls);
    card.appendChild(toolbar);

    const qLower = fileSearchQuery.trim().toLowerCase();
    const filtered = sortFileActivityItems(
      allFiles.filter((f) => {
        if (!fileMatchesFilter(f)) return false;
        if (!qLower) return true;
        return (
          f.displayPath.toLowerCase().includes(qLower) ||
          f.name.toLowerCase().includes(qLower) ||
          f.path.toLowerCase().includes(qLower)
        );
      })
    );

    if (filtered.length === 0) {
      const isFiltered = allFiles.length > 0 && (fileFilter !== 'all' || Boolean(qLower));
      card.appendChild(
        createInlineEmptyState(
          allFiles.length === 0 ? '暂无显式文件读写或搜索记录' : '当前筛选条件下无匹配文件',
          isFiltered
            ? () => {
                fileFilter = 'all';
                fileSearchQuery = '';
                searchInput.value = '';
                renderFileActivity();
              }
            : undefined
        )
      );
      filesSlot.appendChild(card);
      restoreSlotSearchFocus(filesSlot, focusSnap);
      return;
    }

    const scrollWrap = createEl(doc, 'div', 'tg-ctx-scroll-x');
    const table = createEl(doc, 'table', 'tg-ctx-mini-table');
    const thead = doc.createElement('thead');
    const hr = doc.createElement('tr');
    for (const h of ['文件', '操作分布', '行数变化', '最近步骤', '预览']) {
      hr.appendChild(createEl(doc, 'th', '', h));
    }
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = doc.createElement('tbody');
    for (const f of filtered) {
      const isExpanded = expandedFilePaths.has(f.path);
      const isHighlightedFile = highlightedFilePath === f.path;
      const tr = createEl(
        doc,
        'tr',
        `tg-ctx-file-row ${isExpanded ? 'is-expanded' : ''} ${isHighlightedFile ? 'is-highlighted' : ''}`.trim()
      );
      tr.setAttribute('data-file-path', f.path);
      fileRowElements.set(f.path, tr);

      const toggleFileExpand = () => {
        if (expandedFilePaths.has(f.path)) {
          expandedFilePaths.delete(f.path);
        } else {
          expandedFilePaths.add(f.path);
        }
        renderFileActivity();
      };

      const tdPath = doc.createElement('td');
      const pathBtn = createEl(doc, 'button', 'tg-ctx-file-toggle');
      pathBtn.type = 'button';
      pathBtn.setAttribute('aria-expanded', String(isExpanded));
      pathBtn.appendChild(createIconSpan(doc, isExpanded ? 'chevronDown' : 'chevronRight'));
      const pathWrap = createEl(doc, 'div', 'tg-ctx-file-name-wrap');
      pathWrap.appendChild(createEl(doc, 'strong', '', f.name || f.displayPath));
      if (f.displayPath && f.displayPath !== f.name) {
        const subPath = createEl(doc, 'span', 'tg-ctx-card-sub tg-ctx-mono', f.displayPath);
        subPath.setAttribute('title', f.path);
        pathWrap.appendChild(subPath);
      }
      pathBtn.appendChild(pathWrap);
      pathBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        toggleFileExpand();
      });
      tdPath.appendChild(pathBtn);
      tr.appendChild(tdPath);

      const tdOps = doc.createElement('td');
      const opsWrap = createEl(doc, 'div', 'tg-ctx-file-ops');
      if (f.reads > 0) opsWrap.appendChild(createEl(doc, 'span', 'tg-ctx-op-tag', `R:${f.reads}`));
      if (f.writes > 0) opsWrap.appendChild(createEl(doc, 'span', 'tg-ctx-op-tag', `W:${f.writes}`));
      if (f.edits > 0) opsWrap.appendChild(createEl(doc, 'span', 'tg-ctx-op-tag', `E:${f.edits}`));
      if (f.searches > 0) opsWrap.appendChild(createEl(doc, 'span', 'tg-ctx-op-tag', `S:${f.searches}`));
      if (f.images > 0) opsWrap.appendChild(createEl(doc, 'span', 'tg-ctx-op-tag', `Img:${f.images}`));
      tdOps.appendChild(opsWrap);
      tr.appendChild(tdOps);

      const tdLines = doc.createElement('td');
      if (f.linesAdded > 0 || f.linesRemoved > 0) {
        tdLines.appendChild(createEl(doc, 'span', 'tg-ctx-lines-add', `+${f.linesAdded}`));
        tdLines.appendChild(doc.createTextNode(' / '));
        tdLines.appendChild(createEl(doc, 'span', 'tg-ctx-lines-del', `-${f.linesRemoved}`));
      } else {
        tdLines.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', '--'));
      }
      tr.appendChild(tdLines);

      const tdStep = doc.createElement('td');
      const stepBtn = createEl(doc, 'button', 'tg-ctx-link-btn', `#${f.lastStepIndex}`);
      stepBtn.type = 'button';
      stepBtn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        jumpToStep(f.lastStepIndex);
      });
      tdStep.appendChild(stepBtn);
      tr.appendChild(tdStep);

      const tdAct = doc.createElement('td');
      const previewBtn = createEl(
        doc,
        'button',
        'tg-ctx-btn tg-ctx-btn-sm',
        f.previewable ? '预览' : '不可预览'
      );
      previewBtn.type = 'button';
      previewBtn.disabled = !f.previewable;
      if (f.previewable) {
        previewBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          try {
            options.onOpenPreview?.({
              kind: 'file',
              title: f.name || f.displayPath,
              conversationId: currentConversationId,
              filePath: f.path,
              workspaceRoot: getResolvedWorkspaceRoot()
            });
          } catch {
            // Fail-Open
          }
        });
      }
      tdAct.appendChild(previewBtn);
      tr.appendChild(tdAct);

      tr.addEventListener('click', toggleFileExpand);
      tbody.appendChild(tr);

      if (isExpanded) {
        const opsTr = createEl(doc, 'tr', 'tg-ctx-file-ops-row');
        const opsTd = doc.createElement('td');
        opsTd.setAttribute('colspan', '5');
        const ops = Array.isArray(f.operations) ? f.operations : [];
        if (ops.length === 0) {
          opsTd.appendChild(
            createEl(
              doc,
              'div',
              'tg-ctx-card-sub',
              `暂无该文件的逐次操作时间明细（共记录 ${f.totalOps} 次操作，最近于 #${f.lastStepIndex}）`
            )
          );
        } else {
          const opsList = createEl(doc, 'div', 'tg-ctx-file-op-list');
          for (const op of ops) {
            const opItem = createEl(doc, 'div', 'tg-ctx-file-op-item');
            const opLeft = createEl(doc, 'div', 'tg-ctx-pill-group');
            const opMeta = FILE_OP_CODE_MAP[op.op] || { code: String(op.op || 'Op'), label: '操作' };
            const opBadge = createEl(doc, 'span', 'tg-ctx-badge is-primary tg-ctx-mono', opMeta.code);
            opBadge.setAttribute('title', opMeta.label);
            opLeft.appendChild(opBadge);
            opLeft.appendChild(createEl(doc, 'span', 'tg-ctx-mono', op.toolName || 'tool'));
            if (op.linesAdded > 0 || op.linesRemoved > 0) {
              opLeft.appendChild(createEl(doc, 'span', 'tg-ctx-lines-add', `+${op.linesAdded}`));
              opLeft.appendChild(createEl(doc, 'span', 'tg-ctx-lines-del', `-${op.linesRemoved}`));
            } else if (op.detail) {
              opLeft.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', op.detail));
            }
            opItem.appendChild(opLeft);

            const opRight = createEl(doc, 'div', 'tg-ctx-pill-group');
            opRight.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub tg-ctx-num', formatTime(op.tsMs)));
            const opStepBtn = createEl(doc, 'button', 'tg-ctx-link-btn', `#${op.stepIndex}`);
            opStepBtn.type = 'button';
            opStepBtn.addEventListener('click', (ev) => {
              ev.stopPropagation();
              jumpToStep(op.stepIndex);
            });
            opRight.appendChild(opStepBtn);
            opItem.appendChild(opRight);

            opsList.appendChild(opItem);
          }
          opsTd.appendChild(opsList);
        }
        opsTr.appendChild(opsTd);
        tbody.appendChild(opsTr);
      }
    }
    table.appendChild(tbody);
    scrollWrap.appendChild(table);
    card.appendChild(scrollWrap);
    filesSlot.appendChild(card);
    restoreSlotSearchFocus(filesSlot, focusSnap);
  }

  /* --------------------------------------------------------------------------
   * 3.8 命令执行渲染（Attention 关注区 + 词法高亮 + 输出展开 + 分页）
   * -------------------------------------------------------------------------- */
  function extractCommandOutputFromDetail(
    detail: InsightsStepDetailResponse | null,
    ex: CommandExecutionItem
  ): string {
    if (!detail) return '';
    const toolCalls = Array.isArray(detail.toolCalls) ? detail.toolCalls : [];
    const cmdNeedle = String(ex.command || '').trim();
    if (cmdNeedle) {
      const exactMatch = toolCalls.find(
        (tc) => tc.resultText && typeof tc.argsText === 'string' && tc.argsText.includes(cmdNeedle)
      );
      if (exactMatch?.resultText) return exactMatch.resultText;
    }
    const runToolMatch = toolCalls.find((tc) => tc.resultText);
    if (runToolMatch?.resultText) return runToolMatch.resultText;
    return detail.toolOutput || '';
  }

  function renderCommandActivity(): void {
    const focusSnap = captureSlotSearchFocus(commandsSlot);
    clearElement(commandsSlot);
    commandRowElements = new Map<string, HTMLElement>();
    const cmdAct = sessionData?.commandActivity;
    if (!cmdAct) {
      const fallbackNotice = renderFocusNotice('commands', 'commands');
      if (!fallbackNotice) return;
      const fallbackCard = createEl(doc, 'section', 'tg-ctx-card');
      const fallbackHead = createEl(doc, 'div', 'tg-ctx-card-head');
      const fallbackTitleWrap = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
      fallbackTitleWrap.appendChild(createEl(doc, 'h3', 'tg-ctx-card-title', '命令执行'));
      fallbackHead.appendChild(fallbackTitleWrap);
      fallbackCard.appendChild(fallbackHead);
      fallbackCard.appendChild(fallbackNotice);
      fallbackCard.appendChild(createEl(doc, 'div', 'tg-ctx-inline-empty', '本会话暂无命令行工具执行记录'));
      commandsSlot.appendChild(fallbackCard);
      return;
    }

    const seenKeys = new Map<string, number>();
    const indexedExecs = (cmdAct.executions || []).map((ex) => {
      const base = `${ex.stepIndex}:${ex.tsMs ?? 0}:${ex.program}:${ex.command}`;
      const occ = seenKeys.get(base) || 0;
      seenKeys.set(base, occ + 1);
      return { ex, baseKey: base, cmdKey: `${base}#${occ}` };
    });

    const findMatchedCmdKey = (target: CommandExecutionItem): string | null => {
      const targetBase = `${target.stepIndex}:${target.tsMs ?? 0}:${target.program}:${target.command}`;
      const exact = indexedExecs.find((it) => it.baseKey === targetBase);
      if (exact) return exact.cmdKey;
      const byStepAndCmd = indexedExecs.find(
        (it) => it.ex.stepIndex === target.stepIndex && it.ex.command === target.command
      );
      if (byStepAndCmd) return byStepAndCmd.cmdKey;
      const byStep = indexedExecs.find((it) => it.ex.stepIndex === target.stepIndex);
      return byStep ? byStep.cmdKey : null;
    };

    const card = createEl(doc, 'section', 'tg-ctx-card tg-ctx-cmd-card');
    const head = createEl(doc, 'div', 'tg-ctx-card-head');
    const titleWrap = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
    titleWrap.appendChild(createIconSpan(doc, 'terminal'));
    titleWrap.appendChild(createEl(doc, 'h3', 'tg-ctx-card-title', '命令执行'));
    const slowNote = (cmdAct.slowCount ?? 0) > 0 ? ` · ${cmdAct.slowCount} 慢` : '';
    const bgNote = (cmdAct.backgroundCount ?? 0) > 0 ? ` · ${cmdAct.backgroundCount} 后台` : '';
    titleWrap.appendChild(
      createEl(
        doc,
        'span',
        'tg-ctx-card-sub',
        `${cmdAct.totalCommands} 次 · ${cmdAct.errorCount} 失败${slowNote}${bgNote}`
      )
    );
    head.appendChild(titleWrap);

    if (selectedProgram) {
      const clearProgBtn = createEl(
        doc,
        'button',
        'tg-ctx-btn tg-ctx-btn-sm tg-ctx-btn-primary',
        `程序筛选: ${selectedProgram} (点击清除)`
      );
      clearProgBtn.type = 'button';
      clearProgBtn.addEventListener('click', () => {
        selectedProgram = null;
        renderCommandActivity();
      });
      head.appendChild(clearProgBtn);
    }
    card.appendChild(head);

    const cmdFocusNotice = renderFocusNotice('commands', 'commands');
    if (cmdFocusNotice) {
      card.appendChild(cmdFocusNotice);
    }

    const cmdPagBar = renderHistoryPaginationBar(
      'commands',
      (cmdAct.executions || []).length,
      sessionData?.pagination?.commandsTotal ?? (cmdAct.executions || []).length
    );
    if (cmdPagBar) {
      card.appendChild(cmdPagBar);
    }

    if (cmdAct.executions.length === 0) {
      card.appendChild(createEl(doc, 'div', 'tg-ctx-inline-empty', '本会话暂无命令行工具执行记录'));
      commandsSlot.appendChild(card);
      return;
    }

    const split = createEl(doc, 'div', 'tg-ctx-cmd-split');
    const leftSide = createEl(doc, 'div', 'tg-ctx-cmd-side');

    // 异常与慢命令关注区（收纳至左窄栏，对齐 dsh-context commandPanel.tsx）
    const attentionList = Array.isArray(cmdAct.attention) ? cmdAct.attention : [];
    if (attentionList.length > 0) {
      const attWrap = createEl(doc, 'div', 'tg-ctx-cmd-attention');
      const attHead = createEl(doc, 'div', 'tg-ctx-cmd-attention-head');
      attHead.appendChild(
        createEl(doc, 'span', 'tg-ctx-detail-label', `异常与慢命令 (${attentionList.length})`)
      );
      attWrap.appendChild(attHead);

      const attItems = createEl(doc, 'div', 'tg-ctx-cmd-attention-list');
      for (const att of attentionList) {
        const attItem = createEl(doc, 'div', 'tg-ctx-cmd-attention-item');
        const attCodeWrap = createEl(doc, 'div', 'tg-ctx-cmd-line');
        const hlCmd = renderHighlightedCode(doc, att.command || att.program, 'shell', { maxLines: 1 });
        attCodeWrap.appendChild(hlCmd.element);
        attItem.appendChild(attCodeWrap);

        const attMeta = createEl(doc, 'div', 'tg-ctx-cmd-meta');
        const attLeft = createEl(doc, 'div', 'tg-ctx-pill-group');
        if (att.status === 'error') {
          attLeft.appendChild(
            createEl(
              doc,
              'span',
              'tg-ctx-badge is-danger',
              att.exitCode !== null ? `失败(${att.exitCode})` : '失败'
            )
          );
        }
        if (att.isSlow) {
          attLeft.appendChild(
            createEl(doc, 'span', 'tg-ctx-badge is-warn', `慢 ${formatDuration(att.durationMs)}`)
          );
        }
        if (att.isBackground) {
          attLeft.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-primary', '后台'));
        }
        attMeta.appendChild(attLeft);

        const attRight = createEl(doc, 'div', 'tg-ctx-pill-group');
        const locateBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm tg-ctx-btn-primary', '定位命令');
        locateBtn.type = 'button';
        locateBtn.addEventListener('click', () => {
          selectedProgram = null;
          commandStatusFilter = 'all';
          commandSearchQuery = '';
          const matchedKey = findMatchedCmdKey(att);
          if (matchedKey) {
            expandedCommands.add(matchedKey);
            highlightedCommandKey = matchedKey;
            renderCommandActivity();
            safeScrollTarget(commandRowElements.get(matchedKey));
          } else {
            jumpToStep(att.stepIndex);
          }
        });
        attRight.appendChild(locateBtn);

        const stepLink = createEl(doc, 'button', 'tg-ctx-link-btn', `#${att.stepIndex}`);
        stepLink.type = 'button';
        stepLink.addEventListener('click', () => jumpToStep(att.stepIndex));
        attRight.appendChild(stepLink);
        attMeta.appendChild(attRight);
        attItem.appendChild(attMeta);
        attItems.appendChild(attItem);
      }
      attWrap.appendChild(attItems);
      leftSide.appendChild(attWrap);
    }

    // 左侧程序分布列表
    const progList = createEl(doc, 'div', 'tg-ctx-prog-list');
    const maxProgCount = Math.max(1, ...cmdAct.programs.map((p) => p.count));
    for (const p of cmdAct.programs) {
      const isSelected = selectedProgram === p.program;
      const pBtn = createEl(
        doc,
        'button',
        `tg-ctx-prog-item ${isSelected ? 'is-active' : ''}`.trim()
      );
      pBtn.type = 'button';
      pBtn.setAttribute('aria-pressed', String(isSelected));

      const topRow = createEl(doc, 'div', 'tg-ctx-prog-row');
      topRow.appendChild(createEl(doc, 'strong', 'tg-ctx-mono', p.program));
      const statRight = p.errorCount > 0 ? `${p.count}次(${p.errorCount}错)` : `${p.count}次`;
      topRow.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub tg-ctx-num', statRight));
      pBtn.appendChild(topRow);

      const bar = createEl(doc, 'div', 'tg-ctx-prog-bar');
      const fill = createEl(doc, 'div', 'tg-ctx-prog-bar-fill');
      fill.style.width = `${Math.max(4, Math.round((p.count / maxProgCount) * 100))}%`;
      bar.appendChild(fill);
      pBtn.appendChild(bar);

      pBtn.addEventListener('click', () => {
        selectedProgram = isSelected ? null : p.program;
        renderCommandActivity();
      });
      progList.appendChild(pBtn);
    }
    leftSide.appendChild(progList);
    split.appendChild(leftSide);

    // 右侧执行明细
    const rightCol = createEl(doc, 'div', 'tg-ctx-cmd-list');
    const rightToolbar = createEl(doc, 'div', 'tg-ctx-browser-toolbar');
    const statusPills = createEl(doc, 'div', 'tg-ctx-pill-group');
    const stDefs: Array<{ key: CommandStatusFilterKey; label: string }> = [
      { key: 'all', label: '全部' },
      { key: 'ok', label: '成功' },
      { key: 'error', label: '失败' },
      { key: 'slow', label: '慢命令' },
      { key: 'background', label: '后台' }
    ];
    for (const def of stDefs) {
      const p = createEl(
        doc,
        'button',
        `tg-ctx-pill ${commandStatusFilter === def.key ? 'is-active' : ''}`.trim(),
        def.label
      );
      p.type = 'button';
      p.addEventListener('click', () => {
        commandStatusFilter = def.key;
        renderCommandActivity();
      });
      statusPills.appendChild(p);
    }
    rightToolbar.appendChild(statusPills);

    const rightCmdTools = createEl(doc, 'div', 'tg-ctx-pill-group');
    const cmdSortSeg = createEl(doc, 'div', 'tg-ctx-seg');
    cmdSortSeg.setAttribute('role', 'group');
    cmdSortSeg.setAttribute('aria-label', '命令排序');
    const cmdSortDefs: Array<{ mode: CommandSortMode; label: string }> = [
      { mode: 'latest', label: '最新' },
      { mode: 'slowest', label: '最慢' }
    ];
    for (const def of cmdSortDefs) {
      const b = createEl(
        doc,
        'button',
        `tg-ctx-seg-btn ${commandSortMode === def.mode ? 'is-active' : ''}`.trim(),
        def.label
      );
      b.type = 'button';
      b.setAttribute('data-cmd-sort', def.mode);
      b.setAttribute('aria-pressed', String(commandSortMode === def.mode));
      b.addEventListener('click', () => {
        if (commandSortMode === def.mode) return;
        commandSortMode = def.mode;
        renderCommandActivity();
      });
      cmdSortSeg.appendChild(b);
    }
    rightCmdTools.appendChild(cmdSortSeg);

    const cmdSearch = createSearchInput(
      commandsSlot,
      '搜索命令行或工作目录...',
      195,
      commandSearchQuery,
      (val) => {
        commandSearchQuery = val;
        renderCommandActivity();
      },
      'commands'
    );
    rightCmdTools.appendChild(cmdSearch);
    rightToolbar.appendChild(rightCmdTools);
    rightCol.appendChild(rightToolbar);

    const qLower = commandSearchQuery.trim().toLowerCase();
    const filteredExecs = indexedExecs
      .filter(({ ex }) => {
        if (selectedProgram && ex.program !== selectedProgram) return false;
        if (commandStatusFilter === 'ok' && ex.status !== 'ok') return false;
        if (commandStatusFilter === 'error' && ex.status !== 'error') return false;
        if (commandStatusFilter === 'slow' && !ex.isSlow) return false;
        if (commandStatusFilter === 'background' && !ex.isBackground) return false;
        if (qLower) {
          const hay = `${ex.program} ${ex.command} ${ex.cwd}`.toLowerCase();
          if (!hay.includes(qLower)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (commandSortMode === 'slowest') {
          return (
            (toSafeNum(b.ex.durationMs, -1) - toSafeNum(a.ex.durationMs, -1)) ||
            (b.ex.stepIndex - a.ex.stepIndex)
          );
        }
        return (
          (b.ex.stepIndex - a.ex.stepIndex) ||
          ((b.ex.tsMs ?? 0) - (a.ex.tsMs ?? 0))
        );
      });

    if (filteredExecs.length === 0) {
      const isFiltered = indexedExecs.length > 0 && (
        Boolean(selectedProgram) ||
        commandStatusFilter !== 'all' ||
        Boolean(qLower)
      );
      rightCol.appendChild(
        createInlineEmptyState(
          '当前筛选条件下无命令执行记录',
          isFiltered
            ? () => {
                selectedProgram = null;
                commandStatusFilter = 'all';
                commandSearchQuery = '';
                cmdSearch.value = '';
                renderCommandActivity();
              }
            : undefined
        )
      );
    } else {
      for (const { ex, cmdKey } of filteredExecs) {
        const isCmdExpanded = expandedCommands.has(cmdKey);
        const isCmdHighlighted = highlightedCommandKey === cmdKey;
        const item = createEl(
          doc,
          'div',
          `tg-ctx-cmd-item ${isCmdHighlighted ? 'is-highlighted' : ''}`.trim()
        );
        item.setAttribute('data-cmd-key', cmdKey);
        commandRowElements.set(cmdKey, item);

        const lineWrap = createEl(doc, 'div', 'tg-ctx-cmd-line');
        const hl = renderHighlightedCode(doc, ex.command || ex.program, 'shell');
        lineWrap.appendChild(hl.element);
        item.appendChild(lineWrap);

        const metaBar = createEl(doc, 'div', 'tg-ctx-cmd-meta');
        const mLeft = createEl(doc, 'div', 'tg-ctx-pill-group');
        const stCls = ex.status === 'ok'
          ? 'is-ok'
          : (ex.status === 'error' ? 'is-danger' : (ex.status === 'running' ? 'is-primary' : ''));
        const stText = ex.status === 'ok'
          ? '成功'
          : (ex.status === 'error' ? '失败' : (ex.status === 'running' ? '运行中' : '未知'));
        mLeft.appendChild(createEl(doc, 'span', `tg-ctx-badge ${stCls}`.trim(), stText));

        if (ex.isSlow) {
          mLeft.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-warn', '慢命令'));
        }
        if (ex.isBackground) {
          mLeft.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-primary', '后台'));
        }
        if (ex.exitCode !== null) {
          mLeft.appendChild(createEl(doc, 'span', 'tg-ctx-badge tg-ctx-mono', `exit ${ex.exitCode}`));
        }
        mLeft.appendChild(createEl(doc, 'span', '', `耗时 ${formatDuration(ex.durationMs)}`));
        if (ex.cwd) {
          mLeft.appendChild(createEl(doc, 'span', 'tg-ctx-mono', ex.cwd));
        }
        metaBar.appendChild(mLeft);

        const mRight = createEl(doc, 'div', 'tg-ctx-pill-group');
        const hasAnyOutput = Boolean(ex.outputPreview || ex.hasOutput);
        if (hasAnyOutput || isCmdExpanded) {
          const outBtn = createEl(
            doc,
            'button',
            `tg-ctx-btn tg-ctx-btn-sm ${isCmdExpanded ? 'tg-ctx-btn-primary' : ''}`.trim(),
            isCmdExpanded ? '收起输出' : '展开输出'
          );
          outBtn.type = 'button';
          outBtn.setAttribute('aria-expanded', String(isCmdExpanded));
          outBtn.addEventListener('click', () => {
            if (expandedCommands.has(cmdKey)) {
              expandedCommands.delete(cmdKey);
            } else {
              expandedCommands.add(cmdKey);
            }
            renderCommandActivity();
          });
          mRight.appendChild(outBtn);
        }

        const copyBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm tg-ctx-btn-ghost');
        copyBtn.type = 'button';
        copyBtn.appendChild(createIconSpan(doc, 'copy'));
        copyBtn.appendChild(doc.createTextNode('复制'));
        copyBtn.addEventListener('click', () => copyTextSilently(ex.command || ex.program, copyBtn));
        mRight.appendChild(copyBtn);

        const stepBtn = createEl(doc, 'button', 'tg-ctx-link-btn', `#${ex.stepIndex}`);
        stepBtn.type = 'button';
        stepBtn.addEventListener('click', () => jumpToStep(ex.stepIndex));
        mRight.appendChild(stepBtn);

        metaBar.appendChild(mRight);
        item.appendChild(metaBar);

        if (isCmdExpanded) {
          const outBox = createEl(doc, 'div', 'tg-ctx-cmd-output-box');
          const stepDetail = getCachedStepDetail(ex.stepIndex);
          const fullOutput = extractCommandOutputFromDetail(stepDetail, ex);
          const loadingFullOut = stepFullLoadingSet.has(ex.stepIndex);
          const errOut = stepErrorMap.get(ex.stepIndex);

          const outHead = createEl(doc, 'div', 'tg-ctx-detail-bar');
          const isFullSource = Boolean(stepDetail && stepDetail.source === 'transcript_full' && fullOutput);
          outHead.appendChild(
            createEl(
              doc,
              'span',
              `tg-ctx-badge ${isFullSource ? 'is-ok' : ''}`.trim(),
              isFullSource ? '完整命令输出' : '命令输出预览'
            )
          );
          if (!isFullSource) {
            const loadFullOutBtn = createEl(
              doc,
              'button',
              'tg-ctx-btn tg-ctx-btn-sm tg-ctx-btn-primary',
              loadingFullOut ? '加载完整输出中...' : '加载完整输出'
            );
            loadFullOutBtn.type = 'button';
            loadFullOutBtn.disabled = loadingFullOut;
            loadFullOutBtn.addEventListener('click', () => {
              void ensureStepDetailLoaded(ex.stepIndex, true);
            });
            outHead.appendChild(loadFullOutBtn);
          }
          outBox.appendChild(outHead);

          if (errOut) {
            outBox.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-danger', errOut));
          }

          const displayOutText = fullOutput || ex.outputPreview || '';
          if (displayOutText) {
            outBox.appendChild(
              createRichTextViewer(doc, {
                text: displayOutText,
                defaultMode: 'raw',
                lang: 'plain',
                renderMarkdown: renderMarkdownForViewer
              })
            );
          } else {
            outBox.appendChild(
              createEl(
                doc,
                'div',
                'tg-ctx-card-sub',
                loadingFullOut ? '正在加载完整输出...' : '暂无本地输出预览，可点击「加载完整输出」读取日志'
              )
            );
          }
          item.appendChild(outBox);
        }

        rightCol.appendChild(item);
      }
    }

    split.appendChild(rightCol);
    card.appendChild(split);
    commandsSlot.appendChild(card);
    restoreSlotSearchFocus(commandsSlot, focusSnap);
  }

  /* --------------------------------------------------------------------------
   * 3.9 视图状态总控渲染
   * -------------------------------------------------------------------------- */
  function disconnectMainHeightObserver(): void {
    if (mainHeightObserver) {
      try {
        mainHeightObserver.disconnect();
      } catch {
        // 忽略清理异常
      }
      mainHeightObserver = null;
    }
  }

  function syncBrowserHeightToLeftCol(): void {
    if (isCompactModal || unmounted) return;
    try {
      const h = typeof leftMainCol.getBoundingClientRect === 'function'
        ? leftMainCol.getBoundingClientRect().height
        : 0;
      if (Number.isFinite(h) && h > 200) {
        browserSlot.style.maxHeight = `${Math.max(460, Math.ceil(h))}px`;
      }
    } catch {
      // Fail-Open
    }
  }

  function attachMainHeightObserver(): void {
    if (isCompactModal) return;
    disconnectMainHeightObserver();
    if (typeof ResizeObserver === 'function') {
      try {
        mainHeightObserver = new ResizeObserver(() => {
          syncBrowserHeightToLeftCol();
        });
        mainHeightObserver.observe(leftMainCol);
      } catch {
        mainHeightObserver = null;
      }
    }
    syncBrowserHeightToLeftCol();
  }

  function renderStateScreen(kind: 'loading' | 'error' | 'empty', title: string, desc: string): void {
    contentMounted = false;
    disconnectMainHeightObserver();
    clearElement(bodySlot);
    if (!isCompactModal) {
      bodySlot.appendChild(headerSlot);
    }
    const box = createEl(doc, 'div', `tg-ctx-state-box ${kind === 'error' ? 'is-error' : ''}`.trim());
    if (kind === 'error') {
      box.appendChild(createIconSpan(doc, 'alert'));
    } else if (kind === 'loading') {
      const spinWrap = createEl(doc, 'span', 'tg-ctx-spinning');
      spinWrap.appendChild(createIconSpan(doc, 'refresh'));
      box.appendChild(spinWrap);
    } else {
      box.appendChild(createIconSpan(doc, 'layers'));
    }
    box.appendChild(createEl(doc, 'h3', 'tg-ctx-state-title', title));
    box.appendChild(createEl(doc, 'p', 'tg-ctx-state-desc', desc));

    if (kind !== 'loading' && currentConversationId) {
      const retryBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-primary', '重新扫描');
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', () => void refresh({ forceRefresh: true }));
      box.appendChild(retryBtn);
    }
    bodySlot.appendChild(box);
  }

  function renderAll(): void {
    if (unmounted) return;
    renderHeader();

    if (!currentConversationId) {
      renderStateScreen('empty', '未关联会话', '当前页面未处于有效会话路径下，请先打开或切换到任意对话。');
      return;
    }

    if (isLoading && !sessionData) {
      renderStateScreen('loading', '正在剖析会话上下文...', '正在按需读取本地会话数据库、时间线与静态前缀指纹。');
      return;
    }

    if (lastError && !sessionData) {
      renderStateScreen('error', '上下文洞察加载失败', lastError);
      return;
    }

    if (!sessionData || !sessionData.found) {
      renderStateScreen(
        'empty',
        '暂无可分析的上下文记录',
        '本地尚未找到该会话的数据库或日志记录。若为刚创建的新对话，请在首轮模型响应后点击重新扫描。'
      );
      return;
    }

    if (!contentMounted) {
      clearElement(bodySlot);
      bodySlot.appendChild(warnSlot);
      bodySlot.appendChild(guardSlot);

      if (isCompactModal) {
        // 居中浮层精简模式（对齐 dsh-context ContextModal：仅当前上下文 + 上下文浏览器）
        bodySlot.appendChild(compositionSlot);
        bodySlot.appendChild(browserSlot);
      } else {
        // Row 1: 左 75% 上下文统计账本卡 + 右 25% 侧边信息/缓存健康卡
        const row1 = createEl(doc, 'div', 'tg-ctx-bento-row tg-ctx-bento-head');
        const sideInfoCol = createEl(doc, 'div', 'tg-ctx-bento-col tg-ctx-bento-side');
        sideInfoCol.appendChild(headerSlot);
        sideInfoCol.appendChild(healthSlot);
        row1.appendChild(ledgerSlot);
        row1.appendChild(sideInfoCol);
        bodySlot.appendChild(row1);

        // Row 2: 50/50 Token 统计 Donut + 耗时统计 Donut/TimingStrip
        const row2 = createEl(doc, 'div', 'tg-ctx-bento-row tg-ctx-bento-half');
        row2.appendChild(tokensStatSlot);
        row2.appendChild(timingStatSlot);
        bodySlot.appendChild(row2);

        // Row 3: 左 50% (当前上下文 + 时间线) + 右 50% 等高滚动浏览器
        const row3 = createEl(doc, 'div', 'tg-ctx-bento-row tg-ctx-bento-main');
        row3.appendChild(leftMainCol);
        row3.appendChild(browserSlot);
        bodySlot.appendChild(row3);

        // Row 4: 50/50 定高内滚 上下文事件 + 文件活动
        const row4 = createEl(doc, 'div', 'tg-ctx-bento-row tg-ctx-bento-half');
        row4.appendChild(eventsSlot);
        row4.appendChild(filesSlot);
        bodySlot.appendChild(row4);

        // Row 5: 通栏限高 命令执行
        const row5 = createEl(doc, 'div', 'tg-ctx-bento-row');
        row5.appendChild(commandsSlot);
        bodySlot.appendChild(row5);
      }

      contentMounted = true;
      attachMainHeightObserver();
    }

    clearElement(warnSlot);
    if (lastError) {
      warnSlot.appendChild(
        createEl(
          doc,
          'div',
          'tg-ctx-badge is-warn',
          `最近一次刷新失败（已保留上次数据）：${lastError}`
        )
      );
    }

    renderGuardContext();
    if (isCompactModal) {
      renderComposition();
      renderBrowser();
    } else {
      renderStats();
      renderComposition();
      renderTimeline();
      renderEvents();
      renderBrowser();
      renderFileActivity();
      renderCommandActivity();
      syncBrowserHeightToLeftCol();
    }
  }

  /* --------------------------------------------------------------------------
   * 3.10 对外控制方法
   * -------------------------------------------------------------------------- */
  function executeFocusStep(stepIndex: number, section?: ContextFocusSection): void {
    if (unmounted || !sessionData?.found) return;
    const targetSection: ContextFocusSection = section || 'browser';

    if (targetSection === 'files') {
      const files = sessionData.fileActivity || [];
      const matched = files.find(
        (f) =>
          f.lastStepIndex === stepIndex ||
          (Array.isArray(f.operations) && f.operations.some((op) => op.stepIndex === stepIndex))
      );
      if (matched) {
        focusNoticeMap.delete('files');
        fileFilter = 'all';
        fileSearchQuery = '';
        expandedFilePaths.add(matched.path);
        highlightedFilePath = matched.path;
        renderFileActivity();
        safeScrollTarget(fileRowElements.get(matched.path) || filesSlot);
        return;
      }
      highlightedFilePath = null;
      focusNoticeMap.set('files', { stepIndex, inEarlierPage: false });
      renderFileActivity();
      safeScrollTarget(filesSlot);
      return;
    }

    if (targetSection === 'commands') {
      const execs = sessionData.commandActivity?.executions || [];
      const matched = execs.find((ex) => ex.stepIndex === stepIndex);
      if (matched) {
        focusNoticeMap.delete('commands');
        selectedProgram = null;
        commandStatusFilter = 'all';
        commandSearchQuery = '';
        renderCommandActivity();
        const hitEl = [...commandRowElements.entries()].find(([k]) => k.startsWith(`${stepIndex}:`))?.[1];
        if (hitEl) {
          const hitKey = hitEl.getAttribute('data-cmd-key');
          if (hitKey) {
            expandedCommands.add(hitKey);
            highlightedCommandKey = hitKey;
            renderCommandActivity();
            safeScrollTarget(commandRowElements.get(hitKey) || commandsSlot);
            return;
          }
        }
        safeScrollTarget(commandsSlot);
        return;
      }
      highlightedCommandKey = null;
      const inEarlierPage = Boolean(
        sessionData.pagination?.commandsTruncated && !historyExhaustedParts.has('commands')
      );
      focusNoticeMap.set('commands', { stepIndex, inEarlierPage });
      renderCommandActivity();
      safeScrollTarget(commandsSlot);
      return;
    }

    if (targetSection === 'events') {
      const events = sessionData.events || [];
      const matched = events.find((ev) => ev.stepIndex === stepIndex);
      if (matched) {
        focusNoticeMap.delete('events');
        eventFilter = 'all';
        highlightedEventStepIndex = stepIndex;
        renderEvents();
        const evEl = typeof eventsSlot.querySelector === 'function'
          ? (eventsSlot.querySelector(`[data-step-index="${stepIndex}"]`) as HTMLElement | null)
          : null;
        safeScrollTarget(evEl || eventsSlot);
        return;
      }
      highlightedEventStepIndex = null;
      const inEarlierPage = Boolean(
        sessionData.pagination?.eventsTruncated && !historyExhaustedParts.has('events')
      );
      focusNoticeMap.set('events', { stepIndex, inEarlierPage });
      renderEvents();
      safeScrollTarget(eventsSlot);
      return;
    }

    jumpToStep(stepIndex);
  }

  function focusStep(stepIndex: number, section?: ContextFocusSection): void {
    if (unmounted) return;
    if (typeof stepIndex !== 'number' || !Number.isInteger(stepIndex) || stepIndex < 0) return;
    if (!sessionData || !sessionData.found) {
      pendingFocus = { stepIndex, section };
      return;
    }
    pendingFocus = null;
    executeFocusStep(stepIndex, section);
  }

  function applySettings(settings: Partial<InsightsSettings>): void {
    if (unmounted || !settings || typeof settings !== 'object') return;
    let needRefresh = false;

    if (
      (settings.defaultTimelineGranularity === 'step' || settings.defaultTimelineGranularity === 'turn') &&
      settings.defaultTimelineGranularity !== currentGranularity
    ) {
      currentGranularity = settings.defaultTimelineGranularity;
      pinnedPointIndex = null;
      needRefresh = true;
    }

    if (settings.defaultTimelineMode === 'delta' || settings.defaultTimelineMode === 'total') {
      currentMode = settings.defaultTimelineMode;
    }

    if (settings.overviewAutoSteps !== undefined) {
      overviewAutoSteps = normalizeOverviewAutoSteps(settings.overviewAutoSteps);
      if (!ribbonUserOverridden && sessionData?.timeline) {
        timelineViewMode = overviewAutoSteps > 0 && sessionData.timeline.length >= overviewAutoSteps
          ? 'ribbon'
          : 'bars';
      }
    }

    if (settings.defaultDeltaBase === 'step' || settings.defaultDeltaBase === 'turn') {
      const nextBase = normalizeDeltaBaseMode(settings.defaultDeltaBase);
      if (nextBase !== deltaBaseMode) {
        deltaBaseMode = nextBase;
        if (snapshotSeq !== null && customBaseSeq === null && !needRefresh) {
          void loadSessionDelta();
        }
      }
    }

    if (settings.defaultToolSort !== undefined) {
      toolSortMode = normalizeToolSortMode(settings.defaultToolSort);
    }

    if (settings.defaultFileSort !== undefined) {
      fileSortMode = normalizeFileSortMode(settings.defaultFileSort);
    }

    if (settings.numberFormat === 'en' || settings.numberFormat === 'zh') {
      setNumberFormatMode(settings.numberFormat);
    }

    if (needRefresh) {
      void refresh({ forceRefresh: false });
    } else if (sessionData?.found) {
      renderAll();
    }
  }

  async function refresh(opts?: { forceRefresh?: boolean }): Promise<void> {
    if (unmounted) return;
    if (!currentConversationId) {
      requestSeq += 1;
      isLoading = false;
      isRefreshing = false;
      sessionData = null;
      lastError = '';
      renderAll();
      return;
    }

    const seq = ++requestSeq;
    const targetConv = currentConversationId;
    const force = Boolean(opts?.forceRefresh);

    if (!sessionData) {
      isLoading = true;
      isRefreshing = false;
    } else {
      isLoading = false;
      isRefreshing = true;
    }
    lastError = '';
    renderAll();

    try {
      const res = await options.callHost('insights.session', {
        conversationId: targetConv,
        granularity: currentGranularity,
        forceRefresh: force
      }) as InsightsSessionResponse;

      if (unmounted || seq !== requestSeq || targetConv !== currentConversationId) {
        return;
      }

      sessionData = res || null;
      historyEpoch += 1;
      loadingHistoryParts.clear();
      lastError = '';
      isLoading = false;
      isRefreshing = false;
      historyExhaustedParts.clear();
      historyNextBeforeMap.clear();
      historyErrorMap.clear();
      focusNoticeMap.clear();

      if (!ribbonUserOverridden) {
        const ptLen = Array.isArray(res?.timeline) ? res.timeline.length : 0;
        timelineViewMode = overviewAutoSteps > 0 && ptLen >= overviewAutoSteps ? 'ribbon' : 'bars';
      }

      if (res && res.found) {
        emitBadgeUpdate(res);
      }
      renderAll();

      if (res && res.found && pendingFocus) {
        const target = pendingFocus;
        pendingFocus = null;
        executeFocusStep(target.stepIndex, target.section);
      }
    } catch (err) {
      if (unmounted || seq !== requestSeq || targetConv !== currentConversationId) {
        return;
      }
      isLoading = false;
      isRefreshing = false;
      lastError = err instanceof Error ? err.message : '请求 insights.session 失败';
      renderAll();
    }
  }

  function setConversation(conversationId: string, workspaceRoot?: string): void {
    if (unmounted) return;
    const nextId = String(conversationId || '').trim();
    const nextWs = String(workspaceRoot || '').trim();
    if (nextId === currentConversationId) {
      const wsChanged = nextWs !== currentWorkspaceRoot;
      currentWorkspaceRoot = nextWs;
      if (sessionData || isLoading) {
        if (wsChanged && !sessionData?.meta?.workspacePath) {
          renderHeader();
        }
        return;
      }
      if (!wsChanged && sessionData) {
        return;
      }
    }
    conversationEpoch += 1;
    currentConversationId = nextId;
    currentWorkspaceRoot = nextWs;
    sessionData = null;
    liveSummary = null;
    isLoading = false;
    isRefreshing = false;
    lastError = '';
    pendingFocus = null;
    if (liveRefreshTimer) {
      clearTimeout(liveRefreshTimer);
      liveRefreshTimer = null;
    }
    if (highlightTimer) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }
    resetSessionViewState();
    void refresh();
  }

  function notifyLiveUpdate(live: LiveConversationSummary | null): void {
    if (unmounted) return;
    if (!live || live.conversationId !== currentConversationId) return;

    const prev = liveSummary;
    liveSummary = live;
    renderHeader();

    const stepAdvanced = Boolean(
      sessionData?.found &&
      live.stepCount > (sessionData.stats?.stepsCount ?? 0)
    );
    const finishedRunning = Boolean(prev?.isRunning && !live.isRunning);
    if ((stepAdvanced || finishedRunning) && !isLoading && !isRefreshing) {
      const now = Date.now();
      const elapsed = now - lastLiveRefreshAt;
      if (elapsed >= 2500) {
        lastLiveRefreshAt = now;
        void refresh({ forceRefresh: false });
      } else if (!liveRefreshTimer) {
        liveRefreshTimer = setTimeout(() => {
          liveRefreshTimer = null;
          if (!unmounted && !isLoading && !isRefreshing) {
            lastLiveRefreshAt = Date.now();
            void refresh({ forceRefresh: false });
          }
        }, Math.max(400, 2500 - elapsed));
      }
    }
  }

  function unmount(): void {
    if (unmounted) return;
    unmounted = true;
    requestSeq += 1;
    deltaReqSeq += 1;
    conversationEpoch += 1;
    historyEpoch += 1;
    pendingFocus = null;
    disconnectMainHeightObserver();
    if (liveRefreshTimer) {
      clearTimeout(liveRefreshTimer);
      liveRefreshTimer = null;
    }
    if (highlightTimer) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }
    sessionData = null;
    deltaData = null;
    liveSummary = null;
    browserHoverPreviewBar = null;
    loadingHistoryParts.clear();
    stepLoadingSet.clear();
    stepFullLoadingSet.clear();
    stepErrorMap.clear();
    historyNextBeforeMap.clear();
    historyExhaustedParts.clear();
    historyErrorMap.clear();
    focusNoticeMap.clear();
    stepRowElements.clear();
    stepDetailsCache.clear();
    fileRowElements.clear();
    commandRowElements.clear();
    clearElement(container);
  }

  // 挂载后自动触发首轮数据拉取
  void refresh();

  return {
    refresh,
    setConversation,
    notifyLiveUpdate,
    focusStep,
    applySettings,
    unmount
  };
}
