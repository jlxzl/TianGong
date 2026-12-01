/**
 * 天工（TianGong）会话顶部三 Tab 注入模块（Wave 0 最小可运行占位）
 * - 复用 overview-client.js 建立的 __tiangongNative 共享桥接通道
 * - 挂出占位控制对象 native.sessionTabs，供后续 Wave 2 填充三 Tab 与停靠预览能力
 * - 严格遵循纯 DOM 安全门禁（仅用 createElement 与 textContent，零动态 HTML 拼接、零 emoji、零外部脚本抓取）
 */
(function () {
  'use strict';

  const native = globalThis.__tiangongNative;
  if (!native || !native.active) {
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

  const LOGO_AST = typeof __TIANGONG_LOGO_AST__ !== 'undefined'
    ? __TIANGONG_LOGO_AST__
    : null;

  let disposed = false;

  function disposeSessionTabs() {
    if (disposed) return;
    disposed = true;
    if (native.sessionTabs && native.sessionTabs.version === VERSION) {
      delete native.sessionTabs;
    }
  }

  if (typeof native.registerCleanup === 'function') {
    native.registerCleanup(disposeSessionTabs);
  }

  native.sessionTabs = {
    version: VERSION,
    active: true,
    getActiveTab: () => 'chat',
    setActiveTab: () => {},
    getLogoAst: () => LOGO_AST
  };
})();
