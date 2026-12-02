import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import * as esbuild from 'esbuild';
import { buildInjectionScript } from '../src/sidecar/cdp-bridge.mjs';

const ROOT_DIR = new URL('..', import.meta.url);

function decodeJsUnicodeEscapes(text) {
  return String(text || '')
    .replace(/\\u\{([0-9a-fA-F]+)\}/g, (match, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    })
    .replace(/\\u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fA-F]{2})/g, (_m, hi, lo) => {
      const code = ((Number.parseInt(hi, 16) - 0xd800) << 10) + (Number.parseInt(lo, 16) - 0xdc00) + 0x10000;
      return String.fromCodePoint(code);
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCodePoint(Number.parseInt(hex, 16)));
}

async function buildSessionTabsBundleInMemory() {
  const pkgMeta = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const pkgVersion = String(pkgMeta.version || '0.8.0').trim();
  const cssText = readFileSync(new URL('../src/ui/session-views.css', import.meta.url), 'utf8');
  const rawSvg = readFileSync(new URL('../assets/logo.svg', import.meta.url), 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/\s+class\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\s+stroke\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/<svg\b([^>]*)>/i, (_m, attrs) => `<svg${attrs} stroke="currentColor">`);

  const logoAst = ['svg', { viewBox: '0 0 128 128', fill: 'none', stroke: 'currentColor', 'stroke-width': '12' }, []];
  assert.ok(rawSvg.includes('currentColor'));

  const result = await esbuild.build({
    entryPoints: [join(ROOT_DIR.pathname.replace(/^\/([A-Za-z]:)/, '$1'), 'src/sidecar/session-tabs.js')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    define: {
      __TIANGONG_VERSION__: JSON.stringify(pkgVersion),
      __TIANGONG_LOGO_AST__: JSON.stringify(logoAst),
      __TIANGONG_SESSION_VIEWS_CSS__: JSON.stringify(cssText)
    },
    write: false,
    minify: true
  });
  return result.outputFiles[0].text;
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('等待条件超时');
}

function createSessionTabsMockDom({
  pathname = '/c/conv-a',
  title = 'Antigravity',
  workspaceUri = 'file:///D:/Demo%20Workspace',
  withTitlebarAnchor = true,
  withOverviewHost = true,
  overviewInsideHost = true
} = {}) {
  let documentObj = null;

  class MockNode {
    constructor(tagName) {
      this.tagName = String(tagName || '').toUpperCase();
      this.nodeType = this.tagName === '#TEXT' ? 3 : 1;
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this.style = {};
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.type = '';
      this.placeholder = '';
      this.title = '';
      this.naturalWidth = 0;
      this.naturalHeight = 0;
      this.scrollHeight = 400;
      this.scrollTop = 0;
      this.clientHeight = 300;
      this._textContent = '';
      this.shadowRoot = null;
      this.ownerDocument = null;
      this.dataset = new Proxy({}, {
        get: (_t, prop) => {
          const key = `data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
          return this.attributes.get(key);
        },
        set: (_t, prop, val) => {
          const key = `data-${String(prop).replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
          this.attributes.set(key, String(val));
          return true;
        }
      });
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) if (n) set.add(n);
          this.className = [...set].join(' ');
        },
        remove: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) set.delete(n);
          this.className = [...set].join(' ');
        },
        contains: (n) => this.className.split(/\s+/).filter(Boolean).includes(n),
        toggle: (n, force) => {
          const has = this.classList.contains(n);
          const next = force === undefined ? !has : Boolean(force);
          if (next) this.classList.add(n);
          else this.classList.remove(n);
          return next;
        }
      };
    }
    get childNodes() {
      return this.children;
    }
    get id() {
      return this.attributes.get('id') || '';
    }
    set id(v) {
      this.attributes.set('id', String(v || ''));
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null;
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === documentElement) return true;
        cur = cur.parentNode || cur.host || null;
      }
      return false;
    }
    get className() {
      return this.attributes.get('class') || '';
    }
    set className(v) {
      this.attributes.set('class', String(v || ''));
    }
    get textContent() {
      if (this.children.length === 0) return this._textContent;
      return this._textContent + this.children.map((c) => c.textContent).join('');
    }
    set textContent(v) {
      this.children = [];
      this._textContent = String(v ?? '');
    }
    get firstChild() {
      return this.children[0] || null;
    }
    get firstElementChild() {
      return this.children.find((c) => c.nodeType === 1) || null;
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'type') this.type = String(v);
      if (k === 'value') this.value = String(v);
      if (k === 'placeholder') this.placeholder = String(v);
      if (k === 'disabled') this.disabled = true;
      if (k === 'hidden') this.hidden = true;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === 'disabled') this.disabled = false;
      if (k === 'hidden') this.hidden = false;
    }
    hasAttribute(k) {
      return this.attributes.has(k);
    }
    toggleAttribute(k, force) {
      const has = this.attributes.has(k);
      const next = force === undefined ? !has : Boolean(force);
      if (next) this.setAttribute(k, '');
      else this.removeAttribute(k);
      return next;
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    attachShadow() {
      const sr = new MockNode('#SHADOW');
      sr.host = this;
      sr.ownerDocument = documentObj;
      sr.getElementById = (id) => sr.querySelector(`#${id}`);
      this.shadowRoot = sr;
      return sr;
    }
    focus() {}
    select() {}
    scrollIntoView() {}
    getBoundingClientRect() {
      return this._rect || { left: 248, top: 44, right: 1200, bottom: 800, width: 952, height: 756 };
    }
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode || null;
      }
      return false;
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.nodeType === 1 && cur.matchesSelector(sel)) return cur;
        cur = cur.parentNode || null;
      }
      return null;
    }
    appendChild(child) {
      if (child.tagName === '#FRAGMENT') {
        const moved = [...child.children];
        child.children = [];
        for (const c of moved) this.appendChild(c);
        return child;
      }
      if (child.parentNode) child.remove();
      child.parentNode = this;
      child.ownerDocument = documentObj;
      this.children.push(child);
      return child;
    }
    insertBefore(child, refNode) {
      if (!refNode) return this.appendChild(child);
      if (child.parentNode) child.remove();
      const idx = this.children.indexOf(refNode);
      if (idx < 0) return this.appendChild(child);
      child.parentNode = this;
      child.ownerDocument = documentObj;
      this.children.splice(idx, 0, child);
      return child;
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children = [];
      for (const n of nodes) this.appendChild(n);
    }
    remove() {
      if (this.parentNode) {
        this.parentNode.removeChild(this);
      }
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    click() {
      for (const fn of this.listeners.get('click') || []) {
        fn({ target: this, button: 0, preventDefault() {}, stopPropagation() {} });
      }
    }
    matchesSelector(sel) {
      if (this.nodeType !== 1) return false;
      const s = sel.trim();
      if (s.startsWith('#')) return this.getAttribute('id') === s.slice(1);
      if (s.startsWith('.')) return this.classList.contains(s.slice(1));
      const tagMatch = s.match(/^([a-zA-Z0-9_-]*)/);
      const tag = tagMatch ? tagMatch[1] : '';
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      let rest = s.slice(tag.length);
      if (!rest) return Boolean(tag);
      while (rest.length > 0) {
        if (rest.startsWith('.')) {
          const cm = rest.match(/^\.([a-zA-Z0-9_-]+)/);
          if (!cm || !this.classList.contains(cm[1])) return false;
          rest = rest.slice(cm[0].length);
          continue;
        }
        const am = rest.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/);
        if (!am) return false;
        const [, attr, val] = am;
        if (val === undefined) {
          if (!this.hasAttribute(attr)) return false;
        } else if (this.getAttribute(attr) !== val) {
          return false;
        }
        rest = rest.slice(am[0].length);
      }
      return true;
    }
    querySelectorAll(selector) {
      const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
      const found = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (c.nodeType === 1 && parts.some((p) => c.matchesSelector(p))) {
            found.push(c);
          }
          walk(c);
        }
      };
      walk(this);
      return found;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const head = new MockNode('head');
  const body = new MockNode('body');
  const documentElement = new MockNode('html');
  documentElement.appendChild(head);
  documentElement.appendChild(body);

  const rootEl = new MockNode('div');
  rootEl.setAttribute('id', 'root');

  const sidebarNav = new MockNode('nav');
  sidebarNav.setAttribute('data-testid', 'sidebar-navigation-items');
  sidebarNav._rect = { left: 0, top: 0, right: 248, bottom: 800, width: 248, height: 800 };
  const customizationsLink = new MockNode('a');
  customizationsLink.setAttribute('href', '/customizations');
  customizationsLink.textContent = '自定义';
  sidebarNav.appendChild(customizationsLink);
  rootEl.appendChild(sidebarNav);

  let titlebarContainer = null;
  let titlebarMoreBtn = null;
  if (withTitlebarAnchor) {
    titlebarContainer = new MockNode('div');
    titlebarContainer.setAttribute('data-testid', 'titlebar-actions');
    titlebarContainer._rect = { left: 260, top: 0, right: 1200, bottom: 40, width: 940, height: 40 };
    titlebarMoreBtn = new MockNode('button');
    titlebarMoreBtn.setAttribute('data-testid', 'titlebar-more-actions');
    titlebarMoreBtn._rect = { left: 1120, top: 6, right: 1152, bottom: 34, width: 32, height: 28 };
    titlebarMoreBtn.textContent = '更多';
    titlebarContainer.appendChild(titlebarMoreBtn);
    rootEl.appendChild(titlebarContainer);
  }

  const overviewPanel = new MockNode('div');
  overviewPanel.setAttribute('data-testid', 'overview-panel');
  overviewPanel._rect = { left: 960, top: 40, right: 1280, bottom: 800, width: 320, height: 760 };
  const otherPluginSection = new MockNode('section');
  otherPluginSection.setAttribute('data-existing-sibling', 'keep-me');
  otherPluginSection.textContent = '其他区块';
  overviewPanel.appendChild(otherPluginSection);

  const chatPane = new MockNode('div');
  chatPane.setAttribute('data-testid', 'chat-main-pane');
  chatPane._rect = { left: 248, top: 40, right: 960, bottom: 800, width: 712, height: 760 };
  const messageList = new MockNode('div');
  messageList.setAttribute('data-testid', 'message-list');
  messageList.scrollTop = 432;
  const msg1 = new MockNode('div');
  msg1.setAttribute('data-testid', 'user-input-step');
  msg1.textContent = '第一条用户消息';
  const msg2 = new MockNode('div');
  msg2.setAttribute('data-testid', 'agent-response');
  msg2.textContent = '正在流式输出的模型回复';
  messageList.appendChild(msg1);
  messageList.appendChild(msg2);
  const composer = new MockNode('textarea');
  composer.setAttribute('aria-label', 'Message input');
  composer.value = '未发送草稿内容';
  chatPane.appendChild(messageList);
  chatPane.appendChild(composer);

  let overviewPanelHost = null;
  if (withOverviewHost) {
    overviewPanelHost = new MockNode('div');
    overviewPanelHost.setAttribute('data-testid', 'overview-panel-host');
    overviewPanelHost._rect = { left: 248, top: 40, right: 1280, bottom: 800, width: 1032, height: 760 };
    overviewPanelHost.appendChild(chatPane);
    if (overviewInsideHost) {
      overviewPanelHost.appendChild(overviewPanel);
    } else {
      rootEl.appendChild(overviewPanel);
    }
    rootEl.appendChild(overviewPanelHost);
  } else {
    rootEl.appendChild(chatPane);
    rootEl.appendChild(overviewPanel);
  }

  body.appendChild(rootEl);

  const convId = pathname.replace(/^\/c\//, '');
  let summariesState = {
    [convId]: {
      title: '测试主会话',
      status: 1,
      stepCount: 8,
      trajectoryMetadata: {
        workspaces: workspaceUri ? [{ workspaceFolderAbsoluteUri: workspaceUri }] : []
      }
    }
  };
  const subscribers = new Set();
  const mockStore = {
    getState: () => ({
      trajectorySummaries: {
        summaries: summariesState
      }
    }),
    subscribe: (fn) => {
      subscribers.add(fn);
      return () => {
        subscribers.delete(fn);
      };
    }
  };

  const navigated = [];
  const mockRouter = {
    routesById: {},
    buildRouteTree() {},
    navigate(opts) {
      navigated.push(opts);
      locationObj.pathname = opts.to;
      return Promise.resolve();
    }
  };

  // 构建标准 React tag===10 Context Provider Fiber 链
  const routerFiber = {
    tag: 10,
    memoizedProps: { value: mockRouter },
    return: null
  };
  const storeFiber = {
    tag: 10,
    memoizedProps: { value: { store: mockStore } },
    return: routerFiber
  };
  const leafFiber = {
    tag: 5,
    memoizedProps: {},
    return: storeFiber
  };
  composer.__reactFiber$test = leafFiber;
  customizationsLink.__reactFiber$test = leafFiber;
  rootEl.__reactFiber$test = leafFiber;

  const storage = new Map();
  const winListeners = new Map();
  const docListeners = new Map();
  const clipboardWrites = [];
  const locationObj = { pathname };
  const origPushState = (_s, _t, url) => {
    if (typeof url === 'string' && url) locationObj.pathname = url;
  };
  const origReplaceState = (_s, _t, url) => {
    if (typeof url === 'string' && url) locationObj.pathname = url;
  };

  documentObj = {
    title,
    hidden: false,
    head,
    body,
    documentElement,
    createElement: (tag) => {
      const n = new MockNode(tag);
      n.ownerDocument = documentObj;
      return n;
    },
    createElementNS: (_ns, tag) => {
      const n = new MockNode(tag);
      n.ownerDocument = documentObj;
      return n;
    },
    createTextNode: (text) => {
      const n = new MockNode('#TEXT');
      n._textContent = String(text ?? '');
      n.ownerDocument = documentObj;
      return n;
    },
    createDocumentFragment: () => new MockNode('#FRAGMENT'),
    getElementById: (id) => documentElement.querySelector(`#${id}`),
    querySelector: (sel) => documentElement.querySelector(sel),
    querySelectorAll: (sel) => documentElement.querySelectorAll(sel),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      docListeners.get(type)?.delete(fn);
    }
  };

  for (const node of [
    documentElement,
    head,
    body,
    rootEl,
    sidebarNav,
    customizationsLink,
    titlebarContainer,
    titlebarMoreBtn,
    overviewPanel,
    otherPluginSection,
    chatPane,
    messageList,
    msg1,
    msg2,
    composer,
    overviewPanelHost
  ]) {
    if (node) node.ownerDocument = documentObj;
  }

  const historyObj = {
    pushState: origPushState,
    replaceState: origReplaceState
  };

  let prefersDark = false;
  const mediaListeners = new Set();
  const windowObj = {
    innerWidth: 1280,
    innerHeight: 800,
    matchMedia: (query) => ({
      matches: query.includes('dark') ? prefersDark : false,
      addEventListener: (_type, fn) => { mediaListeners.add(fn); },
      removeEventListener: (_type, fn) => { mediaListeners.delete(fn); }
    }),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      winListeners.get(type)?.delete(fn);
    }
  };

  const observers = [];
  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      observers.push(this);
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
  }

  return {
    documentObj,
    documentElement,
    windowObj,
    historyObj,
    locationObj,
    head,
    body,
    rootEl,
    titlebarContainer,
    titlebarMoreBtn,
    overviewPanelHost,
    overviewPanel,
    otherPluginSection,
    chatPane,
    messageList,
    msg1,
    msg2,
    composer,
    navigated,
    clipboardWrites,
    subscribers,
    winListeners,
    docListeners,
    observers,
    mediaListeners,
    setPrefersDark: (next) => {
      prefersDark = Boolean(next);
      for (const fn of [...mediaListeners]) fn({ matches: prefersDark });
    },
    clearHostRouter: () => {
      storeFiber.return = null;
    },
    navigatorObj: {
      clipboard: {
        writeText: (text) => {
          clipboardWrites.push(text);
          return Promise.resolve();
        }
      }
    },
    localStorageObj: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)); }
    },
    MutationObserver: MockMutationObserver,
    setSummaries: (next) => {
      summariesState = next;
      for (const fn of [...subscribers]) fn();
    },
    triggerMutations: (records) => {
      for (const obs of observers) {
        if (!obs.disconnected) obs.cb(records);
      }
    }
  };
}

function createMockSessionResponse(conversationId) {
  return {
    schemaVersion: 1,
    found: true,
    meta: {
      conversationId,
      title: '上下文洞察会话',
      workspaceName: 'Demo Workspace',
      workspacePath: 'D:/Demo Workspace',
      workspaceUris: ['file:///D:/Demo%20Workspace'],
      model: 'gemini-4-neon-xhigh',
      modelLabel: 'Gemini 4 Neon',
      status: 'CASCADE_RUN_STATUS_IDLE',
      isRunning: false,
      isChild: false,
      agentName: '',
      parentConversationId: '',
      createdAtMs: 1700000000000,
      lastActiveMs: 1700000120000,
      childCount: 2
    },
    stats: {
      turnsCount: 2,
      generationsCount: 2,
      stepsCount: 4,
      estimatedCostUsd: 0.042,
      costBreakdown: { inputUsd: 0.01, cacheUsd: 0.012, outputUsd: 0.02, totalUsd: 0.042 },
      totalInputTokens: 84000,
      uncachedInputTokens: 14000,
      cacheReadTokens: 70000,
      outputTokens: 3200,
      thinkingTokens: 1200,
      answerTokens: 2000,
      cacheHitRatePct: 83.3,
      unexpectedDrops: 1,
      unexpectedWasteUsd: 0.015,
      totalDurationMs: 12000,
      modelDurationMs: 8000,
      toolDurationMs: 4000,
      avgTtftMs: 520,
      avgStreamingMs: 3480
    },
    composition: {
      authoritativeUsedTokens: 42000,
      contextMaxTokens: 100000,
      fillPct: 42.0,
      staticPrefixTotalTokens: 12000,
      localPrefixTokens: 3000,
      hostPrefixTokens: 9000,
      segments: [
        { key: 'prefixLocal', label: '本机规则与插件前缀', tone: 'indigo', tokens: 3000, sharePct: 3.0, estimated: true },
        { key: 'prefixHost', label: '宿主内置底座', tone: 'slate', tokens: 9000, sharePct: 9.0, estimated: true },
        { key: 'user', label: '用户消息', tone: 'blue', tokens: 5000, sharePct: 5.0, estimated: true },
        { key: 'answer', label: '助手回答', tone: 'emerald', tokens: 25000, sharePct: 25.0, estimated: true },
        { key: 'free', label: '剩余窗口', tone: 'muted', tokens: 58000, sharePct: 58.0, estimated: false }
      ],
      localPrefixFiles: [],
      nativeBreakdown: []
    },
    timeline: [
      {
        index: 0,
        turnIndex: 0,
        generationIdx: 1,
        stepIndex: 1,
        stepIndices: [0, 1],
        tsMs: 1700000010000,
        model: 'gemini-4-neon-xhigh',
        modelLabel: 'Gemini 4 Neon',
        totalCtxTokens: 42000,
        deltaCtxTokens: 42000,
        inputTokens: 42000,
        cacheReadTokens: 0,
        outputTokens: 1600,
        thinkingTokens: 600,
        answerTokens: 1000,
        cacheHitRatePct: 0,
        estimatedCostUsd: 0.02,
        ttftMs: 500,
        streamingMs: 3200,
        retries: 0,
        byCategory: { user: 5000, answer: 25000 },
        deltaByCategory: { user: 5000, answer: 25000 },
        summaryLines: ['User: 请分析上下文构成', 'In: 42k', 'Response: 已分析完成'],
        events: []
      }
    ],
    events: [
      {
        id: 'evt-drop-1',
        type: 'cache_drop',
        label: '缓存重建',
        tsMs: 1700000020000,
        stepIndex: 2,
        generationIdx: 2,
        turnIndex: 1,
        severity: 'warn',
        summary: '规则文件变更导致缓存失效',
        cause: 'prefix_rule_changed'
      }
    ],
    steps: [
      {
        stepIndex: 0,
        turnIndex: 0,
        generationIdx: null,
        stepType: 'USER_INPUT',
        category: 'user',
        status: 'DONE',
        tsMs: 1700000005000,
        durationMs: null,
        role: 'user',
        title: '用户提问',
        preview: '请分析上下文构成',
        estimatedTokens: 120,
        deltaTokens: 120,
        thinkingTokens: 0,
        answerTokens: 0,
        hasMedia: false,
        mediaCount: 0,
        hasError: false,
        hasTruncatedContent: false,
        hasFullDetail: false
      }
    ],
    fileActivity: [],
    commandActivity: { totalCommands: 0, errorCount: 0, programs: [], executions: [] },
    available: { hasDb: true, hasTranscript: true, hasFullTranscript: false }
  };
}

function runSandbox(dom, bundle, rpcHandler, extraSandbox = {}) {
  const hostCalls = [];
  const sandbox = {
    document: dom.documentObj,
    window: dom.windowObj,
    location: dom.locationObj,
    history: dom.historyObj,
    localStorage: dom.localStorageObj,
    MutationObserver: dom.MutationObserver,
    navigator: dom.navigatorObj,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    ...extraSandbox,
    __tiangongHost: (raw) => {
      const msg = JSON.parse(raw);
      hostCalls.push(msg);
      if (typeof rpcHandler === 'function') {
        void Promise.resolve(rpcHandler(msg)).then((result) => {
          if (result !== undefined) {
            sandbox.__tiangongReceive?.({
              type: 'response',
              id: msg.id,
              ok: true,
              result
            });
          }
        }).catch((err) => {
          sandbox.__tiangongReceive?.({
            type: 'response',
            id: msg.id,
            ok: false,
            error: String(err?.message || err)
          });
        });
      }
    }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(buildInjectionScript('0.8.0-test', undefined, '', bundle), sandbox);
  return { sandbox, hostCalls };
}

test('静态安全门禁：session-tabs.js / session-context-view.ts / session-fleet-view.ts / session-views.css 无 BOM、零禁用 API、零 emoji 且类名以 .tg-ctx- 开头', async () => {
  for (const rel of [
    '../src/sidecar/session-tabs.js',
    '../src/ui/session-context-view.ts',
    '../src/ui/session-fleet-view.ts',
    '../src/ui/session-views.css'
  ]) {
    const rawBuf = readFileSync(new URL(rel, import.meta.url));
    assert.equal(rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf, false, `${rel} 不得含 UTF-8 BOM`);
    const src = rawBuf.toString('utf8');
    assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(src), false, `${rel} 禁止 HTML 注入 API`);
    assert.equal(src.includes('agy-powertools'), false, `${rel} 禁止引用外部插件符号`);
    assert.equal(src.includes('/main.js'), false, `${rel} 禁止包含脚本抓取路径`);
    assert.equal(/\p{Extended_Pictographic}/u.test(src), false, `${rel} 禁止包含 emoji`);
  }

  const tabsSrc = readFileSync(new URL('../src/sidecar/session-tabs.js', import.meta.url), 'utf8');
  const styleMatch = tabsSrc.match(/const TABBAR_STYLE_CSS = `([\s\S]*?)`;/);
  assert.ok(styleMatch, 'session-tabs.js 应定义 TABBAR_STYLE_CSS');
  const classTokens = styleMatch[1].match(/\.[a-zA-Z_-][a-zA-Z0-9_-]*/g) || [];
  assert.ok(classTokens.length >= 10, 'TABBAR_STYLE_CSS 应定义足够数量的 .tg-ctx- 类名');
  for (const cls of classTokens) {
    assert.ok(cls.startsWith('.tg-ctx-'), `宿主轻 DOM 样式类名必须以 .tg-ctx- 开头，发现非法类名：${cls}`);
  }

  const buildSrc = readFileSync(new URL('../scripts/build.mjs', import.meta.url), 'utf8');
  assert.ok(buildSrc.includes('__TIANGONG_SESSION_VIEWS_CSS__'), 'scripts/build.mjs 必须注入 __TIANGONG_SESSION_VIEWS_CSS__');

  const bundled = await buildSessionTabsBundleInMemory();
  assert.ok(bundled.includes('currentColor'), 'session-tabs 产物必须保留 currentColor');
  assert.equal(/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(bundled), false);
  assert.equal(bundled.includes('agy-powertools'), false);
  assert.equal(bundled.includes('/main.js'), false);
  assert.equal(/\p{Extended_Pictographic}/u.test(decodeJsUnicodeEscapes(bundled)), false);
  assert.doesNotThrow(() => new vm.Script(buildInjectionScript('0.8.0-gate', undefined, '', bundled)));

  if (existsSync(new URL('../dist/session-tabs.js', import.meta.url))) {
    const distSrc = readFileSync(new URL('../dist/session-tabs.js', import.meta.url), 'utf8');
    assert.doesNotThrow(() => new vm.Script(distSrc));
  }
});

test('顶栏三 Tab 挂载、零破坏 Shadow DOM 覆层切换、主题同步与切回对话保留聊天节点', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-a', withTitlebarAnchor: true, withOverviewHost: true });
  const { sandbox, hostCalls } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
    if (msg.method === 'insights.fleet') {
      return {
        schemaVersion: 1,
        found: true,
        anchorConversationId: msg.params.conversationId,
        rootConversationId: msg.params.conversationId,
        hasSwarmPlan: false,
        swarmPlanPath: '',
        summary: { totalMembers: 3, runningCount: 1, idleCount: 2, killedCount: 0, totalTokens: 12000, totalCostUsd: 0.05, avgCacheHitRatePct: 80 },
        members: [
          { conversationId: 'conv-a', parentConversationId: '', agentName: '', displayName: '主会话', title: '主会话', kind: 'root', depth: 0, isSelf: true, isRoot: true, status: 'IDLE', isRunning: false, killed: false, model: 'm', modelLabel: 'Neon', stepsCount: 4, turnsCount: 2, ctxTokens: 42000, contextMaxTokens: 100000, contextFillPct: 42, cacheHitRatePct: 80, estimatedCostUsd: 0.04, unexpectedDrops: 0, startedAtMs: null, lastActiveMs: null, activeDurationMs: 0 },
          { conversationId: 'conv-child-1', parentConversationId: 'conv-a', agentName: 'worker-1', displayName: 'worker-1', title: 'worker-1', kind: 'swarm_worker', depth: 1, isSelf: false, isRoot: false, status: 'RUNNING', isRunning: true, killed: false, model: 'm', modelLabel: 'Hydrogen', stepsCount: 2, turnsCount: 1, ctxTokens: 8000, contextMaxTokens: 100000, contextFillPct: 8, cacheHitRatePct: 75, estimatedCostUsd: 0.01, unexpectedDrops: 0, startedAtMs: null, lastActiveMs: null, activeDurationMs: 0 }
        ],
        edges: [],
        tasks: [],
        swimlanes: [],
        messages: []
      };
    }
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    assert.ok(ctrl && ctrl.active);
    assert.equal(ctrl.getMode(), 'titlebar');
    assert.equal(ctrl.getActiveTab(), 'chat');
    assert.equal(ctrl.getCurrentConversationId(), 'conv-a');

    const tabbar = dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]');
    assert.ok(tabbar, '应在 titlebar-more-actions 左侧挂载胶囊 Tab 栏');
    assert.equal(dom.titlebarContainer.children[0], tabbar);
    assert.equal(dom.titlebarContainer.children[1], dom.titlebarMoreBtn);
    assert.equal(dom.head.querySelectorAll('style[data-tiangong-style="session-tabs"]').length, 1);

    const ctxBtn = tabbar.querySelector('[data-tg-tab="context"]');
    const fleetBtn = tabbar.querySelector('[data-tg-tab="fleet"]');
    const chatBtn = tabbar.querySelector('[data-tg-tab="chat"]');
    assert.ok(chatBtn && ctxBtn && fleetBtn);
    assert.equal(chatBtn.getAttribute('aria-selected'), 'true');

    // 记录原生 React 聊天节点引用
    const initialChatChildren = [...dom.chatPane.children];

    // 切到「上下文」Tab
    ctxBtn.click();
    await waitFor(() => hostCalls.some((c) => c.method === 'insights.session'));
    await waitFor(() => ctxBtn.textContent.includes('42%'));

    assert.equal(ctrl.getActiveTab(), 'context');
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    assert.ok(overlay, 'Shadow DOM 覆层应挂载在 chatPane 内');
    assert.equal(overlay.style.display, 'flex');
    assert.ok(overlay.shadowRoot, '覆层必须封装在 open ShadowRoot 内部');
    assert.equal(overlay.getAttribute('data-theme'), 'light');
    assert.equal(dom.overviewPanel.contains(overlay), false, '覆层严禁覆盖右侧 overview-panel');

    // 验证警告小点、主题切换与无关 DOM 变动零重插抖动
    const warnDot = ctxBtn.querySelector('.tg-ctx-dot-warn');
    assert.equal(warnDot.hidden, false);
    dom.documentElement.classList.add('dark');
    dom.triggerMutations([{ target: dom.documentElement }]);
    assert.equal(overlay.getAttribute('data-theme'), 'dark');
    dom.documentElement.classList.remove('dark');
    dom.triggerMutations([{ target: dom.documentElement }]);
    assert.equal(overlay.getAttribute('data-theme'), 'light');
    dom.setPrefersDark(true);
    assert.equal(overlay.getAttribute('data-theme'), 'dark');
    dom.setPrefersDark(false);
    dom.triggerMutations([{ target: dom.otherPluginSection }]);
    assert.equal(dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]'), tabbar, '无关 DOM 变动不得重建顶栏胶囊');

    // 铁律：原生 React 聊天节点零移除、零移动、零改写
    assert.equal(dom.chatPane.children[0], initialChatChildren[0]);
    assert.equal(dom.chatPane.children[1], initialChatChildren[1]);
    assert.equal(dom.messageList.children[0], dom.msg1);
    assert.equal(dom.messageList.children[1], dom.msg2);
    assert.equal(dom.msg1.style.display, undefined);
    assert.equal(dom.composer.value, '未发送草稿内容');
    assert.equal(dom.messageList.scrollTop, 432);

    // 切到「编队」Tab
    fleetBtn.click();
    await waitFor(() => hostCalls.some((c) => c.method === 'insights.fleet'));
    await waitFor(() => fleetBtn.textContent.includes('编队 3'));
    assert.equal(ctrl.getActiveTab(), 'fleet');
    const fleetPane = overlay.shadowRoot.querySelector('[data-tg-pane="fleet"]');
    assert.equal(fleetPane.hidden, false);
    assert.ok(fleetPane.textContent.includes('worker-1'));

    // 切回「对话」Tab：仅隐藏覆层，聊天节点 100% 原样保留
    chatBtn.click();
    assert.equal(ctrl.getActiveTab(), 'chat');
    assert.equal(overlay.style.display, 'none');
    assert.equal(dom.chatPane.children[0], dom.messageList);
    assert.equal(dom.chatPane.children[1], dom.composer);
    assert.equal(dom.composer.value, '未发送草稿内容');
    assert.equal(dom.messageList.scrollTop, 432);
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('切会话自动复位、非会话页自动隐藏卸载、以及 settings 配置实时响应', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-a' });
  const { sandbox, hostCalls } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    ctrl.setActiveTab('context');
    await waitFor(() => hostCalls.some((c) => c.method === 'insights.session' && c.params.conversationId === 'conv-a'));
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    assert.equal(overlay.style.display, 'flex');

    // 切换会话 /c/conv-a -> /c/conv-b 应自动复位回 chat 并隐藏覆层
    dom.historyObj.pushState({}, '', '/c/conv-b');
    await waitFor(() => ctrl.getCurrentConversationId() === 'conv-b');
    assert.equal(ctrl.getActiveTab(), 'chat');
    assert.equal(overlay.style.display, 'none');

    // 导航到非会话页 /tiangong 应自动卸载顶栏 Tab 与覆层
    dom.historyObj.pushState({}, '', '/tiangong');
    await waitFor(() => ctrl.getCurrentConversationId() === '');
    assert.equal(dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]'), null);
    assert.equal(dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]'), null);

    // 回到 /c/conv-c 应自动重新挂载
    dom.historyObj.pushState({}, '', '/c/conv-c');
    await waitFor(() => dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]') !== null);

    // 关闭 resetTabOnConversationChange 且设为 when-children（单会话无子代理应隐藏编队按钮）
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: {
          enabled: true,
          sessionTabsEnabled: true,
          resetTabOnConversationChange: false,
          fleetTabVisibility: 'when-children'
        }
      }
    });
    const fleetBtn = dom.titlebarContainer.querySelector('[data-tg-tab="fleet"]');
    assert.equal(fleetBtn.hidden, true);

    ctrl.setActiveTab('context');
    await waitFor(() => hostCalls.some((c) => c.method === 'insights.session' && c.params.conversationId === 'conv-c'));
    dom.historyObj.pushState({}, '', '/c/conv-d');
    await waitFor(() => hostCalls.some((c) => c.method === 'insights.session' && c.params.conversationId === 'conv-d'));
    assert.equal(ctrl.getActiveTab(), 'context', '关闭自动复位后切会话应保持在 context Tab');

    // sessionTabsEnabled: false 时卸载 Tab 与覆层，同时保留 __tiangongNative 通道运行
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: {
          enabled: true,
          sessionTabsEnabled: false
        }
      }
    });
    assert.equal(dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]'), null);
    assert.equal(dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]'), null);
    assert.equal(sandbox.__tiangongNative.active, true);

    // 恢复 sessionTabsEnabled 后，关闭全局总开关 globalEnabled: false 应卸载顶栏与覆层，重新开启后自动恢复
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: {
          enabled: true,
          sessionTabsEnabled: true
        }
      }
    });
    assert.ok(dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]'));

    ctrl.setActiveTab('context');
    assert.ok(dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]'));

    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: false,
        globalEnabled: false,
        insights: {
          enabled: true,
          sessionTabsEnabled: true
        }
      }
    });
    assert.equal(dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]'), null);
    assert.equal(dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]'), null);

    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: {
          enabled: true,
          sessionTabsEnabled: true
        }
      }
    });
    assert.ok(dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]'));
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('缺失顶栏锚点与宿主容器时 Fail-Open 降级挂载至 overview-panel 顶部与固定覆层，且支持备用锚点回退', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({
    pathname: '/c/conv-fallback',
    withTitlebarAnchor: false,
    withOverviewHost: false
  });
  const { sandbox, hostCalls } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    assert.equal(ctrl.getMode(), 'overview-fallback');
    const fallbackBar = dom.overviewPanel.querySelector('[data-tiangong-root="session-tabs-fallback"]');
    assert.ok(fallbackBar, '缺失顶栏锚点时应降级挂载至 overview-panel 顶部');
    assert.equal(dom.overviewPanel.children[0], fallbackBar);
    assert.equal(dom.overviewPanel.children[1], dom.otherPluginSection);

    ctrl.setActiveTab('context');
    const fixedOverlay = dom.body.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    assert.ok(fixedOverlay, '缺失 overview-panel-host 时覆层应降级挂至 body 固定定位容器');
    assert.equal(fixedOverlay.classList.contains('tg-ctx-overlay-fixed'), true);
    assert.equal(fixedOverlay.style.left, '248px');
    assert.equal(fixedOverlay.style.right, '320px');

    // 宿主动态挂出备用顶栏锚点 [data-testid="toggle-overview-panel"] 时应自动升级并清理 overview-panel 降级入口
    const toggleWrap = dom.documentObj.createElement('div');
    const toggleBtn = dom.documentObj.createElement('button');
    toggleBtn.setAttribute('data-testid', 'toggle-overview-panel');
    toggleWrap.appendChild(toggleBtn);
    dom.rootEl.appendChild(toggleWrap);
    dom.triggerMutations([{ target: dom.rootEl }]);
    await waitFor(() => ctrl.getMode() === 'titlebar');
    assert.ok(toggleWrap.querySelector('[data-tiangong-root="session-tabs-bar"]'));
    assert.equal(dom.overviewPanel.querySelector('[data-tiangong-root="session-tabs-fallback"]'), null);
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('Redux store.subscribe 实时驱动编队角标与运行脉冲，且 dispose 彻底退订与清理', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-root' });
  dom.setSummaries({
    'conv-root': { title: '根会话', status: 1, stepCount: 5 },
    'conv-w1': { title: 'worker-1', parentConversationId: 'conv-root', status: 1, stepCount: 2 }
  });

  const { sandbox } = runSandbox(dom, bundled);
  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    assert.equal(dom.subscribers.size, 1, '应已订阅宿主 Redux Store');

    const fleetBtn = dom.titlebarContainer.querySelector('[data-tg-tab="fleet"]');
    const liveDot = fleetBtn.querySelector('.tg-ctx-dot-live');
    assert.ok(fleetBtn.textContent.includes('编队 2'));
    assert.equal(liveDot.hidden, true);

    // 推送子代理与孙代助跑态变更（包含一个无关会话验证家族隔离）
    dom.setSummaries({
      'conv-root': { title: '根会话', status: 1, stepCount: 6 },
      'conv-w1': { title: 'worker-1', parentConversationId: 'conv-root', status: 1, stepCount: 3 },
      'conv-w2': { title: 'worker-2', parentConversationId: 'conv-root', status: 2, notFullyIdle: true, stepCount: 1 },
      'conv-helper': { title: 'helper-1', parentConversationId: 'conv-w2', status: 'CASCADE_RUN_STATUS_RUNNING', stepCount: 1 },
      'conv-other-family': { title: '无关会话', status: 2, stepCount: 9 }
    });

    await waitFor(() => fleetBtn.textContent.includes('编队 4'));
    assert.equal(liveDot.hidden, false, '有运行中家族成员时应点亮运行脉冲点');
    assert.equal(ctrl.getState().badge.fleetRunningCount, 2);

    // 全部子代理结束运行
    dom.setSummaries({
      'conv-root': { title: '根会话', status: 1, stepCount: 8 },
      'conv-w1': { title: 'worker-1', parentConversationId: 'conv-root', status: 1, stepCount: 4 },
      'conv-w2': { title: 'worker-2', parentConversationId: 'conv-root', status: 1, stepCount: 5 },
      'conv-helper': { title: 'helper-1', parentConversationId: 'conv-w2', status: 1, stepCount: 3 }
    });
    await waitFor(() => liveDot.hidden === true);
    assert.equal(ctrl.getState().badge.fleetRunningCount, 0);
  } finally {
    sandbox.__tiangongNative.dispose();
  }

  assert.equal(dom.subscribers.size, 0, 'dispose 后必须彻底退订 Redux Store');
  assert.equal(dom.head.querySelectorAll('style[data-tiangong-style="session-tabs"]').length, 0);
  assert.equal(dom.documentObj.querySelectorAll('[data-tiangong-root="session-tabs-bar"]').length, 0);
  assert.equal(dom.documentObj.querySelectorAll('[data-tiangong-root="session-tabs-overlay"]').length, 0);
  assert.equal(sandbox.__tiangongNative.sessionTabs, undefined);
});

test('停靠预览抽屉：代码行号、Markdown、图片尺寸、越界拦截、子 Agent 跳转与 Escape 关闭', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-a' });
  const { sandbox, hostCalls } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'insights.session') {
      const targetId = msg.params.conversationId;
      return {
        ...createMockSessionResponse(targetId),
        meta: {
          ...createMockSessionResponse(targetId).meta,
          agentName: targetId === 'conv-child-1' ? 'worker-1' : '',
          title: '子代理详情'
        }
      };
    }
    if (msg.method === 'insights.previewFile') {
      const fp = msg.params.filePath;
      if (fp === 'src/demo.ts') {
        return {
          schemaVersion: 1,
          ok: true,
          path: 'D:/Demo Workspace/src/demo.ts',
          displayPath: 'src/demo.ts',
          name: 'demo.ts',
          kind: 'code',
          language: 'typescript',
          mimeType: 'text/plain',
          bytes: 128,
          truncated: false,
          lineCount: 2,
          content: 'const x = 1;\nexport default x;'
        };
      }
      if (fp === 'README.md') {
        return {
          schemaVersion: 1,
          ok: true,
          path: 'D:/Demo Workspace/README.md',
          displayPath: 'README.md',
          name: 'README.md',
          kind: 'markdown',
          language: 'markdown',
          mimeType: 'text/markdown',
          bytes: 64,
          truncated: false,
          lineCount: 3,
          content: '# 标题\n\n- 列表 **加粗** `code` [官网](https://example.com)'
        };
      }
      if (fp === 'shot.png') {
        return {
          schemaVersion: 1,
          ok: true,
          path: 'D:/Demo Workspace/shot.png',
          displayPath: 'shot.png',
          name: 'shot.png',
          kind: 'image',
          language: '',
          mimeType: 'image/png',
          bytes: 2048,
          truncated: false,
          dataUrl: 'data:image/png;base64,iVBORw0KGgo='
        };
      }
      if (fp === 'big.log') {
        return {
          schemaVersion: 1,
          ok: false,
          code: 'TOO_LARGE',
          error: '文件过大',
          path: '',
          displayPath: fp,
          name: fp,
          kind: 'text',
          language: '',
          mimeType: '',
          bytes: 0,
          truncated: false
        };
      }
      return {
        schemaVersion: 1,
        ok: false,
        code: 'OUT_OF_BOUNDS',
        error: '路径越界',
        path: '',
        displayPath: fp,
        name: fp,
        kind: 'text',
        language: '',
        mimeType: '',
        bytes: 0,
        truncated: false
      };
    }
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;

    // 1. 代码行号预览 + 复制路径
    ctrl.openPreviewDrawer({ kind: 'file', title: 'demo.ts', conversationId: 'conv-a', filePath: 'src/demo.ts' });
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const drawer = overlay.shadowRoot.querySelector('.tg-drawer');
    await waitFor(() => drawer.querySelectorAll('.tg-drawer-line').length === 2);
    assert.equal(drawer.classList.contains('is-open'), true);
    assert.ok(drawer.textContent.includes('const x = 1;'));
    const copyBtn = drawer.querySelector('[data-tg-drawer-action="copy-path"]');
    copyBtn.click();
    await waitFor(() => dom.clipboardWrites.includes('D:/Demo Workspace/src/demo.ts'));

    // 2. Markdown 纯 DOM 渲染
    ctrl.openPreviewDrawer({ kind: 'file', title: 'README.md', conversationId: 'conv-a', filePath: 'README.md' });
    await waitFor(() => drawer.querySelector('.tg-drawer-markdown'));
    const mdEl = drawer.querySelector('.tg-drawer-markdown');
    assert.ok(mdEl.querySelector('h1'));
    assert.ok(mdEl.querySelector('strong'));
    assert.ok(mdEl.querySelector('a'));

    // 3. 图片预览与宽高读数
    ctrl.openPreviewDrawer({ kind: 'file', title: 'shot.png', conversationId: 'conv-a', filePath: 'shot.png' });
    const img = await waitFor(() => drawer.querySelector('.tg-drawer-image'));
    assert.equal(img.getAttribute('src'), 'data:image/png;base64,iVBORw0KGgo=');
    img.naturalWidth = 800;
    img.naturalHeight = 600;
    for (const fn of img.listeners.get('load') || []) fn();
    assert.ok(drawer.querySelector('.tg-drawer-image-info').textContent.includes('800 x 600 px'));

    // 4. 越界与超限文件友好报错
    ctrl.openPreviewDrawer({ kind: 'file', title: 'secret', conversationId: 'conv-a', filePath: '../../secret.txt' });
    const errEl = await waitFor(() => drawer.querySelector('.tg-drawer-error'));
    assert.ok(errEl.textContent.includes('路径越界'));

    ctrl.openPreviewDrawer({ kind: 'file', title: 'big.log', conversationId: 'conv-a', filePath: 'big.log' });
    await waitFor(() => drawer.querySelector('.tg-drawer-error')?.textContent.includes('512KB'));

    // 5. 子 Agent 预览 + 一键跳转（含无 Router 回退 location.pathname）+ Escape 关闭
    ctrl.openPreviewDrawer({ kind: 'agent', title: 'worker-1', conversationId: 'conv-a', targetConversationId: 'conv-child-1' });
    const jumpBtn = await waitFor(() => drawer.querySelector('[data-tg-drawer-action="jump-conversation"]'));
    await waitFor(() => drawer.querySelector('.tg-drawer-agent-card'));
    jumpBtn.click();
    assert.equal(dom.navigated.length, 1);
    assert.equal(dom.navigated[0].to, '/c/conv-child-1');
    assert.equal(drawer.classList.contains('is-open'), false);

    // 移除 Router 验证无 Router 时回退 location.pathname
    dom.clearHostRouter();
    ctrl.openPreviewDrawer({ kind: 'agent', title: 'worker-2', conversationId: 'conv-child-1', targetConversationId: 'conv-child-2' });
    const jumpBtn2 = await waitFor(() => drawer.querySelector('[data-tg-drawer-action="jump-conversation"]'));
    await waitFor(() => drawer.querySelector('.tg-drawer-agent-card'));
    jumpBtn2.click();
    assert.equal(dom.locationObj.pathname, '/c/conv-child-2');

    // 再次打开并用 Escape 关闭
    ctrl.openPreviewDrawer({ kind: 'file', title: 'demo.ts', conversationId: 'conv-child-2', filePath: 'src/demo.ts' });
    await waitFor(() => drawer.classList.contains('is-open'));
    for (const fn of dom.winListeners.get('keydown') || []) fn({ key: 'Escape' });
    assert.equal(drawer.classList.contains('is-open'), false);
    assert.equal(drawer.hidden, true);
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('C1: HTMLCollection children 识别挂载进聊天主区，ResizeObserver 同步重算 fixedBounds 并正确断开', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({
    pathname: '/c/conv-c1',
    withTitlebarAnchor: true,
    withOverviewHost: true,
    overviewInsideHost: true
  });

  // 将 overviewPanelHost.children 伪装成真实 Chromium 的非数组 HTMLCollection
  const rawHostChildren = [...dom.overviewPanelHost.children];
  const htmlCollection = {
    0: rawHostChildren[0],
    1: rawHostChildren[1],
    length: rawHostChildren.length,
    item(i) {
      return rawHostChildren[i] || null;
    },
    [Symbol.iterator]: () => rawHostChildren[Symbol.iterator]()
  };
  Object.defineProperty(dom.overviewPanelHost, 'children', {
    configurable: true,
    get: () => htmlCollection
  });
  assert.equal(Array.isArray(dom.overviewPanelHost.children), false);

  const resizeObservers = [];
  class MockResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.observed = [];
      this.disconnected = false;
      resizeObservers.push(this);
    }
    observe(node) {
      this.observed.push(node);
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  const { sandbox, hostCalls } = runSandbox(
    dom,
    bundled,
    (msg) => {
      if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
      if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
      if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
      return undefined;
    },
    {
      ResizeObserver: MockResizeObserver,
      getComputedStyle: () => ({ position: 'static' })
    }
  );

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    ctrl.setActiveTab('context');
    await waitFor(() => hostCalls.some((c) => c.method === 'insights.session'));

    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    assert.ok(overlay, 'HTMLCollection 下覆层必须正确挂载进 chatPane');
    assert.equal(dom.overviewPanel.contains(overlay), false, '覆层不得挂载在 overviewPanel 内部');
    assert.equal(overlay.style.left, '248px');
    assert.equal(overlay.style.right, '320px');

    assert.ok(resizeObservers.length >= 1);
    const activeObserver = resizeObservers.at(-1);
    assert.equal(activeObserver.disconnected, false);

    // 模拟宿主拖拽侧栏或概览面板改变 chatPane 尺寸并触发 ResizeObserver 回调
    dom.chatPane._rect = { left: 180, top: 40, right: 920, bottom: 800, width: 740, height: 760 };
    activeObserver.cb([]);
    assert.equal(overlay.style.left, '180px');
    assert.equal(overlay.style.right, '360px');

    sandbox.__tiangongNative.dispose();
    assert.equal(resizeObservers.every((o) => o.disconnected === true), true, 'dispose 后所有 ResizeObserver 必须断开');
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('C2 & M6: 编队接收全量 liveMap 实时刷新、隐藏态脏标记切回刷新、以及抽屉内联样式与图片错误态修复', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-c2', withTitlebarAnchor: true, withOverviewHost: true });
  let fleetCallCount = 0;

  const { sandbox, hostCalls } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
    if (msg.method === 'insights.fleet') {
      fleetCallCount += 1;
      return {
        schemaVersion: 1,
        found: true,
        anchorConversationId: msg.params.conversationId,
        rootConversationId: msg.params.conversationId,
        hasSwarmPlan: false,
        swarmPlanPath: '',
        summary: { totalMembers: 2, runningCount: 1, idleCount: 1, killedCount: 0, totalTokens: 12000, totalCostUsd: 0.05, avgCacheHitRatePct: 80 },
        members: [
          { conversationId: 'conv-c2', parentConversationId: '', agentName: '', displayName: '主会话', title: '主会话', kind: 'root', depth: 0, isSelf: true, isRoot: true, status: 'IDLE', isRunning: false, killed: false, model: 'm', modelLabel: 'Neon', stepsCount: 4, turnsCount: 2, ctxTokens: 42000, contextMaxTokens: 100000, contextFillPct: 42, cacheHitRatePct: 80, estimatedCostUsd: 0.04, unexpectedDrops: 0, startedAtMs: null, lastActiveMs: null, activeDurationMs: 0 },
          { conversationId: 'conv-child-1', parentConversationId: 'conv-c2', agentName: 'worker-1', displayName: 'worker-1', title: 'worker-1', kind: 'swarm_worker', depth: 1, isSelf: false, isRoot: false, status: 'RUNNING', isRunning: true, killed: false, model: 'm', modelLabel: 'Hydrogen', stepsCount: 2, turnsCount: 1, ctxTokens: 8000, contextMaxTokens: 100000, contextFillPct: 8, cacheHitRatePct: 75, estimatedCostUsd: 0.01, unexpectedDrops: 0, startedAtMs: null, lastActiveMs: null, activeDurationMs: 0 }
        ],
        edges: [{ fromId: 'conv-c2', toId: 'conv-child-1', kind: 'spawn', label: 'swarm', count: 1 }],
        tasks: [],
        swimlanes: [
          { conversationId: 'conv-c2', agentName: '主会话', startMs: 1000, endMs: 2000, status: 'idle', label: '主会话' },
          { conversationId: 'conv-child-1', agentName: 'worker-1', startMs: 1200, endMs: 2000, status: 'running', label: 'worker-1' }
        ],
        messages: []
      };
    }
    if (msg.method === 'insights.previewFile') {
      const fp = msg.params.filePath;
      if (fp === 'bad.png') {
        return {
          schemaVersion: 1,
          ok: true,
          path: 'D:/Demo Workspace/bad.png',
          displayPath: 'bad.png',
          name: 'bad.png',
          kind: 'image',
          language: '',
          mimeType: 'image/png',
          bytes: 120,
          dataUrl: '',
          truncated: false
        };
      }
      if (fp === 'corrupt.png') {
        return {
          schemaVersion: 1,
          ok: true,
          path: 'D:/Demo Workspace/corrupt.png',
          displayPath: 'corrupt.png',
          name: 'corrupt.png',
          kind: 'image',
          language: '',
          mimeType: 'image/png',
          bytes: 64,
          dataUrl: 'data:image/png;base64,AAAA',
          truncated: false
        };
      }
    }
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;

    // 1. C2: 切入编队视图并验证全量 liveMap 实时推送
    ctrl.setActiveTab('fleet');
    await waitFor(() => fleetCallCount === 1);
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const fleetPane = overlay.shadowRoot.querySelector('[data-tg-pane="fleet"]');
    await waitFor(() => fleetPane.querySelector('[data-member-id="conv-child-1"]')?.textContent.includes('步数：2'));

    dom.setSummaries({
      'conv-c2': {
        title: '主会话',
        status: 1,
        stepCount: 4,
        trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/Demo%20Workspace' }] }
      },
      'conv-child-1': {
        title: 'worker-1',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        isRunning: true,
        stepCount: 9,
        trajectoryMetadata: { parentConversationId: 'conv-c2', agentName: 'worker-1' }
      },
      'conv-child-2': {
        title: 'worker-2',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        isRunning: true,
        stepCount: 3,
        trajectoryMetadata: { parentConversationId: 'conv-c2', agentName: 'worker-2' }
      }
    });

    await waitFor(() => fleetPane.querySelector('[data-member-id="conv-child-2"]') !== null);
    assert.ok(fleetPane.querySelector('[data-member-id="conv-child-1"]').textContent.includes('步数：9'));

    // 切回对话期间收到 insights-updated，再切回编队应触发一次刷新
    ctrl.setActiveTab('chat');
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'insights-updated',
      payload: { changed: true }
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fleetCallCount, 1);

    ctrl.setActiveTab('fleet');
    await waitFor(() => fleetCallCount === 2);

    // 2. M6: 预览抽屉与视图容器不写入内联 display；无效 dataUrl 与解码失败均有错误提示
    ctrl.openPreviewDrawer({ kind: 'file', title: 'bad.png', conversationId: 'conv-c2', filePath: 'bad.png' });
    const backdrop = overlay.shadowRoot.querySelector('.tg-drawer-backdrop');
    const contextPane = overlay.shadowRoot.querySelector('[data-tg-pane="context"]');
    const drawer = overlay.shadowRoot.querySelector('.tg-drawer');
    assert.equal(backdrop.style.display, '');
    assert.equal(fleetPane.style.display, '');
    assert.equal(drawer.style.display, '');

    await waitFor(() => drawer.querySelector('.tg-drawer-error'));
    assert.equal(drawer.querySelector('.tg-drawer-code-table'), null);

    ctrl.setActiveTab('context');
    await waitFor(() => hostCalls.some((c) => c.method === 'insights.session'));
    assert.equal(contextPane.style.display, '');

    ctrl.openPreviewDrawer({ kind: 'file', title: 'corrupt.png', conversationId: 'conv-c2', filePath: 'corrupt.png' });
    const img = await waitFor(() => drawer.querySelector('.tg-drawer-image'));
    for (const fn of img.listeners.get('error') || []) fn();
    await waitFor(() => drawer.querySelector('.tg-drawer-error')?.textContent.includes('图片解码失败'));
    assert.equal(backdrop.style.display, '');
    assert.equal(contextPane.style.display, '');

    // 3. m1: resetTabOnConversationChange=false 且 fleetTabVisibility=when-children 切入单会话时同步复位 activeTab
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'settings-changed',
      payload: {
        enabled: true,
        globalEnabled: true,
        insights: {
          enabled: true,
          sessionTabsEnabled: true,
          resetTabOnConversationChange: false,
          fleetTabVisibility: 'when-children'
        }
      }
    });
    ctrl.setActiveTab('fleet');
    assert.equal(ctrl.getActiveTab(), 'fleet');
    dom.setSummaries({
      'conv-solo-m1': { title: '单会话', status: 1, stepCount: 1 }
    });
    dom.historyObj.pushState({}, '', '/c/conv-solo-m1');
    await waitFor(() => ctrl.getCurrentConversationId() === 'conv-solo-m1');
    assert.equal(ctrl.getActiveTab(), 'chat');
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('R2-m1: 隐藏上下文视图期间 stepCount 更新并收到 insights-updated，切回时仅触发 1 次 insights.session RPC', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({ pathname: '/c/conv-r2m1', withTitlebarAnchor: true, withOverviewHost: true });
  let sessionCallCount = 0;

  const { sandbox } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.session') {
      sessionCallCount += 1;
      const resp = createMockSessionResponse(msg.params.conversationId);
      resp.stats.stepsCount = sessionCallCount === 1 ? 4 : 12;
      return resp;
    }
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    ctrl.setActiveTab('context');
    await waitFor(() => sessionCallCount === 1);
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    const contextPane = overlay.shadowRoot.querySelector('[data-tg-pane="context"]');
    await waitFor(() => contextPane.textContent.includes('4 步'));

    // 切回 chat 后更新 Redux stepCount 并推送 insights-updated
    ctrl.setActiveTab('chat');
    dom.setSummaries({
      'conv-r2m1': {
        title: '测试主会话',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        isRunning: true,
        stepCount: 12,
        trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/Demo%20Workspace' }] }
      }
    });
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'insights-updated',
      payload: { changed: true }
    });
    await new Promise((r) => setTimeout(r, 380));
    assert.equal(sessionCallCount, 1);

    // 切回 context 应只追加 1 次 insights.session RPC（不可重复发 2 次）
    ctrl.setActiveTab('context');
    await waitFor(() => sessionCallCount === 2);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(sessionCallCount, 2);
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('Minor-2 & Minor-3: 同会话更新 workspaceRoot 不吞 contextPendingRefresh，且单独 dispose() 反注册全部 6 个宿主回调', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({
    pathname: '/c/conv-m3',
    workspaceUri: '',
    withTitlebarAnchor: true,
    withOverviewHost: true
  });
  let sessionCallCount = 0;

  const hostCalls = [];
  const sandbox = {
    document: dom.documentObj,
    window: dom.windowObj,
    location: dom.locationObj,
    history: dom.historyObj,
    localStorage: dom.localStorageObj,
    MutationObserver: dom.MutationObserver,
    navigator: dom.navigatorObj,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console,
    __tiangongHost: (raw) => {
      const msg = JSON.parse(raw);
      hostCalls.push(msg);
      let result;
      if (msg.method === 'servers.ping') result = { ok: true, settings: { enabled: true, globalEnabled: true } };
      else if (msg.method === 'servers.list') result = { workspaceRoot: '', servers: [], detected: [], otherRunning: [] };
      else if (msg.method === 'insights.session') {
        sessionCallCount += 1;
        const fx = createMockSessionResponse(msg.params.conversationId);
        fx.meta.workspaceName = '';
        fx.meta.workspacePath = '';
        fx.stats.stepsCount = sessionCallCount === 1 ? 4 : 9;
        result = fx;
      }
      if (result !== undefined) {
        sandbox.__tiangongReceive?.({ type: 'response', id: msg.id, ok: true, result });
      }
    }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  // 1. 先加载 overview-client，包裹 registerCleanup / registerOwnNode / registerSync 记录退订回调
  vm.runInContext(buildInjectionScript('0.8.0-m3', undefined, '', ''), sandbox);
  const unsubRecords = [];
  for (const method of ['registerCleanup', 'registerOwnNode', 'registerSync']) {
    const orig = sandbox.__tiangongNative[method];
    sandbox.__tiangongNative[method] = (fn) => {
      const realUnsub = orig(fn);
      const rec = { method, called: false };
      unsubRecords.push(rec);
      return () => {
        rec.called = true;
        return realUnsub();
      };
    };
  }

  // 2. 注入 session-tabs，校验注册了 6 个回调
  vm.runInContext(
    bundled.replace(/(['"])__TIANGONG_CLIENT_VERSION__\1/g, () => JSON.stringify('0.8.0-m3')),
    sandbox
  );
  assert.equal(unsubRecords.length, 6);

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    ctrl.setActiveTab('context');
    await waitFor(() => sessionCallCount === 1);

    // 切到 chat 期间同时更新 workspaceUri（触发 contextMountedWsRoot 变化）并推送 insights-updated（置 contextPendingRefresh）
    ctrl.setActiveTab('chat');
    dom.setSummaries({
      'conv-m3': {
        title: '测试主会话',
        status: 'CASCADE_RUN_STATUS_RUNNING',
        isRunning: true,
        stepCount: 9,
        trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/Late/Ws' }] }
      }
    });
    sandbox.__tiangongReceive({
      type: 'event',
      event: 'insights-updated',
      payload: { changed: true }
    });
    await new Promise((r) => setTimeout(r, 380));
    assert.equal(sessionCallCount, 1);

    // 切回 context：不得吞掉 contextPendingRefresh，且头栏显示补齐后的工作区
    ctrl.setActiveTab('context');
    await waitFor(() => sessionCallCount === 2);
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    await waitFor(() => overlay.shadowRoot.querySelector('.tg-ctx-header')?.textContent.includes('D:/Late/Ws'));

    // 3. 单独调用 sessionTabs.dispose()，必须触发全部 6 个退订回调
    assert.equal(unsubRecords.some((r) => r.called), false);
    ctrl.dispose();
    assert.equal(unsubRecords.every((r) => r.called), true, '单独调用 native.sessionTabs.dispose() 必须反注册全部 6 个宿主回调');
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('v2.37.0 适配: 外部拖拽进入覆层自动切回对话，且 Split View 聚焦第二分屏时跟随挂载至对应分屏', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({
    pathname: '/c/conv-pane1',
    withTitlebarAnchor: true,
    withOverviewHost: true,
    overviewInsideHost: true
  });

  // 搭建第二个分屏窗格（Split View pane 2）
  const splitPane2 = dom.documentObj.createElement('div');
  const pane2Titlebar = dom.documentObj.createElement('div');
  const pane2MoreBtn = dom.documentObj.createElement('button');
  pane2MoreBtn.setAttribute('data-testid', 'titlebar-more-actions');
  pane2Titlebar.appendChild(pane2MoreBtn);
  const pane2Host = dom.documentObj.createElement('div');
  pane2Host.setAttribute('data-testid', 'overview-panel-host');
  const pane2Chat = dom.documentObj.createElement('div');
  const pane2Input = dom.documentObj.createElement('textarea');
  pane2Chat.appendChild(pane2Input);
  const pane2Overview = dom.documentObj.createElement('aside');
  pane2Overview.setAttribute('data-testid', 'overview-panel');
  pane2Host.appendChild(pane2Chat);
  pane2Host.appendChild(pane2Overview);
  splitPane2.appendChild(pane2Titlebar);
  splitPane2.appendChild(pane2Host);
  pane2Host.__reactFiber$split = { memoizedProps: { conversationId: 'conv-pane2' }, return: null };
  pane2Overview.__reactFiber$split = { memoizedProps: { conversationId: 'conv-pane2' }, return: null };
  dom.rootEl.appendChild(splitPane2);

  dom.setSummaries({
    'conv-pane1': {
      title: '分屏 1',
      status: 'IDLE',
      stepCount: 3,
      trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/WsOne' }] }
    },
    'conv-pane2': {
      title: '分屏 2',
      status: 'IDLE',
      stepCount: 5,
      trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/WsTwo' }] }
    }
  });

  const { sandbox } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: msg.params.workspaceRoot, servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    // 1. 切入「上下文」覆层，验证内部 dragstart 不会误切，外部拖拽进入覆层自动切回对话
    ctrl.setActiveTab('context');
    const overlay1 = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    assert.ok(overlay1);
    assert.equal(ctrl.getActiveTab(), 'context');

    // 模拟天工覆层内部拖拽（例如选字拖动），不得误切回对话
    for (const fn of overlay1.listeners.get('dragstart') || []) fn({ target: overlay1 });
    for (const fn of dom.winListeners.get('dragenter') || []) fn({ target: overlay1 });
    assert.equal(ctrl.getActiveTab(), 'context', '覆层内部拖拽不得误切回对话');
    for (const fn of overlay1.listeners.get('dragend') || []) fn({ target: overlay1 });

    // 模拟从 Antigravity 侧栏外部拖入会话/链接进入覆层：自动切回对话防遮挡
    for (const fn of dom.winListeners.get('dragenter') || []) fn({ target: overlay1 });
    assert.equal(ctrl.getActiveTab(), 'chat', '外部拖拽进入覆层时必须自动切回对话');

    // 2. 模拟用户点击聚焦第二分屏（Split View pane 2），三 Tab、覆层与概览服务器区块应自动迁移至 pane 2
    for (const fn of dom.docListeners.get('pointerdown') || []) fn({ target: pane2Input });
    assert.equal(ctrl.getCurrentConversationId(), 'conv-pane2', '聚焦分屏 2 时应识别分屏 2 的会话 ID');
    assert.ok(pane2Titlebar.querySelector('[data-tiangong-root="session-tabs-bar"]'), '三 Tab 应挂载到分屏 2 顶栏');

    ctrl.setActiveTab('context');
    assert.ok(pane2Chat.querySelector('[data-tiangong-root="session-tabs-overlay"]'), '分屏 2 覆层应挂载在分屏 2 聊天区内');
    assert.equal(dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]'), null, '分屏 1 不应残留分屏 2 的覆层');

    // 验证 overview-client 的服务器区块也随聚焦分屏 2 迁移并切换至分屏 2 工作区
    await waitFor(() => Boolean(pane2Overview.querySelector('[data-tiangong-root="dev-servers"]')));
    assert.equal(sandbox.__tiangongNative.getState().workspaceRoot, 'D:/WsTwo', '聚焦分屏 2 后概览服务器应切至分屏 2 工作区');
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('R1 Major-6 回归: Split View 侧栏点击不回跳(chat/context)、4层不对称嵌套精准命中、同工作区关闭分屏2自动回迁分屏1', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({
    pathname: '/c/conv-sp1',
    workspaceUri: 'file:///D:/WsShared',
    withTitlebarAnchor: true,
    withOverviewHost: true,
    overviewInsideHost: true
  });

  // 将分屏 1 收拢至独立 splitPane1 容器，使侧栏成为分屏外兄弟节点（点击侧栏时到两分屏 LCA 均为 rootEl）
  const splitPane1 = dom.documentObj.createElement('div');
  splitPane1.appendChild(dom.titlebarContainer);
  splitPane1.appendChild(dom.overviewPanelHost);
  dom.rootEl.appendChild(splitPane1);
  dom.overviewPanelHost.__reactFiber$p1 = {
    tag: 10,
    memoizedProps: { value: { conversationId: 'conv-sp1' } },
    return: null
  };

  // 构建分屏 2：在 titlebar、host、overview 外部各多套 4 层不对称嵌套 div，并仅在 Context Provider / Message input 放 conversationId
  const wrapDepth = (node, layers) => {
    let cur = node;
    for (let i = 0; i < layers; i++) {
      const box = dom.documentObj.createElement('div');
      box.appendChild(cur);
      cur = box;
    }
    return cur;
  };
  const splitPane2 = dom.documentObj.createElement('div');
  const pane2Titlebar = dom.documentObj.createElement('div');
  const pane2MoreBtn = dom.documentObj.createElement('button');
  pane2MoreBtn.setAttribute('data-testid', 'titlebar-more-actions');
  pane2Titlebar.appendChild(pane2MoreBtn);

  const pane2Host = dom.documentObj.createElement('div');
  pane2Host.setAttribute('data-testid', 'overview-panel-host');
  const pane2Chat = dom.documentObj.createElement('div');
  const pane2Input = dom.documentObj.createElement('textarea');
  pane2Input.setAttribute('aria-label', 'Message input');
  pane2Input.__reactFiber$p2 = {
    tag: 10,
    memoizedProps: { value: { trajectoryId: 'conv-sp2' } },
    return: null
  };
  pane2Chat.appendChild(pane2Input);

  const pane2Overview = dom.documentObj.createElement('aside');
  pane2Overview.setAttribute('data-testid', 'overview-panel');
  pane2Host.appendChild(pane2Chat);
  pane2Host.appendChild(wrapDepth(pane2Overview, 4));
  splitPane2.appendChild(wrapDepth(pane2Titlebar, 4));
  splitPane2.appendChild(wrapDepth(pane2Host, 4));
  dom.rootEl.appendChild(splitPane2);

  // 两分屏共享同一工作区，验证关闭分屏 2 即使工作区不变也能通过 contextTimer 检测到 detached 自动回迁分屏 1
  dom.setSummaries({
    'conv-sp1': {
      title: '分屏 1',
      status: 'IDLE',
      stepCount: 3,
      trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/WsShared' }] }
    },
    'conv-sp2': {
      title: '分屏 2',
      status: 'IDLE',
      stepCount: 6,
      trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/WsShared' }] }
    }
  });

  const capturedIntervals = [];
  const customSetInterval = (fn, ms) => {
    const entry = { fn, ms, cleared: false };
    capturedIntervals.push(entry);
    return entry;
  };
  const customClearInterval = (handle) => {
    if (handle && typeof handle === 'object') handle.cleared = true;
  };

  const { sandbox } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: msg.params.workspaceRoot, servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
    return undefined;
  }, {
    setInterval: customSetInterval,
    clearInterval: customClearInterval
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    const sidebarLink = dom.documentObj.querySelector('a[href="/customizations"]');
    assert.ok(sidebarLink);

    // 1) 不对称 4 层嵌套下点击分屏 2 输入框，精准命中分屏 2（含 Context Provider value.trajectoryId 解析）
    for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: pane2Input });
    assert.equal(ctrl.getActiveTab(), 'chat');
    assert.equal(ctrl.getCurrentConversationId(), 'conv-sp2');
    assert.ok(pane2Titlebar.querySelector('[data-tiangong-root="session-tabs-bar"]'), '不对称 4 层嵌套下三 Tab 应命中分屏 2');
    await waitFor(() => Boolean(pane2Overview.querySelector('[data-tiangong-root="dev-servers"]')));

    // 2) chat 态点击侧栏不得回跳分屏 1
    for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: sidebarLink });
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(ctrl.getCurrentConversationId(), 'conv-sp2', 'chat 态点击侧栏不得回跳分屏 1');
    assert.ok(pane2Titlebar.querySelector('[data-tiangong-root="session-tabs-bar"]'), 'chat 态点击侧栏后三 Tab 仍须留在分屏 2');
    assert.ok(pane2Overview.querySelector('[data-tiangong-root="dev-servers"]'), 'chat 态点击侧栏后概览区块仍须留在分屏 2');

    // 3) context 态点击侧栏及点击 dev-servers-modal 内部同样不得回跳分屏 1
    ctrl.setActiveTab('context');
    assert.ok(pane2Chat.querySelector('[data-tiangong-root="session-tabs-overlay"]'));
    for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: sidebarLink });
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(ctrl.getCurrentConversationId(), 'conv-sp2', 'context 态点击侧栏不得回跳分屏 1');
    assert.ok(pane2Titlebar.querySelector('[data-tiangong-root="session-tabs-bar"]'));
    assert.ok(pane2Chat.querySelector('[data-tiangong-root="session-tabs-overlay"]'));
    assert.ok(pane2Overview.querySelector('[data-tiangong-root="dev-servers"]'));

    const fakeModal = dom.documentObj.createElement('div');
    fakeModal.setAttribute('data-tiangong-root', 'dev-servers-modal');
    const fakeModalBtn = dom.documentObj.createElement('button');
    fakeModal.appendChild(fakeModalBtn);
    dom.body.appendChild(fakeModal);
    for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: fakeModalBtn });
    assert.equal(ctrl.getCurrentConversationId(), 'conv-sp2', '点击 dev-servers-modal 内节点不得改变分屏焦点');
    fakeModal.remove();

    // 4) 关闭分屏 2（同工作区场景）：主动触发 contextTimer 轮询，overview-client 与 session-tabs 均须自动回迁至分屏 1
    splitPane2.remove();
    for (const entry of capturedIntervals) {
      if (!entry.cleared) entry.fn();
    }
    assert.equal(ctrl.getCurrentConversationId(), 'conv-sp1', '关闭分屏 2 后应回迁至分屏 1 会话');
    assert.ok(dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]'), '关闭分屏 2 后三 Tab 应回迁分屏 1');
    assert.ok(dom.overviewPanel.querySelector('[data-tiangong-root="dev-servers"]'), '同工作区下关闭分屏 2 后概览服务器区块应通过 detached 探测回迁分屏 1');
  } finally {
    sandbox.__tiangongNative.dispose();
  }
});

test('R1 Major-7 回归: 覆层异常拖拽状态自愈（切 Tab / 外部 dragstart / pointerdown）、composedPath 命中与 dispose 监听器彻底清零', async () => {
  const bundled = await buildSessionTabsBundleInMemory();
  const dom = createSessionTabsMockDom({
    pathname: '/c/conv-drag',
    withTitlebarAnchor: true,
    withOverviewHost: true,
    overviewInsideHost: true
  });

  const { sandbox } = runSandbox(dom, bundled, (msg) => {
    if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
    if (msg.method === 'servers.list') return { workspaceRoot: 'D:/Demo Workspace', servers: [], detected: [], otherRunning: [] };
    if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
    return undefined;
  });

  try {
    const ctrl = sandbox.__tiangongNative.sessionTabs;
    ctrl.setActiveTab('context');
    const overlay = dom.chatPane.querySelector('[data-tiangong-root="session-tabs-overlay"]');
    assert.ok(overlay);

    // 1) 覆层内 dragstart 缺失 dragend，随后切到 chat 再切回 context：internalDragActive 必须已自愈清零，外部 dragenter 能切回 chat
    for (const fn of overlay.listeners.get('dragstart') || []) fn({ target: overlay });
    ctrl.setActiveTab('chat');
    ctrl.setActiveTab('context');
    for (const fn of dom.winListeners.get('dragenter') || []) fn({ target: overlay });
    assert.equal(ctrl.getActiveTab(), 'chat', '切 Tab 复位后外部 dragenter 必须成功切回 chat');

    // 2) 覆层内 dragstart 缺失 dragend，随后外部节点触发 window 捕获阶段 dragstart：必须实时重写 internalDragActive=false，随后外部 dragenter 成功切回 chat
    ctrl.setActiveTab('context');
    for (const fn of overlay.listeners.get('dragstart') || []) fn({ target: overlay });
    const sidebarLink = dom.documentObj.querySelector('a[href="/customizations"]');
    for (const fn of dom.winListeners.get('dragstart') || []) fn({ target: sidebarLink });
    for (const fn of dom.winListeners.get('dragenter') || []) fn({ target: overlay });
    assert.equal(ctrl.getActiveTab(), 'chat', '外部新 dragstart 覆盖内部拖拽标志后 dragenter 必须切回 chat');

    // 3) 覆层内 dragstart 缺失 dragend，随后 pointerdown 触发复位：外部 dragenter（仅通过 composedPath 命中 overlay）必须成功切回 chat
    ctrl.setActiveTab('context');
    for (const fn of overlay.listeners.get('dragstart') || []) fn({ target: overlay });
    for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: overlay });
    const shadowInnerTarget = dom.documentObj.createElement('span');
    for (const fn of dom.winListeners.get('dragenter') || []) {
      fn({
        target: shadowInnerTarget,
        composedPath: () => [shadowInnerTarget, overlay, dom.chatPane, dom.body]
      });
    }
    assert.equal(ctrl.getActiveTab(), 'chat', 'composedPath 包含 overlayEl 时 dragenter 必须成功切回 chat');

    // 4) dispose() 后 overlay、document、window 全部监听集合必须清零
    ctrl.setActiveTab('context');
    assert.ok((overlay.listeners.get('dragstart')?.size || 0) >= 1);
    assert.ok((dom.winListeners.get('dragstart')?.size || 0) >= 1);
    assert.ok((dom.docListeners.get('pointerdown')?.size || 0) >= 1);

    sandbox.__tiangongNative.dispose();

    assert.equal(overlay.listeners.get('dragstart')?.size || 0, 0, 'unmountOverlay 必须移除 overlay dragstart 监听');
    assert.equal(overlay.listeners.get('dragend')?.size || 0, 0, 'unmountOverlay 必须移除 overlay dragend 监听');
    assert.equal(overlay.listeners.get('drop')?.size || 0, 0, 'unmountOverlay 必须移除 overlay drop 监听');
    for (const [evType, set] of dom.docListeners.entries()) {
      assert.equal(set.size, 0, `dispose 后 document 监听 ${evType} 必须清零`);
    }
    for (const [evType, set] of dom.winListeners.entries()) {
      assert.equal(set.size, 0, `dispose 后 window 监听 ${evType} 必须清零`);
    }
  } finally {
    sandbox.__tiangongNative?.dispose();
  }
});

test('R2 Major-1 回归: (a) 侧栏 Fiber 不得劫持会话 ID，(b) 3 分屏关闭聚焦分屏后断连 anchor 不得滞留已关闭会话 ID', async () => {
  const bundled = await buildSessionTabsBundleInMemory();

  // (a) 2 分屏场景：分屏 2 仅在消息子项挂 conv-sp2，侧栏节点挂 conv-other -> 点侧栏不得劫持为 conv-other，且三 Tab 留在分屏 2
  {
    const dom = createSessionTabsMockDom({
      pathname: '/c/conv-sp1',
      workspaceUri: 'file:///D:/WsOne',
      withTitlebarAnchor: true,
      withOverviewHost: true,
      overviewInsideHost: true
    });

    const splitPane1 = dom.documentObj.createElement('div');
    splitPane1.appendChild(dom.titlebarContainer);
    splitPane1.appendChild(dom.overviewPanelHost);
    dom.rootEl.appendChild(splitPane1);

    const splitPane2 = dom.documentObj.createElement('div');
    const pane2Titlebar = dom.documentObj.createElement('div');
    const pane2MoreBtn = dom.documentObj.createElement('button');
    pane2MoreBtn.setAttribute('data-testid', 'titlebar-more-actions');
    pane2Titlebar.appendChild(pane2MoreBtn);
    const pane2Host = dom.documentObj.createElement('div');
    pane2Host.setAttribute('data-testid', 'overview-panel-host');
    const pane2Chat = dom.documentObj.createElement('div');
    const pane2Msg = dom.documentObj.createElement('div');
    pane2Msg.__reactFiber$msg = { memoizedProps: { conversationId: 'conv-sp2' }, return: null };
    pane2Chat.appendChild(pane2Msg);
    const pane2Overview = dom.documentObj.createElement('aside');
    pane2Overview.setAttribute('data-testid', 'overview-panel');
    pane2Host.appendChild(pane2Chat);
    pane2Host.appendChild(pane2Overview);
    splitPane2.appendChild(pane2Titlebar);
    splitPane2.appendChild(pane2Host);
    dom.rootEl.appendChild(splitPane2);

    const sidebarNav = dom.documentObj.querySelector('[data-testid="sidebar-navigation-items"]');
    const sidebarConvRow = dom.documentObj.createElement('button');
    sidebarConvRow.textContent = '其他历史会话';
    sidebarConvRow.__reactFiber$side = { memoizedProps: { conversationId: 'conv-other' }, return: null };
    sidebarNav.appendChild(sidebarConvRow);

    dom.setSummaries({
      'conv-sp1': { title: '分屏 1', status: 'IDLE', stepCount: 2 },
      'conv-sp2': { title: '分屏 2', status: 'IDLE', stepCount: 5 },
      'conv-other': { title: '侧栏其他会话', status: 'IDLE', stepCount: 9 }
    });

    const { sandbox, hostCalls } = runSandbox(dom, bundled, (msg) => {
      if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
      if (msg.method === 'servers.list') return { workspaceRoot: '', servers: [], detected: [], otherRunning: [] };
      if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
      return undefined;
    });

    try {
      const ctrl = sandbox.__tiangongNative.sessionTabs;
      // 聚焦分屏 2 消息子项，确认准确命中 conv-sp2 并挂载至分屏 2
      for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: pane2Msg });
      assert.equal(ctrl.getCurrentConversationId(), 'conv-sp2');
      assert.ok(pane2Titlebar.querySelector('[data-tiangong-root="session-tabs-bar"]'));

      // 点击带 conv-other Fiber 的侧栏节点：严格保持在 conv-sp2 且三 Tab 留在分屏 2
      for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: sidebarConvRow });
      assert.equal(ctrl.getCurrentConversationId(), 'conv-sp2', '侧栏外层点击不得污染或劫持聚焦分屏会话 ID');
      assert.ok(pane2Titlebar.querySelector('[data-tiangong-root="session-tabs-bar"]'), '点击侧栏后三 Tab 仍须留在分屏 2');

      // 聚焦 pane2Msg 后点击分屏 2 顶栏自有 Tab 按钮（依次触发 pointerdown -> focusin -> click）
      const ctxTabBtn = pane2Titlebar.querySelector('[data-tg-tab="context"]');
      assert.ok(ctxTabBtn);
      for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: ctxTabBtn });
      for (const fn of dom.docListeners.get('focusin') || []) fn({ type: 'focusin', target: ctxTabBtn });
      ctxTabBtn.click();
      await waitFor(() => hostCalls.some((c) => c.method === 'insights.session'));
      assert.equal(ctrl.getCurrentConversationId(), 'conv-sp2', '点击自有 Tab 按钮不得回落为分屏 1');
      assert.equal(ctrl.getActiveTab(), 'context');
      assert.ok(pane2Chat.querySelector('[data-tiangong-root="session-tabs-overlay"]'), '覆层应挂在分屏 2 聊天区');
      const lastSessionCall = hostCalls.filter((c) => c.method === 'insights.session').at(-1);
      assert.equal(lastSessionCall?.params?.conversationId, 'conv-sp2', 'insights.session RPC 参数必须为 conv-sp2');

      // context 态下点击侧栏节点：保持 context 态且会话 ID 仍为 conv-sp2
      for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: sidebarConvRow });
      assert.equal(ctrl.getActiveTab(), 'context', 'context 态点击侧栏不得复位为 chat');
      assert.equal(ctrl.getCurrentConversationId(), 'conv-sp2', 'context 态点击侧栏不得污染会话 ID');
    } finally {
      sandbox.__tiangongNative.dispose();
    }
  }

  // (b) 3 分屏场景：分屏 3 仅在 pane3MoreBtn 挂 conv-sp3；点击无 Fiber 的 pane3.chat 仍保 conv-sp3，移除分屏 3 后回退 conv-sp1
  {
    const dom = createSessionTabsMockDom({
      pathname: '/c/conv-sp1',
      workspaceUri: 'file:///D:/WsOne',
      withTitlebarAnchor: true,
      withOverviewHost: true,
      overviewInsideHost: true
    });

    const splitPane1 = dom.documentObj.createElement('div');
    splitPane1.appendChild(dom.titlebarContainer);
    splitPane1.appendChild(dom.overviewPanelHost);
    dom.rootEl.appendChild(splitPane1);

    const makeSplitPane = (convId, attachOnlyToAnchor = false) => {
      const pane = dom.documentObj.createElement('div');
      const titlebar = dom.documentObj.createElement('div');
      const moreBtn = dom.documentObj.createElement('button');
      moreBtn.setAttribute('data-testid', 'titlebar-more-actions');
      titlebar.appendChild(moreBtn);
      const host = dom.documentObj.createElement('div');
      host.setAttribute('data-testid', 'overview-panel-host');
      const chat = dom.documentObj.createElement('div');
      const overview = dom.documentObj.createElement('aside');
      overview.setAttribute('data-testid', 'overview-panel');
      host.appendChild(chat);
      host.appendChild(overview);
      pane.appendChild(titlebar);
      pane.appendChild(host);
      if (attachOnlyToAnchor) {
        moreBtn.__reactFiber$anc = { memoizedProps: { conversationId: convId }, return: null };
      } else {
        host.__reactFiber$host = { memoizedProps: { conversationId: convId }, return: null };
      }
      dom.rootEl.appendChild(pane);
      return { pane, titlebar, moreBtn, host, chat, overview };
    };

    makeSplitPane('conv-sp2', false);
    const pane3 = makeSplitPane('conv-sp3', true);

    dom.setSummaries({
      'conv-sp1': { title: '分屏 1', status: 'IDLE', stepCount: 2 },
      'conv-sp2': { title: '分屏 2', status: 'IDLE', stepCount: 4 },
      'conv-sp3': { title: '分屏 3', status: 'IDLE', stepCount: 6 }
    });

    const { sandbox } = runSandbox(dom, bundled, (msg) => {
      if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
      if (msg.method === 'servers.list') return { workspaceRoot: '', servers: [], detected: [], otherRunning: [] };
      if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
      return undefined;
    });

    try {
      const ctrl = sandbox.__tiangongNative.sessionTabs;
      // 聚焦分屏 3（仅 pane3.moreBtn 上有 conv-sp3 Fiber）
      for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: pane3.moreBtn });
      assert.equal(ctrl.getCurrentConversationId(), 'conv-sp3');
      assert.ok(pane3.titlebar.querySelector('[data-tiangong-root="session-tabs-bar"]'));

      // 再点击无 Fiber 的 pane3.chat：仍通过同分屏 connectedAnchor 保住 conv-sp3
      for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: pane3.chat });
      assert.equal(ctrl.getCurrentConversationId(), 'conv-sp3', '点击同分屏无 Fiber 聊天区仍应通过 connectedAnchor 识别为 conv-sp3');

      // 移除分屏 3（剩余分屏 1 与分屏 2 仍处于 Split View），触发 sync 后必须回退为存活分屏 conv-sp1
      pane3.pane.remove();
      sandbox.__tiangongNative.refresh();
      assert.equal(ctrl.getCurrentConversationId(), 'conv-sp1', '关闭分屏 3 后不得滞留在已关闭的 conv-sp3，应回退为 URL 对应存活分屏 conv-sp1');
      assert.ok(dom.titlebarContainer.querySelector('[data-tiangong-root="session-tabs-bar"]'));
    } finally {
      sandbox.__tiangongNative.dispose();
    }
  }
});

test('Final Major-2 回归: Split View 单侧折叠/关闭 Overview 时 session-tabs 与 overview-client 零跨分屏串扰', async () => {
  const bundled = await buildSessionTabsBundleInMemory();

  // 用例 1：分屏 1 保留 pane1Overview(conv-sp1)，分屏 2 移除 pane2Overview 且仅 pane2Input 挂 conv-sp2 -> 聚焦分屏 2 切 context 挂 pane2Chat 且 right === '0'
  {
    const dom = createSessionTabsMockDom({
      pathname: '/c/conv-sp1',
      workspaceUri: 'file:///D:/WsOne',
      withTitlebarAnchor: true,
      withOverviewHost: true,
      overviewInsideHost: true
    });

    const splitPane1 = dom.documentObj.createElement('div');
    splitPane1.appendChild(dom.titlebarContainer);
    splitPane1.appendChild(dom.overviewPanelHost);
    dom.rootEl.appendChild(splitPane1);
    dom.overviewPanel.__reactFiber$ov1 = { memoizedProps: { conversationId: 'conv-sp1' }, return: null };

    const splitPane2 = dom.documentObj.createElement('div');
    const pane2Titlebar = dom.documentObj.createElement('div');
    const pane2MoreBtn = dom.documentObj.createElement('button');
    pane2MoreBtn.setAttribute('data-testid', 'titlebar-more-actions');
    pane2Titlebar.appendChild(pane2MoreBtn);
    const pane2Host = dom.documentObj.createElement('div');
    pane2Host.setAttribute('data-testid', 'overview-panel-host');
    const pane2Chat = dom.documentObj.createElement('div');
    const pane2Input = dom.documentObj.createElement('textarea');
    pane2Input.setAttribute('aria-label', 'Message input');
    pane2Input.__reactFiber$in2 = { memoizedProps: { conversationId: 'conv-sp2' }, return: null };
    pane2Chat.appendChild(pane2Input);
    pane2Host.appendChild(pane2Chat);
    // 分屏 2 不包含 overview-panel（模拟用户已折叠/关闭分屏 2 右侧概览面板）
    splitPane2.appendChild(pane2Titlebar);
    splitPane2.appendChild(pane2Host);
    dom.rootEl.appendChild(splitPane2);

    dom.setSummaries({
      'conv-sp1': {
        title: '分屏 1',
        status: 'IDLE',
        stepCount: 3,
        trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/WsOne' }] }
      },
      'conv-sp2': {
        title: '分屏 2',
        status: 'IDLE',
        stepCount: 5,
        trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/WsTwo' }] }
      }
    });

    const { sandbox } = runSandbox(dom, bundled, (msg) => {
      if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
      if (msg.method === 'servers.list') return { workspaceRoot: msg.params.workspaceRoot, servers: [], detected: [], otherRunning: [] };
      if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
      return undefined;
    });

    try {
      const ctrl = sandbox.__tiangongNative.sessionTabs;
      for (const fn of dom.docListeners.get('pointerdown') || []) fn({ type: 'pointerdown', target: pane2Input });
      assert.equal(ctrl.getCurrentConversationId(), 'conv-sp2', '分屏 2 无 Overview 时不得误读分屏 1 的 pane1Overview Fiber');

      ctrl.setActiveTab('context');
      const overlay = pane2Chat.querySelector('[data-tiangong-root="session-tabs-overlay"]');
      assert.ok(overlay, '分屏 2 无 Overview 时覆层应稳定挂载在 pane2Chat 内');
      assert.equal(overlay.style.right, '0', '分屏 2 无 Overview 时不得预留分屏 1 的 Overview 右侧宽度');
    } finally {
      sandbox.__tiangongNative.dispose();
    }
  }

  // 用例 2：分屏 1 移除 pane1Overview，仅分屏 2 保留 pane2Overview(conv-sp2) -> overview-client 挂载至 pane2Overview 且 workspaceRoot === 'D:/WsTwo'
  {
    const dom = createSessionTabsMockDom({
      pathname: '/c/conv-sp1',
      workspaceUri: 'file:///D:/WsOne',
      withTitlebarAnchor: true,
      withOverviewHost: true,
      overviewInsideHost: true
    });

    const splitPane1 = dom.documentObj.createElement('div');
    splitPane1.appendChild(dom.titlebarContainer);
    splitPane1.appendChild(dom.overviewPanelHost);
    dom.rootEl.appendChild(splitPane1);
    // 移除分屏 1 的 overview-panel
    dom.overviewPanel.remove();

    const splitPane2 = dom.documentObj.createElement('div');
    const pane2Titlebar = dom.documentObj.createElement('div');
    const pane2MoreBtn = dom.documentObj.createElement('button');
    pane2MoreBtn.setAttribute('data-testid', 'titlebar-more-actions');
    pane2Titlebar.appendChild(pane2MoreBtn);
    const pane2Host = dom.documentObj.createElement('div');
    pane2Host.setAttribute('data-testid', 'overview-panel-host');
    const pane2Chat = dom.documentObj.createElement('div');
    const pane2Overview = dom.documentObj.createElement('aside');
    pane2Overview.setAttribute('data-testid', 'overview-panel');
    pane2Overview.__reactFiber$ov2 = { memoizedProps: { conversationId: 'conv-sp2' }, return: null };
    pane2Host.appendChild(pane2Chat);
    pane2Host.appendChild(pane2Overview);
    splitPane2.appendChild(pane2Titlebar);
    splitPane2.appendChild(pane2Host);
    dom.rootEl.appendChild(splitPane2);

    dom.setSummaries({
      'conv-sp1': {
        title: '分屏 1',
        status: 'IDLE',
        stepCount: 3,
        trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/WsOne' }] }
      },
      'conv-sp2': {
        title: '分屏 2',
        status: 'IDLE',
        stepCount: 5,
        trajectoryMetadata: { workspaces: [{ workspaceFolderAbsoluteUri: 'file:///D:/WsTwo' }] }
      }
    });

    const { sandbox } = runSandbox(dom, bundled, (msg) => {
      if (msg.method === 'servers.ping') return { ok: true, settings: { enabled: true, globalEnabled: true } };
      if (msg.method === 'servers.list') return { workspaceRoot: msg.params.workspaceRoot, servers: [], detected: [], otherRunning: [] };
      if (msg.method === 'insights.session') return createMockSessionResponse(msg.params.conversationId);
      return undefined;
    });

    try {
      sandbox.__tiangongNative.refresh();
      await waitFor(() => Boolean(pane2Overview.querySelector('[data-tiangong-root="dev-servers"]')));
      assert.equal(
        sandbox.__tiangongNative.getState().workspaceRoot,
        'D:/WsTwo',
        '仅分屏 2 展开 Overview 时必须从 pane2Overview Fiber 解析出 conv-sp2 及其工作区 D:/WsTwo'
      );
    } finally {
      sandbox.__tiangongNative.dispose();
    }
  }
});
