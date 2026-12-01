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
  FileActivityItem,
  InsightsEventType,
  InsightsHostCaller,
  InsightsSessionResponse,
  InsightsStepDetailResponse,
  LiveConversationSummary,
  PrefixSourceKind,
  PreviewDrawerRequest,
  SessionEventFlag,
  SessionTabBadgeState,
  SessionTabId,
  SessionTimelinePoint,
  TimelineGranularity,
  TimelineMode
} from './insights-types';

export interface SessionContextViewOptions {
  callHost: InsightsHostCaller;
  conversationId: string;
  workspaceRoot?: string;
  initialGranularity?: TimelineGranularity;
  initialMode?: TimelineMode;
  onOpenPreview?: (req: PreviewDrawerRequest) => void;
  onSwitchTab?: (tab: SessionTabId) => void;
  onBadgeUpdate?: (badge: Partial<SessionTabBadgeState>) => void;
}

export interface SessionContextViewHandle {
  refresh: (opts?: { forceRefresh?: boolean }) => Promise<void>;
  setConversation: (conversationId: string, workspaceRoot?: string) => void;
  notifyLiveUpdate?: (live: LiveConversationSummary | null) => void;
  unmount: () => void;
}

type EventFilterKey = 'all' | InsightsEventType;
type BrowserViewMode = 'category' | 'dna';
type AssistantFilterKey = 'all' | 'thinking' | 'tools' | 'answer';
type FileFilterKey = 'all' | 'read' | 'written' | 'searched' | 'images';
type CommandStatusFilterKey = 'all' | 'ok' | 'error';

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
  { key: 'model_switch', label: '模型切换' },
  { key: 'skill_load', label: '技能加载' },
  { key: 'subagent_spawn', label: '子代理' },
  { key: 'settings_change', label: '设置变更' },
  { key: 'prefix_change', label: '前缀变更' }
];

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
  | 'layers';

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
  const n = Math.round(toSafeNum(raw, 0));
  return n.toLocaleString('en-US');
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

  let requestSeq = 0;
  let conversationEpoch = 0;
  let isLoading = false;
  let isRefreshing = false;
  let lastError = '';
  let sessionData: InsightsSessionResponse | null = null;
  let liveSummary: LiveConversationSummary | null = null;
  let liveRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let lastLiveRefreshAt = 0;
  let highlightTimer: ReturnType<typeof setTimeout> | null = null;

  // 时间线交互状态
  let zoomFit = true;
  let zoomLevel = 1;
  let pinnedPointIndex: number | null = null;

  // 事件筛选状态
  let eventFilter: EventFilterKey = 'all';

  // 上下文浏览器交互状态
  let browserMode: BrowserViewMode = 'category';
  let assistantFilter: AssistantFilterKey = 'all';
  let browserSearchQuery = '';
  let browserVisibleLimit = 200;
  let collapsedCategories = new Set<ContextCategoryKey>(['system', 'thinking']);
  let expandedSteps = new Set<number>();
  let stepDetailsCache = new Map<string, InsightsStepDetailResponse>();
  let stepLoadingSet = new Set<number>();
  let stepFullLoadingSet = new Set<number>();
  let stepErrorMap = new Map<number, string>();
  let stepOutputRawMode = new Set<number>();
  let highlightedStepIndex: number | null = null;
  let stepRowElements = new Map<number, HTMLElement>();

  // 构成条折叠状态
  let prefixFilesExpanded = false;
  let nativeBreakdownExpanded = false;

  // 文件活动交互状态
  let fileFilter: FileFilterKey = 'all';
  let fileSearchQuery = '';

  // 命令执行交互状态
  let selectedProgram: string | null = null;
  let commandStatusFilter: CommandStatusFilterKey = 'all';
  let commandSearchQuery = '';

  // 根 DOM 槽位
  clearElement(container);
  const root = createEl(doc, 'div', 'tg-ctx-root');
  root.setAttribute('data-tiangong-view', 'session-context');
  container.appendChild(root);

  const headerSlot = createEl(doc, 'div');
  const bodySlot = createEl(doc, 'div');
  bodySlot.style.display = 'flex';
  bodySlot.style.flexDirection = 'column';
  bodySlot.style.gap = '14px';
  bodySlot.style.minWidth = '0';

  let contentMounted = false;
  const warnSlot = createEl(doc, 'div');
  const statsSlot = createEl(doc, 'div');
  const compositionSlot = createEl(doc, 'div');
  const timelineSlot = createEl(doc, 'div');
  const eventsSlot = createEl(doc, 'div');
  const browserSlot = createEl(doc, 'div');
  const filesSlot = createEl(doc, 'div');
  const commandsSlot = createEl(doc, 'div');

  root.appendChild(headerSlot);
  root.appendChild(bodySlot);

  function createSearchInput(
    slot: HTMLElement,
    placeholder: string,
    widthPx: number,
    value: string,
    onApply: (nextVal: string) => void
  ): HTMLInputElement {
    const input = createEl(doc, 'input', 'tg-ctx-input');
    input.setAttribute('type', 'search');
    input.type = 'search';
    input.setAttribute('placeholder', placeholder);
    input.placeholder = placeholder;
    input.value = value;
    input.style.width = `${widthPx}px`;
    let composing = false;
    const applyAndKeepFocus = () => {
      onApply(input.value);
      const nextInput = typeof slot.querySelector === 'function'
        ? (slot.querySelector('input[type="search"]') as HTMLInputElement | null)
        : null;
      if (nextInput && typeof nextInput.focus === 'function') {
        nextInput.focus();
        const len = nextInput.value.length;
        try {
          if (typeof nextInput.setSelectionRange === 'function') {
            nextInput.setSelectionRange(len, len);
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
    pinnedPointIndex = null;
    eventFilter = 'all';
    assistantFilter = 'all';
    browserSearchQuery = '';
    browserVisibleLimit = 200;
    collapsedCategories = new Set<ContextCategoryKey>(['system', 'thinking']);
    expandedSteps = new Set<number>();
    stepDetailsCache = new Map<string, InsightsStepDetailResponse>();
    stepLoadingSet = new Set<number>();
    stepFullLoadingSet = new Set<number>();
    stepErrorMap = new Map<number, string>();
    stepOutputRawMode = new Set<number>();
    highlightedStepIndex = null;
    stepRowElements = new Map<number, HTMLElement>();
    prefixFilesExpanded = false;
    nativeBreakdownExpanded = false;
    fileFilter = 'all';
    fileSearchQuery = '';
    selectedProgram = null;
    commandStatusFilter = 'all';
    commandSearchQuery = '';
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
    const header = createEl(doc, 'section', 'tg-ctx-header');

    const main = createEl(doc, 'div', 'tg-ctx-header-main');
    const titleRow = createEl(doc, 'div', 'tg-ctx-header-title-row');

    const isLiveRunning = Boolean(
      (liveSummary && liveSummary.conversationId === currentConversationId && liveSummary.isRunning) ||
      meta?.isRunning
    );

    if (isLiveRunning) {
      const dot = createEl(doc, 'span', 'tg-ctx-live-dot');
      dot.setAttribute('title', '会话运行中');
      titleRow.appendChild(dot);
    }

    const titleText =
      (liveSummary && liveSummary.conversationId === currentConversationId && liveSummary.title) ||
      meta?.title ||
      currentConversationId ||
      '未选择会话';
    titleRow.appendChild(createEl(doc, 'h2', 'tg-ctx-title', titleText));

    if (isLiveRunning) {
      titleRow.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-ok', '运行中'));
    } else if (meta?.status) {
      titleRow.appendChild(createEl(doc, 'span', 'tg-ctx-badge', meta.status));
    }

    if (meta?.modelLabel || meta?.model) {
      titleRow.appendChild(
        createEl(doc, 'span', 'tg-ctx-badge is-primary tg-ctx-mono', meta.modelLabel || meta.model)
      );
    }

    if (meta?.isChild) {
      const roleLabel = meta.agentName ? `子代理: ${meta.agentName}` : '子代理会话';
      titleRow.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-warn', roleLabel));
    }

    main.appendChild(titleRow);

    const metaRow = createEl(doc, 'div', 'tg-ctx-header-meta');
    const wsDisplay = meta?.workspacePath || currentWorkspaceRoot || '';
    if (wsDisplay) {
      const wsSpan = createEl(doc, 'span', 'tg-ctx-ws-path');
      wsSpan.appendChild(createIconSpan(doc, 'folder'));
      const label = meta?.workspaceName ? `${meta.workspaceName} (${wsDisplay})` : wsDisplay;
      wsSpan.appendChild(doc.createTextNode(label));
      wsSpan.setAttribute('title', wsDisplay);
      metaRow.appendChild(wsSpan);
    }

    if (meta?.lastActiveMs) {
      metaRow.appendChild(createEl(doc, 'span', 'tg-ctx-num', `最近活跃 ${formatDateTime(meta.lastActiveMs)}`));
    }

    if (sessionData && sessionData.found) {
      const av = sessionData.available;
      if (av && (!av.hasDb || !av.hasTranscript)) {
        const tags: string[] = [];
        if (!av.hasDb) tags.push('无会话库');
        if (!av.hasTranscript) tags.push('无对话日志');
        metaRow.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-warn', tags.join(' / ')));
      }
    }

    const metaLen = (metaRow.children?.length ?? 0) || (metaRow.childNodes?.length ?? 0);
    if (metaLen > 0) {
      main.appendChild(metaRow);
    }
    header.appendChild(main);

    const actions = createEl(doc, 'div', 'tg-ctx-header-actions');

    const childCount = meta?.childCount ?? 0;
    const fleetBtn = createEl(
      doc,
      'button',
      `tg-ctx-btn ${childCount > 0 ? 'tg-ctx-btn-primary' : ''}`.trim()
    );
    fleetBtn.type = 'button';
    fleetBtn.appendChild(createIconSpan(doc, 'fleet'));
    fleetBtn.appendChild(doc.createTextNode(childCount > 0 ? `编队 (${childCount})` : '编队'));
    fleetBtn.setAttribute('title', '切换到当前会话的多 Agent 编队视图');
    fleetBtn.addEventListener('click', () => {
      options.onSwitchTab?.('fleet');
    });
    actions.appendChild(fleetBtn);

    const refreshBtn = createEl(
      doc,
      'button',
      `tg-ctx-btn ${isRefreshing ? 'tg-ctx-spinning' : ''}`.trim()
    );
    refreshBtn.type = 'button';
    refreshBtn.disabled = isLoading || isRefreshing || !currentConversationId;
    refreshBtn.appendChild(createIconSpan(doc, 'refresh'));
    refreshBtn.appendChild(doc.createTextNode(isRefreshing ? '扫描中...' : '刷新'));
    refreshBtn.setAttribute('title', '强制重新扫描会话数据库与本地日志');
    refreshBtn.addEventListener('click', () => {
      void refresh({ forceRefresh: true });
    });
    actions.appendChild(refreshBtn);

    header.appendChild(actions);
    headerSlot.appendChild(header);
  }

  /* --------------------------------------------------------------------------
   * 3.2 Stats 三卡渲染
   * -------------------------------------------------------------------------- */
  function renderStats(): void {
    clearElement(statsSlot);
    if (!sessionData || !sessionData.stats) return;
    const stats = sessionData.stats;
    const meta = sessionData.meta;
    const grid = createEl(doc, 'section', 'tg-ctx-stats-grid');

    // 卡片 1：会话概览
    const c1 = createEl(doc, 'article', 'tg-ctx-stat-card');
    const c1Top = createEl(doc, 'div', 'tg-ctx-stat-top');
    c1Top.appendChild(createEl(doc, 'span', 'tg-ctx-stat-label', '会话概览与成本'));
    c1Top.appendChild(
      createEl(
        doc,
        'span',
        'tg-ctx-badge',
        `${stats.turnsCount} 轮 / ${stats.stepsCount} 步`
      )
    );
    c1.appendChild(c1Top);

    c1.appendChild(createEl(doc, 'div', 'tg-ctx-stat-main', formatUsd(stats.estimatedCostUsd)));

    const c1Kv = createEl(doc, 'div', 'tg-ctx-stat-kv-row');
    const mkKv = (k: string, v: string) => {
      const s = createEl(doc, 'span', 'tg-ctx-stat-kv');
      s.appendChild(doc.createTextNode(`${k} `));
      s.appendChild(createEl(doc, 'strong', '', v));
      return s;
    };
    c1Kv.appendChild(mkKv('请求', `${stats.generationsCount} 次`));
    c1Kv.appendChild(mkKv('Input', formatUsd(stats.costBreakdown?.inputUsd)));
    c1Kv.appendChild(mkKv('Cache', formatUsd(stats.costBreakdown?.cacheUsd)));
    c1Kv.appendChild(mkKv('Output', formatUsd(stats.costBreakdown?.outputUsd)));
    c1.appendChild(c1Kv);

    const c1Foot = createEl(doc, 'div', 'tg-ctx-stat-foot');
    const childCount = meta?.childCount ?? 0;
    c1Foot.appendChild(
      createEl(
        doc,
        'span',
        '',
        childCount > 0 ? `含 ${childCount} 个派生子会话` : (meta?.isChild ? '属于多 Agent 家族成员' : '独立单会话')
      )
    );
    const fleetLink = createEl(doc, 'button', 'tg-ctx-link-btn', '查看家族编队');
    fleetLink.type = 'button';
    fleetLink.addEventListener('click', () => options.onSwitchTab?.('fleet'));
    c1Foot.appendChild(fleetLink);
    c1.appendChild(c1Foot);
    grid.appendChild(c1);

    // 卡片 2：Token 构成
    const c2 = createEl(doc, 'article', 'tg-ctx-stat-card');
    const c2Top = createEl(doc, 'div', 'tg-ctx-stat-top');
    c2Top.appendChild(createEl(doc, 'span', 'tg-ctx-stat-label', '计费 Token 构成'));
    const hitPct = stats.cacheHitRatePct;
    const hitClass = hitPct === null
      ? ''
      : (hitPct >= 75 ? 'is-ok' : (hitPct >= 35 ? 'is-warn' : 'is-danger'));
    const hitText = hitPct !== null ? `缓存命中 ${hitPct.toFixed(1)}%` : '无缓存数据';
    c2Top.appendChild(createEl(doc, 'span', `tg-ctx-badge ${hitClass}`.trim(), hitText));
    c2.appendChild(c2Top);

    c2.appendChild(
      createEl(doc, 'div', 'tg-ctx-stat-main', `${formatTokens(stats.totalInputTokens)} 输入`)
    );

    const c2Kv = createEl(doc, 'div', 'tg-ctx-stat-kv-row');
    c2Kv.appendChild(mkKv('未命中', formatTokens(stats.uncachedInputTokens)));
    c2Kv.appendChild(mkKv('缓存读', formatTokens(stats.cacheReadTokens)));
    c2Kv.appendChild(mkKv('思考', formatTokens(stats.thinkingTokens)));
    c2Kv.appendChild(mkKv('回答', formatTokens(stats.answerTokens)));
    if (stats.outputTokens > stats.thinkingTokens + stats.answerTokens) {
      c2Kv.appendChild(mkKv('总输出', formatTokens(stats.outputTokens)));
    }
    c2.appendChild(c2Kv);

    const c2Foot = createEl(doc, 'div', 'tg-ctx-stat-foot');
    if (stats.unexpectedDrops > 0) {
      const warnSpan = createEl(
        doc,
        'span',
        'tg-ctx-badge is-danger',
        `异常掉缓存 ${stats.unexpectedDrops} 次 · 约浪费 ${formatUsd(stats.unexpectedWasteUsd)}`
      );
      c2Foot.appendChild(warnSpan);
    } else {
      c2Foot.appendChild(createEl(doc, 'span', '', '异常掉缓存 0 次'));
    }
    c2.appendChild(c2Foot);
    grid.appendChild(c2);

    // 卡片 3：耗时分布
    const c3 = createEl(doc, 'article', 'tg-ctx-stat-card');
    const c3Top = createEl(doc, 'div', 'tg-ctx-stat-top');
    c3Top.appendChild(createEl(doc, 'span', 'tg-ctx-stat-label', '活跃耗时分布'));
    c3Top.appendChild(
      createEl(
        doc,
        'span',
        'tg-ctx-badge',
        `平均 TTFT ${formatDuration(stats.avgTtftMs)}`
      )
    );
    c3.appendChild(c3Top);

    c3.appendChild(createEl(doc, 'div', 'tg-ctx-stat-main', formatDuration(stats.totalDurationMs)));

    const denom = Math.max(1, stats.modelDurationMs + stats.toolDurationMs);
    const modelPct = Math.round((stats.modelDurationMs / denom) * 100);
    const toolPct = Math.max(0, 100 - modelPct);
    const ratioBar = createEl(doc, 'div', 'tg-ctx-ratio-bar');
    if (stats.modelDurationMs > 0) {
      const mEl = createEl(doc, 'div', 'tg-ctx-ratio-model');
      mEl.style.width = `${modelPct}%`;
      mEl.setAttribute('title', `模型耗时 ${formatDuration(stats.modelDurationMs)} (${modelPct}%)`);
      ratioBar.appendChild(mEl);
    }
    if (stats.toolDurationMs > 0) {
      const tEl = createEl(doc, 'div', 'tg-ctx-ratio-tool');
      tEl.style.width = `${toolPct}%`;
      tEl.setAttribute('title', `工具耗时 ${formatDuration(stats.toolDurationMs)} (${toolPct}%)`);
      ratioBar.appendChild(tEl);
    }
    c3.appendChild(ratioBar);

    const c3Kv = createEl(doc, 'div', 'tg-ctx-stat-kv-row');
    c3Kv.appendChild(mkKv('模型', `${formatDuration(stats.modelDurationMs)} (${modelPct}%)`));
    c3Kv.appendChild(mkKv('工具', `${formatDuration(stats.toolDurationMs)} (${toolPct}%)`));
    c3.appendChild(c3Kv);

    const c3Foot = createEl(doc, 'div', 'tg-ctx-stat-foot');
    c3Foot.appendChild(createEl(doc, 'span', '', `平均流式 ${formatDuration(stats.avgStreamingMs)}`));
    c3Foot.appendChild(createEl(doc, 'span', '', '基于 steps 元数据估算'));
    c3.appendChild(c3Foot);
    grid.appendChild(c3);

    statsSlot.appendChild(grid);
  }

  /* --------------------------------------------------------------------------
   * 3.3 当前上下文构成条渲染
   * -------------------------------------------------------------------------- */
  function renderComposition(): void {
    clearElement(compositionSlot);
    const comp = sessionData?.composition;
    if (!comp) return;

    const card = createEl(doc, 'section', 'tg-ctx-card');
    const head = createEl(doc, 'div', 'tg-ctx-card-head');
    const titleWrap = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
    titleWrap.appendChild(createEl(doc, 'h3', 'tg-ctx-card-title', '当前上下文构成'));
    const maxText = comp.contextMaxTokens > 0 ? formatTokens(comp.contextMaxTokens) : '未知上限';
    titleWrap.appendChild(
      createEl(
        doc,
        'span',
        'tg-ctx-card-sub',
        `服务端权威用量 ${formatExactInt(comp.authoritativeUsedTokens)} / ${maxText} tok`
      )
    );
    head.appendChild(titleWrap);

    const fillBadgeClass = comp.fillPct === null
      ? ''
      : (comp.fillPct >= 85 ? 'is-danger' : (comp.fillPct >= 70 ? 'is-warn' : 'is-ok'));
    const fillLabel = comp.fillPct !== null ? `窗口占用 ${comp.fillPct.toFixed(1)}%` : '占用率未知';
    head.appendChild(createEl(doc, 'span', `tg-ctx-badge ${fillBadgeClass}`.trim(), fillLabel));
    card.appendChild(head);

    // 堆叠条
    const bar = createEl(doc, 'div', 'tg-ctx-comp-bar');
    const visibleSegments = comp.segments.filter((s) => s.tokens > 0);
    if (visibleSegments.length === 0) {
      const emptySeg = createEl(doc, 'div', 'tg-ctx-comp-seg tg-ctx-tone-muted');
      emptySeg.style.width = '100%';
      bar.appendChild(emptySeg);
    } else {
      for (const seg of visibleSegments) {
        const segEl = createEl(doc, 'div', `tg-ctx-comp-seg ${toneClass(seg.tone)}`);
        const pct = Math.max(0.4, seg.sharePct);
        segEl.style.width = `${pct}%`;
        segEl.setAttribute(
          'title',
          `${seg.label}: ${formatExactInt(seg.tokens)} tok (${seg.sharePct.toFixed(1)}%)${seg.estimated ? ' [估算]' : ''}`
        );
        bar.appendChild(segEl);
      }
    }
    card.appendChild(bar);

    // 图例
    const legend = createEl(doc, 'div', 'tg-ctx-legend');
    for (const seg of comp.segments) {
      if (seg.tokens <= 0 && seg.key !== 'free') continue;
      const item = createEl(doc, 'span', `tg-ctx-legend-item ${toneClass(seg.tone)}`);
      item.appendChild(createEl(doc, 'span', 'tg-ctx-legend-dot'));
      item.appendChild(doc.createTextNode(`${seg.label} `));
      item.appendChild(createEl(doc, 'strong', '', formatTokens(seg.tokens)));
      item.appendChild(doc.createTextNode(` (${seg.sharePct.toFixed(1)}%)`));
      if (seg.detail) item.setAttribute('title', seg.detail);
      legend.appendChild(item);
    }
    card.appendChild(legend);

    // 本机规则与插件前缀 vs 宿主内置底座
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
    card.appendChild(split);

    // 可展开 1：localPrefixFiles 明细表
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
        for (const h of ['类别', '脱敏路径', '估算 Token', '体积']) {
          hr.appendChild(createEl(doc, 'th', '', h));
        }
        thead.appendChild(hr);
        table.appendChild(thead);

        const tbody = doc.createElement('tbody');
        for (const f of comp.localPrefixFiles) {
          const tr = doc.createElement('tr');
          tr.appendChild(createEl(doc, 'td', '', PREFIX_KIND_LABELS[f.kind] || f.kind));
          tr.appendChild(createEl(doc, 'td', 'tg-ctx-mono', f.displayPath || f.path));
          tr.appendChild(createEl(doc, 'td', '', formatExactInt(f.estimatedTokens)));
          tr.appendChild(createEl(doc, 'td', '', formatBytes(f.bytes)));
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
   * 3.4 逐请求/逐轮时间线渲染（Total / Delta + Step / Turn + 缩放 + 旗标）
   * -------------------------------------------------------------------------- */
  function resolveTimelineStepIndex(pt: SessionTimelinePoint): number | null {
    const steps = sessionData?.steps || [];
    if (steps.length === 0) return pt.stepIndex ?? pt.stepIndices[0] ?? null;
    const stepMap = new Map(steps.map((s) => [s.stepIndex, s]));
    if (pt.stepIndex !== null && stepMap.has(pt.stepIndex)) {
      return pt.stepIndex;
    }
    const candidates = Array.isArray(pt.stepIndices) ? pt.stepIndices : [];
    const preferred = candidates.find((idx) => {
      const s = stepMap.get(idx);
      return s && (s.stepType === 'PLANNER_RESPONSE' || s.stepType === 'USER_INPUT');
    });
    if (preferred !== undefined) return preferred;
    const anyMatch = candidates.find((idx) => stepMap.has(idx));
    return anyMatch !== undefined ? anyMatch : null;
  }

  function jumpToStep(stepIndex: number | null | undefined): void {
    if (typeof stepIndex !== 'number' || !Number.isInteger(stepIndex) || stepIndex < 0) {
      return;
    }
    const allSteps = sessionData?.steps || [];
    const targetStep = allSteps.find((s) => s.stepIndex === stepIndex);
    if (!targetStep) return;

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

    const rowEl = stepRowElements.get(stepIndex);
    if (rowEl && typeof rowEl.scrollIntoView === 'function') {
      try {
        rowEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      } catch {
        rowEl.scrollIntoView();
      }
    }
  }

  function renderTimeline(): void {
    clearElement(timelineSlot);
    const points = sessionData?.timeline || [];
    const comp = sessionData?.composition;

    const card = createEl(doc, 'section', 'tg-ctx-card');
    const head = createEl(doc, 'div', 'tg-ctx-card-head');
    const titleWrap = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
    titleWrap.appendChild(createEl(doc, 'h3', 'tg-ctx-card-title', '上下文演化时间线'));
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

    // 模式切换 Total / Delta
    const modeSeg = createEl(doc, 'div', 'tg-ctx-seg');
    modeSeg.setAttribute('role', 'group');
    modeSeg.setAttribute('aria-label', '时间线数值模式');
    modeSeg.appendChild(
      mkSegBtn('Total', currentMode === 'total', () => {
        if (currentMode === 'total') return;
        currentMode = 'total';
        renderTimeline();
      })
    );
    modeSeg.appendChild(
      mkSegBtn('Delta', currentMode === 'delta', () => {
        if (currentMode === 'delta') return;
        currentMode = 'delta';
        renderTimeline();
      })
    );
    controls.appendChild(modeSeg);

    // 缩放控制：总览适应 / - / 1x / +
    const fitBtn = createEl(
      doc,
      'button',
      `tg-ctx-btn tg-ctx-btn-sm ${zoomFit ? 'tg-ctx-btn-primary' : ''}`.trim(),
      '总览适应'
    );
    fitBtn.type = 'button';
    fitBtn.setAttribute('aria-pressed', String(zoomFit));
    fitBtn.addEventListener('click', () => {
      zoomFit = true;
      zoomLevel = 1;
      renderTimeline();
    });
    controls.appendChild(fitBtn);

    const zoomOutBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm');
    zoomOutBtn.type = 'button';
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
    resetZoomBtn.setAttribute('title', '复位到 1x 缩放');
    resetZoomBtn.addEventListener('click', () => {
      zoomFit = false;
      zoomLevel = 1;
      renderTimeline();
    });
    controls.appendChild(resetZoomBtn);

    const zoomInBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm');
    zoomInBtn.type = 'button';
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
      card.appendChild(createEl(doc, 'div', 'tg-ctx-inline-empty', '暂无时间线请求记录'));
      timelineSlot.appendChild(card);
      return;
    }

    const viewport = createEl(doc, 'div', `tg-ctx-tl-viewport ${zoomFit ? 'is-fit' : ''}`.trim());
    // 仅在按住 Ctrl/Meta 或已进入自定义缩放模式时响应滚轮缩放，不抢占普通垂直滚动
    viewport.addEventListener('wheel', (ev: WheelEvent) => {
      if (!ev.ctrlKey && !ev.metaKey) return;
      ev.preventDefault();
      zoomFit = false;
      const factor = ev.deltaY < 0 ? 1.25 : 0.8;
      zoomLevel = Math.min(8, Math.max(1, Number((zoomLevel * factor).toFixed(2))));
      renderTimeline();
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

    const axisRow = createEl(doc, 'div', 'tg-ctx-tl-axis-row');
    if (currentMode === 'total') {
      axisRow.appendChild(createEl(doc, 'span', '', `峰值 ${formatTokens(peakTotal)} tok`));
      axisRow.appendChild(
        createEl(
          doc,
          'span',
          '',
          comp?.contextMaxTokens ? `模型窗口上限 ${formatTokens(comp.contextMaxTokens)} tok` : '悬停查看读数 · 点击固定检查'
        )
      );
    } else {
      axisRow.appendChild(createEl(doc, 'span', '', `单步最大增长 +${formatTokens(maxPosDelta)}`));
      axisRow.appendChild(
        createEl(
          doc,
          'span',
          '',
          maxNegDelta > 0 ? `最大压缩回收 -${formatTokens(maxNegDelta)}` : '零基线双向增量（无压缩回收）'
        )
      );
    }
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
      tooltip.appendChild(
        createEl(
          doc,
          'div',
          '',
          `上下文 ${formatExactInt(pt.totalCtxTokens)} · 增量 ${pt.deltaCtxTokens >= 0 ? '+' : ''}${formatExactInt(pt.deltaCtxTokens)}`
        )
      );
      tooltip.appendChild(
        createEl(
          doc,
          'div',
          '',
          `缓存读 ${formatTokens(pt.cacheReadTokens)} (${pt.cacheHitRatePct !== null ? `${pt.cacheHitRatePct.toFixed(1)}%` : '--'}) · 输出 ${formatTokens(pt.outputTokens)} · ${formatUsd(pt.estimatedCostUsd)}`
        )
      );
      if (pt.events.length > 0) {
        const evText = pt.events.map((e) => e.label).slice(0, 3).join('、');
        tooltip.appendChild(createEl(doc, 'div', 'tg-ctx-badge is-warn', `事件: ${evText}`));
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
        `tg-ctx-tl-col ${currentMode === 'delta' ? 'is-delta' : ''} ${pinnedPointIndex === idx ? 'is-selected' : ''}`.trim()
      );
      col.setAttribute('tabindex', '0');
      col.setAttribute('role', 'button');
      col.setAttribute(
        'aria-label',
        `Turn ${pt.turnIndex} 上下文 ${formatExactInt(pt.totalCtxTokens)} token`
      );

      // 柱顶事件旗标
      if (pt.events.length > 0) {
        const flags = createEl(doc, 'div', 'tg-ctx-tl-flags');
        for (const ev of pt.events.slice(0, 3)) {
          const sevClass = ev.severity === 'danger'
            ? 'is-danger'
            : (ev.severity === 'warn' ? 'is-warn' : '');
          const dot = createEl(doc, 'span', `tg-ctx-tl-flag ${sevClass}`.trim());
          dot.setAttribute('title', `${ev.label}: ${ev.summary}`);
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

      col.addEventListener('mouseenter', () => showTooltip(pt, idx));
      col.addEventListener('mouseleave', hideTooltip);
      col.addEventListener('focus', () => showTooltip(pt, idx));
      col.addEventListener('blur', hideTooltip);
      col.addEventListener('click', () => {
        pinnedPointIndex = pinnedPointIndex === idx ? null : idx;
        renderTimeline();
      });
      col.addEventListener('keydown', (ev: KeyboardEvent) => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault();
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

    canvas.appendChild(barsWrap);
    canvas.appendChild(labelsRow);
    viewport.appendChild(canvas);
    const viewportWrap = createEl(doc, 'div', 'tg-ctx-tl-wrap');
    viewportWrap.appendChild(viewport);
    viewportWrap.appendChild(tooltip);
    card.appendChild(viewportWrap);

    // 固定详情卡
    if (pinnedPointIndex !== null && points[pinnedPointIndex]) {
      const pt = points[pinnedPointIndex];
      const pinned = createEl(doc, 'div', 'tg-ctx-tl-pinned');
      const pHead = createEl(doc, 'div', 'tg-ctx-card-head');
      const pTitle = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
      pTitle.appendChild(
        createEl(
          doc,
          'span',
          'tg-ctx-card-title',
          currentGranularity === 'turn'
            ? `固定检查 · Turn ${pt.turnIndex}`
            : `固定检查 · Turn ${pt.turnIndex} / Req #${pt.generationIdx}`
        )
      );
      pTitle.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-primary tg-ctx-mono', pt.modelLabel || pt.model));
      pTitle.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', formatTime(pt.tsMs)));
      pHead.appendChild(pTitle);

      const closePinBtn = createEl(doc, 'button', 'tg-ctx-btn tg-ctx-btn-sm tg-ctx-btn-ghost');
      closePinBtn.type = 'button';
      closePinBtn.appendChild(createIconSpan(doc, 'close'));
      closePinBtn.appendChild(doc.createTextNode('取消固定'));
      closePinBtn.addEventListener('click', () => {
        pinnedPointIndex = null;
        renderTimeline();
      });
      pHead.appendChild(closePinBtn);
      pinned.appendChild(pHead);

      const metricsGrid = createEl(doc, 'div', 'tg-ctx-tl-pinned-metrics');
      const mkMetric = (label: string, val: string) => {
        const box = createEl(doc, 'div', 'tg-ctx-tl-metric');
        box.appendChild(createEl(doc, 'span', '', label));
        box.appendChild(createEl(doc, 'strong', '', val));
        return box;
      };
      metricsGrid.appendChild(mkMetric('Prompt 总输入', formatExactInt(pt.totalCtxTokens)));
      metricsGrid.appendChild(mkMetric('未命中 / Cache读', `${formatTokens(pt.inputTokens)} / ${formatTokens(pt.cacheReadTokens)}`));
      metricsGrid.appendChild(mkMetric('缓存命中率', pt.cacheHitRatePct !== null ? `${pt.cacheHitRatePct.toFixed(1)}%` : '--'));
      metricsGrid.appendChild(mkMetric('Output (思/答)', `${formatTokens(pt.outputTokens)} (${formatTokens(pt.thinkingTokens)}/${formatTokens(pt.answerTokens)})`));
      metricsGrid.appendChild(mkMetric('预估成本', formatUsd(pt.estimatedCostUsd)));
      metricsGrid.appendChild(mkMetric('TTFT / 流式', `${formatDuration(pt.ttftMs)} / ${formatDuration(pt.streamingMs)}`));
      pinned.appendChild(metricsGrid);

      const targetJumpIdx = resolveTimelineStepIndex(pt);
      if (pt.summaryLines.length > 0) {
        const summaryBtn = createEl(doc, 'button', 'tg-ctx-tl-summary-lines');
        summaryBtn.type = 'button';
        summaryBtn.setAttribute('title', targetJumpIdx !== null ? `点击定位至上下文浏览器步骤 #${targetJumpIdx}` : '');
        for (const sl of pt.summaryLines.slice(0, 3)) {
          summaryBtn.appendChild(createEl(doc, 'span', 'tg-ctx-tl-summary-line', sl));
        }
        if (targetJumpIdx !== null) {
          summaryBtn.addEventListener('click', () => jumpToStep(targetJumpIdx));
        }
        pinned.appendChild(summaryBtn);
      }

      if (pt.events.length > 0) {
        const evWrap = createEl(doc, 'div', 'tg-ctx-events-list');
        for (const ev of pt.events) {
          const sevCls = ev.severity === 'danger' ? 'is-danger' : (ev.severity === 'warn' ? 'is-warn' : '');
          const evLine = createEl(doc, 'div', `tg-ctx-badge ${sevCls}`.trim(), `${ev.label}: ${ev.summary}`);
          evWrap.appendChild(evLine);
        }
        pinned.appendChild(evWrap);
      }

      card.appendChild(pinned);
    }

    timelineSlot.appendChild(card);
  }

  /* --------------------------------------------------------------------------
   * 3.5 缓存重建与上下文事件卡片渲染
   * -------------------------------------------------------------------------- */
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

    const card = createEl(doc, 'section', 'tg-ctx-card');
    const head = createEl(doc, 'div', 'tg-ctx-card-head');
    const titleWrap = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
    titleWrap.appendChild(createEl(doc, 'h3', 'tg-ctx-card-title', '缓存重建与上下文事件'));
    titleWrap.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', `共 ${events.length} 条记录`));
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

    const filtered: SessionEventFlag[] = eventFilter === 'all'
      ? events
      : events.filter((e) => e.type === eventFilter);

    if (filtered.length === 0) {
      card.appendChild(
        createEl(
          doc,
          'div',
          'tg-ctx-inline-empty',
          events.length === 0 ? '本会话暂无缓存重建或上下文异常事件' : '当前筛选条件下无匹配事件'
        )
      );
      eventsSlot.appendChild(card);
      return;
    }

    const list = createEl(doc, 'div', 'tg-ctx-events-list');
    for (const ev of filtered) {
      const sevClass = ev.severity === 'danger' ? 'is-danger' : (ev.severity === 'warn' ? 'is-warn' : '');
      const item = createEl(doc, 'article', `tg-ctx-event-item ${sevClass}`.trim());

      const eHead = createEl(doc, 'div', 'tg-ctx-event-head');
      const eLeft = createEl(doc, 'div', 'tg-ctx-event-left');
      const typeBadgeCls = ev.severity === 'danger' ? 'is-danger' : (ev.severity === 'warn' ? 'is-warn' : 'is-primary');
      eLeft.appendChild(createEl(doc, 'span', `tg-ctx-badge ${typeBadgeCls}`, ev.label));
      if (ev.turnIndex !== null) {
        eLeft.appendChild(createEl(doc, 'span', 'tg-ctx-badge', `T${ev.turnIndex}`));
      }
      if (ev.generationIdx !== null) {
        eLeft.appendChild(createEl(doc, 'span', 'tg-ctx-badge', `Req #${ev.generationIdx}`));
      }
      eLeft.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', formatDateTime(ev.tsMs)));
      eHead.appendChild(eLeft);

      if (ev.stepIndex !== null) {
        const jumpBtn = createEl(doc, 'button', 'tg-ctx-link-btn', `定位步骤 #${ev.stepIndex}`);
        jumpBtn.type = 'button';
        jumpBtn.addEventListener('click', () => jumpToStep(ev.stepIndex));
        eHead.appendChild(jumpBtn);
      }
      item.appendChild(eHead);

      item.appendChild(createEl(doc, 'div', 'tg-ctx-event-summary', ev.summary));

      if (ev.attribution) {
        item.appendChild(renderAttributionBlock(ev.attribution));
      }

      list.appendChild(item);
    }
    card.appendChild(list);
    eventsSlot.appendChild(card);
  }

  /* --------------------------------------------------------------------------
   * 3.6 上下文浏览器渲染（分类视图 + DNA 倒排平铺 + 按需步骤全文）
   * -------------------------------------------------------------------------- */
  async function ensureStepDetailLoaded(stepIndex: number, includeFull: boolean): Promise<void> {
    const cacheKey = `${stepIndex}:${includeFull ? 1 : 0}`;
    if (stepDetailsCache.has(cacheKey)) {
      renderBrowser();
      return;
    }

    const targetLoadingSet = includeFull ? stepFullLoadingSet : stepLoadingSet;
    if (targetLoadingSet.has(stepIndex)) return;
    const epochAtCall = conversationEpoch;
    const convAtCall = currentConversationId;
    targetLoadingSet.add(stepIndex);
    stepErrorMap.delete(stepIndex);
    renderBrowser();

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
      }
    }
  }

  function getCachedStepDetail(stepIndex: number): InsightsStepDetailResponse | null {
    return stepDetailsCache.get(`${stepIndex}:1`) || stepDetailsCache.get(`${stepIndex}:0`) || null;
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

    if (detail.text) {
      const isRaw = stepOutputRawMode.has(step.stepIndex);
      const mdToggle = createEl(doc, 'div', 'tg-ctx-seg');
      const mdBtn = createEl(doc, 'button', `tg-ctx-seg-btn ${!isRaw ? 'is-active' : ''}`.trim(), 'Markdown');
      mdBtn.type = 'button';
      mdBtn.addEventListener('click', () => {
        stepOutputRawMode.delete(step.stepIndex);
        renderBrowser();
      });
      const rawBtn = createEl(doc, 'button', `tg-ctx-seg-btn ${isRaw ? 'is-active' : ''}`.trim(), 'Raw');
      rawBtn.type = 'button';
      rawBtn.addEventListener('click', () => {
        stepOutputRawMode.add(step.stepIndex);
        renderBrowser();
      });
      mdToggle.appendChild(mdBtn);
      mdToggle.appendChild(rawBtn);
      actionsRight.appendChild(mdToggle);
    }
    bar.appendChild(actionsRight);
    box.appendChild(bar);

    if (errMsg) {
      const errWrap = createEl(doc, 'div', 'tg-ctx-detail-bar');
      errWrap.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-danger', errMsg));
      box.appendChild(errWrap);
    }

    // 思考内容
    if (detail.thinking) {
      const sec = createEl(doc, 'div', 'tg-ctx-detail-section');
      sec.appendChild(
        createEl(
          doc,
          'div',
          'tg-ctx-detail-label',
          `思考推理 (${formatExactInt(detail.tokens?.thinkingTokens)} tok / ${detail.thinking.length} 字符)`
        )
      );
      sec.appendChild(createEl(doc, 'pre', 'tg-ctx-code-pre tg-ctx-thinking-pre', detail.thinking));
      box.appendChild(sec);
    }

    // 正文内容（Raw / Markdown）
    if (detail.text) {
      const sec = createEl(doc, 'div', 'tg-ctx-detail-section');
      sec.appendChild(createEl(doc, 'div', 'tg-ctx-detail-label', '消息 / 回答正文'));
      if (stepOutputRawMode.has(step.stepIndex)) {
        sec.appendChild(createEl(doc, 'pre', 'tg-ctx-code-pre', detail.text));
      } else {
        const mdBox = createEl(doc, 'div', 'tg-ctx-md');
        mdBox.style.padding = '8px 10px';
        mdBox.style.borderRadius = '7px';
        mdBox.style.border = '1px solid var(--tg-v-border-soft)';
        mdBox.style.background = 'var(--tg-v-bg)';
        renderSafeMarkdown(doc, mdBox, detail.text);
        sec.appendChild(mdBox);
      }
      box.appendChild(sec);
    }

    const toolCalls = Array.isArray(detail.toolCalls) ? detail.toolCalls : [];
    const media = Array.isArray(detail.media) ? detail.media : [];

    // 工具调用列表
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
          tcCard.appendChild(createEl(doc, 'pre', 'tg-ctx-code-pre', tc.argsText));
        }
        if (tc.resultText) {
          tcCard.appendChild(createEl(doc, 'div', 'tg-ctx-detail-label', '工具返回'));
          tcCard.appendChild(createEl(doc, 'pre', 'tg-ctx-code-pre', tc.resultText));
        }
        sec.appendChild(tcCard);
      }
      box.appendChild(sec);
    }

    // 独立工具输出
    if (detail.toolOutput && toolCalls.length === 0) {
      const sec = createEl(doc, 'div', 'tg-ctx-detail-section');
      sec.appendChild(createEl(doc, 'div', 'tg-ctx-detail-label', '工具输出'));
      sec.appendChild(createEl(doc, 'pre', 'tg-ctx-code-pre', detail.toolOutput));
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
            options.onOpenPreview?.({
              kind: 'file',
              title: m.name || '图片附件',
              conversationId: currentConversationId,
              filePath: m.path,
              workspaceRoot: getResolvedWorkspaceRoot()
            });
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
    turnDiffMap: Map<number, number>
  ): HTMLElement {
    const meta = getCategoryMeta(step.category);
    const isExpanded = expandedSteps.has(step.stepIndex);
    const isHighlighted = highlightedStepIndex === step.stepIndex;

    const row = createEl(
      doc,
      'div',
      `tg-ctx-step-row ${toneClass(meta.tone)} ${isHighlighted ? 'is-highlighted' : ''}`.trim()
    );
    stepRowElements.set(step.stepIndex, row);

    const head = createEl(doc, 'button', 'tg-ctx-step-head');
    head.type = 'button';
    head.setAttribute('aria-expanded', String(isExpanded));

    const main = createEl(doc, 'div', 'tg-ctx-step-main');
    const titleLine = createEl(doc, 'div', 'tg-ctx-step-title-line');
    titleLine.appendChild(createIconSpan(doc, isExpanded ? 'chevronDown' : 'chevronRight'));
    titleLine.appendChild(createEl(doc, 'span', 'tg-ctx-step-idx', `#${step.stepIndex}`));
    titleLine.appendChild(createEl(doc, 'span', 'tg-ctx-step-title', step.title || step.stepType));
    titleLine.appendChild(createEl(doc, 'span', 'tg-ctx-badge', meta.label));
    if (step.turnIndex > 0) {
      titleLine.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', `T${step.turnIndex}`));
    }
    if (step.hasError) {
      titleLine.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-danger', '出错'));
    }
    if (step.hasMedia) {
      titleLine.appendChild(createEl(doc, 'span', 'tg-ctx-badge', `图 ${step.mediaCount}`));
    }
    if (step.hasTruncatedContent) {
      titleLine.appendChild(createEl(doc, 'span', 'tg-ctx-badge is-warn', '可载全文'));
    }
    main.appendChild(titleLine);

    if (step.preview) {
      main.appendChild(createEl(doc, 'div', 'tg-ctx-step-preview', step.preview));
    }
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
    clearElement(browserSlot);
    stepRowElements = new Map<number, HTMLElement>();
    const allSteps = sessionData?.steps || [];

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

    const card = createEl(doc, 'section', 'tg-ctx-card');
    const head = createEl(doc, 'div', 'tg-ctx-card-head');
    const titleWrap = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
    titleWrap.appendChild(createEl(doc, 'h3', 'tg-ctx-card-title', '上下文浏览器'));
    titleWrap.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', `共 ${allSteps.length} 步`));
    head.appendChild(titleWrap);

    const viewSeg = createEl(doc, 'div', 'tg-ctx-seg');
    const mkModeBtn = (label: string, mode: BrowserViewMode) => {
      const b = createEl(doc, 'button', `tg-ctx-seg-btn ${browserMode === mode ? 'is-active' : ''}`.trim(), label);
      b.type = 'button';
      b.addEventListener('click', () => {
        if (browserMode === mode) return;
        browserMode = mode;
        renderBrowser();
      });
      return b;
    };
    viewSeg.appendChild(mkModeBtn('分类视图', 'category'));
    viewSeg.appendChild(mkModeBtn('DNA 倒排平铺', 'dna'));
    head.appendChild(viewSeg);
    card.appendChild(head);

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
      }
    );
    rightControls.appendChild(searchInput);
    toolbar.appendChild(rightControls);
    card.appendChild(toolbar);

    const queryLower = browserSearchQuery.trim().toLowerCase();
    const filteredSteps = allSteps.filter(
      (s) => stepMatchesAssistantFilter(s) && stepMatchesSearch(s, queryLower)
    );

    if (filteredSteps.length === 0) {
      card.appendChild(
        createEl(
          doc,
          'div',
          'tg-ctx-inline-empty',
          allSteps.length === 0 ? '该会话尚无步骤记录' : '当前筛选或搜索无匹配步骤'
        )
      );
      browserSlot.appendChild(card);
      return;
    }

    if (browserMode === 'dna') {
      const dnaList = createEl(doc, 'div', 'tg-ctx-dna-list');
      const reversed = [...filteredSteps].sort((a, b) => b.stepIndex - a.stepIndex);
      const visibleDna = reversed.slice(0, browserVisibleLimit);
      for (const st of visibleDna) {
        dnaList.appendChild(renderStepRow(st, turnDiffMap));
      }
      card.appendChild(dnaList);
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
        card.appendChild(moreBar);
      }
    } else {
      const groupsWrap = createEl(doc, 'div', 'tg-ctx-browser-groups');
      const byCategory = new Map<ContextCategoryKey, ContextBrowserStepSummary[]>();
      for (const st of filteredSteps) {
        const key = BROWSER_CATEGORY_KEYS.includes(st.category) ? st.category : 'system';
        let list = byCategory.get(key);
        if (!list) {
          list = [];
          byCategory.set(key, list);
        }
        list.push(st);
      }

      const forceExpand = Boolean(queryLower || assistantFilter !== 'all');
      for (const catKey of BROWSER_CATEGORY_KEYS) {
        const catSteps = byCategory.get(catKey);
        if (!catSteps || catSteps.length === 0) continue;

        const meta = getCategoryMeta(catKey);
        const isCollapsed = !forceExpand && collapsedCategories.has(catKey);
        const totalEst = catSteps.reduce((acc, s) => acc + s.estimatedTokens, 0);

        const group = createEl(doc, 'div', `tg-ctx-cat-group ${toneClass(meta.tone)}`);
        const gHead = createEl(doc, 'button', 'tg-ctx-cat-head');
        gHead.type = 'button';
        gHead.setAttribute('aria-expanded', String(!isCollapsed));

        const gLeft = createEl(doc, 'span');
        gLeft.style.display = 'inline-flex';
        gLeft.style.alignItems = 'center';
        gLeft.style.gap = '7px';
        gLeft.appendChild(createIconSpan(doc, isCollapsed ? 'chevronRight' : 'chevronDown'));
        gLeft.appendChild(createEl(doc, 'span', 'tg-ctx-legend-dot'));
        gLeft.appendChild(createEl(doc, 'span', '', meta.label));
        gLeft.appendChild(createEl(doc, 'span', 'tg-ctx-badge', `${catSteps.length} 步`));
        gHead.appendChild(gLeft);

        gHead.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', `${formatTokens(totalEst)} tok`));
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
            gBody.appendChild(renderStepRow(st, turnDiffMap));
          }
          if (catSteps.length > visibleCat.length) {
            const catMore = createEl(doc, 'div', 'tg-ctx-detail-bar');
            catMore.style.padding = '8px 10px';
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
      card.appendChild(groupsWrap);
    }

    browserSlot.appendChild(card);
  }

  /* --------------------------------------------------------------------------
   * 3.7 文件活动渲染
   * -------------------------------------------------------------------------- */
  function fileMatchesFilter(item: FileActivityItem): boolean {
    if (fileFilter === 'all') return true;
    if (fileFilter === 'read') return item.reads > 0;
    if (fileFilter === 'written') return item.writes > 0 || item.edits > 0;
    if (fileFilter === 'searched') return item.searches > 0;
    if (fileFilter === 'images') return item.images > 0;
    return true;
  }

  function renderFileActivity(): void {
    clearElement(filesSlot);
    const allFiles = sessionData?.fileActivity || [];

    const card = createEl(doc, 'section', 'tg-ctx-card');
    const head = createEl(doc, 'div', 'tg-ctx-card-head');
    const titleWrap = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
    titleWrap.appendChild(createEl(doc, 'h3', 'tg-ctx-card-title', '文件活动'));
    titleWrap.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', `显式工具触及 ${allFiles.length} 个文件`));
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

    const searchInput = createSearchInput(
      filesSlot,
      '按路径筛选文件...',
      200,
      fileSearchQuery,
      (val) => {
        fileSearchQuery = val;
        renderFileActivity();
      }
    );
    toolbar.appendChild(searchInput);
    card.appendChild(toolbar);

    const qLower = fileSearchQuery.trim().toLowerCase();
    const filtered = allFiles.filter((f) => {
      if (!fileMatchesFilter(f)) return false;
      if (!qLower) return true;
      return (
        f.displayPath.toLowerCase().includes(qLower) ||
        f.name.toLowerCase().includes(qLower) ||
        f.path.toLowerCase().includes(qLower)
      );
    });

    if (filtered.length === 0) {
      card.appendChild(
        createEl(
          doc,
          'div',
          'tg-ctx-inline-empty',
          allFiles.length === 0 ? '暂无显式文件读写或搜索记录' : '当前筛选条件下无匹配文件'
        )
      );
      filesSlot.appendChild(card);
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
      const tr = doc.createElement('tr');

      const tdPath = doc.createElement('td');
      const pathWrap = createEl(doc, 'div');
      pathWrap.style.display = 'flex';
      pathWrap.style.flexDirection = 'column';
      pathWrap.appendChild(createEl(doc, 'strong', '', f.name || f.displayPath));
      if (f.displayPath && f.displayPath !== f.name) {
        const subPath = createEl(doc, 'span', 'tg-ctx-card-sub tg-ctx-mono', f.displayPath);
        subPath.setAttribute('title', f.path);
        pathWrap.appendChild(subPath);
      }
      tdPath.appendChild(pathWrap);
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
      stepBtn.addEventListener('click', () => jumpToStep(f.lastStepIndex));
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
        previewBtn.addEventListener('click', () => {
          options.onOpenPreview?.({
            kind: 'file',
            title: f.name || f.displayPath,
            conversationId: currentConversationId,
            filePath: f.path,
            workspaceRoot: getResolvedWorkspaceRoot()
          });
        });
      }
      tdAct.appendChild(previewBtn);
      tr.appendChild(tdAct);

      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    scrollWrap.appendChild(table);
    card.appendChild(scrollWrap);
    filesSlot.appendChild(card);
  }

  /* --------------------------------------------------------------------------
   * 3.8 命令执行渲染
   * -------------------------------------------------------------------------- */
  function renderCommandActivity(): void {
    clearElement(commandsSlot);
    const cmdAct = sessionData?.commandActivity;
    if (!cmdAct) return;

    const card = createEl(doc, 'section', 'tg-ctx-card');
    const head = createEl(doc, 'div', 'tg-ctx-card-head');
    const titleWrap = createEl(doc, 'div', 'tg-ctx-card-title-wrap');
    titleWrap.appendChild(createEl(doc, 'h3', 'tg-ctx-card-title', '命令执行'));
    titleWrap.appendChild(
      createEl(
        doc,
        'span',
        'tg-ctx-card-sub',
        `共 ${cmdAct.totalCommands} 次执行 · ${cmdAct.errorCount} 次失败`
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

    if (cmdAct.executions.length === 0) {
      card.appendChild(createEl(doc, 'div', 'tg-ctx-inline-empty', '本会话暂无命令行工具执行记录'));
      commandsSlot.appendChild(card);
      return;
    }

    const split = createEl(doc, 'div', 'tg-ctx-cmd-split');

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
      const statRight = p.errorCount > 0 ? `${p.count} 次 (${p.errorCount} 错)` : `${p.count} 次`;
      topRow.appendChild(createEl(doc, 'span', 'tg-ctx-card-sub', statRight));
      pBtn.appendChild(topRow);

      const bar = createEl(doc, 'div', 'tg-ctx-prog-bar');
      const fill = createEl(doc, 'div', 'tg-ctx-prog-bar-fill');
      fill.style.width = `${Math.max(4, Math.round((p.count / maxProgCount) * 100))}%`;
      bar.appendChild(fill);
      pBtn.appendChild(bar);

      pBtn.appendChild(
        createEl(doc, 'span', 'tg-ctx-card-sub', `累计耗时 ${formatDuration(p.totalDurationMs)}`)
      );

      pBtn.addEventListener('click', () => {
        selectedProgram = isSelected ? null : p.program;
        renderCommandActivity();
      });
      progList.appendChild(pBtn);
    }
    split.appendChild(progList);

    // 右侧执行明细
    const rightCol = createEl(doc, 'div', 'tg-ctx-cmd-list');
    const rightToolbar = createEl(doc, 'div', 'tg-ctx-browser-toolbar');
    const statusPills = createEl(doc, 'div', 'tg-ctx-pill-group');
    const stDefs: Array<{ key: CommandStatusFilterKey; label: string }> = [
      { key: 'all', label: '全部' },
      { key: 'ok', label: '成功' },
      { key: 'error', label: '失败' }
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

    const cmdSearch = createSearchInput(
      commandsSlot,
      '搜索命令行或工作目录...',
      195,
      commandSearchQuery,
      (val) => {
        commandSearchQuery = val;
        renderCommandActivity();
      }
    );
    rightToolbar.appendChild(cmdSearch);
    rightCol.appendChild(rightToolbar);

    const qLower = commandSearchQuery.trim().toLowerCase();
    const filteredExecs: CommandExecutionItem[] = cmdAct.executions.filter((ex) => {
      if (selectedProgram && ex.program !== selectedProgram) return false;
      if (commandStatusFilter === 'ok' && ex.status !== 'ok') return false;
      if (commandStatusFilter === 'error' && ex.status !== 'error') return false;
      if (qLower) {
        const hay = `${ex.program} ${ex.command} ${ex.cwd}`.toLowerCase();
        if (!hay.includes(qLower)) return false;
      }
      return true;
    });

    if (filteredExecs.length === 0) {
      rightCol.appendChild(createEl(doc, 'div', 'tg-ctx-inline-empty', '当前筛选条件下无命令执行记录'));
    } else {
      for (const ex of filteredExecs) {
        const item = createEl(doc, 'div', 'tg-ctx-cmd-item');
        item.appendChild(createEl(doc, 'div', 'tg-ctx-cmd-line', ex.command || ex.program));

        const metaBar = createEl(doc, 'div', 'tg-ctx-cmd-meta');
        const mLeft = createEl(doc, 'div', 'tg-ctx-pill-group');
        const stCls = ex.status === 'ok'
          ? 'is-ok'
          : (ex.status === 'error' ? 'is-danger' : (ex.status === 'running' ? 'is-primary' : ''));
        const stText = ex.status === 'ok'
          ? '成功'
          : (ex.status === 'error' ? '失败' : (ex.status === 'running' ? '运行中' : '未知'));
        mLeft.appendChild(createEl(doc, 'span', `tg-ctx-badge ${stCls}`.trim(), stText));

        if (ex.exitCode !== null) {
          mLeft.appendChild(createEl(doc, 'span', 'tg-ctx-badge tg-ctx-mono', `exit ${ex.exitCode}`));
        }
        mLeft.appendChild(createEl(doc, 'span', '', `耗时 ${formatDuration(ex.durationMs)}`));
        if (ex.cwd) {
          mLeft.appendChild(createEl(doc, 'span', 'tg-ctx-mono', ex.cwd));
        }
        metaBar.appendChild(mLeft);

        const mRight = createEl(doc, 'div', 'tg-ctx-pill-group');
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
        rightCol.appendChild(item);
      }
    }

    split.appendChild(rightCol);
    card.appendChild(split);
    commandsSlot.appendChild(card);
  }

  /* --------------------------------------------------------------------------
   * 3.9 视图状态总控渲染
   * -------------------------------------------------------------------------- */
  function renderStateScreen(kind: 'loading' | 'error' | 'empty', title: string, desc: string): void {
    contentMounted = false;
    clearElement(bodySlot);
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
      bodySlot.appendChild(statsSlot);
      bodySlot.appendChild(compositionSlot);
      bodySlot.appendChild(timelineSlot);
      bodySlot.appendChild(eventsSlot);
      bodySlot.appendChild(browserSlot);
      bodySlot.appendChild(filesSlot);
      bodySlot.appendChild(commandsSlot);
      contentMounted = true;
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

    renderStats();
    renderComposition();
    renderTimeline();
    renderEvents();
    renderBrowser();
    renderFileActivity();
    renderCommandActivity();
  }

  /* --------------------------------------------------------------------------
   * 3.10 对外控制方法
   * -------------------------------------------------------------------------- */
  async function refresh(opts?: { forceRefresh?: boolean }): Promise<void> {
    if (unmounted) return;
    if (!currentConversationId) {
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
    } else {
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
      lastError = '';
      isLoading = false;
      isRefreshing = false;

      if (res && res.found) {
        emitBadgeUpdate(res);
      }
      renderAll();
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
    lastError = '';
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
    conversationEpoch += 1;
    if (liveRefreshTimer) {
      clearTimeout(liveRefreshTimer);
      liveRefreshTimer = null;
    }
    if (highlightTimer) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }
    stepRowElements.clear();
    stepDetailsCache.clear();
    clearElement(container);
  }

  // 挂载后自动触发首轮数据拉取
  void refresh();

  return {
    refresh,
    setConversation,
    notifyLiveUpdate,
    unmount
  };
}
