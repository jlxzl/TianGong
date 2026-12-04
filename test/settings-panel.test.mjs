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
  const checkedFiles = ['src/ui/index.html', 'src/ui/app.ts', 'src/ui/styles.css'];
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
  assert.equal(shortcutNode[1]?.placeholder, 'Ctrl+Shift+K');

  const shortcutHint = findAstNodeById(panelTemplateAst, 'insights-modal-shortcut-hint');
  assert.ok(shortcutHint, '模板缺少 #insights-modal-shortcut-hint 提示文案');
  assert.match(collectAstText(shortcutHint), /修饰键\+字母\/数字.*Ctrl\+Shift\+K/);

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
      assert.equal(sr.getElementById('insights-modal-shortcut').value, 'Ctrl+Shift+K');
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
      assert.equal(sr.getElementById('insights-modal-shortcut').value, 'Ctrl+Shift+K');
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
            for (const attr of ['title', 'value']) {
              const v = n.getAttribute(attr);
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
      assert.equal(historyBody.children.length, 1);

      // 2) 手动切到 show -> 恢复显示真实邮箱，且同步保存设置与豁免开关
      privacySel.value = 'show';
      exemptAutoEl.checked = false;
      privacySel.dispatch('change');
      await waitFor(() => session.rpcCalls.filter((c) => c.method === 'panel.saveSettings').length >= 1);
      const saved = loadSettings({ dataDir });
      assert.equal(saved.modules.insights.accountEmailPrivacy, 'show');
      assert.equal(saved.modules.quotaGuard.cacheProtection.exemptAutomationColdStart, false);
      assert.ok(quotaBadges.textContent.includes(secretEmailA));

      // 3) 切到 mask -> 即便宿主未隐藏也强制脱敏
      session.panel.setHostHideEmail(false);
      privacySel.value = 'mask';
      privacySel.dispatch('change');
      await waitFor(() => loadSettings({ dataDir }).modules.insights.accountEmailPrivacy === 'mask');
      assert.equal(dumpVisibleAndAttrs(quotaBadges).includes(secretEmailA), false);
      assert.equal(dumpVisibleAndAttrs(historyBody).includes(secretEmailB), false);
    } finally {
      session.panel.unmount();
    }
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
