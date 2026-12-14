/**
 * 会话工具栏入口的交互工艺单测（Preset C：AI 工具与控制台）
 *
 * 客户端组件依赖宿主的 react / react-dom，Node 里直接 import 会找不到包。
 * 做法：用 esbuild 把 `composer-tools.js` 打成 cjs，再用 vm 注入最小的
 * react / react-dom 桩求值，只断言纯函数与渲染结果文案，不模拟真实调度。
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function fakeReact() {
  const state = [];
  let cursor = 0;
  const react = {
    createElement(type, props, ...children) {
      if (typeof type === 'function') return type({ ...(props || {}), children });
      return { type: String(type), props: props || {}, children };
    },
    Fragment: 'Fragment',
    useState(initial) {
      const index = cursor;
      cursor += 1;
      if (!state[index]) state[index] = typeof initial === 'function' ? initial() : initial;
      return [state[index], (next) => { state[index] = typeof next === 'function' ? next(state[index]) : next; }];
    },
    useEffect() {},
    useMemo(factory) { return factory(); },
    useCallback(fn) { return fn; },
    useRef(initial) {
      const index = cursor;
      cursor += 1;
      if (!state[index]) state[index] = { current: initial };
      return state[index];
    }
  };
  return {
    react,
    reset() { cursor = 0; }
  };
}

function fakeReactDom() {
  return {
    createPortal(node) { return node; },
    createRoot() { return { render() {}, unmount() {} }; }
  };
}

async function loadModule() {
  const esbuild = await import('esbuild');
  const result = await esbuild.build({
    entryPoints: [join(rootDir, 'src', 'hosts', 'dsh', 'client', 'composer-tools.js')],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    jsx: 'automatic',
    external: ['react', 'react-dom', 'react/jsx-runtime'],
    logLevel: 'silent'
  });
  // 构建产物是字节数组而不是字符串；esbuild 的 cjs 输出在结尾返回 exports 表。
  const code = new TextDecoder('utf-8').decode(result.outputFiles[0].contents);
  const harness = fakeReact();
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module,
    exports: module.exports,
    require(specifier) {
      if (specifier === 'react') return harness.react;
      if (specifier === 'react-dom') return fakeReactDom();
      throw new Error(`未预期的模块：${specifier}`);
    },
    console,
    setTimeout,
    clearTimeout
  }, { filename: 'composer-tools.cjs' });
  return { exported: module.exports, harness };
}

function textOf(node) {
  if (node === null || node === undefined || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  const children = Array.isArray(node.children) ? node.children : [];
  return children.map(textOf).join('');
}

test('浮层定位：上方够用向上弹，不够则翻到下方，且夹在视口内', async () => {
  const { exported } = await loadModule();
  const viewport = { width: 1200, height: 800 };
  const above = exported.placePanel({ top: 700, bottom: 730, left: 900, right: 960 }, viewport);
  assert.equal(above.placement, 'top');
  assert.ok(above.top >= 12);
  assert.ok(above.top + above.height <= 700);

  const below = exported.placePanel({ top: 40, bottom: 70, left: 900, right: 960 }, viewport);
  assert.equal(below.placement, 'bottom');
  assert.ok(below.top >= 70);
  assert.ok(below.left + below.width <= viewport.width);

  const narrow = exported.placePanel({ top: 600, bottom: 630, left: 300, right: 360 }, { width: 375, height: 700 });
  assert.ok(narrow.width <= 375 - 24);
  assert.ok(narrow.left >= 12);
});

test('近期记忆摘取与关键帧注入：只取有编号条目，样式只注入一次', async () => {
  const { exported } = await loadModule();
  const items = exported.pickRecentMemories({
    recentMemories: [
      { id: 3, title: 'A', scope: 'project', tier: 'T1' },
      { title: '没有编号' },
      { id: 4, title: 'B' },
      { id: 5, title: 'C' }
    ]
  }, 2);
  // vm 里产出的数组属于另一个 realm，跨 realm 的 deepEqual 会失败，这里按值比较。
  assert.equal(items.map((item) => item.id).join(','), '3,4');
  assert.equal(exported.pickRecentMemories(null).length, 0);

  const appended = [];
  const head = {
    seen: new Set(),
    querySelector(selector) { return this.seen.has(selector) ? {} : null; },
    appendChild(node) { appended.push(node); this.seen.add(`#${node.id}`); }
  };
  const doc = { head, createElement() { return { id: '', textContent: '' }; } };
  assert.equal(exported.ensureOverlayStyles(doc), true);
  assert.equal(exported.ensureOverlayStyles(doc), true);
  assert.equal(appended.length, 1);
  assert.match(appended[0].textContent, /prefers-reduced-motion/);
  assert.equal(exported.ensureOverlayStyles(null), false);
});

test('关闭状态的工具栏只渲染按钮文案，不渲染浮层内容', async () => {
  const { exported } = await loadModule();
  const tree = exported.MemoryToolbarToggle({});
  const text = textOf(tree);
  assert.equal(text, '记忆', `关闭状态不应渲染浮层，实际：${text}`);
  assert.equal(exported.MemoryOverlaySlot({}), null, '占位插槽必须返回 null');
});
