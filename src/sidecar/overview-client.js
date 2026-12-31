/**
 * 天工（TianGong）会话概览面板原生注入客户端
 * - 纯原生 DOM（仅使用 document.createElement 与 textContent，零动态 HTML 拼接）
 * - 独立命名空间：__tiangongHost / __tiangongNative / __tiangongReceive / __tiangongBootPending
 * - 独立 DOM/样式/存储前缀：data-tiangong-root / data-tiangong-style / .tg-srv-* / tiangong:ov:
 * - 通过稳定锚点 [data-testid="overview-panel"] 挂载至面板末尾，自适应宿主 CSS 变量主题
 */
(function () {
  'use strict';

  const VERSION = '__TIANGONG_CLIENT_VERSION__';
  const ROOT_ATTR = 'data-tiangong-root';
  const ROOT_VALUE = 'dev-servers';
  const MODAL_VALUE = 'dev-servers-modal';
  const STYLE_ATTR = 'data-tiangong-style';
  const PANEL_TESTID = 'tg-dev-servers-panel';
  const OVERVIEW_SELECTOR = '[data-testid="overview-panel"]';

  function findMessageInputNode(root) {
    if (!root || typeof root.querySelector !== 'function') return null;
    const box = root.querySelector('[data-testid="agent-input-box"]');
    if (box && typeof box.querySelector === 'function') {
      const inner =
        box.querySelector('[aria-label="Message input"]') ||
        box.querySelector('[role="combobox"][contenteditable="true"]') ||
        box.querySelector('[contenteditable="true"]') ||
        box.querySelector('textarea');
      if (inner) return inner;
    }
    return root.querySelector('[aria-label="Message input"]') || box || null;
  }
  const LS_OPEN_KEY = 'tiangong:ov:servers-open';
  const LS_OTHER_OPEN_KEY = 'tiangong:ov:other-open';

  if (
    globalThis.__tiangongNative &&
    globalThis.__tiangongNative.version === VERSION &&
    globalThis.__tiangongNative.active
  ) {
    return;
  }

  if (
    globalThis.__tiangongNative &&
    typeof globalThis.__tiangongNative.dispose === 'function'
  ) {
    try {
      globalThis.__tiangongNative.dispose();
    } catch {
      // 忽略旧实例清理异常
    }
  }

  const STYLE_CSS = `
[data-tiangong-root="dev-servers"] {
  box-sizing: border-box;
  padding: 4px;
  border-top: 1px solid var(--border, rgba(127, 127, 127, 0.2));
  color: var(--foreground, #1f2328);
  font-size: 12px;
  line-height: 1.4;
}
[data-tiangong-root="dev-servers"] *,
[data-tiangong-root="dev-servers-modal"] * {
  box-sizing: border-box;
}
.tg-srv-sec {
  display: flex;
  flex-direction: column;
}
.tg-srv-head-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  width: 100%;
  border-radius: 8px;
}
.tg-srv-head {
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
  cursor: pointer;
  text-align: left;
  font: inherit;
  outline: none;
}
.tg-srv-head:focus-visible {
  box-shadow: 0 0 0 1px var(--ring, var(--primary, #2563eb));
}
.tg-srv-title {
  font-size: 12px;
  line-height: 16px;
  font-weight: var(--agy-fw-medium, 500);
  color: var(--foreground, #1f2328);
  opacity: 0.5;
  user-select: none;
  transition: opacity 150ms ease;
}
.tg-srv-badge {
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
.tg-srv-badge-running {
  background: color-mix(in srgb, var(--primary, #2563eb) 16%, transparent);
  color: var(--primary, #2563eb);
  opacity: 0.9;
}
.tg-srv-badge-error {
  background: color-mix(in srgb, var(--error, #dc2626) 16%, transparent);
  color: var(--error, #dc2626);
  opacity: 0.95;
}
.tg-srv-chevron {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--muted-foreground, #656d76);
  opacity: 0;
  transform: rotate(0deg);
  transition: color 150ms ease, opacity 150ms ease, transform 150ms ease;
  flex-shrink: 0;
}
.tg-srv-head[aria-expanded="true"] .tg-srv-chevron,
.tg-srv-sub-head[aria-expanded="true"] .tg-srv-chevron {
  transform: rotate(90deg);
}
.tg-srv-head[aria-expanded="false"] .tg-srv-chevron,
.tg-srv-sub-head .tg-srv-chevron {
  opacity: 0.55;
}
.tg-srv-head-bar:hover .tg-srv-title,
.tg-srv-head:focus-visible .tg-srv-title,
.tg-srv-head-bar:hover .tg-srv-badge,
.tg-srv-head:focus-visible .tg-srv-badge {
  opacity: 1;
}
.tg-srv-head-bar:hover .tg-srv-chevron,
.tg-srv-head:focus-visible .tg-srv-chevron,
.tg-srv-sub-head:hover .tg-srv-chevron {
  opacity: 1;
  color: var(--secondary-foreground, var(--foreground, #1f2328));
}
.tg-srv-head-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding-right: 4px;
  flex-shrink: 0;
  opacity: 0;
  transition: opacity 150ms ease;
}
[data-tiangong-root="dev-servers"]:hover .tg-srv-head-actions,
[data-tiangong-root="dev-servers"]:focus-within .tg-srv-head-actions {
  opacity: 1;
}
@media (hover: none) {
  .tg-srv-chevron,
  .tg-srv-head-actions {
    opacity: 0.7;
  }
}
.tg-srv-icon-btn {
  position: relative;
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
  transition: background 120ms ease, color 120ms ease, opacity 120ms ease;
}
.tg-srv-icon-btn:hover:not(:disabled) {
  background: var(--secondary, rgba(127, 127, 127, 0.14));
  color: var(--foreground, #1f2328);
}
.tg-srv-icon-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}
.tg-srv-icon-btn-active {
  background: color-mix(in srgb, var(--primary, #2563eb) 14%, transparent);
  color: var(--primary, #2563eb);
}
.tg-srv-toggle-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--foreground, #1f2328);
  cursor: pointer;
  flex-shrink: 0;
  transition: background 120ms ease, opacity 120ms ease, color 120ms ease;
}
.tg-srv-toggle-btn:hover:not(:disabled) {
  background: var(--secondary, rgba(127, 127, 127, 0.14));
}
.tg-srv-toggle-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}
.tg-srv-toggle-btn-play {
  opacity: 0.62;
}
.tg-srv-toggle-btn-play:hover:not(:disabled) {
  opacity: 1;
}
.tg-srv-toggle-btn-stop {
  opacity: 0.88;
}
.tg-srv-toggle-btn-stop:hover:not(:disabled) {
  opacity: 1;
}
.tg-srv-icon-dot {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 5px;
  height: 5px;
  border-radius: 9999px;
  background: var(--primary, #2563eb);
}
.tg-srv-body {
  padding: 2px 8px 6px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.tg-srv-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.24));
  background: transparent;
  color: var(--secondary-foreground, var(--foreground, #1f2328));
  font: inherit;
  font-size: 11.5px;
  font-weight: var(--agy-fw-medium, 500);
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
}
.tg-srv-btn:hover:not(:disabled) {
  background: var(--secondary, rgba(127, 127, 127, 0.12));
  color: var(--foreground, #1f2328);
}
.tg-srv-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.tg-srv-btn-primary {
  border-color: transparent;
  background: var(--primary, #2563eb);
  color: var(--primary-foreground, #ffffff);
}
.tg-srv-btn-primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--primary, #2563eb) 88%, #000000);
  color: var(--primary-foreground, #ffffff);
}
.tg-srv-btn-danger {
  border-color: transparent;
  background: transparent;
  color: var(--error, #dc2626);
}
.tg-srv-btn-danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--error, #dc2626) 12%, transparent);
  color: var(--error, #dc2626);
}
.tg-srv-btn-ghost {
  height: 20px;
  padding: 0 5px;
  border-color: transparent;
  background: transparent;
  color: var(--muted-foreground, #656d76);
  font-size: 11px;
}
.tg-srv-btn-ghost:hover:not(:disabled) {
  background: var(--secondary, rgba(127, 127, 127, 0.14));
  border-color: transparent;
  color: var(--foreground, #1f2328);
}
.tg-srv-empty-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 0;
  min-height: 24px;
}
.tg-srv-empty-text {
  font-size: 12px;
  color: var(--muted-foreground, #656d76);
  opacity: 0.72;
}
.tg-srv-empty-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}
.tg-srv-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.tg-srv-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0 -8px;
  padding: 3px 6px 3px 8px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  transition: background 120ms ease, border-color 120ms ease;
}
.tg-srv-card:hover {
  background: color-mix(in srgb, var(--secondary, rgba(127, 127, 127, 0.12)) 65%, transparent);
}
.tg-srv-card-expanded {
  padding-bottom: 6px;
  background: color-mix(in srgb, var(--secondary, rgba(127, 127, 127, 0.08)) 50%, transparent);
  border-color: color-mix(in srgb, var(--border, rgba(127, 127, 127, 0.22)) 75%, transparent);
}
.tg-srv-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-height: 26px;
  min-width: 0;
}
.tg-srv-row-trigger {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 auto;
  min-width: 0;
  padding: 2px 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.tg-srv-row-main {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1 1 auto;
}
.tg-srv-row-right {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}
.tg-srv-srv-ico {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  color: var(--muted-foreground, #656d76);
  flex-shrink: 0;
}
.tg-srv-srv-ico-running,
.tg-srv-srv-ico-attached {
  color: var(--secondary-foreground, var(--foreground, #1f2328));
}
.tg-srv-srv-ico-crashed {
  color: var(--error, #dc2626);
}
.tg-srv-srv-ico-starting,
.tg-srv-srv-ico-stopping {
  animation: tg-srv-pulse 1.2s ease-in-out infinite;
}
.tg-srv-ico-status {
  position: absolute;
  right: -1px;
  bottom: -1px;
  width: 6px;
  height: 6px;
  border-radius: 9999px;
  border: 1.5px solid var(--background, #ffffff);
  background: var(--success, #16a34a);
}
.tg-srv-ico-status-error {
  background: var(--error, #dc2626);
}
@keyframes tg-srv-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.4; }
}
.tg-srv-name {
  font-size: 13px;
  font-weight: var(--agy-fw-normal, 400);
  color: var(--foreground, #1f2328);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tg-srv-status-txt {
  font-size: 12px;
  color: var(--muted-foreground, #656d76);
  white-space: nowrap;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}
.tg-srv-status-crashed {
  color: var(--error, #dc2626);
  cursor: pointer;
  border: 0;
  background: transparent;
  padding: 0 2px;
  font: inherit;
  font-size: 12px;
}
.tg-srv-port-link {
  display: inline-flex;
  align-items: center;
  padding: 1px 4px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--muted-foreground, #656d76);
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  flex-shrink: 0;
  transition: background 120ms ease, color 120ms ease;
}
.tg-srv-port-link:hover {
  background: var(--secondary, rgba(127, 127, 127, 0.14));
  color: var(--foreground, #1f2328);
}
.tg-srv-port-muted {
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  color: var(--muted-foreground, #656d76);
  opacity: 0.6;
  padding: 0 4px;
  flex-shrink: 0;
}
.tg-srv-err-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 11px;
  color: var(--error, #dc2626);
  padding: 4px 7px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--error, #dc2626) 9%, transparent);
}
.tg-srv-err-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1 1 auto;
}
.tg-srv-notice {
  padding: 4px 0;
  color: var(--muted-foreground, #656d76);
  font-size: 11.5px;
  line-height: 1.45;
}
.tg-srv-log-drawer {
  display: flex;
  flex-direction: column;
  gap: 5px;
  margin-top: 2px;
  padding-top: 6px;
  border-top: 1px solid color-mix(in srgb, var(--border, rgba(127, 127, 127, 0.22)) 70%, transparent);
}
.tg-srv-log-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}
.tg-srv-seg {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 7px;
  background: color-mix(in srgb, var(--foreground, #1f2328) 5%, transparent);
}
.tg-srv-seg-btn {
  height: 20px;
  padding: 0 7px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--muted-foreground, #656d76);
  font: inherit;
  font-size: 11px;
  font-weight: var(--agy-fw-medium, 500);
  cursor: pointer;
  white-space: nowrap;
}
.tg-srv-seg-btn-active {
  background: var(--card, var(--background, #ffffff));
  color: var(--foreground, #1f2328);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}
.tg-srv-input {
  height: 26px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--border, rgba(127, 127, 127, 0.28)) 80%, transparent);
  background: color-mix(in srgb, var(--secondary, rgba(127, 127, 127, 0.08)) 60%, var(--background, #ffffff));
  color: var(--foreground, #1f2328);
  font-size: 11.5px;
  font-family: inherit;
  min-width: 0;
  outline: none;
  transition: border-color 120ms ease;
}
.tg-srv-input:focus {
  border-color: var(--primary, #2563eb);
}
.tg-srv-input-sm {
  height: 24px;
  padding: 0 7px;
  font-size: 11px;
}
.tg-srv-input-grow {
  flex: 1 1 80px;
}
.tg-srv-log-box {
  max-height: 210px;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 6px 8px;
  border-radius: 7px;
  border: 1px solid color-mix(in srgb, var(--border, rgba(127, 127, 127, 0.22)) 70%, transparent);
  background: color-mix(in srgb, var(--foreground, #1f2328) 3.5%, var(--background, #ffffff));
  color: var(--foreground, #1f2328);
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
  font-size: 11px;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-all;
}
.tg-srv-log-box-wide {
  max-height: none;
  flex: 1 1 auto;
}
.tg-srv-log-line {
  padding: 1px 0;
}
.tg-srv-log-stderr {
  color: var(--error, #dc2626);
}
.tg-srv-log-system {
  color: var(--warning, #d97706);
}
.tg-srv-log-empty {
  color: var(--muted-foreground, #656d76);
  font-style: italic;
}
.tg-srv-sub-sec {
  margin-top: 4px;
  padding-top: 6px;
  border-top: 1px solid color-mix(in srgb, var(--border, rgba(127, 127, 127, 0.2)) 70%, transparent);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.tg-srv-sub-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  border: 0;
  background: transparent;
  padding: 2px 0;
  color: var(--muted-foreground, #656d76);
  font: inherit;
  font-size: 11px;
  font-weight: var(--agy-fw-medium, 500);
  cursor: pointer;
}
.tg-srv-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  background: rgba(0, 0, 0, 0.38);
  backdrop-filter: blur(3px);
  -webkit-backdrop-filter: blur(3px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}
.tg-srv-modal {
  width: min(540px, 94vw);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border-radius: 12px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.28));
  background: var(--card, var(--background, #ffffff));
  color: var(--foreground, #1f2328);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.22);
  font-size: 12px;
  overflow: hidden;
}
.tg-srv-modal-wide {
  width: min(880px, 94vw);
  height: min(76vh, 660px);
}
.tg-srv-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.tg-srv-modal-title {
  font-size: 13.5px;
  font-weight: var(--agy-fw-semibold, 600);
}
.tg-srv-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  flex: 1 1 auto;
  overflow: hidden;
}
.tg-srv-form-fields {
  display: flex;
  flex-direction: column;
  gap: 9px;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding-right: 2px;
  flex: 1 1 auto;
}
.tg-srv-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.tg-srv-field-row {
  display: flex;
  gap: 8px;
}
.tg-srv-field-half {
  flex: 1 1 0;
}
.tg-srv-label {
  font-size: 11px;
  font-weight: var(--agy-fw-medium, 500);
  color: var(--muted-foreground, #656d76);
}
.tg-srv-check {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--secondary-foreground, var(--foreground, #1f2328));
  cursor: pointer;
}
.tg-srv-textarea {
  height: auto;
  min-height: 68px;
  padding: 6px 8px;
  resize: vertical;
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
}
.tg-srv-modal-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid color-mix(in srgb, var(--border, rgba(127, 127, 127, 0.2)) 75%, transparent);
}
.tg-srv-foot-right {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}
.tg-srv-groups-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 2px 2px 4px;
}
.tg-srv-group-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 6px;
  border-radius: 7px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.22));
  background: color-mix(in srgb, var(--foreground, #1f2328) 3%, transparent);
}
.tg-srv-group-name {
  font-size: 11px;
  font-weight: 600;
  color: var(--foreground, #1f2328);
}
.tg-srv-group-btn {
  padding: 1px 6px;
  border-radius: 5px;
  border: 1px solid var(--border, rgba(127, 127, 127, 0.28));
  background: transparent;
  color: var(--foreground, #1f2328);
  font: inherit;
  font-size: 10.5px;
  cursor: pointer;
}
.tg-srv-group-btn:disabled {
  opacity: 0.5;
  cursor: default;
}
.tg-srv-meta-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 0 8px 4px 29px;
}
.tg-srv-meta-chip {
  font-size: 10px;
  line-height: 1.3;
  padding: 1px 5px;
  border-radius: 5px;
  border: 1px solid color-mix(in srgb, var(--border, rgba(127, 127, 127, 0.25)) 85%, transparent);
  color: var(--foreground, #1f2328);
  opacity: 0.72;
  font-variant-numeric: tabular-nums;
}
.tg-srv-port-owner-box {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 4px 2px;
  padding: 6px 8px;
  border-radius: 8px;
  border: 1px solid color-mix(in srgb, var(--error, #dc2626) 45%, transparent);
  background: color-mix(in srgb, var(--error, #dc2626) 7%, transparent);
}
.tg-srv-port-owner-text {
  font-size: 11px;
  color: var(--foreground, #1f2328);
  word-break: break-word;
  white-space: pre-wrap;
}
.tg-srv-port-owner-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
`;

  function readBoolStorage(key, fallback) {
    try {
      if (typeof localStorage === 'undefined') return fallback;
      const val = localStorage.getItem(key);
      if (val === '0' || val === 'false') return false;
      if (val === '1' || val === 'true') return true;
      return fallback;
    } catch {
      return fallback;
    }
  }

  function writeBoolStorage(key, value) {
    try {
      if (typeof localStorage === 'undefined') return;
      localStorage.setItem(key, value ? '1' : '0');
    } catch {
      // 存储不可用时静默忽略
    }
  }

  function normalizePathKey(p) {
    return String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }

  function extractConversationId(pathname) {
    const raw = String(pathname || '');
    const forkMatch = raw.match(/^\/forked\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})/);
    if (forkMatch) return forkMatch[2];
    const match = raw.match(/^\/c\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})/);
    return match ? match[1] : '';
  }

  function isCloudRemoteUri(rawUri) {
    if (typeof rawUri !== 'string') return false;
    return /^(?:https?:|cloud:|remote:|antigravity-cloud:|gcp:)/i.test(rawUri.trim());
  }

  function uriToLocalPath(rawUri) {
    if (typeof rawUri !== 'string') return '';
    const trimmed = rawUri.trim();
    if (!trimmed) return '';
    if (/^(?:vscode-remote|ssh):/i.test(trimmed)) {
      return '';
    }
    if (/^file:\/\//i.test(trimmed)) {
      let rest = trimmed.replace(/^file:\/\//i, '');
      if (/^localhost\//i.test(rest)) {
        rest = rest.slice('localhost'.length);
      }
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

  function detectSshRemote(rawUri) {
    try {
      if (globalThis.sshRemote && globalThis.sshRemote.kind === 'ssh') {
        return true;
      }
    } catch {
      // 忽略访问异常
    }
    const title = typeof document !== 'undefined' ? String(document.title || '') : '';
    if (/\(SSH:\s*[^)]+\)|\[SSH:\s*[^\]]+\]/i.test(title)) {
      return true;
    }
    if (typeof rawUri === 'string' && /^(?:vscode-remote:\/\/ssh-remote|ssh:\/\/)/i.test(rawUri.trim())) {
      return true;
    }
    return false;
  }

  let cachedStore = null;
  let lastActiveInteractionEl = null;

  function isElementConnected(el) {
    if (!el || typeof el !== 'object') return false;
    if (typeof el.isConnected === 'boolean') return el.isConnected;
    let cur = el;
    let hops = 0;
    while (cur && hops < 64) {
      if (typeof document !== 'undefined' && (cur === document.body || cur === document.documentElement)) {
        return true;
      }
      cur = cur.parentNode || null;
      hops += 1;
    }
    return false;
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
      if (refDepths.has(cur)) {
        return refDepths.get(cur);
      }
      cur = cur.parentNode || null;
      hops += 1;
    }
    return Infinity;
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

  function resolveConversationIdForOverview(activeOv) {
    if (!activeOv) return '';
    const host = typeof activeOv.closest === 'function'
      ? activeOv.closest('[data-testid="overview-panel-host"]')
      : null;
    const input = findMessageInputNode(host);
    for (const node of [activeOv, host, input]) {
      const cid = extractConversationIdFromNodeFiber(node);
      if (cid) return cid;
    }
    return '';
  }

  function queryOverviewCandidates() {
    if (typeof document === 'undefined') return [];
    if (typeof document.querySelectorAll === 'function') {
      try {
        return Array.from(document.querySelectorAll(OVERVIEW_SELECTOR));
      } catch {
        // 回退 querySelector
      }
    }
    if (typeof document.querySelector === 'function') {
      const one = document.querySelector(OVERVIEW_SELECTOR);
      return one ? [one] : [];
    }
    return [];
  }

  function getActiveInteractionRef() {
    if (isElementConnected(lastActiveInteractionEl)) {
      return lastActiveInteractionEl;
    }
    if (typeof document !== 'undefined' && document.activeElement && isElementConnected(document.activeElement)) {
      if (document.activeElement !== document.body && document.activeElement !== document.documentElement) {
        return document.activeElement;
      }
    }
    return null;
  }

  function pickActiveOverviewPanel(preferredHost) {
    const all = queryOverviewCandidates();
    if (all.length <= 1) return all[0] || null;
    const visible = all.filter(isElementLikelyVisible);
    const pool = visible.length > 0 ? visible : all;
    if (pool.length === 1) return pool[0];

    let narrowedPool = pool;
    const refNode = getActiveInteractionRef();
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

    if (preferredHost && narrowedPool.includes(preferredHost)) {
      return preferredHost;
    }
    let focusedConvId = '';
    const store = findReduxStore();
    if (store) {
      try {
        focusedConvId = extractFocusedPaneCascadeId(store.getState());
      } catch {
        focusedConvId = '';
      }
    }
    const pathname = typeof location !== 'undefined' ? String(location.pathname || '') : '';
    const urlConvId = extractConversationId(pathname);
    const preferredConvId = focusedConvId || urlConvId;
    if (preferredConvId) {
      for (const cand of narrowedPool) {
        if (resolveConversationIdForOverview(cand) === preferredConvId) {
          return cand;
        }
      }
    }
    return narrowedPool[0];
  }

  function findReduxStore() {
    if (cachedStore && typeof cachedStore.getState === 'function') {
      try {
        cachedStore.getState();
        return cachedStore;
      } catch {
        cachedStore = null;
      }
    }
    if (typeof document === 'undefined') return null;

    const seeds = [];
    if (typeof document.getElementById === 'function') {
      const rootEl = document.getElementById('root');
      if (rootEl) seeds.push(rootEl);
      const appEl = document.getElementById('app');
      if (appEl) seeds.push(appEl);
    }
    if (document.body) {
      if (document.body.firstElementChild) seeds.push(document.body.firstElementChild);
      seeds.push(document.body);
    }

    const queue = [];
    for (const el of seeds) {
      if (!el || typeof el !== 'object') continue;
      const keys = Object.keys(el);
      for (const k of keys) {
        if (k.startsWith('__reactFiber$') || k.startsWith('__reactContainer$')) {
          if (el[k]) queue.push(el[k]);
        }
      }
    }

    const visited = new Set();
    let scanned = 0;
    while (queue.length > 0 && scanned < 2500) {
      const fiber = queue.shift();
      if (!fiber || typeof fiber !== 'object' || visited.has(fiber)) continue;
      visited.add(fiber);
      scanned += 1;

      const candidates = [
        fiber.memoizedProps && fiber.memoizedProps.store,
        fiber.memoizedProps && fiber.memoizedProps.value && fiber.memoizedProps.value.store,
        fiber.stateNode && fiber.stateNode.store
      ];
      for (const cand of candidates) {
        if (cand && typeof cand.getState === 'function') {
          cachedStore = cand;
          return cand;
        }
      }
      if (fiber.child) queue.push(fiber.child);
      if (fiber.sibling) queue.push(fiber.sibling);
      if (fiber.return) queue.push(fiber.return);
    }
    return null;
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

  function extractSummaryWorkspaceUri(summary) {
    if (!summary || typeof summary !== 'object') return '';
    // Antigravity v2.39+ Worktree 分叉的真实路径在 trajectoryMetadata.workspaceUris / workspaceUris，
    // 而 summary.workspaces[0] 仍可能保留原仓库路径，必须优先读取 workspaceUris。
    const uriArrays = [
      summary.trajectoryMetadata && summary.trajectoryMetadata.workspaceUris,
      summary.workspaceUris
    ];
    let firstRawUri = '';
    for (const arr of uriArrays) {
      if (!Array.isArray(arr)) continue;
      for (const item of arr) {
        if (typeof item !== 'string' || !item.trim()) continue;
        const trimmed = item.trim();
        if (!firstRawUri) firstRawUri = trimmed;
        if (!isCloudRemoteUri(trimmed) && uriToLocalPath(trimmed)) {
          return trimmed;
        }
      }
    }
    if (firstRawUri) return firstRawUri;

    const lists = [
      summary.trajectoryMetadata && summary.trajectoryMetadata.workspaces,
      summary.workspaces
    ];
    for (const wsList of lists) {
      if (Array.isArray(wsList) && wsList.length > 0) {
        const ws = wsList[0];
        if (ws && typeof ws === 'object') {
          const uri =
            ws.workspaceFolderAbsoluteUri ||
            ws.gitRootAbsoluteUri ||
            ws.absoluteUri ||
            ws.cwdUri ||
            ws.uri;
          if (typeof uri === 'string' && uri.trim()) return uri.trim();
        }
      }
    }
    const direct =
      summary.workspaceFolderAbsoluteUri ||
      summary.gitRootAbsoluteUri ||
      summary.absoluteUri ||
      summary.cwdUri;
    return typeof direct === 'string' ? direct.trim() : '';
  }

  function isCloudRemoteSession(rootState, conversationId, summary, rawUri) {
    // 绝不单独以 trajectoryMetadata.environmentId !== '' 判定云端：本地 Worktree 分叉同样携带 environmentId 且 cloud: false
    if (summary && typeof summary === 'object') {
      if (summary.cloud === true || summary.offlineRemoteControlCache === true) return true;
      const meta = summary.trajectoryMetadata;
      if (meta && typeof meta === 'object' && (meta.cloud === true || meta.offlineRemoteControlCache === true)) {
        return true;
      }
    }
    const ext = rootState && rootState.trajectorySummaries && rootState.trajectorySummaries.externalSummaries;
    if (conversationId && ext && typeof ext === 'object') {
      if (ext instanceof Map) {
        if (ext.has(conversationId)) return true;
      } else if (Object.prototype.hasOwnProperty.call(ext, conversationId)) {
        return true;
      }
    }
    if (rawUri && isCloudRemoteUri(rawUri)) {
      return true;
    }
    return false;
  }

  function hasSplitPaneHosts() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
      return false;
    }
    try {
      return document.querySelectorAll('[data-testid="overview-panel-host"]').length > 1;
    } catch {
      return false;
    }
  }

  function resolveWorkspaceContext(preferredOverview) {
    const pathname = typeof location !== 'undefined' ? String(location.pathname || '') : '';
    let conversationId = extractConversationId(pathname);
    const allOverviews = queryOverviewCandidates();
    let rootState = null;
    let summaries = null;
    const store = findReduxStore();
    if (store) {
      try {
        rootState = store.getState();
        summaries = rootState && rootState.trajectorySummaries && rootState.trajectorySummaries.summaries;
      } catch {
        rootState = null;
        summaries = null;
      }
    }
    const inSplitView = allOverviews.length > 1 || (allOverviews.length === 1 && hasSplitPaneHosts());
    if (inSplitView) {
      const activeOv = preferredOverview || pickActiveOverviewPanel(rootSection && rootSection.parentNode);
      const paneConvId = resolveConversationIdForOverview(activeOv);
      if (paneConvId && (!summaries || summaries[paneConvId])) {
        conversationId = paneConvId;
      } else {
        const focusedConvId = extractFocusedPaneCascadeId(rootState);
        if (focusedConvId && (!summaries || summaries[focusedConvId])) {
          conversationId = focusedConvId;
        }
      }
    } else if (/^\/forked\//.test(pathname)) {
      const focusedConvId = extractFocusedPaneCascadeId(rootState);
      if (focusedConvId && (!summaries || summaries[focusedConvId])) {
        conversationId = focusedConvId;
      }
    }
    let summary = null;
    let rawUri = '';
    if (conversationId && summaries) {
      summary = summaries[conversationId] || null;
      rawUri = extractSummaryWorkspaceUri(summary);
    }
    const isCloudRemote = isCloudRemoteSession(rootState, conversationId, summary, rawUri);
    const isSshRemote = !isCloudRemote && detectSshRemote(rawUri);
    const workspaceRoot = (isSshRemote || isCloudRemote) ? '' : uriToLocalPath(rawUri);
    return {
      conversationId,
      rawUri,
      workspaceRoot,
      isSshRemote,
      isCloudRemote
    };
  }

  function parseArgsString(raw) {
    const text = String(raw || '').trim();
    if (!text) return [];
    const args = [];
    let current = '';
    let quote = '';
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quote) {
        if (ch === quote) {
          quote = '';
        } else if (ch === '\\' && quote === '"' && i + 1 < text.length) {
          i += 1;
          current += text[i];
        } else {
          current += ch;
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (/\s/.test(ch)) {
        if (current) {
          args.push(current);
          current = '';
        }
        continue;
      }
      current += ch;
    }
    if (current) args.push(current);
    return args;
  }

  function formatArgsString(args) {
    if (!Array.isArray(args) || args.length === 0) return '';
    return args.map((arg) => {
      const s = String(arg);
      return /\s/.test(s) ? '"' + s.replace(/"/g, '\\"') + '"' : s;
    }).join(' ');
  }

  function parseEnvLines(raw) {
    const out = {};
    const lines = String(raw || '').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) {
        throw new Error('环境变量每行必须为 KEY=VALUE 格式：' + trimmed);
      }
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1);
      out[key] = val;
    }
    return out;
  }

  function formatEnvLines(envObj) {
    if (!envObj || typeof envObj !== 'object') return '';
    return Object.entries(envObj).map(([k, v]) => k + '=' + String(v)).join('\n');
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
    if (typeof document === 'undefined' || !document.body) return false;
    try {
      const ta = document.createElement('textarea');
      ta.value = value;
      ta.setAttribute('readonly', 'readonly');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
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
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICON_PATHS = {
    chevron: ['M6 3.5L10.5 8L6 12.5'],
    plus: ['M8 3.5V12.5', 'M3.5 8H12.5'],
    detect: ['M12.5 8A4.5 4.5 0 1 1 11 4.6', 'M12.5 3.2V6H9.7'],
    server: [
      'M3 3.5A1.5 1.5 0 0 1 4.5 2H11.5A1.5 1.5 0 0 1 13 3.5V6.5A1.5 1.5 0 0 1 11.5 8H4.5A1.5 1.5 0 0 1 3 6.5Z',
      'M3 9.5A1.5 1.5 0 0 1 4.5 8H11.5A1.5 1.5 0 0 1 13 9.5V12.5A1.5 1.5 0 0 1 11.5 14H4.5A1.5 1.5 0 0 1 3 12.5Z',
      'M5.5 5H5.51',
      'M5.5 11H5.51'
    ],
    play: ['M5 3.5L12.2 8L5 12.5Z'],
    close: ['M4.5 4.5L11.5 11.5', 'M11.5 4.5L4.5 11.5']
  };

  function makeSvgIcon(name, size) {
    const px = size || 14;
    const createSvgNode = typeof document.createElementNS === 'function'
      ? (tag) => document.createElementNS(SVG_NS, tag)
      : (tag) => document.createElement(tag);
    const svg = createSvgNode('svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', String(px));
    svg.setAttribute('height', String(px));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', name === 'server' ? '1.35' : '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    if (name === 'stop') {
      const rect = createSvgNode('rect');
      rect.setAttribute('x', '3.5');
      rect.setAttribute('y', '3.5');
      rect.setAttribute('width', '9');
      rect.setAttribute('height', '9');
      rect.setAttribute('rx', '2.2');
      rect.setAttribute('fill', 'currentColor');
      rect.setAttribute('stroke', 'none');
      svg.appendChild(rect);
      return svg;
    }
    const paths = ICON_PATHS[name] || [];
    for (const d of paths) {
      const p = createSvgNode('path');
      p.setAttribute('d', d);
      if (name === 'play') {
        p.setAttribute('fill', 'currentColor');
        p.setAttribute('stroke', 'none');
      }
      svg.appendChild(p);
    }
    return svg;
  }

  function makeIconBtn(iconName, title, className, onClick) {
    const btn = makeEl('button', className || 'tg-srv-icon-btn');
    btn.type = 'button';
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.appendChild(makeSvgIcon(iconName, 13));
    if (typeof onClick === 'function') {
      btn.addEventListener('click', onClick);
    }
    return btn;
  }

  function formatStatusLabel(status) {
    switch (status) {
      case 'running':
        return '运行中';
      case 'attached':
        return '已附着';
      case 'starting':
        return '正在启动...';
      case 'stopping':
        return '正在停止...';
      case 'crashed':
        return '已崩溃';
      default:
        return '已停止';
    }
  }

  const state = {
    active: true,
    open: readBoolStorage(LS_OPEN_KEY, true),
    otherOpen: readBoolStorage(LS_OTHER_OPEN_KEY, false),
    conversationId: '',
    workspaceRoot: '',
    isSshRemote: false,
    isCloudRemote: false,
    loading: false,
    loadedWorkspaceKey: '',
    loadingWorkspaceKey: '',
    needsRefresh: false,
    lastErrorAt: 0,
    autoRetryCount: 0,
    error: '',
    servers: [],
    detected: [],
    otherRunning: [],
    groups: {},
    groupSources: {},
    busyGroups: {},
    portOwnerConfirm: null,
    showDetected: false,
    clientSettings: {
      enabled: true,
      globalEnabled: true,
      autoDetectEnabled: true,
      showOtherWorkspaces: true,
      maxLogLines: 1000,
      readyTimeoutSec: 30,
      reminders: {
        titleBadgeEnabled: true,
        systemNotificationEnabled: false
      }
    },
    busyNames: {},
    openLogName: '',
    logData: {
      name: '',
      status: 'stopped',
      actualPort: null,
      url: '',
      nextSeq: 1,
      totalBuffered: 0,
      lines: []
    },
    logStreamFilter: 'all',
    logGrep: '',
    wideLogOpen: false,
    formState: null
  };

  let rpcSeq = 0;
  const pendingRpcs = new Map();
  const eventListeners = new Set();
  const cleanupListeners = new Set();
  const ownNodeGetters = new Set();
  const syncListeners = new Set();
  let rootSection = null;
  let modalBackdrop = null;
  let styleEl = null;
  let observer = null;
  let contextTimer = null;
  let mountDebounceTimer = null;
  let origPushState = null;
  let origReplaceState = null;
  let refreshTicket = 0;
  let baselineDocumentTitle = '';
  let appliedTitlePrefix = '';
  let reminderUnreadCount = 0;

  function applyClientSettings(patch) {
    if (!patch || typeof patch !== 'object') return;
    const prevReminders = (state.clientSettings && state.clientSettings.reminders && typeof state.clientSettings.reminders === 'object')
      ? state.clientSettings.reminders
      : { titleBadgeEnabled: true, systemNotificationEnabled: false };
    const nextSettings = Object.assign({}, state.clientSettings, patch);
    const insRem = patch.insights && typeof patch.insights === 'object' && patch.insights.reminders && typeof patch.insights.reminders === 'object'
      ? patch.insights.reminders
      : null;
    const rawRem = insRem || (patch.reminders && typeof patch.reminders === 'object' ? patch.reminders : null);
    nextSettings.reminders = {
      titleBadgeEnabled: rawRem && typeof rawRem.titleBadgeEnabled === 'boolean'
        ? rawRem.titleBadgeEnabled
        : (prevReminders.titleBadgeEnabled !== false),
      systemNotificationEnabled: rawRem && typeof rawRem.systemNotificationEnabled === 'boolean'
        ? rawRem.systemNotificationEnabled
        : (prevReminders.systemNotificationEnabled === true)
    };
    state.clientSettings = nextSettings;
  }

  function syncDocumentTitleBadge(rawCount) {
    const count = Math.max(0, Math.round(Number(rawCount) || 0));
    reminderUnreadCount = count;
    if (typeof document === 'undefined') return;
    const rawTitle = String(document.title || '');
    if (appliedTitlePrefix && rawTitle.startsWith(appliedTitlePrefix)) {
      baselineDocumentTitle = rawTitle.slice(appliedTitlePrefix.length);
    } else if (!appliedTitlePrefix) {
      baselineDocumentTitle = rawTitle;
    } else if (rawTitle !== appliedTitlePrefix + baselineDocumentTitle) {
      baselineDocumentTitle = rawTitle;
    }
    const badgeEnabled = state.clientSettings?.reminders?.titleBadgeEnabled !== false;
    if (count > 0 && badgeEnabled) {
      const nextPrefix = '(' + count + ') ';
      document.title = nextPrefix + baselineDocumentTitle;
      appliedTitlePrefix = nextPrefix;
    } else if (appliedTitlePrefix) {
      document.title = baselineDocumentTitle;
      appliedTitlePrefix = '';
    }
  }

  function ackActiveReminders(conversationId, opts) {
    const clearAll = Boolean(opts && opts.all) || !conversationId;
    if (!state.active || (!clearAll && reminderUnreadCount <= 0 && !(opts && opts.force))) return;
    if (clearAll && reminderUnreadCount <= 0) return;
    if (clearAll) syncDocumentTitleBadge(0);
    const params = clearAll ? { all: true } : { conversationId: String(conversationId) };
    void callHost('panel.ackReminder', params).then((res) => {
      if (state.active && res && typeof res.unreadCount === 'number') {
        syncDocumentTitleBadge(res.unreadCount);
      }
    }).catch(() => {});
  }

  function handleReminderBroadcast(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (!state.clientSettings.reminders || typeof state.clientSettings.reminders !== 'object') {
      state.clientSettings.reminders = { titleBadgeEnabled: true, systemNotificationEnabled: false };
    }
    if (typeof payload.titleBadgeEnabled === 'boolean') {
      state.clientSettings.reminders.titleBadgeEnabled = payload.titleBadgeEnabled;
    }
    if (typeof payload.systemNotificationEnabled === 'boolean') {
      state.clientSettings.reminders.systemNotificationEnabled = payload.systemNotificationEnabled;
    }
    const nextCount = typeof payload.unreadCount === 'number' && Number.isFinite(payload.unreadCount)
      ? Math.max(0, Math.round(payload.unreadCount))
      : (reminderUnreadCount + 1);
    syncDocumentTitleBadge(nextCount);

    const allowSystemNotif = Boolean(
      payload.systemNotificationEnabled === true &&
      state.clientSettings.reminders.systemNotificationEnabled !== false &&
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted'
    );
    if (allowSystemNotif) {
      try {
        const notif = new Notification(String(payload.title || '天工提醒'), {
          body: String(payload.message || ''),
          tag: payload.id ? 'tg-rem-' + String(payload.id) : 'tiangong-reminder'
        });
        if (notif) {
          notif.onclick = () => {
            try {
              if (typeof window !== 'undefined' && typeof window.focus === 'function') {
                window.focus();
              }
            } catch {
              // 忽略聚焦异常
            }
            ackActiveReminders(payload.conversationId, payload.conversationId ? { force: true } : { all: true });
          };
        }
      } catch {
        // 忽略通知构造异常
      }
    }
  }

  function handleReminderClearedBroadcast(payload) {
    const nextCount = payload && typeof payload === 'object' && typeof payload.unreadCount === 'number'
      ? Math.max(0, Math.round(payload.unreadCount))
      : 0;
    syncDocumentTitleBadge(nextCount);
  }

  function onWindowFocus() {
    if (!state.active) return;
    ackActiveReminders('', { all: true });
  }

  function callHost(method, params, timeoutMs) {
    if (!state.active) {
      return Promise.reject(new Error('天工概览面板客户端已卸载'));
    }
    if (typeof globalThis.__tiangongHost !== 'function') {
      return Promise.reject(new Error('天工 CDP 桥接尚未就绪'));
    }
    const id = 'tg-' + (++rpcSeq) + '-' + Date.now();
    const startWaitMs = (Number(state.clientSettings.readyTimeoutSec) > 0
      ? Number(state.clientSettings.readyTimeoutSec) + 10
      : 40) * 1000;
    const longWaitMs = Math.max(60000, startWaitMs);
    const statisticsRequest = method === 'insights.overview' || (method === 'panel.getState' && params?.refreshQuota === true);
    const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : (method === 'servers.start'
        ? startWaitMs
        : (method === 'servers.startGroup' || method === 'servers.killPortOwner' ? longWaitMs : (statisticsRequest ? 305000 : 15000)));

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpcs.delete(id);
        reject(new Error('天工桥接调用超时：' + method));
      }, waitMs);
      pendingRpcs.set(id, { resolve, reject, timer });
      try {
        globalThis.__tiangongHost(JSON.stringify({ id, method, params: params || {} }));
      } catch (err) {
        clearTimeout(timer);
        pendingRpcs.delete(id);
        reject(err);
      }
    });
  }

  function getFilteredLogLines() {
    const lines = Array.isArray(state.logData.lines) ? state.logData.lines : [];
    const grepLower = state.logGrep.trim().toLowerCase();
    return lines.filter((item) => {
      if (state.logStreamFilter === 'stderr' && item.stream !== 'stderr') return false;
      if (grepLower && !String(item.text || '').toLowerCase().includes(grepLower)) return false;
      return true;
    });
  }

  function renderLogLinesInto(container) {
    if (!container) return;
    const nearBottom = container.scrollHeight - container.scrollTop - container.clientHeight <= 24;
    clearChildren(container);
    const lines = getFilteredLogLines();
    if (lines.length === 0) {
      container.appendChild(makeEl('div', 'tg-srv-log-empty', '暂无匹配日志输出'));
      return;
    }
    const frag = document.createDocumentFragment();
    for (const line of lines) {
      const cls = line.stream === 'stderr'
        ? 'tg-srv-log-line tg-srv-log-stderr'
        : (line.stream === 'system' ? 'tg-srv-log-line tg-srv-log-system' : 'tg-srv-log-line');
      frag.appendChild(makeEl('div', cls, line.text || ''));
    }
    container.appendChild(frag);
    if (nearBottom) {
      container.scrollTop = container.scrollHeight;
    }
  }

  function updateLiveLogBoxes() {
    if (rootSection && typeof rootSection.querySelector === 'function') {
      const inlineBox = rootSection.querySelector('[data-tg-log-viewport="inline"]');
      if (inlineBox) renderLogLinesInto(inlineBox);
    }
    if (modalBackdrop && typeof modalBackdrop.querySelector === 'function') {
      const wideBox = modalBackdrop.querySelector('[data-tg-log-viewport="wide"]');
      if (wideBox) renderLogLinesInto(wideBox);
    }
  }

  function handleServerStateEvent(payload) {
    if (!payload) return;
    if (
      payload.refresh &&
      payload.workspaceRoot &&
      state.workspaceRoot &&
      normalizePathKey(payload.workspaceRoot) === normalizePathKey(state.workspaceRoot)
    ) {
      if (rootSection && rootSection.parentNode) {
        void refreshWorkspace();
      } else {
        state.needsRefresh = true;
      }
      return;
    }
    if (!payload.server) return;
    const srv = payload.server;
    const sameWs = state.workspaceRoot &&
      normalizePathKey(srv.workspaceRoot) === normalizePathKey(state.workspaceRoot);

    if (sameWs) {
      const idx = state.servers.findIndex((item) => item.name === srv.name);
      if (idx >= 0) {
        state.servers[idx] = srv;
      } else {
        void refreshWorkspace();
        return;
      }
      if (state.openLogName === srv.name) {
        state.logData.status = srv.status;
        state.logData.actualPort = srv.actualPort;
        state.logData.url = srv.url;
      }
    } else {
      const isActive = srv.status === 'starting' || srv.status === 'running' || srv.status === 'stopping' || srv.status === 'attached';
      const idx = state.otherRunning.findIndex((item) => item.instanceKey === srv.instanceKey);
      if (isActive) {
        if (idx >= 0) state.otherRunning[idx] = srv;
        else state.otherRunning.push(srv);
      } else if (idx >= 0) {
        state.otherRunning.splice(idx, 1);
      }
    }
    renderPanel();
  }

  function handleServerLogsEvent(payload) {
    if (!payload || !Array.isArray(payload.lines) || payload.lines.length === 0) return;
    if (!state.openLogName || payload.name !== state.openLogName) return;
    if (normalizePathKey(payload.workspaceRoot) !== normalizePathKey(state.workspaceRoot)) return;

    const maxLines = state.clientSettings.maxLogLines || 1000;
    const existing = Array.isArray(state.logData.lines) ? state.logData.lines : [];
    let lastSeq = existing.length > 0 ? existing[existing.length - 1].seq : 0;
    let changed = false;
    for (const line of payload.lines) {
      if (!line || typeof line.seq !== 'number') continue;
      if (existing.length > 0 && line.seq === lastSeq) {
        existing[existing.length - 1] = line;
        changed = true;
      } else if (line.seq > lastSeq) {
        existing.push(line);
        lastSeq = line.seq;
        changed = true;
      }
    }
    if (!changed) return;
    if (existing.length > maxLines) {
      existing.splice(0, existing.length - maxLines);
    }
    state.logData.lines = existing;
    if (typeof payload.nextSeq === 'number') {
      state.logData.nextSeq = payload.nextSeq;
    }
    updateLiveLogBoxes();
  }

  function handleIncomingMessage(msg) {
    if (!state.active || !msg || typeof msg !== 'object') return;
    if (msg.type === 'response' && typeof msg.id === 'string') {
      const entry = pendingRpcs.get(msg.id);
      if (!entry) return;
      pendingRpcs.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        const err = new Error(msg.error || '操作失败');
        err.code = msg.code || 'RPC_ERROR';
        entry.reject(err);
      }
      return;
    }
    if (msg.type === 'event') {
      if (msg.event === 'server-state') {
        handleServerStateEvent(msg.payload);
      } else if (msg.event === 'server-logs') {
        handleServerLogsEvent(msg.payload);
      } else if (msg.event === 'reminder') {
        handleReminderBroadcast(msg.payload);
      } else if (msg.event === 'reminder-cleared') {
        handleReminderClearedBroadcast(msg.payload);
      } else if (msg.event === 'settings-changed' && msg.payload) {
        const prevEnabled = state.clientSettings.enabled !== false;
        const prevAutoDetect = state.clientSettings.autoDetectEnabled !== false;
        applyClientSettings(msg.payload);
        syncDocumentTitleBadge(reminderUnreadCount);
        const nextEnabled = state.clientSettings.enabled !== false;
        const nextAutoDetect = state.clientSettings.autoDetectEnabled !== false;
        if (!nextEnabled) {
          unmountOverviewSection();
        } else if (!prevEnabled || prevAutoDetect !== nextAutoDetect) {
          syncContextAndRefresh(true);
        } else {
          renderPanel();
        }
      }
      for (const listener of eventListeners) {
        try {
          listener(msg.event, msg.payload);
        } catch {
          // 忽略子模块事件监听异常
        }
      }
    }
  }

  async function refreshWorkspace(forceDetect) {
    if (!state.active || state.isSshRemote || state.isCloudRemote || !state.workspaceRoot) return;
    const targetWorkspace = state.workspaceRoot;
    const targetWsKey = normalizePathKey(targetWorkspace);
    const ticket = ++refreshTicket;
    const hasExistingList =
      state.loadedWorkspaceKey === targetWsKey &&
      (state.servers.length > 0 || state.detected.length > 0);
    state.loading = true;
    state.loadingWorkspaceKey = targetWsKey;
    state.needsRefresh = false;
    state.error = '';
    if (!hasExistingList) {
      renderPanel();
    }
    try {
      const res = await callHost('servers.list', {
        workspaceRoot: targetWorkspace,
        includeDetected: forceDetect ? true : state.clientSettings.autoDetectEnabled
      });
      if (
        !state.active ||
        ticket !== refreshTicket ||
        normalizePathKey(state.workspaceRoot) !== targetWsKey
      ) {
        return;
      }
      state.servers = Array.isArray(res && res.servers) ? res.servers : [];
      state.detected = Array.isArray(res && res.detected) ? res.detected : [];
      state.otherRunning = Array.isArray(res && res.otherRunning) ? res.otherRunning : [];
      state.groups = (res && res.groups && typeof res.groups === 'object') ? res.groups : {};
      state.groupSources = (res && res.groupSources && typeof res.groupSources === 'object') ? res.groupSources : {};
      if (res && res.settings) {
        applyClientSettings(res.settings);
      }
      state.loadedWorkspaceKey = targetWsKey;
      state.loadingWorkspaceKey = '';
      state.loading = false;
      state.lastErrorAt = 0;
      state.autoRetryCount = 0;
      renderPanel();
    } catch (err) {
      if (
        !state.active ||
        ticket !== refreshTicket ||
        normalizePathKey(state.workspaceRoot) !== targetWsKey
      ) {
        return;
      }
      state.loadingWorkspaceKey = '';
      state.loading = false;
      state.lastErrorAt = Date.now();
      state.error = err && err.message ? err.message : '加载服务器列表失败';
      renderPanel();
    }
  }

  async function loadServerLogs(name) {
    const targetWs = state.workspaceRoot;
    if (!targetWs || !name) return;
    try {
      const res = await callHost('servers.logs', {
        workspaceRoot: targetWs,
        name,
        tail: 300
      });
      if (!state.active || state.openLogName !== name || state.workspaceRoot !== targetWs) return;
      state.logData = {
        name,
        status: res.status || 'stopped',
        actualPort: res.actualPort ?? null,
        url: res.url || '',
        nextSeq: res.nextSeq || 1,
        totalBuffered: res.totalBuffered || 0,
        lines: Array.isArray(res.lines) ? res.lines : []
      };
      renderPanel();
      if (state.wideLogOpen) renderModal();
    } catch (err) {
      if (!state.active || state.openLogName !== name || state.workspaceRoot !== targetWs) return;
      state.error = err && err.message ? err.message : '读取日志失败';
      renderPanel();
    }
  }

  function openLogDrawer(srv) {
    state.openLogName = srv.name;
    state.logData = {
      name: srv.name,
      status: srv.status,
      actualPort: srv.actualPort,
      url: srv.url,
      nextSeq: 1,
      totalBuffered: 0,
      lines: []
    };
    renderPanel();
    void loadServerLogs(srv.name);
  }

  async function runServerAction(name, actionFn) {
    state.busyNames[name] = true;
    state.error = '';
    renderPanel();
    try {
      await actionFn();
    } catch (err) {
      state.error = err && err.message ? err.message : '操作失败';
    } finally {
      delete state.busyNames[name];
      if (state.active) {
        renderPanel();
      }
    }
  }

  async function handleStartServer(name, restart, explicitWs) {
    const targetWs = explicitWs || state.workspaceRoot;
    if (!targetWs) return;
    await runServerAction(name, async () => {
      await callHost('servers.start', {
        workspaceRoot: targetWs,
        name,
        restart: Boolean(restart),
        waitForReady: true
      });
      if (state.active && state.workspaceRoot === targetWs) {
        await refreshWorkspace();
      }
    });
  }

  async function handleStopServer(workspaceRoot, name) {
    const busyKey = workspaceRoot + '::' + name;
    await runServerAction(busyKey, async () => {
      await callHost('servers.stop', { workspaceRoot, name });
      await refreshWorkspace();
    });
  }

  async function handleImportDetected(candidate, autoStart) {
    const config = {
      name: candidate.name,
      runtimeExecutable: candidate.runtimeExecutable || undefined,
      runtimeArgs: Array.isArray(candidate.runtimeArgs) ? candidate.runtimeArgs : [],
      cwd: candidate.cwd || undefined,
      port: Number.isInteger(candidate.port) ? candidate.port : null,
      autoPort: candidate.autoPort !== false,
      env: candidate.env && typeof candidate.env === 'object' ? candidate.env : {},
      url: candidate.url || undefined
    };
    await runServerAction('detect:' + candidate.name, async () => {
      await callHost('servers.configure', {
        workspaceRoot: state.workspaceRoot,
        action: 'upsert',
        target: 'launch.json',
        config
      });
      await refreshWorkspace();
      if (autoStart) {
        await callHost('servers.start', {
          workspaceRoot: state.workspaceRoot,
          name: config.name,
          waitForReady: true
        });
        await refreshWorkspace();
      }
    });
  }

  function openCreateForm() {
    state.wideLogOpen = false;
    state.formState = {
      mode: 'create',
      originalName: '',
      originalSource: '',
      workspaceRoot: state.workspaceRoot,
      error: '',
      submitting: false,
      values: {
        name: '',
        runMode: 'command',
        runtimeExecutable: '',
        runtimeArgs: '',
        cwd: '',
        port: '',
        autoPort: true,
        url: '',
        envText: '',
        target: 'launch.json'
      }
    };
    renderModal();
  }

  function openEditForm(srv) {
    const cfg = srv && srv.config ? srv.config : {};
    const isAttach = !cfg.runtimeExecutable && Boolean(cfg.url);
    state.wideLogOpen = false;
    state.formState = {
      mode: 'edit',
      originalName: srv.name,
      originalSource: srv.source === 'private' ? 'private' : 'launch.json',
      workspaceRoot: state.workspaceRoot,
      error: '',
      submitting: false,
      values: {
        name: cfg.name || srv.name || '',
        runMode: isAttach ? 'attached' : 'command',
        runtimeExecutable: cfg.runtimeExecutable || '',
        runtimeArgs: formatArgsString(cfg.runtimeArgs),
        cwd: cfg.cwd || '',
        port: Number.isInteger(cfg.port) ? String(cfg.port) : '',
        autoPort: cfg.autoPort !== false,
        url: cfg.url || '',
        envText: formatEnvLines(cfg.env),
        target: srv.source === 'private' ? 'private' : 'launch.json'
      }
    };
    renderModal();
  }

  function closeModal() {
    state.wideLogOpen = false;
    state.formState = null;
    if (modalBackdrop) {
      modalBackdrop.remove();
      modalBackdrop = null;
    }
  }

  function buildLogControls(isWide, srv) {
    const bar = makeEl('div', 'tg-srv-log-bar');

    const seg = makeEl('div', 'tg-srv-seg');
    const allBtn = makeEl(
      'button',
      'tg-srv-seg-btn' + (state.logStreamFilter === 'all' ? ' tg-srv-seg-btn-active' : ''),
      '全部'
    );
    allBtn.type = 'button';
    allBtn.addEventListener('click', () => {
      state.logStreamFilter = 'all';
      renderPanel();
      if (state.wideLogOpen) renderModal();
    });

    const errBtn = makeEl(
      'button',
      'tg-srv-seg-btn' + (state.logStreamFilter === 'stderr' ? ' tg-srv-seg-btn-active' : ''),
      '仅错误'
    );
    errBtn.type = 'button';
    errBtn.addEventListener('click', () => {
      state.logStreamFilter = 'stderr';
      renderPanel();
      if (state.wideLogOpen) renderModal();
    });

    seg.appendChild(allBtn);
    seg.appendChild(errBtn);
    bar.appendChild(seg);

    const grepInput = makeEl('input', 'tg-srv-input tg-srv-input-sm tg-srv-input-grow');
    grepInput.type = 'text';
    grepInput.placeholder = '过滤日志...';
    grepInput.value = state.logGrep;
    grepInput.addEventListener('input', (ev) => {
      state.logGrep = ev.target.value || '';
      updateLiveLogBoxes();
    });
    bar.appendChild(grepInput);

    if (!isWide) {
      const expandBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-ghost', '浮窗');
      expandBtn.type = 'button';
      expandBtn.title = '在宽屏浮窗查看完整日志';
      expandBtn.addEventListener('click', () => {
        state.formState = null;
        state.wideLogOpen = true;
        renderModal();
      });
      bar.appendChild(expandBtn);
    }

    const clearBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-ghost', '清空');
    clearBtn.type = 'button';
    clearBtn.addEventListener('click', () => {
      void callHost('servers.clearLogs', {
        workspaceRoot: state.workspaceRoot,
        name: state.openLogName
      }).then(() => {
        state.logData.lines = [];
        updateLiveLogBoxes();
      }).catch(() => {});
    });

    const copyBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-ghost', '复制');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', () => {
      const text = getFilteredLogLines().map((l) => l.text || '').join('\n');
      void copyPlainText(text).then((ok) => {
        if (ok) {
          copyBtn.textContent = '已复制';
          setTimeout(() => {
            copyBtn.textContent = '复制';
          }, 1200);
        }
      });
    });

    bar.appendChild(clearBtn);
    bar.appendChild(copyBtn);

    if (!isWide && srv) {
      const editBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-ghost', '编辑');
      editBtn.type = 'button';
      editBtn.addEventListener('click', () => openEditForm(srv));
      bar.appendChild(editBtn);
    }

    return bar;
  }

  function renderServerRow(srv) {
    const isLogOpen = state.openLogName === srv.name;
    const status = srv.status || 'stopped';
    const isActive = status === 'running' || status === 'starting' || status === 'attached';
    const isTransitional = status === 'starting' || status === 'stopping';
    const isCrashed = status === 'crashed';
    const isStartBusy = Boolean(state.busyNames[srv.name]);
    const isStopBusy = Boolean(state.busyNames[state.workspaceRoot + '::' + srv.name]);

    const card = makeEl('div', 'tg-srv-card' + (isLogOpen ? ' tg-srv-card-expanded' : ''));
    const row = makeEl('div', 'tg-srv-row');

    const toggleLog = () => {
      if (isLogOpen) {
        state.openLogName = '';
        renderPanel();
      } else {
        openLogDrawer(srv);
      }
    };

    // 左侧：服务器图标 + 服务名（点击按需展开/收起日志抽屉）
    const trigger = makeEl('button', 'tg-srv-row-trigger');
    trigger.type = 'button';
    trigger.setAttribute('data-tg-action', 'toggle-log');
    trigger.setAttribute('data-tg-server', srv.name);
    trigger.title = srv.name + '（' + formatStatusLabel(status) + '，点击查看日志）';
    trigger.addEventListener('click', toggleLog);

    const icoWrap = makeEl('span', 'tg-srv-srv-ico tg-srv-srv-ico-' + status);
    icoWrap.appendChild(makeSvgIcon('server', 15));
    if (status === 'running' || status === 'attached') {
      icoWrap.appendChild(makeEl('span', 'tg-srv-ico-status'));
    } else if (isCrashed) {
      icoWrap.appendChild(makeEl('span', 'tg-srv-ico-status tg-srv-ico-status-error'));
    }
    trigger.appendChild(icoWrap);

    const nameEl = makeEl('span', 'tg-srv-name', srv.name);
    trigger.appendChild(nameEl);

    // 右侧：真实状态或端口号 + 人工启停按钮
    const right = makeEl('div', 'tg-srv-row-right');
    const previewUrl = srv.url || (srv.actualPort ? 'http://localhost:' + srv.actualPort : '');
    const displayPort = srv.actualPort || srv.configuredPort;

    if (isTransitional) {
      right.appendChild(makeEl('span', 'tg-srv-status-txt', formatStatusLabel(status)));
    } else if (isCrashed) {
      const crashBtn = makeEl('button', 'tg-srv-status-crashed', '已崩溃');
      crashBtn.type = 'button';
      crashBtn.title = srv.error || '查看崩溃日志';
      crashBtn.addEventListener('click', toggleLog);
      right.appendChild(crashBtn);
    } else if ((status === 'running' || status === 'attached') && previewUrl) {
      const portBtn = makeEl('button', 'tg-srv-port-link', displayPort ? ':' + displayPort : '运行中');
      portBtn.type = 'button';
      portBtn.title = '打开 ' + previewUrl;
      portBtn.addEventListener('click', () => {
        void callHost('servers.openUrl', { url: previewUrl }).catch((err) => {
          state.error = err && err.message ? err.message : '打开浏览器失败';
          renderPanel();
        });
      });
      right.appendChild(portBtn);
    } else if (displayPort) {
      right.appendChild(makeEl('span', 'tg-srv-port-muted', ':' + displayPort));
    } else {
      right.appendChild(makeEl('span', 'tg-srv-status-txt', formatStatusLabel(status)));
    }

    const toggleBtn = makeEl(
      'button',
      'tg-srv-toggle-btn ' + (isActive ? 'tg-srv-toggle-btn-stop' : 'tg-srv-toggle-btn-play')
    );
    toggleBtn.type = 'button';
    toggleBtn.title = isActive ? '停止 ' + srv.name : '启动 ' + srv.name;
    toggleBtn.setAttribute('aria-label', toggleBtn.title);
    toggleBtn.setAttribute('data-tg-action', isActive ? 'stop' : 'start');
    toggleBtn.disabled = isActive ? (isStopBusy || status === 'stopping') : isStartBusy;
    toggleBtn.appendChild(makeSvgIcon(isActive ? 'stop' : 'play', 14));
    toggleBtn.addEventListener('click', () => {
      if (isActive) {
        void handleStopServer(state.workspaceRoot, srv.name);
      } else {
        void handleStartServer(srv.name, false);
      }
    });
    right.appendChild(toggleBtn);

    row.appendChild(trigger);
    row.appendChild(right);
    card.appendChild(row);

    const rc = srv && srv.config && srv.config.readyCheck;
    const ar = srv && srv.config && srv.config.autoRestart;
    if ((rc && typeof rc === 'object') || (ar && ar.enabled) || (srv.portOwner && srv.portOwner.pid)) {
      const metaTags = makeEl('div', 'tg-srv-meta-tags');
      if (rc && typeof rc === 'object') {
        metaTags.appendChild(makeEl(
          'span',
          'tg-srv-meta-chip',
          rc.type === 'http' ? 'HTTP ' + (rc.path || '/') : '日志就绪探测'
        ));
      }
      if (ar && ar.enabled) {
        const tries = Number(srv.autoRestartCount || 0);
        const maxR = Number(ar.maxRetries || 0);
        metaTags.appendChild(makeEl('span', 'tg-srv-meta-chip', '自动重启 ' + tries + '/' + maxR));
      }
      if (srv.portOwner && srv.portOwner.pid) {
        metaTags.appendChild(makeEl('span', 'tg-srv-meta-chip', '占端口 PID ' + srv.portOwner.pid));
      }
      card.appendChild(metaTags);
    }

    if (isCrashed && srv.error && !isLogOpen) {
      const errBar = makeEl('div', 'tg-srv-err-line');
      const errTxt = makeEl('span', 'tg-srv-err-text', srv.error);
      errTxt.title = srv.error;
      errBar.appendChild(errTxt);
      if (displayPort) {
        const diagBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-ghost', '排查端口');
        diagBtn.type = 'button';
        diagBtn.setAttribute('data-tg-action', 'diagnose-port');
        diagBtn.addEventListener('click', () => {
          void handleDiagnosePort(displayPort, srv);
        });
        errBar.appendChild(diagBtn);
      }
      const viewErrLog = makeEl('button', 'tg-srv-btn tg-srv-btn-ghost', '日志');
      viewErrLog.type = 'button';
      viewErrLog.addEventListener('click', toggleLog);
      errBar.appendChild(viewErrLog);
      card.appendChild(errBar);
    }

    if (isLogOpen) {
      const drawer = makeEl('div', 'tg-srv-log-drawer');
      drawer.appendChild(buildLogControls(false, srv));
      const box = makeEl('div', 'tg-srv-log-box');
      box.setAttribute('data-tg-log-viewport', 'inline');
      renderLogLinesInto(box);
      drawer.appendChild(box);
      card.appendChild(drawer);
    }

    return card;
  }

  function renderDetectedCards() {
    const wrap = makeEl('div', 'tg-srv-list');
    for (const cand of state.detected) {
      const card = makeEl('div', 'tg-srv-card');
      const row = makeEl('div', 'tg-srv-row');
      const main = makeEl('div', 'tg-srv-row-main');
      const icoWrap = makeEl('span', 'tg-srv-srv-ico');
      icoWrap.appendChild(makeSvgIcon('server', 15));
      main.appendChild(icoWrap);
      main.appendChild(makeEl('span', 'tg-srv-name', cand.name));

      const right = makeEl('div', 'tg-srv-row-right');
      if (Number.isInteger(cand.port)) {
        right.appendChild(makeEl('span', 'tg-srv-port-muted', ':' + cand.port));
      }
      const busy = Boolean(state.busyNames['detect:' + cand.name]);
      const importBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-ghost', '添加');
      importBtn.type = 'button';
      importBtn.title = '导入到 .tiangong/launch.json';
      importBtn.disabled = busy;
      importBtn.addEventListener('click', () => {
        void handleImportDetected(cand, false);
      });
      right.appendChild(importBtn);

      const startBtn = makeEl('button', 'tg-srv-toggle-btn tg-srv-toggle-btn-play');
      startBtn.type = 'button';
      startBtn.title = '导入并启动 ' + cand.name;
      startBtn.setAttribute('aria-label', startBtn.title);
      startBtn.disabled = busy;
      startBtn.appendChild(makeSvgIcon('play', 14));
      startBtn.addEventListener('click', () => {
        void handleImportDetected(cand, true);
      });
      right.appendChild(startBtn);

      row.appendChild(main);
      row.appendChild(right);
      card.appendChild(row);
      wrap.appendChild(card);
    }
    return wrap;
  }

  function renderOtherWorkspaces() {
    if (state.clientSettings.showOtherWorkspaces === false) return null;
    if (!Array.isArray(state.otherRunning) || state.otherRunning.length === 0) return null;

    const sec = makeEl('div', 'tg-srv-sub-sec');
    const head = makeEl('button', 'tg-srv-sub-head');
    head.type = 'button';
    head.setAttribute('aria-expanded', state.otherOpen ? 'true' : 'false');
    head.appendChild(makeEl('span', '', '其他工作区运行中 (' + state.otherRunning.length + ')'));
    const chevWrap = makeEl('span', 'tg-srv-chevron');
    chevWrap.appendChild(makeSvgIcon('chevron', 11));
    head.appendChild(chevWrap);
    head.addEventListener('click', () => {
      state.otherOpen = !state.otherOpen;
      writeBoolStorage(LS_OTHER_OPEN_KEY, state.otherOpen);
      renderPanel();
    });
    sec.appendChild(head);

    if (state.otherOpen) {
      const list = makeEl('div', 'tg-srv-list');
      for (const srv of state.otherRunning) {
        const card = makeEl('div', 'tg-srv-card');
        const row = makeEl('div', 'tg-srv-row');
        const main = makeEl('div', 'tg-srv-row-main');
        const icoWrap = makeEl('span', 'tg-srv-srv-ico tg-srv-srv-ico-running');
        icoWrap.appendChild(makeSvgIcon('server', 15));
        icoWrap.appendChild(makeEl('span', 'tg-srv-ico-status'));
        main.appendChild(icoWrap);
        main.appendChild(makeEl('span', 'tg-srv-name', srv.name));

        const right = makeEl('div', 'tg-srv-row-right');
        if (srv.url && srv.actualPort) {
          const portBtn = makeEl('button', 'tg-srv-port-link', ':' + srv.actualPort);
          portBtn.type = 'button';
          portBtn.title = (srv.workspaceName ? srv.workspaceName + ' - ' : '') + srv.url;
          portBtn.addEventListener('click', () => {
            void callHost('servers.openUrl', { url: srv.url }).catch(() => {});
          });
          right.appendChild(portBtn);
        } else if (srv.actualPort) {
          right.appendChild(makeEl('span', 'tg-srv-port-muted', ':' + srv.actualPort));
        }

        const stopBtn = makeEl('button', 'tg-srv-toggle-btn tg-srv-toggle-btn-stop');
        stopBtn.type = 'button';
        stopBtn.title = '停止 ' + srv.name;
        stopBtn.setAttribute('aria-label', stopBtn.title);
        stopBtn.disabled = Boolean(state.busyNames[srv.workspaceRoot + '::' + srv.name]);
        stopBtn.appendChild(makeSvgIcon('stop', 14));
        stopBtn.addEventListener('click', () => {
          void handleStopServer(srv.workspaceRoot, srv.name);
        });
        right.appendChild(stopBtn);

        row.appendChild(main);
        row.appendChild(right);
        card.appendChild(row);
        list.appendChild(card);
      }
      sec.appendChild(list);
    }

    return sec;
  }

  function renderPanel() {
    if (!state.active || !rootSection) return;
    clearChildren(rootSection);

    const runningCount = state.servers.filter(
      (s) => s.status === 'running' || s.status === 'starting' || s.status === 'attached'
    ).length;
    const hasCrashed = state.servers.some((s) => s.status === 'crashed');
    const totalCount = state.servers.length;

    const headBar = makeEl('div', 'tg-srv-head-bar');
    const headBtn = makeEl('button', 'tg-srv-head');
    headBtn.type = 'button';
    headBtn.setAttribute('aria-expanded', state.open ? 'true' : 'false');

    headBtn.appendChild(makeEl('span', 'tg-srv-title', '服务器'));
    if (totalCount > 0) {
      const badgeClass = hasCrashed
        ? 'tg-srv-badge tg-srv-badge-error'
        : (runningCount > 0 ? 'tg-srv-badge tg-srv-badge-running' : 'tg-srv-badge');
      headBtn.appendChild(makeEl('span', badgeClass, String(totalCount)));
    }

    const chevWrap = makeEl('span', 'tg-srv-chevron');
    chevWrap.appendChild(makeSvgIcon('chevron', 12));
    headBtn.appendChild(chevWrap);

    headBtn.addEventListener('click', () => {
      state.open = !state.open;
      writeBoolStorage(LS_OPEN_KEY, state.open);
      renderPanel();
    });
    headBar.appendChild(headBtn);

    if (!state.isSshRemote && state.workspaceRoot) {
      const headActions = makeEl('div', 'tg-srv-head-actions');
      const detectBtn = makeIconBtn(
        'detect',
        state.detected.length > 0 ? '探测候选服务（已发现 ' + state.detected.length + ' 项）' : '探测开发服务器',
        'tg-srv-icon-btn' + (state.showDetected ? ' tg-srv-icon-btn-active' : ''),
        () => {
          state.showDetected = !state.showDetected;
          if (state.showDetected) {
            state.open = true;
            void refreshWorkspace(true);
          } else {
            renderPanel();
          }
        }
      );
      if (state.detected.length > 0 && totalCount > 0) {
        detectBtn.appendChild(makeEl('span', 'tg-srv-icon-dot'));
      }
      headActions.appendChild(detectBtn);

      const addIconBtn = makeIconBtn('plus', '添加开发服务器', 'tg-srv-icon-btn', () => openCreateForm());
      addIconBtn.setAttribute('data-tg-action', 'add');
      headActions.appendChild(addIconBtn);

      headBar.appendChild(headActions);
    }

    rootSection.appendChild(headBar);

    if (!state.open) return;

    const body = makeEl('div', 'tg-srv-body');

    if (state.isSshRemote) {
      body.appendChild(
        makeEl('div', 'tg-srv-notice', '当前为 SSH 远端会话，服务器管理仅支持本机工作区。')
      );
      const otherSec = renderOtherWorkspaces();
      if (otherSec) body.appendChild(otherSec);
      rootSection.appendChild(body);
      return;
    }

    if (!state.workspaceRoot) {
      const notice = makeEl('div', 'tg-srv-empty-row');
      notice.appendChild(makeEl('span', 'tg-srv-empty-text', '未识别到本机工作区'));
      const retryBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-ghost', '重试');
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', () => syncContextAndRefresh(true));
      notice.appendChild(retryBtn);
      body.appendChild(notice);
      const otherSec = renderOtherWorkspaces();
      if (otherSec) body.appendChild(otherSec);
      rootSection.appendChild(body);
      return;
    }

    if (state.error) {
      const errNotice = makeEl('div', 'tg-srv-err-line');
      const errText = makeEl('span', 'tg-srv-err-text', state.error);
      errText.title = state.error;
      errNotice.appendChild(errText);
      body.appendChild(errNotice);
    }

    if (state.portOwnerConfirm) {
      const pc = state.portOwnerConfirm;
      const box = makeEl('div', 'tg-srv-port-owner-box');
      const cmdText = pc.owner.commandLine || pc.owner.commandSummary || '';
      const cmdDesc = cmdText ? '\n命令：' + cmdText : '';
      box.appendChild(makeEl(
        'div',
        'tg-srv-port-owner-text',
        '端口 :' + pc.port + ' 占用者：PID ' + pc.owner.pid + ' (' + (pc.owner.processName || '未知进程') + ')' + cmdDesc
      ));
      const pActions = makeEl('div', 'tg-srv-port-owner-actions');
      const killBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-danger', '确认清理并重启');
      killBtn.type = 'button';
      killBtn.setAttribute('data-tg-action', 'confirm-kill-port');
      killBtn.addEventListener('click', () => {
        void handleConfirmKillPort(pc);
      });
      const cancelPortBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-ghost', '取消');
      cancelPortBtn.type = 'button';
      cancelPortBtn.addEventListener('click', () => {
        state.portOwnerConfirm = null;
        renderPanel();
      });
      pActions.appendChild(killBtn);
      pActions.appendChild(cancelPortBtn);
      box.appendChild(pActions);
      body.appendChild(box);
    }

    const groupNames = Object.keys(state.groups || {});
    if (groupNames.length > 0) {
      const groupsBar = makeEl('div', 'tg-srv-groups-bar');
      for (const gName of groupNames) {
        const members = Array.isArray(state.groups[gName]) ? state.groups[gName] : [];
        if (members.length === 0) continue;
        const pill = makeEl('div', 'tg-srv-group-pill');
        pill.appendChild(makeEl('span', 'tg-srv-group-name', gName + ' (' + members.length + ')'));
        const gBusy = Boolean(state.busyGroups[gName]);
        const startGrpBtn = makeEl('button', 'tg-srv-group-btn', '启动组');
        startGrpBtn.type = 'button';
        startGrpBtn.setAttribute('data-tg-action', 'start-group');
        startGrpBtn.disabled = gBusy;
        startGrpBtn.addEventListener('click', () => {
          void handleGroupAction('start', gName);
        });
        const stopGrpBtn = makeEl('button', 'tg-srv-group-btn', '停止组');
        stopGrpBtn.type = 'button';
        stopGrpBtn.setAttribute('data-tg-action', 'stop-group');
        stopGrpBtn.disabled = gBusy;
        stopGrpBtn.addEventListener('click', () => {
          void handleGroupAction('stop', gName);
        });
        pill.appendChild(startGrpBtn);
        pill.appendChild(stopGrpBtn);
        groupsBar.appendChild(pill);
      }
      if (groupsBar.children.length > 0) {
        body.appendChild(groupsBar);
      }
    }

    const currentWsKey = normalizePathKey(state.workspaceRoot);
    const isLoaded = Boolean(currentWsKey && state.loadedWorkspaceKey === currentWsKey);

    if (state.servers.length > 0) {
      const list = makeEl('div', 'tg-srv-list');
      for (const srv of state.servers) {
        list.appendChild(renderServerRow(srv));
      }
      body.appendChild(list);
    } else if (state.detected.length > 0) {
      body.appendChild(renderDetectedCards());
    } else if (state.loading || (!isLoaded && !state.error)) {
      const loadingRow = makeEl('div', 'tg-srv-empty-row');
      loadingRow.appendChild(makeEl('span', 'tg-srv-empty-text', '正在加载服务...'));
      body.appendChild(loadingRow);
    } else if (!isLoaded && state.error) {
      const retryRow = makeEl('div', 'tg-srv-empty-row');
      retryRow.appendChild(makeEl('span', 'tg-srv-empty-text', '服务列表加载失败'));
      const actionsWrap = makeEl('div', 'tg-srv-empty-actions');
      const retryBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-ghost', '重试');
      retryBtn.type = 'button';
      retryBtn.setAttribute('data-tg-action', 'retry-load');
      retryBtn.addEventListener('click', () => {
        state.autoRetryCount = 0;
        state.lastErrorAt = 0;
        syncContextAndRefresh(true);
      });
      actionsWrap.appendChild(retryBtn);
      const addErrBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-ghost', '+ 添加');
      addErrBtn.type = 'button';
      addErrBtn.setAttribute('data-tg-action', 'add-empty');
      addErrBtn.addEventListener('click', () => openCreateForm());
      actionsWrap.appendChild(addErrBtn);
      retryRow.appendChild(actionsWrap);
      body.appendChild(retryRow);
    } else {
      const emptyRow = makeEl('div', 'tg-srv-empty-row');
      emptyRow.appendChild(makeEl('span', 'tg-srv-empty-text', '暂无服务'));
      const actionsWrap = makeEl('div', 'tg-srv-empty-actions');
      const addEmptyBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-ghost', '+ 添加');
      addEmptyBtn.type = 'button';
      addEmptyBtn.setAttribute('data-tg-action', 'add-empty');
      addEmptyBtn.addEventListener('click', () => openCreateForm());
      actionsWrap.appendChild(addEmptyBtn);
      emptyRow.appendChild(actionsWrap);
      body.appendChild(emptyRow);
    }

    if (state.showDetected && state.servers.length > 0) {
      if (state.detected.length > 0) {
        body.appendChild(makeEl('div', 'tg-srv-label', '发现以下候选服务'));
        body.appendChild(renderDetectedCards());
      } else {
        body.appendChild(makeEl('div', 'tg-srv-empty-text', '未发现更多候选服务'));
      }
    }

    const otherSec = renderOtherWorkspaces();
    if (otherSec) body.appendChild(otherSec);

    rootSection.appendChild(body);
  }

  function renderWideLogModal(modal) {
    modal.className = 'tg-srv-modal tg-srv-modal-wide';
    const head = makeEl('div', 'tg-srv-modal-head');
    const titleText = '实时日志 - ' + (state.openLogName || '');
    head.appendChild(makeEl('div', 'tg-srv-modal-title', titleText));
    head.appendChild(makeIconBtn('close', '关闭', 'tg-srv-icon-btn', closeModal));

    modal.appendChild(head);
    modal.appendChild(buildLogControls(true));

    const box = makeEl('div', 'tg-srv-log-box tg-srv-log-box-wide');
    box.setAttribute('data-tg-log-viewport', 'wide');
    renderLogLinesInto(box);
    modal.appendChild(box);
  }

  function renderFormModal(modal) {
    const fs = state.formState;
    const vals = fs.values;
    modal.className = 'tg-srv-modal';

    const head = makeEl('div', 'tg-srv-modal-head');
    head.appendChild(makeEl('div', 'tg-srv-modal-title', fs.mode === 'edit' ? '编辑开发服务器' : '添加开发服务器'));
    head.appendChild(makeIconBtn('close', '关闭', 'tg-srv-icon-btn', closeModal));
    modal.appendChild(head);

    const form = makeEl('form', 'tg-srv-form');
    const fields = makeEl('div', 'tg-srv-form-fields');

    function addInputField(labelText, key, placeholder, type) {
      const wrap = makeEl('div', 'tg-srv-field');
      wrap.appendChild(makeEl('label', 'tg-srv-label', labelText));
      const inp = makeEl('input', 'tg-srv-input');
      inp.type = type || 'text';
      inp.placeholder = placeholder || '';
      inp.value = vals[key] || '';
      inp.addEventListener('input', (ev) => {
        vals[key] = ev.target.value;
      });
      wrap.appendChild(inp);
      return wrap;
    }

    fields.appendChild(addInputField('服务名称', 'name', '例如：web / api'));

    const modeField = makeEl('div', 'tg-srv-field');
    modeField.appendChild(makeEl('label', 'tg-srv-label', '运行方式'));
    const modeSelect = makeEl('select', 'tg-srv-input');
    const optCmd = makeEl('option', '', '命令启动（由天工托管进程树）');
    optCmd.value = 'command';
    const optAttach = makeEl('option', '', '外部 URL 附着（仅探测可达与打开预览）');
    optAttach.value = 'attached';
    modeSelect.appendChild(optCmd);
    modeSelect.appendChild(optAttach);
    modeSelect.value = vals.runMode;
    modeSelect.addEventListener('change', (ev) => {
      vals.runMode = ev.target.value;
      renderModal();
    });
    modeField.appendChild(modeSelect);
    fields.appendChild(modeField);

    if (vals.runMode === 'command') {
      const row1 = makeEl('div', 'tg-srv-field-row');
      const exeField = addInputField('启动程序', 'runtimeExecutable', 'pnpm / npm / dotnet / node / python');
      exeField.className = 'tg-srv-field tg-srv-field-half';
      const argsField = addInputField('启动参数（空格分隔）', 'runtimeArgs', 'run dev --port 5173');
      argsField.className = 'tg-srv-field tg-srv-field-half';
      row1.appendChild(exeField);
      row1.appendChild(argsField);
      fields.appendChild(row1);

      const row2 = makeEl('div', 'tg-srv-field-row');
      const cwdField = addInputField('工作目录（相对工作区）', 'cwd', '留空默认根目录，如 apps/web');
      cwdField.className = 'tg-srv-field tg-srv-field-half';
      const portField = addInputField('期望端口', 'port', '例如：5173', 'number');
      portField.className = 'tg-srv-field tg-srv-field-half';
      row2.appendChild(cwdField);
      row2.appendChild(portField);
      fields.appendChild(row2);

      const autoPortLabel = makeEl('label', 'tg-srv-check');
      const autoPortChk = document.createElement('input');
      autoPortChk.type = 'checkbox';
      autoPortChk.checked = Boolean(vals.autoPort);
      autoPortChk.addEventListener('change', (ev) => {
        vals.autoPort = Boolean(ev.target.checked);
      });
      autoPortLabel.appendChild(autoPortChk);
      autoPortLabel.appendChild(makeEl('span', '', '端口被占用时自动顺延空闲端口（autoPort）'));
      fields.appendChild(autoPortLabel);
    }

    fields.appendChild(
      addInputField(
        vals.runMode === 'attached' ? '预览地址（必填，仅本机环回）' : '预览地址模板（可选）',
        'url',
        'http://localhost:5173'
      )
    );

    if (vals.runMode === 'command') {
      const envField = makeEl('div', 'tg-srv-field');
      envField.appendChild(makeEl('label', 'tg-srv-label', '附加环境变量（每行 KEY=VALUE）'));
      const ta = makeEl('textarea', 'tg-srv-input tg-srv-textarea');
      ta.placeholder = 'BROWSER=none';
      ta.value = vals.envText || '';
      ta.addEventListener('input', (ev) => {
        vals.envText = ev.target.value;
      });
      envField.appendChild(ta);
      fields.appendChild(envField);
    }

    const targetField = makeEl('div', 'tg-srv-field');
    targetField.appendChild(makeEl('label', 'tg-srv-label', '配置保存位置'));
    const targetSelect = makeEl('select', 'tg-srv-input');
    const optShared = makeEl('option', '', '.tiangong/launch.json（项目共享，随仓库提交）');
    optShared.value = 'launch.json';
    const optPriv = makeEl('option', '', '本机私密配置（不污染 Git 仓库）');
    optPriv.value = 'private';
    targetSelect.appendChild(optShared);
    targetSelect.appendChild(optPriv);
    targetSelect.value = vals.target;
    targetSelect.addEventListener('change', (ev) => {
      vals.target = ev.target.value;
    });
    targetField.appendChild(targetSelect);
    fields.appendChild(targetField);

    if (fs.error) {
      const errBox = makeEl('div', 'tg-srv-err-line');
      errBox.appendChild(makeEl('span', 'tg-srv-err-text', fs.error));
      fields.appendChild(errBox);
    }

    form.appendChild(fields);

    const foot = makeEl('div', 'tg-srv-modal-foot');
    if (fs.mode === 'edit') {
      const delBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-danger', '删除配置');
      delBtn.type = 'button';
      delBtn.disabled = fs.submitting;
      delBtn.addEventListener('click', () => {
        fs.submitting = true;
        fs.error = '';
        renderModal();
        void callHost('servers.configure', {
          workspaceRoot: fs.workspaceRoot || state.workspaceRoot,
          action: 'delete',
          target: fs.originalSource,
          name: fs.originalName
        }).then(() => {
          closeModal();
          return refreshWorkspace();
        }).catch((err) => {
          fs.submitting = false;
          fs.error = err && err.message ? err.message : '删除失败';
          renderModal();
        });
      });
      foot.appendChild(delBtn);
    }

    const footRight = makeEl('div', 'tg-srv-foot-right');
    const cancelBtn = makeEl('button', 'tg-srv-btn', '取消');
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', closeModal);

    const saveBtn = makeEl('button', 'tg-srv-btn tg-srv-btn-primary', fs.submitting ? '保存中...' : '保存');
    saveBtn.type = 'submit';
    saveBtn.disabled = fs.submitting;

    footRight.appendChild(cancelBtn);
    footRight.appendChild(saveBtn);
    foot.appendChild(footRight);

    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      if (fs.submitting) return;
      let envObj = {};
      try {
        envObj = vals.runMode === 'command' ? parseEnvLines(vals.envText) : {};
      } catch (err) {
        fs.error = err && err.message ? err.message : '环境变量格式无效';
        renderModal();
        return;
      }

      const trimmedPort = String(vals.port || '').trim();
      const parsedPort = trimmedPort ? Number(trimmedPort) : null;
      const config = {
        name: String(vals.name || '').trim(),
        runtimeExecutable: vals.runMode === 'command' ? String(vals.runtimeExecutable || '').trim() : '',
        runtimeArgs: vals.runMode === 'command' ? parseArgsString(vals.runtimeArgs) : [],
        cwd: vals.runMode === 'command' ? String(vals.cwd || '').trim() : '',
        port: vals.runMode === 'command' ? parsedPort : null,
        autoPort: Boolean(vals.autoPort),
        env: envObj,
        url: String(vals.url || '').trim()
      };

      fs.submitting = true;
      fs.error = '';
      renderModal();

      const targetWs = fs.workspaceRoot || state.workspaceRoot;
      void callHost('servers.configure', {
        workspaceRoot: targetWs,
        action: 'upsert',
        target: vals.target,
        config
      }).then(() => {
        const needDeleteOld = fs.mode === 'edit' && fs.originalName && (
          config.name !== fs.originalName ||
          (fs.originalSource === 'private' && vals.target === 'launch.json')
        );
        if (!needDeleteOld) return;
        return callHost('servers.configure', {
          workspaceRoot: targetWs,
          action: 'delete',
          target: fs.originalSource,
          name: fs.originalName
        });
      }).then(() => {
        closeModal();
        return refreshWorkspace();
      }).catch((err) => {
        fs.submitting = false;
        fs.error = err && err.message ? err.message : '保存配置失败';
        renderModal();
      });
    });

    form.appendChild(foot);
    modal.appendChild(form);
  }

  function renderModal() {
    if (!state.active || typeof document === 'undefined' || !document.body) return;
    if (!state.wideLogOpen && !state.formState) {
      closeModal();
      return;
    }
    if (!modalBackdrop || !modalBackdrop.parentNode) {
      modalBackdrop = makeEl('div', 'tg-srv-modal-backdrop');
      modalBackdrop.setAttribute(ROOT_ATTR, MODAL_VALUE);
      modalBackdrop.addEventListener('click', (ev) => {
        if (ev.target === modalBackdrop) closeModal();
      });
      document.body.appendChild(modalBackdrop);
    }
    clearChildren(modalBackdrop);
    const modal = makeEl('div', 'tg-srv-modal');
    if (state.wideLogOpen) {
      renderWideLogModal(modal);
    } else if (state.formState) {
      renderFormModal(modal);
    }
    modalBackdrop.appendChild(modal);
  }

  function ensureStyleInjected() {
    if (typeof document === 'undefined') return;
    const existing = typeof document.querySelector === 'function'
      ? document.querySelector('style[' + STYLE_ATTR + '="dev-servers"]')
      : null;
    if (existing) {
      styleEl = existing;
      if (styleEl.textContent !== STYLE_CSS) {
        styleEl.textContent = STYLE_CSS;
      }
      return;
    }
    const targetParent = document.head || document.documentElement || document.body;
    if (!targetParent) return;
    styleEl = document.createElement('style');
    styleEl.setAttribute(STYLE_ATTR, 'dev-servers');
    styleEl.textContent = STYLE_CSS;
    targetParent.appendChild(styleEl);
  }

  function isDescendantOrSelf(ancestor, node) {
    if (!ancestor || !node) return false;
    if (ancestor === node) return true;
    if (typeof ancestor.contains === 'function') {
      try {
        return ancestor.contains(node);
      } catch {
        // 忽略宿主异常并回退 parentNode 遍历
      }
    }
    let cur = node;
    while (cur) {
      if (cur === ancestor) return true;
      cur = cur.parentNode || null;
    }
    return false;
  }

  function isOwnMutation(record) {
    if (!record || !record.target) return false;
    if (
      isDescendantOrSelf(rootSection, record.target) ||
      isDescendantOrSelf(modalBackdrop, record.target) ||
      isDescendantOrSelf(styleEl, record.target)
    ) {
      return true;
    }
    for (const getter of ownNodeGetters) {
      try {
        const node = typeof getter === 'function' ? getter() : null;
        if (node && isDescendantOrSelf(node, record.target)) {
          return true;
        }
      } catch {
        // 忽略子模块节点读取异常
      }
    }
    return false;
  }

  function unmountOverviewSection() {
    closeModal();
    if (rootSection && typeof rootSection.remove === 'function') {
      rootSection.remove();
    }
    rootSection = null;
    if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
      for (const node of document.querySelectorAll('[' + ROOT_ATTR + '="' + ROOT_VALUE + '"], [' + ROOT_ATTR + '="' + MODAL_VALUE + '"]')) {
        if (node && typeof node.remove === 'function') node.remove();
      }
    }
  }

  function runSyncListeners() {
    for (const listener of syncListeners) {
      try {
        listener();
      } catch {
        // 忽略子模块同步回调异常
      }
    }
  }

  function ensureMounted(targetOverview) {
    if (!state.active || typeof document === 'undefined' || typeof document.querySelector !== 'function') {
      return { mounted: false, needsRender: false };
    }
    if (state.clientSettings.enabled === false) {
      unmountOverviewSection();
      return { mounted: false, needsRender: false };
    }
    const overview = targetOverview || pickActiveOverviewPanel(rootSection && rootSection.parentNode);
    if (!overview) return { mounted: false, needsRender: false };

    ensureStyleInjected();

    let needsRender = false;
    if (!rootSection) {
      const existing = typeof overview.querySelector === 'function'
        ? overview.querySelector('[' + ROOT_ATTR + '="' + ROOT_VALUE + '"]')
        : null;
      if (existing) {
        rootSection = existing;
      } else {
        rootSection = makeEl('section', 'tg-srv-sec');
        rootSection.setAttribute(ROOT_ATTR, ROOT_VALUE);
        rootSection.setAttribute('data-testid', PANEL_TESTID);
        overview.appendChild(rootSection);
      }
      needsRender = true;
    } else if (rootSection.parentNode !== overview) {
      overview.appendChild(rootSection);
      needsRender = true;
    } else if (!rootSection.firstChild) {
      needsRender = true;
    }

    return { mounted: true, needsRender };
  }

  function syncContextAndRefresh(force) {
    if (!state.active) return;
    runSyncListeners();

    if (state.clientSettings.enabled === false) {
      unmountOverviewSection();
      return;
    }

    if (force) {
      state.needsRefresh = true;
    }

    const activeOverview = pickActiveOverviewPanel(rootSection && rootSection.parentNode);
    const ctx = resolveWorkspaceContext(activeOverview);
    const prevWsKey = normalizePathKey(state.workspaceRoot);
    const nextWsKey = normalizePathKey(ctx.workspaceRoot);
    const wsChanged =
      nextWsKey !== prevWsKey ||
      ctx.isSshRemote !== state.isSshRemote ||
      ctx.isCloudRemote !== state.isCloudRemote;
    const convChanged = ctx.conversationId !== state.conversationId;

    if (convChanged || wsChanged) {
      closeModal();
      state.conversationId = ctx.conversationId;
      state.openLogName = '';
      state.showDetected = false;
      state.portOwnerConfirm = null;
      if (convChanged && ctx.conversationId && reminderUnreadCount > 0) {
        ackActiveReminders(ctx.conversationId, { force: true });
      }
    }

    if (wsChanged) {
      refreshTicket += 1;
      state.workspaceRoot = ctx.workspaceRoot;
      state.isSshRemote = ctx.isSshRemote;
      state.isCloudRemote = ctx.isCloudRemote;
      state.error = '';
      state.lastErrorAt = 0;
      state.autoRetryCount = 0;
      state.loading = false;
      state.loadingWorkspaceKey = '';
      state.loadedWorkspaceKey = '';
      state.servers = [];
      state.detected = [];
      state.needsRefresh = Boolean(!ctx.isSshRemote && !ctx.isCloudRemote && ctx.workspaceRoot);
    } else if (ctx.workspaceRoot && ctx.workspaceRoot !== state.workspaceRoot) {
      state.workspaceRoot = ctx.workspaceRoot;
    }

    if (state.isCloudRemote) {
      state.needsRefresh = false;
      unmountOverviewSection();
      return;
    }

    if (convChanged && !wsChanged && !state.isSshRemote && state.workspaceRoot) {
      state.needsRefresh = true;
    }

    const { mounted, needsRender } = ensureMounted(activeOverview);
    if (!mounted) return;

    const currentWsKey = normalizePathKey(state.workspaceRoot);
    const canLoad = Boolean(!state.isSshRemote && !state.isCloudRemote && currentWsKey);
    const isUnloaded = canLoad && state.loadedWorkspaceKey !== currentWsKey;
    const isLoadingCurrent = state.loading && state.loadingWorkspaceKey === currentWsKey;
    const shouldRefresh = canLoad && (
      Boolean(force) ||
      state.needsRefresh ||
      (isUnloaded && !isLoadingCurrent && !state.lastErrorAt)
    );

    if (shouldRefresh) {
      void refreshWorkspace();
    } else if (wsChanged || convChanged || needsRender) {
      renderPanel();
    }
  }

  function scheduleSync() {
    if (!state.active || mountDebounceTimer) return;
    mountDebounceTimer = setTimeout(() => {
      mountDebounceTimer = null;
      syncContextAndRefresh(false);
    }, 60);
  }

  function onPopState() {
    scheduleSync();
  }

  async function handleGroupAction(action, groupName) {
    if (!state.workspaceRoot || !groupName) return;
    state.busyGroups[groupName] = true;
    state.error = '';
    renderPanel();
    const method = action === 'start' ? 'servers.startGroup' : 'servers.stopGroup';
    try {
      const res = await callHost(method, { workspaceRoot: state.workspaceRoot, group: groupName });
      if (action === 'start' && res && res.ok === false && res.failed) {
        state.error = '服务组 ' + groupName + ' 启动至 ' + res.failed.name + ' 失败：' + res.failed.error;
      }
      await refreshWorkspace();
    } catch (err) {
      state.error = err && err.message ? err.message : '操作服务组失败';
    } finally {
      delete state.busyGroups[groupName];
      if (state.active) renderPanel();
    }
  }

  async function handleDiagnosePort(port, srv) {
    state.error = '';
    try {
      const rawRes = await callHost('servers.findPortOwner', { port });
      const owner = rawRes && typeof rawRes === 'object' && 'owner' in rawRes ? rawRes.owner : rawRes;
      if (!owner || !owner.pid) {
        state.error = '端口 :' + port + ' 当前未检测到活跃占用进程';
        renderPanel();
        return;
      }
      state.portOwnerConfirm = {
        port,
        name: srv.name,
        workspaceRoot: state.workspaceRoot,
        owner
      };
      renderPanel();
    } catch (err) {
      state.error = err && err.message ? err.message : '诊断端口占用失败';
      renderPanel();
    }
  }

  async function handleConfirmKillPort(pc) {
    if (!pc || !pc.owner || !pc.owner.pid) return;
    state.portOwnerConfirm = null;
    await runServerAction(pc.name, async () => {
      const res = await callHost('servers.killPortOwner', {
        port: pc.port,
        pid: pc.owner.pid,
        confirmPid: pc.owner.pid,
        workspaceRoot: pc.workspaceRoot,
        name: pc.name,
        retryStart: true
      });
      if (res && res.ok === false && res.error) {
        state.error = res.error;
      }
      await refreshWorkspace();
    });
  }

  function hasAnyOpenTopNativeDialog(docArg) {
    const doc = docArg || (typeof document !== 'undefined' ? document : null);
    if (!doc) return false;
    const isDlgOpen = (dlg) => Boolean(
      dlg &&
      (dlg.open === true || (typeof dlg.hasAttribute === 'function' && dlg.hasAttribute('open')))
    );
    const checkRoot = (root, depth) => {
      if (!root || (depth || 0) > 3) return false;
      if (typeof root.querySelectorAll === 'function') {
        try {
          for (const dlg of root.querySelectorAll('dialog')) {
            if (isDlgOpen(dlg)) return true;
          }
          for (const host of root.querySelectorAll('[' + ROOT_ATTR + ']')) {
            if (host && host.shadowRoot && checkRoot(host.shadowRoot, (depth || 0) + 1)) {
              return true;
            }
          }
        } catch {
          // 忽略宿主查询异常
        }
      }
      if ((depth || 0) === 0 && root.body && root.body.children && root.body.children.length > 0) {
        try {
          for (const child of root.body.children) {
            if (child && child.shadowRoot && checkRoot(child.shadowRoot, (depth || 0) + 1)) {
              return true;
            }
          }
        } catch {
          // 忽略子树 ShadowRoot 检查异常
        }
      }
      return false;
    };
    if (checkRoot(doc, 0)) return true;
    const rnHost = typeof doc.querySelector === 'function'
      ? doc.querySelector('[data-tiangong-root="release-notes-modal"]')
      : null;
    if (rnHost && rnHost.shadowRoot && checkRoot(rnHost.shadowRoot, 1)) {
      return true;
    }
    let cur = doc.activeElement || null;
    let hops = 0;
    while (cur && hops < 12) {
      if (cur.tagName === 'DIALOG' && isDlgOpen(cur)) return true;
      if (cur.shadowRoot) {
        if (checkRoot(cur.shadowRoot, 1)) return true;
        if (cur.shadowRoot.activeElement && cur.shadowRoot.activeElement !== cur) {
          cur = cur.shadowRoot.activeElement;
          hops += 1;
          continue;
        }
      }
      break;
    }
    return false;
  }

  function onKeyDown(ev) {
    if (ev && ev.key === 'Escape' && ev.defaultPrevented !== true && (state.wideLogOpen || state.formState)) {
      if (hasAnyOpenTopNativeDialog(typeof document !== 'undefined' ? document : null)) {
        return;
      }
      closeModal();
      if (typeof ev.preventDefault === 'function') ev.preventDefault();
      if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
    }
  }

  function isInsideSessionTabsOverlay(node) {
    if (!node || typeof node !== 'object') return false;
    if (typeof node.closest === 'function') {
      try {
        if (node.closest('[data-tiangong-root="session-tabs-overlay"]')) return true;
      } catch {
        // 回退 parentNode 遍历
      }
    }
    let cur = node;
    let hops = 0;
    while (cur && hops < 64) {
      if (typeof cur.getAttribute === 'function' && cur.getAttribute(ROOT_ATTR) === 'session-tabs-overlay') {
        return true;
      }
      cur = cur.parentNode || cur.host || null;
      hops += 1;
    }
    return false;
  }

  function onDocumentInteract(ev) {
    if (!state.active || !ev || !ev.target) return;
    if (
      reminderUnreadCount > 0 &&
      ev.type === 'pointerdown' &&
      typeof ev.target.closest === 'function'
    ) {
      try {
        const linkEl = ev.target.closest('a[href^="/c/"], [data-conversation-id], [data-testid*="conversation"]');
        if (linkEl) {
          const attrConv = typeof linkEl.getAttribute === 'function'
            ? (linkEl.getAttribute('data-conversation-id') || '')
            : '';
          const hrefAttr = typeof linkEl.getAttribute === 'function'
            ? (linkEl.getAttribute('href') || '')
            : '';
          const hrefMatch = hrefAttr.match(/\/c\/([^/?#]+)/);
          const clickedConvId = (attrConv || (hrefMatch && hrefMatch[1]) || '').trim();
          if (clickedConvId) {
            ackActiveReminders(clickedConvId, { force: true });
          } else {
            ackActiveReminders('', { all: true });
          }
        }
      } catch {
        // 忽略选择器异常
      }
    }
    if (modalBackdrop && isDescendantOrSelf(modalBackdrop, ev.target)) return;
    if (isInsideSessionTabsOverlay(ev.target)) return;
    lastActiveInteractionEl = ev.target;
    if (queryOverviewCandidates().length > 1) {
      scheduleSync();
    }
  }

  function hookHistory() {
    if (typeof history === 'undefined') return;
    if (typeof history.pushState === 'function') {
      origPushState = history.pushState;
      history.pushState = function () {
        const res = origPushState.apply(this, arguments);
        scheduleSync();
        return res;
      };
    }
    if (typeof history.replaceState === 'function') {
      origReplaceState = history.replaceState;
      history.replaceState = function () {
        const res = origReplaceState.apply(this, arguments);
        scheduleSync();
        return res;
      };
    }
  }

  function restoreHistory() {
    if (typeof history === 'undefined') return;
    if (origPushState) {
      history.pushState = origPushState;
      origPushState = null;
    }
    if (origReplaceState) {
      history.replaceState = origReplaceState;
      origReplaceState = null;
    }
  }

  function dispose() {
    if (!state.active) return;
    state.active = false;

    if (mountDebounceTimer) {
      clearTimeout(mountDebounceTimer);
      mountDebounceTimer = null;
    }
    if (contextTimer) {
      clearInterval(contextTimer);
      contextTimer = null;
    }
    if (observer && typeof observer.disconnect === 'function') {
      try {
        observer.disconnect();
      } catch {
        // 忽略断开异常
      }
      observer = null;
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('popstate', onPopState);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('focus', onWindowFocus);
    }
    syncDocumentTitleBadge(0);
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('pointerdown', onDocumentInteract, true);
      document.removeEventListener('focusin', onDocumentInteract, true);
    }
    lastActiveInteractionEl = null;
    restoreHistory();

    for (const cleanup of cleanupListeners) {
      try {
        cleanup();
      } catch {
        // 忽略子模块清理异常
      }
    }
    cleanupListeners.clear();
    eventListeners.clear();
    ownNodeGetters.clear();
    syncListeners.clear();

    for (const entry of pendingRpcs.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('天工原生客户端已卸载'));
    }
    pendingRpcs.clear();

    unmountOverviewSection();

    if (styleEl && typeof styleEl.remove === 'function') {
      styleEl.remove();
    }
    styleEl = null;

    if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
      for (const node of document.querySelectorAll('[' + ROOT_ATTR + '="' + ROOT_VALUE + '"], [' + ROOT_ATTR + '="' + MODAL_VALUE + '"], style[' + STYLE_ATTR + '="dev-servers"]')) {
        if (node && typeof node.remove === 'function') node.remove();
      }
    }

    if (globalThis.__tiangongReceive === handleIncomingMessage) {
      delete globalThis.__tiangongReceive;
    }
    if (globalThis.__tiangongNative && globalThis.__tiangongNative.dispose === dispose) {
      globalThis.__tiangongNative.active = false;
    }
  }

  globalThis.__tiangongReceive = handleIncomingMessage;
  globalThis.__tiangongNative = {
    version: VERSION,
    active: true,
    dispose,
    refresh: () => syncContextAndRefresh(true),
    callHost,
    onEvent: (listener) => {
      if (typeof listener === 'function') eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    registerCleanup: (fn) => {
      if (typeof fn === 'function') cleanupListeners.add(fn);
      return () => cleanupListeners.delete(fn);
    },
    registerOwnNode: (getter) => {
      if (typeof getter === 'function') ownNodeGetters.add(getter);
      return () => ownNodeGetters.delete(getter);
    },
    registerSync: (listener) => {
      if (typeof listener === 'function') syncListeners.add(listener);
      return () => syncListeners.delete(listener);
    },
    getClientSettings: () => Object.assign({}, state.clientSettings),
    getState: () => ({
      version: VERSION,
      active: state.active,
      conversationId: state.conversationId,
      workspaceRoot: state.workspaceRoot,
      loadedWorkspaceKey: state.loadedWorkspaceKey,
      loading: state.loading,
      isSshRemote: state.isSshRemote,
      isCloudRemote: state.isCloudRemote,
      serversCount: state.servers.length,
      otherRunningCount: state.otherRunning.length,
      overviewEnabled: state.clientSettings.enabled !== false
    })
  };

  if (Array.isArray(globalThis.__tiangongBootPending) && globalThis.__tiangongBootPending.length > 0) {
    const queued = globalThis.__tiangongBootPending.splice(0);
    for (const msg of queued) {
      handleIncomingMessage(msg);
    }
  }

  hookHistory();
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('popstate', onPopState);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('focus', onWindowFocus);
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('pointerdown', onDocumentInteract, true);
    document.addEventListener('focusin', onDocumentInteract, true);
  }

  if (typeof MutationObserver === 'function' && typeof document !== 'undefined') {
    const target = document.body || document.documentElement;
    if (target) {
      observer = new MutationObserver((mutations) => {
        if (Array.isArray(mutations) && mutations.length > 0 && mutations.every(isOwnMutation)) {
          return;
        }
        scheduleSync();
      });
      observer.observe(target, { childList: true, subtree: true });
    }
  }

  contextTimer = setInterval(() => {
    if (!state.active) return;
    runSyncListeners();
    if (state.clientSettings.enabled === false) return;
    const activeOverview = pickActiveOverviewPanel(rootSection && rootSection.parentNode);
    const ctx = resolveWorkspaceContext(activeOverview);
    const currentWsKey = normalizePathKey(state.workspaceRoot);
    const ctxWsKey = normalizePathKey(ctx.workspaceRoot);
    const contextDrifted =
      ctx.conversationId !== state.conversationId ||
      ctxWsKey !== currentWsKey ||
      ctx.isSshRemote !== state.isSshRemote ||
      ctx.isCloudRemote !== state.isCloudRemote;
    const isRemoteHidden = Boolean(state.isCloudRemote || ctx.isCloudRemote);
    const needWorkspace = !state.workspaceRoot && !state.isSshRemote && !isRemoteHidden;
    const detached = !isRemoteHidden && (!rootSection || !isElementConnected(rootSection) || Boolean(activeOverview && rootSection.parentNode !== activeOverview));
    const canLoad = Boolean(!state.isSshRemote && !isRemoteHidden && currentWsKey);
    const isLoadingCurrent = state.loading && state.loadingWorkspaceKey === currentWsKey;
    const needInitialLoad = canLoad && !isLoadingCurrent && (
      state.needsRefresh ||
      (state.loadedWorkspaceKey !== currentWsKey && !state.lastErrorAt)
    );
    const canAutoRetry = canLoad && !isLoadingCurrent &&
      state.loadedWorkspaceKey !== currentWsKey &&
      state.lastErrorAt > 0 &&
      state.autoRetryCount < 5 &&
      (Date.now() - state.lastErrorAt >= 3000);

    if (canAutoRetry) {
      state.autoRetryCount += 1;
      syncContextAndRefresh(true);
    } else if (contextDrifted || needWorkspace || detached || needInitialLoad) {
      syncContextAndRefresh(false);
    }
  }, 2000);
  if (contextTimer && typeof contextTimer.unref === 'function') {
    contextTimer.unref();
  }

  syncContextAndRefresh(true);
  void callHost('servers.ping', {}).then((res) => {
    if (res && res.settings && state.active) {
      const prevEnabled = state.clientSettings.enabled !== false;
      const prevAutoDetect = state.clientSettings.autoDetectEnabled !== false;
      const prevShowOther = state.clientSettings.showOtherWorkspaces !== false;
      applyClientSettings(res.settings);
      syncDocumentTitleBadge(reminderUnreadCount);
      const nextEnabled = state.clientSettings.enabled !== false;
      const nextAutoDetect = state.clientSettings.autoDetectEnabled !== false;
      const nextShowOther = state.clientSettings.showOtherWorkspaces !== false;
      const currentWsKey = normalizePathKey(state.workspaceRoot);
      if (!nextEnabled) {
        unmountOverviewSection();
      } else if (!prevEnabled || prevAutoDetect !== nextAutoDetect) {
        syncContextAndRefresh(true);
      } else if (
        currentWsKey &&
        !state.isSshRemote &&
        state.loadedWorkspaceKey !== currentWsKey &&
        !state.loading
      ) {
        syncContextAndRefresh(true);
      } else if (prevShowOther !== nextShowOther) {
        renderPanel();
      }
    }
  }).catch(() => {});
})();
