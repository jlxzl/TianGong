import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  auditFrontendFiles,
  auditFrontendSource,
  formatUiAuditFindings,
  UI_AUDIT_RULES
} from '../src/core/ui-static-audit.mjs';
import { runUiAuditCli } from '../src/cli/ui-audit-cli.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'tg-ui-audit-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UI_AUDIT_RULES 契约：包含全部 8 条只读规则元数据', () => {
  assert.equal(Array.isArray(UI_AUDIT_RULES), true);
  assert.equal(Object.isFrozen(UI_AUDIT_RULES), true);
  assert.equal(UI_AUDIT_RULES.length, 8);
  const ids = UI_AUDIT_RULES.map((r) => r.id);
  assert.deepEqual(ids, [
    'css-outline-none-no-focus-visible',
    'css-transition-all',
    'html-viewport-disable-zoom',
    'html-icon-button-no-label',
    'html-img-missing-alt',
    'css-animation-no-reduced-motion',
    'css-modal-missing-overscroll',
    'ui-ai-slop-pattern'
  ]);
  for (const rule of UI_AUDIT_RULES) {
    assert.ok(['high', 'medium', 'low'].includes(rule.severity));
    assert.ok(rule.summary && rule.hint);
  }
  const byId = new Map(UI_AUDIT_RULES.map((r) => [r.id, r]));
  for (const id of [
    'css-outline-none-no-focus-visible',
    'css-transition-all',
    'html-viewport-disable-zoom',
    'html-icon-button-no-label',
    'html-img-missing-alt',
    'ui-ai-slop-pattern'
  ]) {
    const exts = byId.get(id)?.extensions || [];
    assert.ok(exts.includes('.svelte'), `${id} extensions 必须包含 .svelte`);
    assert.ok(exts.includes('.astro'), `${id} extensions 必须包含 .astro`);
  }
});

test('规则 1 (css-outline-none-no-focus-visible)：正向命中与注释/:focus-visible 放行', () => {
  const dirtyCss = [
    '/* 顶部多行注释',
    '   outline: none; :focus-visible 写在注释内不得生效 */',
    '.btn {',
    '  color: red;',
    '  outline: none;',
    '}',
    '.input {',
    '  outline: 0;',
    '}'
  ].join('\n');
  const res = auditFrontendSource(dirtyCss, 'src/ui/card.css');
  assert.equal(res.findings.length, 2);
  assert.deepEqual(
    res.findings.map((f) => ({ ruleId: f.ruleId, severity: f.severity, line: f.line })),
    [
      { ruleId: 'css-outline-none-no-focus-visible', severity: 'high', line: 5 },
      { ruleId: 'css-outline-none-no-focus-visible', severity: 'high', line: 8 }
    ]
  );

  // Vue <style> 正向命中与准确行号
  const dirtyVue = [
    '<template>',
    '  <button type="button">确定</button>',
    '</template>',
    '<style scoped>',
    '.btn {',
    '  outline: none;',
    '}',
    '</style>'
  ].join('\n');
  const vueRes = auditFrontendSource(dirtyVue, 'src/views/Demo.vue');
  assert.equal(vueRes.findings.length, 1);
  assert.equal(vueRes.findings[0].ruleId, 'css-outline-none-no-focus-visible');
  assert.equal(vueRes.findings[0].line, 6);

  // 同文件已有 :focus-visible 时放行不误报
  const cleanCss = [
    '.btn { outline: none; }',
    '.btn:focus-visible { outline: 2px solid var(--accent); }'
  ].join('\n');
  assert.equal(auditFrontendSource(cleanCss, 'src/ui/card.css').findings.length, 0);

  // TSX 文件不触发仅限 CSS/Vue/HTML style 的该规则
  const tsxSrc = 'export const Box = () => <input style={{ outline: "none" }} />;';
  assert.equal(auditFrontendSource(tsxSrc, 'src/components/Box.tsx').findings.length, 0);
});

test('规则 2 (css-transition-all)：正向命中与合成层属性/注释/字符串示例排除', () => {
  const cssSrc = [
    '/* transition: all 0.2s; */',
    '.a { content: "transition: all"; }',
    '.b {',
    '  transition: all 0.2s ease;',
    '}',
    '.c {',
    '  transition-property: all;',
    '}',
    '.ok { transition: transform 0.2s ease, opacity 0.2s ease; }',
    '.ok2 { transition: allow-discrete 0.2s; }'
  ].join('\n');
  const cssRes = auditFrontendSource(cssSrc, 'styles/btn.css');
  assert.deepEqual(
    cssRes.findings.map((f) => ({ ruleId: f.ruleId, severity: f.severity, line: f.line })),
    [
      { ruleId: 'css-transition-all', severity: 'medium', line: 4 },
      { ruleId: 'css-transition-all', severity: 'medium', line: 7 }
    ]
  );

  // TSX 内联样式对象命中，但字符串示例与注释不误报
  const tsxSrc = [
    '// transition: all 0.2s',
    'const docExample = "禁止使用 transition: all 0.2s";',
    'export function Panel() {',
    '  return <div style={{ transition: "all 0.25s ease" }}>ok</div>;',
    '}'
  ].join('\n');
  const tsxRes = auditFrontendSource(tsxSrc, 'src/components/Panel.tsx');
  assert.equal(tsxRes.findings.length, 1);
  assert.equal(tsxRes.findings[0].ruleId, 'css-transition-all');
  assert.equal(tsxRes.findings[0].line, 4);

  // C1：内联 style 线性扫描防 ReDoS + 时长前置 transition + Vue 对象隔离
  const redosHtml = `<div style="transition: ${Array(60).fill('opacity ').join(', ')}color 1s"></div>`;
  const t0 = performance.now();
  const redosRes = auditFrontendSource(redosHtml, 'src/views/Fast.html');
  const elapsedMs = performance.now() - t0;
  assert.equal(redosRes.findings.length, 0);
  assert.ok(elapsedMs < 100, `60 段内联 transition 扫描耗时过长: ${elapsedMs.toFixed(2)}ms`);

  const shortAllHtml = '<div style="transition: 0.2s all ease"></div>';
  const shortAllRes = auditFrontendSource(shortAllHtml, 'src/views/Short.html');
  assert.equal(shortAllRes.findings.length, 1);
  assert.equal(shortAllRes.findings[0].ruleId, 'css-transition-all');

  const vueClean = '<div :style="{ transition: \'opacity 0.2s\', mode: \'all\' }"></div>';
  assert.equal(auditFrontendSource(vueClean, 'src/views/VueMode.vue').findings.length, 0);

  const vueAll = '<div :style="{ transition: \'opacity 0.2s, all 0.3s\' }"></div>';
  assert.equal(auditFrontendSource(vueAll, 'src/views/VueAll.vue').findings.length, 1);

  const vuePropAll = '<div :style="{ transitionProperty: \'all\' }"></div>';
  assert.equal(auditFrontendSource(vuePropAll, 'src/views/VueProp.vue').findings.length, 1);
});

test('规则 3 (html-viewport-disable-zoom)：user-scalable=no/0 与 maximum-scale=1 命中及合规放行', () => {
  const htmlSrc = [
    '<!doctype html>',
    '<html><head>',
    '  <!-- <meta name="viewport" content="user-scalable=no"> -->',
    '  <meta content="width=device-width, maximum-scale=1.0" name="viewport">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1, user-scalable=0">',
    '</head></html>'
  ].join('\n');
  const res = auditFrontendSource(htmlSrc, 'index.html');
  assert.deepEqual(
    res.findings.map((f) => ({ ruleId: f.ruleId, severity: f.severity, line: f.line })),
    [
      { ruleId: 'html-viewport-disable-zoom', severity: 'high', line: 4 },
      { ruleId: 'html-viewport-disable-zoom', severity: 'high', line: 5 }
    ]
  );

  const cleanHtml = '<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=2">';
  assert.equal(auditFrontendSource(cleanHtml, 'index.html').findings.length, 0);
});

test('规则 4 (html-icon-button-no-label)：单行/多行图标按钮命中与带文本/标签/动态绑定放行', () => {
  const vueSrc = [
    '<template>',
    '  <button type="button" aria-label="关闭"><svg><path d="M0 0"/></svg></button>',
    '  <button type="button" :aria-label="label"><CloseIcon /></button>',
    '  <button type="button"><svg><path d="M0 0"/></svg><span>设置</span></button>',
    '  <button type="button">{{ dynamicText }}<svg /></button>',
    '  <!-- <button><svg /></button> -->',
    '  <button',
    '    type="button"',
    '    class="icon-only">',
    '    <svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="4" /></svg>',
    '  </button>',
    '  <button><i class="ri-close-line"></i></button>',
    '</template>'
  ].join('\n');
  const vueRes = auditFrontendSource(vueSrc, 'src/components/Toolbar.vue');
  assert.deepEqual(
    vueRes.findings.map((f) => ({ ruleId: f.ruleId, severity: f.severity, line: f.line })),
    [
      { ruleId: 'html-icon-button-no-label', severity: 'high', line: 7 },
      { ruleId: 'html-icon-button-no-label', severity: 'high', line: 12 }
    ]
  );

  // JSX：含 JSX 注释与动态路径 SVG 仍应命中；含 {label} 或 {...props} 应放行
  const jsxSrc = [
    'export function Actions({ label, props }) {',
    '  return (',
    '    <>',
    '      <button onClick={() => fn(1 > 0)}><CloseIcon />{label}</button>',
    '      <button {...props}><CloseIcon /></button>',
    '      <button onClick={() => fn(1 > 0)}><svg>{iconPath}</svg></button>',
    '    </>',
    '  );',
    '}'
  ].join('\n');
  const jsxRes = auditFrontendSource(jsxSrc, 'src/components/Actions.jsx');
  assert.equal(jsxRes.findings.length, 1);
  assert.equal(jsxRes.findings[0].ruleId, 'html-icon-button-no-label');
  assert.equal(jsxRes.findings[0].line, 6);

  // M5：自闭合图标 + 文本 + 后置双标签图标不得吞字误报；真实双标签 SVG 纯图标按钮正常命中
  const svgMixed = '<button><svg viewBox="0 0 16 16" /><span>编辑</span><svg><path d="M0 0"/></svg></button>';
  assert.equal(auditFrontendSource(svgMixed, 'src/components/MixedSvg.html').findings.length, 0);

  const iMixed = '<button><i class="ri-edit" /><span>编辑</span><i class="ri-arrow"></i></button>';
  assert.equal(auditFrontendSource(iMixed, 'src/components/MixedI.html').findings.length, 0);

  const iPlainText = '<button><i>编辑</i></button>';
  assert.equal(auditFrontendSource(iPlainText, 'src/components/PlainI.html').findings.length, 0);

  const svgNsBad = '<button><svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg></button>';
  const svgNsRes = auditFrontendSource(svgNsBad, 'src/components/BadSvg.html');
  assert.equal(svgNsRes.findings.length, 1);
  assert.equal(svgNsRes.findings[0].ruleId, 'html-icon-button-no-label');
});

test('规则 5 (html-img-missing-alt)：缺少 alt 命中及 alt="" / :alt / v-bind:alt / 展开属性放行', () => {
  const tpl = [
    '<template>',
    '  <img src="/a.png" alt="商品图">',
    '  <img src="/deco.png" alt="">',
    '  <img :src="url" :alt="desc">',
    '  <img :src="url" v-bind:alt="desc">',
    '  <img v-bind="imgProps">',
    '  <img class="alt" data-alt="x" src="/bad1.png">',
    '  <img',
    '    src="/bad2.png"',
    '  />',
    '</template>'
  ].join('\n');
  const res = auditFrontendSource(tpl, 'src/views/Gallery.vue');
  assert.deepEqual(
    res.findings.map((f) => ({ ruleId: f.ruleId, severity: f.severity, line: f.line })),
    [
      { ruleId: 'html-img-missing-alt', severity: 'medium', line: 7 },
      { ruleId: 'html-img-missing-alt', severity: 'medium', line: 8 }
    ]
  );
});

test('规则 6 (css-animation-no-reduced-motion)：仅 CSS/SCSS/LESS 命中首个动画行并支持 reduced-motion 放行', () => {
  const badScss = [
    '// prefers-reduced-motion 在注释内无效',
    '.wrap { color: inherit; }',
    '@keyframes spin {',
    '  to { transform: rotate(360deg); }',
    '}',
    '.spinner {',
    '  animation: spin 1s linear infinite;',
    '}'
  ].join('\n');
  const res = auditFrontendSource(badScss, 'src/styles/loader.scss');
  assert.equal(res.findings.length, 1);
  assert.deepEqual(
    { ruleId: res.findings[0].ruleId, severity: res.findings[0].severity, line: res.findings[0].line },
    { ruleId: 'css-animation-no-reduced-motion', severity: 'medium', line: 3 }
  );

  const okCss = badScss + '\n@media (prefers-reduced-motion: reduce) { .spinner { animation: none; } }\n';
  assert.equal(auditFrontendSource(okCss, 'src/styles/loader.css').findings.length, 0);
});

test('规则 7 (css-modal-missing-overscroll)：弹层滚动容器命中与 contain/none 及 stylesheet 单词放行', () => {
  const cssSrc = [
    '.stylesheet-viewer {',
    '  overflow-y: auto;',
    '}',
    '.modal-body {',
    '  max-height: 70vh;',
    '  overflow-y: auto;',
    '}',
    '.drawer-panel {',
    '  overflow: scroll;',
    '  overscroll-behavior: contain;',
    '}',
    '@media (max-width: 768px) {',
    '  .bottom-sheet {',
    '    overflow: auto;',
    '  }',
    '}'
  ].join('\n');
  const res = auditFrontendSource(cssSrc, 'src/styles/overlays.css');
  assert.deepEqual(
    res.findings.map((f) => ({ ruleId: f.ruleId, severity: f.severity, line: f.line })),
    [
      { ruleId: 'css-modal-missing-overscroll', severity: 'medium', line: 6 },
      { ruleId: 'css-modal-missing-overscroll', severity: 'medium', line: 14 }
    ]
  );

  // m1：字符串内伪声明不误报，二值语法 overscroll-behavior: auto contain 正确放行
  const contentStrCss = '.modal-body::after { content: "overflow-y: auto"; }';
  assert.equal(auditFrontendSource(contentStrCss, 'src/styles/content.css').findings.length, 0);

  const twoValOverscrollCss = '.modal-body { overflow-y: auto; overscroll-behavior: auto contain; }';
  assert.equal(auditFrontendSource(twoValOverscrollCss, 'src/styles/twoval.css').findings.length, 0);
});

test('规则 8 (ui-ai-slop-pattern)：无 CSS 变量紫色渐变线索与 var(--*) 放行', () => {
  const slopVue = [
    '<template><div class="hero">Hi</div></template>',
    '<style>',
    '.hero {',
    '  background: linear-gradient(135deg, #6366f1, #8b5cf6);',
    '}',
    '.sub { background: linear-gradient(90deg, #8b5cf6, #a855f7); }',
    '</style>'
  ].join('\n');
  const res = auditFrontendSource(slopVue, 'src/pages/Landing.vue');
  assert.equal(res.findings.length, 1);
  assert.deepEqual(
    { ruleId: res.findings[0].ruleId, severity: res.findings[0].severity, line: res.findings[0].line },
    { ruleId: 'ui-ai-slop-pattern', severity: 'low', line: 4 }
  );

  const tokenCss = '.hero { color: var(--tg-text); background: linear-gradient(135deg, #6366f1, #8b5cf6); }';
  assert.equal(auditFrontendSource(tokenCss, 'src/styles/hero.css').findings.length, 0);
});

test('auditFrontendFiles 与 formatUiAuditFindings：后端过滤、Fail-Open、截断与仓库自身 UI 干跑验证', () => {
  const ws = makeTempDir('tg-ui-files-');
  mkdirSync(join(ws, 'src', 'ui'), { recursive: true });
  mkdirSync(join(ws, 'src', 'backend'), { recursive: true });
  mkdirSync(join(ws, 'docs'), { recursive: true });

  writeFileSync(join(ws, 'src', 'ui', 'bad.css'), [
    '.a { outline: none; }',
    '.b { transition: all 0.2s; }',
    '.modal { overflow-y: auto; }',
    '.hero { background: linear-gradient(135deg, #6366f1, #a855f7); }'
  ].join('\n'), 'utf8');
  writeFileSync(join(ws, 'src', 'backend', 'Program.cs'), 'public class Program {}', 'utf8');
  writeFileSync(join(ws, 'src', 'backend', 'service.mjs'), 'export const x = 1;', 'utf8');
  writeFileSync(join(ws, 'docs', 'review.html'), '<img src="x.png">', 'utf8');

  const report = auditFrontendFiles(
    [
      'src/ui/bad.css',
      'src/backend/Program.cs',
      'src/backend/service.mjs',
      'docs/review.html',
      'src/ui/not-found.css'
    ],
    { cwd: ws }
  );

  assert.deepEqual(report.scannedFiles, ['src/ui/bad.css']);
  assert.equal(report.summary.total, 4);
  assert.equal(report.summary.high, 1);
  assert.equal(report.summary.medium, 2);
  assert.equal(report.summary.low, 1);

  const formattedTrunc = formatUiAuditFindings(report, { maxItems: 2 });
  const lines = formattedTrunc.split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[2], /其余 2 条静态扫描线索已省略（共 4 条）/);
  assert.equal(formatUiAuditFindings({ findings: [] }), '');

  // 对仓库既有合规入口文件做干跑验证，不得误报
  const repoClean = auditFrontendFiles(['src/ui/styles.css', 'src/ui/index.html'], { cwd: process.cwd() });
  assert.deepEqual(repoClean.scannedFiles, ['src/ui/styles.css', 'src/ui/index.html']);
  assert.equal(repoClean.findings.length, 0);
});

test('ui-audit-cli.mjs 实跑测试：--files / --text / --git-diff / 非法参数均退出码 0', async () => {
  const ws = makeTempDir('tg-ui-cli-');
  mkdirSync(join(ws, 'src', 'ui'), { recursive: true });
  mkdirSync(join(ws, 'src', 'api'), { recursive: true });

  // 初始化真实临时 Git 仓库
  execFileSync('git', ['-C', ws, 'init'], { stdio: 'ignore' });
  execFileSync('git', ['-C', ws, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', ws, 'config', 'user.name', 'Tester'], { stdio: 'ignore' });

  writeFileSync(join(ws, 'src', 'ui', 'clean.css'), '.ok { color: var(--fg); }\n', 'utf8');
  execFileSync('git', ['-C', ws, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', ws, 'commit', '-m', 'init'], { stdio: 'ignore' });

  // 修改已跟踪前端文件 + 新增未跟踪前端文件 + 新增未跟踪后端文件
  writeFileSync(join(ws, 'src', 'ui', 'clean.css'), '.bad { outline: none; }\n', 'utf8');
  writeFileSync(join(ws, 'src', 'ui', 'page.html'), '<img src="a.png">\n', 'utf8');
  writeFileSync(join(ws, 'src', 'api', 'PlcWorker.cs'), 'class PlcWorker {}\n', 'utf8');

  const cliEntry = resolve(process.cwd(), 'src/cli/ui-audit-cli.mjs');

  // 1. 子进程实跑 --git-diff（默认 JSON）
  const jsonOut = execFileSync(process.execPath, [cliEntry, '--workspace', ws, '--git-diff'], {
    encoding: 'utf8'
  });
  const parsed = JSON.parse(jsonOut);
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.scannedFiles.slice().sort(), ['src/ui/clean.css', 'src/ui/page.html']);
  assert.equal(parsed.summary.total, 2);
  assert.ok(parsed.formatted.includes('css-outline-none-no-focus-visible'));
  assert.ok(parsed.formatted.includes('html-img-missing-alt'));

  // 2. 子进程实跑 --files + --text + --max-items 1
  const textOut = execFileSync(
    process.execPath,
    [cliEntry, '--workspace', ws, '--files', 'src/ui/clean.css,src/ui/page.html', '--text', '--max-items', '1'],
    { encoding: 'utf8' }
  );
  assert.match(textOut, /其余 1 条静态扫描线索已省略（共 2 条）/);

  // 3. 非法参数提示用法且退出码 0
  let usageStdout = '';
  const origWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    usageStdout += String(chunk);
    return true;
  };
  let code;
  try {
    code = await runUiAuditCli(['--unknown-flag']);
  } finally {
    process.stdout.write = origWrite;
  }
  assert.equal(code, 0);
  assert.match(usageStdout, /用法：/);
});

test('M6 与 m3 回归：JSX URL/文本斜杠与动态 meta 属性精确扫描，及 .svelte 单文件规则覆盖', () => {
  // M6 正向用例 1-4
  const tsxUrl = 'export const A = () => <p>See https://a.com <img src="/x.png" /></p>;';
  const resUrl = auditFrontendSource(tsxUrl, 'src/components/A.tsx');
  assert.equal(resUrl.findings.length, 1);
  assert.equal(resUrl.findings[0].ruleId, 'html-img-missing-alt');

  const tsxSlashAfterTag = 'export const B = () => <div>/settings <img src="/x.png" /></div>;';
  const resSlashTag = auditFrontendSource(tsxSlashAfterTag, 'src/components/B.tsx');
  assert.equal(resSlashTag.findings.length, 1);
  assert.equal(resSlashTag.findings[0].ruleId, 'html-img-missing-alt');

  const tsxSlashAfterExpr = 'export const C = ({ a, b }) => <div>{a} / {b} <img src="/x.png" /></div>;';
  const resSlashExpr = auditFrontendSource(tsxSlashAfterExpr, 'src/components/C.tsx');
  assert.equal(resSlashExpr.findings.length, 1);
  assert.equal(resSlashExpr.findings[0].ruleId, 'html-img-missing-alt');

  const tsxMetaDyn = 'export const Head = () => <meta name={"viewport"} content={"width=device-width, user-scalable=no"} />;';
  const resMetaDyn = auditFrontendSource(tsxMetaDyn, 'src/components/Head.tsx');
  assert.equal(resMetaDyn.findings.length, 1);
  assert.equal(resMetaDyn.findings[0].ruleId, 'html-viewport-disable-zoom');

  const tsxInlineBtn = 'export const InlineBtn = () => <p>Click here <button><CloseIcon /></button></p>;';
  const resInlineBtn = auditFrontendSource(tsxInlineBtn, 'src/components/InlineBtn.tsx');
  assert.equal(resInlineBtn.findings.length, 1);
  assert.equal(resInlineBtn.findings[0].ruleId, 'html-icon-button-no-label');

  // M6 反向用例：真实正则字面量、单行注释、TS 泛型与 JS 比较式保持 0 误报
  assert.equal(auditFrontendSource('const re = /<img src="demo">/;', 'src/components/Re.tsx').findings.length, 0);
  assert.equal(auditFrontendSource('// <img src="demo">', 'src/components/Comment.tsx').findings.length, 0);
  assert.equal(auditFrontendSource('type A = Foo<img>;', 'src/components/TsA.tsx').findings.length, 0);
  assert.equal(auditFrontendSource('type B = Foo<img | null>;', 'src/components/TsB.tsx').findings.length, 0);
  assert.equal(auditFrontendSource('interface X<button = HTMLElement> {}', 'src/components/TsC.tsx').findings.length, 0);
  assert.equal(auditFrontendSource('function f<button extends Base>() {}', 'src/components/TsD.tsx').findings.length, 0);
  assert.equal(auditFrontendSource('const ok = a < img && b > 0;', 'src/components/Cmp.tsx').findings.length, 0);

  // m3：.svelte 文件规则覆盖验证
  const svelteSrc = [
    '<button><svg><path d="M0 0" /></svg></button>',
    '<img src="/x.png" />',
    '<style>',
    '.btn { outline: none; transition: all 0.2s; }',
    '</style>'
  ].join('\n');
  const svelteRes = auditFrontendSource(svelteSrc, 'src/components/Demo.svelte');
  assert.deepEqual(
    svelteRes.findings.map((f) => f.ruleId).sort(),
    [
      'css-outline-none-no-focus-visible',
      'css-transition-all',
      'html-icon-button-no-label',
      'html-img-missing-alt'
    ]
  );
});

test('M1 回归：JSX 嵌套模板字符串与 styled.div 注释不误报且真实 CSS-in-JS 缺陷仍命中', () => {
  const nestedTplClean = [
    'const beforeStr = "<img src=\\"/before.png\\" />";',
    'const imgDoc = `<img src="/a.png" /> ${`hello`}`;',
    'const transDoc = `example transition: "all 0.2s" ${`foo`}`;',
    'const btnDoc = `<button><svg><path d="M0 0"/></svg></button> ${`bar`}`;',
    'const vpDoc = `<meta name="viewport" content="width=device-width, user-scalable=no"> ${`baz`}`;',
    'const afterStr = `<img src="/c.png" />`;',
    'const BoxComment = styled.div`',
    '  /* <img src="/demo.png" /> */',
    '  /* transition: "all 0.2s" */',
    '  color: var(--fg);',
    '`;'
  ].join('\n');
  assert.deepEqual(auditFrontendSource(nestedTplClean, 'src/components/NestedClean.tsx').findings, []);

  // 嵌套模板字符串之后仍能准确捕获真实 CSS-in-JS transition: all 与后续 JSX 缺陷
  const nestedThenRealBad = [
    'const doc = `<img src="/a.png" /> ${`inner`}`;',
    'const BadBox = styled.div`',
    '  transition: all 0.2s;',
    '  background: linear-gradient(135deg, #6366f1, #8b5cf6);',
    '`;',
    'export const View = () => <img src="/real-bad.png" />;'
  ].join('\n');
  const realBadRes = auditFrontendSource(nestedThenRealBad, 'src/components/NestedRealBad.tsx');
  assert.deepEqual(
    realBadRes.findings.map((f) => ({ ruleId: f.ruleId, line: f.line })),
    [
      { ruleId: 'css-transition-all', line: 3 },
      { ruleId: 'ui-ai-slop-pattern', line: 4 },
      { ruleId: 'html-img-missing-alt', line: 6 }
    ]
  );
});

test('M2 回归：自闭合 <script ... /> / <style ... /> 与含 > 泛型属性不吞并后续模板和样式', () => {
  const selfClosingScriptVue = [
    '<script src="./logic.ts" />',
    '<template>',
    '  <img src="/a.png">',
    '  <button><svg><path d="M0 0"/></svg></button>',
    '</template>',
    '<style>',
    '.btn { outline: none; }',
    '</style>'
  ].join('\n');
  const res1 = auditFrontendSource(selfClosingScriptVue, 'src/views/SelfScript.vue');
  assert.deepEqual(
    res1.findings.map((f) => ({ ruleId: f.ruleId, line: f.line })),
    [
      { ruleId: 'html-img-missing-alt', line: 3 },
      { ruleId: 'html-icon-button-no-label', line: 4 },
      { ruleId: 'css-outline-none-no-focus-visible', line: 7 }
    ]
  );

  const selfClosingStyleVue = [
    '<style src="./reset.css" />',
    '<template>',
    '  <img src="/b.png">',
    '</template>',
    '<style scoped>',
    '.box { transition: all 0.2s; }',
    '</style>'
  ].join('\n');
  const res2 = auditFrontendSource(selfClosingStyleVue, 'src/views/SelfStyle.vue');
  assert.deepEqual(
    res2.findings.map((f) => ({ ruleId: f.ruleId, line: f.line })),
    [
      { ruleId: 'html-img-missing-alt', line: 3 },
      { ruleId: 'css-transition-all', line: 6 }
    ]
  );

  const genericScriptVue = [
    '<script setup lang="ts" generic="T extends Record<string, any>">',
    'const x = 1;',
    '</script>',
    '<template>',
    '  <img src="/c.png">',
    '</template>'
  ].join('\n');
  const res3 = auditFrontendSource(genericScriptVue, 'src/views/GenericScript.vue');
  assert.deepEqual(
    res3.findings.map((f) => ({ ruleId: f.ruleId, line: f.line })),
    [{ ruleId: 'html-img-missing-alt', line: 5 }]
  );
});

test('M3 回归：.svelte / .astro 支持花括号表达式、{...props} 与无标签图标按钮精确扫描', () => {
  for (const filePath of ['src/components/Card.svelte', 'src/components/Card.astro']) {
    const cleanSrc = [
      '<img {...imgProps} />',
      '<button {...btnProps}><svg><path d="M0 0"/></svg></button>',
      '<img on:load={() => loaded = true} src={url} alt="封面" />',
      '<img class={n > 0 ? "a" : "b"} src={url} alt="封面" />',
      '<button aria-label="关闭" on:click={() => close()}><svg><path d="M0 0"/></svg></button>',
      '<button aria-label={closeLabel} on:click={() => close()}><svg><path d="M0 0"/></svg></button>',
      '<img alt="C:\\" src="/win.png" />'
    ].join('\n');
    assert.deepEqual(
      auditFrontendSource(cleanSrc, filePath).findings,
      [],
      `${filePath} 合法花括号表达式与透传属性不得误报`
    );

    const badSrc = [
      '<img alt="C:\\" /><img src="/missing-alt.png" />',
      '<button on:click={() => close()}><svg><path d="M0 0"/></svg></button>'
    ].join('\n');
    const badRes = auditFrontendSource(badSrc, filePath);
    assert.deepEqual(
      badRes.findings.map((f) => ({ ruleId: f.ruleId, line: f.line })),
      [
        { ruleId: 'html-img-missing-alt', line: 1 },
        { ruleId: 'html-icon-button-no-label', line: 2 }
      ],
      `${filePath} 缺 alt 与带箭头回调的无标签纯图标按钮必须命中`
    );
  }

  // .html / .vue 普通引号内的反斜杠不得吞并后续标签
  const htmlBackslash = '<img alt="C:\\" src="/ok.png"><img src="/bad.png">';
  const htmlRes = auditFrontendSource(htmlBackslash, 'src/views/WinPath.html');
  assert.deepEqual(
    htmlRes.findings.map((f) => ({ ruleId: f.ruleId, line: f.line })),
    [{ ruleId: 'html-img-missing-alt', line: 1 }]
  );
});
