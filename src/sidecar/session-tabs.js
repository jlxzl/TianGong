/**
 * 天工（TianGong）会话顶部三 Tab、Redux 实时订阅与停靠预览抽屉客户端
 * - 复用 overview-client.js 建立的 __tiangongNative 共享桥接通道
 * - 在会话页顶部挂载「对话 | 上下文 | 编队」胶囊，缺失顶栏锚点时 Fail-Open 降级至右侧 Overview 顶部
 * - 零破坏 Shadow DOM 覆层切换：绝不卸载、移动、隐藏或修改任何 React 管理的聊天节点
 * - 通过 React Fiber 订阅宿主 Redux Store 的 trajectorySummaries.summaries，实时驱动家族成员角标与运行脉冲
 * - 严格遵循纯 DOM 安全门禁（仅用 createElement / createElementNS / createTextNode 与 textContent，零动态 HTML 注入，零 emoji）
 */

import { mountSessionContextView } from '../ui/session-context-view.ts';
import { mountSessionFleetView, renderAgentInspector } from '../ui/session-fleet-view.ts';
import {
  formatOverviewTokens,
  sanitizeNumberFormat,
  setNumberFormatMode
} from '../core/number-format.mjs';

(function () {
  'use strict';

  const native = globalThis.__tiangongNative;
  if (!native || !native.active || typeof native.callHost !== 'function') {
    return;
  }

  const VERSION = '__TIANGONG_CLIENT_VERSION__';
  if (
    native.sessionTabs &&
    native.sessionTabs.version === VERSION &&
    native.sessionTabs.active
  ) {
    return;
  }

  if (native.sessionTabs && typeof native.sessionTabs.dispose === 'function') {
    try {
      native.sessionTabs.dispose();
    } catch {
      // 忽略旧实例清理异常
    }
  }

  let LOGO_AST = null;
  try {
    const rawLogo = __TIANGONG_LOGO_AST__;
    if (rawLogo !== undefined) LOGO_AST = rawLogo;
  } catch {
    LOGO_AST = null;
  }
  let SESSION_VIEWS_CSS = '';
  try {
    const rawCss = __TIANGONG_SESSION_VIEWS_CSS__;
    if (typeof rawCss === 'string') SESSION_VIEWS_CSS = rawCss;
  } catch {
    SESSION_VIEWS_CSS = '';
  }

  const ROOT_ATTR = 'data-tiangong-root';
  const STYLE_ATTR = 'data-tiangong-style';
  const TABBAR_ROOT_VALUE = 'session-tabs-bar';
  const FALLBACK_ROOT_VALUE = 'session-tabs-fallback';
  const OVERLAY_ROOT_VALUE = 'session-tabs-overlay';
  const OVCARD_ROOT_VALUE = 'session-ctx-ovcard';
  const JUMP_ROOT_VALUE = 'session-ctx-jump';
  const MODAL_TRIGGER_ROOT_VALUE = 'session-ctx-modal-trigger';
  const MODAL_ROOT_VALUE = 'session-ctx-modal';
  const STYLE_VALUE = 'session-tabs';
  const LS_OVCARD_FOLDED_KEY = 'tiangong:ctx-ovcard-folded';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const REDUX_THROTTLE_MS = 320;
  const OVCARD_REFRESH_THROTTLE_MS = 2500;
  const MAX_CODE_PREVIEW_LINES = 4000;
  const MODAL_SHORTCUT_MOD_MAP = {
    ctrl: 'Ctrl',
    alt: 'Alt',
    shift: 'Shift',
    meta: 'Meta'
  };
  const CONTEXT_VIEW_SETTING_KEYS = [
    'defaultTimelineGranularity',
    'defaultTimelineMode',
    'overviewAutoSteps',
    'defaultDeltaBase',
    'defaultToolSort',
    'defaultFileSort',
    'numberFormat'
  ];

  const DEFAULT_MODAL_SHORTCUT = 'Ctrl+Alt+K';
  const SIDEBAR_MAX_WIDTH_PX = 520;
  const SIDEBAR_OUTER_SELECTORS = [
    '[role="navigation"][aria-label="Sidebar"]',
    '[data-testid="sidebar-split"] > :first-child'
  ];
  const TITLEBAR_ANCHORS = [
    '[data-testid="titlebar-more-actions"]',
    '[data-testid="toggle-overview-panel"]',
    '[data-testid="toggle-aux-sidebar"]'
  ];

  // 宿主轻 DOM 样式：全部类名严格以 .tg-ctx- 开头
  const TABBAR_STYLE_CSS = `
.tg-ctx-tabbar {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  margin-right: 6px;
  border-radius: 8px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.22));
  background: var(--secondary, rgba(127, 127, 127, 0.08));
  color: var(--foreground, #1f2328);
  font-family: var(--font-sans, "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif);
  font-size: 12px;
  line-height: 1;
  vertical-align: middle;
  flex-shrink: 0;
  user-select: none;
}
.tg-ctx-tabbar-fallback {
  display: flex;
  width: 100%;
  margin: 4px 0 8px 0;
  padding: 3px;
  box-sizing: border-box;
  justify-content: space-between;
}
.tg-ctx-tab-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--muted-foreground, #656d76);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, color 120ms ease, box-shadow 120ms ease;
}
.tg-ctx-tabbar-fallback .tg-ctx-tab-btn {
  flex: 1 1 0;
  min-width: 0;
}
.tg-ctx-tab-btn:hover {
  color: var(--foreground, #1f2328);
  background: color-mix(in srgb, var(--foreground, #1f2328) 6%, transparent);
}
.tg-ctx-tab-btn:focus-visible {
  outline: none;
  box-shadow: 0 0 0 1.5px var(--ring, var(--primary, #2563eb));
}
.tg-ctx-tab-btn-active {
  background: var(--background, #ffffff);
  color: var(--foreground, #1f2328);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}
.tg-ctx-tab-btn-active:hover {
  background: var(--background, #ffffff);
}
.tg-ctx-tab-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 13px;
  height: 13px;
  flex-shrink: 0;
}
.tg-ctx-tab-icon svg {
  width: 13px;
  height: 13px;
  display: block;
}
.tg-ctx-tab-label {
  white-space: nowrap;
}
.tg-ctx-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  height: 16px;
  padding: 0 5px;
  border-radius: 9999px;
  font-size: 10px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  background: var(--border, rgba(127, 127, 127, 0.2));
  color: var(--foreground, #1f2328);
}
@media (max-width: 640px) {
  .tg-ctx-tabbar {
    flex-shrink: 1;
    min-width: 0;
    max-width: calc(100vw - 160px);
    margin-right: 4px;
    padding: 1px;
    gap: 1px;
    overflow: hidden;
  }
  .tg-ctx-tab-btn {
    padding: 0 5px;
    gap: 2px;
    font-size: 11px;
    min-width: 0;
  }
  .tg-ctx-tab-icon {
    display: none;
  }
  .tg-ctx-badge {
    min-width: 14px;
    height: 14px;
    padding: 0 3px;
    font-size: 9px;
  }
}
.tg-ctx-dot-warn {
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  background: var(--warning, #d97706);
  flex-shrink: 0;
}
.tg-ctx-dot-live {
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  background: var(--success, #16a34a);
  flex-shrink: 0;
  animation: tg-ctx-pulse 1.4s ease-in-out infinite;
}
.tg-ctx-overlay-host {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 30;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--background, #ffffff);
  color: var(--foreground, #1f2328);
}
.tg-ctx-overlay-fixed {
  position: fixed;
  z-index: 35;
}
.tg-ctx-ovcard {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  padding: 4px;
  border-top: 1px solid var(--border, rgba(127, 127, 127, 0.2));
  background: transparent;
  color: var(--foreground, #1f2328);
  font-family: var(--font-sans, "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif);
  font-size: 12px;
  line-height: 1.4;
}
.tg-ctx-ovcard-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  width: 100%;
  border-radius: 8px;
}
.tg-ctx-ovcard-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
  padding: 4px 6px 4px 8px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--foreground, #1f2328);
  font: inherit;
  text-align: left;
  cursor: pointer;
  outline: none;
}
.tg-ctx-ovcard-title-wrap {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.tg-ctx-ovcard-title {
  font-size: 12px;
  line-height: 16px;
  font-weight: var(--agy-fw-medium, 500);
  color: var(--foreground, #1f2328);
  opacity: 0.5;
  user-select: none;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: opacity 150ms ease;
}
.tg-ctx-ovcard-pct {
  display: inline-flex;
  align-items: center;
  padding: 2px 6px;
  border-radius: 9999px;
  font-size: 10px;
  line-height: 1;
  font-weight: var(--agy-fw-medium, 500);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  background: var(--border, rgba(127, 127, 127, 0.22));
  color: var(--foreground, #1f2328);
  opacity: 0.5;
  transition: opacity 150ms ease;
}
.tg-ctx-ovcard-pct.tg-ctx-is-warn {
  background: color-mix(in srgb, var(--warning, #d97706) 16%, transparent);
  color: var(--warning, #d97706);
  opacity: 0.9;
}
.tg-ctx-ovcard-pct.tg-ctx-is-danger {
  background: color-mix(in srgb, var(--error, #dc2626) 16%, transparent);
  color: var(--error, #dc2626);
  opacity: 0.95;
}
.tg-ctx-ovcard-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--muted-foreground, #656d76);
  opacity: 0;
  transform: rotate(90deg);
  transition: color 150ms ease, opacity 150ms ease, transform 150ms ease;
  flex-shrink: 0;
}
.tg-ctx-ovcard.tg-ctx-is-folded .tg-ctx-ovcard-chevron {
  opacity: 0.55;
  transform: rotate(0deg);
}
.tg-ctx-ovcard-head:hover .tg-ctx-ovcard-title,
.tg-ctx-ovcard-toggle:focus-visible .tg-ctx-ovcard-title,
.tg-ctx-ovcard-head:hover .tg-ctx-ovcard-pct,
.tg-ctx-ovcard-toggle:focus-visible .tg-ctx-ovcard-pct {
  opacity: 1;
}
.tg-ctx-ovcard-head:hover .tg-ctx-ovcard-chevron,
.tg-ctx-ovcard-toggle:focus-visible .tg-ctx-ovcard-chevron {
  opacity: 1;
  color: var(--secondary-foreground, var(--foreground, #1f2328));
}
.tg-ctx-ovcard-drop-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  background: var(--error, #dc2626);
  flex-shrink: 0;
}
.tg-ctx-ovcard-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding-right: 4px;
  flex-shrink: 0;
  opacity: 0;
  transition: opacity 150ms ease;
}
.tg-ctx-ovcard:hover .tg-ctx-ovcard-head-actions,
.tg-ctx-ovcard:focus-within .tg-ctx-ovcard-head-actions {
  opacity: 1;
}
@media (hover: none) {
  .tg-ctx-ovcard-chevron,
  .tg-ctx-ovcard-head-actions {
    opacity: 0.7;
  }
}
.tg-ctx-ovcard-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--muted-foreground, #656d76);
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.tg-ctx-ovcard-icon-btn:hover {
  background: var(--secondary, rgba(127, 127, 127, 0.14));
  color: var(--foreground, #1f2328);
}
.tg-ctx-ovcard-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 2px 8px 6px;
}
.tg-ctx-ovcard-state {
  font-size: 12px;
  color: var(--muted-foreground, #656d76);
  padding: 4px 0;
}
.tg-ctx-ovcard-meter {
  display: flex;
  flex-direction: column;
  gap: 5px;
}
.tg-ctx-ovcard-meter-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.tg-ctx-ovcard-meter-label {
  font-size: 12.5px;
  font-weight: var(--agy-fw-medium, 500);
  color: var(--foreground, #1f2328);
  font-variant-numeric: tabular-nums;
}
.tg-ctx-ovcard-meter-val {
  font-size: 11.5px;
  color: var(--muted-foreground, #656d76);
  font-variant-numeric: tabular-nums;
}
.tg-ctx-ovcard-track {
  display: flex;
  align-items: stretch;
  gap: 1px;
  width: 100%;
  height: 4px;
  border-radius: 9999px;
  background: color-mix(in srgb, var(--foreground, #1f2328) 10%, transparent);
  overflow: hidden;
}
.tg-ctx-ovcard-seg {
  height: 100%;
  min-width: 2px;
  border-radius: 1px;
  flex-shrink: 1;
}
.tg-ctx-ovcard-fill {
  height: 100%;
  border-radius: 9999px;
  background: var(--primary, #2563eb);
  transition: width 160ms ease;
}
.tg-ctx-ovcard-fill.tg-ctx-is-warn {
  background: var(--warning, #d97706);
}
.tg-ctx-ovcard-fill.tg-ctx-is-danger {
  background: var(--error, #dc2626);
}
.tg-ctx-ovcard-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.tg-ctx-ovcard-group + .tg-ctx-ovcard-group {
  margin-top: 2px;
}
.tg-ctx-ovcard-seg-row {
  display: grid;
  grid-template-columns: 9px minmax(0, 1fr) auto 44px;
  align-items: center;
  column-gap: 7px;
  width: 100%;
  padding: 2px 2px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  line-height: 1.45;
  text-align: left;
}
.tg-ctx-ovcard-seg-row.tg-ctx-is-clickable {
  cursor: pointer;
}
.tg-ctx-ovcard-seg-row.tg-ctx-is-clickable:hover {
  background: var(--secondary, rgba(127, 127, 127, 0.1));
}
.tg-ctx-ovcard-swatch {
  width: 8px;
  height: 8px;
  border-radius: 2px;
  flex-shrink: 0;
  background: color-mix(in srgb, var(--foreground, #1f2328) 22%, transparent);
}
.tg-ctx-ovcard-swatch.tg-ctx-tone-blue { background: #3b6fd8; }
.tg-ctx-ovcard-swatch.tg-ctx-tone-cyan { background: #d96b38; }
.tg-ctx-ovcard-swatch.tg-ctx-tone-emerald { background: #3b9d6e; }
.tg-ctx-ovcard-swatch.tg-ctx-tone-slate { background: #d99b26; }
.tg-ctx-ovcard-swatch.tg-ctx-tone-violet { background: #d16b9a; }
.tg-ctx-ovcard-swatch.tg-ctx-tone-indigo { background: #3a7d34; }
.tg-ctx-ovcard-swatch.tg-ctx-tone-purple { background: #8b5cf6; }
.tg-ctx-ovcard-swatch.tg-ctx-tone-amber { background: #ca8a04; }
.tg-ctx-ovcard-swatch.tg-ctx-tone-rose { background: #e11d48; }
.tg-ctx-ovcard-swatch.tg-ctx-tone-muted { background: color-mix(in srgb, var(--foreground, #1f2328) 16%, transparent); }
.tg-ctx-ovcard-swatch.tg-ctx-tone-soft { background: color-mix(in srgb, var(--foreground, #1f2328) 28%, transparent); }
.tg-ctx-ovcard-swatch.tg-ctx-tone-danger { background: var(--error, #dc2626); }
.tg-ctx-ovcard-seg.tg-ctx-tone-blue { background: #3b6fd8; }
.tg-ctx-ovcard-seg.tg-ctx-tone-cyan { background: #d96b38; }
.tg-ctx-ovcard-seg.tg-ctx-tone-emerald { background: #3b9d6e; }
.tg-ctx-ovcard-seg.tg-ctx-tone-slate { background: #d99b26; }
.tg-ctx-ovcard-seg.tg-ctx-tone-violet { background: #d16b9a; }
.tg-ctx-ovcard-seg.tg-ctx-tone-indigo { background: #3a7d34; }
.tg-ctx-ovcard-seg.tg-ctx-tone-purple { background: #8b5cf6; }
.tg-ctx-ovcard-seg.tg-ctx-tone-amber { background: #ca8a04; }
.tg-ctx-ovcard-seg.tg-ctx-tone-rose { background: #e11d48; }
.tg-ctx-ovcard-seg-label {
  color: var(--secondary-foreground, var(--foreground, #1f2328));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tg-ctx-ovcard-seg-label.tg-ctx-has-detail {
  text-decoration: underline dotted color-mix(in srgb, var(--muted-foreground, #656d76) 70%, transparent);
  text-underline-offset: 3px;
}
.tg-ctx-ovcard-seg-tokens {
  color: var(--muted-foreground, #656d76);
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.tg-ctx-ovcard-seg-pct {
  color: var(--foreground, #1f2328);
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.tg-ctx-ovcard-seg-pct.tg-ctx-is-muted {
  color: var(--muted-foreground, #656d76);
}
.tg-ctx-ovcard-seg-pct.tg-ctx-is-danger {
  color: var(--error, #dc2626);
  font-weight: 500;
}
.tg-ctx-ovcard-quick {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding-top: 2px;
}
.tg-ctx-ovcard-quick-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  width: 100%;
  min-height: 24px;
  padding: 2px 4px 2px 2px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--foreground, #1f2328);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  transition: background 120ms ease;
}
.tg-ctx-ovcard-quick-btn:hover:not(:disabled) {
  background: var(--secondary, rgba(127, 127, 127, 0.1));
}
.tg-ctx-ovcard-quick-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}
.tg-ctx-ovcard-quick-left {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.tg-ctx-ovcard-quick-arrow {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 12px;
  height: 12px;
  color: var(--muted-foreground, #656d76);
  flex-shrink: 0;
}
.tg-ctx-ovcard-quick-label {
  color: var(--secondary-foreground, var(--foreground, #1f2328));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.tg-ctx-ovcard-quick-count {
  color: var(--muted-foreground, #656d76);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.tg-ctx-jump-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  margin-left: 4px;
  vertical-align: middle;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted-foreground, #656d76);
  cursor: pointer;
  flex-shrink: 0;
  opacity: 0.72;
  transition: opacity 140ms ease, color 140ms ease, background 140ms ease;
}
.tg-ctx-jump-btn:hover {
  opacity: 1;
  color: var(--primary, #2563eb);
  background: color-mix(in srgb, var(--foreground, #1f2328) 7%, transparent);
}
.tg-ctx-jump-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 13px;
  height: 13px;
}
.tg-ctx-modal-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  margin: 0 2px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--muted-foreground, #656d76);
  cursor: pointer;
  flex-shrink: 0;
  align-self: center;
  transition: color 140ms ease, background 140ms ease;
}
.tg-ctx-modal-trigger:hover {
  color: var(--primary, #2563eb);
  background: color-mix(in srgb, var(--foreground, #1f2328) 7%, transparent);
}
.tg-ctx-modal-host {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  display: block;
}
.tg-ctx-ovcard-toggle:focus-visible,
.tg-ctx-ovcard-icon-btn:focus-visible,
.tg-ctx-ovcard-seg-row:focus-visible,
.tg-ctx-ovcard-quick-btn:focus-visible,
.tg-ctx-jump-btn:focus-visible,
.tg-ctx-modal-trigger:focus-visible {
  outline: 2px solid var(--ring, var(--primary, #2563eb));
  outline-offset: 1px;
}
@keyframes tg-ctx-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.4; transform: scale(0.85); }
}
`;

  // 当未注入外部 CSS 时在 ShadowRoot 内部使用的极简结构兜底样式
  const FALLBACK_SHADOW_CSS = `
:host {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--background, #ffffff);
  color: var(--foreground, #1f2328);
  font-family: var(--font-sans, "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif);
  font-size: 13px;
}
:host([data-theme="dark"]) {
  color-scheme: dark;
  background: var(--background, #14161a);
  color: var(--foreground, #e8edf5);
}
:host([data-theme="light"]) {
  color-scheme: light;
}
:host([data-tiangong-root="session-ctx-modal"]),
:host([data-tiangong-root="session-ctx-modal"][data-theme="dark"]) {
  background: transparent;
}
.tg-views-shell {
  position: relative;
  display: flex;
  flex: 1 1 auto;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.tg-views-main {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 16px;
}
.tg-views-pane[hidden] {
  display: none;
}
.tg-drawer-backdrop {
  display: none;
}
.tg-drawer-backdrop.is-open {
  display: none;
}
.tg-drawer {
  width: 420px;
  max-width: 100%;
  flex-shrink: 0;
  display: none;
  flex-direction: column;
  min-height: 0;
  border-left: 1px solid var(--border, rgba(127, 127, 127, 0.24));
  background: var(--card, var(--background, #ffffff));
}
.tg-drawer.is-open {
  display: flex;
}
.tg-drawer-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--border, rgba(127, 127, 127, 0.2));
}
.tg-drawer-title-wrap {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
  flex: 1 1 auto;
}
.tg-drawer-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  overscroll-behavior: contain;
  padding: 12px 14px;
}
.tg-drawer-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.tg-drawer-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 9px;
  border-radius: 6px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.28));
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.tg-drawer-btn.is-primary {
  border-color: var(--primary, #2563eb);
  color: var(--primary, #2563eb);
}
.tg-drawer-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  cursor: pointer;
}
.tg-drawer-code-table {
  display: table;
  width: 100%;
  font-family: var(--font-mono, ui-monospace, Consolas, monospace);
  font-size: 12px;
  line-height: 1.5;
}
.tg-drawer-line {
  display: table-row;
}
.tg-drawer-lineno {
  display: table-cell;
  padding-right: 12px;
  text-align: right;
  opacity: 0.55;
  user-select: none;
}
.tg-drawer-code-text {
  display: table-cell;
  white-space: pre-wrap;
  word-break: break-word;
}
.tg-drawer-image {
  max-width: 100%;
  height: auto;
  display: block;
}
.tg-ctx-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  background: rgba(15, 23, 42, 0.56);
}
.tg-ctx-modal-dialog {
  display: flex;
  flex-direction: column;
  width: min(1160px, 94vw);
  height: min(86vh, 900px);
  max-width: 100%;
  max-height: 100%;
  min-width: 0;
  min-height: 0;
  border-radius: 12px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.25));
  background: var(--background, #ffffff);
  color: var(--foreground, #1f2328);
  overflow: hidden;
}
.tg-ctx-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border, rgba(127, 127, 127, 0.2));
  flex-shrink: 0;
}
.tg-ctx-modal-title-wrap {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.tg-ctx-modal-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 700;
}
.tg-ctx-modal-shortcut {
  padding: 2px 7px;
  border-radius: 9999px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.24));
  font-size: 10.5px;
}
.tg-ctx-modal-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.tg-ctx-modal-action-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 26px;
  padding: 3px 9px;
  border-radius: 6px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.26));
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}
.tg-ctx-modal-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  cursor: pointer;
}
.tg-ctx-modal-body {
  position: relative;
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
`;

  let disposed = false;
  let styleEl = null;
  let tabbarEl = null;
  let fallbackBarEl = null;
  let overlayEl = null;
  let shadowRoot = null;
  let contextPaneEl = null;
  let fleetPaneEl = null;
  let drawerBackdropEl = null;
  let drawerEl = null;

  let activeTab = 'chat';
  let currentConversationId = '';
  let currentWorkspaceRoot = '';
  let currentIsCloudRemote = false;
  let tabbarMode = 'none';
  let overlayMode = 'none';

  let contextHandle = null;
  let contextMountedConvId = '';
  let contextMountedWsRoot = '';
  let contextPendingRefresh = false;
  let fleetHandle = null;
  let fleetMountedConvId = '';
  let fleetPendingRefresh = false;

  let drawerOpen = false;
  let drawerReqSeq = 0;
  let copyFeedbackTimer = null;

  let ovCardEl = null;
  let ovCardFolded = false;
  let ovCardConvId = '';
  let ovCardData = null;
  let ovCardLoading = false;
  let ovCardError = '';
  let ovCardDirty = false;
  let ovCardReqSeq = 0;
  let ovCardLastFetchAt = 0;
  let ovCardThrottleTimer = null;

  const mountedJumpButtons = new Set();
  const jumpButtonByResponse = new WeakMap();

  let modalTriggerEl = null;
  let modalHostEl = null;
  let modalShadowRoot = null;
  let modalBackdropEl = null;
  let modalDialogEl = null;
  let modalShortcutEl = null;
  let modalOpenTabBtn = null;
  let modalContextPaneEl = null;
  let modalDrawerBackdropEl = null;
  let modalDrawerEl = null;
  let modalContextHandle = null;
  let modalOpen = false;
  let modalFullView = false;
  let modalDrawerOpen = false;
  let modalDrawerReqSeq = 0;
  let modalReturnFocusEl = null;
  let modalDrawerReturnFocusEl = null;
  let overlayDrawerReturnFocusEl = null;
  let lastHandledEscapeEvent = null;

  const sessionDataCache = new Map();
  let pendingSectionFocus = null;
  let pendingPostNavIntent = null;
  const agentInspectorSectionStates = new Map();

  let subscribedStore = null;
  let reduxUnsubscribe = null;
  let reduxThrottleTimer = null;
  let lastFamilySignature = '';
  let liveMap = new Map();
  let externalSummaryIds = new Set();
  let lastReportedHostByok = null;

  let unsubHostEvents = null;
  let themeObserver = null;
  let placementResizeObserver = null;
  let observedPlacementNodes = new Set();
  let mediaQueryList = null;
  let mediaQueryListener = null;
  let lastActiveInteractionEl = null;
  let activeAnchorEl = null;
  let activeOverviewHostEl = null;
  let activeOverviewPanelEl = null;
  let internalDragActive = false;

  const tabBarControls = {
    primary: null,
    fallback: null
  };

  let settingsState = {
    enabled: true,
    resetTabOnConversationChange: true,
    fleetTabVisibility: 'always',
    defaultTimelineGranularity: 'turn',
    defaultTimelineMode: 'total',
    contextPlacement: 'all',
    overviewAutoSteps: 200,
    defaultDeltaBase: 'turn',
    defaultToolSort: 'size',
    defaultFileSort: 'count',
    contextJumpEnabled: true,
    contextModalShortcut: DEFAULT_MODAL_SHORTCUT,
    numberFormat: 'en'
  };

  let badgeState = {
    conversationId: '',
    ctxFillPct: null,
    cacheHitRatePct: null,
    hasUnexpectedDrop: false,
    rpcFleetMemberCount: 0,
    rpcFleetRunningCount: 0,
    liveFamilyCount: 0,
    liveRunningCount: 0
  };

  function readOvCardFolded() {
    try {
      if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.getItem === 'function') {
        return localStorage.getItem(LS_OVCARD_FOLDED_KEY) === '1';
      }
    } catch {
      // 容错缺失或禁用 localStorage
    }
    return false;
  }

  function writeOvCardFolded(folded) {
    try {
      if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.setItem === 'function') {
        localStorage.setItem(LS_OVCARD_FOLDED_KEY, folded ? '1' : '0');
      }
    } catch {
      // 容错缺失或禁用 localStorage
    }
  }

  ovCardFolded = readOvCardFolded();

  function getDoc() {
    return typeof document !== 'undefined' ? document : null;
  }

  function clearChildren(el) {
    if (!el) return;
    if (typeof el.replaceChildren === 'function') {
      el.replaceChildren();
      return;
    }
    while (el.firstChild) {
      el.removeChild(el.firstChild);
    }
  }

  function makeEl(tag, className, text) {
    const doc = getDoc();
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  function setElementVisible(el, visible, displayWhenVisible) {
    if (!el) return;
    if (visible) {
      el.hidden = false;
      if (typeof el.removeAttribute === 'function') el.removeAttribute('hidden');
      if (el.style) el.style.display = displayWhenVisible !== undefined ? displayWhenVisible : '';
    } else {
      el.hidden = true;
      if (typeof el.setAttribute === 'function') el.setAttribute('hidden', '');
      if (el.style) el.style.display = 'none';
    }
  }

  function isDescendantOrSelf(ancestor, node) {
    if (!ancestor || !node) return false;
    if (ancestor === node) return true;
    if (typeof ancestor.contains === 'function') {
      try {
        return ancestor.contains(node);
      } catch {
        // 忽略宿主 contains 异常并回退遍历
      }
    }
    let cur = node;
    while (cur) {
      if (cur === ancestor) return true;
      cur = cur.parentNode || null;
    }
    return false;
  }

  function makeSvgIcon(kind, size) {
    const doc = getDoc();
    if (!doc) return null;
    const px = size || 13;
    const createSvg = typeof doc.createElementNS === 'function'
      ? (t) => doc.createElementNS(SVG_NS, t)
      : (t) => doc.createElement(t);
    const svg = createSvg('svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', String(px));
    svg.setAttribute('height', String(px));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');

    const pathsByKind = {
      chat: [
        'M2.5 3.5A1.5 1.5 0 0 1 4 2H12A1.5 1.5 0 0 1 13.5 3.5V9.5A1.5 1.5 0 0 1 12 11H6.5L3.5 13.8V11H4A1.5 1.5 0 0 1 2.5 9.5Z'
      ],
      context: [
        'M8 2.2L13.5 5.2L8 8.2L2.5 5.2Z',
        'M2.5 8L8 11L13.5 8',
        'M2.5 10.8L8 13.8L13.5 10.8'
      ],
      fleet: [
        'M4.5 4.2A1.5 1.5 0 1 0 4.5 1.2A1.5 1.5 0 1 0 4.5 4.2Z',
        'M4.5 14.8A1.5 1.5 0 1 0 4.5 11.8A1.5 1.5 0 1 0 4.5 14.8Z',
        'M11.8 9.5A1.5 1.5 0 1 0 11.8 6.5A1.5 1.5 0 1 0 11.8 9.5Z',
        'M4.5 4.2V11.8',
        'M4.5 6.5C4.5 8 7 8 10.3 8'
      ],
      close: [
        'M4.2 4.2L11.8 11.8',
        'M11.8 4.2L4.2 11.8'
      ],
      copy: [
        'M5.5 5.5H12.5V13.5H5.5Z',
        'M3.5 10.5H2.8A.8.8 0 0 1 2 9.7V3.3A.8.8 0 0 1 2.8 2.5H9.2A.8.8 0 0 1 10 3.3V4'
      ],
      jump: [
        'M6 3.5H12.5V10',
        'M12.5 3.5L5.5 10.5',
        'M10.5 12.5H3.5V5.5'
      ],
      refresh: [
        'M13.5 3.5V7H10',
        'M2.5 12.5V9H6',
        'M3.2 6A5.5 5.5 0 0 1 12.5 4.2L13.5 5.5',
        'M12.8 10A5.5 5.5 0 0 1 3.5 11.8L2.5 10.5'
      ],
      chevronDown: [
        'M4 6L8 10L12 6'
      ],
      chevronRight: [
        'M6 4L10 8L6 12'
      ],
      expand: [
        'M9.5 2.5H13.5V6.5',
        'M6.5 13.5H2.5V9.5',
        'M13.5 2.5L9 7',
        'M2.5 13.5L7 9'
      ]
    };

    const list = pathsByKind[kind] || [];
    for (const d of list) {
      const p = createSvg('path');
      p.setAttribute('d', d);
      svg.appendChild(p);
    }
    return svg;
  }

  function extractConversationId(pathname) {
    const raw = String(pathname || '');
    const forkMatch = raw.match(/^\/forked\/([^/?#]+)\/([^/?#]+)/);
    if (forkMatch && forkMatch[2]) {
      try {
        return decodeURIComponent(forkMatch[2]).trim();
      } catch {
        return String(forkMatch[2]).trim();
      }
    }
    const match = raw.match(/^\/c\/([^/?#]+)/);
    if (!match || !match[1]) return '';
    try {
      return decodeURIComponent(match[1]).trim();
    } catch {
      return String(match[1]).trim();
    }
  }

  function isCloudRemoteUri(rawUri) {
    if (typeof rawUri !== 'string') return false;
    return /^(?:https?:|cloud:|remote:|antigravity-cloud:|gcp:)/i.test(rawUri.trim());
  }

  function uriToLocalPath(rawUri) {
    if (typeof rawUri !== 'string') return '';
    const trimmed = rawUri.trim();
    if (!trimmed || /^(?:vscode-remote|ssh):/i.test(trimmed)) return '';
    if (/^file:\/\//i.test(trimmed)) {
      let rest = trimmed.replace(/^file:\/\//i, '');
      if (/^localhost\//i.test(rest)) rest = rest.slice('localhost'.length);
      let decoded = rest;
      try {
        decoded = decodeURIComponent(rest);
      } catch {
        decoded = rest;
      }
      if (/^\/[A-Za-z]:\//.test(decoded)) {
        decoded = decoded.slice(1);
      }
      return decoded;
    }
    return trimmed;
  }

  function detectHostTheme() {
    const doc = getDoc();
    if (doc) {
      if (doc.body && typeof doc.body.getAttribute === 'function') {
        const bodyTheme = String(doc.body.getAttribute('data-theme') || '').toLowerCase();
        if (bodyTheme === 'dark') return 'dark';
        if (bodyTheme === 'light') return 'light';
      }
      const rootEl = doc.documentElement;
      if (rootEl) {
        if (rootEl.classList && rootEl.classList.contains('dark')) return 'dark';
        if (rootEl.classList && rootEl.classList.contains('light')) return 'light';
        const attrTheme = String(rootEl.getAttribute('data-theme') || '').toLowerCase();
        if (attrTheme === 'dark') return 'dark';
        if (attrTheme === 'light') return 'light';
        if (typeof getComputedStyle === 'function') {
          try {
            const scheme = String(getComputedStyle(rootEl).colorScheme || '').toLowerCase();
            if (scheme === 'dark') return 'dark';
            if (scheme === 'light') return 'light';
          } catch {
            // 忽略计算样式异常
          }
        }
      }
      if (doc.body) {
        if (doc.body.classList) {
          if (doc.body.classList.contains('dark')) return 'dark';
          if (doc.body.classList.contains('light')) return 'light';
        }
        if (typeof getComputedStyle === 'function') {
          try {
            const bodyScheme = String(getComputedStyle(doc.body).colorScheme || '').toLowerCase();
            if (bodyScheme === 'dark') return 'dark';
            if (bodyScheme === 'light') return 'light';
          } catch {
            // 忽略计算样式异常
          }
        }
      }
    }
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      try {
        if (window.matchMedia('(prefers-color-scheme: dark)').matches) return 'dark';
      } catch {
        // 忽略媒体查询异常
      }
    }
    return 'light';
  }

  function syncOverlayTheme() {
    const theme = detectHostTheme();
    if (overlayEl) {
      overlayEl.setAttribute('data-theme', theme);
    }
    if (modalHostEl) {
      modalHostEl.setAttribute('data-theme', theme);
    }
  }

  function parseShortcutTokens(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const parts = trimmed.split('+').map((p) => p.trim());
    if (parts.length < 2 || parts.length > 4) return null;
    const keyToken = parts[parts.length - 1];
    if (!/^[A-Za-z0-9]$/.test(keyToken)) return null;
    const seen = new Set();
    const mods = [];
    for (let i = 0; i < parts.length - 1; i++) {
      const canonical = MODAL_SHORTCUT_MOD_MAP[parts[i].toLowerCase()];
      if (!canonical) return null;
      seen.add(canonical);
      mods.push(canonical);
    }
    if (seen.size !== parts.length - 1) return null;
    return { mods, key: keyToken.toUpperCase(), seen };
  }

  function normalizeShortcutString(raw) {
    const parsed = parseShortcutTokens(raw);
    return parsed ? parsed.mods.join('+') + '+' + parsed.key : DEFAULT_MODAL_SHORTCUT;
  }

  function parseModalShortcut(raw) {
    const str = typeof raw === 'string' && raw.trim() ? raw : DEFAULT_MODAL_SHORTCUT;
    const parsed = parseShortcutTokens(str);
    if (!parsed) return null;
    return {
      ctrl: parsed.seen.has('Ctrl'),
      alt: parsed.seen.has('Alt'),
      shift: parsed.seen.has('Shift'),
      meta: parsed.seen.has('Meta'),
      key: parsed.key.toLowerCase()
    };
  }

  function isEditableElement(node) {
    if (!node || typeof node !== 'object') return false;
    const tag = String(node.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (node.isContentEditable === true) return true;
    if (typeof node.getAttribute === 'function') {
      const ce = node.getAttribute('contenteditable');
      if (ce === '' || ce === 'true') return true;
    }
    return false;
  }

  function matchesModalShortcut(ev, parsed) {
    if (!ev || !parsed || ev.isComposing || ev.repeat) return false;
    if (Boolean(ev.ctrlKey) !== parsed.ctrl) return false;
    if (Boolean(ev.altKey) !== parsed.alt) return false;
    if (Boolean(ev.shiftKey) !== parsed.shift) return false;
    if (Boolean(ev.metaKey) !== parsed.meta) return false;
    let pathTarget = null;
    if (typeof ev.composedPath === 'function') {
      try {
        const path = ev.composedPath();
        if (Array.isArray(path) && path.length > 0) pathTarget = path[0];
      } catch {
        // Fail-Open：忽略受限事件路径读取异常
      }
    }
    const editTarget = pathTarget || ev.target;
    if (!parsed.ctrl && !parsed.alt && !parsed.meta && parsed.shift && (isEditableElement(ev.target) || isEditableElement(editTarget))) {
      return false;
    }
    const evKey = typeof ev.key === 'string' ? ev.key.toLowerCase() : '';
    const evCode = typeof ev.code === 'string' ? ev.code.toLowerCase() : '';
    const expectedCode = /^[a-z]$/.test(parsed.key)
      ? 'key' + parsed.key
      : (/^[0-9]$/.test(parsed.key) ? 'digit' + parsed.key : '');
    return evKey === parsed.key || (Boolean(expectedCode) && evCode === expectedCode);
  }

  function readInsightsSettingsFromClient(rawSettings) {
    const base = typeof native.getClientSettings === 'function' ? native.getClientSettings() : null;
    const merged = Object.assign(
      {},
      base && typeof base === 'object' ? base : {},
      rawSettings && typeof rawSettings === 'object' ? rawSettings : {}
    );
    if (merged.globalEnabled === false) {
      return {
        enabled: false,
        resetTabOnConversationChange: true,
        fleetTabVisibility: 'always',
        defaultTimelineGranularity: 'turn',
        defaultTimelineMode: 'total',
        contextPlacement: 'all',
        overviewAutoSteps: 200,
        defaultDeltaBase: 'turn',
        defaultToolSort: 'size',
        defaultFileSort: 'count',
        contextJumpEnabled: true,
        contextModalShortcut: DEFAULT_MODAL_SHORTCUT,
        numberFormat: 'en'
      };
    }
    const ins = merged.insights && typeof merged.insights === 'object' ? merged.insights : {};
    const vis = ins.fleetTabVisibility;
    const placement = ins.contextPlacement;
    let autoSteps = 200;
    if (
      ins.overviewAutoSteps !== null &&
      ins.overviewAutoSteps !== undefined &&
      typeof ins.overviewAutoSteps !== 'boolean' &&
      !(typeof ins.overviewAutoSteps === 'string' && ins.overviewAutoSteps.trim() === '')
    ) {
      const n = Number(ins.overviewAutoSteps);
      if (Number.isFinite(n) && n >= 0) {
        autoSteps = Math.floor(n);
      }
    }
    return {
      enabled: ins.enabled !== false && ins.sessionTabsEnabled !== false,
      resetTabOnConversationChange: ins.resetTabOnConversationChange !== false,
      fleetTabVisibility: vis === 'when-children' || vis === 'hidden' ? vis : 'always',
      defaultTimelineGranularity: ins.defaultTimelineGranularity === 'step' ? 'step' : 'turn',
      defaultTimelineMode: ins.defaultTimelineMode === 'delta' ? 'delta' : 'total',
      contextPlacement: placement === 'tab' || placement === 'sidebar' || placement === 'hide' ? placement : 'all',
      overviewAutoSteps: autoSteps,
      defaultDeltaBase: ins.defaultDeltaBase === 'step' ? 'step' : 'turn',
      defaultToolSort: ins.defaultToolSort === 'count' || ins.defaultToolSort === 'name' ? ins.defaultToolSort : 'size',
      defaultFileSort:
        ins.defaultFileSort === 'lines' ||
        ins.defaultFileSort === 'latest' ||
        ins.defaultFileSort === 'path' ||
        ins.defaultFileSort === 'name'
          ? ins.defaultFileSort
          : 'count',
      contextJumpEnabled: ins.contextJumpEnabled !== false,
      contextModalShortcut: normalizeShortcutString(ins.contextModalShortcut),
      numberFormat: sanitizeNumberFormat(ins.numberFormat)
    };
  }

  function shouldShowContextTab() {
    return settingsState.enabled && (
      settingsState.contextPlacement === 'all' ||
      settingsState.contextPlacement === 'tab'
    );
  }

  function shouldShowOverviewCard() {
    return settingsState.enabled && (
      settingsState.contextPlacement === 'all' ||
      settingsState.contextPlacement === 'sidebar'
    );
  }

  function shouldShowContextJump() {
    return settingsState.enabled &&
      settingsState.contextJumpEnabled !== false &&
      settingsState.contextPlacement !== 'hide';
  }

  function shouldShowModalTrigger() {
    return settingsState.enabled && settingsState.contextPlacement !== 'hide';
  }

  function diffContextViewSettingsPatch(prev, next) {
    const patch = {};
    let hasChange = false;
    for (let i = 0; i < CONTEXT_VIEW_SETTING_KEYS.length; i++) {
      const key = CONTEXT_VIEW_SETTING_KEYS[i];
      if (!prev || prev[key] !== next[key]) {
        patch[key] = next[key];
        hasChange = true;
      }
    }
    return hasChange ? patch : null;
  }

  function getReactFiber(el) {
    if (!el || typeof el !== 'object') return null;
    try {
      const keys = Object.keys(el);
      for (let i = 0; i < keys.length; i++) {
        if (keys[i].startsWith('__reactFiber$') || keys[i].startsWith('__reactContainer$')) {
          return el[keys[i]];
        }
      }
    } catch {
      // 忽略属性读取异常
    }
    return null;
  }

  function findHostRouter() {
    const doc = getDoc();
    if (!doc || typeof doc.querySelector !== 'function') return null;
    const rootEl = doc.querySelector('#root');
    const seeds = [
      doc.querySelector('a[href="/customizations"]'),
      doc.querySelector('[data-testid="plugins-button"]'),
      doc.querySelector('[data-testid="sidebar-navigation-items"]'),
      doc.querySelector('[data-testid="titlebar-more-actions"]'),
      doc.querySelector('[data-testid="overview-panel-host"]'),
      rootEl && rootEl.firstElementChild,
      rootEl,
      doc.body && doc.body.firstElementChild
    ];

    for (const seed of seeds) {
      if (!seed) continue;
      let node = getReactFiber(seed);
      let steps = 0;
      while (node && steps < 256) {
        steps += 1;
        if (node.tag === 10) {
          const val = node.memoizedProps && node.memoizedProps.value;
          if (val && typeof val.navigate === 'function' && typeof val.buildRouteTree === 'function') {
            return val;
          }
        }
        node = node.return;
      }
    }
    return null;
  }

  function findReduxStore() {
    if (subscribedStore && typeof subscribedStore.getState === 'function') {
      try {
        subscribedStore.getState();
        return subscribedStore;
      } catch {
        subscribedStore = null;
      }
    }
    const doc = getDoc();
    if (!doc) return null;

    const rootEl = typeof doc.querySelector === 'function' ? doc.querySelector('#root') : null;
    const seeds = [];
    if (typeof doc.querySelector === 'function') {
      for (const sel of [
        '[aria-label="Message input"]',
        '[data-testid="overview-panel-host"]',
        '[data-testid="titlebar-more-actions"]',
        '[data-testid="overview-panel"]',
        'a[href="/customizations"]',
        '[data-testid="plugins-button"]',
        '[data-testid="sidebar-navigation-items"]'
      ]) {
        const el = doc.querySelector(sel);
        if (el) seeds.push(el);
      }
    }
    if (rootEl) {
      if (rootEl.firstElementChild) seeds.push(rootEl.firstElementChild);
      seeds.push(rootEl);
    }
    if (doc.body) {
      if (doc.body.firstElementChild) seeds.push(doc.body.firstElementChild);
      seeds.push(doc.body);
    }

    // 首选沿 __reactFiber$ 向上查找 tag === 10 的 Provider value.store
    for (const seed of seeds) {
      if (!seed) continue;
      let node = getReactFiber(seed);
      let steps = 0;
      while (node && steps < 256) {
        steps += 1;
        if (node.tag === 10) {
          const store = node.memoizedProps && node.memoizedProps.value && node.memoizedProps.value.store;
          if (store && typeof store.getState === 'function' && typeof store.subscribe === 'function') {
            return store;
          }
        }
        node = node.return;
      }
    }

    // 回退扫描 Fiber 树（兼容直接挂载在节点 props.store 的测试桩或简化容器）
    const queue = [];
    for (const seed of seeds) {
      const f = getReactFiber(seed);
      if (f) queue.push(f);
    }
    const visited = new Set();
    let fallbackStore = null;
    let scanned = 0;
    while (queue.length > 0 && scanned < 1500) {
      const fiber = queue.shift();
      if (!fiber || typeof fiber !== 'object' || visited.has(fiber)) continue;
      visited.add(fiber);
      scanned += 1;

      const cands = [
        fiber.memoizedProps && fiber.memoizedProps.value && fiber.memoizedProps.value.store,
        fiber.memoizedProps && fiber.memoizedProps.store,
        fiber.stateNode && fiber.stateNode.store
      ];
      for (const cand of cands) {
        if (cand && typeof cand.getState === 'function') {
          if (typeof cand.subscribe === 'function') {
            return cand;
          }
          if (!fallbackStore) fallbackStore = cand;
        }
      }
      if (fiber.return) queue.push(fiber.return);
      if (fiber.child) queue.push(fiber.child);
      if (fiber.sibling) queue.push(fiber.sibling);
    }
    return fallbackStore;
  }

  function parseTimestampMs(raw) {
    if (!raw) return 0;
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
    }
    if (typeof raw === 'string' && raw.trim()) {
      const trimmed = raw.trim();
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const n = Number(trimmed);
        return n < 1e11 ? Math.round(n * 1000) : Math.round(n);
      }
      const parsed = Date.parse(trimmed);
      return Number.isFinite(parsed) ? parsed : 0;
    }
    if (typeof raw === 'object' && raw.seconds !== undefined) {
      const sec = Number(raw.seconds || 0);
      const nanos = Number(raw.nanos || 0);
      if (Number.isFinite(sec) && sec > 0) {
        return Math.round(sec * 1000 + (Number.isFinite(nanos) ? nanos / 1e6 : 0));
      }
    }
    return 0;
  }

  function extractSummaryWorkspaceUris(entry) {
    if (!entry || typeof entry !== 'object') return [];
    const uris = [];
    const pushUri = (val) => {
      if (typeof val === 'string' && val.trim() && !uris.includes(val.trim())) {
        uris.push(val.trim());
      }
    };
    // 优先读取 trajectoryMetadata.workspaceUris 与 workspaceUris（v2.39+ Worktree 分叉真实路径在此）
    if (entry.trajectoryMetadata && Array.isArray(entry.trajectoryMetadata.workspaceUris)) {
      for (const u of entry.trajectoryMetadata.workspaceUris) pushUri(u);
    }
    if (Array.isArray(entry.workspaceUris)) {
      for (const u of entry.workspaceUris) pushUri(u);
    }
    const lists = [
      entry.trajectoryMetadata && entry.trajectoryMetadata.workspaces,
      entry.workspaces
    ];
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const ws of list) {
        if (typeof ws === 'string') {
          pushUri(ws);
        } else if (ws && typeof ws === 'object') {
          pushUri(
            ws.workspaceFolderAbsoluteUri ||
            ws.gitRootAbsoluteUri ||
            ws.absoluteUri ||
            ws.cwdUri ||
            ws.uri
          );
        }
      }
    }
    pushUri(
      entry.workspaceFolderAbsoluteUri ||
      entry.gitRootAbsoluteUri ||
      entry.absoluteUri ||
      entry.cwdUri
    );
    return uris;
  }

  function normalizeSummaryEntry(conversationId, raw) {
    if (!raw || typeof raw !== 'object') return null;
    const meta = raw.trajectoryMetadata && typeof raw.trajectoryMetadata === 'object'
      ? raw.trajectoryMetadata
      : {};
    const killed = Boolean(raw.killed);
    const notFullyIdle = Boolean(raw.notFullyIdle);
    const rawStatus = raw.status;
    const statusNum = typeof rawStatus === 'number' ? rawStatus : Number(rawStatus);
    const statusStr = typeof rawStatus === 'string' ? rawStatus.trim() : String(rawStatus ?? '');
    const termReason = raw.latestExecutorTerminationReason ?? raw.terminationReason;
    const isTerminalReason = termReason === 1 || termReason === 2 || termReason === 3 || termReason === 6 || termReason === 11;
    const hasWaiting = Array.isArray(raw.waitingSteps) && raw.waitingSteps.length > 0;

    let isRunning = false;
    if (!killed) {
      if (typeof raw.isRunning === 'boolean') {
        isRunning = raw.isRunning;
      } else if (
        statusNum === 2 ||
        statusNum === 3 ||
        statusNum === 4 ||
        statusStr === 'CASCADE_RUN_STATUS_RUNNING' ||
        statusStr.toLowerCase() === 'running' ||
        hasWaiting
      ) {
        isRunning = true;
      } else if (notFullyIdle && !isTerminalReason) {
        isRunning = true;
      }
    }

    const agentName = String(
      raw.agentName ||
      meta.agentName ||
      (raw.annotations && raw.annotations.agentName) ||
      ''
    ).trim();

    const forkParentConversationId = String(
      meta.forkParentConversationId ||
      raw.forkParentConversationId ||
      meta.forkedFromConversationId ||
      raw.forkedFromConversationId ||
      meta.sourceCascadeId ||
      raw.sourceCascadeId ||
      ''
    ).trim();
    const trajectoryType = Number(raw.trajectoryType ?? meta.trajectoryType ?? 0);

    const rawWorkflowParentId = String(
      (meta.workflowOrigin && meta.workflowOrigin.parentConversationId) ||
      (meta.origin && meta.origin.workflow && meta.origin.workflow.parentConversationId) ||
      (meta.origin && meta.origin.parentConversationId) ||
      (raw.origin && raw.origin.workflow && raw.origin.workflow.parentConversationId) ||
      ''
    ).trim();
    const workflowRole = String(
      (meta.workflowOrigin && meta.workflowOrigin.role) ||
      (meta.origin && meta.origin.workflow && meta.origin.workflow.role) ||
      (raw.origin && raw.origin.workflow && raw.origin.workflow.role) ||
      ''
    ).trim();
    const rawWorkflowStep =
      (meta.workflowOrigin && meta.workflowOrigin.stepIndex) ??
      (meta.origin && meta.origin.workflow && meta.origin.workflow.stepIndex) ??
      (raw.origin && raw.origin.workflow && raw.origin.workflow.stepIndex) ??
      null;
    const workflowStepIndex =
      typeof rawWorkflowStep === 'number' && Number.isFinite(rawWorkflowStep) && rawWorkflowStep >= 0
        ? Math.trunc(rawWorkflowStep)
        : null;
    const rawRootFallbackId = agentName
      ? String(meta.rootConversationId || raw.rootConversationId || '').trim()
      : '';
    const rawParentId = String(
      meta.parentConversationId ||
      raw.parentConversationId ||
      meta.parentCascadeId ||
      raw.parentCascadeId ||
      rawWorkflowParentId ||
      (rawRootFallbackId && rawRootFallbackId !== conversationId ? rawRootFallbackId : '') ||
      (raw.baseTrajectoryIdentifier && raw.baseTrajectoryIdentifier.identifier && raw.baseTrajectoryIdentifier.identifier.value) ||
      (meta.baseTrajectoryIdentifier && meta.baseTrajectoryIdentifier.identifier && meta.baseTrajectoryIdentifier.identifier.value) ||
      ''
    ).trim();
    // 严格区分顶层分叉会话与子代理/Swarm worker：严禁将顶层分叉来源写进 parentConversationId 污染家族编队
    const isTopLevelFork = Boolean(
      !agentName && (
        trajectoryType === 22 ||
        (forkParentConversationId && (!rawParentId || rawParentId === forkParentConversationId))
      )
    );
    const parentConversationId = isTopLevelFork ? '' : rawParentId;
    const isWorkflowAgent = Boolean(rawWorkflowParentId && !isTopLevelFork);

    const title = String(
      (raw.annotations && raw.annotations.title) ||
      raw.title ||
      raw.summary ||
      ''
    ).trim();

    return {
      conversationId,
      title,
      status: statusStr,
      isRunning,
      notFullyIdle,
      killed,
      stepCount: Math.max(0, Number(raw.stepCount ?? raw.stepsCount ?? 0) || 0),
      agentName,
      parentConversationId,
      isWorkflowAgent,
      workflowRole,
      workflowStepIndex,
      forkParentConversationId,
      cloud: Boolean(raw.cloud === true || meta.cloud === true),
      offlineRemoteControlCache: Boolean(
        raw.offlineRemoteControlCache === true || meta.offlineRemoteControlCache === true
      ),
      isExternal: Boolean(raw.isExternal === true),
      workspaceUris: extractSummaryWorkspaceUris(raw),
      lastModifiedMs: parseTimestampMs(raw.lastModifiedMs || raw.lastModifiedTime),
      unread: Boolean(raw.unread)
    };
  }

  function extractExternalSummaryIdSet(rawExternal) {
    const ids = new Set();
    if (!rawExternal || typeof rawExternal !== 'object') return ids;
    if (rawExternal instanceof Map) {
      for (const k of rawExternal.keys()) {
        const id = String(k || '').trim();
        if (id) ids.add(id);
      }
      return ids;
    }
    for (const k of Object.keys(rawExternal)) {
      const id = String(k || '').trim();
      if (id) ids.add(id);
    }
    return ids;
  }

  function extractFocusedPaneCascadeId(rootState) {
    const layout = rootState && rootState.multiConvoLayout;
    if (!layout || typeof layout !== 'object') return '';
    const directFocused = pickValidConvId(layout.focusedCascadeId || layout.activeCascadeId || layout.focusedConversationId);
    const focusedPaneId = String(layout.focusedPaneId || layout.activePaneId || layout.focusedId || '').trim();
    const rootNode = layout.rootNode || layout.root || null;
    if (rootNode && typeof rootNode === 'object' && focusedPaneId) {
      const queue = [rootNode];
      const visited = new Set();
      let scanned = 0;
      while (queue.length > 0 && scanned < 128) {
        const node = queue.shift();
        if (!node || typeof node !== 'object' || visited.has(node)) continue;
        visited.add(node);
        scanned += 1;
        const nodeId = String(node.id || node.paneId || node.key || '').trim();
        if (nodeId && nodeId === focusedPaneId) {
          const cid = pickValidConvId(node.cascadeId || node.conversationId || node.trajectoryId);
          if (cid) return cid;
        }
        if (Array.isArray(node.children)) {
          for (const child of node.children) queue.push(child);
        }
        if (Array.isArray(node.panes)) {
          for (const pane of node.panes) queue.push(pane);
        }
        if (node.first) queue.push(node.first);
        if (node.second) queue.push(node.second);
        if (node.left) queue.push(node.left);
        if (node.right) queue.push(node.right);
      }
    }
    return directFocused;
  }

  function isCloudRemoteConversation(conversationId, rootState) {
    if (!conversationId) return false;
    if (externalSummaryIds.has(conversationId)) return true;
    const live = liveMap.get(conversationId);
    if (live) {
      if (live.cloud || live.offlineRemoteControlCache || live.isExternal) return true;
      if (Array.isArray(live.workspaceUris) && live.workspaceUris.length > 0) {
        const hasLocal = live.workspaceUris.some((u) => !isCloudRemoteUri(u) && Boolean(uriToLocalPath(u)));
        const hasCloud = live.workspaceUris.some((u) => isCloudRemoteUri(u));
        if (hasCloud && !hasLocal) return true;
      }
    }
    if (rootState && rootState.trajectorySummaries) {
      const ext = rootState.trajectorySummaries.externalSummaries;
      if (ext && typeof ext === 'object') {
        if (ext instanceof Map ? ext.has(conversationId) : Object.prototype.hasOwnProperty.call(ext, conversationId)) {
          return true;
        }
      }
      const rawSummaries = rootState.trajectorySummaries.summaries;
      const raw = rawSummaries && typeof rawSummaries === 'object'
        ? (rawSummaries instanceof Map ? rawSummaries.get(conversationId) : rawSummaries[conversationId])
        : null;
      if (raw && typeof raw === 'object') {
        const meta = raw.trajectoryMetadata && typeof raw.trajectoryMetadata === 'object' ? raw.trajectoryMetadata : null;
        if (
          raw.cloud === true ||
          raw.offlineRemoteControlCache === true ||
          (meta && (meta.cloud === true || meta.offlineRemoteControlCache === true))
        ) {
          return true;
        }
        const rawUris = extractSummaryWorkspaceUris(raw);
        if (rawUris.length > 0) {
          const hasLocal = rawUris.some((u) => !isCloudRemoteUri(u) && Boolean(uriToLocalPath(u)));
          const hasCloud = rawUris.some((u) => isCloudRemoteUri(u));
          if (hasCloud && !hasLocal) return true;
        }
      }
    }
    return false;
  }

  function syncHostByokFromRootState(rootState) {
    if (disposed || !rootState || typeof rootState !== 'object') return;
    const userStatus = rootState.userStatus;
    if (!userStatus || typeof userStatus !== 'object') return;
    const flag = userStatus.isUsingLocalGeminiApiKey;
    if (typeof flag !== 'boolean') return;
    if (flag === lastReportedHostByok) return;
    lastReportedHostByok = flag;
    void native.callHost('panel.reportHostByokState', {
      active: flag,
      source: 'host_redux'
    }).catch(() => {
      // Fail-Open：忽略宿主 BYOK 推送异常
    });
  }

  function normalizeSummariesMap(rawSummaries) {
    const map = new Map();
    if (!rawSummaries || typeof rawSummaries !== 'object') return map;
    const entries = rawSummaries instanceof Map
      ? Array.from(rawSummaries.entries())
      : Object.entries(rawSummaries);
    for (const [cid, entry] of entries) {
      const id = String(cid || '').trim();
      if (!id) continue;
      const norm = normalizeSummaryEntry(id, entry);
      if (norm) map.set(id, norm);
    }
    return map;
  }

  function computeFamilyLiveStats(map, anchorId) {
    if (!anchorId || map.size === 0) {
      return { familyCount: 0, runningCount: 0, signature: '' };
    }
    const childrenByParent = new Map();
    for (const item of map.values()) {
      if (!item.parentConversationId) continue;
      let list = childrenByParent.get(item.parentConversationId);
      if (!list) {
        list = [];
        childrenByParent.set(item.parentConversationId, list);
      }
      list.push(item.conversationId);
    }

    const hasAnchorOrChild = map.has(anchorId) || childrenByParent.has(anchorId);
    if (!hasAnchorOrChild) {
      return { familyCount: 0, runningCount: 0, signature: '' };
    }

    // 向上回溯至顶层根会话（最多 8 层防环）
    let rootId = anchorId;
    const upSeen = new Set([rootId]);
    for (let depth = 0; depth < 8; depth++) {
      const cur = map.get(rootId);
      const parentId = cur ? cur.parentConversationId : '';
      if (!parentId || upSeen.has(parentId)) break;
      upSeen.add(parentId);
      rootId = parentId;
    }

    // 向下广度遍历收集全部家族成员（最多 6 层防环）
    const familyIds = [];
    const seen = new Set([rootId]);
    const queue = [{ id: rootId, depth: 0 }];
    while (queue.length > 0) {
      const node = queue.shift();
      familyIds.push(node.id);
      if (node.depth >= 6) continue;
      const kids = childrenByParent.get(node.id);
      if (!kids) continue;
      for (const kidId of kids) {
        if (!seen.has(kidId)) {
          seen.add(kidId);
          queue.push({ id: kidId, depth: node.depth + 1 });
        }
      }
    }

    let runningCount = 0;
    const sigParts = [];
    for (const id of familyIds) {
      const item = map.get(id);
      if (item && item.isRunning) runningCount += 1;
      sigParts.push(
        id + ':' + (item ? (item.isRunning ? '1' : '0') + ':' + item.stepCount + ':' + (item.killed ? '1' : '0') : 'missing')
      );
    }
    return {
      familyCount: familyIds.length,
      runningCount,
      signature: sigParts.join('|')
    };
  }

  function resolveLiveWorkspaceRoot(conversationId) {
    if (!conversationId) return '';
    const live = liveMap.get(conversationId);
    if (live && Array.isArray(live.workspaceUris)) {
      for (const uri of live.workspaceUris) {
        const local = uriToLocalPath(uri);
        if (local) return local;
      }
    }
    const nativeState = typeof native.getState === 'function' ? native.getState() : null;
    if (nativeState && nativeState.conversationId === conversationId && nativeState.workspaceRoot && !nativeState.isSshRemote) {
      return String(nativeState.workspaceRoot);
    }
    return '';
  }

  function applyReduxLiveSnapshot() {
    if (disposed || !subscribedStore) return;
    let rootState = null;
    let rawSummaries = null;
    let rawExternal = null;
    try {
      rootState = subscribedStore.getState();
      rawSummaries = rootState && rootState.trajectorySummaries && rootState.trajectorySummaries.summaries;
      rawExternal = rootState && rootState.trajectorySummaries && rootState.trajectorySummaries.externalSummaries;
    } catch {
      return;
    }
    syncHostByokFromRootState(rootState);
    liveMap = normalizeSummariesMap(rawSummaries);
    externalSummaryIds = extractExternalSummaryIdSet(rawExternal);

    const nextIsCloud = isCloudRemoteConversation(currentConversationId, rootState);
    if (nextIsCloud !== currentIsCloudRemote) {
      syncSessionTabs();
      return;
    }
    if (currentIsCloudRemote || !currentConversationId) {
      return;
    }

    const stats = computeFamilyLiveStats(liveMap, currentConversationId);
    badgeState.liveFamilyCount = stats.familyCount;
    badgeState.liveRunningCount = stats.runningCount;
    if (
      activeTab !== 'fleet' &&
      badgeState.rpcFleetRunningCount > 0 &&
      fleetHandle &&
      fleetMountedConvId === currentConversationId &&
      typeof fleetHandle.syncLiveBadge === 'function'
    ) {
      try {
        fleetHandle.syncLiveBadge(new Map(liveMap));
      } catch {
        // Fail-Open：忽略离页角标同步异常
      }
    }
    if (
      badgeState.rpcFleetRunningCount > 0 &&
      stats.runningCount === 0 &&
      stats.familyCount >= Math.max(1, badgeState.rpcFleetMemberCount)
    ) {
      badgeState.rpcFleetRunningCount = 0;
    }

    const ws = resolveLiveWorkspaceRoot(currentConversationId);
    if (ws) currentWorkspaceRoot = ws;

    renderTabbarState();

    if (stats.signature !== lastFamilySignature) {
      lastFamilySignature = stats.signature;
      if (currentConversationId) {
        sessionDataCache.delete(currentConversationId);
      }
      const selfLive = currentConversationId ? (liveMap.get(currentConversationId) || null) : null;
      if (activeTab === 'context' && contextHandle && typeof contextHandle.notifyLiveUpdate === 'function') {
        try {
          contextHandle.notifyLiveUpdate(selfLive);
        } catch {
          // Fail-Open：忽略视图实时更新异常
        }
      } else if (contextHandle && contextMountedConvId === currentConversationId) {
        contextPendingRefresh = true;
      }
      if (modalOpen && modalContextHandle && typeof modalContextHandle.notifyLiveUpdate === 'function') {
        try {
          modalContextHandle.notifyLiveUpdate(selfLive);
        } catch {
          // Fail-Open：忽略浮层视图实时更新异常
        }
      }
      if (activeTab === 'fleet' && fleetHandle && typeof fleetHandle.notifyLiveUpdate === 'function') {
        try {
          fleetHandle.notifyLiveUpdate(new Map(liveMap));
        } catch {
          // Fail-Open：忽略视图实时更新异常
        }
      } else if (fleetHandle && fleetMountedConvId === currentConversationId) {
        fleetPendingRefresh = true;
      }
      if (shouldShowOverviewCard() && ovCardEl && ovCardConvId === currentConversationId) {
        scheduleOverviewCardRefresh();
      }
    }
  }

  function scheduleReduxUpdate() {
    if (disposed || reduxThrottleTimer) return;
    reduxThrottleTimer = setTimeout(() => {
      reduxThrottleTimer = null;
      if (!disposed) {
        applyReduxLiveSnapshot();
      }
    }, REDUX_THROTTLE_MS);
    if (reduxThrottleTimer && typeof reduxThrottleTimer.unref === 'function') {
      reduxThrottleTimer.unref();
    }
  }

  function detachReduxSubscription() {
    if (reduxThrottleTimer) {
      clearTimeout(reduxThrottleTimer);
      reduxThrottleTimer = null;
    }
    if (typeof reduxUnsubscribe === 'function') {
      try {
        reduxUnsubscribe();
      } catch {
        // 忽略退订异常
      }
      reduxUnsubscribe = null;
    }
    subscribedStore = null;
  }

  function ensureReduxSubscription() {
    if (disposed) return;
    const store = findReduxStore();
    if (!store) return;
    if (subscribedStore === store) return;
    detachReduxSubscription();
    subscribedStore = store;
    applyReduxLiveSnapshot();
    if (typeof store.subscribe === 'function') {
      try {
        reduxUnsubscribe = store.subscribe(() => {
          scheduleReduxUpdate();
        });
      } catch {
        reduxUnsubscribe = null;
      }
    }
  }

  function ensureStyleInjected() {
    const doc = getDoc();
    if (!doc) return;
    if (styleEl && styleEl.isConnected) return;
    const existing = typeof doc.querySelector === 'function'
      ? doc.querySelector('style[' + STYLE_ATTR + '="' + STYLE_VALUE + '"]')
      : null;
    if (existing) {
      styleEl = existing;
      if (styleEl.textContent !== TABBAR_STYLE_CSS) {
        styleEl.textContent = TABBAR_STYLE_CSS;
      }
      return;
    }
    const targetParent = doc.head || doc.documentElement || doc.body;
    if (!targetParent) return;
    styleEl = doc.createElement('style');
    styleEl.setAttribute(STYLE_ATTR, STYLE_VALUE);
    styleEl.textContent = TABBAR_STYLE_CSS;
    targetParent.appendChild(styleEl);
  }

  function buildTabbarDom(isFallback) {
    const doc = getDoc();
    const bar = doc.createElement('div');
    bar.className = isFallback ? 'tg-ctx-tabbar tg-ctx-tabbar-fallback' : 'tg-ctx-tabbar';
    bar.setAttribute(ROOT_ATTR, isFallback ? FALLBACK_ROOT_VALUE : TABBAR_ROOT_VALUE);
    bar.setAttribute('role', 'tablist');
    bar.setAttribute('aria-label', '会话视图切换');

    function createTabButton(tabId, labelText, iconKind) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'tg-ctx-tab-btn';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('data-tg-tab', tabId);
      btn.setAttribute('aria-selected', 'false');

      const iconWrap = makeEl('span', 'tg-ctx-tab-icon');
      const iconSvg = makeSvgIcon(iconKind, 13);
      if (iconSvg) iconWrap.appendChild(iconSvg);
      btn.appendChild(iconWrap);

      const labelEl = makeEl('span', 'tg-ctx-tab-label', labelText);
      btn.appendChild(labelEl);

      btn.addEventListener('click', () => {
        setActiveTab(tabId);
      });
      return { btn, labelEl };
    }

    const chatCtrl = createTabButton('chat', '对话', 'chat');
    const ctxCtrl = createTabButton('context', '上下文', 'context');
    const ctxSpace = doc.createTextNode('');
    const ctxBadgeEl = makeEl('span', 'tg-ctx-badge', '');
    setElementVisible(ctxBadgeEl, false);
    const ctxWarnDot = makeEl('span', 'tg-ctx-dot-warn');
    ctxWarnDot.setAttribute('title', '检测到异常缓存重建');
    setElementVisible(ctxWarnDot, false);
    ctxCtrl.btn.appendChild(ctxSpace);
    ctxCtrl.btn.appendChild(ctxBadgeEl);
    ctxCtrl.btn.appendChild(ctxWarnDot);

    const fleetCtrl = createTabButton('fleet', '编队', 'fleet');
    const fleetSpace = doc.createTextNode('');
    const fleetBadgeEl = makeEl('span', 'tg-ctx-badge', '');
    setElementVisible(fleetBadgeEl, false);
    const fleetLiveDot = makeEl('span', 'tg-ctx-dot-live');
    fleetLiveDot.setAttribute('title', '存在运行中成员');
    setElementVisible(fleetLiveDot, false);
    fleetCtrl.btn.appendChild(fleetSpace);
    fleetCtrl.btn.appendChild(fleetBadgeEl);
    fleetCtrl.btn.appendChild(fleetLiveDot);

    bar.appendChild(chatCtrl.btn);
    bar.appendChild(ctxCtrl.btn);
    bar.appendChild(fleetCtrl.btn);

    return {
      bar,
      buttons: {
        chat: chatCtrl.btn,
        context: ctxCtrl.btn,
        fleet: fleetCtrl.btn
      },
      ctxSpace,
      ctxBadgeEl,
      ctxWarnDot,
      fleetSpace,
      fleetBadgeEl,
      fleetLiveDot
    };
  }

  function effectiveFleetMemberCount() {
    if (badgeState.liveFamilyCount > 0) {
      return Math.max(badgeState.liveFamilyCount, badgeState.rpcFleetMemberCount);
    }
    return badgeState.rpcFleetMemberCount;
  }

  function effectiveFleetRunningCount() {
    if (liveMap.size > 0) {
      return Math.max(badgeState.liveRunningCount, badgeState.rpcFleetRunningCount);
    }
    return badgeState.rpcFleetRunningCount;
  }

  function shouldShowFleetTab() {
    if (settingsState.fleetTabVisibility === 'hidden') return false;
    if (settingsState.fleetTabVisibility === 'when-children') {
      return effectiveFleetMemberCount() > 1;
    }
    return true;
  }

  function renderTabbarState() {
    const contextVisible = shouldShowContextTab();
    const fleetVisible = shouldShowFleetTab();
    if (!contextVisible && activeTab === 'context') {
      activeTab = 'chat';
      detachPlacementResizeObserver();
      if (overlayEl) overlayEl.style.display = 'none';
    }
    if (settingsState.fleetTabVisibility === 'hidden' && activeTab === 'fleet') {
      activeTab = 'chat';
      detachPlacementResizeObserver();
      if (overlayEl) overlayEl.style.display = 'none';
    }

    let ctxBadgeText = '';
    if (typeof badgeState.ctxFillPct === 'number' && Number.isFinite(badgeState.ctxFillPct)) {
      ctxBadgeText = Math.round(badgeState.ctxFillPct) + '%';
    } else if (typeof badgeState.cacheHitRatePct === 'number' && Number.isFinite(badgeState.cacheHitRatePct)) {
      ctxBadgeText = Math.round(badgeState.cacheHitRatePct) + '%';
    }

    const fleetCount = effectiveFleetMemberCount();
    const fleetRunning = effectiveFleetRunningCount();

    for (const ctrl of [tabBarControls.primary, tabBarControls.fallback]) {
      if (!ctrl) continue;
      for (const id of ['chat', 'context', 'fleet']) {
        const btn = ctrl.buttons[id];
        if (!btn) continue;
        const isActive = activeTab === id;
        btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
        btn.className = isActive ? 'tg-ctx-tab-btn tg-ctx-tab-btn-active' : 'tg-ctx-tab-btn';
      }

      setElementVisible(ctrl.buttons.context, contextVisible, 'inline-flex');
      setElementVisible(ctrl.buttons.fleet, fleetVisible, 'inline-flex');
      setElementVisible(
        ctrl.bar,
        contextVisible || fleetVisible,
        ctrl === tabBarControls.fallback ? 'flex' : 'inline-flex'
      );

      ctrl.ctxSpace.textContent = ctxBadgeText ? ' ' : '';
      ctrl.ctxBadgeEl.textContent = ctxBadgeText;
      setElementVisible(ctrl.ctxBadgeEl, Boolean(ctxBadgeText), 'inline-flex');
      setElementVisible(ctrl.ctxWarnDot, Boolean(badgeState.hasUnexpectedDrop), 'inline-block');

      ctrl.fleetSpace.textContent = fleetCount > 0 ? ' ' : '';
      ctrl.fleetBadgeEl.textContent = fleetCount > 0 ? String(fleetCount) : '';
      setElementVisible(ctrl.fleetBadgeEl, fleetCount > 0, 'inline-flex');
      setElementVisible(ctrl.fleetLiveDot, fleetRunning > 0, 'inline-block');
    }
  }

  function isNodeConnected(el) {
    if (!el || typeof el !== 'object') return false;
    if (typeof el.isConnected === 'boolean') return el.isConnected;
    const doc = getDoc();
    let cur = el;
    let hops = 0;
    while (cur && hops < 64) {
      if (doc && (cur === doc.body || cur === doc.documentElement)) return true;
      cur = cur.parentNode || cur.host || null;
      hops += 1;
    }
    return false;
  }

  function isNodeInsideComposed(container, node) {
    if (!container || !node || typeof node !== 'object') return false;
    if (container === node) return true;
    if (isDescendantOrSelf(container, node)) return true;
    let cur = node;
    let hops = 0;
    while (cur && hops < 64) {
      if (cur === container) return true;
      cur = cur.parentNode || cur.host || null;
      hops += 1;
    }
    return false;
  }

  function isNodeDisabled(el) {
    if (!el || typeof el !== 'object') return false;
    if (el.disabled === true) return true;
    if (typeof el.hasAttribute === 'function' && el.hasAttribute('disabled')) return true;
    return false;
  }

  function isNodeHiddenOrInert(el) {
    if (!el || typeof el !== 'object') return false;
    if (el.hidden === true || el.inert === true) return true;
    if (typeof el.hasAttribute === 'function') {
      if (el.hasAttribute('hidden') || el.hasAttribute('inert')) return true;
    }
    if (el.style && (el.style.display === 'none' || el.style.visibility === 'hidden')) {
      return true;
    }
    if (el.nodeType === 1 && typeof getComputedStyle === 'function') {
      try {
        const cs = getComputedStyle(el);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return true;
      } catch {
        // 忽略模拟节点或脱离树节点的样式读取异常
      }
    }
    return false;
  }

  function isFocusableAndConnected(el) {
    if (!el || typeof el !== 'object') return false;
    if (typeof el.focus !== 'function') return false;
    if (!isNodeConnected(el)) return false;
    if (isNodeDisabled(el)) return false;
    const doc = getDoc();
    let cur = el;
    let hops = 0;
    while (cur && hops < 64) {
      if (doc && (cur === doc || cur === doc.documentElement)) break;
      if (isNodeHiddenOrInert(cur)) return false;
      const tag = typeof cur.tagName === 'string' ? cur.tagName.toUpperCase() : '';
      if (cur !== el && tag === 'FIELDSET' && isNodeDisabled(cur)) {
        return false;
      }
      cur = cur.parentNode || cur.host || null;
      hops += 1;
    }
    return true;
  }

  function captureDeepActiveElement(docArg) {
    const doc = docArg || getDoc();
    if (!doc) return null;
    let active = doc.activeElement || null;
    if (!active) return null;
    const seen = typeof Set === 'function' ? new Set() : null;
    let depth = 0;
    while (active && active.shadowRoot && active.shadowRoot.activeElement && depth < 16) {
      if (seen) {
        if (seen.has(active)) break;
        seen.add(active);
      }
      const next = active.shadowRoot.activeElement;
      if (!next || next === active) break;
      active = next;
      depth += 1;
    }
    if (!active || active === doc.body || active === doc.documentElement) {
      return null;
    }
    const tag = typeof active.tagName === 'string' ? active.tagName.toUpperCase() : '';
    if (tag === 'BODY' || tag === 'HTML') {
      return null;
    }
    return active;
  }

  function isNativeDialogOpen(dlg) {
    if (!dlg || typeof dlg !== 'object') return false;
    const tag = typeof dlg.tagName === 'string' ? dlg.tagName.toUpperCase() : '';
    if (tag && tag !== 'DIALOG') return false;
    return Boolean(
      dlg.open === true ||
      (typeof dlg.hasAttribute === 'function' && dlg.hasAttribute('open'))
    );
  }

  function findOpenNativeDialogInRoot(root, depth) {
    if (!root || (depth || 0) > 3) return false;
    const nextDepth = (depth || 0) + 1;
    if (typeof root.querySelectorAll === 'function') {
      try {
        const list = root.querySelectorAll('dialog');
        for (const dlg of list) {
          if (isNativeDialogOpen(dlg)) return true;
        }
        const nestedHosts = root.querySelectorAll(
          '[' + ROOT_ATTR + '], ' +
          '[' + ROOT_ATTR + '="release-notes-modal"], ' +
          '[' + ROOT_ATTR + '="panel-overlay"], ' +
          '[' + ROOT_ATTR + '="panel-page"]'
        );
        for (const host of nestedHosts) {
          if (host && host.shadowRoot && findOpenNativeDialogInRoot(host.shadowRoot, nextDepth)) {
            return true;
          }
        }
      } catch {
        // 忽略宿主 querySelectorAll 异常
      }
    }
    if ((depth || 0) === 0 && root.body && root.body.children && root.body.children.length > 0) {
      try {
        for (const child of root.body.children) {
          if (child && child.shadowRoot && findOpenNativeDialogInRoot(child.shadowRoot, nextDepth)) {
            return true;
          }
        }
      } catch {
        // 忽略子树 ShadowRoot 检查异常
      }
    }
    if (typeof root.querySelector === 'function') {
      try {
        const openDlg = root.querySelector('dialog[open]');
        if (isNativeDialogOpen(openDlg)) return true;
        const anyDlg = root.querySelector('dialog');
        if (isNativeDialogOpen(anyDlg)) return true;
      } catch {
        // 忽略宿主 querySelector 异常
      }
    }
    return false;
  }

  function hasOpenTopReleaseNotesModal(docArg) {
    const doc = docArg || getDoc();
    if (!doc || typeof doc.querySelector !== 'function') return false;
    try {
      const host = doc.querySelector('[' + ROOT_ATTR + '="release-notes-modal"]');
      if (!host) return false;
      if (host.shadowRoot && findOpenNativeDialogInRoot(host.shadowRoot, 1)) {
        return true;
      }
      return findOpenNativeDialogInRoot(host, 1);
    } catch {
      return false;
    }
  }

  function hasOpenTopNativeDialog(docArg) {
    const doc = docArg || getDoc();
    if (!doc) return false;

    if (hasOpenTopReleaseNotesModal(doc)) return true;
    if (findOpenNativeDialogInRoot(doc, 0)) return true;

    if (typeof doc.querySelector === 'function') {
      for (const rv of ['release-notes-modal', 'panel-overlay', 'panel-page']) {
        try {
          const host = doc.querySelector('[' + ROOT_ATTR + '="' + rv + '"]');
          if (host && host.shadowRoot && findOpenNativeDialogInRoot(host.shadowRoot, 1)) {
            return true;
          }
          if (host && findOpenNativeDialogInRoot(host, 1)) {
            return true;
          }
        } catch {
          // 忽略单节点查询异常
        }
      }
    }

    // 穿透当前焦点链，兼容未标注 data-tiangong-root 的任意 Shadow DOM 原生 <dialog open>
    let cur = doc.activeElement || null;
    const seen = typeof Set === 'function' ? new Set() : null;
    let depth = 0;
    while (cur && depth < 16) {
      if (seen) {
        if (seen.has(cur)) break;
        seen.add(cur);
      }
      if (isNativeDialogOpen(cur)) return true;
      if (typeof cur.closest === 'function') {
        try {
          const ancDlg = cur.closest('dialog');
          if (isNativeDialogOpen(ancDlg)) return true;
        } catch {
          // 忽略 closest 异常
        }
      }
      let anc = cur.parentNode || null;
      let hops = 0;
      while (anc && hops < 32) {
        if (isNativeDialogOpen(anc)) return true;
        anc = anc.parentNode || null;
        hops += 1;
      }
      if (cur.shadowRoot) {
        if (findOpenNativeDialogInRoot(cur.shadowRoot, 1)) return true;
        if (cur.shadowRoot.activeElement && cur.shadowRoot.activeElement !== cur) {
          cur = cur.shadowRoot.activeElement;
          depth += 1;
          continue;
        }
      }
      break;
    }

    return false;
  }

  function hasOpenDevServersModal(docArg) {
    const doc = docArg || getDoc();
    if (!doc || typeof doc.querySelector !== 'function') return false;
    try {
      const m = doc.querySelector('[' + ROOT_ATTR + '="dev-servers-modal"]');
      return Boolean(m && isNodeConnected(m) && !isNodeHiddenOrInert(m));
    } catch {
      return false;
    }
  }

  function hasOpenPanelOverlay(docArg) {
    const doc = docArg || getDoc();
    if (!doc || typeof doc.querySelector !== 'function') return false;
    try {
      const p = doc.querySelector('[' + ROOT_ATTR + '="panel-overlay"]');
      return Boolean(p && isNodeConnected(p) && !isNodeHiddenOrInert(p));
    } catch {
      return false;
    }
  }

  function safeFocusElement(el) {
    if (!isFocusableAndConnected(el)) return false;
    try {
      el.focus({ preventScroll: true });
      return true;
    } catch {
      try {
        el.focus();
        return true;
      } catch {
        return false;
      }
    }
  }

  function restoreFocusSafely(targetEl) {
    if (disposed || !targetEl) return false;
    const doc = getDoc();
    if (hasOpenTopNativeDialog(doc) || hasOpenDevServersModal(doc)) {
      return false;
    }
    return safeFocusElement(targetEl);
  }

  function isElementLikelyVisible(el) {
    if (!el || typeof el !== 'object') return false;
    if (el.hidden === true) return false;
    if (typeof getComputedStyle === 'function') {
      try {
        const cs = getComputedStyle(el);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden')) return false;
      } catch {
        // 忽略样式读取异常
      }
    }
    if (typeof el.getBoundingClientRect === 'function') {
      try {
        const rect = el.getBoundingClientRect();
        if (rect && typeof rect.width === 'number' && typeof rect.height === 'number') {
          if (rect.width <= 0 && rect.height <= 0) return false;
        }
      } catch {
        // 忽略布局测量异常
      }
    }
    return true;
  }

  function computeRefToLcaDepth(refNode, cand) {
    if (!refNode || !cand) return Infinity;
    if (refNode === cand) return 0;
    const refDepths = new Map();
    let cur = refNode;
    let d = 0;
    while (cur && d < 128) {
      refDepths.set(cur, d);
      cur = cur.parentNode || null;
      d += 1;
    }
    cur = cand;
    let hops = 0;
    while (cur && hops < 128) {
      if (refDepths.has(cur)) return refDepths.get(cur);
      cur = cur.parentNode || null;
      hops += 1;
    }
    return Infinity;
  }

  function queryAllCandidates(doc, selector) {
    if (!doc) return [];
    if (typeof doc.querySelectorAll === 'function') {
      try {
        return Array.from(doc.querySelectorAll(selector));
      } catch {
        // 回退 querySelector
      }
    }
    if (typeof doc.querySelector === 'function') {
      const one = doc.querySelector(selector);
      return one ? [one] : [];
    }
    return [];
  }

  function hasSplitPanes(doc) {
    if (!doc) return false;
    if (queryAllCandidates(doc, '[data-testid="overview-panel-host"]').length > 1) return true;
    if (queryAllCandidates(doc, '[data-testid="overview-panel"]').length > 1) return true;
    for (const sel of TITLEBAR_ANCHORS) {
      if (queryAllCandidates(doc, sel).length > 1) return true;
    }
    return false;
  }

  function getActiveInteractionRef(doc) {
    if (isNodeConnected(lastActiveInteractionEl)) {
      return lastActiveInteractionEl;
    }
    if (doc && doc.activeElement && isNodeConnected(doc.activeElement)) {
      if (doc.activeElement !== doc.body && doc.activeElement !== doc.documentElement) {
        return doc.activeElement;
      }
    }
    return null;
  }

  const CONV_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

  function pickValidConvId(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    return CONV_ID_RE.test(trimmed) ? trimmed : '';
  }

  function extractConversationIdFromNodeFiber(el) {
    if (!el || typeof el !== 'object') return '';
    let fiber = null;
    try {
      const keys = Object.keys(el);
      for (let i = 0; i < keys.length; i++) {
        if (keys[i].startsWith('__reactFiber$')) {
          fiber = el[keys[i]];
          break;
        }
      }
    } catch {
      return '';
    }
    let hops = 0;
    while (fiber && hops < 48) {
      const props = fiber.memoizedProps;
      if (props && typeof props === 'object') {
        const direct = pickValidConvId(props.conversationId || props.trajectoryId || props.cascadeId);
        if (direct) return direct;
        const val = props.value;
        if (val && typeof val === 'object') {
          const fromCtx = pickValidConvId(val.conversationId || val.trajectoryId || val.cascadeId);
          if (fromCtx) return fromCtx;
        }
      }
      fiber = fiber.return;
      hops += 1;
    }
    return '';
  }

  function resolveCandidateConvId(cand) {
    if (!cand || typeof cand !== 'object') return '';
    const direct = extractConversationIdFromNodeFiber(cand);
    if (direct) return direct;
    if (typeof cand.querySelector === 'function') {
      const ov = cand.querySelector('[data-testid="overview-panel"]');
      const ovId = extractConversationIdFromNodeFiber(ov);
      if (ovId) return ovId;
      const inp = cand.querySelector('[aria-label="Message input"]');
      const inpId = extractConversationIdFromNodeFiber(inp);
      if (inpId) return inpId;
    }
    if (typeof cand.closest === 'function') {
      const host = cand.closest('[data-testid="overview-panel-host"]');
      if (host && host !== cand) {
        const hostId = extractConversationIdFromNodeFiber(host);
        if (hostId) return hostId;
      }
    }
    return '';
  }

  function pickBestSplitCandidate(candidates, refNode, preferredNode) {
    if (!Array.isArray(candidates) || candidates.length === 0) return null;
    if (candidates.length === 1) return candidates[0];
    const visible = candidates.filter(isElementLikelyVisible);
    const pool = visible.length > 0 ? visible : candidates;
    if (pool.length === 1) return pool[0];

    let narrowedPool = pool;
    if (refNode) {
      let bestDepth = Infinity;
      let closest = [];
      for (const cand of pool) {
        const depth = computeRefToLcaDepth(refNode, cand);
        if (depth < bestDepth) {
          bestDepth = depth;
          closest = [cand];
        } else if (depth === bestDepth && Number.isFinite(depth)) {
          closest.push(cand);
        }
      }
      if (closest.length === 1) return closest[0];
      if (closest.length > 1) {
        narrowedPool = closest;
      }
    }
    if (preferredNode && narrowedPool.includes(preferredNode)) {
      return preferredNode;
    }
    let focusedConvId = '';
    if (subscribedStore && typeof subscribedStore.getState === 'function') {
      try {
        focusedConvId = extractFocusedPaneCascadeId(subscribedStore.getState());
      } catch {
        focusedConvId = '';
      }
    }
    const pathname = typeof location !== 'undefined' ? String(location.pathname || '') : '';
    const urlConvId = extractConversationId(pathname);
    const preferredConvId = focusedConvId || urlConvId;
    if (preferredConvId) {
      for (const cand of narrowedPool) {
        if (resolveCandidateConvId(cand) === preferredConvId) {
          return cand;
        }
      }
    }
    return narrowedPool[0];
  }

  function unmountTabbar() {
    if (tabbarEl && typeof tabbarEl.remove === 'function') {
      tabbarEl.remove();
    }
    if (fallbackBarEl && typeof fallbackBarEl.remove === 'function') {
      fallbackBarEl.remove();
    }
    activeAnchorEl = null;
    activeOverviewHostEl = null;
    activeOverviewPanelEl = null;
    tabbarMode = 'none';
  }

  function ensureTabbarMounted() {
    const doc = getDoc();
    if (!doc || typeof doc.querySelector !== 'function') return;

    const refNode = getActiveInteractionRef(doc);
    let anchor = null;
    for (const sel of TITLEBAR_ANCHORS) {
      const candidates = queryAllCandidates(doc, sel).filter(
        (cand) => cand && cand.parentElement && !isDescendantOrSelf(overlayEl, cand)
      );
      if (candidates.length > 0) {
        anchor = pickBestSplitCandidate(candidates, refNode, activeAnchorEl);
        if (anchor) break;
      }
    }

    if (anchor && anchor.parentElement) {
      activeAnchorEl = anchor;
      if (fallbackBarEl && typeof fallbackBarEl.remove === 'function') {
        fallbackBarEl.remove();
      }
      if (!tabBarControls.primary) {
        tabBarControls.primary = buildTabbarDom(false);
        tabbarEl = tabBarControls.primary.bar;
      }
      if (tabbarEl.parentNode !== anchor.parentElement) {
        anchor.parentElement.insertBefore(tabbarEl, anchor);
      }
      tabbarMode = 'titlebar';
      renderTabbarState();
      return;
    }

    activeAnchorEl = null;
    if (tabbarEl && typeof tabbarEl.remove === 'function') {
      tabbarEl.remove();
    }

    const overviewCandidates = queryAllCandidates(doc, '[data-testid="overview-panel"]');
    const overviewPanel = pickBestSplitCandidate(
      overviewCandidates,
      refNode,
      fallbackBarEl && fallbackBarEl.parentNode
    );
    if (overviewPanel) {
      activeOverviewPanelEl = overviewPanel;
      if (!tabBarControls.fallback) {
        tabBarControls.fallback = buildTabbarDom(true);
        fallbackBarEl = tabBarControls.fallback.bar;
      }
      if (fallbackBarEl.parentNode !== overviewPanel) {
        overviewPanel.insertBefore(fallbackBarEl, overviewPanel.firstChild || null);
      }
      tabbarMode = 'overview-fallback';
      renderTabbarState();
      return;
    }

    if (fallbackBarEl && typeof fallbackBarEl.remove === 'function') {
      fallbackBarEl.remove();
    }
    tabbarMode = 'none';
  }

  function findSidebarOuterContainer(doc) {
    if (typeof window === 'undefined' || !doc || typeof doc.querySelector !== 'function') return null;
    const winH = Number(window.innerHeight || 800);
    const isValidRect = (rect) => Boolean(
      rect &&
      rect.left <= 8 &&
      rect.width >= 160 &&
      rect.width <= SIDEBAR_MAX_WIDTH_PX &&
      rect.height >= winH * 0.5
    );
    for (const sel of SIDEBAR_OUTER_SELECTORS) {
      try {
        const el = doc.querySelector(sel);
        if (el && typeof el.getBoundingClientRect === 'function' && isValidRect(el.getBoundingClientRect())) {
          return el;
        }
      } catch {
        // 忽略选择器异常
      }
    }
    const navEl =
      doc.querySelector('[data-testid="sidebar-navigation-items"]') ||
      doc.querySelector('a[href="/customizations"]') ||
      doc.querySelector('[data-testid="plugins-button"]');
    let cur = navEl;
    while (cur && cur !== doc.body && cur !== doc.documentElement) {
      try {
        if (typeof cur.getBoundingClientRect === 'function' && isValidRect(cur.getBoundingClientRect())) {
          return cur;
        }
      } catch {
        // 忽略布局测量异常
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function computeSidebarRightPx() {
    const doc = getDoc();
    if (typeof window === 'undefined' || !doc) return 260;
    try {
      const outer = findSidebarOuterContainer(doc);
      if (outer && typeof outer.getBoundingClientRect === 'function') {
        const rect = outer.getBoundingClientRect();
        if (rect && rect.right > 0) return Math.round(rect.right);
      }
    } catch {
      // 忽略布局测量异常
    }
    return 260;
  }

  function findForkBannerBottomInScope(scopeEl, baseTopPx) {
    if (!scopeEl || typeof scopeEl.querySelectorAll !== 'function') return 0;
    let bestBottom = 0;
    const considerEl = (el, requireTextMatch) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return;
      if (overlayEl && isDescendantOrSelf(overlayEl, el)) return;
      if (modalHostEl && isDescendantOrSelf(modalHostEl, el)) return;
      if (safeClosest(el, '[data-testid="agent-response"],[data-testid="user-input-step"],[data-tiangong-root]')) return;
      if (!isElementLikelyVisible(el)) return;
      try {
        const rect = el.getBoundingClientRect();
        if (!rect || rect.height < 18 || rect.height > 76 || rect.width < 120) return;
        if (rect.top < baseTopPx - 8 || rect.top > baseTopPx + 72) return;
        if (requireTextMatch) {
          const txt = String(el.textContent || '').trim();
          if (!txt || txt.length > 200 || !/^(?:Forked from|分叉自)\b/i.test(txt)) return;
        }
        if (rect.bottom > bestBottom) {
          bestBottom = Math.round(rect.bottom);
        }
      } catch {
        // 忽略测量异常
      }
    };

    try {
      const explicit = scopeEl.querySelectorAll('[data-testid="forked-from-banner"],[data-testid="fork-banner"],[data-testid*="forked-from"]');
      for (const el of explicit) considerEl(el, false);
      if (bestBottom > 0) return bestBottom;

      const children = scopeEl.children ? Array.from(scopeEl.children) : [];
      for (let i = 0; i < children.length && i < 6; i += 1) {
        const child = children[i];
        considerEl(child, true);
        if (child && child.children && child.children.length <= 4) {
          for (const sub of Array.from(child.children)) {
            considerEl(sub, true);
          }
        }
      }
    } catch {
      // 忽略查询异常
    }
    return bestBottom;
  }

  function computeTitlebarBottomPx() {
    const doc = getDoc();
    if (!doc || typeof doc.querySelector !== 'function') return 44;
    if (activeAnchorEl && isNodeConnected(activeAnchorEl) && typeof activeAnchorEl.getBoundingClientRect === 'function') {
      try {
        const rect = activeAnchorEl.getBoundingClientRect();
        if (rect.bottom >= 24 && rect.bottom <= 96) {
          return Math.round(rect.bottom + 4);
        }
      } catch {
        // 忽略测量异常
      }
    }
    for (const sel of TITLEBAR_ANCHORS) {
      const anchor = doc.querySelector(sel);
      if (anchor && typeof anchor.getBoundingClientRect === 'function') {
        try {
          const rect = anchor.getBoundingClientRect();
          if (rect.bottom >= 24 && rect.bottom <= 96) {
            return Math.round(rect.bottom + 4);
          }
        } catch {
          // 忽略测量异常
        }
      }
    }
    return 44;
  }

  function computeOverviewReserveRightPx(overviewEl, containerRect) {
    if (!overviewEl || typeof overviewEl.getBoundingClientRect !== 'function' || typeof window === 'undefined') {
      return 0;
    }
    try {
      const ovRect = overviewEl.getBoundingClientRect();
      if (!ovRect || ovRect.width <= 40 || ovRect.height <= 40) return 0;
      if (containerRect && containerRect.width > 0) {
        if (ovRect.left < containerRect.right && ovRect.left > containerRect.left + 120) {
          return Math.max(0, Math.round(containerRect.right - ovRect.left));
        }
        return 0;
      }
      const winW = Number(window.innerWidth || 0);
      if (winW > 0 && ovRect.right >= winW - 24 && ovRect.left > 260) {
        return Math.max(0, Math.round(winW - ovRect.left));
      }
    } catch {
      // 忽略测量异常
    }
    return 0;
  }

  function detachPlacementResizeObserver() {
    if (placementResizeObserver && typeof placementResizeObserver.disconnect === 'function') {
      try {
        placementResizeObserver.disconnect();
      } catch {
        // 忽略断开异常
      }
    }
    placementResizeObserver = null;
    observedPlacementNodes.clear();
  }

  function syncPlacementResizeObserver(targetParent) {
    if (typeof ResizeObserver !== 'function' || disposed || activeTab === 'chat') {
      detachPlacementResizeObserver();
      return;
    }
    const doc = getDoc();
    const fallbackOverview = (!hasSplitPanes(doc) && doc && doc.querySelector)
      ? doc.querySelector('[data-testid="overview-panel"]')
      : null;
    const candidates = Array.from(new Set([
      targetParent,
      activeOverviewPanelEl && isNodeConnected(activeOverviewPanelEl)
        ? activeOverviewPanelEl
        : fallbackOverview,
      findSidebarOuterContainer(doc),
      doc && doc.querySelector ? doc.querySelector('[data-testid="sidebar-navigation-items"]') : null
    ].filter(Boolean)));
    const same = candidates.length === observedPlacementNodes.size &&
      candidates.every((n) => observedPlacementNodes.has(n));
    if (same && placementResizeObserver) return;
    detachPlacementResizeObserver();
    if (candidates.length === 0) return;
    placementResizeObserver = new ResizeObserver(() => {
      if (!disposed && activeTab !== 'chat' && overlayEl) updateOverlayPlacement();
    });
    for (const node of candidates) {
      try {
        placementResizeObserver.observe(node);
        observedPlacementNodes.add(node);
      } catch {
        // Fail-Open：忽略观察器异常
      }
    }
  }

  function isOverviewBelongingToOtherHost(ov, focusedHost, hostCandidates) {
    if (!ov || !focusedHost || !Array.isArray(hostCandidates) || hostCandidates.length <= 1) {
      return false;
    }
    if (isDescendantOrSelf(focusedHost, ov)) return false;
    const focusedDepth = computeRefToLcaDepth(ov, focusedHost);
    for (const h of hostCandidates) {
      if (!h || h === focusedHost) continue;
      if (isDescendantOrSelf(h, ov)) return true;
      if (computeRefToLcaDepth(ov, h) < focusedDepth) return true;
    }
    return false;
  }

  function resolveOverlayTarget() {
    const doc = getDoc();
    if (!doc || typeof doc.querySelector !== 'function') {
      return { parent: null, mode: 'none', fixedBounds: null, rightReservePx: 0 };
    }
    const paneRef = (activeAnchorEl && isNodeConnected(activeAnchorEl))
      ? activeAnchorEl
      : ((tabbarEl && isNodeConnected(tabbarEl)) ? tabbarEl : getActiveInteractionRef(doc));
    const hostCandidates = queryAllCandidates(doc, '[data-testid="overview-panel-host"]');
    const overviewCandidates = queryAllCandidates(doc, '[data-testid="overview-panel"]');
    const hostEl = pickBestSplitCandidate(
      hostCandidates,
      paneRef,
      activeOverviewHostEl
    );
    activeOverviewHostEl = hostEl || null;
    const hostOverview = hostEl && typeof hostEl.querySelector === 'function'
      ? hostEl.querySelector('[data-testid="overview-panel"]')
      : null;
    const eligibleOverviews = hostEl
      ? overviewCandidates.filter((ov) => !isOverviewBelongingToOtherHost(ov, hostEl, hostCandidates))
      : overviewCandidates;
    const overviewEl = hostOverview || pickBestSplitCandidate(
      eligibleOverviews,
      paneRef,
      activeOverviewPanelEl
    );
    activeOverviewPanelEl = overviewEl || null;

    if (hostEl) {
      let target = hostEl;
      let rightReservePx = 0;

      if (!overviewEl || isDescendantOrSelf(hostEl, overviewEl)) {
        const directChildren = hostEl.children && typeof hostEl.children.length === 'number'
          ? Array.from(hostEl.children)
          : [];
        const nonOverview = directChildren.filter((c) => (
          c &&
          c.nodeType === 1 &&
          (!overviewEl || (c !== overviewEl && !isDescendantOrSelf(c, overviewEl))) &&
          !c.hasAttribute?.(ROOT_ATTR)
        ));
        if (nonOverview.length === 1) {
          target = nonOverview[0];
        } else if (overviewEl && typeof hostEl.getBoundingClientRect === 'function') {
          rightReservePx = computeOverviewReserveRightPx(overviewEl, hostEl.getBoundingClientRect());
        }
      } else if (overviewEl && typeof hostEl.getBoundingClientRect === 'function') {
        const hostRect = hostEl.getBoundingClientRect();
        if (hostRect && hostRect.width > 0) {
          rightReservePx = computeOverviewReserveRightPx(overviewEl, hostRect);
        }
      }

      let topOffsetPx = 0;
      if (typeof target.getBoundingClientRect === 'function') {
        try {
          const tRect = target.getBoundingClientRect();
          if (tRect && tRect.height > 80) {
            const bannerBottom = findForkBannerBottomInScope(target, tRect.top);
            if (bannerBottom > tRect.top) {
              topOffsetPx = Math.min(80, Math.max(0, Math.round(bannerBottom - tRect.top)));
            }
          }
        } catch {
          topOffsetPx = 0;
        }
      }

      // 若目标容器是真实浏览器中的 static 定位元素，改为 fixed 贴合其客户区，绝不篡改 React 节点 style
      let fixedBounds = null;
      if (typeof getComputedStyle === 'function' && typeof target.getBoundingClientRect === 'function') {
        try {
          const pos = getComputedStyle(target).position;
          const rect = target.getBoundingClientRect();
          if (pos === 'static' && rect && rect.width > 50 && rect.height > 50) {
            fixedBounds = {
              top: Math.max(0, Math.round(rect.top + topOffsetPx)),
              left: Math.max(0, Math.round(rect.left)),
              right: Math.max(0, Math.round((window.innerWidth || rect.right) - rect.right + rightReservePx)),
              bottom: Math.max(0, Math.round((window.innerHeight || rect.bottom) - rect.bottom))
            };
          }
        } catch {
          fixedBounds = null;
        }
      }

      return { parent: target, mode: 'host', fixedBounds, rightReservePx, topOffsetPx };
    }

    const fallbackParent = doc.body || doc.documentElement;
    if (!fallbackParent) {
      return { parent: null, mode: 'none', fixedBounds: null, rightReservePx: 0, topOffsetPx: 0 };
    }
    const leftPx = computeSidebarRightPx();
    const baseTopPx = computeTitlebarBottomPx();
    const bannerBottomPx = findForkBannerBottomInScope(doc.body || doc.documentElement, baseTopPx);
    const topPx = bannerBottomPx > baseTopPx ? Math.min(baseTopPx + 80, bannerBottomPx) : baseTopPx;
    const rightPx = computeOverviewReserveRightPx(overviewEl, null);
    return {
      parent: fallbackParent,
      mode: 'fixed-fallback',
      fixedBounds: { top: topPx, left: leftPx, right: rightPx, bottom: 0 },
      rightReservePx: 0,
      topOffsetPx: 0
    };
  }

  function onOverlayDragStart() {
    internalDragActive = true;
  }

  function onOverlayDragEnd() {
    internalDragActive = false;
  }

  function ensureOverlayShell() {
    const doc = getDoc();
    if (!doc) return;
    if (!overlayEl) {
      overlayEl = doc.createElement('div');
      overlayEl.setAttribute(ROOT_ATTR, OVERLAY_ROOT_VALUE);
      overlayEl.setAttribute('data-testid', 'tiangong-session-tabs-overlay');
      overlayEl.className = 'tg-ctx-overlay-host';
      overlayEl.style.display = 'none';
      if (typeof overlayEl.addEventListener === 'function') {
        overlayEl.addEventListener('dragstart', onOverlayDragStart);
        overlayEl.addEventListener('dragend', onOverlayDragEnd);
        overlayEl.addEventListener('drop', onOverlayDragEnd);
      }

      shadowRoot = typeof overlayEl.attachShadow === 'function'
        ? overlayEl.attachShadow({ mode: 'open' })
        : overlayEl;

      const shadowStyle = doc.createElement('style');
      shadowStyle.textContent = SESSION_VIEWS_CSS || FALLBACK_SHADOW_CSS;
      shadowRoot.appendChild(shadowStyle);

      const shell = makeEl('div', 'tg-views-shell');
      const main = makeEl('div', 'tg-views-main');
      contextPaneEl = makeEl('div', 'tg-views-pane');
      contextPaneEl.setAttribute('data-tg-pane', 'context');
      fleetPaneEl = makeEl('div', 'tg-views-pane');
      fleetPaneEl.setAttribute('data-tg-pane', 'fleet');
      setElementVisible(contextPaneEl, false);
      setElementVisible(fleetPaneEl, false);
      main.appendChild(contextPaneEl);
      main.appendChild(fleetPaneEl);

      drawerBackdropEl = makeEl('div', 'tg-drawer-backdrop');
      setElementVisible(drawerBackdropEl, false);
      drawerBackdropEl.addEventListener('click', () => {
        closeOverlayDrawer();
      });

      drawerEl = makeEl('aside', 'tg-drawer');
      drawerEl.setAttribute('aria-label', '详情预览抽屉');
      drawerEl.setAttribute('tabindex', '-1');
      setElementVisible(drawerEl, false);

      shell.appendChild(main);
      shell.appendChild(drawerBackdropEl);
      shell.appendChild(drawerEl);
      shadowRoot.appendChild(shell);
    }
    syncOverlayTheme();
  }

  function updateOverlayPlacement() {
    if (!overlayEl) return;
    const placement = resolveOverlayTarget();
    if (!placement.parent) {
      overlayMode = 'none';
      detachPlacementResizeObserver();
      return;
    }
    overlayMode = placement.mode;
    if (overlayEl.parentNode !== placement.parent) {
      placement.parent.appendChild(overlayEl);
    }
    if (placement.fixedBounds) {
      overlayEl.className = 'tg-ctx-overlay-host tg-ctx-overlay-fixed';
      overlayEl.style.top = placement.fixedBounds.top + 'px';
      overlayEl.style.left = placement.fixedBounds.left + 'px';
      overlayEl.style.right = placement.fixedBounds.right + 'px';
      overlayEl.style.bottom = placement.fixedBounds.bottom + 'px';
    } else {
      overlayEl.className = 'tg-ctx-overlay-host';
      overlayEl.style.top = placement.topOffsetPx > 0 ? placement.topOffsetPx + 'px' : '0';
      overlayEl.style.left = '0';
      overlayEl.style.bottom = '0';
      overlayEl.style.right = placement.rightReservePx > 0 ? placement.rightReservePx + 'px' : '0';
    }
    if (activeTab !== 'chat') {
      syncPlacementResizeObserver(placement.parent);
    }
  }

  function handleBadgeUpdate(patch) {
    if (!patch || typeof patch !== 'object') return;
    if (patch.conversationId && currentConversationId && patch.conversationId !== currentConversationId) {
      return;
    }
    if (patch.ctxFillPct !== undefined) badgeState.ctxFillPct = patch.ctxFillPct;
    if (patch.cacheHitRatePct !== undefined) badgeState.cacheHitRatePct = patch.cacheHitRatePct;
    if (patch.hasUnexpectedDrop !== undefined) badgeState.hasUnexpectedDrop = Boolean(patch.hasUnexpectedDrop);
    if (typeof patch.fleetMemberCount === 'number' && Number.isFinite(patch.fleetMemberCount)) {
      badgeState.rpcFleetMemberCount = Math.max(0, Math.round(patch.fleetMemberCount));
    }
    if (typeof patch.fleetRunningCount === 'number' && Number.isFinite(patch.fleetRunningCount)) {
      badgeState.rpcFleetRunningCount = Math.max(0, Math.round(patch.fleetRunningCount));
    }
    renderTabbarState();
  }

  function navigateToConversation(targetId) {
    const cleanId = String(targetId || '').trim();
    if (!cleanId) return;
    const nextPath = '/c/' + encodeURIComponent(cleanId);
    const router = findHostRouter();
    if (router && typeof router.navigate === 'function') {
      const navPromise = Promise.resolve(router.navigate({ to: nextPath }));
      syncSessionTabs();
      void navPromise
        .then(() => syncSessionTabs())
        .catch(() => {
          if (typeof location !== 'undefined') {
            location.pathname = nextPath;
            syncSessionTabs();
          }
        });
      return;
    }
    if (typeof location !== 'undefined') {
      location.pathname = nextPath;
      syncSessionTabs();
    }
  }

  const SECTION_TITLE_MAP = {
    browser: '上下文浏览器',
    commands: '命令执行',
    events: '缓存重建与上下文事件',
    files: '文件活动'
  };

  function cacheSessionData(convId, res) {
    const cleanId = String(convId || '').trim();
    if (!cleanId || !res || !res.found) return;
    if (sessionDataCache.has(cleanId)) {
      sessionDataCache.delete(cleanId);
    }
    sessionDataCache.set(cleanId, res);
    while (sessionDataCache.size > 8) {
      const oldestKey = sessionDataCache.keys().next().value;
      if (oldestKey === undefined) break;
      sessionDataCache.delete(oldestKey);
    }
  }

  function resolveStepIndexByAssistantOrdinal(sessionRes, ordinal) {
    if (!sessionRes || !sessionRes.found) return null;
    const steps = Array.isArray(sessionRes.steps) ? sessionRes.steps : [];
    const answerSteps = steps.filter(
      (s) => s && typeof s.stepIndex === 'number' && s.role === 'assistant' &&
        (s.category === 'answer' || Number(s.answerTokens || 0) > 0)
    );
    const assistantSteps = answerSteps.length > 0
      ? answerSteps
      : steps.filter((s) => s && typeof s.stepIndex === 'number' && s.role === 'assistant');
    if (assistantSteps.length > 0) {
      const idx = Math.min(Math.max(0, ordinal), assistantSteps.length - 1);
      return assistantSteps[idx].stepIndex;
    }
    const timeline = Array.isArray(sessionRes.timeline) ? sessionRes.timeline : [];
    const tlSteps = timeline.filter((pt) => pt && typeof pt.stepIndex === 'number' && pt.stepIndex >= 0);
    if (tlSteps.length > 0) {
      const idx = Math.min(Math.max(0, ordinal), tlSteps.length - 1);
      return tlSteps[idx].stepIndex;
    }
    const validSteps = steps.filter((s) => s && typeof s.stepIndex === 'number' && s.stepIndex >= 0);
    if (validSteps.length > 0) {
      const idx = Math.min(Math.max(0, ordinal), validSteps.length - 1);
      return validSteps[idx].stepIndex;
    }
    return null;
  }

  function scrollContextPaneToSection(paneEl, section) {
    if (!paneEl) return;
    const targetSection = (section === 'files' || section === 'commands' || section === 'events') ? section : 'browser';
    paneEl.setAttribute('data-tg-focus-section', targetSection);
    const targetTitle = SECTION_TITLE_MAP[targetSection] || '';
    if (!targetTitle || typeof paneEl.querySelectorAll !== 'function') return;
    const titles = paneEl.querySelectorAll('.tg-ctx-card-title');
    for (const titleEl of titles) {
      if (!titleEl || titleEl.textContent !== targetTitle) continue;
      const card = typeof titleEl.closest === 'function' ? titleEl.closest('.tg-ctx-card') : titleEl.parentNode;
      const scrollEl = card || titleEl;
      if (scrollEl && typeof scrollEl.scrollIntoView === 'function') {
        try {
          scrollEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
        } catch {
          try {
            scrollEl.scrollIntoView();
          } catch {
            // 忽略受限滚动异常
          }
        }
      }
      for (const oldHighlighted of paneEl.querySelectorAll('.tg-ctx-card.is-highlighted')) {
        if (oldHighlighted && oldHighlighted.classList && typeof oldHighlighted.classList.remove === 'function') {
          oldHighlighted.classList.remove('is-highlighted');
        }
      }
      if (card && card.classList && typeof card.classList.add === 'function') {
        card.classList.add('is-highlighted');
      }
      break;
    }
  }

  function applyPendingSectionFocus(convId) {
    if (disposed || !pendingSectionFocus || pendingSectionFocus.targetConvId !== convId) return;
    const info = pendingSectionFocus;
    pendingSectionFocus = null;
    const targetHandle = info.mode === 'modal' ? modalContextHandle : contextHandle;
    const targetPaneEl = info.mode === 'modal' ? modalContextPaneEl : contextPaneEl;
    if (!targetHandle || !targetPaneEl) return;
    if (info.mode === 'modal' && !modalOpen) return;
    if (info.mode === 'tab' && activeTab !== 'context') return;

    if (typeof info.stepIndex === 'number' && Number.isInteger(info.stepIndex) && info.stepIndex >= 0) {
      targetPaneEl.setAttribute('data-tg-focus-section', info.section);
      if (typeof targetHandle.focusStep === 'function') {
        targetHandle.focusStep(info.stepIndex, info.section);
      }
      return;
    }

    if (typeof info.assistantOrdinal === 'number') {
      const cached = sessionDataCache.get(convId);
      const mapped = resolveStepIndexByAssistantOrdinal(cached, info.assistantOrdinal);
      if (mapped !== null && typeof targetHandle.focusStep === 'function') {
        targetPaneEl.setAttribute('data-tg-focus-section', info.section);
        targetHandle.focusStep(mapped, info.section);
        return;
      }
    }

    scrollContextPaneToSection(targetPaneEl, info.section);
  }

  function callHostForContext(method, params, timeoutMs) {
    const p = native.callHost(method, params, timeoutMs);
    if (method === 'insights.session' && p && typeof p.then === 'function') {
      return p.then((res) => {
        const reqConv = params && typeof params.conversationId === 'string' ? params.conversationId.trim() : '';
        if (res && res.found && reqConv) {
          cacheSessionData(reqConv, res);
          if (pendingSectionFocus && pendingSectionFocus.targetConvId === reqConv) {
            Promise.resolve()
              .then(() => Promise.resolve())
              .then(() => applyPendingSectionFocus(reqConv));
          }
        }
        return res;
      });
    }
    return p;
  }

  function openContextForConversation(targetConvId) {
    if (disposed || !settingsState.enabled) return;
    const cleanId = String(targetConvId || currentConversationId || '').trim();
    if (!cleanId) return;
    if (cleanId === currentConversationId) {
      if (shouldShowContextTab()) {
        closePreviewDrawerInternal({ restoreFocus: false });
        closeContextModalInternal({ restoreFocus: false });
        setActiveTab('context');
      } else {
        closeOverlayDrawerInternal({ restoreFocus: false });
        closeModalPreviewDrawerInternal({ restoreFocus: false });
        openContextModal();
      }
      return;
    }
    closePreviewDrawerInternal({ restoreFocus: false });
    closeContextModalInternal({ restoreFocus: false });
    pendingPostNavIntent = {
      targetConvId: cleanId,
      mode: shouldShowContextTab() ? 'tab' : 'modal',
      expiresAt: Date.now() + 5000
    };
    navigateToConversation(cleanId);
  }

  function focusStepInContext(stepIndex, section) {
    if (disposed || !settingsState.enabled || !currentConversationId) return;
    const targetSection = (section === 'files' || section === 'commands' || section === 'events')
      ? section
      : 'browser';
    const useModal = !shouldShowContextTab();
    const needFullModal = useModal && (targetSection === 'commands' || targetSection === 'events' || targetSection === 'files');
    const willFetchFresh = useModal
      ? (!modalOpen || modalFullView !== needFullModal)
      : (!contextHandle || contextMountedConvId !== currentConversationId || contextPendingRefresh);
    if (useModal) {
      openContextModal({ fullView: needFullModal });
    } else {
      setActiveTab('context');
    }

    const targetHandle = useModal ? modalContextHandle : contextHandle;
    const targetPaneEl = useModal ? modalContextPaneEl : contextPaneEl;
    if (!targetHandle || !targetPaneEl) return;

    if (typeof stepIndex === 'number' && Number.isInteger(stepIndex) && stepIndex >= 0) {
      targetPaneEl.setAttribute('data-tg-focus-section', targetSection);
      if (willFetchFresh) {
        pendingSectionFocus = {
          targetConvId: currentConversationId,
          mode: useModal ? 'modal' : 'tab',
          section: targetSection,
          assistantOrdinal: null,
          stepIndex
        };
        return;
      }
      pendingSectionFocus = null;
      if (typeof targetHandle.focusStep === 'function') {
        targetHandle.focusStep(stepIndex, targetSection);
      }
      return;
    }

    if (typeof stepIndex === 'number' && Number.isInteger(stepIndex) && stepIndex < 0) {
      const ordinal = Math.abs(stepIndex) - 1;
      const cached = sessionDataCache.get(currentConversationId);
      if (!willFetchFresh && cached && cached.found) {
        const mapped = resolveStepIndexByAssistantOrdinal(cached, ordinal);
        if (mapped !== null && typeof targetHandle.focusStep === 'function') {
          pendingSectionFocus = null;
          targetPaneEl.setAttribute('data-tg-focus-section', targetSection);
          targetHandle.focusStep(mapped, targetSection);
          return;
        }
        scrollContextPaneToSection(targetPaneEl, targetSection);
        return;
      }
      pendingSectionFocus = {
        targetConvId: currentConversationId,
        mode: useModal ? 'modal' : 'tab',
        section: targetSection,
        assistantOrdinal: ordinal,
        stepIndex: null
      };
      return;
    }

    const cached = sessionDataCache.get(currentConversationId);
    const hasRenderedCards = typeof targetPaneEl.querySelectorAll === 'function' &&
      targetPaneEl.querySelectorAll('.tg-ctx-card-title').length > 0;
    if (!willFetchFresh && cached && cached.found && hasRenderedCards) {
      pendingSectionFocus = null;
      scrollContextPaneToSection(targetPaneEl, targetSection);
    } else {
      pendingSectionFocus = {
        targetConvId: currentConversationId,
        mode: useModal ? 'modal' : 'tab',
        section: targetSection,
        assistantOrdinal: null,
        stepIndex: null
      };
    }
  }

  function mountOrUpdateActiveView() {
    if (!overlayEl || !currentConversationId) return;

    if (activeTab === 'context') {
      setElementVisible(contextPaneEl, true);
      setElementVisible(fleetPaneEl, false);
      const selfLive = currentConversationId ? (liveMap.get(currentConversationId) || null) : null;
      if (!contextHandle) {
        contextMountedConvId = currentConversationId;
        contextMountedWsRoot = currentWorkspaceRoot;
        contextPendingRefresh = false;
        contextHandle = mountSessionContextView(contextPaneEl, {
          callHost: callHostForContext,
          conversationId: currentConversationId,
          workspaceRoot: currentWorkspaceRoot || undefined,
          initialGranularity: settingsState.defaultTimelineGranularity,
          initialMode: settingsState.defaultTimelineMode,
          overviewAutoSteps: settingsState.overviewAutoSteps,
          defaultDeltaBase: settingsState.defaultDeltaBase,
          defaultToolSort: settingsState.defaultToolSort,
          defaultFileSort: settingsState.defaultFileSort,
          onOpenPreview: (req) => openPreviewDrawer(req),
          onSwitchTab: (tab) => setActiveTab(tab),
          onBadgeUpdate: handleBadgeUpdate
        });
        if (selfLive && typeof contextHandle.notifyLiveUpdate === 'function') {
          try {
            contextHandle.notifyLiveUpdate(selfLive);
          } catch {
            // Fail-Open：忽略视图实时更新异常
          }
        }
      } else if (contextMountedConvId !== currentConversationId) {
        contextMountedConvId = currentConversationId;
        contextMountedWsRoot = currentWorkspaceRoot;
        contextPendingRefresh = false;
        contextHandle.setConversation(currentConversationId, currentWorkspaceRoot || undefined);
        if (selfLive && typeof contextHandle.notifyLiveUpdate === 'function') {
          try {
            contextHandle.notifyLiveUpdate(selfLive);
          } catch {
            // Fail-Open：忽略视图实时更新异常
          }
        }
      } else {
        if (contextMountedWsRoot !== currentWorkspaceRoot) {
          contextMountedWsRoot = currentWorkspaceRoot;
          contextHandle.setConversation(currentConversationId, currentWorkspaceRoot || undefined);
        }
        if (contextPendingRefresh) {
          contextPendingRefresh = false;
          if (typeof contextHandle.refresh === 'function') {
            void contextHandle.refresh({ forceRefresh: false });
          }
          if (selfLive && typeof contextHandle.notifyLiveUpdate === 'function') {
            try {
              contextHandle.notifyLiveUpdate(selfLive);
            } catch {
              // Fail-Open：忽略视图实时更新异常
            }
          }
        }
      }
      return;
    }

    if (activeTab === 'fleet') {
      setElementVisible(contextPaneEl, false);
      setElementVisible(fleetPaneEl, true);
      if (!fleetHandle) {
        fleetMountedConvId = currentConversationId;
        fleetPendingRefresh = false;
        fleetHandle = mountSessionFleetView(fleetPaneEl, {
          callHost: (method, params, timeoutMs) => native.callHost(method, params, timeoutMs),
          conversationId: currentConversationId,
          onOpenPreview: (req) => openPreviewDrawer(req),
          onNavigateConversation: navigateToConversation,
          onOpenContextTab: openContextForConversation,
          onBadgeUpdate: handleBadgeUpdate
        });
        if (liveMap.size > 0 && typeof fleetHandle.notifyLiveUpdate === 'function') {
          try {
            fleetHandle.notifyLiveUpdate(new Map(liveMap));
          } catch {
            // Fail-Open：忽略视图实时更新异常
          }
        }
      } else if (fleetMountedConvId !== currentConversationId) {
        fleetMountedConvId = currentConversationId;
        fleetPendingRefresh = false;
        fleetHandle.setConversation(currentConversationId);
        if (liveMap.size > 0 && typeof fleetHandle.notifyLiveUpdate === 'function') {
          try {
            fleetHandle.notifyLiveUpdate(new Map(liveMap));
          } catch {
            // Fail-Open：忽略视图实时更新异常
          }
        }
      } else if (fleetPendingRefresh) {
        fleetPendingRefresh = false;
        if (typeof fleetHandle.notifyLiveUpdate === 'function') {
          try {
            fleetHandle.notifyLiveUpdate(new Map(liveMap));
          } catch {
            // Fail-Open：忽略视图实时更新异常
          }
        }
        if (typeof fleetHandle.refresh === 'function') {
          void fleetHandle.refresh({ forceRefresh: false });
        }
      }
    }
  }

  function unmountActiveSubviews() {
    contextPendingRefresh = false;
    fleetPendingRefresh = false;
    if (contextHandle) {
      const h = contextHandle;
      contextHandle = null;
      contextMountedConvId = '';
      contextMountedWsRoot = '';
      try {
        h.unmount();
      } catch {
        // 忽略卸载异常
      }
    }
    if (fleetHandle) {
      const h = fleetHandle;
      fleetHandle = null;
      fleetMountedConvId = '';
      try {
        h.unmount();
      } catch {
        // 忽略卸载异常
      }
    }
  }

  function unmountOverlay() {
    detachPlacementResizeObserver();
    closeOverlayDrawerInternal({ restoreFocus: false });
    unmountActiveSubviews();
    if (overlayEl && typeof overlayEl.removeEventListener === 'function') {
      overlayEl.removeEventListener('dragstart', onOverlayDragStart);
      overlayEl.removeEventListener('dragend', onOverlayDragEnd);
      overlayEl.removeEventListener('drop', onOverlayDragEnd);
    }
    internalDragActive = false;
    if (overlayEl && typeof overlayEl.remove === 'function') {
      overlayEl.remove();
    }
    overlayEl = null;
    shadowRoot = null;
    contextPaneEl = null;
    fleetPaneEl = null;
    drawerBackdropEl = null;
    drawerEl = null;
    overlayMode = 'none';
  }

  function copyPlainText(text) {
    const value = String(text || '');
    if (!value) return Promise.resolve(false);
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(value).then(() => true).catch(() => fallbackCopy(value));
    }
    return Promise.resolve(fallbackCopy(value));
  }

  function fallbackCopy(value) {
    const doc = getDoc();
    if (!doc || !doc.body) return false;
    try {
      const ta = doc.createElement('textarea');
      ta.value = value;
      ta.setAttribute('readonly', 'readonly');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      doc.body.appendChild(ta);
      if (typeof ta.select === 'function') ta.select();
      const ok = typeof doc.execCommand === 'function' ? doc.execCommand('copy') : false;
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  function formatBytes(bytes) {
    const n = Number(bytes || 0);
    if (!Number.isFinite(n) || n <= 0) return '0 B';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function formatUsdShort(raw) {
    const n = Math.max(0, Number(raw || 0));
    if (!Number.isFinite(n) || n === 0) return '$0.00';
    if (n < 0.01) return '$' + n.toFixed(4);
    if (n < 1) return '$' + n.toFixed(3);
    return '$' + n.toFixed(2);
  }

  function appendInlineMarkdown(parent, text) {
    const doc = getDoc();
    const src = String(text || '');
    const tokenRegex = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\((https?:\/\/[^)\s]+)\))/g;
    let last = 0;
    let m;
    while ((m = tokenRegex.exec(src)) !== null) {
      if (m.index > last) {
        parent.appendChild(doc.createTextNode(src.slice(last, m.index)));
      }
      const token = m[0];
      if (token.startsWith('`') && token.endsWith('`')) {
        parent.appendChild(makeEl('code', '', token.slice(1, -1)));
      } else if (token.startsWith('**') && token.endsWith('**')) {
        parent.appendChild(makeEl('strong', '', token.slice(2, -2)));
      } else if (m[2]) {
        const labelMatch = token.match(/^\[([^\]]+)\]/);
        const a = makeEl('a', '', labelMatch ? labelMatch[1] : m[2]);
        a.setAttribute('href', m[2]);
        a.setAttribute('target', '_blank');
        a.setAttribute('rel', 'noopener noreferrer');
        parent.appendChild(a);
      }
      last = tokenRegex.lastIndex;
    }
    if (last < src.length) {
      parent.appendChild(doc.createTextNode(src.slice(last)));
    }
  }

  function renderSafeMarkdown(container, rawText) {
    const doc = getDoc();
    const lines = String(rawText || '').split(/\r?\n/);
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) {
        i += 1;
        continue;
      }

      if (line.trimStart().startsWith('```')) {
        const pre = doc.createElement('pre');
        const code = doc.createElement('code');
        const buf = [];
        i += 1;
        while (i < lines.length && !lines[i].trimStart().startsWith('```')) {
          buf.push(lines[i]);
          i += 1;
        }
        if (i < lines.length) i += 1;
        code.textContent = buf.join('\n');
        pre.appendChild(code);
        container.appendChild(pre);
        continue;
      }

      const headingMatch = line.match(/^(#{1,6})\s+(.*)$/);
      if (headingMatch) {
        const level = Math.min(6, headingMatch[1].length);
        const h = doc.createElement('h' + level);
        appendInlineMarkdown(h, headingMatch[2]);
        container.appendChild(h);
        i += 1;
        continue;
      }

      if (/^\s*(?:-{3,}|\*{3,})\s*$/.test(line)) {
        container.appendChild(doc.createElement('hr'));
        i += 1;
        continue;
      }

      if (line.trimStart().startsWith('>')) {
        const bq = doc.createElement('blockquote');
        const quoteLines = [];
        while (i < lines.length && lines[i].trimStart().startsWith('>')) {
          quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
          i += 1;
        }
        appendInlineMarkdown(bq, quoteLines.join('\n'));
        container.appendChild(bq);
        continue;
      }

      if (/^\s*[-*]\s+/.test(line)) {
        const ul = doc.createElement('ul');
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
          const li = doc.createElement('li');
          appendInlineMarkdown(li, lines[i].replace(/^\s*[-*]\s+/, ''));
          ul.appendChild(li);
          i += 1;
        }
        container.appendChild(ul);
        continue;
      }

      if (/^\s*\d+\.\s+/.test(line)) {
        const ol = doc.createElement('ol');
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          const li = doc.createElement('li');
          appendInlineMarkdown(li, lines[i].replace(/^\s*\d+\.\s+/, ''));
          ol.appendChild(li);
          i += 1;
        }
        container.appendChild(ol);
        continue;
      }

      const paraLines = [];
      while (
        i < lines.length &&
        lines[i].trim() &&
        !lines[i].trimStart().startsWith('```') &&
        !/^(#{1,6})\s+/.test(lines[i]) &&
        !lines[i].trimStart().startsWith('>') &&
        !/^\s*[-*]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i])
      ) {
        paraLines.push(lines[i]);
        i += 1;
      }
      const p = doc.createElement('p');
      appendInlineMarkdown(p, paraLines.join(' '));
      container.appendChild(p);
    }
  }

  function getDrawerTargetCtx(drawerTarget) {
    if (drawerTarget === 'modal') {
      return {
        target: 'modal',
        el: modalDrawerEl,
        backdrop: modalDrawerBackdropEl,
        isOpen: () => !disposed && modalOpen && modalDrawerOpen,
        getSeq: () => modalDrawerReqSeq,
        close: closeModalPreviewDrawer
      };
    }
    return {
      target: 'overlay',
      el: drawerEl,
      backdrop: drawerBackdropEl,
      isOpen: () => !disposed && drawerOpen,
      getSeq: () => drawerReqSeq,
      close: closeOverlayDrawer
    };
  }

  function buildDrawerHeader(titleText, subtitleText, extraButtons, onCloseFn) {
    const head = makeEl('div', 'tg-drawer-head');
    const titleGroup = makeEl('div', 'tg-drawer-title-wrap');
    titleGroup.appendChild(makeEl('div', 'tg-drawer-title', titleText || '详情预览'));
    if (subtitleText) {
      titleGroup.appendChild(makeEl('div', 'tg-drawer-subtitle', subtitleText));
    }

    const actions = makeEl('div', 'tg-drawer-actions');
    if (Array.isArray(extraButtons)) {
      for (const btn of extraButtons) {
        if (btn) actions.appendChild(btn);
      }
    }
    const closeBtn = makeEl('button', 'tg-drawer-close');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '关闭预览');
    closeBtn.setAttribute('data-tg-drawer-action', 'close');
    const closeIcon = makeSvgIcon('close', 14);
    if (closeIcon) closeBtn.appendChild(closeIcon);
    closeBtn.addEventListener('click', () => {
      if (typeof onCloseFn === 'function') {
        onCloseFn();
      } else {
        closePreviewDrawer();
      }
    });
    actions.appendChild(closeBtn);

    head.appendChild(titleGroup);
    head.appendChild(actions);
    return head;
  }

  function mapPreviewErrorText(code, fallback) {
    if (code === 'OUT_OF_BOUNDS') {
      return '路径越界：仅允许预览当前工作区或本会话附件目录内的文件。';
    }
    if (code === 'TOO_LARGE') {
      return '文件体积超过预览安全上限（文本 512KB / 图片 4MB），请在编辑器中直接查看。';
    }
    if (code === 'NOT_FOUND') {
      return '未找到目标文件，可能已被移动或删除。';
    }
    if (code === 'BINARY_UNSUPPORTED') {
      return '暂不支持二进制文件文本预览。';
    }
    if (code === 'INVALID_PATH') {
      return '文件路径格式无效。';
    }
    return fallback || '预览加载失败';
  }

  function renderCodePreviewLines(bodyEl, contentText) {
    const doc = getDoc();
    const codeBox = makeEl('div', 'tg-drawer-code');
    const table = makeEl('table', 'tg-drawer-code-table');
    const tbody = doc.createElement('tbody');
    const allLines = String(contentText || '').split(/\r?\n/);
    const truncatedByUi = allLines.length > MAX_CODE_PREVIEW_LINES;
    const shownLines = truncatedByUi ? allLines.slice(0, MAX_CODE_PREVIEW_LINES) : allLines;

    for (let idx = 0; idx < shownLines.length; idx++) {
      const row = makeEl('tr', 'tg-drawer-line');
      row.appendChild(makeEl('td', 'tg-drawer-lineno', String(idx + 1)));
      row.appendChild(makeEl('td', 'tg-drawer-code-text', shownLines[idx] || ' '));
      tbody.appendChild(row);
    }
    table.appendChild(tbody);
    codeBox.appendChild(table);
    bodyEl.appendChild(codeBox);

    if (truncatedByUi) {
      bodyEl.appendChild(
        makeEl('div', 'tg-drawer-notice', '已仅展示前 ' + MAX_CODE_PREVIEW_LINES + ' 行以保持界面流畅。')
      );
    }
  }

  function renderDrawerContentPreservingFocus(ctx, renderFn) {
    if (!ctx || !ctx.el) return;
    const doc = getDoc();
    const activeBefore = captureDeepActiveElement(doc);
    const hadInnerChildFocus = Boolean(
      activeBefore &&
      activeBefore !== ctx.el &&
      isNodeInsideComposed(ctx.el, activeBefore)
    );
    renderFn();
    if (
      hadInnerChildFocus &&
      !disposed &&
      !hasOpenTopNativeDialog(doc) &&
      !hasOpenDevServersModal(doc)
    ) {
      const nextTarget =
        (typeof ctx.el.querySelector === 'function' && ctx.el.querySelector('.tg-drawer-close')) ||
        ctx.el;
      safeFocusElement(nextTarget);
    }
  }

  function renderFilePreviewSuccess(ctx, req, res) {
    if (!ctx.el) return;
    renderDrawerContentPreservingFocus(ctx, () => {
      clearChildren(ctx.el);

      const copyBtn = makeEl('button', 'tg-drawer-btn');
      copyBtn.type = 'button';
      copyBtn.setAttribute('data-tg-drawer-action', 'copy-path');
      const copyIcon = makeSvgIcon('copy', 12);
      if (copyIcon) copyBtn.appendChild(copyIcon);
      const copyTextEl = makeEl('span', '', '复制路径');
      copyBtn.appendChild(copyTextEl);
      copyBtn.addEventListener('click', () => {
        const targetPath = res.path || req.filePath || '';
        void copyPlainText(targetPath).then((ok) => {
          if (!ctx.isOpen() || !copyTextEl) return;
          copyTextEl.textContent = ok ? '已复制' : '复制失败';
          if (copyFeedbackTimer) clearTimeout(copyFeedbackTimer);
          copyFeedbackTimer = setTimeout(() => {
            copyFeedbackTimer = null;
            if (copyTextEl) copyTextEl.textContent = '复制路径';
          }, 1500);
        });
      });

      const head = buildDrawerHeader(
        res.name || req.title || '文件预览',
        res.displayPath || req.filePath || '',
        [copyBtn],
        ctx.close
      );
      ctx.el.appendChild(head);

      const meta = makeEl('div', 'tg-drawer-meta');
      if (res.language || res.kind) {
        meta.appendChild(makeEl('span', 'tg-drawer-badge', String(res.language || res.kind)));
      }
      meta.appendChild(makeEl('span', 'tg-drawer-badge', formatBytes(res.bytes)));
      if (typeof res.lineCount === 'number' && res.lineCount > 0) {
        meta.appendChild(makeEl('span', 'tg-drawer-badge', res.lineCount + ' 行'));
      }
      if (res.displayPath || res.path) {
        meta.appendChild(makeEl('span', 'tg-drawer-path', res.displayPath || res.path));
      }
      ctx.el.appendChild(meta);

      const body = makeEl('div', 'tg-drawer-body');
      if (res.truncated) {
        body.appendChild(makeEl('div', 'tg-drawer-notice', '文件内容较长，已按预览上限截断展示。'));
      }

      if (res.kind === 'image') {
        if (typeof res.dataUrl !== 'string' || !res.dataUrl.startsWith('data:image/')) {
          body.appendChild(makeEl('div', 'tg-drawer-error', '图片数据无效或已损坏，无法预览。'));
        } else {
          const wrap = makeEl('div', 'tg-drawer-image-wrap');
          const img = makeEl('img', 'tg-drawer-image');
          img.setAttribute('alt', res.name || req.title || '图片预览');
          img.setAttribute('src', res.dataUrl);
          const info = makeEl(
            'div',
            'tg-drawer-image-info',
            (res.mimeType || 'image') + ' · ' + formatBytes(res.bytes)
          );
          img.addEventListener('load', () => {
            if (img.naturalWidth > 0 && img.naturalHeight > 0) {
              info.textContent =
                img.naturalWidth + ' x ' + img.naturalHeight + ' px · ' +
                (res.mimeType || 'image') + ' · ' + formatBytes(res.bytes);
            }
          });
          img.addEventListener('error', () => {
            if (!ctx.isOpen()) return;
            clearChildren(wrap);
            wrap.appendChild(makeEl('div', 'tg-drawer-error', '图片解码失败，请在编辑器中直接查看。'));
          });
          wrap.appendChild(img);
          wrap.appendChild(info);
          body.appendChild(wrap);
        }
      } else if (res.kind === 'markdown') {
        const mdBox = makeEl('div', 'tg-drawer-markdown');
        renderSafeMarkdown(mdBox, res.content || '');
        body.appendChild(mdBox);
      } else {
        renderCodePreviewLines(body, res.content || '');
      }

      ctx.el.appendChild(body);
    });
  }

  function findFleetMemberByOwnerOrId(owner, members) {
    const clean = String(owner || '').trim();
    if (!clean) return null;
    const lower = clean.toLowerCase();
    const byId = members.find((m) => m && m.conversationId === clean);
    if (byId) return byId;
    if (lower === 'coordinator') {
      const root = members.find((m) => m && m.isRoot);
      if (root) return root;
    }
    const byAgent = members.find((m) => m && m.agentName && m.agentName.toLowerCase() === lower);
    if (byAgent) return byAgent;
    const byDisplay = members.find((m) => m && m.displayName && m.displayName.toLowerCase() === lower);
    return byDisplay || null;
  }

  function doesFleetTaskMatchMember(task, member, allMembers) {
    if (!task || !member) return false;
    if (task.id === 'subagent-' + member.conversationId) return true;
    const ownerMatched = findFleetMemberByOwnerOrId(task.owner, allMembers);
    if (ownerMatched) {
      return ownerMatched.conversationId === member.conversationId;
    }
    const ownerLower = String(task.owner || '').trim().toLowerCase();
    if (!ownerLower) return false;
    return (
      String(member.agentName || '').trim().toLowerCase() === ownerLower ||
      String(member.displayName || '').trim().toLowerCase() === ownerLower ||
      (Boolean(member.isRoot) && ownerLower === 'coordinator')
    );
  }

  function doesFleetMessageMatchMember(msg, member) {
    if (!msg || !member) return false;
    const cid = member.conversationId;
    if (msg.fromId === cid || msg.toId === cid) return true;
    const agentLower = String(member.agentName || '').trim().toLowerCase();
    const dispLower = String(member.displayName || '').trim().toLowerCase();
    const fromLower = String(msg.fromName || '').trim().toLowerCase();
    const toLower = String(msg.toName || '').trim().toLowerCase();
    if (agentLower && (fromLower === agentLower || toLower === agentLower)) return true;
    if (!msg.fromId && dispLower && fromLower === dispLower) return true;
    if (!msg.toId && dispLower && toLower === dispLower) return true;
    if (member.isRoot && (fromLower === 'coordinator' || toLower === 'coordinator')) {
      return true;
    }
    return false;
  }

  function buildInspectorMemberNode(req, targetId, anchorId, fleetRes, sessionRes) {
    const members = fleetRes && Array.isArray(fleetRes.members) ? fleetRes.members : [];
    const fleetNode = members.find((m) => m && m.conversationId === targetId) || null;
    const meta = sessionRes && sessionRes.meta ? sessionRes.meta : {};
    const stats = sessionRes && sessionRes.stats ? sessionRes.stats : {};
    const comp = sessionRes && sessionRes.composition ? sessionRes.composition : {};
    const lv = liveMap.get(targetId) || null;

    if (fleetNode) {
      const merged = Object.assign({}, fleetNode, {
        isSelf: targetId === currentConversationId
      });
      if (lv) {
        if (typeof lv.killed === 'boolean') merged.killed = lv.killed;
        merged.isRunning = merged.killed
          ? false
          : (typeof lv.isRunning === 'boolean' ? lv.isRunning : Boolean(merged.isRunning));
        if (typeof lv.stepCount === 'number' && Number.isFinite(lv.stepCount)) {
          merged.stepsCount = Math.max(merged.stepsCount || 0, lv.stepCount);
        }
      }
      if (sessionRes && sessionRes.found) {
        if (!merged.model && meta.model) merged.model = meta.model;
        if (!merged.modelLabel && meta.modelLabel) merged.modelLabel = meta.modelLabel;
        if (!merged.stepsCount && stats.stepsCount) merged.stepsCount = stats.stepsCount;
        if (!merged.turnsCount && stats.turnsCount) merged.turnsCount = stats.turnsCount;
        if (!merged.ctxTokens && comp.authoritativeUsedTokens) merged.ctxTokens = comp.authoritativeUsedTokens;
        if (!merged.contextMaxTokens && comp.contextMaxTokens) merged.contextMaxTokens = comp.contextMaxTokens;
        if (merged.contextFillPct == null && comp.fillPct !== undefined) merged.contextFillPct = comp.fillPct;
        if (merged.cacheHitRatePct == null && stats.cacheHitRatePct !== undefined) {
          merged.cacheHitRatePct = stats.cacheHitRatePct;
        }
        if (!merged.estimatedCostUsd && stats.estimatedCostUsd) {
          merged.estimatedCostUsd = stats.estimatedCostUsd;
        }
        if (!merged.unexpectedDrops && stats.unexpectedDrops) {
          merged.unexpectedDrops = stats.unexpectedDrops;
        }
      }
      return { member: merged, allMembers: members };
    }

    const synthesized = {
      conversationId: targetId,
      parentConversationId: meta.parentConversationId || (targetId !== anchorId ? anchorId : ''),
      agentName: meta.agentName || (lv && lv.agentName) || '',
      displayName: meta.agentName || meta.title || req.title || (lv && lv.title) || targetId,
      title: meta.title || req.title || targetId,
      kind: meta.isChild === false && targetId === anchorId ? 'root' : 'subagent',
      depth: targetId === anchorId ? 0 : 1,
      isSelf: targetId === currentConversationId,
      isRoot: Boolean(targetId === anchorId && !meta.parentConversationId),
      status: (lv && lv.status) || meta.status || 'IDLE',
      isRunning: lv ? Boolean(lv.isRunning && !lv.killed) : Boolean(meta.isRunning),
      killed: lv ? Boolean(lv.killed) : false,
      model: meta.model || '',
      modelLabel: meta.modelLabel || meta.model || '',
      stepsCount: Math.max(Number(stats.stepsCount || 0), Number((lv && lv.stepCount) || 0)),
      turnsCount: Number(stats.turnsCount || 0),
      ctxTokens: Number(comp.authoritativeUsedTokens || 0),
      contextMaxTokens: Number(comp.contextMaxTokens || 0),
      contextFillPct: comp.fillPct !== undefined ? comp.fillPct : null,
      cacheHitRatePct: stats.cacheHitRatePct !== undefined ? stats.cacheHitRatePct : null,
      estimatedCostUsd: Number(stats.estimatedCostUsd || 0),
      unexpectedDrops: Number(stats.unexpectedDrops || 0),
      startedAtMs: meta.createdAtMs !== undefined ? meta.createdAtMs : null,
      lastActiveMs: meta.lastActiveMs !== undefined ? meta.lastActiveMs : null,
      activeDurationMs: Number(stats.activeDurationMs || stats.totalDurationMs || 0),
      unpricedCalls: Number(stats.unpricedCalls || 0)
    };
    return { member: synthesized, allMembers: [synthesized] };
  }

  function renderAgentPreviewSuccess(ctx, req, targetId, anchorId, fleetRes, sessionRes) {
    if (!ctx.el) return;
    const doc = getDoc();
    if (!doc) return;
    renderDrawerContentPreservingFocus(ctx, () => {
      clearChildren(ctx.el);

      const jumpBtn = makeEl('button', 'tg-drawer-btn is-primary');
      jumpBtn.type = 'button';
      jumpBtn.setAttribute('data-tg-drawer-action', 'jump-conversation');
      const jumpIcon = makeSvgIcon('jump', 12);
      if (jumpIcon) jumpBtn.appendChild(jumpIcon);
      jumpBtn.appendChild(makeEl('span', '', '跳转到该会话'));
      jumpBtn.addEventListener('click', () => {
        closePreviewDrawerInternal({ restoreFocus: false });
        if (ctx.target === 'modal') closeContextModalInternal({ restoreFocus: false });
        navigateToConversation(targetId);
      });

      const { member, allMembers } = buildInspectorMemberNode(req, targetId, anchorId, fleetRes, sessionRes);
      const meta = sessionRes && sessionRes.meta ? sessionRes.meta : null;
      const title = member.displayName || member.agentName || (meta && meta.title) || req.title || targetId;
      ctx.el.appendChild(buildDrawerHeader(title, targetId, [jumpBtn], ctx.close));

      const body = makeEl('div', 'tg-drawer-body');
      const card = makeEl('div', 'tg-drawer-agent-card');

      const tasks = fleetRes && Array.isArray(fleetRes.tasks)
        ? fleetRes.tasks.filter((t) => doesFleetTaskMatchMember(t, member, allMembers))
        : [];
      const messages = fleetRes && Array.isArray(fleetRes.messages)
        ? fleetRes.messages.filter((msg) => doesFleetMessageMatchMember(msg, member))
        : [];
      const recentSteps = sessionRes && Array.isArray(sessionRes.steps) ? sessionRes.steps : [];
      const recentEvents = sessionRes && Array.isArray(sessionRes.events) ? sessionRes.events : [];

      const inspectorEl = renderAgentInspector(doc, {
        member,
        tasks,
        messages,
        recentSteps,
        recentEvents,
        onJumpSession: (cid) => {
          closePreviewDrawerInternal({ restoreFocus: false });
          if (ctx.target === 'modal') closeContextModalInternal({ restoreFocus: false });
          navigateToConversation(cid);
        },
        onOpenContextTab: (cid) => {
          closePreviewDrawerInternal({ restoreFocus: false });
          if (ctx.target === 'modal') closeContextModalInternal({ restoreFocus: false });
          openContextForConversation(cid);
        }
      });
      if (inspectorEl && inspectorEl.classList) {
        inspectorEl.classList.add('tg-ctx-is-compact');
      }
      if (inspectorEl && typeof inspectorEl.querySelectorAll === 'function') {
        for (const sec of inspectorEl.querySelectorAll('[data-tg-agent-section]')) {
          const key = sec.getAttribute('data-tg-agent-section');
          const toggle = sec.querySelector('.tg-ctx-agent-section-toggle');
          const secBody = sec.querySelector('.tg-ctx-agent-section-body');
          if (!key || !toggle || !secBody) continue;
          if (agentInspectorSectionStates.has(targetId + ':' + key)) {
            const open = Boolean(agentInspectorSectionStates.get(targetId + ':' + key));
            secBody.hidden = !open;
            toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
            sec.classList.toggle('tg-ctx-is-collapsed', !open);
          }
          toggle.addEventListener('click', () => {
            agentInspectorSectionStates.set(
              targetId + ':' + key,
              toggle.getAttribute('aria-expanded') === 'true'
            );
          });
        }
      }

      card.appendChild(inspectorEl);
      body.appendChild(card);
      ctx.el.appendChild(body);
    });
  }

  function renderAgentPreviewEmpty(ctx, req, targetId) {
    if (!ctx.el) return;
    renderDrawerContentPreservingFocus(ctx, () => {
      clearChildren(ctx.el);
      const jumpBtn = makeEl('button', 'tg-drawer-btn is-primary');
      jumpBtn.type = 'button';
      jumpBtn.setAttribute('data-tg-drawer-action', 'jump-conversation');
      const jumpIcon = makeSvgIcon('jump', 12);
      if (jumpIcon) jumpBtn.appendChild(jumpIcon);
      jumpBtn.appendChild(makeEl('span', '', '跳转到该会话'));
      jumpBtn.addEventListener('click', () => {
        closePreviewDrawerInternal({ restoreFocus: false });
        if (ctx.target === 'modal') closeContextModalInternal({ restoreFocus: false });
        navigateToConversation(targetId);
      });
      ctx.el.appendChild(buildDrawerHeader(req.title || targetId, targetId, [jumpBtn], ctx.close));
      const body = makeEl('div', 'tg-drawer-body');
      body.appendChild(makeEl('div', 'tg-drawer-empty', '未找到该子会话的明细记录，可能尚未落盘或已清理。'));
      ctx.el.appendChild(body);
    });
  }

  function showDrawerLoading(ctx, titleText, subtitleText) {
    if (!ctx.el) return;
    renderDrawerContentPreservingFocus(ctx, () => {
      clearChildren(ctx.el);
      ctx.el.appendChild(buildDrawerHeader(titleText, subtitleText, [], ctx.close));
      const body = makeEl('div', 'tg-drawer-body');
      body.appendChild(makeEl('div', 'tg-drawer-loading', '正在加载详情...'));
      ctx.el.appendChild(body);
    });
  }

  function showDrawerError(ctx, titleText, subtitleText, errorMsg, extraButtons) {
    if (!ctx.el) return;
    renderDrawerContentPreservingFocus(ctx, () => {
      clearChildren(ctx.el);
      ctx.el.appendChild(buildDrawerHeader(titleText, subtitleText, extraButtons || [], ctx.close));
      const body = makeEl('div', 'tg-drawer-body');
      body.appendChild(makeEl('div', 'tg-drawer-error', errorMsg));
      ctx.el.appendChild(body);
    });
  }

  function startPreviewDrawerRequest(ctx, seq, req) {
    ctx.el.className = 'tg-drawer is-open';
    ctx.backdrop.className = 'tg-drawer-backdrop is-open';
    setElementVisible(ctx.el, true);
    setElementVisible(ctx.backdrop, true);

    const focusDrawerContainerIfNeeded = () => {
      const doc = getDoc();
      const deepActive = captureDeepActiveElement(doc);
      if (
        !hasOpenTopNativeDialog(doc) &&
        !hasOpenDevServersModal(doc) &&
        !(ctx.target !== 'modal' && hasOpenPanelOverlay(doc)) &&
        (!deepActive || !isNodeInsideComposed(ctx.el, deepActive))
      ) {
        safeFocusElement(ctx.el);
      }
    };

    try {
      if (req.kind === 'file') {
        const convId = String(req.conversationId || currentConversationId || '').trim();
        const filePath = String(req.filePath || '').trim();
        showDrawerLoading(ctx, req.title || '文件预览', filePath);
        if (!convId || !filePath) {
          showDrawerError(ctx, req.title || '文件预览', filePath, '缺少会话 ID 或文件路径。');
          return;
        }
        void native.callHost('insights.previewFile', {
          conversationId: convId,
          filePath,
          workspaceRoot: req.workspaceRoot || currentWorkspaceRoot || undefined
        }).then((res) => {
          if (!ctx.isOpen() || seq !== ctx.getSeq()) return;
          if (!res || !res.ok) {
            showDrawerError(
              ctx,
              req.title || '文件预览',
              filePath,
              mapPreviewErrorText(res && res.code, res && res.error)
            );
            return;
          }
          renderFilePreviewSuccess(ctx, req, res);
        }).catch((err) => {
          if (!ctx.isOpen() || seq !== ctx.getSeq()) return;
          showDrawerError(ctx, req.title || '文件预览', filePath, String((err && err.message) || '文件预览失败'));
        });
        return;
      }

      if (req.kind === 'agent') {
        const anchorId = String(req.conversationId || currentConversationId || '').trim();
        const targetId = String(req.targetConversationId || '').trim();
        showDrawerLoading(ctx, req.title || '子会话预览', targetId);
        if (!targetId) {
          showDrawerError(ctx, req.title || '子会话预览', '', '缺少目标子会话 ID。');
          return;
        }

        let fleetDone = false;
        let fleetOk = false;
        let fleetRes = null;
        let fleetErr = null;
        let sessionDone = false;
        let sessionOk = false;
        let sessionRes = null;
        let sessionErr = null;
        let lastRenderedKey = '';

        function tryUpdateAgentDrawer() {
          if (!ctx.isOpen() || seq !== ctx.getSeq()) return;
          if (!fleetDone && !sessionDone) return;

          const hasFleetMember = Boolean(
            fleetOk && fleetRes && fleetRes.found && Array.isArray(fleetRes.members) &&
            fleetRes.members.some((m) => m && m.conversationId === targetId)
          );
          const hasSession = Boolean(sessionOk && sessionRes && sessionRes.found);

          if (!hasFleetMember && !hasSession) {
            if (!fleetDone || !sessionDone) {
              return;
            }
            if (!fleetOk && !sessionOk) {
              const jumpBtn = makeEl('button', 'tg-drawer-btn is-primary', '跳转到该会话');
              jumpBtn.type = 'button';
              jumpBtn.setAttribute('data-tg-drawer-action', 'jump-conversation');
              jumpBtn.addEventListener('click', () => {
                closePreviewDrawerInternal({ restoreFocus: false });
                if (ctx.target === 'modal') closeContextModalInternal({ restoreFocus: false });
                navigateToConversation(targetId);
              });
              const errMsg = String(
                (sessionErr && sessionErr.message) ||
                (fleetErr && fleetErr.message) ||
                '加载子会话失败'
              );
              showDrawerError(ctx, req.title || '子会话预览', targetId, errMsg, [jumpBtn]);
              return;
            }
            renderAgentPreviewEmpty(ctx, req, targetId);
            return;
          }

          const renderKey = (hasFleetMember ? 'F' : '') + '|' + (hasSession ? 'S' : '');
          if (renderKey === lastRenderedKey) return;
          lastRenderedKey = renderKey;

          renderAgentPreviewSuccess(
            ctx,
            req,
            targetId,
            anchorId,
            fleetOk ? fleetRes : null,
            sessionOk ? sessionRes : null
          );
        }

        if (anchorId) {
          void native.callHost('insights.fleet', {
            conversationId: anchorId
          }).then((res) => {
            fleetDone = true;
            fleetOk = true;
            fleetRes = res || null;
            tryUpdateAgentDrawer();
          }).catch((err) => {
            fleetDone = true;
            fleetOk = false;
            fleetErr = err;
            tryUpdateAgentDrawer();
          });
        } else {
          fleetDone = true;
        }

        void native.callHost('insights.session', {
          conversationId: targetId,
          granularity: 'turn'
        }).then((res) => {
          sessionDone = true;
          sessionOk = true;
          sessionRes = res || null;
          tryUpdateAgentDrawer();
        }).catch((err) => {
          sessionDone = true;
          sessionOk = false;
          sessionErr = err;
          tryUpdateAgentDrawer();
        });
      }
    } finally {
      focusDrawerContainerIfNeeded();
    }
  }

  function openPreviewDrawer(req, preferredTarget) {
    if (disposed || !req || typeof req !== 'object') return;
    if (copyFeedbackTimer) {
      clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = null;
    }

    const doc = getDoc();
    const capturedTrigger = captureDeepActiveElement(doc);

    const useModalDrawer = preferredTarget === 'modal' || (modalOpen && preferredTarget !== 'overlay');
    if (useModalDrawer && modalDrawerEl && modalDrawerBackdropEl) {
      if (!modalDrawerOpen) {
        modalDrawerReturnFocusEl = (
          capturedTrigger &&
          !isNodeInsideComposed(modalDrawerEl, capturedTrigger)
        )
          ? capturedTrigger
          : null;
      } else if (
        capturedTrigger &&
        !isNodeInsideComposed(modalDrawerEl, capturedTrigger) &&
        isNodeInsideComposed(modalContextPaneEl, capturedTrigger)
      ) {
        modalDrawerReturnFocusEl = capturedTrigger;
      }
      modalDrawerOpen = true;
      const seq = ++modalDrawerReqSeq;
      startPreviewDrawerRequest(getDrawerTargetCtx('modal'), seq, req);
      return;
    }

    if (activeTab === 'chat') {
      if (shouldShowContextTab()) {
        setActiveTab('context');
      } else if (shouldShowFleetTab()) {
        setActiveTab('fleet');
      } else {
        openContextModal();
        if (modalDrawerEl && modalDrawerBackdropEl) {
          modalDrawerReturnFocusEl = null;
          modalDrawerOpen = true;
          const seq = ++modalDrawerReqSeq;
          startPreviewDrawerRequest(getDrawerTargetCtx('modal'), seq, req);
        }
        return;
      }
    } else {
      ensureOverlayShell();
      updateOverlayPlacement();
      if (overlayEl) overlayEl.style.display = 'flex';
    }
    if (!drawerEl || !drawerBackdropEl) return;

    if (!drawerOpen) {
      overlayDrawerReturnFocusEl = (
        capturedTrigger &&
        !isNodeInsideComposed(drawerEl, capturedTrigger)
      )
        ? capturedTrigger
        : null;
    } else if (
      capturedTrigger &&
      !isNodeInsideComposed(drawerEl, capturedTrigger) &&
      isNodeInsideComposed(overlayEl, capturedTrigger)
    ) {
      overlayDrawerReturnFocusEl = capturedTrigger;
    }

    drawerOpen = true;
    const seq = ++drawerReqSeq;
    startPreviewDrawerRequest(getDrawerTargetCtx('overlay'), seq, req);
  }

  function closeOverlayDrawerInternal(opts) {
    const restoreFocus = !(opts && opts.restoreFocus === false);
    const wasOpen = drawerOpen;
    const triggerToRestore = overlayDrawerReturnFocusEl;
    overlayDrawerReturnFocusEl = null;
    drawerReqSeq += 1;
    drawerOpen = false;
    if (copyFeedbackTimer) {
      clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = null;
    }
    if (drawerEl) {
      drawerEl.className = 'tg-drawer';
      setElementVisible(drawerEl, false);
      clearChildren(drawerEl);
    }
    if (drawerBackdropEl) {
      drawerBackdropEl.className = 'tg-drawer-backdrop';
      setElementVisible(drawerBackdropEl, false);
    }
    if (restoreFocus && wasOpen && !disposed && !hasOpenPanelOverlay(getDoc())) {
      restoreFocusSafely(triggerToRestore);
    }
  }

  function closeOverlayDrawer() {
    closeOverlayDrawerInternal({ restoreFocus: true });
  }

  function closeModalPreviewDrawerInternal(opts) {
    const restoreFocus = !(opts && opts.restoreFocus === false);
    const wasOpen = modalDrawerOpen;
    const triggerToRestore = modalDrawerReturnFocusEl;
    modalDrawerReturnFocusEl = null;
    modalDrawerReqSeq += 1;
    modalDrawerOpen = false;
    if (copyFeedbackTimer) {
      clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = null;
    }
    if (modalDrawerEl) {
      modalDrawerEl.className = 'tg-drawer';
      setElementVisible(modalDrawerEl, false);
      clearChildren(modalDrawerEl);
    }
    if (modalDrawerBackdropEl) {
      modalDrawerBackdropEl.className = 'tg-drawer-backdrop';
      setElementVisible(modalDrawerBackdropEl, false);
    }
    if (restoreFocus && wasOpen && !disposed) {
      if (!restoreFocusSafely(triggerToRestore) && modalOpen && modalDialogEl) {
        restoreFocusSafely(modalDialogEl);
      }
    }
  }

  function closeModalPreviewDrawer() {
    closeModalPreviewDrawerInternal({ restoreFocus: true });
  }

  function closePreviewDrawerInternal(opts) {
    closeOverlayDrawerInternal(opts);
    closeModalPreviewDrawerInternal(opts);
  }

  function closePreviewDrawer() {
    closeOverlayDrawer();
    closeModalPreviewDrawer();
  }

  function setActiveTab(tabId) {
    if (disposed) return;
    const nextTab = tabId === 'context' || tabId === 'fleet' ? tabId : 'chat';
    if (nextTab === 'context' && !shouldShowContextTab()) {
      return;
    }
    if (nextTab === 'fleet' && settingsState.fleetTabVisibility === 'hidden') {
      return;
    }
    if (!currentConversationId && nextTab !== 'chat') {
      return;
    }
    if (nextTab !== 'chat' && modalOpen) {
      closeContextModalInternal({ restoreFocus: false });
    }

    activeTab = nextTab;
    renderTabbarState();

    if (activeTab === 'chat') {
      internalDragActive = false;
      detachPlacementResizeObserver();
      if (overlayEl) {
        overlayEl.style.display = 'none';
      }
      return;
    }

    ensureOverlayShell();
    updateOverlayPlacement();
    overlayEl.style.display = 'flex';
    mountOrUpdateActiveView();
  }

  /* ==========================================================================
   * 右侧 Overview 面板常驻轻量 Context 概览卡（.tg-ctx-ovcard）
   * ========================================================================== */

  function unmountOverviewCard() {
    ovCardReqSeq += 1;
    ovCardLoading = false;
    ovCardDirty = false;
    ovCardConvId = '';
    ovCardData = null;
    ovCardError = '';
    if (ovCardThrottleTimer) {
      clearTimeout(ovCardThrottleTimer);
      ovCardThrottleTimer = null;
    }
    if (ovCardEl && typeof ovCardEl.remove === 'function') {
      ovCardEl.remove();
    }
    ovCardEl = null;
    const doc = getDoc();
    if (doc && typeof doc.querySelectorAll === 'function') {
      for (const orphan of queryAllCandidates(doc, '[' + ROOT_ATTR + '="' + OVCARD_ROOT_VALUE + '"]')) {
        if (orphan && typeof orphan.remove === 'function') orphan.remove();
      }
    }
  }

  function scheduleOverviewCardRefresh() {
    if (disposed || !shouldShowOverviewCard() || !ovCardEl || !currentConversationId) return;
    ovCardDirty = true;
    const elapsed = Date.now() - ovCardLastFetchAt;
    if (elapsed >= OVCARD_REFRESH_THROTTLE_MS && !ovCardLoading) {
      ovCardDirty = false;
      void refreshOverviewCard();
      return;
    }
    if (ovCardThrottleTimer) return;
    const delay = Math.max(200, OVCARD_REFRESH_THROTTLE_MS - elapsed);
    ovCardThrottleTimer = setTimeout(() => {
      ovCardThrottleTimer = null;
      if (!disposed && shouldShowOverviewCard() && ovCardEl && ovCardDirty && !ovCardLoading) {
        ovCardDirty = false;
        void refreshOverviewCard();
      }
    }, delay);
    if (ovCardThrottleTimer && typeof ovCardThrottleTimer.unref === 'function') {
      ovCardThrottleTimer.unref();
    }
  }

  function sanitizeOverviewTone(tone) {
    const valid = new Set(['blue', 'cyan', 'emerald', 'slate', 'violet', 'indigo', 'purple', 'amber', 'rose', 'muted', 'soft', 'danger']);
    return valid.has(tone) ? tone : 'slate';
  }

  function renderOverviewCard() {
    if (!ovCardEl) return;
    const doc = getDoc();
    if (!doc) return;
    clearChildren(ovCardEl);
    ovCardEl.className = ovCardFolded ? 'tg-ctx-ovcard tg-ctx-is-folded' : 'tg-ctx-ovcard';

    const data = ovCardData;
    const found = Boolean(data && data.found);
    const hostEstimate = found && Number(data.hostUsedTokens) > 0;
    const usedTokens = found ? Math.max(0, Number(hostEstimate ? data.hostUsedTokens : data.usedTokens || 0)) : 0;
    const maxTokens = found ? Math.max(0, Number(data.maxTokens || 0)) : 0;
    const freeTokens = found
      ? (!hostEstimate && typeof data.freeTokens === 'number' && Number.isFinite(data.freeTokens)
          ? Math.max(0, Math.round(data.freeTokens))
          : (maxTokens > 0 ? Math.max(0, maxTokens - usedTokens) : 0))
      : 0;
    let fillPct = found && !hostEstimate && typeof data.fillPct === 'number' && Number.isFinite(data.fillPct)
      ? Math.min(100, Math.max(0, data.fillPct))
      : null;
    if (fillPct === null && found && maxTokens > 0) {
      fillPct = Math.min(100, Math.max(0, (usedTokens / maxTokens) * 100));
    }
    const unexpectedDrops = found ? Math.max(0, Math.round(Number(data.unexpectedDrops || 0))) : 0;

    // 原生风格分区标题栏（对齐 Overview 内「服务器 / Skills Used」区块）
    const head = makeEl('div', 'tg-ctx-ovcard-head');
    const toggleBtn = makeEl('button', 'tg-ctx-ovcard-toggle');
    toggleBtn.type = 'button';
    toggleBtn.setAttribute('data-tg-ovcard-action', 'toggle');
    toggleBtn.setAttribute('aria-expanded', ovCardFolded ? 'false' : 'true');

    const titleWrap = makeEl('span', 'tg-ctx-ovcard-title-wrap');
    titleWrap.appendChild(makeEl('span', 'tg-ctx-ovcard-title', '上下文'));
    const pctText = fillPct !== null ? Math.round(fillPct) + '%' : '--';
    const pctTone = fillPct !== null && fillPct >= 88
      ? ' tg-ctx-is-danger'
      : (fillPct !== null && fillPct >= 72 ? ' tg-ctx-is-warn' : '');
    titleWrap.appendChild(makeEl('span', 'tg-ctx-ovcard-pct' + pctTone, pctText));
    if (unexpectedDrops > 0) {
      const dropDot = makeEl('span', 'tg-ctx-ovcard-drop-dot');
      const dropTitle = '检测到 ' + unexpectedDrops + ' 次异常掉缓存';
      dropDot.title = dropTitle;
      dropDot.setAttribute('title', dropTitle);
      titleWrap.appendChild(dropDot);
    }
    const chevronWrap = makeEl('span', 'tg-ctx-ovcard-chevron');
    const chevronSvg = makeSvgIcon('chevronRight', 12);
    if (chevronSvg) chevronWrap.appendChild(chevronSvg);
    titleWrap.appendChild(chevronWrap);
    toggleBtn.appendChild(titleWrap);
    toggleBtn.addEventListener('click', () => {
      ovCardFolded = !ovCardFolded;
      writeOvCardFolded(ovCardFolded);
      renderOverviewCard();
    });
    head.appendChild(toggleBtn);

    const headActions = makeEl('div', 'tg-ctx-ovcard-head-actions');
    const refreshBtn = makeEl('button', 'tg-ctx-ovcard-icon-btn');
    refreshBtn.type = 'button';
    refreshBtn.setAttribute('data-tg-ovcard-action', 'refresh');
    refreshBtn.setAttribute('aria-label', '刷新上下文');
    refreshBtn.title = '刷新上下文';
    refreshBtn.setAttribute('title', '刷新上下文');
    const refreshSvg = makeSvgIcon('refresh', 12);
    if (refreshSvg) refreshBtn.appendChild(refreshSvg);
    refreshBtn.addEventListener('click', () => {
      void refreshOverviewCard();
    });
    headActions.appendChild(refreshBtn);

    const expandBtn = makeEl('button', 'tg-ctx-ovcard-icon-btn');
    expandBtn.type = 'button';
    expandBtn.setAttribute('data-tg-ovcard-action', 'expand');
    expandBtn.setAttribute('aria-label', '展开完整上下文视图');
    expandBtn.title = '展开完整视图';
    expandBtn.setAttribute('title', '展开完整视图');
    const expIcon = makeSvgIcon('expand', 12);
    if (expIcon) expandBtn.appendChild(expIcon);
    expandBtn.addEventListener('click', () => {
      if (shouldShowContextTab()) {
        setActiveTab('context');
      } else {
        openContextModal({ fullView: true });
      }
    });
    headActions.appendChild(expandBtn);
    head.appendChild(headActions);
    ovCardEl.appendChild(head);

    const body = makeEl('div', 'tg-ctx-ovcard-body');
    setElementVisible(body, !ovCardFolded, 'flex');

    if (ovCardLoading && !data) {
      body.appendChild(makeEl('div', 'tg-ctx-ovcard-state', '正在加载上下文...'));
    } else if (ovCardError && !data) {
      body.appendChild(makeEl('div', 'tg-ctx-ovcard-state', ovCardError));
    } else if (!found) {
      body.appendChild(makeEl('div', 'tg-ctx-ovcard-state', '暂无当前会话上下文记录'));
    } else {
      const segments = Array.isArray(data.segments)
        ? data.segments.filter((s) => s && s.key !== 'free' && Number(s.tokens) > 0)
        : [];
      const denom = maxTokens > 0 ? Math.max(maxTokens, usedTokens) : Math.max(1, usedTokens);

      // 1. 摘要水位行 + 4px 多段彩色细条
      const meter = makeEl('div', 'tg-ctx-ovcard-meter');
      const meterRow = makeEl('div', 'tg-ctx-ovcard-meter-row');
      const pctDisplay = fillPct !== null
        ? (fillPct >= 10 || Math.abs(fillPct - Math.round(fillPct)) < 0.05
            ? fillPct.toFixed(1).replace(/\.0$/, '')
            : fillPct.toFixed(1)) + '%'
        : '--';
      meterRow.appendChild(makeEl('span', 'tg-ctx-ovcard-meter-label', (hostEstimate ? '宿主估算 ' : '已使用 ') + pctDisplay));
      const ratioText = maxTokens > 0
        ? formatOverviewTokens(usedTokens) + ' / ' + formatOverviewTokens(maxTokens)
        : formatOverviewTokens(usedTokens);
      meterRow.appendChild(makeEl('span', 'tg-ctx-ovcard-meter-val', ratioText));
      meter.appendChild(meterRow);
      if (maxTokens > 0 && data.hostUsedTokens > 0 && data.providerInputTokens != null) {
        const note = makeEl('div', 'tg-ctx-ovcard-meter-val', '供应商输入 ' + formatOverviewTokens(data.providerInputTokens) + (usedTokens >= maxTokens ? ' · 已达宿主输入预算' : ' · 以下为输入构成'));
        note.title = '上限取自宿主输入预算。模型总窗口还可能包含输出预留。下方组成按供应商输入分摊，实际压缩时机由宿主决定。';
        meter.appendChild(note);
      }

      const track = makeEl('div', 'tg-ctx-ovcard-track');
      const segmentTotal = segments.reduce((n, seg) => n + Number(seg.tokens), 0);
      const share = seg => hostEstimate && segmentTotal > 0 ? Number(seg.tokens) * 100 / segmentTotal : Number(seg.sharePct || 0);
      if (segments.length > 0 && denom > 0) {
        for (const seg of segments) {
          const widthPct = Math.min(100, Math.max(hostEstimate ? 0 : 0.6, (Number(seg.tokens) / segmentTotal) * (usedTokens / denom) * 100));
          const segBar = makeEl('span', 'tg-ctx-ovcard-seg tg-ctx-tone-' + sanitizeOverviewTone(seg.tone));
          segBar.style.width = widthPct.toFixed(2) + '%';
          const segTip = String(seg.label || seg.key || '') + '：' + formatOverviewTokens(seg.tokens) +
            ' (' + share(seg).toFixed(1) + '%)';
          segBar.title = segTip;
          segBar.setAttribute('title', segTip);
          track.appendChild(segBar);
        }
      } else {
        const fillTone = fillPct !== null && fillPct >= 88
          ? ' tg-ctx-is-danger'
          : (fillPct !== null && fillPct >= 72 ? ' tg-ctx-is-warn' : '');
        const fill = makeEl('div', 'tg-ctx-ovcard-fill' + fillTone);
        fill.style.width = (fillPct !== null ? Math.min(100, fillPct).toFixed(1) : '0') + '%';
        track.appendChild(fill);
      }
      meter.appendChild(track);
      body.appendChild(meter);

      // 2. 上下文构成明细（色块 + 名称 + Token + 占比，点击直达上下文浏览器）
      if (segments.length > 0) {
        const segGroup = makeEl('div', 'tg-ctx-ovcard-group');
        for (const seg of segments) {
          const rowBtn = makeEl('button', 'tg-ctx-ovcard-seg-row tg-ctx-is-clickable');
          rowBtn.type = 'button';
          rowBtn.setAttribute('data-tg-ovcard-seg', String(seg.key || ''));
          rowBtn.appendChild(makeEl('span', 'tg-ctx-ovcard-swatch tg-ctx-tone-' + sanitizeOverviewTone(seg.tone)));

          const hasDetail = Boolean(
            (typeof seg.detail === 'string' && seg.detail) ||
            (Array.isArray(seg.children) && seg.children.length > 0)
          );
          const lbl = makeEl(
            'span',
            hasDetail ? 'tg-ctx-ovcard-seg-label tg-ctx-has-detail' : 'tg-ctx-ovcard-seg-label',
            String(seg.label || seg.key || '')
          );
          rowBtn.appendChild(lbl);
          rowBtn.appendChild(makeEl('span', 'tg-ctx-ovcard-seg-tokens', formatOverviewTokens(seg.tokens)));
          const shareVal = Number.isFinite(Number(seg.sharePct))
            ? share(seg).toFixed(1) + '%'
            : '--';
          rowBtn.appendChild(makeEl('span', 'tg-ctx-ovcard-seg-pct', shareVal));

          const tipParts = [];
          if (typeof seg.detail === 'string' && seg.detail) tipParts.push(seg.detail);
          if (Array.isArray(seg.children) && seg.children.length > 0) {
            tipParts.push(seg.children.map((c) => c.label + ' ' + formatOverviewTokens(c.tokens)).join(' · '));
          }
          if (tipParts.length > 0) {
            const tip = tipParts.join('\n');
            rowBtn.title = tip;
            rowBtn.setAttribute('title', tip);
          }
          rowBtn.addEventListener('click', () => {
            focusStepInContext(null, 'browser');
          });
          segGroup.appendChild(rowBtn);
        }
        body.appendChild(segGroup);
      }

      // 3. 可用空间与天工补偿指标（缓存命中 / 预估费用 / 异常掉缓存）
      const metaGroup = makeEl('div', 'tg-ctx-ovcard-group');
      const appendMetaRow = (tone, label, valueText, rightText, rightClass) => {
        const row = makeEl('div', 'tg-ctx-ovcard-seg-row');
        row.appendChild(makeEl('span', 'tg-ctx-ovcard-swatch tg-ctx-tone-' + tone));
        row.appendChild(makeEl('span', 'tg-ctx-ovcard-seg-label', label));
        row.appendChild(makeEl('span', 'tg-ctx-ovcard-seg-tokens', valueText));
        row.appendChild(makeEl('span', 'tg-ctx-ovcard-seg-pct' + (rightClass ? ' ' + rightClass : ''), rightText));
        metaGroup.appendChild(row);
      };

      if (maxTokens > 0) {
        const freePct = ((freeTokens / denom) * 100).toFixed(1) + '%';
        appendMetaRow('muted', hostEstimate ? '宿主输入余量' : '可用空间', formatOverviewTokens(freeTokens), freePct, '');
      }
      const cacheVal = typeof data.cacheHitRatePct === 'number' && Number.isFinite(data.cacheHitRatePct)
        ? data.cacheHitRatePct.toFixed(1) + '%'
        : '--';
      appendMetaRow('soft', '缓存命中', cacheVal, '—', 'tg-ctx-is-muted');
      appendMetaRow('soft', '预估费用', formatUsdShort(data.estimatedCostUsd), '—', 'tg-ctx-is-muted');
      if (unexpectedDrops > 0) {
        appendMetaRow('danger', '异常掉缓存', unexpectedDrops + ' 次', '异常', 'tg-ctx-is-danger');
      }
      body.appendChild(metaGroup);

      // 4. 原生 `>` 语义快捷行：工具 -> browser，命令 -> commands，技能 -> events，子代理 -> 编队 Tab
      const counts = data.counts && typeof data.counts === 'object' ? data.counts : {};
      const subCount = Math.max(0, Math.round(Number(counts.subagents || 0)));
      const subDisabled = settingsState.fleetTabVisibility === 'hidden' ||
        (settingsState.fleetTabVisibility === 'when-children' && subCount <= 0 && effectiveFleetMemberCount() <= 1);
      const subDisabledTitle = settingsState.fleetTabVisibility === 'hidden'
        ? '当前已隐藏编队视图'
        : (subDisabled ? '当前会话暂无子代理' : '');
      const quickList = makeEl('div', 'tg-ctx-ovcard-quick');
      const quickDefs = [
        {
          key: 'tools',
          label: '工具',
          count: Math.max(0, Math.round(Number(counts.tools || 0))),
          onClick: () => focusStepInContext(null, 'browser')
        },
        {
          key: 'commands',
          label: '命令',
          count: Math.max(0, Math.round(Number(counts.commands || 0))),
          onClick: () => focusStepInContext(null, 'commands')
        },
        {
          key: 'skills',
          label: '技能',
          count: Math.max(0, Math.round(Number(counts.skills || 0))),
          onClick: () => focusStepInContext(null, 'events')
        },
        {
          key: 'subagents',
          label: '子代理',
          count: subCount,
          disabled: subDisabled,
          title: subDisabledTitle,
          onClick: () => {
            if (subDisabled) return;
            if (subCount > 0) {
              badgeState.rpcFleetMemberCount = Math.max(badgeState.rpcFleetMemberCount, 1 + subCount);
            }
            if (!shouldShowFleetTab()) return;
            setActiveTab('fleet');
          }
        }
      ];
      for (const q of quickDefs) {
        const btn = makeEl('button', 'tg-ctx-ovcard-quick-btn');
        btn.type = 'button';
        btn.setAttribute('data-tg-ovcard-jump', q.key);
        if (q.disabled) {
          btn.disabled = true;
          btn.setAttribute('disabled', '');
        }
        if (q.title) {
          btn.title = q.title;
          btn.setAttribute('title', q.title);
        }
        const left = makeEl('span', 'tg-ctx-ovcard-quick-left');
        const arrowWrap = makeEl('span', 'tg-ctx-ovcard-quick-arrow');
        const arrowSvg = makeSvgIcon('chevronRight', 11);
        if (arrowSvg) arrowWrap.appendChild(arrowSvg);
        left.appendChild(arrowWrap);
        left.appendChild(makeEl('span', 'tg-ctx-ovcard-quick-label', q.label));
        btn.appendChild(left);
        btn.appendChild(makeEl('span', 'tg-ctx-ovcard-quick-count', String(q.count)));
        btn.addEventListener('click', q.onClick);
        quickList.appendChild(btn);
      }
      body.appendChild(quickList);
    }

    ovCardEl.appendChild(body);
  }

  function refreshOverviewCard() {
    if (disposed || !shouldShowOverviewCard() || !currentConversationId) {
      return Promise.resolve();
    }
    const targetConv = currentConversationId;
    const seq = ++ovCardReqSeq;
    ovCardLoading = true;
    ovCardError = '';
    ovCardLastFetchAt = Date.now();
    if (!ovCardData) {
      renderOverviewCard();
    }
    return native.callHost('insights.sessionOverviewCard', {
      conversationId: targetConv
    }).then((res) => {
      if (seq !== ovCardReqSeq) {
        return;
      }
      if (disposed || targetConv !== currentConversationId || !shouldShowOverviewCard()) {
        ovCardLoading = false;
        return;
      }
      ovCardLoading = false;
      ovCardError = '';
      ovCardData = res || null;
      if (res && res.found) {
        const subCount = Math.max(0, Math.round(Number((res.counts && res.counts.subagents) || 0)));
        const badgePatch = {
          conversationId: targetConv,
          ctxFillPct: res.fillPct,
          cacheHitRatePct: res.cacheHitRatePct,
          hasUnexpectedDrop: Number(res.unexpectedDrops || 0) > 0
        };
        if (subCount > 0) {
          badgePatch.fleetMemberCount = Math.max(badgeState.rpcFleetMemberCount, 1 + subCount);
        }
        handleBadgeUpdate(badgePatch);
      }
      renderOverviewCard();
      if (ovCardDirty) {
        ovCardDirty = false;
        void refreshOverviewCard();
      }
    }).catch((err) => {
      if (seq !== ovCardReqSeq) {
        return;
      }
      if (disposed || targetConv !== currentConversationId || !shouldShowOverviewCard()) {
        ovCardLoading = false;
        return;
      }
      ovCardLoading = false;
      ovCardError = String((err && err.message) || '加载上下文概览失败');
      renderOverviewCard();
    });
  }

  function syncOverviewCard(doc, focusedOverview) {
    if (!doc || !settingsState.enabled || !currentConversationId || !shouldShowOverviewCard() || !focusedOverview) {
      unmountOverviewCard();
      return;
    }

    if (!ovCardEl) {
      const existing = typeof focusedOverview.querySelector === 'function'
        ? focusedOverview.querySelector('[' + ROOT_ATTR + '="' + OVCARD_ROOT_VALUE + '"]')
        : null;
      if (existing) {
        ovCardEl = existing;
      } else {
        ovCardEl = doc.createElement('section');
        ovCardEl.className = ovCardFolded ? 'tg-ctx-ovcard tg-ctx-is-folded' : 'tg-ctx-ovcard';
        ovCardEl.setAttribute(ROOT_ATTR, OVCARD_ROOT_VALUE);
        ovCardEl.setAttribute('data-testid', 'tg-ctx-ovcard');
      }
    }

    // 清理其他分屏残留的孤立概览卡
    for (const orphan of queryAllCandidates(doc, '[' + ROOT_ATTR + '="' + OVCARD_ROOT_VALUE + '"]')) {
      if (orphan !== ovCardEl && typeof orphan.remove === 'function') {
        orphan.remove();
      }
    }

    // 幂等插入至 dev-servers 之前（或 overview-panel 末尾），严禁挤占首位的降级 Tab 栏或原有兄弟节点顺序
    const directChildren = focusedOverview.children && typeof focusedOverview.children.length === 'number'
      ? Array.from(focusedOverview.children)
      : [];
    const devServersChild = directChildren.find(
      (c) => c && typeof c.getAttribute === 'function' && c.getAttribute(ROOT_ATTR) === 'dev-servers'
    ) || null;

    if (ovCardEl.parentNode !== focusedOverview) {
      if (devServersChild) {
        focusedOverview.insertBefore(ovCardEl, devServersChild);
      } else {
        focusedOverview.appendChild(ovCardEl);
      }
    } else if (devServersChild && ovCardEl.nextSibling !== devServersChild) {
      focusedOverview.insertBefore(ovCardEl, devServersChild);
    }

    if (ovCardConvId !== currentConversationId) {
      ovCardConvId = currentConversationId;
      ovCardData = null;
      ovCardError = '';
      ovCardDirty = false;
      renderOverviewCard();
      void refreshOverviewCard();
    } else if (ovCardDirty || (!ovCardData && !ovCardLoading && !ovCardError)) {
      ovCardDirty = false;
      void refreshOverviewCard();
    } else if (!ovCardEl.firstChild) {
      renderOverviewCard();
    }
  }

  /* ==========================================================================
   * 聊天流助手回复「直跳 Context」按钮（Context Jump）
   * ========================================================================== */

  function readStepIndexFromNodeFiber(el) {
    try {
      let fiber = getReactFiber(el);
      let hops = 0;
      while (fiber && hops < 12) {
        const props = fiber.memoizedProps;
        if (props && typeof props === 'object') {
          const candidates = [
            props.stepIndex,
            props.step_index,
            props.step && typeof props.step === 'object' ? props.step.stepIndex : undefined,
            props.step && typeof props.step === 'object' ? props.step.step_index : undefined
          ];
          if (hops === 0) {
            candidates.push(props.index);
          }
          for (const raw of candidates) {
            if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) {
              return raw;
            }
            if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) {
              return Number(raw.trim());
            }
          }
        }
        fiber = fiber.return;
        hops += 1;
      }
    } catch {
      return null;
    }
    return null;
  }

  function listFocusedAgentResponses(chatRoot, focusedOverview) {
    if (!chatRoot) return [];
    const list = queryAllCandidates(chatRoot, '[data-testid="agent-response"]');
    return list.filter((node) => (
      node &&
      (!overlayEl || !isDescendantOrSelf(overlayEl, node)) &&
      (!modalHostEl || !isDescendantOrSelf(modalHostEl, node)) &&
      (!focusedOverview || !isDescendantOrSelf(focusedOverview, node))
    ));
  }

  const ACTION_EXCLUDED_SELECTOR =
    '[data-testid="user-input-step"],[data-markdown-root],[data-tiangong-root],.surface-composer-card';
  const ACTION_BOUNDARY_SELECTOR =
    '[data-markdown-root],[data-testid="agent-response"],[data-testid="user-input-step"],[data-testid="worked-for-collapsible"]';
  const RESPONSE_TIMESTAMP_RE =
    /^(?:just now|now|moments? ago|a few seconds? ago|\d+\s*[smhdwy]\s*ago|\d+\s*(?:sec|secs|second|seconds|min|mins|minute|minutes|hr|hrs|hour|hours|day|days|wk|wks|week|weeks|mo|mos|month|months|yr|yrs|year|years)\s*ago|刚刚|\d+\s*(?:秒|分钟|分鐘|小时|小時|天|周|週|个月|個月|年)前|\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?)$/i;

  function safeGetComputedStyle(el) {
    if (!el) return null;
    if (typeof getComputedStyle === 'function') {
      try {
        return getComputedStyle(el);
      } catch {
        // 降级读取内联 style
      }
    }
    return el.style && typeof el.style === 'object' ? el.style : null;
  }

  function getNextElementSibling(el) {
    if (!el) return null;
    if ('nextElementSibling' in el) return el.nextElementSibling || null;
    let sib = el.nextSibling || null;
    while (sib && sib.nodeType !== 1) {
      sib = sib.nextSibling || null;
    }
    return sib;
  }

  function getLastChildNode(host) {
    if (!host) return null;
    if ('lastChild' in host) return host.lastChild || null;
    const list = host.children;
    if (list && list.length > 0) return list[list.length - 1] || null;
    return null;
  }

  function safeMatches(el, selector) {
    if (!el || !selector) return false;
    if (typeof el.matches === 'function') {
      try {
        return el.matches(selector);
      } catch {
        return false;
      }
    }
    if (typeof el.matchesSelector === 'function') {
      try {
        return String(selector)
          .split(',')
          .some((part) => part.trim() && el.matchesSelector(part.trim()));
      } catch {
        return false;
      }
    }
    return false;
  }

  function safeClosest(el, selector) {
    if (!el || typeof el.closest !== 'function') return null;
    try {
      return el.closest(selector);
    } catch {
      return null;
    }
  }

  function isElementInsideExcludedActionArea(el, respNode) {
    if (!el) return true;
    if (safeClosest(el, ACTION_EXCLUDED_SELECTOR)) return true;
    const owner = safeClosest(el, '[data-testid="agent-response"]');
    return Boolean(owner && owner !== respNode);
  }

  function rankResponseActionLabel(raw, allowIconName) {
    const s = String(raw || '').trim();
    if (!s) return 0;
    if (
      /^(?:Bad response|Good response|Thumbs up|Thumbs down|Fork Conversation|Fork|无帮助|有帮助|無幫助|有幫助|赞|踩|分叉对话|从此处分叉)$/i.test(s) ||
      (allowIconName && /^(?:thumb_down|thumb_up|thumbs-up|thumbs-down|call_split|git-fork|fork_right)$/i.test(s))
    ) {
      return 2;
    }
    if (
      /^(?:Copy|Copy message|Copy response|复制|複製|复制消息)$/i.test(s) ||
      (allowIconName && /^content_copy$/i.test(s))
    ) {
      return 1;
    }
    return 0;
  }

  function getResponseActionButtonRank(doc, btn) {
    if (!btn || typeof btn.getAttribute !== 'function') return 0;
    let best = 0;
    for (const attr of ['aria-label', 'title', 'data-tooltip-content']) {
      best = Math.max(best, rankResponseActionLabel(btn.getAttribute(attr), false));
      if (best === 2) return 2;
    }
    const parent = btn.parentElement || btn.parentNode;
    const tipId = btn.getAttribute('data-tooltip-id') ||
      (parent && typeof parent.getAttribute === 'function' && parent.getAttribute('data-tooltip-id') ? parent.getAttribute('data-tooltip-id') : '');
    if (tipId && doc && typeof doc.getElementById === 'function') {
      const tipEl = doc.getElementById(tipId);
      if (tipEl) {
        best = Math.max(best, rankResponseActionLabel(tipEl.textContent, false));
        if (best === 2) return 2;
      }
    }
    best = Math.max(best, rankResponseActionLabel(btn.textContent, true));
    if (best === 2) return 2;
    for (const child of queryAllCandidates(btn, 'span,i')) {
      best = Math.max(best, rankResponseActionLabel(child.textContent, true));
      if (best === 2) return 2;
    }
    const rootFiber = getReactFiber(btn);
    for (let f = rootFiber, hops = 0; f && hops < 4 && best < 2; f = f.return, hops += 1) {
      const m = f.memoizedProps;
      if (m && typeof m === 'object') {
        best = Math.max(
          best,
          rankResponseActionLabel(m.tooltip, false),
          rankResponseActionLabel(m['aria-label'], false),
          rankResponseActionLabel(m.title, false),
          rankResponseActionLabel(m.name, true)
        );
      }
    }
    return best;
  }

  function isResponseTimestampNode(el) {
    if (!el || el.nodeType !== 1) return false;
    if (typeof el.getAttribute === 'function' && el.getAttribute(ROOT_ATTR)) return false;
    const tag = String(el.tagName || '').toLowerCase();
    if (tag === 'time' || (typeof el.hasAttribute === 'function' && el.hasAttribute('datetime'))) {
      return true;
    }
    if (tag === 'button' || (typeof el.getAttribute === 'function' && el.getAttribute('role') === 'button')) {
      return false;
    }
    if (typeof el.querySelector === 'function' && el.querySelector('button,[role="button"]')) {
      return false;
    }
    const txt = String(el.textContent || '').trim();
    if (!txt || txt.length > 36) return false;
    return RESPONSE_TIMESTAMP_RE.test(txt);
  }

  function unwrapResponseActionRow(doc, anchorBtn) {
    const countNativeBtns = (el) => queryAllCandidates(el, 'button,[role="button"]').filter(
      (b) => !safeClosest(b, '[data-tiangong-root]')
    ).length;
    let cur = anchorBtn.parentElement || anchorBtn.parentNode || null;
    for (let hops = 0; hops < 3 && cur && (cur.parentElement || cur.parentNode); hops += 1) {
      if (countNativeBtns(cur) >= 2) break;
      const outer = cur.parentElement || cur.parentNode;
      if (
        !outer ||
        outer === doc.body ||
        outer === doc.documentElement ||
        safeMatches(outer, ACTION_BOUNDARY_SELECTOR) ||
        (typeof outer.querySelector === 'function' && outer.querySelector(ACTION_BOUNDARY_SELECTOR))
      ) {
        break;
      }
      const n = countNativeBtns(outer);
      if (n >= 2) return outer;
      if (n === 1) {
        cur = outer;
      } else {
        break;
      }
    }
    return cur;
  }

  function isHorizontalFlexElement(el) {
    const cs = safeGetComputedStyle(el);
    if (!cs) return false;
    const display = String(cs.display || '').toLowerCase();
    if (!display.includes('flex')) return false;
    const dir = String(cs.flexDirection || 'row').toLowerCase();
    return !dir.startsWith('column');
  }

  function hasInlineTimestampSiblingAfter(actionRow) {
    let sib = getNextElementSibling(actionRow);
    while (sib) {
      if (typeof sib.getAttribute === 'function' && sib.getAttribute(ROOT_ATTR) === JUMP_ROOT_VALUE) {
        sib = getNextElementSibling(sib);
        continue;
      }
      if (isResponseTimestampNode(sib)) return true;
      sib = getNextElementSibling(sib);
    }
    return false;
  }

  function findResponseActionRowForNode(doc, respNode, chatRoot) {
    if (!doc || !respNode) return null;
    const isTurnBox = (el) => {
      if (!el || el === doc.body || el === doc.documentElement || el === chatRoot) return false;
      if (safeMatches(el, '[data-testid="conversation-view"],[data-testid="message-list"],[data-testid="chat-main-pane"],.surface-composer-card')) {
        return false;
      }
      if (
        typeof el.querySelector === 'function' &&
        el.querySelector('[data-testid="agent-input-box"],.surface-composer-card,[data-testid="model-selector-trigger"]')
      ) {
        return false;
      }
      return true;
    };

    const containers = [];
    for (
      let el = respNode.parentElement || respNode.parentNode;
      isTurnBox(el) && queryAllCandidates(el, '[data-testid="agent-response"]').length === 1;
      el = el.parentElement || el.parentNode
    ) {
      containers.push(el);
    }
    containers.push(respNode);

    // 额外兼容操作栏紧跟在 agent-response 后的平铺兄弟结构
    let sib = getNextElementSibling(respNode);
    for (let steps = 0; sib && steps < 2; steps += 1, sib = getNextElementSibling(sib)) {
      if (safeMatches(sib, '[data-testid="agent-response"],[data-testid="user-input-step"],.surface-composer-card')) {
        break;
      }
      if (typeof sib.querySelector === 'function' && sib.querySelector('[data-testid="agent-response"],[data-testid="user-input-step"]')) {
        break;
      }
      containers.push(sib);
    }

    let copyCandidate = null;
    for (const box of containers) {
      const explicitToolbars = queryAllCandidates(box, '[data-testid="cascade-system-message-toolbar"]').filter(
        (tb) => !isElementInsideExcludedActionArea(tb, respNode)
      );
      if (explicitToolbars.length > 0) {
        return explicitToolbars[explicitToolbars.length - 1];
      }
      const btns = queryAllCandidates(box, 'button,[role="button"]').filter(
        (b) => !isElementInsideExcludedActionArea(b, respNode)
      );
      for (const btn of btns) {
        const rank = getResponseActionButtonRank(doc, btn);
        if (rank === 2) {
          return unwrapResponseActionRow(doc, btn);
        }
        if (rank === 1 && !copyCandidate) {
          copyCandidate = btn;
        }
      }
    }
    return copyCandidate ? unwrapResponseActionRow(doc, copyCandidate) : null;
  }

  function resolveResponseJumpMount(doc, respNode, chatRoot, anyActionRowFound, precomputedActionRow) {
    const actionRow = precomputedActionRow !== undefined
      ? precomputedActionRow
      : findResponseActionRowForNode(doc, respNode, chatRoot);
    if (actionRow) {
      let host = actionRow;
      const parent = actionRow.parentElement || actionRow.parentNode;
      const canPromoteToParent = Boolean(
        parent &&
        parent !== doc.body &&
        parent !== doc.documentElement &&
        parent !== chatRoot &&
        parent !== respNode &&
        !safeMatches(parent, ACTION_BOUNDARY_SELECTOR) &&
        !(typeof parent.querySelector === 'function' && parent.querySelector(ACTION_BOUNDARY_SELECTOR))
      );
      if (canPromoteToParent) {
        const hasTimestampAfter = hasInlineTimestampSiblingAfter(actionRow);
        const hasAnySiblingAfter = Boolean(getNextElementSibling(actionRow));
        if (hasTimestampAfter || (hasAnySiblingAfter && isHorizontalFlexElement(parent))) {
          host = parent;
        }
      }

      // 优先放在该行最后一个时间节点之后，若无明确时间节点则直接追加在操作行末尾
      const children = Array.from(host.children || []);
      let lastTimestampEl = null;
      for (const child of children) {
        if (typeof child.getAttribute === 'function' && child.getAttribute(ROOT_ATTR) === JUMP_ROOT_VALUE) {
          continue;
        }
        if (isResponseTimestampNode(child)) {
          lastTimestampEl = child;
        }
      }
      if (lastTimestampEl) {
        return { host, afterNode: lastTimestampEl, before: lastTimestampEl.nextSibling || null, mode: 'action-row' };
      }
      return { host, afterNode: null, before: null, mode: 'action-row' };
    }

    // 真实宿主 DOM 中回复正在流式输出时尚未渲染操作栏，此时暂不强插正文下方
    const isRichHostResponse = Boolean(
      anyActionRowFound ||
      (typeof respNode.querySelector === 'function' &&
        respNode.querySelector('[data-markdown-root],[data-testid="planner-response-text"],[data-testid="worked-for-collapsible"]'))
    );
    if (isRichHostResponse) {
      return null;
    }
    return { host: respNode, afterNode: null, before: null, mode: 'fallback' };
  }

  function insertNodeIdempotently(host, node, afterNode, beforeNode) {
    if (!host || !node) return;
    if (afterNode) {
      if (node.parentNode === host && afterNode.nextSibling === node) return;
      const targetBefore = afterNode.nextSibling === node ? node.nextSibling : afterNode.nextSibling;
      if (typeof host.insertBefore === 'function') {
        host.insertBefore(node, targetBefore || null);
      } else {
        host.appendChild(node);
      }
      return;
    }
    if (beforeNode && beforeNode !== node && beforeNode.parentNode === host) {
      if (node.parentNode === host && node.nextSibling === beforeNode) return;
      if (typeof host.insertBefore === 'function') {
        host.insertBefore(node, beforeNode);
      } else {
        host.appendChild(node);
      }
      return;
    }
    if (node.parentNode === host && getLastChildNode(host) === node) return;
    host.appendChild(node);
  }

  function cleanupContextJumpButtons(doc) {
    for (const btn of mountedJumpButtons) {
      if (btn && typeof btn.remove === 'function') {
        btn.remove();
      }
    }
    mountedJumpButtons.clear();
    if (doc) {
      for (const orphan of queryAllCandidates(doc, '[' + ROOT_ATTR + '="' + JUMP_ROOT_VALUE + '"]')) {
        if (orphan && typeof orphan.remove === 'function') {
          orphan.remove();
        }
      }
    }
  }

  function syncContextJumpButtons(doc, focusedChatContainer, focusedOverview) {
    if (!doc || !settingsState.enabled || !currentConversationId || !shouldShowContextJump() || !focusedChatContainer) {
      cleanupContextJumpButtons(doc);
      return;
    }

    const responses = listFocusedAgentResponses(focusedChatContainer, focusedOverview);
    const activeButtons = new Set();

    // 先检查该会话是否已出现原生操作栏，用以区分「正在流式输出」与「极简 DOM 兜底」
    const precomputedRows = responses.map((respNode) => findResponseActionRowForNode(doc, respNode, focusedChatContainer));
    const anyActionRowFound = precomputedRows.some(Boolean);

    for (let idx = 0; idx < responses.length; idx++) {
      const respNode = responses[idx];
      const mount = resolveResponseJumpMount(doc, respNode, focusedChatContainer, anyActionRowFound, precomputedRows[idx]);
      let btn = jumpButtonByResponse.get(respNode) || null;
      if (!mount || !mount.host) {
        if (btn && typeof btn.remove === 'function') {
          btn.remove();
          mountedJumpButtons.delete(btn);
        }
        continue;
      }

      if (!btn) {
        btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'tg-ctx-jump-btn';
        btn.setAttribute(ROOT_ATTR, JUMP_ROOT_VALUE);
        btn.setAttribute('data-tg-ctx-jump', '1');
        btn.setAttribute('aria-label', '在上下文视图中定位该回复');
        const jumpTitle = '在上下文视图中定位该回复';
        btn.title = jumpTitle;
        btn.setAttribute('title', jumpTitle);

        const iconWrap = makeEl('span', 'tg-ctx-jump-icon');
        const iconSvg = makeSvgIcon('context', 13);
        if (iconSvg) iconWrap.appendChild(iconSvg);
        btn.appendChild(iconWrap);

        btn.addEventListener('click', (ev) => {
          if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          const fiberStep = readStepIndexFromNodeFiber(respNode);
          if (fiberStep !== null) {
            focusStepInContext(fiberStep, 'browser');
            return;
          }
          const curList = listFocusedAgentResponses(focusedChatContainer, focusedOverview);
          const curIdx = curList.indexOf(respNode);
          const ordinal = curIdx >= 0 ? curIdx : idx;
          focusStepInContext(-(ordinal + 1), 'browser');
        });

        jumpButtonByResponse.set(respNode, btn);
      }

      insertNodeIdempotently(mount.host, btn, mount.afterNode, mount.before);
      activeButtons.add(btn);
      mountedJumpButtons.add(btn);
    }

    for (const btn of Array.from(mountedJumpButtons)) {
      if (!activeButtons.has(btn) || !isNodeConnected(btn)) {
        if (btn && typeof btn.remove === 'function') btn.remove();
        mountedJumpButtons.delete(btn);
      }
    }
    for (const orphan of queryAllCandidates(doc, '[' + ROOT_ATTR + '="' + JUMP_ROOT_VALUE + '"]')) {
      if (!activeButtons.has(orphan) && typeof orphan.remove === 'function') {
        orphan.remove();
      }
    }
  }

  /* ==========================================================================
   * 输入框模型选择同行触发按钮与居中 ContextModal 浮层
   * ========================================================================== */

  function unmountModalTrigger() {
    if (modalTriggerEl && typeof modalTriggerEl.remove === 'function') {
      modalTriggerEl.remove();
    }
    modalTriggerEl = null;
    const doc = getDoc();
    if (doc) {
      for (const orphan of queryAllCandidates(doc, '[' + ROOT_ATTR + '="' + MODAL_TRIGGER_ROOT_VALUE + '"]')) {
        if (orphan && typeof orphan.remove === 'function') orphan.remove();
      }
    }
  }

  function findComposerCardForFocusedPane(doc, focusedChatContainer, focusedHost, focusedOverview) {
    if (!doc) return null;
    const filterFn = (el) => (
      el &&
      (!overlayEl || !isDescendantOrSelf(overlayEl, el)) &&
      (!modalHostEl || !isDescendantOrSelf(modalHostEl, el)) &&
      (!focusedOverview || !isDescendantOrSelf(focusedOverview, el))
    );
    if (focusedChatContainer) {
      const inChat = queryAllCandidates(focusedChatContainer, '.surface-composer-card').filter(filterFn);
      if (inChat.length > 0) return inChat[0];
    }
    if (focusedHost) {
      const inHost = queryAllCandidates(focusedHost, '.surface-composer-card').filter(filterFn);
      if (inHost.length > 0) return inHost[0];
    }
    if (!hasSplitPanes(doc)) {
      const globalCards = queryAllCandidates(doc, '.surface-composer-card').filter(filterFn);
      return globalCards[0] || null;
    }
    return null;
  }

  function resolveComposerTriggerMount(composerCard) {
    if (!composerCard) return null;
    const modelTrigger = typeof composerCard.querySelector === 'function'
      ? composerCard.querySelector('[data-testid="model-selector-trigger"]')
      : null;
    if (modelTrigger && (modelTrigger.parentElement || modelTrigger.parentNode)) {
      let anchor = modelTrigger;
      let matchedFlexHost = null;
      for (let hops = 0; hops < 4; hops += 1) {
        const parent = anchor.parentElement || anchor.parentNode;
        if (!parent || parent === composerCard) break;
        const cs = safeGetComputedStyle(parent);
        const disp = String(cs?.display || '').toLowerCase();
        const dir = String(cs?.flexDirection || 'row').toLowerCase();
        if (!disp) {
          // 无计算样式（如精简测试环境）：直接锚定 modelTrigger 所在父容器
          matchedFlexHost = parent;
          break;
        }
        if (disp.includes('flex') && !dir.startsWith('column')) {
          matchedFlexHost = parent;
          break;
        }
        anchor = parent;
      }
      if (matchedFlexHost) {
        return { host: matchedFlexHost, afterNode: anchor, before: anchor.nextSibling || null };
      }
      const directParent = modelTrigger.parentElement || modelTrigger.parentNode;
      if (directParent) {
        return { host: directParent, afterNode: modelTrigger, before: modelTrigger.nextSibling || null };
      }
    }

    // 无模型选择器时（如子代理输入框）：优先寻找底栏中含原生按钮的横向工具行
    const cardChildren = Array.from(composerCard.children || []);
    for (let i = cardChildren.length - 1; i >= 0; i -= 1) {
      const row = cardChildren[i];
      if (!row || row.nodeType !== 1) continue;
      if (typeof row.getAttribute === 'function' && row.getAttribute(ROOT_ATTR)) continue;
      if (typeof row.querySelector === 'function' && row.querySelector('[contenteditable="true"],textarea,[aria-label="Message input"]')) {
        continue;
      }
      if (typeof row.querySelector === 'function' && row.querySelector('button,[role="button"]')) {
        const firstGroup = Array.from(row.children || []).find(
          (c) => c && c.nodeType === 1 && !(typeof c.getAttribute === 'function' && c.getAttribute(ROOT_ATTR))
        );
        return { host: firstGroup || row, afterNode: null, before: null };
      }
    }
    return { host: composerCard, afterNode: null, before: null };
  }

  function syncModalTrigger(doc, focusedChatContainer, focusedHost, focusedOverview) {
    if (!doc || !settingsState.enabled || !currentConversationId || !shouldShowModalTrigger()) {
      unmountModalTrigger();
      return;
    }
    const composerCard = findComposerCardForFocusedPane(doc, focusedChatContainer, focusedHost, focusedOverview);
    if (!composerCard) {
      unmountModalTrigger();
      return;
    }
    const mount = resolveComposerTriggerMount(composerCard);
    if (!mount || !mount.host) {
      unmountModalTrigger();
      return;
    }

    const triggerTitle = '打开上下文快捷视图 (' + settingsState.contextModalShortcut + ')';
    if (!modalTriggerEl) {
      const existing = typeof composerCard.querySelector === 'function'
        ? composerCard.querySelector('[' + ROOT_ATTR + '="' + MODAL_TRIGGER_ROOT_VALUE + '"]')
        : null;
      if (existing && typeof existing.remove === 'function') {
        existing.remove();
      }
      modalTriggerEl = doc.createElement('button');
      modalTriggerEl.type = 'button';
      modalTriggerEl.className = 'tg-ctx-modal-trigger';
      modalTriggerEl.setAttribute(ROOT_ATTR, MODAL_TRIGGER_ROOT_VALUE);
      modalTriggerEl.setAttribute('data-tg-ctx-modal-trigger', '1');
      modalTriggerEl.setAttribute('aria-label', '打开上下文快捷视图');
      const iconSvg = makeSvgIcon('context', 13);
      if (iconSvg) modalTriggerEl.appendChild(iconSvg);
      modalTriggerEl.addEventListener('click', (ev) => {
        if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
        if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
        openContextModal();
      });
    }

    if (modalTriggerEl.title !== triggerTitle) {
      modalTriggerEl.title = triggerTitle;
      modalTriggerEl.setAttribute('title', triggerTitle);
    }

    for (const orphan of queryAllCandidates(doc, '[' + ROOT_ATTR + '="' + MODAL_TRIGGER_ROOT_VALUE + '"]')) {
      if (orphan !== modalTriggerEl && typeof orphan.remove === 'function') {
        orphan.remove();
      }
    }

    insertNodeIdempotently(mount.host, modalTriggerEl, mount.afterNode, mount.before);
  }

  function closeContextModalInternal(opts) {
    const restoreFocus = !(opts && opts.restoreFocus === false);
    const wasOpen = modalOpen;
    const triggerToRestore = modalReturnFocusEl;
    modalReturnFocusEl = null;
    modalDrawerReturnFocusEl = null;
    closeModalPreviewDrawerInternal({ restoreFocus: false });
    modalOpen = false;
    modalFullView = false;
    if (modalContextHandle) {
      const h = modalContextHandle;
      modalContextHandle = null;
      try {
        h.unmount();
      } catch {
        // 忽略浮层视图卸载异常
      }
    }
    if (modalHostEl && typeof modalHostEl.remove === 'function') {
      modalHostEl.remove();
    }
    modalHostEl = null;
    modalShadowRoot = null;
    modalBackdropEl = null;
    modalDialogEl = null;
    modalShortcutEl = null;
    modalOpenTabBtn = null;
    modalContextPaneEl = null;
    modalDrawerBackdropEl = null;
    modalDrawerEl = null;
    const doc = getDoc();
    if (doc) {
      for (const orphan of queryAllCandidates(doc, '[' + ROOT_ATTR + '="' + MODAL_ROOT_VALUE + '"]')) {
        if (orphan && typeof orphan.remove === 'function') orphan.remove();
      }
    }
    if (restoreFocus && wasOpen && !disposed) {
      restoreFocusSafely(triggerToRestore);
    }
  }

  function closeContextModal() {
    closeContextModalInternal({ restoreFocus: true });
  }

  function openContextModal(opts) {
    if (disposed || !settingsState.enabled || !currentConversationId || currentIsCloudRemote) return;
    const doc = getDoc();
    if (!doc) return;
    const mountParent = doc.body || doc.documentElement;
    if (!mountParent) return;
    const wantFull = Boolean(opts && opts.fullView);

    if (modalOpen && modalHostEl && isNodeConnected(modalHostEl) && modalContextHandle && modalFullView === wantFull) {
      syncOverlayTheme();
      if (modalShortcutEl) modalShortcutEl.textContent = settingsState.contextModalShortcut;
      if (modalOpenTabBtn) setElementVisible(modalOpenTabBtn, shouldShowContextTab(), 'inline-flex');
      return;
    }

    let capturedTrigger = null;
    if (modalOpen) {
      capturedTrigger = modalReturnFocusEl;
      closeContextModalInternal({ restoreFocus: false });
    } else {
      const rawActive = captureDeepActiveElement(doc);
      capturedTrigger = rawActive && !isInsideContextModal(rawActive) ? rawActive : null;
      closeContextModalInternal({ restoreFocus: false });
    }
    modalReturnFocusEl = capturedTrigger;
    modalFullView = wantFull;

    modalHostEl = doc.createElement('div');
    modalHostEl.className = 'tg-ctx-modal-host';
    modalHostEl.setAttribute(ROOT_ATTR, MODAL_ROOT_VALUE);
    modalHostEl.setAttribute('data-testid', 'tg-ctx-modal-host');
    modalHostEl.setAttribute('data-theme', detectHostTheme());

    modalShadowRoot = typeof modalHostEl.attachShadow === 'function'
      ? modalHostEl.attachShadow({ mode: 'open' })
      : modalHostEl;

    const shadowStyle = doc.createElement('style');
    shadowStyle.textContent = SESSION_VIEWS_CSS || FALLBACK_SHADOW_CSS;
    modalShadowRoot.appendChild(shadowStyle);

    modalBackdropEl = makeEl('div', 'tg-ctx-modal-backdrop');
    modalBackdropEl.addEventListener('click', (ev) => {
      if (ev && ev.target === modalBackdropEl) {
        closeContextModal();
      }
    });

    modalDialogEl = makeEl(
      'div',
      wantFull ? 'tg-ctx-modal-dialog' : 'tg-ctx-modal-dialog tg-ctx-modal-compact'
    );
    modalDialogEl.setAttribute('role', 'dialog');
    modalDialogEl.setAttribute('aria-modal', 'true');
    modalDialogEl.setAttribute('aria-label', '上下文快捷视图');
    modalDialogEl.setAttribute('tabindex', '-1');

    const head = makeEl('div', 'tg-ctx-modal-head');
    const titleWrap = makeEl('div', 'tg-ctx-modal-title-wrap');
    const iconSvg = makeSvgIcon('context', 14);
    if (iconSvg) titleWrap.appendChild(iconSvg);
    titleWrap.appendChild(makeEl('h2', 'tg-ctx-modal-title', '上下文快捷视图'));
    modalShortcutEl = makeEl('span', 'tg-ctx-modal-shortcut', settingsState.contextModalShortcut);
    titleWrap.appendChild(modalShortcutEl);
    head.appendChild(titleWrap);

    const actions = makeEl('div', 'tg-ctx-modal-actions');
    modalOpenTabBtn = makeEl('button', 'tg-ctx-modal-action-btn', '在完整页签中打开');
    modalOpenTabBtn.type = 'button';
    modalOpenTabBtn.setAttribute('data-tg-ctx-modal-action', 'open-tab');
    setElementVisible(modalOpenTabBtn, shouldShowContextTab(), 'inline-flex');
    modalOpenTabBtn.addEventListener('click', () => {
      closeContextModalInternal({ restoreFocus: false });
      setActiveTab('context');
    });
    actions.appendChild(modalOpenTabBtn);

    const closeBtn = makeEl('button', 'tg-ctx-modal-close');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', '关闭上下文浮层');
    closeBtn.setAttribute('data-tg-ctx-modal-action', 'close');
    const closeSvg = makeSvgIcon('close', 14);
    if (closeSvg) closeBtn.appendChild(closeSvg);
    closeBtn.addEventListener('click', () => {
      closeContextModal();
    });
    actions.appendChild(closeBtn);
    head.appendChild(actions);

    const body = makeEl('div', 'tg-ctx-modal-body');
    const shell = makeEl('div', 'tg-views-shell');
    const main = makeEl('div', 'tg-views-main');
    modalContextPaneEl = makeEl('div', 'tg-views-pane');
    modalContextPaneEl.setAttribute('data-tg-pane', 'context');
    main.appendChild(modalContextPaneEl);

    modalDrawerBackdropEl = makeEl('div', 'tg-drawer-backdrop');
    setElementVisible(modalDrawerBackdropEl, false);
    modalDrawerBackdropEl.addEventListener('click', () => {
      closeModalPreviewDrawer();
    });

    modalDrawerEl = makeEl('aside', 'tg-drawer');
    modalDrawerEl.setAttribute('aria-label', '详情预览抽屉');
    modalDrawerEl.setAttribute('tabindex', '-1');
    setElementVisible(modalDrawerEl, false);

    shell.appendChild(main);
    shell.appendChild(modalDrawerBackdropEl);
    shell.appendChild(modalDrawerEl);
    body.appendChild(shell);

    modalDialogEl.appendChild(head);
    modalDialogEl.appendChild(body);
    modalBackdropEl.appendChild(modalDialogEl);
    modalShadowRoot.appendChild(modalBackdropEl);
    mountParent.appendChild(modalHostEl);

    modalOpen = true;
    modalContextHandle = mountSessionContextView(modalContextPaneEl, {
      callHost: callHostForContext,
      conversationId: currentConversationId,
      workspaceRoot: currentWorkspaceRoot || undefined,
      initialGranularity: settingsState.defaultTimelineGranularity,
      initialMode: settingsState.defaultTimelineMode,
      overviewAutoSteps: settingsState.overviewAutoSteps,
      defaultDeltaBase: settingsState.defaultDeltaBase,
      defaultToolSort: settingsState.defaultToolSort,
      defaultFileSort: settingsState.defaultFileSort,
      compactModal: !wantFull,
      onOpenPreview: (req) => openPreviewDrawer(req, 'modal'),
      onSwitchTab: (tab) => {
        closeContextModalInternal({ restoreFocus: false });
        setActiveTab(tab);
      },
      onBadgeUpdate: handleBadgeUpdate
    });

    const selfLive = liveMap.get(currentConversationId) || null;
    if (selfLive && typeof modalContextHandle.notifyLiveUpdate === 'function') {
      try {
        modalContextHandle.notifyLiveUpdate(selfLive);
      } catch {
        // Fail-Open：忽略浮层视图实时更新异常
      }
    }

    const activeAfterMount = captureDeepActiveElement(doc);
    if (
      !hasOpenTopNativeDialog(doc) &&
      !hasOpenDevServersModal(doc) &&
      (!activeAfterMount || !isInsideContextModal(activeAfterMount))
    ) {
      safeFocusElement(modalDialogEl);
    }
  }

  function resetBadgeForConversation(convId) {
    badgeState = {
      conversationId: convId,
      ctxFillPct: null,
      cacheHitRatePct: null,
      hasUnexpectedDrop: false,
      rpcFleetMemberCount: 0,
      rpcFleetRunningCount: 0,
      liveFamilyCount: 0,
      liveRunningCount: 0
    };
    lastFamilySignature = '';
    contextPendingRefresh = false;
    fleetPendingRefresh = false;
  }

  function isRefScopedToCandidate(candidates, selected, refNode) {
    if (!refNode || !selected || !isNodeConnected(refNode)) return false;
    if (isDescendantOrSelf(selected, refNode)) return true;
    const list = Array.isArray(candidates) ? candidates : [];
    const visible = list.filter(isElementLikelyVisible);
    const pool = visible.length > 0 ? visible : list;
    if (pool.length <= 1) return false;
    const selectedDepth = computeRefToLcaDepth(refNode, selected);
    if (!Number.isFinite(selectedDepth)) return false;
    for (const cand of pool) {
      if (cand === selected) continue;
      if (computeRefToLcaDepth(refNode, cand) <= selectedDepth) {
        return false;
      }
    }
    return true;
  }

  function resolveFocusedChatContainer(doc, focusedHost, focusedOverview) {
    if (!doc) return null;
    if (focusedHost) {
      const directChildren = focusedHost.children && typeof focusedHost.children.length === 'number'
        ? Array.from(focusedHost.children)
        : [];
      const nonOverview = directChildren.filter((c) => (
        c &&
        c.nodeType === 1 &&
        (!focusedOverview || (c !== focusedOverview && !isDescendantOrSelf(c, focusedOverview))) &&
        !c.hasAttribute?.(ROOT_ATTR)
      ));
      if (nonOverview.length === 1) return nonOverview[0];
      if (typeof focusedHost.querySelector === 'function') {
        const pane = focusedHost.querySelector('[data-testid="chat-main-pane"]') ||
          focusedHost.querySelector('[data-testid="message-list"]');
        if (pane && (!focusedOverview || !isDescendantOrSelf(focusedOverview, pane))) {
          return pane;
        }
      }
      return focusedHost;
    }
    if (!hasSplitPanes(doc)) {
      return (
        (typeof doc.querySelector === 'function' && (
          doc.querySelector('[data-testid="chat-main-pane"]') ||
          doc.querySelector('[data-testid="message-list"]') ||
          doc.querySelector('#root')
        )) ||
        doc.body ||
        null
      );
    }
    const ref = getActiveInteractionRef(doc) || (activeAnchorEl && isNodeConnected(activeAnchorEl) ? activeAnchorEl : null);
    if (ref && typeof ref.closest === 'function') {
      const pane = ref.closest('[data-testid="chat-main-pane"]');
      if (pane) return pane;
    }
    return null;
  }

  function syncContextHandlesWithSettings(patch) {
    if (!patch || typeof patch !== 'object' || Object.keys(patch).length === 0) return;
    if (contextHandle && typeof contextHandle.applySettings === 'function') {
      try {
        contextHandle.applySettings(patch);
      } catch {
        // Fail-Open：忽略视图设置同步异常
      }
    }
    if (modalOpen && modalContextHandle && typeof modalContextHandle.applySettings === 'function') {
      try {
        modalContextHandle.applySettings(patch);
      } catch {
        // Fail-Open：忽略浮层设置同步异常
      }
    }
  }

  function syncSessionTabs(rawSettingsOverride) {
    if (disposed) return;
    const prevSettings = settingsState;
    settingsState = readInsightsSettingsFromClient(rawSettingsOverride);
    const numberFormatChanged = setNumberFormatMode(settingsState.numberFormat);
    const changedContextPatch = diffContextViewSettingsPatch(prevSettings, settingsState);

    const pathname = typeof location !== 'undefined' ? String(location.pathname || '') : '';
    let nextConvId = extractConversationId(pathname);
    const doc = getDoc();
    let focusedHost = null;
    let focusedOverview = null;

    // 优先建立宿主 Redux 订阅，确保即便位于 /tiangong、云端会话或分屏切换中也能实时同步 BYOK 开关与聚焦窗格
    ensureReduxSubscription();
    let rootState = null;
    if (subscribedStore && typeof subscribedStore.getState === 'function') {
      try {
        rootState = subscribedStore.getState();
      } catch {
        rootState = null;
      }
    }

    if (doc && hasSplitPanes(doc)) {
      const connectedAnchor = activeAnchorEl && isNodeConnected(activeAnchorEl) ? activeAnchorEl : null;
      const paneRef = getActiveInteractionRef(doc) || connectedAnchor;
      const hostCandidates = queryAllCandidates(doc, '[data-testid="overview-panel-host"]');
      const overviewCandidates = queryAllCandidates(doc, '[data-testid="overview-panel"]');
      focusedHost = pickBestSplitCandidate(
        hostCandidates,
        paneRef,
        activeOverviewHostEl
      );
      activeOverviewHostEl = focusedHost || null;
      const hostOverview = focusedHost && typeof focusedHost.querySelector === 'function'
        ? focusedHost.querySelector('[data-testid="overview-panel"]')
        : null;
      const eligibleOverviews = focusedHost
        ? overviewCandidates.filter((ov) => !isOverviewBelongingToOtherHost(ov, focusedHost, hostCandidates))
        : overviewCandidates;
      focusedOverview = hostOverview || pickBestSplitCandidate(
        eligibleOverviews,
        paneRef,
        activeOverviewPanelEl
      );
      activeOverviewPanelEl = focusedOverview || null;
      const hostInput = focusedHost && typeof focusedHost.querySelector === 'function'
        ? focusedHost.querySelector('[aria-label="Message input"]')
        : null;
      const probes = [focusedHost, hostOverview || focusedOverview, hostInput];
      if (
        isRefScopedToCandidate(hostCandidates, focusedHost, paneRef) ||
        isRefScopedToCandidate(eligibleOverviews, focusedOverview, paneRef)
      ) {
        probes.push(paneRef);
      }
      if (
        connectedAnchor &&
        !probes.includes(connectedAnchor) &&
        (
          (!focusedHost && !focusedOverview) ||
          isRefScopedToCandidate(hostCandidates, focusedHost, connectedAnchor) ||
          isRefScopedToCandidate(eligibleOverviews, focusedOverview, connectedAnchor)
        )
      ) {
        probes.push(connectedAnchor);
      }
      let paneConvId = '';
      for (const probe of probes) {
        paneConvId = extractConversationIdFromNodeFiber(probe);
        if (paneConvId) break;
      }
      if (!paneConvId && rootState) {
        paneConvId = extractFocusedPaneCascadeId(rootState);
      }
      if (paneConvId && (liveMap.size === 0 || liveMap.has(paneConvId) || externalSummaryIds.has(paneConvId))) {
        nextConvId = paneConvId;
      }
    } else if (doc) {
      if (activeAnchorEl && !isNodeConnected(activeAnchorEl)) {
        activeAnchorEl = null;
      }
      if (activeOverviewHostEl && !isNodeConnected(activeOverviewHostEl)) {
        activeOverviewHostEl = null;
      }
      if (activeOverviewPanelEl && !isNodeConnected(activeOverviewPanelEl)) {
        activeOverviewPanelEl = null;
      }
      focusedHost = typeof doc.querySelector === 'function'
        ? doc.querySelector('[data-testid="overview-panel-host"]')
        : null;
      focusedOverview = typeof doc.querySelector === 'function'
        ? doc.querySelector('[data-testid="overview-panel"]')
        : null;
      if (/^\/forked\//.test(pathname) && rootState) {
        const focusedConvId = extractFocusedPaneCascadeId(rootState);
        if (focusedConvId && (liveMap.size === 0 || liveMap.has(focusedConvId) || externalSummaryIds.has(focusedConvId))) {
          nextConvId = focusedConvId;
        }
      }
    }

    const nextIsCloudRemote = Boolean(nextConvId && isCloudRemoteConversation(nextConvId, rootState));
    const convChanged = nextConvId !== currentConversationId || nextIsCloudRemote !== currentIsCloudRemote;
    const focusedChatContainer = resolveFocusedChatContainer(doc, focusedHost, focusedOverview);

    if (!settingsState.enabled || !nextConvId || nextIsCloudRemote) {
      if (convChanged) {
        currentConversationId = nextConvId;
        currentWorkspaceRoot = '';
        currentIsCloudRemote = nextIsCloudRemote;
        resetBadgeForConversation(nextConvId);
      } else {
        currentIsCloudRemote = nextIsCloudRemote;
      }
      pendingPostNavIntent = null;
      pendingSectionFocus = null;
      activeTab = 'chat';
      closeContextModalInternal({ restoreFocus: false });
      unmountOverviewCard();
      cleanupContextJumpButtons(doc);
      unmountModalTrigger();
      unmountTabbar();
      unmountOverlay();
      return;
    }

    currentIsCloudRemote = false;
    ensureStyleInjected();

    let openModalAfterSync = false;
    if (convChanged) {
      currentConversationId = nextConvId;
      currentWorkspaceRoot = resolveLiveWorkspaceRoot(nextConvId);
      closePreviewDrawerInternal({ restoreFocus: false });
      closeContextModalInternal({ restoreFocus: false });
      resetBadgeForConversation(nextConvId);

      const hasValidNavIntent = Boolean(
        pendingPostNavIntent &&
        pendingPostNavIntent.targetConvId === nextConvId &&
        Date.now() <= pendingPostNavIntent.expiresAt
      );
      if (hasValidNavIntent) {
        const intentMode = pendingPostNavIntent.mode;
        pendingPostNavIntent = null;
        if (intentMode === 'tab' && shouldShowContextTab()) {
          activeTab = 'context';
        } else {
          activeTab = 'chat';
          openModalAfterSync = true;
        }
      } else {
        pendingPostNavIntent = null;
        pendingSectionFocus = null;
        if (settingsState.resetTabOnConversationChange) {
          activeTab = 'chat';
        }
      }

      if (liveMap.size > 0) {
        const stats = computeFamilyLiveStats(liveMap, currentConversationId);
        badgeState.liveFamilyCount = stats.familyCount;
        badgeState.liveRunningCount = stats.runningCount;
        lastFamilySignature = stats.signature;
      }
      if (!shouldShowContextTab() && activeTab === 'context') {
        activeTab = 'chat';
        closeOverlayDrawerInternal({ restoreFocus: false });
      }
      if (!shouldShowFleetTab() && activeTab === 'fleet') {
        activeTab = 'chat';
        closeOverlayDrawerInternal({ restoreFocus: false });
      }
    } else {
      const ws = resolveLiveWorkspaceRoot(currentConversationId);
      if (ws) currentWorkspaceRoot = ws;
      if (!shouldShowContextTab() && activeTab === 'context') {
        activeTab = 'chat';
        closeOverlayDrawerInternal({ restoreFocus: false });
      }
      if (!shouldShowFleetTab() && activeTab === 'fleet') {
        activeTab = 'chat';
        closeOverlayDrawerInternal({ restoreFocus: false });
      }
    }

    if (changedContextPatch) {
      syncContextHandlesWithSettings(changedContextPatch);
    }
    if (numberFormatChanged && fleetHandle && typeof fleetHandle.rerender === 'function') {
      try {
        fleetHandle.rerender();
      } catch {
        // Fail-Open：忽略编队视图数字格式热重绘异常
      }
    }

    ensureTabbarMounted();

    if (activeTab === 'chat') {
      detachPlacementResizeObserver();
      if (overlayEl) {
        overlayEl.style.display = 'none';
      }
    } else {
      ensureOverlayShell();
      updateOverlayPlacement();
      overlayEl.style.display = 'flex';
      mountOrUpdateActiveView();
    }

    if (modalOpen) {
      if (prevSettings.contextPlacement !== 'hide' && settingsState.contextPlacement === 'hide') {
        closeContextModalInternal({ restoreFocus: false });
      } else {
        if (modalShortcutEl) modalShortcutEl.textContent = settingsState.contextModalShortcut;
        if (modalOpenTabBtn) setElementVisible(modalOpenTabBtn, shouldShowContextTab(), 'inline-flex');
      }
    }

    syncOverviewCard(doc, focusedOverview);
    if (
      (prevSettings.fleetTabVisibility !== settingsState.fleetTabVisibility || numberFormatChanged) &&
      ovCardEl &&
      ovCardConvId === currentConversationId
    ) {
      renderOverviewCard();
    }
    syncContextJumpButtons(doc, focusedChatContainer, focusedOverview);
    syncModalTrigger(doc, focusedChatContainer, focusedHost, focusedOverview);

    if (openModalAfterSync) {
      openContextModal();
    }
  }

  function handleEscapeKey(event) {
    if (disposed || !event || event.key !== 'Escape') return false;
    if (lastHandledEscapeEvent === event) return true;
    if (modalDrawerOpen) {
      lastHandledEscapeEvent = event;
      closeModalPreviewDrawer();
      return true;
    }
    if (modalOpen) {
      lastHandledEscapeEvent = event;
      closeContextModal();
      return true;
    }
    if (drawerOpen && activeTab !== 'chat' && !hasOpenPanelOverlay(getDoc())) {
      lastHandledEscapeEvent = event;
      closeOverlayDrawer();
      return true;
    }
    return false;
  }

  function onDocumentKeyDown(event) {
    if (disposed || !event || event.defaultPrevented === true) return;
    const doc = getDoc();
    if (hasOpenTopNativeDialog(doc) || hasOpenDevServersModal(doc)) return;
    if (event.key === 'Escape') {
      if (handleEscapeKey(event)) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        if (typeof event.stopPropagation === 'function') event.stopPropagation();
      }
      return;
    }
    if (!settingsState.enabled || !currentConversationId || currentIsCloudRemote || (!shouldShowModalTrigger() && !modalOpen)) return;
    if (!modalOpen && hasOpenPanelOverlay(doc)) return;
    const parsed = parseModalShortcut(settingsState.contextModalShortcut);
    if (parsed && matchesModalShortcut(event, parsed)) {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      if (modalOpen) {
        closeContextModal();
      } else {
        openContextModal();
      }
    }
  }

  function onWindowKeyDown(event) {
    if (disposed || !event || event.key !== 'Escape' || event.defaultPrevented === true) return;
    const doc = getDoc();
    if (hasOpenTopNativeDialog(doc) || hasOpenDevServersModal(doc)) return;
    handleEscapeKey(event);
  }

  function onWindowResize() {
    if (disposed || activeTab === 'chat' || !overlayEl) return;
    updateOverlayPlacement();
  }

  function isInsideDevServersModal(node) {
    if (!node || typeof node !== 'object') return false;
    if (typeof node.closest === 'function') {
      try {
        if (node.closest('[data-tiangong-root="dev-servers-modal"]')) return true;
      } catch {
        // 回退 parentNode 遍历
      }
    }
    let cur = node;
    let hops = 0;
    while (cur && hops < 64) {
      if (typeof cur.getAttribute === 'function' && cur.getAttribute(ROOT_ATTR) === 'dev-servers-modal') {
        return true;
      }
      cur = cur.parentNode || cur.host || null;
      hops += 1;
    }
    return false;
  }

  function isInsideContextModal(node) {
    if (!node || typeof node !== 'object') return false;
    if (modalHostEl && (node === modalHostEl || isDescendantOrSelf(modalHostEl, node))) {
      return true;
    }
    let cur = node;
    let hops = 0;
    while (cur && hops < 64) {
      if (typeof cur.getAttribute === 'function' && cur.getAttribute(ROOT_ATTR) === MODAL_ROOT_VALUE) {
        return true;
      }
      cur = cur.parentNode || cur.host || null;
      hops += 1;
    }
    return false;
  }

  function isOwnSessionTabsNode(node) {
    if (!node || typeof node !== 'object') return false;
    if (
      (styleEl && isDescendantOrSelf(styleEl, node)) ||
      (ovCardEl && isDescendantOrSelf(ovCardEl, node)) ||
      (modalTriggerEl && isDescendantOrSelf(modalTriggerEl, node)) ||
      (modalHostEl && isDescendantOrSelf(modalHostEl, node))
    ) {
      return true;
    }
    for (const btn of mountedJumpButtons) {
      if (btn && isDescendantOrSelf(btn, node)) return true;
    }
    return false;
  }

  const ownNodesCompositeMatcher = {
    contains: (node) => isOwnSessionTabsNode(node)
  };

  function isEventInsideOverlay(event) {
    if (!overlayEl || !event) return false;
    const target = event.target;
    if (target === overlayEl || isDescendantOrSelf(overlayEl, target)) {
      return true;
    }
    if (typeof event.composedPath === 'function') {
      try {
        const path = event.composedPath();
        if (Array.isArray(path) && path.includes(overlayEl)) {
          return true;
        }
      } catch {
        // 忽略 composedPath 异常
      }
    }
    return false;
  }

  function isOwnTabbarTarget(node) {
    if (
      (tabbarEl && isDescendantOrSelf(tabbarEl, node)) ||
      (fallbackBarEl && isDescendantOrSelf(fallbackBarEl, node)) ||
      (ovCardEl && isDescendantOrSelf(ovCardEl, node)) ||
      (modalTriggerEl && isDescendantOrSelf(modalTriggerEl, node))
    ) {
      return true;
    }
    for (const btn of mountedJumpButtons) {
      if (btn && isDescendantOrSelf(btn, node)) {
        return true;
      }
    }
    return false;
  }

  function isRefUniquelyScopedInList(candidates, refNode) {
    if (!refNode || !Array.isArray(candidates) || candidates.length <= 1) return false;
    const visible = candidates.filter(isElementLikelyVisible);
    const pool = visible.length > 0 ? visible : candidates;
    if (pool.length <= 1) return false;
    let bestDepth = Infinity;
    let count = 0;
    for (const cand of pool) {
      const depth = computeRefToLcaDepth(refNode, cand);
      if (depth < bestDepth) {
        bestDepth = depth;
        count = 1;
      } else if (depth === bestDepth && Number.isFinite(depth)) {
        count += 1;
      }
    }
    return Number.isFinite(bestDepth) && count === 1;
  }

  function isTargetScopedToAnySplitPane(doc, target) {
    if (!doc || !target || !isNodeConnected(target)) return false;
    if (isRefUniquelyScopedInList(queryAllCandidates(doc, '[data-testid="overview-panel-host"]'), target)) {
      return true;
    }
    if (isRefUniquelyScopedInList(queryAllCandidates(doc, '[data-testid="overview-panel"]'), target)) {
      return true;
    }
    for (const sel of TITLEBAR_ANCHORS) {
      const anchors = queryAllCandidates(doc, sel).filter(
        (cand) => cand && cand.parentElement && !isDescendantOrSelf(overlayEl, cand)
      );
      if (isRefUniquelyScopedInList(anchors, target)) {
        return true;
      }
    }
    return false;
  }

  function onDocumentInteract(event) {
    if (disposed || !event || !event.target) return;
    if (event.type === 'pointerdown') {
      internalDragActive = false;
    }
    if (overlayEl && isDescendantOrSelf(overlayEl, event.target)) return;
    if (isOwnTabbarTarget(event.target)) return;
    if (isInsideDevServersModal(event.target)) return;
    if (isInsideContextModal(event.target)) return;
    const doc = getDoc();
    if (doc && hasSplitPanes(doc)) {
      if (!isTargetScopedToAnySplitPane(doc, event.target)) return;
      lastActiveInteractionEl = event.target;
      syncSessionTabs();
      return;
    }
    lastActiveInteractionEl = event.target;
  }

  function onWindowDragStart(event) {
    if (disposed) return;
    internalDragActive = isEventInsideOverlay(event);
  }

  function onWindowDragEnter(event) {
    if (disposed || activeTab === 'chat' || internalDragActive || !overlayEl || !event) return;
    if (isEventInsideOverlay(event)) {
      // 适配 Antigravity v2.37.0 侧栏拖拽会话/链接进输入框：外部拖入进入覆层时自动切回对话避免遮挡
      closePreviewDrawerInternal({ restoreFocus: false });
      setActiveTab('chat');
    }
  }

  function onWindowDragEnd() {
    internalDragActive = false;
  }

  const nativeUnsubs = [];
  function trackNativeUnsub(unsub) {
    if (typeof unsub === 'function') nativeUnsubs.push(unsub);
  }

  function disposeSessionTabs() {
    if (disposed) return;
    disposed = true;

    detachPlacementResizeObserver();
    contextPendingRefresh = false;
    fleetPendingRefresh = false;
    pendingSectionFocus = null;
    pendingPostNavIntent = null;
    detachReduxSubscription();
    if (copyFeedbackTimer) {
      clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = null;
    }
    if (ovCardThrottleTimer) {
      clearTimeout(ovCardThrottleTimer);
      ovCardThrottleTimer = null;
    }

    if (themeObserver && typeof themeObserver.disconnect === 'function') {
      try {
        themeObserver.disconnect();
      } catch {
        // 忽略观察器清理异常
      }
      themeObserver = null;
    }
    if (mediaQueryList && mediaQueryListener && typeof mediaQueryList.removeEventListener === 'function') {
      try {
        mediaQueryList.removeEventListener('change', mediaQueryListener);
      } catch {
        // 忽略媒体监听移除异常
      }
    }
    mediaQueryList = null;
    mediaQueryListener = null;

    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('keydown', onWindowKeyDown);
      window.removeEventListener('resize', onWindowResize);
      window.removeEventListener('dragstart', onWindowDragStart, true);
      window.removeEventListener('dragenter', onWindowDragEnter, true);
      window.removeEventListener('dragend', onWindowDragEnd, true);
      window.removeEventListener('drop', onWindowDragEnd, true);
    }
    const docForCleanup = getDoc();
    if (docForCleanup && typeof docForCleanup.removeEventListener === 'function') {
      docForCleanup.removeEventListener('pointerdown', onDocumentInteract, true);
      docForCleanup.removeEventListener('focusin', onDocumentInteract, true);
      docForCleanup.removeEventListener('keydown', onDocumentKeyDown, true);
    }
    lastActiveInteractionEl = null;
    activeAnchorEl = null;
    activeOverviewHostEl = null;
    activeOverviewPanelEl = null;
    internalDragActive = false;
    modalReturnFocusEl = null;
    modalDrawerReturnFocusEl = null;
    overlayDrawerReturnFocusEl = null;
    lastHandledEscapeEvent = null;

    if (typeof unsubHostEvents === 'function') {
      try {
        unsubHostEvents();
      } catch {
        // 忽略退订异常
      }
      unsubHostEvents = null;
    }

    closeContextModal();
    unmountOverviewCard();
    cleanupContextJumpButtons(docForCleanup);
    unmountModalTrigger();
    unmountOverlay();
    unmountTabbar();
    tabBarControls.primary = null;
    tabBarControls.fallback = null;
    tabbarEl = null;
    fallbackBarEl = null;

    if (styleEl && typeof styleEl.remove === 'function') {
      styleEl.remove();
    }
    styleEl = null;

    const doc = getDoc();
    if (doc && typeof doc.querySelectorAll === 'function') {
      const orphans = doc.querySelectorAll(
        '[' + ROOT_ATTR + '="' + TABBAR_ROOT_VALUE + '"], ' +
        '[' + ROOT_ATTR + '="' + FALLBACK_ROOT_VALUE + '"], ' +
        '[' + ROOT_ATTR + '="' + OVERLAY_ROOT_VALUE + '"], ' +
        '[' + ROOT_ATTR + '="' + OVCARD_ROOT_VALUE + '"], ' +
        '[' + ROOT_ATTR + '="' + JUMP_ROOT_VALUE + '"], ' +
        '[' + ROOT_ATTR + '="' + MODAL_TRIGGER_ROOT_VALUE + '"], ' +
        '[' + ROOT_ATTR + '="' + MODAL_ROOT_VALUE + '"], ' +
        'style[' + STYLE_ATTR + '="' + STYLE_VALUE + '"]'
      );
      for (const node of orphans) {
        if (node && typeof node.remove === 'function') node.remove();
      }
    }

    while (nativeUnsubs.length > 0) {
      const unsub = nativeUnsubs.pop();
      if (typeof unsub === 'function') {
        try {
          unsub();
        } catch {
          // 忽略宿主通道反注册异常
        }
      }
    }

    liveMap.clear();
    externalSummaryIds.clear();
    currentIsCloudRemote = false;
    lastReportedHostByok = null;
    sessionDataCache.clear();
    agentInspectorSectionStates.clear();
    if (native.sessionTabs && native.sessionTabs.version === VERSION) {
      native.sessionTabs.active = false;
      delete native.sessionTabs;
    }
  }

  if (typeof native.registerCleanup === 'function') {
    trackNativeUnsub(native.registerCleanup(disposeSessionTabs));
  }
  if (typeof native.registerOwnNode === 'function') {
    trackNativeUnsub(native.registerOwnNode(() => tabbarEl));
    trackNativeUnsub(native.registerOwnNode(() => fallbackBarEl));
    trackNativeUnsub(native.registerOwnNode(() => overlayEl));
    trackNativeUnsub(native.registerOwnNode(() => ownNodesCompositeMatcher));
  }
  if (typeof native.registerSync === 'function') {
    trackNativeUnsub(native.registerSync(syncSessionTabs));
  }

  if (typeof native.onEvent === 'function') {
    unsubHostEvents = native.onEvent((eventName, payload) => {
      if (disposed) return;
      const name = typeof eventName === 'string'
        ? eventName
        : (eventName && typeof eventName === 'object' ? eventName.event : '');
      const data = typeof eventName === 'string'
        ? payload
        : (eventName && typeof eventName === 'object' ? eventName.payload : null);
      if (name === 'settings-changed') {
        syncSessionTabs(data);
        return;
      }
      if (name === 'blueprint-cycle-changed') {
        if (currentIsCloudRemote) return;
        if (currentConversationId) {
          sessionDataCache.delete(currentConversationId);
        }
        if (activeTab === 'fleet' && fleetHandle && typeof fleetHandle.refresh === 'function') {
          void fleetHandle.refresh({ forceRefresh: true });
        } else if (fleetHandle && fleetMountedConvId === currentConversationId) {
          fleetPendingRefresh = true;
        }
        if (shouldShowOverviewCard() && ovCardEl && ovCardConvId === currentConversationId) {
          ovCardDirty = true;
          if (!ovCardLoading) {
            ovCardDirty = false;
            void refreshOverviewCard();
          }
        }
        return;
      }
      if (name === 'insights-updated') {
        if (currentIsCloudRemote) return;
        if (currentConversationId) {
          sessionDataCache.delete(currentConversationId);
        }
        if (activeTab === 'context' && contextHandle && typeof contextHandle.refresh === 'function') {
          void contextHandle.refresh();
        } else if (contextHandle && contextMountedConvId === currentConversationId) {
          contextPendingRefresh = true;
        }
        if (modalOpen && modalContextHandle && typeof modalContextHandle.refresh === 'function') {
          void modalContextHandle.refresh();
        }
        if (activeTab === 'fleet' && fleetHandle && typeof fleetHandle.refresh === 'function') {
          void fleetHandle.refresh();
        } else if (fleetHandle && fleetMountedConvId === currentConversationId) {
          fleetPendingRefresh = true;
        }
        if (shouldShowOverviewCard() && ovCardEl && ovCardConvId === currentConversationId) {
          ovCardDirty = true;
          if (!ovCardLoading) {
            ovCardDirty = false;
            void refreshOverviewCard();
          }
        }
      }
    });
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', onWindowKeyDown);
    window.addEventListener('resize', onWindowResize);
    window.addEventListener('dragstart', onWindowDragStart, true);
    window.addEventListener('dragenter', onWindowDragEnter, true);
    window.addEventListener('dragend', onWindowDragEnd, true);
    window.addEventListener('drop', onWindowDragEnd, true);
  }

  const doc = getDoc();
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('pointerdown', onDocumentInteract, true);
    doc.addEventListener('focusin', onDocumentInteract, true);
    doc.addEventListener('keydown', onDocumentKeyDown, true);
  }
  if (typeof MutationObserver === 'function' && doc && (doc.documentElement || doc.body)) {
    themeObserver = new MutationObserver(() => {
      syncOverlayTheme();
    });
    const themeOpts = {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme']
    };
    if (doc.documentElement) {
      themeObserver.observe(doc.documentElement, themeOpts);
    }
    if (doc.body) {
      themeObserver.observe(doc.body, themeOpts);
    }
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      mediaQueryList = window.matchMedia('(prefers-color-scheme: dark)');
      mediaQueryListener = () => syncOverlayTheme();
      if (typeof mediaQueryList.addEventListener === 'function') {
        mediaQueryList.addEventListener('change', mediaQueryListener);
      }
    } catch {
      // 忽略媒体查询异常
    }
  }

  native.sessionTabs = {
    version: VERSION,
    active: true,
    getActiveTab: () => activeTab,
    setActiveTab,
    getCurrentConversationId: () => currentConversationId,
    openPreviewDrawer,
    closePreviewDrawer,
    closeOverlayDrawer,
    closeModalPreviewDrawer,
    openContextModal,
    closeContextModal,
    focusStepInContext,
    getMode: () => tabbarMode,
    getState: () => ({
      active: !disposed,
      tab: activeTab,
      conversationId: currentConversationId,
      isCloudRemote: currentIsCloudRemote,
      tabbarMode,
      overlayMode,
      drawerOpen,
      modalOpen,
      contextPlacement: settingsState.contextPlacement,
      reduxSubscribed: Boolean(reduxUnsubscribe),
      badge: {
        ctxFillPct: badgeState.ctxFillPct,
        cacheHitRatePct: badgeState.cacheHitRatePct,
        hasUnexpectedDrop: badgeState.hasUnexpectedDrop,
        fleetMemberCount: effectiveFleetMemberCount(),
        fleetRunningCount: effectiveFleetRunningCount()
      }
    }),
    getLogoAst: () => LOGO_AST,
    dispose: disposeSessionTabs
  };

  syncSessionTabs();
})();
