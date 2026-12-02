/**
 * 天工（TianGong）会话顶部三 Tab、Redux 实时订阅与停靠预览抽屉客户端
 * - 复用 overview-client.js 建立的 __tiangongNative 共享桥接通道
 * - 在会话页顶部挂载「对话 | 上下文 | 编队」胶囊，缺失顶栏锚点时 Fail-Open 降级至右侧 Overview 顶部
 * - 零破坏 Shadow DOM 覆层切换：绝不卸载、移动、隐藏或修改任何 React 管理的聊天节点
 * - 通过 React Fiber 订阅宿主 Redux Store 的 trajectorySummaries.summaries，实时驱动家族成员角标与运行脉冲
 * - 严格遵循纯 DOM 安全门禁（仅用 createElement / createElementNS / createTextNode 与 textContent，零动态 HTML 注入，零 emoji）
 */

import { mountSessionContextView } from '../ui/session-context-view.ts';
import { mountSessionFleetView } from '../ui/session-fleet-view.ts';

(function () {
  'use strict';

  const native = globalThis.__tiangongNative;
  if (!native || !native.active || typeof native.callHost !== 'function') {
    return;
  }

  const VERSION = '__TIANGONG_CLIENT_VERSION__';
  if (
    native.sessionTabs &&
    native.sessionTabs.version === VERSION &&
    native.sessionTabs.active
  ) {
    return;
  }

  if (native.sessionTabs && typeof native.sessionTabs.dispose === 'function') {
    try {
      native.sessionTabs.dispose();
    } catch {
      // 忽略旧实例清理异常
    }
  }

  const LOGO_AST = typeof __TIANGONG_LOGO_AST__ !== 'undefined'
    ? __TIANGONG_LOGO_AST__
    : null;
  const SESSION_VIEWS_CSS = typeof __TIANGONG_SESSION_VIEWS_CSS__ === 'string'
    ? __TIANGONG_SESSION_VIEWS_CSS__
    : '';

  const ROOT_ATTR = 'data-tiangong-root';
  const STYLE_ATTR = 'data-tiangong-style';
  const TABBAR_ROOT_VALUE = 'session-tabs-bar';
  const FALLBACK_ROOT_VALUE = 'session-tabs-fallback';
  const OVERLAY_ROOT_VALUE = 'session-tabs-overlay';
  const STYLE_VALUE = 'session-tabs';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const REDUX_THROTTLE_MS = 320;
  const MAX_CODE_PREVIEW_LINES = 4000;

  const TITLEBAR_ANCHORS = [
    '[data-testid="titlebar-more-actions"]',
    '[data-testid="toggle-overview-panel"]',
    '[data-testid="toggle-aux-sidebar"]'
  ];

  // 宿主轻 DOM 样式：全部类名严格以 .tg-ctx- 开头
  const TABBAR_STYLE_CSS = `
.tg-ctx-tabbar {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  margin-right: 6px;
  border-radius: 8px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.22));
  background: var(--secondary, rgba(127, 127, 127, 0.08));
  color: var(--foreground, #1f2328);
  font-family: var(--font-sans, "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif);
  font-size: 12px;
  line-height: 1;
  vertical-align: middle;
  flex-shrink: 0;
  user-select: none;
}
.tg-ctx-tabbar-fallback {
  display: flex;
  width: 100%;
  margin: 4px 0 8px 0;
  padding: 3px;
  box-sizing: border-box;
  justify-content: space-between;
}
.tg-ctx-tab-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--muted-foreground, #656d76);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, color 120ms ease, box-shadow 120ms ease;
}
.tg-ctx-tabbar-fallback .tg-ctx-tab-btn {
  flex: 1 1 0;
  min-width: 0;
}
.tg-ctx-tab-btn:hover {
  color: var(--foreground, #1f2328);
  background: color-mix(in srgb, var(--foreground, #1f2328) 6%, transparent);
}
.tg-ctx-tab-btn:focus-visible {
  outline: none;
  box-shadow: 0 0 0 1.5px var(--ring, var(--primary, #2563eb));
}
.tg-ctx-tab-btn-active {
  background: var(--background, #ffffff);
  color: var(--foreground, #1f2328);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}
.tg-ctx-tab-btn-active:hover {
  background: var(--background, #ffffff);
}
.tg-ctx-tab-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 13px;
  height: 13px;
  flex-shrink: 0;
}
.tg-ctx-tab-icon svg {
  width: 13px;
  height: 13px;
  display: block;
}
.tg-ctx-tab-label {
  white-space: nowrap;
}
.tg-ctx-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 5px;
  border-radius: 9999px;
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  background: var(--border, rgba(127, 127, 127, 0.2));
  color: var(--foreground, #1f2328);
}
.tg-ctx-dot-warn {
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  background: var(--warning, #d97706);
  flex-shrink: 0;
}
.tg-ctx-dot-live {
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  background: var(--success, #16a34a);
  flex-shrink: 0;
  animation: tg-ctx-pulse 1.4s ease-in-out infinite;
}
.tg-ctx-overlay-host {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 30;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--background, #ffffff);
  color: var(--foreground, #1f2328);
}
.tg-ctx-overlay-fixed {
  position: fixed;
  z-index: 35;
}
@keyframes tg-ctx-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.4; transform: scale(0.85); }
}
`;

  // 当未注入外部 CSS 时在 ShadowRoot 内部使用的极简结构兜底样式
  const FALLBACK_SHADOW_CSS = `
:host {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--background, #ffffff);
  color: var(--foreground, #1f2328);
  font-family: var(--font-sans, "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif);
  font-size: 13px;
}
:host([data-theme="dark"]) {
  color-scheme: dark;
  background: var(--background, #14161a);
  color: var(--foreground, #e8edf5);
}
:host([data-theme="light"]) {
  color-scheme: light;
}
.tg-views-shell {
  position: relative;
  display: flex;
  flex: 1 1 auto;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.tg-views-main {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  padding: 16px;
}
.tg-views-pane[hidden] {
  display: none;
}
.tg-drawer-backdrop {
  display: none;
}
.tg-drawer-backdrop.is-open {
  display: none;
}
.tg-drawer {
  width: 420px;
  max-width: 100%;
  flex-shrink: 0;
  display: none;
  flex-direction: column;
  min-height: 0;
  border-left: 1px solid var(--border, rgba(127, 127, 127, 0.24));
  background: var(--card, var(--background, #ffffff));
}
.tg-drawer.is-open {
  display: flex;
}
.tg-drawer-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--border, rgba(127, 127, 127, 0.2));
}
.tg-drawer-title-wrap {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1 1 auto;
}
.tg-drawer-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  padding: 12px 14px;
}
.tg-drawer-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.tg-drawer-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 9px;
  border-radius: 6px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.28));
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.tg-drawer-btn.is-primary {
  border-color: var(--primary, #2563eb);
  color: var(--primary, #2563eb);
}
.tg-drawer-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  cursor: pointer;
}
.tg-drawer-code-table {
  display: table;
  width: 100%;
  font-family: var(--font-mono, ui-monospace, Consolas, monospace);
  font-size: 12px;
  line-height: 1.5;
}
.tg-drawer-line {
  display: table-row;
}
.tg-drawer-lineno {
  display: table-cell;
  padding-right: 12px;
  text-align: right;
  opacity: 0.55;
  user-select: none;
}
.tg-drawer-code-text {
  display: table-cell;
  white-space: pre-wrap;
  word-break: break-word;
}
.tg-drawer-image {
  max-width: 100%;
  height: auto;
  display: block;
}
`;

  let disposed = false;
  let styleEl = null;
  let tabbarEl = null;
  let fallbackBarEl = null;
  let overlayEl = null;
  let shadowRoot = null;
  let contextPaneEl = null;
  let fleetPaneEl = null;
  let drawerBackdropEl = null;
  let drawerEl = null;

  let activeTab = 'chat';
  let currentConversationId = '';
  let currentWorkspaceRoot = '';
  let tabbarMode = 'none';
  let overlayMode = 'none';

  let contextHandle = null;
  let contextMountedConvId = '';
  let contextMountedWsRoot = '';
  let contextPendingRefresh = false;
  let fleetHandle = null;
  let fleetMountedConvId = '';
  let fleetPendingRefresh = false;

  let drawerOpen = false;
  let drawerReqSeq = 0;
  let copyFeedbackTimer = null;

  let subscribedStore = null;
  let reduxUnsubscribe = null;
  let reduxThrottleTimer = null;
  let lastFamilySignature = '';
  let liveMap = new Map();

  let unsubHostEvents = null;
  let themeObserver = null;
  let placementResizeObserver = null;
  let observedPlacementNodes = new Set();
  let mediaQueryList = null;
  let mediaQueryListener = null;
  let lastActiveInteractionEl = null;
  let activeAnchorEl = null;
  let activeOverviewHostEl = null;
  let activeOverviewPanelEl = null;
  let internalDragActive = false;

  const tabBarControls = {
    primary: null,
    fallback: null
  };

  let settingsState = {
    enabled: true,
    resetTabOnConversationChange: true,
    fleetTabVisibility: 'always',
    defaultTimelineGranularity: 'turn',
    defaultTimelineMode: 'total'
  };

  let badgeState = {
    conversationId: '',
    ctxFillPct: null,
    cacheHitRatePct: null,
    hasUnexpectedDrop: false,
    rpcFleetMemberCount: 0,
    rpcFleetRunningCount: 0,
    liveFamilyCount: 0,
    liveRunningCount: 0
  };

  function getDoc() {
    return typeof document !== 'undefined' ? document : null;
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
    const doc = getDoc();
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function setElementVisible(el, visible, displayWhenVisible) {
    if (!el) return;
    if (visible) {
      el.hidden = false;
      if (typeof el.removeAttribute === 'function') el.removeAttribute('hidden');
      if (el.style) el.style.display = displayWhenVisible !== undefined ? displayWhenVisible : '';
    } else {
      el.hidden = true;
      if (typeof el.setAttribute === 'function') el.setAttribute('hidden', '');
      if (el.style) el.style.display = 'none';
    }
  }

  function isDescendantOrSelf(ancestor, node) {
    if (!ancestor || !node) return false;
    if (ancestor === node) return true;
    if (typeof ancestor.contains === 'function') {
      try {
        return ancestor.contains(node);
      } catch {
        // 忽略宿主 contains 异常并回退遍历
      }
    }
    let cur = node;
    while (cur) {
      if (cur === ancestor) return true;
      cur = cur.parentNode || null;
    }
    return false;
  }

  function makeSvgIcon(kind, size) {
    const doc = getDoc();
    if (!doc) return null;
    const px = size || 13;
    const createSvg = typeof doc.createElementNS === 'function'
      ? (t) => doc.createElementNS(SVG_NS, t)
      : (t) => doc.createElement(t);
    const svg = createSvg('svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', String(px));
    svg.setAttribute('height', String(px));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');

    const pathsByKind = {
      chat: [
        'M2.5 3.5A1.5 1.5 0 0 1 4 2H12A1.5 1.5 0 0 1 13.5 3.5V9.5A1.5 1.5 0 0 1 12 11H6.5L3.5 13.8V11H4A1.5 1.5 0 0 1 2.5 9.5Z'
      ],
      context: [
        'M8 2.2L13.5 5.2L8 8.2L2.5 5.2Z',
        'M2.5 8L8 11L13.5 8',
        'M2.5 10.8L8 13.8L13.5 10.8'
      ],
      fleet: [
        'M4.5 4.2A1.5 1.5 0 1 0 4.5 1.2A1.5 1.5 0 1 0 4.5 4.2Z',
        'M4.5 14.8A1.5 1.5 0 1 0 4.5 11.8A1.5 1.5 0 1 0 4.5 14.8Z',
        'M11.8 9.5A1.5 1.5 0 1 0 11.8 6.5A1.5 1.5 0 1 0 11.8 9.5Z',
        'M4.5 4.2V11.8',
        'M4.5 6.5C4.5 8 7 8 10.3 8'
      ],
      close: [
        'M4.2 4.2L11.8 11.8',
        'M11.8 4.2L4.2 11.8'
      ],
      copy: [
        'M5.5 5.5H12.5V13.5H5.5Z',
        'M3.5 10.5H2.8A.8.8 0 0 1 2 9.7V3.3A.8.8 0 0 1 2.8 2.5H9.2A.8.8 0 0 1 10 3.3V4'
      ],
      jump: [
        'M6 3.5H12.5V10',
        'M12.5 3.5L5.5 10.5',
        'M10.5 12.5H3.5V5.5'
      ]
    };

    const list = pathsByKind[kind] || [];
    for (const d of list) {
      const p = createSvg('path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  function extractConversationId(pathname) {
    const match = String(pathname || '').match(/^\/c\/([^/?#]+)/);
    if (!match || !match[1]) return '';
    try {
      return decodeURIComponent(match[1]).trim();
    } catch {
      return String(match[1]).trim();
    }
  }

  function uriToLocalPath(rawUri) {
    if (typeof rawUri !== 'string') return '';
    const trimmed = rawUri.trim();
    if (!trimmed || /^(?:vscode-remote|ssh):/i.test(trimmed)) return '';
    if (/^file:\/\//i.test(trimmed)) {
      let rest = trimmed.replace(/^file:\/\//i, '');
      if (/^localhost\//i.test(rest)) rest = rest.slice('localhost'.length);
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

  function detectHostTheme() {
    const doc = getDoc();
    if (doc) {
      const rootEl = doc.documentElement;
      if (rootEl) {
        if (rootEl.classList && rootEl.classList.contains('dark')) return 'dark';
        if (rootEl.classList && rootEl.classList.contains('light')) return 'light';
        const attrTheme = String(rootEl.getAttribute('data-theme') || '').toLowerCase();
        if (attrTheme === 'dark') return 'dark';
        if (attrTheme === 'light') return 'light';
        if (typeof getComputedStyle === 'function') {
          try {
            const scheme = String(getComputedStyle(rootEl).colorScheme || '').toLowerCase();
            if (scheme === 'dark') return 'dark';
            if (scheme === 'light') return 'light';
          } catch {
            // 忽略计算样式异常
          }
        }
      }
      if (doc.body && doc.body.classList) {
        if (doc.body.classList.contains('dark')) return 'dark';
        if (doc.body.classList.contains('light')) return 'light';
      }
    }
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      try {
        if (window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
      } catch {
        // 忽略媒体查询异常
      }
    }
    return 'light';
  }

  function syncOverlayTheme() {
    if (!overlayEl) return;
    overlayEl.setAttribute('data-theme', detectHostTheme());
  }

  function readInsightsSettingsFromClient(rawSettings) {
    const base = typeof native.getClientSettings === 'function' ? native.getClientSettings() : null;
    const merged = Object.assign(
      {},
      base && typeof base === 'object' ? base : {},
      rawSettings && typeof rawSettings === 'object' ? rawSettings : {}
    );
    if (merged.globalEnabled === false) {
      return {
        enabled: false,
        resetTabOnConversationChange: true,
        fleetTabVisibility: 'always',
        defaultTimelineGranularity: 'turn',
        defaultTimelineMode: 'total'
      };
    }
    const ins = merged.insights && typeof merged.insights === 'object' ? merged.insights : {};
    const vis = ins.fleetTabVisibility;
    return {
      enabled: ins.enabled !== false && ins.sessionTabsEnabled !== false,
      resetTabOnConversationChange: ins.resetTabOnConversationChange !== false,
      fleetTabVisibility: vis === 'when-children' || vis === 'hidden' ? vis : 'always',
      defaultTimelineGranularity: ins.defaultTimelineGranularity === 'step' ? 'step' : 'turn',
      defaultTimelineMode: ins.defaultTimelineMode === 'delta' ? 'delta' : 'total'
    };
  }

  function getReactFiber(el) {
    if (!el || typeof el !== 'object') return null;
    try {
      const keys = Object.keys(el);
      for (let i = 0; i < keys.length; i++) {
        if (keys[i].startsWith('__reactFiber$') || keys[i].startsWith('__reactContainer$')) {
          return el[keys[i]];
        }
      }
    } catch {
      // 忽略属性读取异常
    }
    return null;
  }

  function findHostRouter() {
    const doc = getDoc();
    if (!doc || typeof doc.querySelector !== 'function') return null;
    const rootEl = doc.querySelector('#root');
    const seeds = [
      doc.querySelector('a[href="/customizations"]'),
      doc.querySelector('[data-testid="sidebar-navigation-items"]'),
      doc.querySelector('[data-testid="titlebar-more-actions"]'),
      doc.querySelector('[data-testid="overview-panel-host"]'),
      rootEl && rootEl.firstElementChild,
      rootEl,
      doc.body && doc.body.firstElementChild
    ];

    for (const seed of seeds) {
      if (!seed) continue;
      let node = getReactFiber(seed);
      let steps = 0;
      while (node && steps < 256) {
        steps += 1;
        if (node.tag === 10) {
          const val = node.memoizedProps && node.memoizedProps.value;
          if (val && typeof val.navigate === 'function' && typeof val.buildRouteTree === 'function') {
            return val;
          }
        }
        node = node.return;
      }
    }
    return null;
  }

  function findReduxStore() {
    if (subscribedStore && typeof subscribedStore.getState === 'function') {
      try {
        subscribedStore.getState();
        return subscribedStore;
      } catch {
        subscribedStore = null;
      }
    }
    const doc = getDoc();
    if (!doc) return null;

    const rootEl = typeof doc.querySelector === 'function' ? doc.querySelector('#root') : null;
    const seeds = [];
    if (typeof doc.querySelector === 'function') {
      for (const sel of [
        '[aria-label="Message input"]',
        '[data-testid="overview-panel-host"]',
        '[data-testid="titlebar-more-actions"]',
        '[data-testid="overview-panel"]',
        'a[href="/customizations"]',
        '[data-testid="sidebar-navigation-items"]'
      ]) {
        const el = doc.querySelector(sel);
        if (el) seeds.push(el);
      }
    }
    if (rootEl) {
      if (rootEl.firstElementChild) seeds.push(rootEl.firstElementChild);
      seeds.push(rootEl);
    }
    if (doc.body) {
      if (doc.body.firstElementChild) seeds.push(doc.body.firstElementChild);
      seeds.push(doc.body);
    }

    // 首选沿 __reactFiber$ 向上查找 tag === 10 的 Provider value.store
    for (const seed of seeds) {
      if (!seed) continue;
      let node = getReactFiber(seed);
      let steps = 0;
      while (node && steps < 256) {
        steps += 1;
        if (node.tag === 10) {
          const store = node.memoizedProps && node.memoizedProps.value && node.memoizedProps.value.store;
          if (store && typeof store.getState === 'function' && typeof store.subscribe === 'function') {
            return store;
          }
        }
        node = node.return;
      }
    }

    // 回退扫描 Fiber 树（兼容直接挂载在节点 props.store 的测试桩或简化容器）
    const queue = [];
    for (const seed of seeds) {
      const f = getReactFiber(seed);
      if (f) queue.push(f);
    }
    const visited = new Set();
    let fallbackStore = null;
    let scanned = 0;
    while (queue.length > 0 && scanned < 1500) {
      const fiber = queue.shift();
      if (!fiber || typeof fiber !== 'object' || visited.has(fiber)) continue;
      visited.add(fiber);
      scanned += 1;

      const cands = [
        fiber.memoizedProps && fiber.memoizedProps.value && fiber.memoizedProps.value.store,
        fiber.memoizedProps && fiber.memoizedProps.store,
        fiber.stateNode && fiber.stateNode.store
      ];
      for (const cand of cands) {
        if (cand && typeof cand.getState === 'function') {
          if (typeof cand.subscribe === 'function') {
            return cand;
          }
          if (!fallbackStore) fallbackStore = cand;
        }
      }
      if (fiber.return) queue.push(fiber.return);
      if (fiber.child) queue.push(fiber.child);
      if (fiber.sibling) queue.push(fiber.sibling);
    }
    return fallbackStore;
  }

  function parseTimestampMs(raw) {
    if (!raw) return 0;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
    }
    if (typeof raw === 'string' && raw.trim()) {
      const trimmed = raw.trim();
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const n = Number(trimmed);
        return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
      }
      const parsed = Date.parse(trimmed);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    if (typeof raw === 'object' && raw.seconds !== undefined) {
      const sec = Number(raw.seconds || 0);
      const nanos = Number(raw.nanos || 0);
      if (Number.isFinite(sec) && sec > 0) {
        return Math.round(sec * 1000 + (Number.isFinite(nanos) ? nanos / 1e6 : 0));
      }
    }
    return 0;
  }

  function extractSummaryWorkspaceUris(entry) {
    if (!entry || typeof entry !== 'object') return [];
    const uris = [];
    const pushUri = (val) => {
      if (typeof val === 'string' && val.trim() && !uris.includes(val.trim())) {
        uris.push(val.trim());
      }
    };
    if (Array.isArray(entry.workspaceUris)) {
      for (const u of entry.workspaceUris) pushUri(u);
    }
    const lists = [
      entry.trajectoryMetadata && entry.trajectoryMetadata.workspaces,
      entry.workspaces
    ];
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const ws of list) {
        if (typeof ws === 'string') {
          pushUri(ws);
        } else if (ws && typeof ws === 'object') {
          pushUri(
            ws.workspaceFolderAbsoluteUri ||
            ws.gitRootAbsoluteUri ||
            ws.absoluteUri ||
            ws.cwdUri ||
            ws.uri
          );
        }
      }
    }
    pushUri(
      entry.workspaceFolderAbsoluteUri ||
      entry.gitRootAbsoluteUri ||
      entry.absoluteUri ||
      entry.cwdUri
    );
    return uris;
  }

  function normalizeSummaryEntry(conversationId, raw) {
    if (!raw || typeof raw !== 'object') return null;
    const meta = raw.trajectoryMetadata && typeof raw.trajectoryMetadata === 'object'
      ? raw.trajectoryMetadata
      : {};
    const killed = Boolean(raw.killed);
    const notFullyIdle = Boolean(raw.notFullyIdle);
    const rawStatus = raw.status;
    const statusNum = typeof rawStatus === 'number' ? rawStatus : Number(rawStatus);
    const statusStr = typeof rawStatus === 'string' ? rawStatus.trim() : String(rawStatus ?? '');
    const termReason = raw.latestExecutorTerminationReason ?? raw.terminationReason;
    const isTerminalReason = termReason === 1 || termReason === 2 || termReason === 3 || termReason === 6 || termReason === 11;
    const hasWaiting = Array.isArray(raw.waitingSteps) && raw.waitingSteps.length > 0;

    let isRunning = false;
    if (!killed) {
      if (typeof raw.isRunning === 'boolean') {
        isRunning = raw.isRunning;
      } else if (
        statusNum === 2 ||
        statusNum === 3 ||
        statusNum === 4 ||
        statusStr === 'CASCADE_RUN_STATUS_RUNNING' ||
        statusStr.toLowerCase() === 'running' ||
        hasWaiting
      ) {
        isRunning = true;
      } else if (notFullyIdle && !isTerminalReason) {
        isRunning = true;
      }
    }

    const parentConversationId = String(
      meta.parentConversationId ||
      raw.parentConversationId ||
      meta.parentCascadeId ||
      raw.parentCascadeId ||
      (raw.baseTrajectoryIdentifier && raw.baseTrajectoryIdentifier.identifier && raw.baseTrajectoryIdentifier.identifier.value) ||
      (meta.baseTrajectoryIdentifier && meta.baseTrajectoryIdentifier.identifier && meta.baseTrajectoryIdentifier.identifier.value) ||
      ''
    ).trim();

    const title = String(
      (raw.annotations && raw.annotations.title) ||
      raw.title ||
      raw.summary ||
      ''
    ).trim();

    const agentName = String(
      raw.agentName ||
      meta.agentName ||
      (raw.annotations && raw.annotations.agentName) ||
      ''
    ).trim();

    return {
      conversationId,
      title,
      status: statusStr,
      isRunning,
      notFullyIdle,
      killed,
      stepCount: Math.max(0, Number(raw.stepCount ?? raw.stepsCount ?? 0) || 0),
      agentName,
      parentConversationId,
      workspaceUris: extractSummaryWorkspaceUris(raw),
      lastModifiedMs: parseTimestampMs(raw.lastModifiedMs || raw.lastModifiedTime),
      unread: Boolean(raw.unread)
    };
  }

  function normalizeSummariesMap(rawSummaries) {
    const map = new Map();
    if (!rawSummaries || typeof rawSummaries !== 'object') return map;
    const entries = rawSummaries instanceof Map
      ? Array.from(rawSummaries.entries())
      : Object.entries(rawSummaries);
    for (const [cid, entry] of entries) {
      const id = String(cid || '').trim();
      if (!id) continue;
      const norm = normalizeSummaryEntry(id, entry);
      if (norm) map.set(id, norm);
    }
    return map;
  }

  function computeFamilyLiveStats(map, anchorId) {
    if (!anchorId || map.size === 0) {
      return { familyCount: 0, runningCount: 0, signature: '' };
    }
    const childrenByParent = new Map();
    for (const item of map.values()) {
      if (!item.parentConversationId) continue;
      let list = childrenByParent.get(item.parentConversationId);
      if (!list) {
        list = [];
        childrenByParent.set(item.parentConversationId, list);
      }
      list.push(item.conversationId);
    }

    const hasAnchorOrChild = map.has(anchorId) || childrenByParent.has(anchorId);
    if (!hasAnchorOrChild) {
      return { familyCount: 0, runningCount: 0, signature: '' };
    }

    // 向上回溯至顶层根会话（最多 8 层防环）
    let rootId = anchorId;
    const upSeen = new Set([rootId]);
    for (let depth = 0; depth < 8; depth++) {
      const cur = map.get(rootId);
      const parentId = cur ? cur.parentConversationId : '';
      if (!parentId || upSeen.has(parentId)) break;
      upSeen.add(parentId);
      rootId = parentId;
    }

    // 向下广度遍历收集全部家族成员（最多 6 层防环）
    const familyIds = [];
    const seen = new Set([rootId]);
    const queue = [{ id: rootId, depth: 0 }];
    while (queue.length > 0) {
      const node = queue.shift();
      familyIds.push(node.id);
      if (node.depth >= 6) continue;
      const kids = childrenByParent.get(node.id);
      if (!kids) continue;
      for (const kidId of kids) {
        if (!seen.has(kidId)) {
          seen.add(kidId);
          queue.push({ id: kidId, depth: node.depth + 1 });
        }
      }
    }

    let runningCount = 0;
    const sigParts = [];
    for (const id of familyIds) {
      const item = map.get(id);
      if (item && item.isRunning) runningCount += 1;
      sigParts.push(
        id + ':' + (item ? (item.isRunning ? '1' : '0') + ':' + item.stepCount + ':' + (item.killed ? '1' : '0') : 'missing')
      );
    }
    return {
      familyCount: familyIds.length,
      runningCount,
      signature: sigParts.join('|')
    };
  }

  function resolveLiveWorkspaceRoot(conversationId) {
    if (!conversationId) return '';
    const live = liveMap.get(conversationId);
    if (live && Array.isArray(live.workspaceUris)) {
      for (const uri of live.workspaceUris) {
        const local = uriToLocalPath(uri);
        if (local) return local;
      }
    }
    const nativeState = typeof native.getState === 'function' ? native.getState() : null;
    if (nativeState && nativeState.conversationId === conversationId && nativeState.workspaceRoot && !nativeState.isSshRemote) {
      return String(nativeState.workspaceRoot);
    }
    return '';
  }

  function applyReduxLiveSnapshot() {
    if (disposed || !subscribedStore) return;
    let rawSummaries = null;
    try {
      const rootState = subscribedStore.getState();
      rawSummaries = rootState && rootState.trajectorySummaries && rootState.trajectorySummaries.summaries;
    } catch {
      return;
    }
    liveMap = normalizeSummariesMap(rawSummaries);
    const stats = computeFamilyLiveStats(liveMap, currentConversationId);
    badgeState.liveFamilyCount = stats.familyCount;
    badgeState.liveRunningCount = stats.runningCount;

    const ws = resolveLiveWorkspaceRoot(currentConversationId);
    if (ws) currentWorkspaceRoot = ws;

    renderTabbarState();

    if (stats.signature !== lastFamilySignature) {
      lastFamilySignature = stats.signature;
      const selfLive = currentConversationId ? (liveMap.get(currentConversationId) || null) : null;
      if (activeTab === 'context' && contextHandle && typeof contextHandle.notifyLiveUpdate === 'function') {
        try {
          contextHandle.notifyLiveUpdate(selfLive);
        } catch {
          // Fail-Open：忽略视图实时更新异常
        }
      } else if (contextHandle && contextMountedConvId === currentConversationId) {
        contextPendingRefresh = true;
      }
      if (activeTab === 'fleet' && fleetHandle && typeof fleetHandle.notifyLiveUpdate === 'function') {
        try {
          fleetHandle.notifyLiveUpdate(new Map(liveMap));
        } catch {
          // Fail-Open：忽略视图实时更新异常
        }
      } else if (fleetHandle && fleetMountedConvId === currentConversationId) {
        fleetPendingRefresh = true;
      }
    }
  }

  function scheduleReduxUpdate() {
    if (disposed || reduxThrottleTimer) return;
    reduxThrottleTimer = setTimeout(() => {
      reduxThrottleTimer = null;
      if (!disposed) {
        applyReduxLiveSnapshot();
      }
    }, REDUX_THROTTLE_MS);
    if (reduxThrottleTimer && typeof reduxThrottleTimer.unref === 'function') {
      reduxThrottleTimer.unref();
    }
  }

  function detachReduxSubscription() {
    if (reduxThrottleTimer) {
      clearTimeout(reduxThrottleTimer);
      reduxThrottleTimer = null;
    }
    if (typeof reduxUnsubscribe === 'function') {
      try {
        reduxUnsubscribe();
      } catch {
        // 忽略退订异常
      }
      reduxUnsubscribe = null;
    }
    subscribedStore = null;
  }

  function ensureReduxSubscription() {
    if (disposed) return;
    const store = findReduxStore();
    if (!store) return;
    if (subscribedStore === store) return;
    detachReduxSubscription();
    subscribedStore = store;
    applyReduxLiveSnapshot();
    if (typeof store.subscribe === 'function') {
      try {
        reduxUnsubscribe = store.subscribe(() => {
          scheduleReduxUpdate();
        });
      } catch {
        reduxUnsubscribe = null;
      }
    }
  }

  function ensureStyleInjected() {
    const doc = getDoc();
    if (!doc) return;
    if (styleEl && styleEl.isConnected) return;
    const existing = typeof doc.querySelector === 'function'
      ? doc.querySelector('style[' + STYLE_ATTR + '="' + STYLE_VALUE + '"]')
      : null;
    if (existing) {
      styleEl = existing;
      if (styleEl.textContent !== TABBAR_STYLE_CSS) {
        styleEl.textContent = TABBAR_STYLE_CSS;
      }
      return;
    }
    const targetParent = doc.head || doc.documentElement || doc.body;
    if (!targetParent) return;
    styleEl = doc.createElement('style');
    styleEl.setAttribute(STYLE_ATTR, STYLE_VALUE);
    styleEl.textContent = TABBAR_STYLE_CSS;
    targetParent.appendChild(styleEl);
  }

  function buildTabbarDom(isFallback) {
    const doc = getDoc();
    const bar = doc.createElement('div');
    bar.className = isFallback ? 'tg-ctx-tabbar tg-ctx-tabbar-fallback' : 'tg-ctx-tabbar';
    bar.setAttribute(ROOT_ATTR, isFallback ? FALLBACK_ROOT_VALUE : TABBAR_ROOT_VALUE);
    bar.setAttribute('role', 'tablist');
    bar.setAttribute('aria-label', '会话视图切换');

    function createTabButton(tabId, labelText, iconKind) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'tg-ctx-tab-btn';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('data-tg-tab', tabId);
      btn.setAttribute('aria-selected', 'false');

      const iconWrap = makeEl('span', 'tg-ctx-tab-icon');
      const iconSvg = makeSvgIcon(iconKind, 13);
      if (iconSvg) iconWrap.appendChild(iconSvg);
      btn.appendChild(iconWrap);

      const labelEl = makeEl('span', 'tg-ctx-tab-label', labelText);
      btn.appendChild(labelEl);

      btn.addEventListener('click', () => {
        setActiveTab(tabId);
      });
      return { btn, labelEl };
    }

    const chatCtrl = createTabButton('chat', '对话', 'chat');
    const ctxCtrl = createTabButton('context', '上下文', 'context');
    const ctxSpace = doc.createTextNode('');
    const ctxBadgeEl = makeEl('span', 'tg-ctx-badge', '');
    setElementVisible(ctxBadgeEl, false);
    const ctxWarnDot = makeEl('span', 'tg-ctx-dot-warn');
    ctxWarnDot.setAttribute('title', '检测到异常缓存重建');
    setElementVisible(ctxWarnDot, false);
    ctxCtrl.btn.appendChild(ctxSpace);
    ctxCtrl.btn.appendChild(ctxBadgeEl);
    ctxCtrl.btn.appendChild(ctxWarnDot);

    const fleetCtrl = createTabButton('fleet', '编队', 'fleet');
    const fleetSpace = doc.createTextNode('');
    const fleetBadgeEl = makeEl('span', 'tg-ctx-badge', '');
    setElementVisible(fleetBadgeEl, false);
    const fleetLiveDot = makeEl('span', 'tg-ctx-dot-live');
    fleetLiveDot.setAttribute('title', '存在运行中成员');
    setElementVisible(fleetLiveDot, false);
    fleetCtrl.btn.appendChild(fleetSpace);
    fleetCtrl.btn.appendChild(fleetBadgeEl);
    fleetCtrl.btn.appendChild(fleetLiveDot);

    bar.appendChild(chatCtrl.btn);
    bar.appendChild(ctxCtrl.btn);
    bar.appendChild(fleetCtrl.btn);

    return {
      bar,
      buttons: {
        chat: chatCtrl.btn,
        context: ctxCtrl.btn,
        fleet: fleetCtrl.btn
      },
      ctxSpace,
      ctxBadgeEl,
      ctxWarnDot,
      fleetSpace,
      fleetBadgeEl,
      fleetLiveDot
    };
  }

  function effectiveFleetMemberCount() {
    if (badgeState.liveFamilyCount > 0) {
      return Math.max(badgeState.liveFamilyCount, badgeState.rpcFleetMemberCount);
    }
    return badgeState.rpcFleetMemberCount;
  }

  function effectiveFleetRunningCount() {
    if (liveMap.size > 0) {
      return badgeState.liveRunningCount;
    }
    return badgeState.rpcFleetRunningCount;
  }

  function shouldShowFleetTab() {
    if (settingsState.fleetTabVisibility === 'hidden') return false;
    if (settingsState.fleetTabVisibility === 'when-children') {
      return effectiveFleetMemberCount() > 1;
    }
    return true;
  }

  function renderTabbarState() {
    const fleetVisible = shouldShowFleetTab();
    if (settingsState.fleetTabVisibility === 'hidden' && activeTab === 'fleet') {
      activeTab = 'chat';
      if (overlayEl) overlayEl.style.display = 'none';
    }

    let ctxBadgeText = '';
    if (typeof badgeState.ctxFillPct === 'number' && Number.isFinite(badgeState.ctxFillPct)) {
      ctxBadgeText = Math.round(badgeState.ctxFillPct) + '%';
    } else if (typeof badgeState.cacheHitRatePct === 'number' && Number.isFinite(badgeState.cacheHitRatePct)) {
      ctxBadgeText = Math.round(badgeState.cacheHitRatePct) + '%';
    }

    const fleetCount = effectiveFleetMemberCount();
    const fleetRunning = effectiveFleetRunningCount();

    for (const ctrl of [tabBarControls.primary, tabBarControls.fallback]) {
      if (!ctrl) continue;
      for (const id of ['chat', 'context', 'fleet']) {
        const btn = ctrl.buttons[id];
        if (!btn) continue;
        const isActive = activeTab === id;
        btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
        btn.className = isActive ? 'tg-ctx-tab-btn tg-ctx-tab-btn-active' : 'tg-ctx-tab-btn';
      }

      setElementVisible(ctrl.buttons.fleet, fleetVisible, 'inline-flex');

      ctrl.ctxSpace.textContent = ctxBadgeText ? ' ' : '';
      ctrl.ctxBadgeEl.textContent = ctxBadgeText;
      setElementVisible(ctrl.ctxBadgeEl, Boolean(ctxBadgeText), 'inline-flex');
      setElementVisible(ctrl.ctxWarnDot, Boolean(badgeState.hasUnexpectedDrop), 'inline-block');

      ctrl.fleetSpace.textContent = fleetCount > 0 ? ' ' : '';
      ctrl.fleetBadgeEl.textContent = fleetCount > 0 ? String(fleetCount) : '';
      setElementVisible(ctrl.fleetBadgeEl, fleetCount > 0, 'inline-flex');
      setElementVisible(ctrl.fleetLiveDot, fleetRunning > 0, 'inline-block');
    }
  }

  function isNodeConnected(el) {
    if (!el || typeof el !== 'object') return false;
    if (typeof el.isConnected === 'boolean') return el.isConnected;
    const doc = getDoc();
    let cur = el;
    let hops = 0;
    while (cur && hops < 64) {
      if (doc && (cur === doc.body || cur === doc.documentElement)) return true;
      cur = cur.parentNode || null;
      hops += 1;
    }
    return false;
  }

  function isElementLikelyVisible(el) {
    if (!el || typeof el !== 'object') return false;
    if (el.hidden === true) return false;
    if (typeof getComputedStyle === 'function') {
      try {
        const cs = getComputedStyle(el);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
      } catch {
        // 忽略样式读取异常
      }
    }
    if (typeof el.getBoundingClientRect === 'function') {
      try {
        const rect = el.getBoundingClientRect();
        if (rect && typeof rect.width === 'number' && typeof rect.height === 'number') {
          if (rect.width <= 0 && rect.height <= 0) return false;
        }
      } catch {
        // 忽略布局测量异常
      }
    }
    return true;
  }

  function computeRefToLcaDepth(refNode, cand) {
    if (!refNode || !cand) return Infinity;
    if (refNode === cand) return 0;
    const refDepths = new Map();
    let cur = refNode;
    let d = 0;
    while (cur && d < 128) {
      refDepths.set(cur, d);
      cur = cur.parentNode || null;
      d += 1;
    }
    cur = cand;
    let hops = 0;
    while (cur && hops < 128) {
      if (refDepths.has(cur)) return refDepths.get(cur);
      cur = cur.parentNode || null;
      hops += 1;
    }
    return Infinity;
  }

  function queryAllCandidates(doc, selector) {
    if (!doc) return [];
    if (typeof doc.querySelectorAll === 'function') {
      try {
        return Array.from(doc.querySelectorAll(selector));
      } catch {
        // 回退 querySelector
      }
    }
    if (typeof doc.querySelector === 'function') {
      const one = doc.querySelector(selector);
      return one ? [one] : [];
    }
    return [];
  }

  function hasSplitPanes(doc) {
    if (!doc) return false;
    if (queryAllCandidates(doc, '[data-testid="overview-panel-host"]').length > 1) return true;
    if (queryAllCandidates(doc, '[data-testid="overview-panel"]').length > 1) return true;
    for (const sel of TITLEBAR_ANCHORS) {
      if (queryAllCandidates(doc, sel).length > 1) return true;
    }
    return false;
  }

  function getActiveInteractionRef(doc) {
    if (isNodeConnected(lastActiveInteractionEl)) {
      return lastActiveInteractionEl;
    }
    if (doc && doc.activeElement && isNodeConnected(doc.activeElement)) {
      if (doc.activeElement !== doc.body && doc.activeElement !== doc.documentElement) {
        return doc.activeElement;
      }
    }
    return null;
  }

  const CONV_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

  function pickValidConvId(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    return CONV_ID_RE.test(trimmed) ? trimmed : '';
  }

  function extractConversationIdFromNodeFiber(el) {
    if (!el || typeof el !== 'object') return '';
    let fiber = null;
    try {
      const keys = Object.keys(el);
      for (let i = 0; i < keys.length; i++) {
        if (keys[i].startsWith('__reactFiber$')) {
          fiber = el[keys[i]];
          break;
        }
      }
    } catch {
      return '';
    }
    let hops = 0;
    while (fiber && hops < 48) {
      const props = fiber.memoizedProps;
      if (props && typeof props === 'object') {
        const direct = pickValidConvId(props.conversationId || props.trajectoryId || props.cascadeId);
        if (direct) return direct;
        const val = props.value;
        if (val && typeof val === 'object') {
          const fromCtx = pickValidConvId(val.conversationId || val.trajectoryId || val.cascadeId);
          if (fromCtx) return fromCtx;
        }
      }
      fiber = fiber.return;
      hops += 1;
    }
    return '';
  }

  function resolveCandidateConvId(cand) {
    if (!cand || typeof cand !== 'object') return '';
    const direct = extractConversationIdFromNodeFiber(cand);
    if (direct) return direct;
    if (typeof cand.querySelector === 'function') {
      const ov = cand.querySelector('[data-testid="overview-panel"]');
      const ovId = extractConversationIdFromNodeFiber(ov);
      if (ovId) return ovId;
      const inp = cand.querySelector('[aria-label="Message input"]');
      const inpId = extractConversationIdFromNodeFiber(inp);
      if (inpId) return inpId;
    }
    if (typeof cand.closest === 'function') {
      const host = cand.closest('[data-testid="overview-panel-host"]');
      if (host && host !== cand) {
        const hostId = extractConversationIdFromNodeFiber(host);
        if (hostId) return hostId;
      }
    }
    return '';
  }

  function pickBestSplitCandidate(candidates, refNode, preferredNode) {
    if (!Array.isArray(candidates) || candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    const visible = candidates.filter(isElementLikelyVisible);
    const pool = visible.length > 0 ? visible : candidates;
    if (pool.length === 1) return pool[0];

    let narrowedPool = pool;
    if (refNode) {
      let bestDepth = Infinity;
      let closest = [];
      for (const cand of pool) {
        const depth = computeRefToLcaDepth(refNode, cand);
        if (depth < bestDepth) {
          bestDepth = depth;
          closest = [cand];
        } else if (depth === bestDepth && Number.isFinite(depth)) {
          closest.push(cand);
        }
      }
      if (closest.length === 1) return closest[0];
      if (closest.length > 1) {
        narrowedPool = closest;
      }
    }
    if (preferredNode && narrowedPool.includes(preferredNode)) {
      return preferredNode;
    }
    const pathname = typeof location !== 'undefined' ? String(location.pathname || '') : '';
    const urlConvId = extractConversationId(pathname);
    if (urlConvId) {
      for (const cand of narrowedPool) {
        if (resolveCandidateConvId(cand) === urlConvId) {
          return cand;
        }
      }
    }
    return narrowedPool[0];
  }

  function unmountTabbar() {
    if (tabbarEl && typeof tabbarEl.remove === 'function') {
      tabbarEl.remove();
    }
    if (fallbackBarEl && typeof fallbackBarEl.remove === 'function') {
      fallbackBarEl.remove();
    }
    activeAnchorEl = null;
    activeOverviewHostEl = null;
    activeOverviewPanelEl = null;
    tabbarMode = 'none';
  }

  function ensureTabbarMounted() {
    const doc = getDoc();
    if (!doc || typeof doc.querySelector !== 'function') return;

    const refNode = getActiveInteractionRef(doc);
    let anchor = null;
    for (const sel of TITLEBAR_ANCHORS) {
      const candidates = queryAllCandidates(doc, sel).filter(
        (cand) => cand && cand.parentElement && !isDescendantOrSelf(overlayEl, cand)
      );
      if (candidates.length > 0) {
        anchor = pickBestSplitCandidate(candidates, refNode, activeAnchorEl);
        if (anchor) break;
      }
    }

    if (anchor && anchor.parentElement) {
      activeAnchorEl = anchor;
      if (fallbackBarEl && typeof fallbackBarEl.remove === 'function') {
        fallbackBarEl.remove();
      }
      if (!tabBarControls.primary) {
        tabBarControls.primary = buildTabbarDom(false);
        tabbarEl = tabBarControls.primary.bar;
      }
      if (tabbarEl.parentNode !== anchor.parentElement) {
        anchor.parentElement.insertBefore(tabbarEl, anchor);
      }
      tabbarMode = 'titlebar';
      renderTabbarState();
      return;
    }

    activeAnchorEl = null;
    if (tabbarEl && typeof tabbarEl.remove === 'function') {
      tabbarEl.remove();
    }

    const overviewCandidates = queryAllCandidates(doc, '[data-testid="overview-panel"]');
    const overviewPanel = pickBestSplitCandidate(
      overviewCandidates,
      refNode,
      fallbackBarEl && fallbackBarEl.parentNode
    );
    if (overviewPanel) {
      activeOverviewPanelEl = overviewPanel;
      if (!tabBarControls.fallback) {
        tabBarControls.fallback = buildTabbarDom(true);
        fallbackBarEl = tabBarControls.fallback.bar;
      }
      if (fallbackBarEl.parentNode !== overviewPanel) {
        overviewPanel.insertBefore(fallbackBarEl, overviewPanel.firstChild || null);
      }
      tabbarMode = 'overview-fallback';
      renderTabbarState();
      return;
    }

    if (fallbackBarEl && typeof fallbackBarEl.remove === 'function') {
      fallbackBarEl.remove();
    }
    tabbarMode = 'none';
  }

  function computeSidebarRightPx() {
    const doc = getDoc();
    if (typeof window === 'undefined' || !doc || typeof doc.querySelector !== 'function') return 260;
    const navEl = doc.querySelector('[data-testid="sidebar-navigation-items"]') || doc.querySelector('a[href="/customizations"]');
    if (!navEl) return 260;
    try {
      const winH = Number(window.innerHeight || 800);
      let cur = navEl;
      while (cur && cur !== doc.body && cur !== doc.documentElement) {
        if (typeof cur.getBoundingClientRect === 'function') {
          const rect = cur.getBoundingClientRect();
          if (rect.left <= 8 && rect.width >= 160 && rect.width <= 440 && rect.height >= winH * 0.5) {
            return Math.round(rect.right);
          }
        }
        cur = cur.parentElement;
      }
    } catch {
      // 忽略布局测量异常
    }
    return 260;
  }

  function computeTitlebarBottomPx() {
    const doc = getDoc();
    if (!doc || typeof doc.querySelector !== 'function') return 44;
    if (activeAnchorEl && isNodeConnected(activeAnchorEl) && typeof activeAnchorEl.getBoundingClientRect === 'function') {
      try {
        const rect = activeAnchorEl.getBoundingClientRect();
        if (rect.bottom >= 24 && rect.bottom <= 96) {
          return Math.round(rect.bottom + 4);
        }
      } catch {
        // 忽略测量异常
      }
    }
    for (const sel of TITLEBAR_ANCHORS) {
      const anchor = doc.querySelector(sel);
      if (anchor && typeof anchor.getBoundingClientRect === 'function') {
        try {
          const rect = anchor.getBoundingClientRect();
          if (rect.bottom >= 24 && rect.bottom <= 96) {
            return Math.round(rect.bottom + 4);
          }
        } catch {
          // 忽略测量异常
        }
      }
    }
    return 44;
  }

  function computeOverviewReserveRightPx(overviewEl, containerRect) {
    if (!overviewEl || typeof overviewEl.getBoundingClientRect !== 'function' || typeof window === 'undefined') {
      return 0;
    }
    try {
      const ovRect = overviewEl.getBoundingClientRect();
      if (!ovRect || ovRect.width <= 40 || ovRect.height <= 40) return 0;
      if (containerRect && containerRect.width > 0) {
        if (ovRect.left < containerRect.right && ovRect.left > containerRect.left + 120) {
          return Math.max(0, Math.round(containerRect.right - ovRect.left));
        }
        return 0;
      }
      const winW = Number(window.innerWidth || 0);
      if (winW > 0 && ovRect.right >= winW - 24 && ovRect.left > 260) {
        return Math.max(0, Math.round(winW - ovRect.left));
      }
    } catch {
      // 忽略测量异常
    }
    return 0;
  }

  function detachPlacementResizeObserver() {
    if (placementResizeObserver && typeof placementResizeObserver.disconnect === 'function') {
      try {
        placementResizeObserver.disconnect();
      } catch {
        // 忽略断开异常
      }
    }
    placementResizeObserver = null;
    observedPlacementNodes.clear();
  }

  function syncPlacementResizeObserver(targetParent) {
    if (typeof ResizeObserver !== 'function' || disposed || activeTab === 'chat') {
      detachPlacementResizeObserver();
      return;
    }
    const doc = getDoc();
    const fallbackOverview = (!hasSplitPanes(doc) && doc && doc.querySelector)
      ? doc.querySelector('[data-testid="overview-panel"]')
      : null;
    const candidates = Array.from(new Set([
      targetParent,
      activeOverviewPanelEl && isNodeConnected(activeOverviewPanelEl)
        ? activeOverviewPanelEl
        : fallbackOverview,
      doc && doc.querySelector ? doc.querySelector('[data-testid="sidebar-navigation-items"]') : null
    ].filter(Boolean)));
    const same = candidates.length === observedPlacementNodes.size &&
      candidates.every((n) => observedPlacementNodes.has(n));
    if (same && placementResizeObserver) return;
    detachPlacementResizeObserver();
    if (candidates.length === 0) return;
    placementResizeObserver = new ResizeObserver(() => {
      if (!disposed && activeTab !== 'chat' && overlayEl) updateOverlayPlacement();
    });
    for (const node of candidates) {
      try {
        placementResizeObserver.observe(node);
        observedPlacementNodes.add(node);
      } catch {
        // Fail-Open：忽略观察器异常
      }
    }
  }

  function isOverviewBelongingToOtherHost(ov, focusedHost, hostCandidates) {
    if (!ov || !focusedHost || !Array.isArray(hostCandidates) || hostCandidates.length <= 1) {
      return false;
    }
    if (isDescendantOrSelf(focusedHost, ov)) return false;
    const focusedDepth = computeRefToLcaDepth(ov, focusedHost);
    for (const h of hostCandidates) {
      if (!h || h === focusedHost) continue;
      if (isDescendantOrSelf(h, ov)) return true;
      if (computeRefToLcaDepth(ov, h) < focusedDepth) return true;
    }
    return false;
  }

  function resolveOverlayTarget() {
    const doc = getDoc();
    if (!doc || typeof doc.querySelector !== 'function') {
      return { parent: null, mode: 'none', fixedBounds: null, rightReservePx: 0 };
    }
    const paneRef = (activeAnchorEl && isNodeConnected(activeAnchorEl))
      ? activeAnchorEl
      : ((tabbarEl && isNodeConnected(tabbarEl)) ? tabbarEl : getActiveInteractionRef(doc));
    const hostCandidates = queryAllCandidates(doc, '[data-testid="overview-panel-host"]');
    const overviewCandidates = queryAllCandidates(doc, '[data-testid="overview-panel"]');
    const hostEl = pickBestSplitCandidate(
      hostCandidates,
      paneRef,
      activeOverviewHostEl
    );
    activeOverviewHostEl = hostEl || null;
    const hostOverview = hostEl && typeof hostEl.querySelector === 'function'
      ? hostEl.querySelector('[data-testid="overview-panel"]')
      : null;
    const eligibleOverviews = hostEl
      ? overviewCandidates.filter((ov) => !isOverviewBelongingToOtherHost(ov, hostEl, hostCandidates))
      : overviewCandidates;
    const overviewEl = hostOverview || pickBestSplitCandidate(
      eligibleOverviews,
      paneRef,
      activeOverviewPanelEl
    );
    activeOverviewPanelEl = overviewEl || null;

    if (hostEl) {
      let target = hostEl;
      let rightReservePx = 0;

      if (!overviewEl || isDescendantOrSelf(hostEl, overviewEl)) {
        const directChildren = hostEl.children && typeof hostEl.children.length === 'number'
          ? Array.from(hostEl.children)
          : [];
        const nonOverview = directChildren.filter((c) => (
          c &&
          c.nodeType === 1 &&
          (!overviewEl || (c !== overviewEl && !isDescendantOrSelf(c, overviewEl))) &&
          !c.hasAttribute?.(ROOT_ATTR)
        ));
        if (nonOverview.length === 1) {
          target = nonOverview[0];
        } else if (overviewEl && typeof hostEl.getBoundingClientRect === 'function') {
          rightReservePx = computeOverviewReserveRightPx(overviewEl, hostEl.getBoundingClientRect());
        }
      } else if (overviewEl && typeof hostEl.getBoundingClientRect === 'function') {
        const hostRect = hostEl.getBoundingClientRect();
        if (hostRect && hostRect.width > 0) {
          rightReservePx = computeOverviewReserveRightPx(overviewEl, hostRect);
        }
      }

      // 若目标容器是真实浏览器中的 static 定位元素，改为 fixed 贴合其客户区，绝不篡改 React 节点 style
      let fixedBounds = null;
      if (typeof getComputedStyle === 'function' && typeof target.getBoundingClientRect === 'function') {
        try {
          const pos = getComputedStyle(target).position;
          const rect = target.getBoundingClientRect();
          if (pos === 'static' && rect && rect.width > 50 && rect.height > 50) {
            fixedBounds = {
              top: Math.max(0, Math.round(rect.top)),
              left: Math.max(0, Math.round(rect.left)),
              right: Math.max(0, Math.round((window.innerWidth || rect.right) - rect.right + rightReservePx)),
              bottom: Math.max(0, Math.round((window.innerHeight || rect.bottom) - rect.bottom))
            };
          }
        } catch {
          fixedBounds = null;
        }
      }

      return { parent: target, mode: 'host', fixedBounds, rightReservePx };
    }

    const fallbackParent = doc.body || doc.documentElement;
    if (!fallbackParent) {
      return { parent: null, mode: 'none', fixedBounds: null, rightReservePx: 0 };
    }
    const leftPx = computeSidebarRightPx();
    const topPx = computeTitlebarBottomPx();
    const rightPx = computeOverviewReserveRightPx(overviewEl, null);
    return {
      parent: fallbackParent,
      mode: 'fixed-fallback',
      fixedBounds: { top: topPx, left: leftPx, right: rightPx, bottom: 0 },
      rightReservePx: 0
    };
  }

  function onOverlayDragStart() {
    internalDragActive = true;
  }

  function onOverlayDragEnd() {
    internalDragActive = false;
  }

  function ensureOverlayShell() {
    const doc = getDoc();
    if (!doc) return;
    if (!overlayEl) {
      overlayEl = doc.createElement('div');
      overlayEl.setAttribute(ROOT_ATTR, OVERLAY_ROOT_VALUE);
      overlayEl.setAttribute('data-testid', 'tiangong-session-tabs-overlay');
      overlayEl.className = 'tg-ctx-overlay-host';
      overlayEl.style.display = 'none';
      if (typeof overlayEl.addEventListener === 'function') {
        overlayEl.addEventListener('dragstart', onOverlayDragStart);
        overlayEl.addEventListener('dragend', onOverlayDragEnd);
        overlayEl.addEventListener('drop', onOverlayDragEnd);
      }

      shadowRoot = typeof overlayEl.attachShadow === 'function'
        ? overlayEl.attachShadow({ mode: 'open' })
        : overlayEl;

      const shadowStyle = doc.createElement('style');
      shadowStyle.textContent = SESSION_VIEWS_CSS || FALLBACK_SHADOW_CSS;
      shadowRoot.appendChild(shadowStyle);

      const shell = makeEl('div', 'tg-views-shell');
      const main = makeEl('div', 'tg-views-main');
      contextPaneEl = makeEl('div', 'tg-views-pane');
      contextPaneEl.setAttribute('data-tg-pane', 'context');
      fleetPaneEl = makeEl('div', 'tg-views-pane');
      fleetPaneEl.setAttribute('data-tg-pane', 'fleet');
      setElementVisible(contextPaneEl, false);
      setElementVisible(fleetPaneEl, false);
      main.appendChild(contextPaneEl);
      main.appendChild(fleetPaneEl);

      drawerBackdropEl = makeEl('div', 'tg-drawer-backdrop');
      setElementVisible(drawerBackdropEl, false);
      drawerBackdropEl.addEventListener('click', () => {
        closePreviewDrawer();
      });

      drawerEl = makeEl('aside', 'tg-drawer');
      drawerEl.setAttribute('aria-label', '详情预览抽屉');
      setElementVisible(drawerEl, false);

      shell.appendChild(main);
      shell.appendChild(drawerBackdropEl);
      shell.appendChild(drawerEl);
      shadowRoot.appendChild(shell);
    }
    syncOverlayTheme();
  }

  function updateOverlayPlacement() {
    if (!overlayEl) return;
    const placement = resolveOverlayTarget();
    if (!placement.parent) {
      overlayMode = 'none';
      detachPlacementResizeObserver();
      return;
    }
    overlayMode = placement.mode;
    if (overlayEl.parentNode !== placement.parent) {
      placement.parent.appendChild(overlayEl);
    }
    if (placement.fixedBounds) {
      overlayEl.className = 'tg-ctx-overlay-host tg-ctx-overlay-fixed';
      overlayEl.style.top = placement.fixedBounds.top + 'px';
      overlayEl.style.left = placement.fixedBounds.left + 'px';
      overlayEl.style.right = placement.fixedBounds.right + 'px';
      overlayEl.style.bottom = placement.fixedBounds.bottom + 'px';
    } else {
      overlayEl.className = 'tg-ctx-overlay-host';
      overlayEl.style.top = '0';
      overlayEl.style.left = '0';
      overlayEl.style.bottom = '0';
      overlayEl.style.right = placement.rightReservePx > 0 ? placement.rightReservePx + 'px' : '0';
    }
    if (activeTab !== 'chat') {
      syncPlacementResizeObserver(placement.parent);
    }
  }

  function handleBadgeUpdate(patch) {
    if (!patch || typeof patch !== 'object') return;
    if (patch.conversationId && currentConversationId && patch.conversationId !== currentConversationId) {
      return;
    }
    if (patch.ctxFillPct !== undefined) badgeState.ctxFillPct = patch.ctxFillPct;
    if (patch.cacheHitRatePct !== undefined) badgeState.cacheHitRatePct = patch.cacheHitRatePct;
    if (patch.hasUnexpectedDrop !== undefined) badgeState.hasUnexpectedDrop = Boolean(patch.hasUnexpectedDrop);
    if (typeof patch.fleetMemberCount === 'number' && Number.isFinite(patch.fleetMemberCount)) {
      badgeState.rpcFleetMemberCount = Math.max(0, Math.round(patch.fleetMemberCount));
    }
    if (typeof patch.fleetRunningCount === 'number' && Number.isFinite(patch.fleetRunningCount)) {
      badgeState.rpcFleetRunningCount = Math.max(0, Math.round(patch.fleetRunningCount));
    }
    renderTabbarState();
  }

  function navigateToConversation(targetId) {
    const cleanId = String(targetId || '').trim();
    if (!cleanId) return;
    const nextPath = '/c/' + encodeURIComponent(cleanId);
    const router = findHostRouter();
    if (router && typeof router.navigate === 'function') {
      const navPromise = Promise.resolve(router.navigate({ to: nextPath }));
      syncSessionTabs();
      void navPromise
        .then(() => syncSessionTabs())
        .catch(() => {
          if (typeof location !== 'undefined') {
            location.pathname = nextPath;
            syncSessionTabs();
          }
        });
      return;
    }
    if (typeof location !== 'undefined') {
      location.pathname = nextPath;
      syncSessionTabs();
    }
  }

  function mountOrUpdateActiveView() {
    if (!overlayEl || !currentConversationId) return;

    if (activeTab === 'context') {
      setElementVisible(contextPaneEl, true);
      setElementVisible(fleetPaneEl, false);
      const selfLive = currentConversationId ? (liveMap.get(currentConversationId) || null) : null;
      if (!contextHandle) {
        contextMountedConvId = currentConversationId;
        contextMountedWsRoot = currentWorkspaceRoot;
        contextPendingRefresh = false;
        contextHandle = mountSessionContextView(contextPaneEl, {
          callHost: (method, params, timeoutMs) => native.callHost(method, params, timeoutMs),
          conversationId: currentConversationId,
          workspaceRoot: currentWorkspaceRoot || undefined,
          initialGranularity: settingsState.defaultTimelineGranularity,
          initialMode: settingsState.defaultTimelineMode,
          onOpenPreview: (req) => openPreviewDrawer(req),
          onSwitchTab: (tab) => setActiveTab(tab),
          onBadgeUpdate: handleBadgeUpdate
        });
        if (selfLive && typeof contextHandle.notifyLiveUpdate === 'function') {
          try {
            contextHandle.notifyLiveUpdate(selfLive);
          } catch {
            // Fail-Open：忽略视图实时更新异常
          }
        }
      } else if (contextMountedConvId !== currentConversationId) {
        contextMountedConvId = currentConversationId;
        contextMountedWsRoot = currentWorkspaceRoot;
        contextPendingRefresh = false;
        contextHandle.setConversation(currentConversationId, currentWorkspaceRoot || undefined);
        if (selfLive && typeof contextHandle.notifyLiveUpdate === 'function') {
          try {
            contextHandle.notifyLiveUpdate(selfLive);
          } catch {
            // Fail-Open：忽略视图实时更新异常
          }
        }
      } else {
        if (contextMountedWsRoot !== currentWorkspaceRoot) {
          contextMountedWsRoot = currentWorkspaceRoot;
          contextHandle.setConversation(currentConversationId, currentWorkspaceRoot || undefined);
        }
        if (contextPendingRefresh) {
          contextPendingRefresh = false;
          if (typeof contextHandle.refresh === 'function') {
            void contextHandle.refresh({ forceRefresh: false });
          }
          if (selfLive && typeof contextHandle.notifyLiveUpdate === 'function') {
            try {
              contextHandle.notifyLiveUpdate(selfLive);
            } catch {
              // Fail-Open：忽略视图实时更新异常
            }
          }
        }
      }
      return;
    }

    if (activeTab === 'fleet') {
      setElementVisible(contextPaneEl, false);
      setElementVisible(fleetPaneEl, true);
      if (!fleetHandle) {
        fleetMountedConvId = currentConversationId;
        fleetPendingRefresh = false;
        fleetHandle = mountSessionFleetView(fleetPaneEl, {
          callHost: (method, params, timeoutMs) => native.callHost(method, params, timeoutMs),
          conversationId: currentConversationId,
          onOpenPreview: (req) => openPreviewDrawer(req),
          onNavigateConversation: navigateToConversation,
          onBadgeUpdate: handleBadgeUpdate
        });
        if (liveMap.size > 0 && typeof fleetHandle.notifyLiveUpdate === 'function') {
          try {
            fleetHandle.notifyLiveUpdate(new Map(liveMap));
          } catch {
            // Fail-Open：忽略视图实时更新异常
          }
        }
      } else if (fleetMountedConvId !== currentConversationId) {
        fleetMountedConvId = currentConversationId;
        fleetPendingRefresh = false;
        fleetHandle.setConversation(currentConversationId);
        if (liveMap.size > 0 && typeof fleetHandle.notifyLiveUpdate === 'function') {
          try {
            fleetHandle.notifyLiveUpdate(new Map(liveMap));
          } catch {
            // Fail-Open：忽略视图实时更新异常
          }
        }
      } else if (fleetPendingRefresh) {
        fleetPendingRefresh = false;
        if (typeof fleetHandle.notifyLiveUpdate === 'function') {
          try {
            fleetHandle.notifyLiveUpdate(new Map(liveMap));
          } catch {
            // Fail-Open：忽略视图实时更新异常
          }
        }
        if (typeof fleetHandle.refresh === 'function') {
          void fleetHandle.refresh({ forceRefresh: false });
        }
      }
    }
  }

  function unmountActiveSubviews() {
    contextPendingRefresh = false;
    fleetPendingRefresh = false;
    if (contextHandle) {
      const h = contextHandle;
      contextHandle = null;
      contextMountedConvId = '';
      contextMountedWsRoot = '';
      try {
        h.unmount();
      } catch {
        // 忽略卸载异常
      }
    }
    if (fleetHandle) {
      const h = fleetHandle;
      fleetHandle = null;
      fleetMountedConvId = '';
      try {
        h.unmount();
      } catch {
        // 忽略卸载异常
      }
    }
  }

  function unmountOverlay() {
    detachPlacementResizeObserver();
    closePreviewDrawer();
    unmountActiveSubviews();
    if (overlayEl && typeof overlayEl.removeEventListener === 'function') {
      overlayEl.removeEventListener('dragstart', onOverlayDragStart);
      overlayEl.removeEventListener('dragend', onOverlayDragEnd);
      overlayEl.removeEventListener('drop', onOverlayDragEnd);
    }
    internalDragActive = false;
    if (overlayEl && typeof overlayEl.remove === 'function') {
      overlayEl.remove();
    }
    overlayEl = null;
    shadowRoot = null;
    contextPaneEl = null;
    fleetPaneEl = null;
    drawerBackdropEl = null;
    drawerEl = null;
    overlayMode = 'none';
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
    const doc = getDoc();
    if (!doc || !doc.body) return false;
    try {
      const ta = doc.createElement('textarea');
      ta.value = value;
      ta.setAttribute('readonly', 'readonly');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      doc.body.appendChild(ta);
      if (typeof ta.select === 'function') ta.select();
      const ok = typeof doc.execCommand === 'function' ? doc.execCommand('copy') : false;
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function appendInlineMarkdown(parent, text) {
    const doc = getDoc();
    const src = String(text || '');
    const tokenRegex = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\((https?:\/\/[^)\s]+)\))/g;
    let last = 0;
    let m;
    while ((m = tokenRegex.exec(src)) !== null) {
      if (m.index > last) {
        parent.appendChild(doc.createTextNode(src.slice(last, m.index)));
      }
      const token = m[0];
      if (token.startsWith('`') && token.endsWith('`')) {
        parent.appendChild(makeEl('code', '', token.slice(1, -1)));
      } else if (token.startsWith('**') && token.endsWith('**')) {
        parent.appendChild(makeEl('strong', '', token.slice(2, -2)));
      } else if (m[2]) {
        const labelMatch = token.match(/^\[([^\]]+)\]/);
        const a = makeEl('a', '', labelMatch ? labelMatch[1] : m[2]);
        a.setAttribute('href', m[2]);
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
        parent.appendChild(a);
      }
      last = tokenRegex.lastIndex;
    }
    if (last < src.length) {
      parent.appendChild(doc.createTextNode(src.slice(last)));
    }
  }

  function renderSafeMarkdown(container, rawText) {
    const doc = getDoc();
    const lines = String(rawText || '').split(/\r?\n/);
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        i += 1;
        continue;
      }

      if (line.trimStart().startsWith('```')) {
        const pre = doc.createElement('pre');
        const code = doc.createElement('code');
        const buf = [];
        i += 1;
        while (i < lines.length && !lines[i].trimStart().startsWith('```')) {
          buf.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;
        code.textContent = buf.join('\n');
        pre.appendChild(code);
        container.appendChild(pre);
        continue;
      }

      const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
      if (headingMatch) {
        const level = Math.min(6, headingMatch[1].length);
        const h = doc.createElement('h' + level);
        appendInlineMarkdown(h, headingMatch[2]);
        container.appendChild(h);
        i += 1;
        continue;
      }

      if (/^\s*(?:-{3,}|\*{3,})\s*$/.test(line)) {
        container.appendChild(doc.createElement('hr'));
        i += 1;
        continue;
      }

      if (line.trimStart().startsWith('>')) {
        const bq = doc.createElement('blockquote');
        const quoteLines = [];
        while (i < lines.length && lines[i].trimStart().startsWith('>')) {
          quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
          i += 1;
        }
        appendInlineMarkdown(bq, quoteLines.join('\n'));
        container.appendChild(bq);
        continue;
      }

      if (/^\s*[-*]\s+/.test(line)) {
        const ul = doc.createElement('ul');
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
          const li = doc.createElement('li');
          appendInlineMarkdown(li, lines[i].replace(/^\s*[-*]\s+/, ''));
          ul.appendChild(li);
          i += 1;
        }
        container.appendChild(ul);
        continue;
      }

      if (/^\s*\d+\.\s+/.test(line)) {
        const ol = doc.createElement('ol');
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          const li = doc.createElement('li');
          appendInlineMarkdown(li, lines[i].replace(/^\s*\d+\.\s+/, ''));
          ol.appendChild(li);
          i += 1;
        }
        container.appendChild(ol);
        continue;
      }

      const paraLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !lines[i].trimStart().startsWith('```') &&
        !/^(#{1,6})\s+/.test(lines[i]) &&
        !lines[i].trimStart().startsWith('>') &&
        !/^\s*[-*]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i])
      ) {
        paraLines.push(lines[i]);
        i += 1;
      }
      const p = doc.createElement('p');
      appendInlineMarkdown(p, paraLines.join(' '));
      container.appendChild(p);
    }
  }

  function buildDrawerHeader(titleText, subtitleText, extraButtons) {
    const head = makeEl('div', 'tg-drawer-head');
    const titleGroup = makeEl('div', 'tg-drawer-title-wrap');
    titleGroup.appendChild(makeEl('div', 'tg-drawer-title', titleText || '详情预览'));
    if (subtitleText) {
      titleGroup.appendChild(makeEl('div', 'tg-drawer-subtitle', subtitleText));
    }

    const actions = makeEl('div', 'tg-drawer-actions');
    if (Array.isArray(extraButtons)) {
      for (const btn of extraButtons) {
        if (btn) actions.appendChild(btn);
      }
    }
    const closeBtn = makeEl('button', 'tg-drawer-close');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '关闭预览');
    closeBtn.setAttribute('data-tg-drawer-action', 'close');
    const closeIcon = makeSvgIcon('close', 14);
    if (closeIcon) closeBtn.appendChild(closeIcon);
    closeBtn.addEventListener('click', () => {
      closePreviewDrawer();
    });
    actions.appendChild(closeBtn);

    head.appendChild(titleGroup);
    head.appendChild(actions);
    return head;
  }

  function mapPreviewErrorText(code, fallback) {
    if (code === 'OUT_OF_BOUNDS') {
      return '路径越界：仅允许预览当前工作区或本会话附件目录内的文件。';
    }
    if (code === 'TOO_LARGE') {
      return '文件体积超过预览安全上限（文本 512KB / 图片 4MB），请在编辑器中直接查看。';
    }
    if (code === 'NOT_FOUND') {
      return '未找到目标文件，可能已被移动或删除。';
    }
    if (code === 'BINARY_UNSUPPORTED') {
      return '暂不支持二进制文件文本预览。';
    }
    if (code === 'INVALID_PATH') {
      return '文件路径格式无效。';
    }
    return fallback || '预览加载失败';
  }

  function renderCodePreviewLines(bodyEl, contentText) {
    const doc = getDoc();
    const codeBox = makeEl('div', 'tg-drawer-code');
    const table = makeEl('table', 'tg-drawer-code-table');
    const tbody = doc.createElement('tbody');
    const allLines = String(contentText || '').split(/\r?\n/);
    const truncatedByUi = allLines.length > MAX_CODE_PREVIEW_LINES;
    const shownLines = truncatedByUi ? allLines.slice(0, MAX_CODE_PREVIEW_LINES) : allLines;

    for (let idx = 0; idx < shownLines.length; idx++) {
      const row = makeEl('tr', 'tg-drawer-line');
      row.appendChild(makeEl('td', 'tg-drawer-lineno', String(idx + 1)));
      row.appendChild(makeEl('td', 'tg-drawer-code-text', shownLines[idx] || ' '));
      tbody.appendChild(row);
    }
    table.appendChild(tbody);
    codeBox.appendChild(table);
    bodyEl.appendChild(codeBox);

    if (truncatedByUi) {
      bodyEl.appendChild(
        makeEl('div', 'tg-drawer-notice', '已仅展示前 ' + MAX_CODE_PREVIEW_LINES + ' 行以保持界面流畅。')
      );
    }
  }

  function renderFilePreviewSuccess(req, res) {
    if (!drawerEl) return;
    clearChildren(drawerEl);

    const copyBtn = makeEl('button', 'tg-drawer-btn');
    copyBtn.type = 'button';
    copyBtn.setAttribute('data-tg-drawer-action', 'copy-path');
    const copyIcon = makeSvgIcon('copy', 12);
    if (copyIcon) copyBtn.appendChild(copyIcon);
    const copyTextEl = makeEl('span', '', '复制路径');
    copyBtn.appendChild(copyTextEl);
    copyBtn.addEventListener('click', () => {
      const targetPath = res.path || req.filePath || '';
      void copyPlainText(targetPath).then((ok) => {
        if (!drawerOpen || !copyTextEl) return;
        copyTextEl.textContent = ok ? '已复制' : '复制失败';
        if (copyFeedbackTimer) clearTimeout(copyFeedbackTimer);
        copyFeedbackTimer = setTimeout(() => {
          copyFeedbackTimer = null;
          if (copyTextEl) copyTextEl.textContent = '复制路径';
        }, 1500);
      });
    });

    const head = buildDrawerHeader(
      res.name || req.title || '文件预览',
      res.displayPath || req.filePath || '',
      [copyBtn]
    );
    drawerEl.appendChild(head);

    const meta = makeEl('div', 'tg-drawer-meta');
    if (res.language || res.kind) {
      meta.appendChild(makeEl('span', 'tg-drawer-badge', String(res.language || res.kind)));
    }
    meta.appendChild(makeEl('span', 'tg-drawer-badge', formatBytes(res.bytes)));
    if (typeof res.lineCount === 'number' && res.lineCount > 0) {
      meta.appendChild(makeEl('span', 'tg-drawer-badge', res.lineCount + ' 行'));
    }
    if (res.displayPath || res.path) {
      meta.appendChild(makeEl('span', 'tg-drawer-path', res.displayPath || res.path));
    }
    drawerEl.appendChild(meta);

    const body = makeEl('div', 'tg-drawer-body');
    if (res.truncated) {
      body.appendChild(makeEl('div', 'tg-drawer-notice', '文件内容较长，已按预览上限截断展示。'));
    }

    if (res.kind === 'image') {
      if (typeof res.dataUrl !== 'string' || !res.dataUrl.startsWith('data:image/')) {
        body.appendChild(makeEl('div', 'tg-drawer-error', '图片数据无效或已损坏，无法预览。'));
      } else {
        const wrap = makeEl('div', 'tg-drawer-image-wrap');
        const img = makeEl('img', 'tg-drawer-image');
        img.setAttribute('alt', res.name || req.title || '图片预览');
        img.setAttribute('src', res.dataUrl);
        const info = makeEl(
          'div',
          'tg-drawer-image-info',
          (res.mimeType || 'image') + ' · ' + formatBytes(res.bytes)
        );
        img.addEventListener('load', () => {
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            info.textContent =
              img.naturalWidth + ' x ' + img.naturalHeight + ' px · ' +
              (res.mimeType || 'image') + ' · ' + formatBytes(res.bytes);
          }
        });
        img.addEventListener('error', () => {
          if (!drawerOpen) return;
          clearChildren(wrap);
          wrap.appendChild(makeEl('div', 'tg-drawer-error', '图片解码失败，请在编辑器中直接查看。'));
        });
        wrap.appendChild(img);
        wrap.appendChild(info);
        body.appendChild(wrap);
      }
    } else if (res.kind === 'markdown') {
      const mdBox = makeEl('div', 'tg-drawer-markdown');
      renderSafeMarkdown(mdBox, res.content || '');
      body.appendChild(mdBox);
    } else {
      renderCodePreviewLines(body, res.content || '');
    }

    drawerEl.appendChild(body);
  }

  function renderAgentPreviewSuccess(req, targetId, res) {
    if (!drawerEl) return;
    clearChildren(drawerEl);

    const jumpBtn = makeEl('button', 'tg-drawer-btn is-primary');
    jumpBtn.type = 'button';
    jumpBtn.setAttribute('data-tg-drawer-action', 'jump-conversation');
    const jumpIcon = makeSvgIcon('jump', 12);
    if (jumpIcon) jumpBtn.appendChild(jumpIcon);
    jumpBtn.appendChild(makeEl('span', '', '跳转到该会话'));
    jumpBtn.addEventListener('click', () => {
      closePreviewDrawer();
      navigateToConversation(targetId);
    });

    const meta = res && res.meta ? res.meta : null;
    const title = (meta && (meta.agentName || meta.title)) || req.title || targetId;
    drawerEl.appendChild(buildDrawerHeader(title, targetId, [jumpBtn]));

    const body = makeEl('div', 'tg-drawer-body');
    if (!res || !res.found) {
      body.appendChild(makeEl('div', 'tg-drawer-empty', '未找到该子会话的明细记录，可能尚未落盘或已清理。'));
      drawerEl.appendChild(body);
      return;
    }

    const card = makeEl('div', 'tg-drawer-agent-card');
    const comp = res.composition || {};
    const stats = res.stats || {};

    const statusBar = makeEl('div', 'tg-drawer-agent-status');
    statusBar.appendChild(makeEl('span', 'tg-drawer-badge', meta && meta.isRunning ? '运行中' : '已空闲'));
    if (meta && (meta.modelLabel || meta.model)) {
      statusBar.appendChild(makeEl('span', 'tg-drawer-badge', meta.modelLabel || meta.model));
    }
    if (typeof comp.fillPct === 'number' && Number.isFinite(comp.fillPct)) {
      statusBar.appendChild(makeEl('span', 'tg-drawer-badge', '水位 ' + comp.fillPct.toFixed(1) + '%'));
    }
    card.appendChild(statusBar);

    const statGrid = makeEl('div', 'tg-drawer-agent-stats');
    const pairs = [
      ['上下文体积', Number(comp.authoritativeUsedTokens || 0).toLocaleString('en-US')],
      ['轮次 / 步骤', String(stats.turnsCount || 0) + ' / ' + String(stats.stepsCount || 0)],
      ['缓存命中率', typeof stats.cacheHitRatePct === 'number' && Number.isFinite(stats.cacheHitRatePct) ? stats.cacheHitRatePct.toFixed(1) + '%' : '-'],
      ['估算费用', typeof stats.estimatedCostUsd === 'number' && Number.isFinite(stats.estimatedCostUsd) ? '$' + stats.estimatedCostUsd.toFixed(4) : '-']
    ];
    for (const [k, v] of pairs) {
      const item = makeEl('div', 'tg-drawer-agent-stat');
      item.appendChild(makeEl('div', 'tg-drawer-subtitle', k));
      item.appendChild(makeEl('div', '', v));
      statGrid.appendChild(item);
    }
    card.appendChild(statGrid);

    const recentSteps = Array.isArray(res.steps) ? res.steps.slice(-8) : [];
    if (recentSteps.length > 0) {
      const stepsBox = makeEl('div', 'tg-drawer-agent-steps');
      stepsBox.appendChild(makeEl('div', 'tg-drawer-subtitle', '最近步骤摘要'));
      for (const step of recentSteps) {
        const line = '#' + step.stepIndex + ' [' + (step.role || step.category) + '] ' +
          (step.title || step.preview || step.stepType);
        stepsBox.appendChild(makeEl('div', 'tg-drawer-agent-step-row', line));
      }
      card.appendChild(stepsBox);
    }

    const recentEvents = Array.isArray(res.events) ? res.events.slice(-5) : [];
    if (recentEvents.length > 0) {
      const eventsBox = makeEl('div', 'tg-drawer-agent-events');
      eventsBox.appendChild(makeEl('div', 'tg-drawer-subtitle', '近期上下文事件'));
      for (const evt of recentEvents) {
        eventsBox.appendChild(makeEl('div', 'tg-drawer-agent-step-row', (evt.label || evt.type) + '：' + (evt.summary || '')));
      }
      card.appendChild(eventsBox);
    }

    body.appendChild(card);
    drawerEl.appendChild(body);
  }

  function showDrawerLoading(titleText, subtitleText) {
    if (!drawerEl) return;
    clearChildren(drawerEl);
    drawerEl.appendChild(buildDrawerHeader(titleText, subtitleText, []));
    const body = makeEl('div', 'tg-drawer-body');
    body.appendChild(makeEl('div', 'tg-drawer-loading', '正在加载详情...'));
    drawerEl.appendChild(body);
  }

  function showDrawerError(titleText, subtitleText, errorMsg, extraButtons) {
    if (!drawerEl) return;
    clearChildren(drawerEl);
    drawerEl.appendChild(buildDrawerHeader(titleText, subtitleText, extraButtons || []));
    const body = makeEl('div', 'tg-drawer-body');
    body.appendChild(makeEl('div', 'tg-drawer-error', errorMsg));
    drawerEl.appendChild(body);
  }

  function openPreviewDrawer(req) {
    if (disposed || !req || typeof req !== 'object') return;
    if (copyFeedbackTimer) {
      clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = null;
    }
    if (activeTab === 'chat') {
      setActiveTab('context');
    } else {
      ensureOverlayShell();
      updateOverlayPlacement();
      if (overlayEl) overlayEl.style.display = 'flex';
    }
    if (!drawerEl || !drawerBackdropEl) return;

    drawerOpen = true;
    const seq = ++drawerReqSeq;
    drawerEl.className = 'tg-drawer is-open';
    drawerBackdropEl.className = 'tg-drawer-backdrop is-open';
    setElementVisible(drawerEl, true);
    setElementVisible(drawerBackdropEl, true);

    if (req.kind === 'file') {
      const convId = String(req.conversationId || currentConversationId || '').trim();
      const filePath = String(req.filePath || '').trim();
      showDrawerLoading(req.title || '文件预览', filePath);
      if (!convId || !filePath) {
        showDrawerError(req.title || '文件预览', filePath, '缺少会话 ID 或文件路径。');
        return;
      }
      void native.callHost('insights.previewFile', {
        conversationId: convId,
        filePath,
        workspaceRoot: req.workspaceRoot || currentWorkspaceRoot || undefined
      }).then((res) => {
        if (disposed || !drawerOpen || seq !== drawerReqSeq) return;
        if (!res || !res.ok) {
          showDrawerError(
            req.title || '文件预览',
            filePath,
            mapPreviewErrorText(res && res.code, res && res.error)
          );
          return;
        }
        renderFilePreviewSuccess(req, res);
      }).catch((err) => {
        if (disposed || !drawerOpen || seq !== drawerReqSeq) return;
        showDrawerError(req.title || '文件预览', filePath, String((err && err.message) || '文件预览失败'));
      });
      return;
    }

    if (req.kind === 'agent') {
      const targetId = String(req.targetConversationId || '').trim();
      showDrawerLoading(req.title || '子会话预览', targetId);
      if (!targetId) {
        showDrawerError(req.title || '子会话预览', '', '缺少目标子会话 ID。');
        return;
      }
      void native.callHost('insights.session', {
        conversationId: targetId,
        granularity: 'turn'
      }).then((res) => {
        if (disposed || !drawerOpen || seq !== drawerReqSeq) return;
        renderAgentPreviewSuccess(req, targetId, res);
      }).catch((err) => {
        if (disposed || !drawerOpen || seq !== drawerReqSeq) return;
        const jumpBtn = makeEl('button', 'tg-drawer-btn is-primary', '跳转到该会话');
        jumpBtn.type = 'button';
        jumpBtn.setAttribute('data-tg-drawer-action', 'jump-conversation');
        jumpBtn.addEventListener('click', () => {
          closePreviewDrawer();
          navigateToConversation(targetId);
        });
        showDrawerError(req.title || '子会话预览', targetId, String((err && err.message) || '加载子会话失败'), [jumpBtn]);
      });
    }
  }

  function closePreviewDrawer() {
    drawerReqSeq += 1;
    drawerOpen = false;
    if (copyFeedbackTimer) {
      clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = null;
    }
    if (drawerEl) {
      drawerEl.className = 'tg-drawer';
      setElementVisible(drawerEl, false);
      clearChildren(drawerEl);
    }
    if (drawerBackdropEl) {
      drawerBackdropEl.className = 'tg-drawer-backdrop';
      setElementVisible(drawerBackdropEl, false);
    }
  }

  function setActiveTab(tabId) {
    if (disposed) return;
    const nextTab = tabId === 'context' || tabId === 'fleet' ? tabId : 'chat';
    if (nextTab === 'fleet' && settingsState.fleetTabVisibility === 'hidden') {
      return;
    }
    if (!currentConversationId && nextTab !== 'chat') {
      return;
    }

    activeTab = nextTab;
    renderTabbarState();

    if (activeTab === 'chat') {
      internalDragActive = false;
      detachPlacementResizeObserver();
      if (overlayEl) {
        overlayEl.style.display = 'none';
      }
      return;
    }

    ensureOverlayShell();
    updateOverlayPlacement();
    overlayEl.style.display = 'flex';
    mountOrUpdateActiveView();
  }

  function resetBadgeForConversation(convId) {
    badgeState = {
      conversationId: convId,
      ctxFillPct: null,
      cacheHitRatePct: null,
      hasUnexpectedDrop: false,
      rpcFleetMemberCount: 0,
      rpcFleetRunningCount: 0,
      liveFamilyCount: 0,
      liveRunningCount: 0
    };
    lastFamilySignature = '';
    contextPendingRefresh = false;
    fleetPendingRefresh = false;
  }

  function isRefScopedToCandidate(candidates, selected, refNode) {
    if (!refNode || !selected || !isNodeConnected(refNode)) return false;
    if (isDescendantOrSelf(selected, refNode)) return true;
    const list = Array.isArray(candidates) ? candidates : [];
    const visible = list.filter(isElementLikelyVisible);
    const pool = visible.length > 0 ? visible : list;
    if (pool.length <= 1) return false;
    const selectedDepth = computeRefToLcaDepth(refNode, selected);
    if (!Number.isFinite(selectedDepth)) return false;
    for (const cand of pool) {
      if (cand === selected) continue;
      if (computeRefToLcaDepth(refNode, cand) <= selectedDepth) {
        return false;
      }
    }
    return true;
  }

  function syncSessionTabs(rawSettingsOverride) {
    if (disposed) return;
    settingsState = readInsightsSettingsFromClient(rawSettingsOverride);

    const pathname = typeof location !== 'undefined' ? String(location.pathname || '') : '';
    let nextConvId = extractConversationId(pathname);
    const doc = getDoc();
    if (doc && hasSplitPanes(doc)) {
      const connectedAnchor = activeAnchorEl && isNodeConnected(activeAnchorEl) ? activeAnchorEl : null;
      const paneRef = getActiveInteractionRef(doc) || connectedAnchor;
      const hostCandidates = queryAllCandidates(doc, '[data-testid="overview-panel-host"]');
      const overviewCandidates = queryAllCandidates(doc, '[data-testid="overview-panel"]');
      const focusedHost = pickBestSplitCandidate(
        hostCandidates,
        paneRef,
        activeOverviewHostEl
      );
      activeOverviewHostEl = focusedHost || null;
      const hostOverview = focusedHost && typeof focusedHost.querySelector === 'function'
        ? focusedHost.querySelector('[data-testid="overview-panel"]')
        : null;
      const eligibleOverviews = focusedHost
        ? overviewCandidates.filter((ov) => !isOverviewBelongingToOtherHost(ov, focusedHost, hostCandidates))
        : overviewCandidates;
      const focusedOverview = hostOverview || pickBestSplitCandidate(
        eligibleOverviews,
        paneRef,
        activeOverviewPanelEl
      );
      activeOverviewPanelEl = focusedOverview || null;
      const hostInput = focusedHost && typeof focusedHost.querySelector === 'function'
        ? focusedHost.querySelector('[aria-label="Message input"]')
        : null;
      const probes = [focusedHost, hostOverview || focusedOverview, hostInput];
      if (
        isRefScopedToCandidate(hostCandidates, focusedHost, paneRef) ||
        isRefScopedToCandidate(eligibleOverviews, focusedOverview, paneRef)
      ) {
        probes.push(paneRef);
      }
      if (
        connectedAnchor &&
        !probes.includes(connectedAnchor) &&
        (
          (!focusedHost && !focusedOverview) ||
          isRefScopedToCandidate(hostCandidates, focusedHost, connectedAnchor) ||
          isRefScopedToCandidate(eligibleOverviews, focusedOverview, connectedAnchor)
        )
      ) {
        probes.push(connectedAnchor);
      }
      let paneConvId = '';
      for (const probe of probes) {
        paneConvId = extractConversationIdFromNodeFiber(probe);
        if (paneConvId) break;
      }
      if (paneConvId && (liveMap.size === 0 || liveMap.has(paneConvId))) {
        nextConvId = paneConvId;
      }
    } else if (doc) {
      if (activeAnchorEl && !isNodeConnected(activeAnchorEl)) {
        activeAnchorEl = null;
      }
      if (activeOverviewHostEl && !isNodeConnected(activeOverviewHostEl)) {
        activeOverviewHostEl = null;
      }
      if (activeOverviewPanelEl && !isNodeConnected(activeOverviewPanelEl)) {
        activeOverviewPanelEl = null;
      }
    }
    const convChanged = nextConvId !== currentConversationId;

    if (!settingsState.enabled || !nextConvId) {
      if (convChanged) {
        currentConversationId = nextConvId;
        currentWorkspaceRoot = '';
        resetBadgeForConversation(nextConvId);
      }
      activeTab = 'chat';
      unmountTabbar();
      unmountOverlay();
      return;
    }

    ensureStyleInjected();
    ensureReduxSubscription();

    if (convChanged) {
      currentConversationId = nextConvId;
      currentWorkspaceRoot = resolveLiveWorkspaceRoot(nextConvId);
      closePreviewDrawer();
      resetBadgeForConversation(nextConvId);
      if (settingsState.resetTabOnConversationChange) {
        activeTab = 'chat';
      }
      if (liveMap.size > 0) {
        const stats = computeFamilyLiveStats(liveMap, currentConversationId);
        badgeState.liveFamilyCount = stats.familyCount;
        badgeState.liveRunningCount = stats.runningCount;
        lastFamilySignature = stats.signature;
      }
      if (!shouldShowFleetTab() && activeTab === 'fleet') {
        activeTab = 'chat';
      }
    } else {
      const ws = resolveLiveWorkspaceRoot(currentConversationId);
      if (ws) currentWorkspaceRoot = ws;
    }

    ensureTabbarMounted();

    if (activeTab === 'chat') {
      detachPlacementResizeObserver();
      if (overlayEl) {
        overlayEl.style.display = 'none';
      }
    } else {
      ensureOverlayShell();
      updateOverlayPlacement();
      overlayEl.style.display = 'flex';
      mountOrUpdateActiveView();
    }
  }

  function onWindowKeyDown(event) {
    if (disposed || !drawerOpen || !event || event.key !== 'Escape') return;
    if (activeTab === 'chat') return;
    closePreviewDrawer();
  }

  function onWindowResize() {
    if (disposed || activeTab === 'chat' || !overlayEl) return;
    updateOverlayPlacement();
  }

  function isInsideDevServersModal(node) {
    if (!node || typeof node !== 'object') return false;
    if (typeof node.closest === 'function') {
      try {
        if (node.closest('[data-tiangong-root="dev-servers-modal"]')) return true;
      } catch {
        // 回退 parentNode 遍历
      }
    }
    let cur = node;
    let hops = 0;
    while (cur && hops < 64) {
      if (typeof cur.getAttribute === 'function' && cur.getAttribute(ROOT_ATTR) === 'dev-servers-modal') {
        return true;
      }
      cur = cur.parentNode || cur.host || null;
      hops += 1;
    }
    return false;
  }

  function isEventInsideOverlay(event) {
    if (!overlayEl || !event) return false;
    const target = event.target;
    if (target === overlayEl || isDescendantOrSelf(overlayEl, target)) {
      return true;
    }
    if (typeof event.composedPath === 'function') {
      try {
        const path = event.composedPath();
        if (Array.isArray(path) && path.includes(overlayEl)) {
          return true;
        }
      } catch {
        // 忽略 composedPath 异常
      }
    }
    return false;
  }

  function isOwnTabbarTarget(node) {
    return Boolean(
      (tabbarEl && isDescendantOrSelf(tabbarEl, node)) ||
      (fallbackBarEl && isDescendantOrSelf(fallbackBarEl, node))
    );
  }

  function isRefUniquelyScopedInList(candidates, refNode) {
    if (!refNode || !Array.isArray(candidates) || candidates.length <= 1) return false;
    const visible = candidates.filter(isElementLikelyVisible);
    const pool = visible.length > 0 ? visible : candidates;
    if (pool.length <= 1) return false;
    let bestDepth = Infinity;
    let count = 0;
    for (const cand of pool) {
      const depth = computeRefToLcaDepth(refNode, cand);
      if (depth < bestDepth) {
        bestDepth = depth;
        count = 1;
      } else if (depth === bestDepth && Number.isFinite(depth)) {
        count += 1;
      }
    }
    return Number.isFinite(bestDepth) && count === 1;
  }

  function isTargetScopedToAnySplitPane(doc, target) {
    if (!doc || !target || !isNodeConnected(target)) return false;
    if (isRefUniquelyScopedInList(queryAllCandidates(doc, '[data-testid="overview-panel-host"]'), target)) {
      return true;
    }
    if (isRefUniquelyScopedInList(queryAllCandidates(doc, '[data-testid="overview-panel"]'), target)) {
      return true;
    }
    for (const sel of TITLEBAR_ANCHORS) {
      const anchors = queryAllCandidates(doc, sel).filter(
        (cand) => cand && cand.parentElement && !isDescendantOrSelf(overlayEl, cand)
      );
      if (isRefUniquelyScopedInList(anchors, target)) {
        return true;
      }
    }
    return false;
  }

  function onDocumentInteract(event) {
    if (disposed || !event || !event.target) return;
    if (event.type === 'pointerdown') {
      internalDragActive = false;
    }
    if (overlayEl && isDescendantOrSelf(overlayEl, event.target)) return;
    if (isOwnTabbarTarget(event.target)) return;
    if (isInsideDevServersModal(event.target)) return;
    const doc = getDoc();
    if (doc && hasSplitPanes(doc)) {
      if (!isTargetScopedToAnySplitPane(doc, event.target)) return;
      lastActiveInteractionEl = event.target;
      syncSessionTabs();
      return;
    }
    lastActiveInteractionEl = event.target;
  }

  function onWindowDragStart(event) {
    if (disposed) return;
    internalDragActive = isEventInsideOverlay(event);
  }

  function onWindowDragEnter(event) {
    if (disposed || activeTab === 'chat' || internalDragActive || !overlayEl || !event) return;
    if (isEventInsideOverlay(event)) {
      // 适配 Antigravity v2.37.0 侧栏拖拽会话/链接进输入框：外部拖入进入覆层时自动切回对话避免遮挡
      closePreviewDrawer();
      setActiveTab('chat');
    }
  }

  function onWindowDragEnd() {
    internalDragActive = false;
  }

  const nativeUnsubs = [];
  function trackNativeUnsub(unsub) {
    if (typeof unsub === 'function') nativeUnsubs.push(unsub);
  }

  function disposeSessionTabs() {
    if (disposed) return;
    disposed = true;

    detachPlacementResizeObserver();
    contextPendingRefresh = false;
    fleetPendingRefresh = false;
    detachReduxSubscription();
    if (copyFeedbackTimer) {
      clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = null;
    }

    if (themeObserver && typeof themeObserver.disconnect === 'function') {
      try {
        themeObserver.disconnect();
      } catch {
        // 忽略观察器清理异常
      }
      themeObserver = null;
    }
    if (mediaQueryList && mediaQueryListener && typeof mediaQueryList.removeEventListener === 'function') {
      try {
        mediaQueryList.removeEventListener('change', mediaQueryListener);
      } catch {
        // 忽略媒体监听移除异常
      }
    }
    mediaQueryList = null;
    mediaQueryListener = null;

    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('keydown', onWindowKeyDown);
      window.removeEventListener('resize', onWindowResize);
      window.removeEventListener('dragstart', onWindowDragStart, true);
      window.removeEventListener('dragenter', onWindowDragEnter, true);
      window.removeEventListener('dragend', onWindowDragEnd, true);
      window.removeEventListener('drop', onWindowDragEnd, true);
    }
    const docForCleanup = getDoc();
    if (docForCleanup && typeof docForCleanup.removeEventListener === 'function') {
      docForCleanup.removeEventListener('pointerdown', onDocumentInteract, true);
      docForCleanup.removeEventListener('focusin', onDocumentInteract, true);
    }
    lastActiveInteractionEl = null;
    activeAnchorEl = null;
    activeOverviewHostEl = null;
    activeOverviewPanelEl = null;
    internalDragActive = false;

    if (typeof unsubHostEvents === 'function') {
      try {
        unsubHostEvents();
      } catch {
        // 忽略退订异常
      }
      unsubHostEvents = null;
    }

    unmountOverlay();
    unmountTabbar();
    tabBarControls.primary = null;
    tabBarControls.fallback = null;
    tabbarEl = null;
    fallbackBarEl = null;

    if (styleEl && typeof styleEl.remove === 'function') {
      styleEl.remove();
    }
    styleEl = null;

    const doc = getDoc();
    if (doc && typeof doc.querySelectorAll === 'function') {
      const orphans = doc.querySelectorAll(
        '[' + ROOT_ATTR + '="' + TABBAR_ROOT_VALUE + '"], [' + ROOT_ATTR + '="' + FALLBACK_ROOT_VALUE + '"], [' + ROOT_ATTR + '="' + OVERLAY_ROOT_VALUE + '"], style[' + STYLE_ATTR + '="' + STYLE_VALUE + '"]'
      );
      for (const node of orphans) {
        if (node && typeof node.remove === 'function') node.remove();
      }
    }

    while (nativeUnsubs.length > 0) {
      const unsub = nativeUnsubs.pop();
      if (typeof unsub === 'function') {
        try {
          unsub();
        } catch {
          // 忽略宿主通道反注册异常
        }
      }
    }

    liveMap.clear();
    if (native.sessionTabs && native.sessionTabs.version === VERSION) {
      native.sessionTabs.active = false;
      delete native.sessionTabs;
    }
  }

  if (typeof native.registerCleanup === 'function') {
    trackNativeUnsub(native.registerCleanup(disposeSessionTabs));
  }
  if (typeof native.registerOwnNode === 'function') {
    trackNativeUnsub(native.registerOwnNode(() => tabbarEl));
    trackNativeUnsub(native.registerOwnNode(() => fallbackBarEl));
    trackNativeUnsub(native.registerOwnNode(() => overlayEl));
    trackNativeUnsub(native.registerOwnNode(() => styleEl));
  }
  if (typeof native.registerSync === 'function') {
    trackNativeUnsub(native.registerSync(syncSessionTabs));
  }

  if (typeof native.onEvent === 'function') {
    unsubHostEvents = native.onEvent((eventName, payload) => {
      if (disposed) return;
      const name = typeof eventName === 'string'
        ? eventName
        : (eventName && typeof eventName === 'object' ? eventName.event : '');
      const data = typeof eventName === 'string'
        ? payload
        : (eventName && typeof eventName === 'object' ? eventName.payload : null);
      if (name === 'settings-changed') {
        settingsState = readInsightsSettingsFromClient(data);
        if (!shouldShowFleetTab() && activeTab === 'fleet') {
          activeTab = 'chat';
        }
        syncSessionTabs(data);
        return;
      }
      if (name === 'insights-updated') {
        if (activeTab === 'context' && contextHandle && typeof contextHandle.refresh === 'function') {
          void contextHandle.refresh();
        } else if (contextHandle && contextMountedConvId === currentConversationId) {
          contextPendingRefresh = true;
        }
        if (activeTab === 'fleet' && fleetHandle && typeof fleetHandle.refresh === 'function') {
          void fleetHandle.refresh();
        } else if (fleetHandle && fleetMountedConvId === currentConversationId) {
          fleetPendingRefresh = true;
        }
      }
    });
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', onWindowKeyDown);
    window.addEventListener('resize', onWindowResize);
    window.addEventListener('dragstart', onWindowDragStart, true);
    window.addEventListener('dragenter', onWindowDragEnter, true);
    window.addEventListener('dragend', onWindowDragEnd, true);
    window.addEventListener('drop', onWindowDragEnd, true);
  }

  const doc = getDoc();
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('pointerdown', onDocumentInteract, true);
    doc.addEventListener('focusin', onDocumentInteract, true);
  }
  if (typeof MutationObserver === 'function' && doc && doc.documentElement) {
    themeObserver = new MutationObserver(() => {
      syncOverlayTheme();
    });
    themeObserver.observe(doc.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme']
    });
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      mediaQueryList = window.matchMedia('(prefers-color-scheme: dark)');
      mediaQueryListener = () => syncOverlayTheme();
      if (typeof mediaQueryList.addEventListener === 'function') {
        mediaQueryList.addEventListener('change', mediaQueryListener);
      }
    } catch {
      // 忽略媒体查询异常
    }
  }

  native.sessionTabs = {
    version: VERSION,
    active: true,
    getActiveTab: () => activeTab,
    setActiveTab,
    getCurrentConversationId: () => currentConversationId,
    openPreviewDrawer,
    closePreviewDrawer,
    getMode: () => tabbarMode,
    getState: () => ({
      active: !disposed,
      tab: activeTab,
      conversationId: currentConversationId,
      tabbarMode,
      overlayMode,
      drawerOpen,
      reduxSubscribed: Boolean(reduxUnsubscribe),
      badge: {
        ctxFillPct: badgeState.ctxFillPct,
        cacheHitRatePct: badgeState.cacheHitRatePct,
        hasUnexpectedDrop: badgeState.hasUnexpectedDrop,
        fleetMemberCount: effectiveFleetMemberCount(),
        fleetRunningCount: effectiveFleetRunningCount()
      }
    }),
    getLogoAst: () => LOGO_AST,
    dispose: disposeSessionTabs
  };

  syncSessionTabs();
})();
