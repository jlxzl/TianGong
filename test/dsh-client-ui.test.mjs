// 源码约束集中检查。产物加载与插槽行为由 dsh-client-materialize 验证。
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const clientDir = join(rootDir, 'src', 'hosts', 'dsh', 'client');

const DANGEROUS_DOM = /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/;
const EMOJI = /\p{Extended_Pictographic}/u;

function assertCleanText(name, text) {
  assert.ok(!/\uFEFF/.test(text), `${name} 不应包含 UTF-8 BOM`);
  assert.ok(!EMOJI.test(text), `${name} 不应包含 emoji`);
}

/** 去掉块注释：注释里可以出现「禁止使用 innerHTML」这类说明文字，代码里不行。 */
function stripBlockComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '');
}

/** 读源文件并断言编码、禁用 API 与「不许出现危险 DOM API」。 */
function readSource(file) {
  const path = join(clientDir, file);
  assert.ok(existsSync(path), `缺少客户端源文件 ${file}`);
  const text = readFileSync(path, 'utf8');
  assertCleanText(`src/hosts/dsh/client/${file}`, text);
  assert.ok(text.trim().length > 0, `${file} 不应为空`);
  assert.ok(!DANGEROUS_DOM.test(stripBlockComments(text)), `${file} 的代码不应使用 innerHTML/outerHTML/insertAdjacentHTML`);
  return text;
}

test('客户端源码：共享调用封装只有一份（index.js 不再自带 fetch），无重复平行实现', () => {
  const index = readSource('index.js');
  const api = readSource('api.js');
  for (const file of ['memory-panel.js', 'search-panel.js', 'fleet-panel.js', 'cost-panel.js', 'evolution-panel.js']) {
    const text = readSource(file);
    assert.ok(!/\bfetch\s*\(/.test(text), `${file} 不应直接调用 fetch，应复用 api.js`);
    assert.ok(/from '\.\/api\.js'/.test(text), `${file} 必须从 ./api.js 引入共享封装`);
  }

  assert.ok(/from '\.\/api\.js'/.test(index), 'index.js 必须从 ./api.js 引入共享封装');
  assert.ok(!/\bfetch\s*\(/.test(index), 'index.js 不应保留第二份 fetch 调用');
  assert.ok(!/async function callConsole/.test(index), 'index.js 不应保留第二份 callConsole');

  assert.match(api, /export const API_PATH = '\/tg\/api'/, 'api.js 必须声明 /tg/api 地址');
  assert.match(api, /export class ConsoleApiError/, 'api.js 必须提供带错误码的异常类型');
  assert.match(api, /export async function callConsole/, 'api.js 必须导出 callConsole');
  assert.match(api, /export async function tryConsole/, 'api.js 必须导出不抛错的 tryConsole');
  assert.match(api, /export function describeError/, 'api.js 必须导出 describeError');
  assert.match(api, /DEFAULT_TIMEOUT_MS/, 'api.js 必须声明超时');
  assert.match(api, /\{ ok: true, data \}/, 'api.js 必须记录成功响应形状');
  assert.match(api, /\{ ok: false, code, message \}/, 'api.js 必须记录失败响应形状');
  assert.match(api, /AbortController/, 'api.js 必须用 AbortController 实现超时');
});

test('客户端源码：只用 --dsw-alias-* 主题变量，不引入其它取色方式', () => {
  for (const file of ['api.js', 'memory-panel.js', 'search-panel.js', 'fleet-panel.js', 'cost-panel.js', 'evolution-panel.js', 'index.js']) {
    const text = readSource(file);
    const styleFragments = text.match(/var\(--[a-z0-9-]+\)/g) || [];
    for (const fragment of styleFragments) {
      assert.match(fragment, /var\(--dsw-alias-[a-z0-9-]+\)/, `${file} 引用了非主题变量 ${fragment}`);
    }
    assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(text), `${file} 不应写死十六进制颜色`);
    assert.ok(!/\brgba?\(/.test(text), `${file} 不应写死 rgb/rgba 颜色`);
  }
});
