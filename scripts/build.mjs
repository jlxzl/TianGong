/**
 * 天工（TianGong）统一构建脚本
 * 产物目录：dist/
 *   - dist/hook-dispatch.mjs（零外部依赖，供 hooks.json 高速调用）
 *   - dist/mcp-server.mjs（打包 MCP SDK + ext-apps，供 mcp_config.json 启动）
 *   - dist/app.html（单文件自包含 HTML，严格遵守默认 CSP）
 *   - dist/sidecar.mjs（零外部依赖，供 sidecars/native-bridge/main.mjs 启动）
 *   - dist/relaunch-worker.mjs（零外部依赖纯 Node 静态重启执行器）
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(rootDir, 'dist');
mkdirSync(distDir, { recursive: true });

const pkgMeta = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
const pkgVersion = String(pkgMeta.version || '0.4.1').trim();
const versionDefine = { __TIANGONG_VERSION__: JSON.stringify(pkgVersion) };

// 1. 打包钩子统一调度入口
await esbuild.build({
  entryPoints: [join(rootDir, 'src/hooks/dispatch.mjs')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'bundle',
  external: ['node:*'],
  define: versionDefine,
  outfile: join(distDir, 'hook-dispatch.mjs'),
  minify: false
});

// 2. 打包 MCP App 服务端
await esbuild.build({
  entryPoints: [join(rootDir, 'src/mcp/server.mjs')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'bundle',
  external: ['node:*'],
  define: versionDefine,
  outfile: join(distDir, 'mcp-server.mjs'),
  banner: {
    js: 'import { createRequire as __tgCreateRequire } from "node:module"; const require = __tgCreateRequire(import.meta.url);'
  },
  minify: false
});

// 3. 打包单文件自包含 MCP App HTML
const uiBuild = await esbuild.build({
  entryPoints: [join(rootDir, 'src/ui/app.ts')],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  define: versionDefine,
  write: false,
  minify: true
});

const bundledJs = uiBuild.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
const cssText = readFileSync(join(rootDir, 'src/ui/styles.css'), 'utf8');
const logoSvg = readFileSync(join(rootDir, 'assets/logo.svg'), 'utf8').trim();
const templateHtml = readFileSync(join(rootDir, 'src/ui/index.html'), 'utf8');

const finalHtml = templateHtml
  .replace(/__TIANGONG_VERSION__/g, () => pkgVersion)
  .replace('/* __TIANGONG_CSS__ */', () => cssText)
  .replace('<!-- __TIANGONG_LOGO_SVG__ -->', () => logoSvg)
  .replace('/* __TIANGONG_JS__ */', () => bundledJs);

writeFileSync(join(distDir, 'app.html'), finalHtml, 'utf8');

// 4. 打包 Native Bridge Sidecar 主入口（内联概览客户端注入脚本源码与版本号）
const overviewClientSource = readFileSync(join(rootDir, 'src/sidecar/overview-client.js'), 'utf8');
await esbuild.build({
  entryPoints: [join(rootDir, 'src/sidecar/main.mjs')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'bundle',
  external: ['node:*'],
  define: {
    ...versionDefine,
    __TIANGONG_OVERVIEW_CLIENT_SOURCE__: JSON.stringify(overviewClientSource)
  },
  outfile: join(distDir, 'sidecar.mjs'),
  minify: false
});

// 5. 打包静态独立 Antigravity 重启执行器
await esbuild.build({
  entryPoints: [join(rootDir, 'src/sidecar/relaunch-worker.mjs')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'bundle',
  external: ['node:*'],
  define: versionDefine,
  outfile: join(distDir, 'relaunch-worker.mjs'),
  minify: false
});

// 6. 校验关键 JSON 文件无 UTF-8 BOM 且语法合法
for (const rel of ['plugin.json', 'hooks.json', 'mcp_config.json', 'sidecars/native-bridge/sidecar.json']) {
  const full = join(rootDir, rel);
  const buf = readFileSync(full);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    throw new Error(`配置文件 ${rel} 不应包含 UTF-8 BOM`);
  }
  JSON.parse(buf.toString('utf8'));
}

const htmlKb = (Buffer.byteLength(finalHtml, 'utf8') / 1024).toFixed(1);
console.log(`TianGong 构建完成：dist/hook-dispatch.mjs, dist/mcp-server.mjs, dist/sidecar.mjs, dist/relaunch-worker.mjs, dist/app.html (${htmlKb} KB)`);
