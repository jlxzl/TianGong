/**
 * 编队面板（C06 界面侧）：在线代理、团队任务板与代理树。
 *
 * ## 数据来源（按约定消费 `POST /tg/api { op: 'fleet.snapshot' }`）
 *
 * - 请求：`{ op: 'fleet.snapshot', args: {} }`，宿主侧由 `src/hosts/dsh/fleet.mjs` 的
 *   `collectFleetSnapshot(ctx)` 产出；操作本身由宿主编排注册（本文件不注册）。
 * - 成功：`{ ok: true, data }`，`data` 形状为
 *   `{ supported, agents: [], tasks: [], tree: [], reasons: [], summary?, collectedAt? }`：
 *   - `agents[]`：`{ sessionId, name, parentSessionId, cwd, preset, status, model, origin,
 *     delegationDepth, createdAt, lineage }`；`status` 取 `running / idle / unknown`，
 *     `model` 为 `{ provider, model, reasoningEffort } | null`，`preset` 取不到时 `null`；
 *   - `tasks[]`：`{ id, subject, status, owner, ownerId, ownerName, blockedBy, revision,
 *     description, ready, writeScopes, writeScopeWarnings }`；
 *   - `tree[]`：`{ sessionId, depth, externalParentId, children: [] }`，只含在线代理；
 *   - `reasons[]`：`{ code, scope, message }`（也兼容纯字符串），只是降级说明，
 *     不代表视图不可用；
 *   - `summary`：`summarizeFleet` 的计数；宿主没附带时本面板按同样口径本地计数并在汇总行标注。
 * - 失败：走 `tryConsole`，把宿主错误码与提示原样显示，不把失败画成空数据。
 *
 * ## 空态口径
 *
 * - `supported === false` → 「服务缺失或被禁用」，明确写出原因，并说明不是「没有编队」；
 * - `supported === true` 且代理与任务都为空 → 「没有编队」，并说明不是服务不可用；
 * - 两者互斥，不允许用空列表冒充服务异常，也不允许用错误提示冒充「团队是空的」。
 *
 * ## 保护
 *
 * - 代理树渲染行数（`MAX_TREE_ROWS`）与任务行数（`MAX_TASK_ROWS`）都有上限，
 *   超出时提示省略了多少，不做分页；
 * - 缩进深度有上限（`MAX_INDENT_DEPTH`），更深的节点不再缩进，避免窄面板被横向撑开；
 * - 只用宿主主题变量（`--dsw-alias-*`，统一从 `api.js` 的 `styles` 取），
 *   不使用 innerHTML / outerHTML / insertAdjacentHTML，也不使用 emoji。
 *
 * ## 运行状态与消息流
 *
 * - **运行状态**：每个在线代理的 `status` 用「文字 + 小圆点」表达，`running` / `idle` 分别用
 *   成功色与次要文字色，`unknown` 明确写「宿主未报告」，不猜成空闲；圆点只管配色，
 *   状态本身始终有文字，看不清颜色也能读懂。
 * - **消息流**：只把宿主确实给出的时间字段排成时间线。`collectFleetSnapshot` 目前没有
 *   活动时间字段，因此正常情况下整块显示「宿主未提供消息流字段」并列出缺失字段名，
 *   **不编造**任何时间；若宿主以后补上 `lastActivity` / `lastActivityAt` / `updatedAt` /
 *   `activityAt`（时间戳、ISO 串或 `{ at | time | timestamp }`），本区块按时间倒序自动渲染。
 *   纯函数 {@link collectMessageStream} 负责取字段与排序，便于单测核对。
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  ActionButton, Card, Notice, describeError, formatDateTime, formatNumber, formatShortHash, styles, tryConsole
} from './api.js';

/** 最多渲染的代理树行数。 */
const MAX_TREE_ROWS = 200;
/** 最多渲染的任务行数。 */
const MAX_TASK_ROWS = 200;
/** 缩进层级上限；更深的节点不再缩进。 */
const MAX_INDENT_DEPTH = 8;
/** 统计树节点总数的扫描上限。 */
const WALK_LIMIT = 2000;
/** 消息流最多渲染的条目数，超出时提示省略了多少。 */
const MAX_STREAM_ITEMS = 60;

/**
 * 消息流识别的时间字段名（按优先级）。
 * 宿主 `fleet.snapshot` 当前一个都不返回，保留这份清单是为了「宿主补上就自动用」，
 * 而不是让界面假装有活动时间。
 */
export const MESSAGE_STREAM_FIELDS = Object.freeze(['lastActivity', 'lastActivityAt', 'updatedAt', 'activityAt']);

/** 运行状态圆点颜色：只用主题变量；`unknown` 用中性描边色，不冒充运行中。 */
function statusDotStyle(status) {
  const color = status === 'running'
    ? 'var(--dsw-alias-state-success-primary)'
    : status === 'idle' ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-border-l2)';
  return {
    display: 'inline-block',
    width: '7px',
    height: '7px',
    borderRadius: '50%',
    background: color,
    flex: '0 0 auto',
    marginRight: '4px'
  };
}

/**
 * 归一化一个状态值：只认 `running` / `idle`，其余（含缺失）一律 `unknown`。
 * @param {unknown} value 宿主给的 status
 * @returns {'running'|'idle'|'unknown'}
 */
export function normalizeAgentStatus(value) {
  return value === 'running' || value === 'idle' ? value : 'unknown';
}

/** 状态文字：`unknown` 必须明说「宿主未报告」，不能让读者以为是空闲。 */
export function statusText(value) {
  const status = normalizeAgentStatus(value);
  if (status === 'running') return '运行中';
  if (status === 'idle') return '空闲';
  return '状态未知（宿主未报告）';
}

/**
 * 把宿主可能给出的时间值折成毫秒时间戳（本地展示用）。
 * 只接受 Unix 毫秒、Unix 秒（< 1e12 视为秒）与可解析的 ISO 字符串；
 * 数组不猜、对象只认 `at` / `time` / `timestamp` 三个键，其余一律 `null`。
 * @param {unknown} value 时间戳、秒、ISO 串或带 at/time/timestamp 的对象
 * @returns {number|null} 毫秒时间戳；无法可靠解释时 null
 */
export function coerceTimestamp(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    if (/^\d+(?:\.\d+)?$/.test(text)) return coerceTimestamp(Number(text));
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of ['at', 'time', 'timestamp']) {
      if (Object.prototype.hasOwnProperty.call(value, key)) return coerceTimestamp(value[key]);
    }
  }
  return null;
}

/**
 * 从编队快照里抽消息流条目（按时间倒序）。
 *
 * 口径：
 * - 只在代理条目上找 {@link MESSAGE_STREAM_FIELDS}，找到第一个能解释成时间的字段就用它，
 *   不把 `createdAt` 之类「创建时间」伪装成活动时间；
 * - 没有一个代理带时间字段时 `available:false`，界面据此显示「宿主未提供消息流字段」；
 * - 有代理带时间字段时，没时间的代理仍会以 `at:null` 出现在末尾（写「时间未记录」），
 *   保证「没有活动记录」与「这个代理没被列出来」区分得开。
 *
 * @param {Array<object>} agents `agents[]`
 * @param {{limit?: number}} [options] 渲染上限
 * @returns {{available: boolean, items: Array<{sessionId: string, name: string|null, status: string,
 *   field: string, at: number|null}>, missingFields: Array<string>, total: number, omitted: number}}
 */
export function collectMessageStream(agents, options = {}) {
  const list = Array.isArray(agents) ? agents : [];
  const limit = Number.isFinite(Number(options.limit)) && Number(options.limit) >= 1
    ? Math.trunc(Number(options.limit))
    : MAX_STREAM_ITEMS;
  const items = [];
  let withTime = 0;
  for (const agent of list) {
    if (!agent || typeof agent !== 'object') continue;
    let field = '';
    let at = null;
    for (const name of MESSAGE_STREAM_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(agent, name)) continue;
      const parsed = coerceTimestamp(agent[name]);
      if (parsed !== null) {
        field = name;
        at = parsed;
        break;
      }
    }
    if (at !== null) withTime += 1;
    items.push({
      sessionId: agent.sessionId ? String(agent.sessionId) : '',
      name: agent.name ? String(agent.name) : null,
      status: normalizeAgentStatus(agent.status),
      field,
      at
    });
  }
  const ordered = items.slice().sort((left, right) => {
    if (left.at === null && right.at === null) return 0;
    if (left.at === null) return 1;
    if (right.at === null) return -1;
    return right.at - left.at;
  });
  return {
    available: withTime > 0,
    items: ordered.slice(0, limit),
    missingFields: MESSAGE_STREAM_FIELDS.slice(),
    total: ordered.length,
    omitted: Math.max(0, ordered.length - limit)
  };
}

/** 一条运行状态：圆点 + 文字；`unknown` 明说宿主未报告。 */
function StatusBadge(props) {
  const status = normalizeAgentStatus(props.status);
  return React.createElement('span', {
    style: { display: 'inline-flex', alignItems: 'center', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' }
  },
    React.createElement('span', { style: statusDotStyle(status), 'aria-hidden': 'true' }),
    React.createElement('span', null, statusText(status)));
}

/**
 * 运行状态区块：每个在线代理一行，圆点 + 文字 + 名字 + 预设与模型。
 * 不复用代理树的缩进，避免和层级混淆。
 */
function StatusBlock(props) {
  const agents = Array.isArray(props.agents) ? props.agents : [];
  if (agents.length === 0) {
    return React.createElement(Notice, { tone: 'hint' },
      props.unavailable
        ? '运行状态不可读：宿主没有给出在线代理，这里不能把「读不到」当成「没有代理在跑」。'
        : '没有在线代理，因此没有运行状态可显示。');
  }
  const counts = { running: 0, idle: 0, unknown: 0 };
  for (const agent of agents) counts[normalizeAgentStatus(agent && agent.status)] += 1;
  const rows = agents.slice(0, MAX_TREE_ROWS).map((agent, index) => {
    const modelText = agent && agent.model
      ? [agent.model.provider, agent.model.model].filter(Boolean).join('/')
      : '';
    const facts = [
      agent && agent.preset ? `预设 ${agent.preset}` : '预设未知',
      modelText ? `模型 ${modelText}` : '模型未知'
    ].filter(Boolean);
    return React.createElement('li', {
      key: `${agent && agent.sessionId ? agent.sessionId : 'agent'}-${index}`,
      style: styles.itemBox
    },
      React.createElement('div', { style: styles.row },
        React.createElement('span', { style: styles.value }, agentLabel(agent, agent && agent.sessionId)),
        React.createElement(StatusBadge, { status: agent && agent.status })),
      React.createElement('div', { style: styles.hint }, facts.join('｜')));
  });
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
    React.createElement('div', { style: styles.row },
      React.createElement('span', { style: styles.hint },
        `运行中 ${formatNumber(counts.running)} ｜ 空闲 ${formatNumber(counts.idle)}`
        + ` ｜ 未报告 ${formatNumber(counts.unknown)}`)),
    React.createElement('ul', { style: styles.list }, rows),
    agents.length > MAX_TREE_ROWS
      ? React.createElement(Notice, { tone: 'warn' },
        `在线代理共 ${formatNumber(agents.length)} 个，已渲染前 ${formatNumber(MAX_TREE_ROWS)} 个。`)
      : null);
}

/** 消息流区块：有活动时间就按时间倒序画紧凑时间线，没有就明说宿主未提供。 */
function MessageStreamBlock(props) {
  const stream = collectMessageStream(props.agents);
  if (!stream.available) {
    return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
      React.createElement(Notice, { tone: 'hint' },
        '宿主未提供消息流字段：fleet.snapshot 返回的代理条目里没有 '
        + `${stream.missingFields.join(' / ')} 之类的活动时间。`),
      React.createElement(Notice, { tone: 'hint' },
        '这里不编造时间，也不用「创建时间」冒充「最近活动」；'
        + '需要消息流时请在宿主侧补齐活动时间字段，本区块会自动按时间倒序渲染。'));
  }
  const rowStyle = { ...styles.itemBox, borderWidth: '0 0 1px 0', borderRadius: 0, padding: '4px 0' };
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
    React.createElement('ul', { style: styles.list }, stream.items.map((item, index) => React.createElement('li', {
      key: `${item.sessionId || 'agent'}-${index}`,
      style: rowStyle
    },
    React.createElement('div', { style: styles.row },
      React.createElement('span', { style: styles.value },
        item.at !== null ? formatDateTime(item.at) : '时间未记录'),
      React.createElement(StatusBadge, { status: item.status })),
    React.createElement('div', { style: styles.hint },
      `${item.name || (item.sessionId ? `会话 #${formatShortHash(item.sessionId) || '编号不可知'}` : '编号不可知')}`
      + (item.field ? ` ｜ 字段 ${item.field}` : ''))))),
    stream.omitted > 0
      ? React.createElement(Notice, { tone: 'warn' },
        `消息流共 ${formatNumber(stream.total)} 条，已渲染最近 ${formatNumber(stream.items.length)} 条，`
        + `省略 ${formatNumber(stream.omitted)} 条。`)
      : null);
}

const TASK_STATUS_LABELS = Object.freeze({
  pending: '待处理',
  in_progress: '进行中',
  completed: '已完成',
  deleted: '已删除'
});

const INITIAL = { loading: true, data: null, error: null, fetchedAt: 0 };

/** 一条降级原因转成可读文本；兼容对象与纯字符串两种形态。 */
function reasonText(reason) {
  if (typeof reason === 'string') return reason;
  if (!reason || typeof reason !== 'object') return '';
  const message = String(reason.message || '');
  const code = String(reason.code || '');
  if (!message) return code;
  return code ? `${message}（${code}）` : message;
}

function reasonLines(reasons) {
  const list = Array.isArray(reasons) ? reasons : [];
  return list.map(reasonText).filter(Boolean);
}

/**
 * 宿主没附带 `summary` 时的本地计数兜底（与 `summarizeFleet` 同口径）。
 * 只在汇总行标注「本地计数」，避免把缺失伪装成宿主统计。
 * @param {Array<object>} agents 代理条目
 * @param {Array<object>} tasks 任务条目
 * @param {Array<object>} tree 树根
 */
function localSummary(agents, tasks, tree) {
  const counts = { agents: agents.length, running: 0, tasks: tasks.length, blocked: 0, unowned: 0, roots: tree.length };
  for (const agent of agents) {
    if (agent && agent.status === 'running') counts.running += 1;
  }
  const statusById = new Map();
  for (const task of tasks) {
    const id = task && task.id ? String(task.id) : '';
    if (id) statusById.set(id, String(task.status || 'unknown'));
  }
  for (const task of tasks) {
    if (!task || typeof task !== 'object') continue;
    const status = String(task.status || 'unknown');
    if (status === 'completed' || status === 'deleted') continue;
    const blockedBy = Array.isArray(task.blockedBy) ? task.blockedBy.map((item) => String(item)) : [];
    const unresolved = blockedBy.filter((id) => statusById.get(id) !== 'completed');
    if (task.ready === false || (task.ready !== true && unresolved.length > 0)) counts.blocked += 1;
    if (!task.owner && !task.ownerId && !task.ownerName) counts.unowned += 1;
  }
  return counts;
}

/** 统计树节点总数（带上界），用于提示截断了多少。 */
function countTreeNodes(tree) {
  let total = 0;
  const stack = Array.isArray(tree) ? tree.slice() : [];
  while (stack.length > 0 && total < WALK_LIMIT) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    total += 1;
    const children = Array.isArray(node.children) ? node.children : [];
    for (const child of children) stack.push(child);
  }
  return total;
}

/**
 * 把代理树摊平成可渲染的行（深度优先，父在子前），并截断到渲染上限。
 * 纯函数，便于单测核对顺序与截断口径。
 * @param {Array<object>} tree `tree[]`
 * @param {number} [limit] 行数上限
 * @returns {Array<{sessionId: string, depth: number, externalParentId: string|null}>}
 */
export function flattenFleetTree(tree, limit = MAX_TREE_ROWS) {
  const rows = [];
  const stack = [];
  const roots = Array.isArray(tree) ? tree : [];
  for (let index = roots.length - 1; index >= 0; index -= 1) stack.push({ node: roots[index], depth: 0 });
  while (stack.length > 0 && rows.length < limit) {
    const current = stack.pop();
    const node = current.node;
    if (!node || typeof node !== 'object') continue;
    const rawDepth = Number(node.depth);
    const depth = Number.isFinite(rawDepth) && rawDepth >= 0 ? Math.trunc(rawDepth) : current.depth;
    rows.push({
      sessionId: String(node.sessionId || ''),
      depth,
      externalParentId: node.externalParentId ? String(node.externalParentId) : null
    });
    const children = Array.isArray(node.children) ? node.children : [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push({ node: children[index], depth: depth + 1 });
    }
  }
  return rows;
}

/** 代理显示名：优先模型可见名，其次会话编号缩写；不伪装成标题。 */
function agentLabel(agent, sessionId) {
  const id = sessionId || (agent && agent.sessionId) || '';
  const short = formatShortHash(id);
  const tail = short ? `#${short}` : '编号不可知';
  const name = agent && agent.name ? String(agent.name) : '';
  return name ? `${name}（${tail}）` : `会话 ${tail}`;
}

/** 层级说明：父链是否完整、上游是否在本机可见会话库里。 */
function lineageText(agent) {
  if (!agent || !agent.lineage || typeof agent.lineage !== 'object') return '';
  const lineage = agent.lineage;
  if (lineage.complete === true) {
    const root = formatShortHash(lineage.rootSessionId || '');
    return root ? `层级根 #${root}` : '父链完整';
  }
  const unresolved = formatShortHash(lineage.unresolvedParentId || '');
  return unresolved ? `上游父会话 #${unresolved} 不在本机可见会话库` : '父链不完整';
}

/** 汇总行：代理总数 / 运行中 / 任务 / 阻塞 / 无主 / 树根。 */
function SummaryLine(props) {
  const counts = props.counts || {};
  const note = props.local ? '（本地计数：宿主未附带 summary）' : '';
  const parts = [
    `代理 ${formatNumber(counts.agents)}`,
    `运行中 ${formatNumber(counts.running)}`,
    `任务 ${formatNumber(counts.tasks)}`,
    `阻塞 ${formatNumber(counts.blocked)}`,
    `无主 ${formatNumber(counts.unowned)}`,
    `树根 ${formatNumber(counts.roots)}`
  ];
  return React.createElement('div', { style: styles.row },
    React.createElement('span', { style: styles.value }, parts.join('｜')),
    note ? React.createElement('span', { style: styles.hint }, note) : null);
}

/** 一个代理树节点：缩进 + 名字 + 运行状态 + 预设 / 模型 / 工作区 / 层级。 */
function AgentRow(props) {
  const row = props.row || {};
  const agent = props.agent || null;
  const indent = Math.min(Math.max(Number(row.depth) || 0, 0), MAX_INDENT_DEPTH) * 12;
  const modelText = agent && agent.model
    ? [agent.model.provider, agent.model.model].filter(Boolean).join('/')
    : '';
  const facts = [
    agent && agent.preset ? `预设 ${agent.preset}` : '预设未知',
    modelText ? `模型 ${modelText}` : '模型未知',
    agent && agent.cwd ? `工作区 ${agent.cwd}` : '工作区未记录',
    lineageText(agent),
    row.externalParentId ? `父会话 #${formatShortHash(row.externalParentId) || '编号不可知'} 不在在线代理里` : ''
  ].filter(Boolean);
  return React.createElement('li', { style: { ...styles.itemBox, marginLeft: `${indent}px` } },
    React.createElement('div', { style: styles.row },
      React.createElement('span', { style: styles.value }, agentLabel(agent, row.sessionId)),
      React.createElement(StatusBadge, { status: agent && agent.status })),
    React.createElement('div', { style: styles.hint }, facts.join('｜') || '宿主没有给出这个代理的其它字段'));
}

/** 任务表：编号 / 主题 / 状态 / 负责人 / 依赖 / 修订。 */
function TaskTable(props) {
  const tasks = Array.isArray(props.tasks) ? props.tasks : [];
  const rows = tasks.slice(0, MAX_TASK_ROWS).map((task) => {
    const status = TASK_STATUS_LABELS[task && task.status] || (task && task.status ? String(task.status) : '状态未知');
    const blocked = task && task.ready === false && task.status !== 'completed' ? '（阻塞）' : '';
    const owners = task && (task.owner || task.ownerName || task.ownerId)
      ? String(task.owner || task.ownerName || task.ownerId)
      : '（无主）';
    const blockedBy = task && Array.isArray(task.blockedBy) && task.blockedBy.length > 0
      ? task.blockedBy.map((item) => String(item)).join('、')
      : '（无）';
    return React.createElement('tr', { key: String((task && task.id) || 'task') },
      React.createElement('td', { style: styles.td }, String((task && task.id) || '')),
      React.createElement('td', { style: styles.td }, String((task && task.subject) || '（没有主题）')),
      React.createElement('td', { style: styles.td }, `${status}${blocked}`),
      React.createElement('td', { style: styles.td }, owners),
      React.createElement('td', { style: styles.td }, blockedBy),
      React.createElement('td', { style: styles.td }, formatNumber(task && task.revision)));
  });
  return React.createElement('table', { style: styles.table },
    React.createElement('thead', null, React.createElement('tr', null,
      React.createElement('th', { style: styles.th }, '编号'),
      React.createElement('th', { style: styles.th }, '主题'),
      React.createElement('th', { style: styles.th }, '状态'),
      React.createElement('th', { style: styles.th }, '负责人'),
      React.createElement('th', { style: styles.th }, '依赖'),
      React.createElement('th', { style: styles.th }, '修订'))),
    React.createElement('tbody', null, rows));
}

/**
 * 编队结果的纯视图：不碰 hooks、不发请求，便于单测直接覆盖
 * `supported:false`、没有编队、空任务板与截断分支。
 * @param {{state: {loading?: boolean, data?: object|null, error?: object|null, fetchedAt?: number}}} props 面板状态
 */
export function renderFleetBoard(props) {
  const state = (props && props.state) || {};
  if (state.error) {
    const info = describeError(state.error);
    return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
      React.createElement(Notice, { tone: 'error' },
        `读取编队快照失败：${info.message}（${info.code}）${info.hint ? `。${info.hint}` : ''}`),
      React.createElement(Notice, { tone: 'hint' },
        '请求本身没有成功，所以这里不能说「没有编队」：请重试或检查宿主控制台。'));
  }
  if (state.loading === true && !state.data) {
    return React.createElement(Notice, { tone: 'hint' }, '正在读取编队快照（在线代理、团队任务板与会话层级）…');
  }
  const data = state.data && typeof state.data === 'object' ? state.data : null;
  if (!data) {
    return React.createElement(Notice, { tone: 'hint' }, '尚未读取编队快照。');
  }

  const agents = Array.isArray(data.agents) ? data.agents : [];
  const tasks = Array.isArray(data.tasks) ? data.tasks : [];
  const tree = Array.isArray(data.tree) ? data.tree : [];
  const reasons = reasonLines(data.reasons);
  const unavailable = data.supported === false;
  const summary = data.summary && typeof data.summary === 'object' ? data.summary : null;
  const counts = summary || localSummary(agents, tasks, tree);
  const rows = flattenFleetTree(tree);
  const totalNodes = countTreeNodes(tree);
  const agentsById = new Map();
  for (const agent of agents) {
    const id = agent && agent.sessionId ? String(agent.sessionId) : '';
    if (id) agentsById.set(id, agent);
  }

  const children = [];
  if (unavailable) {
    children.push(React.createElement(Notice, { tone: 'error' },
      `编队数据不可用：${reasons.length > 0 ? reasons.join('；') : '宿主没有说明原因'}。`
      + '这属于「宿主服务缺失或被禁用」，不是「没有编队」。'));
  } else if (reasons.length > 0) {
    children.push(React.createElement(Notice, { tone: 'warn' },
      `部分数据降级：${reasons.join('；')}。下列内容只是本轮能读到的部分，不代表完整编队。`));
  }

  children.push(React.createElement(SummaryLine, { counts, local: !summary }));
  children.push(React.createElement('span', { style: styles.hint },
    data.collectedAt ? `采集时间 ${formatDateTime(data.collectedAt)}` : '宿主没有给出采集时间'));

  if (!unavailable && agents.length === 0 && tasks.length === 0) {
    children.push(React.createElement(Notice, { tone: 'hint' },
      '没有编队：当前没有在线代理，团队任务板也没有任务。'
      + '这是「没有编队」，不是宿主服务不可用（服务可用但全空）。'));
  }

  children.push(React.createElement('div', { style: styles.subTitle }, `运行状态（${formatNumber(agents.length)} 个在线代理）`));
  children.push(React.createElement(StatusBlock, { agents, unavailable }));

  children.push(React.createElement('div', { style: styles.subTitle }, '消息流（按最近活动倒序）'));
  children.push(React.createElement(MessageStreamBlock, { agents }));

  children.push(React.createElement('div', { style: styles.subTitle }, `代理树（${formatNumber(agents.length)} 个在线代理）`));
  if (rows.length === 0) {
    children.push(React.createElement(Notice, { tone: agents.length > 0 ? 'warn' : 'hint' },
      agents.length > 0
        ? `有 ${formatNumber(agents.length)} 个在线代理，但宿主没有给出可用的层级（tree 为空）。`
          + '这不代表代理之间没有父子关系，只代表层级本轮没读到。'
        : '没有在线代理：代理树为空。'));
  } else {
    children.push(React.createElement('ul', { style: styles.list },
      rows.map((row) => React.createElement(AgentRow, {
        key: `${row.sessionId}-${row.depth}`,
        row,
        agent: agentsById.get(row.sessionId) || null
      }))));
    if (totalNodes > rows.length) {
      children.push(React.createElement(Notice, { tone: 'warn' },
        `代理树共 ${totalNodes >= WALK_LIMIT ? '至少 ' : ''}${formatNumber(totalNodes)} 个节点，`
        + `已渲染 ${formatNumber(rows.length)} 个，省略 ${formatNumber(Math.max(0, totalNodes - rows.length))} 个；本面板不做分页。`));
    }
  }

  children.push(React.createElement('div', { style: styles.subTitle }, `团队任务板（${formatNumber(tasks.length)} 条）`));
  if (tasks.length === 0) {
    children.push(React.createElement(Notice, { tone: unavailable ? 'warn' : 'hint' },
      unavailable
        ? '任务板不可读：这里不能把「读不到」当成「没有任务」。'
        : '任务板为空：服务可用，只是这一轮没有任何任务（不是服务不可用）。'));
  } else {
    children.push(React.createElement(TaskTable, { tasks }));
    if (tasks.length > MAX_TASK_ROWS) {
      children.push(React.createElement(Notice, { tone: 'warn' },
        `任务共 ${formatNumber(tasks.length)} 条，已渲染前 ${formatNumber(MAX_TASK_ROWS)} 条；本面板不做分页。`));
    }
  }

  children.push(React.createElement(Notice, { tone: 'hint' },
    '只读视图：任务依赖、负责人、修订号与代理运行状态都来自宿主 agentTeams / agents 服务；'
    + '本面板不支持认领、改派或改状态。'));

  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } }, children);
}

/**
 * 编队面板组件：挂载后自动读一次，之后按需刷新。
 * 数据来自宿主的 `fleet.snapshot` 控制台操作。
 */
export function FleetBoard() {
  const [state, setState] = useState(INITIAL);
  const [seq, setSeq] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setState((prev) => ({ ...prev, loading: true }));
    tryConsole('fleet.snapshot').then((result) => {
      if (cancelled) return;
      setState({
        loading: false,
        data: result.ok ? (result.data || null) : null,
        error: result.ok ? null : result.error,
        fetchedAt: Date.now()
      });
    }).catch((error) => {
      if (cancelled) return;
      setState({ loading: false, data: null, error, fetchedAt: Date.now() });
    });
    return () => {
      cancelled = true;
    };
  }, [seq]);

  const refresh = useCallback(() => {
    setSeq((value) => value + 1);
  }, []);

  return React.createElement(Card, { title: '编队视图' },
    React.createElement('div', { style: styles.actions },
      React.createElement(ActionButton, {
        onClick: refresh,
        busy: state.loading === true,
        busyText: '读取中…'
      }, '刷新编队'),
      React.createElement('span', { style: styles.hint },
        state.fetchedAt ? `上次读取 ${formatDateTime(state.fetchedAt)}` : '尚未读取')),
    renderFleetBoard({ state }));
}
