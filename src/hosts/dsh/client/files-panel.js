/**
 * 文件与命令（设置页「天工」分区内的一节，C05 的只读部分）。
 *
 * ## 为什么挂在设置页
 *
 * 与「编队视图」同样的理由：任务要求作为设置页现有分区里的一节，不新建第二个设置分区。
 * 设置页的 owner props 只有 `{ close }`，拿不到当前会话编号，所以要手动输入会话编号。
 *
 * ## 数据来源（`files.activity`，见 src/hosts/dsh/file-activity.mjs）
 *
 * - 请求：`{ sessionId, order, groupBy, limit }`；
 *   `order` 取 `time` / `path` / `status`，`groupBy` 取 `none` / `path` / `tool`。
 * - 成功：`{ supported: true, found: true, activities, groups, counts, total, truncated, truncationReasons, notes, ... }`；
 *   宿主没有会话查询服务时 `supported: false` 并给原因；编号不存在时 `found: false`。
 * - 每条活动由宿主从 `tool/call` + `tool/result` 配对得到，`kind` 只有 `edit` / `command` 两类。
 * - **宿主侧已截断**：命令 400 字符、错误 300 字符、单路径 200 条；这里展开详情看到的仍是截断后的文本，
 *   界面不提供「取全文」入口，也不读文件。
 * - 越界路径由宿主按会话工作区判定并标 `outsideWorkspace`；本面板只显示路径并提示，不展示文件内容。
 *
 * ## 未核实
 *
 * 宿主事件里没有文件内容的传输通道，面板也不读盘；文件内容预览、语法高亮（C05 的另一半）需要宿主提供
 * 受控读取接口后再接，本批不伪造。
 */

import React, { useCallback, useState } from 'react';
import {
  ActionButton, Card, Field, Notice, describeError, formatDateTime, formatNumber, formatShortHash, styles, tryConsole
} from './api.js';

/** 一次读取的活动条数；宿主上限 500，默认保留最近 200 条。 */
const PAGE_LIMIT = 200;

const ORDER_OPTIONS = [
  { value: 'time', label: '按时间' },
  { value: 'path', label: '按路径' },
  { value: 'status', label: '按状态' }
];

const GROUP_OPTIONS = [
  { value: 'none', label: '不分组' },
  { value: 'path', label: '按路径' },
  { value: 'tool', label: '按工具' }
];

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

function kindLabel(kind) {
  return kind === 'edit' ? '文件编辑' : '命令';
}

function statusLabel(status) {
  return status === 'error' ? '失败' : status === 'ok' ? '成功' : '状态未知';
}

/** 活动唯一键：宿主同一 callId 可能展开成多个文件路径，因此路径参与去重。 */
function activityKey(item) {
  return `${item.kind}|${item.callId || ''}|${item.path || item.command || ''}|${item.at || 0}`;
}

/** 一行活动：标题（路径或命令）、状态与元信息、展开开关。 */
function ActivityRow(props) {
  const item = props.item;
  const open = props.open;
  const meta = [
    kindLabel(item.kind),
    String(item.tool || '工具未知'),
    statusLabel(item.status),
    formatDateTime(item.at) || '时间未知',
    item.durationMs ? `耗时 ${formatNumber(item.durationMs)} 毫秒` : '',
    item.kind === 'edit' && item.outsideWorkspace ? '工作区外路径' : ''
  ].filter(Boolean).join('｜');
  return React.createElement('li', { style: styles.itemBox },
    React.createElement('div', { style: styles.row },
      React.createElement('span', {
        style: { ...styles.value, whiteSpace: 'pre-wrap', wordBreak: 'break-all', fontVariantNumeric: 'tabular-nums' }
      }, item.kind === 'edit' ? String(item.path || '路径未记录') : String(item.command || '命令文本未记录')),
      React.createElement('span', { style: styles.hint }, statusLabel(item.status))),
    React.createElement('div', { style: styles.hint }, meta),
    item.kind === 'edit' && item.outsideWorkspace
      ? React.createElement(Notice, { tone: 'warn' },
        '这条编辑的路径不在会话工作区内：只显示路径，不读取也不展示文件内容。')
      : null,
    React.createElement('div', { style: styles.actions },
      React.createElement(ActionButton, {
        onClick: () => { props.onToggle(activityKey(item)); }
      }, open ? '收起详情' : '展开详情')),
    open ? React.createElement(ActivityDetail, { item }) : null);
}

/** 展开后的详情：命令全文（宿主侧截断后）、错误详情、退出码与耗时。 */
function ActivityDetail(props) {
  const item = props.item;
  const duration = Number(item.durationMs);
  const exitCode = Number(item.exitCode);
  const bytes = Number(item.bytes);
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
    React.createElement(Field, { label: '类型', value: kindLabel(item.kind) }),
    React.createElement(Field, { label: '工具', value: String(item.tool || ''), empty: '工具名未记录', mono: true }),
    React.createElement(Field, { label: '调用编号', value: String(item.callId || ''), empty: '宿主未记录 callId', mono: true }),
    React.createElement(Field, { label: '调用时间', value: formatDateTime(item.at), empty: '事件未记录时间' }),
    React.createElement(Field, { label: '结束时间', value: formatDateTime(item.finishedAt), empty: '没有配对到结果事件' }),
    React.createElement(Field, { label: '状态', value: statusLabel(item.status) }),
    item.kind === 'command'
      ? React.createElement(Field, {
        label: '退出码',
        value: Number.isFinite(exitCode) ? String(exitCode) : '',
        empty: '结果里没有退出码'
      })
      : null,
    item.kind === 'edit'
      ? React.createElement(Field, {
        label: '写入载荷',
        value: Number.isFinite(bytes) && bytes > 0 ? `${formatNumber(bytes)} 字节（工具参数里的写入内容，不是文件大小）` : '',
        empty: '工具参数里没有写入内容'
      })
      : null,
    Number.isFinite(duration) && duration > 0
      ? React.createElement(Field, { label: '耗时', value: `${formatNumber(duration)} 毫秒` })
      : null,
    item.kind === 'command'
      ? React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        React.createElement('div', { style: styles.subTitle }, '命令文本'),
        React.createElement('pre', { style: styles.pre }, String(item.command || '命令文本未记录')),
        item.commandTruncated
          ? React.createElement(Notice, { tone: 'warn' },
            '这条命令超过 400 字符，宿主侧已截断；面板不提供取全文入口。')
          : null)
      : null,
    item.errorText
      ? React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        React.createElement('div', { style: styles.subTitle }, '错误详情'),
        React.createElement('pre', {
          style: { ...styles.pre, color: 'var(--dsw-alias-state-error-primary)' }
        }, String(item.errorText)),
        item.errorTruncated
          ? React.createElement(Notice, { tone: 'warn' },
            '这条错误超过 300 字符，宿主侧已截断；完整输出请在会话侧栏查看。')
          : null)
      : null,
    item.kind === 'edit' && item.outsideWorkspace
      ? React.createElement(Notice, { tone: 'warn' },
        '路径在工作区之外：本面板只保留路径与调用信息，不读取文件，也不展示内容。')
      : null);
}

/** 一条分组：组名 + 条数 + 组内活动。 */
function GroupBlock(props) {
  const group = props.group;
  const suffix = props.groupBy === 'path' ? '路径' : '工具';
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
    React.createElement('div', { style: styles.subTitle },
      `${String(group.label || group.key || '未命名')}（${formatNumber(group.count)} 条，失败 ${formatNumber(group.errors)}）`),
    React.createElement('div', { style: styles.hint }, `按${suffix}分组`),
    React.createElement('ul', { style: styles.list }, group.activities.map((item) => React.createElement(ActivityRow, {
      key: activityKey(item),
      item,
      open: props.openKey === activityKey(item),
      onToggle: props.onToggle
    }))));
}

/** 活动列表：分组视图或平铺视图，两者共用同一套行组件。 */
function ActivityList(props) {
  const data = props.data;
  if (data.groupBy !== 'none' && Array.isArray(data.groups) && data.groups.length > 0) {
    return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
      data.groups.map((group) => React.createElement(GroupBlock, {
        key: String(group.key || ''),
        group,
        groupBy: data.groupBy,
        openKey: props.openKey,
        onToggle: props.onToggle
      })));
  }
  return React.createElement('ul', { style: styles.list }, data.activities.map((item) => React.createElement(ActivityRow, {
    key: activityKey(item),
    item,
    open: props.openKey === activityKey(item),
    onToggle: props.onToggle
  })));
}

/** 读取结果摘要：会话、工作区、计数、扫描范围与截断说明。 */
function ActivitySummary(props) {
  const data = props.data;
  const counts = data.counts || {};
  const scanned = data.scanned || {};
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
    React.createElement(Field, {
      label: '会话',
      value: formatShortHash(data.sessionId) ? `#${formatShortHash(data.sessionId)}` : '',
      empty: '会话编号不可知',
      mono: true
    }),
    React.createElement(Field, {
      label: '工作区',
      value: String(data.workspaceRoot || ''),
      empty: '会话未记录工作区（无法判定越界）'
    }),
    React.createElement(Field, {
      label: '活动',
      value: `编辑 ${formatNumber(counts.edits)} 条 / 命令 ${formatNumber(counts.commands)} 条 / 失败 ${formatNumber(counts.errors)} 条`
    }),
    React.createElement(Field, {
      label: '扫描范围',
      value: `${formatNumber(scanned.events)} 条事件，配对 ${formatNumber(scanned.matchedCalls)} 次工具调用`
    }),
    React.createElement(Field, { label: '截断', value: data.truncated ? '有' : '无' }),
    data.truncated
      ? React.createElement(Notice, { tone: 'warn' },
        `宿主侧已截断：${(data.truncationReasons || []).join('；') || '原因未记录'}。`)
      : null,
    Array.isArray(data.notes) && data.notes.length > 0
      ? React.createElement(Notice, { tone: 'hint' }, data.notes.join('；'))
      : null);
}

const INITIAL = { loading: false, tested: false, requestedId: '', data: null, error: null, fetchedAt: 0 };

/**
 * 文件与命令组件。作为设置页「天工」分区里的一节渲染（不接收会话上下文）。
 */
export function FilesPanel() {
  const [sessionId, setSessionId] = useState('');
  const [order, setOrder] = useState('time');
  const [groupBy, setGroupBy] = useState('none');
  const [openKey, setOpenKey] = useState('');
  const [state, setState] = useState(INITIAL);

  const load = useCallback(async (rawId, nextOrder, nextGroup) => {
    const id = String(rawId || '').trim();
    if (!id) {
      setState({ ...INITIAL, fetchedAt: Date.now() });
      return;
    }
    setState({ loading: true, tested: true, requestedId: id, data: null, error: null, fetchedAt: Date.now() });
    const result = await tryConsole('files.activity', {
      sessionId: id,
      order: nextOrder,
      groupBy: nextGroup,
      limit: PAGE_LIMIT
    });
    if (!result.ok) {
      setState({ loading: false, tested: true, requestedId: id, data: null, error: result.error, fetchedAt: Date.now() });
      return;
    }
    setState({
      loading: false,
      tested: true,
      requestedId: id,
      data: result.data || null,
      error: null,
      fetchedAt: Date.now()
    });
  }, []);

  const run = useCallback(() => {
    setOpenKey('');
    void load(sessionId, order, groupBy);
  }, [groupBy, load, order, sessionId]);

  const clear = useCallback(() => {
    setSessionId('');
    setOpenKey('');
    setState({ ...INITIAL, fetchedAt: Date.now() });
  }, []);

  const changeOrder = useCallback((value) => {
    setOrder(value);
    setOpenKey('');
    if (state.tested && state.requestedId && state.loading !== true) {
      void load(state.requestedId, value, groupBy);
    }
  }, [groupBy, load, state.loading, state.requestedId, state.tested]);

  const changeGroup = useCallback((value) => {
    setGroupBy(value);
    setOpenKey('');
    if (state.tested && state.requestedId && state.loading !== true) {
      void load(state.requestedId, order, value);
    }
  }, [load, order, state.loading, state.requestedId, state.tested]);

  const toggle = useCallback((key) => {
    setOpenKey((current) => (current === key ? '' : key));
  }, []);

  const data = state.data;
  const errorInfo = state.error ? describeError(state.error) : null;
  const hasActivities = Boolean(data && Array.isArray(data.activities) && data.activities.length > 0);

  return React.createElement(Card, { title: '文件与命令' },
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
    React.createElement('div', { style: styles.actions },
      React.createElement('span', { style: styles.hint }, '排序'),
      ORDER_OPTIONS.map((option) => React.createElement(ActionButton, {
        key: option.value,
        tone: order === option.value ? 'active' : 'normal',
        disabled: state.loading === true,
        onClick: () => { changeOrder(option.value); }
      }, option.label))),
    React.createElement('div', { style: styles.actions },
      React.createElement('span', { style: styles.hint }, '分组'),
      GROUP_OPTIONS.map((option) => React.createElement(ActionButton, {
        key: option.value,
        tone: groupBy === option.value ? 'active' : 'normal',
        disabled: state.loading === true,
        onClick: () => { changeGroup(option.value); }
      }, option.label))),
    React.createElement('span', { style: styles.hint },
      `每次最多保留最近 ${PAGE_LIMIT} 条活动；命令 400 字符、错误 300 字符、单路径 200 条，全部在宿主侧截断。`
      + (state.fetchedAt ? `上次读取 ${formatDateTime(state.fetchedAt)}。` : '')),

    errorInfo
      ? React.createElement(Notice, { tone: 'error' },
        `读取文件与命令失败：${errorInfo.message}（${errorInfo.code}）${errorInfo.hint ? `。${errorInfo.hint}` : ''}`)
      : null,

    data && data.supported === false
      ? React.createElement(Notice, { tone: 'error' },
        `当前宿主没有提供文件与命令活动：${String(data.reason || '宿主未说明原因')}。`
        + '这属于宿主会话查询服务未装配，不是「这个会话没有活动」。')
      : null,

    data && data.supported !== false && data.found === false
      ? React.createElement(Notice, { tone: 'warn' },
        `读不到会话「${String(state.requestedId || '')}」的事件：${String(data.reason || '宿主未说明原因')}`)
      : null,

    state.loading === true
      ? React.createElement(Notice, { tone: 'hint' }, '正在读取宿主会话事件…')
      : null,

    !state.tested && state.loading !== true
      ? React.createElement(Notice, { tone: 'hint' },
        '输入会话编号后读取。设置页的插槽 owner props 只有 close()，拿不到当前会话编号，所以要手动填写。')
      : null,

    data && data.supported !== false && data.found !== false
      ? React.createElement(ActivitySummary, { data })
      : null,

    data && data.supported !== false && data.found !== false && !hasActivities
      ? React.createElement(Notice, { tone: 'hint' },
        '这个会话没有记录到可识别的文件编辑或命令活动（只识别写入类工具与命令类工具，读取类工具不计入）。')
      : null,

    data && data.supported !== false && data.found !== false && hasActivities
      ? React.createElement(ActivityList, { data, openKey, onToggle: toggle })
      : null);
}
