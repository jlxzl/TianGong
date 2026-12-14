/**
 * 天工 DSH 上下文浏览器三视图门禁（C04 界面侧：列表 / JSON 树 / 原文）
 *
 * 覆盖：
 * 1. `buildJsonTree` 的截断口径：深度上限 6、单节点最多 40 个子项、超限节点写明「已截断，共 N 项」，
 *    标量长值另行截断并标字符数；
 * 2. `buildRawJsonText` 的原文上限：默认 20 万字符，超限只保留前 N 个字符并给出省略字符数，
 *    循环引用不抛错；
 * 3. `client/context-panel.js` 用与 `scripts/build-dsh.mjs` 相同的 esbuild 参数构建通过，
 *    产物含三视图文案、无危险 DOM、无 emoji、只 require 宿主 react；
 * 4. 用 React.createElement 桩渲染：三视图切换复用同一份数据（不发请求）、JSON 树可折叠、
 *    `supported:false` / `found:false` 只显示原因不显示视图、截断提示可见。
 *
 * 全部使用合成数据与假 React，不启动宿主、不读写真实会话与真实天工目录。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as esbuild from 'esbuild';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const clientDir = join(rootDir, 'src', 'hosts', 'dsh', 'client');
const rootMeta = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));

/** 与 scripts/build-dsh.mjs 完全一致的客户端构建参数（只把 write 换成 false 以便直接读产物）。 */
const CLIENT_BUILD_OPTIONS = {
  bundle: true,
  platform: 'neutral',
  format: 'cjs',
  target: 'es2022',
  packages: 'bundle',
  external: ['react', 'react-dom', 'react/jsx-runtime'],
  define: { __TIANGONG_VERSION__: JSON.stringify(rootMeta.version) },
  write: false,
  minify: true,
  charset: 'utf8',
  logLevel: 'silent'
};

const DANGEROUS_DOM = /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/;
const EMOJI = /\p{Extended_Pictographic}/u;

function assertCleanText(name, text) {
  assert.ok(!/\uFEFF/.test(text), `${name} 不应包含 UTF-8 BOM`);
  assert.ok(!EMOJI.test(text), `${name} 不应包含 emoji`);
}

/* ------------------------------ 假 React ------------------------------ */

/**
 * 最小 React 替身：createElement 产出可遍历的普通对象；`useState` 返回初始值并记录
 * 写在哪个 setter 上，测试可以据此确认「切换视图只改视图状态」。
 */
function makeReactStub() {
  const createElement = (type, props, ...children) => {
    const normalized = { ...(props || {}) };
    if (children.length > 0) normalized.children = children.length === 1 ? children[0] : children;
    return { type, props: normalized, children };
  };
  const setters = [];
  return {
    default: { createElement },
    createElement,
    useState(initial) {
      const value = typeof initial === 'function' ? initial() : initial;
      const setter = (next) => { setters.push({ value, next }); };
      return [value, setter];
    },
    useEffect() {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (initial) => ({ current: initial }),
    __setters: setters
  };
}

/** 把 createElement 产物摊平成纯文本。 */
function collectText(node, out = []) {
  if (node === null || node === undefined || node === false || node === true) return out;
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, out);
    return out;
  }
  if (typeof node === 'object') {
    if (typeof node.type === 'function') {
      collectText(node.type(node.props), out);
      return out;
    }
    if (node.children !== undefined) collectText(node.children, out);
  }
  return out;
}

function textOf(node) {
  return collectText(node).join(' ');
}

/** 深度优先收集所有 tag 相同的元素节点。 */
function collectByTag(node, tag, out = []) {
  if (node === null || node === undefined || node === false || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectByTag(child, tag, out);
    return out;
  }
  if (node.type === tag) out.push(node);
  if (typeof node.type === 'function') {
    collectByTag(node.type(node.props), tag, out);
    return out;
  }
  if (node.children !== undefined) collectByTag(node.children, tag, out);
  return out;
}

/** 收集所有 button 元素（ActionButton 渲染成 button）。 */
function collectButtons(node, out = []) {
  return collectByTag(node, 'button', out);
}

/** 按按钮文字找一个按钮节点。 */
function buttonByLabel(node, label) {
  const buttons = collectButtons(node);
  const found = buttons.find((button) => textOf(button) === label);
  assert.ok(found, `找不到按钮「${label}」，实际按钮为：${buttons.map((button) => textOf(button)).join(' / ')}`);
  return found;
}

/**
 * 按宿主模块表约定物化产物：`window.__ModuleLoader__.load({ factory })`，
 * 只给宿主提供的 `require`（react），其余模块一律拒绝；fetch 会记录调用次数。
 */
async function loadPanel() {
  const result = await esbuild.build({
    ...CLIENT_BUILD_OPTIONS,
    entryPoints: [join(clientDir, 'context-panel.js')]
  });
  assert.equal(result.errors.length, 0, `面板构建失败：${result.errors.map((error) => error.text).join('; ')}`);
  const body = result.outputFiles[0].text;
  const stub = makeReactStub();
  let registered = null;
  const fetchCalls = [];
  const wrapped = [
    'window.__ModuleLoader__.load({',
    '  id: "@tiangong/dsh",',
    '  factory(require) {',
    '    var module = { exports: {} };',
    '    var exports = module.exports;',
    body,
    '    return module.exports;',
    '  },',
    '});',
    ''
  ].join('\n');
  const sandbox = {
    window: { __ModuleLoader__: { load(registration) { registered = registration; } } },
    console,
    setTimeout,
    clearTimeout,
    Date,
    Set,
    Map,
    Promise,
    AbortController,
    Intl,
    fetch: async (url, init) => {
      fetchCalls.push({ url, init });
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(wrapped, sandbox, { filename: 'context-panel.js' });
  assert.ok(registered, '产物必须调用 window.__ModuleLoader__.load');
  const exported = registered.factory((specifier) => {
    if (specifier === 'react') return stub;
    throw new Error(`客户端产物请求了宿主未提供的模块：${specifier}`);
  });
  return { body, exported, stub, fetchCalls };
}

/* ------------------------------ 合成时间线 ------------------------------ */

/** 与宿主 `context.timeline` 成功形状一致的时间线。 */
function timelineData() {
  return {
    supported: true,
    found: true,
    sessionId: 's1',
    limit: 120,
    totalPoints: 2,
    truncated: false,
    contextWindow: 1000,
    pressure: { pressureTokens: 250, contextWindow: 1000, ratio: 0.25 },
    points: [
      {
        turn: 1, step: 1, model: 'm1', inputTokens: 100, outputTokens: 10, contextTokens: 500, share: 0.5, usageRecorded: true
      },
      {
        turn: 1, step: 2, model: 'm1', inputTokens: 120, outputTokens: 12, contextTokens: 600, share: 0.6, usageRecorded: true
      }
    ],
    compactions: [{ kind: 'summary', at: 1000, shadowedTokens: 50, shadowedCount: 2 }],
    reasons: ['没有 compaction/prune 记录'],
    summary: {
      peakShare: 0.6,
      peakPoint: { turn: 1, step: 2, contextTokens: 600 },
      averageOutput: 11,
      outputSamples: 2,
      compactionCount: 1,
      pruneCount: 0,
      costliestStep: { turn: 1, step: 2, inputTokens: 120 }
    }
  };
}

function readyState(data) {
  return { loading: false, tested: true, requestedId: 's1', data, error: null, fetchedAt: 1700000000000 };
}

/* ------------------------------ 构建与产物 ------------------------------ */

test('客户端构建：同参数通过，三视图文案齐全，无危险 DOM 与 emoji', async () => {
  const { body } = await loadPanel();
  assertCleanText('上下文浏览器构建产物', body);
  assert.ok(!DANGEROUS_DOM.test(body), '产物不应包含 innerHTML/outerHTML/insertAdjacentHTML');
  for (const text of ['视图', '列表', 'JSON 树', '原文', '已截断，共', '深度上限', '超过上限', '切换视图不会重新请求']) {
    assert.ok(body.includes(text), `产物必须包含新视图文案「${text}」`);
  }
  assert.ok(body.includes('readOnly'), '原文视图的 <pre> 必须标为只读');
  const specifiers = [...body.matchAll(/require\(\s*"([^"]+)"\s*\)/g)].map((match) => match[1]);
  assert.ok(specifiers.length > 0, '产物至少应请求一次宿主模块');
  for (const specifier of specifiers) {
    assert.equal(specifier, 'react', `产物只应请求 react，实际还请求了 ${specifier}`);
  }
  assert.ok(!/react\.production|react-dom\.production/.test(body), '产物不应内联 React 实现');
});

/* ------------------------------ JSON 树截断 ------------------------------ */

test('JSON 树：子项超过 40 个只保留前 40 项，节点写明总项数与截断', async () => {
  const { exported } = await loadPanel();
  assert.equal(exported.JSON_TREE_MAX_DEPTH, 6);
  assert.equal(exported.JSON_TREE_MAX_CHILDREN, 40);
  assert.equal(exported.RAW_TEXT_MAX_CHARS, 200000);

  const tree = exported.buildJsonTree({ points: Array.from({ length: 65 }, (_, index) => index) });
  assert.equal(tree.kind, 'object');
  assert.equal(tree.key, '$');
  assert.equal(tree.children.length, 1);
  const points = tree.children[0];
  assert.equal(points.key, 'points');
  assert.equal(points.kind, 'array');
  assert.equal(points.total, 65, 'total 记录原始项数');
  assert.equal(points.children.length, 40, '单节点最多 40 个子项');
  assert.equal(points.truncated, true);
  assert.equal(points.children[0].key, '0');
  assert.equal(points.children[39].key, '39', '保留的是前 40 项');

  // 渲染后的截断提示必须写出「已截断，共 65 项」
  const rendered = textOf(exported.JsonTreeView({ data: { points: Array.from({ length: 65 }, (_, index) => index) } }));
  assert.match(rendered, /已截断，共 65 项/);
  // 截断说明不依赖展开状态：points 默认折叠时也要写明总项数
  assert.match(rendered, /points: 数组 65 项 已截断，共 65 项/);
  assert.match(rendered, /单节点最多 40 个子项/);
});

test('JSON 树：深度超过 6 层不再展开，标量长值截断并标字符数', async () => {
  const { exported } = await loadPanel();

  // 造 10 层嵌套
  let deep = { leaf: 1 };
  for (let index = 0; index < 10; index += 1) deep = { a: deep };
  // 口径：根是深度 1 并展开，逐层展开到深度 6；深度 7 的容器保留节点但不再展开。
  let node = exported.buildJsonTree(deep);
  for (let depth = 1; depth <= 6; depth += 1) {
    assert.equal(node.kind, 'object', `深度 ${depth} 应是对象节点`);
    assert.equal(node.truncated, false, `深度 ${depth}（不超过 6）不应被截断`);
    assert.equal(node.children.length, 1, `深度 ${depth} 应展开出 1 个子节点`);
    node = node.children[0];
  }
  assert.equal(node.kind, 'object');
  assert.equal(node.truncated, true, '深度 7 的容器必须标 truncated');
  assert.equal(node.total, 1, '超深节点仍要给出总项数');
  // 产物跑在 vm 沙箱里，跨 realm 的数组与本地 [] 原型不同，这里按长度断言
  assert.equal(node.children.length, 0, '超深节点不再展开');

  // 未展开的深层节点同样要写明截断，而不是「看起来没有子项」：
  // 逐层展开到底，第 7 层容器是叶子，节点行上要有「已截断，共 N 项（深度上限 6 层，未展开）」
  const deepTree = exported.buildJsonTree(deep);
  assert.equal(deepTree.children[0].children[0].truncated, false, '深度 3 仍应可展开');
  let stopNode = deepTree;
  for (let index = 0; index < 6; index += 1) stopNode = stopNode.children[0];
  assert.equal(stopNode.truncated, true);
  assert.equal(stopNode.children.length, 0);
  // 根展开时深层节点默认折叠：整棵树第一次渲染只显示到第二层，截断说明在展开后出现
  const rootOnly = textOf(exported.JsonTreeView({ data: deep }));
  assert.match(rootOnly, /深度上限 6 层/);
  assert.doesNotMatch(rootOnly, /已截断，共 1 项（深度上限 6 层，未展开）/, '默认折叠时不渲染深层节点');

  // 上限可覆盖：深度 2 时第 3 层就被截断
  const shallow = exported.buildJsonTree({ a: { b: { c: 1 } } }, { maxDepth: 2 });
  const levelTwo = shallow.children[0].children[0];
  assert.equal(levelTwo.key, 'b');
  assert.equal(levelTwo.truncated, true);
  assert.equal(levelTwo.total, 1);

  // 标量长值：超过 400 字符时截断并标总字符数
  const long = exported.buildJsonTree({ note: 'x'.repeat(1200) });
  const leaf = long.children[0];
  assert.equal(leaf.kind, 'string');
  assert.equal(leaf.valueTruncated, true);
  assert.ok(leaf.text.includes('字符'), '长值要写明总字符数');
  assert.ok(leaf.text.length < 1200, '长值必须真的被截断');

  // 边界：undefined 返回 null，null 是叶子，不抛错
  assert.equal(exported.buildJsonTree(undefined), null);
  assert.equal(exported.buildJsonTree(null).kind, 'null');
});

/* ------------------------------ 原文上限 ------------------------------ */

test('原文：默认 20 万字符上限，超限只保留前 N 个字符并给出省略字符数', async () => {
  const { exported } = await loadPanel();
  const big = { rows: Array.from({ length: 6000 }, (_, index) => ({ index, note: 'n'.repeat(40) })) };
  const serialized = JSON.stringify(big, null, 2);
  assert.ok(serialized.length > exported.RAW_TEXT_MAX_CHARS, '构造的数据必须超过上限');

  const result = exported.buildRawJsonText(big);
  assert.equal(result.truncated, true);
  assert.equal(result.text.length, exported.RAW_TEXT_MAX_CHARS, '只保留前 20 万字符');
  assert.equal(result.total, serialized.length);
  assert.equal(result.remaining, serialized.length - exported.RAW_TEXT_MAX_CHARS);
  assert.equal(result.text, serialized.slice(0, exported.RAW_TEXT_MAX_CHARS), '原文原样截断，不改写内容');
  assert.equal(result.error, null);

  const small = exported.buildRawJsonText({ ok: true });
  assert.equal(small.truncated, false);
  assert.equal(small.remaining, 0);
  assert.equal(small.text, JSON.stringify({ ok: true }, null, 2));

  // 小样本核对自定义上限
  const tiny = exported.buildRawJsonText({ a: 'b'.repeat(100) }, 10);
  assert.equal(tiny.truncated, true);
  assert.equal(tiny.text.length, 10);
  assert.equal(tiny.remaining, tiny.total - 10);

  // 循环引用不抛错，改为一句说明
  const cyclic = { a: 1 };
  cyclic.self = cyclic;
  const broken = exported.buildRawJsonText(cyclic);
  assert.equal(broken.truncated, false);
  assert.ok(broken.error, '循环引用要给出 error');
  assert.match(broken.text, /无法序列化为 JSON/);

  // 渲染后的原文超限提示
  const huge = textOf(exported.RawJsonView({ data: { blob: 'z'.repeat(300000) } }));
  assert.match(huge, /超过上限 200,000/);
  assert.match(huge, /已省略末尾/);
});

/* ------------------------------ 纯视图 ------------------------------ */

test('纯视图：JSON 树与原文直接渲染，键名/值可读、<pre> 只读', async () => {
  const { exported } = await loadPanel();

  const treeText = textOf(exported.JsonTreeView({ data: timelineData() }));
  assert.match(treeText, /深度上限 6 层/);
  assert.match(treeText, /points:/, '键名要显示出来');
  assert.match(treeText, /数组 2 项/, '数组节点头要写明项数');
  assert.ok(collectButtons(exported.JsonTreeView({ data: timelineData() })).length > 0, '可折叠节点要有按钮');

  const raw = exported.RawJsonView({ data: timelineData() });
  const pres = collectByTag(raw, 'pre');
  assert.equal(pres.length, 1, '原文视图必须是一个 <pre>');
  assert.equal(pres[0].props.readOnly, true, '<pre> 必须只读');
  const rawText = textOf(raw);
  assert.ok(rawText.includes('"supported": true'), '<pre> 里应是 JSON.stringify(…, null, 2) 的原文');
  assert.doesNotMatch(rawText, /超过上限/, '未超限时不应出现截断提示');
});

/**
 * 三视图共用同一份数据：用 ContextResultView 传同一 state、只换 view，
 * 断言每次都渲染出对应视图、且视图之间互斥。
 */
test('三视图：同一份数据切换，各自渲染对应视图且互斥', async () => {
  const { exported, fetchCalls } = await loadPanel();
  const state = readyState(timelineData());
  const render = (view) => exported.ContextResultView({ state, view, mode: 'step' });

  const listText = textOf(render(exported.VIEW_LIST));
  assert.match(listText, /用量点（按步，最新在前）/);
  assert.match(listText, /压缩标记/);
  assert.doesNotMatch(listText, /JSON 树，可折叠/);
  assert.doesNotMatch(listText, /原文 JSON/);

  const treeText = textOf(render(exported.VIEW_JSON_TREE));
  assert.match(treeText, /时间线数据（JSON 树，可折叠）/);
  assert.match(treeText, /points:/);
  assert.doesNotMatch(treeText, /用量点（/, 'JSON 树视图不应同时渲染用量点列表');
  assert.doesNotMatch(treeText, /压缩标记/);

  const rawText = textOf(render(exported.VIEW_RAW_JSON));
  assert.match(rawText, /时间线数据（原文 JSON）/);
  assert.ok(rawText.includes('"pressure"'), '原文视图应包含完整时间线 JSON');
  assert.doesNotMatch(rawText, /用量点（/);

  assert.equal(fetchCalls.length, 0, '三视图渲染不应发起任何请求（共用同一份 state.data）');

  // 列表视图仍然尊重粒度：按轮聚合
  const turnText = textOf(exported.ContextResultView({ state, view: exported.VIEW_LIST, mode: 'turn' }));
  assert.match(turnText, /用量点（按轮，最新在前）/);
});

test('ContextPanel：三视图按钮齐全，点击切视图只写视图状态', async () => {
  const { exported, stub } = await loadPanel();
  // 产物跑在 vm 沙箱里，跨 realm 的数组不能直接 deepEqual，这里只比较内容
  assert.equal(exported.VIEW_OPTIONS.map((option) => option.label).join(','), '列表,JSON 树,原文');
  assert.equal(exported.VIEW_LIST, 'list');
  assert.equal(exported.VIEW_JSON_TREE, 'tree');
  assert.equal(exported.VIEW_RAW_JSON, 'raw');

  const panel = exported.ContextPanel({});
  const panelText = textOf(panel);
  assert.match(panelText, /上下文浏览器/);
  assert.match(panelText, /输入会话编号后读取/);
  for (const label of ['列表', 'JSON 树', '原文', '按步', '按轮']) {
    assert.ok(buttonByLabel(panel, label), `缺少视图/粒度按钮「${label}」`);
  }

  // 点「JSON 树」只会把视图状态写成 'tree'，不会触发读取
  const before = stub.__setters.length;
  buttonByLabel(panel, 'JSON 树').props.onClick();
  const writes = stub.__setters.slice(before).map((entry) => entry.next);
  assert.equal(writes.length, 1, '切换视图只应写一次状态');
  assert.equal(writes[0], exported.VIEW_JSON_TREE, '写入的就是 JSON 树视图');

  // 点「原文」同理
  buttonByLabel(panel, '原文').props.onClick();
  const rawWrites = stub.__setters.slice(before).map((entry) => entry.next);
  assert.equal(rawWrites.length, 2);
  assert.equal(rawWrites[1], exported.VIEW_RAW_JSON, '第二次写入的是原文视图');
});

test('JSON 树可折叠：点节点按钮只切换该节点，数据不变', async () => {
  const { exported } = await loadPanel();
  const view = exported.JsonTreeView({ data: timelineData() });
  const toggle = buttonByLabel(view, '展开');
  assert.equal(typeof toggle.props.onClick, 'function', '折叠按钮必须可点');
  assert.doesNotThrow(() => { toggle.props.onClick(); });
  // 「展开」只出现在未展开的节点上；根节点默认展开（按钮文字是「收起」）
  assert.ok(buttonByLabel(view, '收起'), '根节点默认展开');
});

/* ------------------------------ 不可用分支 ------------------------------ */

test('supported:false / found:false：只显示原因，不渲染任何视图内容', async () => {
  const { exported } = await loadPanel();

  const unsupported = textOf(exported.ContextResultView({
    state: readyState({ supported: false, found: false, reasons: ['宿主机没有 sessionQuery 服务'], points: [], compactions: [] }),
    view: exported.VIEW_JSON_TREE,
    mode: 'step'
  }));
  assert.match(unsupported, /当前宿主没有提供上下文时间线/);
  assert.match(unsupported, /sessionQuery/, '宿主给的原因要原样显示');
  assert.doesNotMatch(unsupported, /用量点（/, '不可用时不得渲染用量点列表');
  assert.doesNotMatch(unsupported, /JSON 树，可折叠/, '不可用时不得渲染 JSON 树视图');
  assert.doesNotMatch(unsupported, /原文 JSON/, '不可用时不得渲染原文视图');
  assert.doesNotMatch(unsupported, /{"supported"/, '不可用时不得渲染原文 JSON');

  const notFound = textOf(exported.ContextResultView({
    state: readyState({ supported: true, found: false, reasons: ['读取不到这个会话的事件'], points: [], compactions: [] }),
    view: exported.VIEW_RAW_JSON,
    mode: 'step'
  }));
  assert.match(notFound, /读不到会话/);
  assert.match(notFound, /读取不到这个会话的事件/);
  assert.doesNotMatch(notFound, /用量点（/);
  assert.doesNotMatch(notFound, /JSON 树，可折叠/);
  assert.doesNotMatch(notFound, /原文 JSON/);

  // 错误分支：也不渲染视图
  const failed = textOf(exported.ContextResultView({
    state: {
      loading: false, tested: true, requestedId: 's1', data: null, fetchedAt: 1,
      error: { code: 'TIMEOUT', message: '请求超时（20000 毫秒）' }
    },
    view: exported.VIEW_JSON_TREE,
    mode: 'step'
  }));
  assert.match(failed, /读取上下文时间线失败/);
  assert.doesNotMatch(failed, /JSON 树，可折叠/);
});

/* ------------------------------ 源码约束 ------------------------------ */

test('源码：只用 --dsw-alias-* 主题变量、不直接 fetch、无危险 DOM 与 emoji', () => {
  const source = readFileSync(join(clientDir, 'context-panel.js'), 'utf8');
  assertCleanText('src/hosts/dsh/client/context-panel.js', source);
  assert.ok(!DANGEROUS_DOM.test(source.replace(/\/\*[\s\S]*?\*\//g, '')), '面板代码不应使用危险 DOM API');
  assert.ok(!/\bfetch\s*\(/.test(source), '面板不应直接调用 fetch，应复用 api.js');
  assert.match(source, /from '\.\/api\.js'/, '面板必须从 ./api.js 引入共享封装');
  const fragments = source.match(/var\(--[a-z0-9-]+\)/g) || [];
  for (const fragment of fragments) {
    assert.match(fragment, /var\(--dsw-alias-[a-z0-9-]+\)/, `面板引用了非主题变量 ${fragment}`);
  }
  assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(source), '面板不应写死十六进制颜色');
  assert.ok(!/\brgba?\(/.test(source), '面板不应写死 rgb/rgba 颜色');
  assert.match(source, /export function buildJsonTree/, '必须导出 JSON 树纯函数');
  assert.match(source, /export function buildRawJsonText/, '必须导出原文截断纯函数');
  assert.match(source, /JSON_TREE_MAX_DEPTH = 6/);
  assert.match(source, /JSON_TREE_MAX_CHILDREN = 40/);
  assert.match(source, /RAW_TEXT_MAX_CHARS = 200000/);
});
