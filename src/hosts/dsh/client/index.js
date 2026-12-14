/**
 * 天工 DSH 客户端入口（浏览器端，由宿主模块表 materialize 后交给 Cordis）。
 *
 * 贡献两处插槽、三处注册：
 *
 * 1. `settings.section`（list / root）：设置页「天工」分区，内含宿主状态、用量总览、
 *    费用与缓存卡片、演进面板、开发服务器与最近日志。
 *    依据：`dsh-client-ui-settings/src/client/contract/slots.ts` —— kind 为 `list`、scope 为 `root`，
 *    owner props 只有 `{ close }`，注册项选项带 `id`、`order` 与本地化 `label`；
 *    该分区由 `settings.section.view` Factory 按 `id` 渲染。
 *
 * 2. `conversation.session.panel.section`（list / session）：会话面板里的「记忆」分栏。
 *    依据：`dsh-client-ui-session-panel/src/client/slots.ts` —— kind 为 `list`、scope 为 `session`，
 *    owner props 是 `{ presentation, dismissOverlay }`，注册项选项带 `id`、`order` 与必填 `label`；
 *    分栏没有内容时面板会连同标题一起隐藏。
 *
 *    同一插槽再注册一个「检索」分栏（id `tiangong-search`、order 130）：跨会话全文检索。
 *    两个分栏都挂在这一处 `slots.inject` 回调里（同一插槽只注入一次），各自独立 try/catch。
 *
 * 3. 编队视图不新建设置分区：作为一节直接渲染在现有 `TiangongSettings` 组件里
 *    （任务要求「现有 TiangongSettings 组件内追加一节，不要新建第二个设置分区」），
 *    由 `fleet-panel.js` 的 `FleetPanel` 提供。
 *
 * 未核实点（本文件不编造插槽名）：
 * - 核实方式：`cordis_inspect{platform:'client',provider:'Slots',method:'listSubTree'}` 在本机会话里
 *   只返回 provider 目录（客户端 inspector 没有连上页面），因此 slot 名与 kind 以随包发布的契约源码
 *   （上面两处 `src/client/...slots.ts`）加 `dsh/docs/subsystems/slots.zh.md` 的 Conversation 层级为准。
 * - 右侧栏（`sidebar.right.pane.tab` 等）需要先注册 tab 类型 `ctx.sidebarRightTabs.register`，
 *   其正文 slot 按 tab 类型 id 分发；本批不接右栏，故未使用。
 * - `conversation.session.panel.section.actions`（标题尾部内容）是 keyed slot，key 为本分栏 id，
 *   宿主会在悬停时用拖动手柄替换它，放常量文本意义不大，本批未注册。
 * - `settings.section.icon`（list / root，组件收 `{ size, active }`）未注册：不注册图标时外壳渲染默认图标。
 *
 * 约束：
 * - 不碰 innerHTML / outerHTML / insertAdjacentHTML，全部经 React 元素构建；
 * - 只使用宿主主题变量（`--dsw-alias-*`），React 由宿主模块表提供，不打包第二份；
 * - 组件崩溃不得拖垮宿主：数据读取都包在 try/catch 与状态里，注册也各自兜底。
 */

import React, { useEffect, useState } from 'react';
import { Card, Field, Notice, formatNumber, formatRatio, styles, tryConsole } from './api.js';
import { MemoryPanel } from './memory-panel.js';
import { SearchPanel } from './search-panel.js';
import { FleetPanel } from './fleet-panel.js';
import { FilesPanel } from './files-panel.js';
import { CostPanel } from './cost-panel.js';
import { EvolutionPanel } from './evolution-panel.js';
import { PolicyPanel } from './policy-panel.js';
import { FleetBoard } from './fleet-board.js';
import { ContextPanel } from './context-panel.js';
import { COMPOSER_SLOTS } from './composer-tools.js';

export { MemoryPanel } from './memory-panel.js';
export { SearchPanel, renderSearchBody } from './search-panel.js';
export { FleetPanel, renderFleetBody, buildLineageView } from './fleet-panel.js';
export { PolicyPanel } from './policy-panel.js';
export { FleetBoard } from './fleet-board.js';
export { ContextPanel, groupPointsByTurn } from './context-panel.js';
export { MemoryQuickOverlay, MemoryToolbarToggle, pickRecentMemories } from './composer-tools.js';
export { CostPanel } from './cost-panel.js';
export { EvolutionPanel } from './evolution-panel.js';

const SETTINGS_SECTION = 'settings.section';
const SESSION_PANEL_SECTION = 'conversation.session.panel.section';

/** 宿主与子系统状态卡。 */
function StatusCard(props) {
  const data = props.data;
  if (!data) return null;
  const host = data.host || {};
  const subsystems = data.subsystems || { ready: [], failed: [] };
  return React.createElement(Card, { title: '宿主与子系统' },
    React.createElement(Field, { label: '宿主', value: `${host.hostId || '不可知'}（profile: ${host.profile || '未设置'}）` }),
    React.createElement(Field, {
      label: '版本',
      value: `天工 ${host.pluginVersion || '不可知'}${host.dshVersion ? ` / DSH ${host.dshVersion}` : ''}`
    }),
    React.createElement(Field, { label: '总开关', value: data.enabled === false ? '关闭' : '开启' }),
    React.createElement(Field, { label: '已装配', value: (subsystems.ready || []).join('、'), empty: '（无）' }),
    React.createElement(Field, {
      label: '装配失败',
      value: (subsystems.failed || []).map((item) => `${item.id}: ${item.message}`).join('；'),
      empty: '（无）'
    }),
    React.createElement(Notice, { tone: 'hint' }, '共享库与其它宿主共用；原始会话、用量与缓存状态按宿主隔离。'));
}

/** 用量总览卡（按日 / 按项目 / 按模型）。 */
function UsageCard(props) {
  const data = props.data;
  if (!data) return null;
  if (data.supported !== true) {
    return React.createElement(Card, { title: '用量总览' },
      React.createElement(Notice, { tone: 'error' },
        `当前宿主未提供会话查询服务：${data.reason || '未知原因'}`));
  }
  const overview = data.overview || {};
  const totals = overview.totals || {};
  const days = (overview.days || []).filter((day) => day.sessions > 0).slice(-7);
  const projects = (overview.projects || []).slice(0, 6);
  const models = (overview.models || []).slice(0, 6);
  return React.createElement(Card, { title: `用量总览（最近 ${formatNumber((overview.range || {}).days || 14)} 天）` },
    React.createElement(Field, { label: '会话', value: `${formatNumber(totals.sessions)} 个（采集 ${formatNumber(data.sessions)} 个）` }),
    React.createElement(Field, { label: '输入 / 输出', value: `${formatNumber(totals.inputTokens)} / ${formatNumber(totals.outputTokens)} tokens` }),
    React.createElement(Field, {
      label: '缓存读取',
      value: `${formatNumber(totals.cacheReadTokens)} tokens（占比 ${formatRatio(overview.cacheHitRatio) || '不可知'}）`
    }),
    days.length
      ? React.createElement('table', { style: styles.table },
        React.createElement('thead', null, React.createElement('tr', null,
          React.createElement('th', { style: styles.th }, '日期'),
          React.createElement('th', { style: styles.th }, '会话'),
          React.createElement('th', { style: styles.th }, '输入'),
          React.createElement('th', { style: styles.th }, '输出'),
          React.createElement('th', { style: styles.th }, '缓存读'))),
        React.createElement('tbody', null, days.map((day) => React.createElement('tr', { key: day.date },
          React.createElement('td', { style: styles.td }, day.date),
          React.createElement('td', { style: styles.td }, formatNumber(day.sessions)),
          React.createElement('td', { style: styles.td }, formatNumber(day.inputTokens)),
          React.createElement('td', { style: styles.td }, formatNumber(day.outputTokens)),
          React.createElement('td', { style: styles.td }, formatNumber(day.cacheReadTokens))))))
      : React.createElement(Notice, { tone: 'hint' }, '近期没有采集到会话用量。'),
    projects.length
      ? React.createElement('div', null,
        React.createElement('div', { style: styles.subTitle }, '按项目'),
        React.createElement('table', { style: styles.table },
          React.createElement('tbody', null, projects.map((row) => React.createElement('tr', { key: row.project },
            React.createElement('td', { style: styles.td }, row.project),
            React.createElement('td', { style: styles.td }, `${formatNumber(row.sessions)} 会话`),
            React.createElement('td', { style: styles.td }, `${formatNumber(row.inputTokens)} 输入`))))))
      : null,
    models.length
      ? React.createElement('div', null,
        React.createElement('div', { style: styles.subTitle }, '按模型'),
        React.createElement('table', { style: styles.table },
          React.createElement('tbody', null, models.map((row) => React.createElement('tr', { key: row.model },
            React.createElement('td', { style: styles.td }, row.model),
            React.createElement('td', { style: styles.td }, `${formatNumber(row.inputTokens)} 输入`),
            React.createElement('td', { style: styles.td }, `${formatNumber(row.outputTokens)} 输出`))))))
      : null);
}

/** 开发服务器卡。 */
function DevServersCard(props) {
  const data = props.data || { recent: [], running: false };
  return React.createElement(Card, { title: '开发服务器' },
    React.createElement(Field, { label: '运行中', value: data.running ? '有' : '无' }),
    React.createElement(Field, { label: '最近事件', value: formatNumber((data.recent || []).length) }));
}

/** 最近日志卡。 */
function LogCard(props) {
  const lines = (props.data && props.data.lines) || [];
  return React.createElement(Card, { title: '最近日志' },
    lines.length
      ? React.createElement('pre', { style: styles.pre }, lines.slice(-40).join('\n'))
      : React.createElement(Notice, { tone: 'hint' }, '今天还没有日志。'));
}

/** 读取设置页要用的四份宿主数据；单份失败不影响其它卡片。 */
function useConsoleState() {
  const [state, setState] = useState({ loading: true, status: null, overview: null, logs: null, devServers: null, error: null });
  useEffect(() => {
    let cancelled = false;
    async function load() {
      const status = await tryConsole('status');
      const [overview, logs, devServers] = await Promise.all([
        tryConsole('insights.overview'),
        tryConsole('log.recent', { limit: 60 }),
        tryConsole('devservers.events')
      ]);
      if (cancelled) return;
      setState({
        loading: false,
        status: status.ok ? status.data : null,
        overview: overview.ok ? overview.data : null,
        logs: logs.ok ? logs.data : null,
        devServers: devServers.ok ? devServers.data : null,
        error: status.ok ? null : status.error
      });
    }
    load().catch((error) => {
      if (!cancelled) setState({ loading: false, status: null, overview: null, logs: null, devServers: null, error });
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return state;
}

/**
 * 设置页「天工」分区：宿主状态 + 用量 + 费用与缓存 + 演进 + 开发服务器 + 日志。
 */
export function TiangongSettings() {
  const state = useConsoleState();
  if (state.loading) {
    return React.createElement(Notice, { tone: 'hint' }, '正在读取天工状态…');
  }
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '16px', padding: '4px 0' } },
    state.error
      ? React.createElement(Notice, { tone: 'error' },
        `无法读取天工控制台：${state.error.message}（${state.error.code}）。若刚安装插件，请重载页面后重试。`)
      : React.createElement(Notice, { tone: 'ok' }, '已连接天工控制台。'),
    React.createElement(StatusCard, { data: state.status }),
    React.createElement(UsageCard, { data: state.overview }),
    React.createElement(CostPanel),
    React.createElement(EvolutionPanel),
    React.createElement(FleetPanel),
    React.createElement(FilesPanel),
    React.createElement(PolicyPanel),
    React.createElement(FleetBoard),
    React.createElement(ContextPanel),
    React.createElement(DevServersCard, { data: state.devServers }),
    React.createElement(LogCard, { data: state.logs }));
}

/**
 * 客户端插件主体。DSH 客户端 bundle 是惰性 CJS：执行时只登记 factory，
 * 真正运行要等宿主首次物化本模块，因此导出名固定为 apply 与 inject。
 */
export const name = '@tiangong/dsh';
export const inject = ['slots'];

/** 注册失败只记录到控制台，绝不把宿主插件装载一起拖垮。 */
function registerSafely(ctx, slotName, options, Component) {
  try {
    return ctx.slots.register(options, Component);
  } catch (error) {
    const reason = error && error.message ? error.message : String(error);
    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      console.error(`[tiangong] 无法注册插槽 ${slotName}：${reason}`);
    }
    return () => {};
  }
}

/**
 * 注册客户端插槽。
 * @param {{ slots: { inject: Function, register: Function } }} ctx Cordis 客户端上下文
 */
export function apply(ctx) {
  // 插槽服务或某个插槽在宿主版本里不存在时只跳过该入口，不能让客户端插件整体崩掉。
  const slots = ctx && ctx.slots;
  if (!slots || typeof slots.inject !== 'function') return;

  injectSafely(slots, SETTINGS_SECTION, () => registerSafely(ctx, SETTINGS_SECTION, {
    name: SETTINGS_SECTION,
    id: 'tiangong',
    order: 60,
    label: () => '天工'
  }, TiangongSettings));

  injectSafely(slots, SESSION_PANEL_SECTION, () => {
    registerSafely(ctx, SESSION_PANEL_SECTION, {
      name: SESSION_PANEL_SECTION,
      id: 'tiangong-memory',
      order: 120,
      label: () => '记忆'
    }, MemoryPanel);
    registerSafely(ctx, SESSION_PANEL_SECTION, {
      name: SESSION_PANEL_SECTION,
      id: 'tiangong-search',
      order: 130,
      label: () => '检索'
    }, SearchPanel);
  });

  // 会话输入区的紧凑入口：宿主原生负责三 Tab、草稿与分屏焦点，这里只加增量入口。
  for (const entry of COMPOSER_SLOTS) {
    injectSafely(slots, entry.name, () => registerSafely(ctx, entry.name, {
      name: entry.name,
      id: entry.id,
      order: entry.order,
      label: entry.label
    }, entry.Component));
  }
}

function injectSafely(slots, name, callback) {
  try {
    slots.inject(name, callback);
  } catch {
    // 宿主没有声明该插槽（或已失效）：跳过它，保留其它入口。
  }
}
