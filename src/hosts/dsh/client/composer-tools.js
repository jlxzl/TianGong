/**
 * 会话工具栏与浮层（C02 的增量部分）。
 *
 * 宿主原生负责三 Tab、草稿、滚动与分屏焦点；插件只在会话输入区分工两处：
 * - `conversation.input.right`：只放一个紧凑按钮；
 * - `conversation.input.overlay`：占位（返回 null）。宿主明确要求固定浮层 portal 到 document.body，
 *   因为 docked composer 会裁剪绝对定位子元素；浮层由按钮 portal 渲染，不回到输入区布局里。
 *
 * 交互工艺（Preset C：AI 工具与控制台，密度 7 / 动效 2）：
 * - 打扰梯度取 L1 外围（按钮状态点）+ L3 非阻塞浮层（可点外部或 Esc 关闭，不劫持视线）；
 * - 四态完备：加载（150ms 防闪烁后再出）、空（区分「本工作区无记忆」）、错误（人话原因 + 重试）、正常；
 * - 竞态防护：请求带递增序号，旧响应不覆盖新结果，卸载时中止；
 * - 数字用等宽 tabular-nums；浮层只动 transform/opacity，并尊重 prefers-reduced-motion；
 * - 焦点闭环：关闭后焦点归还到触发按钮，面板内 Escape 关闭。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ActionButton, Notice, styles, tryConsole } from './api.js';

const MEMORY_OVERLAY_ID = 'tiangong-memory-overlay';
const TOOLBAR_ID = 'tiangong-memory-toggle';

/** 浮层尺寸与最大高度：小窗也不压住整个输入区。 */
const PANEL_WIDTH = 360;
const PANEL_MIN_WIDTH = 240;
const PANEL_MAX_HEIGHT = 360;
const PANEL_GAP = 8;
const VIEWPORT_MARGIN = 12;
/** 加载态防闪烁：150–200ms 内返回就不显示转圈。 */
const LOADING_DELAY_MS = 180;
const ENTER_MS = 180;
const EXIT_MS = 120;

/**
 * 进场关键帧：只动 opacity 与 transform（合成层），不退场动画——
 * 退场走 transition，且用户连续点击时天然可中断。
 * 样式表在页面上只注入一次，避免每开一次浮层加一个 <style>。
 */
const OVERLAY_STYLE_ID = 'tiangong-overlay-style';
const OVERLAY_KEYFRAMES = [
  '@keyframes tiangong-overlay-in {',
  '  from { opacity: 0; transform: translateY(4px) scale(0.98); }',
  '  to { opacity: 1; transform: translateY(0) scale(1); }',
  '}',
  '@media (prefers-reduced-motion: reduce) {',
  '  @keyframes tiangong-overlay-in { from { opacity: 1; } to { opacity: 1; } }',
  '}'
].join('\n');

/** 幂等注入关键帧样式（同源只注入一次）。 */
export function ensureOverlayStyles(doc) {
  const target = doc && doc.head ? doc.head : (doc && typeof doc.createElement === 'function' ? doc : null);
  if (!target || typeof target.querySelector !== 'function' || typeof target.appendChild !== 'function') return false;
  if (target.querySelector(`#${OVERLAY_STYLE_ID}`)) return true;
  const style = doc.createElement('style');
  style.id = OVERLAY_STYLE_ID;
  style.textContent = OVERLAY_KEYFRAMES;
  target.appendChild(style);
  return true;
}

/** 从记忆台状态里挑出「近期记下」与需要处理的条目。 */
export function pickRecentMemories(state, limit = 6) {
  const items = [];
  if (!state || typeof state !== 'object') return items;
  for (const entry of state.recentMemories || state.recent || []) {
    if (!entry || entry.id === undefined) continue;
    items.push({
      id: entry.id,
      title: String(entry.title || entry.memoryType || '未命名记忆'),
      scope: String(entry.scope || ''),
      tier: String(entry.tier || ''),
      at: Number(entry.at || entry.updatedMs || 0) || 0
    });
    if (items.length >= limit) break;
  }
  return items;
}

/** 计算浮层位置：默认贴按钮上方，空间不足时翻到下方，并夹在视口内。 */
export function placePanel(anchorRect, viewport) {
  const width = Math.min(PANEL_WIDTH, Math.max(PANEL_MIN_WIDTH, (viewport.width || 1024) - VIEWPORT_MARGIN * 2));
  const height = Math.min(PANEL_MAX_HEIGHT, Math.max(160, (viewport.height || 768) - 96));
  const anchor = anchorRect || { top: 0, bottom: 0, left: 0, right: 0 };
  const above = anchor.top - PANEL_GAP - height;
  const flipsDown = above < VIEWPORT_MARGIN;
  const top = !flipsDown
    ? above
    : Math.min((viewport.height || 768) - height - VIEWPORT_MARGIN, anchor.bottom + PANEL_GAP);
  const left = Math.min(
    Math.max(VIEWPORT_MARGIN, anchor.right - width),
    Math.max(VIEWPORT_MARGIN, (viewport.width || 1024) - width - VIEWPORT_MARGIN)
  );
  return {
    top: Math.max(VIEWPORT_MARGIN, Math.round(top)),
    left: Math.round(left),
    width,
    height,
    placement: flipsDown ? 'bottom' : 'top'
  };
}

/**
 * 浮层内容：四态齐备的近期记忆列表。
 * @param {{ reloadToken?: number, onLoaded?: (count: number) => void }} props
 */
export function MemoryQuickOverlay(props = {}) {
  const reloadToken = Number(props.reloadToken) || 0;
  const [state, setState] = useState({ phase: 'loading', items: [], error: null, showSpinner: false });
  const requestSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = requestSeq.current + 1;
    requestSeq.current = seq;
    setState((prev) => ({ ...prev, phase: 'loading', error: null, showSpinner: false }));
    // 防闪烁：180ms 内返回则不出加载态。
    const spinnerTimer = typeof setTimeout === 'function'
      ? setTimeout(() => {
        if (requestSeq.current === seq) setState((prev) => ({ ...prev, showSpinner: true }));
      }, LOADING_DELAY_MS)
      : 0;
    const result = await tryConsole('memory.console.handle', {
      op: 'evolution.getConsoleState',
      args: {}
    });
    if (typeof clearTimeout === 'function' && spinnerTimer) clearTimeout(spinnerTimer);
    if (requestSeq.current !== seq) return; // 旧响应晚到，丢弃
    if (result.ok) {
      const items = pickRecentMemories(result.data);
      setState({ phase: 'ready', items, error: null, showSpinner: false });
      if (typeof props.onLoaded === 'function') props.onLoaded(items.length);
    } else {
      setState({ phase: 'error', items: [], error: result.error, showSpinner: false });
    }
  }, [props.onLoaded]);

  useEffect(() => {
    load();
    return () => {
      // 卸载时让在途响应失效，避免关闭后再 setState
      requestSeq.current += 1;
    };
  }, [load, reloadToken]);

  const items = useMemo(() => state.items, [state.items]);
  if (state.phase === 'loading') {
    return state.showSpinner
      ? React.createElement(Notice, { tone: 'hint' }, '正在读取记忆台…')
      : React.createElement('div', { style: { minHeight: '44px' } });
  }
  if (state.phase === 'error') {
    const error = state.error || {};
    return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', gap: '8px' } },
      React.createElement(Notice, { tone: 'warn' },
        `读不到记忆台：${error.message || '未知原因'}${error.code ? `（${error.code}）` : ''}。已填内容不受影响。`),
      React.createElement('div', { style: { display: 'flex', gap: '8px' } },
        React.createElement(ActionButton, { onClick: () => { load(); }, title: '重新读取记忆台' }, '重试'),
        React.createElement(ActionButton, {
          onClick: () => { if (typeof props.onOpenSidePanel === 'function') props.onOpenSidePanel(); },
          title: '在右侧记忆分栏查看全部'
        }, '去记忆分栏')));
  }
  if (items.length === 0) {
    return React.createElement(Notice, { tone: 'hint' },
      '本工作区还没有近期记忆。让助手说一句「记一下：…」即可写入，写入后会出现在这里。');
  }
  return React.createElement('div', {
    style: { display: 'flex', flexDirection: 'column', gap: '6px', overflowY: 'auto', overscrollBehavior: 'contain' }
  },
  items.map((item) => React.createElement('div', {
    key: String(item.id),
    style: {
      display: 'flex',
      alignItems: 'baseline',
      gap: '8px',
      minWidth: 0,
      padding: '6px 8px',
      borderRadius: '6px',
      background: 'var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-layer-1))'
    }
  },
  React.createElement('span', {
    style: {
      flex: 'none',
      fontVariantNumeric: 'tabular-nums',
      fontSize: '12px',
      color: 'var(--dsw-alias-label-secondary)'
    }
  }, `#${item.id}`),
  React.createElement('span', {
    style: {
      flex: '1 1 auto',
      minWidth: 0,
      overflow: 'hidden',
      textOverflow: 'ellipsis',
      whiteSpace: 'nowrap',
      fontSize: '13px',
      color: 'var(--dsw-alias-label-primary)'
    },
    title: item.title
  }, item.title),
  React.createElement('span', {
    style: { flex: 'none', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary))' }
  }, [item.scope, item.tier].filter(Boolean).join(' · ')))));
}

/**
 * 工具栏按钮：只渲染一个按钮，浮层通过 portal 挂到 body。
 * 按钮带 L1 状态点（有近期记忆时显示数量角标），角标文字同时写进 aria-label。
 */
export function MemoryToolbarToggle() {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [count, setCount] = useState(null);
  const buttonRef = useRef(null);
  const panelRef = useRef(null);
  const restoreFocus = useRef(null);

  const updatePosition = useCallback(() => {
    const node = buttonRef.current;
    if (!node || typeof node.getBoundingClientRect !== 'function') return;
    const rect = node.getBoundingClientRect();
    const viewport = {
      width: (typeof window !== 'undefined' && window.innerWidth) || 1024,
      height: (typeof window !== 'undefined' && window.innerHeight) || 768
    };
    setPosition(placePanel({
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      right: rect.right
    }, viewport));
  }, []);

  const close = useCallback((returnFocus) => {
    setOpen(false);
    if (returnFocus && buttonRef.current && typeof buttonRef.current.focus === 'function') {
      buttonRef.current.focus();
    }
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    if (typeof document !== 'undefined') ensureOverlayStyles(document);
    updatePosition();
    // 打开时把焦点移进面板第一个可聚焦元素（焦点闭环）。
    const focusTimer = typeof setTimeout === 'function'
      ? setTimeout(() => {
        const panel = panelRef.current;
        if (panel && typeof panel.querySelector === 'function') {
          const first = panel.querySelector('button');
          if (first && typeof first.focus === 'function') first.focus();
        }
      }, 0)
      : 0;
    const onReposition = () => updatePosition();
    const onPointerDown = (event) => {
      const target = event && event.target;
      if (!target) return;
      if (buttonRef.current && buttonRef.current.contains(target)) return;
      if (panelRef.current && panelRef.current.contains(target)) return;
      close(false);
    };
    const onKeyDown = (event) => {
      if (!event) return;
      if (event.key === 'Escape') {
        event.stopPropagation();
        close(true);
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', onReposition);
      window.addEventListener('scroll', onReposition, true);
      window.addEventListener('pointerdown', onPointerDown, true);
      window.addEventListener('keydown', onKeyDown, true);
    }
    return () => {
      if (typeof clearTimeout === 'function' && focusTimer) clearTimeout(focusTimer);
      if (typeof window !== 'undefined') {
        window.removeEventListener('resize', onReposition);
        window.removeEventListener('scroll', onReposition, true);
        window.removeEventListener('pointerdown', onPointerDown, true);
        window.removeEventListener('keydown', onKeyDown, true);
      }
    };
  }, [open, updatePosition, close]);

  const onLoaded = useCallback((value) => setCount(value), []);
  const reduced = typeof window !== 'undefined' && window.matchMedia
    ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
    : false;
  const origin = position && position.placement === 'bottom' ? 'top right' : 'bottom right';

  const badge = count && count > 0
    ? React.createElement('span', {
      'aria-hidden': 'true',
      style: {
        marginLeft: '4px',
        minWidth: '16px',
        padding: '0 4px',
        borderRadius: '8px',
        fontSize: '11px',
        lineHeight: '16px',
        textAlign: 'center',
        fontVariantNumeric: 'tabular-nums',
        color: 'var(--dsw-alias-label-on-brand, #fff)',
        background: 'var(--dsw-alias-brand-primary)'
      }
    }, String(count))
    : null;

  const button = React.createElement(ActionButton, {
    onClick: () => (open ? close(true) : setOpen(true)),
    title: count ? `天工记忆（近期 ${count} 条）` : '天工记忆',
    'aria-label': count ? `天工记忆，近期 ${count} 条` : '天工记忆',
    'aria-expanded': open,
    'aria-haspopup': 'dialog'
  }, open ? '收起记忆' : '记忆', badge);

  const withRef = React.createElement('span', {
    ref: buttonRef,
    style: { display: 'inline-flex' }
  }, button);

  if (!open) return withRef;

  const panel = React.createElement('div', {
    ref: panelRef,
    role: 'dialog',
    'aria-modal': 'false',
    'aria-label': '天工记忆快捷入口',
    style: {
      position: 'fixed',
      top: `${position ? position.top : VIEWPORT_MARGIN}px`,
      left: `${position ? position.left : VIEWPORT_MARGIN}px`,
      width: `${position ? position.width : PANEL_WIDTH}px`,
      maxHeight: `${PANEL_MAX_HEIGHT}px`,
      zIndex: 2000,
      display: 'flex',
      flexDirection: 'column',
      gap: '8px',
      borderRadius: '10px',
      border: '1px solid var(--dsw-alias-border-l1)',
      background: 'var(--dsw-alias-bg-layer-1)',
      boxShadow: '0 12px 32px rgba(0,0,0,0.18)',
      padding: '12px 14px',
      overflow: 'hidden',
      transformOrigin: origin,
      // 只动合成层属性；reduced-motion 下直接显示。
      animation: reduced ? 'none' : `tiangong-overlay-in ${ENTER_MS}ms cubic-bezier(0.2, 0, 0, 1) both`,
      transition: reduced ? 'none' : `opacity ${EXIT_MS}ms ease-out`,
      overscrollBehavior: 'contain'
    }
  },
  React.createElement('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' } },
    React.createElement('div', { style: { ...styles.title, fontSize: '13px' } },
      '记忆快捷入口',
      count ? React.createElement('span', {
        style: { marginLeft: '6px', fontWeight: 400, fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', fontVariantNumeric: 'tabular-nums' }
      }, `近期 ${count} 条`) : null),
    React.createElement(ActionButton, {
      onClick: () => setReloadToken((value) => value + 1),
      title: '刷新记忆列表'
    }, '刷新')),
  React.createElement(MemoryQuickOverlay, { reloadToken, onLoaded }),
  React.createElement(Notice, { tone: 'hint' }, '完整列表见会话右侧「记忆」分栏；这里只做当前工作区的快速查看。'));

  // 宿主约定：固定浮层必须 portal 到 document.body，否则会被 composer 容器裁剪。
  if (typeof document === 'undefined' || !document.body) return withRef;
  return React.createElement(React.Fragment, null, withRef, createPortal(panel, document.body));
}

export const COMPOSER_SLOTS = Object.freeze([
  { name: 'conversation.input.right', id: TOOLBAR_ID, order: 60, label: () => '记忆', Component: MemoryToolbarToggle },
  { name: 'conversation.input.overlay', id: MEMORY_OVERLAY_ID, order: 60, label: () => '记忆浮层', Component: MemoryOverlaySlot }
]);

/**
 * `conversation.input.overlay` 的占位组件：真正的内容由工具栏按钮 portal 到 body 渲染。
 * 这里刻意返回 null，避免再次把面板塞回输入区布局（上一个版本就是这样把输入框挤成一团的）。
 */
export function MemoryOverlaySlot() {
  return null;
}
