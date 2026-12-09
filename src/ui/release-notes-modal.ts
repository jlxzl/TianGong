/**
 * 天工（TianGong）更新说明与近期版本浮层组件（Shadow DOM 隔离，零 innerHTML，零 emoji）
 * - 严格遵循原生 <dialog> showModal()、closedby="any"（附非原生轻触退回）、overscroll-behavior: contain
 * - 同时服务两类场景：
 *   1) whats-new：静默/手动/外部更新完成后直接在 Antigravity 主窗口顶层弹出，关闭时标记已读
 *   2) history：从面板「系统与关于 › 更新说明」或顶栏版本号随时查阅近期版本完整记录
 */

export interface ReleaseNotesEntry {
  version: string;
  tag: string;
  date?: string;
  body: string;
  releaseUrl?: string;
}

export interface PendingReleaseNotes {
  fromVersion?: string;
  toVersion: string;
  updatedAt?: number;
  source?: 'auto' | 'manual' | 'external' | string;
  releaseUrl?: string;
  notes?: string;
  sidecarNotice?: string;
  needsManualRefresh?: boolean;
}

export interface ReleaseNotesPayload {
  currentVersion: string;
  repositoryUrl: string;
  releasesUrl: string;
  pendingReleaseNotes?: PendingReleaseNotes | null;
  lastSeenReleaseNotesVersion?: string;
  highlightVersions?: string[];
  entries: ReleaseNotesEntry[];
}

export interface OpenReleaseNotesOptions {
  mode?: 'whats-new' | 'history';
  pending?: PendingReleaseNotes | null;
  initialVersion?: string;
  payload?: ReleaseNotesPayload | null;
  limit?: number;
}

export interface ReleaseNotesModalOptions {
  documentRef?: Document;
  mountTarget?: HTMLElement | null;
  rootAttr?: string;
  rootValue?: string;
  getTheme?: () => 'light' | 'dark';
  fetchReleaseNotes: (limit?: number) => Promise<ReleaseNotesPayload>;
  onAcknowledge?: (version: string) => Promise<void> | void;
  onOpenExternalUrl?: (url: string) => Promise<void> | void;
}

export interface ReleaseNotesModalController {
  open(opts?: OpenReleaseNotesOptions): Promise<void>;
  close(opts?: { skipAck?: boolean }): void;
  isOpen(): boolean;
  getMode(): 'whats-new' | 'history' | null;
  getActivePendingVersion(): string;
  setTheme(theme: 'light' | 'dark'): void;
  getHostElement(): HTMLElement | null;
  dispose(): void;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const SUMMARY_KEY = '__upgrade_summary__';

const MODAL_CSS = `
:host {
  all: initial;
  color-scheme: light dark;
  --tg-rn-bg-light: #ffffff;
  --tg-rn-bg-dark: #181c23;
  --tg-rn-surface-light: #f6f8fb;
  --tg-rn-surface-dark: #1f2530;
  --tg-rn-hover-light: #edf2f8;
  --tg-rn-hover-dark: #272f3d;
  --tg-rn-active-light: rgba(37, 99, 235, 0.11);
  --tg-rn-active-dark: rgba(96, 165, 250, 0.16);
  --tg-rn-text-light: #0f172a;
  --tg-rn-text-dark: #e8edf5;
  --tg-rn-muted-light: #5b677a;
  --tg-rn-muted-dark: #94a3b8;
  --tg-rn-border-light: rgba(15, 23, 42, 0.12);
  --tg-rn-border-dark: rgba(255, 255, 255, 0.11);
  --tg-rn-border-fine-light: rgba(15, 23, 42, 0.08);
  --tg-rn-border-fine-dark: rgba(255, 255, 255, 0.07);
  --tg-rn-accent-light: #2563eb;
  --tg-rn-accent-dark: #60a5fa;
  --tg-rn-code-bg-light: rgba(15, 23, 42, 0.06);
  --tg-rn-code-bg-dark: rgba(255, 255, 255, 0.08);
  --tg-rn-warn-bg-light: rgba(217, 119, 6, 0.1);
  --tg-rn-warn-bg-dark: rgba(251, 191, 36, 0.12);
  --tg-rn-warn-text-light: #92400e;
  --tg-rn-warn-text-dark: #fcd34d;

  --rn-bg: var(--tg-rn-bg-light);
  --rn-surface: var(--tg-rn-surface-light);
  --rn-hover: var(--tg-rn-hover-light);
  --rn-active: var(--tg-rn-active-light);
  --rn-text: var(--tg-rn-text-light);
  --rn-muted: var(--tg-rn-muted-light);
  --rn-border: var(--tg-rn-border-light);
  --rn-border-fine: var(--tg-rn-border-fine-light);
  --rn-accent: var(--tg-rn-accent-light);
  --rn-code-bg: var(--tg-rn-code-bg-light);
  --rn-warn-bg: var(--tg-rn-warn-bg-light);
  --rn-warn-text: var(--tg-rn-warn-text-light);

  font-family: var(--font-sans, "Segoe UI", "Microsoft YaHei UI", system-ui, -apple-system, sans-serif);
  font-size: 13px;
  line-height: 1.5;
}

:host([data-theme="dark"]) {
  color-scheme: dark;
  --rn-bg: var(--tg-rn-bg-dark);
  --rn-surface: var(--tg-rn-surface-dark);
  --rn-hover: var(--tg-rn-hover-dark);
  --rn-active: var(--tg-rn-active-dark);
  --rn-text: var(--tg-rn-text-dark);
  --rn-muted: var(--tg-rn-muted-dark);
  --rn-border: var(--tg-rn-border-dark);
  --rn-border-fine: var(--tg-rn-border-fine-dark);
  --rn-accent: var(--tg-rn-accent-dark);
  --rn-code-bg: var(--tg-rn-code-bg-dark);
  --rn-warn-bg: var(--tg-rn-warn-bg-dark);
  --rn-warn-text: var(--tg-rn-warn-text-dark);
}

:host([data-theme="light"]) {
  color-scheme: light;
}

* {
  box-sizing: border-box;
}

dialog.tg-rn-dialog {
  padding: 0;
  margin: auto;
  border: 1px solid var(--rn-border);
  border-radius: 14px;
  background: var(--rn-bg);
  color: var(--rn-text);
  width: min(820px, calc(100vw - 32px));
  max-width: 820px;
  height: min(620px, calc(100vh - 48px));
  max-height: calc(100vh - 48px);
  box-shadow: 0 22px 60px rgba(15, 23, 42, 0.28), 0 0 0 1px rgba(15, 23, 42, 0.06);
  overflow: hidden;
}

dialog.tg-rn-dialog:not([open]) {
  display: none;
}

dialog.tg-rn-dialog[open] {
  display: flex;
  flex-direction: column;
}

dialog.tg-rn-dialog:modal {
  overscroll-behavior: contain;
}

dialog.tg-rn-dialog::backdrop {
  overflow: hidden;
  overscroll-behavior: contain;
  background: rgba(15, 23, 42, 0.48);
  backdrop-filter: blur(3px);
}

.tg-rn-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 18px 14px;
  border-bottom: 1px solid var(--rn-border-fine);
  flex: none;
}

.tg-rn-head-main {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}

.tg-rn-badge-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.tg-rn-badge {
  display: inline-flex;
  align-items: center;
  height: 20px;
  padding: 0 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  background: var(--rn-active);
  color: var(--rn-accent);
}

.tg-rn-badge.is-muted {
  background: var(--rn-surface);
  color: var(--rn-muted);
  border: 1px solid var(--rn-border-fine);
}

.tg-rn-title {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  line-height: 1.3;
  color: var(--rn-text);
}

.tg-rn-close-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--rn-muted);
  cursor: pointer;
  flex: none;
}

.tg-rn-close-btn:hover {
  background: var(--rn-hover);
  color: var(--rn-text);
}

.tg-rn-close-btn:focus-visible,
.tg-rn-ver-item:focus-visible,
.tg-rn-btn:focus-visible,
.tg-rn-link-btn:focus-visible {
  outline: 2px solid var(--rn-accent);
  outline-offset: 2px;
}

.tg-rn-notice {
  padding: 9px 18px;
  background: var(--rn-warn-bg);
  color: var(--rn-warn-text);
  border-bottom: 1px solid var(--rn-border-fine);
  font-size: 12px;
  line-height: 1.45;
  flex: none;
}

.tg-rn-notice[hidden] {
  display: none;
}

.tg-rn-body {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}

.tg-rn-sidebar {
  width: 196px;
  flex: none;
  border-right: 1px solid var(--rn-border-fine);
  background: var(--rn-surface);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 10px 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.tg-rn-ver-item {
  width: 100%;
  text-align: left;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--rn-text);
  font: inherit;
  cursor: pointer;
}

.tg-rn-ver-item:hover {
  background: var(--rn-hover);
}

.tg-rn-ver-item.is-selected {
  background: var(--rn-active);
  border-color: color-mix(in srgb, var(--rn-accent) 28%, transparent);
}

.tg-rn-ver-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.tg-rn-ver-label {
  font-size: 13px;
  font-weight: 600;
  color: var(--rn-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tg-rn-ver-item.is-selected .tg-rn-ver-label {
  color: var(--rn-accent);
}

.tg-rn-ver-tag {
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
  padding: 2px 6px;
  border-radius: 999px;
  background: var(--rn-active);
  color: var(--rn-accent);
  flex: none;
}

.tg-rn-ver-tag.is-current {
  background: var(--rn-hover);
  color: var(--rn-muted);
}

.tg-rn-ver-date {
  font-size: 11px;
  color: var(--rn-muted);
}

.tg-rn-content {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 16px 20px 20px;
}

.tg-rn-entry-section + .tg-rn-entry-section {
  margin-top: 20px;
  padding-top: 18px;
  border-top: 1px solid var(--rn-border-fine);
}

.tg-rn-entry-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 12px;
}

.tg-rn-entry-title-wrap {
  display: flex;
  align-items: baseline;
  gap: 8px;
  flex-wrap: wrap;
}

.tg-rn-entry-ver {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
  color: var(--rn-text);
}

.tg-rn-entry-date {
  font-size: 12px;
  color: var(--rn-muted);
}

.tg-rn-link-btn {
  border: 0;
  padding: 2px 6px;
  border-radius: 6px;
  background: transparent;
  color: var(--rn-accent);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.tg-rn-link-btn:hover {
  background: var(--rn-active);
}

.tg-rn-markdown {
  color: var(--rn-text);
  font-size: 13px;
  line-height: 1.62;
  word-break: break-word;
}

.tg-rn-h3 {
  margin: 14px 0 8px;
  font-size: 14px;
  font-weight: 700;
  color: var(--rn-text);
}

.tg-rn-markdown > .tg-rn-h3:first-child {
  margin-top: 0;
}

.tg-rn-h4 {
  margin: 12px 0 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--rn-text);
}

.tg-rn-p {
  margin: 0 0 8px;
}

.tg-rn-list {
  margin: 4px 0 10px;
  padding-left: 18px;
}

.tg-rn-list .tg-rn-list {
  margin: 4px 0 4px;
}

.tg-rn-li {
  margin: 4px 0;
}

.tg-rn-code {
  font-family: var(--font-mono, ui-monospace, "Cascadia Code", Consolas, monospace);
  font-size: 12px;
  padding: 1px 5px;
  border-radius: 5px;
  background: var(--rn-code-bg);
}

.tg-rn-pre {
  margin: 8px 0 10px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--rn-surface);
  border: 1px solid var(--rn-border-fine);
  overflow-x: auto;
  overscroll-behavior: contain;
  font-family: var(--font-mono, ui-monospace, "Cascadia Code", Consolas, monospace);
  font-size: 12px;
  line-height: 1.5;
}

.tg-rn-quote {
  margin: 8px 0 10px;
  padding: 6px 12px;
  border-left: 3px solid var(--rn-accent);
  background: var(--rn-surface);
  color: var(--rn-muted);
  border-radius: 0 6px 6px 0;
}

.tg-rn-empty {
  padding: 28px 12px;
  text-align: center;
  color: var(--rn-muted);
}

.tg-rn-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 12px 18px;
  border-top: 1px solid var(--rn-border-fine);
  background: var(--rn-surface);
  flex: none;
}

.tg-rn-foot-meta {
  font-size: 12px;
  color: var(--rn-muted);
}

.tg-rn-foot-meta.is-error {
  color: var(--rn-warn-text);
}

.tg-rn-foot-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.tg-rn-btn {
  font: inherit;
  font-size: 12.5px;
  font-weight: 600;
  padding: 6px 14px;
  min-height: 32px;
  border-radius: 8px;
  border: 1px solid var(--rn-border);
  background: var(--rn-bg);
  color: var(--rn-text);
  cursor: pointer;
}

.tg-rn-btn:hover {
  background: var(--rn-hover);
}

.tg-rn-btn-ghost {
  background: transparent;
  color: var(--rn-muted);
}

.tg-rn-btn-ghost:hover {
  color: var(--rn-text);
}

.tg-rn-btn-primary {
  border-color: var(--rn-accent);
  background: var(--rn-accent);
  color: #ffffff;
}

.tg-rn-btn-primary:hover {
  filter: brightness(1.06);
  background: var(--rn-accent);
}

@media (max-width: 640px) {
  .tg-rn-body {
    flex-direction: column;
  }
  .tg-rn-sidebar {
    width: 100%;
    max-height: 112px;
    border-right: 0;
    border-bottom: 1px solid var(--rn-border-fine);
    flex-direction: row;
    overflow-x: auto;
    overflow-y: hidden;
  }
  .tg-rn-ver-item {
    width: auto;
    min-width: 112px;
    flex: none;
  }
}
`;

function clearChildren(el: Element): void {
  while (el.firstChild) {
    el.removeChild(el.firstChild);
  }
}

/**
 * 纯 DOM 行内 Markdown 渲染（仅解析 `code` 与 **bold**，绝不使用 innerHTML）
 */
function appendInlineMarkdown(doc: Document, parent: Element, text: string): void {
  const raw = String(text || '');
  const tokenRe = /`([^`]+)`|\*\*([^*]+)\*\*/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(raw)) !== null) {
    if (match.index > lastIdx) {
      parent.appendChild(doc.createTextNode(raw.slice(lastIdx, match.index)));
    }
    if (match[1] !== undefined) {
      const code = doc.createElement('code');
      code.className = 'tg-rn-code';
      code.textContent = match[1];
      parent.appendChild(code);
    } else if (match[2] !== undefined) {
      const strong = doc.createElement('strong');
      strong.textContent = match[2];
      parent.appendChild(strong);
    }
    lastIdx = match.index + match[0].length;
  }
  if (lastIdx < raw.length) {
    parent.appendChild(doc.createTextNode(raw.slice(lastIdx)));
  }
}

/**
 * 纯 DOM 块级 Markdown 渲染器（支持 ###/#### 标题、嵌套无序列表、引用块与代码块，零 innerHTML）
 */
export function renderChangelogMarkdown(doc: Document, container: Element, rawText: string): void {
  clearChildren(container);
  const normalized = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    const empty = doc.createElement('p');
    empty.className = 'tg-rn-empty';
    empty.textContent = '该版本暂无详细更新说明，可前往 GitHub Release 查看。';
    container.appendChild(empty);
    return;
  }

  const lines = normalized.split('\n');
  const listStack: Array<{ indent: number; ul: HTMLUListElement }> = [];
  let inFence = false;
  let fenceLines: string[] = [];

  const closeLists = () => {
    listStack.length = 0;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      if (!inFence) {
        closeLists();
        inFence = true;
        fenceLines = [];
      } else {
        inFence = false;
        const pre = doc.createElement('pre');
        pre.className = 'tg-rn-pre';
        const code = doc.createElement('code');
        code.textContent = fenceLines.join('\n');
        pre.appendChild(code);
        container.appendChild(pre);
        fenceLines = [];
      }
      continue;
    }

    if (inFence) {
      fenceLines.push(rawLine);
      continue;
    }

    if (!trimmed) {
      closeLists();
      continue;
    }

    const h4Match = trimmed.match(/^####\s+(.+)$/);
    if (h4Match) {
      closeLists();
      const h4 = doc.createElement('h4');
      h4.className = 'tg-rn-h4';
      appendInlineMarkdown(doc, h4, h4Match[1].trim());
      container.appendChild(h4);
      continue;
    }

    const h3Match = trimmed.match(/^###\s+(.+)$/);
    if (h3Match) {
      closeLists();
      const h3 = doc.createElement('h3');
      h3.className = 'tg-rn-h3';
      appendInlineMarkdown(doc, h3, h3Match[1].trim());
      container.appendChild(h3);
      continue;
    }

    const quoteMatch = trimmed.match(/^>\s*(.+)$/);
    if (quoteMatch) {
      closeLists();
      const bq = doc.createElement('blockquote');
      bq.className = 'tg-rn-quote';
      appendInlineMarkdown(doc, bq, quoteMatch[1].trim());
      container.appendChild(bq);
      continue;
    }

    const listMatch = rawLine.match(/^(\s*)[-*]\s+(.+)$/);
    if (listMatch) {
      const indent = listMatch[1].replace(/\t/g, '  ').length;
      const itemText = listMatch[2].trim();

      while (listStack.length > 0 && indent < listStack[listStack.length - 1].indent) {
        listStack.pop();
      }

      if (listStack.length === 0) {
        const ul = doc.createElement('ul');
        ul.className = 'tg-rn-list';
        container.appendChild(ul);
        listStack.push({ indent, ul });
      } else if (indent > listStack[listStack.length - 1].indent) {
        const parentUl = listStack[listStack.length - 1].ul;
        const lastLi =
          parentUl.lastElementChild ||
          (parentUl.children && parentUl.children.length > 0 ? parentUl.children[parentUl.children.length - 1] : null);
        const nestedUl = doc.createElement('ul');
        nestedUl.className = 'tg-rn-list';
        if (lastLi) {
          lastLi.appendChild(nestedUl);
        } else {
          parentUl.appendChild(nestedUl);
        }
        listStack.push({ indent, ul: nestedUl });
      }

      const li = doc.createElement('li');
      li.className = 'tg-rn-li';
      appendInlineMarkdown(doc, li, itemText);
      listStack[listStack.length - 1].ul.appendChild(li);
      continue;
    }

    closeLists();
    const p = doc.createElement('p');
    p.className = 'tg-rn-p';
    appendInlineMarkdown(doc, p, trimmed);
    container.appendChild(p);
  }

  if (inFence && fenceLines.length > 0) {
    const pre = doc.createElement('pre');
    pre.className = 'tg-rn-pre';
    const code = doc.createElement('code');
    code.textContent = fenceLines.join('\n');
    pre.appendChild(code);
    container.appendChild(pre);
  }
}

function buildCloseSvg(doc: Document): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');
  const path = doc.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M4 4l8 8M12 4l-8 8');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.6');
  path.setAttribute('stroke-linecap', 'round');
  svg.appendChild(path);
  return svg;
}

export function createReleaseNotesModalController(options: ReleaseNotesModalOptions): ReleaseNotesModalController {
  const doc = options.documentRef || (typeof document !== 'undefined' ? document : null);
  const rootAttr = options.rootAttr || 'data-tiangong-root';
  const rootValue = options.rootValue || 'release-notes-modal';

  let disposed = false;
  let hostEl: HTMLElement | null = null;
  let dialogEl: HTMLDialogElement | null = null;
  let badgePrimaryEl: HTMLElement | null = null;
  let badgeSubEl: HTMLElement | null = null;
  let titleEl: HTMLElement | null = null;
  let noticeEl: HTMLElement | null = null;
  let sidebarEl: HTMLElement | null = null;
  let contentEl: HTMLElement | null = null;
  let footMetaEl: HTMLElement | null = null;
  let allReleasesBtnEl: HTMLButtonElement | null = null;
  let confirmBtnEl: HTMLButtonElement | null = null;

  let currentMode: 'whats-new' | 'history' | null = null;
  let activePending: PendingReleaseNotes | null = null;
  let activePayload: ReleaseNotesPayload | null = null;
  let selectedKey = '';
  let openSeq = 0;
  let skipAckOnNextClose = false;
  let isModalOpen = false;
  let openedAtMs = 0;
  let currentTheme: 'light' | 'dark' = options.getTheme ? options.getTheme() : 'light';

  function isDialogActuallyOpen(): boolean {
    if (!dialogEl) return false;
    return Boolean(dialogEl.open || (typeof dialogEl.hasAttribute === 'function' && dialogEl.hasAttribute('open')));
  }

  function ensureMounted(): boolean {
    if (disposed || !doc) return false;
    if (hostEl && dialogEl && hostEl.isConnected) return true;

    const parent = options.mountTarget || doc.body || doc.documentElement;
    if (!parent) return false;

    if (typeof doc.querySelector === 'function' && !options.mountTarget) {
      const stale = doc.querySelector(`[${rootAttr}="${rootValue}"]`);
      if (stale && stale !== hostEl && typeof stale.remove === 'function') {
        stale.remove();
      }
    }

    hostEl = doc.createElement('div');
    hostEl.setAttribute(rootAttr, rootValue);
    hostEl.setAttribute('data-theme', currentTheme);

    const shadow = typeof hostEl.attachShadow === 'function'
      ? hostEl.attachShadow({ mode: 'open' })
      : hostEl;

    const styleEl = doc.createElement('style');
    styleEl.textContent = MODAL_CSS;
    shadow.appendChild(styleEl);

    const dialog = doc.createElement('dialog') as HTMLDialogElement;
    dialog.className = 'tg-rn-dialog';
    dialog.setAttribute('closedby', 'closerequest');
    dialog.setAttribute('tabindex', '-1');
    dialog.setAttribute('aria-labelledby', 'tg-rn-title');

    // Header
    const head = doc.createElement('div');
    head.className = 'tg-rn-head';

    const headMain = doc.createElement('div');
    headMain.className = 'tg-rn-head-main';

    const badgeRow = doc.createElement('div');
    badgeRow.className = 'tg-rn-badge-row';

    badgePrimaryEl = doc.createElement('span');
    badgePrimaryEl.className = 'tg-rn-badge';
    badgeRow.appendChild(badgePrimaryEl);

    badgeSubEl = doc.createElement('span');
    badgeSubEl.className = 'tg-rn-badge is-muted';
    badgeRow.appendChild(badgeSubEl);
    headMain.appendChild(badgeRow);

    titleEl = doc.createElement('h1');
    titleEl.id = 'tg-rn-title';
    titleEl.className = 'tg-rn-title';
    headMain.appendChild(titleEl);
    head.appendChild(headMain);

    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'tg-rn-close-btn';
    closeBtn.setAttribute('aria-label', '关闭更新说明');
    closeBtn.appendChild(buildCloseSvg(doc));
    closeBtn.addEventListener('click', () => {
      closeDialog();
    });
    head.appendChild(closeBtn);
    dialog.appendChild(head);

    // Notice banner (optional)
    noticeEl = doc.createElement('div');
    noticeEl.className = 'tg-rn-notice';
    noticeEl.setAttribute('hidden', '');
    dialog.appendChild(noticeEl);

    // Body
    const body = doc.createElement('div');
    body.className = 'tg-rn-body';

    sidebarEl = doc.createElement('nav');
    sidebarEl.className = 'tg-rn-sidebar';
    sidebarEl.setAttribute('aria-label', '近期版本列表');
    body.appendChild(sidebarEl);

    contentEl = doc.createElement('section');
    contentEl.className = 'tg-rn-content';
    contentEl.setAttribute('aria-live', 'polite');
    body.appendChild(contentEl);
    dialog.appendChild(body);

    // Footer
    const foot = doc.createElement('div');
    foot.className = 'tg-rn-foot';

    footMetaEl = doc.createElement('span');
    footMetaEl.className = 'tg-rn-foot-meta';
    foot.appendChild(footMetaEl);

    const footActions = doc.createElement('div');
    footActions.className = 'tg-rn-foot-actions';

    allReleasesBtnEl = doc.createElement('button');
    allReleasesBtnEl.type = 'button';
    allReleasesBtnEl.className = 'tg-rn-btn tg-rn-btn-ghost';
    allReleasesBtnEl.textContent = '查看全部发布';
    allReleasesBtnEl.addEventListener('click', () => {
      const url = activePayload?.releasesUrl || activePayload?.repositoryUrl || '';
      if (url && options.onOpenExternalUrl) {
        void Promise.resolve(options.onOpenExternalUrl(url)).catch(() => {
          if (footMetaEl) {
            footMetaEl.classList.add('is-error');
            footMetaEl.textContent = `无法打开外部链接：${url}`;
          }
        });
      }
    });
    footActions.appendChild(allReleasesBtnEl);

    confirmBtnEl = doc.createElement('button');
    confirmBtnEl.type = 'button';
    confirmBtnEl.className = 'tg-rn-btn tg-rn-btn-primary';
    confirmBtnEl.textContent = '知道了';
    confirmBtnEl.addEventListener('click', () => {
      closeDialog();
    });
    footActions.appendChild(confirmBtnEl);

    foot.appendChild(footActions);
    dialog.appendChild(foot);

    // 兼容未支持 closedby 的浏览器轻触遮罩关闭（仅左键且目标为 dialog 自身且按压与抬起均落在弹窗外时关闭）
    const supportsClosedBy = typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype;
    if (!supportsClosedBy) {
      let pressedOutside = false;
      const isOutside = (e: PointerEvent) => {
        if (typeof dialog.getBoundingClientRect !== 'function') return false;
        const r = dialog.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) return false;
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      dialog.addEventListener('pointerdown', (e) => {
        const pe = e as PointerEvent;
        if (pe.button !== 0 || pe.target !== dialog) {
          pressedOutside = false;
          return;
        }
        pressedOutside = isOutside(pe);
      });
      dialog.addEventListener('pointerup', (e) => {
        const pe = e as PointerEvent;
        if (
          currentMode === 'history' &&
          Date.now() - openedAtMs >= 250 &&
          pressedOutside &&
          pe.button === 0 &&
          pe.target === dialog &&
          isOutside(pe)
        ) {
          closeDialog();
        }
        pressedOutside = false;
      });
    }

    dialog.addEventListener('close', () => {
      try {
        dialog.returnValue = '';
      } catch {
        // 忽略只读 returnValue 的模拟 DOM 异常
      }
      // 真实 Chromium 的 dialog.close() 会异步派发 close 事件：若紧随其后已重新 open() 或已同步收敛，则忽略迟到事件
      if (dialog.open || !isModalOpen) return;
      finalizeClose();
    });

    shadow.appendChild(dialog);
    parent.appendChild(hostEl);
    dialogEl = dialog;
    return true;
  }

  function finalizeClose(): void {
    const mode = currentMode;
    const pendingVer = activePending?.toVersion || '';
    const skipAck = skipAckOnNextClose;
    skipAckOnNextClose = false;
    openSeq += 1;
    isModalOpen = false;
    currentMode = null;
    if (!skipAck && mode === 'whats-new' && pendingVer && options.onAcknowledge) {
      activePending = null;
      void Promise.resolve(options.onAcknowledge(pendingVer)).catch(() => {});
    }
  }

  function closeDialog(opts: { skipAck?: boolean } = {}): void {
    if (!dialogEl) return;
    if (!isModalOpen && !isDialogActuallyOpen()) return;
    skipAckOnNextClose = Boolean(opts.skipAck);
    if (typeof dialogEl.close === 'function' && dialogEl.open) {
      dialogEl.close();
      // 某些无事件触发的轻量模拟 DOM 在 close() 后不会同步派发 close 事件
      if (isModalOpen) {
        finalizeClose();
      }
      return;
    }
    dialogEl.removeAttribute('open');
    finalizeClose();
  }

  function renderSelectedContent(): void {
    if (!doc || !contentEl || !activePayload) return;
    clearChildren(contentEl);

    const entries = Array.isArray(activePayload.entries) ? activePayload.entries : [];
    const highlights = Array.isArray(activePayload.highlightVersions) ? activePayload.highlightVersions : [];

    let toRender: ReleaseNotesEntry[] = [];
    if (selectedKey === SUMMARY_KEY && highlights.length > 0) {
      const highlightSet = new Set(highlights);
      toRender = entries.filter((item) => highlightSet.has(item.version));
    } else if (selectedKey) {
      const hit = entries.find((item) => item.version === selectedKey);
      if (hit) toRender = [hit];
    }

    if (toRender.length === 0 && entries.length > 0) {
      toRender = [entries[0]];
    }

    if (toRender.length === 0) {
      if (activePending?.notes) {
        const mdWrap = doc.createElement('div');
        mdWrap.className = 'tg-rn-markdown';
        renderChangelogMarkdown(doc, mdWrap, activePending.notes);
        contentEl.appendChild(mdWrap);
      } else {
        const empty = doc.createElement('p');
        empty.className = 'tg-rn-empty';
        empty.textContent = '本地暂未读取到近期版本说明，可点击下方按钮前往 GitHub 查看全部发布。';
        contentEl.appendChild(empty);
      }
      return;
    }

    for (const entry of toRender) {
      const sec = doc.createElement('article');
      sec.className = 'tg-rn-entry-section';

      const head = doc.createElement('div');
      head.className = 'tg-rn-entry-head';

      const titleWrap = doc.createElement('div');
      titleWrap.className = 'tg-rn-entry-title-wrap';

      const verEl = doc.createElement('h2');
      verEl.className = 'tg-rn-entry-ver';
      verEl.textContent = entry.tag || `v${entry.version}`;
      titleWrap.appendChild(verEl);

      if (entry.date) {
        const dateEl = doc.createElement('span');
        dateEl.className = 'tg-rn-entry-date';
        dateEl.textContent = entry.date;
        titleWrap.appendChild(dateEl);
      }
      head.appendChild(titleWrap);

      if (entry.releaseUrl && options.onOpenExternalUrl) {
        const linkBtn = doc.createElement('button');
        linkBtn.type = 'button';
        linkBtn.className = 'tg-rn-link-btn';
        linkBtn.textContent = '在 GitHub 查看';
        linkBtn.addEventListener('click', () => {
          void Promise.resolve(options.onOpenExternalUrl?.(entry.releaseUrl || '')).catch(() => {
            if (footMetaEl) {
              footMetaEl.classList.add('is-error');
              footMetaEl.textContent = `无法打开外部链接：${entry.releaseUrl}`;
            }
          });
        });
        head.appendChild(linkBtn);
      }

      sec.appendChild(head);

      const mdWrap = doc.createElement('div');
      mdWrap.className = 'tg-rn-markdown';
      renderChangelogMarkdown(doc, mdWrap, entry.body);
      sec.appendChild(mdWrap);
      contentEl.appendChild(sec);
    }

    contentEl.scrollTop = 0;
  }

  function renderSidebar(): void {
    if (!doc || !sidebarEl || !activePayload) return;
    clearChildren(sidebarEl);

    const entries = Array.isArray(activePayload.entries) ? activePayload.entries : [];
    const highlights = Array.isArray(activePayload.highlightVersions) ? activePayload.highlightVersions : [];
    const highlightSet = new Set(highlights);
    const currentVer = activePayload.currentVersion || '';
    const showMultiSummary = currentMode === 'whats-new' && highlights.length > 1;

    const addItem = (
      key: string,
      label: string,
      dateText: string,
      tagText: string,
      isCurrentTag: boolean
    ) => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'tg-rn-ver-item' + (selectedKey === key ? ' is-selected' : '');
      btn.setAttribute('data-version-key', key);
      btn.setAttribute('aria-current', selectedKey === key ? 'true' : 'false');

      const top = doc.createElement('div');
      top.className = 'tg-rn-ver-top';
      const labelEl = doc.createElement('span');
      labelEl.className = 'tg-rn-ver-label';
      labelEl.textContent = label;
      top.appendChild(labelEl);

      if (tagText) {
        const tag = doc.createElement('span');
        tag.className = 'tg-rn-ver-tag' + (isCurrentTag ? ' is-current' : '');
        tag.textContent = tagText;
        top.appendChild(tag);
      }
      btn.appendChild(top);

      if (dateText) {
        const date = doc.createElement('span');
        date.className = 'tg-rn-ver-date';
        date.textContent = dateText;
        btn.appendChild(date);
      }

      btn.addEventListener('click', () => {
        selectedKey = key;
        renderSidebar();
        renderSelectedContent();
      });
      sidebarEl!.appendChild(btn);
    };

    if (showMultiSummary) {
      addItem(SUMMARY_KEY, '本次升级汇总', `共跨越 ${highlights.length} 个版本`, '本次', false);
    }

    for (const entry of entries) {
      const isHighlighted = currentMode === 'whats-new' && highlightSet.has(entry.version);
      const isCurrent = Boolean(currentVer && entry.version === currentVer);
      const tagText = isHighlighted ? '本次' : (isCurrent ? '当前' : '');
      addItem(
        entry.version,
        entry.tag || `v${entry.version}`,
        entry.date || '',
        tagText,
        !isHighlighted && isCurrent
      );
    }
  }

  function renderHeaderAndNotice(): void {
    if (!badgePrimaryEl || !badgeSubEl || !titleEl || !noticeEl || !footMetaEl || !confirmBtnEl) return;
    const payload = activePayload;
    const entries = Array.isArray(payload?.entries) ? payload.entries : [];
    const currentVer = payload?.currentVersion || activePending?.toVersion || '';

    if (currentMode === 'whats-new' && activePending) {
      const toVer = activePending.toVersion || currentVer;
      const fromVer = activePending.fromVersion || '';
      badgePrimaryEl.textContent = activePending.source === 'auto' ? '已自动热更新' : '已更新';
      badgeSubEl.textContent = fromVer && fromVer !== toVer ? `v${fromVer} -> v${toVer}` : `v${toVer}`;
      titleEl.textContent = `天工已更新至 v${toVer}`;
      confirmBtnEl.textContent = '知道了';

      const notices: string[] = [];
      if (activePending.sidecarNotice) {
        notices.push(activePending.sidecarNotice);
      }
      if (activePending.needsManualRefresh) {
        notices.push('Hook 与面板已立即生效；MCP 工具后端请刷新 MCP 或重启客户端以加载新版。');
      }
      if (notices.length > 0) {
        noticeEl.textContent = notices.join('；');
        noticeEl.removeAttribute('hidden');
      } else {
        noticeEl.textContent = '';
        noticeEl.setAttribute('hidden', '');
      }
    } else {
      badgePrimaryEl.textContent = '更新说明';
      badgeSubEl.textContent = currentVer ? `当前 v${currentVer}` : '近期版本';
      titleEl.textContent = '天工近期版本更新说明';
      confirmBtnEl.textContent = '关闭';
      noticeEl.textContent = '';
      noticeEl.setAttribute('hidden', '');
    }

    footMetaEl.classList.remove('is-error');
    footMetaEl.textContent = entries.length > 0
      ? `已展示近 ${entries.length} 个版本 · 本地离线可读`
      : '本地离线更新日志';

    if (allReleasesBtnEl) {
      const hasUrl = Boolean((payload?.releasesUrl || payload?.repositoryUrl) && options.onOpenExternalUrl);
      if (hasUrl) {
        allReleasesBtnEl.removeAttribute('hidden');
      } else {
        allReleasesBtnEl.setAttribute('hidden', '');
      }
    }
  }

  function openDialogElement(): void {
    if (!dialogEl) return;
    // whats-new 自动更新弹窗禁止外部轻触误关（避免失焦点击残余 click 事件秒关并永久误 ack）；history 手动查看模式允许轻触遮罩关闭
    dialogEl.setAttribute('closedby', currentMode === 'whats-new' ? 'closerequest' : 'any');
    const wasOpen = isDialogActuallyOpen();
    if (!wasOpen) {
      openedAtMs = Date.now();
      if (typeof dialogEl.showModal === 'function') {
        try {
          dialogEl.showModal();
        } catch {
          dialogEl.setAttribute('open', '');
        }
      } else {
        dialogEl.setAttribute('open', '');
      }
    }
    isModalOpen = true;
    // whats-new 自动弹出时聚焦对话框容器本身（tabindex="-1"），绝不聚焦「知道了」按钮，避免用户打字时敲回车/空格误关并永久标已读
    const focusTarget = currentMode === 'whats-new' ? dialogEl : confirmBtnEl;
    if (!wasOpen && focusTarget && typeof focusTarget.focus === 'function') {
      try {
        focusTarget.focus();
      } catch {
        // 忽略模拟环境聚焦异常
      }
    }
  }

  async function open(opts: OpenReleaseNotesOptions = {}): Promise<void> {
    if (disposed) return;
    const mode = opts.mode || (opts.pending ? 'whats-new' : 'history');
    if (options.getTheme) {
      setTheme(options.getTheme());
    }
    if (!ensureMounted()) return;

    const seq = ++openSeq;
    currentMode = mode;
    if (opts.pending !== undefined) {
      activePending = opts.pending || null;
    } else if (mode === 'history') {
      activePending = null;
    }

    // 先以加载态立即展示，避免点击按钮后静默等待
    if (!opts.payload && contentEl && doc) {
      activePayload = activePayload || {
        currentVersion: activePending?.toVersion || '',
        repositoryUrl: '',
        releasesUrl: '',
        entries: []
      };
      renderHeaderAndNotice();
      clearChildren(contentEl);
      if (sidebarEl) clearChildren(sidebarEl);
      const loading = doc.createElement('p');
      loading.className = 'tg-rn-empty';
      loading.textContent = '正在加载近期版本更新说明…';
      contentEl.appendChild(loading);
      openDialogElement();
    }

    let payload: ReleaseNotesPayload | null = opts.payload || null;
    if (!payload) {
      try {
        payload = await options.fetchReleaseNotes(opts.limit || 12);
      } catch {
        payload = {
          currentVersion: activePending?.toVersion || '',
          repositoryUrl: '',
          releasesUrl: '',
          pendingReleaseNotes: activePending,
          entries: activePending?.notes
            ? [{
                version: activePending.toVersion,
                tag: `v${activePending.toVersion}`,
                body: activePending.notes,
                releaseUrl: activePending.releaseUrl || ''
              }]
            : []
        };
      }
    }

    if (disposed || seq !== openSeq) return;
    activePayload = payload;
    if (mode === 'whats-new' && !activePending && payload.pendingReleaseNotes) {
      activePending = payload.pendingReleaseNotes;
    }

    const entries = Array.isArray(payload.entries) ? payload.entries : [];
    const highlights = Array.isArray(payload.highlightVersions) ? payload.highlightVersions : [];

    if (opts.initialVersion && entries.some((e) => e.version === opts.initialVersion)) {
      selectedKey = opts.initialVersion;
    } else if (mode === 'whats-new' && highlights.length > 1) {
      selectedKey = SUMMARY_KEY;
    } else if (mode === 'whats-new' && activePending?.toVersion && entries.some((e) => e.version === activePending!.toVersion)) {
      selectedKey = activePending.toVersion;
    } else if (payload.currentVersion && entries.some((e) => e.version === payload.currentVersion)) {
      selectedKey = payload.currentVersion;
    } else {
      selectedKey = entries[0]?.version || '';
    }

    renderHeaderAndNotice();
    renderSidebar();
    renderSelectedContent();
    openDialogElement();
  }

  function setTheme(theme: 'light' | 'dark'): void {
    currentTheme = theme === 'dark' ? 'dark' : 'light';
    if (hostEl) {
      hostEl.setAttribute('data-theme', currentTheme);
    }
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    openSeq += 1;
    closeDialog({ skipAck: true });
    if (hostEl && typeof hostEl.remove === 'function') {
      hostEl.remove();
    }
    hostEl = null;
    dialogEl = null;
  }

  return {
    open,
    close: closeDialog,
    isOpen: () => isModalOpen || isDialogActuallyOpen(),
    getMode: () => currentMode,
    getActivePendingVersion: () => activePending?.toVersion || '',
    setTheme,
    getHostElement: () => hostEl,
    dispose
  };
}
