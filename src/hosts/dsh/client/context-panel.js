/**
 * 上下文浏览器（设置页「天工」分区内的一节，对应验收表 C04 的数据层界面）。
 *
 * ## 为什么挂在设置页
 *
 * 与「文件与命令」同样的理由：设置页 owner props 只有 `{ close }`，拿不到当前会话编号，
 * 因此默认要手动输入会话编号；如果父组件能提供 `sessionId`，本组件会用它自动读取。
 *
 * ## 数据来源（`context.timeline`，见 src/hosts/dsh/context-timeline.mjs）
 *
 * - 请求：`{ sessionId, limit? }`，宿主默认最多返回 120 个用量点。
 * - 成功：`{ supported, found, sessionId, contextWindow, pressure, points, compactions, truncated, reasons, ... }`；
 *   可选地带上 `summary`（`summarizeTimeline` 的结果），有就展示摘要，没有就不展示。
 * - `points` 每项是一个轮/步的用量：`turn`、`step`、`model`、`inputTokens`、`cacheReadTokens`、
 *   `cacheWriteTokens`、`outputTokens`、`contextTokens`、`contextWindow`、`share`、
 *   `cumulativeInputTokens`、`cumulativeTokens`、`usageRecorded`；缺失字段由宿主给 null。
 * - `compactions` 只含真正产生上下文缩减的 `compaction/summary` 与 `compaction/prune`；
 *   `compaction/start|end` 只是事务标记，不在这里。
 * - `pressure` 来自 `tokenMeter.contextPressure(session)`；宿主拿不到时为 null，
 *   原因写在 `reasons` 里，本面板不会把它显示成 0。
 *
 * ## 展示口径
 *
 * - 所有缺失字段显示「未记录」，0 只在宿主明确记录 0 时显示；
 * - `supported:false` 与 `found:false` 分别展示能力缺失与会话读不到的原因；
 * - 截断提示直接引用宿主给的 `truncated` 与 `reasons`，面板不做第二次截断；
 * - 按步 / 按轮两种视图共用同一批点；按轮把「输入/缓存读/输出」求已知合计、
 *   把「上下文占用与占窗口」取该轮峰值，不把逐步累计的窗口占用相加。
 *
 * ## 视图切换（列表 / JSON 树 / 原文）
 *
 * - 「列表」是默认视图：按步（或按轮）渲染用量点，与上面的口径一致；
 * - 「JSON 树」把当前时间线数据折成可折叠的树，递归与截断由纯函数 {@link buildJsonTree}
 *   负责（深度上限 {@link JSON_TREE_MAX_DEPTH}、单节点子项上限 {@link JSON_TREE_MAX_CHILDREN}），
 *   超限位置保留一句「已截断，共 N 项」，让使用者知道下面还有内容而不是数据就这么少；
 * - 「原文」放 `JSON.stringify(timeline, null, 2)`，只读 `<pre>`、等宽字体、可横向滚动，
 *   最多 {@link RAW_TEXT_MAX_CHARS} 个字符，超出时明确提示还剩多少字符被省略；
 * - 三种视图读的是同一份 `state.data`：切换只改视图，不重新请求，也不改写宿主数据；
 * - `supported:false` / `found:false` 时不渲染任何视图内容，只显示原因。
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  ActionButton, Card, Field, Notice, describeError, formatDateTime, formatNumber, formatRatio, styles, tryConsole
} from './api.js';

const OP = 'context.timeline';

/** 与宿主默认上限一致：超出时宿主会截断并给出 truncated。 */
const PAGE_LIMIT = 120;

/** 视图切换的三种视图；`list` 是默认选项。 */
export const VIEW_LIST = 'list';
export const VIEW_JSON_TREE = 'tree';
export const VIEW_RAW_JSON = 'raw';

export const VIEW_OPTIONS = Object.freeze([
  { id: VIEW_LIST, label: '列表' },
  { id: VIEW_JSON_TREE, label: 'JSON 树' },
  { id: VIEW_RAW_JSON, label: '原文' }
]);

/** JSON 树的递归深度上限：从根（深度 1）往下最多展开到这里。 */
export const JSON_TREE_MAX_DEPTH = 6;
/** JSON 树单节点的子项上限；超出时只保留前 N 项并写明总项数。 */
export const JSON_TREE_MAX_CHILDREN = 40;
/** 原文视图最多渲染的字符数，避免把面板拖死。 */
export const RAW_TEXT_MAX_CHARS = 200000;
/** 原文里单个标量值最多显示的字符数，超出就截断并标注。 */
const VALUE_TEXT_MAX_CHARS = 400;

const INITIAL = { loading: false, tested: false, requestedId: '', data: null, error: null, fetchedAt: 0 };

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

const COMPACTION_LABELS = {
  summary: '压缩摘要',
  prune: '裁剪'
};

function isNum(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/** 缺失显示「未记录」而不是 0；0 是宿主的真实记录值。 */
function tokensText(value) {
  return isNum(value) && value >= 0 ? `${formatNumber(value)} tokens` : '未记录';
}

function ratioText(value) {
  if (!isNum(value)) return '未记录';
  return formatRatio(value) || '未记录';
}

function timeText(value) {
  return formatDateTime(value) || '未记录';
}

function pointLabel(point) {
  const parts = [];
  if (isNum(point.turn)) parts.push(`第 ${formatNumber(point.turn)} 轮`);
  if (isNum(point.step)) parts.push(`第 ${formatNumber(point.step)} 步`);
  return parts.join(' · ') || '轮次未记录';
}

function modelText(point) {
  return point && point.model ? String(point.model) : '模型未记录';
}

function compactionLabel(kind) {
  return COMPACTION_LABELS[kind] || '压缩事件';
}

function firstReason(data) {
  const reasons = data && Array.isArray(data.reasons) ? data.reasons.filter((item) => typeof item === 'string' && item.trim()) : [];
  return reasons.length > 0 ? reasons[0] : '宿主未说明原因';
}

/**
 * 按轮聚合用量点。
 *
 * - 输入 / 缓存读 / 输出：各步已知值求和，全部缺失时为 null；
 * - 上下文占用与占窗口：取该轮峰值，不把逐步累计的窗口占用相加；
 * - `missingUsageSteps` 记录该轮没有 usage 的步数，界面按需提示。
 *
 * @param {Array<object>} points 宿主的用量点（时间升序）
 * @returns {Array<object>} 按轮 aggregation（时间升序，未知轮次排在最后）
 */
export function groupPointsByTurn(points) {
  const list = Array.isArray(points) ? points : [];
  const map = new Map();
  for (const point of list) {
    if (!point || typeof point !== 'object') continue;
    const key = isNum(point.turn) ? String(point.turn) : 'unknown';
    if (!map.has(key)) {
      map.set(key, {
        key,
        turn: isNum(point.turn) ? point.turn : null,
        steps: 0,
        models: [],
        firstAt: null,
        lastAt: null,
        inputTokens: null,
        cacheReadTokens: null,
        outputTokens: null,
        contextTokens: null,
        peakShare: null,
        missingUsageSteps: 0
      });
    }
    const entry = map.get(key);
    entry.steps += 1;
    if (isNum(point.at)) {
      if (entry.firstAt === null || point.at < entry.firstAt) entry.firstAt = point.at;
      if (entry.lastAt === null || point.at > entry.lastAt) entry.lastAt = point.at;
    }
    if (point.model && !entry.models.includes(point.model)) entry.models.push(String(point.model));
    for (const field of ['inputTokens', 'cacheReadTokens', 'outputTokens']) {
      if (isNum(point[field])) entry[field] = (entry[field] === null ? 0 : entry[field]) + point[field];
    }
    if (isNum(point.contextTokens) && (entry.contextTokens === null || point.contextTokens > entry.contextTokens)) {
      entry.contextTokens = point.contextTokens;
    }
    if (isNum(point.share) && (entry.peakShare === null || point.share > entry.peakShare)) {
      entry.peakShare = point.share;
    }
    if (point.usageRecorded !== true) entry.missingUsageSteps += 1;
  }
  return [...map.values()].sort((left, right) => {
    if (left.turn === null && right.turn === null) return 0;
    if (left.turn === null) return 1;
    if (right.turn === null) return -1;
    return left.turn - right.turn;
  });
}

/**
 * 值类型归类：JSON 树按类型决定用哪种颜色与字重，字符串与数字都用等宽字体。
 * @param {unknown} value 任意值
 * @returns {'null'|'array'|'object'|'string'|'number'|'boolean'|'other'} 类型名
 */
export function jsonValueKind(value) {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') return 'object';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  return 'other';
}

/** 容器子项总数（数组取长度，对象取自有可枚举键数）。 */
function containerSize(value) {
  if (Array.isArray(value)) return value.length;
  if (value && typeof value === 'object') return Object.keys(value).length;
  return 0;
}

/**
 * 把任意值折成 JSON 树节点，便于纯函数单测。
 *
 * 口径：
 * - 深度从 1 起算；`depth > maxDepth` 的容器不再展开，节点标 `truncated` 并给出 `total`；
 * - 单个容器最多保留 `maxChildren` 个子项，超出同样标 `truncated` 与 `total`（原始总项数）；
 * - 标量值转成文本，超过 `RAW_VALUE_LIMIT`（`valueTextLimit`）字符时截断并标 `valueTruncated`；
 * - 日期、函数等非 JSON 值按 `String(value)` 展示，不会被静默丢掉。
 *
 * @param {unknown} value 任意值
 * @param {{maxDepth?: number, maxChildren?: number, valueTextLimit?: number}} [options] 截断口径
 * @returns {{key: string, kind: string, text: string, total: number, truncated: boolean,
 *   valueTruncated: boolean, children: Array<object>}|null} 树节点；`undefined` 输入返回 null
 */
export function buildJsonTree(value, options = {}) {
  if (value === undefined) return null;
  const maxDepth = Number.isFinite(Number(options.maxDepth)) && Number(options.maxDepth) >= 1
    ? Math.trunc(Number(options.maxDepth))
    : JSON_TREE_MAX_DEPTH;
  const maxChildren = Number.isFinite(Number(options.maxChildren)) && Number(options.maxChildren) >= 1
    ? Math.trunc(Number(options.maxChildren))
    : JSON_TREE_MAX_CHILDREN;
  const valueTextLimit = Number.isFinite(Number(options.valueTextLimit)) && Number(options.valueTextLimit) >= 1
    ? Math.trunc(Number(options.valueTextLimit))
    : VALUE_TEXT_MAX_CHARS;

  const makeLeaf = (key, raw) => {
    const kind = jsonValueKind(raw);
    let text;
    if (kind === 'string') text = JSON.stringify(raw);
    else if (kind === 'number') text = Number.isFinite(raw) ? String(raw) : String(raw);
    else if (kind === 'boolean') text = String(raw);
    else if (kind === 'null') text = 'null';
    else text = String(raw);
    const valueTruncated = text.length > valueTextLimit;
    return {
      key,
      kind,
      text: valueTruncated ? `${text.slice(0, valueTextLimit)}…（共 ${formatNumber(text.length)} 字符）` : text,
      total: 0,
      truncated: false,
      valueTruncated,
      children: []
    };
  };

  const walk = (key, raw, depth) => {
    const kind = jsonValueKind(raw);
    if (kind !== 'array' && kind !== 'object') return makeLeaf(key, raw);
    const total = containerSize(raw);
    const entries = kind === 'array'
      ? raw.map((item, index) => [`${index}`, item])
      : Object.keys(raw).map((name) => [name, raw[name]]);
    if (depth > maxDepth) {
      return { key, kind, text: '', total, truncated: true, valueTruncated: false, children: [] };
    }
    const kept = entries.slice(0, maxChildren);
    return {
      key,
      kind,
      text: '',
      total,
      truncated: entries.length > kept.length,
      valueTruncated: false,
      children: kept.map(([childKey, childValue]) => walk(String(childKey), childValue, depth + 1))
    };
  };

  return walk('$', value, 1);
}

/**
 * 把时间线数据序列化成原文视图的文本，并按上限截断。
 *
 * 口径：`JSON.stringify(data, null, 2)`；循环引用或序列化失败不抛错，改为一句说明，
 * 保证面板不会因为宿主返回异常结构而崩掉。超过 `maxChars` 时只保留前 `maxChars` 个字符
 * （原文原样截断，不加任何改写标记），`truncated` / `remaining` 供界面写明还省略了多少字符。
 *
 * @param {unknown} data 时间线数据
 * @param {number} [maxChars] 字符上限，默认 {@link RAW_TEXT_MAX_CHARS}
 * @returns {{text: string, truncated: boolean, total: number, remaining: number, error: string|null}}
 */
export function buildRawJsonText(data, maxChars = RAW_TEXT_MAX_CHARS) {
  const limit = Number.isFinite(Number(maxChars)) && Number(maxChars) >= 1
    ? Math.trunc(Number(maxChars))
    : RAW_TEXT_MAX_CHARS;
  let full;
  try {
    full = data === undefined ? 'undefined' : JSON.stringify(data, null, 2);
  } catch (error) {
    return {
      text: `无法序列化为 JSON：${error && error.message ? String(error.message) : String(error)}`,
      truncated: false,
      total: 0,
      remaining: 0,
      error: error && error.message ? String(error.message) : String(error)
    };
  }
  if (typeof full !== 'string') full = String(full);
  const total = full.length;
  if (total <= limit) {
    return { text: full, truncated: false, total, remaining: 0, error: null };
  }
  return { text: full.slice(0, limit), truncated: true, total, remaining: total - limit, error: null };
}

/** JSON 树节点的类型标签：容器写「对象 N 项 / 数组 N 项」，标量写值。 */
function jsonNodeHeadText(node) {
  if (node.kind === 'array') {
    return node.total > 0 ? `数组 ${formatNumber(node.total)} 项` : '数组（空）';
  }
  if (node.kind === 'object') {
    return node.total > 0 ? `对象 ${formatNumber(node.total)} 项` : '对象（空）';
  }
  return node.text;
}

/** 根节点路径：折叠状态以路径为键，根固定用 `$`。 */
const JSON_ROOT_PATH = '$';

/**
 * 容器截断提示。**无论是否展开都显示**，避免把「太深」或「只渲染前 40 项」
 * 误读成「数据就这么少」。
 * @param {object} node 树节点
 */
function jsonNodeTruncationText(node) {
  if (node.kind !== 'array' && node.kind !== 'object') return '';
  if (node.total === 0) return '';
  if (node.children.length === 0 && node.truncated) {
    return `已截断，共 ${formatNumber(node.total)} 项（深度上限 ${formatNumber(JSON_TREE_MAX_DEPTH)} 层，未展开）`;
  }
  if (node.truncated) {
    return `已截断，共 ${formatNumber(node.total)} 项（只渲染前 ${formatNumber(node.children.length)} 项）`;
  }
  return '';
}

/** 等宽字体：JSON 树的键名与标量值都用它，和列表视图的正文区分开。 */
const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

/** 一个 JSON 树节点。折叠状态由父级 {@link JsonTreeView} 持有（键为路径），
 * 本组件只负责外观，因此不吃 hooks，便于单测直接调用。
 * @param {{node: object, path: string, expanded: boolean, onToggle: (path: string) => void}} props
 */
function JsonTreeNode(props) {
  const node = props.node;
  // 只有「还能继续展开」的容器才给按钮；深度超限的节点已经是叶子，只留截断说明。
  const expandable = node.children.length > 0;
  const expanded = expandable && props.expanded === true;
  const head = jsonNodeHeadText(node);
  const truncation = jsonNodeTruncationText(node);
  const keyStyle = { ...styles.hint, fontFamily: MONO_FONT, wordBreak: 'break-all' };
  const scalarStyle = node.kind === 'number'
    ? { ...styles.hint, fontFamily: MONO_FONT, color: 'var(--dsw-alias-brand-primary)' }
    : node.kind === 'string'
      ? { ...styles.hint, fontFamily: MONO_FONT, color: 'var(--dsw-alias-label-primary)' }
      : { ...styles.hint, fontFamily: MONO_FONT, color: 'var(--dsw-alias-label-secondary)' };
  const marker = expandable ? (expanded ? '收起' : '展开') : '';
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px' } },
    React.createElement('div', { style: { display: 'flex', gap: '6px', alignItems: 'baseline', flexWrap: 'wrap' } },
      expandable
        ? React.createElement(ActionButton, {
          onClick: () => { props.onToggle(props.path); }
        }, marker)
        : null,
      React.createElement('span', { style: keyStyle }, `${node.key}:`),
      React.createElement('span', { style: scalarStyle }, head),
      truncation ? React.createElement('span', { style: styles.warn }, truncation) : null),
    expanded
      ? React.createElement('div', {
        style: {
          marginLeft: '12px',
          paddingLeft: '8px',
          borderLeft: '1px solid var(--dsw-alias-border-l1)',
          display: 'flex',
          flexDirection: 'column',
          gap: '2px'
        }
      }, node.children.map((child, index) => React.createElement(JsonTreeNode, {
        key: `${props.path}/${child.key}@${index}`,
        node: child,
        // 路径用「父路径 / 键@序号」：键名里含点号也不会串味，序号保证同键重复时唯一
        path: `${props.path}/${child.key}@${index}`,
        expanded: false,
        onToggle: props.onToggle
      }))) : null);
}

/**
 * JSON 树视图。折叠状态由本组件持有；上层保持挂载，因此切换视图再切回来时，
 * 折叠状态不会丢。数据只读，不做二次拷贝。
 * @param {{data: unknown}} props
 */
export function JsonTreeView(props) {
  // 默认只展开根节点：时间线的顶层字段（supported / points / compactions …）一眼可见，
  // 又不至于一次把整棵时间线铺满。
  const [openPaths, setOpenPaths] = useState(() => new Set([JSON_ROOT_PATH]));
  const onToggle = useCallback((path) => {
    setOpenPaths((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);
  const root = buildJsonTree(props && props.data);
  if (!root) {
    return React.createElement(Notice, { tone: 'hint' }, '没有可展示的时间线数据。');
  }
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
    React.createElement(Notice, { tone: 'hint' },
      `深度上限 ${formatNumber(JSON_TREE_MAX_DEPTH)} 层、单节点最多 ${formatNumber(JSON_TREE_MAX_CHILDREN)} 个子项；`
      + '超出部分在对应节点上写明「已截断，共 N 项」。'),
    React.createElement(JsonTreeNode, {
      node: root,
      path: JSON_ROOT_PATH,
      expanded: openPaths.has(JSON_ROOT_PATH),
      onToggle
    }));
}

/** 原文视图：只读 `<pre>`、等宽字体、可横向滚动；超限时提示省略了多少字符。 */
export function RawJsonView(props) {
  const result = buildRawJsonText(props && props.data);
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
    result.truncated
      ? React.createElement(Notice, { tone: 'warn' },
        `原文共 ${formatNumber(result.total)} 个字符，超过上限 ${formatNumber(RAW_TEXT_MAX_CHARS)}，`
        + `已省略末尾 ${formatNumber(result.remaining)} 个字符。`)
      : null,
    React.createElement('pre', {
      readOnly: true,
      'aria-readonly': 'true',
      style: {
        ...styles.pre,
        fontFamily: MONO_FONT,
        maxHeight: '360px',
        overflowX: 'auto',
        overflowY: 'auto',
        whiteSpace: 'pre',
        wordBreak: 'normal'
      }
    }, result.text));
}

/** 窗口与压力：压力条只在压力与窗口都有来源时画，否则明确「未记录」。 */
function PressureBlock(props) {
  const pressure = props.pressure && typeof props.pressure === 'object' ? props.pressure : null;
  const contextWindow = isNum(props.contextWindow) ? props.contextWindow : null;
  const pressureTokens = pressure && isNum(pressure.pressureTokens) ? pressure.pressureTokens : null;
  const projectedTokens = pressure && isNum(pressure.projectedTokens) ? pressure.projectedTokens : null;
  const ratio = pressure && isNum(pressure.ratio)
    ? pressure.ratio
    : (pressureTokens !== null && isNum(pressure && pressure.contextWindow)
      ? pressureTokens / pressure.contextWindow
      : null);
  const percent = ratio === null ? 0 : Math.max(0, Math.min(100, ratio * 100));

  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
    React.createElement(Field, {
      label: '上下文窗口',
      value: contextWindow !== null ? tokensText(contextWindow) : '',
      empty: '未记录（request/context 与 tokenMeter 都没有给出）'
    }),
    React.createElement(Field, {
      label: '当前压力',
      value: pressureTokens !== null ? tokensText(pressureTokens) : '',
      empty: '未记录（tokenMeter 没有给出 pressureTokens）'
    }),
    projectedTokens !== null
      ? React.createElement(Field, { label: '预测占用', value: tokensText(projectedTokens) })
      : null,
    React.createElement(Field, {
      label: '占窗口',
      value: ratio !== null ? ratioText(ratio) : '',
      empty: '未记录（压力或窗口缺失）'
    }),
    ratio === null
      ? React.createElement(Notice, { tone: 'hint' },
        '宿主没有同时给出压力与窗口，无法画压力条；这里不把缺失当成 0%。')
      : React.createElement('div', {
        style: {
          height: '8px',
          borderRadius: '4px',
          border: '1px solid var(--dsw-alias-border-l1)',
          background: 'var(--dsw-alias-bg-layer-2)',
          overflow: 'hidden'
        }
      }, React.createElement('div', {
        style: {
          width: `${percent.toFixed(1)}%`,
          height: '100%',
          background: 'var(--dsw-alias-brand-primary)'
        }
      })),
    React.createElement(Notice, { tone: 'hint' },
      '压力来自 tokenMeter.contextPressure，是最近一次已记录的请求大小；没有来源时显示未记录。'));
}

/** 用量点单行：按步视图。 */
function PointRow(props) {
  const point = props.point;
  const cacheNote = point.contextTokens !== null && point.contextTokensComplete === false
    ? '（缓存段不全）'
    : '';
  return React.createElement('li', { style: styles.itemBox },
    React.createElement('div', { style: styles.row },
      React.createElement('span', { style: styles.value }, pointLabel(point)),
      React.createElement('span', { style: styles.hint }, modelText(point))),
    React.createElement('div', { style: styles.hint },
      `输入 ${tokensText(point.inputTokens)} ｜ 缓存读 ${tokensText(point.cacheReadTokens)}`
      + ` ｜ 缓存写 ${tokensText(point.cacheWriteTokens)} ｜ 输出 ${tokensText(point.outputTokens)}`),
    React.createElement('div', { style: styles.hint },
      `上下文占用 ${tokensText(point.contextTokens)}${cacheNote}`
      + ` ｜ 占窗口 ${ratioText(point.share)} ｜ 窗口 ${tokensText(point.contextWindow)}`),
    React.createElement('div', { style: styles.hint },
      `累计输入 ${tokensText(point.cumulativeInputTokens)}`
      + ` ｜ 累计用量 ${tokensText(point.cumulativeTokens)}`
      + ` ｜ ${timeText(point.at)}`));
}

/** 用量点单行：按轮聚合视图。 */
function TurnRow(props) {
  const turn = props.turn;
  const title = turn.turn === null ? '轮次未记录' : `第 ${formatNumber(turn.turn)} 轮`;
  const models = turn.models.length > 0 ? turn.models.join('、') : '模型未记录';
  const range = turn.firstAt !== null && turn.lastAt !== null
    ? `${timeText(turn.firstAt)} 至 ${timeText(turn.lastAt)}`
    : '时间未记录';
  return React.createElement('li', { style: styles.itemBox },
    React.createElement('div', { style: styles.row },
      React.createElement('span', { style: styles.value }, `${title}（${formatNumber(turn.steps)} 步）`),
      React.createElement('span', { style: styles.hint }, models)),
    React.createElement('div', { style: styles.hint },
      `输入合计 ${tokensText(turn.inputTokens)} ｜ 缓存读合计 ${tokensText(turn.cacheReadTokens)}`
      + ` ｜ 输出合计 ${tokensText(turn.outputTokens)}`),
    React.createElement('div', { style: styles.hint },
      `峰值占用 ${tokensText(turn.contextTokens)} ｜ 峰值占比 ${ratioText(turn.peakShare)} ｜ ${range}`),
    turn.missingUsageSteps > 0
      ? React.createElement('div', { style: styles.hint },
        `其中 ${formatNumber(turn.missingUsageSteps)} 步没有用量记录，合计只统计已知值。`)
      : null);
}

/** 压缩标记：只有真正产生缩减的事件会出现在这里。 */
function CompactionsBlock(props) {
  const compactions = Array.isArray(props.compactions) ? props.compactions : [];
  if (compactions.length === 0) {
    return React.createElement(Notice, { tone: 'hint' },
      '本会话没有压缩事件记录（宿主事件里没有 compaction/summary 或 compaction/prune）。');
  }
  return React.createElement('ul', { style: styles.list }, compactions.slice().reverse().map((item) => {
    const key = `${item.kind}|${isNum(item.seq) ? item.seq : 'x'}|${item.at || 0}`;
    const removed = isNum(item.shadowedTokens) ? `移除 ${tokensText(item.shadowedTokens)}` : '移除量未记录';
    const replaced = isNum(item.shadowedCount) ? `替换 ${formatNumber(item.shadowedCount)} 条消息` : '替换条数未记录';
    return React.createElement('li', { key, style: styles.itemBox },
      React.createElement('div', { style: styles.row },
        React.createElement('span', { style: styles.value }, compactionLabel(item.kind)),
        React.createElement('span', { style: styles.hint }, timeText(item.at))),
      React.createElement('div', { style: styles.hint }, `${removed} ｜ ${replaced}`),
      item.compactionId
        ? React.createElement('div', { style: styles.hint }, `压缩编号 ${String(item.compactionId)}`)
        : null);
  }));
}

/** 摘要（宿主可选提供）：峰值占比、平均输出、压缩次数、最贵的一步。 */
function SummaryBlock(props) {
  const summary = props.summary && typeof props.summary === 'object' ? props.summary : null;
  if (!summary) return null;
  const peak = summary.peakPoint;
  const costliest = summary.costliestStep;
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
    React.createElement('div', { style: styles.subTitle }, '摘要'),
    React.createElement(Field, {
      label: '峰值占比',
      value: isNum(summary.peakShare) ? ratioText(summary.peakShare) : '',
      empty: '未记录（没有带窗口占比的用量点）'
    }),
    React.createElement(Field, {
      label: '平均输出',
      value: isNum(summary.averageOutput) ? `${formatNumber(summary.averageOutput)} tokens` : '',
      empty: '未记录（没有带输出用量的点）'
    }),
    React.createElement(Field, {
      label: '压缩次数',
      value: `${formatNumber(summary.compactionCount)} 次（裁剪 ${formatNumber(summary.pruneCount)} 次）`
    }),
    React.createElement(Field, {
      label: '峰值所在',
      value: peak ? `${pointLabel(peak)}（${tokensText(peak.contextTokens)}）` : '',
      empty: '未记录'
    }),
    React.createElement(Field, {
      label: '最贵一步',
      value: costliest ? `${pointLabel(costliest)}（输入 ${tokensText(costliest.inputTokens)}）` : '',
      empty: '未记录（没有带输入用量的点）'
    }));
}

/** 用量点列表：按步平铺或按轮聚合，最新在前。 */
function PointsBlock(props) {
  const data = props.data;
  const points = Array.isArray(data.points) ? data.points : [];
  if (points.length === 0) {
    return React.createElement(Notice, { tone: 'hint' },
      '这个会话没有可展示的用量点（事件里没有 assistant/message）。');
  }
  if (props.mode === 'turn') {
    const turns = groupPointsByTurn(points).reverse();
    return React.createElement('ul', { style: styles.list },
      turns.map((turn) => React.createElement(TurnRow, { key: turn.key, turn })));
  }
  const ordered = points.slice().sort((left, right) => {
    const leftAt = isNum(left.at) ? left.at : 0;
    const rightAt = isNum(right.at) ? right.at : 0;
    if (rightAt !== leftAt) return rightAt - leftAt;
    return (isNum(right.seq) ? right.seq : 0) - (isNum(left.seq) ? left.seq : 0);
  });
  return React.createElement('ul', { style: styles.list },
    ordered.map((point, index) => React.createElement(PointRow, {
      key: `${isNum(point.seq) ? point.seq : 'x'}|${isNum(point.at) ? point.at : 0}|${index}`,
      point
    })));
}

/** 原因与截断提示：逐条展示宿主给的说明，不合并、不改写。 */
function ReasonsBlock(props) {
  const reasons = Array.isArray(props.reasons)
    ? props.reasons.filter((item) => typeof item === 'string' && item.trim())
    : [];
  if (reasons.length === 0) return null;
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
    React.createElement('div', { style: styles.subTitle }, '来源与口径说明'),
    reasons.map((reason, index) => React.createElement(Notice, {
      key: `${index}|${reason.slice(0, 24)}`,
      tone: 'hint'
    }, reason)));
}

/**
 * 读取结果的纯视图：不吃 hooks、不发请求，只按 `state` + 当前视图渲染。
 *
 * 抽出来的目的：组件与单测渲染的是同一份逻辑，避免测试里再写一份「看着像」的视图；
 * 切换视图只改 `view` 参数，`state.data` 原样复用，所以不会重新请求。
 *
 * @param {{state: object, view: string, mode: string}} props 读取状态、当前视图与列表粒度
 */
export function ContextResultView(props) {
  const state = (props && props.state) || {};
  const view = props && props.view ? props.view : VIEW_LIST;
  const mode = props && props.mode === 'turn' ? 'turn' : 'step';
  const data = state.data;
  const errorInfo = state.error ? describeError(state.error) : null;
  // supported:false / found:false 时只显示原因，下面所有视图内容一律不渲染。
  const usable = Boolean(data && data.supported !== false && data.found !== false);

  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
    errorInfo
      ? React.createElement(Notice, { tone: 'error' },
        `读取上下文时间线失败：${errorInfo.message}（${errorInfo.code}）${errorInfo.hint ? `。${errorInfo.hint}` : ''}`)
      : null,

    data && data.supported === false
      ? React.createElement(Notice, { tone: 'error' },
        `当前宿主没有提供上下文时间线：${firstReason(data)}。`
        + '这属于宿主会话查询服务未装配，不是「这个会话没有用量」。')
      : null,

    data && data.supported !== false && data.found === false
      ? React.createElement(Notice, { tone: 'warn' },
        `读不到会话「${String(state.requestedId || '')}」的事件：${firstReason(data)}`)
      : null,

    state.loading === true
      ? React.createElement(Notice, { tone: 'hint' }, '正在读取宿主会话事件…')
      : null,

    !state.tested && state.loading !== true
      ? React.createElement(Notice, { tone: 'hint' },
        '输入会话编号后读取。设置页拿不到当前会话编号，所以要手动填写；父组件传入 sessionId 时会自动读取。')
      : null,

    usable ? React.createElement(SummaryBlock, { summary: data.summary }) : null,
    usable ? React.createElement(PressureBlock, { pressure: data.pressure, contextWindow: data.contextWindow }) : null,

    usable && data.truncated === true
      ? React.createElement(Notice, { tone: 'warn' },
        `宿主侧已截断：只返回最近 ${formatNumber(data.limit || PAGE_LIMIT)} 个用量点`
        + `（共 ${formatNumber(data.totalPoints)} 个）。`)
      : null,

    usable
      ? React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        React.createElement('div', { style: styles.subTitle },
          view === VIEW_LIST
            ? (mode === 'step' ? '用量点（按步，最新在前）' : '用量点（按轮，最新在前）')
            : view === VIEW_JSON_TREE ? '时间线数据（JSON 树，可折叠）' : '时间线数据（原文 JSON）'),
        view === VIEW_LIST
          ? React.createElement(PointsBlock, { data, mode })
          : view === VIEW_JSON_TREE
            ? React.createElement(JsonTreeView, { data })
            : React.createElement(RawJsonView, { data }))
      : null,

    usable && view === VIEW_LIST
      ? React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        React.createElement('div', { style: styles.subTitle }, '压缩标记'),
        React.createElement(CompactionsBlock, { compactions: data.compactions }))
      : null,

    usable ? React.createElement(ReasonsBlock, { reasons: data.reasons }) : null);
}

/**
 * 视图切换条：三个视图按钮 +（仅列表视图）按步 / 按轮粒度。
 * 纯视图，切换动作通过回调交给上层，便于单测核对「点哪个按钮切到哪个视图」。
 * @param {{view: string, mode: string, disabled: boolean,
 *   onSelectView: (view: string) => void, onSelectMode: (mode: string) => void}} props
 */
function ViewSwitcher(props) {
  const view = props.view || VIEW_LIST;
  const buttons = VIEW_OPTIONS.map((option) => React.createElement(ActionButton, {
    key: option.id,
    tone: view === option.id ? 'active' : 'normal',
    disabled: props.disabled === true,
    onClick: () => { props.onSelectView(option.id); }
  }, option.label));
  if (view !== VIEW_LIST) {
    return React.createElement('div', { style: styles.actions },
      React.createElement('span', { style: styles.hint }, '视图'),
      buttons);
  }
  return React.createElement('div', { style: styles.actions },
    React.createElement('span', { style: styles.hint }, '视图'),
    buttons,
    React.createElement('span', { style: styles.hint }, '粒度'),
    React.createElement(ActionButton, {
      tone: props.mode === 'turn' ? 'normal' : 'active',
      disabled: props.disabled === true,
      onClick: () => { props.onSelectMode('step'); }
    }, '按步'),
    React.createElement(ActionButton, {
      tone: props.mode === 'turn' ? 'active' : 'normal',
      disabled: props.disabled === true,
      onClick: () => { props.onSelectMode('turn'); }
    }, '按轮'));
}

/**
 * 上下文浏览器组件。默认手动输入会话编号；父组件传入 `sessionId` 时自动读取。
 * @param {{ sessionId?: string }} [props]
 */
export function ContextPanel(props) {
  const externalId = String(props && props.sessionId ? props.sessionId : '').trim();
  const [sessionId, setSessionId] = useState(externalId);
  const [mode, setMode] = useState('step');
  const [view, setView] = useState(VIEW_LIST);
  const [state, setState] = useState(INITIAL);

  const load = useCallback(async (rawId) => {
    const id = String(rawId || '').trim();
    if (!id) {
      setState({ ...INITIAL, fetchedAt: Date.now() });
      return;
    }
    setState({ loading: true, tested: true, requestedId: id, data: null, error: null, fetchedAt: Date.now() });
    const result = await tryConsole(OP, { sessionId: id, limit: PAGE_LIMIT });
    if (!result.ok) {
      setState({
        loading: false, tested: true, requestedId: id, data: null, error: result.error, fetchedAt: Date.now()
      });
      return;
    }
    setState({
      loading: false, tested: true, requestedId: id, data: result.data || null, error: null, fetchedAt: Date.now()
    });
  }, []);

  useEffect(() => {
    if (!externalId) return;
    setSessionId(externalId);
    void load(externalId);
  }, [externalId, load]);

  const run = useCallback(() => {
    void load(sessionId);
  }, [load, sessionId]);

  const clear = useCallback(() => {
    setSessionId('');
    setMode('step');
    setView(VIEW_LIST);
    setState({ ...INITIAL, fetchedAt: Date.now() });
  }, []);

  return React.createElement(Card, { title: '上下文浏览器' },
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
            run();
          }
        }
      }),
      React.createElement(ActionButton, {
        onClick: run,
        busy: state.loading === true,
        busyText: '读取中…'
      }, '读取'),
      React.createElement(ActionButton, {
        onClick: clear,
        disabled: !String(sessionId || '').trim() && state.tested !== true
      }, '清空')),
    React.createElement(ViewSwitcher, {
      view,
      mode,
      disabled: state.loading === true,
      onSelectView: setView,
      onSelectMode: setMode
    }),
    React.createElement('span', { style: styles.hint },
      '列表、JSON 树与原文共用同一次读取的数据，切换视图不会重新请求；'
      + `JSON 树深度上限 ${formatNumber(JSON_TREE_MAX_DEPTH)} 层、单节点最多 ${formatNumber(JSON_TREE_MAX_CHILDREN)} 个子项；`
      + `原文最多 ${formatNumber(RAW_TEXT_MAX_CHARS)} 个字符。`
      + `宿主默认最多返回最近 ${PAGE_LIMIT} 个用量点，超出会在响应里标 truncated；`
      + '缺失字段显示「未记录」，不当作 0。'
      + (state.fetchedAt ? `上次读取 ${formatDateTime(state.fetchedAt)}。` : '')),
    React.createElement(ContextResultView, { state, view, mode }));
}
