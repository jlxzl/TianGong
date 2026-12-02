import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as esbuild from 'esbuild';

const ROOT_PATH = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

function decodeJsUnicodeEscapes(text) {
  return String(text || '')
    .replace(/\\u\{([0-9a-fA-F]+)\}/g, (match, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    })
    .replace(/\\u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fC-F]{2})/g, (_m, hi, lo) => {
      const code = ((Number.parseInt(hi, 16) - 0xd800) << 10) + (Number.parseInt(lo, 16) - 0xdc00) + 0x10000;
      return String.fromCodePoint(code);
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCodePoint(Number.parseInt(hex, 16)));
}

function assertCleanClientText(label, text) {
  const forbiddenDomApis = new RegExp(
    ['inner', 'outer', 'insertAdjacent'].map((p) => `${p}HTML`).join('|')
  );
  const forbiddenPlugin = ['agy', 'powertools'].join('-');
  const forbiddenMain = ['', 'main.js'].join('/');
  assert.equal(forbiddenDomApis.test(text), false, `${label} 禁止出现受限 DOM 注入 API`);
  assert.equal(text.includes(forbiddenPlugin), false, `${label} 禁止出现受限外部插件标识`);
  assert.equal(text.includes(forbiddenMain), false, `${label} 禁止出现受限脚本路径`);
  assert.equal(/\p{Extended_Pictographic}/u.test(text), false, `${label} 禁止包含 emoji 字符`);
  assert.equal(/\p{Extended_Pictographic}/u.test(decodeJsUnicodeEscapes(text)), false, `${label} 禁止包含转义 emoji 字符`);
}

let cachedFleetModulePromise = null;
async function loadCompiledFleetModule() {
  if (!cachedFleetModulePromise) {
    cachedFleetModulePromise = (async () => {
      const built = await esbuild.build({
        entryPoints: [join(ROOT_PATH, 'src/ui/session-fleet-view.ts')],
        bundle: true,
        platform: 'browser',
        format: 'esm',
        target: 'es2022',
        write: false
      });
      const code = built.outputFiles[0].text;
      assertCleanClientText('compiled session-fleet-view.ts', code);
      const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
      return import(url);
    })();
  }
  return cachedFleetModulePromise;
}

function createMockDom() {
  let doc = null;

  class MockElement {
    constructor(tagName, isSvg = false) {
      this.tagName = String(tagName || '').toUpperCase();
      this.nodeType = this.tagName === '#TEXT' ? 3 : 1;
      this.isSvg = isSvg;
      this.attributes = new Map();
      this.children = [];
      this.parentNode = null;
      this.listeners = new Map();
      this.style = {};
      this.value = '';
      this.disabled = false;
      this.hidden = false;
      this.type = '';
      this.placeholder = '';
      this.title = '';
      this._textContent = '';
      this.ownerDocument = null;
      this.classList = {
        add: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) if (n) set.add(n);
          this.attributes.set('class', [...set].join(' '));
        },
        remove: (...names) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) set.delete(n);
          this.attributes.set('class', [...set].join(' '));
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
    get firstChild() {
      return this.children[0] || null;
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get className() {
      return this.attributes.get('class') || '';
    }
    set className(v) {
      // 真实浏览器中 SVGElement.className 为只读对象，借此门禁确保不误赋值
      if (this.isSvg) {
        throw new TypeError('SVGElement.className 不可直接赋值，请使用 setAttribute("class", ...)');
      }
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
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k === 'disabled') this.disabled = true;
      if (k === 'hidden') this.hidden = true;
      if (k === 'type') this.type = String(v);
      if (k === 'placeholder') this.placeholder = String(v);
      if (k === 'title') this.title = String(v);
    }
    getAttribute(k) {
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    hasAttribute(k) {
      return this.attributes.has(k);
    }
    removeAttribute(k) {
      this.attributes.delete(k);
      if (k === 'disabled') this.disabled = false;
      if (k === 'hidden') this.hidden = false;
    }
    appendChild(child) {
      if (child.parentNode) child.remove();
      child.parentNode = this;
      child.ownerDocument = doc;
      this.children.push(child);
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
    dispatch(type, extra = {}) {
      const event = {
        type,
        target: this,
        currentTarget: this,
        preventDefault() {},
        stopPropagation() {},
        ...extra
      };
      for (const fn of this.listeners.get(type) || []) {
        fn(event);
      }
    }
    click() {
      this.dispatch('click', { button: 0 });
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.nodeType === 1 && cur.matchesSelector(sel)) return cur;
        cur = cur.parentNode || null;
      }
      return null;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 800, height: 400, right: 800, bottom: 400 };
    }
    matchesSelector(sel) {
      if (this.nodeType !== 1) return false;
      const s = sel.trim();
      let rest = s;
      const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
      if (tagMatch && !rest.startsWith('.') && !rest.startsWith('[') && !rest.startsWith('#')) {
        if (this.tagName !== tagMatch[1].toUpperCase()) return false;
        rest = rest.slice(tagMatch[0].length);
      }
      while (rest.length > 0) {
        if (rest.startsWith('.')) {
          const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
          if (!m || !this.classList.contains(m[1])) return false;
          rest = rest.slice(m[0].length);
          continue;
        }
        if (rest.startsWith('[')) {
          const m = rest.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]/);
          if (!m) return false;
          if (m[2] === undefined) {
            if (!this.hasAttribute(m[1])) return false;
          } else if (this.getAttribute(m[1]) !== m[2]) {
            return false;
          }
          rest = rest.slice(m[0].length);
          continue;
        }
        return false;
      }
      return true;
    }
    querySelectorAll(selector) {
      const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (c.nodeType === 1 && parts.some((p) => c.matchesSelector(p))) {
            out.push(c);
          }
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const rootContainer = new MockElement('div');
  doc = {
    createElement: (tag) => {
      const el = new MockElement(tag, false);
      el.ownerDocument = doc;
      return el;
    },
    createElementNS: (_ns, tag) => {
      const el = new MockElement(tag, true);
      el.ownerDocument = doc;
      return el;
    },
    createTextNode: (text) => {
      const el = new MockElement('#TEXT', false);
      el._textContent = String(text ?? '');
      el.ownerDocument = doc;
      return el;
    }
  };
  rootContainer.ownerDocument = doc;
  return { doc, container: rootContainer };
}

async function waitFor(predicate, timeoutMs = 3000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('等待异步断言超时');
}

function buildThreeTierFleetFixture() {
  const base = Date.UTC(2026, 11, 1, 14, 0, 0);
  return {
    schemaVersion: 1,
    found: true,
    anchorConversationId: 'conv-root',
    rootConversationId: 'conv-root',
    hasSwarmPlan: true,
    swarmPlanPath: 'brain/conv-root/.system_generated/swarm/plan.json',
    summary: {
      totalMembers: 5,
      runningCount: 1,
      idleCount: 3,
      killedCount: 1,
      totalTokens: 185400,
      totalCostUsd: 0.245,
      avgCacheHitRatePct: 81.2
    },
    members: [
      {
        conversationId: 'conv-root',
        parentConversationId: '',
        agentName: '',
        displayName: '主协调会话',
        title: '编队总控',
        kind: 'root',
        depth: 0,
        isSelf: true,
        isRoot: true,
        status: 'IDLE',
        isRunning: false,
        killed: false,
        model: 'neon',
        modelLabel: 'Neon XHigh',
        stepsCount: 12,
        turnsCount: 4,
        ctxTokens: 64000,
        contextMaxTokens: 1000000,
        contextFillPct: 6.4,
        cacheHitRatePct: 86.5,
        estimatedCostUsd: 0.11,
        unexpectedDrops: 0,
        startedAtMs: base,
        lastActiveMs: base + 120_000,
        activeDurationMs: 14500
      },
      {
        conversationId: 'conv-w1',
        parentConversationId: 'conv-root',
        agentName: 'wave3-fleet',
        displayName: 'wave3-fleet',
        title: '编队视图开发',
        kind: 'swarm_worker',
        depth: 1,
        isSelf: false,
        isRoot: false,
        status: 'RUNNING',
        isRunning: true,
        killed: false,
        model: 'hydrogen',
        modelLabel: 'Hydrogen High',
        stepsCount: 7,
        turnsCount: 2,
        ctxTokens: 48000,
        contextMaxTokens: 200000,
        contextFillPct: 24.0,
        cacheHitRatePct: 74.2,
        estimatedCostUsd: 0.08,
        unexpectedDrops: 1,
        startedAtMs: base + 15_000,
        lastActiveMs: base + 115_000,
        activeDurationMs: 42300
      },
      {
        conversationId: 'conv-mon',
        parentConversationId: 'conv-root',
        agentName: 'monitor',
        displayName: 'monitor',
        title: '看门狗巡检',
        kind: 'monitor',
        depth: 1,
        isSelf: false,
        isRoot: false,
        status: 'IDLE',
        isRunning: false,
        killed: false,
        model: 'flash',
        modelLabel: 'Flash',
        stepsCount: 3,
        turnsCount: 1,
        ctxTokens: 12000,
        contextMaxTokens: 200000,
        contextFillPct: 6.0,
        cacheHitRatePct: 90.0,
        estimatedCostUsd: 0.015,
        unexpectedDrops: 0,
        startedAtMs: base + 20_000,
        lastActiveMs: base + 50_000,
        activeDurationMs: 3200
      },
      {
        conversationId: 'conv-sub',
        parentConversationId: 'conv-root',
        agentName: 'research',
        displayName: 'research',
        title: '接口探查',
        kind: 'subagent',
        depth: 1,
        isSelf: false,
        isRoot: false,
        status: 'IDLE',
        isRunning: false,
        killed: false,
        model: 'flash',
        modelLabel: 'Flash',
        stepsCount: 4,
        turnsCount: 1,
        ctxTokens: 18000,
        contextMaxTokens: 200000,
        contextFillPct: 9.0,
        cacheHitRatePct: 80.0,
        estimatedCostUsd: 0.02,
        unexpectedDrops: 0,
        startedAtMs: base + 25_000,
        lastActiveMs: base + 70_000,
        activeDurationMs: 5600
      },
      {
        conversationId: 'conv-helper',
        parentConversationId: 'conv-w1',
        agentName: 'svg-helper',
        displayName: 'svg-helper',
        title: '拓扑连线助手',
        kind: 'swarm_worker',
        depth: 2,
        isSelf: false,
        isRoot: false,
        status: 'IDLE',
        isRunning: false,
        killed: true,
        model: 'flash',
        modelLabel: 'Flash',
        stepsCount: 5,
        turnsCount: 1,
        ctxTokens: 14000,
        contextMaxTokens: 200000,
        contextFillPct: 7.0,
        cacheHitRatePct: 78.5,
        estimatedCostUsd: 0.02,
        unexpectedDrops: 0,
        startedAtMs: base + 40_000,
        lastActiveMs: base + 95_000,
        activeDurationMs: 8900
      }
    ],
    edges: [
      { fromId: 'conv-root', toId: 'conv-w1', kind: 'spawn', label: 'swarm', count: 1 },
      { fromId: 'conv-root', toId: 'conv-mon', kind: 'spawn', label: 'monitor', count: 1 },
      { fromId: 'conv-root', toId: 'conv-sub', kind: 'spawn', label: 'subagent', count: 1 },
      { fromId: 'conv-w1', toId: 'conv-helper', kind: 'spawn', label: 'swarm', count: 1 },
      { fromId: 'conv-w1', toId: 'conv-root', kind: 'message', label: '1 条消息', count: 1 }
    ],
    tasks: [
      {
        id: 't1',
        title: '冻结契约审阅',
        status: 'done',
        owner: 'research',
        group: '后端与契约',
        dependencies: [],
        detail: '核查 insights-types.ts 与 fleet-view.mjs 字段契约。'
      },
      {
        id: 't2',
        title: '编队视图核心渲染',
        status: 'running',
        owner: 'wave3-fleet',
        group: '前端视图',
        dependencies: ['t1'],
        detail: '实现网络拓扑、泳道、任务与事件检查四区块。'
      },
      {
        id: 't3',
        title: '视觉走查与联调',
        status: 'pending',
        owner: 'wave3-fleet',
        group: '前端视图',
        dependencies: ['t2'],
        detail: '全链路验证聚焦联动、停靠预览与会话跳转。'
      }
    ],
    swimlanes: [
      { conversationId: 'conv-root', agentName: '主协调会话', startMs: base, endMs: base + 120_000, status: 'idle', label: '主协调会话 · Neon XHigh' },
      { conversationId: 'conv-w1', agentName: 'wave3-fleet', startMs: base + 15_000, endMs: base + 115_000, status: 'running', label: 'wave3-fleet · Hydrogen High' },
      { conversationId: 'conv-mon', agentName: 'monitor', startMs: base + 20_000, endMs: base + 50_000, status: 'idle', label: 'monitor · Flash' },
      { conversationId: 'conv-sub', agentName: 'research', startMs: base + 25_000, endMs: base + 70_000, status: 'idle', label: 'research · Flash' },
      { conversationId: 'conv-helper', agentName: 'svg-helper', startMs: base + 40_000, endMs: base + 95_000, status: 'killed', label: 'svg-helper · Flash' }
    ],
    messages: [
      {
        id: 'm1',
        tsMs: base + 15_000,
        fromId: 'conv-root',
        fromName: 'coordinator',
        toId: 'conv-w1',
        toName: 'wave3-fleet',
        kind: 'swarm_add',
        summary: '派生 wave3-fleet 负责编队 UI 实现',
        stepIndex: 3
      },
      {
        id: 'm2',
        tsMs: base + 25_000,
        fromId: 'conv-root',
        fromName: 'coordinator',
        toId: 'conv-sub',
        toName: 'research',
        kind: 'invoke_subagent',
        summary: '委派 research 调研协议字段',
        stepIndex: 4
      },
      {
        id: 'm3',
        tsMs: base + 40_000,
        fromId: 'conv-w1',
        fromName: 'wave3-fleet',
        toId: 'conv-helper',
        toName: 'svg-helper',
        kind: 'send_message',
        summary: '请计算三层贝塞尔连线锚点',
        stepIndex: 2
      },
      {
        id: 'm4',
        tsMs: base + 95_000,
        fromId: 'conv-w1',
        fromName: 'wave3-fleet',
        toId: 'conv-helper',
        toName: 'svg-helper',
        kind: 'status',
        summary: '退役成员 svg-helper',
        stepIndex: 5
      },
      {
        id: 'm5',
        tsMs: base + 110_000,
        fromId: 'conv-w1',
        fromName: 'wave3-fleet',
        toId: 'conv-root',
        toName: 'coordinator',
        kind: 'swarm_post',
        summary: '@coordinator 编队视图四区块初版已就绪',
        stepIndex: 7
      }
    ]
  };
}

test('源码编码、安全门禁与 esbuild 内存态打包校验', async () => {
  for (const rel of ['src/ui/session-fleet-view.ts', 'src/ui/session-views.css', 'test/fleet-ui.test.mjs']) {
    const full = join(ROOT_PATH, rel);
    const buf = readFileSync(full);
    assert.notDeepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${rel} 不能带 UTF-8 BOM`);
    assertCleanClientText(rel, buf.toString('utf8'));
  }

  const pkgMeta = JSON.parse(readFileSync(join(ROOT_PATH, 'package.json'), 'utf8'));
  const cssText = readFileSync(join(ROOT_PATH, 'src/ui/session-views.css'), 'utf8');
  const tabsBuilt = await esbuild.build({
    entryPoints: [join(ROOT_PATH, 'src/sidecar/session-tabs.js')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    define: {
      __TIANGONG_VERSION__: JSON.stringify(String(pkgMeta.version || '0.7.1')),
      __TIANGONG_LOGO_AST__: JSON.stringify(['svg', { viewBox: '0 0 128 128', fill: 'none', stroke: 'currentColor' }, []]),
      __TIANGONG_SESSION_VIEWS_CSS__: JSON.stringify(cssText)
    },
    write: false,
    minify: true
  });
  const tabsBundle = tabsBuilt.outputFiles[0].text;
  assert.ok(tabsBundle.length > 500);
  assertCleanClientText('compiled session-tabs.js', tabsBundle);
});

test('三层家族拓扑、摘要条、角标联动、悬停谱系高亮与停靠预览/跳转回调', async () => {
  const { mountSessionFleetView } = await loadCompiledFleetModule();
  const { container } = createMockDom();
  const fixture = buildThreeTierFleetFixture();
  const badges = [];
  const previews = [];
  const jumps = [];
  const rpcCalls = [];

  const handle = mountSessionFleetView(container, {
    conversationId: 'conv-root',
    callHost: async (method, params) => {
      rpcCalls.push({ method, params });
      return fixture;
    },
    onBadgeUpdate: (patch) => badges.push(patch),
    onOpenPreview: (req) => previews.push(req),
    onNavigateConversation: (cid) => jumps.push(cid)
  });

  await waitFor(() => container.querySelectorAll('.tg-fleet-card').length === 5);

  // 校验 RPC 参数与角标同步
  assert.equal(rpcCalls[0].method, 'insights.fleet');
  assert.deepEqual(rpcCalls[0].params, { conversationId: 'conv-root', forceRefresh: false });
  assert.deepEqual(badges.at(-1), {
    conversationId: 'conv-root',
    fleetMemberCount: 5,
    fleetRunningCount: 1
  });

  // 校验顶部摘要条、Swarm 计划标与三层分组
  const text = container.textContent;
  assert.ok(text.includes('Swarm 计划已加载'));
  assert.ok(text.includes('185k'));
  assert.ok(text.includes('$0.245'));
  assert.ok(text.includes('81.2%'));
  assert.ok(text.includes('异常掉缓存 x1'));

  const tiers = container.querySelectorAll('.tg-fleet-tier');
  assert.equal(tiers.length, 3);
  assert.equal(tiers[0].getAttribute('data-depth'), '0');
  assert.equal(tiers[1].getAttribute('data-depth'), '1');
  assert.equal(tiers[2].getAttribute('data-depth'), '2');

  // 校验 SVG 谱系连线（4 条派生边 + 1 条消息边）
  const svg = container.querySelector('.tg-fleet-edge-svg');
  assert.ok(svg);
  assert.equal(svg.querySelectorAll('.tg-fleet-edge').length, 5);
  assert.equal(svg.querySelectorAll('.tg-fleet-edge.is-message').length, 1);

  // 校验当前会话跳转禁用，子成员预览与跳转正常触发
  const rootCard = container.querySelector('[data-member-id="conv-root"]');
  const rootJumpBtn = rootCard.querySelector('[data-tg-fleet-action="jump"]');
  assert.equal(rootJumpBtn.disabled, true);
  assert.equal(rootJumpBtn.textContent, '当前会话');
  rootJumpBtn.click();
  assert.equal(jumps.length, 0);

  const w1Card = container.querySelector('[data-member-id="conv-w1"]');
  const helperCard = container.querySelector('[data-member-id="conv-helper"]');
  const monCard = container.querySelector('[data-member-id="conv-mon"]');

  // 悬停高亮同谱系节点（w1 谱系为 root -> w1 -> helper；mon 应被弱化）
  w1Card.dispatch('mouseenter');
  assert.equal(rootCard.classList.contains('is-lineage'), true);
  assert.equal(w1Card.classList.contains('is-lineage'), true);
  assert.equal(helperCard.classList.contains('is-lineage'), true);
  assert.equal(monCard.classList.contains('is-dimmed'), true);
  w1Card.dispatch('mouseleave');
  assert.equal(monCard.classList.contains('is-dimmed'), false);

  // 点击按钮停靠预览与跳转
  w1Card.querySelector('[data-tg-fleet-action="preview"]').click();
  assert.deepEqual(previews[0], {
    kind: 'agent',
    title: 'wave3-fleet',
    conversationId: 'conv-root',
    targetConversationId: 'conv-w1'
  });

  w1Card.querySelector('[data-tg-fleet-action="jump"]').click();
  assert.deepEqual(jumps, ['conv-w1']);

  handle.unmount();
});

test('聚焦成员收窄泳道/任务/事件、泳道排序搜索收起安静、任务依赖链高亮与事件检查联动', async () => {
  const { mountSessionFleetView } = await loadCompiledFleetModule();
  const { container } = createMockDom();
  const fixture = buildThreeTierFleetFixture();
  const previews = [];
  const jumps = [];

  const handle = mountSessionFleetView(container, {
    conversationId: 'conv-root',
    callHost: async () => fixture,
    onOpenPreview: (req) => previews.push(req),
    onNavigateConversation: (cid) => jumps.push(cid)
  });

  await waitFor(() => container.querySelectorAll('.tg-fleet-card').length === 5);

  // 1. 泳道排序切换（最早优先 -> 最新优先）与收起安静泳道（conv-mon 无消息且空闲应隐藏）
  let laneIds = container.querySelectorAll('.tg-fleet-lane-row').map((r) => r.getAttribute('data-lane-member-id'));
  assert.deepEqual(laneIds, ['conv-root', 'conv-w1', 'conv-mon', 'conv-sub', 'conv-helper']);

  container.querySelector('[data-tg-fleet-sort="desc"]').click();
  laneIds = container.querySelectorAll('.tg-fleet-lane-row').map((r) => r.getAttribute('data-lane-member-id'));
  assert.deepEqual(laneIds, ['conv-helper', 'conv-sub', 'conv-mon', 'conv-w1', 'conv-root']);

  container.querySelector('[data-tg-fleet-control="hide-quiet"]').click();
  laneIds = container.querySelectorAll('.tg-fleet-lane-row').map((r) => r.getAttribute('data-lane-member-id'));
  assert.equal(laneIds.includes('conv-mon'), false, '无消息且空闲的 monitor 泳道应被收起');
  assert.equal(laneIds.includes('conv-w1'), true);

  // 泳道关键词搜索保持输入框实例不销毁
  const laneSearch = container.querySelector('[data-tg-fleet-control="lane-search"]');
  laneSearch.value = 'svg-helper';
  laneSearch.dispatch('input');
  assert.equal(container.querySelector('[data-tg-fleet-control="lane-search"]'), laneSearch);
  assert.deepEqual(
    container.querySelectorAll('.tg-fleet-lane-row').map((r) => r.getAttribute('data-lane-member-id')),
    ['conv-helper']
  );
  laneSearch.value = '';
  laneSearch.dispatch('input');
  container.querySelector('[data-tg-fleet-control="hide-quiet"]').click();

  // 2. 点击泳道事件点 m4，联动打开事件检查明细与参与方快捷按钮
  const dotM4 = container.querySelector('.tg-fleet-lane-dot[data-msg-id="m4"]');
  assert.ok(dotM4);
  dotM4.click();
  const detailCard = container.querySelector('.tg-fleet-inspector-detail');
  assert.ok(detailCard);
  assert.equal(detailCard.getAttribute('data-selected-msg-id'), 'm4');
  assert.ok(detailCard.textContent.includes('步骤 #5'));
  assert.ok(detailCard.textContent.includes('退役成员 svg-helper'));
  detailCard.querySelector('[data-tg-fleet-action="inspector-preview"][data-target-id="conv-helper"]').click();
  assert.equal(previews.at(-1).targetConversationId, 'conv-helper');
  detailCard.querySelector('[data-tg-fleet-action="inspector-jump"][data-target-id="conv-helper"]').click();
  assert.equal(jumps.at(-1), 'conv-helper');

  // 3. 任务分组、状态筛选、点击任务展开描述与高亮前置依赖链 t3 -> t2 -> t1
  const t3Card = container.querySelector('.tg-fleet-task-item[data-task-id="t3"]');
  t3Card.click();
  assert.equal(container.querySelector('.tg-fleet-task-item[data-task-id="t3"]').classList.contains('is-selected'), true);
  assert.equal(container.querySelector('.tg-fleet-task-item[data-task-id="t2"]').classList.contains('is-dep-upstream'), true);
  assert.equal(container.querySelector('.tg-fleet-task-item[data-task-id="t1"]').classList.contains('is-dep-upstream'), true);
  assert.ok(container.querySelector('.tg-fleet-task-detail').textContent.includes('t2 (编队视图核心渲染) -> t1 (冻结契约审阅)'));

  container.querySelector('[data-tg-task-status="done"]').click();
  assert.deepEqual(
    container.querySelectorAll('.tg-fleet-task-item').map((el) => el.getAttribute('data-task-id')),
    ['t1']
  );
  container.querySelector('[data-tg-task-status="all"]').click();

  container.querySelector('[data-tg-task-group="前端视图"]').click();
  assert.deepEqual(
    container.querySelectorAll('.tg-fleet-task-item').map((el) => el.getAttribute('data-task-id')),
    ['t2', 't3']
  );
  container.querySelector('[data-tg-task-group="all"]').click();

  // 4. 点击成员卡片、泳道行或任务归属成员触发聚焦收窄与清除聚焦
  container.querySelector('[data-member-id="conv-w1"]').click();
  assert.ok(container.querySelector('[data-tg-fleet-focus-pill="conv-w1"]'));
  assert.ok(container.textContent.includes('仅看成员：wave3-fleet'));
  assert.deepEqual(
    container.querySelectorAll('.tg-fleet-lane-row').map((r) => r.getAttribute('data-lane-member-id')),
    ['conv-w1']
  );
  // 再次点击同一成员卡片应取消聚焦
  container.querySelector('[data-member-id="conv-w1"]').click();
  assert.equal(container.querySelector('[data-tg-fleet-focus-pill="conv-w1"]'), null);
  assert.equal(container.querySelectorAll('.tg-fleet-lane-row').length, 5);

  // 点击泳道行应聚焦对应成员
  container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-helper"]').click();
  assert.ok(container.querySelector('[data-tg-fleet-focus-pill="conv-helper"]'));
  container.querySelector('[data-tg-fleet-action="clear-focus"]').click();

  container.querySelector('.tg-fleet-task-item[data-task-id="t1"]').querySelector('[data-tg-fleet-action="focus-owner"]').click();
  assert.ok(container.querySelector('[data-tg-fleet-focus-pill="conv-sub"]'));
  assert.ok(container.textContent.includes('仅看成员：research'));
  assert.deepEqual(
    container.querySelectorAll('.tg-fleet-lane-row').map((r) => r.getAttribute('data-lane-member-id')),
    ['conv-sub']
  );
  assert.deepEqual(
    container.querySelectorAll('.tg-fleet-task-item').map((el) => el.getAttribute('data-task-id')),
    ['t1']
  );
  assert.deepEqual(
    container.querySelectorAll('.tg-fleet-msg-item').map((el) => el.getAttribute('data-msg-id')),
    ['m2']
  );

  // 清除聚焦恢复全量
  container.querySelector('[data-tg-fleet-action="clear-focus"]').click();
  assert.equal(container.querySelector('[data-tg-fleet-focus-pill="conv-sub"]'), null);
  assert.equal(container.querySelectorAll('.tg-fleet-lane-row').length, 5);
  assert.equal(container.querySelectorAll('.tg-fleet-task-item').length, 3);
  assert.equal(container.querySelectorAll('.tg-fleet-msg-item').length, 5);

  // 5. 事件检查类型胶囊与搜索过滤
  container.querySelector('[data-tg-msg-kind="swarm_post"]').click();
  assert.deepEqual(
    container.querySelectorAll('.tg-fleet-msg-item').map((el) => el.getAttribute('data-msg-id')),
    ['m5']
  );
  container.querySelector('[data-tg-msg-kind="all"]').click();
  const msgSearch = container.querySelector('[data-tg-fleet-control="msg-search"]');
  msgSearch.value = '贝塞尔';
  msgSearch.dispatch('input');
  assert.deepEqual(
    container.querySelectorAll('.tg-fleet-msg-item').map((el) => el.getAttribute('data-msg-id')),
    ['m3']
  );

  handle.unmount();
});

test('Redux notifyLiveUpdate 原地实时刷新运行态/步数/新派生节点与角标推送', async () => {
  const { mountSessionFleetView } = await loadCompiledFleetModule();
  const { container } = createMockDom();
  const fixture = buildThreeTierFleetFixture();
  const badges = [];

  const handle = mountSessionFleetView(container, {
    conversationId: 'conv-root',
    callHost: async () => fixture,
    onBadgeUpdate: (b) => badges.push(b)
  });

  await waitFor(() => container.querySelectorAll('.tg-fleet-card').length === 5);

  const w1CardBefore = container.querySelector('[data-member-id="conv-w1"]');
  const rootCardBefore = container.querySelector('[data-member-id="conv-root"]');

  // 传入单条 LiveConversationSummary（模拟 session-tabs.js 实时推送）：root 启动运行且步数上涨
  handle.notifyLiveUpdate({
    conversationId: 'conv-root',
    title: '主协调会话',
    status: 'CASCADE_RUN_STATUS_RUNNING',
    isRunning: true,
    notFullyIdle: true,
    killed: false,
    stepCount: 19,
    agentName: '',
    parentConversationId: '',
    workspaceUris: [],
    lastModifiedMs: Date.now(),
    unread: false
  });

  // 验证原地刷新（未销毁原卡片 DOM 实例）
  assert.equal(container.querySelector('[data-member-id="conv-root"]'), rootCardBefore);
  assert.equal(rootCardBefore.classList.contains('is-running'), true);
  assert.ok(rootCardBefore.textContent.includes('步数：19'));
  assert.deepEqual(badges.at(-1), {
    conversationId: 'conv-root',
    fleetMemberCount: 5,
    fleetRunningCount: 2
  });

  // 传入完整 liveMap：w1 完成运行（步数 15），同时新派生出一个 worker-2
  const liveMap = new Map([
    ['conv-root', { conversationId: 'conv-root', title: '主协调会话', status: 'IDLE', isRunning: false, notFullyIdle: false, killed: false, stepCount: 20, agentName: '', parentConversationId: '', workspaceUris: [], lastModifiedMs: Date.now(), unread: false }],
    ['conv-w1', { conversationId: 'conv-w1', title: '编队视图开发', status: 'IDLE', isRunning: false, notFullyIdle: false, killed: false, stepCount: 15, agentName: 'wave3-fleet', parentConversationId: 'conv-root', workspaceUris: [], lastModifiedMs: Date.now(), unread: false }],
    ['conv-w2', { conversationId: 'conv-w2', title: '测试验证', status: 'RUNNING', isRunning: true, notFullyIdle: true, killed: false, stepCount: 3, agentName: 'wave3-verifier', parentConversationId: 'conv-root', workspaceUris: [], lastModifiedMs: Date.now(), unread: false }]
  ]);
  handle.notifyLiveUpdate(liveMap);

  assert.equal(container.querySelectorAll('.tg-fleet-card').length, 6);
  const w2Card = container.querySelector('[data-member-id="conv-w2"]');
  assert.ok(w2Card);
  assert.equal(w2Card.classList.contains('is-running'), true);
  assert.deepEqual(badges.at(-1), {
    conversationId: 'conv-root',
    fleetMemberCount: 6,
    fleetRunningCount: 1
  });

  // 再次仅更新步数时原地更新 w1CardBefore / w2Card
  const w2Before = container.querySelector('[data-member-id="conv-w2"]');
  liveMap.set('conv-w2', {
    ...liveMap.get('conv-w2'),
    stepCount: 8,
    isRunning: false,
    status: 'IDLE'
  });
  handle.notifyLiveUpdate(liveMap);
  assert.equal(container.querySelector('[data-member-id="conv-w2"]'), w2Before);
  assert.equal(w2Before.classList.contains('is-running'), false);
  assert.ok(w2Before.textContent.includes('步数：8'));
  assert.deepEqual(badges.at(-1), {
    conversationId: 'conv-root',
    fleetMemberCount: 6,
    fleetRunningCount: 0
  });
  assert.ok(w1CardBefore);

  handle.unmount();
});

test('单会话优雅降级、慢回包竞态丢弃、强制刷新与 unmount 彻底清理', async () => {
  const { mountSessionFleetView } = await loadCompiledFleetModule();
  const { container } = createMockDom();
  const badges = [];
  let resolveSlow = null;
  let callIndex = 0;

  const singleFixture = {
    schemaVersion: 1,
    found: true,
    anchorConversationId: 'conv-solo',
    rootConversationId: 'conv-solo',
    hasSwarmPlan: false,
    swarmPlanPath: '',
    summary: {
      totalMembers: 1,
      runningCount: 0,
      idleCount: 1,
      killedCount: 0,
      totalTokens: 25000,
      totalCostUsd: 0.032,
      avgCacheHitRatePct: 70.0
    },
    members: [
      {
        conversationId: 'conv-solo',
        parentConversationId: '',
        agentName: '',
        displayName: '独立单会话',
        title: '独立单会话',
        kind: 'root',
        depth: 0,
        isSelf: true,
        isRoot: true,
        status: 'IDLE',
        isRunning: false,
        killed: false,
        model: 'neon',
        modelLabel: 'Neon',
        stepsCount: 4,
        turnsCount: 2,
        ctxTokens: 25000,
        contextMaxTokens: 1000000,
        contextFillPct: 2.5,
        cacheHitRatePct: 70.0,
        estimatedCostUsd: 0.032,
        unexpectedDrops: 0,
        startedAtMs: 1000,
        lastActiveMs: 2000,
        activeDurationMs: 1000
      }
    ],
    edges: [],
    tasks: [],
    swimlanes: [
      { conversationId: 'conv-solo', agentName: '独立单会话', startMs: 1000, endMs: 2000, status: 'idle', label: '独立单会话' }
    ],
    messages: []
  };

  const handle = mountSessionFleetView(container, {
    conversationId: 'conv-old',
    callHost: (method, params) => {
      assert.equal(method, 'insights.fleet');
      callIndex += 1;
      if (params.conversationId === 'conv-old') {
        return new Promise((resolve) => {
          resolveSlow = resolve;
        });
      }
      if (params.conversationId === 'conv-solo' && params.forceRefresh) {
        return Promise.reject(new Error('模拟短暂超时'));
      }
      return Promise.resolve(singleFixture);
    },
    onBadgeUpdate: (b) => badges.push(b)
  });

  // 在旧请求未返回前切换到新会话 conv-solo
  handle.setConversation('conv-solo');
  await waitFor(() => container.querySelectorAll('.tg-fleet-card').length === 1);

  // 让慢回包晚到达，应被 seq/conv 竞态防护彻底丢弃
  resolveSlow(buildThreeTierFleetFixture());
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(container.querySelectorAll('.tg-fleet-card').length, 1);
  assert.ok(container.textContent.includes('独立单会话'));
  assert.ok(
    container.textContent.includes('当前会话暂无派生的 Swarm Worker 或子代理，启动多代理协作后将实时呈现拓扑与消息泳道')
  );
  assert.deepEqual(badges.at(-1), {
    conversationId: 'conv-solo',
    fleetMemberCount: 1,
    fleetRunningCount: 0
  });

  // 强制刷新失败时应保留既有卡片并以非阻断警告条提示
  container.querySelector('[data-tg-fleet-action="refresh"]').click();
  await waitFor(() => container.querySelector('.tg-fleet-warn-banner'));
  assert.ok(container.querySelector('.tg-fleet-warn-banner').textContent.includes('模拟短暂超时'));
  assert.equal(container.querySelectorAll('.tg-fleet-card').length, 1);
  assert.ok(callIndex >= 3);

  // unmount 彻底清理 DOM 并忽略后续通知
  handle.unmount();
  assert.equal(container.children.length, 0);
  handle.notifyLiveUpdate(null);
  handle.setConversation('conv-after-unmount');
  assert.equal(container.children.length, 0);
});

test('实时更新后事件检查交互不回退泳道状态、hide-quiet 唤醒与空成员字段防护', async () => {
  const { mountSessionFleetView } = await loadCompiledFleetModule();
  const { container } = createMockDom();
  const fixture = buildThreeTierFleetFixture();
  fixture.members[2].agentName = null;
  fixture.members[2].displayName = undefined;
  fixture.tasks.push({
    id: 't-null-owner',
    title: '空成员名称回归验证',
    status: 'pending',
    owner: 'unknown-owner',
    group: '前端视图',
    dependencies: [],
    detail: ''
  });

  const handle = mountSessionFleetView(container, {
    conversationId: 'conv-root',
    callHost: async () => fixture
  });

  await waitFor(() => container.querySelectorAll('.tg-fleet-card').length === 5);

  // 将 conv-root 置为运行中
  handle.notifyLiveUpdate({
    conversationId: 'conv-root',
    title: '主协调会话',
    status: 'CASCADE_RUN_STATUS_RUNNING',
    isRunning: true,
    notFullyIdle: true,
    killed: false,
    stepCount: 22,
    agentName: '',
    parentConversationId: '',
    workspaceUris: [],
    lastModifiedMs: Date.now(),
    unread: false
  });

  // 点击事件行 m5 不得把 conv-root 泳道回退为 T0 旧快照
  const msgM5 = container.querySelector('.tg-fleet-msg-item[data-msg-id="m5"]');
  assert.ok(msgM5);
  msgM5.click();
  const rootLane = container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-root"]');
  assert.ok(rootLane);
  assert.equal(rootLane.querySelector('.tg-fleet-lane-bar').classList.contains('is-running'), true);
  assert.ok(rootLane.textContent.includes('运行中'));

  // 聚焦含 null/undefined 名称字段的成员不应抛 TypeError
  container.querySelector('[data-member-id="conv-mon"]').click();
  assert.ok(container.querySelector('[data-tg-fleet-focus-pill="conv-mon"]'));
  container.querySelector('[data-tg-fleet-action="clear-focus"]').click();

  // 开启收起安静泳道后 conv-mon 隐藏；转为 running 时应立即显现
  container.querySelector('[data-tg-fleet-control="hide-quiet"]').click();
  assert.equal(container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-mon"]'), null);

  handle.notifyLiveUpdate(new Map([
    ['conv-root', {
      conversationId: 'conv-root',
      title: '主协调会话',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      isRunning: true,
      notFullyIdle: true,
      killed: false,
      stepCount: 23,
      agentName: '',
      parentConversationId: '',
      workspaceUris: [],
      lastModifiedMs: Date.now(),
      unread: false
    }],
    ['conv-mon', {
      conversationId: 'conv-mon',
      title: 'monitor',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      isRunning: true,
      notFullyIdle: true,
      killed: false,
      stepCount: 4,
      agentName: 'monitor',
      parentConversationId: '',
      workspaceUris: [],
      lastModifiedMs: Date.now(),
      unread: false
    }]
  ]));

  const monLane = container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-mon"]');
  assert.ok(monLane, '安静泳道转为运行中后应立即重建显现');
  assert.equal(monLane.querySelector('.tg-fleet-lane-bar').classList.contains('is-running'), true);

  // R2-M1: hideQuietLanes=true 下存在有消息的 idle 泳道与 running 泳道，仅步数变化时必须原地刷新零重建
  handle.notifyLiveUpdate(new Map([
    ['conv-root', {
      conversationId: 'conv-root',
      title: '主协调会话',
      status: 'IDLE',
      isRunning: false,
      notFullyIdle: false,
      killed: false,
      stepCount: 24,
      agentName: '',
      parentConversationId: '',
      workspaceUris: [],
      lastModifiedMs: Date.now(),
      unread: false
    }],
    ['conv-mon', {
      conversationId: 'conv-mon',
      title: 'monitor',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      isRunning: true,
      notFullyIdle: true,
      killed: false,
      stepCount: 5,
      agentName: 'monitor',
      parentConversationId: '',
      workspaceUris: [],
      lastModifiedMs: Date.now(),
      unread: false
    }]
  ]));
  const rootLaneRef = container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-root"]');
  const monLaneRef = container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-mon"]');
  assert.ok(rootLaneRef && monLaneRef);

  handle.notifyLiveUpdate(new Map([
    ['conv-root', {
      conversationId: 'conv-root',
      title: '主协调会话',
      status: 'IDLE',
      isRunning: false,
      notFullyIdle: false,
      killed: false,
      stepCount: 25,
      agentName: '',
      parentConversationId: '',
      workspaceUris: [],
      lastModifiedMs: Date.now(),
      unread: false
    }],
    ['conv-mon', {
      conversationId: 'conv-mon',
      title: 'monitor',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      isRunning: true,
      notFullyIdle: true,
      killed: false,
      stepCount: 6,
      agentName: 'monitor',
      parentConversationId: '',
      workspaceUris: [],
      lastModifiedMs: Date.now(),
      unread: false
    }]
  ]));

  assert.equal(container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-root"]'), rootLaneRef, '有消息的 idle 泳道不应被误重建');
  assert.equal(container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-mon"]'), monLaneRef, 'visible running 泳道不应被误重建');
  assert.ok(container.querySelector('[data-member-id="conv-mon"]').textContent.includes('步数：6'));

  // 聚焦某成员隐藏另一 running 成员时，同样不应触发无意义泳道重建
  container.querySelector('[data-member-id="conv-root"]').click();
  const focusedRootLaneRef = container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-root"]');
  assert.equal(container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-mon"]'), null);
  handle.notifyLiveUpdate(new Map([
    ['conv-root', {
      conversationId: 'conv-root',
      title: '主协调会话',
      status: 'IDLE',
      isRunning: false,
      notFullyIdle: false,
      killed: false,
      stepCount: 26,
      agentName: '',
      parentConversationId: '',
      workspaceUris: [],
      lastModifiedMs: Date.now(),
      unread: false
    }],
    ['conv-mon', {
      conversationId: 'conv-mon',
      title: 'monitor',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      isRunning: true,
      notFullyIdle: true,
      killed: false,
      stepCount: 7,
      agentName: 'monitor',
      parentConversationId: '',
      workspaceUris: [],
      lastModifiedMs: Date.now(),
      unread: false
    }]
  ]));
  assert.equal(container.querySelector('.tg-fleet-lane-row[data-lane-member-id="conv-root"]'), focusedRootLaneRef, '被聚焦过滤隐藏的 running 成员不应导致反复重建');

  // 校验 narrator 角色徽标与编队分工提示文案
  assert.ok(
    container.querySelector('[data-tg-fleet-scope-hint="swarm"]')?.textContent.includes('原生 Swarm 面板'),
    '存在 Swarm 成员时顶部应明确提示与原生 Swarm 面板的分工边界'
  );

  handle.unmount();
});

test('R1 Major-9 回归: 纯子代理家族显示 family 分工提示，实时推送 narrator-1 后升级 swarm 提示并渲染叙事观察员徽标与卡片', async () => {
  const { mountSessionFleetView } = await loadCompiledFleetModule();
  const { container } = createMockDom();
  const base = Date.UTC(2026, 11, 2, 10, 0, 0);

  const familyOnlyFixture = {
    schemaVersion: 1,
    found: true,
    anchorConversationId: 'conv-root',
    rootConversationId: 'conv-root',
    hasSwarmPlan: false,
    swarmPlanPath: '',
    summary: {
      totalMembers: 2,
      runningCount: 0,
      idleCount: 2,
      killedCount: 0,
      totalTokens: 42000,
      totalCostUsd: 0.05,
      avgCacheHitRatePct: 80.0
    },
    members: [
      {
        conversationId: 'conv-root',
        parentConversationId: '',
        agentName: '',
        displayName: '主会话',
        title: '纯子代理测试',
        kind: 'root',
        depth: 0,
        isSelf: true,
        isRoot: true,
        status: 'IDLE',
        isRunning: false,
        killed: false,
        model: 'neon',
        modelLabel: 'Neon',
        stepsCount: 6,
        turnsCount: 2,
        ctxTokens: 30000,
        contextMaxTokens: 1000000,
        contextFillPct: 3.0,
        cacheHitRatePct: 82.0,
        estimatedCostUsd: 0.04,
        unexpectedDrops: 0,
        startedAtMs: base,
        lastActiveMs: base + 60_000,
        activeDurationMs: 4000
      },
      {
        conversationId: 'conv-sub-only',
        parentConversationId: 'conv-root',
        agentName: 'research',
        displayName: 'research',
        title: '只读调研',
        kind: 'subagent',
        depth: 1,
        isSelf: false,
        isRoot: false,
        status: 'IDLE',
        isRunning: false,
        killed: false,
        model: 'flash',
        modelLabel: 'Flash',
        stepsCount: 3,
        turnsCount: 1,
        ctxTokens: 12000,
        contextMaxTokens: 200000,
        contextFillPct: 6.0,
        cacheHitRatePct: 75.0,
        estimatedCostUsd: 0.01,
        unexpectedDrops: 0,
        startedAtMs: base + 10_000,
        lastActiveMs: base + 30_000,
        activeDurationMs: 1800
      }
    ],
    edges: [
      { fromId: 'conv-root', toId: 'conv-sub-only', kind: 'spawn', label: 'subagent', count: 1 }
    ],
    tasks: [],
    swimlanes: [
      { conversationId: 'conv-root', agentName: '主会话', startMs: base, endMs: base + 60_000, status: 'idle', label: '主会话 · Neon' },
      { conversationId: 'conv-sub-only', agentName: 'research', startMs: base + 10_000, endMs: base + 30_000, status: 'idle', label: 'research · Flash' }
    ],
    messages: []
  };

  const handle = mountSessionFleetView(container, {
    conversationId: 'conv-root',
    callHost: async () => familyOnlyFixture
  });

  await waitFor(() => container.querySelectorAll('.tg-fleet-card').length === 2);

  // 1) 仅 root + subagent（hasSwarmPlan: false）时渲染 family 分工提示且不含原生 Swarm 面板字样
  const familyHint = container.querySelector('[data-tg-fleet-scope-hint="family"]');
  assert.ok(familyHint, '仅 root + subagent 且无 Swarm 计划时应渲染 family 分工提示');
  assert.equal(familyHint.textContent.includes('原生 Swarm 面板'), false, '非 Swarm 家族不应提示原生 Swarm 面板');
  assert.equal(container.querySelector('[data-tg-fleet-scope-hint="swarm"]'), null);

  // 2) 实时推送 narrator-1（parentConversationId: 'conv-root'）后，渲染 narrator 节点卡片、叙事观察员徽标并升级为 swarm 提示
  handle.notifyLiveUpdate({
    conversationId: 'conv-nar-live',
    title: 'narrator-1',
    status: 'CASCADE_RUN_STATUS_RUNNING',
    isRunning: true,
    notFullyIdle: true,
    killed: false,
    stepCount: 2,
    agentName: 'narrator-1',
    parentConversationId: 'conv-root',
    workspaceUris: [],
    lastModifiedMs: base + 70_000,
    unread: false
  });

  const narCard = container.querySelector('[data-member-id="conv-nar-live"]');
  assert.ok(narCard, '推送实时 narrator-1 后必须渲染对应节点卡片');
  const narBadge = narCard.querySelector('.tg-fleet-badge.is-narrator');
  assert.ok(narBadge, 'narrator 节点卡片必须渲染 .tg-fleet-badge.is-narrator');
  assert.equal(narBadge.textContent, '叙事观察员');

  const swarmHint = container.querySelector('[data-tg-fleet-scope-hint="swarm"]');
  assert.ok(swarmHint, '纳入 narrator 成员后顶部分工提示必须升级为 swarm');
  assert.ok(swarmHint.textContent.includes('原生 Swarm 面板'));

  handle.unmount();
});
