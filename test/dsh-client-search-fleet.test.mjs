// 直接调用产物导出的纯视图函数，覆盖宿主不支持、尚未检索、空结果与节点截断。
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadClient } from './helpers/dsh-client.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const clientDir = join(rootDir, 'src', 'hosts', 'dsh', 'client');

/**
 * 把 createElement 产物摊平成纯文本，用于断言某个分支确实渲染了预期文案。
 * 桩不会像 React 那样惰性渲染函数组件，这里手动调用 `type(props)` 展开
 * `Field` / `Notice` / `LineageRow` 这类纯展示组件（它们都不使用 hooks）。
 */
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

test('检索与编队使用各自的宿主契约字段', () => {
  const search = readFileSync(join(clientDir, 'search-panel.js'), 'utf8');
  for (const token of ['insights.search', 'nextCursor', 'bestMatch', 'snippet', 'cursor', 'supported']) {
    assert.ok(search.includes(token), `search-panel.js 必须按 insights.search 的契约处理 ${token}`);
  }
  const fleet = readFileSync(join(clientDir, 'fleet-panel.js'), 'utf8');
  for (const token of ['insights.lineage', 'trace', 'ancestors', 'descendants', 'unresolvedParentId', 'MAX_NODES', 'delegationDepth']) {
    assert.ok(fleet.includes(token), `fleet-panel.js 必须按 insights.lineage 的契约处理 ${token}`);
  }
});

test('检索组件：supported:false 与空态分支都不抛错，并显示宿主原因', () => {
  const { exported } = loadClient();

  // 组件首屏只画「尚未检索」，不发请求。
  assert.doesNotThrow(() => { exported.SearchPanel({ presentation: 'docked' }); });
  const idle = exported.renderSearchBody({
    state: { loading: false, phase: 'idle', items: [], nextCursor: null, error: null, reason: '' }
  });
  assert.match(textOf(idle), /尚未检索/, '未检索状态必须与「全部无数据」区分开');

  const unsupported = exported.renderSearchBody({
    state: {
      loading: false,
      phase: 'unsupported',
      items: [],
      nextCursor: null,
      error: null,
      reason: '宿主机没有会话检索服务'
    }
  });
  const unsupportedText = textOf(unsupported);
  assert.match(unsupportedText, /没有提供跨会话检索/);
  assert.match(unsupportedText, /宿主机没有会话检索服务/, '必须把宿主给的原因原样显示');
  assert.match(unsupportedText, /不是「没有命中」/, '不可用状态不得伪装成空结果');

  const empty = exported.renderSearchBody({
    state: {
      loading: false,
      phase: 'empty',
      submittedQuery: '不存在关键词',
      items: [],
      nextCursor: null,
      error: null,
      reason: ''
    },
    corpus: { busy: false, checked: true, sessions: 0, error: null, reason: '' }
  });
  const emptyText = textOf(empty);
  assert.match(emptyText, /筛选无匹配/);
  assert.match(emptyText, /全部无数据/, '核对到 0 个会话后才允许说全部无数据');
  assert.match(emptyText, /一键清空/, '空态必须提供一键清空');
});

test('编队组件：supported:false、空 trace 与节点上限都不抛错且提示明确', () => {
  const { exported } = loadClient();

  assert.doesNotThrow(() => { exported.FleetPanel(); });
  const untested = exported.renderFleetBody({ state: { tested: false, loading: false, result: null, error: null } });
  assert.match(textOf(untested), /输入会话编号/, '未追溯时提示要填写编号');

  const unsupported = exported.renderFleetBody({
    state: {
      tested: true,
      loading: false,
      result: { supported: false, trace: null, reason: '宿主机没有会话追溯服务' },
      error: null
    }
  });
  const unsupportedText = textOf(unsupported);
  assert.match(unsupportedText, /没有提供会话追溯服务/);
  assert.match(unsupportedText, /宿主机没有会话追溯服务/, '必须把宿主给的原因原样显示');
  assert.match(unsupportedText, /不是「这个会话没有父子关系」/);

  const emptyTrace = exported.renderFleetBody({
    state: { tested: true, loading: false, result: { supported: true, trace: null, reason: '' }, error: null, requestedId: 'gone' }
  });
  assert.match(textOf(emptyTrace), /空追溯结果/, '空 trace 要说清查不到而不是没有父子关系');

  const descendants = Array.from({ length: 150 }, (_, index) => ({
    session: { header: { id: `child-${index}`, origin: 'subagent', delegationDepth: 1 }, live: true, persisted: true },
    descendants: []
  }));
  const trace = {
    target: { header: { id: 'target-session', createdAt: 1 }, live: true, persisted: true },
    ancestors: [{ header: { id: 'parent-session', createdAt: 1 }, live: false, persisted: true }],
    descendants,
    complete: true,
    root: { header: { id: 'parent-session', createdAt: 1 }, live: false, persisted: true }
  };
  const view = exported.buildLineageView(trace);
  assert.equal(view.total, 152, '祖先 + 当前 + 150 个后代');
  assert.equal(view.rows.length, 120, '渲染节点必须截断到上限');
  assert.equal(view.rows[0].role, 'ancestor', '祖先排在最前');
  assert.equal(view.rows[1].role, 'target', '当前会话紧随祖先');
  assert.equal(view.rows[2].role, 'descendant', '后代按深度展开');
  assert.equal(view.hidden, 32, '必须能说出省略了多少节点');

  const rendered = exported.renderFleetBody({ state: { tested: true, loading: false, result: { supported: true, trace }, error: null } });
  const renderedText = textOf(rendered);
  assert.match(renderedText, /节点截断/);
  assert.match(renderedText, /152/);
  assert.match(renderedText, /子代理会话/, '节点要显示来源类型');
  assert.match(renderedText, /委派深度/);
});
