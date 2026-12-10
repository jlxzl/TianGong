import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { auditFrontendFiles } from '../src/core/ui-static-audit.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = join(__dirname, '..');

function decodeJsUnicodeEscapes(text) {
  return String(text || '')
    .replace(/\\u\{([0-9a-fA-F]+)\}/g, (match, hex) => {
      const cp = Number.parseInt(hex, 16);
      return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    })
    .replace(/\\u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fA-F]{2})/g, (_m, hi, lo) => {
      const code = ((Number.parseInt(hi, 16) - 0xd800) << 10) + (Number.parseInt(lo, 16) - 0xdc00) + 0x10000;
      return String.fromCodePoint(code);
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_m, hex) => String.fromCodePoint(Number.parseInt(hex, 16)));
}

function stripCommentsForCodeScan(relPath, text) {
  if (/\.html?$/i.test(relPath)) return text.replace(/<!--[\s\S]*?-->/g, '');
  if (/\.css$/i.test(relPath)) return text.replace(/\/\*[\s\S]*?\*\//g, '');
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function assertSafeFrontendText(label, text, opts = {}) {
  const targetForApiScan = opts.allowInComments ? stripCommentsForCodeScan(label, text) : text;
  const forbiddenApiPattern = new RegExp(
    `\\b(?:${['inner', 'HTML'].join('')}|${['outer', 'HTML'].join('')}|${['insert', 'Adjacent', 'HTML'].join('')})\\b`
  );
  assert.equal(forbiddenApiPattern.test(targetForApiScan), false, `${label} 严禁包含受限 DOM 注入 API`);
  assert.equal(/\p{Extended_Pictographic}/u.test(text), false, `${label} 严禁包含 emoji`);
  assert.equal(/\p{Extended_Pictographic}/u.test(decodeJsUnicodeEscapes(text)), false, `${label} 严禁包含转义 emoji`);
}

function assertUtf8NoBom(label, rawBuf) {
  const hasBom = rawBuf.length >= 3 && rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf;
  assert.equal(hasBom, false, `${label} 必须为 UTF-8 无 BOM 编码`);
}

const STRICT_RAW_FILES = new Set([
  'src/ui/evolution-view.ts',
  'src/ui/session-search-view.ts',
  'src/ui/app.ts',
  'src/ui/index.html',
  'src/ui/styles.css',
  'src/sidecar/sidebar-panel.js',
  'src/sidecar/overview-client.js',
  'src/sidecar/session-tabs.js'
]);

test('ui-safety: src/ui/*（含 evolution-view.ts、session-search-view.ts）与 src/sidecar/*.js 严格零受限 DOM API、零 emoji、UTF-8 无 BOM', async () => {
  const uiFiles = readdirSync(join(ROOT_DIR, 'src/ui'))
    .filter((f) => /\.(?:ts|js|html|css)$/i.test(f))
    .map((f) => `src/ui/${f}`);
  assert.ok(uiFiles.includes('src/ui/evolution-view.ts'), '必须显式扫描 src/ui/evolution-view.ts');
  assert.ok(uiFiles.includes('src/ui/session-search-view.ts'), '必须显式扫描 src/ui/session-search-view.ts');

  const sidecarClientFiles = readdirSync(join(ROOT_DIR, 'src/sidecar'))
    .filter((f) => /\.js$/i.test(f))
    .map((f) => `src/sidecar/${f}`);
  assert.ok(sidecarClientFiles.includes('src/sidecar/sidebar-panel.js'));
  assert.ok(sidecarClientFiles.includes('src/sidecar/overview-client.js'));
  assert.ok(sidecarClientFiles.includes('src/sidecar/session-tabs.js'));

  const allFiles = [...uiFiles, ...sidecarClientFiles];
  for (const relPath of allFiles) {
    const absPath = join(ROOT_DIR, relPath);
    const rawBuf = readFileSync(absPath);
    assertUtf8NoBom(relPath, rawBuf);
    const text = rawBuf.toString('utf8');
    assertSafeFrontendText(relPath, text, { allowInComments: !STRICT_RAW_FILES.has(relPath) });
  }

  // 验证 overview-client.js 内联样式类名统一以 .tg-srv- 开头
  const ovText = readFileSync(join(ROOT_DIR, 'src/sidecar/overview-client.js'), 'utf8');
  const styleMatch = ovText.match(/const STYLE_CSS = `([\s\S]*?)`;/);
  assert.ok(styleMatch, 'overview-client.js 必须存在 STYLE_CSS');
  const classMatches = [...styleMatch[1].matchAll(/(?:^|[,\s>~+])\.([a-zA-Z_-][a-zA-Z0-9_-]*)/gm)];
  assert.ok(classMatches.length > 0);
  for (const m of classMatches) {
    assert.equal(m[1].startsWith('tg-srv-'), true, `overview-client.js CSS 类名 .${m[1]} 必须以 .tg-srv- 开头`);
  }

  // 验证 evolution-view.ts 与 app.ts 编译产物零受限 API、零报错
  const pkgMeta = JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8'));
  const pkgVersion = String(pkgMeta.version || '0.21.0').trim();
  const builtEvo = await esbuild.build({
    entryPoints: [join(ROOT_DIR, 'src/ui/evolution-view.ts')],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    write: false
  });
  assert.equal(builtEvo.errors.length, 0);
  assert.equal(builtEvo.warnings.length, 0);
  assertSafeFrontendText('evolution-view bundle', builtEvo.outputFiles[0].text);

  const builtSearch = await esbuild.build({
    entryPoints: [join(ROOT_DIR, 'src/ui/session-search-view.ts')],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    write: false
  });
  assert.equal(builtSearch.errors.length, 0);
  assert.equal(builtSearch.warnings.length, 0);
  assertSafeFrontendText('session-search-view bundle', builtSearch.outputFiles[0].text);

  const builtApp = await esbuild.build({
    entryPoints: [join(ROOT_DIR, 'src/ui/app.ts')],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    globalName: 'TianGongPanelMod',
    target: 'es2022',
    define: { __TIANGONG_VERSION__: JSON.stringify(pkgVersion) },
    write: false
  });
  assert.equal(builtApp.errors.length, 0);
  assert.equal(builtApp.warnings.length, 0);
  assertSafeFrontendText('app bundle', builtApp.outputFiles[0].text);

  // 运行确定性静态前端体检，确保零违规
  const auditRes = auditFrontendFiles(allFiles, { workspaceRoot: ROOT_DIR });
  assert.equal(auditRes.findings.length, 0, `前端静态体检必须零违规: ${JSON.stringify(auditRes.findings)}`);
});
