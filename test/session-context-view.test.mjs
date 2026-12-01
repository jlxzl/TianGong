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
    .replace(/\\u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fA-F]{2})/g, (_m, hi, lo) => {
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

let cachedContextModulePromise = null;
async function loadCompiledContextModule() {
  if (!cachedContextModulePromise) {
    cachedContextModulePromise = (async () => {
      const built = await esbuild.build({
        entryPoints: [join(ROOT_PATH, 'src/ui/session-context-view.ts')],
        bundle: true,
        platform: 'browser',
        format: 'esm',
        target: 'es2022',
        write: false
      });
      const code = built.outputFiles[0].text;
      assertCleanClientText('compiled session-context-view.ts', code);
      const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
      return import(url);
    })();
  }
  return cachedContextModulePromise;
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
      this.selectionStart = 0;
      this.selectionEnd = 0;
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
    focus() {}
    setSelectionRange() {}
    scrollIntoView() {}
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
  return { container: rootContainer, doc };
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('等待条件超时');
}

function buildContextSessionFixture(conversationId = 'conv-ctx-1', granularity = 'turn') {
  const baseTs = Date.UTC(2026, 11, 1, 12, 0, 0);
  return {
    schemaVersion: 1,
    found: true,
    meta: {
      conversationId,
      title: `上下文测试 ${conversationId}`,
      workspaceName: 'TianGong',
      workspacePath: 'D:/Demo/TianGong',
      workspaceUris: ['file:///D:/Demo/TianGong'],
      model: 'gemini-4-neon-xhigh',
      modelLabel: 'Gemini 4 Neon',
      status: 'CASCADE_RUN_STATUS_IDLE',
      isRunning: false,
      isChild: false,
      agentName: '',
      parentConversationId: '',
      createdAtMs: baseTs,
      lastActiveMs: baseTs + 60_000,
      childCount: 1
    },
    stats: {
      turnsCount: 2,
      generationsCount: 2,
      stepsCount: 4,
      estimatedCostUsd: 0.088,
      costBreakdown: { inputUsd: 0.02, cacheUsd: 0.018, outputUsd: 0.05 },
      totalInputTokens: 100000,
      uncachedInputTokens: 20000,
      cacheReadTokens: 80000,
      outputTokens: 3200,
      thinkingTokens: 1200,
      answerTokens: 2000,
      cacheHitRatePct: 80.0,
      unexpectedDrops: 1,
      unexpectedWasteUsd: 0.025,
      totalDurationMs: 12000,
      modelDurationMs: 9000,
      toolDurationMs: 3000,
      avgTtftMs: 420,
      avgStreamingMs: 1200
    },
    composition: {
      authoritativeUsedTokens: 100000,
      contextMaxTokens: 1000000,
      fillPct: 10.0,
      staticPrefixTotalTokens: 14000,
      localPrefixTokens: 6000,
      hostPrefixTokens: 8000,
      segments: [
        { key: 'prefixLocal', label: '本机规则与插件前缀', tone: 'indigo', tokens: 6000, sharePct: 6, estimated: false },
        { key: 'prefixHost', label: '宿主内置底座', tone: 'slate', tokens: 8000, sharePct: 8, estimated: true },
        { key: 'user', label: '用户消息', tone: 'blue', tokens: 12000, sharePct: 12, estimated: true },
        { key: 'answer', label: '模型回答', tone: 'green', tokens: 74000, sharePct: 74, estimated: true }
      ],
      localPrefixFiles: [
        { path: 'AGENTS.md', label: 'AGENTS.md', tokens: 6000, chars: 18000 }
      ],
      nativeBreakdown: []
    },
    timeline: granularity === 'step'
      ? [
          {
            index: 0,
            turnIndex: 1,
            generationIdx: 1,
            stepIndex: 0,
            stepIndices: [0],
            tsMs: baseTs + 10_000,
            model: 'gemini-4-neon',
            modelLabel: 'Neon',
            totalCtxTokens: 40000,
            deltaCtxTokens: 40000,
            inputTokens: 40000,
            cacheReadTokens: 0,
            outputTokens: 800,
            thinkingTokens: 300,
            answerTokens: 500,
            cacheHitRatePct: 0,
            estimatedCostUsd: 0.03,
            ttftMs: 400,
            streamingMs: 900,
            retries: 0,
            byCategory: { user: 40000 },
            deltaByCategory: { user: 40000 },
            summaryLines: ['Step 粒度节点 0'],
            events: []
          },
          {
            index: 1,
            turnIndex: 2,
            generationIdx: 2,
            stepIndex: 1,
            stepIndices: [1],
            tsMs: baseTs + 30_000,
            model: 'gemini-4-neon',
            modelLabel: 'Neon',
            totalCtxTokens: 100000,
            deltaCtxTokens: 60000,
            inputTokens: 20000,
            cacheReadTokens: 80000,
            outputTokens: 2400,
            thinkingTokens: 900,
            answerTokens: 1500,
            cacheHitRatePct: 80.0,
            estimatedCostUsd: 0.058,
            ttftMs: 440,
            streamingMs: 1500,
            retries: 0,
            byCategory: { user: 12000, answer: 88000 },
            deltaByCategory: { answer: 60000 },
            summaryLines: ['Step 粒度节点 1'],
            events: []
          }
        ]
      : [
          {
            index: 0,
            turnIndex: 1,
            generationIdx: 1,
            stepIndex: 1,
            stepIndices: [0, 1],
            tsMs: baseTs + 10_000,
            model: 'gemini-4-neon',
            modelLabel: 'Neon',
            totalCtxTokens: 100000,
            deltaCtxTokens: 100000,
            inputTokens: 20000,
            cacheReadTokens: 80000,
            outputTokens: 3200,
            thinkingTokens: 1200,
            answerTokens: 2000,
            cacheHitRatePct: 80.0,
            estimatedCostUsd: 0.088,
            ttftMs: 420,
            streamingMs: 1200,
            retries: 0,
            byCategory: { user: 12000, answer: 88000 },
            deltaByCategory: { answer: 100000 },
            summaryLines: ['第 1 轮分析摘要'],
            events: []
          }
        ],
    events: [
      {
        id: 'ev-1',
        type: 'unexpected_drop',
        label: '异常掉缓存',
        tsMs: baseTs + 25_000,
        stepIndex: 1,
        generationIdx: 2,
        turnIndex: 2,
        severity: 'danger',
        summary: '前缀变化触发缓存重建',
        cause: 'prefix_changed'
      }
    ],
    steps: [
      {
        stepIndex: 0,
        turnIndex: 1,
        generationIdx: 1,
        stepType: 'USER_INPUT',
        category: 'user',
        status: 'DONE',
        tsMs: baseTs + 5_000,
        durationMs: 100,
        role: 'user',
        title: '用户提问',
        preview: '请检查构建链路',
        estimatedTokens: 1500,
        deltaTokens: 1500,
        thinkingTokens: 0,
        answerTokens: 0,
        hasMedia: false,
        mediaCount: 0,
        hasError: false,
        hasTruncatedContent: false,
        hasFullDetail: false
      },
      {
        stepIndex: 1,
        turnIndex: 1,
        generationIdx: 1,
        stepType: 'PLANNER_RESPONSE',
        category: 'answer',
        status: 'DONE',
        tsMs: baseTs + 15_000,
        durationMs: 2500,
        role: 'assistant',
        title: '助手推理与回答',
        preview: '分析结果如下',
        estimatedTokens: 3000,
        deltaTokens: 0,
        thinkingTokens: 900,
        answerTokens: 2100,
        hasMedia: false,
        mediaCount: 0,
        hasError: false,
        hasTruncatedContent: true,
        hasFullDetail: true
      },
      {
        stepIndex: 2,
        turnIndex: 2,
        generationIdx: 2,
        stepType: 'PLANNER_ACTION',
        category: 'skills',
        status: 'DONE',
        tsMs: baseTs + 28_000,
        durationMs: 800,
        role: 'assistant',
        title: '执行命令检查',
        preview: '执行构建检查',
        estimatedTokens: 1200,
        deltaTokens: 1200,
        thinkingTokens: 0,
        answerTokens: 0,
        toolName: 'run_command',
        hasMedia: false,
        mediaCount: 0,
        hasError: false,
        hasTruncatedContent: false,
        hasFullDetail: false
      },
      {
        stepIndex: 3,
        turnIndex: 2,
        generationIdx: 2,
        stepType: 'PLANNER_RESPONSE',
        category: 'thinking',
        status: 'DONE',
        tsMs: baseTs + 35_000,
        durationMs: 1400,
        role: 'assistant',
        title: '思考推理步骤',
        preview: '验证细节',
        estimatedTokens: 800,
        deltaTokens: 800,
        thinkingTokens: 800,
        answerTokens: 0,
        hasMedia: false,
        mediaCount: 0,
        hasError: false,
        hasTruncatedContent: false,
        hasFullDetail: false
      }
    ],
    fileActivity: [
      {
        path: 'D:/Demo/TianGong/src/app.ts',
        displayPath: 'src/app.ts',
        name: 'app.ts',
        reads: 2,
        writes: 0,
        edits: 0,
        searches: 0,
        images: 0,
        totalOps: 2,
        linesAdded: 0,
        linesRemoved: 0,
        lastStepIndex: 1,
        lastTsMs: baseTs + 15_000,
        previewable: true
      },
      {
        path: 'D:/Demo/TianGong/src/out.png',
        displayPath: 'src/out.png',
        name: 'out.png',
        reads: 0,
        writes: 1,
        edits: 0,
        searches: 0,
        images: 1,
        totalOps: 2,
        linesAdded: 10,
        linesRemoved: 2,
        lastStepIndex: 2,
        lastTsMs: baseTs + 28_000,
        previewable: true
      }
    ],
    commandActivity: {
      totalCommands: 2,
      errorCount: 1,
      programs: [
        { program: 'git', count: 1, errorCount: 0, totalDurationMs: 120 },
        { program: 'node', count: 1, errorCount: 1, totalDurationMs: 450 }
      ],
      executions: [
        {
          stepIndex: 2,
          tsMs: baseTs + 28_000,
          program: 'git',
          command: 'git status',
          cwd: 'D:/Demo/TianGong',
          durationMs: 120,
          exitCode: 0,
          status: 'ok'
        },
        {
          stepIndex: 2,
          tsMs: baseTs + 29_000,
          program: 'node',
          command: 'node fail.mjs',
          cwd: 'D:/Demo/TianGong',
          durationMs: 450,
          exitCode: 1,
          status: 'error'
        }
      ]
    },
    available: { hasDb: true, hasTranscript: true, hasFullTranscript: true }
  };
}

test('静态安全门禁与 CSS 适应模式规则校验', async () => {
  for (const rel of ['src/ui/session-context-view.ts', 'src/ui/session-views.css', 'test/session-context-view.test.mjs']) {
    const full = join(ROOT_PATH, rel);
    const buf = readFileSync(full);
    assert.notDeepEqual([...buf.subarray(0, 3)], [0xef, 0xbb, 0xbf], `${rel} 不得带 UTF-8 BOM`);
    assertCleanClientText(rel, buf.toString('utf8'));
  }

  const cssText = readFileSync(join(ROOT_PATH, 'src/ui/session-views.css'), 'utf8');
  assert.ok(cssText.includes('.tg-ctx-tl-wrap'), 'CSS 必须包含 .tg-ctx-tl-wrap 定位容器');
  assert.match(
    cssText,
    /\.tg-ctx-tl-viewport\.is-fit\s+\.tg-ctx-tl-col[\s\S]*?min-inline-size:\s*0/,
    'CSS 必须为适应模式覆盖 .tg-ctx-tl-col 的 min-inline-size: 0'
  );

  await loadCompiledContextModule();
});

test('时间线 Turn/Step、Total/Delta、真实峰值读数、Tooltip 容器、柱子固定详情与 jumpToStep', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();
  const { container } = createMockDom();
  const rpcCalls = [];

  const handle = mountSessionContextView(container, {
    conversationId: 'conv-tl-1',
    callHost: async (method, params) => {
      rpcCalls.push({ method, params });
      if (method === 'insights.session') {
        return buildContextSessionFixture(params.conversationId, params.granularity || 'turn');
      }
      if (method === 'insights.stepDetail') {
        return {
          schemaVersion: 1,
          found: true,
          conversationId: params.conversationId,
          stepIndex: params.stepIndex,
          stepType: 'PLANNER_RESPONSE',
          category: 'answer',
          role: 'assistant',
          status: 'DONE',
          tsMs: null,
          durationMs: 500,
          model: 'gemini-4-neon',
          text: '步骤详情',
          thinking: '',
          toolCalls: [],
          toolOutput: '',
          media: [],
          truncated: false,
          source: 'transcript',
          tokens: { inputTokens: 100, cacheReadTokens: 0, outputTokens: 20, thinkingTokens: 0, answerTokens: 20, estimatedTokens: 120 }
        };
      }
      return {};
    }
  });

  await waitFor(() => container.querySelector('.tg-ctx-tl-axis-row'));

  // 1. 峰值读数必须是真实峰值 100k，不得虚高为 110k
  const axisText = container.querySelector('.tg-ctx-tl-axis-row').textContent;
  assert.ok(axisText.includes('峰值 100k tok'), `期望包含真实峰值 100k tok，实际为：${axisText}`);
  assert.equal(axisText.includes('110k'), false, '峰值读数不得虚高 10%');

  // 2. Tooltip 挂在 .tg-ctx-tl-wrap 下而非滚动容器 .tg-ctx-tl-viewport 内
  const tooltip = container.querySelector('.tg-ctx-tl-tooltip');
  assert.ok(tooltip);
  assert.equal(tooltip.parentNode.classList.contains('tg-ctx-tl-wrap'), true);
  assert.equal(tooltip.parentNode.classList.contains('tg-ctx-tl-viewport'), false);

  // 3. 切换 Step / Turn 粒度触发 RPC
  const stepBtn = container.querySelectorAll('.tg-ctx-seg-btn').find((b) => b.textContent === 'Step');
  assert.ok(stepBtn);
  stepBtn.click();
  await waitFor(() => rpcCalls.some((c) => c.method === 'insights.session' && c.params.granularity === 'step'));
  await waitFor(() => container.querySelectorAll('.tg-ctx-tl-col').length === 2);

  // 4. 切换 Delta / Total 模式
  const deltaBtn = container.querySelectorAll('.tg-ctx-seg-btn').find((b) => b.textContent === 'Delta');
  assert.ok(deltaBtn);
  deltaBtn.click();
  assert.ok(container.querySelector('.tg-ctx-tl-zero-line'));
  const totalBtn = container.querySelectorAll('.tg-ctx-seg-btn').find((b) => b.textContent === 'Total');
  totalBtn.click();
  assert.equal(container.querySelector('.tg-ctx-tl-zero-line'), null);

  // 5. 点击柱子固定详情，点击摘要行 jumpToStep 高亮并加载步骤详情
  container.querySelectorAll('.tg-ctx-tl-col')[1].click();
  const summaryBtn = container.querySelector('.tg-ctx-tl-summary-lines');
  assert.ok(summaryBtn);
  summaryBtn.click();
  await waitFor(() => rpcCalls.some((c) => c.method === 'insights.stepDetail' && c.params.stepIndex === 1));
  assert.ok(container.querySelector('.tg-ctx-step-row.is-highlighted'));

  handle.unmount();
});

test('分类/DNA 切换、Thinking/Tools/Answer 筛选、按需加载全文、并发 refresh 不孤立与 Markdown XSS 防护', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();
  const { container } = createMockDom();
  const detailCalls = [];
  let resolveStep1Base = null;
  let sessionCallCount = 0;

  const handle = mountSessionContextView(container, {
    conversationId: 'conv-ctx-browser',
    callHost: (method, params) => {
      if (method === 'insights.session') {
        sessionCallCount += 1;
        return Promise.resolve(buildContextSessionFixture(params.conversationId, 'turn'));
      }
      if (method === 'insights.stepDetail') {
        detailCalls.push(params);
        if (params.stepIndex === 1 && !params.includeFull) {
          return new Promise((resolve) => {
            resolveStep1Base = resolve;
          });
        }
        return Promise.resolve({
          schemaVersion: 1,
          found: true,
          conversationId: params.conversationId,
          stepIndex: params.stepIndex,
          stepType: 'PLANNER_RESPONSE',
          category: 'answer',
          role: 'assistant',
          status: 'DONE',
          tsMs: null,
          durationMs: 320,
          model: 'gemini-4-neon',
          text: '完整全文已加载',
          thinking: '完整思考内容',
          toolCalls: [],
          toolOutput: '',
          media: [],
          truncated: false,
          source: 'transcript_full',
          tokens: { inputTokens: 200, cacheReadTokens: 100, outputTokens: 50, thinkingTokens: 20, answerTokens: 30, estimatedTokens: 250 }
        });
      }
      return Promise.resolve({});
    }
  });

  await waitFor(() => container.querySelector('.tg-ctx-cat-group'));

  // 验证 step.deltaTokens === 0 时只标「所在轮次较上一轮」，不误标「本步变化」
  const initialStep1Row = container.querySelectorAll('.tg-ctx-step-row').find((r) => r.querySelector('.tg-ctx-step-idx')?.textContent === '#1');
  assert.ok(initialStep1Row);
  const step1Diff = initialStep1Row.querySelector('.tg-ctx-diff');
  assert.ok(step1Diff, 'deltaTokens 为 0 时应显示轮次 diff 提示');
  assert.ok((step1Diff.getAttribute('title') || '').includes('所在轮次 T1 较上一轮'));
  assert.equal((step1Diff.getAttribute('title') || '').includes('本步变化'), false);

  // Tools 筛选应匹配仅携带 step.toolName 的步骤
  const toolsPill = container.querySelectorAll('.tg-ctx-pill').find((b) => b.textContent === 'Tools');
  assert.ok(toolsPill);
  toolsPill.click();
  let visibleIdx = container.querySelectorAll('.tg-ctx-step-idx').map((el) => el.textContent);
  assert.deepEqual(visibleIdx, ['#2']);

  // 搜索 step.toolName ('run_command') 应唯一匹配 #2，清空后恢复全部步骤
  container.querySelectorAll('.tg-ctx-pill').find((b) => b.textContent === '全部').click();
  const browserSearchInput = container.querySelector('input[placeholder="搜索步骤、工具名或正文摘要..."]');
  assert.ok(browserSearchInput);
  browserSearchInput.value = 'run_command';
  browserSearchInput.dispatch('input');
  visibleIdx = container.querySelectorAll('.tg-ctx-step-idx').map((el) => el.textContent);
  assert.deepEqual(visibleIdx, ['#2']);
  const browserSearchClear = container.querySelector('input[placeholder="搜索步骤、工具名或正文摘要..."]');
  assert.ok(browserSearchClear);
  browserSearchClear.value = '';
  browserSearchClear.dispatch('input');
  assert.equal(container.querySelectorAll('.tg-ctx-step-idx').length, 3);

  // Thinking 筛选与 Answer 筛选
  const thinkingPill = container.querySelectorAll('.tg-ctx-pill').find((b) => b.textContent === 'Thinking');
  thinkingPill.click();
  visibleIdx = container.querySelectorAll('.tg-ctx-step-idx').map((el) => el.textContent);
  assert.deepEqual(visibleIdx, ['#3', '#1']);

  const allPill = container.querySelectorAll('.tg-ctx-pill').find((b) => b.textContent === '全部');
  allPill.click();

  // DNA 倒排平铺切换
  const dnaBtn = container.querySelectorAll('.tg-ctx-seg-btn').find((b) => b.textContent === 'DNA 倒排平铺');
  dnaBtn.click();
  const dnaOrder = container.querySelectorAll('.tg-ctx-step-idx').map((el) => el.textContent);
  assert.deepEqual(dnaOrder, ['#3', '#2', '#1', '#0']);

  // 展开 step #1（挂起 includeFull: false），期间触发并发 refresh() 并先返回
  const step1Row = container.querySelectorAll('.tg-ctx-step-row').find((r) => r.querySelector('.tg-ctx-step-idx')?.textContent === '#1');
  step1Row.querySelector('.tg-ctx-step-head').click();
  await waitFor(() => typeof resolveStep1Base === 'function');
  assert.ok(container.textContent.includes('正在按需加载步骤全文与工具参数...'));

  await handle.refresh({ forceRefresh: false });
  assert.equal(sessionCallCount, 2);

  // 并发 refresh 返回后，再 resolve 在途的 stepDetail，不得被 requestSeq 丢弃
  resolveStep1Base({
    schemaVersion: 1,
    found: true,
    conversationId: 'conv-ctx-browser',
    stepIndex: 1,
    stepType: 'PLANNER_RESPONSE',
    category: 'answer',
    role: 'assistant',
    status: 'DONE',
    tsMs: null,
    durationMs: 250,
    model: 'gemini-4-neon',
    text: '安全链接 [https](https://example.com) [mail](mailto:test@example.com) 危险链接 [x](javascript:alert(1)) [y](data:text/html,1)',
    thinking: '',
    toolCalls: undefined,
    toolOutput: '',
    media: undefined,
    truncated: true,
    source: 'transcript',
    tokens: undefined
  });

  await waitFor(() => container.querySelector('.tg-ctx-md'));
  assert.equal(container.textContent.includes('正在按需加载步骤全文与工具参数...'), false);

  // 校验 renderSafeMarkdown XSS 防护：仅放行 https:// 与 mailto:
  const mdBox = container.querySelector('.tg-ctx-md');
  const links = mdBox.querySelectorAll('a');
  assert.deepEqual(links.map((a) => a.getAttribute('href')), ['https://example.com', 'mailto:test@example.com']);
  assert.ok(mdBox.textContent.includes('x'));
  assert.ok(mdBox.textContent.includes('y'));

  // 点击「加载完整全文」触发 includeFull: true
  const fullBtn = container.querySelectorAll('button').find((b) => b.textContent === '加载完整全文');
  assert.ok(fullBtn);
  fullBtn.click();
  await waitFor(() => detailCalls.some((p) => p.stepIndex === 1 && p.includeFull === true));
  await waitFor(() => container.textContent.includes('完整全文已加载'));

  handle.unmount();
});

test('文件活动筛选与预览回调、命令筛选、跨会话 stepDetail 隔离、慢回包丢弃与 unmount 清理', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();
  const { container } = createMockDom();
  const previews = [];
  const sessionResolvers = new Map();
  const detailResolvers = new Map();

  const handle = mountSessionContextView(container, {
    conversationId: 'conv-a',
    onOpenPreview: (req) => previews.push(req),
    callHost: (method, params) => {
      if (method === 'insights.session') {
        return new Promise((resolve) => {
          const list = sessionResolvers.get(params.conversationId) || [];
          list.push(resolve);
          sessionResolvers.set(params.conversationId, list);
        });
      }
      if (method === 'insights.stepDetail') {
        return new Promise((resolve) => {
          detailResolvers.set(`${params.conversationId}:${params.stepIndex}`, resolve);
        });
      }
      return Promise.resolve({});
    }
  });

  await waitFor(() => (sessionResolvers.get('conv-a') || []).length === 1);
  const convASessionResolve = sessionResolvers.get('conv-a').shift();
  convASessionResolve(buildContextSessionFixture('conv-a', 'turn'));
  await waitFor(() => container.querySelector('.tg-ctx-mini-table'));

  // 文件活动筛选与 onOpenPreview
  const imgPill = container.querySelectorAll('.tg-ctx-pill').find((b) => b.textContent === 'Images');
  imgPill.click();
  const fileTable = container.querySelector('.tg-ctx-mini-table');
  assert.ok(fileTable);
  const fileTbody = fileTable.querySelector('tbody');
  assert.equal(fileTbody.querySelectorAll('tr').length, 1);
  assert.ok(fileTable.textContent.includes('out.png'));

  const previewBtn = fileTbody.querySelectorAll('button').find((b) => b.textContent === '预览');
  assert.ok(previewBtn);
  previewBtn.click();
  assert.equal(previews.length, 1);
  assert.equal(previews[0].kind, 'file');
  assert.equal(previews[0].filePath, 'D:/Demo/TianGong/src/out.png');

  // 命令执行按程序和状态筛选
  const gitProgBtn = container.querySelectorAll('.tg-ctx-prog-item').find((b) => b.textContent.includes('git'));
  gitProgBtn.click();
  assert.equal(container.querySelectorAll('.tg-ctx-cmd-item').length, 1);
  assert.ok(container.querySelector('.tg-ctx-cmd-item').textContent.includes('git status'));
  container.querySelectorAll('.tg-ctx-prog-item').find((b) => b.textContent.includes('git')).click();
  const errStatusPill = container.querySelectorAll('.tg-ctx-pill').find((b) => b.textContent === '失败');
  errStatusPill.click();
  assert.equal(container.querySelectorAll('.tg-ctx-cmd-item').length, 1);
  assert.ok(container.querySelector('.tg-ctx-cmd-item').textContent.includes('node fail.mjs'));

  // 展开 conv-a 的 #0（挂起）后切会话到 conv-b 并展开 conv-b 的 #0（挂起）
  const dnaBtn = container.querySelectorAll('.tg-ctx-seg-btn').find((b) => b.textContent === 'DNA 倒排平铺');
  dnaBtn.click();
  const step0A = container.querySelectorAll('.tg-ctx-step-row').find((r) => r.querySelector('.tg-ctx-step-idx')?.textContent === '#0');
  step0A.querySelector('.tg-ctx-step-head').click();
  await waitFor(() => detailResolvers.has('conv-a:0'));

  // 发起一个挂起的 conv-a 刷新请求以测试慢回包丢弃
  const slowAPromise = handle.refresh({ forceRefresh: false });
  await waitFor(() => (sessionResolvers.get('conv-a') || []).length === 1);
  const slowAResolve = sessionResolvers.get('conv-a').shift();

  handle.setConversation('conv-b');
  await waitFor(() => (sessionResolvers.get('conv-b') || []).length === 1);
  const convBSessionResolve = sessionResolvers.get('conv-b').shift();

  // 先让 conv-a 的慢回包到达，应被丢弃
  const staleRespA = buildContextSessionFixture('conv-a', 'turn');
  staleRespA.meta.title = '旧会话脏标题';
  slowAResolve(staleRespA);
  await slowAPromise;
  assert.equal(container.textContent.includes('旧会话脏标题'), false);

  convBSessionResolve(buildContextSessionFixture('conv-b', 'turn'));
  await waitFor(() => container.textContent.includes('上下文测试 conv-b'));

  // 展开 conv-b 的 #0（进入 loading）
  container.querySelectorAll('.tg-ctx-seg-btn').find((b) => b.textContent === 'DNA 倒排平铺').click();
  const step0B = container.querySelectorAll('.tg-ctx-step-row').find((r) => r.querySelector('.tg-ctx-step-idx')?.textContent === '#0');
  step0B.querySelector('.tg-ctx-step-head').click();
  await waitFor(() => detailResolvers.has('conv-b:0'));
  assert.ok(container.textContent.includes('正在按需加载步骤全文与工具参数...'));

  // resolve conv-a 的 #0，不得清掉 conv-b 的 #0 加载态也不得写入 conv-b
  detailResolvers.get('conv-a:0')({
    schemaVersion: 1,
    found: true,
    conversationId: 'conv-a',
    stepIndex: 0,
    stepType: 'USER_INPUT',
    category: 'user',
    role: 'user',
    status: 'DONE',
    tsMs: null,
    durationMs: 10,
    model: 'm',
    text: 'A会话污染内容',
    thinking: '',
    toolCalls: [],
    toolOutput: '',
    media: [],
    truncated: false,
    source: 'transcript',
    tokens: { inputTokens: 1, cacheReadTokens: 0, outputTokens: 1, thinkingTokens: 0, answerTokens: 1, estimatedTokens: 2 }
  });
  await new Promise((r) => setTimeout(r, 20));
  container.querySelectorAll('.tg-ctx-pill').find((b) => b.textContent === '全部').click();
  assert.equal(container.textContent.includes('A会话污染内容'), false);
  assert.ok(container.textContent.includes('正在按需加载步骤全文与工具参数...'), 'conv-a 的 finally 不得清除 conv-b 的加载态');

  // resolve conv-b 的 #0
  detailResolvers.get('conv-b:0')({
    schemaVersion: 1,
    found: true,
    conversationId: 'conv-b',
    stepIndex: 0,
    stepType: 'USER_INPUT',
    category: 'user',
    role: 'user',
    status: 'DONE',
    tsMs: null,
    durationMs: 10,
    model: 'm',
    text: 'B会话正常内容',
    thinking: '',
    toolCalls: [],
    toolOutput: '',
    media: [],
    truncated: false,
    source: 'transcript',
    tokens: { inputTokens: 1, cacheReadTokens: 0, outputTokens: 1, thinkingTokens: 0, answerTokens: 1, estimatedTokens: 2 }
  });
  await waitFor(() => container.textContent.includes('B会话正常内容'));

  handle.unmount();
  assert.equal(container.children.length, 0);
});

test('Minor-1: 已有摘要缓存时加载完整全文失败必须保留摘要并展示错误条', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();
  const { container } = createMockDom();

  const handle = mountSessionContextView(container, {
    conversationId: 'conv-minor-1',
    callHost: async (method, params) => {
      if (method === 'insights.session') {
        return buildContextSessionFixture(params.conversationId, 'turn');
      }
      if (method === 'insights.stepDetail') {
        if (params.includeFull) {
          throw new Error('RESPONSE_TOO_LARGE: 响应体积超过 8MB 限制');
        }
        return {
          schemaVersion: 1,
          found: true,
          conversationId: params.conversationId,
          stepIndex: params.stepIndex,
          stepType: 'PLANNER_RESPONSE',
          category: 'answer',
          role: 'assistant',
          status: 'DONE',
          tsMs: null,
          durationMs: 120,
          model: 'gemini-4-neon',
          text: '摘要正文保留内容',
          thinking: '',
          toolCalls: [],
          toolOutput: '',
          media: [],
          truncated: true,
          source: 'transcript',
          tokens: { inputTokens: 100, cacheReadTokens: 0, outputTokens: 20, thinkingTokens: 0, answerTokens: 20, estimatedTokens: 120 }
        };
      }
      return {};
    }
  });

  await waitFor(() => container.querySelector('.tg-ctx-cat-group'));
  const step1Row = container.querySelectorAll('.tg-ctx-step-row').find((r) => r.querySelector('.tg-ctx-step-idx')?.textContent === '#1');
  step1Row.querySelector('.tg-ctx-step-head').click();

  await waitFor(() => container.textContent.includes('摘要正文保留内容'));
  const fullBtn = container.querySelectorAll('button').find((b) => b.textContent === '加载完整全文');
  assert.ok(fullBtn);
  fullBtn.click();

  await waitFor(() => container.querySelector('.tg-ctx-step-detail')?.querySelector('.tg-ctx-badge.is-danger')?.textContent.includes('RESPONSE_TOO_LARGE'));
  const errBadges = container.querySelector('.tg-ctx-step-detail').querySelectorAll('.tg-ctx-badge.is-danger').filter((el) => el.textContent.includes('RESPONSE_TOO_LARGE'));
  assert.equal(errBadges.length, 1);
  assert.ok(container.textContent.includes('摘要正文保留内容'), '加载完整全文失败时不得清空已缓存摘要正文');
  assert.equal(container.querySelectorAll('button').find((b) => b.textContent === '加载完整全文').disabled, false);

  handle.unmount();
});

test('Minor-2: 同会话补齐 workspaceRoot 仅轻量刷新头栏、不增发 RPC 且保留展开步骤与筛选态', async () => {
  const { mountSessionContextView } = await loadCompiledContextModule();
  const { container } = createMockDom();
  let sessionCallCount = 0;

  const handle = mountSessionContextView(container, {
    conversationId: 'conv-minor-2',
    callHost: async (method, params) => {
      if (method === 'insights.session') {
        sessionCallCount += 1;
        const fx = buildContextSessionFixture(params.conversationId, 'turn');
        fx.meta.workspaceName = '';
        fx.meta.workspacePath = '';
        return fx;
      }
      if (method === 'insights.stepDetail') {
        return {
          schemaVersion: 1,
          found: true,
          conversationId: params.conversationId,
          stepIndex: params.stepIndex,
          stepType: 'PLANNER_RESPONSE',
          category: 'answer',
          role: 'assistant',
          status: 'DONE',
          tsMs: null,
          durationMs: 120,
          model: 'gemini-4-neon',
          text: '已展开步骤正文',
          thinking: '',
          toolCalls: [],
          toolOutput: '',
          media: [],
          truncated: false,
          source: 'transcript',
          tokens: { inputTokens: 100, cacheReadTokens: 0, outputTokens: 20, thinkingTokens: 0, answerTokens: 20, estimatedTokens: 120 }
        };
      }
      return {};
    }
  });

  await waitFor(() => sessionCallCount === 1 && container.querySelector('.tg-ctx-cat-group'));

  // 展开步骤 #1 并切到 Thinking 筛选态
  const step1Row = container.querySelectorAll('.tg-ctx-step-row').find((r) => r.querySelector('.tg-ctx-step-idx')?.textContent === '#1');
  step1Row.querySelector('.tg-ctx-step-head').click();
  await waitFor(() => container.textContent.includes('已展开步骤正文'));

  const thinkingPill = container.querySelectorAll('.tg-ctx-pill').find((b) => b.textContent === 'Thinking');
  thinkingPill.click();
  assert.equal(container.querySelector('.tg-ctx-browser-toolbar').querySelector('.tg-ctx-pill.is-active')?.textContent, 'Thinking');
  assert.equal(container.textContent.includes('D:/Late/Workspace'), false);

  // 延迟解析出同会话 workspaceRoot
  handle.setConversation('conv-minor-2', 'D:/Late/Workspace');
  await new Promise((r) => setTimeout(r, 30));

  assert.equal(sessionCallCount, 1, '同会话补齐 workspaceRoot 不得重发 insights.session RPC');
  assert.ok(container.querySelector('.tg-ctx-header')?.textContent.includes('D:/Late/Workspace'));
  assert.ok(container.textContent.includes('已展开步骤正文'), '已展开步骤必须原样保留');
  assert.equal(container.querySelector('.tg-ctx-browser-toolbar').querySelector('.tg-ctx-pill.is-active')?.textContent, 'Thinking', '当前筛选态必须保留');

  handle.unmount();
});
