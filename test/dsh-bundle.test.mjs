/**
 * 天工 DSH 独立插件包构建与分发门禁
 * - 覆盖：bundle 清单（exports/files/dsh.bundle.patch/engines.dsh）、补丁行、语言包与详情文档、
 *   图标、构建产物可加载、产物无 BOM/无 innerHTML、与根版本一致
 * - 不安装到真实 profile，不启动宿主
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkgDir = join(rootDir, 'packages', 'dsh');

function readJson(path) {
  const buf = readFileSync(path);
  assert.ok(!(buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf), `${path} 不应包含 UTF-8 BOM`);
  return JSON.parse(buf.toString('utf8'));
}

test('DSH 插件包清单：bundle 补丁、分发文件、语言包与详情文档齐备', () => {
  const rootMeta = readJson(join(rootDir, 'package.json'));
  const meta = readJson(join(pkgDir, 'package.json'));

  assert.equal(meta.name, '@tiangong/dsh');
  assert.equal(meta.private, true);
  assert.equal(meta.type, 'module');
  assert.equal(meta.version, rootMeta.version, 'DSH 包版本必须与根 package.json 一致');
  assert.deepEqual(meta.dsh.bundle, { patch: './cordis.patch.yml' });
  assert.equal(meta.dsh.client.platform, 'web');
  assert.equal(meta.dsh.client.immediately, true);
  assert.ok(meta.engines && typeof meta.engines.dsh === 'string', '必须声明 engines.dsh');
  assert.match(meta.engines.dsh, /^\^0\.3\.0-rc\.1$/, 'engines.dsh 必须覆盖当前实测宿主版本');

  const exportsMap = meta.exports || {};
  assert.equal(exportsMap['.'], './index.js');
  assert.equal(exportsMap['./icon'], './icon.svg');
  assert.ok(exportsMap['./locale/*.json'], '必须导出 locale 资源');
  for (const required of ['index.js', 'cordis.patch.yml', 'locale/*.json', 'docs', 'icon.svg']) {
    assert.ok((meta.files || []).includes(required), `files 缺少 ${required}`);
  }

  const patch = readFileSync(join(pkgDir, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /- insert:/);
  assert.match(patch, /id: tiangong/);
  assert.match(patch, /name: '@tiangong\/dsh'/);

  const index = readFileSync(join(pkgDir, 'index.js'), 'utf8');
  assert.match(index, /from '\.\/dist\/host\.mjs'/, '入口必须从构建产物读取实现');
  assert.match(index, /export const apply = host\.apply/, '入口必须导出 apply');
  assert.match(index, /export const inject = host\.inject/, '入口必须导出 inject');

  for (const locale of ['en.json', 'zh.json']) {
    const data = readJson(join(pkgDir, 'locale', locale));
    assert.ok(data.meta && data.meta.title && data.meta.description, `${locale} 缺少 meta.title/description`);
    assert.equal(data.meta.detail, 'docs/DETAIL.md');
    assert.ok(existsSync(join(pkgDir, data.meta.detail)), `${locale} 指向的详情文档不存在`);
  }

  const iconPath = join(pkgDir, 'icon.svg');
  const icon = readFileSync(iconPath, 'utf8');
  assert.ok(statSync(iconPath).size < 256 * 1024, '图标不得超过 256 KiB');
  assert.match(icon, /^<svg[\s>]/);
  assert.match(icon, /viewBox="0 0 128 128"/);
  assert.ok(!/\uFEFF/.test(icon), '图标不应包含 BOM');
});

test('DSH 插件包构建：产物可加载、无 BOM、无危险 DOM API', async () => {
  const hostPath = join(pkgDir, 'dist', 'host.mjs');
  assert.ok(existsSync(hostPath), '缺少 dist/host.mjs');
  const code = readFileSync(hostPath, 'utf8');
  assert.ok(!/\uFEFF/.test(code), '产物不应包含 BOM');
  assert.ok(!/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(code), '产物不应包含危险 DOM API');
  assert.ok(statSync(hostPath).size < 3 * 1024 * 1024, '宿主产物体积异常');

  const mod = await import(pathToFileURL(hostPath));
  assert.equal(mod.name, 'tiangong-dsh');
  assert.equal(typeof mod.apply, 'function');
  assert.ok(Array.isArray(mod.inject) && mod.inject.includes('tools'), 'inject 必须声明 tools');

  const client = readFileSync(join(pkgDir, 'dist', 'client.js'), 'utf8');
  assert.ok(Buffer.byteLength(client) < 200 * 1024, 'client.js 超过 200 KiB 上限');
  assert.ok(client.startsWith('window.__ModuleLoader__.load({\n  id: "@tiangong/dsh"'));
  assert.match(client, /factory\(require\)/);
  assert.doesNotMatch(client, /\uFEFF|\p{Extended_Pictographic}|\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/u);
  assert.doesNotMatch(client, /react-dom\.production|react\.production/);
  const dependencies = Array.from(client.matchAll(/require\(\s*"([^"]+)"\s*\)/g), match => match[1]);
  assert.ok(dependencies.includes('react'));
  for (const name of dependencies) assert.ok(['react', 'react-dom'].includes(name), name);
});
