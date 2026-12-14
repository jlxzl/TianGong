// 使用生产脚本生成的完整产物。只复用编译结果，每次物化都使用新的宿主与 React 桩。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const code = readFileSync(new URL('../../packages/dsh/dist/client.js', import.meta.url), 'utf8');
const client = new vm.Script(code, { filename: 'client.js' });

/** 宿主提供的 react-dom 桩：浮层 portal 只需要 createPortal / createRoot 最小面。 */
function fakeReactDom() {
  return {
    createPortal(node) {
      return node;
    },
    createRoot() {
      return { render() {}, unmount() {} };
    }
  };
}

function fakeReact() {
  // React 把子节点放在 props.children 里，Card / Notice 这类展示组件会读它；
  // 这里额外保留一份 children 字段，方便测试直接遍历元素树。
  const createElement = (type, props, ...children) => {
    const normalized = { ...(props || {}) };
    if (children.length > 0) normalized.children = children.length === 1 ? children[0] : children;
    return { type, props: normalized, children };
  };
  return {
    default: { createElement },
    createElement,
    useState: (initial) => [initial, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useRef: (initial) => ({ current: initial })
  };
}

export function loadClient(logger = console) {
  let registered = null;
  const sandbox = {
    window: { __ModuleLoader__: { load(registration) { registered = registration; } } },
    console: logger,
    setTimeout,
    clearTimeout,
    AbortController,
    fetch: async () => ({ ok: true, status: 200, text: async () => '{"ok":true,"data":{}}' })
  };
  client.runInNewContext(sandbox);
  assert.ok(registered, '产物必须调用 window.__ModuleLoader__.load');
  assert.equal(registered.id, '@tiangong/dsh', '登记 id 必须是包名');
  assert.equal(typeof registered.factory, 'function');

  const required = [];
  const exported = registered.factory((specifier) => {
    required.push(specifier);
    if (specifier === 'react') return fakeReact();
    if (specifier === 'react-dom') return fakeReactDom();
    throw new Error(`客户端产物请求了宿主未提供的模块：${specifier}`);
  });
  return { exported, required };
}
