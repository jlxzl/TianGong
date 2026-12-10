import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as esbuild from 'esbuild';
import { cloneDefaults } from '../src/core/settings.mjs';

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

function loadTemplateAstAndStyles() {
  const pkgMeta = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8'));
  const pkgVersion = String(pkgMeta.version || '0.22.0').trim();
  const cssText = readFileSync(join(ROOT_DIR, 'src/ui/styles.css'), 'utf8');
  const templateHtml = readFileSync(join(ROOT_DIR, 'src/ui/index.html'), 'utf8');
  const rawLogo = readFileSync(join(ROOT_DIR, 'assets/logo.svg'), 'utf8')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/\s+class\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/\s+stroke\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    .replace(/<svg\b([^>]*)>/i, (_m, attrs) => `<svg${attrs} stroke="currentColor" stroke-width="8">`);

  const bodyMatch = templateHtml.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  assert.ok(bodyMatch, 'src/ui/index.html 必须包含 <body> 节点');
  const bodyMarkup = bodyMatch[1]
    .replace(/__TIANGONG_VERSION__/g, () => pkgVersion)
    .replace('<!-- __TIANGONG_LOGO_SVG__ -->', () => rawLogo);

  return {
    pkgVersion,
    cssText,
    panelTemplateAst: parseStaticHtmlToAst(bodyMarkup),
    navLogoAst: parseStaticHtmlToAst(rawLogo)[0] || null
  };
}

let cachedSearchBundle = null;
async function buildSearchModuleInMemory() {
  if (cachedSearchBundle) return cachedSearchBundle;
  const built = await esbuild.build({
    entryPoints: [join(ROOT_DIR, 'src/ui/session-search-view.ts')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    globalName: 'TianGongSearchMod',
    target: 'es2022',
    write: false,
    minify: false
  });
  assert.equal(built.errors.length, 0);
  assert.equal(built.warnings.length, 0);
  cachedSearchBundle = built.outputFiles[0].text;
  return cachedSearchBundle;
}

let cachedSidebarBundle = null;
async function buildSidebarPanelBundleInMemory() {
  if (cachedSidebarBundle) return cachedSidebarBundle;
  const { pkgVersion, cssText, panelTemplateAst, navLogoAst } = loadTemplateAstAndStyles();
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
    minify: false
  });
  assert.equal(built.errors.length, 0);
  assert.equal(built.warnings.length, 0);
  cachedSidebarBundle = built.outputFiles[0].text;
  return cachedSidebarBundle;
}

let cachedAppBundle = null;
async function buildAppModuleInMemory() {
  if (cachedAppBundle) return cachedAppBundle;
  const { pkgVersion } = loadTemplateAstAndStyles();
  const built = await esbuild.build({
    entryPoints: [join(ROOT_DIR, 'src/ui/app.ts')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    globalName: 'TianGongPanelMod',
    target: 'es2022',
    define: {
      __TIANGONG_VERSION__: JSON.stringify(pkgVersion)
    },
    write: false,
    minify: false
  });
  assert.equal(built.errors.length, 0);
  assert.equal(built.warnings.length, 0);
  cachedAppBundle = built.outputFiles[0].text;
  return cachedAppBundle;
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 10) {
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
      this.inert = false;
      this.type = '';
      this.placeholder = '';
      this.title = '';
      this.open = false;
      this.tabIndex = 0;
      this.maxLength = -1;
      this.selectionStart = null;
      this.selectionEnd = null;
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
    get options() {
      return this.children.filter((c) => c.tagName === 'OPTION');
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null;
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === documentObj.documentElement || cur === documentObj.body) return true;
        if (cur.tagName === '#SHADOW') {
          cur = cur.host || null;
          continue;
        }
        if (cur.parentNode) {
          if (Array.isArray(cur.parentNode.children) && !cur.parentNode.children.includes(cur)) {
            return false;
          }
          cur = cur.parentNode;
        } else {
          return false;
        }
      }
      return false;
    }
    getRootNode() {
      let cur = this;
      while (cur) {
        if (cur.tagName === '#SHADOW') return cur;
        if (cur === documentObj.documentElement) return documentObj;
        cur = cur.parentNode || null;
      }
      return this;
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
      if (k === 'open') this.open = true;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === 'disabled') this.disabled = false;
      if (k === 'hidden') this.hidden = false;
      if (k === 'open') this.open = false;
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
    showModal() {
      this.open = true;
      const autoFocusEl =
        this.querySelector('[autofocus]') ||
        this.querySelector('button, input, select, [tabindex]') ||
        this;
      if (autoFocusEl && typeof autoFocusEl.focus === 'function') {
        autoFocusEl.focus();
      }
    }
    close() {
      this.open = false;
      this.removeAttribute('open');
      this.dispatch('close', { target: this });
    }
    focus(opts) {
      this.lastFocusOptions = opts;
      let targetForScope = this;
      let cur = this;
      while (cur) {
        if (cur.tagName === '#SHADOW') {
          cur.activeElement = targetForScope;
          targetForScope = cur.host || cur;
          cur = cur.host || null;
          continue;
        }
        cur = cur.parentNode || null;
      }
      if (documentObj) {
        documentObj.activeElement = targetForScope;
      }
      this.dispatch('focus', { target: this });
    }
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
    addEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push({ fn, capture });
    }
    removeEventListener(type, fn, opts) {
      const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
      const arr = this.listeners.get(type);
      if (!arr) return;
      const idx = arr.findIndex((e) => e.fn === fn && e.capture === capture);
      if (idx >= 0) arr.splice(idx, 1);
    }
    dispatch(type, eventObj = {}) {
      let defaultPrevented = false;
      let propagationStopped = false;
      const ev = {
        type,
        target: this,
        currentTarget: this,
        button: 0,
        get defaultPrevented() {
          return defaultPrevented;
        },
        preventDefault() {
          defaultPrevented = true;
        },
        stopPropagation() {
          propagationStopped = true;
        },
        ...eventObj
      };
      const chain = [];
      let cur = this;
      while (cur) {
        chain.push(cur);
        cur = cur.parentNode || null;
      }
      for (let i = chain.length - 1; i >= 0 && !propagationStopped; i -= 1) {
        const node = chain[i];
        ev.currentTarget = node;
        for (const entry of [...(node.listeners.get(type) || [])]) {
          if (entry.capture) entry.fn(ev);
        }
      }
      for (let i = 0; i < chain.length && !propagationStopped; i += 1) {
        const node = chain[i];
        ev.currentTarget = node;
        for (const entry of [...(node.listeners.get(type) || [])]) {
          if (!entry.capture) entry.fn(ev);
        }
      }
      if (type === 'keydown' && ev.key === 'Escape' && !defaultPrevented) {
        let dlg = this;
        while (dlg && dlg.tagName !== 'DIALOG') dlg = dlg.parentNode;
        if (dlg && dlg.open) {
          const cancelEv = dlg.dispatch('cancel', {});
          if (!cancelEv.defaultPrevented) dlg.close();
        }
      }
      ev._propagationStopped = propagationStopped;
      return ev;
    }
    click() {
      return this.dispatch('click', { button: 0 });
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

  function addTrackedListener(map, type, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
    if (!map.has(type)) map.set(type, []);
    map.get(type).push({ fn, capture });
  }
  function removeTrackedListener(map, type, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : Boolean(opts && opts.capture);
    const arr = map.get(type);
    if (!arr) return;
    const idx = arr.findIndex((e) => e.fn === fn && e.capture === capture);
    if (idx >= 0) arr.splice(idx, 1);
  }
  function dispatchTrackedEvent(map, eventObj) {
    let defaultPrevented = false;
    let propagationStopped = false;
    const ev = {
      defaultPrevented: false,
      preventDefault() {
        defaultPrevented = true;
        ev.defaultPrevented = true;
      },
      stopPropagation() {
        propagationStopped = true;
      },
      ...eventObj
    };
    const list = [...(map.get(ev.type) || [])];
    for (const entry of list.filter((e) => e.capture)) {
      if (propagationStopped) break;
      entry.fn(ev);
    }
    for (const entry of list.filter((e) => !e.capture)) {
      if (propagationStopped) break;
      entry.fn(ev);
    }
    ev._defaultPrevented = defaultPrevented;
    ev._propagationStopped = propagationStopped;
    return ev;
  }

  documentObj = {
    hidden: false,
    activeElement: body,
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
    addEventListener: (type, fn, opts) => addTrackedListener(docListeners, type, fn, opts),
    removeEventListener: (type, fn, opts) => removeTrackedListener(docListeners, type, fn, opts),
    dispatchEvent: (ev) => dispatchTrackedEvent(docListeners, ev)
  };

  class MockHTMLInputElement {
    static [Symbol.hasInstance](inst) {
      return Boolean(inst && inst.tagName === 'INPUT');
    }
  }
  class MockHTMLSelectElement {
    static [Symbol.hasInstance](inst) {
      return Boolean(inst && inst.tagName === 'SELECT');
    }
  }
  class MockHTMLDialogElement {
    static [Symbol.hasInstance](inst) {
      return Boolean(inst && inst.tagName === 'DIALOG');
    }
  }

  const windowObj = {
    innerHeight: 900,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    addEventListener: (type, fn, opts) => addTrackedListener(winListeners, type, fn, opts),
    removeEventListener: (type, fn, opts) => removeTrackedListener(winListeners, type, fn, opts),
    dispatchEvent: (ev) => dispatchTrackedEvent(winListeners, ev)
  };

  return {
    MockNode,
    documentObj,
    windowObj,
    head,
    body,
    sidebarNav,
    customizationsLink,
    MockHTMLInputElement,
    MockHTMLSelectElement,
    MockHTMLDialogElement
  };
}

function makeStatus(overrides = {}) {
  return {
    enabled: true,
    ftsAvailable: true,
    claudeEnabled: false,
    indexing: false,
    totalDocs: 120,
    totalFiles: 12,
    agFiles: 12,
    claudeFiles: 0,
    lastIndexMs: 1733800000000,
    lastPruneMs: 1733800000000,
    dbBytes: 65536,
    workspaces: ['d:\\proj\\alpha', 'd:\\proj\\beta'],
    ...overrides
  };
}

function makeSearchItem(overrides = {}) {
  return {
    id: 1,
    source: 'antigravity',
    conversationId: 'conv-ag-1',
    turnIndex: 3,
    ts: 1733800000000,
    workspacePath: 'd:\\proj\\alpha',
    role: 'assistant',
    title: '排查编译缓存失效',
    snippet: '命中 \u0001FTS5\u0002 索引结果',
    highlight: [[3, 7]],
    body: '完整会话正文内容',
    cmdOrErr: '',
    filePaths: ['src/app.ts'],
    sourcePath: 'd:\\proj\\alpha\\transcript.jsonl',
    ...overrides
  };
}

async function mountStandaloneSearchView({ callHost, onNavigateConversation, onOpenSettings, onToast, insideShadow = false } = {}) {
  const bundleCode = await buildSearchModuleInMemory();
  const dom = createMockDomSandbox();
  const sandbox = {
    document: dom.documentObj,
    window: dom.windowObj,
    navigator: {},
    HTMLDialogElement: dom.MockHTMLDialogElement,
    setTimeout,
    clearTimeout,
    console
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(bundleCode, sandbox);

  let shadowHost = null;
  let shadowRoot = null;
  const container = dom.documentObj.createElement('div');
  if (insideShadow) {
    shadowHost = dom.documentObj.createElement('div');
    shadowRoot = shadowHost.attachShadow();
    shadowRoot.appendChild(container);
    dom.body.appendChild(shadowHost);
  } else {
    dom.body.appendChild(container);
  }

  const handle = sandbox.TianGongSearchMod.mountSessionSearchView(container, {
    callHost,
    onNavigateConversation,
    onOpenSettings,
    onToast
  });

  return {
    dom,
    sandbox,
    container,
    shadowHost,
    shadowRoot,
    handle,
    getInput: () => container.querySelector('.tg-ss-input'),
    getClearBtn: () => container.querySelector('.tg-ss-clear-btn'),
    getMetaCount: () => container.querySelector('.tg-ss-meta-count'),
    getBanner: () => container.querySelector('.tg-ss-banner'),
    getToolbar: () => container.querySelector('.tg-ss-toolbar'),
    getQueryHint: () => container.querySelector('.tg-ss-query-hint'),
    getLoading: () => container.querySelector('.tg-ss-loading'),
    getError: () => container.querySelector('.tg-ss-error'),
    getEmpty: () => container.querySelector('.tg-ss-empty'),
    getResults: () => container.querySelector('.tg-ss-results'),
    getPager: () => container.querySelector('.tg-ss-pager'),
    getLoadMoreBtn: () => container.querySelector('.tg-ss-load-more'),
    getDialog: () => container.querySelector('.tg-ss-preview-dialog')
  };
}

test('session-search-view: L4 三类横幅、非预期回包不锁按钮与首拉失败状态提示（Major-3 & Minor-1）', async () => {
  const rpcCalls = [];
  const toasts = [];
  let openSettingsCount = 0;
  let statusQueue = [];

  const ctx = await mountStandaloneSearchView({
    onOpenSettings: () => { openSettingsCount += 1; },
    onToast: (msg, tone) => { toasts.push({ msg, tone }); },
    callHost: async (method, params) => {
      rpcCalls.push({ method, params });
      if (method === 'insights.searchStatus') {
        const next = statusQueue.shift();
        if (typeof next === 'function') return next();
        return next;
      }
      return {};
    }
  });

  try {
    assert.equal(ctx.getMetaCount().textContent, '准备检索…');
    assert.equal(ctx.getBanner().hidden, true);
    assert.match(ctx.getEmpty().textContent, /输入关键词开始跨会话全文搜索/);

    // 1. 首拉抛错且 !indexStatus -> 返回 false，metaCount 显示「索引状态暂不可用」
    statusQueue.push(() => Promise.reject(new Error('状态服务超时')));
    const firstOk = await ctx.handle.refreshStatus();
    assert.equal(firstOk, false);
    assert.equal(ctx.getMetaCount().textContent, '索引状态暂不可用');

    // 2. 首拉返回无效回包（无 status）且 !indexStatus -> 返回 false，保持「索引状态暂不可用」
    statusQueue.push({ ok: false });
    const invalidOk = await ctx.handle.refreshStatus();
    assert.equal(invalidOk, false);
    assert.equal(ctx.getMetaCount().textContent, '索引状态暂不可用');

    // 3. L4 横幅类型 1：索引关闭（enabled: false）
    statusQueue.push({ ok: true, status: makeStatus({ enabled: false, totalDocs: 0, totalFiles: 0 }) });
    assert.equal(await ctx.handle.refreshStatus(), true);
    assert.equal(ctx.getBanner().hidden, false);
    assert.equal(ctx.getBanner().classList.contains('is-warn'), true);
    assert.match(ctx.getBanner().textContent, /跨会话全文检索索引已在设置中关闭/);
    const goSettingsBtn = ctx.getBanner().querySelector('button');
    assert.ok(goSettingsBtn);
    goSettingsBtn.click();
    assert.equal(openSettingsCount, 1);

    // 4. L4 横幅类型 2：FTS5 不可用降级 LIKE
    statusQueue.push({ ok: true, status: makeStatus({ enabled: true, ftsAvailable: false, indexing: false, totalDocs: 35 }) });
    assert.equal(await ctx.handle.refreshStatus(), true);
    assert.equal(ctx.getBanner().hidden, false);
    assert.equal(ctx.getBanner().classList.contains('is-warn'), true);
    assert.match(ctx.getBanner().textContent, /已降级为 LIKE 检索/);

    // 5. L4 横幅类型 3：后台索引构建中 + 非预期响应不锁「刷新状态」按钮（Minor-1）
    statusQueue.push({ ok: true, status: makeStatus({ enabled: true, ftsAvailable: true, indexing: true, totalDocs: 0, totalFiles: 3 }) });
    assert.equal(await ctx.handle.refreshStatus(), true);
    assert.equal(ctx.getBanner().hidden, false);
    assert.equal(ctx.getBanner().classList.contains('is-info'), true);
    assert.match(ctx.getBanner().textContent, /后台索引构建中/);

    let resolveInvalid;
    statusQueue.push(() => new Promise((resolve) => { resolveInvalid = resolve; }));
    const refreshBtn = ctx.getBanner().querySelector('button');
    assert.ok(refreshBtn);
    refreshBtn.click();
    await waitFor(() => typeof resolveInvalid === 'function');
    assert.equal(refreshBtn.disabled, true);
    assert.equal(refreshBtn.getAttribute('aria-busy'), 'true');

    // 返回无 status 的非预期响应 -> 必须恢复 disabled=false 与移除 aria-busy
    resolveInvalid({ ok: false });
    await waitFor(() => refreshBtn.disabled === false);
    assert.equal(refreshBtn.hasAttribute('aria-busy'), false);
    assert.equal(toasts.at(-1)?.tone, 'error');

    // 按钮恢复后可再次点击并成功拉取完成态
    statusQueue.push({ ok: true, status: makeStatus({ enabled: true, ftsAvailable: true, indexing: false, totalDocs: 88, totalFiles: 8 }) });
    refreshBtn.click();
    await waitFor(() => ctx.getBanner().hidden === true);
    assert.equal(ctx.getMetaCount().textContent, '已索引 8 份文件 · 88 条文档');
  } finally {
    ctx.handle.unmount();
  }
});

test('session-search-view: 200ms 防抖、Enter 立即查询、IME 豁免、<3 码点提示与 >200 阻断', async () => {
  const searchCalls = [];
  const ctx = await mountStandaloneSearchView({
    callHost: async (method, params) => {
      if (method === 'insights.searchStatus') {
        return { ok: true, status: makeStatus() };
      }
      if (method === 'insights.searchSessions') {
        searchCalls.push(params);
        return {
          total: 1,
          hasMore: false,
          ftsAvailable: true,
          degradedLike: false,
          indexStatus: makeStatus(),
          items: [makeSearchItem({ snippet: `命中 \u0001${params.query}\u0002` })]
        };
      }
      return {};
    }
  });

  try {
    await ctx.handle.refreshStatus();
    const input = ctx.getInput();

    // 1. 200ms 防抖与连打合并
    input.value = 'abc';
    input.dispatch('input');
    assert.equal(ctx.getClearBtn().hidden, false);
    assert.equal(searchCalls.length, 0);

    await new Promise((r) => setTimeout(r, 60));
    input.value = 'abcd';
    input.dispatch('input');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(searchCalls.length, 0, '未满 200ms 不应提前发请求');

    await waitFor(() => searchCalls.length === 1);
    assert.equal(searchCalls[0].query, 'abcd');

    // 2. IME 组合态 Enter 豁免；非组合态 Enter 立即触发并取消防抖
    input.value = 'efgh';
    input.dispatch('input');
    input.dispatch('keydown', { key: 'Enter', isComposing: true });
    assert.equal(searchCalls.length, 1, 'IME 组合态按下 Enter 不得触发搜索');

    input.dispatch('keydown', { key: 'Enter', isComposing: false });
    await waitFor(() => searchCalls.length === 2);
    assert.equal(searchCalls[1].query, 'efgh');
    await new Promise((r) => setTimeout(r, 240));
    assert.equal(searchCalls.length, 2, 'Enter 已取消防抖定时器，不应重复查询');

    // 3. <3 码点提示（含代理对非 BMP 字符占 2 个 UTF-16 单元但仅 1 个码点）
    input.value = '\u{20000}a';
    input.dispatch('input');
    assert.equal(ctx.getQueryHint().hidden, false);
    assert.match(ctx.getQueryHint().textContent, /输入不足 3 字/);
    await waitFor(() => searchCalls.length === 3);

    // 4. >200 字符阻断与粘贴截断提示
    const longText = 'x'.repeat(205);
    input.value = '';
    input.selectionStart = 0;
    input.selectionEnd = 0;
    input.dispatch('paste', { clipboardData: { getData: () => longText } });
    assert.equal(ctx.getQueryHint().hidden, false);
    assert.equal(ctx.getQueryHint().classList.contains('is-warn'), true);
    assert.match(ctx.getQueryHint().textContent, /200/);

    input.value = longText;
    input.dispatch('input');
    input.dispatch('keydown', { key: 'Enter', isComposing: false });
    await new Promise((r) => setTimeout(r, 240));
    assert.equal(searchCalls.length, 3, '超过 200 字符必须阻断搜索 RPC');

    // 4. 终审 Minor-1 回归：满 200 字再次粘贴未触发 input 后，清空或缩减至 1-2 字不得残留截断警告
    input.value = 'b'.repeat(200);
    input.selectionStart = 200;
    input.selectionEnd = 200;
    input.dispatch('paste', { clipboardData: { getData: () => 'extra' } });
    assert.equal(ctx.getQueryHint().hidden, false);
    assert.match(ctx.getQueryHint().textContent, /200/);

    // 4a. 直接缩减为 2 字短词（不触发原 paste 的 input），应立即恢复 LIKE 短词提示而非残留 200 字警告
    input.value = 'ab';
    input.dispatch('input');
    assert.equal(ctx.getQueryHint().hidden, false);
    assert.equal(ctx.getQueryHint().classList.contains('is-warn'), false);
    assert.match(ctx.getQueryHint().textContent, /LIKE 降级/);

    // 4b. 再次满 200 字粘贴后直接全选清空，提示区应隐藏且零残留警告
    input.value = 'c'.repeat(200);
    input.selectionStart = 200;
    input.selectionEnd = 200;
    input.dispatch('paste', { clipboardData: { getData: () => 'more' } });
    assert.match(ctx.getQueryHint().textContent, /200/);
    input.value = '';
    input.dispatch('input');
    assert.equal(ctx.getQueryHint().hidden, true);
    assert.equal(ctx.getQueryHint().textContent, '');
  } finally {
    ctx.handle.unmount();
  }
});

test('session-search-view: 150ms 加载延迟与清理、requestSeq 乱序丢弃与切换筛选保焦点', async () => {
  const pendingSearches = [];
  const ctx = await mountStandaloneSearchView({
    callHost: async (method, params) => {
      if (method === 'insights.searchStatus') {
        return { ok: true, status: makeStatus({ workspaces: ['d:\\proj\\alpha', 'd:\\proj\\beta'] }) };
      }
      if (method === 'insights.searchSessions') {
        return new Promise((resolve, reject) => {
          pendingSearches.push({ params, resolve, reject });
        });
      }
      return {};
    }
  });

  try {
    await ctx.handle.refreshStatus();
    const input = ctx.getInput();
    const toolbar = ctx.getToolbar();
    const sourceSelect = ctx.container.querySelector('select[aria-label="来源筛选"]');
    const wsSelect = ctx.container.querySelector('select[aria-label="工作区筛选"]');
    const rangeSelect = ctx.container.querySelector('select[aria-label="时间范围筛选"]');
    const errCb = ctx.container.querySelector('input[data-filter="onlyErrors"]');
    const cmdCb = ctx.container.querySelector('input[data-filter="onlyCommands"]');

    // 1. 150ms 加载延迟：前 60ms 不显示，满 150ms 显示；清空取消清理定时器
    input.value = 'delay-check';
    input.dispatch('keydown', { key: 'Enter', isComposing: false });
    await waitFor(() => pendingSearches.length === 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(ctx.getLoading().hidden, true, '150ms 窗口内不得闪烁加载指示器');

    await waitFor(() => ctx.getLoading().hidden === false, 1000);
    ctx.getClearBtn().click();
    assert.equal(ctx.getLoading().hidden, true);
    assert.equal(ctx.dom.documentObj.activeElement, input);

    // 窗口内取消后定时器不再把 loadingEl 翻出
    input.value = 'cancel-early';
    input.dispatch('keydown', { key: 'Enter', isComposing: false });
    await waitFor(() => pendingSearches.length === 2);
    ctx.getClearBtn().click();
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(ctx.getLoading().hidden, true);

    // 2. requestSeq 乱序丢弃：先发慢查询 A，再发快查询 B；B 先返回后，迟到的 A 被丢弃
    input.value = 'query-A';
    input.dispatch('keydown', { key: 'Enter', isComposing: false });
    await waitFor(() => pendingSearches.length === 3);
    const slowA = pendingSearches[2];

    input.value = 'query-B';
    input.dispatch('keydown', { key: 'Enter', isComposing: false });
    await waitFor(() => pendingSearches.length === 4);
    const fastB = pendingSearches[3];

    fastB.resolve({
      total: 1,
      hasMore: false,
      ftsAvailable: true,
      degradedLike: false,
      indexStatus: makeStatus(),
      items: [makeSearchItem({ id: 2, title: '胜出结果 B', snippet: '来自 \u0001B\u0002' })]
    });
    await waitFor(() => ctx.getResults().textContent.includes('胜出结果 B'));

    slowA.resolve({
      total: 99,
      hasMore: false,
      ftsAvailable: true,
      degradedLike: false,
      indexStatus: makeStatus(),
      items: [makeSearchItem({ id: 1, title: '过期脏结果 A', snippet: '来自 A' })]
    });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ctx.getResults().textContent.includes('过期脏结果 A'), false, '乱序旧回包必须被 seq 丢弃');
    assert.equal(ctx.getMetaCount().textContent, '命中 1 条');

    // 3. 切换筛选严格保留工具栏引用与键盘焦点
    sourceSelect.focus();
    sourceSelect.value = 'claude';
    sourceSelect.dispatch('change');
    wsSelect.value = 'd:\\proj\\beta';
    wsSelect.dispatch('change');
    rangeSelect.value = '7d';
    rangeSelect.dispatch('change');
    errCb.checked = true;
    errCb.dispatch('change');
    cmdCb.checked = true;
    cmdCb.dispatch('change');

    await waitFor(() => pendingSearches.length >= 9);
    const lastReq = pendingSearches.at(-1);
    assert.deepEqual([...lastReq.params.sources], ['claude']);
    assert.equal(lastReq.params.workspaceRoot, 'd:\\proj\\beta');
    assert.equal(typeof lastReq.params.fromMs, 'number');
    assert.equal(lastReq.params.onlyErrors, true);
    assert.equal(lastReq.params.onlyCommands, true);

    lastReq.resolve({
      total: 1,
      hasMore: false,
      ftsAvailable: true,
      degradedLike: false,
      indexStatus: makeStatus(),
      items: [makeSearchItem({ id: 3, source: 'claude', role: 'error', title: '筛选结果' })]
    });
    await waitFor(() => ctx.getResults().textContent.includes('筛选结果'));
    assert.equal(ctx.getToolbar(), toolbar);
    assert.equal(ctx.getInput(), input);
    assert.equal(ctx.dom.documentObj.activeElement, sourceSelect, '切换筛选后必须保持原控件焦点');
  } finally {
    ctx.handle.unmount();
  }
});

test('session-search-view: \\u0001/\\u0002 防 XSS 纯 DOM 高亮（含未闭合与孤立标记）及分页追加锁定', async () => {
  const pendingAppend = [];
  let pageCount = 0;
  let shouldFailAppend = false;

  const ctx = await mountStandaloneSearchView({
    callHost: async (method, params) => {
      if (method === 'insights.searchStatus') {
        return { ok: true, status: makeStatus() };
      }
      if (method === 'insights.searchSessions') {
        if ((params.offset || 0) === 0) {
          return {
            total: 4,
            hasMore: true,
            ftsAvailable: true,
            degradedLike: false,
            indexStatus: makeStatus(),
            items: [
              makeSearchItem({
                id: 101,
                snippet: '<img src=x onerror=alert(1)> \u0001<script>evil()</script>\u0002 tail \u0001unclosed'
              }),
              makeSearchItem({
                id: 102,
                snippet: '\u0002orphan\u0002 \u0001\u0001nested\u0002\u0002 end'
              })
            ]
          };
        }
        return new Promise((resolve, reject) => {
          pendingAppend.push({ params, resolve, reject });
        });
      }
      return {};
    }
  });

  try {
    await ctx.handle.refreshStatus();
    const input = ctx.getInput();
    input.value = 'xss-pager';
    input.dispatch('keydown', { key: 'Enter', isComposing: false });
    await waitFor(() => ctx.getResults().querySelectorAll('.tg-ss-item').length === 2);

    // 1. 纯 DOM 高亮与未闭合/孤立标记容错、零危险元素
    assert.equal(ctx.getResults().querySelectorAll('script, img').length, 0);
    const marks = ctx.getResults().querySelectorAll('mark.tg-ss-mark');
    assert.deepEqual(marks.map((m) => m.textContent), ['<script>evil()</script>', 'unclosed', 'nested']);
    assert.match(ctx.getResults().textContent, /<img src=x onerror=alert\(1\)>/);
    assert.match(ctx.getResults().textContent, /orphan/);

    // 2. 分页初始状态
    assert.equal(ctx.getMetaCount().textContent, '命中 4 条（已显示 2）');
    assert.equal(ctx.getPager().hidden, false);
    const firstCards = ctx.getResults().querySelectorAll('.tg-ss-item');

    // 3. 点击加载更多：在途置 disabled + aria-busy="true"，连点防重，失败保留已有卡片
    const loadMoreBtn = ctx.getLoadMoreBtn();
    shouldFailAppend = true;
    loadMoreBtn.click();
    await waitFor(() => pendingAppend.length === 1);
    assert.equal(loadMoreBtn.disabled, true);
    assert.equal(loadMoreBtn.getAttribute('aria-busy'), 'true');
    assert.equal(loadMoreBtn.textContent, '正在加载更多…');
    loadMoreBtn.click();
    assert.equal(pendingAppend.length, 1, '分页加载在途连点不得发起重复请求');

    if (shouldFailAppend) {
      pendingAppend[0].reject(new Error('分页超时'));
    }
    await waitFor(() => loadMoreBtn.disabled === false && loadMoreBtn.textContent === '重试加载更多');
    assert.equal(ctx.getResults().querySelectorAll('.tg-ss-item').length, 2);

    // 4. 重试加载更多成功并增量追加卡片（原卡片 DOM 引用不被销毁）
    loadMoreBtn.click();
    await waitFor(() => pendingAppend.length === 2);
    assert.equal(pendingAppend[1].params.offset, 2);
    pageCount += 1;
    pendingAppend[1].resolve({
      total: 4,
      hasMore: false,
      ftsAvailable: true,
      degradedLike: false,
      indexStatus: makeStatus(),
      items: [
        makeSearchItem({ id: 103, title: '第三条结果' }),
        makeSearchItem({ id: 104, title: '第四条结果' })
      ]
    });
    await waitFor(() => ctx.getResults().querySelectorAll('.tg-ss-item').length === 4);
    const allCards = ctx.getResults().querySelectorAll('.tg-ss-item');
    assert.equal(allCards[0], firstCards[0]);
    assert.equal(allCards[1], firstCards[1]);
    assert.equal(ctx.getMetaCount().textContent, '命中 4 条');
    assert.equal(ctx.getPager().hidden, true);
    assert.equal(pageCount, 1);
  } finally {
    ctx.handle.unmount();
  }
});

test('session-search-view: 错误态清旧计数（Major-1）、重试在途防重（Minor-2）与三态空态/状态刷新脱困（Major-2）', async () => {
  let statusResp = makeStatus({ enabled: false, totalDocs: 0, totalFiles: 0, claudeEnabled: false });
  const searchHandlers = [];
  const pendingSearchResolvers = [];

  const ctx = await mountStandaloneSearchView({
    callHost: async (method, params) => {
      if (method === 'insights.searchStatus') {
        return { ok: true, status: statusResp };
      }
      if (method === 'insights.searchSessions') {
        if (searchHandlers.length > 0) {
          return searchHandlers.shift()(params);
        }
        return new Promise((resolve, reject) => {
          pendingSearchResolvers.push({ params, resolve, reject });
        });
      }
      return {};
    }
  });

  try {
    await ctx.handle.refreshStatus();
    const input = ctx.getInput();

    // 1. 先成功搜索 A（命中 45 条，返回 1 条，本次返回 ftsAvailable=false 但 indexStatus.ftsAvailable=true）
    searchHandlers.push(async () => ({
      total: 45,
      hasMore: true,
      ftsAvailable: false,
      degradedLike: true,
      indexStatus: makeStatus({ enabled: true, ftsAvailable: true, totalDocs: 200 }),
      items: [makeSearchItem({ id: 1, title: '旧命中 A' })]
    }));
    input.value = 'alpha';
    input.dispatch('keydown', { key: 'Enter', isComposing: false });
    await waitFor(() => ctx.getMetaCount().textContent === '命中 45 条（已显示 1）');

    // 2. Major-1：搜索 B 失败时必须清空 lastResponse 与 activeFromMs，计数栏显示「检索失败」而非泄漏「命中 45 条」
    searchHandlers.push(async () => {
      throw new Error('数据库繁忙');
    });
    input.value = 'ab';
    input.dispatch('keydown', { key: 'Enter', isComposing: false });
    await waitFor(() => ctx.getError().hidden === false);
    assert.equal(ctx.getMetaCount().textContent, '检索失败');
    assert.equal(ctx.getMetaCount().textContent.includes('45'), false, '错误态严禁泄漏上次查询的命中总数');
    assert.match(ctx.getQueryHint().textContent, /输入不足 3 字/, '清空旧 lastResponse 后应依据最新 indexStatus 刷新 queryHint');

    // 3. Minor-2：错误态重试按钮在 0-150ms 窗口内锁定防重
    const retryBtn = ctx.getError().querySelector('button');
    assert.ok(retryBtn);
    retryBtn.click();
    assert.equal(retryBtn.disabled, true);
    assert.equal(retryBtn.getAttribute('aria-busy'), 'true');
    assert.equal(retryBtn.textContent, '正在重试…');
    retryBtn.click();
    await waitFor(() => pendingSearchResolvers.length === 1);
    assert.equal(pendingSearchResolvers.length, 1, '重试在途连点不得发起重复 RPC');
    pendingSearchResolvers.shift().resolve({
      total: 0,
      hasMore: false,
      ftsAvailable: true,
      degradedLike: false,
      indexStatus: makeStatus({ enabled: false, totalDocs: 0, claudeEnabled: false }),
      items: []
    });
    await waitFor(() => ctx.getEmpty().hidden === false);

    // 4. Major-2：空态不读陈旧 lastResponse.indexStatus；状态变化刷新空态，totalDocs 0->大于0 与 claudeEnabled false->true 自动重查
    assert.match(ctx.getEmpty().textContent, /跨会话全文检索索引已在设置中关闭/);

    statusResp = makeStatus({ enabled: true, indexing: true, totalDocs: 0, claudeEnabled: false });
    await ctx.handle.refreshStatus();
    assert.match(ctx.getEmpty().textContent, /后台正在构建首轮索引/, '状态变为构建中时必须即时刷新空态文案');
    assert.equal(pendingSearchResolvers.length, 0, 'totalDocs 仍为 0 时不触发自动重查');

    // totalDocs 从 0 增至 >0 -> 自动重查
    statusResp = makeStatus({ enabled: true, indexing: false, totalDocs: 60, claudeEnabled: false });
    await ctx.handle.refreshStatus();
    await waitFor(() => pendingSearchResolvers.length === 1);
    pendingSearchResolvers.shift().resolve({
      total: 0,
      hasMore: false,
      ftsAvailable: true,
      degradedLike: false,
      indexStatus: statusResp,
      items: []
    });
    await waitFor(() => ctx.getEmpty().textContent.includes('当前条件无匹配结果'));

    // claudeEnabled 从 false 变为 true -> 自动重查
    statusResp = makeStatus({ enabled: true, indexing: false, totalDocs: 60, claudeEnabled: true });
    await ctx.handle.refreshStatus();
    await waitFor(() => pendingSearchResolvers.length === 1);
    pendingSearchResolvers.shift().resolve({
      total: 1,
      hasMore: false,
      ftsAvailable: true,
      degradedLike: false,
      indexStatus: statusResp,
      items: [makeSearchItem({ id: 55, source: 'claude', title: 'Claude 恢复命中' })]
    });
    await waitFor(() => ctx.getResults().textContent.includes('Claude 恢复命中'));

    // 5. 三态空态筛选救援按钮：有筛选时展示「清除筛选」并重置重查
    const errCb = ctx.container.querySelector('input[data-filter="onlyErrors"]');
    errCb.checked = true;
    errCb.dispatch('change');
    await waitFor(() => pendingSearchResolvers.length === 1);
    pendingSearchResolvers.shift().resolve({
      total: 0,
      hasMore: false,
      ftsAvailable: true,
      degradedLike: false,
      indexStatus: statusResp,
      items: []
    });
    await waitFor(() => ctx.getEmpty().textContent.includes('清除筛选'));
    const resetFilterBtn = ctx.getEmpty().querySelector('button');
    resetFilterBtn.click();
    await waitFor(() => pendingSearchResolvers.length === 1);
    assert.equal(errCb.checked, false);
    assert.equal(pendingSearchResolvers[0].params.onlyErrors, undefined);
    pendingSearchResolvers.shift().resolve({
      total: 1,
      hasMore: false,
      ftsAvailable: true,
      degradedLike: false,
      indexStatus: statusResp,
      items: [makeSearchItem({ id: 56, title: '清除筛选恢复' })]
    });
    await waitFor(() => ctx.getResults().textContent.includes('清除筛选恢复'));
  } finally {
    ctx.handle.unmount();
  }
});

test('session-search-view: Claude 只读预览 dialog 跨 Shadow DOM 焦点归还、isConnected、Escape、复制反馈与 unmount 清理', async () => {
  const toasts = [];
  let searchCount = 0;

  const ctx = await mountStandaloneSearchView({
    insideShadow: true,
    onToast: (msg, tone) => { toasts.push({ msg, tone }); },
    callHost: async (method) => {
      if (method === 'insights.searchStatus') {
        return { ok: true, status: makeStatus({ claudeEnabled: true }) };
      }
      if (method === 'insights.searchSessions') {
        searchCount += 1;
        return {
          total: 1,
          hasMore: false,
          ftsAvailable: true,
          degradedLike: false,
          indexStatus: makeStatus({ claudeEnabled: true }),
          items: [
            makeSearchItem({
              id: 201,
              source: 'claude',
              conversationId: 'claude-sess-1',
              role: 'command',
              title: 'Claude 只读样本',
              body: 'Claude 历史正文',
              cmdOrErr: 'node --test',
              sourcePath: 'C:/claude/proj/claude-sess-1.jsonl',
              filePaths: ['src/index.ts']
            })
          ]
        };
      }
      return {};
    }
  });

  try {
    await ctx.handle.refreshStatus();
    const input = ctx.getInput();
    input.value = 'claude-preview';
    input.dispatch('keydown', { key: 'Enter', isComposing: false });
    await waitFor(() => ctx.getResults().querySelector('[data-action="preview-claude"]'));

    const previewBtn = ctx.getResults().querySelector('[data-action="preview-claude"]');
    previewBtn.focus();
    assert.equal(ctx.shadowRoot.activeElement, previewBtn);
    previewBtn.click();

    const dlg = ctx.getDialog();
    assert.equal(dlg.open, true);
    assert.match(dlg.textContent, /Claude 历史正文/);
    assert.match(dlg.textContent, /node --test/);
    assert.match(dlg.textContent, /claude-sess-1\.jsonl/);

    // 1. 复制成功 / 失败 / 不可用反馈
    const copyBtn = dlg.querySelectorAll('button').find((b) => b.textContent === '复制文件路径');
    assert.ok(copyBtn);
    let copiedPath = '';
    ctx.sandbox.navigator.clipboard = {
      writeText: async (txt) => { copiedPath = txt; }
    };
    copyBtn.click();
    await waitFor(() => dlg.textContent.includes('已复制文件路径'));
    assert.equal(copiedPath, 'C:/claude/proj/claude-sess-1.jsonl');
    assert.equal(toasts.at(-1)?.tone, 'success');

    ctx.sandbox.navigator.clipboard = {
      writeText: async () => { throw new Error('clipboard denied'); }
    };
    copyBtn.click();
    await waitFor(() => dlg.textContent.includes('复制失败，请手动选中路径复制'));
    assert.equal(toasts.at(-1)?.tone, 'error');

    delete ctx.sandbox.navigator.clipboard;
    copyBtn.click();
    await waitFor(() => dlg.textContent.includes('当前环境不支持剪贴板写入'));

    // 2. Escape 关闭并跨 Shadow DOM 焦点归还至 previewBtn
    const escEv = dlg.dispatch('keydown', { key: 'Escape' });
    assert.equal(escEv._propagationStopped, true);
    assert.equal(dlg.open, false);
    assert.equal(ctx.shadowRoot.activeElement, previewBtn, '关闭预览窗后必须跨 Shadow DOM 归还焦点至触发按钮');

    // 3. 触发按钮断连（isConnected === false）时安全关闭不抛错且不聚焦断连节点
    previewBtn.click();
    assert.equal(dlg.open, true);
    previewBtn.remove();
    assert.equal(previewBtn.isConnected, false);
    let focusedDisconnected = false;
    previewBtn.addEventListener('focus', () => { focusedDisconnected = true; });
    dlg.close();
    assert.equal(dlg.open, false);
    assert.equal(focusedDisconnected, false);

    // 4. unmount 清理所有挂起定时器与弹窗
    input.value = 'after-unmount-debounce';
    input.dispatch('input');
    const prevCount = searchCount;
    ctx.handle.unmount();
    assert.equal(ctx.container.children.length, 0);
    await new Promise((r) => setTimeout(r, 240));
    assert.equal(searchCount, prevCount, 'unmount 后挂起的防抖不得触发检索 RPC');
  } finally {
    ctx.handle.unmount();
  }
});

test('sidebar-panel + app.ts 集成: 首拉失败回置脏标切回重试（Major-3）、session-search-updated 分流与覆层 Escape 让权/定位关覆层', async () => {
  const bundleCode = await buildSidebarPanelBundleInMemory();
  const dom = createMockDomSandbox();
  const locationObj = { pathname: '/c/conv-origin' };
  const rpcCalls = [];
  const eventListeners = [];
  let statusAttempt = 0;

  const sandbox = {
    document: dom.documentObj,
    window: dom.windowObj,
    location: locationObj,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    navigator: {},
    HTMLInputElement: dom.MockHTMLInputElement,
    HTMLSelectElement: dom.MockHTMLSelectElement,
    HTMLDialogElement: dom.MockHTMLDialogElement,
    __tiangongNative: {
      active: true,
      registerCleanup() {},
      registerOwnNode() {},
      registerSync() {},
      onEvent(fn) {
        eventListeners.push(fn);
        return () => {};
      },
      callHost(method, params) {
        rpcCalls.push({ method, params: params ? structuredClone(params) : {} });
        if (method === 'panel.getState') {
          return Promise.resolve({
            version: '0.22.0',
            settings: cloneDefaults(),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.22.0' }
          });
        }
        if (method === 'insights.overview') {
          return Promise.resolve({
            schemaVersion: 1,
            updatedAt: Date.now(),
            range: '7d',
            selectedDate: '2026-12-10',
            selectedWorkspace: '',
            query: '',
            sort: 'recent',
            kpi: {
              sessionsCount: 0, turnsCount: 0, stepsCount: 0,
              totalInputTokens: 0, uncachedInputTokens: 0, cacheReadTokens: 0,
              outputTokens: 0, thinkingTokens: 0, answerTokens: 0, totalTokens: 0,
              cacheHitRatePct: null, estimatedCostUsd: 0, unexpectedDrops: 0,
              unexpectedWasteUsd: 0, activeDurationMs: 0
            },
            dailySeries: [],
            heatmapDays: [],
            topSkills: [],
            topTools: [],
            topCommands: [],
            models: [],
            composition: [],
            workspaces: [],
            sessions: [],
            totalSessions: 0,
            page: 1,
            pageSize: 20
          });
        }
        if (method === 'insights.searchStatus') {
          statusAttempt += 1;
          if (statusAttempt === 1) {
            return Promise.reject(new Error('首拉状态暂不可用'));
          }
          return Promise.resolve({ ok: true, status: makeStatus({ claudeEnabled: true, totalDocs: 320 }) });
        }
        if (method === 'insights.searchSessions') {
          return Promise.resolve({
            total: 2,
            hasMore: false,
            ftsAvailable: true,
            degradedLike: false,
            indexStatus: makeStatus({ claudeEnabled: true, totalDocs: 320 }),
            items: [
              makeSearchItem({ id: 1, source: 'antigravity', conversationId: 'conv-jump target/1', title: 'AG 命中' }),
              makeSearchItem({ id: 2, source: 'claude', conversationId: 'claude-1', title: 'Claude 命中' })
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
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(bundleCode, sandbox);

  try {
    const trigger = dom.sidebarNav.querySelector('[data-testid="tiangong-sidebar-trigger"]');
    assert.ok(trigger);
    trigger.click();

    const overlay = dom.body.querySelector('[data-tiangong-root="panel-overlay"]');
    assert.ok(overlay);
    const sr = overlay.shadowRoot;
    await waitFor(() => rpcCalls.some((c) => c.method === 'panel.getState'));

    // 1. Major-3：首次切入搜索子页签失败后，metaCount 显示「索引状态暂不可用」，切回后自动重试成功
    sr.getElementById('subtab-insights-search').click();
    await waitFor(() => statusAttempt === 1);
    await waitFor(() => sr.querySelector('.tg-ss-meta-count')?.textContent === '索引状态暂不可用');

    sr.getElementById('subtab-insights-overview').click();
    sr.getElementById('subtab-insights-search').click();
    await waitFor(() => statusAttempt === 2);
    await waitFor(() => sr.querySelector('.tg-ss-meta-count')?.textContent === '已索引 12 份文件 · 320 条文档');

    // 再次切换不再重复拉取
    sr.getElementById('subtab-insights-overview').click();
    sr.getElementById('subtab-insights-search').click();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(statusAttempt, 2);

    // 2. session-search-updated 事件分流：当前页签可见时立即刷新；切走后仅标脏，切回再刷新
    for (const listener of eventListeners) listener('session-search-updated', {});
    await waitFor(() => statusAttempt === 3);

    sr.getElementById('tab-guard').click();
    for (const listener of eventListeners) listener('session-search-updated', {});
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(statusAttempt, 3, '不在搜索子页签时收到通知不得立即请求');

    sr.getElementById('tab-insights').click();
    await waitFor(() => statusAttempt === 4);

    // 3. 覆层模式：Claude 预览弹窗开启时捕获期 Escape 让权给弹窗，关闭后再 Escape 才关覆层
    const searchInput = sr.querySelector('.tg-ss-input');
    searchInput.value = 'overlay-check';
    searchInput.dispatch('keydown', { key: 'Enter', isComposing: false });
    await waitFor(() => sr.querySelector('[data-action="preview-claude"]'));

    sr.querySelector('[data-action="preview-claude"]').click();
    const dlg = sr.querySelector('.tg-ss-preview-dialog');
    assert.equal(dlg.open, true);

    const escWhileOpen = dom.windowObj.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(escWhileOpen._defaultPrevented, false);
    assert.ok(dom.body.querySelector('[data-tiangong-root="panel-overlay"]'), 'previewDialog 打开时捕获期 Escape 不得关闭覆层');

    dlg.close();
    const escAfterClose = dom.windowObj.dispatchEvent({ type: 'keydown', key: 'Escape' });
    assert.equal(escAfterClose._defaultPrevented, true);
    assert.equal(dom.body.querySelector('[data-tiangong-root="panel-overlay"]'), null, '关闭预览窗后再按 Escape 应关闭覆层');

    // 4. 重开覆层后点击「定位会话」自动关闭覆层并跳转会话路由
    trigger.click();
    const reopened = dom.body.querySelector('[data-tiangong-root="panel-overlay"]');
    assert.ok(reopened);
    const reopenedSr = reopened.shadowRoot;
    await waitFor(() => reopenedSr.getElementById('subtab-insights-search'));
    reopenedSr.getElementById('subtab-insights-search').click();
    await waitFor(() => reopenedSr.querySelector('.tg-ss-input'));
    const input2 = reopenedSr.querySelector('.tg-ss-input');
    input2.value = 'jump-check';
    input2.dispatch('keydown', { key: 'Enter', isComposing: false });
    await waitFor(() => reopenedSr.querySelector('[data-action="navigate-conversation"]'));

    reopenedSr.querySelector('[data-action="navigate-conversation"]').click();
    assert.equal(dom.body.querySelector('[data-tiangong-root="panel-overlay"]'), null, '定位会话后必须自动关闭覆层');
    assert.equal(locationObj.pathname, `/c/${encodeURIComponent('conv-jump target/1')}`);
  } finally {
    sandbox.__tiangongNative?.panel?.dispose?.();
  }
});

test('app.ts 集成: insights.search.{enabled, indexClaudeHistory} 回退/保存/搜索命中与 Sculta 6 指标卡及失败兜底', async () => {
  const appCode = await buildAppModuleInMemory();
  const { pkgVersion, cssText, panelTemplateAst } = loadTemplateAstAndStyles();
  const dom = createMockDomSandbox();
  const hostEl = new dom.MockNode('div');
  dom.body.appendChild(hostEl);

  const sandbox = {
    document: dom.documentObj,
    window: dom.windowObj,
    navigator: {},
    HTMLInputElement: dom.MockHTMLInputElement,
    HTMLSelectElement: dom.MockHTMLSelectElement,
    HTMLDialogElement: dom.MockHTMLDialogElement,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    console
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(appCode, sandbox);

  const initialSettings = cloneDefaults();
  delete initialSettings.modules.insights.search;

  const rpcCalls = [];
  let capAttempt = 0;

  const panel = sandbox.TianGongPanelMod.mountTianGongPanel(hostEl, {
    version: pkgVersion,
    templateAst: panelTemplateAst,
    stylesCss: cssText,
    initialTab: 'settings',
    callHost: async (method, params) => {
      rpcCalls.push({ method, params: params ? structuredClone(params) : {} });
      if (method === 'panel.getState') {
        return {
          version: pkgVersion,
          settings: structuredClone(initialSettings),
          quota: { available: false, fiveHour: null, weekly: null },
          events: [],
          routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
          cacheStats: null,
          updateState: { status: 'current', currentVersion: pkgVersion },
          catalog: {
            models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high'] }],
            effortLabels: { low: 'Low', medium: 'Medium', high: 'High' },
            researchSubagentModels: [{ id: 'flash', label: 'flash' }]
          }
        };
      }
      if (method === 'panel.saveSettings') {
        return { settings: params.patch };
      }
      if (method === 'panel.getCapabilities') {
        capAttempt += 1;
        if (capAttempt === 1) {
          throw new Error('能力配表读取异常');
        }
        return {
          generatedAt: Date.now(),
          injectedPromptPreview: '预览文本',
          roles: [],
          guardSummary: {
            globalEnabled: true,
            quotaGuardEnabled: true,
            quotaEnabled: true,
            blockThirdPartyPool: false,
            coldStartBreakerEnabled: true,
            coldStartMinCtxK: 150,
            coldStartIdleMinutes: 60,
            autoReviewLoopEnabled: true,
            stopGateRequireReview: true,
            sculta3d: { enabled: true, autoInjectEnabled: true, mode: 'default' },
            escalationRetryLimit: 2,
            singleSession5hPct: 3,
            swarm5hSoftPct: 5,
            swarm5hHardPct: 3,
            weeklySoftPct: 2,
            weeklyHardPct: 2
          },
          scultaInjectStats: {
            totalInjects: 12,
            editedCount: 7,
            noEditCount: 3,
            pendingCount: 2,
            adoptionRatePct: 70,
            lastInjectAt: 1733800000000
          },
          hooks: [],
          mcp: { serverName: 'tiangong', configured: true, active: true, tools: [] },
          rules: { id: 'rules', relativePath: 'rules/AGENTS.md', exists: true, bytes: 10, content: 'rule' },
          skills: []
        };
      }
      if (method === 'insights.searchStatus') {
        return { ok: true, status: makeStatus() };
      }
      if (method === 'insights.overview') {
        return {
          schemaVersion: 1,
          updatedAt: Date.now(),
          range: '7d',
          selectedDate: '2026-12-10',
          selectedWorkspace: '',
          query: '',
          sort: 'recent',
          kpi: {
            sessionsCount: 0, turnsCount: 0, stepsCount: 0,
            totalInputTokens: 0, uncachedInputTokens: 0, cacheReadTokens: 0,
            outputTokens: 0, thinkingTokens: 0, answerTokens: 0, totalTokens: 0,
            cacheHitRatePct: null, estimatedCostUsd: 0, unexpectedDrops: 0,
            unexpectedWasteUsd: 0, activeDurationMs: 0
          },
          dailySeries: [],
          heatmapDays: [],
          topSkills: [],
          topTools: [],
          topCommands: [],
          models: [],
          composition: [],
          workspaces: [],
          sessions: [],
          totalSessions: 0,
          page: 1,
          pageSize: 20
        };
      }
      return {};
    }
  });

  try {
    const sr = hostEl.shadowRoot;
    await waitFor(() => rpcCalls.some((c) => c.method === 'panel.getState'));
    await new Promise((r) => setTimeout(r, 20));

    // 1. insights.search 缺失安全回退（enabled: true, indexClaudeHistory: false）
    const searchEnabledEl = sr.getElementById('cfg-insights-search-enabled');
    const searchClaudeEl = sr.getElementById('cfg-insights-search-claude');
    assert.ok(searchEnabledEl && searchClaudeEl);
    assert.equal(searchEnabledEl.checked, true);
    assert.equal(searchClaudeEl.checked, false);

    // 2. 设置搜索命中测试
    const settingsSearchInput = sr.getElementById('settings-search-input');
    settingsSearchInput.value = 'Claude';
    settingsSearchInput.dispatch('input');
    const claudeRow = searchClaudeEl.parentNode;
    assert.equal(claudeRow.hasAttribute('hidden'), false, '搜索 Claude 时应命中并展示 #cfg-insights-search-claude 所在行');
    assert.ok(claudeRow.querySelectorAll('mark.tg-search-mark').length > 0);
    sr.getElementById('btn-settings-search-clear').click();

    // 3. 双向保存测试
    searchEnabledEl.checked = false;
    searchEnabledEl.dispatch('change');
    searchClaudeEl.checked = true;
    searchClaudeEl.dispatch('change');
    await waitFor(() => rpcCalls.some((c) => c.method === 'panel.saveSettings'));
    const lastSave = rpcCalls.filter((c) => c.method === 'panel.saveSettings').at(-1);
    assert.deepEqual(lastSave.params.patch.modules.insights.search, {
      enabled: false,
      indexClaudeHistory: true
    });

    // 保存后 sessionSearchPendingRefresh 已置脏：切到搜索页签应拉取状态
    sr.getElementById('tab-insights').click();
    sr.getElementById('subtab-insights-search').click();
    await waitFor(() => rpcCalls.some((c) => c.method === 'insights.searchStatus'));

    // 4. Sculta 6 指标统计卡与 renderCapabilitiesErrorFallback 兜底
    sr.getElementById('tab-guard').click();
    sr.getElementById('subtab-guard-capabilities').click();
    await waitFor(() => capAttempt === 1);
    await waitFor(() => sr.getElementById('cap-sculta-stats-summary').textContent === '读取失败');

    sr.getElementById('btn-cap-refresh').click();
    await waitFor(() => capAttempt === 2);
    await waitFor(() => sr.getElementById('cap-sculta-stats-grid').children.length === 6);

    const scultaSummary = sr.getElementById('cap-sculta-stats-summary').textContent;
    assert.match(scultaSummary, /自触发开启/);
    assert.match(scultaSummary, /累计 12 次注入/);
    assert.match(scultaSummary, /70\.0%/);

    const tiles = sr.getElementById('cap-sculta-stats-grid').children;
    const tilePairs = tiles.map((t) => ({
      label: t.querySelector('.cap-metric-label')?.textContent,
      value: t.querySelector('.cap-metric-value')?.textContent,
      isOk: t.querySelector('.cap-metric-value')?.classList.contains('is-ok')
    }));
    assert.deepEqual(tilePairs.slice(0, 5), [
      { label: '累计注入', value: '12', isOk: true },
      { label: '编辑采纳', value: '7', isOk: true },
      { label: '30m 未编辑', value: '3', isOk: false },
      { label: '待观察', value: '2', isOk: false },
      { label: '编辑采纳率', value: '70.0%', isOk: true }
    ]);
    assert.equal(tilePairs[5].label, '最近注入');
    assert.notEqual(tilePairs[5].value, '-');
  } finally {
    panel.unmount();
  }
});
