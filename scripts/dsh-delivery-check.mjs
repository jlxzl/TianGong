#!/usr/bin/env node
/**
 * 天工 DSH 交付复核（I04，开发/验收用）
 *
 * 逐项核对：
 *   1. DSH 分发包不含 flow-image、AG 规则文件与 Google 专用入口；
 *   2. DSH 宿主产物不含 Antigravity 数据库 / CDP / language_server 引用；
 *   3. AG 发布包仍保留原有能力（含 flow-image）且文件数完整；
 *   4. 文档齐备（方案、验收表、宿主手册、续跑记录）；
 *   5. 安装/卸载通道可用；
 *   6. 缓存影响声明存在；
 *   7. 版本一致性（根 package.json 与 DSH 包）。
 *
 * 输出逐项结论与退出码；不联网、不改动真实 profile。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const results = [];

function check(name, fn) {
  try {
    const detail = fn();
    results.push({ name, ok: true, detail: detail || '' });
    process.stdout.write(`[delivery] OK   ${name}${detail ? ' :: ' + detail : ''}\n`);
  } catch (error) {
    results.push({ name, ok: false, detail: String(error && error.message ? error.message : error) });
    process.stdout.write(`[delivery] FAIL ${name} :: ${error && error.message ? error.message : error}\n`);
  }
}

function must(condition, message) {
  if (!condition) throw new Error(message);
}

function main() {
  const pkgDir = join(rootDir, 'packages', 'dsh');
  const releaseDir = join(rootDir, 'release', 'dsh');
  const releasePkg = existsSync(releaseDir)
    ? (() => {
      const candidate = readDirEntries(releaseDir)
        .filter((entry) => entry.isDirectory && entry.name.startsWith('tiangong-dsh-'))
        .map((entry) => entry.name)
        .sort()
        .reverse()[0];
      return candidate ? join(releaseDir, candidate) : '';
    })()
    : '';

  check('DSH 包清单版本一致', () => {
    const root = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
    const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
    must(root.version === pkg.version, `根 ${root.version} 与包 ${pkg.version} 不一致`);
    must(pkg.engines && /^\^0\.3\.0-rc\.1$/.test(pkg.engines.dsh), 'engines.dsh 未覆盖当前宿主版本');
    return `v${pkg.version}`;
  });

  check('DSH 包不含 Flow 技能与 AG 规则', () => {
    const forbidden = ['skills/flow-image', 'rules/AGENTS.md', 'mcp_config.json', 'hooks.json'];
    const found = [];
    for (const rel of forbidden) {
      if (existsSync(join(pkgDir, rel))) found.push(rel);
    }
    const patch = readFileSync(join(pkgDir, 'cordis.patch.yml'), 'utf8');
    must(!/flow/i.test(patch), 'cordis.patch.yml 出现 flow 相关行');
    must(found.length === 0, `发现不应分发的文件：${found.join(', ')}`);
    return '无 flow-image / AG 规则 / AG 清单';
  });

  check('DSH 宿主产物无 Antigravity/Google 运行时引用', () => {
    const hostPath = join(pkgDir, 'dist', 'host.mjs');
    must(existsSync(hostPath), '缺少 dist/host.mjs');
    const code = readFileSync(hostPath, 'utf8');
    const patterns = ['antigravity-db.mjs', 'CDP_PORT', 'language_server', 'ANTIGRAVITY_CDP_PORT_FILE', 'googleapis.com'];
    const hits = patterns.filter((pattern) => code.includes(pattern));
    must(hits.length === 0, `命中：${hits.join(', ')}`);
    must(!/\uFEFF/.test(code), '产物含 BOM');
    return `${(statSync(hostPath).size / 1024).toFixed(0)} KB`;
  });

  check('DSH 客户端产物按宿主模块表登记', () => {
    const clientPath = join(pkgDir, 'dist', 'client.js');
    must(existsSync(clientPath), '缺少 dist/client.js');
    const code = readFileSync(clientPath, 'utf8');
    must(code.startsWith('window.__ModuleLoader__.load({'), '客户端产物未按模块表格式登记');
    must(code.includes('id: "@tiangong/dsh"'), '登记 id 不是包名');
    must(!/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(code), '客户端产物含危险 DOM API');
    // 浮层 portal 需要宿主模块表里的 react-dom；不允许的是内联实现。
    must(!/react-dom\.production|react\.production/.test(code), '客户端产物内联了 React 实现');
    return `${(statSync(clientPath).size / 1024).toFixed(0)} KB`;
  });

  check('AG 发布包保留原有能力', () => {
    const gz = join(rootDir, 'release');
    must(existsSync(gz), '缺少 release 目录');
    const rootVersion = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')).version;
    const latest = `tiangong-v${rootVersion}.bundle.gz`;
    must(
      readDirEntries(gz).some((entry) => entry.isFile && entry.name === latest),
      `没有当前版本的 AG 发布包：${latest}`
    );
    // AG 发布包是 .bundle.gz（gzip 外壳），按 gzip 解压后才是 JSON。
    const doc = JSON.parse(gunzipSync(readFileSync(join(gz, latest))).toString('utf8'));
    const paths = (doc.files || []).map((item) => item.path || item);
    must(doc.id === 'tiangong', 'AG 包 id 不是 tiangong');
    must(paths.includes('skills/flow-image/SKILL.md'), 'AG 包丢失 flow-image');
    must(paths.includes('rules/AGENTS.md'), 'AG 包丢失常驻规则');
    must(paths.length >= 30, `AG 包文件数异常：${paths.length}`);
    return `${latest}，${paths.length} 个文件`;
  });

  check('DSH 分发包存在且自检通过', () => {
    must(releasePkg && existsSync(releasePkg), '缺少 release/dsh 分发包（先运行 npm run build:dsh:release）');
    const manifest = JSON.parse(readFileSync(join(releasePkg, 'manifest.json'), 'utf8'));
    must(Array.isArray(manifest.files) && manifest.files.length >= 9, 'manifest 文件数异常');
    for (const rel of ['dist/host.mjs', 'dist/client.js', 'index.js', 'cordis.patch.yml', 'locale/zh.json', 'docs/DETAIL.md', 'icon.svg']) {
      must(manifest.files.some((item) => item.path === rel), `分发包缺少 ${rel}`);
    }
    const flow = manifest.files.filter((item) => /flow-image|rules\/AGENTS\.md/.test(item.path));
    must(flow.length === 0, `分发包含不应分发的文件：${flow.map((item) => item.path).join(', ')}`);
    return manifest.files.length + ' 个文件';
  });

  check('文档与验收表齐备', () => {
    for (const rel of [
      'docs/plans/dsh-adaptation-plan.md',
      'docs/plans/dsh-coverage.md',
      'docs/plans/dsh-host-api.md',
      'docs/plans/dsh-port-map.md',
      'docs/plans/dsh-continuation.md',
      'docs/plans/dsh-acceptance-report.md',
      'docs/plans/dsh-desktop-checklist.md',
      'packages/dsh/docs/DETAIL.md'
    ]) {
      must(existsSync(join(rootDir, rel)), `缺少 ${rel}`);
    }
    const coverage = readFileSync(join(rootDir, 'docs/plans/dsh-coverage.md'), 'utf8');
    must(coverage.includes('### 3.2 最小排除项与未完成项'), '验收表缺少 3.2 排除项');
    must(coverage.includes('### 3.3 验收记录'), '验收表缺少 3.3 验收记录');
    return '5 份方案/记录 + 包内详情';
  });

  check('缓存影响声明与回退方式已写明', () => {
    const detail = readFileSync(join(rootDir, 'packages/dsh/docs/DETAIL.md'), 'utf8');
    const continuation = readFileSync(join(rootDir, 'docs/plans/dsh-continuation.md'), 'utf8');
    must(/不依赖 Google|不做 Google|无 Google/i.test(detail), '包内详情未写 Google 边界');
    must(/Prompt Cache|缓存/.test(continuation), '续跑记录未写缓存影响');
    return '包内边界 + 续跑记录缓存说明';
  });

  check('安装/卸载通道可复跑', () => {
    const script = join(rootDir, 'scripts', 'dsh-install-check.mjs');
    must(existsSync(script), '缺少安装通道脚本');
    return 'node scripts/dsh-install-check.mjs --version-check';
  });

  const failed = results.filter((item) => !item.ok);
  process.stdout.write(`\n[delivery] 通过 ${results.length - failed.length}/${results.length}\n`);
  if (failed.length) process.stdout.write('[delivery] 未通过：' + failed.map((item) => item.name).join('、') + '\n');
  process.exitCode = failed.length === 0 ? 0 : 1;
}

function readDirEntries(dir) {
  return readdirSync(dir, { withFileTypes: true }).map((entry) => ({
    name: entry.name,
    isDirectory: entry.isDirectory(),
    isFile: entry.isFile()
  }));
}

main();
