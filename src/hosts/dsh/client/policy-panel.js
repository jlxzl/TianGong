/**
 * 项目策略与自检清单卡片（设置页「天工」分区内的一节，B10）。
 *
 * 数据来源（见 src/hosts/dsh/console-ops.mjs）：
 * - `policy.snapshot`：共享 `resolveEffectivePolicy` 的四层合并结果。卡片按「键 × 四层」排表，
 *   每一格是本层给出的值，括号标出最终被更强层覆盖的项；「生效」「来源」两列是最终结果。
 * - `policy.checklist`：共享 `resolveReviewChecklistPath` 解析出的项目自检清单摘要。
 *
 * 失败口径：宿主没有注册操作、策略解析失败、清单缺失或编码无法识别时，都显示宿主给出的原因，
 * 不用空表或 0 条冒充「已读取」。组件不接收宿主 owner props，也不直接调用 fetch。
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  ActionButton, Card, Field, Notice, formatDateTime, formatNumber, styles, tryConsole
} from './api.js';

const INITIAL_STATE = {
  loading: true,
  snapshot: null,
  checklist: null,
  snapshotError: null,
  checklistError: null,
  loadedAt: 0
};

const LAYERS = ['global', 'profile', 'repo', 'private'];
const LAYER_LABELS = {
  global: '全局',
  profile: '画像（preset）',
  repo: '仓库',
  private: '本机'
};
const MAX_TABLE_ROWS = 40;

const CHECKLIST_SOURCE_LABELS = {
  policy: '由 .tiangong/policy.json 的 reviewChecklist 指定',
  tiangong: '.tiangong/review-checklist.md',
  docs: 'docs/review-checklist.md'
};

function layerLabel(layer) {
  return LAYER_LABELS[layer] || String(layer || '未知层');
}

function errorText(error) {
  if (!error) return '未知原因';
  const message = error.message ? String(error.message) : '未知原因';
  return error.code ? `${message}（${error.code}）` : message;
}

/** 策略值只会有布尔、数字、字符串；其余类型按 JSON 显示，不猜测语义。 */
function displayValue(value) {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'boolean') return value ? '开' : '关';
  if (typeof value === 'number') return formatNumber(value);
  if (typeof value === 'string') return value || '（空）';
  try {
    return JSON.stringify(value);
  } catch {
    return '（无法显示）';
  }
}

/** 某一层在某个键上的值；被更强层覆盖时在值后面标注。 */
function sourceValue(source, key) {
  if (!source || !source.values || !Object.prototype.hasOwnProperty.call(source.values, key)) return '—';
  const text = displayValue(source.values[key]);
  const overridden = Array.isArray(source.overridden) && source.overridden.includes(key);
  return overridden ? `${text}（被覆盖）` : text;
}

/** 四层来源表：一行一个策略键，列是各层值、最终生效值、来源与仓库收紧标记。 */
function LayerTable(props) {
  const sources = Array.isArray(props.sources) ? props.sources : [];
  const entries = Array.isArray(props.entries) ? props.entries : [];
  if (entries.length === 0) {
    return React.createElement(Notice, { tone: 'hint' }, '宿主没有返回可展示的策略键。');
  }
  const byLayer = new Map(sources.map((source) => [source.layer, source]));
  const rows = entries.slice(0, MAX_TABLE_ROWS);
  const header = (text, key) => React.createElement('th', { key, style: styles.th }, text);
  const cell = (text, key) => React.createElement('td', { key, style: styles.td }, text);

  return React.createElement('div', { style: { overflowX: 'auto' } },
    React.createElement('table', { style: styles.table },
      React.createElement('thead', null,
        React.createElement('tr', null,
          header('策略键', 'key'),
          LAYERS.map((layer) => header(layerLabel(layer), layer)),
          header('生效', 'effective'),
          header('来源', 'source'),
          header('标记', 'marker'))),
      React.createElement('tbody', null,
        rows.map((entry) => React.createElement('tr', { key: entry.key },
          cell(entry.label || entry.key, 'key'),
          LAYERS.map((layer) => cell(sourceValue(byLayer.get(layer), entry.key), layer)),
          React.createElement('td', { key: 'effective', style: { ...styles.td, fontWeight: 600 } }, displayValue(entry.value)),
          cell(layerLabel(entry.source), 'source'),
          cell(entry.tightenOnly === true ? '仓库仅可收紧' : '', 'marker'))))),
    entries.length > rows.length
      ? React.createElement(Notice, { tone: 'hint' }, `只显示前 ${formatNumber(rows.length)} 个键，共 ${formatNumber(entries.length)} 个。`)
      : null);
}

/** 每层「被更强层覆盖」的键；只列前若干项，避免把整张设置树铺满。 */
function ConflictList(props) {
  const sources = Array.isArray(props.sources) ? props.sources : [];
  const rows = sources
    .filter((source) => Array.isArray(source.overridden) && source.overridden.length > 0)
    .map((source) => `${layerLabel(source.layer)}：${source.overridden.slice(0, 12).join('、')}${source.overridden.length > 12 ? ' 等' : ''}`);
  if (rows.length === 0) {
    return React.createElement(Notice, { tone: 'hint' }, '四层之间没有值冲突：每层给出的值要么是最终生效值，要么与生效值相同。');
  }
  return React.createElement('ul', { style: styles.list },
    rows.map((row) => React.createElement('li', { key: row, style: styles.hint }, row)));
}

/** 共享实现记录的拒绝/忽略清单。 */
function PolicyAlerts(props) {
  const snapshot = props.snapshot || {};
  const alerts = [];
  if (Array.isArray(snapshot.relaxedKeys) && snapshot.relaxedKeys.length > 0) {
    alerts.push({ key: 'relaxed', text: `仓库层尝试放宽、已被拒绝（保留全局值）：${snapshot.relaxedKeys.join('、')}` });
  }
  if (Array.isArray(snapshot.deniedKeys) && snapshot.deniedKeys.length > 0) {
    alerts.push({ key: 'denied', text: `尝试覆盖硬拒绝键、已被忽略：${snapshot.deniedKeys.join('、')}` });
  }
  if (Array.isArray(snapshot.ignoredKeys) && snapshot.ignoredKeys.length > 0) {
    alerts.push({ key: 'ignored', text: `不在仓库白名单内、已被忽略：${snapshot.ignoredKeys.join('、')}` });
  }
  if (alerts.length === 0) return null;
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
    alerts.map((item) => React.createElement(Notice, { key: item.key, tone: 'warn' }, item.text)));
}

/** 项目自检清单：缺失、读取失败、已读取三种形态互斥展示。 */
function ChecklistBlock(props) {
  const data = props.data;
  if (!data) {
    return props.error
      ? React.createElement(Notice, { tone: 'error' }, `读取项目自检清单失败：${errorText(props.error)}`)
      : React.createElement(Notice, { tone: 'hint' }, '正在读取项目自检清单…');
  }
  if (data.supported === false) {
    return React.createElement(Notice, { tone: 'error' }, `项目自检清单不可用：${data.reason || '宿主未说明原因'}`);
  }
  const rel = data.rel || '.tiangong/review-checklist.md';
  if (data.exists !== true) {
    return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
      React.createElement(Field, { label: '清单路径', value: rel }),
      React.createElement(Notice, { tone: 'hint' }, data.reason || '项目没有自检清单。'),
      React.createElement(Notice, { tone: 'hint' },
        '审查前建议新建项目自检清单；条目会随项目一起纳入版本控制，审查专家按条目逐项核对。'));
  }
  if (data.readFailed === true) {
    return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
      React.createElement(Field, { label: '清单路径', value: rel }),
      React.createElement(Notice, { tone: 'error' }, data.reason || '自检清单读取失败。'));
  }

  const sections = Array.isArray(data.sections) ? data.sections : [];
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
    React.createElement(Field, { label: '清单路径', value: rel }),
    React.createElement(Field, {
      label: '路径来源',
      value: CHECKLIST_SOURCE_LABELS[data.source] || data.source || '共享实现未给出'
    }),
    React.createElement(Field, { label: '条目', value: `${formatNumber(data.itemCount)} 条` }),
    data.truncated === true
      ? React.createElement(Notice, { tone: 'warn' }, '清单超过读取上限，只展示了前一部分条目。')
      : null,
    sections.length === 0
      ? React.createElement(Notice, { tone: 'hint' }, '清单里没有识别到条目；支持 Markdown 标题与列表/任务列表。')
      : sections.map((section) => React.createElement('div', { key: `${section.title}-${section.level}`, style: styles.itemBox },
        React.createElement('div', { style: styles.subTitle }, `${section.title}（${formatNumber(section.items.length)} 条）`),
        React.createElement('ul', { style: styles.list },
          section.items.map((item, index) => React.createElement('li', {
            key: `${section.title}-${index}`,
            style: styles.hint
          }, item.checked === true ? `已完成：${item.text}` : item.checked === false ? `未完成：${item.text}` : item.text))))));
}

function SnapshotBlock(props) {
  const snapshot = props.data;
  if (!snapshot) {
    return props.error
      ? React.createElement(Notice, { tone: 'error' }, `读取策略快照失败：${errorText(props.error)}`)
      : null;
  }
  if (snapshot.supported === false) {
    return React.createElement(Notice, { tone: 'error' }, `策略快照不可用：${snapshot.reason || '宿主未说明原因'}`);
  }

  const stackTags = Array.isArray(snapshot.stackTags) ? snapshot.stackTags : [];
  const agentPreset = snapshot.agentPreset && snapshot.agentPreset !== 'unknown'
    ? snapshot.agentPreset
    : '不可知（DSH 未把会话 agentPreset 暴露给插件）';
  const projectPolicyState = snapshot.policyEnabled === false ? '关闭' : snapshot.policyEnabled === true ? '开启' : '不可知';
  const repoOverrideState = snapshot.allowRepoOverride === false ? '否' : snapshot.allowRepoOverride === true ? '是' : '不可知';

  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
    React.createElement(Notice, { tone: 'hint' },
      `生效画像 ${snapshot.profile || '不可知'}（来源 ${layerLabel(snapshot.profileSource)}）；宿主 agentPreset：${agentPreset}。`),
    snapshot.lightModeSuggestion && snapshot.lightModeSuggestion.shouldSuggest === true
      ? React.createElement(Notice, { tone: 'warn' }, `轻量模式建议：${snapshot.lightModeSuggestion.reason || '共享规则给出建议'}`)
      : null,
    React.createElement(Field, { label: '工作区', value: snapshot.workspaceRoot || '', empty: '（未指定工作区）' }),
    React.createElement(Field, { label: '技术栈标签', value: stackTags.join('、'), empty: '（仓库未声明）' }),
    React.createElement(Field, {
      label: '四层开关',
      value: `项目策略 ${projectPolicyState}；允许仓库覆盖 ${repoOverrideState}；仓库层 ${snapshot.hasRepoConfig ? '已配置' : '未配置'}；本机层 ${snapshot.hasPrivateOverlay ? '已配置' : '未配置'}`
    }),
    React.createElement('div', { style: styles.subTitle }, '四层来源与生效值'),
    React.createElement(LayerTable, { sources: snapshot.sources, entries: snapshot.entries }),
    React.createElement(PolicyAlerts, { snapshot }),
    React.createElement('div', { style: styles.subTitle }, '被覆盖项'),
    React.createElement(ConflictList, { sources: snapshot.sources }),
    Array.isArray(snapshot.notes) && snapshot.notes.length > 0
      ? React.createElement('div', null,
        React.createElement('div', { style: styles.subTitle }, '说明'),
        React.createElement('ul', { style: styles.list },
          snapshot.notes.map((note) => React.createElement('li', { key: note, style: styles.hint }, note))))
      : null);
}

/**
 * 项目策略与自检清单面板。自行读取 `/tg/api`，不接收宿主的 owner props。
 */
export function PolicyPanel() {
  const [state, setState] = useState(INITIAL_STATE);
  const [seq, setSeq] = useState(0);

  const load = useCallback(async () => {
    const [snapshot, checklist] = await Promise.all([
      tryConsole('policy.snapshot', {}),
      tryConsole('policy.checklist', {})
    ]);
    return { snapshot, checklist };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setState((previous) => ({ ...previous, loading: true }));
    load().then((outcome) => {
      if (cancelled) return;
      setState({
        loading: false,
        snapshot: outcome.snapshot.ok ? outcome.snapshot.data : null,
        checklist: outcome.checklist.ok ? outcome.checklist.data : null,
        snapshotError: outcome.snapshot.error,
        checklistError: outcome.checklist.error,
        loadedAt: Date.now()
      });
    }).catch((error) => {
      if (cancelled) return;
      setState({
        loading: false,
        snapshot: null,
        checklist: null,
        snapshotError: error,
        checklistError: error,
        loadedAt: Date.now()
      });
    });
    return () => {
      cancelled = true;
    };
  }, [load, seq]);

  return React.createElement(Card, {
    title: '项目策略与自检清单',
    extra: React.createElement('span', { style: styles.hint }, state.loadedAt ? `上次读取 ${formatDateTime(state.loadedAt)}` : '尚未读取')
  },
  React.createElement('div', { style: styles.actions },
    React.createElement(ActionButton, {
      onClick: () => { setSeq((value) => value + 1); },
      busy: state.loading === true,
      busyText: '正在读取…'
    }, '重新读取')),
  state.loading === true
    ? React.createElement(Notice, { tone: 'hint' }, '正在读取项目策略与自检清单…')
    : React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '10px' } },
      React.createElement(SnapshotBlock, { data: state.snapshot, error: state.snapshotError }),
      React.createElement('div', { style: styles.subTitle }, '项目自检清单'),
      React.createElement(ChecklistBlock, { data: state.checklist, error: state.checklistError })));
}
