/**
 * 全文检索分栏（会话面板 `conversation.session.panel.section`，注册 id `tiangong-search`）。
 *
 * ## 插槽依据（已核实）
 *
 * - `dsh-client-ui-session-panel/src/client/slots.ts`：`conversation.session.panel.section` 为
 *   `kind: 'list'`、`scope: 'session'`；注册项带 `id`、`order` 与必填 `label`；
 *   组件从 owner props 收到 `presentation`（`docked` / `overlay`）与 `dismissOverlay()`。
 * - 本分栏只排内容，不再画标题（标题由注册项的 `label` 渲染，与记忆分栏一致）。
 *
 * ## 数据来源（`insights.search`，见 src/hosts/dsh/console-ops.mjs 与 src/hosts/dsh/insights.mjs）
 *
 * - 请求：`{ query, limit?, cursor? }`；宿主把 `limit` 夹到 1..50（缺省 20），
 *   `cursor` 原样回传即可翻页。
 * - 成功：`{ supported: true, items, nextCursor, reason: '' }`；
 *   不可用：`{ supported: false, items: [], nextCursor: null, reason }`。
 * - `items` 的元素是 `SessionSearchHit`（`@deepseek-ai/dsh-session-query/src/types.ts:302-305`）：
 *   `{ header, live, persisted, formatStatus?, bestMatch }`。
 *   `header` 是 `SessionHeader`（`id` / `createdAt` / `cwd?` / `parentSession?` / `isSeeded` /
 *   `origin?` / `delegationDepth?` / `agentPreset?`）；`bestMatch` 是 `SessionEventSearchHit`
 *   （`sessionId` / `seq` / `type` / `time` / `surface` / `snippet`）。
 * - **没有标题字段**：`SessionRecord` 与 `SessionSearchHit` 都不带会话标题，标题要另经
 *   `readTitle`（控制台没有注册该操作）。因此每条显示会话编号而不是编造标题，并在详情里写明。
 * - `nextCursor` 是不透明字符串（`SessionSearchCursor`），只原样回传，不解析、不拼接。
 * - `formatStatus` 只在持久化后端主动报告时出现，按可选字段处理。
 *
 * ## 空态口径
 *
 * 宿主检索必须带查询词，空查询不会列出全部会话，所以「没有输入」与「检索无命中」是两种状态：
 * - 未检索：提示尚未检索，不冒充「全部无数据」；
 * - 检索后 0 条：明确写「筛选无匹配」，并给一个「检查本机会话总量」的只读核对入口
 *   （`insights.overview` 的 `sessions` 计数）；核对后才能说「全部无数据」。
 * 两种状态都提供一键清空。
 *
 * ## 未核实
 *
 * 宿主没有对外暴露「从插件打开某个会话」的接口（`slots` 与客户端上下文中都没有导航 API），
 * 因此点击条目只展开详情摘要，不跳转；详情里也写明这一点。
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActionButton, Field, Notice, describeError, formatDateTime, formatNumber, formatShortHash, styles, tryConsole
} from './api.js';

/** 每页请求的会话数；宿主会把上限夹到 50。 */
const PAGE_LIMIT = 20;

/** 宿主检索命中不含标题：详情里固定写明的口径。 */
const NO_TITLE_HINT = '宿主检索命中只带会话头与最强命中事件，不含会话标题（控制台也没有读取标题的操作），所以这里显示会话编号。';
const NO_JUMP_HINT = '宿主没有提供从插件打开会话的接口：这里只展示命中摘要，不跳转；要看原文请在会话侧栏里按编号打开。';

const inputStyle = {
  flex: '1 1 160px',
  minWidth: '120px',
  fontSize: '12px',
  lineHeight: 1.4,
  padding: '4px 8px',
  borderRadius: '6px',
  border: '1px solid var(--dsw-alias-border-l2)',
  background: 'var(--dsw-alias-bg-layer-2)',
  color: 'var(--dsw-alias-label-primary)'
};

/** 会话来源类型的中文口径（`SessionOrigin` 已核实只有三种）。 */
function originLabel(origin) {
  const value = String(origin || '').trim();
  if (!value) return '普通会话';
  if (value === 'subagent') return '子代理会话';
  if (value === 'side') return '侧会话（分叉）';
  if (value === 'rewind') return '回溯子会话';
  return `来源未知（${value}）`;
}

function workspaceLabel(cwd) {
  const text = String(cwd || '').trim();
  return text ? `工作区 ${text}` : '宿主未记录工作区';
}

/** 会话显示名：宿主检索命中不带标题，只用编号。 */
function sessionLabel(header) {
  const short = formatShortHash(header && header.id ? header.id : '');
  return short ? `会话 #${short}` : '会话编号不可知';
}

function hitKey(item) {
  const header = item && item.header ? item.header : {};
  const match = item && item.bestMatch ? item.bestMatch : {};
  return `${String(header.id || '')}#${String(match.seq === undefined ? '' : match.seq)}`;
}

/** 命中条目的一行摘要：编号、时间、工作区、命中事件与片段。 */
function SearchHitRow(props) {
  const item = props.item || {};
  const header = item.header || {};
  const match = item.bestMatch || {};
  const key = hitKey(item);
  const open = props.openKey === key;
  return React.createElement('li', { style: styles.itemBox },
    React.createElement('div', { style: styles.row },
      React.createElement('span', { style: styles.value }, sessionLabel(header)),
      React.createElement('span', { style: styles.hint },
        formatDateTime(match.time) || (formatDateTime(header.createdAt) ? `创建 ${formatDateTime(header.createdAt)}` : '时间不可知'))),
    React.createElement('div', { style: styles.hint },
      [
        workspaceLabel(header.cwd),
        `命中 ${String(match.type || '类型不可知')}`,
        `序号 ${formatNumber(match.seq)}`,
        item.live === true ? '活跃' : item.live === false ? '非活跃' : '活跃状态未知',
        item.persisted === true ? '已持久化' : item.persisted === false ? '未持久化' : '持久化状态未知'
      ].filter(Boolean).join('｜')),
    React.createElement('div', {
      style: { ...styles.hint, whiteSpace: 'pre-wrap', wordBreak: 'break-all', maxHeight: '96px', overflow: 'auto' }
    }, String(match.snippet || '') || '宿主没有返回命中片段。'),
    React.createElement('div', { style: styles.actions },
      React.createElement(ActionButton, {
        onClick: () => { props.onToggle(key); }
      }, open ? '收起详情摘要' : '查看详情摘要')),
    open ? React.createElement(SearchHitDetail, { item }) : null);
}

/** 点击条目展开的详情摘要：只列宿主确实返回的字段，不编造标题。 */
function SearchHitDetail(props) {
  const item = props.item || {};
  const header = item.header || {};
  const match = item.bestMatch || {};
  const depth = Number(header.delegationDepth);
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
    React.createElement(Notice, { tone: 'hint' }, NO_TITLE_HINT),
    React.createElement(Field, { label: '会话编号', value: String(header.id || ''), empty: '宿主未返回编号', mono: true }),
    React.createElement(Field, { label: '来源工作区', value: String(header.cwd || ''), empty: '宿主未记录工作区' }),
    React.createElement(Field, { label: '会话创建', value: formatDateTime(header.createdAt), empty: '未记录' }),
    React.createElement(Field, { label: '来源类型', value: originLabel(header.origin) }),
    React.createElement(Field, { label: '父会话', value: String(header.parentSession || ''), empty: '无（顶层会话）' }),
    React.createElement(Field, {
      label: '委派深度',
      value: Number.isFinite(depth) ? String(depth) : '',
      empty: '未记录（顶层会话缺省按 0 处理）'
    }),
    React.createElement(Field, { label: '分叉前缀', value: header.isSeeded ? '含分叉继承前缀' : '无' }),
    React.createElement(Field, { label: 'Agent 预设', value: String(header.agentPreset || ''), empty: '宿主未记录' }),
    React.createElement(Field, {
      label: '命中事件',
      value: `${String(match.type || '类型不可知')} · seq ${formatNumber(match.seq)} · ${String(match.surface || '表面未知')} · `
        + (formatDateTime(match.time) || '时间不可知')
    }),
    React.createElement(Field, {
      label: '持久化',
      value: item.persisted === true ? '已持久化' : item.persisted === false ? '未持久化' : '',
      empty: '宿主未报告'
    }),
    React.createElement(Field, { label: '格式状态', value: String(item.formatStatus || ''), empty: '宿主未报告' }),
    React.createElement(Notice, { tone: 'hint' }, NO_JUMP_HINT));
}

/** 结果列表：已加载条目 + 翻页入口。 */
function SearchResultList(props) {
  const state = props.state;
  const items = Array.isArray(state.items) ? state.items : [];
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
    React.createElement('div', { style: styles.subTitle },
      `匹配会话（已显示 ${formatNumber(items.length)} 个${state.nextCursor ? '，还有下一页' : ''}）`),
    React.createElement('ul', { style: styles.list }, items.map((item, index) => React.createElement(SearchHitRow, {
      key: `${hitKey(item)}#${index}`,
      item,
      openKey: props.openKey,
      onToggle: props.onToggle
    }))),
    state.moreLoading === true
      ? React.createElement(Notice, { tone: 'hint' }, '正在加载下一页…')
      : null,
    state.nextCursor
      ? React.createElement(ActionButton, {
        onClick: () => { props.onLoadMore(); },
        busy: state.moreLoading === true,
        busyText: '加载中…'
      }, '加载更多（沿用宿主返回的 nextCursor）')
      : React.createElement(Notice, { tone: 'hint' }, '没有更多结果：宿主没有返回下一页游标。'));
}

/**
 * 检索结果的纯视图：不碰 hooks、不发请求，便于单测直接覆盖 supported:false / 空态分支。
 * @param {object} props 见 SearchPanel 的传参
 */
export function renderSearchBody(props) {
  const state = props.state || {};
  const noop = () => {};

  const errorInfo = state.error ? describeError(state.error) : null;
  const errorNode = errorInfo
    ? React.createElement(Notice, { tone: 'error' },
      `检索失败：${errorInfo.message}（${errorInfo.code}）${errorInfo.hint ? `。${errorInfo.hint}` : ''}`)
    : null;

  if (state.error && state.phase !== 'results') {
    return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
      errorNode,
      React.createElement(Notice, { tone: 'hint' },
        '检索走宿主同源控制台（/tg/api 的 insights.search）；若刚安装插件，请确认宿主未返回 UNKNOWN_OP，并重载页面后重试。'));
  }

  if (state.phase === 'unsupported') {
    return React.createElement(Notice, { tone: 'error' },
      `当前宿主没有提供跨会话检索：${String(state.reason || '宿主未说明原因')}。`
      + '这属于宿主会话查询服务未装配，不是「没有命中」；界面不会把它显示成空结果。');
  }

  if (state.loading === true) {
    return React.createElement(Notice, { tone: 'hint' }, '正在检索宿主会话索引…');
  }

  if (state.phase === 'empty') {
    const corpus = props.corpus || {};
    return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
      React.createElement(Notice, { tone: 'warn' },
        `筛选无匹配：关键词「${String(state.submittedQuery || '')}」在宿主会话索引里没有命中任何会话。`),
      React.createElement(Notice, { tone: 'hint' },
        'insights.search 只返回命中页，不给「本机共有多少会话」，所以单凭检索无法区分「全部无数据」与「筛选无匹配」；'
        + '要确认，可用下面的核对入口读取 insights.overview 的会话计数。'),
      corpus.checked === true && corpus.error
        ? React.createElement(Notice, { tone: 'error' },
          `会话总量核对失败：${describeError(corpus.error).message}（${corpus.error.code || 'ERROR'}）`)
        : null,
      corpus.checked === true && !corpus.error && corpus.reason
        ? React.createElement(Notice, { tone: 'warn' },
          `宿主没有给出会话总量：${corpus.reason}。因此无法判断是无数据还是无匹配。`)
        : null,
      corpus.checked === true && !corpus.error && !corpus.reason && corpus.sessions === 0
        ? React.createElement(Notice, { tone: 'error' },
          '全部无数据：本机没有可检索的会话（insights.overview 采集到 0 个），不是关键词不匹配。')
        : null,
      corpus.checked === true && !corpus.error && !corpus.reason && corpus.sessions > 0
        ? React.createElement(Notice, { tone: 'hint' },
          `筛选无匹配：本机有 ${formatNumber(corpus.sessions)} 个可检索会话（insights.overview 采集上限 200 个），`
          + '说明会话库不是空的，换个关键词再试。')
        : null,
      React.createElement('div', { style: styles.actions },
        React.createElement(ActionButton, {
          onClick: () => { (props.onCheckCorpus || noop)(); },
          busy: corpus.busy === true,
          busyText: '核对中…'
        }, '检查本机会话总量'),
        React.createElement(ActionButton, { onClick: () => { (props.onClear || noop)(); } }, '一键清空')));
  }

  if (state.phase === 'idle') {
    return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
      React.createElement(Notice, { tone: 'hint' },
        '尚未检索：空查询不会列出全部会话（宿主检索必须带查询词），因此这里不把它显示成「全部无数据」。'
        + '输入关键词后回车或点「检索」。'),
      React.createElement('div', { style: styles.actions },
        React.createElement(ActionButton, { onClick: () => { (props.onClear || noop)(); } }, '一键清空')));
  }

  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
    errorNode,
    React.createElement(SearchResultList, {
    state,
    openKey: props.openKey,
    onToggle: props.onToggle || noop,
    onLoadMore: props.onLoadMore || noop
    }));
}

const INITIAL = {
  loading: false,
  moreLoading: false,
  phase: 'idle',
  submittedQuery: '',
  items: [],
  nextCursor: null,
  error: null,
  reason: '',
  fetchedAt: 0
};

/**
 * 检索分栏组件。owner props 只有 `presentation` / `dismissOverlay`；
 * 本组件只读 `presentation` 调整密度，其余 props 不读取。
 */
export function SearchPanel(props) {
  const presentation = props && props.presentation === 'overlay' ? 'overlay' : 'docked';
  const [query, setQuery] = useState('');
  const [state, setState] = useState(INITIAL);
  const [openKey, setOpenKey] = useState('');
  const [corpus, setCorpus] = useState({ busy: false, checked: false, sessions: null, error: null, reason: '' });
  // 请求代际：连按检索或换关键词时只认最后一次响应，避免旧响应覆盖新结果。
  const generation = useRef(0);

  useEffect(() => () => {
    generation.current += 1;
  }, []);

  const submit = useCallback(async () => {
    const keyword = String(query || '').trim();
    generation.current += 1;
    const token = generation.current;
    setOpenKey('');
    // 换查询后旧的「会话总量核对」结论不再适用，清掉避免把上一次查询的结论套到这次。
    setCorpus({ busy: false, checked: false, sessions: null, error: null, reason: '' });
    if (!keyword) {
      setState({ ...INITIAL, phase: 'idle', fetchedAt: Date.now() });
      return;
    }
    setState((prev) => ({ ...prev, loading: true, moreLoading: false, error: null, phase: 'loading' }));
    const result = await tryConsole('insights.search', { query: keyword, limit: PAGE_LIMIT });
    if (generation.current !== token) return;
    if (!result.ok) {
      setState({ ...INITIAL, phase: 'error', error: result.error, fetchedAt: Date.now() });
      return;
    }
    const data = result.data || {};
    if (data.supported !== true) {
      setState({
        ...INITIAL,
        phase: 'unsupported',
        reason: String(data.reason || ''),
        fetchedAt: Date.now()
      });
      return;
    }
    const items = Array.isArray(data.items) ? data.items : [];
    setState({
      loading: false,
      moreLoading: false,
      phase: items.length > 0 ? 'results' : 'empty',
      submittedQuery: keyword,
      items,
      nextCursor: data.nextCursor || null,
      error: null,
      reason: '',
      fetchedAt: Date.now()
    });
  }, [query]);

  const loadMore = useCallback(async () => {
    if (!state.nextCursor || state.moreLoading) return;
    generation.current += 1;
    const token = generation.current;
    setState((prev) => ({ ...prev, moreLoading: true, error: null }));
    const result = await tryConsole('insights.search', {
      query: state.submittedQuery,
      limit: PAGE_LIMIT,
      cursor: state.nextCursor
    });
    if (generation.current !== token) return;
    if (!result.ok) {
      setState((prev) => ({ ...prev, moreLoading: false, error: result.error, fetchedAt: Date.now() }));
      return;
    }
    const data = result.data || {};
    if (data.supported !== true) {
      setState({
        ...INITIAL,
        phase: 'unsupported',
        reason: String(data.reason || ''),
        fetchedAt: Date.now()
      });
      return;
    }
    const incoming = Array.isArray(data.items) ? data.items : [];
    setState((prev) => {
      // 宿主游标理论上一页不重复；这里仍按「会话编号 + 命中事件序号」去重，避免极端情况下同一行出现两次。
      const seen = new Set(prev.items.map(hitKey));
      const appended = incoming.filter((item) => {
        const key = hitKey(item);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      return {
        ...prev,
        loading: false,
        moreLoading: false,
        phase: prev.items.length + appended.length > 0 ? 'results' : 'empty',
        items: prev.items.concat(appended),
        nextCursor: data.nextCursor || null,
        error: null,
        fetchedAt: Date.now()
      };
    });
  }, [state.nextCursor, state.moreLoading, state.submittedQuery]);

  const clear = useCallback(() => {
    generation.current += 1;
    setQuery('');
    setOpenKey('');
    setState({ ...INITIAL, fetchedAt: Date.now() });
    setCorpus({ busy: false, checked: false, sessions: null, error: null, reason: '' });
  }, []);

  const checkCorpus = useCallback(async () => {
    setCorpus({ busy: true, checked: false, sessions: null, error: null, reason: '' });
    const result = await tryConsole('insights.overview');
    if (!result.ok) {
      setCorpus({ busy: false, checked: true, sessions: null, error: result.error, reason: '' });
      return;
    }
    const data = result.data || {};
    const sessions = Number.isFinite(Number(data.sessions)) ? Number(data.sessions) : 0;
    setCorpus({
      busy: false,
      checked: true,
      sessions,
      error: null,
      reason: data.supported === true ? '' : String(data.reason || '宿主未说明原因')
    });
  }, []);

  const toggle = useCallback((key) => {
    setOpenKey((current) => (current === key ? '' : key));
  }, []);

  const body = renderSearchBody({
    state,
    corpus,
    openKey,
    onToggle: toggle,
    onLoadMore: loadMore,
    onCheckCorpus: checkCorpus,
    onClear: clear
  });
  const canClear = Boolean(String(query || '').trim()) || state.phase !== 'idle' || state.items.length > 0;

  return React.createElement('div', {
    style: { display: 'flex', flexDirection: 'column', gap: presentation === 'overlay' ? '4px' : '6px' }
  },
  React.createElement('div', { style: styles.row },
    React.createElement('input', {
      type: 'search',
      value: query,
      placeholder: '输入关键词，跨会话检索',
      style: inputStyle,
      onChange: (event) => { setQuery(event && event.target ? event.target.value : ''); },
      onKeyDown: (event) => {
        if (event && event.key === 'Enter') {
          event.preventDefault();
          void submit();
        }
      }
    }),
    React.createElement(ActionButton, {
      onClick: () => { void submit(); },
      busy: state.loading === true,
      busyText: '检索中…'
    }, '检索'),
    React.createElement(ActionButton, {
      onClick: clear,
      disabled: !canClear
    }, '清空')),
  React.createElement('span', { style: styles.hint },
    `每页 ${PAGE_LIMIT} 个会话（宿主上限 50）；翻页沿用宿主返回的 nextCursor。`
    + (state.fetchedAt ? `上次检索 ${formatDateTime(state.fetchedAt)}。` : '')),
  body);
}
