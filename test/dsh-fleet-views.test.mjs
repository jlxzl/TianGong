/**
 * 天工 DSH 编队面板新增视图门禁（C06：运行状态 + 消息流）
 *
 * 覆盖：
 * 1. `normalizeAgentStatus` / `statusText`：只认 running / idle，其余一律「状态未知（宿主未报告）」；
 * 2. `coerceTimestamp`：毫秒、秒、数字串、ISO 串、`{ at }` 对象都认，非法值一律 null 不猜；
 * 3. `collectMessageStream`：按时间倒序、没有时间字段时 `available:false`、渲染上限与省略计数，
 *    不把 `createdAt` 冒充「最近活动」；
 * 4. `client/fleet-board.js` 用与 `scripts/build-dsh.mjs` 相同的 esbuild 参数构建通过，
 *    产物含「运行状态」「消息流」「宿主未提供消息流字段」文案、无危险 DOM/emoji、只 require 宿主 react；
 * 5. 用 React.createElement 桩渲染 `renderFleetBoard`：状态文字与圆点齐全、
 *    消息流缺字段与有字段两种分支都不抛错、`supported:false` 不影响空白态口径。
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

function makeReactStub() {
  const createElement = (type, props, ...children) => {
    const normalized = { ...(props || {}) };
    if (children.length > 0) normalized.children = children.length === 1 ? children[0] : children;
    return { type, props: normalized, children };
  };
  return {
    default: { createElement },
    createElement,
    useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (initial) => ({ current: initial })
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

/** 收集所有「带 background 样式」的内联元素：状态圆点就是这个形状。 */
function collectDotStyles(node, out = []) {
  if (node === null || node === undefined || node === false || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) collectDotStyles(child, out);
    return out;
  }
  if (typeof node.type === 'function') {
    collectDotStyles(node.type(node.props), out);
    return out;
  }
  const style = node.props && node.props.style;
  if (style && style.borderRadius === '50%' && typeof style.background === 'string') {
    out.push(style.background);
  }
  if (node.children !== undefined) collectDotStyles(node.children, out);
  return out;
}

/**
 * 按宿主模块表约定物化产物，只给宿主提供的 `require`（react）。
 * 与 scripts/build-dsh.mjs 一致：产物是惰性 CJS，factory 内先补 module/exports。
 */
async function loadBoard() {
  const result = await esbuild.build({
    ...CLIENT_BUILD_OPTIONS,
    entryPoints: [join(clientDir, 'fleet-board.js')]
  });
  assert.equal(result.errors.length, 0, `编队面板构建失败：${result.errors.map((error) => error.text).join('; ')}`);
  const body = result.outputFiles[0].text;
  let registered = null;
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
    fetch: async () => {
      throw new Error('测试不应发起真实请求');
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(wrapped, sandbox, { filename: 'fleet-board.js' });
  assert.ok(registered, '产物必须调用 window.__ModuleLoader__.load');
  const exported = registered.factory((specifier) => {
    if (specifier === 'react') return makeReactStub();
    throw new Error(`客户端产物请求了宿主未提供的模块：${specifier}`);
  });
  return { body, exported };
}

/* ------------------------------ 合成快照 ------------------------------ */

function agentSpec(spec = {}) {
  return {
    sessionId: spec.sessionId || 'lead',
    name: spec.name === undefined ? 'lead' : spec.name,
    parentSessionId: spec.parentSessionId === undefined ? null : spec.parentSessionId,
    cwd: spec.cwd === undefined ? 'D:/work/one' : spec.cwd,
    preset: spec.preset === undefined ? 'standard' : spec.preset,
    status: spec.status === undefined ? 'running' : spec.status,
    model: spec.model === undefined ? { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: null } : spec.model,
    origin: null,
    delegationDepth: null,
    createdAt: spec.createdAt === undefined ? 1700000000000 : spec.createdAt,
    lineage: spec.lineage === undefined ? null : spec.lineage,
    ...(spec.extra || {})
  };
}

function snapshot(overrides = {}) {
  return {
    supported: true,
    collectedAt: 1700000000000,
    agents: [],
    tasks: [],
    tree: [],
    reasons: [],
    ...overrides
  };
}

/* ------------------------------ 构建与产物 ------------------------------ */

test('客户端构建：同参数通过，运行状态与消息流文案齐全，无危险 DOM 与 emoji', async () => {
  const { body } = await loadBoard();
  assertCleanText('编队面板构建产物', body);
  assert.ok(!DANGEROUS_DOM.test(body), '产物不应包含 innerHTML/outerHTML/insertAdjacentHTML');
  for (const text of ['运行状态', '消息流', '宿主未提供消息流字段', '宿主未报告', 'lastActivity', '时间未记录']) {
    assert.ok(body.includes(text), `产物必须包含新视图文案「${text}」`);
  }
  const specifiers = [...body.matchAll(/require\(\s*"([^"]+)"\s*\)/g)].map((match) => match[1]);
  assert.ok(specifiers.length > 0, '产物至少应请求一次宿主模块');
  for (const specifier of specifiers) {
    assert.equal(specifier, 'react', `产物只应请求 react，实际还请求了 ${specifier}`);
  }
  assert.ok(!/react\.production|react-dom\.production/.test(body), '产物不应内联 React 实现');
});

/* ------------------------------ 运行状态纯函数 ------------------------------ */

test('运行状态：只认 running / idle，其余一律「状态未知（宿主未报告）」', async () => {
  const { exported } = await loadBoard();
  assert.equal(exported.normalizeAgentStatus('running'), 'running');
  assert.equal(exported.normalizeAgentStatus('idle'), 'idle');
  assert.equal(exported.normalizeAgentStatus('unknown'), 'unknown');
  assert.equal(exported.normalizeAgentStatus('paused'), 'unknown', '未知生命周期状态不能猜成 idle');
  assert.equal(exported.normalizeAgentStatus(undefined), 'unknown');
  assert.equal(exported.normalizeAgentStatus(null), 'unknown');
  assert.equal(exported.normalizeAgentStatus(1), 'unknown');

  assert.equal(exported.statusText('running'), '运行中');
  assert.equal(exported.statusText('idle'), '空闲');
  assert.equal(exported.statusText('unknown'), '状态未知（宿主未报告）');
  assert.match(exported.statusText(undefined), /宿主未报告/);
});

/* ------------------------------ 时间归一化 ------------------------------ */

test('时间归一化：毫秒 / 秒 / 数字串 / ISO 串 / { at } 对象都认，非法值不猜', async () => {
  const { exported } = await loadBoard();
  assert.equal(exported.coerceTimestamp(1700000000000), 1700000000000);
  assert.equal(exported.coerceTimestamp(1700000000), 1700000000000, '小于 1e12 的数字按 Unix 秒处理');
  assert.equal(exported.coerceTimestamp('1700000000000'), 1700000000000);
  assert.equal(exported.coerceTimestamp('2023-11-14T22:13:20.000Z'), 1700000000000);
  assert.equal(exported.coerceTimestamp({ at: 1700000000000 }), 1700000000000);
  assert.equal(exported.coerceTimestamp({ time: '2023-11-14T22:13:20.000Z' }), 1700000000000);
  assert.equal(exported.coerceTimestamp({ timestamp: 1700000000 }), 1700000000000);

  assert.equal(exported.coerceTimestamp(null), null);
  assert.equal(exported.coerceTimestamp(undefined), null);
  assert.equal(exported.coerceTimestamp(0), null);
  assert.equal(exported.coerceTimestamp(-1), null);
  assert.equal(exported.coerceTimestamp(''), null);
  assert.equal(exported.coerceTimestamp('不是时间'), null);
  assert.equal(exported.coerceTimestamp([1, 2]), null, '数组不猜');
  assert.equal(exported.coerceTimestamp({ foo: 1 }), null, '只认 at / time / timestamp');
});

/* ------------------------------ 消息流纯函数 ------------------------------ */

test('消息流：宿主没有时间字段时 available:false，绝不编造时间', async () => {
  const { exported } = await loadBoard();
  const stream = exported.collectMessageStream([
    agentSpec({ sessionId: 'lead', status: 'running', createdAt: 1700000000000 }),
    agentSpec({ sessionId: 'child', status: 'idle', preset: null, model: null, cwd: null })
  ]);
  assert.equal(stream.available, false, '只有 createdAt 时不能说「有消息流」');
  assert.equal(stream.items.length, 2);
  assert.equal(stream.items[0].at, null, '没有时间字段时 at 必须是 null，不能拿 createdAt 顶替');
  assert.ok(stream.missingFields.includes('lastActivity'), '要说明缺哪些字段');
  assert.ok(stream.missingFields.includes('lastActivityAt'));
  assert.equal(stream.omitted, 0);
});

test('消息流：有时间字段时按时间倒序、字段名原样保留、上限可截断', async () => {
  const { exported } = await loadBoard();
  const stream = exported.collectMessageStream([
    agentSpec({ sessionId: 'a', name: 'lead/a', status: 'idle', extra: { lastActivity: 1700000005000 } }),
    agentSpec({ sessionId: 'b', name: 'lead/b', status: 'running', extra: { lastActivity: '2023-11-14T22:13:20.000Z' } }),
    agentSpec({ sessionId: 'c', name: 'lead/c', status: 'unknown', extra: { lastActivityAt: 1700000000 } }),
    agentSpec({ sessionId: 'd', name: 'lead/d', status: 'running' })
  ]);
  assert.equal(stream.available, true);
  assert.equal(stream.total, 4);
  assert.equal(stream.items[0].sessionId, 'a', '最新的排在最前');
  assert.equal(stream.items[0].at, 1700000005000);
  assert.equal(stream.items[0].field, 'lastActivity');
  assert.equal(stream.items[1].sessionId, 'b');
  assert.equal(stream.items[1].at, 1700000000000);
  assert.equal(stream.items[2].sessionId, 'c');
  assert.equal(stream.items[2].field, 'lastActivityAt', '字段名按实际命中的写');
  assert.equal(stream.items[3].sessionId, 'd');
  assert.equal(stream.items[3].at, null, '没有时间的代理排在末尾，而不是被丢掉');

  const limited = exported.collectMessageStream([
    agentSpec({ sessionId: 'a', extra: { lastActivity: 1700000005000 } }),
    agentSpec({ sessionId: 'b', extra: { lastActivity: 1700000004000 } }),
    agentSpec({ sessionId: 'c', extra: { lastActivity: 1700000003000 } })
  ], { limit: 2 });
  assert.equal(limited.items.length, 2);
  assert.equal(limited.total, 3);
  assert.equal(limited.omitted, 1, '要能说出省略了多少条');

  // 非对象与空数组不抛错
  const empty = exported.collectMessageStream(undefined);
  assert.equal(empty.available, false);
  assert.equal(empty.items.length, 0);
});

/* ------------------------------ 渲染 ------------------------------ */

test('渲染：运行状态列出每个代理的状态文字与圆点，unknown 写「宿主未报告」', async () => {
  const { exported } = await loadBoard();
  const rendered = exported.renderFleetBoard({
    state: {
      loading: false,
      error: null,
      fetchedAt: 1700000000000,
      data: snapshot({
        agents: [
          agentSpec({ sessionId: 'lead', name: 'lead', status: 'running' }),
          agentSpec({ sessionId: 'child', name: 'lead/child', status: 'idle', preset: null, model: null, cwd: null }),
          agentSpec({ sessionId: 'grand', name: 'lead/grand', status: 'unknown', preset: null, model: null, cwd: null })
        ],
        tree: [{ sessionId: 'lead', depth: 0, externalParentId: null, children: [] }]
      })
    }
  });
  const renderedText = textOf(rendered);
  assert.match(renderedText, /运行状态（3 个在线代理）/);
  assert.match(renderedText, /运行中 1 ｜ 空闲 1 ｜ 未报告 1/);
  assert.match(renderedText, /状态未知（宿主未报告）/);

  const dots = collectDotStyles(rendered);
  assert.ok(dots.length >= 3, '每个代理都要有一个状态圆点');
  assert.ok(dots.includes('var(--dsw-alias-state-success-primary)'), '运行中用成功色');
  assert.ok(dots.includes('var(--dsw-alias-label-secondary)'), '空闲用次要文字色');
  assert.ok(dots.includes('var(--dsw-alias-border-l2)'), '未报告用中性描边色');
  for (const color of dots) {
    assert.ok(color.startsWith('var(--dsw-alias-'), `圆点只应使用主题变量，实际 ${color}`);
  }
});

test('渲染：宿主未提供消息流字段时整块说明，不编造时间', async () => {
  const { exported } = await loadBoard();
  const rendered = exported.renderFleetBoard({
    state: {
      loading: false,
      error: null,
      fetchedAt: 1700000000000,
      data: snapshot({
        agents: [agentSpec({ sessionId: 'lead', status: 'running', createdAt: 1700000000000 })],
        tree: [{ sessionId: 'lead', depth: 0, externalParentId: null, children: [] }]
      })
    }
  });
  const renderedText = textOf(rendered);
  assert.match(renderedText, /宿主未提供消息流字段/);
  assert.match(renderedText, /lastActivity/, '要列出缺失的字段名');
  assert.match(renderedText, /不编造时间/);
  assert.doesNotMatch(renderedText, /时间未记录/, '缺字段时不应渲染任何时间行');
  // createdAt 不是活动时间，消息流里不能出现该代理的创建时间
  assert.doesNotMatch(renderedText, /字段 lastActivity/, '缺字段时不应出现任何带字段名的活动行');
});

test('渲染：宿主补充了活动时间时按时间倒序渲染，缺时间的行写「时间未记录」', async () => {
  const { exported } = await loadBoard();
  const rendered = exported.renderFleetBoard({
    state: {
      loading: false,
      error: null,
      fetchedAt: 1700000000000,
      data: snapshot({
        agents: [
          agentSpec({ sessionId: 'older', name: 'lead/older', status: 'idle', extra: { lastActivity: 1700000001000 } }),
          agentSpec({ sessionId: 'newer', name: 'lead/newer', status: 'running', extra: { lastActivity: 1700000009000 } }),
          agentSpec({ sessionId: 'silent', name: 'lead/silent', status: 'unknown', preset: null, model: null, cwd: null })
        ],
        tree: [{ sessionId: 'newer', depth: 0, externalParentId: null, children: [] }]
      })
    }
  });
  const renderedText = textOf(rendered);
  assert.doesNotMatch(renderedText, /宿主未提供消息流字段/, '有活动时间时不应显示缺字段提示');
  assert.match(renderedText, /lead\/newer/, '最新活动的代理要出现');
  assert.match(renderedText, /字段 lastActivity/, '要标出用的是哪个时间字段');
  assert.match(renderedText, /时间未记录/, '没有活动时间的代理排在末尾并写明');
  // 只看消息流那一段的相对顺序（代理树里也会出现代理名，不能直接用 indexOf）
  const streamStart = renderedText.indexOf('消息流（按最近活动倒序）');
  assert.ok(streamStart >= 0, '消息流区块必须存在');
  const streamText = renderedText.slice(streamStart);
  const newerIndex = streamText.indexOf('lead/newer');
  const olderIndex = streamText.indexOf('lead/older');
  assert.ok(newerIndex >= 0 && olderIndex > newerIndex, '倒序：较新的在前');
  assert.ok(streamText.indexOf('lead/silent') > olderIndex, '没有活动时间的排在最后');
});

test('渲染：空编队与 supported:false 仍走原有空态口径，运行状态不冒充「没有代理在跑」', async () => {
  const { exported } = await loadBoard();

  const unavailable = textOf(exported.renderFleetBoard({
    state: { loading: false, error: null, fetchedAt: 1, data: snapshot({ supported: false, reasons: [{ code: 'AGENTS_SERVICE_MISSING', scope: 'agents', message: '宿主机没有 agents 服务' }] }) }
  }));
  assert.match(unavailable, /编队数据不可用/);
  assert.match(unavailable, /运行状态不可读/, '不可用时不能把读不到当成没有代理在跑');
  assert.doesNotMatch(unavailable, /没有在线代理，因此没有运行状态可显示/);

  const empty = textOf(exported.renderFleetBoard({
    state: { loading: false, error: null, fetchedAt: 1, data: snapshot() }
  }));
  assert.match(empty, /没有编队/);
  assert.match(empty, /没有在线代理，因此没有运行状态可显示/);
  assert.match(empty, /宿主未提供消息流字段/, '空编队时消息流同样只说明缺字段');
});

/* ------------------------------ 源码约束 ------------------------------ */

test('源码：只用 --dsw-alias-* 主题变量、不直接 fetch、无危险 DOM 与 emoji', () => {
  const source = readFileSync(join(clientDir, 'fleet-board.js'), 'utf8');
  assertCleanText('src/hosts/dsh/client/fleet-board.js', source);
  assert.ok(!DANGEROUS_DOM.test(source.replace(/\/\*[\s\S]*?\*\//g, '')), '面板代码不应使用危险 DOM API');
  assert.ok(!/\bfetch\s*\(/.test(source), '面板不应直接调用 fetch，应复用 api.js');
  assert.match(source, /from '\.\/api\.js'/, '面板必须从 ./api.js 引入共享封装');
  const fragments = source.match(/var\(--[a-z0-9-]+\)/g) || [];
  for (const fragment of fragments) {
    assert.match(fragment, /var\(--dsw-alias-[a-z0-9-]+\)/, `面板引用了非主题变量 ${fragment}`);
  }
  assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(source), '面板不应写死十六进制颜色');
  assert.ok(!/\brgba?\(/.test(source), '面板不应写死 rgb/rgba 颜色');
  assert.match(source, /export function collectMessageStream/, '必须导出消息流纯函数');
  assert.match(source, /export function coerceTimestamp/, '必须导出时间归一化纯函数');
  assert.match(source, /export function statusText/, '必须导出状态文字纯函数');
  assert.ok(source.includes('宿主未提供消息流字段'), '缺字段文案必须写在源码里');
  assert.ok(source.includes('宿主未报告'), 'unknown 文案必须写在源码里');
});
