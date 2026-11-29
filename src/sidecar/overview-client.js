/**
 * 天工（TianGong）会话概览面板原生注入客户端
 * - 纯原生 DOM（仅使用 document.createElement 与 textContent，零动态 HTML 拼接）
 * - 独立命名空间：__tiangongHost / __tiangongNative / __tiangongReceive / __tiangongBootPending
 * - 独立 DOM/样式/存储前缀：data-tiangong-root / data-tiangong-style / .tg-srv-* / tiangong:ov:
 * - 通过稳定锚点 [data-testid="overview-panel"] 挂载至面板末尾，自适应宿主 CSS 变量主题
 */
(function () {
  'use strict';

  const VERSION = '__TIANGONG_CLIENT_VERSION__';
  const ROOT_ATTR = 'data-tiangong-root';
  const ROOT_VALUE = 'dev-servers';
  const MODAL_VALUE = 'dev-servers-modal';
  const STYLE_ATTR = 'data-tiangong-style';
  const PANEL_TESTID = 'tg-dev-servers-panel';
  const OVERVIEW_SELECTOR = '[data-testid="overview-panel"]';
  const LS_OPEN_KEY = 'tiangong:ov:servers-open';
  const LS_OTHER_OPEN_KEY = 'tiangong:ov:other-open';

  if (
    globalThis.__tiangongNative &&
    globalThis.__tiangongNative.version === VERSION &&
    globalThis.__tiangongNative.active
  ) {
    return;
  }

  if (
    globalThis.__tiangongNative &&
    typeof globalThis.__tiangongNative.dispose === 'function'
  ) {
    try {
      globalThis.__tiangongNative.dispose();
    } catch {
      // 忽略旧实例清理异常
    }
  }

  const STYLE_CSS = `
[data-tiangong-root="dev-servers"] {
  box-sizing: border-box;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--border, rgba(127, 127, 127, 0.22));
  color: var(--foreground, #1f2328);
  font-size: 12px;
  line-height: 1.45;
}
[data-tiangong-root="dev-servers"] *,
[data-tiangong-root="dev-servers-modal"] * {
  box-sizing: border-box;
}
.tg-srv-sec {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tg-srv-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 4px 2px;
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
  text-align: left;
  font: inherit;
}
.tg-srv-head-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.tg-srv-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--foreground, #1f2328);
}
.tg-srv-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  background: var(--secondary, rgba(127, 127, 127, 0.14));
  color: var(--muted-foreground, #656d76);
}
.tg-srv-badge-running {
  background: color-mix(in srgb, var(--primary, #2563eb) 16%, transparent);
  color: var(--primary, #2563eb);
}
.tg-srv-badge-error {
  background: color-mix(in srgb, var(--error, #dc2626) 16%, transparent);
  color: var(--error, #dc2626);
}
.tg-srv-chevron {
  font-size: 11px;
  color: var(--muted-foreground, #656d76);
  user-select: none;
}
.tg-srv-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.tg-srv-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}
.tg-srv-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  padding: 3px 7px;
  border-radius: 5px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.25));
  background: var(--secondary, rgba(127, 127, 127, 0.08));
  color: var(--foreground, #1f2328);
  font-size: 11px;
  line-height: 1.3;
  cursor: pointer;
  white-space: nowrap;
}
.tg-srv-btn:hover:not(:disabled) {
  border-color: var(--primary, #2563eb);
}
.tg-srv-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}
.tg-srv-btn-primary {
  border-color: var(--primary, #2563eb);
  background: var(--primary, #2563eb);
  color: #ffffff;
}
.tg-srv-btn-danger {
  color: var(--error, #dc2626);
  border-color: color-mix(in srgb, var(--error, #dc2626) 45%, var(--border, rgba(127, 127, 127, 0.25)));
}
.tg-srv-btn-ghost {
  padding: 2px 5px;
  border-color: transparent;
  background: transparent;
  color: var(--muted-foreground, #656d76);
}
.tg-srv-btn-ghost:hover:not(:disabled) {
  background: var(--secondary, rgba(127, 127, 127, 0.14));
  border-color: transparent;
  color: var(--foreground, #1f2328);
}
.tg-srv-btn-active {
  border-color: var(--primary, #2563eb);
  color: var(--primary, #2563eb);
}
.tg-srv-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.tg-srv-card {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 6px 8px;
  border-radius: 6px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.22));
  background: var(--secondary, rgba(127, 127, 127, 0.05));
}
.tg-srv-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}
.tg-srv-row-main {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
}
.tg-srv-row-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 3px;
  flex-shrink: 0;
}
.tg-srv-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--muted-foreground, #8b949e);
}
.tg-srv-dot-running,
.tg-srv-dot-attached {
  background: var(--success, #16a34a);
}
.tg-srv-dot-starting,
.tg-srv-dot-stopping {
  background: var(--warning, #d97706);
  animation: tg-srv-pulse 1.2s ease-in-out infinite;
}
.tg-srv-dot-crashed {
  background: var(--error, #dc2626);
}
.tg-srv-dot-stopped {
  background: var(--muted-foreground, #8b949e);
}
@keyframes tg-srv-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
.tg-srv-name {
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tg-srv-tag {
  font-size: 10px;
  padding: 1px 4px;
  border-radius: 4px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.25));
  color: var(--muted-foreground, #656d76);
  flex-shrink: 0;
}
.tg-srv-port-link {
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 11px;
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid color-mix(in srgb, var(--primary, #2563eb) 35%, transparent);
  background: color-mix(in srgb, var(--primary, #2563eb) 10%, transparent);
  color: var(--primary, #2563eb);
  cursor: pointer;
  flex-shrink: 0;
}
.tg-srv-err-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--error, #dc2626);
  margin-left: 2px;
}
.tg-srv-err-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 11px;
  color: var(--error, #dc2626);
  padding: 3px 6px;
  border-radius: 4px;
  background: color-mix(in srgb, var(--error, #dc2626) 10%, transparent);
}
.tg-srv-err-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1 1 auto;
}
.tg-srv-notice {
  padding: 8px;
  border-radius: 6px;
  border: 1px dashed var(--border, rgba(127, 127, 127, 0.3));
  color: var(--muted-foreground, #656d76);
  font-size: 11px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.tg-srv-meta {
  font-size: 11px;
  color: var(--muted-foreground, #656d76);
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tg-srv-log-drawer {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-top: 2px;
  padding-top: 6px;
  border-top: 1px solid var(--border, rgba(127, 127, 127, 0.2));
}
.tg-srv-log-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}
.tg-srv-input {
  padding: 3px 6px;
  border-radius: 4px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.3));
  background: var(--background, #ffffff);
  color: var(--foreground, #1f2328);
  font-size: 11px;
  font-family: inherit;
  min-width: 0;
}
.tg-srv-input-grow {
  flex: 1 1 80px;
}
.tg-srv-log-box {
  max-height: 220px;
  overflow-y: auto;
  padding: 6px;
  border-radius: 5px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.22));
  background: var(--background, #0d1117);
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 11px;
  line-height: 1.4;
  white-space: pre-wrap;
  word-break: break-all;
}
.tg-srv-log-box-wide {
  max-height: none;
  flex: 1 1 auto;
}
.tg-srv-log-line {
  padding: 1px 0;
}
.tg-srv-log-stderr {
  color: var(--error, #dc2626);
}
.tg-srv-log-system {
  color: var(--warning, #d97706);
}
.tg-srv-log-empty {
  color: var(--muted-foreground, #656d76);
  font-style: italic;
}
.tg-srv-sub-sec {
  margin-top: 4px;
  padding-top: 6px;
  border-top: 1px dashed var(--border, rgba(127, 127, 127, 0.22));
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.tg-srv-sub-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  border: none;
  background: transparent;
  padding: 2px 0;
  color: var(--muted-foreground, #656d76);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
}
.tg-srv-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  background: rgba(0, 0, 0, 0.52);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}
.tg-srv-modal {
  width: min(560px, 94vw);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border-radius: 10px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.3));
  background: var(--background, #ffffff);
  color: var(--foreground, #1f2328);
  font-size: 12px;
  overflow: hidden;
}
.tg-srv-modal-wide {
  width: min(900px, 94vw);
  height: min(78vh, 680px);
}
.tg-srv-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.tg-srv-modal-title {
  font-size: 14px;
  font-weight: 600;
}
.tg-srv-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  flex: 1 1 auto;
  overflow: hidden;
}
.tg-srv-form-fields {
  display: flex;
  flex-direction: column;
  gap: 8px;
  overflow-y: auto;
  padding-right: 2px;
  flex: 1 1 auto;
}
.tg-srv-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.tg-srv-field-row {
  display: flex;
  gap: 8px;
}
.tg-srv-field-half {
  flex: 1 1 0;
}
.tg-srv-label {
  font-size: 11px;
  font-weight: 600;
  color: var(--muted-foreground, #656d76);
}
.tg-srv-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  cursor: pointer;
}
.tg-srv-textarea {
  min-height: 68px;
  resize: vertical;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
}
.tg-srv-modal-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--border, rgba(127, 127, 127, 0.2));
}
.tg-srv-foot-right {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}
`;

  function readBoolStorage(key, fallback) {
    try {
      if (typeof localStorage === 'undefined') return fallback;
      const val = localStorage.getItem(key);
      if (val === '0' || val === 'false') return false;
      if (val === '1' || val === 'true') return true;
      return fallback;
    } catch {
      return fallback;
    }
  }

  function writeBoolStorage(key, value) {
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.setItem(key, value ? '1' : '0');
    } catch {
      // 存储不可用时静默忽略
    }
  }

  function normalizePathKey(p) {
    return String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }

  function extractConversationId(pathname) {
    const match = String(pathname || '').match(/^\/c\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})/);
    return match ? match[1] : '';
  }

  function uriToLocalPath(rawUri) {
    if (typeof rawUri !== 'string') return '';
    const trimmed = rawUri.trim();
    if (!trimmed) return '';
    if (/^(?:vscode-remote|ssh):/i.test(trimmed)) {
      return '';
    }
    if (/^file:\/\//i.test(trimmed)) {
      let rest = trimmed.replace(/^file:\/\//i, '');
      if (/^localhost\//i.test(rest)) {
        rest = rest.slice('localhost'.length);
      }
      let decoded = rest;
      try {
        decoded = decodeURIComponent(rest);
      } catch {
        decoded = rest;
      }
      if (/^\/[A-Za-z]:\//.test(decoded)) {
        decoded = decoded.slice(1);
      }
      return decoded;
    }
    return trimmed;
  }

  function detectSshRemote(rawUri) {
    try {
      if (globalThis.sshRemote && globalThis.sshRemote.kind === 'ssh') {
        return true;
      }
    } catch {
      // 忽略访问异常
    }
    const title = typeof document !== 'undefined' ? String(document.title || '') : '';
    if (/\(SSH:\s*[^)]+\)|\[SSH:\s*[^\]]+\]/i.test(title)) {
      return true;
    }
    if (typeof rawUri === 'string' && /^(?:vscode-remote:\/\/ssh-remote|ssh:\/\/)/i.test(rawUri.trim())) {
      return true;
    }
    return false;
  }

  let cachedStore = null;

  function findReduxStore() {
    if (cachedStore && typeof cachedStore.getState === 'function') {
      try {
        cachedStore.getState();
        return cachedStore;
      } catch {
        cachedStore = null;
      }
    }
    if (typeof document === 'undefined') return null;

    const seeds = [];
    if (typeof document.getElementById === 'function') {
      const rootEl = document.getElementById('root');
      if (rootEl) seeds.push(rootEl);
      const appEl = document.getElementById('app');
      if (appEl) seeds.push(appEl);
    }
    if (document.body) {
      if (document.body.firstElementChild) seeds.push(document.body.firstElementChild);
      seeds.push(document.body);
    }

    const queue = [];
    for (const el of seeds) {
      if (!el || typeof el !== 'object') continue;
      const keys = Object.keys(el);
      for (const k of keys) {
        if (k.startsWith('__reactFiber$') || k.startsWith('__reactContainer$')) {
          if (el[k]) queue.push(el[k]);
        }
      }
    }

    const visited = new Set();
    let scanned = 0;
    while (queue.length > 0 && scanned < 2500) {
      const fiber = queue.shift();
      if (!fiber || typeof fiber !== 'object' || visited.has(fiber)) continue;
      visited.add(fiber);
      scanned += 1;

      const candidates = [
        fiber.memoizedProps && fiber.memoizedProps.store,
        fiber.memoizedProps && fiber.memoizedProps.value && fiber.memoizedProps.value.store,
        fiber.stateNode && fiber.stateNode.store
      ];
      for (const cand of candidates) {
        if (cand && typeof cand.getState === 'function') {
          cachedStore = cand;
          return cand;
        }
      }
      if (fiber.child) queue.push(fiber.child);
      if (fiber.sibling) queue.push(fiber.sibling);
      if (fiber.return) queue.push(fiber.return);
    }
    return null;
  }

  function extractSummaryWorkspaceUri(summary) {
    if (!summary || typeof summary !== 'object') return '';
    const lists = [
      summary.trajectoryMetadata && summary.trajectoryMetadata.workspaces,
      summary.workspaces
    ];
    for (const wsList of lists) {
      if (Array.isArray(wsList) && wsList.length > 0) {
        const ws = wsList[0];
        if (ws && typeof ws === 'object') {
          const uri =
            ws.workspaceFolderAbsoluteUri ||
            ws.gitRootAbsoluteUri ||
            ws.absoluteUri ||
            ws.cwdUri ||
            ws.uri;
          if (typeof uri === 'string' && uri.trim()) return uri.trim();
        }
      }
    }
    const direct =
      summary.workspaceFolderAbsoluteUri ||
      summary.gitRootAbsoluteUri ||
      summary.absoluteUri ||
      summary.cwdUri;
    return typeof direct === 'string' ? direct.trim() : '';
  }

  function resolveWorkspaceContext() {
    const pathname = typeof location !== 'undefined' ? String(location.pathname || '') : '';
    const conversationId = extractConversationId(pathname);
    let rawUri = '';
    if (conversationId) {
      const store = findReduxStore();
      if (store) {
        try {
          const rootState = store.getState();
          const summaries = rootState && rootState.trajectorySummaries && rootState.trajectorySummaries.summaries;
          const summary = summaries && summaries[conversationId];
          rawUri = extractSummaryWorkspaceUri(summary);
        } catch {
          rawUri = '';
        }
      }
    }
    const isSshRemote = detectSshRemote(rawUri);
    const workspaceRoot = isSshRemote ? '' : uriToLocalPath(rawUri);
    return {
      conversationId,
      rawUri,
      workspaceRoot,
      isSshRemote
    };
  }

  function parseArgsString(raw) {
    const text = String(raw || '').trim();
    if (!text) return [];
    const args = [];
    let current = '';
    let quote = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quote) {
        if (ch === quote) {
          quote = '';
        } else if (ch === '\\' && quote === '"' && i + 1 < text.length) {
          i += 1;
          current += text[i];
        } else {
          current += ch;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (/\s/.test(ch)) {
        if (current) {
          args.push(current);
          current = '';
        }
        continue;
      }
      current += ch;
    }
    if (current) args.push(current);
    return args;
  }

  function formatArgsString(args) {
    if (!Array.isArray(args) || args.length === 0) return '';
    return args.map((arg) => {
      const s = String(arg);
      return /\s/.test(s) ? '"' + s.replace(/"/g, '\\"') + '"' : s;
    }).join(' ');
  }

  function parseEnvLines(raw) {
    const out = {};
    const lines = String(raw || '').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) {
        throw new Error('环境变量每行必须为 KEY=VALUE 格式：' + trimmed);
      }
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1);
      out[key] = val;
    }
    return out;
  }

  function formatEnvLines(envObj) {
    if (!envObj || typeof envObj !== 'object') return '';
    return Object.entries(envObj).map(([k, v]) => k + '=' + String(v)).join('\n');
  }

  function copyPlainText(text) {
    const value = String(text || '');
    if (!value) return Promise.resolve(false);
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(value).then(() => true).catch(() => fallbackCopy(value));
    }
    return Promise.resolve(fallbackCopy(value));
  }

  function fallbackCopy(value) {
    if (typeof document === 'undefined' || !document.body) return false;
    try {
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.setAttribute('readonly', 'readonly');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  function clearChildren(el) {
    if (!el) return;
    if (typeof el.replaceChildren === 'function') {
      el.replaceChildren();
      return;
    }
    while (el.firstChild) {
      el.removeChild(el.firstChild);
    }
  }

  function makeEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  const state = {
    active: true,
    open: readBoolStorage(LS_OPEN_KEY, true),
    otherOpen: readBoolStorage(LS_OTHER_OPEN_KEY, false),
    conversationId: '',
    workspaceRoot: '',
    isSshRemote: false,
    loading: false,
    error: '',
    servers: [],
    detected: [],
    otherRunning: [],
    showDetected: false,
    clientSettings: {
      enabled: true,
      autoDetectEnabled: true,
      showOtherWorkspaces: true,
      maxLogLines: 1000,
      readyTimeoutSec: 30
    },
    busyNames: {},
    copiedKey: '',
    openLogName: '',
    logData: {
      name: '',
      status: 'stopped',
      actualPort: null,
      url: '',
      nextSeq: 1,
      totalBuffered: 0,
      lines: []
    },
    logStreamFilter: 'all',
    logGrep: '',
    wideLogOpen: false,
    formState: null
  };

  let rpcSeq = 0;
  const pendingRpcs = new Map();
  let rootSection = null;
  let modalBackdrop = null;
  let styleEl = null;
  let observer = null;
  let contextTimer = null;
  let mountDebounceTimer = null;
  let origPushState = null;
  let origReplaceState = null;
  let refreshTicket = 0;

  function callHost(method, params, timeoutMs) {
    if (!state.active) {
      return Promise.reject(new Error('天工概览面板客户端已卸载'));
    }
    if (typeof globalThis.__tiangongHost !== 'function') {
      return Promise.reject(new Error('天工 CDP 桥接尚未就绪'));
    }
    const id = 'tg-' + (++rpcSeq) + '-' + Date.now();
    const startWaitMs = (Number(state.clientSettings.readyTimeoutSec) > 0
      ? Number(state.clientSettings.readyTimeoutSec) + 10
      : 40) * 1000;
    const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : (method === 'servers.start' ? startWaitMs : 15000);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpcs.delete(id);
        reject(new Error('天工桥接调用超时：' + method));
      }, waitMs);
      pendingRpcs.set(id, { resolve, reject, timer });
      try {
        globalThis.__tiangongHost(JSON.stringify({ id, method, params: params || {} }));
      } catch (err) {
        clearTimeout(timer);
        pendingRpcs.delete(id);
        reject(err);
      }
    });
  }

  function getFilteredLogLines() {
    const lines = Array.isArray(state.logData.lines) ? state.logData.lines : [];
    const grepLower = state.logGrep.trim().toLowerCase();
    return lines.filter((item) => {
      if (state.logStreamFilter === 'stderr' && item.stream !== 'stderr') return false;
      if (grepLower && !String(item.text || '').toLowerCase().includes(grepLower)) return false;
      return true;
    });
  }

  function renderLogLinesInto(container) {
    if (!container) return;
    const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight <= 24;
    clearChildren(container);
    const lines = getFilteredLogLines();
    if (lines.length === 0) {
      container.appendChild(makeEl('div', 'tg-srv-log-empty', '暂无匹配日志输出'));
      return;
    }
    const frag = document.createDocumentFragment();
    for (const line of lines) {
      const cls = line.stream === 'stderr'
        ? 'tg-srv-log-line tg-srv-log-stderr'
        : (line.stream === 'system' ? 'tg-srv-log-line tg-srv-log-system' : 'tg-srv-log-line');
      frag.appendChild(makeEl('div', cls, line.text || ''));
    }
    container.appendChild(frag);
    if (nearBottom) {
      container.scrollTop = container.scrollHeight;
    }
  }

  function updateLiveLogBoxes() {
    if (rootSection && typeof rootSection.querySelector === 'function') {
      const inlineBox = rootSection.querySelector('[data-tg-log-viewport="inline"]');
      if (inlineBox) renderLogLinesInto(inlineBox);
    }
    if (modalBackdrop && typeof modalBackdrop.querySelector === 'function') {
      const wideBox = modalBackdrop.querySelector('[data-tg-log-viewport="wide"]');
      if (wideBox) renderLogLinesInto(wideBox);
    }
  }

  function handleServerStateEvent(payload) {
    if (!payload) return;
    if (
      payload.refresh &&
      payload.workspaceRoot &&
      state.workspaceRoot &&
      normalizePathKey(payload.workspaceRoot) === normalizePathKey(state.workspaceRoot)
    ) {
      void refreshWorkspace();
      return;
    }
    if (!payload.server) return;
    const srv = payload.server;
    const sameWs = state.workspaceRoot &&
      normalizePathKey(srv.workspaceRoot) === normalizePathKey(state.workspaceRoot);

    if (sameWs) {
      const idx = state.servers.findIndex((item) => item.name === srv.name);
      if (idx >= 0) {
        state.servers[idx] = srv;
      } else {
        void refreshWorkspace();
        return;
      }
      if (state.openLogName === srv.name) {
        state.logData.status = srv.status;
        state.logData.actualPort = srv.actualPort;
        state.logData.url = srv.url;
      }
    } else {
      const isActive = srv.status === 'starting' || srv.status === 'running' || srv.status === 'stopping' || srv.status === 'attached';
      const idx = state.otherRunning.findIndex((item) => item.instanceKey === srv.instanceKey);
      if (isActive) {
        if (idx >= 0) state.otherRunning[idx] = srv;
        else state.otherRunning.push(srv);
      } else if (idx >= 0) {
        state.otherRunning.splice(idx, 1);
      }
    }
    renderPanel();
  }

  function handleServerLogsEvent(payload) {
    if (!payload || !Array.isArray(payload.lines) || payload.lines.length === 0) return;
    if (!state.openLogName || payload.name !== state.openLogName) return;
    if (normalizePathKey(payload.workspaceRoot) !== normalizePathKey(state.workspaceRoot)) return;

    const maxLines = state.clientSettings.maxLogLines || 1000;
    const existing = Array.isArray(state.logData.lines) ? state.logData.lines : [];
    let lastSeq = existing.length > 0 ? existing[existing.length - 1].seq : 0;
    let changed = false;
    for (const line of payload.lines) {
      if (!line || typeof line.seq !== 'number') continue;
      if (existing.length > 0 && line.seq === lastSeq) {
        existing[existing.length - 1] = line;
        changed = true;
      } else if (line.seq > lastSeq) {
        existing.push(line);
        lastSeq = line.seq;
        changed = true;
      }
    }
    if (!changed) return;
    if (existing.length > maxLines) {
      existing.splice(0, existing.length - maxLines);
    }
    state.logData.lines = existing;
    if (typeof payload.nextSeq === 'number') {
      state.logData.nextSeq = payload.nextSeq;
    }
    updateLiveLogBoxes();
  }

  function handleIncomingMessage(msg) {
    if (!state.active || !msg || typeof msg !== 'object') return;
    if (msg.type === 'response' && typeof msg.id === 'string') {
      const entry = pendingRpcs.get(msg.id);
      if (!entry) return;
      pendingRpcs.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        const err = new Error(msg.error || '操作失败');
        err.code = msg.code || 'RPC_ERROR';
        entry.reject(err);
      }
      return;
    }
    if (msg.type === 'event') {
      if (msg.event === 'server-state') {
        handleServerStateEvent(msg.payload);
      } else if (msg.event === 'server-logs') {
        handleServerLogsEvent(msg.payload);
      } else if (msg.event === 'settings-changed' && msg.payload) {
        if (msg.payload.enabled === false) {
          dispose();
          return;
        }
        state.clientSettings = Object.assign({}, state.clientSettings, msg.payload);
        renderPanel();
      }
    }
  }

  async function refreshWorkspace(forceDetect) {
    if (!state.active || state.isSshRemote || !state.workspaceRoot) return;
    const ticket = ++refreshTicket;
    state.loading = true;
    state.error = '';
    renderPanel();
    try {
      const res = await callHost('servers.list', {
        workspaceRoot: state.workspaceRoot,
        includeDetected: forceDetect ? true : state.clientSettings.autoDetectEnabled
      });
      if (!state.active || ticket !== refreshTicket) return;
      state.servers = Array.isArray(res && res.servers) ? res.servers : [];
      state.detected = Array.isArray(res && res.detected) ? res.detected : [];
      state.otherRunning = Array.isArray(res && res.otherRunning) ? res.otherRunning : [];
      if (res && res.settings) {
        state.clientSettings = Object.assign({}, state.clientSettings, res.settings);
      }
      state.loading = false;
      renderPanel();
    } catch (err) {
      if (!state.active || ticket !== refreshTicket) return;
      state.loading = false;
      state.error = err && err.message ? err.message : '加载服务器列表失败';
      renderPanel();
    }
  }

  async function loadServerLogs(name) {
    const targetWs = state.workspaceRoot;
    if (!targetWs || !name) return;
    try {
      const res = await callHost('servers.logs', {
        workspaceRoot: targetWs,
        name,
        tail: 300
      });
      if (!state.active || state.openLogName !== name || state.workspaceRoot !== targetWs) return;
      state.logData = {
        name,
        status: res.status || 'stopped',
        actualPort: res.actualPort ?? null,
        url: res.url || '',
        nextSeq: res.nextSeq || 1,
        totalBuffered: res.totalBuffered || 0,
        lines: Array.isArray(res.lines) ? res.lines : []
      };
      renderPanel();
      if (state.wideLogOpen) renderModal();
    } catch (err) {
      if (!state.active || state.openLogName !== name || state.workspaceRoot !== targetWs) return;
      state.error = err && err.message ? err.message : '读取日志失败';
      renderPanel();
    }
  }

  function openLogDrawer(srv) {
    state.openLogName = srv.name;
    state.logData = {
      name: srv.name,
      status: srv.status,
      actualPort: srv.actualPort,
      url: srv.url,
      nextSeq: 1,
      totalBuffered: 0,
      lines: []
    };
    renderPanel();
    void loadServerLogs(srv.name);
  }

  async function runServerAction(name, actionFn) {
    state.busyNames[name] = true;
    state.error = '';
    renderPanel();
    try {
      await actionFn();
    } catch (err) {
      state.error = err && err.message ? err.message : '操作失败';
    } finally {
      delete state.busyNames[name];
      if (state.active) {
        renderPanel();
      }
    }
  }

  async function handleStartServer(name, restart, explicitWs) {
    const targetWs = explicitWs || state.workspaceRoot;
    if (!targetWs) return;
    await runServerAction(name, async () => {
      await callHost('servers.start', {
        workspaceRoot: targetWs,
        name,
        restart: Boolean(restart),
        waitForReady: true
      });
      if (state.active && state.workspaceRoot === targetWs) {
        await refreshWorkspace();
      }
    });
  }

  async function handleStopServer(workspaceRoot, name) {
    const busyKey = workspaceRoot + '::' + name;
    await runServerAction(busyKey, async () => {
      await callHost('servers.stop', { workspaceRoot, name });
      await refreshWorkspace();
    });
  }

  async function handleStartAll() {
    const targetWs = state.workspaceRoot;
    if (!targetWs) return;
    const targets = state.servers.filter(
      (s) => s.status === 'stopped' || s.status === 'crashed'
    );
    if (targets.length === 0) return;
    state.error = '';
    for (const s of targets) {
      if (!state.active || state.workspaceRoot !== targetWs) break;
      await handleStartServer(s.name, false, targetWs);
    }
  }

  async function handleStopAllWorkspace() {
    const targetWs = state.workspaceRoot;
    if (!targetWs) return;
    state.error = '';
    try {
      await callHost('servers.stopAll', { workspaceRoot: targetWs });
      if (!state.active || state.workspaceRoot !== targetWs) return;
      await refreshWorkspace();
    } catch (err) {
      if (!state.active || state.workspaceRoot !== targetWs) return;
      state.error = err && err.message ? err.message : '停止全部服务失败';
      renderPanel();
    }
  }

  async function handleImportDetected(candidate, autoStart) {
    const config = {
      name: candidate.name,
      runtimeExecutable: candidate.runtimeExecutable || undefined,
      runtimeArgs: Array.isArray(candidate.runtimeArgs) ? candidate.runtimeArgs : [],
      cwd: candidate.cwd || undefined,
      port: Number.isInteger(candidate.port) ? candidate.port : null,
      autoPort: candidate.autoPort !== false,
      env: candidate.env && typeof candidate.env === 'object' ? candidate.env : {},
      url: candidate.url || undefined
    };
    await runServerAction('detect:' + candidate.name, async () => {
      await callHost('servers.configure', {
        workspaceRoot: state.workspaceRoot,
        action: 'upsert',
        target: 'launch.json',
        config
      });
      await refreshWorkspace();
      if (autoStart) {
        await callHost('servers.start', {
          workspaceRoot: state.workspaceRoot,
          name: config.name,
          waitForReady: true
        });
        await refreshWorkspace();
      }
    });
  }

  function openCreateForm() {
    state.wideLogOpen = false;
    state.formState = {
      mode: 'create',
      originalName: '',
      originalSource: '',
      workspaceRoot: state.workspaceRoot,
      error: '',
      submitting: false,
      values: {
        name: '',
        runMode: 'command',
        runtimeExecutable: '',
        runtimeArgs: '',
        cwd: '',
        port: '',
        autoPort: true,
        url: '',
        envText: '',
        target: 'launch.json'
      }
    };
    renderModal();
  }

  function openEditForm(srv) {
    const cfg = srv && srv.config ? srv.config : {};
    const isAttach = !cfg.runtimeExecutable && Boolean(cfg.url);
    state.wideLogOpen = false;
    state.formState = {
      mode: 'edit',
      originalName: srv.name,
      originalSource: srv.source === 'private' ? 'private' : 'launch.json',
      workspaceRoot: state.workspaceRoot,
      error: '',
      submitting: false,
      values: {
        name: cfg.name || srv.name || '',
        runMode: isAttach ? 'attached' : 'command',
        runtimeExecutable: cfg.runtimeExecutable || '',
        runtimeArgs: formatArgsString(cfg.runtimeArgs),
        cwd: cfg.cwd || '',
        port: Number.isInteger(cfg.port) ? String(cfg.port) : '',
        autoPort: cfg.autoPort !== false,
        url: cfg.url || '',
        envText: formatEnvLines(cfg.env),
        target: srv.source === 'private' ? 'private' : 'launch.json'
      }
    };
    renderModal();
  }

  function closeModal() {
    state.wideLogOpen = false;
    state.formState = null;
    if (modalBackdrop) {
      modalBackdrop.remove();
      modalBackdrop = null;
    }
  }

  function buildLogControls(isWide) {
    const bar = makeEl('div', 'tg-srv-log-bar');

    const allBtn = makeEl(
      'button',
      'tg-srv-btn' + (state.logStreamFilter === 'all' ? ' tg-srv-btn-active' : ''),
      '全部'
    );
    allBtn.type = 'button';
    allBtn.addEventListener('click', () => {
      state.logStreamFilter = 'all';
      renderPanel();
      if (state.wideLogOpen) renderModal();
    });

    const errBtn = makeEl(
      'button',
      'tg-srv-btn' + (state.logStreamFilter === 'stderr' ? ' tg-srv-btn-active' : ''),
      '仅错误'
    );
    errBtn.type = 'button';
    errBtn.addEventListener('click', () => {
      state.logStreamFilter = 'stderr';
      renderPanel();
      if (state.wideLogOpen) renderModal();
    });

    const grepInput = makeEl('input', 'tg-srv-input tg-srv-input-grow');
    grepInput.type = 'text';
    grepInput.placeholder = '按关键词过滤...';
    grepInput.value = state.logGrep;
    grepInput.addEventListener('input', (ev) => {
      state.logGrep = ev.target.value || '';
      updateLiveLogBoxes();
    });

    bar.appendChild(allBtn);
    bar.appendChild(errBtn);
    bar.appendChild(grepInput);

    if (!isWide) {
      const expandBtn = makeEl('button', 'tg-srv-btn', '放大浮窗');
      expandBtn.type = 'button';
      expandBtn.addEventListener('click', () => {
        state.formState = null;
        state.wideLogOpen = true;
        renderModal();
      });
      bar.appendChild(expandBtn);
    }

    const clearBtn = makeEl('button', 'tg-srv-btn', '清空');
    clearBtn.type = 'button';
    clearBtn.addEventListener('click', () => {
      void callHost('servers.clearLogs', {
        workspaceRoot: state.workspaceRoot,
        name: state.openLogName
      }).then(() => {
        state.logData.lines = [];
        updateLiveLogBoxes();
      }).catch(() => {});
    });

    const copyBtn = makeEl('button', 'tg-srv-btn', '复制日志');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', () => {
      const text = getFilteredLogLines().map((l) => l.text || '').join('\n');
      void copyPlainText(text).then((ok) => {
        if (ok) {
          copyBtn.textContent = '已复制';
          setTimeout(() => {
            copyBtn.textContent = '复制日志';
          }, 1200);
        }
      });
    });

    bar.appendChild(clearBtn);
    bar.appendChild(copyBtn);
    return bar;
  }

  function renderServerRow(srv) {
    const card = makeEl('div', 'tg-srv-card');
    const row = makeEl('div', 'tg-srv-row');

    const main = makeEl('div', 'tg-srv-row-main');
    const dot = makeEl('span', 'tg-srv-dot tg-srv-dot-' + (srv.status || 'stopped'));
    dot.title = '状态：' + (srv.status || 'stopped');
    main.appendChild(dot);

    const nameEl = makeEl('span', 'tg-srv-name', srv.name);
    nameEl.title = srv.name;
    main.appendChild(nameEl);

    const srcLabel = srv.source === 'private' ? '私密' : 'launch.json';
    main.appendChild(makeEl('span', 'tg-srv-tag', srcLabel));

    const previewUrl = srv.url || (srv.actualPort ? 'http://localhost:' + srv.actualPort : '');
    const displayPort = srv.actualPort || srv.configuredPort;
    if (previewUrl) {
      const portBtn = makeEl('button', 'tg-srv-port-link', displayPort ? ':' + displayPort : '打开');
      portBtn.type = 'button';
      portBtn.title = '在系统浏览器打开 ' + previewUrl;
      portBtn.addEventListener('click', () => {
        void callHost('servers.openUrl', { url: previewUrl }).catch((err) => {
          state.error = err && err.message ? err.message : '打开浏览器失败';
          renderPanel();
        });
      });
      main.appendChild(portBtn);
    } else if (displayPort) {
      main.appendChild(makeEl('span', 'tg-srv-tag', ':' + displayPort));
    }

    const actions = makeEl('div', 'tg-srv-row-actions');
    const isBusy = Boolean(state.busyNames[srv.name] || state.busyNames[state.workspaceRoot + '::' + srv.name]);
    const isActive = srv.status === 'running' || srv.status === 'starting' || srv.status === 'attached';

    if (previewUrl) {
      const copyKey = 'url:' + srv.name;
      const copyUrlBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-ghost', state.copiedKey === copyKey ? '已复制' : '复制');
      copyUrlBtn.type = 'button';
      copyUrlBtn.title = '复制预览地址 ' + previewUrl;
      copyUrlBtn.addEventListener('click', () => {
        void copyPlainText(previewUrl).then((ok) => {
          if (ok) {
            state.copiedKey = copyKey;
            renderPanel();
            setTimeout(() => {
              if (state.copiedKey === copyKey) {
                state.copiedKey = '';
                renderPanel();
              }
            }, 1200);
          }
        });
      });
      actions.appendChild(copyUrlBtn);
    }

    const toggleBtn = makeEl(
      'button',
      isActive ? 'tg-srv-btn tg-srv-btn-danger' : 'tg-srv-btn tg-srv-btn-primary',
      isActive ? '停止' : '启动'
    );
    toggleBtn.type = 'button';
    toggleBtn.disabled = isBusy || srv.status === 'stopping';
    toggleBtn.addEventListener('click', () => {
      if (isActive) {
        void handleStopServer(state.workspaceRoot, srv.name);
      } else {
        void handleStartServer(srv.name, false);
      }
    });
    actions.appendChild(toggleBtn);

    if (isActive) {
      const restartBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-ghost', '重启');
      restartBtn.type = 'button';
      restartBtn.disabled = isBusy;
      restartBtn.addEventListener('click', () => {
        void handleStartServer(srv.name, true);
      });
      actions.appendChild(restartBtn);
    }

    const logBtn = makeEl(
      'button',
      'tg-srv-btn tg-srv-btn-ghost' + (state.openLogName === srv.name ? ' tg-srv-btn-active' : ''),
      '日志'
    );
    logBtn.type = 'button';
    if (srv.stderrCount > 0) {
      logBtn.appendChild(makeEl('span', 'tg-srv-err-dot'));
    }
    logBtn.addEventListener('click', () => {
      if (state.openLogName === srv.name) {
        state.openLogName = '';
        renderPanel();
      } else {
        openLogDrawer(srv);
      }
    });
    actions.appendChild(logBtn);

    const editBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-ghost', '编辑');
    editBtn.type = 'button';
    editBtn.addEventListener('click', () => openEditForm(srv));
    actions.appendChild(editBtn);

    row.appendChild(main);
    row.appendChild(actions);
    card.appendChild(row);

    if (srv.error) {
      const errBar = makeEl('div', 'tg-srv-err-line');
      const errTxt = makeEl('span', 'tg-srv-err-text', srv.error);
      errTxt.title = srv.error;
      errBar.appendChild(errTxt);
      if (state.openLogName !== srv.name) {
        const viewErrLog = makeEl('button', 'tg-srv-btn tg-srv-btn-ghost', '看日志');
        viewErrLog.type = 'button';
        viewErrLog.addEventListener('click', () => {
          openLogDrawer(srv);
        });
        errBar.appendChild(viewErrLog);
      }
      card.appendChild(errBar);
    }

    if (state.openLogName === srv.name) {
      const drawer = makeEl('div', 'tg-srv-log-drawer');
      drawer.appendChild(buildLogControls(false));
      const box = makeEl('div', 'tg-srv-log-box');
      box.setAttribute('data-tg-log-viewport', 'inline');
      renderLogLinesInto(box);
      drawer.appendChild(box);
      card.appendChild(drawer);
    }

    return card;
  }

  function renderDetectedCards() {
    const wrap = makeEl('div', 'tg-srv-list');
    for (const cand of state.detected) {
      const card = makeEl('div', 'tg-srv-card');
      const top = makeEl('div', 'tg-srv-row');
      const left = makeEl('div', 'tg-srv-row-main');
      left.appendChild(makeEl('span', 'tg-srv-name', cand.name));
      if (cand.framework) {
        left.appendChild(makeEl('span', 'tg-srv-tag', cand.framework));
      }
      if (Number.isInteger(cand.port)) {
        left.appendChild(makeEl('span', 'tg-srv-tag', ':' + cand.port));
      }

      const right = makeEl('div', 'tg-srv-row-actions');
      const busy = Boolean(state.busyNames['detect:' + cand.name]);

      const importStartBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-primary', '导入并启动');
      importStartBtn.type = 'button';
      importStartBtn.disabled = busy;
      importStartBtn.addEventListener('click', () => {
        void handleImportDetected(cand, true);
      });

      const importOnlyBtn = makeEl('button', 'tg-srv-btn', '仅导入');
      importOnlyBtn.type = 'button';
      importOnlyBtn.disabled = busy;
      importOnlyBtn.addEventListener('click', () => {
        void handleImportDetected(cand, false);
      });

      right.appendChild(importStartBtn);
      right.appendChild(importOnlyBtn);
      top.appendChild(left);
      top.appendChild(right);
      card.appendChild(top);

      const cmdDesc = [cand.runtimeExecutable || '']
        .concat(Array.isArray(cand.runtimeArgs) ? cand.runtimeArgs : [])
        .filter(Boolean)
        .join(' ');
      const metaText = cand.cwd ? cmdDesc + ' (' + cand.cwd + ')' : cmdDesc;
      if (metaText) {
        const meta = makeEl('div', 'tg-srv-meta', metaText);
        meta.title = metaText;
        card.appendChild(meta);
      }
      wrap.appendChild(card);
    }
    return wrap;
  }

  function renderOtherWorkspaces() {
    if (state.clientSettings.showOtherWorkspaces === false) return null;
    if (!Array.isArray(state.otherRunning) || state.otherRunning.length === 0) return null;

    const sec = makeEl('div', 'tg-srv-sub-sec');
    const head = makeEl('button', 'tg-srv-sub-head');
    head.type = 'button';
    head.appendChild(makeEl('span', '', '其他工作区运行中服务 (' + state.otherRunning.length + ')'));
    head.appendChild(makeEl('span', 'tg-srv-chevron', state.otherOpen ? 'v' : '>'));
    head.addEventListener('click', () => {
      state.otherOpen = !state.otherOpen;
      writeBoolStorage(LS_OTHER_OPEN_KEY, state.otherOpen);
      renderPanel();
    });
    sec.appendChild(head);

    if (state.otherOpen) {
      const list = makeEl('div', 'tg-srv-list');
      for (const srv of state.otherRunning) {
        const card = makeEl('div', 'tg-srv-card');
        const row = makeEl('div', 'tg-srv-row');
        const main = makeEl('div', 'tg-srv-row-main');
        main.appendChild(makeEl('span', 'tg-srv-dot tg-srv-dot-' + (srv.status || 'running')));
        main.appendChild(makeEl('span', 'tg-srv-tag', srv.workspaceName || '其他'));
        main.appendChild(makeEl('span', 'tg-srv-name', srv.name));
        if (srv.actualPort) {
          main.appendChild(makeEl('span', 'tg-srv-tag', ':' + srv.actualPort));
        }

        const actions = makeEl('div', 'tg-srv-row-actions');
        if (srv.url) {
          const openBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-ghost', '打开');
          openBtn.type = 'button';
          openBtn.addEventListener('click', () => {
            void callHost('servers.openUrl', { url: srv.url }).catch(() => {});
          });
          actions.appendChild(openBtn);
        }
        const stopBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-danger', '停止');
        stopBtn.type = 'button';
        stopBtn.disabled = Boolean(state.busyNames[srv.workspaceRoot + '::' + srv.name]);
        stopBtn.addEventListener('click', () => {
          void handleStopServer(srv.workspaceRoot, srv.name);
        });
        actions.appendChild(stopBtn);

        row.appendChild(main);
        row.appendChild(actions);
        card.appendChild(row);
        list.appendChild(card);
      }
      sec.appendChild(list);
    }

    return sec;
  }

  function renderPanel() {
    if (!state.active || !rootSection) return;
    clearChildren(rootSection);

    const runningCount = state.servers.filter(
      (s) => s.status === 'running' || s.status === 'starting' || s.status === 'attached'
    ).length;
    const hasCrashed = state.servers.some((s) => s.status === 'crashed');
    const totalCount = state.servers.length;

    const headBtn = makeEl('button', 'tg-srv-head');
    headBtn.type = 'button';
    headBtn.setAttribute('aria-expanded', state.open ? 'true' : 'false');

    const headLeft = makeEl('span', 'tg-srv-head-left');
    headLeft.appendChild(makeEl('span', 'tg-srv-title', '服务器'));
    const badgeClass = hasCrashed
      ? 'tg-srv-badge tg-srv-badge-error'
      : (runningCount > 0 ? 'tg-srv-badge tg-srv-badge-running' : 'tg-srv-badge');
    const badgeText = totalCount > 0 ? runningCount + '/' + totalCount : '0';
    headLeft.appendChild(makeEl('span', badgeClass, badgeText));

    headBtn.appendChild(headLeft);
    headBtn.appendChild(makeEl('span', 'tg-srv-chevron', state.open ? 'v' : '>'));
    headBtn.addEventListener('click', () => {
      state.open = !state.open;
      writeBoolStorage(LS_OPEN_KEY, state.open);
      renderPanel();
    });
    rootSection.appendChild(headBtn);

    if (!state.open) return;

    const body = makeEl('div', 'tg-srv-body');

    if (state.isSshRemote) {
      body.appendChild(
        makeEl('div', 'tg-srv-notice', '当前为 SSH 远端会话，天工服务器管理仅支持本机工作区（只读提示态）。')
      );
      const otherSec = renderOtherWorkspaces();
      if (otherSec) body.appendChild(otherSec);
      rootSection.appendChild(body);
      return;
    }

    if (!state.workspaceRoot) {
      const notice = makeEl('div', 'tg-srv-notice');
      notice.appendChild(makeEl('div', '', '未识别到当前会话对应的本机工作区。'));
      const retryBtn = makeEl('button', 'tg-srv-btn', '重新识别');
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', () => syncContextAndRefresh(true));
      notice.appendChild(retryBtn);
      body.appendChild(notice);
      const otherSec = renderOtherWorkspaces();
      if (otherSec) body.appendChild(otherSec);
      rootSection.appendChild(body);
      return;
    }

    // 顶部快捷工具条
    const toolbar = makeEl('div', 'tg-srv-toolbar');
    const hasStopped = state.servers.some((s) => s.status === 'stopped' || s.status === 'crashed');
    const hasActive = runningCount > 0;

    const startAllBtn = makeEl('button', 'tg-srv-btn', '全部启动');
    startAllBtn.type = 'button';
    startAllBtn.disabled = !hasStopped;
    startAllBtn.addEventListener('click', () => {
      void handleStartAll();
    });

    const stopAllBtn = makeEl('button', 'tg-srv-btn', '全部停止');
    stopAllBtn.type = 'button';
    stopAllBtn.disabled = !hasActive;
    stopAllBtn.addEventListener('click', () => {
      void handleStopAllWorkspace();
    });

    const addBtn = makeEl('button', 'tg-srv-btn', '+ 添加');
    addBtn.type = 'button';
    addBtn.addEventListener('click', () => openCreateForm());

    const detectLabel = state.detected.length > 0 ? '探测 (' + state.detected.length + ')' : '探测';
    const detectBtn = makeEl(
      'button',
      'tg-srv-btn' + (state.showDetected ? ' tg-srv-btn-active' : ''),
      detectLabel
    );
    detectBtn.type = 'button';
    detectBtn.addEventListener('click', () => {
      state.showDetected = !state.showDetected;
      if (state.showDetected) {
        void refreshWorkspace(true);
      } else {
        renderPanel();
      }
    });

    const openCfgBtn = makeEl('button', 'tg-srv-btn', '打开配置');
    openCfgBtn.type = 'button';
    openCfgBtn.addEventListener('click', () => {
      void callHost('servers.openConfig', {
        workspaceRoot: state.workspaceRoot,
        source: 'launch.json'
      }).catch((err) => {
        state.error = err && err.message ? err.message : '打开配置文件失败';
        renderPanel();
      });
    });

    toolbar.appendChild(startAllBtn);
    toolbar.appendChild(stopAllBtn);
    toolbar.appendChild(addBtn);
    toolbar.appendChild(detectBtn);
    toolbar.appendChild(openCfgBtn);
    body.appendChild(toolbar);

    if (state.error) {
      const errNotice = makeEl('div', 'tg-srv-err-line');
      const errText = makeEl('span', 'tg-srv-err-text', state.error);
      errText.title = state.error;
      errNotice.appendChild(errText);
      body.appendChild(errNotice);
    }

    if (state.servers.length > 0) {
      const list = makeEl('div', 'tg-srv-list');
      for (const srv of state.servers) {
        list.appendChild(renderServerRow(srv));
      }
      body.appendChild(list);
    } else if (state.detected.length > 0) {
      body.appendChild(makeEl('div', 'tg-srv-label', '探测到以下候选开发服务：'));
      body.appendChild(renderDetectedCards());
    } else if (!state.loading) {
      const empty = makeEl('div', 'tg-srv-notice');
      empty.appendChild(makeEl('div', '', '当前工作区尚未配置开发服务器。'));
      const actionsRow = makeEl('div', 'tg-srv-toolbar');
      const addEmptyBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-primary', '+ 添加服务');
      addEmptyBtn.type = 'button';
      addEmptyBtn.addEventListener('click', () => openCreateForm());
      const redetectBtn = makeEl('button', 'tg-srv-btn', '重新探测');
      redetectBtn.type = 'button';
      redetectBtn.addEventListener('click', () => {
        void refreshWorkspace(true);
      });
      actionsRow.appendChild(addEmptyBtn);
      actionsRow.appendChild(redetectBtn);
      empty.appendChild(actionsRow);
      body.appendChild(empty);
    }

    if (state.showDetected && state.servers.length > 0) {
      if (state.detected.length > 0) {
        body.appendChild(makeEl('div', 'tg-srv-label', '未导入的候选服务：'));
        body.appendChild(renderDetectedCards());
      } else {
        body.appendChild(makeEl('div', 'tg-srv-notice', '未发现更多可导入的候选服务。'));
      }
    }

    const otherSec = renderOtherWorkspaces();
    if (otherSec) body.appendChild(otherSec);

    rootSection.appendChild(body);
  }

  function renderWideLogModal(modal) {
    modal.className = 'tg-srv-modal tg-srv-modal-wide';
    const head = makeEl('div', 'tg-srv-modal-head');
    const titleText = '实时日志 - ' + (state.openLogName || '');
    head.appendChild(makeEl('div', 'tg-srv-modal-title', titleText));
    const closeBtn = makeEl('button', 'tg-srv-btn', '关闭');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', closeModal);
    head.appendChild(closeBtn);

    modal.appendChild(head);
    modal.appendChild(buildLogControls(true));

    const box = makeEl('div', 'tg-srv-log-box tg-srv-log-box-wide');
    box.setAttribute('data-tg-log-viewport', 'wide');
    renderLogLinesInto(box);
    modal.appendChild(box);
  }

  function renderFormModal(modal) {
    const fs = state.formState;
    const vals = fs.values;
    modal.className = 'tg-srv-modal';

    const head = makeEl('div', 'tg-srv-modal-head');
    head.appendChild(makeEl('div', 'tg-srv-modal-title', fs.mode === 'edit' ? '编辑开发服务器' : '添加开发服务器'));
    const closeBtn = makeEl('button', 'tg-srv-btn', '关闭');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', closeModal);
    head.appendChild(closeBtn);
    modal.appendChild(head);

    const form = makeEl('form', 'tg-srv-form');
    const fields = makeEl('div', 'tg-srv-form-fields');

    function addInputField(labelText, key, placeholder, type) {
      const wrap = makeEl('div', 'tg-srv-field');
      wrap.appendChild(makeEl('label', 'tg-srv-label', labelText));
      const inp = makeEl('input', 'tg-srv-input');
      inp.type = type || 'text';
      inp.placeholder = placeholder || '';
      inp.value = vals[key] || '';
      inp.addEventListener('input', (ev) => {
        vals[key] = ev.target.value;
      });
      wrap.appendChild(inp);
      return wrap;
    }

    fields.appendChild(addInputField('服务名称', 'name', '例如：web / api'));

    const modeField = makeEl('div', 'tg-srv-field');
    modeField.appendChild(makeEl('label', 'tg-srv-label', '运行方式'));
    const modeSelect = makeEl('select', 'tg-srv-input');
    const optCmd = makeEl('option', '', '命令启动（由天工托管进程树）');
    optCmd.value = 'command';
    const optAttach = makeEl('option', '', '外部 URL 附着（仅探测可达与打开预览）');
    optAttach.value = 'attached';
    modeSelect.appendChild(optCmd);
    modeSelect.appendChild(optAttach);
    modeSelect.value = vals.runMode;
    modeSelect.addEventListener('change', (ev) => {
      vals.runMode = ev.target.value;
      renderModal();
    });
    modeField.appendChild(modeSelect);
    fields.appendChild(modeField);

    if (vals.runMode === 'command') {
      const row1 = makeEl('div', 'tg-srv-field-row');
      const exeField = addInputField('启动程序', 'runtimeExecutable', 'pnpm / npm / dotnet / node / python');
      exeField.className = 'tg-srv-field tg-srv-field-half';
      const argsField = addInputField('启动参数（空格分隔）', 'runtimeArgs', 'run dev --port 5173');
      argsField.className = 'tg-srv-field tg-srv-field-half';
      row1.appendChild(exeField);
      row1.appendChild(argsField);
      fields.appendChild(row1);

      const row2 = makeEl('div', 'tg-srv-field-row');
      const cwdField = addInputField('工作目录（相对工作区）', 'cwd', '留空默认根目录，如 apps/web');
      cwdField.className = 'tg-srv-field tg-srv-field-half';
      const portField = addInputField('期望端口', 'port', '例如：5173', 'number');
      portField.className = 'tg-srv-field tg-srv-field-half';
      row2.appendChild(cwdField);
      row2.appendChild(portField);
      fields.appendChild(row2);

      const autoPortLabel = makeEl('label', 'tg-srv-check');
      const autoPortChk = document.createElement('input');
      autoPortChk.type = 'checkbox';
      autoPortChk.checked = Boolean(vals.autoPort);
      autoPortChk.addEventListener('change', (ev) => {
        vals.autoPort = Boolean(ev.target.checked);
      });
      autoPortLabel.appendChild(autoPortChk);
      autoPortLabel.appendChild(makeEl('span', '', '端口被占用时自动顺延空闲端口（autoPort）'));
      fields.appendChild(autoPortLabel);
    }

    fields.appendChild(
      addInputField(
        vals.runMode === 'attached' ? '预览地址（必填，仅本机环回）' : '预览地址模板（可选）',
        'url',
        'http://localhost:5173'
      )
    );

    if (vals.runMode === 'command') {
      const envField = makeEl('div', 'tg-srv-field');
      envField.appendChild(makeEl('label', 'tg-srv-label', '附加环境变量（每行 KEY=VALUE）'));
      const ta = makeEl('textarea', 'tg-srv-input tg-srv-textarea');
      ta.placeholder = 'BROWSER=none';
      ta.value = vals.envText || '';
      ta.addEventListener('input', (ev) => {
        vals.envText = ev.target.value;
      });
      envField.appendChild(ta);
      fields.appendChild(envField);
    }

    const targetField = makeEl('div', 'tg-srv-field');
    targetField.appendChild(makeEl('label', 'tg-srv-label', '配置保存位置'));
    const targetSelect = makeEl('select', 'tg-srv-input');
    const optShared = makeEl('option', '', '.claude/launch.json（项目共享，兼容 Claude Desktop）');
    optShared.value = 'launch.json';
    const optPriv = makeEl('option', '', '本机私密配置（不污染 Git 仓库）');
    optPriv.value = 'private';
    targetSelect.appendChild(optShared);
    targetSelect.appendChild(optPriv);
    targetSelect.value = vals.target;
    targetSelect.addEventListener('change', (ev) => {
      vals.target = ev.target.value;
    });
    targetField.appendChild(targetSelect);
    fields.appendChild(targetField);

    if (fs.error) {
      const errBox = makeEl('div', 'tg-srv-err-line');
      errBox.appendChild(makeEl('span', 'tg-srv-err-text', fs.error));
      fields.appendChild(errBox);
    }

    form.appendChild(fields);

    const foot = makeEl('div', 'tg-srv-modal-foot');
    if (fs.mode === 'edit') {
      const delBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-danger', '删除配置');
      delBtn.type = 'button';
      delBtn.disabled = fs.submitting;
      delBtn.addEventListener('click', () => {
        fs.submitting = true;
        fs.error = '';
        renderModal();
        void callHost('servers.configure', {
          workspaceRoot: fs.workspaceRoot || state.workspaceRoot,
          action: 'delete',
          target: fs.originalSource,
          name: fs.originalName
        }).then(() => {
          closeModal();
          return refreshWorkspace();
        }).catch((err) => {
          fs.submitting = false;
          fs.error = err && err.message ? err.message : '删除失败';
          renderModal();
        });
      });
      foot.appendChild(delBtn);
    }

    const footRight = makeEl('div', 'tg-srv-foot-right');
    const cancelBtn = makeEl('button', 'tg-srv-btn', '取消');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', closeModal);

    const saveBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-primary', fs.submitting ? '保存中...' : '保存');
    saveBtn.type = 'submit';
    saveBtn.disabled = fs.submitting;

    footRight.appendChild(cancelBtn);
    footRight.appendChild(saveBtn);
    foot.appendChild(footRight);

    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      if (fs.submitting) return;
      let envObj = {};
      try {
        envObj = vals.runMode === 'command' ? parseEnvLines(vals.envText) : {};
      } catch (err) {
        fs.error = err && err.message ? err.message : '环境变量格式无效';
        renderModal();
        return;
      }

      const trimmedPort = String(vals.port || '').trim();
      const parsedPort = trimmedPort ? Number(trimmedPort) : null;
      const config = {
        name: String(vals.name || '').trim(),
        runtimeExecutable: vals.runMode === 'command' ? String(vals.runtimeExecutable || '').trim() : '',
        runtimeArgs: vals.runMode === 'command' ? parseArgsString(vals.runtimeArgs) : [],
        cwd: vals.runMode === 'command' ? String(vals.cwd || '').trim() : '',
        port: vals.runMode === 'command' ? parsedPort : null,
        autoPort: Boolean(vals.autoPort),
        env: envObj,
        url: String(vals.url || '').trim()
      };

      fs.submitting = true;
      fs.error = '';
      renderModal();

      const targetWs = fs.workspaceRoot || state.workspaceRoot;
      void callHost('servers.configure', {
        workspaceRoot: targetWs,
        action: 'upsert',
        target: vals.target,
        config
      }).then(() => {
        const needDeleteOld = fs.mode === 'edit' && fs.originalName && (
          config.name !== fs.originalName ||
          (fs.originalSource === 'private' && vals.target === 'launch.json')
        );
        if (!needDeleteOld) return;
        return callHost('servers.configure', {
          workspaceRoot: targetWs,
          action: 'delete',
          target: fs.originalSource,
          name: fs.originalName
        });
      }).then(() => {
        closeModal();
        return refreshWorkspace();
      }).catch((err) => {
        fs.submitting = false;
        fs.error = err && err.message ? err.message : '保存配置失败';
        renderModal();
      });
    });

    form.appendChild(foot);
    modal.appendChild(form);
  }

  function renderModal() {
    if (!state.active || typeof document === 'undefined' || !document.body) return;
    if (!state.wideLogOpen && !state.formState) {
      closeModal();
      return;
    }
    if (!modalBackdrop || !modalBackdrop.parentNode) {
      modalBackdrop = makeEl('div', 'tg-srv-modal-backdrop');
      modalBackdrop.setAttribute(ROOT_ATTR, MODAL_VALUE);
      modalBackdrop.addEventListener('click', (ev) => {
        if (ev.target === modalBackdrop) closeModal();
      });
      document.body.appendChild(modalBackdrop);
    }
    clearChildren(modalBackdrop);
    const modal = makeEl('div', 'tg-srv-modal');
    if (state.wideLogOpen) {
      renderWideLogModal(modal);
    } else if (state.formState) {
      renderFormModal(modal);
    }
    modalBackdrop.appendChild(modal);
  }

  function ensureStyleInjected() {
    if (typeof document === 'undefined') return;
    const existing = typeof document.querySelector === 'function'
      ? document.querySelector('style[' + STYLE_ATTR + '="dev-servers"]')
      : null;
    if (existing) {
      styleEl = existing;
      styleEl.textContent = STYLE_CSS;
      return;
    }
    const targetParent = document.head || document.documentElement || document.body;
    if (!targetParent) return;
    styleEl = document.createElement('style');
    styleEl.setAttribute(STYLE_ATTR, 'dev-servers');
    styleEl.textContent = STYLE_CSS;
    targetParent.appendChild(styleEl);
  }

  function ensureMounted() {
    if (!state.active || typeof document === 'undefined' || typeof document.querySelector !== 'function') {
      return false;
    }
    const overview = document.querySelector(OVERVIEW_SELECTOR);
    if (!overview) return false;

    ensureStyleInjected();

    if (!rootSection) {
      const existing = typeof overview.querySelector === 'function'
        ? overview.querySelector('[' + ROOT_ATTR + '="' + ROOT_VALUE + '"]')
        : null;
      if (existing) {
        rootSection = existing;
      } else {
        rootSection = makeEl('section', 'tg-srv-sec');
        rootSection.setAttribute(ROOT_ATTR, ROOT_VALUE);
        rootSection.setAttribute('data-testid', PANEL_TESTID);
        overview.appendChild(rootSection);
      }
    } else if (rootSection.parentNode !== overview) {
      overview.appendChild(rootSection);
    }
    renderPanel();
    return true;
  }

  function syncContextAndRefresh(force) {
    if (!state.active) return;
    const ctx = resolveWorkspaceContext();
    const changed =
      ctx.conversationId !== state.conversationId ||
      ctx.workspaceRoot !== state.workspaceRoot ||
      ctx.isSshRemote !== state.isSshRemote;

    if (changed) {
      closeModal();
      state.conversationId = ctx.conversationId;
      state.workspaceRoot = ctx.workspaceRoot;
      state.isSshRemote = ctx.isSshRemote;
      state.openLogName = '';
      state.showDetected = false;
      state.error = '';
      state.servers = [];
      state.detected = [];
    }

    const mounted = ensureMounted();
    if (mounted && !state.isSshRemote && state.workspaceRoot && (changed || force)) {
      void refreshWorkspace();
    } else if (mounted && changed) {
      renderPanel();
    }
  }

  function scheduleSync() {
    if (!state.active || mountDebounceTimer) return;
    mountDebounceTimer = setTimeout(() => {
      mountDebounceTimer = null;
      syncContextAndRefresh(false);
    }, 60);
  }

  function onPopState() {
    scheduleSync();
  }

  function onKeyDown(ev) {
    if (ev && ev.key === 'Escape' && (state.wideLogOpen || state.formState)) {
      closeModal();
    }
  }

  function hookHistory() {
    if (typeof history === 'undefined') return;
    if (typeof history.pushState === 'function') {
      origPushState = history.pushState;
      history.pushState = function () {
        const res = origPushState.apply(this, arguments);
        scheduleSync();
        return res;
      };
    }
    if (typeof history.replaceState === 'function') {
      origReplaceState = history.replaceState;
      history.replaceState = function () {
        const res = origReplaceState.apply(this, arguments);
        scheduleSync();
        return res;
      };
    }
  }

  function restoreHistory() {
    if (typeof history === 'undefined') return;
    if (origPushState) {
      history.pushState = origPushState;
      origPushState = null;
    }
    if (origReplaceState) {
      history.replaceState = origReplaceState;
      origReplaceState = null;
    }
  }

  function dispose() {
    if (!state.active) return;
    state.active = false;

    if (mountDebounceTimer) {
      clearTimeout(mountDebounceTimer);
      mountDebounceTimer = null;
    }
    if (contextTimer) {
      clearInterval(contextTimer);
      contextTimer = null;
    }
    if (observer && typeof observer.disconnect === 'function') {
      try {
        observer.disconnect();
      } catch {
        // 忽略断开异常
      }
      observer = null;
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('keydown', onKeyDown);
    }
    restoreHistory();

    for (const entry of pendingRpcs.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('天工概览面板客户端已卸载'));
    }
    pendingRpcs.clear();

    closeModal();
    if (rootSection && typeof rootSection.remove === 'function') {
      rootSection.remove();
    }
    rootSection = null;

    if (styleEl && typeof styleEl.remove === 'function') {
      styleEl.remove();
    }
    styleEl = null;

    if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
      for (const node of document.querySelectorAll('[' + ROOT_ATTR + '="' + ROOT_VALUE + '"], [' + ROOT_ATTR + '="' + MODAL_VALUE + '"], style[' + STYLE_ATTR + '="dev-servers"]')) {
        if (node && typeof node.remove === 'function') node.remove();
      }
    }

    if (globalThis.__tiangongReceive === handleIncomingMessage) {
      delete globalThis.__tiangongReceive;
    }
    if (globalThis.__tiangongNative && globalThis.__tiangongNative.dispose === dispose) {
      globalThis.__tiangongNative.active = false;
    }
  }

  globalThis.__tiangongReceive = handleIncomingMessage;
  globalThis.__tiangongNative = {
    version: VERSION,
    active: true,
    dispose,
    refresh: () => syncContextAndRefresh(true),
    getState: () => ({
      version: VERSION,
      active: state.active,
      conversationId: state.conversationId,
      workspaceRoot: state.workspaceRoot,
      isSshRemote: state.isSshRemote,
      serversCount: state.servers.length,
      otherRunningCount: state.otherRunning.length
    })
  };

  if (Array.isArray(globalThis.__tiangongBootPending) && globalThis.__tiangongBootPending.length > 0) {
    const queued = globalThis.__tiangongBootPending.splice(0);
    for (const msg of queued) {
      handleIncomingMessage(msg);
    }
  }

  hookHistory();
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('popstate', onPopState);
    window.addEventListener('keydown', onKeyDown);
  }

  if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
    const target = document.body || document.documentElement;
    if (target) {
      observer = new MutationObserver(() => {
        scheduleSync();
      });
      observer.observe(target, { childList: true, subtree: true });
    }
  }

  contextTimer = setInterval(() => {
    if (!state.active) return;
    const needWorkspace = !state.workspaceRoot && !state.isSshRemote;
    const detached = !rootSection || !rootSection.parentNode;
    if (needWorkspace || detached) {
      syncContextAndRefresh(false);
    }
  }, 2000);
  if (contextTimer && typeof contextTimer.unref === 'function') {
    contextTimer.unref();
  }

  syncContextAndRefresh(true);
  void callHost('servers.ping', {}).then((res) => {
    if (res && res.settings && state.active) {
      state.clientSettings = Object.assign({}, state.clientSettings, res.settings);
      renderPanel();
    }
  }).catch(() => {});
})();
