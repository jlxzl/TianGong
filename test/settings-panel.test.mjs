import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as esbuild from 'esbuild';
import { cloneDefaults, loadSettings, saveSettings } from '../src/core/settings.mjs';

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

function findAstNodeById(nodes, targetId) {
  for (const node of nodes || []) {
    if (!Array.isArray(node)) continue;
    const [, attrs, children] = node;
    if (attrs && attrs.id === targetId) return node;
    if (Array.isArray(children)) {
      const hit = findAstNodeById(children, targetId);
      if (hit) return hit;
    }
  }
  return null;
}

function collectAstText(node) {
  if (typeof node === 'string') return node;
  if (!Array.isArray(node)) return '';
  return (node[2] || []).map(collectAstText).join('');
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

function assertSafeText(label, text) {
  const forbiddenApiPattern = new RegExp(
    `\\b(?:${['inner', 'HTML'].join('')}|${['outer', 'HTML'].join('')}|${['insert', 'Adjacent', 'HTML'].join('')})\\b`
  );
  assert.equal(forbiddenApiPattern.test(text), false, `${label} 严禁包含受限 DOM 注入 API`);
  assert.equal(/\p{Extended_Pictographic}/u.test(text), false, `${label} 严禁包含 emoji`);
  assert.equal(/\p{Extended_Pictographic}/u.test(decodeJsUnicodeEscapes(text)), false, `${label} 严禁包含转义 emoji`);
}

function loadTemplateAstAndStyles() {
  const pkgMeta = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8'));
  const pkgVersion = String(pkgMeta.version || '0.9.0').trim();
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
    templateHtml,
    panelTemplateAst: parseStaticHtmlToAst(bodyMarkup),
    navLogoAst: parseStaticHtmlToAst(rawLogo)[0] || null
  };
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
    get options() {
      return this.children.filter((c) => c.tagName === 'OPTION');
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? (this.parentNode.children[idx + 1] || null) : null;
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
    focus() {
      let cur = this;
      while (cur) {
        if (cur.tagName === '#SHADOW') {
          cur.activeElement = this;
          break;
        }
        cur = cur.parentNode || null;
      }
      this.dispatch('focus', { target: this });
    }
    select() {}
    scrollIntoView() {}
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
      if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
        if (this.options.length === 1 || child.hasAttribute('selected')) {
          this.value = child.value;
        }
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
      let defaultPrevented = false;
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
    addEventListener() {},
    removeEventListener() {}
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
    addEventListener() {},
    removeEventListener() {}
  };

  return {
    MockNode,
    documentObj,
    windowObj,
    body,
    MockHTMLInputElement,
    MockHTMLSelectElement,
    MockHTMLDialogElement
  };
}

async function mountPanelInMockSandbox({ initialSettings, callHostImpl }) {
  const { pkgVersion, cssText, panelTemplateAst } = loadTemplateAstAndStyles();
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
  const appCode = built.outputFiles[0].text;
  assertSafeText('src/ui/app.ts bundle', appCode);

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

  const rpcCalls = [];
  let state = structuredClone(initialSettings);

  const panel = sandbox.TianGongPanelMod.mountTianGongPanel(hostEl, {
    version: pkgVersion,
    templateAst: panelTemplateAst,
    stylesCss: cssText,
    initialTab: 'settings',
    callHost: async (method, params) => {
      rpcCalls.push({ method, params: params ? structuredClone(params) : {} });
      if (typeof callHostImpl === 'function') {
        return callHostImpl(method, params, {
          getState: () => state,
          setState: (next) => { state = next; }
        });
      }
      if (method === 'panel.getState') {
        return {
          version: pkgVersion,
          settings: structuredClone(state),
          quota: { available: false, fiveHour: null, weekly: null },
          events: [],
          routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
          cacheStats: null,
          updateState: { status: 'current', currentVersion: pkgVersion },
          catalog: {
            models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
            effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
            researchSubagentModels: [{ id: 'flash', label: 'flash' }]
          }
        };
      }
      if (method === 'panel.getRuntimeHealth') {
        return {
          checkedAt: Date.now(),
          overallStatus: 'ok',
          sidecar: { id: 'tiangong-bridge', version: pkgVersion, pid: 1000, startedAt: Date.now(), uptimeMs: 1000, dataDir: '', runningServersCount: 0 },
          cdp: { connected: true, attachedWindows: 1, everConnected: true, lastError: '', portFile: '' },
          launcher: null,
          tasks: []
        };
      }
      return {};
    }
  });

  await waitFor(() => rpcCalls.some((c) => c.method === 'panel.getState'));
  await new Promise((r) => setTimeout(r, 20));

  return {
    panel,
    shadowRoot: hostEl.shadowRoot,
    rpcCalls
  };
}

test('settings-panel: 静态模板 AST 闭合门禁、7 项新控件存在性、编码安全及 CSS 规则校验', async () => {
  const checkedFiles = ['src/ui/index.html', 'src/ui/app.ts', 'src/ui/quota-history-view.ts', 'src/ui/styles.css'];
  for (const rel of checkedFiles) {
    const buf = readFileSync(join(ROOT_DIR, rel));
    assert.notDeepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${rel} 不得带 UTF-8 BOM`);
    assertSafeText(rel, buf.toString('utf8'));
  }

  const { panelTemplateAst, cssText, pkgVersion, navLogoAst } = loadTemplateAstAndStyles();
  assert.ok(panelTemplateAst.length > 0);
  assert.match(cssText, /\.insights-options-grid\s*\{/);
  assert.match(cssText, /\.hint\.is-error\s*\{[\s\S]*?color:\s*var\(--danger\);/);
  assert.match(cssText, /input\.is-invalid[\s\S]*?border-color:\s*var\(--danger\);/);

  const expectedSelectControls = [
    { id: 'insights-context-placement', name: 'insights.contextPlacement', values: ['all', 'tab', 'sidebar', 'hide'] },
    { id: 'insights-auto-overview-steps', name: 'insights.overviewAutoSteps', values: ['0', '100', '200', '300'] },
    { id: 'insights-delta-base', name: 'insights.defaultDeltaBase', values: ['turn', 'step'] },
    { id: 'insights-tool-sort', name: 'insights.defaultToolSort', values: ['size', 'count', 'name'] },
    { id: 'insights-file-sort', name: 'insights.defaultFileSort', values: ['count', 'lines', 'latest', 'path', 'name'] }
  ];

  for (const spec of expectedSelectControls) {
    const node = findAstNodeById(panelTemplateAst, spec.id);
    assert.ok(node, `模板缺少控件 #${spec.id}`);
    assert.equal(node[0].toLowerCase(), 'select');
    assert.equal(node[1]?.name, spec.name);
    const optValues = (node[2] || [])
      .filter((c) => Array.isArray(c) && c[0].toLowerCase() === 'option')
      .map((c) => c[1]?.value);
    assert.deepEqual(optValues, spec.values, `#${spec.id} option 枚举值不匹配`);
  }

  const jumpNode = findAstNodeById(panelTemplateAst, 'insights-context-jump');
  assert.ok(jumpNode, '模板缺少控件 #insights-context-jump');
  assert.equal(jumpNode[0].toLowerCase(), 'input');
  assert.equal(jumpNode[1]?.type, 'checkbox');
  assert.equal(jumpNode[1]?.name, 'insights.contextJumpEnabled');

  const shortcutNode = findAstNodeById(panelTemplateAst, 'insights-modal-shortcut');
  assert.ok(shortcutNode, '模板缺少控件 #insights-modal-shortcut');
  assert.equal(shortcutNode[0].toLowerCase(), 'input');
  assert.equal(shortcutNode[1]?.type, 'text');
  assert.equal(shortcutNode[1]?.name, 'insights.contextModalShortcut');
  assert.equal(shortcutNode[1]?.placeholder, 'Ctrl+Alt+K');

  const shortcutHint = findAstNodeById(panelTemplateAst, 'insights-modal-shortcut-hint');
  assert.ok(shortcutHint, '模板缺少 #insights-modal-shortcut-hint 提示文案');
  assert.match(collectAstText(shortcutHint), /修饰键\+字母\/数字.*Ctrl\+Alt\+K/);

  // 验证 sidebar-panel.js 整体浏览器打包零报错且零受限 DOM API
  const sidebarBuilt = await esbuild.build({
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
  assert.equal(sidebarBuilt.errors.length, 0);
  assert.equal(sidebarBuilt.warnings.length, 0);
  assertSafeText('sidebar-panel bundle', sidebarBuilt.outputFiles[0].text);
});

test('settings-panel: renderSettings 非法/缺失值安全回退、全量双向往返保存与非法快捷键回退', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-settings-panel-'));
  try {
    // 1. 构造含非法值与缺失字段的初始配置，验证 renderSettings 安全回退默认值
    const dirtySettings = cloneDefaults();
    dirtySettings.modules.insights = {
      enabled: true,
      sessionTabsEnabled: true,
      resetTabOnConversationChange: true,
      fleetTabVisibility: 'always',
      defaultOverviewRange: '7d',
      defaultTimelineGranularity: 'turn',
      defaultTimelineMode: 'total',
      contextPlacement: 'invalid-place',
      overviewAutoSteps: 999,
      defaultDeltaBase: 'invalid-base',
      defaultToolSort: 'invalid-tool',
      defaultFileSort: 'invalid-file',
      contextJumpEnabled: 'not-a-boolean',
      contextModalShortcut: 'Ctrl+Alt+Shift+Meta+K'
    };

    const sessionA = await mountPanelInMockSandbox({ initialSettings: dirtySettings });
    try {
      const sr = sessionA.shadowRoot;
      assert.equal(sr.getElementById('insights-context-placement').value, 'all');
      assert.equal(sr.getElementById('insights-auto-overview-steps').value, '200');
      assert.equal(sr.getElementById('insights-delta-base').value, 'turn');
      assert.equal(sr.getElementById('insights-tool-sort').value, 'size');
      assert.equal(sr.getElementById('insights-file-sort').value, 'count');
      assert.equal(sr.getElementById('insights-context-jump').checked, true);
      assert.equal(sr.getElementById('insights-modal-shortcut').value, 'Ctrl+Alt+K');
    } finally {
      sessionA.panel.unmount();
    }

    // 1b. 完全缺失 modules.insights 对象时同样安全回退默认值
    const missingInsights = cloneDefaults();
    delete missingInsights.modules.insights;
    const sessionMissing = await mountPanelInMockSandbox({ initialSettings: missingInsights });
    try {
      const sr = sessionMissing.shadowRoot;
      assert.equal(sr.getElementById('insights-context-placement').value, 'all');
      assert.equal(sr.getElementById('insights-auto-overview-steps').value, '200');
      assert.equal(sr.getElementById('insights-delta-base').value, 'turn');
      assert.equal(sr.getElementById('insights-tool-sort').value, 'size');
      assert.equal(sr.getElementById('insights-file-sort').value, 'count');
      assert.equal(sr.getElementById('insights-context-jump').checked, true);
      assert.equal(sr.getElementById('insights-modal-shortcut').value, 'Ctrl+Alt+K');
    } finally {
      sessionMissing.panel.unmount();
    }

    // 2. 使用真实 settings.mjs 持久化闭环，验证非默认回填 + 修改 7 项字段提交 + 非法快捷键回退
    const customInitial = saveSettings({
      modules: {
        insights: {
          contextPlacement: 'tab',
          overviewAutoSteps: 100,
          defaultDeltaBase: 'step',
          defaultToolSort: 'count',
          defaultFileSort: 'lines',
          contextJumpEnabled: false,
          contextModalShortcut: 'Alt+M'
        }
      }
    }, { dataDir });

    const sessionB = await mountPanelInMockSandbox({
      initialSettings: customInitial,
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.9.0',
            settings: loadSettings({ dataDir }),
            quota: { available: false, fiveHour: null, weekly: null },
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.9.0' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'panel.saveSettings') {
          const next = saveSettings(params?.patch || {}, { dataDir });
          return {
            savedAt: Date.now(),
            settings: next,
            quota: { available: false, fiveHour: null, weekly: null },
            updateState: { status: 'current', currentVersion: '0.9.0' }
          };
        }
        if (method === 'panel.getRuntimeHealth') {
          return {
            checkedAt: Date.now(),
            overallStatus: 'ok',
            sidecar: { id: 'tiangong-bridge', version: '0.9.0', pid: 1000, startedAt: Date.now(), uptimeMs: 1000, dataDir, runningServersCount: 0 },
            cdp: { connected: true, attachedWindows: 1, everConnected: true, lastError: '', portFile: '' },
            launcher: null,
            tasks: []
          };
        }
        return {};
      }
    });

    try {
      const sr = sessionB.shadowRoot;
      const placementEl = sr.getElementById('insights-context-placement');
      const autoStepsEl = sr.getElementById('insights-auto-overview-steps');
      const deltaBaseEl = sr.getElementById('insights-delta-base');
      const toolSortEl = sr.getElementById('insights-tool-sort');
      const fileSortEl = sr.getElementById('insights-file-sort');
      const jumpEl = sr.getElementById('insights-context-jump');
      const shortcutEl = sr.getElementById('insights-modal-shortcut');
      const shortcutHintEl = sr.getElementById('insights-modal-shortcut-hint');
      const formEl = sr.getElementById('settings-form');

      // 校验首次挂载回填非默认值
      assert.equal(placementEl.value, 'tab');
      assert.equal(autoStepsEl.value, '100');
      assert.equal(deltaBaseEl.value, 'step');
      assert.equal(toolSortEl.value, 'count');
      assert.equal(fileSortEl.value, 'lines');
      assert.equal(jumpEl.checked, false);
      assert.equal(shortcutEl.value, 'Alt+M');

      // 阻止表单回车默认提交
      const submitEv = formEl.dispatch('submit');
      assert.equal(submitEv.defaultPrevented, true, 'settings-form 必须拦截 submit 默认提交');

      // 修改全部 7 项新偏好设置（含快捷键首尾空白自动 trim）
      placementEl.value = 'sidebar';
      placementEl.dispatch('change');
      autoStepsEl.value = '300';
      autoStepsEl.dispatch('change');
      deltaBaseEl.value = 'turn';
      deltaBaseEl.dispatch('change');
      toolSortEl.value = 'name';
      toolSortEl.dispatch('change');
      fileSortEl.value = 'path';
      fileSortEl.dispatch('change');
      jumpEl.checked = true;
      jumpEl.dispatch('change');
      shortcutEl.value = '  Ctrl+Alt+P  ';
      shortcutEl.dispatch('change');

      await waitFor(() => sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length >= 1);
      await waitFor(() => loadSettings({ dataDir }).modules.insights.contextModalShortcut === 'Ctrl+Alt+P');

      const saveCall = sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').at(-1);
      const savedInsightsPatch = saveCall.params.patch.modules.insights;
      assert.equal(savedInsightsPatch.contextPlacement, 'sidebar');
      assert.strictEqual(savedInsightsPatch.overviewAutoSteps, 300, 'overviewAutoSteps 必须采集为数字');
      assert.equal(savedInsightsPatch.defaultDeltaBase, 'turn');
      assert.equal(savedInsightsPatch.defaultToolSort, 'name');
      assert.equal(savedInsightsPatch.defaultFileSort, 'path');
      assert.strictEqual(savedInsightsPatch.contextJumpEnabled, true);
      assert.equal(savedInsightsPatch.contextModalShortcut, 'Ctrl+Alt+P');
      assert.equal(shortcutEl.value, 'Ctrl+Alt+P', '提交后快捷键输入框应同步为 trim 后结果');

      const persisted = loadSettings({ dataDir }).modules.insights;
      assert.equal(persisted.contextPlacement, 'sidebar');
      assert.strictEqual(persisted.overviewAutoSteps, 300);
      assert.equal(persisted.defaultDeltaBase, 'turn');
      assert.equal(persisted.defaultToolSort, 'name');
      assert.equal(persisted.defaultFileSort, 'path');
      assert.strictEqual(persisted.contextJumpEnabled, true);
      assert.equal(persisted.contextModalShortcut, 'Ctrl+Alt+P');

      // 校验输入中间态（Ctrl+）触发轻量错误提示且不保存非法字符串
      const savesBeforeInvalidInput = sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length;
      shortcutEl.value = 'Ctrl+';
      shortcutEl.dispatch('input');
      assert.equal(shortcutHintEl.classList.contains('is-error'), true);
      assert.equal(shortcutEl.classList.contains('is-invalid'), true);
      assert.equal(shortcutEl.getAttribute('aria-invalid'), 'true');
      await new Promise((r) => setTimeout(r, 520));
      assert.equal(
        sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length,
        savesBeforeInvalidInput,
        '键入非法中间态不得触发保存'
      );

      // 提交非法快捷键（change + focusout）时还原为当前已保存有效快捷键 Ctrl+Alt+P，不得发覆盖保存 RPC
      shortcutEl.value = 'bad-shortcut-F12';
      shortcutEl.dispatch('change');
      shortcutEl.dispatch('focusout');
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(
        sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length,
        savesBeforeInvalidInput,
        '提交非法快捷键不得触发覆盖保存 RPC'
      );
      assert.equal(shortcutEl.value, 'Ctrl+Alt+P');
      assert.equal(shortcutEl.hasAttribute('aria-invalid'), false);
      assert.equal(shortcutHintEl.classList.contains('is-error'), true);
      assert.match(shortcutHintEl.textContent, /Ctrl\+Alt\+P/);

      // 校验合法 input 防抖保存（450ms 后自动保存 Alt+J）与失焦 focusout 兜底还原
      const savesBeforeDebounce = sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length;
      shortcutEl.value = 'Alt+J';
      shortcutEl.dispatch('input');
      assert.equal(shortcutHintEl.classList.contains('is-error'), false);
      assert.equal(shortcutEl.classList.contains('is-invalid'), false);
      assert.equal(shortcutEl.hasAttribute('aria-invalid'), false);
      await waitFor(() => sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length > savesBeforeDebounce);
      assert.equal(
        sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').at(-1).params.patch.modules.insights.contextModalShortcut,
        'Alt+J'
      );

      // 重复修饰键 Ctrl+Ctrl+K 必须被拒收，且触发 change+focusout 后仍保留 Alt+J 不发 RPC
      const savesAfterAltJ = sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length;
      shortcutEl.value = 'Ctrl+Ctrl+K';
      shortcutEl.dispatch('input');
      assert.equal(shortcutEl.getAttribute('aria-invalid'), 'true');
      shortcutEl.dispatch('change');
      shortcutEl.dispatch('focusout');
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(shortcutEl.value, 'Alt+J', '重复修饰键应被拒收并还原为已保存的 Alt+J');
      assert.equal(
        sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length,
        savesAfterAltJ,
        '重复修饰键不得触发保存 RPC'
      );

      // 合法输入启动 450ms 防抖后，100ms 退格成非法态必须取消防抖定时器且不再发 RPC
      shortcutEl.value = 'Ctrl+Alt+M';
      shortcutEl.dispatch('input');
      await new Promise((r) => setTimeout(r, 100));
      shortcutEl.value = 'Ctrl+Alt+';
      shortcutEl.dispatch('input');
      assert.equal(shortcutEl.getAttribute('aria-invalid'), 'true');
      await new Promise((r) => setTimeout(r, 520));
      assert.equal(
        sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length,
        savesAfterAltJ,
        '合法输入后退格成非法态必须取消防抖不再发 RPC'
      );
      assert.equal(loadSettings({ dataDir }).modules.insights.contextModalShortcut, 'Alt+J');

      // 直接 focusout 还原已保存快捷键 Alt+J
      shortcutEl.value = 'still-invalid';
      shortcutEl.dispatch('input');
      assert.equal(shortcutEl.getAttribute('aria-invalid'), 'true');
      shortcutEl.dispatch('focusout');
      assert.equal(shortcutEl.value, 'Alt+J', 'focusout 时非法未提交值应还原为当前已保存有效快捷键');
      assert.equal(shortcutEl.hasAttribute('aria-invalid'), false);

      // 验证关闭自动切换（0）和 hide/latest/name 边界组合，以及快捷键未提交非法态时改其他控件仍保留已保存 Alt+J
      const savesBeforeZero = sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length;
      shortcutEl.value = 'invalid-raw-value';
      autoStepsEl.value = '0';
      placementEl.value = 'hide';
      fileSortEl.value = 'latest';
      fileSortEl.dispatch('change');

      await waitFor(() => sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length > savesBeforeZero);
      const lastCall = sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').at(-1);
      assert.strictEqual(lastCall.params.patch.modules.insights.overviewAutoSteps, 0);
      assert.equal(lastCall.params.patch.modules.insights.contextPlacement, 'hide');
      assert.equal(lastCall.params.patch.modules.insights.defaultFileSort, 'latest');
      assert.equal(
        lastCall.params.patch.modules.insights.contextModalShortcut,
        'Alt+J',
        '改动其他控件时，非法编辑态快捷键必须回退为已保存的 Alt+J 而非默认值'
      );

      // 验证小写输入 ctrl+alt+p 自动规范保存为 Ctrl+Alt+P
      const savesBeforeLower = sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length;
      shortcutEl.value = '  ctrl+alt+p  ';
      shortcutEl.dispatch('change');
      await waitFor(() => sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length > savesBeforeLower);
      const lowerCall = sessionB.rpcCalls.filter((c) => c.method === 'panel.saveSettings').at(-1);
      assert.equal(lowerCall.params.patch.modules.insights.contextModalShortcut, 'Ctrl+Alt+P');
      assert.equal(shortcutEl.value, 'Ctrl+Alt+P');
      assert.equal(loadSettings({ dataDir }).modules.insights.contextModalShortcut, 'Ctrl+Alt+P');
    } finally {
      sessionB.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('v2.38.0 适配: 账号邮箱隐私联动（auto / mask / show）零明文脱敏与冷启动自动化豁免开关', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-privacy-'));
  const secretEmailA = 'alice.secret@example.com';
  const secretEmailB = 'bob.work@corp.example.com';
  try {
    const quotaFixture = {
      available: true,
      accountEmail: secretEmailA,
      fiveHour: { remainingPct: 68, resetTimeMs: Date.now() + 3600_000, ageMinutes: 1, fresh: true },
      weekly: { remainingPct: 82, resetTimeMs: Date.now() + 86400_000, ageMinutes: 1, fresh: true }
    };
    const quotaHistoryFixture = {
      accounts: [secretEmailA, secretEmailB],
      cycles: [
        {
          cycleKey: `${secretEmailA}::gemini-5h@${Date.now() + 3600_000}`,
          id: 'c1',
          accountEmail: secretEmailA,
          window: '5h',
          active: true,
          fresh: true,
          remainingPct: 68,
          usedPct: 32,
          cycleStartMs: Date.now() - 3600_000,
          resetTimeMs: Date.now() + 3600_000,
          lastAt: Date.now() - 60_000,
          checkpointCount: 4,
          observedCostUsd: 1.2,
          usdPerPct: 0.04,
          estimateUsd: 4.0,
          remainingUsd: 2.72
        },
        {
          cycleKey: `${secretEmailB}::gemini-weekly@${Date.now() - 3600_000}`,
          id: 'c2',
          accountEmail: secretEmailB,
          window: 'weekly',
          active: false,
          fresh: false,
          remainingPct: 45,
          usedPct: 55,
          cycleStartMs: Date.now() - 86400_000,
          resetTimeMs: Date.now() - 3600_000,
          lastAt: Date.now() - 7200_000,
          checkpointCount: 6,
          observedCostUsd: 8.5,
          usdPerPct: 0.15,
          estimateUsd: 15.0,
          remainingUsd: 6.75
        }
      ]
    };

    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.11.1',
            settings: loadSettings({ dataDir }),
            hostPrivacy: { hideAccountEmail: true, detected: true, source: 'config.json' },
            quota: quotaFixture,
            quotaHistory: quotaHistoryFixture,
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.11.1' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'panel.saveSettings') {
          const next = saveSettings(params?.patch || {}, { dataDir });
          return {
            savedAt: Date.now(),
            settings: next,
            quota: quotaFixture,
            updateState: { status: 'current', currentVersion: '0.11.1' }
          };
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      const quotaBadges = sr.getElementById('quota-badges');
      const acctSelect = sr.getElementById('quota-history-account');
      const historyBody = sr.getElementById('quota-history-tbody');
      const privacySel = sr.getElementById('insights-account-email-privacy');
      const exemptAutoEl = sr.getElementById('cold-exempt-automation');

      // 默认配置应为 auto 且豁免定时自动化开启
      assert.equal(privacySel.value, 'auto');
      assert.equal(exemptAutoEl.checked, true);

      // 1) auto 模式下收到宿主 hostPrivacy.hideAccountEmail=true -> 全链路零明文邮箱（含 textContent / title / option.value）
      const dumpVisibleAndAttrs = (root) => {
        const parts = [];
        const walk = (n) => {
          if (!n) return;
          if (n.textContent) parts.push(String(n.textContent));
          if (typeof n.getAttribute === 'function') {
            for (const attr of ['title', 'value', 'data-cycle-key', 'data-cycle-row', 'aria-label']) {
              const v = n.getAttribute(attr);
              if (v) parts.push(String(v));
            }
          }
          if (n.attributes instanceof Map) {
            for (const v of n.attributes.values()) {
              if (v) parts.push(String(v));
            }
          }
          if (n.title) parts.push(String(n.title));
          if (typeof n.value === 'string' && n.value) parts.push(n.value);
          for (const c of n.children || []) walk(c);
        };
        walk(root);
        return parts.join(' | ');
      };

      const maskedDump = [
        dumpVisibleAndAttrs(quotaBadges),
        dumpVisibleAndAttrs(acctSelect),
        dumpVisibleAndAttrs(historyBody)
      ].join('\n');
      assert.equal(maskedDump.includes(secretEmailA), false, '隐私隐藏态下不得出现当前账号明文邮箱');
      assert.equal(maskedDump.includes(secretEmailB), false, '隐私隐藏态下不得出现历史账号明文邮箱');
      assert.match(quotaBadges.textContent, /已隐藏/);

      // 在隐私隐藏态下仍可按脱敏下拉选项准确筛选单账号周期
      acctSelect.value = '__acct_idx_1';
      acctSelect.dispatch('change');
      assert.equal(
        historyBody.querySelectorAll('tr.qh-row').length,
        1,
        `筛选 __acct_idx_1 后应显示 1 条真实周期行，实际：opts=${JSON.stringify(acctSelect.options.map((o) => [o.value, o.textContent]))} win=${JSON.stringify(sr.getElementById('quota-history-window').value)} html=${dumpVisibleAndAttrs(historyBody)}`
      );

      // 2) 手动切到 show -> 恢复显示真实邮箱，且同步保存设置与豁免开关
      privacySel.value = 'show';
      exemptAutoEl.checked = false;
      privacySel.dispatch('change');
      await waitFor(() => session.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length >= 1);
      const saved = loadSettings({ dataDir });
      assert.equal(saved.modules.insights.accountEmailPrivacy, 'show');
      assert.equal(saved.modules.quotaGuard.cacheProtection.exemptAutomationColdStart, false);
      assert.ok(quotaBadges.textContent.includes(secretEmailA));
      assert.ok(
        dumpVisibleAndAttrs(historyBody).includes(secretEmailB),
        `切到 show 并保存后历史表格必须立刻恢复显示真实邮箱，实际：${dumpVisibleAndAttrs(historyBody)}`
      );
      assert.ok(
        dumpVisibleAndAttrs(acctSelect).includes(secretEmailA),
        `切到 show 并保存后账号筛选器必须立刻恢复显示真实邮箱，实际：${dumpVisibleAndAttrs(acctSelect)}`
      );

      // 3) 切到 mask -> 即便宿主未隐藏也强制脱敏（顶栏、筛选器与历史表格三处同步清零）
      session.panel.setHostHideEmail(false);
      privacySel.value = 'mask';
      privacySel.dispatch('change');
      await waitFor(() => loadSettings({ dataDir }).modules.insights.accountEmailPrivacy === 'mask');
      const remaskedDump = [
        dumpVisibleAndAttrs(quotaBadges),
        dumpVisibleAndAttrs(acctSelect),
        dumpVisibleAndAttrs(historyBody)
      ].join('\n');
      assert.equal(remaskedDump.includes(secretEmailA), false, '切到 mask 后不得残留当前账号明文邮箱');
      assert.equal(remaskedDump.includes(secretEmailB), false, '切到 mask 后不得残留历史账号明文邮箱');
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('额度周期与校准视图: 驾驶舱浅样本历史基线估算、池/范围/空转筛选、按需轨迹展开与实时广播不弹回', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-qh-ui-'));
  try {
    const now = Date.parse('2026-12-06T12:00:00Z');
    const history30d = {
      available: true,
      engine: 'sqlite',
      rangeDays: 30,
      hotRetentionDays: 400,
      accounts: ['user@example.com'],
      storageStats: { engine: 'sqlite', hotRetentionDays: 400, hotRows: 5, archiveYears: [2025], queriedArchiveYears: [] },
      cycles: [
        // 当前活跃浅样本（仅用 1.5%，应自动按历史基线估算剩余价值）
        {
          cycleKey: 'k-act-5h',
          id: 'user@example.com::gemini-5h',
          accountEmail: 'user@example.com',
          poolKey: 'gemini',
          bucketId: 'gemini-5h',
          window: '5h',
          active: true,
          fresh: true,
          fraction: 0.985,
          remainingPct: 98.5,
          usedPct: 1.5,
          cycleStartMs: now - 30 * 60_000,
          resetTimeMs: now + 4.5 * 3600_000,
          lastAt: now - 60_000,
          checkpointCount: 2,
          observedCostUsd: 6,
          observedRequests: 20,
          observedTokens: 12_000_000,
          estimateUsd: 400,
          usdPerPct: 4,
          remainingUsd: 394,
          confidence: 'low'
        },
        // 历史深度样本 1 & 2（~$550 满池基线）
        {
          cycleKey: 'k-hist-1',
          id: 'user@example.com::gemini-5h',
          accountEmail: 'user@example.com',
          poolKey: 'gemini',
          bucketId: 'gemini-5h',
          window: '5h',
          active: false,
          fresh: false,
          fraction: 0.8,
          remainingPct: 80,
          usedPct: 20,
          cycleStartMs: now - 24 * 3600_000,
          resetTimeMs: now - 19 * 3600_000,
          lastAt: now - 20 * 3600_000,
          checkpointCount: 8,
          observedCostUsd: 110,
          observedRequests: 150,
          observedTokens: 250_000_000,
          estimateUsd: 550,
          usdPerPct: 5.5,
          remainingUsd: 440,
          confidence: 'high',
          reboundCount: 4
        },
        {
          cycleKey: 'k-hist-2',
          id: 'user@example.com::gemini-5h',
          accountEmail: 'user@example.com',
          poolKey: 'gemini',
          bucketId: 'gemini-5h',
          window: '5h',
          active: false,
          fresh: false,
          fraction: 0.82,
          remainingPct: 82,
          usedPct: 18,
          cycleStartMs: now - 48 * 3600_000,
          resetTimeMs: now - 43 * 3600_000,
          lastAt: now - 44 * 3600_000,
          checkpointCount: 6,
          observedCostUsd: 100.8,
          observedRequests: 120,
          observedTokens: 210_000_000,
          estimateUsd: 560,
          usdPerPct: 5.6,
          remainingUsd: 459.2,
          confidence: 'high'
        },
        // 0% 空转记录（默认应被隐藏）
        {
          cycleKey: 'k-idle-0',
          id: 'user@example.com::gemini-5h',
          accountEmail: 'user@example.com',
          poolKey: 'gemini',
          bucketId: 'gemini-5h',
          window: '5h',
          active: false,
          fresh: false,
          fraction: 1,
          remainingPct: 100,
          usedPct: 0,
          cycleStartMs: now - 72 * 3600_000,
          resetTimeMs: now - 67 * 3600_000,
          lastAt: now - 67 * 3600_000,
          checkpointCount: 1,
          observedCostUsd: 0,
          observedRequests: 0,
          isIdle: true
        },
        // 3P 池记录（默认 Gemini 池下应隐藏，切到 3P 池可见）
        {
          cycleKey: 'k-3p-1',
          id: 'user@example.com::3p-5h',
          accountEmail: 'user@example.com',
          poolKey: '3p',
          bucketId: '3p-5h',
          window: '5h',
          active: true,
          fresh: true,
          fraction: 0.9,
          remainingPct: 90,
          usedPct: 10,
          cycleStartMs: now - 3600_000,
          resetTimeMs: now + 4 * 3600_000,
          lastAt: now - 60_000,
          checkpointCount: 3,
          observedCostUsd: 20,
          observedRequests: 30,
          estimateUsd: 200,
          usdPerPct: 2,
          remainingUsd: 180,
          confidence: 'high'
        }
      ]
    };

    const history365d = {
      ...history30d,
      rangeDays: 365,
      cycles: [
        ...history30d.cycles,
        {
          ...history30d.cycles[1],
          cycleKey: 'k-hist-old',
          lastAt: now - 200 * 24 * 3600_000,
          resetTimeMs: now - 200 * 24 * 3600_000 + 5 * 3600_000
        }
      ]
    };

    let actDetailCalls = 0;
    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.12.1',
            settings: loadSettings({ dataDir }),
            hostPrivacy: { hideAccountEmail: false, detected: false, source: '' },
            quota: { available: true, accountEmail: 'user@example.com', fiveHour: history30d.cycles[0], weekly: null },
            quotaHistory: history30d,
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.12.1' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'panel.getQuotaHistory') {
          return params?.rangeDays === 365 ? history365d : history30d;
        }
        if (method === 'panel.getQuotaCycleDetail') {
          if (params?.cycleKey === 'k-act-5h') {
            actDetailCalls += 1;
            const checkpoints = actDetailCalls === 1
              ? [
                { atMs: now - 30 * 60_000, fraction: 1.0, observedCost: 0, observedRequests: 0, observedTokens: 0 },
                { atMs: now - 60_000, fraction: 0.985, observedCost: 6, observedRequests: 20, observedTokens: 12_000_000 }
              ]
              : [
                { atMs: now - 30 * 60_000, fraction: 1.0, observedCost: 0, observedRequests: 0, observedTokens: 0 },
                { atMs: now - 10 * 60_000, fraction: 0.985, observedCost: 6, observedRequests: 20, observedTokens: 12_000_000 },
                { atMs: now, fraction: 0.96, observedCost: 22, observedRequests: 60, observedTokens: 45_000_000 }
              ];
            return {
              available: true,
              cycleKey: 'k-act-5h',
              cycle: { ...history30d.cycles[0], checkpointCount: checkpoints.length },
              checkpoints
            };
          }
          return {
            available: true,
            cycleKey: params?.cycleKey,
            cycle: history30d.cycles[1],
            checkpoints: [
              { atMs: now - 24 * 3600_000, fraction: 1.0, observedCost: 0, observedRequests: 0, observedTokens: 0 },
              { atMs: now - 22 * 3600_000, fraction: 0.9, observedCost: 55, observedRequests: 75, observedTokens: 120_000_000 },
              { atMs: now - 20 * 3600_000, fraction: 0.8, observedCost: 110, observedRequests: 150, observedTokens: 250_000_000 }
            ]
          };
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      const cockpit = sr.getElementById('quota-cockpit-grid');
      const healthKpis = sr.getElementById('quota-health-kpis');
      const trendChart = sr.getElementById('quota-trend-chart');
      const tbody = sr.getElementById('quota-history-tbody');
      const hideIdleEl = sr.getElementById('quota-history-hide-idle');

      // 1) 默认选中 Gemini 池 + 隐藏 0% 空转 -> 展示 3 条非空转 Gemini 周期；趋势图默认选中周限额且排在首位
      assert.equal(tbody.children.length, 3, '默认应仅显示 3 条非空转 Gemini 周期');
      assert.match(cockpit.textContent, /按历史基线估算/, '浅样本（<3%）当前周期应明确提示按历史基线估算剩余价值');
      assert.ok(cockpit.querySelector('.qh-cockpit-diag.is-info'), '浅样本（<3%）即使初估偏低也不得误弹 is-danger 告警');
      assert.equal(cockpit.querySelector('.qh-cockpit-diag.is-danger'), null);

      const trendBtns = sr.getElementById('quota-trend-window-toggle').querySelectorAll('button.qh-pill-btn');
      assert.equal(trendBtns.length, 2);
      assert.match(trendBtns[0].textContent, /周限额趋势/, '周限额趋势按钮须排在首位');
      assert.equal(trendBtns[0].getAttribute('aria-pressed'), 'true', '趋势图默认须选中周限额');
      assert.equal(trendBtns[1].getAttribute('aria-pressed'), 'false');

      // 切换至 5h 趋势查看本夹具中的 5h 历史基线与趋势图
      trendBtns[1].dispatch('click');
      assert.match(healthKpis.textContent, /基本稳定/);
      assert.ok(trendChart.querySelectorAll('svg').length === 1, '应渲染原生 SVG 跨周期价值趋势图');
      const baseLbl = trendChart.querySelector('text.qh-svg-baseline-label');
      assert.ok(baseLbl, '趋势图应渲染加权基线图例文本');
      assert.ok(Number(baseLbl.getAttribute('y')) <= 20, '加权基线图例必须置于绘图区上方留白栏（y <= 20），避免遮挡折线与圆点');

      // 2) 取消勾选隐藏空转 -> 显示 4 条 Gemini 周期
      hideIdleEl.checked = false;
      hideIdleEl.dispatch('change');
      assert.equal(tbody.children.length, 4);

      // 3) 点击 3P 池切换 -> 仅显示 1 条 3P 周期
      const pool3pBtn = sr.getElementById('quota-history-pool-group').querySelectorAll('button[data-pool]').find((b) => b.getAttribute('data-pool') === '3p');
      pool3pBtn.dispatch('click');
      assert.equal(tbody.children.length, 1);

      // 切回 Gemini 池并重新勾选隐藏空转
      const poolGeminiBtn = sr.getElementById('quota-history-pool-group').querySelectorAll('button[data-pool]').find((b) => b.getAttribute('data-pool') === 'gemini');
      poolGeminiBtn.dispatch('click');
      hideIdleEl.checked = true;
      hideIdleEl.dispatch('change');
      assert.equal(tbody.children.length, 3);

      // 4) 点击「轨迹」按需调用 panel.getQuotaCycleDetail 并插入详情行（含双曲线 SVG）
      const expandBtn = tbody.querySelectorAll('button.qh-expand-btn')[1];
      expandBtn.dispatch('click');
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'panel.getQuotaCycleDetail'));
      await waitFor(() => tbody.querySelectorAll('tr.qh-detail-row').length === 1 && tbody.querySelectorAll('svg.qh-detail-svg').length === 1);
      assert.equal(tbody.children.length, 4, '展开 1 行后应为 3 数据行 + 1 轨迹详情行');

      // 5) 切换时间范围到「1 年」调用 panel.getQuotaHistory({ rangeDays: 365 }) 并等待 1 年数据落表
      const range1yBtn = sr.getElementById('quota-history-range-group').querySelectorAll('button[data-range]').find((b) => b.getAttribute('data-range') === '365');
      range1yBtn.dispatch('click');
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'panel.getQuotaHistory' && c.params?.rangeDays === 365));
      await waitFor(() => sr.getElementById('quota-history-heading').textContent.includes('近 1 年') && tbody.querySelectorAll('tr.qh-row').length === 4);

      // 6) 展开活跃周期（k-act-5h）后，依次收到后台 30 天 quota-updated 广播与手动 panel.refresh()，
      //    视图均须维持 365 天不回退，且活跃展开行自动重新拉取新轨迹点并保留 2 行双曲线 SVG
      const actExpandBtn = tbody.querySelectorAll('button.qh-expand-btn')[0];
      actExpandBtn.dispatch('click');
      await waitFor(() => session.rpcCalls.some((c) => c.method === 'panel.getQuotaCycleDetail' && c.params?.cycleKey === 'k-act-5h'));
      await waitFor(() => tbody.querySelectorAll('tr.qh-detail-row').length === 2 && tbody.querySelectorAll('svg.qh-detail-svg').length === 2);
      assert.equal(tbody.children[0].getAttribute('data-cycle-row'), 'row-0');
      assert.equal(tbody.children[1].classList.contains('qh-detail-row'), true, '活跃行紧邻下方应为对应轨迹详情行');
      assert.equal(tbody.children[1].querySelectorAll('svg.qh-detail-svg').length, 1);
      assert.ok(tbody.children[1].textContent.includes('98.50%'));
      assert.equal(tbody.children[1].textContent.includes('96.00%'), false);

      const prev365Calls = session.rpcCalls.filter((c) => c.method === 'panel.getQuotaHistory' && c.params?.rangeDays === 365).length;
      const prevActDetailCalls = session.rpcCalls.filter((c) => c.method === 'panel.getQuotaCycleDetail' && c.params?.cycleKey === 'k-act-5h').length;
      session.panel.updateQuota({
        available: true,
        accountEmail: 'user@example.com',
        fiveHour: history30d.cycles[0],
        weekly: null,
        history: history30d
      });
      await waitFor(() => session.rpcCalls.filter((c) => c.method === 'panel.getQuotaHistory' && c.params?.rangeDays === 365).length > prev365Calls);
      await waitFor(() => session.rpcCalls.filter((c) => c.method === 'panel.getQuotaCycleDetail' && c.params?.cycleKey === 'k-act-5h').length > prevActDetailCalls);
      await waitFor(() => tbody.children[1]?.textContent?.includes('96.00%'));
      assert.ok(sr.getElementById('quota-history-heading').textContent.includes('近 1 年'), '后台 30 天广播不得打断 1 年视图');
      assert.equal(tbody.querySelectorAll('tr.qh-detail-row').length, 2, '实时广播后两条已展开详情行均须保留');
      assert.equal(tbody.querySelectorAll('svg.qh-detail-svg').length, 2, '实时广播后两条已展开周期的轨迹 SVG 均不得消失');
      assert.equal(tbody.children[1].querySelectorAll('svg.qh-detail-svg').length, 1);
      assert.ok(tbody.children[1].textContent.includes('$22.00'), '活跃展开行必须刷新出最新采样点消费明细');

      // 7) 点击顶栏刷新（panel.getState 返回 30 天切片）同样维持 1 年跨度不静默覆盖
      const beforeRefresh365 = session.rpcCalls.filter((c) => c.method === 'panel.getQuotaHistory' && c.params?.rangeDays === 365).length;
      await session.panel.refresh();
      await waitFor(() => session.rpcCalls.filter((c) => c.method === 'panel.getQuotaHistory' && c.params?.rangeDays === 365).length > beforeRefresh365);
      assert.ok(sr.getElementById('quota-history-heading').textContent.includes('近 1 年'), 'refresh 后仍须保持 1 年视图');
      assert.equal(tbody.querySelectorAll('tr.qh-row').length, 4, 'refresh 后 1 年视图数据行数不得被 30 天切片静默覆盖');
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('额度周期与校准视图 Major-2 回归: 重拉失败保底多账号脱敏映射 + 明细乱序响应防护 + 活跃转归档刷新', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-qh-m2-'));
  try {
    const now = Date.parse('2026-12-06T12:00:00Z');
    const acctA = 'alice.m2@example.com';
    const acctB = 'bob.m2@example.com';

    const makeActCycle = (overrides = {}) => ({
      cycleKey: 'k-m2-act',
      id: `${acctA}::gemini-5h`,
      accountEmail: acctA,
      poolKey: 'gemini',
      bucketId: 'gemini-5h',
      window: '5h',
      active: true,
      fresh: true,
      fraction: 0.95,
      remainingPct: 95,
      usedPct: 5,
      cycleStartMs: now - 3600_000,
      resetTimeMs: now + 4 * 3600_000,
      lastAt: now - 60_000,
      checkpointCount: 2,
      observedCostUsd: 27.5,
      observedRequests: 30,
      observedTokens: 50_000_000,
      estimateUsd: 550,
      usdPerPct: 5.5,
      remainingUsd: 522.5,
      confidence: 'medium',
      ...overrides
    });

    const histCycleB = {
      cycleKey: 'k-m2-b',
      id: `${acctB}::gemini-5h`,
      accountEmail: acctB,
      poolKey: 'gemini',
      bucketId: 'gemini-5h',
      window: '5h',
      active: false,
      fresh: false,
      fraction: 0.8,
      remainingPct: 80,
      usedPct: 20,
      cycleStartMs: now - 120 * 24 * 3600_000,
      resetTimeMs: now - 120 * 24 * 3600_000 + 5 * 3600_000,
      lastAt: now - 120 * 24 * 3600_000 + 2 * 3600_000,
      checkpointCount: 4,
      observedCostUsd: 110,
      observedRequests: 90,
      observedTokens: 200_000_000,
      estimateUsd: 550,
      usdPerPct: 5.5,
      remainingUsd: 440,
      confidence: 'high'
    };

    const history30dOnlyA = {
      available: true,
      engine: 'sqlite',
      rangeDays: 30,
      hotRetentionDays: 400,
      accounts: [acctA],
      storageStats: { engine: 'sqlite', hotRetentionDays: 400, hotRows: 1, archiveYears: [], queriedArchiveYears: [] },
      cycles: [makeActCycle()]
    };

    let current365Act = makeActCycle();
    let fail365 = false;
    let detailCallIdx = 0;
    let resolveSlowReq1 = null;

    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.12.1',
            settings: loadSettings({ dataDir }),
            hostPrivacy: { hideAccountEmail: true, detected: true, source: 'config.json' },
            quota: { available: true, accountEmail: acctA, fiveHour: current365Act, weekly: null },
            quotaHistory: history30dOnlyA,
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.12.1' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'panel.getQuotaHistory') {
          if (params?.rangeDays === 365) {
            if (fail365) throw new Error('rpc timeout');
            return {
              available: true,
              engine: 'sqlite',
              rangeDays: 365,
              hotRetentionDays: 400,
              accounts: [acctA, acctB],
              storageStats: { engine: 'sqlite', hotRetentionDays: 400, hotRows: 2, archiveYears: [], queriedArchiveYears: [] },
              cycles: [current365Act, histCycleB]
            };
          }
          return history30dOnlyA;
        }
        if (method === 'panel.getQuotaCycleDetail') {
          detailCallIdx += 1;
          const callNo = detailCallIdx;
          if (callNo === 1) {
            // 故意挂起第 1 次慢响应（旧 2 点 98.50%）
            return await new Promise((resolve) => {
              resolveSlowReq1 = () => resolve({
                available: true,
                cycleKey: 'k-m2-act',
                cycle: makeActCycle({ checkpointCount: 2 }),
                checkpoints: [
                  { atMs: now - 3600_000, fraction: 1.0, observedCost: 0, observedRequests: 0, observedTokens: 0 },
                  { atMs: now - 30 * 60_000, fraction: 0.985, observedCost: 8.25, observedRequests: 10, observedTokens: 15_000_000 }
                ]
              });
            });
          }
          if (callNo === 2) {
            // 第 2 次新响应立刻返回 3 点（终值 95.00% / $27.50）
            return {
              available: true,
              cycleKey: 'k-m2-act',
              cycle: makeActCycle({ checkpointCount: 3 }),
              checkpoints: [
                { atMs: now - 3600_000, fraction: 1.0, observedCost: 0, observedRequests: 0, observedTokens: 0 },
                { atMs: now - 20 * 60_000, fraction: 0.97, observedCost: 16.5, observedRequests: 20, observedTokens: 30_000_000 },
                { atMs: now - 60_000, fraction: 0.95, observedCost: 27.5, observedRequests: 30, observedTokens: 50_000_000 }
              ]
            };
          }
          // 第 3 次：周期归档后的完整 4 点（终值 88.00% / $66.00）
          return {
            available: true,
            cycleKey: 'k-m2-act',
            cycle: makeActCycle({ active: false, fresh: false, fraction: 0.88, remainingPct: 88, usedPct: 12, checkpointCount: 4, lastAt: now + 60_000 }),
            checkpoints: [
              { atMs: now - 3600_000, fraction: 1.0, observedCost: 0, observedRequests: 0, observedTokens: 0 },
              { atMs: now - 20 * 60_000, fraction: 0.97, observedCost: 16.5, observedRequests: 20, observedTokens: 30_000_000 },
              { atMs: now - 60_000, fraction: 0.95, observedCost: 27.5, observedRequests: 30, observedTokens: 50_000_000 },
              { atMs: now + 60_000, fraction: 0.88, observedCost: 66, observedRequests: 75, observedTokens: 120_000_000 }
            ]
          };
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      const quotaBadges = sr.getElementById('quota-badges');
      const acctSelect = sr.getElementById('quota-history-account');
      const tbody = sr.getElementById('quota-history-tbody');
      const range1yBtn = sr.getElementById('quota-history-range-group').querySelectorAll('button[data-range]').find((b) => b.getAttribute('data-range') === '365');

      // (a) 切到 365 天加载 2 个脱敏账号 -> 令 365 天重拉失败后收到仅 1 账号的 30 天广播
      range1yBtn.dispatch('click');
      await waitFor(() => acctSelect.options.length === 3 && tbody.querySelectorAll('tr.qh-row').length === 2);

      fail365 = true;
      const beforeFailCalls = session.rpcCalls.filter((c) => c.method === 'panel.getQuotaHistory' && c.params?.rangeDays === 365).length;
      session.panel.updateQuota({
        available: true,
        accountEmail: acctA,
        fiveHour: current365Act,
        weekly: null,
        history: history30dOnlyA
      });
      await waitFor(() => session.rpcCalls.filter((c) => c.method === 'panel.getQuotaHistory' && c.params?.rangeDays === 365).length > beforeFailCalls);
      await new Promise((r) => setTimeout(r, 30));

      assert.ok(sr.getElementById('quota-history-heading').textContent.includes('近 1 年'));
      assert.equal(acctSelect.options.length, 3, '365 天重拉失败后，不得因 30 天广播覆盖而丢失第二账号脱敏选项');
      assert.equal(tbody.querySelectorAll('tr.qh-row').length, 2, '365 天重拉失败后，视图必须保留原有双账号行');
      assert.equal(acctSelect.textContent.includes(acctA) || acctSelect.textContent.includes(acctB), false, '隐私态下不得泄露明文邮箱');
      assert.ok(
        tbody.textContent.includes('账号 1') && tbody.textContent.includes('账号 2'),
        '365 天重拉失败后，历史表格脱敏别名必须保持 账号 1 / 账号 2，不得因 currentQuotaHistory 被 30 天广播覆写而退化为 已隐藏'
      );
      assert.ok(
        quotaBadges.textContent.includes('账号 1'),
        '365 天重拉失败后，顶栏账号徽章必须保持多账号脱敏编号 账号 1'
      );

      // (b) 明细乱序响应防护：先展开触发慢 req1，再由新广播触发快 req2（3 点 95.00%），最后释放慢 req1（2 点 98.50%）
      fail365 = false;
      tbody.querySelectorAll('button.qh-expand-btn')[0].dispatch('click');
      await waitFor(() => typeof resolveSlowReq1 === 'function');

      current365Act = makeActCycle({ checkpointCount: 3 });
      session.panel.updateQuota({
        available: true,
        accountEmail: acctA,
        fiveHour: current365Act,
        weekly: null,
        history: history30dOnlyA
      });
      await waitFor(() => tbody.children[1]?.textContent?.includes('95.00%'));

      // 此时迟到的旧 req1 才返回，绝不得回写覆盖较新的 3 点结果
      resolveSlowReq1();
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(tbody.children[1].textContent.includes('95.00%'), '较新的 3 点轨迹不得被迟到旧响应覆盖');
      assert.equal(tbody.children[1].textContent.includes('98.50%'), false, '迟到旧响应的 98.50% 不得回写进 DOM');

      // (c) 已展开活跃周期切换为 active=false 且 checkpointCount 增加 -> 必须自动刷新拉取归档终态轨迹
      const beforeArchiveDetailCalls = detailCallIdx;
      current365Act = makeActCycle({
        active: false,
        fresh: false,
        fraction: 0.88,
        remainingPct: 88,
        usedPct: 12,
        checkpointCount: 4,
        lastAt: now + 60_000
      });
      session.panel.updateQuota({
        available: true,
        accountEmail: acctA,
        fiveHour: current365Act,
        weekly: null,
        history: history30dOnlyA
      });
      await waitFor(() => detailCallIdx > beforeArchiveDetailCalls);
      await waitFor(() => tbody.children[1]?.textContent?.includes('88.00%'));
      assert.ok(tbody.children[1].textContent.includes('$66.00'), '活跃周期转归档后已展开详情行必须刷新出终态采样点');
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('额度周期与校准视图: 默认周限额趋势 + 活跃小时消耗速度 + 个人近 14 天作息折算与零明文隐私', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-qh-burn-'));
  try {
    const now = Date.now();
    const secretEmail = 'private.dev@example.com';
    const settings = loadSettings({ dataDir });
    settings.modules.insights.accountEmailPrivacy = 'mask';

    const makeHistory = ({ withRhythm = true, weeklyTight = false, fiveHTight = false } = {}) => ({
      available: true,
      engine: 'sqlite',
      rangeDays: 30,
      hotRetentionDays: 400,
      accounts: [secretEmail],
      usageRhythm: withRhythm
        ? {
          [`${secretEmail}::gemini`]: {
            available: true,
            dailyActiveHours: 9.6,
            activeDays: 14,
            observedDays: 14,
            windowDays: 14,
            updatedAt: now
          }
        }
        : {},
      cycles: [
        {
          cycleKey: 'k-5h-act',
          id: `${secretEmail}::gemini-5h`,
          accountEmail: secretEmail,
          poolKey: 'gemini',
          bucketId: 'gemini-5h',
          window: '5h',
          active: true,
          fresh: true,
          fraction: 0.96,
          remainingPct: 96,
          usedPct: 4,
          cycleStartMs: now - 2 * 3600_000,
          resetTimeMs: now + 3 * 3600_000,
          lastAt: now - 60_000,
          checkpointCount: 8,
          observedCostUsd: 8,
          observedRequests: 90,
          observedTokens: 15_000_000,
          estimateUsd: 520,
          usdPerPct: 5.2,
          remainingUsd: 499,
          confidence: 'medium',
          activeMs: Math.round(0.8 * 3600_000),
          burnBasis: 'active',
          burnPctPerHour: fiveHTight ? 48 : 3.2,
          burnUsdPerHour: fiveHTight ? 96 : 10,
          estimatedHoursToDeplete: fiveHTight ? 2.0 : 30.0
        },
        {
          cycleKey: 'k-wk-act',
          id: `${secretEmail}::gemini-weekly`,
          accountEmail: secretEmail,
          poolKey: 'gemini',
          bucketId: 'gemini-weekly',
          window: 'weekly',
          active: true,
          fresh: true,
          fraction: 0.92,
          remainingPct: 92,
          usedPct: 8,
          cycleStartMs: now - 24 * 3600_000,
          resetTimeMs: now + 6 * 24 * 3600_000,
          lastAt: now - 60_000,
          checkpointCount: 40,
          observedCostUsd: 168,
          observedRequests: 2100,
          observedTokens: 500_000_000,
          estimateUsd: 2100,
          usdPerPct: 21,
          remainingUsd: 1932,
          confidence: 'medium',
          activeMs: Math.round(9.4 * 3600_000),
          burnBasis: 'active',
          burnPctPerHour: weeklyTight ? 2.5 : 0.85,
          burnUsdPerHour: weeklyTight ? 52.5 : 17.87,
          estimatedHoursToDeplete: weeklyTight ? 36.8 : 108.2
        },
        {
          cycleKey: 'k-wk-prev',
          id: `${secretEmail}::gemini-weekly`,
          accountEmail: secretEmail,
          poolKey: 'gemini',
          bucketId: 'gemini-weekly',
          window: 'weekly',
          active: false,
          fresh: false,
          fraction: 0.55,
          remainingPct: 55,
          usedPct: 45,
          cycleStartMs: now - 8 * 24 * 3600_000,
          resetTimeMs: now - 24 * 3600_000,
          lastAt: now - 24 * 3600_000,
          checkpointCount: 100,
          observedCostUsd: 945,
          observedRequests: 12000,
          observedTokens: 3_000_000_000,
          estimateUsd: 2100,
          usdPerPct: 21,
          remainingUsd: 1155,
          confidence: 'high'
        }
      ]
    });

    const histNormal = makeHistory({ withRhythm: true });
    const session = await mountPanelInMockSandbox({
      initialSettings: settings,
      callHostImpl: async (method) => {
        if (method === 'panel.getState') {
          return {
            version: '0.13.2',
            settings,
            hostPrivacy: { hideAccountEmail: true, detected: true, source: 'test' },
            quota: { available: true, accountEmail: secretEmail, fiveHour: histNormal.cycles[0], weekly: histNormal.cycles[1] },
            quotaHistory: histNormal,
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.13.2' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      const cockpit = sr.getElementById('quota-cockpit-grid');
      const trendChart = sr.getElementById('quota-trend-chart');
      const healthKpis = sr.getElementById('quota-health-kpis');

      // 1) 默认即渲染周限额趋势图与基线，无需手动切换
      assert.match(healthKpis.textContent, /基本稳定/, '存在周限额历史校准样本时，首屏默认周趋势应直接计算健康度');
      assert.equal(trendChart.querySelectorAll('svg').length, 1);

      // 2) 5h 窗超 24h 活跃余量收敛为 ">24h · 本窗充裕"，不出现荒谬天数；周限额显示活跃速度与近 14 天作息折算
      const card5h = cockpit.children[0];
      const cardWeekly = cockpit.children[1];
      assert.match(card5h.textContent, /3\.2% · \$10\.0 \/ 活跃h/);
      assert.match(card5h.textContent, /持续使用 >24h · 本窗充裕/);
      assert.equal(card5h.textContent.includes('1.3d'), false, '5h 窗口不得将活跃小时换算为天数展示');
      assert.match(cardWeekly.textContent, /0\.8% · \$17\.9 \/ 活跃h|0\.9% · \$17\.9 \/ 活跃h/);
      assert.match(cardWeekly.textContent, /可撑约 108 活跃h · 按近14天\(9\.6h\/天\)约 11\.3d · 充裕/);
      assert.equal(cockpit.querySelectorAll('.qh-metric-sub.is-warn').length, 0);

      // 隐私门禁：整张驾驶舱（含悬停 title 与所有属性）不得泄漏明文邮箱
      const walkTextAndAttrs = (node) => {
        if (!node) return '';
        let buf = String(node.textContent || '') + ' ' + String(node.title || '');
        if (node.attributes && typeof node.attributes === 'object') {
          for (const [k, v] of Object.entries(node.attributes)) {
            buf += ` ${k}=${String(v)}`;
          }
        }
        if (Array.isArray(node.children)) {
          for (const ch of node.children) buf += ' ' + walkTextAndAttrs(ch);
        }
        return buf;
      };
      assert.equal(walkTextAndAttrs(cockpit).includes(secretEmail), false, '脱敏模式下驾驶舱不得泄漏明文邮箱');

      // 3) 缺历史作息样本（<3 天）时：周限额不编造天数，改为展示客观剩余日均可用百分比
      const histNoRhythm = makeHistory({ withRhythm: false });
      session.panel.updateQuota({
        available: true,
        accountEmail: secretEmail,
        fiveHour: histNoRhythm.cycles[0],
        weekly: histNoRhythm.cycles[1],
        history: histNoRhythm
      });
      assert.match(cockpit.textContent, /可撑约 108 活跃h · 剩日均可用 15\.3%\/天/);

      // 4) 紧张场景：5h 持续使用 2.0h < 剩 3h 与周限额按 9.6h/天 约 3.8d < 剩 6d 均须标黄预警「早于重置」
      const histTight = makeHistory({ withRhythm: true, weeklyTight: true, fiveHTight: true });
      session.panel.updateQuota({
        available: true,
        accountEmail: secretEmail,
        fiveHour: histTight.cycles[0],
        weekly: histTight.cycles[1],
        history: histTight
      });
      assert.match(cockpit.textContent, /持续使用约 2\.0h 耗尽（早于重置）/);
      assert.match(cockpit.textContent, /可撑约 37 活跃h · 按近14天\(9\.6h\/天\)约 3\.8d 耗尽（早于重置）/);
      assert.equal(cockpit.querySelectorAll('.qh-metric-sub.is-warn').length, 2);
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('面板设置：数字显示格式在国际三位制（en）与中文万进制（zh）间持久化并即时热切换', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-panel-numfmt-'));
  const now = 1_796_600_000_000;
  try {
    const quotaFixture = {
      available: true,
      accountEmail: 'dev@example.com',
      fiveHour: { remainingPct: 80, resetTimeMs: now + 3600_000 * 3, fresh: true, ageMinutes: 1 },
      weekly: { remainingPct: 75, resetTimeMs: now + 3600_000 * 120, fresh: true, ageMinutes: 1 }
    };
    const historyPayload = {
      available: true,
      rangeDays: 30,
      accounts: ['dev@example.com'],
      cycles: [
        {
          id: 'c-numfmt-1',
          window: 'weekly',
          accountEmail: 'dev@example.com',
          active: true,
          fresh: true,
          remainingPct: 75,
          usedPct: 25,
          cycleStartMs: now - 3600_000 * 6,
          resetTimeMs: now + 3600_000 * 120,
          lastAt: now,
          checkpointCount: 3,
          observedCostUsd: 12.5,
          observedTokens: 15_600_000,
          observedRequests: 42,
          activeHours: 3.5,
          usdPerPct: 0.5,
          estimateUsd: 50,
          remainingUsd: 37.5
        }
      ]
    };
    const overviewPayload = {
      schemaVersion: 1,
      updatedAt: now,
      range: 'cycle',
      selectedDate: '',
      selectedWorkspace: '',
      query: '',
      sort: 'recent',
      page: 1,
      pageSize: 12,
      totalSessions: 1,
      kpi: {
        sessionsCount: 12_345,
        totalTokens: 1_250_000,
        totalInputTokens: 1_100_000,
        uncachedInputTokens: 200_000,
        cacheReadTokens: 900_000,
        outputTokens: 150_000,
        thinkingTokens: 100_000,
        answerTokens: 50_000,
        cacheHitRatePct: 81.8,
        estimatedCostUsd: 4.5,
        cacheDropCount: 0,
        unexpectedDropCount: 0,
        unexpectedWasteUsd: 0,
        guardSavedUsd: 0,
        activeDurationMs: 600_000
      },
      dailySeries: [],
      heatmapDays: [],
      topSkills: [],
      topTools: [],
      topCommands: [],
      models: [],
      composition: [],
      workspaces: [],
      sessions: []
    };

    const session = await mountPanelInMockSandbox({
      initialSettings: loadSettings({ dataDir }),
      callHostImpl: async (method, params) => {
        if (method === 'panel.getState') {
          return {
            version: '0.14.1',
            settings: loadSettings({ dataDir }),
            quota: quotaFixture,
            quotaHistory: historyPayload,
            events: [],
            routingStats: { lightweightRoutes: 0, byFamily: { hydrogen: 0, flash: 0 }, estimatedSavedUsd: 0 },
            cacheStats: null,
            updateState: { status: 'current', currentVersion: '0.14.1' },
            catalog: {
              models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
              effortLabels: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' },
              researchSubagentModels: [{ id: 'flash', label: 'flash' }]
            }
          };
        }
        if (method === 'panel.saveSettings') {
          const next = saveSettings(params?.patch || {}, { dataDir });
          return {
            savedAt: Date.now(),
            settings: next,
            quota: quotaFixture,
            updateState: { status: 'current', currentVersion: '0.14.1' }
          };
        }
        if (method === 'insights.overview') {
          return overviewPayload;
        }
        if (method === 'panel.getQuotaHistory') {
          return historyPayload;
        }
        return {};
      }
    });

    try {
      const sr = session.shadowRoot;
      const numFmtSel = sr.getElementById('insights-number-format');
      const overviewMount = sr.getElementById('insights-overview-mount');
      const historyBody = sr.getElementById('quota-history-tbody');
      const filterEvent = sr.getElementById('filter-event');

      // 1. 审计事件筛选器不再包含已废弃的 SessionStart
      assert.equal(filterEvent.options.some((o) => o.value === 'SessionStart'), false);

      // 2. 切入洞察页并验证默认为国际三位制（en）
      session.panel.selectTab('insights');
      assert.equal(numFmtSel.value, 'en');
      await waitFor(() => overviewMount.textContent.includes('1.25M'));
      assert.ok(overviewMount.textContent.includes('1.25M'), `默认总览应展示 1.25M，实际：${overviewMount.textContent}`);
      assert.ok(historyBody.textContent.includes('15.6M tok'), `默认额度历史应展示 15.6M tok，实际：${historyBody.textContent}`);

      // 3. 切换为中文万进制（zh）-> 持久化并无刷新热切换全部数字显示
      numFmtSel.value = 'zh';
      numFmtSel.dispatch('change');
      await waitFor(() => loadSettings({ dataDir }).modules.insights.numberFormat === 'zh');
      await waitFor(() => overviewMount.textContent.includes('125万'));
      assert.ok(overviewMount.textContent.includes('125万'), `中文万进制下总览应展示 125万，实际：${overviewMount.textContent}`);
      assert.ok(historyBody.textContent.includes('1560.0万 tok'), `中文万进制下额度历史应展示 1560.0万 tok，实际：${historyBody.textContent}`);

      // 4. 切回国际三位制（en）-> 立即还原
      numFmtSel.value = 'en';
      numFmtSel.dispatch('change');
      await waitFor(() => loadSettings({ dataDir }).modules.insights.numberFormat === 'en');
      await waitFor(() => overviewMount.textContent.includes('1.25M'));
      assert.ok(historyBody.textContent.includes('15.6M tok'));
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
