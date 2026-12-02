/**
 * 天工（TianGong）上下文演化时间线可视化与耗时分布组件
 * - 零第三方运行时依赖，纯标准 DOM / SVG API（createElement / createElementNS / textContent）
 * - 严格遵守安全与编码门禁：零动态 HTML 字符串注入、零 emoji、UTF-8 无 BOM、全部类名以 tg-ctx- 开头
 */

import type {
  ContextCategoryKey,
  ContextCategoryTone,
  SessionTimelinePoint,
  SessionTimingSpan,
  TimelineOverlayMetric
} from './insights-types';

const SVG_NS = 'http://www.w3.org/2000/svg';
const TIMING_DOM_MAX = 600;
const TPS_PLAUSIBLE_MAX = 1000;

const RIBBON_VIEW_W = 800;
const RIBBON_VIEW_H = 180;
const RIBBON_PLOT_X0 = 52;
const RIBBON_PLOT_X1 = 744;
const RIBBON_PLOT_W = RIBBON_PLOT_X1 - RIBBON_PLOT_X0;
const RIBBON_MS_BAND_Y = 12;
const RIBBON_MS_BASE_Y = 26;
const RIBBON_PLOT_Y0 = 28;
const RIBBON_PLOT_Y1 = 158;
const RIBBON_PLOT_H = RIBBON_PLOT_Y1 - RIBBON_PLOT_Y0;

export interface TimelineRibbonOptions {
  points: SessionTimelinePoint[];
  contextMaxTokens?: number;
  compactThresholdTokens?: number;
  activeCategory?: ContextCategoryKey | null;
  selectedIndex?: number | null;
  overlayMetric?: TimelineOverlayMetric;
  onSelectPoint?: (index: number) => void;
  onHoverPoint?: (index: number | null) => void;
  onHoverCategory?: (cat: ContextCategoryKey | null) => void;
}

export interface ReservedZoneInfo {
  compactThresholdTokens: number;
  reservedOutputTokens: number;
  headroomTokens: number;
  thresholdPct: number;
  outputReservePct: number;
  usedPct: number;
  overThreshold: boolean;
}

export interface TimingStripOptions {
  spans: SessionTimingSpan[];
  totalDurationMs: number;
  idleWaitMs?: number;
  activeDurationMs?: number;
  onSelectStep?: (stepIndex: number) => void;
}

interface CategoryVisualMeta {
  key: ContextCategoryKey;
  label: string;
  tone: ContextCategoryTone;
  color: string;
}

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

const CATEGORY_VISUAL_MAP: Record<ContextCategoryKey, CategoryVisualMeta> = {
  prefixLocal: { key: 'prefixLocal', label: '本机规则与插件前缀', tone: 'indigo', color: 'var(--tg-tone-indigo, #4f46e5)' },
  prefixHost: { key: 'prefixHost', label: '宿主内置底座', tone: 'slate', color: 'var(--tg-tone-slate, #64748b)' },
  user: { key: 'user', label: '用户消息', tone: 'blue', color: 'var(--tg-tone-blue, #2563eb)' },
  system: { key: 'system', label: '系统注入', tone: 'amber', color: 'var(--tg-tone-amber, #d97706)' },
  skills: { key: 'skills', label: '技能注入', tone: 'violet', color: 'var(--tg-tone-violet, #7c3aed)' },
  thinking: { key: 'thinking', label: '思考推理', tone: 'purple', color: 'var(--tg-tone-purple, #9333ea)' },
  answer: { key: 'answer', label: '助手回答', tone: 'emerald', color: 'var(--tg-tone-emerald, #059669)' },
  tools: { key: 'tools', label: '工具调用与返回', tone: 'cyan', color: 'var(--tg-tone-cyan, #0891b2)' },
  media: { key: 'media', label: '图片附件', tone: 'rose', color: 'var(--tg-tone-rose, #e11d48)' },
  free: { key: 'free', label: '剩余窗口', tone: 'muted', color: 'var(--tg-tone-muted, #e2e8f0)' }
};

type ValidOverlayMetric = Exclude<TimelineOverlayMetric, 'none'>;

const METRIC_VISUAL_MAP: Record<ValidOverlayMetric, { label: string; color: string; halo: string }> = {
  duration: { label: '耗时', color: 'var(--tg-tone-amber, #d97706)', halo: 'var(--tg-v-card, #ffffff)' },
  tps: { label: '速率', color: 'var(--tg-tone-emerald, #059669)', halo: 'var(--tg-v-card, #ffffff)' },
  cache: { label: '缓存命中', color: 'var(--tg-tone-cyan, #0891b2)', halo: 'var(--tg-v-card, #ffffff)' }
};

interface MilestoneMeta {
  label: string;
  code: string;
  color: string;
  priority: number;
}

const MILESTONE_VISUAL_MAP: Record<string, MilestoneMeta> = {
  compaction: { label: '上下文压缩', code: 'C', color: 'var(--tg-v-error, #dc2626)', priority: 0 },
  cache_drop: { label: '缓存重建', code: 'D', color: 'var(--tg-v-warning, #d97706)', priority: 1 },
  model_switch: { label: '模型切换', code: 'M', color: 'var(--tg-tone-indigo, #4f46e5)', priority: 2 },
  prefix_change: { label: '前缀变更', code: 'P', color: 'var(--tg-tone-violet, #7c3aed)', priority: 3 },
  skill_load: { label: '技能加载', code: 'S', color: 'var(--tg-tone-emerald, #059669)', priority: 4 },
  subagent_spawn: { label: '子代理派生', code: 'A', color: 'var(--tg-tone-purple, #9333ea)', priority: 5 },
  longest: { label: '耗时最长', code: 'T', color: 'var(--tg-tone-blue, #2563eb)', priority: 6 },
  largest_growth: { label: '净增长最多', code: '+', color: 'var(--tg-tone-cyan, #0891b2)', priority: 7 }
};

const TIMING_KIND_META: Record<SessionTimingSpan['kind'], { label: string; tone: ContextCategoryTone; color: string }> = {
  model: { label: '模型思考/生成', tone: 'indigo', color: 'var(--tg-tone-indigo, #4f46e5)' },
  tool: { label: '工具执行', tone: 'cyan', color: 'var(--tg-tone-cyan, #0891b2)' },
  idle: { label: '人工/空闲等待', tone: 'muted', color: 'var(--tg-tone-muted, #94a3b8)' }
};

/* ============================================================================
 * 1. 纯 DOM / SVG 构建与格式化工具
 * ============================================================================ */

function toSafeNum(val: unknown, fallback = 0): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function roundCoord(val: number): number {
  return Math.round(val * 100) / 100;
}

function createHtmlEl<K extends keyof HTMLElementTagNameMap>(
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

/**
 * 创建 SVG 节点：严禁对 SVGElement 直接赋值 className，统一使用 setAttribute('class', ...)
 */
function createSvgEl(
  doc: Document,
  tag: string,
  className?: string,
  attrs?: Record<string, string | number>,
  text?: string
): SVGElement {
  const el = (typeof doc.createElementNS === 'function'
    ? doc.createElementNS(SVG_NS, tag)
    : doc.createElement(tag)) as SVGElement;
  if (className) el.setAttribute('class', className);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      el.setAttribute(k, String(v));
    }
  }
  if (text !== undefined) el.textContent = text;
  return el;
}

function formatTokens(raw: unknown): string {
  const n = Math.round(toSafeNum(raw, 0));
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs < 1000) return `${n}`;
  if (abs < 100_000) return `${sign}${(abs / 1000).toFixed(1)}k`;
  if (abs < 1_000_000) return `${sign}${Math.round(abs / 1000)}k`;
  return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
}

function formatExactInt(raw: unknown): string {
  return Math.round(toSafeNum(raw, 0)).toLocaleString('en-US');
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

/* ============================================================================
 * 2. 指标曲线公共几何计算与 SVG 构建（供 Ribbon 与柱图叠加层复用）
 * ============================================================================ */

interface CurveDot {
  x: number;
  y: number;
  index: number;
  value: number;
}

interface MetricCurveGeometry {
  metric: ValidOverlayMetric;
  runs: string[];
  dots: CurveDot[];
  ceiling: number;
  maxLabel: string;
  midLabel: string;
  unit: string;
  values: Array<number | null>;
}

function isValidOverlayMetric(metric: TimelineOverlayMetric | undefined): metric is ValidOverlayMetric {
  return metric === 'duration' || metric === 'tps' || metric === 'cache';
}

function extractMetricValue(pt: SessionTimelinePoint | undefined, metric: ValidOverlayMetric): number | null {
  if (!pt) return null;
  if (metric === 'duration') {
    if (typeof pt.durationMs === 'number' && Number.isFinite(pt.durationMs) && pt.durationMs >= 0) {
      return pt.durationMs;
    }
    const hasTtft = typeof pt.ttftMs === 'number' && Number.isFinite(pt.ttftMs) && pt.ttftMs >= 0;
    const hasStream = typeof pt.streamingMs === 'number' && Number.isFinite(pt.streamingMs) && pt.streamingMs >= 0;
    if (hasTtft || hasStream) {
      return (hasTtft ? (pt.ttftMs as number) : 0) + (hasStream ? (pt.streamingMs as number) : 0);
    }
    return null;
  }
  if (metric === 'tps') {
    if (typeof pt.tps === 'number' && Number.isFinite(pt.tps) && pt.tps > 0 && pt.tps <= TPS_PLAUSIBLE_MAX) {
      return pt.tps;
    }
    return null;
  }
  if (typeof pt.cacheHitRatePct === 'number' && Number.isFinite(pt.cacheHitRatePct) && pt.cacheHitRatePct >= 0) {
    return Math.min(100, Math.max(0, pt.cacheHitRatePct));
  }
  return null;
}

function formatMetricSummary(maxVal: number, metric: ValidOverlayMetric): { maxLabel: string; midLabel: string; unit: string } {
  if (metric === 'cache') {
    return { maxLabel: '100%', midLabel: '50%', unit: '%' };
  }
  if (metric === 'tps') {
    const fmt = (v: number) => (v >= 100 ? `${Math.round(v)}` : `${Number(v.toFixed(1))}`);
    return {
      maxLabel: `${fmt(maxVal)} tok/s`,
      midLabel: fmt(maxVal / 2),
      unit: 'tok/s'
    };
  }
  const unit = maxVal < 1000 ? 'ms' : (maxVal < 60_000 ? 's' : '时长');
  return {
    maxLabel: formatDuration(maxVal),
    midLabel: formatDuration(maxVal / 2),
    unit
  };
}

/**
 * Fritsch-Carlson 单调三次样条切线计算，保证平滑插值曲线不产生过冲越界
 */
function computeMonotoneTangents(xs: number[], ys: number[]): number[] {
  const n = xs.length;
  const m = new Array<number>(n).fill(0);
  if (n < 2) return m;
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const dx = xs[i + 1] - xs[i];
    slopes.push(dx !== 0 ? (ys[i + 1] - ys[i]) / dx : 0);
  }
  m[0] = slopes[0];
  m[n - 1] = slopes[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (slopes[i - 1] * slopes[i] <= 0) {
      m[i] = 0;
    } else {
      m[i] = (slopes[i - 1] + slopes[i]) / 2;
    }
  }
  for (let i = 0; i < n - 1; i++) {
    const s = slopes[i];
    if (s === 0) {
      m[i] = 0;
      m[i + 1] = 0;
      continue;
    }
    const a = m[i] / s;
    const b = m[i + 1] / s;
    const sq = a * a + b * b;
    if (sq > 9) {
      const scale = 3 / Math.sqrt(sq);
      m[i] = scale * a * s;
      m[i + 1] = scale * b * s;
    }
  }
  return m;
}

function sampleSmoothPolyline(
  pts: Array<[number, number]>,
  yMin: number,
  yMax: number,
  subSteps = 4
): string {
  if (pts.length <= 2) {
    return pts.map(([x, y]) => `${roundCoord(x)},${roundCoord(y)}`).join(' ');
  }
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  const tangents = computeMonotoneTangents(xs, ys);
  const out: string[] = [];

  for (let i = 0; i < pts.length - 1; i++) {
    const x0 = xs[i];
    const x1 = xs[i + 1];
    const y0 = ys[i];
    const y1 = ys[i + 1];
    const h = x1 - x0;
    const segLo = Math.max(yMin, Math.min(y0, y1));
    const segHi = Math.min(yMax, Math.max(y0, y1));

    out.push(`${roundCoord(x0)},${roundCoord(y0)}`);
    for (let s = 1; s < subSteps; s++) {
      const t = s / subSteps;
      const t2 = t * t;
      const t3 = t2 * t;
      const h00 = 2 * t3 - 3 * t2 + 1;
      const h10 = t3 - 2 * t2 + t;
      const h01 = -2 * t3 + 3 * t2;
      const h11 = t3 - t2;
      const sx = x0 + h * t;
      const rawSy = h00 * y0 + h10 * h * tangents[i] + h01 * y1 + h11 * h * tangents[i + 1];
      const sy = Math.min(segHi, Math.max(segLo, rawSy));
      out.push(`${roundCoord(sx)},${roundCoord(sy)}`);
    }
  }
  const last = pts[pts.length - 1];
  out.push(`${roundCoord(last[0])},${roundCoord(last[1])}`);
  return out.join(' ');
}

function buildMetricCurveGeometry(
  points: SessionTimelinePoint[],
  metric: TimelineOverlayMetric | undefined,
  mapX: (idx: number) => number,
  mapY: (val: number, ceiling: number) => number,
  yMin: number,
  yMax: number
): MetricCurveGeometry | null {
  if (!isValidOverlayMetric(metric) || !Array.isArray(points) || points.length === 0) {
    return null;
  }
  const values: Array<number | null> = [];
  let maxVal: number | null = null;
  for (const pt of points) {
    const v = extractMetricValue(pt, metric);
    values.push(v);
    if (v !== null && (maxVal === null || v > maxVal)) {
      maxVal = v;
    }
  }
  if (maxVal === null) {
    return null;
  }

  const ceiling = metric === 'cache' ? 100 : Math.max(1e-6, maxVal);
  const { maxLabel, midLabel, unit } = formatMetricSummary(metric === 'cache' ? 100 : maxVal, metric);
  const runs: string[] = [];
  const dots: CurveDot[] = [];
  let currentRun: Array<[number, number]> = [];

  const flushRun = () => {
    if (currentRun.length >= 2) {
      runs.push(sampleSmoothPolyline(currentRun, yMin, yMax));
    }
    currentRun = [];
  };

  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v === null) {
      flushRun();
      continue;
    }
    const cx = roundCoord(mapX(i));
    const cy = roundCoord(mapY(v, ceiling));
    currentRun.push([cx, cy]);
    dots.push({ x: cx, y: cy, index: i, value: v });
  }
  flushRun();

  return { metric, runs, dots, ceiling, maxLabel, midLabel, unit, values };
}

function appendMetricCurveNodes(
  doc: Document,
  parent: SVGElement,
  geo: MetricCurveGeometry,
  lineClassPrefix: string,
  dotRadius: number
): void {
  const vis = METRIC_VISUAL_MAP[geo.metric];
  for (const pts of geo.runs) {
    parent.appendChild(
      createSvgEl(doc, 'polyline', `${lineClassPrefix}-halo`, {
        points: pts,
        fill: 'none',
        stroke: vis.halo,
        'stroke-width': 3.5,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        'stroke-opacity': 0.85,
        'vector-effect': 'non-scaling-stroke'
      })
    );
    parent.appendChild(
      createSvgEl(doc, 'polyline', `${lineClassPrefix}-line`, {
        points: pts,
        fill: 'none',
        stroke: vis.color,
        'stroke-width': 1.8,
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
        'vector-effect': 'non-scaling-stroke'
      })
    );
  }
  for (const d of geo.dots) {
    parent.appendChild(
      createSvgEl(doc, 'circle', `${lineClassPrefix}-dot`, {
        cx: d.x,
        cy: d.y,
        r: dotRadius,
        fill: vis.color,
        stroke: vis.halo,
        'stroke-width': 1.2,
        'vector-effect': 'non-scaling-stroke',
        'data-index': d.index
      })
    );
  }
}

/* ============================================================================
 * 3. 导出契约 2：独立双轴指标曲线叠加层
 * ============================================================================ */

/**
 * 生成叠加在柱状时间线之上的独立双轴指标曲线 SVG（metric === 'none' 或无有效数据时返回 null）
 */
export function renderMetricCurveOverlay(
  doc: Document,
  points: SessionTimelinePoint[],
  metric: TimelineOverlayMetric
): { svg: SVGElement; maxLabel: string; unit: string } | null {
  const viewW = 1000;
  const viewH = 100;
  const padY = 8;
  const spanY = viewH - padY * 2;
  const n = Array.isArray(points) ? points.length : 0;

  const geo = buildMetricCurveGeometry(
    points,
    metric,
    (idx) => (n <= 1 ? viewW / 2 : ((idx + 0.5) / n) * viewW),
    (val, ceiling) => padY + spanY * (1 - Math.min(1, Math.max(0, val / ceiling))),
    padY,
    viewH - padY
  );
  if (!geo) return null;

  const svg = createSvgEl(doc, 'svg', 'tg-ctx-metric-overlay', {
    viewBox: `0 0 ${viewW} ${viewH}`,
    preserveAspectRatio: 'none',
    'aria-hidden': 'true',
    'data-metric': metric
  });
  svg.style.position = 'absolute';
  svg.style.inset = '0';
  svg.style.left = '0';
  svg.style.top = '0';
  svg.style.width = '100%';
  svg.style.height = '100%';
  svg.style.pointerEvents = 'none';

  appendMetricCurveNodes(doc, svg, geo, 'tg-ctx-curve', 3);

  return {
    svg,
    maxLabel: geo.maxLabel,
    unit: geo.unit
  };
}

/* ============================================================================
 * 4. 导出契约 3：压缩预留区间计算辅助
 * ============================================================================ */

/**
 * 精确计算自动压缩阈值百分比、输出预留占比、余量 Token 与越线状态
 */
export function computeReservedZone(
  usedTokens: number,
  maxTokens: number,
  compactThresholdTokens?: number,
  reservedOutputTokens?: number
): ReservedZoneInfo | null {
  if (
    typeof maxTokens !== 'number' ||
    !Number.isFinite(maxTokens) ||
    maxTokens <= 0 ||
    typeof usedTokens !== 'number' ||
    !Number.isFinite(usedTokens)
  ) {
    return null;
  }

  const safeMax = Math.round(maxTokens);
  if (safeMax <= 0) return null;
  const safeUsed = Math.max(0, Math.round(usedTokens));

  const threshold =
    typeof compactThresholdTokens === 'number' && Number.isFinite(compactThresholdTokens) && compactThresholdTokens > 0
      ? Math.min(safeMax, Math.round(compactThresholdTokens))
      : Math.round(safeMax * 0.8);

  const reservedOutput =
    typeof reservedOutputTokens === 'number' && Number.isFinite(reservedOutputTokens) && reservedOutputTokens >= 0
      ? Math.min(safeMax, Math.round(reservedOutputTokens))
      : Math.min(65536, Math.round(safeMax * 0.1));

  const headroomTokens = Math.max(0, threshold - safeUsed);
  const pct = (val: number) => Number(Math.min(100, Math.max(0, (val / safeMax) * 100)).toFixed(4));

  return {
    compactThresholdTokens: threshold,
    reservedOutputTokens: reservedOutput,
    headroomTokens,
    thresholdPct: pct(threshold),
    outputReservePct: pct(reservedOutput),
    usedPct: pct(safeUsed),
    overThreshold: threshold > 0 && safeUsed >= threshold
  };
}

/* ============================================================================
 * 5. 导出契约 1：连续 SVG 堆叠丝带概览图
 * ============================================================================ */

interface NormalizedMilestone {
  index: number;
  kind: string;
  label: string;
  severity: 'info' | 'warn' | 'danger';
  priority: number;
}

function collectPointMilestones(points: SessionTimelinePoint[]): NormalizedMilestone[] {
  const perPointSeen = new Map<number, Set<string>>();
  const out: NormalizedMilestone[] = [];
  let hasExplicitLongest = false;
  let hasExplicitGrowth = false;

  const pushItem = (index: number, kind: string, label: string, severity: 'info' | 'warn' | 'danger') => {
    if (!perPointSeen.has(index)) perPointSeen.set(index, new Set());
    const seen = perPointSeen.get(index)!;
    if (seen.has(kind)) return;
    seen.add(kind);
    const meta = MILESTONE_VISUAL_MAP[kind];
    out.push({
      index,
      kind,
      label: label || meta?.label || kind,
      severity,
      priority: meta ? meta.priority : 99
    });
  };

  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    if (Array.isArray(pt.milestones)) {
      for (const ms of pt.milestones) {
        if (!ms || !ms.kind) continue;
        if (ms.kind === 'longest') hasExplicitLongest = true;
        if (ms.kind === 'largest_growth') hasExplicitGrowth = true;
        const sev = ms.severity === 'danger' || ms.severity === 'warn' ? ms.severity : 'info';
        pushItem(i, ms.kind, ms.label, sev);
      }
    }
    if (Array.isArray(pt.events)) {
      for (const ev of pt.events) {
        if (!ev || !ev.type) continue;
        const mappedKind = String(ev.type) === 'unexpected_drop' ? 'cache_drop' : ev.type;
        if (MILESTONE_VISUAL_MAP[mappedKind]) {
          const sev = ev.severity === 'danger' || ev.severity === 'warn' ? ev.severity : 'info';
          pushItem(i, mappedKind, ev.summary ? `${ev.label || MILESTONE_VISUAL_MAP[mappedKind].label}: ${ev.summary}` : ev.label, sev);
        }
      }
    }
  }

  // 若上游未预附着 longest / largest_growth，自动兜底识别最慢与最大增长节点
  if (!hasExplicitLongest) {
    let longestIdx = -1;
    let longestDur = 0;
    for (let i = 0; i < points.length; i++) {
      const dur = extractMetricValue(points[i], 'duration');
      if (dur !== null && dur > longestDur) {
        longestDur = dur;
        longestIdx = i;
      }
    }
    if (longestIdx >= 0 && longestDur > 0) {
      pushItem(longestIdx, 'longest', `耗时最长 (${formatDuration(longestDur)})`, 'warn');
    }
  }

  if (!hasExplicitGrowth && points.length > 1) {
    let growthIdx = -1;
    let maxGrowth = 0;
    for (let i = 1; i < points.length; i++) {
      const diff = toSafeNum(points[i].totalCtxTokens, 0) - toSafeNum(points[i - 1].totalCtxTokens, 0);
      if (diff > maxGrowth) {
        maxGrowth = diff;
        growthIdx = i;
      }
    }
    if (growthIdx >= 0 && maxGrowth > 0) {
      pushItem(growthIdx, 'largest_growth', `净增长最多 (+${formatTokens(maxGrowth)})`, 'info');
    }
  }

  out.sort((a, b) => a.index - b.index || a.priority - b.priority);
  return out;
}

/**
 * 渲染全会话连续分类堆叠面积概览图（含压缩警戒线、双轴曲线、里程碑旗标与键盘步进）
 */
export function renderTimelineRibbon(doc: Document, opts: TimelineRibbonOptions): HTMLElement {
  const wrap = createHtmlEl(doc, 'div', 'tg-ctx-ribbon-wrap');
  const points = Array.isArray(opts?.points) ? opts.points : [];

  if (points.length === 0) {
    wrap.appendChild(createHtmlEl(doc, 'div', 'tg-ctx-inline-empty', '暂无时间线演化数据'));
    return wrap;
  }

  const n = points.length;
  wrap.setAttribute('tabindex', '0');
  wrap.setAttribute('role', 'region');
  wrap.setAttribute('aria-label', '上下文演化堆叠丝带概览图');

  const pointX = (idx: number): number => {
    if (n <= 1) return roundCoord((RIBBON_PLOT_X0 + RIBBON_PLOT_X1) / 2);
    return roundCoord(RIBBON_PLOT_X0 + (idx / (n - 1)) * RIBBON_PLOT_W);
  };
  const ribbonXs = n === 1 ? [RIBBON_PLOT_X0, RIBBON_PLOT_X1] : points.map((_, i) => pointX(i));

  // 计算每个节点的分类分布与可视化上限
  const normalizedRows: Array<Record<ContextCategoryKey, number>> = [];
  let peakTotal = 1;
  for (let i = 0; i < n; i++) {
    const pt = points[i];
    const row = {} as Record<ContextCategoryKey, number>;
    let catSum = 0;
    for (const key of STACKABLE_CATEGORY_KEYS) {
      const val = Math.max(0, toSafeNum(pt.byCategory?.[key], 0));
      row[key] = val;
      catSum += val;
    }
    const rawTotal = Math.max(0, toSafeNum(pt.totalCtxTokens, 0));
    if (catSum <= 0 && rawTotal > 0) {
      row.user = rawTotal;
      catSum = rawTotal;
    }
    const ptPeak = Math.max(rawTotal, catSum);
    if (ptPeak > peakTotal) peakTotal = ptPeak;
    normalizedRows.push(row);
  }

  const rawMaxCtx = toSafeNum(opts.contextMaxTokens, 0);
  let scaleMax = Math.max(1, Math.round(peakTotal * 1.1));
  if (rawMaxCtx > 0) {
    if (rawMaxCtx <= peakTotal * 1.25) {
      scaleMax = Math.max(peakTotal, Math.round(rawMaxCtx));
    } else {
      scaleMax = Math.min(Math.round(rawMaxCtx), scaleMax);
    }
  }

  const yOfTokens = (tokens: number): number => {
    const ratio = Math.min(1, Math.max(0, tokens / Math.max(1, scaleMax)));
    return roundCoord(RIBBON_PLOT_Y1 - ratio * RIBBON_PLOT_H);
  };

  const svg = createSvgEl(doc, 'svg', 'tg-ctx-ribbon-svg', {
    viewBox: `0 0 ${RIBBON_VIEW_W} ${RIBBON_VIEW_H}`,
    preserveAspectRatio: 'xMidYMid meet',
    role: 'img',
    'aria-label': '全会话上下文堆叠概览'
  });
  svg.style.width = '100%';
  svg.style.height = 'auto';
  svg.style.display = 'block';

  // 1. 背景参考网格与左主轴刻度
  const gridGroup = createSvgEl(doc, 'g', 'tg-ctx-ribbon-grid');
  const leftAxisGroup = createSvgEl(doc, 'g', 'tg-ctx-ribbon-axis-left');
  for (const frac of [0, 0.5, 1]) {
    const val = scaleMax * frac;
    const gy = yOfTokens(val);
    gridGroup.appendChild(
      createSvgEl(doc, 'line', 'tg-ctx-ribbon-grid-line', {
        x1: RIBBON_PLOT_X0,
        y1: gy,
        x2: RIBBON_PLOT_X1,
        y2: gy,
        stroke: 'var(--tg-v-border-soft, #e2e8f0)',
        'stroke-width': 1,
        ...(frac > 0 ? { 'stroke-dasharray': '2 3' } : {})
      })
    );
    leftAxisGroup.appendChild(
      createSvgEl(
        doc,
        'text',
        'tg-ctx-ribbon-axis-label',
        {
          x: RIBBON_PLOT_X0 - 6,
          y: frac === 1 ? gy + 4 : (frac === 0 ? gy : gy + 3),
          'text-anchor': 'end',
          fill: 'var(--tg-v-muted, #64748b)',
          'font-size': 10
        },
        frac === 0 ? '0' : formatTokens(val)
      )
    );
  }
  svg.appendChild(gridGroup);
  svg.appendChild(leftAxisGroup);

  // 2. 底部 X 轴刻度标签
  const bottomAxisGroup = createSvgEl(doc, 'g', 'tg-ctx-ribbon-axis-bottom');
  const xStride = Math.max(1, Math.ceil(n / 10));
  for (let i = 0; i < n; i++) {
    if (i % xStride !== 0 && i !== n - 1) continue;
    const pt = points[i];
    const lbl = pt.turnIndex > 0 ? `T${pt.turnIndex}` : `#${i + 1}`;
    bottomAxisGroup.appendChild(
      createSvgEl(
        doc,
        'text',
        'tg-ctx-ribbon-axis-label',
        {
          x: pointX(i),
          y: RIBBON_VIEW_H - 6,
          'text-anchor': n > 1 && i === 0 ? 'start' : (n > 1 && i === n - 1 ? 'end' : 'middle'),
          fill: 'var(--tg-v-muted, #64748b)',
          'font-size': 10
        },
        lbl
      )
    );
  }
  svg.appendChild(bottomAxisGroup);

  // 状态管理（局部交互与外部受控属性同步）
  const baseActiveCategory: ContextCategoryKey | null = opts.activeCategory ?? null;
  let hoveredCategory: ContextCategoryKey | null = null;
  let selectedIdx: number | null =
    typeof opts.selectedIndex === 'number' && Number.isInteger(opts.selectedIndex) && opts.selectedIndex >= 0 && opts.selectedIndex < n
      ? opts.selectedIndex
      : null;
  let activeCursorIdx: number | null = selectedIdx;

  if (selectedIdx !== null) wrap.setAttribute('data-selected-index', String(selectedIdx));
  if (activeCursorIdx !== null) wrap.setAttribute('data-active-index', String(activeCursorIdx));
  if (baseActiveCategory) wrap.setAttribute('data-active-category', baseActiveCategory);

  const readoutEl = createHtmlEl(doc, 'div', 'tg-ctx-ribbon-readout');
  const readoutMain = createHtmlEl(doc, 'span', 'tg-ctx-ribbon-readout-main', '悬停查看步骤上下文，方向键可左右步进');
  const readoutSub = createHtmlEl(doc, 'span', 'tg-ctx-ribbon-readout-sub', `共 ${n} 个时间线节点`);
  readoutEl.appendChild(readoutMain);
  readoutEl.appendChild(readoutSub);

  // 预计算各节点指标曲线值以便读数条展示
  const metricGeo = buildMetricCurveGeometry(
    points,
    opts.overlayMetric,
    pointX,
    (val, ceiling) => roundCoord(RIBBON_PLOT_Y1 - Math.min(1, Math.max(0, val / ceiling)) * RIBBON_PLOT_H),
    RIBBON_PLOT_Y0,
    RIBBON_PLOT_Y1
  );

  const milestones = collectPointMilestones(points);
  const milestoneByPoint = new Map<number, NormalizedMilestone[]>();
  for (const ms of milestones) {
    if (!milestoneByPoint.has(ms.index)) milestoneByPoint.set(ms.index, []);
    milestoneByPoint.get(ms.index)!.push(ms);
  }

  const cursorsGroup = createSvgEl(doc, 'g', 'tg-ctx-ribbon-cursors');
  let hoverCursorLine: SVGElement | null = null;
  let selectedCursorLine: SVGElement | null = null;

  const syncSelectedCursor = () => {
    if (selectedIdx === null || selectedIdx < 0 || selectedIdx >= n) {
      if (selectedCursorLine && selectedCursorLine.parentNode) {
        selectedCursorLine.parentNode.removeChild(selectedCursorLine);
      }
      selectedCursorLine = null;
      wrap.removeAttribute('data-selected-index');
      return;
    }
    const x = pointX(selectedIdx);
    if (!selectedCursorLine) {
      selectedCursorLine = createSvgEl(doc, 'line', 'tg-ctx-ribbon-cursor-selected tg-ctx-is-selected', {
        x1: x,
        y1: RIBBON_PLOT_Y0,
        x2: x,
        y2: RIBBON_PLOT_Y1,
        stroke: 'var(--tg-v-primary, #2563eb)',
        'stroke-width': 1.8,
        'pointer-events': 'none',
        'data-index': selectedIdx
      });
      cursorsGroup.appendChild(selectedCursorLine);
    } else {
      selectedCursorLine.setAttribute('x1', String(x));
      selectedCursorLine.setAttribute('x2', String(x));
      selectedCursorLine.setAttribute('data-index', String(selectedIdx));
    }
    wrap.setAttribute('data-selected-index', String(selectedIdx));
  };

  const syncHoverCursor = () => {
    if (activeCursorIdx === null || activeCursorIdx < 0 || activeCursorIdx >= n) {
      if (hoverCursorLine && hoverCursorLine.parentNode) {
        hoverCursorLine.parentNode.removeChild(hoverCursorLine);
      }
      hoverCursorLine = null;
      wrap.removeAttribute('data-active-index');
      return;
    }
    const x = pointX(activeCursorIdx);
    if (!hoverCursorLine) {
      hoverCursorLine = createSvgEl(doc, 'line', 'tg-ctx-ribbon-cursor-hover', {
        x1: x,
        y1: RIBBON_PLOT_Y0,
        x2: x,
        y2: RIBBON_PLOT_Y1,
        stroke: 'var(--tg-v-fg, #0f172a)',
        'stroke-width': 1.2,
        'stroke-dasharray': '3 2',
        'stroke-opacity': 0.75,
        'pointer-events': 'none',
        'data-index': activeCursorIdx
      });
      cursorsGroup.appendChild(hoverCursorLine);
    } else {
      hoverCursorLine.setAttribute('x1', String(x));
      hoverCursorLine.setAttribute('x2', String(x));
      hoverCursorLine.setAttribute('data-index', String(activeCursorIdx));
    }
    wrap.setAttribute('data-active-index', String(activeCursorIdx));
  };

  const updateReadout = (idx: number | null, cat: ContextCategoryKey | null) => {
    const focusIdx = idx ?? selectedIdx;
    if (focusIdx === null || focusIdx < 0 || focusIdx >= n) {
      if (cat) {
        const meta = CATEGORY_VISUAL_MAP[cat];
        readoutMain.textContent = `分类高亮: ${meta.label}`;
      } else {
        readoutMain.textContent = '悬停查看步骤上下文，方向键可左右步进';
      }
      readoutSub.textContent = `共 ${n} 个时间线节点`;
      return;
    }

    const pt = points[focusIdx];
    const deltaSign = pt.deltaCtxTokens >= 0 ? '+' : '';
    const catPart = cat ? ` · ${CATEGORY_VISUAL_MAP[cat].label} ${formatTokens(normalizedRows[focusIdx][cat])}` : '';
    readoutMain.textContent =
      `#${focusIdx + 1} T${pt.turnIndex} (${pt.modelLabel || pt.model || '未知模型'}) · ` +
      `上下文 ${formatExactInt(pt.totalCtxTokens)} (${deltaSign}${formatTokens(pt.deltaCtxTokens)})${catPart}`;

    const parts: string[] = [];
    if (metricGeo) {
      const mVal = metricGeo.values[focusIdx];
      if (mVal !== null) {
        const formatted =
          metricGeo.metric === 'duration'
            ? formatDuration(mVal)
            : (metricGeo.metric === 'cache' ? `${mVal.toFixed(1)}%` : `${Number(mVal.toFixed(1))} tok/s`);
        parts.push(`${METRIC_VISUAL_MAP[metricGeo.metric].label} ${formatted}`);
      }
    }
    const msList = milestoneByPoint.get(focusIdx) || [];
    if (msList.length > 0) {
      parts.push(msList.map((m) => m.label).join(' / '));
    }
    readoutSub.textContent =
      parts.length > 0
        ? parts.join(' · ')
        : `缓存命中 ${typeof pt.cacheHitRatePct === 'number' && Number.isFinite(pt.cacheHitRatePct) ? `${pt.cacheHitRatePct.toFixed(1)}%` : '--'}`;
  };

  const bandElements: Array<{ cat: ContextCategoryKey; el: SVGElement; tone: ContextCategoryTone }> = [];
  const syncCategoryHighlight = () => {
    const effCat = hoveredCategory ?? baseActiveCategory;
    if (effCat) {
      wrap.setAttribute('data-active-category', effCat);
    } else {
      wrap.removeAttribute('data-active-category');
    }
    for (const item of bandElements) {
      const isHit = effCat !== null && item.cat === effCat;
      const isDim = effCat !== null && item.cat !== effCat;
      const cls = [
        'tg-ctx-ribbon-band',
        `tg-ctx-tone-${item.tone}`,
        isHit ? 'tg-ctx-is-active' : '',
        isDim ? 'tg-ctx-is-dim' : ''
      ].filter(Boolean).join(' ');
      item.el.setAttribute('class', cls);
      item.el.setAttribute('fill-opacity', isHit ? '1' : (isDim ? '0.25' : '0.84'));
    }
  };

  const setHoveredPoint = (idx: number | null) => {
    if (activeCursorIdx === idx) {
      updateReadout(idx, hoveredCategory);
      return;
    }
    activeCursorIdx = idx;
    syncHoverCursor();
    updateReadout(idx, hoveredCategory);
    opts.onHoverPoint?.(idx);
  };

  const selectPoint = (idx: number) => {
    if (idx < 0 || idx >= n) return;
    selectedIdx = idx;
    activeCursorIdx = idx;
    syncSelectedCursor();
    syncHoverCursor();
    updateReadout(idx, hoveredCategory);
    opts.onSelectPoint?.(idx);
  };

  // 3. 列透明命中矩形（Mock DOM 直接点击/悬停命中）
  const colsGroup = createSvgEl(doc, 'g', 'tg-ctx-ribbon-cols');
  const colW = n <= 1 ? RIBBON_PLOT_W : RIBBON_PLOT_W / (n - 1);
  for (let i = 0; i < n; i++) {
    const cx = pointX(i);
    const rx = n <= 1 ? RIBBON_PLOT_X0 : Math.max(RIBBON_PLOT_X0, cx - colW / 2);
    const rxEnd = n <= 1 ? RIBBON_PLOT_X1 : Math.min(RIBBON_PLOT_X1, cx + colW / 2);
    const rect = createSvgEl(doc, 'rect', 'tg-ctx-ribbon-col', {
      x: roundCoord(rx),
      y: RIBBON_PLOT_Y0,
      width: roundCoord(Math.max(1, rxEnd - rx)),
      height: RIBBON_PLOT_H,
      fill: 'transparent',
      'data-index': i
    });
    rect.addEventListener('mouseenter', () => {
      setHoveredPoint(i);
    });
    rect.addEventListener('click', (ev: Event) => {
      ev.stopPropagation();
      selectPoint(i);
    });
    colsGroup.appendChild(rect);
  }
  svg.appendChild(colsGroup);

  // 4. 连续分类堆叠多边形 <path>
  const bandsGroup = createSvgEl(doc, 'g', 'tg-ctx-ribbon-bands');
  const cum = new Array<number>(n).fill(0);
  for (const cat of STACKABLE_CATEGORY_KEYS) {
    const prev = cum.slice();
    let maxBandThickness = 0;
    for (let i = 0; i < n; i++) {
      const add = normalizedRows[i][cat];
      cum[i] += add;
      if (add > maxBandThickness) maxBandThickness = add;
    }
    if (maxBandThickness <= 0) continue;

    const valAt = (arr: number[], xIdx: number): number => arr[n === 1 ? 0 : xIdx];
    const dParts: string[] = [];
    for (let k = 0; k < ribbonXs.length; k++) {
      const cmd = k === 0 ? 'M' : 'L';
      dParts.push(`${cmd}${ribbonXs[k]},${yOfTokens(valAt(cum, k))}`);
    }
    for (let k = ribbonXs.length - 1; k >= 0; k--) {
      dParts.push(`L${ribbonXs[k]},${yOfTokens(valAt(prev, k))}`);
    }
    dParts.push('Z');

    const meta = CATEGORY_VISUAL_MAP[cat];
    const pathEl = createSvgEl(doc, 'path', `tg-ctx-ribbon-band tg-ctx-tone-${meta.tone}`, {
      d: dParts.join(' '),
      fill: meta.color,
      'fill-opacity': 0.84,
      stroke: meta.color,
      'stroke-width': 1,
      'stroke-linejoin': 'round',
      'data-cat': cat
    });
    pathEl.appendChild(createSvgEl(doc, 'title', '', undefined, meta.label));
    pathEl.addEventListener('mouseenter', () => {
      hoveredCategory = cat;
      syncCategoryHighlight();
      updateReadout(activeCursorIdx, cat);
      opts.onHoverCategory?.(cat);
    });
    pathEl.addEventListener('mouseleave', () => {
      if (hoveredCategory === cat) {
        hoveredCategory = null;
        syncCategoryHighlight();
        updateReadout(activeCursorIdx, null);
        opts.onHoverCategory?.(null);
      }
    });

    bandElements.push({ cat, el: pathEl, tone: meta.tone });
    bandsGroup.appendChild(pathEl);
  }
  svg.appendChild(bandsGroup);
  syncCategoryHighlight();

  // 5. 自动压缩阈值虚线警戒线与标签（处于可视区间内时绘制）
  const rawCompactThreshold = toSafeNum(opts.compactThresholdTokens, 0);
  if (rawCompactThreshold > 0 && rawCompactThreshold <= scaleMax) {
    const thY = yOfTokens(rawCompactThreshold);
    const thGroup = createSvgEl(doc, 'g', 'tg-ctx-ribbon-threshold');
    thGroup.appendChild(
      createSvgEl(doc, 'line', 'tg-ctx-ribbon-threshold-line', {
        x1: RIBBON_PLOT_X0,
        y1: thY,
        x2: RIBBON_PLOT_X1,
        y2: thY,
        stroke: 'var(--tg-v-warning, #d97706)',
        'stroke-width': 1.4,
        'stroke-dasharray': '5 3',
        'pointer-events': 'none'
      })
    );
    const labelY = thY - RIBBON_PLOT_Y0 < 12 ? thY + 11 : thY - 4;
    thGroup.appendChild(
      createSvgEl(
        doc,
        'text',
        'tg-ctx-ribbon-threshold-label',
        {
          x: RIBBON_PLOT_X1 - 4,
          y: roundCoord(labelY),
          'text-anchor': 'end',
          fill: 'var(--tg-v-warning, #d97706)',
          'font-size': 10,
          'font-weight': 600,
          'pointer-events': 'none'
        },
        `压缩阈值 ${formatTokens(rawCompactThreshold)}`
      )
    );
    svg.appendChild(thGroup);
  }

  // 6. 右侧副轴平滑指标曲线与刻度标注
  if (isValidOverlayMetric(opts.overlayMetric)) {
    const rightAxisGroup = createSvgEl(doc, 'g', 'tg-ctx-ribbon-axis-right');
    if (metricGeo) {
      const curveGroup = createSvgEl(doc, 'g', 'tg-ctx-ribbon-curve', {
        'data-metric': metricGeo.metric,
        'pointer-events': 'none'
      });
      appendMetricCurveNodes(doc, curveGroup, metricGeo, 'tg-ctx-ribbon-curve', 2.6);
      svg.appendChild(curveGroup);

      const metricColor = METRIC_VISUAL_MAP[metricGeo.metric].color;
      rightAxisGroup.appendChild(
        createSvgEl(
          doc,
          'text',
          'tg-ctx-ribbon-axis-label',
          { x: RIBBON_PLOT_X1 + 6, y: RIBBON_PLOT_Y0 - 6, 'text-anchor': 'start', fill: metricColor, 'font-size': 9.5, 'font-weight': 600 },
          metricGeo.unit
        )
      );
      rightAxisGroup.appendChild(
        createSvgEl(
          doc,
          'text',
          'tg-ctx-ribbon-axis-label',
          { x: RIBBON_PLOT_X1 + 6, y: RIBBON_PLOT_Y0 + 4, 'text-anchor': 'start', fill: metricColor, 'font-size': 10 },
          metricGeo.maxLabel
        )
      );
      rightAxisGroup.appendChild(
        createSvgEl(
          doc,
          'text',
          'tg-ctx-ribbon-axis-label',
          { x: RIBBON_PLOT_X1 + 6, y: roundCoord((RIBBON_PLOT_Y0 + RIBBON_PLOT_Y1) / 2 + 3), 'text-anchor': 'start', fill: 'var(--tg-v-muted, #64748b)', 'font-size': 9.5 },
          metricGeo.midLabel
        )
      );
      rightAxisGroup.appendChild(
        createSvgEl(
          doc,
          'text',
          'tg-ctx-ribbon-axis-label',
          { x: RIBBON_PLOT_X1 + 6, y: RIBBON_PLOT_Y1, 'text-anchor': 'start', fill: 'var(--tg-v-muted, #64748b)', 'font-size': 10 },
          '0'
        )
      );
    } else {
      rightAxisGroup.appendChild(
        createSvgEl(
          doc,
          'text',
          'tg-ctx-ribbon-axis-label',
          { x: RIBBON_PLOT_X1 + 6, y: RIBBON_PLOT_Y0 + 4, 'text-anchor': 'start', fill: 'var(--tg-v-muted, #64748b)', 'font-size': 10 },
          '--'
        )
      );
    }
    svg.appendChild(rightAxisGroup);
  }

  // 7. 垂直光标线层（selectedIndex 与悬停/键盘游标）
  svg.appendChild(cursorsGroup);
  syncSelectedCursor();
  syncHoverCursor();

  // 8. 顶部里程碑旗标带
  const msGroup = createSvgEl(doc, 'g', 'tg-ctx-ribbon-milestones');
  msGroup.appendChild(
    createSvgEl(doc, 'line', 'tg-ctx-ribbon-ms-baseline', {
      x1: RIBBON_PLOT_X0,
      y1: RIBBON_MS_BASE_Y,
      x2: RIBBON_PLOT_X1,
      y2: RIBBON_MS_BASE_Y,
      stroke: 'var(--tg-v-border-soft, #e2e8f0)',
      'stroke-width': 1
    })
  );

  for (const [ptIdx, list] of milestoneByPoint.entries()) {
    const baseX = pointX(ptIdx);
    for (let k = 0; k < list.length; k++) {
      const ms = list[k];
      const offset = (k - (list.length - 1) / 2) * 12;
      const mx = roundCoord(Math.min(RIBBON_PLOT_X1 - 6, Math.max(RIBBON_PLOT_X0 + 6, baseX + offset)));
      const meta = MILESTONE_VISUAL_MAP[ms.kind];
      const color = meta?.color || 'var(--tg-v-primary, #2563eb)';
      const sevClass = ms.severity === 'danger' ? 'tg-ctx-is-danger' : (ms.severity === 'warn' ? 'tg-ctx-is-warn' : 'tg-ctx-is-info');

      const markerGroup = createSvgEl(doc, 'g', `tg-ctx-ribbon-ms ${sevClass}`, {
        'data-kind': ms.kind,
        'data-index': ptIdx,
        role: 'button',
        tabindex: 0,
        'aria-label': ms.label
      });
      markerGroup.style.cursor = 'pointer';
      markerGroup.appendChild(createSvgEl(doc, 'title', '', undefined, ms.label));

      markerGroup.appendChild(
        createSvgEl(doc, 'line', 'tg-ctx-ribbon-ms-pole', {
          x1: mx,
          y1: RIBBON_MS_BAND_Y + 6,
          x2: baseX,
          y2: RIBBON_PLOT_Y1,
          stroke: color,
          'stroke-width': 1,
          'stroke-dasharray': '2 2',
          'stroke-opacity': 0.5
        })
      );
      markerGroup.appendChild(
        createSvgEl(doc, 'circle', 'tg-ctx-ribbon-ms-dot', {
          cx: mx,
          cy: RIBBON_MS_BAND_Y,
          r: 6,
          fill: color,
          stroke: 'var(--tg-v-card, #ffffff)',
          'stroke-width': 1.5
        })
      );
      markerGroup.appendChild(
        createSvgEl(
          doc,
          'text',
          'tg-ctx-ribbon-ms-code',
          {
            x: mx,
            y: RIBBON_MS_BAND_Y + 3,
            'text-anchor': 'middle',
            fill: 'var(--tg-v-card, #ffffff)',
            'font-size': 8,
            'font-weight': 700,
            'pointer-events': 'none'
          },
          meta?.code || '!'
        )
      );

      markerGroup.addEventListener('mouseenter', () => {
        setHoveredPoint(ptIdx);
      });
      markerGroup.addEventListener('click', (ev: Event) => {
        ev.stopPropagation();
        selectPoint(ptIdx);
      });
      markerGroup.addEventListener('keydown', (ev: Event) => {
        const ke = ev as KeyboardEvent;
        if (ke.key !== 'Enter' && ke.key !== ' ') return;
        ke.preventDefault();
        ke.stopPropagation();
        selectPoint(ptIdx);
      });
      msGroup.appendChild(markerGroup);
    }
  }
  svg.appendChild(msGroup);

  // 真实浏览器中在带状区域上连续移动/点击时按坐标反算列索引
  const resolveClientIndex = (ev: MouseEvent): number | null => {
    if (typeof svg.getBoundingClientRect !== 'function' || !Number.isFinite(ev.clientX)) {
      return null;
    }
    const rect = svg.getBoundingClientRect();
    if (!rect || rect.width <= 0) return null;
    const svgX = ((ev.clientX - rect.left) / rect.width) * RIBBON_VIEW_W;
    if (n <= 1) return 0;
    const ratio = (svgX - RIBBON_PLOT_X0) / RIBBON_PLOT_W;
    return Math.min(n - 1, Math.max(0, Math.round(ratio * (n - 1))));
  };

  svg.addEventListener('mousemove', (ev: Event) => {
    const idx = resolveClientIndex(ev as MouseEvent);
    if (idx !== null) setHoveredPoint(idx);
  });
  svg.addEventListener('mouseleave', () => {
    hoveredCategory = null;
    syncCategoryHighlight();
    opts.onHoverCategory?.(null);
    setHoveredPoint(null);
  });
  svg.addEventListener('click', (ev: Event) => {
    const idx = resolveClientIndex(ev as MouseEvent);
    if (idx !== null) selectPoint(idx);
  });

  // 键盘步进：支持 ArrowLeft / ArrowRight / Home / End 与 Enter/Space 选中
  const handleKeyDown = (ev: KeyboardEvent) => {
    if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (ev.key === 'ArrowLeft') {
      ev.preventDefault();
      const next = activeCursorIdx === null ? 0 : Math.max(0, activeCursorIdx - 1);
      setHoveredPoint(next);
    } else if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      const next = activeCursorIdx === null ? 0 : Math.min(n - 1, activeCursorIdx + 1);
      setHoveredPoint(next);
    } else if (ev.key === 'Home') {
      ev.preventDefault();
      setHoveredPoint(0);
    } else if (ev.key === 'End') {
      ev.preventDefault();
      setHoveredPoint(n - 1);
    } else if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      const target = activeCursorIdx ?? selectedIdx ?? 0;
      selectPoint(target);
    }
  };

  wrap.addEventListener('keydown', (ev: Event) => {
    handleKeyDown(ev as KeyboardEvent);
  });
  svg.addEventListener('keydown', (ev: Event) => {
    ev.stopPropagation();
    handleKeyDown(ev as KeyboardEvent);
  });

  updateReadout(activeCursorIdx, hoveredCategory);
  wrap.appendChild(svg);
  wrap.appendChild(readoutEl);

  return wrap;
}

/* ============================================================================
 * 6. 导出契约 4：执行时间带（Timing Strip）
 * ============================================================================ */

interface NormalizedTimingBand {
  index: number;
  kind: SessionTimingSpan['kind'];
  durationMs: number;
  leftPct: number;
  widthPct: number;
  stepIndex: number | null;
  tipText: string;
}

function findTimingBandAt(bands: readonly NormalizedTimingBand[], pct: number): number {
  let lo = 0;
  let hi = bands.length - 1;
  let hit = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (bands[mid].leftPct <= pct) {
      hit = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return hit;
}

function buildTimingGradient(bands: readonly NormalizedTimingBand[]): string {
  const runs: Array<{ color: string; start: number; end: number }> = [];
  for (const b of bands) {
    const color = TIMING_KIND_META[b.kind].color;
    const start = b.leftPct;
    const end = b.leftPct + b.widthPct;
    const prev = runs.length > 0 ? runs[runs.length - 1] : null;
    if (prev && prev.color === color) {
      prev.end = end;
    } else {
      runs.push({ color, start, end });
    }
  }
  return (
    'linear-gradient(to right, ' +
    runs.map((r) => `${r.color} ${r.start.toFixed(4)}% ${r.end.toFixed(4)}%`).join(', ') +
    ')'
  );
}

/**
 * 渲染模型思考/生成（indigo）、工具执行（cyan）、人工/空闲等待（muted）三色执行时间带
 */
export function renderTimingStrip(doc: Document, opts: TimingStripOptions): HTMLElement {
  const root = createHtmlEl(doc, 'div', 'tg-ctx-timing-strip');
  const rawSpans = Array.isArray(opts?.spans) ? opts.spans : [];

  const validSpans: Array<{ kind: SessionTimingSpan['kind']; dur: number; stepIndex: number | null; label?: string }> = [];
  let modelMs = 0;
  let toolMs = 0;
  let idleFromSpansMs = 0;

  for (const s of rawSpans) {
    if (!s || !Object.hasOwn(TIMING_KIND_META, s.kind)) continue;
    const rawDur = toSafeNum(s.durationMs, -1);
    const spanDiff = toSafeNum(s.endMs, 0) - toSafeNum(s.startMs, 0);
    const dur = rawDur > 0 ? rawDur : (spanDiff > 0 ? spanDiff : 0);
    if (dur <= 0) continue;

    const stepIndex = typeof s.stepIndex === 'number' && Number.isInteger(s.stepIndex) && s.stepIndex >= 0 ? s.stepIndex : null;
    validSpans.push({ kind: s.kind, dur, stepIndex, label: s.label });
    if (s.kind === 'model') modelMs += dur;
    else if (s.kind === 'tool') toolMs += dur;
    else idleFromSpansMs += dur;
  }

  const spansTotalMs = modelMs + toolMs + idleFromSpansMs;
  if (validSpans.length === 0 || spansTotalMs <= 0) {
    root.appendChild(createHtmlEl(doc, 'div', 'tg-ctx-inline-empty', '暂无执行时间带明细'));
    return root;
  }

  const tipBar = createHtmlEl(doc, 'div', 'tg-ctx-timing-tip', '悬停时间段查看耗时详情');
  const track = createHtmlEl(doc, 'div', 'tg-ctx-timing-track');
  track.setAttribute('role', 'img');
  track.setAttribute('aria-label', '执行时间分布条');
  track.style.position = 'relative';

  let cursor = 0;
  const bands: NormalizedTimingBand[] = validSpans.map((s, idx) => {
    const leftPct = (cursor / spansTotalMs) * 100;
    const widthPct = (s.dur / spansTotalMs) * 100;
    cursor += s.dur;
    const meta = TIMING_KIND_META[s.kind];
    const stepSuffix = s.stepIndex !== null ? ` · 步骤 #${s.stepIndex}` : '';
    const labelSuffix = s.label ? ` (${s.label})` : '';
    return {
      index: idx,
      kind: s.kind,
      durationMs: s.dur,
      leftPct,
      widthPct,
      stepIndex: s.stepIndex,
      tipText: `${meta.label}${labelSuffix}: ${formatDuration(s.dur)}${stepSuffix}`
    };
  });

  const isDense = bands.length > TIMING_DOM_MAX;
  root.setAttribute('data-dense', String(isDense));

  if (isDense) {
    // 长会话超过 600 段时降级为单元素 CSS linear-gradient 渲染，避免 DOM 过载
    const gradEl = createHtmlEl(doc, 'div', 'tg-ctx-timing-gradient');
    gradEl.style.width = '100%';
    gradEl.style.height = '100%';
    gradEl.style.background = buildTimingGradient(bands);
    gradEl.setAttribute('data-span-count', String(bands.length));
    track.appendChild(gradEl);

    const resolveBandByClientX = (ev: MouseEvent): NormalizedTimingBand | null => {
      if (typeof track.getBoundingClientRect !== 'function' || !Number.isFinite(ev.clientX)) return null;
      const rect = track.getBoundingClientRect();
      if (!rect || rect.width <= 0) return null;
      const pct = Math.min(100, Math.max(0, ((ev.clientX - rect.left) / rect.width) * 100));
      return bands[findTimingBandAt(bands, pct)] || null;
    };

    track.addEventListener('mousemove', (ev: Event) => {
      const band = resolveBandByClientX(ev as MouseEvent);
      track.style.cursor = band && band.stepIndex !== null && typeof opts.onSelectStep === 'function' ? 'pointer' : '';
      if (band) tipBar.textContent = band.tipText;
    });
    track.addEventListener('mouseleave', () => {
      track.style.cursor = '';
      tipBar.textContent = '悬停时间段查看耗时详情';
    });
    track.addEventListener('click', (ev: Event) => {
      const band = resolveBandByClientX(ev as MouseEvent);
      if (band && band.stepIndex !== null) {
        opts.onSelectStep?.(band.stepIndex);
      }
    });
  } else {
    for (const band of bands) {
      const meta = TIMING_KIND_META[band.kind];
      const clickable = band.stepIndex !== null && typeof opts.onSelectStep === 'function';
      const segCls = [
        'tg-ctx-timing-seg',
        `tg-ctx-timing-seg-${band.kind}`,
        `tg-ctx-tone-${meta.tone}`,
        band.stepIndex !== null ? 'tg-ctx-is-clickable' : ''
      ].filter(Boolean).join(' ');

      const segEl = createHtmlEl(doc, 'div', segCls);
      segEl.style.position = 'absolute';
      segEl.style.top = '0';
      segEl.style.height = '100%';
      segEl.style.left = `${band.leftPct.toFixed(4)}%`;
      segEl.style.width = `${band.widthPct.toFixed(4)}%`;
      segEl.style.backgroundColor = meta.color;
      segEl.setAttribute('data-kind', band.kind);
      segEl.setAttribute('title', band.tipText);

      if (band.stepIndex !== null) {
        const targetStepIdx = band.stepIndex;
        segEl.setAttribute('data-step-index', String(targetStepIdx));
        segEl.setAttribute('role', 'button');
        segEl.setAttribute('tabindex', '0');
        segEl.setAttribute('aria-label', band.tipText);
        if (clickable) segEl.style.cursor = 'pointer';
        segEl.addEventListener('click', () => {
          opts.onSelectStep?.(targetStepIdx);
        });
        segEl.addEventListener('keydown', (ev: Event) => {
          const ke = ev as KeyboardEvent;
          if (ke.key !== 'Enter' && ke.key !== ' ') return;
          ke.preventDefault();
          opts.onSelectStep?.(targetStepIdx);
        });
      }

      segEl.addEventListener('mouseenter', () => {
        segEl.classList.add('tg-ctx-is-active');
        tipBar.textContent = band.tipText;
      });
      segEl.addEventListener('mouseleave', () => {
        segEl.classList.remove('tg-ctx-is-active');
        tipBar.textContent = '悬停时间段查看耗时详情';
      });
      track.appendChild(segEl);
    }
  }

  root.appendChild(tipBar);
  root.appendChild(track);

  // 时间刻度轴
  const axisEl = createHtmlEl(doc, 'div', 'tg-ctx-timing-axis');
  for (const frac of [0, 0.25, 0.5, 0.75, 1]) {
    const tickMs = spansTotalMs * frac;
    const tick = createHtmlEl(
      doc,
      'span',
      'tg-ctx-timing-tick',
      frac === 0 ? '0' : formatDuration(tickMs)
    );
    tick.style.left = `${frac * 100}%`;
    axisEl.appendChild(tick);
  }
  root.appendChild(axisEl);

  // 下方图例与活跃/等待占比摘要
  const resolvedActiveMs =
    typeof opts.activeDurationMs === 'number' && Number.isFinite(opts.activeDurationMs) && opts.activeDurationMs >= 0
      ? opts.activeDurationMs
      : modelMs + toolMs;
  const resolvedIdleMs =
    typeof opts.idleWaitMs === 'number' && Number.isFinite(opts.idleWaitMs) && opts.idleWaitMs >= 0
      ? opts.idleWaitMs
      : idleFromSpansMs;
  const ratioDenom = resolvedActiveMs + resolvedIdleMs;
  const activePct = ratioDenom > 0 ? Math.round((resolvedActiveMs / ratioDenom) * 100) : (toSafeNum(opts.totalDurationMs, 0) > 0 ? 100 : 0);
  const idlePct = ratioDenom > 0 ? Math.max(0, 100 - activePct) : 0;

  const summaryEl = createHtmlEl(doc, 'div', 'tg-ctx-timing-summary');
  const legendEl = createHtmlEl(doc, 'div', 'tg-ctx-timing-legend');

  const legendItems: Array<{ kind: SessionTimingSpan['kind']; ms: number }> = [
    { kind: 'model', ms: modelMs },
    { kind: 'tool', ms: toolMs },
    { kind: 'idle', ms: resolvedIdleMs }
  ];
  for (const item of legendItems) {
    const meta = TIMING_KIND_META[item.kind];
    const el = createHtmlEl(doc, 'span', `tg-ctx-timing-legend-item tg-ctx-tone-${meta.tone}`);
    const dot = createHtmlEl(doc, 'span', 'tg-ctx-timing-legend-dot');
    dot.style.backgroundColor = meta.color;
    el.appendChild(dot);
    el.appendChild(doc.createTextNode(`${meta.label} ${formatDuration(item.ms)}`));
    legendEl.appendChild(el);
  }

  const ratioEl = createHtmlEl(
    doc,
    'span',
    'tg-ctx-timing-ratio',
    `活跃 ${formatDuration(resolvedActiveMs)} (${activePct}%) · 等待 ${formatDuration(resolvedIdleMs)} (${idlePct}%)`
  );

  summaryEl.appendChild(legendEl);
  summaryEl.appendChild(ratioEl);
  root.appendChild(summaryEl);

  return root;
}
