/**
 * 记忆分栏（会话面板 `conversation.session.panel.section`）。
 *
 * ## 插槽依据（已核实）
 *
 * - `dsh-client-ui-session-panel/src/client/slots.ts`：`conversation.session.panel.section` 是
 *   `kind: 'list'`、`scope: 'session'`；注册项选项带 `id`、`order`、必填 `label`；
 *   组件从 owner props 收到 `presentation`（`docked` / `overlay`）与 `dismissOverlay()`。
 * - `dsh/docs/subsystems/conversation.zh.md` 的 Conversation 层级同样把它列在
 *   `conversation.chat.aside` 之下，无内容时不渲染，标题随之隐藏。
 *
 * ## 数据来源（`memory.console.handle` 的记忆台方法，见 src/sidecar/memory-console-rpc.mjs）
 *
 * - `evolution.getConsoleState`：`{ instantMemoryEnabled, recentSaved, recentAuto, fileIssues, externalHints }`，
 *   参数可带 `workspaceHash`（只影响两份近期列表的过滤）。
 * - `evolution.getMemoryDetail`：`{ memory, file, revisions, events, duplicateTarget, external }`。
 * - `evolution.setMemoryPinned`：`{ id, pinned }`；`evolution.setMemoryTier`：`{ id, tier }`（只允许 T0–T2）；
 *   `evolution.deleteMemory`：`{ id, reason }`，仓库共享记忆第一次会返回
 *   `{ ok:false, requiresConfirmation:true, targetPath, sharedVersion, message }`，需带
 *   `confirmSharedWrite: true` 与 `sharedVersion` 再调一次。
 *
 * ## 未核实
 *
 * - 宿主没有暴露「当前会话工作区 → workspaceHash」的接口：`workspaceHash` 是
 *   sha256(realpath, 小写).slice(0,16)（src/core/workspace-key.mjs），浏览器侧没有 realpath，
 *   无法复算。因此本分栏只能按「近期记忆里出现的工作区哈希」提供筛选，默认列出全部工作区，
 *   并在界面上写明这一点，不假装知道当前工作区。
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  ActionButton, Field, Notice, describeError, formatDateTime, formatShortHash, styles, tryConsole
} from './api.js';

const ROW_LIMIT = 5;
const SOFT_TIERS = ['T0', 'T1', 'T2'];

const ACTION_LABELS = Object.freeze({
  create: '新建',
  update: '修订',
  forget: '删除',
  migrate: '迁移导入',
  tier_change: '自动调档',
  tier_rollback: '档位回滚',
  guard_narrow: '守卫收窄',
  review: '整组复审',
  review_rollback: '复审撤销',
  rule_patch: '规则补丁',
  rule_patch_undo: '规则补丁撤销'
});

function actionLabel(action) {
  const key = String(action || '').trim();
  return ACTION_LABELS[key] || key || '动作未知';
}

/** 把两份近期修订按记忆编号去重，保留时间较新的一条。 */
function foldRevisions(saved, auto) {
  const map = new Map();
  for (const [kind, list] of [['saved', saved], ['auto', auto]]) {
    for (const rev of Array.isArray(list) ? list : []) {
      const memoryId = Number(rev && rev.memoryId);
      if (!Number.isSafeInteger(memoryId) || memoryId <= 0) continue;
      const ts = Number(rev.ts) || 0;
      const current = map.get(memoryId);
      if (current && current.ts >= ts) continue;
      map.set(memoryId, {
        memoryId,
        revisionId: Number(rev.revisionId) || 0,
        ts,
        action: String(rev.action || ''),
        actor: String(rev.actor || ''),
        reason: String(rev.reason || ''),
        title: String(rev.title || ''),
        scope: String(rev.scope || ''),
        workspaceHash: String(rev.workspaceHash || ''),
        memoryExists: rev.memoryExists !== false,
        kind
      });
    }
  }
  return [...map.values()].sort((left, right) => right.ts - left.ts);
}

/** 工作区筛选条：只列出近期记忆里出现过的工作区哈希。 */
function WorkspaceFilter(props) {
  const hashes = props.hashes;
  if (hashes.length === 0) return null;
  return React.createElement('div', { style: styles.actions },
    React.createElement(ActionButton, {
      tone: props.value ? 'normal' : 'active',
      onClick: () => { props.onChange(''); }
    }, '全部工作区'),
    hashes.map((hash) => React.createElement(ActionButton, {
      key: hash,
      tone: props.value === hash ? 'active' : 'normal',
      onClick: () => { props.onChange(hash); }
    }, formatShortHash(hash))));
}

/** 一行记忆：标题 + 事实行 + 展开后的详情与操作。 */
function MemoryRow(props) {
  const row = props.row;
  const detail = props.detail;
  const open = props.open;
  return React.createElement('li', { style: styles.itemBox },
    React.createElement('div', { style: styles.row },
      React.createElement('span', { style: styles.value }, row.title || '（无标题）'),
      React.createElement('span', { style: styles.hint }, `#${row.memoryId}`)),
    React.createElement('div', { style: styles.hint },
      [
        actionLabel(row.action),
        formatDateTime(row.ts),
        row.workspaceHash ? `工作区 ${formatShortHash(row.workspaceHash)}` : '',
        row.memoryExists === false ? '记忆已不存在' : ''
      ].filter(Boolean).join('｜')),
    React.createElement('div', { style: styles.actions },
      React.createElement(ActionButton, {
        onClick: () => { props.onToggle(row.memoryId); },
        disabled: props.busy !== ''
      }, open ? '收起' : '详情与操作')),
    open
      ? React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
        detail.loading
          ? React.createElement(Notice, { tone: 'hint' }, '正在读取这条记忆…')
          : null,
        detail.error
          ? React.createElement(Notice, { tone: 'error' },
            `读取详情失败：${describeError(detail.error).message}（${detail.error.code || 'ERROR'}）`)
          : null,
        detail.data
          ? React.createElement(DetailBlock, {
            memory: detail.data.memory || {},
            revisions: Array.isArray(detail.data.revisions) ? detail.data.revisions.length : 0,
            external: detail.data.external || null,
            busy: props.busy,
            onPin: props.onPin,
            onTier: props.onTier,
            onDelete: props.onDelete
          })
          : null)
      : null);
}

/** 展开后的详情与操作：档位、置顶、删除。 */
function DetailBlock(props) {
  const memory = props.memory;
  const external = props.external;
  const tier = String(memory.tier || '');
  const pinned = memory.pinned === true;
  const readOnly = external !== null || memory.sourceType === 'external';
  return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px' } },
    React.createElement(Field, { label: '状态', value: `${memory.status || '不可知'}${memory.scope ? `（${memory.scope}）` : ''}` }),
    React.createElement(Field, { label: '类型 / 档位', value: `${memory.memoryType || '不可知'}${tier ? ` / ${tier}` : ' / 档位不可知'}` }),
    React.createElement(Field, { label: '修订', value: `${props.revisions} 条` }),
    readOnly
      ? React.createElement(Notice, { tone: 'hint' },
        `外部记忆只读${external && external.importer ? `（来源 ${external.importer}）` : ''}：改档位或删除前要先「转为天工记忆」。`)
      : null,
    React.createElement('div', { style: styles.actions },
      React.createElement(ActionButton, {
        tone: pinned ? 'active' : 'normal',
        disabled: readOnly || props.busy !== '',
        busy: props.busy === `pin-${memory.id}`,
        busyText: '保存中…',
        onClick: () => { props.onPin(memory.id, !pinned); }
      }, pinned ? '取消置顶' : '置顶'),
      SOFT_TIERS.map((value) => React.createElement(ActionButton, {
        key: value,
        tone: tier === value ? 'active' : 'normal',
        disabled: readOnly || props.busy !== '',
        busy: props.busy === `tier-${memory.id}-${value}`,
        busyText: value,
        onClick: () => { props.onTier(memory.id, value); }
      }, value))),
    React.createElement('div', { style: styles.actions },
      React.createElement(ActionButton, {
        tone: 'danger',
        disabled: readOnly || props.busy !== '',
        busy: props.busy === `delete-${memory.id}`,
        busyText: '删除中…',
        onClick: () => { props.onDelete(memory.id); }
      }, '删除这条记忆')),
    React.createElement(Notice, { tone: 'hint' }, '档位只在 T0–T2 之间直接改；T3、T4 需要走升档提案。'));
}

/**
 * 记忆分栏组件。会话面板的 `session` 作用域会注入 `sessionId` 等标准 props，
 * 本组件只使用 owner 的 `presentation` 来调整密度，其余 props 一律不读取。
 */
export function MemoryPanel(props) {
  const presentation = props && props.presentation === 'overlay' ? 'overlay' : 'docked';
  const [state, setState] = useState({ loading: true, error: null, data: null, fetchedAt: 0 });
  const [workspace, setWorkspace] = useState('');
  const [seq, setSeq] = useState(0);
  const [busy, setBusy] = useState('');
  const [note, setNote] = useState('');
  const [actionError, setActionError] = useState(null);
  const [openId, setOpenId] = useState(0);
  const [detail, setDetail] = useState({ loading: false, error: null, data: null });
  const [showAll, setShowAll] = useState(false);
  const [pendingShared, setPendingShared] = useState(null);

  const load = useCallback(async (hash) => {
    const result = await tryConsole('memory.console.handle', {
      method: 'evolution.getConsoleState',
      params: hash ? { workspaceHash: hash } : {}
    });
    return result;
  }, []);

  useEffect(() => {
    let cancelled = false;
    setState((prev) => ({ ...prev, loading: true }));
    load(workspace).then((result) => {
      if (cancelled) return;
      setState({
        loading: false,
        error: result.ok ? null : result.error,
        data: result.ok && result.data && result.data.ok !== false ? result.data : null,
        fetchedAt: Date.now()
      });
    }).catch((error) => {
      if (cancelled) return;
      setState({ loading: false, error, data: null, fetchedAt: Date.now() });
    });
    return () => {
      cancelled = true;
    };
  }, [load, seq, workspace]);

  const reload = useCallback(() => { setSeq((value) => value + 1); }, []);

  const loadDetail = useCallback(async (memoryId) => {
    setDetail({ loading: true, error: null, data: null });
    const result = await tryConsole('memory.console.handle', {
      method: 'evolution.getMemoryDetail',
      params: { id: memoryId }
    });
    if (!result.ok) {
      setDetail({ loading: false, error: result.error, data: null });
      return;
    }
    if (result.data && result.data.ok === false) {
      setDetail({
        loading: false,
        error: { code: 'MEMORY_NOT_FOUND', message: result.data.reason || '记忆详情不可用' },
        data: null
      });
      return;
    }
    setDetail({ loading: false, error: null, data: result.data });
  }, []);

  const toggleRow = useCallback((memoryId) => {
    setOpenId((current) => (current === memoryId ? 0 : memoryId));
    setActionError(null);
    setNote('');
    if (openId !== memoryId) void loadDetail(memoryId);
  }, [loadDetail, openId]);

  const mutate = useCallback(async (busyKey, method, params, successText) => {
    setBusy(busyKey);
    setNote('');
    setActionError(null);
    const result = await tryConsole('memory.console.handle', { method, params });
    setBusy('');
    if (!result.ok) {
      setActionError(result.error);
      return { ok: false };
    }
    if (result.data && result.data.ok === false) {
      setActionError({ code: 'ACTION_NOT_APPLIED', message: result.data.message || '操作未生效' });
      return { ok: false, data: result.data };
    }
    setNote(successText);
    reload();
    if (openId) void loadDetail(openId);
    return { ok: true, data: result.data };
  }, [loadDetail, openId, reload]);

  const setPinned = useCallback((memoryId, pinned) => {
    void mutate(`pin-${memoryId}`, 'evolution.setMemoryPinned', { id: memoryId, pinned },
      `#${memoryId} 已${pinned ? '置顶' : '取消置顶'}。`);
  }, [mutate]);

  const setTier = useCallback((memoryId, tier) => {
    void mutate(`tier-${memoryId}-${tier}`, 'evolution.setMemoryTier', { id: memoryId, tier },
      `#${memoryId} 档位已改为 ${tier}。`);
  }, [mutate]);

  const removeMemory = useCallback(async (memoryId) => {
    setBusy(`delete-${memoryId}`);
    setNote('');
    setActionError(null);
    const result = await tryConsole('memory.console.handle', {
      method: 'evolution.deleteMemory',
      params: { id: memoryId, reason: '面板删除' }
    });
    setBusy('');
    if (!result.ok) {
      setActionError(result.error);
      return;
    }
    const data = result.data || {};
    if (data.ok === false && data.requiresConfirmation === true) {
      // 仓库共享记忆要改仓库文件：单独再确认一次，绝不静默改写工作区。
      setPendingShared({
        memoryId,
        sharedVersion: String(data.sharedVersion || ''),
        message: String(data.message || '这会改写仓库文件。'),
        targetPath: String(data.targetPath || '.tiangong/memory.json')
      });
      return;
    }
    if (data.ok === false) {
      setActionError({ code: String(data.code || 'ACTION_NOT_APPLIED'), message: data.message || data.reason || '删除未生效' });
      return;
    }
    setNote(`#${memoryId} 已删除（修订历史保留，可再撤销）。`);
    setOpenId(0);
    reload();
  }, [reload]);

  const confirmSharedDelete = useCallback(async () => {
    if (!pendingShared) return;
    const { memoryId, sharedVersion } = pendingShared;
    setPendingShared(null);
    setBusy(`delete-${memoryId}`);
    setNote('');
    setActionError(null);
    const result = await tryConsole('memory.console.handle', {
      method: 'evolution.deleteMemory',
      params: {
        id: memoryId,
        reason: '面板删除',
        confirmSharedWrite: true,
        ...(sharedVersion ? { sharedVersion } : {})
      }
    });
    setBusy('');
    if (!result.ok) {
      setActionError(result.error);
      return;
    }
    const data = result.data || {};
    if (data.ok === false) {
      setActionError({ code: String(data.code || 'ACTION_NOT_APPLIED'), message: data.message || data.reason || '删除未生效' });
      return;
    }
    setNote(`#${memoryId} 已从仓库共享记忆删除（改动留在工作区，需自行提交）。`);
    setOpenId(0);
    reload();
  }, [pendingShared, reload]);

  const data = state.data;
  const saved = data && Array.isArray(data.recentSaved) ? data.recentSaved : [];
  const auto = data && Array.isArray(data.recentAuto) ? data.recentAuto : [];
  const rows = foldRevisions(saved, auto);
  const visible = showAll ? rows : rows.slice(0, ROW_LIMIT);
  const hashes = [];
  for (const row of rows) {
    if (row.workspaceHash && !hashes.includes(row.workspaceHash)) hashes.push(row.workspaceHash);
  }
  const fileIssues = data && Array.isArray(data.fileIssues) ? data.fileIssues : [];
  const hints = data && Array.isArray(data.externalHints) ? data.externalHints : [];
  const errorInfo = state.error ? describeError(state.error) : null;

  // 会话面板已经画出分栏标题（注册项的 `label`），这里只排内容，不重复标题、不再套一层卡片边框。
  return React.createElement('div', {
    style: { display: 'flex', flexDirection: 'column', gap: presentation === 'overlay' ? '4px' : '6px' }
  },
  React.createElement('div', { style: styles.actions },
    React.createElement(ActionButton, {
      onClick: reload,
      busy: state.loading === true,
      busyText: '读取中…'
    }, '刷新'),
    React.createElement('span', { style: styles.hint },
      state.fetchedAt ? `上次读取 ${formatDateTime(state.fetchedAt)}` : '尚未读取')),

  errorInfo
    ? React.createElement(Notice, { tone: 'error' },
      errorInfo.code === 'UNKNOWN_OP'
        ? '宿主没有装配记忆台（memory.console.handle 未注册）：请确认天工总开关开启，且宿主版本带记忆台实现。'
        : `读取记忆失败：${errorInfo.message}（${errorInfo.code}）${errorInfo.hint ? `。${errorInfo.hint}` : ''}`)
    : null,

  note ? React.createElement(Notice, { tone: 'ok' }, note) : null,
  actionError
    ? React.createElement(Notice, { tone: 'error' },
      `${actionError.message}${actionError.code ? `（${actionError.code}）` : ''}`)
    : null,
  pendingShared
    ? React.createElement('div', { style: styles.itemBox },
      React.createElement(Notice, { tone: 'warn' }, pendingShared.message),
      React.createElement(Notice, { tone: 'hint' }, `目标文件：${pendingShared.targetPath}`),
      React.createElement('div', { style: styles.actions },
        React.createElement(ActionButton, { tone: 'danger', onClick: () => { void confirmSharedDelete(); } }, '确认改写并删除'),
        React.createElement(ActionButton, { onClick: () => { setPendingShared(null); } }, '取消')))
    : null,

  data && data.instantMemoryEnabled === false
    ? React.createElement(Notice, { tone: 'hint' }, '即时记忆已关闭：模型不会当场写记忆，这里只显示自动调整与历史记录。')
    : null,

  React.createElement(WorkspaceFilter, {
    hashes,
    value: workspace,
    onChange: (next) => { setWorkspace(next); }
  }),

  !data && state.loading
    ? React.createElement(Notice, { tone: 'hint' }, '正在读取近期记忆…')
    : null,

  data && rows.length === 0
    ? React.createElement(Notice, { tone: 'hint' },
      workspace
        ? '这个工作区近 14 天没有当场记下的项目记忆，近 30 天也没有自动调整。'
        : '近期没有记忆：近 14 天没有当场记下的项目记忆，近 30 天没有自动调档或补触发器。记忆只在模型写入或自动调整时产生。')
    : null,

  data && rows.length > 0
    ? React.createElement('div', null,
      React.createElement('div', { style: styles.subTitle }, `近期记忆（${rows.length} 条，含最近自动调整）`),
      React.createElement('ul', { style: styles.list }, visible.map((row) => React.createElement(MemoryRow, {
        key: row.memoryId,
        row,
        open: openId === row.memoryId,
        detail: openId === row.memoryId ? detail : { loading: false, error: null, data: null },
        busy,
        onToggle: toggleRow,
        onPin: setPinned,
        onTier: setTier,
        onDelete: removeMemory
      }))),
      rows.length > ROW_LIMIT
        ? React.createElement(ActionButton, {
          onClick: () => { setShowAll((value) => !value); }
        }, showAll ? '只看前几条' : `显示其余 ${rows.length - ROW_LIMIT} 条`)
        : null)
    : null,

  fileIssues.length > 0
    ? React.createElement('div', null,
      React.createElement('div', { style: styles.subTitle }, `记忆文件问题（${fileIssues.length}）`),
      React.createElement('ul', { style: styles.list }, fileIssues.slice(0, 5).map((issue, index) => React.createElement('li', {
        key: `${issue.memoryId || index}-${issue.code || index}`, style: styles.hint
      }, `#${issue.memoryId || '?'} ${issue.code || '问题'}：${issue.path || '路径不可知'}`))))
    : null,

  hints.length > 0
    ? React.createElement('div', null,
      React.createElement('div', { style: styles.subTitle }, `外部来源提示（${hints.length}）`),
      React.createElement('ul', { style: styles.list }, hints.map((hint) => React.createElement('li', {
        key: hint.sourceId, style: styles.hint
      }, `${hint.label || hint.sourceId}：识别到 ${Number(hint.projects) || 0} 个可导入项目`))))
    : null,

  React.createElement(Notice, { tone: 'hint' },
    '记忆按工作区哈希归属，浏览器侧无法复算当前会话的工作区哈希，因此这里默认列出全部工作区的近期记忆；'
    + '要只看某个工作区，用上面的筛选按钮。修改档位、置顶与删除都会立刻写回宿主数据目录。'));
}
