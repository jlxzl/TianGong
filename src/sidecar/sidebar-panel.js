/**
 * 天工（TianGong）左侧栏原生入口与主面板挂载器
 * - 复用 overview-client.js 建立的 __tiangongNative 共享桥接通道（零重复绑定与监听）
 * - 锚定左侧栏竖向导航列表 [data-testid="sidebar-navigation-items"] 内 a[href="/customizations"] 所在行正下方插入独立「天工」入口（常驻不随总开关隐藏）
 * - 主工作区优先通过宿主 TanStack Router 注册原生 /tiangong 路由（零宿主脚本解析与混淆依赖）
 * - 若宿主路由结构变化，自动降级为贴合主工作区的纯 DOM 覆层，保证面板始终可用
 * - 完整主面板封装在 ShadowRoot 内部，通过编译期 AST 纯 DOM 节点构建，样式与宿主完全隔离
 */

import { mountTianGongPanel } from '../ui/app.ts';
import { createReleaseNotesModalController } from '../ui/release-notes-modal.ts';

(function () {
  'use strict';

  const native = globalThis.__tiangongNative;
  if (!native || !native.active || typeof native.callHost !== 'function') {
    return;
  }

  const VERSION = '__TIANGONG_CLIENT_VERSION__';
  if (native.panel && native.panel.version === VERSION && native.panel.active) {
    return;
  }
  if (native.panel && typeof native.panel.dispose === 'function') {
    try {
      native.panel.dispose();
    } catch {
      // 忽略旧实例清理异常
    }
  }
  const ROUTE_PATH = '/tiangong';
  const PARENT_ROUTE_ID = '/manager-layout/manager-landing-layout';
  const ROUTE_ID = '/manager-layout/manager-landing-layout/tiangong';
  const ROOT_ATTR = 'data-tiangong-root';
  const STYLE_ATTR = 'data-tiangong-style';
  const NAV_ROOT_VALUE = 'sidebar-nav';
  const OVERLAY_ROOT_VALUE = 'panel-overlay';
  const PAGE_ROOT_VALUE = 'panel-page';
  const NAV_TESTID = 'tiangong-sidebar-trigger';
  const CUSTOMIZATIONS_SELECTOR = 'a[href="/customizations"]';
  const PLUGINS_BUTTON_SELECTOR = '[data-testid="plugins-button"]';
  const NAV_CONTAINER_SELECTOR = '[data-testid="sidebar-navigation-items"]';
  const SIDEBAR_OUTER_SELECTORS = [
    '[role="navigation"][aria-label="Sidebar"]',
    '[data-testid="sidebar-split"] > :first-child'
  ];
  const SIDEBAR_MAX_WIDTH_PX = 520;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  let TEMPLATE_AST = [];
  try {
    const rawAst = __TIANGONG_PANEL_TEMPLATE_AST__;
    if (rawAst !== undefined) TEMPLATE_AST = rawAst;
  } catch {
    TEMPLATE_AST = [];
  }
  let STYLES_CSS = '';
  try {
    const rawCss = __TIANGONG_PANEL_STYLES_CSS__;
    if (typeof rawCss === 'string') STYLES_CSS = rawCss;
  } catch {
    STYLES_CSS = '';
  }
  let LOGO_AST = null;
  try {
    const rawLogo = __TIANGONG_LOGO_AST__;
    if (rawLogo !== undefined) LOGO_AST = rawLogo;
  } catch {
    LOGO_AST = null;
  }

  const NAV_STYLE_CSS = `
.tg-nav-link {
  text-decoration: none;
  cursor: pointer;
  user-select: none;
}
.tg-nav-icon {
  width: 16px;
  height: 16px;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.tg-nav-icon svg {
  width: 16px;
  height: 16px;
  display: block;
}
.tg-nav-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tg-nav-update-pill {
  margin-left: auto;
  flex: none;
  display: inline-flex;
  align-items: center;
  height: 16px;
  padding: 0 6px;
  border-radius: 9999px;
  font-size: 10px;
  line-height: 1;
  font-weight: 600;
  white-space: nowrap;
  background: color-mix(in srgb, var(--primary, #2563eb) 16%, transparent);
  color: var(--primary, #2563eb);
  border: 1px solid color-mix(in srgb, var(--primary, #2563eb) 32%, transparent);
}
.tg-nav-reminder-badge {
  margin-left: auto;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 5px;
  border-radius: 9999px;
  font-size: 10px;
  line-height: 1;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  background: color-mix(in srgb, var(--warning, #d97706) 18%, transparent);
  color: var(--warning, #d97706);
  border: 1px solid color-mix(in srgb, var(--warning, #d97706) 36%, transparent);
}
.tg-nav-reminder-badge[hidden],
.tg-nav-update-pill[hidden] {
  display: none;
}
.tg-nav-overlay {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  left: 260px;
  z-index: 40;
  display: flex;
  flex-direction: column;
  background: var(--background, #ffffff);
  color: var(--foreground, #1f2328);
  overflow: hidden;
}
`;

  let disposed = false;
  let navStyleEl = null;
  let navLinkEl = null;
  let navUpdatePillEl = null;
  let navReminderBadgeEl = null;
  let reminderUnreadCount = 0;
  let overlayHostEl = null;
  let routePageEl = null;
  let mountedPanel = null;
  let routeInstalled = false;
  let fallbackOpen = false;
  let lastPath = typeof location !== 'undefined' ? String(location.pathname || '') : '';
  let themeObserver = null;
  let sidebarResizeObserver = null;
  let observedSidebarEl = null;
  let mediaQueryList = null;
  let mediaQueryListener = null;
  let updateBadgeTimer = null;
  let updateBadgeIdleId = null;
  let receivedUpdateStateSignal = false;
  let receivedReminderSignal = false;
  let receivedSettingsSignal = false;
  let lastQuotaAccountEmail = '';
  let rememberedDefaultOverviewRange = null;

  function syncObservedAccountEmail(rawEmail) {
    const nextEmail = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
    if (!nextEmail) return;
    if (lastQuotaAccountEmail && nextEmail !== lastQuotaAccountEmail) {
      overviewSnapshotStore.clear();
    }
    lastQuotaAccountEmail = nextEmail;
  }
  const overviewSnapshotMap = new Map();
  const OVERVIEW_SNAPSHOT_MAX = 4;
  const overviewSnapshotStore = {
    get(key) {
      if (!overviewSnapshotMap.has(key)) return null;
      const entry = overviewSnapshotMap.get(key);
      overviewSnapshotMap.delete(key);
      overviewSnapshotMap.set(key, entry);
      return entry;
    },
    set(key, entry) {
      if (!key || !entry || typeof entry !== 'object') return;
      if (overviewSnapshotMap.has(key)) overviewSnapshotMap.delete(key);
      overviewSnapshotMap.set(key, entry);
      while (overviewSnapshotMap.size > OVERVIEW_SNAPSHOT_MAX) {
        const oldest = overviewSnapshotMap.keys().next().value;
        if (oldest === undefined) break;
        overviewSnapshotMap.delete(oldest);
      }
    },
    markAllStale() {
      for (const entry of overviewSnapshotMap.values()) {
        if (entry && typeof entry === 'object') entry.stale = true;
      }
    },
    clear() {
      overviewSnapshotMap.clear();
    }
  };
  let unsubHostEvents = null;
  let hasAvailableUpdate = false;
  let latestUpdateVersion = '';
  let openingPendingVersion = '';
  let deferredWhatsNewPending = null;
  let deferredWhatsNewTimer = null;
  let deferredTypingTarget = null;
  let deferredTypingBlurHandler = null;
  let deferredTypingInputHandler = null;

  function clearDeferredWhatsNew() {
    if (deferredWhatsNewTimer) {
      clearTimeout(deferredWhatsNewTimer);
      deferredWhatsNewTimer = null;
    }
    if (deferredTypingTarget && typeof deferredTypingTarget.removeEventListener === 'function') {
      if (deferredTypingBlurHandler) {
        deferredTypingTarget.removeEventListener('blur', deferredTypingBlurHandler);
      }
      if (deferredTypingInputHandler) {
        deferredTypingTarget.removeEventListener('keydown', deferredTypingInputHandler);
      }
    }
    deferredTypingTarget = null;
    deferredTypingBlurHandler = null;
    deferredTypingInputHandler = null;
    deferredWhatsNewPending = null;
  }

  function getActiveEditableElement() {
    if (typeof document === 'undefined') return null;
    let active = document.activeElement;
    let depth = 0;
    while (active && active.shadowRoot && active.shadowRoot.activeElement && depth < 6) {
      active = active.shadowRoot.activeElement;
      depth += 1;
    }
    if (!active || active === document.body || active === document.documentElement) return null;
    const tag = String(active.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA') return active;
    if (tag === 'INPUT') {
      const type = String(active.type || 'text').toLowerCase();
      if (!['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'color', 'file'].includes(type)) {
        return active;
      }
    }
    if (active.isContentEditable || (typeof active.getAttribute === 'function' && active.getAttribute('contenteditable') === 'true')) {
      return active;
    }
    return null;
  }

  function showWhatsNewModalNow(pending) {
    if (disposed || !pending || !pending.toVersion) return;
    const targetVer = String(pending.toVersion).trim();
    if (!targetVer) return;
    const alreadyShowingSame =
      releaseNotesModal.isOpen() &&
      releaseNotesModal.getMode() === 'whats-new' &&
      releaseNotesModal.getActivePendingVersion() === targetVer;
    if (alreadyShowingSame || openingPendingVersion === targetVer) return;

    openingPendingVersion = targetVer;
    void releaseNotesModal
      .open({ mode: 'whats-new', pending })
      .catch(() => {})
      .finally(() => {
        if (openingPendingVersion === targetVer) {
          openingPendingVersion = '';
        }
      });
  }

  function scheduleWhatsNewAfterTyping(pending, editableEl) {
    clearDeferredWhatsNew();
    deferredWhatsNewPending = pending;
    deferredTypingTarget = editableEl;
    const flush = () => {
      const next = deferredWhatsNewPending;
      clearDeferredWhatsNew();
      if (!next) return;
      // 若焦点已切入另一个可编辑输入框（如从输入框 A 点进输入框 B），继续延后而不打断用户输入
      const stillEditable = getActiveEditableElement();
      if (stillEditable) {
        scheduleWhatsNewAfterTyping(next, stillEditable);
        return;
      }
      showWhatsNewModalNow(next);
    };
    const armTimer = (delayMs) => {
      if (deferredWhatsNewTimer) clearTimeout(deferredWhatsNewTimer);
      deferredWhatsNewTimer = setTimeout(flush, delayMs);
      if (deferredWhatsNewTimer && typeof deferredWhatsNewTimer.unref === 'function') {
        deferredWhatsNewTimer.unref();
      }
    };
    // blur 回调发生在鼠标 mousedown 同步栈内，严禁直接 showModal()（会被紧随其后的 mouseup/click 误触遮罩关闭）；延后 150ms 待本次点击/键盘手势彻底结束再弹出
    deferredTypingBlurHandler = () => {
      armTimer(150);
    };
    deferredTypingInputHandler = () => {
      armTimer(2500);
    };
    if (editableEl && typeof editableEl.addEventListener === 'function') {
      editableEl.addEventListener('blur', deferredTypingBlurHandler);
      editableEl.addEventListener('keydown', deferredTypingInputHandler);
    }
    armTimer(2500);
  }

  const releaseNotesModal = createReleaseNotesModalController({
    rootAttr: ROOT_ATTR,
    rootValue: 'release-notes-modal',
    getTheme: detectHostTheme,
    fetchReleaseNotes: (limit) => native.callHost('panel.getReleaseNotes', { limit: limit || 12 }),
    onAcknowledge: (ver) =>
      native
        .callHost('panel.ackUpdateNotes', { version: ver })
        .then((res) => {
          if (!disposed && res && res.updateState) {
            handleUpdateStateSignal(res.updateState);
          }
        })
        .catch(() => {}),
    onOpenExternalUrl: (url) => native.callHost('panel.openExternalUrl', { url })
  });

  function appendAstNode(parent, node, doc, inSvg) {
    if (typeof node === 'string') {
      parent.appendChild(doc.createTextNode(node));
      return;
    }
    if (!Array.isArray(node) || typeof node[0] !== 'string') return;
    const tag = node[0];
    const attrs = node[1];
    const children = node[2];
    const nextSvg = Boolean(inSvg) || tag.toLowerCase() === 'svg';
    const el = nextSvg
      ? doc.createElementNS(SVG_NS, tag)
      : doc.createElement(tag);
    if (attrs && typeof attrs === 'object') {
      for (const [k, v] of Object.entries(attrs)) {
        if (v !== undefined && v !== null) {
          el.setAttribute(k, String(v));
        }
      }
    }
    if (Array.isArray(children)) {
      for (const child of children) {
        appendAstNode(el, child, doc, nextSvg);
      }
    }
    parent.appendChild(el);
  }

  const EXACT_HOST_PRIVACY_KEYS = new Set([
    'hidenameandemail',
    'hideemailandname',
    'hideaccountinfo',
    'hideaccountemail',
    'hideuseremail',
    'hideemail',
    'hideprofileinfo',
    'hideaccountdetails',
    'masknameandemail',
    'maskemail',
    'maskaccountinfo',
    'accountprivacymode',
    'privacyhidenameandemail',
    'streamerprivacymode',
    'screenshareprivacy'
  ]);
  const HOST_PRIVACY_KEY_RE =
    /(?:(?:hide|mask|obfuscate|redact|anonymize).*(?:email|nameandemail|accountinfo|accountidentity|profileinfo|userinfo)|(?:email|nameandemail|accountinfo|accountidentity).*(?:hidden|masked|privacy|redacted))/i;

  function isHostPrivacyKey(rawKey) {
    const clean = String(rawKey || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!clean) return false;
    return EXACT_HOST_PRIVACY_KEYS.has(clean) || HOST_PRIVACY_KEY_RE.test(clean);
  }

  function parsePrivacyFlagValue(rawVal) {
    if (typeof rawVal === 'boolean') return rawVal;
    if (typeof rawVal === 'number') return rawVal === 1 ? true : (rawVal === 0 ? false : null);
    if (typeof rawVal === 'string') {
      const s = rawVal.trim().toLowerCase();
      if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
      if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
      if (s.startsWith('{') && s.endsWith('}')) {
        try {
          const parsed = JSON.parse(s);
          if (parsed && typeof parsed === 'object') {
            if (typeof parsed.enabled === 'boolean') return parsed.enabled;
            if (typeof parsed.value === 'boolean') return parsed.value;
          }
        } catch {
          return null;
        }
      }
    }
    return null;
  }

  function scanStateObjForPrivacy(obj, depth) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || depth > 2) return null;
    let sawFalse = false;
    let keys;
    try {
      keys = Object.keys(obj);
    } catch {
      return null;
    }
    for (let i = 0; i < keys.length && i < 80; i += 1) {
      const k = keys[i];
      if (!isHostPrivacyKey(k)) continue;
      const v = parsePrivacyFlagValue(obj[k]);
      if (v === true) return true;
      if (v === false) sawFalse = true;
    }
    if (sawFalse) return false;
    if (depth < 2) {
      const nestedNames = ['userSettings', 'settings', 'account', 'privacy', 'preferences', 'ui'];
      for (let i = 0; i < nestedNames.length; i += 1) {
        const sub = obj[nestedNames[i]];
        if (sub && typeof sub === 'object' && !Array.isArray(sub)) {
          const hit = scanStateObjForPrivacy(sub, depth + 1);
          if (hit !== null) return hit;
        }
      }
    }
    return null;
  }

  function detectHostHideAccountEmail() {
    if (typeof window !== 'undefined' && window.localStorage) {
      try {
        const len = window.localStorage.length;
        for (let i = 0; i < len && i < 300; i += 1) {
          const key = window.localStorage.key(i);
          if (!key || !isHostPrivacyKey(key)) continue;
          const parsed = parsePrivacyFlagValue(window.localStorage.getItem(key));
          if (parsed !== null) return parsed;
        }
      } catch {
        // 忽略 localStorage 读取异常
      }
    }
    try {
      const anchor =
        (typeof document !== 'undefined' && typeof document.querySelector === 'function')
          ? (findSidebarAnchor() || document.querySelector(NAV_CONTAINER_SELECTOR) || document.querySelector('#root'))
          : null;
      let node = getReactFiber(anchor);
      let steps = 0;
      while (node && steps < 200) {
        steps += 1;
        const val = node.memoizedProps && node.memoizedProps.value;
        const store = (val && typeof val.getState === 'function')
          ? val
          : (val && val.store && typeof val.store.getState === 'function' ? val.store : null);
        if (store) {
          const hit = scanStateObjForPrivacy(store.getState(), 0);
          if (hit !== null) return hit;
          break;
        }
        node = node.return;
      }
    } catch {
      // 忽略 Redux 探测异常
    }
    return false;
  }

  function syncMountedPrivacy() {
    if (!mountedPanel || typeof mountedPanel.setHostHideEmail !== 'function') return;
    mountedPanel.setHostHideEmail(detectHostHideAccountEmail());
  }

  function detectHostTheme() {
    if (typeof document !== 'undefined') {
      if (document.body && typeof document.body.getAttribute === 'function') {
        const bodyTheme = String(document.body.getAttribute('data-theme') || '').toLowerCase();
        if (bodyTheme === 'dark') return 'dark';
        if (bodyTheme === 'light') return 'light';
      }
      const rootEl = document.documentElement;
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
            // 忽略样式计算异常
          }
        }
      }
      if (document.body) {
        if (document.body.classList) {
          if (document.body.classList.contains('dark')) return 'dark';
          if (document.body.classList.contains('light')) return 'light';
        }
        if (typeof getComputedStyle === 'function') {
          try {
            const bodyScheme = String(getComputedStyle(document.body).colorScheme || '').toLowerCase();
            if (bodyScheme === 'dark') return 'dark';
            if (bodyScheme === 'light') return 'light';
          } catch {
            // 忽略样式计算异常
          }
        }
      }
    }
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      try {
        if (window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
      } catch {
        // 忽略匹配异常
      }
    }
    return 'light';
  }

  function syncMountedTheme() {
    const theme = detectHostTheme();
    releaseNotesModal.setTheme(theme);
    if (!mountedPanel) return;
    mountedPanel.setTheme(theme);
  }

  function ensureNavStyleInjected() {
    if (typeof document === 'undefined') return;
    if (navStyleEl && navStyleEl.isConnected) return;
    const existing = typeof document.querySelector === 'function'
      ? document.querySelector('style[' + STYLE_ATTR + '="sidebar-nav"]')
      : null;
    if (existing) {
      navStyleEl = existing;
      if (navStyleEl.textContent !== NAV_STYLE_CSS) {
        navStyleEl.textContent = NAV_STYLE_CSS;
      }
      return;
    }
    const targetParent = document.head || document.documentElement || document.body;
    if (!targetParent) return;
    navStyleEl = document.createElement('style');
    navStyleEl.setAttribute(STYLE_ATTR, 'sidebar-nav');
    navStyleEl.textContent = NAV_STYLE_CSS;
    targetParent.appendChild(navStyleEl);
  }

  function getReactFiber(el) {
    if (!el || typeof el !== 'object') return null;
    try {
      const keys = Object.keys(el);
      for (let i = 0; i < keys.length; i++) {
        if (keys[i].startsWith('__reactFiber$')) {
          return el[keys[i]];
        }
      }
    } catch {
      // 忽略属性读取异常
    }
    return null;
  }

  function findSidebarAnchor() {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null;
    return (
      document.querySelector(CUSTOMIZATIONS_SELECTOR) ||
      document.querySelector(PLUGINS_BUTTON_SELECTOR)
    );
  }

  function findHostRouter() {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null;
    const anchor =
      findSidebarAnchor() ||
      document.querySelector(NAV_CONTAINER_SELECTOR) ||
      (document.querySelector('#root') && document.querySelector('#root').firstElementChild) ||
      (document.body && document.body.firstElementChild);
    if (!anchor) return null;
    let node = getReactFiber(anchor);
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
    return null;
  }

  function updateSidebarReminderBadge(rawCount) {
    const n = Math.max(0, Math.round(Number(rawCount) || 0));
    reminderUnreadCount = n;
    if (!navReminderBadgeEl) return;
    if (n > 0) {
      navReminderBadgeEl.textContent = n > 99 ? '99+' : String(n);
      navReminderBadgeEl.title = '有 ' + n + ' 条未读会话缓存轻提醒';
      navReminderBadgeEl.removeAttribute('hidden');
    } else {
      navReminderBadgeEl.textContent = '';
      navReminderBadgeEl.setAttribute('hidden', '');
    }
  }

  function hasAnyOpenNativeDialog(docArg) {
    const doc = docArg || (typeof document !== 'undefined' ? document : null);
    if (!doc) return false;
    const isDlgOpen = (dlg) => Boolean(
      dlg &&
      (dlg.open === true || (typeof dlg.hasAttribute === 'function' && dlg.hasAttribute('open')))
    );
    const checkRoot = (root, depth) => {
      if (!root || (depth || 0) > 3) return false;
      if (typeof root.querySelectorAll === 'function') {
        try {
          for (const dlg of root.querySelectorAll('dialog')) {
            if (isDlgOpen(dlg)) return true;
          }
          for (const host of root.querySelectorAll('[' + ROOT_ATTR + ']')) {
            if (host && host.shadowRoot && checkRoot(host.shadowRoot, (depth || 0) + 1)) {
              return true;
            }
          }
        } catch {
          // 忽略宿主查询异常
        }
      }
      if ((depth || 0) === 0 && root.body && root.body.children && root.body.children.length > 0) {
        try {
          for (const child of root.body.children) {
            if (child && child.shadowRoot && checkRoot(child.shadowRoot, (depth || 0) + 1)) {
              return true;
            }
          }
        } catch {
          // 忽略子树 ShadowRoot 检查异常
        }
      }
      return false;
    };
    if (checkRoot(doc, 0)) return true;
    let cur = doc.activeElement || null;
    let hops = 0;
    while (cur && hops < 12) {
      if (cur.tagName === 'DIALOG' && isDlgOpen(cur)) return true;
      if (cur.shadowRoot) {
        if (checkRoot(cur.shadowRoot, 1)) return true;
        if (cur.shadowRoot.activeElement && cur.shadowRoot.activeElement !== cur) {
          cur = cur.shadowRoot.activeElement;
          hops += 1;
          continue;
        }
      }
      break;
    }
    return false;
  }

  function updateSidebarBadge(updateState) {
    const avail = Boolean(updateState && updateState.status === 'available' && updateState.latestVersion);
    hasAvailableUpdate = avail;
    latestUpdateVersion = avail ? String(updateState.latestVersion) : '';
    if (!navUpdatePillEl) return;
    if (hasAvailableUpdate) {
      navUpdatePillEl.textContent = '新版';
      navUpdatePillEl.title = '发现天工新版本 v' + latestUpdateVersion;
      navUpdatePillEl.removeAttribute('hidden');
    } else {
      navUpdatePillEl.setAttribute('hidden', '');
    }
  }

  function handleUpdateStateSignal(updateState, { syncPanel = true, fromInitialPoll = false } = {}) {
    if (disposed || !updateState || typeof updateState !== 'object') return;
    if (fromInitialPoll && receivedUpdateStateSignal) return;
    if (!fromInitialPoll) receivedUpdateStateSignal = true;
    updateSidebarBadge(updateState);
    if (syncPanel && mountedPanel && typeof mountedPanel.updateUpdateState === 'function') {
      mountedPanel.updateUpdateState(updateState);
    }

    const pending = updateState.pendingReleaseNotes;
    if (pending && typeof pending === 'object' && pending.toVersion) {
      const targetVer = String(pending.toVersion).trim();
      if (!targetVer) return;
      const alreadyShowingSame =
        releaseNotesModal.isOpen() &&
        releaseNotesModal.getMode() === 'whats-new' &&
        releaseNotesModal.getActivePendingVersion() === targetVer;
      if (alreadyShowingSame || openingPendingVersion === targetVer) return;

      const editable = getActiveEditableElement();
      if (editable) {
        scheduleWhatsNewAfterTyping(pending, editable);
        return;
      }
      clearDeferredWhatsNew();
      showWhatsNewModalNow(pending);
      return;
    }

    clearDeferredWhatsNew();
    if (releaseNotesModal.isOpen() && releaseNotesModal.getMode() === 'whats-new') {
      releaseNotesModal.close({ skipAck: true });
    }
  }

  function navigateToConversation(conversationId) {
    if (disposed) return;
    const cleanId = String(conversationId || '').trim();
    if (!cleanId) return;
    const nextPath = '/c/' + encodeURIComponent(cleanId);
    if (fallbackOpen) {
      closeFallbackOverlay();
    }
    const router = findHostRouter();
    if (router && typeof router.navigate === 'function') {
      void Promise.resolve(router.navigate({ to: nextPath }))
        .then(() => {
          syncNavActiveClass();
        })
        .catch(() => {
          if (typeof location !== 'undefined') {
            location.pathname = nextPath;
          }
          syncNavActiveClass();
        });
      return;
    }
    if (typeof location !== 'undefined') {
      location.pathname = nextPath;
    }
    syncNavActiveClass();
  }

  function cancelPendingInitialBadgeFetch() {
    if (updateBadgeTimer) {
      clearTimeout(updateBadgeTimer);
      updateBadgeTimer = null;
    }
    if (updateBadgeIdleId !== null && typeof cancelIdleCallback === 'function') {
      cancelIdleCallback(updateBadgeIdleId);
      updateBadgeIdleId = null;
    }
  }

  function mountPanelInto(hostEl) {
    // 面板挂载后 app.ts 会主动调用 panel.getState，取消尚未执行的侧栏首拉避免重复 RPC
    cancelPendingInitialBadgeFetch();
    const instance = mountTianGongPanel(hostEl, {
      callHost: (method, params, timeoutMs) => native.callHost(method, params, timeoutMs),
      templateAst: TEMPLATE_AST,
      stylesCss: STYLES_CSS,
      version: VERSION,
      initialTheme: detectHostTheme(),
      initialHostHideEmail: detectHostHideAccountEmail(),
      initialDefaultOverviewRange: rememberedDefaultOverviewRange || undefined,
      overviewSnapshotStore,
      onDefaultOverviewRangeChange: (nextRange) => {
        if (typeof nextRange === 'string' && nextRange) {
          receivedSettingsSignal = true;
          rememberedDefaultOverviewRange = nextRange;
        }
      },
      onQuotaAccountChange: syncObservedAccountEmail,
      onUpdateStateChange: (st) => handleUpdateStateSignal(st, { syncPanel: false }),
      onOpenReleaseNotes: (opts) => releaseNotesModal.open({ mode: 'history', ...(opts || {}) }),
      onNavigateConversation: navigateToConversation
    });
    mountedPanel = instance;
    return instance;
  }

  function updateRoutePageBounds() {
    if (!routePageEl || !routePageEl.style || typeof window === 'undefined') return;
    const winH = Number(window.innerHeight || 0);
    if (!Number.isFinite(winH) || winH <= 0) return;
    try {
      if (typeof routePageEl.getBoundingClientRect === 'function') {
        const rect = routePageEl.getBoundingClientRect();
        const top = Number.isFinite(rect.top) && rect.top >= 0 && rect.top < winH - 120 ? rect.top : 0;
        routePageEl.style.maxHeight = Math.max(240, Math.floor(winH - top)) + 'px';
        return;
      }
    } catch {
      // 忽略测量异常
    }
    routePageEl.style.maxHeight = Math.max(240, Math.floor(winH)) + 'px';
  }

  function TianGongRoutePage() {
    const React = globalThis.React;
    const hostRef = React.useRef(null);
    React.useEffect(() => {
      const el = hostRef.current;
      if (!el || disposed) return undefined;
      routePageEl = el;
      updateRoutePageBounds();
      let rafId = null;
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(() => {
          rafId = null;
          if (!disposed && routePageEl === el) {
            updateRoutePageBounds();
          }
        });
      }
      const instance = mountPanelInto(el);
      syncNavActiveClass();
      return () => {
        if (rafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(rafId);
        }
        if (mountedPanel === instance) {
          mountedPanel = null;
        }
        if (routePageEl === el) {
          routePageEl = null;
        }
        try {
          instance.unmount();
        } catch {
          // 忽略卸载异常
        }
        syncNavActiveClass();
      };
    }, []);
    return React.createElement('div', {
      ref: hostRef,
      [ROOT_ATTR]: PAGE_ROOT_VALUE,
      style: {
        display: 'flex',
        flexDirection: 'column',
        flex: '1 1 auto',
        width: '100%',
        height: '100%',
        minWidth: 0,
        minHeight: 0,
        overflow: 'hidden'
      }
    });
  }

  function tryInstallNativeRoute() {
    if (routeInstalled) return true;
    if (
      typeof globalThis.createFileRoute !== 'function' ||
      !globalThis.React ||
      typeof globalThis.React.createElement !== 'function' ||
      typeof globalThis.React.useEffect !== 'function' ||
      typeof globalThis.React.useRef !== 'function'
    ) {
      return false;
    }
    const router = findHostRouter();
    if (!router || !router.routesById) return false;

    try {
      const existing = router.routesById[ROUTE_ID];
      if (existing && typeof existing.update === 'function') {
        existing.update({ component: TianGongRoutePage });
        routeInstalled = true;
        if (typeof location !== 'undefined' && location.pathname === ROUTE_PATH) {
          void Promise.resolve(router.navigate({ to: '/customizations', replace: true }))
            .then(() => router.navigate({ to: ROUTE_PATH, replace: true }))
            .catch(() => {});
        }
        return true;
      }

      const parent = router.routesById[PARENT_ROUTE_ID];
      if (!parent || !Array.isArray(parent.children) || typeof parent.addChildren !== 'function') {
        return false;
      }

      const pending = parent.children.find((r) => r && r.options && r.options.path === ROUTE_PATH);
      if (pending && typeof pending.update === 'function') {
        pending.update({ component: TianGongRoutePage });
      } else {
        const routeFactory = globalThis.createFileRoute(ROUTE_PATH);
        if (typeof routeFactory !== 'function') return false;
        const newRoute = routeFactory({
          getParentRoute: () => parent,
          path: ROUTE_PATH,
          component: TianGongRoutePage
        });
        parent.addChildren([...parent.children, newRoute]);
      }

      router.routeTree = null;
      if (typeof router.update === 'function' && router.options && router.options.routeTree) {
        router.update({ routeTree: router.options.routeTree });
      }
      routeInstalled = true;
      if (typeof location !== 'undefined' && location.pathname === ROUTE_PATH && typeof router.load === 'function') {
        void Promise.resolve(router.load()).catch(() => {});
      }
      return true;
    } catch {
      return false;
    }
  }

  function findSidebarOuterContainer() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return null;
    const winH = Number(window.innerHeight || 800);
    const isValidSidebarRect = (rect) => Boolean(
      rect &&
      rect.left <= 8 &&
      rect.width >= 160 &&
      rect.width <= SIDEBAR_MAX_WIDTH_PX &&
      rect.height >= winH * 0.5
    );
    if (typeof document.querySelector === 'function') {
      for (const sel of SIDEBAR_OUTER_SELECTORS) {
        try {
          const el = document.querySelector(sel);
          if (el && typeof el.getBoundingClientRect === 'function' && isValidSidebarRect(el.getBoundingClientRect())) {
            return el;
          }
        } catch {
          // 忽略选择器或测量异常
        }
      }
    }
    const seed =
      navLinkEl ||
      findSidebarAnchor() ||
      (typeof document.querySelector === 'function' ? document.querySelector(NAV_CONTAINER_SELECTOR) : null);
    let cur = seed ? (seed.parentElement || seed) : null;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      try {
        if (typeof cur.getBoundingClientRect === 'function' && isValidSidebarRect(cur.getBoundingClientRect())) {
          return cur;
        }
      } catch {
        // 忽略测量异常
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function computeSidebarRightPx() {
    if (typeof window === 'undefined') return 260;
    try {
      const outer = findSidebarOuterContainer();
      if (outer && typeof outer.getBoundingClientRect === 'function') {
        const rect = outer.getBoundingClientRect();
        if (rect && rect.right > 0) return Math.round(rect.right);
      }
      if (navLinkEl && typeof navLinkEl.getBoundingClientRect === 'function') {
        const r = navLinkEl.getBoundingClientRect();
        if (r.right >= 140 && r.right <= SIDEBAR_MAX_WIDTH_PX) return Math.round(r.right + 12);
      }
    } catch {
      // 忽略测量异常
    }
    return 260;
  }

  function detachSidebarResizeObserver() {
    if (sidebarResizeObserver && typeof sidebarResizeObserver.disconnect === 'function') {
      try {
        sidebarResizeObserver.disconnect();
      } catch {
        // 忽略断开异常
      }
    }
    sidebarResizeObserver = null;
    observedSidebarEl = null;
  }

  function syncSidebarResizeObserver() {
    if (disposed || typeof ResizeObserver !== 'function') {
      detachSidebarResizeObserver();
      return;
    }
    const target =
      findSidebarOuterContainer() ||
      (typeof document !== 'undefined' && typeof document.querySelector === 'function'
        ? document.querySelector(NAV_CONTAINER_SELECTOR)
        : null);
    if (!target) {
      detachSidebarResizeObserver();
      return;
    }
    if (observedSidebarEl === target && sidebarResizeObserver) return;
    detachSidebarResizeObserver();
    try {
      sidebarResizeObserver = new ResizeObserver(() => {
        if (disposed) return;
        if (fallbackOpen) {
          updateOverlayBounds();
        }
        if (routePageEl) {
          updateRoutePageBounds();
        }
      });
      sidebarResizeObserver.observe(target);
      observedSidebarEl = target;
    } catch {
      detachSidebarResizeObserver();
    }
  }

  function updateOverlayBounds() {
    if (!overlayHostEl || !overlayHostEl.style) return;
    overlayHostEl.style.left = computeSidebarRightPx() + 'px';
  }

  function closeFallbackOverlay() {
    if (!fallbackOpen && !overlayHostEl) return;
    fallbackOpen = false;
    if (mountedPanel && overlayHostEl) {
      const inst = mountedPanel;
      mountedPanel = null;
      try {
        inst.unmount();
      } catch {
        // 忽略卸载异常
      }
    }
    if (overlayHostEl && typeof overlayHostEl.remove === 'function') {
      overlayHostEl.remove();
    }
    overlayHostEl = null;
    syncNavActiveClass();
  }

  function openFallbackOverlay() {
    if (disposed || typeof document === 'undefined' || !document.body) return;
    if (fallbackOpen && overlayHostEl && overlayHostEl.isConnected) {
      updateOverlayBounds();
      syncNavActiveClass();
      return;
    }
    closeFallbackOverlay();
    ensureNavStyleInjected();
    overlayHostEl = document.createElement('div');
    overlayHostEl.className = 'tg-nav-overlay';
    overlayHostEl.setAttribute(ROOT_ATTR, OVERLAY_ROOT_VALUE);
    overlayHostEl.setAttribute('data-testid', 'tiangong-fallback-overlay');
    updateOverlayBounds();
    document.body.appendChild(overlayHostEl);
    fallbackOpen = true;
    mountPanelInto(overlayHostEl);
    syncNavActiveClass();
  }

  function isPanelActive() {
    if (fallbackOpen && overlayHostEl && overlayHostEl.isConnected) return true;
    return typeof location !== 'undefined' && location.pathname === ROUTE_PATH;
  }

  function syncNavActiveClass() {
    if (!navLinkEl) return;
    const active = isPanelActive();
    navLinkEl.className =
      'tg-nav-link flex w-full shrink-0 items-center justify-start h-8 min-w-0 gap-2 px-2.5 py-1.5 rounded-lg text-foreground hover:bg-sidebar-muted transition-colors duration-150' +
      (active ? ' bg-sidebar-muted font-medium' : ' font-normal');
    if (active) {
      navLinkEl.setAttribute('aria-current', 'page');
    } else {
      navLinkEl.removeAttribute('aria-current');
    }
  }

  function openPanel() {
    if (disposed) return;
    if (!routeInstalled) {
      tryInstallNativeRoute();
    }
    const router = routeInstalled ? findHostRouter() : null;
    if (routeInstalled && router && typeof router.navigate === 'function') {
      closeFallbackOverlay();
      void Promise.resolve(router.navigate({ to: ROUTE_PATH }))
        .then(() => {
          syncNavActiveClass();
        })
        .catch(() => {
          openFallbackOverlay();
        });
      return;
    }
    openFallbackOverlay();
  }

  function buildSidebarLink() {
    const link = document.createElement('a');
    link.setAttribute('href', ROUTE_PATH);
    link.setAttribute(ROOT_ATTR, NAV_ROOT_VALUE);
    link.setAttribute('data-testid', NAV_TESTID);

    const iconWrap = document.createElement('span');
    iconWrap.className = 'tg-nav-icon';
    iconWrap.setAttribute('aria-hidden', 'true');
    if (LOGO_AST) {
      appendAstNode(iconWrap, LOGO_AST, document, true);
    }
    link.appendChild(iconWrap);

    const label = document.createElement('span');
    label.className = 'tg-nav-label truncate';
    label.textContent = '天工';
    link.appendChild(label);

    const remBadge = document.createElement('span');
    remBadge.className = 'tg-nav-reminder-badge';
    remBadge.setAttribute('data-testid', 'tiangong-sidebar-reminder-badge');
    remBadge.setAttribute('hidden', '');
    link.appendChild(remBadge);
    navReminderBadgeEl = remBadge;
    if (reminderUnreadCount > 0) {
      updateSidebarReminderBadge(reminderUnreadCount);
    }

    const pill = document.createElement('span');
    pill.className = 'tg-nav-update-pill';
    pill.setAttribute('data-testid', 'tiangong-sidebar-update-badge');
    pill.setAttribute('hidden', '');
    link.appendChild(pill);
    navUpdatePillEl = pill;

    link.addEventListener('click', (event) => {
      if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey && event.button === 0) {
        event.preventDefault();
        openPanel();
      }
    });

    navLinkEl = link;
    if (hasAvailableUpdate) {
      updateSidebarBadge({ status: 'available', latestVersion: latestUpdateVersion });
    }
    syncNavActiveClass();
    return link;
  }

  function isHorizontalFlexRow(el) {
    if (!el) return false;
    if (typeof getComputedStyle === 'function') {
      try {
        const cs = getComputedStyle(el);
        if (cs) {
          const disp = String(cs.display || '').toLowerCase();
          const dir = String(cs.flexDirection || '').toLowerCase();
          if (disp === 'flex' || disp === 'inline-flex') {
            return dir === '' || dir === 'row' || dir === 'row-reverse';
          }
          if (disp && disp !== 'contents') {
            return false;
          }
        }
      } catch {
        // 忽略样式计算异常，退回类名判断
      }
    }
    const cls = typeof el.className === 'string' ? el.className : '';
    if (!cls) return false;
    const tokens = cls.trim().split(/\s+/);
    const hasFlex = tokens.includes('flex') || tokens.includes('inline-flex');
    const hasCol = tokens.includes('flex-col') || tokens.includes('flex-col-reverse');
    return hasFlex && !hasCol;
  }

  function resolveSidebarMountTarget() {
    const customizations = findSidebarAnchor();
    const navContainer = document.querySelector(NAV_CONTAINER_SELECTOR);

    // 优先挂载在竖向导航列表容器内：兼容 v2.39+ Plugins 分区与 [data-testid="plugins-button"]，
    // 若宿主将锚点包进横向行容器（如 group/plugin-row），则向上回溯到 navContainer 的直接子行节点，插在其正下方保持独立整行竖向排列。
    if (navContainer) {
      if (customizations) {
        let rowAnchor = customizations;
        let steps = 0;
        while (rowAnchor && rowAnchor.parentElement && rowAnchor.parentElement !== navContainer && steps < 8) {
          rowAnchor = rowAnchor.parentElement;
          steps += 1;
        }
        if (rowAnchor && rowAnchor.parentElement === navContainer) {
          return { targetParent: navContainer, anchorItem: rowAnchor };
        }
      }
      return { targetParent: navContainer, anchorItem: null };
    }

    // 兜底：若未找到 navContainer，当锚点的父级为横向 flex 行时向上跳出到竖向列表容器
    if (customizations && customizations.parentElement) {
      let rowAnchor = customizations;
      let parent = customizations.parentElement;
      let steps = 0;
      while (
        parent &&
        parent !== document.body &&
        parent !== document.documentElement &&
        isHorizontalFlexRow(parent) &&
        parent.parentElement &&
        parent.parentElement !== document.body &&
        parent.parentElement !== document.documentElement &&
        steps < 4
      ) {
        rowAnchor = parent;
        parent = parent.parentElement;
        steps += 1;
      }
      return { targetParent: parent, anchorItem: rowAnchor };
    }

    return { targetParent: null, anchorItem: null };
  }

  function syncSidebarAndRoute() {
    if (disposed || typeof document === 'undefined' || typeof document.querySelector !== 'function') return;

    const currentPath = typeof location !== 'undefined' ? String(location.pathname || '') : '';
    if (currentPath !== lastPath) {
      lastPath = currentPath;
      if (fallbackOpen && currentPath !== ROUTE_PATH) {
        closeFallbackOverlay();
      }
    }

    ensureNavStyleInjected();
    if (!routeInstalled) {
      tryInstallNativeRoute();
    }

    const { targetParent, anchorItem } = resolveSidebarMountTarget();
    if (!targetParent) return;

    if (!navLinkEl) {
      const existing = document.querySelector('[' + ROOT_ATTR + '="' + NAV_ROOT_VALUE + '"]');
      if (existing && typeof existing.remove === 'function') {
        existing.remove();
      }
      buildSidebarLink();
    }

    // 仅当尚未挂载到目标竖向容器时插入，绝不与同容器内其他插件反复抢占 nextSibling
    if (navLinkEl.parentNode !== targetParent) {
      if (anchorItem && anchorItem.parentElement === targetParent) {
        targetParent.insertBefore(navLinkEl, anchorItem.nextSibling || null);
      } else {
        targetParent.appendChild(navLinkEl);
      }
    }

    syncNavActiveClass();
    syncMountedPrivacy();
    syncSidebarResizeObserver();
    if (fallbackOpen) {
      updateOverlayBounds();
    }
  }

  function onWindowStorage() {
    if (disposed) return;
    syncMountedPrivacy();
  }

  function onWindowKeyDown(event) {
    if (disposed || !fallbackOpen || !event || event.key !== 'Escape' || event.defaultPrevented === true) return;
    if (releaseNotesModal.isOpen()) {
      return;
    }
    if (mountedPanel && typeof mountedPanel.hasOpenDialog === 'function' && mountedPanel.hasOpenDialog()) {
      return;
    }
    if (typeof document !== 'undefined' && typeof document.querySelector === 'function' && document.querySelector('[data-tiangong-root="dev-servers-modal"]')) {
      return;
    }
    if (hasAnyOpenNativeDialog(typeof document !== 'undefined' ? document : null)) {
      return;
    }
    closeFallbackOverlay();
    if (typeof event.preventDefault === 'function') event.preventDefault();
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
  }

  function onDocumentClickCapture(event) {
    if (disposed || !fallbackOpen || !event || !event.target) return;
    const target = event.target;
    if (overlayHostEl && typeof overlayHostEl.contains === 'function' && overlayHostEl.contains(target)) {
      return;
    }
    if (navLinkEl && typeof navLinkEl.contains === 'function' && navLinkEl.contains(target)) {
      return;
    }
    const anchor = typeof target.closest === 'function' ? target.closest('a[href]') : null;
    if (anchor) {
      closeFallbackOverlay();
    }
  }

  function onWindowResize() {
    if (fallbackOpen) {
      updateOverlayBounds();
    }
    if (routePageEl) {
      updateRoutePageBounds();
    }
  }

  function disposeSidebarPanel() {
    if (disposed) return;
    disposed = true;

    cancelPendingInitialBadgeFetch();
    overviewSnapshotStore.clear();
    rememberedDefaultOverviewRange = null;
    lastQuotaAccountEmail = '';
    receivedUpdateStateSignal = false;
    receivedReminderSignal = false;
    receivedSettingsSignal = false;
    detachSidebarResizeObserver();
    if (themeObserver && typeof themeObserver.disconnect === 'function') {
      try {
        themeObserver.disconnect();
      } catch {
        // 忽略断开异常
      }
      themeObserver = null;
    }
    if (mediaQueryList && mediaQueryListener && typeof mediaQueryList.removeEventListener === 'function') {
      try {
        mediaQueryList.removeEventListener('change', mediaQueryListener);
      } catch {
        // 忽略移除异常
      }
    }
    mediaQueryList = null;
    mediaQueryListener = null;

    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('keydown', onWindowKeyDown, true);
      window.removeEventListener('resize', onWindowResize);
      window.removeEventListener('storage', onWindowStorage);
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('click', onDocumentClickCapture, true);
    }

    closeFallbackOverlay();
    clearDeferredWhatsNew();
    releaseNotesModal.dispose();

    if (typeof unsubHostEvents === 'function') {
      try {
        unsubHostEvents();
      } catch {
        // 忽略退订异常
      }
      unsubHostEvents = null;
    }

    if (mountedPanel) {
      const inst = mountedPanel;
      mountedPanel = null;
      try {
        inst.unmount();
      } catch {
        // 忽略卸载异常
      }
    }

    if (navLinkEl && typeof navLinkEl.remove === 'function') {
      navLinkEl.remove();
    }
    navLinkEl = null;
    navUpdatePillEl = null;
    navReminderBadgeEl = null;

    if (navStyleEl && typeof navStyleEl.remove === 'function') {
      navStyleEl.remove();
    }
    navStyleEl = null;

    if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
      for (const node of document.querySelectorAll(
        '[' + ROOT_ATTR + '="' + NAV_ROOT_VALUE + '"], [' + ROOT_ATTR + '="' + OVERLAY_ROOT_VALUE + '"], style[' + STYLE_ATTR + '="sidebar-nav"]'
      )) {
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

    if (native.panel && native.panel.version === VERSION) {
      native.panel.active = false;
      delete native.panel;
    }
  }

  const nativeUnsubs = [];
  function trackNativeUnsub(unsub) {
    if (typeof unsub === 'function') nativeUnsubs.push(unsub);
  }

  if (typeof native.registerCleanup === 'function') {
    trackNativeUnsub(native.registerCleanup(disposeSidebarPanel));
  }
  if (typeof native.registerOwnNode === 'function') {
    trackNativeUnsub(native.registerOwnNode(() => navLinkEl));
    trackNativeUnsub(native.registerOwnNode(() => navStyleEl));
    trackNativeUnsub(native.registerOwnNode(() => overlayHostEl));
    trackNativeUnsub(native.registerOwnNode(() => routePageEl));
    trackNativeUnsub(native.registerOwnNode(() => releaseNotesModal.getHostElement()));
  }
  if (typeof native.registerSync === 'function') {
    trackNativeUnsub(native.registerSync(syncSidebarAndRoute));
  }
  if (typeof native.onEvent === 'function') {
    unsubHostEvents = native.onEvent((eventName, payload) => {
      if (disposed) return;
      const name =
        typeof eventName === 'string'
          ? eventName
          : (eventName && typeof eventName === 'object' ? eventName.event : '');
      const data =
        typeof eventName === 'string'
          ? payload
          : (eventName && typeof eventName === 'object' ? eventName.payload : null);
      if (name === 'quota-updated') {
        syncObservedAccountEmail(data?.accountEmail);
        if (mountedPanel && typeof mountedPanel.updateQuota === 'function') {
          mountedPanel.updateQuota(data || null);
        }
        return;
      }
      if (name === 'settings-changed') {
        // getClientPublicSettings() 广播扁平 insights 字段，兼容 modules.insights 嵌套结构
        const savedRange = data?.insights?.defaultOverviewRange ?? data?.modules?.insights?.defaultOverviewRange;
        if (typeof savedRange === 'string' && savedRange) {
          receivedSettingsSignal = true;
          rememberedDefaultOverviewRange = savedRange;
        }
        return;
      }
      if (name === 'cache-stats-updated') {
        if (mountedPanel && typeof mountedPanel.updateCacheStats === 'function') {
          mountedPanel.updateCacheStats(data || null);
        }
        return;
      }
      if (name === 'insights-updated' || name === 'blueprint-cycle-changed') {
        overviewSnapshotStore.markAllStale();
        if (mountedPanel && typeof mountedPanel.notifyInsightsUpdated === 'function') {
          mountedPanel.notifyInsightsUpdated();
        }
        return;
      }
      if (name === 'update-state-changed') {
        const nextState = data && typeof data === 'object' && 'updateState' in data ? data.updateState : data;
        handleUpdateStateSignal(nextState);
        return;
      }
      if (name === 'reminder') {
        receivedReminderSignal = true;
        const countFromPayload = data && typeof data === 'object' && typeof data.unreadCount === 'number'
          ? data.unreadCount
          : (reminderUnreadCount + 1);
        updateSidebarReminderBadge(countFromPayload);
        if (mountedPanel && typeof mountedPanel.handleReminder === 'function') {
          mountedPanel.handleReminder(data || null);
        }
        return;
      }
      if (name === 'reminder-cleared') {
        receivedReminderSignal = true;
        const nextCount = data && typeof data === 'object' && typeof data.unreadCount === 'number'
          ? data.unreadCount
          : 0;
        updateSidebarReminderBadge(nextCount);
        if (mountedPanel && typeof mountedPanel.handleReminderCleared === 'function') {
          mountedPanel.handleReminderCleared(data || null);
        }
        return;
      }
      if (name === 'silent-mode-changed') {
        if (mountedPanel && typeof mountedPanel.updateSilentMode === 'function') {
          mountedPanel.updateSilentMode(data || null);
        }
        return;
      }
      if (name === 'evolution-updated') {
        if (mountedPanel && typeof mountedPanel.notifyEvolutionUpdated === 'function') {
          mountedPanel.notifyEvolutionUpdated(data || null);
        }
        return;
      }
      if (name === 'policy-updated') {
        if (mountedPanel && typeof mountedPanel.notifyPolicyUpdated === 'function') {
          mountedPanel.notifyPolicyUpdated(data || null);
        }
        return;
      }
      if (name === 'session-search-updated') {
        if (mountedPanel && typeof mountedPanel.notifySessionSearchUpdated === 'function') {
          mountedPanel.notifySessionSearchUpdated();
        }
      }
    });
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', onWindowKeyDown, true);
    window.addEventListener('resize', onWindowResize);
    window.addEventListener('storage', onWindowStorage);
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('click', onDocumentClickCapture, true);
  }

  if (typeof MutationObserver === 'function' && typeof document !== 'undefined' && (document.documentElement || document.body)) {
    themeObserver = new MutationObserver(() => {
      syncMountedTheme();
    });
    const themeOpts = {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme']
    };
    if (document.documentElement) {
      themeObserver.observe(document.documentElement, themeOpts);
    }
    if (document.body) {
      themeObserver.observe(document.body, themeOpts);
    }
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      mediaQueryList = window.matchMedia('(prefers-color-scheme: dark)');
      mediaQueryListener = () => syncMountedTheme();
      if (typeof mediaQueryList.addEventListener === 'function') {
        mediaQueryList.addEventListener('change', mediaQueryListener);
      }
    } catch {
      // 忽略媒体查询异常
    }
  }

  native.panel = {
    version: VERSION,
    active: true,
    open: openPanel,
    close: closeFallbackOverlay,
    isOpen: isPanelActive,
    openReleaseNotes: (opts) => releaseNotesModal.open({ mode: 'history', ...(opts || {}) }),
    getMode: () => (routeInstalled ? 'native-route' : 'fallback-overlay'),
    syncSidebar: syncSidebarAndRoute,
    dispose: disposeSidebarPanel
  };

  syncSidebarAndRoute();

  // 入口渲染完成后短暂让出主线程即拉取本地缓存更新与提醒状态（零公网请求，且不覆盖后到的实时事件）
  const fetchInitialBadgeState = () => {
    updateBadgeTimer = null;
    updateBadgeIdleId = null;
    if (disposed || mountedPanel) return;
    void native.callHost('panel.getState', {}).then((res) => {
      if (disposed || !res) return;
      const savedRange = res?.settings?.modules?.insights?.defaultOverviewRange;
      if (!receivedSettingsSignal && typeof savedRange === 'string' && savedRange) {
        rememberedDefaultOverviewRange = savedRange;
      }
      syncObservedAccountEmail(res?.quota?.accountEmail);
      if (res.updateState && !receivedUpdateStateSignal) {
        handleUpdateStateSignal(res.updateState, { fromInitialPoll: true });
      }
      if (!receivedReminderSignal && res.reminders && typeof res.reminders.unreadCount === 'number') {
        updateSidebarReminderBadge(res.reminders.unreadCount);
      }
    }).catch(() => {});
  };
  if (typeof requestIdleCallback === 'function') {
    updateBadgeIdleId = requestIdleCallback(fetchInitialBadgeState, { timeout: 250 });
  } else {
    updateBadgeTimer = setTimeout(fetchInitialBadgeState, 120);
    if (updateBadgeTimer && typeof updateBadgeTimer.unref === 'function') {
      updateBadgeTimer.unref();
    }
  }
})();
