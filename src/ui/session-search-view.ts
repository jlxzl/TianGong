/**
 * 天工（TianGong）跨会话 / 跨端全文检索子视图组件
 * - 挂载于「用量洞察 -> 跨会话全文搜索」子页签（`#insights-search-mount`）
 * - 调用 `insights.searchStatus` 与 `insights.searchSessions` RPC
 * - 严格安全门禁：全量标准 DOM API（createElement / createTextNode / textContent），零 emoji、UTF-8 无 BOM
 * - 严格遵循冷静技术交互基线：持久化筛选栏保焦点、150ms 防闪烁延迟、seq 竞态丢弃、三态空态与筛选救援、弹窗焦点归还
 */

import type {
  SessionSearchIndexStatus,
  SessionSearchItem,
  SessionSearchRequest,
  SessionSearchResponse,
  SessionSearchRole,
  SessionSearchSource,
  SessionSearchStatusResponse,
  SessionSearchViewHandle,
  SessionSearchViewOptions
} from './insights-types';
import { formatExactInt } from '../core/number-format.mjs';

type SourceFilter = 'all' | SessionSearchSource;
type TimeRangeFilter = 'all' | '1d' | '7d' | '30d' | '180d';

const SEARCH_DEBOUNCE_MS = 200;
const LOADING_DELAY_MS = 150;
const MAX_QUERY_CHARS = 200;
const DEFAULT_PAGE_LIMIT = 30;
const DAY_MS = 24 * 3600 * 1000;
const COPY_FEEDBACK_MS = 3000;

const SOURCE_OPTIONS: ReadonlyArray<{ value: SourceFilter; label: string }> = [
  { value: 'all', label: '全部来源' },
  { value: 'antigravity', label: '仅 Antigravity' },
  { value: 'claude', label: '仅 Claude' }
];

const TIME_RANGE_OPTIONS: ReadonlyArray<{ value: TimeRangeFilter; label: string; days: number }> = [
  { value: 'all', label: '全部时间', days: 0 },
  { value: '1d', label: '近 24 小时', days: 1 },
  { value: '7d', label: '近 7 天', days: 7 },
  { value: '30d', label: '近 30 天', days: 30 },
  { value: '180d', label: '近 180 天', days: 180 }
];

const ROLE_META: Record<SessionSearchRole, { label: string; className: string }> = {
  error: { label: '报错', className: 'is-error' },
  command: { label: '命令', className: 'is-command' },
  user: { label: '用户', className: 'is-user' },
  assistant: { label: '助手', className: 'is-assistant' }
};

let instanceCounter = 0;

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

function setElHidden(el: HTMLElement, hide: boolean): void {
  el.hidden = hide;
  if (typeof el.toggleAttribute === 'function') {
    el.toggleAttribute('hidden', hide);
  } else if (hide) {
    el.setAttribute('hidden', '');
  } else {
    el.removeAttribute('hidden');
  }
}

function isElementConnectedSafe(el: Element | null | undefined): el is HTMLElement {
  if (!el || typeof el !== 'object') return false;
  if (typeof el.isConnected === 'boolean') return el.isConnected;
  return Boolean(typeof document !== 'undefined' && document.contains(el));
}

function isElementFocusableSafe(el: Element | null | undefined): el is HTMLElement {
  if (!el || !isElementConnectedSafe(el)) return false;
  if ((el as HTMLButtonElement).disabled || el.hasAttribute('disabled')) return false;
  let cur: any = el;
  let hops = 0;
  while (cur && hops < 64) {
    if (cur.nodeType === 1) {
      if (
        cur.hidden ||
        cur.inert === true ||
        (typeof cur.hasAttribute === 'function' && (cur.hasAttribute('hidden') || cur.hasAttribute('inert')))
      ) {
        return false;
      }
      if (cur.style && (cur.style.display === 'none' || cur.style.visibility === 'hidden')) {
        return false;
      }
      if (typeof getComputedStyle === 'function') {
        try {
          const cs = getComputedStyle(cur);
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) {
            return false;
          }
        } catch {
          // 忽略模拟节点读取样式异常
        }
      }
      const tag = typeof cur.tagName === 'string' ? cur.tagName.toUpperCase() : '';
      if (cur !== el && tag === 'FIELDSET' && (cur.disabled || cur.hasAttribute('disabled'))) {
        return false;
      }
    }
    if (typeof document !== 'undefined' && (cur === document.body || cur === document.documentElement)) {
      break;
    }
    cur = cur.parentNode || cur.host || null;
    hops += 1;
  }
  return true;
}

function focusElementSafely(el: HTMLElement): void {
  if (typeof el.focus !== 'function') return;
  try {
    el.focus({ preventScroll: true });
  } catch {
    try {
      el.focus();
    } catch {
      // 忽略模拟环境聚焦异常
    }
  }
}

function isDialogOpen(dlg: HTMLDialogElement): boolean {
  return Boolean(dlg.open || dlg.hasAttribute('open'));
}

function formatDateTime(tsMs: unknown, includeSeconds = false): string {
  const ms = Number(tsMs);
  if (!Number.isFinite(ms) || ms <= 0) return '--';
  try {
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) return '--';
    const pad = (x: number) => String(x).padStart(2, '0');
    const datePart = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const timePart = includeSeconds
      ? `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
      : `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return `${datePart} ${timePart}`;
  } catch {
    return '--';
  }
}

function formatWorkspaceShortPath(rawPath: string): string {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return '';
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return trimmed;
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length <= 2) return normalized;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

function truncateCodePoints(text: string, maxChars: number): string {
  if (!text || maxChars <= 0) return '';
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return `${chars.slice(0, maxChars).join('')}…`;
}

function normalizeRole(raw: unknown): SessionSearchRole {
  if (raw === 'error' || raw === 'command' || raw === 'user' || raw === 'assistant') {
    return raw;
  }
  return 'assistant';
}

function normalizeSource(raw: unknown): SessionSearchSource {
  return raw === 'claude' ? 'claude' : 'antigravity';
}

function normalizeErrorMessage(err: unknown): string {
  const msg = String((err as { message?: unknown })?.message || '').trim();
  return msg || '检索服务暂不可用，请稍后重试';
}

function appendHighlightedSnippet(
  parent: HTMLElement,
  doc: Document,
  snippet: string,
  fallbackText = ''
): void {
  const raw = typeof snippet === 'string' ? snippet : '';
  if (!raw) {
    const fallback = fallbackText.trim() || '（无摘要内容）';
    parent.appendChild(doc.createTextNode(truncateCodePoints(fallback, 180)));
    return;
  }

  let buf = '';
  let inMark = false;
  const flush = () => {
    if (!buf) return;
    if (inMark) {
      const mark = doc.createElement('mark');
      mark.className = 'tg-ss-mark';
      mark.textContent = buf;
      parent.appendChild(mark);
    } else {
      parent.appendChild(doc.createTextNode(buf));
    }
    buf = '';
  };

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '\u0001') {
      if (!inMark) {
        flush();
        inMark = true;
      }
    } else if (ch === '\u0002') {
      if (inMark) {
        flush();
        inMark = false;
      }
    } else {
      buf += ch;
    }
  }
  flush();

  if (!parent.firstChild) {
    const fallback = fallbackText.trim() || '（无摘要内容）';
    parent.appendChild(doc.createTextNode(truncateCodePoints(fallback, 180)));
  }
}

export function mountSessionSearchView(
  container: HTMLElement,
  options: SessionSearchViewOptions
): SessionSearchViewHandle {
  const doc = getOwnerDoc(container);
  const uid = `tg-ss-${++instanceCounter}`;

  let disposed = false;
  let requestSeq = 0;
  let statusSeq = 0;
  let activeCopyToken = 0;

  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let loadingTimer: ReturnType<typeof setTimeout> | null = null;
  let copyFeedbackTimer: ReturnType<typeof setTimeout> | null = null;

  let sourceFilter: SourceFilter = 'all';
  let workspaceFilter = '';
  let rangeFilter: TimeRangeFilter = 'all';
  let onlyErrors = false;
  let onlyCommands = false;

  let indexStatus: SessionSearchIndexStatus | null = null;
  let lastWorkspacesKey = '';
  let lastQuery = '';
  let lastResponse: SessionSearchResponse | null = null;
  let items: SessionSearchItem[] = [];
  let activeFromMs: number | undefined;

  let isSearching = false;
  let isLoadingMore = false;
  let showLoading = false;
  let lastError = '';
  let loadMoreError = '';
  let statusUnavailable = false;
  let lengthLimitHint = '';
  let pasteNoticeArmed = false;

  let previewReturnTarget: HTMLElement | null = null;

  function clearDebounceTimer(): void {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
  }

  function clearLoadingTimer(): void {
    if (loadingTimer !== null) {
      clearTimeout(loadingTimer);
      loadingTimer = null;
    }
  }

  function clearCopyFeedbackTimer(): void {
    if (copyFeedbackTimer !== null) {
      clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = null;
    }
  }

  function getDeepActiveElement(): HTMLElement | null {
    const rootNode = typeof root.getRootNode === 'function'
      ? (root.getRootNode() as ShadowRoot | Document | null)
      : null;
    const candidates: Array<Element | null | undefined> = [
      rootNode?.activeElement,
      doc.activeElement
    ];
    for (const start of candidates) {
      let cur: Element | null = start || null;
      let hops = 0;
      while (cur && (cur as HTMLElement).shadowRoot?.activeElement && hops < 8) {
        const next = (cur as HTMLElement).shadowRoot!.activeElement;
        if (!next || next === cur) break;
        cur = next;
        hops += 1;
      }
      if (cur && cur !== doc.body && cur !== doc.documentElement) {
        return cur as HTMLElement;
      }
    }
    return null;
  }

  function hasActiveFilters(): boolean {
    return (
      sourceFilter !== 'all' ||
      workspaceFilter !== '' ||
      rangeFilter !== 'all' ||
      onlyErrors ||
      onlyCommands
    );
  }

  function resetAllFilters(): void {
    sourceFilter = 'all';
    workspaceFilter = '';
    rangeFilter = 'all';
    onlyErrors = false;
    onlyCommands = false;
    sourceSelect.value = 'all';
    wsSelect.value = '';
    rangeSelect.value = 'all';
    errorsCheckbox.checked = false;
    commandsCheckbox.checked = false;
  }

  clearElement(container);

  const root = createEl(doc, 'div', 'tg-ss-root');
  root.setAttribute('data-tg-session-search', 'root');

  // 1. L4 状态 / 降级横幅
  const bannerEl = createEl(doc, 'div', 'tg-ss-banner');
  bannerEl.setAttribute('role', 'status');
  bannerEl.setAttribute('aria-live', 'polite');
  setElHidden(bannerEl, true);

  // 2. 持久化搜索与筛选工具栏（更新结果时绝不重建，严格保持键盘焦点）
  const toolbarEl = createEl(doc, 'div', 'tg-ss-toolbar');

  const searchRowEl = createEl(doc, 'div', 'tg-ss-search-row');
  const searchInput = createEl(doc, 'input', 'tg-ss-input') as HTMLInputElement;
  searchInput.type = 'search';
  searchInput.maxLength = MAX_QUERY_CHARS;
  searchInput.setAttribute('maxlength', String(MAX_QUERY_CHARS));
  searchInput.placeholder = '搜索跨会话内容、命令或报错（>=3 字走 FTS5 子串索引）';
  searchInput.setAttribute('aria-label', '搜索跨会话内容、命令或报错');

  const clearBtn = createEl(doc, 'button', 'btn btn-sm tg-ss-clear-btn', '清空') as HTMLButtonElement;
  clearBtn.type = 'button';
  clearBtn.setAttribute('aria-label', '清空搜索关键词');
  setElHidden(clearBtn, true);

  const metaCountEl = createEl(doc, 'span', 'tg-ss-meta-count', '准备检索…');
  metaCountEl.setAttribute('aria-live', 'polite');

  searchRowEl.append(searchInput, clearBtn, metaCountEl);

  const filtersRowEl = createEl(doc, 'div', 'tg-ss-filters');

  const sourceSelect = createEl(doc, 'select', 'tg-ss-select') as HTMLSelectElement;
  sourceSelect.setAttribute('aria-label', '来源筛选');
  for (const optDef of SOURCE_OPTIONS) {
    const opt = createEl(doc, 'option', undefined, optDef.label) as HTMLOptionElement;
    opt.value = optDef.value;
    sourceSelect.appendChild(opt);
  }
  sourceSelect.value = 'all';

  const claudeHintEl = createEl(doc, 'span', 'tg-ss-inline-hint');
  claudeHintEl.appendChild(doc.createTextNode('Claude 历史未开启'));
  const openClaudeSettingsBtn = createEl(doc, 'button', 'btn btn-sm btn-ghost', '去设置开启') as HTMLButtonElement;
  openClaudeSettingsBtn.type = 'button';
  openClaudeSettingsBtn.addEventListener('click', () => {
    options.onOpenSettings?.();
  });
  claudeHintEl.appendChild(openClaudeSettingsBtn);
  setElHidden(claudeHintEl, true);

  const wsSelect = createEl(doc, 'select', 'tg-ss-select') as HTMLSelectElement;
  wsSelect.setAttribute('aria-label', '工作区筛选');
  const defaultWsOpt = createEl(doc, 'option', undefined, '全部工作区') as HTMLOptionElement;
  defaultWsOpt.value = '';
  wsSelect.appendChild(defaultWsOpt);
  wsSelect.value = '';

  const rangeSelect = createEl(doc, 'select', 'tg-ss-select') as HTMLSelectElement;
  rangeSelect.setAttribute('aria-label', '时间范围筛选');
  for (const optDef of TIME_RANGE_OPTIONS) {
    const opt = createEl(doc, 'option', undefined, optDef.label) as HTMLOptionElement;
    opt.value = optDef.value;
    rangeSelect.appendChild(opt);
  }
  rangeSelect.value = 'all';

  const errorsLabel = createEl(doc, 'label', 'tg-ss-check');
  const errorsCheckbox = createEl(doc, 'input') as HTMLInputElement;
  errorsCheckbox.type = 'checkbox';
  errorsCheckbox.setAttribute('data-filter', 'onlyErrors');
  errorsLabel.append(errorsCheckbox, createEl(doc, 'span', undefined, '仅报错'));

  const commandsLabel = createEl(doc, 'label', 'tg-ss-check');
  const commandsCheckbox = createEl(doc, 'input') as HTMLInputElement;
  commandsCheckbox.type = 'checkbox';
  commandsCheckbox.setAttribute('data-filter', 'onlyCommands');
  commandsLabel.append(commandsCheckbox, createEl(doc, 'span', undefined, '仅命令'));

  filtersRowEl.append(
    sourceSelect,
    claudeHintEl,
    wsSelect,
    rangeSelect,
    errorsLabel,
    commandsLabel
  );

  const queryHintEl = createEl(doc, 'div', 'tg-ss-query-hint');
  queryHintEl.setAttribute('role', 'status');
  queryHintEl.setAttribute('aria-live', 'polite');
  setElHidden(queryHintEl, true);

  toolbarEl.append(searchRowEl, filtersRowEl, queryHintEl);

  // 3. 四态区域（加载态、错误态、空态、结果列表 + 分页）
  const loadingEl = createEl(doc, 'div', 'tg-ss-loading', '正在检索跨会话记录…');
  loadingEl.setAttribute('role', 'status');
  loadingEl.setAttribute('aria-live', 'polite');
  setElHidden(loadingEl, true);

  const errorEl = createEl(doc, 'div', 'tg-ss-error');
  errorEl.setAttribute('role', 'alert');
  setElHidden(errorEl, true);

  const emptyEl = createEl(doc, 'div', 'tg-ss-empty');
  setElHidden(emptyEl, true);

  const resultsEl = createEl(doc, 'div', 'tg-ss-results');
  setElHidden(resultsEl, true);

  const pagerEl = createEl(doc, 'div', 'tg-ss-pager');
  const loadMoreBtn = createEl(doc, 'button', 'btn btn-sm tg-ss-load-more', '加载更多') as HTMLButtonElement;
  loadMoreBtn.type = 'button';
  const pagerErrorEl = createEl(doc, 'span', 'tg-ss-inline-hint is-error');
  pagerErrorEl.setAttribute('role', 'alert');
  setElHidden(pagerErrorEl, true);
  pagerEl.append(loadMoreBtn, pagerErrorEl);
  setElHidden(pagerEl, true);

  // 4. Claude 只读预览 <dialog>
  const previewDialog = createEl(doc, 'dialog', 'tg-ss-preview-dialog') as HTMLDialogElement;
  previewDialog.setAttribute('closedby', 'any');
  const previewTitleId = `${uid}-preview-title`;
  previewDialog.setAttribute('aria-labelledby', previewTitleId);

  const previewHeadEl = createEl(doc, 'div', 'tg-ss-preview-head');
  const previewTitleEl = createEl(doc, 'h3', undefined, 'Claude 会话只读预览');
  previewTitleEl.id = previewTitleId;
  const previewCloseTopBtn = createEl(doc, 'button', 'btn btn-sm btn-ghost', '关闭') as HTMLButtonElement;
  previewCloseTopBtn.type = 'button';
  previewCloseTopBtn.setAttribute('aria-label', '关闭只读预览');
  previewHeadEl.append(previewTitleEl, previewCloseTopBtn);

  const previewMetaEl = createEl(doc, 'div', 'tg-ss-preview-meta');
  const previewBodyEl = createEl(doc, 'div', 'tg-ss-preview-body');
  previewBodyEl.tabIndex = 0;

  const previewActionsEl = createEl(doc, 'div', 'tg-ss-preview-actions');
  const previewCopyBtn = createEl(doc, 'button', 'btn btn-sm', '复制文件路径') as HTMLButtonElement;
  previewCopyBtn.type = 'button';
  const previewCopyFeedbackEl = createEl(doc, 'span', 'tg-ss-inline-hint');
  previewCopyFeedbackEl.setAttribute('role', 'status');
  previewCopyFeedbackEl.setAttribute('aria-live', 'polite');
  setElHidden(previewCopyFeedbackEl, true);
  const previewCloseBottomBtn = createEl(doc, 'button', 'btn btn-sm btn-ghost', '关闭') as HTMLButtonElement;
  previewCloseBottomBtn.type = 'button';
  previewActionsEl.append(previewCopyFeedbackEl, previewCopyBtn, previewCloseBottomBtn);

  previewDialog.append(previewHeadEl, previewMetaEl, previewBodyEl, previewActionsEl);

  root.append(
    bannerEl,
    toolbarEl,
    loadingEl,
    errorEl,
    emptyEl,
    resultsEl,
    pagerEl,
    previewDialog
  );
  container.appendChild(root);

  let activePreviewCopyPath = '';
  let bannerRefreshBtn: HTMLButtonElement | null = null;
  let statusRefreshInFlight = false;

  function renderBanner(): void {
    if (disposed) return;
    clearElement(bannerEl);
    bannerEl.classList.remove('is-warn', 'is-info');
    bannerRefreshBtn = null;

    if (!indexStatus) {
      setElHidden(bannerEl, true);
      return;
    }

    const disabled = indexStatus.enabled === false;
    const noFts = !indexStatus.ftsAvailable;
    const building = Boolean(indexStatus.indexing || (indexStatus.enabled && indexStatus.totalDocs === 0));

    if (!disabled && !noFts && !building) {
      setElHidden(bannerEl, true);
      return;
    }

    const msgParts: string[] = [];
    if (disabled) {
      msgParts.push('跨会话全文检索索引已在设置中关闭');
    }
    if (noFts) {
      msgParts.push('当前环境不支持 FTS5 子串索引，已降级为 LIKE 检索（最多 200 行参与）');
    }
    if (!disabled && building) {
      const filesText = formatExactInt(indexStatus.totalFiles);
      const docsText = formatExactInt(indexStatus.totalDocs);
      const prefix = indexStatus.indexing ? '后台索引构建中' : '尚未完成首轮索引';
      msgParts.push(`${prefix}，已索引 ${filesText} 份文件 · ${docsText} 条文档`);
    }

    bannerEl.classList.add(disabled || noFts ? 'is-warn' : 'is-info');
    bannerEl.appendChild(createEl(doc, 'span', undefined, msgParts.join('；')));

    if (disabled) {
      const settingsBtn = createEl(doc, 'button', 'btn btn-sm', '前往设置开启') as HTMLButtonElement;
      settingsBtn.type = 'button';
      settingsBtn.addEventListener('click', () => {
        options.onOpenSettings?.();
      });
      bannerEl.appendChild(settingsBtn);
    }

    if (!disabled && building) {
      const refreshBtn = createEl(doc, 'button', 'btn btn-sm', '刷新状态') as HTMLButtonElement;
      refreshBtn.type = 'button';
      refreshBtn.disabled = statusRefreshInFlight;
      if (statusRefreshInFlight) {
        refreshBtn.setAttribute('aria-busy', 'true');
      } else {
        refreshBtn.removeAttribute('aria-busy');
      }
      refreshBtn.addEventListener('click', () => {
        void fetchStatus(true);
      });
      bannerRefreshBtn = refreshBtn;
      bannerEl.appendChild(refreshBtn);
    }

    setElHidden(bannerEl, false);
  }

  function syncClaudeHint(): void {
    if (!indexStatus) {
      setElHidden(claudeHintEl, true);
      return;
    }
    setElHidden(claudeHintEl, indexStatus.claudeEnabled !== false);
  }

  function syncWorkspaceOptions(rawWorkspaces: string[] | undefined): void {
    const cleaned = Array.isArray(rawWorkspaces)
      ? [...new Set(rawWorkspaces.map((w) => String(w || '').trim()).filter(Boolean))]
      : [];
    const selected = workspaceFilter;
    const merged = selected && !cleaned.includes(selected) ? [selected, ...cleaned] : cleaned;
    const nextKey = merged.join('\n');
    if (nextKey === lastWorkspacesKey && wsSelect.value === selected) {
      return;
    }
    lastWorkspacesKey = nextKey;

    const shortCounts = new Map<string, number>();
    const shortMap = new Map<string, string>();
    for (const ws of merged) {
      const short = formatWorkspaceShortPath(ws) || ws;
      shortMap.set(ws, short);
      shortCounts.set(short, (shortCounts.get(short) || 0) + 1);
    }

    clearElement(wsSelect);
    const allOpt = createEl(doc, 'option', undefined, '全部工作区') as HTMLOptionElement;
    allOpt.value = '';
    wsSelect.appendChild(allOpt);

    for (const ws of merged) {
      const short = shortMap.get(ws) || ws;
      const label = (shortCounts.get(short) || 0) > 1 ? ws.replace(/\\/g, '/') : short;
      const opt = createEl(doc, 'option', undefined, label) as HTMLOptionElement;
      opt.value = ws;
      opt.title = ws;
      wsSelect.appendChild(opt);
    }
    wsSelect.value = selected;
  }

  function updateQueryHint(): void {
    const trimmed = searchInput.value.trim();
    const cpLen = Array.from(trimmed).length;
    const ftsAvail = lastResponse ? lastResponse.ftsAvailable : (indexStatus ? indexStatus.ftsAvailable : true);

    queryHintEl.classList.remove('is-warn');
    if (trimmed.length > MAX_QUERY_CHARS) {
      queryHintEl.textContent = `搜索关键词最多支持 ${MAX_QUERY_CHARS} 个字符，请精简后再试`;
      queryHintEl.classList.add('is-warn');
      setElHidden(queryHintEl, false);
      return;
    }
    if (lengthLimitHint) {
      queryHintEl.textContent = lengthLimitHint;
      queryHintEl.classList.add('is-warn');
      setElHidden(queryHintEl, false);
      return;
    }
    if (cpLen >= 1 && cpLen < 3 && ftsAvail) {
      queryHintEl.textContent = '输入不足 3 字，当前走 LIKE 降级检索（最多 200 行参与）';
      setElHidden(queryHintEl, false);
      return;
    }
    queryHintEl.textContent = '';
    setElHidden(queryHintEl, true);
  }

  function updateMetaCount(): void {
    if (lastError) {
      metaCountEl.textContent = '检索失败';
      return;
    }
    if (lastQuery && lastResponse) {
      const totalStr = formatExactInt(lastResponse.total);
      if (items.length < lastResponse.total) {
        metaCountEl.textContent = `命中 ${totalStr} 条（已显示 ${formatExactInt(items.length)}）`;
      } else if (lastResponse.degradedLike && lastResponse.total >= 200) {
        metaCountEl.textContent = `命中 ${totalStr} 条（LIKE 上限 200）`;
      } else {
        metaCountEl.textContent = `命中 ${totalStr} 条`;
      }
      return;
    }
    if (indexStatus) {
      metaCountEl.textContent = `已索引 ${formatExactInt(indexStatus.totalFiles)} 份文件 · ${formatExactInt(indexStatus.totalDocs)} 条文档`;
      return;
    }
    metaCountEl.textContent = statusUnavailable ? '索引状态暂不可用' : '准备检索…';
  }

  function createResultCard(item: SessionSearchItem): HTMLElement {
    const source = normalizeSource(item.source);
    const role = normalizeRole(item.role);
    const roleMeta = ROLE_META[role];

    const card = createEl(doc, 'article', 'tg-ss-item');

    const head = createEl(doc, 'div', 'tg-ss-item-head');
    const sourceBadge = createEl(
      doc,
      'span',
      `tg-ss-badge ${source === 'claude' ? 'is-claude' : 'is-ag'}`,
      source === 'claude' ? 'Claude' : 'Antigravity'
    );
    const roleBadge = createEl(doc, 'span', `tg-ss-role ${roleMeta.className}`, roleMeta.label);

    const displayTitle = (typeof item.title === 'string' && item.title.trim()) || item.conversationId || '未命名会话';
    const titleEl = createEl(doc, 'span', 'tg-ss-item-title', displayTitle);
    titleEl.title = `${displayTitle}（${item.conversationId} · 轮次 #${item.turnIndex}）`;

    const wsShort = item.workspacePath ? formatWorkspaceShortPath(item.workspacePath) : '未指定工作区';
    const wsEl = createEl(doc, 'span', 'tg-ss-item-ws', wsShort);
    if (item.workspacePath) {
      wsEl.title = item.workspacePath;
    }

    const timeEl = createEl(doc, 'span', 'tg-ss-item-time', formatDateTime(item.ts));
    head.append(sourceBadge, roleBadge, titleEl, wsEl, timeEl);

    const snippetEl = createEl(doc, 'p', 'tg-ss-snippet');
    appendHighlightedSnippet(snippetEl, doc, item.snippet, item.body || item.cmdOrErr || item.title);

    const actionsEl = createEl(doc, 'div', 'tg-ss-item-actions');
    if (source === 'antigravity') {
      const navBtn = createEl(doc, 'button', 'btn btn-sm', '定位会话') as HTMLButtonElement;
      navBtn.type = 'button';
      navBtn.setAttribute('data-action', 'navigate-conversation');
      navBtn.disabled = !item.conversationId;
      navBtn.addEventListener('click', () => {
        if (item.conversationId) {
          options.onNavigateConversation?.(item.conversationId);
        }
      });
      actionsEl.appendChild(navBtn);
    } else {
      const previewBtn = createEl(doc, 'button', 'btn btn-sm', '只读预览') as HTMLButtonElement;
      previewBtn.type = 'button';
      previewBtn.setAttribute('data-action', 'preview-claude');
      previewBtn.addEventListener('click', () => {
        openPreviewDialog(item, previewBtn);
      });
      actionsEl.appendChild(previewBtn);
    }

    card.append(head, snippetEl, actionsEl);
    return card;
  }

  function renderErrorState(): void {
    clearElement(errorEl);
    errorEl.appendChild(createEl(doc, 'p', undefined, `检索失败：${lastError}`));
    const retryBtn = createEl(doc, 'button', 'btn btn-sm', '重试') as HTMLButtonElement;
    retryBtn.type = 'button';
    retryBtn.addEventListener('click', () => {
      if (isSearching || disposed) return;
      retryBtn.disabled = true;
      retryBtn.setAttribute('aria-busy', 'true');
      retryBtn.textContent = '正在重试…';
      void executeSearch({ offset: 0 });
      if (!isSearching && !disposed && lastError) {
        retryBtn.disabled = false;
        retryBtn.removeAttribute('aria-busy');
        retryBtn.textContent = '重试';
      }
    });
    errorEl.appendChild(retryBtn);
  }

  function renderEmptyState(): void {
    clearElement(emptyEl);
    const effectiveStatus = indexStatus || lastResponse?.indexStatus;
    const totalDocs = effectiveStatus?.totalDocs ?? null;

    if (!lastQuery) {
      emptyEl.appendChild(createEl(doc, 'p', undefined, '输入关键词开始跨会话全文搜索'));
      const guideText = totalDocs === 0
        ? '索引库当前暂无可检索数据，待后台首轮索引完成或启用索引后即可搜索。'
        : '支持检索历史对话内容、执行命令与报错摘要（>=3 字走 FTS5 子串索引，1-2 字自动降级 LIKE）。';
      emptyEl.appendChild(createEl(doc, 'p', undefined, guideText));
      return;
    }

    if (totalDocs === 0) {
      emptyEl.appendChild(createEl(doc, 'p', undefined, '暂无可检索数据'));
      const desc = effectiveStatus?.enabled === false
        ? '跨会话全文检索索引已在设置中关闭，暂未收录可检索文档。'
        : (effectiveStatus?.indexing
          ? '后台正在构建首轮索引，请稍后刷新状态重试。'
          : '索引库尚未收录任何会话文档。');
      emptyEl.appendChild(createEl(doc, 'p', undefined, desc));
      if (effectiveStatus?.enabled === false) {
        const goBtn = createEl(doc, 'button', 'btn btn-sm', '前往设置开启') as HTMLButtonElement;
        goBtn.type = 'button';
        goBtn.addEventListener('click', () => {
          options.onOpenSettings?.();
        });
        emptyEl.appendChild(goBtn);
      } else {
        const clearInputBtn = createEl(doc, 'button', 'btn btn-sm btn-ghost', '清空关键词') as HTMLButtonElement;
        clearInputBtn.type = 'button';
        clearInputBtn.addEventListener('click', () => {
          clearQueryAndFocus();
        });
        emptyEl.appendChild(clearInputBtn);
      }
      return;
    }

    emptyEl.appendChild(createEl(doc, 'p', undefined, '当前条件无匹配结果'));
    if (hasActiveFilters()) {
      emptyEl.appendChild(createEl(doc, 'p', undefined, '当前存在来源、工作区、时间或类型筛选条件，可一键清除后重查。'));
      const resetBtn = createEl(doc, 'button', 'btn btn-sm btn-accent', '清除筛选') as HTMLButtonElement;
      resetBtn.type = 'button';
      resetBtn.addEventListener('click', () => {
        resetAllFilters();
        void executeSearch({ offset: 0 });
      });
      emptyEl.appendChild(resetBtn);
    } else {
      emptyEl.appendChild(createEl(doc, 'p', undefined, '可更换关键词或清空输入后重新搜索。'));
      const clearInputBtn = createEl(doc, 'button', 'btn btn-sm', '清空关键词') as HTMLButtonElement;
      clearInputBtn.type = 'button';
      clearInputBtn.addEventListener('click', () => {
        clearQueryAndFocus();
      });
      emptyEl.appendChild(clearInputBtn);
    }
  }

  function syncPager(): void {
    const showPager = Boolean(!showLoading && !lastError && items.length > 0 && lastResponse?.hasMore);
    setElHidden(pagerEl, !showPager);
    if (!showPager) {
      setElHidden(pagerErrorEl, true);
      pagerErrorEl.textContent = '';
      return;
    }
    loadMoreBtn.disabled = isLoadingMore;
    loadMoreBtn.setAttribute('aria-busy', String(isLoadingMore));
    loadMoreBtn.textContent = isLoadingMore ? '正在加载更多…' : (loadMoreError ? '重试加载更多' : '加载更多');
    if (loadMoreError) {
      pagerErrorEl.textContent = loadMoreError;
      setElHidden(pagerErrorEl, false);
    } else {
      pagerErrorEl.textContent = '';
      setElHidden(pagerErrorEl, true);
    }
  }

  function renderStateArea(opts: { rebuildResults?: boolean } = {}): void {
    if (disposed) return;

    if (showLoading) {
      setElHidden(loadingEl, false);
      setElHidden(errorEl, true);
      setElHidden(emptyEl, true);
      setElHidden(resultsEl, true);
      setElHidden(pagerEl, true);
      return;
    }

    setElHidden(loadingEl, true);

    if (lastError) {
      renderErrorState();
      setElHidden(errorEl, false);
      setElHidden(emptyEl, true);
      setElHidden(resultsEl, true);
      setElHidden(pagerEl, true);
      return;
    }

    setElHidden(errorEl, true);

    if (items.length === 0) {
      clearElement(resultsEl);
      renderEmptyState();
      setElHidden(emptyEl, false);
      setElHidden(resultsEl, true);
      setElHidden(pagerEl, true);
      return;
    }

    setElHidden(emptyEl, true);
    if (opts.rebuildResults) {
      clearElement(resultsEl);
      for (const item of items) {
        resultsEl.appendChild(createResultCard(item));
      }
    }
    setElHidden(resultsEl, false);
    syncPager();
  }

  function appendMetaPair(parent: HTMLElement, label: string, valueNode: Node | string): void {
    const row = createEl(doc, 'span');
    row.appendChild(createEl(doc, 'strong', undefined, `${label}：`));
    if (typeof valueNode === 'string') {
      row.appendChild(doc.createTextNode(valueNode));
    } else {
      row.appendChild(valueNode);
    }
    parent.appendChild(row);
  }

  function closePreviewDialog(): void {
    clearCopyFeedbackTimer();
    if (typeof previewDialog.close === 'function') {
      if (isDialogOpen(previewDialog)) {
        previewDialog.close();
      }
      return;
    }
    if (isDialogOpen(previewDialog)) {
      previewDialog.open = false;
      previewDialog.removeAttribute('open');
      restorePreviewFocus();
    }
  }

  function restorePreviewFocus(): void {
    clearCopyFeedbackTimer();
    if (isDialogOpen(previewDialog)) return;
    const target = previewReturnTarget;
    previewReturnTarget = null;
    if (disposed || !target || !isElementConnectedSafe(target) || !isElementFocusableSafe(target)) {
      return;
    }
    focusElementSafely(target);
  }

  function openPreviewDialog(item: SessionSearchItem, triggerBtn: HTMLButtonElement): void {
    if (disposed) return;

    if (!isDialogOpen(previewDialog)) {
      const active = getDeepActiveElement();
      const candidate = active && !previewDialog.contains(active) && isElementConnectedSafe(active)
        ? active
        : triggerBtn;
      previewReturnTarget = candidate && !previewDialog.contains(candidate) && isElementConnectedSafe(candidate)
        ? candidate
        : null;
    }

    clearCopyFeedbackTimer();
    activeCopyToken += 1;
    previewCopyFeedbackEl.textContent = '';
    previewCopyFeedbackEl.classList.remove('is-error', 'is-success');
    setElHidden(previewCopyFeedbackEl, true);

    const role = normalizeRole(item.role);
    const roleMeta = ROLE_META[role];
    const displayTitle = (typeof item.title === 'string' && item.title.trim()) || item.conversationId || '未命名会话';
    previewTitleEl.textContent = `Claude 会话只读预览 · ${displayTitle}`;

    clearElement(previewMetaEl);
    appendMetaPair(previewMetaEl, '会话 ID', item.conversationId || '-');
    appendMetaPair(previewMetaEl, '轮次', `#${Number.isFinite(Number(item.turnIndex)) ? Number(item.turnIndex) : 0}`);
    appendMetaPair(previewMetaEl, '标题', displayTitle);
    appendMetaPair(previewMetaEl, '工作区', item.workspacePath || '未指定工作区');
    appendMetaPair(previewMetaEl, '时间', formatDateTime(item.ts, true));
    appendMetaPair(previewMetaEl, '角色', createEl(doc, 'span', `tg-ss-role ${roleMeta.className}`, roleMeta.label));

    clearElement(previewBodyEl);
    previewBodyEl.appendChild(createEl(doc, 'div', undefined, '正文内容'));
    previewBodyEl.appendChild(createEl(doc, 'pre', 'tg-ss-preview-code', item.body || '（正文为空）'));

    if (typeof item.cmdOrErr === 'string' && item.cmdOrErr.trim()) {
      previewBodyEl.appendChild(createEl(doc, 'div', undefined, '命令 / 报错详情'));
      previewBodyEl.appendChild(createEl(doc, 'pre', 'tg-ss-preview-code', item.cmdOrErr));
    }

    const pathsWrap = createEl(doc, 'div', 'tg-ss-preview-paths');
    const sourcePath = typeof item.sourcePath === 'string' ? item.sourcePath.trim() : '';
    const filePaths = Array.isArray(item.filePaths)
      ? item.filePaths.map((p) => String(p || '').trim()).filter(Boolean)
      : [];

    const sourceLine = createEl(doc, 'div');
    sourceLine.appendChild(createEl(doc, 'strong', undefined, '源文件：'));
    sourceLine.appendChild(createEl(doc, 'code', undefined, sourcePath || '未记录源文件路径'));
    pathsWrap.appendChild(sourceLine);

    if (filePaths.length > 0) {
      const filesHeader = createEl(doc, 'div');
      filesHeader.appendChild(createEl(doc, 'strong', undefined, `关联文件（${formatExactInt(filePaths.length)}）：`));
      pathsWrap.appendChild(filesHeader);
      for (const fp of filePaths) {
        const fpRow = createEl(doc, 'div');
        fpRow.appendChild(createEl(doc, 'code', undefined, fp));
        pathsWrap.appendChild(fpRow);
      }
    }
    previewBodyEl.appendChild(pathsWrap);

    activePreviewCopyPath = sourcePath || filePaths[0] || '';
    previewCopyBtn.disabled = !activePreviewCopyPath;
    previewBodyEl.scrollTop = 0;

    if (typeof previewDialog.showModal === 'function') {
      if (!previewDialog.open) {
        previewDialog.showModal();
      }
    } else {
      previewDialog.open = true;
      previewDialog.setAttribute('open', '');
    }
  }

  async function handleCopyPreviewPath(): Promise<void> {
    if (disposed || !activePreviewCopyPath) return;
    const pathToCopy = activePreviewCopyPath;
    const token = ++activeCopyToken;
    clearCopyFeedbackTimer();

    const showFeedback = (msg: string, isErr: boolean) => {
      previewCopyFeedbackEl.textContent = msg;
      previewCopyFeedbackEl.classList.toggle('is-error', isErr);
      previewCopyFeedbackEl.classList.toggle('is-success', !isErr);
      setElHidden(previewCopyFeedbackEl, false);
      copyFeedbackTimer = setTimeout(() => {
        copyFeedbackTimer = null;
        if (disposed || token !== activeCopyToken) return;
        previewCopyFeedbackEl.textContent = '';
        previewCopyFeedbackEl.classList.remove('is-error', 'is-success');
        setElHidden(previewCopyFeedbackEl, true);
      }, COPY_FEEDBACK_MS);
    };

    if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
      showFeedback('当前环境不支持剪贴板写入，请手动复制', true);
      options.onToast?.('当前环境不支持剪贴板写入，请手动复制路径', 'error');
      return;
    }

    try {
      await navigator.clipboard.writeText(pathToCopy);
      if (disposed || token !== activeCopyToken) return;
      showFeedback('已复制文件路径', false);
      options.onToast?.('已复制文件路径', 'success');
    } catch {
      if (disposed || token !== activeCopyToken) return;
      showFeedback('复制失败，请手动选中路径复制', true);
      options.onToast?.('复制文件路径失败，请手动选中复制', 'error');
    }
  }

  previewDialog.addEventListener('close', restorePreviewFocus);
  previewDialog.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !isDialogOpen(previewDialog)) return;
    e.stopPropagation();
    const isNativeDialog = typeof HTMLDialogElement !== 'undefined' && previewDialog instanceof HTMLDialogElement;
    if (!isNativeDialog) {
      closePreviewDialog();
    }
  });
  previewCloseTopBtn.addEventListener('click', closePreviewDialog);
  previewCloseBottomBtn.addEventListener('click', closePreviewDialog);
  previewCopyBtn.addEventListener('click', () => {
    void handleCopyPreviewPath();
  });

  // closedby="any" 降级：仅左键点击模态遮罩外部时关闭
  if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
    let pressedOutside = false;
    const isOutside = (e: PointerEvent) => {
      if (typeof previewDialog.getBoundingClientRect !== 'function') return false;
      const r = previewDialog.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return false;
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    previewDialog.addEventListener('pointerdown', (e: Event) => {
      const pe = e as PointerEvent;
      pressedOutside = pe.button === 0 && pe.target === previewDialog && isOutside(pe);
    });
    previewDialog.addEventListener('pointerup', (e: Event) => {
      const pe = e as PointerEvent;
      if (pressedOutside && pe.button === 0 && pe.target === previewDialog && isOutside(pe)) {
        closePreviewDialog();
      }
      pressedOutside = false;
    });
  }

  function resetToIdleState(): void {
    clearLoadingTimer();
    requestSeq += 1;
    isSearching = false;
    isLoadingMore = false;
    showLoading = false;
    lastError = '';
    loadMoreError = '';
    lastQuery = '';
    lastResponse = null;
    items = [];
    activeFromMs = undefined;
    lengthLimitHint = '';
    pasteNoticeArmed = false;
    updateQueryHint();
    updateMetaCount();
    renderStateArea({ rebuildResults: true });
  }

  function clearQueryAndFocus(): void {
    clearDebounceTimer();
    searchInput.value = '';
    lengthLimitHint = '';
    pasteNoticeArmed = false;
    setElHidden(clearBtn, true);
    resetToIdleState();
    focusElementSafely(searchInput);
  }

  function buildSearchParams(query: string, offset: number): SessionSearchRequest {
    const params: SessionSearchRequest = {
      query,
      limit: DEFAULT_PAGE_LIMIT,
      offset
    };
    if (sourceFilter === 'antigravity' || sourceFilter === 'claude') {
      params.sources = [sourceFilter];
    }
    if (workspaceFilter) {
      params.workspaceRoot = workspaceFilter;
    }
    if (offset === 0) {
      const rangeDef = TIME_RANGE_OPTIONS.find((r) => r.value === rangeFilter);
      activeFromMs = rangeDef && rangeDef.days > 0
        ? Math.max(0, Date.now() - rangeDef.days * DAY_MS)
        : undefined;
    }
    if (typeof activeFromMs === 'number') {
      params.fromMs = activeFromMs;
    }
    if (onlyErrors) {
      params.onlyErrors = true;
    }
    if (onlyCommands) {
      params.onlyCommands = true;
    }
    return params;
  }

  async function executeSearch({ offset = 0 }: { offset?: number } = {}): Promise<void> {
    if (disposed) return;

    const isAppend = offset > 0;
    const rawTrimmed = isAppend ? lastQuery : searchInput.value.trim();

    if (!rawTrimmed) {
      if (!isAppend) {
        resetToIdleState();
      }
      return;
    }

    if (rawTrimmed.length > MAX_QUERY_CHARS) {
      clearLoadingTimer();
      updateQueryHint();
      return;
    }

    if (isAppend && (isSearching || isLoadingMore || !lastResponse?.hasMore)) {
      return;
    }

    const seq = isAppend ? requestSeq : ++requestSeq;
    const params = buildSearchParams(rawTrimmed, offset);

    if (isAppend) {
      isLoadingMore = true;
      loadMoreError = '';
      syncPager();
    } else {
      clearLoadingTimer();
      isSearching = true;
      isLoadingMore = false;
      lastError = '';
      loadMoreError = '';
      showLoading = false;
      loadingTimer = setTimeout(() => {
        loadingTimer = null;
        if (disposed || seq !== requestSeq) return;
        showLoading = true;
        renderStateArea();
      }, LOADING_DELAY_MS);
    }

    try {
      const res = (await options.callHost('insights.searchSessions', params as unknown as Record<string, unknown>)) as
        | SessionSearchResponse
        | undefined;

      if (disposed || seq !== requestSeq) return;

      if (!isAppend) {
        clearLoadingTimer();
        isSearching = false;
        showLoading = false;
      } else {
        isLoadingMore = false;
      }

      if (!res || typeof res !== 'object' || !Array.isArray(res.items)) {
        throw new Error('服务端未返回有效的检索结果');
      }

      if (res.indexStatus && typeof res.indexStatus === 'object') {
        statusUnavailable = false;
        indexStatus = res.indexStatus;
        renderBanner();
        syncWorkspaceOptions(indexStatus.workspaces);
        syncClaudeHint();
      }

      lastQuery = rawTrimmed;
      lastResponse = res;
      lastError = '';
      loadMoreError = '';

      if (isAppend) {
        for (const item of res.items) {
          items.push(item);
          resultsEl.appendChild(createResultCard(item));
        }
        updateQueryHint();
        updateMetaCount();
        renderStateArea({ rebuildResults: false });
      } else {
        items = [...res.items];
        updateQueryHint();
        updateMetaCount();
        renderStateArea({ rebuildResults: true });
      }
    } catch (err) {
      if (disposed || seq !== requestSeq) return;
      if (isAppend) {
        isLoadingMore = false;
        loadMoreError = `加载更多失败：${normalizeErrorMessage(err)}`;
        syncPager();
      } else {
        clearLoadingTimer();
        isSearching = false;
        showLoading = false;
        lastQuery = rawTrimmed;
        lastResponse = null;
        activeFromMs = undefined;
        lastError = normalizeErrorMessage(err);
        items = [];
        updateQueryHint();
        updateMetaCount();
        renderStateArea({ rebuildResults: true });
      }
    }
  }

  async function fetchStatus(manual: boolean): Promise<boolean> {
    if (disposed) return false;
    const seq = ++statusSeq;
    statusRefreshInFlight = true;
    if (bannerRefreshBtn) {
      bannerRefreshBtn.disabled = true;
      bannerRefreshBtn.setAttribute('aria-busy', 'true');
    }

    try {
      const res = (await options.callHost('insights.searchStatus', {})) as
        | SessionSearchStatusResponse
        | undefined;
      if (disposed || seq !== statusSeq) return false;

      statusRefreshInFlight = false;
      if (res && typeof res === 'object' && res.ok !== false && res.status && typeof res.status === 'object') {
        const prevStatus = indexStatus;
        statusUnavailable = false;
        indexStatus = res.status;
        renderBanner();
        syncWorkspaceOptions(indexStatus.workspaces);
        syncClaudeHint();
        updateQueryHint();
        updateMetaCount();
        const prevEffectiveStatus = prevStatus || lastResponse?.indexStatus || null;
        const totalDocsFromZero =
          Boolean(prevEffectiveStatus && prevEffectiveStatus.totalDocs === 0) && indexStatus.totalDocs > 0;
        const claudeTurnedOn =
          Boolean(prevEffectiveStatus && prevEffectiveStatus.claudeEnabled === false) && indexStatus.claudeEnabled === true;
        if (lastQuery && !isSearching && !lastError && items.length === 0) {
          if (totalDocsFromZero || claudeTurnedOn) {
            void executeSearch({ offset: 0 });
          } else {
            renderStateArea();
          }
        } else if (!lastQuery && !isSearching && !lastError) {
          renderStateArea();
        }
        return true;
      }
      if (bannerRefreshBtn) {
        bannerRefreshBtn.disabled = false;
        bannerRefreshBtn.removeAttribute('aria-busy');
      }
      if (!indexStatus) {
        statusUnavailable = true;
        updateMetaCount();
      }
      if (manual) {
        options.onToast?.('未获取到检索索引状态', 'error');
      }
      return false;
    } catch (err) {
      if (disposed || seq !== statusSeq) return false;
      statusRefreshInFlight = false;
      if (bannerRefreshBtn) {
        bannerRefreshBtn.disabled = false;
        bannerRefreshBtn.removeAttribute('aria-busy');
      }
      if (!indexStatus) {
        statusUnavailable = true;
        updateMetaCount();
      }
      if (manual) {
        options.onToast?.(`刷新索引状态失败：${normalizeErrorMessage(err)}`, 'error');
      }
      return false;
    }
  }

  function triggerSearchIfNonEmpty(): void {
    clearDebounceTimer();
    const trimmed = searchInput.value.trim();
    if (!trimmed) {
      if (lastQuery || lastError || items.length > 0) {
        resetToIdleState();
      }
      return;
    }
    if (trimmed.length > MAX_QUERY_CHARS) {
      updateQueryHint();
      return;
    }
    void executeSearch({ offset: 0 });
  }

  searchInput.addEventListener('paste', (e: ClipboardEvent) => {
    const pasted = e.clipboardData?.getData('text') || '';
    if (!pasted) return;
    const selStart = typeof searchInput.selectionStart === 'number' ? searchInput.selectionStart : searchInput.value.length;
    const selEnd = typeof searchInput.selectionEnd === 'number' ? searchInput.selectionEnd : searchInput.value.length;
    const nextLen = searchInput.value.length - Math.max(0, selEnd - selStart) + pasted.length;
    if (nextLen > MAX_QUERY_CHARS) {
      lengthLimitHint = `搜索关键词最多支持 ${MAX_QUERY_CHARS} 个字符，超出部分已自动截断`;
      pasteNoticeArmed = true;
      updateQueryHint();
    }
  });

  searchInput.addEventListener('input', () => {
    if (disposed) return;
    const rawVal = searchInput.value;
    if (pasteNoticeArmed && rawVal.length >= MAX_QUERY_CHARS) {
      pasteNoticeArmed = false;
    } else {
      pasteNoticeArmed = false;
      lengthLimitHint = '';
    }
    const trimmed = rawVal.trim();
    setElHidden(clearBtn, rawVal.length === 0);
    updateQueryHint();

    clearDebounceTimer();
    if (!trimmed) {
      resetToIdleState();
      return;
    }
    if (trimmed.length > MAX_QUERY_CHARS) {
      return;
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!disposed) {
        void executeSearch({ offset: 0 });
      }
    }, SEARCH_DEBOUNCE_MS);
  });

  searchInput.addEventListener('keydown', (e: KeyboardEvent) => {
    if (disposed || e.key !== 'Enter' || e.isComposing) return;
    e.preventDefault();
    clearDebounceTimer();
    const trimmed = searchInput.value.trim();
    if (!trimmed) {
      resetToIdleState();
      return;
    }
    if (trimmed.length > MAX_QUERY_CHARS) {
      updateQueryHint();
      return;
    }
    void executeSearch({ offset: 0 });
  });

  clearBtn.addEventListener('click', () => {
    clearQueryAndFocus();
  });

  sourceSelect.addEventListener('change', () => {
    const val = sourceSelect.value;
    sourceFilter = val === 'antigravity' || val === 'claude' ? val : 'all';
    triggerSearchIfNonEmpty();
  });

  wsSelect.addEventListener('change', () => {
    workspaceFilter = wsSelect.value || '';
    triggerSearchIfNonEmpty();
  });

  rangeSelect.addEventListener('change', () => {
    const val = rangeSelect.value;
    rangeFilter = val === '1d' || val === '7d' || val === '30d' || val === '180d' ? val : 'all';
    triggerSearchIfNonEmpty();
  });

  errorsCheckbox.addEventListener('change', () => {
    onlyErrors = Boolean(errorsCheckbox.checked);
    triggerSearchIfNonEmpty();
  });

  commandsCheckbox.addEventListener('change', () => {
    onlyCommands = Boolean(commandsCheckbox.checked);
    triggerSearchIfNonEmpty();
  });

  loadMoreBtn.addEventListener('click', () => {
    if (disposed || !lastResponse?.hasMore || isSearching || isLoadingMore) return;
    void executeSearch({ offset: items.length });
  });

  // 初始空态引导渲染
  updateMetaCount();
  renderStateArea();

  return {
    refreshStatus: () => fetchStatus(false),
    focusInput: () => {
      if (!disposed) {
        focusElementSafely(searchInput);
      }
    },
    unmount: () => {
      if (disposed) return;
      disposed = true;
      requestSeq += 1;
      statusSeq += 1;
      activeCopyToken += 1;
      clearDebounceTimer();
      clearLoadingTimer();
      clearCopyFeedbackTimer();
      if (isDialogOpen(previewDialog)) {
        if (typeof previewDialog.close === 'function') {
          previewDialog.close();
        } else {
          previewDialog.open = false;
          previewDialog.removeAttribute('open');
        }
      }
      previewReturnTarget = null;
      clearElement(container);
    }
  };
}
