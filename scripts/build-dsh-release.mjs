#!/usr/bin/env node
/**
 * 天工 DSH 分发包构建（开发/验收用，不随插件分发）
 *
 * 产物：release/dsh/tiangong-dsh-<version>/
 *   - 插件包本体（与 packages/dsh 一致，含 dist）
 *   - manifest.json：文件清单与逐文件 SHA256，便于离线核对
 *
 * 只做本地打包，不发布、不上传、不改动真实 profile。
 */

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const REQUIRED = [
  'package.json',
  'index.js',
  'cordis.patch.yml',
  'icon.svg',
  'locale/en.json',
  'locale/zh.json',
  'docs/DETAIL.md',
  'dist/host.mjs',
  'dist/client.js'
];

function listFiles(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(full);
    }
  };
  walk(dir);
  return out.sort();
}

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function main() {
  const pkgDir = join(rootDir, 'packages', 'dsh');
  const meta = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
  const version = String(meta.version || '').trim();
  if (!version) throw new Error('packages/dsh/package.json 缺少 version');

  for (const rel of REQUIRED) {
    if (!existsSync(join(pkgDir, rel))) throw new Error(`缺少分发文件：${rel}（请先运行 npm run build:dsh）`);
  }

  const targetRoot = join(rootDir, 'release', 'dsh');
  const target = join(targetRoot, `tiangong-dsh-${version}`);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });

  const files = listFiles(pkgDir);
  const manifest = { name: meta.name, version, engines: meta.engines, files: [] };
  for (const file of files) {
    const rel = relative(pkgDir, file).replaceAll('\\', '/');
    const dest = join(target, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(file, dest);
    manifest.files.push({ path: rel, bytes: statSync(file).size, sha256: sha256(file) });
  }

  writeFileSync(join(target, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  writeFileSync(
    join(targetRoot, `tiangong-dsh-${version}.sha256`),
    `${sha256(join(target, 'manifest.json'))}  manifest.json\n`,
    'utf8'
  );

  // 离线自查：分发包不得含 Antigravity 专属技能或 Google Flow 路由
  const forbidden = ['skills/flow-image', 'rules/AGENTS.md'];
  for (const rel of manifest.files.map((item) => item.path)) {
    if (forbidden.some((prefix) => rel.startsWith(prefix))) throw new Error(`分发包不应包含 ${rel}`);
  }

  console.log(`[TianGong DSH release] ${target}`);
  console.log(`[TianGong DSH release] files=${manifest.files.length}`);
  const host = manifest.files.find((item) => item.path === 'dist/host.mjs');
  const client = manifest.files.find((item) => item.path === 'dist/client.js');
  console.log(`[TianGong DSH release] host.mjs=${host.bytes} bytes client.js=${client.bytes} bytes`);
}

main();
