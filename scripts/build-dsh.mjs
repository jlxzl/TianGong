/**
 * 天工 DeepSeek Harness 插件包构建
 *
 * 产物：
 * - packages/dsh/dist/host.mjs   宿主插件（零第三方运行时依赖，node 内置模块外置）
 * - packages/dsh/dist/client.js 客户端界面（存在 src/hosts/dsh/client/index.js 时构建）
 *
 * 与 AG 构建完全分离：本脚本不写 dist/，不改动 Antigravity 分发内容。
 */

import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkgDir = join(rootDir, 'packages', 'dsh');
const distDir = join(pkgDir, 'dist');

const pkgMeta = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
const version = String(pkgMeta.version || '0.0.0').trim();
const pluginMeta = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));

if (String(pluginMeta.version || '').trim() !== version) {
  throw new Error(
    `[TianGong DSH build] 版本不一致：根 package.json 为 ${version}，packages/dsh/package.json 为 ${pluginMeta.version}`
  );
}

const versionDefine = { __TIANGONG_VERSION__: JSON.stringify(version) };

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

function assertEsmBundleSafe(name, code) {
  if (/\uFEFF/.test(code)) throw new Error(`[TianGong DSH build] ${name} 产物包含 UTF-8 BOM`);
  if (/\brequire\s*\(\s*["']@modelcontextprotocol\/sdk["']/.test(code)) {
    throw new Error(`[TianGong DSH build] ${name} 产物错误地打入了 MCP SDK`);
  }
  if (/antigravity\.google|gemini/i.test(code) && name === 'host.mjs') {
    // 允许出现在注释与文案中；这里只拦截明显的宿主探测调用。
    if (/CDP_PORT|antigravity-db\.mjs/.test(code)) {
      throw new Error(`[TianGong DSH build] ${name} 产物包含 Antigravity 专用运行时引用`);
    }
  }
}

const hostBuild = await esbuild.build({
  entryPoints: [join(rootDir, 'src/hosts/dsh/index.mjs')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'bundle',
  external: ['node:*'],
  define: versionDefine,
  outfile: join(distDir, 'host.mjs'),
  minify: false,
  charset: 'utf8',
  logLevel: 'silent'
});
if (hostBuild.errors.length > 0) {
  throw new Error(`[TianGong DSH build] 宿主插件构建失败：${hostBuild.errors.map((e) => e.text).join('; ')}`);
}

const hostCode = readFileSync(join(distDir, 'host.mjs'), 'utf8');
assertEsmBundleSafe('host.mjs', hostCode);

const clientEntry = join(rootDir, 'src/hosts/dsh/client/index.js');
let clientSize = 0;
if (existsSync(clientEntry)) {
  const clientBuild = await esbuild.build({
    entryPoints: [clientEntry],
    bundle: true,
    platform: 'neutral',
    // DSH 客户端 bundle 是惰性 CJS：执行只登记 factory，由宿主模块表提供 require。
    format: 'cjs',
    target: 'es2022',
    packages: 'bundle',
    // React 由宿主浏览器模块表提供，客户端产物不得自带第二份。
    external: ['react', 'react-dom', 'react/jsx-runtime'],
    define: versionDefine,
    write: false,
    minify: true,
    charset: 'utf8',
    logLevel: 'silent'
  });
  if (clientBuild.errors.length > 0) {
    throw new Error(`[TianGong DSH build] 客户端构建失败：${clientBuild.errors.map((e) => e.text).join('; ')}`);
  }
  const pkgName = String(pluginMeta.name || '');
  const body = clientBuild.outputFiles[0].text.trim();
  // 宿主客户端 bundle 是惰性 CJS：factory 内必须先补 `module` / `exports`，
  // 再执行 esbuild 的 CJS 产物（它会写 module.exports），最后返回 module.exports。
  const wrapped = [
    'window.__ModuleLoader__.load({',
    `  id: ${JSON.stringify(pkgName)},`,
    '  factory(require) {',
    '    var module = { exports: {} };',
    '    var exports = module.exports;',
    body,
    '    return module.exports;',
    '  },',
    '});',
    ''
  ].join('\n');
  writeFileSync(join(distDir, 'client.js'), wrapped, 'utf8');
  const clientCode = readFileSync(join(distDir, 'client.js'), 'utf8');
  if (/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(clientCode)) {
    throw new Error('[TianGong DSH build] 客户端产物包含禁止的 innerHTML/outerHTML/insertAdjacentHTML');
  }
  if (/\p{Extended_Pictographic}/u.test(clientCode)) {
    throw new Error('[TianGong DSH build] 客户端产物包含禁止的 emoji 字符');
  }
  if (!clientCode.startsWith(`window.__ModuleLoader__.load({\n  id: ${JSON.stringify(pkgName)}`)) {
    throw new Error('[TianGong DSH build] 客户端产物必须按宿主模块表登记 factory');
  }
  clientSize = statSync(join(distDir, 'client.js')).size;
}

// 分发清单必须能覆盖实际产物
const manifestFiles = new Set(pluginMeta.files || []);
for (const required of ['index.js', 'cordis.patch.yml', 'locale/*.json', 'docs', 'icon.svg']) {
  if (!manifestFiles.has(required)) {
    throw new Error(`[TianGong DSH build] packages/dsh/package.json 的 files 缺少 ${required}`);
  }
}

writeFileSync(join(distDir, 'build-meta.json'), JSON.stringify({ version, builtAt: new Date().toISOString() }, null, 2) + '\n', 'utf8');

const hostSize = statSync(join(distDir, 'host.mjs')).size;
console.log(`[TianGong DSH build] 完成 v${version}：packages/dsh/dist/host.mjs ${(hostSize / 1024).toFixed(1)} KB${clientSize ? `，client.js ${(clientSize / 1024).toFixed(1)} KB` : ''}`);
