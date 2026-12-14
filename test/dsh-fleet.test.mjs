/**
 * 天工 DSH 编队视图（C06）门禁：数据层 + 面板。
 *
 * 覆盖六件事：
 * 1. 正常采集：在线代理字段（会话号、父会话、工作区、预设、运行状态、模型）、任务合并与树形父子；
 * 2. 服务缺失 / 被禁用时的降级：`supported:false` + 明确 `reasons`，且不抛错；
 * 3. 多个代理读到同一条任务时按 id 去重，取更高 revision；
 * 4. 树形父子：父会话不在在线代理里当根、父链成环时兜底补根；
 * 5. 汇总计数：总数 / 运行中 / 阻塞 / 无主；
 * 6. 客户端 `client/fleet-board.js`：与 `scripts/build-dsh.mjs` 同参数构建通过，
 *    无 BOM、无危险 DOM、无 emoji，只从宿主模块表请求 react，并核对空态与不可用分支的文案。
 *
 * 全部使用合成数据；宿主契约（agents / agentPresets / subagents / agentTeams / sessionQuery）
 * 按 cordis_inspect 核实过的形状打桩，不读写真实会话。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import * as esbuild from 'esbuild';

import { collectFleet, collectFleetSnapshot, summarizeFleet } from '../src/hosts/dsh/fleet.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const clientDir = join(rootDir, 'src', 'hosts', 'dsh', 'client');
const rootMeta = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));

/** 与 scripts/build-dsh.mjs 的客户端构建参数逐项一致（只把 write 换成 false）。 */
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
  assert.ok(!DANGEROUS_DOM.test(text.replace(/\/\*[\s\S]*?\*\//g, '')), `${name} 的代码不应使用危险 DOM API`);
}

/* ------------------------------ 宿主服务打桩 ------------------------------ */

/** 活代理：只带服务运行时真实存在的字段（id / session.header / status / model.current）。 */
function makeAgent(spec) {
  const {
    id, parent = null, cwd = null, preset = null, status = 'idle', model = null, createdAt = 1700000000000
  } = spec;
  return {
    id,
    status,
    session: {
      header: {
        id,
        createdAt,
        ...(parent ? { parentSession: parent } : {}),
        ...(cwd ? { cwd } : {}),
        ...(preset ? { agentPreset: preset } : {})
      }
    },
    model: { current: () => model },
    ctx: {}
  };
}

/** agentPresets：按会话头的 agentPreset 返回预设 id（真实实现读的是同一份会话事实）。 */
function makePresets() {
  return {
    presetForSession: (session) => (session && session.header && session.header.agentPreset
      ? String(session.header.agentPreset)
      : null)
  };
}

/** subagents.namesOf：根为 lead，子代理为斜杠路径。 */
function makeSubagents() {
  return {
    namesOf: (agent) => ({ self: agent.id === 'lead' ? 'lead' : `lead/${String(agent.id)}` })
  };
}

/**
 * agentTeams：`isEnabled(caller)` 与 `listTasks(caller)`。
 * 没有登记任务的代理模拟「非团队成员」，listTasks 抛错——按真实契约这是正常情况。
 */
function makeTeams(options = {}) {
  const enabled = typeof options.enabled === 'function' ? options.enabled : () => true;
  const tasksByAgent = options.tasksByAgent || {};
  return {
    isEnabled(agent) {
      return enabled(agent);
    },
    listTasks(agent) {
      if (!Object.prototype.hasOwnProperty.call(tasksByAgent, agent.id)) {
        throw new Error(`不是团队成员：${agent.id}`);
      }
      return tasksByAgent[agent.id];
    }
  };
}

function makeTrace(id, options = {}) {
  const complete = options.complete !== false;
  const ancestors = Array.isArray(options.ancestors) ? options.ancestors : [];
  const record = (sessionId) => ({ header: { id: sessionId }, live: true, persisted: true });
  return {
    target: record(id),
    ancestors,
    descendants: [],
    ...(complete
      ? { complete: true, root: record(options.rootId || id) }
      : { complete: false, unresolvedParentId: options.unresolvedParentId || 'gone' })
  };
}

function makeSessionQuery(traces = {}) {
  return {
    traceSession(id) {
      if (!Object.prototype.hasOwnProperty.call(traces, id)) throw new Error(`会话不存在：${id}`);
      return traces[id];
    }
  };
}

function makeCtx(services = {}) {
  return {
    get(name) {
      return Object.prototype.hasOwnProperty.call(services, name) ? services[name] : undefined;
    }
  };
}

function taskSpec(id, spec = {}) {
  return {
    id,
    revision: spec.revision === undefined ? 1 : spec.revision,
    subject: spec.subject === undefined ? `任务 ${id}` : spec.subject,
    description: spec.description === undefined ? '' : spec.description,
    status: spec.status === undefined ? 'pending' : spec.status,
    blockedBy: spec.blockedBy === undefined ? [] : spec.blockedBy,
    writeScopes: spec.writeScopes === undefined ? [] : spec.writeScopes,
    ready: spec.ready,
    ownerId: spec.ownerId,
    ownerName: spec.ownerName,
    writeScopeWarnings: []
  };
}

/* ------------------------------ 数据层 ------------------------------ */

test('正常采集：代理字段、任务合并与树形父子', async () => {
  const agents = [
    makeAgent({
      id: 'lead',
      cwd: 'D:/work/one',
      preset: 'standard',
      status: 'running',
      model: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }
    }),
    makeAgent({ id: 'child', parent: 'lead', preset: 'coder', status: 'idle' }),
    makeAgent({ id: 'grand', parent: 'child', status: 'paused' })
  ];
  const teams = makeTeams({
    tasksByAgent: {
      lead: [taskSpec('t1', { subject: '接线控制台', ownerName: 'lead' })],
      child: [taskSpec('t2', { subject: '补齐测试', status: 'completed', ownerId: 'sess-x' })]
    }
  });
  const sessionQuery = makeSessionQuery({ lead: makeTrace('lead') });
  const ctx = makeCtx({
    agents: { list: () => agents },
    agentPresets: makePresets(),
    subagents: makeSubagents(),
    agentTeams: teams,
    sessionQuery
  });

  const snapshot = await collectFleet(ctx);
  assert.equal(snapshot.supported, true);
  assert.deepEqual(snapshot.reasons, [], '服务齐全时不应有降级原因');

  assert.equal(snapshot.agents.length, 3);
  const lead = snapshot.agents[0];
  assert.equal(lead.sessionId, 'lead');
  assert.equal(lead.name, 'lead');
  assert.equal(lead.parentSessionId, null);
  assert.equal(lead.cwd, 'D:/work/one');
  assert.equal(lead.preset, 'standard', '预设必须来自 agentPresets.presetForSession');
  assert.equal(lead.status, 'running');
  assert.deepEqual(lead.model, { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' });
  assert.equal(lead.lineage.complete, true, '根代理要补一次会话层级');
  assert.equal(lead.lineage.rootSessionId, 'lead');
  assert.equal(lead.lineage.ancestorCount, 0);
  assert.equal(snapshot.agents[2].status, 'unknown', '未知生命周期状态写 unknown，不猜 idle');
  assert.equal(snapshot.agents[2].model, null);
  assert.equal(snapshot.agents[2].preset, null);

  assert.equal(snapshot.tree.length, 1);
  assert.equal(snapshot.tree[0].sessionId, 'lead');
  assert.equal(snapshot.tree[0].depth, 0);
  assert.equal(snapshot.tree[0].children.length, 1);
  assert.equal(snapshot.tree[0].children[0].sessionId, 'child');
  assert.equal(snapshot.tree[0].children[0].children[0].sessionId, 'grand');
  assert.equal(snapshot.tree[0].children[0].children[0].depth, 2);

  assert.equal(snapshot.tasks.length, 2, '两个代理的任务板要合并');
  const merged = snapshot.tasks.find((task) => task.id === 't1');
  assert.equal(merged.status, 'pending');
  assert.equal(merged.owner, 'lead', '负责人优先用 ownerName');
  assert.equal(merged.revision, 1);
  assert.deepEqual(merged.blockedBy, []);

  const summary = summarizeFleet(snapshot);
  assert.equal(summary.agents, 3);
  assert.equal(summary.running, 1);
  assert.equal(summary.idle, 1);
  assert.equal(summary.unknown, 1);
  assert.equal(summary.tasks, 2);
  assert.equal(summary.roots, 1);
  assert.equal(summary.supported, true);
});

test('服务缺失与禁用：只降级不抛错，reasons 写明是哪一层不可用', async () => {
  const bare = await collectFleet(makeCtx({}));
  assert.equal(bare.supported, false);
  assert.deepEqual(bare.agents, []);
  assert.deepEqual(bare.tasks, []);
  assert.deepEqual(bare.tree, []);
  assert.equal(bare.reasons[0].code, 'AGENTS_SERVICE_MISSING');
  assert.match(bare.reasons[0].message, /不是「没有编队」/);

  const listThrows = await collectFleet(makeCtx({
    agents: { list: () => { throw new Error('registry closed'); } }
  }));
  assert.equal(listThrows.supported, false);
  assert.equal(listThrows.reasons[0].code, 'AGENTS_LIST_FAILED');
  assert.match(listThrows.reasons[0].message, /registry closed/);

  // agentTeams 缺失：代理与树照常给，任务板标注不可读。
  const noTeams = await collectFleet(makeCtx({
    agents: { list: () => [makeAgent({ id: 'lead', status: 'running' })] },
    agentPresets: makePresets(),
    subagents: makeSubagents(),
    sessionQuery: makeSessionQuery({ lead: makeTrace('lead') })
  }));
  assert.equal(noTeams.supported, false);
  assert.equal(noTeams.agents.length, 1, '任务板不可用不应连代理一起丢');
  assert.equal(noTeams.tree.length, 1);
  assert.ok(noTeams.reasons.some((reason) => reason.code === 'AGENT_TEAMS_MISSING'));
  assert.ok(noTeams.reasons.some((reason) => /不是「没有任务」/.test(reason.message)));

  // agentTeams 被禁用：isEnabled 全 false、listTasks 全抛错。
  const disabled = await collectFleet(makeCtx({
    agents: { list: () => [makeAgent({ id: 'lead' })] },
    agentPresets: makePresets(),
    subagents: makeSubagents(),
    agentTeams: makeTeams({ enabled: () => false }),
    sessionQuery: makeSessionQuery({ lead: makeTrace('lead') })
  }));
  assert.equal(disabled.supported, false);
  assert.ok(disabled.reasons.some((reason) => reason.code === 'AGENT_TEAMS_DISABLED'));
  assert.deepEqual(disabled.tasks, []);

  // 没有在线代理但两个服务都在：可用，只是空编队。
  const empty = await collectFleet(makeCtx({
    agents: { list: () => [] },
    agentTeams: makeTeams()
  }));
  assert.equal(empty.supported, true, '服务齐全时「没有代理」不等于服务不可用');
  assert.deepEqual(empty.agents, []);
  assert.deepEqual(empty.tree, []);
  assert.deepEqual(empty.tasks, []);
});

test('任务去重：同 id 取更高 revision，顺序沿用首次出现', async () => {
  const agents = [makeAgent({ id: 'a' }), makeAgent({ id: 'b' })];
  const teams = makeTeams({
    tasksByAgent: {
      a: [
        taskSpec('t1', { revision: 1, subject: '旧标题' }),
        taskSpec('t2', { revision: 1, ownerId: 'sess-a' })
      ],
      b: [
        taskSpec('t1', { revision: 3, subject: '新标题', ownerName: 'dsh-fleet', blockedBy: ['t2'] }),
        taskSpec('t3', { revision: 2, status: 'in_progress' })
      ]
    }
  });
  const ctx = makeCtx({
    agents: { list: () => agents },
    agentPresets: makePresets(),
    subagents: makeSubagents(),
    agentTeams: teams,
    sessionQuery: makeSessionQuery({ a: makeTrace('a'), b: makeTrace('b', { ancestors: [{ header: { id: 'a' }, live: true, persisted: true }] }) })
  });

  const snapshot = await collectFleet(ctx);
  assert.equal(snapshot.supported, true);
  assert.deepEqual(snapshot.tasks.map((task) => task.id), ['t1', 't2', 't3'], '按首次出现顺序合并，不重复');
  const t1 = snapshot.tasks[0];
  assert.equal(t1.revision, 3, '同一条任务取更高 revision');
  assert.equal(t1.subject, '新标题');
  assert.equal(t1.owner, 'dsh-fleet', 'ownerName 优先于 ownerId');
  assert.deepEqual(t1.blockedBy, ['t2']);
  assert.equal(t1.ready, null, '宿主没给 ready 时保持 null，不伪造 true');
  assert.equal(snapshot.agents.length, 2);
});

test('树形父子：外部父会话当根，父链成环兜底补根并记降级', async () => {
  const agents = [
    makeAgent({ id: 'a', createdAt: 100 }),
    makeAgent({ id: 'b', parent: 'a', createdAt: 200 }),
    makeAgent({ id: 'c', parent: 'a', createdAt: 300 }),
    makeAgent({ id: 'd', parent: 'outside', createdAt: 400 }),
    makeAgent({ id: 'f', parent: 'g', createdAt: 500 }),
    makeAgent({ id: 'g', parent: 'f', createdAt: 600 })
  ];
  const ctx = makeCtx({
    agents: { list: () => agents },
    agentPresets: makePresets(),
    subagents: makeSubagents(),
    agentTeams: makeTeams(),
    sessionQuery: makeSessionQuery({
      a: makeTrace('a'),
      d: makeTrace('d', { complete: false, unresolvedParentId: 'outside' })
    })
  });

  const snapshot = await collectFleet(ctx);
  assert.equal(snapshot.tree.length, 3, '两个根 + 一个成环兜底根');
  assert.deepEqual(snapshot.tree.map((node) => node.sessionId), ['a', 'd', 'f']);
  assert.deepEqual(snapshot.tree[0].children.map((node) => node.sessionId), ['b', 'c'], '同层按创建时间排');
  assert.deepEqual(snapshot.tree[0].children.map((node) => node.depth), [1, 1]);
  assert.equal(snapshot.tree[1].externalParentId, 'outside');
  assert.equal(snapshot.tree[1].children.length, 0);
  assert.deepEqual(snapshot.tree[2].children.map((node) => node.sessionId), ['g']);
  assert.ok(snapshot.reasons.some((reason) => reason.code === 'TREE_CYCLE'));

  const d = snapshot.agents.find((agent) => agent.sessionId === 'd');
  assert.deepEqual(d.lineage, {
    complete: false,
    ancestorCount: 0,
    rootSessionId: null,
    unresolvedParentId: 'outside'
  });

  assert.equal(snapshot.agents.find((agent) => agent.sessionId === 'b').lineage, null, '非根代理不逐条读会话层级');
});

test('汇总计数：运行中、阻塞（依赖未完成）与无主', () => {
  const snapshot = {
    supported: true,
    agents: [{ status: 'running' }, { status: 'idle' }, { status: 'unknown' }],
    tree: [{ sessionId: 'lead', children: [] }],
    tasks: [
      taskSpec('t1', { status: 'pending', ready: false }),
      taskSpec('t2', { status: 'pending', blockedBy: ['t1'] }),
      taskSpec('t3', { status: 'in_progress', ready: true, ownerId: 'sess-owner' }),
      taskSpec('t4', { status: 'completed', blockedBy: ['t1'], ownerName: 'someone' }),
      taskSpec('t5', { status: 'pending', blockedBy: ['t4'] })
    ]
  };
  const summary = summarizeFleet(snapshot);
  assert.equal(summary.agents, 3);
  assert.equal(summary.running, 1);
  assert.equal(summary.idle, 1);
  assert.equal(summary.unknown, 1);
  assert.equal(summary.tasks, 5);
  assert.equal(summary.pending, 3);
  assert.equal(summary.inProgress, 1);
  assert.equal(summary.completed, 1);
  assert.equal(summary.blocked, 2, 'ready:false 一条、依赖 t1 未完成一条');
  assert.equal(summary.unowned, 3, 't1 / t2 / t5 都没有负责人');
  assert.equal(summary.roots, 1);

  const empty = summarizeFleet(null);
  assert.equal(empty.supported, false);
  assert.equal(empty.agents, 0);
  assert.equal(empty.blocked, 0);
});

test('快照载荷：附带 summary 与采集时间，供 fleet.snapshot 直接返回', async () => {
  const ctx = makeCtx({
    agents: { list: () => [makeAgent({ id: 'lead', status: 'running' })] },
    agentPresets: makePresets(),
    subagents: makeSubagents(),
    agentTeams: makeTeams({ tasksByAgent: { lead: [taskSpec('t1', { ownerName: 'lead' })] } }),
    sessionQuery: makeSessionQuery({ lead: makeTrace('lead') })
  });
  const payload = await collectFleetSnapshot(ctx);
  assert.equal(payload.supported, true);
  assert.equal(payload.agents.length, 1);
  assert.equal(payload.tasks.length, 1);
  assert.equal(payload.summary.running, 1);
  assert.equal(payload.summary.tasks, 1);
  assert.ok(payload.collectedAt > 0);
});

/* ------------------------------ 客户端面板 ------------------------------ */

/** 最小的 React 替身：提供组件用到的 hooks，createElement 产出可遍历的普通对象。 */
function fakeReact() {
  const createElement = (type, props, ...children) => {
    const normalized = { ...(props || {}) };
    if (children.length > 0) normalized.children = children.length === 1 ? children[0] : children;
    return { type, props: normalized, children };
  };
  return {
    default: { createElement },
    createElement,
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (initial) => ({ current: initial })
  };
}

/** 把 createElement 产物摊平成纯文本，用于断言分支文案。 */
function collectText(node, out = []) {
  if (node === null || node === undefined || node === false) return out;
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

async function buildBoard() {
  const result = await esbuild.build({
    ...CLIENT_BUILD_OPTIONS,
    entryPoints: [join(clientDir, 'fleet-board.js')]
  });
  assert.equal(result.errors.length, 0, `编队面板构建失败：${result.errors.map((error) => error.text).join('; ')}`);
  return result.outputFiles[0].text;
}

function materializeBoard(body) {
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
    AbortController,
    fetch: async () => ({ ok: true, status: 200, text: async () => '{"ok":true,"data":{}}' })
  };
  vm.createContext(sandbox);
  vm.runInContext(wrapped, sandbox, { filename: 'fleet-board.js' });
  assert.ok(registered, '产物必须调用 window.__ModuleLoader__.load');
  return registered.factory((specifier) => {
    if (specifier === 'react') return fakeReact();
    throw new Error(`客户端产物请求了宿主未提供的模块：${specifier}`);
  });
}

test('客户端源码：只用共享封装与主题变量，不直接 fetch', () => {
  const text = readFileSync(join(clientDir, 'fleet-board.js'), 'utf8');
  assertCleanText('src/hosts/dsh/client/fleet-board.js', text);
  assert.ok(!/\bfetch\s*\(/.test(text), 'fleet-board.js 不应直接调用 fetch，应复用 api.js');
  assert.ok(/from '\.\/api\.js'/.test(text), 'fleet-board.js 必须从 ./api.js 引入共享封装');
  assert.ok(text.includes('fleet.snapshot'), '必须按约定消费 fleet.snapshot 操作');
  assert.ok(text.includes('supported'), '必须处理 supported 字段');
  assert.ok(text.includes('没有编队'), '必须把「没有编队」空态写清楚');
  assert.ok(text.includes('不可用'), '必须把服务不可用写清楚');
  const fragments = text.match(/var\(--[a-z0-9-]+\)/g) || [];
  for (const fragment of fragments) {
    assert.match(fragment, /var\(--dsw-alias-[a-z0-9-]+\)/, `fleet-board.js 引用了非主题变量 ${fragment}`);
  }
  assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(text), 'fleet-board.js 不应写死十六进制颜色');
  assert.ok(!/\brgba?\(/.test(text), 'fleet-board.js 不应写死 rgb/rgba 颜色');
});

test('客户端构建：无危险 DOM/emoji，只 require 宿主 react，导出 FleetBoard', async () => {
  const body = await buildBoard();
  assertCleanText('编队面板构建产物', body);
  assert.ok(body.includes('FleetBoard'), '产物里缺少 FleetBoard');
  assert.ok(body.includes('renderFleetBoard'), '产物里缺少 renderFleetBoard');
  const specifiers = [...body.matchAll(/require\(\s*"([^"]+)"\s*\)/g)].map((match) => match[1]);
  assert.ok(specifiers.length > 0, '产物至少应请求一次宿主模块');
  for (const specifier of specifiers) {
    assert.equal(specifier, 'react', `产物只应请求 react，实际还请求了 ${specifier}`);
  }
  assert.ok(!/react\.production|react-dom\.production/.test(body), '产物不应内联 React 实现');

  const exported = materializeBoard(body);
  assert.equal(typeof exported.FleetBoard, 'function', '缺少 FleetBoard 组件');
  assert.equal(typeof exported.renderFleetBoard, 'function', '缺少纯视图 renderFleetBoard');
  assert.doesNotThrow(() => { exported.FleetBoard(); });
  assert.match(textOf(exported.FleetBoard()), /编队视图/);
});

test('客户端视图：服务不可用、没有编队、正常编队三种分支文案互斥', async () => {
  const exported = materializeBoard(await buildBoard());

  const unavailable = exported.renderFleetBoard({
    state: {
      loading: false,
      data: {
        supported: false,
        agents: [],
        tasks: [],
        tree: [],
        reasons: [{ code: 'AGENT_TEAMS_MISSING', scope: 'tasks', message: '宿主机没有可用的 agentTeams 服务' }]
      }
    }
  });
  const unavailableText = textOf(unavailable);
  assert.match(unavailableText, /编队数据不可用/);
  assert.match(unavailableText, /agentTeams/, '必须把宿主给的原因原样显示');
  assert.match(unavailableText, /AGENT_TEAMS_MISSING/, '错误码要带上，便于对照宿主');
  assert.match(unavailableText, /不是「没有编队」/, '不可用状态不得伪装成空编队');
  assert.match(unavailableText, /任务板不可读/, '任务区不得把读不到当成没有任务');

  const empty = exported.renderFleetBoard({
    state: { loading: false, data: { supported: true, agents: [], tasks: [], tree: [], reasons: [] } }
  });
  const emptyText = textOf(empty);
  assert.match(emptyText, /没有编队/);
  assert.match(emptyText, /不是宿主服务不可用/, '空编队必须与服务不可用区分开');
  assert.doesNotMatch(emptyText, /编队数据不可用/);

  const normal = exported.renderFleetBoard({
    state: {
      loading: false,
      data: {
        supported: true,
        collectedAt: 1700000000000,
        summary: { supported: true, agents: 2, running: 1, tasks: 2, blocked: 1, unowned: 1, roots: 1 },
        agents: [
          {
            sessionId: 'lead',
            name: 'lead',
            parentSessionId: null,
            cwd: 'D:/work/one',
            preset: 'standard',
            status: 'running',
            model: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: null },
            lineage: { complete: true, ancestorCount: 0, rootSessionId: 'lead', unresolvedParentId: null }
          },
          {
            sessionId: 'child',
            name: 'lead/child',
            parentSessionId: 'lead',
            status: 'idle',
            model: null,
            lineage: null
          }
        ],
        tree: [{ sessionId: 'lead', depth: 0, externalParentId: null, children: [{ sessionId: 'child', depth: 1, externalParentId: null, children: [] }] }],
        tasks: [
          { id: 't1', subject: '接线控制台', status: 'pending', owner: 'dsh-fleet', blockedBy: ['t2'], revision: 1, ready: false },
          { id: 't2', subject: '补齐测试', status: 'completed', owner: null, ownerId: null, ownerName: null, blockedBy: [], revision: 2, ready: true }
        ],
        reasons: []
      }
    }
  });
  const normalText = textOf(normal);
  assert.match(normalText, /代理 2/);
  assert.match(normalText, /运行中 1/);
  assert.match(normalText, /阻塞 1/);
  assert.doesNotMatch(normalText, /没有编队/, '正常编队不应出现空态文案');
  assert.match(normalText, /lead/);
  assert.match(normalText, /运行中/);
  assert.match(normalText, /deepseek\/deepseek-chat/);
  assert.match(normalText, /预设 standard/);
  assert.match(normalText, /接线控制台/);
  assert.match(normalText, /待处理（阻塞）/);
  assert.match(normalText, /（无主）/);
});

test('客户端视图：代理树行序、缩进上限与截断提示', async () => {
  const exported = materializeBoard(await buildBoard());
  const tree = [
    {
      sessionId: 'root',
      depth: 0,
      externalParentId: null,
      children: Array.from({ length: 250 }, (_, index) => ({
        sessionId: `c-${index}`,
        depth: 1,
        externalParentId: null,
        children: index === 0
          ? [{ sessionId: 'deep', depth: 2, externalParentId: null, children: [] }]
          : []
      }))
    }
  ];
  const rows = exported.flattenFleetTree(tree);
  assert.equal(rows.length, 200, '行数必须截断到上限');
  assert.equal(rows[0].sessionId, 'root');
  assert.equal(rows[1].sessionId, 'c-0');
  assert.equal(rows[2].sessionId, 'deep', '深度优先，子节点紧跟父节点');
  assert.equal(rows[2].depth, 2);

  const rendered = exported.renderFleetBoard({
    state: {
      loading: false,
      data: {
        supported: true,
        agents: [{ sessionId: 'root', status: 'idle', name: null, model: null, preset: null, cwd: null, lineage: null }],
        tasks: [],
        tree,
        reasons: []
      }
    }
  });
  const renderedText = textOf(rendered);
  assert.match(renderedText, /省略/, '截断必须提示省略了多少');
  assert.match(renderedText, /200/, '要说出已渲染多少行');
});
