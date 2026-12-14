/**
 * 主动演进面板（设置页「天工」内）。
 *
 * 数据来源（均已核实的控制台操作，见 src/hosts/dsh/console-ops.mjs）：
 * - `evolution.status`：开关、排程、自动门禁（`automatic`）、余额可用性（`balance`）、
 *   最近一次运行、收件箱计数、证据计数与未支持能力清单。
 * - `evolution.inbox`：按状态列收件箱（pending / approved / rejected），每条带 `version`。
 * - `evolution.decide`：审批或驳回单条提案，必须带 `version`；版本不符时宿主返回
 *   `VERSION_CONFLICT` 且不写库。
 * - `evolution.semantic.status/start/complete`：语义提炼回合的手动链路
 *   （创建回合 -> 在会话里执行提示词 -> 回收本轮报告）。
 *
 * 余额口径：DSH 没有已接线的余额来源，宿主在 `balance.available === false` 时给出原因，
 * 自动提炼按「余额不可知」暂停。本面板必须把这句「自动消耗已暂停」和原因原样显示，
 * 不能显示成余额 0 或「已用尽」。
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  ActionButton, Card, Field, Notice, describeError, formatDateTime, formatNumber, styles, tryConsole
} from './api.js';

const INBOX_PAGE = 8;

const EMPTY_STATE = {
  loading: true,
  status: null,
  inbox: null,
  semantic: null,
  statusError: null,
  inboxError: null,
  semanticError: null,
  checkedAt: 0
};

function minutesOf(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  return `${Math.round(n / 60000)} 分钟`;
}

/** 开关明细：只显示宿主给了的字段，缺字段显示「不可知」。 */
function SwitchRows(props) {
  const switches = props.switches;
  if (!switches) return React.createElement(Notice, { tone: 'hint' }, '宿主没有读到天工设置，开关状态不可知。');
  const rows = [
    ['总开关', switches.enabled],
    ['命令守卫', switches.guardEnabled],
    ['演进模块', switches.evolutionEnabled],
    ['自动演进', switches.autoEvolveEnabled],
    ['摩擦采集', switches.frictionCollectionEnabled]
  ];
  return React.createElement('div', null,
    rows.map(([label, value]) => React.createElement(Field, {
      key: label,
      label,
      value: value === true ? '开启' : value === false ? '关闭' : '',
      empty: '不可知'
    })),
    React.createElement(Field, { label: '挖掘间隔', value: switches.miningIntervalHours ? `${switchToText(switches.miningIntervalHours)} 小时` : '', empty: '不可知' }),
    React.createElement(Field, { label: '收件箱软上限', value: switches.inboxSoftCap ? formatNumber(switches.inboxSoftCap) : '', empty: '不可知' }));
}

function switchToText(value) {
  const n = Number(value);
  return Number.isFinite(n) ? String(n) : String(value);
}

/** 自动门禁：放行与暂停两种形态；余额不可知时单独点名。 */
function GateBlock(props) {
  const automatic = props.status.automatic || {};
  const balance = props.status.balance || {};
  const reasons = Array.isArray(automatic.reasons) ? automatic.reasons : [];
  const codes = Array.isArray(automatic.codes) ? automatic.codes : [];
  const paused = automatic.paused === true || automatic.allowed !== true;
  const balanceUnknown = balance.available !== true;

  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
    React.createElement(Field, {
      label: '自动演进',
      value: paused ? '已暂停' : '允许自动运行'
    }),
    balanceUnknown
      ? React.createElement(Notice, { tone: 'warn' },
        `自动消耗已暂停：${balance.reason || automatic.message || '宿主没有说明余额不可知的原因'}`)
      : null,
    paused
      ? React.createElement(Notice, { tone: 'warn' },
        automatic.message
          ? `暂停原因：${automatic.message}`
          : '宿主没有给出暂停原因。')
      : null,
    reasons.length > 0
      ? React.createElement('ul', { style: styles.list }, reasons.map((reason, index) => React.createElement('li', {
        key: `${codes[index] || index}-${reason}`, style: styles.hint
      }, codes[index] ? `${reason}（${codes[index]}）` : reason)))
      : null);
}

/** 单条提案：批准 / 驳回，带版本，冲突时提示刷新。 */
function InboxRow(props) {
  const item = props.item;
  const busy = props.busy;
  return React.createElement('li', { style: styles.itemBox },
    React.createElement('div', { style: styles.row },
      React.createElement('span', { style: styles.value }, `#${item.id} ${item.title || '（无标题）'}`),
      React.createElement('span', { style: styles.hint }, item.targetKind || '')),
    React.createElement('div', { style: styles.hint },
      `${formatDateTime(item.createdMs) || '时间不可知'}｜工作区 ${item.workspaceHash ? item.workspaceHash.slice(0, 8) : '不可知'}`),
    React.createElement('div', { style: styles.actions },
      React.createElement(ActionButton, {
        onClick: () => { props.onDecide(item, 'approve'); },
        busy: busy === `decide-${item.id}`,
        busyText: '审批中…',
        disabled: busy !== ''
      }, '批准'),
      React.createElement(ActionButton, {
        tone: 'danger',
        onClick: () => { props.onDecide(item, 'reject'); },
        disabled: busy !== ''
      }, '驳回')));
}

/** 语义提炼回合的手动链路。 */
function SemanticBlock(props) {
  const data = props.semantic;
  if (!data) {
    return React.createElement(Notice, { tone: 'hint' }, props.error
      ? '语义提炼状态读取失败，原因见上方。'
      : '宿主没有返回语义提炼状态。');
  }
  const last = data.lastResult || null;
  const prompt = props.prompt || '';
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
    React.createElement(Field, { label: '执行引擎', value: data.engine === 'injected' ? '已注入（可自动执行）' : '未注入（只能手动链路）' }),
    React.createElement(Field, {
      label: '进行中的回合',
      value: data.inProgress === true
        ? `#${data.runId}，开始于 ${formatDateTime(data.startedMs) || '不可知'}${data.stale ? '（已超时，可能已中断）' : ''}`
        : '无',
      empty: '不可知'
    }),
    last
      ? React.createElement(Field, {
        label: '最近回合',
        value: `#${last.runId}：${last.status || '状态未知'}${last.reason ? `（${last.reason}）` : ''}`
      })
      : React.createElement(Field, { label: '最近回合', value: '', empty: '还没有回合记录' }),
    last && (last.accepted || last.deduplicated || last.rejected)
      ? React.createElement(Field, {
        label: '回合结果',
        value: `采纳 ${formatNumber(last.accepted)}、去重 ${formatNumber(last.deduplicated)}、拒绝 ${formatNumber(last.rejected)}`
      })
      : null,
    React.createElement('div', { style: styles.actions },
      React.createElement(ActionButton, {
        onClick: () => { props.onStart(true); },
        busy: props.busy === 'semantic-start-dry',
        busyText: '创建中…',
        disabled: props.busy !== ''
      }, '创建回合（不执行）'),
      React.createElement(ActionButton, {
        onClick: () => { props.onStart(false); },
        busy: props.busy === 'semantic-start-run',
        busyText: '执行中…',
        disabled: props.busy !== ''
      }, '创建并执行'),
      React.createElement('input', {
        type: 'number',
        min: 1,
        value: props.runIdInput,
        onChange: (event) => { props.onRunIdChange(event.target.value); },
        style: {
          ...styles.button,
          cursor: 'text',
          width: '120px',
          fontVariantNumeric: 'tabular-nums'
        },
        'aria-label': '要回收的回合编号'
      }),
      React.createElement(ActionButton, {
        onClick: () => { props.onComplete(); },
        busy: props.busy === 'semantic-complete',
        busyText: '回收中…',
        disabled: props.busy !== ''
      }, '回收本轮')),
    prompt
      ? React.createElement('div', null,
        React.createElement('div', { style: styles.subTitle }, '本回合提示词（复制到会话里执行，再回来回收）'),
        React.createElement('pre', { style: styles.pre }, prompt.length > 4000 ? `${prompt.slice(0, 4000)}\n…（已截断，完整内容见回合目录）` : prompt))
      : null);
}

/**
 * 演进面板：自动门禁、收件箱审批与语义提炼手动链路。
 */
export function EvolutionPanel() {
  const [state, setState] = useState(EMPTY_STATE);
  const [seq, setSeq] = useState(0);
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState('');
  const [actionError, setActionError] = useState(null);
  const [prompt, setPrompt] = useState('');
  const [runIdInput, setRunIdInput] = useState('');
  const [showAll, setShowAll] = useState(false);

  const load = useCallback(async () => {
    const [status, inbox, semantic] = await Promise.all([
      tryConsole('evolution.status'),
      tryConsole('evolution.inbox', { status: 'pending', limit: 40 }),
      tryConsole('evolution.semantic.status')
    ]);
    return { status, inbox, semantic };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setState((prev) => ({ ...prev, loading: true }));
    load().then((outcome) => {
      if (cancelled) return;
      setState({
        loading: false,
        status: outcome.status.ok ? outcome.status.data : null,
        inbox: outcome.inbox.ok ? outcome.inbox.data : null,
        semantic: outcome.semantic.ok ? outcome.semantic.data : null,
        statusError: outcome.status.error,
        inboxError: outcome.inbox.error,
        semanticError: outcome.semantic.error,
        checkedAt: Date.now()
      });
      const running = outcome.semantic.ok && outcome.semantic.data && outcome.semantic.data.inProgress
        ? String(outcome.semantic.data.runId || '')
        : '';
      if (running) setRunIdInput((prev) => (prev ? prev : running));
    }).catch((error) => {
      if (cancelled) return;
      setState({
        loading: false,
        status: null,
        inbox: null,
        semantic: null,
        statusError: error,
        inboxError: error,
        semanticError: error,
        checkedAt: Date.now()
      });
    });
    return () => {
      cancelled = true;
    };
  }, [load, seq]);

  const reload = useCallback(() => { setSeq((value) => value + 1); }, []);

  const decide = useCallback(async (item, decision) => {
    setBusy(`decide-${item.id}`);
    setNote('');
    setActionError(null);
    const result = await tryConsole('evolution.decide', {
      id: item.id,
      decision,
      version: item.version,
      reason: decision === 'approve' ? '面板批准' : '面板驳回'
    });
    setBusy('');
    if (!result.ok) {
      setActionError(result.error);
      reload();
      return;
    }
    const data = result.data || {};
    setNote(`提案 #${item.id} 已${decision === 'approve' ? '批准' : '驳回'}（状态 ${data.status || '未知'}）。`);
    reload();
  }, [reload]);

  const startSemantic = useCallback(async (dryRun) => {
    setBusy(dryRun ? 'semantic-start-dry' : 'semantic-start-run');
    setNote('');
    setActionError(null);
    setPrompt('');
    const result = await tryConsole('evolution.semantic.start', dryRun ? { dryRun: true } : {});
    setBusy('');
    if (!result.ok) {
      setActionError(result.error);
      reload();
      return;
    }
    const data = result.data || {};
    if (data.prompt) setPrompt(String(data.prompt));
    if (Number.isSafeInteger(Number(data.runId)) && Number(data.runId) > 0) setRunIdInput(String(data.runId));
    setNote(data.stage === 'imported'
      ? `回合 #${data.runId} 已执行并导入：采纳 ${formatNumber(data.accepted)}、去重 ${formatNumber(data.deduplicated)}。`
      : `回合 #${data.runId} 已创建（${data.reason || '等待执行'}）：${data.prompt ? '把提示词复制到会话里执行，完成后回收本轮。' : '宿主没有返回提示词。'}`);
    reload();
  }, [reload]);

  const completeSemantic = useCallback(async () => {
    const runId = Math.trunc(Number(runIdInput));
    setNote('');
    setActionError(null);
    if (!Number.isSafeInteger(runId) || runId <= 0) {
      setActionError({ code: 'INVALID_ARGUMENT', message: '请填写有效的回合编号（正整数）。', hint: '' });
      return;
    }
    setBusy('semantic-complete');
    const result = await tryConsole('evolution.semantic.complete', { runId });
    setBusy('');
    if (!result.ok) {
      setActionError(result.error);
      return;
    }
    const data = result.data || {};
    if (data.ok === true) {
      setNote(`回合 #${runId} 已回收：采纳 ${formatNumber(data.accepted)}、去重 ${formatNumber(data.deduplicated)}${data.replayed ? '（重放，未重复导入）' : ''}。`);
    } else {
      const recovery = data.recoveryEntry || (data.recovery === 'provide_conversation'
        ? '在 report 里带上产出本轮的会话编号（conversationId），再回收一次。'
        : '先核对本回合目录与会话回报，不要新建回合。');
      setNote('');
      setActionError({
        code: String(data.reason || 'RESULT_UNKNOWN'),
        message: `${data.error || '结果不明'}；${recovery}`,
        hint: ''
      });
    }
    reload();
  }, [reload, runIdInput]);

  const status = state.status;
  const inbox = state.inbox;
  const failure = state.statusError || state.inboxError || state.semanticError;
  const pendingItems = inbox && Array.isArray(inbox.items) ? inbox.items : [];
  const latestFromStatus = status && status.inbox && Array.isArray(status.inbox.latest) ? status.inbox.latest : [];
  const inboxUnknown = Boolean(status && status.inbox && status.inbox.known === false);
  const visible = showAll ? pendingItems : pendingItems.slice(0, INBOX_PAGE);
  const failureInfo = failure ? describeError(failure) : null;

  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '12px' } },
    React.createElement('div', { style: styles.actions },
      React.createElement(ActionButton, {
        onClick: reload,
        busy: state.loading === true,
        busyText: '读取中…'
      }, '刷新'),
      React.createElement('span', { style: styles.hint },
        state.checkedAt ? `上次读取 ${formatDateTime(state.checkedAt)}` : '尚未读取')),
    failureInfo
      ? React.createElement(Notice, { tone: 'error' },
        `读取演进状态失败：${failureInfo.message}（${failureInfo.code}）${failureInfo.hint ? `。${failureInfo.hint}` : ''}`)
      : null,
    status && Array.isArray(status.readErrors) && status.readErrors.length > 0
      ? React.createElement(Notice, { tone: 'error' },
        `演进数据读取失败：${status.readErrors.map((item) => String(item && item.message ? item.message : item)).join('；')}`)
      : null,
    note ? React.createElement(Notice, { tone: 'ok' }, note) : null,
    actionError
      ? React.createElement(Notice, { tone: 'error' },
        `${actionError.message}${actionError.code ? `（${actionError.code}）` : ''}`)
      : null,

    React.createElement(Card, { title: '自动演进' },
      status
        ? React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
          React.createElement(Field, { label: '宿主总开关', value: status.enabled === true ? '开启' : '关闭' }),
          status.error ? React.createElement(Notice, { tone: 'error' }, `读取设置失败：${status.error}`) : null,
          React.createElement(GateBlock, { status }),
          React.createElement(Field, {
            label: '定时排程',
            value: status.scheduler && status.scheduler.scheduled
              ? `已排程，每 ${minutesOf(status.scheduler.intervalMs) || '未知间隔'}${status.scheduler.running ? '，当前有回合在运行' : ''}`
              : '未排程（只能手动触发）'
          }),
          status.scheduler && status.scheduler.lastError
            ? React.createElement(Notice, { tone: 'error' }, `上一次定时检查失败：${status.scheduler.lastError}`)
            : null,
          React.createElement(Field, {
            label: '收件箱',
            value: status.inbox && status.inbox.known !== false
              ? `待审 ${formatNumber(status.inbox.pending)}、已批准 ${formatNumber(status.inbox.approved)}、已驳回 ${formatNumber(status.inbox.rejected)}`
              : '',
            empty: '不可知'
          }),
          React.createElement(Field, {
            label: '证据',
            value: status.signals && status.signals.known !== false
              ? `共 ${formatNumber(status.signals.total)} 条，未处理 ${formatNumber(status.signals.unprocessed)}，够门槛待提炼 ${formatNumber(status.signals.pendingEvolve)}`
              : '',
            empty: '不可知'
          }),
          React.createElement(Field, {
            label: '上次运行',
            value: status.lastRun && status.lastRunKnown !== false
              ? `${formatDateTime(status.lastRun.ts) || '时间不可知'}（${status.lastRun.trigger || '触发方式未知'}）：提案 ${formatNumber(Array.isArray(status.lastRun.proposals) ? status.lastRun.proposals.length : status.lastRun.proposals || 0)} 条`
              : '',
            empty: status.lastRunKnown === false ? '不可知（读取失败，原因见上方）' : '还没有运行记录'
          }),
          React.createElement(SwitchRows, { switches: status.switches }))
        : React.createElement(Notice, { tone: 'hint' }, state.loading ? '正在读取演进状态…' : '宿主没有返回演进状态。')),

    React.createElement(Card, { title: inboxUnknown ? '收件箱（待审计数不可知）' : `收件箱（待审 ${pendingItems.length > 0 ? formatNumber(pendingItems.length) : formatNumber(status && status.inbox ? status.inbox.pending : 0)} 条）` },
      state.inboxError
        ? React.createElement(Notice, { tone: 'error' },
          `收件箱读取失败：${state.inboxError.message}（${state.inboxError.code}）。${latestFromStatus.length > 0 ? '下面只显示状态里的最近几条，不能审批。' : ''}`)
        : null,
      pendingItems.length === 0
        ? React.createElement(Notice, { tone: 'hint' },
          state.inboxError || inboxUnknown
            ? '收件箱接口不可用，无法确认是否有待审提案。'
            : '没有待审提案。确定性挖掘与手动提案在写入前会先到这里等审批。')
        : React.createElement('ul', { style: styles.list }, visible.map((item) => React.createElement(InboxRow, {
          key: item.id,
          item,
          busy,
          onDecide: decide
        }))),
      pendingItems.length > INBOX_PAGE
        ? React.createElement('div', { style: styles.actions },
          React.createElement(ActionButton, {
            onClick: () => { setShowAll((value) => !value); }
          }, showAll ? '只看前几条' : `显示其余 ${formatNumber(pendingItems.length - INBOX_PAGE)} 条`))
        : null,
      state.inboxError && latestFromStatus.length > 0
        ? React.createElement('ul', { style: styles.list }, latestFromStatus.map((item) => React.createElement('li', {
          key: item.id, style: styles.itemBox
        }, React.createElement('span', { style: styles.value }, `#${item.id} ${item.title || '（无标题）'}`))))
        : null),

    React.createElement(Card, { title: '语义提炼回合' },
      React.createElement(SemanticBlock, {
        semantic: state.semantic,
        error: state.semanticError,
        prompt,
        busy,
        runIdInput,
        onStart: startSemantic,
        onComplete: completeSemantic,
        onRunIdChange: setRunIdInput
      }),
      React.createElement(Notice, { tone: 'hint' },
        '手动链路的顺序是：创建回合、把提示词放到会话里执行、写回报告文件、再回收本轮。'
        + '回收失败时不要新建回合，先核对回合目录里的 proposals.json。')));
}
