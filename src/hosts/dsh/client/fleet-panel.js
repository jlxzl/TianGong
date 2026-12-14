/**
 * 编队视图（设置页「天工」分区内的一节）。
 *
 * ## 为什么挂在设置页
 *
 * 任务要求「编队节挂到设置页天工分区，作为一节」，不新建第二个设置分区，因此本组件由
 * `src/hosts/dsh/client/index.js` 的 `TiangongSettings` 直接渲染，不单独注册
 * `settings.section`。它也不依赖会话作用域（`settings.section` 的 owner props 只有
 * `{ close }`），所以会话编号要手动填写。
 *
 * ## 数据来源（`insights.lineage`，见 src/hosts/dsh/console-ops.mjs 与 src/hosts/dsh/insights.mjs）
 *
 * - 请求：`{ sessionId }`；宿主在缺少编号时直接抛错，控制台折成 500 / `缺少 sessionId`。
 * - 成功：`{ supported: true, trace, reason: '' }`；
 *   不可用：`{ supported: false, trace: null, reason }`。
 * - `trace` 是 `SessionLineageTrace`（`@deepseek-ai/dsh-session-query/src/types.ts:98-118`）：
 *   `{ target, ancestors, descendants } & ({ complete: true, root } | { complete: false, unresolvedParentId })`。
 *   `target`、`ancestors[]`、`root` 都是 `SessionRecord = { header, live, persisted, formatStatus? }`；
 *   `ancestors` 从直接父级向外排列，`descendants` 的元素是
 *   `SessionLineageNode = { session: SessionRecord, descendants: SessionLineageNode[] }`。
 *   `SessionHeader` 提供 `id` / `createdAt` / `cwd?` / `parentSession?` / `isSeeded` /
 *   `origin?` / `delegationDepth?` / `agentPreset?`；**没有标题字段**，所以节点显示会话编号。
 * - 层级只来自会话头的 `parentSession` 父链与子会话展开；宿主的 `traceSession` 不返回任务依赖、
 *   写入冲突、运行状态与文件预览，这些在界面上明确列为未接入，不伪造。
 *
 * ## 保护
 *
 * - 节点数有上限（`MAX_NODES`）与扫描上限（`WALK_LIMIT`），超出时截断并提示已省略多少；
 * - 展示深度有上限（`MAX_DISPLAY_DEPTH`），更深的子树不再缩进展开，另给提示，避免界面被压垮。
 */

import React, { useCallback, useState } from 'react';
import {
  ActionButton, Card, Field, Notice, describeError, formatDateTime, formatNumber, formatShortHash, styles, tryConsole
} from './api.js';

/** 最多渲染的节点数。 */
const MAX_NODES = 120;
/** 展开子树时的最大相对深度。 */
const MAX_DISPLAY_DEPTH = 12;
/** 统计节点总数的扫描上限，防止异常结构把页面卡死。 */
const WALK_LIMIT = 5000;

const inputStyle = {
  flex: '1 1 240px',
  minWidth: '160px',
  fontSize: '12px',
  lineHeight: 1.4,
  padding: '4px 8px',
  borderRadius: '6px',
  border: '1px solid var(--dsw-alias-border-l2)',
  background: 'var(--dsw-alias-bg-layer-2)',
  color: 'var(--dsw-alias-label-primary)'
};

function originLabel(origin) {
  const value = String(origin || '').trim();
  if (!value) return '普通会话';
  if (value === 'subagent') return '子代理会话';
  if (value === 'side') return '侧会话（分叉）';
  if (value === 'rewind') return '回溯子会话';
  return `来源未知（${value}）`;
}

function recordKey(record, fallback) {
  const header = record && record.header ? record.header : {};
  return String(header.id || fallback || '');
}

/** 会话显示名：宿主检索/追溯记录没有标题，只用编号。 */
function sessionLabel(header) {
  const short = formatShortHash(header && header.id ? header.id : '');
  return short ? `会话 #${short}` : '会话编号不可知';
}

/**
 * 统计后代树：总数、最大相对深度、是否触及扫描上限。
 * @param {Array<{session: object, descendants: object[]}>} nodes 直接子会话节点
 */
function scanDescendants(nodes) {
  let total = 0;
  let maxDepth = 0;
  let capped = false;
  const stack = (Array.isArray(nodes) ? nodes : []).map((node) => ({ node, depth: 1 }));
  while (stack.length > 0) {
    const current = stack.pop();
    total += 1;
    if (current.depth > maxDepth) maxDepth = current.depth;
    if (total >= WALK_LIMIT) {
      capped = true;
      break;
    }
    const children = current.node && Array.isArray(current.node.descendants) ? current.node.descendants : [];
    for (const child of children) stack.push({ node: child, depth: current.depth + 1 });
  }
  return { total, maxDepth, capped };
}

/**
 * 把宿主追溯结果摊平成可渲染的行：祖先（最外层在前）+ 当前 + 后代（深度优先）。
 * 纯函数，不碰 React，便于单测核对截断口径。
 * @param {object} trace `SessionLineageTrace`
 */
export function buildLineageView(trace) {
  const source = trace && typeof trace === 'object' ? trace : {};
  const ancestors = Array.isArray(source.ancestors) ? source.ancestors.slice() : [];
  const target = source.target && typeof source.target === 'object' ? source.target : null;
  const descendants = Array.isArray(source.descendants) ? source.descendants : [];
  const scanned = scanDescendants(descendants);
  const total = ancestors.length + (target ? 1 : 0) + scanned.total;
  const rows = [];

  // ancestors[0] 是直接父级；反向输出成「最外层祖先 → 直接父级」，深度用负数表示相对当前会话。
  for (let index = ancestors.length - 1; index >= 0 && rows.length < MAX_NODES; index -= 1) {
    const record = ancestors[index];
    rows.push({
      key: `ancestor-${recordKey(record, index)}-${index}`,
      role: 'ancestor',
      depth: index - ancestors.length,
      record
    });
  }
  if (target && rows.length < MAX_NODES) {
    rows.push({ key: `target-${recordKey(target, 'target')}`, role: 'target', depth: 0, record: target });
  }

  const stack = descendants.slice().reverse().map((node) => ({ node, depth: 1 }));
  while (stack.length > 0 && rows.length < MAX_NODES) {
    const current = stack.pop();
    const key = `descendant-${recordKey(current.node && current.node.session, 'node')}-${rows.length}`;
    rows.push({
      key,
      role: 'descendant',
      depth: current.depth,
      record: current.node && current.node.session ? current.node.session : null
    });
    const children = current.node && Array.isArray(current.node.descendants) ? current.node.descendants : [];
    if (current.depth >= MAX_DISPLAY_DEPTH) continue;
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push({ node: children[index], depth: current.depth + 1 });
    }
  }
  return {
    rows,
    total,
    capped: scanned.capped,
    maxDepth: Math.max(scanned.maxDepth, ancestors.length),
    hidden: Math.max(0, total - rows.length),
    complete: source.complete === true,
    root: source.root || null,
    unresolvedParentId: String(source.unresolvedParentId || '')
  };
}

/** 一个层级节点：编号、角色、来源、深度、工作区与持久化状态。 */
function LineageRow(props) {
  const row = props.row || {};
  const record = row.record || {};
  const header = record.header || {};
  const roleLabel = row.role === 'target' ? '当前会话' : row.role === 'ancestor' ? '祖先' : '后代';
  const relative = row.depth > 0 ? `+${row.depth}` : String(row.depth);
  const depth = Number(header.delegationDepth);
  const indent = Math.min(Math.abs(row.depth), 6) * 12;
  return React.createElement('li', {
    key: row.key,
    style: { ...styles.itemBox, marginLeft: `${indent}px` }
  },
  React.createElement('div', { style: styles.row },
    React.createElement('span', { style: styles.value }, sessionLabel(header)),
    React.createElement('span', { style: styles.hint }, `${roleLabel}｜相对深度 ${relative}`)),
  React.createElement('div', { style: styles.hint },
    [
      `来源 ${originLabel(header.origin)}`,
      Number.isFinite(depth) ? `委派深度 ${depth}` : '委派深度未记录',
      header.cwd ? `工作区 ${String(header.cwd)}` : '宿主未记录工作区',
      header.parentSession ? `父 #${formatShortHash(header.parentSession)}` : '无父会话',
      record.live === true ? '活跃' : record.live === false ? '非活跃' : '活跃状态未知',
      record.persisted === true ? '已持久化' : record.persisted === false ? '未持久化' : '持久化状态未知',
      header.isSeeded ? '含分叉前缀' : ''
    ].filter(Boolean).join('｜')));
}

/**
 * 编队结果的纯视图：不碰 hooks、不发请求，便于单测直接覆盖 supported:false / 空 trace 分支。
 * @param {object} props 见 FleetPanel 的传参
 */
export function renderFleetBody(props) {
  const state = props.state || {};
  const noop = () => {};

  if (state.error) {
    const info = describeError(state.error);
    return React.createElement(Notice, { tone: 'error' },
      `追溯失败：${info.message}（${info.code}）${info.hint ? `。${info.hint}` : ''}`);
  }
  if (state.result && state.result.supported === false) {
    return React.createElement(Notice, { tone: 'error' },
      `当前宿主没有提供会话追溯服务：${String(state.result.reason || '宿主未说明原因')}。`
      + '这属于宿主的 sessionQuery.traceSession 未装配，不是「这个会话没有父子关系」。');
  }
  if (!state.tested) {
    return React.createElement(Notice, { tone: 'hint' },
      '输入会话编号后追溯。设置页的插槽 owner props 只有 close()，拿不到当前会话编号，所以要手动填写。');
  }
  if (state.loading === true) {
    return React.createElement(Notice, { tone: 'hint' }, '正在读取宿主会话层级…');
  }
  const trace = state.result ? state.result.trace : null;
  if (!trace || typeof trace !== 'object') {
    return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
      React.createElement(Notice, { tone: 'warn' },
        `宿主返回了空追溯结果（trace 为空）：编号「${String(state.requestedId || '')}」`
        + (state.result && state.result.reason ? `，宿主原因：${state.result.reason}。` : '，可能不在本机可见的会话库里。')),
      React.createElement(Notice, { tone: 'hint' },
        'insights.lineage 对不存在的编号仍可能返回 supported:true；这里把空的 trace 当作「查不到」而不是「没有父子关系」。'));
  }

  const view = buildLineageView(trace);
  const targetHeader = trace.target && trace.target.header ? trace.target.header : {};
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
    React.createElement(Field, { label: '当前会话', value: sessionLabel(targetHeader) }),
    React.createElement(Field, { label: '创建时间', value: formatDateTime(targetHeader.createdAt), empty: '未记录' }),
    React.createElement(Field, {
      label: '祖先 / 后代',
      value: `${formatNumber(Array.isArray(trace.ancestors) ? trace.ancestors.length : 0)}`
        + ` / ${formatNumber(Math.max(0, view.total - (Array.isArray(trace.ancestors) ? trace.ancestors.length : 0) - (trace.target ? 1 : 0)))}`
    }),
    React.createElement(Field, {
      label: '父链完整性',
      value: view.complete
        ? `完整（根${sessionLabel(view.root && view.root.header)}）`
        : `不完整（上游会话 #${formatShortHash(view.unresolvedParentId) || view.unresolvedParentId || '编号不可知'} 不在本机可见会话库）`
    }),
    view.complete ? null : React.createElement(Notice, { tone: 'warn' },
      `父链在可见会话库之外：直接上游 ${view.unresolvedParentId || '编号不可知'} 未被列出，祖先只展示本机能看到的这一段。`),
    view.hidden > 0
      ? React.createElement(Notice, { tone: 'warn' },
        `节点截断：共${view.capped ? '至少' : ''} ${formatNumber(view.total)} 个节点，已渲染 ${formatNumber(view.rows.length)} 个，`
        + `省略 ${formatNumber(view.hidden)} 个${view.capped ? '（统计在扫描上限处停止）' : ''}。`
        + `${view.rows.length >= MAX_NODES ? `超过 ${MAX_NODES} 个节点的部分不渲染；` : ''}`
        + `${view.maxDepth > MAX_DISPLAY_DEPTH ? `最大相对深度 ${formatNumber(view.maxDepth)}，超过 ${MAX_DISPLAY_DEPTH} 层的子树不展开。` : ''}`
        + '要精确核对请用 session_trace 工具；本面板不做分页。')
      : null,
    React.createElement('ul', { style: styles.list }, view.rows.map((row) => React.createElement(LineageRow, { key: row.key, row }))),
    React.createElement(Notice, { tone: 'hint' },
      '本面板只展示宿主 traceSession 返回的父子关系、来源类型与深度。任务依赖、写入冲突、五段进度、泳道、消息流、'
      + '运行状态、检视器与文件预览（C06 的其余部分）宿主接口没有提供，这里不画。'));
}

const INITIAL = { loading: false, tested: false, requestedId: '', result: null, error: null, fetchedAt: 0 };

/**
 * 编队视图组件。作为设置页「天工」分区里的一节渲染（不接收会话上下文）。
 */
export function FleetPanel() {
  const [sessionId, setSessionId] = useState('');
  const [state, setState] = useState(INITIAL);

  const run = useCallback(async () => {
    const id = String(sessionId || '').trim();
    if (!id) {
      setState({ ...INITIAL, fetchedAt: Date.now() });
      return;
    }
    setState({ loading: true, tested: true, requestedId: id, result: null, error: null, fetchedAt: Date.now() });
    const result = await tryConsole('insights.lineage', { sessionId: id });
    if (!result.ok) {
      setState({ loading: false, tested: true, requestedId: id, result: null, error: result.error, fetchedAt: Date.now() });
      return;
    }
    setState({
      loading: false,
      tested: true,
      requestedId: id,
      result: result.data || null,
      error: null,
      fetchedAt: Date.now()
    });
  }, [sessionId]);

  const clear = useCallback(() => {
    setSessionId('');
    setState({ ...INITIAL, fetchedAt: Date.now() });
  }, []);

  return React.createElement(Card, { title: '编队视图' },
    React.createElement('div', { style: styles.row },
      React.createElement('input', {
        type: 'text',
        value: sessionId,
        placeholder: '输入会话编号',
        style: inputStyle,
        onChange: (event) => { setSessionId(event && event.target ? event.target.value : ''); },
        onKeyDown: (event) => {
          if (event && event.key === 'Enter') {
            event.preventDefault();
            void run();
          }
        }
      }),
      React.createElement(ActionButton, {
        onClick: () => { void run(); },
        busy: state.loading === true,
        busyText: '追溯中…'
      }, '追溯'),
      React.createElement(ActionButton, {
        onClick: clear,
        disabled: !String(sessionId || '').trim() && state.tested !== true
      }, '清空')),
    React.createElement('span', { style: styles.hint },
      state.fetchedAt ? `上次追溯 ${formatDateTime(state.fetchedAt)}` : '尚未追溯'),
    renderFleetBody({ state }));
}
