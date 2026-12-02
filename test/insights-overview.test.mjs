import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as esbuild from 'esbuild';

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const VOID_HTML_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr'
]);
const FORBIDDEN_TAGS = new Set(['script', 'link', 'iframe', 'object', 'embed']);

function decodeHtmlEntities(raw) {
  return String(raw || '').replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos|nbsp);/g, (_m, ent) => {
    if (ent === 'amp') return '&';
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    if (ent === 'nbsp') return '\u00a0';
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const code = Number.parseInt(ent.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m;
    }
    if (ent.startsWith('#')) {
      const code = Number.parseInt(ent.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m;
    }
    return _m;
  });
}

function parseAttributes(attrText) {
  const attrs = {};
  let hasAny = false;
  const regex = /([A-Za-z_:][A-Za-z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = regex.exec(attrText)) !== null) {
    const name = match[1];
    if (name.toLowerCase().startsWith('on')) {
      throw new Error(`静态模板严禁包含内联事件属性：${name}`);
    }
    const rawVal = match[2] !== undefined
      ? match[2]
      : (match[3] !== undefined ? match[3] : (match[4] !== undefined ? match[4] : ''));
    attrs[name] = decodeHtmlEntities(rawVal);
    hasAny = true;
  }
  return hasAny ? attrs : null;
}

function parseStaticHtmlToAst(fragment) {
  const rootChildren = [];
  const stack = [{ tag: '#root', lowerTag: '#root', children: rootChildren }];
  const len = fragment.length;
  let pos = 0;

  while (pos < len) {
    const lt = fragment.indexOf('<', pos);
    if (lt === -1) {
      const tail = fragment.slice(pos);
      if (tail && !/^\s+$/.test(tail)) {
        stack[stack.length - 1].children.push(decodeHtmlEntities(tail.replace(/\s+/g, ' ')));
      }
      break;
    }
    if (lt > pos) {
      const textChunk = fragment.slice(pos, lt);
      if (textChunk && !/^\s+$/.test(textChunk)) {
        stack[stack.length - 1].children.push(decodeHtmlEntities(textChunk.replace(/\s+/g, ' ')));
      }
    }
    if (fragment.startsWith('<!--', lt)) {
      const endComment = fragment.indexOf('-->', lt + 4);
      if (endComment === -1) throw new Error('静态模板包含未闭合的 HTML 注释');
      pos = endComment + 3;
      continue;
    }
    let gt = lt + 1;
    let quote = '';
    while (gt < len) {
      const ch = fragment[gt];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      gt += 1;
    }
    if (gt >= len) throw new Error(`静态模板标签未闭合：${fragment.slice(lt, lt + 60)}`);

    const inner = fragment.slice(lt + 1, gt).trim();
    pos = gt + 1;
    if (!inner) continue;

    if (inner.startsWith('/')) {
      const closeName = inner.slice(1).trim().toLowerCase();
      const top = stack[stack.length - 1];
      if (stack.length <= 1 || top.lowerTag !== closeName) {
        throw new Error(`静态模板闭合标签不匹配：期望 </${top.tag}>，实际 </${closeName}>`);
      }
      stack.pop();
      continue;
    }

    const selfClosing = inner.endsWith('/');
    const cleanInner = selfClosing ? inner.slice(0, -1).trim() : inner;
    const tagMatch = cleanInner.match(/^([A-Za-z][A-Za-z0-9:_-]*)([\s\S]*)$/);
    if (!tagMatch) throw new Error(`静态模板标签语法无效：<${inner.slice(0, 60)}>`);

    const tagName = tagMatch[1];
    const lowerTag = tagName.toLowerCase();
    if (FORBIDDEN_TAGS.has(lowerTag)) throw new Error(`静态模板严禁包含标签 <${tagName}>`);
    const attrs = parseAttributes(tagMatch[2]);
    const children = [];
    const node = [tagName, attrs];
    stack[stack.length - 1].children.push(node);

    if (!selfClosing && !VOID_HTML_TAGS.has(lowerTag)) {
      node[2] = children;
      stack.push({ tag: tagName, lowerTag, children, node });
    }
  }

  if (stack.length !== 1) throw new Error(`静态模板存在未闭合标签：<${stack[stack.length - 1].tag}>`);

  function compact(nodes) {
    return nodes.map((n) => {
      if (typeof n === 'string') return n;
      const [t, a, c] = n;
      if (Array.isArray(c) && c.length > 0) return [t, a, compact(c)];
      return a ? [t, a] : [t, null];
    });
  }
  return compact(rootChildren);
}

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

function assertSafeText(label, text, { checkBundleRules = true } = {}) {
  if (checkBundleRules) {
    const forbiddenApiPattern = new RegExp(`\\b(?:${['inner', 'HTML'].join('')}|${['outer', 'HTML'].join('')}|${['insert', 'Adjacent', 'HTML'].join('')})\\b`);
    assert.equal(forbiddenApiPattern.test(text), false, `${label} 严禁包含动态 HTML 注入 API`);
    assert.equal(text.includes(['agy', 'powertools'].join('-')), false, `${label} 严禁包含禁止符号`);
    assert.equal(text.includes('/' + ['main', 'js'].join('.')), false, `${label} 严禁包含禁止抓取路径`);
  }
  assert.equal(/\p{Extended_Pictographic}/u.test(text), false, `${label} 严禁包含 emoji`);
  assert.equal(/\p{Extended_Pictographic}/u.test(decodeJsUnicodeEscapes(text)), false, `${label} 严禁包含转义 emoji`);
}

async function buildSidebarPanelBundleInMemory() {
  const pkgMeta = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8'));
  const pkgVersion = String(pkgMeta.version || '0.8.0').trim();
  const cssText = readFileSync(join(ROOT_DIR, 'src/ui/styles.css'), 'utf8');
  const templateHtml = readFileSync(join(ROOT_DIR, 'src/ui/index.html'), 'utf8');
  const rawLogo = readFileSync(join(ROOT_DIR, 'assets/logo.svg'), 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/\s+class\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\s+stroke\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/<svg\b([^>]*)>/i, (_m, attrs) => `<svg${attrs} stroke="currentColor" stroke-width="8">`);

  const bodyMatch = templateHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  assert.ok(bodyMatch);
  const bodyMarkup = bodyMatch[1]
    .replace(/__TIANGONG_VERSION__/g, () => pkgVersion)
    .replace('<!-- __TIANGONG_LOGO_SVG__ -->', () => rawLogo);

  const panelTemplateAst = parseStaticHtmlToAst(bodyMarkup);
  const navLogoAst = parseStaticHtmlToAst(rawLogo)[0] || null;

  const built = await esbuild.build({
    entryPoints: [join(ROOT_DIR, 'src/sidecar/sidebar-panel.js')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    define: {
      __TIANGONG_VERSION__: JSON.stringify(pkgVersion),
      __TIANGONG_PANEL_TEMPLATE_AST__: JSON.stringify(panelTemplateAst),
      __TIANGONG_PANEL_STYLES_CSS__: JSON.stringify(cssText),
      __TIANGONG_LOGO_AST__: JSON.stringify(navLogoAst)
    },
    write: false,
    minify: true
  });
  return built.outputFiles[0].text;
}

async function buildOverviewModuleInMemory() {
  const built = await esbuild.build({
    entryPoints: [join(ROOT_DIR, 'src/ui/insights-overview.ts')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    globalName: 'TianGongOverviewMod',
    target: 'es2022',
    write: false,
    minify: false
  });
  return built.outputFiles[0].text;
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('等待异步断言条件超时');
}

function createMockDomSandbox() {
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
      this.open = false;
      this.scrollHeight = 400;
      this.scrollTop = 0;
      this.clientHeight = 300;
      this._textContent = '';
      this.shadowRoot = null;
      this.validity = { badInput: false, rangeUnderflow: false, rangeOverflow: false };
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
    get ownerDocument() {
      return documentObj;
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
      sr.activeElement = null;
      sr.getElementById = (id) => sr.querySelector(`#${id}`);
      this.shadowRoot = sr;
      return sr;
    }
    showModal() { this.open = true; }
    close() {
      this.open = false;
      this.dispatch('close', { target: this });
    }
    focus() { this.dispatch('focus', { target: this }); }
    select() {}
    scrollIntoView() {}
    getBoundingClientRect() {
      return this._rect || { left: 0, top: 0, right: 240, bottom: 32, width: 240, height: 32 };
    }
    contains(target) {
      let cur = target;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode || null;
      }
      return false;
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
      this.children.push(child);
      if (this.tagName === 'SELECT' && child.tagName === 'OPTION' && !this.value) {
        this.value = child.value;
      }
      return child;
    }
    append(...nodes) {
      for (const n of nodes) {
        if (typeof n === 'string') {
          this.appendChild(documentObj.createTextNode(n));
        } else if (n) {
          this.appendChild(n);
        }
      }
    }
    insertBefore(child, refNode) {
      if (!refNode) return this.appendChild(child);
      if (child.parentNode) child.remove();
      const idx = this.children.indexOf(refNode);
      if (idx < 0) return this.appendChild(child);
      child.parentNode = this;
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
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) {
      this.listeners.get(type)?.delete(fn);
    }
    dispatch(type, eventObj = {}) {
      const ev = {
        type,
        target: this,
        currentTarget: this,
        button: 0,
        preventDefault() {},
        stopPropagation() {},
        ...eventObj
      };
      let cur = this;
      let stopped = false;
      ev.stopPropagation = () => { stopped = true; };
      while (cur && !stopped) {
        ev.currentTarget = cur;
        for (const fn of cur.listeners.get(type) || []) {
          fn(ev);
        }
        cur = cur.parentNode || null;
      }
    }
    click() {
      this.dispatch('click', { button: 0 });
    }
    matchesSingle(sel) {
      if (this.nodeType !== 1) return false;
      let rest = sel.trim();
      if (!rest) return false;
      const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
      if (tagMatch) {
        if (this.tagName !== tagMatch[1].toUpperCase()) return false;
        rest = rest.slice(tagMatch[0].length);
      }
      while (rest.length > 0) {
        if (rest.startsWith('#')) {
          const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
          if (!m || this.id !== m[1]) return false;
          rest = rest.slice(m[0].length);
        } else if (rest.startsWith('.')) {
          const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
          if (!m || !this.classList.contains(m[1])) return false;
          rest = rest.slice(m[0].length);
        } else if (rest.startsWith('[')) {
          const m = rest.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/);
          if (!m) return false;
          const [, attr, val] = m;
          if (val === undefined) {
            if (!this.hasAttribute(attr)) return false;
          } else if (this.getAttribute(attr) !== val) {
            return false;
          }
          rest = rest.slice(m[0].length);
        } else {
          return false;
        }
      }
      return true;
    }
    querySelectorAll(selector) {
      const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
      const found = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (c.nodeType === 1 && parts.some((p) => c.matchesSingle(p))) {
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

  const sidebarNav = new MockNode('nav');
  sidebarNav.setAttribute('data-testid', 'sidebar-navigation-items');
  sidebarNav._rect = { left: 0, top: 0, right: 248, bottom: 800, width: 248, height: 800 };

  const customizationsLink = new MockNode('a');
  customizationsLink.setAttribute('href', '/customizations');
  customizationsLink.textContent = '自定义';
  sidebarNav.appendChild(customizationsLink);
  body.appendChild(sidebarNav);

  const docListeners = new Map();
  const winListeners = new Map();

  documentObj = {
    hidden: false,
    head,
    body,
    documentElement,
    createElement: (tag) => new MockNode(tag),
    createElementNS: (_ns, tag) => new MockNode(tag),
    createTextNode: (text) => {
      const n = new MockNode('#TEXT');
      n._textContent = String(text ?? '');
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

  const windowObj = {
    innerHeight: 900,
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

  return {
    MockNode,
    documentObj,
    windowObj,
    head,
    body,
    sidebarNav,
    customizationsLink
  };
}

function makeDefaultSettings() {
  return {
    schemaVersion: 1,
    enabled: true,
    autoUpdate: {
      autoCheckOnStart: true,
      autoInstallOnIdle: true,
      checkIntervalHours: 6,
      repository: 'jlxzl/TianGong'
    },
    modules: {
      quotaGuard: {
        enabled: true,
        quota: {
          enabled: true,
          freshnessMinutes: 10,
          singleSession5hWindDownPct: 3,
          swarm5hSoftFreezePct: 5,
          swarm5hHardWindDownPct: 3,
          weeklySoftFreezePct: 2,
          weeklyWindDownPct: 2,
          blockThirdPartyPool: true
        },
        cacheProtection: {
          coldStartBreakerEnabled: true,
          coldStartMinCtxTokens: 150000,
          coldStartIdleMinutes: 60,
          blockDuplicateSameModelSwitch: true,
          blockLargeCtxModelSwitch: true,
          largeCtxSwitchThresholdTokens: 150000,
          largeCtxSwitchAction: 'deny'
        },
        modelRouting: {
          requireExplicitSwarmModel: true,
          autoFillModelByRoleName: false,
          enforceMonitorModel: true,
          enforceResearchSubagentFlash: true,
          researchSubagentModel: 'flash',
          roles: {
            l1Core: 'gemini-4-neon-xhigh',
            codeReviewer: 'gemini-4-neon-xhigh',
            visualReviewer: 'gemini-4-neon-xhigh',
            l2Worker: 'gemini-4-hydrogen-xhigh',
            fixer: 'gemini-4-hydrogen-xhigh',
            monitor: 'gemini-4-hydrogen-low'
          }
        },
        swarmWorkflow: {
          autoReviewLoopEnabled: true,
          stopGateRequireReview: true,
          escalationRetryLimit: 2
        }
      },
      devServers: {
        enabled: true,
        overviewPanelEnabled: true,
        agentToolsEnabled: true,
        autoEnableCdp: true,
        autoDetectEnabled: true,
        stopOnHostExit: true,
        maxLogLines: 1000,
        readyTimeoutSec: 30,
        showOtherWorkspaces: true
      },
      insights: {
        enabled: true,
        sessionTabsEnabled: true,
        resetTabOnConversationChange: true,
        fleetTabVisibility: 'always',
        defaultOverviewRange: '7d',
        defaultTimelineGranularity: 'turn',
        defaultTimelineMode: 'total'
      }
    }
  };
}

function makeMockOverviewResponse(params = {}) {
  const range = params.range || '7d';
  const selectedDate = params.date || '';
  const selectedWorkspace = params.workspace || '';
  const query = params.query || '';
  const sort = params.sort || 'recent';
  const page = Number(params.page) || 1;
  const pageSize = Number(params.pageSize) || 24;

  const heatmapDays = [];
  for (let i = 0; i < 56; i++) {
    const dayOffset = 55 - i;
    const d = new Date(Date.UTC(2026, 11, 1) - dayOffset * 86400_000);
    const key = d.toISOString().slice(0, 10);
    heatmapDays.push({
      date: key,
      calls: i % 5 === 0 ? 0 : 12 + i,
      totalTokens: i % 5 === 0 ? 0 : (10000 + i * 2500),
      estimatedCostUsd: i % 5 === 0 ? 0 : Number((0.05 + i * 0.01).toFixed(3)),
      sessionsCount: i % 5 === 0 ? 0 : (1 + (i % 4)),
      level: i % 5
    });
  }

  const dailySeries = range === '1d'
    ? [{
      date: selectedDate || '2026-12-01',
      sessionsCount: 2,
      calls: 18,
      turnsCount: 9,
      inputTokens: 45000,
      cacheReadTokens: 320000,
      outputTokens: 16000,
      thinkingTokens: 9000,
      answerTokens: 7000,
      totalTokens: 381000,
      cacheHitRatePct: 87.7,
      estimatedCostUsd: 1.42,
      unexpectedDrops: 1,
      unexpectedWasteUsd: 0.18,
      activeDurationMs: 92000
    }]
    : Array.from({ length: range === '30d' ? 30 : 7 }, (_, idx) => ({
      date: `2026-11-${String(24 + (idx % 7)).padStart(2, '0')}`,
      sessionsCount: 3 + (idx % 3),
      calls: 20 + idx * 2,
      turnsCount: 10 + idx,
      inputTokens: 50000 + idx * 5000,
      cacheReadTokens: 400000 + idx * 20000,
      outputTokens: 18000 + idx * 1000,
      thinkingTokens: 10000 + idx * 500,
      answerTokens: 8000 + idx * 500,
      totalTokens: 468000 + idx * 26000,
      cacheHitRatePct: 89.2,
      estimatedCostUsd: Number((1.2 + idx * 0.15).toFixed(2)),
      unexpectedDrops: idx === 2 ? 2 : 0,
      unexpectedWasteUsd: idx === 2 ? 0.34 : 0,
      activeDurationMs: 120000 + idx * 10000
    }));

  const allSessions = [
    {
      conversationId: 'conv-target-1',
      title: '天工上下文洞察主会话',
      workspaceName: 'TianGong',
      workspacePath: 'D:/Demo/TianGong',
      model: 'gemini-4-neon-xhigh',
      modelLabel: 'Gemini 4 Neon',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      isRunning: true,
      isChild: false,
      agentName: '',
      parentConversationId: '',
      childCount: 2,
      turnsCount: 14,
      stepsCount: 42,
      latestCtxTokens: 162000,
      contextMaxTokens: 200000,
      contextFillPct: 81.0,
      totalInputTokens: 540000,
      cacheReadTokens: 486000,
      outputTokens: 36000,
      thinkingTokens: 21000,
      answerTokens: 15000,
      cacheHitRatePct: 90.0,
      estimatedCostUsd: 2.35,
      unexpectedDrops: 1,
      unexpectedWasteUsd: 0.24,
      activeDurationMs: 185000,
      lastActiveMs: Date.UTC(2026, 11, 1, 14, 20, 0),
      lastDropCause: 'prefix_rule_changed'
    },
    {
      conversationId: 'conv-target-2',
      title: '侧栏样式与路由适配子任务',
      workspaceName: 'OtherProj',
      workspacePath: 'D:/proj/OtherProj',
      model: 'gemini-4-hydrogen-xhigh',
      modelLabel: 'Gemini 4 Hydrogen',
      status: 'CASCADE_RUN_STATUS_IDLE',
      isRunning: false,
      isChild: true,
      agentName: 'wave3-overview',
      parentConversationId: 'conv-target-1',
      childCount: 0,
      turnsCount: 6,
      stepsCount: 19,
      latestCtxTokens: 64000,
      contextMaxTokens: 200000,
      contextFillPct: 32.0,
      totalInputTokens: 180000,
      cacheReadTokens: 162000,
      outputTokens: 14000,
      thinkingTokens: 8000,
      answerTokens: 6000,
      cacheHitRatePct: 90.0,
      estimatedCostUsd: 0.68,
      unexpectedDrops: 0,
      unexpectedWasteUsd: 0,
      activeDurationMs: 65000,
      lastActiveMs: Date.UTC(2026, 11, 1, 13, 10, 0),
      lastDropCause: null
    }
  ];

  const filtered = allSessions.filter((s) => {
    if (selectedWorkspace && s.workspacePath !== selectedWorkspace && s.workspaceName !== selectedWorkspace) {
      return false;
    }
    if (query) {
      const q = query.toLowerCase();
      return s.title.toLowerCase().includes(q) || s.modelLabel.toLowerCase().includes(q) || q === 'writing-plans' || q === 'read_file' || q === 'git';
    }
    return true;
  });

  return {
    schemaVersion: 1,
    updatedAt: Date.UTC(2026, 11, 1, 14, 30, 0),
    range,
    selectedDate,
    selectedWorkspace,
    query,
    sort,
    kpi: {
      sessionsCount: filtered.length,
      turnsCount: 20,
      stepsCount: 61,
      totalInputTokens: 720000,
      uncachedInputTokens: 72000,
      cacheReadTokens: 648000,
      outputTokens: 50000,
      thinkingTokens: 29000,
      answerTokens: 21000,
      totalTokens: 770000,
      cacheHitRatePct: 90.0,
      estimatedCostUsd: 3.03,
      unexpectedDrops: 1,
      unexpectedWasteUsd: 0.24,
      activeDurationMs: 250000
    },
    dailySeries,
    heatmapDays,
    topSkills: [
      { name: 'writing-plans', count: 5, sharePct: 62.5, extra: '2 个会话' },
      { name: 'systematic-debugging', count: 3, sharePct: 37.5, extra: '1 个会话' }
    ],
    topTools: [
      { name: 'read_file', count: 28, sharePct: 58.3, extra: '2 个会话' },
      { name: 'run_command', count: 20, sharePct: 41.7, extra: '2 个会话' }
    ],
    topCommands: [
      { name: 'git', count: 14, sharePct: 70.0, extra: '2 个会话' },
      { name: 'node', count: 6, sharePct: 30.0, extra: '1 个会话' }
    ],
    models: [
      {
        model: 'gemini-4-neon-xhigh',
        label: 'Gemini 4 Neon',
        calls: 14,
        inputTokens: 54000,
        cacheReadTokens: 486000,
        outputTokens: 36000,
        estimatedCostUsd: 2.35,
        cacheHitRatePct: 90.0
      },
      {
        model: 'gemini-4-hydrogen-xhigh',
        label: 'Gemini 4 Hydrogen',
        calls: 6,
        inputTokens: 18000,
        cacheReadTokens: 162000,
        outputTokens: 14000,
        estimatedCostUsd: 0.68,
        cacheHitRatePct: 90.0
      }
    ],
    composition: [
      { key: 'prefixLocal', label: '本机规则与插件前缀', tone: 'indigo', tokens: 24000, sharePct: 12.0 },
      { key: 'prefixHost', label: '宿主内置底座', tone: 'slate', tokens: 32000, sharePct: 16.0 },
      { key: 'user', label: '用户消息', tone: 'blue', tokens: 44000, sharePct: 22.0 },
      { key: 'tools', label: '工具调用与返回', tone: 'cyan', tokens: 60000, sharePct: 30.0 },
      { key: 'thinking', label: '思考推理', tone: 'purple', tokens: 25000, sharePct: 12.5 },
      { key: 'answer', label: '助手回答', tone: 'emerald', tokens: 15000, sharePct: 7.5 }
    ],
    workspaces: [
      {
        name: 'TianGong',
        path: 'D:/Demo/TianGong',
        sessionsCount: 1,
        totalTokens: 576000,
        estimatedCostUsd: 2.35,
        lastActiveMs: Date.UTC(2026, 11, 1, 14, 20, 0)
      },
      {
        name: 'OtherProj',
        path: 'D:/proj/OtherProj',
        sessionsCount: 1,
        totalTokens: 194000,
        estimatedCostUsd: 0.68,
        lastActiveMs: Date.UTC(2026, 11, 1, 13, 10, 0)
      }
    ],
    sessions: filtered,
    totalSessions: 48,
    page,
    pageSize
  };
}

test('insights-overview 静态编码、打包体积与模板门禁校验', async () => {
  const checkedFiles = [
    'src/ui/insights-overview.ts',
    'src/ui/index.html',
    'src/ui/app.ts',
    'src/ui/styles.css',
    'src/sidecar/sidebar-panel.js'
  ];

  for (const rel of checkedFiles) {
    const buf = readFileSync(join(ROOT_DIR, rel));
    assert.notDeepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${rel} 不得带 UTF-8 BOM`);
    assertSafeText(rel, buf.toString('utf8'), { checkBundleRules: true });
  }

  const templateHtml = readFileSync(join(ROOT_DIR, 'src/ui/index.html'), 'utf8');
  assert.ok(templateHtml.includes('v__TIANGONG_VERSION__'));
  assert.match(templateHtml, /启动时自动检查更新/);
  assert.match(templateHtml, /空闲时自动热更新/);
  assert.ok(templateHtml.includes('id="weekly-soft-pct"'));
  assert.ok(templateHtml.includes('events-stats-bar'));
  assert.ok(templateHtml.includes('id="stat-lightweight-count"'));
  assert.ok(templateHtml.includes('id="stat-blocked-count"'));
  assert.ok(templateHtml.includes('id="stat-total-saved"'));
  assert.ok(templateHtml.includes('id="stat-cache-hit-rate"'));
  assert.ok(templateHtml.includes('value="CacheMonitor"'));
  assert.ok(templateHtml.includes('value="anomaly"'));
  assert.ok(templateHtml.includes('value="rolled-back"'));
  assert.ok(templateHtml.includes('value="failed"'));
  assert.equal(/step="10"|step="5"/.test(templateHtml), false);
  assert.equal(/<script\b/i.test(templateHtml), false);
  assert.equal(/<link[^>]+href=["']https?:/i.test(templateHtml), false);

  const sidebarBundle = await buildSidebarPanelBundleInMemory();
  assert.ok(sidebarBundle.length > 5000 && Buffer.byteLength(sidebarBundle, 'utf8') < 1024 * 1024);
  assertSafeText('in-memory sidebar-panel bundle', sidebarBundle);
});

test('insights-overview 挂载为 /tiangong 默认页签、筛选联动、Router 跳转与设置保存闭环', async () => {
  const bundleCode = await buildSidebarPanelBundleInMemory();
  const dom = createMockDomSandbox();

  const navigated = [];
  const rpcCalls = [];
  let currentSettings = makeDefaultSettings();
  const eventListeners = new Set();

  const parentRoute = {
    children: [],
    addChildren(next) {
      this.children = next;
    }
  };
  const locationObj = { pathname: '/c/conv-0' };
  const mockRouter = {
    routesById: {
      '/manager-layout/manager-landing-layout': parentRoute
    },
    options: { routeTree: {} },
    routeTree: {},
    buildRouteTree() {},
    update() {},
    load() {},
    navigate(opts) {
      navigated.push(opts);
      locationObj.pathname = opts.to;
      return Promise.resolve();
    }
  };
  dom.customizationsLink.__reactFiber$router = {
    tag: 10,
    memoizedProps: { value: mockRouter },
    return: null
  };

  let routeCleanup = null;
  let routeHostEl = null;

  const sandbox = {
    document: dom.documentObj,
    window: dom.windowObj,
    location: locationObj,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    navigator: {},
    HTMLInputElement: class {},
    HTMLSelectElement: class {},
    React: {
      createElement(type, props) {
        return { type, props };
      },
      useRef(init) {
        return { current: init };
      },
      useEffect(fn) {
        routeHostEl = new dom.MockNode('div');
        dom.body.appendChild(routeHostEl);
        const refContainer = sandbox.React._lastRef;
        if (refContainer) refContainer.current = routeHostEl;
        routeCleanup = fn();
      }
    },
    createFileRoute: (path) => (opts) => ({
      options: { path, ...opts },
      update(p) { Object.assign(this.options, p); }
    }),
    __tiangongNative: {
      active: true,
      registerCleanup() {},
      registerOwnNode() {},
      registerSync(fn) { sandbox.__syncFn = fn; },
      onEvent(fn) {
        eventListeners.add(fn);
        return () => eventListeners.delete(fn);
      },
      callHost(method, params) {
        rpcCalls.push({ method, params: params ? structuredClone(params) : {} });
        if (method === 'panel.getState') {
          return Promise.resolve({
            version: '0.8.0',
            settings: structuredClone(currentSettings),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.8.0' },
            catalog: {
              models: [
                { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] },
                { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', efforts: ['low', 'medium', 'high', 'xhigh'] }
              ],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [
                { id: 'flash_lite', label: 'flash_lite' },
                { id: 'flash', label: 'flash' },
                { id: 'pro', label: 'pro' },
                { id: 'inherit', label: 'inherit' }
              ]
            }
          });
        }
        if (method === 'panel.saveSettings') {
          const p = params?.patch || {};
          if (p.modules?.insights) {
            currentSettings.modules.insights = {
              ...currentSettings.modules.insights,
              ...p.modules.insights
            };
          }
          return Promise.resolve({
            savedAt: Date.now(),
            settings: structuredClone(currentSettings),
            quota: { available: false, fiveHour: null, weekly: null },
            updateState: { status: 'current', currentVersion: '0.8.0' }
          });
        }
        if (method === 'insights.overview') {
          return Promise.resolve(makeMockOverviewResponse(params));
        }
        if (method === 'panel.getRuntimeHealth') {
          return Promise.resolve({
            checkedAt: Date.now(),
            overallStatus: 'ok',
            sidecar: {
              id: 'tiangong-bridge',
              version: '0.8.3',
              pid: 4321,
              startedAt: Date.now() - 120_000,
              uptimeMs: 120_000,
              dataDir: '/tmp/tiangong',
              runningServersCount: 1
            },
            cdp: { connected: true, attachedWindows: 1, everConnected: true, lastError: '', portFile: '' },
            launcher: { patchedLaunchers: [], blockedUntil: null, autoRelaunchAttempts: 0, lastPromptAt: null, lastRelaunchAt: null, lastReadyAt: null },
            tasks: [
              { id: 'quotaSampler', name: '额度周期采样器', description: '采集余额', status: 'ok', enabled: true, intervalMs: 60_000, lastRunAt: Date.now(), lastOkAt: Date.now(), summary: '5h 82.0% / 周 91.0%', error: '', canTrigger: true },
              { id: 'cacheMonitor', name: '缓存命中监测', description: '统计缓存', status: 'ok', enabled: true, intervalMs: 45_000, lastRunAt: Date.now(), lastOkAt: Date.now(), summary: '24h 命中 88.0%', error: '', canTrigger: true },
              { id: 'contextLedger', name: '上下文账本与指纹扫描', description: '增量索引', status: 'ok', enabled: true, intervalMs: 60_000, lastRunAt: Date.now(), lastOkAt: Date.now(), summary: '扫描 3 个文件', error: '', canTrigger: true },
              { id: 'pricingSync', name: '官方定价在线同步', description: '同步官方费率', status: 'ok', enabled: true, intervalMs: 86_400_000, lastRunAt: Date.now(), lastOkAt: Date.now(), summary: '实时同步 10 项', error: '', canTrigger: true },
              { id: 'autoUpdate', name: '自动更新检查器', description: '检查更新', status: 'ok', enabled: true, intervalMs: 21_600_000, lastRunAt: Date.now(), lastOkAt: Date.now(), summary: '已是最新', error: '', canTrigger: true }
            ]
          });
        }
        if (method === 'panel.runServiceTask') {
          return Promise.resolve({
            ok: true,
            taskId: params?.taskId,
            detail: { ok: true },
            runtimeHealth: {
              checkedAt: Date.now(),
              overallStatus: 'ok',
              sidecar: { id: 'tiangong-bridge', version: '0.8.3', pid: 4321, startedAt: Date.now() - 125_000, uptimeMs: 125_000, dataDir: '/tmp/tiangong', runningServersCount: 1 },
              cdp: { connected: true, attachedWindows: 1, everConnected: true, lastError: '', portFile: '' },
              launcher: null,
              tasks: [
                { id: 'quotaSampler', name: '额度周期采样器', description: '采集余额', status: 'ok', enabled: true, intervalMs: 60_000, lastRunAt: Date.now(), lastOkAt: Date.now(), summary: '5h 80.0% / 周 90.0%', error: '', canTrigger: true }
              ]
            },
            panelStateSlice: {
              quota: { available: false, fiveHour: null, weekly: null }
            }
          });
        }
        if (method === 'panel.getCapabilities') {
          return Promise.resolve({
            generatedAt: Date.now(),
            injectedPromptPreview: '【天工实时配置表】\n- L1攻坚: gemini-4-neon-xhigh',
            roles: [
              { key: 'l1Core', label: 'L1 攻坚', modelId: 'gemini-4-neon-xhigh', modelLabel: 'Gemini 4 Neon (XHigh)' }
            ],
            guardSummary: {
              globalEnabled: true,
              quotaGuardEnabled: true,
              quotaEnabled: true,
              blockThirdPartyPool: true,
              coldStartBreakerEnabled: true,
              coldStartMinCtxK: 150,
              coldStartIdleMinutes: 60,
              autoReviewLoopEnabled: true,
              stopGateRequireReview: true,
              escalationRetryLimit: 2,
              singleSession5hPct: 3,
              swarm5hSoftPct: 5,
              swarm5hHardPct: 3,
              weeklySoftPct: 2,
              weeklyHardPct: 2
            },
            hooks: [
              { event: 'SessionStart', configured: true, active: true, matcher: '*', description: '注入配表' }
            ],
            mcp: {
              serverName: 'tiangong',
              configured: true,
              active: true,
              tools: [
                { name: 'dev_server_list', summary: '列出开发服务器', enabled: true }
              ]
            },
            rules: {
              id: 'rules/AGENTS.md',
              title: '天工编排协议',
              relativePath: 'rules/AGENTS.md',
              exists: true,
              bytes: 120,
              headings: ['天工编排协议', '1. Swarm 编排'],
              content: '# 天工编排协议\n测试正文'
            },
            skills: [
              {
                id: 'handoff',
                name: 'handoff',
                description: '执行安全收工交接',
                relativePath: 'skills/handoff/SKILL.md',
                bytes: 80,
                content: '---\nname: handoff\n---\n收工交接流程'
              }
            ]
          });
        }
        return Promise.resolve({});
      }
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console
  };
  const origUseRef = sandbox.React.useRef;
  sandbox.React.useRef = (init) => {
    const r = origUseRef(init);
    sandbox.React._lastRef = r;
    return r;
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(bundleCode, sandbox);

  // 左侧栏仅挂载唯一「天工」入口
  const triggers = dom.sidebarNav.querySelectorAll('[data-testid="tiangong-sidebar-trigger"]');
  assert.equal(triggers.length, 1, '左侧栏必须只保留唯一天工入口');

  // 触发原生 /tiangong 路由组件挂载
  const tgRoute = parentRoute.children.find((r) => r.options.path === '/tiangong');
  assert.ok(tgRoute);
  tgRoute.options.component();
  const sr = routeHostEl.shadowRoot;
  assert.ok(sr, '主面板应挂载在 ShadowRoot 内部');

  // 验证顶层 5 个分域主导航顺序（4 个查看/运控页 + 独立设置中心）及默认选中「用量洞察」
  const primaryTabEls = sr.querySelector('.primary-tablist').querySelectorAll('[role="tab"]');
  assert.deepEqual(
    primaryTabEls.map((el) => el.id),
    ['tab-insights', 'tab-dev-servers', 'tab-guard', 'tab-services', 'tab-settings']
  );
  assert.equal(sr.getElementById('tab-insights').getAttribute('aria-selected'), 'true');
  assert.equal(sr.getElementById('panel-insights').hasAttribute('hidden'), false);
  assert.equal(sr.getElementById('panel-settings').hasAttribute('hidden'), true);
  assert.equal(sr.getElementById('subtab-insights-overview').getAttribute('aria-selected'), 'true');
  assert.equal(sr.getElementById('subpanel-insights-quota').hasAttribute('hidden'), true);

  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').length >= 1);
  await waitFor(() => sr.querySelectorAll('.tg-ov-session-card').length === 2);

  // 校验首次查询参数、KPI、柱状图、56 天热力图、环形图与模型分布
  const firstOverviewCall = rpcCalls.find((c) => c.method === 'insights.overview');
  assert.equal(firstOverviewCall.params.range, '7d');
  assert.equal(sr.querySelectorAll('.tg-ov-kpi-card').length, 5);
  assert.ok(sr.querySelector('[data-kpi="tokens"]').textContent.includes('未命中'));
  assert.ok(sr.querySelector('[data-kpi="cache"]').classList.contains('is-danger'));
  assert.equal(sr.querySelectorAll('.tg-ov-bar-col').length, 7);
  assert.equal(sr.querySelectorAll('.tg-ov-heat-cell').length, 56);
  assert.equal(sr.querySelectorAll('.tg-ov-donut-arc').length, 6);

  // 切换时间范围 1d -> 30d
  const prevOverviewCount = rpcCalls.filter((c) => c.method === 'insights.overview').length;
  sr.querySelector('[data-range="1d"]').click();
  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').length > prevOverviewCount);
  assert.equal(rpcCalls.filter((c) => c.method === 'insights.overview').at(-1).params.range, '1d');

  // 点击 7 天柱状图某天悬停与点击筛选
  const barCols = sr.querySelectorAll('.tg-ov-bar-col');
  assert.ok(barCols.length > 0);
  barCols[0].dispatch('mouseenter');
  assert.ok(sr.querySelector('[data-role="daily-detail-readout"]').textContent.includes(barCols[0].getAttribute('data-date')));
  const barDate = barCols[0].getAttribute('data-date');
  barCols[0].click();
  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').at(-1).params.date === barDate);
  sr.querySelector('[data-action="clear-date"]').click();
  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').at(-1).params.date === undefined);

  // 点击 8 周热力图某天筛选与取消
  const heatCell = sr.querySelectorAll('.tg-ov-heat-cell')[10];
  const pickedDate = heatCell.getAttribute('data-date');
  heatCell.dispatch('mouseenter');
  assert.ok(sr.querySelector('[data-role="heatmap-detail-readout"]').textContent.includes(pickedDate));
  heatCell.click();
  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').at(-1).params.date === pickedDate);
  assert.equal(sr.querySelector('[data-role="selected-date-chip"]').hidden, false);

  sr.querySelector('[data-action="clear-date"]').click();
  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').at(-1).params.date === undefined);
  assert.equal(sr.querySelector('[data-role="selected-date-chip"]').hidden, true);

  // 点击技能 / 工具 / 命令排行筛选，再次点击清除
  const skillBtn = sr.querySelector('[data-rank-kind="skill"][data-rank-name="writing-plans"]');
  assert.ok(skillBtn);
  skillBtn.click();
  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').at(-1).params.query === 'writing-plans');
  assert.equal(sr.querySelector('[data-role="search-input"]').value, 'writing-plans');

  sr.querySelector('[data-rank-kind="tool"][data-rank-name="read_file"]').click();
  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').at(-1).params.query === 'read_file');

  sr.querySelector('[data-rank-kind="command"][data-rank-name="git"]').click();
  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').at(-1).params.query === 'git');

  sr.querySelector('[data-rank-kind="command"][data-rank-name="git"]').click();
  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').at(-1).params.query === undefined);

  // 点击工作区胶囊筛选与取消
  const wsPill = sr.querySelector('.tg-ov-ws-pill[data-workspace="D:/Demo/TianGong"]');
  assert.ok(wsPill);
  wsPill.click();
  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').at(-1).params.workspace === 'D:/Demo/TianGong');
  sr.querySelector('.tg-ov-ws-pill[data-workspace=""]').click();
  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').at(-1).params.workspace === undefined);

  // 搜索防抖（250ms）与排序切换
  const searchEl = sr.querySelector('[data-role="search-input"]');
  searchEl.value = 'Neon';
  searchEl.dispatch('input');
  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').at(-1).params.query === 'Neon');

  const sortEl = sr.querySelector('[data-role="sort-select"]');
  sortEl.value = 'cost';
  sortEl.dispatch('change');
  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').at(-1).params.sort === 'cost');

  // 清除搜索后切换分页
  sr.querySelector('[data-action="clear-query"]').click();
  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').at(-1).params.query === undefined);
  sr.querySelector('[data-page-action="next"]').click();
  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').at(-1).params.page === 2);

  // 顶部「刷新」按钮在 insights 页签触发 forceRefresh: true
  const beforeForceCount = rpcCalls.filter((c) => c.method === 'insights.overview').length;
  sr.getElementById('btn-refresh').click();
  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').length > beforeForceCount);
  assert.equal(rpcCalls.filter((c) => c.method === 'insights.overview').at(-1).params.forceRefresh, true);

  // 收到 insights-updated 推送静默刷新
  const beforePushCount = rpcCalls.filter((c) => c.method === 'insights.overview').length;
  for (const listener of eventListeners) {
    listener('insights-updated', { changed: true });
  }
  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').length > beforePushCount);
  assert.equal(rpcCalls.filter((c) => c.method === 'insights.overview').at(-1).params.forceRefresh, false);

  // 点击会话卡片触发宿主 TanStack Router 跳转 /c/<id>
  const card = sr.querySelector('[data-conversation-id="conv-target-1"]');
  assert.ok(card);
  card.click();
  await waitFor(() => navigated.some((n) => n.to === '/c/conv-target-1'));
  assert.equal(locationObj.pathname, '/c/conv-target-1');

  // 切换用量洞察二级视图：会话与上下文 <-> 额度周期与校准
  sr.getElementById('subtab-insights-quota').click();
  assert.equal(sr.getElementById('subtab-insights-quota').getAttribute('aria-selected'), 'true');
  assert.equal(sr.getElementById('subpanel-insights-quota').hasAttribute('hidden'), false);
  assert.equal(sr.getElementById('subpanel-insights-overview').hasAttribute('hidden'), true);
  sr.getElementById('subtab-insights-overview').click();
  assert.equal(sr.getElementById('subpanel-insights-overview').hasAttribute('hidden'), false);

  // 点击「偏好设置」精准跳转至「设置 › 界面与视图」并完整修改保存 modules.insights.*
  sr.querySelector('[data-action="open-settings"]').click();
  assert.equal(sr.getElementById('tab-settings').getAttribute('aria-selected'), 'true');
  assert.equal(sr.getElementById('snav-ui').classList.contains('is-active'), true);
  assert.equal(sr.getElementById('sec-settings-ui').hasAttribute('hidden'), false);
  assert.equal(sr.getElementById('sec-settings-agent').hasAttribute('hidden'), true);
  const fsInsights = sr.getElementById('fs-insights');
  assert.ok(fsInsights);

  const insEnabled = sr.getElementById('insights-enabled');
  const insTabs = sr.getElementById('insights-session-tabs');
  const insReset = sr.getElementById('insights-reset-tab');
  const insFleet = sr.getElementById('insights-fleet-visibility');
  const insRange = sr.getElementById('insights-default-range');
  const insGran = sr.getElementById('insights-timeline-granularity');
  const insMode = sr.getElementById('insights-timeline-mode');

  insEnabled.checked = false;
  insEnabled.dispatch('change');
  insTabs.checked = false;
  insTabs.dispatch('change');
  insReset.checked = false;
  insReset.dispatch('change');
  insFleet.value = 'when-children';
  insFleet.dispatch('change');
  insRange.value = '30d';
  insRange.dispatch('change');
  insGran.value = 'step';
  insGran.dispatch('change');
  insMode.value = 'delta';
  insMode.dispatch('change');

  await waitFor(() => rpcCalls.filter((c) => c.method === 'panel.saveSettings').length >= 1);
  const lastSave = rpcCalls.filter((c) => c.method === 'panel.saveSettings').at(-1);
  assert.deepEqual(lastSave.params.patch.modules.insights, {
    enabled: false,
    sessionTabsEnabled: false,
    resetTabOnConversationChange: false,
    fleetTabVisibility: 'when-children',
    defaultOverviewRange: '30d',
    defaultTimelineGranularity: 'step',
    defaultTimelineMode: 'delta'
  });

  // defaultOverviewRange 改成 30d 后自动同步到洞察视图
  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').at(-1).params.range === '30d');

  // 切至「守护与能力 › 生效能力与配表」，验证只读清单与原文预览弹窗
  sr.getElementById('tab-guard').click();
  sr.getElementById('subtab-guard-capabilities').click();
  await waitFor(() => rpcCalls.some((c) => c.method === 'panel.getCapabilities'));
  await waitFor(() => sr.getElementById('cap-prompt-preview').textContent.includes('天工实时配置表'));
  const previewBtn = sr.querySelector('[data-preview-doc="rules/AGENTS.md"]');
  assert.ok(previewBtn, '应渲染 rules/AGENTS.md 只读预览按钮');
  previewBtn.click();
  assert.equal(sr.getElementById('doc-preview-dialog').open, true);
  assert.ok(sr.getElementById('doc-preview-body').textContent.includes('测试正文'));
  sr.getElementById('btn-doc-close').click();
  sr.getElementById('doc-preview-dialog').dispatch('close');
  assert.equal(sr.getElementById('doc-preview-dialog').open, false);
  assert.equal(sr.getElementById('doc-preview-body').textContent, '');

  // 验证漫游 tabindex 随切换同步
  assert.equal(sr.getElementById('tab-guard').getAttribute('tabindex'), '0');
  assert.equal(sr.getElementById('tab-insights').getAttribute('tabindex'), '-1');
  assert.equal(sr.getElementById('subtab-guard-capabilities').getAttribute('tabindex'), '0');
  assert.equal(sr.getElementById('subtab-guard-audit').getAttribute('tabindex'), '-1');

  // 切至「后台服务」，验证 5 项任务渲染与单任务手动触发
  sr.getElementById('tab-services').click();
  await waitFor(() => sr.querySelector('[data-service-task="quotaSampler"]'));
  sr.querySelector('[data-service-task="quotaSampler"]').click();
  await waitFor(() => rpcCalls.some((c) => c.method === 'panel.runServiceTask' && c.params.taskId === 'quotaSampler'));
  await waitFor(() => sr.getElementById('services-tasks-tbody').textContent.includes('5h 80.0%'));

  // 非当前页签收到 insights-updated 后，切回「用量洞察」时触发静默刷新
  const countWhileAway = rpcCalls.filter((c) => c.method === 'insights.overview').length;
  for (const listener of eventListeners) {
    listener('insights-updated', { changed: true });
  }
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(rpcCalls.filter((c) => c.method === 'insights.overview').length, countWhileAway);
  sr.getElementById('tab-insights').click();
  assert.equal(sr.getElementById('tab-insights').getAttribute('aria-selected'), 'true');
  await waitFor(() => rpcCalls.filter((c) => c.method === 'insights.overview').length > countWhileAway);

  if (typeof routeCleanup === 'function') routeCleanup();
});

test('insights-overview 覆层降级模式下跳转会话自动关闭覆层与竞态/错误防护', async () => {
  // 场景 A：覆层降级模式跳转自动关闭覆层
  const bundleCode = await buildSidebarPanelBundleInMemory();
  const dom = createMockDomSandbox();
  const locationObj = { pathname: '/c/conv-0' };
  const sandbox = {
    document: dom.documentObj,
    window: dom.windowObj,
    location: locationObj,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    navigator: {},
    __tiangongNative: {
      active: true,
      registerCleanup() {},
      registerOwnNode() {},
      registerSync() {},
      onEvent() { return () => {}; },
      callHost(method, params) {
        if (method === 'panel.getState') {
          return Promise.resolve({
            version: '0.8.0',
            settings: makeDefaultSettings(),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: {},
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.8.0' }
          });
        }
        if (method === 'insights.overview') {
          return Promise.resolve(makeMockOverviewResponse(params));
        }
        return Promise.resolve({});
      }
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(bundleCode, sandbox);

  const trigger = dom.sidebarNav.querySelector('[data-testid="tiangong-sidebar-trigger"]');
  trigger.click();

  const overlay = dom.body.querySelector('[data-tiangong-root="panel-overlay"]');
  assert.ok(overlay, '降级模式下点击侧栏应打开纯 DOM 覆层');
  await waitFor(() => overlay.shadowRoot.querySelectorAll('.tg-ov-session-card').length === 2);

  overlay.shadowRoot.querySelector('[data-conversation-id="conv-target-2"]').click();
  assert.equal(dom.body.querySelector('[data-tiangong-root="panel-overlay"]'), null, '点击会话卡片跳转后应自动关闭降级覆层');
  assert.equal(locationObj.pathname, '/c/conv-target-2');

  // 场景 B：独立验证慢回包竞态丢弃、失败重试与 unmount 安全清理
  const ovCode = await buildOverviewModuleInMemory();
  const ovDom = createMockDomSandbox();
  const ovSandbox = {
    document: ovDom.documentObj,
    window: ovDom.windowObj,
    setTimeout,
    clearTimeout,
    console
  };
  ovSandbox.globalThis = ovSandbox;
  vm.createContext(ovSandbox);
  vm.runInContext(ovCode, ovSandbox);

  const pendingResolvers = [];
  let shouldFail = false;
  const hostEl = ovDom.documentObj.createElement('div');
  ovDom.body.appendChild(hostEl);

  const handle = ovSandbox.TianGongOverviewMod.mountInsightsOverview(hostEl, {
    callHost: (method, params) => {
      if (shouldFail) return Promise.reject(new Error('模拟账本读取失败'));
      return new Promise((resolve) => {
        pendingResolvers.push({ method, params, resolve });
      });
    }
  });

  await waitFor(() => pendingResolvers.length === 1);
  const slow7d = pendingResolvers[0];

  // 在慢回包到达前切到 30d，并让 30d 先返回
  hostEl.querySelector('[data-range="30d"]').click();
  await waitFor(() => pendingResolvers.length === 2);
  const fast30d = pendingResolvers[1];
  const resp30d = makeMockOverviewResponse({ range: '30d' });
  resp30d.sessions[0].title = '最新 30d 胜出数据';
  fast30d.resolve(resp30d);
  await waitFor(() => hostEl.textContent.includes('最新 30d 胜出数据'));

  // 迟到的 7d 响应绝不能覆盖 30d 视图
  const resp7d = makeMockOverviewResponse({ range: '7d' });
  resp7d.sessions[0].title = '过期 7d 脏数据';
  slow7d.resolve(resp7d);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(hostEl.textContent.includes('过期 7d 脏数据'), false, '迟到回包必须被 seq 竞态门禁丢弃');
  assert.equal(hostEl.textContent.includes('最新 30d 胜出数据'), true);

  // 验证错误提示与重试恢复
  shouldFail = true;
  const retryErrPromise = handle.refresh({ forceRefresh: true });
  await retryErrPromise;
  assert.ok(hostEl.querySelector('.tg-ov-error-banner'), '请求失败应显示错误条');
  assert.ok(hostEl.textContent.includes('模拟账本读取失败'));

  shouldFail = false;
  hostEl.querySelector('[data-action="retry-overview"]').click();
  await waitFor(() => pendingResolvers.length === 3);
  const recovered = makeMockOverviewResponse({ range: '30d' });
  recovered.sessions[0].title = '重试恢复成功';
  pendingResolvers[2].resolve(recovered);
  await waitFor(() => hostEl.textContent.includes('重试恢复成功'));
  assert.equal(hostEl.querySelector('.tg-ov-error-banner'), null);

  // unmount 后彻底清理且不再响应迟到更新
  handle.unmount();
  assert.equal(hostEl.children.length, 0);
});

test('app.ts 异步重置动作在面板卸载后回包不抛出 TypeError 且保持空 ShadowRoot', async () => {
  const bundleCode = await buildSidebarPanelBundleInMemory();
  const dom = createMockDomSandbox();
  const locationObj = { pathname: '/c/conv-m7' };
  const currentSettings = makeDefaultSettings();
  let resolveReset = null;

  const parentRoute = {
    children: [],
    addChildren(next) {
      this.children = next;
    }
  };
  const mockRouter = {
    routesById: {
      '/manager-layout/manager-landing-layout': parentRoute
    },
    options: { routeTree: {} },
    routeTree: {},
    buildRouteTree() {},
    update() {},
    load() {},
    navigate(opts) {
      locationObj.pathname = opts.to;
      return Promise.resolve();
    }
  };
  dom.customizationsLink.__reactFiber$router = {
    tag: 10,
    memoizedProps: { value: mockRouter },
    return: null
  };

  let routeCleanup = null;
  let routeHostEl = null;
  let unmountedAt = false;
  let postUnmountRpcCalls = 0;
  let postUnmountDomReads = 0;

  const sandbox = {
    document: dom.documentObj,
    window: dom.windowObj,
    location: locationObj,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    navigator: {},
    HTMLInputElement: class {},
    HTMLSelectElement: class {},
    React: {
      createElement(type, props) {
        return { type, props };
      },
      useRef(init) {
        return { current: init };
      },
      useEffect(fn) {
        routeHostEl = new dom.MockNode('div');
        dom.body.appendChild(routeHostEl);
        const refContainer = sandbox.React._lastRef;
        if (refContainer) refContainer.current = routeHostEl;
        routeCleanup = fn();
      }
    },
    createFileRoute: (path) => (opts) => ({
      options: { path, ...opts },
      update(p) { Object.assign(this.options, p); }
    }),
    __tiangongNative: {
      active: true,
      registerCleanup() {},
      registerOwnNode() {},
      registerSync() {},
      onEvent() { return () => {}; },
      callHost(method, params) {
        if (unmountedAt) {
          postUnmountRpcCalls += 1;
        }
        if (method === 'panel.getState') {
          return Promise.resolve({
            version: '0.8.0',
            settings: structuredClone(currentSettings),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.8.0' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          });
        }
        if (method === 'insights.overview') {
          return Promise.resolve(makeMockOverviewResponse(params));
        }
        if (method === 'panel.resetSettings') {
          return new Promise((resolve) => {
            resolveReset = resolve;
          });
        }
        return Promise.resolve({});
      }
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console
  };
  const origUseRef = sandbox.React.useRef;
  sandbox.React.useRef = (init) => {
    const r = origUseRef(init);
    sandbox.React._lastRef = r;
    return r;
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(bundleCode, sandbox);

  const tgRoute = parentRoute.children.find((r) => r.options.path === '/tiangong');
  assert.ok(tgRoute);
  tgRoute.options.component();
  const sr = routeHostEl.shadowRoot;
  await waitFor(() => sr.getElementById('btn-reset-defaults') && sr.querySelectorAll('.tg-ov-session-card').length === 2);

  sr.getElementById('btn-reset-defaults').click();
  await waitFor(() => sr.getElementById('confirm-dialog').open === true);
  sr.getElementById('confirm-ok').click();
  await waitFor(() => typeof resolveReset === 'function');

  // 卸载面板并清空 ShadowRoot 后，再 resolve 挂起的重置请求
  routeCleanup();
  assert.equal(sr.children.length, 0);
  unmountedAt = true;
  const origGetElementById = sr.getElementById.bind(sr);
  sr.getElementById = (id) => {
    postUnmountDomReads += 1;
    return origGetElementById(id);
  };

  resolveReset({
    settings: makeDefaultSettings(),
    quota: { available: false, fiveHour: null, weekly: null },
    updateState: { status: 'current', currentVersion: '0.8.0' }
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sr.children.length, 0);
  assert.equal(postUnmountDomReads, 0, '卸载后回包不得再访问已清空的 ShadowRoot DOM');
  assert.equal(postUnmountRpcCalls, 0, '卸载后回包不得触发后续 RPC');
});

test('R1 回归(Major-3 & Major-4): 首拉静默失败脱困、runServiceTask 防旧轮询回退与 manualCommand 缓存回退', async () => {
  const bundleCode = await buildSidebarPanelBundleInMemory();
  const dom = createMockDomSandbox();
  const locationObj = { pathname: '/tiangong' };
  const currentSettings = makeDefaultSettings();
  const parentRoute = {
    children: [],
    addChildren(next) {
      this.children = next;
    }
  };
  const mockRouter = {
    routesById: {
      '/manager-layout/manager-landing-layout': parentRoute
    },
    options: { routeTree: {} },
    routeTree: {},
    buildRouteTree() {},
    update() {},
    load() {},
    navigate(opts) {
      locationObj.pathname = opts.to;
      return Promise.resolve();
    }
  };
  dom.customizationsLink.__reactFiber$router = {
    tag: 10,
    memoizedProps: { value: mockRouter },
    return: null
  };
  let routeHostEl = null;
  let routeCleanup = null;

  let failFirstHealth = true;
  let failFirstCaps = true;
  let holdSlowHealthResolve = null;
  let nextHealthSummary = '初始摘要 5h 90.0%';

  const makeHealth = (summary, manualCommand = '"Antigravity.exe" --remote-debugging-port=0') => ({
    checkedAt: Date.now(),
    overallStatus: 'ok',
    sidecar: { id: 'tiangong-bridge', version: '0.8.3', pid: 1234, startedAt: Date.now() - 60_000, uptimeMs: 60_000, dataDir: '/tmp/tg', runningServersCount: 0 },
    cdp: { connected: false, attachedWindows: 0, everConnected: false, lastError: '', portFile: '' },
    launcher: null,
    manualCommand,
    tasks: [
      { id: 'quotaSampler', name: '额度周期采样器', description: '采集余额', status: 'ok', enabled: true, intervalMs: 60_000, lastRunAt: Date.now(), lastOkAt: Date.now(), summary, error: '', canTrigger: true }
    ]
  });

  const sandbox = {
    document: dom.documentObj,
    window: dom.windowObj,
    location: locationObj,
    MutationObserver: class { observe() {} disconnect() {} },
    navigator: {},
    HTMLInputElement: class {},
    HTMLSelectElement: class {},
    React: {
      createElement(type, props) { return { type, props }; },
      useRef(init) { return { current: init }; },
      useEffect(fn) {
        routeHostEl = new dom.MockNode('div');
        dom.body.appendChild(routeHostEl);
        const refContainer = sandbox.React._lastRef;
        if (refContainer) refContainer.current = routeHostEl;
        routeCleanup = fn();
      }
    },
    createFileRoute: (path) => (opts) => ({ options: { path, ...opts }, update(p) { Object.assign(this.options, p); } }),
    __tiangongNative: {
      active: true,
      registerCleanup() {},
      registerOwnNode() {},
      registerSync() {},
      onEvent() { return () => {}; },
      callHost(method, params) {
        if (method === 'panel.getState') {
          return Promise.resolve({
            version: '0.8.3',
            settings: structuredClone(currentSettings),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.8.3' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          });
        }
        if (method === 'insights.overview') {
          return Promise.resolve(makeMockOverviewResponse(params));
        }
        if (method === 'panel.getRuntimeHealth') {
          if (failFirstHealth) {
            return Promise.reject(new Error('sidecar_timeout'));
          }
          if (holdSlowHealthResolve === 'arm') {
            return new Promise((resolve) => {
              holdSlowHealthResolve = resolve;
            });
          }
          return Promise.resolve(makeHealth(nextHealthSummary));
        }
        if (method === 'panel.getCapabilities') {
          if (failFirstCaps) {
            return Promise.reject(new Error('caps_io_error'));
          }
          return Promise.resolve({
            generatedAt: Date.now(),
            injectedPromptPreview: 'ok',
            roles: [],
            guardSummary: { globalEnabled: true, quotaGuardEnabled: true, quotaEnabled: true, blockThirdPartyPool: true, coldStartBreakerEnabled: true, coldStartMinCtxK: 150, coldStartIdleMinutes: 60, autoReviewLoopEnabled: true, stopGateRequireReview: true, escalationRetryLimit: 2, singleSession5hPct: 3, swarm5hSoftPct: 5, swarm5hHardPct: 3, weeklySoftPct: 2, weeklyHardPct: 2 },
            hooks: [],
            mcp: { serverName: 'tiangong', configured: true, active: true, tools: [] },
            rules: { id: 'rules/AGENTS.md', title: 'rules', relativePath: 'rules/AGENTS.md', exists: true, bytes: 10, headings: [], content: 'x' },
            skills: []
          });
        }
        if (method === 'panel.runServiceTask') {
          return Promise.resolve({
            ok: true,
            taskId: params?.taskId,
            detail: { ok: true, skipped: false, reason: '' },
            runtimeHealth: makeHealth('最新任务结果 5h 77.0%'),
            panelStateSlice: {}
          });
        }
        if (method === 'panel.devServersCdpAction' && params?.action === 'getManualCommand') {
          return Promise.reject(new Error('cdp_action_unavailable'));
        }
        return Promise.resolve({});
      }
    },
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    console
  };
  const origUseRef = sandbox.React.useRef;
  sandbox.React.useRef = (init) => {
    const r = origUseRef(init);
    sandbox.React._lastRef = r;
    return r;
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(bundleCode, sandbox);

  const tgRoute = parentRoute.children.find((r) => r.options.path === '/tiangong');
  tgRoute.options.component();
  const sr = routeHostEl.shadowRoot;

  // 1. 首拉失败：后台服务页与能力页都不应卡在「正在读取/正在加载」
  await waitFor(() => sr.getElementById('services-tasks-tbody').textContent.includes('sidecar_timeout'));
  assert.equal(sr.getElementById('services-uptime-meta').textContent, '读取失败');
  assert.equal(sr.getElementById('ds-sidecar-badge').textContent, '状态异常');

  sr.getElementById('tab-guard').click();
  sr.getElementById('subtab-guard-capabilities').click();
  await waitFor(() => sr.getElementById('cap-prompt-preview').textContent.includes('caps_io_error'));
  assert.equal(sr.getElementById('cap-guard-flags').textContent, '读取失败');

  // 2. 恢复正常后切去后台服务，验证在途慢轮询不会覆写 runServiceTask 的新快照
  failFirstHealth = false;
  sr.getElementById('tab-services').click();
  await waitFor(() => sr.getElementById('services-tasks-tbody').textContent.includes('初始摘要 5h 90.0%'));

  holdSlowHealthResolve = 'arm';
  sr.getElementById('btn-services-refresh').click();
  await waitFor(() => typeof holdSlowHealthResolve === 'function');

  sr.querySelector('[data-service-task="quotaSampler"]').click();
  await waitFor(() => sr.getElementById('services-tasks-tbody').textContent.includes('最新任务结果 5h 77.0%'));

  // 此时让更早发出的慢 health 请求晚一步回包旧摘要，断言不会把最新结果回退
  holdSlowHealthResolve(makeHealth('过期旧轮询摘要 5h 99.0%'));
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(
    sr.getElementById('services-tasks-tbody').textContent.includes('最新任务结果 5h 77.0%'),
    '过期慢轮询回包不得覆写 runServiceTask 产出的最新快照'
  );

  // Major-R2-1 回归：慢请求晚于 runServiceTask 结束后，静默轮询不得被 runtimeHealthInFlight 永久死锁
  holdSlowHealthResolve = null;
  nextHealthSummary = '恢复后静默轮询摘要 5h 76.0%';
  sr.getElementById('tab-insights').click();
  sr.getElementById('tab-services').click();
  await waitFor(() => sr.getElementById('services-tasks-tbody').textContent.includes('恢复后静默轮询摘要 5h 76.0%'));

  // 3. Major-4：从未访问开发服务器页签时，getManualCommand RPC 失败仍应回退 lastRuntimeHealth.manualCommand
  sr.getElementById('btn-cdp-copy-cmd').click();
  await waitFor(() => sr.getElementById('ds-manual-cmd-wrap').hasAttribute('hidden') === false);
  assert.match(sr.getElementById('ds-manual-cmd-input').value, /--remote-debugging-port=0/);

  if (typeof routeCleanup === 'function') routeCleanup();
});
