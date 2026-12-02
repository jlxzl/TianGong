/**
 * 天工（TianGong）上下文分类矩形树图（Squarified Treemap）纯 DOM 组件
 * - 零第三方运行时依赖，仅使用标准 DOM API（createElement / createTextNode / textContent）
 * - 严格遵守安全与编码门禁：零动态 HTML 注入、零 emoji、UTF-8 无 BOM
 * - 所有 CSS 类名统一以 `tg-ctx-` 开头
 */

import type {
  ContextBrowserStepSummary,
  ContextCategoryKey,
  ContextCategoryMeta,
  ContextCategoryTone
} from './insights-types';

export interface TreemapRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TreemapBlockItem {
  key: string;
  label: string;
  tokens: number;
  count: number;
  stepIndex: number | null;
  category: ContextCategoryKey;
}

export interface TreemapCategoryItem {
  category: ContextCategoryKey;
  label: string;
  tone: ContextCategoryTone;
  tokens: number;
  blocks: TreemapBlockItem[];
}

export interface ContextTreemapOptions {
  width?: number;
  height?: number;
  steps: ContextBrowserStepSummary[];
  prefixLocalTokens?: number;
  prefixHostTokens?: number;
  activeCategory?: ContextCategoryKey | null;
  onPickCategory?: (cat: ContextCategoryKey) => void;
  onPickStep?: (stepIndex: number, cat: ContextCategoryKey) => void;
}

const DEFAULT_WIDTH = 640;
const DEFAULT_HEIGHT = 260;

// 每类最多保留前 24 个大块 + 1 个聚合尾块（超过 25 块时才合并尾部至少 2 步，避免产生“其余 1 步”）
const TOP_BLOCKS_PER_CATEGORY = 24;
const MAX_BLOCKS_PER_CATEGORY = TOP_BLOCKS_PER_CATEGORY + 1;

// 矩形内文字可视门槛（参考布局坐标空间像素尺寸）
const HEAD_MIN_W = 56;
const HEAD_MIN_H = 38;
const CAT_HEAD_HEIGHT = 18;
const LABEL_MIN_W = 42;
const LABEL_MIN_H = 22;
const NUM_MIN_H = 36;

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

const CATEGORY_ORDER_INDEX: Record<ContextCategoryKey, number> = {
  prefixLocal: 0,
  prefixHost: 1,
  user: 2,
  system: 3,
  skills: 4,
  thinking: 5,
  answer: 6,
  tools: 7,
  media: 8,
  free: 9
};

/* ============================================================================
 * 1. 纯格式化与辅助工具
 * ============================================================================ */

function toPositiveFinite(raw: unknown): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function formatTokens(raw: unknown): string {
  const n = Math.round(Number(raw) || 0);
  if (!Number.isFinite(n)) return '--';
  const abs = Math.abs(n);
  const sign = n < 0 ? '-' : '';
  if (abs < 1000) return `${n}`;
  if (abs < 100_000) return `${sign}${(abs / 1000).toFixed(1)}k`;
  if (abs < 1_000_000) return `${sign}${Math.round(abs / 1000)}k`;
  if (abs < 1_000_000_000_000) return `${sign}${(abs / 1_000_000).toFixed(2)}M`;
  return `${sign}${abs.toExponential(2)}`;
}

function formatSharePct(tokens: number, totalTokens: number): string {
  if (!Number.isFinite(totalTokens) || totalTokens <= 0 || tokens <= 0) return '0%';
  const pct = (tokens / totalTokens) * 100;
  if (pct < 0.1) return '<0.1%';
  return `${pct.toFixed(1)}%`;
}

function formatPctCoord(ratio: number): string {
  const clamped = Math.max(0, Math.min(100, ratio * 100));
  return `${Number(clamped.toFixed(4))}%`;
}

function truncateText(text: string, maxLen: number): string {
  const s = text.replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(1, maxLen - 1))}...`;
}

function resolveCategoryMeta(rawCategory: unknown): ContextCategoryMeta {
  if (typeof rawCategory === 'string' && Object.prototype.hasOwnProperty.call(CATEGORY_META_MAP, rawCategory)) {
    return CATEGORY_META_MAP[rawCategory as ContextCategoryKey];
  }
  return CATEGORY_META_MAP.system;
}

function buildStepBlockLabel(step: ContextBrowserStepSummary, stepIndex: number | null): string {
  const idxPrefix = stepIndex !== null ? `#${stepIndex}` : '';
  const toolNames = Array.isArray(step.toolNames) ? step.toolNames.filter(Boolean) : [];
  if (toolNames.length > 0) {
    const toolText = toolNames.length > 2
      ? `${toolNames.slice(0, 2).join(', ')} 等${toolNames.length}项`
      : toolNames.join(', ');
    return idxPrefix ? `${idxPrefix} ${truncateText(toolText, 30)}` : truncateText(toolText, 32);
  }
  if (typeof step.toolName === 'string' && step.toolName.trim()) {
    return idxPrefix ? `${idxPrefix} ${truncateText(step.toolName, 30)}` : truncateText(step.toolName, 32);
  }
  const preview = typeof step.preview === 'string' ? step.preview.trim() : '';
  const title = typeof step.title === 'string' ? step.title.trim() : '';
  const bodyText = preview && preview !== title ? preview : title;
  if (bodyText) {
    return idxPrefix ? `${idxPrefix} ${truncateText(bodyText, 28)}` : truncateText(bodyText, 30);
  }
  return idxPrefix || '步骤';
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

function clearElement(el: HTMLElement): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

/* ============================================================================
 * 2. Squarified Treemap 矩形剖分算法
 * ============================================================================ */

interface LayoutEntry<T> {
  item: T;
  weight: number;
  normArea: number;
}

function worstAspectRatio(areas: readonly number[], side: number): number {
  if (areas.length === 0 || !Number.isFinite(side) || side <= 0) {
    return Infinity;
  }
  let sum = 0;
  for (let i = 0; i < areas.length; i++) {
    sum += areas[i];
  }
  if (!Number.isFinite(sum) || sum <= 0) {
    return Infinity;
  }
  const thick = sum / side;
  if (!Number.isFinite(thick) || thick <= 0) {
    return Infinity;
  }
  let worst = 0;
  for (let i = 0; i < areas.length; i++) {
    const area = areas[i];
    if (!Number.isFinite(area) || area <= 0) return Infinity;
    const len = area / thick;
    const ratio = len >= thick ? len / thick : thick / len;
    if (ratio > worst) worst = ratio;
  }
  return worst;
}

/**
 * 标准 Squarified Treemap 矩形剖分算法：
 * - 过滤非正数/非有限值后按 tokens 降序排列；
 * - 使用最大 token 归一化权重与最大容器边归一化尺度，彻底避免极大/极小有限数溢出或下溢；
 * - 使用精确剩余比例与尾项闭合，保证输出坐标非负、面积比例精确、零越界且总和填满容器；
 * - 空数组或无效容器返回 []。
 */
export function squarifyLayout<T extends { tokens: number }>(
  items: readonly T[],
  rect: TreemapRect
): Array<{ item: T; rect: TreemapRect }> {
  if (!Array.isArray(items) || items.length === 0 || !rect) return [];
  const originX = Number(rect.x);
  const originY = Number(rect.y);
  const boxW = Number(rect.w);
  const boxH = Number(rect.h);
  if (
    !Number.isFinite(originX) ||
    !Number.isFinite(originY) ||
    !Number.isFinite(boxW) ||
    !Number.isFinite(boxH) ||
    originX < 0 ||
    originY < 0 ||
    boxW <= 0 ||
    boxH <= 0
  ) {
    return [];
  }

  const validItems: T[] = [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it && Number.isFinite(it.tokens) && it.tokens > 0) {
      validItems.push(it);
    }
  }
  if (validItems.length === 0) return [];

  validItems.sort((a, b) => (b.tokens > a.tokens ? 1 : (b.tokens < a.tokens ? -1 : 0)));

  const maxToken = validItems[0].tokens;
  const maxDim = Math.max(boxW, boxH);
  if (!Number.isFinite(maxToken) || maxToken <= 0 || !Number.isFinite(maxDim) || maxDim <= 0) {
    return [];
  }

  let totalWeight = 0;
  const weights = new Array<number>(validItems.length);
  for (let i = 0; i < validItems.length; i++) {
    const weight = validItems[i].tokens / maxToken;
    weights[i] = weight;
    totalWeight += weight;
  }
  if (!Number.isFinite(totalWeight) || totalWeight <= 0) return [];

  const normBoxArea = (boxW / maxDim) * (boxH / maxDim);
  if (!Number.isFinite(normBoxArea) || normBoxArea <= 0) return [];
  const normScale = normBoxArea / totalWeight;
  const entries: LayoutEntry<T>[] = validItems.map((item, idx) => ({
    item,
    weight: weights[idx],
    normArea: weights[idx] * normScale
  }));

  // 后缀权重和用于无减法漂移及防溢出地计算当前行占剩余空间的比例
  const suffixWeights = new Array<number>(entries.length + 1);
  suffixWeights[entries.length] = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    suffixWeights[i] = suffixWeights[i + 1] + entries[i].weight;
  }

  const endX = originX + boxW;
  const endY = originY + boxH;
  let rem: TreemapRect = { x: originX, y: originY, w: boxW, h: boxH };
  let row: LayoutEntry<T>[] = [];
  let rowAreas: number[] = [];
  const out: Array<{ item: T; rect: TreemapRect }> = [];

  const flushRow = (nextStartIdx: number): void => {
    if (row.length === 0) return;

    let rowWeight = 0;
    for (let i = 0; i < row.length; i++) {
      rowWeight += row[i].weight;
    }
    const restWeight = nextStartIdx < entries.length ? suffixWeights[nextStartIdx] : 0;
    const isLastRow = restWeight <= 0 || nextStartIdx >= entries.length;
    const denom = rowWeight + restWeight;
    const fraction = isLastRow ? 1 : (denom > 0 ? Math.min(1, Math.max(0, rowWeight / denom)) : 1);

    if (rem.w <= 0 || rem.h <= 0) {
      for (let i = 0; i < row.length; i++) {
        out.push({
          item: row[i].item,
          rect: { x: rem.x, y: rem.y, w: 0, h: 0 }
        });
      }
      row = [];
      rowAreas = [];
      return;
    }

    if (rem.w >= rem.h) {
      const availW = Math.max(0, endX - rem.x);
      const thick = isLastRow ? availW : Math.min(availW, Math.max(0, rem.w * fraction));
      let cursorY = rem.y;
      for (let i = 0; i < row.length; i++) {
        const isLastItem = i === row.length - 1;
        const availH = Math.max(0, endY - cursorY);
        const rawLen = rowWeight > 0 ? rem.h * (row[i].weight / rowWeight) : 0;
        const len = isLastItem ? availH : Math.min(availH, Math.max(0, rawLen));
        out.push({
          item: row[i].item,
          rect: { x: rem.x, y: cursorY, w: thick, h: len }
        });
        cursorY += len;
      }
      const nextX = isLastRow ? endX : Math.min(endX, rem.x + thick);
      rem = {
        x: nextX,
        y: rem.y,
        w: Math.max(0, endX - nextX),
        h: rem.h
      };
    } else {
      const availH = Math.max(0, endY - rem.y);
      const thick = isLastRow ? availH : Math.min(availH, Math.max(0, rem.h * fraction));
      let cursorX = rem.x;
      for (let i = 0; i < row.length; i++) {
        const isLastItem = i === row.length - 1;
        const availW = Math.max(0, endX - cursorX);
        const rawLen = rowWeight > 0 ? rem.w * (row[i].weight / rowWeight) : 0;
        const len = isLastItem ? availW : Math.min(availW, Math.max(0, rawLen));
        out.push({
          item: row[i].item,
          rect: { x: cursorX, y: rem.y, w: len, h: thick }
        });
        cursorX += len;
      }
      const nextY = isLastRow ? endY : Math.min(endY, rem.y + thick);
      rem = {
        x: rem.x,
        y: nextY,
        w: rem.w,
        h: Math.max(0, endY - nextY)
      };
    }

    row = [];
    rowAreas = [];
  };

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (row.length > 0) {
      const normSide = Math.min(rem.w, rem.h) / maxDim;
      if (normSide <= 0) {
        flushRow(i);
      } else {
        const without = worstAspectRatio(rowAreas, normSide);
        const withNext = worstAspectRatio([...rowAreas, entry.normArea], normSide);
        if (withNext > without) {
          flushRow(i);
        }
      }
    }
    row.push(entry);
    rowAreas.push(entry.normArea);
  }
  flushRow(entries.length);

  return out;
}

/* ============================================================================
 * 3. Treemap 分类与细粒度子块数据聚合
 * ============================================================================ */

/**
 * 将步骤列表与可选静态前缀聚合为分类与子块树图数据：
 * - 同一分类超过 25 个子块时保留前 24 个最大块，并将剩余合并为“其余 N 步”尾块；
 * - 尾块与静态前缀块的 stepIndex 均为 null（点击时回退触发类别下钻）。
 */
export function buildTreemapData(
  opts: Pick<ContextTreemapOptions, 'steps' | 'prefixLocalTokens' | 'prefixHostTokens'>
): TreemapCategoryItem[] {
  const safeOpts = opts || { steps: [] };
  const byCategory = new Map<ContextCategoryKey, TreemapBlockItem[]>();
  const keyCounters = new Map<string, number>();

  const pushBlock = (cat: ContextCategoryKey, block: TreemapBlockItem) => {
    let list = byCategory.get(cat);
    if (!list) {
      list = [];
      byCategory.set(cat, list);
    }
    list.push(block);
  };

  const prefixLocal = toPositiveFinite(safeOpts.prefixLocalTokens);
  if (prefixLocal > 0) {
    pushBlock('prefixLocal', {
      key: 'prefixLocal:static',
      label: CATEGORY_META_MAP.prefixLocal.label,
      tokens: prefixLocal,
      count: 1,
      stepIndex: null,
      category: 'prefixLocal'
    });
  }

  const prefixHost = toPositiveFinite(safeOpts.prefixHostTokens);
  if (prefixHost > 0) {
    pushBlock('prefixHost', {
      key: 'prefixHost:static',
      label: CATEGORY_META_MAP.prefixHost.label,
      tokens: prefixHost,
      count: 1,
      stepIndex: null,
      category: 'prefixHost'
    });
  }

  const steps = Array.isArray(safeOpts.steps) ? safeOpts.steps : [];
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (!st) continue;
    const tokens = toPositiveFinite(st.estimatedTokens);
    if (tokens <= 0) continue;

    const meta = resolveCategoryMeta(st.category);
    const stepIndex = typeof st.stepIndex === 'number' && Number.isFinite(st.stepIndex)
      ? st.stepIndex
      : null;
    const baseKey = stepIndex !== null
      ? `step:${meta.key}:${stepIndex}`
      : `step:${meta.key}:row-${i}`;
    const seen = keyCounters.get(baseKey) || 0;
    keyCounters.set(baseKey, seen + 1);
    const uniqueKey = seen === 0 ? baseKey : `${baseKey}:${seen}`;

    pushBlock(meta.key, {
      key: uniqueKey,
      label: buildStepBlockLabel(st, stepIndex),
      tokens,
      count: 1,
      stepIndex,
      category: meta.key
    });
  }

  const result: TreemapCategoryItem[] = [];
  for (const [cat, rawBlocks] of byCategory.entries()) {
    if (rawBlocks.length === 0) continue;
    const sorted = [...rawBlocks].sort((a, b) => (b.tokens > a.tokens ? 1 : (b.tokens < a.tokens ? -1 : 0)));

    let folded = sorted;
    if (sorted.length > MAX_BLOCKS_PER_CATEGORY) {
      const top = sorted.slice(0, TOP_BLOCKS_PER_CATEGORY);
      const rest = sorted.slice(TOP_BLOCKS_PER_CATEGORY);
      let restTokens = 0;
      let restCount = 0;
      for (let i = 0; i < rest.length; i++) {
        restTokens += rest[i].tokens;
        restCount += rest[i].count;
      }
      if (!Number.isFinite(restTokens)) restTokens = Number.MAX_VALUE;
      folded = [
        ...top,
        {
          key: `others:${cat}`,
          label: `其余 ${restCount} 步`,
          tokens: restTokens,
          count: restCount,
          stepIndex: null,
          category: cat
        }
      ];
    }

    let totalCatTokens = 0;
    for (let i = 0; i < folded.length; i++) {
      totalCatTokens += folded[i].tokens;
    }
    if (!Number.isFinite(totalCatTokens)) totalCatTokens = Number.MAX_VALUE;
    if (totalCatTokens <= 0) continue;

    const meta = resolveCategoryMeta(cat);
    result.push({
      category: cat,
      label: meta.label,
      tone: meta.tone,
      tokens: totalCatTokens,
      blocks: folded
    });
  }

  result.sort((a, b) => {
    if (b.tokens !== a.tokens) return b.tokens > a.tokens ? 1 : -1;
    return CATEGORY_ORDER_INDEX[a.category] - CATEGORY_ORDER_INDEX[b.category];
  });

  return result;
}

/* ============================================================================
 * 4. 纯 DOM 交互式矩形树图渲染
 * ============================================================================ */

function attachActivateHandlers(
  el: HTMLElement,
  onActivate: () => void
): void {
  el.addEventListener('click', () => {
    onActivate();
  });
  el.addEventListener('keydown', (ev: KeyboardEvent) => {
    if (ev.repeat || ev.ctrlKey || ev.metaKey || ev.altKey) return;
    if (ev.key === 'Enter' || ev.key === ' ') {
      ev.preventDefault();
      onActivate();
    }
  });
  // 阻止 Chromium 在空格键松开时再次合成触发 click
  el.addEventListener('keyup', (ev: KeyboardEvent) => {
    if (ev.key === ' ') {
      ev.preventDefault();
    }
  });
}

/**
 * 纯 DOM 渲染交互式上下文矩形树图：
 * - `.tg-ctx-treemap` 容器搭配顶部信息提示条 `.tg-ctx-treemap-tip` 与百分比定位舞台 `.tg-ctx-treemap-stage`；
 * - 分类容器附带色系类 `tg-ctx-tone-<tone>`，点击标题栏触发 `onPickCategory`；
 * - 步骤子块支持悬停/聚焦联动提示条，点击或按 Enter/Space 触发 `onPickStep`（无 stepIndex 时回退 `onPickCategory`）；
 * - 空数据时渲染 `.tg-ctx-inline-empty`。
 */
export function renderContextTreemap(doc: Document, opts: ContextTreemapOptions): HTMLElement {
  const safeOpts = opts || { steps: [] };
  const categories = buildTreemapData({
    steps: safeOpts.steps,
    prefixLocalTokens: safeOpts.prefixLocalTokens,
    prefixHostTokens: safeOpts.prefixHostTokens
  });

  if (categories.length === 0) {
    const emptyEl = createEl(doc, 'div', 'tg-ctx-inline-empty', '暂无可分布展示的上下文步骤数据');
    emptyEl.setAttribute('role', 'status');
    return emptyEl;
  }

  let totalTokens = 0;
  let maxCatToken = 0;
  for (let i = 0; i < categories.length; i++) {
    if (categories[i].tokens > maxCatToken) maxCatToken = categories[i].tokens;
    totalTokens += categories[i].tokens;
  }
  const hasFiniteTotal = Number.isFinite(totalTokens) && totalTokens > 0;
  let normTotalWeight = 0;
  if (!hasFiniteTotal && maxCatToken > 0) {
    for (let i = 0; i < categories.length; i++) {
      normTotalWeight += categories[i].tokens / maxCatToken;
    }
  }
  const displayTotalTokens = hasFiniteTotal ? totalTokens : Number.MAX_VALUE;
  const formatSafeSharePct = (tokens: number): string => {
    if (!Number.isFinite(tokens) || tokens <= 0) return '0%';
    if (hasFiniteTotal) return formatSharePct(tokens, totalTokens);
    if (maxCatToken > 0 && normTotalWeight > 0) {
      return formatSharePct(tokens / maxCatToken, normTotalWeight);
    }
    return '0%';
  };

  const canvasW = typeof safeOpts.width === 'number' && Number.isFinite(safeOpts.width) && safeOpts.width > 0
    ? safeOpts.width
    : DEFAULT_WIDTH;
  const canvasH = typeof safeOpts.height === 'number' && Number.isFinite(safeOpts.height) && safeOpts.height > 0
    ? safeOpts.height
    : DEFAULT_HEIGHT;

  const root = createEl(doc, 'div', 'tg-ctx-treemap');
  root.style.display = 'flex';
  root.style.flexDirection = 'column';
  root.style.gap = '8px';
  root.style.width = '100%';
  root.style.minWidth = '0';

  // 顶部提示条（悬停或聚焦任意分类/子块时展示详细占比，闲置时展示总览指引）
  const tipBar = createEl(doc, 'div', 'tg-ctx-treemap-tip');
  tipBar.setAttribute('role', 'status');
  tipBar.setAttribute('aria-live', 'polite');
  tipBar.style.display = 'flex';
  tipBar.style.flexWrap = 'wrap';
  tipBar.style.alignItems = 'center';
  tipBar.style.gap = '6px';
  tipBar.style.minHeight = '28px';
  tipBar.style.padding = '5px 9px';
  tipBar.style.borderRadius = '7px';
  tipBar.style.fontSize = '11.5px';

  const renderIdleTip = () => {
    clearElement(tipBar);
    tipBar.appendChild(
      createEl(
        doc,
        'span',
        'tg-ctx-treemap-tip-name',
        `共 ${categories.length} 个上下文分类 · 合计 ≈${formatTokens(displayTotalTokens)} tok（悬停或聚焦区块查看占比，点击或回车下钻）`
      )
    );
  };

  const renderActiveTip = (
    cat: TreemapCategoryItem,
    title: string,
    tokens: number,
    extraNote?: string
  ) => {
    clearElement(tipBar);
    const dot = createEl(doc, 'span', `tg-ctx-treemap-tip-badge tg-ctx-tone-${cat.tone}`);
    dot.style.display = 'inline-block';
    dot.style.width = '8px';
    dot.style.height = '8px';
    dot.style.borderRadius = '2px';
    dot.style.background = 'var(--tg-seg-color, currentColor)';
    tipBar.appendChild(dot);

    tipBar.appendChild(createEl(doc, 'span', 'tg-ctx-treemap-tip-cat', cat.label));
    if (title && title !== cat.label) {
      tipBar.appendChild(createEl(doc, 'span', 'tg-ctx-treemap-tip-name', title));
    }
    const sharePct = formatSafeSharePct(tokens);
    const figText = extraNote
      ? `≈${formatTokens(tokens)} tok · ${sharePct} · ${extraNote}`
      : `≈${formatTokens(tokens)} tok · ${sharePct}`;
    tipBar.appendChild(createEl(doc, 'span', 'tg-ctx-treemap-tip-fig', figText));
  };

  renderIdleTip();
  root.appendChild(tipBar);

  // 百分比定位 Treemap 舞台
  const stage = createEl(doc, 'div', 'tg-ctx-treemap-stage');
  stage.setAttribute('role', 'region');
  stage.setAttribute('aria-label', '上下文构成矩形树图');
  stage.style.position = 'relative';
  stage.style.width = '100%';
  stage.style.minHeight = `${Math.min(Math.round(canvasH), 180)}px`;
  stage.style.aspectRatio = `${canvasW} / ${canvasH}`;
  stage.style.overflow = 'hidden';

  const catEls = new Map<ContextCategoryKey, HTMLElement>();
  const blockEls = new Map<string, HTMLElement>();
  let hoveredBlockKey: string | null = null;
  let hoveredCategory: ContextCategoryKey | null = null;

  const syncHoverVisuals = () => {
    const hasHover = hoveredBlockKey !== null || hoveredCategory !== null;
    stage.classList.toggle('tg-ctx-treemap-stage-dim', hasHover);
    for (const [catKey, el] of catEls.entries()) {
      el.classList.toggle('tg-ctx-treemap-cat-hover', hoveredCategory === catKey);
    }
    for (const [bKey, el] of blockEls.entries()) {
      el.classList.toggle('tg-ctx-treemap-block-hover', hoveredBlockKey === bKey);
    }
  };

  const clearHover = () => {
    hoveredBlockKey = null;
    hoveredCategory = null;
    syncHoverVisuals();
    renderIdleTip();
  };

  stage.addEventListener('mouseleave', clearHover);

  const laidCats = squarifyLayout(categories, { x: 0, y: 0, w: canvasW, h: canvasH });

  for (let i = 0; i < laidCats.length; i++) {
    const lc = laidCats[i];
    const cat = lc.item;
    const isActiveCat = safeOpts.activeCategory === cat.category;

    const catClasses = ['tg-ctx-treemap-cat', `tg-ctx-tone-${cat.tone}`];
    if (isActiveCat) catClasses.push('tg-ctx-treemap-cat-active');

    const catFrame = createEl(doc, 'div', catClasses.join(' '));
    catFrame.setAttribute('data-category', cat.category);
    catFrame.style.position = 'absolute';
    catFrame.style.left = formatPctCoord(lc.rect.x / canvasW);
    catFrame.style.top = formatPctCoord(lc.rect.y / canvasH);
    catFrame.style.width = formatPctCoord(lc.rect.w / canvasW);
    catFrame.style.height = formatPctCoord(lc.rect.h / canvasH);
    catFrame.style.boxSizing = 'border-box';
    catFrame.style.display = 'flex';
    catFrame.style.flexDirection = 'column';
    catFrame.style.overflow = 'hidden';
    catFrame.style.borderRadius = '6px';
    catFrame.style.border = '1px solid color-mix(in srgb, var(--tg-seg-color, #64748b) 55%, transparent)';
    catFrame.style.background = 'color-mix(in srgb, var(--tg-seg-color, #64748b) 7%, transparent)';

    catEls.set(cat.category, catFrame);

    let totalItemsInCat = 0;
    for (let b = 0; b < cat.blocks.length; b++) {
      totalItemsInCat += cat.blocks[b].count;
    }

    const showHead = lc.rect.w >= HEAD_MIN_W && lc.rect.h >= HEAD_MIN_H;
    const catSharePct = formatSafeSharePct(cat.tokens);

    if (showHead) {
      const headBtn = createEl(doc, 'button', 'tg-ctx-treemap-cat-head');
      headBtn.type = 'button';
      headBtn.setAttribute('tabindex', '0');
      headBtn.setAttribute('data-category', cat.category);
      headBtn.setAttribute('title', `${cat.label} · ≈${formatTokens(cat.tokens)} tok (${catSharePct})`);
      headBtn.setAttribute(
        'aria-label',
        `${cat.label}，共 ${totalItemsInCat} 项，估算 ${formatTokens(cat.tokens)} tokens，占比 ${catSharePct}`
      );
      headBtn.style.flex = '0 0 auto';
      headBtn.style.display = 'flex';
      headBtn.style.alignItems = 'center';
      headBtn.style.justifyContent = 'space-between';
      headBtn.style.gap = '6px';
      headBtn.style.width = '100%';
      headBtn.style.height = `${CAT_HEAD_HEIGHT}px`;
      headBtn.style.padding = '0 6px';
      headBtn.style.border = '0';
      headBtn.style.cursor = 'pointer';
      headBtn.style.textAlign = 'left';
      headBtn.style.fontSize = '10.5px';
      headBtn.style.background = 'color-mix(in srgb, var(--tg-seg-color, #64748b) 16%, transparent)';

      headBtn.appendChild(createEl(doc, 'span', 'tg-ctx-treemap-cat-title', cat.label));
      headBtn.appendChild(createEl(doc, 'span', 'tg-ctx-treemap-cat-tokens', `≈${formatTokens(cat.tokens)}`));

      const onEnterCat = () => {
        hoveredBlockKey = null;
        hoveredCategory = cat.category;
        syncHoverVisuals();
        renderActiveTip(cat, cat.label, cat.tokens, `${totalItemsInCat} 项`);
      };
      headBtn.addEventListener('mouseenter', onEnterCat);
      headBtn.addEventListener('focus', onEnterCat);
      headBtn.addEventListener('mouseleave', clearHover);
      headBtn.addEventListener('blur', clearHover);

      attachActivateHandlers(headBtn, () => {
        safeOpts.onPickCategory?.(cat.category);
      });

      catFrame.appendChild(headBtn);
    }

    const catBody = createEl(doc, 'div', 'tg-ctx-treemap-cat-body');
    catBody.style.position = 'relative';
    catBody.style.flex = '1 1 auto';
    catBody.style.minHeight = '0';
    catBody.style.width = '100%';
    catBody.style.overflow = 'hidden';

    const bodyW = Math.max(1, lc.rect.w - 2);
    const bodyH = Math.max(1, lc.rect.h - (showHead ? CAT_HEAD_HEIGHT : 0) - 2);
    const laidBlocks = squarifyLayout(cat.blocks, { x: 0, y: 0, w: bodyW, h: bodyH });

    for (let j = 0; j < laidBlocks.length; j++) {
      const lb = laidBlocks[j];
      const block = lb.item;
      const isTail = block.stepIndex === null && block.count > 1;
      const blockClasses = ['tg-ctx-treemap-block'];
      if (isTail) blockClasses.push('tg-ctx-treemap-block-tail');

      const blockBtn = createEl(doc, 'button', blockClasses.join(' '));
      blockBtn.type = 'button';
      blockBtn.setAttribute('tabindex', '0');
      blockBtn.setAttribute('data-category', block.category);
      blockBtn.setAttribute('data-block-key', block.key);
      if (block.stepIndex !== null) {
        blockBtn.setAttribute('data-step-index', String(block.stepIndex));
      }

      const blockSharePct = formatSafeSharePct(block.tokens);
      const displayTitle = block.count > 1 && !block.label.includes(String(block.count))
        ? `${block.label} ×${block.count}`
        : block.label;

      blockBtn.setAttribute('title', `${cat.label} | ${displayTitle} | ≈${formatTokens(block.tokens)} tok (${blockSharePct})`);
      blockBtn.setAttribute(
        'aria-label',
        `${cat.label}，${displayTitle}，估算 ${formatTokens(block.tokens)} tokens，占比 ${blockSharePct}`
      );

      const catRatio = cat.tokens > 0 && Number.isFinite(block.tokens / cat.tokens)
        ? Math.min(1, Math.max(0, block.tokens / cat.tokens))
        : 0;
      const alpha = Math.round(14 + 30 * Math.sqrt(catRatio));
      blockBtn.style.position = 'absolute';
      blockBtn.style.left = formatPctCoord(lb.rect.x / bodyW);
      blockBtn.style.top = formatPctCoord(lb.rect.y / bodyH);
      blockBtn.style.width = formatPctCoord(lb.rect.w / bodyW);
      blockBtn.style.height = formatPctCoord(lb.rect.h / bodyH);
      blockBtn.style.boxSizing = 'border-box';
      blockBtn.style.display = 'flex';
      blockBtn.style.flexDirection = 'column';
      blockBtn.style.alignItems = 'flex-start';
      blockBtn.style.justifyContent = 'center';
      blockBtn.style.gap = '1px';
      blockBtn.style.padding = '2px 5px';
      blockBtn.style.borderRadius = '4px';
      blockBtn.style.border = '1px solid color-mix(in srgb, var(--tg-seg-color, #64748b) 42%, transparent)';
      blockBtn.style.background = `color-mix(in srgb, var(--tg-seg-color, #64748b) ${alpha}%, transparent)`;
      blockBtn.style.textAlign = 'left';
      blockBtn.style.overflow = 'hidden';
      blockBtn.style.cursor = 'pointer';
      blockBtn.style.fontSize = '11px';

      if (typeof blockBtn.style.setProperty === 'function') {
        blockBtn.style.setProperty('--tg-ctx-treemap-alpha', `${alpha}%`);
      }

      if (lb.rect.w >= LABEL_MIN_W && lb.rect.h >= LABEL_MIN_H) {
        const labelSpan = createEl(doc, 'span', 'tg-ctx-treemap-block-label', block.label);
        if (block.count > 1 && !block.label.includes('其余')) {
          labelSpan.appendChild(createEl(doc, 'span', 'tg-ctx-treemap-block-count', ` ×${block.count}`));
        }
        blockBtn.appendChild(labelSpan);
      }
      if (lb.rect.w >= LABEL_MIN_W && lb.rect.h >= NUM_MIN_H) {
        blockBtn.appendChild(createEl(doc, 'span', 'tg-ctx-treemap-block-num', `≈${formatTokens(block.tokens)}`));
      }

      blockEls.set(block.key, blockBtn);

      const onEnterBlock = () => {
        hoveredBlockKey = block.key;
        hoveredCategory = cat.category;
        syncHoverVisuals();
        renderActiveTip(
          cat,
          displayTitle,
          block.tokens,
          block.stepIndex !== null ? `步骤 #${block.stepIndex}` : (block.count > 1 ? `${block.count} 步合并` : undefined)
        );
      };
      blockBtn.addEventListener('mouseenter', onEnterBlock);
      blockBtn.addEventListener('focus', onEnterBlock);
      blockBtn.addEventListener('mouseleave', clearHover);
      blockBtn.addEventListener('blur', clearHover);

      attachActivateHandlers(blockBtn, () => {
        if (block.stepIndex !== null && typeof safeOpts.onPickStep === 'function') {
          safeOpts.onPickStep(block.stepIndex, block.category);
        } else {
          safeOpts.onPickCategory?.(block.category);
        }
      });

      catBody.appendChild(blockBtn);
    }

    catFrame.appendChild(catBody);
    stage.appendChild(catFrame);
  }

  root.appendChild(stage);
  return root;
}
